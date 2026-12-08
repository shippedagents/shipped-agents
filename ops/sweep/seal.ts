// A panel's delivery in two steps, made from its combined report the way a desk makes one: the sealed report in the
// desk's own format, and step one built from it with the desk's deliveryOf, so its counts, salted section hashes and
// fingerprints are the ones a desk-made delivery carries and checkDelivery reads them the same way.
import { randomBytes } from "node:crypto";
import { keccak256, stringToBytes, toHex, zeroHash, type Address, type Hash } from "viem";
import { canonical, hashJson } from "@shippedcalls/sdk";
import { deliveryOf, type DeliveryDocument } from "../../src/delivery.ts";
import type { Line, Step } from "../../src/lines.ts";
import type { Combined, Payment, StartRun } from "./combined.ts";
import { amountOf } from "../sweep.ts";

/** Who the delivery is between, and the job it is for once one is open. */
export interface Parties {
  client: Address;
  agentId: string;
  agentWallet: Address;
  jobId: string | null;
  engagementId: string | null;
  /** The delivery date in the letter's schedule, in Unix seconds. */
  deadline: number | null;
}

const day = (unix: number) => new Date(unix * 1000).toISOString().slice(0, 10);
const hashOf = (text: string) => keccak256(stringToBytes(text));

/**
 * The starts' transcripts as one hash chain, each start opened by a line naming it, ending where the deliverable's
 * hash is written, as a desk's transcript ends.
 */
function chainOf(starts: readonly StartRun[], at: number) {
  const lines: Line[] = [];
  const add = (step: Step, when: number) => {
    const draft = { ...step, seq: lines.length, at: when, prev: lines.at(-1)?.hash ?? zeroHash };
    lines.push({ ...draft, hash: hashJson(draft) } as Line);
  };
  const lines_ = (own: readonly Line[]) => {
    for (const { seq: _seq, at: when, prev: _prev, hash: _hash, ...step } of own) add(step as Step, when);
  };
  for (const s of starts) {
    // An earlier attempt goes first, as far as its record goes, opened by a line that says what became of it.
    for (const a of s.attempts ?? []) {
      add({ type: "brief", text: `Start ${s.n} of ${starts.length}, attempt ${a.letter}, on ${s.model}: ${a.cut ? "cut off and run again" : "finished and run again"}.` }, a.transcript[0]?.at ?? at);
      lines_(a.transcript);
    }
    const own = s.report?.transcript ?? [];
    add({ type: "brief", text: `Start ${s.n} of ${starts.length}, on ${s.model}.` }, own[0]?.at ?? at);
    lines_(own);
  }
  return { lines, add };
}

/**
 * The sealed report and its step one. `termsHash` binds the schedule the panel ran on; the ledger head binds each
 * start's own agent ledger. The report is unattested, as a development desk's is: no enclave made it.
 */
export function sealPanel({ id, starts, combined, termsHash, parties, deliveredAt = Math.floor(Date.now() / 1000), salt = toHex(randomBytes(32)) }: { id: string; starts: readonly StartRun[]; combined: Combined; termsHash: Hash; parties: Parties; deliveredAt?: number; salt?: Hash }): { sealed: string; stepOne: string; stepOneHash: Hash; document: DeliveryDocument } {
  const { lines, add } = chainOf(starts, deliveredAt);
  // Every payment the panel's wallet made for it, as its ledger has them; a combined report from before has the starts' own.
  const payments: Payment[] = combined.payments ?? starts.flatMap((s) => s.report?.deliverable.payments ?? []);
  const deliverable = {
    format: "shipped-agents/deliverable/v1",
    heading: `Commissioned by ${parties.client} on ${day(deliveredAt)}.`,
    taskId: id,
    product: "run",
    agentId: parties.agentId,
    agentWallet: parties.agentWallet,
    client: parties.client,
    engagementId: parties.engagementId,
    jobId: parties.jobId,
    termsHash,
    summary: combined.summary,
    body: combined.body,
    stuck: combined.stuck,
    payments,
    transcriptHead: lines.at(-1)?.hash ?? zeroHash,
    ledgerHead: hashOf(canonical(starts.map((s) => s.report?.deliverable.ledgerHead ?? null))),
    deliveredAt,
  };
  const deliverableHash = hashOf(canonical(deliverable));
  add({ type: "deliver", deliverable: deliverableHash }, deliveredAt);
  const reportData = hashOf(canonical({ deliverableHash, transcriptHead: lines.at(-1)!.hash }));
  const sealed = canonical({ format: "shipped-agents/report/v1", deliverable, deliverableHash, transcript: lines, attestation: { type: "dev", quote: null, attestation: null, reportData }, salt });
  const document = deliveryOf(sealed, parties.deadline);
  const stepOne = canonical(document);
  return { sealed, stepOne, stepOneHash: hashOf(stepOne), document };
}

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** Step one as the client reads it, in the letter's order: every line a count or a fingerprint, none in the agent's words. */
export function stepOneMarkdown(product: string, doc: DeliveryDocument, stepOneHash: Hash): string {
  const when = new Date(doc.delivered.at * 1000).toISOString().replace("T", " ").slice(0, 16);
  const onTime = doc.outcome.onTime === null ? "The schedule names no delivery date." : doc.outcome.onTime ? `On time: the delivery date was ${new Date(doc.delivered.deadline! * 1000).toISOString().slice(0, 10)}.` : `Late: the delivery date was ${new Date(doc.delivered.deadline! * 1000).toISOString().slice(0, 10)}.`;
  const paid = doc.outcome.paidCalls;
  const payments = doc.payments.length
    ? ["| Paid to | Amount | Status | Transaction |", "| --- | --- | --- | --- |", ...doc.payments.map((p) => `| ${p.to} | ${amountOf(p)} | ${p.status} | ${p.tx ?? ""} |`)]
    : ["No payment was made."];
  const settled = doc.outcome.settled.map((s) => `${amountOf(s)} in ${plural(s.payments, "settled payment")}`);
  return [
    `# Step one: the commissioned run of ${product}`,
    "",
    `Delivered ${when} UTC. ${onTime}`,
    "",
    `- Requests recorded: ${doc.counts.requests}, to ${plural(doc.counts.origins, "site")}.`,
    `- Endpoints tried: ${doc.counts.endpoints}.`,
    `- Payments: ${doc.counts.payments}${settled.length ? ` (${settled.join("; ")})` : ""}, each below with its transaction.`,
    `- Paid calls that then answered with success: ${paid ? `${paid.succeeded} of ${paid.paid}` : "none was paid"}.`,
    `- Places the agent stopped: ${doc.counts.stuck}.`,
    `- Fingerprint of the full report (keccak256): ${doc.report.hash}`,
    `- Fingerprint of this step one, posted on the job: ${stepOneHash}`,
    "",
    ...payments,
    "",
  ].join("\n");
}
