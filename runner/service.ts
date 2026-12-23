import type { KeyObject } from "node:crypto";
import { existsSync, statSync, truncateSync } from "node:fs";
import { refusal } from "../src/net.ts";
import { BEAT_SECONDS, NO_EGRESS, WAIT_MAX, type Open } from "../src/runner/wire.ts";
import { backoff, pause, type Clock } from "./clock.ts";
import type { Config } from "./config.ts";
import type { Desk, DeskError } from "./desk.ts";
import type { EgressLimits, Policy } from "./egress.ts";
import type { Home } from "./home.ts";
import type { VmLauncher } from "./launcher.ts";
import type { Log } from "./log.ts";
import { gib, type Awake, type Machine } from "./machine.ts";
import { ipv4Of } from "./own.ts";
import { startRoom, type Room, type RoomTimes } from "./room.ts";
import { writeState, type VmRecord } from "./state.ts";

/** A beat's image while none is installed: the desk takes no runner that boots it. */
const NO_IMAGE = "0".repeat(64);
/** Workrooms remembered after their end, so an open the desk offers again is not started twice. */
const ENDED_KEPT = 1_000;
/** After a work answer whose opens were all left, the wait before asking again. */
const LEFT_PAUSE_MS = 5_000;
/** After one that offered only workrooms already running, which the desk offers until they report opened. */
const HELD_PAUSE_MS = 1_000;
/**
 * Why the runner takes no work while the desk does not say the public IPv4 address it sees the runner from. A private
 * or reserved one does not count: it would be a proxy's or the LAN's, not the router's internet side.
 */
export const SEEN_MISSING = "The desk's last beat answer named no IPv4 address this Mac is seen from, so workrooms could reach the router.";
/** How long `stop --now` waits for live workrooms to report their end before the runner exits anyway. */
const STOP_WAIT_MS = 20_000;
/** A VM's console log is emptied past this size, so a guest that prints without end cannot fill the disk. */
export const CONSOLE_BYTES_MAX = 16 << 20;
const GIB = 2 ** 30;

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
  /** How often the STOP file, the free disk and the VMs' console logs are looked at. */
  tickMs?: number;
  consoleMaxBytes?: number;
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
  /** The STOP file was there at the last look. */
  let draining = false;
  let stopping = false;
  let finished = false;
  let exit!: (code: number) => void;
  const exited = new Promise<number>((resolve) => (exit = resolve));
  let tick: NodeJS.Timeout | undefined;
  let beaten!: () => void;
  /** Settles once the desk answers a beat. */
  const firstBeat = new Promise<void>((resolve) => (beaten = resolve));
  /**
   * The public IPv4 address the desk's last beat answer saw the runner from, which own.ts refuses to workrooms. Without
   * one the runner cannot keep a workroom off the router's internet side, so it takes no work.
   */
  let seenIPv4: string | null = null;
  let answered = false;
  let watching = false;
  /** Workrooms already stopped for the disk, so each is logged once. */
  const diskStopped = new Set<string>();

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
    if (image) return image;
    if (deskImage && deskImage !== config.image) return "The desk takes another VM image.";
    const launcher = await deps.launcher.refusal();
    if (launcher) return launcher;
    try {
      const free = await deps.machine.diskFree(home.root);
      if (free < config.diskFloorGiB * 2 ** 30) return `Only ${gib(free)} GiB of disk is free, under the ${config.diskFloorGiB} GiB floor.`;
      const level = await deps.machine.pressure();
      if (level >= config.pressureLevel) return `The kernel reports memory pressure (level ${level}).`;
    } catch (error) {
      return `The Mac's disk or memory could not be read: ${(error as Error).message.slice(0, 100)}`;
    }
    if (!seenIPv4) return SEEN_MISSING;
    return null;
  }

  /** Sends a beat; true when its answer lets the runner take work it held back for want of a seen address. */
  async function beat(): Promise<boolean> {
    const why = await holdBack();
    const answer = await desk.beat({ version: deps.version, image: config.image ?? NO_IMAGE, slots: config.slots, free: Math.max(0, config.slots - rooms.size), accepting: why === null, why: why?.slice(0, 200) ?? null, rooms: [...rooms.keys()].slice(0, 8) }, signal);
    deskImage = answer.image;
    deps.policy.own.seen(answer.seen);
    const was = seenIPv4;
    const ipv4 = ipv4Of(answer.seen);
    seenIPv4 = ipv4 && refusal(ipv4) === null ? ipv4 : null;
    if (!seenIPv4 && (was || !answered)) log(was ? "error" : "warn", "seen_missing", { seen: answer.seen ?? null });
    answered = true;
    beaten();
    for (const instance of answer.stale) rooms.get(instance)?.stop("destroyed", "The desk no longer knows this workroom.");
    if (Math.abs(answer.now * 1_000 - Date.now()) > 30_000) log("warn", "clock_skew", { desk: answer.now, here: Math.floor(Date.now() / 1_000) });
    return why === SEEN_MISSING && seenIPv4 !== null;
  }

  async function beatLoop() {
    while (!signal.aborted) {
      let again = false;
      try {
        // Once a seen address lets the runner take work, the desk hears so at once, not a beat later.
        again = await beat();
      } catch (error) {
        if (signal.aborted) return;
        const e = error as DeskError;
        log(e.kind === "mac" ? "error" : "warn", "beat_failed", { kind: e.kind ?? "error", status: e.status ?? null });
      }
      if (!again) await pause(deps.beatMs ?? BEAT_SECONDS * 1_000, signal);
    }
  }

  /**
   * Starts the workroom when the runner takes work and has a free slot; otherwise leaves it, and the desk's open waits.
   * An open for a workroom already running is `held`; one that already ended counts as left.
   */
  async function take(open: Open): Promise<"taken" | "held" | "left"> {
    if (rooms.has(open.instance)) return "held";
    if (ended.has(open.instance)) return "left";
    const full = () => (rooms.size >= config.slots ? "Every slot is in use." : null);
    const leaving = () => (stopping || signal.aborted ? "The runner is stopping." : null);
    const why = leaving() ?? full() ?? (await holdBack()) ?? leaving() ?? full();
    if (why) {
      log("info", "open_left", { instance: open.instance, why });
      return "left";
    }
    const room = startRoom(open, { desk, launcher: deps.launcher, seal: deps.seal, policy: deps.policy, image: config.image!, jobs: home.jobs, clock: deps.clock, log, track, ...(deps.times ? { times: deps.times } : {}), ...(deps.egressLimits ? { egressLimits: deps.egressLimits } : {}) });
    rooms.set(open.instance, room);
    log("info", "room_taken", { instance: open.instance, kind: open.kind, browser: open.browser, network: open.network !== null });
    void room.done.then(() => {
      rooms.delete(open.instance);
      diskStopped.delete(open.instance);
      ended.add(open.instance);
      if (ended.size > ENDED_KEPT) ended.delete(ended.values().next().value!);
      checkDrain();
    });
    return "taken";
  }

  /** Tells the desk at once that an open it sent cannot run here, so the workroom is not left waiting for it. */
  function refuseOpen(instance: string) {
    if (rooms.has(instance) || ended.has(instance)) return;
    ended.add(instance);
    void desk.closed(instance, { why: "failed", detail: "The desk's open for this workroom is not the shape this runner takes.", egress: NO_EGRESS }).catch((error: unknown) => log("warn", "closed_unreported", { instance, why: "failed", kind: (error as DeskError).kind ?? "error" }));
  }

  async function workLoop() {
    // No work before the desk has answered a beat, and none while the last answer named no IPv4 address (holdBack).
    await Promise.race([firstBeat, new Promise((resolve) => signal.addEventListener("abort", resolve, { once: true }))]);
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
      const outcomes = new Set<string>();
      for (const item of work.bad) {
        log("error", "work_item_refused", { what: item.what, instance: item.instance });
        if (item.what === "open" && item.instance) refuseOpen(item.instance);
        outcomes.add("left");
      }
      for (const open of work.opens) outcomes.add(await take(open));
      // An open the desk still offers comes straight back: ask again after a while, not at once.
      if (outcomes.has("left") && !outcomes.has("taken")) await pause(LEFT_PAUSE_MS, signal);
      else if (outcomes.has("held") && !outcomes.has("taken")) await pause(HELD_PAUSE_MS, signal);
    }
  }

  /** Empties a VM's console log past its limit; vfkit may keep writing at its old offset, so blocks are what count. */
  function trimConsole(room: Room) {
    const path = room.console();
    const max = deps.consoleMaxBytes ?? CONSOLE_BYTES_MAX;
    const s = path ? statSync(path, { throwIfNoEntry: false }) : undefined;
    if (!path || !s || s.blocks * 512 <= max) return;
    truncateSync(path, 0);
    log("warn", "console_trimmed", { instance: room.instance, bytes: s.blocks * 512 });
  }

  /** Each tick: destroys every live VM when the disk is under the hard floor, and keeps console logs in bounds. */
  async function watch() {
    if (watching || finished) return;
    watching = true;
    try {
      const free = await deps.machine.diskFree(home.root);
      if (free < config.hardFloorGiB * GIB) {
        const detail = `Only ${gib(free)} GiB of disk was free, under the ${config.hardFloorGiB} GiB the runner keeps, so the workroom was stopped.`;
        for (const room of rooms.values()) {
          if (diskStopped.has(room.instance)) continue;
          diskStopped.add(room.instance);
          log("error", "disk_floor", { instance: room.instance, free });
          room.stop("failed", detail);
        }
      }
      for (const room of rooms.values()) trimConsole(room);
    } catch (error) {
      log("warn", "watch_failed", { error: (error as Error).message.slice(0, 160) });
    } finally {
      watching = false;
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

  /** With the STOP file in place, ends the service once no workroom is live; taking it away before then lifts the drain. */
  function checkDrain() {
    if (finished) return;
    const stop = existsSync(home.stop);
    if (stop !== draining) log("info", stop ? "draining" : "drain_lifted", { rooms: rooms.size });
    draining = stop;
    if (draining && rooms.size === 0) finish(0);
  }

  return {
    /** Serves until a drain or a stop ends it; settles with the exit code. */
    run(): Promise<number> {
      save();
      log("info", "runner_started", { version: deps.version, image: config.image, slots: config.slots });
      checkDrain();
      if (finished) return exited;
      tick = setInterval(() => {
        checkDrain();
        void watch();
      }, deps.tickMs ?? 1_000);
      void beatLoop();
      void workLoop();
      return exited;
    },
    /** Destroys every live workroom, reports each as `failed` with `detail`, and ends the service. */
    async stopNow(detail: string) {
      stopping = true;
      for (const room of rooms.values()) room.stop("failed", detail);
      const settled = new AbortController();
      await Promise.race([Promise.all([...rooms.values()].map((room) => room.done)), pause(STOP_WAIT_MS, settled.signal)]);
      settled.abort();
      finish(0);
    },
    rooms: () => [...rooms.keys()],
  };
}
