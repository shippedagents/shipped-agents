// The development wallet's page script (ops/dev-wallet.ts bundles it, with DEV_WALLET filled in, for a scripted desk's
// own pages): an EIP-1193 provider announced the way browser wallets announce themselves (EIP-6963). It signs with the
// desk's throwaway client key and refuses everything outside the fork: typed data for another chain, a transaction
// anywhere but the fork's endpoint, a message that does not name this desk, and any other way of signing.
import { getAddress, hexToString, isHex, numberToHex, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";

declare const DEV_WALLET: { key: Hex; chainId: number; rpc: string; desk: string };

const { key, chainId, rpc, desk } = DEV_WALLET;
const account = privateKeyToAccount(key);
const NAME = "Development wallet (fork only)";
const ICON =
  "data:image/svg+xml;base64," +
  btoa('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><rect width="32" height="32" rx="8" fill="#050506"/><path d="M9 9h8a7 7 0 0 1 0 14H9z" fill="none" stroke="#d6b25e" stroke-width="2.5"/></svg>');

class WalletError extends Error {
  readonly code: number;
  readonly data: unknown;
  constructor(code: number, message: string, data?: unknown) {
    super(message);
    this.code = code;
    this.data = data;
  }
}

const UNAUTHORIZED = 4100;
const UNSUPPORTED = 4200;

let next = 0;
async function fork(method: string, params: unknown[] = []): Promise<unknown> {
  const response = await fetch(rpc, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: ++next, method, params }) });
  const answer = (await response.json()) as { result?: unknown; error?: { code: number; message: string; data?: unknown } };
  if (answer.error) throw new WalletError(answer.error.code, answer.error.message, answer.error.data);
  return answer.result;
}

function ours(from: unknown) {
  if (typeof from !== "string" || getAddress(from) !== account.address) throw new WalletError(UNAUTHORIZED, `${NAME} holds ${account.address} only.`);
}

function onFork(id: unknown) {
  if (Number(id) !== chainId) throw new WalletError(UNAUTHORIZED, `${NAME} signs for the fork only, chain ${chainId}; this asks for chain ${String(id)}.`);
}

type Fields = Record<string, { name: string; type: string }[]>;

/** Typed data as JSON carries integers as strings or numbers; viem signs them as bigints, structs and arrays included. */
function integers(types: Fields, type: string, value: unknown): unknown {
  const array = type.match(/^(.+)\[\d*\]$/);
  if (array) return (value as unknown[]).map((v) => integers(types, array[1]!, v));
  const fields = types[type];
  if (fields) return Object.fromEntries(fields.map((f) => [f.name, integers(types, f.type, (value as Record<string, unknown>)[f.name])]));
  return /^u?int\d*$/.test(type) && (typeof value === "string" || typeof value === "number") ? BigInt(value) : value;
}

interface Request {
  from?: string;
  to?: Hex;
  data?: Hex;
  input?: Hex;
  value?: Hex;
  gas?: Hex;
  nonce?: Hex;
  chainId?: Hex;
}

async function send(tx: Request): Promise<unknown> {
  ours(tx.from ?? account.address);
  if (tx.chainId !== undefined) onFork(tx.chainId);
  const data = tx.data ?? tx.input;
  const [nonce, gas, price] = await Promise.all([
    tx.nonce ?? fork("eth_getTransactionCount", [account.address, "pending"]),
    tx.gas ?? fork("eth_estimateGas", [{ from: account.address, to: tx.to, data, value: tx.value }]).then((g) => numberToHex((BigInt(g as Hex) * 6n) / 5n)),
    fork("eth_gasPrice"),
  ]);
  const raw = await account.signTransaction({ type: "eip1559", chainId, to: tx.to, data, value: tx.value ? BigInt(tx.value) : undefined, nonce: Number(nonce), gas: BigInt(gas as Hex), maxFeePerGas: BigInt(price as Hex) * 2n, maxPriorityFeePerGas: 0n });
  return fork("eth_sendRawTransaction", [raw]);
}

async function request({ method, params = [] }: { method: string; params?: unknown }): Promise<unknown> {
  const args = params as unknown[];
  switch (method) {
    case "eth_requestAccounts":
    case "eth_accounts":
      return [account.address];
    case "eth_chainId":
      return numberToHex(chainId);
    case "net_version":
      return String(chainId);
    case "wallet_switchEthereumChain":
    case "wallet_addEthereumChain":
      onFork((args[0] as { chainId?: string } | undefined)?.chainId);
      return null;
    case "personal_sign": {
      const [data, from] = args as [Hex, string];
      ours(from);
      const text = isHex(data) ? hexToString(data) : String(data);
      if (!text.includes(`\nDesk ${desk}\n`)) throw new WalletError(UNAUTHORIZED, `${NAME} signs only messages that name this desk, ${desk}.`);
      return account.signMessage({ message: isHex(data) ? { raw: data } : text });
    }
    case "eth_signTypedData_v4": {
      const [from, json] = args as [string, string];
      ours(from);
      const typed = (typeof json === "string" ? JSON.parse(json) : json) as { domain: Record<string, unknown>; types: Fields; primaryType: string; message: Record<string, unknown> };
      onFork(typed.domain.chainId);
      const { EIP712Domain: _, ...types } = typed.types;
      return account.signTypedData({ domain: { ...typed.domain, chainId } as never, types, primaryType: typed.primaryType, message: integers(types, typed.primaryType, typed.message) as never });
    }
    case "eth_sendTransaction":
      return send(args[0] as Request);
  }
  if (/sign/i.test(method) || !/^(eth|net|web3)_/.test(method)) throw new WalletError(UNSUPPORTED, `${NAME} does not do ${method}.`);
  return fork(method, args);
}

const listeners = new Map<string, Set<(...args: unknown[]) => void>>();
const provider = {
  request,
  on: (event: string, listener: (...args: unknown[]) => void) => void (listeners.get(event) ?? listeners.set(event, new Set()).get(event)!).add(listener),
  removeListener: (event: string, listener: (...args: unknown[]) => void) => void listeners.get(event)?.delete(listener),
};
const info = Object.freeze({ uuid: "6f1c3a52-8d0e-4b7a-9c21-5e4f7a0b2d19", name: NAME, icon: ICON, rdns: "com.shippedagents.devwallet" });
const page = globalThis as unknown as EventTarget;
const announce = () => page.dispatchEvent(new CustomEvent("eip6963:announceProvider", { detail: Object.freeze({ info, provider }) }));
page.addEventListener("eip6963:requestProvider", announce);
announce();
