import { canonical } from "@shippedcalls/sdk";
import { isAddressEqual, keccak256, recoverTypedDataAddress, stringToBytes, type Address, type Hash, type Hex, type PrivateKeyAccount } from "viem";

/**
 * A hire whose parts were worked by subagents, as its report proves it. The registry knows one job and one agent. At
 * the start of each part the agent's wallet signs a certificate for a key the enclave made for that part alone; the
 * part's key signs what the part delivered; and the agent signs a manifest that lists every part. Whoever holds the
 * report can check all three, and that the body is exactly the parts it lists. No Node-only import, for a browser.
 */
export const SUBAGENTS_FORMAT = "shipped-agents/subagents/v1";

/** Bound to no chain and no contract: none of these messages can stand for a permit, an order or a transaction. */
const domain = { name: "Shipped Agents subagents", version: "1" } as const;
const types = {
  Certificate: [
    { name: "subagent", type: "address" },
    { name: "jobId", type: "uint256" },
    { name: "part", type: "uint256" },
    { name: "parts", type: "uint256" },
    { name: "terms", type: "bytes32" },
  ],
  Part: [
    { name: "jobId", type: "uint256" },
    { name: "part", type: "uint256" },
    { name: "output", type: "bytes32" },
    { name: "transcript", type: "bytes32" },
  ],
  Manifest: [
    { name: "jobId", type: "uint256" },
    { name: "manifest", type: "bytes32" },
  ],
} as const;

export interface Work {
  jobId: string;
  termsHash: Hash;
  parts: number;
}

export const certificateData = (work: Work, part: number, subagent: Address) => ({ domain, types: { Certificate: types.Certificate }, primaryType: "Certificate", message: { subagent, jobId: BigInt(work.jobId), part: BigInt(part), parts: BigInt(work.parts), terms: work.termsHash } }) as const;
export const partData = (work: Pick<Work, "jobId">, part: number, output: Hash, transcript: Hash) => ({ domain, types: { Part: types.Part }, primaryType: "Part", message: { jobId: BigInt(work.jobId), part: BigInt(part), output, transcript } }) as const;
const manifestData = (jobId: string, manifest: Hash) => ({ domain, types: { Manifest: types.Manifest }, primaryType: "Manifest", message: { jobId: BigInt(jobId), manifest } }) as const;

/** What a subagent delivered: the summary and the body its section opens and goes on with, and where it got stuck. */
export interface PartOutput {
  summary: string;
  body: string;
  stuck: string[];
}

/** What a part's tools did, counted from its own transcript: the report holds the counts, and the transcript is served apart. */
export interface PartRecord {
  transcript: Hash;
  lines: number;
  requests: number;
  /** Where the requests went, each once: method, origin and path. */
  endpoints: string[];
  paidCalls: { paid: number; succeeded: number };
}

interface Listed {
  part: number;
  /** How many subagents worked on it: 2 when the first stopped without delivering and another took the part over. */
  tries: number;
}
export type PartEntry =
  | (Listed & { state: "delivered"; subagent: Address; certificate: Hex; output: Hash; signature: Hex; record: PartRecord; stuck: number })
  | (Listed & { state: "not_delivered"; why: string });

export interface Manifest {
  format: typeof SUBAGENTS_FORMAT;
  jobId: string;
  agentId: string;
  agentWallet: Address;
  termsHash: Hash;
  parts: PartEntry[];
  /** The agent's signature over the hash of every field above. */
  signature: Hex;
}

const hashOf = (value: unknown): Hash => keccak256(stringToBytes(canonical(value)));
export const outputHash = (output: PartOutput): Hash => hashOf({ summary: output.summary, body: output.body, stuck: output.stuck });
export const manifestHash = (manifest: Manifest): Hash => hashOf(manifest);
const unsigned = ({ signature: _, ...rest }: Manifest) => rest;

export async function signManifest(account: Pick<PrivateKeyAccount, "signTypedData">, rest: Omit<Manifest, "signature">): Promise<Manifest> {
  return { ...rest, signature: await account.signTypedData(manifestData(rest.jobId, hashOf(rest))) };
}

const heading = (n: number, title: string) => `# Part ${n}: ${title.replace(/\s+/g, " ").trim()}\n\n`;
const missing = (why: string) => `This part was not delivered. ${why}`;
const stuckLine = (part: number, text: string) => `Part ${part}: ${text}`;

/**
 * The report on a hire's parts: a section for each, in order, headed with its number and title. A part's section is its
 * summary, then its body as the subagent wrote it. One that was not delivered says so and why.
 */
export function assemble(parts: readonly { title: string; output: PartOutput | null; why?: string }[]): { summary: string; body: string; stuck: string[] } {
  const done = parts.filter((p) => p.output).length;
  const gone = parts.flatMap((p, i) => (p.output ? [] : [i + 1]));
  return {
    summary: `${done} of ${parts.length} parts delivered.${gone.length ? ` Not delivered: ${gone.length === 1 ? "part" : "parts"} ${gone.join(", ")}.` : ""}`,
    body: parts.map((p, i) => heading(i + 1, p.title) + (p.output ? `${p.output.summary}\n\n${p.output.body}` : missing(p.why ?? ""))).join("\n\n"),
    stuck: parts.flatMap((p, i) => (p.output ? p.output.stuck.map((s) => stuckLine(i + 1, s)) : [stuckLine(i + 1, missing(p.why ?? ""))])),
  };
}

/** The deliverable's fields the manifest is checked against. */
interface Delivered {
  jobId: string | null;
  agentId: string;
  agentWallet: string;
  termsHash: string;
  summary: string;
  body: string;
  stuck: string[];
  parts?: { title: string; summary: number; section: [number, number] }[];
  subagents?: Manifest;
}

/** Where each part's section stands in the body, with its title and the length of its summary: what a reader cuts it out by. */
export function layout(parts: readonly { title: string; output: PartOutput | null; why?: string }[]): NonNullable<Delivered["parts"]> {
  let at = 0;
  return parts.map((p, i) => {
    const title = p.title.replace(/\s+/g, " ").trim();
    const start = at + heading(i + 1, title).length;
    const end = start + (p.output ? p.output.summary.length + 2 + p.output.body.length : missing(p.why ?? "").length);
    at = end + 2;
    return { title, summary: p.output?.summary.length ?? 0, section: [start, end] };
  });
}

/** The parts' outputs, cut out of a deliverable as its layout places them; null for one not delivered. */
export function outputsOf(d: Delivered): (PartOutput | null)[] | null {
  const entries = d.subagents?.parts;
  if (!entries || d.parts?.length !== entries.length) return null;
  let stuck = 0;
  return entries.map((e, i) => {
    const { summary, section: [start, end] } = d.parts![i]!;
    const text = d.body.slice(start, end);
    if (e.state !== "delivered") {
      stuck++;
      return null;
    }
    const own = d.stuck.slice(stuck, (stuck += e.stuck)).map((s) => s.slice(stuckLine(i + 1, "").length));
    return { summary: text.slice(0, summary), body: text.slice(summary + 2), stuck: own };
  });
}

const signer = (data: Parameters<typeof recoverTypedDataAddress>[0]) => recoverTypedDataAddress(data).catch(() => null);

/**
 * Checks a report's manifest against the report that carries it: the agent's signature over the manifest, a certificate
 * from the agent for each part's own key, that key's signature over what the part delivered and its transcript, and
 * that the summary, the body and the stuck list are exactly those parts and nothing else. Returns what does not hold.
 */
export async function checkManifest(d: Delivered): Promise<string[]> {
  const m = d.subagents;
  if (!m) return ["The terms have subagents work the parts, and the report carries no manifest of them."];
  const problems: string[] = [];
  if (m.format !== SUBAGENTS_FORMAT) return [`The manifest is in ${String(m.format)}, which this client does not know.`];
  if (m.jobId !== d.jobId || m.agentId !== d.agentId || m.agentWallet.toLowerCase() !== d.agentWallet.toLowerCase() || m.termsHash.toLowerCase() !== d.termsHash.toLowerCase()) problems.push("The manifest is for another job, agent or terms.");
  if (!m.parts.every((e, i) => e.part === i + 1)) problems.push("The manifest does not list the parts in order.");
  const by = await signer({ ...manifestData(m.jobId, hashOf(unsigned(m))), signature: m.signature });
  if (!by || !isAddressEqual(by, m.agentWallet)) problems.push("The manifest's signature is not the agent's wallet's.");
  const work: Work = { jobId: m.jobId, termsHash: m.termsHash, parts: m.parts.length };
  const outputs = outputsOf(d);
  if (!outputs) return [...problems, "The report does not say where each part's section stands."];
  const keys = new Set<string>();
  for (const [i, e] of m.parts.entries()) {
    if (e.state !== "delivered") continue;
    const output = outputs[i]!;
    const [certified, signed] = await Promise.all([signer({ ...certificateData(work, e.part, e.subagent), signature: e.certificate }), signer({ ...partData(work, e.part, e.output, e.record.transcript), signature: e.signature })]);
    if (!certified || !isAddressEqual(certified, m.agentWallet)) problems.push(`Part ${e.part}'s subagent has no certificate from the agent.`);
    if (!signed || !isAddressEqual(signed, e.subagent)) problems.push(`Part ${e.part} is not signed by its subagent.`);
    if (outputHash(output) !== e.output) problems.push(`Part ${e.part}'s section is not what its subagent signed.`);
    if (keys.has(e.subagent.toLowerCase())) problems.push(`Part ${e.part} names the subagent of another part.`);
    keys.add(e.subagent.toLowerCase());
  }
  const again = assemble(m.parts.map((e, i) => ({ title: d.parts![i]!.title, output: outputs[i]!, ...(e.state === "not_delivered" ? { why: e.why } : {}) })));
  if (again.body !== d.body || again.summary !== d.summary || canonical(again.stuck) !== canonical(d.stuck)) problems.push("The report holds text outside the parts its manifest lists.");
  return problems;
}

/** A part's level-one headings one level down, outside code: level one is the report's, one for each part. */
export function demote(body: string): string {
  let fence: string | null = null;
  return body.split("\n").map((line) => {
    const mark = /^ {0,3}(`{3,}|~{3,})/.exec(line)?.[1];
    if (mark) {
      if (fence === null) fence = mark;
      else if (mark[0] === fence[0] && mark.length >= fence.length && line.trim() === mark) fence = null;
      return line;
    }
    return fence === null ? line.replace(/^( {0,3})#(?=\s)/, "$1##") : line;
  }).join("\n");
}
