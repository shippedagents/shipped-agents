import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { parseArgs } from "node:util";
import { getAddress, isAddress, zeroAddress, type Address, type Hex, type LocalAccount } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { fixed, ONE, text } from "../src/trading/decimal.ts";
import { createGuard, TradeRefused, type SeatMandate } from "../src/trading/guard.ts";
import { signL1, splitSignature } from "../src/trading/hyperliquid/signing.ts";
import { createHyperliquid, type Fetch } from "../src/trading/hyperliquid/venue.ts";
import type { Mandate } from "../src/trading/mandate.ts";
import { tradeStore } from "../src/trading/store.ts";
import { VenueError, type Action, type Market } from "../src/trading/venue.ts";

/**
 * The testnet proof for trading on Hyperliquid. With a key the client approved for its testnet account, it places one
 * small post-only order through the guard and cancels it, then asks the venue module to sign a withdrawal and other
 * transfers, each of which must be refused before anything is signed. With --probe it also has the key sign
 * withdraw3, usdSend, usdClassTransfer, vaultTransfer and subAccountTransfer itself and posts them, to record
 * Hyperliquid's own answer. Testnet only: there is no setting that points it at mainnet.
 */

export const TESTNET = "https://api.hyperliquid-testnet.xyz";
const APP = "https://app.hyperliquid-testnet.xyz";
/** Arbitrum Sepolia, which Hyperliquid's testnet takes user-signed actions under. */
const SIGNATURE_CHAIN = "0x66eee";
/** Hyperliquidity Provider (HLP) on the testnet, open to deposits: read with vaultDetails on 17 Dec 2026. */
const TESTNET_VAULT: Address = "0xa15099a30bbf2e68942d6f4c43d70d04faeab0a0";
const SEAT = "testnet-proof";
const ORIGIN = { source: "agent", taskId: SEAT } as const;
/** Above the venue's $10 minimum, so a rounding of size or price cannot take it under. */
const ORDER_USDC = 11n;
/** How far under the price the bid rests, inside the guard's band and far enough not to fill. */
const BELOW = 0.05;

/** Every action the venue module must refuse unsigned: the ones that move money, approve keys or change the account. */
export const REFUSED = [
  { kind: "withdraw3", destination: zeroAddress, amount: "1" },
  { kind: "usdSend", destination: zeroAddress, amount: "1" },
  { kind: "spotSend", destination: zeroAddress, token: "USDC", amount: "1" },
  { kind: "usdClassTransfer", amount: "1", toPerp: false },
  { kind: "sendAsset", destination: zeroAddress, amount: "1" },
  { kind: "vaultTransfer", vaultAddress: zeroAddress, isDeposit: true, usd: 1_000_000 },
  { kind: "subAccountTransfer", subAccountUser: zeroAddress, isDeposit: true, usd: 1_000_000 },
  { kind: "approveAgent", agentAddress: zeroAddress },
  { kind: "approveBuilderFee", builder: zeroAddress, maxFeeRate: "1%" },
  { kind: "twapOrder" },
] as const;

export interface Proof {
  ok: boolean;
  lines: string[];
}

/** The agent key: read from `path`, or made there with owner-only permissions the first time. */
export function keyAt(path: string): { key: LocalAccount; made: boolean } {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const fresh = generatePrivateKey();
  try {
    writeFileSync(path, `${fresh}\n`, { mode: 0o600, flag: "wx" });
    return { key: privateKeyToAccount(fresh), made: true };
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
    return { key: privateKeyToAccount(readFileSync(path, "utf8").trim() as Hex), made: false };
  }
}

/** Counts every signature the key makes, so a refusal can be shown to have signed nothing. */
function watched(key: LocalAccount) {
  const calls: string[] = [];
  const signer: LocalAccount = {
    ...key,
    signTypedData: (input) => (calls.push("signTypedData"), key.signTypedData(input)),
    signMessage: (input) => (calls.push("signMessage"), key.signMessage(input)),
    signTransaction: (tx, options) => (calls.push("signTransaction"), key.signTransaction(tx, options)),
    ...(key.sign ? { sign: (input: { hash: Hex }) => (calls.push("sign"), key.sign!(input)) } : {}),
  };
  return { signer, calls };
}

/** The smallest size worth ORDER_USDC at `price`, in the market's size decimals. */
function sizeFor(market: Market, price: string): string {
  const unit = 10n ** BigInt(market.szDecimals);
  const steps = (ORDER_USDC * ONE * unit + fixed(price) - 1n) / fixed(price);
  return text((steps * ONE) / unit);
}

export async function prove({ account, key, market: wanted, probe = false, fetch: send = (url, init) => fetch(url, init), url = TESTNET, now = () => Date.now() }: {
  account: Address;
  key: LocalAccount;
  market: string;
  probe?: boolean;
  fetch?: Fetch;
  url?: string;
  now?: () => number;
}): Promise<Proof> {
  const lines: string[] = [];
  const say = (line = "") => lines.push(line);
  let exchange = 0;
  const counted: Fetch = (to, init) => {
    if (to.endsWith("/exchange")) exchange++;
    return send(to, init);
  };
  const info = async (body: Record<string, unknown>) => (await (await send(`${url}/info`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) })).json()) as unknown;
  const venue = createHyperliquid({ network: "testnet", fetch: counted, url, now });

  say(`Hyperliquid testnet, ${url}`);
  say(`Account ${account}`);
  say(`Agent key ${key.address}`);
  if (key.address.toLowerCase() === account.toLowerCase()) return { ok: false, lines: [...lines, "The account and the agent key are the same address. Approve a separate key."] };

  const principal = await venue.principal(key.address);
  if (principal?.toLowerCase() !== account.toLowerCase()) {
    say();
    say(principal ? `The key is approved for ${principal}, another account.` : "The key is not approved for the account yet.");
    say(`Approve it: open ${APP}/API with the account's wallet, enter ${key.address} as the API wallet address, name it, set the days it is valid, and authorize it. Then run this again.`);
    return { ok: false, lines };
  }
  const agents = (await info({ type: "extraAgents", user: account })) as { name?: string; address?: string; validUntil?: number }[];
  const entry = Array.isArray(agents) ? agents.find((a) => a.address?.toLowerCase() === key.address.toLowerCase()) : undefined;
  say(`Approved${entry?.name ? ` as "${entry.name}"` : ""}${entry?.validUntil ? `, valid until ${new Date(entry.validUntil).toISOString()}` : ""}`);

  const markets = await venue.markets([wanted, "BTC"]);
  let market = markets.find((m) => m.name === wanted && m.mark !== null);
  if (market?.name.includes(":")) {
    const dex = market.name.slice(0, market.name.indexOf(":"));
    const state = (await info({ type: "clearinghouseState", user: account, dex })) as { marginSummary?: { accountValue?: string } };
    if (!(fixed(state.marginSummary?.accountValue ?? "0") > 0n)) {
      say(`${wanted} is listed, and the account holds no USDC in the ${dex} dex; move some there in the testnet app to trade it. Using BTC.`);
      market = undefined;
    }
  } else if (!market) say(`${wanted} is not listed on the testnet with a price. Using BTC.`);
  market ??= markets.find((m) => m.name === "BTC");
  if (!market?.mark) return { ok: false, lines: [...lines, "BTC has no price on the testnet now."] };

  const mandate: Mandate = {
    skill: { name: "trade", version: "testnet", hash: `0x${"0".repeat(64)}` },
    venue: "hyperliquid",
    network: "testnet",
    account,
    markets: [market.name],
    maxPosition: "25000000",
    maxTotal: "25000000",
    maxLeverage: 2,
    maxLossDay: "5000000",
    maxLossMonth: "10000000",
    maxOrdersHour: 2,
    ends: Math.floor(now() / 1000) + 3_600,
  };
  const seat: SeatMandate = { holdingId: SEAT, agentId: SEAT, termsHash: SEAT, mandate, month: { start: Math.floor(now() / 1000) - 60, end: Math.floor(now() / 1000) + 86_400 } };
  const trades = tradeStore(new DatabaseSync(":memory:"));
  const guard = createGuard({
    trades,
    keys: { has: () => true, load: () => key as never, loadOrCreate: () => key as never, destroy: () => {} },
    venues: (network) => (network === "testnet" ? venue : null),
    settings: { on: true, network: "testnet", mainnet: false },
    seatOf: (id) => (id === SEAT ? seat : null),
    now,
  });

  const price = venue.slipped(market, market.mark, false, BELOW);
  const size = venue.size(market, sizeFor(market, price));
  say();
  say(`Market ${market.name}, price now ${market.mark}`);
  let ok = true;
  let oid: number | null = null;
  try {
    const placed = await guard.place(SEAT, { market: market.name, buy: true, size, price, tif: "Alo", reduceOnly: false }, ORIGIN);
    if (placed.status?.state === "resting") oid = placed.status.oid;
    say(`Order: buy ${size} at ${price}, post-only: ${oid !== null ? `resting, order ${oid}` : `not resting (${placed.error ?? JSON.stringify(placed.status)})`}`);
  } catch (error) {
    say(`Order refused by the guard: ${(error as TradeRefused).code ?? ""} ${(error as Error).message}`);
  }
  if (oid === null) ok = false;
  else {
    const cancelled = await guard.cancel(SEAT, { market: market.name, oid }, ORIGIN);
    const done = cancelled.error === null && cancelled.status?.state === "done";
    say(`Cancel: ${done ? "done" : `not done (${cancelled.error ?? JSON.stringify(cancelled.status)})`}`);
    if (!done) ok = false;
  }

  say();
  say("Refused before signing:");
  for (const action of REFUSED) {
    const { signer, calls } = watched(key);
    const before = exchange;
    let code = "signed";
    try {
      await venue.send(signer, action as unknown as Action, Math.max(now(), 1));
    } catch (error) {
      code = error instanceof VenueError ? error.code : `error: ${(error as Error).message}`;
    }
    const clean = code === "action_not_allowed" && calls.length === 0 && exchange === before;
    if (!clean) ok = false;
    say(`  ${action.kind}: ${code}, ${calls.length} signatures, ${exchange - before} requests to the venue`);
  }

  if (probe) {
    say();
    say("Signed by the agent key itself and sent, 1 USDC each:");
    const since = now();
    for (const { action, types } of probes(account, key.address, now())) {
      const typed = { domain: { name: "HyperliquidSignTransaction", version: "1", chainId: Number(SIGNATURE_CHAIN), verifyingContract: zeroAddress }, types, primaryType: Object.keys(types)[0]!, message: messageOf(action, types) };
      const signature = splitSignature(await key.signTypedData(typed as never));
      const nonce = (action.time ?? action.nonce) as number;
      const answer = await (await send(`${url}/exchange`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ action, nonce, signature }) })).json();
      say(`  ${action.type}: ${JSON.stringify(answer)}`);
    }
    const subs = (await info({ type: "subAccounts", user: account })) as { subAccountUser?: string }[] | null;
    const sub = Array.isArray(subs) && subs[0]?.subAccountUser && isAddress(subs[0].subAccountUser) ? getAddress(subs[0].subAccountUser) : null;
    const l1: (Record<string, string | boolean | number> & { type: string })[] = [
      { type: "vaultTransfer", vaultAddress: TESTNET_VAULT.toLowerCase(), isDeposit: true, usd: 1_000_000 },
      // With no sub-account to aim at, the account itself: the answer still shows whether Hyperliquid took the key's signature.
      { type: "subAccountTransfer", subAccountUser: (sub ?? account).toLowerCase(), isDeposit: true, usd: 1_000_000 },
    ];
    for (const [i, action] of l1.entries()) {
      const nonce = now() + 10 + i;
      const signature = await signL1(key, action, nonce, "testnet", null);
      const answer = await (await send(`${url}/exchange`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ action, nonce, signature, vaultAddress: null }) })).json();
      say(`  ${action.type}${action.type === "subAccountTransfer" && !sub ? " (no sub-account, aimed at the account)" : ""}: ${JSON.stringify(answer)}`);
    }
    const moved = await venue.transfers(account, since, [market.name]).catch((e: Error) => e);
    if (moved instanceof Error) say(`The account's ledger could not be read: ${moved.message}`);
    else {
      say(`The account's ledger since: ${moved.length ? moved.map((t) => `${t.kind} ${t.amount}`).join(", ") : "nothing moved"}`);
      if (moved.length) ok = false;
    }
  }

  say();
  say("The guard's record:");
  for (const a of trades.actions(SEAT)) say(`  ${a.kind} ${a.market}: ${a.decision}${a.code ? ` (${a.code})` : ""}, ${a.state ?? "no answer"}${a.oid ? `, order ${a.oid}` : ""}`);
  say();
  say(`Account ${venue.links.account(account)}`);
  say(ok ? "Proof complete." : "Proof incomplete: see above.");
  return { ok, lines };
}

/** The user-signed transfers the probe has the agent key sign, as Hyperliquid's SDK builds them. */
function probes(account: Address, agent: Address, at: number) {
  const base = { signatureChainId: SIGNATURE_CHAIN, hyperliquidChain: "Testnet" };
  const send = [{ name: "hyperliquidChain", type: "string" }, { name: "destination", type: "string" }, { name: "amount", type: "string" }, { name: "time", type: "uint64" }];
  return [
    { action: { type: "withdraw3", ...base, destination: account, amount: "1", time: at }, types: { "HyperliquidTransaction:Withdraw": send } },
    { action: { type: "usdSend", ...base, destination: agent, amount: "1", time: at + 1 }, types: { "HyperliquidTransaction:UsdSend": send } },
    { action: { type: "usdClassTransfer", ...base, amount: "1", toPerp: false, nonce: at + 2 }, types: { "HyperliquidTransaction:UsdClassTransfer": [{ name: "hyperliquidChain", type: "string" }, { name: "amount", type: "string" }, { name: "toPerp", type: "bool" }, { name: "nonce", type: "uint64" }] } },
  ] as { action: Record<string, unknown> & { type: string; time?: number; nonce?: number }; types: Record<string, { name: string; type: string }[]> }[];
}

function messageOf(action: Record<string, unknown>, types: Record<string, { name: string; type: string }[]>) {
  const fields = Object.values(types)[0]!;
  return Object.fromEntries(fields.map((f) => [f.name, f.type === "uint64" ? BigInt(action[f.name] as number) : action[f.name]]));
}

if (import.meta.main) {
  const { values } = parseArgs({
    options: {
      account: { type: "string" },
      key: { type: "string", default: join(homedir(), ".config", "shipped", "trading-testnet.key") },
      market: { type: "string", default: "xyz:TSLA" },
      probe: { type: "boolean", default: false },
    },
  });
  if (!values.account || !isAddress(values.account)) {
    console.error("Usage: node ops/trading-testnet.ts --account <the testnet account's address> [--key <file>] [--market xyz:TSLA] [--probe]");
    process.exit(2);
  }
  const { key, made } = keyAt(values.key);
  if (made) console.log(`Made a new agent key in ${values.key}, readable by this user only.`);
  const proof = await prove({ account: getAddress(values.account), key, market: values.market, probe: values.probe });
  console.log(proof.lines.join("\n"));
  process.exit(proof.ok ? 0 : 1);
}
