import { lstatSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createPublicClient, createWalletClient, custom, decodeFunctionData, encodeAbiParameters, http, parseAbi, type Address, type Hash, type PublicClient } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { decodePaymentSignatureHeader, encodePaymentRequiredHeader, encodePaymentResponseHeader } from "@x402/core/http";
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
 * PAYMENT-RESPONSE (or none), or with whatever `paid` returns. It records every request and every payment.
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
      return new Response(JSON.stringify({}), { status: 402, headers: { "PAYMENT-REQUIRED": encodePaymentRequiredHeader(required as never) } });
    }
    const payment = decodePaymentSignatureHeader(header) as unknown as { accepted: Accept; payload: { authorization: Seen["authorization"]; signature: `0x${string}` } };
    const entry = { requirement: payment.accepted, authorization: payment.payload.authorization, signature: payment.payload.signature };
    seen.push(entry);
    if (paid) return paid(entry, request);
    const headers: Record<string, string> = { "content-type": "application/json" };
    if (settled) headers["PAYMENT-RESPONSE"] = encodePaymentResponseHeader(settled as never);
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

/**
 * A chain that answers the reads payments are resolved with: `authorizationState` from `used`, every token balance
 * `balance` (or what `balances` says for a token, by lowercase address), nothing mined.
 */
export function fakeChain(used: Set<string>, { chainId = 4663, balance = 10n ** 30n, balances = new Map<string, bigint>() }: { chainId?: number; balance?: bigint; balances?: Map<string, bigint> } = {}) {
  const abi = parseAbi(["function authorizationState(address authorizer, bytes32 nonce) view returns (bool)", "function balanceOf(address owner) view returns (uint256)"]);
  return custom({
    async request({ method, params }: { method: string; params?: unknown }) {
      if (method === "eth_chainId") return `0x${chainId.toString(16)}`;
      if (method === "eth_call") {
        const [{ data, to }] = params as [{ data: `0x${string}`; to: string }];
        const { functionName, args } = decodeFunctionData({ abi, data });
        if (functionName === "balanceOf") return encodeAbiParameters([{ type: "uint256" }], [balances.get(to.toLowerCase()) ?? balance]);
        return encodeAbiParameters([{ type: "bool" }], [used.has((args[1] as string).toLowerCase())]);
      }
      if (method === "eth_getBalance") return "0x0";
      if (method === "eth_blockNumber") return "0x10";
      if (method === "eth_getLogs") return [];
      if (method === "eth_getTransactionReceipt") return null;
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
  book?: Ledger;
  dir?: string;
}

/** Hand-built clients for the home chain and any others, each answered by a fake chain. */
export function fakeChains(used: Set<string>, options: Pick<WorldOptions, "chains" | "homeBalance" | "homeBalances" | "env"> = {}): Chains {
  const registry = chainRegistry(options.env ?? {});
  const make = (id: number, balance?: bigint, balances?: Map<string, bigint>): Network => {
    const chain = chainOf(id, ["http://127.0.0.1:1"], registry);
    return { spec: specOf(registry, id) ?? null, chain, urls: [], reads: createPublicClient({ chain, transport: fakeChain(used, { chainId: id, balance, balances }) }) as PublicClient, writer: (account) => createWalletClient({ account, chain, transport: http("http://127.0.0.1:1") }) };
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

/** Whether `value` is written in plain text in any file under `dir`. */
export function onDisk(dir: string, value: string): string[] {
  const hits: string[] = [];
  const walk = (at: string) => {
    for (const name of readdirSync(at)) {
      const path = join(at, name);
      if (lstatSync(path).isDirectory()) walk(path);
      else if (readFileSync(path).includes(value)) hits.push(path);
    }
  };
  walk(dir);
  return hits;
}
