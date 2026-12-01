import { accessSync, closeSync, constants, fstatSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, unlinkSync, writeFileSync, writeSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { Address } from "viem";
import { ShippedError } from "./client/errors.ts";

/**
 * What one wallet has moved through the jobs MCP server: the USDG it sent into jobs and the ETH it paid for gas. Kept on
 * disk per wallet, so a restart, a reconnect or a second server on the same key counts from the same total. Every
 * change is a read, a check and a write under a lock on the file.
 */
export interface Moved {
  usdg: bigint;
  gas: bigint;
}

export interface Ledger {
  /** The file the record is kept in. */
  path: string;
  /** Why the record cannot be kept, such as a folder this process cannot write; null when it can. */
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

const empty = (): Moved => ({ usdg: 0n, gas: 0n });

/** Who holds a lock and for how long, read through one descriptor; null when it was just released. */
function held(lock: string): { pid: number; age: number } | null {
  let fd: number;
  try {
    fd = openSync(lock, "r");
  } catch {
    return null;
  }
  try {
    return { pid: Number(readFileSync(fd, "utf8")) || 0, age: Date.now() - fstatSync(fd).mtimeMs };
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

export function fileLedger(folder: string, wallet: Address): Ledger {
  const path = join(folder, `${wallet.toLowerCase()}.json`);
  const lock = `${path}.lock`;
  let problem: string | null = null;
  try {
    mkdirSync(folder, { recursive: true, mode: 0o700 });
    accessSync(folder, constants.W_OK);
  } catch (error) {
    problem = `${folder} cannot be written (${(error as NodeJS.ErrnoException).code ?? "error"})`;
  }

  const read = (): Moved => {
    let text: string;
    try {
      text = readFileSync(path, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return empty();
      throw new ShippedError("state_unreadable", `This server cannot read its record of what this wallet moved, ${path}, so it sends nothing.`);
    }
    let record: { usdg_moved?: unknown; eth_spent?: unknown } = {};
    try {
      record = JSON.parse(text) ?? {};
    } catch {
      // Answered below, as a record this server did not write.
    }
    if (typeof record.usdg_moved !== "string" || !/^\d+$/.test(record.usdg_moved) || typeof record.eth_spent !== "string" || !/^\d+$/.test(record.eth_spent)) {
      throw new ShippedError("state_unreadable", `${path} is not a record this server wrote, so it sends nothing. Delete it to count from zero.`);
    }
    return { usdg: BigInt(record.usdg_moved), gas: BigInt(record.eth_spent) };
  };

  // Written whole to a file of its own and renamed over the record, so a reader never sees half of one.
  const write = (moved: Moved) => {
    const temporary = `${path}.${process.pid}.tmp`;
    writeFileSync(temporary, `${JSON.stringify({ wallet, usdg_moved: moved.usdg.toString(), eth_spent: moved.gas.toString(), updated_at: new Date().toISOString() }, null, 2)}\n`, { mode: 0o600 });
    renameSync(temporary, path);
  };

  async function locked<T>(work: () => T): Promise<T> {
    if (problem) throw new ShippedError("no_state", `This server keeps what this wallet moved in a file, and ${problem}, so it sends nothing. Set SHIPPED_AGENTS_JOBS_STATE to a folder it can write.`);
    const started = Date.now();
    for (;;) {
      try {
        const fd = openSync(lock, "wx", 0o600);
        writeSync(fd, String(process.pid));
        closeSync(fd);
        break;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw new ShippedError("no_state", `This server cannot lock ${path}, so it sends nothing.`);
        const holder = held(lock);
        // A lock is taken over only from a process that is gone, or that has held it far longer than a count takes.
        if (holder && (holder.age > STALE_LOCK_MS || !alive(holder.pid))) rmSync(lock, { force: true });
        else if (Date.now() - started > LOCK_WAIT_MS) throw new ShippedError("state_busy", `Another process has held ${lock} for ${Math.round((holder?.age ?? 0) / 1000)} s, so nothing was sent. Try again shortly.`);
        else await new Promise((resolve) => setTimeout(resolve, 20));
      }
    }
    try {
      return work();
    } finally {
      unlinkSync(lock);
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
export function memoryLedger(start: Moved = empty()): Ledger & { moved: () => Moved } {
  let moved = { ...start };
  return {
    path: "(memory)",
    problem: null,
    moved: () => moved,
    read: async () => moved,
    update: async (change) => (moved = change(moved)),
  };
}
