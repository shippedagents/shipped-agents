import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { concat, encodeAbiParameters, encodeEventTopics, parseAbiItem, toHex, type Address, type Hash, type PublicClient } from "viem";
import { CHAIN_ID, USDG, USDG_DOMAIN } from "../src/chain.ts";
import { createTill, paymentView, type MoveRow, type PaymentRow } from "../src/settlement.ts";

// Splits main's till recorded before refunds went first: see the fixture's own note.
type Sent = { height: number; from: Address; to: Address; value: string; nonce: Hash };
type State = { chain: { latest: number; safe: number }; sent: Sent[]; payments: PaymentRow[]; moves: MoveRow[] };
const recorded = JSON.parse(readFileSync(new URL("./fixtures/split-payouts-first.json", import.meta.url), "utf8")) as { base: number; schema: string[]; states: Record<"decided" | "leadSent" | "leadPaid", State> };

const hash = (n: number) => toHex(n, { size: 32 });
const addr = (n: number) => toHex(n, { size: 20 });
const desk = addr(1);
const payer = addr(2);
const lead = addr(3);
const specialist = { agentId: "4", wallet: addr(4), fee: "25" };
const authorization = parseAbiItem("event AuthorizationUsed(address indexed authorizer, bytes32 indexed nonce)");
const transfer = parseAbiItem("event Transfer(address indexed from, address indexed to, uint256 value)");

function mined(s: Sent) {
  const block = { blockNumber: BigInt(s.height), blockHash: hash(s.height + 1_000), transactionHash: hash(s.height) };
  const used = { ...block, address: USDG, logIndex: 1, data: "0x", topics: encodeEventTopics({ abi: [authorization], args: { authorizer: s.from, nonce: s.nonce } }) };
  const moved = { ...block, address: USDG, logIndex: 2, data: encodeAbiParameters([{ type: "uint256" }], [BigInt(s.value)]), topics: encodeEventTopics({ abi: [transfer], args: { from: s.from, to: s.to } }) };
  return { ...block, from: s.from, nonce: s.nonce, status: "success", logs: [used, moved] };
}

/** The till over `db`, on a fake chain that holds the transfers in `sent` and mines each new one. */
function tillOn(t: TestContext, db: DatabaseSync, at: State["chain"], sent: Sent[]) {
  t.after(() => db.close());
  const chain = { ...at };
  const receipts = () => sent.map(mined);
  const getReceipt = async ({ hash: h }: { hash: Hash }) => {
    const receipt = receipts().find((r) => r.transactionHash === h);
    if (!receipt) throw new Error("receipt unavailable");
    return receipt;
  };
  const reads = {
    async getBlock({ blockTag }: { blockTag: "latest" | "safe" }) {
      const height = chain[blockTag];
      return { number: BigInt(height), timestamp: BigInt(recorded.base + height) };
    },
    getBlockNumber: async () => BigInt(chain.latest),
    async readContract({ args, blockNumber = BigInt(chain.latest) }: { args: [Address, Hash]; blockNumber?: bigint }) {
      return receipts().some((r) => r.blockNumber <= blockNumber && r.from === args[0] && r.nonce === args[1]);
    },
    async getLogs({ args, fromBlock, toBlock }: { args: { authorizer: Address; nonce: Hash }; fromBlock: bigint; toBlock: bigint }) {
      return receipts().filter((r) => r.blockNumber >= fromBlock && r.blockNumber <= toBlock && r.from === args.authorizer && r.nonce === args.nonce).map((r) => r.logs[0]);
    },
    getTransactionReceipt: getReceipt,
    waitForTransactionReceipt: getReceipt,
  } as unknown as PublicClient;
  const till = createTill({
    db, tx: (f) => f(), chainId: CHAIN_ID, reads, asset: USDG, domain: USDG_DOMAIN, revenue: null,
    submit: async ({ args }) => {
      const s = { height: ++chain.latest, from: desk, to: args[1] as Address, value: String(args[2]), nonce: args[5] as Hash };
      sent.push(s);
      return hash(s.height);
    },
    till: { address: desk, signTypedData: async () => concat([hash(1), hash(1), "0x1b"]) } as never,
    log: { info() {}, warn() {}, error() {} } as never,
  });
  return { till, chain };
}

/** The database main's till left in `state`, before this desk's till opens it. */
function before(state: State) {
  const db = new DatabaseSync(":memory:");
  // Its triggers check each movement against the payment as it then was, so they go in after the rows.
  const trigger = (sql: string) => sql.startsWith("CREATE TRIGGER");
  for (const sql of recorded.schema.filter((sql) => !trigger(sql))) db.exec(sql);
  for (const [table, rows] of [["till_payments", state.payments], ["till_moves", state.moves]] as const) {
    for (const row of rows as unknown as Record<string, string | number | null>[]) {
      const keys = Object.keys(row);
      db.prepare(`insert into ${table} (${keys.join(", ")}) values (${keys.map(() => "?").join(", ")})`).run(...keys.map((k) => row[k]!));
    }
  }
  for (const sql of recorded.schema.filter(trigger)) db.exec(sql);
  return db;
}

for (const name of ["decided", "leadSent", "leadPaid"] as const) {
  test(`a split main's till left ${name} finishes in its own order after the upgrade: lead, specialist, then the rest to the payer`, async (t) => {
    const state = recorded.states[name];
    const sent = [...state.sent];
    const { till, chain } = tillOn(t, before(state), state.chain, sent);
    const id = state.payments[0]!.id;
    for (let pass = 0; pass < 8 && till.get(id)!.state !== "split"; pass++) {
      chain.safe = chain.latest++;
      await till.push();
    }
    const payment = till.get(id)!;
    assert.equal(payment.state, "split", `${name}: the split finished`);
    assert.equal(payment.split_order, null);
    const moves = till.moves(id).filter((m) => m.state === "done");
    assert.deepEqual(moves.map((m) => [m.kind, m.to_address.toLowerCase(), m.value]), [["release", lead, "50"], ["release", specialist.wallet, "25"], ["refund", payer, "25"]]);
    assert.deepEqual([payment.released, payment.refunded, payment.agent_tx, payment.specialist_tx, payment.moved_tx], ["75", "25", moves[0]!.tx, moves[1]!.tx, moves[2]!.tx]);
    // Its view says the refund went last, as the latest transfer, and names no separate refund transaction.
    const view = paymentView(payment);
    assert.equal(view.splitOrder, "payouts_first");
    assert.equal("refundTx" in view, false);
    assert.equal(view.movedTx, moves[2]!.tx);
  });
}

test("a split decided now returns the payer's funds first, and its order and view say so", async (t) => {
  const state = recorded.states.decided;
  const sent = state.sent.slice(0, 1);
  const { till, chain } = tillOn(t, new DatabaseSync(":memory:"), { latest: 20, safe: 9 }, sent);
  const payload = { signature: "0x01", authorization: { from: payer, to: desk, value: "100", validAfter: "0", validBefore: String(recorded.base + 60), nonce: hash(1) } };
  const { id } = till.hold({ taskId: "task", quoteId: "quote", payload, block: 8n, agentWallet: lead, specialist });
  till.settled(id, { payer, tx: hash(9) });
  till.toward("task", 75n, true, "delivered", lead, specialist);
  assert.equal(till.get(id)!.split_order, "refund_first");
  assert.deepEqual([till.get(id)!.want, till.get(id)!.want_amount], ["refund", "25"]);
  assert.deepEqual([paymentView(till.get(id)!).splitOrder, paymentView(till.get(id)!).refundTx], ["refund_first", null]);
  for (let pass = 0; pass < 8 && till.get(id)!.state !== "split"; pass++) {
    chain.safe = chain.latest++;
    await till.push();
  }
  const moves = till.moves(id).filter((m) => m.state === "done");
  assert.deepEqual(moves.map((m) => [m.kind, m.value]), [["refund", "25"], ["release", "50"], ["release", "25"]]);
  assert.equal(paymentView(till.get(id)!).refundTx, moves[0]!.tx);
});

test("a split's refund can only return the rest of the payment, after both agreed payouts, to the wallet that paid", (t) => {
  const db = before(recorded.states.decided);
  tillOn(t, db, recorded.states.decided.chain, [...recorded.states.decided.sent]);
  const id = recorded.states.decided.payments[0]!.id;
  const refund = (to: Address, value: string, nonce: number) => db.prepare(
    "insert into till_moves (nonce, payment_id, kind, to_address, value, valid_before, signature, block, tx, state, error, created_at) values (?, ?, 'refund', ?, ?, 0, '0x', 0, null, 'signed', null, 0)",
  ).run(hash(nonce), id, to, value);
  assert.throws(() => refund(payer, "26", 90), /must return the rest of the payment to its payer/);
  assert.throws(() => refund(payer, "100", 91), /must return the rest of the payment to its payer/);
  assert.throws(() => refund(lead, "25", 92), /must return the rest of the payment to its payer/);
  refund(payer, "25", 93);
  db.prepare("update till_payments set refunded = '10' where id = ?").run(id);
  assert.throws(() => refund(payer, "25", 94), /must return the rest of the payment to its payer/);
  refund(payer, "15", 95);
});
