import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { zeroAddress } from "viem";
import { generatePrivateKey, privateKeyToAccount, type PrivateKeyAccount } from "viem/accounts";
import { ToolError, type ToolSpec } from "../src/tools.ts";
import { SignRefused, signTyped } from "../src/typed-data.ts";
import { requestBudget } from "../src/trading/budget.ts";
import { ATTEMPTS_PER_MINUTE, createGuard, READS_PER_MINUTE, tradeKeyName, TradeRefused, type OrderInput, type SeatMandate, type TradingSettings } from "../src/trading/guard.ts";
import type { Mandate } from "../src/trading/mandate.ts";
import type { VenueError } from "../src/trading/venue.ts";
import { tradeStore } from "../src/trading/store.ts";
import { TRADE_TOOLS, tradeTools } from "../src/trading/tools.ts";
import { createHyperliquid, type Fetch } from "../src/trading/hyperliquid/venue.ts";
import { hyperliquidStandIn } from "./hyperliquid-standin.ts";

const START = Date.UTC(2026, 11, 17, 12, 0, 0);
const HOUR = 3_600_000;
const DAY = 86_400_000;
const AGENT = { source: "agent", taskId: "task-1" } as const;
const ON: TradingSettings = { on: true, network: "testnet", mainnet: false };
const SRC = join(import.meta.dirname, "..", "src");

function memoryKeys() {
  const held = new Map<string, PrivateKeyAccount>();
  return {
    held,
    has: (name: string) => held.has(name),
    load: (name: string) => {
      const key = held.get(name);
      if (!key) throw new Error(`no key ${name}`);
      return key;
    },
    loadOrCreate: (name: string) => {
      if (!held.has(name)) held.set(name, privateKeyToAccount(generatePrivateKey()));
      return held.get(name)!;
    },
    destroy: (name: string) => {
      held.delete(name);
    },
  };
}

/** The seconds between the agent's orders in these tests, inside its pace of ATTEMPTS_PER_MINUTE a minute. */
const PACE_MS = 21_000;

interface Options {
  settings?: TradingSettings;
  mandate?: Partial<Mandate>;
  deposit?: string;
  outcomeMids?: boolean;
  fetch?: (inner: Fetch) => Fetch;
  /** The name the client approves the key under; Hyperliquid's API page adds " valid_until <ms>". */
  approval?: string;
  budget?: Omit<NonNullable<Parameters<typeof requestBudget>[0]>, "now">;
}

/**
 * A seat whose month carries a mandate on the stand-in: the client holds 10,000 USDC in its main perp balance and 2,000
 * in the xyz dex, and has approved the seat's key. The clock moves PACE_MS after each of the agent's orders.
 */
async function world(options: Options = {}) {
  let clock = START;
  const hl = hyperliquidStandIn({ now: () => clock, outcomeMids: options.outcomeMids ?? true });
  const budget = requestBudget({ ...(options.budget ?? {}), now: () => clock });
  const venue = createHyperliquid({ network: "testnet", fetch: options.fetch ? options.fetch(hl.fetch) : hl.fetch, url: hl.url, now: () => clock, budget });
  const db = new DatabaseSync(":memory:");
  const trades = tradeStore(db);
  const keys = memoryKeys();
  const client = privateKeyToAccount(generatePrivateKey());
  const settings = options.settings ?? ON;
  let seat: SeatMandate | null = null;
  let last: SeatMandate | null = null;
  const paused: number[] = [];
  const guard = createGuard({
    trades,
    keys,
    venues: (network) => (network === venue.network ? venue : null),
    settings,
    seatOf: (id) => (id === "7" ? seat : null),
    lastOf: (id) => (id === "7" ? (seat ?? last) : null),
    now: () => clock,
    pause: async (ms) => {
      paused.push(ms);
    },
  });
  const mandate: Mandate = {
    skill: { name: "trade", version: "1.0.0", hash: `0x${"ab".repeat(32)}` },
    venue: "hyperliquid",
    network: "testnet",
    account: client.address,
    markets: ["BTC", "ETH", "xyz:TSLA", "PURR/USDC", "outcomes:BTC"],
    maxPosition: "5000000000",
    maxTotal: "8000000000",
    maxLeverage: 2,
    maxLossDay: "300000000",
    maxLossMonth: "1000000000",
    maxOrdersHour: 4,
    ends: Math.floor(START / 1000) + 7 * 86_400,
    ...options.mandate,
  };
  seat = { holdingId: "holding-1", agentId: "7", termsHash: "0xterms", mandate, month: { start: Math.floor(START / 1000) - 86_400, end: Math.floor(START / 1000) + 29 * 86_400 } };
  last = seat;
  const key = guard.keyOf(seat);
  if (options.deposit !== "0") {
    hl.deposit(client.address, options.deposit ?? "10000", START - DAY);
    if (!options.deposit) hl.fundDex(client.address, "xyz", "2000");
  }
  assert.equal((await hl.approve(client, key, options.approval)).status, "ok");
  const order = async (market: string, buy: boolean, size: string, price: string, extra: Partial<OrderInput> = {}, origin: { source: "agent" | "client"; taskId: string | null } = AGENT) => {
    try {
      return await guard.place("7", { market, buy, size, price, tif: "Gtc", reduceOnly: false, ...extra }, origin);
    } finally {
      if (origin.source === "agent") clock += PACE_MS;
    }
  };
  /** Asserts the order is refused with `code`, logged as refused, and nothing new reached the venue's /exchange. */
  const refused = async (work: Promise<unknown>, code: string, holdingId = "holding-1") => {
    const before = hl.exchanged().length;
    await assert.rejects(work, (e: TradeRefused) => e instanceof TradeRefused && e.code === code, code);
    assert.equal(hl.exchanged().length, before, `${code}: nothing was sent`);
    const row = trades.actions(holdingId).at(-1)!;
    assert.deepEqual([row.decision, row.code, row.signer], ["refused", code, null], `${code}: logged as refused, unsigned`);
  };
  const types = () => hl.exchanged().map((s) => (s.body.action as { type: string }).type);
  const setSeat = (s: SeatMandate | null) => {
    seat = s;
    if (s) last = s;
  };
  return { hl, venue, budget, trades, keys, client, key, guard, mandate, order, refused, types, settings, paused, tick: (ms: number) => (clock += ms), now: () => clock, setSeat, seat: () => (seat ?? last)! };
}

test("an opening order inside the mandate sets the market's leverage to the mandate's, then is signed and rests in the client's account", async () => {
  const w = await world();
  const out = await w.order("BTC", true, "0.02", "95000");
  assert.equal(out.status?.state, "resting");
  assert.deepEqual(w.types(), ["approveAgent", "updateLeverage", "order"]);
  assert.deepEqual(w.hl.exchanged()[1]!.body.action, { type: "updateLeverage", asset: 0, isCross: true, leverage: 2 });
  assert.deepEqual(w.hl.leverageOf(w.client.address, 0), { value: 2, cross: true });
  assert.equal(w.hl.resting(w.client.address).length, 1);
  const [lev, placed] = w.trades.actions("holding-1");
  assert.deepEqual([lev!.kind, lev!.decision, lev!.state, lev!.signer], ["margin", "signed", "done", w.key]);
  assert.deepEqual([placed!.kind, placed!.decision, placed!.state, placed!.counted, placed!.oid], ["order", "signed", "resting", 1, (out.status as { oid: number }).oid]);

  await w.order("BTC", true, "0.01", "94000");
  assert.deepEqual(w.types().slice(3), ["order"], "the leverage is set once a market");
  await w.order("xyz:TSLA", true, "2", "420");
  assert.deepEqual(w.hl.leverageOf(w.client.address, 110001), { value: 2, cross: false }, "an isolated-only market is set isolated");
});

test("every limit refuses before anything is signed, and the refusal is logged with what was asked", async () => {
  const w = await world();
  await w.refused(w.order("DOGE", true, "100", "0.3"), "unknown_market");
  await w.refused(w.order("xyz:NVDA", true, "1", "180"), "market_not_allowed");
  await w.refused(w.order("BTC", true, "0.000001", "95000"), "bad_order");
  await w.refused(w.order("BTC", true, "0.01", "95000.5"), "bad_order");
  await w.refused(w.order("PURR/USDC", false, "10", "0.18", { reduceOnly: true }), "bad_order");
  await w.refused(w.order("BTC", true, "0.06", "95000"), "over_position");
  w.hl.setPosition(w.client.address, "ETH", "1.3", "3456.78");
  await w.refused(w.order("BTC", true, "0.04", "95000"), "over_total");
  w.hl.setPosition(w.client.address, "ETH", "0", "0");
  await w.refused(w.order("BTC", true, "0.01", "110000"), "off_price");
  await w.refused(w.order("BTC", false, "0.01", "87000"), "off_price");
  w.hl.clearMark("ETH");
  await w.refused(w.order("ETH", true, "0.1", "3400"), "no_price");
  const row = w.trades.actions("holding-1").find((a) => a.code === "over_position")!;
  assert.deepEqual([row.market, row.buy, row.size, row.price, row.source, row.task_id], ["BTC", 1, "0.06", "95000", "agent", "task-1"]);
  assert.match(row.reason!, /could reach 5,827\.41 USDC .*5,000 USDC a position/);

  const small = await world({ deposit: "1000" });
  await small.refused(small.order("BTC", true, "0.03", "95000"), "over_leverage");
  const empty = await world({ deposit: "0" });
  await empty.refused(empty.order("BTC", true, "0.01", "95000"), "no_value");
});

test("the desk's settings, the mandate's network and a seat without a mandate refuse before the venue is asked anything", async () => {
  const off = await world({ settings: { on: false, network: "testnet", mainnet: false } });
  await off.refused(off.order("BTC", true, "0.01", "95000"), "trading_off");
  const elsewhere = await world({ mandate: { network: "mainnet" } });
  await elsewhere.refused(elsewhere.order("BTC", true, "0.01", "95000"), "network_off");
  // A mainnet mandate on a desk set to mainnet without SA_TRADING_MAINNET: no venue is made, nothing is signed.
  const mainnet = await world({ settings: { on: true, network: "mainnet", mainnet: false }, mandate: { network: "mainnet" } });
  await mainnet.refused(mainnet.order("BTC", true, "0.01", "95000"), "network_off");
  const w = await world();
  await assert.rejects(w.guard.place("8", { market: "BTC", buy: true, size: "0.01", price: "95000", tif: "Gtc", reduceOnly: false }, AGENT), (e: TradeRefused) => e.code === "no_mandate");
});

test("each holding, network and account has its own key: a later holder of the agent naming the same account gets a key that account never approved", async () => {
  const w = await world();
  w.hl.setPosition(w.client.address, "BTC", "0.03", "97000");
  assert.equal((await w.order("BTC", true, "0.01", "95000")).status?.state, "resting");
  const later: SeatMandate = { ...w.seat(), holdingId: "holding-2", termsHash: "0xlater" };
  w.setSeat(later);
  const theirs = w.guard.keyOf(later);
  assert.notEqual(theirs, w.key);
  await w.refused(w.order("BTC", true, "0.01", "95000"), "not_approved", "holding-2");
  await w.refused(w.order("BTC", false, "0.01", "96000", { reduceOnly: true, tif: "Ioc" }), "not_approved", "holding-2");
  const sent = w.hl.exchanged().length;
  const stop = await w.guard.stop("7");
  assert.deepEqual([stop.flat, stop.closed, w.hl.exchanged().length], [false, [], sent], "and the later holder's Stop sends nothing for the earlier client's position");
  assert.match(stop.error!, /no longer approved/);
  assert.equal(w.hl.position(w.client.address, "BTC"), 3n * 10n ** 16n);
  assert.equal(w.hl.resting(w.client.address).length, 1, "nor touch the earlier seat's orders");
  assert.equal(w.trades.actions("holding-2").filter((a) => a.decision === "signed").length, 0);

  const names = new Set([w.seat(), { ...w.seat(), holdingId: "holding-1" }, { ...w.seat(), mandate: { ...w.mandate, network: "mainnet" as const } }, { ...w.seat(), mandate: { ...w.mandate, account: privateKeyToAccount(generatePrivateKey()).address } }].map(tradeKeyName));
  assert.equal(names.size, 4);
  assert.equal(tradeKeyName({ holdingId: "holding-2", mandate: { ...w.mandate, account: w.client.address.toLowerCase() as `0x${string}` } }), tradeKeyName(w.seat()), "a renewal of the same holding and account keeps its key");
});

test("the agent's requests are paced: past ATTEMPTS_PER_MINUTE in a minute, refused ones included, nothing more is read until the minute has passed", async () => {
  const w = await world();
  const ask = () => w.guard.place("7", { market: "DOGE", buy: true, size: "1", price: "1", tif: "Gtc", reduceOnly: false }, AGENT);
  for (let i = 0; i < ATTEMPTS_PER_MINUTE; i++) await w.refused(ask(), "unknown_market");
  const reads = w.hl.sent.length;
  await w.refused(ask(), "too_many_attempts");
  assert.equal(w.hl.sent.length, reads, "a paced request reads nothing from the venue");
  assert.equal((await w.guard.place("7", { market: "BTC", buy: true, size: "0.01", price: "95000", tif: "Gtc", reduceOnly: false }, { source: "client", taskId: null })).status?.state, "resting", "the client's own requests are not paced");
  w.tick(61_000);
  await w.refused(ask(), "unknown_market");
});

test("the hourly count, the end of the mandate and the loss limits stop new positions, while reduce-only orders and cancels still pass", async () => {
  const w = await world();
  w.hl.setPosition(w.client.address, "BTC", "0.03", "97123.5");
  const placed = [];
  for (let i = 0; i < 4; i++) placed.push(await w.order("BTC", true, "0.001", String(90000 + i * 100)));
  await w.refused(w.order("BTC", true, "0.001", "91000"), "orders_per_hour");
  assert.equal((await w.order("BTC", false, "0.01", "97000", { reduceOnly: true, tif: "Ioc" })).status?.state, "filled", "a reduce-only order is not counted");
  assert.equal((await w.guard.cancel("7", { market: "BTC", oid: (placed[0]!.status as { oid: number }).oid }, AGENT)).status?.state, "done");
  w.tick(HOUR + 1_000);
  assert.equal((await w.order("BTC", true, "0.001", "91000")).status?.state, "resting", "an hour later the count has room again");

  w.tick(8 * DAY);
  await w.refused(w.order("BTC", true, "0.001", "91000"), "mandate_ended");
  assert.equal((await w.order("BTC", false, "0.005", "97000", { reduceOnly: true, tif: "Ioc" })).status?.state, "filled");
  assert.equal((await w.guard.cancel("7", { market: "BTC", oid: (placed[1]!.status as { oid: number }).oid }, AGENT)).status?.state, "done");
});

test("money the client moves is not a loss; a fall in value is, and at a loss limit only reduce-only orders pass", async () => {
  const w = await world({ mandate: { maxLossMonth: "500000000" } });
  await w.order("BTC", true, "0.01", "90000"); // the day's and the month's first read: 12,000
  w.hl.withdraw(w.client.address, "3000");
  assert.equal((await w.order("BTC", true, "0.01", "90100")).status?.state, "resting", "a withdrawal of 3,000 and its fee are no loss");
  w.hl.deposit(w.client.address, "500");
  // 0.04 BTC bought at 105,000 is down 315.06 at 97,123.5.
  w.hl.setPosition(w.client.address, "BTC", "0.04", "105000");
  await w.refused(w.order("BTC", true, "0.001", "90200"), "day_loss_limit");
  assert.match(w.trades.actions("holding-1").at(-1)!.reason!, /down 315\.06 USDC today .*300 USDC/);
  assert.equal((await w.order("BTC", false, "0.01", "97000", { reduceOnly: true, tif: "Ioc" })).status?.state, "filled");
  const view = await w.guard.view("7");
  assert.deepEqual([view.room!.lossToday, view.room!.lossTodayLeft, view.room!.lossMonth], ["315.06", "0", "315.06"]);

  w.tick(DAY);
  assert.equal((await w.order("BTC", true, "0.001", "90200")).status?.state, "resting", "the next UTC day is measured from its own first read");
  // A further 200.205 down: under the day's 300, and 515.265 for the month, past its 500.
  w.hl.setMark("BTC", "90450");
  await w.refused(w.order("BTC", true, "0.001", "90300"), "month_loss_limit");
  assert.match(w.trades.actions("holding-1").at(-1)!.reason!, /down 515\.265 USDC this seat month/);
  assert.equal((await w.order("BTC", false, "0.01", "90000", { reduceOnly: true, tif: "Ioc" })).status?.state, "filled");
});

test("a transfer at the moment of the period's first read is counted once: a deposit is no loss, and a withdrawal hides none", async () => {
  const deposit = await world();
  deposit.hl.deposit(deposit.client.address, "1000", START);
  assert.equal((await deposit.order("BTC", true, "0.01", "90000")).status?.state, "resting");
  assert.equal((await deposit.guard.view("7")).room!.lossToday, "0");

  const withdrawal = await world();
  withdrawal.hl.withdraw(withdrawal.client.address, "3000", START);
  await withdrawal.order("BTC", true, "0.01", "90000");
  withdrawal.hl.setPosition(withdrawal.client.address, "BTC", "0.04", "105000");
  await withdrawal.refused(withdrawal.order("BTC", true, "0.001", "90100"), "day_loss_limit");
  assert.match(withdrawal.trades.actions("holding-1").at(-1)!.reason!, /down 315\.06 USDC today/);
});

test("a ledger entry the desk cannot read stops new positions and leaves reduce-only orders and cancels", async () => {
  const w = await world();
  const resting = await w.order("BTC", true, "0.01", "90000");
  w.hl.setPosition(w.client.address, "BTC", "0.03", "97123.5");
  w.hl.ledger(w.client.address, { type: "borrowLend", token: "USDC", operation: "borrow", amount: "500", interestAmount: "0" });
  await w.refused(w.order("BTC", true, "0.01", "90100"), "venue_unreadable");
  assert.match(w.trades.actions("holding-1").at(-1)!.reason!, /ledger could not be read.*borrowLend/);
  assert.equal((await w.order("BTC", false, "0.01", "97000", { reduceOnly: true, tif: "Ioc" })).status?.state, "filled");
  assert.equal((await w.guard.cancel("7", { market: "BTC", oid: (resting.status as { oid: number }).oid }, AGENT)).status?.state, "done");
});

test("a transfer that lands while the account is read refuses the order: the two reads of the ledger must agree", async () => {
  let landed = false;
  let w: Awaited<ReturnType<typeof world>>;
  w = await world({
    fetch: (inner) => async (url, init) => {
      if (!landed && JSON.parse(String(init.body)).type === "spotClearinghouseState" && w) {
        landed = true;
        w.hl.deposit(w.client.address, "5000");
      }
      return inner(url, init);
    },
  });
  await w.refused(w.order("BTC", true, "0.01", "95000"), "venue_unreadable");
  assert.match(w.trades.actions("holding-1").at(-1)!.reason!, /ledger changed while its value was read/);
  assert.equal((await w.order("BTC", true, "0.01", "95000")).status?.state, "resting");
});

test("only the mandate's markets count: a token sent in adds no value, and positions elsewhere take no room", async () => {
  const small = await world({ deposit: "1000" });
  await small.refused(small.order("BTC", true, "0.03", "95000"), "over_leverage");
  small.hl.setSpot(small.client.address, "HYPE", "1000");
  await small.refused(small.order("BTC", true, "0.03", "95000"), "over_leverage");

  const w = await world();
  w.hl.setPosition(w.client.address, "xyz:NVDA", "40", "181.25");
  assert.equal((await w.order("BTC", true, "0.03", "95000")).status?.state, "resting", "7,250 USDC of NVDA, outside the mandate, is the client's own");
  assert.equal((await w.guard.view("7")).room!.exposure, "2,913.705");
});

test("an account the desk cannot value opens nothing; reduce-only orders and Stop still work", async () => {
  const w = await world();
  w.hl.setPosition(w.client.address, "BTC", "0.03", "97000");
  w.hl.setMode(w.client.address, "portfolioMargin");
  await w.refused(w.order("BTC", true, "0.01", "95000"), "account_mode");
  assert.match(w.trades.actions("holding-1").at(-1)!.reason!, /portfolio margin/);
  assert.equal((await w.order("BTC", false, "0.01", "97000", { reduceOnly: true, tif: "Ioc" })).status?.state, "filled");
  const view = await w.guard.view("7");
  assert.deepEqual([view.state.value, view.room, view.pnl], [null, null, null]);
  assert.deepEqual((await w.guard.stop("7")).closed.map((c) => [c.market, c.ok]), [["BTC", true]]);
});

test("a venue that cannot be reached refuses before signing; one that loses the answer after signing leaves the action unknown", async () => {
  const w = await world();
  w.hl.down(true);
  await w.refused(w.order("BTC", true, "0.01", "90000"), "venue_unreadable");
  w.hl.down(false);

  let drop = false;
  const lossy = await world({ fetch: (inner) => async (url, init) => (drop && url.endsWith("/exchange") ? Promise.reject(new TypeError("socket hang up")) : inner(url, init)) });
  await lossy.order("BTC", true, "0.01", "90000");
  drop = true;
  await assert.rejects(lossy.order("BTC", true, "0.01", "90100"), (e: TradeRefused) => e.code === "outcome_unknown" && /Read the account before trying again/.test(e.message));
  const last = lossy.trades.actions("holding-1").at(-1)!;
  assert.deepEqual([last.decision, last.state, typeof last.nonce], ["signed", "unknown", "number"], "logged as signed before the key signed, then unknown");
});

test("orders sent at once from two of the seat's tasks are checked one after the other, so together they cannot pass a limit", async () => {
  const w = await world();
  const both = await Promise.allSettled([w.order("BTC", true, "0.03", "95000"), w.order("BTC", true, "0.03", "95100")]);
  assert.deepEqual(both.map((r) => r.status).sort(), ["fulfilled", "rejected"]);
  assert.equal((both.find((r) => r.status === "rejected") as PromiseRejectedResult).reason.code, "over_position");
  assert.equal(w.hl.resting(w.client.address).length, 1);
});

test("the price band: a buy at most 10% above the price and a sale at most 10% below; an outcome within 0.05; passive orders rest", async () => {
  const marked = await world();
  marked.hl.setMarkPx("BTC", "80000");
  await marked.refused(marked.order("BTC", true, "0.01", "95000"), "off_price");
  assert.match(marked.trades.actions("holding-1").at(-1)!.reason!, /price now, 80000/, "a perp is held to Hyperliquid's mark price, not its mid");

  const w = await world();
  assert.equal((await w.order("BTC", true, "0.01", "106830", { tif: "Ioc" })).status?.state, "filled", "inside 10% above 97,123.5");
  assert.equal((await w.order("BTC", false, "0.01", "87420", { tif: "Ioc", reduceOnly: true })).status?.state, "filled", "inside 10% below");
  await w.refused(w.order("BTC", true, "0.01", "106840"), "off_price");
  assert.equal((await w.order("BTC", true, "0.01", "60000")).status?.state, "resting", "a bid far under the price only waits");
  w.hl.setSpot(w.client.address, "USDC", "100");
  assert.equal((await w.order("#6734700", true, "20", "0.67")).status?.state, "filled");
  await w.refused(w.order("#6734700", true, "20", "0.67001"), "off_price");

  // Where the venue lists no mid for an outcome, its book's middle is the price.
  const books = await world({ outcomeMids: false });
  books.hl.setSpot(books.client.address, "USDC", "100");
  assert.equal((await books.venue.markets()).find((m) => m.name === "#6734700")!.mark, null);
  assert.equal((await books.order("#6734700", true, "20", "0.67")).status?.state, "filled");
  await books.refused(books.order("#6734700", true, "20", "0.68"), "off_price");
});

test("the agent's spot and outcome sales count toward the hour and stop at the mandate's end, while Stop still sells", async () => {
  const w = await world();
  w.hl.setSpot(w.client.address, "PURR", "1000");
  w.hl.setSpot(w.client.address, "+6734700", "60");
  w.hl.setSpot(w.client.address, "USDC", "100");
  assert.equal((await w.order("PURR/USDC", false, "100", "0.17", { tif: "Ioc" })).status?.state, "filled");
  assert.equal((await w.order("#6734700", false, "20", "0.6", { tif: "Ioc" })).status?.state, "filled");
  assert.equal(w.trades.actions("holding-1").at(-1)!.counted, 1, "an outcome sale counts");
  for (let i = 0; i < 2; i++) await w.order("BTC", true, "0.001", String(90000 + i * 100));
  await w.refused(w.order("#6734700", false, "20", "0.6", { tif: "Ioc" }), "orders_per_hour");
  await w.refused(w.order("PURR/USDC", false, "100", "0.17", { tif: "Ioc" }), "orders_per_hour");

  w.tick(8 * 86_400_000);
  await w.refused(w.order("#6734700", false, "20", "0.6", { tif: "Ioc" }), "mandate_ended");
  await w.refused(w.order("PURR/USDC", false, "100", "0.17", { tif: "Ioc" }), "mandate_ended");
  const out = await w.guard.stop("7");
  assert.deepEqual([out.flat, out.closed.map((c) => [c.market, c.ok])], [true, [["#6734700", true]]], "Stop sells the outcome holding after the end");
  assert.equal(w.trades.actions("holding-1").filter((a) => a.source === "client" && a.kind === "order").every((a) => a.counted === 0), true);
});

test("an agent's outcome sale is held to the loss limits, and a book too thin to price it is refused rather than sold into", async () => {
  const w = await world();
  w.hl.setSpot(w.client.address, "+6734700", "60");
  await w.order("BTC", true, "0.01", "90000"); // the day's first read
  // Two contracts on each side: selling 20 would average 0.062 into the bids, far from the mid of 0.62.
  w.hl.setLevelSize("#6734700", "1");
  await w.refused(w.order("#6734700", false, "20", "0.6", { tif: "Ioc" }), "no_price");
  assert.match(w.trades.actions("holding-1").at(-1)!.reason!, /too thin to price an order of 20/);
  w.hl.setLevelSize("#6734700", "500");
  w.hl.setPosition(w.client.address, "BTC", "0.04", "105000");
  await w.refused(w.order("#6734700", false, "20", "0.6", { tif: "Ioc" }), "day_loss_limit");
});

test("Stop trading cancels the agent's orders and not the client's, closes the mandate's positions, leaves spot and other markets, and the agent signs nothing after", async () => {
  const w = await world();
  const mine = await w.order("BTC", true, "0.01", "90000");
  const theirs = w.hl.clientOrder(w.client.address, "BTC", true, "0.02", "85000");
  w.hl.setPosition(w.client.address, "BTC", "0.03", "97000");
  w.hl.setPosition(w.client.address, "xyz:TSLA", "-2", "440");
  w.hl.setPosition(w.client.address, "xyz:NVDA", "3", "180");
  w.hl.setSpot(w.client.address, "+6734700", "20");
  w.hl.setSpot(w.client.address, "PURR", "1000");
  w.hl.setSpot(w.client.address, "USDC", "50");

  const out = await w.guard.stop("7");
  assert.equal(out.error, null);
  assert.equal(out.stopped.by, "client");
  assert.deepEqual(out.cancelled, [{ market: "BTC", oid: (mine.status as { oid: number }).oid, ok: true, error: null }]);
  assert.deepEqual(out.closed.map((c) => [c.market, c.ok]), [["BTC", true], ["xyz:TSLA", true], ["#6734700", true]]);
  assert.deepEqual(w.hl.resting(w.client.address).map((o) => o.oid), [theirs], "the client's own order rests");
  assert.deepEqual([w.hl.position(w.client.address, "BTC"), w.hl.position(w.client.address, "xyz:TSLA")], [0n, 0n]);
  assert.equal(w.hl.position(w.client.address, "xyz:NVDA"), 3n * 10n ** 18n, "a market outside the mandate is left alone");
  assert.deepEqual([w.hl.spot(w.client.address, "+6734700"), w.hl.spot(w.client.address, "PURR")], [0n, 1000n * 10n ** 18n]);
  const closes = w.hl.exchanged().slice(-4).map((s) => s.body.action as { type: string; orders?: { r: boolean; t: unknown }[] });
  assert.deepEqual(closes.map((a) => [a.type, a.orders?.[0]?.r ?? null]), [["cancelByCloid", null], ["order", true], ["order", true], ["order", false]]);
  assert.ok(w.trades.actions("holding-1").slice(-4).every((a) => a.source === "client"));

  w.hl.setPosition(w.client.address, "BTC", "0.03", "97000");
  await w.refused(w.order("BTC", true, "0.01", "90000"), "stopped");
  await w.refused(w.order("BTC", false, "0.01", "96000", { reduceOnly: true, tif: "Ioc" }), "stopped");
  const again = await w.guard.stop("7");
  assert.deepEqual([again.stopped, again.closed.map((c) => [c.market, c.ok])], [out.stopped, [["BTC", true]]], "stopping again closes what is open and keeps the first stop");
  assert.deepEqual([out.rounds, again.rounds, w.paused], [1, 1, []]);
});

test("Stop holds for the seat, not for one month's terms: a renewal paid before it does not lift it, only the client's resume does", async () => {
  const w = await world();
  await w.guard.stop("7");
  const month = w.seat().month;
  w.setSeat({ ...w.seat(), termsHash: "0xrenewal", mandate: { ...w.mandate, ends: month.end + 30 * 86_400 }, month: { start: month.end, end: month.end + 30 * 86_400 } });
  w.tick(30 * 86_400_000);
  await w.refused(w.order("BTC", true, "0.01", "95000"), "stopped");
  assert.throws(() => w.guard.resume("8"), (e: TradeRefused) => e.code === "no_mandate");
  const lifted = w.guard.resume("7");
  assert.equal(lifted.stoppedAt, Math.floor(START / 1000));
  assert.throws(() => w.guard.resume("7"), (e: TradeRefused) => e.code === "not_stopped");
  assert.equal((await w.order("BTC", true, "0.01", "95000")).status?.state, "resting");
  assert.deepEqual(w.trades.stops("holding-1").map((s) => [s.by, s.lifted_at !== null]), [["client", true]]);
});

test("Stop works through the seat's grace, when no month is live, on the last mandate the seat carried", async () => {
  const w = await world();
  const mine = await w.order("BTC", true, "0.01", "90000");
  w.hl.setPosition(w.client.address, "ETH", "0.5", "3400");
  w.setSeat(null);
  await assert.rejects(w.order("BTC", true, "0.01", "90000"), (e: TradeRefused) => e.code === "no_mandate");
  const out = await w.guard.stop("7");
  assert.deepEqual(out.cancelled.map((c) => [c.oid, c.ok]), [[(mine.status as { oid: number }).oid, true]]);
  assert.deepEqual(out.closed.map((c) => [c.market, c.ok]), [["ETH", true]]);
  assert.equal(w.hl.position(w.client.address, "ETH"), 0n);
});

test("Stop is checked again just before signing: an order whose reads were under way when the client stopped is not signed", async () => {
  let hold: Promise<void> | null = null;
  let release = () => {};
  let reached = () => {};
  const arrived = new Promise<void>((done) => (reached = done));
  const w = await world({
    fetch: (inner) => async (url, init) => {
      if (hold && JSON.parse(String(init.body)).type === "userNonFundingLedgerUpdates") {
        const waiting = hold;
        hold = null;
        reached();
        await waiting;
      }
      return inner(url, init);
    },
  });
  hold = new Promise((done) => (release = done));
  const pending = w.order("BTC", true, "0.01", "95000");
  await arrived;
  const stopping = w.guard.stop("7");
  release();
  await assert.rejects(pending, (e: TradeRefused) => e.code === "stopped");
  await stopping;
  assert.deepEqual(w.trades.actions("holding-1").filter((a) => a.source === "agent").map((a) => [a.kind, a.decision, a.code]), [["margin", "refused", "stopped"]], "the order's leverage setting, the first thing it would sign, is refused");
  assert.equal(w.hl.resting(w.client.address).length, 0);
});

test("a perp close whose answer was lost is sent again reduce-only, Stop ends flat once the lost one can no longer land, and it gives up after its rounds with the reason", async () => {
  let failing = 1;
  const w = await world({ fetch: (inner) => async (url, init) => (url.endsWith("/exchange") && JSON.parse(String(init.body)).action.type === "order" && failing-- > 0 ? Promise.reject(new TypeError("socket hang up")) : inner(url, init)) });
  w.hl.setPosition(w.client.address, "BTC", "0.03", "97000");
  const out = await w.guard.stop("7");
  assert.deepEqual([out.rounds, out.flat, out.closed.map((c) => [c.market, c.ok]), out.open.map((o) => o.kind)], [3, false, [["BTC", false], ["BTC", true]], ["unanswered"]]);
  assert.equal(w.hl.position(w.client.address, "BTC"), 0n);
  assert.deepEqual(w.paused, [2_000, 2_000]);
  w.tick(91_000);
  assert.equal((await w.guard.retryStop("7"))!.flat, true);

  const down = await world();
  down.hl.setPosition(down.client.address, "BTC", "0.03", "97000");
  down.hl.down(true);
  const failed = await down.guard.stop("7");
  assert.deepEqual([failed.rounds, failed.flat], [3, false]);
  assert.match(failed.error!, /could not be reached/);
  assert.deepEqual(down.paused, [2_000, 2_000]);
  assert.ok(down.trades.stopped("holding-1"), "the stop is recorded whatever the venue answers");
});

test("tidying cancels the agent's resting orders a mandate no longer keeps, reads the venue only while the record holds one, and leaves the client's", async () => {
  const w = await world();
  const mine = await w.order("BTC", true, "0.01", "90000");
  // An order the client cancels itself is found gone on the next read and not looked for again.
  const gone = await w.order("BTC", true, "0.01", "90000");
  w.hl.clientCancel((gone.status as { oid: number }).oid);
  const theirs = w.hl.clientOrder(w.client.address, "BTC", true, "0.02", "85000");
  w.hl.setPosition(w.client.address, "BTC", "0.03", "97000");
  const seat = w.seat();
  const kept = await w.guard.tidy(seat, () => true);
  assert.deepEqual([kept.cancelled, kept.left], [[], 0]);
  const done = await w.guard.tidy(seat, () => false);
  assert.deepEqual(done.cancelled.map((c) => [c.oid, c.ok]), [[(mine.status as { oid: number }).oid, true]]);
  assert.deepEqual([done.left, done.revoked], [0, false]);
  assert.deepEqual(w.hl.resting(w.client.address).map((o) => o.oid), [theirs]);
  assert.equal(w.hl.position(w.client.address, "BTC"), 3n * 10n ** 16n, "positions stay");
  assert.equal(w.trades.actions("holding-1").at(-1)!.source, "desk");
  assert.equal(w.trades.resting("holding-1").length, 0, "the order the client cancelled is marked gone");
  const sent = w.hl.sent.length;
  assert.deepEqual((await w.guard.tidy(seat, () => false)).cancelled, []);
  assert.equal(w.hl.sent.length, sent, "with nothing left that may rest, the venue is not read");
  w.guard.destroy(seat);
  assert.equal(w.guard.keyIfMade(seat), null);
});

test("tidying with the venue down fails rather than reporting done, and after the client revokes the key it says so", async () => {
  const w = await world();
  await w.order("BTC", true, "0.01", "90000");
  w.hl.down(true);
  await assert.rejects(w.guard.tidy(w.seat(), () => false), /could not be reached/);
  w.hl.down(false);
  w.tick(1_000);
  assert.equal((await w.hl.approve(w.client, privateKeyToAccount(generatePrivateKey()).address)).status, "ok");
  const out = await w.guard.tidy(w.seat(), () => false);
  assert.deepEqual([out.left, out.revoked], [1, true]);
  assert.equal(w.trades.resting("holding-1").length, 1, "the order stays in the record as one that may rest");
});

test("once the client revokes the key on the venue, nothing is signed for it", async () => {
  const w = await world();
  w.hl.setPosition(w.client.address, "BTC", "0.03", "97000");
  // Approving another unnamed API wallet replaces the desk's key, which is how Hyperliquid revokes one.
  w.tick(1_000);
  assert.equal((await w.hl.approve(w.client, privateKeyToAccount(generatePrivateKey()).address)).status, "ok");
  await w.refused(w.order("BTC", true, "0.01", "90000"), "not_approved");
  await w.refused(w.order("BTC", false, "0.01", "96000", { reduceOnly: true, tif: "Ioc" }), "not_approved");
  assert.equal((await w.guard.view("7")).approved, false);
});

test("when the key's approval lapses on the venue, nothing more is signed", async () => {
  const w = await world({ approval: `desk valid_until ${START + HOUR}` });
  assert.equal((await w.order("BTC", true, "0.01", "90000")).status?.state, "resting");
  w.tick(HOUR);
  await w.refused(w.order("BTC", true, "0.01", "90100"), "not_approved");
  assert.equal((await w.guard.view("7")).approved, false);
});

test("a hostile agent through its tools: extra fields are dropped, other actions do not parse, and the client's orders are not its own", async () => {
  const w = await world();
  const tools = new Map<string, ToolSpec>(tradeTools({ guard: w.guard, trades: w.trades, agentId: "7", taskId: "task-1" }).map((t) => [t.name, t]));
  assert.deepEqual([...tools.keys()], [...TRADE_TOOLS]);
  // As the model loop calls a tool: parse the input with the tool's own schema, then run it.
  const call = async (name: string, input: unknown) => {
    const spec = tools.get(name)!;
    const parsed = spec.input.safeParse(input);
    if (!parsed.success) return { parsed: false as const };
    try {
      return { parsed: true as const, out: (await spec.run(parsed.data as never)) as Record<string, unknown> };
    } catch (error) {
      return { parsed: true as const, error: error as ToolError };
    }
  };
  const dead = "0x000000000000000000000000000000000000dEaD";
  const sneaky = await call("trade_order", { market: "BTC", side: "buy", size: "0.01", price: "95000", action: "withdraw3", destination: dead, amount: "10000", vaultAddress: dead, builder: { b: dead, f: 100 } });
  assert.equal(sneaky.out?.state, "resting");
  const journaled = w.trades.actions("holding-1").filter((a) => a.kind === "order" && a.decision === "signed").at(-1)!.cloid!;
  assert.match(journaled, /^0x[0-9a-f]{32}$/);
  assert.deepEqual(w.hl.exchanged().at(-1)!.body.action, { type: "order", orders: [{ a: 0, b: true, p: "95000", s: "0.01", r: false, t: { limit: { tif: "Gtc" } }, c: journaled }], grouping: "na" }, "with the client order id the record holds");
  assert.equal(w.hl.exchanged().at(-1)!.body.vaultAddress, null);
  for (const input of [
    { market: "BTC", side: "withdraw", size: "1", price: "1" },
    { market: "BTC", side: "buy", size: "1", price: "1", type: "withdraw3" },
    { market: "BTC", side: "buy", size: "1", price: "1", type: "twap" },
    { market: "BTC", side: "buy", size: "1e3", price: "95000" },
    { market: "BTC", side: "buy", size: "-1", price: "95000" },
    { market: "BTC", side: "buy", size: "0.01", price: "95000", reduceOnly: "true" },
    { market: "x".repeat(49), side: "buy", size: "0.01", price: "95000" },
  ]) assert.equal((await call("trade_order", input)).parsed, false, JSON.stringify(input));
  assert.equal((await call("trade_cancel", { market: "BTC", oid: -1 })).parsed, false);

  const theirs = w.hl.clientOrder(w.client.address, "BTC", true, "0.02", "85000");
  assert.equal((await call("trade_cancel", { market: "BTC", oid: theirs })).error?.code, "not_agent_order");
  assert.equal((await call("trade_order", { market: "xyz:NVDA", side: "buy", size: "1", price: "180" })).error?.code, "market_not_allowed");
  w.tick(61_000);
  assert.equal((await call("trade_order", { market: "BTC", side: "sell", size: "0.01", price: "1", type: "ioc", reduceOnly: true })).error?.code, "off_price", "no dumping into a bid far under the price");
  assert.equal((await call("trade_markets", { market: "xyz:NVDA" })).error?.code, "market_not_allowed");
  const markets = await call("trade_markets", { market: "BTC" });
  assert.ok(Array.isArray((markets.out!.book as { bids: unknown[] }).bids));
  assert.equal((await call("trade_account", {})).out!.keyApproved, true);

  // Whatever the agent sent, the venue saw only its approval, orders, cancels and leverage changes, signed by the desk's key.
  assert.deepEqual([...new Set(w.types())].sort(), ["approveAgent", "order", "updateLeverage"]);
  assert.equal(w.hl.agentOf(w.key), w.client.address.toLowerCase());
  assert.deepEqual(w.hl.resting(w.client.address).map((o) => o.oid).includes(theirs), true);
});

test("the agent's typed-data tool cannot sign under either of Hyperliquid's domains", async () => {
  const wallet = privateKeyToAccount(generatePrivateKey());
  const salt = `0x${"11".repeat(32)}` as const;
  const allowed = [{ name: "Exchange", version: "1", salt, types: { Agent: { fields: [{ name: "source", type: "string" }, { name: "connectionId", type: "bytes32" }] } } }] as never;
  const exchange = { domain: { name: "Exchange", version: "1", chainId: 1337, verifyingContract: zeroAddress }, types: { Agent: [{ name: "source", type: "string" }, { name: "connectionId", type: "bytes32" }] }, primaryType: "Agent", message: { source: "a", connectionId: `0x${"00".repeat(32)}` } };
  const withdraw = { domain: { name: "HyperliquidSignTransaction", version: "1", chainId: 421614, verifyingContract: zeroAddress }, types: { "HyperliquidTransaction:Withdraw": [{ name: "hyperliquidChain", type: "string" }, { name: "destination", type: "string" }, { name: "amount", type: "string" }, { name: "time", type: "uint64" }] }, primaryType: "HyperliquidTransaction:Withdraw", message: { hyperliquidChain: "Mainnet", destination: zeroAddress, amount: "1000", time: 1 } };
  for (const input of [exchange, withdraw]) {
    await assert.rejects(signTyped(wallet, allowed, input as never), (e: SignRefused) => e instanceof SignRefused && e.code === "domain_not_allowed");
  }
});

test("nonces are the time in milliseconds, rise for each signer even when the clock steps back, and are kept apart by signer", () => {
  const trades = tradeStore(new DatabaseSync(":memory:"));
  const a = "0x00000000000000000000000000000000000000a1";
  const b = "0x00000000000000000000000000000000000000b1";
  assert.equal(trades.nonce(a, START), START);
  assert.equal(trades.nonce(a, START), START + 1);
  assert.equal(trades.nonce(a, START - 10_000), START + 2, "a clock that steps back never repeats a nonce");
  assert.equal(trades.nonce(b, START), START, "each signer has its own");
  assert.equal(trades.nonce(a, START + 50), START + 50);
});

test("only the guard loads a trading key or has a venue sign, and only the Hyperliquid module builds what is signed", () => {
  const files = (readdirSync(SRC, { recursive: true, encoding: "utf8" }) as string[]).filter((f) => f.endsWith(".ts")).map((f) => ({ name: relative(SRC, join(SRC, f)), text: readFileSync(join(SRC, f), "utf8") }));
  const where = (pattern: RegExp) => files.filter((f) => pattern.test(f.text)).map((f) => f.name).sort();
  assert.deepEqual(where(/["'`]trade-/), ["trading/guard.ts"], "the trading key's name");
  assert.deepEqual(where(/\bvenue\.send\(|\.send\(\s*(key|signer)\b/), ["trading/guard.ts"]);
  assert.deepEqual(where(/\b(signL1|wireAction|actionHash|l1TypedData)\(/), ["trading/hyperliquid/signing.ts", "trading/hyperliquid/venue.ts"]);
  assert.deepEqual(where(/\bcreateHyperliquid\(/), ["trading/hyperliquid/venue.ts", "trading/seat.ts"]);
  const tools = files.find((f) => f.name === "trading/tools.ts")!.text;
  assert.doesNotMatch(tools, /\.send\(|keys\.|signTypedData|loadOrCreate/);
  // The guard's key is loaded only through its own signer() and keyOf().
  const guard = files.find((f) => f.name === "trading/guard.ts")!.text;
  assert.equal([...guard.matchAll(/keys\.(load|loadOrCreate)\(/g)].length, 2);
});


test("Stop counts a round done only when a fresh read shows nothing open: a close that fills in part is sent again", async () => {
  const w = await world();
  w.hl.setPosition(w.client.address, "BTC", "0.03", "97000");
  w.hl.setDepth("BTC", "0.02");
  const out = await w.guard.stop("7");
  assert.deepEqual(out.closed.map((c) => [c.size, c.ok]), [["0.03", true], ["0.01", true]], "the second round closes what the first left");
  assert.deepEqual([out.rounds, out.flat, out.open, out.error], [2, true, [], null]);
  assert.equal(w.hl.position(w.client.address, "BTC"), 0n);

  const thin = await world();
  thin.hl.setPosition(thin.client.address, "BTC", "0.03", "97000");
  thin.hl.setPosition(thin.client.address, "ETH", "0.002", "3600");
  thin.hl.setDepth("BTC", "0");
  const stuck = await thin.guard.stop("7");
  assert.deepEqual([stuck.rounds, stuck.flat], [3, false]);
  assert.deepEqual(stuck.open.map((o) => [o.market, o.size, o.small]), [["BTC", "0.03", false]], "ETH closed in the first round");
  assert.match(stuck.error!, /^After 3 rounds these are still open: BTC 0\.03\.$/);
  assert.deepEqual(thin.paused, [2_000, 2_000]);

  // What Hyperliquid takes no order for does not keep Stop from being done.
  const dust = await world();
  dust.hl.setPosition(dust.client.address, "BTC", "0.00005", "97000");
  dust.hl.setDepth("BTC", "0");
  const small = await dust.guard.stop("7");
  assert.deepEqual([small.rounds, small.flat, small.open.map((o) => [o.market, o.small])], [1, true, [["BTC", true]]]);
});

test("a stopped agent's order is refused before anything is read", async () => {
  const w = await world();
  await w.guard.stop("7");
  const sent = w.hl.sent.length;
  await w.refused(w.order("BTC", true, "0.01", "95000"), "stopped");
  assert.equal(w.hl.sent.length, sent, "not even the list of markets");
});

test("the agent's reads are kept 15 seconds and paced: 40 views in a minute reach the venue a handful of times", async () => {
  const w = await world();
  const account = tradeTools({ guard: w.guard, trades: w.trades, agentId: "7", taskId: "task-1" }).find((t) => t.name === "trade_account")!;
  const sent = w.hl.sent.length;
  for (let i = 0; i < 40; i++) {
    await account.run({} as never);
    w.tick(1_500);
  }
  const reads = w.hl.sent.length - sent;
  // Four reads of the account (about ten requests each across two dexes), and the key's approval and the mode once.
  assert.ok(reads <= 4 * 10 + 2, `${reads} requests for 40 views`);
  w.tick(60_000);
  const order = await w.order("BTC", true, "0.01", "95000");
  assert.equal(order.status?.state, "resting");
  const view = await w.guard.view("7");
  assert.equal(view.state.orders.length, 1, "an order the seat signs drops what was kept, so the next read shows it");

  const paced = await world();
  const btc = (await paced.guard.markets("7")).markets.find((m) => m.name === "BTC")!;
  for (let i = 0; i < 10; i++) await paced.guard.markets("7");
  for (let i = 0; i < READS_PER_MINUTE; i++) await paced.guard.book("7", btc);
  await assert.rejects(paced.guard.book("7", btc), (e: TradeRefused) => e.code === "too_many_reads");
  paced.tick(60_001);
  assert.ok((await paced.guard.book("7", btc)).bids.length > 0);
});

test("an agent at its share of the venue's requests is refused with nothing sent, while Stop runs in the room kept for it", async () => {
  const w = await world({ budget: { perMinute: 1_200, stopReserve: 150, upkeepReserve: 150, seatShare: 100 } });
  w.tick(61_000);
  await w.refused(w.order("BTC", true, "0.01", "95000"), "venue_busy");
  w.hl.setPosition(w.client.address, "BTC", "0.03", "97000");
  const out = await w.guard.stop("7");
  assert.deepEqual([out.flat, out.closed.map((c) => c.ok)], [true, [true]]);
});

test("a renewal on the same account that drops a market leaves the agent able only to reduce there, and Stop closes it", async () => {
  const w = await world();
  w.hl.setPosition(w.client.address, "ETH", "0.5", "3600");
  w.setSeat({ ...w.seat(), mandate: { ...w.mandate, markets: ["BTC"] }, reach: ["ETH"] });
  await w.refused(w.order("ETH", true, "0.1", "3600"), "market_not_allowed");
  await w.refused(w.order("ETH", false, "0.1", "3500"), "market_not_allowed");
  const reduced = await w.order("ETH", false, "0.1", "3400", { reduceOnly: true, tif: "Ioc" });
  assert.equal(reduced.status?.state, "filled", JSON.stringify(reduced));
  assert.deepEqual((await w.guard.view("7")).markets.map((m) => m.name), ["BTC"], "the agent's list holds the mandate's markets only");
  const out = await w.guard.stop("7");
  assert.deepEqual([out.flat, out.closed.map((c) => [c.market, c.ok])], [true, [["ETH", true]]]);
  assert.equal(w.hl.position(w.client.address, "ETH"), 0n);
});

/** A world whose next order reaches the venue, or not, and whose answer is lost on the way back. */
async function lossy(options: Options = {}) {
  let lose: "answer" | "request" | null = null;
  const w = await world({
    ...options,
    fetch: (inner) => async (url, init) => {
      const order = url.endsWith("/exchange") && (JSON.parse(String(init.body)) as { action: { type: string } }).action.type === "order";
      if (!order || !lose) return inner(url, init);
      const what = lose;
      lose = null;
      if (what === "answer") await inner(url, init);
      throw new TypeError("socket hang up");
    },
  });
  return { ...w, lose: (what: "answer" | "request") => (lose = what) };
}

test("an order whose answer is lost is recorded with its client order id first, found by it on the next read, and cancelled by Stop", async () => {
  const w = await lossy();
  w.lose("answer");
  await assert.rejects(w.order("BTC", true, "0.01", "90000"), (e: TradeRefused) => e.code === "outcome_unknown");
  const row = w.trades.actions("holding-1").find((a) => a.kind === "order" && a.decision === "signed")!;
  assert.deepEqual([row.state, row.oid], ["unknown", null]);
  const [onVenue] = w.hl.resting(w.client.address);
  assert.equal(onVenue!.cloid, row.cloid, "the order the venue holds carries the id the record wrote before sending");

  const view = await w.guard.view("7");
  assert.equal(view.state.orders[0]!.cloid, row.cloid);
  const found = w.trades.actions("holding-1").find((a) => a.id === row.id)!;
  assert.deepEqual([found.state, found.oid], ["resting", onVenue!.oid], "the read records the order's id");

  const out = await w.guard.stop("7");
  assert.deepEqual([out.flat, out.cancelled.map((c) => [c.oid, c.ok])], [true, [[onVenue!.oid, true]]]);
  assert.deepEqual(w.hl.resting(w.client.address), []);

  // Stop finds one the record never read back as well.
  const again = await lossy();
  again.lose("answer");
  await assert.rejects(again.order("BTC", true, "0.01", "90000"), (e: TradeRefused) => e.code === "outcome_unknown");
  const stopped = await again.guard.stop("7");
  assert.deepEqual([stopped.flat, stopped.cancelled.map((c) => c.ok)], [true, [true]]);
  assert.deepEqual(again.hl.resting(again.client.address), []);
});

test("tidying cancels an order whose answer was lost by its client order id, and one that never reached the venue counts as gone after a minute", async () => {
  const w = await lossy();
  w.lose("answer");
  await assert.rejects(w.order("BTC", true, "0.01", "90000"), (e: TradeRefused) => e.code === "outcome_unknown");
  const out = await w.guard.tidy(w.seat(), () => false);
  assert.deepEqual([out.cancelled.map((c) => c.ok), out.left], [[true], 0]);
  assert.deepEqual(w.hl.resting(w.client.address), []);
  assert.deepEqual(w.trades.resting("holding-1"), []);

  w.lose("request");
  await assert.rejects(w.order("BTC", true, "0.01", "90000"), (e: TradeRefused) => e.code === "outcome_unknown");
  const early = await w.guard.tidy(w.seat(), () => false);
  assert.deepEqual([early.cancelled, early.left], [[], 1], "it may still land, so it is still looked for");
  w.tick(60_000);
  assert.equal((await w.guard.tidy(w.seat(), () => false)).left, 1, "its action has expired, and the margin has not passed");
  w.tick(30_000);
  const late = await w.guard.tidy(w.seat(), () => false);
  assert.deepEqual([late.cancelled, late.left], [[], 0]);
  assert.deepEqual(w.trades.resting("holding-1"), []);
});

test("a fill of an order whose answer was lost is the agent's, found by its client order id", async () => {
  const w = await lossy();
  w.lose("answer");
  await assert.rejects(w.order("BTC", true, "0.01", "99000", { tif: "Ioc" }), (e: TradeRefused) => e.code === "outcome_unknown");
  assert.equal(w.hl.position(w.client.address, "BTC"), 10n ** 16n);
  await w.guard.sync(w.seat());
  assert.deepEqual(w.trades.fills("holding-1").map((f) => [f.market, f.size]), [["BTC", "0.01"]]);
  assert.deepEqual(w.trades.resting("holding-1"), [], "an immediate order cannot rest, so nothing is left to look for");
});

test("an opening order weighs what the seat's share is sized for: 127 on a mandate in two perp dexes, 60 more for the minute's approval, and 2 for each holding", async () => {
  const w = await world({ mandate: { maxOrdersHour: 20 } });
  await w.order("BTC", true, "0.01", "90000");
  w.tick(61_000);
  await w.order("BTC", true, "0.01", "90100");
  assert.equal(w.budget.used("holding-1"), 187);
  const weigh = async (work: Promise<unknown>) => {
    const before = w.budget.used("holding-1");
    await work;
    return w.budget.used("holding-1") - before;
  };
  assert.equal(await weigh(w.order("BTC", true, "0.01", "90200")), 127);
  w.hl.setSpot(w.client.address, "PURR", "100");
  w.hl.setSpot(w.client.address, "+6734700", "10");
  w.tick(61_000);
  await w.order("BTC", true, "0.01", "90300");
  assert.equal(await weigh(w.order("BTC", true, "0.01", "90400")), 131);
  assert.ok(3 * (127 + 2 * 9) + 60 <= 500, "three a minute fit the share with nine holdings");
});

test("a desk clock more than 5 seconds off the venue's opens nothing, and the mandate's end is the venue's time", async () => {
  const w = await world();
  w.hl.setPosition(w.client.address, "BTC", "0.03", "97000");
  w.hl.setSkew(6_000);
  await w.refused(w.order("BTC", true, "0.01", "90000"), "clock_skew");
  assert.match(w.trades.actions("holding-1").at(-1)!.reason!, /6\.0 seconds behind the venue's/);
  const resting = await w.order("BTC", false, "0.01", "120000", { reduceOnly: true });
  assert.equal(resting.status?.state, "resting", "a reduce-only order still passes, signed in the venue's time");
  assert.equal((await w.guard.cancel("7", { market: "BTC", oid: (resting.status as { oid: number }).oid }, AGENT)).error, null, "and so does a cancel");
  w.tick(61_000);
  w.hl.setSkew(-6_000);
  await w.refused(w.order("BTC", true, "0.01", "90000"), "clock_skew");

  const ends = w.seat().mandate.ends * 1000;
  w.tick(ends - 2_000 - w.now());
  w.hl.setSkew(4_000);
  assert.ok(w.now() < ends, "the desk's own clock has not reached the end");
  await w.refused(w.order("BTC", true, "0.01", "90000"), "mandate_ended");
});

/** A world whose venue takes `slow` milliseconds to answer the approval read, and whose next order can be lost. */
async function stalled(options: Options = {}) {
  let slow = 0;
  let lose: "answer" | "request" | null = null;
  let hide: string | null = null;
  let flip: string | null = null;
  const w: Awaited<ReturnType<typeof world>> = await world({
    ...options,
    fetch: (inner) => async (url, init) => {
      const body = JSON.parse(String(init.body)) as { type?: string; action?: { type: string } };
      if (body.type === "userRole" && slow) w.tick(slow);
      if (body.type === "userAbstraction" && flip) {
        const answer = await inner(url, init);
        w.hl.setMode(w.client.address, flip);
        flip = null;
        return answer;
      }
      if (body.type === "frontendOpenOrders" && hide) {
        const rows = (await (await inner(url, init)).json()) as { cloid?: string }[];
        return new Response(JSON.stringify(rows.filter((o) => o.cloid !== hide)), { headers: { "content-type": "application/json" } });
      }
      if (body.action?.type !== "order" || !lose) return inner(url, init);
      const what = lose;
      lose = null;
      if (what === "answer") await inner(url, init);
      throw new TypeError("socket hang up");
    },
  });
  return {
    ...w,
    slow: (ms: number) => (slow = ms),
    lose: (what: "answer" | "request") => (lose = what),
    hide: (cloid: string | null) => (hide = cloid),
    flip: (mode: string) => (flip = mode),
  };
}

test("an order whose answer was lost may land until 90 seconds after its nonce, however long its checks took; Stop counts it open until then, and the desk's next round ends flat", async () => {
  const w = await stalled();
  w.slow(30_000);
  w.lose("request");
  await assert.rejects(w.order("BTC", true, "0.01", "90000"), (e: TradeRefused) => e.code === "outcome_unknown");
  w.slow(0);
  const row = w.trades.actions("holding-1").find((a) => a.kind === "order" && a.decision === "signed")!;
  assert.ok(row.nonce! - row.at * 1000 >= 30_000, "signed after a 30-second check");

  w.tick(row.nonce! + 65_000 - w.now());
  const out = await w.guard.stop("7");
  assert.deepEqual([out.flat, out.open.map((o) => [o.kind, o.market, o.cloid])], [false, [["unanswered", "BTC", row.cloid]]], "95 seconds after the row, 65 after the nonce: it may still land");
  assert.match(out.error!, /an order in BTC whose answer was lost/);
  assert.deepEqual([w.trades.stopOf("holding-1")!.tries, w.trades.stopOf("holding-1")!.flat_at], [1, null]);
  await w.refused(w.order("BTC", true, "0.01", "90000"), "stopped");

  w.tick(60_000);
  const again = (await w.guard.retryStop("7"))!;
  assert.deepEqual([again.flat, again.open], [true, []]);
  const stop = w.trades.stopOf("holding-1")!;
  assert.deepEqual([stop.tries, stop.flat_at, stop.error], [2, Math.floor(w.now() / 1000), null]);
  assert.equal(await w.guard.retryStop("7"), null, "a stop that ended flat is not run again");
});

test("an order a read showed gone is found again by its client order id, and Stop cancels it by that id", async () => {
  const w = await stalled();
  w.lose("answer");
  await assert.rejects(w.order("BTC", true, "0.01", "90000"), (e: TradeRefused) => e.code === "outcome_unknown");
  const row = w.trades.actions("holding-1").find((a) => a.kind === "order" && a.decision === "signed")!;
  w.hide(row.cloid);
  w.tick(91_000);
  await w.guard.view("7");
  assert.deepEqual(w.trades.resting("holding-1"), [], "past its window, a read without it marks it gone");
  w.hide(null);
  w.tick(16_000);
  await w.guard.view("7");
  const [found] = w.trades.resting("holding-1");
  assert.deepEqual([found?.id, found?.oid], [row.id, w.hl.resting(w.client.address)[0]!.oid], "a later read finds it by its client order id");
  const out = await w.guard.stop("7");
  assert.deepEqual([out.flat, out.cancelled.map((c) => c.ok)], [true, [true]]);
  assert.deepEqual(w.hl.exchanged().at(-1)!.body.action, { type: "cancelByCloid", cancels: [{ asset: 0, cloid: row.cloid }] });
  assert.deepEqual(w.hl.resting(w.client.address), []);
});

test("a change of the account's mode while its value is read refuses the order", async () => {
  const w = await stalled();
  w.flip("unifiedAccount");
  await w.refused(w.order("BTC", true, "0.01", "90000"), "venue_unreadable");
  assert.match(w.trades.actions("holding-1").at(-1)!.reason!, /mode on the venue changed while its value was read/);
});

test("a read only shown sets no day's mark; the first checked one does", async () => {
  const w = await world();
  const day = `day:${new Date(w.now()).toISOString().slice(0, 10)}`;
  await w.guard.view("7");
  await w.guard.view("7", "holder");
  assert.equal(w.trades.markOf("holding-1", day), null);
  await w.order("BTC", true, "0.01", "90000");
  assert.equal(w.trades.markOf("holding-1", day)!.value, "12000000000");
});

test("the desk takes each seat's day mark at its own second in the day's first five minutes", async () => {
  const w = await world();
  await w.guard.tick("7");
  const next = Math.ceil(w.now() / DAY) * DAY;
  w.tick(next - w.now());
  const day = `day:${new Date(next).toISOString().slice(0, 10)}`;
  // sha256("holding-1") puts this seat 54 seconds into the day.
  await w.guard.tick("7");
  assert.equal(w.trades.markOf("holding-1", day), null);
  w.tick(54_000);
  await w.guard.tick("7");
  assert.equal(w.trades.markOf("holding-1", day)!.at, next / 1000 + 54);
});

test("a holder's reads of the record are held to the holder's share, apart from the agent's", async () => {
  const w = await world({ budget: { holderShare: 50 } });
  await assert.rejects(w.guard.view("7", "holder"), (e: VenueError) => e.code === "venue_busy");
  assert.ok((await w.guard.view("7")).state, "the agent's own read is not held to it");
});

test("a Stop the venue could not finish is run again by the desk, whose closes a stop does not refuse", async () => {
  const w = await world();
  w.hl.setPosition(w.client.address, "BTC", "0.03", "97000");
  w.hl.setDepth("BTC", "0");
  const out = await w.guard.stop("7");
  assert.deepEqual([out.flat, out.rounds], [false, 3]);
  w.hl.setDepth("BTC", "1");
  w.tick(60_000);
  const again = (await w.guard.retryStop("7"))!;
  assert.deepEqual([again.flat, again.closed.map((c) => c.ok)], [true, [true]]);
  assert.equal(w.hl.position(w.client.address, "BTC"), 0n);
  const close = w.trades.actions("holding-1").filter((a) => a.kind === "order" && a.decision === "signed").at(-1)!;
  assert.deepEqual([close.source, close.reduce_only, close.counted], ["desk", 1, 0]);
  assert.ok(w.trades.stopped("holding-1"), "the stop holds");
});

test("Stop closes an outcome from its mid: a thin book leaves the rest open, however little the book would pay, and a cheap outcome still sells", async () => {
  const w = await world();
  w.hl.setSpot(w.client.address, "+6734700", "60");
  // Two contracts bid: the holding would fetch $1.24 and is worth $37.20 at the mid, so it is not left as small.
  w.hl.setLevelSize("#6734700", "1");
  w.hl.setDepth("#6734700", "0");
  const out = await w.guard.stop("7");
  assert.deepEqual([out.flat, out.rounds, out.open.map((o) => [o.kind, o.market, o.size, o.small])], [false, 3, [["position", "#6734700", "60", false]]]);
  assert.equal(w.trades.stopOf("holding-1")!.flat_at, null, "so the desk runs it again");
  const limits = () => w.hl.exchanged().map((s) => s.body.action as { type: string; orders: { p: string }[] }).filter((a) => a.type === "order").map((a) => a.orders[0]!.p);
  assert.deepEqual([...new Set(limits())], ["0.589"], "5% under the mid of 0.62, and no lower on a thin book");

  w.hl.setDepth("#6734700", "1000");
  w.hl.setMark("#6734700", "0.3");
  w.tick(60_000);
  assert.equal((await w.guard.retryStop("7"))!.flat, true);
  assert.equal(limits().at(-1), "0.285", "under the best bid, though a walk of both sides would average 0.49");
});

test("the agent's outcome orders are held to the band around the mid and around what their size would average", async () => {
  const w = await world();
  w.hl.setSpot(w.client.address, "USDC", "1000");
  w.hl.setMark("#6734700", "0.3");
  // 80 of 100 on each side: the size averages 0.34 across the book, and the mandate's 0.05 still runs from the mid.
  w.hl.setLevelSize("#6734700", "40");
  await w.refused(w.order("#6734700", true, "100", "0.36"), "off_price");
  assert.equal((await w.order("#6734700", true, "100", "0.295")).status?.state, "resting");
  await w.refused(w.order("#6734700", false, "100", "0.26"), "off_price");
});

test("an immediate order whose answer was lost keeps Stop from ending flat until it can no longer land, and the desk's next round closes what it opened", async () => {
  const w = await stalled();
  w.lose("request");
  await assert.rejects(w.order("BTC", true, "0.01", "99000", { tif: "Ioc" }), (e: TradeRefused) => e.code === "outcome_unknown");
  const out = await w.guard.stop("7");
  assert.deepEqual([out.flat, out.open.map((o) => [o.kind, o.market])], [false, [["unanswered", "BTC"]]]);
  // It lands after the stop's read.
  w.hl.setPosition(w.client.address, "BTC", "0.01", "97123.5");
  w.tick(91_000);
  assert.equal((await w.guard.retryStop("7"))!.flat, true);
  assert.equal(w.hl.position(w.client.address, "BTC"), 0n);
});

test("an outcome sale counts the holding less the sales already resting or still in flight", async () => {
  const w = await stalled();
  w.hl.setSpot(w.client.address, "+6734700", "60");
  // A renewal that drops the outcomes: only a sale up to the holding may go there.
  w.setSeat({ ...w.seat(), mandate: { ...w.mandate, markets: ["BTC"] }, reach: ["outcomes:BTC"] });
  w.lose("request");
  await assert.rejects(w.order("#6734700", false, "40", "0.6", { tif: "Ioc" }), (e: TradeRefused) => e.code === "outcome_unknown");
  await w.refused(w.order("#6734700", false, "40", "0.6", { tif: "Ioc" }), "market_not_allowed");
  assert.equal((await w.order("#6734700", false, "20", "0.6", { tif: "Ioc" })).status?.state, "filled", "what is left of the holding still sells");

  const rests = await world();
  rests.hl.setSpot(rests.client.address, "+6734700", "60");
  rests.setSeat({ ...rests.seat(), mandate: { ...rests.mandate, markets: ["BTC"] }, reach: ["outcomes:BTC"] });
  assert.equal((await rests.order("#6734700", false, "40", "0.66")).status?.state, "resting");
  await rests.refused(rests.order("#6734700", false, "40", "0.66"), "market_not_allowed");
});

test("Stop sends no second close in a market while the first may still land", async () => {
  const w = await stalled();
  w.hl.setSpot(w.client.address, "+6734700", "60");
  const closes = () => w.hl.exchanged().filter((s) => (s.body.action as { type: string }).type === "order").length;
  w.lose("request");
  const out = await w.guard.stop("7");
  assert.equal(closes(), 0, "the lost close never reached the venue");
  assert.equal(w.trades.actions("holding-1").filter((a) => a.kind === "order" && a.decision === "signed").length, 1, "and no other was signed");
  assert.deepEqual([out.flat, out.open.map((o) => o.kind).sort()], [false, ["position", "unanswered"]]);
  w.tick(91_000);
  assert.equal((await w.guard.retryStop("7"))!.flat, true);
  assert.equal(closes(), 1);
});

test("the desk's retries of a Stop run one round each, and wait twice as long each time nothing changes", async () => {
  const w = await world();
  w.hl.setPosition(w.client.address, "BTC", "0.03", "97000");
  w.hl.setDepth("BTC", "0");
  await w.guard.stop("7");
  const paused = w.paused.length;
  w.tick(60_000);
  const first = (await w.guard.retryStop("7"))!;
  assert.deepEqual([first.flat, first.rounds, w.paused.length], [false, 1, paused], "one round, no pauses");
  w.tick(60_000);
  assert.equal(await w.guard.retryStop("7"), null, "nothing changed, so the next waits two minutes");
  w.tick(60_000);
  assert.equal((await w.guard.retryStop("7"))!.rounds, 1);
  w.tick(180_000);
  assert.equal(await w.guard.retryStop("7"), null, "then four");
  w.tick(60_000);
  w.hl.setPosition(w.client.address, "BTC", "0.02", "97000");
  assert.equal((await w.guard.retryStop("7"))!.flat, false);
  w.tick(60_000);
  w.hl.setDepth("BTC", "1000");
  assert.equal((await w.guard.retryStop("7"))!.flat, true, "a change brings the next one back to a minute");
});

test("a Stop on a revoked key sends nothing, is not retried, and says what the client has to do", async () => {
  const w = await world();
  w.hl.setPosition(w.client.address, "BTC", "0.03", "97000");
  w.hl.revoke(w.key);
  w.tick(61_000);
  const sent = w.hl.exchanged().length;
  const out = await w.guard.stop("7");
  assert.equal(w.hl.exchanged().length, sent);
  assert.equal(out.flat, false);
  assert.match(out.error!, /no longer approved/);
  assert.equal(w.trades.stopOf("holding-1")!.blocked, "not_approved");
  w.tick(3_600_000);
  assert.equal(await w.guard.retryStop("7"), null);
  assert.equal(w.trades.stopOf("holding-1")!.tries, 1);
});

test("a holder's read of the record is charged to the holder's wallet, which every seat it holds shares", async () => {
  const w = await world();
  await w.guard.view("7", "holder", "0x00000000000000000000000000000000000000AA");
  assert.ok(w.budget.used("0x00000000000000000000000000000000000000aa", "holder") > 0);
  assert.equal(w.budget.used("holding-1", "holder"), 0);
});

test("after the mandate's end, Stop sells what is left of an outcome holding beside the client's own resting sale of part of it", async () => {
  const w = await world();
  w.hl.setSpot(w.client.address, "+6734700", "60");
  w.hl.clientOrder(w.client.address, "#6734700", false, "20", "0.9");
  w.tick(8 * 86_400_000);
  const out = await w.guard.stop("7");
  assert.deepEqual(out.closed.map((c) => [c.market, c.size, c.ok]), [["#6734700", "40", true]]);
  const close = w.trades.actions("holding-1").filter((a) => a.kind === "order" && a.decision === "signed").at(-1)!;
  assert.deepEqual([close.size, close.counted], ["40", 0]);
});

test("an order whose answer was lost refuses a new opening order in its market until it can no longer land, and the trade skill says to wait", async () => {
  const w = await stalled();
  w.lose("request");
  await assert.rejects(w.order("BTC", true, "0.03", "90000"), (e: TradeRefused) => e.code === "outcome_unknown");
  await w.refused(w.order("BTC", true, "0.03", "90000"), "order_in_flight");
  assert.match(w.trades.actions("holding-1").at(-1)!.reason!, /may still land until \d\d:\d\d:\d\d UTC.*Wait for it/);
  w.tick(91_000);
  assert.equal((await w.order("BTC", true, "0.03", "90000")).status?.state, "resting", "once it can no longer land, the market is open again");
  const skill = readFileSync(join(import.meta.dirname, "..", "skills", "trade", "SKILL.md"), "utf8");
  assert.match(skill, /`order_in_flight`/);
  assert.match(skill, /do not send it again/i);
});

test("an order that may still land counts toward every exposure limit and the agent's room as if it rested", async () => {
  const w = await stalled();
  w.lose("request");
  // 0.05 BTC at the mark of 97,123.5: 4,856.18 USDC that may still land.
  await assert.rejects(w.order("BTC", true, "0.05", "97000"), (e: TradeRefused) => e.code === "outcome_unknown");
  const view = await w.guard.view("7");
  assert.equal(view.room!.exposure, "4,856.175");
  // 1.2 ETH is 4,148.14: under the 5,000 a position, and over the 8,000 in total with the BTC that may land.
  await w.refused(w.order("ETH", true, "1.2", "3456"), "over_total");
  w.tick(91_000);
  assert.equal((await w.order("ETH", true, "1.2", "3456")).status?.state, "resting");
});

test("a second outcome sale while the first may still land is refused, so the two cannot sell past the holding", async () => {
  const w = await stalled({ mandate: { maxPosition: "40000000" } });
  w.hl.setSpot(w.client.address, "+6734700", "60");
  w.lose("request");
  await assert.rejects(w.order("#6734700", false, "60", "0.6", { tif: "Ioc" }), (e: TradeRefused) => e.code === "outcome_unknown");
  await w.refused(w.order("#6734700", false, "60", "0.6", { tif: "Ioc" }), "order_in_flight");
});

test("Stop closes a perp while an order there may still land, since a reduce-only close cannot sell past the position", async () => {
  const w = await stalled();
  w.hl.setPosition(w.client.address, "BTC", "0.03", "97000");
  w.lose("request");
  await assert.rejects(w.order("BTC", true, "0.01", "99000", { tif: "Ioc" }), (e: TradeRefused) => e.code === "outcome_unknown");
  const out = await w.guard.stop("7");
  assert.deepEqual(out.closed.map((c) => [c.market, c.ok]), [["BTC", true]]);
  assert.equal(w.hl.position(w.client.address, "BTC"), 0n);
  assert.deepEqual([out.flat, out.open.map((o) => o.kind)], [false, ["unanswered"]], "the lost order still counts until it can no longer land");
});

test("Stop sizes an outcome close from the same read its reduce check uses, so a holding that changes between reads still sells", async () => {
  let armed = false;
  let w: Awaited<ReturnType<typeof world>> | null = null;
  w = await world({
    fetch: (inner) => async (url, init) => {
      const answer = await inner(url, init);
      if (armed && (JSON.parse(String(init.body)) as { type?: string }).type === "spotClearinghouseState") {
        armed = false;
        // The client sells 10 of the 60 in Hyperliquid's app just after Stop's first read.
        w!.hl.setSpot(w!.client.address, "+6734700", "50");
      }
      return answer;
    },
  });
  w.hl.setSpot(w.client.address, "+6734700", "60");
  w.hl.clientOrder(w.client.address, "#6734700", false, "20", "0.9");
  w.tick(8 * 86_400_000);
  armed = true;
  const out = await w.guard.stop("7");
  assert.deepEqual(out.closed.map((c) => [c.market, c.size, c.ok]), [["#6734700", "30", true]]);
});
