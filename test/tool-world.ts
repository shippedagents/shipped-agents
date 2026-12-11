import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createPublicClient, createWalletClient, custom, decodeFunctionData, encodeAbiParameters, getAddress, http, keccak256, numberToHex, parseAbi, toEventSelector, zeroHash, type Address, type Hash, type Hex, type PublicClient } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { decodePaymentSignatureHeader, encodePaymentRequiredHeader, encodePaymentResponseHeader } from "@x402/core/http";
import { cardDesk, cardSettings, type CardRecord, type CardSecret } from "../src/buy.ts";
import { chainOf, USDG, type Chains, type Network } from "../src/chain.ts";
import { BASE, chainRegistry, specOf, USDC_BASE } from "../src/chains.ts";
import { DEV_PRICES, loadConfig } from "../src/config.ts";
import { ledger, type Ledger } from "../src/ledger.ts";
import { invoke } from "../src/model.ts";
import { guard, type GuardOptions } from "../src/net.ts";
import { notebook } from "../src/notes.ts";
import { policyOf, type AssetRule } from "../src/policy.ts";
import { sealer } from "../src/seal.ts";
import { openStore } from "../src/store.ts";
import { buildTools, type ActiveSkill, type ToolContext } from "../src/tools.ts";
import { transcript } from "../src/transcript.ts";

export const seller: Address = "0x00000000000000000000000000000000000000b1";
export const hirer: Address = "0x00000000000000000000000000000000000000c1";
export const dataSkill: ActiveSkill = { name: "acme-data", builtIn: false, hosts: ["api.acme.test"], payees: [seller], spend: [{ chainId: 4663, asset: USDG, perCall: 2_000_000n, perJob: 3_000_000n }] };

export const USDG_RULE: AssetRule = { chainId: 4663, asset: USDG, symbol: "USDG", decimals: 6, perPayment: 5_000_000n, perJob: 20_000_000n, perDay: 50_000_000n };
export const USDC_RULE: AssetRule = { chainId: BASE, asset: USDC_BASE, symbol: "USDC", decimals: 6, perPayment: 5_000_000n, perJob: 20_000_000n, perDay: 50_000_000n };

type OfferInput = { scheme?: string; network?: string; asset?: string; amount: string; payTo?: Address; maxTimeoutSeconds?: number; extra?: Record<string, unknown> };
export const offer = (o: OfferInput) => ({ scheme: "exact", network: "eip155:4663", asset: USDG as string, payTo: seller, maxTimeoutSeconds: 300, extra: { name: "Global Dollar", version: "1" } as Record<string, unknown>, ...o });
export const baseOffer = (o: OfferInput) => offer({ network: "eip155:8453", asset: USDC_BASE, extra: { name: "USD Coin", version: "2" }, ...o });
export type Accept = ReturnType<typeof offer>;

export interface Seen {
  requirement: Accept;
  authorization: { from: Address; to: Address; nonce: Hash; validAfter: string; validBefore: string; value: string };
  signature: `0x${string}`;
}

/**
 * A seller that answers 402 with `accepts` until it sees a payment, then answers with `settled` as its
 * PAYMENT-RESPONSE (or none), or with whatever `paid` returns. It records every request and every payment. A `settled`
 * that reports success is true: the fake chain of the network it names shows the payment in its transaction.
 */
export function mockSeller(accepts: Accept[], settled: Record<string, unknown> | null = { success: true, transaction: `0x${"ab".repeat(32)}`, network: "eip155:4663", payer: "0x0" }, paid?: (seen: Seen, request: Request) => Response | Promise<Response>) {
  const seen: Seen[] = [];
  const hosts: string[] = [];
  let requests = 0;
  const handler = async (request: Request) => {
    requests++;
    hosts.push(new URL(request.url).host);
    const header = request.headers.get("PAYMENT-SIGNATURE");
    if (!header) {
      const required = { x402Version: 2, resource: { url: request.url, description: "data", mimeType: "application/json" }, accepts };
      return new Response(JSON.stringify({ error: "payment_required", detail: "Pay with the terms in the PAYMENT-REQUIRED header." }), { status: 402, headers: { "content-type": "application/json", "PAYMENT-REQUIRED": encodePaymentRequiredHeader(required as never) } });
    }
    const payment = decodePaymentSignatureHeader(header) as unknown as { accepted: Accept; payload: { authorization: Seen["authorization"]; signature: `0x${string}` } };
    const entry = { requirement: payment.accepted, authorization: payment.payload.authorization, signature: payment.payload.signature };
    seen.push(entry);
    if (paid) return paid(entry, request);
    const headers: Record<string, string> = { "content-type": "application/json" };
    if (settled) headers["PAYMENT-RESPONSE"] = encodePaymentResponseHeader(settled as never);
    if (settled?.success) settleOnChain(Number(String(settled.network).split(":")[1]), settled.transaction as Hash, entry);
    return new Response(JSON.stringify({ rows: 3 }), { status: 200, headers });
  };
  return { handler, seen, hosts, requests: () => requests };
}

const dirs: string[] = [];
export const tempDir = (prefix = "sa-tools-") => {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
};
export const cleanup = () => dirs.splice(0).forEach((d) => rmSync(d, { recursive: true, force: true }));

export const publicDns = async () => [{ address: "93.184.216.34", family: 4 }];

const USED_TOPIC = toEventSelector("AuthorizationUsed(address,bytes32)");

/** Authorizations sellers settled on the fake chains, by chain id and lowercase nonce, with the transaction of each. */
const settlements = new Map<number, Map<string, { tx: Hash; asset: Address; payer: Address }>>();

/** Shows a signed authorization as used on a fake chain, in `tx`, as a seller's settlement does. */
export function settleOnChain(chainId: number, tx: Hash, seen: Pick<Seen, "requirement" | "authorization">) {
  if (!settlements.has(chainId)) settlements.set(chainId, new Map());
  settlements.get(chainId)!.set(seen.authorization.nonce.toLowerCase(), { tx, asset: getAddress(seen.requirement.asset), payer: getAddress(seen.authorization.from) });
}

/**
 * What a fake chain shows of used authorizations: those sellers settled on it, in their transactions, and the nonces
 * in `used`, each in a transaction of its own. Every block was mined now.
 */
export function shownOn(chainId: number, used: Set<string>, chainTime: () => number = () => Math.floor(Date.now() / 1000)) {
  const useOf = (payer: Address, nonce: string) => {
    const settled = settlements.get(chainId)?.get(nonce.toLowerCase());
    if (settled && settled.payer === getAddress(payer)) return { tx: settled.tx, asset: settled.asset };
    return used.has(nonce.toLowerCase()) ? { tx: keccak256(nonce as Hex), asset: null } : null;
  };
  const log = (asset: Address, payer: Address, nonce: string, tx: Hash) => ({ address: asset, topics: [USED_TOPIC, `0x${payer.slice(2).toLowerCase().padStart(64, "0")}`, nonce], data: "0x", blockNumber: "0x1", blockHash: zeroHash, transactionHash: tx, transactionIndex: "0x0", logIndex: "0x0", removed: false });
  return {
    used: (payer: Address, nonce: string) => useOf(payer, nonce) !== null,
    logs({ address, topics }: { address: Address; topics?: (Hex | null)[] }) {
      const [topic, authorizer, nonce] = topics ?? [];
      if (topic !== USED_TOPIC || !authorizer || !nonce) return [];
      const payer = getAddress(`0x${authorizer.slice(26)}`);
      const use = useOf(payer, nonce);
      return use && (use.asset === null || use.asset === getAddress(address)) ? [log(getAddress(address), payer, nonce, use.tx)] : [];
    },
    receipt(hash: Hash) {
      const logs = [...(settlements.get(chainId) ?? [])].filter(([, s]) => s.tx.toLowerCase() === hash.toLowerCase()).map(([nonce, s]) => log(s.asset, s.payer, nonce, s.tx));
      return logs.length ? { transactionHash: hash, status: "0x1", logs, blockNumber: "0x1", blockHash: zeroHash, transactionIndex: "0x0", type: "0x2" } : null;
    },
    block: (tag: Hex | "latest" | "safe") => {
      const number = tag === "latest" ? "0x10" : tag === "safe" ? "0x8" : tag;
      return { number, hash: keccak256(number), timestamp: numberToHex(chainTime()), transactions: [] };
    },
  };
}

/**
 * A chain that answers the reads payments are resolved with: `authorizationState` and its logs as `shownOn` shows them,
 * every token balance `balance` (or what `balances` says for a token, by lowercase address), nothing else mined.
 */
export function fakeChain(used: Set<string>, { chainId = 4663, balance = 10n ** 30n, balances = new Map<string, bigint>(), chainTime }: { chainId?: number; balance?: bigint; balances?: Map<string, bigint>; chainTime?: () => number } = {}) {
  const abi = parseAbi(["function authorizationState(address authorizer, bytes32 nonce) view returns (bool)", "function balanceOf(address owner) view returns (uint256)"]);
  const shown = shownOn(chainId, used, chainTime);
  return custom({
    async request({ method, params }: { method: string; params?: unknown }) {
      if (method === "eth_chainId") return `0x${chainId.toString(16)}`;
      if (method === "eth_call") {
        const [{ data, to }] = params as [{ data: `0x${string}`; to: string }];
        const { functionName, args } = decodeFunctionData({ abi, data });
        if (functionName === "balanceOf") return encodeAbiParameters([{ type: "uint256" }], [balances.get(to.toLowerCase()) ?? balance]);
        return encodeAbiParameters([{ type: "bool" }], [shown.used(args[0] as Address, args[1] as string)]);
      }
      if (method === "eth_getBalance") return "0x0";
      if (method === "eth_blockNumber") return "0x10";
      if (method === "eth_getBlockByNumber") return shown.block((params as [Hex])[0]);
      if (method === "eth_getLogs") return shown.logs((params as [{ address: Address; topics?: (Hex | null)[] }])[0]);
      if (method === "eth_getTransactionReceipt") return shown.receipt((params as [Hash])[0]);
      if (method === "eth_getTransactionCount") return "0x0";
      throw new Error(`fake chain: ${method}`);
    },
  });
}

export interface WorldOptions {
  seller?: ReturnType<typeof mockSeller>;
  /** Replaces the seller as the guard's transport. */
  transport?: GuardOptions["transport"];
  used?: Set<string>;
  requests?: number;
  /** Chains beside the home chain (4663), each with its token balances. Their rules join the policy. */
  chains?: { id: number; balance?: bigint; balances?: Map<string, bigint> }[];
  homeBalance?: bigint;
  homeBalances?: Map<string, bigint>;
  rules?: AssetRule[];
  env?: NodeJS.ProcessEnv;
  /** The time the fake chains' blocks carry; now by default. */
  chainTime?: () => number;
  book?: Ledger;
  dir?: string;
}

/** Hand-built clients for the home chain and any others, each answered by a fake chain. */
export function fakeChains(used: Set<string>, options: Pick<WorldOptions, "chains" | "homeBalance" | "homeBalances" | "env" | "chainTime"> = {}): Chains {
  const registry = chainRegistry(options.env ?? {});
  const make = (id: number, balance?: bigint, balances?: Map<string, bigint>): Network => {
    const chain = chainOf(id, ["http://127.0.0.1:1"], registry);
    return { spec: specOf(registry, id) ?? null, chain, urls: [], reads: createPublicClient({ chain, transport: fakeChain(used, { chainId: id, balance, balances, chainTime: options.chainTime }) }) as PublicClient, writer: (account) => createWalletClient({ account, chain, transport: http("http://127.0.0.1:1") }) };
  };
  const home = make(4663, options.homeBalance, options.homeBalances);
  const networks = new Map<number, Network>([[4663, home]]);
  for (const c of options.chains ?? []) networks.set(c.id, make(c.id, c.balance, c.balances));
  return { chain: home.chain, urls: [], reads: home.reads, writer: home.writer, networks, registry };
}

export function context(overrides: Partial<ToolContext> = {}, options: WorldOptions = {}) {
  const { seller: shop, used = new Set<string>(), requests } = options;
  const dir = options.dir ?? tempDir();
  const account = privateKeyToAccount(generatePrivateKey());
  const chains = fakeChains(used, options);
  const config = loadConfig({ ...DEV_PRICES, SA_DATA_DIR: dir });
  const book = options.book ?? ledger(join(dir, "ledger.jsonl"));
  const registry = chains.registry!;
  const rules = options.rules ?? config.caps;
  let delivered = 0;
  const transport = options.transport ?? (shop ? (request: Request) => shop.handler(request) : async () => new Response("ok"));
  const ctx: ToolContext = {
    config,
    reads: chains.reads,
    writes: chains.writer(account),
    account,
    agentId: "7",
    scope: "task:1",
    hirer: { client: hirer, own: [] },
    policy: policyOf(rules, [], { registry }),
    book,
    products: [{ id: "acme", name: "Acme", owner: "0x00000000000000000000000000000000000000b0", payees: [seller] }],
    skills: [dataSkill],
    ownHosts: [],
    notes: notebook(dir, "task-1", sealer(new Uint8Array(32).fill(3))),
    jobs: {} as never,
    store: openStore(dir),
    seat: null,
    net: guard({ resolve: publicDns, transport, limits: requests ? { requests } : {} }),
    chains: options.chains ? chains : undefined,
    deliver: () => {
      delivered++;
    },
    ...overrides,
  };
  const tools = buildTools(ctx);
  const t = transcript(join(dir, `t-${Math.random().toString(36).slice(2)}.jsonl`));
  const call = (name: string, input: unknown, id?: string) => invoke(tools.find((x) => x.name === name)!, input, t, id);
  return { ctx, tools, call, t, book, dir, chains, delivered: () => delivered };
}

export const output = (result: { output: unknown }) => result.output as Record<string, unknown>;

/** The files under `dir` that hold `value` in plain text, or whose text `value` matches. */
export function onDisk(dir: string, value: string | RegExp): string[] {
  const hits: string[] = [];
  const walk = (at: string) => {
    for (const entry of readdirSync(at, { withFileTypes: true })) {
      const path = join(at, entry.name);
      if (entry.isDirectory()) walk(path);
      else if (typeof value === "string" ? readFileSync(path).includes(value) : value.test(readFileSync(path, "utf8"))) hits.push(path);
    }
  };
  walk(dir);
  return hits;
}

/** A card the agent bought for `client` in an earlier task, sealed in the desk's data as the card desk keeps one, and that desk. */
export function heldCard(w: { dir: string; chains: unknown; enclave: { sealer: Parameters<typeof cardDesk>[0]["sealer"] } }, agentId: string, client: Address, secret: CardSecret) {
  const id = "card_00112233aabbccdd";
  const record: CardRecord = { id, seller: "laso", sellerCardId: "laso_1", agentId, client, scope: "task:earlier", ledgerSeq: 1, merchant: "Acme Cloud", host: "api.merchant.test", purpose: "Hosting", face: "10000000000000000000", balance: "10000000000000000000", balanceAt: 0, status: "ready", last4: secret.number.slice(-4), expires: `${secret.expMonth}/${secret.expYear}`, uses: 0, createdAt: Math.floor(Date.now() / 1000), note: null };
  mkdirSync(join(w.dir, "cards"), { recursive: true });
  writeFileSync(join(w.dir, "cards", `${id}.sealed`), w.enclave.sealer.seal(Buffer.from(JSON.stringify({ record, secret })), `card:${id}`));
  return { id, desk: cardDesk({ account: privateKeyToAccount(generatePrivateKey()), chains: w.chains as never, dataDir: w.dir, sealer: w.enclave.sealer, settings: cardSettings({ SA_CARD_SELLER: "laso" }) }) };
}
