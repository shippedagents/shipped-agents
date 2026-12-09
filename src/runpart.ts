// A commissioned run's report when the agent delivers findings: the run part the desk builds from the record and the
// ledger, and the body and stuck list it renders from them. The desk writes the requests, the payments and where the
// run stopped; the agent's words are its summary and its findings. Pure, so the worker and the tests build it alike.
import { exchangesOf, type Exchange } from "./exchanges.ts";
import type { Sent, Status } from "./ledger.ts";
import type { Line, Step } from "./lines.ts";
import { agentWords, renderRun, RUN_REPORT_FORMAT, type Finding, type PaymentLike, type RunPart, type Standing, type StopWhy } from "./runreport.ts";

type Lines = readonly (Step | Line)[];

/** What the agent gives when it delivers a run's report: everything else the desk writes from the record. */
export interface RunDelivery {
  result: { reached: "yes" | "partly" | "no"; requests: number[] };
  /** Where the run stopped, each with the finding that explains it, counting from 1, when the product stopped it. */
  stops: { request: number; finding?: number }[];
  findings: Finding[];
}

/** A payment as the ledger has it at delivery, after the chain was read again. */
export interface LedgerPayment extends PaymentLike {
  status: Status;
  /** The tool call that made it, which ties it to its request. */
  call: string | null;
  sent: Sent | null;
}

/** The request numbers the record holds, for holding a delivery to them. */
export const recorded = (lines: Lines) => new Set(exchangesOf(lines).flatMap((x) => (x.request === null ? [] : [x.request])));

/** What in a delivery points outside the record: a request it does not hold, or a finding it does not have. */
export function outsideRecord(run: RunDelivery, requests: ReadonlySet<number>): string[] {
  const cited = [...run.result.requests, ...run.stops.map((s) => s.request), ...run.findings.flatMap((f) => [...f.requests, ...f.support.map((s) => s.request)])];
  const missing = [...new Set(cited.filter((n) => !requests.has(n)))].sort((a, b) => a - b);
  const problems = missing.map((n) => `Request ${n} is not in the record: cite only the numbers your requests' results carry.`);
  for (const s of run.stops) if (s.finding !== undefined && !run.findings[s.finding - 1]) problems.push(`The stop at request ${s.request} names finding ${s.finding}, and there are ${run.findings.length}.`);
  return problems;
}

/** How a payment stood at delivery, read from the ledger the chain was just read into, and whether it was a plain transfer. */
function standingOf(p: LedgerPayment, x: Exchange | undefined): { standing: Standing; kind: "x402" | "transfer" } {
  const transfer = p.sent !== null && !("authorization" in p.sent);
  const seller = x?.paid?.reason ?? null;
  // The transaction the seller named, as the request's result recorded it: the seller's word, never the chain's.
  const named = transfer ? null : (x?.paid?.tx ?? null);
  const kind = transfer ? "transfer" : "x402";
  if (p.status === "settled") return { kind, standing: { state: "settled", tx: p.tx, named: null, seller } };
  if (p.status === "used") return { kind, standing: { state: "used", tx: null, named, seller } };
  if (p.status === "failed") return { kind, standing: { state: p.sent ? "expired" : "unsent", tx: transfer ? p.tx : null, named: null, seller } };
  const seen = p.sent !== null && "authorization" in p.sent && p.sent.used === "seen";
  return { kind, standing: { state: seen ? "seen" : "signed", tx: transfer ? p.tx : null, named, seller } };
}

/** The desk's reason for a stop, from the record: the product's (robots.txt, no answer) or the run's own. */
function whyOf(x: Exchange | undefined, toldToWrapUp: boolean): StopWhy | null {
  if (!x) return null;
  if (x.error === "blocked_host") return "robots";
  if (x.declined) return x.declined.kind;
  if (x.error === "waiting_for_funds") return "funds";
  if (x.status === null) return "no_answer";
  return toldToWrapUp ? "time" : null;
}

export interface RunReport {
  summary: string;
  body: string;
  stuck: string[];
  run: RunPart;
}

/**
 * The run's report as the deliverable carries it: the agent's summary masked and taken as text, the run part, and the
 * body and stuck list rendered from the record. `payments` are the deliverable's, in its order; `amountOf` and
 * `chainOf` write a payment no request made.
 */
export function runReportOf({ lines, delivery, payments, sentBack, unbacked, toldToWrapUp, amountOf, chainOf }: { lines: Lines; delivery: { summary: string; run: RunDelivery }; payments: readonly LedgerPayment[]; sentBack: boolean; unbacked: boolean; toldToWrapUp: boolean; amountOf: (p: LedgerPayment) => string; chainOf: (chainId: number) => string }): RunReport {
  const exchanges = exchangesOf(lines);
  const byRequest = new Map(exchanges.flatMap((x) => (x.request === null ? [] : [[x.request, x] as const])));
  const { run } = delivery;
  const explaining = new Set(run.stops.flatMap((s) => (s.finding === undefined ? [] : [s.finding - 1])));
  const part: RunPart = {
    format: RUN_REPORT_FORMAT,
    result: run.result,
    stops: run.stops.map((s) => {
      const finding = s.finding === undefined ? null : (run.findings[s.finding - 1] ?? null);
      return { request: s.request, finding, why: finding ? null : whyOf(byRequest.get(s.request), toldToWrapUp) };
    }),
    findings: run.findings.filter((_, i) => !explaining.has(i)),
    payments: payments.map((p, i) => {
      const x = p.call ? exchanges.find((e) => e.call === p.call && e.request !== null && e.paid) : undefined;
      const { standing, kind } = standingOf(p, x);
      return { payment: i, request: x?.request ?? null, amount: x?.paid?.amount ?? amountOf(p), chain: x?.paid?.chain ?? chainOf(p.chainId), kind, standing };
    }),
    withheld: [],
    check: { sentBack, code: unbacked ? "found" : "passed", reading: { readings: 0, model: null, outcome: "not_run", why: "this desk does not read reports yet" }, summary: "written" },
  };
  const { body, stuck } = renderRun(lines, payments, part);
  return { summary: agentWords(lines)(delivery.summary), body, stuck, run: part };
}
