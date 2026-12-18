import type { DatabaseSync } from "node:sqlite";

const SCHEMA = `
create table if not exists trade_actions (
  id integer primary key autoincrement,
  holding_id text not null, agent_id text not null, account text not null, network text not null,
  at integer not null, source text not null, task_id text, kind text not null,
  market text, buy integer, size text, price text, tif text, reduce_only integer, oid integer, leverage integer,
  counted integer not null default 0, decision text not null, reason text, code text,
  signer text, nonce integer, state text, result text, cloid text
);
create index if not exists trade_actions_holding on trade_actions(holding_id, at);
create table if not exists trade_fills (
  holding_id text not null, id text not null, market text not null, buy integer not null, size text not null,
  price text not null, fee text not null, closed_pnl text not null, time integer not null, oid integer not null, hash text,
  primary key (holding_id, id)
);
create table if not exists trade_marks (
  holding_id text not null, period text not null, at integer not null, value text not null,
  -- How many of the period's ledger entries the value already includes: only the ones after them count as moved.
  seen integer not null,
  primary key (holding_id, period)
);
-- A stop holds for the seat until the holder's signed resume lifts it: renewals and a wipe of the seat's data leave it.
-- Until a round of it ends flat, the desk tries again, waiting longer while nothing changes.
create table if not exists trade_stops (
  holding_id text not null, at integer not null, by text not null, lifted_at integer,
  flat_at integer, tries integer not null default 0, tried_at integer, error text,
  wait integer, seen text, blocked text
);
create index if not exists trade_stops_holding on trade_stops(holding_id, lifted_at);
-- Orders the agent placed, by their action, that a read of the account showed no longer rest: filled, cancelled
-- outside the desk, or, for one whose answer was lost, never placed.
create table if not exists trade_gone (
  holding_id text not null, action_id integer not null, at integer not null,
  primary key (holding_id, action_id)
);
create table if not exists trade_nonces (signer text primary key, last integer not null);
`;

/** Who asked for an action: the agent through its tools, the client through Stop trading, or the desk winding down. */
export type Source = "agent" | "client" | "desk";
export type Decision = "refused" | "signed";
export type ActionState = "resting" | "filled" | "done" | "error" | "unknown";

export interface ActionRow {
  id: number;
  holding_id: string;
  agent_id: string;
  account: string;
  network: string;
  at: number;
  source: Source;
  task_id: string | null;
  kind: "order" | "cancel" | "margin";
  market: string | null;
  buy: number | null;
  size: string | null;
  price: string | null;
  tif: string | null;
  reduce_only: number | null;
  oid: number | null;
  leverage: number | null;
  /** 1 for an order the hourly limit counts: one that may open or grow a position, and a spot sale. */
  counted: number;
  decision: Decision;
  reason: string | null;
  code: string | null;
  signer: string | null;
  nonce: number | null;
  /** Null between signing and the venue's answer: a restart there leaves it unknown until the account is read. */
  state: ActionState | null;
  result: string | null;
  /** An order's client order id, recorded before it is sent. */
  cloid: string | null;
}

export interface FillRow {
  holding_id: string;
  id: string;
  market: string;
  buy: number;
  size: string;
  price: string;
  fee: string;
  closed_pnl: string;
  time: number;
  oid: number;
  hash: string | null;
}

export type NewAction = Omit<ActionRow, "id" | "state" | "result" | "signer" | "nonce" | "cloid"> & { signer?: string | null; nonce?: number | null; cloid?: string | null };

/** One of the agent's orders that may still rest on the venue, as the record has it. */
export interface RestingRow {
  id: number;
  at: number;
  /** The nonce it was signed with: the venue's time in milliseconds when it was signed. */
  nonce: number | null;
  /** Null while the venue's answer to it is unknown: it is found by its client order id. */
  oid: number | null;
  cloid: string | null;
  market: string;
  reduce_only: number;
  account: string;
  network: string;
}

/** The orders signed for a holding: whether an order on the account is one of them, by venue id or client order id. */
export interface Ours {
  has(order: { oid: number; cloid: string | null }): boolean;
  size: number;
}

/** A signed order that has a client order id and whose answer was lost, or that a read showed gone. */
export interface UnresolvedRow {
  id: number;
  at: number;
  nonce: number | null;
  oid: number | null;
  cloid: string;
  market: string;
  account: string;
  network: string;
  gone: number;
}

/** A signed order whose answer never came, which may still land until its action expires: any time in force. */
export interface UnansweredRow {
  id: number;
  at: number;
  nonce: number | null;
  cloid: string;
  market: string;
  buy: number;
  size: string;
  price: string;
  reduce_only: number;
  account: string;
  network: string;
}

/** A stop as the desk keeps it, with how its rounds went. */
export interface StopRow {
  at: number;
  by: Source;
  flat_at: number | null;
  tries: number;
  tried_at: number | null;
  error: string | null;
  /** Seconds after the last run before the desk runs the stop again. */
  wait: number | null;
  /** What the last run left open, to tell whether the next one changed anything. */
  seen: string | null;
  /** Why the desk does not run the stop again until the client stops trading again: `not_approved`. */
  blocked: string | null;
}

/** The trading record: every action the guard decided, every fill of an order it signed, the value marks and stops. */
export function tradeStore(db: DatabaseSync) {
  db.exec(SCHEMA);
  const columns = new Set((db.prepare("pragma table_info(trade_actions)").all() as { name: string }[]).map((c) => c.name));
  if (!columns.has("cloid")) db.exec("alter table trade_actions add column cloid text");
  const stopColumns = new Set((db.prepare("pragma table_info(trade_stops)").all() as { name: string }[]).map((c) => c.name));
  for (const [name, type] of [["flat_at", "integer"], ["tries", "integer not null default 0"], ["tried_at", "integer"], ["error", "text"], ["wait", "integer"], ["seen", "text"], ["blocked", "text"]] as const) if (!stopColumns.has(name)) db.exec(`alter table trade_stops add column ${name} ${type}`);
  const one = <T>(sql: string, ...args: (string | number | null)[]) => db.prepare(sql).get(...args) as T | undefined;
  const all = <T>(sql: string, ...args: (string | number | null)[]) => db.prepare(sql).all(...args) as T[];
  const run = (sql: string, ...args: (string | number | null)[]) => db.prepare(sql).run(...args);

  return {
    add(a: NewAction): number {
      const r = run(
        "insert into trade_actions (holding_id, agent_id, account, network, at, source, task_id, kind, market, buy, size, price, tif, reduce_only, oid, leverage, counted, decision, reason, code, signer, nonce, cloid) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        a.holding_id, a.agent_id, a.account, a.network, a.at, a.source, a.task_id, a.kind, a.market, a.buy, a.size, a.price, a.tif, a.reduce_only, a.oid, a.leverage, a.counted, a.decision, a.reason, a.code, a.signer ?? null, a.nonce ?? null, a.cloid ?? null,
      );
      return Number(r.lastInsertRowid);
    },
    settle(id: number, state: ActionState, result: unknown, oid: number | null = null) {
      run("update trade_actions set state = ?, result = ?, oid = coalesce(?, oid) where id = ?", state, JSON.stringify(result), oid, id);
    },
    /** An action logged as signed that was never sent: the venue's reader refused it first. It counts for nothing. */
    unsent(id: number, error: string) {
      run("update trade_actions set state = 'error', result = ?, counted = 0 where id = ?", JSON.stringify({ error, sent: false }), id);
    },
    /** The client order id of the agent's order with venue id `oid`, if it was placed with one. */
    cloidOf: (holdingId: string, oid: number) => one<{ cloid: string | null }>("select cloid from trade_actions where holding_id = ? and kind = 'order' and decision = 'signed' and oid = ? order by id desc limit 1", holdingId, oid)?.cloid ?? null,
    actions: (holdingId: string, since = 0) => all<ActionRow>("select * from trade_actions where holding_id = ? and at >= ? order by id", holdingId, since),
    /** Orders the hourly limit counts, signed for the holding since `since`; refused ones are not. */
    counted: (holdingId: string, since: number) => one<{ n: number }>("select count(*) as n from trade_actions where holding_id = ? and decision = 'signed' and counted = 1 and at >= ?", holdingId, since)!.n,
    /** The agent's requests since `since`, refused ones included. */
    attempts: (holdingId: string, since: number) => one<{ n: number }>("select count(*) as n from trade_actions where holding_id = ? and source = 'agent' and kind != 'margin' and at >= ?", holdingId, since)!.n,
    /** Venue order ids of the orders signed for the holding: the agent's own, as against the client's. */
    oids: (holdingId: string) => new Set(all<{ oid: number }>("select distinct oid from trade_actions where holding_id = ? and kind = 'order' and decision = 'signed' and oid is not null", holdingId).map((r) => r.oid)),
    /** Which orders on the account were signed for the holding, by venue id or by client order id. */
    ours(holdingId: string): Ours {
      const rows = all<{ oid: number | null; cloid: string | null }>("select oid, cloid from trade_actions where holding_id = ? and kind = 'order' and decision = 'signed'", holdingId);
      const oids = new Set(rows.flatMap((r) => (r.oid === null ? [] : [r.oid])));
      const cloids = new Set(rows.flatMap((r) => (r.cloid === null ? [] : [r.cloid])));
      return { has: (o) => oids.has(o.oid) || (o.cloid !== null && cloids.has(o.cloid)), size: rows.length };
    },
    unsettled: (holdingId: string) => all<ActionRow>("select * from trade_actions where holding_id = ? and decision = 'signed' and state is null order by id", holdingId),

    addFill(f: FillRow): boolean {
      return run("insert or ignore into trade_fills (holding_id, id, market, buy, size, price, fee, closed_pnl, time, oid, hash) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)", f.holding_id, f.id, f.market, f.buy, f.size, f.price, f.fee, f.closed_pnl, f.time, f.oid, f.hash).changes > 0;
    },
    fills: (holdingId: string, fromMs = 0) => all<FillRow>("select * from trade_fills where holding_id = ? and time >= ? order by time, id", holdingId, fromMs),
    lastFill: (holdingId: string) => one<{ t: number | null }>("select max(time) as t from trade_fills where holding_id = ?", holdingId)!.t,

    /**
     * The account's value at the first checked read of a period, kept, with how many of the period's ledger entries it
     * already includes: the period's losses are measured from it. A second mark for the period keeps the first.
     */
    mark(holdingId: string, period: string, at: number, value: bigint, seen: number) {
      run("insert or ignore into trade_marks (holding_id, period, at, value, seen) values (?, ?, ?, ?, ?)", holdingId, period, at, value.toString(), seen);
      return one<{ at: number; value: string; seen: number }>("select at, value, seen from trade_marks where holding_id = ? and period = ?", holdingId, period)!;
    },
    markOf: (holdingId: string, period: string) => one<{ at: number; value: string; seen: number }>("select at, value, seen from trade_marks where holding_id = ? and period = ?", holdingId, period) ?? null,

    /** Stops the seat's trading; a second stop keeps the first. */
    stop(holdingId: string, at: number, by: Source) {
      run("insert into trade_stops (holding_id, at, by) select ?1, ?2, ?3 where not exists (select 1 from trade_stops where holding_id = ?1 and lifted_at is null)", holdingId, at, by);
    },
    stopped: (holdingId: string) => one<{ at: number; by: Source }>("select at, by from trade_stops where holding_id = ? and lifted_at is null order by at limit 1", holdingId) ?? null,
    /** The stop in force with how its rounds went, or null. */
    stopOf: (holdingId: string) => one<StopRow>("select at, by, flat_at, tries, tried_at, error, wait, seen, blocked from trade_stops where holding_id = ? and lifted_at is null order by at limit 1", holdingId) ?? null,
    /** How a round of the stop in force ended: flat, or with what is still open. */
    tried(holdingId: string, at: number, flat: boolean, error: string | null, next: { wait: number | null; seen: string | null; blocked: string | null } = { wait: null, seen: null, blocked: null }) {
      run("update trade_stops set tries = tries + 1, tried_at = ?, flat_at = case when ? then ? else null end, error = ?, wait = ?, seen = ?, blocked = ? where holding_id = ? and lifted_at is null", at, flat ? 1 : 0, at, error, next.wait, next.seen, next.blocked, holdingId);
    },
    /** Every seat whose stop is in force and has not ended flat. */
    unfinished: () => all<{ holding_id: string } & StopRow>("select holding_id, at, by, flat_at, tries, tried_at, error, wait, seen, blocked from trade_stops where lifted_at is null and flat_at is null order by at"),
    resume(holdingId: string, at: number) {
      run("update trade_stops set lifted_at = ? where holding_id = ? and lifted_at is null", at, holdingId);
    },
    stops: (holdingId: string) => all<{ at: number; by: Source; lifted_at: number | null }>("select at, by, lifted_at from trade_stops where holding_id = ? order by at", holdingId),

    /**
     * The agent's orders that may still rest: signed, and answered as resting or not answered at all (lost, or a restart
     * between signing and the answer), and neither cancelled by the desk nor seen gone in a later read of the account.
     * Each comes with its account and network, which name the key it was signed with.
     */
    resting: (holdingId: string) =>
      all<RestingRow>(
        `select a.id, a.at, a.nonce, a.oid, a.cloid, a.market, a.reduce_only, a.account, a.network from trade_actions a
         where a.holding_id = ?1 and a.kind = 'order' and a.decision = 'signed'
           and ((a.state = 'resting' and a.oid is not null) or ((a.state is null or a.state = 'unknown') and a.cloid is not null and coalesce(a.tif, '') != 'Ioc'))
           and not exists (select 1 from trade_actions c where c.holding_id = ?1 and c.kind = 'cancel' and c.state = 'done'
             and ((a.oid is not null and c.oid = a.oid) or (a.cloid is not null and c.cloid = a.cloid)))
           and not exists (select 1 from trade_gone g where g.holding_id = ?1 and g.action_id = a.id)
         order by a.id`,
        holdingId,
      ),
    /**
     * Signed orders with a client order id that a read has to settle: those whose answer was lost, and those a read
     * showed gone, in case one shows on the account after all.
     */
    unresolved: (holdingId: string) =>
      all<UnresolvedRow>(
        `select a.id, a.at, a.nonce, a.oid, a.cloid, a.market, a.account, a.network,
           exists (select 1 from trade_gone g where g.holding_id = ?1 and g.action_id = a.id) as gone
         from trade_actions a
         where a.holding_id = ?1 and a.kind = 'order' and a.decision = 'signed' and a.cloid is not null
           and (a.state is null or a.state = 'unknown' or exists (select 1 from trade_gone g where g.holding_id = ?1 and g.action_id = a.id))
         order by a.id`,
        holdingId,
      ),
    /**
     * Signed orders whose answer never came, an immediate one included, that no read has found or given up on: until
     * their action expires each may still land, and Stop counts it as open.
     */
    unanswered: (holdingId: string) =>
      all<UnansweredRow>(
        `select a.id, a.at, a.nonce, a.cloid, a.market, a.buy, a.size, a.price, a.reduce_only, a.account, a.network from trade_actions a
         where a.holding_id = ?1 and a.kind = 'order' and a.decision = 'signed' and a.cloid is not null
           and (a.state is null or a.state = 'unknown')
           and not exists (select 1 from trade_gone g where g.holding_id = ?1 and g.action_id = a.id)
           and not exists (select 1 from trade_actions c where c.holding_id = ?1 and c.kind = 'cancel' and c.state = 'done' and c.cloid = a.cloid)
         order by a.id`,
        holdingId,
      ),
    /** An order whose answer was lost, or that a read showed gone, found resting on the account by its client order id. */
    found(holdingId: string, id: number, oid: number) {
      run("update trade_actions set oid = coalesce(oid, ?), state = case when state is null or state = 'unknown' then 'resting' else state end where id = ?", oid, id);
      run("delete from trade_gone where holding_id = ? and action_id = ?", holdingId, id);
    },
    gone(holdingId: string, actionId: number, at: number) {
      run("insert or ignore into trade_gone (holding_id, action_id, at) values (?, ?, ?)", holdingId, actionId, at);
    },

    /** A venue nonce for `signer`: the time in milliseconds, and always above the last one it signed with. */
    nonce(signer: string, nowMs: number): number {
      const last = one<{ last: number }>("select last from trade_nonces where signer = ?", signer)?.last ?? 0;
      const next = Math.max(nowMs, last + 1);
      run("insert into trade_nonces (signer, last) values (?, ?) on conflict (signer) do update set last = excluded.last", signer, next);
      return next;
    },

    wipe(holdingId: string) {
      for (const table of ["trade_actions", "trade_fills", "trade_marks", "trade_stops", "trade_gone"]) run(`delete from ${table} where holding_id = ?`, holdingId);
    },
    left: (holdingId: string) => {
      const n = one<{ n: number }>("select (select count(*) from trade_actions where holding_id = ?1) + (select count(*) from trade_fills where holding_id = ?1) + (select count(*) from trade_marks where holding_id = ?1) + (select count(*) from trade_stops where holding_id = ?1) + (select count(*) from trade_gone where holding_id = ?1) as n", holdingId)!.n;
      return n ? [`${n} trading records`] : [];
    },
  };
}

export type TradeStore = ReturnType<typeof tradeStore>;
