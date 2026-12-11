import { randomBytes, randomUUID } from "node:crypto";
import { getAddress, keccak256, stringToBytes, toHex, type Address, type Hash, type Hex } from "viem";
import { z } from "zod";
import { canonical, CallsError, COUNCIL_MIN_FEE, jobTerms, silenceSplit, usdgToUnits } from "@shippedcalls/sdk";
import { checksSchema, inputsSchema, PUBLIC_TITLES, privateFits, privateTermsSchema } from "./terms-shape.ts";
import { checksSeconds, EVIDENCE } from "./workroom/wording.ts";
import { caip10, USDG } from "./chain.ts";
import { DELIVERY_V2 } from "./delivery.ts";
import { priceFloor, usdgText } from "./client/checks.ts";
import { MIN_JOB_LEAD, type Config } from "./config.ts";
import { format } from "./policy.ts";
import { engagementTypedData, freshNonce, type EngagementMessage } from "./registry.ts";
import type { Product, QuoteRow } from "./store.ts";
import type { Bill, TermsBill } from "./shapes.ts";
import { mandateRequest, type Mandate } from "./trading/mandate.ts";

export const QUOTE_TTL = 3_600;
const DAY = 86_400;
const MAX_LEAD = 14 * DAY;
export const SEAT_DAYS = 30;
/** The least time a job quote leaves to accept it, open the job and fund it before its agent stops taking it. */
const FUND_WINDOW = 600;
/** The most one delivery's files may take on any desk: what a quote assumes when it is not told the desk's own limit. */
const ARCHIVE_MAX = 256 * 1024 * 1024;

export const address = z.string().regex(/^0x[0-9a-fA-F]{40}$/, "Expected an address: 0x and 40 hex characters.").transform((v) => getAddress(v));

/** Who may read the delivered report: anyone with its address, or only the client and the reviewer. */
export type Visibility = "public" | "parties";
const visibility = z.enum(["public", "parties"]).optional();
const brief = z.string().min(20, "Write the brief in 20 to 1,500 characters.").max(1500, "Write the brief in 20 to 1,500 characters.");
const ownPayees = z.array(address).max(20, "List at most 20 payees.").default([]);
/** Catalog products by id. The quote names each at the version listed when it is issued, with its skill hash. */
const skills = z
  .array(z.string().max(64))
  .max(20, "Pick at most 20 skills.")
  .refine((list) => new Set(list).size === list.length, "Pick each skill once.")
  .default([]);
/** The picture of the order the client's build drew: the draft's id and the version it is pinned to, carried into the terms unchanged. */
const figure = z
  .strictObject({
    seed: z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/, "Give the figure's seed as a lowercase UUID."),
    version: z.number().int().min(1).max(65_535),
  })
  .optional()
  .describe("The picture of the order the client's build drew: the draft's id that seeds it, as a lowercase UUID, and the version of the picture the order is pinned to. Copied into the terms unchanged, so the web app shows the same picture on the hire's task page. Any number of hires may show one picture.");

/** The agent the client chose, by its id: quoted if it is free for the product, refused otherwise. */
const agent = z
  .string()
  .regex(/^\d{1,20}$/, "Give the agent as its decimal id.")
  .optional()
  .describe("The agent you choose, by its id, from GET /v1/agents: the desk quotes it if it is free for this product and refuses the quote with agent_unavailable otherwise. Left out, the desk picks one. Not with agentId, a renewal, which keeps its seat's agent.");

const capAmount = z.string().regex(/^\d{1,12}(\.\d{1,6})?$/, 'Give a cap in USDG as a decimal string, such as "20" or "12.5".');
/** A seat client's own caps on what its usage may come to in a month, in USDG: never above the desk's. */
const caps = z
  .strictObject({
    model: capAmount.optional().describe("The most this seat's model use may come to in a month, at most the desk's seats.modelCap."),
    spend: capAmount.optional().describe("The most this seat's spending may come to in a month, at most the desk's seats.spendCap."),
    allSeats: capAmount.optional().describe("The most every seat this wallet holds on the desk may use together, model use and spending, each seat counted over its current month. It is the wallet's: it replaces the one it set before and holds until it sets another."),
  })
  .optional()
  .describe("Caps of your own, in USDG, on what the seat's usage may come to. Usage is billed on your next renewal at cost plus the desk's handling fee, so these bound that bill. The terms' private part carries the caps that apply, yours or the desk's, so your signature covers them and the public terms do not show them. A renewal keeps the seat's caps unless it names new ones.");

/** Terminal work on the client's files, in a workroom with no network: private to the parties, and offered only where the desk runs one. */
const workroom = z
  .literal(true)
  .optional()
  .describe("Ask for a workroom: the agent works in a shell with no network, and from its first command every tool that reaches outside the desk is closed, so it can call out only before then. Web search, web fetch and connectors are off for the whole hire, which is private to its parties. A desk that offers no workroom refuses the quote.");
/** The client's files for the workroom: listed in the private terms, uploaded before the accept. */
const inputs = inputsSchema
  .optional()
  .describe("Files for the workroom, each by name, size in bytes and sha256, at most 20 and 255 MiB in all. The private terms list them; upload each with PUT /v1/quotes/{quoteId}/inputs/{name}, with your signature over the quote in x-engagement-signature, before you accept or pay, and the agent finds them read-only in /in. Only with workroom: true.");
/** A job's acceptance checks: run by the desk on the delivered files, evidence for the reviewer. */
const checks = checksSchema
  .optional()
  .describe("A job's acceptance checks, at most 5, each a command and the seconds it may run (at most 600). Once the agent delivers, the desk runs each in a fresh workroom, from /work, with the delivered files read-only in /work/out and your files in /in; a check passes when it exits 0 in time. The checks share /work, so name paths in full. The checks are evidence for the reviewer, and the reviewer's ruling decides the payment. Kept in the private terms; the agent can read them only once its workroom is in use. Only on a job with workroom: true.");

export const seatQuoteRequest = z.strictObject({
  product: z.literal("seat"),
  client: address,
  brief,
  skills,
  visibility,
  ownPayees,
  /** The seat's own skills, each by name and skill hash: staged on the desk before the seat is recorded, loaded when it is. */
  uploads: z
    .array(z.strictObject({ name: z.string().max(64).regex(/^[a-z0-9]+(-[a-z0-9]+)*$/, "Name each skill as its manifest does."), hash: z.string().regex(/^0x[0-9a-fA-F]{64}$/, "Give each skill's hash as 0x and 64 hex characters.") }))
    .max(20, "Bring at most 20 skills of your own.")
    .refine((list) => new Set(list.map((u) => u.name)).size === list.length, "Name each skill of your own once.")
    .default([]),
  /** Renews a seat the client already holds. */
  agentId: z.string().regex(/^\d+$/, "Give the seat as its decimal agent id.").optional(),
  agent,
  caps,
  /** Attaches the trade skill: the agent trades the client's own account within this mandate. */
  trading: mandateRequest.optional(),
  figure,
});

export const quoteRequest = z.discriminatedUnion("product", [
  z.strictObject({
    product: z.literal("job"),
    client: address,
    title: z.string().min(3, "Write the title in 3 to 96 characters.").max(96, "Write the title in 3 to 96 characters."),
    brief,
    /** USDG, as a decimal string. */
    amount: z.string().regex(/^\d+(\.\d{1,6})?$/, 'Give the price in USDG as a decimal string, such as "10" or "12.5".'),
    deadline: z.number().int("Give the deadline in whole unix seconds."),
    /** Who accepts or rejects the work: a wallet other than the client, or Shipped's council. */
    reviewer: z.union([z.literal("council"), address], 'Name "council" or a reviewer wallet other than the client.'),
    agent,
    visibility,
    ownPayees,
    skills,
    figure,
    workroom,
    inputs,
    checks,
  }),
  z.strictObject({
    product: z.literal("run"),
    client: address,
    /** The product's public docs: the agent starts from here and nowhere else. */
    docsUrl: z.url({ protocol: /^https$/, error: "Give the docs as an https URL." }),
    brief,
    agent,
    visibility,
    ownPayees,
    figure,
    workroom,
    inputs,
    // Named here only to be refused with the reason: a run has no reviewer to weigh them.
    checks,
  }),
  seatQuoteRequest,
], { error: (issue) => (issue.code === "invalid_union" ? 'Set product to "job", "run" or "seat".' : undefined) });

export type QuoteRequest = z.infer<typeof quoteRequest>;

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
  title: string;
  brief: string;
  docsUrl: string | null;
  skills: string[];
  /**
   * A job's or a seat's catalog skills, `skills` in order, each at the version the desk loads and with that version's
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
  stepOne?: typeof DELIVERY_V2;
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
export function seatCaps(asked: z.infer<typeof caps>, desk: { modelCap: bigint; spendCap: bigint; modelReserve?: bigint }, carried: SeatCaps | null = null): SeatCaps {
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

/** Terms as served at their hash and signed over: a v2 document holds none of the client's words. */
export type PublicTerms = Omit<Terms, "brief" | "docsUrl" | "uploads" | "inputs" | "checks" | "caps" | "trading"> & Partial<Pick<Terms, "brief" | "docsUrl" | "uploads">>;

/**
 * Everything the client of a v2 quote chose in words, kept off the public terms: the title, the brief, the docs address
 * a run starts from (and so the site it may call), a seat's own skills by name and hash, and a seat's caps on usage,
 * which say what the client budgets. The salt keeps anyone from finding the words by hashing guesses.
 */
export interface PrivateTerms {
  format: "shipped-agents/terms-private/v1";
  salt: Hex;
  title: string;
  brief: string;
  docsUrl: string | null;
  uploads: { name: string; hash: string }[];
  /** A workroom hire's files. Absent when it brings none, so earlier parts hash as they did. */
  inputs?: InputFile[];
  /** A workroom job's acceptance checks, with `evidence` beside them. Absent when it names none. */
  checks?: Check[];
  evidence?: typeof EVIDENCE;
  /** A seat's caps on its month's usage. Absent from every other hire, and from seats quoted before them. */
  caps?: SeatCaps;
  /** A seat's trading mandate. Absent from every other hire, and from seats that do not trade. */
  trading?: Mandate;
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
  if (!parsed.success || !privateFits(served.product, parsed.data, served.workroom === true)) throw new Error(`Quote ${served.quoteId}'s private part does not fit a ${served.product}.`);
  const part = parsed.data as PrivateTerms;
  return { ...served, title: part.title, brief: part.brief, docsUrl: part.docsUrl, ...(part.uploads.length ? { uploads: part.uploads } : {}), ...(part.inputs ? { inputs: part.inputs } : {}), ...(part.checks ? { checks: part.checks } : {}), ...(part.caps ? { caps: part.caps } : {}), ...(part.trading ? { trading: part.trading } : {}) };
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

export const jobBond = (price: bigint, config: Config) => (price * BigInt(config.workerBondBps)) / 10_000n;

export function priceOf(request: QuoteRequest, config: Config): bigint {
  if (request.product === "run") return config.prices.run;
  if (request.product === "seat") return config.prices.seat;
  const amount = usdgToUnits(request.amount, "amount");
  if (amount < config.prices.jobMin) throw new QuoteError("below_minimum", `A job pays at least ${usdgText(config.prices.jobMin)} USDG.`);
  if (amount > config.prices.jobMax) throw new QuoteError("above_maximum", `A job pays at most ${usdgText(config.prices.jobMax)} USDG.`);
  return amount;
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

export function buildQuote(request: QuoteRequest, ctx: { config: Config; provider: Address; agentId: bigint; agentWallet: Address; now: number; registry: Address; seat?: SeatTerms; pins?: CatalogPin[]; shell?: boolean; archiveMax?: number; figure?: { seed: string; version: number } | null; caps?: SeatCaps | null; trading?: Mandate | null }): Quote {
  const { config, now } = ctx;
  // A renewal carries its seat's figure, whatever the request names.
  const figure = ctx.figure !== undefined ? ctx.figure : (request.figure ?? null);
  const price = request.product === "seat" && ctx.seat ? BigInt(ctx.seat.bill.total) : priceOf(request, config);
  const bill: Bill | null = request.product === "seat" ? (ctx.seat?.bill ?? { fee: price.toString(), usage: null, total: price.toString() }) : null;
  let deadline: number | null = null;
  let end: number;
  // A job's acceptance checks run after its work and before its deadline, so they push the time to fund it earlier.
  const checksTime = request.product === "job" && request.workroom === true && request.checks?.length ? checksSeconds(request.checks, (request.inputs ?? []).reduce((sum, f) => sum + f.size, 0), ctx.archiveMax ?? ARCHIVE_MAX) : 0;
  if (request.product === "job") {
    if (request.deadline < now + MIN_JOB_LEAD || request.deadline > now + MAX_LEAD) throw new QuoteError("bad_deadline", "A job is due between one hour and fourteen days from now.");
    if (request.deadline - config.minWorkSeconds - checksTime < now + FUND_WINDOW) {
      const lead = Math.ceil((config.minWorkSeconds + checksTime + FUND_WINDOW) / 60);
      if (checksTime) throw new QuoteError("bad_deadline", `A job with these acceptance checks is due at least ${lead} minutes from now. The checks may take up to ${Math.ceil(checksTime / 60)} minutes after the agent's work and before the deadline, and the job has to be funded in time for the agent to work before them.`);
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
  if (request.ownPayees.some((payee) => payee === request.client)) throw new QuoteError("bad_payees", "List payees other than the client. The client's own address always counts as one of its payees.");

  if (request.product === "seat" && request.trading && !ctx.trading) throw new QuoteError("trading_off", "This desk does not take trading mandates. Ask without trading.");
  if (ctx.trading && visibilityOf(request) !== "parties") throw new QuoteError("trading_private", "A seat that trades is private to its client: its mandate and record are never public. Ask again with visibility parties, or leave visibility out.");
  const quoteId = randomUUID();
  const bond = jobBond(price, config);
  const uploads = request.product === "seat" ? request.uploads.map((u) => ({ name: u.name, hash: u.hash.toLowerCase() })) : [];
  const part: PrivateTerms = {
    format: "shipped-agents/terms-private/v1",
    salt: toHex(randomBytes(32)),
    title: request.product === "job" ? request.title : request.product === "run" ? `Commissioned run of ${new URL(request.docsUrl).host}` : ctx.seat?.renews ? "Monthly seat, renewed" : "Monthly seat",
    brief: request.brief,
    docsUrl: request.product === "run" ? request.docsUrl : null,
    uploads,
    ...(files ? { inputs: files.map((f) => ({ name: f.name, size: f.size, sha256: f.sha256 })) } : {}),
    ...(tests ? { checks: tests.map((c) => ({ command: c.command, timeoutSeconds: c.timeoutSeconds })), evidence: EVIDENCE } : {}),
    ...(request.product === "seat" ? { caps: seatCaps(request.caps, config.seats, ctx.caps ?? null) } : {}),
    ...(ctx.trading ? { trading: ctx.trading } : {}),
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
    title: PUBLIC_TITLES[request.product],
    skills: request.product === "run" ? [] : request.skills,
    ...(request.product !== "run" ? { catalog: pinsFor(request.skills, ctx.pins ?? []) } : {}),
    deadline,
    seatDays: request.product === "seat" ? SEAT_DAYS : null,
    ...(request.product === "job" ? { stepOne: DELIVERY_V2 } : {}),
    review: request.product === "job" ? { reviewer: request.reviewer, reviewerFee: (request.reviewer === "council" ? COUNCIL_MIN_FEE : 0n).toString(), window: config.reviewWindow, workerBond: bond.toString(), bondAfterFunding: true, silenceSplitBps: silenceSplit(price, bond), fundBy: request.deadline - config.minWorkSeconds - checksTime } : null,
    visibility: visibilityOf(request),
    ownPayees: request.ownPayees,
    ...(bill ? { bill: { fee: bill.fee, usage: bill.usage ? { due: bill.usage.due } : null, total: bill.total }, renews: ctx.seat?.renews ?? null } : {}),
    ...(figure ? { figure: { seed: figure.seed, version: figure.version } } : {}),
    ...(workroom ? { workroom: true as const } : {}),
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

/** A seat month's bill, itemised, from its quote: the terms carry only the totals. */
export const seatBill = (row: Pick<QuoteRow, "bill" | "price">): Bill => (row.bill ? (JSON.parse(row.bill) as Bill) : { fee: row.price, usage: null, total: row.price });

/** The message as stored: bigints as decimal strings. */
export const messageToJson = (m: EngagementMessage) => JSON.stringify(m, (_k, v) => (typeof v === "bigint" ? v.toString() : v));
export const messageFromJson = (s: string): EngagementMessage => {
  const raw = JSON.parse(s) as Record<string, string>;
  return { agentId: BigInt(raw.agentId!), client: raw.client as Address, provider: raw.provider as Address, start: BigInt(raw.start!), end: BigInt(raw.end!), termsHash: raw.termsHash as Hash, nonce: BigInt(raw.nonce!), deadline: BigInt(raw.deadline!) };
};
