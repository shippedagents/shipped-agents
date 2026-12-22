import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { encodeFunctionData, keccak256, stringToBytes, zeroAddress, type PublicClient } from "viem";
import { CHAIN_ID } from "../src/chain.ts";
import { evidenceHashOf } from "../src/evidence.ts";
import { engagementRegistryAbi } from "../src/registry.ts";
import { recoverRuntime } from "../src/release-proof.ts";

const digest = (s: string) => keccak256(stringToBytes(s));
const desk = "0x1111111111111111111111111111111111111111";
const registry = "0x2222222222222222222222222222222222222222";
const evidence = "the exact reserved document";
const hash = digest("signed");
const blockHash = digest("block");
const terms = { desk, registry, agentId: 7n, measurement: digest("measurement"), binding: digest("binding"), uri: "https://desk.test/7" } as const;
const data = encodeFunctionData({ abi: engagementRegistryAbi, functionName: "setRuntime",
  args: [terms.agentId, "tdx", terms.measurement, terms.uri, evidenceHashOf(evidence)] });
const saved = { evidence, call: keccak256(data), nonce: 23 };

function reader() {
  const block = { hash: blockHash, number: 87n, timestamp: BigInt(Math.floor(Date.now() / 1000)), transactions: [hash] };
  const tx = { from: desk, to: registry, nonce: 23, value: 0n, input: data, chainId: CHAIN_ID, hash, blockHash };
  const receipt = { transactionHash: hash, transactionIndex: 0, status: "success", blockNumber: 87n, blockHash };
  const runtime = ["tdx", terms.measurement, evidenceHashOf(evidence), terms.binding, 123n];
  const client = {
    getChainId: async () => CHAIN_ID,
    getBlock: async (req: { blockTag?: string }) => req.blockTag ? { ...block, number: 91n } : block,
    readContract: async () => runtime,
    getTransactionReceipt: async (req: { hash: string }) => {
      if (req.hash !== hash) throw new Error("superseded");
      return receipt;
    },
    getTransaction: async () => tx,
  } as unknown as PublicClient;
  return { tx, block, receipt, runtime, client };
}

function fixture(t: TestContext) {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  db.exec("create table gas(chain_id integer, wallet text, nonce integer, tx text)");
  const insert = db.prepare("insert into gas values (?, ?, ?, ?)");
  for (const id of [digest("replaced"), hash]) insert.run(CHAIN_ID, desk, saved.nonce, id);
  const a = reader();
  const b = reader();
  const recover = () => recoverRuntime(db, [], saved, terms, [a.client, b.client]);
  return { db, b, recover };
}

test("a missing receipt is recovered from the original proof and two matching readers", async t => {
  const { db, recover } = fixture(t);
  assert.deepEqual(await recover(), { transactionHash: hash, blockHash, blockNumber: 87n });
  await assert.rejects(recoverRuntime(db, [], { ...saved, evidence: evidence + "!" }, terms, []), /reserved proof/);
  db.exec("delete from gas");
  await assert.rejects(recover(), /Missing signature/);
});

test("inconsistent evidence, calls, fork history and failed receipts leave the renewal unresolved", async t => {
  for (const change of [
    (s: ReturnType<typeof reader>) => { s.runtime[2] = digest("different"); },
    (s: ReturnType<typeof reader>) => { s.block.transactions = []; },
    (s: ReturnType<typeof reader>) => { s.tx.nonce++; },
    (s: ReturnType<typeof reader>) => { s.tx.to = zeroAddress; },
    (s: ReturnType<typeof reader>) => { s.tx.value = 1n; },
    (s: ReturnType<typeof reader>) => { s.tx.input = "0x"; },
    (s: ReturnType<typeof reader>) => { s.receipt.status = "reverted"; },
    (s: ReturnType<typeof reader>) => { s.receipt.blockHash = digest("old fork"); },
  ]) {
    const { b, recover } = fixture(t);
    change(b);
    await assert.rejects(recover(), { code: "readers_disagree" });
  }
});
