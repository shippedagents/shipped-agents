import { test } from "node:test";
import assert from "node:assert/strict";
import type { Step } from "../src/lines.ts";
import { holdToRecord, LISTED, sendBack, withhold, type Problem } from "../src/runcheck.ts";
import type { RunDelivery } from "../src/runpart.ts";
import type { Finding } from "../src/runreport.ts";
import { record, request } from "./runreport.fixture.ts";

const finding = (over: Partial<Finding> = {}): Finding => ({ title: "The Overview page names the base URL", text: "The Overview page gives the base URL https://api.acme.example and says nothing more of it.", requests: [1], support: [], detour: false, guess: false, ...over });
const report = (over: Partial<RunDelivery> = {}, summary = "The block endpoint answered once paid, and the quote endpoint asked for a payment."): { summary: string; run: RunDelivery } => ({ summary, run: { result: { reached: "partly", requests: [5] }, stops: [{ request: 6 }], findings: [finding()], ...over } });
const rules = (r: { summary: string; run: RunDelivery }, lines: readonly Step[] = record, toldToWrapUp = false) => holdToRecord(r, lines, { toldToWrapUp }).map((p) => p.rule);
const one = (f: Partial<Finding>, lines?: readonly Step[]) => rules(report({ findings: [finding(f)] }), lines);
const json = (n: number, body: unknown, over: Record<string, unknown> = {}) => ({ request: n, status: 200, contentType: "application/json", body: JSON.stringify(body), truncated: false, ...over });
const withModels = [...record, ...request("https://api.acme.example/v1/models", true, json(13, { models: ["a", "b", "c", "d", "e", "f"] }))];

test("a report the record backs, in the form the team reads, has no problem", () => {
  assert.deepEqual(rules(report()), []);
});

test("S1: a summary of more than two sentences or 60 words, or with an address, a transaction or a request number", () => {
  assert.deepEqual(rules(report({}, "One. Two. Three sentences here.")), ["S1"]);
  assert.deepEqual(rules(report({}, "The block endpoint answered at https://api.acme.example/v1/block once paid.")), ["S1"]);
  assert.deepEqual(rules(report({}, "Request 5 answered once paid.")), ["S1"]);
  assert.deepEqual(rules(report({}, Array(61).fill("word").join(" "))), ["S1"]);
});

test("S2: a finding that cites outside the record, too much, or a passage its request does not hold", () => {
  assert.ok(one({ requests: [40] }).includes("S2"), "and what it says is then backed by nothing");
  assert.deepEqual(one({ requests: [1, 4, 5, 8, 9, 11, 12] }), ["S2"]);
  assert.deepEqual(one({ support: [{ request: 1, text: "Base URL https://api.acme.example" }] }), []);
  assert.deepEqual(one({ support: [{ request: 1, text: "Pricing starts at one cent" }] }), ["S2"]);
});

test("S3: a finding past its length, or with request numbers or Markdown structure in its text", () => {
  assert.deepEqual(one({ title: Array(16).fill("word").join(" ") }), ["S3"]);
  assert.deepEqual(one({ text: "The Overview page, request 1, gives the base URL https://api.acme.example." }), ["S3"]);
  assert.deepEqual(one({ text: "The Overview page:\n- gives the base URL https://api.acme.example" }), ["S3"]);
});

test("S4 and S5: a result and stops the record does not bear out", () => {
  assert.deepEqual(rules(report({ result: { reached: "yes", requests: [12] }, stops: [] })), ["S4"]);
  assert.deepEqual(rules(report({ result: { reached: "yes", requests: [] }, stops: [] })), ["S4"]);
  assert.deepEqual(rules(report({ result: { reached: "yes", requests: [5] }, stops: [] })), []);
  assert.deepEqual(rules(report({ result: { reached: "no", requests: [] }, stops: [] })), ["S5"]);
  assert.deepEqual(rules(report({ stops: [{ request: 12 }] })), ["S5"], "a stop at a 400 needs the finding that explains it");
  assert.deepEqual(rules(report({ stops: [{ request: 12, finding: 1 }] })), []);
  assert.deepEqual(rules(report({ stops: [{ request: 3 }, { request: 6 }, { request: 7 }] })), [], "robots.txt, the wallet and no answer are the desk's to say");
  const ending = [...record, ...request("https://api.acme.example/v1/next", true, json(13, {}))];
  assert.deepEqual(rules(report({ stops: [{ request: 13 }] }), ending, true), [], "the run's time, at its last request, once told to wrap up");
  assert.deepEqual(rules(report({ stops: [{ request: 13 }] }), ending, false), ["S5"]);
  assert.deepEqual(rules(report({ stops: [{ request: 12 }] }), record, true), ["S5"], "never at an error");
});

test("F1: what a finding says the product's bytes hold, held to the requests it cites", () => {
  assert.deepEqual(one({ text: 'The Overview page is titled "Overview | Acme *API*" and gives the base URL.' }), []);
  assert.deepEqual(one({ text: 'The Overview page says "pricing is per call" and gives the base URL.' }), ["F1"]);
  assert.deepEqual(one({ text: "The `/v1/quote` route is on the Overview page." }), ["F1"]);
  assert.deepEqual(one({ text: "The plain route answered 404 to a call with no symbol.", requests: [12] }), ["F1"]);
  assert.deepEqual(one({ text: "The plain route answered 400 to a call with no symbol.", requests: [12] }), []);
  assert.deepEqual(one({ title: "The block endpoint asks a tenth of a cent", text: "The block endpoint asks 0.001 USDC on Polygon as one of its offers.", requests: [5] }), []);
  assert.deepEqual(one({ title: "The block endpoint asks a tenth of a cent", text: "The block endpoint asks 5 USDC as one of its offers.", requests: [5] }), ["F1"]);
  assert.deepEqual(one({ title: "The block endpoint asks on another network", text: "The block endpoint also takes payment on Arbitrum.", requests: [5] }), ["F1"]);
});

test("F2: a path written bare that no cited request asked for or shows", () => {
  assert.deepEqual(one({ text: "The plain route at /v1/plain answered 400 with missing_symbol.", requests: [12] }), []);
  assert.deepEqual(one({ text: "The plain route sends callers to /v1/symbols for a list.", requests: [12] }), ["F2"]);
});

test("R1 to R4: what a finding says is missing, or holds always", () => {
  assert.deepEqual(one({ text: "The docs never say what a call costs, though the Overview page gives the base URL." }), ["R1"]);
  assert.deepEqual(one({ text: "What a call costs is not documented on the Overview page." }), []);
  assert.deepEqual(one({ text: "The price is not documented." }), ["R1"]);
  assert.deepEqual(one({ title: "The OpenAPI document leaves errors out", text: "The OpenAPI document has no schema for errors.", requests: [2] }), ["R2"]);
  assert.deepEqual(one({ title: "The private page is closed", text: "The private page gives no way in for general clients.", requests: [3] }), ["R3"]);
  assert.deepEqual(one({ title: "The plain route always errs", text: "The plain route always answers 400 when the symbol is left out.", requests: [12] }), ["R4"]);
  assert.deepEqual(one({ title: "The Overview page is the same each time", text: "The Overview page is always the same, with its base URL https://api.acme.example.", requests: [1, 8] }), []);
});

test("R5: what a finding says of the 402 itself, held to that 402", () => {
  assert.deepEqual(one({ title: "The 402 is of version 3", text: "The 402 gives `x402Version: 3` in its header.", requests: [5] }), ["R5"]);
  assert.deepEqual(one({ title: "The 402 names its version", text: "The 402 gives `x402Version` in its header.", requests: [5] }), []);
});

test("G1 and G2: a guess said as one, and only a guess marked as one", () => {
  assert.deepEqual(one({ text: "The Overview page probably gives the base URL https://api.acme.example for every route." }), ["G1"]);
  assert.deepEqual(one({ guess: true, text: "A guess: the Overview page's base URL https://api.acme.example serves every route." }), ["G1"], "the title states as fact what the text calls a guess");
  assert.deepEqual(one({ guess: true, title: "A guess: the base URL serves every route", text: "A guess: the Overview page's base URL https://api.acme.example serves every route." }), []);
  assert.deepEqual(one({ guess: true }), ["G2"]);
});

test("U1 to U5: what is the run's, not the product's", () => {
  assert.deepEqual(one({ text: "The paying wallet could not pay what the Overview page asked." }), ["U1"]);
  assert.deepEqual(rules(report({}, "The block endpoint answered once paid. The paying wallet held no funds on Base for the quote.")), [], "one no-funds sentence in the summary of a run stopped by its funds");
  assert.deepEqual(one({ text: "The payment went through, and the Overview page gives the base URL." }), ["U2"]);
  assert.deepEqual(one({ text: "This run read the Overview page, which gives the base URL." }), ["U3"]);
  assert.deepEqual(one({ text: "The Overview page's description is cut off at 280 characters by the product." }), []);
  assert.deepEqual(one({ text: "The brief named the Overview page, which gives the base URL." }), ["U4"]);
  assert.deepEqual(one({ text: "I read the Overview page, which gives the base URL." }), ["U3", "U5"]);
  assert.deepEqual(one({ text: 'The Overview page is titled "Overview | Acme *API*", which names the product.' }), []);
});

test("C1: a count the cited answer gives otherwise", () => {
  assert.deepEqual(one({ title: "The models route lists its models", text: "The models route lists 5 models by name.", requests: [13] }, withModels), ["C1"]);
  assert.deepEqual(one({ title: "The models route lists its models", text: "The models route lists 6 models by name.", requests: [13] }, withModels), []);
});

test("P1 to P5 and L1: what says nothing new", () => {
  const twice = "The Overview page gives the base URL and nothing more about it.";
  assert.ok(rules(report({ findings: [finding({ text: twice }), finding({ title: "The base URL is all the page gives", text: twice })] })).includes("P1"));
  assert.equal(rules(report({ findings: [finding({ text: `${twice} ${twice} ${twice}` })] })).filter((r) => r === "P1").length, 1, "a sentence said three times is one problem");
  assert.ok(rules(report({ findings: [finding(), finding({ title: "The Overview page names its base URL" })] })).includes("P2"));
  assert.ok(rules(report({ findings: [finding({ text: "The block endpoint answered once it was paid, and the quote endpoint asked for a payment first." })] })).includes("P3"));
  assert.deepEqual(one({ title: "The plain route answered 400", text: "GET /v1/plain answered 400 with missing_symbol as its error.", requests: [12] }), ["P4"]);
  assert.deepEqual(one({ title: "The block endpoint works", text: "The block endpoint gave its result after the paid call.", requests: [5] }), ["P5"]);
  assert.deepEqual(one({ text: "Worth noting: the Overview page gives the base URL https://api.acme.example." }), ["L1"]);
});

test("a report goes back once with its problems listed by the part each is in, the run's own words and facts first, at most twenty", () => {
  const problems = holdToRecord(report({ findings: [finding({ text: "I read the docs; the docs never say what a call costs." }), finding({ title: "A second point", text: 'The page says "per call pricing".' })] }), record);
  assert.deepEqual(problems.map((p) => [p.rule, p.part]), [["U3", "finding 1"], ["U5", "finding 1"], ["F1", "finding 2"], ["R1", "finding 1"]]);
  assert.match(sendBack(problems), /^The report was not taken yet: 4 things in it are not backed by the record or do not belong in a report to the product's team, listed under problems with the part each is in\. .* It comes back only once: whatever still does not hold after that is left out of the report\.$/);
  assert.equal(LISTED, 20);
});

test("what is taken with problems still in it: each failing finding left out and kept whole, its stop left with its request, the summary and the result from the record", () => {
  const failing: Problem[] = [{ rule: "F1", part: "finding 1", finding: 1, text: "Finding 1 quotes \"x\", which request 12 does not say." }];
  const r = report({ stops: [{ request: 12, finding: 1 }], findings: [finding({ requests: [12] }), finding({ title: "The Overview page names one host" })] });
  const kept = withhold(r, failing, record);
  assert.deepEqual(kept.run.findings.map((f) => f.title), ["The Overview page names one host"]);
  assert.deepEqual(kept.run.stops, [{ request: 12 }], "the stop keeps its request and answer");
  assert.deepEqual(kept.run.withheld, [{ finding: r.run.findings[0], why: failing[0]!.text, passage: null }]);
  assert.equal(kept.run.summaryFromRecord, undefined);
  const summary = withhold(r, [{ rule: "S1", part: "summary", finding: null, text: "…" }], record);
  assert.equal(summary.run.summaryFromRecord, true);
  const result = withhold(report({ result: { reached: "yes", requests: [12] }, stops: [] }), [{ rule: "S4", part: "result", finding: null, text: "…" }], record);
  assert.deepEqual([result.run.result, result.run.stops], [{ reached: "partly", requests: [] }, [{ request: 12 }]], "a yes the record does not bear out is partly, and the stop is the last request answered with anything but success");
  const stopless = withhold(report({ result: { reached: "no", requests: [] }, stops: [] }), [{ rule: "S5", part: "stops", finding: null, text: "…" }], record);
  assert.deepEqual([stopless.run.result, stopless.run.stops], [{ reached: "no", requests: [] }, [{ request: 12 }]], "the agent's own no stands");
});

test("the evidence is the product's bytes: the 402's header counts only when quoted as the header's, and the desk's own words never", () => {
  assert.deepEqual(one({ title: "The block endpoint names its version", text: 'The block endpoint gives "x402Version" in its answer.', requests: [5] }), ["F1"]);
  assert.deepEqual(one({ title: "The block endpoint names its version", text: 'The block endpoint\'s payment header gives "x402Version".', requests: [5] }), []);
  assert.deepEqual(one({ title: "The block endpoint says it settled", text: 'The block endpoint says "The seller reports it settled".', requests: [5] }), ["F1"], "paid.detail is the desk's");
});

test("P4 is for a finding citing one request: two answers side by side say what neither line does", () => {
  assert.deepEqual(one({ title: "The plain route answered 400", text: "GET /v1/plain answered 400 with missing_symbol as its error.", requests: [12, 1] }), []);
  assert.deepEqual(one({ title: "The plain route answered 400", text: "GET /v1/plain answered 400 with missing_symbol as its error.", requests: [12, 40] }), ["S2"], "counted by what it cites, the record's or not");
});

test("the summary's facts are held to the whole record", () => {
  assert.deepEqual(rules(report({}, 'The plain endpoint answers with "missing_symbol" when the symbol is left out.')), []);
  assert.deepEqual(rules(report({}, 'The block endpoint answered once paid, and the quote endpoint says "free for everyone".')), ["F1"]);
  assert.deepEqual(rules(report({}, "The block endpoint answered once paid, at 5 USDC.")), ["F1"]);
});
