import { randomUUID } from "node:crypto";
import { accessSync, closeSync, constants, fstatSync, linkSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { Address } from "viem";
import { ShippedError } from "./client/errors.ts";

/** A send on a job whose outcome nobody could read, kept until the chain shows what became of it. */
export interface Unsettled {
  call: string;
  /** The block the send was planned at, and what the job held then. */
  block: bigint;
  balance: bigint;
}

/**
 * What one wallet has moved through the jobs MCP server on one chain: the USDG it sent into jobs, the ETH it paid for
 * gas, and the sends whose outcome is not known yet. Kept on disk, so a restart, a reconnect or a second server on the
 * same key counts from the same total. Every change is a read, a check and a write under a lock.
 */
export interface Moved {
  usdg: bigint;
  gas: bigint;
  unsettled: Record<string, Unsettled>;
}

export interface Ledger {
  /** The file the record is kept in. Printed once at start for the user, and never shown to the agent. */
  path: string;
  /** Why the record cannot be kept, in words that name no path; null when it can. */
  problem: string | null;
  read(): Promise<Moved>;
  /** Applies `change` to the record under the lock and writes what it returns. A throw inside leaves the record as it was. */
  update(change: (moved: Moved) => Moved): Promise<Moved>;
}

/** `$XDG_CONFIG_HOME/shipped-agents/jobs-mcp`, or `~/.config/shipped-agents/jobs-mcp`. */
export const defaultStateFolder = (env: NodeJS.ProcessEnv = process.env) => join(env.XDG_CONFIG_HOME || join(homedir(), ".config"), "shipped-agents", "jobs-mcp");

const LOCK_WAIT_MS = 5_000;
/** A lock older than this was left by a process that died while holding it. */
const STALE_LOCK_MS = 15_000;
const REPAIR = "The user has to repair the server's state.";

export const empty = (): Moved => ({ usdg: 0n, gas: 0n, unsettled: {} });

/** Who holds a lock, with the token it wrote, and for how long; read through one descriptor; null when it is gone. */
function held(lock: string): { pid: number; token: string; age: number } | null {
  let fd: number;
  try {
    fd = openSync(lock, "r");
  } catch {
    return null;
  }
  try {
    const [pid = "", token = ""] = readFileSync(fd, "utf8").split(" ");
    return { pid: Number(pid) || 0, token, age: Date.now() - fstatSync(fd).mtimeMs };
  } finally {
    closeSync(fd);
  }
}

const alive = (pid: number) => {
  if (pid <= 0) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
};

const stale = (holder: { pid: number; age: number }) => holder.age > STALE_LOCK_MS || !alive(holder.pid);

/** Writes a new file that nothing else names yet: created exclusively, so it never follows a path already there. */
function writeNew(path: string, text: string) {
  const fd = openSync(path, "wx", 0o600);
  try {
    writeSync(fd, text);
  } finally {
    closeSync(fd);
  }
}

/**
 * One wallet's record on one chain, `<chain id>-<wallet>.json` in `folder`. The folder has to be on a local disk: the
 * lock tells a dead holder by its process id, which only means something on this machine.
 */
export function fileLedger(folder: string, wallet: Address, chainId: number, { wait = LOCK_WAIT_MS }: { wait?: number } = {}): Ledger {
  const path = join(folder, `${chainId}-${wallet.toLowerCase()}.json`);
  const lock = `${path}.lock`;
  let problem: string | null = null;
  try {
    mkdirSync(folder, { recursive: true, mode: 0o700 });
    accessSync(folder, constants.W_OK);
  } catch (error) {
    problem = `its state folder cannot be written (${(error as NodeJS.ErrnoException).code ?? "error"})`;
  }

  const read = (): Moved => {
    let text: string;
    try {
      text = readFileSync(path, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return empty();
      throw new ShippedError("state_unreadable", `This server's count of what this wallet moved could not be read, so it sends nothing. ${REPAIR}`);
    }
    let record: { wallet?: unknown; chain_id?: unknown; usdg_moved?: unknown; eth_spent?: unknown; unsettled?: unknown } = {};
    try {
      record = JSON.parse(text) ?? {};
    } catch {
      // Answered below, as a record this server did not write.
    }
    const whole = (value: unknown) => typeof value === "string" && /^\d{1,78}$/.test(value);
    const unsettled = (record.unsettled ?? {}) as Record<string, { call?: unknown; block?: unknown; balance?: unknown }>;
    const valid =
      typeof record.wallet === "string" && record.wallet.toLowerCase() === wallet.toLowerCase() && record.chain_id === chainId && whole(record.usdg_moved) && whole(record.eth_spent) && typeof unsettled === "object" &&
      Object.entries(unsettled).every(([job, u]) => /^\d{1,18}$/.test(job) && typeof u?.call === "string" && whole(u.block) && whole(u.balance));
    if (!valid) throw new ShippedError("state_unreadable", `This server's count of what this wallet moved is not one it wrote, so it sends nothing. ${REPAIR}`);
    return {
      usdg: BigInt(record.usdg_moved as string),
      gas: BigInt(record.eth_spent as string),
      unsettled: Object.fromEntries(Object.entries(unsettled).map(([job, u]) => [job, { call: u.call as string, block: BigInt(u.block as string), balance: BigInt(u.balance as string) }])),
    };
  };

  // Written whole to a new file and renamed over the record, so a reader never sees half of one.
  const write = (moved: Moved) => {
    const temporary = `${path}.${randomUUID()}.tmp`;
    const unsettled = Object.fromEntries(Object.entries(moved.unsettled).map(([job, u]) => [job, { call: u.call, block: u.block.toString(), balance: u.balance.toString() }]));
    try {
      writeNew(temporary, `${JSON.stringify({ wallet, chain_id: chainId, usdg_moved: moved.usdg.toString(), eth_spent: moved.gas.toString(), unsettled, updated_at: new Date().toISOString() }, null, 2)}\n`);
      renameSync(temporary, path);
    } catch (error) {
      rmSync(temporary, { force: true });
      throw error instanceof ShippedError ? error : new ShippedError("state_unwritable", `This server could not write its count of what this wallet moved, so it sends nothing. ${REPAIR}`);
    }
  };

  async function locked<T>(work: () => T): Promise<T> {
    if (problem) throw new ShippedError("no_state", `This server cannot keep its count of what this wallet moves, because ${problem}, so it sends nothing. The user has to fix the server's state setting.`);
    const mine = randomUUID();
    const started = Date.now();
    for (;;) {
      try {
        writeNew(lock, `${process.pid} ${mine}`);
        break;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw new ShippedError("no_state", `This server cannot lock its count of what this wallet moves, so it sends nothing. ${REPAIR}`);
      }
      const holder = held(lock);
      if (holder && stale(holder)) {
        // Taken over by moving it aside first: of two processes that both found it stale, one moves it and the other
        // finds nothing to move. A lock that turns out live, taken between the read and the move, goes back.
        const aside = `${lock}.${randomUUID()}.stale`;
        let moved = false;
        try {
          renameSync(lock, aside);
          moved = true;
        } catch {
          // Someone else moved or released it.
        }
        if (moved) {
          const was = held(aside);
          if (was && !stale(was)) {
            try {
              linkSync(aside, lock);
            } catch {
              // A third process holds the lock now; the one moved aside is lost to its holder.
            }
          }
          rmSync(aside, { force: true });
        }
        continue;
      }
      if (Date.now() - started > wait) throw new ShippedError("state_busy", "Another process is counting for this wallet right now, so nothing was sent. Try again shortly.");
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    try {
      return work();
    } finally {
      // Only this process's own lock is removed: a lock taken over meanwhile is someone else's.
      if (held(lock)?.token === mine) rmSync(lock, { force: true });
    }
  }

  return {
    path,
    problem,
    read: () => (problem ? Promise.resolve(empty()) : locked(read)),
    update: (change) =>
      locked(() => {
        const next = change(read());
        write(next);
        return next;
      }),
  };
}

/** A record held in memory, for tests. */
export function memoryLedger(start: Partial<Moved> = {}): Ledger & { moved: () => Moved } {
  let moved = { ...empty(), ...start };
  return {
    path: "(memory)",
    problem: null,
    moved: () => moved,
    read: async () => moved,
    update: async (change) => (moved = change(moved)),
  };
}
