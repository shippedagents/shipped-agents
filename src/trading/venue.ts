import type { Address, Hex, LocalAccount } from "viem";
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
  /** The venue's mark or mid price, or null when it has none now. */
  mark: string | null;
  /** What the market is, in the venue's words, when it says more than the name (an outcome's question). */
  description?: string;
  /** An outcome's underlying asset, when the venue states one ("BTC" for a daily BTC price outcome). */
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
  buy: boolean;
  size: string;
  price: string;
  reduceOnly: boolean;
  placedAt: number;
}

export interface Account {
  /** Everything the account holds, in USDC, as the venue values it. */
  value: string;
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
}

/** The only actions a venue signs, and only for the guard. */
export type Action =
  | { kind: "order"; orders: OrderIntent[] }
  | { kind: "cancel"; cancels: { market: Market; oid: number }[] }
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
  book(market: Market, depth?: number): Promise<{ bids: { price: string; size: string }[]; asks: { price: string; size: string }[] }>;
  /** The account as the venue reports it now: every position and resting order on its main market and on the markets named. */
  account(user: Address, markets: readonly string[]): Promise<Account>;
  /** The account `agent` is approved to trade for now, or null when no account has approved it. */
  principal(agent: Address): Promise<Address | null>;
  fills(user: Address, fromMs: number): Promise<Fill[]>;
  /**
   * Money moved in or out of the account since `fromMs`, which is not trading profit or loss. Throws a VenueError when
   * an entry cannot be read as either, so the guard fails closed rather than miscount a loss.
   */
  transfers(user: Address, fromMs: number): Promise<Transfer[]>;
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
}

export class VenueError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}
