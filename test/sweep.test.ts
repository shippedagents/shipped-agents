import { after, before, test } from "node:test";
import { createServer } from "node:https";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { decodePaymentRequiredHeader } from "@x402/core/http";
import { privateKeyToAccount, generatePrivateKey } from "viem/accounts";
import { amountOf, briefOf, certificates, halves, keptAs, reportMarkdown, robotsAllow, sweepNet, USER_AGENT, worstCaseNanos } from "../ops/sweep.ts";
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
  assert.match(brief, /do not refer back to this brief\.$/, "the team reads the report, not the sweep's instructions");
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
