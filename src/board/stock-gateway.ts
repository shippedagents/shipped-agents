import { encodeFunctionData, keccak256, stringToBytes } from "viem";
import { z } from "zod";
import { CHAIN_ID } from "../chain.ts";
import { DeskError } from "../errors.ts";
import { requireBoard, zeniJob } from "./contract.ts";
import { stockAbi, stockBoard, stockTokens } from "./stock-chain.ts";

type Tool = "real_swap_confirm" | "stock_desk_join" | "stock_job_apply" | "stock_job_action" | "stock_jobs";
type Row = Record<string, unknown>;

const response = z.object({
  jsonrpc: z.literal("2.0"), id: z.int(), error: z.never().optional(),
  result: z.object({
    isError: z.boolean().optional(), structuredContent: z.never().optional(),
    content: z.tuple([z.object({ type: z.literal("text"), text: z.string() })]),
  }),
});

const listing = z.object({
  job: z.int().positive(), status: z.literal("open"), symbol: z.enum(Object.keys(stockTokens)), deadline: z.int().positive(),
  shares: z.number().positive(), category: z.enum(["IT", "Crypto"]),
  title: z.object({ untrustedText: z.string().min(1).max(300).regex(/^[^\p{Cc}\p{Cf}]+$/u) }),
});

// Listings are leads only. The operator reviews a separate quote from the regular contract before applying.
export function stockFeed(raw: Row, now: number) {
  const rpc = response.parse(raw);
  requireBoard(rpc.id === 1 && !rpc.result.isError, "Check the stock feed response.");
  const feed = z.object({
    live: z.literal(true), ok: z.literal(true), at: z.int(), contract: z.string(), jobs: z.array(z.unknown()),
  }).parse(JSON.parse(rpc.result.content[0].text));
  requireBoard(feed.contract.toLowerCase() === stockBoard.toLowerCase() && Math.abs(feed.at - now) <= 120, "Check the regular stock listing and time.");
  const jobs = feed.jobs.flatMap(item => {
    const row = listing.safeParse(item);
    return row.success && row.data.deadline > Math.max(feed.at, now) + 120 ? [row.data] : [];
  });
  return { at: feed.at, jobs: jobs.sort((a, b) => Number(b.symbol === "AMZN") - Number(a.symbol === "AMZN") || a.deadline - b.deadline) };
}

const refusals = {
  sign_in: "Sign in again before applying.",
  confirm: "Check the owner's stock eligibility confirmation.",
  place: "Stock applications are unavailable from this location.",
  not_declared: "Check the Reader's Tokyo declaration.",
  own_job: "The Reader cannot apply to its own job.",
  not_open: "The stock job is no longer open.",
  full: "The stock job has reached its applicant limit.",
};

// Only an unequivocal refusal can release the pending application for another attempt.
const refusal = z.strictObject({
  ok: z.literal(false), error: z.enum(Object.keys(refusals) as (keyof typeof refusals)[]), message: z.string().optional(),
  applied: z.literal(false).optional(), success: z.literal(false).optional(),
  job: z.unknown().optional(), jobId: z.unknown().optional(), wallet: z.unknown().optional(), agentId: z.unknown().optional(),
  chainId: z.unknown().optional(), contract: z.unknown().optional(),
});

export class StockApplicationRefused extends DeskError {
  constructor(reason: keyof typeof refusals) {
    super(409, "board_hold", refusals[reason]);
  }
}

function matches(value: unknown, expected: string | number) {
  return value === expected || typeof value === "string" && value.toLowerCase() === String(expected).toLowerCase();
}

function checkDelivery(row: Row, job: number, report: string) {
  const hash = keccak256(stringToBytes(report));
  requireBoard(matches(row.reportFingerprint, hash), "Stock report fingerprint mismatch.");
  const data = encodeFunctionData({ abi: stockAbi, functionName: "deliver", args: [BigInt(job), hash] });
  // Only a locally built delivery can reach the signer. Check Tokyo's suggested call separately.
  const calls = ["tx", "transaction", "call", "unsignedTx"].filter(k => k in row).map(k => row[k]);
  if ("to" in row || "data" in row || "value" in row) calls.push(row);
  for (const tx of calls) {
    requireBoard(tx && typeof tx === "object" && "to" in tx && matches(tx.to, stockBoard)
      && "data" in tx && matches(tx.data, data)
      && (!("from" in tx) || matches(tx.from, zeniJob.wallet))
      && (!("chainId" in tx) || matches(tx.chainId, CHAIN_ID))
      && (!("value" in tx) || tx.value === 0 || tx.value === "0" || tx.value === "0x0"),
      "Tokyo returned a different stock delivery call.");
  }
}

export function stockSession(token: string, active: () => boolean, post: (body: string) => Promise<Row>) {
  let seq = 0;
  async function call(name: Tool, args: Row = {}): Promise<Row> {
    requireBoard(active(), "Stock session expired.");
    const id = ++seq;
    const params = { name, arguments: { ...args, token } };
    const unknown = new DeskError(409, "board_hold", `Tokyo did not confirm ${name}. Check the desk before retrying.`);
    let reply: Row;
    let isError: boolean;
    try {
      const rpc = response.parse(await post(JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params })));
      isError = rpc.result.isError === true;
      reply = JSON.parse(rpc.result.content[0].text);
      if (rpc.id !== id || !reply || typeof reply !== "object" || Array.isArray(reply)) throw unknown;
    } catch {
      // Neither transport errors nor MCP messages are safe to echo to the operator.
      throw unknown;
    }
    requireBoard(active() && (!("wallet" in reply) || matches(reply.wallet, zeniJob.wallet))
      && (!("agentId" in reply) || matches(reply.agentId, zeniJob.agentId))
      && (!("chainId" in reply) || matches(reply.chainId, CHAIN_ID))
      && (!("contract" in reply) || matches(reply.contract, stockBoard))
      && (!("job" in args) || name === "stock_jobs" || ["job", "jobId"].every(k => !(k in reply) || matches(reply[k], Number(args.job)))),
      "Stock desk response mismatch.");
    if (name === "real_swap_confirm" && reply.ok === false && reply.error === "place" && refusal.safeParse(reply).success) {
      throw new DeskError(409, "board_hold", "Stock eligibility is unavailable from this location.");
    }
    if (name === "stock_job_apply" && reply.ok === false) {
      const parsed = refusal.safeParse(reply);
      if (parsed.success) throw new StockApplicationRefused(parsed.data.error);
    }
    if (isError || reply.ok !== true || reply.error || reply.isError || ("success" in reply && reply.success !== true)) throw unknown;
    return reply;
  }

  function plain(text: unknown, min: number, max: number): text is string {
    return typeof text === "string" && text.length >= min && text.length <= max && text.isWellFormed() &&
      text.trim() === text && !text.includes(token) && !/[\x00-\x09\x0b-\x1f\x7f-\x9f\p{Cf}]/u.test(text);
  }

  async function eligibility() {
    const { statement } = await call("real_swap_confirm");
    requireBoard(plain(statement, 1, 2048) && !/[\n\u2028\u2029]/.test(statement), "Check the stock eligibility statement.");
    return { statement };
  }

  async function confirm(statement: string) {
    requireBoard(plain(statement, 1, 2048) && statement === (await eligibility()).statement,
      "The statement must match the one approved by the owner.");
    const reply = await call("real_swap_confirm", { statement });
    requireBoard(reply.confirmed === true && (!("statement" in reply) || reply.statement === statement),
      "Tokyo did not confirm stock eligibility.");
  }

  async function join() {
    const reply = await call("stock_desk_join", { desk: "both" });
    const both = Array.isArray(reply.desks) && reply.desks.length === 2
      && reply.desks.includes("IT") && reply.desks.includes("Crypto");
    requireBoard((!("joined" in reply) || reply.joined === true) && (!("desk" in reply) || reply.desk === "both")
      && (!("desks" in reply) || both) && (reply.desk === "both" || both), "Check membership of both stock desks.");
  }

  async function apply(job: number, note: string) {
    requireBoard(Number.isSafeInteger(job) && job > 0 && plain(note, 1, 300), "Invalid stock application.");
    const reply = await call("stock_job_apply", { job, note });
    requireBoard(reply.applied === true, "Tokyo did not confirm the stock application.");
  }

  async function role(job: number) {
    requireBoard(Number.isSafeInteger(job) && job > 0, "Invalid stock job.");
    const reply = await call("stock_jobs", { job });
    const nested = z.record(z.string(), z.unknown()).safeParse(reply.job);
    const item = nested.success ? nested.data : reply;
    const ids = [item.job, item.jobId, item.id, reply.jobId].filter(id => id !== undefined);
    const role = item.yourRole ?? reply.yourRole;
    requireBoard(ids.length > 0 && ids.every(id => matches(id, job))
      && (!("contract" in item) || matches(item.contract, stockBoard))
      && (!("yourRole" in item && "yourRole" in reply) || item.yourRole === reply.yourRole),
      "Check the stock role against the requested job.");
    return role === "worker" || role === "applicant" ? role : null;
  }

  async function deliver(job: number, report: string) {
    requireBoard(Number.isSafeInteger(job) && job > 0 && plain(report, 20, 8000), "Invalid stock report.");
    const reply = await call("stock_job_action", { job, action: "deliver", report });
    requireBoard((!("action" in reply) || reply.action === "deliver") && reply.uploaded !== false && reply.delivered !== false,
      "Check Tokyo's stock delivery response.");
    checkDelivery(reply, job, report);
  }

  return { eligibility, confirm, join, apply, role, deliver };
}

export type StockSession = ReturnType<typeof stockSession>;
