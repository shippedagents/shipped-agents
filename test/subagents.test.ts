import { test } from "node:test";
import assert from "node:assert/strict";
import Anthropic from "@anthropic-ai/sdk";
import type { BetaMessage, MessageCreateParamsBase } from "@anthropic-ai/sdk/resources/beta/messages/messages";
import { privateKeyToAccount, generatePrivateKey } from "viem/accounts";
import { keccak256, toHex, zeroHash, type Address } from "viem";
import { DEV_PRICES, loadConfig, partModelBudgets, publicView, taskModelNanos } from "../src/config.ts";
import { CheckFailed } from "../src/client.ts";
import { checkQuote } from "../src/client/checks.ts";
import { DELIVERY_V2, DELIVERY_V3 } from "../src/delivery.ts";
import { configSchema } from "../src/shapes.ts";
import { gated, modelGate, NotSent, rateLimits, watched } from "../src/model-gate.ts";
import { leastBudget } from "../src/prices.ts";
import { buildQuote, partTerms, QuoteError, quoteRequest, termsOf } from "../src/quote.ts";
import { entryOf, reportOf, revised, type HireWork } from "../src/subagents/hire.ts";
import { checkManifest, demote, outputsOf, type PartOutput } from "../src/subagents/manifest.ts";
import { partNamed } from "../src/revisions.ts";
import { turns } from "../src/subagents/turns.ts";
import { canonical } from "@shippedcalls/sdk";

const USDG = 1_000_000n;
const now = 1_800_000_000;
const BASE = { ...DEV_PRICES, SA_PUBLIC_URL: "https://agents.example", SA_ENGAGEMENT_REGISTRY: "0x1111111111111111111111111111111111111111" };
// Figures for the test, none of them a live setting.
const HIRES = { ...BASE, SA_PRICE_JOB_MIN: "5", SA_PRICE_JOB_MAX: "1000", SA_HIRE_MIN: "100", SA_HIRE_BOND_CAP: "10" };
const TOGETHER = { ...HIRES, SA_SUBAGENTS: "10" };
const METERED = { ...TOGETHER, SA_TASK_MODEL_CAP: "40", SA_TASK_MODEL_SHARE_BPS: "5000" };
const client = "0x2222222222222222222222222222222222222222";
const reviewer = "0x5555555555555555555555555555555555555555";
const ctxOf = (config: ReturnType<typeof loadConfig>) => ({ config, provider: "0x3333333333333333333333333333333333333333" as Address, agentId: 22n, agentWallet: "0x4444444444444444444444444444444444444444" as Address, now, registry: "0x1111111111111111111111111111111111111111" as Address });
const equal = (n: number, amount = "5") => Array.from({ length: n }, () => ({ amount }));
const job = (over: Record<string, unknown> = {}) => quoteRequest.parse({ product: "job", client, title: "Weekly gas report", brief: "A weekly gas report for a hundred chains, with the source of every figure.", amount: "500", deadline: now + 10 * 3_600, reviewer, parts: equal(100), subagents: true, ...over });
const refused = (code: string, detail: RegExp) => (e: unknown) => e instanceof QuoteError && e.code === code && detail.test(e.message);

test("a desk that works parts at once says how many, at what least price, and refuses settings that could not hold a part", () => {
  const config = loadConfig(TOGETHER);
  assert.deepEqual(config.hire!.subagents, { atOnce: 10, parts: 100, outputTokens: 16_000, hireCostNanos: null });
  const view = publicView(config) as { hire: unknown };
  assert.deepEqual(view.hire, { min: "100000000", partsPerAgent: 10, subagents: { atOnce: 10, parts: 100, partMin: "5000000" } });
  assert.deepEqual(configSchema.shape.hire.parse(view.hire), view.hire, "as /v1/config documents it");
  assert.equal(loadConfig(HIRES).hire!.subagents, null, "off unless the operator sets it");
  assert.ok(!("subagents" in (publicView(loadConfig(HIRES)) as { hire: object }).hire));
  assert.equal(loadConfig({ ...TOGETHER, SA_PRICE_JOB_MAX: "200" }).hire!.subagents!.parts, 40, "no more parts than the largest job pays for");
  assert.throws(() => loadConfig({ ...TOGETHER, SA_PRICE_JOB_MAX: "200", SA_SUBAGENT_PARTS: "100" }), /SA_SUBAGENT_PARTS is 100, and that many parts at SA_PRICE_JOB_MIN come to more than SA_PRICE_JOB_MAX\. Lower it to at most 40/);
  assert.throws(() => loadConfig({ ...TOGETHER, SA_SUBAGENTS: "101" }), /SA_SUBAGENTS/);
  assert.throws(() => loadConfig({ ...HIRES, SA_SUBAGENT_PARTS: "20" }), /SA_SUBAGENT_PARTS goes with SA_SUBAGENTS/);
  assert.throws(() => loadConfig({ ...TOGETHER, SA_HIRE_MODEL_CAP: "50" }), /SA_HIRE_MODEL_CAP goes with SA_TASK_MODEL_CAP/);
  assert.throws(() => loadConfig({ ...TOGETHER, SA_MAX_TOKENS_PER_TURN: "8000" }), /SA_SUBAGENT_OUTPUT_TOKENS is above SA_MAX_TOKENS_PER_TURN/);

  // The least a part can cost, at 16,000 output tokens: 2.29872 USD on Opus 5.5, so 4.59744 USDG at half the price, and
  // half of both on Sonnet 5.5.
  assert.deepEqual([leastBudget("claude-opus-5-5", 16_000), leastBudget("claude-sonnet-5-5", 16_000)], [2_298_720_000, 1_149_360_000]);
  assert.doesNotThrow(() => loadConfig({ ...METERED, SA_PRICE_JOB_MIN: "4.6" }));
  assert.throws(() => loadConfig({ ...METERED, SA_PRICE_JOB_MIN: "4.59" }), /SA_PRICE_JOB_MIN of 4\.59 USDG leaves a part worked by a subagent 2\.295 USDG of model use, and it needs 2\.29872 USDG/);
  assert.doesNotThrow(() => loadConfig({ ...METERED, SA_MODEL: "claude-sonnet-5-5", SA_PRICE_JOB_MIN: "2.3" }));
  assert.throws(() => loadConfig({ ...METERED, SA_MODEL: "claude-sonnet-5-5", SA_PRICE_JOB_MIN: "2.29" }), /it needs 1\.14936 USDG/);
});

test("each part has its own share of its own price in model use, and a cap on the whole hire cuts them alike", () => {
  const config = loadConfig(METERED);
  const parts = [{ amount: String(5n * USDG) }, { amount: String(20n * USDG) }, { amount: String(200n * USDG) }];
  assert.deepEqual(partModelBudgets(config, parts), [2_500_000_000, 10_000_000_000, 40_000_000_000], "half of each, up to SA_TASK_MODEL_CAP");
  assert.deepEqual(partModelBudgets(loadConfig({ ...METERED, SA_HIRE_MODEL_CAP: "21" }), parts), [1_000_000_000, 4_000_000_000, 16_000_000_000]);
  assert.equal(partModelBudgets(loadConfig(TOGETHER), parts), null, "a desk without a cap sets none");
  const hundred = Array.from({ length: 100 }, () => ({ amount: String(5n * USDG) }));
  assert.equal(partModelBudgets(config, hundred)!.reduce((a, b) => a + b, 0), 250_000_000_000, "a hundred parts hold half the hire's price");
  assert.equal(taskModelNanos(config, { product: "job", price: { amount: String(500n * USDG) }, parts: hundred }), 40_000_000_000, "where one agent works them all in one run, one task's cap holds");
});

test("a hire takes up to a hundred parts with subagents, signed over as one job with one bond, and says what it cannot take", () => {
  const config = loadConfig(TOGETHER);
  const q = buildQuote(job(), ctxOf(config));
  assert.equal(q.private.parts!.length, 100);
  assert.equal(q.private.subagents, true);
  assert.equal(q.terms.stepOne, DELIVERY_V3);
  assert.equal(q.terms.review!.workerBond, String(10n * USDG), "one bond, up to the cap");
  assert.ok(!("subagents" in q.terms) && !("parts" in q.terms), "the public terms say nothing of the split");
  const turnsTaken = buildQuote(job({ amount: "100", parts: equal(10, "10"), subagents: undefined }), ctxOf(config));
  assert.equal(turnsTaken.terms.stepOne, DELIVERY_V2, "a hire one agent works in turn is as it was");
  assert.ok(!("subagents" in turnsTaken.private));
  assert.throws(() => buildQuote(job({ amount: "505", parts: equal(101), deadline: now + 86_400 }), ctxOf(config)), refused("too_many_parts", /at most 100 parts, and this one has 101/));
  assert.throws(() => buildQuote(job({ subagents: undefined }), ctxOf(config)), refused("too_many_parts", /at most 10 parts, and this one has 100\. Ask for 10 parts or fewer, or ask with subagents: true/));
  assert.throws(() => buildQuote(job({ amount: "205", parts: equal(41) }), ctxOf(loadConfig({ ...TOGETHER, SA_SUBAGENT_PARTS: "40" }))), refused("too_many_parts", /at most 40 parts, and this one has 41/));
  assert.throws(() => buildQuote(job({ parts: undefined }), ctxOf(config)), refused("bad_parts", /List the parts/));
  assert.throws(() => buildQuote(job({ reviewer: "council" }), ctxOf(loadConfig({ ...TOGETHER, SA_COUNCIL_READS_STEP_ONE: "1" }))), refused("subagents_unavailable", /council does not review hires worked by subagents yet/));
  assert.throws(() => buildQuote(job({ amount: "100", parts: equal(10, "10") }), ctxOf(loadConfig(HIRES))), refused("subagents_unavailable", /works a hire's parts in turn/));
  assert.throws(() => buildQuote(job({ deadline: now + 10 * 3_600 - 1 }), ctxOf(config)), refused("bad_deadline", /works up to 10 parts at once, so a hire of 100 is due at least 10 hours from now/));
  assert.throws(() => quoteRequest.parse({ product: "seat", client, brief: "Watch gas for me each day.", subagents: true }), /subagents/);
});

test("a subagent reads its own part beside the hire's brief, and is told the others are not its to do", () => {
  const config = loadConfig(TOGETHER);
  const own = { amount: "15", title: "Gas on Base", brief: "Median and 95th percentile gas on Base for the past week, by day." };
  const q = buildQuote(job({ amount: "100", parts: [own, ...equal(17)] }), ctxOf(config));
  const terms = termsOf({ terms: q.document, private: canonical(q.private) });
  const first = partTerms(terms, 1);
  assert.deepEqual([first.title, first.price.amount, first.parts, first.subagents], ["Gas on Base", String(15n * USDG), undefined, undefined]);
  assert.match(first.brief, /This is part 1 of 18 of a hire titled "Weekly gas report"/);
  assert.ok(first.brief.includes(terms.brief) && first.brief.includes(own.brief));
  const second = partTerms(terms, 2);
  assert.equal(second.title, "Weekly gas report");
  assert.match(second.brief, /share 2 of 18 of the hire's brief/);
  assert.ok(!second.brief.includes(own.brief), "a part reads no other part's brief");
});

const wallet = () => privateKeyToAccount(generatePrivateKey());
const line = (n: number) => ({ type: "model", text: `Work on ${n}.`, stop: "end_turn", seq: 0, at: now, prev: zeroHash, hash: keccak256(toHex(n)) }) as never;

async function report(outputs: (PartOutput | null)[], agent = wallet()) {
  const hire: HireWork = { task: { id: "t", jobId: "77", agentId: "22" }, agent, termsHash: keccak256("0x01"), titles: outputs.map((_, i) => `Seller ${i + 1}`), deadline: now + 7200 };
  const entries = await Promise.all(outputs.map((output, i) => (output ? revised(hire, { part: i + 1, tried: 1, key: `t.${i + 1}.1` }, output, [line(i)]) : entryOf({ part: i + 1, try: 2, state: "not_delivered", why: "The source was down." } as never, 0))));
  const made = await reportOf(hire, entries, outputs);
  return { hire, entries, report: { jobId: "77", agentId: "22", agentWallet: agent.address, termsHash: hire.termsHash, ...made } };
}

test("a report's manifest proves each part, and any change to a part, a key, the list or the text around them shows", async () => {
  const outputs = [{ summary: "Found.", body: "The first seller.", stuck: ["A page was down."] }, null, { summary: "Found too.", body: "The third seller.\n\n## Volume\n\n10 USDG.", stuck: [] }];
  const { hire, entries, report: good } = await report(outputs);
  assert.deepEqual(await checkManifest(good), []);
  assert.deepEqual(outputsOf(good), outputs, "each part can be cut out of the report as its subagent signed it");
  assert.equal(good.summary, "2 of 3 parts delivered. Not delivered: part 2.");
  assert.deepEqual(good.stuck, ["Part 1: A page was down.", "Part 2: This part was not delivered. The source was down."]);

  const bad = async (change: (r: typeof good) => unknown, says: RegExp) => {
    const copy = structuredClone(good);
    change(copy);
    const problems = await checkManifest(copy);
    assert.ok(problems.some((p) => says.test(p)), `${says}: ${problems.join(" ") || "nothing was found"}`);
  };
  await bad((r) => (r.body = r.body.replace("10 USDG", "90 USDG")), /Part 3's section is not what its subagent signed/);
  await bad((r) => (r.body += "\n\nA word from the desk."), /text outside the parts/);
  await bad((r) => (r.summary = "3 of 3 parts delivered."), /text outside the parts/);
  await bad((r) => (r.stuck = r.stuck.slice(1)), /Part 1's section is not/);
  await bad((r) => (r.subagents.parts[1] = { ...r.subagents.parts[1]!, why: "The client's brief was unclear." } as never), /manifest's signature/);
  await bad((r) => r.subagents.parts.pop(), /manifest's signature|where each part/);
  await bad((r) => (r.agentWallet = wallet().address), /another job, agent or terms/);
  await bad((r) => (r.jobId = "78"), /another job, agent or terms/);
  await bad((r) => delete (r as { subagents?: unknown }).subagents, /carries no manifest/);

  // A manifest the agent signs anew over a part its subagent did not sign, or one key listed for two parts, fails too.
  const swapped = await reportOf(hire, entries.with(0, { ...entries[0]!, part: 1, output: (entries[2] as { output: `0x${string}` }).output } as never), outputs);
  assert.ok((await checkManifest({ ...good, ...swapped })).some((p) => /Part 1 is not signed by its subagent/.test(p)));
  const stranger = await report(outputs);
  const uncertified = await reportOf(hire, entries.with(0, stranger.entries[0]!), outputs);
  assert.ok((await checkManifest({ ...good, ...uncertified })).some((p) => /Part 1's subagent has no certificate from the agent/.test(p)));
  const twice = await reportOf({ ...hire, titles: ["Seller 1", "Seller 2"] }, [entries[0]!, { ...entries[0]!, part: 2 }], [outputs[0]!, outputs[0]!]);
  assert.ok((await checkManifest({ ...good, ...twice })).some((p) => /Part 2 names the subagent of another part/.test(p)));
});

test("a subagent's top-level headings move under its part's, outside code", () => {
  assert.equal(demote("# One\n\n## Two\n\n```\n# a comment\n```\n\n~~~sh\n# another\n~~~\n# Three"), "## One\n\n## Two\n\n```\n# a comment\n```\n\n~~~sh\n# another\n~~~\n## Three");
  assert.equal(demote("#hash is no heading"), "#hash is no heading");
});

test("a note names its part by its first words", () => {
  assert.deepEqual(["Part 3: add sources.", " part 12 : shorter", "Add sources to part 3.", "Part three: x"].map(partNamed), [3, 12, null, null]);
});

test("the desk's turns hold its limit, give a small hire its share beside a large one, and let a waiting part leave", async () => {
  const t = turns(2, { apart: 0 });
  const order: string[] = [];
  const never = new AbortController().signal;
  const take = async (job: string, deadline: number, signal = never) => {
    const back = await t.take(job, deadline, signal);
    if (back) order.push(job);
    return back;
  };
  const large = Array.from({ length: 6 }, () => take("large", 200));
  const leaving = new AbortController();
  const gone = take("gone", 100, leaving.signal);
  const small = [take("small", 300), take("small", 300)];
  const first = (await large[0])!;
  await new Promise((r) => setTimeout(r, 5));
  assert.equal(t.busy(), 2);
  leaving.abort();
  assert.equal(await gone, null);
  first();
  first();
  await small[0];
  assert.deepEqual(order, ["large", "large", "small"], "the hire with none at work goes before the large one's third");
  assert.equal(t.busy(), 2, "and giving a turn back twice frees one");
  (await large[1])!();
  await large[2];
  assert.deepEqual([t.busy(), t.waiting()], [2, 4]);
  for (const waiting of [large[2], small[0], large[3], small[1], large[4], large[5]]) (await waiting)!();
  assert.deepEqual([t.busy(), t.waiting()], [0, 0]);
});

test("turns start a moment apart, so a hundred parts do not reach the model in one instant", async () => {
  const t = turns(5, { apart: 30 });
  const at = performance.now();
  await Promise.all(Array.from({ length: 4 }, () => t.take("a", 1, new AbortController().signal)));
  assert.ok(performance.now() - at >= 80, "three waits of 30 ms");
});

const usage = (input: number, output: number, read = 0) => ({ usage: { input_tokens: input, output_tokens: output, cache_creation_input_tokens: 0, cache_read_input_tokens: read } }) as unknown as BetaMessage;
const ask = (text: string, more: string[] = []): MessageCreateParamsBase => ({ model: "m", max_tokens: 10, messages: [text, ...more].map((content, i) => ({ role: i % 2 ? "assistant" : "user", content })) }) as never;

test("the model gate takes its limits from the settings, holds requests until the minute has room, and lets them through in order", async (t) => {
  assert.deepEqual(rateLimits({}), { requests: 4_000, input: 2_000_000, output: 400_000 });
  assert.deepEqual(rateLimits({ SA_MODEL_RPM: "50", SA_MODEL_ITPM: "30000", SA_MODEL_OTPM: "8000" }), { requests: 50, input: 30_000, output: 8_000 });
  assert.throws(() => rateLimits({ SA_MODEL_OTPM: "lots" }), /SA_MODEL_OTPM is a whole number/);

  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const gate = modelGate({ requests: 4_000, input: 600_000, output: 400_000 });
  const settle = () => new Promise<void>((r) => setImmediate(r));
  const through: number[] = [];
  // Nine tenths of 600,000 a minute is 9,000 a second, and a burst is ten seconds of it.
  for (let i = 0; i < 4; i++) void gate.enter(45_000).then(() => through.push(i));
  await settle();
  assert.deepEqual(through, [0, 1], "a burst of 90,000 tokens takes two");
  t.mock.timers.tick(4_900);
  await settle();
  assert.equal(through.length, 2);
  t.mock.timers.tick(200);
  await settle();
  assert.deepEqual(through, [0, 1, 2], "the third once five seconds have made room");
  t.mock.timers.tick(5_000);
  await settle();
  assert.deepEqual(through, [0, 1, 2, 3]);
});

test("one refusal with a Retry-After holds every request back that long, and a run that stops while it waits sends nothing", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const settle = async () => {
    for (let i = 0; i < 5; i++) await new Promise<void>((r) => setImmediate(r));
  };
  const gate = modelGate({ requests: 4_000, input: 2_000_000, output: 400_000 });
  let sent = 0;
  let limit: Record<string, string> | null = { "retry-after": "20" };
  const answer = watched(gate, async () => {
    sent++;
    const headers = limit;
    limit = null;
    return headers ? new Response(JSON.stringify({ type: "error", error: { type: "rate_limit_error", message: "Slow down." } }), { status: 429, headers }) : Response.json({ id: "msg_1", type: "message", role: "assistant", content: [], model: "claude-opus-5-5", stop_reason: "end_turn", usage: { input_tokens: 100, output_tokens: 50 } });
  });
  const sdk = new Anthropic({ apiKey: "test-key", maxRetries: 0, fetch: answer });
  const desk = gated({ stream: (params, options) => ({ finalMessage: () => sdk.beta.messages.create({ ...params, stream: false }, options) as Promise<BetaMessage> }) }, gate);
  await assert.rejects(desk.stream(ask("one")).finalMessage(), /429/);
  assert.equal(gate.pausedFor(), 20);
  const answers = [desk.stream(ask("two")).finalMessage(), desk.stream(ask("three")).finalMessage()];
  const stop = new AbortController();
  const stopped = desk.stream(ask("four"), { signal: stop.signal } as never).finalMessage();
  const failed = assert.rejects(stopped, NotSent);
  await settle();
  assert.equal(sent, 1, "other runs wait too: the limit is the organisation's");
  stop.abort();
  await failed;
  t.mock.timers.tick(19_000);
  await settle();
  assert.equal(sent, 1);
  t.mock.timers.tick(1_100);
  await settle();
  await Promise.all(answers);
  assert.equal(sent, 3, "and the one that stopped was never sent");

  // A spend limit's refusal names no wait, so it holds nothing back here: the run's own error says what happened.
  limit = {};
  await assert.rejects(desk.stream(ask("five")).finalMessage(), /429/);
  assert.equal(gate.pausedFor(), 0);
});

test("a conversation's later requests count what they add, since the rest is read from the cache", async () => {
  const asked: number[] = [];
  const gate = { enter: async (input: number) => (asked.push(input), () => {}), pause() {}, waiting: () => 0, pausedFor: () => 0 };
  const desk = gated({ stream: () => ({ finalMessage: async () => usage(10, 10) }) }, gate);
  const params = ask("x".repeat(40_000));
  await desk.stream(params).finalMessage();
  params.messages.push({ role: "assistant", content: "ok" }, { role: "user", content: "y".repeat(400) });
  await desk.stream(params).finalMessage();
  assert.ok(asked[0]! > 10_000, "the first request is read whole");
  assert.ok(asked[1]! > 100 && asked[1]! < 200, `the second adds about a hundred tokens, and was taken for ${asked[1]}`);
});
