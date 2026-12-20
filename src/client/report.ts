import { BaseError, ContractFunctionRevertedError, decodeEventLog, getAddress, hexToBytes, isAddress, keccak256, parseAbiItem, stringToBytes, TransactionNotFoundError, TransactionReceiptNotFoundError, zeroAddress, type Address, type Hash, type Hex, type PublicClient } from "viem";
import { canonical, DEEDS } from "@shippedcalls/sdk";
import { checkDelivery, type DeliveryFormat } from "../delivery.ts";
import { PRIVATE_SUMMARY, SEALED_SUMMARY, type Deliverable, type Envelope } from "../envelope.ts";
import { verifyLines, type Line } from "../lines.ts";
import { EVIDENCE, RECORD, REPORTED } from "../workroom/wording.ts";
import { runnerPartOf } from "../runner/part.ts";
import { ENCLAVE_COVERS, MACHINE_UNCHECKED, TRUST } from "../runner/wording.ts";
import { readRegistry } from "../registry.ts";
import { spendLogs, spentIn, type RefundOrder } from "../refund.ts";
import type { checkRun } from "../runreport.ts";
import type { TaskView } from "../shapes.ts";
import { seatTerms } from "../team.ts";
import { measuredRuntime, type Approval, type ApprovalReader, type EventEntry, type MeasuredRuntime } from "./runtime.ts";

/**
 * The check of a run's report: `checkRun` in src/runreport.ts, which re-renders the desk's parts by the renderer version
 * that wrote them. It is handed in rather than imported, so a page loads it only for a report that has a run part.
 */
export type RunCheck = typeof checkRun;

/** One thing verified about a report: passed or failed, with what was compared. */
export interface Check {
  name: string;
  ok: boolean;
  detail: string;
}

export interface Report {
  format: string;
  deliverable: Deliverable;
  deliverableHash: Hash;
  transcript: Line[];
  attestation: { type: string; quote: Hex | null; attestation: Hex | null; reportData: Hash };
}

/** Intel's verdict on a TDX quote, as `verifyQuote` in src/evidence.ts gives it. Injected, since it needs Node. */
export type QuoteVerifier = (quote: Hex) => Promise<{ ok: boolean; status: string; advisories: string[]; reason?: string }>;

export interface Verdict {
  /**
   * True when no check failed, or when the only failure is the enclave check on a development runtime's report and
   * `allowUnattested` allowed it: `checks` still lists it as failed, and `warnings` says it was allowed. A check that
   * could not be made is listed under `notChecked`, never as passed.
   */
  ok: boolean;
  checks: Check[];
  /** Names of the checks that failed, less one `allowUnattested` allowed. */
  failures: string[];
  /** What could not be checked here, and why. */
  notChecked: { name: string; detail: string }[];
  warnings: string[];
}

const hashOf = (text: string) => keccak256(stringToBytes(text));
const same = (a: unknown, b: unknown) => typeof a === "string" && typeof b === "string" && a.toLowerCase() === b.toLowerCase();

/**
 * What a runner hire's verification lists as not checked, always: the work on the test machine, which runs outside the
 * enclave, so no attestation covers it and no check can confirm it. The attestation covers the record of that work as
 * the agent received it.
 */
export const UNATTESTED = { name: "test_machine", detail: MACHINE_UNCHECKED } as const;

/** What the attestation covers: the deliverable and the whole transcript, delivery line included. */
export const attestedData = (deliverableHash: Hash, transcriptHead: Hash) => hashOf(canonical({ deliverableHash, transcriptHead }));

/** The 64 bytes of report data a deliverable's quote carries: the 32-byte value and the `shipped-agents/deliverable` tag. */
export function deliverableReportData(data: Hash): Uint8Array {
  const out = new Uint8Array(64);
  out.set(hexToBytes(data));
  out.set(stringToBytes("shipped-agents/deliverable"), 32);
  return out;
}

/** The fields of a TDX quote the report checks read: its report data and the measurement registers. */
export function quoteFields(quote: Hex): { reportData: Uint8Array; mrTd: Uint8Array; rtmrs: Uint8Array[] } {
  const bytes = hexToBytes(quote);
  if (bytes.length < 54) throw new Error("The quote is too short to be a TDX quote.");
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const version = view.getUint16(0, true);
  if (version !== 4 && version !== 5) throw new Error(`Quote version ${version} is not a TDX quote version.`);
  if (view.getUint32(4, true) !== 0x81) throw new Error("The quote is not from a TDX trust domain.");
  const start = version === 5 ? 54 : 48;
  if (bytes.length < start + 584) throw new Error("The quote ends inside its TD report.");
  const at = (offset: number, length: number) => bytes.slice(start + offset, start + offset + length);
  return { reportData: at(520, 64), mrTd: at(136, 48), rtmrs: [at(328, 48), at(376, 48), at(424, 48), at(472, 48)] };
}

const equalBytes = (a: Uint8Array, b: Uint8Array) => a.length === b.length && a.every((v, i) => v === b[i]);

export function parseReport(raw: string): Report {
  const parsed = JSON.parse(raw) as Partial<Report>;
  if (!parsed.deliverable || !parsed.deliverableHash || !Array.isArray(parsed.transcript) || parsed.transcript.length === 0 || !parsed.attestation) throw new Error("The report is missing its deliverable, transcript or attestation.");
  return parsed as Report;
}

export interface Expected {
  task: Pick<TaskView, "id" | "product" | "agentId" | "client" | "jobId" | "engagementId">;
  /** The quote's terms hash, when the caller holds the quote. */
  termsHash?: string;
  /** Step one exactly as served, for a job delivered in two steps: the report must hold everything it shows. */
  delivery?: string | null;
  /**
   * The step-one format the job's terms name, as the client read them by their hash. Without it, or with terms that
   * could not be read, the report is not checked against step one; with terms that do not hash, the check fails.
   */
  stepOne?: DeliveryFormat | { failed: string } | { unread: string };
}

/**
 * Everything that can be checked from the report and its public envelope alone: the report is the one the envelope
 * describes, its parts hash as they say, the transcript chains to the delivery, the attestation covers both, and it is
 * the report of this task. A run's report is re-rendered with `runCheck`; without it, that check is listed as not made.
 */
export function offlineChecks(raw: string, envelopeRaw: string, expected: Expected, runCheck?: RunCheck, runCheckMissing?: string): { checks: Check[]; notChecked: Verdict["notChecked"]; report: Report | null; envelope: Envelope | null } {
  const checks: Check[] = [];
  const notChecked: Verdict["notChecked"] = [];
  const add = (name: string, ok: boolean, detail: string) => checks.push({ name, ok, detail });
  let envelope: Envelope;
  try {
    envelope = JSON.parse(envelopeRaw) as Envelope;
  } catch {
    add("envelope", false, "The public envelope is not JSON.");
    return { checks, notChecked, report: null, envelope: null };
  }
  let report: Report;
  try {
    report = parseReport(raw);
  } catch (error) {
    add("envelope", false, `The report cannot be read: ${(error as Error).message}`);
    return { checks, notChecked, report: null, envelope };
  }
  const d = report.deliverable;
  const head = report.transcript.at(-1)!;

  const differs = [
    hashOf(raw) !== envelope.reportHash && "the report's hash",
    report.deliverableHash !== envelope.deliverableHash && "the deliverable hash",
    head.hash !== envelope.transcriptHead && "the transcript head",
    d.ledgerHead !== envelope.ledgerHead && "the ledger head",
    canonical(report.attestation) !== canonical(envelope.attestation) && "the attestation",
    ...(["taskId", "product", "agentId", "agentWallet", "client", "engagementId", "jobId", "termsHash", "deliveredAt"] as const).map((k) => d[k] !== envelope[k] && k),
    // A private hire's envelope, and a sealed report's, carries a fixed line for the summary; the agent's is in the
    // deliverable alone.
    d.summary !== envelope.summary && envelope.summary !== PRIVATE_SUMMARY && envelope.summary !== SEALED_SUMMARY && "summary",
  ].filter(Boolean);
  add("envelope", differs.length === 0, differs.length ? `The report differs from its public envelope in ${differs.join(", ")}.` : "The report is the one its public envelope describes, hash for hash.");

  const deliverableHash = hashOf(canonical(d));
  add("deliverable", deliverableHash === report.deliverableHash, deliverableHash === report.deliverableHash ? "The deliverable hashes to its deliverableHash." : "The deliverable does not hash to its deliverableHash: it was changed after it was hashed.");

  const broken = verifyLines(report.transcript);
  const delivery = head.type === "deliver" && head.deliverable === report.deliverableHash;
  const joins = report.transcript.length > 1 && report.transcript.at(-2)!.hash === d.transcriptHead;
  add(
    "transcript",
    broken === null && delivery && joins,
    broken !== null
      ? `The transcript's hash chain breaks at line ${broken}: a line was changed, dropped or reordered.`
      : !delivery
        ? "The transcript does not end with the delivery of this deliverable."
        : !joins
          ? "The deliverable names a transcript head other than the one before its delivery."
          : `The transcript's ${report.transcript.length} lines chain from the brief to the delivery.`,
  );

  if (d.workroom) {
    const w = d.workroom;
    const archive = report.transcript.findLast((l) => l.type === "archive");
    const ran = report.transcript.findLast((l) => l.type === "checks");
    const files = archive?.type === "archive" && archive.sha256 !== null ? { size: archive.size, sha256: archive.sha256, entries: archive.entries, skipped: archive.skipped } : null;
    const results = ran?.type === "checks" ? ran.results.map((r) => ({ position: r.position, result: r.result })) : null;
    // Both ways: every check result the deliverable gives is the record's, and every check the record ran is in the
    // deliverable. Without a record of them, the deliverable may say only that none was run.
    const checksMatch = results ? w.checks !== undefined && canonical(w.checks.results) === canonical(results) : w.checks === undefined || w.checks.results.every((r) => r.result === "not_run");
    const off = [
      (w.record !== RECORD || w.reported !== REPORTED) && "the record's sentences",
      canonical(w.files) !== canonical(files) && "the delivered files",
      !checksMatch && "the acceptance checks",
      w.checks !== undefined && w.checks.evidence !== EVIDENCE && "the sentence on what the checks decide",
    ].filter(Boolean);
    add("workroom", off.length === 0, off.length ? `The deliverable's workroom section differs from the record in ${off.join(", ")}.` : "The deliverable's files, check results and sentences are the ones the record and the terms give.");
  }

  // A runner hire's section is built from the record alone, so it is built again here: the sentence, the wallet, the
  // steps, the network the machine reported and each evidence file must all be the record's.
  if (d.runner) {
    const r = d.runner;
    const mine = runnerPartOf(report.transcript);
    const off = [
      r.trust !== TRUST && "the trust sentence",
      !d.workroom && "a workroom section beside it",
      r.wallet !== mine.wallet && "the test wallet",
      r.steps !== mine.steps && "the browser steps",
      r.waited !== mine.waited && "the time waited for the test machine",
      canonical(r.egress) !== canonical(mine.egress) && "the network the test machine reported",
      canonical(r.evidence) !== canonical(mine.evidence) && "the evidence files",
      (r.evidenceNote !== mine.evidenceNote || canonical(r.dropped) !== canonical(mine.dropped) || r.withheld !== mine.withheld) && "what was left out",
    ].filter(Boolean);
    add("runner", off.length === 0, off.length ? `The deliverable's runner section differs from the record in ${off.join(", ")}.` : "The test machine's sentence, wallet, steps, time waited, network and evidence files are the ones the record gives.");
    // That the section is the record's says nothing of whether the machine did what the record says.
    notChecked.push({ ...UNATTESTED });
  }

  // A run's request list, payments and stops are the desk's rendering of its record, so they are rendered again here,
  // by the renderer version that wrote them. The agent's findings are not what this check covers.
  if (d.run) {
    const problems = runCheck ? runCheck({ body: d.body, stuck: d.stuck, payments: d.payments, run: d.run }, report.transcript) : undefined;
    if (problems === undefined) notChecked.push({ name: "run", detail: runCheckMissing ?? "The desk's parts of this run's report were not re-rendered here. Pass checkRun from src/runreport.ts as runCheck." });
    else if (problems === null) notChecked.push({ name: "run", detail: `This report's request list was written by a renderer version this client cannot re-render (${String(d.run.format)}).` });
    else add("run", problems.length === 0, problems.length ? `The desk's parts of the report (its request list, payments and stops) differ from what its work log records: ${problems.join(" ")}` : "The request list, the payments and where the run stopped, which the desk wrote, are the ones the work log records.");
  }

  const data = attestedData(report.deliverableHash, head.hash);
  add("attestation", report.attestation.reportData === data, report.attestation.reportData === data ? "The attestation's report data covers this deliverable and this transcript." : "The attestation's report data covers another deliverable or transcript.");

  const t = expected.task;
  const mismatched = [
    d.taskId !== t.id && "task",
    d.product !== t.product && "product",
    d.agentId !== t.agentId && "agent",
    !same(d.client, t.client) && "client",
    (t.jobId ?? null) !== (d.jobId ?? null) && "job",
    t.engagementId !== null && t.engagementId !== d.engagementId && "engagement",
  ].filter(Boolean);
  add("task", mismatched.length === 0, mismatched.length ? `The report is not this task's. It names another ${mismatched.join(", ")}.` : `The report is task ${t.id}'s, for client ${t.client} and agent ${t.agentId}.`);
  if (expected.termsHash) add("terms", same(d.termsHash, expected.termsHash), same(d.termsHash, expected.termsHash) ? "The report is made under the terms you signed." : "The report names terms other than the ones you signed.");
  if (expected.delivery) {
    const format = expected.stepOne;
    if (typeof format === "string") {
      const problems = checkDelivery(expected.delivery, raw, format);
      add("delivery", problems.length === 0, problems.length ? `The report differs from step one: ${problems.join(" ")}` : "The report is the one step one binds, and holds everything step one showed, section by section.");
    } else if (format && "failed" in format) add("delivery", false, `The report was not checked against step one: ${format.failed}`);
    else notChecked.push({ name: "delivery", detail: `The report was not checked against step one, since the job's terms name its format and ${format ? format.unread : "they were not read."}` });
  }
  return { checks, notChecked, report, envelope };
}

const evidencePosted = parseAbiItem("event EvidencePosted(uint256 indexed deedId, address indexed by, string uri, bytes32 contentHash)");
const transfer = parseAbiItem("event Transfer(address indexed from, address indexed to, uint256 value)");
const LOG_RANGE = 9_000n;

/** The first block at or after `time`, by binary search over block timestamps. */
async function blockAt(reads: PublicClient, time: bigint): Promise<bigint> {
  let lo = 0n;
  let hi = await reads.getBlockNumber({ cacheTime: 0 });
  while (lo < hi) {
    const mid = (lo + hi) / 2n;
    if ((await reads.getBlock({ blockNumber: mid })).timestamp < time) lo = mid + 1n;
    else hi = mid;
  }
  return lo;
}

/** Each block range from the block at `since`, less ten minutes, to the head, oldest first, at most LOG_RANGE blocks each. */
async function* ranges(reads: PublicClient, since: number): AsyncGenerator<[bigint, bigint]> {
  const from = await blockAt(reads, BigInt(Math.max(0, since - 600)));
  const head = await reads.getBlockNumber({ cacheTime: 0 });
  for (let start = from; start <= head; start += LOG_RANGE) yield [start, start + LOG_RANGE - 1n < head ? start + LOG_RANGE - 1n : head];
}

/** The evidence the agent posted on a job since `deliveredAt`, oldest first. */
async function evidenceSince(reads: PublicClient, jobId: string, agentWallet: string, deliveredAt: number, deeds: Address) {
  const posted: { uri: string; contentHash: Hash }[] = [];
  for await (const [fromBlock, toBlock] of ranges(reads, deliveredAt)) {
    const logs = await reads.getLogs({ address: deeds, event: evidencePosted, args: { deedId: BigInt(jobId), by: getAddress(agentWallet) }, fromBlock, toBlock, strict: true });
    posted.push(...logs.map((l) => l.args));
  }
  return posted;
}

export async function latestEvidence(reads: PublicClient, jobId: string, agentWallet: string, deliveredAt: number, deeds: Address = DEEDS) {
  return (await evidenceSince(reads, jobId, agentWallet, deliveredAt, deeds)).at(-1)?.contentHash ?? null;
}

/**
 * The delivery in force on a job as the chain shows it: the number in the address of the latest step one the agent
 * posted as its evidence, `/v1/tasks/<task>/deliveries/<n>`. Null when it posted none since `deliveredAt`.
 */
export async function deliveryInForce(reads: PublicClient, jobId: string, taskId: string, agentWallet: string, deliveredAt: number, deeds: Address = DEEDS): Promise<number | null> {
  const own = new RegExp(`/v1/tasks/${taskId.replace(/[^\w-]/g, "")}/deliveries/([1-9]\\d{0,3})$`);
  const n = (await evidenceSince(reads, jobId, agentWallet, deliveredAt, deeds)).findLast((e) => own.test(e.uri))?.uri.match(own)?.[1];
  return n === undefined ? null : Number(n);
}

/**
 * What spent a refund order's number, searched from `since` on: `paid` when the transaction moved the order's amount to
 * the client, `cancelled` when the agent's wallet cancelled it, `other` for a use that paid the client nothing. Null when
 * no log shows it.
 */
export async function orderSpend(reads: PublicClient, order: RefundOrder, since: number): Promise<{ how: "paid" | "cancelled" | "other"; tx: Hash } | null> {
  for await (const [from, to] of ranges(reads, since)) {
    const [log] = await spendLogs(reads, order, from, to);
    if (log?.transactionHash) return spentIn(await reads.getTransactionReceipt({ hash: log.transactionHash }), order);
  }
  return null;
}

export interface ChainContext {
  reads: PublicClient;
  /** The chain `reads` serves. Payments the report lists on other chains are not checked here. */
  chainId: number;
  registry: Address;
  /** Shipped's job registry contract, where jobs live. Shipped's own unless a test says otherwise. */
  deeds?: Address;
  /** Step one exactly as served, for a job delivered in two steps: its hash, not the envelope's, is the job's evidence. */
  delivery?: string | null;
  /** The terms the desk serves by hash, for a seat hired in a team: its engagement's terms name the seat and its own. */
  terms?: (hash: Hash) => Promise<string>;
}

const firstLine = (error: unknown) => (error as Error).message.split("\n")[0]!.slice(0, 160);
/** The chain answered, and the answer is no: the call reverted, or the transaction is not there. Anything else is a read that failed. */
const refused = (error: unknown) => error instanceof BaseError && Boolean(error.walk((e) => e instanceof ContractFunctionRevertedError || e instanceof TransactionReceiptNotFoundError || e instanceof TransactionNotFoundError));

/**
 * What the chain shows: the engagement, the job's evidence hash, and each payment the report lists. A read that fails
 * leaves its check under `notChecked`; only an answer from the chain that does not match the report fails one.
 */
export async function chainChecks(raw: string, envelopeRaw: string, report: Report, visibility: "public" | "parties", { reads, chainId, registry, deeds = DEEDS, delivery = null, terms }: ChainContext): Promise<{ checks: Check[]; notChecked: Verdict["notChecked"]; warnings: string[] }> {
  const checks: Check[] = [];
  const notChecked: Verdict["notChecked"] = [];
  const warnings: string[] = [];
  const d = report.deliverable;
  const settle = async (name: string, work: () => Promise<{ ok: boolean; detail: string }>) => {
    try {
      checks.push({ name, ...(await work()) });
    } catch (error) {
      notChecked.push({ name, detail: `Could not be read from the chain: ${firstLine(error)}` });
    }
  };

  if (d.engagementId) {
    await settle("engagement", async () => {
      const e = await readRegistry(reads, registry)
        .engagement(BigInt(d.engagementId!))
        .catch((error: unknown) => (refused(error) ? null : Promise.reject(error)));
      if (!e) return { ok: false, detail: `The Engagement Registry has no engagement ${d.engagementId}.` };
      if (d.product === "seat" && same(e.client, d.client) && !same(e.termsHash, d.termsHash) && terms) {
        const document = await terms(e.termsHash);
        if (hashOf(document) === e.termsHash.toLowerCase() && same(seatTerms(e, document, d.agentId) ?? "", d.termsHash)) return { ok: true, detail: `Engagement ${d.engagementId} on the Engagement Registry is this client's, for a team of seats, and its terms name this agent and these terms.` };
      }
      const wrong = [e.agentId.toString() !== d.agentId && "agent", !same(e.client, d.client) && "client", !same(e.termsHash, d.termsHash) && "terms"].filter(Boolean);
      return { ok: wrong.length === 0, detail: wrong.length ? `Engagement ${d.engagementId} on the Engagement Registry names another ${wrong.join(", ")}.` : `Engagement ${d.engagementId} on the Engagement Registry names this agent, this client and these terms.` };
    });
  }

  if (d.jobId) {
    await settle("evidence", async () => {
      const what = delivery ? "step one" : visibility === "parties" ? "envelope" : "report";
      const expected = hashOf(delivery ?? (visibility === "parties" ? envelopeRaw : raw));
      const found = await latestEvidence(reads, d.jobId!, d.agentWallet, d.deliveredAt, deeds);
      if (!found) return { ok: false, detail: `The agent posted no evidence on job ${d.jobId} since the delivery.` };
      return found === expected ? { ok: true, detail: `The evidence on job ${d.jobId} is this ${what}'s hash.` } : { ok: false, detail: `The evidence the agent posted on job ${d.jobId} is not this ${what}'s hash.` };
    });
  }

  const settled = d.payments.filter((p) => p.status === "settled" && p.tx);
  const standing: Record<string, string> = { used: "collected: the chain showed its authorization used, and no transaction that used it was found", sent: "signed and handed to the seller, and not shown used", pending: "authorized and not yet signed" };
  for (const p of d.payments.filter((p) => p.status !== "settled" && p.status !== "failed")) warnings.push(`A payment of ${p.amount} to ${p.to} was ${standing[p.status] ?? `still ${p.status}`} when the report was made.`);
  const elsewhere = settled.filter((p) => p.chainId !== chainId);
  if (elsewhere.length) notChecked.push({ name: "other_chains", detail: `${elsewhere.length} settled ${elsewhere.length === 1 ? "payment is" : "payments are"} on chain ${[...new Set(elsewhere.map((p) => p.chainId))].join(", ")}, which this check does not read. To check them against the agent's public ledger, run npm run cli -- verify ledger ${d.agentId} in a checkout of the repository.` });
  const here = settled.filter((p) => p.chainId === chainId);
  if (here.length) {
    const used = new Set<string>();
    const wrong: string[] = [];
    const unread: string[] = [];
    for (const p of here) {
      try {
        const problem = await paymentProblem(reads, p, d.agentWallet, used);
        if (problem) wrong.push(problem);
      } catch (error) {
        if (refused(error)) wrong.push(`${p.tx} is not on chain ${chainId}`);
        else unread.push(`${p.tx}: ${firstLine(error)}`);
      }
    }
    if (wrong.length) checks.push({ name: "payments", ok: false, detail: `Payments that do not match the chain: ${wrong.join("; ")}.` });
    else if (unread.length) notChecked.push({ name: "payments", detail: `${unread.length} of ${here.length} settled payments could not be read from the chain: ${unread[0]}` });
    else checks.push({ name: "payments", ok: true, detail: `Each of the ${here.length} settled payments is on chain as the report lists it.` });
  }
  if (settled.some((p) => p.via)) warnings.push("Some payments were made from the desk's card wallet named in each one, which the desk publishes as one of its own wallets.");
  return { checks, notChecked, warnings };
}

type Payment = Report["deliverable"]["payments"][number];

/**
 * Why a settled payment does not match its transaction, or null when it does: the transaction succeeded and moved the
 * amount to the payee from the agent's wallet, or from the card wallet the payment names in `via`. Each transfer
 * counts for one payment only, as in verify ledger.
 */
async function paymentProblem(reads: PublicClient, p: Payment, agentWallet: string, used: Set<string>): Promise<string | null> {
  const hash = p.tx as Hash;
  const payer = p.via ?? agentWallet;
  const from = p.via ? "the card wallet" : "the agent";
  const receipt = await reads.getTransactionReceipt({ hash });
  if (receipt.status !== "success") return `${hash} failed`;
  if (!isAddress(p.asset, { strict: false }) || same(p.asset, zeroAddress)) {
    const tx = await reads.getTransaction({ hash });
    const key = `${hash}:native`;
    if (used.has(key) || !same(tx.from, payer) || !same(tx.to, p.to) || tx.value.toString() !== p.amount) return `${hash} is not ${p.amount} wei from ${from} to ${p.to}`;
    used.add(key);
    return null;
  }
  for (const log of receipt.logs) {
    const key = `${hash}:${log.logIndex}`;
    if (used.has(key) || !same(log.address, p.asset)) continue;
    let event;
    try {
      event = decodeEventLog({ abi: [transfer], data: log.data, topics: log.topics });
    } catch {
      continue;
    }
    if (!same(event.args.from, payer) || !same(event.args.to, p.to) || event.args.value.toString() !== p.amount) continue;
    used.add(key);
    return null;
  }
  return `${hash} holds no transfer of ${p.amount} from ${from} to ${p.to}`;
}

/** A runtime the agent recorded on the Engagement Registry before its current one, as the desk serves it. */
export interface EarlierRuntime {
  /** The runtime evidence exactly as served. */
  served: string;
  /** The transaction that recorded it. */
  tx: Hash;
}

export interface EnclaveContext {
  /** The agent's runtime evidence as served, and the hash the registry holds for it, when they could be read. */
  evidence: { served: string; recordedHash: Hash } | null;
  /** The agent's earlier runtimes, as the desk serves them. Read only when the current one did not make the report. */
  earlier?: () => Promise<EarlierRuntime[]>;
  /** Whether a transaction recorded this evidence for this agent on the Engagement Registry, and when. */
  recorded?: (runtime: EarlierRuntime) => Promise<{ ok: boolean; at: number | null; detail: string }>;
  /** Reads the app contract's approvals on Base. Without it, the release check is listed as not made. */
  approvals?: ApprovalReader;
  /** When the report was delivered, as the report itself says. */
  deliveredAt?: number;
  verifyQuote?: QuoteVerifier;
  allowUnattested: boolean;
}

const quoteOf = (served: string): Hex | null => {
  try {
    return (JSON.parse(served) as { quote?: Hex | null }).quote ?? null;
  } catch {
    return null;
  }
};
const isoOf = (seconds: number) => new Date(seconds * 1000).toISOString().replace(/\.\d{3}Z$/, "Z");

/**
 * Where the report was made. A development attestation proves nothing about that. A TDX quote must carry this
 * report's data under the deliverable tag and the measurements of a runtime the agent recorded: its current one, or
 * one before it that the desk serves and the registry shows it recorded. That runtime's release, its compose hash, must
 * be one the app's contract on Base approved when the report was delivered. Intel's collateral is checked when a
 * verifier is given, and listed as not checked when it is not.
 */
export async function enclaveChecks(report: Report, context: EnclaveContext): Promise<{ checks: Check[]; notChecked: Verdict["notChecked"]; warnings: string[]; excused: string[] }> {
  const { evidence, earlier, recorded, verifyQuote, allowUnattested } = context;
  const checks: Check[] = [];
  const notChecked: Verdict["notChecked"] = [];
  const warnings: string[] = [];
  const a = report.attestation;
  if (a.type !== "tdx" || !a.quote) {
    checks.push({ name: "enclave", ok: false, detail: `The attestation is of type ${a.type}: the report was made outside an enclave, and nothing proves where it ran.` });
    if (!allowUnattested) return { checks, notChecked, warnings, excused: [] };
    warnings.push("The report was made in a development runtime. It was accepted because unattested reports were allowed.");
    return { checks, notChecked, warnings, excused: ["enclave"] };
  }
  let fields: ReturnType<typeof quoteFields>;
  try {
    fields = quoteFields(a.quote);
  } catch (error) {
    checks.push({ name: "enclave", ok: false, detail: (error as Error).message });
    return { checks, notChecked, warnings, excused: [] };
  }
  const carries = equalBytes(fields.reportData, deliverableReportData(a.reportData));
  // On a runner report the attestation covers what the enclave did and signed, never the test machine's own work.
  const covers = report.deliverable?.runner ? ENCLAVE_COVERS : "The TDX quote carries this report's data under the deliverable tag.";
  checks.push({ name: "enclave", ok: carries, detail: carries ? covers : "The TDX quote carries other report data than this report's." });

  const measuredAs = (quote: Hex | null) => {
    if (!quote) return false;
    try {
      const r = quoteFields(quote);
      return equalBytes(r.mrTd, fields.mrTd) && r.rtmrs.every((reg, i) => equalBytes(reg, fields.rtmrs[i]!));
    } catch {
      return false;
    }
  };
  // The evidence of the runtime that made the report, once the registry shows the agent recorded it.
  let made: string | null = null;
  if (!evidence) notChecked.push({ name: "runtime", detail: "The agent's runtime evidence could not be read, so the quote's measurements were not compared with it." });
  else if (hashOf(evidence.served) !== evidence.recordedHash) checks.push({ name: "runtime", ok: false, detail: "The runtime evidence the desk serves is not the one recorded on the Engagement Registry." });
  else if (measuredAs(quoteOf(evidence.served))) {
    made = evidence.served;
    checks.push({ name: "runtime", ok: true, detail: "The quote's MRTD and RTMR0-3 equal those of the agent's recorded runtime: the same image, configuration and app." });
  } else if (!earlier || !recorded) {
    checks.push({ name: "runtime", ok: false, detail: "The quote was measured differently from the agent's current runtime evidence, and the runtimes it recorded before were not read." });
  } else {
    let list: EarlierRuntime[] | null = null;
    try {
      list = await earlier();
    } catch (error) {
      notChecked.push({ name: "runtime", detail: `The quote was measured differently from the agent's current runtime, and the runtimes it recorded before could not be read: ${firstLine(error)}` });
    }
    const found = list?.find((r) => measuredAs(quoteOf(r.served)));
    if (list && !found) checks.push({ name: "runtime", ok: false, detail: `The quote was measured differently from every runtime the agent recorded: its current one and the ${list.length} before it that the desk serves. The report came from code the agent never recorded.` });
    else if (found) {
      try {
        const on = await recorded!(found);
        if (on.ok) made = found.served;
        checks.push({ name: "runtime", ok: on.ok, detail: on.ok ? `The quote's MRTD and RTMR0-3 equal those of a runtime the agent recorded on the Engagement Registry${on.at === null ? "" : ` on ${isoOf(on.at)}`}, before its current one (transaction ${found.tx}): the same image, configuration and app.` : on.detail });
      } catch (error) {
        notChecked.push({ name: "runtime", detail: `The runtime that matches the quote could not be found on the Engagement Registry: ${firstLine(error)}` });
      }
    }
  }

  if (!made) notChecked.push({ name: "release", detail: "No runtime the agent recorded is shown to match the report, so the release that made it is not known." });
  else await release(made, fields.rtmrs[3]!, context, checks, notChecked, warnings);

  if (!verifyQuote) notChecked.push({ name: "intel", detail: "Intel's collateral was not checked here. Run npm run cli -- report in a checkout of the repository, or pass verifyQuote." });
  else {
    try {
      const verdict = await verifyQuote(a.quote);
      checks.push({ name: "intel", ok: verdict.ok, detail: `Intel's collateral reports ${verdict.status}${verdict.advisories.length ? ` with advisories ${verdict.advisories.join(", ")}` : ""}${verdict.reason ? `: ${verdict.reason}` : "."}` });
    } catch (error) {
      notChecked.push({ name: "intel", detail: `Intel's collateral could not be fetched: ${(error as Error).message.slice(0, 160)}` });
    }
  }
  return { checks, notChecked, warnings, excused: [] };
}

/**
 * Whether the app's contract on Base approved the release that made the report when the report was delivered. The
 * release and the app are read from the runtime's event log, which must replay to the report quote's RTMR3; the desk
 * says neither.
 */
async function release(served: string, rtmr3: Uint8Array, { approvals, deliveredAt }: EnclaveContext, checks: Check[], notChecked: Verdict["notChecked"], warnings: string[]) {
  const fail = (detail: string) => checks.push({ name: "release", ok: false, detail });
  let measured: MeasuredRuntime;
  try {
    const log = (JSON.parse(served) as { eventLog?: EventEntry[] }).eventLog;
    if (!Array.isArray(log)) return fail("The runtime evidence carries no event log, so the release it ran cannot be read.");
    measured = await measuredRuntime(log);
  } catch (error) {
    return fail(`The runtime evidence's event log cannot be replayed: ${firstLine(error)}`);
  }
  if (!equalBytes(measured.rtmr3, rtmr3)) return fail("The runtime's event log does not replay to the quote's RTMR3, so the release it names is not the one measured.");
  const { composeHash, appId } = measured;
  if (!composeHash || !appId) return fail("RTMR3 does not measure exactly one compose hash and one app id.");
  if (!approvals) return notChecked.push({ name: "release", detail: `No Base RPC was given, so whether the app's contract ${appId} on Base approved release ${composeHash} when the report was delivered was not read. Run npm run cli -- report in a checkout of the repository, or pass base.` });
  if (deliveredAt === undefined) return notChecked.push({ name: "release", detail: "The report gives no delivery time, so the approval in force then was not read." });
  let approval: Approval;
  try {
    approval = await approvals(appId, composeHash, deliveredAt);
  } catch (error) {
    return notChecked.push({ name: "release", detail: `The app's contract ${appId} could not be read on Base: ${firstLine(error)}` });
  }
  const when = `${isoOf(deliveredAt)} (Base block ${approval.block}${approval.epoch === null ? "" : `, app key epoch ${approval.epoch}`})`;
  if (!approval.contract) return fail(`No contract was at the app's address ${appId} on Base when the report was delivered, ${when}.`);
  if (!approval.allowed) return fail(`The app's contract ${appId} on Base did not approve release ${composeHash} when the report was delivered, ${when}. ${approval.now.allowed ? "It approves it now, after the delivery." : "It does not approve it now either."}`);
  if (approval.now.allowed) return checks.push({ name: "release", ok: true, detail: `The app's contract ${appId} on Base approved release ${composeHash} when the report was delivered, ${when}, and still does.` });
  checks.push({ name: "release", ok: true, detail: `The app's contract ${appId} on Base approved release ${composeHash} when the report was delivered, ${when}. Its approval was removed later, so that release may no longer receive the app's keys; the report was delivered while it was approved.` });
  warnings.push(`The release that made this report, ${composeHash}, is no longer approved by the app's contract. It was approved when the report was delivered.`);
}

export function verdictOf(checks: Check[], notChecked: Verdict["notChecked"], warnings: string[], excused: string[] = []): Verdict {
  const failures = checks.filter((c) => !c.ok && !excused.includes(c.name)).map((c) => c.name);
  return { ok: failures.length === 0, checks, failures, notChecked, warnings };
}
