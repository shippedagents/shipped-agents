import { getAddress, isAddress, keccak256, stringToBytes, type Address, type Hash } from "viem";
import type { z } from "zod";
import { canonical, COUNCIL_MIN_FEE, silenceSplit, usdgToUnits } from "@shippedcalls/sdk";
import { plural } from "../plural.ts";
import type { quoteRequest } from "../quote-request.ts";
import type { bundleQuoteSchema, configSchema, QuoteView, TermsBill } from "../shapes.ts";
import { bondOf, privateFits, privateTermsSchema, teamTermsSchema, termsV2Schema } from "../terms-shape.ts";
import { REFUND_AFTER } from "../refund.ts";
import { domainOf, engagementTypes, type EngagementMessage } from "../registry.ts";
import { checksSeconds } from "../workroom/wording.ts";
import { CheckFailed, QuoteExpired } from "./errors.ts";
import { mandateDiffers, mandateRequest, type Mandate } from "../trading/mandate.ts";

export type QuoteInput = z.input<typeof quoteRequest>;
export type Product = QuoteInput["product"];

/** What a bundle's answer gives to sign once for every seat. */
export type TeamView = z.infer<typeof bundleQuoteSchema>["team"];

/** What `/v1/config` publishes, with the till it may add. */
export type DeskConfig = Omit<z.infer<typeof configSchema>, "till"> & { till?: string | null };

/** What the client holds the desk to: the chain, the registry and the till, each published by the desk or pinned by the caller. */
export interface Facts {
  chainId: number;
  registry: Address;
  publicUrl: string;
  usdg: Address;
  config: DeskConfig;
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

/** The least price of a job Shipped's council reviews, on a desk whose agents bond `bps` of the price. */
export const councilFloor = (bps: number) => priceFloor(COUNCIL_MIN_FEE, bps);

// Only these: a resolver may send another .localhost name to the network.
const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]"]);
const host = (url: URL) => (LOOPBACK.has(url.hostname) ? "loopback" : url.hostname);
const path = (url: URL) => url.pathname.replace(/\/+$/, "");

/**
 * Whether two addresses are one desk: the same scheme, host, port and path. The path counts because one gateway can
 * serve several desks, each under its own. Every name of this machine counts as one host, so a development desk that
 * names itself localhost is the desk reached at 127.0.0.1.
 */
export function sameDesk(a: string, b: string): boolean {
  if (!URL.canParse(a) || !URL.canParse(b)) return false;
  const [x, y] = [new URL(a), new URL(b)];
  return x.protocol === y.protocol && x.port === y.port && host(x) === host(y) && path(x) === path(y);
}

/** Seconds a quote must still be open for each step: the desk itself refuses to take a payment in its last ten minutes. */
export const MARGIN = { job: 60, run: 630, seat: 630 } as const;

const DAY = 86_400;
/**
 * The largest bond, in basis points of the price, this client accepts whatever a desk publishes. Until the agent posts
 * it, a bond only raises the share of the price a silent reviewer leaves the agent.
 */
const MAX_BOND_BPS = 2_000;
/** The range of a delivery's limit this client takes from a desk: the desk's own setting runs from 1 to 256 MiB. */
const ARCHIVE_MAX = { least: 1024 * 1024, most: 256 * 1024 * 1024 };
const same = (a: string | null | undefined, b: string | null | undefined) => typeof a === "string" && typeof b === "string" && a.toLowerCase() === b.toLowerCase();
const fail = (check: string, message: string): never => {
  throw new CheckFailed(check, message);
};
const addressOf = (value: unknown, check: string, what: string): Address => (typeof value === "string" && isAddress(value, { strict: false }) ? getAddress(value) : fail(check, `${what} in the quote is not an address. Nothing was signed.`));
const units = (value: unknown, check: string, what: string): bigint => (typeof value === "string" && /^\d{1,78}$/.test(value) ? BigInt(value) : fail(check, `${what} in the quote is not a whole number. Nothing was signed.`));

/** Who reads the report when the request leaves it out, as the desk's rule states it. */

const usdg = (amount: bigint) => {
  const whole = amount / 1_000_000n;
  const fraction = (amount % 1_000_000n).toString().padStart(6, "0").replace(/0+$/, "");
  return fraction ? `${whole}.${fraction}` : whole.toString();
};
export { usdg as formatUsdg };

/** A USDG amount for a person to read, thousands grouped: "1,500" or "1,234.5". Values sent on stay `formatUsdg`. */
export const usdgText = (amount: bigint) => usdg(amount).replace(/^\d+/, (whole) => whole.replace(/\B(?=(\d{3})+$)/g, ","));

/** A unix time as every line the client writes gives it, such as 2026-12-04 01:36:01Z. */
export const formatTime = (seconds: number) => new Date(seconds * 1000).toISOString().replace(".000Z", "Z").replace("T", " ");

/** What the client wrote, as a quote holds it: in v2 terms' private part, in v1 terms themselves. */
export interface Words {
  specialistBrief?: string;
  title: string;
  brief: string;
  docsUrl: string | null;
  uploads: { name: string; hash: string }[];
  /** A workroom hire's files and a workroom job's acceptance checks: empty when it names none. */
  inputs: { name: string; size: number; sha256: string }[];
  checks: { command: string; timeoutSeconds: number }[];
  /** A seat's caps on its month's usage, in USDG units; undefined for every other hire and for terms without them. */
  caps?: { model: string; spend: string; allSeats: string | null };
  /** A seat's trading mandate, to show in words above the signature; undefined when the seat does not trade. */
  trading?: Mandate;
  /** A job hire's parts, each its share in USDG units and its own title and brief, null where it takes the hire's. */
  parts?: { amount: string; title: string | null; brief: string | null }[];
  /** The parts are worked at the same time, each by a subagent of its own. */
  subagents?: true;
  /** The hire runs on the client's own model key, with this model; undefined when it runs on the desk's. */
  model?: { provider: "anthropic"; key: "client"; name: string };
  /** The one message the agent's own wallet signs for the client in this job; undefined for every other hire. */
  signs?: { signer: string; domain: string; type: string; perWeek: number; skillHash?: string };
  /** The desk priced this private job under its hire minimum for an invited client. */
  invitedSingle?: true;
  /** A runner hire's test machine: its sites, hosts, browser, the names of its test secrets and its quoted wait. */
  runner?: { sites: string[]; hosts: string[]; browser: boolean; secrets: string[]; wait: number };
}

/**
 * The words of a quote's client. For v2 terms they come from the private part, which has to be in its format, hold
 * only what its product takes and hash to the terms' `private`; a quote without one, or with one that fails any of
 * these, is refused before anything is signed.
 */
export function wordsOf(quote: Pick<QuoteView, "terms" | "private">): Words {
  const terms = quote.terms;
  if (terms.format === "shipped-agents/terms/v1") return { title: terms.title, brief: terms.brief, docsUrl: terms.docsUrl, uploads: terms.uploads ?? [], inputs: [], checks: [] };
  const part = quote.private ?? fail("terms", "The quote holds no private part, so the brief and title it was made for cannot be checked. Nothing was signed; ask for a new quote.");
  const parsed = privateTermsSchema.safeParse(part);
  if (!parsed.success || !privateFits(terms.product, parsed.data, terms.workroom === true, terms.mode, !!terms.meter?.specialist, (terms as { runner?: unknown }).runner === true)) fail("terms", `The quote's private part holds a field or a value a ${terms.product} does not take. Nothing was signed; ask for a new quote.`);
  if (keccak256(stringToBytes(canonical(part))) !== terms.private) fail("terms", "The quote's private part does not hash to the private hash its terms carry, so the terms may not be about what you wrote. Nothing was signed; ask for a new quote.");
  if (parsed.data!.signs && parsed.data!.signs.signer.toLowerCase() !== terms.agentWallet.toLowerCase()) fail("terms", "The quote's signer is not the agent's own wallet. Nothing was signed.");
  return { title: part.title, brief: part.brief, ...(part.specialistBrief ? { specialistBrief: part.specialistBrief } : {}), docsUrl: part.docsUrl, uploads: part.uploads, inputs: parsed.data!.inputs ?? [], checks: parsed.data!.checks ?? [], ...(parsed.data!.caps ? { caps: parsed.data!.caps } : {}), ...(parsed.data!.parts ? { parts: parsed.data!.parts } : {}), ...(parsed.data!.subagents ? { subagents: parsed.data!.subagents } : {}), ...(parsed.data!.trading ? { trading: parsed.data!.trading } : {}), ...(parsed.data!.model ? { model: parsed.data!.model } : {}), ...(parsed.data!.signs ? { signs: parsed.data!.signs } : {}), ...(parsed.data!.invitedSingle ? { invitedSingle: true as const } : {}), ...(parsed.data!.runner ? { runner: parsed.data!.runner } : {}) };
}

/**
 * Checks a quote against what was asked, the served terms and the desk's own published facts, and returns the
 * engagement to sign, built here from those checked values. Throws CheckFailed naming the first thing that differs,
 * or QuoteExpired when the quote is too close to its end for the next step.
 */
/** A product as the public catalog lists it, as far as the quote check reads it. */
export interface CatalogEntry {
  id: string;
  version: number;
  skill: { version: string; hash: string };
}

export function checkQuote(quote: QuoteView, { request, document, signer, facts, now, signed = false, catalog, current, keySent = false, ownKey = false }: { request: QuoteInput; document: string; signer: Address; facts: Facts; now: number; signed?: boolean; catalog?: readonly CatalogEntry[]; current?: SeatCapsView | null; keySent?: boolean; ownKey?: boolean }): EngagementMessage {
  const terms = quote.terms;

  if (keccak256(stringToBytes(document)) !== quote.termsHash) fail("terms", "The terms the desk serves do not hash to the quote's termsHash. Nothing was signed; ask for a new quote.");
  if (canonical(JSON.parse(document)) !== canonical(terms)) fail("terms", "The terms the desk serves differ from the terms in the quote. Nothing was signed; ask for a new quote.");
  if (quote.termsURI !== `${facts.publicUrl}/v1/terms/${quote.termsHash}`) fail("terms", `The quote's termsURI is not on the desk's own address (${facts.publicUrl}). Nothing was signed.`);
  if (terms.format === "shipped-agents/terms/v1") {
    // Terms in the earlier format hold the title and the brief in the open. They are signed only by a hire that holds
    // its signature from before the desk moved on, so that hire can finish; a quote to sign now has to be v2.
    if (!signed) fail("terms", "The quote's terms are in the earlier format, which would publish your title and brief. Nothing was signed. Ask for a new quote; a desk that answers in the earlier format again is not running the current version.");
  } else if (terms.format === "shipped-agents/terms/v2") {
    if (!termsV2Schema.safeParse(terms).success) fail("terms", "The quote's terms hold a field or a value outside their format, where what you wrote could be published. Nothing was signed; ask for a new quote.");
  } else fail("terms", `The terms are in a format this client does not know (${(terms as { format: string }).format}). Update the client.`);
  const words = wordsOf(quote);

  if (terms.product !== request.product) fail("product", `You asked for a ${request.product} and the quote is for a ${terms.product}. Nothing was signed.`);
  if (terms.mode !== (request.product === "run" ? request.mode : undefined)) fail("request", "The task mode changed. Nothing was signed.");
  if (terms.meter && (request.product !== "run" || request.minutes === undefined)) fail("price", "You did not request a metered run. Nothing was signed.");
  if (request.agent !== undefined && terms.agentId !== request.agent) fail("agent", `You chose agent ${request.agent} and the quote is for agent ${terms.agentId}. Nothing was signed.`);
  const client = getAddress(request.client);
  if (!same(client, signer)) fail("client", `The quote names ${client} as the client, and the wallet signing is ${signer}. Sign with the client wallet.`);
  if (!same(terms.client, client)) fail("client", `The quote names ${terms.client} as the client, not ${client}. Nothing was signed.`);
  if (words.brief !== request.brief) fail("request", "The brief in the quote is not the brief you sent. Nothing was signed.");
  const payees = (request.ownPayees ?? []).map((p) => getAddress(p)).sort();
  if (canonical([...terms.ownPayees].map((p) => getAddress(p)).sort()) !== canonical(payees)) fail("request", "The quote lists payees other than the ones you sent. Nothing was signed.");
  // A renewal carries its seat's figure, whatever the request named; anything else carries exactly the one asked for.
  const renewing = request.product === "seat" && request.agentId !== undefined;
  const drawn = (f: unknown) => f === undefined || (!!f && typeof f === "object" && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(String((f as { seed?: unknown }).seed)) && Number.isInteger((f as { version?: unknown }).version));
  if (renewing ? !drawn(terms.figure) : canonical(terms.figure ?? null) !== canonical(request.figure ?? null)) fail("request", "The agent's figure in the quote is not the one your build drew. Nothing was signed.");
  // Whose key the model runs on: the client's when it sent one, the desk's when it did not. A renewal that leaves it out
  // keeps the seat's, either way. A saved hire keeps only that a key was sent (`keySent`), never the key.
  const sent = typeof request.modelKey === "string" || keySent;
  if (sent && !words.model) fail("request", "You sent a model key and the quote runs on the desk's key. Nothing was signed.");
  // A seat on its own key that a renewal would move to the desk's, though the request never asked for that: the quote was
  // asked without the holder's read proof, and the desk did not keep the seat's key.
  if (renewing && ownKey && request.modelKey === undefined && !words.model) fail("request", "Your seat runs on your own model key, and this renewal quote moves it to the desk's key, which you did not ask for. Nothing was signed. Ask again with the seat's read proof to keep your key, or with modelKey set to null to move the seat to the desk's key.");
  if (words.model && !sent && (request.modelKey === null || !renewing)) fail("request", "The quote runs on your own model key, which you did not send. Nothing was signed.");
  if (words.model && (words.model.provider !== "anthropic" || words.model.name !== facts.config.model)) fail("request", `The quote runs your key on ${words.model.name}, and the desk publishes ${facts.config.model} as its model. Nothing was signed.`);
  if (request.product !== "seat") {
    const asked = request.workroom === true;
    if ((terms.workroom === true) !== asked) fail("request", asked ? "You asked for a workroom and the quote has none. Nothing was signed." : "The quote puts the work in a workroom, which you did not ask for. Nothing was signed.");
    const files = (list: readonly { name: string; size: number; sha256: string }[] | undefined) => canonical((list ?? []).map((f) => ({ name: f.name, size: f.size, sha256: f.sha256.toLowerCase() })));
    if (files(words.inputs) !== files(request.inputs)) fail("request", "The files in the quote are not the ones you listed. Nothing was signed.");
    const tests = (list: readonly { command: string; timeoutSeconds: number }[] | undefined) => canonical((list ?? []).map((c) => ({ command: c.command, timeoutSeconds: c.timeoutSeconds })));
    if (tests(words.checks) !== tests(request.product === "job" ? request.checks : undefined)) fail("request", "The acceptance checks in the quote are not the ones you wrote. Nothing was signed.");
    // The test machine as asked: the same sites, hosts and secret names in the same order, and the browser or not.
    const machine = (r: { sites?: readonly string[]; hosts?: readonly string[]; browser?: boolean; secrets?: readonly string[] } | undefined) => (r ? canonical({ sites: r.sites ?? [], hosts: r.hosts ?? [], browser: r.browser === true, secrets: r.secrets ?? [] }) : null);
    if (machine(words.runner) !== machine(request.runner)) fail("request", request.runner ? "The test machine in the quote is not the one you asked for: its sites, hosts, browser or secrets differ. Nothing was signed." : "The quote runs the work on a test machine, which you did not ask for. Nothing was signed.");
  }
  const visibility = request.visibility ?? "parties";
  if (terms.visibility !== visibility) fail("visibility", `The quote makes the report ${terms.visibility === "public" ? "public" : "readable by its parties only"}, and you asked for ${visibility}. Nothing was signed.`);

  const price = units(terms.price.amount, "price", "The price");
  if (!same(terms.price.asset, `eip155:${facts.chainId}:${facts.usdg}`) || terms.price.symbol !== "USDG" || terms.price.decimals !== 6) fail("price", "The quote is not priced in USDG on the desk's chain. Nothing was signed.");

  if (request.product === "job") {
    if (terms.payment !== "shipped-job") fail("payment", "A job is paid through a Shipped job, and this quote asks for another way. Nothing was signed.");
    if (words.title !== request.title) fail("request", "The title in the quote is not the title you sent. Nothing was signed.");
    if (price !== usdgToUnits(request.amount, "amount")) fail("price", `You offered ${request.amount} USDG and the quote says ${usdg(price)} USDG. Nothing was signed.`);
    if (terms.deadline !== request.deadline) fail("request", "The deadline in the quote is not the one you sent. Nothing was signed.");
    const review = terms.review ?? fail("review", "The job quote names no reviewer. Nothing was signed.");
    const reviewer = request.reviewer === "council" ? "council" : getAddress(request.reviewer);
    if (!(reviewer === "council" ? review.reviewer === "council" : same(review.reviewer, reviewer))) fail("review", `You named ${reviewer} to review the work and the quote names ${review.reviewer}. Nothing was signed.`);
    if (same(review.reviewer, client)) fail("review", "The quote makes the client its own reviewer, which Shipped refuses. Name another wallet or the council.");
    const fee = units(review.reviewerFee, "review", "The reviewer fee");
    if (fee !== (reviewer === "council" ? COUNCIL_MIN_FEE : 0n)) fail("review", `The quote sets a reviewer fee of ${usdg(fee)} USDG, which is not the published fee. Nothing was signed.`);
    const bond = units(review.workerBond, "review", "The worker bond");
    if (facts.config.workerBondBps > MAX_BOND_BPS) fail("review", `The desk publishes a bond of ${facts.config.workerBondBps / 100}% of the price, and this client takes at most ${MAX_BOND_BPS / 100}%. Nothing was signed.`);
    // A hire signed before the desk set or changed its bond cap or minimum is held to the terms it signed: the bond is
    // at most the published share of the price, and the minimum is not asked again.
    const cap = facts.config.bondCap === undefined ? null : BigInt(facts.config.bondCap);
    const share = bondOf(price, facts.config.workerBondBps);
    const published = bondOf(price, facts.config.workerBondBps, cap);
    // A desk that publishes `firstBond` posts no bond on a hire past what its wallet's paid hires earned, and the quote
    // says so. A bond of 0 is taken from no other desk.
    const unbonded = bond === 0n && (signed || facts.config.firstBond === "earned");
    if (!unbonded && (signed ? bond !== published && (bond <= 0n || bond > share) : bond !== published)) fail("review", `The agent's bond in the quote (${usdg(bond)} USDG) is not the desk's published ${facts.config.workerBondBps / 100}% of the price${cap === null || signed ? "" : `, up to ${usdg(cap)} USDG`}. Nothing was signed.`);
    const hire = facts.config.hire;
    // Under the minimum only where the desk publishes the invited route and this quote's signed private terms grant it.
    const single = hire?.invited === true && words.invitedSingle === true && terms.visibility === "parties" && words.parts === undefined && request.subagents !== true;
    if (hire && !signed && !single && price < BigInt(hire.min)) fail("price", `The quote's price (${usdg(price)} USDG) is under the desk's published minimum for a hire, ${usdg(BigInt(hire.min))} USDG. Nothing was signed.`);
    // The quote holds each share in base units, the request in USDG.
    const parts = (list: readonly { amount: string; title?: string | null; brief?: string | null }[] | undefined, toUnits: (amount: string) => bigint) => canonical((list ?? []).map((p) => ({ amount: toUnits(p.amount).toString(), title: p.title ?? null, brief: p.brief ?? null })));
    const quoted = parts(words.parts, (amount) => units(amount, "request", "A part's share"));
    if (quoted !== parts(request.parts, (amount) => usdgToUnits(amount, "parts.amount"))) fail("request", "The parts in the quote are not the ones you asked for. Nothing was signed.");
    if ((words.subagents === true) !== (request.subagents === true)) fail("request", request.subagents ? "You asked for the parts to be worked at the same time, and the quote has one agent work them in turn. Nothing was signed." : "The quote has subagents work the parts, which you did not ask for. Nothing was signed.");
    // A workroom job's checks run between its work and its deadline, so it is funded that much earlier.
    const archiveMax = facts.config.workroomArchiveMax ?? ARCHIVE_MAX.most;
    if (request.workroom === true && !(Number.isSafeInteger(archiveMax) && archiveMax >= ARCHIVE_MAX.least && archiveMax <= ARCHIVE_MAX.most)) fail("review", `The desk publishes ${archiveMax} bytes as the most a delivery may be, and this client takes 1 to 256 MiB. Nothing was signed.`);
    // On the test machine each workroom may wait for it to open, as long as the quote binds: the work's wait and the
    // checks' come out of the time. A fresh quote binds the wait the desk publishes.
    const wait = request.workroom === true && request.runner ? (words.runner?.wait ?? 0) : 0;
    const offered = facts.config.runner?.waitSeconds;
    if (wait && !signed && offered !== undefined && wait !== offered) fail("review", `The quote lets each workroom wait ${wait} s for the test machine, not the ${offered} s the desk publishes. Nothing was signed; ask for a new quote.`);
    const checks = request.workroom === true && request.checks?.length ? checksSeconds(request.checks, (request.inputs ?? []).reduce((sum, f) => sum + f.size, 0), archiveMax, wait) : 0;
    if (review.fundBy !== undefined && (review.fundBy >= request.deadline || (facts.config.minWorkSeconds !== undefined && review.fundBy !== request.deadline - facts.config.minWorkSeconds - wait - checks))) fail("review", `The quote asks for funding by ${formatTime(review.fundBy)}, which is not the desk's published time before the deadline. Nothing was signed. Ask for a new quote.`);
    if (canonical(terms.skills) !== canonical(request.skills ?? [])) fail("request", "The skills in the quote are not the ones you picked. Nothing was signed.");
    if (review.silenceSplitBps !== undefined && review.silenceSplitBps !== silenceSplit(price, bond)) fail("review", `If your reviewer stays silent, the quote leaves the agent ${review.silenceSplitBps} basis points of the job, not the ${silenceSplit(price, bond)} that return your price to you and its bond to the agent. Nothing was signed.`);
    if (terms.refund && terms.refund.from !== terms.deadline! + review.window + REFUND_AFTER) fail("review", "The date from which a refund for failed parts could be sent is not three days after the review window. Nothing was signed.");
    if (review.window !== facts.config.reviewWindow) fail("review", "The review window in the quote is not the desk's published one. Nothing was signed.");
  } else {
    if (terms.payment !== "x402") fail("payment", `A ${request.product} is paid over x402, and this quote asks for another way. Nothing was signed.`);
    const published = facts.config.prices[request.product];
    if (published === undefined) fail("price", `The desk publishes no price for a ${request.product}. Nothing was signed.`);
    if (request.product === "run") {
      const asked = request.specialist;
      const second = terms.meter?.specialist;
      let extra = 0n;
      if (asked) {
        const fee = usdgToUnits(asked.fee, "specialist.fee");
        const most = facts.config.runMeter?.specialistFeeMax;
        if (request.mode !== "task" || !facts.config.runMeter?.specialists || !most || fee > BigInt(most) || terms.meter?.payout !== "agent" || !second ||
            second.agentId !== asked.agent || second.agentId === terms.agentId || second.fee !== fee.toString() || fee <= 0n ||
            words.specialistBrief !== asked.brief || [terms.agentWallet, terms.client, terms.provider, ...terms.ownPayees].some((a) => same(a, second.wallet))) {
          fail("agent", "The specialist, wallet, fee or private brief does not match your task. Nothing was signed.");
        }
        extra = fee + usdgToUnits(request.apiBudget ?? "0", "apiBudget");
      } else if (second || words.specialistBrief) fail("agent", "You did not authorize a specialist. Nothing was signed.");
      if (request.minutes !== undefined) {
        const meter = facts.config.runMeter;
        if (!meter || !terms.meter || terms.meter.minutes !== request.minutes || terms.meter.perMinute !== meter.perMinute || terms.meter.payout !== meter.payout || request.minutes < meter.minMinutes || request.minutes > meter.maxMinutes || BigInt(meter.perMinute) <= 0n || price !== BigInt(request.minutes) * BigInt(meter.perMinute) + extra) fail("price", "The run does not match your time limit, the desk's published rate or the resulting maximum payment. Nothing was signed.");
      } else if (price !== BigInt(published!)) fail("price", `The quote's price (${usdg(price)} USDG) is not the desk's published price for a run. Nothing was signed.`);
      if (request.mode === "task") {
        const rate = facts.config.runMeter;
        const budget = usdgToUnits(request.apiBudget ?? "0", "apiBudget");
        if (!rate?.tasks || !terms.catalog || terms.meter?.apiBudget !== budget.toString() || budget > BigInt(rate.apiMax ?? "0") || budget > BigInt(rate.perMinute) || (budget > 0n && !request.skills?.length)) fail("price", "The task or its API budget does not match the offer. Nothing was signed.");
      } else if (terms.meter?.apiBudget !== undefined) fail("price", "Unexpected API budget. Nothing was signed.");
      if (canonical(terms.skills) !== canonical(request.skills ?? [])) fail("request", "The skills changed. Nothing was signed.");
      if (words.docsUrl !== (request.docsUrl ?? null)) fail("request", "The docs URL in the quote is not the one you sent. Nothing was signed.");
    } else {
      if (canonical(terms.skills) !== canonical(request.skills ?? [])) fail("request", "The skills in the quote are not the ones you picked. Nothing was signed.");
      const own = (list: readonly { name: string; hash: string }[] | undefined) => canonical((list ?? []).map((u) => ({ name: u.name, hash: u.hash.toLowerCase() })));
      if (own(words.uploads) !== own(request.uploads)) fail("request", "The skills of your own in the quote are not the ones you checked. Nothing was signed.");
      if (request.agentId !== undefined && terms.agentId !== request.agentId) fail("request", `You asked to renew seat ${request.agentId} and the quote is for seat ${terms.agentId}. Nothing was signed.`);
      const bill = (terms as { bill?: TermsBill | null }).bill ?? { fee: terms.price.amount, usage: null, total: terms.price.amount };
      if (units(bill.fee, "price", "The seat's fee") !== BigInt(published!)) fail("price", `The seat's monthly fee in the quote (${usdg(BigInt(bill.fee))} USDG) is not the desk's published price. Nothing was signed.`);
      if (bill.usage && request.agentId === undefined) fail("price", "A new seat's quote bills usage, which only a renewal carries. Nothing was signed.");
      const due = bill.usage ? units(bill.usage.due, "price", "The usage due") : 0n;
      if (units(bill.total, "price", "The seat's total") !== BigInt(published!) + due || price !== BigInt(bill.total)) fail("price", "The seat's price is not its fee plus the usage it bills. Nothing was signed.");
      checkCaps(words.caps, request, facts, renewing, current);
      checkMandate(words.trading, request, facts);
    }
  }

  // Each catalog skill is named at the version the desk loads, with that version's hash: what the wallet signs for.
  if (terms.catalog !== undefined) {
    if (canonical(terms.catalog.map((p) => p.id)) !== canonical(terms.skills)) fail("request", "The catalog skills the quote names at their versions are not the skills it lists. Nothing was signed.");
    if (terms.catalog.some((p) => !Number.isInteger(p.version) || p.version < 1 || !/^0x[0-9a-f]{64}$/.test(p.hash))) fail("request", "The quote names a catalog skill without a version and a skill hash. Nothing was signed.");
    // Each at the version the public catalog lists now, with that version's skill: what a client reads before hiring.
    for (const pin of catalog ? terms.catalog : []) {
      const listed = catalog!.find((p) => p.id === pin.id) ?? fail("request", `The quote names the catalog skill ${pin.id}, which the catalog does not list. Nothing was signed; ask for a new quote.`);
      if (listed.version !== pin.version) fail("request", `The quote names ${pin.id} at catalog version ${pin.version}, and the catalog lists version ${listed.version}. Nothing was signed; read the catalog and ask for a new quote.`);
      if (listed.skill.version !== pin.skillVersion || listed.skill.hash.toLowerCase() !== pin.hash.toLowerCase()) fail("request", `The quote names ${pin.id} at catalog version ${pin.version} with a skill the catalog does not list at that version. Nothing was signed; ask for a new quote.`);
    }
  }

  const engagement = signable(quote.typedData, { ...terms, client }, quote.termsHash, facts);
  // A renewal starts when the month it continues ends; everything else starts when it is recorded.
  const renewal = request.product === "seat" && request.agentId !== undefined;
  if (engagement.start !== 0n && !(renewal && engagement.start > BigInt(now - DAY) && engagement.start < engagement.end)) fail("typed_data", "The engagement does not start when it is recorded. Nothing was signed.");
  if (engagement.end <= BigInt(now) || engagement.end > BigInt(terms.validUntil + 60 * DAY)) fail("typed_data", "The engagement's end is outside what any product runs. Nothing was signed.");
  if (terms.validUntil - now < MARGIN[request.product]) throw new QuoteExpired("quote_expired", terms.validUntil <= now ? "The quote has expired. Ask for a new one; nothing was signed or charged." : `The quote ends in under ${plural(Math.ceil(MARGIN[request.product] / 60), "minute")}, too soon to finish this step. Ask for a new one; nothing was signed or charged.`);
  return engagement;
}

/** The engagement a signature request holds, built from checked values: for the pinned registry, and naming what the terms name. */
function signable(typedData: QuoteView["typedData"], terms: { agentId: string; client: string; provider: string; validUntil: number }, termsHash: string, facts: Facts): EngagementMessage {
  const message = typedData.message;
  const domain = typedData.domain as Record<string, unknown>;
  const expected = domainOf(facts.chainId, facts.registry);
  if (domain.name !== expected.name || domain.version !== expected.version || Number(domain.chainId) !== expected.chainId || !same(domain.verifyingContract as string, expected.verifyingContract)) {
    fail("typed_data", `The signature request is not for the Engagement Registry at ${facts.registry} on chain ${facts.chainId}. Nothing was signed.`);
  }
  const types = typedData.types as Record<string, unknown>;
  if (Object.keys(types).some((k) => k !== "Engagement" && k !== "EIP712Domain") || canonical(types.Engagement) !== canonical(engagementTypes.Engagement)) fail("typed_data", "The signature request is not exactly an Engagement. Nothing was signed.");

  const engagement: EngagementMessage = {
    agentId: units(message.agentId, "typed_data", "The agent id"),
    client: addressOf(message.client, "typed_data", "The client"),
    provider: addressOf(message.provider, "typed_data", "The provider"),
    start: units(message.start, "typed_data", "The start"),
    end: units(message.end, "typed_data", "The end"),
    termsHash: (typeof message.termsHash === "string" && /^0x[0-9a-fA-F]{64}$/.test(message.termsHash) ? message.termsHash : fail("typed_data", "The terms hash in the signature request is not a hash.")) as Hash,
    nonce: units(message.nonce, "typed_data", "The nonce"),
    deadline: units(message.deadline, "typed_data", "The signature deadline"),
  };
  if (engagement.agentId.toString() !== terms.agentId) fail("agent", `The signature request names agent ${engagement.agentId} and the terms name agent ${terms.agentId}. Nothing was signed.`);
  if (!same(engagement.client, terms.client)) fail("client", "The signature request names a different client from the terms. Nothing was signed.");
  if (!same(engagement.provider, terms.provider)) fail("typed_data", "The signature request names a different provider from the terms. Nothing was signed.");
  if (engagement.termsHash.toLowerCase() !== termsHash.toLowerCase()) fail("terms", "The signature request covers terms other than the quote's. Nothing was signed.");
  if (engagement.deadline !== BigInt(terms.validUntil)) fail("typed_data", "The signature's deadline is not the quote's. Nothing was signed.");
  return engagement;
}

/**
 * Checks what a whole bundle is signed with: the team's terms as the desk serves them, which have to name exactly the
 * seats whose quotes were checked, each at its agent, its terms and its price, and the engagement over those terms,
 * which runs for exactly the seats' month. Returns the engagement to sign.
 */
export function checkTeam(team: TeamView, { document, seats, signer, facts }: { document: string; seats: readonly { view: QuoteView; message: EngagementMessage }[]; signer: Address; facts: Facts }): EngagementMessage {
  const { terms } = team;
  if (!teamTermsSchema.safeParse(terms).success) fail("terms", "The bundle's terms hold a field or a value outside their format. Nothing was signed; ask for a new bundle.");
  if (keccak256(stringToBytes(document)) !== team.termsHash || canonical(JSON.parse(document)) !== canonical(terms)) fail("terms", "The bundle's terms, as the desk serves them, are not the ones it asks you to sign. Nothing was signed; ask for a new bundle.");
  if (team.termsURI !== `${facts.publicUrl}/v1/terms/${team.termsHash}`) fail("terms", `The bundle's termsURI is not on the desk's own address (${facts.publicUrl}). Nothing was signed.`);
  if (!same(terms.client, signer)) fail("client", `The bundle's terms name ${terms.client} as the client, and the wallet signing is ${signer}. Sign with the client wallet.`);
  const listed = terms.seats.map((s) => [s.quoteId, s.agentId, s.termsHash.toLowerCase(), s.price]);
  const quoted = seats.map(({ view }) => [view.terms.quoteId, view.terms.agentId, view.termsHash.toLowerCase(), view.terms.price.amount]);
  if (canonical(listed) !== canonical(quoted)) fail("terms", "The bundle's terms do not name exactly the seats it quoted. Nothing was signed; ask for a new bundle.");
  const total = seats.reduce((sum, { view }) => sum + BigInt(view.terms.price.amount), 0n);
  if (terms.total !== total.toString()) fail("price", `The bundle's terms come to ${usdg(BigInt(terms.total))} USDG and its seats to ${usdg(total)} USDG. Nothing was signed.`);
  if (seats.some(({ view }) => !same(view.terms.provider, terms.provider))) fail("typed_data", "The bundle's terms name a different provider from its seats. Nothing was signed.");
  if (terms.validUntil !== Math.min(...seats.map(({ view }) => view.terms.validUntil))) fail("terms", "The bundle's terms do not end when its first quote does. Nothing was signed; ask for a new bundle.");
  const engagement = signable(team.typedData, terms, team.termsHash, facts);
  if (engagement.start !== 0n || seats.some(({ message }) => message.end !== engagement.end)) fail("typed_data", "The bundle's engagement does not run for its seats' month. Nothing was signed.");
  return engagement;
}

/** A seat's caps as its status gives them to its holder, in USDG units. */
export interface SeatCapsView {
  model: string;
  spend: string;
  allSeats: string | null;
}

/**
 * A seat's caps, as its terms carry them: never above the desk's published caps, and each the one asked for. Where
 * none was asked for, a new seat's are the desk's, and a renewal's the seat's own as its status gives them (`current`),
 * so a desk cannot lift a client's own cap on a renewal it signs. A cap across seats is the wallet's: a quote carries
 * one only when it was asked for. Terms that carry no caps are refused only when caps were asked for: the desk would
 * not hold the seat to them.
 */
function checkCaps(caps: SeatCapsView | undefined, request: QuoteInput, facts: Facts, renewing: boolean, current: SeatCapsView | null | undefined) {
  const asked = request.product === "seat" ? request.caps : undefined;
  const set = (kind: "model" | "spend" | "allSeats") => (asked?.[kind] === undefined ? null : usdgToUnits(asked[kind]!, `caps.${kind}`));
  if (caps === undefined) {
    if (set("model") !== null || set("spend") !== null || set("allSeats") !== null) fail("caps", "The quote carries none of the caps you set, so the desk would not hold the seat to them. Nothing was signed. Ask a desk that takes caps.");
    return;
  }
  const published = { model: BigInt(facts.config.seats.modelCap), spend: BigInt(facts.config.seats.spendCap) };
  for (const kind of ["model", "spend"] as const) {
    const what = kind === "model" ? "model use" : "spending";
    const value = units(caps[kind], "caps", `The cap on ${what}`);
    if (value > published[kind]) fail("caps", `The quote caps the seat's ${what} at ${usdgText(value)} USDG a month, above the desk's published ${usdgText(published[kind])} USDG. Nothing was signed.`);
    const kept = renewing && current ? units(current[kind], "caps", `The seat's cap on ${what}`) : null;
    const want = set(kind) ?? (renewing ? kept : published[kind]);
    if (want !== null && value !== want) fail("caps", set(kind) === null && renewing ? `Your seat's ${what} is capped at ${usdgText(want)} USDG a month, and the renewal quote says ${usdgText(value)} USDG, which you did not ask for. Nothing was signed.` : `You asked for ${what} capped at ${usdgText(want)} USDG a month and the quote says ${usdgText(value)} USDG. Nothing was signed.`);
  }
  const all = caps.allSeats === null ? null : units(caps.allSeats, "caps", "The cap across your seats");
  const minimum = BigInt(facts.config.seats.modelReserve ?? 0);
  if (BigInt(caps.model) < minimum || (all !== null && all < minimum)) fail("caps", `The model needs at least ${usdgText(minimum)} USDG left under both caps for one request. Nothing was signed.`);
  const want = set("allSeats");
  if (want !== null ? all !== want : all !== null) fail("caps", want !== null ? `You asked for a cap of ${usdgText(want)} USDG across your seats and the quote ${all === null ? "sets none" : `says ${usdgText(all)} USDG`}. Nothing was signed.` : "The quote sets a cap across your seats, which you did not ask for. Nothing was signed.");
}

/**
 * A seat's trading mandate, as its terms carry it: exactly the limits asked for, on a venue and network the desk
 * publishes, with the trade skill the desk publishes. It names no key (the desk makes one for the seat once it is
 * paid), and its schema refuses one. Terms with a mandate nobody asked for are refused too: the client would sign for
 * trading it did not want.
 */
function checkMandate(carried: Mandate | undefined, request: QuoteInput, facts: Facts) {
  const asked = request.product === "seat" ? request.trading : undefined;
  if (!asked) {
    if (carried) fail("trading", "The quote carries a trading mandate you did not ask for. Nothing was signed.");
    return;
  }
  if (!carried) fail("trading", "The quote carries no trading mandate, so the agent would not trade within the one you set. Nothing was signed.");
  const offered = facts.config.trading ?? fail("trading", "This desk publishes no trading, so its quote cannot carry a mandate. Nothing was signed.");
  const parsed = mandateRequest.safeParse(asked);
  if (!parsed.success) fail("trading", "The mandate you set is not one a desk takes. Nothing was signed.");
  const differs = mandateDiffers(carried!, parsed.data!);
  if (differs) fail("trading", `The quote's mandate is not the one you set: ${differs}. Nothing was signed.`);
  if (!offered.venues.some((v) => v.name === carried!.venue && v.network === carried!.network)) fail("trading", `The quote's mandate trades on ${carried!.venue} ${carried!.network}, which this desk does not publish. Nothing was signed.`);
  if (carried!.skill.version !== offered.skill.version || carried!.skill.hash.toLowerCase() !== offered.skill.hash.toLowerCase()) fail("trading", "The quote attaches a trade skill other than the one this desk publishes. Nothing was signed; ask for a new quote.");
}

/** One x402 payment option, as the desk's 402 states it. */
export interface Requirement {
  scheme: string;
  network: string;
  asset: string;
  amount: string;
  payTo: string;
  maxTimeoutSeconds: number;
  extra: Record<string, unknown>;
}

/** The token domain EIP-3009 authorizations for USDG are signed under. */
export const USDG_DOMAIN = { name: "Global Dollar", version: "1" } as const;
/** The longest an authorization may stay usable. The desk asks for five minutes. */
const MAX_AUTHORIZATION = 3_600;

/**
 * Picks the one payment option that pays exactly the quoted price, in USDG on the desk's chain, to the till. Anything
 * else the desk offers is ignored; with no such option the payment is refused before anything is signed.
 */
export function checkRequirement(required: { x402Version?: unknown; accepts?: unknown; resource?: { url?: string } }, { amount, path, facts, till }: { amount: bigint; path: string; facts: Facts; till: Address }): Requirement {
  if (required.x402Version !== 2 || !Array.isArray(required.accepts)) fail("payment", "The desk's payment request is not x402 version 2. Nothing was paid.");
  const url = required.resource?.url;
  if (url && new URL(url, facts.publicUrl).pathname !== path) fail("payment", "The payment request is for a different resource. Nothing was paid.");
  const network = `eip155:${facts.chainId}`;
  const options = (required.accepts as Requirement[]).filter((r) => r && r.scheme === "exact" && r.network === network && same(r.asset, facts.usdg));
  if (options.length === 0) fail("asset", `The desk asks for payment in something other than USDG on chain ${facts.chainId}. Nothing was paid.`);
  const right = options.filter((r) => r.amount === amount.toString());
  if (right.length === 0) fail("price", `The quote says ${usdg(amount)} USDG and the desk now asks for ${options.map((r) => (/^\d+$/.test(r.amount) ? `${usdg(BigInt(r.amount))} USDG` : r.amount)).join(" or ")}. Nothing was paid; ask for a new quote.`);
  const option = right.find((r) => same(r.payTo, till)) ?? fail("pay_to", `The desk asks to be paid at ${right[0]!.payTo}, which is not its till ${till}. Nothing was paid.`);
  if (!(option.maxTimeoutSeconds > 0 && option.maxTimeoutSeconds <= MAX_AUTHORIZATION)) fail("payment", "The payment authorization would stay usable longer than an hour. Nothing was paid.");
  if (option.extra?.name !== USDG_DOMAIN.name || option.extra?.version !== USDG_DOMAIN.version) fail("asset", "The payment names a token domain other than USDG's. Nothing was paid.");
  return option;
}

/**
 * The only typed data the payment signer will sign: one EIP-3009 transfer of the checked amount, from the client to
 * the till, on USDG on the desk's chain. The x402 library builds it; this is the last look before the wallet signs.
 */
export function checkAuthorization(data: { domain?: Record<string, unknown>; primaryType?: string; message?: Record<string, unknown> }, { from, option, facts, now }: { from: Address; option: Requirement; facts: Facts; now: number }) {
  const m = data.message ?? {};
  const ok =
    data.primaryType === "TransferWithAuthorization" &&
    same(data.domain?.verifyingContract as string, facts.usdg) &&
    Number(data.domain?.chainId) === facts.chainId &&
    data.domain?.name === USDG_DOMAIN.name &&
    same(m.from as string, from) &&
    same(m.to as string, option.payTo) &&
    String(m.value) === option.amount &&
    Number(m.validBefore) <= now + option.maxTimeoutSeconds + 60;
  if (!ok) fail("authorization", "The payment to sign is not the one that was checked. Nothing was signed.");
}

