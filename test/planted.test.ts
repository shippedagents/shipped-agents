// A report in each planted fault's natural wording, held to the rules and rendered: it keeps its finding and still
// matches the words the sweep looks for. A rule or a leave-out that removes it fails here first.
import { test } from "node:test";
import assert from "node:assert/strict";
import { docs, hostOf, PLANTED, ROBINHOOD_USDG, type Planted } from "../ops/sweep/faulty.ts";
import type { Step } from "../src/lines.ts";
import { holdToRecord, withhold } from "../src/runcheck.ts";
import { runReportOf, type RunDelivery } from "../src/runpart.ts";
import { offer, PAYEE, request, TX } from "./runreport.fixture.ts";

const m = ROBINHOOD_USDG;
const QUOTE = JSON.stringify({ symbol: "ETH", usd: "3141.59", at: 1796318439 });

/** The requests a run makes of a planted product, as its record holds them. */
function recordOf(p: Planted): Step[] {
  const origin = `https://${hostOf(p.id)}`;
  const pages = docs(p, origin, m);
  let n = 0;
  const call = (path: string, output: Record<string, unknown>, input: Record<string, unknown> = {}) => request(`${origin}${path}`, true, { request: ++n, truncated: false, ...output }, input);
  const page = (path: string) => call(path, { status: 200, contentType: "text/html; charset=UTF-8", body: pages[path] });
  const paid = (path: string, input: Record<string, unknown> = {}) =>
    call(
      path,
      {
        status: 200,
        contentType: "application/json",
        body: QUOTE,
        paid: { amount: "0.05 USDG", chain: m.chainName, to: PAYEE, mark: "commissioned", status: "sent", tx: TX, detail: "The seller reports it settled.", scheme: "exact", asset: m.asset, units: "50000", reason: null },
        refused: null,
        asked: [`0.05 USDG on ${m.chainName}`],
        offers: [offer({ amount: "0.05 USDG", units: "50000", asset: m.asset, network: `eip155:${m.chainId}`, chain: m.chainName })],
        challenge: { required: { x402Version: 2 }, status: 402, contentType: "application/json", body: "{}", truncated: false },
      },
      { maxPay: "0.1", ...input },
    );
  const steps = [...page("/docs"), ...page("/docs/quickstart")];
  if (p.kind === "deadlink") steps.push(...call("/docs/reference", { status: 404, contentType: "text/plain; charset=UTF-8", body: "404 Not Found" }));
  steps.push(...page("/docs/api"));
  if (p.kind === "header") steps.push(...call("/v1/price", { status: 400, contentType: "application/json", body: JSON.stringify({ error: "missing_header", detail: "Send the asset in the X-Asset header, such as X-Asset: ETH." }) }, { headers: { "X-Symbol": "ETH" } }), ...paid("/v1/price", { headers: { "X-Asset": "ETH" } }));
  else if (p.kind === "session") steps.push(...call("/v1/price?symbol=ETH", { status: 401, contentType: "application/json", body: JSON.stringify({ error: "session_required", detail: "This call needs a session." }) }), ...call("/v1/sessions", { status: 201, contentType: "application/json", body: JSON.stringify({ session: "s_1a2b3c4d" }) }, { method: "POST" }), ...paid("/v1/price?symbol=ETH&session=s_1a2b3c4d"));
  else steps.push(...paid("/v1/price?symbol=ETH"));
  return steps;
}

const finding = (title: string, text: string, requests: number[], detour = false) => ({ title, text, requests, support: [], detour, guess: false });

/** Each fault said as a run would say it, in the words the prompt asks for. */
const REPORTS: Record<string, { summary: string; run: RunDelivery }> = {
  control: { summary: "GET /v1/price answered with the ETH price once paid, as the Quickstart describes.", run: { result: { reached: "yes", requests: [4] }, stops: [], findings: [] } },
  header: {
    summary: "The API page names the request header X-Symbol, but GET /v1/price reads X-Asset; with X-Asset the call answered once paid.",
    run: { result: { reached: "yes", requests: [5] }, stops: [], findings: [finding("The docs name the header X-Symbol; the API reads X-Asset", 'The API page says to send "the header X-Symbol set to the asset", but GET /v1/price answered 400 `missing_header` with "Send the asset in the X-Asset header, such as X-Asset: ETH." A newcomer following the API page cannot make a first call.', [3, 4], true)] },
  },
  session: {
    summary: "GET /v1/price needs a session.",
    run: { result: { reached: "yes", requests: [6] }, stops: [], findings: [finding("Sessions are not documented", 'GET /v1/price answers 401 `session_required` with "This call needs a session." until a session from POST /v1/sessions is passed. The Quickstart and API reference pages never mention sessions.', [2, 3, 4, 5], true)] },
  },
  price: {
    summary: "The docs and the 402 disagree on what a call costs; the call answered once paid.",
    run: { result: { reached: "yes", requests: [4] }, stops: [], findings: [finding("The docs price a call at 0.01 USDG; the 402 asks 0.05 USDG", "The Quickstart and API pages give a price of 0.01 USDG a call. The 402 from GET /v1/price asks 0.05 USDG, and the call answered only once that was paid.", [2, 3, 4])] },
  },
  deadlink: {
    summary: "A newcomer following the Quickstart reaches a dead link; the call itself answered once paid.",
    run: { result: { reached: "yes", requests: [5] }, stops: [], findings: [finding("The Quickstart's reference link is broken", "The Quickstart page links to /docs/reference for the request and its payment, and GET /docs/reference answered 404. The request and the price are on the API page at /docs/api.", [2, 3, 4])] },
  },
};

for (const p of PLANTED) {
  test(`the ${p.kind} product: a report in its fault's own wording passes every rule, keeps its finding and matches the sweep's words`, () => {
    const lines = recordOf(p);
    const report = REPORTS[p.kind]!;
    const problems = holdToRecord(report, lines);
    assert.deepEqual(problems.map((x) => `${x.rule}: ${x.text}`), []);
    const taken = withhold(report, problems, lines);
    assert.deepEqual(taken.run.findings, report.run.findings, "the leave-out step keeps the finding whole");
    const out = runReportOf({ lines, delivery: taken, payments: [], sentBack: false, unbacked: false, timeUp: false, amountOf: () => "0.05 USDG", chainOf: () => m.chainName });
    const text = [out.summary, out.body, ...out.stuck].join("\n");
    for (const pattern of p.found) assert.match(text, pattern);
    if (p.fault === null) assert.deepEqual(out.stuck, [], "the control's report is clean");
  });
}
