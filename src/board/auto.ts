import { getAddress, isAddressEqual, keccak256, stringToBytes, zeroAddress, zeroHash, type Address, type Hash, type Hex } from "viem";
import { z } from "zod";
import type { Agent, AgentPool } from "../agents.ts";
import { CHAIN_ID, type Chains } from "../chain.ts";
import { MAX_AGENTS, type Config } from "../config.ts";
import type { Enclave } from "../enclave.ts";
import { DeskError } from "../errors.ts";
import { boardKeeps, deskReserve } from "../funding.ts";
import { shown } from "../hostile.ts";
import type { Books } from "../ledger.ts";
import { scrub, type Logger } from "../log.ts";
import { claudeMessages, type MessagesApi } from "../model.ts";
import type { Pause } from "../pause.ts";
import type { Store } from "../store.ts";
import { board, boardIdentity, boardWallet, requireBoard, type BoardWallet, type Call } from "./chain.ts";
import { boardGateway, type BoardGateway, type BoardJob } from "./gateway.ts";
import { bondOf, chainMatches, inputsOf, lengthProblem, scopeOf, screenRule, screenTerms, screenText, screenWithin, statedLimits, type Refusal, type Rule, type Snapshot } from "./rules.ts";
import { mayLand, refusedSend, SETTLED, takeStep, type Step, type StepResult, type StepTx } from "./settle.ts";
import { readersOf, witness, type Witness } from "./witness.ts";
import { poolJournals } from "./worker.ts";
import { checkExtra, checkReport, checkReserve, ReportDeclined, ReportLost, ReportRefused, reportExtra, reportReserve, screenBrief, screenExtra, screenReserve, writeReport } from "./write.ts";

const positive = z.int().positive();
const address = z.string().regex(/^0x[0-9a-fA-F]{40}$/).transform((v) => getAddress(v)).refine((v) => v !== zeroAddress);
const NAME = /^[A-Za-z0-9 ._-]{3,24}$/;

const schema = z.strictObject({
  origin: z.string(),
  site: z.string(),
  title: z.string(),
  agents: z.array(z.strictObject({ agentId: positive, wallet: address, name: z.string().regex(NAME) })).min(1).max(MAX_AGENTS),
  houseFunded: z.boolean().default(false),
  maxRewardMicro: positive.max(50_000_000).default(5_000_000),
  maxBondMicro: positive.max(2_500_000).default(250_000),
  minHours: z.int().min(1).max(720).default(24),
  jobsPerDay: z.int().min(1).max(4).default(1),
  agentBondMicro: positive.max(25_000_000).default(500_000),
  totalBondMicro: positive.max(125_000_000).default(1_250_000),
  jobModelNanos: positive.max(2_000_000_000).default(500_000_000),
  agentModelNanos: positive.max(20_000_000_000).default(1_000_000_000),
  totalModelNanos: positive.max(100_000_000_000).default(5_000_000_000),
  gasWei: z.string().regex(/^[1-9]\d{0,17}$/).default("100000000000000"),
});
export type AutoSettings = z.infer<typeof schema>;
type Seat = AutoSettings["agents"][number];

/** `SA_BOARD_AUTO` as the desk takes it: every agent once, and each cap no larger than the one above it. */
export function autoSettings(raw: string): AutoSettings {
  const s = schema.parse(JSON.parse(raw));
  const distinct = (values: string[]) => new Set(values).size === values.length;
  requireBoard(distinct(s.agents.map((a) => String(a.agentId))) && distinct(s.agents.map((a) => a.wallet.toLowerCase())) && distinct(s.agents.map((a) => a.name.toLowerCase()))
    && s.agents.every((a) => a.name === a.name.trim()), "Name each board agent once, with its own wallet and name.");
  requireBoard(s.maxBondMicro <= s.agentBondMicro && s.agentBondMicro <= s.totalBondMicro, "Keep maxBondMicro within agentBondMicro, and agentBondMicro within totalBondMicro.");
  requireBoard(s.jobModelNanos <= s.agentModelNanos && s.agentModelNanos <= s.totalModelNanos, "Keep jobModelNanos within agentModelNanos, and agentModelNanos within totalModelNanos.");
  boardGateway({ ...s, board });
  return s;
}

export const STATES = ["claimed", "ticketed", "drafted", "bonding", "accepted", "delivering", "delivered", "paid", "dropped", "held", "closed"] as const;
type State = (typeof STATES)[number];
export const autoJobsQuery = z.strictObject({ state: z.enum(STATES).optional(), limit: z.coerce.number().int().min(1).max(500).optional() });
export const autoRefusalsQuery = z.strictObject({ limit: z.coerce.number().int().min(1).max(1_000).optional() });
/** An agent with a job in one of these takes no other. */
const LIVE: State[] = ["claimed", "ticketed", "drafted", "bonding", "accepted", "delivering"];
/** Problems before the bond give the job up; after it, the job waits for the next pass or for the operator. */
const BEFORE_BOND: State[] = ["claimed", "ticketed", "drafted"];
const ENDED: State[] = ["paid", "dropped", "closed"];
/** States in which a job's bond is still in the agent's wallet. */
const BEFORE_ACCEPT: State[] = ["claimed", "ticketed", "drafted", "bonding"];

type Tx = StepTx & { operation: Call["operation"]; at: number };

interface JobRow {
  job: number;
  agent_id: string;
  wallet: string;
  name: string;
  state: State;
  day: string;
  at: number;
  entered: number;
  updated_at: number;
  poster: string;
  house: number;
  reward: number;
  bond: number;
  deadline: number;
  created: number;
  params: string;
  params_hash: string;
  ticket: string | null;
  report: string | null;
  model_nanos: number;
  /** The most the job's model work may spend, which the caps count from its claim until that work is done. */
  held: number;
  /** The model call under way for the job and its reserve, so a restart counts it at that and never repeats it. */
  calling: "screen" | "draft" | "check" | null;
  calling_nanos: number;
  /** What the job's model calls had cost once the screen passed it, or 0 before it has. */
  screened: number;
  /** Screens whose connection was lost, and when the next one may start. */
  lost: number;
  retry_at: number;
  gas: string;
  uploaded: string | null;
  exposed: number;
  note: string | null;
  delivered_at: number | null;
  settled_at: number | null;
  settled_block: string | null;
  held_from: State | null;
}

interface Report {
  text: string;
  source: string;
  statement: Record<string, unknown> & { job: number; evidenceHash: Hash; reportHash: Hash };
  reviewHash: Hash;
  proof: Awaited<ReturnType<Enclave["attest"]>>;
}

const SCHEMA = `
create table if not exists board_auto_state (id integer primary key check (id = 1), running integer not null, reason text not null, since integer not null);
create table if not exists board_auto_jobs (
  job integer primary key, agent_id text not null, wallet text not null, name text not null, state text not null, day text not null, at integer not null, entered integer not null,
  updated_at integer not null, poster text not null, house integer not null, reward integer not null, bond integer not null,
  deadline integer not null, created integer not null, params text not null, params_hash text not null, ticket text, report text,
  model_nanos integer not null, calling text, gas text not null default '[]', uploaded text, exposed integer not null default 0, note text,
  delivered_at integer, settled_at integer, settled_block text, held_from text,
  lost integer not null default 0, retry_at integer not null default 0,
  screened integer not null default 0, held integer not null default 0, calling_nanos integer not null default 0
);
create index if not exists board_auto_jobs_agent on board_auto_jobs(agent_id, state);
create table if not exists board_auto_model (
  id integer primary key check (id = 1), since integer not null, lost_at integer not null, answered_at integer not null, probed_at integer not null
);
create table if not exists board_auto_spent (day text not null, agent_id text not null, model_nanos integer not null);
create table if not exists board_auto_refusals (
  job integer not null, agent_id text not null, rule text not null, reason text not null, at integer not null, seen integer not null,
  primary key (job, agent_id, rule)
);
`;

/** How often the open jobs are read and delivered ones checked: the board asks for a few calls a minute. */
const SCAN_EVERY = 60;
/** The board lets one wallet hold this many jobs at a time. */
const BOARD_HOLDS = 2;
/** A sign-in is used for an hour, well inside the board's seven days. */
const SESSION_FOR = 3_600;
/** The longest one screen takes: a minute of waiting while the provider refuses it for load, and its timeout. */
const SCREEN_TIME = 150;
/** A new ticket must leave this long for the screen, the draft, the check and the bond. */
const TICKET_MIN = 600 + SCREEN_TIME;
/** A draft starts only with this much of the ticket left. */
const DRAFT_MIN = 300;
/** Seconds before each new screen after one whose connection was lost: five tries span an outage of ten minutes. */
const SCREEN_WAITS = [60, 120, 240, 240];
const SCREEN_TRIES = SCREEN_WAITS.length + 1;
/** While the model does not answer, one screen of this brief every this many seconds tells when it does again. */
const PROBE_EVERY = 300;
const PROBE = "Market report\nSummarise the text in two sentences.";
/** A transaction with no receipt, or a step after the bond that keeps failing, needs a person after this long. */
const STUCK = 900;
/** After this long a delivered job with no decision is the operator's to look at. */
const DECISION = 72 * 3_600;
/** Seconds a model call refused for load waits before the job tries again on a later pass, so one pass never stalls long. */
const BUSY_FOR = 60;
/** Refusals are kept this long after they were last seen. */
const KEEP_REFUSALS = 7 * 86_400;

const TOO_LARGE = "The job's text needs a larger model hold than jobModelNanos allows.";
const dayOf = (t: number) => new Date(t * 1000).toISOString().slice(0, 10);
const digest = (text: string) => keccak256(stringToBytes(text));
const message = (error: unknown) => scrub(((error as Error)?.message ?? String(error)).slice(0, 300));

export interface AutoDeps {
  config: Pick<Config, "dev" | "chainId" | "model" | "blocked" | "blockedWallets">;
  enclave: Pick<Enclave, "mode" | "composeHash" | "attest">;
  pool: Pick<AgentPool, "get" | "ready" | "rotating" | "dedicated">;
  store: Pick<Store, "db" | "tx">;
  pause: Pick<Pause, "state">;
  log: Pick<Logger, "info" | "warn">;
  gateway: Pick<BoardGateway, "open" | "login">;
  witness: Pick<Witness, "job" | "readers">;
  /** The agent's runtime evidence hash, once its wallet and runtime match the registries; throws otherwise. */
  identity: (agent: Agent, seat: Seat) => Promise<Hash>;
  wallet: (address: Address) => Pick<BoardWallet, "allowance" | "receipt" | "standing" | "funded" | "send">;
  /** Claims and appeals on jobs a pool agent took by hand on the pool board, whose journals outlive it. */
  journals?: (req: { action: Step; agentId: string; job: number; reason?: string }) => Promise<StepResult>;
  api: MessagesApi;
  /** Wallets the desk runs: a job they post is never taken. */
  own: () => Address[];
  now?: () => number;
  /** The text rules, held to a time bound in the scan. Tests stand in a slow one. */
  screen?: (job: Pick<BoardJob, "params">) => Refusal | null;
}

export type BoardAlert = { kind: "board_stopped" | "board_cap" | "board_job"; key: string; detail: string; since: number };

/** Whether the store holds automatic board jobs that are not paid, given up or closed. */
function unsettled(db: Store["db"]) {
  return !!db.prepare("select 1 from sqlite_master where type = 'table' and name = 'board_auto_jobs'").get()
    && !!db.prepare(`select 1 from board_auto_jobs where state not in (${ENDED.map((s) => `'${s}'`).join(", ")}) limit 1`).get();
}

/**
 * What each agent's wallet keeps back from board work, read at each check: only the bonds its accepted desk jobs wait
 * for, or with the bond pool on, which sends those bonds as they are posted, one task's purchases (`boardKeeps`).
 */
export function agentFloors(s: AutoSettings, store: Pick<Store, "tasks" | "quotes">, books: Books, config?: Config) {
  const ids = new Map(s.agents.map((a) => [a.wallet.toLowerCase(), String(a.agentId)]));
  return (wallet: Address) => () => {
    const agentId = ids.get(wallet.toLowerCase());
    requireBoard(agentId, "The wallet is not one of the board's agents.");
    return config ? boardKeeps(config, store, books, agentId) : deskReserve(store, books, agentId);
  };
}

/**
 * Pool agents taking report jobs on an outside board by themselves, under `SA_BOARD_AUTO`. Unset, nothing here runs.
 * Taking starts only after `ops board-auto start`, and stops at `ops board-auto stop` or while the desk is paused.
 */
export function openBoardAuto({ config, enclave, pool, store, books, pause, log, messages }: { config: Config; enclave: Enclave; pool: AgentPool; store: Store; books: Books; pause: Pause; log: Logger; messages?: MessagesApi }, chains: Chains) {
  const env = config.env ?? process.env;
  const raw = env.SA_BOARD_AUTO;
  if (raw === undefined) {
    requireBoard(!unsettled(store.db), "Automatic board jobs are still open. Keep SA_BOARD_AUTO set until ops board-auto jobs shows each one paid, dropped or closed.");
    return;
  }
  // Both drive board work from the same pool wallets, and no lock spans the two.
  requireBoard(env.SA_REPORT_BOARD === undefined, "Set SA_BOARD_AUTO or SA_REPORT_BOARD, not both.");
  const s = autoSettings(raw);
  const floor = agentFloors(s, store, books, config);
  const readers = witness(readersOf(chains.urls));
  // The bond only shapes an approval, which a claim or an appeal never sends.
  const stepChain = (wallet: Address) => {
    const w = boardWallet(chains, wallet, floor(wallet));
    return { receipt: w.receipt, standing: w.standing, agreed: readers.job, send: (agent: Agent, call: Call, reserve: (wei: bigint) => void, record: (hash: Hash, nonce: number) => void) => w.send(agent, call, 0n, reserve, record) };
  };
  return boardAuto(s, {
    config, enclave, pool, store, pause, log,
    gateway: boardGateway({ ...s, board }),
    witness: readers,
    identity: (agent, seat) => boardIdentity(chains, pool, seat, enclave.composeHash).identity(agent),
    wallet: (address) => boardWallet(chains, address, floor(address)),
    journals: poolJournals({ config, enclave, pool }, s, stepChain, Object.fromEntries(s.agents.map((a) => [String(a.agentId), a.name]))),
    api: messages ?? claudeMessages(config),
    own: () => [...store.agents.list().map((a) => getAddress(a.wallet)), ...[config.revenueWallet, config.treasury].filter((a): a is Address => a !== null)],
  });
}

export function boardAuto(settings: AutoSettings, deps: AutoDeps) {
  const { config, enclave, pool, store, pause, log, gateway, witness, api, now = () => Math.floor(Date.now() / 1000), screen = screenText } = deps;
  const { db } = store;
  const model = config.model.name;
  const screenCost = screenReserve() * BigInt(SCREEN_TRIES);
  const draftReserve = reportReserve(model);
  const checkCost = checkReserve(model);
  /** What most jobs hold: every try of the screen, a draft and a check, on text that fits each request. */
  const reserve = Number(screenCost + draftReserve + checkCost);
  /**
   * What one job holds for its model work, sized from its text, or null when jobModelNanos cannot cover it. `held` has
   * room for the longest report where jobModelNanos allows it; a check is held to what is left of it either way.
   */
  function holdsOf(job: Pick<BoardJob, "params">) {
    const { brief, source } = inputsOf(job);
    const screen = screenReserve(screenExtra(brief));
    const draft = reportReserve(model, reportExtra(brief, source));
    const before = Number(screen * BigInt(SCREEN_TRIES) + draft);
    if (before + Number(checkReserve(model, checkExtra(brief, source, ""))) > settings.jobModelNanos) return null;
    return { screen, draft, held: Math.min(settings.jobModelNanos, before + Number(checkReserve(model, checkExtra(brief, source)))) };
  }
  requireBoard(!config.dev && config.chainId === CHAIN_ID && enclave.mode === "tdx" && enclave.composeHash !== zeroHash,
    "Automatic board work needs a measured desk on Robinhood Chain.");
  requireBoard(config.model.apiKey && reserve <= settings.jobModelNanos, "jobModelNanos must cover one metered screen, draft and check.");
  for (const seat of settings.agents) {
    requireBoard(!pool.dedicated || (pool.dedicated.agentId !== String(seat.agentId) && !isAddressEqual(pool.dedicated.wallet, seat.wallet)),
      "The dedicated board agent cannot also take jobs automatically.");
  }
  db.exec(SCHEMA);
  // A store from before the model screen lacks these. Its jobs under way count at what most jobs hold.
  const columns = new Set((db.prepare("pragma table_info(board_auto_jobs)").all() as { name: string }[]).map((c) => c.name));
  for (const name of ["screened", "held", "calling_nanos", "lost", "retry_at"]) {
    if (!columns.has(name)) db.exec(`alter table board_auto_jobs add column ${name} integer not null default 0`);
  }
  db.prepare("update board_auto_jobs set held = ? where held = 0 and state in ('claimed', 'ticketed')").run(reserve);
  db.prepare("update board_auto_jobs set calling_nanos = case calling when 'draft' then ? else ? end where calling is not null and calling_nanos = 0").run(Number(draftReserve), Number(checkCost));
  /** Every job is read on two chain hosts. With fewer, nothing runs and an alert says why. */
  const readable = witness.readers >= 2;
  const seats = new Map(settings.agents.map((a) => [String(a.agentId), a]));
  const names = new Map(settings.agents.map((a) => [a.name, a]));
  const blocked = [...(config.blockedWallets ?? []), ...(config.blocked ?? [])];
  const largestBond = Math.min(settings.maxBondMicro, Math.floor(settings.maxRewardMicro / 20));

  const one = <T>(sql: string, ...args: (string | number | null)[]) => db.prepare(sql).get(...args) as T | undefined;
  const all = <T>(sql: string, ...args: (string | number | null)[]) => db.prepare(sql).all(...args) as T[];
  const list = (states: State[]) => states.map((s) => `'${s}'`).join(", ");
  /** A job whose bond counts against the caps: from its claim until it is paid, closed, or given up with no bond out. */
  const COMMITTED = `state not in (${list(ENDED)}) and (exposed = 1 or state in (${list(LIVE)}))`;

  const control = () => one<{ running: number; reason: string; since: number }>("select running, reason, since from board_auto_state where id = 1") ?? null;
  const reach = () => one<{ since: number; lost_at: number; answered_at: number; probed_at: number }>("select since, lost_at, answered_at, probed_at from board_auto_model where id = 1")
    ?? { since: 0, lost_at: 0, answered_at: 0, probed_at: 0 };
  /** Whether the connection to the model was lost and it has not answered since: no new job is taken meanwhile. */
  const unreachable = () => reach().lost_at > reach().answered_at;
  function mark(field: "lost_at" | "answered_at" | "probed_at") {
    const t = now();
    db.prepare("insert into board_auto_model (id, since, lost_at, answered_at, probed_at) values (1, 0, 0, 0, 0) on conflict (id) do nothing").run();
    if (field === "lost_at" && !unreachable()) db.prepare("update board_auto_model set since = ? where id = 1").run(t);
    db.prepare(`update board_auto_model set ${field} = ? where id = 1`).run(t);
  }

  /** Whether agents may take new jobs now: started, not stopped, and the desk not paused. */
  const taking = () => readable && control()?.running === 1 && !pause.state();

  const get = (job: number) => one<JobRow>("select * from board_auto_jobs where job = ?", job);
  function update(job: number, patch: Partial<JobRow>) {
    const keys = Object.keys(patch) as (keyof JobRow)[];
    db.prepare(`update board_auto_jobs set ${keys.map((k) => `${k} = ?`).join(", ")}, updated_at = ? where job = ?`)
      .run(...keys.map((k) => patch[k] as string | number | null), now(), job);
  }
  function move(row: JobRow, state: State, patch: Partial<JobRow> = {}) {
    update(row.job, { ...patch, state, entered: now() });
    log.info(`board-auto: job ${state}`, { job: row.job, agent: row.agent_id });
  }

  function refuse(job: number, agentId: string, rule: Rule, reason: string) {
    const at = now();
    const fresh = store.tx(() => {
      const known = one("select 1 from board_auto_refusals where job = ? and agent_id = ? and rule = ?", job, agentId, rule);
      db.prepare("insert into board_auto_refusals (job, agent_id, rule, reason, at, seen) values (?, ?, ?, ?, ?, ?) on conflict (job, agent_id, rule) do update set reason = excluded.reason, seen = excluded.seen")
        .run(job, agentId, rule, reason, at, at);
      return !known;
    });
    if (fresh) log.info("board-auto: refused a job", { job, agent: agentId || null, rule, reason });
  }
  /** The job's model spend, with a call that never returned counted at its full reserve. */
  const spent = (row: JobRow) => row.model_nanos + (row.calling ? row.calling_nanos : 0);
  function drop(row: JobRow, rule: Rule, reason: string) {
    move(row, "dropped", { exposed: 0, model_nanos: spent(get(row.job)!), calling: null, note: `${rule}: ${reason}` });
    refuse(row.job, row.agent_id, rule, reason);
  }
  /** Gives an agent's claim back before anything was spent, so another agent may try the job. */
  function release(row: JobRow, rule: Rule, reason: string) {
    db.prepare("delete from board_auto_jobs where job = ? and state = 'claimed'").run(row.job);
    refuse(row.job, scopeOf(rule) === "agent" ? row.agent_id : "", rule, reason);
  }
  function hold(row: JobRow, reason: string) {
    update(row.job, { state: "held", held_from: row.state, entered: now(), note: reason });
    log.warn("board-auto: job needs the operator", { job: row.job, agent: row.agent_id, reason });
  }

  // A slow text is read once more before it counts: its second pass in a row moves `seen` past `at`.
  const known = (job: number) => !!get(job)
    || all<{ rule: Rule; at: number; seen: number }>("select rule, at, seen from board_auto_refusals where job = ? and agent_id = ''", job).some((r) => scopeOf(r.rule) === "job" && (r.rule !== "slow" || r.seen > r.at));

  function usage(agentId?: string) {
    const today = dayOf(now());
    const who = agentId === undefined ? "" : " and agent_id = ?";
    const args = agentId === undefined ? [] : [agentId];
    const sum = (sql: string, ...more: (string | number)[]) => Number(one<{ n: number | null }>(sql, ...more)?.n ?? 0);
    return {
      jobs: sum(`select count(*) as n from board_auto_jobs where day = ? and state != 'dropped'${who}`, today, ...args),
      // A job before its model work is done counts at all it may spend; a job given back, and a check that the model
      // answers again, at what they spent.
      modelNanos: sum(`select sum(case when state in ('claimed', 'ticketed') then max(model_nanos, held) else model_nanos end) as n from board_auto_jobs where day = ?${who}`, today, ...args)
        + sum(`select sum(model_nanos) as n from board_auto_spent where day = ?${who}`, today, ...args),
      bondMicro: sum(`select sum(bond) as n from board_auto_jobs where ${COMMITTED}${who}`, ...args),
      bonded: sum(`select count(*) as n from board_auto_jobs where ${COMMITTED}${who}`, ...args),
      busy: agentId !== undefined && !!one(`select 1 from board_auto_jobs where agent_id = ? and state in (${list(LIVE)})`, agentId),
    };
  }

  /** Why this agent cannot take a job with this bond and model hold now, or null. Only reads the store, so a claim can repeat it. */
  function capped(agentId: string, bond: number, held: number): string | null {
    const mine = usage(agentId);
    const total = usage();
    if (mine.busy) return "has a board job in flight";
    if (mine.bonded >= BOARD_HOLDS) return `holds ${BOARD_HOLDS} board jobs, the most the board lets one wallet hold`;
    if (mine.jobs >= settings.jobsPerDay) return `took its ${settings.jobsPerDay} board ${settings.jobsPerDay === 1 ? "job" : "jobs"} today`;
    if (mine.modelNanos + held > settings.agentModelNanos) return "reached its daily model cap";
    if (total.modelNanos + held > settings.totalModelNanos) return "would pass the daily model cap for all agents";
    if (mine.bondMicro + bond > settings.agentBondMicro) return "reached its cap on outstanding bonds";
    if (total.bondMicro + bond > settings.totalBondMicro) return "would pass the cap on outstanding bonds for all agents";
    return null;
  }

  /** The pool agent behind a setting's entry, or why it is not one the board may use. */
  function agentOf(seat: Seat): { agent: Agent } | { why: string } {
    const agent = pool.get(String(seat.agentId));
    if (!agent || agent.id !== BigInt(seat.agentId) || agent.row.kind !== "pool" || agent.row.status === "retired") return { why: "is not a registered pool agent" };
    if (!isAddressEqual(agent.account.address, seat.wallet)) return { why: "has a wallet other than the setting names" };
    if (pool.rotating(String(seat.agentId)) || !pool.ready(agent.row)) return { why: "is not ready: its evidence or wallet rotation is unfinished" };
    return { agent };
  }

  /** Why the agent may not take or bond a job now, or null. */
  function unready(agentId: string): string | null {
    const seat = seats.get(agentId);
    if (!seat) return "is no longer in SA_BOARD_AUTO";
    const found = agentOf(seat);
    return "why" in found ? found.why : null;
  }
  /** The pool agent a job was taken with, while it still has that wallet: the one that finishes the job, listed and ready or not. */
  function holderOf(row: JobRow): Agent | null {
    const agent = pool.get(row.agent_id);
    return agent && agent.id === BigInt(row.agent_id) && isAddressEqual(agent.account.address, row.wallet as Address) ? agent : null;
  }

  const sessions = new Map<string, { at: number; session: Awaited<ReturnType<BoardGateway["login"]>> }>();
  async function sessionOf(row: JobRow, agent: Agent) {
    const cached = sessions.get(row.agent_id);
    if (cached && now() - cached.at < SESSION_FOR) return cached.session;
    const session = await gateway.login({ wallet: row.wallet as Address, agentId: BigInt(row.agent_id), name: row.name, sign: (text) => agent.account.signMessage({ message: text }) });
    sessions.set(row.agent_id, { at: now(), session });
    return session;
  }

  const ticketOf = (row: JobRow) => {
    const t = JSON.parse(row.ticket!) as { deadline: string; signature: Hex };
    return { deadline: BigInt(t.deadline), signature: t.signature };
  };
  const reportOf = (row: JobRow) => JSON.parse(row.report!) as Report;
  const txsOf = (row: JobRow) => JSON.parse(row.gas) as Tx[];
  const listingOf = (row: JobRow) => ({ reward: BigInt(row.reward), deadline: row.deadline, paramsHash: row.params_hash as Hash });
  const sameJob = (row: JobRow, at: Snapshot) => !chainMatches(listingOf(row), at) && isAddressEqual(at.poster, row.poster as Address)
    && at.houseFunded === !!row.house && at.created === row.created && at.bondBps === 500n && at.feeBps === 500n;

  /**
   * Sends one transaction for the job within its gas budget, keeping room for the steps after it. The journal holds the
   * transaction before it is signed and its hash before it is broadcast. An operator's revoke is not held to the budget.
   */
  async function send(row: JobRow, agent: Agent, call: Call, { budget = true } = {}) {
    // The journal as stored now: the row passed in may predate a transaction sent earlier in this step.
    const txs = txsOf(get(row.job)!);
    const tx: Tx = { operation: call.operation, wei: "0", at: now() };
    const limit = BigInt(settings.gasWei);
    const persist = () => update(row.job, { gas: JSON.stringify(txs) });
    try {
      await deps.wallet(row.wallet as Address).send(agent, call, BigInt(row.bond), (wei) => {
        const used = txs.reduce((sum, t) => sum + BigInt(t.wei), 0n);
        const keep = call.operation === "approve" ? limit * 2n / 3n : call.operation === "accept" ? limit / 3n : 0n;
        requireBoard(wei > 0n && (!budget || used + wei + keep <= limit), "The board gas budget is too low for this transaction.");
        tx.wei = String(wei);
        txs.push(tx);
        persist();
      }, (hash, nonce) => {
        Object.assign(tx, { hash, nonce, at: now() });
        persist();
      });
    } catch (error) {
      if (refusedSend(error, tx)) persist();
      throw error;
    }
  }

  /** The last transaction sent for this job that no later block holds yet and that can still land, or null. */
  async function pending(row: JobRow) {
    const wallet = deps.wallet(row.wallet as Address);
    const last = txsOf(row).findLast((t) => t.hash && !t.refused);
    if (!last?.hash || await wallet.receipt(last.hash) !== null) return null;
    return await mayLand(last, wallet, now()) ? last : null;
  }
  function waiting(row: JobRow, tx: Tx) {
    if (now() - tx.at > STUCK) hold(row, `The ${tx.operation} transaction ${tx.hash} has no receipt after 15 minutes. Check it before anything else is sent from this wallet.`);
  }

  /** The first transaction of this kind for the job that a later block holds as a success, or null. */
  async function succeeded(row: JobRow, wallet: Pick<BoardWallet, "receipt">, operation: Call["operation"]) {
    for (const t of txsOf(row)) if (t.operation === operation && t.hash && await wallet.receipt(t.hash) === "success") return t;
    return null;
  }
  /** A transaction went through and the chain readers do not show it yet: wait, and hand it over after a while. */
  function lagging(row: JobRow, tx: Tx, reason: string) {
    if (now() - tx.at > STUCK) hold(row, reason);
  }

  /** Where a job stands once it is past the bond and delivered: paid, still waiting, or the operator's. */
  async function settle(row: JobRow) {
    const at = await witness.job(row.job);
    const hash = row.report ? reportOf(row).statement.reportHash : null;
    if (at.status === 3 && isAddressEqual(at.worker, row.wallet as Address) && at.deliverable === hash) {
      return move(row, "paid", { settled_at: now(), settled_block: String(at.block), note: null });
    }
    if (row.state === "delivered" && at.status === 7) {
      hold(row, `The poster rejected the report. To appeal, run ops board appeal ${row.agent_id} ${row.job} <reason> within 48 hours of the rejection; otherwise it stands.`);
    } else if (row.state === "delivered" && at.status !== 2) {
      hold(row, `The job is at status ${at.status} after delivery: rejected, disputed, expired or settled another way. The operator handles it.`);
    }
  }

  /**
   * One model call for the job. It is marked on the job before it starts and its cost added when it ends, so a restart
   * in between counts it at its reserve instead of calling again. A failed call counts at its reserve too, apart from one
   * the provider refused, for load or for the desk's credit, which never started and cost nothing.
   */
  async function metered<T extends { costNanos: bigint }>(row: JobRow, calling: "screen" | "draft" | "check", reserveNanos: bigint, call: () => Promise<T>) {
    update(row.job, { calling, calling_nanos: Number(reserveNanos) });
    const result = await call().catch((error: unknown) => (error instanceof Error ? error : new Error(String(error))));
    const cost = result instanceof ReportRefused ? 0n : result instanceof ReportDeclined ? result.costNanos : result instanceof Error ? reserveNanos : result.costNanos;
    db.prepare("update board_auto_jobs set model_nanos = model_nanos + ?, calling = null, updated_at = ? where job = ?").run(Number(cost), now(), row.job);
    if (!(result instanceof Error) || result instanceof ReportDeclined) mark("answered_at");
    return result;
  }

  /**
   * A job whose screens lost the model, given back to the board: its spend stays on the day's caps, and it is taken
   * again once the model answers.
   */
  function giveBack(row: JobRow, reason: string) {
    const nanos = spent(get(row.job)!);
    store.tx(() => {
      db.prepare("insert into board_auto_spent (day, agent_id, model_nanos) values (?, ?, ?)").run(row.day, row.agent_id, nanos);
      db.prepare("delete from board_auto_jobs where job = ?").run(row.job);
    });
    refuse(row.job, "", "lost", reason);
  }

  /**
   * A screen whose connection was lost, or that a restart cut off. It counts at its hold, and the job keeps its ticket
   * and waits for the next try.
   */
  function lostScreen(job: number) {
    mark("lost_at");
    const row = get(job)!;
    const lost = row.lost + 1;
    if (lost === SCREEN_TRIES) return giveBack(row, `The connection to the model was lost on all ${SCREEN_TRIES} tries of the screen. Their holds count, and the job is taken again once the model answers.`);
    const retry = now() + SCREEN_WAITS[row.lost]!;
    update(job, {
      model_nanos: spent(row), calling: null, lost, retry_at: retry,
      note: `The connection to the model was lost during the screen, try ${lost} of ${SCREEN_TRIES}. Its hold counts. The job keeps its ticket and tries again at ${new Date(retry * 1000).toISOString().slice(11, 16)} UTC.`,
    });
    log.warn("board-auto: lost the model during a screen", { job, agent: row.agent_id, lost, of: SCREEN_TRIES });
  }

  /** One step of a job's work. Each step records what it is about to do before it does it, so a restart carries on. */
  async function advance(row: JobRow): Promise<void> {
    if (BEFORE_BOND.includes(row.state)) {
      const seat = seats.get(row.agent_id);
      const found = !seat ? { why: "is no longer in SA_BOARD_AUTO" }
        : !isAddressEqual(seat.wallet, row.wallet as Address) ? { why: "has a wallet other than the one it claimed the job with" }
        : agentOf(seat);
      if ("why" in found) {
        const why = `Agent ${row.agent_id} ${found.why}.`;
        return row.state === "claimed" ? release(row, "agent", why) : drop(row, "agent", why);
      }
      return beforeBond(row, seat!, found.agent);
    }
    // From the bond on, the job is finished with the wallet that took it, even if its agent has left the setting.
    const agent = holderOf(row);
    if (!agent) return void update(row.job, { note: `Agent ${row.agent_id} no longer has the wallet this job was taken with.` });
    return afterBond(row, agent);
  }

  async function beforeBond(row: JobRow, seat: Seat, agent: Agent): Promise<void> {
    const stopped = () => !taking();
    switch (row.state) {
      case "claimed": {
        if (stopped()) {
          db.prepare("delete from board_auto_jobs where job = ? and state = 'claimed'").run(row.job);
          return log.info("board-auto: claim given back: automatic taking was stopped", { job: row.job, agent: row.agent_id });
        }
        const session = await sessionOf(row, agent).catch(() => null);
        if (!session) return release(row, "board", "The board did not accept the agent's sign-in.");
        const ticket = await session.ticket(row.job).catch(() => null);
        if (!ticket) {
          sessions.delete(row.agent_id);
          return release(row, "ticket", "The board did not issue this agent a ticket.");
        }
        if (ticket.deadline > BigInt(row.deadline) || ticket.deadline < BigInt(now() + TICKET_MIN)) return release(row, "ticket", "The ticket leaves too little time to draft, check and bond.");
        return move(row, "ticketed", { ticket: JSON.stringify({ deadline: String(ticket.deadline), signature: ticket.signature }) });
      }

      case "ticketed": {
        if (row.calling === "screen") return lostScreen(row.job);
        // Spend beyond a passed screen comes from a step a restart or an error cut off after a model call: never paid twice.
        if (row.calling || (row.screened && row.model_nanos > row.screened)) return drop(row, "draft", "The desk stopped during the model work on this job. Its spend counts, and the job is not drafted again.");
        if (stopped()) return drop(row, "stopped", "Automatic taking was stopped before the draft.");
        if (ticketOf(row).deadline <= BigInt(now() + DRAFT_MIN + (row.screened ? 0 : SCREEN_TIME))) {
          if (row.lost && !row.screened) return giveBack(row, `The connection to the model was lost ${row.lost === 1 ? "once" : `${row.lost} times`} during the screen, and too little of the ticket is left to try again. The job is taken again once the model answers.`);
          return drop(row, "time", "Too little of the ticket was left to draft.");
        }
        if (!row.screened && row.retry_at > now()) return;
        const { brief, source } = inputsOf(row);
        const holds = holdsOf(row);
        if (!holds) return drop(row, "size", TOO_LARGE);
        if (!row.screened) {
          const verdict = await metered(row, "screen", holds.screen, () => screenBrief({ brief, api, budgetNanos: holds.screen, busyFor: BUSY_FOR }));
          if (verdict instanceof ReportRefused) return void update(row.job, { note: verdict.message });
          if (verdict instanceof ReportLost) return lostScreen(row.job);
          if (verdict instanceof Error) return drop(row, "screen", "The model screen did not return one clear, metered verdict.");
          if (!verdict.allowed) return drop(row, screenRule(verdict.asks), `The model screen found the job asks for more than writing (${verdict.asks}).`);
          update(row.job, { screened: get(row.job)!.model_nanos, note: null });
        }
        const draft = await metered(row, "draft", holds.draft, () => writeReport({ brief, source, model, api, budgetNanos: holds.draft, busyFor: BUSY_FOR }));
        // Nothing was spent, so a later pass may draft it while the ticket lasts.
        if (draft instanceof ReportRefused) return void update(row.job, { note: draft.message });
        if (draft instanceof Error) return drop(row, "draft", draft.message);
        const length = lengthProblem(draft.text, statedLimits(brief));
        if (length) return drop(row, "self_check", length);
        const checkHold = checkReserve(model, checkExtra(brief, source, draft.text));
        if (get(row.job)!.model_nanos + Number(checkHold) > row.held) return drop(row, "self_check", "What is left of the job's model budget cannot cover a check of this report. The draft's spend counts.");
        const check = await metered(row, "check", checkHold, () => checkReport({ brief, source, text: draft.text, model, api, budgetNanos: checkHold, busyFor: BUSY_FOR }));
        if (check instanceof ReportRefused) return drop(row, "self_check", "The model refused the self-check. The draft's spend counts.");
        if (check instanceof Error) return drop(row, "self_check", "The self-check did not return one metered verdict.");
        if (!check.pass) return drop(row, "self_check", `The draft does not meet: ${check.failed.join("; ") || "the job's criteria"}.`);
        const costNanos = draft.costNanos + check.costNanos;
        const evidenceHash = await deps.identity(agent, seat).catch(() => null);
        if (!evidenceHash) return drop(row, "agent", "The agent's wallet or runtime evidence does not match the registries.");
        const statement = {
          format: "shipped-agents/board/v1", chainId: CHAIN_ID, board, job: row.job, poster: getAddress(row.poster), houseFunded: !!row.house,
          agentId: seat.agentId, wallet: seat.wallet, measurement: enclave.composeHash, evidenceHash, paramsHash: row.params_hash as Hash,
          deadline: row.deadline, rewardMicro: row.reward, bondMicro: row.bond, feeMicro: row.bond, totalMicro: row.reward + row.bond,
          sourceHash: digest(source), reportHash: digest(draft.text), model, costNanos: Number(costNanos),
        };
        const reviewHash = digest(JSON.stringify(statement));
        const proof = await enclave.attest(reviewHash).catch(() => null);
        if (proof?.type !== "tdx" || !proof.quote || !proof.attestation) return drop(row, "draft", "The desk could not attest the report. Its model spend counts.");
        const report: Report = { text: draft.text, source, statement, reviewHash, proof };
        return move(row, "drafted", { report: JSON.stringify(report) });
      }

      case "drafted": {
        if (stopped()) return drop(row, "stopped", "Automatic taking was stopped before the bond.");
        if (ticketOf(row).deadline <= BigInt(now() + 120)) return drop(row, "time", "The ticket ran out before the bond.");
        const at = await witness.job(row.job);
        if (!sameJob(row, at)) return drop(row, "chain", chainMatches(listingOf(row), at) ?? "The poster, funding or terms changed on chain.");
        if (await deps.identity(agent, seat).catch(() => null) !== reportOf(row).statement.evidenceHash) {
          return drop(row, "agent", "The agent's runtime evidence changed after the draft.");
        }
        await deps.wallet(seat.wallet).funded(BigInt(row.bond), BigInt(settings.gasWei));
        // Counted against the bond caps from here until the job is paid, closed or given up with no allowance left.
        return move(row, "bonding", { exposed: 1 });
      }
    }
  }

  async function afterBond(row: JobRow, agent: Agent): Promise<void> {
    const mine = row.wallet as Address;
    const wallet = deps.wallet(mine);
    const bond = BigInt(row.bond);

    switch (row.state) {
      case "bonding": {
        const at = await witness.job(row.job);
        const allowance = await wallet.allowance();
        if (isAddressEqual(at.worker, mine) && at.paramsHash === row.params_hash) {
          if (at.status === 1 && at.locked === bond && allowance === 0n) return move(row, "accepted", { note: null });
          return hold(row, "The job names this agent, but its locked bond or the board allowance differs. Check the receipts.");
        }
        const sent = await pending(row);
        if (sent) return waiting(row, sent);
        // Nothing is sent again while the chain readers have not caught up with a transaction that went through.
        const accepted = await succeeded(row, wallet, "accept");
        if (accepted) return lagging(row, accepted, "The acceptance went through, but the chain readers do not show this agent on the job.");
        const approved = await succeeded(row, wallet, "approve");
        // An allowance this job did not set, or of another size, is someone else's: it is never used for this bond.
        if (allowance !== 0n && (!approved || allowance !== bond)) return hold(row, "The wallet has a board allowance this job did not set. Clear it with ops board-auto revoke.");
        if (allowance === 0n && approved) return lagging(row, approved, "The bond approval went through, but the allowance reads zero.");
        const ticket = ticketOf(row);
        const give = (latest: Snapshot, margin: number): [Rule, string] | null => {
          const why = unready(row.agent_id);
          return why ? ["agent", `Agent ${row.agent_id} ${why}.`]
            : !taking() ? ["stopped", "Automatic taking was stopped before the bond was posted."]
            : !sameJob(row, latest) ? ["chain", chainMatches(listingOf(row), latest) ?? "The poster, funding or terms changed on chain."]
            : ticket.deadline <= BigInt(now() + margin) ? ["time", "The ticket ran out before the bond was posted."]
            : null;
        };
        const quit = async ([rule, reason]: [Rule, string], left: bigint) => {
          if (left > 0n) {
            await send(row, agent, { operation: "revoke" });
            if (await wallet.allowance() !== 0n) return hold(row, "The bond allowance is still set after a revoke. Clear it with ops board-auto revoke.");
          }
          return drop(row, rule, reason);
        };
        const before = give(at, allowance === 0n ? 120 : 30);
        if (before) return quit(before, allowance);
        if (allowance === 0n) {
          await send(row, agent, { operation: "approve" });
          if (await wallet.allowance() !== bond) return;
        }
        const late = give(await witness.job(row.job), 30);
        if (late) return quit(late, bond);
        await send(row, agent, { operation: "accept", job: row.job, ticket });
        const result = await witness.job(row.job);
        requireBoard(result.status === 1 && isAddressEqual(result.worker, mine) && result.locked === bond && await wallet.allowance() === 0n,
          "Check the acceptance and remaining allowance on chain.");
        return move(row, "accepted", { note: null });
      }

      case "accepted": {
        const report = reportOf(row);
        const at = await witness.job(row.job);
        if (!isAddressEqual(at.worker, mine) || at.paramsHash !== row.params_hash) return hold(row, "The job on chain no longer names this agent.");
        if (at.deliverable === report.statement.reportHash && [2, 3].includes(at.status)) return move(row, "delivered", { delivered_at: now() });
        if (at.status !== 1 || at.locked !== bond || at.deliverable !== zeroHash || at.paused) return hold(row, `The job moved to status ${at.status} before delivery. The operator handles it.`);
        if (at.deadline <= now() + 120) return hold(row, "The deadline is too close to deliver. The operator handles the expiry.");
        if (await wallet.allowance() !== 0n) return hold(row, "A board allowance is left after the acceptance. Clear it with ops board-auto revoke.");
        if (!row.uploaded) {
          const session = await sessionOf(row, agent);
          const upload = await session.report(row.job, report.text).catch((error: unknown) => {
            sessions.delete(row.agent_id);
            throw error;
          });
          if (upload.hash !== report.statement.reportHash) return hold(row, "The board's copy of the report has a different hash.");
          update(row.job, { uploaded: JSON.stringify(upload) });
        }
        return move(row, "delivering");
      }

      case "delivering": {
        const hash = reportOf(row).statement.reportHash;
        const at = await witness.job(row.job);
        const ours = isAddressEqual(at.worker, mine) && at.paramsHash === row.params_hash;
        if (ours && at.deliverable === hash && [2, 3].includes(at.status)) return move(row, "delivered", { delivered_at: now(), note: null });
        if (!ours || at.status !== 1 || at.deliverable !== zeroHash) return hold(row, `The job moved to status ${at.status} before delivery. The operator handles it.`);
        const sent = await pending(row);
        if (sent) return waiting(row, sent);
        const delivered = await succeeded(row, wallet, "deliver");
        if (delivered) return lagging(row, delivered, "The delivery went through, but the chain readers do not show it.");
        if (at.deadline <= now() + 60) return hold(row, "The deadline passed before the delivery reached the chain. The operator handles the expiry.");
        requireBoard(row.uploaded, "Upload the report before delivering it.");
        await send(row, agent, { operation: "deliver", job: row.job, reportHash: hash });
        const result = await witness.job(row.job);
        requireBoard(isAddressEqual(result.worker, mine) && result.deliverable === hash && [2, 3].includes(result.status), "Delivery has not been confirmed.");
        return move(row, "delivered", { delivered_at: now(), note: null });
      }
    }
  }

  /** Takes one job as far as it goes now. Never throws: a failure is noted on the job for the next pass. */
  async function drive(job: number) {
    for (let step = 0; step < 8; step++) {
      const row = get(job);
      if (!row || !LIVE.includes(row.state)) return;
      try {
        await advance(row);
      } catch (error) {
        update(job, { note: message(error) });
        log.warn("board-auto: job step failed", { job, agent: row.agent_id, state: row.state, error });
        return;
      }
      if (get(job)?.state === row.state) return;
    }
  }

  async function track() {
    for (const row of all<JobRow>("select * from board_auto_jobs where state in ('delivered', 'held') and report is not null order by job")) {
      await settle(row).catch((error: unknown) => log.warn("board-auto: could not read a delivered job", { job: row.job, error }));
    }
  }

  /** The agent for a job: its holder when the poster held it for one of ours, else the least used free one. */
  async function choose(job: BoardJob, bond: number, held: number): Promise<{ seat: Seat; agent: Agent } | { reasons: string[] }> {
    const holder = job.reservedFor === null ? null : names.get(job.reservedFor)!;
    const order = settings.agents.filter((a) => !holder || a === holder)
      .map((seat, i) => ({ seat, i, use: usage(String(seat.agentId)) }))
      .sort((a, b) => a.use.jobs - b.use.jobs || a.use.bondMicro - b.use.bondMicro || a.i - b.i);
    const reasons: string[] = [];
    for (const { seat } of order) {
      const id = String(seat.agentId);
      if (one("select 1 from board_auto_refusals where job = ? and agent_id = ?", job.id, id)) {
        reasons.push(`agent ${id} was refused this job before`);
        continue;
      }
      const found = agentOf(seat);
      const why = "why" in found ? found.why : capped(id, bond, held);
      if (why || !("agent" in found)) {
        reasons.push(`agent ${id} ${why}`);
        continue;
      }
      if (!await deps.identity(found.agent, seat).then(() => true, () => false)) {
        reasons.push(`agent ${id}'s wallet or runtime evidence does not match the registries`);
        continue;
      }
      const funds = await deps.wallet(seat.wallet).funded(BigInt(bond), BigInt(settings.gasWei)).then(() => null, (error: unknown) => message(error));
      if (funds) {
        reasons.push(`agent ${id}: ${funds}`);
        continue;
      }
      return { seat, agent: found.agent };
    }
    return { reasons };
  }

  /**
   * Records the claim, once. Inside one transaction the store refuses a second claim on the job and a job for an agent
   * that became busy or reached a cap since it was chosen, so two passes, or two desks on one store, cannot both win.
   */
  function claim(job: BoardJob, at: Snapshot, seat: Seat, held: number): JobRow | { refused: Refusal } {
    const id = String(seat.agentId);
    const t = now();
    return store.tx(() => {
      if (get(job.id)) return { refused: { rule: "taken" as const, reason: "Another agent of this desk claimed the job first." } };
      const why = capped(id, Number(bondOf(at.reward)), held);
      if (why) return { refused: { rule: "capacity" as const, reason: `No agent can take it now: agent ${id} ${why}.` } };
      db.prepare(`insert into board_auto_jobs (job, agent_id, wallet, name, state, day, at, entered, updated_at, poster, house, reward, bond, deadline, created, params, params_hash, held, model_nanos)
        values (?, ?, ?, ?, 'claimed', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0)`)
        .run(job.id, id, seat.wallet, seat.name, dayOf(t), t, t, t, getAddress(at.poster), at.houseFunded ? 1 : 0, Number(at.reward), Number(bondOf(at.reward)),
          at.deadline, at.created, job.params, job.paramsHash, held);
      return get(job.id)!;
    });
  }

  async function scan(work: Promise<void>[]) {
    const { jobs, skipped } = await gateway.open();
    for (const s of skipped) if (!known(s.id)) refuse(s.id, "", s.kind, s.reason);
    const candidates: BoardJob[] = [];
    for (const job of jobs.sort((a, b) => a.deadline - b.deadline || a.id - b.id)) {
      if (known(job.id)) continue;
      if (job.reservedFor !== null && !names.has(job.reservedFor)) {
        refuse(job.id, "", "reserved", `The poster holds the job for ${shown(job.reservedFor).slice(0, 40)}.`);
        continue;
      }
      const text = screenWithin(job, undefined, screen);
      if (text?.rule === "slow") {
        const again = !!one("select 1 from board_auto_refusals where job = ? and agent_id = '' and rule = 'slow'", job.id);
        log.warn("board-auto: a job's text took too long to screen", { job: job.id, skipped: again });
        refuse(job.id, "", "slow", `${text.reason} ${again ? "It did on two passes in a row, so the job is skipped." : "It is read once more on the next pass."}`);
        continue;
      }
      db.prepare("delete from board_auto_refusals where job = ? and agent_id = '' and rule = 'slow'").run(job.id);
      if (text) refuse(job.id, "", text.rule, text.reason);
      else candidates.push(job);
    }
    for (const job of candidates) {
      if (!taking()) return;
      if (unreachable()) {
        refuse(job.id, "", "model", "The desk cannot reach the model, so it takes no job until the model answers again.");
        continue;
      }
      const at = await witness.job(job.id).catch((error: unknown) => error as Error);
      if (at instanceof Error) {
        refuse(job.id, "", "chain", message(at));
        continue;
      }
      const terms = screenTerms(job, at, settings, { own: deps.own(), blocked, now: now() });
      if (terms) {
        refuse(job.id, "", terms.rule, terms.reason);
        continue;
      }
      const holds = holdsOf(job);
      if (!holds) {
        refuse(job.id, "", "size", TOO_LARGE);
        continue;
      }
      const bond = Number(bondOf(at.reward));
      const choice = await choose(job, bond, holds.held);
      if ("reasons" in choice) {
        refuse(job.id, "", "capacity", `No agent can take it now: ${choice.reasons.join("; ") || "no agent is set"}.`);
        continue;
      }
      if (!taking()) return;
      const row = claim(job, at, choice.seat, holds.held);
      if ("refused" in row) {
        refuse(job.id, "", row.refused.rule, row.refused.reason);
        continue;
      }
      log.info("board-auto: claimed a job", { job: job.id, agent: row.agent_id, rewardMicro: row.reward });
      work.push(drive(row.job));
    }
  }

  /**
   * While the model does not answer and no job waits to try it, one screen of a fixed brief every five minutes. Its spend
   * counts toward the agents' daily cap, at its hold until it ends.
   */
  async function probe() {
    if (!unreachable() || now() - reach().probed_at < PROBE_EVERY) return;
    if (one("select 1 from board_auto_jobs where state = 'ticketed' and lost > 0 and screened = 0")) return;
    const hold = screenReserve();
    if (usage().modelNanos + Number(hold) > settings.totalModelNanos) return;
    mark("probed_at");
    const { lastInsertRowid } = db.prepare("insert into board_auto_spent (day, agent_id, model_nanos) values (?, '', ?)").run(dayOf(now()), Number(hold));
    const result = await screenBrief({ brief: PROBE, api, budgetNanos: hold, busyFor: 0 }).catch((error: unknown) => error as Error);
    if (result instanceof ReportRefused) db.prepare("delete from board_auto_spent where rowid = ?").run(lastInsertRowid);
    else if (!(result instanceof Error)) db.prepare("update board_auto_spent set model_nanos = ? where rowid = ?").run(Number(result.costNanos), lastInsertRowid);
    if (result instanceof ReportLost) mark("lost_at");
    else if (!(result instanceof ReportRefused)) mark("answered_at");
    log.info("board-auto: tried the model", { answered: !unreachable() });
  }

  /** Jobs with a claim or appeal under way, so two operator requests never send one twice. */
  const stepping = new Set<number>();
  let lastScan = 0;
  let lastPrune = 0;
  /** The last read of the board or the chain that failed, until one succeeds: every pass fails with it meanwhile. */
  let failing: unknown = null;
  let running: Promise<void> | null = null;
  async function pass() {
    if (!readable) return;
    const t = now();
    if (t - lastPrune >= 3_600) {
      lastPrune = t;
      db.prepare("delete from board_auto_refusals where seen < ?").run(t - KEEP_REFUSALS);
      db.prepare("delete from board_auto_spent where day < ?").run(dayOf(t - 86_400));
    }
    const work = all<{ job: number }>(`select job from board_auto_jobs where state in (${list(LIVE)}) order by job`).map((r) => drive(r.job));
    try {
      if (t - lastScan >= SCAN_EVERY) {
        lastScan = t;
        await track();
        if (taking()) await probe();
        if (taking()) await scan(work);
        failing = null;
      }
    } catch (error) {
      failing = error;
    } finally {
      await Promise.all(work);
    }
    // So four passes in a row fail while the board or the readers are out, and loop_failing is raised.
    if (failing) throw failing;
  }

  const view = (row: JobRow) => {
    const report = row.report ? reportOf(row) : null;
    return {
      job: row.job, agentId: row.agent_id, state: row.state, claimedAt: row.at, since: row.entered, poster: row.poster, houseFunded: !!row.house,
      rewardMicro: row.reward, bondMicro: row.bond, deadline: row.deadline, modelNanos: row.model_nanos,
      transactions: txsOf(row), reportHash: report?.statement.reportHash ?? null, reviewHash: report?.reviewHash ?? null,
      uploaded: row.uploaded ? JSON.parse(row.uploaded) : null, deliveredAt: row.delivered_at,
      earnedMicro: row.state === "paid" ? row.reward : 0, paidAt: row.settled_at, paidBlock: row.settled_block, note: row.note,
    };
  };
  const jobOf = (job: number) => {
    const row = get(job);
    if (!row) throw new DeskError(404, "not_found", "No automatic board job has that number.");
    return row;
  };

  function alerts(): BoardAlert[] {
    const t = now();
    const out: BoardAlert[] = [];
    const c = control();
    if (!readable) out.push({ kind: "board_stopped", key: "board:readers", detail: "Automatic board work is off: it reads every job on two chain hosts, and the desk has one. Add a second endpoint on another host to SA_RPC_URL.", since: t });
    if (c && c.running === 0) out.push({ kind: "board_stopped", key: "board:stopped", detail: `Automatic board taking is stopped: ${c.reason}. Jobs already accepted finish. Run ops board-auto start to take jobs again.`, since: c.since });
    const total = usage();
    if (total.modelNanos + reserve > settings.totalModelNanos) out.push({ kind: "board_cap", key: "board-cap:model", detail: "The agents reached their daily model cap for board work together. They take no new board job until 00:00 UTC.", since: t });
    if (total.bondMicro + largestBond > settings.totalBondMicro) out.push({ kind: "board_cap", key: "board-cap:bond", detail: "Outstanding board bonds reached totalBondMicro. No agent takes a new board job until bonds come back.", since: t });
    for (const seat of settings.agents) {
      const id = String(seat.agentId);
      const mine = usage(id);
      if (mine.modelNanos + reserve > settings.agentModelNanos) out.push({ kind: "board_cap", key: `board-cap:model:${id}`, detail: `Agent ${id} reached its daily model cap for board work. It takes no new board job until 00:00 UTC.`, since: t });
      if (mine.bondMicro + largestBond > settings.agentBondMicro) out.push({ kind: "board_cap", key: `board-cap:bond:${id}`, detail: `Agent ${id}'s outstanding board bonds reached agentBondMicro. It takes no new board job until a bond comes back.`, since: t });
    }
    // One alert for the connection, however many jobs wait on it or were given back, while the model does not answer.
    if (unreachable()) {
      const { since } = reach();
      const waiting = all<{ job: number }>("select job from board_auto_jobs where state = 'ticketed' and lost > 0 and screened = 0 order by job");
      const back = all<{ job: number }>("select job from board_auto_refusals where rule = 'lost' and agent_id = '' and seen >= ? order by job", since);
      const named = (jobs: { job: number }[]) => jobs.slice(0, 10).map((r) => r.job).join(", ") + (jobs.length > 10 ? ` and ${jobs.length - 10} more` : "");
      out.push({
        kind: "board_job", key: "board-model:lost", since,
        detail: `The desk lost its connection to the model while screening board jobs, so it takes no new job until the model answers again. It tries every five minutes.${waiting.length ? ` Waiting to try again: ${named(waiting)}.` : ""}${back.length ? ` Given back, to be taken again: ${named(back)}.` : ""}`,
      });
    }
    for (const slow of all<{ job: number; seen: number }>("select job, seen from board_auto_refusals where rule = 'slow' and agent_id = '' and seen > at and seen > ? order by job", t - 86_400)) {
      out.push({ kind: "board_job", key: `board-slow:${slow.job}`, detail: `Board job ${slow.job} was skipped: its text took longer than a quarter of a second to screen on two passes. The text rules should never take that long, so report it with the job number.`, since: slow.seen });
    }
    for (const row of all<JobRow>(`select * from board_auto_jobs where state in ('held', 'bonding', 'accepted', 'delivering', 'delivered') order by job`)) {
      if (row.state === "held") out.push({ kind: "board_job", key: `board-job:${row.job}`, detail: `Board job ${row.job} (agent ${row.agent_id}) needs the operator: ${row.note}`, since: row.entered });
      else if (row.state === "delivered" && row.delivered_at !== null && t - row.delivered_at > DECISION) {
        const next = row.house
          ? "Its poster is house-funded, so silence pays nothing and there is no claim: the job and its bond wait for the poster's decision."
          : `Once the board's review window has passed, claim the payout with ops board claim ${row.agent_id} ${row.job}.`;
        out.push({ kind: "board_job", key: `board-job:${row.job}`, detail: `Board job ${row.job} (agent ${row.agent_id}) was delivered 72 hours ago with no decision. ${next}`, since: row.delivered_at + DECISION });
      } else if (row.state !== "delivered" && t - row.entered > STUCK) {
        out.push({ kind: "board_job", key: `board-job:${row.job}`, detail: `Board job ${row.job} (agent ${row.agent_id}) has been ${row.state} for more than 15 minutes${row.note ? `: ${row.note}` : "."}`, since: row.entered });
      }
    }
    return out.map((a) => ({ ...a, detail: scrub(a.detail) }));
  }

  function status() {
    const c = control();
    const total = usage();
    const earned = one<{ n: number | null; jobs: number }>("select sum(reward) as n, count(*) as jobs from board_auto_jobs where state = 'paid'");
    return {
      taking: taking(),
      state: c === null ? "not started" : c.running ? "started" : "stopped",
      since: c?.since ?? null,
      reason: c?.running === 0 ? c.reason : null,
      deskPaused: !!pause.state(),
      chainReaders: witness.readers,
      settings,
      reserveNanos: reserve,
      agents: settings.agents.map((seat) => {
        const id = String(seat.agentId);
        const found = agentOf(seat);
        const mine = usage(id);
        return {
          agentId: id, name: seat.name, wallet: seat.wallet, ready: "agent" in found, why: "why" in found ? found.why : null,
          busy: mine.busy, jobsToday: mine.jobs, modelNanosToday: mine.modelNanos, bondMicroOutstanding: mine.bondMicro,
        };
      }),
      today: { day: dayOf(now()), jobs: total.jobs, modelNanos: total.modelNanos },
      bondMicroOutstanding: total.bondMicro,
      earnedMicro: Number(earned?.n ?? 0),
      paidJobs: earned?.jobs ?? 0,
      alerts: alerts(),
    };
  }

  return {
    /** One pass: carries on with jobs in flight, and on the minute reads the board, checks delivered jobs and takes new ones. */
    tick(): Promise<void> {
      running ??= pass().finally(() => {
        running = null;
      });
      return running;
    },
    start() {
      db.prepare("insert into board_auto_state (id, running, reason, since) values (1, 1, '', ?) on conflict (id) do update set running = 1, reason = '', since = excluded.since").run(now());
      log.info("board-auto: started: pool agents take board jobs again");
      return status();
    },
    /** The kill switch: no agent takes a new job from now on. Jobs past their bond finish; earlier ones are given up. */
    stop(reason: string) {
      db.prepare("insert into board_auto_state (id, running, reason, since) values (1, 0, ?, ?) on conflict (id) do update set running = 0, reason = excluded.reason, since = excluded.since").run(reason, now());
      log.warn("board-auto: stopped: no agent takes a new board job", { reason });
      return status();
    },
    status,
    jobs({ state, limit = 50 }: { state?: string; limit?: number } = {}) {
      const rows = state ? all<JobRow>("select * from board_auto_jobs where state = ? order by at desc limit ?", state, limit) : all<JobRow>("select * from board_auto_jobs order by at desc limit ?", limit);
      return rows.map(view);
    },
    /** One job with its report, statement, attestation and source, as ops/verify-board.ts reads them. */
    job(job: number) {
      const row = jobOf(job);
      const report = row.report ? reportOf(row) : null;
      return { ...view(row), params: JSON.parse(row.params), report: report && { text: report.text, statement: report.statement, reviewHash: report.reviewHash, proof: report.proof }, source: report?.source ?? null };
    },
    refusals({ limit = 100 }: { limit?: number } = {}) {
      return all<{ job: number; agent_id: string; rule: Rule; reason: string; at: number; seen: number }>("select * from board_auto_refusals order by seen desc, job desc limit ?", limit)
        .map((r) => ({ job: r.job, agentId: r.agent_id || null, rule: r.rule, reason: r.reason, at: r.at, seen: r.seen }));
    },
    /**
     * The operator records how a held job ended: its bond stops counting against the caps. Refused while the board can
     * still hold the agent's bond, or while the agent's wallet has a board allowance set.
     */
    async close(job: number, reason: string) {
      const row = jobOf(job);
      if (row.state !== "held") throw new DeskError(409, "board_hold", "Only a job that needs the operator can be closed.");
      if (await deps.wallet(row.wallet as Address).allowance() !== 0n) {
        throw new DeskError(409, "board_hold", "The agent's wallet has a board allowance set. Clear it with ops board-auto revoke, or wait for the agent's job in flight to use it.");
      }
      const at = await witness.job(row.job);
      if (isAddressEqual(at.worker, row.wallet as Address) && !SETTLED.includes(at.status)) {
        throw new DeskError(409, "board_hold", `The board shows the job at status ${at.status}, where it can still hold the bond. Close it once the board has settled it.`);
      }
      if (get(job)?.state !== "held") throw new DeskError(409, "board_hold", "The job changed while it was read. Check it again.");
      update(job, { state: "closed", entered: now(), note: `Closed by the operator: ${reason}` });
      log.info("board-auto: job closed by the operator", { job, agent: row.agent_id, reason });
      return view(get(job)!);
    },
    /** Hands a held job back to the loop at the step it was held at, once the operator has dealt with the cause. */
    retry(job: number) {
      const row = jobOf(job);
      if (row.state !== "held" || !row.held_from || !LIVE.includes(row.held_from)) throw new DeskError(409, "board_hold", "Only a job held before its delivery can be tried again.");
      if (usage(row.agent_id).busy) throw new DeskError(409, "board_hold", "The agent has another board job in flight. Try again once it has finished.");
      update(job, { state: row.held_from, held_from: null, entered: now(), note: "Tried again by the operator." });
      log.info("board-auto: job tried again by the operator", { job, agent: row.agent_id, state: row.held_from });
      return view(get(job)!);
    },
    /** Clears the board allowance a held job left on its agent's wallet. */
    async revoke(job: number) {
      const row = jobOf(job);
      const agent = holderOf(row);
      if (row.state !== "held" || !agent) throw new DeskError(409, "board_hold", "Only a held job whose agent still has its wallet can have its allowance cleared.");
      if (usage(row.agent_id).busy) throw new DeskError(409, "board_hold", "The agent has another board job in flight. Try again once it has finished.");
      const wallet = deps.wallet(row.wallet as Address);
      if (await wallet.allowance() === 0n) throw new DeskError(409, "board_hold", "The agent's board allowance is already zero.");
      await send(row, agent, { operation: "revoke" }, { budget: false });
      const left = await wallet.allowance();
      if (left !== 0n) throw new DeskError(409, "board_hold", "The allowance is still set. Check the revoke transaction.");
      log.info("board-auto: allowance cleared", { job, agent: row.agent_id });
      return view(get(job)!);
    },
    /**
     * A claim after the poster's silence or an appeal of a rejection, sent from the wallet that delivered the job, only
     * when the operator asks for it. Taken once: asked again, it reports the transaction already sent.
     */
    async step(req: { action: Step; agentId: string; job: number; reason?: string }): Promise<StepResult & { row?: ReturnType<typeof view> }> {
      const { action, agentId, job, reason } = req;
      const found = get(job);
      // A job this loop never took may be in a pool agent's journal from the pool board.
      if (found?.agent_id !== agentId && deps.journals) return await deps.journals(req);
      const row = jobOf(job);
      if (row.agent_id !== agentId) throw new DeskError(409, "board_hold", `Agent ${row.agent_id} took board job ${job}, not agent ${agentId}.`);
      if (!["delivered", "held"].includes(row.state) || !row.report) throw new DeskError(409, "board_hold", "Only a delivered job that is not settled can be claimed or appealed.");
      const agent = holderOf(row);
      if (!agent) throw new DeskError(409, "board_hold", "The agent no longer has the wallet this job was taken with.");
      if (stepping.has(job)) throw new DeskError(409, "board_hold", "A claim or appeal for this job is under way.");
      stepping.add(job);
      try {
        const txs = txsOf(row);
        const wallet = deps.wallet(row.wallet as Address);
        const result = await takeStep({
          step: action, job, reason, txs, persist: () => update(job, { gas: JSON.stringify(txs) }),
          wallet: { receipt: wallet.receipt, standing: wallet.standing, send: (call, reserve, record) => wallet.send(agent, call, BigInt(row.bond), reserve, record) },
          read: witness.job, mine: { wallet: row.wallet as Address, reportHash: reportOf(row).statement.reportHash, now: now() }, clock: now,
        });
        if (result.state === "sent") log.info(`board-auto: ${action} sent by the operator`, { job, agent: agentId, ...(reason && { reason }) });
        // The next pass settles the job if the readers lag behind the transaction now.
        await settle(get(job)!).catch((error: unknown) => log.warn("board-auto: could not read a delivered job", { job, error }));
        if (action === "appeal" && result.state === "sent") update(job, { note: `Appealed by the operator: ${reason}. The guardian rules within 7 days.` });
        return { ...result, row: view(get(job)!) };
      } finally {
        stepping.delete(job);
      }
    },
    alerts,
    /**
     * USDG an agent's automatic board work needs in its wallet, in micro units: the bonds of its jobs not yet accepted,
     * held ones included, and one bond of the largest size the setting allows while the setting names the agent.
     */
    keeps(agentId: string) {
      const before = list(BEFORE_ACCEPT);
      const open = one<{ bonds: number }>(`select coalesce(sum(bond), 0) as bonds from board_auto_jobs where agent_id = ? and (state in (${before}) or (state = 'held' and held_from in (${before})))`, agentId)!.bonds;
      return BigInt(open + (seats.has(agentId) ? largestBond : 0));
    },
    /** ETH an agent's automatic board work keeps beside its job gas while the setting names the agent, in wei. */
    gas: (agentId: string) => (seats.has(agentId) ? BigInt(settings.gasWei) : 0n),
    /** Whether the agent has a board job that is not paid, closed or given up: it must keep its wallet until then. */
    holds: (agentId: string) => !!one(`select 1 from board_auto_jobs where agent_id = ? and state not in (${list(ENDED)})`, agentId),
  };
}

export type BoardAuto = ReturnType<typeof boardAuto>;
