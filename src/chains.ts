import { getAddress, isAddress, zeroAddress, type Address } from "viem";
import { RPC_URLS, USDG } from "@shippedcalls/sdk";

export const ROBINHOOD = 4663;
export const BASE = 8453;
export const USDC_BASE: Address = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";

export interface Domain {
  name: string;
  version: string;
}

export interface AssetSpec {
  symbol: string;
  /** The token contract, or the zero address for the chain's own ETH. */
  address: Address;
  decimals: number;
  /** The EIP-712 domain its EIP-3009 authorizations are signed under. Null when it has none, as ETH has none. */
  domain: Domain | null;
  /** A dollar stablecoin, counted at one dollar a token in the agent's dollar total. */
  dollar: boolean;
}

export interface ChainSpec {
  id: number;
  name: string;
  /** What the model writes to name the chain, as pay_transfer's `chain`. */
  slug: string;
  rpc: readonly string[];
  explorer: string | null;
  assets: readonly AssetSpec[];
  /**
   * Whether agents hold ETH here to send transactions of their own. Without it an agent pays on this chain only by
   * signing EIP-3009 authorizations, which the seller submits and pays the gas for.
   */
  gas: boolean;
  /** The least ETH an agent keeps here when `gas` is on, in wei. */
  minGas: bigint;
}

export interface Registry {
  chains: ReadonlyMap<number, ChainSpec>;
  /** The chains agents pay on, besides the home chain, which is always connected. */
  pay: readonly number[];
}

const eth = (): AssetSpec => ({ symbol: "ETH", address: zeroAddress, decimals: 18, domain: null, dollar: false });

/**
 * Every value here was read from the chain on 2026-11-29: each token's `name()`, `version()` (USDG's reverts, so its
 * version was matched through `DOMAIN_SEPARATOR()`), `symbol()` and `decimals()`, and each domain recomputed and
 * compared with the contract's `DOMAIN_SEPARATOR()`. `verifyDomains` in chain.ts repeats the comparison at boot.
 */
const KNOWN: readonly ChainSpec[] = [
  {
    id: ROBINHOOD,
    name: "Robinhood Chain",
    slug: "robinhood",
    rpc: RPC_URLS,
    explorer: "https://robinhoodchain.blockscout.com",
    assets: [{ symbol: "USDG", address: USDG, decimals: 6, domain: { name: "Global Dollar", version: "1" }, dollar: true }, eth()],
    gas: true,
    minGas: 50_000_000_000_000n,
  },
  {
    id: BASE,
    name: "Base",
    slug: "base",
    // Base's own endpoints are rate limited and best effort; production puts a paid endpoint first in SA_RPC_URL_8453.
    rpc: ["https://mainnet.base.org", "https://base-rpc.publicnode.com"],
    explorer: "https://basescan.org",
    assets: [{ symbol: "USDC", address: USDC_BASE, decimals: 6, domain: { name: "USD Coin", version: "2" }, dollar: true }, eth()],
    gas: false,
    minGas: 10_000_000_000_000n,
  },
];

export class RegistryError extends Error {}

const urls = (value: string) => value.split(",").map((url) => url.trim()).filter(Boolean);

function asset(chainId: number, raw: unknown): AssetSpec {
  const a = raw as Partial<Record<keyof AssetSpec, unknown>>;
  const where = `SA_CHAINS: an asset on chain ${chainId}`;
  if (typeof a.symbol !== "string" || !/^[A-Za-z0-9.]{1,12}$/.test(a.symbol)) throw new RegistryError(`${where} needs a symbol of up to 12 letters and digits.`);
  if (typeof a.address !== "string" || !isAddress(a.address, { strict: false })) throw new RegistryError(`${where} (${a.symbol}) needs an address.`);
  if (!Number.isInteger(a.decimals) || (a.decimals as number) < 0 || (a.decimals as number) > 36) throw new RegistryError(`${where} (${a.symbol}) needs decimals from 0 to 36.`);
  const domain = a.domain === undefined || a.domain === null ? null : (a.domain as Partial<Domain>);
  if (domain && (typeof domain.name !== "string" || typeof domain.version !== "string" || !domain.name || !domain.version)) throw new RegistryError(`${where} (${a.symbol}) has a domain without a name and version.`);
  return { symbol: a.symbol, address: getAddress(a.address), decimals: a.decimals as number, domain: domain ? { name: domain.name!, version: domain.version! } : null, dollar: a.dollar === true };
}

/** A chain from `SA_CHAINS`, laid over the known chain with the same id when there is one. */
function overlay(raw: unknown): ChainSpec {
  const c = raw as Partial<Record<keyof ChainSpec, unknown>>;
  if (!Number.isInteger(c.id) || (c.id as number) <= 0) throw new RegistryError("SA_CHAINS: every chain needs a whole-number id.");
  const id = c.id as number;
  const base = KNOWN.find((k) => k.id === id);
  const name = c.name ?? base?.name;
  const slug = c.slug ?? base?.slug;
  if (typeof name !== "string" || !name) throw new RegistryError(`SA_CHAINS: chain ${id} needs a name.`);
  if (typeof slug !== "string" || !/^[a-z][a-z0-9-]{0,31}$/.test(slug)) throw new RegistryError(`SA_CHAINS: chain ${id} needs a slug of lowercase letters, digits and dashes.`);
  const explorer = c.explorer === undefined ? (base?.explorer ?? null) : c.explorer;
  if (explorer !== null && (typeof explorer !== "string" || !explorer.startsWith("https://"))) throw new RegistryError(`SA_CHAINS: chain ${id}'s explorer is an https URL.`);
  const assets = c.assets === undefined ? base?.assets : (c.assets as unknown[]).map((a) => asset(id, a));
  if (!assets) throw new RegistryError(`SA_CHAINS: chain ${id} needs its assets.`);
  if (c.gas !== undefined && typeof c.gas !== "boolean") throw new RegistryError(`SA_CHAINS: chain ${id}'s gas is true or false.`);
  const minGas = c.minGas === undefined ? (base?.minGas ?? 0n) : BigInt(String(c.minGas));
  return { id, name, slug, rpc: Array.isArray(c.rpc) ? c.rpc.map(String) : (base?.rpc ?? []), explorer, assets, gas: (c.gas as boolean | undefined) ?? base?.gas ?? false, minGas };
}

function validate(spec: ChainSpec) {
  const symbols = new Set<string>();
  const addresses = new Set<string>();
  for (const a of spec.assets) {
    if (symbols.has(a.symbol)) throw new RegistryError(`${spec.name} lists ${a.symbol} twice.`);
    if (addresses.has(a.address)) throw new RegistryError(`${spec.name} lists ${a.address} twice.`);
    symbols.add(a.symbol);
    addresses.add(a.address);
    const native = a.address === zeroAddress;
    if (native && (a.decimals !== 18 || a.domain || a.dollar)) throw new RegistryError(`${spec.name}'s native asset has 18 decimals, no signing domain and is not a dollar.`);
    if (a.dollar && a.decimals > 18) throw new RegistryError(`${a.symbol} on ${spec.name} has ${a.decimals} decimals; a dollar stablecoin may have at most 18.`);
  }
  for (const url of spec.rpc) if (!/^(https?|wss?):\/\//.test(url)) throw new RegistryError(`An RPC endpoint for ${spec.name} is not an http or websocket URL.`);
}

/**
 * The chains agents may pay on. Env:
 * - `SA_CHAINS`: JSON array of chains to add, or to change a known one by id (`{ "id": 8453, "gas": true }`): `id`,
 *   `name`, `slug`, `explorer`, `assets` (`symbol`, `address`, `decimals`, `domain` `{ name, version }`, `dollar`),
 *   `gas`, `minGas` (wei). A third chain is one entry here, its RPC in `SA_RPC_URL_<id>`, and a rule in `SA_CAPS`.
 * - `SA_PAY_CHAINS`: the ids agents pay on besides the home chain, comma-separated (default: every chain listed).
 * - `SA_RPC_URL_<id>`: RPC endpoints for that chain, comma-separated, tried in order. Never printed. The home chain's
 *   endpoints come from `SA_RPC_URL`.
 */
export function chainRegistry(env: NodeJS.ProcessEnv = process.env): Registry {
  const chains = new Map<number, ChainSpec>(KNOWN.map((spec) => [spec.id, spec]));
  if (env.SA_CHAINS) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(env.SA_CHAINS);
    } catch {
      throw new RegistryError("SA_CHAINS is not JSON.");
    }
    if (!Array.isArray(parsed)) throw new RegistryError("SA_CHAINS is a JSON array of chains.");
    for (const raw of parsed) {
      const spec = overlay(raw);
      chains.set(spec.id, spec);
    }
  }
  for (const [id, spec] of chains) {
    const rpc = env[`SA_RPC_URL_${id}`];
    const next = rpc ? { ...spec, rpc: urls(rpc) } : spec;
    validate(next);
    chains.set(id, Object.freeze({ ...next, assets: Object.freeze(next.assets.map((a) => Object.freeze({ ...a }))) }));
  }
  const slugs = new Set<string>();
  for (const spec of chains.values()) {
    if (slugs.has(spec.slug)) throw new RegistryError(`Two chains are called ${spec.slug}.`);
    slugs.add(spec.slug);
  }
  const pay = env.SA_PAY_CHAINS === undefined ? [...chains.keys()] : urls(env.SA_PAY_CHAINS).map(Number);
  for (const id of pay) if (!chains.has(id)) throw new RegistryError(`SA_PAY_CHAINS names chain ${id}, which no chain spec describes. Add it to SA_CHAINS.`);
  return Object.freeze({ chains, pay: Object.freeze([...new Set(pay)]) });
}

export const specOf = (registry: Registry, chainId: number) => registry.chains.get(chainId);

export function assetOf(registry: Registry, chainId: number, address: Address): AssetSpec | undefined {
  const wanted = getAddress(address);
  return registry.chains.get(chainId)?.assets.find((a) => a.address === wanted);
}

/** The pinned EIP-712 domain of an EIP-3009 token, or null for a token the registry does not pin one for. */
export const domainOf = (registry: Registry, chainId: number, address: Address): Domain | null => assetOf(registry, chainId, address)?.domain ?? null;

export const chainName = (registry: Registry, chainId: number) => registry.chains.get(chainId)?.name ?? `chain ${chainId}`;
