import { isAbsolute, relative, resolve } from "node:path";
import type { Context, Hono } from "hono";
import { EVIDENCE_RESERVE } from "../runner/evidence.ts";
import type { Egress } from "../runner/wire.ts";
import { roomFor } from "./pool.ts";
import { CHECKS_RESERVE, checksSetup, INPUT_BYTES_MAX } from "./wording.ts";
import { connect, transferMs, WorkroomLost, type Scrub, type Stream, type Workroom } from "./protocol.ts";
import { patternsOf, Scrubber, scrubJson } from "../../workroom/scrub.ts";

/** One workroom a launcher started: its instance id, its stream, and how to destroy it from outside. */
export interface Opened extends Stream {
  instance: string;
  /** Where the launcher runs it, for the record: its slot, and the image's id as the launcher found it. */
  slot?: number;
  image?: string;
  /** The protocol its supervisor speaks: 2 for a runner workroom, 1 otherwise. */
  protocol?: 1 | 2;
  /** The browser's test wallet, on a runner workroom with a browser. */
  wallet?: string | null;
  /** On the runner: how long the workroom waited for the test machine to take and open it, in seconds. */
  waited?: number;
  /** What the runner reported of the workroom's network once it ended; null before then, or when it never said. */
  egress?: () => Egress | null;
  /**
   * Kills and removes the workroom, whatever its supervisor is doing. Throws when it could not; gives up once `signal`
   * aborts. Only its success frees the workroom's slot.
   */
  destroy: (signal?: AbortSignal) => Promise<void>;
}

/**
 * What a runner workroom takes from its hire: the hosts it may reach (null for none at all), whether it has a browser,
 * the hire's test secrets as plain values, which the launcher seals to the runner's own key, and the client's wallet,
 * which each site's proof file names.
 */
export interface RunnerOpen {
  network: { sites: string[]; hosts: string[] } | null;
  browser: boolean;
  secrets: Record<string, string>;
  client: string;
  /** The hire's quoted wait for the test machine, in seconds: the launcher waits no longer, nor longer than it now offers. */
  wait?: number;
}

export interface OpenOptions {
  kind?: "build" | "acceptance";
  /** When the workroom's life ends, in unix seconds. */
  until?: number;
  runner?: RunnerOpen;
}

/**
 * A workroom its launcher's machine would not open for a reason of the hire's own: on the runner, a site's proof file
 * that no longer names the client, or could not be read, as the workroom opened. The desk is not at fault, so a job's
 * agent does not give the job up over it.
 */
export class OpenRefused extends Error {}

/** An alert a launcher raises for the operator. */
export interface LauncherAlert {
  kind: "runner_offline";
  key: string;
  detail: string;
  since: number;
}

/**
 * Starts workrooms. The launcher, not the supervisor, owns a workroom's life.
 *
 * A launcher that runs workrooms in slots, each with its own uids, frees a slot only when that slot's workroom is
 * destroyed by its own successful destroy: never when an open is aborted or fails, never when a destroy times out or
 * fails, never when the task ends. Until then a process of the slot's uids may still run, and the next workroom there
 * would share them. An open that fails after taking a slot destroys what it may have started itself, and the slot is
 * free once that succeeds.
 */
export interface Launcher {
  /**
   * Gives up once `signal` aborts; a workroom it starts all the same is destroyed by the caller. A `build` workroom
   * runs the agent's commands; an `acceptance` one unpacks the delivered files and runs a job's checks.
   */
  open: (task: string, signal?: AbortSignal, options?: OpenOptions) => Promise<Opened>;
  /** How many more workrooms it could start now; a launcher without slots leaves this out. */
  free?: () => number;
  /** How long an open may take, in milliseconds, when it waits for longer than the 30 s a container takes. */
  openMs?: number;
  /**
   * True while no machine could take a workroom at all. A task does not wait for a slot then: it starts, and its open
   * waits for a machine to come back, within the launcher's own bound.
   */
  offline?: () => boolean;
  alerts?: () => LauncherAlert[];
  routes?: LauncherRoutes;
}

/**
 * Routes a launcher serves on the desk's API, mounted before the API's body limit, and which requests the per-address
 * rate limit leaves to the routes' own signature check. `seen` is the address the desk sees a request come from, by its
 * own rules for any caller, or null when it cannot tell.
 */
export interface LauncherRoutes {
  mount: (app: Hono, seen?: (c: Context) => string | null) => void;
  /** Whether a request is signed by a machine the launcher pins, checked in full before the rate limit is skipped for it. */
  exempt: (c: Context) => Promise<boolean>;
}

const MIB = 1024 * 1024;

/**
 * Env: `SA_SHELL` (0) offers the shell tool to run and job hires that ask for a workroom; `SA_SHELL_LAUNCHER` (docker)
 * starts them, in containers beside the desk or, `runner`, on the runner's own machine; `SA_SHELL_COMMANDS` (200)
 * is the most commands one run may send; `SA_SHELL_MAX_SECONDS` (7200) the longest a workroom lives, within its run's
 * cutoff. `SA_SHELL_DIR`, required with the shell on and outside the data folder, holds the delivered files
 * (`archives/`, `SA_SHELL_ARCHIVE_QUOTA` MiB, 8192) and the clients' files (`inputs/`, `SA_SHELL_INPUT_QUOTA` MiB, 4096);
 * `SA_SHELL_ARCHIVE_MAX` (256) is the most MiB one delivery's files may take, reserved before its workroom opens.
 */
export function shellSettings(env: NodeJS.ProcessEnv = process.env) {
  const value = env.SA_SHELL ?? "0";
  if (value !== "0" && value !== "1") throw new Error("SA_SHELL is 1 or 0.");
  const int = (key: string, fallback: number, min: number, max: number) => {
    const n = Number(env[key] ?? fallback);
    if (!Number.isInteger(n) || n < min || n > max) throw new Error(`${key} is a whole number from ${min} to ${max}.`);
    return n;
  };
  const archiveMax = int("SA_SHELL_ARCHIVE_MAX", 256, 1, 256) * MIB;
  const launcher = env.SA_SHELL_LAUNCHER ?? "docker";
  if (launcher !== "docker" && launcher !== "runner") throw new Error("SA_SHELL_LAUNCHER is docker or runner.");
  return {
    on: value === "1",
    launcher: launcher as "docker" | "runner",
    commands: int("SA_SHELL_COMMANDS", 200, 1, 1_000),
    maxSeconds: int("SA_SHELL_MAX_SECONDS", 7_200, 60, 7_200),
    dir: env.SA_SHELL_DIR?.trim() || null,
    archiveMax,
    archiveQuota: int("SA_SHELL_ARCHIVE_QUOTA", 8_192, 1, 1 << 20) * MIB,
    inputQuota: int("SA_SHELL_INPUT_QUOTA", 4_096, 256, 1 << 20) * MIB,
  };
}

export type ShellSettings = ReturnType<typeof shellSettings>;

/** Where the desk's containers would share a kernel with it: a dstack CVM serves this socket. */
export const DSTACK_SOCKET = "/var/run/dstack.sock";

/**
 * Why a desk may not offer the shell, or null when it may. Containers beside the desk run only in development mode,
 * and never where the desk runs in a CVM, whatever development mode says. The runner launcher runs nothing on the
 * desk's machine, so it is allowed in both. Never without a launcher. `margin` is SA_DEADLINE_MARGIN_SECONDS.
 */
export function shellRefusal({ settings, dev, cvm, launcher, dataDir, margin }: { settings: ShellSettings; dev: boolean; cvm: boolean; launcher: boolean; dataDir: string; margin: number }): string | null {
  if (!settings.on) return null;
  const beside = settings.launcher !== "runner";
  if (cvm && beside) return `SA_SHELL=1 is refused where ${DSTACK_SOCKET} exists: a workroom never runs beside the desk in its CVM. Only SA_SHELL_LAUNCHER=runner, which runs workrooms on the runner's own machine, is allowed there.`;
  if (!dev && beside) return "SA_SHELL=1 runs only in development mode (SA_DEV=1).";
  if (!launcher) return "SA_SHELL=1 needs a workroom launcher, and this desk has none.";
  if (!settings.dir) return "SA_SHELL=1 needs SA_SHELL_DIR: a folder outside SA_DATA_DIR for the clients' files and the delivered files.";
  const inside = relative(resolve(dataDir), resolve(settings.dir));
  if (inside === "" || (!inside.startsWith("..") && !isAbsolute(inside))) return "SA_SHELL_DIR is inside SA_DATA_DIR. Put it outside: the clients' files and the delivered files stay out of the desk's data and its backups.";
  if (settings.archiveQuota < roomFor(settings.archiveMax)) return "SA_SHELL_ARCHIVE_QUOTA is smaller than one delivery's files (SA_SHELL_ARCHIVE_MAX), so no workroom hire could start.";
  if (!beside && settings.maxSeconds <= 2 * EVIDENCE_RESERVE) return `SA_SHELL_MAX_SECONDS is ${settings.maxSeconds}; with the runner it must be above ${2 * EVIDENCE_RESERVE}. A workroom with a browser keeps its last ${EVIDENCE_RESERVE} seconds to hand over its evidence, and its agent needs at least as long again to work.`;
  // The run's cutoff already comes early by the checks' setup and timeouts. The margin, beyond the report's reserve, is
  // for what still runs after the cutoff and before the checks: a model turn in flight, and the last pack of /work/out.
  // It asks for the setup's time again, which is more than the pack alone may take.
  const floor = CHECKS_RESERVE + checksSetup(INPUT_BYTES_MAX, settings.archiveMax);
  const pack = Math.ceil(transferMs(settings.archiveMax) / 1000);
  if (margin <= floor) return `SA_DEADLINE_MARGIN_SECONDS is ${margin}; with workrooms it must be above ${floor}: ${CHECKS_RESERVE} seconds for a job's report and evidence after its checks, and ${floor - CHECKS_RESERVE} for what still runs after the work's cutoff and before the checks, a model turn in flight and the packing of the delivered files, which may take ${pack}.`;
  return null;
}

/**
 * The desk's own scrubbing of a runner hire's secrets from its workroom's output and browser results, in the forms the
 * test machine looks for them: the guest scrubs first, and the desk does not take its word for it.
 */
function scrubbing(secrets: Record<string, string>): { scrub?: Scrub } {
  const patterns = patternsOf(secrets);
  if (!patterns.length) return {};
  return { scrub: { stream: () => new Scrubber(patterns), json: (value) => scrubJson(value, patterns) } };
}

/** How a workroom's life ended, as its `workroom_closed` line records it. */
export interface Closed {
  instance: string;
  why: "delivered" | "deadline" | "lost" | "instance" | "stopped" | "failed";
  /**
   * True when the first try destroyed it. Null when it did not, and the tries go on in the background while the work
   * moves on, or when this process never held the workroom: a restart lost it, and boot cleanup removes it.
   */
  destroyed: true | null;
  tries: number;
  /** A runner workroom's network, as the runner reported it when the workroom ended. */
  egress?: Egress;
}

interface Live {
  room: Workroom;
  opened: Opened;
  deadline: NodeJS.Timeout;
}

export interface WorkroomsOptions {
  /**
   * Waits before each retry of a destroy that failed. After the last the operator is alerted, and the tries go on at
   * the last wait until `tries` in all.
   */
  retries?: readonly number[];
  /** The most tries to destroy one workroom, the first included (20). After them the alert stays until the desk restarts. */
  tries?: number;
  /** How long the launcher may take to start a workroom. */
  openMs?: number;
  /** How long one try to destroy a workroom may take. */
  destroyMs?: number;
  /** Waits out the delay before a retry. The tests pass their own, to let each retry go when they choose. */
  wait?: (ms: number) => Promise<void>;
  log?: (text: string, level?: "info" | "warn" | "error") => void;
  now?: () => number;
}

/** One try of `work`, failed once `ms` pass; `work` is told to give up then. */
async function within<T>(ms: number, what: string, work: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const controller = new AbortController();
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new Error(`${what} took more than ${ms / 1000} s`));
    }, ms);
  });
  try {
    return await Promise.race([work(controller.signal), late]);
  } finally {
    clearTimeout(timer);
  }
}

/** A wait that does not keep the process alive: retries in the background end with it. */
const idle = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms).unref());

/**
 * The live workrooms, one per task, for the life of the desk process. A task's retry in this process finds its
 * workroom here; a restart finds none, and the run's stored instance then names a workroom that is lost. A workroom
 * that ends on its own (a fault, its deadline) is destroyed at once and kept as ended until the desk asks. No call
 * waits on the launcher past its time limits, so a hung container runtime never holds up a delivery, a failure or a
 * shutdown.
 */
export function workrooms(launcher: Launcher, { retries = [1_000, 5_000, 30_000], tries: maxTries = 20, openMs = launcher.openMs ?? 30_000, destroyMs = 20_000, wait = idle, log = () => {}, now = () => Math.floor(Date.now() / 1000) }: WorkroomsOptions = {}) {
  const live = new Map<string, Live>();
  const gone = new Map<string, Promise<Closed>>();
  /** Workrooms the waits ran out on, for the operator, until a later try destroys them or the tries run out. */
  const stranded = new Map<string, { task: string; since: number; error: string; stopped: boolean }>();
  /** Each workroom's destroy while it runs. One that outlived its try's limit is waited on again, never joined by another. */
  const running = new WeakMap<Opened, Promise<void>>();
  const attempt = (opened: Opened) =>
    within(destroyMs, "destroying the workroom", (signal) => {
      let one = running.get(opened);
      if (!one) {
        one = opened.destroy(signal).finally(() => running.delete(opened));
        // A try that outlives its limit settles with nobody waiting; the next try sees how.
        one.catch(() => {});
        running.set(opened, one);
      }
      return one;
    });

  /** The first try, awaited within its limit. When it fails, the rest go on in the background and the answer is null. */
  async function destroy(task: string, opened: Opened): Promise<Pick<Closed, "destroyed" | "tries">> {
    try {
      await attempt(opened);
      return { destroyed: true, tries: 1 };
    } catch (error) {
      void keepTrying(task, opened, error as Error);
      return { destroyed: null, tries: 1 };
    }
  }

  async function keepTrying(task: string, opened: Opened, error: Error) {
    for (let tries = 1; tries < maxTries; tries++) {
      if (tries === retries.length + 1) {
        stranded.set(opened.instance, { task, since: now(), error: error.message.slice(0, 160), stopped: false });
        log(`workroom ${opened.instance}: not destroyed after ${tries} tries; trying on in the background`, "error");
      }
      await wait(retries[tries - 1] ?? retries.at(-1) ?? 30_000);
      try {
        await attempt(opened);
        if (stranded.delete(opened.instance)) log(`workroom ${opened.instance}: destroyed after ${tries + 1} tries`, "info");
        return;
      } catch (next) {
        error = next as Error;
      }
    }
    stranded.set(opened.instance, { task, since: stranded.get(opened.instance)?.since ?? now(), error: error.message.slice(0, 160), stopped: true });
    log(`workroom ${opened.instance}: not destroyed after ${maxTries} tries; the desk stopped trying`, "error");
  }

  /** Takes the task's workroom out of the live ones and destroys it, closing it first when it still answers. */
  function retire(task: string, entry: Live, why: Closed["why"]): Promise<Closed> {
    live.delete(task);
    clearTimeout(entry.deadline);
    return (async () => {
      if (!entry.room.lost) await entry.room.close().catch(() => {});
      const destroyed = await destroy(task, entry.opened);
      const egress = entry.opened.egress?.() ?? null;
      return { instance: entry.opened.instance, why, ...destroyed, ...(egress ? { egress } : {}) };
    })();
  }

  /** The launcher's workroom within `openMs`. One that starts after that is destroyed, since nothing will use it. */
  async function start(task: string, options: OpenOptions): Promise<Opened> {
    const controller = new AbortController();
    const starting = launcher.open(task, controller.signal, options);
    let timer: NodeJS.Timeout | undefined;
    // The bound alone keeps no process alive: one that is stopping does not wait out a start nothing will use.
    const opened = await Promise.race([starting, new Promise<null>((resolve) => (timer = setTimeout(resolve, openMs, null).unref()))]).finally(() => clearTimeout(timer));
    if (opened) return opened;
    controller.abort();
    void starting.then((late) => destroy(task, late), () => {});
    throw new WorkroomLost(`the workroom did not start within ${openMs / 1000} s`);
  }

  /** Tasks that hold a slot's turn from the start of their work to its end, whether a workroom of theirs is open or not. */
  const claimed = new Set<string>();
  const holding = (task: string) => live.has(task) || live.has(checksKey(task));

  return {
    /**
     * Takes a slot's turn for the task, before its work starts, so the workroom it opens later has a slot: false when
     * every free slot is spoken for, and the task waits. Kept until `release`.
     */
    claim(task: string): boolean {
      if (claimed.has(task)) return true;
      if (launcher.offline?.()) {
        claimed.add(task);
        return true;
      }
      const waiting = [...claimed].filter((t) => !holding(t)).length;
      if ((launcher.free?.() ?? Infinity) - waiting <= 0) return false;
      claimed.add(task);
      return true;
    },
    release(task: string) {
      claimed.delete(task);
    },
    /** The task's workroom, when one is live with this instance id. */
    live(task: string, instance: string): Workroom | null {
      const entry = live.get(task);
      return entry && entry.opened.instance === instance && !entry.room.lost ? entry.room : null;
    },
    /**
     * Opens the task's workroom. `bind` keeps the instance id before the first request is sent, so a crash after it
     * cannot leave a workroom the run does not know of. It lives until `close`, a fault, or `until` (unix seconds).
     */
    async open(task: string, { until, bind, limits, kind = "build", runner }: { until: number; bind: (instance: string) => void; limits: Record<string, number>; kind?: "build" | "acceptance"; runner?: RunnerOpen }): Promise<Workroom> {
      if (live.has(task)) throw new Error(`Task ${task} already has a workroom.`);
      gone.delete(task);
      const opened = await start(task, { kind, until, ...(runner ? { runner } : {}) });
      bind(opened.instance);
      let entry!: Live;
      const room = connect(opened, opened.instance, {
        onLost: (lost) => {
          log(`workroom ${opened.instance} of task ${task} lost: ${lost.message}`, "warn");
          if (live.get(task) === entry) gone.set(task, retire(task, entry, "lost"));
        },
        ...(runner ? scrubbing(runner.secrets) : {}),
      });
      const deadline = setTimeout(() => {
        if (live.get(task) === entry) gone.set(task, retire(task, entry, "deadline"));
      }, Math.max(0, until * 1000 - Date.now()));
      deadline.unref();
      entry = { room, opened, deadline };
      live.set(task, entry);
      try {
        await room.hello(limits, opened.protocol ?? 1);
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
    /** Where the task's live workroom runs, as its launcher said: empty when it said nothing. */
    about(task: string): { slot?: number; image?: string; wallet?: string; waited?: number } {
      const opened = live.get(task)?.opened;
      return { ...(opened?.slot !== undefined ? { slot: opened.slot } : {}), ...(opened?.image ? { image: opened.image } : {}), ...(opened?.wallet ? { wallet: opened.wallet } : {}), ...(opened?.waited !== undefined ? { waited: opened.waited } : {}) };
    },
    /**
     * The operator's alerts: each workroom the retries' waits ran out on, until a later try destroys it, and the
     * launcher's own.
     */
    alerts: (): ({ kind: "workroom_not_destroyed"; key: string; detail: string; since: number } | LauncherAlert)[] => [
      ...[...stranded].map(([instance, s]) => ({ kind: "workroom_not_destroyed" as const, key: `workroom:${instance}`, detail: `The workroom ${instance} of task ${s.task} could not be destroyed (${s.error}). ${s.stopped ? `The desk stopped after ${maxTries} tries: remove it by hand, or restart the desk, whose boot cleanup removes it.` : "The desk keeps trying; remove it by hand if this stays."}`, since: s.since })),
      ...(launcher.alerts?.() ?? []),
    ],
  };
}

export type Workrooms = ReturnType<typeof workrooms>;

/** Where a task's acceptance workroom is kept among the live ones: apart from its build workroom, which ended first. */
export const checksKey = (task: string) => `${task}:checks`;
