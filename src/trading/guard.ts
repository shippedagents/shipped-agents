import { createHash, randomBytes } from "node:crypto";
import { getAddress, type Address, type LocalAccount } from "viem";
import type { Keystore } from "../keystore.ts";
import { abs, fixed, notional, ONE, text, usdc } from "./decimal.ts";
import { allows, usdcText, type Mandate, type Network } from "./mandate.ts";
import type { Source, TradeStore } from "./store.ts";
import type { Lane } from "./budget.ts";
import { VenueError, type Account, type Action, type CancelIntent, type Market, type OpenOrder, type Sent, type Status, type Tif, type Transfer, type Venue } from "./venue.ts";

/**
 * The guard: the one place an order is signed. Every order, cancel and margin setting the agent or the desk asks for
 * comes here; the guard reads the account's live state from the venue, holds the request to the seat's mandate, logs
 * the decision, and only then has the seat's key sign. Cancels of the agent's own orders always pass, and reduce-only
 * orders pass the mandate's limits until the client stops trading. Nothing else in the desk loads a trading key or
 * calls a venue's `send` (test/trading-guard.test.ts holds the source to that).
 */

export interface TradingSettings {
  on: boolean;
  network: Network;
  /** Mainnet orders are signed only with this set as well as the network. */
  mainnet: boolean;
}

/** A seat's mandate, as one month's terms carry it. */
export interface SeatMandate {
  holdingId: string;
  agentId: string;
  /** The terms of the month that carries the mandate. */
  termsHash: string;
  mandate: Mandate;
  month: { start: number; end: number };
  /**
   * Markets earlier mandates of the seat named on the same account and network, and this one does not: the agent may
   * only reduce a position there, and Stop trading closes them as well.
   */
  reach?: string[];
}

export interface OrderInput {
  market: string;
  buy: boolean;
  size: string;
  price: string;
  tif: Tif;
  reduceOnly: boolean;
}

export interface Origin {
  source: Source;
  taskId: string | null;
}

export class TradeRefused extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

/**
 * The key the desk signs with for a seat's mandate: one for each holding, network and account. A later holder of the
 * same agent, naming the same account, gets a new key that account never approved. The desk makes it once the seat is
 * paid (a holding exists only then), never for a quote, and deletes it when the seat is released.
 */
export const tradeKeyName = (seat: Pick<SeatMandate, "holdingId" | "mandate">) => `trade-${createHash("sha256").update(`${seat.holdingId}:${seat.mandate.network}:${seat.mandate.account.toLowerCase()}`).digest("hex").slice(0, 40)}`;

/** A close sent by Stop trading or close-all: an immediate order this far past the price now, reduce-only. */
export const CLOSE_SLIPPAGE = 0.05;
/**
 * How far from the venue's price now an order may be priced: a buy at most this far above it, a sale at most this far
 * below. An agent that could price freely could sell the client's holdings into its own bid in a thin market.
 * Outcomes settle between 0 and 1, so theirs is a fixed amount a contract rather than a share of the price.
 */
export const PRICE_BAND = { share: 10n, outcome: ONE / 20n } as const;
/**
 * The agent's orders and cancels a seat takes in any 60 seconds, refused ones included. Three opening orders stay
 * inside a seat's share of the request budget on a mandate in up to two perp dexes (SEAT_SHARE in
 * src/trading/budget.ts has the weights); on a wider one the share runs out first.
 */
export const ATTEMPTS_PER_MINUTE = 3;
/**
 * The agent's reads of the account or of a book a seat takes in any 60 seconds, beyond what is kept. An account read
 * weighs about 70 on a mandate in two perp dexes, its ledger included, so four of them stay inside the seat's share;
 * an agent reading and ordering at both paces at once runs into the share first. The list of markets is not counted:
 * its prices are kept for every seat at once.
 */
export const READS_PER_MINUTE = 4;
/** How long a read of the account is kept for the agent and the record: until the seat's next signed action at most. */
const VIEW_MS = 15_000;
/** Stop trading reads the account and sends what is left of its cancels and closes again, up to this many rounds. */
export const STOP_ROUNDS = 3;
/**
 * The desk runs a stop that has not ended flat again, one round at a time: a minute after the last, and twice as long
 * each time a round leaves the same things open, up to RETRY_MAX_S.
 */
const RETRY_S = 60;
export const RETRY_MAX_S = 960;
const STOP_PAUSE_MS = 2_000;
/** A position worth less than this at its market's price is left by Stop trading: Hyperliquid takes no order under $10. */
export const SMALL = 10n * ONE;
/** How long a read that the key is approved stays good. The venue itself refuses a revoked key's signature at once. */
const APPROVAL_MS = 60_000;
/**
 * How long after its nonce an order whose answer was lost may still land, by the venue's clock. The action it was sent
 * in expires a minute after its nonce, and Hyperliquid refuses it after that; the rest is margin for the clock reading.
 * Past this, a read that does not find the order on the account counts it as filled or never placed.
 */
const LOST_MS = 90_000;
/**
 * How far the desk's clock may be from the venue's before nothing new opens. The mandate's end and a lost order's
 * window are measured by the venue's clock, as the desk last read it.
 */
export const MAX_SKEW_MS = 5_000;
/**
 * The agent's outcome orders are priced by walking the book for their size on both sides, the account's own orders
 * taken out, what the book lacks counted at 0 on the bid side and 1 on the ask side. Further than this from the venue's
 * mid, the book is too thin to price the order, and it is refused.
 */
export const OUTCOME_MID_BOUND = ONE / 10n;
/**
 * A seat takes its day's value mark this many seconds into the UTC day at most, spread by seat, so the desk's seats do
 * not all read the venue in the day's first minute. An order of the agent's earlier in the day takes the mark itself.
 */
const MARK_SPREAD = 300;
/** How often the desk's loop reads the fills of a seat's orders, and how often reading the record may. */
const SYNC_MS = 300_000;
const SYNC_READ_MS = 30_000;
const HOUR = 3_600;

/** Venue errors thrown before an action reaches the venue, or by a 429, which the venue refuses before acting. */
const NOT_SENT = new Set(["venue_busy", "bad_order", "bad_nonce", "action_not_allowed"]);

const STOPPED = "The client stopped trading on this seat. You can cancel your own resting orders, and nothing else is signed for you until the client resumes.";

/** What is left under each limit, as the agent's tools and the seat's record show it. */
export interface Room {
  value: string;
  exposure: string;
  exposureLeft: string;
  leverageLeft: string;
  lossToday: string;
  lossTodayLeft: string;
  lossMonth: string;
  lossMonthLeft: string;
  ordersThisHour: number;
  ordersLeft: number;
  endsAt: number;
  stopped: { at: number; by: Source } | null;
  ended: boolean;
}

/** The account read between two reads of its ledger, which agree: no transfer landed while it was read. */
interface Snapshot {
  at: number;
  state: Account;
  ledger: Transfer[];
  /** Read between two reads of the ledger and of the account's mode, which agree: only such a read sets a value mark. */
  checked: boolean;
}

/**
 * What a position is worth at its market's price. A holding's own value is what its book would pay for it, which a thin
 * book makes small however much is held; with no price on the venue, it counts at its cost, or an outcome at 1.
 */
function worthOf(market: Market, p: Account["positions"][number]): bigint {
  const value = fixed(p.value);
  if (market.kind === "perp") return value;
  const price = fixed(market.mark ?? p.entry ?? (market.kind === "outcome" ? "1" : "0"));
  const worth = (abs(fixed(p.size)) * price) / ONE;
  return worth > value ? worth : value;
}

const dayOf = (seconds: number) => new Date(seconds * 1000).toISOString().slice(0, 10);
const dayStart = (seconds: number) => seconds - (seconds % 86_400);
const DESK: Origin = { source: "desk", taskId: null };
const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
/** Every market the seat's key may act in: the mandate's, and those earlier mandates on the account left to reduce. */
export const scopeOf = (seat: SeatMandate) => [...new Set([...seat.mandate.markets, ...(seat.reach ?? [])])];

/** One of the agent's orders that may still rest, as the record has it. */
export interface Resting {
  market: string;
  reduceOnly: boolean;
}

/**
 * What is still open after Stop trading or close-all: the agent's resting orders, its orders whose answer was lost and
 * that may still land, and the positions in its markets.
 */
export interface StillOpen {
  kind: "order" | "unanswered" | "position";
  market: string;
  oid: number | null;
  cloid: string | null;
  size: string | null;
  value: string | null;
  /** Worth under $10 at the market's price, which Hyperliquid takes no order for. */
  small: boolean;
}

export function createGuard({ trades, keys, venues, settings, seatOf, lastOf = seatOf, now = () => Date.now(), pause = (ms) => new Promise((done) => setTimeout(done, ms)) }: {
  trades: TradeStore;
  keys: Pick<Keystore, "load" | "loadOrCreate" | "has" | "destroy">;
  /** The venue for a network; the guard refuses a mandate for a network it is not given. */
  venues: (network: Network) => Venue | null;
  settings: TradingSettings;
  /** The mandate of the month an active seat is in now, or null when it has none. */
  seatOf: (agentId: string) => SeatMandate | null;
  /** The latest mandate of a seat still held, active or in grace, whether or not its month is now: what Stop acts on. */
  lastOf?: (agentId: string) => SeatMandate | null;
  now?: () => number;
  pause?: (ms: number) => Promise<void>;
}) {
  const seconds = () => Math.floor(now() / 1000);
  // One action at a time for each seat: each check reads the account as the last signed action left it, so orders sent
  // from two of the seat's tasks at once cannot each pass a limit that both together break.
  const queues = new Map<string, Promise<unknown>>();
  function serial<T>(holdingId: string, work: () => Promise<T>): Promise<T> {
    const prior = queues.get(holdingId) ?? Promise.resolve();
    const next = prior.then(work, work);
    const tail = next.catch(() => {});
    queues.set(holdingId, tail);
    void tail.then(() => {
      if (queues.get(holdingId) === tail) queues.delete(holdingId);
    });
    return next;
  }

  /** Runs `work` in a lane of the venue's request budget, for the seat; as it is when the desk has no venue for it. */
  /** Runs `work` in a lane of the request budget, charged to the seat, or to `payer` such as the holder's wallet. */
  const lane = <T>(seat: SeatMandate, name: Lane, work: () => Promise<T>, payer = seat.holdingId): Promise<T> => {
    const venue = venues(seat.mandate.network);
    return venue ? venue.run(name, payer, work) : work();
  };

  /** The address of the seat's key, made in the enclave the first time a paid seat's mandate needs it. Only the address leaves. */
  const keyOf = (seat: SeatMandate): Address => keys.loadOrCreate(tradeKeyName(seat)).address;
  /** The key's address if the desk ever made it, without making one. */
  const keyIfMade = (seat: SeatMandate): Address | null => (keys.has(tradeKeyName(seat)) ? keyOf(seat) : null);
  /** Deletes the key: at the seat's release, once none of the agent's orders rest under it or the client revoked it. */
  function destroy(seat: SeatMandate) {
    const name = tradeKeyName(seat);
    if (keys.has(name)) keys.destroy(name);
  }

  /** The venue's clock less the desk's, by network, as last read: what a lost order's window is measured in. */
  const offsets = new Map<string, number>();
  async function offsetOf(venue: Venue): Promise<number> {
    const offset = await venue.clock();
    offsets.set(venue.network, offset);
    return offset;
  }
  const venueNow = (seat: SeatMandate) => now() + (offsets.get(seat.mandate.network) ?? 0);
  /** Whether an order whose answer was lost can no longer land: its action has expired by the venue's clock. */
  const expired = (seat: SeatMandate, r: { nonce: number | null; at: number }) => venueNow(seat) - (r.nonce ?? r.at * 1000) >= LOST_MS;
  /** The seat's orders under this key whose answer never came and that may still land. */
  const inFlight = (seat: SeatMandate) => trades.unanswered(seat.holdingId).filter((r) => same(r.account, seat.mandate.account) && r.network === seat.mandate.network && !expired(seat, r));

  function signer(seat: SeatMandate): LocalAccount {
    const name = tradeKeyName(seat);
    if (!keys.has(name)) throw new TradeRefused("no_key", "The desk holds no key for this mandate's account.");
    return keys.load(name);
  }

  function live(agentId: string): SeatMandate {
    const seat = seatOf(agentId);
    if (!seat) throw new TradeRefused("no_mandate", "This seat's month carries no trading mandate, so nothing can be signed for it.");
    return seat;
  }

  function venueOf(seat: SeatMandate): Venue {
    if (!settings.on) throw new TradeRefused("trading_off", "Trading is off on this desk.");
    if (seat.mandate.network !== settings.network) throw new TradeRefused("network_off", `This desk trades on the ${settings.network} only, and the mandate names the ${seat.mandate.network}.`);
    if (seat.mandate.network === "mainnet" && !settings.mainnet) throw new TradeRefused("network_off", "This desk does not sign orders on mainnet.");
    const venue = venues(seat.mandate.network);
    if (!venue || venue.name !== seat.mandate.venue) throw new TradeRefused("network_off", `This desk has no ${seat.mandate.venue} ${seat.mandate.network} connection.`);
    return venue;
  }

  const base = (seat: SeatMandate, origin: Origin) => ({
    holding_id: seat.holdingId,
    agent_id: seat.agentId,
    account: seat.mandate.account,
    network: seat.mandate.network,
    at: seconds(),
    source: origin.source,
    task_id: origin.taskId,
    market: null as string | null,
    buy: null as number | null,
    size: null as string | null,
    price: null as string | null,
    tif: null as string | null,
    reduce_only: null as number | null,
    oid: null as number | null,
    leverage: null as number | null,
    counted: 0,
    /** An order's client order id, made when it is signed; for a cancel, the one of the order it cancels. */
    cloid: null as string | null,
  });

  type Base = ReturnType<typeof base> & { kind: "order" | "cancel" | "margin" };

  /** Logs the refusal with what was asked, then throws it. */
  function refuse(row: Base, code: string, message: string): never {
    trades.add({ ...row, decision: "refused", code, reason: message });
    throw new TradeRefused(code, message);
  }

  /** Refuses for a read that failed: `venue_busy` when the desk's request budget had no room, `venue_unreadable` otherwise. */
  function unread(row: Base, error: Error, what: string): never {
    if (error instanceof VenueError && error.code === "venue_busy") refuse(row, "venue_busy", error.message);
    refuse(row, "venue_unreadable", `${what} could not be read (${error.message.slice(0, 160)}). Nothing was signed.`);
  }

  function venueFor(seat: SeatMandate, row: Base): Venue {
    try {
      return venueOf(seat);
    } catch (error) {
      refuse(row, (error as TradeRefused).code, (error as Error).message);
    }
  }

  /** The agent's orders and cancels are limited per minute before any is read or signed. */
  function paced(seat: SeatMandate, row: Base) {
    if (row.source !== "agent") return;
    const recent = trades.attempts(seat.holdingId, seconds() - 60);
    if (recent >= ATTEMPTS_PER_MINUTE) refuse(row, "too_many_attempts", `This seat takes ${ATTEMPTS_PER_MINUTE} orders and cancels a minute, refused ones included, and has had ${recent}. Wait a minute before the next one. Nothing was signed.`);
  }

  /** The agent's reads that reach the venue, per seat, in the last minute. */
  const reads = new Map<string, number[]>();
  function readPaced(seat: SeatMandate) {
    const from = now() - 60_000;
    const recent = (reads.get(seat.holdingId) ?? []).filter((at) => at > from);
    if (recent.length >= READS_PER_MINUTE) throw new TradeRefused("too_many_reads", `This seat takes ${READS_PER_MINUTE} reads of the venue a minute, and has had ${recent.length}. Use what you read last, or wait a minute.`);
    recent.push(now());
    reads.set(seat.holdingId, recent);
  }

  /**
   * Signs and sends one action, logged as signed before the key signs and settled with the venue's answer. Its nonce is
   * the venue's time, as the desk last read the venue's clock, so the action's minute is the venue's minute.
   */
  async function sign(seat: SeatMandate, venue: Venue, row: Base, action: Action): Promise<{ id: number; sent: Sent }> {
    // Stop is recorded outside the seat's queue, so it is read again here, after every read the checks waited on.
    if (row.source === "agent" && row.kind !== "cancel" && trades.stopped(seat.holdingId)) refuse(row, "stopped", STOPPED);
    const key = signer(seat);
    await offsetOf(venue).catch(() => null);
    const nonce = trades.nonce(key.address, venueNow(seat));
    // An order's client order id is recorded with it before it is sent, so it can be found on the account whatever
    // becomes of the answer.
    const cloid = action.kind === "order" ? (`0x${randomBytes(16).toString("hex")}` as const) : row.cloid;
    if (action.kind === "order" && action.orders.length !== 1) throw new Error("The guard signs one order an action.");
    const id = trades.add({ ...row, decision: "signed", reason: null, code: null, signer: key.address, nonce, cloid });
    views.delete(seat.holdingId);
    let sent: Sent;
    try {
      sent = await venue.send(key, action.kind === "order" ? { ...action, orders: action.orders.map((o) => ({ ...o, cloid: cloid as `0x${string}` })) } : action, nonce);
    } catch (error) {
      // Refused before Hyperliquid did anything with it: by the desk's reader, its request budget or a 429.
      if (error instanceof VenueError && NOT_SENT.has(error.code)) {
        trades.unsent(id, error.message.slice(0, 300));
        throw new TradeRefused(error.code, error.message);
      }
      trades.settle(id, "unknown", { error: (error as Error).message.slice(0, 300) });
      throw new TradeRefused("outcome_unknown", `The ${row.kind === "margin" ? "margin setting" : row.kind} was signed and sent, and the venue's answer could not be read (${(error as Error).message.slice(0, 160)}). Read the account before trying again.`);
    }
    const first = sent.statuses[0];
    const state = !sent.ok ? "error" : first ? stateOf(first) : "done";
    trades.settle(id, state, sent.ok ? first ?? null : { error: sent.error }, first && "oid" in first ? first.oid : null);
    return { id, sent };
  }

  const stateOf = (s: Status) => (s.state === "error" ? "error" : s.state);

  const approvals = new Map<string, number>();
  /** Whether the seat's key is approved for the mandate's account now: a key approved for any other account is not. */
  async function principal(seat: SeatMandate, venue: Venue, fresh = false): Promise<boolean> {
    const agent = keyOf(seat);
    const cached = `${agent}:${seat.mandate.account.toLowerCase()}`;
    if (!fresh && now() - (approvals.get(cached) ?? -Infinity) < APPROVAL_MS) return true;
    const approved = await venue.approved(agent, getAddress(seat.mandate.account));
    if (approved) approvals.set(cached, now());
    else approvals.delete(cached);
    return approved;
  }

  /**
   * The account, with the agent's orders settled by their client order ids: one whose answer was lost, or that an
   * earlier read showed gone, and that shows on the account now is recorded as resting with its venue id. One whose
   * answer was lost, in a market the read covers, that does not show once its action has expired is recorded as gone.
   * The venue's clock is read with the account whenever there is such an order to judge, so a restart that forgot it
   * does not end an order's window early.
   */
  async function read(venue: Venue, seat: SeatMandate): Promise<Account> {
    const scope = scopeOf(seat);
    const unresolved = trades.unresolved(seat.holdingId).filter((r) => same(r.account, seat.mandate.account) && r.network === seat.mandate.network);
    const [state] = await Promise.all([venue.account(getAddress(seat.mandate.account), scope), unresolved.length > 0 ? offsetOf(venue).catch(() => null) : null]);
    const at = seconds();
    for (const r of unresolved) {
      const on = state.orders.find((o) => o.cloid === r.cloid);
      if (on) trades.found(seat.holdingId, r.id, on.oid);
      else if (!r.gone && r.oid === null && scope.includes(r.market) && expired(seat, r)) trades.gone(seat.holdingId, r.id, at);
    }
    return state;
  }

  /**
   * The account between two reads of its ledger since the earlier of the day's and the month's start. A transfer that
   * lands during the read changes the ledger, and the snapshot is refused: otherwise money could show once in the
   * value and again as moved, and hide that much loss. The account's mode is read before the ledger and again after,
   * and a change refuses the snapshot as well, since a value read half in one mode and half in another adds up wrong.
   * A snapshot only shown, and checked against nothing, reads the ledger once, after the account, and the mode as kept.
   */
  async function snapshot(seat: SeatMandate, venue: Venue, shown = false): Promise<Snapshot> {
    const at = seconds();
    const user = getAddress(seat.mandate.account);
    const from = Math.min(dayStart(at), seat.month.start) * 1000;
    const ledger = () => venue.transfers(user, from, scopeOf(seat));
    if (shown) {
      const state = await read(venue, seat);
      return { at, state, ledger: await ledger(), checked: false };
    }
    const first = await venue.mode(user);
    const before = await ledger();
    const state = await read(venue, seat);
    const [after, mode] = await Promise.all([ledger(), venue.mode(user)]);
    if (after.length !== before.length) throw new Error("the account's ledger changed while its value was read; try again");
    if (mode !== first || state.mode !== first) throw new Error("the account's mode on the venue changed while its value was read; try again");
    return { at, state, ledger: after, checked: true };
  }

  /** What the ledger entries after the first `seen` moved into the account, less what they moved out. */
  const movedOf = (ledger: Transfer[], seen: number) => ledger.slice(seen).reduce((sum, t) => sum + usdc(fixed(t.amount)), 0n);

  /**
   * One period's loss: its value mark (the value at the period's first checked read, kept, with how many of its ledger
   * entries that value already held), plus what was moved in since, less what was moved out, less the value now.
   * Positive is a loss. The first checked read of a period takes its mark from the snapshot; a read only shown, before
   * any, measures from itself and keeps nothing.
   */
  function periodOf(seat: SeatMandate, snap: Snapshot, value: bigint, name: string, from: number) {
    const entries = snap.ledger.filter((t) => t.time >= from * 1000);
    const mark = trades.markOf(seat.holdingId, name) ?? (snap.checked ? trades.mark(seat.holdingId, name, snap.at, value, entries.length) : { at: snap.at, value: value.toString(), seen: entries.length });
    const moved = movedOf(entries, mark.seen);
    return { mark, moved, loss: BigInt(mark.value) + moved - value };
  }

  const periodNames = (seat: SeatMandate, at: number) => ({ day: `day:${dayOf(at)}`, month: `month:${seat.month.start}` });
  const periods = (seat: SeatMandate, snap: Snapshot, value: bigint) => ({
    day: periodOf(seat, snap, value, periodNames(seat, snap.at).day, dayStart(snap.at)),
    month: periodOf(seat, snap, value, periodNames(seat, snap.at).month, seat.month.start),
  });

  /**
   * The worst case in each market the seat's key acts in: the larger of what the position could reach long or short if
   * every resting opening order filled, the agent's orders whose answer never came and that may still land counted as
   * resting. Positions and orders in other markets are the client's own and not counted.
   */
  function exposure(seat: SeatMandate, state: Account, markets: Market[], extra?: { market: Market; buy: boolean; size: bigint; price: bigint }): { total: bigint; of: (name: string) => bigint } {
    const byName = new Map(markets.map((m) => [m.name, m]));
    const scope = scopeOf(seat);
    const counted = (name: string) => {
      const m = byName.get(name);
      return m !== undefined && allows(scope, m);
    };
    const flying = inFlight(seat)
      .filter((r) => r.reduce_only === 0)
      .map((r) => ({ market: r.market, buy: r.buy === 1, size: r.size, price: r.price }));
    const opening = [...state.orders.filter((o) => !o.reduceOnly), ...flying];
    const names = new Set([...state.positions.map((p) => p.market), ...opening.map((o) => o.market), ...(extra ? [extra.market.name] : [])].filter(counted));
    const each = new Map<string, bigint>();
    for (const name of names) {
      const market = byName.get(name)!;
      const position = state.positions.find((p) => p.market === name);
      const size = position ? fixed(position.size) : 0n;
      let long = size > 0n ? size : 0n;
      let short = size < 0n ? -size : 0n;
      // A sale of what the account holds lowers the holding before it opens anything.
      const held = market.kind === "outcome" ? long : 0n;
      let price = 0n;
      for (const o of opening.filter((o) => o.market === name)) {
        if (o.buy) long += fixed(o.size);
        else short += fixed(o.size);
        if (fixed(o.price) > price) price = fixed(o.price);
      }
      if (market.mark && fixed(market.mark) > price) price = fixed(market.mark);
      if (position && size !== 0n) {
        const at = (worthOf(market, position) * ONE) / abs(size);
        if (at > price) price = at;
      }
      if (extra && extra.market.name === name) {
        if (extra.buy) long += extra.size;
        else if (held > 0n) {
          const sold = extra.size < held ? extra.size : held;
          long -= sold;
          short += extra.size - sold;
        } else short += extra.size;
        if (extra.price > price) price = extra.price;
      }
      // Spot holds no short: a sale only spends what the account holds. An outcome sold beyond what is held takes
      // the other side, which can lose up to the whole payout of 1 a contract.
      if (market.kind === "spot") each.set(name, notional(long, price));
      else if (market.kind === "outcome") each.set(name, notional(long, price) + notional(short, ONE));
      else each.set(name, notional(long > short ? long : short, price));
    }
    return { total: [...each.values()].reduce((a, b) => a + b, 0n), of: (name) => each.get(name) ?? 0n };
  }

  /**
   * Places one order. An order that can only shrink a position (reduce-only on a perp, or an outcome sale up to the
   * holding) needs only a market the key acts in, a price in the band and an approved key, with two exceptions. The
   * agent's outcome sales are held to the mandate's end, its loss limits and its hourly count, since a sale into a thin
   * book can lose what the holding was worth. A spot sale is held to the end and the hourly count. Any other order is
   * held to every limit of the mandate first.
   */
  async function place(agentId: string, input: OrderInput, origin: Origin) {
    const seat = live(agentId);
    return serial(seat.holdingId, () => lane(seat, origin.source === "agent" ? "agent" : "stop", () => placeNow(seat, input, origin, true)));
  }

  async function placeNow(seat: SeatMandate, input: OrderInput, origin: Origin, pace = false, known: Account | null = null): Promise<{ id: number; status: Status | null; error: string | null }> {
    const row: Base = { ...base(seat, origin), kind: "order", market: input.market, buy: input.buy ? 1 : 0, size: input.size, price: input.price, tif: input.tif, reduce_only: input.reduceOnly ? 1 : 0 };
    const venue = venueFor(seat, row);
    if (pace) paced(seat, row);
    if (origin.source === "agent" && trades.stopped(seat.holdingId)) refuse(row, "stopped", STOPPED);
    const { mandate } = seat;
    const markets = await venue.markets(scopeOf(seat)).catch((e: Error) => unread(row, e, "The venue's markets"));
    const market = markets.find((m) => m.name === input.market) ?? refuse(row, "unknown_market", `${input.market} is not a market on ${venue.name} now.`);
    const opens = allows(mandate.markets, market);
    if (!opens && !allows(scopeOf(seat), market)) refuse(row, "market_not_allowed", `${input.market} is not one of the mandate's markets: ${mandate.markets.join(", ")}.`);
    let size: string;
    let price: string;
    try {
      size = venue.size(market, input.size);
      price = venue.price(market, input.price);
    } catch (error) {
      if (error instanceof VenueError) refuse(row, "bad_order", error.message);
      throw error;
    }
    if (market.kind !== "perp" && input.reduceOnly) refuse(row, "bad_order", `A ${market.kind} order cannot be reduce-only: sell what the account holds instead.`);
    // An outcome sale is checked against its holding, and the agent's outcome orders against their book as well, less the
    // account's own orders. The agent's are held to the value limits either way, so their read is the checked snapshot.
    const early = market.kind === "outcome" && origin.source === "agent" ? await snapshot(seat, venue).catch((e: Error) => unread(row, e, "The account or its ledger")) : null;
    // Stop's close brings the read it was sized from, so its reduce check sees the same holding.
    const state = early?.state ?? (market.kind === "outcome" ? (known ?? (await read(venue, seat).catch((e: Error) => unread(row, e, "The account")))) : null);
    band(row, market, await markOf(venue, market).catch(() => null), input.buy, fixed(price));
    if (early) band(row, market, await outcomePrice(row, venue, market, fixed(size), early.state), input.buy, fixed(price));
    // A sale resting or still in flight has spoken for that much of the holding already.
    const held = state?.positions.find((p) => p.market === market.name)?.size;
    const resting = state?.orders.filter((o) => o.market === market.name && !o.buy).reduce((sum, o) => sum + fixed(o.size), 0n) ?? 0n;
    const flying = market.kind === "outcome" ? inFlight(seat).filter((r) => r.market === market.name && r.buy === 0).reduce((sum, r) => sum + fixed(r.size), 0n) : 0n;
    const reducing = input.reduceOnly || (!input.buy && market.kind === "outcome" && (held ? fixed(held) : 0n) - resting - flying >= fixed(size));
    if (!opens && !reducing) refuse(row, "market_not_allowed", `${input.market} is no longer one of the mandate's markets: an earlier mandate named it, so a position there may only be reduced, with a reduce-only order or an outcome sale up to the holding.`);
    const agentSale = origin.source === "agent" && reducing && !input.reduceOnly;
    const free = reducing && !agentSale;
    const checked = { ...row, size, price, counted: free ? 0 : 1 };
    let failed: Error | null = null;
    const approved = await principal(seat, venue).catch((e: Error) => ((failed = e), null));
    if (approved === false) refuse(checked, "not_approved", `The seat's key ${keyOf(seat)} is not approved for ${mandate.account} on ${venue.name}: the client has not approved it, or revoked it. Nothing was signed.`);
    if (!free) {
      if (approved === null) unread(checked, failed!, "Whether the key is still approved");
      const offset = await offsetOf(venue).catch((e: Error) => unread(checked, e, "The venue's clock"));
      if (Math.abs(offset) > MAX_SKEW_MS) refuse(checked, "clock_skew", `The desk's clock is ${(Math.abs(offset) / 1000).toFixed(1)} seconds ${offset > 0 ? "behind" : "ahead of"} the venue's, more than the ${MAX_SKEW_MS / 1000} seconds the mandate's end and limits are measured within, so nothing new opens until they agree. Cancels and reduce-only orders still pass.`);
      const at = Math.floor(venueNow(seat) / 1000);
      if (at >= mandate.ends) refuse(checked, "mandate_ended", "The mandate has ended. Only cancels and reduce-only orders are signed for the agent now.");
      const signed = trades.counted(seat.holdingId, seconds() - HOUR);
      if (signed >= mandate.maxOrdersHour) refuse(checked, "orders_per_hour", `The mandate allows ${mandate.maxOrdersHour} orders an hour, spot and outcome sales included, and ${signed} were placed in the last 60 minutes. Cancels and reduce-only orders still pass.`);
      if (agentSale) await losses(seat, venue, checked, early);
      // A spot sale spends what the account holds and opens nothing, so the value and exposure limits do not apply.
      else if (input.buy || market.kind !== "spot") {
        const landing = inFlight(seat).find((r) => r.market === market.name);
        if (landing) refuse(checked, "order_in_flight", `An order of yours in ${market.name} whose answer was lost may still land until ${new Date((landing.nonce ?? landing.at * 1000) + LOST_MS).toISOString().slice(11, 19)} UTC. Wait for it, then read the account: sending another now could fill twice. Nothing was signed.`);
        await holds(seat, venue, checked, market, markets, { buy: input.buy, size: fixed(size), price: fixed(price) }, early);
        if (market.kind === "perp" && market.maxLeverage > 1) await leverage(seat, venue, origin, market);
      }
    }
    const { id, sent } = await sign(seat, venue, checked, { kind: "order", orders: [{ market, buy: input.buy, size, price, tif: input.tif, reduceOnly: input.reduceOnly }] });
    return { id, status: sent.statuses[0] ?? null, error: sent.ok ? null : sent.error };
  }

  /**
   * The market's price now: on a perp the venue's mark price, elsewhere its mid, or the middle of its best bid and ask
   * where the venue lists none. Null when neither side of the book has an order.
   */
  async function markOf(venue: Venue, market: Market): Promise<string | null> {
    if (market.mark !== null) return market.mark;
    const { bids, asks } = await venue.book(market, 1);
    if (!bids[0] || !asks[0]) return null;
    return text((fixed(bids[0].price) + fixed(asks[0].price)) / 2n);
  }

  /**
   * An outcome's price for an order of `size` from the agent: the middle of what selling it into the bids and buying it
   * from the asks would average now, the account's own orders taken out and what the book lacks counted at 0 and 1. A
   * few contracts on a thin book cannot move it far, and when it is further than OUTCOME_MID_BOUND from the venue's
   * mid, the book is too thin to price the order and it is refused. The order is held to the band around this and
   * around the mid. Stop trading closes from the mid alone: an immediate order capped near the mid, which is never
   * below the best bid, takes only the bids close to it and leaves the rest open for the next round.
   */
  async function outcomePrice(row: Base, venue: Venue, market: Market, size: bigint, state: Account): Promise<string> {
    const book = await venue.book(market, 20).catch((e: Error) => unread(row, e, `${market.name}'s book`));
    const own = state.orders.filter((o) => o.market === market.name);
    const walk = (levels: { price: string; size: string }[], mine: OpenOrder[], missing: bigint) => {
      const taken = new Map<bigint, bigint>();
      for (const o of mine) taken.set(fixed(o.price), (taken.get(fixed(o.price)) ?? 0n) + fixed(o.size));
      let left = size;
      let paid = 0n;
      for (const level of levels) {
        if (left <= 0n) break;
        const theirs = fixed(level.size) - (taken.get(fixed(level.price)) ?? 0n);
        if (theirs <= 0n) continue;
        const take = theirs < left ? theirs : left;
        paid += (take * fixed(level.price)) / ONE;
        left -= take;
      }
      return ((paid + (left * missing) / ONE) * ONE) / size;
    };
    const bid = walk(book.bids, own.filter((o) => o.buy), 0n);
    const ask = walk(book.asks, own.filter((o) => !o.buy), ONE);
    const price = (bid + ask) / 2n;
    const mid = market.mark !== null ? fixed(market.mark) : book.bids[0] && book.asks[0] ? (fixed(book.bids[0].price) + fixed(book.asks[0].price)) / 2n : null;
    if (mid === null || abs(price - mid) > OUTCOME_MID_BOUND) refuse(row, "no_price", `${market.name}'s book is too thin to price an order of ${text(size)} now: it would average ${text(price)} across both sides, against a mid of ${mid === null ? "none" : text(mid)}. Nothing was signed.`);
    return text(price);
  }

  /** Refuses an order priced further from the market's price now than PRICE_BAND, and any order when there is no price. */
  function band(row: Base, market: Market, now: string | null, buy: boolean, price: bigint) {
    const mark = now === null ? 0n : fixed(now);
    if (mark <= 0n) refuse(row, "no_price", `${market.name} has no price on the venue now, so the order cannot be checked against it. Nothing was signed.`);
    const room = market.kind === "outcome" ? PRICE_BAND.outcome : (mark * PRICE_BAND.share) / 100n;
    if (buy && price > mark + room) refuse(row, "off_price", `A buy at ${text(price)} is more than ${market.kind === "outcome" ? text(room) : `${PRICE_BAND.share}%`} above ${market.name}'s price now, ${text(mark)}. Nothing was signed.`);
    if (!buy && price < mark - room) refuse(row, "off_price", `A sale at ${text(price)} is more than ${market.kind === "outcome" ? text(room) : `${PRICE_BAND.share}%`} below ${market.name}'s price now, ${text(mark)}. Nothing was signed.`);
  }

  /** The account's value now, checked, or as `taken` for this order, and the loss limits held against it. */
  async function losses(seat: SeatMandate, venue: Venue, row: Base, taken: Snapshot | null = null) {
    const { mandate } = seat;
    const snap = taken ?? (await snapshot(seat, venue).catch((e: Error) => unread(row, e, "The account or its ledger")));
    if (snap.state.value === null) refuse(row, "account_mode", `${snap.state.unvalued ?? "The venue could not value the account."} Nothing was signed.`);
    const value = usdc(fixed(snap.state.value));
    if (value <= 0n) refuse(row, "no_value", "The account holds nothing to trade with.");
    const { day, month } = periods(seat, snap, value);
    if (day.loss >= BigInt(mandate.maxLossDay)) refuse(row, "day_loss_limit", `The account is down ${usdcText(day.loss)} USDC today (UTC), at or past the mandate's ${usdcText(mandate.maxLossDay)} USDC. No new position opens until the next UTC day.`);
    if (month.loss >= BigInt(mandate.maxLossMonth)) refuse(row, "month_loss_limit", `The account is down ${usdcText(month.loss)} USDC this seat month, at or past the mandate's ${usdcText(mandate.maxLossMonth)} USDC. No new position opens until the next month.`);
    return { snap, value };
  }

  /** The value, loss and exposure limits an opening order is held to, against the account as the venue reports it now. */
  async function holds(seat: SeatMandate, venue: Venue, row: Base, market: Market, markets: Market[], order: { buy: boolean; size: bigint; price: bigint }, taken: Snapshot | null = null) {
    const { mandate } = seat;
    const { snap, value } = await losses(seat, venue, row, taken);
    const after = exposure(seat, snap.state, markets, { market, ...order });
    const one = after.of(market.name);
    if (one > BigInt(mandate.maxPosition)) refuse(row, "over_position", `With this order, ${market.name} could reach ${usdcText(one)} USDC if it and the market's resting orders filled, over the mandate's ${usdcText(mandate.maxPosition)} USDC a position.`);
    if (after.total > BigInt(mandate.maxTotal)) refuse(row, "over_total", `With this order, positions and resting orders in the mandate's markets could reach ${usdcText(after.total)} USDC, over the mandate's ${usdcText(mandate.maxTotal)} USDC in total.`);
    if (after.total > value * BigInt(mandate.maxLeverage)) refuse(row, "over_leverage", `With this order, positions and resting orders in the mandate's markets could reach ${usdcText(after.total)} USDC against an account value of ${usdcText(value)} USDC, over the mandate's ${mandate.maxLeverage}x.`);
  }

  /** Sets a perp's leverage on the venue to the mandate's, at most the market's, before the first opening order in it. */
  async function leverage(seat: SeatMandate, venue: Venue, origin: Origin, market: Market) {
    const target = Math.min(seat.mandate.maxLeverage, market.maxLeverage);
    const done = trades.actions(seat.holdingId).some((a) => a.kind === "margin" && a.account === seat.mandate.account && a.market === market.name && a.leverage === target && a.state === "done");
    if (done) return;
    const row: Base = { ...base(seat, origin), kind: "margin", market: market.name, leverage: target };
    const { sent } = await sign(seat, venue, row, { kind: "leverage", market, leverage: target, cross: !market.isolated });
    if (!sent.ok) throw new TradeRefused("venue_refused", `${venue.name} refused to set ${market.name}'s leverage to ${target}x (${sent.error}), so the order was not sent.`);
  }

  /** Cancels one of the agent's own resting orders. Always allowed while the key is approved. */
  async function cancel(agentId: string, input: { market: string; oid: number }, origin: Origin) {
    const seat = live(agentId);
    return serial(seat.holdingId, () => lane(seat, origin.source === "agent" ? "agent" : "stop", () => cancelNow(seat, input, origin, true)));
  }

  /**
   * Cancels one of the agent's orders by the client order id it was placed with, which names that order and no other,
   * or by its venue id when it has none.
   */
  async function cancelNow(seat: SeatMandate, input: { market: string; oid: number; cloid?: string | null }, origin: Origin, pace = false) {
    const cloid = input.cloid ?? trades.cloidOf(seat.holdingId, input.oid);
    const row: Base = { ...base(seat, origin), kind: "cancel", market: input.market, oid: input.oid, cloid };
    const venue = venueFor(seat, row);
    if (pace) paced(seat, row);
    if (!trades.ours(seat.holdingId).has({ oid: input.oid, cloid })) refuse(row, "not_agent_order", `Order ${input.oid} was not placed by this agent, so it does not cancel it.`);
    const markets = await venue.markets(scopeOf(seat)).catch((e: Error) => unread(row, e, "The venue's markets"));
    const market = markets.find((m) => m.name === input.market) ?? refuse(row, "unknown_market", `${input.market} is not a market on ${venue.name} now.`);
    const target: CancelIntent = cloid ? { market, cloid: cloid as `0x${string}` } : { market, oid: input.oid };
    const { id, sent } = await sign(seat, venue, row, { kind: "cancel", cancels: [target] });
    return { id, status: sent.statuses[0] ?? null, error: sent.ok ? null : sent.error };
  }

  type Done<T> = T & { ok: boolean; error: string | null };
  const outcome = (out: { status: Status | null; error: string | null }) => ({ ok: out.error === null && out.status?.state !== "error", error: out.error ?? (out.status?.state === "error" ? out.status.error : null) });

  /** Cancels every resting order signed for the seat on this account: one round, against the account read now. */
  async function cancelMine(seat: SeatMandate, state: Account, origin: Origin, only: (o: OpenOrder) => boolean = () => true) {
    const mine = trades.ours(seat.holdingId);
    const cancelled: Done<{ market: string; oid: number }>[] = [];
    for (const o of state.orders.filter((o) => mine.has(o) && only(o))) {
      try {
        cancelled.push({ market: o.market, oid: o.oid, ...outcome(await cancelNow(seat, { market: o.market, oid: o.oid, cloid: o.cloid }, origin)) });
      } catch (error) {
        cancelled.push({ market: o.market, oid: o.oid, ok: false, error: (error as Error).message });
      }
    }
    return cancelled;
  }

  /**
   * What is still open in the markets the seat's key acts in: the agent's resting orders, its orders whose answer was
   * lost and whose action has not expired, which may still land, and every position but spot.
   */
  function stillOpen(seat: SeatMandate, state: Account, markets: Market[]): StillOpen[] {
    const mine = trades.ours(seat.holdingId);
    const byName = new Map(markets.map((m) => [m.name, m]));
    const scope = scopeOf(seat);
    const orders: StillOpen[] = state.orders.filter((o) => mine.has(o)).map((o) => ({ kind: "order", market: o.market, oid: o.oid, cloid: o.cloid, size: o.size, value: null, small: false }));
    const unanswered: StillOpen[] = inFlight(seat).map((r) => ({ kind: "unanswered", market: r.market, oid: null, cloid: r.cloid, size: null, value: null, small: false }));
    const positions = state.positions.filter((p) => {
      const m = byName.get(p.market);
      return fixed(p.size) !== 0n && m !== undefined && m.kind !== "spot" && allows(scope, m);
    });
    return [...orders, ...unanswered, ...positions.map((p): StillOpen => ({ kind: "position", market: p.market, oid: null, cloid: null, size: p.size, value: p.value, small: worthOf(byName.get(p.market)!, p) < SMALL }))];
  }

  /**
   * One round of closing, against the account as read: the agent's resting orders cancelled, then each position closed.
   * A perp closes reduce-only, which cannot sell past the position, so it closes even while an order there may still
   * land. An outcome closes by a sale, so none goes out in a market where an order whose answer never came may still
   * land, and each is sized from one read taken after the cancels, the same read its reduce check uses.
   */
  async function closeRound(seat: SeatMandate, venue: Venue, origin: Origin, state: Account, markets: Market[]) {
    const cancelled = await cancelMine(seat, state, origin);
    const closed: Done<{ market: string; size: string }>[] = [];
    const flying = new Set(inFlight(seat).map((r) => r.market));
    const kind = (name: string) => markets.find((m) => m.name === name)?.kind;
    const positions = stillOpen(seat, state, markets).filter((o) => o.kind === "position" && !(kind(o.market) === "outcome" && flying.has(o.market)));
    const now = positions.some((p) => kind(p.market) === "outcome") ? await read(venue, seat) : state;
    for (const p of positions) {
      const market = markets.find((m) => m.name === p.market)!;
      // An outcome sale already resting, such as the client's own, has that part of the holding: sell the rest.
      const held = market.kind === "outcome" ? fixed(now.positions.find((q) => q.market === p.market)?.size ?? "0") : fixed(p.size!);
      const offered = market.kind === "outcome" ? now.orders.filter((o) => o.market === p.market && !o.buy).reduce((sum, o) => sum + fixed(o.size), 0n) : 0n;
      const size = held - offered;
      if (market.kind === "outcome" && size <= 0n) continue;
      const buy = size < 0n;
      try {
        const mark = (await markOf(venue, market).catch(() => null)) ?? (() => { throw new TradeRefused("no_price", `${p.market} has no price on the venue now to close at.`); })();
        // An outcome holding closes by selling it; only a perp takes the reduce-only flag.
        const out = await placeNow(seat, { market: p.market, buy, size: text(abs(size)), price: venue.slipped(market, mark, buy, CLOSE_SLIPPAGE), tif: "Ioc", reduceOnly: market.kind === "perp" }, origin, false, market.kind === "outcome" ? now : null);
        closed.push({ market: p.market, size: text(size), ...outcome(out) });
      } catch (error) {
        closed.push({ market: p.market, size: text(size), ok: false, error: (error as Error).message });
      }
    }
    return { cancelled, closed };
  }

  /**
   * Cancels every resting order the agent placed, then closes every position in the markets the seat's key acts in with
   * an immediate order a little past the price now, the client's own positions there included. Spot balances stay. It
   * is done only when a fresh read of the account shows none of the agent's orders resting and nothing open worth
   * $10 or more; until then it reads and tries again, up to STOP_ROUNDS times, and says what is still open.
   */
  async function closeAll(agentId: string, origin: Origin) {
    const seat = live(agentId);
    return serial(seat.holdingId, () => lane(seat, "agent", () => closeNow(seat, origin)));
  }

  async function closeNow(seat: SeatMandate, origin: Origin, rounds = STOP_ROUNDS) {
    const venue = venueOf(seat);
    const cancelled: Done<{ market: string; oid: number }>[] = [];
    const closed: Done<{ market: string; size: string }>[] = [];
    let open: StillOpen[] = [];
    let error: string | null = null;
    let state: Account | null = null;
    for (let round = 1; round <= rounds; round++) {
      try {
        const markets = await venue.markets(scopeOf(seat));
        state ??= await read(venue, seat);
        const done = await closeRound(seat, venue, origin, state, markets);
        cancelled.push(...done.cancelled);
        closed.push(...done.closed);
        state = await read(venue, seat);
        open = stillOpen(seat, state, markets);
        error = null;
        if (open.every((o) => o.small)) return { cancelled, closed, rounds: round, flat: true, open, error };
      } catch (e) {
        error = (e as Error).message;
        state = null;
      }
      if (round < rounds) await pause(STOP_PAUSE_MS);
    }
    const still = open.filter((o) => !o.small).map((o) => (o.kind === "position" ? `${o.market} ${o.size}` : o.kind === "unanswered" ? `an order in ${o.market} whose answer was lost, until its action expires` : `order ${o.oid} in ${o.market}`));
    return { cancelled, closed, rounds, flat: false, open, error: error ?? `After ${rounds === 1 ? "this round" : `${rounds} rounds`} these are still open: ${still.join(", ")}.` };
  }

  function stoppable(agentId: string): SeatMandate {
    const seat = lastOf(agentId);
    if (!seat) throw new TradeRefused("no_mandate", "This seat has carried no trading mandate, so there is nothing to stop.");
    return seat;
  }

  /**
   * Stop trading, for the seat from now until the client resumes: renewals included. From now on the agent can only
   * cancel its own orders; then the desk cancels them and closes every position in the markets the key acts in. It acts
   * on the seat's latest mandate, so it still works in the seat's grace and after a month without a mandate. It runs in
   * the request budget's Stop lane, which keeps room nothing else may use. Until a round ends flat, the desk's loop
   * runs it again (`retryStop`).
   */
  async function stop(agentId: string) {
    const seat = stoppable(agentId);
    // Recorded before waiting for any action in flight, so whatever the agent sends next is refused.
    trades.stop(seat.holdingId, seconds(), "client");
    views.delete(seat.holdingId);
    const stopped = trades.stopped(seat.holdingId)!;
    return { stopped, ...(await stopRound(seat, { source: "client", taskId: null })) };
  }

  /**
   * One run of a stop: the client's, with its STOP_ROUNDS rounds in the Stop lane, or the desk's retry, one round in the
   * retry lane, which leaves the Stop lane's own room to the clients. With the key no longer approved it sends nothing
   * and blocks the retries: only the client can close what is left then.
   */
  async function stopRound(seat: SeatMandate, origin: Origin, retry = false) {
    const before = trades.stopOf(seat.holdingId);
    const venue = venueOf(seat);
    let out: Awaited<ReturnType<typeof closeNow>> & { blocked?: "not_approved" };
    try {
      out = await serial(seat.holdingId, () =>
        lane(seat, retry ? "retry" : "stop", async () => {
          if ((await principal(seat, venue).catch(() => null)) === false) {
            const error = `The seat's key ${keyOf(seat)} is no longer approved for ${seat.mandate.account} on ${venue.name}, so the desk can neither cancel nor close anything. Close what is left in Hyperliquid's app, or approve the key again and stop trading again.`;
            return { cancelled: [], closed: [], rounds: 0, flat: false, open: [], error, blocked: "not_approved" as const };
          }
          return closeNow(seat, origin, retry ? 1 : STOP_ROUNDS);
        }),
      );
    } catch (error) {
      out = { cancelled: [], closed: [], rounds: 0, flat: false, open: [], error: (error as Error).message };
    }
    const seen = out.flat ? null : JSON.stringify(out.open.map((o) => [o.kind, o.market, o.size]).sort());
    const wait = out.flat ? null : retry && before?.seen === seen ? Math.min((before.wait ?? RETRY_S) * 2, RETRY_MAX_S) : RETRY_S;
    trades.tried(seat.holdingId, seconds(), out.flat, out.error, { wait, seen, blocked: out.blocked ?? null });
    return out;
  }

  /**
   * A stop that has not ended flat, run again by the desk's loop once its wait is over: its cancels and reduce-only
   * closes are the desk's, which a stop does not refuse. A stop blocked on a revoked key is left to the client.
   */
  async function retryStop(agentId: string) {
    const seat = lastOf(agentId);
    const stop = seat ? trades.stopOf(seat.holdingId) : null;
    if (!seat || !stop || stop.flat_at !== null || stop.blocked) return null;
    if (seconds() < (stop.tried_at ?? stop.at) + (stop.wait ?? RETRY_S)) return null;
    return stopRound(seat, DESK, true);
  }

  /** Lifts a stop. Only the client's signed resume calls this; a renewal or a wipe never does. */
  function resume(agentId: string) {
    const seat = stoppable(agentId);
    const stopped = trades.stopped(seat.holdingId);
    if (!stopped) throw new TradeRefused("not_stopped", "Trading on this seat is not stopped.");
    trades.resume(seat.holdingId, seconds());
    views.delete(seat.holdingId);
    return { resumed: seconds(), stoppedAt: stopped.at };
  }

  /** A read of the account for the agent and the record, kept VIEW_MS and dropped when the seat signs anything. */
  const views = new Map<string, { at: number; load: Promise<{ markets: Market[]; approved: boolean; snap: Snapshot }> }>();
  function viewed(seat: SeatMandate, venue: Venue, by: "agent" | "holder", payer?: string) {
    const kept = views.get(seat.holdingId);
    if (kept && now() - kept.at < VIEW_MS) return kept.load;
    if (by === "agent") readPaced(seat);
    const load = lane(
      seat,
      by,
      async () => {
        const [markets, approved, snap] = await Promise.all([venue.markets(scopeOf(seat)), principal(seat, venue), snapshot(seat, venue, true)]);
        return { markets, approved, snap };
      },
      payer,
    );
    views.set(seat.holdingId, { at: now(), load });
    load.catch(() => {
      if (views.get(seat.holdingId)?.load === load) views.delete(seat.holdingId);
    });
    return load;
  }

  /**
   * The account, what is left under each limit, and its change over the day and the month, as last read: for the agent
   * in its share of the request budget, and for the holder's record in the holder's.
   */
  async function view(agentId: string, by: "agent" | "holder" = "agent", holder?: string) {
    const seat = live(agentId);
    const venue = venueOf(seat);
    const { markets, approved, snap } = await viewed(seat, venue, by, holder?.toLowerCase());
    const value = snap.state.value === null ? null : usdc(fixed(snap.state.value));
    const now = value === null ? null : periods(seat, snap, value);
    const pnl = (p: ReturnType<typeof periodOf>) => ({ from: p.mark.at, start: BigInt(p.mark.value), moved: p.moved, change: -p.loss });
    return {
      seat,
      venue,
      key: keyOf(seat),
      state: snap.state,
      markets: markets.filter((m) => allows(seat.mandate.markets, m)),
      approved,
      room: value === null || now === null ? null : roomOf(seat, snap.state, markets, value, now),
      pnl: now ? { day: pnl(now.day), month: pnl(now.month) } : null,
    };
  }

  /** The mandate's markets with their prices, for the agent, from the prices the venue keeps for every seat. */
  async function markets(agentId: string) {
    const seat = live(agentId);
    const venue = venueOf(seat);
    const all = await lane(seat, "agent", () => venue.markets(scopeOf(seat)));
    return { seat, markets: all.filter((m) => allows(seat.mandate.markets, m)) };
  }

  /** One allowed market's best levels, for the agent: a read of the venue, paced. */
  async function book(agentId: string, market: Market) {
    const seat = live(agentId);
    const venue = venueOf(seat);
    readPaced(seat);
    return lane(seat, "agent", () => venue.book(market, 5));
  }

  function roomOf(seat: SeatMandate, state: Account, markets: Market[], value: bigint, now: ReturnType<typeof periods>): Room {
    const { mandate } = seat;
    const at = seconds();
    const total = exposure(seat, state, markets).total;
    const cap = value * BigInt(mandate.maxLeverage) < BigInt(mandate.maxTotal) ? value * BigInt(mandate.maxLeverage) : BigInt(mandate.maxTotal);
    const left = (limit: bigint, used: bigint) => (limit > used ? limit - used : 0n);
    const lost = (loss: bigint) => (loss > 0n ? loss : 0n);
    const orders = trades.counted(seat.holdingId, at - HOUR);
    return {
      value: usdcText(value),
      exposure: usdcText(total),
      exposureLeft: usdcText(left(cap, total)),
      leverageLeft: usdcText(left(value * BigInt(mandate.maxLeverage), total)),
      lossToday: usdcText(lost(now.day.loss)),
      lossTodayLeft: usdcText(left(BigInt(mandate.maxLossDay), lost(now.day.loss))),
      lossMonth: usdcText(lost(now.month.loss)),
      lossMonthLeft: usdcText(left(BigInt(mandate.maxLossMonth), lost(now.month.loss))),
      ordersThisHour: orders,
      ordersLeft: Math.max(0, mandate.maxOrdersHour - orders),
      endsAt: mandate.ends,
      stopped: trades.stopped(seat.holdingId),
      ended: at >= mandate.ends,
    };
  }

  /**
   * Keeps a live mandate's record current on the desk's loop: its key made, each period's value mark taken in the
   * period's first minutes (in the upkeep lane, since every loss is measured from it; spread by seat over MARK_SPREAD
   * so the seats do not all read at once), and the fills of the agent's orders every SYNC_MS.
   */
  const synced = new Map<string, number>();
  const spreadOf = (holdingId: string) => createHash("sha256").update(holdingId).digest().readUInt32BE(0) % MARK_SPREAD;
  async function tick(agentId: string) {
    const seat = seatOf(agentId);
    if (!seat || !settings.on) return;
    const venue = venueOf(seat);
    keyOf(seat);
    const at = seconds();
    const names = periodNames(seat, at);
    const due = (name: string, start: number) => !trades.markOf(seat.holdingId, name) && at - start >= Math.min(spreadOf(seat.holdingId), Math.max(0, seat.month.end - start - 60));
    if (due(names.day, dayStart(at)) || due(names.month, seat.month.start)) {
      await lane(seat, "upkeep", async () => {
        const snap = await snapshot(seat, venue);
        if (snap.state.value !== null) periods(seat, snap, usdc(fixed(snap.state.value)));
      });
    }
    await syncEvery(seat, venue, SYNC_MS, "desk");
  }

  async function syncEvery(seat: SeatMandate, venue: Venue, ms: number, by: "desk" | "holder", payer?: string) {
    if (now() - (synced.get(seat.holdingId) ?? -Infinity) < ms) return 0;
    synced.set(seat.holdingId, now());
    return lane(seat, by, () => sync(seat, venue), payer);
  }

  /**
   * Cancels the agent's orders under the seat's key that may still rest and that `keep` does not keep: the desk's loop
   * runs it every minute for each key a seat has signed with, and the release runs it with nothing kept. It reads the
   * venue only when the record holds such an order, and finds each on the account by its client order id, so an order
   * whose answer was lost is cancelled as well. An order a read shows gone is not looked for again, unless a later read
   * finds it by its client order id; one whose answer was lost counts as gone only once its action has expired by the
   * venue's clock. Answers how many may still rest, and whether the key is still approved, without which the desk
   * cannot cancel them.
   */
  async function tidy(seat: SeatMandate, keep: (order: Resting, market: Market | undefined) => boolean) {
    const rows = trades.resting(seat.holdingId).filter((r) => same(r.account, seat.mandate.account) && r.network === seat.mandate.network);
    if (rows.length === 0) return { cancelled: [], left: 0, revoked: false };
    const venue = venueOf(seat);
    return serial(seat.holdingId, () =>
      lane(seat, "upkeep", async () => {
        const catalog = new Map((await venue.catalog()).map((m) => [m.name, m]));
        const asked = rows.filter((r) => !keep({ market: r.market, reduceOnly: r.reduce_only === 1 }, catalog.get(r.market)));
        if (asked.length === 0) return { cancelled: [], left: 0, revoked: false };
        const state = await read(venue, seat);
        const at = seconds();
        const on = (r: (typeof asked)[number]) => state.orders.find((o) => (r.cloid !== null && o.cloid === r.cloid) || (r.oid !== null && o.oid === r.oid));
        for (const r of asked) if (!on(r) && (r.oid !== null || expired(seat, r))) trades.gone(seat.holdingId, r.id, at);
        const targets = new Set(asked.map(on).filter((o) => o !== undefined));
        const cancelled = await cancelMine(seat, state, DESK, (o) => targets.has(o));
        const ids = new Set(asked.map((r) => r.id));
        const left = trades.resting(seat.holdingId).filter((r) => ids.has(r.id)).length;
        const revoked = cancelled.some((c) => !c.ok) && (await principal(seat, venue, true).catch(() => true)) === false;
        return { cancelled, left, revoked };
      }),
    );
  }

  async function sync(seat: SeatMandate, venue: Venue) {
    const mine = trades.ours(seat.holdingId);
    if (mine.size === 0) return 0;
    const from = (trades.lastFill(seat.holdingId) ?? seat.month.start * 1000) - 1;
    let added = 0;
    for (const f of await venue.fills(getAddress(seat.mandate.account), Math.max(0, from))) {
      if (!mine.has(f)) continue;
      if (trades.addFill({ holding_id: seat.holdingId, id: f.id, market: f.market, buy: f.buy ? 1 : 0, size: f.size, price: f.price, fee: f.fee, closed_pnl: f.closedPnl, time: f.time, oid: f.oid, hash: f.hash })) added++;
    }
    return added;
  }

  return {
    keyOf,
    keyIfMade,
    destroy,
    place,
    cancel,
    closeAll,
    stop,
    retryStop,
    resume,
    view,
    markets,
    book,
    tick,
    tidy,
    sync: (seat: SeatMandate, holder?: string) => syncEvery(seat, venueOf(seat), SYNC_READ_MS, "holder", holder?.toLowerCase()),
  };
}

export type Guard = ReturnType<typeof createGuard>;
