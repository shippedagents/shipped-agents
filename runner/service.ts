import type { KeyObject } from "node:crypto";
import { existsSync } from "node:fs";
import { BEAT_SECONDS, WAIT_MAX, type Open } from "../src/runner/wire.ts";
import { backoff, pause, type Clock } from "./clock.ts";
import type { Config } from "./config.ts";
import type { Desk, DeskError } from "./desk.ts";
import type { EgressLimits, Policy } from "./egress.ts";
import type { Home } from "./home.ts";
import type { VmLauncher } from "./launcher.ts";
import type { Log } from "./log.ts";
import { gib, type Awake, type Machine } from "./machine.ts";
import { startRoom, type Room, type RoomTimes } from "./room.ts";
import { writeState, type VmRecord } from "./state.ts";

/** Swap in use at which the runner takes no more work. */
export const SWAP_MAX = 8 * 2 ** 30;
/** `kern.memorystatus_vm_pressure_level` at which the runner takes no more work: warning (2) or critical (4). */
export const PRESSURE_MAX = 2;
/** A beat's image while none is installed: the desk takes no runner that boots it. */
const NO_IMAGE = "0".repeat(64);
/** Workrooms remembered after their end, so an open the desk offers again is not started twice. */
const ENDED_KEPT = 1_000;
/** After a work answer whose opens were all left, the wait before asking again. */
const LEFT_PAUSE_MS = 5_000;
/** How long `stop --now` waits for live workrooms to report their end before the runner exits anyway. */
const STOP_WAIT_MS = 20_000;

export interface ServiceDeps {
  home: Home;
  config: Config;
  version: string;
  seal: KeyObject;
  desk: Desk;
  launcher: VmLauncher;
  policy: Policy;
  machine: Machine;
  awake: Awake;
  clock: Clock;
  log: Log;
  /** This process, as state.json records it. */
  self: { pid: number; started: string };
  /** Why the configured image may not boot, or null once it is installed and verified. */
  imageRefusal: () => Promise<string | null>;
  times?: Partial<RoomTimes>;
  egressLimits?: EgressLimits;
  beatMs?: number;
  /** How often the STOP file is looked for. */
  tickMs?: number;
}

/**
 * The runner service: it beats every 15 s, saying whether it takes work and why not; long-polls for opens and destroys;
 * and runs each workroom it takes until it ends. `run` settles with the exit code: 0 once a drain (the STOP file) or a
 * stop has ended every workroom.
 */
export function runnerService(deps: ServiceDeps) {
  const { home, config, desk, log } = deps;
  const rooms = new Map<string, Room>();
  const ended = new Set<string>();
  const vms: VmRecord[] = [];
  const controller = new AbortController();
  const signal = controller.signal;
  let deskImage: string | null = null;
  let draining = false;
  let finished = false;
  let exit!: (code: number) => void;
  const exited = new Promise<number>((resolve) => (exit = resolve));
  let tick: NodeJS.Timeout | undefined;

  const save = () => writeState(home.state, { runner: finished ? null : deps.self, vms });
  const track = {
    started(vm: VmRecord) {
      vms.push(vm);
      save();
      deps.awake.hold();
    },
    ended(instance: string, destroyed: boolean) {
      const at = vms.findIndex((vm) => vm.instance === instance);
      if (destroyed && at >= 0) vms.splice(at, 1);
      save();
      deps.awake.release();
    },
  };

  /** Why the runner takes no work now, in words, or null when it does. */
  async function holdBack(): Promise<string | null> {
    if (existsSync(home.stop)) return "The runner is draining: its STOP file is in place.";
    if (!config.image) return "No VM image is installed.";
    const image = await deps.imageRefusal();
    if (image) return `The VM image fails its check: ${image}`;
    if (deskImage && deskImage !== config.image) return "The desk takes another VM image.";
    const launcher = await deps.launcher.refusal();
    if (launcher) return launcher;
    try {
      const free = await deps.machine.diskFree(home.root);
      if (free < config.diskFloorGiB * 2 ** 30) return `Only ${gib(free)} GiB of disk is free, under the ${config.diskFloorGiB} GiB floor.`;
      const swap = await deps.machine.swapUsed();
      if (swap >= SWAP_MAX) return `Swap in use is ${gib(swap)} GiB, at or over 8 GiB.`;
      if ((await deps.machine.pressure()) >= PRESSURE_MAX) return "The kernel reports memory pressure.";
    } catch (error) {
      return `The Mac's disk or memory could not be read: ${(error as Error).message.slice(0, 100)}`;
    }
    return null;
  }

  async function beat() {
    const why = await holdBack();
    const answer = await desk.beat({ version: deps.version, image: config.image ?? NO_IMAGE, slots: config.slots, free: Math.max(0, config.slots - rooms.size), accepting: why === null, why: why?.slice(0, 200) ?? null, rooms: [...rooms.keys()].slice(0, 8) }, signal);
    deskImage = answer.image;
    for (const instance of answer.stale) rooms.get(instance)?.stop("destroyed", "The desk no longer knows this workroom.");
    if (Math.abs(answer.now * 1_000 - Date.now()) > 30_000) log("warn", "clock_skew", { desk: answer.now, here: Math.floor(Date.now() / 1_000) });
  }

  async function beatLoop() {
    while (!signal.aborted) {
      try {
        await beat();
      } catch (error) {
        if (signal.aborted) return;
        const e = error as DeskError;
        log(e.kind === "mac" ? "error" : "warn", "beat_failed", { kind: e.kind ?? "error", status: e.status ?? null });
      }
      await pause(deps.beatMs ?? BEAT_SECONDS * 1_000, signal);
    }
  }

  /** Starts the workroom when the runner takes work and has a free slot; otherwise leaves it, and the desk's open waits. */
  async function take(open: Open): Promise<boolean> {
    if (rooms.has(open.instance) || ended.has(open.instance)) return true;
    const full = () => (rooms.size >= config.slots ? "Every slot is in use." : null);
    const stopping = () => (draining || signal.aborted ? "The runner is stopping." : null);
    const why = stopping() ?? full() ?? (await holdBack()) ?? stopping() ?? full();
    if (why) {
      log("info", "open_left", { instance: open.instance, why });
      return false;
    }
    const room = startRoom(open, { desk, launcher: deps.launcher, seal: deps.seal, policy: deps.policy, image: config.image!, jobs: home.jobs, clock: deps.clock, log, track, ...(deps.times ? { times: deps.times } : {}), ...(deps.egressLimits ? { egressLimits: deps.egressLimits } : {}) });
    rooms.set(open.instance, room);
    log("info", "room_taken", { instance: open.instance, kind: open.kind, browser: open.browser, network: open.network !== null });
    void room.done.then(() => {
      rooms.delete(open.instance);
      ended.add(open.instance);
      if (ended.size > ENDED_KEPT) ended.delete(ended.values().next().value!);
      checkDrain();
    });
    return true;
  }

  async function workLoop() {
    for (let attempt = 0; !signal.aborted; ) {
      let work;
      try {
        work = await desk.work(WAIT_MAX, signal);
        attempt = 0;
      } catch (error) {
        if (signal.aborted) return;
        const e = error as DeskError;
        log(e.kind === "mac" ? "error" : "warn", "work_failed", { kind: e.kind ?? "error", status: e.status ?? null });
        await pause(backoff(attempt++), signal);
        continue;
      }
      for (const instance of work.destroys) rooms.get(instance)?.stop("destroyed", "The desk asked for the workroom to be destroyed.");
      let left = 0;
      for (const open of work.opens) if (!(await take(open))) left++;
      if (left) await pause(LEFT_PAUSE_MS, signal);
    }
  }

  function finish(code: number) {
    if (finished) return;
    finished = true;
    controller.abort();
    clearInterval(tick);
    save();
    log("info", "runner_stopped", { code });
    exit(code);
  }

  function checkDrain() {
    if (finished || !existsSync(home.stop)) return;
    if (!draining) log("info", "draining", { rooms: rooms.size });
    draining = true;
    if (rooms.size === 0) finish(0);
  }

  return {
    /** Serves until a drain or a stop ends it; settles with the exit code. */
    run(): Promise<number> {
      save();
      log("info", "runner_started", { version: deps.version, image: config.image, slots: config.slots });
      checkDrain();
      if (finished) return exited;
      tick = setInterval(checkDrain, deps.tickMs ?? 1_000);
      void beatLoop();
      void workLoop();
      return exited;
    },
    /** Destroys every live workroom, reports each as `failed` with `detail`, and ends the service. */
    async stopNow(detail: string) {
      draining = true;
      for (const room of rooms.values()) room.stop("failed", detail);
      const settled = new AbortController();
      await Promise.race([Promise.all([...rooms.values()].map((room) => room.done)), pause(STOP_WAIT_MS, settled.signal)]);
      settled.abort();
      finish(0);
    },
    rooms: () => [...rooms.keys()],
  };
}
