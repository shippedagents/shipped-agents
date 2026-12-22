import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import Anthropic from "@anthropic-ai/sdk";
import type { BetaMessage } from "@anthropic-ai/sdk/resources/beta/messages/messages";
import { z } from "zod";
import type { Agent } from "../src/agents.ts";
import { draftOf as draftForDesk, draftRequest } from "../src/briefs.ts";
import { createClient } from "../src/client.ts";
import { checkReport, envelopeOf } from "../src/envelope.ts";
import { activeTime, matchesRunBill, runBill, runSeconds } from "../src/meter.ts";
import { gated, modelGate, NotSent } from "../src/model-gate.ts";
import { invoke, loopDriver, type Driver } from "../src/model.ts";
import type { Terms } from "../src/quote.ts";
import { createScreen } from "../src/screen.ts";
import { transcript } from "../src/transcript.ts";
import { createWorker } from "../src/worker.ts";
import { adviceOf, draftOf, emptyBuild, restoreBuild } from "../web/console.ts";
import { deskWorld } from "./desk-world.ts";

const meter = { minutes: 10, perMinute: "100000" };

test("started minutes include the first, stop at the signed ceiling and conserve the prepayment", () => {
  for (const [seconds, minutes] of [[0, 1], [1, 1], [60, 1], [61, 2], [599, 10], [600, 10], [601, 10]] as const) {
    const bill = runBill(meter, seconds);
    assert.equal(bill.seconds, Math.min(600, seconds));
    assert.equal(bill.minutes, minutes);
    assert.equal(BigInt(bill.charge), BigInt(minutes) * 100_000n);
    assert.equal(BigInt(bill.charge) + BigInt(bill.refund), 1_000_000n);
  }
  assert.throws(() => runBill(meter, -1), /active seconds/);
  const terms = { product: "run", meter } as const;
  assert.equal(runSeconds(terms, 7200), 600);
  assert.equal(runSeconds(terms, 480), 480);
  assert.equal(runSeconds({ ...terms, product: "job" }, 7200), 7200);
});

test("the attested bill must match the signed rate, active time and prepaid amount exactly", () => {
  const price = { amount: "1000000", asset: "USDG", decimals: 6, symbol: "USDG" } as const;
  const terms = { meter, price };
  const bill = runBill(meter, 61);
  assert.ok(matchesRunBill(terms, bill));
  assert.ok(matchesRunBill({ price }, undefined));
  assert.ok(!matchesRunBill(terms, undefined));
  assert.ok(!matchesRunBill({ price }, bill));
  assert.ok(!matchesRunBill({ meter, price: { ...price, amount: "1000001" } }, bill));
  for (const perMinute of ["0", "-1", "1.5", "0x186a0", "0100000", "1".repeat(90)]) {
    assert.ok(!matchesRunBill({ price, meter: { ...meter, perMinute } }, { ...bill, perMinute }));
  }
  for (const minutes of [-1, 0, 3.5, 1441]) assert.ok(!matchesRunBill({ price, meter: { ...meter, minutes } }, bill));
  for (const changed of [{ seconds: 60 }, { seconds: 601 }, { minutes: 3 }, { refund: "0" }, { charge: "0" }, { perMinute: "0" }]) {
    assert.ok(!matchesRunBill(terms, { ...bill, ...changed }));
  }
});

test("the clock stops for report checks, resumes for a rewrite and keeps only checkpointed work through a restart", async () => {
  let at = 100;
  const clock = activeTime(() => at);
  at += 40;
  await assert.rejects(clock.pause(async () => {
    at += 120;
    assert.equal(clock.seconds(), 40);
    throw new Error("rewrite");
  }), /rewrite/);
  at += 20;
  const saved = clock.seconds();
  assert.equal(saved, 60);
  at += 300;
  const resumed = activeTime(() => at, saved);
  at += 1;
  assert.equal(resumed.seconds(), 61);
});

test("overlapping pauses cover their union and cancellation at the gate resumes only the waiting clock", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const now = () => Date.now() / 1000;
  const clock = activeTime(now);
  const other = activeTime(now);
  const gate = modelGate({ requests: 4000, input: 600_000, output: 400_000 });
  const api = gated({ stream: () => assert.fail("a cancelled request was sent") }, gate);
  const stop = new AbortController();
  t.mock.timers.tick(2000);
  gate.pause(60);
  const pending = api.stream({ model: "claude-opus-5-5", messages: [], max_tokens: 100 }, { signal: stop.signal }, { pauseBilling: clock.pause }).finalMessage();
  assert.equal(gate.waiting(), 1);
  t.mock.timers.tick(3000);
  const release = Promise.withResolvers<void>();
  const check = clock.pause(() => clock.pause(() => release.promise));
  t.mock.timers.tick(5000);
  stop.abort();
  await assert.rejects(pending, NotSent);
  t.mock.timers.tick(7000);
  assert.equal(clock.seconds(), 2);
  release.resolve();
  await check;
  t.mock.timers.tick(11000);
  assert.equal(clock.seconds(), 13);
  assert.equal(other.seconds(), 28);
  assert.equal(gate.waiting(), 0);
});

test("model queue and overload waits do not consume minutes, with or without a model cost ceiling", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "sa-meter-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const bounded of [false, true]) {
    let at = 1000;
    const now = () => at;
    const clock = activeTime(now);
    const gate = modelGate({ requests: 4000, input: 600_000, output: 400_000 });
    let calls = 0;
    const api = gated({
      stream: (_params, options) => ({
        async finalMessage() {
          assert.equal(options?.maxRetries, 0);
          if (!calls++) throw new Anthropic.APIError(429, undefined, "busy", new Headers({ "retry-after": "70" }));
          at += 6;
          return {
            content: [{ type: "tool_use", id: "done", name: "deliver", input: {} }],
            model: "claude-opus-5-5", stop_reason: "tool_use",
            usage: { input_tokens: 200, output_tokens: 50, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, cache_creation: null, server_tool_use: null, iterations: null },
          } as unknown as BetaMessage;
        },
      }),
    }, { ...gate, enter: (...args) => { at += 23; return gate.enter(...args); } });
    const driver = loopDriver(api, { model: "claude-opus-5-5", effort: "high", maxTokens: 4096, compactAt: 150_000 });
    let delivered = false;
    let reservations = 0;
    const release = () => { reservations--; };
    const budget = bounded ? { remaining: () => 1_000_000_000, reserve: () => { reservations++; return Object.assign(release, { release }); } } : undefined;
    const result = await driver.run({
      system: "Rules", prompt: "Deliver.", research: false, now, pauseBilling: clock.pause, delivered: () => delivered,
      transcript: transcript(join(dir, String(bounded)), { now }),
      tools: [{ name: "deliver", description: "Deliver the report.", input: z.object({}), run: async () => (delivered = true) }],
      wait: async (seconds) => { at += seconds; },
      limits: { turns: 10, inputTokens: 100_000, outputTokens: 10_000, startedAt: at, cutoff: at + 600, wrapUpAt: at + 480, deadline: null, budget },
    });
    assert.equal(result.stop, "delivered");
    assert.equal(reservations, 0);
    assert.equal(at, 1122);
    assert.equal(clock.seconds(), 6);
  }
});

test("drafts and signed reviews keep the minute limit even when two prices are identical", async (t) => {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  const prompts: string[] = [];
  const screen = createScreen({
    db, policy: { rules: [], blocked: [] }, verifyForecast: null,
    api: {
      async create(params) {
        prompts.push(String(params.messages[0]!.content));
        const text = JSON.stringify({ decision: "take", category: "fits", reason: "The brief asks for a short report.", deliverable: "A quickstart report.", caps: "cover" });
        return { content: [{ type: "text", text }], stop_reason: "end_turn" } as unknown as BetaMessage;
      },
    },
  });
  const build = emptyBuild();
  build.product = "run";
  build.run.docsUrl = "https://docs.example.com/start";
  build.run.minutes = "10";
  build.brief = "Try the quickstart and report which steps you could complete.";
  const pricing = { workerBondBps: 1000, prices: { run: 1_000_000n, seat: 2_000_000n, jobMin: 1_000_000n, jobMax: 10_000_000n }, runMeter: { perMinute: meter.perMinute, minMinutes: 7, maxMinutes: 60 } };
  const draft = draftOf(build)!;
  const ask = draftRequest.parse(draft);
  const metered = draftForDesk(ask, pricing);
  assert.deepEqual(metered.meter, meter);
  assert.deepEqual(metered.own, [1_000_000n]);
  assert.throws(() => draftForDesk(ask, { ...pricing, runMeter: undefined }), /fixed-price/);
  const access = { wallet: "0x00000000000000000000000000000000000000c1", admit: () => null };
  const advice = await screen.advise(metered, access);
  build.check = { for: draft, advice };
  assert.deepEqual(adviceOf(restoreBuild(build)), advice);
  delete build.run.minutes;
  assert.equal(adviceOf(build), null);
  const fixed = draftForDesk(draftRequest.parse(draftOf(build)), pricing);
  await screen.advise(fixed, access);
  const terms = { ...fixed, deadline: null, skills: [], client: access.wallet, price: { amount: "1000000", decimals: 6, symbol: "USDG" } } as unknown as Terms;
  await screen.screen({ ...terms, meter });
  await screen.screen(terms);
  assert.deepEqual(prompts.map((text) => text.match(/takes at most (\d+) minutes/)?.[1]), ["10", "120", "10", "120"]);
  assert.match(prompts[2]!, /Prepaid limit: 1 USDG/);
});

async function paidRuns(t: TestContext, now = () => Math.floor(Date.now() / 1000)) {
  const d = await deskWorld({ env: { SA_PRICE_RUN_MINUTE: "0.1" } });
  t.after(() => d.stop());
  const account = await d.client();
  const id = await d.addAgent("pool", account);
  const agent = { id: BigInt(id), row: d.store.agents.get(id)!, account, shipped: { jobs: {} } } as unknown as Agent;
  const client = await d.client(5_000_000n);
  const work = (run: Driver["run"], clock = now) => createWorker({
    pause: null,
    config: d.config, store: d.store, chains: d.chains, books: d.books, policy: d.policy, enclave: d.enclave,
    pool: { get: () => agent, all: () => [agent] }, driver: { run }, hooks: d.desk.hooks, clock,
    skills: () => ({ prompt: "", active: [] }), products: () => [], seatGate: () => assert.fail("not a seat"),
  });
  async function pay(minutes?: number) {
    const q = await d.quote({ product: "run", client: client.address, docsUrl: "https://docs.example.com/start", brief: "Try the quickstart and report which steps you could complete.", minutes });
    const res = await d.payer(client)(`http://desk.test/v1/quotes/${q.quoteId}/pay`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ signature: await d.sign(client, q) }) });
    const body = await res.json() as { task: { id: string } };
    assert.equal(res.status, 202, JSON.stringify(body));
    await d.desk.idle();
    assert.equal(d.store.tasks.get(body.task.id)?.state, "working");
    return body.task.id;
  }

  return { d, work, pay, client };
}

test("commissioned run billing", async (t) => {
  let at = Math.floor(Date.now() / 1000);
  const { d, work, pay, client } = await paidRuns(t, () => at);
  const deliver: Driver["run"] = async (run) => {
    at += 31;
    const out = await invoke(run.tools.find((x) => x.name === "deliver")!, { summary: "The documentation was checked.", body: "The quickstart was reviewed.", stuck: [] }, run.transcript);
    at += 100;
    return { stop: out.ok ? "delivered" : "deadline", text: "", refusal: null };
  };

  await t.test("recovery refunds malformed delivery bills and rejects corrupted checkpoints before asking for work", async () => {
    const corrupt = await pay(10);
    d.runs.save(corrupt, {
      version: 1, startedAt: Math.floor(Date.now() / 1000), messages: [], started: [], results: {},
      turns: 1, input: 0, output: 0, notices: [], finalTurns: 0, activeSeconds: -1,
    });
    await work(async () => assert.fail("the desk resumed a corrupt checkpoint")).tick();
    await d.desk.idle();
    assert.equal(d.store.tasks.get(corrupt)?.state, "failed");
    assert.match(d.store.tasks.get(corrupt)?.error ?? "", /saved active time/);
    assert.equal(d.till.forTask(corrupt)[0]!.state, "refunded");
    const bill = runBill(meter, 61);
    for (const deliverable of ["{", ...[undefined, -1, 0.5].map((seconds) => JSON.stringify({ meter: { ...bill, seconds } }))]) {
      const invalid = await pay(10);
      d.store.tasks.move(invalid, "working", "delivered", { deliverable });
      await d.desk.tick();
      await d.desk.idle();
      assert.equal(d.till.forTask(invalid)[0]!.state, "refunded", deliverable);
      assert.equal(await d.balance(client.address), 5_000_000n);
    }
    assert.equal(await d.balance(d.revenue), 0n);
  });

  await t.test("a paid run attests active time, releases once, and returns the unused minutes on the next desk pass", async () => {
    const task = await pay(10);
    at += 180;
    const start = at;
    const first = work(async ({ checkpoint, limits }) => {
      at += 30;
      checkpoint!.save({ version: 1, startedAt: limits!.startedAt, messages: [], started: [], results: {}, turns: 1, input: 0, output: 0, notices: [], finalTurns: 0 });
      return { stop: "aborted", text: "", refusal: null };
    });
    await first.tick();
    await first.stop();
    assert.equal(d.runs.load(task)?.activeSeconds, 30);
    at += 120;
    let cutoff = 0;
    await work((run) => {
      cutoff = run.limits!.cutoff;
      return deliver(run);
    }).tick();
    assert.equal(cutoff - start, 600);
    const delivered = d.store.tasks.get(task)!;
    assert.equal(delivered.state, "delivered", delivered.error ?? "");
    assert.deepEqual(JSON.parse(delivered.report!).deliverable.meter, runBill(meter, 61));
    assert.deepEqual(checkReport(delivered.report!, envelopeOf(delivered.report!)), []);
    const buyer = createClient({ desk: "http://desk.test", chainId: 31337, wallet: client, fetch: d.fetcher() });
    const read = () => buyer.report(task, { allowUnattested: true });
    const valid = await read();
    assert.equal(valid.verdict.checks.find((c) => c.name === "meter")?.ok, true);
    const changed = JSON.parse(delivered.report!);
    changed.deliverable.meter.charge = "300000";
    d.store.tasks.update(task, { report: JSON.stringify(changed) });
    const modified = await read();
    assert.equal(modified.verdict.checks.find((c) => c.name === "meter")?.ok, false);
    assert.ok(modified.verdict.failures.includes("meter"));
    d.store.tasks.update(task, { report: delivered.report });
    await d.desk.idle();
    const held = d.till.forTask(task)[0]!;
    assert.equal(held.state, "held");
    assert.equal(held.released, "200000");
    assert.equal(held.want, null);

    await d.desk.tick();
    await d.desk.idle();
    await d.desk.hooks.delivered(delivered);
    await d.desk.tick();
    await d.desk.idle();
    const split = d.till.get(held.id)!;
    assert.equal(split.state, "split");
    assert.equal(split.refunded, "800000");
    assert.equal(await d.balance(client.address), 4_800_000n);
    assert.equal(await d.balance(d.revenue), 200_000n);
    assert.equal(d.till.moves(held.id).length, 2);
  });

  await t.test("a delivery at the cutoff or crossing it during checks is refunded", async () => {
    const crossing = await pay(10);
    let onEdge = false;
    await work((run) => {
      at = run.limits!.cutoff - 32;
      onEdge = true;
      return deliver(run);
    }, () => onEdge ? at++ : at).tick();
    await d.desk.idle();
    assert.equal(d.store.tasks.get(crossing)?.state, "failed");
    assert.equal(d.till.forTask(crossing)[0]!.state, "refunded");
    assert.equal(await d.balance(client.address), 4_800_000n);

    const late = await pay(10);
    await work((run) => {
      at = run.limits!.cutoff;
      return deliver(run);
    }).tick();
    await d.desk.idle();
    assert.equal(d.store.tasks.get(late)?.state, "failed");
    assert.equal(d.till.forTask(late)[0]!.state, "refunded");
    assert.equal(await d.balance(client.address), 4_800_000n);
  });

  await t.test("a fixed run still releases the full price", async () => {
    const fixed = await pay();
    await work(deliver).tick();
    await d.desk.idle();
    assert.equal(JSON.parse(d.store.tasks.get(fixed)!.report!).deliverable.meter, undefined);
    assert.equal(d.till.forTask(fixed)[0]!.state, "released");
    assert.equal(await d.balance(d.revenue), 2_200_000n);
  });
});
