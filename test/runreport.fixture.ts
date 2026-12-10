// A run's record and run part, for the renderer's tests: every kind of answer a request can get, a paid 402, a
// product-issued token that has to stay out of the report, and the run's own refusals.
import type { Offered } from "../src/exchanges.ts";
import type { Step } from "../src/lines.ts";
import { RUN_REPORT_FORMAT, type Finding, type PaymentLike, type RunPart, type Standing } from "../src/runreport.ts";

export const USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
export const PAYEE = "0x3c1A1E01e790Cd326495631B3b38Bd7068F08d6F";
export const OTHER = "0x52E29e0d2Aa49bfBfC548C0A9F2196F4aa51f3ea";
export const TX = `0x${"9b".repeat(32)}`;
export const NAMED = `0x${"7c".repeat(32)}`;
/** A session token the product issues in one answer and the agent then sends back. */
export const TOKEN = "sess_4f9a2c1d8e7b6a50";

let ids = 0;
/** One request the agent asked for and what came back, as the transcript records them. */
export function request(url: string, ok: boolean, output: Record<string, unknown>, input: Record<string, unknown> = {}): Step[] {
  const id = `toolu_${++ids}`;
  return [
    { type: "tool_call", id, name: "http_request", input: { url, purpose: "Read the docs", ...input } },
    { type: "tool_result", id, name: "http_request", ok, output },
  ];
}
export const offer = (o: Partial<Offered>): Offered => ({ amount: "0.001 USDC", units: "1000", asset: USDC, network: "eip155:8453", chain: "Base", payTo: PAYEE, scheme: "exact", maxTimeoutSeconds: 300, ...o });

const page = `<!doctype html><html><head><title>Overview | Acme *API*</title></head><body><h1>Overview</h1><p>Base URL https://api.acme.example</p></body></html>`;
const paidAnswer = JSON.stringify({ data: { result: "0x195c714" }, session: TOKEN });

export const record: Step[] = [
  { type: "brief", text: "Make a first successful paid call to this product." },
  ...request("https://docs.acme.example/", true, { request: 1, status: 200, contentType: "text/html", body: page, truncated: false }),
  ...request("https://docs.acme.example/openapi.json", true, { request: 2, status: 200, contentType: "application/json", body: `{"openapi":"3.1.0","paths":{${'"x":1,'.repeat(20_000)}`, truncated: true, length: { characters: 1_370_000, whole: true } }),
  ...request("https://elsewhere.example/catalog", false, { error: "host_not_declared", detail: "elsewhere.example is not declared by any active skill." }),
  ...request("https://docs.acme.example/private", false, { request: 3, error: "blocked_host", detail: "https://docs.acme.example/robots.txt asks general clients to stay off /private, so the request was not sent." }),
  ...request("https://api.acme.example/v1/sessions", true, { request: 4, status: 201, contentType: "application/json", body: JSON.stringify({ session: TOKEN, expires_in: 3600 }), truncated: false }, { method: "POST" }),
  ...request(`https://api.acme.example/v1/block?session_id=${TOKEN}`, true, {
    request: 5,
    status: 200,
    contentType: "application/json",
    body: paidAnswer,
    truncated: false,
    paid: { amount: "0.001 USDC", chain: "Base", to: PAYEE, mark: "commissioned", status: "sent", tx: NAMED, detail: "The seller reports it settled.", scheme: "exact", asset: USDC, units: "1000", reason: null },
    refused: null,
    asked: ["0.001 USDC on Base"],
    offers: [offer({}), offer({ scheme: "batch-settlement" }), offer({ maxTimeoutSeconds: 60 }), offer({ scheme: "upto", amount: "0.018 USDC", units: "18000" }), offer({ amount: null, units: "1000", asset: "0x3c499c542cEF5E3811e1192ce70d8cC03d5c3359", network: "eip155:137", chain: null })],
    challenge: { required: { x402Version: 2 }, status: 402, contentType: "application/json", body: "{}", truncated: false },
    sent: { headers: { "X-Session": TOKEN, Authorization: "Bearer {{secret:API_KEY}}", "X-Symbol": "ETH", "user-agent": "x" } },
  }, { maxPay: "0.01" }),
  ...request("https://api.acme.example/v1/quote", false, { request: 6, error: "waiting_for_funds", detail: "Your wallet holds 0 USDC.", asked: ["0.05 USDC on Base"], offers: [offer({ amount: "0.05 USDC", units: "50000", payTo: OTHER })], declined: { kind: "funds", amount: "0.05 USDC", chain: "Base", held: "0 USDC" }, answer: { status: 402, contentType: "application/json", body: "{}" }, sent: { headers: { "content-type": "application/json" } } }, { method: "POST", body: `{"symbol":"ETH","session":"${TOKEN}"}` }),
  ...request("https://api.acme.example/v1/slow", false, { request: 7, error: "timeout", detail: "api.acme.example went silent for 30 s." }),
  ...request("https://docs.acme.example/", true, { request: 8, status: 200, contentType: "text/html", body: page, truncated: false }),
  ...request("https://docs.acme.example/logo.png", true, { request: 9, status: 200, contentType: "image/png", body: null, note: "551 bytes of image/png, not shown.", truncated: false }),
  ...request("https://docs.acme.example/big.png", true, { request: 10, status: 200, contentType: "image/png", body: null, note: "At least 2000000 bytes of image/png, not shown.", truncated: true }),
  ...request("https://docs.acme.example/docs", true, { request: 11, status: 302, contentType: null, location: `https://docs.acme.example/docs/?token=${TOKEN}`, body: "", truncated: false }),
  ...request("https://api.acme.example/v1/plain", true, { request: 12, status: 400, contentType: null, body: '{"error":"missing_symbol"}', truncated: false }),
];

export const payments: PaymentLike[] = [{ amount: "1000", asset: USDC, chainId: 8453, to: PAYEE, tx: NAMED, status: "sent" }];
export const signed: Standing = { state: "signed", tx: null, named: NAMED, seller: null };

export const js: Finding = { title: "The API Reference pages show their schemas only after JavaScript runs", text: "The Block number page serves `openapi-skeleton` placeholders where the request and the response belong.", requests: [1], detour: true, guess: false, support: [] };
export const envelope: Finding = { title: "The answer leaves out the documented error field", text: 'The Overview says every answer is wrapped as `{ "data", "error", "meta" }`; the paid answer has only `data`.', requests: [1, 5], detour: false, guess: false, support: [] };

export const part = (over: Partial<RunPart> = {}): RunPart => ({
  format: RUN_REPORT_FORMAT,
  result: { reached: "yes", requests: [5] },
  stops: [],
  findings: [js, envelope],
  payments: [{ payment: 0, request: 5, amount: "0.001 USDC", chain: "Base", kind: "x402", standing: signed }],
  withheld: [],
  check: { sentBack: false, code: "passed", reading: { readings: 1, model: "m", outcome: "passed", why: null }, summary: "written" },
  ...over,
});

/** What reads as Markdown and HTML, which every surface shows as the text it is. */
export const MARKUP = "**bold** <b>tag</b> [link](https://x.example) `code`";
/** The finding a checked report left out, as its run part keeps it: whole, with why and the passage that showed it. */
export const leftOut: RunPart["withheld"][number] = {
  finding: { title: `Every call is free ${MARKUP}`, text: "The Overview says a call costs nothing.\nThe block endpoint asked for a payment.", requests: [1, 5], detour: false, guess: false, support: [] },
  why: "A reading found that request 5 says otherwise.",
  passage: { request: 5, text: '{"data":{"result":"0x195c714"}}' },
};

/**
 * A run part as the desk keeps a report it checked and sent back once: a finding left out, notes for the client and
 * text in a field the report does not take, each carrying markup. No payments, so a report needs none in its ledger.
 */
export const checkedPart = (over: Partial<RunPart> = {}): RunPart =>
  part({
    payments: [],
    withheld: [leftOut],
    dropped: [`In the finding "${envelope.title}", "${MARKUP}" was left out: it repeats the request list.`, "The desk wrote the summary from the record."],
    unrendered: `steps:\n# Heading\n${MARKUP}`,
    check: { sentBack: true, code: "found", reading: { readings: 2, model: "claude-reader", outcome: "found", why: null, coverage: "part" }, summary: "desk" },
    ...over,
  });

export const stoppedPart = (over: Partial<RunPart> = {}) => part({ result: { reached: "no", requests: [] }, findings: [envelope], stops: [{ request: 6, finding: null, why: "funds" }, { request: 12, finding: js, why: null }, { request: 3, finding: null, why: "robots" }, { request: 7, finding: null, why: "no_answer" }], ...over });

const json = (n: number, body: string, over: Record<string, unknown> = {}) => ({ request: n, status: 200, contentType: "application/json", body, truncated: false, ...over });
const paidAt = (n: number, over: Record<string, unknown> = {}) =>
  json(n, '{"rows":3}', { paid: { amount: "0.01 USDC", chain: "Base", to: PAYEE, mark: "commissioned", status: "sent", tx: null, detail: "", scheme: "exact", asset: USDC, units: "10000", reason: null, ...over }, refused: null, asked: ["0.01 USDC on Base"], offers: [offer({ amount: "0.01 USDC", units: "10000" })] });

/** A record with one request for each form a line of the request list takes, and the payments each state gives. */
export const formsRecord: Step[] = [
  ...request("https://docs.acme.example/plain.html", true, { request: 1, status: 200, contentType: "text/html", body: "<html><body><p>Hello.</p></body></html>", truncated: false }),
  ...request("https://docs.acme.example/guide", true, { request: 2, status: 200, contentType: "text/html", body: "<html><head><title>Guide</title></head>", truncated: true, length: { characters: 300_000, whole: false } }),
  ...request("https://api.acme.example/v1/ok", true, json(3, '{"ok":true}')),
  ...request("https://api.acme.example/v1/bad", true, { request: 4, status: 400, contentType: null, body: "bad", truncated: false }),
  ...request("https://api.acme.example/v1/ok", true, json(5, '{"ok":true}')),
  ...request("https://api.acme.example/v1/made", true, json(6, '{"ok":true}', { status: 201 })),
  ...request("https://api.acme.example/v1/dump", true, json(7, "x".repeat(100_000), { truncated: true, length: { characters: 150_000, whole: true } })),
  ...request("https://api.acme.example/v1/dump?all=1", true, json(8, "x".repeat(100_000), { truncated: true, length: { characters: 400_000, whole: true } })),
  ...request("https://docs.acme.example/logo.png", true, { request: 9, status: 200, contentType: "image/png", body: null, note: "551 bytes of image/png, not shown.", truncated: false }),
  ...request("https://docs.acme.example/big.png", true, { request: 10, status: 200, contentType: "image/png", body: null, note: "At least 2000000 bytes of image/png, not shown.", truncated: true }),
  ...request("https://docs.acme.example/old", true, { request: 11, status: 301, contentType: null, location: "https://docs.acme.example/new", body: "", truncated: false }),
  ...request("https://api.acme.example/v1/ping", true, { request: 12, status: 204, contentType: null, body: "", truncated: false }),
  ...request("https://api.merchant.example/v1/charges", true, json(13, '{"cvc":"737"}', { sent: { headers: { "x-cvc": "{{card:card_00000000000000aa:cvv}}" } } }), { method: "POST", headers: { "x-cvc": "{{card:card_00000000000000aa:cvv}}" } }),
  ...request("https://docs.acme.example/private", false, { request: 14, error: "blocked_host", detail: "https://docs.acme.example/robots.txt asks general clients to stay off /private, so the request was not sent." }),
  ...request("https://api.acme.example/v1/slow", false, { request: 15, error: "timeout", detail: "" }),
  ...request("https://down.acme.example/", false, { request: 16, error: "connect_failed", detail: "" }),
  ...request("https://gone.acme.example/", false, { request: 17, error: "dns_failed", detail: "" }),
  ...request("https://api.acme.example/v1/garbled", false, { request: 18, error: "bad_response", detail: "" }),
  ...request("https://api.acme.example/v1/lost", false, { request: 19, error: "payment_unknown", detail: "" }),
  ...request("https://api.acme.example/v1/quote", true, { request: 20, status: 402, contentType: "application/json", body: "{}", truncated: false, paid: null, refused: "", asked: ["a", "b", "c"], offers: [offer({ payTo: OTHER }), offer({ amount: "0.002 USDC", units: "2000", payTo: OTHER }), offer({ amount: null, units: "5", asset: OTHER, network: "eip155:137", chain: null, payTo: OTHER })] }),
  ...request("https://api.acme.example/v1/quote-old", true, { request: 21, status: 402, contentType: null, body: null, truncated: false, paid: null, refused: "", asked: ["0.05 USDC on Base"] }),
  ...request("https://api.acme.example/v1/settled", true, paidAt(22, { status: "settled", tx: TX })),
  ...request("https://api.acme.example/v1/used", true, paidAt(23, { status: "sent", tx: NAMED })),
  ...request("https://api.acme.example/v1/named", true, paidAt(24, { tx: NAMED, reason: "Facilitator settle failed (402)" })),
  ...request("https://api.acme.example/v1/signed", true, paidAt(25)),
  ...request("https://api.acme.example/v1/expired", true, paidAt(26)),
  ...request("https://api.acme.example/v1/unsent", true, paidAt(27)),
  ...request("https://api.acme.example/v1/unlisted", true, paidAt(28, { tx: NAMED })),
  ...request("https://api.acme.example/v1/seen", true, paidAt(29, { tx: NAMED })),
];

const standing = (state: Standing["state"], over: Partial<Standing> = {}): Standing => ({ state, tx: null, named: null, seller: null, ...over });
const ledgered = (status: string, tx: string | null = null): PaymentLike => ({ amount: "10000", asset: USDC, chainId: 8453, to: PAYEE, tx, status });

export const formsPayments: PaymentLike[] = [
  ledgered("settled", TX),
  ledgered("used", NAMED),
  ledgered("sent", NAMED),
  ledgered("sent"),
  ledgered("failed"),
  ledgered("failed"),
  { amount: "1000000", asset: USDC, chainId: 8453, to: OTHER, tx: TX, status: "settled" },
  { amount: "1000000", asset: USDC, chainId: 8453, to: OTHER, tx: null, status: "used" },
  { amount: "1000000", asset: USDC, chainId: 8453, to: OTHER, tx: null, status: "sent" },
  { amount: "1000000", asset: USDC, chainId: 8453, to: OTHER, tx: null, status: "failed" },
  { amount: "1000000", asset: USDC, chainId: 8453, to: OTHER, tx: null, status: "failed" },
  ledgered("sent", NAMED),
  { amount: "1000000", asset: USDC, chainId: 8453, to: OTHER, tx: null, status: "sent" },
  { amount: "2000000", asset: USDC, chainId: 8453, to: OTHER, tx: TX, status: "settled" },
  { amount: "2000000", asset: USDC, chainId: 8453, to: OTHER, tx: NAMED, status: "sent" },
  { amount: "2000000", asset: USDC, chainId: 8453, to: OTHER, tx: NAMED, status: "failed" },
];

export const formsPart = (over: Partial<RunPart> = {}): RunPart =>
  part({
    findings: [],
    result: { reached: "yes", requests: [22] },
    payments: [
      { payment: 0, request: 22, amount: "0.01 USDC", chain: "Base", kind: "x402", standing: standing("settled", { tx: TX }) },
      { payment: 1, request: 23, amount: "0.01 USDC", chain: "Base", kind: "x402", standing: standing("used", { named: NAMED }) },
      { payment: 2, request: 24, amount: "0.01 USDC", chain: "Base", kind: "x402", standing: standing("signed", { named: NAMED, seller: "Facilitator settle failed (402)" }) },
      { payment: 3, request: 25, amount: "0.01 USDC", chain: "Base", kind: "x402", standing: standing("signed") },
      { payment: 4, request: 26, amount: "0.01 USDC", chain: "Base", kind: "x402", standing: standing("expired") },
      { payment: 5, request: 27, amount: "0.01 USDC", chain: "Base", kind: "x402", standing: standing("unsent") },
      { payment: 6, request: null, amount: "1 USDC", chain: "Base", kind: "x402", standing: standing("settled", { tx: TX }) },
      { payment: 7, request: null, amount: "1 USDC", chain: "Base", kind: "x402", standing: standing("used") },
      { payment: 8, request: null, amount: "1 USDC", chain: "Base", kind: "x402", standing: standing("signed") },
      { payment: 9, request: null, amount: "1 USDC", chain: "Base", kind: "x402", standing: standing("expired") },
      { payment: 10, request: null, amount: "1 USDC", chain: "Base", kind: "x402", standing: standing("unsent") },
      { payment: 11, request: 29, amount: "0.01 USDC", chain: "Base", kind: "x402", standing: standing("seen", { named: NAMED }) },
      { payment: 12, request: null, amount: "1 USDC", chain: "Base", kind: "x402", standing: standing("seen") },
      { payment: 13, request: null, amount: "2 USDC", chain: "Base", kind: "transfer", standing: standing("settled", { tx: TX }) },
      { payment: 14, request: null, amount: "2 USDC", chain: "Base", kind: "transfer", standing: standing("signed", { tx: NAMED }) },
      { payment: 15, request: null, amount: "2 USDC", chain: "Base", kind: "transfer", standing: standing("expired", { tx: NAMED }) },
    ],
    ...over,
  });

const declined402 = (n: number, declined: Record<string, unknown> | null, over: Record<string, unknown> = {}) => ({ request: n, status: 402, contentType: "application/json", body: '{"error":"payment_required"}', truncated: false, paid: null, refused: "", asked: ["0.5 USDC on Base"], offers: [offer({ amount: "0.5 USDC", units: "500000" })], ...(declined ? { declined } : {}), ...over });

/** A record with a stop at each request, one for each reason the desk gives, with and without the amounts it names. */
export const stopsRecord: Step[] = [
  ...request("https://api.acme.example/1", false, { request: 1, error: "waiting_for_funds", detail: "", asked: ["0.5 USDC on Base"], offers: [offer({ amount: "0.5 USDC", units: "500000" })], declined: { kind: "funds", amount: "0.5 USDC", chain: "Base", held: "0 USDC" }, answer: { status: 402, contentType: "application/json", body: "{}" } }),
  ...request("https://api.acme.example/2", false, { request: 2, error: "waiting_for_funds", detail: "", asked: ["0.5 USDC on Base"], offers: [offer({ amount: "0.5 USDC", units: "500000" })], declined: { kind: "funds", amount: "0.5 USDC", chain: "Base", held: "0.2 USDC" }, answer: { status: 402, contentType: "application/json", body: "{}" } }),
  ...request("https://api.acme.example/3", false, { request: 3, error: "waiting_for_funds", detail: "", asked: ["5 of token 0xabc"], offers: [], declined: { kind: "funds", amount: null, chain: null, held: "0.2 USDC" }, answer: { status: 402, contentType: null, body: null } }),
  ...request("https://api.acme.example/4", true, declined402(4, { kind: "call_cap", amount: "0.5 USDC", chain: "Base" })),
  ...request("https://api.acme.example/5", true, declined402(5, { kind: "call_cap", amount: null, chain: "Base" })),
  ...request("https://api.acme.example/6", true, declined402(6, { kind: "task_cap", amount: "0.5 USDC", chain: "Base" })),
  ...request("https://api.acme.example/7", true, declined402(7, { kind: "task_cap", amount: null, chain: null })),
  ...request("https://api.acme.example/8", true, declined402(8, { kind: "day_cap", amount: "0.5 USDC", chain: "Base" })),
  ...request("https://api.acme.example/9", true, declined402(9, { kind: "day_cap", amount: null, chain: null })),
  ...request("https://api.acme.example/10", true, declined402(10, { kind: "network", amount: null, chain: null })),
  ...request("https://api.acme.example/11", true, declined402(11, { kind: "token", amount: null, chain: null })),
  ...request("https://api.acme.example/12", true, declined402(12, { kind: "scheme", amount: null, chain: null })),
  ...request("https://api.acme.example/13", true, declined402(13, { kind: "terms", amount: null, chain: null })),
  ...request("https://api.acme.example/14", true, declined402(14, { kind: "probe", amount: "0.5 USDC", chain: "Base" })),
  ...request("https://api.acme.example/15", true, declined402(15, { kind: "payee", amount: null, chain: null })),
  ...request("https://api.acme.example/16", true, declined402(16, { kind: "signer", amount: "0.5 USDC", chain: "Base" })),
  ...request("https://api.acme.example/17", true, json(17, '{"rows":[]}')),
  ...request("https://docs.acme.example/private", false, { request: 18, error: "blocked_host", detail: "https://docs.acme.example/robots.txt asks general clients to stay off /private, so the request was not sent." }),
  ...request("https://gone.acme.example/", false, { request: 19, error: "dns_failed", detail: "" }),
  ...request("https://api.acme.example/20", true, { request: 20, status: 400, contentType: "application/json", body: '{"error":"missing_symbol"}', truncated: false }),
  ...request("https://api.acme.example/21", true, paidAt(21, { tx: NAMED })),
  ...request("https://api.acme.example/22", true, { request: 22, status: 404, contentType: "application/json", body: '{"error":"not_found"}', truncated: false }),
];

const whys = ["funds", "funds", "funds", "call_cap", "call_cap", "task_cap", "task_cap", "day_cap", "day_cap", "network", "token", "scheme", "terms", "probe", "payee", "signer", "time", "robots", "no_answer"] as const;

export const stopsPart = (over: Partial<RunPart> = {}): RunPart =>
  part({
    result: { reached: "no", requests: [] },
    findings: [],
    payments: [{ payment: 0, request: 21, amount: "0.01 USDC", chain: "Base", kind: "x402", standing: standing("signed", { named: NAMED }) }],
    stops: [{ request: 99, finding: null, why: null }, { request: 22, finding: js, why: null }, ...whys.map((why, i) => ({ request: i + 1, finding: null, why })), { request: 20, finding: js, why: null }, { request: 21, finding: envelope, why: null }],
    ...over,
  });

export const stopsPayments: PaymentLike[] = [ledgered("sent", NAMED)];
