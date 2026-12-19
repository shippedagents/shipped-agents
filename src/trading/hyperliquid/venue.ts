import { getAddress, type Address, type Hex } from "viem";
import { z } from "zod";
import { OverBudget, requestBudget, retryAfterMs, type RequestBudget } from "../budget.ts";
import { abs, fixed, ONE, text } from "../decimal.ts";
import { allows, type Network } from "../mandate.ts";
import { VenueError, type Account, type Action, type Fill, type Market, type OpenOrder, type Position, type Sent, type Status, type Transfer, type Venue } from "../venue.ts";
import { signL1, wireAction } from "./signing.ts";

const URLS: Record<Network, string> = { testnet: "https://api.hyperliquid-testnet.xyz", mainnet: "https://api.hyperliquid.xyz" };
const APPS: Record<Network, string> = { testnet: "https://app.hyperliquid-testnet.xyz", mainnet: "https://app.hyperliquid.xyz" };
/** How long the list of markets is kept: it changes when a market is listed, and reading it costs 80 weight. */
const MARKETS_MS = 120_000;
/** How long prices are kept: an order is held to a price at most this old. */
/** Mids weigh 2 and are kept 5 seconds; each dex's mark prices weigh 20 and are kept 15, ample for a 10% band. */
const MIDS_MS = 5_000;
const MARKS_MS = 15_000;
/**
 * How long an account's mode is kept: the client changes it rarely, and in Hyperliquid's app. A value the limits are
 * checked against reads it fresh just before and again after.
 */
const MODE_MS = 60_000;
/**
 * How long the venue's clock reading is kept, by the desk's clock and by Hyperliquid's own as its answers carry it,
 * whichever runs out first: a desk clock that stalls or steps back does not keep a reading past its time. It weighs 2.
 */
const CLOCK_MS = 60_000;
/** Levels of a book a holding is valued against: what is held beyond them counts as nothing. */
const BOOK_DEPTH = 20;
/** How long one request may take: a hung request fails rather than holds a check or a Stop open. */
const TIMEOUT_MS = 10_000;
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
  // `venue` is present on outcomes a deployer lists, and absent on Hyperliquid's own recurring ones.
  outcomes: z.array(z.object({ outcome: z.number().int().min(0), name: z.string(), description: z.string(), sideSpecs: z.array(z.object({ name: z.string() })), quoteToken: z.string().optional(), venue: z.string().optional() })),
});
const assetCtxs = z.tuple([z.object({ universe: z.array(z.object({ name: z.string() })) }), z.array(z.object({ markPx: dec.nullish() }))]);
const mids = z.record(z.string(), dec);
const clearinghouse = z.object({
  assetPositions: z.array(z.object({ position: z.object({ coin: z.string(), szi: dec, entryPx: dec.nullish(), positionValue: dec, unrealizedPnl: dec }) })),
  marginSummary: z.object({ accountValue: dec }),
});
const spotState = z.object({ balances: z.array(z.object({ coin: z.string(), token: z.number().int().optional(), total: dec, entryNtl: dec.optional() })) });
const cloid = z.string().nullish().transform((v) => v?.toLowerCase() ?? null);
const openOrders = z.array(z.object({ coin: z.string(), oid: z.number().int(), cloid, side: z.enum(["A", "B"]), sz: dec, limitPx: dec, reduceOnly: z.boolean(), timestamp: z.number().int() }));
const fillsSchema = z.array(z.object({ coin: z.string(), side: z.enum(["A", "B"]), sz: dec, px: dec, fee: dec, closedPnl: dec, time: z.number().int(), oid: z.number().int(), cloid, hash: z.string().optional(), tid: z.number().int() }));
const extraAgentsSchema = z.array(z.object({ address, validUntil: z.number().int() }));
const ledgerSchema = z.array(z.object({ time: z.number().int(), hash: z.string().optional(), delta: z.looseObject({ type: z.string() }) }));
const roleSchema = z.object({ role: z.string(), data: z.object({ user: address }).optional() });
const level = z.object({ px: dec, sz: dec });
const bookSchema = z.object({ time: z.number().int().optional(), levels: z.tuple([z.array(level), z.array(level)]) });
const exchangeSchema = z.object({ status: z.string(), response: z.unknown() });
const statusSchema = z.object({ time: z.number().int() });
const typed = (type: string) => z.object({ type: z.literal(type), data: z.object({ statuses: z.array(z.unknown()) }).optional() });

type Meta = z.infer<typeof perpMeta>;
type Delta = { type: string } & Record<string, unknown>;

interface Catalog {
  /** Every market without its price, which is read fresh on each call. */
  markets: Market[];
  byName: Map<string, Market>;
  /** The builder dexes margined in USDC, whose prices and balances are read on their own. */
  dexes: string[];
  /** The USDC pair each spot token trades in, by token index: where a spot balance is valued and named. */
  pairOf: Map<number, string>;
  /** Each spot token's name, by index: how the ledger names it. */
  tokenNames: Map<number, string>;
  usdc: number;
}

/** What the account reader counts for a mandate: these balances, and these tokens in them. */
interface Counted {
  /** Whether money on a side counts: "" is the main perp market, "spot" the spot balance, any other a builder dex. */
  side: (name: string) => boolean;
  tokens: Set<string>;
}

/**
 * Each request's weight against Hyperliquid's 1,200 a minute for an IP address, as its docs list it: info reads cost
 * 20, these few cost 2 and userRole 60; an exchange action costs 1 for up to 40 orders or cancels. userFillsByTime adds
 * 1 for each 20 entries it returns.
 */
const LIGHT = new Set(["l2Book", "allMids", "clearinghouseState", "orderStatus", "spotClearinghouseState", "exchangeStatus"]);
export const weightOf = (path: "/info" | "/exchange", body: { type?: unknown; action?: { orders?: unknown[]; cancels?: unknown[] } }): number => {
  if (path === "/exchange") return 1 + Math.floor((body.action?.orders?.length ?? body.action?.cancels?.length ?? 1) / 40);
  if (body.type === "userRole") return 60;
  return LIGHT.has(String(body.type)) ? 2 : 20;
};

/** Account modes whose perp and spot balances are apart, so the perps' equity and the spot USDC add up. */
const APART = new Set(["default", "disabled"]);
const MODE_WORDS: Record<string, string> = { portfolioMargin: "portfolio margin", dexAbstraction: "DEX abstraction" };

const unreadable = (message: string) => new VenueError("venue_unreadable", message);
const hashOf = (h: string | undefined): Hex | null => (h && /^0x[0-9a-fA-F]{64}$/.test(h) ? (h as Hex) : null);
const times = (a: bigint, b: bigint) => (a * b) / ONE;

/**
 * Hyperliquid as a venue: its perps, builder-deployed (HIP-3) perps, spot pairs quoted in USDC and outcomes (HIP-4),
 * read from the info endpoint and traded through an API wallet the client approved. No request is made until a method
 * is called.
 */
/**
 * How the desk reads whether an account approved the seat's key. `userRole` on the key (weight 60) is the default.
 * `extraAgents` on the account (weight 20) is cheaper, and stays off until its answer is confirmed on a live account
 * that has approved API wallets: an answer that does not parse is unreadable, so it can only refuse, never approve.
 */
export type ApprovalRead = "userRole" | "extraAgents";

export function createHyperliquid({ network, fetch: send = (url, init) => fetch(url, init), url = URLS[network], now = () => Date.now(), timeoutMs = TIMEOUT_MS, budget = requestBudget({ now }), approvals = "userRole" }: { network: Network; fetch?: Fetch; url?: string; now?: () => number; timeoutMs?: number; budget?: RequestBudget; approvals?: ApprovalRead }): Venue {
  const base = url.replace(/\/+$/, "");

  async function post(path: "/info" | "/exchange", body: Record<string, unknown>, what: string): Promise<unknown> {
    try {
      budget.take(weightOf(path, body));
    } catch (error) {
      if (error instanceof OverBudget) throw new VenueError("venue_busy", `${error.message} Nothing was sent; try again in a minute.`);
      throw error;
    }
    const res = await send(`${base}${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body), redirect: "error", signal: AbortSignal.timeout(timeoutMs) }).catch((error: Error) => {
      throw unreadable(`Hyperliquid could not be reached for ${what} (${error.message}).`);
    });
    // A 429 is refused before Hyperliquid does anything with the request, an action included.
    if (res.status === 429) {
      budget.limited(retryAfterMs(res.headers.get("retry-after"), now()));
      throw new VenueError("venue_busy", `Hyperliquid answered 429 to ${what}: it limits this desk's address, so the desk waits before it sends again. Nothing was done.`);
    }
    budget.answered();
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
      if (body.type === "userFillsByTime") budget.add(Math.floor(got.length / 20));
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
    const tokenNames = new Map(spot.tokens.map((t) => [t.index, t.name]));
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
          ...(o.venue === undefined && fields.get("underlying") ? { underlying: fields.get("underlying") } : {}),
        });
      }
    }
    const usdcDexes = [...new Set(markets.filter((m) => m.name.includes(":")).map((m) => m.name.slice(0, m.name.indexOf(":"))))];
    return { markets, byName: new Map(markets.map((m) => [m.name, m])), dexes: usdcDexes, pairOf, tokenNames, usdc };
  }

  /** The builder dexes margined in USDC that `scope`'s names fall in, such as xyz for xyz:TSLA. */
  const dexesOf = (cat: Catalog, scope: readonly string[]) => cat.dexes.filter((dex) => scope.some((m) => m.startsWith(`${dex}:`)));

  /**
   * The markets with their prices read now: the list is kept for MARKETS_MS, a price never. A perp's price is
   * Hyperliquid's mark price, which a thin book moves less than its mid; spot and outcomes have their mid. Perps get a
   * price on the main dex and on the builder dexes `scope` names; other dexes' perps are listed without one.
   */
  async function markets(scope: readonly string[] = []): Promise<Market[]> {
    const cat = await catalog();
    const marks = await prices(dexesOf(cat, scope));
    return cat.markets.map((m) => ({ ...m, mark: (m.kind === "perp" ? marks.perps.get(m.name) : marks.mids[m.name]) ?? null }));
  }

  /** Reads shared by every seat, each kept for its time as the desk's own. */
  const shared = new Map<string, { at: number; load: Promise<unknown> }>();
  function keptFor<T>(key: string, ms: number, read: () => Promise<T>): Promise<T> {
    const kept = shared.get(key);
    if (kept && now() - kept.at < ms) return kept.load as Promise<T>;
    const load = budget.apart(read);
    shared.set(key, { at: now(), load });
    load.catch(() => {
      if (shared.get(key)?.load === load) shared.delete(key);
    });
    return load;
  }

  /** Mids, and perps' mark prices on the main dex and `dexes`. */
  async function prices(dexes: string[]) {
    const [middles, ...perpCtxs] = await Promise.all([
      keptFor("mids", MIDS_MS, () => info({ type: "allMids" }, mids)),
      ...["", ...dexes].map((dex) => keptFor(`marks:${dex}`, MARKS_MS, () => info({ type: "metaAndAssetCtxs", ...(dex ? { dex } : {}) }, assetCtxs))),
    ]);
    const perps = new Map<string, string>();
    for (const [meta, ctxs] of perpCtxs) {
      if (meta.universe.length !== ctxs.length) throw unreadable("Hyperliquid's perp markets and their prices do not line up.");
      for (const [i, u] of meta.universe.entries()) if (ctxs[i]!.markPx) perps.set(u.name, ctxs[i]!.markPx!);
    }
    return { mids: middles, perps };
  }

  const modes = new Map<string, { at: number; mode: string }>();
  async function modeOf(user: Address, fresh = false): Promise<string> {
    const kept = modes.get(user.toLowerCase());
    if (!fresh && kept && now() - kept.at < MODE_MS) return kept.mode;
    const mode = await info({ type: "userAbstraction", user }, z.string());
    modes.set(user.toLowerCase(), { at: now(), mode });
    return mode;
  }

  /** The latest time Hyperliquid's answers have carried: the book's and exchangeStatus's. */
  let venueSeen = 0;
  const heard = (time: number | undefined) => {
    if (time !== undefined && time > venueSeen) venueSeen = time;
  };
  let clocked: { deskAt: number; venueAt: number; load: Promise<number> } | null = null;

  /** The venue's clock less the desk's, from exchangeStatus, taken at the middle of the request. */
  function clock(): Promise<number> {
    const age = clocked ? now() - clocked.deskAt : -1;
    if (clocked && age >= 0 && age < CLOCK_MS && venueSeen - clocked.venueAt < CLOCK_MS) return clocked.load;
    const deskAt = now();
    const entry = { deskAt, venueAt: Infinity, load: Promise.resolve(0) };
    entry.load = budget.apart(async () => {
      const { time } = await info({ type: "exchangeStatus" }, statusSchema);
      heard(time);
      entry.venueAt = time;
      return time - Math.round((deskAt + now()) / 2);
    });
    entry.load.catch(() => {
      if (clocked === entry) clocked = null;
    });
    clocked = entry;
    return entry.load;
  }

  /** What the reader counts for a mandate's markets. A unified account holds every dex's USDC in its spot balance, so every side counts. */
  function countedOf(cat: Catalog, scope: readonly string[], mode: string): Counted {
    const tokens = new Set(["USDC"]);
    for (const [index, pair] of cat.pairOf) {
      const market = cat.byName.get(pair);
      if (market && allows(scope, market)) tokens.add(cat.tokenNames.get(index)!);
    }
    for (const m of cat.markets) if (m.kind === "outcome" && allows(scope, m)) tokens.add(`+${m.name.slice(1)}`);
    const sides = new Set(["", "spot", ...dexesOf(cat, scope)]);
    return { side: mode === "unifiedAccount" ? () => true : (name) => sides.has(name), tokens };
  }

  let cache: { at: number; load: Promise<Catalog> } | null = null;
  function catalog(): Promise<Catalog> {
    if (cache && now() - cache.at < MARKETS_MS) return cache.load;
    const load = budget.apart(readCatalog);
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

  /**
   * The account read for a mandate's markets. Apart (standard) accounts hold each perp dex's USDC apart from spot, so
   * the value is the perps' equity plus spot USDC. A unified account holds every dex's USDC in its spot balance, open
   * positions' profit and loss included, isolated and builder-dex positions as well: its spot USDC total is the value
   * Hyperliquid itself shows for the account, so nothing is added to it. Recorded on testnet with isolated and cross
   * positions on the main exchange and on xyz: test/fixtures/hyperliquid-unified-testnet.json.
   * Other modes are not valued. A holding counts only in a market the mandate allows, at what selling it into the
   * book's best 20 bids would fetch, the account's own left out and what they cannot take counted as nothing, so
   * neither a token sent in nor the client's own bid can cover a loss.
   */
  async function account(user: Address, names: readonly string[]): Promise<Account> {
    const cat = await catalog();
    const [mode, spot, ...states] = await Promise.all([
      modeOf(user),
      info({ type: "spotClearinghouseState", user }, spotState),
      perpState(user, ""),
      ...dexesOf(cat, names).map((dex) => perpState(user, dex)),
    ]);
    let equity = 0n;
    const positions: Position[] = [];
    const orders: OpenOrder[] = [];
    for (const [state, open] of states) {
      equity += fixed(state.marginSummary.accountValue);
      for (const { position: p } of state.assetPositions) {
        if (fixed(p.szi) === 0n) continue;
        positions.push({ market: p.coin, size: text(fixed(p.szi)), entry: p.entryPx ? text(fixed(p.entryPx)) : null, value: text(abs(fixed(p.positionValue))), unrealized: text(fixed(p.unrealizedPnl)) });
      }
      for (const o of open) orders.push({ market: o.coin, oid: o.oid, cloid: o.cloid, buy: o.side === "B", size: text(fixed(o.sz)), price: text(fixed(o.limitPx)), reduceOnly: o.reduceOnly, placedAt: o.timestamp });
    }
    let usdc = 0n;
    const held: { market: Market; total: bigint; cost: bigint | null }[] = [];
    for (const b of spot.balances) {
      const total = fixed(b.total);
      if (b.token === cat.usdc) {
        usdc += total;
        continue;
      }
      const name = b.coin.startsWith("+") ? `#${b.coin.slice(1)}` : b.token === undefined ? undefined : cat.pairOf.get(b.token);
      const market = name ? cat.byName.get(name) : undefined;
      if (total <= 0n || !market || !allows(names, market)) continue;
      held.push({ market, total, cost: b.entryNtl ? fixed(b.entryNtl) : null });
    }
    let holdings = 0n;
    for (const h of held) {
      const { bids } = await book(h.market, BOOK_DEPTH);
      const worth = saleValue(bids, orders.filter((o) => o.market === h.market.name && o.buy), h.total);
      holdings += worth;
      positions.push({ market: h.market.name, size: text(h.total), entry: h.cost ? text((h.cost * ONE) / h.total) : null, value: text(worth), unrealized: text(h.cost !== null ? worth - h.cost : 0n) });
    }
    if (APART.has(mode)) return { value: text(equity + usdc + holdings), unvalued: null, mode, positions, orders };
    if (mode === "unifiedAccount") return { value: text(usdc + holdings), unvalued: null, mode, positions, orders };
    return { value: null, unvalued: `The account uses ${MODE_WORDS[mode] ?? mode} on Hyperliquid, which the desk cannot value, so nothing new opens. Standard and unified accounts can trade.`, mode, positions, orders };
  }

  async function fills(user: Address, fromMs: number): Promise<Fill[]> {
    const rows = await paged({ type: "userFillsByTime", user, startTime: fromMs }, fillsSchema, (f) => String(f.tid), (f) => f.time);
    return rows.map((f) => ({ market: f.coin, buy: f.side === "B", size: text(fixed(f.sz)), price: text(fixed(f.px)), fee: text(fixed(f.fee)), closedPnl: text(fixed(f.closedPnl)), time: f.time, oid: f.oid, cloid: f.cloid, hash: hashOf(f.hash), id: String(f.tid) }));
  }

  async function transfers(user: Address, fromMs: number, names: readonly string[]): Promise<Transfer[]> {
    const [cat, mode] = await Promise.all([catalog(), modeOf(user)]);
    const counted = countedOf(cat, names, mode);
    const rows = await paged({ type: "userNonFundingLedgerUpdates", user, startTime: fromMs }, ledgerSchema, (e) => JSON.stringify(e), (e) => e.time);
    return rows.map((e) => ({ time: e.time, amount: text(moved(e.delta, user.toLowerCase(), counted)), kind: e.delta.type, hash: hashOf(e.hash) }));
  }

  async function principal(agent: Address): Promise<Address | null> {
    const role = await info({ type: "userRole", user: agent }, roleSchema);
    if (role.role !== "agent") return null;
    if (!role.data) throw unreadable("Hyperliquid named the key an agent without naming its account.");
    return getAddress(role.data.user);
  }

  async function approved(agent: Address, account: Address): Promise<boolean> {
    if (approvals === "userRole") return (await principal(agent))?.toLowerCase() === account.toLowerCase();
    const agents = await info({ type: "extraAgents", user: account }, extraAgentsSchema);
    return agents.some((a) => a.address.toLowerCase() === agent.toLowerCase() && a.validUntil > now());
  }

  async function book(market: Market, depth = 5) {
    const { levels, time } = await info({ type: "l2Book", coin: market.name }, bookSchema);
    heard(time);
    const side = (rows: z.infer<typeof level>[]) => rows.slice(0, depth).map((l) => ({ price: text(fixed(l.px)), size: text(fixed(l.sz)) }));
    return { bids: side(levels[0]), asks: side(levels[1]) };
  }

  async function sendAction(signer: Parameters<Venue["send"]>[0], action: Action, nonce: number): Promise<Sent> {
    if (action?.kind === "order" && Array.isArray(action.orders) && action.orders.some((o) => !o?.cloid)) throw new VenueError("bad_order", "Every order is sent with a client order id, so it can be found on the account if its answer is lost.");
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
    catalog: async () => (await catalog()).markets,
    book,
    account,
    mode: (user) => modeOf(user, true),
    clock,
    principal,
    approved,
    fills,
    transfers,
    price,
    size,
    slipped,
    send: sendAction,
    run: (lane, seat, work) => budget.run(lane, seat, work),
  };
}

/**
 * What selling `size` into the book would bring now, level by level, with the account's own buy orders taken out of
 * it: what someone else would pay. What the levels read cannot take counts as nothing.
 */
export function saleValue(bids: { price: string; size: string }[], own: { price: string; size: string }[], size: bigint): bigint {
  const mine = new Map<bigint, bigint>();
  for (const o of own) mine.set(fixed(o.price), (mine.get(fixed(o.price)) ?? 0n) + fixed(o.size));
  let left = size;
  let worth = 0n;
  for (const level of bids) {
    if (left <= 0n) break;
    const theirs = fixed(level.size) - (mine.get(fixed(level.price)) ?? 0n);
    if (theirs <= 0n) continue;
    const take = theirs < left ? theirs : left;
    worth += times(take, fixed(level.price));
    left -= take;
  }
  return worth;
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
  // Hyperliquid answers a cancel by client order id as a cancel.
  const response = (action.kind === "cancel" ? typed("cancel").or(typed("cancelByCloid")) : typed(kind)).safeParse(top.data.response);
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

const unreadableEntry = (delta: Delta, why: string) => new VenueError("unreadable_transfer", `The account's ledger has a ${delta.type} entry ${why}, so nothing new is opened until it can be read.`);
const side = (delta: Delta, field: string): string => {
  if (typeof delta[field] !== "string") throw unreadableEntry(delta, `without a ${field}`);
  return delta[field] as string;
};

/** What a token amount is worth in USDC: USDC itself, or the entry's own USDC value; nothing for a token not counted. */
function worth(delta: Delta, counted: Counted, token: string, field = "amount"): bigint {
  if (!counted.tokens.has(token)) return 0n;
  if (token === "USDC") return amount(delta, field);
  if (delta.usdcValue === undefined) throw unreadableEntry(delta, `of ${token} without a USDC value`);
  return amount(delta, "usdcValue");
}

/**
 * Money between two balances, either of them maybe the account's own: in when the account receives it on a counted
 * side, out when it sends it from one, so a move between two counted balances, or two uncounted ones, is nothing. The
 * sender pays the fee from where the money left.
 */
function between(delta: Delta, user: string, counted: Counted, value: bigint, from: { who: unknown; side: string }, to: { who: unknown; side: string }): bigint {
  const sender = typeof from.who === "string" ? from.who.toLowerCase() : null;
  const receiver = typeof to.who === "string" ? to.who.toLowerCase() : null;
  if (sender !== user && receiver !== user) throw unreadableEntry(delta, "that names neither side as the account");
  const feeToken = typeof delta.feeToken === "string" && delta.feeToken !== "" ? delta.feeToken : "USDC";
  const fee = sender === user && counted.side(from.side) && delta.fee !== undefined && counted.tokens.has(feeToken) ? (feeToken === "USDC" ? amount(delta, "fee") : null) : 0n;
  if (fee === null) throw unreadableEntry(delta, `with a fee in ${feeToken}`);
  return (receiver === user && counted.side(to.side) ? value : 0n) - (sender === user && counted.side(from.side) ? value : 0n) - fee;
}

// Entry types as Hyperliquid's ledger names them, read from testnet accounts; any other type is refused.
const LEDGER: Record<string, (delta: Delta, user: string, counted: Counted) => bigint> = {
  deposit: (d) => amount(d, "usdc"),
  withdraw: (d) => -(amount(d, "usdc") + (d.fee === undefined ? 0n : amount(d, "fee"))),
  // Between spot and the main perp market, both counted.
  accountClassTransfer: () => 0n,
  liquidation: () => 0n,
  vaultCreate: (d) => -amount(d, "usdc"),
  vaultDeposit: (d) => -amount(d, "usdc"),
  vaultWithdraw: (d) => amount(d, d.netWithdrawnUsd === undefined ? "usdc" : "netWithdrawnUsd"),
  // The main perp market to another account's.
  internalTransfer: (d, user, c) => between(d, user, c, amount(d, "usdc"), { who: d.user, side: "" }, { who: d.destination, side: "" }),
  // A sub-account is another account, whose balances are not read.
  subAccountTransfer: (d, user, c) => between({ ...d, fee: undefined }, user, c, amount(d, "usdc"), { who: d.user, side: "" }, { who: d.destination, side: "" }),
  send: (d, user, c) => between(d, user, c, worth(d, c, side(d, "token")), { who: d.user, side: side(d, "sourceDex") }, { who: d.destination, side: side(d, "destinationDex") }),
  spotTransfer: (d, user, c) => between(d, user, c, worth(d, c, side(d, "token")), { who: d.user, side: "spot" }, { who: d.destination, side: "spot" }),
  rewardsClaim: (d) => amount(d, d.usdc === undefined ? "amount" : "usdc"),
  accountActivationGas: (d, _user, c) => -worth(d, c, side(d, "token")),
  gossipPriorityGasAuction: (d, _user, c) => -worth(d, c, side(d, "token")),
  spotGenesis: (d, _user, c) => worth(d, c, side(d, "token")),
};

/** What a ledger entry moved into what the account counts (positive) or out of it, in USDC. Throws on any entry it cannot read. */
function moved(delta: Delta, user: string, counted: Counted): bigint {
  const rule = Object.hasOwn(LEDGER, delta.type) ? LEDGER[delta.type] : undefined;
  if (!rule) throw new VenueError("unreadable_transfer", `The account's ledger has a ${JSON.stringify(delta.type)} entry the desk cannot read as money in or out, so nothing new is opened until it can.`);
  return rule(delta, user, counted);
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
