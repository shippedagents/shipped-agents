import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { zeroAddress, type Address } from "viem";
import { agentPool } from "../src/agents.ts";
import { accountsOf, gasBook, periodOf } from "../src/accounts.ts";
import { MOVE_TTL, paymentView } from "../src/settlement.ts";
import { deskWorld, type DeskWorld } from "./desk-world.ts";

let d: DeskWorld;
let offline: Address | null = null;
before(async () => {
  d = await deskWorld({
    env: { SA_PRICE_RUN_MINUTE: "0.1", SA_RUN_PAYOUT: "agent", SA_SPECIALIST_FEE_MAX: "5", SA_POOL_AGENTS: "10" },
    submit: (send) => async (request) => {
      if (request.args[1] === offline) throw new Error("offline before broadcast");
      return send(request);
    },
  });
  gasBook(d.store.db);
});
after(() => d.stop());

async function setup() {
  offline = null;
  const lead = await d.client();
  const worker = await d.client();
  const client = await d.client();
  const payer = await d.client(2_000_000n);
  const id = await d.addAgent("pool", lead);
  const agentId = await d.addAgent("pool", worker);
  const specialist = { agentId, wallet: worker.address, fee: "250000" };
  const request = {
    product: "run", mode: "task", agent: id, client: client.address, minutes: 10,
    brief: "Identify the lowest freight rate from these published sources.",
    specialist: { agent: agentId, fee: "0.25", brief: "Check that both rates cover the same distance." },
  };
  const quote = await d.quote(request);
  const res = await d.payer(payer)(`http://desk.test/v1/quotes/${quote.quoteId}/pay`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ signature: await d.sign(client, quote) }),
  });
  const reply = await res.json() as { task: { id: string } };
  assert.equal(res.status, 202, JSON.stringify(reply));
  await d.desk.idle();
  const task = reply.task.id;
  const payment = d.till.forTask(task)[0]!;
  assert.equal(payment.state, "held");
  assert.equal(payment.amount, "1250000");
  assert.equal(payment.payer, payer.address);
  assert.deepEqual(paymentView(payment).specialist, { ...specialist, paid: "0", tx: null });
  const balances = () => Promise.all([lead.address, worker.address, payer.address, d.tillAddress, client.address, d.revenue].map(d.balance));
  return { lead, specialist, task, payment, balances, payer, request };
}

test("the payer's unused funds go back first, so a specialist payout that cannot land holds none of them, and it resumes after expiry", async () => {
  const { lead, specialist, task, payment, balances, payer } = await setup();
  const pool = agentPool({ ...d, desk: d.w.accounts.desk });
  const row = d.store.agents.get(specialist.agentId)!;
  assert.equal(d.till.specialistBusy(row.agent_id), true);
  await assert.rejects(pool.rotate(row.agent_id), /run payment still in the till/);
  offline = specialist.wallet;
  d.till.toward(task, 485_000n, true, "delivered", lead.address, specialist);
  assert.equal(paymentView(d.till.get(payment.id)!).state, "refunding", "the change is the first step");
  await assert.rejects(d.till.drive(payment.id), /offline before broadcast/);
  // The specialist's payout is stuck; the change and the lead's payout landed anyway.
  const first = paymentView(d.till.get(payment.id)!);
  assert.deepEqual([first.state, first.released, first.refunded, first.specialist?.paid], ["releasing", "235000", "765000", "0"]);
  assert.match(first.agentTx!, /^0x[0-9a-f]{64}$/);
  assert.match(first.refundTx!, /^0x[0-9a-f]{64}$/);
  assert.deepEqual(await balances(), [235_000n, 0n, 1_515_000n, 250_000n, 0n, 0n]);
  assert.throws(() => d.till.decide(task, "refund", "override"), /approved split/);
  assert.throws(() => d.store.db.prepare("update till_payments set agent_tx = null where id = ?").run(payment.id), /payer or receipts/);
  assert.throws(() => d.store.db.prepare("update till_payments set refund_tx = null where id = ?").run(payment.id), /payer or receipts/);
  assert.throws(() => d.store.db.prepare("update till_payments set payer = ? where id = ?").run(d.revenue, payment.id), /payer or receipts/);
  assert.throws(() => d.store.db.prepare("update till_payments set specialist_due = '0' where id = ?").run(payment.id), /fixed/);
  assert.equal(d.till.specialistBusy(row.agent_id), true);
  await d.travel(MOVE_TTL + 1);
  offline = null;
  const recovered = d.makeTill();
  await Promise.all([recovered.push(), recovered.drive(payment.id), recovered.drive(payment.id)]);
  const final = paymentView(recovered.get(payment.id)!);
  assert.deepEqual([final.state, final.released, final.refunded, final.specialist?.paid], ["split", "485000", "765000", "250000"]);
  assert.deepEqual([final.agentTx, final.refundTx], [first.agentTx, first.refundTx]);
  assert.equal(final.movedTx, final.specialist!.tx);
  assert.equal(recovered.specialistBusy(row.agent_id), false);
  assert.equal(recovered.toward(task, 485_000n, true, "replay", lead.address, specialist), null);
  assert.deepEqual(await balances(), [235_000n, 250_000n, 1_515_000n, 0n, 0n, 0n]);
  assert.deepEqual(recovered.moves(payment.id).map((m) => [m.to_address, m.state, m.value]), [
    [payer.address, "done", "765000"], [lead.address, "done", "235000"], [specialist.wallet, "dead", "250000"], [specialist.wallet, "done", "250000"],
  ]);
  const accounts = accountsOf(d);
  const totals = accounts.report(periodOf({}), { task }).totals;
  assert.deepEqual(totals.filter((r) => r.item === "revenue").map((r) => [r.label, r.amount]), [["agent_wallet", "0.235"], ["specialist_wallet", "0.25"]]);
  assert.deepEqual(accounts.report(periodOf({}), { agent: row.agent_id }).totals.filter((r) => r.item === "revenue").map((r) => r.amount), ["0.25"]);
});

test("an unused specialist's entire fee returns to the payer", async () => {
  const { lead, task, payment, balances, specialist } = await setup();
  assert.throws(() => d.till.toward(task, 1_000_001n, true, "absorb fee", lead.address), /prepaid limits/);
  d.till.toward(task, 200_000n, true, "no delegation", lead.address);
  await d.makeTill().push();
  const result = paymentView(d.till.get(payment.id)!);
  assert.deepEqual(result.specialist, { ...specialist, paid: "0", tx: null });
  assert.deepEqual([result.released, result.refunded], ["200000", "1050000"]);
  assert.deepEqual(await balances(), [200_000n, 0n, 1_800_000n, 0n, 0n, 0n]);
});

test("a specialist cannot be assigned twice or redirected, and failure refunds the full ceiling", async () => {
  const { lead, specialist, payment, task, request, balances } = await setup();
  await assert.rejects(d.quote(request), /unavailable/);
  const hold = { taskId: "another", quoteId: "duplicate", block: 1n, payload: JSON.parse(payment.authorization), agentWallet: lead.address };
  assert.throws(() => d.till.hold({ ...hold, specialist }), /already working/);
  for (const patch of [{ wallet: zeroAddress }, { wallet: lead.address }, { wallet: d.tillAddress }, { fee: "1250000" }, { fee: "0" }]) {
    assert.throws(() => d.till.hold({ ...hold, specialist: { ...specialist, ...patch } }), /specialist or fee/);
  }
  for (const patch of [{ wallet: d.revenue }, { agentId: "12345" }, { fee: "250001" }]) {
    assert.throws(() => d.till.toward(task, 450_000n, true, "redirect", lead.address, { ...specialist, ...patch }), /specialist does not match/);
  }
  assert.throws(() => d.till.toward(task, 450_000n, true, "redirect", d.revenue, specialist), /prepaid limits/);
  assert.throws(() => d.till.decide(task, "release", "bypass", 450_000n, lead.address), /approved split/);
  assert.throws(() => d.store.db.prepare("update till_payments set specialist_wallet = ? where id = ?").run(d.revenue, payment.id), /fixed/);
  d.till.toward(task, 0n, true, "failed");
  await d.makeTill().push();
  const result = paymentView(d.till.get(payment.id)!);
  assert.equal(result.state, "refunded");
  assert.equal(result.agentTx, null);
  assert.equal(result.specialist!.tx, null);
  assert.deepEqual(await balances(), [0n, 0n, 2_000_000n, 0n, 0n, 0n]);
});

test("an already mined specialist payment with a lost receipt is recovered without a second send", async () => {
  const { lead, task, payment, balances, specialist } = await setup();
  let count = 0;
  const obscured = new Proxy(d.w.reads, {
    get(target, key) {
      if (key !== "waitForTransactionReceipt") return Reflect.get(target, key);
      return async (request: Parameters<typeof target.waitForTransactionReceipt>[0]) => {
        const receipt = await target.waitForTransactionReceipt(request);
        return ++count === 2 ? { ...receipt, logs: [] } : receipt;
      };
    },
  });
  d.till.toward(task, 1_250_000n, true, "all used", lead.address, specialist);
  await assert.rejects(d.makeTill(obscured).drive(payment.id), /receipt does not show/);
  assert.equal(d.till.get(payment.id)!.specialist_tx, null);
  assert.deepEqual(await balances(), [1_000_000n, 250_000n, 750_000n, 0n, 0n, 0n]);
  await d.makeTill().push();
  const result = paymentView(d.till.get(payment.id)!);
  assert.equal(result.state, "released");
  assert.equal(result.specialist!.paid, "250000");
  assert.equal(d.till.moves(payment.id).length, 2);
  assert.deepEqual(await balances(), [1_000_000n, 250_000n, 750_000n, 0n, 0n, 0n]);
});

test("independent settlement loops racing equal payouts cannot release either share twice", async () => {
  const { lead, specialist, task, payment, balances } = await setup();
  const other = d.makeTill();
  d.till.toward(task, 500_000n, true, "delivered", lead.address, specialist);
  other.toward(task, 0n, true, "stale failure");
  await Promise.all([d.till.push(), other.push()]);
  await other.push();
  const result = paymentView(d.till.get(payment.id)!);
  assert.deepEqual([result.state, result.released, result.refunded], ["split", "500000", "750000"]);
  assert.deepEqual(d.till.moves(payment.id).map((m) => m.tx), [result.refundTx, result.agentTx, result.specialist?.tx]);
  assert.deepEqual(await balances(), [250_000n, 250_000n, 1_500_000n, 0n, 0n, 0n]);
});
