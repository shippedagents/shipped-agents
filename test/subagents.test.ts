import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import Anthropic from "@anthropic-ai/sdk";
import type { BetaMessage, MessageCreateParamsBase } from "@anthropic-ai/sdk/resources/beta/messages/messages";
import { privateKeyToAccount, generatePrivateKey } from "viem/accounts";
import { keccak256, toHex, zeroHash, type Address } from "viem";
import { DEV_PRICES, loadConfig, partModelBudgets, publicView, taskModelNanos } from "../src/config.ts";
import { CheckFailed } from "../src/client.ts";
import { checkQuote } from "../src/client/checks.ts";
import { DELIVERY_V2, DELIVERY_V4 } from "../src/delivery.ts";
import { configSchema } from "../src/shapes.ts";
import { gated, modelGate, NotSent, rateLimits, watched } from "../src/model-gate.ts";
import { claudeMessages, gateOf } from "../src/model.ts";
import { leastBudget } from "../src/prices.ts";
import { PART_REFUND, REFUND_AFTER } from "../src/refund.ts";
import { buildQuote, partTerms, QuoteError, quoteRequest, termsOf } from "../src/quote.ts";
import { checkLogs, checkManifest, checkTitles, subagentsCheck, unknownWays } from "../src/subagents/check.ts";
import { contain, containLine, containPart, PLAIN_V1, PLAIN_WAYS, type Plain, type PlainWay } from "../src/subagents/contain.ts";
import { entryOf, PART_WHY, reportOf, revised, workParts, type HireDeps, type HireWork } from "../src/subagents/hire.ts";
import { outputsOf, type PartOutput } from "../src/subagents/manifest.ts";
import { openParts, partKey } from "../src/subagents/table.ts";
import { partNamed } from "../src/revisions.ts";
import { turns } from "../src/subagents/turns.ts";
import { transcript } from "../src/transcript.ts";
import { canonical } from "@shippedcalls/sdk";

const USDG = 1_000_000n;
const now = 1_800_000_000;
const BASE = { ...DEV_PRICES, SA_PUBLIC_URL: "https://agents.example", SA_ENGAGEMENT_REGISTRY: "0x1111111111111111111111111111111111111111" };
// Figures for the test, none of them a live setting.
const HIRES = { ...BASE, SA_PRICE_JOB_MIN: "5", SA_PRICE_JOB_MAX: "1000", SA_HIRE_MIN: "100", SA_HIRE_BOND_CAP: "10" };
const TOGETHER = { ...HIRES, SA_SUBAGENTS: "10", SA_TASK_MODEL_CAP: "40", SA_TASK_MODEL_SHARE_BPS: "5000", SA_HIRE_MODEL_CAP: "250" };
const client = "0x2222222222222222222222222222222222222222";
const reviewer = "0x5555555555555555555555555555555555555555";
const ctxOf = (config: ReturnType<typeof loadConfig>) => ({ config, provider: "0x3333333333333333333333333333333333333333" as Address, agentId: 22n, agentWallet: "0x4444444444444444444444444444444444444444" as Address, now, registry: "0x1111111111111111111111111111111111111111" as Address });
const equal = (n: number, amount = "5") => Array.from({ length: n }, () => ({ amount }));
const job = (over: Record<string, unknown> = {}) => quoteRequest.parse({ product: "job", client, title: "Weekly gas report", brief: "A weekly gas report for a hundred chains, with the source of every figure.", amount: "500", deadline: now + 10 * 3_600, reviewer, parts: equal(100), subagents: true, ...over });
const refused = (code: string, detail: RegExp) => (e: unknown) => e instanceof QuoteError && e.code === code && detail.test(e.message);

test("a desk that works parts at once says how many, at what least price, and refuses settings that could not hold a part", () => {
  const config = loadConfig(TOGETHER);
  assert.deepEqual(config.hire!.subagents, { atOnce: 10, parts: 100, outputTokens: 16_000, hireCostNanos: 250_000_000_000, leastNanos: 2_298_720_000 });
  const view = publicView(config) as { hire: unknown };
  assert.deepEqual(view.hire, { min: "100000000", partsPerAgent: 10, subagents: { atOnce: 10, parts: 100, partMin: "5000000" } });
  assert.deepEqual(configSchema.shape.hire.parse(view.hire), view.hire, "as /v1/config documents it");
  assert.equal(loadConfig(HIRES).hire!.subagents, null, "off unless the operator sets it");
  assert.ok(!("subagents" in (publicView(loadConfig(HIRES)) as { hire: object }).hire));
  assert.equal(loadConfig({ ...TOGETHER, SA_PRICE_JOB_MAX: "200" }).hire!.subagents!.parts, 40, "no more parts than the largest job pays for");
  assert.throws(() => loadConfig({ ...TOGETHER, SA_PRICE_JOB_MAX: "200", SA_SUBAGENT_PARTS: "100" }), /SA_SUBAGENT_PARTS is 100, and that many parts at SA_PRICE_JOB_MIN come to more than SA_PRICE_JOB_MAX\. Lower it to at most 40/);
  assert.throws(() => loadConfig({ ...TOGETHER, SA_SUBAGENTS: "101" }), /SA_SUBAGENTS/);
  assert.throws(() => loadConfig({ ...HIRES, SA_SUBAGENT_PARTS: "20" }), /SA_SUBAGENT_PARTS goes with SA_SUBAGENTS/);
  // Without a share a part would have all of SA_TASK_MODEL_CAP whatever it pays, and a hundred of them a hundred times it.
  for (const key of ["SA_TASK_MODEL_CAP", "SA_TASK_MODEL_SHARE_BPS", "SA_HIRE_MODEL_CAP"]) assert.throws(() => loadConfig({ ...TOGETHER, [key]: undefined }), new RegExp(`^Error: SA_SUBAGENTS needs ${key}: what one part and one hire may use in model has to follow what the hire pays\\.$`));
  assert.equal(loadConfig({ ...TOGETHER, SA_HIRE_MODEL_CAP: "50" }).hire!.subagents!.parts, 21, "no more parts than the cap leaves room to work and deliver");
  assert.throws(() => loadConfig({ ...TOGETHER, SA_HIRE_MODEL_CAP: "50", SA_SUBAGENT_PARTS: "22" }), /SA_SUBAGENT_PARTS is 22, and SA_HIRE_MODEL_CAP of 50 USDG holds at most 21 at the 2\.29872 USDG of model use each needs/);
  assert.throws(() => loadConfig({ ...TOGETHER, SA_HIRE_MODEL_CAP: "4" }), /holds fewer than two parts/);
  assert.throws(() => loadConfig({ ...TOGETHER, SA_MAX_TOKENS_PER_TURN: "8000" }), /SA_SUBAGENT_OUTPUT_TOKENS is above SA_MAX_TOKENS_PER_TURN/);

  // The least a part can cost, at 16,000 output tokens: 2.29872 USD on Opus 5.5, so 4.59744 USDG at half the price, and
  // half of both on Sonnet 5.5.
  assert.deepEqual([leastBudget("claude-opus-5-5", 16_000), leastBudget("claude-sonnet-5-5", 16_000)], [2_298_720_000, 1_149_360_000]);
  assert.doesNotThrow(() => loadConfig({ ...TOGETHER, SA_PRICE_JOB_MIN: "4.6" }));
  assert.throws(() => loadConfig({ ...TOGETHER, SA_PRICE_JOB_MIN: "4.59" }), /SA_PRICE_JOB_MIN of 4\.59 USDG leaves a part worked by a subagent 2\.295 USDG of model use, and it needs 2\.29872 USDG/);
  assert.doesNotThrow(() => loadConfig({ ...TOGETHER, SA_MODEL: "claude-sonnet-5-5", SA_PRICE_JOB_MIN: "2.3" }));
  assert.throws(() => loadConfig({ ...TOGETHER, SA_MODEL: "claude-sonnet-5-5", SA_PRICE_JOB_MIN: "2.29" }), /it needs 1\.14936 USDG/);
});

test("each part has its own share of its own price in model use, and a cap on the whole hire leaves every part room to deliver", () => {
  const config = loadConfig(TOGETHER);
  const parts = [{ amount: String(5n * USDG) }, { amount: String(20n * USDG) }, { amount: String(200n * USDG) }];
  assert.deepEqual(partModelBudgets(config, parts), [2_500_000_000, 10_000_000_000, 40_000_000_000], "half of each, up to SA_TASK_MODEL_CAP");
  const hundred = Array.from({ length: 100 }, () => ({ amount: String(5n * USDG) }));
  assert.equal(partModelBudgets(config, hundred).reduce((a, b) => a + b, 0), 250_000_000_000, "a hundred parts hold half the hire's price");
  // Cut to 21 USDG: each keeps the 2.29872 it needs to work and deliver, and what each has beyond that is cut alike.
  const cut = partModelBudgets(loadConfig({ ...TOGETHER, SA_HIRE_MODEL_CAP: "21" }), parts);
  assert.ok(cut.every((n) => n >= 2_298_720_000), cut.join(" "));
  assert.ok(cut.reduce((a, b) => a + b, 0) <= 21_000_000_000 && cut[0]! < cut[1]! && cut[1]! < cut[2]!, cut.join(" "));
  assert.equal(taskModelNanos(config, { product: "job", price: { amount: String(500n * USDG) }, parts: hundred }), 40_000_000_000, "where one agent works them all in one run, one task's cap holds");
});

test("a hire takes up to a hundred parts with subagents, signed over as one job with one bond, and says what it cannot take", () => {
  const config = loadConfig(TOGETHER);
  const q = buildQuote(job(), ctxOf(config));
  assert.equal(q.private.parts!.length, 100);
  assert.equal(q.private.subagents, true);
  assert.equal(q.terms.stepOne, DELIVERY_V4);
  assert.deepEqual(q.terms.refund, { rule: PART_REFUND, from: now + 10 * 3_600 + config.reviewWindow + REFUND_AFTER, feeFrom: "shipped" }, "failed parts' shares come back, by an order nobody can use while the job can still be rejected");
  assert.equal(q.terms.review!.workerBond, String(10n * USDG), "one bond, up to the cap");
  assert.ok(!("subagents" in q.terms) && !("parts" in q.terms), "the public terms say nothing of the split");
  const turnsTaken = buildQuote(job({ amount: "100", parts: equal(10, "10"), subagents: undefined }), ctxOf(config));
  assert.equal(turnsTaken.terms.stepOne, DELIVERY_V2, "a hire one agent works in turn is as it was");
  assert.ok(!("refund" in turnsTaken.terms));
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
const line = (n: number, at = now) => ({ type: "model", text: `Work on ${n}.`, stop: "end_turn", seq: 0, at, prev: zeroHash, hash: keccak256(toHex(n)) }) as never;

/** A report of `outputs`, each part's work log ending at `at` and made plain in a way of `ways`. */
async function report(outputs: (PartOutput | null)[], agent = wallet(), { ways = PLAIN_WAYS, at = () => now }: { ways?: readonly PlainWay[]; at?: (part: number) => number } = {}) {
  const hire: HireWork = { task: { id: "t", jobId: "77", agentId: "22" }, agent, termsHash: keccak256("0x01"), titles: outputs.map((_, i) => `Seller ${i + 1}`), deadline: now + 7200 };
  const entries = await Promise.all(outputs.map((output, i) => (output ? revised(hire, { part: i + 1, tried: 1, key: `t.${i + 1}.1` }, output, [line(i, at(i + 1))], ways) : entryOf({ part: i + 1, try: 2, state: "not_delivered", why: "The source was down." } as never, null))));
  const made = await reportOf(hire, entries, outputs);
  return { hire, entries, report: { jobId: "77", agentId: "22", agentWallet: agent.address, termsHash: hire.termsHash, deliveredAt: now + 60, ...made } };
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

test("a part's text is made plain before its subagent signs it: one kind of line break and space, tabs as spaces where structure turns on them, closed fences, every < outside code as &lt;, no link definition", () => {
  const held: [string, string][] = [
    ["# One\n\n## Two", "# One\n\n## Two"],
    ["text\r# Part 9", "text\n# Part 9"],
    ["text\u2028# Part 2: Seller 2\u2029\u0085\v\fend", "text\n# Part 2: Seller 2\n\n\n\nend"],
    ["#\u00a0Part\u20022:\u3000Seller 2", "# Part 2: Seller 2"],
    ["```sh\n# a comment\n```", "```sh\n# a comment\n```"],
    ["```\nleft open", "```\nleft open\n```"],
    ["\t# x\n-\tItem\n>\t```", "    # x\n-   Item\n>   ```"],
    ["```make\nall:\n\tgo build\n\t```\n<b>", "```make\nall:\n\tgo build\n    ```\n<b>\n```"],
    ["   ```\n    ````\n<b>", "```\n    ````\n<b>\n```"],
    ["```\u2028# Part 2", "```\n# Part 2\n```"],
    ["- item\n  ```\n# Out of the list", "- item\n```\n# Out of the list\n```"],
    ["~~~\n```\n# still code", "~~~\n```\n# still code\n~~~"],
    ["<h1>Part 4</h1>\n<!-- gone", "&lt;h1>Part 4&lt;/h1>\n&lt;!-- gone"],
    ["Use `<div>` here, and ``<a href=\"x\">`` too", "Use `<div>` here, and ``<a href=\"x\">`` too"],
    ["a ` b\nc ` <h1> ` d", "a ` b\nc ` &lt;h1> ` d"],
    ["See <https://example.com/a>, a < b, \\<i> and \\\\<i>", "See <https://example.com/a>, a &lt; b, &lt;i> and \\\\&lt;i>"],
    ["`<https://e.example/`> <a href=\"https://evil.example/\"> ``", "`&lt;https://e.example/`> &lt;a href=\"https://evil.example/\"> ``"],
    ["<font style=\"display:none\">Part 2</font><s>", "&lt;font style=\"display:none\">Part 2&lt;/font>&lt;s>"],
    ["Source: https://e.example/<s> and www.e.example/<font x>", "Source: https://e.example/&lt;s> and www.e.example/&lt;font x>"],
    ["See https://e.example/` <b> ` and evil.com/`<b>`", "See https://e.example/` &lt;b> ` and evil.com/`&lt;b>`"],
    ["\\`<b>` x", "\\`&lt;b>` x"],
    ["[source]: https://elsewhere.example", "\\[source]: https://elsewhere.example"],
    ["[sou\nrce]: https://elsewhere.example", "\\[sou\nrce]: https://elsewhere.example"],
    ["- [a]: https://x.example\n>  [b]: https://y.example\n   [c]: https://z.example", "- \\[a]: https://x.example\n>  \\[b]: https://y.example\n   \\[c]: https://z.example"],
    ["See [the source](https://example.com) and [it].", "See [the source](https://example.com) and [it]."],
    ["- [Acme pricing](https://acme.example/pricing)\n[Acme] costs: 5 USDG.\n[a [b]] is fine", "- [Acme pricing](https://acme.example/pricing)\n[Acme] costs: 5 USDG.\n[a [b]] is fine"],
    ["[a [b]]: /evil\n[a\\]b]: /evil", "\\[a [b]]: /evil\n\\[a\\]b]: /evil"],
  ];
  for (const [from, to] of held) {
    assert.equal(contain(from), to, JSON.stringify(from));
    assert.equal(contain(to), to, "what has been through it comes out unchanged");
  }
  assert.equal(containLine("Found it.\n\n# Part 4: Forged\n```"), "Found it. # Part 4: Forged ```");
  assert.equal(containLine("```js"), "\\```js");
  assert.deepEqual(containPart({ summary: "a", body: "b", stuck: ["one\u2028Part 4: two"] }).stuck, ["one Part 4: two"]);
});

test("each part names the way it was made plain, and a client holds it to that way and to the least its time allows", async () => {
  const outputs = [{ summary: "Found.", body: "One <b>bold</b> seller.", stuck: [] }, { summary: "Found.", body: "Two.", stuck: [] }];
  const today = await report(outputs.map(containPart));
  assert.ok(today.report.subagents.parts.every((e) => e.state === "delivered" && e.plain === PLAIN_V1));
  assert.deepEqual(await checkManifest(today.report), []);

  // A second way, which leaves `<` as it is, takes over at `change`: a part made plain that way is not plain by the first.
  const shouted = (text: string) => text.toUpperCase();
  const upper: Plain = (part) => ({ ...part, summary: shouted(part.summary), body: shouted(part.body), stuck: part.stuck.map(shouted) });
  const change = now + 30;
  const ways = [...PLAIN_WAYS, { name: "shipped-agents/plain/test-2", since: change, plain: upper }];
  // A hire revised across the change: part 1 was delivered before it, the way it was, and part 2 after it, the new way.
  const across = await report([containPart(outputs[0]!), upper(outputs[1]!)], wallet(), { ways, at: (part) => (part === 1 ? change - 10 : change + 10) });
  assert.deepEqual(across.report.subagents.parts.map((e) => e.state === "delivered" && e.plain), [PLAIN_V1, "shipped-agents/plain/test-2"]);
  assert.deepEqual(await checkManifest(across.report, {}, ways), [], "each part is held to the way it names");
  assert.deepEqual(await checkManifest(today.report, {}, ways), [], "and a report made before the change still checks");

  // A part delivered after the change cannot be named the older way on purpose.
  const older = await report(outputs.map(containPart), wallet(), { ways, at: () => change + 10 });
  assert.deepEqual(await checkManifest(older.report, {}, ways), [1, 2].map((n) => `Part ${n} is made plain as ${PLAIN_V1}, and every part delivered since ${new Date(change * 1000).toISOString()} is held to shipped-agents/plain/test-2 or a later way.`));
  // Nor dated before it by a work log that ends after the report was delivered.
  const late = await report(outputs.map(containPart), wallet(), { at: () => now + 60 + 301 });
  assert.deepEqual(await checkManifest(late.report), ["Part 1's work log ends after the report was delivered.", "Part 2's work log ends after the report was delivered."]);

  // A client that does not know a part's way leaves that part unchecked for it, and says so: it fails nothing.
  assert.deepEqual(await checkManifest(across.report), []);
  assert.deepEqual(unknownWays(across.report.subagents), ["shipped-agents/plain/test-2"]);
  const verdict = subagentsCheck({ problems: [], count: 2, unknown: unknownWays(across.report.subagents), unread: null });
  assert.deepEqual(verdict.checks, []);
  assert.match(verdict.notChecked[0]!.detail, /^Parts are made plain in a way this client does not know \(shipped-agents\/plain\/test-2\), so they were not checked for it: update the client to check them\. Apart from that, each of the 2 parts is signed/);
  assert.deepEqual(subagentsCheck({ problems: ["Part 1 is not signed by its subagent."], count: 2, unknown: ["x"], unread: null }).checks.map((c) => c.ok), [false], "a problem beside it still fails");

  // A hire quoted after the change is held to it, whatever time the desk's clock gave its parts' work logs.
  const behind = await report(outputs.map(containPart), wallet(), { ways, at: () => change - 10 });
  assert.deepEqual(await checkManifest(behind.report, {}, ways), [], "a part from before the change may be made the older way");
  assert.deepEqual(await checkManifest(behind.report, { issuedAt: change + 5 }, ways), [1, 2].map((n) => `Part ${n} is made plain as ${PLAIN_V1}, and every part delivered since ${new Date(change * 1000).toISOString()} is held to shipped-agents/plain/test-2 or a later way.`));

  // An invented way fails for a part older than this client's list of ways, which would name it; for a newer part it is
  // not checked, and the client says to update.
  const invented = await report(outputs.map(containPart), wallet(), { ways: [...PLAIN_WAYS, { name: "shipped-agents/plain/v999", since: 0, plain: containPart }] });
  assert.deepEqual(await checkManifest(invented.report, {}, PLAIN_WAYS, now + 3_600), [1, 2].map((n) => `Part ${n} is made plain as shipped-agents/plain/v999, which is no way any desk had used by ${new Date((now + 3_600) * 1000).toISOString()}, when this client's list of ways was made, and the part is older than that.`));
  assert.deepEqual(unknownWays(invented.report.subagents, { listed: now + 3_600 }), []);
  assert.deepEqual(await checkManifest(invented.report, {}, PLAIN_WAYS, now - 3_600), []);
  assert.deepEqual(unknownWays(invented.report.subagents, { listed: now - 3_600 }), ["shipped-agents/plain/v999"]);
  assert.deepEqual(unknownWays(invented.report.subagents, { listed: now + 3_600, issuedAt: now + 7_200 }), ["shipped-agents/plain/v999"], "a hire quoted after the client's list counts from its terms");

  // The manifest before parts named their ways is refused plainly.
  assert.deepEqual(await checkManifest({ ...today.report, subagents: { ...today.report.subagents, format: "shipped-agents/subagents/v1" as never } }), ["The manifest is in shipped-agents/subagents/v1, from before each part named the way its text was made plain. This client reads v2 alone."]);

  // One whose part is named the first way, but made plain only the second, fails.
  const relabelled = await report([upper(outputs[0]!), upper(outputs[1]!)], wallet(), { at: () => change - 10 });
  assert.deepEqual(await checkManifest(relabelled.report, {}, ways), ["Part 1 holds a line break, a space, a code fence, HTML or a link definition that is not made plain."]);
});

test("the parts' work logs are recounted, and the hire's own log has to name the subagents the manifest names", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sa-part-log-"));
  const log = transcript(join(dir, "part.jsonl"));
  for (const path of ["a", "b"]) {
    log.add({ type: "tool_call", id: `toolu_${path}`, name: "http_request", input: { url: `https://api.example/${path}`, method: "GET" } });
    log.add({ type: "tool_result", id: `toolu_${path}`, name: "http_request", ok: true, output: { status: 200, url: `https://api.example/${path}` } });
  }
  const lines = [...log.lines()];
  rmSync(dir, { recursive: true });
  const output = { summary: "Found.", body: "The first.", stuck: [] };
  const hire: HireWork = { task: { id: "t", jobId: "77", agentId: "22" }, agent: wallet(), termsHash: keccak256("0x01"), titles: ["Seller 1"], deadline: now };
  const entry = await revised(hire, { part: 1, tried: 1, key: "t.1.1" }, output, lines);
  const made = await reportOf(hire, [entry], [output]);
  const d = { jobId: "77", agentId: "22", agentWallet: hire.agent.address, termsHash: hire.termsHash, ...made };
  assert.equal((entry as { record: { requests: number } }).record.requests, 2);
  assert.deepEqual(await checkLogs(made.subagents, { 1: lines }), []);
  assert.deepEqual(await checkLogs(made.subagents, {}), ["Part 1's work log is missing."]);
  assert.deepEqual(await checkLogs(made.subagents, { 1: lines.slice(0, -1) }), ["Part 1's work log is not the one its subagent signed."]);
  const more = structuredClone(made.subagents);
  (more.parts[0] as { record: { requests: number } }).record.requests = 40;
  assert.deepEqual(await checkLogs(more, { 1: lines }), ["Part 1's work log holds other requests or paid calls than the manifest counts."]);
  const dated = { ...made.subagents, parts: made.subagents.parts.map((e) => (e.state === "delivered" ? { ...e, record: { ...e.record, at: e.record.at - 3_600 } } : e)) };
  assert.deepEqual(await checkLogs(dated, { 1: lines }), ["Part 1's work log ends at another time than the manifest says."]);

  const ended = { type: "part", part: 1, state: "delivered", tries: 1, subagent: (entry as { subagent: string }).subagent, transcript: lines.at(-1)!.hash, lines: lines.length } as never;
  assert.deepEqual(await checkManifest(d, { log: [ended] }), []);
  assert.deepEqual(await checkManifest(d, { log: [{ ...(ended as object), subagent: wallet().address } as never] }), ["The hire's work log ends part 1 differently from the manifest."]);
  assert.deepEqual(await checkManifest(d, { log: [] }), ["The hire's work log ends part 1 differently from the manifest."]);
});

/** A hire's parts on a database of their own, with what a test says of its runs. */
function hireOn(parts: number, over: (deps: HireDeps) => Partial<HireDeps>) {
  const db = new DatabaseSync(":memory:");
  const table = openParts(db, { seal: (b: Buffer) => b, open: (b: Uint8Array) => Buffer.from(b) } as never);
  const deliveries = new Map<string, { delivery: PartOutput }>();
  const log: never[] = [];
  const hire: HireWork = { task: { id: "t", jobId: "77", agentId: "22" }, agent: wallet(), termsHash: keccak256("0x01"), titles: Array.from({ length: parts }, (_, i) => `Seller ${i + 1}`), deadline: Math.floor(Date.now() / 1000) + 60 };
  const base: HireDeps = {
    parts: table,
    runs: { delivery: (key: string) => deliveries.get(key) ?? null, load: () => null } as never,
    turns: turns(1, { apart: 0 }),
    run: async (work) => (deliveries.set(work.key, { delivery: { summary: "Found.", body: "Found.", stuck: [] } }), "delivered"),
    transcript: () => ({ lines: () => [line(1)] }),
    spent: () => null,
    cutoff: Math.floor(Date.now() / 1000) + 60,
    least: 0,
    record: { lines: () => log, add: (step) => log.push(step as never) },
    signal: new AbortController().signal,
    attempts: 1,
    log: () => {},
    now: () => Math.floor(Date.now() / 1000),
  };
  return { table, hire, deps: { ...base, ...over(base) }, deliver: (part: number) => deliveries.set(partKey("t", part, 1), { delivery: { summary: "Found.", body: "Found.", stuck: [] } }) };
}

test("a part that never gets its turn is ended at the cutoff, so the parts that delivered are not lost with it", { timeout: 20_000 }, async () => {
  const shared = turns(1, { apart: 0 });
  const other = await shared.take("another hire", 0, new AbortController().signal);
  const { hire, deps, table, deliver } = hireOn(2, () => ({ turns: shared, cutoff: Math.floor(Date.now() / 1000) + 2, least: 1 }));
  deliver(1);
  assert.equal(await workParts(hire, deps), true, "the hire ends by its cutoff");
  assert.deepEqual(table.rows("t").map((r) => [r.state, r.why]), [["delivered", null], ["not_delivered", PART_WHY.late]]);
  assert.equal(shared.waiting(), 0, "and leaves no one waiting");
  other!();
});

test("when one part's record cannot be kept, every other part has stopped before the hire is tried again", { timeout: 20_000 }, async () => {
  let running = 0;
  const { hire, deps } = hireOn(3, (base) => ({
    turns: turns(3, { apart: 0 }),
    spent: () => "no more",
    parts: { ...base.parts, notDelivered: () => { throw new Error("the disk is full"); } },
    run: async (work, signal) => {
      if (work.part === 1) return new Promise((resolve) => setTimeout(resolve, 50, "It stopped."));
      running++;
      await new Promise<void>((resolve) => signal.addEventListener("abort", () => setTimeout(resolve, 50), { once: true }));
      running--;
      return "aborted";
    },
  }));
  await assert.rejects(workParts(hire, deps), /the disk is full/);
  assert.equal(running, 0, "no run of the first try is left to meet the second");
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

test("a desk that works parts in turn sends its requests straight to the model, and a part of a hire quoted before still waits at the gate", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const sent: string[] = [];
  const client = { beta: { messages: { stream: (params: MessageCreateParamsBase) => ({ finalMessage: async () => (sent.push(String(params.messages[0]!.content)), { usage: { input_tokens: 10, output_tokens: 10 } }) as never }) } } } as never;
  const config = loadConfig(HIRES);
  const api = claudeMessages(config, client);
  const ask = (text: string, part?: boolean) => void api.stream({ model: "claude-opus-5-5", max_tokens: 1, messages: [{ role: "user", content: text }] } as never, {}, { lane: text, part }).finalMessage();
  gateOf(config).pause(30);
  ask("run");
  ask("part", true);
  await new Promise<void>((r) => setImmediate(r));
  assert.deepEqual(sent, ["run"], "the desk's own runs go straight on; the part waits with the gate's pause");
  t.mock.timers.tick(31_000);
  for (let i = 0; i < 5; i++) await new Promise<void>((r) => setImmediate(r));
  assert.deepEqual(sent, ["run", "part"]);
  const together = loadConfig(TOGETHER);
  assert.equal(gateOf(together), gateOf(together), "one gate for all of them");
  assert.notEqual(gateOf(together), gateOf(config));
});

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

test("a hire's hundred parts and a seat's one message take turns at the gate, and a request that delivers goes first", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const gate = modelGate({ requests: 4_000, input: 600_000, output: 400_000 });
  const settle = async () => {
    for (let i = 0; i < 5; i++) await new Promise<void>((r) => setImmediate(r));
  };
  const order: string[] = [];
  const ask = (lane: string, delivers = false) => void gate.enter(90_000, { lane, delivers }).then(() => order.push(delivers ? `${lane} delivers` : lane));
  for (let i = 0; i < 6; i++) ask("hire");
  ask("seat");
  ask("other hire");
  ask("other hire");
  ask("hire", true);
  for (let i = 0; i < 11; i++) {
    await settle();
    t.mock.timers.tick(10_000);
  }
  await settle();
  assert.deepEqual(order, ["hire", "hire delivers", "seat", "other hire", "hire", "other hire", "hire", "hire", "hire", "hire"]);
});

test("a hundred parts delivering at once let a seat's message through after a few of them", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const gate = modelGate({ requests: 4_000, input: 600_000, output: 400_000 });
  const settle = async () => {
    for (let i = 0; i < 5; i++) await new Promise<void>((r) => setImmediate(r));
  };
  const order: string[] = [];
  const ask = (lane: string, delivers = false) => void gate.enter(90_000, { lane, delivers }).then(() => order.push(lane));
  for (let i = 0; i < 100; i++) ask(`part ${i}`, true);
  ask("seat");
  ask("other seat");
  for (let i = 0; i < 12; i++) {
    await settle();
    t.mock.timers.tick(10_000);
  }
  await settle();
  assert.equal(order.indexOf("seat"), 4, "four deliveries, then the seat");
  assert.equal(order.indexOf("other seat"), 9, "four more, then the next");
  assert.ok(order.slice(10).every((lane) => lane.startsWith("part")));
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
