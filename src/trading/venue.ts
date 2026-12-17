import type { Address, Hex, LocalAccount } from "viem";
import type { Lane } from "./budget.ts";
import type { Network, VenueName } from "./mandate.ts";

/**
 * What a venue supplies to trading: its markets and their prices, the account reader, and the signing of the few actions
 * the guard allows. The mandate and the guard are the same for every venue; a new venue implements this and nothing
 * else. Amounts and prices are decimal strings, as venues give them.
 */

export type MarketKind = "perp" | "spot" | "outcome";

export interface Market {
  /** The name the mandate lists and the agent uses: "BTC", "xyz:TSLA", "PURR/USDC". */
  name: string;
  kind: MarketKind;
  /** The venue's own id for orders. */
  asset: number;
  /** Decimals an order's size may have. */
  szDecimals: number;
  /** Decimals a price may have at most, before the venue's significant-figure rule. */
  pxDecimals: number;
  /** 1 where the venue lends nothing: spot and fully collateralised outcomes. */
  maxLeverage: number;
  /** Margin is isolated to each position only (many stock perps): leverage is set isolated, never cross. */
  isolated: boolean;
  /** The venue's mark price on a perp, its mid on anything else, or null when it has none now. */
  mark: string | null;
  /** What the market is, in the venue's words, when it says more than the name (an outcome's question). */
  description?: string;
  /**
   * An outcome's underlying asset ("BTC" for a daily BTC price outcome), for the venue's own recurring outcomes only:
   * one another deployer lists never has it, whatever its description says.
   */
  underlying?: string;
}

export interface Position {
  market: string;
  /** Signed: negative is short. */
  size: string;
  entry: string | null;
  /** What the position is worth at the mark, unsigned, in USDC. */
  value: string;
  unrealized: string;
}

export interface OpenOrder {
  market: string;
  oid: number;
  /** The client order id it was placed with, lowercase, or null for an order placed without one. */
  cloid: string | null;
  buy: boolean;
  size: string;
  price: string;
  reduceOnly: boolean;
  placedAt: number;
}

export interface Account {
  /**
   * What the mandate's limits count, in USDC: its USDC, its perps' equity on the main market and the builder dexes the
   * markets named fall in, and its holdings in those markets at what selling them into the book's bids would fetch,
   * the account's own bids left out. Tokens outside them count as nothing. Null when the account is in a mode the venue's reader cannot value; `unvalued`
   * says why.
   */
  value: string | null;
  unvalued: string | null;
  /** The venue's mode for the account, as read with the value: a valuation holds only while it stays the same. */
  mode: string | null;
  /** Its perp positions on the dexes read, and its holdings in the markets named. */
  positions: Position[];
  orders: OpenOrder[];
}

export interface Fill {
  market: string;
  buy: boolean;
  size: string;
  price: string;
  fee: string;
  /** The profit or loss the venue books on the part of a position this fill closed. */
  closedPnl: string;
  /** Milliseconds. */
  time: number;
  oid: number;
  cloid: string | null;
  hash: Hex | null;
  id: string;
}

/** Money the client moved in (positive) or out (negative) of the account, which is not the agent's profit or loss. */
export interface Transfer {
  time: number;
  amount: string;
  kind: string;
  hash: Hex | null;
}

export type Tif = "Gtc" | "Ioc" | "Alo";

export interface OrderIntent {
  market: Market;
  buy: boolean;
  size: string;
  price: string;
  tif: Tif;
  reduceOnly: boolean;
  /**
   * The client order id, 0x and 32 lowercase hex characters: the guard records it before the order is sent, so the order
   * can be found on the account even when the venue's answer to it is lost. A venue sends no order without one.
   */
  cloid?: `0x${string}`;
}

/** One order to cancel: by the venue's id, or by the client order id it was placed with. */
export type CancelIntent = { market: Market; oid: number } | { market: Market; cloid: `0x${string}` };

/** The only actions a venue signs, and only for the guard. */
export type Action =
  | { kind: "order"; orders: OrderIntent[] }
  | { kind: "cancel"; cancels: CancelIntent[] }
  | { kind: "leverage"; market: Market; leverage: number; cross: boolean };

export type Status =
  | { state: "resting"; oid: number }
  | { state: "filled"; oid: number; size: string; price: string }
  | { state: "done" }
  | { state: "error"; error: string };

export interface Sent {
  /** False when the venue refused the whole action; `error` says why. */
  ok: boolean;
  error: string | null;
  /** One per order or cancel, in order. */
  statuses: Status[];
}

export interface Venue {
  name: VenueName;
  network: Network;
  /** Where a client sees an account or a transaction in the venue's explorer. */
  links: { account: (address: Address) => string; tx: (hash: Hex) => string };
  /** Every market, with a price for those on the venue's main market and in the builder dexes `scope`'s names fall in. */
  markets(scope?: readonly string[]): Promise<Market[]>;
  /** Every market without a price, from the venue's kept list: no request most of the time. */
  catalog(): Promise<Market[]>;
  book(market: Market, depth?: number): Promise<{ bids: { price: string; size: string }[]; asks: { price: string; size: string }[] }>;
  /**
   * The account as the venue reports it now, read for a mandate's `markets`: see Account. Its mode may be kept from a
   * read up to a minute old.
   */
  account(user: Address, markets: readonly string[]): Promise<Account>;
  /** The account's mode, read now; reads of the account just after use it. */
  mode(user: Address): Promise<string>;
  /**
   * How far the venue's clock is ahead of the desk's, in milliseconds, as read at most a minute ago: what the venue's
   * time is now is the desk's time plus this.
   */
  clock(): Promise<number>;
  /** The account `agent` is approved to trade for now, or null when no account has approved it. */
  principal(agent: Address): Promise<Address | null>;
  /** Whether `account` has approved `agent` to trade for it now. */
  approved(agent: Address, account: Address): Promise<boolean>;
  fills(user: Address, fromMs: number): Promise<Fill[]>;
  /**
   * Money moved in or out of what `account` counts for `markets` since `fromMs`, which is not trading profit or loss:
   * a move between two of the account's own balances counts only when one side is counted and the other is not.
   * Throws a VenueError when an entry cannot be read, so the guard fails closed rather than miscount a loss.
   */
  transfers(user: Address, fromMs: number, markets: readonly string[]): Promise<Transfer[]>;
  /** A price the venue takes for `market`, as it will be sent; throws a VenueError naming the rule otherwise. */
  price(market: Market, price: string): string;
  /** A size the venue takes for `market`, as it will be sent; throws a VenueError naming the rule otherwise. */
  size(market: Market, size: string): string;
  /** A limit price `slippage` (0.05 is 5%) past `mark`, rounded to the venue's rules: what an immediate close sends. */
  slipped(market: Market, mark: string, buy: boolean, slippage: number): string;
  /**
   * Signs `action` with `signer` and sends it. The venue applies it to the account that approved `signer`. Only the
   * guard calls this.
   */
  send(signer: LocalAccount, action: Action, nonce: number): Promise<Sent>;
  /**
   * Runs `work` in a lane of the venue's request budget (src/trading/budget.ts): a request with no room in its lane
   * throws a VenueError `venue_busy` before it is sent.
   */
  run<T>(lane: Lane, seat: string | null, work: () => Promise<T>): Promise<T>;
}

export class VenueError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}
