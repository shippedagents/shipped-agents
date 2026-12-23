import { hexToBytes, isHex } from "viem";
import type { PrivateKeyAccount } from "viem/accounts";

/**
 * The test wallet a runner workroom's pages see: an EIP-1193 provider in the page whose every call comes here through a
 * Playwright binding, so the page never holds the key. It signs sign-in messages and nothing that could move value.
 */

export const REFUSAL = "The Shipped test wallet signs sign-in messages only.";
/** The binding the page's provider calls. */
export const BINDING = "__shippedTestWallet";
export const WALLET_NAME = "Shipped test wallet";
export const WALLET_RDNS = "com.shippedagents.testwallet";

/** Methods that send, sign or authorize a transaction or a spend: refused with 4001 whatever their parameters. */
export const MOVES_VALUE: ReadonlySet<string> = new Set(["eth_sendTransaction", "eth_signTransaction", "eth_sendRawTransaction", "eth_sign", "wallet_sendCalls", "wallet_sendTransaction", "eth_sendUserOperation", "wallet_grantPermissions"]);
const ORDER_TYPES: ReadonlySet<string> = new Set(["Order", "OrderComponents"]);
const DETAIL_MAX = 500;
const CHAIN_ID = /^0x[0-9a-fA-F]{1,13}$/;

/** One session's wallet: the chain it is on, and the origins that asked for its account. */
export interface WalletState {
  chainId: number;
  connected: Set<string>;
}

export const freshWallet = (): WalletState => ({ chainId: 1, connected: new Set() });

export interface WalletAnswer {
  decision: "signed" | "refused" | "answered";
  /** What the evidence records: the message signed, the value answered, or why it was refused. */
  detail: string;
  result?: unknown;
  error?: { code: number; message: string };
  /** EIP-1193 events the page's provider emits before it returns. */
  events?: { event: "accountsChanged" | "chainChanged"; data: unknown }[];
}

const refused = (code: number, message: string, detail = message): WalletAnswer => ({ decision: "refused", detail, error: { code, message } });

/**
 * Why typed data may not be signed, or null when it may: a permit or an order by its primary type or any type's name,
 * or any field named spender. A sign-in message names none of them.
 */
export function typedDataRefusal(data: unknown): string | null {
  if (!data || typeof data !== "object") return "The typed data is not an object.";
  const { primaryType, types } = data as { primaryType?: unknown; types?: unknown };
  if (typeof primaryType !== "string" || !types || typeof types !== "object") return "The typed data names no primary type and types.";
  const names = [primaryType, ...Object.keys(types)];
  const named = names.find((name) => ORDER_TYPES.has(name) || /permit/i.test(name));
  if (named) return `It is a ${named}, which can authorize a spend.`;
  for (const [type, fields] of Object.entries(types)) {
    if (!Array.isArray(fields)) return `The typed data's type ${type} is not a list of fields.`;
    if (fields.some((field) => typeof field?.name === "string" && field.name.toLowerCase() === "spender")) return `Its type ${type} names a spender.`;
  }
  return null;
}

/** A personal_sign message as text: UTF-8 when its bytes are, otherwise their hex. */
function messageText(message: string): string {
  if (!isHex(message)) return message;
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(hexToBytes(message));
  } catch {
    return message;
  }
}

const cut = (text: string) => (text.length > DETAIL_MAX ? `${text.slice(0, DETAIL_MAX - 1)}…` : text);

/** The chain a wallet_switchEthereumChain or wallet_addEthereumChain asks for, or null when it names none it can take. */
function chainOf(params: unknown): number | null {
  const first = Array.isArray(params) ? params[0] : undefined;
  const id = (first as { chainId?: unknown } | undefined)?.chainId;
  if (typeof id !== "string" || !CHAIN_ID.test(id)) return null;
  const n = Number.parseInt(id, 16);
  return n > 0 && Number.isSafeInteger(n) ? n : null;
}

/**
 * The wallet's answer to one EIP-1193 request from a page at `origin`. Accounts and chains are answered, sign-in
 * messages signed, typed data signed unless it could authorize a spend, and everything that moves value refused.
 */
export async function answer(account: PrivateKeyAccount, state: WalletState, origin: string, method: string, params: unknown): Promise<WalletAnswer> {
  const list = Array.isArray(params) ? params : [];
  const hex = (n: number) => `0x${n.toString(16)}`;
  const ours = (value: unknown) => typeof value === "string" && value.toLowerCase() === account.address.toLowerCase();
  switch (method) {
    case "eth_requestAccounts": {
      const fresh = !state.connected.has(origin);
      state.connected.add(origin);
      return { decision: "answered", detail: `gave ${account.address}`, result: [account.address], ...(fresh ? { events: [{ event: "accountsChanged", data: [account.address] }] } : {}) };
    }
    case "eth_accounts": {
      const accounts = state.connected.has(origin) ? [account.address] : [];
      return { decision: "answered", detail: accounts.length ? `gave ${account.address}` : "gave no account: the page has not asked to connect", result: accounts };
    }
    case "eth_chainId":
      return { decision: "answered", detail: `chain ${state.chainId}`, result: hex(state.chainId) };
    case "net_version":
      return { decision: "answered", detail: `chain ${state.chainId}`, result: String(state.chainId) };
    case "wallet_switchEthereumChain":
    case "wallet_addEthereumChain": {
      const chain = chainOf(params);
      if (chain === null) return refused(-32602, "The request names no chain id the wallet can take.");
      const changed = chain !== state.chainId;
      state.chainId = chain;
      const verb = method === "wallet_addEthereumChain" ? "added and switched to" : "switched to";
      return { decision: "answered", detail: `${verb} chain ${chain}`, result: null, ...(changed ? { events: [{ event: "chainChanged", data: hex(chain) }] } : {}) };
    }
    case "personal_sign": {
      // The message comes first; a few older pages put the address first.
      const [a, b] = list;
      const message = ours(a) && !ours(b) ? b : a;
      const address = message === a ? b : a;
      if (typeof message !== "string") return refused(-32602, "personal_sign takes a message as its first parameter.");
      if (address !== undefined && !ours(address)) return refused(4100, `The Shipped test wallet holds one account, ${account.address}.`);
      const signature = await account.signMessage({ message: isHex(message) ? { raw: message } : message });
      return { decision: "signed", detail: cut(messageText(message)), result: signature };
    }
    case "eth_signTypedData_v4": {
      const [address, raw] = list;
      if (!ours(address)) return refused(4100, `The Shipped test wallet holds one account, ${account.address}.`);
      let data: unknown;
      try {
        data = typeof raw === "string" ? JSON.parse(raw) : raw;
      } catch {
        return refused(-32602, "The typed data is not JSON.");
      }
      const why = typedDataRefusal(data);
      if (why) return refused(4001, REFUSAL, cut(`${why} ${JSON.stringify(data)}`));
      const typed = data as { domain?: Record<string, unknown>; types: Record<string, { name: string; type: string }[]>; primaryType: string; message: Record<string, unknown> };
      let signature: string;
      try {
        signature = await account.signTypedData({ domain: typed.domain ?? {}, types: typed.types, primaryType: typed.primaryType, message: typed.message } as Parameters<PrivateKeyAccount["signTypedData"]>[0]);
      } catch (error) {
        return refused(-32602, "The typed data could not be signed as EIP-712.", cut(`The typed data could not be signed as EIP-712: ${(error as Error).message.split("\n")[0]}`));
      }
      return { decision: "signed", detail: cut(`${typed.primaryType} ${JSON.stringify(typed.message)}`), result: signature };
    }
    default:
      if (MOVES_VALUE.has(method)) return refused(4001, REFUSAL, `${method} refused: ${REFUSAL}`);
      return refused(4200, `The Shipped test wallet does not support ${method.slice(0, 60)}.`);
  }
}

/** A small square as the wallet's EIP-6963 icon, which must be a data URI. */
const ICON = `data:image/svg+xml;base64,${Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><rect width="32" height="32" rx="6" fill="#111"/><path d="M9 16h14M16 9v14" stroke="#fff" stroke-width="3"/></svg>').toString("base64")}`;

/**
 * The provider each frame gets before its own scripts run: window.ethereum, announced by EIP-6963 too. Its request()
 * hands the call to the binding and emits the events the answer carries.
 */
export function providerScript(uuid: string): string {
  const info = { uuid, name: WALLET_NAME, icon: ICON, rdns: WALLET_RDNS };
  return `(() => {
  if (window.ethereum && window.ethereum.isShippedTestWallet) return;
  const info = Object.freeze(${JSON.stringify(info)});
  const listeners = new Map();
  const emit = (event, data) => {
    for (const listener of [...(listeners.get(event) || [])]) {
      try { listener(data); } catch (error) { setTimeout(() => { throw error; }); }
    }
  };
  const provider = {
    isShippedTestWallet: true,
    chainId: null,
    selectedAddress: null,
    isConnected: () => true,
    async request(args) {
      if (!args || typeof args.method !== "string") throw Object.assign(new Error("A request names its method."), { code: -32600 });
      const answer = await window[${JSON.stringify(BINDING)}]({ method: args.method, params: args.params === undefined ? [] : args.params });
      for (const { event, data } of answer.events || []) {
        if (event === "accountsChanged") provider.selectedAddress = data[0] || null;
        if (event === "chainChanged") provider.chainId = data;
        emit(event, data);
      }
      if (answer.error) throw Object.assign(new Error(answer.error.message), { code: answer.error.code });
      return answer.result;
    },
    enable() { return provider.request({ method: "eth_requestAccounts" }); },
    on(event, listener) { listeners.set(event, [...(listeners.get(event) || []), listener]); return provider; },
    removeListener(event, listener) { listeners.set(event, (listeners.get(event) || []).filter((l) => l !== listener)); return provider; },
  };
  provider.off = provider.removeListener;
  provider.addListener = provider.on;
  window.ethereum = provider;
  const detail = Object.freeze({ info, provider });
  const announce = () => window.dispatchEvent(new CustomEvent("eip6963:announceProvider", { detail }));
  window.addEventListener("eip6963:requestProvider", announce);
  announce();
})();`;
}
