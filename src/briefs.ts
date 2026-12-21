import type { Context, Hono } from "hono";
import type { Address, Hex } from "viem";
import { z } from "zod";
import { usdgToUnits } from "@shippedcalls/sdk";
import { proofOf, READ_WINDOW, type Proof } from "./access.ts";
import type { Bucket, Config } from "./config.ts";
import { DeskError } from "./errors.ts";
import type { Limiter } from "./limits.ts";
import { draftRequest, type DraftRequest } from "./quote-request.ts";
import { briefPieces, QuoteError, runMeterFor, taskPrice, runTitle, type Terms } from "./quote.ts";
import { bondOf } from "./terms-shape.ts";
import type { Advice, Draft, DraftAccess, Unreviewed } from "./screen.ts";
import { BRIEF_WINDOW, briefsMessage } from "./signing.ts";

export { draftRequest, type DraftInput, type DraftRequest } from "./quote-request.ts";

export type Advise = (draft: Draft, access: DraftAccess) => Promise<Advice>;

export const adviceSchema = z.strictObject({
  decision: z.enum(["accepted", "declined"]),
  code: z.string().describe("`taken` when the model accepted it, `rules_passed` when only the fixed rules read it, or the rule or review category that declined it, as listed in the hiring guide."),
  reason: z.string().describe("One sentence the client reads."),
  change: z.string().nullable().describe("For a decline, what to change. Null when nothing would make the desk take the work."),
  deliverable: z.string().nullable().describe("When the model accepted it: the checkable result the agent would hand over, in one sentence."),
  by: z.enum(["rules", "model"]),
  complete: z.boolean().describe("True when the brief went through every check a draft can take: the fixed rules and, on a desk with a model, its review. The deadline, the price and the skills are reviewed with the terms at signing, and that review decides."),
  unreviewed: z
    .strictObject({ code: z.enum(["no_model", "scripted", "check_limit", "checks_busy", "not_invited", "unsigned", "screen_budget", "review_unavailable", "review_unclear"]), reason: z.string(), retryAfter: z.number().int().nullable().describe("Seconds before a full review is worth asking for again, or null when asking again does not help.") })
    .nullable()
    .describe("Why the model did not read a brief the fixed rules passed. Null when it did, or when the rules declined it."),
});

/** What the desk prices a hire at, as `/v1/config` publishes it. */
export type Pricing = Pick<Config, "prices" | "workerBondBps" | "runMeter"> & Partial<Pick<Config, "bondCap">>;

/**
 * The title each product's terms carry, so the review reads a draft as it would read the quote, and the hire's own
 * amounts: a job's price and bond when the draft names its price, the desk's price for a run or a seat.
 */
export function draftOf(request: DraftRequest, pricing: Pricing): Draft {
  return draftsOf(request, pricing)[0]!;
}

/**
 * The drafts the desk reviews: one, or for a hire in parts the brief the agent will read, in the pieces the screen
 * reads at signing, so a part's own brief is reviewed before anything is signed.
 */
export function draftsOf(request: DraftRequest, { prices, runMeter, workerBondBps, bondCap = null }: Pricing): Draft[] {
  if (request.product === "job") {
    const price = request.amount === undefined ? null : usdgToUnits(request.amount, "amount");
    const own = price === null ? [] : [price, bondOf(price, workerBondBps, bondCap)];
    const parts = request.parts?.map((p, n) => ({ amount: usdgToUnits(p.amount, `parts.${n}.amount`).toString(), title: p.title ?? null, brief: p.brief ?? null }));
    const total = price ?? (parts ?? []).reduce((sum, p) => sum + BigInt(p.amount), 0n);
    const briefs = parts && total > 0n ? briefPieces({ title: request.title, brief: request.brief, parts, price: { amount: total.toString() } as Terms["price"] }) : [request.brief];
    return briefs.map((brief) => ({ product: "job", title: request.title, brief, docsUrl: null, own }));
  }
  if (request.product === "run") {
    const { docsUrl, brief, specialist } = request;
    try {
      const price = taskPrice(request, { prices, runMeter });
      const meter = runMeterFor(request, runMeter);
      const lead: Draft = { product: "run", title: runTitle(request), brief, docsUrl: docsUrl ?? null, ...(request.mode ? { mode: request.mode, skills: request.skills ?? [] } : {}), own: [price], ...(meter ? { meter } : {}) };
      if (!specialist || !meter) return [lead];
      const reserved = { agentId: specialist.agent, fee: usdgToUnits(specialist.fee, "specialist.fee").toString() };
      return [
        { ...lead, meter: { ...meter, specialist: reserved } },
        { ...lead, brief: specialist.brief, skills: [], forSpecialist: reserved, meter: { minutes: meter.minutes, perMinute: meter.perMinute, apiBudget: "0" } },
      ];
    } catch (error) {
      if (error instanceof QuoteError) throw new DeskError(400, error.code, error.message);
      throw error;
    }
  }
  return [{ product: "seat", title: "Monthly seat", brief: request.brief, docsUrl: null, own: [prices.seat] }];
}

export interface BriefAccess {
  /** A public desk accepts any signing wallet. A private desk also checks its invite list. */
  invited: ((wallet: string) => boolean) | null;
  requestAccessUrl: string;
  desk: string;
  signedBy: (address: Address, message: string, signature: Hex) => Promise<boolean>;
  now?: () => number;
}

async function reviewer(access: BriefAccess, headers: Headers, client: string | undefined): Promise<{ wallet: string } | Unreviewed> {
  let proof: Proof | null = null;
  try {
    proof = proofOf(headers);
  } catch (error) {
    // A malformed proof counts as none: the rules answer, as for a check that carries no proof.
    if (!(error instanceof DeskError)) throw error;
  }
  const wallet = client ?? proof?.address.toLowerCase();
  if (access.invited && (!wallet || !access.invited(wallet))) return { code: "not_invited", reason: `Shipped Agents is in private beta, so only the desk's fixed rules read briefs from wallets not on its invite list. Request access at ${access.requestAccessUrl}.`, retryAfter: null };
  const unsigned = { code: "unsigned", reason: `A full review needs ${access.invited ? "this invited wallet's" : "your wallet's"} signature, so only the fixed rules read the brief. Sign the four lines "Shipped Agents", "Review briefs for one hour", "Desk ${access.desk}" and "At <unix seconds>" with it (personal_sign), and send X-Wallet, X-Wallet-At and X-Wallet-Signature with each check for the hour.`, retryAfter: null };
  if (!proof || !wallet || proof.address.toLowerCase() !== wallet) return unsigned;
  const age = (access.now ?? (() => Math.floor(Date.now() / 1000)))() - proof.at;
  if (age > BRIEF_WINDOW || age < -READ_WINDOW) return unsigned;
  try {
    return (await access.signedBy(proof.address, briefsMessage(access.desk, proof.at), proof.signature)) ? { wallet } : unsigned;
  } catch (error) {
    if (!(error instanceof DeskError)) throw error;
    // A signature in a form wallets do not return is refused like a wrong one; only a chain that cannot be read is
    // worth asking again for.
    if (error.code !== "chain_unavailable") return unsigned;
    return { code: "review_unavailable", reason: "The desk could not check the wallet's signature just now, so only the fixed rules read the brief. Ask again in a minute.", retryAfter: 60 };
  }
}

const wait = (s: number) => (s < 120 ? `${s} seconds` : `${Math.ceil(s / 60)} minutes`);

/**
 * POST /v1/briefs/check: the desk's advice on a brief before any quote or signature. The fixed rules always answer.
 * The model reviews a brief they pass while the asking address, the wallet it names and the desk as a whole each have
 * reviews left in their own buckets, kept apart from the reviews a wallet's signatures spend; past any of them the
 * rules answer alone and say why. Full reviews require a signature and, in private beta, an invite.
 */
export function mountBriefs(app: Hono, { advise, limits, buckets, callerOf, pricing, access }: { advise: Advise; limits: Limiter; buckets: Pick<Config["limits"], "briefIp" | "briefClient" | "briefAll">; callerOf: (c: Context) => string; pricing: Pricing; access: BriefAccess }) {
  app.post("/v1/briefs/check", async (c) => {
    const body: unknown = await c.req.json().catch(() => {
      throw new DeskError(400, "bad_request", "The body is not JSON.");
    });
    const parsed = draftRequest.safeParse(body, { error: (issue) => (issue.code === "invalid_type" && issue.input === undefined ? `Send ${String(issue.path?.at(-1) ?? "it")} as well.` : undefined) });
    if (!parsed.success) throw new DeskError(400, "bad_request", parsed.error.issues.map((i) => `${i.path.join(".") || "body"}: ${i.message}`).join("; "));
    const request = parsed.data;
    if (request.product === "run" && request.client && request.ownPayees.includes(request.client)) throw new DeskError(400, "bad_payees", "List payees other than the client. The client's own address always counts as one of its payees.");
    const signer = await reviewer(access, c.req.raw.headers, request.client?.toLowerCase());
    const drafts = draftsOf(request, pricing);
    // A hire in parts is read in pieces: the first decline answers; else a piece only the rules read, since the hire's
    // review is then not complete; else the answer on the first piece.
    const answer = async (access: DraftAccess) => {
      let first: Advice | null = null;
      let partial: Advice | null = null;
      for (const draft of drafts) {
        const advice = await advise(draft, access);
        if (advice.decision === "declined") return advice;
        first ??= advice;
        if (!advice.complete) partial ??= advice;
      }
      return partial ?? first!;
    };
    if ("code" in signer) return c.json(await answer(signer));
    const admit = (): Unreviewed | null => {
      const checks: [string, Bucket, string | null][] = [
        [`brief-ip:${callerOf(c)}`, buckets.briefIp, "This address"],
        [`brief-client:${signer.wallet}`, buckets.briefClient, "This wallet"],
        ["brief-all", buckets.briefAll, null],
      ];
      for (const [key, bucket, asker] of checks) {
        const take = limits.take(key, bucket);
        if (take.ok) continue;
        if (!asker) return { code: "checks_busy", reason: "The desk is reviewing many briefs right now, so only the fixed rules read this one. Ask again in a few minutes.", retryAfter: take.retryAfter };
        return { code: "check_limit", reason: `${asker} has asked for many reviews in a short time, so only the fixed rules read the brief. Ask again in ${wait(take.retryAfter)}.`, retryAfter: take.retryAfter };
      }
      return null;
    };
    return c.json(await answer({ wallet: signer.wallet, admit }));
  });
}
