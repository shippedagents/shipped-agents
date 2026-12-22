import assert from "node:assert/strict";
import { test } from "node:test";
import { encodeFunctionData, keccak256, stringToBytes, TransactionNotFoundError, TransactionReceiptNotFoundError, zeroAddress, type Hash, type PublicClient } from "viem";
import { CHAIN_ID } from "../src/chain.ts";
import { evidenceHashOf } from "../src/evidence.ts";
import { engagementRegistryAbi } from "../src/registry.ts";
import { confirmRuntime, readSend } from "../src/release-proof.ts";

const digest = (s: string) => keccak256(stringToBytes(s)) as Hash;
const desk = "0x1111111111111111111111111111111111111111";
const registry = "0x2222222222222222222222222222222222222222";
const evidence = "the exact reserved document";
const hash = digest("signed");
const other = digest("replaced");
const blockHash = digest("block");
const terms = { desk, registry, agentId: 7n, measurement: digest("measurement"), binding: digest("binding"), uri: "https://desk.test/7" } as const;
const data = encodeFunctionData({ abi: engagementRegistryAbi, functionName: "setRuntime",
  args: [terms.agentId, "tdx", terms.measurement, terms.uri, evidenceHashOf(evidence)] });
const NONCE = 23;

function reader() {
  const state = {
    head: 91n, latest: 24, pending: 24, known: new Set<string>([hash]),
    block: { hash: blockHash, number: 87n, transactions: [hash] as string[] },
    tx: { from: desk, to: registry, nonce: NONCE, value: 0n, input: data, chainId: CHAIN_ID, hash, blockHash },
    receipt: { transactionHash: hash, transactionIndex: 0, status: "success", blockNumber: 87n, blockHash, gasUsed: 71_500n, effectiveGasPrice: 20_030_000n } as Record<string, unknown> | null,
    runtime: ["tdx", terms.measurement, evidenceHashOf(evidence), terms.binding, 123n] as unknown[],
  };
  const client = {
    getChainId: async () => CHAIN_ID,
    getBlock: async (req: { blockTag?: string }) => (req.blockTag ? { number: state.head, timestamp: BigInt(Math.floor(Date.now() / 1000)) } : state.block),
    getTransactionCount: async (req: { blockTag?: string }) => (req.blockTag === "pending" ? state.pending : state.latest),
    readContract: async () => state.runtime,
    getTransactionReceipt: async (req: { hash: string }) => {
      if (req.hash !== hash || !state.receipt) throw new TransactionReceiptNotFoundError({ hash: req.hash as Hash });
      return state.receipt;
    },
    getTransaction: async (req: { hash: string }) => {
      if (!state.known.has(req.hash)) throw new TransactionNotFoundError({ hash: req.hash as Hash });
      return state.tx;
    },
  } as unknown as PublicClient;
  return { state, client };
}

const pair = () => {
  const a = reader();
  const b = reader();
  return { a, b, read: (hashes: Hash[] = [other, hash]) => readSend([a.client, b.client], desk, NONCE, hashes, { registry }) };
};

test("a version two readers agree was mined is landed, with what it cost", async () => {
  const { read } = pair();
  assert.deepEqual(await read(), { state: "landed", latest: 24, landed: { hash, status: "success", spent: 71_500n * 20_030_000n, blockNumber: 87n, blockHash } });
});

test("a receipt in the very block both readers agree on is landed: the nonce count there already includes it", async () => {
  const { a, b, read } = pair();
  for (const s of [a, b]) {
    s.state.receipt!.blockNumber = 91n;
    s.state.block.number = 91n;
  }
  // Read as unused before, the nonce looked taken by someone else and the landed proof was dropped.
  assert.equal((await read()).state, "landed");
});

test("a mined revert is landed as reverted, and costs what its receipt says", async () => {
  const { a, b, read } = pair();
  for (const s of [a, b]) s.state.receipt!.status = "reverted";
  assert.equal((await read()).state, "landed");
  assert.equal(((await read()) as { landed: { status: string } }).landed.status, "reverted");
});

test("a nonce used by none of the versions passed, a held one, and one no reader shows are told apart", async () => {
  const { a, b, read } = pair();
  for (const s of [a, b]) s.state.receipt = null;
  assert.equal((await read()).state, "passed", "the nonce moved on and none of ours has a receipt");
  for (const s of [a, b]) {
    s.state.latest = NONCE;
    (s.state.tx as { blockNumber?: bigint | null }).blockNumber = null;
  }
  assert.equal((await read()).state, "held", "a reader still holds our version");
  for (const s of [a, b]) {
    s.state.known.clear();
    s.state.pending = NONCE;
  }
  b.state.pending = NONCE + 1;
  assert.equal((await read()).state, "held", "a reader holds some transaction at the nonce");
  b.state.pending = NONCE;
  assert.deepEqual(await read(), { state: "unseen", latest: NONCE, pending: [NONCE, NONCE] });
});

test("a version a reader shows mined past the agreed block is landing, never held or unseen", async () => {
  const { a, b, read } = pair();
  for (const s of [a, b]) {
    s.state.receipt!.blockNumber = 92n;
    s.state.latest = NONCE;
    s.state.tx.blockHash = digest("next block");
    (s.state.tx as { blockNumber?: bigint }).blockNumber = 92n;
  }
  // Read as held before, a proof past its stuck wait was replaced at a nonce already used.
  assert.equal((await read()).state, "landing");
});

test("readers that disagree, a receipt in the newest block, or a mismatched transaction leave the nonce unresolved", async () => {
  for (const change of [
    (s: ReturnType<typeof reader>["state"]) => { s.latest = 25; },
    (s: ReturnType<typeof reader>["state"]) => { s.block.transactions = []; },
    (s: ReturnType<typeof reader>["state"]) => { s.tx.nonce++; },
    (s: ReturnType<typeof reader>["state"]) => { s.tx.to = zeroAddress; },
    (s: ReturnType<typeof reader>["state"]) => { s.tx.value = 1n; },
    (s: ReturnType<typeof reader>["state"]) => { s.receipt!.blockHash = digest("old fork"); },
  ]) {
    const { b, read } = pair();
    change(b.state);
    await assert.rejects(read(), { code: "readers_disagree" });
  }
  const { a, b, read } = pair();
  for (const s of [a, b]) {
    s.state.receipt!.blockNumber = 92n;
    s.state.latest = NONCE;
  }
  assert.notEqual((await read()).state, "landed", "a receipt past the agreed block is read again later, not taken");
  await assert.rejects(readSend([a.client], desk, NONCE, [hash], { registry }), { code: "two_readers" });
});

test("a landed proof is confirmed only when two readers show the registry holding exactly it", async () => {
  const { a, b } = pair();
  assert.equal(await confirmRuntime([a.client, b.client], evidence, terms), true);
  assert.equal(await confirmRuntime([a.client, b.client], evidence + "!", terms), false);
  for (const s of [a, b]) s.state.runtime[1] = digest("previous");
  assert.equal(await confirmRuntime([a.client, b.client], evidence, terms), false);
  b.state.runtime[1] = terms.measurement;
  await assert.rejects(confirmRuntime([a.client, b.client], evidence, terms), { code: "readers_disagree" });
});
