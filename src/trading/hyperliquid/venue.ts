import { getAddress, type Address, type Hex } from "viem";
import { z } from "zod";
import { abs, fixed, ONE, text } from "../decimal.ts";
import type { Network } from "../mandate.ts";
import { VenueError, type Account, type Action, type Fill, type Market, type OpenOrder, type Position, type Sent, type Status, type Transfer, type Venue } from "../venue.ts";
import { signL1, wireAction } from "./signing.ts";

const URLS: Record<Network, string> = { testnet: "https://api.hyperliquid-testnet.xyz", mainnet: "https://api.hyperliquid.xyz" };
const APPS: Record<Network, string> = { testnet: "https://app.hyperliquid-testnet.xyz", mainnet: "https://app.hyperliquid.xyz" };
const MARKETS_MS = 30_000;
/** How long a signed action stays valid: a minute, so it cannot be replayed later even if the agent's nonces are pruned. */
const EXPIRES_MS = 60_000;
/** Time-ranged answers stop at 500 entries (fills at 2000); a full page means read on from its last time. */
const PAGE = 500;
const MAX_PAGES = 20;
const OUTCOME_BASE = 100_000_000;
const SPOT_BASE = 10_000;
const DEX_BASE = 100_000;

export type Fetch = (url: string, init: RequestInit) => Promise<Response>;

const dec = z.string().trim().regex(/^-?\d+(\.\d+)?$/);
const address = z.string().regex(/^0x[0-9a-fA-F]{40}$/);

const perpMeta = z.object({
  universe: z.array(z.object({
    name: z.string().min(1),
    szDecimals: z.number().int().min(0),
    maxLeverage: z.number().int().min(1),
    onlyIsolated: z.boolean().optional(),
    marginMode: z.string().optional(),
    isDelisted: z.boolean().optional(),
  })),
  collateralToken: z.number().int().optional(),
});
const perpDexs = z.array(z.object({ name: z.string().min(1) }).nullable());
const spotMeta = z.object({
  tokens: z.array(z.object({ name: z.string(), szDecimals: z.number().int().min(0), index: z.number().int().min(0) })),
  universe: z.array(z.object({ name: z.string().min(1), tokens: z.tuple([z.number().int(), z.number().int()]), index: z.number().int().min(0) })),
});
const outcomeMeta = z.object({
  outcomes: z.array(z.object({ outcome: z.number().int().min(0), name: z.string(), description: z.string(), sideSpecs: z.array(z.object({ name: z.string() })), quoteToken: z.string().optional() })),
});
const mids = z.record(z.string(), dec);
const clearinghouse = z.object({
  assetPositions: z.array(z.object({ position: z.object({ coin: z.string(), szi: dec, entryPx: dec.nullish(), positionValue: dec, unrealizedPnl: dec }) })),
  marginSummary: z.object({ accountValue: dec }),
});
const spotState = z.object({ balances: z.array(z.object({ coin: z.string(), token: z.number().int().optional(), total: dec, entryNtl: dec.optional() })) });
const openOrders = z.array(z.object({ coin: z.string(), oid: z.number().int(), side: z.enum(["A", "B"]), sz: dec, limitPx: dec, reduceOnly: z.boolean(), timestamp: z.number().int() }));
const fillsSchema = z.array(z.object({ coin: z.string(), side: z.enum(["A", "B"]), sz: dec, px: dec, fee: dec, closedPnl: dec, time: z.number().int(), oid: z.number().int(), hash: z.string().optional(), tid: z.number().int() }));
const ledgerSchema = z.array(z.object({ time: z.number().int(), hash: z.string().optional(), delta: z.looseObject({ type: z.string() }) }));
const roleSchema = z.object({ role: z.string(), data: z.object({ user: address }).optional() });
const level = z.object({ px: dec, sz: dec });
const bookSchema = z.object({ levels: z.tuple([z.array(level), z.array(level)]) });
const exchangeSchema = z.object({ status: z.string(), response: z.unknown() });
const typed = (type: string) => z.object({ type: z.literal(type), data: z.object({ statuses: z.array(z.unknown()) }).optional() });

type Meta = z.infer<typeof perpMeta>;
type Delta = { type: string } & Record<string, unknown>;

interface Catalog {
  /** Every market without its price, which is read fresh on each call. */
  markets: Market[];
  /** The builder dexes listed, whose prices are read on their own. */
  dexes: string[];
  /** The USDC pair each spot token trades in, by token index: where a spot balance is valued and named. */
  pairOf: Map<number, string>;
  usdc: number;
}

const unreadable = (message: string) => new VenueError("venue_unreadable", message);
const hashOf = (h: string | undefined): Hex | null => (h && /^0x[0-9a-fA-F]{64}$/.test(h) ? (h as Hex) : null);
const times = (a: bigint, b: bigint) => (a * b) / ONE;

/**
 * Hyperliquid as a venue: its perps, builder-deployed (HIP-3) perps, spot pairs quoted in USDC and outcomes (HIP-4),
 * read from the info endpoint and traded through an API wallet the client approved. No request is made until a method
 * is called.
 */
export function createHyperliquid({ network, fetch: send = (url, init) => fetch(url, init), url = URLS[network], now = () => Date.now() }: { network: Network; fetch?: Fetch; url?: string; now?: () => number }): Venue {
  const base = url.replace(/\/+$/, "");

  async function post(path: "/info" | "/exchange", body: unknown, what: string): Promise<unknown> {
    const res = await send(`${base}${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }).catch((error: Error) => {
      throw unreadable(`Hyperliquid could not be reached for ${what} (${error.message}).`);
    });
    if (!res.ok) throw unreadable(`Hyperliquid answered ${res.status} to ${what}: ${(await res.text().catch(() => "")).slice(0, 200)}`);
    return res.json().catch(() => {
      throw unreadable(`Hyperliquid's answer to ${what} is not JSON.`);
    });
  }

  async function info<T extends z.ZodType>(body: { type: string } & Record<string, unknown>, schema: T): Promise<z.infer<T>> {
    const parsed = schema.safeParse(await post("/info", body, body.type));
    if (!parsed.success) throw unreadable(`Hyperliquid's answer to ${body.type} is not in the shape the desk reads.`);
    return parsed.data;
  }

  /** Every entry of a time-ranged request from `startTime` on, page by page, without repeats. */
  async function paged<T>(body: { type: string; user: Address; startTime: number }, schema: z.ZodType<T[]>, key: (row: T) => string, time: (row: T) => number): Promise<T[]> {
    const rows = new Map<string, T>();
    let start = body.startTime;
    for (let page = 0; page < MAX_PAGES; page++) {
      const got = await info({ ...body, startTime: start }, schema);
      let added = 0;
      for (const row of got) {
        if (rows.has(key(row))) continue;
        rows.set(key(row), row);
        added++;
      }
      if (got.length < PAGE || added === 0) return [...rows.values()].sort((a, b) => time(a) - time(b));
      start = Math.max(...got.map(time));
    }
    throw unreadable(`Hyperliquid's ${body.type} has more than ${MAX_PAGES} pages since ${new Date(body.startTime).toISOString()}.`);
  }

  function perps(meta: Meta, offset: number): Market[] {
    // An asset id is the index in the whole universe, delisted entries included.
    return meta.universe.flatMap((u, i): Market[] => u.isDelisted ? [] : [{
      name: u.name,
      kind: "perp",
      asset: offset + i,
      szDecimals: u.szDecimals,
      pxDecimals: Math.max(0, 6 - u.szDecimals),
      maxLeverage: u.maxLeverage,
      isolated: u.onlyIsolated === true || u.marginMode === "strictIsolated" || u.marginMode === "noCross",
      mark: null,
    }]);
  }

  async function readCatalog(): Promise<Catalog> {
    // One read of every dex's metadata: the testnet lists hundreds of dexes, and a read for each is rate limited.
    const [dexes, metas, spot, outcomes] = await Promise.all([
      info({ type: "perpDexs" }, perpDexs),
      info({ type: "allPerpMetas" }, z.array(perpMeta)),
      info({ type: "spotMeta" }, spotMeta),
      info({ type: "outcomeMeta" }, outcomeMeta),
    ]);
    const usdc = spot.tokens.find((t) => t.name === "USDC")?.index;
    if (usdc === undefined) throw unreadable("Hyperliquid's spot tokens list no USDC.");
    if (metas.length !== dexes.length || dexes[0] !== null) throw unreadable(`Hyperliquid lists ${dexes.length} perp dexes and ${metas.length} sets of their markets, which do not line up.`);
    const markets = perps(metas[0]!, 0);
    for (const [i, dex] of dexes.entries()) {
      const meta = metas[i]!;
      if (i === 0 || dex === null) continue;
      if (meta.universe.some((u) => !u.name.startsWith(`${dex.name}:`))) throw unreadable(`Hyperliquid's markets for the ${dex.name} dex are not all named ${dex.name}:, so the lists do not line up.`);
      // A dex margined in another token values its positions in that token, and every limit is in USDC.
      if (meta.collateralToken === usdc) markets.push(...perps(meta, DEX_BASE + i * 10_000));
    }
    const tokens = new Map(spot.tokens.map((t) => [t.index, t]));
    const pairOf = new Map<number, string>();
    for (const pair of spot.universe) {
      const [b, q] = pair.tokens;
      const token = tokens.get(b);
      const quote = tokens.get(q);
      if (!token || !quote) throw unreadable(`Hyperliquid's spot pair ${pair.name} names a token it does not list.`);
      if (q !== usdc) continue;
      if (!pairOf.has(b)) pairOf.set(b, pair.name);
      const named = `${token.name}/${quote.name}`;
      markets.push({
        name: pair.name,
        kind: "spot",
        asset: SPOT_BASE + pair.index,
        szDecimals: token.szDecimals,
        pxDecimals: Math.max(0, 8 - token.szDecimals),
        maxLeverage: 1,
        isolated: false,
        mark: null,
        ...(named !== pair.name ? { description: named } : {}),
      });
    }
    for (const o of outcomes.outcomes) {
      if (o.quoteToken !== undefined && o.quoteToken !== "USDC") continue;
      const fields = new Map(o.description.split("|").map((part) => [part.slice(0, part.indexOf(":")), part.slice(part.indexOf(":") + 1)]));
      for (const side of [0, 1]) {
        const encoding = 10 * o.outcome + side;
        const name = `#${encoding}`;
        // Hyperliquid's docs give neither: whole contracts and five decimals are what third-party integrations report.
        markets.push({
          name,
          kind: "outcome",
          asset: OUTCOME_BASE + encoding,
          szDecimals: 0,
          pxDecimals: 5,
          maxLeverage: 1,
          isolated: false,
          mark: null,
          description: question(o.name, o.description, fields, o.sideSpecs[side]?.name ?? `Side ${side}`),
          ...(fields.get("underlying") ? { underlying: fields.get("underlying") } : {}),
        });
      }
    }
    return { markets, dexes: [...new Set(markets.filter((m) => m.name.includes(":")).map((m) => m.name.slice(0, m.name.indexOf(":"))))], pairOf, usdc };
  }

  /**
   * The markets with their prices read now: the list is kept for MARKETS_MS, a price never. Prices come for the main
   * dex, spot and outcomes, and for the builder dexes `scope` names, such as xyz for xyz:TSLA; other dexes' markets
   * are listed without a price.
   */
  async function markets(scope: readonly string[] = []): Promise<Market[]> {
    const { markets, dexes } = await catalog();
    const named = dexes.filter((dex) => scope.some((m) => m.startsWith(`${dex}:`)));
    const read = await Promise.all(["", ...named].map((dex) => info({ type: "allMids", ...(dex ? { dex } : {}) }, mids)));
    const marks: Record<string, string> = Object.assign({}, ...read);
    return markets.map((m) => ({ ...m, mark: marks[m.name] ?? null }));
  }

  let cache: { at: number; load: Promise<Catalog> } | null = null;
  function catalog(): Promise<Catalog> {
    if (cache && now() - cache.at < MARKETS_MS) return cache.load;
    const load = readCatalog();
    cache = { at: now(), load };
    load.catch(() => {
      if (cache?.load === load) cache = null;
    });
    return load;
  }

  async function perpState(user: Address, dex: string) {
    return Promise.all([
      info({ type: "clearinghouseState", user, ...(dex ? { dex } : {}) }, clearinghouse),
      info({ type: "frontendOpenOrders", user, ...(dex ? { dex } : {}) }, openOrders),
    ]);
  }

  async function account(user: Address, names: readonly string[]): Promise<Account> {
    const dexes = [...new Set(names.filter((n) => n.includes(":")).map((n) => n.slice(0, n.indexOf(":"))))];
    const [{ pairOf, usdc }, spot, marks, ...states] = await Promise.all([
      catalog(),
      info({ type: "spotClearinghouseState", user }, spotState),
      info({ type: "allMids" }, mids),
      perpState(user, ""),
      ...dexes.map((dex) => perpState(user, dex)),
    ]);
    // Each perp dex holds its own USDC, apart from spot. Unverified: whether a unified account reports the same USDC in both.
    let value = 0n;
    const positions: Position[] = [];
    const orders: OpenOrder[] = [];
    for (const [state, open] of states) {
      value += fixed(state.marginSummary.accountValue);
      for (const { position: p } of state.assetPositions) {
        if (fixed(p.szi) === 0n) continue;
        positions.push({ market: p.coin, size: text(fixed(p.szi)), entry: p.entryPx ? text(fixed(p.entryPx)) : null, value: text(abs(fixed(p.positionValue))), unrealized: text(fixed(p.unrealizedPnl)) });
      }
      for (const o of open) orders.push({ market: o.coin, oid: o.oid, buy: o.side === "B", size: text(fixed(o.sz)), price: text(fixed(o.limitPx)), reduceOnly: o.reduceOnly, placedAt: o.timestamp });
    }
    for (const b of spot.balances) {
      const total = fixed(b.total);
      if (total === 0n) continue;
      if (b.token === usdc) {
        value += total;
        continue;
      }
      const market = b.coin.startsWith("+") ? `#${b.coin.slice(1)}` : b.token === undefined ? undefined : pairOf.get(b.token);
      // A token with no USDC pair has no USDC price here: it counts as nothing, so the account is undervalued, never over.
      if (!market) continue;
      const mid = marks[market];
      const worth = mid ? times(total, fixed(mid)) : 0n;
      const cost = b.entryNtl ? fixed(b.entryNtl) : null;
      value += worth;
      positions.push({ market, size: text(total), entry: cost ? text((cost * ONE) / total) : null, value: text(worth), unrealized: text(mid && cost !== null ? worth - cost : 0n) });
    }
    return { value: text(value), positions, orders };
  }

  async function fills(user: Address, fromMs: number): Promise<Fill[]> {
    const rows = await paged({ type: "userFillsByTime", user, startTime: fromMs }, fillsSchema, (f) => String(f.tid), (f) => f.time);
    return rows.map((f) => ({ market: f.coin, buy: f.side === "B", size: text(fixed(f.sz)), price: text(fixed(f.px)), fee: text(fixed(f.fee)), closedPnl: text(fixed(f.closedPnl)), time: f.time, oid: f.oid, hash: hashOf(f.hash), id: String(f.tid) }));
  }

  async function transfers(user: Address, fromMs: number): Promise<Transfer[]> {
    const rows = await paged({ type: "userNonFundingLedgerUpdates", user, startTime: fromMs }, ledgerSchema, (e) => JSON.stringify(e), (e) => e.time);
    return rows.map((e) => ({ time: e.time, amount: text(moved(e.delta, user.toLowerCase())), kind: e.delta.type, hash: hashOf(e.hash) }));
  }

  async function principal(agent: Address): Promise<Address | null> {
    const role = await info({ type: "userRole", user: agent }, roleSchema);
    if (role.role !== "agent") return null;
    if (!role.data) throw unreadable("Hyperliquid named the key an agent without naming its account.");
    return getAddress(role.data.user);
  }

  async function book(market: Market, depth = 5) {
    const { levels } = await info({ type: "l2Book", coin: market.name }, bookSchema);
    const side = (rows: z.infer<typeof level>[]) => rows.slice(0, depth).map((l) => ({ price: text(fixed(l.px)), size: text(fixed(l.sz)) }));
    return { bids: side(levels[0]), asks: side(levels[1]) };
  }

  async function sendAction(signer: Parameters<Venue["send"]>[0], action: Action, nonce: number): Promise<Sent> {
    const wired = wireAction(action);
    if (!Number.isSafeInteger(nonce) || nonce <= 0) throw new VenueError("bad_nonce", `${nonce} is not a nonce: Hyperliquid takes the time in milliseconds.`);
    const expiresAfter = nonce + EXPIRES_MS;
    const signature = await signL1(signer, wired, nonce, network, expiresAfter);
    return answer(action, await post("/exchange", { action: wired, nonce, signature, vaultAddress: null, expiresAfter }, action.kind));
  }

  return {
    name: "hyperliquid",
    network,
    links: { account: (a) => `${APPS[network]}/explorer/address/${a}`, tx: (h) => `${APPS[network]}/explorer/tx/${h}` },
    markets,
    book,
    account,
    principal,
    fills,
    transfers,
    price,
    size,
    slipped,
    send: sendAction,
  };
}

/** An outcome in plain words: "BTC above 46589 at 2026-12-12 06:00 UTC, Yes" for a recurring price binary. */
function question(name: string, description: string, fields: Map<string, string>, side: string): string {
  const at = /^(\d{4})(\d{2})(\d{2})-(\d{2})(\d{2})$/.exec(fields.get("expiry") ?? "");
  if (fields.get("class") === "priceBinary" && fields.get("underlying") && fields.get("targetPrice") && at) {
    return `${fields.get("underlying")} above ${fields.get("targetPrice")} at ${at[1]}-${at[2]}-${at[3]} ${at[4]}:${at[5]} UTC, ${side}`;
  }
  return `${name} ${description}`.trim() + `, ${side}`;
}

function orderStatus(s: unknown): Status {
  const parsed = z.union([
    z.object({ resting: z.object({ oid: z.number().int() }) }),
    z.object({ filled: z.object({ oid: z.number().int(), totalSz: dec, avgPx: dec }) }),
    z.object({ error: z.string() }),
  ]).safeParse(s);
  if (!parsed.success) throw unreadable(`Hyperliquid answered an order with ${JSON.stringify(s)?.slice(0, 120)}.`);
  const v = parsed.data;
  if ("resting" in v) return { state: "resting", oid: v.resting.oid };
  if ("filled" in v) return { state: "filled", oid: v.filled.oid, size: text(fixed(v.filled.totalSz)), price: text(fixed(v.filled.avgPx)) };
  return { state: "error", error: v.error };
}

function cancelStatus(s: unknown): Status {
  if (s === "success") return { state: "done" };
  const parsed = z.object({ error: z.string() }).safeParse(s);
  if (!parsed.success) throw unreadable(`Hyperliquid answered a cancel with ${JSON.stringify(s)?.slice(0, 120)}.`);
  return { state: "error", error: parsed.data.error };
}

/** The venue's answer to a sent action. Throws when it cannot be read, so the guard records the outcome as unknown. */
function answer(action: Action, body: unknown): Sent {
  const top = exchangeSchema.safeParse(body);
  if (!top.success) throw unreadable("Hyperliquid's answer to the action is not in the shape the desk reads.");
  // The refusal form ({"status":"err","response":"..."}) is not documented; any status but "ok" is a refusal of the whole action.
  if (top.data.status !== "ok") return { ok: false, error: typeof top.data.response === "string" ? top.data.response : (JSON.stringify(top.data.response) ?? top.data.status), statuses: [] };
  const kind = action.kind === "leverage" ? "default" : action.kind;
  const response = typed(kind).safeParse(top.data.response);
  if (!response.success) throw unreadable(`Hyperliquid answered the ${action.kind} with ${JSON.stringify(top.data.response)?.slice(0, 160)}.`);
  if (action.kind === "leverage") return { ok: true, error: null, statuses: [] };
  const count = action.kind === "order" ? action.orders.length : action.cancels.length;
  let statuses = (response.data.data?.statuses ?? []).map(action.kind === "order" ? orderStatus : cancelStatus);
  // A batch refused before matching gets one error for all of it (docs: error responses).
  if (count > 1 && statuses.length === 1 && statuses[0]!.state === "error") statuses = Array.from({ length: count }, () => statuses[0]!);
  if (statuses.length !== count) throw unreadable(`Hyperliquid answered ${statuses.length} statuses for ${count} ${action.kind === "order" ? "orders" : "cancels"}.`);
  return { ok: true, error: null, statuses };
}

function amount(delta: Delta, field: string): bigint {
  const parsed = dec.safeParse(delta[field]);
  if (!parsed.success) throw new VenueError("unreadable_transfer", `A ${delta.type} entry in the account's ledger has no readable ${field}.`);
  return abs(fixed(parsed.data));
}

/** In when the account is the destination, out when it is the sender, nothing when it is both (its own balances). */
function direction(delta: Delta, user: string, value: bigint): bigint {
  const from = typeof delta.user === "string" ? delta.user.toLowerCase() : null;
  const to = typeof delta.destination === "string" ? delta.destination.toLowerCase() : null;
  if (from === user && to === user) return 0n;
  if (to === user) return value;
  if (from === user) return -value;
  throw new VenueError("unreadable_transfer", `A ${delta.type} entry in the account's ledger names neither side as the account.`);
}

// Entry types as the docs' websocket WsLedgerUpdate lists them; which way each moves money, its fee and "send" are not documented, and are checked on testnet.
const LEDGER: Record<string, (delta: Delta, user: string) => bigint> = {
  deposit: (d) => amount(d, "usdc"),
  withdraw: (d) => -(amount(d, "usdc") + (d.fee === undefined ? 0n : amount(d, "fee"))),
  accountClassTransfer: () => 0n,
  liquidation: () => 0n,
  vaultCreate: (d) => -amount(d, "usdc"),
  vaultDeposit: (d) => -amount(d, "usdc"),
  vaultWithdraw: (d) => amount(d, d.netWithdrawnUsd === undefined ? "usdc" : "netWithdrawnUsd"),
  internalTransfer: (d, user) => direction(d, user, amount(d, "usdc")),
  subAccountTransfer: (d, user) => direction(d, user, amount(d, "usdc")),
  send: (d, user) => direction(d, user, amount(d, d.usdc === undefined ? "usdcValue" : "usdc")),
  spotTransfer: (d, user) => direction(d, user, amount(d, "usdcValue")),
  rewardsClaim: (d) => amount(d, d.usdc === undefined ? "amount" : "usdc"),
};

/** What a ledger entry moved into the account (positive) or out of it, in USDC. Throws on any entry it cannot read. */
function moved(delta: Delta, user: string): bigint {
  const rule = Object.hasOwn(LEDGER, delta.type) ? LEDGER[delta.type] : undefined;
  if (!rule) throw new VenueError("unreadable_transfer", `The account's ledger has a ${JSON.stringify(delta.type)} entry the desk cannot read as money in or out, so nothing new is opened until it can.`);
  return rule(delta, user);
}

const POSITIVE = /^(\d+)(?:\.(\d+))?$/;

function digits(value: string, what: "price" | "size"): { whole: string; fraction: string } {
  const m = typeof value === "string" ? POSITIVE.exec(value.trim()) : null;
  if (!m) throw new VenueError("bad_order", `The ${what} ${JSON.stringify(value)} is not a decimal number such as 101.5.`);
  const whole = m[1]!.replace(/^0+(?=\d)/, "");
  const fraction = (m[2] ?? "").replace(/0+$/, "");
  if (whole === "0" && !fraction) throw new VenueError("bad_order", `The ${what} is more than 0.`);
  return { whole, fraction };
}

/** A price as Hyperliquid takes it: at most 5 significant figures unless whole, at most the market's decimals. */
function price(market: Market, value: string): string {
  const { whole, fraction } = digits(value, "price");
  if (market.kind === "outcome" && whole !== "0") throw new VenueError("bad_order", `An outcome's price is between 0 and 1, and ${value} is not.`);
  if (fraction.length > market.pxDecimals) throw new VenueError("bad_order", `${market.name} prices have at most ${market.pxDecimals} decimals, and ${value} has ${fraction.length}.`);
  const figures = whole === "0" ? fraction.replace(/^0+/, "").length : whole.length + fraction.length;
  if (fraction && figures > 5) throw new VenueError("bad_order", `${market.name} prices have at most 5 significant figures unless they are whole numbers, and ${value} has ${figures}.`);
  return fraction ? `${whole}.${fraction}` : whole;
}

function size(market: Market, value: string): string {
  const { whole, fraction } = digits(value, "size");
  if (fraction.length > market.szDecimals) {
    throw new VenueError("bad_order", market.szDecimals === 0 ? `${market.name} sizes are whole numbers, and ${value} is not.` : `${market.name} sizes have at most ${market.szDecimals} decimals, and ${value} has ${fraction.length}.`);
  }
  return fraction ? `${whole}.${fraction}` : whole;
}

/** Half to even, as Python rounds. */
function roundTo(v: bigint, unit: bigint): bigint {
  const q = v / unit;
  const twice = 2n * (v % unit);
  return (twice > unit || (twice === unit && q % 2n === 1n) ? q + 1n : q) * unit;
}

/**
 * The SDK's _slippage_price: the mark moved by `slippage`, to 5 significant figures, then to the market's decimals.
 * The mark is the venue's own reading, such as a mid of 97123.5, so it is read as any positive decimal: only the price
 * this returns has to meet the order rules.
 */
function slipped(market: Market, mark: string, buy: boolean, slippage: number): string {
  if (!(slippage >= 0 && slippage < 1)) throw new VenueError("bad_order", "Slippage is a fraction from 0 up to 1, such as 0.05.");
  const read = typeof mark === "string" ? POSITIVE.exec(mark.trim()) : null;
  if (!read || fixed(mark.trim()) === 0n) throw new VenueError("bad_order", `${market.name} has no price above 0 to move from: ${JSON.stringify(mark)}.`);
  const at = fixed(mark.trim());
  const s = BigInt(Math.round(slippage * 1e8)) * 10n ** 10n;
  let px = times(at, buy ? ONE + s : ONE - s);
  const drop = px.toString().length - 5;
  if (drop > 0) px = roundTo(px, 10n ** BigInt(drop));
  const tick = 10n ** BigInt(18 - market.pxDecimals);
  px = roundTo(px, tick);
  if (px < tick) px = tick;
  if (market.kind === "outcome") {
    const top = ONE - 10n ** BigInt(18 - Math.min(market.pxDecimals, 5));
    if (px > top) px = top;
  }
  return price(market, text(px));
}
