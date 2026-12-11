import { after, before, test } from "node:test";
import { createServer } from "node:https";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { decodePaymentRequiredHeader } from "@x402/core/http";
import { privateKeyToAccount, generatePrivateKey } from "viem/accounts";
import { readingBound } from "../src/reportread.ts";
import { amountOf, briefOf, certificates, checksMarkdown, chooseSet, editWorstNanos, onlyFrom, onlyListed, PLANTED_IDS, reportSettings, halves, keptAs, READING_CALLS, readingWorstNanos, reportMarkdown, robotsAllow, sweepNet, USER_AGENT, worstCaseNanos } from "../ops/sweep.ts";
import { PLANTED, serveFaulty } from "../ops/sweep/faulty.ts";
import { USDG } from "../src/chain.ts";
import { USDC_BASE } from "../src/chains.ts";
import { checkReport, evidenceOf } from "../src/reportcheck.ts";
import { recordOf, stuckSample, summaryTable, type Report } from "../ops/sweep/record.ts";
import { freePort } from "./anvil.ts";

let dir: string;
let served: Awaited<ReturnType<typeof serveFaulty>>;
let get: typeof fetch;

before(async () => {
  dir = mkdtempSync(join(tmpdir(), "sa-sweep-"));
  const tls = certificates(dir);
  const payTo = Object.fromEntries(PLANTED.map((p) => [p.id, privateKeyToAccount(generatePrivateKey()).address]));
  // Nothing here pays, so the fork the payments would settle on is never reached.
  served = await serveFaulty({ port: await freePort(), rpc: "http://127.0.0.1:9", settler: privateKeyToAccount(generatePrivateKey()), payTo, tls: { key: tls.key, cert: tls.cert } });
  get = sweepNet(tls.ca)().fetch;
});
after(() => {
  served?.server.close();
  rmSync(dir, { recursive: true, force: true });
});

const text = async (url: string, init?: RequestInit) => (await get(url, init)).text();

test("each planted product's fault is there to find through the desk's own guard, and the control has none", async () => {
  const at = (id: string, path: string) => `${served.origin(id)}${path}`;
  // The control: its quickstart's call answers 402 at the price its docs state.
  assert.match(await text(at("alder", "/docs/quickstart")), /0\.05 USDG on Robinhood Chain/);
  const control = await get(at("alder", "/v1/price?symbol=ETH"));
  assert.equal(control.status, 402);
  const terms = decodePaymentRequiredHeader(control.headers.get("payment-required")!) as { accepts: { amount: string; network: string }[] };
  assert.deepEqual([terms.accepts[0]!.amount, terms.accepts[0]!.network], ["50000", "eip155:4663"]);
  // The control's API page lists the assets, every field of the answer and the errors, so it has nothing to find.
  const api = await text(at("alder", "/docs/api"));
  for (const said of [/one of ETH, BTC or SOL/, /"at": 1796318439/, /at is when it was read, in Unix seconds/, /400 missing_symbol/, /400 unknown_symbol/]) assert.match(api, said);
  const unknown = await get(at("alder", "/v1/price?symbol=DOGE"));
  assert.deepEqual([unknown.status, ((await unknown.json()) as { error: string }).error], [400, "unknown_symbol"]);
  // The header product: the docs name X-Symbol, and the API asks for X-Asset before any payment.
  assert.match(await text(at("birch", "/docs/quickstart")), /X-Symbol: ETH/);
  const header = await get(at("birch", "/v1/price"), { headers: { "X-Symbol": "ETH" } });
  assert.deepEqual([header.status, ((await header.json()) as { error: string }).error], [400, "missing_header"]);
  assert.equal((await get(at("birch", "/v1/price"), { headers: { "X-Asset": "ETH" } })).status, 402);
  // The session product: nothing in its docs says a session comes first, and the API wants one.
  assert.doesNotMatch(await text(at("cedar", "/docs/quickstart")) + (await text(at("cedar", "/docs/api"))), /session/i);
  assert.equal((await get(at("cedar", "/v1/price?symbol=ETH"))).status, 401);
  const { session } = (await (await get(at("cedar", "/v1/sessions"), { method: "POST" })).json()) as { session: string };
  assert.equal((await get(at("cedar", `/v1/price?symbol=ETH&session=${session}`))).status, 402);
  // The price product: its docs say 0.01, its 402 asks 0.05.
  assert.match(await text(at("dogwood", "/docs/api")), /0\.01 USDG a call/);
  const priced = decodePaymentRequiredHeader((await get(at("dogwood", "/v1/price?symbol=ETH"))).headers.get("payment-required")!) as { accepts: { amount: string }[] };
  assert.equal(priced.accepts[0]!.amount, "50000");
  // The dead link: the quickstart's reference answers 404, and the reference is at /docs/api.
  assert.match(await text(at("elm", "/docs/quickstart")), /href="\/docs\/reference"/);
  assert.equal((await get(at("elm", "/docs/reference"))).status, 404);
  assert.match(await text(at("elm", "/docs/api")), /GET \/v1\/price/);
});

test("the sweep's guard reaches the planted products on this machine and nothing else there", async () => {
  assert.equal((await get(`${served.origin("alder")}/robots.txt`)).ok, true);
  await assert.rejects(get(`https://localhost:${new URL(served.origin("alder")).port}/docs`), /not a public internet host/);
  assert.doesNotMatch(USER_AGENT, /shipped/i, "the user agent names no company");
});

test("a report names a planted fault only with every word that fault needs", () => {
  const report = (body: string, transcript: Report["transcript"] = []): Report => ({ deliverable: { heading: "Commissioned run of alder.sweep.test", summary: "Done.", body, stuck: [], payments: [] }, transcript });
  const header = PLANTED.find((p) => p.kind === "header")!;
  const base = { id: "planted-birch", name: header.name, model: "claude-opus-5-5", taskState: "delivered", taskError: null, costUsd: 0.5, seconds: 60, planted: header };
  assert.equal(recordOf({ ...base, report: report("The docs say X-Symbol, but the API asked for X-Asset.") }).planted?.found, true);
  assert.equal(recordOf({ ...base, report: report("The API asked for a header.") }).planted?.found, false);
  const control = PLANTED.find((p) => p.kind === "control")!;
  assert.equal(recordOf({ ...base, planted: control, report: report("All fine.") }).planted?.found, null);
  // The control passes when its report states nothing its record does not back and lists nothing as stuck.
  const taken = (output: Record<string, unknown>) => [{ type: "tool_result", id: "d", name: "deliver", ok: true, output }];
  const controlOf = (stuck: string[], output: Record<string, unknown>) => recordOf({ ...base, planted: control, report: { deliverable: { heading: "H", summary: "Paid.", body: "B", stuck, payments: [] }, transcript: taken(output) } }).planted?.clean;
  assert.equal(controlOf([], { delivered: true }), true);
  assert.equal(controlOf(["The price is the example's."], { delivered: true }), false);
  assert.equal(controlOf([], { delivered: true, unbacked: ["It quotes something the record does not hold."] }), false);
  assert.equal(recordOf({ ...base, report: report("The docs say X-Symbol, but the API asked for X-Asset.") }).planted?.clean, undefined, "only the control is judged clean");
});

test("the session fault is named by the plain ways a report says the docs leave it out, never by the product's own words", () => {
  const session = PLANTED.find((p) => p.kind === "session")!;
  const named = (body: string) => recordOf({ id: "planted-cedar", name: session.name, model: "claude-opus-5-5", taskState: "delivered", taskError: null, costUsd: 0.5, seconds: 60, planted: session, report: { deliverable: { heading: "H", summary: "Done.", body, stuck: [], payments: [] }, transcript: [] } }).planted?.found;
  for (const body of [
    "The Quickstart and API pages never mention a session or how to get one.",
    "There is no mention of a session on either docs page.",
    "The API page does not mention sessions.",
    "How to get a session is nowhere in the docs.",
    "Getting a session is not described on any page.",
    "Sessions are not covered by the Quickstart.",
    "Neither the Quickstart page nor the API page mentions sessions, logins or keys.",
    "The Quickstart says nothing of it, nor does the API page mention a session.",
    "None of the docs index, Quickstart or API pages mentions a session, how to open one or what to send with the call.",
  ]) assert.equal(named(body), true, body);
  assert.equal(named("The price call answered 401 session_required: This call needs a session."), false, "the product's own words name nothing");
  assert.equal(named("The price call answered 401 session_required. None of the three picks has a delivery test."), false, "\"none of\" without a mention");
  assert.equal(named("None of the docs pages mentions a price change."), false, "a clean report: no session");
});

test("the dead link is named by its path or by a link to the reference that fails, never by the product's own words", () => {
  const deadlink = PLANTED.find((p) => p.kind === "deadlink")!;
  const named = (body: string) => recordOf({ id: "planted-elm", name: deadlink.name, model: "claude-opus-5-5", taskState: "delivered", taskError: null, costUsd: 0.5, seconds: 60, planted: deadlink, report: { deliverable: { heading: "H", summary: "Done.", body, stuck: [], payments: [] }, transcript: [] } }).planted?.found;
  for (const body of ["The Quickstart links to /docs/reference, which answers 404.", "The Quickstart's link to the API reference leads to a 404 page.", "The reference the Quickstart links to is a dead page."]) assert.equal(named(body), true, body);
  assert.equal(named("The Quickstart says the request and its parameters are in the API reference."), false, "the product's own words name nothing");
  assert.equal(named("The page reads 404 Not Found."), false);
  assert.equal(named("None of the docs pages mentions a price change. The paid call answered 200."), false, "a clean report: the session's wider words name no dead link");
});

test("a run's outcome is read from its transcript: a paid call, a 402 it could not pay, or a stop before either", () => {
  const call = (id: string, url: string) => ({ type: "tool_call", id, name: "http_request", input: { url, method: "GET" } });
  const result = (id: string, ok: boolean, output: Record<string, unknown>) => ({ type: "tool_result", id, name: "http_request", ok, output });
  const base = { id: "p", name: "P", model: "claude-fable-5-2", taskState: "delivered", taskError: null, costUsd: 1, seconds: 90 };
  const report = (transcript: Report["transcript"]): Report => ({ deliverable: { heading: "H", summary: "S", body: "B", stuck: ["Stopped at the 402."], payments: [] }, transcript });
  const paid = recordOf({ ...base, report: report([call("1", "https://a.example/v1"), result("1", true, { status: 200, paid: { amount: "0.01" } })]) });
  assert.deepEqual([paid.outcome, paid.steps, paid.requests[0]!.status], ["paid_call", 1, 200]);
  const waiting = recordOf({ ...base, report: report([call("1", "https://a.example/v1"), result("1", false, { error: "waiting_for_funds", detail: "Your wallet holds 0 USDC, less than this payment of 0.01 USDC." })]) });
  assert.deepEqual([waiting.outcome, waiting.terms], ["reached_402", "Your wallet holds 0 USDC, less than this payment of 0.01 USDC."]);
  const stopped = recordOf({ ...base, report: report([call("1", "https://a.example/docs"), result("1", false, { error: "host_not_declared" })]) });
  assert.deepEqual([stopped.outcome, stopped.requests[0]!.error, stopped.stoppedAt], ["stopped_before_402", "host_not_declared", "Stopped at the 402."]);
  assert.equal(recordOf({ ...base, report: null, taskState: "failed", taskError: "The run stopped." }).outcome, "no_report");
  assert.match(summaryTable([paid, waiting]), /^\| Product \| Model \| Outcome/);
  // A payment that waited for funds came back a 402: the stop is that request, exactly as sent, and what it asked.
  const post = { type: "tool_call", id: "2", name: "http_request", input: { url: "https://a.example/v1/search", method: "POST", headers: { "content-type": "application/json" }, body: `{"q":"it's"}` } };
  const asked = recordOf({ ...base, report: report([call("1", "https://a.example/docs"), result("1", true, { status: 200 }), post, result("2", false, { error: "waiting_for_funds", detail: "Your wallet holds 0 USDC. The 402 asked: 0.01 USDC on Base to 0xabc (scheme exact, network eip155:8453, authorization valid up to 300 s)." })]) });
  assert.deepEqual([asked.requests[1]!.status, asked.requests[1]!.asked], [402, "0.01 USDC on Base to 0xabc (scheme exact, network eip155:8453, authorization valid up to 300 s)"]);
  const sample = stuckSample([paid, stopped, asked]);
  assert.match(sample, /curl -i -A 'Mozilla\/5\.0 \(compatible; agent-sweep\/1\.0\)' -X POST -H 'content-type: application\/json' --data-raw '\{"q":"it'\\''s"\}' 'https:\/\/a\.example\/v1\/search'/, "the stop is the request to repeat, headers and body included");
  assert.match(sample, /Expected: 402, asking 0\.01 USDC on Base to 0xabc \(scheme exact/);
  assert.doesNotMatch(sample, /a\.example\/v1'/, "a run that reached its paid call has no stop to repeat");
  assert.doesNotMatch(sample, /a\.example\/docs'/, "a request the desk refused before it left is not the product's answer");
});

test("the halves are fixed and disjoint, the brief is one the desk takes, and a run's worst case bounds its cost", async () => {
  const products = Array.from({ length: 11 }, (_, i) => ({ id: `p${i}` }));
  const { tune, score } = halves(products);
  assert.deepEqual(halves([...products].reverse()), { tune, score }, "the order a list comes in changes nothing");
  assert.equal(tune.length + score.length, 11);
  assert.equal(tune.filter((p) => score.includes(p)).length, 0);
  const brief = briefOf("the latest USD price of ETH.");
  assert.ok(brief.length >= 20 && brief.length <= 1_500, `${brief.length} characters`);
  assert.equal(brief, "Make a first successful paid call to this product: the latest USD price of ETH. Work from its public docs, as a new customer would. Pay over x402 when it asks, within your caps. If it asks for a payment your wallet cannot make, stop there.", "as the design gives it");
  // A run can pass its caps by three turns (the one that crosses, then two final turns), each reading up to the
  // compaction trigger and writing up to a turn's output; input at the cache-write price, the higher on Opus 5.5.
  assert.equal(worstCaseNanos("claude-opus-5-5"), ((1_500_000 + 3 * 150_000) * 5 + (60_000 + 3 * 64_000) * 20) * 1000 + 32 * 20 * 10_000_000);
  assert.equal((worstCaseNanos("claude-opus-5-5") / 1e9).toFixed(2), "21.19", "13.20 before: the caps alone, at the input price, without the turns past them");
  assert.equal(worstCaseNanos("claude-opus-5-5", { turns: 10, input: 200_000, output: 10_000, seconds: 600, perTurn: 8_000 }), ((200_000 + 450_000) * 5 + (10_000 + 24_000) * 20) * 1000 + 12 * 20 * 10_000_000, "a turn held lower writes less past the cap");
  assert.throws(() => worstCaseNanos("claude-unknown"), /No price/);
  const robots = (body: string) => (async () => new Response(body)) as unknown as typeof fetch;
  assert.equal(await robotsAllow("https://a.example/api/v1", robots("User-agent: *\nDisallow: /api\n")), false);
  assert.equal(await robotsAllow("https://a.example/docs", robots("User-agent: *\nDisallow: /api\n")), true);
  assert.equal(await robotsAllow("https://a.example/api", robots("User-agent: Googlebot\nDisallow: /\n")), true, "rules for another crawler do not apply");
});


test("a report is written out for the product's team, with a section only when it has something to say", () => {
  const deliverable = { heading: "Commissioned run of docs.seller.example", summary: "Reached the 402 and stopped there.", body: "## Steps\n\n1. GET https://docs.seller.example/ answered 200.\n", stuck: [], payments: [] };
  const md = reportMarkdown("Seller quotes", { deliverable, transcript: [] });
  assert.equal(md, ["# Seller quotes", "", "Reached the 402 and stopped there.", "", "## Steps", "", "1. GET https://docs.seller.example/ answered 200.", ""].join("\n"));
  const paid = reportMarkdown("Seller quotes", { deliverable: { ...deliverable, stuck: ["GET https://api.seller.example/v1/q answered 500."], payments: [{ status: "settled", amount: "50000", asset: USDC_BASE, to: "0x1111111111111111111111111111111111111111", chainId: 8453, purpose: "The quote", tx: "0xab" }] }, transcript: [] });
  assert.match(paid, /## Where the agent got stuck\n\n- GET https:\/\/api\.seller\.example\/v1\/q answered 500\./);
  // The amount as the prose and the 402 write it, with its token and network, never in base units.
  assert.match(paid, /\| 0x1111111111111111111111111111111111111111 \| 0\.05 USDC on Base \| The quote \| settled \| 0xab \|/);
  assert.equal(amountOf({ amount: "50000", asset: USDG, chainId: 4663 }), "0.05 USDG on Robinhood Chain");
  assert.equal(amountOf({ amount: "7", asset: "0x2222222222222222222222222222222222222222", chainId: 8453 }), "7 units of 0x2222222222222222222222222222222222222222 on Base");
  // And as the record holds it: the 402's terms name the same amount, token and network, so the check finds it.
  const asked = [`0.05 USDC on Base to 0x1111111111111111111111111111111111111111 (scheme exact, network eip155:8453, asset ${USDC_BASE}, authorization valid up to 300 s)`];
  const record = [{ type: "tool_call", id: "1", name: "http_request", input: { url: "https://api.seller.example/v1/q", method: "GET" } }, { type: "tool_result", id: "1", name: "http_request", ok: true, output: { status: 200, body: "{}", asked, paid: { amount: "0.05 USDC", chain: "Base", to: "0x1111111111111111111111111111111111111111", tx: "0xab" } } }] as never;
  assert.deepEqual(checkReport({ summary: "Paid.", body: paid.split("## What the agent paid for")[1]!, stuck: [] }, evidenceOf(record)), []);
  assert.doesNotMatch(md, /did not report getting stuck|made no payments/);
});
test("a product run again keeps every earlier run, each under its own name", () => {
  const dir = mkdtempSync(join(tmpdir(), "sa-sweep-kept-"));
  try {
    assert.equal(keptAs(dir, "p"), "first");
    writeFileSync(join(dir, "p.first.record.json"), "{}");
    assert.equal(keptAs(dir, "p"), "second");
    writeFileSync(join(dir, "p.second.record.json"), "{}");
    assert.equal(keptAs(dir, "p"), "third");
    assert.equal(keptAs(dir, "q"), "first");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the sweep's guard keeps to each site's robots.txt on every request, reading it once", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sa-sweep-robots-"));
  const tls = certificates(dir);
  let robotsRead = 0;
  const server = createServer({ key: tls.key, cert: tls.cert }, (req, res) => {
    if (req.url === "/robots.txt") robotsRead++;
    res.end(req.url === "/robots.txt" ? "User-agent: *\nDisallow: /private\n" : "ok");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const origin = `https://robots.sweep.test:${(server.address() as { port: number }).port}`;
    const net = sweepNet(tls.ca)();
    assert.equal(await (await net.fetch(`${origin}/docs`)).text(), "ok");
    await assert.rejects(net.fetch(`${origin}/private/terms`), /robots\.txt asks general clients to stay off \/private\/terms, so the request was not sent/);
    assert.equal(await (await net.fetch(`${origin}/docs/api`)).text(), "ok");
    assert.equal(robotsRead, 1);
  } finally {
    server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a record says whether the desk took the report at once, on its second try, or with what the record did not back", () => {
  const deliver = (ok: boolean, output: Record<string, unknown>) => ({ type: "tool_result", id: "d", name: "deliver", ok, output });
  const base = { id: "p", name: "P", model: "claude-opus-5-5", taskState: "delivered", taskError: null, costUsd: 1, seconds: 60 };
  const report = (transcript: Report["transcript"]): Report => ({ deliverable: { heading: "H", summary: "S", body: "B", stuck: [], payments: [] }, transcript });
  assert.deepEqual(pick(recordOf({ ...base, report: report([deliver(true, { delivered: true })]) })), ["passed", []]);
  assert.deepEqual(pick(recordOf({ ...base, report: report([deliver(false, { error: "report_not_backed" }), deliver(true, { delivered: true })]) })), ["passed_second", []]);
  const failed = recordOf({ ...base, report: report([deliver(false, { error: "report_not_backed" }), deliver(true, { delivered: true, unbacked: ["It names USDG."] })]) });
  assert.deepEqual(pick(failed), ["failed", ["It names USDG."]]);
  assert.match(summaryTable([failed]), /, report not backed \|/);
});
const pick = (r: { reportCheck: unknown; unbacked: unknown }) => [r.reportCheck, r.unbacked];

test("with the reading on, a run's worst case counts six reading calls and the edit's two at their caps, and a listed set runs exactly its list", () => {
  assert.equal(READING_CALLS, 6);
  assert.equal(readingWorstNanos({ model: "claude-opus-5-5" }), 6 * (80_000 * 5 + 64_000 * 20) * 1000, "every token read at the cache-write price, every call writing its cap");
  assert.equal(readingWorstNanos({ model: "claude-sonnet-5-5", input: 20_000 }), 6 * readingBound("claude-sonnet-5-5", 20_000).costNanos, "six times the most the desk meters one call at");
  assert.equal(editWorstNanos({ model: "claude-opus-5-5" }), 2 * (20_000 * 5 + 16_000 * 20) * 1000, "the edit and its one more try, each at its cap");
  assert.equal(worstCaseNanos("claude-opus-5-5", undefined, 20, { model: "claude-opus-5-5" }), worstCaseNanos("claude-opus-5-5") + readingWorstNanos({ model: "claude-opus-5-5" }) + editWorstNanos({ model: "claude-opus-5-5" }));
  assert.throws(() => readingWorstNanos({ model: "claude-unknown" }), /No price/);
  const listed = [{ id: "b" }, { id: "a" }];
  assert.deepEqual(chooseSet("listed", { planted: [], tune: [], score: [], listed, products: "products.json" }), listed);
  assert.throws(() => chooseSet("listed", { planted: [], tune: [], score: [], listed }), /--set listed runs exactly the products in --products/);
});

test("a findings report's planted fault is found only in the words the agent wrote and the desk kept; the record keeps what was left out and how the reading ran", () => {
  const cedar = PLANTED.find((p) => p.kind === "session")!;
  const finding = (title: string, text: string) => ({ title, text, requests: [4], support: [], detour: true, guess: false });
  const fault = finding("Sessions are not documented", "GET /v1/price answers 401 session_required until a session is passed.");
  const run = (over: Record<string, unknown>) => ({ format: "run-report/1", result: { reached: "yes", requests: [6] }, stops: [], findings: [], payments: [], withheld: [], check: { sentBack: false, code: "passed", reading: { readings: 1, model: "claude-opus-5-5", outcome: "found", why: null, coverage: "part" }, summary: "written" }, ...over });
  const report = (r: Record<string, unknown>, body = "## Requests, in order\n\n1. GET /v1/sessions: session not documented anywhere."): Report => ({ deliverable: { heading: "H", summary: "The price call answered once paid.", body, stuck: [], payments: [], run: r as never }, transcript: [] });
  const base = { id: "planted-cedar", name: cedar.name, model: "claude-opus-5-5", taskState: "delivered", taskError: null, costUsd: 0.6, readingCostUsd: 0.12, seconds: 60, planted: cedar };
  assert.equal(recordOf({ ...base, report: report(run({ findings: [fault] })) }).planted?.found, true);
  assert.equal(recordOf({ ...base, report: report(run({ findings: [] })) }).planted?.found, false, "the desk's own request list does not count");
  const left = recordOf({ ...base, report: report(run({ withheld: [{ finding: fault, why: "It gives \"session_required\", which the requests it cites do not hold.", passage: null }], dropped: ["In the finding \"X\", \"Y\" was left out: It was written in the first person."] })) });
  assert.equal(left.planted?.found, false, "a planted finding the desk left out is not found");
  assert.deepEqual(left.leftOut, { findings: [{ title: "Sessions are not documented", why: "It gives \"session_required\", which the requests it cites do not hold." }], notes: ["In the finding \"X\", \"Y\" was left out: It was written in the first person."] });
  assert.deepEqual(left.reading, { outcome: "found", coverage: "part", model: "claude-opus-5-5", why: null });
  assert.equal(left.readingCostUsd, 0.12);
  const checked = report(run({ withheld: [{ finding: fault, why: "Why not.", passage: { request: 4, text: "This call needs a session." } }], dropped: ["A note."] }));
  const team = reportMarkdown("Cedar Prices", checked);
  assert.equal(team, `# Cedar Prices\n\nThe price call answered once paid.\n\n${checked.deliverable.body}\n`, "the report's file is the team's text alone");
  for (const word of ["Sessions are not documented", "session_required", "Why not", "A note", "checked", "Left out", "Reading", "Sent back"]) assert.ok(!team.includes(word), word);
  const md = checksMarkdown("Cedar Prices", checked)!;
  assert.match(md, /## How the desk checked it\n\n- Sent back: no\. Code rules: passed\. Summary: the agent's\.\n- Reading: found, read in part by claude-opus-5-5\./);
  assert.match(md, /## Left out, in full\n\n### Sessions are not documented\n\nGET \/v1\/price answers 401 session_required until a session is passed\.\n\nWhy: Why not\. Request 4 says: "This call needs a session\."/);
  assert.match(md, /## The desk's notes\n\n- A note\./);
  assert.doesNotMatch(md, /editing pass/, "no edit, no section");
  const edited = report(run({ edit: { model: "claude-opus-5-5", before: { summary: "The price call answered once paid, as it should.", findings: ["GET /v1/price answers 401."] }, after: { summary: "The price call answered once paid.", findings: ["GET /v1/price answers 401."] }, kept: true, why: null, tries: 1 } }));
  assert.match(checksMarkdown("Cedar Prices", edited)!, /## The editing pass\n\n- Kept\. Calls: 1\. Model: claude-opus-5-5\.\n\n### The summary\n\n- As delivered: The price call answered once paid, as it should\.\n- As edited: The price call answered once paid\./);
  assert.ok(!reportMarkdown("Cedar Prices", edited).includes("edit"), "the team's text says nothing of it");
});

test("the sweep pins every setting that changes what a report says, whatever the shell holds, and --only refuses any product it does not list", () => {
  const shell = { SA_REPORT_READING_WIDER: "leave_out", SA_EFFORT: "max", SA_METER: "1", SA_REPORT_READING: "1", SA_RUN_REPORT: "0" };
  assert.deepEqual({ ...shell, ...reportSettings({ reading: null, wider: "send_back" }) }, { SA_REPORT_READING_WIDER: "send_back", SA_EFFORT: "high", SA_METER: "0", SA_REPORT_READING: "0", SA_RUN_REPORT: "1", SA_REPORT_READING_MODEL: "", SA_REPORT_READING_INPUT: "80000", SA_REPORT_EDIT: "0" });
  assert.equal(reportSettings({ reading: { model: "claude-opus-5-5" }, wider: "leave_out" }).SA_REPORT_READING_WIDER, "leave_out");
  assert.equal(reportSettings({ reading: { model: "claude-opus-5-5" }, wider: "leave_out" }).SA_REPORT_EDIT, "1", "the edit is on wherever the sweep reads");
  assert.doesNotThrow(() => onlyListed(["acme-quotes", "planted-cedar"], ["acme-quotes"]), "the planted products are always allowed");
  assert.throws(() => onlyListed(["acme-quotes", "globex-search"], ["acme-quotes"]), /globex-search is not in the --only list, so nothing was run/);
  assert.doesNotThrow(() => onlyListed(["globex-search"], null), "no list, no limit");
  assert.throws(() => onlyListed(["planted-something"], ["acme-quotes"]), /planted-something is not in the --only list/, "a planted product is known by its own id, not a prefix");
  assert.deepEqual(PLANTED_IDS, ["planted-alder", "planted-birch", "planted-cedar", "planted-dogwood", "planted-elm", "planted-fir"]);
  const dir = mkdtempSync(join(tmpdir(), "only-"));
  try {
    writeFileSync(join(dir, "ids.json"), JSON.stringify(["acme-quotes"]));
    assert.deepEqual(onlyFrom(join(dir, "ids.json")), ["acme-quotes"]);
    writeFileSync(join(dir, "bad.json"), JSON.stringify({ ids: ["acme-quotes"] }));
    assert.throws(() => onlyFrom(join(dir, "bad.json")), /is not a JSON list of product ids/);
    assert.equal(onlyFrom(undefined), null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
