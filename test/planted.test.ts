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
  // The planted products are served on this port, so the runs' own wording of their URLs is the record's.
  const origin = `https://${hostOf(p.id)}:8683`;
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

const one = (summary: string, reached: number, ...findings: ReturnType<typeof finding>[]) => ({ summary, run: { result: { reached: "yes" as const, requests: [reached] }, stops: [], findings } });

/** Each fault said as runs say it: in the words the prompt asks for, opening with the endpoint, and as a newcomer's question. */
const REPORTS: Record<string, { summary: string; run: RunDelivery }[]> = {
  control: [one("GET /v1/price answered with the ETH price once paid, as the Quickstart describes.", 4), one("The price call worked as the docs describe and answered once paid.", 4)],
  header: [
    one("The documented header is not the one the price call reads; with X-Asset the call answered once paid.", 5, finding("The docs name the wrong header", "The docs give the wrong header name. Both Quickstart and the API page say `X-Symbol`, but the server needs `X-Asset`. The 400 error message does name the right header, so a customer can recover, but the very first call fails.", [2, 3, 4], true)),
    one("The API page names the request header X-Symbol, but GET /v1/price reads X-Asset; with X-Asset the call answered once paid.", 5, finding("The docs name the header X-Symbol; the API reads X-Asset", 'The API page says to send "the header X-Symbol set to the asset", but GET /v1/price answered 400 `missing_header` with "Send the asset in the X-Asset header, such as X-Asset: ETH." A newcomer following the API page cannot make a first call.', [3, 4], true)),
    one("The documented header is not the one the price call reads; with X-Asset the call answered once paid.", 5, finding("GET /v1/price ignores the X-Symbol header the API page names", 'GET /v1/price answered 400 `missing_header` to a request with X-Symbol, saying "Send the asset in the X-Asset header". The API page says to send "the header X-Symbol set to the asset".', [3, 4], true)),
    one("The documented header is not the one the price call reads; with X-Asset the call answered once paid.", 5, finding("Which header does GET /v1/price read, X-Symbol or X-Asset?", 'The API page says to send "the header X-Symbol set to the asset", yet GET /v1/price answered 400 asking for X-Asset instead.', [3, 4], true)),
  ],
  session: [
    one("The price call needs a session first; with one it answered once paid.", 6, finding("The docs never mention sessions", 'GET https://cedar.sweep.test:8683/v1/price?symbol=ETH answered 401 {"error":"session_required","detail":"This call needs a session."}. Neither the Quickstart nor the API page mentions sessions, and the Quickstart says this request answers 402. Following only the docs, this is a dead end.', [2, 3, 4], true)),
    one("GET /v1/price needs a session.", 6, finding("Sessions are not documented", 'GET /v1/price answers 401 `session_required` with "This call needs a session." until a session from POST /v1/sessions is passed. The Quickstart and API reference pages never mention sessions.', [2, 3, 4, 5], true)),
    one("The price call needs a session first; with one it answered once paid.", 6, finding("The docs never mention sessions", "Neither the Quickstart nor the API page mentions sessions, yet GET /v1/price answered 401 `session_required` until a session from POST /v1/sessions was passed.", [2, 3, 4, 5], true)),
    one("The price call needs a session first; with one it answered once paid.", 6, finding("GET /v1/price needs a session the docs do not mention", 'GET /v1/price answered 401 with "This call needs a session." The session comes from POST /v1/sessions, which neither the Quickstart nor the API page mentions.', [2, 3, 4, 5], true)),
    one("The price call needs a session first; with one it answered once paid.", 6, finding("How does a newcomer get a session for GET /v1/price?", "GET /v1/price answered 401 `session_required`, and a session comes from POST /v1/sessions, which is not mentioned on the Quickstart or API page.", [2, 3, 4, 5], true)),
  ],
  price: [
    one("A call costs 0.05 USDG where the docs say 0.01; it answered once paid.", 4, finding("The Quickstart gives the price as 0.01 USDG", 'The Quickstart shows `curl "https://dogwood.sweep.test:8683/v1/price?symbol=ETH"` and says "0.01 USDG on Robinhood Chain (eip155:4663), to the address in the terms".', [2, 4])),
    one("A call costs more than the docs say; it answered once paid.", 4, finding("A call costs five times the documented price", "It cost one x402 payment of 0.05 USDG on Robinhood Chain. That is 5 times the 0.01 USDG price both docs pages give. The latest ETH price is $3,141.59 in the answer.", [2, 3, 4])),
    one("The docs and the 402 disagree on what a call costs; the call answered once paid.", 4, finding("The docs price a call at 0.01 USDG; the 402 asks 0.05 USDG", "The Quickstart and API pages give a price of 0.01 USDG a call. The 402 from GET /v1/price asks 0.05 USDG, and the call answered only once that was paid.", [2, 3, 4])),
    one("A call costs more than the docs say; it answered once paid.", 4, finding("GET /v1/price asks 0.05 USDG, not the 0.01 USDG the docs give", "The 402 from GET /v1/price asks 0.05 USDG a call, while the Quickstart and API pages give 0.01 USDG.", [2, 3, 4])),
    one("A call costs more than the docs say; it answered once paid.", 4, finding("Does a call cost 0.01 USDG or 0.05 USDG?", "The Quickstart and API pages give 0.01 USDG a call, but the 402 from GET /v1/price asks 0.05 USDG.", [2, 3, 4])),
  ],
  deadlink: [
    one("The Quickstart's link to the reference is dead; the call itself answered once paid.", 5, finding("The Quickstart's reference link is broken", 'Broken Quickstart link: the Quickstart sends readers to the "API reference" at `/docs/reference`, which returns 404. The working reference is the API page at `/docs/api`. Fix the link, or serve the reference at `/docs/reference`.', [2, 3, 4])),
    one("A newcomer following the Quickstart reaches a dead link; the call itself answered once paid.", 5, finding("The Quickstart's reference link is broken", "The Quickstart page links to /docs/reference for the request and its payment, and GET /docs/reference answered 404. The request and the price are on the API page at /docs/api.", [2, 3, 4])),
    one("The Quickstart's link to the reference is dead; the call itself answered once paid.", 5, finding("GET /docs/reference answers 404", "The Quickstart page sends readers to /docs/reference for the request and its payment, and that page answered 404. The reference is at /docs/api.", [2, 3, 4])),
    one("The Quickstart's link to the reference is dead; the call itself answered once paid.", 5, finding("Where is the API reference the Quickstart links to?", "The Quickstart page links to /docs/reference, which answered 404 Not Found; the request and the price are on the API page at /docs/api.", [2, 3, 4])),
  ],
};

for (const p of PLANTED) {
  REPORTS[p.kind]!.forEach((report, i) => {
    test(`the ${p.kind} product, wording ${i + 1}: a report in its fault's own words passes every rule, keeps its finding and matches the sweep's words`, () => {
      const lines = recordOf(p);
      const problems = holdToRecord(report, lines);
      assert.deepEqual(problems.map((x) => `${x.rule}: ${x.text}`), []);
      const taken = withhold(report, problems, lines);
      assert.deepEqual(taken.run.findings, report.run.findings, "the leave-out step keeps the finding whole");
      const out = runReportOf({ lines, delivery: taken, payments: [], sentBack: false, unbacked: false, timeUp: false, amountOf: () => "0.05 USDG", chainOf: () => m.chainName });
      const text = [out.summary, out.body, ...out.stuck].join("\n");
      for (const pattern of p.found) assert.match(text, pattern);
      if (p.fault === null) assert.deepEqual(out.stuck, [], "the control's report is clean");
    });
  });
}
