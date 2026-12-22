import type { Hex } from "viem";
import { DEEDS } from "./chain.ts";
import type { Config } from "./config.ts";
import { DeskError } from "./errors.ts";
import { publicTermsOf, type PrivateTerms, type PublicTerms, type Quote } from "./quote.ts";
import { MAX_REVISIONS, OPEN_STATES, ownAddress, revisable, revisableUntil, type RevisionRow } from "./revisions.ts";
import { sealedWhy } from "./release.ts";
import { paymentView, type PaymentRow } from "./settlement.ts";
import type { AcceptedView, QuoteView, TaskView, fundSchema } from "./shapes.ts";
import type { Refund } from "./refund.ts";
import type { RefundRow } from "./refunds.ts";
import type { Store, TaskRow } from "./store.ts";
import type { Progress } from "./subagents/table.ts";
import type { z } from "zod";

export * from "./shapes.ts";

/** A value as JSON carries it, with integers as decimal strings. */
export const plain = (value: unknown) => JSON.parse(JSON.stringify(value, (_k, v) => (typeof v === "bigint" ? v.toString() : v)));

/** A quote as the API answers it. `private` is the part of v2 terms only its readers get, or null. */
export function quoteView(q: Pick<Quote, "terms" | "termsHash" | "termsURI" | "typedData" | "notices"> & { private: PrivateTerms | null }, config: Config): QuoteView {
  const at = `${config.publicUrl}/v1/quotes/${q.terms.quoteId}`;
  return {
    quoteId: q.terms.quoteId,
    terms: q.terms as QuoteView["terms"],
    private: q.private,
    termsHash: q.termsHash,
    termsURI: q.termsURI,
    typedData: plain(q.typedData),
    next: q.terms.payment === "x402" ? { pay: `${at}/pay`, body: "{ signature }", payment: "x402" } : { accept: `${at}/accept`, body: "{ signature }" },
    ...(q.notices?.length ? { notices: q.notices } : {}),
  };
}

export interface Sources {
  config: Config;
  store: Pick<Store, "quotes" | "tasks">;
  payments?: (taskId: string) => PaymentRow[];
  /** What the desk says about the chain it records hires on, for a hire still being recorded; null when nothing is wrong. */
  chainNotice?: () => string | null;
  /** A job's revision notes, the desk's margin before a deadline, and where its first evidence went, for the task's revisions. */
  /** How far the parts of a hire worked by subagents are; null for any other task. */
  parts?: (taskId: string) => Progress | null;
  /** The refund order of one delivery of a task, for parts it did not bring. */
  refund?: (taskId: string, delivery: number) => RefundRow | null;
  revisions?: { list: (taskId: string) => RevisionRow[]; margin: number; first: (taskId: string) => { uri: string | null } | null };
}

/** How many parts a hire's private part lists: 0 for a hire of one part. */
const partsIn = (part: string | null) => (part ? ((JSON.parse(part) as { parts?: unknown[] }).parts?.length ?? 0) : 0);

/** What a task shows of its revisions: for a job delivered in two steps without a workroom, null otherwise. */
function revisionsOf(task: TaskRow, terms: PublicTerms, at: string, revisions: NonNullable<Sources["revisions"]>, parts: number) {
  if (task.product !== "job" || !revisable(terms) || terms.deadline === null) return null;
  const posted = revisions.first(task.id);
  if (posted && !ownAddress(task.id, posted.uri)) return null;
  const list = revisions.list(task.id);
  return { url: `${at}/revisions`, asked: list.length, left: Math.max(0, MAX_REVISIONS - list.length), until: revisableUntil(terms.deadline, revisions.margin), working: list.some((r) => OPEN_STATES.includes(r.state)), ...(parts > 1 ? { parts } : {}) };
}

/** What a client funds a job against. On terms whose bond follows the funding, the client funds the price alone. */
function fundOf(task: TaskRow, terms: PublicTerms): z.infer<typeof fundSchema> | null {
  if (task.product !== "job" || !terms.review || !task.job_id) return null;
  const review = terms.review;
  const agreement = { amount: terms.price.amount, reviewers: [review.reviewer], worker: terms.agentWallet, notAfter: terms.deadline!, maxReviewerFee: review.reviewerFee, minWorkerBond: review.workerBond };
  if (!review.bondAfterFunding) return { jobId: task.job_id, agreement, how: "Check and fund the job with the Shipped SDK: jobs.check(jobId, agreement), then jobs.fund(jobId, agreement)." };
  return {
    jobId: task.job_id,
    agreement: { ...agreement, bondAfterFunding: true, silenceReturnsBond: Boolean(review.silenceSplitBps), ...(review.fundBy ? { fundBy: review.fundBy } : {}) },
    how: `Check the job on Shipped's job registry ${DEEDS} against the agreement, then fund its price alone: approve ${terms.price.amount} USDG units to the registry and call fund(jobId, ${terms.price.amount}). ${review.workerBond === "0" ? "This job names no bond, and the agent starts once your payment lands" : "The agent posts its bond once your payment lands"}${review.fundBy ? `, if it lands by ${new Date(review.fundBy * 1000).toISOString()}; later, the agent gives the job up and your payment is credited back` : ""}. The client library's hireJob and the CLI's hire job do both.`,
  };
}

export function taskView(task: TaskRow, { config, store, payments, chainNotice, revisions, parts, refund }: Sources): TaskView {
  const base = task.parent ? (store.tasks.get(task.parent) ?? task) : task;
  const row = store.quotes.get(base.quote_id)!;
  const terms = publicTermsOf(row);
  const payment = payments?.(task.id).at(-1);
  const at = `${config.publicUrl}/v1/tasks/${task.id}`;
  const progress = task.product === "job" ? parts?.(task.id) : null;
  return {
    id: task.id,
    product: task.product,
    state: task.state,
    agentId: task.agent_id,
    client: task.client,
    engagementId: task.engagement_id,
    jobId: task.job_id,
    error: task.error,
    notice: (task.state === "opening" ? chainNotice?.() : null) ?? task.notice ?? null,
    visibility: terms.visibility ?? "public",
    status: at,
    report: task.report ? `${at}/report` : null,
    envelope: task.report ? `${at}/envelope` : null,
    delivery: task.delivery ? `${at}/delivery` : null,
    sealed: sealedWhy(task, terms, config.publicUrl),
    payment: payment ? paymentView(payment) : null,
    fund: task.state === "awaiting_funds" ? fundOf(task, terms) : null,
    ...(progress ? { parts: progress } : {}),
    ...(terms.refund && task.report ? refundView(task, refund?.(task.id, 1 + (revisions?.list(task.id).findLast((r) => r.state === "delivered")?.n ?? 0)) ?? null) : {}),
    fundedAt: task.product === "job" ? (task.funded_at ?? null) : null,
    ...(task.product === "job" && terms.review ? { review: { workerBond: terms.review.workerBond, reviewerFee: terms.review.reviewerFee } } : {}),
    outcome: task.product === "job" ? (task.outcome ?? null) : null,
    ...(revisions ? { revisions: revisionsOf(task, terms, at, revisions, partsIn(row.private)) } : {}),
    updatedAt: task.updated_at,
  };
}

/** What a delivery with parts missing brings back, and how far that is. */
function refundView(task: TaskRow, row: RefundRow | null): Pick<TaskView, "refund"> {
  if (!row) return {};
  const { amount, parts, order } = JSON.parse(row.refund) as Refund;
  const state = row.state === "paid" || row.state === "taken" ? "paid" : row.state === "void" || task.state === "refunded" || task.state === "failed" ? "cancelled" : task.released_at !== null ? "owed" : "offered";
  return { refund: { amount, parts, state, tx: row.tx, from: order.validAfter } };
}

/** An accepted job as POST /v1/quotes/{id}/accept answers it. `fund` is null while the job is still being opened. */
export function acceptedView(task: TaskRow, sources: Sources): AcceptedView {
  const terms = publicTermsOf(sources.store.quotes.get(task.quote_id)!);
  return { task: taskView(task, sources), fund: fundOf(task, terms) };
}

/** What MCP and A2A ask of the desk, whether it runs in this process or behind its HTTP API. */
export interface Hiring {
  quote: (request: unknown) => Promise<QuoteView>;
  acceptJob: (quoteId: string, signature: Hex) => Promise<AcceptedView>;
  task: (taskId: string) => Promise<TaskView>;
}

/**
 * The desk's own hiring, for MCP and A2A in the same process. Quotes are left out: those go through POST /v1/quotes
 * as the caller, so the quote limits count them like any other.
 */
export function deskHiring({ config, store, desk, payments }: Sources & { desk: { acceptJob: (quoteId: string, signature: Hex) => Promise<TaskRow> } }): Omit<Hiring, "quote"> {
  const sources = { config, store, payments };
  return {
    acceptJob: async (quoteId, signature) => acceptedView(await desk.acceptJob(quoteId, signature), sources),
    async task(taskId) {
      const task = store.tasks.get(taskId);
      if (!task) throw new DeskError(404, "not_found", "No task has that id.");
      return taskView(task, sources);
    },
  };
}

export function remoteHiring(baseUrl: string, fetcher: typeof fetch = fetch): Hiring {
  const base = baseUrl.replace(/\/$/, "");
  const call = async <T>(path: string, body?: unknown): Promise<T> => {
    const response = await fetcher(`${base}${path}`, body === undefined ? {} : { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    const data = (await response.json().catch(() => null)) as (T & { error?: string; detail?: string }) | null;
    const wait = response.headers.get("retry-after");
    if (!response.ok || data === null) throw new DeskError(response.status, data?.error ?? "unreachable", data?.detail ?? `The desk at ${base} answered ${response.status}.`, wait && /^\d+$/.test(wait) ? Number(wait) : null);
    return data;
  };
  return {
    quote: (request) => call("/v1/quotes", request),
    acceptJob: (quoteId, signature) => call(`/v1/quotes/${encodeURIComponent(quoteId)}/accept`, { signature }),
    task: (taskId) => call(`/v1/tasks/${encodeURIComponent(taskId)}`),
  };
}
