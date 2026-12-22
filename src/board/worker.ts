import { lstatSync } from "node:fs";
import { join } from "node:path";
import { isAddressEqual, keccak256, stringToBytes, zeroAddress, zeroHash, type Address, type Hash } from "viem";
import { z } from "zod";
import type { Agent, AgentPool } from "../agents.ts";
import { CHAIN_ID, type Chains } from "../chain.ts";
import type { Config } from "../config.ts";
import type { Enclave } from "../enclave.ts";
import { DeskError } from "../errors.ts";
import { boardKeeps, boardWalletFloor } from "../funding.ts";
import type { Books } from "../ledger.ts";
import { claudeMessages, type MessagesApi } from "../model.ts";
import type { Pause } from "../pause.ts";
import { writeAtomic } from "../seal.ts";
import { LIVE, type Store } from "../store.ts";
import { board, boardChain, boardIdentity, boardSettings, dedicatedBoard, requireBoard, zeniReader, type BoardChain, type BoardIdentity, type BoardSettings, type Call, type Operation } from "./chain.ts";
import { zeniJob, zeniTerms } from "./contract.ts";
import { zeniBrief } from "./zeni-source.ts";
import { readBoardState } from "./file.ts";
import { boardFleet, type BoardFleet } from "./fleet.ts";
import { createGateway, type Gateway } from "./gateway.ts";
import { refusedSend, SETTLED, takeStep, type Step, type StepTx } from "./settle.ts";
import { ReportDeclined, ReportRefused, reportExtra, reportReserve, screenBrief, screenExtra, screenReserve, validateReportInput, writeReport } from "./write.ts";

const digest = (text: string) => keccak256(stringToBytes(text));
const hash = z.string().regex(/^0x[0-9a-f]{64}$/);
const job = z.int().positive();
/** Which pool agent a request is for, when the board is open to the pool. */
const agent = { agentId: z.string().regex(/^[1-9]\d{0,15}$/).optional() };
export const boardRequest = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("status"), ...agent }),
  z.strictObject({ action: z.literal("enroll"), ...agent }),
  z.strictObject({ action: z.literal("revoke"), wallet: z.string().regex(/^0x[0-9a-fA-F]{40}$/), ...agent }),
  z.strictObject({ action: z.literal("inspect"), job, ...agent }),
  z.strictObject({ action: z.literal("draft"), job, paramsHash: hash, source: z.string().max(12_000), ...agent }),
  z.strictObject({ action: z.enum(["accept", "deliver"]), job, reviewHash: hash, ...agent }),
  z.strictObject({ action: z.literal("claim"), job, agentId: agent.agentId.unwrap() }),
  z.strictObject({ action: z.literal("appeal"), job, reason: z.string().trim().min(3).max(500), agentId: agent.agentId.unwrap() }),
]);
type Request = z.infer<typeof boardRequest>;
type Report = {
  text: string;
  statement: {
    chainId: number; board: string; job: number; poster: string; houseFunded: boolean; agentId: number; wallet: string;
    measurement: Hash; evidenceHash: Hash; paramsHash: Hash; deadline: number;
    sourceHash: Hash; reportHash: Hash; model: string; costNanos: number;
  } & (typeof zeniTerms | { format: "shipped-agents/board/v1"; rewardMicro: number; bondMicro: number; feeMicro: number; totalMicro: number });
  reviewHash: Hash;
  proof: Awaited<ReturnType<Enclave["attest"]>>;
};

interface Journal {
  enrolled?: number;
  reservation?: { job: number; paramsHash: Hash; modelNanos: number };
  report?: Report;
  transactions: (StepTx & { operation: Operation })[];
  uploaded?: { hash: Hash; confirmed: boolean };
  /** The agent's earlier jobs, kept once nothing of the agent's was at stake on them any more. */
  done?: {
    job: number; status: number; reportHash: Hash | null; transactions: Journal["transactions"];
    /** The reference the writer declined the job with: the same request is not paid for again. */
    declined?: Hash;
    /** What the model screen found the job asks for when it refused it: the job is not screened again. */
    refused?: string;
    /** What the model calls on the job cost. */
    modelNanos?: number;
  }[];
}

type Context = { config: Config; enclave: Enclave; pool: AgentPool; store: Store; pause: Pause; books?: Books; messages?: MessagesApi };
export type BoardWorker = {
  agentId: string;
  run: (request: Request) => Promise<object>;
  canResume?: (funded: () => Promise<boolean>) => Promise<boolean>;
  /** Whether this agent holds a board identity, so its wallet must not change. */
  holds?: (agentId: string) => boolean;
  /** Read the sealed names once for the whole funding pass, including interrupted enrollments. */
  assigned?: () => ReadonlySet<string>;
};
/** A pool agent's own board journal when the board is open to the pool, and the time it first signed in under an earlier release. */
type Own = { path: string; verifyZeni: (source: string) => Promise<string>; enrolled?: number; wait?: (seconds: number) => Promise<void> };

export function boardFloor(config: Config) {
  const floor = boardWalletFloor(config);
  const dedicated = dedicatedBoard(config.env ?? process.env);
  return dedicated && dedicated.reserve > floor.bondFloor ? { ...floor, bondFloor: dedicated.reserve } : floor;
}

export function openBoard(ctx: Context, chains: Chains): BoardWorker | undefined {
  const { config, pool, enclave } = ctx;
  const raw = (config.env ?? process.env).SA_REPORT_BOARD;
  if (raw === undefined) return;
  const pooled = boardFleet(raw);
  if (pooled) return fleetWorker(ctx, chains, pooled);
  const s = boardSettings(raw);
  if ("mode" in s) return enrollmentWorker(ctx, s, boardIdentity(chains, pool, s, enclave.composeHash), createGateway(s).login);
  const chain = boardChain(chains, pool, s, enclave.composeHash, boardFloor(config));
  return boardWorker(ctx, s, chain, createGateway(s), ctx.messages ?? claudeMessages(config));
}

const boundNames = z.record(z.string().regex(/^[1-9]\d{0,15}$/), z.string());

/** Names belong to the board, not to its terms: a later release may change the reward, gas or names and keep them. */
function namesFile(config: Config, at: { origin: string; site: string }) {
  return { path: join(config.dataDir, "board-names.sealed"), label: "board/names/v1/" + digest(JSON.stringify({ origin: at.origin, site: at.site })) };
}

/** The names pool agents signed in under on the board at `at`, by agent. */
function sealedNames({ config, enclave }: Pick<Context, "config" | "enclave">, at: { origin: string; site: string }): Record<string, string> {
  const { path, label } = namesFile(config, at);
  const sealed = readBoardState(path);
  return sealed === null ? {} : boundNames.parse(JSON.parse(enclave.sealer.open(sealed, label).toString()));
}

/** A pool agent's journal is bound to its board identity, so a later release may change the terms and still read it. */
const journalLabel = (s: { agentId: number; wallet: Address; name: string; origin: string; site: string }) =>
  "board/agent/v1/" + digest(JSON.stringify({ chainId: CHAIN_ID, board, agentId: s.agentId, wallet: s.wallet, name: s.name, origin: s.origin, site: s.site }));

/**
 * The board open to every pool agent of the desk, beside its desk work. Each agent has its own journal and signs in
 * under the first free name of the settings; that name stays with it. Requests name the agent they are for.
 */
export function fleetWorker(ctx: Context, chains: Chains, f: BoardFleet, make: {
  chain?: (s: BoardSettings, floor: () => ReturnType<typeof boardKeeps>) => BoardChain; gateway?: (s: BoardSettings) => Gateway; api?: MessagesApi; now?: () => number;
  wait?: (seconds: number) => Promise<void>;
} = {}): BoardWorker {
  const { config, enclave, pool, books, store } = ctx;
  requireBoard(!config.dev && config.operators.length === 1 && config.paused && config.chainId === CHAIN_ID
    && enclave.mode === "tdx" && enclave.composeHash !== zeroHash && !dedicatedBoard(config.env ?? process.env) && !pool.dedicated,
    "The board needs a single operator and a measured desk without a dedicated board agent.");
  requireBoard(books, "The board open to the pool reads the agents' ledgers.");
  // An agent keeps back only the bonds its accepted desk jobs wait for, or what the bond pool leaves it, read at each check.
  const reserve = (agentId: string) => () => boardKeeps(config, store, books, agentId);
  for (const address of [f.poster, board, ...f.signedIn.map((a) => a.wallet)]) {
    requireBoard(config.blockedWallets && config.blocked && ![...config.blockedWallets, ...config.blocked].some((w) => isAddressEqual(w, address)),
      "Check the board wallet policy.");
  }
  const { names: _names, signedIn: _signedIn, ...terms } = f;
  const { path, label } = namesFile(config, f);
  const earlier = new Map(f.signedIn.map((a) => [String(a.agentId), a]));
  function bound(): Record<string, string> {
    return { ...sealedNames(ctx, f), ...Object.fromEntries([...earlier].map(([id, a]) => [id, a.name])) };
  }
  const api = make.api ?? ctx.messages ?? claudeMessages(config);
  const workers = new Map<string, BoardWorker>();

  function workerFor(agentId: string, name: string) {
    const agent = pool.get(agentId);
    requireBoard(agent && agent.id === BigInt(agentId) && agent.row.kind === "pool" && agent.row.status !== "retired",
      "Name a pool agent of this desk.");
    const known = earlier.get(agentId);
    requireBoard(!known || isAddressEqual(known.wallet, agent.account.address), "The agent's wallet differs from the one that signed in.");
    const s = boardSettings(JSON.stringify({ ...terms, agentId: Number(agentId), wallet: agent.account.address, name, reservedOnly: false }));
    requireBoard(!("mode" in s), "Check the board settings.");
    const floor = reserve(agentId);
    const chain = make.chain?.(s, floor) ?? boardChain(chains, pool, s, enclave.composeHash, floor);
    return boardWorker(ctx, s, chain, make.gateway?.(s) ?? createGateway(s), api, make.now, {
      path: join(config.dataDir, `board-${agentId}.sealed`), enrolled: known?.enrolled, wait: make.wait,
      verifyZeni: (source) => zeniBrief(source, chains),
    });
  }

  function summary(agentId: string, status: Record<string, unknown> | null) {
    const agent = pool.get(agentId);
    if (!status) return { agentId, wallet: agent?.account.address ?? null, name: null, enrolled: null };
    const { enrolled, verified, allowance, reservation, transactions, paymentConfirmed } = status as Record<string, unknown>;
    const settings = status.settings as BoardSettings;
    return { agentId, wallet: settings.wallet, name: settings.name, enrolled, verified, allowance, reservation: reservation ?? null,
      transactions: Array.isArray(transactions) ? transactions.length : 0, paymentConfirmed };
  }

  let enrolling = false;
  async function run(req: Request): Promise<object> {
    const names = bound();
    if (req.action === "status" && req.agentId === undefined) {
      const ids = pool.all().filter((a) => a.row.kind === "pool" && a.row.status !== "retired").map((a) => String(a.id));
      const agents = [];
      for (const id of ids) agents.push(summary(id, names[id] ? await (workers.get(id) ?? workerFor(id, names[id])).run({ action: "status" }) as Record<string, unknown> : null));
      return { names: f.names, free: f.names.filter((n) => !Object.values(names).includes(n)), agents };
    }
    requireBoard(req.agentId !== undefined, "Name the agent this board request is for: add agentId.");
    const id = req.agentId;
    const name = names[id];
    if (name) {
      let worker = workers.get(id);
      if (!worker) workers.set(id, worker = workerFor(id, name));
      return worker.run(req);
    }
    if (req.action === "status") return summary(id, null);
    requireBoard(req.action === "enroll", "This agent has not signed in on the board. Enroll it first.");
    requireBoard(!enrolling, "Another board sign-in is in progress.");
    enrolling = true;
    try {
      const next = f.names.find((n) => !Object.values(names).includes(n));
      requireBoard(next, "Every board name is taken.");
      const worker = workerFor(id, next);
      // The name is kept before Tokyo hears it, so a sign-in cut short is tried again under the same name.
      const own = readBoardState(path);
      const saved = own === null ? {} : boundNames.parse(JSON.parse(enclave.sealer.open(own, label).toString()));
      writeAtomic(path, enclave.sealer.seal(Buffer.from(JSON.stringify({ ...saved, [id]: next })), label));
      workers.set(id, worker);
      return { ...await worker.run(req), name: next };
    } finally {
      enrolling = false;
    }
  }

  return {
    agentId: "pool",
    async run(req) {
      try {
        return await run(boardRequest.parse(req));
      } catch (error) {
        if (error instanceof DeskError) throw error;
        throw new DeskError(409, "board_hold", "Board operation stopped. Check status and any outstanding allowance before proceeding.");
      }
    },
    holds: (agentId) => bound()[agentId] !== undefined,
    assigned: () => new Set(Object.keys(bound())),
    // Board jobs run beside desk work and may take days to settle, so a held job does not keep the desk paused. A
    // sign-in or other board operation under way, an unreadable journal or an allowance not yet spent does.
    async canResume() {
      requireBoard(!enrolling, "A board sign-in is under way. Resume once it ends.");
      for (const [id, name] of Object.entries(bound())) {
        let worker = workers.get(id);
        if (!worker) workers.set(id, worker = workerFor(id, name));
        const status = await worker.run({ action: "status" }) as { allowance: string; enrollmentError?: string };
        requireBoard(!status.enrollmentError, `Check agent ${id}'s sealed board sign-in time before resuming.`);
        requireBoard(status.allowance === "0", `Agent ${id} has a board allowance outstanding. Finish its accept or revoke it, then resume.`);
      }
      return true;
    },
  };
}

const busyAgents = new Set<string>();

export async function withBoardLock<T>(agentId: string, run: () => Promise<T>): Promise<T> {
  requireBoard(!busyAgents.has(agentId), "Another board operation is in progress.");
  busyAgents.add(agentId);
  try {
    return await run();
  } finally {
    busyAgents.delete(agentId);
  }
}

function exclusive(agentId: string, run: BoardWorker["run"]): BoardWorker {
  return {
    agentId,
    async run(req) {
      requireBoard(req.agentId === undefined || req.agentId === agentId, "This board request is for another agent.");
      try {
        return await withBoardLock(agentId, () => run(boardRequest.parse(req)));
      } catch (error) {
        if (error instanceof DeskError) throw error;
        throw new DeskError(409, "board_hold", "Board operation stopped. Check status and any outstanding allowance before proceeding.");
      }
    },
  };
}

function checkRelease({ config, enclave, pool, store }: Context, s: BoardSettings | BoardIdentity) {
  requireBoard(!config.dev && config.operators.length === 1 && config.inviteOnly && config.paused && config.chainId === CHAIN_ID
    && enclave.mode === "tdx" && enclave.composeHash !== zeroHash,
    "The board needs a single operator and a paused invite-only measured desk.");
  const worker = dedicatedBoard(config.env ?? process.env);
  if (worker || pool.dedicated) {
    requireBoard(worker && !("mode" in s) && s.reservedOnly && worker.agentId === String(s.agentId) && isAddressEqual(worker.wallet, s.wallet)
      && pool.dedicated?.agentId === worker.agentId && isAddressEqual(pool.dedicated.wallet, worker.wallet), "Check the dedicated board assignment.");
    const agent = boardAgent(pool, s);
    requireBoard(agent.row.status === "idle" && !pool.rotating(worker.agentId) && !pool.ready(agent.row)
      && !store.agents.list().some((row) => row.agent_id !== worker.agentId
        && (BigInt(row.agent_id) === agent.id || row.wallet.toLowerCase() === worker.wallet.toLowerCase()))
      && !hasDeskWork(store, worker.agentId), "Finish the board wallet's outstanding desk work or rotation before assigning it.");
  }
  for (const address of [s.wallet, s.board, ...("poster" in s ? [s.poster] : [])]) {
    requireBoard(config.blockedWallets && config.blocked && ![...config.blockedWallets, ...config.blocked].some((w) => isAddressEqual(w, address)),
      "Check the board wallet policy.");
  }
}

function boardAgent(pool: AgentPool, s: BoardSettings | BoardIdentity) {
  const agentId = String(s.agentId);
  const agent = pool.get(agentId);
  requireBoard(agent && agent.id === BigInt(agentId) && isAddressEqual(agent.account.address, s.wallet)
    && agent.row.kind === "pool", "Check the dedicated board wallet.");
  return agent;
}

export function hasDeskWork(store: Store, id: string) {
  return store.tasks.forAgent(id).some((t) => LIVE.includes(t.state)
    || (t.job_id !== null && (t.outcome === null || (t.state === "paid" && t.released_at === null)))
    || (t.state === "failed" && t.parent === null && t.engagement_id !== null && t.engagement_ended_at === null));
}

function idleAgent({ pool, pause, store }: Context, agent: Agent) {
  const ready = pool.dedicated ? pool.boardReady(agent.row) && !pool.ready(agent.row) : pool.ready(agent.row) && pause.state();
  requireBoard(agent.row.status === "idle" && ready && !hasDeskWork(store, String(agent.id)),
    "The board wallet must be ready and idle. Keep the desk paused unless it has a separate worker.");
}

const receiptSchema = z.strictObject({ enrolled: z.int().positive(), claimed: z.boolean() });

function identityReceipt({ config, enclave }: Context, s: BoardSettings | BoardIdentity, now: () => number) {
  const path = join(config.dataDir, "board-identity.sealed");
  const { agentId, wallet, board, name, origin, site, title } = s;
  const label = "board/identity/v1/" + digest(JSON.stringify({ chainId: CHAIN_ID, agentId, wallet, board, name, origin, site, title }));
  return {
    read() {
      const sealed = readBoardState(path);
      if (sealed === null) return null;
      const receipt = receiptSchema.parse(JSON.parse(enclave.sealer.open(sealed, label).toString()));
      requireBoard(!receipt.claimed && receipt.enrolled <= now(), "Check the enrollment receipt and its terms journal.");
      return receipt.enrolled;
    },
    save(enrolled: number, claimed: boolean) {
      const row = receiptSchema.parse({ enrolled, claimed });
      writeAtomic(path, enclave.sealer.seal(Buffer.from(JSON.stringify(row)), label));
    },
  };
}

export function enrollmentWorker(ctx: Context, s: BoardIdentity, chain: ReturnType<typeof boardIdentity>, login: Gateway["login"],
  now = () => Math.floor(Date.now() / 1000)): BoardWorker {
  checkRelease(ctx, s);
  const agentId = String(s.agentId);
  const receipt = identityReceipt(ctx, s, now);
  return exclusive(agentId, async (req) => {
    requireBoard(req.action === "status" || req.action === "enroll", "This release permits only board status and enrollment.");
    requireBoard(!lstatSync(join(ctx.config.dataDir, "board.sealed"), { throwIfNoEntry: false }), "An existing board journal needs its original release.");
    const agent = boardAgent(ctx.pool, s);
    await chain.checkChain();
    let enrolled = receipt.read();
    const verified = await chain.identity(agent).then(() => true, () => false);
    if (req.action === "enroll") {
      requireBoard(verified, "Check the board wallet and measured runtime.");
      idleAgent(ctx, agent);
      if (enrolled === null) {
        await login({ wallet: s.wallet, agentId: agent.id, name: s.name, sign: (message) => agent.account.signMessage({ message }) });
        enrolled = now();
        receipt.save(enrolled, false);
      }
    }
    return { mode: s.mode, agentId, wallet: s.wallet, name: s.name, verified, enrolled };
  });
}

/** A claim, or an appeal with its reason, as the operator's route has checked it. */
type StepRequest = { action: Step; agentId: string; job: number; reason?: string };
/** What a claim or an appeal needs of the board and the agent's wallet. */
export type StepChain = Pick<BoardChain, "receipt" | "standing" | "agreed" | "send">;

/** A claim or an appeal on the job in a pool agent's journal, from the agent's wallet. */
function stepOn(journal: Journal, persist: () => void, agent: Agent, wallet: Address, chain: StepChain, req: StepRequest, now: () => number) {
  const report = journal.report;
  requireBoard(journal.reservation?.job === req.job && report?.statement.job === req.job, "This agent's journal holds no report for that job.");
  return takeStep({
    step: req.action, job: req.job, reason: req.action === "appeal" ? req.reason : undefined, txs: journal.transactions, persist,
    wallet: { receipt: chain.receipt, standing: chain.standing, send: (call, reserve, record) => chain.send(agent, call, reserve, record) },
    read: chain.agreed, mine: { wallet, reportHash: report.statement.reportHash, now: now() }, clock: now,
  });
}

/**
 * Claims and appeals on jobs pool agents took by hand, once SA_REPORT_BOARD no longer opens the board to the pool. Each
 * agent's journal stays sealed in the data directory under the name it signed in with, which `names` may supply when
 * the desk's sealed list of names lacks it. Only one request per agent runs at a time.
 */
export function poolJournals(ctx: Pick<Context, "config" | "enclave" | "pool">, at: { origin: string; site: string }, chain: (wallet: Address) => StepChain,
  names: Record<string, string> = {}, now = () => Math.floor(Date.now() / 1000)) {
  const { config, enclave, pool } = ctx;
  const busy = new Set<string>();
  return async (req: StepRequest) => {
    const agent = pool.get(req.agentId);
    requireBoard(agent && agent.id === BigInt(req.agentId) && agent.row.kind === "pool", "Name a pool agent of this desk.");
    // Taken before the journal is read, so a second request cannot step on a copy the first is about to change.
    requireBoard(!busy.has(req.agentId), "A board request for this agent is under way.");
    busy.add(req.agentId);
    try {
      const path = join(config.dataDir, `board-${req.agentId}.sealed`);
      const sealed = readBoardState(path);
      requireBoard(sealed !== null, "No board journal of this agent holds that job.");
      let known: string | undefined;
      try {
        known = sealedNames(ctx, at)[req.agentId];
      } catch {
        // The list of names was sealed for another board: the name from the settings may still open the journal.
      }
      const opened = [...new Set([known, names[req.agentId]])].flatMap((name) => {
        if (name === undefined) return [];
        const label = journalLabel({ agentId: Number(req.agentId), wallet: agent.account.address, name, origin: at.origin, site: at.site });
        try {
          return [{ label, journal: JSON.parse(enclave.sealer.open(sealed, label).toString()) as Journal }];
        } catch {
          // Sealed under another name: the next one may open it.
          return [];
        }
      })[0];
      requireBoard(opened, "The agent's board journal cannot be read on this release. Set SA_REPORT_BOARD as when it took the job to claim or appeal it.");
      const { journal, label } = opened;
      const persist = () => writeAtomic(path, enclave.sealer.seal(Buffer.from(JSON.stringify(journal)), label));
      return await stepOn(journal, persist, agent, agent.account.address, chain(agent.account.address), req, now);
    } finally {
      busy.delete(req.agentId);
    }
  };
}

export function boardWorker(ctx: Context, s: BoardSettings, chain: BoardChain,
  gateway: Gateway, api: MessagesApi, now = () => Math.floor(Date.now() / 1000), own?: Own): BoardWorker {
  if (!own) checkRelease(ctx, s);
  const { config, enclave, pool } = ctx;
  const agentId = String(s.agentId);
  const model = config.model.name;
  const reserve = reportReserve(model);
  requireBoard(config.model.apiKey && reserve <= BigInt(s.modelNanos), "Board work needs one metered report in budget.");
  const path = own?.path ?? join(config.dataDir, "board.sealed");
  const label = own ? journalLabel(s) : "board/" + digest(JSON.stringify(s));
  function read(): Journal | null {
    const sealed = readBoardState(path);
    if (sealed === null) return null;
    return JSON.parse(enclave.sealer.open(sealed, label).toString());
  }
  const save = (journal: Journal) => writeAtomic(path, enclave.sealer.seal(Buffer.from(JSON.stringify(journal)), label));
  const bondMicro = s.rewardMicro / 20;
  const receipt = own ? null : identityReceipt(ctx, s, now);
  const ready = (agent: Agent) => own
    ? requireBoard(agent.row.status !== "retired" && pool.ready(agent.row), "The board wallet must be a registered pool agent with evidence for this release.")
    : idleAgent(ctx, agent);

  async function run(req: Request) {
    const existing = read();
    const journal: Journal = existing ?? { transactions: [] };
    const enrolled = journal.enrolled ?? null;
    const invalidTime = enrolled !== null && (!Number.isSafeInteger(enrolled) || enrolled <= 0 || enrolled > now());
    const agent = boardAgent(pool, s);
    await chain.checkChain();
    if (req.action === "status") {
      const zeniAllowance = zeniReader(s) ? await chain.allowance(zeniJob.id) : 0n;
      const row = journal.reservation ? await chain.job(journal.reservation.job).catch(() => null) : null;
      const verified = await chain.identity(agent).then(() => true, () => false);
      const paymentConfirmed = verified && !!row && row.status === 3 && row.worker === s.wallet
        && row.paramsHash === journal.report?.statement.paramsHash && row.deliverable === journal.report?.statement.reportHash;
      return {
        ...journal, enrolled, row, verified, paymentConfirmed, allowance: String(zeniAllowance || await chain.allowance()),
        ...(zeniAllowance > 0n && { allowanceToken: zeniJob.token }),
        settings: s, model, reserve: Number(screenReserve() + reserve),
        ...(invalidTime && { enrollmentError: "Check the sealed enrollment time." }),
      };
    }

    async function send(call: Call) {
      const tx: Journal["transactions"][number] = { operation: call.operation, wei: "0", at: now() };
      try {
        await chain.send(agent!, call, (wei) => {
          const used = journal.transactions.reduce((sum, item) => sum + BigInt(item.wei), 0n);
          const limit = BigInt(s.gasWei);
          const keep = call.operation === "approve" ? limit * 2n / 3n : call.operation === "accept" ? limit / 3n : 0n;
          requireBoard(wei > 0n && used + wei + keep <= limit, "The board gas budget is too low for this transaction.");
          tx.wei = String(wei);
          journal.transactions.push(tx);
          save(journal);
        }, (hash, nonce) => {
          Object.assign(tx, { hash, nonce, at: now() });
          save(journal);
        });
      } catch (error) {
        if (refusedSend(error, tx)) save(journal);
        throw error;
      }
    }

    if (req.action === "revoke") {
      const job = zeniReader(s) && await chain.allowance(zeniJob.id) > 0n ? zeniJob.id : undefined;
      requireBoard(req.wallet === s.wallet && await chain.allowance(job) > 0n, "Check the wallet and outstanding board allowance.");
      await send({ operation: "revoke", job });
      requireBoard(await chain.allowance(job) === 0n, "Verify outstanding allowance.");
      return { revoked: true, transactions: journal.transactions };
    }

    if (req.action === "claim" || req.action === "appeal") return await stepOn(journal, () => save(journal), agent, s.wallet, chain, req, now);

    requireBoard(!invalidTime, "Check the sealed enrollment time.");
    ready(agent);
    const evidenceHash = await chain.identity(agent);
    const login = () => gateway.login({ wallet: s.wallet, agentId: agent.id, name: s.name, sign: (message) => agent.account.signMessage({ message }) });
    if (req.action === "enroll") {
      if (enrolled === null && receipt) {
        // An existing journal always wins, including after an interrupted or failed job.
        const original = existing ? null : receipt.read();
        if (original === null) await login();
        journal.enrolled = original ?? now();
        save(journal);
        if (original !== null) receipt.save(original, true);
      } else if (enrolled === null) {
        // An agent that signed in under an earlier release keeps that time: Tokyo counts its day from it.
        if (own?.enrolled === undefined) await login();
        journal.enrolled = own?.enrolled ?? now();
        save(journal);
      }
      return { agentId, wallet: s.wallet, enrolled: journal.enrolled };
    }

    const report = journal.report;
    if ("reviewHash" in req) {
      requireBoard(report && req.reviewHash === report.reviewHash && req.job === report.statement.job
        && report.reviewHash === digest(JSON.stringify(report.statement)) && report.statement.reportHash === digest(report.text),
        "Review the complete report and approve its exact digest.");
    }

    const zeni = req.job === zeniJob.id;
    if (zeni) {
      requireBoard(own && zeniReader(s), "Only the approved Reader may take this ZENI assignment.");
      requireBoard(config.blockedWallets && config.blocked && ![...config.blockedWallets, ...config.blocked]
        .some(w => isAddressEqual(w, zeniJob.token)), "Check the ZENI token policy.");
    }
    const bond = zeni ? zeniJob.bond : BigInt(bondMicro);
    const row = await chain.job(req.job);
    const same = () => report && (report.statement.format === zeniTerms.format) === zeni && report.statement.paramsHash === row.paramsHash && report.statement.deadline === row.deadline
      && report.statement.measurement === enclave.composeHash;
    requireBoard(!row.paused && row.deliverable === zeroHash, "The board is paused or work was already delivered.");
    if (req.action === "deliver") {
      requireBoard(report && same() && row.status === 1 && row.worker === s.wallet && row.locked === String(bond)
        && row.deadline > now() + 120 && await chain.allowance(req.job) === 0n, "Check acceptance, bond, allowance and time left.");
      const reportHash = report.statement.reportHash;
      const previous = journal.transactions.findLast((t) => t.operation === "deliver" && t.hash && !t.refused);
      requireBoard(!previous?.hash || await chain.reverted(previous.hash), "Check the existing delivery on chain.");
      if (!journal.uploaded) {
        const session = await login();
        requireBoard(row.deadline > now() + 120, "Time ran out before upload.");
        const upload = await session.report(req.job, report.text);
        requireBoard(upload.hash === reportHash, "The upload digest differs.");
        journal.uploaded = upload;
        save(journal);
      }
      requireBoard(journal.uploaded.hash === reportHash && row.deadline > now() + 60, "Check the upload and deadline.");
      await send({ operation: "deliver", job: req.job, reportHash });
      const result = await chain.job(req.job);
      requireBoard(result.worker === s.wallet && [2, 3].includes(result.status) && result.deliverable === reportHash, "Delivery has not been confirmed.");
      return { row: result, paymentConfirmed: result.status === 3, transactions: journal.transactions };
    }

    requireBoard(row.termsMatch, "The board fee or bond changed.");
    requireBoard(row.status === 0 && row.worker === zeroAddress && row.locked === "0" && row.deadline > now() + 1800,
      "Only open reports with at least half an hour left qualify.");
    if (req.action === "draft") await chain.funded(req.job);
    const info = await gateway.job(req.job);
    requireBoard(!info.reservedFor || info.reservedFor === s.name, "The job is reserved for another agent.");
    if (s.reservedOnly || zeni) {
      requireBoard(info.reservedFor === s.name && info.reservedUntil && info.reservedUntil > now() + 120,
        "Check the reservation name and remaining time.");
      if (s.reservedOnly) requireBoard(row.deadline > now() + 48 * 3600, "A reserved report needs more than 48 hours left.");
    }
    requireBoard(info.paramsHash === row.paramsHash && info.deadline === row.deadline && info.reward === (zeni ? zeniJob.reward : BigInt(s.rewardMicro)),
      "The published brief and the on-chain job differ.");
    const fields = JSON.parse(info.params) as Record<string, string>;
    if (req.action === "inspect") return { row, untrusted: fields, enrolled, settings: s, ...(zeni && { terms: zeniTerms }), model, reserve: Number(screenReserve() + reserve) };
    requireBoard(enrolled !== null, "Confirm board enrollment before drafting or accepting work.");
    if (s.reservedOnly || zeni) {
      requireBoard(row.created >= enrolled && row.created <= now(), "Check the reserved job posting time against enrollment.");
    }

    if (req.action === "draft") {
      if (own && journal.reservation && await finished(journal)) {
        const last = await chain.job(journal.reservation.job);
        journal.done = [...journal.done ?? [], { job: journal.reservation.job, status: last.status, reportHash: journal.report?.statement.reportHash ?? null, transactions: journal.transactions }];
        delete journal.reservation;
        delete journal.report;
        delete journal.uploaded;
        journal.transactions = [];
        save(journal);
      }
      requireBoard(!journal.reservation && req.paramsHash === row.paramsHash, "Check the brief hash and the one-report reservation.");
      const brief = zeni ? await own!.verifyZeni(req.source) : [fields.t, fields.d, fields.brief, fields.s].filter(Boolean).join("\n");
      validateReportInput(brief, req.source);
      requireBoard(!journal.done?.some((d) => d.job === req.job && d.declined === digest(req.source)), "The writer declined this job with this reference. Supply another reference.");
      requireBoard(!journal.done?.some((d) => d.job === req.job && d.refused), "The model screen refused this job for this agent before.");
      const screen = screenReserve(screenExtra(brief));
      const held = reportReserve(model, reportExtra(brief, req.source));
      requireBoard(screen + held <= BigInt(s.modelNanos), "This brief and reference need a larger model reserve than modelNanos. Shorten the reference.");
      const verdict = await screenBrief({ brief, api, budgetNanos: screen, wait: own?.wait, busyFor: 60 }).catch(() => null);
      if (!verdict) throw new DeskError(409, "board_hold", "The model screen gave no clear answer, so the job is not claimed. Draft it again later.");
      if (!verdict.allowed) {
        journal.done = [...journal.done ?? [], { job: req.job, status: row.status, reportHash: null, transactions: [], refused: verdict.asks, modelNanos: Number(verdict.costNanos) }];
        save(journal);
      }
      if (!verdict.allowed) throw new DeskError(409, "board_hold", `The model screen found the job asks for more than writing (${verdict.asks}), so the job is not claimed.`);
      journal.reservation = { job: req.job, paramsHash: row.paramsHash, modelNanos: Number(held + verdict.costNanos) };
      save(journal);
      let written: Awaited<ReturnType<typeof writeReport>>;
      try {
        written = await writeReport({ brief, source: req.source, api, model, budgetNanos: held, wait: own?.wait });
      } catch (error) {
        if (error instanceof ReportDeclined) {
          // No report exists and nothing of the agent's is at stake, so it is free for its next job.
          journal.done = [...journal.done ?? [], {
            job: req.job, status: row.status, reportHash: null, transactions: [], declined: digest(req.source), modelNanos: Number(verdict.costNanos + error.costNanos),
          }];
          delete journal.reservation;
          save(journal);
          throw new DeskError(409, "board_hold", `${error.message} The model spend counts. The job is not claimed, and the agent is free for another.`);
        }
        // Refused before it started, nothing was charged: the claim goes, so the draft can be asked for again.
        if (!(error instanceof ReportRefused)) throw error;
        delete journal.reservation;
        save(journal);
        throw new DeskError(409, "board_hold", "The model refused the report request. Nothing was charged and the job is not claimed: draft it again later.");
      }
      const { text, costNanos } = written;
      const subject = {
        chainId: CHAIN_ID, board: s.board, job: req.job, poster: s.poster, houseFunded: row.houseFunded,
        agentId: s.agentId, wallet: s.wallet, measurement: enclave.composeHash, evidenceHash, paramsHash: row.paramsHash, deadline: row.deadline,
      };
      const result = { sourceHash: digest(req.source), reportHash: digest(text), model, costNanos: Number(costNanos) };
      const statement = zeni ? { ...zeniTerms, ...subject, ...result } : {
        format: "shipped-agents/board/v1" as const, ...subject,
        rewardMicro: s.rewardMicro, bondMicro, feeMicro: bondMicro, totalMicro: s.rewardMicro + bondMicro, ...result,
      };
      const reviewHash = digest(JSON.stringify(statement));
      const proof = await enclave.attest(reviewHash);
      requireBoard(proof.type === "tdx" && proof.quote && proof.attestation, "Missing report attestation.");
      journal.report = { text, statement, reviewHash, proof };
      save(journal);
      return journal.report;
    }

    requireBoard(report && same() && row.houseFunded === report.statement.houseFunded && report.statement.evidenceHash === evidenceHash && journal.transactions.length === 0,
      "Check the reviewed runtime and any existing transactions.");
    await chain.funded(req.job);
    const session = await login();
    const ticket = await session.ticket(req.job);
    requireBoard(ticket.deadline > BigInt(now() + 120) && ticket.deadline <= BigInt(row.deadline), "Ticket window too short or invalid.");
    await chain.funded(req.job);
    const reservationCurrent = async () => {
      if (!s.reservedOnly && !zeni) return true;
      const latest = await gateway.job(req.job).catch(() => null);
      return latest?.reservedFor === s.name && latest.reservedUntil === info.reservedUntil
        && (latest.reservedUntil ?? 0) > now() + 120 && latest.deadline === row.deadline
        && (!s.reservedOnly || row.deadline > now() + 48 * 3600) && latest.paramsHash === row.paramsHash && latest.reward === info.reward;
    };
    const jobCurrent = async () => {
      const latest = await chain.job(req.job);
      return !latest.paused && latest.termsMatch && latest.houseFunded === row.houseFunded && latest.paramsHash === row.paramsHash
        && latest.status === 0 && latest.worker === zeroAddress && latest.locked === "0" && latest.deliverable === zeroHash
        && latest.created === row.created && latest.deadline === row.deadline;
    };
    requireBoard(await jobCurrent() && await reservationCurrent() && ticket.deadline > BigInt(now() + 120),
      "Check the job, reservation and ticket before approving the bond.");
    await send({ operation: "approve", job: req.job });
    requireBoard(await chain.allowance(req.job) === bond && ticket.deadline > BigInt(now() + 30),
      "Check the bond allowance and ticket expiry. Revoke any residual approval.");
    requireBoard(await jobCurrent() && await reservationCurrent() && ticket.deadline > BigInt(now() + 30),
      "Terms or reservation changed. Revoke the allowance.");
    await send({ operation: "accept", job: req.job, ticket });
    const result = await chain.job(req.job);
    requireBoard(result.status === 1 && result.worker === s.wallet && result.locked === String(bond)
      && await chain.allowance(req.job) === 0n, "Check acceptance and remaining allowance on chain.");
    return { row: result, transactions: journal.transactions };
  }

  /**
   * Whether a pool agent's job is behind it: nothing of its own is at stake any more, so its next job may be drafted.
   * One it accepted must be settled with no allowance left; a draft never accepted, once the job is no longer open to it.
   */
  async function finished(journal: Journal) {
    if (!journal.reservation || await chain.allowance(journal.reservation.job) !== 0n) return false;
    const row = await chain.job(journal.reservation.job);
    if (row.worker === s.wallet) return SETTLED.includes(row.status);
    return journal.transactions.length > 0 || row.status !== 0 || row.deadline <= now() + 1800;
  }

  const worker = exclusive(agentId, run);
  if (pool.dedicated && !own) {
    const target = () => {
      const agent = boardAgent(pool, s);
      const other = pool.pick("pool");
      if (!pool.boardReady(agent.row) || pool.ready(agent.row) || hasDeskWork(ctx.store, agentId)
        || !other || other.id === agent.id || isAddressEqual(other.account.address, s.wallet) || !pool.ready(other.row)) return null;
      return `${other.id}:${other.account.address}`;
    };
    worker.canResume = async (funded) => {
      try {
        const selected = target();
        const journal = read();
        const enrolled = journal?.enrolled;
        if (!selected || !enrolled || !Number.isSafeInteger(enrolled) || enrolled < 1 || enrolled > now()) return false;
        await chain.identity(boardAgent(pool, s));
        if (journal.reservation) {
          const job = await chain.job(journal.reservation.job);
          if (job.paramsHash !== journal.reservation.paramsHash || job.paused || !job.termsMatch) return false;
          if (job.status === 0) await chain.funded();
          else if (job.worker !== s.wallet || ![1, 2, 3].includes(job.status) || await chain.allowance() !== 0n) return false;
        } else await chain.funded();
        return await funded() && selected === target() && JSON.stringify(journal) === JSON.stringify(read());
      } catch {
        throw new DeskError(409, "board_hold", "Verify the board journal, identity, balances and allowance before resuming.");
      }
    };
  }
  return worker;
}
