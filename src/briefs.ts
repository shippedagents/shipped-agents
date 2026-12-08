import type { Context, Hono } from "hono";
import { z } from "zod";
import { usdgToUnits } from "@shippedcalls/sdk";
import type { Bucket, Config } from "./config.ts";
import { DeskError } from "./errors.ts";
import type { Limiter } from "./limits.ts";
import { address, quoteRequest } from "./quote.ts";
import type { Advice, Draft, Unreviewed } from "./screen.ts";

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
    .strictObject({ code: z.enum(["no_model", "scripted", "check_limit", "checks_busy", "not_invited", "review_unavailable", "review_unclear"]), reason: z.string(), retryAfter: z.number().int().nullable().describe("Seconds before a full review is worth asking for again, or null when asking again does not help.") })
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

/** While the desk is invite only: who is on its list, and where anyone else asks for access. */
export interface PrivateBeta {
  invited: (wallet: string) => boolean;
  requestAccessUrl: string;
}

const wait = (s: number) => (s < 120 ? `${s} seconds` : `${Math.ceil(s / 60)} minutes`);

/**
 * POST /v1/briefs/check: the desk's advice on a brief before any quote or signature. The fixed rules always answer.
 * The model reviews a brief they pass while the asking address, the wallet it names and the desk as a whole each have
 * reviews left in their own buckets, kept apart from the reviews a wallet's signatures spend; past any of them the
 * rules answer alone and say why.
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
    const who = request.client?.toLowerCase();
    const admit = (): Unreviewed | null => {
      // In a private beta the model's reviews are kept for invited wallets, so nobody else can use them up.
      if (privateBeta && !(who && privateBeta.invited(who))) return { code: "not_invited", reason: `Shipped Agents is in private beta, and the model reviews the briefs of invited wallets only, so only the fixed rules read this one. Request access at ${privateBeta.requestAccessUrl}.`, retryAfter: null };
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
