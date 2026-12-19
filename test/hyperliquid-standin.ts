import { getAddress, recoverTypedDataAddress, zeroAddress, type Address, type Hex, type LocalAccount } from "viem";
import { fixed, ONE, text } from "../src/trading/decimal.ts";
import type { Network } from "../src/trading/mandate.ts";
import { actionHash, approveAgentAction, approveAgentTypedData, l1TypedData } from "../src/trading/hyperliquid/signing.ts";
import type { Packable } from "../src/trading/hyperliquid/msgpack.ts";

/**
 * A stand-in for Hyperliquid's /info and /exchange, in the request and response shapes of its API docs and Python SDK.
 * It recovers the signer of every action from its signature, maps an approved API wallet to the account that approved
 * it, keeps each signer's nonces as Hyperliquid does (the 100 highest, each used once, within two days back and one
 * ahead), honours expiresAfter, and fills or rests orders against marks the test sets.
 *
 * The L1 hash it recovers against is the desk's own `actionHash`; the SDK's vectors in test/hyperliquid.test.ts are what
 * hold that function to Hyperliquid's bytes. How the real venue answers an API wallet that signs a user-signed action,
 * such as withdraw3, is modelled from the SDK's agent example: the signature is read as the API wallet's own, and its own
 * account is empty.
 */

const DAY = 86_400_000;

/** User-signed actions and their EIP-712 fields, as the SDK's signing.py lists them. */
export const USER_SIGNED: Record<string, { primaryType: string; fields: { name: string; type: string }[] }> = {
  withdraw3: { primaryType: "HyperliquidTransaction:Withdraw", fields: [{ name: "hyperliquidChain", type: "string" }, { name: "destination", type: "string" }, { name: "amount", type: "string" }, { name: "time", type: "uint64" }] },
  usdSend: { primaryType: "HyperliquidTransaction:UsdSend", fields: [{ name: "hyperliquidChain", type: "string" }, { name: "destination", type: "string" }, { name: "amount", type: "string" }, { name: "time", type: "uint64" }] },
  spotSend: { primaryType: "HyperliquidTransaction:SpotSend", fields: [{ name: "hyperliquidChain", type: "string" }, { name: "destination", type: "string" }, { name: "token", type: "string" }, { name: "amount", type: "string" }, { name: "time", type: "uint64" }] },
  usdClassTransfer: { primaryType: "HyperliquidTransaction:UsdClassTransfer", fields: [{ name: "hyperliquidChain", type: "string" }, { name: "amount", type: "string" }, { name: "toPerp", type: "bool" }, { name: "nonce", type: "uint64" }] },
  sendAsset: { primaryType: "HyperliquidTransaction:SendAsset", fields: [{ name: "hyperliquidChain", type: "string" }, { name: "destination", type: "string" }, { name: "sourceDex", type: "string" }, { name: "destinationDex", type: "string" }, { name: "token", type: "string" }, { name: "amount", type: "string" }, { name: "fromSubAccount", type: "string" }, { name: "nonce", type: "uint64" }] },
  approveAgent: { primaryType: "HyperliquidTransaction:ApproveAgent", fields: [{ name: "hyperliquidChain", type: "string" }, { name: "agentAddress", type: "address" }, { name: "agentName", type: "string" }, { name: "nonce", type: "uint64" }] },
  approveBuilderFee: { primaryType: "HyperliquidTransaction:ApproveBuilderFee", fields: [{ name: "hyperliquidChain", type: "string" }, { name: "maxFeeRate", type: "string" }, { name: "builder", type: "address" }, { name: "nonce", type: "uint64" }] },
  tokenDelegate: { primaryType: "HyperliquidTransaction:TokenDelegate", fields: [{ name: "hyperliquidChain", type: "string" }, { name: "validator", type: "address" }, { name: "wei", type: "uint64" }, { name: "isUndelegate", type: "bool" }, { name: "nonce", type: "uint64" }] },
};

export interface PerpSpec { name: string; szDecimals: number; maxLeverage: number; onlyIsolated?: boolean; isDelisted?: boolean }
export interface DexSpec { name: string; collateralToken: number; universe: PerpSpec[] }
export interface OutcomeSpec { outcome: number; name: string; description: string; sides: [string, string]; quoteToken?: string; venue?: string }

interface Position { szi: bigint; entry: bigint }
interface Resting { user: string; coin: string; asset: number; oid: number; buy: boolean; sz: bigint; px: bigint; reduceOnly: boolean; tif: string; at: number; cloid: string | null }
interface FillRow { coin: string; px: string; sz: string; side: "A" | "B"; time: number; startPosition: string; dir: string; closedPnl: string; hash: Hex; oid: number; crossed: boolean; fee: string; tid: number; feeToken: string; cloid?: string }
interface Account {
  /** USDC in each perp dex, "" the main one. */
  perp: Map<string, bigint>;
  positions: Map<string, Position>;
  /** Spot balances by token name; an outcome side's tokens by "+<encoding>". */
  spot: Map<string, bigint>;
  leverage: Map<number, { value: number; cross: boolean }>;
  fills: FillRow[];
  ledger: { time: number; hash: Hex; delta: Record<string, unknown> }[];
}

export interface Sent {
  path: "/info" | "/exchange";
  body: Record<string, unknown>;
}

export function hyperliquidStandIn({
  network = "testnet",
  now = () => Date.now(),
  perps = [
    { name: "BTC", szDecimals: 5, maxLeverage: 40 },
    { name: "OLD", szDecimals: 0, maxLeverage: 3, isDelisted: true },
    { name: "ETH", szDecimals: 4, maxLeverage: 25 },
  ],
  dexes = [
    { name: "xyz", collateralToken: 0, universe: [{ name: "xyz:NVDA", szDecimals: 3, maxLeverage: 10 }, { name: "xyz:TSLA", szDecimals: 3, maxLeverage: 10, onlyIsolated: true }] },
    { name: "flx", collateralToken: 1, universe: [{ name: "flx:GOLD", szDecimals: 2, maxLeverage: 5 }] },
  ],
  outcomes = [{ outcome: 673470, name: "BTC daily", description: "class:priceBinary|underlying:BTC|expiry:20261218-0600|targetPrice:97000", sides: ["Yes", "No"] }],
  // Hyperliquid's docs do not say whether allMids lists outcome sides; off, the desk has to read their books.
  outcomeMids = true,
}: { network?: Network; now?: () => number; perps?: PerpSpec[]; dexes?: DexSpec[]; outcomes?: OutcomeSpec[]; outcomeMids?: boolean } = {}) {
  const tokens = [{ name: "USDC", szDecimals: 8, index: 0 }, { name: "PURR", szDecimals: 0, index: 1 }, { name: "HYPE", szDecimals: 2, index: 150 }];
  const pairs = [{ name: "PURR/USDC", tokens: [1, 0] as [number, number], index: 0 }, { name: "@107", tokens: [150, 0] as [number, number], index: 107 }];
  // Each market's mid, which orders fill at. A perp's mark price is its mid unless a test sets it apart.
  const marks = new Map<string, string>([["BTC", "97123.5"], ["ETH", "3456.78"], ["xyz:NVDA", "181.25"], ["xyz:TSLA", "431.17"], ["flx:GOLD", "2650.4"], ["PURR/USDC", "0.18234"], ["@107", "38.123"]]);
  const markPxs = new Map<string, string>();
  /** How much an immediate order fills in a market, where a test sets it; the rest is cancelled, as with a thin book. */
  const depths = new Map<string, bigint>();
  /** Each book level's size where a test sets it; otherwise about $10,000 a level, and at least 1.5. */
  const levelSizes = new Map<string, bigint>();
  /** Each account's mode, as userAbstraction names it; "default" keeps perp and spot balances apart. */
  const modes = new Map<string, string>();
  for (const o of outcomes) {
    marks.set(`#${10 * o.outcome}`, "0.62");
    marks.set(`#${10 * o.outcome + 1}`, "0.38");
  }

  /** Every market by asset id, with its coin as /info names it. */
  const assets = new Map<number, { coin: string; kind: "perp" | "spot" | "outcome"; dex: string; szDecimals: number; maxLeverage: number; token?: string }>();
  perps.forEach((p, i) => assets.set(i, { coin: p.name, kind: "perp", dex: "", szDecimals: p.szDecimals, maxLeverage: p.maxLeverage }));
  dexes.forEach((d, n) => d.universe.forEach((p, i) => assets.set(100_000 + (n + 1) * 10_000 + i, { coin: p.name, kind: "perp", dex: d.name, szDecimals: p.szDecimals, maxLeverage: p.maxLeverage })));
  for (const pair of pairs) {
    const token = tokens.find((t) => t.index === pair.tokens[0])!;
    assets.set(10_000 + pair.index, { coin: pair.name, kind: "spot", dex: "", szDecimals: token.szDecimals, maxLeverage: 1, token: token.name });
  }
  for (const o of outcomes) for (const side of [0, 1]) assets.set(100_000_000 + 10 * o.outcome + side, { coin: `#${10 * o.outcome + side}`, kind: "outcome", dex: "", szDecimals: 0, maxLeverage: 1, token: `+${10 * o.outcome + side}` });

  const accounts = new Map<string, Account>();
  const agents = new Map<string, { user: string; name: string; validUntil: number | null }>();
  // An approval named "<name> valid_until <ms>" lapses then, as Hyperliquid's API page sets it.
  const agentOf = (address: string) => {
    const agent = agents.get(address.toLowerCase());
    return agent && (agent.validUntil === null || now() < agent.validUntil) ? agent : undefined;
  };
  const nonces = new Map<string, number[]>();
  const resting: Resting[] = [];
  const sent: Sent[] = [];
  let oid = 1_000;
  let tid = 1;
  let down = false;
  /** How far the venue's clock is ahead of the desk's: its time is the desk's plus this. */
  let skew = 0;
  /** Requests still to answer with 429, and the Retry-After they carry. */
  let limited = { left: 0, retryAfter: null as string | null };
  const venueNow = () => now() + skew;
  const hashOf = (n: number) => `0x${n.toString(16).padStart(64, "0")}` as Hex;

  const accountOf = (user: string): Account => {
    const key = user.toLowerCase();
    let a = accounts.get(key);
    if (!a) {
      a = { perp: new Map([["", 0n]]), positions: new Map(), spot: new Map(), leverage: new Map(), fills: [], ledger: [] };
      accounts.set(key, a);
    }
    return a;
  };
  const exists = (user: string) => accounts.has(user.toLowerCase());

  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  const err = (response: string) => ({ status: "err", response });

  function info(body: Record<string, unknown>): unknown {
    const user = typeof body.user === "string" ? body.user : "";
    const dex = typeof body.dex === "string" ? body.dex : "";
    switch (body.type) {
      case "meta": {
        if (!dex) return { universe: perps.map((p) => ({ ...p })), marginTables: [], collateralToken: 0 };
        const d = dexes.find((x) => x.name === dex);
        return d ? { universe: d.universe.map((p) => ({ ...p })), marginTables: [], collateralToken: d.collateralToken } : null;
      }
      case "allPerpMetas":
        return [{ universe: perps.map((p) => ({ ...p })), marginTables: [], collateralToken: 0 }, ...dexes.map((d) => ({ universe: d.universe.map((p) => ({ ...p })), marginTables: [], collateralToken: d.collateralToken }))];
      case "perpDexs":
        return [null, ...dexes.map((d) => ({ name: d.name, fullName: `${d.name} dex`, deployer: zeroAddress, oracleUpdater: null }))];
      case "spotMeta":
        return { tokens: tokens.map((t) => ({ ...t, weiDecimals: 8, tokenId: hashOf(t.index).slice(0, 34), isCanonical: true, evmContract: null, fullName: null })), universe: pairs.map((p) => ({ ...p, isCanonical: true })) };
      case "outcomeMeta":
        return { outcomes: outcomes.map((o) => ({ outcome: o.outcome, name: o.name, description: o.description, sideSpecs: o.sides.map((name) => ({ name })), quoteToken: o.quoteToken ?? "USDC", ...(o.venue ? { venue: o.venue, deployerFeeScale: "1.0" } : {}) })), questions: [], deployers: [] };
      case "metaAndAssetCtxs": {
        const universe = dex ? dexes.find((x) => x.name === dex)?.universe : perps;
        if (!universe) return null;
        return [{ universe: universe.map((p) => ({ ...p })), marginTables: [] }, universe.map((p) => ({ funding: "0.0", openInterest: "0.0", prevDayPx: "0.0", dayNtlVlm: "0.0", premium: null, oraclePx: marks.get(p.name) ?? null, markPx: markPxs.get(p.name) ?? marks.get(p.name) ?? null, midPx: marks.get(p.name) ?? null, impactPxs: null, dayBaseVlm: "0.0" }))];
      }
      case "exchangeStatus":
        return { specialStatuses: null, time: venueNow() };
      case "userAbstraction":
        return modes.get(user.toLowerCase()) ?? "default";
      case "subAccounts":
        return null;
      case "allMids": {
        const out: Record<string, string> = {};
        for (const [coin, px] of marks) {
          if (coin.startsWith("#") && !outcomeMids) continue;
          const own = coin.includes(":") ? coin.slice(0, coin.indexOf(":")) : "";
          if (own === dex) out[coin] = px;
        }
        return out;
      }
      case "clearinghouseState":
        return clearinghouse(user, dex);
      case "spotClearinghouseState": {
        const a = exists(user) ? accountOf(user) : null;
        const spot = new Map(a?.spot ?? []);
        let hold = 0n;
        // A unified account's spot USDC is all of its USDC, the perps' profit and loss included, as testnet shows it;
        // what the perps' margin uses is its hold.
        if (a && modes.get(user.toLowerCase()) === "unifiedAccount") {
          for (const dex of a.perp.keys()) {
            const { value, margin } = perpTotals(user, dex);
            spot.set("USDC", (spot.get("USDC") ?? 0n) + value);
            hold += margin;
          }
        }
        // An outcome side's balance carries no token index.
        return { balances: [...spot].filter(([, v]) => v !== 0n).map(([coin, total]) => ({ coin, ...(coin.startsWith("+") ? {} : { token: tokens.find((t) => t.name === coin)!.index }), hold: coin === "USDC" ? text(hold) : "0.0", total: text(total), entryNtl: "0.0" })) };
      }
      case "frontendOpenOrders":
        return resting.filter((o) => o.user === user.toLowerCase() && dexOf(o.coin) === dex).map((o) => ({ coin: o.coin, side: o.buy ? "B" : "A", limitPx: text(o.px), sz: text(o.sz), oid: o.oid, timestamp: o.at, origSz: text(o.sz), triggerCondition: "N/A", isTrigger: false, triggerPx: "0.0", children: [], isPositionTpsl: false, reduceOnly: o.reduceOnly, orderType: "Limit", tif: o.tif, cloid: o.cloid }));
      case "userFillsByTime": {
        const from = Number(body.startTime);
        return exists(user) ? accountOf(user).fills.filter((f) => f.time >= from).slice(0, 2000) : [];
      }
      case "userNonFundingLedgerUpdates": {
        const from = Number(body.startTime);
        return exists(user) ? accountOf(user).ledger.filter((e) => e.time >= from).slice(0, 500) : [];
      }
      case "userRole": {
        const agent = agentOf(user);
        if (agent) return { role: "agent", data: { user: getAddress(agent.user) } };
        return { role: exists(user) ? "user" : "missing" };
      }
      case "extraAgents":
        return [...agents].filter(([, a]) => a.user === user.toLowerCase()).map(([address, a]) => ({ name: a.name.replace(/ valid_until \d+$/, ""), address: getAddress(address), validUntil: a.validUntil ?? now() + 180 * DAY }));
      case "l2Book": {
        const px = marks.get(String(body.coin));
        if (!px) return assets.size && [...assets.values()].some((a) => a.coin === body.coin) ? { coin: body.coin, time: venueNow(), levels: [[], []] } : null;
        const mid = fixed(px);
        const step = mid / 1000n;
        const deep = (10_000n * ONE * ONE) / mid;
        const size = levelSizes.get(String(body.coin)) ?? (deep > fixed("1.5") ? deep - (deep % ONE) : fixed("1.5"));
        // Two levels each side of the mid, with every resting order in the market at its price.
        const side = (buy: boolean) => {
          const at = new Map<bigint, bigint>([1n, 2n].map((n) => [buy ? mid - step * n : mid + step * n, size]));
          for (const o of resting.filter((o) => o.coin === body.coin && o.buy === buy)) at.set(o.px, (at.get(o.px) ?? 0n) + o.sz);
          return [...at].sort(([a], [b]) => (buy ? (b > a ? 1 : -1) : a > b ? 1 : -1)).map(([p, sz]) => ({ px: text(p), sz: text(sz), n: 1 }));
        };
        return { coin: body.coin, time: venueNow(), levels: [side(true), side(false)] };
      }
      default:
        return null;
    }
  }

  const dexOf = (coin: string) => (coin.includes(":") ? coin.slice(0, coin.indexOf(":")) : "");

  /** One dex's perp balance and positions: its value (USDC plus unrealized) and the margin its positions use. */
  function perpTotals(user: string, dex: string) {
    const summary = clearinghouse(user, dex, true).marginSummary;
    return { value: fixed(summary.accountValue), margin: fixed(summary.totalMarginUsed) };
  }

  function clearinghouse(user: string, dex: string, apart = false) {
    const a = exists(user) ? accountOf(user) : null;
    let ntl = 0n;
    let upnl = 0n;
    const assetPositions = [];
    for (const [coin, p] of a?.positions ?? []) {
      if (dexOf(coin) !== dex || p.szi === 0n) continue;
      const mark = fixed(marks.get(coin)!);
      const value = (abs(p.szi) * mark) / ONE;
      const pnl = (p.szi * (mark - p.entry)) / ONE;
      ntl += value;
      upnl += pnl;
      assetPositions.push({ type: "oneWay", position: { coin, szi: text(p.szi), leverage: { type: "cross", value: 20 }, entryPx: text(p.entry), positionValue: text(value), unrealizedPnl: text(pnl), returnOnEquity: "0.0", liquidationPx: null, marginUsed: text(value / 20n), maxLeverage: 20, cumFunding: { allTime: "0.0", sinceOpen: "0.0", sinceChange: "0.0" } } });
    }
    const raw = a?.perp.get(dex) ?? 0n;
    // A unified account's perp state shows only the margin in use as its value, as testnet does.
    const unified = !apart && modes.get(user.toLowerCase()) === "unifiedAccount";
    const summary = { accountValue: text(unified ? ntl / 20n : raw + upnl), totalNtlPos: text(ntl), totalRawUsd: text(raw), totalMarginUsed: text(ntl / 20n) };
    return { marginSummary: summary, crossMarginSummary: summary, crossMaintenanceMarginUsed: "0.0", withdrawable: text(raw), assetPositions, time: now() };
  }

  async function signerOf(action: Record<string, unknown>, body: Record<string, unknown>): Promise<Address> {
    const signature = body.signature as { r: Hex; s: Hex; v: number };
    const packed = `0x${signature.r.slice(2).padStart(64, "0")}${signature.s.slice(2).padStart(64, "0")}${signature.v.toString(16)}` as Hex;
    const user = USER_SIGNED[String(action.type)];
    if (user) {
      // An unnamed approveAgent is signed with agentName "" and posted without it, as the SDK does.
      const message = Object.fromEntries(user.fields.map((f) => [f.name, f.type === "uint64" ? BigInt(action[f.name] as number) : (action[f.name] ?? (f.name === "agentName" ? "" : undefined))]));
      return recoverTypedDataAddress({
        domain: { name: "HyperliquidSignTransaction", version: "1", chainId: Number(BigInt(action.signatureChainId as Hex)), verifyingContract: zeroAddress },
        types: { [user.primaryType]: user.fields },
        primaryType: user.primaryType,
        message,
        signature: packed,
      } as never);
    }
    const hash = actionHash(action as Packable, (body.vaultAddress as Address | null) ?? null, body.nonce as number, (body.expiresAfter as number | null) ?? null);
    return recoverTypedDataAddress({ ...l1TypedData(hash, network), signature: packed });
  }

  /** Hyperliquid's nonce rule for one signer: unused, above the lowest of its 100 highest, from two days back to one ahead. */
  function nonceProblem(signer: string, nonce: number): string | null {
    const t = venueNow();
    if (nonce <= t - 2 * DAY || nonce >= t + DAY) return `Nonce ${nonce} is outside the allowed range.`;
    const set = nonces.get(signer) ?? [];
    if (set.includes(nonce)) return `Invalid nonce: duplicate nonce ${nonce}`;
    if (set.length >= 100 && nonce < Math.min(...set)) return `Nonce ${nonce} is lower than the lowest of the signer's last 100 nonces.`;
    set.push(nonce);
    set.sort((a, b) => b - a);
    nonces.set(signer, set.slice(0, 100));
    return null;
  }

  async function exchange(body: Record<string, unknown>): Promise<unknown> {
    const action = body.action as Record<string, unknown>;
    if (!action || typeof action.type !== "string") return err("Failed to deserialize the JSON body into the target type");
    const nonce = body.nonce as number;
    if (typeof body.expiresAfter === "number" && venueNow() > body.expiresAfter) return err("Action already expired");
    const signer = (await signerOf(action, body)).toLowerCase();
    const problem = nonceProblem(signer, nonce);
    if (problem) return err(problem);
    if (USER_SIGNED[action.type]) return userSigned(signer, action);
    // An L1 action acts for the account that approved its signer, or for the signer's own account.
    const user = agentOf(signer)?.user ?? signer;
    if (body.vaultAddress) return err("Vault not registered.");
    if (!exists(user)) return err(`User or API Wallet ${getAddress(signer)} does not exist.`);
    switch (action.type) {
      case "order":
        return { status: "ok", response: { type: "order", data: { statuses: (action.orders as Record<string, unknown>[]).map((o) => order(user, o)) } } };
      case "cancel":
        return { status: "ok", response: { type: "cancel", data: { statuses: (action.cancels as { a: number; o: number }[]).map((c) => cancel(user, c)) } } };
      case "cancelByCloid":
        return { status: "ok", response: { type: "cancel", data: { statuses: (action.cancels as { asset: number; cloid: string }[]).map((c) => cancelByCloid(user, c)) } } };
      case "updateLeverage": {
        const asset = assets.get(action.asset as number);
        if (!asset || asset.kind !== "perp") return err("Invalid asset.");
        if ((action.leverage as number) > asset.maxLeverage) return err("Invalid leverage value.");
        accountOf(user).leverage.set(action.asset as number, { value: action.leverage as number, cross: action.isCross as boolean });
        return { status: "ok", response: { type: "default" } };
      }
      default:
        // Every other L1 action is out of the stand-in's scope: the desk never sends one, and the tests prove it.
        return err(`The stand-in does not apply ${action.type}.`);
    }
  }

  function userSigned(signer: string, action: Record<string, unknown>) {
    if (action.hyperliquidChain !== (network === "mainnet" ? "Mainnet" : "Testnet")) return err("Invalid hyperliquidChain.");
    if (action.type === "approveAgent") {
      if (agents.has(signer)) return err("An API wallet cannot approve an API wallet.");
      const agent = String(action.agentAddress).toLowerCase();
      if (exists(agent) || agents.has(agent)) return err("Agent address is already in use.");
      const full = typeof action.agentName === "string" ? action.agentName : "";
      const until = / valid_until (\d+)$/.exec(full);
      const name = full.replace(/ valid_until \d+$/, "");
      // Approving again under the same name, or unnamed, replaces the earlier one.
      for (const [address, a] of agents) if (a.user === signer && a.name === name) agents.delete(address);
      agents.set(agent, { user: signer, name, validUntil: until ? Number(until[1]) : null });
      return { status: "ok", response: { type: "default" } };
    }
    // A user-signed action moves money for the account whose key signed it: an API wallet's own account is empty.
    const from = accounts.get(signer);
    if (!from) return err(`User or API Wallet ${getAddress(signer)} does not exist.`);
    if (action.type === "withdraw3" || action.type === "usdSend") {
      const amount = fixed(String(action.amount));
      if ((from.perp.get("") ?? 0n) < amount) return err("Insufficient balance for withdrawal.");
      from.perp.set("", from.perp.get("")! - amount);
      from.ledger.push({ time: now(), hash: hashOf(tid++), delta: action.type === "withdraw3" ? { type: "withdraw", usdc: text(amount), nonce: action.time, fee: "1.0" } : { type: "internalTransfer", usdc: text(amount), user: getAddress(signer), destination: action.destination, fee: "1.0" } });
      return { status: "ok", response: { type: "default" } };
    }
    return err(`The stand-in does not apply ${action.type}.`);
  }

  function order(user: string, o: Record<string, unknown>): unknown {
    const asset = assets.get(o.a as number);
    if (!asset) return { error: "Invalid asset." };
    const buy = o.b as boolean;
    const px = fixed(String(o.p));
    const sz = fixed(String(o.s));
    const reduceOnly = o.r as boolean;
    const tif = (o.t as { limit: { tif: string } }).limit.tif;
    const cloid = typeof o.c === "string" ? o.c : null;
    const label = `asset=${o.a}`;
    if (cloid !== null && !/^0x[0-9a-f]{32}$/.test(cloid)) return { error: `Invalid cloid. ${label}` };
    if (cloid !== null && (resting.some((r) => r.user === user && r.cloid === cloid) || accountOf(user).fills.some((f) => f.cloid === cloid))) return { error: `Duplicate cloid. ${label}` };
    if (!validPrice(String(o.p), asset)) return { error: `Order has invalid price. ${label}` };
    if (decimalsOf(String(o.s)) > asset.szDecimals || sz <= 0n) return { error: `Order has invalid size. ${label}` };
    if (!reduceOnly && (sz * px) / ONE < 10n * ONE) return { error: `Order must have minimum value of $10. ${label}` };
    const quoted = marks.get(asset.coin);
    if (!quoted && tif === "Ioc") return { error: `No liquidity available for market order. ${label}` };
    const mark = quoted ? fixed(quoted) : 0n;
    const crosses = quoted !== undefined && (buy ? px >= mark : px <= mark);
    if (tif === "Alo" && crosses) return { error: `Post only order would have immediately matched, bbo was ${text(mark)}@${text(mark)}. ${label}` };
    if (tif === "Ioc" && !crosses) return { error: `Order could not immediately match against any resting orders. ${label}` };
    const a = accountOf(user);
    if (reduceOnly) {
      const held = a.positions.get(asset.coin)?.szi ?? 0n;
      if (held === 0n || (held > 0n) === buy) return { error: `Reduce only order would increase position. ${label}` };
    }
    const depth = depths.get(asset.coin);
    if (tif === "Ioc" && crosses && depth !== undefined) {
      if (depth === 0n) return { error: `Order could not immediately match against any resting orders. ${label}` };
      return fill(user, asset, oid++, buy, sz < depth ? sz : depth, mark, reduceOnly, label, cloid);
    }
    if (!crosses) {
      const placed: Resting = { user, coin: asset.coin, asset: o.a as number, oid: oid++, buy, sz, px, reduceOnly, tif, at: now(), cloid };
      resting.push(placed);
      return { resting: { oid: placed.oid } };
    }
    return fill(user, asset, oid++, buy, sz, mark, reduceOnly, label, cloid);
  }

  function fill(user: string, asset: NonNullable<ReturnType<typeof assets.get>>, id: number, buy: boolean, size: bigint, px: bigint, reduceOnly: boolean, label: string, cloid: string | null = null) {
    const a = accountOf(user);
    let sz = size;
    let closed = 0n;
    if (asset.kind === "perp") {
      const p = a.positions.get(asset.coin) ?? { szi: 0n, entry: 0n };
      if (reduceOnly && abs(p.szi) < sz) sz = abs(p.szi);
      const signed = buy ? sz : -sz;
      const opening = p.szi === 0n || (p.szi > 0n) === buy;
      if (opening) {
        const margin = (sz * px) / ONE / BigInt(a.leverage.get(assetIdOf(asset.coin))?.value ?? asset.maxLeverage);
        if ((a.perp.get(asset.dex) ?? 0n) < margin) return { error: `Insufficient margin to place order. ${label}` };
        const total = p.szi + signed;
        p.entry = (abs(p.szi) * p.entry + sz * px) / abs(total);
        p.szi = total;
      } else {
        const shut = sz < abs(p.szi) ? sz : abs(p.szi);
        closed = ((p.szi > 0n ? px - p.entry : p.entry - px) * shut) / ONE;
        p.szi += buy ? shut : -shut;
        a.perp.set(asset.dex, (a.perp.get(asset.dex) ?? 0n) + closed);
      }
      a.positions.set(asset.coin, p);
    } else {
      const cost = (sz * px) / ONE;
      const token = asset.token!;
      const usdc = a.spot.get("USDC") ?? 0n;
      const held = a.spot.get(token) ?? 0n;
      if (buy && usdc < cost) return { error: `Insufficient spot balance. ${label}` };
      if (!buy && held < sz) return { error: `Insufficient spot balance. ${label}` };
      a.spot.set("USDC", usdc + (buy ? -cost : cost));
      a.spot.set(token, held + (buy ? sz : -sz));
    }
    a.fills.push({ coin: asset.coin, px: text(px), sz: text(sz), side: buy ? "B" : "A", time: now(), startPosition: "0.0", dir: buy ? "Open Long" : "Close Long", closedPnl: text(closed), hash: hashOf(1_000_000 + tid), oid: id, crossed: true, fee: "0.0", tid: tid++, feeToken: "USDC", ...(cloid ? { cloid } : {}) });
    return { filled: { totalSz: text(sz), avgPx: text(px), oid: id } };
  }

  const assetIdOf = (coin: string) => [...assets].find(([, a]) => a.coin === coin)![0];

  function cancel(user: string, c: { a: number; o: number }) {
    const at = resting.findIndex((o) => o.oid === c.o && o.asset === c.a && o.user === user);
    if (at < 0) return { error: `Order was never placed, already canceled, or filled. asset=${c.a}` };
    resting.splice(at, 1);
    return "success";
  }

  function cancelByCloid(user: string, c: { asset: number; cloid: string }) {
    const at = resting.findIndex((o) => o.cloid === c.cloid && o.asset === c.asset && o.user === user);
    if (at < 0) return { error: `Order was never placed, already canceled, or filled. asset=${c.asset}` };
    resting.splice(at, 1);
    return "success";
  }

  const handler = async (url: string, init: RequestInit): Promise<Response> => {
    if (down) throw new TypeError("fetch failed");
    const path = new URL(url).pathname as "/info" | "/exchange";
    const body = JSON.parse(String(init.body)) as Record<string, unknown>;
    if (limited.left > 0) {
      limited.left -= 1;
      return new Response("Too Many Requests", { status: 429, headers: limited.retryAfter === null ? {} : { "retry-after": limited.retryAfter } });
    }
    sent.push({ path, body });
    if (init.method !== "POST" || (path !== "/info" && path !== "/exchange")) return new Response("Not Found", { status: 404 });
    if (path === "/info") {
      const answer = info(body);
      return answer === null ? new Response("null", { status: 422 }) : json(answer);
    }
    return json(await exchange(body));
  };

  const base = network === "mainnet" ? "https://api.hyperliquid.xyz" : "https://api.hyperliquid-testnet.xyz";

  return {
    fetch: handler,
    url: base,
    sent,
    /** Only the /exchange requests: what was signed and sent. */
    exchanged: () => sent.filter((s) => s.path === "/exchange"),
    down: (value: boolean) => {
      down = value;
    },
    /** The client revokes an approved key on Hyperliquid's API page. */
    revoke: (agent: Address) => agents.delete(agent.toLowerCase()),
    /** The venue's clock runs `ms` ahead of the desk's (behind when negative). */
    setSkew: (ms: number) => {
      skew = ms;
    },
    /** The next `count` requests are answered 429, with this Retry-After when given; nothing reaches the venue. */
    limit: (count: number, retryAfter: string | null = null) => {
      limited = { left: count, retryAfter };
    },
    setMark: (coin: string, px: string) => marks.set(coin, px),
    /** A perp's mark price apart from its mid, as Hyperliquid's own price for it. */
    setMarkPx: (coin: string, px: string) => markPxs.set(coin, px),
    setMode: (user: Address, mode: string) => modes.set(user.toLowerCase(), mode),
    /** An immediate order in `coin` fills at most `size` from now on; "0" fills nothing. */
    setDepth: (coin: string, size: string) => depths.set(coin, fixed(size)),
    /** Each of the two levels a side of `coin`'s book holds `size`, as a thin book does. */
    setLevelSize: (coin: string, size: string) => levelSizes.set(coin, fixed(size)),
    /** The market has no mid and an empty book. */
    clearMark: (coin: string) => marks.delete(coin),
    /** The client withdraws from its main perp balance, as withdraw3 does, with the venue's $1 fee. */
    withdraw(user: Address, usdc: string, time = now()) {
      const a = accountOf(user);
      a.perp.set("", (a.perp.get("") ?? 0n) - fixed(usdc) - ONE);
      a.ledger.push({ time, hash: hashOf(tid++), delta: { type: "withdraw", usdc, nonce: time, fee: "1.0" } });
    },
    /** Deposits USDC into the main perp balance, as a bridge deposit lands, with its ledger entry. */
    deposit(user: Address, usdc: string, time = now()) {
      const a = accountOf(user);
      a.perp.set("", (a.perp.get("") ?? 0n) + fixed(usdc));
      a.ledger.push({ time, hash: hashOf(tid++), delta: { type: "deposit", usdc } });
    },
    /** Moves USDC into a builder dex's balance, as the client does before trading its markets. */
    fundDex(user: Address, dex: string, usdc: string) {
      const a = accountOf(user);
      a.perp.set(dex, (a.perp.get(dex) ?? 0n) + fixed(usdc));
    },
    setSpot(user: Address, coin: string, total: string) {
      accountOf(user).spot.set(coin, fixed(total));
    },
    setPosition(user: Address, coin: string, szi: string, entry: string) {
      accountOf(user).positions.set(coin, { szi: fixed(szi), entry: fixed(entry) });
    },
    /** A ledger entry as the client's own transfers write it. */
    ledger(user: Address, delta: Record<string, unknown>, time = now()) {
      accountOf(user).ledger.push({ time, hash: hashOf(tid++), delta });
    },
    /** Rests an order the client placed itself, outside the desk. */
    /** The client cancels a resting order from its own wallet. */
    clientCancel(oid: number) {
      const at = resting.findIndex((o) => o.oid === oid);
      if (at >= 0) resting.splice(at, 1);
    },
    clientOrder(user: Address, coin: string, buy: boolean, sz: string, px: string) {
      const placed: Resting = { user: user.toLowerCase(), coin, asset: assetIdOf(coin), oid: oid++, buy, sz: fixed(sz), px: fixed(px), reduceOnly: false, tif: "Gtc", at: now(), cloid: null };
      resting.push(placed);
      return placed.oid;
    },
    /** The client's wallet signs approveAgent for `agent`, through /exchange as the SDK posts it. */
    async approve(client: LocalAccount, agent: Address, agentName = "") {
      const nonce = now();
      const approval = { agentAddress: agent, agentName, nonce, network, signatureChainId: "0x66eee" as Hex };
      const signed = await client.signTypedData(approveAgentTypedData(approval));
      const r = `0x${signed.slice(2, 66)}` as Hex;
      const s = `0x${signed.slice(66, 130)}` as Hex;
      const v = Number.parseInt(signed.slice(130, 132), 16);
      const res = await handler(`${base}/exchange`, { method: "POST", body: JSON.stringify({ action: approveAgentAction(approval), nonce, signature: { r, s, v }, vaultAddress: null }) });
      return (await res.json()) as { status: string; response: unknown };
    },
    position: (user: Address, coin: string) => accounts.get(user.toLowerCase())?.positions.get(coin)?.szi ?? 0n,
    balance: (user: Address, dex = "") => accounts.get(user.toLowerCase())?.perp.get(dex) ?? 0n,
    spot: (user: Address, coin: string) => accounts.get(user.toLowerCase())?.spot.get(coin) ?? 0n,
    resting: (user: Address) => resting.filter((o) => o.user === user.toLowerCase()).map((o) => ({ ...o })),
    leverageOf: (user: Address, asset: number) => accounts.get(user.toLowerCase())?.leverage.get(asset) ?? null,
    agentOf: (agent: Address) => agentOf(agent)?.user ?? null,
  };
}

export type StandIn = ReturnType<typeof hyperliquidStandIn>;

const abs = (v: bigint) => (v < 0n ? -v : v);

function decimalsOf(value: string): number {
  const fraction = value.split(".")[1] ?? "";
  return fraction.replace(/0+$/, "").length;
}

/** Hyperliquid's tick rule: at most 5 significant figures unless whole, and at most 6 (perps) or 8 (spot) less szDecimals decimals. */
function validPrice(value: string, asset: { kind: string; szDecimals: number }): boolean {
  if (!/^\d+(\.\d+)?$/.test(value)) return false;
  const [whole, fraction = ""] = value.split(".");
  const frac = fraction.replace(/0+$/, "");
  const max = asset.kind === "outcome" ? 5 : (asset.kind === "perp" ? 6 : 8) - asset.szDecimals;
  if (frac.length > max) return false;
  if (!frac) return true;
  const figures = whole === "0" ? frac.replace(/^0+/, "").length : whole!.replace(/^0+/, "").length + frac.length;
  return figures <= 5;
}
