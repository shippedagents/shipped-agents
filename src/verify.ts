import { closeSync, fstatSync, openSync, readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { BaseError, ContractFunctionRevertedError, ContractFunctionZeroDataError, createPublicClient, fallback, getAddress, http, HttpRequestError, isAddress, keccak256, stringToBytes, parseAbiItem, TimeoutError, zeroAddress, zeroHash, type Address, type Hash, type Hex, type PublicClient } from "viem";
import { z } from "zod";
import { canonical } from "@shippedcalls/sdk";
import { engagementRegistryAbi } from "./abi/engagement-registry.ts";
import { connect } from "./chain.ts";
import { chainRegistry } from "./chains.ts";
import { brokenAt, CHECKPOINT_FORMAT, checkCheckpoint, parseExport, type Checkpoint, type PublicEntry } from "./checkpoints.ts";
import { parseSkillExport, skillsBrokenAt, type SkillLine } from "./skills/chain.ts";
import { CLI } from "./cli-name.ts";
import { formatTime as time } from "./client/checks.ts";
import type { Kind } from "./ledger.ts";
import { checkEvidence, CollateralError, evidenceHashOf, verifyQuote as verifyQuoteOnline, type Check, type Pins, type QuoteVerdict } from "./evidence.ts";
import { metadataSetEvent, ranges, reasonOf } from "./indexer.ts";
import { MARKS, type Mark } from "./marks.ts";
import { DOCUMENT_LIMITS, fetchDocument } from "./net.ts";
import { deedJobs, figures, unitOf, type Amount, type BundlePayment, type Hire, type HireList, type JobFacts, type JobOf, type NumbersDocument, type ShippedWallet } from "./numbers.ts";
import { plural } from "./plural.ts";
import { format } from "./policy.ts";
import { identityAbi, readRegistry, type Engagement } from "./registry.ts";
import { teamIn } from "./team.ts";

const DAY = 86_400;
const LOG_RANGE = 9_000n;
export const DEFAULT_DESK = "https://desk.shippedagents.com";

/** Exit codes of every verify command. */
export const EXIT = { verified: 0, failed: 1, usage: 2, unchecked: 3, unavailable: 4 } as const;

/** Open items no pin can settle: they say what the measurement leaves out. */
const DISCLOSURES = new Set(["envs", "scripts"]);

export interface Verification {
  /** No check failed. Items may still be unchecked. */
  ok: boolean;
  /** No check failed and nothing was left unchecked: every item the pins settle was pinned and passed. */
  verified: boolean;
  agentId: string;
  chainId: number;
  registry: Address;
  identity: Address;
  provider: Address | null;
  owner: Address | null;
  wallet: Address | null;
  agentURI: string | null;
  runtime: { evidenceType: string; measurement: Hash; evidenceHash: Hash; binding: Hash; setAt: number; evidenceURI: string | null; appId: Hex | null } | null;
  /** Where the evidence was read: the address the runtime record points to, or the file or URL given as `evidence`. */
  evidenceSource: string | null;
  /** Checks that ran, each passed or failed. */
  checks: Check[];
  /** Items not checked: they need values the reader did not pin, or a service that could not be reached. */
  unchecked: Check[];
  /** What the evidence does not measure at all. */
  uncovered: Check[];
  quote: QuoteVerdict | null;
  engagements: { id: string; client: Address; provider: Address; start: number; end: number | null; openedAt: number; active: boolean; ended: boolean; termsHash: Hash }[];
  /** Names of the checks that failed. Empty exactly when `ok`. */
  failures: string[];
  warnings: string[];
  report: string;
}

type Fetch = typeof globalThis.fetch;
/** The desk the reader named, or an RPC, could not be reached: the check could not run, and the message names the address. */
class Unreached extends Error {}

/** How an RPC failed to answer, as opposed to a chain that answered, with only its origin: a key can sit in its path. */
function rpcFailure(error: unknown): { origin: string; how: string } | null {
  const failed = error instanceof BaseError ? error.walk((e) => e instanceof HttpRequestError || e instanceof TimeoutError) : null;
  if (!(failed instanceof HttpRequestError || failed instanceof TimeoutError) || !URL.canParse(failed.url)) return null;
  return { origin: new URL(failed.url).origin, how: failed instanceof TimeoutError ? "did not answer in time" : failed.status ? `answered HTTP ${failed.status}` : "could not be reached" };
}
/** Reads a document at a URL a provider wrote on chain. The default is `fetchDocument`, through the network guard. */
type FetchEvidence = (url: string) => Promise<string>;
type VerifyQuote = (quote: Hex, pccsUrl?: string) => Promise<QuoteVerdict>;

/** The outcome of one verify command as an exit code. */
export const exitOf = (v: { ok: boolean; verified: boolean }) => (!v.ok ? EXIT.failed : v.verified ? EXIT.verified : EXIT.unchecked);

/**
 * Checks an agent from public data alone: the Engagement Registry, the ERC-8004 Identity Registry it is bound to, the
 * evidence document its runtime record points to, and Intel's collateral for the quote in it.
 *
 * The evidence URI is only in the RuntimeSet event, so the event is found from the record's `setAt`: a binary search
 * for the blocks with that timestamp, then one log query over them. That avoids scanning the chain from genesis.
 */
/**
 * `evidence` is a file or an http(s) URL holding the agent's evidence document, read in place of the address its
 * runtime record points to, so the check needs neither the desk nor the host that serves it. A document that does not
 * hash to the record's evidenceHash is refused before anything in it is read.
 */
export async function verifyAgent({ agentId, registry, rpc, reads: given, allowUnattested = false, pccsUrl, maxAgeDays = 30, pins, fetchEvidence = fetchDocument, verifyQuote = verifyQuoteOnline, evidence }: { agentId: bigint | string; registry: Address; rpc?: string; reads?: PublicClient; allowUnattested?: boolean; pccsUrl?: string; maxAgeDays?: number; pins?: Pins; fetchEvidence?: FetchEvidence; verifyQuote?: VerifyQuote; evidence?: string }): Promise<Verification> {
  const id = BigInt(agentId);
  const reads = given ?? connect({ rpc }).reads;
  const chainId = await reads.getChainId();
  const reader = readRegistry(reads, getAddress(registry));
  const identity = getAddress(await reader.identity());
  const checks: Check[] = [];
  const unchecked: Check[] = [];
  const uncovered: Check[] = [];
  const warnings: string[] = [];
  const add = (name: string, ok: boolean, detail: string) => checks.push({ name, ok, detail });
  // Only the contract refusing the call means there is no such agent or value; an RPC that fails says nothing either way.
  const readIdentity = <T>(functionName: "ownerOf" | "getAgentWallet" | "tokenURI") =>
    reads.readContract({ address: identity, abi: identityAbi, functionName, args: [id] }).then(
      (value) => value as T,
      (error: unknown) => (reverted(error) ? null : Promise.reject(error)),
    );

  const [owner, wallet, agentURI] = await Promise.all([readIdentity<Address>("ownerOf"), readIdentity<Address>("getAgentWallet"), readIdentity<string>("tokenURI")]);
  const result = (rest: Partial<Verification>): Verification => {
    if (allowUnattested) {
      for (const [i, c] of [...checks.entries()].reverse()) {
        if (c.name !== "attested" || c.ok) continue;
        checks.splice(i, 1);
        unchecked.push({ name: "attested", ok: false, detail: "Not attested: the evidence comes from a development runtime, accepted because --allow-unattested was given." });
      }
    }
    const failures = checks.filter((c) => !c.ok).map((c) => c.name);
    const v: Verification = {
      ok: failures.length === 0,
      verified: failures.length === 0 && unchecked.length === 0,
      agentId: id.toString(),
      chainId,
      registry: getAddress(registry),
      identity,
      provider: null,
      owner: owner && owner !== zeroAddress ? getAddress(owner) : null,
      wallet: wallet && wallet !== zeroAddress ? getAddress(wallet) : null,
      agentURI,
      runtime: null,
      evidenceSource: null,
      checks,
      unchecked,
      uncovered,
      quote: null,
      engagements: [],
      failures,
      warnings,
      report: "",
      ...rest,
    };
    return { ...v, report: agentReport(v) };
  };

  add("agent", Boolean(owner && owner !== zeroAddress), owner && owner !== zeroAddress ? `Agent ${id} exists on the Identity Registry.` : `The Identity Registry has no agent ${id}.`);
  if (!owner || owner === zeroAddress) return result({});

  // Ages and periods are measured against the chain's clock, so the verifier's own clock does not matter.
  const [providerRaw, runtime, binding, ids, head] = await Promise.all([reader.providerOf(id), reader.runtimeOf(id), reader.bindingOf(id), reader.agentEngagements(id), reads.getBlock()]);
  const provider = providerRaw === zeroAddress ? null : getAddress(providerRaw);
  const now = Number(head.timestamp);
  const engagements = (await Promise.all(ids.map((n) => reader.engagement(n)))).map((e) => ({
    id: e.id.toString(),
    client: getAddress(e.client),
    provider: getAddress(e.provider),
    start: Number(e.start),
    end: e.end === 0n ? null : Number(e.end),
    openedAt: Number(e.openedAt),
    active: Number(e.start) <= now && (e.end === 0n || now < Number(e.end)),
    ended: e.end !== 0n && Number(e.end) <= now,
    termsHash: e.termsHash,
  }));

  const ownerWallet = wallet && wallet !== zeroAddress ? getAddress(wallet) : null;
  if (ownerWallet && getAddress(owner) !== ownerWallet) warnings.push(`The ERC-8004 owner ${getAddress(owner)} is not the agent wallet ${ownerWallet}. A Shipped Agents agent's enclave key is both.`);
  if (!provider) {
    add("provider", false, `Agent ${id} is on the Identity Registry but not on this Engagement Registry, so no desk that uses this registry runs it. Check the agent id, or the desk you verify against.`);
    return result({ engagements });
  }
  add("provider", true, `The registry names ${provider} as the provider.`);
  add("wallet", ownerWallet !== null, ownerWallet ? `The agent wallet is ${ownerWallet}.` : "The agent has no wallet on the Identity Registry.");
  add("runtime", runtime !== null, runtime ? "The registry holds a current runtime record." : "The registry holds no current runtime record: none was set, or the provider or wallet changed since.");
  if (!runtime || !ownerWallet) return result({ provider, engagements });

  const age = now - Number(runtime.setAt);
  add("age", age <= maxAgeDays * DAY, `The evidence was recorded ${plural(Math.floor(age / DAY), "day")} ago; the limit is ${maxAgeDays}.`);

  const evidenceURI = await runtimeEvent(reads, getAddress(registry), id, runtime.setAt, runtime.evidenceHash);
  const summary = { evidenceType: runtime.evidenceType, measurement: runtime.measurement, evidenceHash: runtime.evidenceHash, binding: runtime.binding, setAt: Number(runtime.setAt), evidenceURI, appId: null as Hex | null };
  add("event", evidenceURI !== null, evidenceURI ? "Found the RuntimeSet event that published the record." : "No RuntimeSet event matches the runtime record.");
  if (!evidenceURI) return result({ provider, engagements, runtime: summary });

  const evidenceSource = evidence ?? evidenceURI;
  let served: string;
  try {
    served = evidence ? await readEvidence(evidence, fetchEvidence) : await fetchEvidence(evidenceURI);
    add("fetch", true, evidence ? `Read the evidence from ${evidence}, given with --evidence, in place of ${evidenceURI}.` : `Fetched the evidence from ${evidenceURI}.`);
  } catch (error) {
    add("fetch", false, `Could not ${evidence ? "read" : "fetch"} the evidence from ${evidenceSource}: ${reasonOf(error).replace(/\.$/, "")}.`);
    return result({ provider, engagements, runtime: summary, evidenceSource });
  }
  if (evidence && evidenceHashOf(served) !== runtime.evidenceHash) {
    add("hash", false, `The document in ${evidence} hashes to ${evidenceHashOf(served)}, not to ${runtime.evidenceHash}, the evidenceHash on chain, so nothing else in it was read.`);
    return result({ provider, engagements, runtime: summary, evidenceSource });
  }

  const { doc, checks: found, open } = checkEvidence(served, { chainId, identityRegistry: identity, agentId: id, agentWallet: ownerWallet, binding, measurement: runtime.measurement, evidenceHash: runtime.evidenceHash, pins });
  summary.appId = doc?.appId ?? null;
  checks.push(...found);
  unchecked.push(...open.filter((c) => !DISCLOSURES.has(c.name)));
  uncovered.push(...open.filter((c) => DISCLOSURES.has(c.name)));
  if (doc?.type !== "tdx" || !doc.quote || found.some((c) => !c.ok)) return result({ provider, engagements, runtime: summary, evidenceSource });

  try {
    const quote = await verifyQuote(doc.quote, pccsUrl);
    add("intel", quote.ok, `Intel's collateral reports ${quote.status}${quote.advisories.length ? ` with advisories ${quote.advisories.join(", ")}` : ""}${quote.reason ? `: ${quote.reason}` : "."}`);
    return result({ provider, engagements, runtime: summary, evidenceSource, quote });
  } catch (error) {
    // Collateral that could not be fetched judges the quote neither way.
    if (error instanceof CollateralError) unchecked.push({ name: "intel", ok: false, detail: `The quote was not checked against Intel's collateral: ${reasonOf(error)}` });
    else add("intel", false, `The quote could not be checked against Intel's collateral: ${reasonOf(error)}.`);
    return result({ provider, engagements, runtime: summary, evidenceSource });
  }
}

/** A file, or an http(s) URL read as the record's own address would be, up to the same size. */
async function readEvidence(where: string, fetchEvidence: FetchEvidence): Promise<string> {
  if (/^https?:\/\//i.test(where)) return fetchEvidence(where);
  let fd: number;
  try {
    fd = openSync(where, "r");
  } catch {
    throw new Error(`No file can be read at ${where}.`);
  }
  // Sized and read through one descriptor, so the file measured is the file read.
  try {
    if (fstatSync(fd).size > DOCUMENT_LIMITS.maxBytes) throw new Error(`The file is larger than ${DOCUMENT_LIMITS.maxBytes.toLocaleString("en")} bytes.`);
    return readFileSync(fd, "utf8");
  } finally {
    closeSync(fd);
  }
}

const reverted = (error: unknown) => error instanceof BaseError && Boolean(error.walk((e) => e instanceof ContractFunctionRevertedError));

/** The first block at or after `time`, by binary search over block timestamps. */
async function blockAt(reads: PublicClient, time: bigint): Promise<bigint> {
  let lo = 0n;
  let hi = await reads.getBlockNumber();
  while (lo < hi) {
    const mid = (lo + hi) / 2n;
    if ((await reads.getBlock({ blockNumber: mid })).timestamp < time) lo = mid + 1n;
    else hi = mid;
  }
  return lo;
}

/** The evidence URI of the RuntimeSet event behind the current record, found by the record's timestamp. */
async function runtimeEvent(reads: PublicClient, registry: Address, agentId: bigint, setAt: bigint, evidenceHash: Hash): Promise<string | null> {
  const head = await reads.getBlockNumber();
  const timeOf = async (n: bigint) => (await reads.getBlock({ blockNumber: n })).timestamp;
  const first = await blockAt(reads, setAt);
  let lo = first;
  let hi = head;
  while (lo < hi) {
    const mid = (lo + hi + 1n) / 2n;
    if ((await timeOf(mid)) > setAt) hi = mid - 1n;
    else lo = mid;
  }
  const last = lo;

  const event = engagementRegistryAbi.find((item) => item.type === "event" && item.name === "RuntimeSet")!;
  let found: string | null = null;
  for (let from = first; from <= last; from += LOG_RANGE) {
    const to = from + LOG_RANGE - 1n < last ? from + LOG_RANGE - 1n : last;
    const logs = await reads.getLogs({ address: registry, event: event as Extract<typeof event, { type: "event" }>, args: { agentId }, fromBlock: from, toBlock: to, strict: true });
    for (const log of logs) if ((log.args as { evidenceHash: Hash }).evidenceHash === evidenceHash) found = (log.args as { evidenceURI: string }).evidenceURI;
  }
  return found;
}

const line = (label: string, value: string | null) => `${label.padEnd(12)} ${value ?? "none"}`;

/** Failed, not checked and passed, in that order, each check on one line. */
function checkLines(checks: readonly Check[], unchecked: readonly Check[], uncovered: readonly Check[] = []): string[] {
  const failed = checks.filter((c) => !c.ok);
  const passed = checks.filter((c) => c.ok);
  const width = Math.max(22, ...[...checks, ...unchecked, ...uncovered].map((c) => c.name.length));
  const row = (mark: string, c: Check) => `  ${mark}  ${c.name.padEnd(width)} ${c.detail}`;
  return [
    ...(failed.length ? ["", `Failed (${failed.length})`, ...failed.map((c) => row("FAIL", c))] : []),
    ...(unchecked.length ? ["", `Not checked (${unchecked.length})`, ...unchecked.map((c) => row("--  ", c))] : []),
    ...(passed.length ? ["", `Passed (${passed.length})`, ...passed.map((c) => row("ok  ", c))] : []),
    ...(uncovered.length ? ["", "Not covered by the evidence", ...uncovered.map((c) => row("    ", c))] : []),
  ];
}

/** The last line of every report. "VERIFIED" only when nothing failed and nothing was left unchecked. */
function verdictLine(v: { ok: boolean; verified: boolean; failures: readonly string[]; unchecked: readonly Check[] }) {
  if (!v.ok) return `FAILED: ${v.failures.join(", ")}`;
  if (v.verified) return "VERIFIED: every check passed, and nothing was left unchecked.";
  return `NOT FULLY CHECKED: no check failed, and ${v.unchecked.length} ${v.unchecked.length === 1 ? "item was" : "items were"} not checked: ${v.unchecked.map((c) => c.name).join(", ")}. Each says above what would check it.`;
}

export function agentReport(v: Verification): string {
  const out = [
    `Agent ${v.agentId} on chain ${v.chainId}`,
    "",
    line("Registry", v.registry),
    line("Identity", v.identity),
    line("Provider", v.provider),
    line("Owner", v.owner),
    line("Wallet", v.wallet),
    line("Agent URI", v.agentURI || null),
  ];
  if (v.runtime) out.push(line("Runtime", `${v.runtime.evidenceType}, recorded ${time(v.runtime.setAt)}`), line("Measurement", v.runtime.measurement), line("Evidence", v.runtime.evidenceURI));
  if (v.evidenceSource && v.evidenceSource !== v.runtime?.evidenceURI) out.push(line("Read from", v.evidenceSource));
  out.push(...checkLines(v.checks, v.unchecked, v.uncovered));
  out.push("", `Engagements (${v.engagements.length})`);
  for (const e of v.engagements) out.push(`  #${e.id}  ${e.client}  from ${time(e.start)} ${e.end ? `to ${time(e.end)}` : "with no end"}${e.active ? "  active" : ""}`);
  if (v.warnings.length) out.push("", ...v.warnings.map((w) => `Warning: ${w}`));
  out.push("", verdictLine(v));
  return out.join("\n");
}

const hex = z.string().regex(/^0x[0-9a-fA-F]+$/);
const pinsSchema = z.strictObject({
  composeHashes: z.array(hex.length(66)).optional(),
  appIds: z.array(hex.length(42)).optional(),
  kmsIds: z.array(hex).optional(),
  osImages: z.array(hex.length(66)).optional(),
  boot: z.array(z.strictObject({ mrtd: hex.length(98), rtmr0: hex.length(98), rtmr1: hex.length(98), rtmr2: hex.length(98) })).optional(),
});

/** A pins file: the values published with each release that the evidence is checked against. */
export function readPins(path: string): Pins {
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    throw new UsageError(`${path} could not be read as JSON: ${(error as Error).message}`);
  }
  const parsed = pinsSchema.safeParse(raw);
  if (!parsed.success) throw new UsageError(`${path} is not a pins file: ${parsed.error.issues.map((i) => `${i.path.join(".") || "file"} ${i.message}`).join("; ")}.`);
  return parsed.data as Pins;
}

class UsageError extends Error {}

const transferEvent = parseAbiItem("event Transfer(address indexed from, address indexed to, uint256 value)");
const TRANSFER_TOPIC = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";

/** A desk export that answered with an error status. */
class Answered extends Error {
  status = 0;
  /** Seconds the desk asked to wait before asking again, for a 429 that said. */
  retryAfter: number | null = null;
}

/** How long, in all, the skill check waits out the desk's rate limit while it reads hires' terms. */
const TERMS_PATIENCE = 120;

/**
 * Bounds on a whole-history export: an agent's ledger, skill chain and checkpoint list, and a desk's hires, which grow
 * with the desk as no single document does. A line of a ledger or a skill chain is under 1 KB, so 64 KiB leaves it room
 * and still refuses a line built to fill memory. 500,000,000 bytes in all is some 400,000 payments of one agent (two
 * lines of about 600 bytes each), years of a busy one, and still parses within the memory Node gives a process by
 * default. Five minutes reads that much over a slow link.
 */
const EXPORT_LIMITS = { lineBytes: 65_536, maxBytes: 500_000_000, ms: 300_000 };
/** A single document the desk serves, such as a hire's terms, one checkpoint or its configuration. */
const SINGLE = { maxBytes: DOCUMENT_LIMITS.maxBytes, ms: 30_000 };
const bytes = (n: number) => `${n.toLocaleString("en")} bytes`;

/** Asks the desk for `url` and returns its body as it arrives; an error status is thrown as Answered. */
async function open(get: Fetch, url: string, what: string, ms: number) {
  const response = await get(url, { headers: { accept: "application/json" }, signal: AbortSignal.timeout(ms) });
  if (!response.ok) {
    const after = Number(response.headers.get("retry-after"));
    throw Object.assign(new Answered(`${what} at ${url} answered ${response.status}.`), { status: response.status, retryAfter: Number.isFinite(after) && after >= 0 && response.headers.has("retry-after") ? after : null });
  }
  return response.body?.getReader() ?? null;
}

/** A document read whole, up to `limits.maxBytes`: past that the read stops and nothing is decoded, so a desk cannot fill the memory. */
async function fetchText(get: Fetch, url: string, what: string, limits: { maxBytes: number; ms: number } = SINGLE): Promise<string> {
  const reader = await open(get, url, what, limits.ms);
  if (!reader) return "";
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.length;
    if (size > limits.maxBytes) {
      await reader.cancel();
      throw new Error(`${what} at ${url} is larger than ${bytes(limits.maxBytes)}.`);
    }
    chunks.push(value);
  }
  return new TextDecoder().decode(Buffer.concat(chunks));
}

/** An export of JSON Lines, read line by line as it arrives, each line and the whole within EXPORT_LIMITS. */
async function fetchLines(get: Fetch, url: string, what: string): Promise<string[]> {
  const reader = await open(get, url, what, EXPORT_LIMITS.ms);
  if (!reader) return [];
  const decoder = new TextDecoder();
  const lines: string[] = [];
  let line: Uint8Array[] = [];
  let lineSize = 0;
  let size = 0;
  const refuse = async (message: string) => {
    await reader.cancel();
    throw new Error(message);
  };
  // A newline byte never occurs inside a UTF-8 character, so each line decodes on its own.
  const take = async (part: Uint8Array) => {
    lineSize += part.length;
    if (lineSize > EXPORT_LIMITS.lineBytes) await refuse(`Line ${lines.length + 1} of ${what.charAt(0).toLowerCase()}${what.slice(1)} at ${url} is longer than ${bytes(EXPORT_LIMITS.lineBytes)}.`);
    line.push(part);
  };
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.length;
    if (size > EXPORT_LIMITS.maxBytes) await refuse(`${what} at ${url} is larger than ${bytes(EXPORT_LIMITS.maxBytes)}.`);
    let start = 0;
    for (let end = value.indexOf(10); end !== -1; end = value.indexOf(10, start)) {
      await take(value.subarray(start, end));
      lines.push(decoder.decode(Buffer.concat(line)));
      [line, lineSize, start] = [[], 0, end + 1];
    }
    await take(value.subarray(start));
  }
  if (lineSize) lines.push(decoder.decode(Buffer.concat(line)));
  return lines;
}

export interface PaymentCheck {
  seq: number;
  kind: string;
  label: string | null;
  payee: Address;
  chainId: number;
  asset: Address;
  amount: string;
  tx: Hash;
  ok: boolean;
  detail: string;
}

export interface SkillCheck {
  engagement: string;
  kind: SkillLine["kind"];
  name: string;
  skillHash: Hash;
  /**
   * `not run` and `not loaded` are what an ended hire with no load shows, and neither holds a check back: a job ended
   * without loading did no work, since a job works only with every skill its terms name; a seat month's client may
   * also have changed a skill of its own first.
   */
  status: "checked" | "mismatched" | "unchecked" | "not run" | "not loaded";
  detail: string;
}

export interface LedgerVerification {
  ok: boolean;
  verified: boolean;
  agentId: string;
  chainId: number;
  entries: number;
  head: Hash;
  checkpoint: Pick<Checkpoint, "count" | "head" | "ledgerHead" | "at" | "reason"> & { type: string } | null;
  agent: Pick<Verification, "ok" | "verified" | "failures" | "wallet"> & { unchecked: string[] };
  checks: Check[];
  unchecked: Check[];
  payments: PaymentCheck[];
  /** Each skill a hire's terms name, and whether the skill chain shows it loaded for that hire. */
  skills: SkillCheck[];
  /** Settled purchases by label and asset, from the entries checked. */
  totals: Record<Mark, Amount[]>;
  /** The settled purchases, for figures summed over several ledgers. */
  settled: { kind: Kind; status: "settled"; label: Mark | null; client: Address | null; chainId: number; asset: Address; amount: string }[];
  failures: string[];
  warnings: string[];
  report: string;
}

/** The checkpoint list the desk serves for one agent. */
const checkpointsSchema = z.object({
  agentId: z.string(),
  checkpoints: z.array(z.object({ n: z.number(), count: z.number(), head: z.string(), ledgerHead: z.string(), skills: z.object({ count: z.number(), head: z.string() }).nullable().optional(), at: z.number(), reason: z.string(), type: z.string() })),
  latest: z.unknown().nullable(),
  fromBlock: z.string().optional(),
});

/**
 * Checks an agent's public ledger: downloads the export, recomputes its hash chain, checks it against the latest
 * attested checkpoint (whose quote must come from the agent's own measured runtime) and every earlier one, and looks
 * up each settled entry's transaction: amount, asset, payee, and that the agent's wallet (or the desk's card wallet
 * the entry names) sent it.
 */
export async function verifyLedger({ agentId, registry, rpc, reads: given, desk = DEFAULT_DESK, allowUnattested = false, pccsUrl, pins, maxAgeDays, chainRpcs = {}, fromBlock, fetch: get = globalThis.fetch, fetchEvidence, verifyQuote = verifyQuoteOnline, agent: known, evidence, skills: withSkills = true }: {
  agentId: string;
  registry: Address;
  rpc?: string;
  reads?: PublicClient;
  desk?: string;
  allowUnattested?: boolean;
  pccsUrl?: string;
  pins?: Pins;
  /** The oldest runtime evidence the agent check accepts. */
  maxAgeDays?: number;
  /** RPC endpoints for chains other than the registry's, by chain id. */
  chainRpcs?: Record<number, string>;
  fromBlock?: bigint;
  fetch?: Fetch;
  fetchEvidence?: FetchEvidence;
  verifyQuote?: VerifyQuote;
  /** The agent's verification when the caller already ran it. */
  agent?: Verification;
  /** A file or URL holding the agent's evidence, read in place of the address its runtime record points to. */
  evidence?: string;
  /** Whether to compare each hire's skills with the skill chain; `verify numbers` leaves that to `verify ledger`. */
  skills?: boolean;
}): Promise<LedgerVerification> {
  const reads = given ?? connect({ rpc }).reads;
  const base = desk.replace(/\/$/, "");
  const agent = known ?? (await verifyAgent({ agentId, registry, reads, allowUnattested, pccsUrl, pins, maxAgeDays, fetchEvidence, verifyQuote, evidence }));
  const checks: Check[] = [];
  const unchecked: Check[] = [];
  const warnings: string[] = [];
  const payments: PaymentCheck[] = [];
  const add = (name: string, ok: boolean, detail: string) => checks.push({ name, ok, detail });
  let entries: PublicEntry[] = [];
  let checkpoint: LedgerVerification["checkpoint"] = null;
  let skills: SkillCheck[] = [];
  /** How many skill lines the latest checkpoint covers; none before a v2 checkpoint. */
  let skillsCovered = 0;

  const finish = (): LedgerVerification => {
    const failures = checks.filter((c) => !c.ok).map((c) => c.name);
    const settled = settledOf(entries);
    const totals = { earned: totalsOf(settled, "earned"), commissioned: totalsOf(settled, "commissioned") };
    const v: LedgerVerification = {
      ok: failures.length === 0,
      verified: failures.length === 0 && unchecked.length === 0,
      agentId,
      chainId: agent.chainId,
      entries: entries.length,
      head: entries.at(-1)?.hash ?? zeroHash,
      checkpoint,
      agent: { ok: agent.ok, verified: agent.verified, failures: agent.failures, wallet: agent.wallet, unchecked: agent.unchecked.map((c) => c.name) },
      checks,
      unchecked,
      payments,
      skills,
      totals,
      settled,
      failures,
      warnings,
      report: "",
    };
    return { ...v, report: ledgerReport(v) };
  };

  add("agent_runtime", agent.ok, agent.ok ? `The agent's runtime evidence passed${agent.verified ? " every check" : `, with ${plural(agent.unchecked.length, "item")} not checked`}.` : `The agent's runtime evidence failed: ${agent.failures.join(", ")}. Run verify agent ${agentId} for details.`);
  if (agent.unchecked.length) unchecked.push({ name: "agent_unchecked", ok: false, detail: `Items of the agent's evidence that were not checked: ${agent.unchecked.map((c) => c.name).join(", ")}.` });

  let exported: string[];
  let list: z.infer<typeof checkpointsSchema>;
  try {
    [exported, list] = await Promise.all([fetchLines(get, `${base}/agents/${agentId}/ledger.jsonl`, "The ledger export"), fetchText(get, `${base}/agents/${agentId}/checkpoints.json`, "The checkpoint list", EXPORT_LIMITS).then((t) => checkpointsSchema.parse(JSON.parse(t)))]);
  } catch (error) {
    if (error instanceof Unreached) throw error;
    if (error instanceof Answered && error.status === 404) add("export", false, `The desk at ${base} does not run agent ${agentId}, so it publishes no ledger for it.`);
    else add("export", false, `The ledger or its checkpoints could not be downloaded: ${reasonOf(error)}`);
    return finish();
  }
  try {
    entries = parseExport(exported);
    add("export", true, `Downloaded ${plural(entries.length, "entry", "entries")}, each in canonical form.`);
  } catch (error) {
    add("export", false, (error as Error).message);
    return finish();
  }
  const broken = brokenAt(entries, agentId);
  add("chain", broken === null, broken ? broken.reason : entries.length === 1 ? "The ledger's one entry recomputes to the hash it states." : entries.length ? `Every entry follows from the one before it, from entry 0 to entry ${entries.length - 1}.` : "The ledger has no entries yet.");
  if (broken) return finish();

  const headAt = (count: number) => (count === 0 ? zeroHash : entries[count - 1]?.hash);
  const prefixes = list.checkpoints.filter((c) => headAt(c.count) !== c.head || c.count > entries.length);
  add("checkpoint_history", prefixes.length === 0, prefixes.length ? `Checkpoint ${prefixes[0]!.n} names head ${prefixes[0]!.head} after ${plural(prefixes[0]!.count, "entry", "entries")}, which this export does not have.` : `Every one of the ${list.checkpoints.length} checkpoints names a head this export has.`);

  if (!list.latest) {
    add("checkpoint", false, "No checkpoint has been published for this ledger.");
  } else {
    const raw = canonical(list.latest);
    const result = checkCheckpoint(raw, { chainId: agent.chainId, identityRegistry: agent.identity, agentId, measurement: agent.runtime?.measurement ?? null, appId: agent.runtime?.appId ?? null });
    const doc = result.checkpoint;
    for (const c of result.checks) {
      if (c.name === "checkpoint_attested" && !c.ok && allowUnattested) unchecked.push({ ...c, detail: `${c.detail} Accepted because --allow-unattested was given.` });
      else checks.push(c);
    }
    unchecked.push(...result.open);
    if (doc) {
      checkpoint = { count: doc.count, head: doc.head, ledgerHead: doc.ledgerHead, at: doc.at, reason: doc.reason, type: doc.attestation.type };
      if (doc.skills) skillsCovered = doc.skills.count;
      add("checkpoint_head", doc.count <= entries.length && headAt(doc.count) === doc.head, `The latest checkpoint covers ${plural(doc.count, "entry", "entries")} and its head is the export's head after ${doc.count === 1 ? "it" : "them"}.`);
      if (entries.length > doc.count) unchecked.push({ name: "unattested_tail", ok: false, detail: `${plural(entries.length - doc.count, "entry", "entries")} after the latest checkpoint ${entries.length - doc.count === 1 ? "is" : "are"} not covered by an attested checkpoint yet.` });
      if (doc.attestation.type === "tdx" && doc.attestation.quote && result.checks.every((c) => c.ok)) {
        try {
          const verdict = await verifyQuote(doc.attestation.quote, pccsUrl);
          add("checkpoint_intel", verdict.ok, `Intel's collateral reports ${verdict.status} for the checkpoint's quote${verdict.reason ? `: ${verdict.reason}` : "."}`);
        } catch (error) {
          if (error instanceof CollateralError) unchecked.push({ name: "checkpoint_intel", ok: false, detail: `The checkpoint's quote was not checked against Intel's collateral: ${reasonOf(error)}` });
          else add("checkpoint_intel", false, `The checkpoint's quote could not be checked: ${reasonOf(error)}`);
        }
      }
    }
  }

  if (withSkills) {
    const latest = list.latest as Checkpoint | null;
    const since = await recordedSince({ get, base, agentId, list, allowUnattested, expected: { chainId: agent.chainId, identityRegistry: agent.identity, agentId, measurement: agent.runtime?.measurement ?? null, appId: agent.runtime?.appId ?? null } });
    skills = await checkSkills({ get, base, agentId, engagements: agent.engagements, engagementOf: (id) => readRegistry(reads, agent.registry).engagement(id), attested: latest?.format === CHECKPOINT_FORMAT ? (latest.skills ?? null) : null, covered: skillsCovered, since, add, unchecked });
  }

  const clients = new Map<number, PublicClient | null>([[agent.chainId, reads]]);
  const clientFor = (chainId: number) => {
    if (!clients.has(chainId)) {
      const urls = chainRpcs[chainId] ? [chainRpcs[chainId]!] : publicRpcs(chainId);
      clients.set(chainId, urls.length ? (createPublicClient({ transport: fallback(urls.map((url) => http(url))) }) as PublicClient) : null);
    }
    return clients.get(chainId)!;
  };
  // The agent's current wallet; its earlier wallets are read from the Identity Registry only when a payment needs them.
  const current = agent.wallet ? agent.wallet.toLowerCase() : null;
  let history: Promise<Set<string>> | null = null;
  const isAgent = async (from: Address) => {
    if (from.toLowerCase() === current) return true;
    history ??= walletHistory(reads, agent.identity, BigInt(agentId), fromBlock ?? (list.fromBlock ? BigInt(list.fromBlock) : 0n)).then((all) => new Set(all.map((w) => w.toLowerCase())));
    return (await history).has(from.toLowerCase());
  };

  const used = new Set<string>();
  const outcome = new Map<number, PublicEntry>();
  for (const e of entries) if (e.type === "settled" || e.type === "failed") outcome.set(e.ref, e);
  let pending = 0;
  let unreachable = 0;
  for (const e of entries) {
    if (e.type !== "authorized") continue;
    const end = outcome.get(e.seq);
    if (end?.type === "failed") continue;
    if (end?.type !== "settled") {
      pending++;
      continue;
    }
    const chain = clientFor(e.chainId);
    if (!chain) {
      unreachable++;
      continue;
    }
    const row = { seq: e.seq, kind: e.kind, label: e.label, payee: e.payee, chainId: e.chainId, asset: e.asset, amount: e.amount, tx: end.tx };
    try {
      payments.push({ ...row, ...(await matchTransfer(chain, end.tx, e, used, async (from) => (e.via ? from === e.via : e.kind === "float" || (await isAgent(from))))) });
    } catch (error) {
      // An RPC that does not answer says nothing about the ledger, so the check stops instead of failing the entry.
      const failed = rpcFailure(error);
      if (failed && e.chainId === agent.chainId) throw error;
      if (failed) throw new Unreached(`The RPC for chain ${e.chainId} at ${failed.origin} (${chainRpcs[e.chainId] ? "from --chain-rpc" : "its public endpoint"}) ${failed.how} while transaction ${end.tx} was read. Name another with --chain-rpc ${e.chainId}=<url>.`);
      payments.push({ ...row, ok: false, detail: `The transaction could not be read: ${reasonOf(error)}` });
    }
  }
  const bad = payments.filter((p) => !p.ok);
  add("transactions", bad.length === 0, bad.length ? `${bad.length} of ${payments.length} settled entries do not match a transaction. The first is entry ${bad[0]!.seq}: ${bad[0]!.detail}` : `Each of the ${payments.length} settled entries matches its transaction on chain.`);
  if (pending) unchecked.push({ name: "pending", ok: false, detail: pending === 1 ? "1 payment is not settled yet, so it has no transaction to check." : `${pending} payments are not settled yet, so they have no transaction to check.` });
  if (unreachable) unchecked.push({ name: "other_chains", ok: false, detail: `${unreachable} settled entries are on chains with no RPC given. Pass --chain-rpc <chainId>=<url>.` });
  if (entries.some((e) => e.type === "authorized" && e.via)) warnings.push("Some payments were made from the desk's card wallet named in each entry, which the desk publishes as one of its own wallets.");
  return finish();
}

/**
 * What a hire's terms name: a job's or a seat's catalog skills by version and hash, and a seat's own by name and hash.
 * Terms that keep the client's words private (`private`, v2) name a seat's own skills only in that private part.
 */
const termsSchema = z.object({
  product: z.enum(["job", "run", "seat"]),
  private: z.string().optional(),
  catalog: z.array(z.object({ id: z.string(), version: z.number(), skillVersion: z.string(), hash: z.string() })).optional(),
  uploads: z.array(z.object({ name: z.string(), hash: z.string() })).optional(),
});

/**
 * When the desk began recording skill loads: the time of a checkpoint that states an empty skill chain, the first the
 * desk lists, read from that checkpoint once it verifies. A chain is empty only before its first load, so no hire before
 * that time can have a line; the desk cannot move the time past its first load by leaving checkpoints out of its list.
 * Null without one that verifies, and every hire is then judged as any other.
 */
async function recordedSince({ get, base, agentId, list, allowUnattested, expected }: { get: Fetch; base: string; agentId: string; list: z.infer<typeof checkpointsSchema>; allowUnattested: boolean; expected: Parameters<typeof checkCheckpoint>[1] }): Promise<number | null> {
  const empty = list.checkpoints.filter((c) => c.skills?.count === 0).sort((a, b) => a.n - b.n)[0];
  if (!empty) return null;
  try {
    const { checkpoint, checks } = checkCheckpoint(await fetchText(get, `${base}/agents/${agentId}/checkpoints/${empty.n}.json`, "The checkpoint"), expected);
    const failed = checks.filter((c) => !c.ok && !(c.name === "checkpoint_attested" && allowUnattested));
    return checkpoint?.skills?.count === 0 && checkpoint.skills.head === zeroHash && failed.length === 0 ? checkpoint.at : null;
  } catch (error) {
    if (error instanceof Unreached) throw error;
    return null;
  }
}

/**
 * Reads terms by their hash. One request per hire meets the desk's per-address limit on a long list of hires: each
 * refusal is waited out as its Retry-After says, up to TERMS_PATIENCE seconds in all, and after that it is thrown.
 */
function patientTerms(get: Fetch, base: string) {
  let waited = 0;
  return async (hash: Hash): Promise<string> => {
    for (;;) {
      try {
        return await fetchText(get, `${base}/v1/terms/${hash}`, "The terms");
      } catch (error) {
        const wait = error instanceof Answered && error.status === 429 ? error.retryAfter : null;
        if (wait === null || waited + wait > TERMS_PATIENCE) throw error;
        waited += wait;
        await new Promise((resolve) => setTimeout(resolve, wait * 1000));
      }
    }
  };
}

/**
 * For each hire, compares the skills its terms name with the skill chain's lines for it. The terms are read from the
 * desk by the hash the engagement holds on chain and must hash to it. A skill is checked when a line covered by the
 * latest checkpoint records it at the hash its terms name, mismatched when a line records it at another hash or records
 * a skill its terms do not name, and unchecked, with the reason, otherwise. A run's terms name no skills.
 */
async function checkSkills({ get, base, agentId, engagements: named, engagementOf, attested, covered, since, add, unchecked }: {
  get: Fetch;
  base: string;
  agentId: string;
  engagements: Verification["engagements"];
  /** Reads an engagement that names another agent: a team's, under its first seat, whose terms may list this agent. */
  engagementOf: (id: bigint) => Promise<Engagement>;
  /** The skill chain's length and head the latest checkpoint attests; null when it is a v1 checkpoint, or there is none. */
  attested: { count: number; head: Hash } | null;
  covered: number;
  /** When a verified checkpoint stated an empty skill chain: loads before then are not on the chain. */
  since: number | null;
  add: (name: string, ok: boolean, detail: string) => void;
  unchecked: Check[];
}): Promise<SkillCheck[]> {
  let lines: SkillLine[];
  try {
    lines = parseSkillExport(await fetchLines(get, `${base}/agents/${agentId}/skills.jsonl`, "The skill chain"));
  } catch (error) {
    if (error instanceof Unreached) throw error;
    if (error instanceof Answered && error.status === 404) unchecked.push({ name: "skills", ok: false, detail: "The desk publishes no skill chain for this agent, so no hire's skills were checked." });
    else add("skills_chain", false, `The skill chain could not be read: ${reasonOf(error)}`);
    return [];
  }
  const broken = skillsBrokenAt(lines, agentId);
  add("skills_chain", broken === null, broken ? broken.reason : lines.length === 1 ? "The chain's one skill line recomputes to the hash it states." : lines.length ? `Every skill line follows from the one before it, from line 0 to line ${lines.length - 1}.` : "No hire has loaded a skill its terms name yet.");
  if (broken) return [];
  if (attested) {
    const head = attested.count === 0 ? zeroHash : lines[attested.count - 1]?.hash;
    add("skills_head", attested.count <= lines.length && head === attested.head, `The latest checkpoint covers ${plural(attested.count, "skill line")} and its skill head is the chain's after ${attested.count === 1 ? "it" : "them"}.`);
    if (lines.length > attested.count) unchecked.push({ name: "skills_unattested_tail", ok: false, detail: `${plural(lines.length - attested.count, "skill line")} after the latest checkpoint ${lines.length - attested.count === 1 ? "is" : "are"} not covered by an attested checkpoint yet.` });
  } else {
    unchecked.push({ name: "skills_checkpoint", ok: false, detail: "No checkpoint over the skill chain has been published yet: the latest is a v1 checkpoint, from before skill loads were attested, or there is none." });
  }

  const results: SkillCheck[] = [];
  const result = (line: Pick<SkillLine, "engagement" | "kind" | "name" | "skillHash">, status: SkillCheck["status"], detail: string) => results.push({ engagement: line.engagement, kind: line.kind, name: line.name, skillHash: line.skillHash, status, detail });
  const badTerms: string[] = [];
  const unread: string[] = [];
  const limited: string[] = [];
  // The hires left when the desk keeps refusing past TERMS_PATIENCE are said to be unchecked.
  const termsOf = patientTerms(get, base);
  // A seat hired in a team works under the team's engagement, which names the team's first seat: whether it is this
  // agent's hire is read from the engagement's terms.
  const engagements = [...named];
  const strays = new Set(lines.map((l) => l.engagement).filter((id) => !named.some((e) => e.id === id)));
  for (const id of strays) {
    const e = await engagementOf(BigInt(id)).catch((error: unknown) => (reverted(error) ? null : Promise.reject(error)));
    if (e) engagements.push({ id, client: e.client, provider: e.provider, start: Number(e.start), end: e.end === 0n ? null : Number(e.end), openedAt: Number(e.openedAt), active: false, ended: false, termsHash: e.termsHash });
    else for (const l of lines) if (l.engagement === id) result(l, "mismatched", `Line ${l.n} records a load for engagement ${id}, which is not on the registry.`);
  }
  for (const e of engagements) {
    let text: string;
    let termsHash = e.termsHash;
    try {
      text = await termsOf(e.termsHash);
      const team = keccak256(stringToBytes(text)) === e.termsHash.toLowerCase() ? teamIn(text) : null;
      const seat = team?.seats.find((s) => s.agentId === agentId);
      if (strays.has(e.id) && !seat) {
        for (const l of lines) if (l.engagement === e.id) result(l, "mismatched", `Line ${l.n} records a load for engagement ${e.id}, which is not one of this agent's hires.`);
        continue;
      }
      if (seat) {
        termsHash = seat.termsHash as Hash;
        text = await termsOf(termsHash);
      }
    } catch (error) {
      if (error instanceof Unreached) throw error;
      (error instanceof Answered && error.status === 429 ? limited : unread).push(e.id);
      continue;
    }
    if (keccak256(stringToBytes(text)) !== termsHash.toLowerCase()) {
      badTerms.push(e.id);
      continue;
    }
    let parsed: ReturnType<typeof termsSchema.safeParse>;
    try {
      parsed = termsSchema.safeParse(JSON.parse(text));
    } catch {
      unread.push(e.id);
      continue;
    }
    if (!parsed.success) {
      unread.push(e.id);
      continue;
    }
    if (parsed.data.product === "run") continue;
    const terms = parsed.data;
    if (terms.product === "job" && !terms.catalog) {
      unread.push(e.id);
      continue;
    }
    const named = [...(terms.catalog ?? []).map((p) => ({ kind: "catalog" as const, name: p.id, skillHash: p.hash.toLowerCase() as Hash })), ...(terms.uploads ?? []).map((u) => ({ kind: "upload" as const, name: u.name, skillHash: u.hash.toLowerCase() as Hash }))];
    const mine = lines.filter((l) => l.engagement === e.id);
    for (const want of named) {
      const same = mine.filter((l) => l.kind === want.kind && l.name === want.name);
      const exact = same.find((l) => l.skillHash === want.skillHash);
      const hire = { engagement: e.id, ...want };
      if (exact) result(hire, exact.n < covered ? "checked" : "unchecked", exact.n < covered ? `Line ${exact.n} records it loaded at the hash its terms name, and the latest checkpoint covers it.` : `Line ${exact.n} records it at the hash its terms name, after the latest checkpoint, so no checkpoint covers it yet.`);
      else if (same.length) result(hire, "mismatched", `Line ${same[0]!.n} records it at ${same[0]!.skillHash}, and the terms name ${want.skillHash}.`);
      else if (since !== null && e.openedAt < since) result(hire, "unchecked", `The hire began before this desk recorded skill loads, from ${time(since)}, so a load before then is not on the chain.`);
      else if (terms.product === "job" && mine.length) result(hire, "mismatched", "The job loaded other skills its terms name without this one, and a job works only with every one of them.");
      else if (terms.product === "job" && e.ended) result(hire, "not run", "The job ended without loading the skills its terms name, so it did no work: a job works only with every skill its terms name.");
      else if (terms.product === "seat" && (mine.length || e.ended)) result(hire, "not loaded", mine.length ? "No load in the month used it at the hash its terms name: its client changed or removed it." : "The month ended without loading it at the hash its terms name: no task ran in it, or its client changed or removed it first.");
      else result(hire, "unchecked", terms.product === "seat" ? "No line records it yet: the seat has run no task in this month." : "No line records it yet: the job has not started its work.");
    }
    for (const l of mine) {
      if (named.some((n) => n.kind === l.kind && n.name === l.name)) continue;
      if (l.kind === "upload" && terms.private) result(l, "unchecked", `Line ${l.n} records a seat's own skill by its hash. This hire's terms keep its own skills private, so only its client can match the line to the skills it signed for.`);
      else result(l, "mismatched", `Line ${l.n} records ${l.kind === "catalog" ? "the catalog skill" : "a seat's own skill"} ${l.name} for this hire, which its terms do not name.`);
    }
  }

  add("skills_terms", badTerms.length === 0, badTerms.length ? `The terms the desk serves for ${plural(badTerms.length, "engagement")} (${badTerms.join(", ")}) do not hash to the termsHash on chain.` : `The terms read for each hire hash to the termsHash its engagement holds on chain.`);
  const wrong = results.filter((r) => r.status === "mismatched");
  add("skills_loaded", wrong.length === 0, wrong.length ? `${plural(wrong.length, "skill")} on the chain ${wrong.length === 1 ? "does" : "do"} not match ${wrong.length === 1 ? "its" : "their"} hire's terms. The first: ${wrong[0]!.detail}` : `Every line records a skill its hire's terms name, at the hash they name.`);
  const open = results.filter((r) => r.status === "unchecked").length;
  if (open) unchecked.push({ name: "skills_unchecked", ok: false, detail: `${plural(open, "skill")} the hires' terms name ${open === 1 ? "is" : "are"} not checked; the Skills list below says why for each.` });
  if (limited.length) unchecked.push({ name: "skills_terms_limited", ok: false, detail: `The desk kept asking to wait before serving more terms, past the ${TERMS_PATIENCE} seconds this check waits in all, so the skills of ${plural(limited.length, "hire")} were not checked. Run verify ledger again in a few minutes.` });
  if (unread.length) unchecked.push({ name: "skills_terms_unread", ok: false, detail: `The skills of ${plural(unread.length, "hire")} (${unread.join(", ")}) were not checked: the desk serves no terms for ${unread.length === 1 ? "it" : "them"} that read as a hire's terms, or ${unread.length === 1 ? "its terms are" : "their terms are"} from before jobs named their skills.` });
  return results;
}

/** The public endpoints known for a chain other than the registry's, or none. */
function publicRpcs(chainId: number): string[] {
  try {
    return [...(chainRegistry().chains.get(chainId)?.rpc ?? [])];
  } catch {
    return [];
  }
}

/** Wallets the agent had: every agentWallet value its Identity Registry events set from `fromBlock` on. */
async function walletHistory(reads: PublicClient, identity: Address, agentId: bigint, fromBlock: bigint): Promise<Address[]> {
  const head = await reads.getBlockNumber();
  const out: Address[] = [];
  await ranges().walk(fromBlock, head, (from, to) => reads.getLogs({ address: identity, event: metadataSetEvent, args: { agentId, indexedMetadataKey: "agentWallet" }, fromBlock: from, toBlock: to, strict: true }), (_f, _t, logs) => {
    for (const log of logs) if (log.args.metadataValue.length === 42) out.push(getAddress(log.args.metadataValue));
  });
  return out;
}

/**
 * The movement an entry records, in its transaction: an ERC-20 Transfer of exactly the amount to the payee from a
 * sender `allowed` accepts (the agent's wallet, the card wallet the entry names, or anyone for float the agent
 * received), or the transaction's own value for ETH. Each log counts for one entry only.
 */
async function matchTransfer(reads: PublicClient, tx: Hash, e: Extract<PublicEntry, { type: "authorized" }>, used: Set<string>, allowed: (from: Address) => Promise<boolean>): Promise<{ ok: boolean; detail: string }> {
  const receipt = await reads.getTransactionReceipt({ hash: tx });
  if (receipt.status !== "success") return { ok: false, detail: `Transaction ${tx} reverted.` };
  if (e.asset === zeroAddress) {
    const sent = await reads.getTransaction({ hash: tx });
    const key = `${tx}:native`;
    const ok = !used.has(key) && sent.to !== null && getAddress(sent.to) === e.payee && sent.value === BigInt(e.amount) && (await allowed(getAddress(sent.from)));
    if (ok) used.add(key);
    return { ok, detail: ok ? `${tx} sent ${e.amount} wei from ${getAddress(sent.from)} to ${e.payee}.` : `${tx} does not send ${e.amount} wei from the agent to ${e.payee}.` };
  }
  let wrongSender: Address | null = null;
  for (const log of receipt.logs) {
    if (getAddress(log.address) !== e.asset || log.topics[0] !== TRANSFER_TOPIC || log.topics.length !== 3) continue;
    const from = getAddress(`0x${log.topics[1]!.slice(26)}`);
    const to = getAddress(`0x${log.topics[2]!.slice(26)}`);
    const key = `${tx}:${log.logIndex}`;
    if (used.has(key) || to !== e.payee || BigInt(log.data) !== BigInt(e.amount)) continue;
    if (!(await allowed(from))) {
      wrongSender = from;
      continue;
    }
    used.add(key);
    return { ok: true, detail: `${tx} moved ${e.amount} of ${e.asset} from ${from} to ${e.payee}.` };
  }
  return { ok: false, detail: wrongSender ? `${tx} moved ${e.amount} to ${e.payee} from ${wrongSender}, which is not the agent's wallet.` : `${tx} has no transfer of ${e.amount} of ${e.asset} to ${e.payee}.` };
}

function settledOf(entries: readonly PublicEntry[]): LedgerVerification["settled"] {
  const settled = new Set(entries.filter((e) => e.type === "settled").map((e) => (e as { ref: number }).ref));
  return entries
    .filter((e): e is Extract<PublicEntry, { type: "authorized" }> => e.type === "authorized" && settled.has(e.seq))
    .map((e) => ({ kind: e.kind, status: "settled" as const, label: e.label, client: e.client, chainId: e.chainId, asset: e.asset, amount: e.amount }));
}

function totalsOf(settled: LedgerVerification["settled"], label: Mark): Amount[] {
  const sums = new Map<string, bigint>();
  for (const p of settled) if (p.kind === "payment" && p.label === label) sums.set(`${p.chainId}:${p.asset}`, (sums.get(`${p.chainId}:${p.asset}`) ?? 0n) + BigInt(p.amount));
  return [...sums].map(([key, amount]) => {
    const [chainId, asset] = key.split(":");
    return { chainId: Number(chainId), asset: asset as Address, amount: amount.toString() };
  });
}

const ledgerAmount = (a: Amount) => {
  const unit = unitOf(a.asset);
  return `${unit ? format(BigInt(a.amount), unit) : `${a.amount} units of ${a.asset}`} on chain ${a.chainId}`;
};

export function ledgerReport(v: LedgerVerification): string {
  const out = [
    `Ledger of agent ${v.agentId} on chain ${v.chainId}`,
    "",
    line("Entries", String(v.entries)),
    line("Head", v.head),
    line("Checkpoint", v.checkpoint ? `${plural(v.checkpoint.count, "entry", "entries")}, ${v.checkpoint.type === "tdx" ? "attested" : "not attested"}, made ${time(v.checkpoint.at)}` : null),
    line("Agent", v.agent.ok ? (v.agent.verified ? "runtime evidence verified" : `runtime evidence passed, ${plural(v.agent.unchecked.length, "item")} not checked`) : `runtime evidence failed: ${v.agent.failures.join(", ")}`),
  ];
  out.push(...checkLines(v.checks, v.unchecked));
  if (v.skills.length) {
    out.push("", `Skills the hires' terms name (${v.skills.length})`);
    for (const s of v.skills) out.push(`  ${s.status.padEnd(10)} #${s.engagement.padEnd(6)} ${s.kind.padEnd(7)} ${s.name}  ${s.skillHash}`, ...(s.status === "checked" ? [] : [`             ${s.detail}`]));
  }
  if (v.payments.length) {
    out.push("", `Settled entries (${v.payments.length})`);
    for (const p of v.payments) out.push(`  ${p.ok ? "ok  " : "FAIL"}  #${String(p.seq).padEnd(5)} ${(p.label ?? p.kind).padEnd(13)} ${p.amount.padStart(14)}  ${p.payee}  ${p.tx}`);
  }
  out.push("", "Totals of settled purchases, by label (never added together)");
  for (const label of MARKS) out.push(`  ${label.padEnd(13)} ${v.totals[label].length ? v.totals[label].map(ledgerAmount).join("; ") : "none"}`);
  if (v.warnings.length) out.push("", ...v.warnings.map((w) => `Warning: ${w}`));
  out.push("", verdictLine(v));
  return out.join("\n");
}

const hireSchema = z.object({
  engagementId: z.string(),
  agentId: z.string(),
  agentWallet: z.string(),
  client: z.string(),
  provider: z.string(),
  product: z.enum(["job", "run", "seat"]),
  openedAt: z.number(),
  price: z.object({ chainId: z.number(), asset: z.string(), amount: z.string() }),
  payment: z.object({ payer: z.string(), amount: z.string(), tx: z.string(), bundle: z.object({ id: z.string(), part: z.number().int(), amount: z.string().optional(), parts: z.array(z.string()).optional() }).optional() }).nullable(),
  moves: z.array(z.object({ kind: z.enum(["release", "refund"]), to: z.string(), amount: z.string(), tx: z.string() })),
  job: z.object({ id: z.string(), outcome: z.string().nullable(), refund: z.object({ amount: z.string().regex(/^\d+$/), tx: z.string().nullable() }).optional() }).nullable(),
});

const hiresSchema = z.object({
  bundles: z.array(z.object({ id: z.string(), amount: z.string(), parts: z.array(z.string()) })).default([]),
  hires: z.array(hireSchema),
});

export interface FigureCheck {
  id: string;
  title: string;
  published: unknown;
  recomputed: unknown;
  display: string;
  ok: boolean;
}

export interface NumbersVerification {
  ok: boolean;
  verified: boolean;
  asOf: number;
  checks: Check[];
  unchecked: Check[];
  figures: FigureCheck[];
  ledgers: { agentId: string; ok: boolean; verified: boolean; failures: string[] }[];
  failures: string[];
  warnings: string[];
  report: string;
}

const openedEvent = engagementRegistryAbi.find((item) => item.type === "event" && item.name === "EngagementOpened") as Extract<(typeof engagementRegistryAbi)[number], { type: "event"; name: "EngagementOpened" }>;

/**
 * Where the registry's history has to be read from: `from`, or the block engagement 1 was opened in when that is
 * earlier. Engagements are numbered from 1 as they are opened, so no hire can sit before it, whatever block the desk
 * says it reads from.
 */
async function historyStart(reads: PublicClient, registry: Address, from: bigint): Promise<bigint> {
  const first = await readRegistry(reads, registry).engagement(1n).catch((error: unknown) => (reverted(error) ? null : Promise.reject(error)));
  if (!first || first.openedAt > (await reads.getBlock({ blockNumber: from })).timestamp) return from;
  return blockAt(reads, first.openedAt);
}

/**
 * Recomputes every public number from Robinhood Chain and the public exports and compares it with what the desk
 * publishes. Hires come from the Engagement Registry's events and must match the hires export one for one; each x402
 * payment and each till movement is looked up on chain, and every outflow of the till must be one the export lists;
 * jobs are read from Shipped's job registry; label totals come from the agents' ledgers, each checked as
 * `verify ledger` does. The figures are then computed with the same function the desk uses.
 */
export async function verifyNumbers({ registry: pinned, rpc, reads: given, desk = DEFAULT_DESK, allowUnattested = false, pccsUrl, pins, maxAgeDays, chainRpcs, fetch: get = globalThis.fetch, fetchEvidence, verifyQuote = verifyQuoteOnline, jobOf }: {
  registry?: Address;
  rpc?: string;
  reads?: PublicClient;
  desk?: string;
  allowUnattested?: boolean;
  pccsUrl?: string;
  pins?: Pins;
  maxAgeDays?: number;
  chainRpcs?: Record<number, string>;
  fetch?: Fetch;
  fetchEvidence?: FetchEvidence;
  verifyQuote?: VerifyQuote;
  jobOf?: JobOf;
}): Promise<NumbersVerification> {
  const reads = given ?? connect({ rpc }).reads;
  const base = desk.replace(/\/$/, "");
  const checks: Check[] = [];
  const unchecked: Check[] = [];
  const warnings: string[] = [];
  const add = (name: string, ok: boolean, detail: string) => checks.push({ name, ok, detail });
  const results: NumbersVerification["figures"] = [];
  const ledgers: NumbersVerification["ledgers"] = [];
  let asOf = 0;
  const finish = (): NumbersVerification => {
    const failures = checks.filter((c) => !c.ok).map((c) => c.name);
    const v: NumbersVerification = { ok: failures.length === 0, verified: failures.length === 0 && unchecked.length === 0, asOf, checks, unchecked, figures: results, ledgers, failures, warnings, report: "" };
    return { ...v, report: numbersReport(v) };
  };

  let doc: NumbersDocument;
  let hires: Hire[];
  let bundled: BundlePayment[];
  try {
    doc = JSON.parse(await fetchText(get, `${base}/numbers.json`, "The numbers")) as NumbersDocument;
    // v2 lists each bundle's payment once. A desk from before it answers v1, where each seat of a bundle carries it.
    const path = `${doc.hires}${doc.hires.includes("?") ? "&" : "?"}format=v2`;
    ({ hires, bundles: bundled } = hiresSchema.parse(JSON.parse(await fetchText(get, `${base}${path}`, "The hires export", EXPORT_LIMITS))) as HireList);
  } catch (error) {
    if (error instanceof Unreached) throw error;
    add("exports", false, `The numbers or the hires export could not be downloaded: ${reasonOf(error)}`);
    return finish();
  }
  asOf = doc.asOf;
  const registry = getAddress(pinned ?? doc.registry);
  if (pinned && getAddress(doc.registry) !== registry) add("registry", false, `The desk computes its numbers from registry ${doc.registry}, not ${registry}.`);
  const chainId = await reads.getChainId();
  add("chain", chainId === doc.chainId, `The RPC serves chain ${chainId}; the numbers are for chain ${doc.chainId}.`);
  const providers = new Set(doc.providers.map((p) => p.toLowerCase()));
  const head = await reads.getBlockNumber();
  const stated = BigInt(doc.fromBlock);
  const fromBlock = await historyStart(reads, registry, stated < head ? stated : head);

  // Every engagement these providers opened, from the registry's own events.
  const opened: { id: string; agentId: string; client: Address; provider: Address; termsHash: Hash }[] = [];
  await ranges().walk(fromBlock, head, (from, to) => reads.getLogs({ address: registry, event: openedEvent, fromBlock: from, toBlock: to, strict: true }), (_f, _t, logs) => {
    for (const { args: a } of logs) if (providers.has(a.provider.toLowerCase())) opened.push({ id: a.engagementId.toString(), agentId: a.agentId.toString(), client: getAddress(a.client), provider: getAddress(a.provider), termsHash: a.termsHash });
  });
  const listed = Map.groupBy(hires, (h) => h.engagementId);
  const missing = opened.filter((e) => !listed.has(e.id));
  // One engagement is one hire, unless its terms are a team's: then it is one hire for each seat those terms name. Only
  // seats are hired in teams, so only a seat's terms are read.
  const termsOf = patientTerms(get, base);
  const unread: string[] = [];
  const agentsOf = async (e: (typeof opened)[number], list: Hire[]): Promise<string[]> => {
    if (list.every((h) => h.product !== "seat")) return [e.agentId];
    let text: string;
    try {
      text = await termsOf(e.termsHash);
    } catch (error) {
      if (error instanceof Unreached) throw error;
      unread.push(e.id);
      return list.length === 1 ? [e.agentId] : list.map((h) => h.agentId);
    }
    const team = keccak256(stringToBytes(text)) === e.termsHash.toLowerCase() ? teamIn(text) : null;
    return team && team.agentId === e.agentId ? team.seats.map((s) => s.agentId) : [e.agentId];
  };
  const wrong: typeof opened = [];
  for (const e of opened) {
    const list = listed.get(e.id);
    if (!list) continue;
    const same = list.every((h) => getAddress(h.client) === e.client && getAddress(h.provider) === e.provider);
    if (!same || canonical(list.map((h) => h.agentId).sort()) !== canonical([...(await agentsOf(e, list))].sort())) wrong.push(e);
  }
  const extra = hires.filter((h) => !opened.some((e) => e.id === h.engagementId));
  add(
    "hires_complete",
    missing.length + wrong.length + extra.length === 0,
    missing.length ? `Engagement ${missing[0]!.id} is on chain and not in the hires export.` : wrong.length ? `Engagement ${wrong[0]!.id} in the hires export differs from the chain.` : extra.length ? `Hire ${extra[0]!.engagementId} is not an engagement these providers opened on chain.` : hires.length === opened.length ? `The ${hires.length} hires are exactly the ${opened.length} engagements these providers opened on chain.` : `The ${hires.length} hires are exactly the ones in the ${opened.length} engagements these providers opened on chain, each seat of a team counted.`,
  );

  if (unread.length) unchecked.push({ name: "hires_terms", ok: false, detail: `The terms of ${plural(unread.length, "seat engagement")} could not be read, the first engagement ${unread[0]}, so whether ${unread.length === 1 ? "it covers" : "they cover"} a team was not checked.` });

  const till = doc.till ? getAddress(doc.till) : null;
  const confirmed: Hire[] = [];
  const problems: string[] = [];
  const transfers = async (tx: Hash) => (await reads.getTransactionReceipt({ hash: tx })).logs.filter((l) => l.topics[0] === TRANSFER_TOPIC && l.topics.length === 3);
  const logKey = (l: { transactionHash: Hash; logIndex: number }) => `${l.transactionHash.toLowerCase()}:${l.logIndex}`;
  // A transfer log backs one payment or one move at most, as in verify ledger, so one transfer cannot pay for two hires.
  // The one exception is a bundle's payment: one transfer for the whole bundle backs every seat's part of it, once the
  // parts add up to it.
  const used = new Set<string>();
  const payments = new Map(bundled.map((b) => [b.id, b]));
  const bundles = new Map<string, { tx: string; payer: string; client: string; claimed: Set<number> }>();
  for (const hire of hires) {
    if (hire.product === "job" || !hire.payment) {
      confirmed.push(hire);
      continue;
    }
    const taken = new Set<string>();
    const take = async (tx: Hash, from: Address, to: Address, amount: string, what: string) => {
      const matching = (await transfers(tx)).filter((l) => getAddress(l.address) === getAddress(hire.price.asset) && getAddress(`0x${l.topics[1]!.slice(26)}`) === getAddress(from) && getAddress(`0x${l.topics[2]!.slice(26)}`) === getAddress(to) && BigInt(l.data) === BigInt(amount));
      const free = matching.find((l) => !used.has(logKey(l)) && !taken.has(logKey(l)));
      if (!free) throw new Error(matching.length ? `${tx} moves ${what}, and that transfer already backs another hire in the export` : `${tx} does not move ${what}`);
      taken.add(logKey(free));
    };
    try {
      if (!till) throw new Error("the numbers name no till");
      const claim = hire.payment.bundle;
      if (claim) {
        const inline = claim as typeof claim & Partial<BundlePayment>;
        const bundle = payments.get(claim.id) ?? (inline.amount !== undefined && inline.parts ? { id: claim.id, amount: inline.amount, parts: inline.parts } : undefined);
        if (!bundle) throw new Error(`the export lists no payment for its bundle ${claim.id}`);
        const sum = bundle.parts.reduce((total, part) => total + BigInt(part), 0n);
        if (sum !== BigInt(bundle.amount)) throw new Error(`its bundle ${bundle.id}'s parts come to ${sum}, not the ${bundle.amount} it was paid`);
        // Each seat claims its own part, by its place, once, at exactly that part's amount, and every seat of a bundle
        // is one client's: two seats cannot both claim one part, nor split the payment otherwise than it was paid.
        if (bundle.parts[claim.part] === undefined) throw new Error(`its part ${claim.part} is not one of bundle ${bundle.id}'s ${bundle.parts.length}`);
        if (bundle.parts[claim.part] !== hire.payment.amount) throw new Error(`it claims ${hire.payment.amount} as part ${claim.part} of bundle ${bundle.id}, which is ${bundle.parts[claim.part]}`);
        const seen = bundles.get(bundle.id);
        const as = { tx: hire.payment.tx.toLowerCase(), payer: getAddress(hire.payment.payer), client: getAddress(hire.client) };
        if (seen && (seen.tx !== as.tx || seen.payer !== as.payer || seen.client !== as.client)) throw new Error(`its bundle ${bundle.id} is listed differently by another hire, or for another client`);
        if (seen?.claimed.has(claim.part)) throw new Error(`part ${claim.part} of bundle ${bundle.id} is claimed by another hire too`);
        if (!seen) await take(hire.payment.tx, hire.payment.payer, till, bundle.amount, `${bundle.amount} from ${hire.payment.payer} to the till for bundle ${bundle.id}`);
        bundles.set(bundle.id, { ...as, claimed: (seen?.claimed ?? new Set<number>()).add(claim.part) });
      } else await take(hire.payment.tx, hire.payment.payer, till, hire.payment.amount, `${hire.payment.amount} from ${hire.payment.payer} to the till`);
      for (const m of hire.moves) {
        await take(m.tx, till, m.to, m.amount, `${m.amount} from the till to ${m.to}`);
        if (m.kind === "refund" && getAddress(m.to) !== getAddress(hire.payment.payer)) throw new Error(`refund ${m.tx} goes to ${m.to}, not the payer`);
      }
      for (const key of taken) used.add(key);
      confirmed.push(hire);
    } catch (error) {
      problems.push(`hire ${hire.engagementId} (${reasonOf(error)})`);
      confirmed.push({ ...hire, payment: null, moves: [] });
    }
  }
  add("payments", problems.length === 0, problems.length ? `${problems.length} hires' payments do not match the chain. The first is ${problems[0]}.` : `Every x402 payment and till movement in the export is on chain as listed.`);

  if (till) {
    const assets = [...new Set(hires.filter((h) => h.payment).map((h) => getAddress(h.price.asset)))];
    const unlisted: string[] = [];
    for (const asset of assets) {
      await ranges().walk(fromBlock, head, (from, to) => reads.getLogs({ address: asset, event: transferEvent, args: { from: till }, fromBlock: from, toBlock: to, strict: true }), (_f, _t, logs) => {
        for (const log of logs) if (!used.has(logKey(log))) unlisted.push(`${log.transactionHash} sent ${log.args.value} to ${log.args.to}`);
      });
    }
    add("till_complete", unlisted.length === 0, unlisted.length ? `The till moved money the hires export does not list: ${unlisted[0]}.` : "Every transfer out of the till is a refund or a release the export lists.");
  }

  const readJob = jobOf ?? deedJobs(reads);
  const jobs = new Map<string, JobFacts | null>();
  const jobProblems: string[] = [];
  // A job's creator is the wallet the agent had when it opened the job, which a rotation may since have replaced.
  const identity = hires.some((h) => h.job) ? getAddress(await readRegistry(reads, registry).identity()) : null;
  const walletsOf = new Map<string, Promise<Set<string>>>();
  const wallets = (hire: Hire) => {
    if (!walletsOf.has(hire.agentId)) walletsOf.set(hire.agentId, walletHistory(reads, identity!, BigInt(hire.agentId), fromBlock).then((all) => new Set([...all, hire.agentWallet].map((w) => w.toLowerCase()))));
    return walletsOf.get(hire.agentId)!;
  };
  for (const hire of hires) {
    if (!hire.job) {
      if (hire.product === "job") warnings.push(`Hire ${hire.engagementId} is a job with no Shipped job named, so it counts toward no figure.`);
      continue;
    }
    try {
      const facts = await readJob(hire.job.id);
      if (!facts) throw new Error("no such job on Shipped");
      if (facts.client !== getAddress(hire.client)) throw new Error(`its client is ${facts.client}`);
      if (!(await wallets(hire)).has(facts.worker.toLowerCase())) throw new Error(`its creator is ${facts.worker}, which was never agent ${hire.agentId}'s wallet`);
      const { refund } = hire.job;
      if (refund?.tx) {
        const { asset } = hire.price;
        const sent = (await transfers(refund.tx)).find((l) => !used.has(logKey(l)) && getAddress(l.address) === getAddress(asset) && getAddress(`0x${l.topics[1]!.slice(26)}`) === facts.worker && getAddress(`0x${l.topics[2]!.slice(26)}`) === facts.client && BigInt(l.data) === BigInt(refund.amount));
        if (!sent) throw new Error(`${refund.tx} does not move the ${refund.amount} it paid back for failed parts`);
        used.add(logKey(sent));
      } else if (refund) warnings.push(`Hire ${hire.engagementId} lists ${refund.amount} paid back for failed parts with no transaction. It is taken off the fees as listed.`);
      jobs.set(hire.job.id, facts);
    } catch (error) {
      jobProblems.push(`job ${hire.job.id} of hire ${hire.engagementId} (${reasonOf(error)})`);
      jobs.set(hire.job.id, null);
    }
  }
  if (hires.some((h) => h.job)) add("jobs", jobProblems.length === 0, jobProblems.length ? `${plural(jobProblems.length, "job")} ${jobProblems.length === 1 ? "does" : "do"} not match Shipped's job registry. The first is ${jobProblems[0]}.` : "Every job is on Shipped's job registry with the hire's agent as its creator and the hire's client as the one refunded.");

  // Purchases are made on hires, so every hired agent's ledger has to be there.
  const agents = new Set([...opened, ...hires].map((e) => e.agentId));
  const published = new Set(doc.ledgers.map((l) => l.agentId));
  const unpublished = [...agents].filter((a) => !published.has(a));
  add("ledgers_complete", unpublished.length === 0, unpublished.length ? `Agent ${unpublished[0]} was hired and has no published ledger.` : `A ledger is published for each of the ${agents.size} hired agents.`);
  const settled: LedgerVerification["settled"] = [];
  const derived: ShippedWallet[] = [...doc.providers.map((address) => ({ address: getAddress(address), role: "desk" as const })), ...(till ? [{ address: till, role: "till" as const }] : [])];
  for (const { agentId } of doc.ledgers) {
    const v = await verifyLedger({ agentId, registry, reads, desk, allowUnattested, pccsUrl, pins, maxAgeDays, chainRpcs, fromBlock, fetch: get, fetchEvidence, verifyQuote, skills: false });
    ledgers.push({ agentId, ok: v.ok, verified: v.verified, failures: v.failures });
    if (v.agent.wallet) derived.push({ address: v.agent.wallet, role: "agent" });
    if (v.ok) settled.push(...v.settled);
  }
  const failedLedgers = ledgers.filter((l) => !l.ok);
  add("ledgers", failedLedgers.length === 0, failedLedgers.length ? `The ledger of agent ${failedLedgers[0]!.agentId} failed (${failedLedgers[0]!.failures.join(", ")}); its payments count toward nothing here.` : `Every published ledger passed its checks.`);
  const unverified = ledgers.filter((l) => l.ok && !l.verified).length;
  if (unverified) unchecked.push({ name: "ledgers_unchecked", ok: false, detail: `${unverified} ledgers passed with items not checked. Run verify ledger <agentId> to see them.` });
  for (const hire of hires) derived.push({ address: getAddress(hire.agentWallet), role: "agent" });

  const known = new Set(doc.excluded.map((w) => w.address.toLowerCase()));
  const added = derived.filter((w) => w.address !== zeroAddress && !known.has(w.address.toLowerCase()));
  if (added.length) warnings.push(`The published list of Shipped's wallets leaves out ${added.map((w) => w.address).join(", ")}; they are left out of the recomputed figures too.`);
  const excluded = [...doc.excluded, ...added];

  const recomputed = figures({ hires: confirmed, jobs, payments: settled, excluded });
  for (const mine of recomputed) {
    const theirs = doc.figures.filter((f) => f.id === mine.id);
    const wrong = theirs.find((f) => canonical(f.value) !== canonical(mine.value));
    const misshown = wrong ? undefined : theirs.find((f) => f.display !== mine.display);
    const ok = theirs.length > 0 && !wrong && !misshown;
    results.push({ id: mine.id, title: mine.title, published: theirs[0]?.value ?? null, recomputed: mine.value, display: theirs[0]?.display ?? "", ok });
    add(`figure_${mine.id}`, ok, ok ? `${mine.title}: ${theirs[0]!.display}` : misshown ? `${mine.title}: numbers.json gives the text "${misshown.display}", and the published value reads "${mine.display}".` : `${mine.title}: published ${canonical((wrong ?? theirs[0])?.value ?? null)}, recomputed ${canonical(mine.value)}.`);
  }
  // The page shows every published figure, so one this verifier does not compute is listed, never passed over.
  for (const f of doc.figures.filter((f) => !recomputed.some((mine) => mine.id === f.id))) unchecked.push({ name: `figure_${f.id}`, ok: false, detail: `${f.title}: the desk publishes ${canonical(f.value)}, and this verifier does not compute that figure.` });
  warnings.push("A wallet Shipped Agents runs and does not list would count as an outside hirer. The chain cannot show who controls a wallet; look at where a hirer's money came from to judge it.");
  return finish();
}

export function numbersReport(v: NumbersVerification): string {
  const out = [`Public numbers as of ${v.asOf ? time(v.asOf) : "unknown"}`];
  out.push(...checkLines(v.checks, v.unchecked));
  if (v.ledgers.length) {
    out.push("", `Ledgers (${v.ledgers.length})`);
    for (const l of v.ledgers) out.push(`  ${l.ok ? (l.verified ? "ok  " : "--  ") : "FAIL"}  agent ${l.agentId}${l.failures.length ? `: ${l.failures.join(", ")}` : ""}`);
  }
  if (v.warnings.length) out.push("", ...v.warnings.map((w) => `Warning: ${w}`));
  out.push("", verdictLine(v));
  return out.join("\n");
}

const USAGE = `Usage:
  ${CLI} verify agent <agentId> [--evidence <file or url>] [--pins <file>] [--allow-unattested] [--max-age <days>]
  ${CLI} verify ledger <agentId> [--evidence <file or url>] [--pins <file>] [--allow-unattested] [--max-age <days>] [--chain-rpc <chainId>=<url>]
  ${CLI} verify numbers [--pins <file>] [--allow-unattested] [--max-age <days>] [--chain-rpc <chainId>=<url>]

Every command reads public data only: Robinhood Chain, the Engagement Registry, Intel's collateral and the desk's
public exports. Common options: --registry <address> (or SHIPPED_AGENTS_REGISTRY), --rpc <url> (or
SHIPPED_AGENTS_RPC), --desk <url> (default ${DEFAULT_DESK}, or SHIPPED_AGENTS_URL), --json. --max-age is the oldest
runtime evidence accepted, in days, 30 by default; ledger and numbers hold every agent they check to it. --evidence
<file or url> reads the agent's evidence document from a copy you hold or another host instead of the address its
runtime record points to; a copy that does not hash to the record is refused before anything in it is read. With the
desk down, pass --registry too. --pins <file> is a JSON file of the values published with each release that the
evidence is checked against (composeHashes, appIds, kmsIds, osImages, boot). --allow-unattested accepts evidence and
checkpoints from a development runtime and lists them as not checked. --chain-rpc gives an endpoint for another
chain agents pay on; repeat it for more.

Exit codes: 0 every check passed and nothing was left unchecked; 1 a check failed; 2 usage; 3 no check failed and
some items were not checked; 4 the check could not run.`;

export async function main(argv: string[], { fetch: get = globalThis.fetch, fetchEvidence, verifyQuote = verifyQuoteOnline, env = process.env }: { fetch?: Fetch; fetchEvidence?: FetchEvidence; verifyQuote?: VerifyQuote; env?: NodeJS.ProcessEnv } = {}): Promise<number> {
  const args = /^\d+$/.test(argv[0] ?? "") ? ["agent", ...argv] : argv;
  let parsed;
  try {
    parsed = parseArgs({
      args,
      allowPositionals: true,
      options: {
        registry: { type: "string" },
        rpc: { type: "string" },
        desk: { type: "string" },
        pins: { type: "string" },
        evidence: { type: "string" },
        json: { type: "boolean" },
        "allow-unattested": { type: "boolean" },
        "max-age": { type: "string" },
        "chain-rpc": { type: "string", multiple: true },
        help: { type: "boolean", short: "h" },
      },
    });
  } catch (error) {
    console.error(`${(error as Error).message}\n\n${USAGE}`);
    return EXIT.usage;
  }
  const { values, positionals } = parsed;
  const [command, agentId, ...rest] = positionals;
  const needsId = command === "agent" || command === "ledger";
  if (!values.help && command && !["agent", "ledger", "numbers"].includes(command)) {
    console.error(`There is no verify command ${command}. Run ${CLI} verify --help.`);
    return EXIT.usage;
  }
  if (!values.help && needsId && agentId && !/^\d{1,78}$/.test(agentId)) {
    console.error(`An agent id is a number, and ${agentId} is not one. Run ${CLI} verify ${command} <agentId>.`);
    return EXIT.usage;
  }
  if (values.help || !command || !["agent", "ledger", "numbers"].includes(command) || rest.length || (needsId ? !agentId || !/^\d{1,78}$/.test(agentId) : agentId !== undefined)) {
    console.error(USAGE);
    return values.help ? EXIT.verified : EXIT.usage;
  }

  // The command line's own names come first; the desk's names for the registry and the RPC also work, as docs/verify.md
  // says.
  const named = env.SHIPPED_AGENTS_REGISTRY || env.SA_ENGAGEMENT_REGISTRY;
  if (!values.registry && named && !isAddress(named, { strict: false })) {
    console.error(`${env.SHIPPED_AGENTS_REGISTRY ? "SHIPPED_AGENTS_REGISTRY" : "SA_ENGAGEMENT_REGISTRY"} is not an address. Set it to the Engagement Registry's address, or unset it to read the registry from the desk.`);
    return EXIT.usage;
  }
  const envRegistry = named && isAddress(named, { strict: false }) ? getAddress(named) : undefined;
  const pccsUrl = env.SA_PCCS_URL || undefined;
  const desk = (values.desk ?? env.SHIPPED_AGENTS_URL ?? DEFAULT_DESK).replace(/\/$/, "");
  if (!URL.canParse(desk)) {
    console.error(`${values.desk ? "--desk" : "SHIPPED_AGENTS_URL"} is the desk's address, such as ${DEFAULT_DESK}.`);
    return EXIT.usage;
  }
  const deskFrom = values.desk ? "from --desk" : env.SHIPPED_AGENTS_URL ? "from SHIPPED_AGENTS_URL" : "the default";
  const reach: Fetch = async (url, init) => {
    try {
      return await get(url, init);
    } catch (error) {
      const href = url instanceof Request ? url.url : String(url);
      if (!URL.canParse(href) || new URL(href).origin !== new URL(desk).origin) throw error;
      const how = (error as Error).name === "TimeoutError" ? "did not answer in time" : "could not be reached";
      throw new Unreached(`The desk at ${desk} (${deskFrom}) ${how}. Name the desk with --desk <url> or SHIPPED_AGENTS_URL.`);
    }
  };
  const rpc = values.rpc ?? (env.SHIPPED_AGENTS_RPC || env.SA_RPC_URL || undefined);
  const rpcFrom = values.rpc ? "from --rpc" : env.SHIPPED_AGENTS_RPC ? "from SHIPPED_AGENTS_RPC" : env.SA_RPC_URL ? "from SA_RPC_URL" : "Robinhood Chain's public endpoint, the default while --rpc and SHIPPED_AGENTS_RPC are not set";
  const unreadable = (error: unknown) => {
    const failed = rpcFailure(error);
    return failed && `The RPC at ${failed.origin} (${rpcFrom}) ${failed.how}. Name the RPC with --rpc <url> or SHIPPED_AGENTS_RPC.`;
  };
  const maxAgeDays = values["max-age"] === undefined ? undefined : Number(values["max-age"]);
  if (maxAgeDays !== undefined && !(maxAgeDays > 0)) {
    console.error("--max-age is a number of days.");
    return EXIT.usage;
  }
  const chainRpcs: Record<number, string> = {};
  for (const pair of values["chain-rpc"] ?? []) {
    const match = /^(\d+)=(https?:\/\/\S+)$/.exec(pair);
    if (!match) {
      console.error("--chain-rpc is <chainId>=<url>.");
      return EXIT.usage;
    }
    chainRpcs[Number(match[1])] = match[2]!;
  }
  if (values.evidence !== undefined && command === "numbers") {
    console.error("--evidence is one agent's evidence: use it with verify agent or verify ledger.");
    return EXIT.usage;
  }
  let pins: Pins | undefined;
  try {
    pins = values.pins ? readPins(values.pins) : undefined;
  } catch (error) {
    console.error((error as Error).message);
    return EXIT.usage;
  }

  const print = (result: { report: string; ok: boolean; verified: boolean }) => {
    const { report, ...data } = result;
    console.log(values.json ? JSON.stringify(data, (_k, v) => (typeof v === "bigint" ? v.toString() : v), 2) : report);
    return exitOf(result);
  };

  let registry: string | undefined;
  try {
    registry = values.registry ?? envRegistry ?? (command === "numbers" ? undefined : await registryOf(reach, desk));
    if (registry !== undefined && !isAddress(registry, { strict: false })) {
      console.error("Pass --registry with the Engagement Registry's address.");
      return EXIT.usage;
    }
    const common = { rpc, allowUnattested: values["allow-unattested"] ?? false, pccsUrl, pins, maxAgeDays, fetchEvidence: fetchEvidence ?? evidenceFrom(desk, reach), verifyQuote };
    if (command === "agent") return print(await verifyAgent({ ...common, agentId: agentId!, registry: getAddress(registry!), evidence: values.evidence }));
    if (command === "ledger") return print(await verifyLedger({ ...common, agentId: agentId!, registry: getAddress(registry!), desk, chainRpcs, fetch: reach, evidence: values.evidence }));
    return print(await verifyNumbers({ ...common, registry: registry ? getAddress(registry) : undefined, desk, chainRpcs, fetch: reach }));
  } catch (error) {
    // A registry the desk names on its own chain answers nothing on another one, as on a development desk's fork read
    // without --rpc.
    const empty = error instanceof BaseError && error.walk((e) => e instanceof ContractFunctionZeroDataError) !== null;
    const reason = empty && registry ? `The Engagement Registry ${registry} has no code on the chain read${rpc ? ` at ${new URL(rpc).origin}` : ""} (${rpcFrom}). Name the RPC of the chain the desk runs on with --rpc <url> or SHIPPED_AGENTS_RPC.` : null;
    console.error(`Verification could not run: ${error instanceof Unreached ? error.message : (reason ?? unreadable(error) ?? reasonOf(error))}`);
    return EXIT.unavailable;
  }
}

/**
 * Evidence on the desk the reader named is read from that desk, as its exports are, so a desk on the reader's own
 * machine can be checked; any other address goes through the network guard. Both stop at the same size and time, and
 * neither follows a redirect.
 */
/**
 * Reads evidence on `desk`'s own origin from the desk directly, with the guard's size and time limits and no
 * redirects, so an agent of a development desk on loopback can be checked. Evidence anywhere else goes through the
 * network guard.
 */
export function evidenceFrom(desk: string, get: Fetch = globalThis.fetch): FetchEvidence {
  const origin = new URL(desk).origin;
  return async (url) => {
    if (!URL.canParse(url) || new URL(url).origin !== origin) return fetchDocument(url);
    const response = await get(url, { redirect: "manual", signal: AbortSignal.timeout(DOCUMENT_LIMITS.timeoutMs) });
    if (!response.ok || !response.body) throw new Error(`The server answered ${response.status}.`);
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let size = 0;
    for (let part = await reader.read(); !part.done; part = await reader.read()) {
      size += part.value.length;
      if (size > DOCUMENT_LIMITS.maxBytes) {
        await reader.cancel();
        throw new Error(`The document is larger than ${DOCUMENT_LIMITS.maxBytes.toLocaleString("en")} bytes.`);
      }
      chunks.push(part.value);
    }
    return Buffer.concat(chunks).toString("utf8");
  };
}

/** The registry the desk says it uses, when none is given. A reader who knows the address should pass --registry. */
async function registryOf(get: Fetch, desk: string): Promise<string> {
  const config = JSON.parse(await fetchText(get, `${desk}/v1/config`, "The desk's configuration")) as { engagementRegistry?: string | null };
  if (!config.engagementRegistry) throw new Error("The desk names no Engagement Registry. Pass --registry.");
  return config.engagementRegistry;
}
