import { setTimeout as sleep } from "node:timers/promises";
import { connect, WorkroomLost, type Stream, type Workroom } from "./protocol.ts";

/** One workroom a launcher started: its instance id, its stream, and how to destroy it from outside. */
export interface Opened extends Stream {
  instance: string;
  /** Kills and removes the workroom, whatever its supervisor is doing. Throws when it could not. */
  destroy: () => Promise<void>;
}

/** Starts workrooms. The launcher, not the supervisor, owns a workroom's life. */
export interface Launcher {
  open: (task: string) => Promise<Opened>;
}

/**
 * Env: `SA_SHELL` (0) offers the shell tool to run and job hires that ask for a workroom; `SA_SHELL_COMMANDS` (200)
 * is the most commands one run may send; `SA_SHELL_MAX_SECONDS` (7200) the longest a workroom lives, within its run's
 * cutoff.
 */
export function shellSettings(env: NodeJS.ProcessEnv = process.env) {
  const value = env.SA_SHELL ?? "0";
  if (value !== "0" && value !== "1") throw new Error("SA_SHELL is 1 or 0.");
  const int = (key: string, fallback: number, min: number, max: number) => {
    const n = Number(env[key] ?? fallback);
    if (!Number.isInteger(n) || n < min || n > max) throw new Error(`${key} is a whole number from ${min} to ${max}.`);
    return n;
  };
  return { on: value === "1", commands: int("SA_SHELL_COMMANDS", 200, 1, 1_000), maxSeconds: int("SA_SHELL_MAX_SECONDS", 7_200, 60, 7_200) };
}

export type ShellSettings = ReturnType<typeof shellSettings>;

/** Where the desk's containers would share a kernel with it: a dstack CVM serves this socket. */
export const DSTACK_SOCKET = "/var/run/dstack.sock";

/**
 * Why a desk may not offer the shell, or null when it may: never outside development mode, never where the desk runs
 * in a CVM, whatever development mode says, and never without a launcher.
 */
export function shellRefusal({ settings, dev, cvm, launcher }: { settings: ShellSettings; dev: boolean; cvm: boolean; launcher: boolean }): string | null {
  if (!settings.on) return null;
  if (cvm) return `SA_SHELL=1 is refused where ${DSTACK_SOCKET} exists: a workroom never runs beside the desk in its CVM.`;
  if (!dev) return "SA_SHELL=1 runs only in development mode (SA_DEV=1).";
  if (!launcher) return "SA_SHELL=1 needs a workroom launcher, and this desk has none.";
  return null;
}

/** How a workroom's life ended, as its `workroom_closed` line records it. */
export interface Closed {
  instance: string;
  why: "delivered" | "deadline" | "lost" | "instance" | "stopped" | "failed";
  /** Null when this process never held the workroom: a restart lost it, and boot cleanup removes it. */
  destroyed: boolean | null;
  tries: number;
}

interface Live {
  room: Workroom;
  opened: Opened;
  deadline: NodeJS.Timeout;
  destroying: Promise<{ destroyed: boolean; tries: number }> | null;
}

export interface WorkroomsOptions {
  /** Waits before each retry of a destroy that failed; after the last, the workroom is raised as an operator alert. */
  retries?: readonly number[];
  log?: (text: string, level?: "info" | "warn" | "error") => void;
  now?: () => number;
}

/**
 * The live workrooms, one per task, for the life of the desk process. A task's retry in this process finds its
 * workroom here; a restart finds none, and the run's stored instance then names a workroom that is lost. A workroom
 * that ends on its own (a fault, its deadline) is destroyed at once and kept as ended until the desk asks.
 */
export function workrooms(launcher: Launcher, { retries = [1_000, 5_000, 30_000], log = () => {}, now = () => Math.floor(Date.now() / 1000) }: WorkroomsOptions = {}) {
  const live = new Map<string, Live>();
  const gone = new Map<string, Promise<Closed>>();
  /** Workrooms that outlived every try to destroy them, for the operator to remove by hand. */
  const stranded = new Map<string, { task: string; since: number; error: string }>();

  function destroy(task: string, entry: Live) {
    entry.destroying ??= (async () => {
      for (let tries = 1; ; tries++) {
        try {
          await entry.opened.destroy();
          return { destroyed: true, tries };
        } catch (error) {
          const wait = retries[tries - 1];
          if (wait === undefined) {
            stranded.set(entry.opened.instance, { task, since: now(), error: (error as Error).message.slice(0, 160) });
            log(`workroom ${entry.opened.instance}: not destroyed after ${tries} tries`, "error");
            return { destroyed: false, tries };
          }
          await sleep(wait);
        }
      }
    })();
    return entry.destroying;
  }

  /** Takes the task's workroom out of the live ones and destroys it, closing it first when it still answers. */
  function retire(task: string, entry: Live, why: Closed["why"]): Promise<Closed> {
    live.delete(task);
    clearTimeout(entry.deadline);
    return (async () => {
      if (!entry.room.lost) await entry.room.close().catch(() => {});
      return { instance: entry.opened.instance, why, ...(await destroy(task, entry)) };
    })();
  }

  return {
    /** The task's workroom, when one is live with this instance id. */
    live(task: string, instance: string): Workroom | null {
      const entry = live.get(task);
      return entry && entry.opened.instance === instance && !entry.room.lost ? entry.room : null;
    },
    /**
     * Opens the task's workroom. `bind` keeps the instance id before the first request is sent, so a crash after it
     * cannot leave a workroom the run does not know of. It lives until `close`, a fault, or `until` (unix seconds).
     */
    async open(task: string, { until, bind, limits }: { until: number; bind: (instance: string) => void; limits: Record<string, number> }): Promise<Workroom> {
      if (live.has(task)) throw new Error(`Task ${task} already has a workroom.`);
      gone.delete(task);
      const opened = await launcher.open(task);
      bind(opened.instance);
      let entry!: Live;
      const room = connect(opened, opened.instance, {
        onLost: (lost) => {
          log(`workroom ${opened.instance} of task ${task} lost: ${lost.message}`, "warn");
          if (live.get(task) === entry) gone.set(task, retire(task, entry, "lost"));
        },
      });
      const deadline = setTimeout(() => {
        if (live.get(task) === entry) gone.set(task, retire(task, entry, "deadline"));
      }, Math.max(0, until * 1000 - Date.now()));
      deadline.unref();
      entry = { room, opened, deadline, destroying: null };
      live.set(task, entry);
      try {
        await room.hello(limits);
      } catch (error) {
        // Kept as ended, so the run records how this workroom went when it asks.
        if (live.get(task) === entry) gone.set(task, retire(task, entry, "lost"));
        await gone.get(task);
        throw error instanceof WorkroomLost ? error : new WorkroomLost(`the workroom did not answer its hello: ${(error as Error).message.slice(0, 160)}`);
      }
      return room;
    },
    /**
     * Closes and destroys the task's workroom, and says how it ended: `why` for a live one, or how it ended on its own
     * (`lost`, `deadline`) for one that already had. Null when this process holds none for the task.
     */
    async close(task: string, why: Closed["why"]): Promise<Closed | null> {
      const entry = live.get(task);
      if (entry) return retire(task, entry, why);
      const ended = gone.get(task);
      gone.delete(task);
      return ended ?? null;
    },
    async closeAll(why: Closed["why"] = "stopped") {
      await Promise.all([...live.entries()].map(([task, entry]) => retire(task, entry, why)));
    },
    size: () => live.size,
    /** The operator's alerts: each workroom that could not be destroyed, until it is. */
    alerts: () =>
      [...stranded].map(([instance, s]) => ({ kind: "workroom_not_destroyed" as const, key: `workroom:${instance}`, detail: `The workroom ${instance} of task ${s.task} could not be destroyed (${s.error}). Remove it by hand.`, since: s.since })),
  };
}

export type Workrooms = ReturnType<typeof workrooms>;
