import { isDeepStrictEqual } from "node:util";
import type { Context, Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import type { Address, Hex } from "viem";
import { z } from "zod";
import { createMcpHandler, McpServer, type CallToolResult } from "@modelcontextprotocol/server";
import pkg from "../package.json" with { type: "json" };
import { BUNDLE_MAX } from "./bundles.ts";
import { ROBINHOOD } from "./chains.ts";
import { createClient, describeState, DeskRefusal, keyless, ShippedError, type Hire, type ShippedAgents } from "./client.ts";
import { formatUsdg } from "./client/checks.ts";
import type { Config } from "./config.ts";
import { DeskError } from "./errors.ts";
import { isGrok } from "./grok/command.ts";
import { remoteHiring, type Hiring } from "./hiring.ts";
import { reasonOf } from "./indexer.ts";
import { checkPriors, preparePriors, PRIORS_ID, priorsAutoRepay, priorsOwnerInviteUrl, priorsRequest, type PriorsRequest } from "./priors.ts";
import { planHire } from "./plan-hire.ts";
import { quoteRequest } from "./quote-request.ts";
import { schedulePlan } from "./schedule-request.ts";
import { SEAT_DAYS } from "./quote.ts";
import { checkSkill, fromBundle, MAX_FILES, MAX_TOTAL } from "./skills/check.ts";
import { verifyAgent } from "./verify.ts";
import { mandateLines, mandateRequest, type Mandate, type MandateRequest } from "./trading/mandate.ts";

export const MCP_PATH = "/mcp";
/**
 * The protocol revision this server speaks first. It also serves 2025-era clients (2025-11-25 and earlier), which
 * open with `initialize`, through the SDK's stateless fallback.
 */
export const MCP_VERSION = "2026-07-28";

export type Verify = (agentId: string, options: { allowUnattested: boolean }) => Promise<unknown>;

/** A wallet the server signs and pays with. Only the stdio server, on a hirer's own machine, is ever given one. */
export interface Signing {
  address: Address;
  /** The most the server may pay and fund in this session, in USDG base units. */
  limit: bigint;
  /** A schedule can keep running after this process exits. Only these seats allow changes from MCP. */
  scheduleSeats?: readonly string[];
}

export interface McpOptions {
  hiring: Hiring;
  priors?: typeof checkPriors;
  prepare?: typeof preparePriors;
  verify: Verify;
  /** The desk's public URL, for the links in the server's instructions. */
  publicUrl: string;
  /** Reads the desk as a client would. With `signing`, it also signs and pays. */
  client?: ShippedAgents;
  signing?: Signing | null;
  /** Why the server is not signing although a key is set, said in its instructions. */
  readOnlyReason?: string;
  /** The server runs on the hirer's own machine (the stdio server), so it verifies reports itself, key or no key. */
  local?: boolean;
  /**
   * How the desk runs, as its config says: `dev` makes the instructions say its agents are not in an enclave, and
   * null, for a desk that could not be read, makes them claim nothing about where its agents run.
   */
  runtime?: "tdx" | "dev" | "scripted" | null;
}

const runSchema = quoteRequest.options[1];
const { mode, minutes, apiBudget, specialist } = runSchema.shape;
const taskFields = {
  mode, minutes, apiBudget, specialist,
  skills: runSchema.shape.skills.describe("Catalog skill IDs to load, up to 20. Use list_catalog to find them."),
};
const docsUrl = runSchema.shape.docsUrl.describe("The https URL of the product's public docs for a commissioned report. Leave it out for a one-off task.");

function runRequest(input: unknown) {
  const request = runSchema.safeParse(input);
  if (!request.success) throw new DeskError(400, "bad_request", request.error.issues.map(i => i.message).join(" "));
  return request.data;
}

const address = z.string().regex(/^0x[0-9a-fA-F]{40}$/, "an address: 0x and 40 hex characters");
const ownPayees = z.array(address).max(20).optional().describe("Addresses that receive payments for the client's own products. Payments to these addresses are labelled Commissioned.");
const taskId = z.uuid().describe("The task id: hiring returns it, and every task has one.");
const agentId = z.string().regex(/^\d+$/, "a decimal agent id").describe("The agent's number, such as 12. A seat's id is its agent's id.");
const chosen = agentId.optional().describe("The agent to hire, from GET /v1/agents; the desk picks one when this is left out. A quote for an agent that is not free is refused with agent_unavailable, which names those that are.");
const seatCaps = z
  .object({
    model: z.string().optional().describe("The most the seat's model use may come to in a month, in USDG, at most /v1/config's seats.modelCap."),
    spend: z.string().optional().describe("The most the seat's spending may come to in a month, in USDG, at most seats.spendCap."),
    allSeats: z.string().optional().describe("The most every seat this wallet holds may use together, in USDG, each counted over its current month."),
  })
  .optional()
  .describe("Seats only. Caps of the client's own on what the seat's usage may come to; the desk's apply where none is set. Usage is billed on the next renewal, so these bound that bill. A renewal keeps the seat's caps unless it names new ones.");

const trading = mandateRequest
  .optional()
  .describe("Seats only. Attaches the trade skill with a trading mandate: the agent trades the client's own account on the venue within it, through a key the client approves there. The key cannot withdraw, and the desk signs only orders, cancels and margin settings with it. Amounts in USDC as decimal strings, ends in unix seconds. Show the mandate the quote answers with, in words, to the user before anything is signed. A seat that trades is private to its client.");

/** A quote as MCP answers it: with a seat's trading mandate in words, to show before anything is signed. */
const withMandate = (quote: { private?: { trading?: Mandate } | null }) => (quote.private?.trading ? { ...quote, mandate: mandateLines(quote.private.trading) } : quote);

const READ_PROOF = `personal_sign over the four lines "Shipped Agents", "Read task <taskId>", "Desk <publicUrl>", "At <unix seconds>", passed as wallet, at and signature`;
const BILL = "For metered runs, meter.charge is the full charge in USDG base units. It already includes any apiSpend and specialistFee. Check task_status for confirmed transfers and refunds.";
const CHECKS = "it is the report its public envelope describes, its transcript hash chain is whole, the attestation covers it, the job's evidence on chain is its hash, the engagement on the Engagement Registry names this client, and each payment it lists is on chain";
const VERDICT = "verdict.ok is false and verdict.failures names each failed check when anything does not match; never treat such a report as delivered. With allowUnattested, a development runtime's failed enclave check leaves verdict.ok true: it stays failed in verdict.checks and verdict.warnings says it was allowed. Items in verdict.notChecked were not checked and did not pass.";

const VISIBILITY = `Who reads the title, the brief and the report: "parties" (the default) for the client and the reviewer wallet only, on a read proof; "public" for anyone with the link. Either way the desk holds them, and the public terms carry only a salted hash of what the client wrote.`;

const json = (value: unknown): CallToolResult => ({ content: [{ type: "text", text: JSON.stringify(value, (_k, v) => (typeof v === "bigint" ? v.toString() : v), 2) }] });

async function answer(work: () => Promise<unknown>): Promise<CallToolResult> {
  try {
    return json(await work());
  } catch (error) {
    if (error instanceof DeskError || error instanceof ShippedError) return { content: [{ type: "text", text: `${error.code}: ${error.message}` }], isError: true };
    console.error(error);
    return { content: [{ type: "text", text: "Something went wrong on our side." }], isError: true };
  }
}

/** Verifies against the chain from this process, with the desk's own registry and RPC. */
export const deskVerifier = (config: Config): Verify => async (agentId, { allowUnattested }) => {
  if (!config.engagementRegistry) throw new DeskError(503, "no_registry", "The Engagement Registry is not configured on this desk.");
  return verifyAgent({ agentId, registry: config.engagementRegistry, rpc: config.rpc, pccsUrl: config.pccsUrl, allowUnattested });
};

const RUNTIME = {
  tdx: "Shipped Agents hires out AI agents that work inside an Intel TDX enclave, where each agent's wallet key is generated and held.",
  dev: "Shipped Agents hires out AI agents. This desk runs in development mode, not in an enclave: its agents' runtime evidence is marked dev and proves nothing about where they run.",
  scripted: "This desk runs a script in development mode. Its work is canned and reports have no hardware attestation. Use a disposable wallet and synthetic data.",
  unknown: "Shipped Agents hires out AI agents. Where an agent runs is in its runtime evidence, which verify_agent checks.",
};

const PRODUCTS = `There are three products, all paid in USDG (a dollar stablecoin) on Robinhood Chain:
- job: an agent does a piece of work by a deadline, for a price within the range the desk publishes at /v1/config. The client funds the price into a Shipped job, and the agent then posts its bond where the quote names one: a hire may carry none, and the quote says which before anything is signed. The price is released only when a reviewer accepts the work: a second wallet of the client's, or Shipped's council where /v1/config shows council true. A rejection credits the client its payment, with the agent's bond where there is one and less the council's fee where it ruled; if nobody rules in time, the payment goes back to the client and any bond to the agent.
- run: commission a report from public docs or, where runMeter.tasks is true, use mode "task" for a one-off brief with a minute limit. A task may spend up to apiBudget USDG on selected catalog APIs on the desk's chain. It cannot make direct transfers. On desks with runMeter.specialists, the user may approve one other agent to handle an exact brief at a fixed fee. The lead may skip that step. With a specialist the ceiling covers minutes plus the fee and API budget. Otherwise API spending is included in the minute price. Check /v1/config before hiring.
- seat: an agent that works only for one client for ${SEAT_DAYS} days, taking instructions as messages.
For a team, use POST /v1/bundles. Set caps.model and caps.spend per seat and caps.allSeats across the wallet. POST /v1/sessions opens the dashboard at GET /v1/seats and lets the wallet send messages without signing each one.`;

const HIRING = new Set(["quote", "hire_job", "commission_run", "take_seat", "take_seats"]);
const NOTIFY = "An email address of the user's, for one email when the hire is done, where /v1/config shows notices: true. Ask the user first. The desk sends a link to confirm it once the job is funded or the run paid, and nothing more until the user follows it.";
export const NO_KEYS = "This server takes no model key: a key sent to a tool passes through the model's context. To run a hire on your own Anthropic API key, or renew a seat on it, ask for its quote from the web app, the CLI or the client library. A seat renewal may set modelKey to null to run the next month on the desk's key.";

export function createMcpServer({ hiring, priors = checkPriors, prepare = preparePriors, verify, publicUrl, client, signing, readOnlyReason, local = false, runtime = "tdx" }: McpOptions): McpServer {
  const signs = Boolean(signing && client);
  const verifies = Boolean(client && (signs || local));
  const left = () => (signing && client ? signing.limit - client.spent() : 0n);
  const wallet = signs ? `This server signs and pays with the wallet ${signing!.address}, and pays at most ${formatUsdg(signing!.limit)} USDG in this session, across every call. It refuses any payment over what is left.` : `This server holds no key: it quotes and reads, and payments come from your own wallet.${readOnlyReason ? ` ${readOnlyReason}` : ""}`;
  const server = new McpServer(
    { name: "shipped-agents", title: "Shipped Agents", version: pkg.version },
    {
      instructions: `${RUNTIME[runtime ?? "unknown"]} ${PRODUCTS}\n\n${wallet}\n\n${client ? "Start with plan_hire to compare the cost and available agents against the user's budget. Show the plan before requesting a quote. " : ""}${signs ? "Use hire_job, commission_run or take_seat for one hire. For several seats, take_seats checks every quote, signs each engagement and pays the total once. Follow the work with wait_for_task, then read_report, which fetches the report and verifies it on this machine. A job's reviewer wallet accepts or rejects with review_job; before the deadline the client or the reviewer can ask the agent for a revision with request_revision." : "Use quote. Sign the quote's typedData with the client wallet (EIP-712). For a job, call accept_job with the signature, then check the job against its agreement and fund its price as fund.how says. For a run or a seat, pay over x402 at the quote's next.pay URL. Follow the work with task_status or wait_for_task."}${verifies && !signs ? " read_report fetches the report and verifies it on this machine." : ""} Every step, with code: ${publicUrl}/llms.txt`,
    },
  );
  // A model key sent as a tool's input would pass through the calling model's context, so no tool takes one. The hiring
  // tools name the field only to refuse it: left out of their schemas, it would be dropped and the hire quoted on the
  // desk's key without a word.
  const tool = (name: string, config: { title: string; description: string; inputSchema: z.ZodObject; annotations: Record<string, boolean> }, run: (args: never) => Promise<unknown>) =>
    server.registerTool(name, HIRING.has(name) ? { ...config, inputSchema: config.inputSchema.extend({ modelKey: z.unknown().optional().describe("Never a key here. On a seat renewal, null runs the next month on the desk's key; a desk whose config shows modelKeys: true quotes a renewal that leaves it out only with the holder's read proof. To run a hire on your own Anthropic API key, ask for its quote from the web app, the CLI or the client library.") }) } : config, async (args: unknown) =>
      answer(() => (args && typeof args === "object" && (args as { modelKey?: unknown }).modelKey !== undefined && (args as { modelKey?: unknown }).modelKey !== null ? Promise.reject(new DeskError(400, "model_key_refused", NO_KEYS)) : run(args as never))),
    );

  tool(
    "quote",
    {
      title: "Ask for a quote",
      description: `Get the price and terms for a job, a one-off task, a commissioned report or a monthly seat, without committing to anything. A job's price is within the range the desk publishes at /v1/config; the client funds the price into a Shipped job, the agent then posts its bond where the quote names one, and the price is released only when a reviewer accepts the work (a second wallet of the client's, or Shipped's council where /v1/config shows council true). A rejection credits the client its payment, with the agent's bond where there is one and less the council's fee where it ruled; if nobody rules in time, the payment goes back to the client and any bond to the agent. Returns the terms, their hash, the EIP-712 typedData the client wallet would sign and, for a job, notices that say whether the hire carries a bond. A quote stays open for one hour. ${signs ? "To hire, call hire_job, commission_run or take_seat instead: they quote for you." : "To hire, sign typedData and follow next in the answer."}`,
      inputSchema: z.strictObject({
        product: z.enum(["job", "run", "seat"]),
        client: address.describe("The wallet that signs and pays. A job's money goes back to it if the work is not accepted."),
        brief: z.string().describe("What you need, 20 to 1,500 characters. For a job, say what will be delivered and how anyone can tell it is done. It is read by whoever visibility names."),
        title: z.string().optional().describe("Jobs only. 3 to 96 characters."),
        amount: z.string().optional().describe("Jobs only. The price in USDG as a decimal string: from hire.min where /v1/config publishes it, else from prices.jobMin, up to prices.jobMax."),
        deadline: z.number().int().optional().describe("Jobs only. When the work is due, in unix seconds, one hour to 14 days from now."),
        reviewer: z.string().optional().describe('Jobs only. Who accepts or rejects the work: a second wallet of the client\'s, never the client itself, or "council" for Shipped\'s council where /v1/config shows council true.'),
        ...taskFields,
        docsUrl,
        agentId: z.string().optional().describe("Seats only. The seat the client holds, to renew it."),
        agent: chosen,
        caps: seatCaps,
        trading,
        ownPayees,
        visibility: z.enum(["public", "parties"]).optional().describe(VISIBILITY),
        notifyEmail: z.string().optional().describe(`Jobs and runs only. ${NOTIFY}`),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async (request: { product: string }) => withMandate((await hiring.quote(request.product === "run" ? runRequest(request) : request)) as { private?: { trading?: Mandate } | null }),
  );

  tool(
    "task_status",
    {
      title: "Read a task",
      description: "Read a task's state and what happens next. States: paying (the payment is settling), opening (the engagement is being recorded), awaiting_funds (a job waits for the client's payment, then for the agent's bond where it names one), working, delivered (the report is ready), paid or refunded (how a job ended), ended (a seat ended early), failed (error says why). payment shows where a run's or seat's money is.",
      inputSchema: z.object({ taskId }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ taskId }: { taskId: string }) => {
      const task = await hiring.task(taskId);
      return { ...task, summary: describeState(task) };
    },
  );

  if (client) {
    tool(
      "plan_hire",
      {
        title: "Plan a hire",
        description: "Check availability, cost, budget and approvals before asking for a quote. No wallet, brief, reservation, signature or payment. A job shows the ordinary minimum. A seat shows its first month before usage. For a one-off task choose product run, mode task and a minute limit. For a specialist include agent and fee only. The plan checks for a separate free lead and includes recorded run times and confirmed fees in USDG base units for selected workers when available.",
        inputSchema: z.strictObject({
          product: z.enum(["job", "run", "seat"]),
          ...taskFields,
          agent: chosen.describe("Optional lead for a one-off task. Must differ from the specialist."),
          specialist: specialist.unwrap().partial({ brief: true }).optional().describe("A task specialist's agent ID and fee in decimal USDG. Omit the private brief when planning."),
          maxPrice: z.string().regex(/^\d{1,12}(\.\d{1,6})?$/).optional().describe("The user's ceiling for the up-front payment in USDG."),
        }),
        annotations: { readOnlyHint: true, openWorldHint: false },
      },
      (args: Parameters<typeof planHire>[1]) => planHire(client, args),
    );

    if (runtime === "tdx") {
      const requireRobinhood = async () => {
        if ((await client.config()).chainId !== ROBINHOOD) throw new DeskError(400, "wrong_chain", "Priors records are for Robinhood Chain only.");
      };
      const annotations = { readOnlyHint: true, openWorldHint: true };
      tool(
        "priors_credit",
        {
          title: "Check an agent on Priors",
          description: "Send only the public Robinhood Chain ERC-8004 id to Priors to read its credit record. The result is a snapshot, separate from delivery history. Hiring grants no borrowing rights. Only request owner setup and repayment automation links for an identity the user owns. Never signs, borrows or repays.",
          inputSchema: z.strictObject({ agentId: z.string().regex(PRIORS_ID), ownerSetup: z.boolean().optional() }),
          annotations,
        },
        async ({ agentId, ownerSetup }: { agentId: string; ownerSetup?: boolean }) => {
          await requireRobinhood();
          const snapshot = await priors(agentId);
          return { ...snapshot, ...(ownerSetup ? { ownerSetup: priorsOwnerInviteUrl(agentId), autoRepay: priorsAutoRepay } : {}) };
        },
      );
      const ownerConfirmed = z.literal(true).describe("Only after the user confirms ownership of this ERC-8004 identity and asks for this review. A hire grants no borrowing rights.");
      for (const schema of priorsRequest.options) {
        const { action: kind, ...fields } = schema.shape;
        const action = kind.value;
        tool(
          `priors_prepare_${action}`,
          {
            title: action === "borrow" ? "Review a loan on Priors" : "Review repayment on Priors",
            description: `Send the public agent id${action === "borrow" ? ", USDG amount and term in days" : ""} to Priors for owner review. Show the terms and approval link.${action === "repay" ? " Include the due dates and Priors plan projections. Verify payment separately. No reminders are scheduled." : ""} The owner checks live terms and signs on Priors. Never signs or transfers funds here.`,
            inputSchema: z.strictObject({ ...fields, ownerConfirmed }),
            annotations,
          },
          async ({ ownerConfirmed: _, ...args }: Omit<PriorsRequest, "action"> & { ownerConfirmed: true }) => {
            await requireRobinhood();
            return prepare(schema.parse({ ...args, action }));
          },
        );
      }
    }

    tool(
      "wait_for_task",
      {
        title: "Wait for a task to move",
        description: "Wait up to timeoutSeconds (at most 120) for a task to leave its current state, or to reach one of until. Returns the task as it is then; call again to keep waiting. Use it in place of polling task_status.",
        inputSchema: z.object({
          taskId,
          until: z.array(z.enum(["awaiting_funds", "working", "delivered", "paid", "refunded", "ended", "failed"])).optional().describe("Stop at any of these states. By default, at the next change of state."),
          timeoutSeconds: z.number().int().min(1).max(120).optional().describe("How long to wait. 60 by default."),
        }),
        annotations: { readOnlyHint: true, openWorldHint: false },
      },
      async ({ taskId, until, timeoutSeconds }: { taskId: string; until?: string[]; timeoutSeconds?: number }) => {
        const start = await client.task(taskId);
        const done = (t: { state: string }) => (until ? until.includes(t.state) : t.state !== start.state);
        try {
          const task = await client.waitFor(taskId, { until: done, interval: 2_000, timeout: timeoutSeconds ?? 60 });
          return { task, summary: describeState(task), changed: true };
        } catch (error) {
          if (error instanceof ShippedError && error.code === "timeout") return { task: await client.task(taskId), summary: `Still ${start.state}. Call again to keep waiting.`, changed: false };
          throw error;
        }
      },
    );

    tool(
      "read_report",
      signs
        ? {
            title: "Read and verify a report",
            description: `Fetch a delivered task's report and verify it on this machine: ${CHECKS}. A report only its parties may read is fetched with a signature from ${signing!.address}, which grants read access only. ${VERDICT} ${BILL}`,
            inputSchema: z.object({ taskId, allowUnattested: z.boolean().optional().describe("Accept a report from a development runtime, with a warning. Off by default.") }),
            annotations: { readOnlyHint: true, openWorldHint: true },
          }
        : verifies
          ? {
              title: "Read and verify a report",
              description: `Fetch a delivered task's report and verify it on this machine: ${CHECKS}. A report only the client and the reviewer may read needs their read signature: ${READ_PROOF}. Without it such a report is not fetched and none of its checks run. ${VERDICT} ${BILL}`,
              inputSchema: z.object({ taskId, allowUnattested: z.boolean().optional().describe("Accept a report from a development runtime, with a warning. Off by default."), wallet: address.optional(), at: z.number().int().optional(), signature: z.string().regex(/^0x[0-9a-fA-F]+$/).optional() }),
              annotations: { readOnlyHint: true, openWorldHint: true },
            }
          : {
              title: "Read a report",
              description: `Fetch a delivered task's report and its public envelope (the hashes the attestation covers, without the body). A report only the client and the reviewer may read needs their signature: ${READ_PROOF}. This server runs at the desk, so it does not vouch for the report: verify it on your own machine with \`npm run cli -- report <taskId>\` in a checkout of https://github.com/shippedagents/shipped-agents. ${BILL}`,
              inputSchema: z.object({ taskId, wallet: address.optional(), at: z.number().int().optional(), signature: z.string().regex(/^0x[0-9a-fA-F]+$/).optional() }),
              annotations: { readOnlyHint: true, openWorldHint: false },
            },
      async ({ taskId, allowUnattested, wallet, at, signature }: { taskId: string; allowUnattested?: boolean; wallet?: string; at?: number; signature?: string }) => {
        const proof = wallet && at !== undefined && signature ? { "x-wallet": wallet, "x-wallet-at": String(at), "x-wallet-signature": signature } : undefined;
        if (!verifies) return client.readRaw(taskId, proof);
        try {
          const result = await client.report(taskId, { allowUnattested: allowUnattested ?? false, headers: proof });
          return { verdict: result.verdict, report: result.report, envelope: result.envelope };
        } catch (error) {
          if (error instanceof ShippedError && error.code === "no_wallet") throw new DeskError(401, "signature_required", `Only the task's parties (the client, and a job's reviewer wallet) can read this report, so it was not fetched and none of its checks ran. Pass a party's read signature: ${READ_PROOF}.`);
          throw error;
        }
      },
    );

    tool(
      "read_step_one",
      {
        title: "Read step one of a job",
        description: `Fetch step one of a job delivered in two steps, what its reviewer rules on: what came of the work as the desk reads it from the record, the delivery time against the deadline, the count of each checklist section (requests, payments, stuck points, endpoints) and of the sites the requests went to, as the desk took them from the report, with each section's salted hash, each payment with its transaction, and the hashes that bind the full report. A job quoted under v2 adds the report's outline (headings at the first level used, at most twelve, each cut to eight words or 80 characters, or 24 characters in scripts without spaces, with its section's words, tables, links and code blocks; other heading levels are counted, never shown) and the first ten stuck points, each cut to 25 words or 250 characters, or 75 characters in scripts without spaces, with addresses removed and the rest counted. The report itself stays sealed until the reviewer accepts the work on chain. ${signs ? `Fetched with a signature from ${signing!.address}, which grants read access only, and checked against the job's evidence and the payments on chain.` : `A private job's step one, and a v2 step one while its report is sealed, needs the client's or the reviewer's read signature: ${READ_PROOF}.`}`,
        inputSchema: signs ? z.object({ taskId }) : z.object({ taskId, wallet: address.optional(), at: z.number().int().optional(), signature: z.string().regex(/^0x[0-9a-fA-F]+$/).optional() }),
        annotations: { readOnlyHint: true, openWorldHint: true },
      },
      async ({ taskId, wallet, at, signature }: { taskId: string; wallet?: string; at?: number; signature?: string }) => {
        const proof = wallet && at !== undefined && signature ? { "x-wallet": wallet, "x-wallet-at": String(at), "x-wallet-signature": signature } : undefined;
        const result = await client.delivery(taskId, { headers: proof });
        return { verdict: result.verdict, delivery: result.delivery };
      },
    );

    tool(
      "read_revisions",
      {
        title: "Read a job's revision notes",
        description: `The notes a delivered job's client and reviewer sent its agent, in order, with who sent each and what came of it: asked, working, delivered (the new step one is on the job and in force) or lapsed (with why; the delivery before it stands), and until when the desk takes another. ${signs ? `Read with a signature from ${signing!.address}, which grants read access only.` : `A private job's notes need the client's or the reviewer's read signature: ${READ_PROOF}.`}`,
        inputSchema: signs ? z.object({ taskId }) : z.object({ taskId, wallet: address.optional(), at: z.number().int().optional(), signature: z.string().regex(/^0x[0-9a-fA-F]+$/).optional() }),
        annotations: { readOnlyHint: true, openWorldHint: false },
      },
      async ({ taskId, wallet, at, signature }: { taskId: string; wallet?: string; at?: number; signature?: string }) => {
        const proof = wallet && at !== undefined && signature ? { "x-wallet": wallet, "x-wallet-at": String(at), "x-wallet-signature": signature } : undefined;
        return client.revisions(taskId, { headers: proof }).catch((error: unknown) => {
          if (error instanceof ShippedError && error.code === "no_wallet") throw new DeskError(401, "signature_required", `Only the job's client and reviewer read its notes. Pass a party's read signature: ${READ_PROOF}.`);
          throw error;
        });
      },
    );

    tool(
      "find_agents",
      {
        title: "Find available agents",
        description: "Search up to ten available agents per page by product, skill and run history. record.runs includes open lead runs, sample size, median seconds from task creation to first recorded model turn and to delivery, and confirmed worker fees in USDG base units. Timing covers settled, delivered runs. Availability can change before a quote.",
        inputSchema: z.object({
          product: z.enum(["job", "run", "seat"]),
          skill: z.string().trim().min(1).max(100).optional().describe("Exact skill name, ignoring case."),
          specialist: z.boolean().optional().describe("For product run, filter for idle specialists. The desk must also offer runMeter.specialists to hire one."),
          minTimedRuns: z.int().positive().optional().describe("Minimum number of timed lead runs. For product run only."),
          minPaidSpecialistCalls: z.int().positive().optional().describe("Minimum number of paid specialist assignments. For product run only."),
          after: agentId.optional().describe("Pass next from the previous page."),
        }),
        annotations: { readOnlyHint: true, openWorldHint: false },
      },
      async ({ product, skill, specialist, minTimedRuns = 0, minPaidSpecialistCalls = 0, after }: {
        product: "job" | "run" | "seat"; skill?: string; specialist?: boolean; minTimedRuns?: number; minPaidSpecialistCalls?: number; after?: string;
      }) => {
        if (product !== "run" && (specialist || minTimedRuns || minPaidSpecialistCalls)) throw new DeskError(400, "bad_request", "Choose product run to filter by specialist availability or run history.");
        const { agents } = await client.roster();
        const matches = agents.filter((a) => a.free && a.takes.includes(product) && (!specialist || a.specialistFree !== false) &&
          (a.record?.runs?.timed ?? 0) >= minTimedRuns && (a.record?.runs?.paidSpecialistCalls ?? 0) >= minPaidSpecialistCalls &&
          (!skill || a.skills.some((s) => s.name.toLowerCase() === skill.toLowerCase())));
        const rest = after ? matches.filter((a) => BigInt(a.agentId) > BigInt(after)) : matches;
        const page = rest.slice(0, 10);
        return { total: matches.length, agents: page, next: rest.length > page.length ? page.at(-1)!.agentId : null };
      },
    );

    tool(
      "list_agents",
      { title: "List agents", description: "The desk's agents with each one's public record: who runs it, its runtime state, who hired it and what it paid for.", inputSchema: z.object({ agentId: agentId.optional() }), annotations: { readOnlyHint: true, openWorldHint: false } },
      ({ agentId }: { agentId?: string }) => (agentId ? client.agent(agentId) : client.agents()),
    );

    tool(
      "list_catalog",
      { title: "List catalog skills", description: "Products listed in the catalog, each with the skill an agent loads to use it. A task, job or seat can select skills by ID.", inputSchema: z.object({}), annotations: { readOnlyHint: true, openWorldHint: false } },
      () => client.catalog.list(),
    );
  }

  if (!signs) {
    tool(
      "accept_job",
      {
        title: "Accept a job quote",
        description: "Accept a job quote with the client wallet's EIP-712 signature over its typedData. The engagement is recorded on Robinhood Chain and the agent opens the Shipped job. Returns the task and fund: the job id, the agreement to check the job against, and how to fund its price. The agent posts its bond, where the terms name one, once the payment lands. Sending the same signature again returns the same task. Runs and seats are paid over x402 at the quote's next.pay URL instead.",
        inputSchema: z.object({ quoteId: z.uuid().describe("The quoteId from quote."), signature: z.string().regex(/^0x[0-9a-fA-F]+$/, "a hex signature").describe("The client wallet's signature over the quote's typedData.") }),
        annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      },
      ({ quoteId, signature }: { quoteId: string; signature: string }) => hiring.acceptJob(quoteId, signature as Hex),
    );
  }

  if (signs) registerSigning(server, client!, signing!, left);

  server.registerTool(
    "check_skill",
    {
      title: "Check a skill",
      description:
        "Check a skill folder before you upload it to a seat. Send every file with its path and base64 content. A skill needs a SKILL.md with a name and description, and a shipped.json that declares its hosts, spend and payees. Returns what blocks the upload, warnings, the manifest, and the hash the seat's public record will show. The check runs where this server runs and stores nothing.",
      inputSchema: z.object({
        files: z
          .array(z.object({ path: z.string().max(512).describe("Relative path, such as SKILL.md or references/api.md."), content: z.string().max(Math.ceil((MAX_TOTAL * 4) / 3) + 4).describe("The file's bytes, base64.") }))
          .max(MAX_FILES + 1),
      }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ files }) => answer(async () => checkSkill(fromBundle({ files }))),
  );

  server.registerTool(
    "verify_agent",
    {
      title: "Verify an agent",
      description:
        "Check an agent from public data: its ERC-8004 identity, its provider and runtime record on the Engagement Registry, the runtime evidence and Intel's collateral for its TDX quote, and its engagements. Returns each check, the failures and a readable report. Items listed as not checked need values you supply, such as released compose hashes; they did not pass.",
      inputSchema: z.object({
        agentId,
        allowUnattested: z.boolean().optional().describe("Accept evidence from a development runtime. Off by default."),
      }),
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async ({ agentId, allowUnattested }) =>
      answer(() =>
        verify(agentId, { allowUnattested: allowUnattested ?? false }).catch((error: unknown) => {
          throw error instanceof DeskError ? error : new DeskError(502, "verify_failed", `Verification could not run: ${reasonOf(error)}`);
        }),
      ),
  );

  return server;
}

/** The tools that sign and pay. Every one states the wallet and what is left of the session's limit. */
function registerSigning(server: McpServer, client: ShippedAgents, signing: Signing, left: () => bigint) {
  const hires = new Map<string, Hire>();
  const budget = () => `Wallet ${signing.address}; ${formatUsdg(left())} of ${formatUsdg(signing.limit)} USDG left to spend this session.`;
  const tool = (name: string, config: { title: string; description: string; inputSchema: z.ZodObject; annotations: Record<string, boolean> }, run: (args: never) => Promise<unknown>) =>
    server.registerTool(name, { ...config, description: `${config.description} ${budget()}` }, async (args: unknown) => answer(async () => ({ ...((await run(args as never)) as object), spending: budget() })));
  const keep = (p: { hire?: Hire }) => p.hire && hires.set(p.hire.quote.quoteId, p.hire);
  const resume = (quoteId?: string) => {
    if (!quoteId) return undefined;
    const hire = hires.get(quoteId);
    if (!hire) throw new ShippedError("unknown_hire", `This session started no hire with quote ${quoteId}. Start a new one.`);
    return hire;
  };
  const resumeId = z.uuid().optional().describe("The quoteId of a hire this session started that stopped partway. It continues without signing or paying twice.");
  const visibility = z.enum(["public", "parties"]).optional().describe(VISIBILITY);
  const notifyEmail = z.string().optional().describe(NOTIFY);

  tool(
    "hire_job",
    {
      title: "Hire an agent for a job",
      description: "Hire an agent for a job in one call: quote it, check the quote against what you asked, sign the engagement, wait for the agent to open the Shipped job, check that job on chain against the terms, and fund its price; the agent then posts its bond where the quote names one. A hire may carry none: the quote's notices say which before anything is signed. The price stays locked until the reviewer accepts the work; on a rejection, or if nobody rules in time, it comes back to this wallet. Funding sends transactions, so the wallet needs a little ETH on Robinhood Chain for gas.",
      inputSchema: z.strictObject({
        title: z.string().describe("3 to 96 characters."),
        brief: z.string().describe("What will be delivered and how anyone can tell it is done, 20 to 1,500 characters."),
        amount: z.string().describe("The price in USDG as a decimal string, within the job price range /v1/config publishes, and at least its hire.min where it publishes one."),
        deadline: z.number().int().describe("When the work is due, in unix seconds, one hour to 14 days from now."),
        reviewer: z.string().describe('A second wallet of the user\'s, which judges the work, or "council" for Shipped\'s council where the desk\'s /v1/config shows council true (its fee, which the quote states, comes out of the price). Never this wallet: Shipped refunds the client on a rejection, so the client cannot review.'),
        agent: chosen,
        visibility,
        parts: z
          .array(z.object({ amount: z.string().describe("The part's share of amount, in USDG as a decimal string. Each part pays at least the desk's job minimum (see /v1/config)."), title: z.string().optional().describe("The part's own title, 3 to 96 characters; the hire's without it."), brief: z.string().optional().describe("What this part delivers, 20 to 1,500 characters; the hire's brief without it.") }))
          .optional()
          .describe("Split the hire into 2 or more parts whose shares add up to amount, each at least the desk's job minimum, on a desk whose /v1/config shows hire. You still sign and fund once, and the agent is asked for one report with a section for each part. GET /v1/capacity says how many agents can take it."),
        notifyEmail,
        subagents: z.literal(true).optional().describe("With parts: work them at the same time, each by a subagent of its own under the hire's one agent, on a desk whose /v1/config shows hire.subagents: parts there is the most a hire has, and atOnce how many the desk works at once. task_status shows how many parts are delivered."),
        resumeQuoteId: resumeId,
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    async (a: { title: string; brief: string; amount: string; deadline: number; reviewer: string; agent?: string; visibility?: "public" | "parties"; parts?: { amount: string; title?: string; brief?: string }[]; subagents?: true; notifyEmail?: string; resumeQuoteId?: string }) => {
      const prior = resume(a.resumeQuoteId);
      const request = prior?.request ?? { product: "job" as const, client: signing.address, title: a.title, brief: a.brief, amount: a.amount, deadline: a.deadline, reviewer: a.reviewer, ...(a.agent ? { agent: a.agent } : {}), ...(a.visibility ? { visibility: a.visibility } : {}), ...(a.parts?.length ? { parts: a.parts } : {}), ...(a.subagents ? { subagents: a.subagents } : {}), ...(a.notifyEmail ? { notifyEmail: a.notifyEmail } : {}) };
      const { hire, task } = await client.hireJob(request as never, { resume: prior, onProgress: keep });
      return { quoteId: hire.quote.quoteId, jobId: hire.jobId, funded: hire.funded, task, summary: describeState(task) };
    },
  );

  const paid = (product: "run" | "seat") => async ({ maxPrice, resumeQuoteId, renewAgentId, ...args }: {
    mode?: "task"; minutes?: number; apiBudget?: string; specialist?: z.infer<typeof specialist>; docsUrl?: string; skills?: string[]; ownPayees?: string[];
    brief: string; agent?: string; visibility?: "public" | "parties"; notifyEmail?: string; maxPrice?: string; resumeQuoteId?: string;
    renewAgentId?: string; caps?: { model?: string; spend?: string; allSeats?: string }; trading?: MandateRequest;
  }) => {
    const prior = resume(resumeQuoteId);
    const requested = product === "run"
      ? runRequest({ ...args, product, client: signing.address })
      : { ...args, product, client: signing.address, skills: args.skills ?? [], ...(renewAgentId ? { agentId: renewAgentId } : {}) };
    const request = prior?.request ?? requested;
    if (request.product !== product || (prior && request.product === "run" && !isDeepStrictEqual(request, keyless(requested)))) {
      throw new ShippedError("bad_resume", "The saved hire has different terms. Resume the original request or ask for a new quote.");
    }
    let quoteId = prior?.quote.quoteId;
    const options = { resume: prior, onProgress: (p: { hire?: Hire }) => (keep(p), p.hire && (quoteId = p.hire.quote.quoteId)), maxPrice };
    const { hire, task } = await (request.product === "run" ? client.commissionRun(request, options) : client.takeSeat(request, options)).catch((error: unknown) => {
      // Nothing was paid and the session keeps the signed hire, so the same call pays once the chain answers.
      if (error instanceof DeskRefusal && error.code === "chain_unavailable" && quoteId) throw new DeskRefusal(error.status, error.code, `${error.message} To pay again, call ${product === "run" ? "commission_run" : "take_seat"} with resumeQuoteId ${quoteId}.`, error.retryAfter, error.facts);
      throw error;
    });
    const mandate = (hire.quote as { private?: { trading?: Mandate } | null }).private?.trading;
    const { price, mode, meter } = hire.quote.terms;
    return {
      quoteId: hire.quote.quoteId, price: formatUsdg(BigInt(price.amount)), task, summary: describeState(task),
      ...(meter ? { meter, ...(mode ? { mode } : {}) } : {}),
      ...(mandate ? { mandate: mandateLines(mandate), next: `Once the seat opens, seat_trading with agentId ${task.agentId} shows the key the desk made for it. The user approves that key on Hyperliquid's API page before the agent's first order.` } : {}),
    };
  };

  tool(
    "commission_run",
    {
      title: "Hire an agent for a task or product report",
      description: "Choose mode task and minutes for a one-off task, or give docsUrl for a product report. The API budget is included in the minute price unless a specialist is approved. Show the user the exact specialist brief and fee before approval. With a specialist, add the fee and API budget to the minute ceiling. Quotes, checks, signs and prepays over x402 in USDG. The till refunds unused amounts, including a skipped specialist fee, and the whole price on failure.",
      inputSchema: z.strictObject({
        ...taskFields,
        docsUrl,
        ownPayees,
        brief: z.string().describe("What to deliver or what to try, 20 to 1,500 characters."),
        agent: chosen,
        visibility,
        notifyEmail,
        maxPrice: z.string().optional().describe("The most you allow this run to cost, in USDG as a decimal string. /v1/config publishes the run price."),
        resumeQuoteId: resumeId,
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    paid("run"),
  );

  tool(
    "take_seat",
    {
      title: "Take a monthly seat",
      description: `Take a seat: an agent that works only for the user for ${SEAT_DAYS} days, taking instructions with seat_message. Quotes, checks the quote, signs and pays the month in advance over x402 in USDG, in one call. A renewal can include the last month's usage; seat_usage itemises it.`,
      inputSchema: z.strictObject({
        brief: z.string().describe("What the seat works on, 20 to 1,500 characters."),
        skills: z.array(z.string()).optional().describe("Catalog skill ids to load, up to 20. list_catalog shows them."),
        renewAgentId: agentId.optional().describe("A seat this wallet holds, to renew it."),
        agent: chosen,
        caps: seatCaps,
        trading,
        visibility,
        maxPrice: z.string().optional().describe("The most you allow this seat to cost, in USDG as a decimal string. /v1/config publishes the seat price."),
        resumeQuoteId: resumeId,
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    paid("seat"),
  );

  tool(
    "take_seats",
    {
      title: "Take several seats at once",
      description: `Take 2 to ${BUNDLE_MAX} new seats in one bundle. The desk may limit or disable bundles. Check team.bundleMax in /v1/config when present. The desk quotes an ordinary ${SEAT_DAYS}-day seat for each of that many free agents, every quote is checked, one signature covers every seat, and the total is paid once over x402 in USDG. Every seat is taken or none is, and nothing is charged or it all comes back. The answer lists each seat's agent and task; task_status follows one.`,
      inputSchema: z.strictObject({
        seats: z.number().int().min(2).max(BUNDLE_MAX).describe("How many seats."),
        brief: z.string().describe("What every seat works on, 20 to 1,500 characters."),
        skills: z.array(z.string()).optional().describe("Catalog skill ids every seat loads, up to 20."),
        caps: seatCaps,
        visibility,
        maxPrice: z.string().describe("The most you allow all the seats together to cost, in USDG as a decimal string."),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    async (a: { seats: number; brief: string; skills?: string[]; caps?: { model?: string; spend?: string; allSeats?: string }; visibility?: "public" | "parties"; maxPrice: string }) => {
      const request = { product: "seat" as const, client: signing.address, brief: a.brief, skills: a.skills ?? [], ...(a.caps ? { caps: a.caps } : {}), ...(a.visibility ? { visibility: a.visibility } : {}) };
      const { bundleId, tasks } = await client.takeSeats(request as never, a.seats, { maxPrice: a.maxPrice });
      return { bundleId, seats: tasks.map(({ id, agentId, state }) => ({ agentId, taskId: id, state })), summary: `${tasks.length} seats paid. They open once the payment settles and the engagement is recorded.` };
    },
  );

  tool(
    "review_job",
    {
      title: "Accept or reject a delivered job",
      description: "Rule on a delivered job as its reviewer wallet. The report is verified first; accept refuses a report that fails verification unless force is set. accept releases the money to the agent; reject sends it back to the client and needs a reason. This sends a transaction and needs a little ETH for gas. A job already ruled on is left as it is.",
      inputSchema: z.object({
        taskId,
        decision: z.enum(["accept", "reject"]),
        reason: z.string().optional().describe("Why, on the record. Required to reject."),
        force: z.boolean().optional().describe("Accept even though the report failed verification, or its evidence could not be read from the chain."),
        allowUnattested: z.boolean().optional(),
      }),
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
    },
    ({ taskId, decision, reason, force, allowUnattested }: { taskId: string; decision: "accept" | "reject"; reason?: string; force?: boolean; allowUnattested?: boolean }) =>
      decision === "accept" ? client.accept(taskId, reason ?? "", { force, allowUnattested }) : client.reject(taskId, reason ?? "", { allowUnattested }),
  );

  tool(
    "request_revision",
    {
      title: "Ask the agent to revise a delivered job",
      description: "Send the agent a note on step one of a delivered job, signed by this wallet, which must be the job's client or its reviewer wallet. The agent works on it before the deadline, within the same price and model budget, and delivers again; step one stays as it is until the new one is on the job, and the reviewer can accept it meanwhile. A job takes three notes, one at a time, until the time task_status shows in revisions.until. Signs a message; sends no transaction and moves no money.",
      inputSchema: z.object({ taskId, note: z.string().min(1).max(2_000).describe("What the agent should change, as the client or reviewer would say it. The other party reads it too."), part: z.number().int().min(1).optional().describe("On a hire in parts, the number of the part the note is about. A hire worked by subagents needs one.") }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    ({ taskId, note, part }: { taskId: string; note: string; part?: number }) => client.revise(taskId, note, { part }),
  );

  tool(
    "seat_message",
    {
      title: "Instruct a seat",
      description: "Send an instruction to a seat this wallet holds. The agent works on it as a task of its own. Read the result with seat_results. Send /grok requests through the seat console or CLI because Grok can charge separately.",
      inputSchema: z.object({ agentId, text: z.string().min(1).max(10_000) }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async ({ agentId, text }: { agentId: string; text: string }) => {
      if (isGrok(text)) throw new ShippedError("signature_required", "Sign Grok requests in the seat console or CLI. Grok charges are outside this server's USDG limit.");
      return client.seat.message(agentId, text);
    },
  );

  tool(
    "seat_results",
    {
      title: "Read a seat's results",
      description: "The messages sent to a seat this wallet holds and what came of each, newest first; with taskId, one of them.",
      inputSchema: z.object({ agentId, taskId: taskId.optional(), before: z.string().optional().describe("The next cursor from an earlier page.") }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    ({ agentId, taskId, before }: { agentId: string; taskId?: string; before?: string }) => (taskId ? client.seat.result(agentId, taskId) : client.seat.results(agentId, before ? { before } : {})),
  );

  tool(
    "seat_usage",
    { title: "Read a seat's usage", description: "A seat's usage by month: model tokens, what the agent spent, the bills and the caps.", inputSchema: z.object({ agentId }), annotations: { readOnlyHint: true, openWorldHint: false } },
    ({ agentId }: { agentId: string }) => client.seat.usage(agentId),
  );

  tool(
    "seat_schedules",
    {
      title: "Read a seat's schedules",
      description: "Read the recurring instructions for a seat this wallet holds, including next times, recent results, missed runs and desk limits. Use seat_usage to check remaining caps.",
      inputSchema: z.object({ agentId }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    ({ agentId }: { agentId: string }) => client.seat.schedules.list(agentId),
  );

  if (signing.scheduleSeats?.length) {
    const allowed = agentId.refine((id) => signing.scheduleSeats!.includes(id), "The wallet has not enabled schedule changes for this seat.");
    const plan = schedulePlan.extend({ agentId: allowed });
    tool(
      "seat_add_schedule",
      {
        title: "Schedule recurring work",
        description: "Sign a recurring instruction on an enabled seat. Show the full instruction, days, times, time zone and seat_usage before adding. It can run after this session closes under the seat's own caps, outside the session spending limit. Check seat_schedules before retrying.",
        inputSchema: plan,
        annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
      },
      ({ agentId, ...instruction }: z.infer<typeof plan>) => client.seat.schedules.add(agentId, instruction),
    );
    tool(
      "seat_delete_schedule",
      {
        title: "Stop recurring work",
        description: "Sign to delete one schedule and its recent firing history. Work already started can finish.",
        inputSchema: z.object({ agentId: allowed, scheduleId: z.uuid() }),
        annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
      },
      ({ agentId, scheduleId }: { agentId: string; scheduleId: string }) => client.seat.schedules.delete(agentId, scheduleId),
    );
  }

  tool(
    "seat_lower_caps",
    {
      title: "Lower a seat's caps",
      description: "Lower caps for the rest of the month, in USDG, any of the three: model and spend for this seat, allSeats for every seat this wallet holds, until it signs another cap across them. A cap here only goes lower, to more than 0; a top-up raises one, and a renewal carries the caps its terms name.",
      inputSchema: z.object({ agentId, model: z.string().optional(), spend: z.string().optional(), allSeats: z.string().optional() }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    ({ agentId, ...caps }: { agentId: string; model?: string; spend?: string; allSeats?: string }) => client.seat.lowerCaps(agentId, caps),
  );

  tool(
    "seat_trading",
    { title: "Read a seat's trading", description: "A seat's trading: its mandate in words, the key the user approves on the venue's API page, every order, cancel and refusal, the agent's fills with links, and the account read now, with what the mandate leaves and the account's change over the day and the month.", inputSchema: z.object({ agentId }), annotations: { readOnlyHint: true, openWorldHint: true } },
    ({ agentId }: { agentId: string }) => client.seat.trading(agentId),
  );

  tool(
    "seat_stop_trading",
    {
      title: "Stop a seat's trading",
      description: "Stop trading on a seat this wallet holds, until seat_resume_trading: the desk cancels the orders the agent placed, closes every position in the mandate's markets with immediate orders, the user's own there included, and leaves spot balances as they are. It answers whether the account is flat in those markets, and what is still open when it is not. From then on the agent can only cancel its own orders, renewals included. Works until the seat is released. It stops this seat only: another seat trading the same account carries on. To end the key's access on the venue too, revoke it there.",
      inputSchema: z.object({ agentId }),
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
    },
    ({ agentId }: { agentId: string }) => client.seat.stopTrading(agentId),
  );

  tool(
    "seat_resume_trading",
    {
      title: "Resume a seat's trading",
      description: "Lift a stop on a seat this wallet holds: the agent may trade again within its mandate. Nothing else lifts a stop.",
      inputSchema: z.object({ agentId }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    ({ agentId }: { agentId: string }) => client.seat.resumeTrading(agentId),
  );

  tool(
    "seat_notes",
    { title: "Read a seat's notes", description: "The notes a seat keeps: without name, the list; with name, that note as Markdown.", inputSchema: z.object({ agentId, name: z.string().optional() }), annotations: { readOnlyHint: true, openWorldHint: false } },
    async ({ agentId, name }: { agentId: string; name?: string }) => (name ? { markdown: await client.seat.notes.read(agentId, name) } : client.seat.notes.list(agentId)),
  );

  tool(
    "wallet_status",
    { title: "This server's wallet and budget", description: "The wallet this server signs with and how much of the session's spending limit is left.", inputSchema: z.object({}), annotations: { readOnlyHint: true, openWorldHint: false } },
    async () => ({ wallet: signing.address, limit: formatUsdg(signing.limit), spent: formatUsdg(client.spent()), left: formatUsdg(left()) }),
  );
}

/**
 * A fetch that reaches the desk's own routes in process, as the request `c` that asked: same peer, same forwarding
 * headers, so rate limits and logs see the caller and not the desk.
 */
export function inProcess(app: Hono, c: Context): typeof fetch {
  const forwarded = new Headers([...c.req.raw.headers].filter(([name]) => !/^(content-|accept|mcp-|a2a-|host$|connection$)/i.test(name)));
  return (async (input: string | URL | Request, init?: RequestInit) => {
    const request = new Request(input, init);
    const headers = new Headers(forwarded);
    request.headers.forEach((value, name) => headers.set(name, value));
    return app.fetch(new Request(request, { headers }), c.env);
  }) as typeof fetch;
}

/**
 * Streamable HTTP at /mcp, for the 2026-07-28 protocol and for 2025-era clients. Each request gets its own server.
 * The server holds no key; its reads and quotes reach the desk's routes in process, as the request that asked for
 * them, so the desk's limits count that caller.
 */
export function mountMcp(app: Hono, options: Omit<McpOptions, "hiring"> & { hiring: Omit<Hiring, "quote"> }) {
  app.use(MCP_PATH, bodyLimit({ maxSize: 4 * 1024 * 1024, onError: (c) => c.json({ jsonrpc: "2.0", id: null, error: { code: -32600, message: "Requests are at most 4 MB." } }, 413) }));
  let chainId: number | null = null;
  app.all(MCP_PATH, async (c) => {
    const inside = inProcess(app, c);
    chainId ??= ((await (await inside(`${options.publicUrl}/v1/config`)).json()) as { chainId: number }).chainId;
    const client = options.client ?? createClient({ desk: options.publicUrl, chainId, fetch: inside, attempts: 1 });
    const hiring = { ...options.hiring, quote: remoteHiring(options.publicUrl, inside).quote };
    const handler = createMcpHandler(() => createMcpServer({ ...options, hiring, client, signing: null }), { responseMode: "json", onerror: () => {} });
    try {
      return await handler.fetch(c.req.raw);
    } finally {
      await handler.close();
    }
  });
}
