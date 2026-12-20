import { usdgToUnits } from "@shippedcalls/sdk";
import { formatUnits } from "viem";
import { z } from "zod";
import { DeskError } from "./errors.ts";

export const PRIORS_ID = /^(?:0|[1-9]\d{0,11})$/;

const recordSchema = z.object({
  loansRepaid: z.int().nonnegative(),
  activeLoans: z.int().nonnegative(),
  defaulted: z.boolean(),
  ownerDefaulted: z.boolean().default(false),
  frozen: z.boolean(),
});

const checkSchema = z.object({
  query: z.strictObject({ agent: z.int().nonnegative() }),
  attestations: z.object({ chain: z.literal("eip155:4663") }),
  block: z.int().positive(),
  timestamp: z.int().positive().max(8_640_000_000_000),
  verdict: z.enum(["no record", "no repayments yet", "repaid", "defaulted"]),
  agents: z.array(z.object({ agentId: z.int().nonnegative(), record: recordSchema })).max(1),
});

export interface PriorsCheck {
  agentId: string;
  chain: "eip155:4663";
  block: number;
  timestamp: number;
  verdict: z.infer<typeof checkSchema>["verdict"];
  record: z.infer<typeof recordSchema> | null;
  url: string;
}

function priorsId(agentId: string) {
  if (typeof agentId !== "string" || !PRIORS_ID.test(agentId)) {
    throw new DeskError(400, "bad_agent_id", "Give a decimal agent id of up to 12 digits, without leading zeros.");
  }
  return agentId;
}

export function priorsAgentUrl(agentId: string) {
  return `https://priors.trade/agent?id=${priorsId(agentId)}`;
}

/** Only the registry owner can open a line. Hiring the agent grants no such authority. */
export function priorsOwnerInviteUrl(agentId: string) {
  const id = priorsId(agentId);
  return `https://priors.trade/invite?id=${id}&bond=${id}#bond`;
}

async function readPriors(url: string, fetcher: typeof fetch, body?: string): Promise<unknown> {
  const response = await fetcher(url, {
    method: body ? "POST" : "GET",
    headers: body ? { accept: "application/json, text/event-stream", "content-type": "application/json" } : { accept: "application/json" },
    body, signal: AbortSignal.timeout(5_000), redirect: "error", credentials: "omit", cache: "no-store",
  });
  const limit = 32_768;
  if (response.status !== 200 || response.redirected || (response.url && response.url !== url) ||
      !/^application\/json(?:;|$)/i.test(response.headers.get("content-type") ?? "") ||
      Number(response.headers.get("content-length")) > limit || !response.body) {
    await response.body?.cancel();
    throw new Error("Invalid Priors response");
  }
  const bytes = new Uint8Array(limit);
  let size = 0;
  for await (const chunk of response.body) {
    if (size + chunk.length > limit) throw new Error("Priors response too large");
    bytes.set(chunk, size);
    size += chunk.length;
  }
  return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, size)));
}

export async function checkPriors(agentId: string, fetcher: typeof fetch = fetch): Promise<PriorsCheck> {
  const url = `https://priors.trade/api/check?agent=${priorsId(agentId)}`;
  try {
    const { query, attestations, block, timestamp, verdict, agents } = checkSchema.parse(await readPriors(url, fetcher));
    const [agent] = agents;
    if (String(query.agent) !== agentId || (agent && agent.agentId !== query.agent)) throw new Error("Unexpected Priors agent");
    const record = agent?.record ?? null;
    const expected = !record ? "no record" : record.defaulted ? "defaulted" : record.loansRepaid ? "repaid" : "no repayments yet";
    if (verdict !== expected) throw new Error("Inconsistent Priors verdict");
    return { agentId, chain: attestations.chain, block, timestamp, verdict, record, url: priorsAgentUrl(agentId) };
  } catch {
    throw new DeskError(502, "priors_unavailable", "The Priors record could not be checked. Try again later.");
  }
}

const agentId = z.string().regex(PRIORS_ID);
const usd = z.string().regex(/^(?:0|[1-9]\d{0,6})(?:\.\d{1,6})?$/);
const amount = usd.refine((value) => Number(value) > 0 && Number(value) <= 1_000_000);
const days = z.literal([7, 14, 30]);

export const priorsRequest = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("borrow"), agentId, amount, days }),
  z.strictObject({ action: z.literal("repay"), agentId }),
]);
export type PriorsRequest = z.infer<typeof priorsRequest>;

const rpcReply = z.object({
  jsonrpc: z.literal("2.0"),
  id: z.literal(1),
  error: z.never().optional(),
  result: z.object({ isError: z.boolean().optional(), structuredContent: z.unknown().optional() }),
});
const loan = z.object({
  loanId: z.int().nonnegative(),
  due: usd,
  dueAt: z.iso.datetime(),
  pastDue: z.boolean(),
  repayPlan: z.unknown().optional(),
});
const projection = z.object({
  state: z.enum(["ready", "short"]),
  due: usd,
  opensAt: z.iso.datetime(),
  readAt: z.iso.datetime(),
  windowOpen: z.boolean(),
  fromWallet: usd,
  fromWalletSavings: usd,
  fromOwner: usd,
  fromOwnerSavings: usd,
});
const review = z.object({
  agentId: z.int().nonnegative(),
  asOf: z.iso.datetime(),
  approvalUrl: z.string(),
  builderUrl: z.string(),
});
const offer = z.discriminatedUnion("kind", [
  review.extend({ kind: z.literal("borrow_request"), amountUsd: amount, days, feeEstimate: usd }),
  review.extend({ kind: z.literal("repay_request"), due: usd, loans: z.array(loan).min(1) }),
]);

export const priorsAutoRepay = Object.freeze({
  ownerReviewUrl: "https://go.priors.trade/account#ac-auto",
  template: "Never miss a repayment",
  guidance: "Review the agent, plan limits and funding in Priors Go Automations. Ready describes what the plan could cover at readAt. Always confirm repayment on Priors. Shipped schedules nothing.",
});

// Priors omits the plan both when it is off and when its separate on-chain read fails.
function planStatus(raw: unknown, due: bigint, opensAt: number, dueAt: number) {
  const unverified = { state: "unverified" } as const;
  const parsed = projection.safeParse(raw);
  if (!parsed.success) return unverified;
  const { due: reported, ...plan } = parsed.data;
  if (usdgToUnits(reported) !== due || Date.parse(plan.opensAt) !== opensAt) return unverified;
  const readAt = Date.parse(plan.readAt);
  if (readAt < dueAt && plan.windowOpen !== (readAt >= opensAt)) return unverified;
  const covered = usdgToUnits(plan.fromWallet) + usdgToUnits(plan.fromWalletSavings)
    + usdgToUnits(plan.fromOwner) + usdgToUnits(plan.fromOwnerSavings);
  if (covered > due || (plan.state === "ready") !== (covered === due)) return unverified;
  return { ...plan, shortfall: formatUnits(due - covered, 6) };
}

function repayment({ repayPlan, ...item }: z.infer<typeof loan>, asOf: number) {
  const due = usdgToUnits(item.due);
  const dueAt = Date.parse(item.dueAt);
  if (due === 0n || item.pastDue !== (dueAt < asOf)) throw new Error("Inconsistent Priors loan");
  const opensAt = dueAt - 6 * 60 * 60 * 1000;
  const timing = item.pastDue ? "past_due" : dueAt === asOf ? "due_now" : asOf >= opensAt ? "due_within_6h" : "upcoming";
  const reminderAt = new Date(opensAt).toISOString().replace(".000Z", "Z");
  return { ...item, timing, reminderAt, repayPlan: planStatus(repayPlan, due, opensAt, dueAt) } as const;
}

/** Priors' hosted tools only prepare a review. The owner checks the live terms and signs on Priors. */
export async function preparePriors(request: PriorsRequest, fetcher: typeof fetch = fetch) {
  const input = priorsRequest.safeParse(request);
  if (!input.success) throw new DeskError(400, "bad_priors_request", "Give an agent ID and an action. Borrowing needs a positive USDG amount and a term of 7, 14 or 30 days.");
  const ask = input.data;
  const args = { agent_id: Number(ask.agentId), ...(ask.action === "borrow" ? { amount_usd: Number(ask.amount), days: ask.days } : {}) };
  const params = { name: `request_${ask.action}`, arguments: args };
  const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params });

  const declined = new DeskError(409, "priors_not_ready", "Priors did not offer this action. Check the agent's line and open loans on Priors.");
  try {
    const { result } = rpcReply.parse(await readPriors("https://mcp.priors.trade/mcp", fetcher, body));
    if (result.isError) throw declined;
    const data = offer.parse(result.structuredContent);
    if (data.agentId !== args.agent_id) throw new Error("Wrong agent");
    const query = `ai=${ask.action}&ai_agent=${ask.agentId}` + (data.kind === "borrow_request" ? `&ai_usd=${data.amountUsd}&ai_days=${data.days}` : "");
    const approvalUrl = `https://go.priors.trade/account?${query}#ac-agents`;
    const builderUrl = `https://priors.trade/agent?${query}#wallet`;
    if (data.approvalUrl !== approvalUrl || data.builderUrl !== builderUrl) throw new Error("Unexpected review link");
    const links = { approvalUrl, builderUrl, asOf: data.asOf, ownerApprovalRequired: true as const };
    if (data.kind === "borrow_request") {
      if (ask.action !== "borrow" || ask.days !== data.days || usdgToUnits(ask.amount) !== usdgToUnits(data.amountUsd)) throw new Error("Different borrow terms");
      return { ...ask, ...links, feeEstimate: data.feeEstimate };
    }
    const total = data.loans.reduce((sum, item) => sum + usdgToUnits(item.due), 0n);
    const ids = new Set(data.loans.map(item => item.loanId));
    if (ask.action !== "repay" || total !== usdgToUnits(data.due) || ids.size !== data.loans.length) throw new Error("Unexpected repayment");
    const asOf = Date.parse(data.asOf);
    const loans = data.loans.map(item => repayment(item, asOf)).sort((a, b) => Date.parse(a.dueAt) - Date.parse(b.dueAt));
    return { ...ask, ...links, due: data.due, loans, autoRepay: priorsAutoRepay };
  } catch (error) {
    if (error === declined) throw error;
    throw new DeskError(502, "priors_unavailable", "The desk could not verify the Priors review links. Try again later.");
  }
}
