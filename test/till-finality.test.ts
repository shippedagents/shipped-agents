import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { concat, encodeAbiParameters, encodeEventTopics, parseAbiItem, toHex, type Address, type Hash, type PublicClient } from "viem";
import { CHAIN_ID, USDG, USDG_DOMAIN } from "../src/chain.ts";
import { createTill, paymentView, type Submit } from "../src/settlement.ts";

const hash = (n: number) => toHex(n, { size: 32 });
const addr = (n: number) => toHex(n, { size: 20 });
const desk = addr(1);
const payer = addr(2);
const lead = addr(3);
const specialist = { agentId: "4", wallet: addr(4), fee: "25" };
const authorization = parseAbiItem("event AuthorizationUsed(address indexed authorizer, bytes32 indexed nonce)");
const transfer = parseAbiItem("event Transfer(address indexed from, address indexed to, uint256 value)");

function mined(height: number, from: Address, to: Address, value: bigint, nonce: Hash) {
  const block = { blockNumber: BigInt(height), blockHash: hash(height + 1_000), transactionHash: hash(height) };
  const used = { ...block, address: USDG, logIndex: 1, data: "0x", topics: encodeEventTopics({ abi: [authorization], args: { authorizer: from, nonce } }) };
  const moved = { ...block, address: USDG, logIndex: 2, data: encodeAbiParameters([{ type: "uint256" }], [value]), topics: encodeEventTopics({ abi: [transfer], args: { from, to } }) };
  return { ...block, from, nonce, status: "success", logs: [used, moved] };
}

function setup(t: TestContext, settled = true) {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  const base = Math.floor(Date.now() / 1000);
  const chain = { latest: 20, safe: 9, offline: false };
  const receipts = [mined(10, payer, desk, 100n, hash(1))];
  const sends: Hash[] = [];
  const getReceipt = async ({ hash }: { hash: Hash }) => {
    const receipt = receipts.find((r) => r.transactionHash === hash);
    if (!receipt) throw new Error("receipt unavailable");
    return receipt;
  };
  const reads = {
    async getBlock({ blockTag }: { blockTag: "latest" | "safe" }) {
      const height = chain[blockTag];
      return { number: BigInt(height), timestamp: BigInt(base + height) };
    },
    getBlockNumber: async () => BigInt(chain.latest),
    async readContract({ args, blockNumber = BigInt(chain.latest) }: { args: [Address, Hash]; blockNumber?: bigint }) {
      return receipts.some((r) => r.blockNumber <= blockNumber && r.from === args[0] && r.nonce === args[1]);
    },
    async getLogs({ args, fromBlock, toBlock }: { args: { authorizer: Address; nonce: Hash }; fromBlock: bigint; toBlock: bigint }) {
      return receipts.filter((r) => r.blockNumber >= fromBlock && r.blockNumber <= toBlock && r.from === args.authorizer && r.nonce === args.nonce).map((r) => r.logs[0]);
    },
    getTransactionReceipt: getReceipt,
    waitForTransactionReceipt: getReceipt,
  } as unknown as PublicClient;
  const submit: Submit = async ({ args }) => {
    const nonce = args[5] as Hash;
    sends.push(nonce);
    if (chain.offline) throw new Error("offline");
    const receipt = mined(++chain.latest, desk, args[1] as Address, args[2] as bigint, nonce);
    receipts.push(receipt);
    return receipt.transactionHash;
  };
  const open = () => createTill({
    db, tx: (f) => f(), chainId: CHAIN_ID, reads, submit, asset: USDG, domain: USDG_DOMAIN, revenue: null,
    till: { address: desk, signTypedData: async () => concat([hash(1), hash(1), "0x1b"]) } as never,
    log: { info() {}, warn() {}, error() {} } as never,
  });
  const till = open();
  const payload = { signature: "0x01", authorization: { from: payer, to: desk, value: "100", validAfter: "0", validBefore: String(base + 60), nonce: hash(1) } };
  const { id } = till.hold({ taskId: "task", quoteId: "quote", payload, block: 8n, agentWallet: lead, specialist });
  if (settled) till.settled(id, { payer, tx: hash(9) });
  else db.prepare("update till_payments set created_at = ? where id = ?").run(base - 61, id);
  return { open, till, id, chain, receipts, sends, view: () => paymentView(till.get(id)!) };
}

test("a missing settlement stays pending until expiry is safe or its payment returns", async (t) => {
  const { open, till, id, chain, receipts } = setup(t, false);
  const funding = receipts.pop()!;
  const events: string[] = [];
  const handlers = { onHeld: () => events.push("held"), onVoid: () => events.push("void") };
  chain.latest = 90;
  await till.reconcile(handlers);
  assert.equal(till.get(id)!.state, "pending");
  receipts.push(funding);
  chain.safe = 80;
  await open().reconcile(handlers);
  assert.equal(till.get(id)!.state, "held");
  assert.deepEqual(events, ["held"]);
});

test("the till waits for canonical funding, refund, lead and specialist receipts across restarts", async (t) => {
  const { open, till, id, chain, receipts, sends, view } = setup(t);
  till.toward("task", 75n, true, "delivered", lead, specialist);
  await till.drive(id);
  assert.equal(till.moves(id).length, 0);
  chain.safe = 10;
  await till.drive(id);
  assert.equal(view().settledTx, hash(10));
  assert.equal(view().refundTx, null);
  assert.equal(sends.length, 1);
  await open().push();
  assert.equal(sends.length, 1);

  // The unconfirmed return of the payer's unused funds disappears and the same authorization is submitted again.
  receipts.pop();
  await open().drive(id);
  assert.deepEqual(sends, [sends[0], sends[0]]);
  assert.equal(view().refunded, "0");
  chain.safe = chain.latest++;
  await open().push();
  assert.equal(view().refundTx, hash(22));
  assert.equal(view().refunded, "25");
  assert.equal(view().agentTx, null);
  assert.equal(view().state, "releasing");
  chain.safe = chain.latest++;
  await open().push();
  assert.equal(view().agentTx, hash(24));
  assert.equal(view().released, "50");
  assert.equal(view().specialist!.tx, null);
  assert.equal(till.specialistBusy(specialist.agentId), true);
  chain.safe = chain.latest++;
  await open().push();
  assert.equal(view().released, "75");
  assert.equal(view().specialist!.tx, hash(26));
  assert.equal(view().state, "split");
  assert.equal(view().refundTx, hash(22), "the return stays pinned once later moves land");
  assert.equal(till.specialistBusy(specialist.agentId), false);
  assert.equal(new Set(sends).size, 3);
});

test("a transfer restored by a reorg after apparent expiry needs no fresh nonce", async (t) => {
  const { open, till, id, chain, receipts, sends, view } = setup(t);
  till.decide("task", "refund", "failed");
  chain.safe = 10;
  await till.drive(id);
  const refund = receipts.pop()!;
  chain.latest += 3_600;
  await open().push();
  assert.equal(till.moves(id).length, 1);
  assert.equal(till.moves(id)[0]!.state, "signed");
  assert.equal(view().refunded, "0");
  receipts.push(refund);
  chain.safe = chain.latest - 1;
  await open().push();
  assert.deepEqual(sends, [refund.nonce]);
  assert.equal(view().state, "refunded");
});

test("an unused authorization is replaced only once a safe block reaches expiry", async (t) => {
  const { open, till, id, chain, sends } = setup(t);
  till.decide("task", "refund", "failed");
  chain.safe = 10;
  chain.offline = true;
  await assert.rejects(till.drive(id), /offline/);
  chain.offline = false;
  chain.latest += 3_601;
  chain.safe = chain.latest - 2;
  await open().push();
  assert.equal(sends.length, 1);
  chain.safe++;
  await open().push();
  assert.equal(sends.length, 2);
  assert.notEqual(sends[0], sends[1]);
  assert.deepEqual(till.moves(id).map((m) => m.state), ["dead", "signed"]);
  chain.safe = chain.latest++;
  await open().push();
  assert.equal(till.get(id)!.state, "refunded");
});

test("a run cannot draw from other clients' funds when the prepaid transfer is short", async (t) => {
  const { till, id, chain, receipts, sends } = setup(t);
  receipts[0] = mined(10, payer, desk, 1n, hash(1));
  chain.safe = 10;
  till.toward("task", 75n, true, "delivered", lead, specialist);
  await assert.rejects(till.drive(id), /does not fund/);
  assert.equal(till.moves(id).length, 0);
  assert.equal(sends.length, 0);
});

test("recovery checks the original funding before resending a previously signed movement", async (t) => {
  const { open, till, id, chain, receipts, sends } = setup(t);
  till.decide("task", "refund", "failed");
  chain.safe = 10;
  chain.offline = true;
  await assert.rejects(till.drive(id), /offline/);
  receipts[0] = mined(10, payer, desk, 1n, hash(1));
  chain.offline = false;
  await assert.rejects(open().drive(id), /does not fund/);
  assert.equal(sends.length, 1);
  assert.equal(till.moves(id)[0]!.state, "signed");
});
