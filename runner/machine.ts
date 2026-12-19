import { execFile, spawn, type ChildProcess } from "node:child_process";
import { statfs } from "node:fs/promises";
import { availableParallelism, totalmem } from "node:os";
import { promisify } from "node:util";

const run = promisify(execFile);
const GIB = 1 << 30;
const PROBE_MS = 5_000;

/** What the runner reads about the Mac before it takes work. Injected in tests, which run on any machine. */
export interface Machine {
  cores: number;
  memory: number;
  /** Bytes free to this user on the file system holding `path`. */
  diskFree(path: string): Promise<number>;
  swapUsed(): Promise<number>;
  /** `kern.memorystatus_vm_pressure_level`: 1 normal, 2 warning, 4 critical. */
  pressure(): Promise<number>;
}

const sysctl = async (name: string) => (await run("/usr/sbin/sysctl", ["-n", name], { timeout: PROBE_MS })).stdout.trim();

/** `vm.swapusage` reads `total = 6144.00M  used = 4809.19M  free = 1334.81M  (encrypted)`. */
export function parseSwapUsed(text: string): number {
  const m = /used = ([\d.]+)([KMG])/.exec(text);
  if (!m) throw new Error(`vm.swapusage reads ${JSON.stringify(text.slice(0, 80))}, which names no swap in use.`);
  return Number(m[1]) * { K: 1 << 10, M: 1 << 20, G: GIB }[m[2] as "K" | "M" | "G"];
}

export const thisMac: Machine = {
  cores: availableParallelism(),
  memory: totalmem(),
  async diskFree(path) {
    const s = await statfs(path);
    return s.bavail * s.bsize;
  },
  swapUsed: async () => parseSwapUsed(await sysctl("vm.swapusage")),
  async pressure() {
    const level = Number(await sysctl("kern.memorystatus_vm_pressure_level"));
    if (!Number.isInteger(level)) throw new Error("kern.memorystatus_vm_pressure_level is not a number.");
    return level;
  },
};

export const gib = (bytes: number) => Math.floor((bytes / GIB) * 10) / 10;

/**
 * When process `pid` started, as `ps` prints it, or null when there is no such process. With the pid it names one
 * process for good: a pid the system reuses comes with another start time.
 */
export async function processStart(pid: number): Promise<string | null> {
  if (!Number.isInteger(pid) || pid <= 1) return null;
  try {
    const { stdout } = await run("/bin/ps", ["-o", "lstart=", "-p", String(pid)], { timeout: PROBE_MS, env: { LC_ALL: "C", TZ: "UTC", PATH: "/usr/bin:/bin" } });
    return stdout.trim() || null;
  } catch (error) {
    if ((error as { code?: unknown }).code === 1) return null;
    throw error;
  }
}

/** vfkit's version, such as 0.6.4, or null when it is not at `path`. */
export async function vfkitVersion(path: string): Promise<string | null> {
  try {
    const { stdout } = await run(path, ["--version"], { timeout: PROBE_MS });
    return /v?(\d+\.\d+\.\d+)/.exec(stdout)?.[1] ?? null;
  } catch {
    return null;
  }
}

/** Keeps the Mac awake while any VM runs: `hold` once per VM, `release` when it ends. */
export interface Awake {
  hold(): void;
  release(): void;
}

/**
 * One `caffeinate -i -s -w <runner>` while at least one VM runs: no idle or system sleep on power, and it ends on its
 * own if the runner dies. Closing the lid on battery still sleeps the Mac.
 */
export function caffeinate(start: () => ChildProcess = () => spawn("/usr/bin/caffeinate", ["-i", "-s", "-w", String(process.pid)], { stdio: "ignore" })): Awake {
  let holds = 0;
  let child: ChildProcess | null = null;
  return {
    hold() {
      if (holds++ > 0) return;
      child = start();
      child.on("error", () => {});
    },
    release() {
      if (holds === 0 || --holds > 0) return;
      child?.kill("SIGTERM");
      child = null;
    },
  };
}
