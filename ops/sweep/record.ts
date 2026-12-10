// What one product's run came to, read from the desk's own report of it: the record the sweep keeps per product.
import type { RunPart } from "../../src/runreport.ts";
import type { Planted } from "./faulty.ts";

/** One line of a run's transcript, as the report carries it. */
interface Line {
  type: string;
  id?: string;
  name?: string;
  input?: { url?: string; method?: string; headers?: Record<string, string>; body?: string };
  ok?: boolean;
  output?: { status?: number; paid?: unknown; refused?: string | null; error?: string; detail?: string; asked?: string[]; unbacked?: string[] };
}

export interface Report {
  deliverable: { heading: string; summary: string; body: string; stuck: string[]; payments: { status: string; amount: string; asset?: string; to: string; chainId: number; purpose?: string; tx?: string | null }[]; run?: RunPart };
  transcript: Line[];
}

export type Outcome = "paid_call" | "reached_402" | "stopped_before_402" | "no_report";

export interface SweepRecord {
  id: string;
  name: string;
  model: string;
  outcome: Outcome;
  /** The tool calls the agent made, in order. */
  steps: number;
  /** Each request as the agent sent it and what came back; a payment that waited for funds came back a 402. */
  requests: { method: string; url: string; headers?: Record<string, string>; body?: string; status: number | null; error: string | null; asked?: string }[];
  /** What the 402 asked, as the runtime described the offers it could not pay, when the agent reached one. */
  terms: string | null;
  payments: { status: string; amount: string; to: string; chainId: number }[];
  stoppedAt: string | null;
  summary: string | null;
  costUsd: number;
  seconds: number;
  taskState: string;
  taskError: string | null;
  /** Whether the report passed the desk's check against its record: at once, on its second try, or not at all. */
  reportCheck: "passed" | "passed_second" | "failed" | null;
  /** What the record did not back in the report the desk took on its second try. */
  unbacked: string[];
  /**
   * A findings report's checks: each finding left out whole with its rule's or reading's reason, every other change
   * the desk made (a sentence left out, a summary from the record), and how the reading ran.
   */
  leftOut?: { findings: { title: string; why: string }[]; notes: string[] };
  reading?: { outcome: string; coverage: "full" | "part" | "none" | null; model: string | null; why: string | null };
  /** What the report's readings cost, metered apart from the run's own use (and counted in `costUsd`). */
  readingCostUsd?: number;
  /** The sweep's own settings that change what a report says: the reading's model (null when off) and its wider rule. */
  settings?: { reading: string | null; wider: string };
  /**
   * For a planted product: the fault, and whether the report names it. For the control, `clean`: its report states
   * nothing the record does not back and its stuck list is empty. A reader confirms the first; the code reads both.
   */
  planted?: { fault: string | null; found: boolean | null; clean?: boolean };
  /** The run's model use from the desk's own meter: turns, every token read (cache reads and writes included), the cache reads among them, and output. */
  usage?: RunUsage;
}

export interface RunUsage {
  turns: number;
  input: number;
  cacheRead: number;
  output: number;
}

const paymentWaiting = (line: Line) => line.output?.error === "waiting_for_funds";

/** What a 402 asked, as the runtime listed it: in the result when the call came back, in the detail when it waited. */
const askedOf = (line: Line) => (line.output?.asked?.length ? line.output.asked.join("; ") : (/The 402 asked: (.*?)\.?$/s.exec(line.output?.detail ?? "")?.[1] ?? undefined));

/** The record of one run. `report` is null when the run delivered nothing. */
export function recordOf({ id, name, model, report, taskState, taskError, costUsd, readingCostUsd, settings, seconds, planted, usage }: { id: string; name: string; model: string; report: Report | null; taskState: string; taskError: string | null; costUsd: number; readingCostUsd?: number; settings?: { reading: string | null; wider: string }; seconds: number; planted?: Planted; usage?: RunUsage }): SweepRecord {
  const lines = report?.transcript ?? [];
  const calls = new Map(lines.filter((l) => l.type === "tool_call" && l.id).map((l) => [l.id!, l]));
  const requests = lines
    .filter((l) => l.type === "tool_result" && l.name === "http_request")
    .map((l) => {
      const call = calls.get(l.id ?? "");
      const status = l.ok ? (l.output?.status ?? null) : paymentWaiting(l) ? 402 : null;
      const asked = status === 402 ? askedOf(l) : undefined;
      return { method: call?.input?.method ?? "GET", url: call?.input?.url ?? "", ...(call?.input?.headers ? { headers: call.input.headers } : {}), ...(call?.input?.body !== undefined ? { body: call.input.body } : {}), status, error: l.ok ? null : (l.output?.error ?? "error"), ...(asked ? { asked } : {}) };
    });
  const results = lines.filter((l) => l.type === "tool_result" && l.name === "http_request");
  const paid = results.some((l) => l.ok && l.output?.paid && (l.output.status ?? 0) >= 200 && (l.output.status ?? 0) < 300);
  const at402 = results.find((l) => (l.ok && l.output?.status === 402) || paymentWaiting(l));
  const terms = at402 ? (at402.output?.refused ?? at402.output?.detail ?? "402") : null;
  const outcome: Outcome = !report ? "no_report" : paid ? "paid_call" : at402 ? "reached_402" : "stopped_before_402";
  // A planted fault is found only in what the agent wrote and the desk kept: in a findings report, its summary and the
  // findings it shows (a stop's included), never the desk's request list, and never a finding the desk left out.
  const run = report?.deliverable.run;
  const text = !report ? "" : run ? [report.deliverable.summary, ...run.findings, ...run.stops.flatMap((s) => (s.finding ? [s.finding] : []))].map((f) => (typeof f === "string" ? f : `${f.title}\n${f.text}`)).join("\n") : [report.deliverable.summary, report.deliverable.body, ...report.deliverable.stuck].join("\n");
  const check = checkOf(lines);
  return {
    id,
    name,
    model,
    outcome,
    steps: lines.filter((l) => l.type === "tool_call").length,
    requests,
    terms,
    payments: report?.deliverable.payments ?? [],
    stoppedAt: report?.deliverable.stuck[0] ?? taskError,
    summary: report?.deliverable.summary ?? null,
    costUsd,
    seconds,
    taskState,
    taskError,
    ...check,
    ...(usage ? { usage } : {}),
    ...(run ? { leftOut: { findings: run.withheld.map((w) => ({ title: w.finding.title, why: w.why })), notes: run.dropped ?? [] }, reading: { outcome: run.check.reading.outcome, coverage: run.check.reading.coverage ?? null, model: run.check.reading.model, why: run.check.reading.why } } : {}),
    ...(readingCostUsd !== undefined ? { readingCostUsd } : {}),
    ...(settings ? { settings } : {}),
    ...(planted ? { planted: { fault: planted.fault, found: planted.fault === null ? null : planted.found.every((pattern) => pattern.test(text)), ...(planted.fault === null ? { clean: report !== null && report.deliverable.stuck.length === 0 && check.reportCheck !== "failed" } : {}) } } : {}),
  };
}

/** What the desk's check made of the report: a delivery sent back shows as a failed `deliver`, a taken one lists what it did not back. */
function checkOf(lines: readonly Line[]): Pick<SweepRecord, "reportCheck" | "unbacked"> {
  const delivers = lines.filter((l) => l.type === "tool_result" && l.name === "deliver");
  const taken = delivers.filter((l) => l.ok).at(-1);
  if (!taken) return { reportCheck: null, unbacked: [] };
  const unbacked = taken.output?.unbacked ?? [];
  if (unbacked.length) return { reportCheck: "failed", unbacked };
  return { reportCheck: delivers.some((l) => !l.ok && l.output?.error === "report_not_backed") ? "passed_second" : "passed", unbacked: [] };
}

/** The table across products, one row each, for a person to read. */
export function summaryTable(records: SweepRecord[]): string {
  const head = "| Product | Model | Outcome | Steps | Cost (USD) | Minutes | Where it stopped |\n| --- | --- | --- | --- | --- | --- | --- |";
  const cell = (text: string | null) => (text ?? "").replace(/\|/g, "\\|").replace(/\s+/g, " ").slice(0, 160);
  const rows = records.map((r) => `| ${r.name} | ${r.model} | ${r.outcome}${r.planted?.fault ? (r.planted.found ? ", fault found" : ", fault missed") : ""}${r.planted?.clean === undefined ? "" : r.planted.clean ? ", control clean" : ", control not clean"}${r.reportCheck === "failed" ? ", report not backed" : ""} | ${r.steps} | ${r.costUsd.toFixed(2)} | ${(r.seconds / 60).toFixed(1)} | ${cell(r.stoppedAt)} |`);
  return [head, ...rows].join("\n");
}

/**
 * The request that showed where a run stopped: the last one the product answered with anything but 2xx. A request the
 * desk refused before it left (a host the run may not call, say) is no answer of the product's, so it is never the one.
 */
export const stopOf = (r: SweepRecord) => (r.outcome === "paid_call" || !r.stoppedAt ? undefined : [...r.requests].reverse().find((q) => q.status !== null && (q.status < 200 || q.status >= 300)));

/**
 * Stuck points for a person to reproduce by hand: each run's stop, with the request that showed it as a command to
 * repeat exactly (method, headers and body as the agent sent them), and the answer to expect: the status, and for a
 * 402 what it asked.
 */
export function stuckSample(records: SweepRecord[]): string {
  const quote = (text: string) => `'${text.replace(/'/g, "'\\''")}'`;
  const rows = records.flatMap((r) => {
    const shown = stopOf(r);
    if (!shown) return [];
    const headers = Object.entries(shown.headers ?? {}).map(([k, v]) => ` -H ${quote(`${k}: ${v}`)}`).join("");
    const body = shown.body !== undefined ? ` --data-raw ${quote(shown.body)}` : "";
    const expected = shown.status === 402 && shown.asked ? `402, asking ${shown.asked}` : String(shown.status);
    return [`## ${r.name} (${r.model})`, "", r.stoppedAt, "", "```sh", `curl -i -A ${quote("Mozilla/5.0 (compatible; agent-sweep/1.0)")} -X ${shown.method}${headers}${body} ${quote(shown.url)}`, "```", "", `Expected: ${expected}.`, ""];
  });
  return ["# Stuck points to reproduce by hand", "", ...rows].join("\n");
}
