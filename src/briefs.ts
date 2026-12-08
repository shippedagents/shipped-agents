import type { Context, Hono } from "hono";
import type { Address, Hex } from "viem";
import { z } from "zod";
import { usdgToUnits } from "@shippedcalls/sdk";
import { proofOf, READ_WINDOW, type Proof } from "./access.ts";
import type { Bucket, Config } from "./config.ts";
import { DeskError } from "./errors.ts";
import type { Limiter } from "./limits.ts";
import { address, quoteRequest } from "./quote.ts";
import type { Advice, Draft, Unreviewed } from "./screen.ts";
import { BRIEF_WINDOW, briefsMessage } from "./signing.ts";

export type Advise = (draft: Draft, admit: () => Unreviewed | null) => Promise<Advice>;

const [job, run, seat] = quoteRequest.options;
const client = address.optional().describe("The wallet that will sign, when it is known. Its own limit applies on top of the address's.");

/** A brief as the client has written it before asking for a quote: the same fields, and the same limits, as a quote. */
export const draftRequest = z.discriminatedUnion(
  "product",
  [
    z.strictObject({ product: z.literal("job"), title: job.shape.title, brief: job.shape.brief, amount: job.shape.amount.optional().describe("The job's price, when it is set. Money the brief names at this price or at the job's bond is what the client pays or the agent locks, never a purchase."), client }),
    z.strictObject({ product: z.literal("run"), docsUrl: run.shape.docsUrl, brief: run.shape.brief, ownPayees: run.shape.ownPayees, client }),
    z.strictObject({ product: z.literal("seat"), brief: seat.shape.brief, client }),
  ],
  { error: (issue) => (issue.code === "invalid_union" ? 'Set product to "job", "run" or "seat".' : undefined) },
);

export type DraftRequest = z.infer<typeof draftRequest>;
export type DraftInput = z.input<typeof draftRequest>;

export const adviceSchema = z.strictObject({
  decision: z.enum(["accepted", "declined"]),
  code: z.string().describe("`taken` when the model accepted it, `rules_passed` when only the fixed rules read it, or the rule or review category that declined it, as listed in the hiring guide."),
  reason: z.string().describe("One sentence the client reads."),
  change: z.string().nullable().describe("For a decline, what to change. Null when nothing would make the desk take the work."),
  deliverable: z.string().nullable().describe("When the model accepted it: the checkable result the agent would hand over, in one sentence."),
  by: z.enum(["rules", "model"]),
  complete: z.boolean().describe("True when the brief went through every check a draft can take: the fixed rules and, on a desk with a model, its review. The deadline, the price and the skills are reviewed with the terms at signing, and that review decides."),
  unreviewed: z
    .strictObject({ code: z.enum(["no_model", "scripted", "check_limit", "checks_busy", "not_invited", "unsigned", "review_unavailable", "review_unclear"]), reason: z.string(), retryAfter: z.number().int().nullable().describe("Seconds before a full review is worth asking for again, or null when asking again does not help.") })
    .nullable()
    .describe("Why the model did not read a brief the fixed rules passed. Null when it did, or when the rules declined it."),
});

/** What the desk prices a hire at, as `/v1/config` publishes it. */
export type Pricing = Pick<Config, "prices" | "workerBondBps">;

/**
 * The title each product's terms carry, so the review reads a draft as it would read the quote, and the hire's own
 * amounts: a job's price and bond when the draft names its price, the desk's price for a run or a seat.
 */
export function draftOf(request: DraftRequest, { prices, workerBondBps }: Pricing): Draft {
  if (request.product === "job") {
    const price = request.amount === undefined ? null : usdgToUnits(request.amount, "amount");
    return { product: "job", title: request.title, brief: request.brief, docsUrl: null, own: price === null ? [] : [price, (price * BigInt(workerBondBps)) / 10_000n] };
  }
  if (request.product === "run") return { product: "run", title: `Commissioned run of ${new URL(request.docsUrl).host}`, brief: request.brief, docsUrl: request.docsUrl, own: [prices.run] };
  return { product: "seat", title: "Monthly seat", brief: request.brief, docsUrl: null, own: [prices.seat] };
}

/** While the desk is invite only: who is on its list, where anyone else asks for access, and how a signature is checked. */
export interface PrivateBeta {
  invited: (wallet: string) => boolean;
  requestAccessUrl: string;
  desk: string;
  signedBy: (address: Address, message: string, signature: Hex) => Promise<boolean>;
  now?: () => number;
}

/**
 * The wallet a private beta lets the model review for: the one the check names, or failing that the signer, when it is
 * invited and its signature over `briefsMessage` in X-Wallet headers is under an hour old. Anything less gets the rules
 * alone with the reason, never an error, so drafting never waits on a signature.
 */
async function invitedSigner(beta: PrivateBeta, headers: Headers, client: string | undefined): Promise<{ wallet: string } | Unreviewed> {
  let proof: Proof | null = null;
  try {
    proof = proofOf(headers);
  } catch (error) {
    // A malformed proof counts as none: the rules answer, as for a check that carries no proof.
    if (!(error instanceof DeskError)) throw error;
  }
  const wallet = client ?? proof?.address.toLowerCase();
  if (!wallet || !beta.invited(wallet)) return { code: "not_invited", reason: `Shipped Agents is in private beta, so only the desk's fixed rules read briefs from wallets not on its invite list. Request access at ${beta.requestAccessUrl}.`, retryAfter: null };
  const unsigned = { code: "unsigned", reason: `A full review needs this invited wallet's signature, so only the fixed rules read the brief. Sign the four lines "Shipped Agents", "Review briefs for one hour", "Desk ${beta.desk}" and "At <unix seconds>" with it (personal_sign), and send X-Wallet, X-Wallet-At and X-Wallet-Signature with each check for the hour.`, retryAfter: null };
  if (!proof || proof.address.toLowerCase() !== wallet) return unsigned;
  const age = (beta.now ?? (() => Math.floor(Date.now() / 1000)))() - proof.at;
  if (age > BRIEF_WINDOW || age < -READ_WINDOW) return unsigned;
  try {
    return (await beta.signedBy(proof.address, briefsMessage(beta.desk, proof.at), proof.signature)) ? { wallet } : unsigned;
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
 * rules answer alone and say why. In a private beta the wallet must also be invited and prove it signed, so nobody
 * else can use the model's reviews up; with the beta off, the X-Wallet headers are not read.
 */
export function mountBriefs(app: Hono, { advise, limits, buckets, callerOf, pricing, privateBeta = null }: { advise: Advise; limits: Limiter; buckets: Pick<Config["limits"], "briefIp" | "briefClient" | "briefAll">; callerOf: (c: Context) => string; pricing: Pricing; privateBeta?: PrivateBeta | null }) {
  app.post("/v1/briefs/check", async (c) => {
    const body: unknown = await c.req.json().catch(() => {
      throw new DeskError(400, "bad_request", "The body is not JSON.");
    });
    const parsed = draftRequest.safeParse(body, { error: (issue) => (issue.code === "invalid_type" && issue.input === undefined ? `Send ${String(issue.path?.at(-1) ?? "it")} as well.` : undefined) });
    if (!parsed.success) throw new DeskError(400, "bad_request", parsed.error.issues.map((i) => `${i.path.join(".") || "body"}: ${i.message}`).join("; "));
    const request = parsed.data;
    if (request.product === "run" && request.client && request.ownPayees.includes(request.client)) throw new DeskError(400, "bad_payees", "List payees other than the client. The client's own address always counts as one of its payees.");
    const beta = privateBeta ? await invitedSigner(privateBeta, c.req.raw.headers, request.client?.toLowerCase()) : null;
    const who = beta && "wallet" in beta ? beta.wallet : request.client?.toLowerCase();
    const admit = (): Unreviewed | null => {
      if (beta && "code" in beta) return beta;
      const checks: [string, Bucket, string | null][] = [[`brief-ip:${callerOf(c)}`, buckets.briefIp, "This address"], ...(who ? [[`brief-client:${who}`, buckets.briefClient, "This wallet"] as [string, Bucket, string]] : []), ["brief-all", buckets.briefAll, null]];
      for (const [key, bucket, asker] of checks) {
        const take = limits.take(key, bucket);
        if (take.ok) continue;
        if (!asker) return { code: "checks_busy", reason: "The desk is reviewing many briefs right now, so only the fixed rules read this one. Ask again in a few minutes.", retryAfter: take.retryAfter };
        return { code: "check_limit", reason: `${asker} has asked for many reviews in a short time, so only the fixed rules read the brief. Ask again in ${wait(take.retryAfter)}.`, retryAfter: take.retryAfter };
      }
      return null;
    };
    return c.json(await advise(draftOf(request, pricing), admit));
  });
}
