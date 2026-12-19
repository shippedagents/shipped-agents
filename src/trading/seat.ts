import { existsSync } from "node:fs";
import type { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import type { Address } from "viem";
import type { Keystore } from "../keystore.ts";
import { termsOf } from "../quote.ts";
import { checkSkill, readDir } from "../skills/check.ts";
import { BUILTIN_DIR } from "../skills/load.ts";
import type { HoldingRow, Store, TaskRow } from "../store.ts";
import type { ToolSpec } from "../tools.ts";
import type { Wiper } from "../lifecycle.ts";
import { silent, type Logger } from "../log.ts";
import { fixed, usdc } from "./decimal.ts";
import { createGuard, RETRY_MAX_S, scopeOf, tradeKeyName, type Resting, type SeatMandate, type TradingSettings } from "./guard.ts";
import { allows, buildMandate, mandateLines, TRADE_SKILL, TradingOff, usdcText, venueName, type Mandate, type MandateRequest, type Network } from "./mandate.ts";
import { tradeStore, type ActionRow, type FillRow } from "./store.ts";
import { tradeTools } from "./tools.ts";
import type { Market, Venue } from "./venue.ts";
import { createHyperliquid } from "./hyperliquid/venue.ts";
import { requestBudget, storedLedger, type RequestBudget } from "./budget.ts";
import type { SkillSource } from "../worker.ts";

/** The trade skill as the runtime ships it: its version and the checker's hash over its files. */
export function tradeSkill(builtinDir = BUILTIN_DIR): Mandate["skill"] {
  const dir = join(builtinDir, TRADE_SKILL);
  if (!existsSync(dir)) throw new Error(`Trading is on, and the runtime has no ${TRADE_SKILL} skill.`);
  const checked = checkSkill(readDir(dir));
  if (!checked.ok) throw new Error(`The ${TRADE_SKILL} skill does not pass the checker: ${checked.problems.map((p) => `${p.path}: ${p.message}`).join(" ")}`);
  return { name: TRADE_SKILL, version: checked.manifest!.version, hash: checked.hash!.toLowerCase() };
}

/** One action as the client reads it in the seat's record. */
export function actionView(a: ActionRow) {
  return {
    at: a.at,
    by: a.source,
    kind: a.kind,
    market: a.market,
    side: a.buy === null ? null : a.buy ? ("buy" as const) : ("sell" as const),
    size: a.size,
    price: a.price,
    type: a.tif,
    reduceOnly: a.reduce_only === null ? null : a.reduce_only === 1,
    leverage: a.leverage,
    oid: a.oid,
    decision: a.decision,
    refusal: a.decision === "refused" ? { code: a.code, reason: a.reason } : null,
    outcome: a.decision === "refused" ? null : (a.state ?? "unknown"),
    venue: a.result ? (JSON.parse(a.result) as unknown) : null,
  };
}

export function fillView(f: FillRow, link: (hash: `0x${string}`) => string) {
  return { at: Math.floor(f.time / 1000), market: f.market, side: f.buy ? ("buy" as const) : ("sell" as const), size: f.size, price: f.price, fee: f.fee, closedPnl: f.closed_pnl, oid: f.oid, ...(f.hash ? { link: link(f.hash as `0x${string}`) } : {}) };
}

/**
 * Trading on a desk: the guard, its record, the seat's mandate as its current month's terms carry it, the agent's tools,
 * and what the seat page and the statement show. Built once; the venue for each network comes from `venues`.
 */
export function openTrading({ settings, store, keys, venues, builtinDir, now = () => Date.now(), pause, log = silent }: {
  settings: TradingSettings;
  store: Store;
  keys: Pick<Keystore, "load" | "loadOrCreate" | "has" | "destroy">;
  venues: (network: Network) => Venue | null;
  builtinDir?: string;
  now?: () => number;
  pause?: (ms: number) => Promise<void>;
  log?: Logger;
}) {
  const trades = tradeStore(store.db);
  const skill = settings.on ? tradeSkill(builtinDir) : null;
  const seconds = () => Math.floor(now() / 1000);

  /**
   * Every month of a holding that carries a mandate, earliest first, cut months included. Each carries as its `reach`
   * the markets that earlier started mandates on the same account and network named and it does not.
   */
  function mandates(h: HoldingRow): (SeatMandate & { live: boolean })[] {
    const at = seconds();
    const all = store.seats.periods(h.id).flatMap((period) => {
      const task = store.tasks.get(period.task_id);
      const row = task ? store.quotes.get(task.quote_id) : undefined;
      const terms = row ? termsOf(row) : undefined;
      if (!row || !terms?.trading) return [];
      const live = h.state === "active" && period.ended_at === null && period.start_at <= at && at < period.end_at;
      return [{ holdingId: h.id, agentId: h.agent_id, termsHash: row.terms_hash, mandate: terms.trading, month: { start: period.start_at, end: period.end_at }, live }];
    }).sort((a, b) => a.month.start - b.month.start);
    return all.map((m, i) => {
      const earlier = all.slice(0, i).filter((e) => e.month.start <= at && tradeKeyName(e) === tradeKeyName(m));
      const reach = [...new Set(earlier.flatMap((e) => e.mandate.markets))].filter((name) => !m.mandate.markets.includes(name));
      return reach.length ? { ...m, reach } : m;
    });
  }

  /** One mandate for each key the seat has signed with: the live one for its key, otherwise the latest started. */
  function byKey(list: (SeatMandate & { live: boolean })[]): (SeatMandate & { live: boolean })[] {
    const out = new Map<string, SeatMandate & { live: boolean }>();
    for (const m of list.filter((m) => m.month.start <= seconds())) if (!out.get(tradeKeyName(m))?.live) out.set(tradeKeyName(m), m);
    return [...out.values()];
  }

  /**
   * Which of the agent's resting orders a mandate keeps: under a live one, every order in its markets until it ends,
   * and after that, or in a market only an earlier mandate named, reduce-only orders. Under a mandate no longer live,
   * or on a stopped seat, none.
   */
  const keeps = (m: SeatMandate & { live: boolean }) => (order: Resting, market: Market | undefined) =>
    m.live && !trades.stopped(m.holdingId) && market !== undefined && allows(scopeOf(m), market) && (order.reduceOnly || (allows(m.mandate.markets, market) && seconds() < m.mandate.ends));

  const held = (agentId: string) => {
    const h = store.seats.live(agentId);
    return h && (h.state === "active" || h.state === "grace") ? h : null;
  };

  /** The mandate of the month an active seat is in now, with the terms that carry it; null when it has none. */
  function seatOf(agentId: string): SeatMandate | null {
    const h = held(agentId);
    return (h && mandates(h).find((m) => m.live)) ?? null;
  }

  /** The latest mandate of a seat still held, active or in grace: Stop trading and the record act on it. */
  function lastOf(agentId: string): SeatMandate | null {
    const h = held(agentId);
    const started = h ? mandates(h).filter((m) => m.month.start <= seconds()) : [];
    return h ? (started.find((m) => m.live) ?? started.at(-1) ?? null) : null;
  }

  const guard = createGuard({ trades, keys, venues, settings, seatOf, lastOf, now, ...(pause ? { pause } : {}) });

  /** The mandate a seat quote carries for `asked`. It names no key: the guard makes one for the seat once it is paid. */
  function mandateFor(asked: MandateRequest): Mandate {
    if (!settings.on || !skill) throw new TradingOff();
    return buildMandate(asked, { skill, network: settings.network, now: seconds() });
  }

  /** The agent's tools on a seat task whose month carries a mandate, on a desk that trades. */
  function toolsFor(task: Pick<TaskRow, "id" | "product" | "agent_id">): ToolSpec[] {
    if (!settings.on || task.product !== "seat" || !seatOf(task.agent_id)) return [];
    return tradeTools({ guard, trades, agentId: task.agent_id, taskId: task.id });
  }

  /**
   * The seat's trading as its holder reads it: the mandate in words, the key to approve, every order, cancel and
   * refusal, the fills of the agent's orders with links, and, read live while the mandate is, the account, what the
   * mandate leaves and the account's profit or loss over the day and the month. Never served to anyone but the holder.
   */
  async function record(h: HoldingRow) {
    const current = seatOf(h.agent_id);
    const seat = current ?? lastOf(h.agent_id);
    const venue = seat ? venues(seat.mandate.network) : null;
    const link = venue?.links.tx ?? ((hash: string) => hash);
    const base = {
      mandate: seat ? { ...seat.mandate, words: mandateLines(seat.mandate) } : null,
      // Made for a live mandate, only read for a past one.
      key: seat && settings.on ? (current ? guard.keyOf(current) : guard.keyIfMade(seat)) : null,
      stopped: ((s) => (s ? { at: s.at, by: s.by, flatAt: s.flat_at, runs: s.tries, error: s.error } : null))(trades.stopOf(h.id)),
      actions: trades.actions(h.id).map(actionView),
      fills: trades.fills(h.id).map((f) => fillView(f, link)),
      links: seat && venue ? { account: venue.links.account(seat.mandate.account as Address) } : null,
    };
    // Read after the account, which records an order whose answer was lost once it shows there.
    const resting = () => trades.resting(h.id).map((r) => ({ market: r.market, oid: r.oid, cloid: r.cloid, reduceOnly: r.reduce_only === 1 }));
    if (!seat || !venue || !settings.on) return { ...base, resting: resting(), live: null, error: seat && !settings.on ? "Trading is off on this desk." : null };
    if (!current) return { ...base, resting: resting(), live: null, error: null };
    try {
      await guard.sync(current, h.client).catch(() => 0);
      const view = await guard.view(h.agent_id, "holder", h.client);
      const pnl = (p: { from: number; start: bigint; moved: bigint; change: bigint } | undefined) => (p ? { from: p.from, start: usdcText(p.start), movedIn: usdcText(p.moved), change: usdcText(p.change) } : null);
      const closed = trades.fills(h.id, current.month.start * 1000).reduce((sum, f) => sum + usdc(fixed(f.closed_pnl)) - usdc(fixed(f.fee)), 0n);
      return { ...base, resting: resting(), live: { approved: view.approved, value: view.state.value, unvalued: view.state.unvalued, positions: view.state.positions, orders: view.state.orders, room: view.room, pnl: { day: pnl(view.pnl?.day), month: pnl(view.pnl?.month), closedOnAgentFills: usdcText(closed) } }, error: null };
    } catch (error) {
      return { ...base, resting: resting(), live: null, error: `${venueName(seat.mandate.venue)} could not be read: ${(error as Error).message.slice(0, 160)}` };
    }
  }

  /**
   * Every seat held, once a minute. A stop that has not ended flat is run again. A live mandate gets its key, its value
   * marks from each period's first minutes, and its fills. Under every key the seat has signed with, the agent's
   * resting orders its mandate no longer keeps are cancelled: all of them once the mandate is not live (its month ended
   * with no renewal carrying it, the seat is in grace, or a renewal names another account) or the seat is stopped,
   * opening ones once it has ended, and those in markets a renewal dropped.
   */
  let ticked = 0;
  async function tick() {
    if (!settings.on || now() - ticked < 60_000) return;
    ticked = now();
    for (const h of store.seats.inState("active", "grace")) {
      const stop = trades.stopOf(h.id);
      if (stop && stop.flat_at === null) await guard.retryStop(h.agent_id).catch(() => null);
      const all = mandates(h);
      if (all.some((m) => m.live)) await guard.tick(h.agent_id).catch(() => {});
      for (const m of byKey(all)) await guard.tidy(m, keeps(m)).catch(() => null);
    }
  }

  /**
   * A stop that has run twice without ending flat needs the operator, and one on a key the client revoked at once: the
   * desk keeps trying the first, and cannot do anything about the second.
   */
  function alerts() {
    return trades.unfinished().flatMap((s) => {
      const h = store.seats.get(s.holding_id) ?? null;
      if (!h || (h.state !== "active" && h.state !== "grace") || (s.tries < 2 && !s.blocked)) return [];
      const last = new Date((s.tried_at ?? s.at) * 1000).toISOString();
      const detail = s.blocked
        ? `Stop trading on seat ${h.agent_id} cannot close what is left: the seat's key is no longer approved on Hyperliquid (${last}). The desk does not try again; the client closes it in Hyperliquid's app, or approves the key and stops trading again.`
        : `Stop trading on seat ${h.agent_id} has not closed everything after ${s.tries} runs, the last at ${last}: ${s.error ?? "no reason recorded"}. The desk tries again, waiting longer each time nothing changes, up to ${RETRY_MAX_S / 60} minutes.`;
      return [{ kind: "stop_failing" as const, key: `stop:${h.agent_id}`, detail, since: s.at }];
    });
  }

  /**
   * The trade skill's instructions and the seat's mandate in words, for the system prompt of a seat task that trades.
   * The skill ships with the runtime, so it reads as the runtime's own, like the built-ins.
   */
  function prompt(agentId: string): string {
    const seat = seatOf(agentId);
    if (!seat || !skill) return "";
    const dir = join(builtinDir ?? BUILTIN_DIR, TRADE_SKILL);
    const checked = checkSkill(readDir(dir));
    if (!checked.ok || checked.hash!.toLowerCase() !== skill.hash) return "";
    const lines = mandateLines(seat.mandate).map((l) => `- ${l.label}: ${l.text}`);
    return [`<skill name="${TRADE_SKILL}" version="${skill.version}">`, checked.description!, "", checked.body!, "", "This seat's mandate, as the client signed it:", ...lines, "</skill>"].join("\n");
  }

  /**
   * The trading record holds the seat's stop, its value marks, its hourly count and the agent's order ids, so a client's
   * delete leaves it; the release wipes it. At release the desk first cancels whatever the agent may still have
   * resting. Until the venue confirms that, the record and the keys stay and the release is tried again, as for any
   * part not yet wiped. Only when the client has revoked the key, so the desk can cancel nothing, does the release go
   * on, with the orders left in the client's account logged for the operator. Then the keys are deleted.
   */
  const wiper: Wiper = {
    name: "trading",
    wipe: async ({ holding }) => {
      if (holding.state !== "releasing") return;
      const keyed = byKey(mandates(holding).map((m) => ({ ...m, live: false })));
      for (const m of keyed) {
        if (!settings.on) break;
        const done = await guard.tidy(m, () => false).catch(() => ({ left: -1, revoked: false }));
        if (done.revoked) log.warn("trading: the client revoked the seat's key with the agent's orders resting; they stay for the client to cancel", { seat: holding.agent_id, orders: done.left });
        else if (done.left !== 0) return;
      }
      const resting = trades.resting(holding.id).length;
      if (resting && !settings.on) log.warn("trading: trading is off, so the agent's resting orders were not cancelled at release", { seat: holding.agent_id, orders: resting });
      for (const m of mandates(holding)) guard.destroy(m);
      trades.wipe(holding.id);
    },
    left: ({ holding }) => {
      if (holding.state !== "releasing") return [];
      const resting = trades.resting(holding.id).length;
      return [
        ...(resting ? [`${resting} of the agent's orders may still rest on the venue; the desk cancels them before the seat is released`] : []),
        ...trades.left(holding.id),
        ...mandates(holding).filter((m) => guard.keyIfMade(m) !== null).map(() => "a trading key not deleted"),
      ];
    },
  };

  return { settings, skill, trades, guard, seatOf, lastOf, mandateFor, toolsFor, prompt, record, tick, alerts, wiper };
}

export type Trading = ReturnType<typeof openTrading>;

/**
 * The venue for each network a desk trades on, made once; none for a network it does not trade on. With a `db`, each
 * venue's request count and any wait Hyperliquid asked for are kept in it, so a restart does not forget them.
 */
export function venuesFor(settings: TradingSettings, make: (network: Network, budget: RequestBudget) => Venue = (network, budget) => createHyperliquid({ network, budget }), db: DatabaseSync | null = null): (network: Network) => Venue | null {
  const made = new Map<Network, Venue>();
  return (network) => {
    if (!settings.on || network !== settings.network || (network === "mainnet" && !settings.mainnet)) return null;
    if (!made.has(network)) made.set(network, make(network, requestBudget({ ledger: db ? storedLedger(db, network) : null })));
    return made.get(network)!;
  };
}

/** Adds the trade skill and the trading tools to a seat task whose month carries a mandate. */
export function withTrading(source: SkillSource, trading: Pick<Trading, "settings" | "toolsFor" | "prompt">): SkillSource {
  if (!trading.settings.on) return source;
  return (task, terms) => {
    const set = source(task, terms);
    const tools = trading.toolsFor(task);
    if (tools.length === 0) return set;
    return { ...set, prompt: [set.prompt, trading.prompt(task.agent_id)].filter(Boolean).join("\n\n"), tools: [...(set.tools ?? []), ...tools] };
  };
}
