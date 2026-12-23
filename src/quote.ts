import { randomBytes, randomUUID } from "node:crypto";
import { keccak256, stringToBytes, toHex, type Address, type Hash, type Hex } from "viem";
import { canonical, CallsError, COUNCIL_MIN_FEE, jobTerms, silenceSplit, usdgToUnits } from "@shippedcalls/sdk";
import { bondOf, PUBLIC_TITLES, privateFits, privateTermsSchema } from "./terms-shape.ts";
import { checksSeconds, EVIDENCE } from "./workroom/wording.ts";
import { hostRefusal, HOSTS_MAX, hostsOutside, RESERVED_NAMES, SECRET_NAME, SECRETS_MAX, SITES_MAX } from "./runner/wire.ts";
import { caip10, USDG } from "./chain.ts";
import { DELIVERY_V2, DELIVERY_V4, type DELIVERY_V3 } from "./delivery.ts";
import { PART_REFUND, REFUND_AFTER, REFUND_FEE_FROM, type RefundRule } from "./refund.ts";
import { priceFloor, usdgText } from "./client/checks.ts";
import { MIN_JOB_LEAD, type Config } from "./config.ts";
import { format } from "./policy.ts";
import { engagementTypedData, freshNonce, type EngagementMessage } from "./registry.ts";
import type { Product, QuoteRow } from "./store.ts";
import type { Bill, TermsBill } from "./shapes.ts";
import type { Mandate } from "./trading/mandate.ts";
import type { AskedCaps, QuoteRequest, Visibility } from "./quote-request.ts";

export const QUOTE_TTL = 3_600;
const DAY = 86_400;
const MAX_LEAD = 14 * DAY;
export const SEAT_DAYS = 30;
/** The least time a job quote leaves to accept it, open the job and fund it before its agent stops taking it. */
const FUND_WINDOW = 600;
/** The most one delivery's files may take on any desk: what a quote assumes when it is not told the desk's own limit. */
const ARCHIVE_MAX = 256 * 1024 * 1024;

export { address, quoteRequest, quoteRequestWithoutRunner, seatQuoteRequest, type QuoteRequest, type Visibility } from "./quote-request.ts";

/** Terms quoted before the client's words were kept private: every field is in the served document. */
export const TERMS_V1 = "shipped-agents/terms/v1";
/** Terms whose client-written fields are in a private part the document commits to by hash (`private`). */
export const TERMS_V2 = "shipped-agents/terms/v2";

/**
 * A hire's terms as the desk works from them. For v2 terms, the title, brief, docs address and a seat's own skills
 * come from the private part; the served document (`PublicTerms`) carries the product's own title and the part's hash.
 */
export interface Terms {
  format: typeof TERMS_V1 | typeof TERMS_V2;
  /** v2: keccak256 of the private part, as canonical JSON. */
  private?: Hash;
  quoteId: string;
  product: Product;
  provider: Address;
  agentId: string;
  agentWallet: Address;
  client: Address;
  price: { amount: string; asset: string; symbol: "USDG"; decimals: 6 };
  payment: "shipped-job" | "x402";
  mode?: "task";
  specialistBrief?: string;
  meter?: { specialist?: { agentId: string; wallet: Address; fee: string }; minutes: number; perMinute: string; apiBudget?: string; payout?: "agent" };
  title: string;
  brief: string;
  docsUrl: string | null;
  skills: string[];
  /**
   * The selected catalog skills, `skills` in order, each at the version the desk loads and with that version's
   * skill hash. The desk loads exactly these, and refuses the hire when one is no longer offered. Absent from runs, and
   * from terms issued before quotes named versions.
   */
  catalog?: CatalogPin[];
  deadline: number | null;
  seatDays: number | null;
  /**
   * A job's review. The agent posts `workerBond` once the client has funded the price (`bondAfterFunding`), provided
   * the price lands by `fundBy`; a reviewer who stays silent leaves the agent `silenceSplitBps` of the job, which returns
   * the price to the client and the bond to the agent. Terms issued before these held carry none of them.
   */
  review: { reviewer: Address | "council"; reviewerFee: string; window: number; workerBond: string; bondAfterFunding?: boolean; silenceSplitBps?: number; fundBy?: number } | null;
  /**
   * A job's step one: v2 shows the reviewer the capped outline and first ten cut stuck points, with addresses removed.
   * Absent from jobs quoted before it, whose step one stays v1.
   */
  stepOne?: typeof DELIVERY_V2 | typeof DELIVERY_V3 | typeof DELIVERY_V4;
  /**
   * A hire worked by subagents: on an acceptance, the shares of the parts not delivered come back to the client. Absent
   * from hires signed before it, whose acceptance pays the whole price.
   */
  refund?: RefundRule;
  /** `parties`: only the client and the reviewer read the report; the job's evidence is an envelope of its hashes. */
  visibility: Visibility;
  /** Payments to these addresses, or to products these addresses publish, are marked commissioned on the record. */
  ownPayees: Address[];
  /** A seat's price: the month's fee and the usage billed since the last bill, as a total. */
  bill?: TermsBill | null;
  /** A renewal: the engagement of the seat month it continues. */
  renews?: string | null;
  /**
   * A seat month's caps on usage, in USDG units, from the private part: the client's own, or the desk's where it set
   * none. The desk holds the month to these and to its own caps, whichever is lower. Absent from seat terms quoted
   * before they carried caps.
   */
  caps?: SeatCaps;
  /** A seat month's trading mandate, from the private part, which attaches the trade skill. Absent when the seat does not trade. */
  trading?: Mandate;
  /** A seat's own skills by name and skill hash: the desk loads exactly these files when the seat is recorded. Absent when it brings none. */
  uploads?: { name: string; hash: string }[];
  /** The picture of the order as the client's build drew it: its seed and the version it is pinned to. Absent when the request named none. */
  figure?: { seed: string; version: number };
  /** A run or job worked in a workroom: always private to its parties. Absent otherwise. */
  workroom?: true;
  /** A workroom hire's files, from the private part. Absent when it brings none. */
  inputs?: InputFile[];
  /** A workroom job's acceptance checks, from the private part. Absent when it names none. */
  checks?: Check[];
  /**
   * A runner hire's test machine, from the private part: the served terms say only `runner: true`. Absent from every
   * other hire.
   */
  runner?: RunnerHire;
  /** A job hire's parts, from the private part. Absent from a hire of one part. */
  parts?: HirePart[];
  /** The parts are worked at the same time, each by a subagent of its own. */
  subagents?: true;
  /** The hire runs on the client's own model key, from the private part. Absent when it runs on the desk's. */
  model?: ClientModel;
  /** The one message the agent's wallet signs for its client in this job, from the private part. Absent otherwise. */
  signs?: Signs;
  /** The job is priced under the hire minimum for an invited client, from the private part. Absent otherwise. */
  invitedSingle?: true;
  issuedAt: number;
  validUntil: number;
}

/** A seat month's caps on usage, in USDG units. `allSeats` is null when this quote sets no new cap across the wallet's seats. */
export interface SeatCaps {
  model: string;
  spend: string;
  allSeats: string | null;
}

/**
 * The caps a seat quote's terms carry: each the client asked for, or the one the seat it renews carried, or the
 * desk's. A cap above the desk's is refused when asked for, and lowered to the desk's when carried over. The cap
 * across seats is the wallet's: a quote carries one only when asked, and the one the wallet set last holds otherwise.
 */
export function seatCaps(asked: AskedCaps, desk: { modelCap: bigint; spendCap: bigint; modelReserve?: bigint }, carried: SeatCaps | null = null): SeatCaps {
  const ceiling = { model: desk.modelCap, spend: desk.spendCap };
  const of = (kind: "model" | "spend" | "allSeats") => (asked?.[kind] === undefined ? null : usdgToUnits(asked[kind]!, `caps.${kind}`));
  const cap = (kind: "model" | "spend") => {
    const own = of(kind);
    const what = kind === "model" ? "model use" : "spending";
    if (own === 0n) throw new QuoteError("bad_caps", `A cap on ${what} is more than 0 USDG.`);
    if (own !== null && own > ceiling[kind]) throw new QuoteError("bad_caps", `This desk lets a seat's ${what} come to at most ${usdg(ceiling[kind])} a month, so a cap of your own is at most that.`);
    const before = carried ? BigInt(carried[kind]) : ceiling[kind];
    return (own ?? (before < ceiling[kind] ? before : ceiling[kind])).toString();
  };
  const all = of("allSeats");
  if (all === 0n) throw new QuoteError("bad_caps", "A cap across your seats is more than 0 USDG.");
  const model = cap("model");
  const minimum = desk.modelReserve;
  if (minimum && (BigInt(model) < minimum || (all !== null && all < minimum))) throw new QuoteError("bad_caps", `A model request needs at least ${usdg(minimum)} left under both the model cap and any cap across seats. Choose caps that cover one request.`);
  return { model, spend: cap("spend"), allSeats: all !== null ? all.toString() : null };
}

/** A file the client brings to a workroom: its name in /in, its size in bytes and its sha256. */
export interface InputFile {
  name: string;
  size: number;
  sha256: string;
}

/** An acceptance check: a command the desk runs on the delivered files, and the seconds it may take. */
export interface Check {
  command: string;
  timeoutSeconds: number;
}

/**
 * A runner hire's test machine: the sites the agent opens as pages and tests, other hosts it may reach, whether it has
 * a browser, the names of the client's sealed test secrets, and how long each of its workrooms may wait for the
 * machine, bound when it is quoted.
 */
export interface RunnerHire {
  sites: string[];
  hosts: string[];
  browser: boolean;
  secrets: string[];
  /** Seconds each of the hire's workrooms may wait for the test machine to open it: SA_RUNNER_WAIT_SECONDS at quote. */
  wait: number;
}

/** What a desk offers of the test machine, from its runner settings. */
export interface RunnerOffers {
  browser: boolean;
  network: boolean;
  secrets: boolean;
  /** The longest a workroom waits for the test machine to open it, in seconds: SA_RUNNER_WAIT_SECONDS. */
  waitSeconds: number;
}

/** Terms as served at their hash and signed over: a v2 document holds none of the client's words. */
export type PublicTerms = Omit<Terms, "specialistBrief" | "brief" | "docsUrl" | "uploads" | "inputs" | "checks" | "caps" | "parts" | "subagents" | "trading" | "model" | "runner"> & Partial<Pick<Terms, "brief" | "docsUrl" | "uploads">> & { runner?: true };

/**
 * Everything the client of a v2 quote chose in words, kept off the public terms: the title, the brief, the docs address
 * a run starts from (and so the site it may call), a seat's own skills by name and hash, and a seat's caps on usage,
 * which say what the client budgets. The salt keeps anyone from finding the words by hashing guesses.
 */
export interface PrivateTerms {
  format: "shipped-agents/terms-private/v1";
  salt: Hex;
  specialistBrief?: string;
  title: string;
  brief: string;
  docsUrl: string | null;
  uploads: { name: string; hash: string }[];
  /** A workroom hire's files. Absent when it brings none, so earlier parts hash as they did. */
  inputs?: InputFile[];
  /** A workroom job's acceptance checks, with `evidence` beside them. Absent when it names none. */
  checks?: Check[];
  evidence?: typeof EVIDENCE;
  /** A runner hire's test machine, its secrets by name only. Absent from every other hire, so they hash as they did. */
  runner?: RunnerHire;
  /** A seat's caps on its month's usage. Absent from every other hire, and from seats quoted before them. */
  caps?: SeatCaps;
  /** A seat's trading mandate. Absent from every other hire, and from seats that do not trade. */
  trading?: Mandate;
  /** A job hire's parts. Absent from a hire of one part, so a single job hashes as it did. */
  parts?: HirePart[];
  /** Absent from a hire whose parts one agent works in turn, so it hashes as it did. */
  subagents?: true;
  /** The hire runs on the client's own key. Absent when it runs on the desk's. */
  model?: ClientModel;
  /** The one message the agent's wallet signs for its client in this job. Absent from every other hire. */
  signs?: Signs;
  /** The desk priced this private job of one part under its hire minimum because its client is invited. */
  invitedSingle?: true;
}

/**
 * A pinned message the job's agent signs for its client: the wallet that signs, the agent's own, the EIP-712 domain
 * separator and type hash a verifier recomputes, and how many such messages the wallet signs in a UTC week.
 */
export interface Signs {
  signer: Address;
  domain: Hash;
  type: Hash;
  perWeek: number;
  /** The hash of the one skill that may send the signature, where the pinned message names one. */
  skillHash?: Hash;
}

/** A part of a job hire: its share of the price in USDG units, and its own title and brief, or null for the hire's. */
export interface HirePart {
  amount: string;
  title: string | null;
  brief: string | null;
}

/** A hire on the client's own model key: the provider, and the model the agent runs. */
export interface ClientModel {
  provider: "anthropic";
  key: "client";
  name: string;
}

/** The hash v2 terms carry of their private part. */
export const privateHash = (part: PrivateTerms): Hash => keccak256(stringToBytes(canonical(part)));

/**
 * A quote row's terms as the desk works from them: the served document, with a v2 quote's private part put back. A
 * private part out of its format, or holding what its product does not take (a docs address the agent would treat as
 * the client's own site, on a job or a seat), is refused.
 */
export function termsOf(row: Pick<QuoteRow, "terms" | "private">): Terms {
  const served = JSON.parse(row.terms) as Terms;
  if (!row.private) return served;
  const parsed = privateTermsSchema.safeParse(JSON.parse(row.private));
  if (!parsed.success || !privateFits(served.product, parsed.data, served.workroom === true, served.mode, !!served.meter?.specialist, (served as { runner?: unknown }).runner === true)) throw new Error(`Quote ${served.quoteId}'s private part does not fit a ${served.product}.`);
  const part = parsed.data as PrivateTerms;
  return { ...served, ...(part.specialistBrief ? { specialistBrief: part.specialistBrief } : {}), title: part.title, brief: part.brief, docsUrl: part.docsUrl, ...(part.uploads.length ? { uploads: part.uploads } : {}), ...(part.inputs ? { inputs: part.inputs } : {}), ...(part.checks ? { checks: part.checks } : {}), ...(part.runner ? { runner: part.runner } : {}), ...(part.caps ? { caps: part.caps } : {}), ...(part.parts ? { parts: part.parts } : {}), ...(part.subagents ? { subagents: part.subagents } : {}), ...(part.trading ? { trading: part.trading } : {}), ...(part.model ? { model: part.model } : {}), ...(part.signs ? { signs: part.signs } : {}), ...(part.invitedSingle ? { invitedSingle: true as const } : {}) };
}

/**
 * Whether a hire is delivered in two steps: a job quoted under v2 terms. Its reviewer rules on step one, and the
 * report is held until the chain shows an acceptance. A run or a seat is delivered whole, and so is a job whose terms
 * predate v2, as its client signed for.
 */
export const twoStep = (terms: Pick<Terms, "format" | "product">) => terms.product === "job" && terms.format === TERMS_V2;

/** Whether a hire keeps its client's words to its parties: v2 terms that are not public. */
export const privateHire = (terms: Pick<Terms, "format" | "visibility">) => terms.format === TERMS_V2 && terms.visibility === "parties";

/** The served document of a quote row, which anyone may read. */
export const publicTermsOf = (row: Pick<QuoteRow, "terms">) => JSON.parse(row.terms) as PublicTerms;

/**
 * What a job holds on Shipped's registry, which anyone reads: for v2 terms the product's title and the engagement with
 * its terms' address, never the client's words. The registry appends the amounts tag to the brief.
 */
export function onChainJob(terms: { format: Terms["format"]; title: string; brief?: string }, engagementId: string | bigint, termsURI: string) {
  if (terms.format === TERMS_V2) return { title: PUBLIC_TITLES.job, brief: `Shipped Agents engagement ${engagementId}. Terms: ${termsURI}` };
  return { title: terms.title, brief: `${terms.brief}${jobSuffix(engagementId, termsURI)}` };
}

/** A catalog skill as a quote names it: the product, its catalog version, the skill's own version and its hash. */
export interface CatalogPin {
  id: string;
  version: number;
  skillVersion: string;
  hash: string;
}

/** How a seat quote's month runs: from its start (0: when it is recorded) to its end, and what it bills. */
export interface SeatTerms {
  start: bigint;
  end: bigint;
  validUntil: number;
  bill: Bill;
  renews: string | null;
}

export interface Quote {
  /** The terms as served and signed over. */
  terms: PublicTerms;
  /** What the client wrote, for whoever asked for the quote. */
  private: PrivateTerms;
  /** A seat's bill, itemised, for its holder only: the terms are public and carry the totals. */
  bill: Bill | null;
  /** The terms document exactly as served at `termsURI`; `termsHash` is its keccak256. */
  document: string;
  termsHash: Hash;
  termsURI: string;
  message: EngagementMessage;
  typedData: ReturnType<typeof engagementTypedData>;
  /** What the client should know about this quote before signing it, such as caps a renewal could not carry. */
  notices?: string[];
}

export class QuoteError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

const usdg = (units: bigint) => format(units, { decimals: 6, symbol: "USDG" });

/** Why a desk that does not offer Shipped's council refuses a job naming it, at the quote and again at the accept. */
export const COUNCIL_UNAVAILABLE = "Shipped's council does not review jobs on this desk yet: it cannot read the work it would rule on. Name a reviewer wallet instead, a second wallet of yours other than the client.";

/** What Shipped's registry would refuse in a job's terms, in words that name this product's parties. */
function registryRefusal(error: CallsError, { fee, bps }: { fee: bigint; bps: number }): QuoteError {
  switch (error.code) {
    case "fee_over_cap":
      return new QuoteError(error.code, `A job the council reviews needs a price of at least ${usdg(priceFloor(fee, bps))}. Shipped's registry pays a reviewer at most a tenth of what a job holds, the price and the agent's bond together, and the council's fee is ${usdg(fee)}. Raise the price, or name a reviewer wallet of your own.`);
    case "bad_title":
      return new QuoteError(error.code, "The title is longer than the 96 bytes Shipped's registry holds. Shorten it.");
    case "bad_brief":
      return new QuoteError(error.code, "The brief is too long for Shipped's registry once the link to its terms is added. Shorten it.");
    case "client_is_worker":
      return new QuoteError(error.code, "The client is the agent's own wallet. Hire from another wallet.");
    case "reviewer_is_worker":
      return new QuoteError(error.code, "The reviewer is the agent's own wallet. Name another wallet, or the council.");
    default:
      return new QuoteError(error.code, error.message);
  }
}

/**
 * Every product's brief and report stay with the parties unless the client makes them public. A job Shipped's council
 * reviews too: its members read step one with their own keys and rule on it.
 */
export const visibilityOf = (request: QuoteRequest): Visibility => request.visibility ?? "parties";

/** The agent's bond on a job of `price`: the desk's share of the price, at most SA_HIRE_BOND_CAP when it sets one. */
export const jobBond = (price: bigint, config: Pick<Config, "workerBondBps"> & Partial<Pick<Config, "bondCap">>) => bondOf(price, config.workerBondBps, config.bondCap ?? null);

export function runPrice(minutes: number | undefined, { prices, runMeter }: Pick<Config, "prices" | "runMeter">): bigint {
  if (minutes === undefined) return prices.run;
  if (!runMeter) throw new QuoteError("meter_unavailable", "This desk offers fixed-price runs only. Ask without minutes.");
  if (minutes < runMeter.minMinutes || minutes > runMeter.maxMinutes) throw new QuoteError("bad_minutes", `Choose a limit from ${runMeter.minMinutes} to ${runMeter.maxMinutes} minutes, including report checks.`);
  return BigInt(minutes) * BigInt(runMeter.perMinute);
}

type Run = Extract<QuoteRequest, { product: "run" }>;

export function taskPrice(request: Pick<Run, "minutes" | "specialist" | "apiBudget">, config: Pick<Config, "prices" | "runMeter">) {
  const time = runPrice(request.minutes, config);
  if (!request.specialist) return time;
  if (!config.runMeter?.specialists || config.runMeter.payout !== "agent" || !config.runMeter.specialistFeeMax) throw new QuoteError("agent_unavailable", "This desk does not offer specialist hires.");
  const fee = usdgToUnits(request.specialist.fee, "specialist.fee");
  const most = BigInt(config.runMeter.specialistFeeMax);
  if (fee > most) throw new QuoteError("bad_request", `A specialist's fee is at most ${Number(most) / 1e6} USDG on this desk.`);
  return time + fee + usdgToUnits(request.apiBudget ?? "0", "apiBudget");
}

export function runMeterFor(request: Pick<Run, "mode" | "minutes" | "apiBudget" | "skills">, rate: Config["runMeter"]): Terms["meter"] {
  const { minutes, mode } = request;
  if (mode === "task" && (!rate?.tasks || minutes === undefined)) throw new QuoteError("task_unavailable", "This desk does not offer a task without a published minute rate and time limit.");
  if (minutes === undefined || !rate) return;
  const meter = { minutes, perMinute: rate.perMinute, ...(rate.payout ? { payout: rate.payout } : {}) };
  if (mode !== "task") return meter;
  const budget = usdgToUnits(request.apiBudget ?? "0", "apiBudget");
  const max = BigInt(rate.apiMax ?? "0");
  if (budget > max || budget > BigInt(rate.perMinute)) throw new QuoteError("bad_api_budget", `This task can spend at most ${usdg(max)} on APIs.`);
  if (budget > 0n && !request.skills?.length) throw new QuoteError("bad_api_budget", "Pick a catalog skill for the task to spend on, or leave out the API budget.");
  return { ...meter, apiBudget: budget.toString() };
}

export const runTitle = (run: Pick<Run, "docsUrl" | "mode">) => run.mode === "task" ? "One-off task" : `Commissioned run of ${new URL(run.docsUrl!).host}`;

/**
 * A metered run is not taken on the test machine yet: the meter runs through the wait for the machine to open the
 * workroom and the minutes its evidence takes, which the client would pay for without the agent working.
 */
export const RUNNER_METERED = "A run on the test machine is fixed-price for now, since the meter would count the wait for the machine and the time its evidence takes. Ask without minutes.";
export const meteredRunner = (request: QuoteRequest) => request.product === "run" && request.minutes !== undefined && request.runner !== undefined;

/** A job's price. `single`: an invited wallet's private job of one part, which the hire minimum does not apply to. */
export function priceOf(request: QuoteRequest, config: Config, single = false): bigint {
  if (request.product === "run") return taskPrice(request, config);
  if (request.product === "seat") return config.prices.seat;
  const amount = usdgToUnits(request.amount, "amount");
  if (config.hire && !single && amount < config.hire.min) throw new QuoteError("below_hire_minimum", `A job hire on this desk is at least ${usdgText(config.hire.min)} USDG, whether one agent works it or it is split into parts. Ask for ${usdgText(config.hire.min)} USDG or more. Nothing was quoted.`);
  if (amount < config.prices.jobMin) throw new QuoteError("below_minimum", `A job pays at least ${usdgText(config.prices.jobMin)} USDG.`);
  if (amount > config.prices.jobMax) throw new QuoteError("above_maximum", `A job pays at most ${usdgText(config.prices.jobMax)} USDG.`);
  return amount;
}

/** Why a job hire under the desk's minimum is refused: the minimum, and that splitting the hire does not lower it. */

/**
 * A job request's parts as the private terms hold them, checked against the price: each at least the desk's job
 * minimum, together exactly the price, and no more than one agent works in a hire. Null for a hire of one part.
 */
export function partsOf(request: QuoteRequest, price: bigint, config: Pick<Config, "hire" | "prices">): HirePart[] | null {
  if (request.product !== "job") return null;
  const together = request.subagents === true;
  if (request.parts === undefined) {
    if (together) throw new QuoteError("bad_parts", "Subagents each work one part of a hire. List the parts, or leave subagents out.");
    return null;
  }
  if (!config.hire) throw new QuoteError("parts_unavailable", "This desk does not split a hire into parts. Leave parts out and hire one job.");
  if (request.workroom === true) throw new QuoteError("bad_parts", "A hire with a workroom is one part. Leave parts out, or ask without a workroom.");
  const subagents = config.hire.subagents;
  if (together && !subagents) throw new QuoteError("subagents_unavailable", "This desk works a hire's parts in turn. Leave subagents out.");
  if (together && request.reviewer === "council") throw new QuoteError("subagents_unavailable", "Shipped's council does not review hires worked by subagents yet. Name another wallet of yours as the reviewer, or leave subagents out.");
  if (together && request.parts.length > subagents!.parts) throw new QuoteError("too_many_parts", `A hire on this desk has at most ${subagents!.parts} parts, and this one has ${request.parts.length}. Nothing was quoted.`);
  const most = config.hire.partsPerAgent;
  if (!together && request.parts.length > most) throw new QuoteError("too_many_parts", `One agent works every part of a hire on this desk, so a hire has at most ${most} parts, and this one has ${request.parts.length}. Ask for ${most} parts or fewer${subagents ? ", or ask with subagents: true" : ""}. Nothing was quoted.`);
  const shares = request.parts.map((p, n) => {
    const share = usdgToUnits(p.amount, `parts.${n}.amount`);
    if (share < config.prices.jobMin) throw new QuoteError("bad_parts", `Part ${n + 1} is ${usdgText(share)} USDG, and each part is at least ${usdgText(config.prices.jobMin)} USDG. Nothing was quoted.`);
    return share;
  });
  const sum = shares.reduce((total, share) => total + share, 0n);
  if (sum !== price) throw new QuoteError("bad_parts", `The parts come to ${usdgText(sum)} USDG and the hire's amount is ${usdgText(price)} USDG. Make the parts add up to the amount. Nothing was quoted.`);
  return request.parts.map((p, n) => ({ amount: shares[n]!.toString(), title: p.title ?? null, brief: p.brief ?? null }));
}

/**
 * The brief the agent works from: the hire's own, or for a hire in parts, the hire's brief followed by each part in
 * order, with its share and its own title and brief, and how the report is laid out.
 */
export function workBrief(terms: Pick<Terms, "title" | "brief" | "parts" | "price">, from = 0, to = terms.parts?.length ?? 0): string {
  const parts = terms.parts;
  if (!parts?.length) return terms.brief;
  const total = BigInt(terms.price.amount);
  const lines = [
    terms.brief,
    "",
    `This hire has ${parts.length} parts. Work each part from its own brief, in order, and give each part about its share of your time and budget. Deliver one report with one top-level section for each part, in this order, each headed "Part n: " and the part's title.`,
  ];
  for (let n = from; n < to; n++) {
    const part = parts[n]!;
    const share = BigInt(part.amount);
    lines.push("", `Part ${n + 1}: ${part.title ?? terms.title} (${usdgText(share)} of ${usdgText(total)} USDG, ${Number((share * 1000n) / total) / 10}% of the hire)`, part.brief ?? "Work from the hire's brief above.");
  }
  return lines.join("\n");
}

/** The least hours a job leaves the desk: one, and one for each time a hire worked by subagents fills the desk's room for parts. */
const hoursFor = (request: { parts?: readonly unknown[]; subagents?: true }, config: Pick<Config, "hire">) => (request.subagents && request.parts && config.hire?.subagents ? Math.ceil(request.parts.length / config.hire.subagents.atOnce) : 1);

/**
 * A hire's terms as the subagent that works part `n` (from 1) reads them: the part's own title, price and brief, beside
 * the hire's. The parts are worked at the same time and none sees another, so a part without a brief of its own is told
 * which share of the hire's brief is its.
 */
export function partTerms(terms: Terms, n: number): Terms {
  const { parts, subagents: _, ...whole } = terms;
  const part = parts![n - 1]!;
  const of = parts!.length;
  const brief = [
    `This is part ${n} of ${of} of a hire titled "${terms.title}". Other agents work the other parts at the same time, and none of you sees another's work. Do this part alone, completely, and leave the others to them. Your result becomes one section of a single report under the title the desk gives it, so open with the result and start headings of your own at the second level (##).`,
    `The hire's brief:\n${terms.brief}`,
    part.brief
      ? `Your part${part.title ? `, "${part.title}"` : ""}:\n${part.brief}`
      : `Your part${part.title ? `, "${part.title}"` : ""}: share ${n} of ${of} of the hire's brief. Where the brief lists things to cover, split its list in order into ${of} shares and take share ${n}; where it does not, divide the subject the way its wording suggests, in order, and take share ${n}. Say at the start which share you took.`,
  ].join("\n\n");
  return { ...whole, title: part.title ?? terms.title, brief, price: { ...terms.price, amount: part.amount } };
}

/** The most of a brief the desk's screen reads at once: it declines a longer one. */
export const SCREEN_READS = 10_000;
/** The same for a hire worked by subagents, so a hundred parts with briefs of their own take a handful of reviews. */
export const SCREEN_READS_PARTS = 40_000;

export type ScreenTerms = Terms & { forSpecialist?: { agentId: string; fee: string } };

/**
 * What the screen reviews of a hire: its terms as they are, or for a hire in parts, the brief the agent reads cut into
 * pieces the screen reads whole, each the hire's brief and as many whole parts as fit beside it.
 */
export function screenPieces(terms: Terms): ScreenTerms[] {
  if (terms.specialistBrief) {
    const { specialistBrief, meter, ...whole } = terms;
    if (!meter?.specialist) throw new Error("Missing specialist reservation.");
    const { agentId, fee } = meter.specialist;
    return [terms, {
      ...whole, brief: specialistBrief, skills: [], catalog: [], forSpecialist: { agentId, fee },
      meter: { minutes: meter.minutes, perMinute: meter.perMinute, apiBudget: "0" },
    }];
  }
  if (!terms.parts?.length) return [terms];
  const { parts: _, ...whole } = terms;
  return briefPieces(terms).map((brief) => ({ ...whole, brief }));
}

/** The brief the agent reads of a hire in parts, cut into pieces the screen reads whole, the parts numbered throughout. */
export function briefPieces(terms: Pick<Terms, "title" | "brief" | "parts" | "price" | "subagents">): string[] {
  const parts = terms.parts;
  if (!parts?.length) return [terms.brief];
  const pieces: string[] = [];
  let from = 0;
  while (from < parts.length) {
    let to = from + 1;
    while (to < parts.length && workBrief(terms, from, to + 1).length <= (terms.subagents ? SCREEN_READS_PARTS : SCREEN_READS)) to++;
    pieces.push(workBrief(terms, from, to));
    from = to;
  }
  return pieces;
}

/** The pins for `skills`, in their order. The desk pins every skill it resolved before it builds the quote. */
function pinsFor(skills: readonly string[], pins: readonly CatalogPin[]): CatalogPin[] {
  return skills.map((id) => {
    const pin = pins.find((p) => p.id === id);
    if (!pin) throw new Error(`The desk named no catalog version for ${id}.`);
    return { id, version: pin.version, skillVersion: pin.skillVersion, hash: pin.hash.toLowerCase() };
  });
}

/** What the desk appends to a job's brief when it opens the job, at its longest. */
export const jobSuffix = (engagementId: string | bigint, termsURI: string) => `\n\nShipped Agents engagement ${engagementId}. Terms: ${termsURI}`;

export function buildQuote(request: QuoteRequest, ctx: { config: Config; specialistWallet?: Address; provider: Address; agentId: bigint; agentWallet: Address; now: number; registry: Address; seat?: SeatTerms; pins?: CatalogPin[]; shell?: boolean; archiveMax?: number; runner?: RunnerOffers | null; figure?: { seed: string; version: number } | null; caps?: SeatCaps | null; trading?: Mandate | null; model?: ClientModel | null; single?: boolean; signs?: Signs | null; bond?: bigint }): Quote {
  const { config, now } = ctx;
  if (meteredRunner(request)) throw new QuoteError("runner_metered", RUNNER_METERED);
  // A renewal carries its seat's figure, whatever the request names.
  const figure = ctx.figure !== undefined ? ctx.figure : (request.figure ?? null);
  const price = request.product === "seat" && ctx.seat ? BigInt(ctx.seat.bill.total) : priceOf(request, config, ctx.single === true);
  const bill: Bill | null = request.product === "seat" ? (ctx.seat?.bill ?? { fee: price.toString(), usage: null, total: price.toString() }) : null;
  let deadline: number | null = null;
  let end: number;
  // A runner hire's workrooms may each wait for the test machine before they open: the work's comes out of its time,
  // and the checks' out of theirs.
  const wait = request.product !== "seat" && request.runner && ctx.runner ? ctx.runner.waitSeconds : 0;
  // A job's acceptance checks run after its work and before its deadline, so they push the time to fund it earlier.
  const checksTime = request.product === "job" && request.workroom === true && request.checks?.length ? checksSeconds(request.checks, (request.inputs ?? []).reduce((sum, f) => sum + f.size, 0), ctx.archiveMax ?? ARCHIVE_MAX, wait) : 0;
  const workTime = config.minWorkSeconds + wait;
  if (request.product === "job") {
    if (request.deadline < now + MIN_JOB_LEAD || request.deadline > now + MAX_LEAD) throw new QuoteError("bad_deadline", "A job is due between one hour and fourteen days from now.");
    const hours = hoursFor(request, config);
    if (request.deadline < now + hours * MIN_JOB_LEAD) throw new QuoteError("bad_deadline", `The desk works up to ${config.hire!.subagents!.atOnce} parts at once, so a hire of ${request.parts!.length} is due at least ${hours} hours from now. Nothing was quoted.`);
    if (request.deadline - workTime - checksTime < now + FUND_WINDOW) {
      const lead = Math.ceil((workTime + checksTime + FUND_WINDOW) / 60);
      if (checksTime) throw new QuoteError("bad_deadline", `A job with these acceptance checks is due at least ${lead} minutes from now. The checks may take up to ${Math.ceil(checksTime / 60)} minutes after the agent's work and before the deadline, and the job has to be funded in time for the agent to work before them.`);
      if (wait) throw new QuoteError("bad_deadline", `A job on the test machine is due at least ${lead} minutes from now. Its workroom may wait up to ${Math.ceil(wait / 60)} minutes for the test machine to open it, and the job has to be funded in time for the agent to work after that.`);
      throw new QuoteError("bad_deadline", `A job is due at least ${lead} minutes from now, so it can be funded in time for the agent to take it.`);
    }
    // A job is delivered in two steps, and its reviewer rules on step one, which a reviewer reads with a signed request.
    // Shipped's council does not sign one yet: it would rule on nothing, and the agent would lose its bond.
    if (request.reviewer === "council" && !config.councilReadsStepOne) throw new QuoteError("council_unavailable", COUNCIL_UNAVAILABLE);
    deadline = request.deadline;
    end = deadline + config.reviewWindow + DAY;
  } else if (request.product === "run") {
    deadline = now + 3 * DAY;
    end = deadline + 7 * DAY;
  } else {
    end = ctx.seat ? Number(ctx.seat.end) : now + QUOTE_TTL + SEAT_DAYS * DAY;
  }
  // A workroom hire's delivery and summary would carry what the workroom returned, so only its parties read them.
  const workroom = request.product !== "seat" && request.workroom === true;
  if (workroom && !ctx.shell) throw new QuoteError("workroom_unavailable", "This desk does not offer a workroom. Ask without one.");
  if (workroom && visibilityOf(request) !== "parties") throw new QuoteError("workroom_private", "A hire with a workroom is private to its parties. Ask again with visibility parties, or leave visibility out.");
  const files = request.product !== "seat" && request.inputs?.length ? request.inputs : null;
  const tests = request.product !== "seat" && request.checks?.length ? request.checks : null;
  if (tests && request.product === "run") throw new QuoteError("checks_job_only", "Acceptance checks are for jobs, whose reviewer weighs them before ruling. A run has no reviewer. Ask without checks, or hire a job.");
  if ((files || tests) && !workroom) throw new QuoteError("workroom_needed", `${files ? "Files" : "Acceptance checks"} go with a workroom. Ask again with workroom: true.`);
  const runner = request.product !== "seat" && request.runner ? checkRunner(request.runner, workroom, ctx.runner ?? null) : null;
  if (request.ownPayees.some((payee) => payee === request.client)) throw new QuoteError("bad_payees", "List payees other than the client. The client's own address always counts as one of its payees.");

  if (request.product === "seat" && request.trading && !ctx.trading) throw new QuoteError("trading_off", "This desk does not take trading mandates. Ask without trading.");
  if (ctx.trading && visibilityOf(request) !== "parties") throw new QuoteError("trading_private", "A seat that trades is private to its client: its mandate and record are never public. Ask again with visibility parties, or leave visibility out.");
  const quoteId = randomUUID();
  // The desk names its own only for a first hire that carries none (src/desk.ts `bondFor`).
  const bond = ctx.bond ?? jobBond(price, config);
  const split = partsOf(request, price, config);
  const meter = request.product === "run" ? runMeterFor(request, config.runMeter) : undefined;
  const specialist = request.product === "run" && request.specialist;
  if (specialist) {
    const wallet = ctx.specialistWallet;
    if (!meter || request.mode !== "task" || workroom || !wallet || specialist.agent === ctx.agentId.toString() || [ctx.agentWallet, request.client, ctx.provider, ...request.ownPayees].some((address) => address.toLowerCase() === wallet.toLowerCase())) {
      throw new QuoteError("agent_unavailable", "Choose another pool agent with a separate wallet for this task.");
    }
    meter.specialist = { agentId: specialist.agent, wallet, fee: usdgToUnits(specialist.fee, "specialist.fee").toString() };
  }
  const uploads = request.product === "seat" ? request.uploads.map((u) => ({ name: u.name, hash: u.hash.toLowerCase() })) : [];
  const part: PrivateTerms = {
    format: "shipped-agents/terms-private/v1",
    salt: toHex(randomBytes(32)),
    title: request.product === "job" ? request.title : request.product === "run" ? runTitle(request) : ctx.seat?.renews ? "Monthly seat, renewed" : "Monthly seat",
    brief: request.brief,
    ...(specialist ? { specialistBrief: specialist.brief } : {}),
    docsUrl: request.product === "run" ? request.docsUrl ?? null : null,
    uploads,
    ...(files ? { inputs: files.map((f) => ({ name: f.name, size: f.size, sha256: f.sha256 })) } : {}),
    ...(tests ? { checks: tests.map((c) => ({ command: c.command, timeoutSeconds: c.timeoutSeconds })), evidence: EVIDENCE } : {}),
    ...(runner ? { runner } : {}),
    ...(request.product === "seat" ? { caps: seatCaps(request.caps, config.seats, ctx.caps ?? null) } : {}),
    ...(ctx.trading ? { trading: ctx.trading } : {}),
    ...(split ? { parts: split } : {}),
    ...(split && request.product === "job" && request.subagents ? { subagents: true as const } : {}),
    ...(ctx.model ? { model: { provider: ctx.model.provider, key: ctx.model.key, name: ctx.model.name } } : {}),
    ...(ctx.signs && request.product === "job" ? { signs: ctx.signs } : {}),
    // The client signs for the invited price itself: an invitation lives in the hashed terms, never in a setting alone.
    ...(ctx.single && config.hire && price < config.hire.min ? { invitedSingle: true as const } : {}),
  };
  const terms: PublicTerms = {
    format: TERMS_V2,
    private: privateHash(part),
    quoteId,
    product: request.product,
    provider: ctx.provider,
    agentId: ctx.agentId.toString(),
    agentWallet: ctx.agentWallet,
    client: request.client,
    price: { amount: price.toString(), asset: caip10(USDG, config.chainId), symbol: "USDG", decimals: 6 },
    payment: request.product === "job" ? "shipped-job" : "x402",
    ...(meter ? { meter } : {}),
    ...(request.product === "run" && request.mode ? { mode: request.mode } : {}),
    title: PUBLIC_TITLES[request.product],
    skills: request.skills ?? [],
    ...(request.product !== "run" || request.mode === "task" ? { catalog: pinsFor(request.skills ?? [], ctx.pins ?? []) } : {}),
    deadline,
    seatDays: request.product === "seat" ? SEAT_DAYS : null,
    ...(request.product === "job" ? { stepOne: part.subagents ? DELIVERY_V4 : DELIVERY_V2 } : {}),
    ...(request.product === "job" && part.subagents ? { refund: { rule: PART_REFUND, from: request.deadline + config.reviewWindow + REFUND_AFTER, feeFrom: REFUND_FEE_FROM } } : {}),
    review: request.product === "job" ? { reviewer: request.reviewer, reviewerFee: (request.reviewer === "council" ? COUNCIL_MIN_FEE : 0n).toString(), window: config.reviewWindow, workerBond: bond.toString(), bondAfterFunding: true, silenceSplitBps: silenceSplit(price, bond), fundBy: request.deadline - workTime - checksTime } : null,
    visibility: visibilityOf(request),
    ownPayees: request.ownPayees,
    ...(bill ? { bill: { fee: bill.fee, usage: bill.usage ? { due: bill.usage.due } : null, total: bill.total }, renews: ctx.seat?.renews ?? null } : {}),
    ...(figure ? { figure: { seed: figure.seed, version: figure.version } } : {}),
    ...(workroom ? { workroom: true as const } : {}),
    ...(runner ? { runner: true as const } : {}),
    issuedAt: now,
    validUntil: Math.min(now + QUOTE_TTL, ctx.seat?.validUntil ?? Infinity),
  };
  const document = canonical(terms);
  const termsHash = keccak256(stringToBytes(document));
  const termsURI = `${config.publicUrl}/v1/terms/${termsHash}`;
  if (terms.review) {
    // Refuse here anything Shipped's registry would refuse, before the engagement goes on chain.
    try {
      jobTerms(
        { ...onChainJob(terms, 2n ** 64n, termsURI), client: terms.client, amount: price, deadline: terms.deadline!, reviewer: terms.review.reviewer, reviewWindow: terms.review.window, reviewerFee: BigInt(terms.review.reviewerFee), workerBond: BigInt(terms.review.workerBond) },
        { worker: ctx.agentWallet, now },
      );
    } catch (error) {
      if (error instanceof CallsError) throw registryRefusal(error, { fee: BigInt(terms.review.reviewerFee), bps: config.workerBondBps });
      throw error;
    }
  }
  const message: EngagementMessage = {
    agentId: ctx.agentId,
    client: request.client,
    provider: ctx.provider,
    start: ctx.seat?.start ?? 0n,
    end: BigInt(end),
    termsHash,
    nonce: freshNonce(),
    deadline: BigInt(terms.validUntil),
  };
  return { terms, private: part, bill, document, termsHash, termsURI, message, typedData: engagementTypedData(config.chainId, ctx.registry, message) };
}

/**
 * A runner hire's test machine as its terms will name it, checked against the desk's limits and what it offers. Every
 * refusal says what to change; none reaches the network.
 */
export function checkRunner(asked: Omit<RunnerHire, "wait">, workroom: boolean, offers: RunnerOffers | null): RunnerHire {
  const bad = (message: string) => new QuoteError("bad_runner", message);
  if (!workroom) throw new QuoteError("workroom_needed", "A test machine goes with a workroom. Ask again with workroom: true.");
  if (!offers) throw new QuoteError("runner_unavailable", "This desk does not run hires on a test machine. Ask without runner.");
  const listed = (names: string[], what: string, max: number) => {
    if (names.length > max) throw bad(`List at most ${max} ${what}.`);
    for (const name of names) {
      const why = hostRefusal(name);
      if (why) throw bad(`${why} Each of runner.${what} is a public host name, such as app.example.com.`);
    }
  };
  listed(asked.sites, "sites", SITES_MAX);
  listed(asked.hosts, "hosts", HOSTS_MAX);
  // A host is reached only under a site the client proved it controls, so the list never opens one no proof covers.
  const [outside] = hostsOutside(asked);
  if (outside) throw new QuoteError("host_outside_sites", `${outside} is not one of your sites or a subdomain of one. Each of runner.hosts must be a site or a subdomain of a site, such as api.example.com under example.com. List its site in runner.sites, with its proof file, or leave the host out.`);
  const twice = [...asked.sites, ...asked.hosts].find((name, i, all) => all.indexOf(name) !== i);
  if (twice) throw bad(`${twice} is listed twice. Name each host once, as a site or as a host.`);
  if (asked.secrets.length > SECRETS_MAX) throw bad(`Name at most ${SECRETS_MAX} secrets.`);
  for (const name of asked.secrets) {
    if (!SECRET_NAME.test(name)) throw bad(`${JSON.stringify(name.slice(0, 64))} is not a secret's name: capital letters, digits and underscores, starting with a letter, at most 64 characters, such as DEPLOYER_KEY.`);
    if (RESERVED_NAMES.has(name)) throw bad(`${name} is a name the workroom keeps for itself. Name the secret something else.`);
  }
  if (new Set(asked.secrets).size !== asked.secrets.length) throw bad("Name each secret once.");
  if (asked.browser && !asked.sites.length) throw bad("The browser opens only your own sites. List at least one in runner.sites, or ask without the browser.");
  if (asked.browser && !offers.browser) throw new QuoteError("runner_browser_off", "This desk's test machine offers no browser now. Ask without it.");
  if ((asked.sites.length || asked.hosts.length) && !offers.network) throw new QuoteError("runner_network_off", "This desk's test machine reaches no sites or hosts of a hire's own now, only the public code hosts. Ask without sites and hosts.");
  if (asked.secrets.length && !offers.secrets) throw new QuoteError("runner_secrets_off", "This desk's test machine takes no test secrets now. Ask without secrets.");
  return { sites: [...asked.sites], hosts: [...asked.hosts], browser: asked.browser, secrets: [...asked.secrets], wait: offers.waitSeconds };
}

/** A seat month's bill, itemised, from its quote: the terms carry only the totals. */
export const seatBill = (row: Pick<QuoteRow, "bill" | "price">): Bill => (row.bill ? (JSON.parse(row.bill) as Bill) : { fee: row.price, usage: null, total: row.price });

/** The message as stored: bigints as decimal strings. */
export const messageToJson = (m: EngagementMessage) => JSON.stringify(m, (_k, v) => (typeof v === "bigint" ? v.toString() : v));
export const messageFromJson = (s: string): EngagementMessage => {
  const raw = JSON.parse(s) as Record<string, string>;
  return { agentId: BigInt(raw.agentId!), client: raw.client as Address, provider: raw.provider as Address, start: BigInt(raw.start!), end: BigInt(raw.end!), termsHash: raw.termsHash as Hash, nonce: BigInt(raw.nonce!), deadline: BigInt(raw.deadline!) };
};
