import { createHmac } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { formatUnits } from "viem";
import type { AgentPool } from "./agents.ts";
import { formatTime } from "./client/checks.ts";
import type { Config } from "./config.ts";
import type { Mail } from "./email.ts";
import type { Need } from "./funding.ts";
import { scrub, type Logger } from "./log.ts";
import type { KeyAlert } from "./deskkey.ts";
import { plural } from "./plural.ts";
import type { Till } from "./settlement.ts";
import type { Store } from "./store.ts";

/** What the worker raises about its jobs. */
export type JobAlertKind = "job_made_good" | "part_refund" | "funding" | "concede_failing" | "delivery_stuck";
export type AlertKind = "paused" | "loop_failing" | "release_stuck" | "movement_stuck" | "mail_paused" | "funding" | "indexer_lag" | "attestation_failing" | "rotation_stopped" | "checkpoint_failing" | "backup_stale" | "job_made_good" | "part_refund" | "concede_failing" | "delivery_stuck" | "workroom_not_destroyed" | "runner_offline" | "board_stopped" | "board_cap" | "board_job" | "model_key_moved" | "model_key_last" | "model_keys_out" | "model_key_refused" | "stop_failing" | "holding_short" | "holding_open" | "bond_pool" | "funding_unread";

/** Something only a person can resolve. `key` names the one thing, so a condition is raised once and cleared once. */
export interface Alert {
  kind: AlertKind;
  key: string;
  detail: string;
  since: number;
  /** For agents' wallets short of one token on one chain, how many: they are one alert. */
  wallets?: number;
}

/** Passes of one loop that fail in a row before it needs a person: a minute at the loops' pace. */
const LOOP_FAILURES = 4;
/** How long a decided till movement may go without reaching the chain. */
const MOVEMENT_STUCK = 1_800;
/** How long an agent's attestation may keep failing. */
const ATTESTATION_FAILING = 600;
/** How long a wallet rotation may go unfinished: the agent takes no new work until it is done. */
const ROTATION_STOPPED = 900;
/** Checkpoints of one agent that fail in a row before it needs a person: three hours at the hourly pace. */
const CHECKPOINT_FAILURES = 3;
/** Funding needs read the chain for every wallet, so while none is open they are read at most this often. */
const FUNDING_EVERY = 600;
/** A funding alert for several wallets is sent again when the wallets in it change, at most this often. */
const FUNDING_AGAIN = 600;
/** Alerts about a client's money that has not moved as decided. */
const MONEY = new Set<string>(["movement_stuck", "job_made_good", "concede_failing"] satisfies AlertKind[]);
/**
 * Webhook events kept in the store for another try while the receiver is down, a restart included. When one sort is
 * full, its own oldest go: however many wallets need funding, no alert about a client's money is lost for them.
 */
const PENDING = { money: 1_000, funding: 100, other: 100 };
const sortOf = (kind: string): keyof typeof PENDING => (kind === "funding" ? "funding" : MONEY.has(kind) ? "money" : "other");
const EVENTS = "create table if not exists alert_events (id integer primary key autoincrement, body text not null)";
/** What the last pass found raised, kept beside the events so a restart neither repeats nor forgets them. */
const RAISED = "create table if not exists alert_raised (key text primary key, alert text not null)";
/** Which wallets each alert for several was last sent for, and when, so a restart neither repeats nor forgets a change. */
const TOLD = "create table if not exists alert_told (key text primary key, wallets text not null, at integer not null)";

/**
 * Empties the webhook's waiting events, as a restore does: they describe the desk the backup was taken from. A raised
 * alert among them is forgotten too, so the receiver is never sent a "cleared" for a "raised" it never got.
 */
export function dropWaitingEvents(db: DatabaseSync): number {
  db.exec(EVENTS);
  db.exec(RAISED);
  const waiting = db.prepare("select body from alert_events").all() as { body: string }[];
  for (const { body } of waiting) {
    const { event, alert } = JSON.parse(body) as { event: string; alert: Alert };
    if (event === "raised") db.prepare("delete from alert_raised where key = ?").run(alert.key);
  }
  return Number(db.prepare("delete from alert_events").run().changes);
}

/** Whether an alert asks for funds for the pool's agents, which take jobs and runs, as `fundingAlerts` keys them. */
export const poolFunding = (alert: { kind: string; key: string }) => alert.kind === "funding" && alert.key.endsWith(":pool");

/**
 * Funding needs as alerts. The desk's wallet and the card wallet each have their own. Agents of one kind short of one
 * token on one chain share one: a hire of a hundred seats, or a rise in what gas costs, is one thing to act on.
 */
function fundingAlerts(needs: readonly Need[], since: (key: string) => number, members: Map<string, string>): Alert[] {
  const groups = Map.groupBy(needs, (n) => `funding:${n.chain}:${n.token}:${n.agent === undefined ? n.address : n.agent === "seat" ? "seats" : "pool"}`);
  return [...groups].map(([key, list]) => {
    const [n] = list as [Need];
    if (n.agent !== undefined) members.set(key, [...new Set(list.map((x) => x.address.toLowerCase()))].sort().join(","));
    const unread = list.filter((x) => x.units === null).length;
    const total = formatUnits(list.reduce((sum, x) => sum + BigInt(x.units ?? 0), 0n), n.decimals);
    const detail =
      list.length > 1
        ? `${list.length} ${n.agent} agents' wallets hold too little ${n.token} on ${n.chain}: send ${total} ${n.token} in all${unread ? `, and ${plural(unread, "balance")} could not be read` : ""}. Run ops funding for each wallet and its amount.`
        : n.amount === null
          ? `${n.why}: its ${n.token} on ${n.chain} could not be read.`
          : `${n.why}: send ${n.amount} ${n.token} on ${n.chain} to ${n.address}.`;
    return { kind: "funding", key, detail, since: since(key), ...(n.agent === undefined ? {} : { wallets: list.length }) };
  });
}

/**
 * The one place that decides what needs a person: stuck seat releases, a loop that keeps failing, till movements that
 * do not reach the chain, paused seat mail, funding floors not met or a job's agent short of gas, indexer lag,
 * attestations and checkpoints that keep failing, wallet rotations left unfinished, scheduled backups that stopped,
 * the desk's model on a later key, on its last or out of keys, and clients an agent paid back, or still owes, for a job that
 * settled before its bond. Each pass compares what holds now with what held before: a new
 * condition is logged at warn and a resolved one at info, and both go to the webhook when one is set, as JSON signed
 * with the shared secret. Events the webhook has not taken wait in the store, so a restart sends them at its first pass.
 */
export function attention({ config, store, till, mail, pool, funding, indexer, backups, jobs = () => [], workrooms = () => [], board = () => [], trading = () => [], paused = () => null, model = () => [], holdings, bondPool = () => [], log, send = fetch, now = () => Math.floor(Date.now() / 1000) }: {
  config: Pick<Config, "publicUrl" | "alerts">;
  store: Store;
  till: Pick<Till, "stuck">;
  mail: Pick<Mail, "pauses">;
  pool: Pick<AgentPool, "failing" | "rotations">;
  funding: () => Promise<Need[]>;
  /** The indexer's lag check, once the record is mounted. */
  indexer?: () => Promise<{ ok: boolean; detail: string }>;
  /** The backup schedule: stale once its newest backup is older than twice `every`. */
  backups?: { every: number; dir: string; newest: () => number | null };
  /** The worker's alerts about jobs (src/worker.ts): agents short of gas for a job's next step, clients paid back or owed. */
  jobs?: () => { kind: JobAlertKind; key: string; detail: string; since: number }[];
  /** Workrooms that could not be destroyed (src/workroom/launcher.ts), each until an operator removes it. */
  workrooms?: () => { kind: "workroom_not_destroyed" | "runner_offline"; key: string; detail: string; since: number }[];
  /** Automatic board work (src/board/auto.ts): taking stopped, a cap reached, or a job only the operator can settle. */
  board?: () => { kind: "board_stopped" | "board_cap" | "board_job"; key: string; detail: string; since: number }[];
  /** Seat trading (src/trading/seat.ts): a client's Stop trading that has not closed everything after two runs. */
  trading?: () => { kind: "stop_failing"; key: string; detail: string; since: number }[];
  /** The operator's pause (src/pause.ts), raised for as long as it lasts so it cannot be forgotten. */
  paused?: () => { since: number; reason: string } | null;
  /** The desk's model keys (src/deskkey.ts): on the backup, none left, or one refused. */
  model?: () => KeyAlert[];
  /** Pinned holdings (src/pinned/holdings.ts): a wallet holding less than it bought, or a buy with no outcome. */
  holdings?: () => Promise<{ kind: "holding_short" | "holding_open"; key: string; detail: string; since: number }[]>;
  /** The bond pool's own (src/pool/pool.ts): readers that keep disagreeing, a send with no outcome, floors it cannot fund. */
  bondPool?: () => { key: string; detail: string; since: number }[];
  log: Logger;
  send?: typeof fetch;
  now?: () => number;
}) {
  const loops = new Map<string, { failures: number; since: number; error: string }>();
  const checkpoints = new Map<string, { failures: number; since: number; error: string }>();
  const started = now();
  store.db.exec(EVENTS);
  store.db.exec(RAISED);
  store.db.exec(TOLD);
  // A condition raised before a restart that cleared meanwhile is sent as cleared; one that still holds is not raised again.
  let raised = new Map((store.db.prepare("select alert from alert_raised").all() as { alert: string }[]).map((r) => JSON.parse(r.alert) as Alert).map((a) => [a.key, a]));
  let needs: { at: number; list: Need[] } | null = null;
  /** The funding pass that failed, while it fails: the wallets' balances, and so what they can take on, are unknown. */
  let unread: { since: number; error: string } | null = null;
  let checkedAt: number | null = null;

  async function current(): Promise<Alert[]> {
    const at = now();
    const alerts: Alert[] = [];
    for (const [name, loop] of loops) {
      if (loop.failures >= LOOP_FAILURES) alerts.push({ kind: "loop_failing", key: `loop:${name}`, detail: `The ${name} loop failed ${loop.failures} passes in a row: ${loop.error}`, since: loop.since });
    }
    for (const h of store.seats.inState("releasing").filter((h) => h.wipe_attempts >= 3)) {
      alerts.push({ kind: "release_stuck", key: `seat:${h.agent_id}`, detail: `Seat ${h.agent_id}'s release failed ${plural(h.wipe_attempts, "time")}: ${h.wipe_error ?? "no reason recorded"}`, since: h.updated_at });
    }
    for (const { payment, error } of till.stuck(at - MOVEMENT_STUCK)) {
      alerts.push({ kind: "movement_stuck", key: `payment:${payment.id}`, detail: `The ${payment.want} of task ${payment.task_id}'s payment has not reached the chain${error ? `: ${error}` : "."}`, since: payment.updated_at });
    }
    const pause = paused();
    if (pause) alerts.push({ kind: "paused", key: "paused", detail: `The desk is paused and takes no new quote, accept or paid hire: ${pause.reason}. Work already accepted goes on. Run ops resume to take work again.`, since: pause.since });
    for (const p of mail.pauses()) alerts.push({ kind: "mail_paused", key: `mail:${p.agentId}`, detail: `Sending from seat ${p.agentId} is paused because ${p.reason}.`, since: p.at });
    for (const f of pool.failing()) {
      if (at - f.since >= ATTESTATION_FAILING) alerts.push({ kind: "attestation_failing", key: `agent:${f.agentId}`, detail: `Agent ${f.agentId}'s evidence has not been renewed or recorded: ${f.error}`, since: f.since });
    }
    for (const r of pool.rotations()) {
      if (at - r.startedAt >= ROTATION_STOPPED) alerts.push({ kind: "rotation_stopped", key: `rotation:${r.agentId}`, detail: `Agent ${r.agentId}'s wallet rotation began at ${formatTime(r.startedAt)} and has not finished, so the agent takes no new work. Run ops rotate ${r.agentId} again: it carries on from the step it reached.`, since: r.startedAt });
    }
    // An open need, or balances that could not be read, are read again every pass, so either clears as soon as it can.
    if (!needs || needs.list.length || unread || at - needs.at >= FUNDING_EVERY) {
      const prior = needs?.list ?? [];
      needs = {
        at,
        list: await funding().then((list) => {
          unread = null;
          return list;
        }, (error: Error) => {
          log.warn("alerts: funding needs not read", { error });
          unread ??= { since: at, error: String(error?.message ?? error).slice(0, 200) };
          return prior;
        }),
      };
    }
    const read = needs.at;
    members.clear();
    alerts.push(...fundingAlerts(needs.list, (key) => raised.get(key)?.since ?? read, members));
    if (unread) alerts.push({ kind: "funding_unread", key: "funding:unread", detail: `The desk could not read its wallets' balances (${unread.error.replace(/\.$/, "")}). The funding needs listed are from before, so a wallet that ran short since is not among them.`, since: unread.since });
    for (const j of jobs()) alerts.push(j);
    for (const w of workrooms()) alerts.push(w);
    for (const b of board()) alerts.push({ ...b, since: raised.get(b.key)?.since ?? b.since });
    for (const t of trading()) alerts.push(t);
    for (const m of model()) alerts.push(m);
    for (const h of (await holdings?.().catch((error: Error) => (log.warn("alerts: pinned holdings not read", { error }), []))) ?? []) alerts.push({ ...h, since: raised.get(h.key)?.since ?? h.since });
    for (const b of bondPool()) alerts.push({ kind: "bond_pool", ...b });
    const lag = await indexer?.().catch(() => ({ ok: false, detail: "The indexer's lag could not be read." }));
    if (lag && !lag.ok) alerts.push({ kind: "indexer_lag", key: "indexer", detail: lag.detail, since: raised.get("indexer")?.since ?? at });
    for (const [agentId, c] of checkpoints) {
      if (c.failures >= CHECKPOINT_FAILURES) alerts.push({ kind: "checkpoint_failing", key: `checkpoint:${agentId}`, detail: `Agent ${agentId}'s checkpoint failed ${c.failures} times in a row: ${c.error}`, since: c.since });
    }
    if (backups?.every) {
      const newest = backups.newest();
      const stale = (newest ?? started) + 2 * backups.every;
      if (at > stale) alerts.push({ kind: "backup_stale", key: "backup", detail: newest === null ? `No scheduled backup is in ${backups.dir}, and one was due every ${backups.every} seconds.` : `The newest scheduled backup in ${backups.dir} is from ${new Date(newest * 1000).toISOString()}, more than twice SA_BACKUP_EVERY (${backups.every} seconds) ago.`, since: stale });
    }
    // Error text can quote an RPC URL with its key: details are scrubbed as log lines are, before they are kept or sent.
    return alerts.map((a) => ({ ...a, detail: scrub(a.detail) }));
  }

  const sign = (body: string, at: number) => createHmac("sha256", config.alerts.secret!).update(`${at}.${body}`).digest("hex");

  async function deliver() {
    if (!config.alerts.webhook) return;
    const pending = store.db.prepare("select id, body from alert_events order by id").all() as { id: number; body: string }[];
    for (const [i, { id, body }] of pending.entries()) {
      const at = now();
      try {
        const res = await send(config.alerts.webhook, { method: "POST", headers: { "content-type": "application/json", "x-shipped-agents-signature": `t=${at},v1=${sign(body, at)}` }, body, redirect: "error", signal: AbortSignal.timeout(10_000) });
        if (!res.ok) throw new Error(`The webhook answered ${res.status}.`);
      } catch (error) {
        log.warn("alerts: webhook not delivered", { pending: pending.length - i, error });
        return;
      }
      store.db.prepare("delete from alert_events where id = ?").run(id);
    }
  }

  function event(state: "raised" | "cleared", alert: Alert) {
    if (state === "raised") log.warn(`alert: ${alert.kind}`, { key: alert.key, detail: alert.detail, since: alert.since });
    else log.info(`alert cleared: ${alert.kind}`, { key: alert.key });
    if (!config.alerts.webhook) return;
    const sort = sortOf(alert.kind);
    const same = (store.db.prepare("select id, json_extract(body, '$.alert.kind') as kind from alert_events order by id").all() as { id: number; kind: string }[]).filter((e) => sortOf(e.kind) === sort);
    const over = same.slice(0, Math.max(0, same.length - PENDING[sort] + 1));
    for (const { id } of over) store.db.prepare("delete from alert_events where id = ?").run(id);
    if (over.length) log.warn("alerts: webhook events dropped while it was down", { dropped: over.length, sort });
    store.db.prepare("insert into alert_events (body) values (?)").run(JSON.stringify({ event: state, alert, desk: config.publicUrl, at: now() }));
  }

  /** The wallets short in each alert for several, as the last pass found them. */
  const members = new Map<string, string>();
  const tell = (key: string) => store.db.prepare("insert into alert_told (key, wallets, at) values (?, ?, ?) on conflict (key) do update set wallets = excluded.wallets, at = excluded.at").run(key, members.get(key)!, now());
  /**
   * Whether an alert for several wallets now names other wallets than it was last sent for, long enough ago to send it
   * again: some short then may be met and others short now. One raised before its wallets were kept is taken as sent for
   * those it names now.
   */
  function changed({ key }: Alert) {
    const short = members.get(key);
    if (short === undefined) return false;
    const last = store.db.prepare("select wallets, at from alert_told where key = ?").get(key) as { wallets: string; at: number } | undefined;
    if (!last) {
      tell(key);
      return false;
    }
    return last.wallets !== short && now() - last.at >= FUNDING_AGAIN;
  }

  let passing: Promise<void> = Promise.resolve();
  /** A recheck waiting for the pass before it: however many are asked for meanwhile, one pass reads the needs again. */
  let rechecking: Promise<void> | null = null;
  function pass(): Promise<void> {
    const next = passing.catch(() => {}).then(async () => {
      try {
        const found = new Map((await current()).map((a) => [a.key, a]));
        store.tx(() => {
          for (const [key, alert] of found) {
            if (raised.has(key) && !changed(alert)) continue;
            event("raised", alert);
            if (members.has(key)) tell(key);
          }
          for (const [key, alert] of raised) {
            if (found.has(key)) continue;
            event("cleared", alert);
            store.db.prepare("delete from alert_told where key = ?").run(key);
          }
          store.db.exec("delete from alert_raised");
          for (const [key, alert] of found) store.db.prepare("insert into alert_raised (key, alert) values (?, ?)").run(key, JSON.stringify(alert));
        });
        raised = found;
        checkedAt = now();
      } finally {
        // Events kept from before a restart go out at the first pass, even one whose reads fail.
        await deliver();
      }
    });
    passing = next;
    return next;
  }

  return {
    /** What one loop pass did: failures in a row raise `loop_failing`; a pass that works clears it. */
    loop(name: string, error?: unknown) {
      if (error === undefined) return void loops.delete(name);
      const prior = loops.get(name);
      loops.set(name, { failures: (prior?.failures ?? 0) + 1, since: prior?.since ?? now(), error: ((error as Error).message ?? String(error)).slice(0, 300) });
    },
    /** What one of an agent's checkpoints did: failures in a row raise `checkpoint_failing`; one that works clears it. */
    checkpoint(agentId: string, error?: unknown) {
      if (error === undefined) return void checkpoints.delete(agentId);
      const prior = checkpoints.get(agentId);
      checkpoints.set(agentId, { failures: (prior?.failures ?? 0) + 1, since: prior?.since ?? now(), error: ((error as Error).message ?? String(error)).slice(0, 300) });
    },
    /** One pass: what needs a person now, against what did before. Passes run one after another. */
    pass,
    /**
     * Something just made a wallet need money, such as a seat that started or a top-up that settled: the funding needs
     * are read again and a pass runs now, rather than at the next scheduled read.
     */
    recheck() {
      if (rechecking) return rechecking;
      rechecking = passing.catch(() => {}).then(() => {
        rechecking = null;
        needs = null;
        return pass();
      });
      return rechecking;
    },
    /** What needed a person at the last pass. */
    list: () => ({ alerts: [...raised.values()], checkedAt }),
  };
}

export type Attention = ReturnType<typeof attention>;
