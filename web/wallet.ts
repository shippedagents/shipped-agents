import { getAddress, isAddress, type Address } from "viem";
import { EXPLORER } from "@shippedcalls/sdk";
import type { Eip1193 } from "../src/client.ts";
import { chainName } from "./format.ts";

/**
 * Browser wallets: discovered with EIP-6963, with `window.ethereum` as the fallback for wallets that do not announce
 * themselves. Another connector (WalletConnect needs a project allow-list Shipped controls) plugs in by adding an
 * entry with its own EIP-1193 provider to `providers`; nothing else here changes.
 */
export interface Provider extends Eip1193 {
  on?(event: string, listener: (...args: never[]) => void): void;
  removeListener?(event: string, listener: (...args: never[]) => void): void;
}

export interface Announced {
  info: { uuid: string; name: string; icon: string; rdns: string };
  provider: Provider;
}

export type Status = "detecting" | "none" | "idle" | "connecting" | "connected" | "locked";

export interface WalletState {
  status: Status;
  providers: Announced[];
  chosen: Announced | null;
  account: Address | null;
  chainId: number | null;
  /** The last thing that went wrong while connecting, in the wallet's own words. */
  error: unknown;
}

const REMEMBER = "sa:wallet";
const FALLBACK = "injected";

type Listener = (state: WalletState) => void;

export function createWallets(win: Window & { ethereum?: Provider } = window) {
  let state: WalletState = { status: "detecting", providers: [], chosen: null, account: null, chainId: null, error: null };
  const listeners = new Set<Listener>();
  let detach: (() => void) | null = null;

  const set = (next: Partial<WalletState>) => {
    state = { ...state, ...next };
    for (const listener of listeners) listener(state);
  };

  const remembered = () => {
    try {
      return win.localStorage.getItem(REMEMBER);
    } catch {
      return null;
    }
  };
  const remember = (rdns: string | null) => {
    try {
      if (rdns) win.localStorage.setItem(REMEMBER, rdns);
      else win.localStorage.removeItem(REMEMBER);
    } catch {
      // Without storage the wallet is asked again on the next visit; nothing else depends on it.
    }
  };

  const toChain = (value: unknown) => (typeof value === "string" ? Number.parseInt(value, 16) : typeof value === "number" ? value : null);
  const firstAccount = (accounts: unknown) => (Array.isArray(accounts) && typeof accounts[0] === "string" && isAddress(accounts[0], { strict: false }) ? getAddress(accounts[0]) : null);

  function watch(entry: Announced) {
    detach?.();
    const onAccounts = (accounts: unknown) => {
      const account = firstAccount(accounts);
      set(account ? { account, status: "connected" } : { account: null, status: "locked" });
    };
    const onChain = (chainId: unknown) => set({ chainId: toChain(chainId) });
    const onDisconnect = () => set({ account: null, status: "locked" });
    entry.provider.on?.("accountsChanged", onAccounts as never);
    entry.provider.on?.("chainChanged", onChain as never);
    entry.provider.on?.("disconnect", onDisconnect as never);
    detach = () => {
      entry.provider.removeListener?.("accountsChanged", onAccounts as never);
      entry.provider.removeListener?.("chainChanged", onChain as never);
      entry.provider.removeListener?.("disconnect", onDisconnect as never);
    };
  }

  /** Reconnects silently to the wallet used last time, if it still grants this site its accounts. */
  async function resume(entry: Announced) {
    try {
      const [accounts, chainId] = await Promise.all([entry.provider.request({ method: "eth_accounts" }), entry.provider.request({ method: "eth_chainId" })]);
      const account = firstAccount(accounts);
      watch(entry);
      set({ chosen: entry, account, chainId: toChain(chainId), status: account ? "connected" : "idle" });
    } catch {
      set({ status: "idle" });
    }
  }

  function add(entry: Announced) {
    if (state.providers.some((p) => p.info.uuid === entry.info.uuid || (p.info.rdns === entry.info.rdns && entry.info.rdns !== FALLBACK))) return;
    // A wallet that also announces itself replaces the anonymous window.ethereum entry for the same provider.
    const providers = [...state.providers.filter((p) => !(p.info.rdns === FALLBACK && p.provider === entry.provider)), entry];
    set({ providers, status: state.status === "detecting" || state.status === "none" ? "idle" : state.status });
    if (!state.chosen && remembered() === entry.info.rdns) void resume(entry);
  }

  function start() {
    const onAnnounce = (event: Event) => {
      const detail = (event as CustomEvent<Announced>).detail;
      if (detail?.provider && typeof detail.provider.request === "function" && detail.info?.uuid) add(detail);
    };
    win.addEventListener("eip6963:announceProvider", onAnnounce);
    win.dispatchEvent(new Event("eip6963:requestProvider"));
    // Wallets that predate EIP-6963 only set window.ethereum; give announcing wallets a moment first.
    win.setTimeout(() => {
      const injected = win.ethereum;
      if (injected && typeof injected.request === "function" && !state.providers.some((p) => p.provider === injected)) {
        add({ info: { uuid: FALLBACK, name: "Browser wallet", icon: "", rdns: FALLBACK }, provider: injected });
      }
      if (state.providers.length === 0) set({ status: "none" });
    }, 400);
    return () => win.removeEventListener("eip6963:announceProvider", onAnnounce);
  }

  async function connect(entry: Announced) {
    set({ status: "connecting", chosen: entry, error: null });
    try {
      const accounts = await entry.provider.request({ method: "eth_requestAccounts" });
      const chainId = toChain(await entry.provider.request({ method: "eth_chainId" }));
      const account = firstAccount(accounts);
      watch(entry);
      remember(entry.info.rdns);
      set({ account, chainId, status: account ? "connected" : "locked" });
      return account;
    } catch (error) {
      set({ status: "idle", error, chosen: null });
      throw error;
    }
  }

  function disconnect() {
    detach?.();
    detach = null;
    remember(null);
    set({ chosen: null, account: null, chainId: null, status: state.providers.length ? "idle" : "none", error: null });
  }

  /**
   * Moves the wallet to the desk's chain. A wallet that does not know the chain is asked to add it with the public
   * RPC endpoints the desk names, then to switch.
   */
  async function switchTo(chainId: number, rpcUrls: readonly string[]) {
    const provider = state.chosen?.provider;
    if (!provider) throw new Error("Connect a wallet first.");
    const hex = `0x${chainId.toString(16)}`;
    try {
      await provider.request({ method: "wallet_switchEthereumChain", params: [{ chainId: hex }] });
    } catch (error) {
      const code = (error as { code?: number }).code ?? (error as { data?: { originalError?: { code?: number } } }).data?.originalError?.code;
      if (code !== 4902 && !/unrecognized|not been added|unknown chain/i.test((error as Error).message ?? "")) throw error;
      await provider.request({
        method: "wallet_addEthereumChain",
        params: [{ chainId: hex, chainName: chainName(chainId), nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 }, rpcUrls: [...rpcUrls], ...(chainId === 4663 ? { blockExplorerUrls: [EXPLORER] } : {}) }],
      });
      await provider.request({ method: "wallet_switchEthereumChain", params: [{ chainId: hex }] });
    }
    set({ chainId: toChain(await provider.request({ method: "eth_chainId" })) });
  }

  return {
    get: () => state,
    subscribe(listener: Listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    start,
    connect,
    disconnect,
    switchTo,
  };
}

export type Wallets = ReturnType<typeof createWallets>;
