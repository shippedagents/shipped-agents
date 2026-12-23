import { keccak256, stringToBytes, type Address, type Hash } from "viem";
import { canonical } from "@shippedcalls/sdk";
import { verifyLines, type CheckResult, type Line } from "./lines.ts";
import type { SpecialistResult } from "./specialist-proof.ts";
import type { RunBill } from "./meter.ts";
import type { RunPart } from "./runreport.ts";
import type { Refund } from "./refund.ts";
import type { Manifest } from "./subagents/manifest.ts";
import type { RunnerPart } from "./runner/part.ts";

/** The deliverable as the client and anyone they share it with can read it. Its hash is what goes on the Shipped job. */
export interface Deliverable {
  format: "shipped-agents/deliverable/v1";
  heading: string;
  taskId: string;
  product: "job" | "run" | "seat";
  agentId: string;
  agentWallet: Address;
  client: Address;
  engagementId: string | null;
  jobId: string | null;
  termsHash: string;
  summary: string;
  body: string;
  stuck: string[];
  /** Each payment with its chain, and `via` when the desk's card wallet paid for a card bought for this task. */
  payments: { part?: number | null; mark: string | null; product: string | null; chainId: number; amount: string; asset: string; to: string; via: string | null; purpose: string; tx: string | null; status: string }[];
  transcriptHead: Hash;
  ledgerHead: Hash;
  deliveredAt: number;
  /** A workroom hire's: what its record shows, the files it delivered and a job's acceptance checks. */
  workroom?: WorkroomPart;
  /** A runner hire's: the test machine's trust sentence, its wallet, steps, network and evidence, from the record. */
  runner?: RunnerPart;
  /** A commissioned run's: its findings, result and stops, from which the desk rendered the body and the stuck list. */
  run?: RunPart;
  /** A run paid by the minute, with its charge and unused prepayment in USDG base units. */
  meter?: RunBill;
  specialist?: SpecialistResult;
  /** The x402 authorization this multi-agent delivery settles against. */
  paymentId?: string;
  /** A hire worked by subagents: each part's title and where its section stands in the body, and the manifest of them. */
  parts?: { title: string; summary: number; section: [number, number]; amount?: string }[];
  subagents?: Manifest;
  /** What comes back to the client on an acceptance, for the parts not delivered, where the terms say so; null for none. */
  refund?: Refund | null;
}

/** What a workroom hire's report says of its record, its delivered files and a job's acceptance checks. */
export interface WorkroomPart {
  /** The record's sentence, and beside it the line on what the workroom itself reported. */
  record: string;
  reported: string;
  /** The files the agent left in /work/out, as one archive: its size, sha256 and entries. Null when none are attached. */
  files: { size: number; sha256: string; entries: number; skipped: number } | null;
  /** Why the files are not attached, when the agent left some that could not be. */
  filesNote: string | null;
  /** A job's acceptance checks, each by its place in the terms (passed, failed, or null when not run), and what they decide. */
  checks?: { evidence: string; results: { position: number; result: CheckResult }[]; note: string | null };
}

/**
 * What the public sees of a report only its parties may read, and what a job posts on Shipped as evidence: every hash
 * the attestation covers and the one-line summary, without the body, the transcript or the payments. Anyone holding
 * the full report can check it against the envelope with `checkReport`.
 */
export interface Envelope {
  format: "shipped-agents/report-envelope/v1";
  taskId: string;
  product: string;
  agentId: string;
  agentWallet: string;
  client: string;
  engagementId: string | null;
  jobId: string | null;
  termsHash: string;
  summary: string;
  deliveredAt: number;
  deliverableHash: Hash;
  /** The transcript's last hash, after the delivery line: the attestation covers it. */
  transcriptHead: Hash;
  ledgerHead: Hash;
  attestation: { type: string; quote: string | null; attestation: string | null; reportData: Hash };
  /** keccak256 of the report exactly as its parties are served it. */
  reportHash: Hash;
}

interface Report {
  deliverable: { taskId: string; product: string; agentId: string; agentWallet: string; client: string; engagementId: string | null; jobId: string | null; termsHash: string; summary: string; deliveredAt: number; ledgerHead: Hash };
  deliverableHash: Hash;
  transcript: Line[];
  attestation: { type: string; quote: string | null; attestation: string | null; reportData: Hash };
}

const hashOf = (text: string) => keccak256(stringToBytes(text));

function parse(report: string): Report {
  const parsed = JSON.parse(report) as Partial<Report>;
  if (!parsed.deliverable || !parsed.deliverableHash || !Array.isArray(parsed.transcript) || !parsed.attestation) throw new Error("The report is missing its deliverable, transcript or attestation.");
  return parsed as Report;
}

/**
 * The summary a private hire's public envelope carries in place of the agent's. The agent writes its summary from the
 * work, which restates the task, and the envelope is public for good with its hash on chain; the agent's own summary
 * stays in the deliverable, which its parties read with the report.
 */
export const PRIVATE_SUMMARY = "The summary is in the report, which only this hire's parties read.";

/** The summary a sealed report's envelope carries, whatever the hire's visibility, until the report is released. */
export const SEALED_SUMMARY = "The summary is in the report, which stays sealed until the reviewer accepts the work on chain.";

const HELD = new Set([PRIVATE_SUMMARY, SEALED_SUMMARY]);

/**
 * The envelope for a report, serialized once: these bytes are what is served and hashed. `keepsSummary` is false for
 * a hire whose terms keep the client's words private, or whose report is sealed; its envelope carries `instead`.
 */
export function envelopeOf(report: string, keepsSummary = true, instead = PRIVATE_SUMMARY): string {
  const r = parse(report);
  const d = r.deliverable;
  const envelope: Envelope = {
    format: "shipped-agents/report-envelope/v1",
    taskId: d.taskId,
    product: d.product,
    agentId: d.agentId,
    agentWallet: d.agentWallet,
    client: d.client,
    engagementId: d.engagementId,
    jobId: d.jobId,
    termsHash: d.termsHash,
    summary: keepsSummary ? d.summary : instead,
    deliveredAt: d.deliveredAt,
    deliverableHash: r.deliverableHash,
    transcriptHead: r.transcript.at(-1)!.hash,
    ledgerHead: d.ledgerHead,
    attestation: r.attestation,
    reportHash: hashOf(report),
  };
  return canonical(envelope);
}

/** Every way a report differs from an envelope. An empty list means the report is the one the envelope describes. */
export function checkReport(report: string, envelope: string): string[] {
  const problems: string[] = [];
  const e = JSON.parse(envelope) as Envelope;
  if (hashOf(report) !== e.reportHash) problems.push("The report does not hash to the envelope's reportHash.");
  let r: Report;
  try {
    r = parse(report);
  } catch (error) {
    return [...problems, (error as Error).message];
  }
  if (hashOf(canonical(r.deliverable)) !== r.deliverableHash) problems.push("The deliverable does not hash to its deliverableHash.");
  if (r.deliverableHash !== e.deliverableHash) problems.push("The deliverable hash differs from the envelope's.");
  if (verifyLines(r.transcript) !== null) problems.push("The transcript does not hash-chain.");
  if (r.transcript.at(-1)?.hash !== e.transcriptHead) problems.push("The transcript head differs from the envelope's.");
  if (r.deliverable.ledgerHead !== e.ledgerHead) problems.push("The ledger head differs from the envelope's.");
  if ((r.deliverable.summary !== e.summary && !HELD.has(e.summary)) || r.deliverable.taskId !== e.taskId) problems.push("The summary or task differs from the envelope's.");
  const reportData = hashOf(canonical({ deliverableHash: e.deliverableHash, transcriptHead: e.transcriptHead }));
  if (r.attestation.reportData !== reportData || e.attestation.reportData !== reportData) problems.push("The attestation does not cover this deliverable and transcript.");
  if (canonical(r.attestation) !== canonical(e.attestation)) problems.push("The attestation differs from the envelope's.");
  return problems;
}
