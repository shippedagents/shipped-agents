import type { Address } from "viem";
import { RPC_URLS } from "@shippedcalls/sdk";
import { createClient, type DeskConfig, type Eip1193, type SeatSession, type SessionStore, type ShippedAgents, type Step } from "../src/client.ts";
import { refusal } from "../src/client/http.ts";
import { jobs } from "./jobs.ts";
import { runCheck } from "./runcheck.ts";

/** What the desk serves the app beside its API: the public RPC endpoints the page may read the chain through. */
export interface Settings {
  rpc: string[];
}

export async function loadDesk(origin: string): Promise<{ config: DeskConfig; settings: Settings }> {
  const get = async <T>(path: string): Promise<T> => {
    const response = await fetch(`${origin}${path}`, { headers: { accept: "application/json" } });
    if (!response.ok) throw refusal(response.status, await response.text(), response.headers, origin);
    return (await response.json()) as T;
  };
  const [config, settings] = await Promise.all([get<DeskConfig>("/v1/config"), get<Partial<Settings>>("/web/settings.json").catch((): Partial<Settings> => ({}))]);
  const rpc = settings.rpc?.length ? settings.rpc : config.chainId === 4663 ? [...RPC_URLS] : [];
  return { config, settings: { rpc } };
}

/** Seconds a cached seat read proof is reused: the desk accepts one for five minutes (`READ_WINDOW`). */
const READ_REUSE = 270;

/**
 * A wallet for seat reads only: the client signs a fresh read proof per request, which would put a wallet prompt in
 * front of every list. Reads are timed to one moment every few minutes, and the proof for that moment is reused.
 */
function readerWallet(provider: Eip1193) {
  let at = 0;
  const signed = new Map<string, Promise<unknown>>();
  return {
    now() {
      const t = Math.floor(Date.now() / 1000);
      if (t - at > READ_REUSE) {
        at = t;
        signed.clear();
      }
      return at;
    },
    /** True while a signed proof is cached and still good, so a background read will not open the wallet. */
    fresh: () => signed.size > 0 && Math.floor(Date.now() / 1000) - at <= READ_REUSE,
    expire() {
      at = 0;
      signed.clear();
    },
    wallet: {
      request(args: { method: string; params?: unknown }) {
        if (args.method !== "personal_sign") return provider.request(args);
        const key = JSON.stringify(args.params);
        let proof = signed.get(key);
        if (!proof) {
          proof = provider.request(args).catch((error: unknown) => {
            signed.delete(key);
            throw error;
          });
          signed.set(key, proof);
        }
        return proof;
      },
    } satisfies Eip1193,
  };
}

/** Read sessions on seats, kept in this tab only: a closed tab forgets them, and no other tab or site reads them. */
export function tabSessions(store: Pick<Storage, "getItem" | "setItem" | "removeItem"> | null = (() => {
  try {
    return sessionStorage;
  } catch {
    return null;
  }
})()): SessionStore {
  const memory = new Map<string, SeatSession>();
  const KEY = (key: string) => `sa:seat-session:${key}`;
  return {
    get(key) {
      if (memory.has(key)) return memory.get(key)!;
      try {
        const raw = store?.getItem(KEY(key));
        const kept = raw ? (JSON.parse(raw) as SeatSession) : null;
        return kept && typeof kept.token === "string" && Number.isInteger(kept.expiresAt) ? kept : null;
      } catch {
        return null;
      }
    },
    set(key, session) {
      if (session) memory.set(key, session);
      else memory.delete(key);
      try {
        if (session) store?.setItem(KEY(key), JSON.stringify(session));
        else store?.removeItem(KEY(key));
      } catch {
        // A tab that cannot keep it keeps it in memory until the page closes.
      }
    },
  };
}

export interface Session {
  account: Address;
  /** Signs and pays, after the `confirm` the page holds. */
  client: ShippedAgents;
  /** Seat reads, with one read proof reused for a few minutes. */
  reader: ShippedAgents;
  /** Forgets the cached read proof, after the desk refused it. */
  expireReads: () => void;
  /** True while seat reads need no new signature. Background refreshes wait for it rather than open the wallet. */
  readsFresh: (agentId?: string) => boolean;
  /** The read session kept in this tab for a seat, while it lasts. */
  sessionFor: (agentId: string) => SeatSession | null;
}

export type Confirm = (step: Step) => boolean | Promise<boolean>;

export function anonymous(origin: string, config: DeskConfig, settings: Settings): ShippedAgents {
  return createClient({ desk: origin, chainId: config.chainId, rpc: settings.rpc.length ? settings.rpc : undefined, maxWait: 30, runCheck });
}

export function session({ origin, config, settings, provider, account, confirm }: { origin: string; config: DeskConfig; settings: Settings; provider: Eip1193; account: Address; confirm: Confirm }): Session {
  const rpc = settings.rpc.length ? settings.rpc : undefined;
  const reads = readerWallet(provider);
  const sessions = tabSessions();
  const sessionFor = (agentId: string) => {
    const kept = sessions.get(`${agentId}:${account}`);
    return kept && kept.expiresAt > Math.floor(Date.now() / 1000) + 60 ? kept : null;
  };
  return {
    account,
    // The hiring flow signs its reads as the reader does, so a read on a proof the reader was just given opens no prompt.
    client: createClient({ desk: origin, chainId: config.chainId, rpc, wallet: provider, reads: { wallet: reads.wallet, now: () => reads.now() }, confirm, maxWait: 30, runCheck, clientSessions: sessions, ...(jobs ? { jobs } : {}) }),
    reader: createClient({ desk: origin, chainId: config.chainId, rpc, wallet: reads.wallet, now: () => reads.now(), maxWait: 30, seatSessions: sessions, runCheck }),
    expireReads: reads.expire,
    readsFresh: (agentId) => reads.fresh() || (agentId !== undefined && sessionFor(agentId) !== null),
    sessionFor,
  };
}

/** True when the desk refused a read proof as stale or unsigned: sign a fresh one and read again. */
export const staleProof = (error: unknown) => (error as { status?: number }).status === 401;
