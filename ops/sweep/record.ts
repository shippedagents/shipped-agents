// What one product's run came to, read from the desk's own report of it: the record the sweep keeps per product.
import type { Planted } from "./faulty.ts";

/** One line of a run's transcript, as the report carries it. */
interface Line {
  type: string;
  id?: string;
  name?: string;
  input?: { url?: string; method?: string };
  ok?: boolean;
  output?: { status?: number; paid?: unknown; refused?: string | null; error?: string; detail?: string };
}

export interface Report {
  deliverable: { heading: string; summary: string; body: string; stuck: string[]; payments: { status: string; amount: string; to: string; chainId: number; purpose?: string; tx?: string | null }[] };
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
  requests: { method: string; url: string; status: number | null; error: string | null }[];
  /** What the 402 asked, as the runtime described the offers it could not pay, when the agent reached one. */
  terms: string | null;
  payments: { status: string; amount: string; to: string; chainId: number }[];
  stoppedAt: string | null;
  summary: string | null;
  costUsd: number;
  seconds: number;
  taskState: string;
  taskError: string | null;
  /** For a planted product: the fault, and whether the report names it. */
  planted?: { fault: string | null; found: boolean | null };
}

const paymentWaiting = (line: Line) => line.output?.error === "waiting_for_funds";

/** The record of one run. `report` is null when the run delivered nothing. */
export function recordOf({ id, name, model, report, taskState, taskError, costUsd, seconds, planted }: { id: string; name: string; model: string; report: Report | null; taskState: string; taskError: string | null; costUsd: number; seconds: number; planted?: Planted }): SweepRecord {
  const lines = report?.transcript ?? [];
  const calls = new Map(lines.filter((l) => l.type === "tool_call" && l.id).map((l) => [l.id!, l]));
  const requests = lines
    .filter((l) => l.type === "tool_result" && l.name === "http_request")
    .map((l) => {
      const call = calls.get(l.id ?? "");
      return { method: call?.input?.method ?? "GET", url: call?.input?.url ?? "", status: l.ok ? (l.output?.status ?? null) : null, error: l.ok ? null : (l.output?.error ?? "error") };
    });
  const results = lines.filter((l) => l.type === "tool_result" && l.name === "http_request");
  const paid = results.some((l) => l.ok && l.output?.paid && (l.output.status ?? 0) >= 200 && (l.output.status ?? 0) < 300);
  const at402 = results.find((l) => (l.ok && l.output?.status === 402) || paymentWaiting(l));
  const terms = at402 ? (at402.output?.refused ?? at402.output?.detail ?? "402") : null;
  const outcome: Outcome = !report ? "no_report" : paid ? "paid_call" : at402 ? "reached_402" : "stopped_before_402";
  const text = report ? [report.deliverable.summary, report.deliverable.body, ...report.deliverable.stuck].join("\n") : "";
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
    ...(planted ? { planted: { fault: planted.fault, found: planted.fault === null ? null : planted.found.every((pattern) => pattern.test(text)) } } : {}),
  };
}

/** The table across products, one row each, for a person to read. */
export function summaryTable(records: SweepRecord[]): string {
  const head = "| Product | Model | Outcome | Steps | Cost (USD) | Minutes | Where it stopped |\n| --- | --- | --- | --- | --- | --- | --- |";
  const cell = (text: string | null) => (text ?? "").replace(/\|/g, "\\|").replace(/\s+/g, " ").slice(0, 160);
  const rows = records.map((r) => `| ${r.name} | ${r.model} | ${r.outcome}${r.planted?.fault ? (r.planted.found ? ", fault found" : ", fault missed") : ""} | ${r.steps} | ${r.costUsd.toFixed(2)} | ${(r.seconds / 60).toFixed(1)} | ${cell(r.stoppedAt)} |`);
  return [head, ...rows].join("\n");
}

/**
 * Stuck points for a person to reproduce by hand: each run's stop, with the request that showed it, as a command to
 * repeat. The last request that did not answer 2xx is the one; a run that stopped before any request gives none.
 */
export function stuckSample(records: SweepRecord[]): string {
  const quote = (text: string) => `'${text.replace(/'/g, "'\\''")}'`;
  const rows = records.flatMap((r) => {
    const shown = [...r.requests].reverse().find((q) => q.error !== null || (q.status !== null && (q.status < 200 || q.status >= 300)));
    if (!r.stoppedAt || !shown) return [];
    return [`## ${r.name} (${r.model})`, "", r.stoppedAt, "", "```sh", `curl -i -A ${quote("Mozilla/5.0 (compatible; agent-sweep/1.0)")} -X ${shown.method} ${quote(shown.url)}`, "```", "", `Expected: ${shown.status ?? shown.error}.`, ""];
  });
  return ["# Stuck points to reproduce by hand", "", ...rows].join("\n");
}
