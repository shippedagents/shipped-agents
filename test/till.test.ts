import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { parseAbiItem, parseSignature, toHex, type Hex, type PrivateKeyAccount } from "viem";
import { USDG } from "../src/chain.ts";
import { MOVE_TTL, tokenAbi, type Submit } from "../src/settlement.ts";
import { deskWorld, type DeskWorld } from "./desk-world.ts";

let d: DeskWorld;
let mode: "ok" | "before" | "after" | "always" = "ok";
let gate: Promise<void> | null = null;

before(async () => {
  d = await deskWorld({
    submit: (inner: Submit): Submit => async (request) => {
      if (gate) await gate;
      if (mode === "before" || mode === "always") {
        if (mode === "before") mode = "ok";
        throw new Error("the process died before the broadcast");
      }
      const hash = await inner(request);
      if (mode === "after") {
        mode = "ok";
        throw new Error("the process died after the broadcast");
      }
      return hash;
    },
  });
});
after(() => d.stop());

const types = {
  TransferWithAuthorization: [
    { name: "from", type: "address" },
    { name: "to", type: "address" },
    { name: "value", type: "uint256" },
    { name: "validAfter", type: "uint256" },
    { name: "validBefore", type: "uint256" },
    { name: "nonce", type: "bytes32" },
  ],
} as const;

/** A client pays `units` into the till for a task, signed and settled on chain the way x402 does it. */
async function paid(payer: PrivateKeyAccount, units: bigint, { settle = true, record = true } = {}) {
  const block = await d.w.reads.getBlock();
  const message = { from: payer.address, to: d.tillAddress, value: units, validAfter: 0n, validBefore: block.timestamp + 300n, nonce: toHex(crypto.getRandomValues(new Uint8Array(32))) };
  const signature = await payer.signTypedData({ domain: { name: "Global Dollar", version: "1", chainId: 31337, verifyingContract: USDG }, types, primaryType: "TransferWithAuthorization", message });
  const taskId = randomUUID();
  const payment = d.till.hold({ taskId, quoteId: randomUUID(), payload: { signature, authorization: { ...message, value: units.toString(), validAfter: "0", validBefore: message.validBefore.toString() } }, block: block.number });
  if (!settle) return { taskId, payment };
  const { v, r, s } = parseSignature(signature);
  const hash = await d.chains.writer(d.w.accounts.desk).writeContract({ account: d.w.accounts.desk, chain: d.chains.chain, address: USDG, abi: tokenAbi, functionName: "transferWithAuthorization", args: [message.from, message.to, message.value, 0n, message.validBefore, message.nonce, Number(v), r, s] });
  await d.w.reads.waitForTransactionReceipt({ hash });
  if (record) assert.ok(d.till.settled(payment.id, { payer: payer.address, tx: hash }));
  return { taskId, payment, hash };
}

const usedLogs = async (from: bigint) =>
  d.w.reads.getLogs({ address: USDG, event: parseAbiItem("event AuthorizationUsed(address indexed authorizer, bytes32 indexed nonce)"), args: { authorizer: d.tillAddress }, fromBlock: from, toBlock: "latest" });

test("a release survives the process dying after the till signed it and before it went out", async () => {
  const payer = await d.client(5_000_000n);
  const { taskId, payment } = await paid(payer, 1_000_000n);
  const revenue = await d.balance(d.revenue);
  d.till.decide(taskId, "release", "delivered");
  mode = "before";
  await assert.rejects(d.till.drive(payment.id), /before the broadcast/);
  assert.equal(d.till.moves(payment.id).length, 1);
  assert.equal(d.till.moves(payment.id)[0]!.state, "signed");

  const restarted = d.makeTill();
  await restarted.reconcile({ onHeld: () => {}, onVoid: () => {} });
  assert.equal(restarted.get(payment.id)!.state, "released");
  assert.equal((await d.balance(d.revenue)) - revenue, 1_000_000n);
  assert.equal(restarted.moves(payment.id).length, 1, "the same authorization went out; no second one was signed");
});

test("a release that went out before the process died is found on chain, and the money moves once", async () => {
  const payer = await d.client(5_000_000n);
  const { taskId, payment } = await paid(payer, 1_500_000n);
  const from = await d.w.reads.getBlockNumber();
  const revenue = await d.balance(d.revenue);
  d.till.decide(taskId, "release", "delivered");
  mode = "after";
  await assert.rejects(d.till.drive(payment.id), /after the broadcast/);
  assert.equal(d.till.moves(payment.id)[0]!.tx, null, "the hash was never recorded");
  // The send may still be pending when the process comes back; reconciling until the chain shows it is what a restart does.
  const restarted = d.makeTill();
  for (let i = 0; i < 20 && restarted.get(payment.id)!.state !== "released"; i++) {
    await restarted.reconcile({ onHeld: () => {}, onVoid: () => {} });
    await new Promise((r) => setTimeout(r, 50));
  }
  const done = restarted.get(payment.id)!;
  assert.equal(done.state, "released");
  assert.match(done.moved_tx!, /^0x[0-9a-f]{64}$/, "the transaction was found from the token's logs");
  assert.equal((await d.balance(d.revenue)) - revenue, 1_500_000n);
  assert.equal((await usedLogs(from)).length, 1);
});

test("an authorization that lapsed unused is replaced by a new one, and the money moves once", async () => {
  const payer = await d.client(5_000_000n);
  const { taskId, payment } = await paid(payer, 700_000n);
  const before = await d.balance(payer.address);
  d.till.decide(taskId, "refund", "failed");
  mode = "always";
  await assert.rejects(d.till.drive(payment.id));
  const first = d.till.moves(payment.id)[0]!;
  await d.later(MOVE_TTL + 5);
  mode = "ok";
  await d.till.reconcile({ onHeld: () => {}, onVoid: () => {} });
  const moves = d.till.moves(payment.id);
  assert.deepEqual(moves.map((m) => m.state), ["dead", "done"]);
  assert.equal(await d.used(d.tillAddress, first.nonce as Hex), false, "the lapsed authorization never moved anything");
  assert.equal(d.till.get(payment.id)!.state, "refunded");
  assert.equal((await d.balance(payer.address)) - before, 700_000n);
});

test("a refund goes to the payer the settlement named", async () => {
  const payer = await d.client(5_000_000n);
  const { taskId, payment } = await paid(payer, 400_000n);
  assert.equal(d.till.get(payment.id)!.payer, payer.address);
  const before = await d.balance(payer.address);
  d.till.decide(taskId, "refund", "operator");
  await d.till.drive(payment.id);
  assert.equal((await d.balance(payer.address)) - before, 400_000n);
});

test("a movement under way is not raced by the opposite decision", async () => {
  const payer = await d.client(5_000_000n);
  const { taskId, payment } = await paid(payer, 300_000n);
  let open!: () => void;
  gate = new Promise<void>((resolve) => (open = resolve));
  d.till.decide(taskId, "release", "delivered");
  const driving = d.till.drive(payment.id);
  while (d.till.moves(payment.id).length === 0) await new Promise((r) => setTimeout(r, 10));
  assert.throws(() => d.till.decide(taskId, "refund", "operator"), /already under way/);
  gate = null;
  open();
  await driving;
  assert.equal(d.till.get(payment.id)!.state, "released");
});

test("a settlement the desk never recorded is found by its authorization, with its payer and transaction", async () => {
  const payer = await d.client(5_000_000n);
  const { payment, hash } = await paid(payer, 250_000n, { record: false });
  d.store.db.prepare("update till_payments set created_at = created_at - 600 where id = ?").run(payment.id);
  const held: string[] = [];
  await d.till.reconcile({ onHeld: (p) => held.push(p.id), onVoid: () => assert.fail("not void") });
  assert.deepEqual(held, [payment.id]);
  const row = d.till.get(payment.id)!;
  assert.equal(row.state, "held");
  assert.equal(row.payer, payer.address);
  assert.equal(row.settle_tx, hash);
});

test("a payment that never settles is voided once its authorization lapses, never before", async () => {
  const payer = await d.client(5_000_000n);
  const { payment } = await paid(payer, 250_000n, { settle: false });
  d.store.db.prepare("update till_payments set created_at = created_at - 600 where id = ?").run(payment.id);
  const voided: string[] = [];
  await d.till.reconcile({ onHeld: () => assert.fail("not held"), onVoid: (p) => voided.push(p.id) });
  assert.equal(voided.length, 0);
  await d.later(400);
  await d.till.reconcile({ onHeld: () => assert.fail("not held"), onVoid: (p) => voided.push(p.id) });
  assert.deepEqual(voided, [payment.id]);
  assert.equal(d.till.get(payment.id)!.state, "void");
});

test("a payment moves in parts: releases up to a total, then the rest goes back, and nothing moves past what was paid", async () => {
  const payer = await d.client(10_000_000n);
  const { taskId, payment } = await paid(payer, 3_000_000n);
  const revenue = await d.balance(d.revenue);
  await d.till.toward(taskId, 1_000_000n, false, "the month so far");
  let row = d.till.get(payment.id)!;
  assert.equal(row.state, "held");
  assert.equal(row.released, "1000000");
  await d.till.toward(taskId, 1_000_000n, false, "the same step again");
  assert.equal(d.till.moves(payment.id).filter((m) => m.state === "done").length, 1, "a step already taken is not taken twice");
  assert.throws(() => d.till.decide(taskId, "release", "too much", 2_500_000n), /has 2000000 left in the till/);
  await d.till.toward(taskId, 1_750_000n, true, "cut short");
  row = d.till.get(payment.id)!;
  assert.equal(row.state, "split");
  assert.equal(row.released, "1750000");
  assert.equal(row.refunded, "1250000");
  assert.equal((await d.balance(d.revenue)) - revenue, 1_750_000n);
  assert.equal(await d.balance(payer.address), 7_000_000n + 1_250_000n);
  assert.equal(await d.till.toward(taskId, 3_000_000n, true, "again"), null, "a payment that has all moved is left alone");
});

test("a part cut off by a crash after its broadcast is found on chain and counted once", async () => {
  const payer = await d.client(10_000_000n);
  const { taskId, payment } = await paid(payer, 2_000_000n);
  mode = "after";
  await assert.rejects(d.till.toward(taskId, 500_000n, false, "first part"));
  assert.equal(d.till.get(payment.id)!.released, "0", "nothing is counted before the chain says so");
  const restarted = d.makeTill();
  for (let i = 0; i < 20 && restarted.get(payment.id)!.released === "0"; i++) {
    await restarted.reconcile({ onHeld: () => {}, onVoid: () => {} });
    await new Promise((r) => setTimeout(r, 50));
  }
  assert.equal(restarted.get(payment.id)!.released, "500000");
  await restarted.toward(taskId, 500_000n, true, "the rest back");
  const row = d.till.get(payment.id)!;
  assert.equal(row.state, "split");
  assert.equal(row.refunded, "1500000");
  assert.equal(d.till.moves(payment.id).filter((m) => m.state === "done").length, 2);
});
