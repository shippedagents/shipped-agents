import { createHash } from "node:crypto";
import { getAddress, type Address, type LocalAccount } from "viem";
import type { Keystore } from "../keystore.ts";
import { abs, fixed, notional, ONE, text, usdc } from "./decimal.ts";
import { allows, usdcText, type Mandate, type Network } from "./mandate.ts";
import type { Source, TradeStore } from "./store.ts";
import { VenueError, type Account, type Action, type Market, type Sent, type Status, type Tif, type Transfer, type Venue } from "./venue.ts";

/**
 * The guard: the one place an order is signed. Every order, cancel and leverage change the agent or the client asks for
 * comes here; the guard reads the account's live state from the venue, holds the request to the seat's mandate, logs
 * the decision, and only then has the enclave key sign. Cancels of the agent's own orders always pass, and reduce-only
 * orders pass the mandate's limits until the client stops trading. Nothing else in the desk loads a trading key or calls a venue's `send`
 * (test/trading-guard.test.ts holds the source to that).
 */

export interface TradingSettings {
  on: boolean;
  network: Network;
  /** Mainnet orders are signed only with this set as well as the network. */
  mainnet: boolean;
}

/** The seat a request is for, as its current month's terms give it. */
export interface SeatMandate {
  holdingId: string;
  agentId: string;
  /** The terms that carry the mandate: a stop holds for them, and a renewal's new terms start afresh. */
  termsHash: string;
  mandate: Mandate;
  month: { start: number; end: number };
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

/** A close sent by Stop trading or close-all: an immediate order this far past the mark, reduce-only. */
export const CLOSE_SLIPPAGE = 0.05;
/**
 * How much worse than the venue's price now an order may be priced: a buy at most this far above it, a sale at most
 * this far below. An agent that could price freely could sell the client's holdings into its own bid in a thin market.
 * Outcomes settle between 0 and 1, so theirs is a fixed amount a contract rather than a share of the price.
 */
export const PRICE_BAND = { share: 10n, outcome: ONE / 20n } as const;
const HOUR = 3_600;

/** What is left under each limit, as the agent's tools and the seat page show it. */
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

const dayOf = (seconds: number) => new Date(seconds * 1000).toISOString().slice(0, 10);
const dayStart = (seconds: number) => seconds - (seconds % 86_400);

export function createGuard({ trades, keys, venues, settings, seatOf, now = () => Date.now() }: {
  trades: TradeStore;
  keys: Pick<Keystore, "load" | "loadOrCreate" | "has">;
  /** The venue for a network; the guard refuses a mandate for a network it is not given. */
  venues: (network: Network) => Venue | null;
  settings: TradingSettings;
  /** The live mandate of the seat an agent works, or null when it has none. */
  seatOf: (agentId: string) => SeatMandate | null;
  now?: () => number;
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
  const keyName = (agentId: string, account: string) => `trade-${createHash("sha256").update(`${agentId}:${account.toLowerCase()}`).digest("hex").slice(0, 40)}`;

  /**
   * The address of the key the desk signs with for `account` on this agent: generated in the enclave the first time a
   * quote names the pair, sealed, and never the agent's own wallet. Only its address leaves this module.
   */
  function agentKey(agentId: string, account: string): Address {
    return keys.loadOrCreate(keyName(agentId, account)).address;
  }

  function signer(seat: SeatMandate): LocalAccount {
    const name = keyName(seat.agentId, seat.mandate.account);
    if (!keys.has(name)) throw new TradeRefused("no_key", "The desk holds no key for this mandate's account.");
    const key = keys.load(name);
    if (key.address.toLowerCase() !== seat.mandate.agent.toLowerCase()) throw new TradeRefused("no_key", "The desk's key for this account is not the one the mandate names.");
    return key;
  }

  function live(agentId: string): SeatMandate {
    const seat = seatOf(agentId);
    if (!seat) throw new TradeRefused("no_mandate", "This seat's terms carry no trading mandate, so nothing can be signed for it.");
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
    opening: 0,
  });

  type Base = ReturnType<typeof base> & { kind: "order" | "cancel" | "margin" };

  /** Logs the refusal with what was asked, then throws it. */
  function refuse(row: Base, code: string, message: string): never {
    trades.add({ ...row, decision: "refused", code, reason: message });
    throw new TradeRefused(code, message);
  }

  /** Signs and sends one action, logged as signed before the key signs and settled with the venue's answer. */
  async function sign(seat: SeatMandate, venue: Venue, row: Base, action: Action): Promise<{ id: number; sent: Sent }> {
    const key = signer(seat);
    const nonce = trades.nonce(key.address, now());
    const id = trades.add({ ...row, decision: "signed", reason: null, code: null, signer: key.address, nonce });
    let sent: Sent;
    try {
      sent = await venue.send(key, action, nonce);
    } catch (error) {
      trades.settle(id, "unknown", { error: (error as Error).message.slice(0, 300) });
      throw new TradeRefused("outcome_unknown", `The ${row.kind === "margin" ? "margin setting" : row.kind} was signed and sent, and the venue's answer could not be read (${(error as Error).message.slice(0, 160)}). Read the account before trying again.`);
    }
    const first = sent.statuses[0];
    const state = !sent.ok ? "error" : first ? stateOf(first) : "done";
    trades.settle(id, state, sent.ok ? first ?? null : { error: sent.error }, first && "oid" in first ? first.oid : null);
    return { id, sent };
  }

  const stateOf = (s: Status) => (s.state === "error" ? "error" : s.state);

  async function principal(seat: SeatMandate, venue: Venue): Promise<boolean> {
    const of = await venue.principal(getAddress(seat.mandate.agent));
    return of !== null && of.toLowerCase() === seat.mandate.account.toLowerCase();
  }

  const read = (venue: Venue, seat: SeatMandate): Promise<Account> => venue.account(getAddress(seat.mandate.account), seat.mandate.markets);

  /**
   * The period's loss: its value mark, plus what the client moved in since the mark, less what it moved out, less the
   * value now. Positive is a loss. The mark is the value at the period's first read, kept.
   */
  async function lossOf(seat: SeatMandate, venue: Venue, period: string, from: number, value: bigint): Promise<bigint> {
    const ledger = await venue.transfers(getAddress(seat.mandate.account), from * 1000);
    const mark = trades.markOf(seat.holdingId, period) ?? (await markNow(seat, venue, period, from, ledger.length));
    return BigInt(mark.value) + movedOf(ledger, mark.seen) - value;
  }

  /** What the ledger entries after the first `seen` moved into the account, less what they moved out. */
  const movedOf = (ledger: Transfer[], seen: number) => ledger.slice(seen).reduce((sum, t) => sum + usdc(fixed(t.amount)), 0n);

  /**
   * A period's first mark: the value read between two reads of the period's ledger, so a transfer is counted once,
   * either in the value or as moved after it. Ledger times are the venue's and the read's time is the desk's, so
   * neither clock decides; a ledger that changes during the read refuses until the next read.
   */
  async function markNow(seat: SeatMandate, venue: Venue, period: string, from: number, before: number) {
    const value = usdc(fixed((await read(venue, seat)).value));
    const after = await venue.transfers(getAddress(seat.mandate.account), from * 1000);
    if (after.length !== before) throw new Error("the account's ledger changed while its value was read");
    return trades.mark(seat.holdingId, period, seconds(), value, after.length);
  }

  async function losses(seat: SeatMandate, venue: Venue, value: bigint) {
    const at = seconds();
    return {
      day: await lossOf(seat, venue, `day:${dayOf(at)}`, dayStart(at), value),
      month: await lossOf(seat, venue, `month:${seat.month.start}`, seat.month.start, value),
    };
  }

  /** Every market's worst case: the larger of what the position could reach long or short if every resting opening order filled. */
  function exposure(state: Account, markets: Market[], extra?: { market: Market; buy: boolean; size: bigint; price: bigint }): { total: bigint; of: (name: string) => bigint } {
    const names = new Set([...state.positions.map((p) => p.market), ...state.orders.filter((o) => !o.reduceOnly).map((o) => o.market), ...(extra ? [extra.market.name] : [])]);
    const each = new Map<string, bigint>();
    for (const name of names) {
      const position = state.positions.find((p) => p.market === name);
      const size = position ? fixed(position.size) : 0n;
      let long = size > 0n ? size : 0n;
      let short = size < 0n ? -size : 0n;
      // A sale of what the account holds lowers the holding before it opens anything.
      const held = markets.find((m) => m.name === name)?.kind === "outcome" ? long : 0n;
      let price = 0n;
      for (const o of state.orders.filter((o) => o.market === name && !o.reduceOnly)) {
        if (o.buy) long += fixed(o.size);
        else short += fixed(o.size);
        if (fixed(o.price) > price) price = fixed(o.price);
      }
      const mark = markets.find((m) => m.name === name)?.mark;
      if (mark && fixed(mark) > price) price = fixed(mark);
      if (position && size !== 0n) {
        const at = (fixed(position.value) * 10n ** 18n) / abs(size);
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
      const kind = markets.find((m) => m.name === name)?.kind;
      // Spot holds no short: a sale only spends what the account holds. An outcome sold beyond what is held takes
      // the other side, which can lose up to the whole payout of 1 a contract.
      if (kind === "spot") each.set(name, notional(long, price));
      else if (kind === "outcome") each.set(name, notional(long, price) + notional(short, ONE));
      else each.set(name, notional(long > short ? long : short, price));
    }
    return { total: [...each.values()].reduce((a, b) => a + b, 0n), of: (name) => each.get(name) ?? 0n };
  }

  /**
   * Places one order for the agent. An order that can only reduce a position (reduce-only, or a sale of a spot balance)
   * needs only an approved key and an allowed market. Any other order is held to every limit of the mandate first.
   */
  async function place(agentId: string, input: OrderInput, origin: Origin) {
    const seat = live(agentId);
    return serial(seat.holdingId, () => placeNow(seat, input, origin));
  }

  async function placeNow(seat: SeatMandate, input: OrderInput, origin: Origin): Promise<{ id: number; status: Status | null; error: string | null }> {
    const row: Base = { ...base(seat, origin), kind: "order", market: input.market, buy: input.buy ? 1 : 0, size: input.size, price: input.price, tif: input.tif, reduce_only: input.reduceOnly ? 1 : 0 };
    let venue: Venue;
    try {
      venue = venueOf(seat);
    } catch (error) {
      refuse(row, (error as TradeRefused).code, (error as Error).message);
    }
    const { mandate } = seat;
    const markets = await venue.markets(seat.mandate.markets).catch((e: Error) => refuse(row, "venue_unreadable", `The venue's markets could not be read (${e.message.slice(0, 120)}). Nothing was signed.`));
    const market = markets.find((m) => m.name === input.market) ?? refuse(row, "unknown_market", `${input.market} is not a market on ${venue.name} now.`);
    if (!allows(mandate.markets, market)) refuse(row, "market_not_allowed", `${input.market} is not one of the mandate's markets: ${mandate.markets.join(", ")}.`);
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
    // After Stop trading the agent signs nothing more; the client's own close still runs.
    const stopped = trades.stopped(seat.holdingId, seat.termsHash);
    if (stopped && origin.source === "agent") refuse(row, "stopped", "The client stopped trading on this seat. You can cancel your own resting orders, and nothing else is signed for you.");
    band(row, market, await markOf(venue, market).catch(() => null), input.buy, fixed(price));
    const reducing = input.reduceOnly || (!input.buy && (market.kind === "spot" || (market.kind === "outcome" && (await heldOf(seat, venue, market.name)) >= fixed(size))));
    const opening = { ...row, size, price, opening: reducing ? 0 : 1 };
    const approved = await principal(seat, venue).catch(() => null);
    if (approved === false) refuse(opening, "not_approved", `The key ${mandate.agent} is not approved for ${mandate.account} on ${venue.name}: the client has not approved it, or revoked it. Nothing was signed.`);
    if (!reducing) {
      if (approved === null) refuse(opening, "venue_unreadable", "Whether the key is still approved could not be read. Nothing was signed.");
      await holds(seat, venue, opening, market, markets, { buy: input.buy, size: fixed(size), price: fixed(price) });
      if (market.kind === "perp" && market.maxLeverage > 1) await leverage(seat, venue, origin, market);
    }
    const { id, sent } = await sign(seat, venue, opening, { kind: "order", orders: [{ market, buy: input.buy, size, price, tif: input.tif, reduceOnly: input.reduceOnly }] });
    return { id, status: sent.statuses[0] ?? null, error: sent.ok ? null : sent.error };
  }

  /**
   * The market's price now: the venue's mid, or the middle of its best bid and ask where the venue lists no mid (its
   * docs do not say whether outcome mids are listed). Null when neither side of the book has an order.
   */
  async function markOf(venue: Venue, market: Market): Promise<string | null> {
    if (market.mark !== null) return market.mark;
    const { bids, asks } = await venue.book(market, 1);
    if (!bids[0] || !asks[0]) return null;
    return text((fixed(bids[0].price) + fixed(asks[0].price)) / 2n);
  }

  /** Refuses an order priced further from the market's price now than PRICE_BAND, and any order when there is no price. */
  function band(row: Base, market: Market, now: string | null, buy: boolean, price: bigint) {
    const mark = now === null ? 0n : fixed(now);
    if (mark <= 0n) refuse(row, "no_price", `${market.name} has no price on the venue now, so the order cannot be checked against it. Nothing was signed.`);
    const room = market.kind === "outcome" ? PRICE_BAND.outcome : (mark * PRICE_BAND.share) / 100n;
    if (buy && price > mark + room) refuse(row, "off_price", `A buy at ${text(price)} is more than ${market.kind === "outcome" ? text(room) : `${PRICE_BAND.share}%`} above ${market.name}'s price now, ${text(mark)}. Nothing was signed.`);
    if (!buy && price < mark - room) refuse(row, "off_price", `A sale at ${text(price)} is more than ${market.kind === "outcome" ? text(room) : `${PRICE_BAND.share}%`} below ${market.name}'s price now, ${text(mark)}. Nothing was signed.`);
  }

  /** What the account holds in a market now; nothing when it cannot be read, so the order is checked as opening. */
  async function heldOf(seat: SeatMandate, venue: Venue, name: string): Promise<bigint> {
    const state = await read(venue, seat).catch(() => null);
    const size = state?.positions.find((p) => p.market === name)?.size;
    return size ? fixed(size) : 0n;
  }

  /** Every limit an opening order is held to, against the account as the venue reports it now. */
  async function holds(seat: SeatMandate, venue: Venue, row: Base, market: Market, markets: Market[], order: { buy: boolean; size: bigint; price: bigint }) {
    const { mandate } = seat;
    const at = seconds();
    if (trades.stopped(seat.holdingId, seat.termsHash)) refuse(row, "stopped", "The client stopped trading on this seat. Only cancels and the client's own closing orders are signed now.");
    if (at >= mandate.ends) refuse(row, "mandate_ended", "The mandate has ended. Only cancels and reduce-only orders are signed now.");
    const signed = trades.openings(seat.holdingId, at - HOUR);
    if (signed >= mandate.maxOrdersHour) refuse(row, "orders_per_hour", `The mandate allows ${mandate.maxOrdersHour} orders an hour, and ${signed} were placed in the last 60 minutes. Cancels and reduce-only orders still pass.`);
    const state = await read(venue, seat).catch((e: Error) => refuse(row, "venue_unreadable", `The account could not be read (${e.message.slice(0, 120)}). Nothing was signed.`));
    const value = usdc(fixed(state.value));
    if (value <= 0n) refuse(row, "no_value", "The account holds nothing to trade with.");
    const loss = await losses(seat, venue, value).catch((e: Error) => refuse(row, "venue_unreadable", `The account's transfers could not be read (${e.message.slice(0, 120)}). Nothing was signed.`));
    if (loss.day >= BigInt(mandate.maxLossDay)) refuse(row, "day_loss_limit", `The account is down ${usdcText(loss.day)} USDC today (UTC), at or past the mandate's ${usdcText(mandate.maxLossDay)} USDC. No new position opens until the next UTC day.`);
    if (loss.month >= BigInt(mandate.maxLossMonth)) refuse(row, "month_loss_limit", `The account is down ${usdcText(loss.month)} USDC this seat month, at or past the mandate's ${usdcText(mandate.maxLossMonth)} USDC. No new position opens until the next month.`);
    const after = exposure(state, markets, { market, ...order });
    const one = after.of(market.name);
    if (one > BigInt(mandate.maxPosition)) refuse(row, "over_position", `With this order, ${market.name} could reach ${usdcText(one)} USDC if it and the market's resting orders filled, over the mandate's ${usdcText(mandate.maxPosition)} USDC a position.`);
    if (after.total > BigInt(mandate.maxTotal)) refuse(row, "over_total", `With this order, positions and resting orders could reach ${usdcText(after.total)} USDC, over the mandate's ${usdcText(mandate.maxTotal)} USDC in total.`);
    if (after.total > value * BigInt(mandate.maxLeverage)) refuse(row, "over_leverage", `With this order, positions and resting orders could reach ${usdcText(after.total)} USDC against an account value of ${usdcText(value)} USDC, over the mandate's ${mandate.maxLeverage}x.`);
  }

  /** Sets a perp's leverage on the venue to the mandate's, at most the market's, before the first opening order in it. */
  async function leverage(seat: SeatMandate, venue: Venue, origin: Origin, market: Market) {
    const target = Math.min(seat.mandate.maxLeverage, market.maxLeverage);
    const done = trades.actions(seat.holdingId).some((a) => a.kind === "margin" && a.market === market.name && a.leverage === target && a.state === "done");
    if (done) return;
    const row: Base = { ...base(seat, origin), kind: "margin", market: market.name, leverage: target };
    const { sent } = await sign(seat, venue, row, { kind: "leverage", market, leverage: target, cross: !market.isolated });
    if (!sent.ok) throw new TradeRefused("venue_refused", `${venue.name} refused to set ${market.name}'s leverage to ${target}x (${sent.error}), so the order was not sent.`);
  }

  /** Cancels one of the agent's own resting orders. Always allowed while the key is approved. */
  async function cancel(agentId: string, input: { market: string; oid: number }, origin: Origin) {
    const seat = live(agentId);
    return serial(seat.holdingId, () => cancelNow(seat, input, origin));
  }

  async function cancelNow(seat: SeatMandate, input: { market: string; oid: number }, origin: Origin) {
    const row: Base = { ...base(seat, origin), kind: "cancel", market: input.market, oid: input.oid };
    let venue: Venue;
    try {
      venue = venueOf(seat);
    } catch (error) {
      refuse(row, (error as TradeRefused).code, (error as Error).message);
    }
    if (!trades.oids(seat.holdingId).has(input.oid)) refuse(row, "not_agent_order", `Order ${input.oid} was not placed by this agent, so it does not cancel it.`);
    const markets = await venue.markets(seat.mandate.markets).catch((e: Error) => refuse(row, "venue_unreadable", `The venue's markets could not be read (${e.message.slice(0, 120)}).`));
    const market = markets.find((m) => m.name === input.market) ?? refuse(row, "unknown_market", `${input.market} is not a market on ${venue.name} now.`);
    const { id, sent } = await sign(seat, venue, row, { kind: "cancel", cancels: [{ market, oid: input.oid }] });
    return { id, status: sent.statuses[0] ?? null, error: sent.ok ? null : sent.error };
  }

  /**
   * Cancels every resting order the agent placed, then closes every position in the mandate's markets with an
   * immediate reduce-only order a little past the mark. Spot balances are the client's own holdings and stay.
   */
  async function closeAll(agentId: string, origin: Origin) {
    const seat = live(agentId);
    return serial(seat.holdingId, () => closeNow(seat, origin));
  }

  async function closeNow(seat: SeatMandate, origin: Origin) {
    const venue = venueOf(seat);
    const state = await read(venue, seat);
    const markets = await venue.markets(seat.mandate.markets);
    const mine = trades.oids(seat.holdingId);
    const cancelled: { market: string; oid: number; ok: boolean; error: string | null }[] = [];
    for (const o of state.orders.filter((o) => mine.has(o.oid))) {
      try {
        const out = await cancelNow(seat, { market: o.market, oid: o.oid }, origin);
        cancelled.push({ market: o.market, oid: o.oid, ok: out.error === null && out.status?.state !== "error", error: out.error ?? (out.status?.state === "error" ? out.status.error : null) });
      } catch (error) {
        cancelled.push({ market: o.market, oid: o.oid, ok: false, error: (error as Error).message });
      }
    }
    const closed: { market: string; size: string; ok: boolean; error: string | null }[] = [];
    for (const p of state.positions.filter((p) => fixed(p.size) !== 0n)) {
      const market = markets.find((m) => m.name === p.market);
      if (!market || market.kind === "spot" || !allows(seat.mandate.markets, market)) continue;
      const size = fixed(p.size);
      const buy = size < 0n;
      try {
        const mark = (await markOf(venue, market).catch(() => null)) ?? (() => { throw new TradeRefused("no_price", `${p.market} has no price on the venue now to close at.`); })();
        // An outcome holding closes by selling it; only a perp takes the reduce-only flag.
        const out = await placeNow(seat, { market: p.market, buy, size: text(abs(size)), price: venue.slipped(market, mark, buy, CLOSE_SLIPPAGE), tif: "Ioc", reduceOnly: market.kind === "perp" }, origin);
        closed.push({ market: p.market, size: p.size, ok: out.error === null && out.status?.state !== "error", error: out.error ?? (out.status?.state === "error" ? out.status.error : null) });
      } catch (error) {
        closed.push({ market: p.market, size: p.size, ok: false, error: (error as Error).message });
      }
    }
    return { cancelled, closed };
  }

  /**
   * Stop trading: from now on the agent can only cancel its own orders under these terms; then the desk cancels them
   * and closes every position in the mandate's markets.
   */
  async function stop(agentId: string) {
    const seat = live(agentId);
    // Recorded before waiting for any action in flight, so whatever the agent sends next is refused.
    trades.stop(seat.holdingId, seat.termsHash, seconds(), "client");
    const stopped = trades.stopped(seat.holdingId, seat.termsHash)!;
    try {
      return { stopped, ...(await serial(seat.holdingId, () => closeNow(seat, { source: "client", taskId: null }))), error: null as string | null };
    } catch (error) {
      return { stopped, cancelled: [], closed: [], error: (error as Error).message };
    }
  }

  /** The account and what is left under each limit, read now. */
  async function view(agentId: string) {
    const seat = live(agentId);
    const venue = venueOf(seat);
    const [state, markets, approved] = await Promise.all([read(venue, seat), venue.markets(seat.mandate.markets), principal(seat, venue)]);
    return { seat, venue, state, markets: markets.filter((m) => allows(seat.mandate.markets, m)), approved, room: await roomOf(seat, venue, state, markets) };
  }

  async function roomOf(seat: SeatMandate, venue: Venue, state: Account, markets: Market[]): Promise<Room> {
    const { mandate } = seat;
    const at = seconds();
    const value = usdc(fixed(state.value));
    const loss = await losses(seat, venue, value);
    const total = exposure(state, markets).total;
    const cap = value * BigInt(mandate.maxLeverage) < BigInt(mandate.maxTotal) ? value * BigInt(mandate.maxLeverage) : BigInt(mandate.maxTotal);
    const left = (limit: bigint, used: bigint) => (limit > used ? limit - used : 0n);
    const orders = trades.openings(seat.holdingId, at - HOUR);
    return {
      value: usdcText(value),
      exposure: usdcText(total),
      exposureLeft: usdcText(left(cap, total)),
      leverageLeft: usdcText(left(value * BigInt(mandate.maxLeverage), total)),
      lossToday: usdcText(loss.day > 0n ? loss.day : 0n),
      lossTodayLeft: usdcText(left(BigInt(mandate.maxLossDay), loss.day > 0n ? loss.day : 0n)),
      lossMonth: usdcText(loss.month > 0n ? loss.month : 0n),
      lossMonthLeft: usdcText(left(BigInt(mandate.maxLossMonth), loss.month > 0n ? loss.month : 0n)),
      ordersThisHour: orders,
      ordersLeft: Math.max(0, mandate.maxOrdersHour - orders),
      endsAt: mandate.ends,
      stopped: trades.stopped(seat.holdingId, seat.termsHash),
      ended: at >= mandate.ends,
    };
  }

  /**
   * Keeps the record current: the value marks of each period from its first minute, and the fills of the orders the
   * guard signed. Runs on the desk's loop for every seat with a live mandate.
   */
  async function tick(agentId: string) {
    const seat = seatOf(agentId);
    if (!seat || !settings.on) return;
    const venue = venueOf(seat);
    const state = await read(venue, seat);
    await losses(seat, venue, usdc(fixed(state.value)));
    await sync(seat, venue);
  }

  async function sync(seat: SeatMandate, venue: Venue) {
    const mine = trades.oids(seat.holdingId);
    if (mine.size === 0) return 0;
    const from = (trades.lastFill(seat.holdingId) ?? seat.month.start * 1000) - 1;
    let added = 0;
    for (const f of await venue.fills(getAddress(seat.mandate.account), Math.max(0, from))) {
      if (!mine.has(f.oid)) continue;
      if (trades.addFill({ holding_id: seat.holdingId, id: f.id, market: f.market, buy: f.buy ? 1 : 0, size: f.size, price: f.price, fee: f.fee, closed_pnl: f.closedPnl, time: f.time, oid: f.oid, hash: f.hash })) added++;
    }
    return added;
  }

  /**
   * The account's profit or loss over a period that starts at `from`: its value now, less its value at the period's
   * mark, less what the client moved in since, plus what it moved out. Null before the period's first mark.
   */
  async function pnl(seat: SeatMandate, venue: Venue, value: bigint, period: string, from: number) {
    const mark = trades.markOf(seat.holdingId, period);
    if (!mark) return null;
    const moved = movedOf(await venue.transfers(getAddress(seat.mandate.account), from * 1000), mark.seen);
    return { from: mark.at, start: BigInt(mark.value), moved, change: value - BigInt(mark.value) - moved };
  }

  return { agentKey, place, cancel, closeAll, stop, view, tick, sync: (agentId: string) => { const seat = live(agentId); return sync(seat, venueOf(seat)); }, pnl };
}

export type Guard = ReturnType<typeof createGuard>;
