import { test } from "node:test";
import assert from "node:assert/strict";
import { concat, encodeAbiParameters, encodeEventTopics, keccak256, parseAbiItem, toHex, TransactionReceiptNotFoundError, type Address, type Hash, type PublicClient } from "viem";
import { USDG } from "@shippedcalls/sdk";
import { checkSplitReceipt } from "../src/client/split-receipt.ts";
import type { Deliverable } from "../src/envelope.ts";
import { runBill } from "../src/meter.ts";
import type { TaskView } from "../src/shapes.ts";

const address = (n: number) => toHex(n, { size: 20 });
const hash = (n: number) => toHex(n, { size: 32 });
const client = address(1);
const payer = address(2);
const till = address(3);
const lead = address(4);
const second = address(5);
const funding = hash(1);
const leadTx = hash(2);
const secondTx = hash(3);
const refundTx = hash(4);
const nonce = hash(5);
const paymentId = keccak256(concat([payer, nonce]));
const reserved = { agentId: "2", wallet: second, fee: "250000" };
const meter = { payout: "agent", minutes: 10, perMinute: "100000", specialist: reserved, apiBudget: "100000" } as const;
const terms = {
  product: "run", mode: "task", payment: "x402", agentId: "1", agentWallet: lead, client, meter,
  price: { amount: "1350000", asset: `eip155:4663:${USDG}`, symbol: "USDG", decimals: 6 },
} as const;
const bill = runBill(meter, 61, true, 35_000n);
const delivery = {
  product: "run", taskId: "task", agentId: "1", agentWallet: lead, client, meter: bill, paymentId,
  specialist: { agentId: "2", wallet: second },
  payments: [{ chainId: 4663, amount: "35000", asset: USDG, tx: hash(10), status: "settled" }],
} as Deliverable;
const payment = {
  id: paymentId, state: "split", amount: terms.price.amount, payer, released: bill.charge, refunded: bill.refund,
  settledTx: funding, agentWallet: lead, agentTx: leadTx, movedTx: refundTx, specialist: { ...reserved, paid: reserved.fee, tx: secondTx },
} satisfies NonNullable<TaskView["payment"]>;
const task = { id: "task", product: "run", client, agentId: "1", payment } as TaskView;
const transfer = parseAbiItem("event Transfer(address indexed from, address indexed to, uint256 value)");
const authorization = parseAbiItem("event AuthorizationUsed(address indexed authorizer, bytes32 indexed nonce)");

function receipt(transactionHash: Hash, from: Address, to: Address, value: bigint) {
  const used = { address: USDG as Address, transactionHash, data: "0x", logIndex: 3, topics: encodeEventTopics({ abi: [authorization], args: { authorizer: from, nonce } }) };
  const moved = { address: USDG as Address, transactionHash, logIndex: 4, data: encodeAbiParameters([{ type: "uint256" }], [value]), topics: encodeEventTopics({ abi: [transfer], args: { from, to } }) };
  return { transactionHash, blockNumber: BigInt(transactionHash), transactionIndex: 0, status: "success", logs: [used, moved] };
}

function receipts() {
  const rows = new Map([
    [funding, receipt(funding, payer, till, 1_350_000n)],
    [leadTx, receipt(leadTx, till, lead, 235_000n)],
    [secondTx, receipt(secondTx, till, second, 250_000n)],
    [refundTx, receipt(refundTx, till, payer, 865_000n)],
  ]);
  const reads = {
    getChainId: async () => 4663,
    getTransactionReceipt: async ({ hash }: { hash: Hash }) => {
      const row = rows.get(hash);
      if (!row) throw new TransactionReceiptNotFoundError({ hash });
      return row;
    },
  } as unknown as PublicClient;
  return { rows, reads };
}

type Payment = NonNullable<TaskView["payment"]>;
const check = (reads: PublicClient | null, change: Partial<Payment> = {}, result = delivery) =>
  checkSplitReceipt(reads, { ...task, payment: { ...payment, ...change } }, terms, result, till);

test("the receipt matches a distinct payer, time and API reimbursement, specialist fee and unused funds", async () => {
  const { reads } = receipts();
  const result = await check(reads);
  assert.deepEqual(result.checks.map((c) => [c.name, c.ok]), [["split_receipt", true]]);
  assert.deepEqual(result.notChecked, []);
  assert.equal((await check(null)).notChecked[0]?.name, "split_receipt");
});

test("wrong recipients, amounts, reused transactions and contradictory states fail even offline", async () => {
  const variants: Partial<Payment>[] = [
    { id: hash(777) }, { payer: null }, { agentWallet: second }, { amount: "1350001" }, { specialist: undefined },
    { specialist: { ...payment.specialist, wallet: client } }, { specialist: { ...payment.specialist, agentId: "3" } },
    { specialist: { ...payment.specialist, paid: "249999" } }, { specialist: { ...payment.specialist, fee: "250001" } },
    { specialist: { ...payment.specialist, tx: leadTx } }, { agentTx: null }, { movedTx: leadTx }, { movedTx: null },
    { released: "485001" }, { refunded: "864999" }, { state: "refunded" }, { state: "released" }, { state: "pending" },
  ];
  for (const change of variants) assert.equal((await check(null, change)).checks[0]?.ok, false, JSON.stringify(change));
  for (const change of [{ paymentId: undefined }, { paymentId: hash(999) }, { specialist: undefined }, { payments: [] }, { taskId: "other" }, { agentWallet: second }]) {
    assert.equal((await check(null, {}, { ...delivery, ...change })).checks[0]?.ok, false);
  }
});

test("every reported transfer needs a matching successful USDG receipt, including the authorization that funded the till", async () => {
  for (const [tx, replacement] of [
    [funding, receipt(funding, client, till, 1_350_000n)],
    [leadTx, receipt(leadTx, till, lead, 200_000n)],
    [secondTx, receipt(secondTx, till, lead, 250_000n)],
    [refundTx, receipt(refundTx, till, client, 865_000n)],
    [refundTx, receipt(refundTx, lead, payer, 865_000n)],
  ] as const) {
    const { rows, reads } = receipts();
    rows.set(tx, replacement);
    assert.equal((await check(reads)).checks[0]?.ok, false);
  }
  for (const tx of [funding, leadTx, secondTx, refundTx]) {
    const { rows, reads } = receipts();
    const row = rows.get(tx)!;
    row.status = "reverted";
    assert.equal((await check(reads)).checks[0]?.ok, false);
    row.status = "success";
    row.logs[1]!.address = second;
    assert.equal((await check(reads)).checks[0]?.ok, false);
    rows.delete(tx);
    assert.equal((await check(reads)).checks[0]?.ok, false);
  }
  const { rows, reads } = receipts();
  assert.equal((await check(reads, { id: hash(888) }, { ...delivery, paymentId: hash(888) })).checks[0]?.ok, false);
  assert.equal((await check(reads, { payer: client })).checks[0]?.ok, false);
  rows.get(funding)!.logs[0]!.logIndex = 0;
  assert.equal((await check(reads)).checks[0]?.ok, false);
  rows.get(funding)!.logs[0]!.logIndex = 3;
  rows.get(secondTx)!.blockNumber = 1n;
  assert.equal((await check(reads)).checks[0]?.ok, false);
  const elsewhere = receipts().reads;
  elsewhere.getChainId = async () => 8453;
  assert.equal((await check(elsewhere)).checks[0]?.ok, false);
});

test("pending legs stay unchecked and confirmed legs are still verified", async () => {
  const { reads, rows } = receipts();
  const reservedOnly = { ...reserved, paid: "0", tx: null };
  const held: Partial<Payment> = { state: "held", agentTx: null, specialist: reservedOnly, movedTx: null, released: "0", refunded: "0" };
  const stages: Partial<Payment>[] = [
    { ...held, state: "pending", payer: null, settledTx: null }, held, { ...held, state: "releasing" },
    { state: "releasing", specialist: reservedOnly, released: "235000", refunded: "0", movedTx: leadTx },
    { state: "refunding", refunded: "0", movedTx: secondTx },
  ];
  for (const change of stages) {
    const result = await check(reads, change);
    assert.deepEqual(result.checks, []);
    assert.equal(result.notChecked[0]?.name, "split_receipt");
  }
  rows.delete(leadTx);
  assert.equal((await check(reads, stages[3])).checks[0]?.ok, false);
  const offline = receipts().reads;
  offline.getTransactionReceipt = async () => { throw new Error("offline"); };
  assert.equal((await check(offline)).notChecked[0]?.name, "split_receipt");
});

test("unused specialist fees are refunded and fully consumed orders have no refund transaction", async () => {
  const { reads, rows } = receipts();
  const skipped = { ...delivery, specialist: undefined, meter: runBill(meter, 61, false, 35_000n) };
  rows.delete(secondTx);
  rows.set(refundTx, receipt(refundTx, till, payer, 1_115_000n));
  const result = await check(reads, { refunded: skipped.meter.refund, released: skipped.meter.charge, specialist: { ...reserved, paid: "0", tx: null } }, skipped);
  assert.equal(result.checks[0]?.ok, true);
  const full = { ...delivery, meter: runBill(meter, 600, true, 100_000n), payments: [{ ...delivery.payments[0]!, amount: "100000" }] };
  rows.delete(refundTx);
  rows.set(leadTx, receipt(leadTx, till, lead, 1_100_000n));
  rows.set(secondTx, receipt(secondTx, till, second, 250_000n));
  assert.equal((await check(reads, { state: "released", movedTx: secondTx, released: "1350000", refunded: "0" }, full)).checks[0]?.ok, true);
});

test("a desk that returns the unused funds first names that transfer, and a payout still owed after it is a settlement in progress", async () => {
  const { rows, reads } = receipts();
  // The change lands in the funding's block, just after it, and before either payout.
  Object.assign(rows.get(refundTx)!, { blockNumber: BigInt(funding), transactionIndex: 1 });
  const first: Partial<Payment> = { splitOrder: "refund_first", refundTx, movedTx: secondTx };
  assert.equal((await check(reads, first)).checks[0]?.ok, true);
  // The specialist's payout is stuck after the change and the lead's payout landed.
  const stuck: Partial<Payment> = { ...first, state: "releasing", released: "235000", specialist: { ...reserved, paid: "0", tx: null }, movedTx: leadTx };
  assert.deepEqual((await check(reads, stuck)).checks, []);
  const refunding: Partial<Payment> = { state: "refunding", splitOrder: "refund_first", refundTx: null, agentTx: null, released: "0", refunded: "0", specialist: { ...reserved, paid: "0", tx: null }, movedTx: null };
  assert.deepEqual((await check(reads, refunding)).checks, []);
  for (const change of [
    { ...first, refundTx: null }, { ...refunding, refunded: bill.refund }, { ...first, refundTx: leadTx },
    { ...stuck, refundTx: null, refunded: "0" }, { ...first, movedTx: refundTx }, { ...stuck, state: "refunding" },
    { ...first, splitOrder: undefined }, { ...first, splitOrder: "payouts_first" },
  ] as Partial<Payment>[]) {
    assert.equal((await check(reads, change)).checks[0]?.ok, false, JSON.stringify(change));
  }
  // A change sent after the payouts it should precede is out of order.
  Object.assign(rows.get(refundTx)!, { blockNumber: 9n, transactionIndex: 0 });
  assert.equal((await check(reads, first)).checks[0]?.ok, false);
});

test("a split recorded before refunds went first is checked in its own order, whatever desk serves it", async () => {
  const { reads } = receipts();
  // An earlier desk names no order; this desk names it on an older split and leaves out the refund transaction.
  for (const older of [{}, { splitOrder: "payouts_first" }, { splitOrder: "payouts_first", refundTx: null }] as Partial<Payment>[]) {
    assert.equal((await check(reads, older)).checks[0]?.ok, true, JSON.stringify(older));
  }
  // A refund-first split must name its refund; an older one cannot claim a separate one.
  for (const mixed of [{ splitOrder: "refund_first" }, { splitOrder: "payouts_first", refundTx }, { refundTx }] as Partial<Payment>[]) {
    assert.equal((await check(reads, mixed)).checks[0]?.ok, false, JSON.stringify(mixed));
  }
});
