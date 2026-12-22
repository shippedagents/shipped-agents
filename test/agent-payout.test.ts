import { test } from "node:test";
import assert from "node:assert/strict";
import { zeroHash } from "viem";
import { USDG } from "../src/chain.ts";
import { accountsOf, gasBook, periodOf } from "../src/accounts.ts";
import { agentPool, type Agent } from "../src/agents.ts";
import { invoke } from "../src/model.ts";
import { MOVE_TTL, paymentView } from "../src/settlement.ts";
import { createWorker } from "../src/worker.ts";
import { deskWorld } from "./desk-world.ts";

test("the quoted worker wallet receives only the metered charge", async (t) => {
  let offline = false;
  const d = await deskWorld({
    env: { SA_PRICE_RUN_MINUTE: "0.1", SA_RUN_PAYOUT: "agent", SA_SPECIALIST_FEE_MAX: "5" },
    submit: (send) => async (request) => {
      if (offline) throw new Error("offline before broadcast");
      return send(request);
    },
  });
  t.after(() => d.stop());
  gasBook(d.store.db);
  const account = await d.client();
  const id = await d.addAgent("pool", account);
  const client = await d.client();
  const payer = await d.client(10_000_000n);
  const agent = { id: BigInt(id), row: d.store.agents.get(id)!, account, shipped: { jobs: {} } } as unknown as Agent;
  const pool = agentPool({ ...d, desk: d.w.accounts.desk });
  const hire = async (minutes?: number) => {
    const quote = await d.quote({ product: "run", client: client.address, docsUrl: "https://docs.example.com/start", brief: "Try the quickstart and report which steps you could complete.", minutes });
    const res = await d.payer(payer)(`http://desk.test/v1/quotes/${quote.quoteId}/pay`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ signature: await d.sign(client, quote) }),
    });
    const body = await res.json() as { task: { id: string } };
    assert.equal(res.status, 202, JSON.stringify(body));
    await d.desk.idle();
    const task = d.store.tasks.get(body.task.id)!;
    assert.equal(task.state, "working", task.error ?? "");
    const payment = d.till.get(task.payment_key!)!;
    assert.equal(payment.payer, payer.address);
    assert.equal(payment.agent_wallet, minutes ? account.address : null);
    return { task, payment };
  };
  const deliver = async (seconds: number, defer = false) => {
    let at = Math.floor(Date.now() / 1000);
    const worker = createWorker({
      pause: null,
      config: d.config, store: d.store, chains: d.chains, books: d.books, policy: d.policy, enclave: d.enclave,
      pool: { get: () => agent, all: () => [agent] }, hooks: defer ? { ...d.desk.hooks, delivered: async () => undefined } : d.desk.hooks, clock: () => at,
      skills: () => ({ prompt: "", active: [] }), products: () => [], seatGate: () => assert.fail("not a seat"),
      driver: {
        async run(run) {
          at += seconds;
          const out = await invoke(run.tools.find((x) => x.name === "deliver")!, { summary: "The documentation was checked.", body: "The quickstart was reviewed.", stuck: [] }, run.transcript);
          return { stop: out.ok ? "delivered" : "deadline", text: "", refusal: null };
        },
      },
    });
    await worker.tick();
    await worker.stop();
    await d.desk.idle();
  };
  const funds = async () => Promise.all([account.address, d.revenue, payer.address, client.address, d.tillAddress].map(d.balance));

  await t.test("the destination survives a restart and an expired authorization, then the refund keeps the payout receipt", async () => {
    const { task, payment } = await hire(10);
    assert.throws(() => d.till.decide(task.id, "release", "wrong destination"), /approved wallet/);
    assert.throws(() => d.store.db.prepare("update till_payments set agent_wallet = ? where id = ?").run(d.revenue, payment.id), /wallet is fixed/);
    offline = true;
    await deliver(61);
    const delivered = d.store.tasks.get(task.id)!;
    assert.equal(delivered.state, "delivered", delivered.error ?? "");
    const [first] = d.till.moves(payment.id);
    assert.equal(first?.state, "signed");
    assert.equal(first?.to_address, account.address);
    assert.equal(first?.value, "200000");
    assert.deepEqual(await funds(), [0n, 0n, 9_000_000n, 0n, 1_000_000n]);
    await assert.rejects(pool.rotate(id), /run payment still in the till/);

    await d.travel(MOVE_TTL + 1);
    offline = false;
    const restarted = d.makeTill();
    await Promise.all([restarted.push(), restarted.drive(payment.id)]);
    const held = paymentView(restarted.get(payment.id)!);
    assert.equal(held.agentWallet, account.address);
    assert.equal(held.released, "200000");
    assert.equal(held.agentTx, held.movedTx);
    assert.match(held.agentTx!, /^0x[0-9a-f]{64}$/);
    assert.deepEqual(await funds(), [200_000n, 0n, 9_000_000n, 0n, 800_000n]);
    await d.desk.tick();
    await d.desk.idle();
    await d.desk.hooks.delivered(delivered);
    await d.desk.idle();
    const split = paymentView(restarted.get(payment.id)!);
    assert.equal(split.state, "split");
    assert.equal(split.agentTx, held.agentTx);
    assert.notEqual(split.agentTx, split.movedTx);
    assert.deepEqual(restarted.moves(payment.id).map((m) => [m.kind, m.state, m.to_address, m.value]), [
      ["release", "dead", account.address, "200000"],
      ["release", "done", account.address, "200000"],
      ["refund", "done", payer.address, "800000"],
    ]);
    assert.deepEqual(await funds(), [200_000n, 0n, 9_800_000n, 0n, 0n]);
    const book = d.books(id);
    const sweep = book.authorize(d.policy, account.address, {
      kind: "sweep", scope: `task:${task.id}`, agentId: id, client: null, product: null, mark: null, skill: null,
      chainId: d.config.chainId, asset: USDG, amount: 200_000n, to: d.revenue, purpose: "Internal transfer",
    });
    book.settle(sweep.seq, zeroHash);
    const report = accountsOf(d).report(periodOf({}), { task: task.id });
    assert.deepEqual(report.totals.filter((r) => r.item === "revenue").map((r) => [r.label, r.amount]), [["agent_wallet", "0.2"]]);
    assert.deepEqual(report.totals.filter((r) => r.item === "refunded").map((r) => r.amount), ["0.8"]);
  });

  await t.test("a failed run refunds the payer in full", async () => {
    const { payment } = await hire(10);
    await deliver(600);
    const refunded = paymentView(d.till.get(payment.id)!);
    assert.equal(refunded.state, "refunded");
    assert.equal(refunded.agentTx, null);
    assert.deepEqual(await funds(), [200_000n, 0n, 9_800_000n, 0n, 0n]);
  });

  await t.test("a different wallet on the stored delivery cannot redirect a payout", async () => {
    const { task, payment } = await hire(10);
    await deliver(45, true);
    const delivered = d.store.tasks.get(task.id)!;
    assert.equal(d.till.get(payment.id)?.want, null);
    const changed = { ...JSON.parse(delivered.deliverable!), agentWallet: d.revenue };
    d.store.tasks.update(task.id, { deliverable: JSON.stringify(changed) });
    await d.desk.tick();
    await d.desk.idle();
    assert.equal(d.till.get(payment.id)?.state, "refunded");
    assert.deepEqual(await funds(), [200_000n, 0n, 9_800_000n, 0n, 0n]);
  });

  for (const change of ["transcript", "attestation", "development evidence"] as const) {
    await t.test(`a direct payout rejects changed ${change}`, async () => {
      const { task, payment } = await hire(10);
      await deliver(45, true);
      const report = JSON.parse(d.store.tasks.get(task.id)!.report!);
      if (change === "transcript") report.transcript[0].text = "another brief";
      if (change === "attestation") report.attestation.reportData = zeroHash;
      d.store.tasks.update(task.id, { report: JSON.stringify(report) });
      const dev = d.config.dev;
      try {
        if (change === "development evidence") d.config.dev = false;
        await d.desk.tick();
        await d.desk.idle();
        assert.equal(d.till.get(payment.id)?.state, "refunded");
        assert.deepEqual(await funds(), [200_000n, 0n, 9_800_000n, 0n, 0n]);
      } finally {
        d.config.dev = dev;
      }
    });
  }

  await t.test("the till never reports a direct payout without its transfer receipt", async () => {
    const { payment } = await hire(10);
    offline = true;
    await deliver(45);
    offline = false;
    const obscured = new Proxy(d.w.reads, {
      get(target, key) {
        if (key !== "waitForTransactionReceipt") return Reflect.get(target, key);
        return async (request: Parameters<typeof target.waitForTransactionReceipt>[0]) => ({
          ...await target.waitForTransactionReceipt(request), logs: [],
        });
      },
    });
    const retry = d.makeTill(obscured);
    await assert.rejects(retry.drive(payment.id), /receipt does not show/);
    assert.equal(retry.get(payment.id)?.agent_tx, null);
    assert.equal(retry.get(payment.id)?.released, "0");

    const recovered = d.makeTill();
    await recovered.push();
    assert.equal(recovered.get(payment.id)?.released, "100000");
    assert.equal(recovered.moves(payment.id).length, 1);
    assert.equal(recovered.get(payment.id)?.agent_tx, recovered.moves(payment.id)[0]!.tx);
    await d.desk.tick();
    await d.desk.idle();
    assert.deepEqual(await funds(), [300_000n, 0n, 9_700_000n, 0n, 0n]);
  });

  await t.test("a fixed-price run still pays the desk", async () => {
    const { payment } = await hire();
    await deliver(61);
    const fixed = paymentView(d.till.get(payment.id)!);
    assert.equal(fixed.state, "released");
    assert.ok(!("agentWallet" in fixed));
    assert.deepEqual(await funds(), [300_000n, 2_000_000n, 7_700_000n, 0n, 0n]);
  });
});
