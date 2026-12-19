import { test } from "node:test";
import assert from "node:assert/strict";
import { recoverTypedDataAddress, toHex, type Hex, type LocalAccount } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { OverBudget, requestBudget, storedLedger, type Lane } from "../src/trading/budget.ts";
import { fixed } from "../src/trading/decimal.ts";
import { createHyperliquid, saleValue, weightOf, type ApprovalRead, type Fetch } from "../src/trading/hyperliquid/venue.ts";
import { pack } from "../src/trading/hyperliquid/msgpack.ts";
import { actionHash, l1TypedData, signL1, splitSignature, wire, wireAction } from "../src/trading/hyperliquid/signing.ts";
import { VenueError, type Action, type Market, type Venue } from "../src/trading/venue.ts";
import { hyperliquidStandIn, USER_SIGNED, type OutcomeSpec } from "./hyperliquid-standin.ts";

/** A client order id for a test order: 0x and 32 hex characters. */
const CL = (n: number) => `0x${n.toString(16).padStart(32, "0")}` as const;

const START = Date.UTC(2026, 11, 17, 12, 0, 0);

function setup({ fetch, outcomes, timeoutMs, budget, approvals }: { fetch?: (inner: Fetch) => Fetch; outcomes?: OutcomeSpec[]; timeoutMs?: number; budget?: Omit<NonNullable<Parameters<typeof requestBudget>[0]>, "now">; approvals?: ApprovalRead } = {}) {
  let clock = START;
  const hl = hyperliquidStandIn({ now: () => clock, ...(outcomes ? { outcomes } : {}) });
  const venue = createHyperliquid({ network: "testnet", fetch: fetch ? fetch(hl.fetch) : hl.fetch, url: hl.url, now: () => clock, ...(timeoutMs ? { timeoutMs } : {}), ...(budget ? { budget: requestBudget({ ...budget, now: () => clock }) } : {}), ...(approvals ? { approvals } : {}) });
  const client = privateKeyToAccount(generatePrivateKey());
  const agent = privateKeyToAccount(generatePrivateKey());
  return { hl, venue, client, agent, tick: (ms: number) => (clock += ms), now: () => clock };
}

async function approved() {
  const s = setup();
  s.hl.deposit(s.client.address, "5000");
  assert.equal((await s.hl.approve(s.client, s.agent.address)).status, "ok");
  return s;
}

/** A signer that records what it was asked to sign and refuses nothing, to show what reached it. */
function watched(account: LocalAccount) {
  const calls: string[] = [];
  const signer = {
    ...account,
    signTypedData: async (data: Parameters<LocalAccount["signTypedData"]>[0]) => {
      calls.push(`typed:${String((data as { primaryType: string }).primaryType)}`);
      return account.signTypedData(data);
    },
    signMessage: async (args: Parameters<LocalAccount["signMessage"]>[0]) => {
      calls.push("message");
      return account.signMessage(args);
    },
    signTransaction: async (...args: Parameters<LocalAccount["signTransaction"]>) => {
      calls.push("transaction");
      return account.signTransaction(...args);
    },
  } as LocalAccount;
  return { signer, calls };
}

const market = async (venue: Venue, name: string) => (await venue.markets([name])).find((m) => m.name === name)!;

test("msgpack packs actions byte for byte as Python's packb does, and refuses what Python would pack differently", () => {
  const hex = (v: Parameters<typeof pack>[0]) => toHex(pack(v));
  assert.equal(hex({ type: "cancel", cancels: [{ a: 0, o: 77738308 }] }), "0x82a474797065a663616e63656ca763616e63656c739182a16100a16fce04a23144");
  assert.equal(hex([0, 127, 128, 255, 256, 65535, 65536, -1, -32, -33, -128, -129]), "0x9c007fcc80ccffcd0100cdffffce00010000ffe0d0dfd080d1ff7f");
  assert.equal(hex("x".repeat(31)).slice(0, 4), "0xbf", "a string under 32 bytes is a fixstr");
  assert.equal(hex("x".repeat(32)).slice(0, 6), "0xd920", "from 32 bytes it is str8, as packb writes with use_bin_type");
  assert.equal(hex(2n ** 63n), "0xcf8000000000000000");
  assert.equal(hex({ b: true, a: false, n: null }), "0x83a162c3a161c2a16ec0", "keys keep the order they were written in");
  assert.throws(() => pack(1.5), /integers only/);
  assert.throws(() => pack(2 ** 53), /bigint/);
  assert.throws(() => pack({ "0": 1 }), /in order/);
  assert.throws(() => pack(2n ** 64n), /64 bits/);
});

/** The SDK's own test key and vectors (hyperliquid-python-sdk, tests/signing_test.py), which hold every byte of the signing. */
const SDK_KEY = "0x0123456789012345678901234567890123456789012345678901234567890123";
const same = (sig: { r: Hex; s: Hex; v: number }, r: string, s: string, v: number) => {
  // The SDK writes r and s without leading zeros.
  assert.deepEqual([BigInt(sig.r), BigInt(sig.s), sig.v], [BigInt(r), BigInt(s), v]);
};

test("L1 signing reproduces the SDK's vectors: an action hash, a phantom agent, a vault, an order on mainnet and testnet", async () => {
  const key = privateKeyToAccount(SDK_KEY);
  const eth = { asset: 4 } as Market;
  const ioc = wireAction({ kind: "order", orders: [{ market: eth, buy: true, size: "0.0147", price: "1670.1", tif: "Ioc", reduceOnly: false }] });
  assert.equal(actionHash(ioc, null, 1677777606040, null), "0x0fcbeda5ae3c4950a548021552a4fea2226858c4453571bf3f24ba017eac2908");

  const dummy = { type: "dummy", num: 100_000_000_000 };
  same(await signL1(key, dummy, 0, "mainnet", null), "0x53749d5b30552aeb2fca34b530185976545bb22d0b3ce6f62e31be961a59298", "0x755c40ba9bf05223521753995abb2f73ab3229be8ec921f350cb447e384d8ed8", 27);
  same(await signL1(key, dummy, 0, "testnet", null), "0x542af61ef1f429707e3c76c5293c80d01f74ef853e34b76efffcb57e574f9510", "0x17b8b32f086e8cdede991f1e2c529f5dd5297cbe8128500e00cbaf766204a613", 28);
  const vault = "0x1719884eb866cb12b2287399b15f7db5e7d775ea";
  const signedVault = (network: "mainnet" | "testnet") => key.signTypedData(l1TypedData(actionHash(dummy, vault, 0, null), network)).then(splitSignature);
  same(await signedVault("mainnet"), "0x3c548db75e479f8012acf3000ca3a6b05606bc2ec0c29c50c515066a326239", "0x4d402be7396ce74fbba3795769cda45aec00dc3125a984f2a9f23177b190da2c", 28);
  same(await signedVault("testnet"), "0xe281d2fb5c6e25ca01601f878e4d69c965bb598b88fac58e475dd1f5e56c362b", "0x7ddad27e9a238d045c035bc606349d075d5c5cd00a6cd1da23ab5c39d4ef0f60", 27);

  const gtc = wireAction({ kind: "order", orders: [{ market: { asset: 1 } as Market, buy: true, size: "100", price: "100", tif: "Gtc", reduceOnly: false }] });
  same(await signL1(key, gtc, 0, "mainnet", null), "0xd65369825a9df5d80099e513cce430311d7d26ddf477f5b3a33d2806b100d78e", "0x2b54116ff64054968aa237c20ca9ff68000f977c93289157748a3162b6ea940e", 28);
  same(await signL1(key, gtc, 0, "testnet", null), "0x82b2ba28e76b3d761093aaded1b1cdad4960b3af30212b343fb2e6cdfa4e3d54", "0x6b53878fc99d26047f4d7e8c90eb98955a109f44209163f52d8dc4278cbbd9f5", 27);
  // The SDK's order with a client order id (test_l1_action_signing_order_with_cloid_matches).
  const withCloid = wireAction({ kind: "order", orders: [{ market: { asset: 1 } as Market, buy: true, size: "100", price: "100", tif: "Gtc", reduceOnly: false, cloid: CL(1) }] });
  same(await signL1(key, withCloid, 0, "mainnet", null), "0x41ae18e8239a56cacbc5dad94d45d0b747e5da11ad564077fcac71277a946e3", "0x3c61f667e747404fe7eea8f90ab0e76cc12ce60270438b2058324681a00116da", 27);
  same(await signL1(key, withCloid, 0, "testnet", null), "0xeba0664bed2676fc4e5a743bf89e5c7501aa6d870bdb9446e122c9466c5cd16d", "0x7f3e74825c9114bc59086f1eebea2928c190fdfbfde144827cb02b85bbe90988", 28);
});

test("the stand-in reads user-signed actions as the SDK signs them: its usdSend and withdraw vectors recover the SDK's key", async () => {
  const key = privateKeyToAccount(SDK_KEY);
  const message = { destination: "0x5e9ee1089755c3435139848e47e6635505d5a13a", amount: "1", time: 1687816341423 };
  for (const [type, r, s, v] of [["usdSend", "0x637b37dd731507cdd24f46532ca8ba6eec616952c56218baeff04144e4a77073", "0x11a6a24900e6e314136d2592e2f8d502cd89b7c15b198e1bee043c9589f9fad7", 27], ["withdraw3", "0x8363524c799e90ce9bc41022f7c39b4e9bdba786e5f9c72b20e43e1462c37cf9", "0x58b1411a775938b83e29182e8ef74975f9054c8e97ebf5ec2dc8d51bfc893881", 28]] as const) {
    const spec = USER_SIGNED[type]!;
    const typed = { domain: { name: "HyperliquidSignTransaction", version: "1", chainId: 0x66eee, verifyingContract: "0x0000000000000000000000000000000000000000" }, types: { [spec.primaryType]: spec.fields }, primaryType: spec.primaryType, message: { hyperliquidChain: "Testnet", ...message, time: BigInt(message.time) } } as const;
    same(splitSignature(await key.signTypedData(typed as never)), r, s, v);
  }
});

test("wire writes decimals as the SDK's float_to_wire does", () => {
  assert.deepEqual(["100", "100.0", "0.00010000", "97123.50", "007.5", "-0.0"].map(wire), ["100", "100", "0.0001", "97123.5", "7.5", "0"]);
  assert.throws(() => wire("0.000000001"), /at most 8/);
  assert.throws(() => wire("1e5"), /not a decimal/);
});

test("markets: perps by their index counting delisted ones, builder dexes margined in USDC, USDC spot pairs and both sides of each outcome", async () => {
  const { venue, hl } = setup();
  const before = hl.sent.length;
  const markets = await venue.markets(["BTC", "xyz:TSLA"]);
  assert.deepEqual(hl.sent.slice(before).map((s) => `${s.body.type}${s.body.dex ? `:${s.body.dex}` : ""}`).sort(), ["allMids", "allPerpMetas", "metaAndAssetCtxs", "metaAndAssetCtxs:xyz", "outcomeMeta", "perpDexs", "spotMeta"], "one read of every dex's markets, and perp prices only for the dexes the mandate names");
  assert.equal((await venue.markets()).find((m) => m.name === "xyz:TSLA")!.mark, null, "a dex no market names gets no price read");
  const by = (name: string) => markets.find((m) => m.name === name);
  assert.deepEqual(by("BTC"), { name: "BTC", kind: "perp", asset: 0, szDecimals: 5, pxDecimals: 1, maxLeverage: 40, isolated: false, mark: "97123.5" });
  assert.equal(by("OLD"), undefined, "a delisted perp is not offered");
  assert.equal(by("ETH")!.asset, 2, "and still counts toward the asset ids after it");
  assert.deepEqual([by("xyz:NVDA")!.asset, by("xyz:TSLA")!.asset, by("xyz:TSLA")!.isolated, by("xyz:TSLA")!.mark], [110000, 110001, true, "431.17"]);
  assert.equal(by("flx:GOLD"), undefined, "a dex margined in another token is left out: every limit is in USDC");
  assert.deepEqual([by("PURR/USDC")!.asset, by("PURR/USDC")!.kind, by("PURR/USDC")!.pxDecimals], [10000, "spot", 8]);
  assert.deepEqual([by("#6734700")!.szDecimals, by("#6734700")!.pxDecimals], [0, 5]);
  assert.deepEqual([by("@107")!.asset, by("@107")!.description], [10107, "HYPE/USDC"]);
  const yes = by("#6734700")!;
  const no = by("#6734701")!;
  assert.deepEqual([yes.asset, yes.kind, yes.maxLeverage, yes.underlying, yes.description], [106734700, "outcome", 1, "BTC", "BTC above 97000 at 2026-12-18 06:00 UTC, Yes"]);
  assert.deepEqual([no.asset, no.description], [106734701, "BTC above 97000 at 2026-12-18 06:00 UTC, No"]);
});

test("a perp's price is Hyperliquid's mark price, apart from its mid; spot pairs and outcomes take the mid", async () => {
  const { venue, hl } = setup();
  hl.setMarkPx("BTC", "96500");
  hl.setMarkPx("xyz:TSLA", "380.96");
  const markets = await venue.markets(["BTC", "xyz:TSLA", "PURR/USDC", "outcomes:BTC"]);
  const mark = (name: string) => markets.find((m) => m.name === name)!.mark;
  assert.deepEqual([mark("BTC"), mark("xyz:TSLA"), mark("PURR/USDC"), mark("#6734700")], ["96500", "380.96", "0.18234", "0.62"]);
});

test("an outcome a deployer lists carries no underlying, so outcomes:BTC covers only Hyperliquid's own BTC outcomes", async () => {
  const description = "class:priceBinary|underlying:BTC|expiry:20261218-0600|targetPrice:97000";
  const { venue } = setup({ outcomes: [{ outcome: 1, name: "BTC daily", description, sides: ["Yes", "No"] }, { outcome: 2, name: "Listed", description, sides: ["Yes", "No"], venue: "out" }] });
  const outcomes = (await venue.markets()).filter((m) => m.kind === "outcome");
  assert.deepEqual(outcomes.map((m) => [m.name, m.underlying ?? null]), [["#10", "BTC"], ["#11", "BTC"], ["#20", null], ["#21", null]]);
});

test("every request is bounded: no redirects, and one that hangs is given up after the timeout", async () => {
  const inits: RequestInit[] = [];
  const watchedFetch = setup({ fetch: (inner) => async (url, init) => (inits.push(init), inner(url, init)) });
  await watchedFetch.venue.markets();
  assert.ok(inits.length > 0 && inits.every((i) => i.redirect === "error" && i.signal instanceof AbortSignal));
  const hung = setup({ timeoutMs: 50, fetch: () => (_url, init) => new Promise((_resolve, reject) => init.signal!.addEventListener("abort", () => reject(init.signal!.reason))) });
  const started = Date.now();
  await assert.rejects(hung.venue.markets(), (e: VenueError) => e.code === "venue_unreadable" && /could not be reached/.test(e.message));
  assert.ok(Date.now() - started < 5_000);
});

test("markets refuse dex lists that do not line up, and leave out outcomes quoted in another token", async () => {
  const shifted = setup({ fetch: (inner) => async (url, init) => {
    const res = await inner(url, init);
    if (JSON.parse(String(init.body)).type !== "allPerpMetas") return res;
    const metas = (await res.json()) as unknown[];
    return new Response(JSON.stringify([metas[0], ...metas.slice(2), metas[1]]), { headers: { "content-type": "application/json" } });
  } });
  await assert.rejects(shifted.venue.markets(), (e: VenueError) => e.code === "venue_unreadable" && /do not line up/.test(e.message));
  const other = setup({ outcomes: [{ outcome: 1, name: "In USDH", description: "class:priceBinary|underlying:BTC|expiry:20261218-0600|targetPrice:97000", sides: ["Yes", "No"], quoteToken: "USDH" }] });
  assert.equal((await other.venue.markets()).filter((m) => m.kind === "outcome").length, 0);
});

test("prices and sizes are held to Hyperliquid's tick and lot rules before anything is signed", async () => {
  const { venue } = setup();
  const btc = await market(venue, "BTC");
  const purr = await market(venue, "PURR/USDC");
  const yes = await market(venue, "#6734700");
  assert.equal(venue.price(btc, "97123"), "97123");
  assert.equal(venue.price(btc, "123456"), "123456", "a whole price is taken at any number of figures");
  assert.equal(venue.price(btc, "9712.3"), "9712.3");
  assert.throws(() => venue.price(btc, "97123.5"), /5 significant figures/);
  assert.throws(() => venue.price(btc, "9.71234"), /at most 1 decimals/);
  assert.equal(venue.price(purr, "0.18234"), "0.18234");
  assert.throws(() => venue.price(purr, "0.182345"), /5 significant figures/);
  assert.throws(() => venue.price(yes, "1.2"), /between 0 and 1/);
  for (const bad of ["0", "-1", "1e3", " ", "abc"]) assert.throws(() => venue.price(btc, bad), VenueError, bad);
  assert.equal(venue.size(btc, "0.00010"), "0.0001");
  assert.throws(() => venue.size(btc, "0.000001"), /at most 5 decimals/);
  assert.throws(() => venue.size(yes, "1.5"), /whole numbers/);
});

test("slipped moves an ordinary mid by the slippage and rounds as the SDK does, where it used to refuse the mid itself", async () => {
  const { venue } = setup();
  const btc = await market(venue, "BTC");
  const eth = await market(venue, "ETH");
  const purr = await market(venue, "PURR/USDC");
  const yes = await market(venue, "#6734700");
  // 97123.5 has six significant figures and a fraction: an order could not carry it, and a mark always may.
  assert.equal(venue.slipped(btc, "97123.5", true, 0.05), "101980");
  assert.equal(venue.slipped(btc, "97123.5", false, 0.05), "92267");
  assert.equal(venue.slipped(btc, "97123.456789", true, 0), "97123");
  assert.equal(venue.slipped(eth, "3456.78", true, 0.05), "3629.6");
  assert.equal(venue.slipped(eth, "3456.78", false, 0.05), "3283.9");
  assert.equal(venue.slipped(purr, "0.18234", false, 0.05), "0.17322");
  assert.equal(venue.slipped(yes, "0.62", true, 0.05), "0.651");
  assert.equal(venue.slipped(yes, "0.62", false, 0.05), "0.589");
  assert.equal(venue.slipped(yes, "0.99999", true, 0.05), "0.99999", "an outcome's price stays under 1");
  assert.equal(venue.slipped(btc, "0.000001", false, 0.5), "0.1", "never below the smallest tick");
  for (const [m, mark] of [[btc, "97123.5"], [eth, "3456.78"], [purr, "0.18234"], [yes, "0.62"]] as const) {
    for (const buy of [true, false]) {
      const px = venue.slipped(m, mark, buy, 0.05);
      assert.equal(venue.price(m, px), px, `${m.name} ${buy ? "buy" : "sell"} at ${px} meets the order rules`);
    }
  }
  for (const bad of ["0", "", "-5", "abc", "1e5"]) assert.throws(() => venue.slipped(btc, bad, true, 0.05), /no price above 0/, bad);
  for (const s of [-0.1, 1, Number.NaN]) assert.throws(() => venue.slipped(btc, "97123.5", true, s), /Slippage/);
});

test("an order the agent's key signs rests or fills in the account that approved the key, with the nonce, expiry and no vault", async () => {
  const { hl, venue, client, agent, now } = await approved();
  const btc = await market(venue, "BTC");
  const nonce = now();
  const rest = await venue.send(agent, { kind: "order", orders: [{ market: btc, buy: true, size: "0.01", price: "90000", tif: "Gtc", reduceOnly: false, cloid: CL(1) }] }, nonce);
  assert.equal(rest.ok, true);
  assert.equal(rest.statuses[0]!.state, "resting");
  const posted = hl.exchanged().at(-1)!.body;
  assert.deepEqual(Object.keys(posted), ["action", "nonce", "signature", "vaultAddress", "expiresAfter"]);
  assert.deepEqual(posted.action, { type: "order", orders: [{ a: 0, b: true, p: "90000", s: "0.01", r: false, t: { limit: { tif: "Gtc" } }, c: CL(1) }], grouping: "na" });
  assert.deepEqual([posted.nonce, posted.vaultAddress, posted.expiresAfter], [nonce, null, nonce + 60_000]);
  assert.deepEqual((await venue.account(client.address, ["BTC"])).orders.map((o) => o.cloid), [CL(1)], "the account read carries it back");
  assert.deepEqual(hl.resting(client.address).map((o) => o.oid), [(rest.statuses[0] as { oid: number }).oid]);
  assert.deepEqual(hl.resting(agent.address), [], "nothing rests in the key's own account");

  const fill = await venue.send(agent, { kind: "order", orders: [{ market: btc, buy: true, size: "0.01", price: "99000", tif: "Ioc", reduceOnly: false, cloid: CL(2) }] }, nonce + 1);
  assert.deepEqual(fill.statuses[0], { state: "filled", oid: (fill.statuses[0] as { oid: number }).oid, size: "0.01", price: "97123.5" });
  assert.equal(hl.position(client.address, "BTC"), 10n ** 16n);

  const cancel = await venue.send(agent, { kind: "cancel", cancels: [{ market: btc, oid: (rest.statuses[0] as { oid: number }).oid }] }, nonce + 2);
  assert.deepEqual([cancel.ok, cancel.statuses], [true, [{ state: "done" }]]);
  assert.deepEqual(hl.resting(client.address), []);
  const again = await venue.send(agent, { kind: "cancel", cancels: [{ market: btc, oid: (rest.statuses[0] as { oid: number }).oid }] }, nonce + 3);
  assert.equal(again.statuses[0]!.state, "error", "a cancel of an order that is gone comes back as the venue's error");

  const tsla = await market(venue, "xyz:TSLA");
  const lev = await venue.send(agent, { kind: "leverage", market: tsla, leverage: 3, cross: false }, nonce + 4);
  assert.deepEqual([lev.ok, hl.leverageOf(client.address, 110001)], [true, { value: 3, cross: false }]);
  assert.deepEqual(hl.exchanged().at(-1)!.body.action, { type: "updateLeverage", asset: 110001, isCross: false, leverage: 3 });

  // An order whose id the desk never learned is cancelled by the client order id it was signed with.
  await venue.send(agent, { kind: "order", orders: [{ market: btc, buy: true, size: "0.01", price: "90000", tif: "Gtc", reduceOnly: false, cloid: CL(3) }] }, nonce + 5);
  const byCloid = await venue.send(agent, { kind: "cancel", cancels: [{ market: btc, cloid: CL(3) }] }, nonce + 6);
  assert.deepEqual([byCloid.ok, byCloid.statuses], [true, [{ state: "done" }]]);
  assert.deepEqual(hl.exchanged().at(-1)!.body.action, { type: "cancelByCloid", cancels: [{ asset: 0, cloid: CL(3) }] });
  assert.deepEqual(hl.resting(client.address), []);
  const sent = hl.sent.length;
  await assert.rejects(venue.send(agent, { kind: "cancel", cancels: [{ market: btc, cloid: CL(4) }, { market: btc, oid: 1 }] }, nonce + 7), (e: VenueError) => e.code === "bad_order", "one action cancels by order ids or by client order ids, not both");
  await assert.rejects(venue.send(agent, { kind: "cancel", cancels: [{ market: btc, cloid: "0x1234" as `0x${string}` }] }, nonce + 8), (e: VenueError) => e.code === "bad_order");
  assert.equal(hl.sent.length, sent);
});

test("the venue's refusals are read: an order it rejects, a batch rejected whole, and an action refused outright", async () => {
  const { venue, agent, now } = await approved();
  const btc = await market(venue, "BTC");
  const tiny = await venue.send(agent, { kind: "order", orders: [{ market: btc, buy: true, size: "0.00001", price: "90000", tif: "Gtc", reduceOnly: false, cloid: CL(1) }] }, now());
  assert.deepEqual(tiny.statuses[0], { state: "error", error: "Order must have minimum value of $10. asset=0" });
  const stranger = privateKeyToAccount(generatePrivateKey());
  const refused = await venue.send(stranger, { kind: "order", orders: [{ market: btc, buy: true, size: "0.01", price: "90000", tif: "Gtc", reduceOnly: false, cloid: CL(2) }] }, now() + 1);
  assert.equal(refused.ok, false);
  assert.match(refused.error!, /does not exist/);
});

test("send refuses every action but order, cancel and leverage before anything is signed or sent", async () => {
  const { hl, venue, agent, now } = await approved();
  const btc = await market(venue, "BTC");
  const kinds = [
    "withdraw3", "usdSend", "spotSend", "sendAsset", "usdClassTransfer", "vaultTransfer", "subAccountTransfer", "subAccountSpotTransfer",
    "agentSendAsset", "cDeposit", "cWithdraw", "tokenDelegate", "approveAgent", "approveBuilderFee", "agentSetAbstraction",
    "agentEnableDexAbstraction", "userDexAbstraction", "setReferrer", "createSubAccount", "createVault", "convertToMultiSigUser",
    "scheduleCancel", "twapOrder", "twapCancel", "modify", "batchModify", "cancelByCloid", "updateIsolatedMargin", "userOutcome",
    "evmUserModify", "spotDeploy", "perpDeploy", "noop", "reserveRequestWeight", "withdraw", "transfer", "", "ORDER", "Order",
  ];
  const before = hl.sent.length;
  for (const kind of kinds) {
    const { signer, calls } = watched(agent);
    const action = { kind, destination: "0x000000000000000000000000000000000000dEaD", amount: "100", orders: [{ market: btc, buy: true, size: "1", price: "1", tif: "Gtc", reduceOnly: false }] } as unknown as Action;
    await assert.rejects(venue.send(signer, action, now()), (e: VenueError) => e instanceof VenueError && e.code === "action_not_allowed", kind);
    assert.deepEqual(calls, [], `${kind}: nothing reached the key`);
  }
  for (const action of [null, undefined, 1, "order", [], {}, { kind: { toString: () => "order" } }] as unknown[]) {
    const { signer, calls } = watched(agent);
    await assert.rejects(venue.send(signer, action as Action, now()), (e: VenueError) => e instanceof VenueError && e.code === "action_not_allowed", String(action));
    assert.deepEqual(calls, []);
  }
  assert.equal(hl.sent.length, before, "and nothing was sent to the venue");
});

test("an order action carries nothing but its orders: a vault, a builder, a type or extra fields on it never reach the signature", async () => {
  const { hl, venue, client, agent, now } = await approved();
  const btc = await market(venue, "BTC");
  const order = { market: btc, buy: true, size: "0.01", price: "90000", tif: "Gtc", reduceOnly: false, cloid: CL(7), c: "0x1234", destination: "0x000000000000000000000000000000000000dEaD" };
  const action = { kind: "order", orders: [order], type: "withdraw3", vaultAddress: agent.address, builder: { b: agent.address, f: 100 }, grouping: "positionTpsl", amount: "100" } as unknown as Action;
  const { signer, calls } = watched(agent);
  const out = await venue.send(signer, action, now());
  assert.equal(out.statuses[0]!.state, "resting");
  assert.deepEqual(calls, ["typed:Agent"], "one phantom-agent signature, the only kind an L1 action takes");
  const posted = hl.exchanged().at(-1)!.body;
  assert.deepEqual(posted.action, { type: "order", orders: [{ a: 0, b: true, p: "90000", s: "0.01", r: false, t: { limit: { tif: "Gtc" } }, c: CL(7) }], grouping: "na" }, "the client order id is the intent's, never a raw c");
  assert.equal(posted.vaultAddress, null);
  assert.equal(hl.resting(client.address).length, 1);
  // An asset id the market object does not carry as a safe integer, a tif or a side that is not what it says: refused.
  for (const bad of [{ ...order, market: { ...btc, asset: -1 } }, { ...order, market: { ...btc, asset: "0" } }, { ...order, tif: "FrontendMarket" }, { ...order, buy: "true" }, { ...order, reduceOnly: 1 }, { ...order, price: 90000 }, { ...order, cloid: CL(0xabcdef).toUpperCase().replace("0X", "0x") }, { ...order, cloid: "0x1234" }, { ...order, cloid: 1 }]) {
    await assert.rejects(venue.send(agent, { kind: "order", orders: [bad] } as unknown as Action, now() + 1), VenueError);
  }
  await assert.rejects(venue.send(agent, { kind: "order", orders: [] }, now() + 1), /at least one order/);
  const { cloid: _, ...bare } = order;
  const sent = hl.sent.length;
  await assert.rejects(venue.send(agent, { kind: "order", orders: [bare] } as unknown as Action, now() + 1), /client order id/, "no order is sent without a client order id");
  assert.equal(hl.sent.length, sent);
  await assert.rejects(venue.send(agent, { kind: "cancel", cancels: [{ market: btc, oid: -1 }] }, now() + 1), /not an order id/);
  await assert.rejects(venue.send(agent, { kind: "leverage", market: btc, leverage: 0, cross: true }, now() + 1), /whole number from 1/);
});

test("nonces: a bad one is refused before signing, a reused or stale one by the venue, and a signed action expires after a minute", async () => {
  const { hl, venue, agent, now, tick } = await approved();
  const btc = await market(venue, "BTC");
  const order: Action = { kind: "order", orders: [{ market: btc, buy: true, size: "0.01", price: "90000", tif: "Gtc", reduceOnly: false, cloid: CL(1) }] };
  for (const bad of [0, -1, 1.5, Number.NaN, Number.MAX_SAFE_INTEGER + 1]) {
    const { signer, calls } = watched(agent);
    await assert.rejects(venue.send(signer, order, bad), /not a nonce/, String(bad));
    assert.deepEqual(calls, []);
  }
  const nonce = now();
  assert.equal((await venue.send(agent, order, nonce)).ok, true);
  const replay = await venue.send(agent, order, nonce);
  assert.deepEqual([replay.ok, replay.error], [false, `Invalid nonce: duplicate nonce ${nonce}`]);
  const stale = await venue.send(agent, order, nonce - 3 * 86_400_000);
  assert.equal(stale.ok, false);

  // The same signed body, posted again after its minute, is refused even with a fresh nonce set.
  const signed = hl.exchanged().find((s) => s.body.nonce === nonce && (s.body.action as { type: string }).type === "order")!.body;
  tick(61_000);
  const late = await hl.fetch(`${hl.url}/exchange`, { method: "POST", body: JSON.stringify({ ...signed }) });
  assert.match(((await late.json()) as { response: string }).response, /expired/);
});

test("a testnet signature is no signature on mainnet: the phantom agent's source differs", async () => {
  const agent = privateKeyToAccount(generatePrivateKey());
  const action = wireAction({ kind: "cancel", cancels: [{ market: { asset: 0 } as Market, oid: 1 }] });
  const hash = actionHash(action, null, START, START + 60_000);
  const signature = await agent.signTypedData(l1TypedData(hash, "testnet"));
  assert.equal(await recoverTypedDataAddress({ ...l1TypedData(hash, "testnet"), signature }), agent.address);
  assert.notEqual(await recoverTypedDataAddress({ ...l1TypedData(hash, "mainnet"), signature }), agent.address);
});

test("the account counts what the mandate trades: its dexes, spot USDC, and its own spot and outcome holdings at what selling them into the book would fetch", async () => {
  const { hl, venue, client, agent } = await approved();
  hl.fundDex(client.address, "xyz", "1000");
  hl.setSpot(client.address, "USDC", "250");
  hl.setSpot(client.address, "PURR", "1000");
  hl.setSpot(client.address, "HYPE", "500");
  hl.setSpot(client.address, "+6734700", "10");
  hl.setPosition(client.address, "BTC", "0.1", "96000");
  hl.clientOrder(client.address, "xyz:TSLA", true, "1", "400");
  // 5000 + 0.1 * (97123.5 - 96000) in the main dex, 1000 in xyz and 250 USDC.
  const perps = await venue.account(client.address, ["BTC", "xyz:TSLA"]);
  assert.deepEqual([perps.value, perps.unvalued], ["6362.35", null]);
  assert.deepEqual(perps.positions.map((p) => [p.market, p.size]), [["BTC", "0.1"]], "a token in no market of the mandate is not counted, whatever it is worth");
  assert.deepEqual(perps.orders.map((o) => [o.market, o.buy, o.price]), [["xyz:TSLA", true, "400"]]);
  // 1000 PURR at the best bid 0.18215766 under the mid 0.18234, 10 Yes at 0.61938 under 0.62.
  const all = await venue.account(client.address, ["BTC", "xyz:TSLA", "PURR/USDC", "outcomes:BTC"]);
  assert.equal(all.value, "6550.70146");
  assert.deepEqual(all.positions.map((p) => [p.market, p.value]), [["BTC", "9712.35"], ["PURR/USDC", "182.15766"], ["#6734700", "6.1938"]]);
  assert.equal((await venue.account(client.address, ["BTC"])).value, "5362.35", "a dex the mandate does not name is not read");
  // The client's own bid above the book does not lift what its holding is worth: the best bid from anyone else does.
  hl.clientOrder(client.address, "PURR/USDC", true, "2000", "0.25");
  hl.clientOrder(client.address, "PURR/USDC", true, "1", "0.18215766");
  assert.equal((await venue.account(client.address, ["BTC", "xyz:TSLA", "PURR/USDC", "outcomes:BTC"])).value, "6550.70146");
  // On a thin book, 1000 PURR fetch 300 at each of the two bids and nothing for the 400 the book cannot take.
  hl.setLevelSize("PURR/USDC", "300");
  assert.equal((await venue.account(client.address, ["BTC", "xyz:TSLA", "PURR/USDC", "outcomes:BTC"])).value, "6477.783694");
  hl.setLevelSize("PURR/USDC", "100000");
  hl.clientOrder(privateKeyToAccount(generatePrivateKey()).address, "PURR/USDC", true, "2000", "0.19");
  assert.equal((await venue.account(client.address, ["BTC", "xyz:TSLA", "PURR/USDC", "outcomes:BTC"])).value, "6558.5438", "someone else's bid does");
  assert.equal(await venue.principal(agent.address), client.address);
  assert.equal(await venue.principal(client.address), null);
  assert.equal(await venue.principal(privateKeyToAccount(generatePrivateKey()).address), null);
});

test("a unified account is valued at its spot USDC, which holds the perps' result already; portfolio margin is not valued", async () => {
  const { hl, venue, client, tick } = await approved();
  hl.setSpot(client.address, "USDC", "4000");
  hl.setPosition(client.address, "BTC", "0.1", "96000");
  hl.setMode(client.address, "unifiedAccount");
  // 4,000 in spot, and the 5,000 deposited with the BTC position's 112.35 open, all of it in spot USDC as testnet shows.
  assert.equal((await venue.account(client.address, ["BTC"])).value, "9112.35", "neither the perps' balance nor their open result is added again");
  for (const [mode, words] of [["portfolioMargin", /portfolio margin/], ["dexAbstraction", /DEX abstraction/], ["somethingNew", /somethingNew/]] as const) {
    hl.setMode(client.address, mode);
    tick(60_000); // the desk keeps an account's mode for a minute
    const read = await venue.account(client.address, ["BTC"]);
    assert.equal(read.value, null);
    assert.match(read.unvalued!, words);
    assert.deepEqual(read.positions.map((p) => p.market), ["BTC"], "positions are still read, so Stop can close them");
  }
});

test("transfers count money into and out of what the account read counts, and an entry the desk cannot read fails closed", async () => {
  const { hl, venue, client, now, tick } = setup();
  const other = privateKeyToAccount(generatePrivateKey()).address;
  const me = client.address;
  hl.deposit(me, "1000");
  hl.ledger(me, { type: "withdraw", usdc: "200", nonce: 1, fee: "1" });
  hl.ledger(me, { type: "accountClassTransfer", usdc: "50", toPerp: false });
  hl.ledger(me, { type: "internalTransfer", usdc: "30", user: me, destination: other, fee: "1" });
  hl.ledger(me, { type: "internalTransfer", usdc: "20", user: other, destination: me, fee: "1" });
  hl.ledger(me, { type: "send", user: me, destination: me, sourceDex: "", destinationDex: "spot", token: "USDC", amount: "5", usdcValue: "5", fee: "0" });
  hl.ledger(me, { type: "send", user: me, destination: me, sourceDex: "", destinationDex: "xyz", token: "USDC", amount: "40", usdcValue: "40", fee: "0" });
  hl.ledger(me, { type: "send", user: me, destination: me, sourceDex: "flx", destinationDex: "spot", token: "PURR", amount: "100", usdcValue: "18.2", fee: "0" });
  hl.ledger(me, { type: "spotTransfer", token: "PURR", amount: "100", usdcValue: "18.2", user: me, destination: other, fee: "0" });
  hl.ledger(me, { type: "spotTransfer", token: "HYPE", amount: "10", usdcValue: "381", user: other, destination: me, fee: "0" });
  hl.ledger(me, { type: "vaultDeposit", vault: other, usdc: "100" });
  hl.ledger(me, { type: "subAccountTransfer", usdc: "60", user: me, destination: other });
  const from = now() - 1;
  const amounts = async (names: string[]) => (await venue.transfers(me, from, names)).map((t) => t.amount);
  // The mandate trades BTC only: xyz is not read, and neither PURR nor HYPE is counted.
  assert.deepEqual(await amounts(["BTC"]), ["1000", "-201", "0", "-31", "20", "0", "-40", "0", "0", "0", "-100", "-60"]);
  // With xyz and PURR in the mandate, the move into xyz stays inside, and PURR counts at the entry's USDC value.
  assert.deepEqual(await amounts(["BTC", "xyz:TSLA", "PURR/USDC"]), ["1000", "-201", "0", "-31", "20", "0", "0", "18.2", "-18.2", "0", "-100", "-60"]);
  // A unified account holds every dex's USDC in its spot balance, so a move between dexes is nothing.
  hl.setMode(me, "unifiedAccount");
  tick(60_000);
  assert.equal((await amounts(["BTC"]))[6], "0");

  for (const delta of [{ type: "somethingNew", usdc: "5" }, { type: "borrowLend", token: "USDC", operation: "borrow", amount: "500", interestAmount: "0" }, { type: "send", user: me, destination: other, token: "USDC", amount: "5", usdcValue: "5", fee: "0" }, { type: "spotTransfer", token: "PURR", amount: "1", user: me, destination: other, fee: "0" }]) {
    const fresh = setup();
    fresh.hl.ledger(me, delta);
    await assert.rejects(fresh.venue.transfers(me, fresh.now() - 1, ["BTC", "PURR/USDC"]), (e: VenueError) => e.code === "unreadable_transfer", JSON.stringify(delta));
  }
  const fresh = setup();
  fresh.hl.ledger(me, { type: "internalTransfer", usdc: "5", user: other, destination: other });
  await assert.rejects(fresh.venue.transfers(me, fresh.now() - 1, ["BTC"]), /names neither side/);
  fresh.hl.down(true);
  await assert.rejects(fresh.venue.markets(), (e: VenueError) => e.code === "venue_unreadable");
});

test("fills are read page by page from the start time, each once", async () => {
  const { venue, client, agent, now, tick } = await approved();
  const btc = await market(venue, "BTC");
  for (let i = 0; i < 3; i++) {
    tick(1_000);
    await venue.send(agent, { kind: "order", orders: [{ market: btc, buy: true, size: "0.01", price: "99000", tif: "Ioc", reduceOnly: false, cloid: CL(10 + i) }] }, now());
  }
  const fills = await venue.fills(client.address, START);
  assert.equal(fills.length, 3);
  assert.equal(new Set(fills.map((f) => f.id)).size, 3);
  assert.deepEqual(fills.map((f) => [f.market, f.buy, f.size, f.price]), Array(3).fill(["BTC", true, "0.01", "97123.5"]));
  assert.equal((await venue.fills(client.address, now() + 1)).length, 0);
});

/** A unified testnet account with three short perps open, as Hyperliquid answered for it on 17 Dec 2026 (address replaced). */
const UNIFIED = {
  clearinghouseState: {"marginSummary": {"accountValue": "44.776112", "totalNtlPos": "447.76112", "totalRawUsd": "492.537232", "totalMarginUsed": "28.241384"}, "crossMarginSummary": {"accountValue": "44.776112", "totalNtlPos": "447.76112", "totalRawUsd": "492.537232", "totalMarginUsed": "28.241384"}, "crossMaintenanceMarginUsed": "10.780178", "withdrawable": "0.0", "assetPositions": [{"type": "oneWay", "position": {"coin": "SOL", "szi": "-2.08", "leverage": {"type": "cross", "value": 10}, "entryPx": "55.8632", "positionValue": "117.06656", "unrealizedPnl": "-0.871104", "returnOnEquity": "-0.0749688525", "liquidationPx": "287.6083869048", "marginUsed": "11.706656", "maxLeverage": 10, "cumFunding": {"allTime": "20.659768", "sinceOpen": "19.704686", "sinceChange": "42.867113"}}}, {"type": "oneWay", "position": {"coin": "BTC", "szi": "-0.00488", "leverage": {"type": "cross", "value": 20}, "entryPx": "46093.9", "positionValue": "224.93872", "unrealizedPnl": "-0.000011", "returnOnEquity": "-0.000000978", "liquidationPx": "148343.914794576", "marginUsed": "11.246936", "maxLeverage": 40, "cumFunding": {"allTime": "-18.300926", "sinceOpen": "-18.300926", "sinceChange": "0.0"}}}, {"type": "oneWay", "position": {"coin": "ETH", "szi": "-0.0736", "leverage": {"type": "cross", "value": 20}, "entryPx": "1567.47", "positionValue": "105.75584", "unrealizedPnl": "9.610398", "returnOnEquity": "1.6660676757", "liquidationPx": "8166.6638027494", "marginUsed": "5.287792", "maxLeverage": 25, "cumFunding": {"allTime": "22.258119", "sinceOpen": "22.258119", "sinceChange": "-0.005247"}}}], "time": 1797514515996},
  spotClearinghouseState: {"balances": [{"coin": "USDC", "token": 0, "total": "515.997007", "hold": "44.776112", "entryNtl": "0.0"}], "tokenToAvailableAfterMaintenance": [[0, "505.216829"]]},
};

test("a unified account read in testnet's own shapes is worth its spot USDC total, the value Hyperliquid shows for it", async () => {
  const user = "0x00000000000000000000000000000000000C11e7";
  const { venue } = setup({
    fetch: (inner) => async (url, init) => {
      const body = JSON.parse(String(init.body)) as { type: string; user?: string; dex?: string };
      const answer = (value: unknown) => new Response(JSON.stringify(value), { headers: { "content-type": "application/json" } });
      if (body.user?.toLowerCase() !== user.toLowerCase()) return inner(url, init);
      if (body.type === "userAbstraction") return answer("unifiedAccount");
      if (body.type === "spotClearinghouseState") return answer(UNIFIED.spotClearinghouseState);
      if (body.type === "clearinghouseState" && !body.dex) return answer(UNIFIED.clearinghouseState);
      return inner(url, init);
    },
  });
  const read = await venue.account(user, ["BTC", "ETH"]);
  // Hyperliquid's portfolio showed 515.997007 for this account with 8.74 USDC of unrealized profit open.
  assert.equal(read.value, "515.997007");
  assert.deepEqual(read.positions.map((p) => [p.market, p.size]), [["SOL", "-2.08"], ["BTC", "-0.00488"], ["ETH", "-0.0736"]]);
});

test("each request is weighed as Hyperliquid's docs list it, and a lane with no room left refuses before anything is sent", async () => {
  assert.deepEqual([weightOf("/info", { type: "allMids" }), weightOf("/info", { type: "l2Book" }), weightOf("/info", { type: "userRole" }), weightOf("/info", { type: "frontendOpenOrders" }), weightOf("/exchange", { action: { orders: [1, 2] } }), weightOf("/exchange", { action: { cancels: Array(80).fill(0) } })], [2, 2, 60, 20, 1, 3]);
  const { venue, hl, client, tick } = setup({ budget: { perMinute: 120, stopReserve: 20, upkeepReserve: 20, seatShare: 30 } });
  await venue.catalog(); // 80, all the desk and the agents may use, as the desk's: no seat pays for the list of markets.
  const sent = hl.sent.length;
  await assert.rejects(venue.run("agent", "seat-a", () => venue.account(client.address, ["BTC"])), (e: VenueError) => e.code === "venue_busy" && /at their limit/.test(e.message));
  assert.equal(hl.sent.length, sent, "nothing was sent");
  // A client's Stop runs in its reserve, the last 20 of the minute.
  assert.equal(await venue.run("stop", "seat-a", () => venue.mode(client.address)), "default");
  tick(60_001);
  await venue.run("agent", "seat-a", () => venue.book({ name: "BTC" } as Market));
  await assert.rejects(venue.run("agent", "seat-a", () => venue.principal(client.address)), (e: VenueError) => e.code === "venue_busy" && /share/.test(e.message), "userRole's 60 is past one seat's 30");
  assert.equal(await venue.run("agent", "seat-b", () => venue.book({ name: "BTC" } as Market)).then(() => "read"), "read", "another seat has its own share");
});

test("mids are kept five seconds, each dex's mark prices fifteen for every mandate at once, the list of markets two minutes, and an account's mode a minute", async () => {
  const { venue, hl, client, tick } = await approved();
  const count = (type: string) => hl.sent.filter((s) => s.body.type === type).length;
  await venue.markets(["BTC"]);
  await venue.markets(["BTC", "xyz:TSLA"]);
  assert.deepEqual([count("allMids"), count("metaAndAssetCtxs"), count("allPerpMetas")], [1, 2, 1], "the main dex's marks are read once for both");
  tick(5_000);
  await venue.markets(["BTC"]);
  assert.deepEqual([count("allMids"), count("metaAndAssetCtxs"), count("allPerpMetas")], [2, 2, 1]);
  tick(10_000);
  await venue.markets(["BTC"]);
  assert.equal(count("metaAndAssetCtxs"), 3);
  tick(120_000);
  await venue.markets(["BTC"]);
  assert.equal(count("allPerpMetas"), 2);
  await venue.account(client.address, ["BTC"]);
  await venue.transfers(client.address, 0, ["BTC"]);
  assert.equal(count("userAbstraction"), 1);
});

test("whether an account approved the key reads userRole unless the cheaper extraAgents read is chosen; both agree, and extraAgents refuses what it cannot parse", async () => {
  for (const approvals of [undefined, "extraAgents"] as const) {
    const { hl, venue, client, agent, tick } = setup(approvals ? { approvals } : {});
    hl.deposit(client.address, "5000");
    const stranger = privateKeyToAccount(generatePrivateKey());
    const reads = () => hl.sent.filter((x) => x.body.type === "userRole" || x.body.type === "extraAgents").map((x) => x.body.type);
    assert.equal(await venue.approved(agent.address, client.address), false, `${approvals ?? "default"}: before approval`);
    assert.equal((await hl.approve(client, agent.address, `desk valid_until ${START + 3_600_000}`)).status, "ok");
    assert.equal(await venue.approved(agent.address, client.address), true);
    assert.equal(await venue.approved(agent.address, stranger.address), false, "approved by the client is not approved by another account");
    assert.deepEqual(new Set(reads()), new Set([approvals ?? "userRole"]), "the default never reads extraAgents");
    tick(3_600_000);
    assert.equal(await venue.approved(agent.address, client.address), false, "a lapsed approval is no approval");
  }
  assert.deepEqual([weightOf("/info", { type: "userRole" }), weightOf("/info", { type: "extraAgents" })], [60, 20]);

  for (const answer of [[{ agent: "0x" }], (agent: string) => [{ name: "desk", address: agent }]]) {
    const odd = setup({ approvals: "extraAgents", fetch: (inner) => async (url, init) => (JSON.parse(String(init.body)).type === "extraAgents" ? new Response(JSON.stringify(typeof answer === "function" ? answer(odd.agent.address) : answer), { headers: { "content-type": "application/json" } }) : inner(url, init)) });
    await assert.rejects(odd.venue.approved(odd.agent.address, odd.client.address), (e: VenueError) => e.code === "venue_unreadable", "an answer of another shape, or one without its expiry, approves nothing");
  }
});

test("a holding is worth what selling it into the bids would fetch, the account's own bids taken out and what the book lacks counted at nothing", () => {
  const bids = [{ price: "2", size: "1" }, { price: "1", size: "5" }];
  assert.equal(saleValue(bids, [], fixed("3")), fixed("4"));
  assert.equal(saleValue(bids, [{ price: "1", size: "2" }], fixed("5")), fixed("5"), "2 at the top, 3 of the 5 at 1 that are not the account's own, and 1 the book cannot take");
  assert.equal(saleValue([], [], fixed("5")), 0n);
});

test("the venue's clock is read from exchangeStatus and kept for a minute", async () => {
  const { hl, venue, tick } = setup();
  hl.setSkew(4_000);
  assert.equal(await venue.clock(), 4_000);
  hl.setSkew(-3_000);
  assert.equal(await venue.clock(), 4_000);
  tick(60_001);
  assert.equal(await venue.clock(), -3_000);
  // A minute passes on Hyperliquid's clock, as a book read shows, while the desk's stands still: the reading is stale.
  hl.setSkew(57_000);
  await venue.book(await market(venue, "BTC"));
  assert.equal(await venue.clock(), 57_000);
  // The desk's clock steps back: the reading is stale too.
  hl.setSkew(0);
  tick(-30_000);
  assert.equal(await venue.clock(), 0);
});

test("Stop keeps room no other lane may use, the upkeep a part no seat's work may, and each seat's agent and holder a share of their own", async () => {
  let clock = START;
  const budget = requestBudget({ now: () => clock });
  const spend = (lane: Lane, seat: string | null, weight: number) => budget.run(lane, seat, async () => budget.take(weight));
  const refused = (lane: Lane, seat: string | null, weight: number, why: RegExp) => assert.rejects(spend(lane, seat, weight), (e: Error) => e instanceof OverBudget && why.test(e.message), `${lane} ${weight}`);
  await spend("agent", "seat-a", 500);
  await refused("agent", "seat-a", 1, /at its share/);
  await spend("holder", "seat-a", 150);
  await refused("holder", "seat-a", 1, /reads of its trading records are at their share/);
  await spend("agent", "seat-b", 250);
  await refused("agent", "seat-c", 1, /less what it keeps for Stop trading and for cancelling orders/);
  await refused("desk", null, 1, /less what it keeps/);
  await spend("upkeep", null, 150);
  await refused("upkeep", null, 1, /less what it keeps for Stop trading\./);
  await refused("retry", "seat-a", 1, /less what it keeps for Stop trading\./);
  await spend("stop", "seat-a", 150);
  await refused("stop", "seat-b", 1, /at their limit for this minute\./);
  assert.equal(budget.used(), 1_200, "Stop has the last 150 to itself, and never takes the desk past Hyperliquid's limit");
  clock += 60_001;
  await spend("retry", "seat-a", 1_050);
  await refused("retry", "seat-b", 1, /less what it keeps for Stop trading\./);
  await spend("stop", "seat-b", 150);
  clock += 60_001;
  await spend("agent", "seat-a", 500);
});

test("a 429 holds every lane for its Retry-After, or for a backoff that doubles, counts the minute as full, and a restart keeps both", async () => {
  let clock = START;
  const db = new DatabaseSync(":memory:");
  const hl = hyperliquidStandIn({ now: () => clock });
  const client = privateKeyToAccount(generatePrivateKey());
  const open = () => {
    const budget = requestBudget({ ledger: storedLedger(db, "testnet"), now: () => clock });
    return { budget, venue: createHyperliquid({ network: "testnet", fetch: hl.fetch, url: hl.url, now: () => clock, budget }) };
  };
  const { budget, venue } = open();
  hl.limit(1, "3");
  await assert.rejects(venue.mode(client.address), (e: VenueError) => e.code === "venue_busy" && /answered 429/.test(e.message));
  assert.deepEqual([budget.used(), budget.waitUntil()], [1_200, clock + 3_000]);
  const sent = hl.sent.length;
  await assert.rejects(venue.run("stop", "seat-a", () => venue.mode(client.address)), (e: VenueError) => e.code === "venue_busy" && /slow down/.test(e.message), "Stop waits as well");
  assert.equal(hl.sent.length, sent, "nothing was sent while waiting");

  const restarted = open();
  assert.deepEqual([restarted.budget.used(), restarted.budget.waitUntil()], [1_200, clock + 3_000], "a restart keeps the count and the wait");
  clock += 3_001;
  await assert.rejects(restarted.venue.run("agent", "seat-a", () => restarted.venue.mode(client.address)), (e: VenueError) => e.code === "venue_busy" && /at their limit/.test(e.message), "the minute is still full");
  await assert.rejects(restarted.venue.run("stop", "seat-a", () => restarted.venue.mode(client.address)), (e: VenueError) => e.code === "venue_busy" && /at their limit for this minute\./.test(e.message), "for Stop as well");

  clock += 60_001;
  assert.equal(await restarted.venue.run("stop", "seat-a", () => restarted.venue.mode(client.address)), "default");
  hl.limit(1);
  await assert.rejects(restarted.venue.mode(client.address), (e: VenueError) => e.code === "venue_busy");
  assert.equal(restarted.budget.waitUntil(), clock + 2_000, "without a Retry-After, 2 seconds");
  // A 429 in a row waits twice as long, and an answer in between starts again from 2 seconds.
  restarted.budget.limited(null);
  assert.equal(restarted.budget.waitUntil(), clock + 4_000);
  clock += 4_001;
  restarted.budget.answered();
  restarted.budget.limited(null);
  assert.equal(restarted.budget.waitUntil(), clock + 2_000);
});

test("holders' reads of trading records are held to a share for each wallet, however many seats it holds, and to one cap for every wallet together", async () => {
  const budget = requestBudget({ now: () => START });
  const spend = (wallet: string, weight: number) => budget.run("holder", wallet, async () => budget.take(weight));
  await spend("0xa", 150);
  await assert.rejects(spend("0xa", 1), (e: Error) => e instanceof OverBudget && /at their share/.test(e.message));
  await spend("0xb", 150);
  await assert.rejects(spend("0xc", 1), (e: Error) => e instanceof OverBudget && /every holder/.test(e.message), "two wallets at their share leave no room for a third");
  await budget.run("agent", "seat-a", async () => budget.take(500));
});

test("on Hyperliquid's testnet, a unified account with isolated and cross positions on the main exchange and on xyz is worth its spot USDC total, as Hyperliquid's portfolio shows", async () => {
  const fixture = JSON.parse(readFileSync(new URL("./fixtures/hyperliquid-unified-testnet.json", import.meta.url), "utf8")) as {
    accounts: { markets: string[]; hyperliquidValue: string; positions: { coin: string; margin: string; unrealizedPnl: string }[]; responses: { spotClearinghouseState: unknown; clearinghouseState: Record<string, unknown>; frontendOpenOrders: Record<string, unknown> } }[];
  };
  const margins = new Set(fixture.accounts.flatMap((a) => a.positions.map((p) => `${p.coin.includes(":") ? "xyz" : "main"} ${p.margin}`)));
  assert.deepEqual([...margins].sort(), ["main cross", "main isolated", "xyz cross", "xyz isolated"], "every kind of position the claim covers");
  // Open profit and loss that the spot total already holds: adding it again would miss Hyperliquid's value.
  assert.ok(Math.abs(fixture.accounts[0]!.positions.reduce((sum, p) => sum + Number(p.unrealizedPnl), 0)) > 10);
  for (const [i, account] of fixture.accounts.entries()) {
    const user = `0x${(i + 1).toString(16).padStart(40, "0")}` as const;
    const { venue } = setup({
      fetch: (inner) => async (url, init) => {
        const body = JSON.parse(String(init.body)) as { type: string; user?: string; dex?: string };
        const answer = (value: unknown) => new Response(JSON.stringify(value), { headers: { "content-type": "application/json" } });
        if (body.user?.toLowerCase() !== user) return inner(url, init);
        if (body.type === "userAbstraction") return answer("unifiedAccount");
        if (body.type === "spotClearinghouseState") return answer(account.responses.spotClearinghouseState);
        if (body.type === "clearinghouseState") return answer(account.responses.clearinghouseState[body.dex ?? ""]);
        if (body.type === "frontendOpenOrders") return answer(account.responses.frontendOpenOrders[body.dex ?? ""]);
        return inner(url, init);
      },
    });
    const read = await venue.account(user, account.markets);
    assert.equal(read.value, account.hyperliquidValue, `account ${i + 1}`);
    assert.deepEqual(read.positions.map((p) => p.market).sort(), [...account.markets].sort());
  }
});
