import { randomUUID } from "node:crypto";
import { getAddress, keccak256, stringToBytes, type Address, type Hash } from "viem";
import { z } from "zod";
import { canonical, CallsError, COUNCIL_MIN_FEE, jobTerms, silenceSplit, usdgToUnits } from "@shippedcalls/sdk";
import { caip10, USDG } from "./chain.ts";
import { MIN_JOB_LEAD, type Config } from "./config.ts";
import { format } from "./policy.ts";
import { engagementTypedData, freshNonce, type EngagementMessage } from "./registry.ts";
import type { Product, QuoteRow } from "./store.ts";
import type { Bill, TermsBill } from "./shapes.ts";

export const QUOTE_TTL = 3_600;
const DAY = 86_400;
const MAX_LEAD = 14 * DAY;
export const SEAT_DAYS = 30;
/** The least time a job quote leaves to accept it, open the job and fund it before its agent stops taking it. */
const FUND_WINDOW = 600;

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
    visibility,
    ownPayees,
    skills,
    figure,
  }),
  z.strictObject({
    product: z.literal("run"),
    client: address,
    /** The product's public docs: the agent starts from here and nowhere else. */
    docsUrl: z.url({ protocol: /^https$/, error: "Give the docs as an https URL." }),
    brief,
    visibility,
    ownPayees,
    figure,
  }),
  z.strictObject({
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
    figure,
  }),
], { error: (issue) => (issue.code === "invalid_union" ? 'Set product to "job", "run" or "seat".' : undefined) });

export type QuoteRequest = z.infer<typeof quoteRequest>;

export interface Terms {
  format: "shipped-agents/terms/v1";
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
  /** `parties`: only the client and the reviewer read the report; the job's evidence is an envelope of its hashes. */
  visibility: Visibility;
  /** Payments to these addresses, or to products these addresses publish, are marked commissioned on the record. */
  ownPayees: Address[];
  /** A seat's price: the month's fee and the usage billed since the last bill, as a total. */
  bill?: TermsBill | null;
  /** A renewal: the engagement of the seat month it continues. */
  renews?: string | null;
  /** A seat's own skills by name and skill hash: the desk loads exactly these files when the seat is recorded. Absent when it brings none. */
  uploads?: { name: string; hash: string }[];
  /** The picture of the order as the client's build drew it: its seed and the version it is pinned to. Absent when the request named none. */
  figure?: { seed: string; version: number };
  issuedAt: number;
  validUntil: number;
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
  terms: Terms;
  /** A seat's bill, itemised, for its holder only: the terms are public and carry the totals. */
  bill: Bill | null;
  /** The terms document exactly as served at `termsURI`; `termsHash` is its keccak256. */
  document: string;
  termsHash: Hash;
  termsURI: string;
  message: EngagementMessage;
  typedData: ReturnType<typeof engagementTypedData>;
}

export class QuoteError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

/** Shipped's registry pays a reviewer at most a tenth of what a job holds, the price and the agent's bond together. */
const REVIEWER_SHARE = 10n;

/** The least price a job needs for `fee` to fit within the registry's share, with the agent's bond at `bps` of the price. */
export function priceFloor(fee: bigint, bps: number): bigint {
  const need = fee * REVIEWER_SHARE;
  const scale = 10_000n + BigInt(bps);
  let price = (need * 10_000n + scale - 1n) / scale;
  while (price + (price * BigInt(bps)) / 10_000n < need) price++;
  return price;
}

const usdg = (units: bigint) => format(units, { decimals: 6, symbol: "USDG" });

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

export function visibilityOf(request: QuoteRequest): Visibility {
  if (request.product === "job" && request.reviewer === "council") {
    if (request.visibility === "parties") throw new QuoteError("council_reads_public", "Shipped's council reads the report without signing in, so a job it reviews has a public report. To keep the report to you and your reviewer, name a reviewer wallet instead.");
    return "public";
  }
  return request.visibility ?? (request.product === "run" ? "public" : "parties");
}

export function priceOf(request: QuoteRequest, config: Config): bigint {
  if (request.product === "run") return config.prices.run;
  if (request.product === "seat") return config.prices.seat;
  const amount = usdgToUnits(request.amount, "amount");
  if (amount < config.prices.jobMin) throw new QuoteError("below_minimum", `A job pays at least ${Number(config.prices.jobMin) / 1e6} USDG.`);
  if (amount > config.prices.jobMax) throw new QuoteError("above_maximum", `A job pays at most ${Number(config.prices.jobMax) / 1e6} USDG.`);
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

export function buildQuote(request: QuoteRequest, ctx: { config: Config; provider: Address; agentId: bigint; agentWallet: Address; now: number; registry: Address; seat?: SeatTerms; pins?: CatalogPin[]; figure?: { seed: string; version: number } | null }): Quote {
  const { config, now } = ctx;
  // A renewal carries its seat's figure, whatever the request names.
  const figure = ctx.figure !== undefined ? ctx.figure : (request.figure ?? null);
  const price = request.product === "seat" && ctx.seat ? BigInt(ctx.seat.bill.total) : priceOf(request, config);
  const bill: Bill | null = request.product === "seat" ? (ctx.seat?.bill ?? { fee: price.toString(), usage: null, total: price.toString() }) : null;
  let deadline: number | null = null;
  let end: number;
  if (request.product === "job") {
    if (request.deadline < now + MIN_JOB_LEAD || request.deadline > now + MAX_LEAD) throw new QuoteError("bad_deadline", "A job is due between one hour and fourteen days from now.");
    if (request.deadline - config.minWorkSeconds < now + FUND_WINDOW) throw new QuoteError("bad_deadline", `A job is due at least ${Math.ceil((config.minWorkSeconds + FUND_WINDOW) / 60)} minutes from now, so it can be funded in time for the agent to take it.`);
    deadline = request.deadline;
    end = deadline + config.reviewWindow + DAY;
  } else if (request.product === "run") {
    deadline = now + 3 * DAY;
    end = deadline + 7 * DAY;
  } else {
    end = ctx.seat ? Number(ctx.seat.end) : now + QUOTE_TTL + SEAT_DAYS * DAY;
  }
  if (request.ownPayees.some((payee) => payee === request.client)) throw new QuoteError("bad_payees", "List payees other than the client. The client's own address always counts as one of its payees.");

  const quoteId = randomUUID();
  const bond = (price * BigInt(config.workerBondBps)) / 10_000n;
  const terms: Terms = {
    format: "shipped-agents/terms/v1",
    quoteId,
    product: request.product,
    provider: ctx.provider,
    agentId: ctx.agentId.toString(),
    agentWallet: ctx.agentWallet,
    client: request.client,
    price: { amount: price.toString(), asset: caip10(USDG, config.chainId), symbol: "USDG", decimals: 6 },
    payment: request.product === "job" ? "shipped-job" : "x402",
    title: request.product === "job" ? request.title : request.product === "run" ? `Commissioned run of ${new URL(request.docsUrl).host}` : ctx.seat?.renews ? "Monthly seat, renewed" : "Monthly seat",
    brief: request.brief,
    docsUrl: request.product === "run" ? request.docsUrl : null,
    skills: request.product === "run" ? [] : request.skills,
    ...(request.product !== "run" ? { catalog: pinsFor(request.skills, ctx.pins ?? []) } : {}),
    deadline,
    seatDays: request.product === "seat" ? SEAT_DAYS : null,
    review: request.product === "job" ? { reviewer: request.reviewer, reviewerFee: (request.reviewer === "council" ? COUNCIL_MIN_FEE : 0n).toString(), window: config.reviewWindow, workerBond: bond.toString(), bondAfterFunding: true, silenceSplitBps: silenceSplit(price, bond), fundBy: request.deadline - config.minWorkSeconds } : null,
    visibility: visibilityOf(request),
    ownPayees: request.ownPayees,
    ...(bill ? { bill: { fee: bill.fee, usage: bill.usage ? { due: bill.usage.due } : null, total: bill.total }, renews: ctx.seat?.renews ?? null } : {}),
    ...(request.product === "seat" && request.uploads.length ? { uploads: request.uploads.map((u) => ({ name: u.name, hash: u.hash.toLowerCase() })) } : {}),
    ...(figure ? { figure: { seed: figure.seed, version: figure.version } } : {}),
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
        { title: terms.title, brief: `${terms.brief}${jobSuffix(2n ** 64n, termsURI)}`, client: terms.client, amount: price, deadline: terms.deadline!, reviewer: terms.review.reviewer, reviewWindow: terms.review.window, reviewerFee: BigInt(terms.review.reviewerFee), workerBond: BigInt(terms.review.workerBond) },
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
  return { terms, bill, document, termsHash, termsURI, message, typedData: engagementTypedData(config.chainId, ctx.registry, message) };
}

/** A seat month's bill, itemised, from its quote: the terms carry only the totals. */
export const seatBill = (row: Pick<QuoteRow, "bill" | "price">): Bill => (row.bill ? (JSON.parse(row.bill) as Bill) : { fee: row.price, usage: null, total: row.price });

/** The message as stored: bigints as decimal strings. */
export const messageToJson = (m: EngagementMessage) => JSON.stringify(m, (_k, v) => (typeof v === "bigint" ? v.toString() : v));
export const messageFromJson = (s: string): EngagementMessage => {
  const raw = JSON.parse(s) as Record<string, string>;
  return { agentId: BigInt(raw.agentId!), client: raw.client as Address, provider: raw.provider as Address, start: BigInt(raw.start!), end: BigInt(raw.end!), termsHash: raw.termsHash as Hash, nonce: BigInt(raw.nonce!), deadline: BigInt(raw.deadline!) };
};
