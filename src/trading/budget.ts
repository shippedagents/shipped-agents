import { AsyncLocalStorage } from "node:async_hooks";
import type { DatabaseSync } from "node:sqlite";

/**
 * Hyperliquid limits each IP address to 1,200 request weight a minute. One desk trades for every seat from one address,
 * so it keeps its own count, kept across restarts, and stops each kind of work short of a part kept for the work after
 * it. Work runs in a lane; a request outside any lane counts as the desk's.
 *
 * - `agent`: what one seat's agent asks for, held to SEAT_SHARE for the seat.
 * - `holder`: the trading records a holder reads, held to HOLDER_SHARE for the holder's wallet however many seats it
 *   holds, and to HOLDER_TOTAL for every holder together.
 * - `desk`: the desk's own reads for a seat, such as its fills.
 * - `upkeep`: the minute's cancels of orders a mandate no longer keeps, and the loss limits' value marks. It may use
 *   UPKEEP_RESERVE, which the three lanes above may not.
 * - `retry`: the desk's own rounds of a stop that has not ended flat, with the same room as `upkeep`.
 * - `stop`: a client's Stop trading. It may use the whole minute, STOP_RESERVE included, which nothing else may, and
 *   never more: however many seats are stuck, the desk stays inside Hyperliquid's limit.
 *
 * When Hyperliquid answers 429 anyway (another process on the address, or its own count running ahead of ours), every
 * lane waits for its Retry-After, or a backoff that doubles with each 429 in a row, and the minute counts as full.
 */
export type Lane = "agent" | "holder" | "desk" | "upkeep" | "retry" | "stop";

export const PER_MINUTE = 1_200;
/** Weight a minute only a client's Stop trading may use. One Stop round weighs 72 to 136. */
export const STOP_RESERVE = 150;
/** Weight a minute only the upkeep, retry and Stop lanes may use. */
export const UPKEEP_RESERVE = 150;
/**
 * Weight a minute one seat's agent may use: three opening orders a minute and the minute's approval read (60) on a
 * mandate in the main perp dex and one builder dex, holding up to nine spot or outcome tokens. Such an order weighs
 * 127: the account's mode and ledger read before and after its value (80), the balances and orders on each dex (22
 * each), spot (2) and the order (1), and 2 more for each holding valued from its book. Each further dex adds 22 to
 * every order, so a wider mandate places fewer a minute before the desk answers venue_busy.
 */
export const SEAT_SHARE = 500;
/** Weight a minute one holder's wallet may spend reading its seats' trading records: about one fresh read of an account. */
export const HOLDER_SHARE = 150;
/** Weight a minute every holder together may spend on trading records, so they cannot crowd out the agents. */
export const HOLDER_TOTAL = 300;

const WINDOW_MS = 60_000;
/** The first wait after a 429 without a Retry-After; each 429 in a row doubles it, up to a minute. */
const BACKOFF_MS = 2_000;
const BACKOFF_MAX_MS = 60_000;

export class OverBudget extends Error {}

export interface Spent {
  at: number;
  weight: number;
  lane: Lane;
  seat: string | null;
}

/** Where a budget keeps its count and its wait, so a restart neither forgets the minute nor a 429. */
export interface BudgetLedger {
  load(fromMs: number): Spent[];
  add(row: Spent): void;
  prune(beforeMs: number): void;
  held(): { until: number; strikes: number };
  hold(until: number, strikes: number): void;
}

const LEDGER = `
create table if not exists trade_requests (network text not null, at integer not null, weight integer not null, lane text not null, seat text);
create index if not exists trade_requests_at on trade_requests(network, at);
create table if not exists trade_holds (network text primary key, until integer not null, strikes integer not null);
`;

/** A budget's count and wait in the desk's store, for one venue network. */
export function storedLedger(db: DatabaseSync, network: string): BudgetLedger {
  db.exec(LEDGER);
  return {
    load: (fromMs) => db.prepare("select at, weight, lane, seat from trade_requests where network = ? and at > ? order by at").all(network, fromMs) as unknown as Spent[],
    add: (r) => void db.prepare("insert into trade_requests (network, at, weight, lane, seat) values (?, ?, ?, ?, ?)").run(network, r.at, r.weight, r.lane, r.seat),
    prune: (beforeMs) => void db.prepare("delete from trade_requests where network = ? and at <= ?").run(network, beforeMs),
    held: () => (db.prepare("select until, strikes from trade_holds where network = ?").get(network) as { until: number; strikes: number } | undefined) ?? { until: 0, strikes: 0 },
    hold: (until, strikes) => void db.prepare("insert into trade_holds (network, until, strikes) values (?, ?, ?) on conflict (network) do update set until = excluded.until, strikes = excluded.strikes").run(network, until, strikes),
  };
}

/** Seconds or an HTTP date, as a Retry-After header gives them; null when it gives neither. */
export function retryAfterMs(header: string | null, nowMs: number): number | null {
  if (!header) return null;
  if (/^\d+$/.test(header.trim())) return Number(header.trim()) * 1000;
  const at = Date.parse(header);
  return Number.isNaN(at) ? null : Math.max(0, at - nowMs);
}

export function requestBudget({ perMinute = PER_MINUTE, stopReserve = STOP_RESERVE, upkeepReserve = UPKEEP_RESERVE, seatShare = SEAT_SHARE, holderShare = HOLDER_SHARE, holderTotal = HOLDER_TOTAL, ledger = null, now = () => Date.now() }: { perMinute?: number; stopReserve?: number; upkeepReserve?: number; seatShare?: number; holderShare?: number; holderTotal?: number; ledger?: BudgetLedger | null; now?: () => number } = {}) {
  const spent: Spent[] = ledger ? ledger.load(now() - WINDOW_MS) : [];
  let { until, strikes } = ledger ? ledger.held() : { until: 0, strikes: 0 };
  let pruned = now();
  const context = new AsyncLocalStorage<{ lane: Lane; seat: string | null }>();
  const recent = () => {
    const from = now() - WINDOW_MS;
    while (spent.length && spent[0]!.at <= from) spent.shift();
    if (ledger && now() - pruned >= 1_000) {
      ledger.prune(from);
      pruned = now();
    }
    return spent;
  };
  const total = (rows: { weight: number }[]) => rows.reduce((sum, r) => sum + r.weight, 0);
  const here = () => context.getStore() ?? { lane: "desk" as Lane, seat: null };
  const record = (row: Spent) => {
    spent.push(row);
    ledger?.add(row);
  };
  const capOf = (lane: Lane) => (lane === "stop" ? perMinute : lane === "upkeep" || lane === "retry" ? perMinute - stopReserve : perMinute - stopReserve - upkeepReserve);
  const shareOf = (lane: Lane) => (lane === "agent" ? seatShare : lane === "holder" ? holderShare : null);

  return {
    /** Runs `work` in a lane, for a seat when it is one seat's. */
    run: <T>(lane: Lane, seat: string | null, work: () => Promise<T>): Promise<T> => context.run({ lane, seat }, work),
    /** Runs a read every seat shares, such as the list of markets, outside any one seat's share, in the reserves it may use. */
    apart: <T>(work: () => Promise<T>): Promise<T> => {
      const { lane } = here();
      return context.run({ lane: lane === "stop" || lane === "upkeep" ? lane : "desk", seat: null }, work);
    },
    /** Charges a request's weight before it is sent, or throws OverBudget when its lane has no room this minute. */
    take(weight: number) {
      const { lane, seat } = here();
      if (now() < until) throw new OverBudget(`Hyperliquid asked this desk to slow down, so it sends nothing for ${Math.ceil((until - now()) / 1000)} seconds.`);
      const rows = recent();
      if (total(rows) + weight > capOf(lane)) throw new OverBudget(lane === "stop" ? "This desk's requests to the venue are at their limit for this minute." : lane === "upkeep" || lane === "retry" ? "This desk's requests to the venue are at their limit for this minute, less what it keeps for Stop trading." : "This desk's requests to the venue are at their limit for this minute, less what it keeps for Stop trading and for cancelling orders.");
      const share = shareOf(lane);
      if (share !== null && seat !== null && total(rows.filter((r) => r.lane === lane && r.seat === seat)) + weight > share) throw new OverBudget(lane === "holder" ? "This wallet's reads of its trading records are at their share for this minute." : "This seat's requests to the venue are at its share for this minute.");
      if (lane === "holder" && total(rows.filter((r) => r.lane === "holder")) + weight > holderTotal) throw new OverBudget("Reads of trading records by every holder together are at their limit for this minute.");
      record({ at: now(), weight, lane, seat });
    },
    /** Weight a request turned out to cost beyond what was taken, such as a long list's extra; never refused. */
    add(weight: number) {
      if (weight <= 0) return;
      const { lane, seat } = here();
      record({ at: now(), weight, lane, seat });
    },
    /**
     * Hyperliquid answered 429: every lane waits `retryMs`, or a backoff that doubles with each 429 in a row, and the
     * minute counts as full, since the venue's count is ahead of the desk's.
     */
    limited(retryMs: number | null) {
      strikes += 1;
      const backoff = Math.min(BACKOFF_MAX_MS, BACKOFF_MS * 2 ** (strikes - 1));
      until = Math.max(until, now() + Math.max(retryMs ?? 0, backoff));
      ledger?.hold(until, strikes);
      const left = perMinute - total(recent());
      if (left > 0) record({ at: now(), weight: left, lane: "desk", seat: null });
    },
    /** Hyperliquid answered without a 429: the next one starts the backoff again. */
    answered() {
      if (strikes === 0) return;
      strikes = 0;
      ledger?.hold(until, 0);
    },
    /** Weight spent in the last minute: all of it, or one seat's in a lane. */
    used: (seat?: string, lane: Lane = "agent") => total(recent().filter((r) => seat === undefined || (r.lane === lane && r.seat === seat))),
    /** When the desk may send again after a 429, in milliseconds; 0 when it is not waiting. */
    waitUntil: () => (now() < until ? until : 0),
  };
}

export type RequestBudget = ReturnType<typeof requestBudget>;
