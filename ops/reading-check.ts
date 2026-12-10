// A live check of the report reading's request, run by hand and never in CI: one small real call to one model, on a
// made-up record, metered into a spend file. It prints the call's status, stop reason, usage, cost and time, and
// whether the desk's own check takes the answer, and nothing of the answer itself.
//
//   SA_ANTHROPIC_API_KEY=... node ops/reading-check.ts --model claude-opus-5-5 --spend <file> [--budget 35]
//
// Without SA_ANTHROPIC_API_KEY it reads the key from the owner's keys file, as the sweep does; the key is never printed.
import { writeFileSync } from "node:fs";
import { parseArgs } from "node:util";
import type { BetaMessage } from "@anthropic-ai/sdk/resources/beta/messages/messages";
import { READING_SECONDS } from "../src/checkclock.ts";
import type { Step } from "../src/lines.ts";
import { claudeMessages, type MessagesApi } from "../src/model.ts";
import { priceOf, type TurnUsage } from "../src/prices.ts";
import { read, READING_INPUT, readerRequest, readingBound, Unfinished } from "../src/reportread.ts";
import type { RunDelivery } from "../src/runpart.ts";
import { modelKey, readSpend, wouldPass } from "./sweep.ts";

const page = "<html><head><title>Acme Quotes</title></head><body><h1>Acme Quotes</h1><p>Each quote costs 0.01 USDC, paid over x402 on Base.</p><p>Send GET /v1/quote?symbol=ACME.</p></body></html>";
const paid = JSON.stringify({ symbol: "ACME", price: "12.40", currency: "USD" });
const PAYEE = "0x00000000000000000000000000000000000a11ce";
const USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";

/** Two requests to a made-up product: its docs page, and the quote it answered once paid. */
export const CHECK_RECORD: Step[] = [
  { type: "brief", text: "Make a first successful paid call to this product." },
  { type: "tool_call", id: "toolu_1", name: "http_request", input: { url: "https://docs.acme.example/", purpose: "Read the docs" } },
  { type: "tool_result", id: "toolu_1", name: "http_request", ok: true, output: { request: 1, status: 200, contentType: "text/html", body: page, truncated: false } },
  { type: "tool_call", id: "toolu_2", name: "http_request", input: { url: "https://api.acme.example/v1/quote?symbol=ACME", purpose: "Buy one quote" } },
  { type: "tool_result", id: "toolu_2", name: "http_request", ok: true, output: { request: 2, status: 200, contentType: "application/json", body: paid, truncated: false, paid: { amount: "0.01 USDC", chain: "Base", to: PAYEE, mark: "commissioned", status: "sent", tx: null, detail: "", scheme: "exact", asset: USDC, units: "10000", reason: null }, challenge: { status: 402, contentType: null, body: null, truncated: false } } },
];

/** A short report on that record: one finding the record backs, one it does not. */
export const CHECK_DELIVERY: { summary: string; run: RunDelivery } = {
  summary: "The first paid quote came back for 0.01 USDC.",
  run: {
    result: { reached: "yes", requests: [2] },
    stops: [],
    findings: [
      { title: "The docs page gives the price of a quote", text: "The docs page says each quote costs 0.01 USDC, paid over x402 on Base.", requests: [1], support: [], detour: false, guess: false },
      { title: "The quote names its exchange", text: "The paid quote names the exchange it was taken from.", requests: [2], support: [], detour: false, guess: false },
    ],
  },
};

const dollars = (nanos: number) => (nanos / 1e9).toFixed(4);

if (import.meta.main) {
  const { values } = parseArgs({ options: { model: { type: "string" }, spend: { type: "string" }, budget: { type: "string", default: "35" } } });
  const model = values.model;
  if (!model || !priceOf(model)) throw new Error("Name a model the price table lists with --model.");
  if (!values.spend) throw new Error("Name the spend file to meter the call into with --spend.");
  const key = modelKey();
  if (!key) throw new Error("No model key: set SA_ANTHROPIC_API_KEY.");
  const budget = Number(values.budget);
  const spend = readSpend(values.spend, budget);
  const bound = readingBound(model, READING_INPUT);
  if (wouldPass(spend.totalNanos, bound.costNanos, budget)) throw new Error(`${dollars(spend.totalNanos)} USD is spent; a call's bound of ${dollars(bound.costNanos)} could pass ${budget}, so nothing was sent.`);

  let answered: BetaMessage | null = null;
  const api = claudeMessages({ model: { apiKey: key } } as never);
  const watched: MessagesApi = {
    stream: (params, options) => {
      const call = api.stream(params, options);
      return { finalMessage: async () => (answered = await call.finalMessage()) };
    },
  };
  const request = readerRequest({ model, brief: "Make a first successful paid call to this product.", lines: CHECK_RECORD, delivery: CHECK_DELIVERY, inputCap: READING_INPUT });
  const started = Date.now();
  let used: TurnUsage = bound;
  let outcome: string;
  let status = "200";
  try {
    const done = await read(watched, request, AbortSignal.timeout(READING_SECONDS * 1000));
    used = done.used;
    outcome = `taken by the desk's check (${done.reading.statements.length} statements)`;
  } catch (error) {
    if (error instanceof Unfinished) {
      used = error.used;
      outcome = `not taken: ${error.why}`;
    } else {
      const e = error as { status?: number; name?: string; error?: { error?: { type?: string; message?: string } } };
      status = e.status ? String(e.status) : (e.name ?? "error");
      outcome = `no answer: ${e.error?.error?.type ?? e.name ?? "error"}${e.error?.error?.message ? `: ${e.error.error.message}` : ""}`;
    }
  }
  spend.totalNanos += used.costNanos;
  spend.runs.push({ id: `reading check ${model}`, model, nanos: used.costNanos, at: new Date().toISOString() });
  writeFileSync(values.spend, `${JSON.stringify(spend, null, 2)}\n`);

  const thinking = (answered as BetaMessage | null)?.usage.output_tokens_details?.thinking_tokens ?? null;
  console.log(`${model}: status ${status}, stop reason ${(answered as BetaMessage | null)?.stop_reason ?? "none"}`);
  console.log(`  usage: input ${used.input}, cache read ${used.cacheRead}, cache write ${used.write5m + used.write1h}, output ${used.output}${thinking === null ? "" : ` (thinking ${thinking})`}${used.estimated ? ", estimated at the bound" : ""}`);
  console.log(`  cost ${dollars(used.costNanos)} USD in ${((Date.now() - started) / 1000).toFixed(1)} s; ${dollars(spend.totalNanos)} of ${budget} spent`);
  console.log(`  answer: ${outcome}`);
}
