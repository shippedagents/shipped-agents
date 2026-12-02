import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { parseAbiItem, parseSignature, toHex, type Address, type Hex, type PrivateKeyAccount, type PublicClient } from "viem";
import { USDG } from "../src/chain.ts";
import { DeskError } from "../src/errors.ts";
import { MOVE_TTL, tokenAbi, type Submit } from "../src/settlement.ts";
import { deskWorld, type DeskWorld } from "./desk-world.ts";
import { usdg3009Abi } from "./fixtures/usdg3009.ts";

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

const domain = { name: "Global Dollar", version: "1", chainId: 31337, verifyingContract: USDG } as const;
type Message = { from: Address; to: Address; value: bigint; validAfter: bigint; validBefore: bigint; nonce: Hex };

/** Submits a signed transfer authorization, as anyone holding it can. */
async function transfer(signer: PrivateKeyAccount, message: Message) {
  const { v, r, s } = parseSignature(await signer.signTypedData({ domain, types, primaryType: "TransferWithAuthorization", message }));
  const hash = await d.chains.writer(d.w.accounts.desk).writeContract({ account: d.w.accounts.desk, chain: d.chains.chain, address: USDG, abi: tokenAbi, functionName: "transferWithAuthorization", args: [message.from, message.to, message.value, 0n, message.validBefore, message.nonce, Number(v), r, s] });
  await d.w.reads.waitForTransactionReceipt({ hash });
  return hash;
}

/** A client pays `units` into the till for a task, signed and settled on chain the way x402 does it. */
async function paid(payer: PrivateKeyAccount, units: bigint, { settle = true, record = true } = {}) {
  const block = await d.w.reads.getBlock();
  const message: Message = { from: payer.address, to: d.tillAddress, value: units, validAfter: 0n, validBefore: block.timestamp + 300n, nonce: toHex(crypto.getRandomValues(new Uint8Array(32))) };
  const signature = await payer.signTypedData({ domain, types, primaryType: "TransferWithAuthorization", message });
  const taskId = randomUUID();
  const payment = d.till.hold({ taskId, quoteId: randomUUID(), payload: { signature, authorization: { ...message, value: units.toString(), validAfter: "0", validBefore: message.validBefore.toString() } }, block: block.number });
  if (!settle) return { taskId, payment, message };
  const hash = await transfer(payer, message);
  if (record) assert.ok(d.till.settled(payment.id, { payer: payer.address, tx: hash }));
  return { taskId, payment, message, hash };
}

/** Old enough for reconcile to check it against the chain. */
const aged = (paymentId: string) => d.store.db.prepare("update till_payments set created_at = created_at - 600 where id = ?").run(paymentId);

/** What a failed run, an operator or a closed top-up does: decide a refund of the task's payment and push it. */
async function refund(taskId: string) {
  const decided = d.till.decide(taskId, "refund", "the work failed");
  if (decided) await d.till.drive(decided.id);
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
  await restarted.push();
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
  // The send may still be pending when the process comes back; pushing until the chain shows it is what a restart does.
  const restarted = d.makeTill();
  for (let i = 0; i < 20 && restarted.get(payment.id)!.state !== "released"; i++) {
    await restarted.push();
    await new Promise((r) => setTimeout(r, 50));
  }
  const done = restarted.get(payment.id)!;
  assert.equal(done.state, "released");
  assert.match(done.moved_tx!, /^0x[0-9a-f]{64}$/, "the transaction was found from the token's logs");
  assert.equal((await d.balance(d.revenue)) - revenue, 1_500_000n);
  assert.equal((await usedLogs(from)).length, 1);
});

test("a movement whose transaction was lost is booked with it, from logs read in ranges, and a failed read is tried again", async () => {
  const payer = await d.client(5_000_000n);
  const { taskId, payment } = await paid(payer, 800_000n);
  const from = await d.w.reads.getBlockNumber();
  d.till.decide(taskId, "release", "delivered");
  mode = "after";
  await assert.rejects(d.till.drive(payment.id), /after the broadcast/);
  const move = d.till.moves(payment.id)[0]!;
  for (let i = 0; i < 100 && !(await d.used(d.tillAddress, move.nonce as Hex)); i++) await new Promise((r) => setTimeout(r, 20));
  const ranges: unknown[] = [];
  let down = true;
  const reads = new Proxy(d.w.reads, {
    get: (target, key) =>
      key === "getLogs"
        ? (args: { toBlock?: unknown }) => {
            ranges.push(args.toBlock);
            return down ? Promise.reject(new Error("the RPC is down")) : target.getLogs(args as never);
          }
        : Reflect.get(target, key),
  });
  const restarted = d.makeTill(reads);
  await restarted.push();
  assert.equal(restarted.get(payment.id)!.state, "held", "not booked as moved while its transaction cannot be read");
  down = false;
  await restarted.push();
  const done = restarted.get(payment.id)!;
  assert.equal(done.state, "released");
  assert.equal(done.moved_tx, (await usedLogs(from))[0]!.transactionHash);
  assert.ok(ranges.length > 0 && ranges.every((to) => typeof to === "bigint"), "every log read ends at a block number, never at latest");
});

test("an authorization that lapsed unused is replaced by a new one, and the money moves once", async () => {
  const payer = await d.client(5_000_000n);
  const { taskId, payment } = await paid(payer, 700_000n);
  const before = await d.balance(payer.address);
  d.till.decide(taskId, "refund", "failed");
  mode = "always";
  await assert.rejects(d.till.drive(payment.id));
  const first = d.till.moves(payment.id)[0]!;
  await d.travel(MOVE_TTL + 5);
  mode = "ok";
  await d.till.push();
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

test("checking payments against the chain never waits on a movement, and the till's own pass pushes each movement once", async () => {
  const payer = await d.client(5_000_000n);
  const { taskId, payment } = await paid(payer, 200_000n);
  let open!: () => void;
  gate = new Promise<void>((resolve) => (open = resolve));
  try {
    d.till.decide(taskId, "release", "delivered");
    const checked = await Promise.race([d.till.reconcile({ onHeld: () => {}, onVoid: () => {} }).then(() => true), new Promise((r) => setTimeout(() => r(false), 2_000))]);
    assert.equal(checked, true, "the desk's pass does not wait for the movement");
    const pushing = d.till.push();
    while (d.till.moves(payment.id).length === 0) await new Promise((r) => setTimeout(r, 10));
    assert.equal(d.till.drive(payment.id), d.till.drive(payment.id), "a payment being pushed is not queued again");
    gate = null;
    open();
    await pushing;
  } finally {
    gate = null;
    open();
  }
  assert.equal(d.till.get(payment.id)!.state, "released");
  assert.equal(d.till.moves(payment.id).length, 1);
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

test("a payment addressed to any wallet but the till is refused as a bad payment, and nothing is held", async () => {
  const payer = await d.client();
  const block = await d.w.reads.getBlock();
  const authorization = { from: payer.address, to: payer.address, value: "250000", validAfter: "0", validBefore: (block.timestamp + 300n).toString(), nonce: toHex(crypto.getRandomValues(new Uint8Array(32))) };
  const taskId = randomUUID();
  assert.throws(() => d.till.hold({ taskId, quoteId: randomUUID(), payload: { signature: "0x00", authorization }, block: block.number }), (e: unknown) => e instanceof DeskError && e.status === 400 && e.code === "bad_payment" && e.message === "The payment is not addressed to the till /v1/config names. Nothing was charged.");
  assert.deepEqual(d.till.forTask(taskId), []);
});

test("a payment that never settles is voided once its authorization lapses, never before", async () => {
  const payer = await d.client(5_000_000n);
  const { payment } = await paid(payer, 250_000n, { settle: false });
  d.store.db.prepare("update till_payments set created_at = created_at - 600 where id = ?").run(payment.id);
  const voided: string[] = [];
  await d.till.reconcile({ onHeld: () => assert.fail("not held"), onVoid: (p) => voided.push(p.id) });
  assert.equal(voided.length, 0);
  await d.travel(400);
  await d.till.reconcile({ onHeld: () => assert.fail("not held"), onVoid: (p) => voided.push(p.id) });
  assert.deepEqual(voided, [payment.id]);
  assert.equal(d.till.get(payment.id)!.state, "void");
});

test("a payment moves in parts: releases up to a total, then the rest goes back, and nothing moves past what was paid", async () => {
  const payer = await d.client(10_000_000n);
  const { taskId, payment } = await paid(payer, 3_000_000n);
  const revenue = await d.balance(d.revenue);
  /** A seat pass decides a step and the till's pass moves it. */
  const pass = async (release: bigint, final: boolean, reason: string) => {
    d.till.toward(taskId, release, final, reason);
    await d.till.push();
  };
  await pass(1_000_000n, false, "the month so far");
  let row = d.till.get(payment.id)!;
  assert.equal(row.state, "held");
  assert.equal(row.released, "1000000");
  await pass(1_000_000n, false, "the same step again");
  assert.equal(d.till.moves(payment.id).filter((m) => m.state === "done").length, 1, "a step already taken is not taken twice");
  assert.throws(() => d.till.decide(taskId, "release", "too much", 2_500_000n), /has 2000000 left in the till/);
  d.till.toward(taskId, 1_750_000n, true, "cut short");
  assert.equal(d.till.toward(taskId, 1_750_000n, true, "cut short")!.want_amount, "750000", "nothing more is decided while a step is under way");
  await d.till.push();
  assert.equal(d.till.get(payment.id)!.released, "1750000");
  await pass(1_750_000n, true, "cut short");
  row = d.till.get(payment.id)!;
  assert.equal(row.state, "split");
  assert.equal(row.released, "1750000");
  assert.equal(row.refunded, "1250000");
  assert.equal((await d.balance(d.revenue)) - revenue, 1_750_000n);
  assert.equal(await d.balance(payer.address), 7_000_000n + 1_250_000n);
  assert.equal(d.till.toward(taskId, 3_000_000n, true, "again"), null, "a payment that has all moved is left alone");
});

test("a part cut off by a crash after its broadcast is found on chain and counted once", async () => {
  const payer = await d.client(10_000_000n);
  const { taskId, payment } = await paid(payer, 2_000_000n);
  mode = "after";
  d.till.toward(taskId, 500_000n, false, "first part");
  await assert.rejects(d.till.drive(payment.id), /after the broadcast/);
  assert.equal(d.till.get(payment.id)!.released, "0", "nothing is counted before the chain says so");
  const restarted = d.makeTill();
  for (let i = 0; i < 20 && restarted.get(payment.id)!.released === "0"; i++) {
    await restarted.push();
    await new Promise((r) => setTimeout(r, 50));
  }
  assert.equal(restarted.get(payment.id)!.released, "500000");
  restarted.toward(taskId, 500_000n, true, "the rest back");
  await restarted.push();
  const row = d.till.get(payment.id)!;
  assert.equal(row.state, "split");
  assert.equal(row.refunded, "1500000");
  assert.equal(d.till.moves(payment.id).filter((m) => m.state === "done").length, 2);
});

test("a payer who cancels the authorization is never booked as paid, and no refund pays them out of other clients' money", async () => {
  await paid(await d.client(20_000_000n), 10_000_000n);
  const spender = await d.client();
  const { taskId, payment, message } = await paid(spender, 2_000_000n, { settle: false });
  const { v, r, s } = parseSignature(await spender.signTypedData({ domain, types: { CancelAuthorization: [{ name: "authorizer", type: "address" }, { name: "nonce", type: "bytes32" }] }, primaryType: "CancelAuthorization", message: { authorizer: spender.address, nonce: message.nonce } }));
  await d.w.reads.waitForTransactionReceipt({ hash: await d.chains.writer(d.w.accounts.desk).writeContract({ account: d.w.accounts.desk, chain: d.chains.chain, address: USDG, abi: usdg3009Abi, functionName: "cancelAuthorization", args: [spender.address, message.nonce, Number(v), r, s] }) });
  assert.equal(await d.used(spender.address, message.nonce), true, "the token reports a cancelled nonce as used");
  const pool = await d.balance(d.tillAddress);
  aged(payment.id);
  const held: string[] = [];
  const voided: string[] = [];
  const reconcile = () => d.till.reconcile({ onHeld: (p) => held.push(p.id), onVoid: (p) => voided.push(p.id) });

  await reconcile();
  await refund(taskId);
  assert.equal(d.till.get(payment.id)!.state, "pending", "left pending while the authorization could still settle");
  await d.travel(400);
  await reconcile();
  await refund(taskId);
  assert.ok(!held.includes(payment.id));
  assert.ok(voided.includes(payment.id));
  assert.equal(d.till.get(payment.id)!.state, "void");
  assert.equal(await d.balance(spender.address), 0n);
  assert.equal(await d.balance(d.tillAddress), pool);
});

for (const [what, units, spend] of [
  ["a 0-value transfer to themselves", 0n, (a: PrivateKeyAccount) => ({ to: a.address, value: 0n })],
  ["a smaller transfer to the till", 1n, () => ({ to: d.tillAddress, value: 1n })],
] as const) {
  test(`a payer who spends the nonce on ${what} is never booked as paid, and no refund pays them out of other clients' money`, async () => {
    await paid(await d.client(20_000_000n), 10_000_000n);
    const spender = await d.client(units);
    const { taskId, payment, message } = await paid(spender, 2_000_000n, { settle: false });
    await transfer(spender, { ...message, ...spend(spender) });
    const pool = await d.balance(d.tillAddress);
    aged(payment.id);
    const held: string[] = [];
    const voided: string[] = [];
    await d.till.reconcile({ onHeld: (p) => held.push(p.id), onVoid: (p) => voided.push(p.id) });
    await refund(taskId);
    assert.ok(!held.includes(payment.id));
    assert.ok(voided.includes(payment.id), "the nonce was spent on another transfer, so it is void at once");
    assert.equal(d.till.get(payment.id)!.state, "void");
    assert.equal(await d.balance(spender.address), 0n);
    assert.equal(await d.balance(d.tillAddress), pool);
  });
}

test("a settlement is not booked while its transaction cannot be read, and is once it can", async () => {
  const payer = await d.client(5_000_000n);
  const { payment, hash } = await paid(payer, 250_000n, { record: false });
  aged(payment.id);
  const blind = d.makeTill(new Proxy(d.w.reads, { get: (reads, key) => (key === "getLogs" ? () => Promise.reject(new Error("the RPC is down")) : Reflect.get(reads, key)) }));
  const held: string[] = [];
  const voided: string[] = [];
  await blind.reconcile({ onHeld: (p) => held.push(p.id), onVoid: (p) => voided.push(p.id) });
  assert.ok(!held.includes(payment.id) && !voided.includes(payment.id));
  assert.equal(d.till.get(payment.id)!.state, "pending");
  await d.till.reconcile({ onHeld: (p) => held.push(p.id), onVoid: (p) => voided.push(p.id) });
  assert.ok(held.includes(payment.id));
  assert.equal(d.till.get(payment.id)!.settle_tx, hash);
});

test("a movement that landed is not signed again when a node behind the chain still reads it as unused", async () => {
  const payer = await d.client(5_000_000n);
  const { taskId, payment } = await paid(payer, 600_000n);
  const before = await d.balance(payer.address);
  d.till.decide(taskId, "refund", "failed");
  mode = "before";
  await assert.rejects(d.till.drive(payment.id), /before the broadcast/);
  // The refund goes out after all, and the till never hears back.
  const move = d.till.moves(payment.id)[0]!;
  const { v, r, s } = parseSignature(move.signature as Hex);
  await d.w.reads.waitForTransactionReceipt({ hash: await d.chains.writer(d.w.accounts.desk).writeContract({ account: d.w.accounts.desk, chain: d.chains.chain, address: USDG, abi: tokenAbi, functionName: "transferWithAuthorization", args: [d.tillAddress, move.to_address as Address, BigInt(move.value), 0n, BigInt(move.valid_before), move.nonce as Hex, Number(v), r, s] }) });
  await d.travel(MOVE_TTL + 5);
  // A node behind answers for its own latest block, from before the refund landed.
  const behind = d.makeTill(new Proxy(d.w.reads, {
    get: (reads, key) => (key === "readContract" ? (args: Parameters<PublicClient["readContract"]>[0]) => (args.functionName === "authorizationState" && args.blockNumber === undefined ? Promise.resolve(false) : reads.readContract(args)) : Reflect.get(reads, key)),
  }));
  await behind.push();
  assert.deepEqual(d.till.moves(payment.id).map((m) => m.state), ["done"]);
  assert.equal(d.till.get(payment.id)!.state, "refunded");
  assert.equal((await d.balance(payer.address)) - before, 600_000n, "the refund moved once");
});
