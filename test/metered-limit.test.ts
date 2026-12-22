import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { backup } from "node:sqlite";
import { test } from "node:test";
import type { PrivateKeyAccount } from "viem/accounts";
import type { Agent } from "../src/agents.ts";
import { submitHash } from "../src/catalog.ts";
import { USDG } from "../src/chain.ts";
import { runBudget, runCount } from "../src/metered-limit.ts";
import { pilotGas } from "../src/pilot-gas.ts";
import { toBundle } from "../src/skills/check.ts";
import { catalogMessage } from "../src/skills/signed.ts";
import { openStore } from "../src/store.ts";
import { createWorker } from "../src/worker.ts";
import { deskWorld, until, type DeskWorld } from "./desk-world.ts";

const meter = { SA_PRICE_RUN_MINUTE: "0.1", SA_RUN_PAYOUT: "agent", SA_SPECIALIST_FEE_MAX: "5" };
const brief = "Check the documentation and cite each source.";
const task = { product: "run", mode: "task", minutes: 8, brief };
const fixed = { product: "run", docsUrl: "https://docs.example.com/", brief };

async function order(d: DeskWorld, payer: PrivateKeyAccount, request: object = task) {
  const quote = await d.quote({ ...request, client: payer.address });
  const signature = await d.sign(payer, quote);
  const pay = (seen?: Request[]) => d.payer(payer, undefined, seen)(`http://desk.test/v1/quotes/${quote.quoteId}/pay`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ signature }),
  });
  return { quoteId: quote.quoteId, signature, pay };
}

test("two verified payments compete for the tenth run and the loser is never charged", { timeout: 30_000 }, async (t) => {
  const d = await deskWorld({ env: {
    ...meter, SA_RUN_LIMIT: "10", SA_TASK_MODEL_CAP: "12.5", SA_RUN_MODEL_CAP: "1",
    SA_MODEL: "claude-sonnet-5-5", SA_MAX_TOKENS_PER_TURN: "8192",
  } });
  t.after(() => d.stop());
  const account = await d.client();
  const agent = await d.addAgent("pool", account);
  const client = await d.client(10_000_000n);
  const remaining = async () => ((await (await d.request("/v1/config")).json()) as { runMeter: { remaining: number } }).runMeter.remaining;
  assert.equal(await remaining(), 10);
  const first = await order(d, client);
  assert.equal((await first.pay()).status, 202);
  await d.desk.idle();

  await t.test("a restarted worker keeps the admitted model allowance or a lower current cap", async () => {
    const observed: (number | undefined)[] = [];
    for (const taskCostNanos of [12_500_000_000, null, 900_000_000]) {
      const store = openStore(d.dataDir);
      const lead = { id: BigInt(agent), row: store.agents.get(agent)!, account, shipped: { jobs: {} } } as Agent;
      try {
        const worker = createWorker({
          pause: null,
          config: { ...d.config, env: d.config.env, runLimit: undefined, runMeter: undefined, runModelNanos: undefined, taskCostNanos },
          store, chains: d.chains, books: d.books, policy: d.policy, enclave: d.enclave, hooks: d.desk.hooks,
          pool: { get: () => lead, all: () => [lead] },
          skills: () => ({ prompt: "", active: [] }), products: () => [], seatGate: () => assert.fail("not a seat"),
          driver: { async run(run) {
            observed.push(run.limits?.budget?.total);
            return { stop: "aborted", text: "", refusal: null };
          } },
        });
        await worker.tick();
        await worker.stop();
        const row = store.tasks.forQuote(first.quoteId)!;
        assert.equal(row.state, "working", row.error ?? "");
      } finally {
        store.close();
      }
    }
    assert.deepEqual(observed, [1_000_000_000, 1_000_000_000, 900_000_000]);
  });

  for (let i = 1; i < 9; i++) {
    const run = await order(d, client);
    assert.equal((await run.pay()).status, 202);
    await d.desk.idle();
  }
  const specialists = [await d.addAgent("pool"), await d.addAgent("pool")];
  const buyers = [await d.client(2_000_000n), await d.client(2_000_000n)];
  const runs = await Promise.all(buyers.map((buyer, i) => order(d, buyer, {
    ...task, agent, specialist: { agent: specialists[i], fee: "0.2", brief: "Independently verify the dates in each source." },
  })));

  await t.test("a retired meter blocks unpaid quotes before x402 but a paid quote remains readable", async () => {
    const offer = d.config.runMeter!;
    const old = runs[0]!;
    const seen: Request[] = [];
    d.config.runMeter = undefined;
    assert.equal((await old.pay(seen)).status, 409);
    assert.equal(seen.length, 1);
    assert.equal((await first.pay()).status, 200);
    for (const changes of [{ perMinute: "200000" }, { minMinutes: 9 }, { maxMinutes: 7 }, { payout: undefined }, { specialists: undefined }, { tasks: undefined }, { specialistFeeMax: "199999" }]) {
      d.config.runMeter = { ...offer, ...changes };
      await assert.rejects(d.desk.payable(old.quoteId, old.signature), { status: 409, code: "meter_changed" });
    }
    // A specialist fee at the desk's maximum is still offered.
    d.config.runMeter = { ...offer, specialistFeeMax: "200000" };
    assert.equal(await d.desk.payable(old.quoteId, old.signature), null);
    d.config.runMeter = offer;
    assert.equal(d.store.quotes.get(old.quoteId)?.status, "open");
    assert.equal(await d.balance(buyers[0]!.address), 2_000_000n);
  });

  await t.test("a task can no longer be paid if its signed API allowance exceeds the new cap", async () => {
    const owner = await d.client();
    const id = "daily-prices";
    const product = { id, name: "Daily prices", description: "Historical daily prices for a selected route.", site: "https://prices.example.com", owner: owner.address, payees: [owner.address] };
    const manifest = { schema: 2, name: id, version: "1.0.0", hosts: ["prices.example.com"], spend: [{ chainId: 31337, asset: USDG, perCall: "50000", perJob: "100000" }], payees: product.payees, secrets: [], publisher: owner.address };
    const bundle = toBundle([
      { path: "SKILL.md", kind: "file", executable: false, bytes: Buffer.from(`---\nname: ${id}\ndescription: Check daily prices.\n---\n\nRead the prices from prices.example.com.\n`) },
      { path: "shipped.json", kind: "file", executable: false, bytes: Buffer.from(JSON.stringify(manifest)) },
    ]);
    const at = Math.floor(Date.now() / 1000);
    const queued = await d.catalog.submit({ product, bundle, at, signature: await owner.signMessage({ message: catalogMessage(id, d.config.publicUrl, at, submitHash(product, bundle)) }) });
    d.catalog.approve(queued.id);
    const orderWithApi = await order(d, client, { ...task, skills: [id], apiBudget: "0.05" });
    const offer = d.config.runMeter!;
    d.config.runMeter = { ...offer, apiMax: "49999" };
    await assert.rejects(d.desk.payable(orderWithApi.quoteId, orderWithApi.signature), { code: "meter_changed" });
    d.config.runMeter = { ...offer, apiMax: "50000" };
    assert.equal(await d.desk.payable(orderWithApi.quoteId, orderWithApi.signature), null);
    d.config.runMeter = offer;
  });
  assert.equal(await remaining(), 1);
  // Both requests must pass the preliminary checks before either takes the last slot.
  const block = await d.w.reads.getBlockNumber();
  const ready = Promise.withResolvers<void>();
  let arrived = 0;
  t.mock.method(d.w.reads, "getBlockNumber", async () => {
    if (++arrived === 2) ready.resolve();
    await ready.promise;
    return block;
  }, { times: 2 });
  const attempts = await Promise.all(runs.map(run => run.pay()));
  assert.equal(arrived, 2);
  assert.deepEqual(attempts.map(r => r.status).sort(), [202, 409]);
  const loser = attempts.findIndex(r => r.status === 409);
  const winner = 1 - loser;
  const refused = runs[loser]!;
  const accepted = runs[winner]!;
  assert.equal(((await attempts[loser]!.json()) as { error: string }).error, "run_limit");
  assert.equal(await d.balance(buyers[loser]!.address), 2_000_000n);
  assert.equal(await d.balance(buyers[winner]!.address), 1_000_000n);
  assert.equal(await d.balance(d.tillAddress), 8_200_000n);
  assert.equal(runCount(d.store), 10);
  assert.equal(await remaining(), 0);
  assert.equal(d.store.quotes.get(refused.quoteId)?.status, "open");
  assert.equal(d.store.tasks.forQuote(refused.quoteId), undefined);
  await assert.rejects(d.quote({ ...task, client: client.address }), /run_limit/);
  await assert.rejects(d.desk.payable(refused.quoteId, refused.signature), { code: "run_limit" });
  const seen: Request[] = [];
  assert.equal((await refused.pay(seen)).status, 409);
  assert.equal(seen.length, 1, "no x402 challenge after the desk fills");
  const paid = d.store.tasks.forQuote(accepted.quoteId)!;
  assert.equal((await accepted.pay()).status, 200);
  assert.equal((await d.desk.payable(accepted.quoteId, accepted.signature))?.id, paid.id);
  assert.equal(runCount(d.store), 10);
  await until(() => d.store.tasks.get(paid.id)?.state === "working", "the metered engagement");
  await d.desk.fail(paid.id, "The report could not be completed.");
  await until(() => d.till.forTask(paid.id)[0]?.state === "refunded", "the full refund");
  assert.equal(await d.balance(buyers[winner]!.address), 2_000_000n);
  assert.equal(await remaining(), 0);
  assert.equal((await (await order(d, client, fixed)).pay()).status, 202);
  assert.equal(runCount(d.store), 10);
  await d.desk.idle();
  const path = join(d.dataDir, "restore");
  mkdirSync(path);
  await backup(d.store.db, join(path, "desk.sqlite"));
  const restored = openStore(path);
  try {
    assert.equal(runCount(restored), 10);
    assert.equal(restored.tasks.forQuote(accepted.quoteId)?.id, paid.id);
    assert.equal(runBudget(restored, paid.id, null), 1_000_000_000);
  } finally {
    restored.close();
  }
});

test("the admission count excludes historical hires, failed holds, duplicate authorizations and holds that lapsed unpaid", async (t) => {
  const d = await deskWorld({ env: meter });
  t.after(() => d.stop());
  await d.addAgent("pool");
  const pilot = pilotGas(d.store, d.w.reads, d.w.accounts.desk.address);
  d.store.tx(() => pilot.admit("historical", "historical-payment"));
  const prior = await order(d, await d.client(1_000_000n));
  assert.equal((await prior.pay()).status, 202);
  await d.desk.idle();
  assert.equal(runCount(d.store), 0);
  d.config.runLimit = 2;
  const payer = await d.client(2_000_000n);
  const first = await order(d, payer);
  const second = await order(d, payer, { ...fixed, minutes: 8 });
  const hold = (run: typeof first, seconds: number) => d.desk.holdPaid(run.quoteId, run.signature, {
    signature: `0x${"11".repeat(65)}`,
    authorization: {
      from: payer.address, to: d.tillAddress, value: "800000", nonce: `0x${"02".repeat(32)}`,
      validAfter: "0", validBefore: String(Math.floor(Date.now() / 1000) + seconds),
    },
  });
  await assert.rejects(hold(first, 86_400), { code: "bad_payment" });
  assert.equal(d.store.tasks.forQuote(first.quoteId), undefined);
  assert.equal(d.store.quotes.get(first.quoteId)?.status, "open");
  assert.equal(runCount(d.store), 0);
  await hold(first, 120);
  await assert.rejects(hold(second, 120), { code: "payment_used" });
  assert.equal(runCount(d.store), 1);
  assert.equal(d.store.tasks.forQuote(second.quoteId), undefined);
  assert.equal(d.store.quotes.get(second.quoteId)?.status, "open");
  assert.equal(await d.balance(payer.address), 2_000_000n);
  assert.equal((await second.pay()).status, 202);
  assert.equal(runCount(d.store), 2);
  assert.equal((await prior.pay()).status, 200);
  await assert.rejects(d.quote({ ...task, client: payer.address }), /run_limit/);
  assert.throws(() => pilot.available(), { code: "pilot_used" });

  // The first hold's authorization lapses without landing: that run never happens, so its slot goes to the next hire.
  await d.travel(181);
  await d.desk.tick();
  await d.desk.idle();
  assert.equal(d.store.tasks.forQuote(first.quoteId)?.state, "failed");
  assert.equal(runCount(d.store), 1);
  const next = await order(d, await d.client(1_000_000n));
  assert.equal((await next.pay()).status, 202);
  assert.equal(runCount(d.store), 2);
});
