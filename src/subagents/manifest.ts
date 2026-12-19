import { canonical } from "@shippedcalls/sdk";
import { contain, oneLine } from "./contain.ts";
import { keccak256, stringToBytes, type Address, type Hash, type Hex, type PrivateKeyAccount } from "viem";

/**
 * A hire whose parts were worked by subagents, as its report proves it. The registry knows one job and one agent. At
 * the start of each part the agent's wallet signs a certificate for a key the enclave made for that part alone; the
 * part's key signs what the part delivered; and the agent signs a manifest that lists every part. Whoever holds the
 * report can check all three, and that the body is exactly the parts it lists. No Node-only import, for a browser.
 */
export const SUBAGENTS_FORMAT = "shipped-agents/subagents/v2";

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
export const manifestData = (jobId: string, manifest: Hash) => ({ domain, types: { Manifest: types.Manifest }, primaryType: "Manifest", message: { jobId: BigInt(jobId), manifest } }) as const;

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
  /** When the part's work log ended, in unix seconds: when it delivered. */
  at: number;
}

interface Listed {
  part: number;
  /** How many subagents worked on it: 2 when the first stopped without delivering and another took the part over. */
  tries: number;
}
export type PartEntry =
  | (Listed & {
      state: "delivered";
      subagent: Address;
      certificate: Hex;
      output: Hash;
      signature: Hex;
      record: PartRecord;
      stuck: number;
      /** The way the part's text was made plain (src/subagents/contain.ts `PLAIN_WAYS`), which a client holds it to. */
      plain: string;
    })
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

export const hashOf = (value: unknown): Hash => keccak256(stringToBytes(canonical(value)));
export const outputHash = (output: PartOutput): Hash => hashOf({ summary: output.summary, body: output.body, stuck: output.stuck });
export const manifestHash = (manifest: Manifest): Hash => hashOf(manifest);
export const unsigned = ({ signature: _, ...rest }: Manifest) => rest;

export async function signManifest(account: Pick<PrivateKeyAccount, "signTypedData">, rest: Omit<Manifest, "signature">): Promise<Manifest> {
  return { ...rest, signature: await account.signTypedData(manifestData(rest.jobId, hashOf(rest))) };
}

/** A part's title as its heading shows it: on one line. */
export const titleOf = oneLine;
const missing = (why: string) => contain(`This part was not delivered. ${why}`);
const stuckLine = (part: number, text: string) => `Part ${part}: ${text}`;

/** A part as the report lists it: its title, what its subagent delivered and that subagent's key, or why there is nothing. */
export interface Section {
  title: string;
  output: PartOutput | null;
  subagent?: string;
  why?: string;
  /** Its share of the price, where the hire's terms bring the shares of failed parts back. */
  amount?: string;
}

/** The line a part's section starts with, which no part's text can write: every line of that text is quoted. */
// The title is the client's, made plain as a part's text is: it could hold `<!--`, which would hide every part after it.
const header = (n: number, p: Section) => `## Part ${n}: ${titleOf(p.title).replaceAll("<", "&lt;")} (${p.output && p.subagent ? `subagent ${p.subagent.slice(0, 6)}…${p.subagent.slice(-4)}` : "not delivered"})\n\n`;
const quote = (text: string) => text.split("\n").map((line) => (line ? `> ${line}` : ">")).join("\n");
/** A section's text as its part wrote it, or null when a line of it is not quoted. */
export function unquote(text: string): string | null {
  const lines = text.split("\n").map((line) => (line === ">" ? "" : line.startsWith("> ") ? line.slice(2) : null));
  return lines.includes(null) ? null : lines.join("\n");
}
const section = (p: Section) => quote(p.output ? `${p.output.summary}\n\n${p.output.body}` : missing(p.why ?? ""));

/**
 * The report on a hire's parts: a section for each, in order, under a header line with its number, its title and the
 * short key of the subagent that wrote it. A part's section is its summary, then its body as the subagent wrote it,
 * quoted line by line. One that was not delivered says so and why.
 */
export function assemble(parts: readonly Section[]): { summary: string; body: string; stuck: string[] } {
  const done = parts.filter((p) => p.output).length;
  const gone = parts.flatMap((p, i) => (p.output ? [] : [i + 1]));
  return {
    summary: `${done} of ${parts.length} parts delivered.${gone.length ? ` Not delivered: ${gone.length === 1 ? "part" : "parts"} ${gone.join(", ")}.` : ""}`,
    body: parts.map((p, i) => header(i + 1, p) + section(p)).join("\n\n"),
    stuck: parts.flatMap((p, i) => (p.output ? p.output.stuck.map((s) => stuckLine(i + 1, s)) : [stuckLine(i + 1, oneLine(missing(p.why ?? "")))])),
  };
}

/** The deliverable's fields the manifest is checked against. */
export interface Delivered {
  jobId: string | null;
  agentId: string;
  agentWallet: string;
  termsHash: string;
  summary: string;
  body: string;
  stuck: string[];
  parts?: { title: string; summary: number; section: [number, number]; amount?: string }[];
  subagents?: Manifest;
  /** When the report was delivered, in unix seconds: no part's way of being made plain may be older than it allows. */
  deliveredAt?: number;
}

/** Where each part's section stands in the body, with its title and the length of its summary: what a reader cuts it out by. */
export function layout(parts: readonly Section[]): NonNullable<Delivered["parts"]> {
  let at = 0;
  return parts.map((p, i) => {
    const start = at + header(i + 1, p).length;
    const end = start + section(p).length;
    at = end + 2;
    return { title: titleOf(p.title), summary: p.output?.summary.length ?? 0, section: [start, end], ...(p.amount !== undefined ? { amount: p.amount } : {}) };
  });
}

/** A part's section as its part wrote it, or null when the body does not quote it there. */
export const sectionText = (body: string, [start, end]: readonly [number, number]) => unquote(body.slice(start, end));

/** The parts' outputs, cut out of a deliverable as its layout places them; null for one not delivered. */
export function outputsOf(d: Delivered): (PartOutput | null)[] | null {
  const entries = d.subagents?.parts;
  if (!entries || d.parts?.length !== entries.length) return null;
  const texts = d.parts.map((p) => sectionText(d.body, p.section));
  if (texts.includes(null)) return null;
  let stuck = 0;
  return entries.map((e, i) => {
    const text = texts[i]!;
    if (e.state !== "delivered") {
      stuck++;
      return null;
    }
    const { summary } = d.parts![i]!;
    const own = d.stuck.slice(stuck, (stuck += e.stuck)).map((s) => s.slice(stuckLine(i + 1, "").length));
    return { summary: text.slice(0, summary), body: text.slice(summary + 2), stuck: own };
  });
}
