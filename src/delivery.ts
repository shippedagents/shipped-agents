import { keccak256, stringToBytes, type Hash } from "viem";
import { canonical } from "@shippedcalls/sdk";
import type { Line } from "./lines.ts";

/**
 * Step one of a two-step delivery: what a job's reviewer reads before ruling, and what its hash on the job binds.
 *
 * The desk writes it from the stored report when the agent delivers. It holds the agent's one-line result, the delivery
 * time against the deadline, and for each checklist section a count the desk takes from the report, never from the
 * agent, with the keccak256 of that section as the report holds it. It holds no request, answer, stuck point's text or
 * payment purpose. Once the report is released, `checkDelivery` recomputes every section from it, so anyone can check
 * each count against the report the client received. No Node-only import, for readers in a browser.
 */
export const DELIVERY_FORMAT = "shipped-agents/delivery/v1";

/** A request the agent made and what came back: its lines in the transcript. */
type RequestLines = Line[];

/** The report as this module reads it. */
interface ReportLike {
  deliverable: {
    taskId: string;
    product: string;
    agentId: string;
    agentWallet: string;
    client: string;
    engagementId: string | null;
    jobId: string | null;
    termsHash: string;
    summary: string;
    stuck: string[];
    payments: { mark: string | null; product: string | null; chainId: number; amount: string; asset: string; to: string; tx: string | null; status: string }[];
    ledgerHead: Hash;
    deliveredAt: number;
  };
  deliverableHash: Hash;
  transcript: Line[];
  attestation: { type: string; quote: string | null; attestation: string | null; reportData: Hash };
}

/** The checklist sections, in the order the letter lists them. */
export const SECTIONS = ["requests", "payments", "stuck", "endpoints"] as const;
export type Section = (typeof SECTIONS)[number];

export interface DeliveryDocument {
  format: typeof DELIVERY_FORMAT;
  taskId: string;
  product: string;
  agentId: string;
  agentWallet: string;
  client: string;
  engagementId: string | null;
  jobId: string | null;
  termsHash: string;
  /** The agent's one-line account of what it did. */
  result: string;
  /** When the report was stored, against the deadline the terms name. */
  delivered: { at: number; deadline: number | null; onTime: boolean | null };
  /** Each section's size, as the desk counted it in the report. */
  counts: Record<Section, number>;
  /** keccak256 of each section's canonical JSON, as `sectionsOf` takes it from the report. */
  sections: Record<Section, Hash>;
  /** Each payment the agent made for the task, with its transaction: public already on the agent's ledger. */
  payments: { mark: string | null; product: string | null; chainId: number; amount: string; asset: string; to: string; tx: string | null; status: string }[];
  /** What binds the full report: its hash as it will be served, and the hashes its attestation covers. */
  report: { hash: Hash; deliverableHash: Hash; transcriptHead: Hash; ledgerHead: Hash; attestation: ReportLike["attestation"] };
}

const hashOf = (text: string) => keccak256(stringToBytes(text));

/** Tools whose call is a request to the outside world, as the letter counts requests. */
const REQUEST_TOOLS = new Set(["http_request"]);

/** Where a request went: method, origin and path, with no query or body. */
function endpointOf(line: Line): string | null {
  const url = (input: unknown) => {
    try {
      const u = new URL(String((input as { url?: unknown }).url ?? ""));
      return `${u.origin}${u.pathname}`;
    } catch {
      return null;
    }
  };
  if (line.type === "tool_call") {
    const where = url(line.input);
    return where && `${String((line.input as { method?: unknown }).method ?? "GET").toUpperCase()} ${where}`;
  }
  if (line.type === "server_tool") {
    const where = url(line.input);
    return where ? `GET ${where}` : line.name;
  }
  if (line.type === "mcp_call") return `MCP ${line.server} ${line.name}`;
  return null;
}

/**
 * The checklist sections as the report holds them. `requests` is every request the agent made to the outside, each
 * with the transcript lines that record it and what came back; `endpoints` is where they went, each once; `payments`
 * and `stuck` are the deliverable's own lists.
 */
export function sectionsOf(report: ReportLike): Record<Section, unknown[]> {
  const results = new Map<string, Line>();
  for (const line of report.transcript) if ((line.type === "tool_result" || line.type === "mcp_result") && line.id) results.set(`${line.type}:${line.id}`, line);
  const requests: RequestLines[] = [];
  for (const line of report.transcript) {
    if (line.type === "tool_call" && REQUEST_TOOLS.has(line.name)) requests.push([line, ...[results.get(`tool_result:${line.id}`)].filter((l): l is Line => Boolean(l))]);
    else if (line.type === "server_tool") requests.push([line]);
    else if (line.type === "mcp_call") requests.push([line, ...[results.get(`mcp_result:${line.id}`)].filter((l): l is Line => Boolean(l))]);
  }
  const endpoints = [...new Set(requests.map((r) => endpointOf(r[0]!)).filter((e): e is string => e !== null))].sort();
  return { requests, payments: report.deliverable.payments, stuck: report.deliverable.stuck, endpoints };
}

/** Step one for a stored report, `served` exactly as its parties will read it, and the deadline the terms name. */
export function deliveryOf(served: string, deadline: number | null): DeliveryDocument {
  const report = JSON.parse(served) as ReportLike;
  const d = report.deliverable;
  const sections = sectionsOf(report);
  return {
    format: DELIVERY_FORMAT,
    taskId: d.taskId,
    product: d.product,
    agentId: d.agentId,
    agentWallet: d.agentWallet,
    client: d.client,
    engagementId: d.engagementId,
    jobId: d.jobId,
    termsHash: d.termsHash,
    result: d.summary,
    delivered: { at: d.deliveredAt, deadline, onTime: deadline === null ? null : d.deliveredAt <= deadline },
    counts: Object.fromEntries(SECTIONS.map((s) => [s, sections[s].length])) as Record<Section, number>,
    sections: Object.fromEntries(SECTIONS.map((s) => [s, hashOf(canonical(sections[s]))])) as Record<Section, Hash>,
    payments: d.payments.map((p) => ({ mark: p.mark, product: p.product, chainId: p.chainId, amount: p.amount, asset: p.asset, to: p.to, tx: p.tx, status: p.status })),
    report: { hash: hashOf(served), deliverableHash: report.deliverableHash, transcriptHead: report.transcript.at(-1)!.hash, ledgerHead: d.ledgerHead, attestation: report.attestation },
  };
}

/**
 * Every way a released report differs from the step one its job's evidence binds: its hash, the hashes its attestation
 * covers, the result, the delivery time, each section's hash and count, and each payment. An empty list means every
 * count step one showed checks against the report.
 */
export function checkDelivery(delivery: string, served: string): string[] {
  const problems: string[] = [];
  let doc: DeliveryDocument;
  let report: ReportLike;
  try {
    doc = JSON.parse(delivery) as DeliveryDocument;
    report = JSON.parse(served) as ReportLike;
  } catch {
    return ["Step one or the report is not JSON."];
  }
  if (doc.format !== DELIVERY_FORMAT) return [`Step one is in a format this check does not know (${String(doc.format)}).`];
  const mine = deliveryOf(served, doc.delivered?.deadline ?? null);
  if (doc.report?.hash !== mine.report.hash) problems.push("The report does not hash to the report hash step one holds.");
  for (const k of ["deliverableHash", "transcriptHead", "ledgerHead"] as const) if (doc.report?.[k] !== mine.report[k]) problems.push(`The report's ${k} differs from step one's.`);
  if (canonical(doc.report?.attestation ?? null) !== canonical(mine.report.attestation)) problems.push("The report's attestation differs from step one's.");
  for (const s of SECTIONS) {
    if (doc.sections?.[s] !== mine.sections[s]) problems.push(`The report's ${s} section does not hash to the hash step one holds for it.`);
    if (doc.counts?.[s] !== mine.counts[s]) problems.push(`Step one counts ${doc.counts?.[s]} ${s}, and the report holds ${mine.counts[s]}.`);
  }
  if (doc.result !== mine.result) problems.push("The report's summary is not the result step one shows.");
  if (doc.delivered?.at !== mine.delivered.at) problems.push("The report's delivery time is not the one step one shows.");
  if (canonical(doc.payments ?? null) !== canonical(mine.payments)) problems.push("The report's payments are not the ones step one lists.");
  for (const k of ["taskId", "agentId", "client", "engagementId", "jobId", "termsHash"] as const) if (doc[k] !== mine[k]) problems.push(`The report's ${k} is not step one's.`);
  return problems;
}
