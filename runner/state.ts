import { existsSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { pause } from "./clock.ts";
import type { Log } from "./log.ts";

const recorded = z.strictObject({ pid: z.number().int().positive(), started: z.string().min(1).max(64) });
const stateSchema = z.strictObject({
  /** The serving runner, so `status` and `stop` find it and a second one refuses to start. */
  runner: recorded.nullable(),
  /** Each VM it started, until it is destroyed. */
  vms: z.array(recorded.extend({ instance: z.string().regex(/^[0-9a-f]{32}$/), dir: z.string() })),
});
export type State = z.infer<typeof stateSchema>;
export type VmRecord = State["vms"][number];

/** How long a process has after SIGTERM before SIGKILL. */
export const TERM_MS = 5_000;

export function readState(path: string): State {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { runner: null, vms: [] };
    throw error;
  }
  const parsed = stateSchema.safeParse(JSON.parse(text));
  if (!parsed.success) throw new Error(`${path} is not the runner's state file. Move it aside and start the runner again.`);
  return parsed.data;
}

export function writeState(path: string, state: State) {
  const temp = `${path}.${process.pid}.tmp`;
  writeFileSync(temp, `${JSON.stringify(state)}\n`, { mode: 0o600 });
  renameSync(temp, path);
}

export type ProcessStart = (pid: number) => Promise<string | null>;

/** Whether `p` is still the very process recorded: the same pid, started at the same time. */
export const alive = async (p: { pid: number; started: string }, processStart: ProcessStart) => (await processStart(p.pid)) === p.started;

/**
 * Stops one recorded process: SIGTERM, then SIGKILL after `TERM_MS`. Nothing is signalled unless the pid still names
 * the process that was recorded, checked before each signal, so a pid the system gave to another program since is left
 * alone. True once it is gone.
 */
export async function stopProcess(p: { pid: number; started: string }, processStart: ProcessStart, { termMs = TERM_MS, signal = process.kill.bind(process) }: { termMs?: number; signal?: (pid: number, sig: NodeJS.Signals) => void } = {}): Promise<boolean> {
  for (const [sig, ms] of [["SIGTERM", termMs], ["SIGKILL", 2_000]] as const) {
    if (!(await alive(p, processStart))) return true;
    try {
      signal(p.pid, sig);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ESRCH") return true;
      throw error;
    }
    for (let waited = 0; waited < ms; waited += 50) {
      if (!(await alive(p, processStart))) return true;
      await pause(50);
    }
  }
  return !(await alive(p, processStart));
}

/**
 * At start, and on `stop --now` with no runner serving: stops the VMs a runner before this one started and left
 * running (each by its exact pid and start time), then deletes every job folder. Answers what it did.
 */
export async function clearLeftovers({ state, jobs, processStart, log, termMs }: { state: State; jobs: string; processStart: ProcessStart; log: Log; termMs?: number }): Promise<{ stopped: number; folders: number }> {
  let stopped = 0;
  for (const vm of state.vms) {
    if (!(await alive(vm, processStart))) continue;
    if (!(await stopProcess(vm, processStart, termMs === undefined ? {} : { termMs }))) throw new Error(`The VM of workroom ${vm.instance} (pid ${vm.pid}) did not stop. Stop it by hand, then start the runner again.`);
    log("warn", "leftover_vm_stopped", { instance: vm.instance, pid: vm.pid });
    stopped++;
  }
  // A boot check cut short leaves its VM recorded beside its folder: stopped before the folder goes.
  await stopRecorded(join(jobs, "boot-check.json"), processStart, log);
  let folders = 0;
  let names: string[] = [];
  try {
    names = readdirSync(jobs);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  for (const name of names) {
    rmSync(join(jobs, name), { recursive: true, force: true });
    folders++;
  }
  if (folders) log("warn", "leftover_folders_deleted", { folders });
  return { stopped, folders };
}

/**
 * Stops the VM a boot check recorded in `record`, if it still runs, and drops the record. Throws when it does not stop.
 */
export async function stopRecorded(record: string, processStart: ProcessStart, log?: Log): Promise<void> {
  if (!existsSync(record)) return;
  let value: unknown;
  try {
    value = JSON.parse(readFileSync(record, "utf8"));
  } catch {
    // A record cut off mid-write names no VM.
    value = null;
  }
  const parsed = z.strictObject({ pid: z.number().int().positive(), started: z.string().min(1) }).safeParse(value);
  if (parsed.success && (await alive(parsed.data, processStart))) {
    if (!(await stopProcess(parsed.data, processStart))) throw new Error(`The VM of an earlier boot check (vfkit, pid ${parsed.data.pid}) did not stop. Stop it by hand, then start again.`);
    log?.("warn", "boot_vm_stopped", { pid: parsed.data.pid });
  }
  rmSync(record, { force: true });
}
