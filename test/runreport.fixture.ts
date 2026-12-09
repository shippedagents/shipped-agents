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
  payments: [{ payment: 0, request: 5, amount: "0.001 USDC", chain: "Base", standing: signed }],
  withheld: [],
  check: { sentBack: false, code: "passed", reading: { readings: 1, model: "m", outcome: "passed", why: null }, summary: "written" },
  ...over,
});
