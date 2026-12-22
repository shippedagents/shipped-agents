import { randomUUID } from "node:crypto";
import { formatUnits, getAddress, type Address } from "viem";
import { USDG } from "./chain.ts";
import { assetOf, chainRegistry } from "./chains.ts";
import type { SeatSettings } from "./config.ts";
import { DeskError } from "./errors.ts";
import type { Books } from "./ledger.ts";
import { silent, type Logger } from "./log.ts";
import { BRAND_CSS, headersFor, LOCKUP } from "./pages.ts";
import { plural } from "./plural.ts";
import type { Usage as RunUsage } from "./runs.ts";
import type { Till } from "./settlement.ts";
import { termsOf, type SeatCaps } from "./quote.ts";
import type { Bill, UsageBill } from "./shapes.ts";
import type { HoldingRow, PeriodRow, Store, TaskRow } from "./store.ts";
import type { z } from "zod";
import type { tradingRecordSchema } from "./trading/shape.ts";

/**
 * What a seat uses, what it costs the client, and how that is paid.
 *
 * Usage is the model's cost for the seat's runs and what the agent spent from its wallet, which the desk's treasury
 * funds. Both are counted over time windows of the seat's agent: one agent serves one client at a time, and it is wiped
 * between clients. Spend counts in dollar stablecoins at one dollar a token; anything else the agent pays is listed and
 * not billed. A charge is the cost plus the markup (SA_USAGE_MARKUP_BPS), rounded up to a whole unit.
 *
 * Caps apply to each paid month: the month's charges for the model and for spend, each against its cap plus the
 * top-ups paid in that month. A month's cap is the one its terms carry, the client's own or the desk's when it was
 * quoted, held to the desk's cap now (SA_SEAT_MODEL_CAP, SA_SEAT_SPEND_CAP), whichever is lower. A client may also cap
 * every seat it holds together (`allSeats`), a cap of the wallet's that the latest seat month it signed for sets: the
 * charges of each of its active seats over its current month, against that cap plus the top-ups paid on them in those
 * months. Runs of its seats at once each hold part of that room while they run (`begin`). At SA_SEAT_WARN_PERCENT (80%)
 * the client is warned once; at a cap new messages and scheduled work wait, and a queued message is stopped as it
 * starts.
 *
 * Billing is in arrears. Each renewal bills the charges since the last bill (`billed_through`) up to the moment it was
 * quoted, less any credit from top-ups; what is used after that point goes on the next renewal. A top-up is usage paid
 * in advance: it raises the caps at once and is credited against the next bill. When the seat is released, what was
 * used since the last bill is settled against the credit left, and the rest of the credit goes back to the payer. Usage
 * nobody renews for beyond the credit is a cost to Shipped Agents, which the caps bound.
 *
 * Every amount is an integer in USDG's smallest unit (6 decimals).
 */

const TOPUP_TTL = 3_600;

export interface Metered {
  from: number;
  to: number;
  model: { turns: number; input: number; output: number; cacheRead: number; cacheWrite: number; cost: bigint };
  /** Each label and asset the agent paid in. `cost` is null for an asset that is not a dollar stablecoin. */
  spend: { label: string; chainId: number; asset: Address; symbol: string; amount: bigint; cost: bigint | null }[];
  cost: { model: bigint; spend: bigint };
}

export interface TopupRow {
  id: string;
  holding_id: string;
  agent_id: string;
  client: string;
  model: string;
  spend: string;
  amount: string;
  state: "open" | "paying" | "paid" | "void" | "expired";
  created_at: number;
  expires_at: number;
  paid_at: number | null;
  /** Credit used against a bill: this much of the top-up moves to revenue. */
  applied: string;
  /** 1 once the holding is released: what was not applied goes back. */
  closed: number;
  settled: number;
}

/**
 * How a seat message's run may go as it starts: refused at a cap, waiting for room the wallet's other running seats
 * hold, or granted. A grant says what the run may still pay from now (USDG units at cost), why it must wrap up when its
 * room is used, and is released when the run ends.
 */
export type SeatStart = { refused: string } | { wait: string } | SeatGrant;
export interface SeatGrant {
  spend: () => bigint;
  /** Remaining model allowance at cost, in USDG units, including unfinished requests. */
  model?: () => bigint;
  stop: () => string | null;
  release: () => void;
  /** What the agent is told when this grant, not the seat's own allowance, is what stops a payment. */
  why?: () => string | null;
}

export interface CapState {
  model: { used: bigint; cap: bigint; percent: number };
  spend: { used: bigint; cap: bigint; percent: number };
  /** Every seat the client holds together, when one of their months carries a cap across them; null otherwise. */
  allSeats: { used: bigint; cap: bigint; percent: number } | null;
  /** Set when a cap is reached: new messages are refused with `usage_cap` until a top-up or the next month. */
  reached: "model" | "spend" | "allSeats" | null;
  /** Why new work waits, when a cap is reached; first among `warnings` too. */
  refusal: string | null;
  warnings: string[];
}

const usdg = (units: bigint | string) => `${formatUnits(BigInt(units), 6)} USDG`;
const day = (unix: number) => new Date(unix * 1000).toISOString().slice(0, 10);
/** Nanodollars as USDG units, to the nearest. */
const micro = (nanos: number) => (BigInt(nanos) + 500n) / 1000n;
const percent = (used: bigint, cap: bigint) => (cap === 0n ? 100 : Number((used * 10_000n) / cap) / 100);

export type TopupRequest = { model: bigint; spend: bigint };

export function seatUsage({ store, books, runs, till, settings, log = silent, now = () => Math.floor(Date.now() / 1000) }: { store: Store; books: Books; runs: Pick<RunUsage, "usageFor" | "usageBetween" | "consumedFor" | "consumedBetween">; till: Till; settings: SeatSettings; log?: Logger; now?: () => number }) {
  const { db } = store;
  db.exec(`
    create table if not exists seat_topups (
      id text primary key, holding_id text not null, agent_id text not null, client text not null, model text not null,
      spend text not null, amount text not null, state text not null, created_at integer not null, expires_at integer not null,
      paid_at integer, applied text not null default '0', closed integer not null default 0, settled integer not null default 0
    );
    create index if not exists seat_topups_holding on seat_topups(holding_id, state);
    create table if not exists seat_caps_lowered (
      id integer primary key autoincrement, client text not null, month text, kind text not null, value text not null,
      at integer not null
    );
    create index if not exists seat_caps_lowered_month on seat_caps_lowered(month, kind);
    create index if not exists seat_caps_lowered_client on seat_caps_lowered(client, kind);
  `);
  const all = <T>(sql: string, ...args: (string | number)[]) => db.prepare(sql).all(...args) as T[];
  const one = <T>(sql: string, ...args: (string | number)[]) => db.prepare(sql).get(...args) as T | undefined;
  const run = (sql: string, ...args: (string | number | null)[]) => db.prepare(sql).run(...args);
  const registry = chainRegistry({});

  const charge = (cost: bigint) => cost + (cost * BigInt(settings.markupBps) + 9_999n) / 10_000n;

  /** A dollar stablecoin's amount in USDG units, or null for anything else. */
  function dollars(chainId: number, asset: Address, amount: bigint): bigint | null {
    if (getAddress(asset) === USDG) return amount;
    const spec = assetOf(registry, chainId, asset);
    if (!spec?.dollar) return null;
    return spec.decimals >= 6 ? amount / 10n ** BigInt(spec.decimals - 6) : amount * 10n ** BigInt(6 - spec.decimals);
  }

  function symbolOf(chainId: number, asset: Address) {
    if (getAddress(asset) === USDG) return "USDG";
    return assetOf(registry, chainId, asset)?.symbol ?? asset;
  }

  /** What the agent's runs cost and what it paid, from `from` up to but not including `to`. */
  function meter(agentId: string, from: number, to: number, mode: "invoice" | "limits" | "queue" = "invoice"): Metered {
    // An invoice bills the desk's key alone; caps count the client's own key too, as a limit on that use.
    const u = runs.usageBetween(agentId, from, to, mode === "invoice" ? "billed" : "all");
    // Intake can queue behind a live turn. Settled costs, failed turns and orphaned holds still count.
    const queuedBehind = mode === "queue" ? [...reserved].find(([, run]) => run.agentId === agentId)?.[0] : undefined;
    const cost = mode !== "invoice" && settings.modelReserve ? (BigInt(runs.consumedBetween(agentId, from, to, queuedBehind)) + 999n) / 1000n : micro(u.costNanos);
    const model = { turns: u.turns, input: u.input, output: u.output, cacheRead: u.cacheRead, cacheWrite: u.cacheWrite, cost };
    const spent = new Map<string, Metered["spend"][number]>();
    for (const p of books(agentId).payments((e) => e.kind === "payment" && e.at >= from && e.at < to)) {
      if (p.status === "failed") continue;
      const label = p.mark ?? "unmarked";
      const asset = getAddress(p.asset);
      const key = `${label}:${p.chainId}:${asset}`;
      const entry = spent.get(key) ?? { label, chainId: p.chainId, asset, symbol: symbolOf(p.chainId, asset), amount: 0n, cost: dollars(p.chainId, asset, 0n) };
      entry.amount += BigInt(p.amount);
      entry.cost = dollars(p.chainId, asset, entry.amount);
      spent.set(key, entry);
    }
    const spend = [...spent.values()].sort((x, y) => x.label.localeCompare(y.label) || x.chainId - y.chainId || x.asset.localeCompare(y.asset));
    return { from, to, model, spend, cost: { model: model.cost, spend: spend.reduce((sum, s) => sum + (s.cost ?? 0n), 0n) } };
  }

  /** What one task's run cost and paid so far, at cost in USDG units: the model, and dollar stablecoins paid. */
  function meterTask(task: TaskRow): { model: bigint; spend: bigint } {
    let spend = 0n;
    for (const p of books(task.agent_id).payments((e) => e.scope === `task:${task.id}` && e.kind === "payment")) {
      if (p.status !== "failed") spend += dollars(p.chainId, getAddress(p.asset), BigInt(p.amount)) ?? 0n;
    }
    return { model: settings.modelReserve ? (BigInt(runs.consumedFor(task.id)) + 999n) / 1000n : micro(runs.usageFor(task.id).costNanos), spend };
  }

  /** What one task paid so far, at cost in USDG units: the dollar stablecoins its agent paid for it, failed ones aside. */
  const paidBy = (task: TaskRow) => meterTask(task).spend;
  const paidOf = (taskId: string) => {
    const task = store.tasks.get(taskId);
    return task ? paidBy(task) : 0n;
  };

  const byHolding = db.prepare("select * from seat_topups where holding_id = ? order by created_at, id");
  const topups = (holdingId: string) => byHolding.all(holdingId) as unknown as TopupRow[];
  const paidIn = (holdingId: string, from: number, to: number) => topups(holdingId).filter((t) => t.state === "paid" && t.paid_at! >= from && t.paid_at! < to);
  const credit = (holdingId: string) => topups(holdingId).filter((t) => t.state === "paid" && t.closed === 0).reduce((sum, t) => sum + BigInt(t.amount) - BigInt(t.applied), 0n);

  /** Uses up to `amount` of the holding's credit, oldest top-up first. Returns what it used. */
  function applyCredit(holdingId: string, amount: bigint): bigint {
    let left = amount;
    for (const t of topups(holdingId).filter((t) => t.state === "paid" && t.closed === 0)) {
      if (left === 0n) break;
      const free = BigInt(t.amount) - BigInt(t.applied);
      const take = free < left ? free : left;
      if (take === 0n) continue;
      run("update seat_topups set applied = ? where id = ?", (BigInt(t.applied) + take).toString(), t.id);
      left -= take;
    }
    return amount - left;
  }

  const lower = (a: bigint, b: bigint) => (a < b ? a : b);

  /** The caps a month's terms carry, or null for terms quoted before they carried any. */
  function termsCaps(period: PeriodRow): SeatCaps | null {
    const task = store.tasks.get(period.task_id);
    const row = task ? store.quotes.get(task.quote_id) : undefined;
    return row ? (termsOf(row).caps ?? null) : null;
  }

  /** The lowest the client lowered a month's cap of `kind` to, by signed actions in it; null when it lowered none. */
  const loweredIn = (month: string, kind: "model" | "spend") => {
    const row = one<{ v: string | null }>("select cast(min(cast(value as integer)) as text) as v from seat_caps_lowered where month = ? and kind = ?", month, kind);
    return row?.v ? BigInt(row.v) : null;
  };

  /** A month's caps before top-ups: its terms', held to the desk's caps now and to any the client lowered in it. */
  function base(period: PeriodRow) {
    const own = termsCaps(period);
    const cap = (kind: "model" | "spend") => {
      const desk = kind === "model" ? settings.modelCap : settings.spendCap;
      const signed = own ? lower(BigInt(own[kind]), desk) : desk;
      const lowered = loweredIn(period.task_id, kind);
      return lowered === null ? signed : lower(signed, lowered);
    };
    return { model: cap("model"), spend: cap("spend") };
  }

  /** What the top-ups paid during a month added to each of its caps. */
  function raisedIn(holdingId: string, period: Pick<PeriodRow, "start_at" | "end_at">) {
    const paid = paidIn(holdingId, period.start_at, period.end_at);
    return { model: paid.reduce((s, t) => s + BigInt(t.model), 0n), spend: paid.reduce((s, t) => s + BigInt(t.spend), 0n) };
  }

  /** The most that can be spent at cost before its charge passes `cap`. */
  function atCost(cap: bigint): bigint {
    let most = (cap * 10_000n) / (10_000n + BigInt(settings.markupBps));
    while (charge(most + 1n) <= cap) most++;
    while (most > 0n && charge(most) > cap) most--;
    return most;
  }

  /** Each wallet's cap across its seats as last read, with the latest seat month and lowering it was read through. */
  const walletCaps = new Map<string, { through: string; cap: bigint | null }>();
  /**
   * The cap a wallet set across its seats: the one in the latest seat month it paid for whose terms carry one, or the
   * one it lowered it to since, kept until it signs another, whichever seat carried it and whatever state that seat is
   * in now. Null when it set none.
   */
  function walletCap(client: string): bigint | null {
    const wallet = client.toLowerCase();
    // Seat months are only ever added and their terms never change, so an answer holds until the wallet's next month.
    const last = db.prepare("select p.rowid as n, p.task_id from seat_periods p join seat_holdings h on h.id = p.holding_id where h.client = ? order by p.rowid desc limit 1").get(wallet) as { n: number; task_id: string } | undefined;
    const lowered = one<{ id: number; value: string; at: number }>("select id, value, at from seat_caps_lowered where client = ? and kind = 'allSeats' order by id desc limit 1", wallet);
    const through = `${last ? `${last.n}:${last.task_id}` : ""}/${lowered?.id ?? ""}`;
    const kept = walletCaps.get(wallet);
    if (kept && kept.through === through) return kept.cap;
    const rows = db.prepare("select p.task_id from seat_periods p join seat_holdings h on h.id = p.holding_id where h.client = ? order by p.created_at desc, p.rowid desc").all(wallet) as { task_id: string }[];
    let signed: { cap: bigint; issued: number } | null = null;
    for (const { task_id } of rows) {
      const task = store.tasks.get(task_id);
      const quote = task ? store.quotes.get(task.quote_id) : undefined;
      const terms = quote ? termsOf(quote) : null;
      if (!terms?.caps?.allSeats) continue;
      signed = { cap: BigInt(terms.caps.allSeats), issued: terms.issuedAt };
      break;
    }
    // A cap signed in a quote issued after a lowering replaces it: the client signed it knowing. A lowering made once
    // that quote was out, whether before or after the client signed and the desk recorded it, holds against it, and the
    // lower of the two applies: a lowering never ends up raising the cap.
    const since = one<{ v: string | null }>("select cast(min(cast(value as integer)) as text) as v from seat_caps_lowered where client = ? and kind = 'allSeats' and at >= ?", wallet, signed?.issued ?? 0)?.v;
    const lowest = since ? BigInt(since) : null;
    const cap = signed === null ? lowest : lowest === null ? signed.cap : lower(signed.cap, lowest);
    walletCaps.set(wallet, { through, cap });
    return cap;
  }

  // Read every current month in one query, keeping the same first matching period as holdings.covering.
  const activeMonths = db.prepare(`
    select h.id, h.agent_id, p.start_at, p.end_at
    from seat_holdings h join seat_periods p on p.rowid = (
      select rowid from seat_periods
      where holding_id = h.id and start_at <= ? and end_at > ? and ended_at is null
      order by start_at, created_at limit 1
    )
    where h.client = ? and h.state = 'active' order by h.opened_at`);
  function activeOf(client: string, at: number) {
    return activeMonths.all(at, at, client.toLowerCase()) as { id: string; agent_id: string; start_at: number; end_at: number }[];
  }

  /**
   * Room a run of one of the wallet's seats holds against its cap across seats while it runs, in charge units, by
   * task: what it was granted less what it has used since, so two seats running at once never share the same room.
   * `at` is what the task had used when the grant was made: a retried run's earlier use is already in the month's.
   */
  const reserved = new Map<string, { client: string; agentId: string; grant: bigint; at: bigint }>();
  const chargeOf = (taskId: string) => {
    const task = store.tasks.get(taskId);
    if (!task) return 0n;
    const used = meterTask(task);
    return charge(used.model) + charge(used.spend);
  };
  const usedSince = (taskId: string) => {
    const r = reserved.get(taskId);
    return r ? chargeOf(taskId) - r.at : 0n;
  };
  /** What the wallet's other running seats still hold of their grants. */
  function heldByOthers(client: string, agentId: string): bigint {
    let sum = 0n;
    for (const [taskId, r] of reserved) {
      if (r.grant === 0n || r.client !== client.toLowerCase() || r.agentId === agentId) continue;
      const left = r.grant - usedSince(taskId);
      if (left > 0n) sum += left;
    }
    return sum;
  }

  /**
   * Every seat `client` holds together at `at`: the charges of each active seat over the month covering `at`, against
   * the wallet's cap across its seats plus every top-up paid on those seats in those months. Null when the wallet set
   * no such cap.
   */
  function across(client: string, at = now(), mode: "limits" | "queue" = "limits"): { used: bigint; cap: bigint; percent: number } | null {
    const ceiling = walletCap(client);
    if (ceiling === null) return null;
    let used = 0n;
    let raised = 0n;
    for (const month of activeOf(client, at)) {
      const m = meter(month.agent_id, month.start_at, Math.min(at + 1, month.end_at), mode);
      used += charge(m.cost.model) + charge(m.cost.spend);
      const r = raisedIn(month.id, month);
      raised += r.model + r.spend;
    }
    const cap = ceiling + raised;
    return { used, cap, percent: percent(used, cap) };
  }

  /**
   * The month's charges against its caps, for the period that covers `at`, and, with `all`, against the client's cap
   * across its seats.
   */
  function caps(holding: HoldingRow, period: PeriodRow, at = now(), { all = true, queue = false }: { all?: boolean; queue?: boolean } = {}): CapState {
    const mode = queue && settings.modelReserve ? "queue" : "limits";
    return checkCaps(holding, period, at, mode, all ? across(holding.client, at, mode) : null);
  }

  function checkCaps(holding: HoldingRow, period: PeriodRow, at: number, mode: "limits" | "queue", allSeats: CapState["allSeats"]): CapState {
    const to = Math.min(at + 1, period.end_at);
    const used = meter(holding.agent_id, period.start_at, to, mode);
    const own = base(period);
    const raised = raisedIn(holding.id, period);
    const model = { used: charge(used.cost.model), cap: own.model + raised.model };
    const spend = { used: charge(used.cost.spend), cap: own.spend + raised.spend };
    const minimum = settings.modelReserve;
    const state: CapState = { model: { ...model, percent: percent(model.used, model.cap) }, spend: { ...spend, percent: percent(spend.used, spend.cap) }, allSeats, reached: null, refusal: null, warnings: [] };
    for (const kind of ["model", "spend"] as const) {
      const c = state[kind];
      // A desk can offer model work with no spending allowance. The run still gets zero room for purchases.
      if (kind === "spend" && c.cap === 0n && c.used === 0n) continue;
      const what = kind === "model" ? "model usage" : "spending";
      if (c.used >= c.cap) {
        state.reached ??= kind;
        const text = minimum && kind === "model"
          ? `This seat has used or reserved ${usdg(c.used)} of its ${usdg(c.cap)} model allowance. New messages need room for a model request. Only measured use is billed.`
          : `This seat reached its ${what} allowance for the month: ${usdg(c.used)} of ${usdg(c.cap)}. New messages are refused until you top up or the next month starts on ${day(period.end_at)}.`;
        store.seats.notice(holding.id, `${kind}:100:${period.start_at}:${c.cap}`, text);
        state.refusal ??= text;
        state.warnings.push(text);
      } else if (c.percent >= settings.warnAt) {
        const text = `This seat ${minimum && kind === "model" ? "used or reserved" : "used"} ${Math.floor(c.percent)}% of its ${what} allowance for the month: ${usdg(c.used)} of ${usdg(c.cap)}. A top-up raises it.`;
        store.seats.notice(holding.id, `${kind}:${settings.warnAt}:${period.start_at}:${c.cap}`, text);
        state.warnings.push(text);
      }
    }
    const together = state.allSeats;
    if (together && together.used >= together.cap) {
      state.reached ??= "allSeats";
      const text = minimum
        ? `Your seats have used or reserved ${usdg(together.used)} of your ${usdg(together.cap)} cap. New messages need room for a model request. Only measured use is billed.`
        : `Your seats together reached the cap you set across them: ${usdg(together.used)} of ${usdg(together.cap)} this month. New messages to any of them are refused until you top one up or its next month starts.`;
      store.seats.notice(holding.id, `allSeats:100:${period.start_at}:${together.cap}`, text);
      state.refusal ??= text;
      state.warnings.push(text);
    } else if (together && together.percent >= settings.warnAt) {
      const text = `Your seats together ${minimum ? "used or reserved" : "used"} ${Math.floor(together.percent)}% of the cap you set across them: ${usdg(together.used)} of ${usdg(together.cap)} this month. A top-up on any of them raises it.`;
      store.seats.notice(holding.id, `allSeats:${settings.warnAt}:${period.start_at}:${together.cap}`, text);
      state.warnings.push(text);
    }
    if (minimum && !state.refusal) {
      if (model.cap - model.used < minimum) state.reached = "model";
      else if (together && together.cap - together.used < minimum) state.reached = "allSeats";
      if (state.reached) {
        const scope = state.reached === "model" ? "this seat's model cap" : "the cap across your seats";
        state.refusal = `A model request needs at least ${usdg(minimum)} available under ${scope}. An unfinished request holds room until its cost is known. Only measured use is billed.`;
      }
    }
    if (state.refusal) state.warnings = [state.refusal, ...state.warnings.filter((w) => w !== state.refusal)];
    return state;
  }

  /** What the seat may still pay this month against its own spending allowance alone, at cost. */
  function seatSpendRoom(holding: HoldingRow, period: PeriodRow, at = now()): bigint {
    const cap = base(period).spend + raisedIn(holding.id, period).spend;
    const spent = meter(holding.agent_id, period.start_at, Math.min(at + 1, period.end_at)).cost.spend;
    const most = atCost(cap);
    return most > spent ? most - spent : 0n;
  }

  /**
   * A seat message as its run starts or resumes. A message that has not started is refused at a cap it has reached,
   * with the cap's own words, as it would have been when it was sent. Under a cap across seats, the run is granted room
   * it holds while it runs, so the wallet's seats running at once never spend the same room: the room left across the
   * seats less what its other running seats hold, all of it when the wallet has no other active seat and half of it,
   * rounded up, otherwise. A desk reserving each model request grants up to the seat's own room instead and queues
   * the next seat while that grant keeps its model from starting. A run that resumes with the cap reached starts with
   * nothing, to wrap up. The grant bounds what the run may pay and, with what it pays, its model use.
   *
   * `spend` is what the run may still pay from now, read at each payment: the seat's own spending room as the run
   * started less what it has paid since, the month's room now, and what is left of its grant held to the wallet's room
   * across its seats now, whichever is least. `stop`, read at each turn, asks the run to deliver once that grant is used
   * or the month's model cap, as it is now, is reached.
   */
  function begin(holding: HoldingRow, period: PeriodRow, taskId: string, { started = false }: { started?: boolean } = {}): SeatStart {
    const at = now();
    const minimum = settings.modelReserve;
    if (minimum && [...reserved.values()].some((r) => r.agentId === holding.agent_id)) return { wait: "This seat already has a run under way." };
    // Admission and the grant are one synchronous decision. The callbacks below read live usage on every turn.
    const together = across(holding.client, at);
    const free = together ? together.cap - together.used - heldByOthers(holding.client, holding.agent_id) : 0n;
    if (minimum && together && free < minimum && [...reserved.values()].some((r) => r.client === holding.client.toLowerCase())) {
      return { wait: "Other seats hold the allowance needed for one model request." };
    }
    if (!started) {
      const state = checkCaps(holding, period, at, "limits", together);
      if (state.reached) return { refused: `${state.refusal} The message did not run, and nothing was charged for it.` };
    }
    // The seat's own room as the run starts, less what the run pays from then on: read from the month's meter alone, it
    // would miss every payment made once the month has ended, which falls outside the month. Read from the meter too,
    // so a cap the client lowers while the run goes on holds it at once.
    const room = seatSpendRoom(holding, period, at);
    const paidAt = paidOf(taskId);
    const own = () => {
      const since = paidOf(taskId) - paidAt;
      return lower(room > since ? room - since : 0n, seatSpendRoom(holding, period));
    };
    // The month's model cap, read at each turn, so a cap the client lowers mid-run stops the run there too.
    const modelStop = () => {
      const cap = base(period).model + raisedIn(holding.id, period).model;
      const used = charge(meter(holding.agent_id, period.start_at, Math.min(now() + 1, period.end_at), "limits").cost.model);
      return used >= cap ? `This seat reached its model usage allowance for the month: ${usdg(used)} of ${usdg(cap)}. Deliver what you have now; the client can top up or send the rest next month.` : null;
    };
    const modelRoom = () => {
      if (now() >= period.end_at) return 0n;
      const cap = base(period).model + raisedIn(holding.id, period).model;
      const used = meter(holding.agent_id, period.start_at, Math.min(now() + 1, period.end_at), "limits").cost.model;
      const most = atCost(cap);
      return most > used ? most - used : 0n;
    };
    const across_ = "This message used the room its seat had across your seats. Send the rest as a new message once your other seats' runs finish, or top up.";
    const release = () => void reserved.delete(taskId);
    if (!together) {
      if (minimum) reserved.set(taskId, { client: holding.client.toLowerCase(), agentId: holding.agent_id, grant: 0n, at: 0n });
      // No cap across the wallet's seats as the run starts, so it holds no share; one the client sets while it runs
      // holds it at its next payment and its next turn, to the room left under it.
      const room = () => {
        const wallet = across(holding.client);
        return wallet === null ? null : wallet.cap - wallet.used - heldByOthers(holding.client, holding.agent_id);
      };
      return {
        model: () => {
          const left = room();
          return left === null ? modelRoom() : lower(modelRoom(), left > 0n ? atCost(left) : 0n);
        },
        spend: () => {
          const left = room();
          return left === null ? own() : lower(own(), left > 0n ? atCost(left) : 0n);
        },
        stop: () => {
          const left = room();
          return left !== null && left <= 0n ? across_ : modelStop();
        },
        release,
      };
    }
    if (free <= 0n && together.cap > together.used) return { wait: "Other seats of this wallet hold the room left across its seats for runs under way." };
    const alone = !minimum && activeOf(holding.client, at).every((s) => s.id === holding.id);
    // A strict model request may need more than half the wallet's room. Hold no more than this seat can use, and
    // let another seat wait when that leaves no room instead of granting both an unusable fraction.
    const grant = free <= 0n ? 0n : minimum ? lower(free, charge(modelRoom()) + charge(own())) : alone ? free : (free + 1n) / 2n;
    reserved.set(taskId, { client: holding.client.toLowerCase(), agentId: holding.agent_id, grant, at: chargeOf(taskId) });
    // What is left of the grant, held to the room the wallet has across its seats now: a cap across seats the client
    // lowers while the run goes on holds the run at its next payment and its next turn.
    const left = () => {
      const share = grant - usedSince(taskId);
      const wallet = across(holding.client);
      return wallet === null ? share : lower(share, wallet.cap - wallet.used - heldByOthers(holding.client, holding.agent_id));
    };
    const available = () => {
      const room = left();
      return room > 0n ? atCost(room) : 0n;
    };
    return {
      model: () => lower(modelRoom(), available()),
      spend: () => lower(own(), available()),
      stop: () => (left() <= 0n ? across_ : modelStop()),
      release,
    };
  }

  /** What a renewal quoted now bills: the seat's fee and the usage since the last bill, less credit. */
  function bill(holding: HoldingRow, fee: bigint, cut = now()): Bill {
    const used = meter(holding.agent_id, holding.billed_through, cut);
    const cost = used.cost.model + used.cost.spend;
    const charged = charge(cost);
    const covered = credit(holding.id);
    const applied = covered < charged ? covered : charged;
    const due = charged - applied;
    return {
      fee: fee.toString(),
      usage: {
        from: holding.billed_through,
        to: cut,
        model: { turns: used.model.turns, inputTokens: used.model.input + used.model.cacheRead + used.model.cacheWrite, outputTokens: used.model.output, cost: used.cost.model.toString() },
        spend: used.spend.map((s) => ({ label: s.label, chainId: s.chainId, asset: s.asset, symbol: s.symbol, amount: s.amount.toString(), cost: s.cost === null ? null : s.cost.toString() })),
        cost: cost.toString(),
        markupBps: settings.markupBps,
        markup: (charged - cost).toString(),
        charge: charged.toString(),
        credit: applied.toString(),
        due: due.toString(),
      },
      total: (fee + due).toString(),
    };
  }

  /** A renewal opened: its bill is paid, so the usage it covered is billed and the credit it counted is used. */
  function billed(holding: HoldingRow, b: Bill) {
    if (!b.usage) return;
    store.tx(() => {
      const fresh = store.seats.get(holding.id)!;
      if (fresh.billed_through >= b.usage!.to) return;
      applyCredit(holding.id, BigInt(b.usage!.credit));
      store.seats.set(holding.id, { billed_through: b.usage!.to });
    });
  }

  /**
   * The holding is being released: what it used since the last bill is paid from the credit left, and every top-up
   * closes, so the rest goes back. Returns the usage nobody pays for.
   */
  function close(holding: HoldingRow, at = now()): { charge: bigint; credited: bigint; unbilled: bigint } {
    return store.tx(() => {
      const fresh = store.seats.get(holding.id)!;
      const open = topups(holding.id).filter((t) => t.state === "paid" && t.closed === 0);
      const used = meter(holding.agent_id, fresh.billed_through, at);
      const charged = charge(used.cost.model + used.cost.spend);
      const credited = open.length ? applyCredit(holding.id, charged) : 0n;
      run("update seat_topups set closed = 1 where holding_id = ? and state = 'paid'", holding.id);
      run("update seat_topups set state = 'expired' where holding_id = ? and state = 'open'", holding.id);
      store.seats.set(holding.id, { billed_through: Math.max(fresh.billed_through, at) });
      return { charge: charged, credited, unbilled: charged - credited };
    });
  }

  /** Moves each top-up's money as far as its credit says: what was applied to revenue, and once closed the rest back. */
  function settle() {
    for (const t of all<TopupRow>("select * from seat_topups where state = 'paid' and settled = 0 order by created_at")) {
      const payment = till.forTask(`topup:${t.id}`).at(-1);
      if (!payment || payment.state !== "held") {
        if (payment && payment.state !== "pending") run("update seat_topups set settled = 1 where id = ?", t.id);
        continue;
      }
      try {
        till.toward(payment.task_id, BigInt(t.applied), t.closed === 1, t.closed ? "Top-up credit not used goes back." : "Top-up credit used against usage.");
      } catch (error) {
        log.warn("usage: top-up movement will be retried", { topup: t.id, error });
      }
    }
  }

  /**
   * The client lowers caps mid-month, with its own signature: a seat's model or spending cap for the month it is in,
   * or its wallet's cap across seats until it signs another. Each only ever goes down, to an amount above zero: a cap
   * is raised by a top-up, or by the terms of a renewal. A seat's lowered caps hold for the rest of its month; a
   * renewal carries the caps the client signed. Nothing is changed unless every cap asked for is lower.
   */
  function lowerCaps(holding: HoldingRow, period: PeriodRow, request: Partial<Record<"model" | "spend" | "allSeats", bigint>>): (at?: number) => void {
    const kinds = (["model", "spend", "allSeats"] as const).filter((k) => request[k] !== undefined);
    if (!kinds.length) throw new DeskError(400, "bad_caps", "Name a cap to lower: model, spend or allSeats.");
    const refuse = () => {
      const month = base(period);
      const wallet = walletCap(holding.client);
      for (const kind of kinds) {
        const value = request[kind]!;
        if (kind === "allSeats") {
          if (value <= 0n) throw new DeskError(400, "bad_caps", "A cap across your seats is more than 0 USDG.");
          if (wallet !== null && value >= wallet) throw new DeskError(409, "not_lower", `Your seats together are capped at ${usdg(wallet)}, and a cap here only goes lower. Raise it with a top-up on one of your seats, or in the terms of your next seat or renewal. Nothing was changed.`);
          continue;
        }
        const what = kind === "model" ? "model use" : "spending";
        if (value <= 0n) throw new DeskError(400, "bad_caps", `A cap on ${what} is more than 0 USDG.`);
        if (value >= month[kind]) throw new DeskError(409, "not_lower", `This seat's ${what} is capped at ${usdg(month[kind])} this month before top-ups, and a cap here only goes lower. Raise it with a top-up. Nothing was changed.`);
      }
    };
    // Checked first, so a request that cannot be applied spends no signature, and again in the transaction that writes
    // it, so two lowerings checked side by side never leave the higher one in force.
    refuse();
    return (at = now()) => {
      store.tx(() => {
        refuse();
        for (const kind of kinds) run("insert into seat_caps_lowered (client, month, kind, value, at) values (?, ?, ?, ?, ?)", holding.client.toLowerCase(), kind === "allSeats" ? null : period.task_id, kind, request[kind]!.toString(), at);
      });
      log.info("seats: a client lowered caps", { seat: holding.agent_id, caps: kinds });
    };
  }

  function check(holding: HoldingRow, request: TopupRequest): bigint {
    const amount = request.model + request.spend;
    if (request.model < 0n || request.spend < 0n || amount < settings.topupMin) throw new DeskError(400, "bad_topup", `A top-up is at least ${usdg(settings.topupMin)} in all.`);
    if (amount > settings.topupMax) throw new DeskError(400, "bad_topup", `A top-up is at most ${usdg(settings.topupMax)}. Pay a larger one in parts.`);
    run("update seat_topups set state = 'expired' where holding_id = ? and state = 'open' and expires_at < ?", holding.id, now());
    if (all<TopupRow>("select * from seat_topups where holding_id = ? and state = 'open'", holding.id).length >= 3) throw new DeskError(429, "too_many_topups", "This seat has three top-ups waiting for payment. Pay one, or ask again once one expires: each lasts an hour.", 600);
    return amount;
  }

  const topupView = (t: TopupRow, publicUrl: string) => ({
    id: t.id,
    state: t.state,
    model: t.model,
    spend: t.spend,
    amount: t.amount,
    applied: t.applied,
    createdAt: t.created_at,
    expiresAt: t.expires_at,
    paidAt: t.paid_at,
    pay: t.state === "open" ? `${publicUrl}/v1/seats/${t.agent_id}/topups/${t.id}/pay` : null,
  });

  return {
    meter,
    charge,
    percent,
    paidBy,
    caps,
    across,
    walletCap,
    /** The caps a month runs under before top-ups: its terms', held to the desk's caps now, in USDG units. */
    monthCaps: base,
    lowerCaps,
    begin,
    bill,
    billed,
    close,
    settle,
    credit,
    topups,
    topupView,

    /** Whether a top-up can be ordered, before the holder's signature is spent on it. */
    check,

    /** A top-up order the holder pays over x402 within the hour. It raises the caps of the month it is paid in. */
    order(holding: HoldingRow, request: TopupRequest): TopupRow {
      const amount = check(holding, request);
      const id = randomUUID();
      run(
        "insert into seat_topups (id, holding_id, agent_id, client, model, spend, amount, state, created_at, expires_at) values (?, ?, ?, ?, ?, ?, ?, 'open', ?, ?)",
        id, holding.id, holding.agent_id, holding.client, request.model.toString(), request.spend.toString(), amount.toString(), now(), now() + TOPUP_TTL,
      );
      return one<TopupRow>("select * from seat_topups where id = ?", id)!;
    },

    get: (id: string) => one<TopupRow>("select * from seat_topups where id = ?", id),

    /** Verified and not settled yet: the order is taken and the payment held, in one transaction. */
    hold(id: string, payload: unknown, block: bigint): TopupRow {
      return store.tx(() => {
        const t = one<TopupRow>("select * from seat_topups where id = ?", id);
        if (!t) throw new DeskError(404, "unknown_topup", "No top-up has that id. Ask for a new one.");
        if (t.state !== "open") throw new DeskError(409, "topup_used", t.state === "paying" || t.state === "paid" ? "This top-up is already paid. Nothing more was charged." : "This top-up can no longer be paid. Ask for a new one. Nothing was charged.");
        if (t.expires_at < now()) throw new DeskError(410, "topup_expired", "This top-up expired. Ask for a new one. Nothing was charged.");
        const holding = store.seats.get(t.holding_id);
        if (holding?.state !== "active") throw new DeskError(410, "seat_ended", "This seat is not active, so it cannot be topped up. Nothing was charged.");
        run("update seat_topups set state = 'paying' where id = ?", id);
        try {
          till.hold({ taskId: `topup:${id}`, quoteId: `topup:${id}`, payload, block });
        } catch (error) {
          if (/UNIQUE/.test((error as Error).message)) throw new DeskError(409, "payment_used", "That payment authorization was already used. Nothing more was charged. Pay again from your wallet.");
          throw error;
        }
        return one<TopupRow>("select * from seat_topups where id = ?", id)!;
      });
    },

    /** The payment settled: the caps rise now. */
    paid(id: string, at = now()) {
      return Number(run("update seat_topups set state = 'paid', paid_at = ? where id = ? and state = 'paying'", at, id).changes) === 1;
    },

    /** The payment never settled. */
    voided(id: string) {
      return Number(run("update seat_topups set state = 'void' where id = ? and state = 'paying'", id).changes) === 1;
    },

    /**
     * Model use on the client's own key from `from` up to but not including `to`: its turns, and its cost at the
     * model's list prices, in USDG units. Nobody bills it here; the client's provider does.
     */
    onClientKey(agentId: string, from: number, to: number) {
      const u = runs.usageBetween(agentId, from, to, "client");
      return { turns: u.turns, cost: micro(u.costNanos) };
    },

    /** Model cost on the desk's key, model use on the client's own, and spend of one task, for the operator's accounts. */
    task(task: TaskRow) {
      const model = micro(runs.usageFor(task.id, "desk").costNanos);
      const clientKey = micro(runs.usageFor(task.id, "client").costNanos);
      const spend: Record<string, string> = {};
      for (const p of books(task.agent_id).payments((e) => e.scope === `task:${task.id}` && e.kind === "payment")) {
        if (p.status === "failed") continue;
        const key = `${p.mark ?? "unmarked"}:${p.chainId}:${getAddress(p.asset)}`;
        spend[key] = (BigInt(spend[key] ?? "0") + BigInt(p.amount)).toString();
      }
      return { model: model.toString(), clientKey: clientKey.toString(), spend };
    },
  };
}

export type SeatUsage = ReturnType<typeof seatUsage>;

type Statement = {
  agentId: string;
  client: string;
  asOf: number;
  markupBps: number;
  months: { start: number; end: number; endedAt: number | null; model: { cost: string; charge: string; cap: string; percent: number; turns: number; ownKey?: { turns: number; cost: string } }; spend: { items: { label: string; symbol: string; amount: string; cost: string | null }[]; charge: string; cap: string; percent: number } }[];
  bills: { fee: string; usage: UsageBill | null; total: string }[];
  unbilled: { from: number; to: number; charge: string };
  credit: string;
  allSeats: { used: string; cap: string } | null;
  topups: { amount: string; state: string; paidAt: number | null; applied: string }[];
  notices: { at: number; text: string }[];
  trading?: TradingRecord | null;
};

type TradingRecord = z.infer<typeof tradingRecordSchema>;

const time = (unix: number) => new Date(unix * 1000).toISOString().slice(0, 16).replace("T", " ") + " UTC";

/** The seat's trading on its statement: the mandate in words, the account's change, every order and refusal, every fill. */
function tradingSection(t: TradingRecord): string {
  const words = t.mandate ? `<table><tbody>${t.mandate.words.map((w) => `<tr><td>${escape(w.label)}</td><td>${escape(w.text)}</td></tr>`).join("")}</tbody></table>` : "<p>This month carries no trading mandate.</p>";
  const stopped = t.stopped ? `<p class="notice">Trading was stopped on ${escape(time(t.stopped.at))}. Since then only cancels and reduce-only orders are signed.</p>` : "";
  const change = (label: string, p: { change: string; start: string; from: number } | null) => (p ? `<tr><td>${escape(label)}, from ${escape(time(p.from))}</td><td class="n">${escape(p.change)} USDC</td></tr>` : "");
  const live = t.live
    ? `<table><tbody><tr><td>Account value now</td><td class="n">${escape(t.live.value)} USDC</td></tr>${change("Change today, net of money moved in or out", t.live.pnl.day)}${change("Change this month, net of money moved in or out", t.live.pnl.month)}<tr><td>Booked on the agent's fills this month, after fees</td><td class="n">${escape(t.live.pnl.closedOnAgentFills)} USDC</td></tr></tbody></table>`
    : t.error
      ? `<p class="notice">${escape(t.error)}</p>`
      : "";
  const orders = t.actions
    .slice()
    .reverse()
    .map((a) => {
      const what = a.kind === "order" ? `${a.side} ${a.size} ${a.market} at ${a.price}${a.reduceOnly ? ", reduce-only" : ""}` : a.kind === "cancel" ? `cancel ${a.oid} on ${a.market}` : `leverage ${a.leverage}x on ${a.market}`;
      const result = a.decision === "refused" ? `refused: ${a.refusal?.reason ?? a.refusal?.code ?? ""}` : (a.outcome ?? "");
      return `<tr><td>${escape(time(a.at))}</td><td>${escape(a.by === "client" ? "you (stop)" : "agent")}</td><td>${escape(what)}</td><td>${escape(result)}</td></tr>`;
    })
    .join("");
  const fills = t.fills
    .slice()
    .reverse()
    .map((f) => `<tr><td>${escape(time(f.at))}</td><td>${escape(`${f.side} ${f.size} ${f.market} at ${f.price}`)}</td><td class="n">${escape(f.fee)}</td><td class="n">${escape(f.closedPnl)}</td><td>${f.link ? `<a href="${escape(f.link)}" rel="noopener">transaction</a>` : ""}</td></tr>`)
    .join("");
  return `<h2>Trading</h2>
${stopped}${words}${live}
${orders ? `<h2>Orders, cancels and refusals</h2><table><thead><tr><th>Time</th><th>By</th><th>Order</th><th>Result</th></tr></thead><tbody>${orders}</tbody></table>` : ""}
${fills ? `<h2>Fills of the agent's orders</h2><table><thead><tr><th>Time</th><th>Fill</th><th>Fee</th><th>Closed</th><th></th></tr></thead><tbody>${fills}</tbody></table>` : ""}
${t.links ? `<p class="muted">The account on the venue: <a href="${escape(t.links.account)}" rel="noopener">${escape(t.links.account)}</a>.</p>` : ""}`;
}

const LABELS: Record<string, string> = { earned: "Earned", commissioned: "Commissioned", unmarked: "Other" };
const escape = (value: unknown) => String(value).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
const money = (units: string) => `${formatUnits(BigInt(units), 6)} USDG`;
const date = (unix: number) => new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" }).format(new Date(unix * 1000));

const PAGE_CSS = `${BRAND_CSS}
main{max-width:calc(760px + 2 * var(--gutter))}
h1{font-size:clamp(36px,5vw,52px);line-height:1.02}
h2{font-size:26px;margin-top:48px}
td.n{text-align:right;font-family:var(--mono);font-size:13.5px;font-variant-numeric:tabular-nums;white-space:nowrap}
th:not(:first-child){text-align:right}
@media (max-width:560px){th,td{padding:9px 10px}th,td.n{white-space:normal}}
`;

/** The statement page's headers: the record pages' policy, for its own stylesheet. */
export const STATEMENT_HEADERS = headersFor(PAGE_CSS);

/** The usage statement as a page the seat's holder reads in a browser. */
export function statementPage(s: Statement, publicUrl: string): string {
  const months = s.months
    .slice()
    .reverse()
    .map((m) => {
      const spend = m.spend.items.map((i) => `<tr><td>${escape(LABELS[i.label] ?? i.label)} in ${escape(i.symbol)}</td><td class="n">${escape(i.cost === null ? `${i.amount} units, not billed` : money(i.cost))}</td></tr>`).join("");
      return `<h2>${escape(date(m.start))} to ${escape(date(m.endedAt ?? m.end))}</h2>
<table><tbody>
<tr><td>Model, ${plural(m.model.turns, "turn")}</td><td class="n">${escape(money(m.model.charge))} of ${escape(money(m.model.cap))}</td></tr>
${m.model.ownKey ? `<tr><td>Model on your own key, ${plural(m.model.ownKey.turns, "turn")}, billed by Anthropic</td><td class="n">${escape(money(m.model.ownKey.cost))} at list prices, not billed here</td></tr>` : ""}
${spend}
<tr><td>Spending</td><td class="n">${escape(money(m.spend.charge))} of ${escape(money(m.spend.cap))}</td></tr>
</tbody></table>`;
    })
    .join("");
  const bills = s.bills
    .filter((b) => b.usage)
    .map((b) => `<tr><td>${escape(date(b.usage!.from))} to ${escape(date(b.usage!.to))}</td><td class="n">${escape(money(b.usage!.charge))}</td><td class="n">${escape(money(b.usage!.credit))}</td><td class="n">${escape(money(b.usage!.due))}</td></tr>`)
    .join("");
  const notices = s.notices.slice(-3).map((n) => `<p class="notice">${escape(n.text)}</p>`).join("");
  const topups = s.topups.filter((t) => t.state === "paid").map((t) => `<tr><td>${escape(date(t.paidAt!))}</td><td class="n">${escape(money(t.amount))}</td><td class="n">${escape(money(t.applied))}</td></tr>`).join("");
  const markup = s.markupBps ? ` Charges include a ${s.markupBps / 100}% handling fee on cost.` : " Charges are at cost.";
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="robots" content="noindex"><title>Usage of seat ${escape(s.agentId)} · Shipped Agents</title><style>${PAGE_CSS}</style></head><body><header class="site">${LOCKUP}</header><main>
<h1>Usage of seat ${escape(s.agentId)}</h1>
<p class="muted">For ${escape(s.client)}, as of ${escape(date(s.asOf))}.</p>
<p>Your seat's usage is the model's cost for its work and what the agent paid from its wallet. Each month has an allowance for both. Usage is billed on your next renewal.${escape(markup)}</p>
${notices}
<p>Not billed yet: <strong>${escape(money(s.unbilled.charge))}</strong> since ${escape(date(s.unbilled.from))}. Credit from top-ups: <strong>${escape(money(s.credit))}</strong>.</p>
${s.allSeats ? `<p>All your seats together this month: <strong>${escape(money(s.allSeats.used))}</strong> of the <strong>${escape(money(s.allSeats.cap))}</strong> you set across them, top-ups included.</p>` : ""}
${months}
${bills ? `<h2>Billed on renewals</h2><table><thead><tr><th>Usage</th><th>Charge</th><th>Credit</th><th>Paid</th></tr></thead><tbody>${bills}</tbody></table>` : ""}
${topups ? `<h2>Top-ups</h2><table><thead><tr><th>Paid</th><th>Amount</th><th>Used</th></tr></thead><tbody>${topups}</tbody></table>` : ""}
${s.trading ? tradingSection(s.trading) : ""}
<p class="muted">The same statement as data: <code>${escape(`${publicUrl}/v1/seats/${s.agentId}/usage`)}</code>.</p>
</main></body></html>`;
}
