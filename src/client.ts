import { BaseError, createPublicClient, createWalletClient, decodeEventLog, fallback, getAddress, http as httpTransport, InsufficientFundsError, isAddress, isAddressEqual, keccak256, parseEventLogs, stringToBytes, TransactionReceiptNotFoundError, type Address, type Hash, type Hex, type PublicClient, type Transport } from "viem";
import { CallsError, canonical, createClient as createShipped, DEEDS, deedsAbi, hashJson, RPC_URLS, rpcEndpoints, USDG, usdgToUnits, type JobAgreement, type JobsClient } from "@shippedcalls/sdk";
import type { z } from "zod";
import { x402Client } from "@x402/core/client";
import { decodePaymentRequiredHeader, decodePaymentResponseHeader, encodePaymentSignatureHeader } from "@x402/core/http";
import { toClientEvmSigner } from "@x402/evm";
import { registerExactEvmScheme } from "@x402/evm/exact/client";
import type { DraftInput } from "./quote-request.ts";
import { DELIVERY_FORMATS, DELIVERY_V1, listsParts, type DeliveryDocument, type DeliveryFormat } from "./delivery.ts";
import type { Envelope } from "./envelope.ts";
import type { Hires } from "./hires.ts";
import { verifiesSpecialist } from "./specialist-proof.ts";
import { checkSplitReceipt } from "./client/split-receipt.ts";
import { matchesRunBill } from "./meter.ts";
import { plural } from "./plural.ts";
import type { AcceptedView, Advice, bundleQuoteSchema, bundleViewSchema, Capacity, QuoteView, RevisionsView, RosterEntry, SkillState, TaskView } from "./shapes.ts";
import type { Terms } from "./quote.ts";
import type { TermsBill } from "./shapes.ts";
import { engagementRegistryAbi } from "./abi/engagement-registry.ts";
import { engagementTypedData, identityAbi, readRegistry, type EngagementMessage } from "./registry.ts";
import { seatTerms } from "./team.ts";
import { TEAM_TERMS, TEAM_TERMS_HEADER } from "./terms-shape.ts";
import { checkAuthorization, checkQuote, checkRequirement, checkTeam, formatTime, formatUsdg, sameDesk, usdgText, wordsOf, type CatalogEntry, type DeskConfig, type Facts, type Product, type QuoteInput, type Requirement, type SeatCapsView } from "./client/checks.ts";
import { CheckFailed, Declined, DeskRefusal, OverLimit, Sealed, ShippedError, Unreachable } from "./client/errors.ts";
import { verifyLines, type Line } from "./lines.ts";
import { checkRefund, payArgs, REFUND_ABI, refundNonce, signedBy, wellFormed, type Refund, type RefundJob, type RefundOrder } from "./refund.ts";
import { checkLogs, checkManifest, checkTitles, subagentsCheck, unknownWays } from "./subagents/check.ts";
import type { Manifest } from "./subagents/manifest.ts";
import { SIGNATURE_HEADER, uploadSeconds } from "./workroom/wording.ts";
import { checkEvidence } from "./runner/evidence-check.ts";
import { hostsOutside, SECRET_BYTES_MAX } from "./runner/names.ts";
import { http, sleep, type Http } from "./client/http.ts";
import { GROK_COST, grokCommand, isGrok } from "./grok/command.ts";
import { shown } from "./hostile.ts";
import { contentHash, grokRequest } from "./client/messages.ts";
import { attestedData, chainChecks, deliveryInForce, latestEvidence, enclaveChecks, offlineChecks, orderSpend, UNATTESTED, verdictOf, type EarlierRuntime, type EnclaveContext, type QuoteVerifier, type Report, type RunCheck, type Verdict } from "./client/report.ts";
import { appApprovals, type ApprovalReader } from "./client/runtime.ts";
import { endingLine, partsLine, partsNamed, refundTerms } from "./client/endings.ts";
import { jobError, watched, type JobStep } from "./client/shipped.ts";
import { isProvider, signerOf, type Signer, type Wallet } from "./client/wallet.ts";
import { BRIEF_WINDOW, briefsMessage, catalogMessage, clientSessionMessage, deskName, endClientSessionsMessage, hiresMessage, inviteMessage, isInviteCode, MAX_REVISIONS, noteLength, NOTE_MAX, partNamed, payeeReleaseTypedData, payeeTypedData, readMessage, revisionMessage, seatMessage, seatReadMessage, SESSION_HOURS, sessionMessage, taskMessage } from "./signing.ts";
import { mandateLines, RESUME_TRADING, STOP_TRADING, venueName } from "./trading/mandate.ts";

export { CheckFailed, Declined, DeskRefusal, OverLimit, QuoteExpired, RateLimited, Sealed, ShippedError, Unreachable } from "./client/errors.ts";
export type { Check, QuoteVerifier, Report, RunCheck, Verdict } from "./client/report.ts";
export type { Eip1193, Wallet } from "./client/wallet.ts";
export type { DeskConfig, Product, QuoteInput } from "./client/checks.ts";
export type { AcceptedView, QuoteView, RevisionsView, TaskView };

export const DEFAULT_DESK = "https://desk.shippedagents.com";
/** The header a seat read session travels in. */
const SESSION_HEADER = "x-seat-session";
/** The header a session over all of a wallet's seats travels in. */
const CLIENT_SESSION_HEADER = "x-client-session";
const HOME_CHAIN = 4663;

/** What the confirm callback is shown before anything is signed or paid. */
export interface Step {
  kind: "hire" | "review" | "seat" | "secret" | "catalog" | "withdraw";
  /** One line: what this step does. */
  title: string;
  /** Exactly what will be signed and sent, one line each, with amounts. */
  lines: string[];
  /** USDG, in base units, that leaves the wallet in this step. */
  pays: bigint;
  /** The machine-readable facts behind the lines. */
  details: Record<string, unknown>;
}

/**
 * A request as a hire keeps it, to save and resume: without the model key or the address for email updates, which
 * go to the desk once, with the quote, and are never written to a saved hire.
 */
export const keyless = <T extends QuoteInput>(request: T): T => {
  const { modelKey, notifyEmail, ...rest } = request as T & { notifyEmail?: string };
  return typeof modelKey === "string" || notifyEmail !== undefined ? (rest as T) : request;
};

/** What a hire keeps of its request: the request without its model key, and that one was sent. */
export const keptRequest = (request: QuoteInput): Pick<Hire, "request" | "ownKey"> => ({ request: keyless(request), ...(typeof request.modelKey === "string" ? { ownKey: true as const } : {}) });

/** Where a hire is. Saved from progress events, it lets the same call pick up where it stopped. */
export interface Hire {
  product: Product;
  /** What was asked, without a model key. */
  request: QuoteInput;
  /** The quote was asked with the client's own model key. The key itself is never kept. */
  ownKey?: true;
  quote: QuoteView;
  signature: Hex | null;
  taskId: string | null;
  jobId: string | null;
  /** The funding transaction, for a job. */
  funded: Hash | null;
}

export interface Progress {
  step: "quoted" | "checked" | "signed" | "uploading" | "secrets" | "accepted" | "opening" | "funding" | "funded" | "paying" | "paid" | "state" | "retry";
  detail: string;
  hire?: Hire;
  task?: TaskView;
}

type Jobs = Pick<JobsClient, "get" | "check" | "fund" | "accept" | "reject" | "owed" | "collect">;

export interface AgentCheck {
  ok: boolean;
  failures: string[];
  warnings: string[];
  report: string;
  [key: string]: unknown;
}

export interface SeatSession {
  token: string;
  expiresAt: number;
}

export interface SessionStore {
  get(key: string): SeatSession | null;
  set(key: string, session: SeatSession | null): void;
}

export interface ClientOptions {
  /** The desk's URL. https://desk.shippedagents.com by default. */
  desk?: string;
  /** Signs and pays. Without one, the client only quotes and reads. */
  wallet?: Wallet;
  /**
   * Keeps the read sessions this client opens on seats, by seat and wallet. With it, a seat's lists are read on one
   * signature for hours; without it, every read signs a proof of its own.
   */
  seatSessions?: SessionStore;
  /**
   * Keeps the session this client opens over all of its wallet's seats (`seats.open`), by wallet. Without it the client
   * keeps it in memory for as long as it lives.
   */
  clientSessions?: SessionStore;
  /** Robinhood Chain RPC, for reading the chain and sending job transactions. Public endpoints by default. */
  rpc?: string | readonly string[];
  /** A viem transport in place of `rpc`. */
  transport?: Transport;
  /** The chain the desk must be on. 4663 by default. */
  chainId?: number;
  /** Pins the Engagement Registry. The desk's published one otherwise. */
  registry?: Address;
  /** Pins the till x402 payments go to. The desk's published one otherwise. */
  till?: Address;
  /**
   * The address the desk names itself by, for a caller who reaches it through another one, such as a gateway or a
   * tunnel. What the wallet signs names the desk, so the client refuses to sign unless the desk names this address, or
   * `desk` when this is not set. Take it from your own configuration only (docs/reference/authentication.md#the-desk-line).
   */
  publicUrl?: string;
  /**
   * The most this client pays and funds in total, in USDG, such as "50". Every payment needs a ceiling: this, or
   * `maxPrice` on the call.
   */
  limit?: string;
  /** Return false to stop before signing. Required for Grok launches because Grok bills outside the USDG limit. */
  confirm?: (step: Step) => boolean | Promise<boolean>;
  fetch?: typeof fetch;
  /** Attempts per request, the first included. 4 by default. */
  attempts?: number;
  /** The longest the client waits by itself before retrying, in seconds. 30 by default. */
  maxWait?: number;
  /** Per request, milliseconds. 30,000 by default. */
  timeout?: number;
  onRetry?: (retry: { path: string; attempt: number; waitMs: number; reason: string }) => void;
  /** Shipped's jobs client for a signer. The one in @shippedcalls/sdk by default. */
  jobs?: (signer: Signer, maxFund: bigint) => Jobs;
  /** Checks a TDX quote against Intel's collateral. Needs Node; `src/client/node.ts` supplies it. */
  verifyQuote?: QuoteVerifier;
  /** Verifies an agent from public data. Needs Node; `src/client/node.ts` supplies it. */
  verifyAgent?: (agentId: string, options: { allowUnattested: boolean; registry: Address; chainId: number }) => Promise<AgentCheck>;
  /** Shipped's job registry contract, where jobs live. Shipped's own by default. */
  deeds?: Address;
  /**
   * Base, where the desk's app contract records which releases may receive the app's keys: an RPC or a viem transport,
   * and the chain it must serve, 8453 unless a test says otherwise. Without it, whether the app's contract approved the
   * release that made a report when the report was delivered is listed as not checked. `src/client/node.ts` gives
   * Base's public endpoints.
   */
  base?: { rpc?: string | readonly string[]; transport?: Transport; chainId?: number };
  /**
   * Loads the check of a run's report (`checkRun` in src/runreport.ts) the first time a report with a run part is read.
   * Imported from the checkout by default; the web app fetches it as a module of its own (web/runcheck.ts).
   */
  runCheck?: () => Promise<RunCheck>;
  now?: () => number;
  /**
   * Signs the read proofs this client sends, for seats and reports, in place of `wallet` and at the times `now` gives.
   * The web app passes the wallet that keeps one proof per moment for a few minutes, shared with its reading client,
   * so a read the hiring flow makes on a proof already given opens no wallet prompt. Same account as `wallet`.
   */
  reads?: { wallet: Wallet; now: () => number };
}

// Named rather than written in an import, so a bundle of the client leaves the run check out and takes it from
// `runCheck` instead.
const RUN_CHECK = "./runreport.ts";
const importRunCheck = async () => ((await import(RUN_CHECK)) as { checkRun: RunCheck }).checkRun;

/** A deed Shipped's job registry has settled; with every basis point to the worker, the work was accepted. */
const SETTLED = 4;

/** Step one of a job delivered in two steps, as served, and how it checks against the chain and the task. */
export interface DeliveryResult {
  /** The job's evidence on chain is this step one's hash; the engagement and each payment it lists are on chain. */
  verdict: Verdict;
  delivery: DeliveryDocument | null;
  /** Step one exactly as served: the bytes its hash covers. */
  raw: string;
  task: TaskView;
}

/** What `collectRefund` found the order's number spent by, or sent it in. */
export interface RefundCollected {
  amount: bigint;
  to: Address;
  /**
   * `sent` by this call; `paid` to the client before it; `cancelled` by the agent's wallet, so the order pays nothing;
   * `spent` some other way that paid the client nothing, or by a transaction that was not found.
   */
  state: "sent" | "paid" | "cancelled" | "spent";
  /** The transaction that sent, paid, cancelled or spent it; null when none was found. */
  tx: Hash | null;
  /**
   * For an order that can pay nothing: the direct transfer that paid the client the same amount instead, as the desk
   * names it and the chain shows it. Null while there is none, or the desk cannot be read.
   */
  instead: Hash | null;
}

const sha256Hex = async (bytes: Uint8Array<ArrayBuffer>) => Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)), (b) => b.toString(16).padStart(2, "0")).join("");

export interface ReportResult {
  /** Every check, failures by name, and what could not be checked. A report that fails a check is never `ok`. */
  verdict: Verdict;
  report: Report | null;
  /** The report exactly as served: the bytes its hash covers. */
  raw: string;
  envelope: Envelope | null;
  envelopeRaw: string;
  /** Step one exactly as served, for a job delivered in two steps; null otherwise. */
  deliveryRaw: string | null;
  task: TaskView;
}

/** The x402 library's refusals a payer can act on, as sentences; any other is named by its code in brackets. */
const X402_REASONS: Record<string, string> = {
  invalid_exact_evm_insufficient_balance: "the wallet holds less USDG than the price",
  invalid_exact_evm_nonce_already_used: "this authorization was used before",
  invalid_exact_evm_payload_authorization_valid_before: "the authorization expired before it was used",
  invalid_exact_evm_payload_authorization_valid_after: "the authorization is not valid yet",
};

const TERMINAL = new Set(["delivered", "paid", "refunded", "ended", "failed"]);
const STATES: Record<string, string> = {
  paying: "The payment is being settled.",
  opening: "The engagement is being recorded and the job opened.",
  awaiting_funds: "The job is open. It waits for the client's payment.",
  working: "The agent is working.",
  delivered: "The report is delivered.",
  paid: "The reviewer accepted the work and the agent was paid.",
  refunded: "Shipped's registry holds the job's money for the client to withdraw.",
  ended: "The seat ended before its month ran out.",
  failed: "The task stopped.",
};
/** Where a run or a seat differs from a job: it is paid before it opens, and a refund goes straight back to the payer. */
const PAID_STATES: Record<string, string> = {
  opening: "The payment settled, and the engagement is being recorded.",
  refunded: "The payment went back to the wallet that paid.",
};
export const describeState = (task: Pick<TaskView, "state" | "error" | "product" | "fundedAt"> & Partial<Pick<TaskView, "outcome" | "sealed" | "delivery" | "visibility" | "revisions" | "parts" | "review">> & { notice?: string | null }) => {
  // A failed job's notice says where giving it up stands: on its way, landed with the amount, or past its deadline.
  if (task.state === "failed" && task.error) return `The task stopped: ${task.error}${task.product === "job" && task.notice ? ` ${task.notice}` : ""}`;
  // A job delivered in two steps: step one, the release and each ending say what they leave the client with. A
  // delivered job with a notice has settled and waits on a payback, which the notice describes.
  const ending = endingLine(task, task.review);
  if (ending && !(task.state === "delivered" && task.notice)) return ending;
  if (task.state === "opening" && task.notice) return `${(task.product === "job" ? undefined : PAID_STATES.opening) ?? STATES.opening} ${task.notice}`;
  if (task.state === "awaiting_funds" && task.fundedAt) return "The job holds the client's payment. The agent starts next.";
  if (task.product === "seat" && task.state === "working") return "The seat is active.";
  if (task.state === "working" && task.parts) return partsLine(task.parts);
  return (task.product === "job" ? undefined : PAID_STATES[task.state]) ?? STATES[task.state] ?? task.state;
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const id = (value: string, what: string) => {
  if (!UUID.test(value)) throw new ShippedError("bad_id", `${value} is not a ${what} id: those look like 6f1c0b8e-....`);
  return value;
};
const agent = (value: string) => {
  if (!/^\d{1,20}$/.test(value)) throw new ShippedError("bad_id", `${value} is not an agent id: those are whole numbers, such as 12.`);
  return value;
};
/** USDG in base units. A malformed amount is a `ShippedError`, as every error this client throws is. */
const units = (value: string, name: string) => {
  try {
    return usdgToUnits(value, name);
  } catch (error) {
    if (error instanceof CallsError) throw new ShippedError(error.code, error.message);
    throw error;
  }
};

const andList = (names: readonly string[]) => (names.length < 2 ? (names[0] ?? "") : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`);
const utf8 = new TextEncoder();

/**
 * What is wrong with the test secrets given for a hire whose terms name `named`, said by name and never by value: a
 * name the terms do not list, a value that is empty or over the desk's limit, or no value for one of `needed`.
 */
function secretsProblem(named: readonly string[], given: Record<string, string>, needed: readonly string[]): string | null {
  const extra = Object.keys(given).filter((name) => !named.includes(name)).map((name) => JSON.stringify(name.slice(0, 64)));
  if (extra.length) return named.length ? `The hire names no test secret called ${andList(extra)}: it names ${andList(named)}.` : `The hire names no test secrets, and ${andList(extra)} ${extra.length === 1 ? "was" : "were"} given.`;
  for (const [name, value] of Object.entries(given)) {
    if (typeof value !== "string" || !value) return `The value given for ${name} is empty.`;
    if (utf8.encode(value).byteLength > SECRET_BYTES_MAX) return `The value given for ${name} is over the ${SECRET_BYTES_MAX} bytes a test secret may be.`;
  }
  const missing = needed.filter((name) => given[name] === undefined);
  if (missing.length) return `No value was given for ${andList(missing)}, which the hire names.`;
  return null;
}

/**
 * A runner hire's test machine in the words the client confirms before signing. Its network reaches the sites and every
 * host under them, which is all a hire's hosts may be, and the public code hosts.
 */
function machineLine(product: Product, { sites, browser, secrets }: { sites: string[]; hosts: string[]; browser: boolean; secrets: string[] }) {
  const one = sites.length === 1;
  const reach = sites.length ? `Its network reaches ${andList(sites)} and the hosts under ${one ? "it" : "them"}, and the public code hosts.` : "Its network reaches the public code hosts only.";
  const pages = browser ? ` The agent has a browser on ${andList(sites)}.` : "";
  const sealed = secrets.length ? ` Your test ${secrets.length === 1 ? "secret" : "secrets"} ${andList(secrets)} ${secrets.length === 1 ? "goes" : "go"} to the desk sealed once you sign.` : "";
  const proof = sites.length && product === "job" ? ` ${one ? "The site" : "Each site"} must still serve its proof file when the work starts. If ${one ? "it does" : "one does"} not, the work does not start, and the job is delivered with the reason for your reviewer to rule on.` : "";
  return `Test machine: the workroom runs on Shipped's test machine, outside the attested enclave, and the report says so. ${reach}${pages}${sealed}${proof}`;
}

/** Refuses a test machine with a host that is not one of its sites or under one, as the desk would, before anything is quoted. */
function refuseHosts(request: QuoteInput) {
  if (request.product === "seat" || !request.runner) return;
  const outside = hostsOutside({ sites: request.runner.sites ?? [], hosts: request.runner.hosts ?? [] });
  if (!outside.length) return;
  const one = outside.length === 1;
  throw new CheckFailed("hosts", `${andList(outside)} ${one ? "is" : "are"} not one of the hire's sites or a host under one. A host is a site or a subdomain of one, such as api.app.example.com under app.example.com. List ${one ? "it" : "each"} as a site, with its own proof file, or leave ${one ? "it" : "them"} out. Nothing was signed.`);
}

/** The test secrets a request names: none for a seat, or a hire without a test machine. */
const secretNames = (request: QuoteInput) => (request.product === "seat" ? [] : (request.runner?.secrets ?? []));

/** Refuses a hire not yet signed whose test secrets are not exactly the ones its request names, before anything is signed. */
function refuseSecrets(request: QuoteInput, given: Record<string, string>) {
  const names = secretNames(request);
  const problem = secretsProblem(names, given, names);
  if (problem) throw new CheckFailed("secrets", `${problem} Nothing was signed.`);
}

export interface HireOptions {
  resume?: Hire;
  onProgress?: (p: Progress) => void;
  signal?: AbortSignal;
  /** A workroom hire's files, by the names the request lists them under: sent once the engagement is signed. */
  files?: Record<string, Uint8Array | Blob>;
  /**
   * A runner hire's test secrets, a value for each name its request lists in `runner.secrets`: sent once the
   * engagement is signed, and sealed by the desk. A value is never logged, kept with the hire or returned.
   */
  secrets?: Record<string, string>;
}

export interface PayOptions extends HireOptions {
  /** The most this payment may be, in USDG, such as "20". Needed unless the client has a limit. */
  maxPrice?: string;
  /**
   * Runs after the engagement is signed and before anything is paid, such as staging a seat's own skills against
   * the quote. When it throws, nothing is paid; the hire resumes from the signature.
   */
  beforePay?: (hire: Hire) => Promise<void>;
}

export interface WaitOptions {
  /** Stop when this holds. By default at delivery or any end: delivered, paid, refunded, ended, failed. */
  until?: (task: TaskView) => boolean;
  /** Milliseconds between reads. 4,000 by default, slowing to 15,000 while nothing changes. */
  interval?: number;
  /** Give up after this many seconds. No limit by default. */
  timeout?: number;
  onProgress?: (p: Progress) => void;
  signal?: AbortSignal;
}

export function createClient(options: ClientOptions = {}) {
  const desk = (options.desk ?? DEFAULT_DESK).replace(/\/+$/, "");
  const now = options.now ?? (() => Math.floor(Date.now() / 1000));
  const chainId = options.chainId ?? HOME_CHAIN;
  const api: Http = http({ base: desk, fetch: options.fetch ?? globalThis.fetch.bind(globalThis), attempts: options.attempts ?? 4, maxWait: options.maxWait ?? 30, timeout: options.timeout ?? 30_000, onRetry: options.onRetry });
  const limit = options.limit === undefined ? null : units(options.limit, "limit");
  let spent = 0n;
  let signer: Promise<Signer> | null = null;
  let readSigner: Promise<Signer> | null = null;
  let config: Promise<DeskConfig> | null = null;
  let reads: PublicClient | null = null;

  const wallet = () => {
    if (!options.wallet) throw new ShippedError("no_wallet", "This needs a wallet to sign. Create the client with a wallet: a viem account or an EIP-1193 provider.");
    signer ??= signerOf(options.wallet).catch((error: unknown) => {
      signer = null;
      throw error;
    });
    return signer;
  };

  /** The signer and time of a read proof: `reads` where given, the wallet otherwise. */
  const reader = async (): Promise<{ s: Signer; at: number }> => {
    if (!options.reads) return { s: await wallet(), at: now() };
    if (!options.wallet) throw new ShippedError("no_wallet", "This needs a wallet to sign. Create the client with a wallet: a viem account or an EIP-1193 provider.");
    readSigner ??= signerOf(options.reads.wallet).catch((error: unknown) => {
      readSigner = null;
      throw error;
    });
    return { s: await readSigner, at: options.reads.now() };
  };

  const chainTransport = (): Transport => {
    const urls = typeof options.rpc === "string" ? options.rpc.split(",").map(url => url.trim()).filter(Boolean) : (options.rpc ?? (chainId === HOME_CHAIN ? RPC_URLS : []));
    if (!options.transport && urls.length === 0) throw new ShippedError("no_rpc", `Pass rpc: the client has no public RPC for chain ${chainId}.`);
    return options.transport ?? (urls.length === 1 ? httpTransport(urls[0]) : fallback(urls.map((u) => httpTransport(u))));
  };
  const chain = (): PublicClient => (reads ??= createPublicClient({ transport: chainTransport() }) as PublicClient);

  async function facts(refresh = false): Promise<Facts> {
    const cached = config;
    config ??= api.get<DeskConfig>("/v1/config").catch((error: unknown) => {
      config = null;
      throw error;
    });
    const c = refresh && cached && (await cached).runMeter?.remaining !== undefined
      ? await api.get<DeskConfig>("/v1/config")
      : await config;
    // Every message signed to read or act names the desk it is for; a desk that names another could pass them on to it.
    const named = deskName(c.publicUrl);
    if (!sameDesk(named, options.publicUrl ?? desk)) {
      const next = options.publicUrl ? "Check the address you pinned against the one you were given." : "If you reach this desk through your own gateway, set publicUrl (SHIPPED_AGENTS_PUBLIC_URL for the CLI and the local MCP server) to the address it names; otherwise check the address you were given.";
      throw new CheckFailed("desk", `The desk at ${desk} names itself ${named}${options.publicUrl ? `, not the ${options.publicUrl} you pinned` : ""}, so this client signs nothing for it. Nothing was signed. ${next}`);
    }
    if (c.chainId !== chainId) throw new CheckFailed("chain", `The desk at ${desk} works on chain ${c.chainId}, and this client expects chain ${chainId}. Nothing was signed.`);
    const published = c.engagementRegistry && isAddress(c.engagementRegistry, { strict: false }) ? getAddress(c.engagementRegistry) : null;
    if (options.registry && published && published !== getAddress(options.registry)) throw new CheckFailed("registry", `The desk names the Engagement Registry ${published}, not the ${getAddress(options.registry)} you pinned. Nothing was signed.`);
    const registry = options.registry ? getAddress(options.registry) : published;
    if (!registry) throw new ShippedError("no_registry", `The desk at ${desk} has no Engagement Registry, so it cannot record a hire.`);
    return { chainId, registry, publicUrl: named, usdg: USDG, config: c };
  }

  function tillOf(f: Facts): Address {
    const published = f.config.till && isAddress(f.config.till, { strict: false }) ? getAddress(f.config.till) : null;
    if (options.till && published && published !== getAddress(options.till)) throw new CheckFailed("pay_to", `The desk publishes its till as ${published}, not the ${getAddress(options.till)} you pinned. Nothing was paid.`);
    const till = options.till ? getAddress(options.till) : published;
    if (!till) throw new CheckFailed("pay_to", "The desk does not publish the till its x402 payments go to, so the payment cannot be checked. Pass till to pin it. Nothing was paid.");
    return till;
  }

  async function confirmed(step: Step) {
    const { action, operation } = step.details;
    if (action === "grok.qa" && operation !== "prove" && operation !== "status" && operation !== "cancel") {
      if (!options.confirm) throw new Declined("Set confirm on the client to approve a Grok launch. Grok may charge outside your USDG limit.");
      if (await options.confirm(step) !== true) throw new Declined();
      return;
    }
    if (options.confirm && !(await options.confirm(step))) throw new Declined();
  }

  /** Refuses a payment over the caller's ceiling for this call or over what is left of the session's limit. */
  function fits(amount: bigint, ceiling: bigint | null, what: string) {
    if (limit === null && ceiling === null) throw new ShippedError("limit_required", `${what} needs a spending limit: set limit when you create the client, or maxPrice on this call. Nothing was signed.`);
    if (ceiling !== null && amount > ceiling) throw new OverLimit(ceiling, amount, `${what} costs ${usdgText(amount)} USDG, over your ceiling of ${usdgText(ceiling)} USDG. Nothing was signed.`);
    if (limit !== null && spent + amount > limit) throw new OverLimit(limit, spent + amount, `${what} costs ${usdgText(amount)} USDG and this client has ${usdgText(limit - spent)} USDG of its ${usdgText(limit)} USDG limit left. Nothing was signed.`);
  }

  /** Counts a payment against the session's limit before it is signed; the returned function gives it back. */
  function charge(amount: bigint, ceiling: bigint | null, what: string) {
    fits(amount, ceiling, what);
    spent += amount;
    return () => {
      spent -= amount;
    };
  }

  const getTask = async (taskId: string, signal?: AbortSignal) => api.get<TaskView>(`/v1/tasks/${id(taskId, "task")}`, { signal });

  /**
   * The request a hire is quoted with. A host outside the test machine's sites is refused before anything is asked. On a
   * desk whose workrooms run on its test machine (`runner` in /v1/config), every workroom hire carries runner, as the
   * desk requires: one that names none asks for the public code hosts alone, with no browser or test secrets.
   */
  async function machined<T extends QuoteInput>(request: T): Promise<T> {
    refuseHosts(request);
    if (request.product === "seat" || request.workroom !== true || request.runner !== undefined) return request;
    if (!(await facts()).config.runner) return request;
    return { ...request, runner: { sites: [], hosts: [], browser: false, secrets: [] } };
  }

  /** A renewal goes with the holder's read proof, so its quote carries the seat's own caps; nothing else needs one. */
  async function quote(asked: QuoteInput, signal?: AbortSignal): Promise<QuoteView> {
    const request = await machined(asked);
    const renewal = request.product === "seat" && request.agentId !== undefined && options.wallet !== undefined;
    if (!renewal) return api.post<QuoteView>("/v1/quotes", request, { signal });
    return onRead(request.agentId!, (headers) => api.post<QuoteView>("/v1/quotes", request, { signal, headers: { ...headers, [TEAM_TERMS_HEADER]: TEAM_TERMS } }));
  }

  /** Fetches the terms the quote names, from this desk, and checks the quote against them and the request. */
  async function checked(request: QuoteInput, view: QuoteView, s: Signer, signed: boolean, keySent = false) {
    if (!/^0x[0-9a-fA-F]{64}$/.test(view.termsHash ?? "")) throw new CheckFailed("terms", "The quote carries no terms hash. Nothing was signed.");
    const f = await facts();
    const document = (await api.send("GET", `/v1/terms/${view.termsHash}`)).text;
    // A hire still to sign is held to the catalog as listed now; one already signed keeps the versions it signed for.
    const catalog = !signed && view.terms.catalog?.length ? (await api.get<{ products: CatalogEntry[] }>("/v1/catalog")).products : undefined;
    // A renewal's caps are held to the ones this wallet signed for the month it renews.
    // A renewal that names both caps of its own is held to those alone.
    // The month it renews also says whether the seat runs on the client's own key, which a renewal keeps unless asked. It
    // is read when it can matter: for its caps, unless the request names both, or when the seat's own view, read with the
    // proof the quote was asked with, says the seat runs on the client's key.
    const renewing = request.product === "seat" && request.agentId !== undefined && !signed;
    const named = request.product === "seat" && request.caps?.model !== undefined && request.caps?.spend !== undefined;
    const onOwnKey = renewing && named && (await onRead(request.agentId!, (headers) => api.get<{ modelKey?: unknown }>(`/v1/seats/${agent(request.agentId!)}`, { headers }))).modelKey !== undefined;
    const month = renewing && (!named || onOwnKey) ? await signedCaps(request.agentId!, view, s.address, f) : undefined;
    const message = checkQuote(view, { request, document, signer: s.address, facts: f, now: now(), signed, catalog, current: named ? undefined : month, keySent, ownKey: month?.ownKey === true });
    const second = view.terms.meter?.specialist;
    if (second && !signed) {
      const record = await agentRecord(second.agentId);
      const wallet = (record.identity as { wallet?: string } | undefined)?.wallet;
      if (record.agentId !== second.agentId || !wallet || wallet.toLowerCase() !== second.wallet.toLowerCase()) {
        throw new CheckFailed("agent", "The specialist wallet does not match the agent's public record. Nothing was signed.");
      }
      // Both workers are paid straight from the till, so each wallet has to be the one the identity registry names.
      const wallets = await (async () => {
        const identity = await readRegistry(chain(), f.registry).identity();
        return Promise.all([view.terms.agentId, second.agentId].map((id) =>
          chain().readContract({ address: identity, abi: identityAbi, functionName: "getAgentWallet", args: [BigInt(id)] })));
      })().catch(() => {
        throw new CheckFailed("agent", "The identity registry could not be read to check the lead's and the specialist's wallets. Nothing was signed. Try again.");
      });
      if (!isAddressEqual(wallets[0]!, view.terms.agentWallet as Address) || !isAddressEqual(wallets[1]!, second.wallet as Address)) {
        throw new CheckFailed("agent", "The lead's or the specialist's wallet is not the one the identity registry names for that agent. Nothing was signed.");
      }
    }
    return { f, message, typedData: engagementTypedData(f.chainId, f.registry, message) };
  }

  /**
   * The caps a renewal carries over, from the month it renews as this wallet signed it: that month's engagement on the
   * chain, this wallet's with this seat's agent and the seat's latest month, names its terms by hash; the desk serves
   * the terms and their private part, each checked against that hash, and the caps in it are held to the desk's
   * published ones, as a renewal holds them. Terms quoted before they carried caps ran under the desk's.
   *
   * The latest month: a renewal of an active seat starts where that month ends, on the chain; one from grace starts
   * when it is recorded, and the month it renews ended within the grace the desk publishes, after which a seat takes
   * no renewal. An earlier month of the seat, whose caps may have been higher, is neither.
   */
  async function signedCaps(agentId: string, view: QuoteView, signer: Address, f: Facts): Promise<SeatCapsView & { ownKey: boolean }> {
    const renews = view.terms.renews;
    if (!renews || !/^\d{1,20}$/.test(renews)) throw new CheckFailed("caps", "The renewal quote names no month it renews, so its caps cannot be checked against yours. Nothing was signed.");
    const registry = readRegistry(chain(), f.registry);
    const month = await registry.engagement(BigInt(renews)).catch((error: unknown) => {
      throw new Unreachable("unreachable", `The chain could not be read for engagement ${renews}, the month this renewal renews, so its caps could not be checked. Nothing was signed. Try again.`, { cause: error });
    });
    const other = new CheckFailed("caps", `The renewal quote renews engagement ${renews}, which is not this wallet's month with agent ${agentId}. Nothing was signed.`);
    if (month.client.toLowerCase() !== signer.toLowerCase()) throw other;
    const start = /^\d{1,20}$/.test(String(view.typedData.message.start)) ? BigInt(String(view.typedData.message.start)) : null;
    // From grace, the window is the grace the desk publishes in /v1/config, never what the quote being judged says.
    const grace = BigInt(f.config.seats.grace);
    const latest = start === null ? false : start === 0n ? month.end > BigInt(now()) - grace : month.end === start;
    if (!latest) throw new CheckFailed("caps", `The renewal quote renews engagement ${renews}, which is not this seat's latest month. Nothing was signed.`);
    const served = async (hash: Hash) => {
      const text = (await api.send("GET", `/v1/terms/${hash}`)).text;
      if (keccak256(stringToBytes(text)) !== hash) throw new CheckFailed("caps", `The terms the desk serves for engagement ${renews} do not hash to the ones on the chain. Nothing was signed.`);
      return text;
    };
    // A seat taken in a bundle shares the team's engagement, whose terms name the seat and the hash of its own terms.
    const signed = await served(month.termsHash);
    const own = seatTerms(month, signed, agentId);
    if (own === null) throw other;
    const document = own === month.termsHash.toLowerCase() ? signed : await served(own);
    const published = { model: BigInt(f.config.seats.modelCap), spend: BigInt(f.config.seats.spendCap) };
    const held = (caps: { model: string; spend: string } | null, ownKey = false): SeatCapsView & { ownKey: boolean } => {
      const cap = (kind: "model" | "spend") => (caps && BigInt(caps[kind]) < published[kind] ? BigInt(caps[kind]) : published[kind]).toString();
      return { model: cap("model"), spend: cap("spend"), allSeats: null, ownKey };
    };
    const hash = (JSON.parse(document) as { private?: unknown }).private;
    if (typeof hash !== "string") return held(null);
    const period = (await seatGet<{ periods: { taskId: string; engagementId: string | null }[] }>(agentId, "")).periods.find((p) => p.engagementId === renews);
    if (!period) throw new CheckFailed("caps", `The seat lists no month for engagement ${renews}, the one the renewal quote renews. Nothing was signed.`);
    const part = await api.get<{ caps?: { model: string; spend: string }; model?: unknown }>(`/v1/terms/${own}/private`, { headers: await readHeaders(period.taskId) });
    if (keccak256(stringToBytes(canonical(part))) !== hash) throw new CheckFailed("caps", `What the terms of engagement ${renews} keep private, as the desk serves it, does not hash to those terms. Nothing was signed.`);
    return held(part.caps ?? null, part.model !== undefined);
  }

  const priceOf = (view: QuoteView) => BigInt(view.terms.price.amount);

  function capLine({ model, spend, allSeats }: { model: string; spend: string; allSeats: string | null }, f: Facts) {
    const markup = f.config.seats.markupBps;
    const across = allSeats ? `, and ${usdgText(BigInt(allSeats))} USDG across every seat this wallet holds, in place of any cap across them you set before` : "; the cap across your seats you set last, if any, holds";
    return `The seat's model use and spending are billed on your next renewal, at cost${markup ? ` plus the desk's ${markup / 100}% handling fee` : ""}. The terms cap them at ${usdgText(BigInt(model))} USDG and ${usdgText(BigInt(spend))} USDG a month${across}. At a cap the seat takes no new work until you top it up or its next month starts.`;
  }

  function hireStep(view: QuoteView, f: Facts, till: Address | null): Step {
    const t = view.terms;
    const words = wordsOf(view);
    const price = priceOf(view);
    const product = t.product === "job" ? `the job "${words.title}"` : t.mode === "task" ? "a one-off task" : t.product === "run" ? `a commissioned run of ${words.docsUrl}` : `a ${t.seatDays}-day seat`;
    const lines = [`Sign the engagement for ${product} with agent ${t.agentId} (EIP-712, recorded on the Engagement Registry ${f.registry} on chain ${f.chainId}).`];
    if (t.product === "job") {
      const review = t.review!;
      const reviewer = review.reviewer === "council" ? "Shipped's council" : review.reviewer;
      const bonded = review.workerBond !== "0";
      lines.push(
        review.bondAfterFunding
          ? `Fund the Shipped job with ${usdgText(price)} USDG once the agent opens it${bonded ? `, and the agent then posts its ${usdgText(BigInt(review.workerBond))} USDG bond` : ". This hire carries no bond"}. Your payment stays locked until ${reviewer} accepts the work. A rejection credits you your payment${bonded ? " and the agent's bond" : ""}; if nobody rules in time, ${bonded ? "the agent keeps only its own bond and the rest comes back to you" : "it comes back to you"}. This sends transactions and needs a little ETH for gas.`
          : `Fund the Shipped job with ${usdgText(price)} USDG once the agent opens it. It stays locked until ${reviewer} accepts the work, and comes back to you if nobody does. This sends transactions and needs a little ETH for gas.`,
      );
    } else if (t.product === "run") {
      lines.push(t.meter
        ? `Prepay ${usdgText(price)} USDG over x402 into the desk's till ${till} for up to ${t.meter.minutes} minutes at ${usdgText(BigInt(t.meter.perMinute))} USDG per started minute. Unused minutes come back to you on delivery, and the full amount if the run fails.`
        : `Pay ${usdgText(price)} USDG over x402 into the desk's till ${till}. It moves to the desk when the report is delivered, and comes back to you if the run fails.`);
      if (t.mode === "task") lines.push(`API spending is limited to ${usdgText(BigInt(t.meter!.apiBudget!))} USDG within the price, through selected skills only.`);
      const second = t.meter?.specialist;
      if (second) lines.push(`The lead can hire agent ${second.agentId} (${second.wallet}) once for ${usdgText(BigInt(second.fee))} USDG. Only the lead's active minutes, delivered specialist work and settled API purchases are charged. The rest comes back to you.`, `Specialist brief: ${words.specialistBrief}`);
      if (t.meter?.payout && !second) lines.push(`The earned amount goes to the agent wallet ${t.agentWallet}.`);
    } else {
      const usage = (t as { bill?: TermsBill | null }).bill?.usage;
      lines.push(`Pay ${usdgText(price)} USDG over x402 into the desk's till ${till}. The till releases the month's fee to the desk in steps as the month passes${usage ? ", and the usage billed with it when the month opens" : ""}. If the seat does not open, all of it comes back to you; if it ends early, the unused part of the fee does.`);
      if (usage) lines.push(`Of that, ${usdgText(BigInt(usage.due))} USDG is usage since the last bill, after top-up credit. The seat's usage statement itemises it.`);
      if (words.caps) lines.push(capLine(words.caps, f));
      if (words.trading) {
        lines.push(`Trading mandate: the agent trades your own account on ${venueName(words.trading.venue)} within these limits, and the desk signs nothing outside them.`);
        for (const line of mandateLines(words.trading)) lines.push(`${line.label}: ${line.text}`);
      }
    }
    if (words.parts?.length) {
      const how = words.subagents ? `Each part is worked by a subagent of its own, at the same time as the others as far as the desk has room. Agent ${t.agentId} certifies each one and answers for the whole hire, in one report with a section for each part` : "The agent is asked for one report with a section for each part";
      lines.push(`The hire is one job in ${words.parts.length} parts: you sign once and fund once. ${how}, and your reviewer checks that each is there and rules on the hire as a whole.`);
      // Parts that follow each other with the same title and share, and no brief of their own, read as one line.
      const said = words.parts.map((part) => ({ text: `${part.title ?? words.title}, ${usdgText(BigInt(part.amount))} USDG`, own: part.brief !== null }));
      for (let n = 0; n < said.length; ) {
        let to = n;
        while (!said[n]!.own && said[to + 1]?.text === said[n]!.text && !said[to + 1]!.own) to++;
        lines.push(`${to > n ? `Parts ${n + 1} to ${to + 1}` : `Part ${n + 1}`}: ${said[n]!.text}${to > n ? " each" : ""}${said[n]!.own ? "" : ", from the hire's brief"}.`);
        n = to + 1;
      }
      if (t.refund) lines.push(refundTerms(t.refund.feeFrom, formatTime(t.refund.from)));
    }
    if (words.runner) lines.push(machineLine(t.product, words.runner));
    for (const notice of view.notices ?? []) lines.push(notice);
    if (t.catalog?.length) lines.push(`Skills the agent loads: ${t.catalog.map((p) => `${p.id} at catalog version ${p.version} (skill ${p.skillVersion}, hash ${p.hash})`).join("; ")}. A later catalog update does not change them.`);
    const readers = t.product === "job" ? "you and your reviewer" : "you";
    lines.push(
      t.format === "shipped-agents/terms/v1"
        ? `Report: ${t.visibility === "public" ? "public, readable by anyone with its link" : `readable by ${readers} only`}. The terms, brief included, are public at ${view.termsURI}`
        : t.visibility === "public"
          ? `Brief and report: public, readable by anyone with their link. The terms are at ${view.termsURI}`
          : `Brief and report: readable by ${readers} only, and held by the desk. The terms at ${view.termsURI} show the amounts and dates, and only a hash of what you wrote.`,
    );
    return { kind: "hire", title: `Hire agent ${t.agentId}: ${words.title}`, lines, pays: price, details: { quoteId: view.quoteId, product: t.product, agentId: t.agentId, price: t.price, termsHash: view.termsHash, termsURI: view.termsURI, terms: t, ...(till ? { payTo: till } : {}) } };
  }

  /**
   * Asks the desk about the brief before anything is signed, as the console does, so the wallet never signs for work
   * the desk would decline. A desk without the check leaves the decision to the review when the hire is accepted or paid.
   */
  async function screened(request: QuoteInput, signal?: AbortSignal) {
    const { brief, client } = request;
    const draft: DraftInput = request.product === "job" ? { product: "job", title: request.title, brief, amount: request.amount, ...(request.parts ? { parts: request.parts } : {}), client } : request.product === "run" ? { product: "run", mode: request.mode, skills: request.skills, apiBudget: request.apiBudget, specialist: request.specialist, docsUrl: request.docsUrl, brief, ownPayees: request.ownPayees, minutes: request.minutes, client } : { product: "seat", brief, client };
    // A local key signs for a full review without asking anyone; a wallet that would prompt is never asked here.
    const advice = await checkBrief(draft, { signal, sign: options.wallet !== undefined && !isProvider(options.wallet) }).catch((error: unknown) => {
      if (error instanceof DeskRefusal && error.status === 404) return null;
      throw error;
    });
    if (advice?.decision !== "declined") return;
    throw new DeskRefusal(422, "declined", `${advice.reason} Nothing was signed.${advice.change ? ` ${advice.change}` : ""}`);
  }

  async function begin(request: QuoteInput, resume: Hire | undefined, on?: (p: Progress) => void, signal?: AbortSignal): Promise<Hire> {
    if (!resume?.signature) await screened(request, signal);
    if (resume) {
      if (resume.product !== request.product) throw new ShippedError("bad_resume", `The saved hire is a ${resume.product} and this call is for a ${request.product}.`);
      const hire = { ...resume, ...keptRequest(request) };
      if (hire.signature && !hire.taskId) await adopt(hire, on, signal);
      return hire;
    }
    const view = await quote(request, signal);
    const hire: Hire = { product: request.product, ...keptRequest(request), quote: view, signature: null, taskId: null, jobId: null, funded: null };
    on?.({ step: "quoted", detail: `Quote ${view.quoteId}: agent ${view.terms.agentId}, ${usdgText(priceOf(view))} USDG, open until ${formatTime(view.terms.validUntil)}.`, hire });
    return hire;
  }

  /** A hire that stopped after signing may already be a task at the desk, even past its quote's end: it continues from that task. */
  async function adopt(hire: Hire, on?: (p: Progress) => void, signal?: AbortSignal) {
    const { task } = await api.get<{ task: TaskView | null }>(`/v1/quotes/${id(hire.quote.quoteId, "quote")}`, { signal });
    if (!task) return;
    hire.taskId = task.id;
    on?.({ step: "accepted", detail: `The desk already holds task ${task.id} for this quote.`, hire, task });
  }

  async function sign(hire: Hire, s: Signer, typedData: ReturnType<typeof engagementTypedData>, on?: (p: Progress) => void) {
    if (hire.signature) return hire.signature;
    hire.signature = await s.signTypedData(typedData as never);
    on?.({ step: "signed", detail: "Signed the engagement.", hire });
    return hire.signature;
  }

  /**
   * Which of a workroom quote's files the desk holds, asked with the signature made over the quote: a hire picked up
   * again needs only the rest.
   */
  async function heldInputs(quoteId: string, signature: Hex, signal?: AbortSignal): Promise<{ name: string; size: number; sha256: string; received: boolean }[]> {
    const answer = await api.get<{ inputs: { name: string; size: number; sha256: string; received: boolean }[] }>(`/v1/quotes/${id(quoteId, "quote")}/inputs`, { headers: { [SIGNATURE_HEADER]: signature }, ...(signal ? { signal } : {}) });
    return answer.inputs;
  }

  /**
   * Sends the workroom quote's files the desk does not hold yet, each checked first against the size and sha256 its
   * terms list, so nothing is sent unless every one of them matches. Each upload carries the signature made over the
   * quote, the one accept or pay sends. A file the desk holds already is not needed, so a resumed hire sends nothing
   * twice.
   */
  async function uploadInputs(view: QuoteView, files: Record<string, Uint8Array | Blob>, { signature, signal, onProgress, hire }: { signature: Hex; signal?: AbortSignal; onProgress?: (p: Progress) => void; hire?: Hire }) {
    const listed = wordsOf(view).inputs;
    const extra = Object.keys(files).filter((name) => !listed.some((f) => f.name === name));
    if (extra.length) throw new CheckFailed("files", `The quote lists no file named ${extra.join(", ")}. Nothing was sent.`);
    const held = new Set((await heldInputs(view.quoteId, signature, signal)).filter((f) => f.received).map((f) => f.name));
    const missing = listed.filter((f) => !held.has(f.name));
    const bodies: Uint8Array<ArrayBuffer>[] = [];
    for (const file of missing) {
      const given = files[file.name];
      if (given === undefined) throw new CheckFailed("files", `The quote lists ${file.name}, the desk does not hold it yet, and no file was given for it. Nothing was sent.`);
      const body = new Uint8Array(given instanceof Uint8Array ? given : await given.arrayBuffer());
      if (body.byteLength !== file.size || (await sha256Hex(body)) !== file.sha256) throw new CheckFailed("files", `${file.name} is not the file the quote lists: its size or sha256 differs. Nothing was sent.`);
      bodies.push(body);
    }
    for (const [n, file] of missing.entries()) {
      onProgress?.({ step: "uploading", detail: `Sending ${file.name} (${n + 1} of ${missing.length}).`, hire });
      // The desk allows a file a minute and a second a MiB; this waits a little longer, so its answer comes first.
      await api.send("PUT", `/v1/quotes/${id(view.quoteId, "quote")}/inputs/${encodeURIComponent(file.name)}`, { bytes: bodies[n]!, headers: { [SIGNATURE_HEADER]: signature }, signal, timeout: (uploadSeconds(file.size) + 30) * 1000 });
    }
  }

  /**
   * Which of a runner quote's test secrets the desk holds, by name, asked with the signature made over the quote: a hire
   * picked up again needs only the rest. The desk never answers a value.
   */
  async function heldSecrets(quoteId: string, signature: Hex, signal?: AbortSignal): Promise<{ name: string; received: boolean }[]> {
    const answer = await api.get<{ secrets: { name: string; received: boolean }[] }>(`/v1/quotes/${id(quoteId, "quote")}/secrets`, { headers: { [SIGNATURE_HEADER]: signature }, ...(signal ? { signal } : {}) });
    return answer.secrets;
  }

  /**
   * Sends the runner quote's test secrets the desk does not hold yet, each with the signature made over the quote. Every
   * value is checked first, so nothing is sent unless all of them can be, and a secret the desk holds already is not
   * sent again. Progress and errors name a secret, never its value.
   */
  async function sendSecrets(view: QuoteView, given: Record<string, string>, { signature, signal, onProgress, hire }: { signature: Hex; signal?: AbortSignal; onProgress?: (p: Progress) => void; hire?: Hire }) {
    const named = wordsOf(view).runner?.secrets ?? [];
    const problem = secretsProblem(named, given, []);
    if (problem) throw new CheckFailed("secrets", `${problem} Nothing was sent.`);
    if (!named.length) return;
    const held = new Set((await heldSecrets(view.quoteId, signature, signal)).filter((s) => s.received).map((s) => s.name));
    const missing = named.filter((name) => !held.has(name));
    const unvalued = missing.filter((name) => given[name] === undefined);
    const them = unvalued.length === 1 ? "it" : "them";
    if (unvalued.length) throw new CheckFailed("secrets", `The hire names ${andList(unvalued)}, the desk does not hold ${them} yet, and no value was given for ${them}. Nothing was sent.`);
    for (const [n, name] of missing.entries()) {
      onProgress?.({ step: "secrets", detail: `Sending ${name} (${n + 1} of ${missing.length}).`, hire });
      const body = utf8.encode(given[name]!);
      try {
        await api.send("PUT", `/v1/quotes/${id(view.quoteId, "quote")}/secrets/${encodeURIComponent(name)}`, { bytes: body, headers: { [SIGNATURE_HEADER]: signature, "content-type": "text/plain; charset=utf-8" }, signal });
      } finally {
        body.fill(0);
      }
    }
  }

  /**
   * Hires an agent for a job: checks the brief, quotes, checks the quote, signs the engagement, accepts, waits for the
   * agent to open the Shipped job, checks the job on chain against the terms with the Shipped SDK, and funds it. Pass
   * the Hire from a progress event as `resume` to continue after a crash; nothing is signed or funded twice.
   */
  async function hireJob(asked: Extract<QuoteInput, { product: "job" }>, { resume, onProgress, signal, files = {}, secrets = {} }: HireOptions = {}): Promise<{ hire: Hire; task: TaskView }> {
    if (!resume?.signature) refuseSecrets(asked, secrets);
    const request = await machined(asked);
    const s = await wallet();
    const hire = await begin(request, resume, onProgress, signal);
    const view = hire.quote;
    const price = priceOf(view);
    if (!hire.taskId) {
      const { f, typedData } = await checked(request, view, s, Boolean(hire.signature), hire.ownKey === true);
      onProgress?.({ step: "checked", detail: "The quote matches your request, its terms and the desk's published facts.", hire });
      if (!hire.signature) {
        fits(price, price, `Job "${wordsOf(view).title}"`);
        await confirmed(hireStep(view, f, null));
      }
      const signature = await sign(hire, s, typedData, onProgress);
      await sendSecrets(view, secrets, { signature, signal, onProgress, hire });
      if (wordsOf(view).inputs.length) await uploadInputs(view, files, { signature, signal, onProgress, hire });
      const accepted = await api.post<AcceptedView>(`/v1/quotes/${view.quoteId}/accept`, { signature }, { signal });
      hire.taskId = accepted.task.id;
      onProgress?.({ step: "accepted", detail: `The engagement is recorded. Task ${accepted.task.id}.`, hire, task: accepted.task });
    }
    let task = await getTask(hire.taskId, signal);
    if (task.state === "opening") {
      onProgress?.({ step: "opening", detail: "The agent is opening the Shipped job.", hire, task });
      task = await waitFor(hire.taskId, { until: (t) => t.state !== "opening", signal, onProgress });
    }
    if (task.state !== "awaiting_funds") {
      hire.jobId = task.jobId;
      if (hire.funded || ["working", "delivered", "paid"].includes(task.state)) onProgress?.({ step: "funded", detail: `Job ${task.jobId} is already funded.`, hire, task });
      return { hire, task };
    }
    const fund = task.fund ?? (() => {
      throw new ShippedError("not_open", "The job is waiting for funds but the desk gave no agreement to fund. Read the task again in a minute.");
    })();
    hire.jobId = fund.jobId;
    const agreement = agreementOf(view.terms);
    const served = fund.agreement;
    const differs = [
      served.amount !== agreement.amount.toString() && "amount",
      served.reviewers.length !== 1 || !(agreement.reviewers[0] === "council" ? served.reviewers[0] === "council" : served.reviewers[0]?.toLowerCase() === agreement.reviewers[0]!.toLowerCase()) ? "reviewer" : false,
      served.worker.toLowerCase() !== agreement.worker!.toLowerCase() && "worker",
      served.notAfter !== agreement.notAfter && "deadline",
      served.maxReviewerFee !== agreement.maxReviewerFee!.toString() && "reviewer fee",
      served.minWorkerBond !== agreement.minWorkerBond!.toString() && "bond",
      (served.bondAfterFunding ?? false) !== agreement.bondAfterFunding && "when the bond is posted",
      (served.silenceReturnsBond ?? false) !== agreement.silenceReturnsBond && "what silence pays",
      served.fundBy !== agreement.fundBy && "the time to fund it by",
    ].filter(Boolean);
    if (differs.length) throw new CheckFailed("agreement", `The desk asks you to fund a job that does not match the terms you signed (${differs.join(", ")}). Nothing was funded.`);
    if (!fund.jobId) throw new ShippedError("not_open", "The desk has not opened the job yet. Run the hire again to continue.");
    const jobId = fund.jobId;
    const job = jobsFor(s, price);
    const onChain = await job("fund", (j) => j.get(jobId), { jobId });
    if (agreement.bondAfterFunding ? BigInt(onChain.escrow) >= price : onChain.funded) {
      onProgress?.({ step: "funded", detail: onChain.state === "awaiting_bond" ? `Job ${fund.jobId} holds your payment. The agent posts its bond next.` : `Job ${fund.jobId} is already funded.`, hire });
      return { hire, task: await getTask(hire.taskId, signal) };
    }
    if (agreement.fundBy !== undefined && now() > agreement.fundBy) throw new ShippedError("too_late", `Job ${fund.jobId} had to be funded by ${formatTime(agreement.fundBy)} for the agent to take it, and that time has passed. Nothing was funded. Ask for a new quote.`);
    const { ok, problems } = await job("fund", (j) => j.check(jobId, agreement), { jobId });
    if (!ok) throw new CheckFailed("job", `Job ${fund.jobId} on chain does not match the terms you signed: ${problems.map((p) => p.message).join(" ")} Nothing was funded.`);
    const refund = charge(price, price, `Funding job ${fund.jobId}`);
    onProgress?.({ step: "funding", detail: `Funding job ${fund.jobId} with ${usdgText(price)} USDG.`, hire });
    try {
      const sent = await job("fund", (j) => j.fund(jobId, agreement, { maxFund: price }), { jobId });
      hire.funded = sent.tx.hash;
    } catch (error) {
      refund();
      // A second run of the same hire, as from another terminal, can fund the job first; the SDK then reports a send
      // it cannot name as an unreachable chain. The job on chain says what happened.
      const after = await job("fund", (j) => j.get(jobId), { jobId }).catch(() => null);
      if (!after || !(agreement.bondAfterFunding ? BigInt(after.escrow) >= price : after.funded)) throw error;
      onProgress?.({ step: "funded", detail: `Job ${fund.jobId} was funded by another run while this one was sending, so this run funded nothing.`, hire });
      return { hire, task: await getTask(hire.taskId, signal) };
    }
    onProgress?.({ step: "funded", detail: agreement.bondAfterFunding ? `Funded job ${fund.jobId}: ${hire.funded}. The agent ${agreement.minWorkerBond === 0n ? "starts" : "posts its bond"} once it sees your payment, usually within a minute.` : `Funded job ${fund.jobId}: ${hire.funded}.`, hire });
    return { hire, task: await getTask(hire.taskId, signal) };
  }

  function agreementOf(terms: QuoteView["terms"]): JobAgreement & { worker: string; notAfter: number; maxReviewerFee: bigint; minWorkerBond: bigint; bondAfterFunding: boolean; silenceReturnsBond: boolean; fundBy?: number } {
    const review = terms.review!;
    return {
      amount: BigInt(terms.price.amount),
      reviewers: [review.reviewer === "council" ? "council" : getAddress(review.reviewer)],
      worker: getAddress(terms.agentWallet),
      client: getAddress(terms.client),
      notAfter: terms.deadline!,
      maxReviewerFee: BigInt(review.reviewerFee),
      minWorkerBond: BigInt(review.workerBond),
      bondAfterFunding: review.bondAfterFunding === true,
      silenceReturnsBond: Boolean(review.silenceSplitBps),
      ...(review.fundBy !== undefined ? { fundBy: review.fundBy } : {}),
    };
  }

  /** Shipped's jobs client for this wallet: the SDK's, with a wallet's own transport carrying its sends when it has one. */
  function shippedJobs(s: Signer, maxFund: bigint, own: ReturnType<typeof watched> | null): Jobs {
    const urls = rpcEndpoints(typeof options.rpc === "string" ? options.rpc : options.rpc ? [...options.rpc] : undefined);
    const transport = own?.transport ?? options.transport;
    return createShipped({ account: s.account, chainId, maxJobFund: maxFund, ...(transport ? { transport } : { rpc: urls }) }).jobs;
  }

  /** Calls Shipped's jobs client for this wallet, with any error the SDK raises turned into this client's own. */
  function jobsFor(s: Signer, maxFund: bigint) {
    const own = s.transport ? watched(s.transport) : null;
    const jobs = options.jobs ? options.jobs(s, maxFund) : shippedJobs(s, maxFund, own);
    return async <T>(step: JobStep, work: (jobs: Jobs) => Promise<T>, about: { jobId?: string | null; deadline?: number | null } = {}): Promise<T> => {
      own?.take();
      try {
        return await work(jobs);
      } catch (error) {
        throw jobError(error, { step, address: s.address, ...about, refusal: own?.take() });
      }
    };
  }

  /** Commissions a run: check the brief, quote, check the quote, sign, and pay over x402 into the desk's till. */
  const commissionRun = (request: Extract<QuoteInput, { product: "run" }>, opts: PayOptions = {}) => paid(request, opts);
  /** Takes a monthly seat: check the brief, quote, check the quote, sign, and pay over x402 into the desk's till. */
  const takeSeat = (request: Extract<QuoteInput, { product: "seat" }>, opts: PayOptions = {}) => paid(request, opts);

  /**
   * Takes `count` new seats as one bundle: the desk quotes an ordinary seat for each of that many free agents, every
   * quote is checked against the request as one seat's is, and one confirm step shows them all with the total. The
   * wallet then signs twice, whatever the number of seats: one engagement for the team, whose terms name every seat's
   * agent and the hash of its own terms, and one payment of the total.
   */
  async function takeSeats(request: Extract<QuoteInput, { product: "seat" }>, count: number, { maxPrice, onProgress, skillPins }: {
    maxPrice?: string;
    onProgress?: (p: Progress) => void;
    skillPins?: readonly { id: string; version: number; hash: string }[];
  } = {}) {
    if (!Number.isInteger(count) || count < 2) throw new ShippedError("bad_request", "A bundle is 2 seats or more; take one seat with takeSeat. Nothing was signed.");
    if (request.agentId || request.agent) throw new ShippedError("bad_request", "A bundle takes new seats with agents the desk picks: renew a seat, or choose its agent, with takeSeat. Nothing was signed.");
    const s = await wallet();
    const f = await facts();
    const bundle = await api.post<z.infer<typeof bundleQuoteSchema>>("/v1/bundles", { seats: count, request });
    if (bundle.quotes.length !== count) throw new CheckFailed("terms", `The desk quoted ${bundle.quotes.length} seats, not the ${count} asked for. Nothing was signed.`);
    if (!bundle.team) throw new ShippedError("no_team_terms", "This desk takes one signature for each seat of a bundle, and this client signs once for all of them. Nothing was signed. Take the seats one at a time with takeSeat.");
    const listed = request.skills?.length ? (await api.get<{ products: CatalogEntry[] }>("/v1/catalog")).products : undefined;
    const seats: { view: QuoteView; message: EngagementMessage }[] = [];
    const agents = new Set<string>();
    const expectedSkills = skillPins ?? bundle.quotes[0]!.terms.catalog ?? [];
    for (const view of bundle.quotes) {
      if (agents.has(view.terms.agentId)) throw new CheckFailed("agent", `The bundle names agent ${view.terms.agentId} twice. Nothing was signed.`);
      agents.add(view.terms.agentId);
      // Each seat's terms are checked as its quote carries them, against their hash. The team's terms, fetched below from
      // the address on chain, hold that same hash, so the signature covers exactly what was checked here.
      const message = checkQuote(view, { request: { ...request, agent: view.terms.agentId }, document: canonical(view.terms), signer: s.address, facts: f, now: now(), catalog: listed });
      // Every seat must pin the files the buyer read, even if a listing changed during checkout.
      const pins = view.terms.catalog ?? [];
      if (pins.length !== (request.skills?.length ?? 0)) throw new CheckFailed("request", "Each seat must name a version and hash for every requested catalog skill. Nothing was signed.");
      if (pins.length !== expectedSkills.length || expectedSkills.some((skill, i) => {
        const pin = pins[i];
        return !pin || pin.id !== skill.id || pin.version !== skill.version || pin.hash.toLowerCase() !== skill.hash.toLowerCase();
      })) throw new CheckFailed("request", "The catalog skills changed. Reload the page and review the skills again. Nothing was signed.");
      seats.push({ view, message });
    }
    if (!/^0x[0-9a-fA-F]{64}$/.test(bundle.team.termsHash)) throw new CheckFailed("terms", "The bundle carries no terms hash. Nothing was signed.");
    const document = (await api.send("GET", `/v1/terms/${bundle.team.termsHash}`)).text;
    const engagement = checkTeam(bundle.team, { document, seats, signer: s.address, facts: f });
    const total = seats.reduce((sum, q) => sum + priceOf(q.view), 0n);
    if (total !== BigInt(bundle.total)) throw new CheckFailed("price", `The bundle's total is ${usdgText(BigInt(bundle.total))} USDG and its seats come to ${usdgText(total)} USDG. Nothing was signed.`);
    onProgress?.({ step: "checked", detail: `${count} seat quotes match your request, their terms and the desk's published facts.` });
    const till = tillOf(f);
    const ceiling = maxPrice === undefined ? null : units(maxPrice, "maxPrice");
    fits(total, ceiling, "These seats");
    const first = seats[0]!.view;
    const caps = wordsOf(first).caps;
    await confirmed({
      kind: "hire",
      title: `Take ${count} seats`,
      lines: [
        `Sign one engagement for all ${count} seats, recorded on the Engagement Registry ${f.registry} on chain ${f.chainId}. It names agent ${first.terms.agentId}, the first seat's, and its terms name every seat: ${bundle.team.termsURI}`,
        `Each is a ${first.terms.seatDays}-day seat for ${usdgText(priceOf(first))} USDG. The agents: ${seats.map((q) => q.view.terms.agentId).join(", ")}.`,
        ...(first.terms.catalog ?? []).map((p) => `Each seat loads ${p.id} at catalog version ${p.version}, hash ${p.hash}.`),
        ...(caps ? [`For each seat: ${capLine(caps, f)}`] : []),
        `Then pay ${usdgText(total)} USDG once over x402 into the desk's till ${till}, for all of them. If any seat is unavailable at payment, or the engagement cannot be recorded, every seat is declined or refunded.`,
      ],
      pays: total,
      details: { bundleId: bundle.bundleId, termsHash: bundle.team.termsHash, termsURI: bundle.team.termsURI, seats: seats.map((q) => ({ quoteId: q.view.quoteId, agentId: q.view.terms.agentId, price: q.view.terms.price, termsHash: q.view.termsHash })), payTo: till },
    });
    const signature = await s.signTypedData(engagementTypedData(f.chainId, f.registry, engagement) as never);
    onProgress?.({ step: "signed", detail: `Signed for all ${count} seats.` });
    const answer = await x402(`/v1/bundles/${bundle.bundleId}/pay`, { signature }, { amount: total, ceiling, what: "These seats", s, f, till, onPaying: (detail) => onProgress?.({ step: "paying", detail }), onPaid: (detail) => onProgress?.({ step: "paid", detail }) }).catch((error: unknown) => {
      // A payment still settling may yet open the seats: the caller follows the bundle by its id, never paying again.
      if (error instanceof DeskRefusal && error.code === "settlement_pending") throw new DeskRefusal(error.status, error.code, error.message, null, { bundleId: bundle.bundleId, seats: count });
      throw error;
    });
    const { tasks } = api.parse<{ tasks: TaskView[] }>(answer, "pay");
    onProgress?.({ step: "accepted", detail: `${tasks.length} seats paid: ${tasks.map((t) => t.id).join(", ")}.` });
    return { bundleId: bundle.bundleId, quotes: bundle.quotes, tasks };
  }

  /**
   * Follows a paid bundle until every seat has opened or stopped, one request for all of them at a time. Returns the
   * seats' tasks in the bundle's order.
   */
  async function waitForSeats(bundleId: string, { signal, onProgress }: { signal?: AbortSignal; onProgress?: (p: Progress) => void } = {}): Promise<TaskView[]> {
    let last = -1;
    for (let pause = 1_000; ; pause = Math.min(10_000, Math.round(pause * 1.5))) {
      const { paid: taken, seats } = await api.get<z.infer<typeof bundleViewSchema>>(`/v1/bundles/${id(bundleId, "bundle")}`, { signal });
      if (!taken) throw new ShippedError("not_paid", `Bundle ${bundleId} is not paid for, so it has no seats to follow.`);
      const tasks = seats.map((s) => s.task);
      const open = tasks.filter((t) => t && t.state !== "paying" && t.state !== "opening").length;
      if (open !== last) onProgress?.({ step: "state", detail: `${open} of ${tasks.length} seats have opened or stopped.` });
      last = open;
      if (open === tasks.length) return tasks as TaskView[];
      await sleep(pause, signal);
    }
  }

  async function paid(asked: Extract<QuoteInput, { product: "run" | "seat" }>, { resume, onProgress, signal, maxPrice, beforePay, files = {}, secrets = {} }: PayOptions): Promise<{ hire: Hire; task: TaskView }> {
    if (!resume?.signature) refuseSecrets(asked, secrets);
    const request = await machined(asked);
    const s = await wallet();
    const hire = await begin(request, resume, onProgress, signal);
    const view = hire.quote;
    if (hire.taskId) return { hire, task: await getTask(hire.taskId, signal) };
    const { f, typedData } = await checked(request, view, s, Boolean(hire.signature), hire.ownKey === true);
    const till = tillOf(f);
    const price = priceOf(view);
    const ceiling = maxPrice === undefined ? null : units(maxPrice, "maxPrice");
    onProgress?.({ step: "checked", detail: "The quote matches your request, its terms and the desk's published facts.", hire });
    const what = request.product === "run" ? "This run" : "This seat";
    if (!hire.signature) {
      fits(price, ceiling, what);
      await confirmed(hireStep(view, f, till));
    }
    const signature = await sign(hire, s, typedData, onProgress);
    await sendSecrets(view, secrets, { signature, signal, onProgress, hire });
    if (wordsOf(view).inputs.length) await uploadInputs(view, files, { signature, signal, onProgress, hire });
    await beforePay?.(hire);
    const answer = await x402(`/v1/quotes/${view.quoteId}/pay`, { signature }, { amount: price, ceiling, what, s, f, till, signal, onPaying: (detail) => onProgress?.({ step: "paying", detail, hire }), onPaid: (detail) => onProgress?.({ step: "paid", detail, hire }) });
    const task = api.parse<{ task: TaskView }>(answer, "pay").task;
    hire.taskId = task.id;
    onProgress?.({ step: "accepted", detail: `Task ${task.id}: ${describeState(task)}`, hire, task });
    return { hire, task };
  }

  /**
   * Pays one x402 resource: asks without a payment, checks the 402 against the expected amount, asset and till,
   * counts it against the limits, signs only that authorization and sends it. A resource already paid answers before
   * any payment is asked for. Returns the desk's final answer.
   */
  async function x402(path: string, body: unknown, { amount, ceiling, what, s, f, till, signal, onPaying, onPaid }: { amount: bigint; ceiling: bigint | null; what: string; s: Signer; f: Facts; till: Address; signal?: AbortSignal; onPaying?: (detail: string) => void; onPaid?: (detail: string) => void }) {
    const first = await api.send("POST", path, { body, accept: [402], signal });
    if (first.status !== 402) return first;
    const header = first.headers.get("payment-required");
    if (!header) throw new ShippedError("bad_answer", "The desk asked for payment without saying how (no PAYMENT-REQUIRED header). Nothing was paid.");
    const required = decodePaymentRequiredHeader(header);
    const option = checkRequirement(required, { amount, path, facts: f, till });
    const release = charge(BigInt(option.amount), ceiling, what);
    onPaying?.(`Paying ${usdgText(amount)} USDG to the till ${till}.`);
    let payment: string;
    try {
      payment = await authorize(required, option, s, f);
    } catch (error) {
      release();
      throw error;
    }
    let answer;
    try {
      answer = await api.send("POST", path, { body, headers: { "PAYMENT-SIGNATURE": payment }, accept: [402, 409], signal });
    } catch (error) {
      // A desk that could not reach the chain to check the payment did not take it: it counts against nothing.
      if (error instanceof DeskRefusal && ((error.status < 500 && error.status !== 429) || error.code === "chain_unavailable")) release();
      throw error;
    }
    if (answer.status === 409) {
      const refusal = api.parse<{ error?: string; detail?: string }>(answer, path);
      if (refusal.error === "already_paying") {
        const again = await api.send("POST", path, { body, accept: [402], signal });
        if (again.status !== 402) return again;
      }
      release();
      throw new DeskRefusal(409, refusal.error ?? "conflict", refusal.detail ?? "Another request took this in the meantime. Nothing was charged.");
    }
    if (answer.status === 402 && answer.headers.get("payment-response")) {
      // The desk took the payment and its settlement did not go through. While it waits for its receipt the money may
      // still arrive, so it stays counted against the limit, and the desk's answer says where to follow it.
      const failed = decodePaymentResponseHeader(answer.headers.get("payment-response")!) as { errorReason?: string };
      const said = (() => {
        try {
          return api.parse<{ error?: string; detail?: string }>(answer, path);
        } catch {
          return {};
        }
      })();
      if (failed.errorReason?.startsWith("settlement_pending")) throw new DeskRefusal(402, "settlement_pending", said.detail ?? "The payment was sent and is not confirmed yet. It may still settle, so do not pay again: follow the hire on the desk until it shows the outcome.");
      release();
      throw new DeskRefusal(402, "payment_not_settled", said.detail ?? "The payment did not settle. If it still lands, it goes back to the wallet that paid. Ask for a new quote to pay again.");
    }
    if (answer.status === 402) {
      release();
      const why = answer.headers.get("payment-required");
      const code = why ? decodePaymentRequiredHeader(why).error : undefined;
      const reason = (code && X402_REASONS[code]) ?? (code ? `the payment was refused (${code})` : "the payment was refused");
      throw new DeskRefusal(402, "payment_refused", `The desk refused the payment: ${reason}. The authorization was not used. Check the wallet holds ${usdgText(amount)} USDG on chain ${f.chainId}, then pay again.`);
    }
    const settlement = answer.headers.get("payment-response");
    if (settlement) {
      const result = decodePaymentResponseHeader(settlement) as { transaction?: string };
      onPaid?.(`Paid ${usdgText(amount)} USDG${result.transaction ? ` in ${result.transaction}` : ""}.`);
    }
    return answer;
  }

  /** Builds the x402 payment header for exactly the checked option; the wallet signs only that authorization. */
  async function authorize(required: ReturnType<typeof decodePaymentRequiredHeader>, option: Requirement, s: Signer, f: Facts): Promise<string> {
    const guarded = toClientEvmSigner({
      address: s.address,
      signTypedData: async (data) => {
        checkAuthorization(data as never, { from: s.address, option, facts: f, now: now() });
        return s.signTypedData(data as never);
      },
    });
    const payer = new x402Client();
    registerExactEvmScheme(payer, { signer: guarded, networks: [option.network as `${string}:${string}`] });
    payer.setSpendControls({ maxAmountPerPayment: false, allowedAssets: [{ network: option.network as `${string}:${string}`, asset: option.asset, maxAmountPerPayment: option.amount }] });
    const payload = await payer.createPaymentPayload({ ...required, accepts: [option as never] });
    return encodePaymentSignatureHeader(payload);
  }

  /** Follows a task until it reaches a state worth acting on. A desk that restarts meanwhile is waited out. */
  async function waitFor(taskId: string, { until = (t) => TERMINAL.has(t.state), interval = 4_000, timeout, onProgress, signal }: WaitOptions = {}): Promise<TaskView> {
    const deadline = timeout === undefined ? null : Date.now() + timeout * 1000;
    let last: string | null = null;
    let lastSaid: string | null = null;
    let pause = interval;
    for (;;) {
      let task: TaskView | null = null;
      try {
        task = await getTask(taskId, signal);
      } catch (error) {
        if (!(error instanceof Unreachable)) throw error;
        onProgress?.({ step: "retry", detail: `${error.message.split(".")[0]}. Still waiting.` });
      }
      if (task) {
        const key = `${task.state}:${task.updatedAt}:${task.notice}:${task.parts ? partsLine(task.parts) : ""}`;
        if (key !== last) {
          // A job's payment landing changes what its state means, so a new description is news even in the same state.
          const said = describeState(task);
          if (said !== lastSaid) onProgress?.({ step: "state", detail: said, task });
          last = key;
          lastSaid = said;
          pause = interval;
        } else pause = Math.min(15_000, Math.round(pause * 1.5));
        if (until(task)) return task;
      }
      if (deadline !== null && Date.now() + pause > deadline) throw new ShippedError("timeout", `Task ${taskId} is still ${task?.state ?? "unreadable"} after ${timeout} seconds. Follow it again later; nothing is lost by stopping.`);
      await sleep(pause, signal);
    }
  }

  async function readHeaders(taskId: string): Promise<Record<string, string>> {
    if (!options.wallet) throw new ShippedError("no_wallet", `Task ${taskId}'s report is for its parties. Create the client with the client's or the reviewer's wallet to read it.`);
    const [{ s, at }, f] = await Promise.all([reader(), facts()]);
    return { "x-wallet": s.address, "x-wallet-at": String(at), "x-wallet-signature": await s.signMessage(readMessage(taskId, f.publicUrl, at)) };
  }

  /**
   * Redeems an invite code for this client's wallet, on a desk in private beta: the wallet signs the code, the desk and
   * the time, and the desk puts it on its invite list. The code is the part of an invite link after `#invite=`; it goes
   * to the desk in the request's body only. Every code that cannot be used is refused with one sentence.
   */
  async function redeemInvite(code: string): Promise<{ invited: true; wallet: Address }> {
    const typed = code.trim();
    if (!isInviteCode(typed)) throw new ShippedError("bad_invite", "That is not an invite code: a code is 26 letters and digits, the part of the link after #invite=. Copy it again.");
    if (!options.wallet) throw new ShippedError("no_wallet", "Create the client with the wallet the invite is for.");
    const [s, f] = await Promise.all([wallet(), facts()]);
    const at = now();
    const body = { code: typed, wallet: s.address, at, signature: await s.signMessage(inviteMessage(typed, f.publicUrl, at)) };
    return JSON.parse((await api.send("POST", "/v1/invites/redeem", { body })).text) as { invited: true; wallet: Address };
  }

  /**
   * The report and its envelope exactly as the desk serves them, unverified. A report only its parties read needs
   * `headers` holding a read proof, or the client's wallet to sign one.
   */
  async function readRaw(taskId: string, headers?: Record<string, string>) {
    const task = await getTask(taskId);
    if (!task.report) throw new ShippedError("not_delivered", `Task ${taskId} has no report yet: ${describeState(task)} Follow it until it is delivered (waitFor, or status --wait in the CLI).`);
    if (task.sealed) throw await sealedError(task);
    const envelopeRaw = (await api.send("GET", `/v1/tasks/${taskId}/envelope`, { cache: "no-cache" })).text;
    const proof = headers ?? (task.visibility === "parties" ? await readHeaders(taskId) : undefined);
    const raw = (await api.send("GET", `/v1/tasks/${taskId}/report`, { headers: proof })).text;
    const deliveryRaw = task.delivery ? (await api.send("GET", `/v1/tasks/${taskId}/delivery`, { headers: proof })).text : null;
    const parse = (text: string) => {
      try {
        return JSON.parse(text) as unknown;
      } catch {
        return null;
      }
    };
    return { task, raw, envelopeRaw, deliveryRaw, report: parse(raw), envelope: parse(envelopeRaw), proof };
  }

  /**
   * The files a workroom hire delivered, as the one tar its report names: the report is read and verified first, and
   * the tar is refused unless its size and sha256 are the ones the report gives.
   */
  async function deliveredFiles(taskId: string, { allowUnattested = false, headers }: { allowUnattested?: boolean; headers?: Record<string, string> } = {}): Promise<{ tar: Uint8Array; size: number; sha256: string; entries: number; verdict: Verdict }> {
    const task = await getTask(taskId);
    const proof = headers ?? (task.visibility === "parties" && task.report && !task.sealed ? await readHeaders(taskId) : undefined);
    const result = await report(taskId, { allowUnattested, headers: proof });
    if (!result.verdict.ok) throw new CheckFailed("report", `The report failed verification (${result.verdict.failures.join(", ")}), so the files it names were not fetched. Read it with report.`);
    const named = result.report?.deliverable.workroom?.files;
    if (!named) throw new ShippedError("no_files", `Task ${taskId} delivered no files.`);
    // A minute and a second a megabyte, in whole seconds: an abort signal takes whole milliseconds only.
    const answer = await api.send("GET", `/v1/tasks/${taskId}/files`, { headers: proof, raw: true, timeout: (60 + Math.ceil(named.size / 1_000_000)) * 1000 });
    const tar = answer.bytes ?? new Uint8Array();
    if (tar.byteLength !== named.size || (await sha256Hex(tar)) !== named.sha256) throw new CheckFailed("files", `The files the desk sent are not the ones task ${taskId}'s report names: their size or sha256 differs.`);
    return { tar, size: named.size, sha256: named.sha256, entries: named.entries, verdict: result.verdict };
  }

  /**
   * A runner hire's evidence from the test machine, as the one tar its report names: the report is read and verified
   * first, and the tar is taken only when its size, its sha256 and each file's sha256 match the report's.
   */
  async function evidence(taskId: string, { allowUnattested = false, headers }: { allowUnattested?: boolean; headers?: Record<string, string> } = {}): Promise<{ tar: Uint8Array; size: number; sha256: string; files: number; verdict: Verdict }> {
    const task = await getTask(taskId);
    const proof = headers ?? (task.visibility === "parties" && task.report && !task.sealed ? await readHeaders(taskId) : undefined);
    const result = await report(taskId, { allowUnattested, headers: proof });
    if (!result.verdict.ok) throw new CheckFailed("report", `The report failed verification (${result.verdict.failures.join(", ")}), so the evidence it names was not fetched. Read it with report.`);
    const runner = result.report?.deliverable.runner;
    if (!runner?.evidence) throw new ShippedError("no_evidence", `Task ${taskId} has no evidence from the test machine${runner?.evidenceNote ? `: ${runner.evidenceNote}` : "."}`);
    const answer = await api.send("GET", `/v1/tasks/${taskId}/evidence`, { headers: proof, raw: true, timeout: (60 + Math.ceil(runner.evidence.size / 1_000_000)) * 1000 });
    const tar = answer.bytes ?? new Uint8Array();
    const problems = checkEvidence(tar, runner);
    if (problems.length) throw new CheckFailed("evidence", `The evidence the desk sent is not the one task ${taskId}'s report names: ${problems.join(" ")}`);
    return { tar, size: runner.evidence.size, sha256: runner.evidence.sha256, files: runner.evidence.files.length, verdict: result.verdict };
  }

  /**
   * Fetches a task's report and verifies it: against its public envelope, the job's evidence on chain, the attestation,
   * the transcript's hash chain and each payment it lists. A report that fails a check comes back with the check named
   * and `verdict.ok` false; it is never passed silently.
   */
  async function report(taskId: string, { allowUnattested = false, termsHash, headers, partLogs = true }: { allowUnattested?: boolean; termsHash?: string; headers?: Record<string, string>; partLogs?: boolean } = {}): Promise<ReportResult> {
    const { task, raw, envelopeRaw, deliveryRaw, report: served, proof } = await readRaw(taskId, headers);
    const f = await facts();
    const run = Boolean((served as { deliverable?: { run?: unknown } } | null)?.deliverable?.run);
    // The run check is loaded for a run's report alone. When it cannot be, the report is still read and every other
    // check made; this one is listed as not made, with why.
    let runCheck: RunCheck | undefined;
    let missing: string | undefined;
    if (run) {
      try {
        runCheck = await (options.runCheck ?? importRunCheck)();
      } catch (error) {
        const why = String((error as Error)?.message ?? error).split("\n")[0]!.replace(/[\u0000-\u001f\u007f-\u009f]/g, " ").trim().slice(0, 200);
        missing = `The check of the desk's parts could not be loaded${why ? `: ${why}` : ""}. Read the report again to try once more.`;
      }
    }
    const stepOne = deliveryRaw ? await stepOneFormat((served as { deliverable?: { termsHash?: string } } | null)?.deliverable?.termsHash) : undefined;
    const offline = offlineChecks(raw, envelopeRaw, { task, termsHash, delivery: deliveryRaw, stepOne }, runCheck, missing);
    if (!offline.report) return { verdict: verdictOf(offline.checks, offline.notChecked, []), report: null, raw, envelope: offline.envelope, envelopeRaw, deliveryRaw, task };
    const d = offline.report.deliverable;
    let split: Terms | undefined;
    if (task.product === "run" || d.meter !== undefined || d.specialist !== undefined || task.payment?.specialist) {
      try {
        const terms = await termsOf(d.termsHash);
        if (terms?.meter?.specialist || d.specialist !== undefined || task.payment?.specialist) {
          split = terms;
          const ok = terms.product === "run" && await verifiesSpecialist(terms, d, f.chainId);
          offline.checks.push({ name: "specialist", ok, detail: ok ? "The specialist fee and API expenses match the evidence." : "Specialist work or expenses could not be verified." });
        }
        if (terms?.product !== "run" || terms.meter !== undefined || d.meter !== undefined) {
          const ok = task.product === "run" && terms?.product === "run" && matchesRunBill(terms, d.meter);
          offline.checks.push({ name: "meter", ok, detail: ok ? "The charge and refund match the reported seconds and signed rate." : "The bill does not match the terms or the reported time." });
        }
      } catch (error) {
        if (error instanceof CheckFailed || error instanceof SyntaxError) offline.checks.push({ name: "meter", ok: false, detail: "The run terms are invalid." });
        else if (error instanceof ShippedError) offline.notChecked.push({ name: "meter", detail: "Could not read the run terms." });
        else throw error;
      }
    }
    let ledger: PublicClient | null = null;
    try {
      ledger = chain();
    } catch (error) {
      if (!(error instanceof ShippedError)) throw error;
    }
    if (split) {
      try {
        const receipt = await checkSplitReceipt(ledger, task, split, d, tillOf(f));
        offline.checks.push(...receipt.checks);
        offline.notChecked.push(...receipt.notChecked);
      } catch (error) {
        if (error instanceof CheckFailed) offline.checks.push({ name: "split_receipt", ok: false, detail: error.message });
        else offline.notChecked.push({ name: "split_receipt", detail: "Could not check the payment receipt." });
      }
    }
    const noChain = ledger ? [] : [{ name: "chain", detail: `No RPC for chain ${chainId}, so the engagement, the job's evidence and the payments were not read from the chain. Pass rpc.` }];
    const asked = await subagentsAsked(offline.report);
    const [onChain, enclave, parts] = await Promise.all([
      ledger ? chainChecks(raw, envelopeRaw, offline.report, task.visibility, { reads: ledger, chainId: f.chainId, registry: f.registry, deeds: options.deeds, delivery: deliveryRaw, terms: async (hash) => (await api.send("GET", `/v1/terms/${hash}`)).text }) : { checks: [], notChecked: [], warnings: [] },
      runtimeContext(task.agentId, f, offline.report.deliverable.deliveredAt).then((context) => enclaveChecks(offline.report!, { ...context, verifyQuote: options.verifyQuote, allowUnattested })),
      asked ? partChecks(offline.report, proof, partLogs) : { checks: [], notChecked: [] },
    ]);
    const verdict = verdictOf([...offline.checks, ...parts.checks, ...onChain.checks, ...enclave.checks], [...offline.notChecked, ...parts.notChecked, ...noChain, ...onChain.notChecked, ...enclave.notChecked], [...onChain.warnings, ...enclave.warnings], enclave.excused);
    if (partLogs === false && offline.report.deliverable.subagents) proofs.set(task.id, proof);
    return { verdict, report: offline.report, raw, envelope: offline.envelope, envelopeRaw, deliveryRaw, task };
  }

  /** The read proofs of reports whose parts' logs are still to be read, by task. */
  const proofs = new Map<string, Record<string, string> | undefined>();
  const LOGS_LATER = "The parts' work logs are read after the report.";

  /**
   * What a report of subagents is held to: the manifest and the parts the client signed, and then, unless `logs` is
   * false, the parts' own work logs. Parts not compared with the signed ones are not checked, never passed.
   */
  async function partChecks({ deliverable, transcript }: Report, proof: Record<string, string> | undefined, logs: boolean): Promise<Pick<Verdict, "checks" | "notChecked">> {
    const signed = await signedParts(deliverable.termsHash, proof);
    const titles = "titles" in signed ? signed.titles : undefined;
    // A part is no older than the terms it was hired under, whatever its log says: read from the terms the client signed.
    const issuedAt = await termsOf(deliverable.termsHash).then((t) => t.issuedAt, () => undefined);
    const problems = [...("failed" in signed ? [signed.failed] : []), ...(await checkManifest(deliverable, { titles, log: transcript, issuedAt }))];
    const parts = subagentsCheck({ problems, count: deliverable.subagents?.parts.length ?? 0, unknown: deliverable.subagents ? unknownWays(deliverable.subagents, { issuedAt }) : [], unread: "unread" in signed ? signed.unread : null });
    const back = "shares" in signed && deliverable.subagents ? await refundCheck(deliverable.termsHash, { jobId: deliverable.jobId!, taskId: deliverable.taskId, agentWallet: deliverable.agentWallet as Address, deliveredAt: deliverable.deliveredAt }, signed.shares, deliverable.subagents.parts.filter((p) => p.state === "not_delivered").map((p) => p.part), deliverable.refund) : { checks: [], notChecked: [] };
    const checks = [...back.checks, ...parts.checks];
    const notChecked = [...back.notChecked, ...parts.notChecked];
    if (!deliverable.subagents) return { checks, notChecked };
    if (!logs) return { checks, notChecked: [...notChecked, { name: "part_logs", detail: LOGS_LATER }] };
    const read = await logChecks(deliverable, proof);
    return { checks: [...checks, ...read.checks], notChecked: [...notChecked, ...read.notChecked] };
  }

  /** The parts' own work logs, read and recounted. One that cannot be read in full leaves them not checked, whatever went wrong. */
  async function logChecks(deliverable: Report["deliverable"], proof?: Record<string, string>): Promise<Pick<Verdict, "checks" | "notChecked">> {
    const unread = (why: string) => ({ checks: [], notChecked: [{ name: "part_logs", detail: `The parts' work logs were not read, so their requests and paid calls were not recounted: ${why}` }] });
    let logs: unknown;
    try {
      logs = JSON.parse((await api.send("GET", `/v1/tasks/${deliverable.taskId}/parts/transcripts`, { headers: proof, timeout: 300_000 })).text);
    } catch (error) {
      return unread(error instanceof ShippedError ? error.message : "the answer was cut short or is not JSON.");
    }
    const lines = (value: unknown) => Array.isArray(value) && value.every((l) => typeof l === "object" && l !== null && !Array.isArray(l));
    if (typeof logs !== "object" || logs === null || Array.isArray(logs) || !Object.values(logs).every(lines)) return unread("the answer is not a work log for each part.");
    const wrong = await checkLogs(deliverable.subagents!, logs as Record<string, Line[]>);
    return { checks: [{ name: "part_logs", ok: wrong.length === 0, detail: wrong.length ? wrong.join(" ") : "Every part's work log is the one its subagent signed, and holds the requests and paid calls the report counts." }], notChecked: [] };
  }

  /**
   * A report read with `partLogs: false`, with its parts' work logs read and checked now: the report shows first, and a
   * hundred logs follow it.
   */
  async function partLogs(result: ReportResult): Promise<ReportResult> {
    const deliverable = result.report?.deliverable;
    if (!deliverable?.subagents || !result.verdict.notChecked.some((c) => c.name === "part_logs" && c.detail === LOGS_LATER)) return result;
    const read = await logChecks(deliverable, proofs.get(result.task.id));
    proofs.delete(result.task.id);
    const checks = [...result.verdict.checks, ...read.checks];
    const failures = [...result.verdict.failures, ...read.checks.filter((c) => !c.ok).map((c) => c.name)];
    return { ...result, verdict: { ...result.verdict, ok: failures.length === 0, checks, failures, notChecked: [...result.verdict.notChecked.filter((c) => c.name !== "part_logs"), ...read.notChecked] } };
  }

  /** The titles of a hire's parts in the terms the client signed: the private part of them, held to the hash they carry. */
  async function signedParts(termsHash: string, proof?: Record<string, string>): Promise<{ titles: string[]; shares: string[] } | { failed: string } | { unread: string }> {
    try {
      const terms = await termsOf(termsHash);
      const part = await api.get<{ title: string; parts?: { title: string | null; amount: string }[]; subagents?: boolean }>(`/v1/terms/${termsHash}/private`, { headers: proof });
      if (keccak256(stringToBytes(canonical(part))) !== terms.private) return { failed: "What the desk serves as the hire's private terms is not what the client signed." };
      if (!part.parts || !part.subagents) return { failed: "The terms the client signed have no parts worked by subagents." };
      return { titles: part.parts.map((p) => p.title ?? part.title), shares: part.parts.map((p) => p.amount) };
    } catch (error) {
      if (error instanceof CheckFailed) return { failed: error.message };
      if (error instanceof ShippedError) return { unread: error.message };
      throw error;
    }
  }

  /**
   * What an acceptance brings back for the parts a delivery did not bring, held to the signed terms: the amount, and an
   * order the client can send itself. The chain, never the desk, says whether the order's number is still unspent and
   * which delivery is in force. Nothing for a hire whose terms carry no refund rule.
   */
  async function refundCheck(termsHash: string, { jobId, taskId, agentWallet, deliveredAt }: { jobId: string; taskId: string; agentWallet: Address; deliveredAt: number }, shares: readonly string[], failed: readonly number[], refund: Refund | null | undefined): Promise<Pick<Verdict, "checks" | "notChecked">> {
    const terms = await termsOf(termsHash);
    if (!terms.refund) return { checks: [], notChecked: [] };
    try {
      const { feeBps } = (await chain().readContract({ address: options.deeds ?? DEEDS, abi: deedsAbi, functionName: "getDeed", args: [BigInt(jobId)] })) as { feeBps: number };
      const job: RefundJob = { chainId, jobId, client: terms.client, agentWallet, rule: terms.refund, price: BigInt(terms.price.amount), bond: BigInt(terms.review?.workerBond ?? "0"), feeBps, shares };
      const problems = await checkRefund(job, failed, refund);
      if (refund && wellFormed(refund)) {
        const [spent, inForce] = await Promise.all([numberSpent(refund.order), deliveryInForce(chain(), jobId, taskId, agentWallet, deliveredAt, options.deeds)]);
        if (spent) problems.push("USDG shows the refund's order number already spent, by a payment or a cancellation, so the order can pay nothing.");
        if (inForce !== refund.delivery) problems.push(inForce === null ? `Job ${jobId} on chain holds no delivery the agent posted since this one, so the refund is not for the delivery in force.` : `The refund is for delivery ${refund.delivery}, and the chain shows delivery ${inForce} in force on job ${jobId}.`);
      }
      return { checks: [{ name: "refund", ok: problems.length === 0, detail: problems.length ? problems.join(" ") : refund ? `${usdgText(BigInt(refund.amount))} USDG comes back to the client on an acceptance, for ${partsNamed(refund.parts)}: those shares of the price in the signed terms${terms.refund.feeFrom === "client" ? ", less Shipped's fee on them" : ""}. The agent's wallet signed an order for it, which anyone can send from ${formatTime(refund.order.validAfter)}.` : "Every part was delivered, so nothing comes back on an acceptance." }], notChecked: [] };
    } catch (error) {
      if (error instanceof CheckFailed) return { checks: [{ name: "refund", ok: false, detail: error.message }], notChecked: [] };
      if (!(error instanceof BaseError) && !(error instanceof ShippedError)) throw error;
      return { checks: [], notChecked: [{ name: "refund", detail: `What comes back for parts not delivered was not checked: ${error instanceof BaseError ? error.shortMessage : error.message}` }] };
    }
  }

  /** Whether USDG shows an order's number spent: by a payment or by a cancellation, which this alone does not tell apart. */
  const numberSpent = (order: Pick<RefundOrder, "from" | "nonce">) => chain().readContract({ address: USDG, abi: REFUND_ABI, functionName: "authorizationState", args: [order.from, order.nonce] });

  /** Whether a report has to carry a manifest of subagents: it does, or the terms it was hired under say v3 of step one. */
  async function subagentsAsked(served: Report): Promise<boolean> {
    if (served.deliverable.subagents) return true;
    const format = served.deliverable.product === "job" ? await stepOneFormat(served.deliverable.termsHash) : DELIVERY_V1;
    return typeof format === "string" && listsParts(format);
  }

  /**
   * One part's own work log, for a hire worked by subagents: its lines, once they chain to the head the report's
   * manifest names for it. Read the report first; `manifest` is its deliverable's `subagents`.
   */
  async function partLog(taskId: string, part: number, manifest: Manifest, { headers }: { headers?: Record<string, string> } = {}): Promise<Line[]> {
    const entry = manifest.parts.find((e) => e.part === part);
    if (!entry || entry.state !== "delivered") throw new ShippedError("no_part", `The report lists no delivered part ${part}.`);
    const task = await getTask(taskId);
    const proof = headers ?? (task.visibility === "parties" ? await readHeaders(taskId) : undefined);
    const lines = JSON.parse((await api.send("GET", `/v1/tasks/${taskId}/parts/${part}/transcript`, { headers: proof })).text) as Line[];
    if (verifyLines(lines) !== null || lines.at(-1)?.hash !== entry.record.transcript) throw new CheckFailed("transcript", `The work log the desk serves for part ${part} is not the one its subagent signed.`);
    return lines;
  }

  /**
   * Why a task's report cannot be read yet. Once the job shows accepted on chain, the desk has yet to see it: the
   * report is on its way, and the error says so and what to do if it stays there.
   */
  async function sealedError(task: TaskView): Promise<Sealed> {
    const stepOne = task.delivery ?? `${desk}/v1/tasks/${task.id}/delivery`;
    let accepted = false;
    try {
      const deed = (await chain().readContract({ address: options.deeds ?? DEEDS, abi: deedsAbi, functionName: "getDeed", args: [BigInt(task.jobId!)] })) as { status: number; remainderBps: number };
      accepted = deed.status === SETTLED && deed.remainderBps === 10_000;
    } catch {
      // With no chain to read, the desk's word stands.
    }
    if (!accepted) return new Sealed("sealed", stepOne, task.sealed!);
    return new Sealed("releasing", stepOne, `Job ${task.jobId} is accepted on chain, and the desk releases the report once it sees the acceptance, usually within a minute: read it again shortly. If it is still sealed a working day after the acceptance, tell the desk's operator; the acceptance and step one's hash on the job show what the desk owes.`);
  }

  /**
   * Step one of a job delivered in two steps, what its reviewer rules on, checked against the chain: the job's
   * evidence is its hash, the engagement names this client, agent and terms, and each payment it lists is on chain.
   */
  async function delivery(taskId: string, { headers, allowUnattested = false }: { headers?: Record<string, string>; allowUnattested?: boolean } = {}): Promise<DeliveryResult> {
    const task = await getTask(taskId);
    if (!task.delivery) throw new ShippedError("no_step_one", task.report ? `Task ${taskId}'s report is delivered whole, with no step one. Read it with report.` : `Task ${taskId} has no step one yet: ${describeState(task)} Follow it until it is delivered.`);
    const proof = headers ?? (task.visibility === "parties" ? await readHeaders(taskId) : undefined);
    const read = (signed?: Record<string, string>) => api.send("GET", `/v1/tasks/${taskId}/delivery`, { headers: signed });
    // A v2 step one shows the agent's headings and stuck points, so the desk serves it to the parties alone while the
    // report is sealed, even for a public job.
    const raw = (
      await read(proof).catch(async (error: unknown) => {
        if (proof || !(error instanceof DeskRefusal && error.code === "signature_required") || !options.wallet) throw error;
        return read(await readHeaders(taskId));
      })
    ).text;
    let doc: DeliveryDocument;
    try {
      doc = JSON.parse(raw) as DeliveryDocument;
    } catch {
      return { verdict: verdictOf([{ name: "step_one", ok: false, detail: "Step one is not JSON." }], [], []), delivery: null, raw, task };
    }
    const wrong = [doc.taskId !== task.id && "task", doc.agentId !== task.agentId && "agent", doc.client.toLowerCase() !== task.client.toLowerCase() && "client", doc.jobId !== task.jobId && "job"].filter(Boolean);
    const own = { name: "step_one", ok: wrong.length === 0, detail: wrong.length ? `Step one is not this task's: it names another ${wrong.join(", ")}.` : `Step one is task ${task.id}'s, for client ${task.client} and agent ${task.agentId}.` };
    // The format is the terms', never step one's own word for it: a v1 step one for a v2 job hides what the client
    // signed for. Terms that cannot be read leave the format not checked, never passed.
    const named = DELIVERY_FORMATS.includes(doc.format) ? await stepOneFormat(doc.termsHash) : { failed: `Step one is in a format this client does not know (${String(doc.format)}).` };
    const format = typeof named === "string" ? [{ name: "format", ok: doc.format === named, detail: doc.format === named ? `Step one is in ${named}, the format the job's terms name.` : `Step one is in ${doc.format}, and the job's terms name ${named}.` }] : "failed" in named ? [{ name: "format", ok: false, detail: named.failed }] : [];
    const unread = typeof named === "object" && "unread" in named ? [{ name: "format", detail: `Step one's format was not checked against the job's terms: ${named.unread}` }] : [];
    if (doc.workroom?.runner) unread.push({ ...UNATTESTED });
    const listed = [];
    if (listsParts(doc.format)) {
      const signed = await signedParts(doc.termsHash, proof);
      if ("unread" in signed) unread.push({ name: "parts", detail: `The parts step one lists were not compared with the ones the client signed: ${signed.unread}` });
      else {
        const wrong = "failed" in signed ? [signed.failed] : checkTitles(doc.parts ?? [], signed.titles);
        listed.push({ name: "parts", ok: wrong.length === 0, detail: wrong.length ? wrong.join(" ") : `Step one lists the ${plural(doc.parts!.length, "part")} the client signed, in their order.` });
        if ("shares" in signed) {
          const back = await refundCheck(doc.termsHash, { jobId: doc.jobId!, taskId: doc.taskId, agentWallet: doc.agentWallet as Address, deliveredAt: doc.delivered.at }, signed.shares, (doc.parts ?? []).filter((p) => p.state === "not_delivered").map((p) => p.part), doc.refund);
          listed.push(...back.checks);
          unread.push(...back.notChecked);
        }
      }
    }
    const f = await facts();
    let onChain: Awaited<ReturnType<typeof chainChecks>> = { checks: [], notChecked: [{ name: "chain", detail: `No RPC for chain ${chainId}, so the job's evidence and the payments were not read from the chain. Pass rpc.` }], warnings: [] };
    try {
      const reads = chain();
      // Step one carries what the chain checks read in a report's deliverable.
      const asReport = { deliverable: { ...doc, deliveredAt: doc.delivered.at, payments: doc.payments.map((p) => ({ ...p, purpose: "" })) } } as unknown as Report;
      onChain = await chainChecks("", "", asReport, task.visibility, { reads, chainId: f.chainId, registry: f.registry, deeds: options.deeds, delivery: raw });
    } catch (error) {
      if (!(error instanceof ShippedError)) throw error;
    }
    // The attestation step one carries covers the deliverable and the work log it names, as the report's does.
    const covers = doc.report.attestation.reportData === attestedData(doc.report.deliverableHash, doc.report.transcriptHead);
    const attestation = { name: "attestation", ok: covers, detail: covers ? "The attestation step one carries covers the deliverable and the work log it names." : "The attestation step one carries covers another deliverable or work log." };
    const enclave = await runtimeContext(task.agentId, f, doc.delivered.at).then((context) => enclaveChecks({ attestation: doc.report.attestation } as Report, { ...context, verifyQuote: options.verifyQuote, allowUnattested }));
    return { verdict: verdictOf([own, ...format, ...listed, attestation, ...onChain.checks, ...enclave.checks], [...unread, ...onChain.notChecked, ...enclave.notChecked], [...onChain.warnings, ...enclave.warnings], enclave.excused), delivery: doc, raw, task };
  }

  /**
   * The step-one format a job's terms name, v1 when they name none, read from the desk by the terms' hash. Terms the
   * desk serves that do not hash to it have `failed`; terms it does not serve are `unread`, and whatever rests on them
   * is listed as not checked.
   */
  async function stepOneFormat(termsHash: string | undefined): Promise<DeliveryFormat | { failed: string } | { unread: string }> {
    if (!termsHash) return { unread: "the report names no terms." };
    try {
      return (await termsOf(termsHash)).stepOne ?? DELIVERY_V1;
    } catch (error) {
      if (error instanceof CheckFailed) return { failed: error.message };
      if (error instanceof ShippedError) return { unread: `the desk did not serve them (${error.message})` };
      throw error;
    }
  }

  /**
   * What the enclave checks read of the agent's runtimes: its current evidence, the ones it recorded before as the desk
   * serves them, each held to the transaction that recorded it, and the app contract's approvals on Base.
   */
  async function runtimeContext(agentId: string, f: Facts, deliveredAt: number): Promise<Omit<EnclaveContext, "verifyQuote" | "allowUnattested">> {
    const approvals = baseApprovals();
    return {
      evidence: await runtimeEvidence(agentId, f),
      earlier: async () => {
        const answer = JSON.parse((await api.send("GET", `/agents/${agent(agentId)}/runtimes.json`)).text) as { runtimes?: { evidence?: unknown; tx?: unknown }[] };
        return (answer.runtimes ?? []).flatMap((r) => (typeof r.evidence === "string" && typeof r.tx === "string" && /^0x[0-9a-fA-F]{64}$/.test(r.tx) ? [{ served: r.evidence, tx: r.tx as Hash }] : []));
      },
      recorded: (runtime) => recordedRuntime(agentId, f, runtime),
      ...(approvals ? { approvals } : {}),
      deliveredAt,
    };
  }

  /** Whether a transaction recorded this runtime evidence for this agent on the Engagement Registry, and when. */
  async function recordedRuntime(agentId: string, f: Facts, { served, tx }: EarlierRuntime): Promise<{ ok: boolean; at: number | null; detail: string }> {
    const reads = chain();
    let receipt;
    try {
      receipt = await reads.getTransactionReceipt({ hash: tx });
    } catch (error) {
      if (error instanceof BaseError && error.walk((e) => e instanceof TransactionReceiptNotFoundError)) return { ok: false, at: null, detail: `Transaction ${tx}, which the desk says recorded the runtime that made the report, is not on chain ${f.chainId}.` };
      throw error;
    }
    const hash = keccak256(stringToBytes(served));
    let measurement: string | undefined;
    try {
      measurement = (JSON.parse(served) as { composeHash?: string }).composeHash;
    } catch {
      measurement = undefined;
    }
    for (const log of receipt.status === "success" ? receipt.logs : []) {
      if (!isAddressEqual(log.address, f.registry)) continue;
      let event;
      try {
        event = decodeEventLog({ abi: engagementRegistryAbi, data: log.data, topics: log.topics });
      } catch {
        continue;
      }
      if (event.eventName !== "RuntimeSet") continue;
      const args = event.args as unknown as { agentId: bigint; measurement: Hash; evidenceHash: Hash };
      if (args.agentId !== BigInt(agentId) || args.evidenceHash.toLowerCase() !== hash) continue;
      if (args.measurement.toLowerCase() !== measurement?.toLowerCase()) return { ok: false, at: null, detail: `Transaction ${tx} recorded the runtime that matches the report under another measurement than the compose hash its evidence names.` };
      const block = await reads.getBlock({ blockNumber: receipt.blockNumber });
      return { ok: true, at: Number(block.timestamp), detail: "" };
    }
    return { ok: false, at: null, detail: `Transaction ${tx} did not record the runtime evidence that matches the report for agent ${agentId} on the Engagement Registry: the desk serves a runtime the agent never recorded.` };
  }

  let baseReads: ApprovalReader | null | undefined;
  /** The app contract's approvals, read on Base once its RPC is shown to serve Base. Null without one. */
  function baseApprovals(): ApprovalReader | null {
    if (baseReads !== undefined) return baseReads;
    const b = options.base;
    const urls = typeof b?.rpc === "string" ? [b.rpc] : (b?.rpc ?? []);
    const transport = b?.transport ?? (urls.length === 1 ? httpTransport(urls[0]) : urls.length ? fallback(urls.map((u) => httpTransport(u))) : null);
    if (!transport) return (baseReads = null);
    const reads = createPublicClient({ transport }) as PublicClient;
    const read = appApprovals(reads);
    const want = b?.chainId ?? 8453;
    return (baseReads = async (app, composeHash, at) => {
      const served = await reads.getChainId();
      if (served !== want) throw new Error(`The Base RPC serves chain ${served}, not ${want}.`);
      return read(app, composeHash, at);
    });
  }

  async function runtimeEvidence(agentId: string, f: Facts) {
    try {
      // The chain first: with no RPC it throws before any request is made, so no request is left with nobody to answer.
      const registry = readRegistry(chain(), f.registry);
      const [served, runtime] = await Promise.all([api.send("GET", `/agents/${agent(agentId)}/evidence.json`).then((a) => a.text), registry.runtimeOf(BigInt(agentId))]);
      return runtime ? { served, recordedHash: runtime.evidenceHash } : null;
    } catch {
      return null;
    }
  }

  /** The terms a delivered task was hired under, read from the desk by the hash its envelope or step one carries. */
  async function termsOf(termsHash: string): Promise<Terms> {
    if (!/^0x[0-9a-f]{64}$/i.test(termsHash)) throw new CheckFailed("terms", "Invalid terms hash.");
    const document = (await api.send("GET", `/v1/terms/${termsHash}`)).text;
    if (keccak256(stringToBytes(document)) !== termsHash) throw new CheckFailed("terms", "The terms the desk serves do not hash to the terms on the report. Nothing was sent.");
    return JSON.parse(document) as Terms;
  }

  const previews = new Map<string, string>();

  async function rule(decision: "accept" | "reject", taskId: string, reason: string, { force = false, allowUnattested = false } = {}) {
    const s = await wallet();
    if (decision === "reject" && reason.trim().length < 3) throw new ShippedError("reason_required", "Give a reason for the rejection: the agent and the record see it.");
    // A job delivered in two steps is ruled on its step one: its report is held until the chain shows the acceptance.
    const current = await getTask(taskId);
    const stepOne = current.sealed && current.delivery ? await delivery(taskId, { allowUnattested }) : null;
    const preview = previews.get(taskId);
    if (decision === "accept" && preview && stepOne && preview !== keccak256(stringToBytes(stepOne.raw))) {
      throw new CheckFailed("evidence", "The delivery changed since you read it. Nothing was sent. Read the new step one before accepting.");
    }
    const result = stepOne ?? (await report(taskId, { allowUnattested }));
    const { task } = result;
    if (task.product !== "job" || !task.jobId) throw new ShippedError("not_a_job", `Task ${taskId} is a ${task.product}. Only a job is accepted or rejected.`);
    const terms = await termsOf(stepOne ? (stepOne.delivery?.termsHash ?? "") : (JSON.parse((result as ReportResult).envelopeRaw) as Envelope).termsHash);
    const reviewer = terms.review?.reviewer;
    if (reviewer === "council") throw new ShippedError("council_reviews", `Shipped's council reviews job ${task.jobId}. It rules on its own; there is nothing for you to send.`);
    if (!reviewer || reviewer.toLowerCase() !== s.address.toLowerCase()) throw new CheckFailed("reviewer", `Only the reviewer wallet ${reviewer} can rule on job ${task.jobId}; this wallet is ${s.address}.`);
    if (decision === "accept" && !result.verdict.ok && !force) throw new CheckFailed("report", stepOne ? `Step one failed verification (${result.verdict.failures.join(", ")}). Nothing was sent. Read it with delivery; to accept it anyway, call accept again with force: true in its options.` : `The report failed verification (${result.verdict.failures.join(", ")}). Nothing was sent. Read it with report; to accept it anyway, call accept again with force: true in its options.`);
    if (decision === "accept" && stepOne && !result.verdict.checks.some((c) => c.name === "format" && c.ok) && !force) throw new CheckFailed("format", "Step one's format was not checked against the job's terms. Nothing was sent. Try again once the desk serves the terms; to accept without that check, call accept again with force: true in its options.");
    // Parts worked by subagents are paid for as the client signed them: parts not held to those terms are not accepted.
    const parted = listsParts(terms.stepOne) && !result.verdict.checks.some((c) => c.name === (stepOne ? "parts" : "subagents") && c.ok);
    if (decision === "accept" && parted && !force) {
      const why = result.verdict.notChecked.find((c) => c.name === "parts" || c.name === "subagents")?.detail;
      throw new CheckFailed("parts", ["The parts were not checked against the ones the client signed.", why, "Nothing was sent. Try again once the desk serves the terms; to accept without that check, call accept again with force: true in its options."].filter(Boolean).join(" "));
    }
    // An acceptance pays the agent, so the job's evidence must have been read and found to match: a read that failed
    // is not a pass.
    const unread = result.verdict.checks.some((c) => c.name === "evidence" && c.ok) ? null : (result.verdict.notChecked.find((c) => c.name === "evidence" || c.name === "chain")?.detail ?? "The job's evidence was not read from the chain.");
    if (decision === "accept" && unread && !force) throw new CheckFailed("evidence", `The evidence on job ${task.jobId} was not checked against ${stepOne ? "step one" : "the report"}: ${unread} Nothing was sent. Try again once the chain answers; to accept without that check, call accept again with force: true in its options.`);
    if (decision === "accept" && terms.refund && !result.verdict.checks.some((c) => c.name === "refund" && c.ok) && !force) throw new CheckFailed("refund", `What comes back for parts that were not delivered was not checked against the signed terms. ${result.verdict.notChecked.find((c) => c.name === "refund")?.detail ?? ""} Nothing was sent. Try again once the chain answers; to accept without that check, call accept again with force: true in its options.`);
    const jobId = task.jobId;
    const job = jobsFor(s, 0n);
    const about = { jobId, deadline: terms.deadline };
    const onChain = await job("rule", (j) => j.get(jobId), about);
    if (["paid", "partly_paid", "refunded", "ruled"].includes(onChain.state)) return { jobId, state: onChain.state, tx: null, verdict: result.verdict };
    const amount = BigInt(terms.price.amount);
    const bond = BigInt(terms.review?.workerBond ?? "0");
    const fee = BigInt(terms.review?.reviewerFee ?? "0");
    const back = terms.refund ? (stepOne?.delivery?.refund ?? null) : null;
    await confirmed({
      kind: "review",
      title: `${decision === "accept" ? "Accept" : "Reject"} job ${jobId}`,
      lines: [
        decision === "accept"
          ? back
            ? `Accept the work on job ${jobId}: ${usdgText(BigInt(back.amount))} USDG comes back to the client ${terms.client} for ${partsNamed(back.parts)}, which ${back.parts.length === 1 ? "was" : "were"} not delivered, and the agent is paid the other ${usdgText(amount - BigInt(back.amount))} USDG, less Shipped's fee.`
            : `Accept the work on job ${jobId}: ${usdgText(amount)} USDG is released to the agent, less Shipped's fee.`
          : `Reject the work on job ${jobId}: Shipped's registry credits ${usdgText(amount + bond - fee)} USDG to the client ${terms.client}, ${bond > 0n ? "the price and the agent's bond" : "the price"}${fee > 0n ? " less the reviewer's fee" : ""}. The client withdraws it from the registry.`,
        ...(stepOne?.delivery ? [stepOneLine(stepOne.delivery), decision === "accept" ? "The desk releases the full report to you and the client once it sees the acceptance on chain." : "The report stays sealed: the client keeps step one."] : []),
        `Reason, on the record: ${reason || "none given"}`,
        ...(decision === "accept" && force && result.verdict.notChecked.length ? [`Accepted without these checks: ${result.verdict.notChecked.map((c) => `${c.name} (${c.detail})`).join("; ")}`] : []),
        "This sends a transaction from the reviewer wallet and needs a little ETH for gas.",
      ],
      pays: 0n,
      details: { jobId, taskId, decision, reason, verdict: result.verdict },
    });
    if (decision === "accept" && stepOne?.delivery && !unread) {
      // A revision can land while the reviewer is reading the confirmation.
      const doc = stepOne.delivery;
      const latest = await latestEvidence(chain(), jobId, doc.agentWallet, doc.delivered.at, options.deeds).catch((cause) => {
        throw new Unreachable("unreachable", "The latest delivery could not be checked after confirmation. Nothing was sent. Read step one again.", { cause });
      });
      if (latest !== keccak256(stringToBytes(stepOne.raw))) throw new CheckFailed("evidence", "The delivery changed while you were confirming. Nothing was sent. Read the new step one before accepting.");
    }
    if (decision === "accept" && back && !force) {
      const spent = await numberSpent(back.order).catch((cause) => {
        throw new Unreachable("unreachable", "The refund's order could not be checked after confirmation. Nothing was sent. Read step one again.", { cause });
      });
      if (spent) throw new CheckFailed("refund", "The refund's order number was spent while you were confirming, so the order can pay nothing. Nothing was sent. Read step one again.");
    }
    const tx = await job("rule", (j) => (decision === "accept" ? j.accept(jobId, reason || undefined) : j.reject(jobId, reason)), about);
    return { jobId, state: decision === "accept" ? "paid" : "refunded", tx: tx.tx.hash, verdict: result.verdict };
  }

  /** What step one counted, in one line for the ruling. */
  function stepOneLine(d: DeliveryDocument): string {
    const c = d.counts;
    const when = `delivered ${formatTime(d.delivered.at)}${d.outcome.onTime === false ? ", after the deadline" : d.outcome.onTime ? ", by the deadline" : ""}`;
    const paid = d.outcome.paidCalls ? ` ${d.outcome.paidCalls.succeeded} of ${plural(d.outcome.paidCalls.paid, "paid call")} answered with a success.` : "";
    const words = d.outline?.reduce((sum, s) => sum + s.words, 0) ?? 0;
    const sections = d.outline?.reduce((sum, s) => sum + (s.more ?? (s.heading === null ? 0 : 1)), 0) ?? 0;
    const parts = d.parts ? ` ${d.parts.filter((p) => p.state === "delivered").length} of ${d.parts.length} parts delivered, with ${plural(d.parts.reduce((sum, p) => sum + p.words, 0), "word")}.` : "";
    const outline = d.outline ? ` The report's outline holds ${plural(sections, "section")} and ${plural(words, "word")}.` : "";
    return `Step one: ${plural(c.requests, "request")} to ${plural(c.endpoints, "endpoint")} on ${plural(c.origins, "site")}, ${plural(c.payments, "payment")}, ${plural(c.stuck, "place")} it got stuck; ${when}.${paid}${parts}${outline}`;
  }

  /**
   * Asks the agent to revise a delivered job: a note from the client's or the reviewer's wallet, signed by it after the
   * confirm step. The agent works on it before the deadline and delivers again; step one stays as it is until the new
   * one is on the job, and the reviewer can accept it meanwhile. Returns the job's notes, the new one last.
   */
  async function revise(taskId: string, note: string, { part }: { part?: number } = {}): Promise<RevisionsView> {
    const s = await wallet();
    if (part !== undefined && (!Number.isInteger(part) || part < 1)) throw new ShippedError("bad_note", "Name the part by its number, 1 for the first.");
    // A note on one part of a hire in parts says so first, so the agent revises that part's section.
    const text = part !== undefined ? `Part ${part}: ${note.trim()}` : note.trim();
    if (!text || noteLength(text) > NOTE_MAX) throw new ShippedError("bad_note", `Write the note in 1 to ${NOTE_MAX.toLocaleString("en")} characters.`);
    const task = await getTask(taskId);
    const r = task.revisions;
    if (!r) throw new ShippedError("not_revisable", task.product === "job" ? `Task ${taskId}'s job takes no revision notes: only a job delivered in two steps without a workroom, since the desk took notes, does.` : `Task ${taskId} is a ${task.product}. Only a job is revised.`);
    if (task.state !== "delivered" || !task.delivery) throw new ShippedError("not_delivered", `Task ${taskId} has no step one on its job to revise: ${describeState(task)}`);
    if (r.left === 0) throw new ShippedError("revisions_used", `Job ${task.jobId} has had its ${MAX_REVISIONS} revisions. Rule on step one as it stands.`);
    if (r.working) throw new ShippedError("revision_under_way", `The agent is working on revision ${r.asked}. Send another note once it delivers again or that revision ends.`);
    if (now() > r.until) throw new ShippedError("too_late", `The desk took notes on job ${task.jobId} until ${formatTime(r.until)}, so the agent had time to work before the deadline. Rule on step one as it stands.`);
    if (part !== undefined && !r.parts) throw new ShippedError("bad_note", `Task ${taskId}'s hire is not split into parts, so a note names no part. Send it without one.`);
    if (task.parts && partNamed(text) === null) throw new ShippedError("bad_note", `Each part of task ${taskId}'s hire is worked by its own subagent, so a note is about one of them. Name the part, 1 to ${task.parts.total}.`);
    if (part !== undefined && part > r.parts!) throw new ShippedError("bad_note", `Task ${taskId}'s hire has ${r.parts} parts, so there is no part ${part}.`);
    const n = r.asked + 1;
    const f = await facts();
    await confirmed({
      kind: "review",
      title: `Ask for revision ${n} of job ${task.jobId}`,
      lines: [
        `Note to the agent: ${text}`,
        `The agent works on it before the deadline and delivers again. Step one stays as it is until the new one is on the job, and the reviewer can accept it meanwhile.`,
        `Revision ${n} of the ${MAX_REVISIONS} this job takes. The client and the reviewer read the note${task.visibility === "public" ? ", and so can anyone, since the job is public" : ""}.`,
        `This signs a message with ${s.address}. It sends no transaction and moves no money.`,
      ],
      pays: 0n,
      details: { taskId: task.id, jobId: task.jobId, n, note: text },
    });
    const at = now();
    const signature = await s.signMessage(revisionMessage(task.id, n, f.publicUrl, at, text));
    return JSON.parse((await api.send("POST", `/v1/tasks/${task.id}/revisions`, { body: { note: text, wallet: s.address, at, signature } })).text) as RevisionsView;
  }

  /**
   * The Anthropic API key a hire on the client's own key runs on: replaced, checked with Anthropic first and used from
   * the agent's next model call, or removed, which stops the agent at its next model call. A seat by its agent id,
   * signed by the wallet that holds it; a job or a run by its task id, signed by its client.
   */
  const modelKey = {
    async replace(hire: { seat: string } | { task: string }, key: string): Promise<{ modelKey: { provider: string; storedAt: number; checkedAt: number } }> {
      const hash = hashJson({ action: "model-key.put", key });
      const lines = ["Sign and send a new Anthropic API key. The desk checks it with Anthropic, seals it, and sends it only to Anthropic's API. The agent's model never sees it.", "Anthropic bills the model use on this key to its account."];
      if ("seat" in hire) {
        const proof = await seatAction(hire.seat, hash, { title: `Replace the model key of seat ${hire.seat}`, lines }, "secret");
        return api.parse(await api.send("PUT", `/v1/seats/${agent(hire.seat)}/model-key`, { body: { key, ...proof } }), "model key");
      }
      const proof = await taskAction(hire.task, hash, { title: `Replace the model key of task ${hire.task}`, lines });
      return api.parse(await api.send("PUT", `/v1/tasks/${id(hire.task, "task")}/model-key`, { body: { key, ...proof } }), "model key");
    },
    async remove(hire: { seat: string } | { task: string }): Promise<{ removed: true; detail: string }> {
      const hash = hashJson({ action: "model-key.delete" });
      if ("seat" in hire) {
        const proof = await seatAction(hire.seat, hash, { title: `Remove the model key of seat ${hire.seat}`, lines: [`Sign to delete the key. A message under way stops at the agent's next model call, and seat ${hire.seat} takes no message until you store a key again.`] }, "secret");
        return api.post(`/v1/seats/${agent(hire.seat)}/model-key/delete`, proof);
      }
      const proof = await taskAction(hire.task, hash, { title: `Remove the model key of task ${hire.task}`, lines: ["Sign to delete the key. If the agent is working, it stops at its next model call."] });
      return api.post(`/v1/tasks/${id(hire.task, "task")}/model-key/delete`, proof);
    },
  };

  const taskAction = async (taskId: string, hash: string, step: { title: string; lines: string[] }) => {
    const f = await facts();
    await confirmed({ kind: "secret", pays: 0n, details: { taskId }, title: step.title, lines: step.lines });
    return signed((at) => taskMessage(id(taskId, "task"), f.publicUrl, at, hash));
  };

  /** A job's revision notes and what came of each. A job only its parties read needs `headers` or this client's wallet. */
  async function revisions(taskId: string, { headers }: { headers?: Record<string, string> } = {}): Promise<RevisionsView> {
    const task = await getTask(taskId);
    if (!task.revisions) throw new ShippedError("not_revisable", `Task ${taskId} takes no revision notes: only a job delivered in two steps without a workroom does.`);
    const proof = headers ?? (task.visibility === "parties" ? await readHeaders(task.id) : undefined);
    return JSON.parse((await api.send("GET", `/v1/tasks/${task.id}/revisions`, { headers: proof })).text) as RevisionsView;
  }

  /** USDG, in base units, that Shipped's job registry holds for this wallet: refunds and other payouts of settled jobs. */
  async function owed(): Promise<bigint> {
    const s = await wallet();
    return BigInt(await jobsFor(s, 0n)("read", (j) => j.owed()));
  }

  /**
   * Withdraws to this wallet what Shipped's job registry holds for it, after the confirm callback is shown the amount.
   * With nothing owed, nothing is sent and `tx` is null.
   */
  async function withdraw(): Promise<{ amount: bigint; tx: Hash | null }> {
    const s = await wallet();
    const job = jobsFor(s, 0n);
    const amount = BigInt(await job("read", (j) => j.owed()));
    if (amount === 0n) return { amount, tx: null };
    await confirmed({
      kind: "withdraw",
      title: `Withdraw ${usdgText(amount)} USDG from Shipped's registry`,
      lines: [`Shipped's job registry holds ${usdgText(amount)} USDG for ${s.address} from jobs that settled.`, `Send all of it to ${s.address}. This sends a transaction from that wallet and needs a little ETH for gas.`],
      pays: 0n,
      details: { amount: amount.toString(), to: s.address },
    });
    const { tx } = await job("withdraw", (j) => j.collect());
    return { amount, tx: tx.hash as Hash };
  }

  /**
   * Sends the order for a hire's failed parts from this wallet, when the desk has not paid it: the order in step one, or
   * in a copy of it kept with `stepOne`, which works with no desk at all. Everything is read from the chain: the job was
   * accepted, the order draws on its agent's wallet and pays its client, and its number is unspent. The agent's pay is
   * pushed from Shipped's registry to its wallet first when the order needs it. With the number spent, nothing is sent,
   * and the answer names the transaction that spent it and whether it paid the client or cancelled the order.
   */
  async function collectRefund(taskId: string, { stepOne }: { stepOne?: string } = {}): Promise<RefundCollected> {
    const doc = stepOne === undefined ? (await delivery(taskId, { allowUnattested: true })).delivery : (JSON.parse(stepOne) as DeliveryDocument);
    const refund = doc?.refund;
    if (!doc?.jobId || !refund) throw new ShippedError("no_refund", `Step one of task ${taskId} carries no refund: every part was delivered, or the hire's terms have no such rule.`);
    if (!wellFormed(refund)) throw new CheckFailed("refund", "The refund in step one cannot be read. Nothing was sent.");
    const { order } = refund;
    const deeds = options.deeds ?? DEEDS;
    const deed = (await chain().readContract({ address: deeds, abi: deedsAbi, functionName: "getDeed", args: [BigInt(doc.jobId)] })) as { creator: Address; status: number; remainderBps: number; createdAt: bigint; terms: { refundTo: Address } };
    if (deed.status !== SETTLED || deed.remainderBps !== 10_000) throw new ShippedError("not_accepted", `Job ${doc.jobId} is not accepted on chain, so nothing comes back for its parts. A rejection credits the client everything on Shipped's registry: withdraw it from there.`);
    if (!isAddressEqual(order.from, deed.creator) || !isAddressEqual(order.to, deed.terms.refundTo) || order.nonce !== refundNonce({ chainId, jobId: doc.jobId }, refund.delivery) || !(await signedBy(chainId, order))) throw new CheckFailed("refund", `The order is not one job ${doc.jobId}'s agent signed for its client. Nothing was sent.`);
    const amount = BigInt(order.value);
    const to = getAddress(order.to);
    // USDG marks a number spent when it pays and when it is cancelled: only the transaction that spent it says which.
    const spent = async (): Promise<RefundCollected> => {
      // From the delivery, as step one or the report gives it, or else from the job's opening.
      const found = await orderSpend(chain(), order, doc.delivered?.at ?? (doc as { deliveredAt?: number }).deliveredAt ?? Number(deed.createdAt));
      if (found?.how === "paid") return { amount, to, state: "paid", tx: found.tx, instead: null };
      return { amount, to, state: found?.how === "cancelled" ? "cancelled" : "spent", tx: found?.tx ?? null, instead: await paidInstead() };
    };
    // An order that can pay nothing on an accepted job is paid by a direct transfer: the desk names it, the chain shows it.
    const paidInstead = async (): Promise<Hash | null> => {
      const named = await getTask(taskId).then((t) => (t.refund?.state === "paid" ? (t.refund.tx as Hash | null) : null), () => null);
      if (!named) return null;
      const receipt = await chain().getTransactionReceipt({ hash: named }).catch(() => null);
      const moved = receipt?.status === "success" && parseEventLogs({ abi: REFUND_ABI, logs: receipt.logs, eventName: "Transfer" }).some((l) => isAddressEqual(l.address, USDG) && isAddressEqual(l.args.from, order.from) && isAddressEqual(l.args.to, to) && l.args.value === amount);
      return moved ? named : null;
    };
    if (await numberSpent(order)) return spent();
    const { timestamp } = await chain().getBlock();
    if (timestamp <= BigInt(order.validAfter)) throw new ShippedError("too_early", `The desk pays this on its own, usually within minutes of the acceptance. The order can be sent by anyone from ${formatTime(order.validAfter)}.`);
    const push = (await chain().readContract({ address: USDG, abi: REFUND_ABI, functionName: "balanceOf", args: [order.from] })) < amount;
    const s = await wallet();
    await confirmed({
      kind: "withdraw",
      title: `Send the order for ${usdgText(amount)} USDG on job ${doc.jobId}`,
      lines: [`${usdgText(amount)} USDG goes from the agent's wallet ${order.from} to the client ${to}, for ${partsNamed(refund.parts)}.`, ...(push ? ["The agent's pay is still on Shipped's registry, so it is moved to the agent's wallet first."] : []), `This sends ${push ? "two transactions" : "a transaction"} from ${s.address} and needs a little ETH for gas.`],
      pays: 0n,
      details: { taskId, jobId: doc.jobId, amount: amount.toString(), to },
    });
    const writer = createWalletClient({ account: s.account, transport: s.transport ?? chainTransport() });
    const landed = async (sending: Promise<Hash>) => {
      const hash = await sending.catch((error: unknown) => {
        if (error instanceof BaseError && error.walk((e) => e instanceof InsufficientFundsError)) throw new ShippedError("no_gas", `${s.address} has too little ETH for gas. Nothing was sent. Add a little ETH to it and try again.`);
        throw error;
      });
      const receipt = await chain().waitForTransactionReceipt({ hash });
      if (receipt.status !== "success") throw new ShippedError("chain_refused", `The transaction ${hash} reverted. Nothing moved.`);
      return receipt;
    };
    if (push) await landed(writer.writeContract({ address: deeds, abi: deedsAbi, functionName: "withdrawFor", args: [order.from, USDG], chain: null } as never));
    const receipt = await landed(writer.writeContract({ address: USDG, abi: REFUND_ABI, functionName: "transferWithAuthorization", args: payArgs(order), chain: null } as never));
    // USDG takes a number that was spent in the meantime without an error and moves nothing: only its transfer is proof.
    const moved = parseEventLogs({ abi: REFUND_ABI, logs: receipt.logs, eventName: "Transfer" }).some((l) => isAddressEqual(l.address, USDG) && isAddressEqual(l.args.to, to) && l.args.value === amount);
    return moved ? { amount, to, state: "sent", tx: receipt.transactionHash, instead: null } : spent();
  }

  /** A seat or catalog action signed by the wallet: the message names the target, the time and the content's hash. */
  async function signed(build: (at: number) => string): Promise<{ at: number; signature: Hex }> {
    const s = await wallet();
    const at = now();
    return { at, signature: await s.signMessage(build(at)) };
  }

  const seatAction = async (agentId: string, hash: string, step: Omit<Step, "kind" | "pays" | "details"> & { details?: Record<string, unknown>; pays?: bigint }, kind: "seat" | "secret" = "seat") => {
    const f = await facts();
    await confirmed({ kind, pays: step.pays ?? 0n, details: { agentId, ...step.details }, title: step.title, lines: step.lines });
    return signed((at) => seatMessage(agent(agentId), f.publicUrl, at, hash));
  };

  /** Read proofs this client signed, by seat and wallet: a proof reads for five minutes, so one is reused for four. */
  const readProofs = new Map<string, { at: number; headers: Record<string, string> }>();
  async function seatRead(agentId: string, { fresh = false }: { fresh?: boolean } = {}): Promise<Record<string, string>> {
    if (!options.wallet) throw new ShippedError("no_wallet", `Seat ${agentId} is read by the wallet that holds it. Create the client with that wallet.`);
    const [{ s, at }, f] = await Promise.all([reader(), facts()]);
    const key = `${agent(agentId)}:${s.address}`;
    const kept = readProofs.get(key);
    if (!fresh && kept && at - kept.at < 240) return kept.headers;
    const headers = { "x-wallet": s.address, "x-wallet-at": String(at), "x-wallet-signature": await s.signMessage(seatReadMessage(agent(agentId), f.publicUrl, at)) };
    readProofs.set(key, { at, headers });
    return headers;
  }
  /**
   * A request on the seat's read proof. A kept proof the desk finds stale, as it can when this machine's clock and the
   * desk's differ, is signed again once rather than sent again until it ages out here.
   */
  async function onRead<T>(agentId: string, send: (headers: Record<string, string>) => Promise<T>): Promise<T> {
    try {
      return await send(await seatRead(agentId));
    } catch (error) {
      if (!(error instanceof DeskRefusal && error.status === 401 && error.code === "stale")) throw error;
      return send(await seatRead(agentId, { fresh: true }));
    }
  }
  /** The read session kept for this seat and wallet, opened with one signature when there is none or it is ending. */
  async function seatSession(agentId: string, store: SessionStore): Promise<{ key: string; session: SeatSession }> {
    const s = await wallet();
    const key = `${agent(agentId)}:${s.address}`;
    const kept = store.get(key);
    if (kept && kept.expiresAt > now() + 60) return { key, session: kept };
    const f = await facts();
    const nonce = [...crypto.getRandomValues(new Uint8Array(16))].map((b) => b.toString(16).padStart(2, "0")).join("");
    const proof = await signed((at) => sessionMessage(agent(agentId), f.publicUrl, SESSION_HOURS, at, nonce));
    const opened = await api.post<SeatSession>(`/v1/seats/${agent(agentId)}/sessions`, { ...proof, nonce });
    const session = { token: opened.token, expiresAt: opened.expiresAt };
    store.set(key, session);
    return { key, session };
  }
  /** A read of the seat's lists, on the kept read session where there is a store for one, else on a read proof. */
  async function seatGet<T>(agentId: string, path: string): Promise<T> {
    const url = `/v1/seats/${agent(agentId)}${path}`;
    const store = options.seatSessions;
    if (!store || !options.wallet) return onRead(agentId, (headers) => api.get<T>(url, { headers }));
    const { key, session } = await seatSession(agentId, store);
    try {
      return await api.get<T>(url, { headers: { [SESSION_HEADER]: session.token } });
    } catch (error) {
      if (!(error instanceof DeskRefusal && error.status === 401 && error.code.startsWith("session_"))) throw error;
      store.set(key, null);
      return api.get<T>(url, { headers: { [SESSION_HEADER]: (await seatSession(agentId, store)).session.token } });
    }
  }
  const seatText = async (agentId: string, path: string) => (await onRead(agentId, (headers) => api.send("GET", `/v1/seats/${agent(agentId)}${path}`, { headers }))).text;
  const page = (q: { before?: string; limit?: number } = {}) => {
    const params = new URLSearchParams(Object.entries(q).flatMap(([k, v]): [string, string][] => (v === undefined ? [] : [[k, String(v)]])));
    return params.size ? `?${params}` : "";
  };

  /** Where this client keeps its session over its wallet's seats: the caller's store, or this client's memory. */
  const ownSessions = new Map<string, SeatSession>();
  const overStore: SessionStore = options.clientSessions ?? { get: (key) => ownSessions.get(key) ?? null, set: (key, value) => void (value ? ownSessions.set(key, value) : ownSessions.delete(key)) };
  /** The session kept over this wallet's seats, or null when there is none or it is about to end. */
  const keptOver = async () => {
    const s = await wallet();
    const kept = overStore.get(`seats:${s.address}`);
    return kept && kept.expiresAt > now() + 60 ? kept : null;
  };
  /**
   * Opens a session over every seat this wallet holds, with one signature after the confirm step. `spend`, in USDG, is
   * what the messages it sends may pay in all, across its seats: nothing unless it is named.
   */
  async function openOver(hours: number, spend: string): Promise<SeatSession> {
    if (!Number.isInteger(hours) || hours < 1 || hours > SESSION_HOURS) throw new ShippedError("bad_hours", `A session over your seats lasts 1 to ${SESSION_HOURS} hours.`);
    const most = units(spend, "spend");
    const [s, f] = await Promise.all([wallet(), facts()]);
    const span = hours === 1 ? "1 hour" : `${hours} hours`;
    const pays = most === 0n ? "Its messages may pay nothing: one that needs to pay says so in its answer, and you send it signed instead." : `Its messages may pay at most ${usdgText(most)} USDG in all, across your seats and within each seat's own allowance; one that needs more says so in its answer, and you send it signed instead.`;
    await confirmed({ kind: "seat", pays: 0n, details: { wallet: s.address, hours, spend: most.toString() }, title: `Open a session over your seats for ${span}`, lines: [
      `Sign to let this client read and send messages to every seat ${s.address} holds on this desk for ${span}, without signing each message. Anyone who takes the session's token can do the same until it ends.`,
      pays,
      "Each message runs as a signed one does: it counts against its seat's allowances and your caps, and its agent can read the seat's notes and put what they say in its answer.",
      "The session cannot top up, renew, schedule, add contacts, skills or secrets, open a note or the notebook directly, or delete anything. Messages it sent that have not started when it ends never run.",
    ] });
    const nonce = [...crypto.getRandomValues(new Uint8Array(16))].map((b) => b.toString(16).padStart(2, "0")).join("");
    const proof = await signed((at) => clientSessionMessage(s.address, f.publicUrl, hours, most, at, nonce));
    const opened = await api.post<SeatSession>("/v1/sessions", { wallet: s.address, hours, spend: formatUsdg(most), nonce, ...proof });
    const session = { token: opened.token, expiresAt: opened.expiresAt };
    overStore.set(`seats:${s.address}`, session);
    return session;
  }
  /** A request on the kept session over this wallet's seats; a session the desk no longer takes is forgotten here. */
  async function onSession<T>(send: (headers: Record<string, string>) => Promise<T>): Promise<T> {
    const kept = await keptOver();
    if (!kept) throw new ShippedError("no_session", "Open a session over your seats first, with seats.open: one signature for up to eight hours.");
    try {
      return await send({ [CLIENT_SESSION_HEADER]: kept.token });
    } catch (error) {
      if (error instanceof DeskRefusal && error.status === 401 && error.code.startsWith("session_")) overStore.set(`seats:${(await wallet()).address}`, null);
      throw error;
    }
  }

  /** Every seat this wallet holds, on one session: their lists read and messages sent without a signature each. */
  const seats = {
    /**
     * Opens a session over every seat this wallet holds, with one signature: for `hours`, 1 to 8 (1 by default), and
     * letting the messages it sends pay `spend` USDG in all, nothing by default.
     */
    open: ({ hours = 1, spend = "0" }: { hours?: number; spend?: string } = {}) => openOver(hours, spend),
    /** The session kept over this wallet's seats, while it lasts. */
    session: keptOver,
    /** Every seat the wallet holds, active or in grace, each with its month, use and three latest messages. */
    list: () => onSession((headers) => api.get<{ wallet: string; expiresAt: number; seats: { seat: Record<string, unknown>; messages: Record<string, unknown>[] }[] }>("/v1/seats", { headers })),
    /**
     * Sends a seat this wallet holds a message on the session, with no signature. `key`, 8 to 64 letters, digits, - or
     * _, makes a retried send the same message.
     */
    async message(agentId: string, text: string, { key }: { key?: string } = {}) {
      if (isGrok(text)) throw new ShippedError("signature_required", "Use seat.message to sign each Grok request.");
      try {
        return await onSession((headers) => api.post<{ taskId: string; status?: string; warnings?: string[] }>(`/v1/seats/${agent(agentId)}/messages`, { text, ...(key ? { key } : {}) }, { headers }));
      } catch (error) {
        if (error instanceof DeskRefusal && error.code === "replayed") throw new ShippedError("already_sent", "The desk already has a message with this key: an earlier attempt went through. Read the seat's results to find its task.");
        throw error;
      }
    },
    /**
     * Ends the session this client keeps, on the desk and then here: the token is forgotten only once the desk has
     * answered, and the request is tried three times. A desk that cannot be reached leaves the session open, and kept.
     */
    async end() {
      const key = `seats:${(await wallet()).address}`;
      const kept = overStore.get(key);
      if (!kept) return { ended: false, stopped: 0 };
      let last: unknown = null;
      for (let attempt = 0; attempt < 3; attempt++) {
        try {
          const answer = await api.post<{ ended: boolean; stopped: number }>("/v1/sessions/end", {}, { headers: { [CLIENT_SESSION_HEADER]: kept.token } });
          overStore.set(key, null);
          return answer;
        } catch (error) {
          if (error instanceof DeskRefusal && error.status < 500) throw error;
          last = error;
          await new Promise((resolve) => setTimeout(resolve, 500 * 2 ** attempt));
        }
      }
      throw last;
    },
    /** Ends every session on this wallet's seats, over all of them and on each, from any browser or machine, with one signature. */
    async endAll() {
      const [s, f] = await Promise.all([wallet(), facts()]);
      await confirmed({ kind: "seat", pays: 0n, details: { wallet: s.address }, title: "End every session on your seats", lines: [`Sign to end every session on the seats ${s.address} holds, wherever it was opened: each session over all of them, and each read session on one of them. Messages those sessions sent that have not started never run. It moves no money and changes nothing else on the seats.`] });
      const proof = await signed((at) => endClientSessionsMessage(s.address, f.publicUrl, at));
      const answer = await api.post<{ ended: number; readSessions: number; stopped: number }>("/v1/sessions/end-all", { wallet: s.address, ...proof });
      overStore.set(`seats:${s.address}`, null);
      return answer;
    },
  };

  const seat = {
    sessions: {
      /** Opens a read session on the seat, with one signature, and keeps it in the client's session store. */
      open: async (agentId: string) => {
        if (!options.seatSessions) throw new ShippedError("no_session_store", "Create the client with seatSessions to keep a read session.");
        return (await seatSession(agentId, options.seatSessions)).session;
      },
      /** Ends the read session this client keeps for the seat, on the desk and here. */
      async end(agentId: string) {
        const store = options.seatSessions;
        const s = await wallet();
        const key = `${agent(agentId)}:${s.address}`;
        const kept = store?.get(key);
        store?.set(key, null);
        if (!kept) return { ended: false };
        return api.post<{ ended: boolean }>(`/v1/seats/${agent(agentId)}/sessions/end`, {}, { headers: { [SESSION_HEADER]: kept.token } });
      },
      /** Ends every read session open on the seat, from any browser or machine, with one signature. */
      async endAll(agentId: string) {
        const proof = await seatAction(agentId, hashJson({ action: "sessions.end" }), { title: `End every read session on seat ${agentId}`, lines: [`Sign to end every read session open on seat ${agentId}, wherever it was opened. It moves no money and changes nothing on the seat.`] });
        const s = await wallet();
        options.seatSessions?.set(`${agent(agentId)}:${s.address}`, null);
        return api.post<{ ended: number }>(`/v1/seats/${agent(agentId)}/sessions/end-all`, proof);
      },
    },
    /** The seat as its holder sees it: its month, renewal, inbox address and limits. */
    status: (agentId: string) => seatGet<Record<string, unknown>>(agentId, ""),
    /** Sends the seat an instruction. The agent works on it as a task of its own. */
    async message(agentId: string, text: string) {
      const grok = isGrok(text);
      const lines = grok
        ? [`Sign and send this Grok request to seat ${agentId}`, shown(text), GROK_COST]
        : [`Sign and send this message to seat ${agentId}: ${text.length > 200 ? `${text.slice(0, 200)}…` : text}`];
      const hash = grok ? contentHash.grok(text) : contentHash.message(text);
      const details = grok ? { ...grokRequest(text), operation: grokCommand(text)?.type } : undefined;
      const body = { text, ...(await seatAction(agentId, hash, { title: `Message seat ${agentId}`, lines, details })) };
      try {
        return await api.post<{ taskId: string; status?: string; warnings?: string[] }>(`/v1/seats/${agentId}/messages`, body);
      } catch (error) {
        if (error instanceof DeskRefusal && error.code === "replayed") throw new ShippedError("already_sent", "The desk already has this message: an earlier attempt went through. Read the seat's results to find its task.");
        throw error;
      }
    },
    /** The seat's messages and what came of each, newest first. */
    results: (agentId: string, q?: { before?: string; limit?: number }) => seatGet<{ messages: Record<string, unknown>[]; next: string | null }>(agentId, `/messages${page(q)}`),
    result: (agentId: string, taskId: string) => seatGet<Record<string, unknown>>(agentId, `/messages/${id(taskId, "task")}`),
    /** The seat's usage by month, its bills and its caps. */
    usage: (agentId: string) => seatGet<Record<string, unknown>>(agentId, "/usage"),
    notes: {
      /** The notes by name and size, with each note's address on the desk: `read` returns its text. A note whose stored copy no longer opens is `unreadable`, with no size. */
      list: (agentId: string) => seatGet<{ notes: { name: string; bytes: number | null; unreadable?: true; url: string }[]; notebook: string }>(agentId, "/notes"),
      /** One note, as Markdown. */
      read: (agentId: string, name: string) => seatText(agentId, `/notes/${encodeURIComponent(name)}`),
      /** Every note in one Markdown file. */
      export: (agentId: string) => seatText(agentId, "/notebook"),
      /** Removes one note, such as one whose stored copy no longer opens. The agent can write it again. */
      async remove(agentId: string, name: string) {
        const proof = await seatAction(agentId, contentHash.deleteNote(name), { title: `Remove the note ${name} from seat ${agentId}`, lines: [`Sign to remove the note ${name} from seat ${agentId}'s notebook. The agent can write it again.`] });
        return api.post<{ deleted: string }>(`/v1/seats/${agentId}/notes/${encodeURIComponent(name)}/delete`, proof);
      },
    },
    contacts: {
      list: (agentId: string) => seatGet<{ contacts: unknown[] }>(agentId, "/contacts"),
      /** Allows addresses the seat may write to and be woken by. */
      async allow(agentId: string, addresses: string[]) {
        const proof = await seatAction(agentId, hashJson({ action: "contacts.allow", addresses }), { title: `Add contacts to seat ${agentId}`, lines: [`Sign to let seat ${agentId} write to, and be woken by, ${addresses.join(", ")}.`] });
        return api.post<{ added: number; contacts: unknown[] }>(`/v1/seats/${agentId}/contacts`, { addresses, ...proof });
      },
    },
    schedules: {
      list: (agentId: string) => seatGet<{ schedules: Record<string, unknown>[] }>(agentId, "/schedules"),
      /** A recurring instruction. Every field is sent, so the signed content is exactly what the desk stores. */
      async add(agentId: string, plan: { text: string; days?: string[]; times: string[]; timeZone?: string }) {
        const full = { text: plan.text, days: plan.days ?? ["sun", "mon", "tue", "wed", "thu", "fri", "sat"], times: plan.times, timeZone: plan.timeZone ?? "UTC" };
        const proof = await seatAction(agentId, hashJson({ action: "schedule.add", ...full }), { title: `Schedule work on seat ${agentId}`, lines: [`Sign to have seat ${agentId} run "${full.text.slice(0, 120)}" on ${full.days.join(", ")} at ${full.times.join(", ")} ${full.timeZone}.`] });
        return api.post<{ schedule: Record<string, unknown> }>(`/v1/seats/${agentId}/schedules`, { ...full, ...proof });
      },
      async delete(agentId: string, scheduleId: string) {
        const proof = await seatAction(agentId, hashJson({ action: "schedule.delete", id: scheduleId }), { title: `Delete a schedule on seat ${agentId}`, lines: [`Sign to stop the schedule ${scheduleId} on seat ${agentId}.`] });
        return api.post<{ deleted: string }>(`/v1/seats/${agentId}/schedules/${encodeURIComponent(scheduleId)}/delete`, proof);
      },
    },
    /**
     * Buys usage in advance for a seat this wallet holds: model and spend, in USDG. Orders the top-up with a signed
     * request, then pays it over x402 into the till under the same checks as a quote.
     */
    async topup(agentId: string, amounts: { model?: string; spend?: string }, { maxPrice }: { maxPrice?: string } = {}) {
      const s = await wallet();
      const model = units(amounts.model ?? "0", "model").toString();
      const spend = units(amounts.spend ?? "0", "spend").toString();
      const total = BigInt(model) + BigInt(spend);
      const ceiling = maxPrice === undefined ? null : units(maxPrice, "maxPrice");
      const f = await facts();
      const till = tillOf(f);
      fits(total, ceiling, `This top-up`);
      const proof = await seatAction(agentId, hashJson({ action: "usage.topup", model, spend }), { title: `Top up seat ${agentId}`, lines: [`Sign an order for ${usdgText(BigInt(model))} USDG of model use and ${usdgText(BigInt(spend))} USDG of spend on seat ${agentId}.`, `Pay ${usdgText(total)} USDG over x402 into the desk's till ${till}.`], pays: total });
      const { topup } = await api.post<{ topup: { id: string; amount: string; pay: string | null } }>(`/v1/seats/${agentId}/topups`, { model, spend, ...proof });
      if (BigInt(topup.amount) !== total) throw new CheckFailed("price", `The desk priced the top-up at ${usdgText(BigInt(topup.amount))} USDG, not the ${usdgText(total)} USDG ordered. Nothing was paid.`);
      const answer = await x402(`/v1/seats/${agentId}/topups/${id(topup.id, "top-up")}/pay`, undefined, { amount: total, ceiling, what: "This top-up", s, f, till });
      return api.parse<{ topup: Record<string, unknown> }>(answer, "topup");
    },
    /**
     * Lowers caps mid-month, any of the three, in USDG: the seat's model use and spending for the rest of its month,
     * and the wallet's cap across its seats until it signs another. A cap here only goes lower; a top-up raises one, and
     * a renewal carries the caps its terms name. Answers the seat, with its caps as they are now.
     */
    async lowerCaps(agentId: string, caps: { model?: string; spend?: string; allSeats?: string }) {
      const of = (key: "model" | "spend" | "allSeats") => (caps[key] === undefined ? null : units(caps[key]!, key).toString());
      const asked = { model: of("model"), spend: of("spend"), allSeats: of("allSeats") };
      if (asked.model === null && asked.spend === null && asked.allSeats === null) throw new ShippedError("bad_caps", "Name a cap to lower: model, spend or allSeats. Nothing was signed.");
      const amount = (units: string) => `${usdgText(BigInt(units))} USDG`;
      const seat = [asked.model !== null ? `model use at ${amount(asked.model)}` : null, asked.spend !== null ? `spending at ${amount(asked.spend)}` : null].filter((p) => p !== null).join(" and ");
      const across = asked.allSeats !== null ? `what every seat this wallet holds uses together at ${amount(asked.allSeats)} a month, until you sign another cap across them` : null;
      const lines = [
        seat ? `Sign to cap seat ${agentId}'s ${seat} for the rest of its month, before top-ups${across ? `, and ${across}` : ""}.` : `Sign to cap ${across}.`,
        "A cap here only goes lower: a top-up raises one, and a renewal carries the caps its terms name.",
      ];
      const proof = await seatAction(agentId, hashJson({ action: "caps.lower", ...asked }), { title: `Lower caps on seat ${agentId}`, lines });
      const body = Object.fromEntries(Object.entries(asked).filter(([, v]) => v !== null));
      return api.post<{ seat: Record<string, unknown> }>(`/v1/seats/${agentId}/caps`, { ...body, ...proof });
    },
    /** The seat's trading: its mandate, every order, cancel and refusal, the agent's fills, and the account read now. */
    trading: (agentId: string) => seatGet<Record<string, unknown>>(agentId, "/trading"),
    /**
     * Stops the seat's trading until you resume it, renewals included: the desk cancels the orders the agent placed and
     * closes every position in the mandate's markets, and after that the agent can only cancel its own orders.
     * Answers what it did.
     */
    async stopTrading(agentId: string) {
      const proof = await seatAction(agentId, hashJson(STOP_TRADING), { title: `Stop trading on seat ${agentId}`, lines: [`Sign to stop seat ${agentId}'s trading. The desk cancels the orders the agent placed and closes every position in the mandate's markets with immediate orders, yours there as well. Spot balances stay as they are. From then on the agent can only cancel its own orders, until you resume. To end the key's access on the venue as well, revoke it there.`] });
      return api.post<Record<string, unknown>>(`/v1/seats/${agentId}/trading/stop`, proof);
    },
    /** Lifts a stop: the agent may trade again within the mandate. Nothing else lifts one. */
    async resumeTrading(agentId: string) {
      const proof = await seatAction(agentId, hashJson(RESUME_TRADING), { title: `Resume trading on seat ${agentId}`, lines: [`Sign to let seat ${agentId}'s agent trade again within its mandate.`] });
      return api.post<Record<string, unknown>>(`/v1/seats/${agentId}/trading/resume`, proof);
    },
    /** Takes back a paid renewal whose month has not started; its fee is refunded. Nothing renews by itself. */
    async cancelRenewal(agentId: string) {
      const proof = await seatAction(agentId, hashJson({ action: "renewal.cancel" }), { title: `Take back seat ${agentId}'s renewal`, lines: [`Sign to take back the renewal you paid for seat ${agentId}. Its month has not started, so its fee comes back in full and the seat ends with the month it is in.`] });
      return api.post<Record<string, unknown>>(`/v1/seats/${agentId}/renewal/cancel`, proof);
    },
    /**
     * Wipes what the seat holds now: its notes, memory, mail and mail contacts, skills, secrets, schedules, and the text
     * and results of its messages. The seat keeps running, empty, until its month ends. It cannot be undone.
     */
    async deleteData(agentId: string) {
      const proof = await seatAction(agentId, hashJson({ action: "data.delete" }), { title: `Delete seat ${agentId}'s data`, lines: [`Sign to wipe what seat ${agentId} holds now: its notes, memory, mail and mail contacts, skills, secrets, schedules, and the text and results of its messages. The seat keeps running, empty, until its month ends. This cannot be undone.`] });
      return api.post<{ deleted: boolean; parts: { name: string; clean: boolean }[] }>(`/v1/seats/${agentId}/data/delete`, proof);
    },
    skills: {
      /** What the seat loads now. With a wallet, as the seat's holder, with its own skills named; without, by hash. */
      list: (agentId: string) => (options.wallet ? seatGet<{ skills: unknown[] }>(agentId, "/skills") : api.get<{ skills: unknown[] }>(`/v1/seats/${agent(agentId)}/skills`)),
      /** Each of the seat's skills, loaded or not and why: its own, those staged at hire, and its catalog picks. */
      status: (agentId: string) => seatGet<{ skills: SkillState[] }>(agentId, "/skills/status"),
      async install(agentId: string, bundle: { files: { path: string; content: string }[] }) {
        const proof = await seatAction(agentId, contentHash.bundle(bundle), { title: `Install a skill on seat ${agentId}`, lines: [`Sign and upload a skill bundle of ${plural(bundle.files.length, "file")} to seat ${agentId}. The seat's public record shows its hash.`] });
        return api.post<{ name: string; version: string; hash: string; warnings: unknown[]; files: unknown[] }>(`/v1/seats/${agentId}/skills`, { bundle, ...proof });
      },
      async select(agentId: string, product: string) {
        const proof = await seatAction(agentId, contentHash.selectSkill(product), { title: `Add ${product} to seat ${agentId}`, lines: [`Sign to load the catalog skill ${product} on seat ${agentId}.`] });
        return api.post<unknown>(`/v1/seats/${agentId}/skills/catalog`, { product, ...proof });
      },
      async remove(agentId: string, name: string) {
        const proof = await seatAction(agentId, contentHash.removeSkill(name), { title: `Remove ${name} from seat ${agentId}`, lines: [`Sign to remove the skill ${name} from seat ${agentId}.`] });
        return api.post<unknown>(`/v1/seats/${agentId}/skills/${encodeURIComponent(name)}/remove`, proof);
      },
    },
    secrets: {
      /** Stores a secret for one skill on the seat. The value goes to the desk once, sealed there; it is never shown again. */
      async put(agentId: string, skill: string, name: string, value: string) {
        const proof = await seatAction(agentId, contentHash.putSecret(skill, name, value), { title: `Store ${name} for ${skill} on seat ${agentId}`, lines: [`Sign and send the secret ${name} for the skill ${skill} to seat ${agentId}. The desk seals it; the agent's model never sees it.`] }, "secret");
        const answer = await api.send("PUT", `/v1/seats/${agentId}/secrets/${encodeURIComponent(skill)}/${encodeURIComponent(name)}`, { body: { value, ...proof } });
        return api.parse<{ secret: unknown }>(answer, "secrets");
      },
      async list(agentId: string) {
        const f = await facts();
        const proof = await signed((at) => seatMessage(agent(agentId), f.publicUrl, at, contentHash.listSecrets()));
        return api.post<{ secrets: unknown[] }>(`/v1/seats/${agentId}/secrets/list`, proof);
      },
      async delete(agentId: string, skill: string, name: string) {
        const proof = await seatAction(agentId, contentHash.deleteSecret(skill, name), { title: `Delete ${name} from seat ${agentId}`, lines: [`Sign to delete the secret ${name} for ${skill} on seat ${agentId}.`] }, "secret");
        return api.post<unknown>(`/v1/seats/${agentId}/secrets/${encodeURIComponent(skill)}/${encodeURIComponent(name)}/delete`, proof);
      },
    },
  };

  const catalog = {
    list: () => api.get<{ order: string; products: unknown[] }>("/v1/catalog"),
    get: (productId: string) => api.get<unknown>(`/v1/catalog/${encodeURIComponent(productId)}`),
    submission: (submissionId: string) => api.get<unknown>(`/v1/catalog/submissions/${id(submissionId, "submission")}`),
    /** Submits a product with its skill bundle for review. The wallet must be the product's owner. */
    async submit(product: { id: string; name: string; description: string; site: string; owner: string; payees: string[] }, bundle: { files: { path: string; content: string }[] }) {
      const s = await wallet();
      if (getAddress(product.owner) !== s.address) throw new CheckFailed("owner", `The product names ${product.owner} as its owner, and this wallet is ${s.address}. Sign with the owner wallet.`);
      const f = await facts();
      await confirmed({ kind: "catalog", title: `Submit ${product.name} to the catalog`, lines: [`Sign and submit ${product.id} with a skill bundle of ${plural(bundle.files.length, "file")} for review.`, product.payees.length ? `Payments to ${product.payees.join(", ")} count toward it once each of those wallets signs for it; payments to this wallet count without a second signature.` : "It names no payees, so only payments to this wallet count toward it."], pays: 0n, details: { product } });
      const proof = await signed((at) => catalogMessage(product.id, f.publicUrl, at, contentHash.submitProduct(product, bundle)));
      return api.post<unknown>("/v1/catalog/submissions", { product, bundle, ...proof });
    },
    async withdraw(productId: string) {
      const f = await facts();
      await confirmed({ kind: "catalog", title: `Withdraw ${productId} from the catalog`, lines: [`Sign to take ${productId} out of the catalog. Seats that picked it stop loading it from their next task.`], pays: 0n, details: { productId } });
      const proof = await signed((at) => catalogMessage(productId, f.publicUrl, at, contentHash.withdrawProduct(productId)));
      return api.post<{ withdrawn: string }>(`/v1/catalog/${encodeURIComponent(productId)}/withdraw`, proof);
    },
    /** Signs, as this wallet, that payments to it count toward the product `owner` lists. A submission has to name it. */
    async signPayee(productId: string, owner: string) {
      const s = await wallet();
      const f = await facts();
      await confirmed({ kind: "catalog", title: `Sign as a payee of ${productId}`, lines: [`Sign that payments to ${s.address} count toward ${productId}, listed by ${getAddress(owner)}. It moves no money, and this wallet can release itself later.`], pays: 0n, details: { productId, owner } });
      const deadline = now() + 3600;
      const signature = await s.signTypedData(payeeTypedData(f.chainId, { product: productId, owner: getAddress(owner), desk: f.publicUrl, deadline: BigInt(deadline) }));
      return api.post<{ product: string; payee: string; state: string }>(`/v1/catalog/${encodeURIComponent(productId)}/payees/${s.address}`, { owner: getAddress(owner), deadline, signature });
    },
    /** Signs, as this wallet, that payments to it do not count toward the product, whoever named it as a payee. */
    async releasePayee(productId: string) {
      const s = await wallet();
      const f = await facts();
      await confirmed({ kind: "catalog", title: `Release this wallet from ${productId}`, lines: [`Sign that payments to ${s.address} do not count toward ${productId}. It moves no money.`], pays: 0n, details: { productId } });
      const deadline = now() + 3600;
      const signature = await s.signTypedData(payeeReleaseTypedData(f.chainId, { product: productId, desk: f.publicUrl, deadline: BigInt(deadline) }));
      return api.post<{ product: string; payee: string; state: string }>(`/v1/catalog/${encodeURIComponent(productId)}/payees/${s.address}/release`, { deadline, signature });
    },
  };

  let briefProof: { address: Address; at: number; signature: Hex } | null = null;
  const briefHeaders = (p: NonNullable<typeof briefProof>) => ({ "x-wallet": p.address, "x-wallet-at": String(p.at), "x-wallet-signature": p.signature });

  /**
   * The desk's advice on a brief before any quote: accepted or declined, with the reason, what to change and what the
   * agent would deliver. Nothing is recorded or charged; the review when the client signs is the one that binds. A desk
   * reviews in full only for a wallet that signed `briefsMessage` within the hour and, in private beta, is invited. It answers
   * `unreviewed.code` `unsigned` until it has: with `sign`, the wallet then signs once, and this client sends that
   * signature with every check for the hour. Without `sign` it never asks the wallet.
   */
  async function checkBrief(draft: DraftInput, call: AbortSignal | { signal?: AbortSignal; sign?: boolean } = {}): Promise<Advice> {
    const { signal, sign = false } = call instanceof AbortSignal ? { signal: call } : call;
    const kept = briefProof && now() < briefProof.at + BRIEF_WINDOW - 60 ? briefProof : null;
    const advice = await api.post<Advice>("/v1/briefs/check", draft, { signal, ...(kept ? { headers: briefHeaders(kept) } : {}) });
    if (advice.unreviewed?.code !== "unsigned") return advice;
    briefProof = null;
    if (!sign) return advice;
    const [s, f] = await Promise.all([wallet(), facts()]);
    const at = now();
    briefProof = { address: s.address, at, signature: await s.signMessage(briefsMessage(f.publicUrl, at)) };
    return api.post<Advice>("/v1/briefs/check", draft, { signal, headers: briefHeaders(briefProof) });
  }

  /**
   * The jobs, runs and seats this wallet holds on the desk, to this wallet alone. Each call signs afresh with a new nonce:
   * the desk takes each once. `before` is the `next` of the page before.
   */
  async function hires(q: { before?: string } = {}) {
    if (!options.wallet) throw new ShippedError("no_wallet", "A wallet's hires are listed to that wallet only. Create the client with it.");
    const [s, f] = await Promise.all([wallet(), facts()]);
    const at = now();
    const nonce = [...crypto.getRandomValues(new Uint8Array(16))].map((b) => b.toString(16).padStart(2, "0")).join("");
    const headers = { "x-wallet": s.address, "x-wallet-at": String(at), "x-wallet-nonce": nonce, "x-wallet-signature": await s.signMessage(hiresMessage(s.address, f.publicUrl, at, nonce)) };
    return api.get<Hires>(`/v1/hires${page(q)}`, { headers });
  }

  /**
   * Stages one of a seat's own skills against its quote, before the seat exists: the quote's terms name the skill by
   * its hash, and only those exact files are taken. They load when the seat is recorded.
   */
  const stageSkill = (quoteId: string, bundle: { files: { path: string; content: string }[] }) => api.post<{ name: string; hash: string; state: "staged" }>(`/v1/quotes/${id(quoteId, "quote")}/skills`, { bundle });

  /** The desk's agents and each one's public record: who runs it, its runtime state, who hired it, what it paid. */
  async function agents() {
    const listed = await api.get<{ registrations?: { agentId: number }[] }>("/.well-known/agent-registration.json");
    return Promise.all((listed.registrations ?? []).map((r) => agentRecord(String(r.agentId))));
  }
  const agentRecord = (agentId: string) => api.get<Record<string, unknown>>(`/agents/${agent(agentId)}/data.json`);
  /** The agents a client can choose from when quoting: what each takes, whether it is free now, its skills and record. */
  const roster = () => api.get<{ agents: RosterEntry[] }>("/v1/agents");
  /** How many agents can take a job hire of `amount` USDG now, and the agent's bond on it. The desk's minimum without it. */
  const capacity = (amount?: string) => api.get<Capacity>(`/v1/capacity${amount ? `?amount=${encodeURIComponent(amount)}` : ""}`);

  async function verifyAgent(agentId: string, { allowUnattested = false } = {}): Promise<AgentCheck> {
    if (!options.verifyAgent) throw new ShippedError("needs_node", "Verifying an agent needs Node: run npm run cli -- verify in a checkout of the repository, or create the client with verifyAgent from src/client/node.ts.");
    const f = await facts();
    return options.verifyAgent(agent(agentId), { allowUnattested, registry: f.registry, chainId: f.chainId });
  }

  return {
    desk,
    config: async () => (await facts(true)).config,
    address: async () => (await wallet()).address,
    /** USDG, in base units, this client has signed to pay or fund so far. */
    spent: () => spent,
    checkBrief,
    hires,
    stageSkill,
    uploadInputs,
    heldInputs,
    heldSecrets,
    quote,
    hireJob,
    commissionRun,
    takeSeat,
    takeSeats,
    waitForSeats,
    task: (taskId: string) => getTask(taskId),
    waitFor,
    report,
    /** Step one of a job delivered in two steps, checked against the chain: what its reviewer rules on. */
    hasReadDelivery: (taskId: string) => previews.has(taskId),
    async delivery(...args: Parameters<typeof delivery>) {
      const result = await delivery(...args);
      previews.set(args[0], keccak256(stringToBytes(result.raw)));
      return result;
    },
    readRaw,
    deliveredFiles,
    evidence,
    partLog,
    partLogs,
    redeemInvite,
    /** Accepts a delivered job as its reviewer wallet. Refuses a report that fails verification unless `force`. */
    accept: (taskId: string, reason = "", opts: { force?: boolean; allowUnattested?: boolean } = {}) => rule("accept", taskId, reason, opts),
    /** Rejects a delivered job as its reviewer wallet. Shipped's registry credits the client, who withdraws it with `withdraw`. */
    reject: (taskId: string, reason: string, opts: { allowUnattested?: boolean } = {}) => rule("reject", taskId, reason, opts),
    revise,
    revisions,
    modelKey,
    owed,
    withdraw,
    collectRefund,
    seat,
    seats,
    catalog,
    agents,
    roster,
    capacity,
    agent: agentRecord,
    verifyAgent,
  };
}

export type ShippedAgents = ReturnType<typeof createClient>;
