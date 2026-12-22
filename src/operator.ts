import { createHash } from "node:crypto";
import { createReadStream, renameSync, writeFileSync } from "node:fs";
import { Readable } from "node:stream";
import { Hono, type Context, type MiddlewareHandler } from "hono";
import { encodeFunctionData, erc20Abi, formatEther, formatUnits, getAddress, isAddress, isAddressEqual, type Address } from "viem";
import { usdgToUnits } from "@shippedcalls/sdk";
import { privateKeyToAccount } from "viem/accounts";
import { z } from "zod";
import { bodyDigest, signOperator, type OperatorAuth } from "./access.ts";
import { accountsOf, gasBook, periodOf, pricesOf, type GasBook } from "./accounts.ts";
import { BACKUP_CHECK_MIB, readBackup, verifyBackupReceipt, type backupCheck } from "./backup-check.ts";
import { saveBackup } from "./backup.ts";
import { balancesOf } from "./balances.ts";
import { sameDesk } from "./client/checks.ts";
import { buyerRequest, type openBuyer } from "./board/buyer.ts";
import { board as boardContract } from "./board/chain.ts";
import { readBoardFile } from "./board/file.ts";
import { boardReserve } from "./board/fleet.ts";
import { otcRequest, type openOtc } from "./board/otc.ts";
import type { ReleaseStart } from "./release-start.ts";
import { stockRequest, type openStock } from "./board/stock.ts";
import { boardRequest, type BoardWorker } from "./board/worker.ts";
import type { AgentPool } from "./agents.ts";
import { autoJobsQuery, autoRefusalsQuery, type BoardAuto } from "./board/auto.ts";
import type { Attention } from "./alerts.ts";
import { confirm, submit, USDG, type Chains } from "./chain.ts";
import { CLI } from "./cli-name.ts";
import type { Config } from "./config.ts";
import type { Desk } from "./desk.ts";
import type { DeskKeys, DeskKeyView } from "./deskkey.ts";
import { plural } from "./plural.ts";
import type { Mail } from "./email.ts";
import { DeskError } from "./errors.ts";
import type { Featured, FeaturedState } from "./featured.ts";
import { batchChecksum, fundingBatches, pooledFloor, poolFloor, type Batch, type Need } from "./funding.ts";
import { spending } from "./gas.ts";
import { taskView, type Sources } from "./hiring.ts";
import type { Books } from "./ledger.ts";
import type { Logger } from "./log.ts";
import type { Holdings } from "./lifecycle.ts";
import type { Invites } from "./invites.ts";
import type { Pause } from "./pause.ts";
import type { BondPool } from "./pool/pool.ts";
import type { HoldingView, PinnedHoldings } from "./pinned/holdings.ts";
import { hasJournal, signedJournal } from "./pinned/signing.ts";
import { refundsOpen } from "./refunds.ts";
import { paymentView, type Till } from "./settlement.ts";
import { LIVE, TASK_STATES, type Product, type Store, type TaskRow } from "./store.ts";
import type { SeatUsage } from "./usage.ts";

export const sweepBody = z.strictObject({ amount: z.string().regex(/^\d{1,12}(\.\d{1,6})?$/, "Give the amount the dry run printed, in USDG.").optional() });
const eth = z.string().regex(/^\d{1,4}(\.\d{1,18})?$/, "Give an amount of ETH, such as 0.05.");
export const holdingBuyBody = z
  .strictObject({ amount: eth.optional().describe("Buy now with exactly this much ETH."), input: eth.optional().describe("Show the buy for this much ETH, without sending.") })
  .refine((b) => b.amount === undefined || b.input === undefined, "Give amount to buy or input to look, not both.");
export const reasonBody = z.strictObject({ reason: z.string().trim().min(3, "Give a reason of 3 to 300 characters.").max(300, "Give a reason of 3 to 300 characters.") });
export const taskQuery = z.strictObject({
  state: z.enum(TASK_STATES).optional(),
  product: z.enum(["job", "run", "seat"]).optional(),
  client: z.string().regex(/^0x[0-9a-fA-F]{40}$/).optional(),
  agent: z.string().regex(/^\d+$/).optional(),
  before: z.string().regex(/^\d+:[0-9a-f-]{36}$/i, "Pass the next value from the previous page.").optional(),
  limit: z.coerce.number().int().min(1).max(200).optional(),
});
export const accountsQuery = z.strictObject({
  month: z.string().optional().describe("A UTC month, such as 2026-11. The current month when no period is given."),
  day: z.string().optional().describe("A UTC day, such as 2026-11-30."),
  from: z.string().optional().describe("The start of a custom range: unix seconds or a date such as 2026-11-01."),
  to: z.string().optional().describe("The end of a custom range, not included: unix seconds or a date. Now when left out."),
  task: z.string().regex(/^(topup:)?[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i, "Pass a task id, or a seat top-up's id as topup:<id>.").optional().describe("One task over all time; the period is ignored."),
  agent: z.string().regex(/^\d+$/).optional(),
  product: z.enum(["job", "run", "seat"]).optional(),
  prices: z.string().optional().describe("Prices in dollars that convert the margin into one dollar figure, such as ETH=3150.25,USDG=1."),
  limit: z.coerce.number().int().min(1).max(500).optional().describe("How many tasks the answer lists, newest first; the totals cover all of them."),
});
export const exportQuery = accountsQuery.omit({ limit: true }).extend({ format: z.enum(["csv", "json"]).default("json") });
export const endSeatBody = reasonBody.extend({ grace: z.boolean().default(true).describe("Keep the seat's data for the grace period so the client can take it. False starts the wipe now.") });
export const usageQuery = z.strictObject({ from: z.coerce.number().int().nonnegative().optional(), to: z.coerce.number().int().positive().optional() });

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface OpsDeps {
  board?: BoardWorker;
  otc?: ReturnType<typeof openOtc>;
  stock?: ReturnType<typeof openStock>;
  buyer?: ReturnType<typeof openBuyer>;
  renewal?: Pick<ReleaseStart, "start" | "finish"> & Partial<Pick<ReleaseStart, "reconcile" | "status">>;
  /** Pool agents taking board jobs by themselves (src/board/auto.ts), when SA_BOARD_AUTO is set. */
  boardAuto?: BoardAuto;
  config: Config;
  chains: Chains;
  store: Store;
  desk: Desk;
  till: Till;
  pool: Pick<AgentPool, "all" | "get" | "attest" | "waiting"> & Partial<Pick<AgentPool, "rotate">>;
  books: Books;
  auth: OperatorAuth;
  funding: () => Promise<Need[]>;
  holdings: Holdings;
  usage: SeatUsage;
  /** A sealed archive of the data directory, streamed: `archive` in src/backup.ts. */
  backup?: () => Promise<ReadableStream<Uint8Array>>;
  verifyBackup?: ReturnType<typeof backupCheck>;
  /** Seat mail: a pause after bounces or a complaint, and lifting it. */
  mail?: Pick<Mail, "paused" | "resume">;
  /** What needs a person, as the last pass found it. */
  alerts?: Pick<Attention, "list">;
  /** Every wallet the desk runs, which a funding batch may pay and nothing else. */
  wallets?: () => Address[];
  /** The gas of every transaction the desk and its agents sent. */
  gas?: GasBook;
  /** The operator's pause: no new work while it is on (src/pause.ts). */
  pause?: Pick<Pause, "state" | "pause" | "resume">;
  /** The invite list (src/invites.ts): who may hire while the desk is invite only, and the codes that add a wallet. */
  invites?: Invites;
  /** The report the home page shows as an example (src/featured.ts). */
  featured?: Pick<Featured, "state" | "set" | "clear"> | null;
  /** The desk's own Anthropic API keys (src/deskkey.ts): which one its model calls go out on. */
  modelKeys?: Pick<DeskKeys, "view" | "retry" | "out"> | null;
  /** Shipped's bond pool (src/pool/pool.ts), when SA_BOND_POOL is on: read here, never moved from here. */
  bondPool?: Pick<BondPool, "address" | "status"> | null;
  /** Tokens named agents buy once and hold (src/pinned/holdings.ts). */
  pinned?: Pick<PinnedHoldings, "on" | "holds" | "list" | "view" | "attempts" | "buy" | "done" | "alerts">;
  log: Logger;
}

/**
 * The operator check as middleware, run once per request however many routers apply it: the ops routes and the
 * catalog's review routes share it, and a second check of the same signature would read as a replay.
 */
export function operatorGate(auth: OperatorAuth, log: Logger): MiddlewareHandler {
  const seen = new WeakMap<Request, Address>();
  return async (c, next) => {
    if (!seen.has(c.req.raw)) {
      const url = new URL(c.req.url);
      const operator = await auth.check({ method: c.req.method, path: `${url.pathname}${url.search}`, body: await c.req.text(), headers: c.req.raw.headers });
      seen.set(c.req.raw, operator);
      log.info("ops: request", { operator, method: c.req.method, path: url.pathname });
    }
    await next();
  };
}

/** Everything under /v1/ops: every request carries an operator's signature over its method, path, time and body. */
export function opsRoutes({ board, otc, stock, buyer, renewal, boardAuto, config, chains, store, desk, till, pool, books, auth, funding, holdings, usage, backup: snapshot, mail, alerts, wallets, pause, invites, featured, modelKeys, pinned, bondPool = null, log, gas = gasBook(store.db, { log }) }: OpsDeps, gate: MiddlewareHandler = operatorGate(auth, log)) {
  const app = new Hono();
  const sources: Sources = { config, store, payments: till.forTask };
  const accounts = accountsOf({ config, store, books, registry: chains.registry });
  const view = (task: TaskRow) => taskView(task, sources);
  const taskOf = (id: string) => {
    const task = UUID.test(id) ? store.tasks.get(id) : undefined;
    if (!task) throw new DeskError(404, "not_found", "No task has that id.");
    return task;
  };
  const parse = <T>(schema: z.ZodType<T>, value: unknown): T => {
    const parsed = schema.safeParse(value);
    if (!parsed.success) throw new DeskError(400, "bad_request", parsed.error.issues.map((i) => `${i.path.join(".") || "request"}: ${i.message}`).join("; "));
    return parsed.data;
  };
  const bodyOf = <T>(schema: z.ZodType<T>, text: string): T => {
    let json: unknown;
    try {
      json = text ? JSON.parse(text) : {};
    } catch {
      throw new DeskError(400, "bad_request", "The body is not JSON.");
    }
    return parse(schema, json);
  };
  app.use("*", gate);
  const body = (c: Context) => c.req.text();

  let pauseVersion = 0;
  let stockWrites = 0;
  app.post("/otc", async (c) => {
    if (!board || !otc || boardAuto) throw new DeskError(404, "unavailable", "No manual OTC seller is enabled.");
    c.header("Cache-Control", "no-store");
    return c.json(await otc(bodyOf(otcRequest, await body(c))));
  });

  const manualStock = <T extends object>(schema: z.ZodType<T>, run: ((req: T) => Promise<object>) | undefined, unavailable: string) => async (c: Context) => {
    if (!board || !run || boardAuto) throw new DeskError(404, "unavailable", unavailable);
    c.header("Cache-Control", "no-store");
    const req = bodyOf(schema, await body(c));
    if (!("send" in req && req.send)) return c.json(await run(req));
    // A resume may have already checked this Reader while waiting for the rest of the pool.
    pauseVersion++;
    stockWrites++;
    try {
      return c.json(await run(req));
    } finally {
      stockWrites--;
    }
  };
  app.post("/stock", manualStock(stockRequest, stock, "No manual stock desk is enabled."));
  app.post("/buyer", manualStock(buyerRequest, buyer, "No manual stock buyer is enabled."));

  app.post("/board", async (c) => {
    if (!board && !boardAuto) throw new DeskError(404, "unavailable", "No external board is enabled.");
    c.header("Cache-Control", "no-store");
    const req = bodyOf(boardRequest, await body(c));
    // SA_REPORT_BOARD and SA_BOARD_AUTO never run together. With SA_BOARD_AUTO, a claim or an appeal goes to the job's
    // automatic record, or else to the journal a pool agent kept when it took the job by hand on the pool board.
    if (boardAuto && (req.action === "claim" || req.action === "appeal")) return c.json(await boardAuto.step(req));
    if (!board) throw new DeskError(404, "unavailable", "No external board is enabled.");
    return c.json(await board.run(req));
  });

  const auto = (c: Context) => {
    if (!boardAuto) throw new DeskError(404, "unavailable", "Automatic board work is not set up: SA_BOARD_AUTO is unset.");
    c.header("Cache-Control", "no-store");
    return boardAuto;
  };
  const boardJob = (c: Context) => {
    const job = c.req.param("job") ?? "";
    if (!/^[1-9][0-9]{0,15}$/.test(job)) throw new DeskError(400, "bad_request", "A board job is a positive whole number.");
    return Number(job);
  };
  app.get("/board-auto", (c) => c.json(auto(c).status()));
  app.post("/board-auto/start", async (c) => {
    bodyOf(z.strictObject({}), await body(c));
    return c.json(auto(c).start());
  });
  app.post("/board-auto/stop", async (c) => {
    const { reason } = bodyOf(reasonBody, await body(c));
    return c.json(auto(c).stop(reason));
  });
  app.get("/board-auto/jobs", (c) => c.json({ jobs: auto(c).jobs(parse(autoJobsQuery, c.req.query())) }));
  app.get("/board-auto/jobs/:job", (c) => c.json(auto(c).job(boardJob(c))));
  app.post("/board-auto/jobs/:job/close", async (c) => {
    const { reason } = bodyOf(reasonBody, await body(c));
    return c.json(await auto(c).close(boardJob(c), reason));
  });
  app.post("/board-auto/jobs/:job/retry", async (c) => {
    bodyOf(z.strictObject({}), await body(c));
    return c.json(auto(c).retry(boardJob(c)));
  });
  app.post("/board-auto/jobs/:job/revoke", async (c) => {
    bodyOf(z.strictObject({}), await body(c));
    return c.json(await auto(c).revoke(boardJob(c)));
  });
  app.get("/board-auto/refusals", (c) => c.json({ refusals: auto(c).refusals(parse(autoRefusalsQuery, c.req.query())) }));
  // An agent with board work that is not settled keeps its wallet: its bond and payout are bound to it.
  for (const path of ["/agents/:id/retire", "/agents/:id/rotate"]) {
    app.post(path, async (c, next) => {
      if (boardAuto?.holds(c.req.param("id") ?? "")) throw new DeskError(409, "board_hold", "This agent has board work that is not settled. Close or finish it first.");
      const held = pinned?.holds(c.req.param("id") ?? "");
      if (held) throw new DeskError(409, "holding", held);
      await next();
    });
  }

  app.get("/tasks", (c) => {
    const q = parse(taskQuery, c.req.query());
    const [at, id] = q.before?.split(":") ?? [];
    const limit = q.limit ?? 50;
    const rows = store.tasks.list({ state: q.state as TaskRow["state"] | undefined, product: q.product, client: q.client, agentId: q.agent, before: at && id ? { at: Number(at), id } : undefined, limit });
    const last = rows.at(-1);
    return c.json({ tasks: rows.map(view), next: rows.length === limit && last ? `${last.created_at}:${last.id}` : null });
  });

  app.get("/tasks/:id", (c) => {
    const task = taskOf(c.req.param("id"));
    const agent = pool.get(task.agent_id);
    const quote = store.quotes.get((task.parent ? store.tasks.get(task.parent) : task)?.quote_id ?? task.quote_id);
    return c.json({
      task: view(task),
      terms: quote ? JSON.parse(quote.terms) : null,
      events: store.tasks.events(task.id),
      payments: till.forTask(task.id).map((p) => ({ ...paymentView(p), want: p.want, reason: p.reason, moves: till.moves(p.id) })),
      ledger: agent ? books(agent.id).payments((e) => e.scope === `task:${task.id}`) : [],
      children: store.tasks.children(task.id).map(view),
      report: task.report ? JSON.parse(task.report) : null,
    });
  });

  app.post("/tasks/:id/retry", async (c) => {
    const { task, did } = await desk.retry(taskOf(c.req.param("id")).id);
    return c.json({ task: view(task), did });
  });

  app.post("/tasks/:id/fail", async (c) => {
    const { reason } = bodyOf(reasonBody, await body(c));
    return c.json({ task: view(await desk.fail(taskOf(c.req.param("id")).id, reason)) });
  });

  app.post("/tasks/:id/refund", async (c) => {
    const { reason } = bodyOf(reasonBody, await body(c));
    return c.json({ payment: paymentView(desk.refund(taskOf(c.req.param("id")).id, reason)) });
  });

  app.get("/agents", async (c) => {
    const roster = pool.all();
    const held = await balancesOf(chains.reads, roster.map((agent) => agent.account.address), USDG);
    const agents = roster.map((agent) => {
      const { eth, token } = held.get(agent.account.address)!;
      const tasks = store.tasks.forAgent(agent.row.agent_id);
      return {
        agentId: agent.row.agent_id,
        wallet: agent.account.address,
        kind: agent.row.kind,
        status: agent.row.status,
        evidenceAt: agent.row.evidence ? (JSON.parse(agent.row.evidence) as { createdAt: number }).createdAt : null,
        eth: formatEther(eth),
        usdg: formatUnits(token, 6),
        openQuotes: store.quotes.openFor(agent.row.agent_id).length,
        tasks: { total: tasks.length, live: tasks.filter((t) => ["paying", "opening", "awaiting_funds", "working"].includes(t.state)).length },
      };
    });
    return c.json({ agents, waiting: pool.waiting() });
  });

  app.post("/agents/:id/retire", async (c) => {
    if (board && (board.agentId === c.req.param("id") || board.holds?.(c.req.param("id")))) throw new DeskError(409, "board_hold", "This agent is assigned to the board.");
    const { reason } = bodyOf(reasonBody, await body(c));
    return c.json(await desk.retire(c.req.param("id"), reason));
  });

  app.post("/agents/:id/rotate", async (c) => {
    if (board && (board.agentId === c.req.param("id") || board.holds?.(c.req.param("id")))) throw new DeskError(409, "board_hold", "This agent is assigned to the board.");
    const { reason } = bodyOf(reasonBody, await body(c));
    const agent = /^\d+$/.test(c.req.param("id")) ? pool.get(c.req.param("id")) : null;
    if (!agent) throw new DeskError(404, "not_found", "No agent has that id.");
    if (agent.row.status === "retired") throw new DeskError(409, "retired", "A retired agent's wallet is not rotated.");
    if (!pool.rotate) throw new DeskError(503, "unavailable", "Wallet rotation is not available on this desk.");
    log.warn("ops: rotating an agent's wallet", { agent: agent.row.agent_id, reason });
    try {
      const rotation = await pool.rotate(agent.row.agent_id);
      return c.json({ agentId: agent.row.agent_id, from: rotation.from, to: rotation.to, keyName: rotation.keyName, steps: rotation.steps });
    } catch (error) {
      const code = (error as { code?: string }).code;
      if (code === "busy") throw new DeskError(409, "busy", (error as Error).message);
      if (code === "needs_gas") throw new DeskError(409, "needs_gas", (error as Error).message);
      if (code === "holding") throw new DeskError(409, "holding", (error as Error).message);
      throw new DeskError(502, "rotation_incomplete", `The rotation stopped: ${(error as Error).message.slice(0, 300)} Run it again: it carries on from the step it reached.`);
    }
  });

  /** The bond pool as it stands: balances, target, the bonds it holds for which hires, the day's outflow and its limits. */
  app.get("/pool", (c) => {
    if (!bondPool) throw new DeskError(404, "no_pool", "This desk runs no bond pool: SA_BOND_POOL is off.");
    return c.json(bondPool.status());
  });

  /**
   * Moves what a pool agent holds in USDG above its floors (a day of job bonds, a board bond when the board is open to the
   * pool, and what its automatic board work keeps) to the Safe in SA_TREASURY. With the bond pool on, the floor is the
   * board bond, one task's purchases and what its automatic board work keeps, and the surplus goes to the bond pool
   * instead, which sends on only what is above its target. Without an amount it only says what would move; with one it
   * moves exactly that, and only if it is still the surplus. The desk must be paused and the agent free of work and open
   * quotes.
   */
  const sweeping = new Set<string>();
  app.post("/agents/:id/sweep", async (c) => {
    const { amount } = bodyOf(sweepBody, await body(c));
    const id = c.req.param("id");
    const agent = /^\d+$/.test(id) ? pool.get(id) : null;
    if (!agent) throw new DeskError(404, "not_found", "No agent has that id.");
    // One sweep per agent at a time: a second would read the balance before the first transfer lands.
    if (sweeping.has(id)) throw new DeskError(409, "busy", "A sweep for this agent is under way. Wait for it, then run the dry run again.");
    sweeping.add(id);
    try {
      const to = bondPool?.address ?? config.treasury;
      if (!to) throw new DeskError(409, "no_treasury", "No Safe is set: SA_TREASURY names the Safe that receives the surplus.");
      if (agent.row.kind !== "pool" || agent.row.status === "retired") throw new DeskError(409, "not_pool", bondPool ? "Only a pool agent's surplus moves to the bond pool this way." : "Only a pool agent's surplus moves to the Safe this way.");
      if (!pause?.state()) throw new DeskError(409, "not_paused", "Pause the desk first, so no new job counts on this balance.");
      if (store.tasks.forAgent(agent.row.agent_id).some((t) => LIVE.includes(t.state)) || store.quotes.openFor(agent.row.agent_id).length) {
        throw new DeskError(409, "busy", "The agent has work under way or open quotes. Try again once they end.");
      }
      if (refundsOpen(store.db, agent.row.agent_id)) throw new DeskError(409, "busy", "The agent has a refund for a hire's failed parts to pay or cancel first. Try again once it has.");
      const wallet = agent.account.address;
      const reserve = boardReserve(config.env ?? process.env);
      if ((reserve || boardAuto) && await chains.reads.readContract({ address: USDG, abi: erc20Abi, functionName: "allowance", args: [wallet, boardContract] }) > 0n) {
        throw new DeskError(409, "board_hold", "The agent has a board allowance outstanding. Finish or revoke it first.");
      }
      const floor = (bondPool ? pooledFloor(config) : poolFloor(config).bondFloor + (reserve?.bond ?? 0n)) + (boardAuto?.keeps(agent.row.agent_id) ?? 0n);
      const balance = await chains.reads.readContract({ address: USDG, abi: erc20Abi, functionName: "balanceOf", args: [wallet] });
      const surplus = balance > floor ? balance - floor : 0n;
      const view = { agentId: agent.row.agent_id, from: wallet, to, asset: USDG, balance: formatUnits(balance, 6), floor: formatUnits(floor, 6), amount: formatUnits(surplus, 6) };
      if (amount === undefined) return c.json({ ...view, tx: null });
      if (surplus === 0n) throw new DeskError(409, "nothing_to_move", `The agent holds ${view.balance} USDG, no more than its ${view.floor} USDG floor.`);
      if (usdgToUnits(amount, "amount") !== surplus) throw new DeskError(409, "changed", `The surplus is now ${view.amount} USDG, not ${amount}. Run it again without --send to see the amount.`);
      log.warn(`ops: moving an agent's surplus to the ${bondPool ? "bond pool" : "treasury"}`, { agent: view.agentId, amount: view.amount, to: view.to });
      const data = encodeFunctionData({ abi: erc20Abi, functionName: "transfer", args: [to, surplus] });
      try {
        const tx = await spending({ purpose: "sweep", agentId: view.agentId }, () => submit(chains.writer(agent.account), agent.account, { to: USDG, data }));
        return c.json({ ...view, tx: (await confirm(chains.reads, tx)).transactionHash });
      } catch (error) {
        throw new DeskError(502, "transfer_unconfirmed", `${(error as Error).message.slice(0, 300)} Read the agent's balance before running it again.`);
      }
    } finally {
      sweeping.delete(id);
    }
  });

  // Pinned holdings: the operator's buy, what each agent holds and until when, and marking a holding done.
  const holding = () => {
    if (!pinned?.on()) throw new DeskError(404, "unavailable", "No holding is pinned on this desk: SA_PINNED_HOLDINGS is unset.");
    return pinned;
  };
  app.get("/holdings", async (c) => {
    const p = holding();
    await p.alerts();
    return c.json({ holdings: p.list().map((h) => ({ ...h, attempts: p.attempts(h.agentId) })) });
  });
  app.post("/holdings/:id/buy", async (c) => {
    const { amount, input } = bodyOf(holdingBuyBody, await body(c));
    const id = c.req.param("id");
    if (!/^\d+$/.test(id)) throw new DeskError(404, "not_found", "No agent has that id.");
    return c.json(await holding().buy(pool.get(id), id, { send: amount, input }));
  });
  app.post("/holdings/:id/done", async (c) => {
    const { reason } = bodyOf(reasonBody, await body(c));
    return c.json({ holding: await holding().done(c.req.param("id"), reason) });
  });
  app.get("/signed", (c) => {
    const { agent } = parse(z.strictObject({ agent: z.string().regex(/^\d+$/).optional() }), c.req.query());
    if (!config.pinnedSigning.length && !hasJournal(store.db)) throw new DeskError(404, "unavailable", "No message is pinned on this desk: SA_PINNED_SIGNING is unset.");
    return c.json({ signed: signedJournal(store.db).list(agent).map((r) => ({ agentId: r.agent_id, taskId: r.task_id, digest: r.digest, week: r.week, primaryType: r.primary_type, at: r.at })) });
  });

  app.post("/backup", async (c) => {
    if (!snapshot) throw new DeskError(503, "unavailable", "Backups are not available on this desk.");
    return c.body(await snapshot(), 200, { "content-type": "application/octet-stream", "content-disposition": `attachment; filename="shipped-agents-${Math.floor(Date.now() / 1000)}.sealed"`, "cache-control": "no-store" });
  });

  app.get("/seats", (c) => {
    const rows = store.seats.inState("active", "grace", "releasing");
    return c.json({ seats: rows.map((h) => ({ ...holdings.view(h, null), wipe: { attempts: h.wipe_attempts, error: h.wipe_error, next: h.wipe_next || null }, reason: h.reason, retire: h.retire === 1 })) });
  });

  app.get("/seats/:agentId", (c) => {
    const h = holdings.live(c.req.param("agentId"));
    if (!h) throw new DeskError(404, "not_found", "No client holds that seat.");
    return c.json({
      seat: holdings.view(h, null),
      wipe: { attempts: h.wipe_attempts, error: h.wipe_error, next: h.wipe_next || null },
      reason: h.reason,
      mail: { paused: mail?.paused({ agentId: h.agent_id, client: h.client }) ?? null },
      payments: store.seats.periods(h.id).map((p) => ({ taskId: p.task_id, plan: { ...holdings.plan(p, Math.floor(Date.now() / 1000)), release: holdings.plan(p, Math.floor(Date.now() / 1000)).release.toString() }, payments: till.forTask(p.task_id).map((x) => ({ ...paymentView(x), moves: till.moves(x.id) })) })),
      topups: usage.topups(h.id),
    });
  });

  app.post("/seats/:agentId/end", async (c) => {
    const { reason, grace } = bodyOf(endSeatBody, await body(c));
    const h = await holdings.end(c.req.param("agentId"), { reason, grace });
    return c.json({ seat: holdings.view(h, null) });
  });

  app.post("/seats/:agentId/mail/resume", async (c) => {
    const { reason } = bodyOf(reasonBody, await body(c));
    const h = holdings.live(c.req.param("agentId"));
    if (!h) throw new DeskError(404, "not_found", "No client holds that seat.");
    if (!mail) throw new DeskError(503, "unavailable", "Seat mail is not available on this desk.");
    if (!mail.resume({ agentId: h.agent_id, client: h.client })) throw new DeskError(409, "not_paused", "Sending from this seat is not paused.");
    log.info("ops: seat mail resumed", { agent: h.agent_id, reason });
    return c.json({ resumed: true as const });
  });

  app.post("/seats/:agentId/release", async (c) => {
    const h = await holdings.retryRelease(c.req.param("agentId"));
    return c.json({ seat: holdings.view(h, null), wipe: { attempts: h.wipe_attempts, error: h.wipe_error } });
  });

  /** Model cost and spend for every task created in the window, by product, with each seat's billing. */
  app.get("/usage", (c) => {
    const q = parse(usageQuery, c.req.query());
    const to = q.to ?? Math.floor(Date.now() / 1000) + 1;
    const from = q.from ?? to - 30 * 86_400;
    const rows = store.db.prepare("select * from tasks where created_at >= ? and created_at < ? order by created_at").all(from, to) as unknown as TaskRow[];
    const products: Record<Product, { tasks: number; model: bigint; clientKey: bigint; spend: Map<string, bigint> }> = { job: { tasks: 0, model: 0n, clientKey: 0n, spend: new Map() }, run: { tasks: 0, model: 0n, clientKey: 0n, spend: new Map() }, seat: { tasks: 0, model: 0n, clientKey: 0n, spend: new Map() } };
    const tasks = rows.map((task) => {
      const used = usage.task(task);
      const total = products[task.product];
      total.tasks++;
      total.model += BigInt(used.model);
      total.clientKey += BigInt(used.clientKey);
      for (const [key, amount] of Object.entries(used.spend)) total.spend.set(key, (total.spend.get(key) ?? 0n) + BigInt(amount));
      return { taskId: task.id, product: task.product, parent: task.parent, agentId: task.agent_id, state: task.state, createdAt: task.created_at, ...used };
    });
    return c.json({
      from,
      to,
      products: Object.fromEntries(Object.entries(products).map(([k, v]) => [k, { tasks: v.tasks, model: v.model.toString(), clientKey: v.clientKey.toString(), spend: Object.fromEntries([...v.spend].map(([key, amount]) => [key, amount.toString()])) }])),
      tasks,
    });
  });

  app.post("/agents/:id/attest", async (c) => {
    if (board && board.agentId === c.req.param("id")) throw new DeskError(409, "board_hold", "This agent is assigned to the board.");
    const agent = /^\d+$/.test(c.req.param("id")) ? pool.get(c.req.param("id")) : null;
    if (!agent) throw new DeskError(404, "not_found", "No agent has that id.");
    if (agent.row.status === "retired") throw new DeskError(409, "retired", "A retired agent is not attested again.");
    const evidenceHash = await pool.attest(agent.id, agent.account.address);
    return c.json({ agentId: agent.row.agent_id, evidenceHash });
  });

  app.get("/funding", async (c) => c.json({ needs: await funding() }));

  app.get("/funding/batch", async (c) => {
    if (!wallets) throw new DeskError(503, "unavailable", "Funding batches are not available on this desk.");
    if (!config.treasury) throw new DeskError(409, "no_treasury", "No Safe is set: SA_TREASURY names the Safe that funds the desk's wallets, and each batch is built for it.");
    return c.json(await fundingBatches({ config, chains, safe: config.treasury, needs: await funding(), wallets: wallets() }));
  });

  app.get("/alerts", (c) => {
    if (!alerts) throw new DeskError(503, "unavailable", "Alerts are not available on this desk.");
    return c.json(alerts.list());
  });

  // The pause, first in the status so it cannot be missed, then what needs a person.
  const paused = () => {
    if (!pause) throw new DeskError(503, "unavailable", "Pausing is not available on this desk.");
    return pause;
  };
  app.get("/status", (c) => {
    const state = paused().state();
    const open = alerts?.list();
    return c.json({ paused: state, takesNewWork: state === null, inviteOnly: config.inviteOnly === true, invited: invites?.count() ?? 0, modelKey: modelKeys?.view() ?? null, alerts: open ? { checkedAt: open.checkedAt, open: open.alerts.map((a) => ({ kind: a.kind, key: a.key, since: a.since })) } : null, ...(pinned?.on() ? { holdings: pinned.list() } : {}) });
  });

  // The desk's own model keys: which one its calls go out on, and a try of one now, at the operator's word.
  const keys = () => {
    if (!modelKeys) throw new DeskError(503, "unavailable", "This desk has no model key: set SA_ANTHROPIC_API_KEY.");
    return modelKeys;
  };
  app.get("/model-key", (c) => c.json({ modelKey: keys().view() }));
  app.post("/model-key", async (c) => {
    const { key } = bodyOf(z.strictObject({ key: z.number().int().min(1).describe("The key to try now, by its position.") }), await body(c));
    const held = keys().view().keys.length;
    if (key > held) throw new DeskError(409, "no_such_key", `This desk has ${plural(held, "model key")}. Name one by its position, from 1.`);
    return c.json({ modelKey: await keys().retry(key) });
  });

  // The invite list: wallets an operator adds or takes off, and codes for people whose wallet is not known yet.
  const list = () => {
    if (!invites) throw new DeskError(503, "unavailable", "Invites are not available on this desk.");
    return invites;
  };
  const note = z.string().trim().min(1).max(200).nullable().default(null);
  const addressField = z.string().refine((a) => isAddress(a), "Name the wallet as an address.").transform((a) => getAddress(a));
  app.get("/invites", (c) => c.json({ inviteOnly: config.inviteOnly === true, invited: list().list(), codes: list().codes() }));
  app.post("/invites", async (c) => {
    const { wallet, note: who } = bodyOf(z.strictObject({ wallet: addressField, note }), await body(c));
    const entry = list().add(wallet, who);
    log.info("ops: wallet invited", { wallet: entry.wallet });
    return c.json({ invited: entry }, 201);
  });
  app.delete("/invites/:wallet", (c) => {
    const wallet = c.req.param("wallet");
    if (!isAddress(wallet)) throw new DeskError(400, "bad_request", "Name the wallet as an address.");
    const was = list().remove(wallet);
    if (!was) throw new DeskError(404, "not_found", "That wallet is not on the invite list.");
    // Work already taken goes on: an uninvited wallet gets no new quote, accept or paid hire, as under the pause.
    log.info("ops: wallet uninvited", { wallet: was.wallet });
    return c.json({ uninvited: was });
  });
  app.post("/invites/codes", async (c) => {
    const { uses, expiresIn, note: who } = bodyOf(z.strictObject({ uses: z.number().int().min(1).max(1000).default(1), expiresIn: z.number().int().min(3_600).max(365 * 86_400).default(14 * 86_400), note }), await body(c));
    const { code, view } = list().code({ uses, expiresAt: Math.floor(Date.now() / 1000) + expiresIn, note: who });
    // The code is in this answer and nowhere else: the store keeps its hash, and the log names it by that alone.
    log.info("ops: invite code made", { id: view.id, uses, expiresAt: view.expiresAt });
    // In the fragment, which a browser never sends: not to the ingress, a link preview or any Referer.
    return c.json({ code, link: `${config.publicUrl}/hire#invite=${code}`, ...view }, 201);
  });
  // The report the home page shows: named by an operator, shown only while it passes every check a reader makes.
  const example = () => {
    if (!featured) throw new DeskError(503, "unavailable", "Featuring a report is not available on this desk.");
    return featured;
  };
  app.get("/featured", (c) => c.json({ featured: example().state() }));
  app.post("/featured", async (c) => {
    const { taskId } = bodyOf(z.strictObject({ taskId: z.string() }), await body(c));
    return c.json({ featured: await example().set(taskId) });
  });
  app.delete("/featured", (c) => c.json({ featured: null, cleared: example().clear() }));
  app.post("/renew-proofs", async (c) => {
    if (!renewal) throw new DeskError(404, "unavailable", "No fleet renewal is configured.");
    const { sha256 } = bodyOf(z.strictObject({ sha256: z.string().regex(/^[0-9a-f]{64}$/) }), await body(c));
    if (!paused().state()) throw new DeskError(409, "release_gas", "Pause the desk before renewing proofs.");
    renewal.start(sha256);
    return c.json({ renewing: true, renewal: renewal.status?.() ?? null });
  });
  // Allowed while paused and before a renewal starts: it reads two chain readers and frees only nonces never used.
  app.get("/renewal", (c) => {
    if (!renewal?.status) throw new DeskError(404, "unavailable", "No fleet renewal is configured.");
    c.header("Cache-Control", "no-store");
    return c.json(renewal.status());
  });
  app.post("/renewal/reconcile", async (c) => {
    if (!renewal?.reconcile) throw new DeskError(404, "unavailable", "No fleet renewal is configured.");
    bodyOf(z.strictObject({}), await body(c));
    c.header("Cache-Control", "no-store");
    const report = await renewal.reconcile();
    log.warn("ops: renewal reconciled", { freed: report.freed.length, settled: report.settled.length, dropped: report.dropped.length, held: report.held.length });
    return c.json(report);
  });
  app.post("/pause", async (c) => {
    const { reason } = bodyOf(reasonBody, await body(c));
    const state = paused().pause(reason);
    pauseVersion++;
    log.warn("ops: desk paused: no new quote, accept or paid hire is taken until ops resume", { since: state.since, reason });
    return c.json({ paused: state });
  });
  app.post("/resume", async (c) => {
    const version = pauseVersion;
    bodyOf(z.strictObject({}), await body(c));
    if (modelKeys?.out()) throw new DeskError(409, "model_keys_out", "No Anthropic API key of this desk can be used. Restore one, run ops model-key with its position, then resume.");
    if (board) {
      const ready = await board.canResume?.(async () => !(await funding()).length);
      if (ready && buyer && !await buyer.canResume()) {
        throw new DeskError(409, "board_hold", "Check the buyer's pending transactions and USDG allowance before resuming.");
      }
      if (!ready || version !== pauseVersion || stockWrites > 0) {
        throw new DeskError(409, "board_hold", "Release the board worker or verify both independent workers and fund the desk before resuming.");
      }
    }
    const was = renewal ? renewal.finish(() => paused().resume()) : paused().resume();
    if (was) log.info("ops: desk resumed: it takes new work again", { pausedSince: was.since, reason: was.reason });
    return c.json({ paused: null, resumed: was });
  });

  /** A period, its filters and the operator's prices, from a query; a period that does not parse is a bad request. */
  const scope = (q: z.infer<typeof accountsQuery>) => {
    try {
      return { period: periodOf(q), filters: { task: q.task, agent: q.agent, product: q.product }, prices: pricesOf(q.prices) };
    } catch (error) {
      throw new DeskError(400, "bad_request", (error as Error).message);
    }
  };

  app.get("/accounts", async (c) => {
    const q = parse(accountsQuery, c.req.query());
    const { period, filters, prices } = scope(q);
    await gas.reconcile(chains);
    const balance = (address: Address) => chains.reads.readContract({ address: USDG, abi: erc20Abi, functionName: "balanceOf", args: [address] });
    const [revenue, held] = await Promise.all([config.revenueWallet ? balance(config.revenueWallet) : Promise.resolve(null), till.balance()]);
    return c.json({
      revenue: config.revenueWallet ? { address: config.revenueWallet, usdg: formatUnits(revenue!, 6) } : null,
      till: { address: getAddress(till.address), usdg: formatUnits(held, 6), payments: till.totals() },
      ...accounts.report(period, filters, { prices, limit: q.limit ?? 100 }),
    });
  });

  app.get("/accounts/export", async (c) => {
    const q = parse(exportQuery, c.req.query());
    const { period, filters, prices } = scope(q);
    await gas.reconcile(chains);
    if (q.format === "json") return c.json(accounts.report(period, filters, { prices }));
    const name = `shipped-agents-accounts-${(filters.task ?? period.label).replace(/[^0-9A-Za-z-]+/g, "-")}.csv`;
    return c.body(accounts.csv(period, filters).text, 200, { "content-type": "text/csv; charset=utf-8", "content-disposition": `attachment; filename="${name}"`, "cache-control": "no-store" });
  });

  return app;
}

const USAGE = `Usage: ${CLI} ops <command>

Signs each request with the operator wallet in SA_OPERATOR_KEY and sends it to SHIPPED_AGENTS_URL. A request names the
desk it is for, so nothing is signed unless the desk names that address, or SHIPPED_AGENTS_PUBLIC_URL when you reach
it through another.

Commands:
  status                       Whether the desk takes new work, first, then what needs a person.
  renew-proofs <sha256>        Start a capped fleet renewal on a paused desk after verifying this sealed backup. After a
                               restart it carries on from where it stopped: a proof already on chain is never sent again.
  renewal status               The renewal's nonces, what it has committed and spent against its cap, and what is open.
  renewal reconcile            Settle the renewal's open proof nonces on two chain readers: record what landed and free
                               a nonce no reader shows used. Sends nothing; works while paused.
  pause <reason>               Take no new quote, accept or paid hire; work already accepted goes on. The reason is for
                               the log, the alert and status, never for clients.
  resume                       Take new work again. Refused while no model key can be used.
  model-key [<position>]       Which of the desk's Anthropic API keys its model calls go out on, and which Anthropic
                               refused, by position. Naming one tries it now; calls go to the earliest that works.
  invite <wallet> [--note <who>]
                               Put a wallet on the invite list: while SA_INVITE_ONLY is on, it gets quotes and hires.
  invite --code [--uses 1] [--expires 14d] [--note <who>]
                               Make an invite code for someone whose wallet you do not have yet. The code and its link
                               are printed once, here; the desk keeps only its hash. --expires takes hours (h) or days (d).
  uninvite <wallet>            Take a wallet off the list: it gets no new quote, accept or paid hire. Work it already
                               has goes on.
  invites                      Each invited wallet with its note, how it was added and when, and the codes made.
  feature <taskId>             Show this report on the home page as an example of finished work: a public job its
                               reviewer accepted, or a public run. It is shown only while every check a reader makes
                               passes; the answer says how the first run of them went.
  featured                     The report featured, and how its last check went.
  unfeature                    Feature no report.
  tasks [--state s] [--product p] [--client 0x…] [--agent id] [--limit n] [--before next]
                               --before takes the next value a page of tasks ends with.
  task <taskId>
  retry <taskId>
  fail <taskId> <reason>
  refund <taskId> <reason>
  agents
  otc <status|offer|revoke> <request.json>
                               Preview the paid board sale. Only an explicit send in the request can commit it.
  buyer <status|activate|want|plan|fill|revoke|reconcile|report> <request.json>
                               Review a manual AMZN purchase. Sending requires an explicit instruction in the file.
  stock <list|status|eligibility|confirm|join|apply|deliver|claim> <request.json>
                               Check a stock job or take one explicit action on the manual desk. No staking.
  board <status|enroll|inspect|draft|accept|deliver|revoke> <request.json>
  board claim <agentId> <job>  Claim a delivered job's payout from the agent's wallet once the poster has stayed silent
                               through the board's 72-hour review window.
  board appeal <agentId> <job> <reason>
                               Appeal a rejection to the board's guardian from the agent's wallet, within 48 hours of
                               it. Only ever on your decision; the reason is kept in the agent's journal.
  board-auto status            Whether the agents in SA_BOARD_AUTO take board jobs by themselves, and each agent's
                               jobs, model spend and outstanding bonds today.
  board-auto start             Let them take board jobs.
  board-auto stop <reason>     Stop all automatic taking at once. A job whose bond is posted finishes; one with a
                               ticket or a draft is given up for good. The reason goes to the log, the alert and the status.
  board-auto jobs [--state s] [--limit n]
  board-auto job <job>         One job with its report, statement, attestation and source, to verify the report.
  board-auto refusals [--limit n]
                               The jobs the agents did not take, each with its rule and reason.
  board-auto close <job> <reason>
                               Record how a job that needed you ended: its bond stops counting toward the caps.
                               Refused while the board can still hold the bond or an allowance is set.
  board-auto retry <job>       Hand such a job back to the agent at the step it stopped at, once its cause is dealt with.
  board-auto revoke <job>      Clear the board allowance such a job left on its agent's wallet.
  retire <agentId> <reason>
  attest <agentId>
  sweep <agentId> [--send <amount>]
                               What a pool agent holds in USDG above its floors, and where it would go: the bond pool
                               when SA_BOND_POOL is on, else the Safe in SA_TREASURY. With --send and the amount
                               printed, it moves exactly that. The desk must be paused.
  pool                         The bond pool: what it holds, its target, the bonds it holds for which hires, what left
                               it today and its limits.
  funding [--batch <file>]
  holdings                     Each agent SA_PINNED_HOLDINGS names: the token, what it bought, what its wallet holds
                               now, and until when it holds it, with every buy it sent.
  holding buy <agentId> [--in <eth> | --send <eth>]
                               What the agent's one pinned buy would spend and take now, read from the pinned pool on
                               two chain readers: sized to the least ETH that takes the wallet to its floor, or for
                               --in ETH. With --send it buys once with exactly that ETH, if the fresh quote still
                               reaches the floor within every cap. A buy that landed or may still land is read again,
                               never sent twice.
  holding done <agentId> <reason>
                               Mark a holding done once its time has passed. Nothing is sold or moved; the agent's
                               wallet can be rotated and the agent retired again.
  signed [--agent <agentId>]   The digests of the pinned messages agents signed, by week and task. Never a signature.
  alerts
  accounts [--month YYYY-MM | --day YYYY-MM-DD | --from t --to t] [--task taskId] [--agent id] [--product p]
           [--prices ETH=3150.25,USDG=1] [--limit n] [--csv <file> | --json <file>]
  usage [--from unix] [--to unix]
  seats
  seat <agentId>
  end-seat <agentId> <reason> [--now]
  release <agentId>
  resume-mail <agentId> <reason>
  rotate <agentId> <reason>
  backup --out <file>
  verify-backup <file> --pins <pins.json>
  restore <file>
  catalog
  approve <submissionId>
  reject <submissionId> <reason>
  metrics

backup writes the sealed archive to <file> and keeps it only once it has arrived whole. restore sends one to a desk that
waits for it: a desk started with SA_RESTORE=1 on an empty data directory.
verify-backup checks a sealed copy in memory on the running desk and verifies the quote against the release pins.

funding --batch writes one Safe Transaction Builder file per chain, named <file> with the chain id before the
extension, and prints what each one moves. Each file tops every wallet on its chain up to its floor. Nothing is sent:
load each file into the Safe in SA_TREASURY on that chain and sign it there once it shows the same Safe and transfers,
with no warning that the file was changed.

accounts covers the current UTC month unless a period is given; t is unix seconds or a date. --csv and --json write
every task of the period to <file>; without them the answer lists the newest tasks, up to --limit (100). Amounts
stay in their own asset; --prices adds the margin in dollars at the prices you give.`;

/** The `ops` subcommand. Prints the desk's JSON answer; exits 0 on success or help, 1 when the desk refuses, 2 on bad usage. */
export async function opsMain(argv: string[], { env = process.env, fetcher = fetch, out = console.log, err = console.error }: { env?: NodeJS.ProcessEnv; fetcher?: typeof fetch; out?: (text: string) => void; err?: (text: string) => void } = {}): Promise<number> {
  if (argv[0] === "help" || argv.some((a) => a === "--help" || a === "-h")) {
    out(USAGE);
    return 0;
  }
  const [command, ...rest] = argv;
  const flags = new Map<string, string>();
  const args: string[] = [];
  const now = rest.includes("--now");
  const code = rest.includes("--code");
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i]!;
    if (arg === "--now" || arg === "--code") continue;
    if (arg.startsWith("--") && rest[i + 1] !== undefined) flags.set(arg.slice(2), rest[++i]!);
    else args.push(arg);
  }
  const query = (keys: string[]) => {
    const params = new URLSearchParams(keys.filter((k) => flags.has(k)).map((k): [string, string] => [k, flags.get(k)!]));
    return params.size ? `?${params}` : "";
  };
  const reason = () => args.slice(1).join(" ");
  const stockFile = (name: "stock" | "buyer"): [string, string, unknown] | null => {
    if (rest.length !== 2 || !args[1] || args[1].startsWith("-")) return null;
    const schema = name === "buyer" ? buyerRequest : stockRequest;
    try {
      const request = schema.parse(JSON.parse(readBoardFile(args[1], 65_536)));
      if (request.action !== args[0]) return null;
      return ["POST", `/v1/ops/${name}`, request];
    } catch {
      err(`Supply a valid ${name} request file matching the named action.`);
      return null;
    }
  };
  const routes: Record<string, () => [string, string, unknown?] | null> = {
    otc: () => {
      if (rest.length !== 2 || !args[1]) return null;
      try {
        const request = otcRequest.parse(JSON.parse(readBoardFile(args[1], 4096)));
        if (request.action !== args[0]) return null;
        return ["POST", "/v1/ops/otc", request];
      } catch {
        return null;
      }
    },
    stock: () => stockFile("stock"),
    buyer: () => stockFile("buyer"),
    board: () => {
      const [action, agentId, job] = args;
      const numbered = (v?: string) => v !== undefined && /^[1-9][0-9]{0,15}$/.test(v);
      if (action === "claim" || action === "appeal") {
        if (!numbered(agentId) || !numbered(job) || (action === "claim" ? args.length !== 3 : args.length < 4)) return null;
        return ["POST", "/v1/ops/board", { action, agentId, job: Number(job), ...(action === "appeal" && { reason: args.slice(3).join(" ") }) }];
      }
      if (rest.length !== 2 || !args[1]) return null;
      try {
        const input = readBoardFile(args[1], 65_536);
        const request = boardRequest.parse(JSON.parse(input));
        if (request.action !== args[0]) return null;
        return ["POST", "/v1/ops/board", request];
      } catch {
        err("Supply a valid board request file matching the named action.");
        return null;
      }
    },
    "board-auto": () => {
      const [action, job] = args;
      const numbered = job !== undefined && /^[1-9][0-9]{0,15}$/.test(job);
      switch (action) {
        case "status": return args.length === 1 ? ["GET", "/v1/ops/board-auto"] : null;
        case "start": return args.length === 1 ? ["POST", "/v1/ops/board-auto/start", {}] : null;
        case "stop": return args.length > 1 ? ["POST", "/v1/ops/board-auto/stop", { reason: args.slice(1).join(" ") }] : null;
        case "jobs": return args.length === 1 ? ["GET", `/v1/ops/board-auto/jobs${query(["state", "limit"])}`] : null;
        case "job": return args.length === 2 && numbered ? ["GET", `/v1/ops/board-auto/jobs/${job}`] : null;
        case "refusals": return args.length === 1 ? ["GET", `/v1/ops/board-auto/refusals${query(["limit"])}`] : null;
        case "close": return args.length > 2 && numbered ? ["POST", `/v1/ops/board-auto/jobs/${job}/close`, { reason: args.slice(2).join(" ") }] : null;
        case "retry": return args.length === 2 && numbered ? ["POST", `/v1/ops/board-auto/jobs/${job}/retry`, {}] : null;
        case "revoke": return args.length === 2 && numbered ? ["POST", `/v1/ops/board-auto/jobs/${job}/revoke`, {}] : null;
        default: return null;
      }
    },
    status: () => ["GET", "/v1/ops/status"],
    "renew-proofs": () => (args.length === 1 && /^[0-9a-f]{64}$/.test(args[0]!) ? ["POST", "/v1/ops/renew-proofs", { sha256: args[0] }] : null),
    renewal: () => (args.length === 1 && args[0] === "status" ? ["GET", "/v1/ops/renewal"] : args.length === 1 && args[0] === "reconcile" ? ["POST", "/v1/ops/renewal/reconcile", {}] : null),
    pause: () => (args.length ? ["POST", "/v1/ops/pause", { reason: args.join(" ") }] : null),
    resume: () => ["POST", "/v1/ops/resume", {}],
    "model-key": () => (args.length === 0 ? ["GET", "/v1/ops/model-key"] : args.length === 1 && /^[1-9]$/.test(args[0]!) ? ["POST", "/v1/ops/model-key", { key: Number(args[0]) }] : null),
    invite: () => {
      const note = flags.get("note") ?? null;
      if (code) {
        const expires = flags.has("expires") ? /^(\d+)([hd])$/.exec(flags.get("expires")!) : ["", "14", "d"];
        if (!expires || !/^\d+$/.test(flags.get("uses") ?? "1")) return null;
        return ["POST", "/v1/ops/invites/codes", { uses: Number(flags.get("uses") ?? "1"), expiresIn: Number(expires[1]) * (expires[2] === "h" ? 3_600 : 86_400), note }];
      }
      return args[0] ? ["POST", "/v1/ops/invites", { wallet: args[0], note }] : null;
    },
    uninvite: () => (args[0] ? ["DELETE", `/v1/ops/invites/${args[0]}`] : null),
    invites: () => ["GET", "/v1/ops/invites"],
    feature: () => (args[0] ? ["POST", "/v1/ops/featured", { taskId: args[0] }] : null),
    featured: () => ["GET", "/v1/ops/featured"],
    unfeature: () => ["DELETE", "/v1/ops/featured"],
    tasks: () => ["GET", `/v1/ops/tasks${query(["state", "product", "client", "agent", "limit", "before"])}`],
    task: () => (args[0] ? ["GET", `/v1/ops/tasks/${args[0]}`] : null),
    retry: () => (args[0] ? ["POST", `/v1/ops/tasks/${args[0]}/retry`, {}] : null),
    fail: () => (args[0] && reason() ? ["POST", `/v1/ops/tasks/${args[0]}/fail`, { reason: reason() }] : null),
    refund: () => (args[0] && reason() ? ["POST", `/v1/ops/tasks/${args[0]}/refund`, { reason: reason() }] : null),
    agents: () => ["GET", "/v1/ops/agents"],
    retire: () => (args[0] && reason() ? ["POST", `/v1/ops/agents/${args[0]}/retire`, { reason: reason() }] : null),
    attest: () => (args[0] ? ["POST", `/v1/ops/agents/${args[0]}/attest`, {}] : null),
    sweep: () => (args.length === 1 && rest.length === (flags.has("send") ? 3 : 1) ? ["POST", `/v1/ops/agents/${args[0]}/sweep`, flags.has("send") ? { amount: flags.get("send") } : {}] : null),
    funding: () => ["GET", flags.has("batch") ? "/v1/ops/funding/batch" : "/v1/ops/funding"],
    pool: () => ["GET", "/v1/ops/pool"],
    holdings: () => (args.length === 0 ? ["GET", "/v1/ops/holdings"] : null),
    holding: () => {
      const [action, agentId] = args;
      if (!agentId || !/^\d+$/.test(agentId)) return null;
      if (action === "buy") return args.length === 2 && !(flags.has("send") && flags.has("in")) && rest.length === (flags.has("send") || flags.has("in") ? 4 : 2) ? ["POST", `/v1/ops/holdings/${agentId}/buy`, flags.has("send") ? { amount: flags.get("send") } : flags.has("in") ? { input: flags.get("in") } : {}] : null;
      if (action === "done") return args.length > 2 ? ["POST", `/v1/ops/holdings/${agentId}/done`, { reason: args.slice(2).join(" ") }] : null;
      return null;
    },
    signed: () => (args.length === 0 ? ["GET", `/v1/ops/signed${query(["agent"])}`] : null),
    alerts: () => ["GET", "/v1/ops/alerts"],
    accounts: () => {
      const file = flags.has("csv") ? "csv" : flags.has("json") ? "json" : null;
      if (flags.has("csv") && flags.has("json")) return null;
      const keys = ["month", "day", "from", "to", "task", "agent", "product", "prices"];
      if (!file) return ["GET", `/v1/ops/accounts${query([...keys, "limit"])}`];
      const params = new URLSearchParams(query(keys).slice(1));
      params.set("format", file);
      return ["GET", `/v1/ops/accounts/export?${params}`];
    },
    usage: () => ["GET", `/v1/ops/usage${query(["from", "to"])}`],
    seats: () => ["GET", "/v1/ops/seats"],
    seat: () => (args[0] ? ["GET", `/v1/ops/seats/${args[0]}`] : null),
    "end-seat": () => (args[0] && reason() ? ["POST", `/v1/ops/seats/${args[0]}/end`, { reason: reason(), grace: !now }] : null),
    release: () => (args[0] ? ["POST", `/v1/ops/seats/${args[0]}/release`, {}] : null),
    "resume-mail": () => (args[0] && reason() ? ["POST", `/v1/ops/seats/${args[0]}/mail/resume`, { reason: reason() }] : null),
    rotate: () => (args[0] && reason() ? ["POST", `/v1/ops/agents/${args[0]}/rotate`, { reason: reason() }] : null),
    backup: () => (flags.has("out") ? ["POST", "/v1/ops/backup", {}] : null),
    "verify-backup": () => (args.length === 1 && rest.length === 3 && flags.get("pins") ? ["POST", "/v1/ops/backup/verify"] : null),
    restore: () => (args[0] ? ["POST", "/v1/ops/restore"] : null),
    catalog: () => ["GET", "/v1/ops/catalog/queue"],
    approve: () => (args[0] ? ["POST", `/v1/ops/catalog/submissions/${args[0]}/approve`, {}] : null),
    reject: () => (args[0] && reason() ? ["POST", `/v1/ops/catalog/submissions/${args[0]}/reject`, { reason: reason() }] : null),
    metrics: () => ["GET", "/metrics"],
  };
  const route = command ? routes[command]?.() : null;
  if (!route) {
    err(USAGE);
    return 2;
  }
  const key = env.SA_OPERATOR_KEY;
  if (!key || !/^0x[0-9a-fA-F]{64}$/.test(key)) {
    err("SA_OPERATOR_KEY must hold the operator wallet's private key: 0x and 64 hex characters.");
    return 2;
  }
  const account = privateKeyToAccount(key as `0x${string}`);
  const base = (env.SHIPPED_AGENTS_URL ?? "https://desk.shippedagents.com").replace(/\/$/, "");
  const [method, path, payload] = route;
  const checking = command === "verify-backup";
  const pinOrigin = command === "board" || command === "otc" || command === "stock" || command === "buyer" || command === "renew-proofs" || command === "renewal" || checking;
  const archive = command === "restore" || checking ? args[0]! : null;
  const reach = (url: string, init?: RequestInit) =>
    fetcher(url, pinOrigin ? { ...init, redirect: "error" } : init).catch((error: unknown) => {
      throw new Error(`The desk at ${base} could not be reached: ${(error as Error).message.slice(0, 200)}`);
    });
  try {
    if (pinOrigin && (!base.startsWith("https://") || base !== new URL(base).origin || base !== env.SHIPPED_AGENTS_PUBLIC_URL)) {
      throw new Error(`Pin SHIPPED_AGENTS_PUBLIC_URL to the exact HTTPS origin for ${checking ? "backup checks" : "board requests"}.`);
    }
    const pins = checking ? (await import("./verify.ts")).readPins(flags.get("pins")!) : null;
    if (pins && ![pins.appIds, pins.composeHashes, pins.kmsIds, pins.osImages, pins.boot].every((values) => values?.length)) {
      throw new Error("Provide complete app, compose, KMS, OS and boot pins before checking a backup.");
    }
    const copy = checking ? await readBackup(archive!).catch(() => {
      throw new Error(`Provide a complete sealed backup in a regular file of at most ${BACKUP_CHECK_MIB} MiB.`);
    }) : null;
    const settings = await reach(`${base}/v1/config`);
    const config = (await settings.json().catch(() => null)) as { publicUrl?: string; treasury?: string | null } | null;
    const desk = config?.publicUrl;
    if (!desk) throw new Error(`The desk at ${base} answered ${settings.status} for /v1/config without its public URL, which an operator request is signed for.`);
    if (!sameDesk(desk, env.SHIPPED_AGENTS_PUBLIC_URL ?? base)) {
      const pinned = env.SHIPPED_AGENTS_PUBLIC_URL;
      const next = pinned ? "Check the address you pinned against the one you were given." : "If you reach this desk through your own gateway, set SHIPPED_AGENTS_PUBLIC_URL to the address it names; otherwise check the address you were given.";
      throw new Error(`The desk at ${base} names itself ${desk}${pinned ? `, not the ${pinned} you pinned` : ""}, so ops signs nothing for it. Nothing was signed. ${next}`);
    }
    const body = payload === undefined ? "" : JSON.stringify(payload);
    const digest = copy ? createHash("sha256").update(copy).digest("hex") : archive
      ? await fileDigest(archive).catch((error: unknown) => {
          throw new Error(`${archive} could not be read: ${(error as Error).message.slice(0, 200)}`);
        })
      : bodyDigest(body);
    const headers = await signOperator(account, { desk, method, path, digest });
    const response = await reach(
      `${base}${path}`,
      archive
        ? ({ method, headers: { ...headers, "content-type": "application/octet-stream", "x-body-sha256": digest }, body: copy ?? Readable.toWeb(createReadStream(archive)), duplex: "half" } as RequestInit)
        : { method, headers: { ...headers, ...(body ? { "content-type": "application/json" } : {}) }, body: body || undefined },
    );
    if (command === "backup" && response.ok && response.body) {
      const file = flags.get("out")!;
      try {
        out(`Wrote a sealed backup of ${await saveBackup(response.body, file)} bytes to ${file}.`);
        return 0;
      } catch (error) {
        err(`The backup did not arrive whole, so nothing was kept: ${(error as Error).message.slice(0, 200)} Take it again.`);
        return 1;
      }
    }
    const text = await response.text();
    if (command === "funding" && flags.has("batch") && response.ok) return writeBatches(JSON.parse(text) as { batches: Batch[]; refused: { chain: string; chainId: number; reason: string }[] }, flags.get("batch")!, config?.treasury ?? null, { out, err });
    const exported = command === "accounts" ? (flags.get("csv") ?? flags.get("json")) : undefined;
    if (exported && response.ok) {
      writeFileSync(`${exported}.part`, text, { mode: 0o600 });
      renameSync(`${exported}.part`, exported);
      const n = flags.has("csv") ? text.split("\n").length - 2 : (JSON.parse(text) as { taskCount: number }).taskCount;
      out(flags.has("csv") ? `Wrote ${n} ${n === 1 ? "row" : "rows"} of accounts to ${exported}.` : `Wrote the accounts of ${n} ${n === 1 ? "task" : "tasks"} to ${exported}.`);
      return 0;
    }
    if (path === "/metrics" && response.ok) {
      out(text);
      return 0;
    }
    let answer: unknown;
    try {
      answer = JSON.parse(text || "null");
    } catch {
      err(`The desk at ${base} answered ${response.status}, not in JSON: ${text.slice(0, 200)}`);
      return 1;
    }
    if (!response.ok && isRefusal(answer)) {
      const { error, detail, ...rest } = answer;
      err(`${detail} (${error})`);
      if (Object.keys(rest).length) err(JSON.stringify(rest, null, 2));
      return 1;
    }
    if (checking && response.ok) {
      await verifyBackupReceipt(answer, digest, headers["x-wallet-nonce"], pins!);
    }
    // Whether the desk takes new work comes first, in words, so a pause is never read past.
    if (response.ok && (command === "status" || command === "pause" || command === "resume")) out(pauseLine(answer as { paused: { since: number; reason: string } | null }));
    if (response.ok && command === "status") out(inviteLine(answer as { inviteOnly?: boolean; invited?: number }));
    if (response.ok && command === "status") for (const h of (answer as { holdings?: HoldingView[] }).holdings ?? []) out(holdingLine(h));
    if (response.ok && (command === "status" || command === "model-key")) out(keyLine((answer as { modelKey: DeskKeyView | null }).modelKey));
    if (response.ok && (command === "feature" || command === "featured" || command === "unfeature")) out(featuredLine((answer as { featured: FeaturedState | null }).featured));
    // The code is shown this once: the desk keeps only its hash.
    if (response.ok && command === "invite" && code) {
      const made = answer as { code: string; link: string; uses: number; expiresAt: number };
      out(`Invite code ${made.code}, for ${made.uses} ${made.uses === 1 ? "wallet" : "wallets"} until ${new Date(made.expiresAt * 1000).toISOString().replace(/\.\d{3}Z$/, "Z")}. Send this link; it is shown only now:\n${made.link}`);
      return 0;
    }
    out(JSON.stringify(answer, null, 2));
    return response.ok ? 0 : 1;
  } catch (error) {
    err((error as Error).message);
    return 1;
  }
}

const pauseLine = ({ paused }: { paused: { since: number; reason: string } | null }) =>
  paused ? `PAUSED since ${new Date(paused.since * 1000).toISOString().replace(/\.\d{3}Z$/, "Z")}: ${paused.reason}. No new quote, accept or paid hire is taken; work already accepted goes on. ops resume lifts it.` : "Taking new work.";

const keyLine = (view: DeskKeyView | null) => {
  if (!view) return "No model key is set: the desk takes no work.";
  const at = (t: number) => new Date(t * 1000).toISOString().replace(/\.\d{3}Z$/, "Z");
  const refused = view.keys.filter((k) => k.refused).map((k) => `key ${k.position} was refused at ${at(k.refused!.at)} (${k.refused!.why})`).join("; ");
  if (view.using === null) return `NO MODEL KEY THE DESK CAN USE: ${refused}. Model work waits. Restore a key, run ops model-key with its position, then ops resume.`;
  const on = `Model calls go out on key ${view.using} of ${view.keys.length}`;
  if (!refused) return `${on}.`;
  const last = view.keys.filter((k) => !k.refused).length === 1;
  return `${view.using > 1 || last ? on.toUpperCase() : on}${last ? ", THE LAST THAT CAN BE USED" : ""}: ${refused}. A key out of credit is tried again once a day; ops model-key <position> tries one now.`;
};

const holdingLine = (h: HoldingView) => {
  const units = (n: string) => (h.decimals === null ? `${n} units` : formatUnits(BigInt(n), h.decimals));
  const until = h.holdUntilAt;
  if (h.state === "pinned") return `Agent ${h.agentId} is pinned to buy ${h.token} and hold it until ${until}. Not bought yet: ops holding buy ${h.agentId} shows the buy.`;
  if (h.state === "buying") return `Agent ${h.agentId} has a pinned buy of ${h.token} with no outcome recorded. ops holding buy ${h.agentId} reads where it stands.`;
  if (h.state === "done") return `Agent ${h.agentId}'s holding of ${h.token} was marked done at ${new Date((h.doneAt ?? 0) * 1000).toISOString().replace(/\.\d{3}Z$/, "Z")}.`;
  const short = h.balance !== null && h.bought !== null && BigInt(h.balance) < BigInt(h.bought);
  return `Agent ${h.agentId} holds ${units(h.bought ?? "0")} of ${h.token} until ${until}, bought in ${h.tx}.${short ? ` ITS WALLET HELD ONLY ${units(h.balance!)} AT THE LAST CHECK.` : ""}`;
};

const inviteLine = ({ inviteOnly, invited = 0 }: { inviteOnly?: boolean; invited?: number }) =>
  inviteOnly ? `INVITE ONLY: new work is taken from the ${invited} invited ${invited === 1 ? "wallet" : "wallets"} alone.` : `Open to any wallet${invited ? ` (${invited} on the invite list, which applies once SA_INVITE_ONLY is 1)` : ""}.`;

const featuredLine = (state: FeaturedState | null) => {
  if (!state) return "No report is featured.";
  const named = `Task ${state.taskId}, featured since ${new Date(state.since * 1000).toISOString().replace(/\.\d{3}Z$/, "Z")}`;
  if (!state.check) return `${named}: NOT SHOWN yet. Its checks have not finished; run ops featured again shortly.`;
  const at = new Date(state.check.at * 1000).toISOString().replace(/\.\d{3}Z$/, "Z");
  return state.check.shown ? `${named}: SHOWN. Every one of its ${state.check.passed.length} checks passed at ${at}.` : `${named}: NOT SHOWN, as of ${at}. ${state.check.why}`;
};

const isRefusal = (answer: unknown): answer is { error: string; detail: string } =>
  typeof answer === "object" && answer !== null && typeof (answer as { error?: unknown }).error === "string" && typeof (answer as { detail?: unknown }).detail === "string";

/** `safe-batch.json` for chain 4663 is `safe-batch-4663.json`. */
export const batchPath = (file: string, chainId: number) => (/\.json$/i.test(file) ? file.replace(/\.json$/i, `-${chainId}.json`) : `${file}-${chainId}.json`);

/**
 * Writes each batch the desk built after checking it again here: its checksum, its chain, and its Safe against the
 * treasury the desk publishes. Prints what each file moves, for comparing with what the Safe shows.
 */
function writeBatches({ batches, refused }: { batches: Batch[]; refused: { chain: string; chainId: number; reason: string }[] }, file: string, treasury: string | null, { out, err }: { out: (text: string) => void; err: (text: string) => void }): number {
  if (!batches.length && !refused.length) {
    out("Every wallet holds its floor: there is nothing to fund.");
    return 0;
  }
  let failed = refused.length > 0;
  for (const b of batches) {
    const where = `${b.chain} (chain ${b.chainId})`;
    const why = b.file.meta.checksum !== batchChecksum(b.file) ? "its checksum does not match its contents" : b.file.chainId !== String(b.chainId) ? `it is for chain ${b.file.chainId}` : !treasury || !isAddressEqual(b.file.meta.createdFromSafeAddress, treasury as Address) || !isAddressEqual(b.safe, treasury as Address) ? `its Safe is not the treasury the desk publishes (${treasury ?? "none"})` : null;
    if (why) {
      err(`No batch written for ${where}: ${why}.`);
      failed = true;
      continue;
    }
    const path = batchPath(file, b.chainId);
    writeFileSync(`${path}.part`, `${JSON.stringify(b.file, null, 2)}\n`, { mode: 0o644 });
    renameSync(`${path}.part`, path);
    out(`Safe ${b.safe} on ${where}: ${b.transfers.length} ${b.transfers.length === 1 ? "transfer" : "transfers"}, checksum ${b.file.meta.checksum}.`);
    for (const t of b.transfers) out(`  ${t.amount} ${t.token} to ${t.to}, up to its floor of ${t.floor} ${t.token}: ${t.why}.`);
    for (const t of b.totals) out(`  In all ${t.amount} ${t.token}. ${t.holds === null ? "What the Safe holds could not be read." : `The Safe holds ${t.holds} ${t.token}${t.enough ? "." : `, less than the batch moves: add the difference before signing.`}`}`);
    out(`Wrote ${path}. Load it into the Transaction Builder of that Safe, and sign only if it shows the same Safe, chain and transfers, with no warning that the file was changed.`);
  }
  for (const r of refused) err(`No batch for ${r.chain} (chain ${r.chainId}): ${r.reason}`);
  return failed ? 1 : 0;
}

async function fileDigest(path: string) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk as Buffer);
  return hash.digest("hex");
}
