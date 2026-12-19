import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { decodePaymentSignatureHeader } from "@x402/core/http";
import { parseSignature, type Hex } from "viem";
import { USDG, USDG_DOMAIN } from "../src/chain.ts";
import { tokenAbi } from "../src/settlement.ts";
import { deskWorld, until, type DeskWorld } from "./desk-world.ts";

const transferTypes = {
  TransferWithAuthorization: [
    { name: "from", type: "address" },
    { name: "to", type: "address" },
    { name: "value", type: "uint256" },
    { name: "validAfter", type: "uint256" },
    { name: "validBefore", type: "uint256" },
    { name: "nonce", type: "bytes32" },
  ],
} as const;

let d: DeskWorld;
let seatId: string;

let screened = 0;
before(async () => {
  d = await deskWorld({
    screen: async (terms) => {
      screened++;
      if (terms.brief.includes("Screen me out")) return { decision: "decline", code: "out_of_scope", reason: "The desk does not take this brief.", retryAfter: null };
      if (terms.brief.includes("Screen me later")) return { decision: "retry", code: "unavailable", reason: "The review is not available. Try again in 2 minutes.", retryAfter: 120 };
      if (terms.brief.includes("Screen me never")) return { decision: "retry", code: "screen_off", reason: "This desk has no model key, so it cannot review briefs and takes no work.", retryAfter: null };
      return { decision: "take", code: "taken", reason: "Taken.", retryAfter: null };
    },
  });
  await d.addAgent("pool");
  seatId = await d.addAgent("seat");
});
after(() => d.stop());

const run = (client: string) => ({ product: "run", client, docsUrl: "https://docs.example.com/start", brief: "Sign up and make a first paid call using only the public docs." });
const seat = (client: string) => ({ product: "seat", client, brief: "Answer our partner inbox and keep notes on every thread." });
const RUN = 2_000_000n;
const SEAT = 3_000_000n;

async function paidRun() {
  const buyer = await d.client(10_000_000n);
  const q = await d.quote(run(buyer.address));
  const signature = await d.sign(buyer, q);
  const res = await d.payer(buyer)(`http://desk.test/v1/quotes/${q.quoteId}/pay`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ signature }) });
  const body = (await res.json()) as { task: { id: string } };
  assert.equal(res.status, 202, JSON.stringify(body));
  return { buyer, q, signature, taskId: body.task.id };
}

test("a run's payment lands in the till, its engagement opens after settlement, and delivery releases it to revenue", async () => {
  const tillBefore = await d.balance(d.tillAddress);
  const { buyer, taskId } = await paidRun();
  assert.equal((await d.balance(d.tillAddress)) - tillBefore, RUN);
  assert.equal(await d.balance(d.revenue), 0n);
  const payment = d.till.forTask(taskId)[0]!;
  assert.equal(payment.payer, buyer.address);
  assert.equal(payment.state, "held");

  await until(() => d.store.tasks.get(taskId)!.state === "working", "the engagement to open");
  const task = d.store.tasks.get(taskId)!;
  assert.ok(await d.w.reader.isEngaged(BigInt(task.agent_id), buyer.address, BigInt(Math.floor(Date.now() / 1000))));

  d.store.tasks.update(taskId, { state: "delivered", report: "{}" });
  await d.desk.hooks.delivered(d.store.tasks.get(taskId)!);
  await until(() => d.till.get(payment.id)!.state === "released", "the release");
  assert.equal(await d.balance(d.revenue), RUN);
  const view = (await (await d.request(`/v1/tasks/${taskId}`)).json()) as { payment: { state: string; movedTx: string } };
  assert.equal(view.payment.state, "released");
  assert.match(view.payment.movedTx, /^0x[0-9a-f]{64}$/);
});

test("a failed run's payment goes back to the wallet that paid, from the till, on its own", async () => {
  const { buyer, taskId } = await paidRun();
  await until(() => d.store.tasks.get(taskId)!.state === "working", "the engagement to open");
  const after = await d.balance(buyer.address);
  const revenue = await d.balance(d.revenue);

  d.store.tasks.update(taskId, { state: "failed", error: "The model declined the brief." });
  await d.desk.hooks.failed(d.store.tasks.get(taskId)!, "The model declined the brief.");
  const payment = d.till.forTask(taskId)[0]!;
  await until(() => d.till.get(payment.id)!.state === "refunded", "the refund");
  assert.equal((await d.balance(buyer.address)) - after, RUN);
  assert.equal(await d.balance(d.revenue), revenue);
  const task = d.store.tasks.get(taskId)!;
  assert.match(task.error!, /^The model declined the brief\. Your payment of 2 USDG goes back to 0x/);
  assert.ok(!/refund owed/i.test(task.error!));
});

test("a payment the desk could not check because the chain did not answer is a 503 to try again: nothing is charged or held, and the same payment goes through after", async () => {
  const buyer = await d.client(10_000_000n);
  const q = await d.quote(run(buyer.address));
  const signature = await d.sign(buyer, q);
  const before = await d.balance(buyer.address);
  const pay = () => d.payer(buyer)(`http://desk.test/v1/quotes/${q.quoteId}/pay`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ signature }) });
  d.chainDown.payer = true;
  let res: Response;
  try {
    res = await pay();
  } finally {
    d.chainDown.payer = false;
  }
  const body = (await res.json()) as { error: string; detail: string };
  assert.equal(res.status, 503, JSON.stringify(body));
  assert.deepEqual(body, { error: "chain_unavailable", detail: "The desk could not reach the chain to check your payment. Nothing was charged. Try again in a minute." });
  assert.equal(res.headers.get("retry-after"), "60");
  assert.equal(res.headers.get("payment-required"), null, "no longer an x402 refusal");
  assert.equal(await d.balance(buyer.address), before);
  assert.equal(d.store.tasks.forQuote(q.quoteId), undefined, "nothing was recorded for it");

  const again = await pay();
  assert.equal(again.status, 202, await again.clone().text());
  assert.equal(before - (await d.balance(buyer.address)), RUN);
});

test("paying again with the same signature returns the same task and charges nothing", async () => {
  const { buyer, q, signature, taskId } = await paidRun();
  const balance = await d.balance(buyer.address);
  const seen: Request[] = [];
  const res = await d.payer(buyer, undefined, seen)(`http://desk.test/v1/quotes/${q.quoteId}/pay`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ signature }) });
  assert.equal(res.status, 200);
  assert.equal(((await res.json()) as { task: { id: string } }).task.id, taskId);
  assert.equal(seen.length, 1, "no payment was even asked for");
  assert.equal(await d.balance(buyer.address), balance);
  assert.equal(d.till.forTask(taskId).length, 1);
});

test("two clients race for one seat: the first to pay gets it and the losing payment is never settled", async () => {
  const a = await d.client(10_000_000n);
  const b = await d.client(10_000_000n);
  const qa = await d.quote(seat(a.address));
  const qb = await d.quote(seat(b.address));
  assert.equal(qa.terms && (qa.terms as { agentId: string }).agentId, seatId);
  assert.equal((qb.terms as { agentId: string }).agentId, seatId, "an open quote does not block a seat");
  const [sa, sb] = [await d.sign(a, qa), await d.sign(b, qb)];
  const seenA: Request[] = [];
  const seenB: Request[] = [];
  const pay = (who: typeof a, q: typeof qa, signature: Hex, seen: Request[]) => d.payer(who, undefined, seen)(`http://desk.test/v1/quotes/${q.quoteId}/pay`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ signature }) });
  const tillBefore = await d.balance(d.tillAddress);
  const [ra, rb] = await Promise.all([pay(a, qa, sa, seenA), pay(b, qb, sb, seenB)]);
  const statuses = [ra.status, rb.status].sort();
  assert.deepEqual(statuses, [202, 409], `${ra.status} ${await ra.clone().text()} / ${rb.status} ${await rb.clone().text()}`);
  const [winner, loser, loserSeen, loserBody] = ra.status === 202 ? [a, b, seenB, await rb.json()] : [b, a, seenA, await ra.json()];
  assert.equal((loserBody as { error: string }).error, "seat_taken");

  assert.equal((await d.balance(d.tillAddress)) - tillBefore, SEAT, "exactly one seat payment reached the till");
  assert.equal(await d.balance(loser.address), 10_000_000n, "the loser kept every unit");
  for (const req of loserSeen) {
    const header = req.headers.get("payment-signature");
    if (!header) continue;
    const auth = (decodePaymentSignatureHeader(header).payload as { authorization: { from: `0x${string}`; nonce: Hex } }).authorization;
    assert.equal(await d.used(auth.from, auth.nonce), false, "the loser's authorization was never used");
  }
  await until(() => d.store.agents.get(seatId)!.status === "active", "the seat to start");
  const held = d.desk.seatOf(seatId)!;
  assert.equal(held.client, winner.address);
  const kept = d.till.forTask(held.id)[0]!;
  assert.equal(kept.state, "held", "a seat's fee stays in the till and moves to revenue as its month is used");
  assert.equal(kept.released, "0");

  // Once the seat is taken, the loser is refused before any payment is asked for.
  const seen: Request[] = [];
  const again = await d.payer(loser, undefined, seen)(`http://desk.test/v1/quotes/${(loser === a ? qa : qb).quoteId}/pay`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ signature: loser === a ? sa : sb }) });
  assert.equal(again.status, 409);
  assert.equal(seen.length, 1);
  assert.equal(again.headers.get("payment-required"), null);
});

test("a loser that reaches the handler is refused there, and nothing is recorded for it", async () => {
  const id = await d.addAgent("seat");
  const a = await d.client(10_000_000n);
  const b = await d.client(10_000_000n);
  const qa = await d.quote(seat(a.address));
  const qb = await d.quote(seat(b.address));
  assert.equal((qa.terms as { agentId: string }).agentId, id);
  const authorization = (from: `0x${string}`, nonce: string) => ({ signature: `0x${"11".repeat(65)}`, authorization: { from, to: d.tillAddress, value: SEAT.toString(), validAfter: "0", validBefore: String(Math.floor(Date.now() / 1000) + 300), nonce } });
  await d.desk.holdPaid(qa.quoteId, await d.sign(a, qa), authorization(a.address, `0x${"01".repeat(32)}`));
  await assert.rejects(d.desk.holdPaid(qb.quoteId, await d.sign(b, qb), authorization(b.address, `0x${"02".repeat(32)}`)), { code: "seat_taken" });
  assert.equal(d.store.tasks.forQuote(qb.quoteId), undefined);
  assert.equal(d.store.quotes.get(qb.quoteId)!.status, "open", "the loser's quote stays open for when the seat frees up");
});

test("the worker's hooks can fire twice after a crash and the money still moves once", async () => {
  const delivered = await paidRun();
  await until(() => d.store.tasks.get(delivered.taskId)!.state === "working", "the run to start");
  d.store.tasks.update(delivered.taskId, { state: "delivered", report: "{}" });
  const revenue = await d.balance(d.revenue);
  const task = d.store.tasks.get(delivered.taskId)!;
  await Promise.all([d.desk.hooks.delivered(task), d.desk.hooks.delivered(task)]);
  const released = d.till.forTask(delivered.taskId)[0]!;
  await until(() => d.till.get(released.id)!.state === "released", "the release");
  await d.desk.hooks.delivered(d.store.tasks.get(delivered.taskId)!);
  await d.till.reconcile({ onHeld: () => {}, onVoid: () => {} });
  assert.equal((await d.balance(d.revenue)) - revenue, RUN);
  assert.equal(d.till.moves(released.id).filter((m) => m.state === "done").length, 1);

  const failed = await paidRun();
  await until(() => d.store.tasks.get(failed.taskId)!.state === "working", "the run to start");
  d.store.tasks.update(failed.taskId, { state: "failed", error: "The model declined the brief." });
  const before = await d.balance(failed.buyer.address);
  const row = d.store.tasks.get(failed.taskId)!;
  await Promise.all([d.desk.hooks.failed(row, "The model declined the brief."), d.desk.hooks.failed(row, "The model declined the brief.")]);
  const refunded = d.till.forTask(failed.taskId)[0]!;
  await until(() => d.till.get(refunded.id)!.state === "refunded", "the refund");
  await d.desk.hooks.failed(d.store.tasks.get(failed.taskId)!, "The model declined the brief.");
  await d.till.reconcile({ onHeld: () => {}, onVoid: () => {} });
  assert.equal((await d.balance(failed.buyer.address)) - before, RUN);
  assert.equal(d.till.moves(refunded.id).filter((m) => m.state === "done").length, 1);
  assert.equal((d.store.tasks.get(failed.taskId)!.error!.match(/goes back to/g) ?? []).length, 1, "the refund line is written once");
});


test("a payment whose request ended before settlement frees the seat at once, and goes back if it settles later", async () => {
  await d.addAgent("seat");
  const a = await d.client(10_000_000n);
  const q = await d.quote(seat(a.address));
  const id = (q.terms as { agentId: string }).agentId;
  const message = { from: a.address, to: d.tillAddress, value: SEAT, validAfter: 0n, validBefore: (await d.w.reads.getBlock()).timestamp + 300n, nonce: `0x${"04".repeat(32)}` as Hex };
  const signature = await a.signTypedData({ domain: { ...USDG_DOMAIN, chainId: 31337, verifyingContract: USDG }, types: transferTypes, primaryType: "TransferWithAuthorization", message });
  const payload = { signature, authorization: { ...message, value: SEAT.toString(), validAfter: "0", validBefore: message.validBefore.toString() } };
  const task = await d.desk.holdPaid(q.quoteId, await d.sign(a, q), payload);
  d.desk.canceled(payload, "The connection closed before settlement.");
  assert.equal(d.store.tasks.get(task.id)!.state, "failed");
  assert.equal(d.store.agents.get(id)!.status, "idle", "the seat is free again at once");

  // Whoever holds the signed authorization can still submit it while it is valid.
  const till = await d.balance(d.tillAddress);
  const { v, r, s } = parseSignature(signature);
  await d.w.reads.waitForTransactionReceipt({ hash: await d.chains.writer(d.w.accounts.desk).writeContract({ account: d.w.accounts.desk, chain: d.chains.chain, address: USDG, abi: tokenAbi, functionName: "transferWithAuthorization", args: [message.from, message.to, message.value, 0n, message.validBefore, message.nonce, Number(v), r, s] }) });
  assert.equal(await d.balance(a.address), 10_000_000n - SEAT);
  d.store.db.prepare("update till_payments set created_at = created_at - 600 where task_id = ?").run(task.id);
  await d.desk.tick();
  await d.till.push();
  await until(() => d.till.forTask(task.id)[0]!.state === "refunded", "the late payment to go back");
  assert.equal(await d.balance(a.address), 10_000_000n, "the payer has every unit back");
  assert.equal(await d.balance(d.tillAddress), till, "nothing of it stays in the till");
  assert.match(d.store.tasks.get(task.id)!.error!, /settled after its request had ended.*goes back to/);
  assert.equal(d.store.tasks.get(task.id)!.state, "failed");
  d.store.agents.setStatus(id, "retired");
});

test("a payment whose settlement is unconfirmed waits for the chain; one that never settled is voided and frees the seat", async () => {
  const id = await d.addAgent("seat");
  const a = await d.client(10_000_000n);
  const q = await d.quote(seat(a.address));
  assert.equal((q.terms as { agentId: string }).agentId, id);
  const now = Math.floor(Date.now() / 1000);
  const payload = { signature: `0x${"11".repeat(65)}`, authorization: { from: a.address, to: d.tillAddress, value: SEAT.toString(), validAfter: "0", validBefore: String(now + 120), nonce: `0x${"03".repeat(32)}` } };
  const task = await d.desk.holdPaid(q.quoteId, await d.sign(a, q), payload);
  assert.equal(d.store.agents.get(id)!.status, "reserved");
  d.desk.settleFailed(payload, "settlement_pending");
  assert.equal(d.store.tasks.get(task.id)!.state, "paying", "pending settlement keeps the task waiting");
  d.store.db.prepare("update till_payments set created_at = created_at - 600").run();
  await d.desk.tick();
  assert.equal(d.store.tasks.get(task.id)!.state, "paying", "still valid: the chain has not decided");
  await d.later(600);
  await d.desk.tick();
  const failed = d.store.tasks.get(task.id)!;
  assert.equal(failed.state, "failed");
  assert.match(failed.error!, /nothing was charged/);
  assert.equal(d.till.forTask(task.id)[0]!.state, "void");
  assert.equal(d.store.agents.get(id)!.status, "idle");
});

test("a brief the screen declines, or cannot judge yet, is refused before any payment is asked for", async () => {
  const buyer = await d.client(10_000_000n);
  for (const [phrase, status, code] of [["Screen me out", 422, "declined"], ["Screen me later", 503, "screening_unavailable"], ["Screen me never", 503, "screening_unavailable"]] as const) {
    const q = await d.quote({ ...run(buyer.address), brief: `Sign up from the public docs and make one paid call. ${phrase}.` });
    const seen: Request[] = [];
    const res = await d.payer(buyer, undefined, seen)(`http://desk.test/v1/quotes/${q.quoteId}/pay`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ signature: await d.sign(buyer, q) }) });
    assert.equal(res.status, status);
    const body = (await res.json()) as { error: string; detail: string };
    assert.equal(body.error, code);
    assert.match(body.detail, /Nothing was charged\.$/);
    assert.equal(seen.length, 1, "no payment was asked for");
    if (phrase === "Screen me later") assert.equal(res.headers.get("retry-after"), "120");
    if (phrase === "Screen me never") {
      assert.equal(res.headers.get("retry-after"), null, "asking again never helps a desk with no model key");
      assert.equal(body.detail, "This desk has no model key, so it cannot review briefs and takes no work. Nothing was charged.");
    }
  }
  assert.equal(await d.balance(buyer.address), 10_000_000n);
  assert.ok(screened >= 3);
});

test("a quote too close to its end to record the engagement after payment is refused before any payment is asked for", async () => {
  const buyer = await d.client(10_000_000n);
  const q = await d.quote(run(buyer.address));
  d.store.db.prepare("update quotes set expires_at = ? where id = ?").run(Math.floor(Date.now() / 1000) + 300, q.quoteId);
  const seen: Request[] = [];
  const res = await d.payer(buyer, undefined, seen)(`http://desk.test/v1/quotes/${q.quoteId}/pay`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ signature: await d.sign(buyer, q) }) });
  assert.equal(res.status, 410);
  assert.equal(((await res.json()) as { error: string }).error, "quote_expired");
  assert.equal(seen.length, 1, "no payment was asked for");
  assert.equal(await d.balance(buyer.address), 10_000_000n);
});

test("a payment authorization that stays valid past the payment window is refused, and nothing is reserved for it", async () => {
  await d.addAgent("seat");
  const a = await d.client(10_000_000n);
  const q = await d.quote(seat(a.address));
  const agentId = (q.terms as { agentId: string }).agentId;
  const payload = { signature: `0x${"11".repeat(65)}`, authorization: { from: a.address, to: d.tillAddress, value: SEAT.toString(), validAfter: "0", validBefore: String(Math.floor(Date.now() / 1000) + 86_400), nonce: `0x${"04".repeat(32)}` } };
  await assert.rejects(d.desk.holdPaid(q.quoteId, await d.sign(a, q), payload), { status: 400, code: "bad_payment" });
  assert.equal(d.store.tasks.forQuote(q.quoteId), undefined);
  assert.equal(d.store.quotes.get(q.quoteId)!.status, "open");
  assert.equal(d.store.agents.get(agentId)!.status, "idle");
});
