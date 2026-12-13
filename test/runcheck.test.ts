import { test } from "node:test";
import assert from "node:assert/strict";
import type { Step } from "../src/lines.ts";
import { holdToRecord, LISTED, paidWords, saidAgain, sendBack, THRESHOLDS, withhold, type Problem } from "../src/runcheck.ts";
import { runReportOf, type RunDelivery } from "../src/runpart.ts";
import type { Finding } from "../src/runreport.ts";
import { offer, record, request } from "./runreport.fixture.ts";

const finding = (over: Partial<Finding> = {}): Finding => ({ title: "The Overview page names the base URL", text: "The Overview page gives the base URL https://api.acme.example and says nothing more of it.", requests: [1], support: [], detour: false, guess: false, ...over });
const report = (over: Partial<RunDelivery> = {}, summary = "The block endpoint answered once paid, and the quote endpoint asked for a payment."): { summary: string; run: RunDelivery } => ({ summary, run: { result: { reached: "partly", requests: [5] }, stops: [{ request: 6 }], findings: [finding()], ...over } });
const rules = (r: { summary: string; run: RunDelivery }, lines: readonly Step[] = record, timeUp = false) => holdToRecord(r, lines, { timeUp }).map((p) => p.rule);
const problem = (over: Partial<Problem> & Pick<Problem, "rule">): Problem => ({ part: "finding 1", finding: 1, text: "…", why: "…", sentence: null, ...over });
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
  assert.deepEqual(rules(report({ stops: [{ request: 13 }] }), ending, true), [], "the run's time, at its last request, delivered at or after the final call");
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
  assert.deepEqual(one({ guess: true, text: "A guess: the Overview page's base URL https://api.acme.example serves every route." }), [], "a title stating what the record shows, the guess marked once in the text");
  assert.deepEqual(one({ guess: true, title: "A guess: the base URL serves every route", text: "A guess: the Overview page's base URL https://api.acme.example serves every route." }), []);
  assert.deepEqual(one({ guess: true }), ["G2"]);
});

test("G1 and G2: a finding's own words mark it as a guess, whatever its guess field says", () => {
  const guessRules = (f: Partial<Finding>) => one(f).filter((r) => r === "G1" || r === "G2");
  // A delivery whose guess field is false under a "Guess:" title and a text that says it is a guess: kept.
  assert.deepEqual(guessRules({ guess: false, title: "Guess: the live ETH price may be the docs' sample value, not a real reading.", text: "The paid answer from GET /v1/price?symbol=ETH gave \"usd\":\"3141.59\". This is the same figure the API page uses in its example answer. Only the \"at\" timestamp was different. This is a guess: the endpoint may be returning a fixed sample price instead of the latest market price. If so, paying customers get data with no value. The team should check that the endpoint serves live prices." }), []);
  assert.deepEqual(guessRules({ guess: false, text: "This is a guess: the Overview page's base URL https://api.acme.example serves every route." }), [], "a sentence of the text that says it is a guess");
  assert.deepEqual(guessRules({ guess: false, text: "The Overview page probably gives the base URL https://api.acme.example for every route." }), ["G1"], "a hedge and no mark in the words or the field");
  assert.deepEqual(guessRules({ guess: false, text: "This is not a guess: the Overview page probably gives the base URL https://api.acme.example." }), ["G1"], "saying it is not a guess marks nothing");
  // Field set, a title stating what the record shows, and one sentence of the text opening with "Guess:": marked, kept.
  assert.deepEqual(guessRules({ guess: true, title: "The PDF route asks for payment when the required url parameter is missing", text: "The home page says bad input is turned down with HTTP 400 before any payment is checked. A GET to /api/pdf with no query string got a 402 Payment required answer instead. That same answer marks url as required. The answer does not say whether a paid call without url would be charged. Guess: a customer whose client pays every 402 automatically could pay for a call that cannot succeed. The route should check its required url parameter before it asks for payment, as the home page describes." }), [], "a sentence opening with Guess: marks it");
});

test("G1 and G2: a guess marked once, in its title by opening with it or by a word that hedges, or in a sentence of its text", () => {
  const guessed = (title: string) => one({ guess: true, title, text: "This is a guess. The price the paid call returned equals the example on the Overview page, so it may never change." });
  for (const title of [
    "Guess: the paid price may be a fixed placeholder equal to the docs example",
    "Guess: the price may be a fixed placeholder rather than a live one",
    "Guess: the price may be fixed, since it matches the API page example",
    "Guess: the price may be a fixed placeholder, as it equals the docs example",
    "The price might be a fixed placeholder",
    "The price could be the docs example",
    "The price is possibly the docs example",
    "The price appears to be fixed",
    "The price seems to be fixed",
  ]) assert.deepEqual(guessed(title), [], title);
  assert.deepEqual(guessed("The price matches the Overview page's example"), [], "the guess marked in the text alone: whether a title states the guess itself is the reading's to judge");
  const titleOnly = one({ guess: true, title: "Guess: the price is a fixed placeholder", text: "The price the paid call returned equals the example on the Overview page https://api.acme.example." });
  assert.deepEqual(titleOnly, [], "the guess marked in the title alone");
  assert.ok(one({ guess: true, title: 'The page says "may" twice', text: "The Overview page gives the base URL https://api.acme.example and says nothing more of it." }).includes("G2"), "a quoted word marks nothing");
});

test("S2: a passage is held to what its request holds: its answer, the 402's terms as the desk records them, and the desk's own line for it", () => {
  const passage = (text: string) => one({ title: "The quote asks for a payment", text: "The quote endpoint answered 402 and asked for a payment on Base.", requests: [6], support: [{ request: 6, text }] }).filter((r) => r === "S2");
  assert.deepEqual(passage("0.05 USDC"), [], "the amount its 402 asked");
  assert.deepEqual(passage("eip155:8453"), [], "the network its offer named");
  assert.deepEqual(passage("its wallet held nothing there"), [], "the desk's line for it, with why it went unpaid");
  assert.deepEqual(passage("0.07 USDC"), ["S2"], "an amount no request shows");
});

test("F1: a value a finding quotes from a page must be in the page as text, never only in its markup; a passage copied from the answer is held to the answer as it came", () => {
  const html = '<!doctype html><html><head><title>Reference</title></head><body><h1>Reference</h1><div class="openapi-skeleton"></div><p>Request: <code>GET /v1/block</code></p><script>window.fill = "panel";</script></body></html>';
  const lines = [...record, ...request("https://docs.acme.example/reference", true, { request: 13, status: 200, contentType: "text/html", body: html, truncated: false })];
  const quoting = (text: string, support: Finding["support"] = []) => one({ title: "The Reference page shows no request details", text, requests: [13], support }, lines).filter((r) => r === "F1" || r === "S2");
  assert.deepEqual(quoting('The Reference page has an empty "openapi-skeleton" block.'), ["F1"], "a class name is markup");
  assert.deepEqual(quoting('The Reference page script sets "window.fill".'), ["F1"], "so is a script");
  assert.deepEqual(quoting('The Reference page gives only "GET /v1/block" as the request.'), [], "what the page shows as text");
  assert.deepEqual(quoting("The Reference page gives only the request line.", [{ request: 13, text: '<div class="openapi-skeleton"></div>' }]), [], "a passage copied from the answer as it came");
});

test("S5: a stop the record explains with the run's own reason takes no finding in its place", () => {
  const stopped = (request: number) => holdToRecord(report({ result: { reached: "no", requests: [] }, stops: [{ request, finding: 1 }], findings: [finding({ requests: [request] })] }), record).filter((p) => p.rule === "S5");
  assert.match(stopped(6)[0]?.text ?? "", /^Stop 1 is at request 6, which the run did not get past for its own reason; the desk gives that reason from the record\./, "its wallet held nothing");
  assert.deepEqual(stopped(7), [], "a host that did not answer is the product's, and may take a finding");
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
  const thrice = report({ findings: [finding({ text: `${twice} ${twice} ${twice}` })] });
  const repeats = holdToRecord(thrice, record).filter((p) => p.rule === "P1");
  assert.deepEqual(repeats.map((p) => p.sentence), [{ in: "text", at: 1 }, { in: "text", at: 2 }], "each repeat by its place");
  assert.equal(withhold(thrice, repeats, record).run.findings[0]!.text, twice, "said once after the leave-out");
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
  const failing = [problem({ rule: "F1", why: 'It gives "x", which the requests it cites do not hold.' })];
  const r = report({ stops: [{ request: 12, finding: 1 }], findings: [finding({ requests: [12] }), finding({ title: "The Overview page names one host" })] });
  const kept = withhold(r, failing, record);
  assert.deepEqual(kept.run.findings.map((f) => f.title), ["The Overview page names one host"]);
  assert.deepEqual(kept.run.stops, [{ request: 12 }], "the stop keeps its request and answer");
  assert.deepEqual(kept.run.withheld, [{ finding: r.run.findings[0], why: failing[0]!.why, passage: null }]);
  assert.equal(kept.run.summaryFromRecord, undefined);
  const summary = withhold(r, [problem({ rule: "S1", part: "summary", finding: null })], record);
  assert.equal(summary.run.summaryFromRecord, true);
  const result = withhold(report({ result: { reached: "yes", requests: [12] }, stops: [] }), [problem({ rule: "S4", part: "result", finding: null })], record);
  assert.deepEqual([result.run.result, result.run.stops], [{ reached: "partly", requests: [] }, [{ request: 12 }]], "a yes the record does not bear out is partly, and the stop is the last request answered with anything but success");
  const stopless = withhold(report({ result: { reached: "no", requests: [] }, stops: [] }), [problem({ rule: "S5", part: "stops", finding: null })], record);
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

const page = (n: number, title: string, text: string) => ({ request: n, status: 200, contentType: "text/html", body: `<title>${title}</title><p>${text}</p>`, truncated: false });

test("1: a finding sentence that adds to the summary's point is not a repeat; a true repeat leaves out that sentence alone", () => {
  const session = [...record, ...request("https://api.acme.example/v1/price", true, json(13, { error: "session_required", detail: "This call needs a session." }, { status: 401 }))];
  const expands = report({ findings: [finding({ title: "The price route needs a session", text: 'GET /v1/price answers 401 `session_required` with "This call needs a session." until a session is passed.', requests: [13] })] }, "GET /v1/price needs a session.");
  assert.deepEqual(holdToRecord(expands, session).map((p) => p.rule), []);
  const repeats = report({ findings: [finding({ text: "The Overview page gives the base URL https://api.acme.example and nothing more. The block endpoint answered after it was paid, and the quote endpoint asked for a payment." })] });
  const problems = holdToRecord(repeats, record);
  assert.deepEqual(problems.map((p) => [p.rule, p.sentence]), [["P3", { in: "text", at: 1 }]]);
  assert.deepEqual(withhold(repeats, problems, record).run.findings.map((f) => f.text), ["The Overview page gives the base URL https://api.acme.example and nothing more."], "the finding stays without its repeated sentence");
});

test("2: a title's claim that something is not documented takes the pages its text names", () => {
  assert.deepEqual(one({ title: "Sessions are not documented", text: "The Overview page never mentions sessions." }), []);
  assert.deepEqual(one({ title: "Sessions are not documented", text: "Calls to the block endpoint need a session first." }), ["R1"]);
});

test("3: style rules leave out their sentence, form is noted, and only unbacked or the run's own statements take the whole finding", () => {
  const take = (f: Partial<Finding>) => {
    const r = report({ findings: [finding(f)] });
    return withhold(r, holdToRecord(r, record), record).run;
  };
  const base = "The Overview page gives the base URL https://api.acme.example and nothing more.";
  for (const extra of ["I could not find a second host on the Overview page.", "Worth noting: the Overview page gives one host only."]) {
    const run = take({ text: `${base} ${extra}` });
    assert.deepEqual(run.findings.map((f) => f.text), [base], extra);
    assert.match(run.dropped![0]!, /^In the finding "The Overview page names the base URL", ".*" was left out: It (was written in the first person|gave the team nothing to act on)\.$/);
  }
  const worked = take({ title: "The block endpoint works", text: "The block endpoint gave its result after the paid call. Its answer holds the result as hex." , requests: [5] });
  assert.deepEqual(worked.findings.map((f) => [f.title, f.text]), [["The block endpoint gave its result after the paid call.", "Its answer holds the result as hex."]], "a title that says only that it worked gives way to the next sentence");
  const formatted = take({ text: `${base}\n- one host` });
  assert.equal(formatted.findings.length, 1, "Markdown in the text is noted, not left out");
  assert.match(formatted.dropped![0]!, /Markdown structure; it is shown as written/);
  const unbacked = take({ text: 'The Overview page says "two hosts".' });
  assert.deepEqual([unbacked.findings, unbacked.withheld?.map((w) => w.why)], [[], ['It gives "two hosts", which the requests it cites do not hold.']]);
  assert.deepEqual(take({ text: "I read it." }).withheld?.map((w) => w.why), ["It speaks of the run's own reading or tools. Nothing else in it was left to stand."]);
});

test("4: a product's own words about records, truncation, wallets, briefs and numbers are not the run's", () => {
  const dns = [...record, ...request("https://api.acme.example/v1/zones", true, json(13, { records: [{ type: "A" }], note: "Update the record with PUT; a long value is truncated at 255 characters." }))];
  const zone = (text: string) => rules(report({ findings: [finding({ title: "The zones route names its records", text, requests: [13] })] }), dns);
  assert.deepEqual(zone("The zones route gives the record type and says to update the record with PUT."), []);
  assert.deepEqual(zone("The zones route says a long value is truncated at 255 characters."), []);
  assert.deepEqual(zone("The zones route says long values are truncated."), [], "the product's own truncation");
  const bare = [...record, ...request("https://api.acme.example/v1/zones", true, json(13, { records: [{ type: "A", ttl: 300 }] }))];
  assert.deepEqual(rules(report({ findings: [finding({ title: "The zones route lists its records", text: "The zones route lists each record with a TTL, and the record keeps its type.", requests: [13] })] }), bare), ["U3"], "the word alone is not the phrase");
  const named = [...record, ...request("https://iq.example/docs", true, page(13, "IQ Brief", "IQ Brief returns summaries."))];
  assert.deepEqual(rules(report({ findings: [finding({ title: "The IQ Brief page names one route", text: "The IQ Brief page says the brief endpoint returns summaries.", requests: [13] })] }), named), ["U4"]);
  const errors = [...record, ...request("https://docs.acme.example/errors", true, page(13, "Errors", "When a call fails, nothing was charged; retry it."))];
  assert.deepEqual(rules(report({ findings: [finding({ title: "The Errors page says a failed call is free", text: "The Errors page says that when a call fails nothing was charged.", requests: [13] })] }), errors), [], "a phrase the product's own page holds");
  assert.deepEqual(one({ text: "The Overview page says the wallet holds each asset under its own key." }), []);
  const brief = [...record, ...request("https://brief.example/docs", true, page(13, "Brief", "The Brief API returns the brief for a topic."))];
  assert.deepEqual(rules(report({ findings: [finding({ title: "The Brief page names one route", text: "The Brief page says the brief comes from one route.", requests: [13] })] }), brief), []);
  assert.deepEqual(one({ text: 'The Overview page gives the base URL and points to "issue #42" nowhere else.' }).filter((r) => r === "S3"), [], "#42 is the product's");
  assert.deepEqual(one({ text: 'The Overview page gives the base URL https://api.acme.example; its "requests 1 to 5" wording is the product\'s.' }).filter((r) => r === "S3"), [], "inside quotes, not the run's");
  assert.deepEqual(one({ text: "Request 1 gives the base URL https://api.acme.example." }).filter((r) => r === "S3"), ["S3"]);
});

test("5: reworded claims are held too: statuses to what the cited requests answered, dollar amounts, silence, likely, counts in words, the payer's funds, quotes to the page they name", () => {
  const table = [...record, ...request("https://docs.acme.example/errors", true, page(13, "Errors", "503 means the service is down."))];
  assert.deepEqual(rules(report({ findings: [finding({ title: "The Errors page lists 503", text: "The Errors page answered 503 when asked for its table.", requests: [13] })] }), table), ["F1"]);
  assert.deepEqual(one({ title: "The block endpoint asks $0.009", text: "The block endpoint asks $0.009 a call.", requests: [5] }), ["F1"]);
  assert.deepEqual(one({ title: "The block endpoint asks $0.001", text: "The block endpoint asks $0.001 a call.", requests: [5] }), []);
  assert.deepEqual(one({ text: "The documentation is silent on what a call costs, though the Overview page gives the base URL." }), ["R1"]);
  assert.deepEqual(one({ text: "The Overview page likely gives the only base URL https://api.acme.example." }), ["G1"]);
  assert.deepEqual(one({ title: "The models route lists its models", text: "The models route lists ten models by name.", requests: [13] }, withModels), ["C1"]);
  assert.deepEqual(one({ title: "The models route lists its models", text: "The models route lists six models by name.", requests: [13] }, withModels), []);
  assert.deepEqual(one({ text: "The Overview page gives the base URL, which the payer's funds could not reach." }), ["U1"]);
  assert.deepEqual(one({ title: "The plain route names its error", text: 'The Overview page says "missing_symbol".', requests: [1, 12] }), ["F1"], "a quote put on the wrong page");
  assert.deepEqual(one({ title: "The plain route names its error", text: 'GET /v1/plain answers with "missing_symbol".', requests: [1, 12] }), []);
});

test("7: a stop the record holds stays where the agent put it; only a result with no stop takes the record's last unsuccessful request", () => {
  const probed = [...record, ...request("https://api.acme.example/v1/probe", true, json(13, {}, { status: 402 }))];
  const r = report({ result: { reached: "no", requests: [] }, stops: [{ request: 12 }] });
  const problems = holdToRecord(r, probed);
  assert.deepEqual(problems.map((p) => p.rule), ["S5"]);
  assert.deepEqual(withhold(r, problems, probed).run.stops, [{ request: 12 }]);
});

test("8: the rules and the report read a stop's time the same way", () => {
  const ending = [...record, ...request("https://api.acme.example/v1/next", true, json(13, {}))];
  for (const timeUp of [true, false]) {
    const r = report({ result: { reached: "no", requests: [] }, stops: [{ request: 13 }] });
    const excused = !holdToRecord(r, ending, { timeUp }).some((p) => p.rule === "S5");
    const why = runReportOf({ lines: ending, delivery: r, payments: [], sentBack: false, unbacked: false, timeUp, amountOf: () => "", chainOf: () => "" }).run.stops[0]!.why;
    assert.equal(excused, why === "time", `timeUp ${timeUp}`);
  }
});

test("9: a guess not marked as one is asked to be marked or left out, never to lose its hedge", () => {
  const [g] = holdToRecord(report({ findings: [finding({ text: "The Overview page probably gives the only base URL https://api.acme.example." })] }), record);
  assert.equal(g!.text, 'Finding 1 hedges ("probably") and is not marked as a guess. Mark it as a guess once, by opening its title with "Guess:" or in one sentence of its text, and set its guess field to true; or leave it out.');
});

test("a gap in the product's pages and a hedge the product itself makes are not the run's guess", () => {
  assert.deepEqual(one({ title: "The plain route leaves retries open", text: "GET /v1/plain answered 400 `missing_symbol`, so it is unclear whether to retry with the same symbol.", requests: [12] }), []);
  const payments = (text: string) => [...record, ...request("https://docs.acme.example/payments", true, page(13, "Payments", text))];
  const limits = (said: string, body: string) => rules(report({ findings: [finding({ title: "Rate limits may change", text: said, requests: [13] })] }), payments(body));
  assert.deepEqual(limits("The Payments page says rate limits are likely to change.", "Rate limits may change."), [], "given as the page's");
  assert.deepEqual(limits("Rate limits on the Payments route are likely to change.", "Rate limits are likely to change."), [], "the word is the product's");
  assert.deepEqual(limits("Rate limits on the Payments route are likely to change.", "Rate limits may change."), ["G1"]);
});

test("a sentence left out takes the finding with it when what is left points back at it or loses its fact", () => {
  const take = (text: string) => {
    const r = report({ findings: [finding({ title: "The plain route names its error", text, requests: [12] })] });
    return withhold(r, holdToRecord(r, record), record).run;
  };
  const dangling = take("We got 400 `missing_symbol` from GET /v1/plain. This leaves callers of /v1/plain unsure which symbol to send.");
  assert.deepEqual([dangling.findings.length, dangling.withheld?.[0]?.why], [0, "It was written in the first person. What was left would not stand on its own."]);
  const factless = take("We got 400 `missing_symbol` from GET /v1/plain. A newcomer has nothing more to go on.");
  assert.equal(factless.findings.length, 0, "the only cited fact went with the sentence");
  const stands = take("We sent no symbol at first. GET /v1/plain answered 400 `missing_symbol` without naming the symbols it takes.");
  assert.deepEqual(stands.findings.map((f) => f.text), ["GET /v1/plain answered 400 `missing_symbol` without naming the symbols it takes."]);
});

test("the later of two findings that say the same thing, and a finding that says only what the request list shows, are left out", () => {
  const twins = report({ findings: [finding(), finding({ title: "The Overview page gives the base URL", text: "The Overview page names the base URL https://api.acme.example and says nothing more of it." })] });
  const taken = withhold(twins, holdToRecord(twins, record), record).run;
  assert.deepEqual([taken.findings.map((f) => f.title), taken.withheld?.map((w) => w.finding.title)], [["The Overview page names the base URL"], ["The Overview page gives the base URL"]]);
  const listOnly = report({ findings: [finding({ title: "The plain route answered 400", text: "GET /v1/plain answered 400 with missing_symbol as its error.", requests: [12] })] });
  assert.deepEqual(withhold(listOnly, holdToRecord(listOnly, record), record).run.findings, []);
});

test("a sentence that takes the title's place is held to what a title is held to", () => {
  const take = (text: string) => {
    const r = report({ findings: [finding({ title: "The block endpoint works", text, requests: [5] })] });
    return withhold(r, holdToRecord(r, record), record).run;
  };
  assert.equal(take("The block endpoint gave its result after the paid call. Its answer holds the result as hex.").findings.length, 1);
  assert.equal(take("The block endpoint, once paid, gave its result as a hex string under data and a session token beside it, as the docs describe. Its answer holds the result as hex.").findings.length, 0, "too long for a title");
  assert.equal(take("The block endpoint matched its documented answer. Its answer holds the result as hex.").findings.length, 0, "says only that it worked");
});

test("two findings about one endpoint are one point only when the later one's facts are all the earlier one's", () => {
  const SITE = "0x1111111111111111111111111111111111111111";
  const ASKED = "0x2222222222222222222222222222222222222222";
  const priced = [
    ...record,
    ...request("https://docs.acme.example/pricing", true, page(13, "Pricing", `Price: 0.01 USDG a call, paid to ${SITE}.`)),
    ...request("https://api.acme.example/v1/price", true, json(14, { usd: "1" }, { challenge: { required: { x402Version: 2 }, status: 402, contentType: "application/json", body: "{}", truncated: false }, offers: [offer({ amount: "0.05 USDG", units: "50000", payTo: ASKED })] })),
  ];
  const f = (title: string, text: string) => finding({ title, text, requests: [13, 14] });
  const price = f("The Pricing page and the 402 disagree on the price", "The Pricing page and the 402 disagree on the price of GET /v1/price: 0.01 USDG against 0.05 USDG.");
  const payee = f("The Pricing page and the 402 disagree on the payee", `The Pricing page and the 402 disagree on the payee of GET /v1/price: ${SITE} against ${ASKED}.`);
  const both = report({ findings: [price, payee] }, "The price call answered once paid.");
  const problems = holdToRecord(both, priced);
  assert.deepEqual(problems.map((p) => p.rule), []);
  assert.equal(withhold(both, problems, priced).run.findings.length, 2);
  const again = f("The 402 asks more than the Pricing page gives", "The 402 for GET /v1/price asks 0.05 USDG where the Pricing page gives 0.01 USDG.");
  const twice = report({ findings: [price, again] }, "The price call answered once paid.");
  const repeat = holdToRecord(twice, priced);
  assert.deepEqual(repeat.map((p) => p.rule), ["P2"]);
  assert.equal(repeat[0]!.why, 'It says what the finding "The Pricing page and the 402 disagree on the price" says: both give 402, /v1/price, 0.05, 0.01.');
  assert.deepEqual(withhold(twice, repeat, priced).run.findings.map((x) => x.title), [price.title]);
});

test("a URL with a query in a code span keeps its question mark, so the page that gives it backs it", () => {
  const docs = [...record, ...request("https://docs.acme.example/quickstart", true, page(13, "Quickstart", 'Try <code>https://api.acme.example/v1/recommend?need=weather%20forecast&limit=3</code> first.'))];
  assert.deepEqual(rules(report({ findings: [finding({ title: "The Quickstart gives an example request", text: "It gives the example request `https://api.acme.example/v1/recommend?need=weather%20forecast&limit=3`. Nothing else on the page names a parameter.", requests: [13] })] }), docs), []);
});

test("a paid request answered 402 before the payment, so a finding may say it did", () => {
  assert.deepEqual(one({ title: "The block endpoint asks to be paid first", text: "GET /v1/block answered 402 with its terms, and once paid it gave the block.", requests: [5] }), []);
  assert.deepEqual(one({ title: "The block endpoint asks to be paid first", text: "GET /v1/block answered 403 before it was paid.", requests: [5] }), ["F1"]);
});

test("F1 rulings: an absence's quote is held to every cited request; a page is named by its title or its path's last segment; a sentence naming two, or setting a page against an answer, is held to all it names and every answer", () => {
  assert.deepEqual(one({ title: "The Overview page leaves the session unexplained", text: "The Overview page does not explain `session`.", requests: [1, 5] }), [], "the quoted term is in the answer, not the page said to lack it");
  assert.deepEqual(one({ title: "The Overview page leaves the session unexplained", text: "The Overview page leaves `session` out.", requests: [1, 5] }), [], "leaving something out says it is missing");
  assert.deepEqual(one({ title: "The plain route names its error", text: 'The Overview page gives "Base URL https://api.acme.example", but the plain route answers `missing_symbol`.', requests: [1, 12] }), []);
  assert.deepEqual(one({ title: "The plain route names its error", text: 'The Overview page gives "Base URL https://api.acme.example" and `missing_symbol`.', requests: [1, 12] }), ["F1"], "one page named and no contrast: held to that page");
  assert.deepEqual(one({ title: "The plain route names its error", text: 'The Overview page gives "Base URL https://api.acme.example" and /plain gives `missing_symbol`.', requests: [1, 12] }), [], "the plain route named by its path's last segment, written as a path");
  assert.deepEqual(one({ title: "The plain route names its error", text: 'The Overview page gives "Base URL https://api.acme.example" and the plain route gives `missing_symbol`.', requests: [1, 12] }), ["F1"], "a segment that reads as a word names nothing");
  assert.deepEqual(one({ title: "The plain route names its error", text: 'The Overview page gives "Base URL https://api.acme.example", but a call that leaves the symbol out gets `missing_symbol`.', requests: [1, 12] }), [], "a page set against an answer");
});

test("F1 rulings: a status a page gives backs only a clause that gives that page as saying it; what an endpoint answered is held to what it answered", () => {
  const promised = [...record, ...request("https://docs.acme.example/quickstart", true, page(13, "Quickstart", "The first request answers 402 with the terms.")), ...request("https://api.acme.example/v1/price", true, json(14, { error: "session_required" }, { status: 401 }))];
  const said = (text: string) => rules(report({ findings: [finding({ title: "The price route asks for a session first", text, requests: [13, 14] })] }), promised);
  assert.deepEqual(said("The Quickstart says the first request answers 402, but GET /v1/price answered 401."), []);
  assert.deepEqual(said("GET /v1/price answered 402 before it asked for a session."), ["F1"]);
});

test("F1 rulings: a dollar amount with thousands separators is read whole", () => {
  const priced = [...record, ...request("https://api.acme.example/v1/price", true, json(13, { symbol: "ETH", usd: "3141.59" }))];
  assert.deepEqual(rules(report({ findings: [finding({ title: "The price route gives the price in dollars", text: "The price route gives ETH at $3,141.59 in its answer.", requests: [13] })] }), priced), []);
  assert.deepEqual(rules(report({ findings: [finding({ title: "The price route gives the price in dollars", text: "The price route gives ETH at $3,141.60 in its answer.", requests: [13] })] }), priced), ["F1"]);
});

test('C1: "one" before a plural counts nothing, and a sentence that names a cited page counts that page, not another answer', () => {
  assert.deepEqual(one({ title: "The models route lists its models", text: "A newcomer has no warning that one models list will hold every model.", requests: [13] }, withModels), [], "one models list");
  assert.deepEqual(one({ title: "The Overview page counts the models", text: "The Overview page names three models.", requests: [1, 13] }, withModels).filter((r) => r === "C1"), [], "the count is the page's, which the reading checks");
  assert.deepEqual(one({ title: "The models route lists its models", text: "The models route lists 5 models by name.", requests: [1, 13] }, withModels).filter((r) => r === "C1"), ["C1"], "a count the answer it names gives otherwise still fails");
});

test("C1 ruling: a count fires only when no cited answer holds it, never on a status, a number after a point, or a span of time", () => {
  const counted = [...record, ...request("https://api.acme.example/v1/models", true, json(13, { models: ["a", "b", "c", "d", "e", "f"] })), ...request("https://api.acme.example/v1/models?tier=free", true, json(14, { models: ["a", "b", "c"], requests: [1, 2], credits: { a: 1, b: 2 } }, { status: 401 }))];
  const count = (text: string) => rules(report({ findings: [finding({ title: "The models route lists its models", text, requests: [13, 14] })] }), counted);
  assert.deepEqual(count("The free tier lists 3 models by name."), [], "one cited answer holds it");
  assert.deepEqual(count("The models route lists 4 models by name."), ["C1"]);
  assert.deepEqual(count("The free tier answered 401 to both requests."), [], "a status");
  assert.deepEqual(count("A call to the free tier costs 0.5 credits."), [], "a number after a point");
});

test("R5 ruling: the 402 is a word of its own in the sentence's own words, and a quote another cited request holds is not the 402's", () => {
  assert.deepEqual(one({ title: "The Overview page names the base URL", text: 'The bess-x402 Overview page gives "Base URL https://api.acme.example".', requests: [1, 5] }), []);
  assert.deepEqual(one({ title: "The block route's 402 points to the base URL", text: 'The 402 from GET /v1/block points to the Overview page, which gives "Base URL https://api.acme.example".', requests: [1, 5] }), []);
  assert.deepEqual(one({ title: "The block route's 402 names a version", text: 'The 402 from GET /v1/block gives "version 9".', requests: [1, 5] }), ["R5"]);
  assert.deepEqual(one({ title: "The Overview page names another host", text: 'The bess-x402 Overview page gives "Base URL https://other.example".', requests: [1, 5] }), ["F1"], "a host's name is not the 402");
});

test("R5 ruling, from a run: a Payments page's own words in a sentence about the 402 are the page's, so a true empty-body finding stands", () => {
  const paying = [...record, ...request("https://docs.acme.example/payments", true, page(13, "Payments", "Each 402 carries the payment terms in its body."))];
  assert.deepEqual(rules(report({ findings: [finding({ title: "The block route's 402 has an empty body", text: 'The Payments page says "Each 402 carries the payment terms in its body", but the 402 from GET /v1/block has an empty JSON body.', requests: [13, 5] })] }), paying), []);
});

test("U ruling: a sentence about the run's own payment is left out alone, with the guard on what is left", () => {
  const take = (text: string) => {
    const r = report({ findings: [finding({ title: "The block endpoint answers as hex", text, requests: [5] })] });
    return withhold(r, holdToRecord(r, record), record).run;
  };
  assert.deepEqual(take("The payment went through on the first try. GET /v1/block answers with the result as hex under `data`.").findings.map((f) => f.text), ["GET /v1/block answers with the result as hex under `data`."]);
  assert.equal(take("The payment went through for GET /v1/block. It answers with the result as hex.").findings.length, 0, "what is left points back at it");
});

test("a quote's full stop does not expose its status as the report's own, and a code span may give a paid request's 402", () => {
  assert.deepEqual(one({ title: "The plain route names its error", text: 'GET /v1/plain answered 400 with "Bad request. HTTP 400 means a symbol is missing" in its body.', requests: [12] }), ["F1"], "the quote is not in the answer, and its status is not read as the report's");
  assert.equal(holdToRecord(report({ findings: [finding({ title: "The plain route names its error", text: 'GET /v1/plain answered 400 with "Bad request. HTTP 503 means a symbol is missing" in its body.', requests: [12] })] }), record).filter((p) => /HTTP 503/.test(p.text) && !/Bad request/.test(p.text)).length, 0);
  assert.deepEqual(one({ title: "The block endpoint asks to be paid first", text: "GET /v1/block answered `402` before it was paid.", requests: [5] }), []);
});

test("a page titled with a common word is named only as a page", () => {
  const api = [...record, ...request("https://docs.acme.example/docs/api", true, page(13, "API", "GET /v1/plain answers JSON."))];
  assert.deepEqual(rules(report({ findings: [finding({ title: "The plain route names its error", text: "The API then returned `missing_symbol` to a call that sent an empty symbol.", requests: [13, 12] })] }), api), [], "the word, not the page");
  assert.deepEqual(rules(report({ findings: [finding({ title: "The API page names no error", text: "The API page gives `missing_symbol` in its examples.", requests: [13, 12] })] }), api), ["F1"], "the page, by its title before page");
});

test("each quote is held to the page named nearest before it, and only what an absence governs is widened; R5 and C1 keep to what the sentence names", () => {
  const paid = { challenge: { required: { x402Version: 2 }, status: 402, contentType: "application/json", body: "{}", truncated: false } };
  const site = [
    ...record,
    ...request("https://docs.acme.example/pricing", true, page(13, "Pricing", "A free first call, then one cent a call.")),
    ...request("https://docs.acme.example/quickstart", true, page(14, "Quickstart", "Send X-Symbol: ETH with each call.")),
    ...request("https://api.acme.example/v1/paid", true, json(15, { ok: true }, paid)),
    ...request("https://api.acme.example/v1/list", true, json(16, { results: [1, 2, 3] })),
    ...request("https://docs.acme.example/example.json", true, json(17, { results: [1, 2, 3, 4, 5] })),
  ];
  const held = (title: string, text: string, requests: number[]) => rules(report({ findings: [finding({ title, text, requests })] }), site);
  assert.deepEqual(held("The pages disagree on the header", 'The Pricing page says "Send X-Symbol: ETH", not X-Asset.', [13, 14]), ["F1"], "the absence governs X-Asset, not the quote before it");
  assert.deepEqual(held("The pages disagree on the header", 'The Quickstart says "Send X-Symbol: ETH", not X-Asset.', [13, 14]), []);
  assert.deepEqual(held("The 402 repeats the pricing", 'The 402 from /v1/paid says "A free first call".', [13, 15]), ["R5"], "only the Pricing page says it, and the sentence does not name it");
  assert.deepEqual(held("The pages disagree", 'The Quickstart says "A free first call", while the Pricing page says "Send X-Symbol: ETH".', [13, 14]).filter((r) => r === "F1").length, 2, "both attributions swapped, each quote on the wrong page");
  assert.deepEqual(held("The pages disagree", 'The Pricing page says "A free first call", while the Quickstart says "Send X-Symbol: ETH".', [13, 14]), []);
  assert.deepEqual(held("The list route counts its results", "GET /v1/list returns 5 results by default.", [16, 17]), ["C1"], "held to the list's own answer, not the example");
  assert.deepEqual(held("The list route counts its results", "GET /v1/list returns 3 results by default.", [16, 17]), []);
});

test("a quote that is itself a request's path is backed by that request", () => {
  const guide = [...record, ...request("https://docs.acme.example/docs/quickstart", true, page(13, "Quickstart", "Start here."))];
  assert.deepEqual(rules(report({ findings: [finding({ title: "The Overview page sends readers on", text: "`/docs/quickstart`: the Overview page sends readers there first.", requests: [1, 13] })] }), guide), []);
});

test("a quote said by something the clause does not name is held to every cited request, and the 402 says only what it is named before", () => {
  const site = [...record, ...request("https://docs.acme.example/guide", true, page(13, "Guide", "POST /v1/block: Search the web and get results."))];
  assert.deepEqual(rules(report({ findings: [finding({ title: "The guide names the block route", text: 'It documents POST /v1/block as "Search the web and get results".', requests: [13, 5] })] }), site), [], "\"It\" is not the block route, nor its 402");
  assert.deepEqual(rules(report({ findings: [finding({ title: "The 402 says what the guide says", text: 'The 402 from GET /v1/block says "Search the web and get results".', requests: [13, 5] })] }), site), ["R5"]);
});

test("a request named inside a code span, or the topic a sentence opens with, never says a quote", () => {
  const site = [...record, ...request("https://docs.acme.example/quickstart", true, page(13, "Quickstart", 'Run <code>curl "https://api.acme.example/v1/plain?symbol=ETH"</code>. It answers with 0.01 USDC on Base, to the address in the terms.'))];
  const say = (text: string) => rules(report({ findings: [finding({ title: "The Quickstart gives the terms", text, requests: [13, 12] })] }), site);
  assert.deepEqual(say('The Quickstart shows `curl "https://api.acme.example/v1/plain?symbol=ETH"` and says "0.01 USDC on Base, to the address in the terms".'), []);
  assert.deepEqual(say('The Quickstart shows `curl "https://api.acme.example/v1/plain?symbol=ETH"` and says "missing_symbol".'), ["F1"], "held to the Quickstart, which does not say it");
  const spec = [...record, ...request("https://api.acme.example/openapi.json", true, json(13, { paths: { "/v1/plain": { required: ["symbol", "venue"] } } }))];
  assert.deepEqual(rules(report({ findings: [finding({ title: "The spec names the fields", text: "For /v1/plain: the required fields are `symbol` and `venue`.", requests: [13, 12] })] }), spec), [], "the endpoint is the topic, the spec the source");
});

test("a finding's sentence is said again when most of its content words are in its title, its stop's line or an earlier sentence; nothing is sent back for it", () => {
  const session = '{"error":"session_required","detail":"This call needs a session."}';
  const lines = request("https://api.acme.example/v1/price?symbol=ETH", true, { request: 1, status: 401, contentType: "application/json", body: session, truncated: false });
  const f = (title: string, text: string): Finding => ({ title, text, requests: [1], support: [], detour: false, guess: false });
  const cedar = f(
    "The price call requires a session that the docs index, Quickstart and API pages never mention.",
    'The Quickstart says the first request answers 402. The docs index, the Quickstart page and the API page do not mention a session. The call answered 401 "session_required".',
  );
  const run = { findings: [cedar], stops: [{ request: 1, finding: 1 }] };
  assert.equal(THRESHOLDS.saidAgain, 0.8);
  assert.deepEqual(saidAgain(run, lines).map((d) => [d.finding, d.sentence, d.of]), [[1, "The docs index, the Quickstart page and the API page do not mention a session.", "its title"]]);
  const stopLine = f("The price endpoint needs a session", "The endpoint answered with the error session_required and the detail that this call needs a session.");
  assert.deepEqual(saidAgain({ findings: [stopLine], stops: [{ request: 1, finding: 1 }] }, lines).map((d) => d.of), ["its stop's line"], "the answer's excerpt is on the stop's line when the finding does not quote it");
  assert.deepEqual(saidAgain({ findings: [stopLine], stops: [] }, lines), [], "no stop, no stop's line");
  const twice = f("Prices are fixed", "The paid answer gave the same usd figure as the example. The paid answer gave the example's usd figure again. Guess: the price is fixed.");
  assert.deepEqual(saidAgain({ findings: [twice], stops: [] }, lines).map((d) => d.of), ["sentence 1"]);
  assert.deepEqual(saidAgain({ findings: [f("A session is needed", "A session is needed.")], stops: [] }, lines), [], "under four content words, nothing is held to repeat");
  assert.deepEqual(holdToRecord({ summary: "The price call answered 401.", run: { result: { reached: "no", requests: [] }, stops: [{ request: 1, finding: 1 }], findings: [cedar] } }, lines).filter((p) => p.text.includes("said again")), [], "not one of the rules a report is held to");
});

test("a word that says a payment was made is flagged only where the record shows no payment settled", () => {
  const summary = "The Search endpoint answered 402 asking 0.0252 USDC on Base or Solana, and the run stopped there without a paid search result. The homepage's Web Search price does not match the price llms.txt lists or the price charged, and llms.txt gives no request or response schema for the endpoint.";
  const unpaid = request("https://api.acme.example/search", true, { request: 1, status: 402, contentType: "application/json", body: "", truncated: false });
  const flagged = paidWords({ summary, run: { findings: [{ title: "t", text: "The team bought nothing.", requests: [1], support: [], detour: false, guess: false }] } }, unpaid);
  assert.deepEqual(flagged.map((f) => [f.part, f.word]), [["the summary", "charged"]]);
  assert.match(flagged[0]!.sentence, /^The homepage's Web Search price does not match the price llms\.txt lists or the price charged/);
  assert.deepEqual(paidWords({ summary, run: { findings: [] } }, record).filter((f) => f.part === "the summary").length, record.some((l) => (l as { output?: { paid?: { status?: string } } }).output?.paid?.status === "settled") ? 0 : 1, "a settled payment in the record: nothing to flag");
});

test("payment wording keeps denials, product terms and time spent, while correcting money the run says it spent", () => {
  const lines = request("https://api.acme.example/call", true, { request: 1, status: 402, contentType: "application/json", body: '{"price":"0.01","currency":"USDC"}', truncated: false });
  const flags = (text: string) => paidWords({ summary: text, run: { findings: [] } }, lines).map((f) => f.word);
  for (const text of [
    "The endpoint never charged a fee.",
    "The endpoint charged nothing for the request.",
    "The run did not pay for the request and bought nothing.",
    "The docs say a failed call was charged nothing.",
    "The Pricing page says the service charged per call.",
    "Customers are charged per call.",
    "The Pricing page lists the price charged per request.",
    "The endpoint would have charged for another call.",
    "If the request succeeded the endpoint charged a fee.",
    "If the request succeeded, the endpoint charged a fee.",
    "Unless the trial applied, the endpoint charged a fee.",
    "The docs said the service charged per call.",
    "The endpoint charged neither account.",
    "The endpoint never charged the price charged by its competitor.",
    "The endpoint would, on success, have charged a fee.",
    "The fee was not, under the trial terms, charged.",
    "No payment was charged, and the price charged would have been one cent.",
    "The service spent five seconds generating its answer.",
    'The answer says "charged" beside the price.',
  ]) assert.deepEqual(flags(text), [], text);
  assert.deepEqual(flags("The run spent 0.01 USDC on the call."), ["spent"]);
  assert.deepEqual(flags("The endpoint charged a fee."), ["charged"]);
  assert.deepEqual(flags("The homepage price does not match the price llms.txt lists or the price charged."), ["charged"]);
  assert.deepEqual(flags("The first request was not paid for, but the run spent 0.01 USDC on the next."), [], "mixed payment claims are left unchanged");
});
