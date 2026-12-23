import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { TASK_STATES, type TaskState } from "./shapes.ts";

export { TASK_STATES, type TaskState };
export type Product = "job" | "run" | "seat";
export type AgentKind = "pool" | "seat";
/**
 * How a delivered or opened job ended on Shipped. `silence` is a delivery the reviewer never ruled on; `invalid` a ruling
 * that the milestone cannot be judged; `overturned` a ruling an appeal panel reversed against the agent.
 */
export type Outcome = "accepted" | "rejected" | "silence" | "conceded" | "unfunded" | "invalid" | "overturned";

/**
 * Which of a wallet's jobs count toward the desk's limit on them (`silences`), as `tasks.lapsed` counts them. The refusal
 * and every page that states the limit say it in these words, and a test holds them to it.
 */
export const LAPSE_RULE = "A job counts when the wallet left it unfunded, or when a reviewer wallet it named rejected the work after the agent started or left the delivered work without a ruling. A job Shipped's council reviews counts only when it was left unfunded. Rulings that a job cannot be judged, rulings overturned on appeal, rejections of funded jobs the agent never started, and jobs the agent gave up never count.";

/** Shipped's registry's rulings, as a job's outcome. */
const RULINGS: Record<number, Outcome> = { 1: "accepted", 2: "rejected", 4: "invalid", 5: "conceded", 6: "silence", 7: "accepted" };

/** How a settled job ended, from its ruling on Shipped's registry. */
export function outcomeOf(deed: { ruling: number; remainderBps: number; overturned: boolean; ruledBy: string }): Outcome {
  if (deed.overturned && deed.remainderBps < 10_000) return "overturned";
  return RULINGS[deed.ruling] ?? (/^0x0{40}$/i.test(deed.ruledBy) ? "silence" : "rejected");
}

/**
 * A task's lifecycle, written down once. `tasks.update` and `tasks.move` refuse any move not listed here.
 *
 * - paying: a run or seat whose x402 payment is verified and not settled yet.
 * - opening: paid (run, seat) or signed (job). The engagement, and for a job the Shipped job, are being opened.
 * - awaiting_funds: the job is open on Shipped and waits for the client's payment, then for the agent's bond.
 * - working: the agent is on it. For a seat, the seat is active.
 * - delivered: the report is stored. Final for a run and a seat message; a job still waits for its reviewer.
 * - paid, refunded: how a job ended on Shipped.
 * - ended: a seat whose engagement was ended before its month ran out.
 * - failed: stopped early, and `error` says why. Final: what was paid goes back, and the engagement is ended.
 */
export const MOVES = {
  paying: ["opening", "failed"],
  opening: ["awaiting_funds", "working", "failed"],
  awaiting_funds: ["working", "paid", "refunded", "failed"],
  working: ["delivered", "failed", "ended"],
  delivered: ["paid", "refunded"],
  paid: [],
  refunded: [],
  ended: [],
  failed: [],
} as const satisfies Record<TaskState, readonly TaskState[]>;

export const LIVE: readonly TaskState[] = ["paying", "opening", "awaiting_funds", "working"];

export const canMove = (from: TaskState, to: TaskState) => (MOVES[from] as readonly TaskState[]).includes(to);

export class IllegalMove extends Error {
  readonly from: TaskState;
  readonly to: TaskState;
  constructor(id: string, from: TaskState, to: TaskState) {
    super(`Task ${id} cannot move from ${from} to ${to}.`);
    this.from = from;
    this.to = to;
  }
}

export interface AgentRow {
  agent_id: string;
  wallet: string;
  key_name: string;
  kind: AgentKind;
  status: "idle" | "reserved" | "active" | "retired";
  evidence: string | null;
  created_at: number;
}

/** A runtime an agent recorded on the Engagement Registry: the evidence exactly as served, and the transaction. */
export interface RuntimeRow {
  agent_id: string;
  evidence_hash: string;
  measurement: string;
  evidence: string;
  tx: string;
  block: number;
  recorded_at: number;
}

export interface PendingRow {
  key_name: string;
  wallet: string;
  kind: AgentKind;
  created_at: number;
  /** The block before the wallet's registration was first sent: a registration whose receipt was lost is found from here. */
  block: number | null;
}

export interface QuoteRow {
  id: string;
  product: Product;
  agent_id: string;
  client: string;
  /** The network address that asked for the quote, as rate limits key it. */
  caller: string | null;
  terms: string;
  terms_hash: string;
  message: string;
  price: string;
  /** A seat's bill, itemised, as JSON: read by its holder only, while the terms are public. */
  bill: string | null;
  /** For v2 terms, what the client wrote (`PrivateTerms`, canonical JSON), which the terms commit to by hash; null for v1. */
  private: string | null;
  /** For a hire worked by subagents, what it was sized with, as JSON (`Sized`): the desk's own, and never served. */
  sized: string | null;
  expires_at: number;
  status: "open" | "accepted" | "expired";
  created_at: number;
}

export interface TaskRow {
  id: string;
  product: Product;
  quote_id: string;
  engagement_id: string | null;
  agent_id: string;
  client: string;
  job_id: string | null;
  payment_key: string | null;
  /** The client's consent; it is published on chain when the engagement opens, so it is not a secret. */
  signature: string | null;
  /** For a message to a seat, the seat's own task. */
  parent: string | null;
  /** A seat message's text; other tasks take their brief from the quote's terms. */
  brief: string | null;
  state: TaskState;
  deliverable: string | null;
  report: string | null;
  /** For a report only its parties may read: what is served publicly in its place and posted as evidence. */
  envelope: string | null;
  /** A job delivered in two steps: step one (src/delivery.ts), exactly as served and posted as the job's evidence. */
  delivery: string | null;
  /**
   * When a job delivered in two steps had its report released: the worker saw the chain show the work accepted. Null
   * while the report is sealed. Tasks delivered before two steps existed were marked released when the column came.
   */
  released_at: number | null;
  error: string | null;
  /** What the runtime tells the client about how the task ran, such as a payment that waited for funds. */
  notice: string | null;
  failed_from: TaskState | null;
  outcome: Outcome | null;
  /** Tries of the current desk step, and when the next one is due (unix seconds). */
  attempts: number;
  next_at: number;
  /** The block before the desk's last chain write for this task: reconciling reads logs from here. */
  intent_block: number | null;
  /** The ledger entry for the worker bond while the job is being opened. */
  bond_seq: number | null;
  /** When the worker first saw the job hold its price; null while it has not. It stays as the record of the payment. */
  funded_at: number | null;
  /** When the worker saw the job ended on the registry while it still waited. Only a funded job not ended reserves its agent. */
  job_ended_at: number | null;
  engagement_ended_at: number | null;
  /** 1 once a job that held its price and the bond its terms name was accepted whole and paid out to its agent. */
  earned: number | null;
  created_at: number;
  updated_at: number;
}

/**
 * One client's continuous hold on a seat agent, from its first paid month to its release. `src/lifecycle.ts` holds the
 * rules for moving between these states; the store only records them.
 */
export type HoldingState = "active" | "grace" | "releasing" | "released";

export interface HoldingRow {
  id: string;
  agent_id: string;
  client: string;
  state: HoldingState;
  opened_at: number;
  /** The end of the last paid month that opened. */
  ends_at: number;
  grace_until: number | null;
  ended_by: "expiry" | "operator" | "client" | null;
  reason: string | null;
  /** Usage up to here is on a paid bill or settled against top-ups. */
  billed_through: number;
  /** 1 when the agent is retired: it is not offered again after the release. */
  retire: number;
  wipe_attempts: number;
  wipe_next: number;
  wipe_error: string | null;
  released_at: number | null;
  updated_at: number;
}

/** One paid month of a holding: its seat task, the engagement's times and how its payment splits. */
export interface PeriodRow {
  task_id: string;
  holding_id: string;
  agent_id: string;
  start_at: number;
  end_at: number;
  /** The seat's price for the month, earned as the month passes. */
  fee: string;
  /** Past usage billed in the same payment, earned when the month opens. */
  usage: string;
  /** Set when the month was cut short; a month that never started is cut at its start. */
  ended_at: number | null;
  settled: number;
  created_at: number;
}

type HoldingPatch = Partial<Omit<HoldingRow, "id" | "agent_id" | "client" | "opened_at">>;

export type NewTask = Pick<TaskRow, "id" | "product" | "quote_id" | "engagement_id" | "agent_id" | "client" | "job_id" | "payment_key" | "signature" | "parent" | "brief" | "state"> & { grokLaunch?: string };

type Patch = Partial<Pick<TaskRow, "state" | "engagement_id" | "job_id" | "deliverable" | "report" | "envelope" | "delivery" | "released_at" | "error" | "notice" | "outcome" | "attempts" | "next_at" | "intent_block" | "bond_seq" | "funded_at" | "job_ended_at" | "engagement_ended_at" | "earned">>;

export interface TaskEvent {
  task_id: string;
  at: number;
  from_state: TaskState | null;
  to_state: TaskState;
  note: string | null;
}

const SCHEMA = `
create table if not exists agents (
  agent_id text primary key, wallet text not null unique, key_name text not null unique,
  kind text not null, status text not null, evidence text, created_at integer not null
);
create table if not exists quotes (
  id text primary key, product text not null, agent_id text not null, client text not null,
  terms text not null, terms_hash text not null unique, message text not null, price text not null,
  expires_at integer not null, status text not null, created_at integer not null
);
create index if not exists quotes_client on quotes(client, status);
create index if not exists quotes_status on quotes(status, expires_at);
create table if not exists tasks (
  id text primary key, product text not null, quote_id text not null unique, engagement_id text,
  agent_id text not null, client text not null, job_id text, payment_key text unique, signature text, parent text, brief text, state text not null, deliverable text,
  report text, error text, created_at integer not null, updated_at integer not null
);
create index if not exists tasks_state on tasks(state);
create index if not exists tasks_client on tasks(client);
create index if not exists tasks_agent on tasks(agent_id);
create index if not exists tasks_engagement on tasks(engagement_id);
create table if not exists metered_admissions (
  task_id text not null primary key, payment_id text not null unique
);
create table if not exists task_events (
  task_id text not null, at integer not null, from_state text, to_state text not null, note text
);
create index if not exists task_events_task on task_events(task_id);
create table if not exists agent_runtimes (
  agent_id text not null, evidence_hash text not null, measurement text not null, evidence text not null,
  tx text not null, block integer not null, recorded_at integer not null, primary key (agent_id, evidence_hash)
);
create table if not exists pending (
  key_name text primary key, wallet text not null, kind text not null, created_at integer not null
);
create table if not exists seat_holdings (
  id text primary key, agent_id text not null, client text not null, state text not null, opened_at integer not null,
  ends_at integer not null, grace_until integer, ended_by text, reason text,
  billed_through integer not null, retire integer not null default 0, wipe_attempts integer not null default 0,
  wipe_next integer not null default 0, wipe_error text, released_at integer, updated_at integer not null
);
create unique index if not exists seat_holdings_live on seat_holdings(agent_id) where state != 'released';
create table if not exists seat_periods (
  task_id text primary key, holding_id text not null, agent_id text not null, start_at integer not null,
  end_at integer not null, fee text not null, usage text not null, ended_at integer, settled integer not null default 0,
  created_at integer not null
);
create index if not exists seat_periods_holding on seat_periods(holding_id, start_at);
create index if not exists seat_periods_agent on seat_periods(agent_id);
create table if not exists seat_notices (holding_id text not null, key text not null, at integer not null, text text not null, primary key (holding_id, key));
`;

// Columns added after the first schema shipped. A data directory from an older build gains them on open.
/** What a column added later holds for the rows already there, written once, when the column is added. */
const BACKFILL: Record<string, string> = {
  // Every report delivered before reports were held until an acceptance was served at delivery: it is released.
  "tasks.released_at": "update tasks set released_at = updated_at where report is not null",
};

const ADDED: Record<string, Record<string, string>> = {
  metered_admissions: {
    model_nanos: "integer check (model_nanos >= 0)",
  },
  pending: {
    block: "integer",
  },
  quotes: {
    caller: "text",
    bill: "text",
    private: "text",
    sized: "text",
  },
  tasks: {
    grok_launch: "text",
    envelope: "text",
    delivery: "text",
    released_at: "integer",
    failed_from: "text",
    outcome: "text",
    attempts: "integer not null default 0",
    next_at: "integer not null default 0",
    intent_block: "integer",
    bond_seq: "integer",
    funded_at: "integer",
    job_ended_at: "integer",
    engagement_ended_at: "integer",
    notice: "text",
    earned: "integer",
  },
};

const now = () => Math.floor(Date.now() / 1000);

type Value = string | number | null;

export function openStore(dataDir: string) {
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(join(dataDir, "desk.sqlite"));
  db.exec("pragma journal_mode = wal");
  // Text a wipe nulls must not linger in freed pages.
  db.exec("pragma secure_delete = on");
  db.exec("pragma busy_timeout = 5000");
  db.exec(SCHEMA);
  for (const [table, columns] of Object.entries(ADDED)) {
    const have = new Set((db.prepare(`pragma table_info(${table})`).all() as { name: string }[]).map((c) => c.name));
    for (const [name, type] of Object.entries(columns)) {
      if (have.has(name)) continue;
      db.exec(`alter table ${table} add column ${name} ${type}`);
      const fill = BACKFILL[`${table}.${name}`];
      if (fill) db.exec(fill);
    }
  }

  const one = <T>(sql: string, ...args: Value[]) => db.prepare(sql).get(...args) as T | undefined;
  const all = <T>(sql: string, ...args: Value[]) => db.prepare(sql).all(...args) as T[];
  const run = (sql: string, ...args: Value[]) => db.prepare(sql).run(...args);

  let depth = 0;
  /** Runs `work` in one transaction; nested calls become savepoints. `work` must not await. */
  function tx<T>(work: () => T): T {
    const name = `sp${depth}`;
    db.exec(depth === 0 ? "begin immediate" : `savepoint ${name}`);
    depth++;
    try {
      const result = work();
      db.exec(depth === 1 ? "commit" : `release ${name}`);
      depth--;
      return result;
    } catch (error) {
      depth--;
      // A commit that fails on an I/O error may already have rolled the transaction back; one that fails on a
      // constraint leaves it open.
      if (depth > 0) db.exec(`rollback to ${name}; release ${name}`);
      else if (db.isTransaction) db.exec("rollback");
      throw error;
    }
  }

  const getTask = (id: string) => one<TaskRow>("select * from tasks where id = ?", id);
  const event = (id: string, from: TaskState | null, to: TaskState, note: string | null) =>
    run("insert into task_events (task_id, at, from_state, to_state, note) values (?, ?, ?, ?, ?)", id, now(), from, to, note);

  function write(task: TaskRow, patch: Patch): boolean {
    const to = patch.state;
    const moving = to !== undefined && to !== task.state;
    if (moving && !canMove(task.state, to)) throw new IllegalMove(task.id, task.state, to);
    // Only a job ends refunded, and the move that refunds it is the one that knows how it ended.
    if (moving && to === "refunded" && (patch.outcome ?? task.outcome) == null) throw new Error(`Task ${task.id} ends refunded only with its outcome.`);
    const fields: [string, Value][] = Object.entries(patch).map(([k, v]) => [k, v ?? null]);
    if (moving) {
      fields.push(["failed_from", to === "failed" ? task.state : null]);
      if (patch.attempts === undefined) fields.push(["attempts", 0]);
      if (patch.next_at === undefined) fields.push(["next_at", 0]);
    }
    if (fields.length === 0) return true;
    const changed = Number(run(`update tasks set ${fields.map(([k]) => `${k} = ?`).join(", ")}, updated_at = ? where id = ? and state = ?`, ...fields.map(([, v]) => v), now(), task.id, task.state).changes) === 1;
    if (changed && moving) event(task.id, task.state, to, to === "failed" ? (patch.error ?? null) : null);
    return changed;
  }

  return {
    db,
    tx,
    agents: {
      add: (row: Omit<AgentRow, "created_at" | "evidence">) =>
        run("insert into agents (agent_id, wallet, key_name, kind, status, evidence, created_at) values (?, ?, ?, ?, ?, null, ?)", row.agent_id, row.wallet, row.key_name, row.kind, row.status, now()),
      get: (agentId: string) => one<AgentRow>("select * from agents where agent_id = ?", agentId),
      byWallet: (wallet: string) => one<AgentRow>("select * from agents where lower(wallet) = lower(?)", wallet),
      list: () => all<AgentRow>("select * from agents order by cast(agent_id as integer)"),
      idle: (kind: AgentKind) => all<AgentRow>("select * from agents where kind = ? and status = 'idle' order by created_at", kind),
      setStatus: (agentId: string, status: AgentRow["status"]) => run("update agents set status = ? where agent_id = ?", status, agentId),
      /** Moves the agent from one status to another only if it is still in the first; false when another caller won. */
      swap: (agentId: string, from: AgentRow["status"], to: AgentRow["status"]) => Number(run("update agents set status = ? where agent_id = ? and status = ?", to, agentId, from).changes) === 1,
      setEvidence: (agentId: string, evidence: string) => run("update agents set evidence = ? where agent_id = ?", evidence, agentId),
      /** Keeps a runtime the agent recorded, so its reports can be checked against it after the next release. */
      recordRuntime: (row: Omit<RuntimeRow, "recorded_at">) =>
        run("insert into agent_runtimes (agent_id, evidence_hash, measurement, evidence, tx, block, recorded_at) values (?, ?, ?, ?, ?, ?, ?) on conflict (agent_id, evidence_hash) do nothing", row.agent_id, row.evidence_hash, row.measurement, row.evidence, row.tx, row.block, now()),
      /** Every runtime the agent recorded, newest first. */
      runtimes: (agentId: string) => all<RuntimeRow>("select * from agent_runtimes where agent_id = ? order by block desc", agentId),
      /** After a wallet rotation: the agent's new key and address. The rotation records evidence for the new wallet itself. */
      rekey: (agentId: string, wallet: string, keyName: string) => Number(run("update agents set wallet = ?, key_name = ? where agent_id = ?", wallet, keyName, agentId).changes) === 1,
    },
    pending: {
      add: (keyName: string, wallet: string, kind: AgentKind) => run("insert into pending (key_name, wallet, kind, created_at) values (?, ?, ?, ?)", keyName, wallet, kind, now()),
      list: () => all<PendingRow>("select * from pending order by created_at"),
      registering: (keyName: string, block: number) => run("update pending set block = ? where key_name = ?", block, keyName),
      remove: (keyName: string) => run("delete from pending where key_name = ?", keyName),
    },
    quotes: {
      add: (row: Omit<QuoteRow, "created_at" | "status" | "bill" | "private" | "sized"> & { bill?: string | null; private?: string | null; sized?: string | null }) =>
        run("insert into quotes (id, product, agent_id, client, caller, terms, terms_hash, message, price, bill, private, sized, expires_at, status, created_at) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'open', ?)", row.id, row.product, row.agent_id, row.client, row.caller, row.terms, row.terms_hash, row.message, row.price, row.bill ?? null, row.private ?? null, row.sized ?? null, row.expires_at, now()),
      get: (id: string) => one<QuoteRow>("select * from quotes where id = ?", id),
      byTermsHash: (hash: string) => one<QuoteRow>("select * from quotes where terms_hash = ?", hash.toLowerCase()),
      /** Marks the quote accepted once; a second caller gets false. A quote is used once, whatever happens next. */
      accept: (id: string) => Number(run("update quotes set status = 'accepted' where id = ? and status = 'open'", id).changes) === 1,
      expire: () => run("update quotes set status = 'expired' where status = 'open' and expires_at < ?", now()),
      expireFor: (agentId: string) => Number(run("update quotes set status = 'expired' where agent_id = ? and status = 'open'", agentId).changes),
      openFor: (agentId: string) => all<QuoteRow>("select * from quotes where agent_id = ? and status = 'open' and expires_at >= ?", agentId, now()),
      openTotal: () => Number(one<{ n: number }>("select count(*) as n from quotes where status = 'open' and expires_at >= ?", now())!.n),
      openCount: (client: string, caller: string) => Number(one<{ n: number }>("select count(*) as n from quotes where lower(client) = lower(?) and caller = ? and status = 'open' and expires_at >= ?", client, caller, now())!.n),
      /** Quotes nobody accepted, gone for `age` seconds. Accepted terms stay: their hash and address are on chain. */
      prune: (age: number) => Number(run("delete from quotes where status != 'accepted' and expires_at < ? and id not in (select quote_id from tasks)", now() - age).changes),
      /** Removes an open quote nobody took, such as one of a bundle that could not be quoted whole. */
      drop: (id: string) => void run("delete from quotes where id = ? and status = 'open' and id not in (select quote_id from tasks)", id),
    },
    tasks: {
      add: (row: NewTask) =>
        tx(() => {
          run(
            "insert into tasks (id, product, quote_id, engagement_id, agent_id, client, job_id, payment_key, signature, parent, brief, state, grok_launch, created_at, updated_at) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
            row.id, row.product, row.quote_id, row.engagement_id, row.agent_id, row.client, row.job_id, row.payment_key, row.signature, row.parent, row.brief, row.state, row.grokLaunch ?? null, now(), now(),
          );
          event(row.id, null, row.state, null);
        }),
      // Consume the authorization before contacting Grok. Recovery must never depend on an intact provider response.
      claimGrok: (id: string, revision: string) => run("update tasks set grok_launch = null where id = ? and state = 'working' and grok_launch = ?", id, revision).changes === 1,
      get: getTask,
      byPaymentKey: (key: string) => one<TaskRow>("select * from tasks where payment_key = ?", key),
      forQuote: (quoteId: string) => one<TaskRow>("select * from tasks where quote_id = ?", quoteId),
      inState: (...states: TaskState[]) => all<TaskRow>(`select * from tasks where state in (${states.map(() => "?").join(",")}) order by created_at`, ...states),
      forAgent: (agentId: string) => all<TaskRow>("select * from tasks where agent_id = ? order by created_at", agentId),
      /** Paid jobs whose report is still held: those whose acceptance is not yet deep enough on chain to release it. */
      unreleased: () => all<TaskRow>("select * from tasks where state = 'paid' and released_at is null and job_id is not null order by created_at"),
      children: (parent: string) => all<TaskRow>("select * from tasks where parent = ? order by created_at", parent),
      /** Newest first. `before` is the cursor after which a page goes on: the last row's created_at and id. */
      list: ({ state, product, client, agentId, before, limit = 50 }: { state?: TaskState; product?: Product; client?: string; agentId?: string; before?: { at: number; id: string }; limit?: number }) => {
        const filters: [string, Value[]][] = ([["state = ?", state], ["product = ?", product], ["lower(client) = lower(?)", client], ["agent_id = ?", agentId]] as const).filter(([, v]) => v !== undefined).map(([sql, v]) => [sql, [v as Value]]);
        if (before) filters.push(["(created_at < ? or (created_at = ? and id > ?))", [before.at, before.at, before.id]]);
        const where = filters.length ? `where ${filters.map(([sql]) => sql).join(" and ")}` : "";
        return all<TaskRow>(`select * from tasks ${where} order by created_at desc, id limit ?`, ...filters.flatMap(([, v]) => v), limit);
      },
      /** How many of this client's jobs count toward the desk's limit, as LAPSE_RULE says. */
      lapsed: (client: string) =>
        Number(
          one<{ n: number }>(
            "select count(*) as n from tasks t join quotes q on q.id = t.quote_id where lower(t.client) = lower(?) and t.product = 'job' and (t.outcome = 'unfunded' or (json_extract(q.terms, '$.review.reviewer') <> 'council' and (t.outcome = 'silence' or (t.outcome = 'rejected' and exists (select 1 from task_events e where e.task_id = t.id and e.to_state = 'working')))))",
            client,
          )!.n,
        ),
      /**
       * Started jobs whose bond went to their client, oldest first: rejected by any reviewer, overturned on appeal, or
       * given up for any reason, from the moment the agent gave up. From `since` on, and only `client`'s where it is given.
       */
      bondsLost: ({ since = 0, client }: { since?: number; client?: string } = {}) =>
        all<{ id: string; at: number }>(
          `select id, at from (
             select t.id, (select max(e.at) from task_events e where e.task_id = t.id and e.to_state in ('refunded', 'failed')) as at
             from tasks t join quotes q on q.id = t.quote_id
             where t.product = 'job' and t.parent is null and t.job_id is not null and (? is null or lower(t.client) = lower(?))
               and coalesce(json_extract(q.terms, '$.review.workerBond'), '') <> '0'
               and exists (select 1 from task_events e where e.task_id = t.id and e.to_state = 'working')
               and ((t.state = 'failed' and (t.outcome is null or t.outcome in ('conceded', 'rejected'))) or (t.state = 'refunded' and t.outcome in ('rejected', 'overturned')))
           ) where at >= ? order by at`,
          client ?? null,
          client ?? null,
          since,
        ),
      /** When the task last moved to a state that ends it. */
      endedAt: (id: string) => one<{ at: number | null }>("select max(at) as at from task_events where task_id = ? and to_state in ('paid', 'refunded', 'failed')", id)!.at,
      /**
       * Whether this client ever paid an agent for a job: one that held its whole price and its agreed bond, was accepted
       * and was paid out. The registry takes an acceptance of a job that holds nothing, which is none of that.
       */
      paidBefore: (client: string) => !!one("select 1 from tasks where lower(client) = lower(?) and product = 'job' and earned = 1 limit 1", client),
      /** Whether any client has. */
      anyPaid: () => !!one("select 1 from tasks where product = 'job' and earned = 1 limit 1"),
      /** Runner hires recorded since `since`, of one client's or of every client's: what the test machine's daily limits count. */
      runnerSince: (since: number, client?: string) =>
        Number(one<{ n: number }>(`select count(*) as n from tasks t join quotes q on q.id = t.quote_id where t.parent is null and t.created_at >= ? and json_extract(q.terms, '$.runner') = 1${client ? " and lower(t.client) = lower(?)" : ""}`, since, ...(client ? [client] : []))!.n),
      /** How many job hires were accepted from `since` on. */
      jobsSince: (since: number) => Number(one<{ n: number }>("select count(*) as n from tasks where product = 'job' and parent is null and created_at >= ?", since)!.n),
      /** This client's jobs that wait for its funds: accepted and not open yet, or open and not funded. */
      unfunded: (client: string) => all<TaskRow>("select * from tasks where lower(client) = lower(?) and product = 'job' and state in ('opening', 'awaiting_funds')", client),
      /** Jobs on Shipped whose ending is not recorded yet: delivered and waiting, or settled without an outcome. */
      openOutcomes: () => all<TaskRow>("select * from tasks where product = 'job' and job_id is not null and outcome is null and state in ('delivered', 'paid') order by created_at"),
      /** Failed jobs the registry has not shown settled yet: the agent's concede is still to land. */
      unconceded: () => all<TaskRow>("select * from tasks where state = 'failed' and product = 'job' and job_id is not null and outcome is null order by created_at"),
      /** Whether another hire under the same engagement goes on: a team's seats share one, which ends with the last of them. */
      engagementShared: (task: Pick<TaskRow, "id" | "engagement_id">) => one("select 1 from tasks where engagement_id = ? and id != ? and parent is null and engagement_ended_at is null", task.engagement_id, task.id) !== undefined,
      /** Failed tasks whose engagement is on chain and not ended yet. */
      unended: () => all<TaskRow>("select * from tasks where state = 'failed' and parent is null and engagement_id is not null and engagement_ended_at is null order by created_at"),
      counts: () => all<{ product: Product; state: TaskState; n: number }>("select product, state, count(*) as n from tasks group by product, state"),
      /** Writes a patch; a state in it must be a legal move from the task's current state. Throws IllegalMove if not. */
      update: (id: string, patch: Patch) => {
        const task = getTask(id);
        if (!task) throw new Error(`No task ${id}.`);
        write(task, patch);
      },
      /** Moves the task only if it is still in `from`: false when it was not, so two callers never both move it. */
      move: (id: string, from: TaskState, to: TaskState, patch: Omit<Patch, "state"> = {}, note?: string) => {
        if (!canMove(from, to)) throw new IllegalMove(id, from, to);
        const task = getTask(id);
        if (!task || task.state !== from) return false;
        const moved = write(task, { ...patch, state: to });
        if (moved && note) run("update task_events set note = ? where rowid = (select max(rowid) from task_events where task_id = ?)", note, id);
        return moved;
      },
      note: (id: string, note: string) => {
        const task = getTask(id);
        if (task) event(id, task.state, task.state, note);
      },
      events: (id: string) => all<TaskEvent>("select task_id, at, from_state, to_state, note from task_events where task_id = ? order by rowid", id),
      /** Children of these tasks, newest first, after the cursor `before` (created_at and id of the last row seen). */
      page: ({ parents, before, limit }: { parents: readonly string[]; before?: { at: number; id: string }; limit: number }) => {
        if (parents.length === 0) return [];
        const marks = parents.map(() => "?").join(",");
        const after = before ? "and (created_at < ? or (created_at = ? and id < ?))" : "";
        return all<TaskRow>(`select * from tasks where parent in (${marks}) ${after} order by created_at desc, id desc limit ?`, ...parents, ...(before ? [before.at, before.at, before.id] : []), limit);
      },
      /** Removes what a client wrote and what came back from these tasks. The rows stay for the accounts. */
      forget: (ids: readonly string[]) => {
        for (const id of ids) run("update tasks set brief = null, grok_launch = null, deliverable = null, report = null, envelope = null, delivery = null, notice = null, updated_at = ? where id = ?", now(), id);
      },
      /** How many of these tasks still hold content `forget` removes. */
      remembered: (ids: readonly string[]) =>
        ids.length === 0 ? 0 : Number(one<{ n: number }>(`select count(*) as n from tasks where id in (${ids.map(() => "?").join(",")}) and (brief is not null or deliverable is not null or report is not null or envelope is not null or delivery is not null or notice is not null)`, ...ids)!.n),
    },
    seats: {
      /** The holding that is not released yet, if any: there is at most one per agent. */
      live: (agentId: string) => one<HoldingRow>("select * from seat_holdings where agent_id = ? and state != 'released'", agentId),
      get: (id: string) => one<HoldingRow>("select * from seat_holdings where id = ?", id),
      inState: (...states: HoldingState[]) => all<HoldingRow>(`select * from seat_holdings where state in (${states.map(() => "?").join(",")}) order by opened_at`, ...states),
      forAgent: (agentId: string) => all<HoldingRow>("select * from seat_holdings where agent_id = ? order by opened_at", agentId),
      add: (row: Pick<HoldingRow, "id" | "agent_id" | "client" | "opened_at" | "ends_at" | "billed_through">) =>
        run("insert into seat_holdings (id, agent_id, client, state, opened_at, ends_at, billed_through, updated_at) values (?, ?, ?, 'active', ?, ?, ?, ?)", row.id, row.agent_id, row.client.toLowerCase(), row.opened_at, row.ends_at, row.billed_through, now()),
      /** Writes the patch, only while the holding is in `from` when one is given. False when it was not. */
      set: (id: string, patch: HoldingPatch, from?: HoldingState) => {
        const fields = Object.entries(patch).map(([k, v]): [string, Value] => [k, v ?? null]);
        const guard = from ? " and state = ?" : "";
        return Number(run(`update seat_holdings set ${[...fields.map(([k]) => `${k} = ?`), "updated_at = ?"].join(", ")} where id = ?${guard}`, ...fields.map(([, v]) => v), now(), id, ...(from ? [from] : [])).changes) === 1;
      },
      periods: (holdingId: string) => all<PeriodRow>("select * from seat_periods where holding_id = ? order by start_at, created_at", holdingId),
      period: (taskId: string) => one<PeriodRow>("select * from seat_periods where task_id = ?", taskId),
      addPeriod: (row: Omit<PeriodRow, "ended_at" | "settled" | "created_at">) =>
        run("insert or ignore into seat_periods (task_id, holding_id, agent_id, start_at, end_at, fee, usage, ended_at, settled, created_at) values (?, ?, ?, ?, ?, ?, ?, null, 0, ?)", row.task_id, row.holding_id, row.agent_id, row.start_at, row.end_at, row.fee, row.usage, now()),
      cut: (taskId: string, at: number) => Number(run("update seat_periods set ended_at = ? where task_id = ? and ended_at is null", at, taskId).changes) === 1,
      settle: (taskId: string) => run("update seat_periods set settled = 1 where task_id = ?", taskId),
      unsettled: () => all<PeriodRow>("select * from seat_periods where settled = 0 order by created_at"),
      /** A usage notice, kept once per key. True when it is new. */
      notice: (holdingId: string, key: string, text: string) => Number(run("insert or ignore into seat_notices (holding_id, key, at, text) values (?, ?, ?, ?)", holdingId, key, now(), text).changes) === 1,
      notices: (holdingId: string) => all<{ key: string; at: number; text: string }>("select key, at, text from seat_notices where holding_id = ? order by at", holdingId),
    },
    close: () => {
      if (db.isOpen) db.close();
    },
  };
}

export type Store = ReturnType<typeof openStore>;
