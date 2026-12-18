import { z } from "zod";

/**
 * A seat's trading mandate: what the client signs into the terms' private part, and the one thing the guard reads to
 * decide whether an order may be signed. Loaded by the browser's quote check too, so it imports nothing from Node.
 */

export const NETWORKS = ["testnet", "mainnet"] as const;
export type Network = (typeof NETWORKS)[number];

export const VENUES = ["hyperliquid"] as const;
export type VenueName = (typeof VENUES)[number];

/** What a seat's holder signs to stop its trading: `hashJson` of this. */
export const STOP_TRADING = { action: "trading.stop" } as const;
/** What a seat's holder signs to lift a stop: `hashJson` of this. Nothing else lifts it. */
export const RESUME_TRADING = { action: "trading.resume" } as const;

/** The skill that carries trading, as it ships with the runtime. */
export const TRADE_SKILL = "trade";

export const MAX_MARKETS = 50;
export const MAX_LEVERAGE = 50;
export const MAX_ORDERS_HOUR = 600;
/** The latest end a mandate may name, from the time it is quoted. */
export const MAX_MANDATE_DAYS = 366;

/**
 * A market as the venue names it ("BTC", "xyz:TSLA", "PURR/USDC", "@107", an outcome's "#6734700"), or the venue's own
 * recurring outcome markets on one asset ("outcomes:BTC"): those get a new name each period, so a mandate that names
 * one would lapse with it.
 */
export const MARKET = /^[#@]?[A-Za-z0-9][A-Za-z0-9:/._-]{0,47}$/;
const FAMILY = "outcomes:";

/**
 * Whether a mandate's list allows `market`: by its name, or an outcome by its family. A venue gives `underlying` only
 * for its own recurring outcomes, never for one another deployer lists, so a family cannot take in a lookalike.
 */
export function allows(markets: readonly string[], market: { name: string; kind: string; underlying?: string }): boolean {
  if (markets.includes(market.name)) return true;
  return market.kind === "outcome" && market.underlying !== undefined && markets.includes(`${FAMILY}${market.underlying}`);
}

/** How a list entry reads to the client. */
export const marketWords = (entry: string) => (entry.startsWith(FAMILY) ? `Hyperliquid's recurring ${entry.slice(FAMILY.length)} outcome markets, every one listed while the mandate runs` : entry);
const wallet = z.string().regex(/^0x[0-9a-fA-F]{40}$/);
const units = z.string().regex(/^[1-9]\d{0,17}$/).describe("USDC in base units: 6 decimals, so 1 USDC is 1000000.");
const dollars = z.string().regex(/^\d{1,12}(\.\d{1,6})?$/, 'Give an amount in USDC as a decimal string, such as "500" or "250.5".');

/** What a client asks for in a seat quote: amounts in USDC as decimal strings. */
export const mandateRequest = z
  .strictObject({
    venue: z.enum(VENUES).describe("Where the agent trades. hyperliquid is the only venue so far."),
    account: wallet.describe("Your account on the venue: the address whose funds the agent trades. You approve the agent's key for it there, and you can revoke that approval at any time."),
    markets: z
      .array(z.string().regex(MARKET, "Name each market as the venue does, such as BTC, xyz:TSLA or PURR/USDC, or Hyperliquid's recurring outcome markets on one asset, such as outcomes:BTC."))
      .min(1, "Allow at least one market.")
      .max(MAX_MARKETS, `Allow at most ${MAX_MARKETS} markets.`)
      .refine((list) => new Set(list).size === list.length, "List each market once.")
      .describe("The only markets the agent may open positions in, as the venue names them."),
    maxPosition: dollars.describe("The most one position may be worth, in USDC, at the order's price."),
    maxTotal: dollars.describe("The most every position and every resting order together may be worth, in USDC."),
    maxLeverage: z.number().int().min(1).max(MAX_LEVERAGE).describe("The most the total may be, as a multiple of the account's value. 1 means no borrowing."),
    maxLossDay: dollars.describe("The loss in a UTC day, in USDC, measured from the account's value, at which no new position opens until the next day. Positions already open stay open and can lose more."),
    maxLossMonth: dollars.describe("The loss in the seat's month, in USDC, measured from the account's value, at which no new position opens until the next month. Positions already open stay open and can lose more."),
    maxOrdersHour: z.number().int().min(1).max(MAX_ORDERS_HOUR).describe("The most orders the agent may place in any 60 minutes, spot and outcome sales included. Cancels and reduce-only orders are not counted."),
    ends: z.number().int().describe("When the mandate ends, in unix seconds: from then on the agent may only cancel its orders and send reduce-only orders."),
  })
  .describe("A trading mandate for the seat: the agent trades your own account on the venue, within these limits, through a key you approve there. The key cannot withdraw, and the desk signs only orders, cancels and margin settings with it.");

export type MandateRequest = z.infer<typeof mandateRequest>;

/** The mandate as the terms' private part carries it, and as the guard reads it. */
export const mandateSchema = z
  .strictObject({
    skill: z.strictObject({ name: z.literal(TRADE_SKILL), version: z.string().max(32), hash: z.string().regex(/^0x[0-9a-f]{64}$/) }).describe("The trade skill the seat loads, at the version and hash the desk ships."),
    venue: z.enum(VENUES),
    network: z.enum(NETWORKS),
    account: wallet.describe("The client's account on the venue."),
    markets: z.array(z.string().regex(MARKET)).min(1).max(MAX_MARKETS),
    maxPosition: units,
    maxTotal: units,
    maxLeverage: z.number().int().min(1).max(MAX_LEVERAGE),
    maxLossDay: units,
    maxLossMonth: units,
    maxOrdersHour: z.number().int().min(1).max(MAX_ORDERS_HOUR),
    ends: z.number().int(),
  })
  .describe("A seat's trading mandate. The desk signs an order for the agent only when it fits, with a key it makes for the seat once the seat is paid. Past a limit or the mandate's end the agent may still cancel and reduce; once the client stops trading it may only cancel its own orders.");

export type Mandate = z.infer<typeof mandateSchema>;

export class MandateError extends Error {
  readonly code = "bad_mandate";
}

export class TradingOff extends Error {
  readonly code = "trading_off";
  constructor() {
    super("This desk does not take trading mandates. Ask without trading.");
  }
}

/** A decimal USDC amount in base units. */
export function usdcUnits(amount: string): bigint {
  const [whole, fraction = ""] = amount.split(".");
  return BigInt(whole!) * 1_000_000n + BigInt(fraction.padEnd(6, "0"));
}

/** Base units as a decimal amount without trailing zeros, with thousands separated: 1250500000 is "1,250.5". */
export function usdcText(units: bigint | string): string {
  const v = BigInt(units);
  const sign = v < 0n ? "-" : "";
  const abs = v < 0n ? -v : v;
  const whole = (abs / 1_000_000n).toString().replace(/\B(?=(\d{3})+$)/g, ",");
  const fraction = (abs % 1_000_000n).toString().padStart(6, "0").replace(/0+$/, "");
  return `${sign}${whole}${fraction ? `.${fraction}` : ""}`;
}

/**
 * The mandate a quote carries for `asked`: every limit as asked, checked against each other. The skill and the network
 * are the desk's to fill in. It names no key: the desk makes one for the seat once the seat is paid.
 */
export function buildMandate(asked: MandateRequest, ctx: { skill: Mandate["skill"]; network: Network; now: number }): Mandate {
  const amount = (field: "maxPosition" | "maxTotal" | "maxLossDay" | "maxLossMonth") => {
    const units = usdcUnits(asked[field]);
    if (units === 0n) throw new MandateError(`${field} is more than 0 USDC.`);
    return units;
  };
  const position = amount("maxPosition");
  const total = amount("maxTotal");
  const day = amount("maxLossDay");
  const month = amount("maxLossMonth");
  if (position > total) throw new MandateError("maxPosition is at most maxTotal: one position cannot be worth more than every position together.");
  if (day > month) throw new MandateError("maxLossDay is at most maxLossMonth.");
  if (asked.ends < ctx.now + 3_600) throw new MandateError("The mandate ends at least an hour from now.");
  if (asked.ends > ctx.now + MAX_MANDATE_DAYS * 86_400) throw new MandateError(`The mandate ends within ${MAX_MANDATE_DAYS} days of now. Renew it with the seat to go on.`);
  return {
    skill: ctx.skill,
    venue: asked.venue,
    network: ctx.network,
    account: asked.account,
    markets: asked.markets,
    maxPosition: position.toString(),
    maxTotal: total.toString(),
    maxLeverage: asked.maxLeverage,
    maxLossDay: day.toString(),
    maxLossMonth: month.toString(),
    maxOrdersHour: asked.maxOrdersHour,
    ends: asked.ends,
  };
}

/** Why a quote's mandate is not the one asked for, or null when every limit is as asked and the desk's parts are in range. */
export function mandateDiffers(carried: Mandate, asked: MandateRequest): string | null {
  const same = (field: "maxPosition" | "maxTotal" | "maxLossDay" | "maxLossMonth") => BigInt(carried[field]) === usdcUnits(asked[field]);
  if (carried.venue !== asked.venue) return `the venue is ${carried.venue}, not ${asked.venue}`;
  if (carried.account.toLowerCase() !== asked.account.toLowerCase()) return `the account is ${carried.account}, not ${asked.account}`;
  if (carried.markets.length !== asked.markets.length || carried.markets.some((m, i) => m !== asked.markets[i])) return `the markets are ${carried.markets.join(", ")}, not ${asked.markets.join(", ")}`;
  for (const field of ["maxPosition", "maxTotal", "maxLossDay", "maxLossMonth"] as const) if (!same(field)) return `${field} is ${usdcText(carried[field])} USDC, not ${asked[field]}`;
  if (carried.maxLeverage !== asked.maxLeverage) return `maxLeverage is ${carried.maxLeverage}, not ${asked.maxLeverage}`;
  if (carried.maxOrdersHour !== asked.maxOrdersHour) return `maxOrdersHour is ${carried.maxOrdersHour}, not ${asked.maxOrdersHour}`;
  if (carried.ends !== asked.ends) return `the mandate ends at ${carried.ends}, not ${asked.ends}`;
  return null;
}

const VENUE_NAMES: Record<VenueName, string> = { hyperliquid: "Hyperliquid" };
export const venueName = (venue: VenueName) => VENUE_NAMES[venue];

const day = (seconds: number) => new Date(seconds * 1000).toISOString().replace(/:\d\d\.000Z$/, " UTC").replace("T", " ");

/**
 * The mandate in plain words, one line each, as the web app, the CLI and MCP show it right above the signature and
 * on the seat page. The same words everywhere, so a client reads one mandate however it hires.
 */
export function mandateLines(m: Mandate): { label: string; text: string }[] {
  const venue = venueName(m.venue);
  return [
    { label: "Account", text: `Your ${venue} account ${m.account}${m.network === "testnet" ? ", on the testnet" : ""}. Your funds stay in it.` },
    { label: "Agent key", text: `Made for this seat in the desk's enclave once you pay, and shown in the seat's trading record. Approve it on ${venue}'s API page as an API wallet, valid until the mandate ends or later. The key cannot withdraw, and the desk signs only orders, cancels and margin settings with it.` },
    { label: "Markets", text: m.markets.map(marketWords).join("; ") },
    { label: "Largest position", text: `${usdcText(m.maxPosition)} USDC in one market, ${usdcText(m.maxTotal)} USDC across these markets, positions and resting orders together.` },
    { label: "Leverage", text: m.maxLeverage === 1 ? "None: positions and orders in these markets stay within the account's value." : `At most ${m.maxLeverage}x the account's value, positions and resting orders in these markets together.` },
    { label: "Loss limits", text: `${usdcText(m.maxLossDay)} USDC a day (UTC) and ${usdcText(m.maxLossMonth)} USDC in the seat's month, measured from the account's value. At either limit the agent opens nothing new until the period ends. Positions already open stay open and can lose more.` },
    { label: "Orders", text: `At most ${m.maxOrdersHour} an hour, spot and outcome sales included. Cancels and reduce-only orders are not counted. A price more than 10% worse than the market's price now, or 0.05 on an outcome, is refused.` },
    { label: "Ends", text: `${day(m.ends)}. After that the agent may only cancel its orders and send reduce-only orders.` },
    { label: "To stop", text: `Use Stop trading from the CLI or MCP until the seat is released: the desk cancels the agent's resting orders, closes every position in these markets with immediate orders, yours as well, leaves spot balances as they are, and signs nothing more for the agent until you resume. If anything is left open, the desk keeps trying until it is closed, unless you revoke the key. Revoking the key on ${venue} stops every signature, at any time.` },
    { label: "When the seat ends", text: `The desk cancels the agent's resting orders when the last month with this mandate ends, and deletes the key when the seat is released. Your positions stay. Revoke the key on ${venue}'s API page as well.` },
  ];
}
