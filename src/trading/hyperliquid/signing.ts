import { concat, hexToBytes, keccak256, numberToBytes, parseSignature, zeroAddress, type Address, type Hex, type LocalAccount } from "viem";
import type { Network } from "../mandate.ts";
import { VenueError, type Action, type Market, type OrderIntent, type Tif } from "../venue.ts";
import { pack, type Packable } from "./msgpack.ts";

/**
 * Hyperliquid's two signing schemes as its Python SDK implements them (hyperliquid/utils/signing.py): L1 actions signed
 * as a phantom agent over the action's hash, and the user-signed approveAgent a client's own wallet signs. The SDK's
 * test vectors in test/hyperliquid.test.ts hold every byte of it.
 */

export interface Signature {
  r: Hex;
  s: Hex;
  v: number;
}

const MAX_U64 = (1n << 64n) - 1n;

function u64(n: number | bigint, what: string): Uint8Array {
  const v = BigInt(n);
  if (v < 0n || v > MAX_U64) throw new Error(`The ${what} ${n} is outside 64 bits.`);
  return numberToBytes(v, { size: 8 });
}

/** keccak256 over the packed action, the nonce, the vault or its absence, and the expiry when there is one. */
export function actionHash(action: Packable, vaultAddress: Address | null, nonce: number | bigint, expiresAfter: number | bigint | null): Hex {
  const parts = [pack(action), u64(nonce, "nonce")];
  if (vaultAddress === null) parts.push(Uint8Array.of(0));
  else {
    const vault = hexToBytes(vaultAddress);
    if (vault.length !== 20) throw new Error(`${vaultAddress} is not an address.`);
    parts.push(Uint8Array.of(1), vault);
  }
  if (expiresAfter !== null) parts.push(Uint8Array.of(0), u64(expiresAfter, "expiry"));
  return keccak256(concat(parts));
}

/** The EIP-712 message an L1 action is signed as: a phantom agent whose connection id is the action's hash. */
export function l1TypedData(hash: Hex, network: Network) {
  return {
    domain: { name: "Exchange", version: "1", chainId: 1337, verifyingContract: zeroAddress },
    types: { Agent: [{ name: "source", type: "string" }, { name: "connectionId", type: "bytes32" }] },
    primaryType: "Agent",
    message: { source: network === "mainnet" ? "a" : "b", connectionId: hash },
  } as const;
}

export function splitSignature(signature: Hex): Signature {
  const { r, s, v, yParity } = parseSignature(signature);
  return { r, s, v: v === undefined ? 27 + yParity : Number(v) };
}

/** Signs an L1 action for the account that approved `account`. Never for a vault or a subaccount. */
export async function signL1(account: LocalAccount, action: Packable, nonce: number, network: Network, expiresAfter: number | null): Promise<Signature> {
  return splitSignature(await account.signTypedData(l1TypedData(actionHash(action, null, nonce, expiresAfter), network)));
}

export interface AgentApproval {
  agentAddress: Address;
  /** "" approves the account's one unnamed API wallet; a name replaces the named one it matches. */
  agentName: string;
  nonce: number;
  network: Network;
  /** The chain the client's wallet signs on, as hex: "0x66eee" in the SDK, "0xa4b1" for Arbitrum. */
  signatureChainId: Hex;
}

const chainName = (network: Network) => (network === "mainnet" ? "Mainnet" : "Testnet");

/**
 * What a client's wallet signs to approve `agentAddress` as an API wallet for its account. The address is lowercased,
 * as the signing docs advise.
 */
export function approveAgentTypedData({ agentAddress, agentName, nonce, network, signatureChainId }: AgentApproval) {
  return {
    domain: { name: "HyperliquidSignTransaction", version: "1", chainId: Number(BigInt(signatureChainId)), verifyingContract: zeroAddress },
    types: {
      "HyperliquidTransaction:ApproveAgent": [
        { name: "hyperliquidChain", type: "string" },
        { name: "agentAddress", type: "address" },
        { name: "agentName", type: "string" },
        { name: "nonce", type: "uint64" },
      ],
    },
    primaryType: "HyperliquidTransaction:ApproveAgent",
    message: { hyperliquidChain: chainName(network), agentAddress: agentAddress.toLowerCase() as Address, agentName, nonce: BigInt(nonce) },
  } as const;
}

/** The approveAgent action posted with that signature. An unnamed approval posts no agentName, as the SDK does. */
export function approveAgentAction(approval: AgentApproval) {
  return {
    type: "approveAgent",
    agentAddress: approval.agentAddress.toLowerCase(),
    ...(approval.agentName ? { agentName: approval.agentName } : {}),
    nonce: approval.nonce,
    signatureChainId: approval.signatureChainId,
    hyperliquidChain: chainName(approval.network),
  };
}

const DECIMAL = /^(-?)(\d+)(?:\.(\d+))?$/;

/** A decimal string as the SDK's float_to_wire writes it: no exponent, no trailing zeros, at most 8 decimals. */
export function wire(decimal: string): string {
  const m = typeof decimal === "string" ? DECIMAL.exec(decimal) : null;
  if (!m) throw new VenueError("bad_order", `${JSON.stringify(decimal)} is not a decimal number.`);
  const whole = m[2]!.replace(/^0+(?=\d)/, "");
  const fraction = (m[3] ?? "").replace(/0+$/, "");
  if (fraction.length > 8) throw new VenueError("bad_order", `${decimal} has ${fraction.length} decimals, and Hyperliquid takes at most 8.`);
  const out = fraction ? `${whole}.${fraction}` : whole;
  return m[1] && out !== "0" ? `-${out}` : out;
}

const TIFS: readonly Tif[] = ["Gtc", "Ioc", "Alo"];

function asset(market: Market): number {
  if (!Number.isSafeInteger(market?.asset) || market.asset < 0) throw new VenueError("bad_order", "The market carries no asset id.");
  return market.asset;
}

function flag(value: boolean, what: string): boolean {
  if (typeof value !== "boolean") throw new VenueError("bad_order", `${what} is true or false.`);
  return value;
}

const CLOID = /^0x[0-9a-f]{32}$/;

function orderWire(o: OrderIntent) {
  if (!TIFS.includes(o.tif)) throw new VenueError("bad_order", `${JSON.stringify(o.tif)} is not a time in force: use Gtc, Ioc or Alo.`);
  // The client order id goes last, as the SDK adds it.
  return { a: asset(o.market), b: flag(o.buy, "buy"), p: wire(o.price), s: wire(o.size), r: flag(o.reduceOnly, "reduceOnly"), t: { limit: { tif: o.tif } }, ...(o.cloid !== undefined ? { c: cloidOf(o.cloid) } : {}) };
}

function refuse(action: never): never {
  const kind = (action as { kind?: unknown } | null)?.kind;
  throw new VenueError("action_not_allowed", `${JSON.stringify(kind ?? null)} is not an action the desk signs: it signs orders, cancels and margin settings only.`);
}

function cloidOf(value: unknown): `0x${string}` {
  if (typeof value !== "string" || !CLOID.test(value)) throw new VenueError("bad_order", `${JSON.stringify(value)} is not a client order id: 0x and 32 lowercase hex characters.`);
  return value as `0x${string}`;
}

/**
 * The wire form of the only actions the desk signs, keys in the SDK's order: "order" with grouping "na", "cancel" by
 * order id, "cancelByCloid" by client order id, and "updateLeverage". Each is built field by field from the intent, so
 * nothing else an action object carries (a builder, a vault) can reach a signature; a client order id is checked to be
 * one before it is.
 */
export function wireAction(action: Action): Packable {
  switch (action?.kind) {
    case "order":
      if (!Array.isArray(action.orders) || action.orders.length === 0) throw new VenueError("bad_order", "An order action carries at least one order.");
      return { type: "order", orders: action.orders.map(orderWire), grouping: "na" };
    case "cancel": {
      if (!Array.isArray(action.cancels) || action.cancels.length === 0) throw new VenueError("bad_order", "A cancel action carries at least one order to cancel.");
      const byCloid = action.cancels.map((c) => c !== null && typeof c === "object" && "cloid" in c);
      if (byCloid.some((b) => b !== byCloid[0])) throw new VenueError("bad_order", "A cancel action names every order by its id, or every order by its client order id.");
      if (byCloid[0]) return { type: "cancelByCloid", cancels: action.cancels.map((c) => ({ asset: asset(c.market), cloid: cloidOf((c as { cloid: unknown }).cloid) })) };
      return {
        type: "cancel",
        cancels: action.cancels.map((c) => {
          const oid = (c as { oid: unknown }).oid;
          if (!Number.isSafeInteger(oid) || (oid as number) < 0) throw new VenueError("bad_order", `${JSON.stringify(oid)} is not an order id.`);
          return { a: asset(c.market), o: oid as number };
        }),
      };
    }
    case "leverage":
      if (!Number.isSafeInteger(action.leverage) || action.leverage < 1) throw new VenueError("bad_order", `Leverage is a whole number from 1, and ${JSON.stringify(action.leverage)} is not.`);
      return { type: "updateLeverage", asset: asset(action.market), isCross: flag(action.cross, "cross"), leverage: action.leverage };
    default:
      return refuse(action);
  }
}
