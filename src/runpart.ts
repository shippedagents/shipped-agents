// A commissioned run's report when the agent delivers findings: the run part the desk builds from the record and the
// ledger, and the body and stuck list it renders from them. The desk writes the requests, the payments and where the
// run stopped; the agent's words are its summary and its findings. Pure, so the worker and the tests build it alike.
import { exchangesOf, type Exchange } from "./exchanges.ts";
import type { Sent, Status } from "./ledger.ts";
import type { Line, Step } from "./lines.ts";
import { fallbackSummary, maskerFor, renderRun, summaryWords, RUN_REPORT_FORMAT, type Finding, type PaymentLike, type ReportEdit, type RunPart, type Standing, type StopWhy } from "./runreport.ts";

type Lines = readonly (Step | Line)[];

/**
 * Whether a finding's own words mark it as a guess: its title opens with "Guess", or a sentence of its text says it is
 * a guess. Words in quotes or code are someone else's and mark nothing. The words are the mark: the `guess` field
 * follows them.
 */
export function markedAsGuess(f: Pick<Finding, "title" | "text">): boolean {
  const own = (text: string) => text.replace(/`[^`]*`/g, " ").replace(/"[^"\n]*"|“[^”\n]*”/g, " ");
  if (/^\W*guess\b/i.test(own(f.title))) return true;
  return own(f.text)
    .split(/(?<=[.!?])\s+/)
    .some((s) => /^\W*guess\b|\ba guess\b/i.test(s) && !/\bnot (?:just |only )?a guess\b/i.test(s));
}

/** A finding with its `guess` field set from its own words, as the desk takes and records it. */
export const withGuessMark = <F extends Finding>(f: F): F => (f.guess || !markedAsGuess(f) ? f : { ...f, guess: true });

/** What the agent gives when it delivers a run's report: everything else the desk writes from the record. */
export interface RunDelivery {
  result: { reached: "yes" | "partly" | "no"; requests: number[] };
  /** Where the run stopped, each with the finding that explains it, counting from 1, when the product stopped it. */
  stops: { request: number; finding?: number }[];
  findings: Finding[];
  /** What the desk dropped to take a report at the end of the run, said for the client. */
  dropped?: string[];
  /** Text the agent gave in a field the report does not take, kept for the client unrendered. */
  unrendered?: string;
  /** The editing pass on the report as the desk took it, when the desk ran one. */
  edit?: ReportEdit;
  /** Findings the desk left out, kept whole with why: to take a late report, or after the report came back once. */
  withheld?: RunPart["withheld"];
  /** The agent's summary could not be taken: the desk writes one from the record. */
  summaryFromRecord?: boolean;
}

/** A payment as the ledger has it at delivery, after the chain was read again. */
export interface LedgerPayment extends PaymentLike {
  status: Status;
  /** The tool call that made it, which ties it to its request. */
  call: string | null;
  sent: Sent | null;
  /** Why the ledger failed it, in the ledger's own words. */
  reason: string | null;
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
  // A failed payment's money never moved; only one whose authorization expired unused, or a transfer that did not go
  // through, is said: one never sent or never signed is not.
  if (p.status === "failed") return { kind, standing: { state: p.sent && (transfer || /expired/i.test(p.reason ?? "")) ? "expired" : "unsent", tx: transfer ? p.tx : null, named: null, seller } };
  const seen = p.sent !== null && "authorization" in p.sent && p.sent.used === "seen";
  return { kind, standing: { state: seen ? "seen" : "signed", tx: transfer ? p.tx : null, named, seller } };
}

/**
 * The desk's reason for a stop, from the record: the product's (robots.txt, no answer), the run's own, or its time, only
 * at the last request when the run was in fact cut by time (it delivered at or after the final call) and that request
 * was not an error. Otherwise none: the stop gives its request and answer alone. The rules ask for a finding at exactly
 * the stops this gives no reason for.
 */
/** Whether a stop's reason is the run's own (its wallet, a cap, the terms it pays in, its time), not the product's. */
export const runsOwn = (why: StopWhy | null) => why !== null && why !== "robots" && why !== "no_answer";

export function whyOf(x: Exchange | undefined, last: number | null, timeUp: boolean): StopWhy | null {
  if (!x) return null;
  if (x.error === "blocked_host") return "robots";
  if (x.declined) return x.declined.kind;
  if (x.error === "waiting_for_funds") return "funds";
  if (x.status === null) return "no_answer";
  return timeUp && x.request === last && x.status < 400 ? "time" : null;
}

function callsItPaid(summary: string): boolean {
  const own = summary.replace(/"[^"]*"|“[^”]*”/g, " ");
  const denied = /\b(?:would|could|might|may|will|if|unless|whether|never|not|neither|without|no)\b|n['’]t\b/i;
  return own.split(/[.!?;,](?!\d)|\b(?:and|but|yet)\b/i).some((clause) => {
    const charge = /\b(?:was|were)\s+(?:paid|charged)\b|\b(?:we|run|agent)\s+paid\b/i.exec(clause);
    if (charge && !denied.test(clause.slice(0, charge.index))) {
      const after = clause.slice(charge.index + charge[0].length);
      return !/^\s+(?:nothing\b|zero\b|\$?0(?:\.0+)?(?:\s|$))/i.test(after);
    }
    // A quoted price or a feature of a paid tier says nothing about which offer succeeded.
    const call = /\bpaid\s+(?!(?:offers?|plans?|options?)\b)(?:[\w-]+\s+){0,3}(?:call|request|query|response|answer)\b/i.exec(clause);
    if (!call) return false;
    const event = /\b(?:returned|answered|succeeded|completed|produced|yielded|delivered|went through|was made|was sent)\b/i.exec(clause.slice(call.index));
    return event !== null && !denied.test(clause.slice(0, call.index + event.index));
  });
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
export function runReportOf({ lines, delivery, payments, sentBack, unbacked, timeUp, amountOf, chainOf, reading = null }: { lines: Lines; delivery: { summary: string; run: RunDelivery }; payments: readonly LedgerPayment[]; sentBack: boolean; unbacked: boolean; timeUp: boolean; amountOf: (p: LedgerPayment) => string; chainOf: (chainId: number) => string; reading?: RunPart["check"]["reading"] | null }): RunReport {
  const exchanges = exchangesOf(lines);
  const byRequest = new Map(exchanges.flatMap((x) => (x.request === null ? [] : [[x.request, x] as const])));
  const last = exchanges.findLast((x) => x.request !== null)?.request ?? null;
  const run = { ...delivery.run, findings: delivery.run.findings.map(withGuessMark) };
  const written = summaryWords(lines)(delivery.summary);
  // Check the final wording even when the editor was unavailable. The desk's summary uses the last cited result.
  const result = run.result.reached === "yes" ? byRequest.get(run.result.requests.at(-1) ?? -1) : undefined;
  const free = result?.paid?.units === "0" && result.status !== null && result.status >= 200 && result.status < 300 &&
    !exchanges.some((x) => x.paid && x.paid.units !== "0") && payments.every((p) => p.amount === "0");
  const fromRecord = run.summaryFromRecord || (free && callsItPaid(written));
  const mask = maskerFor(lines);
  // A finding explains a stop only where the stop is the product's; one at a stop of the run's own stays a finding.
  const explaining = new Set(run.stops.flatMap((s) => (s.finding === undefined || runsOwn(whyOf(byRequest.get(s.request), last, timeUp)) ? [] : [s.finding - 1])));
  const part: RunPart = {
    format: RUN_REPORT_FORMAT,
    result: run.result,
    stops: run.stops.map((s) => {
      const finding = s.finding === undefined ? null : (run.findings[s.finding - 1] ?? null);
      // A stop the record explains with the run's own reason keeps that reason, never a finding in its place.
      const why = whyOf(byRequest.get(s.request), last, timeUp);
      return runsOwn(why) ? { request: s.request, finding: null, why } : { request: s.request, finding, why: finding ? null : why };
    }),
    findings: run.findings.filter((_, i) => !explaining.has(i)),
    payments: payments.map((p, i) => {
      const x = p.call ? exchanges.find((e) => e.call === p.call && e.request !== null && e.paid) : undefined;
      const { standing, kind } = standingOf(p, x);
      return { payment: i, request: x?.request ?? null, amount: x?.paid?.amount ?? amountOf(p), chain: x?.paid?.chain ?? chainOf(p.chainId), kind, standing };
    }),
    // Masked, as all the agent's words and the passages beside them; shown as text, never rendered.
    withheld: (run.withheld ?? []).map(({ finding, why, passage }) => ({
      finding: { ...finding, title: mask(finding.title), text: mask(finding.text), support: finding.support.map((s) => ({ ...s, text: mask(s.text) })) },
      why: mask(why),
      passage: passage && { ...passage, text: mask(passage.text) },
    })),
    ...(run.dropped?.length ? { dropped: run.dropped.map(mask) } : {}),
    ...(run.unrendered ? { unrendered: mask(run.unrendered) } : {}),
    // Masked as the agent's words are: what went into the edit and what came back.
    ...(run.edit ? { edit: { ...run.edit, before: { summary: mask(run.edit.before.summary), findings: run.edit.before.findings.map(mask) }, after: run.edit.after && { summary: mask(run.edit.after.summary), findings: run.edit.after.findings.map(mask) }, why: run.edit.why && mask(run.edit.why) } } : {}),
    check: { sentBack, code: unbacked ? "found" : "passed", reading: reading ?? { readings: 0, model: null, outcome: "not_run", why: "this desk does not read reports" }, summary: fromRecord ? "desk" : "written" },
  };
  const { body, stuck } = renderRun(lines, payments, part);
  return { summary: fromRecord ? fallbackSummary(lines, part) : written, body, stuck, run: part };
}
