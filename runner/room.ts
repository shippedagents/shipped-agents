import type { KeyObject } from "node:crypto";
import { once } from "node:events";
import { copyFileSync, existsSync } from "node:fs";
import { isIP, type Socket } from "node:net";
import { guard } from "../src/net.ts";
import { CHUNK_MAX, GUEST_LINE_MAX, guestHelloSchema, hostRefusal, openSecrets, PROOF_PATH, proofNames, RESERVED_NAMES, setupAnswerSchema, WAIT_MAX, ROOM_GRACE_SECONDS, type Closed, type Open, type Setup } from "../src/runner/wire.ts";
import { backoff, pause, type Clock } from "./clock.ts";
import { DeskError, RoomGone, type Desk } from "./desk.ts";
import { egressProxy, resolveChecked, type EgressLimits, type Policy, type Reason } from "./egress.ts";
import { jobDir } from "./home.ts";
import type { VmLauncher, Vm } from "./launcher.ts";
import type { Log } from "./log.ts";
import type { VmRecord } from "./state.ts";

export const ROOM_TIMES = {
  /** From starting the VM to the guest's first connection. */
  bootMs: 120_000,
  /** For each setup line once the guest is connected; the guest starts its browser before it answers. */
  setupMs: 60_000,
  /** The VM is killed this long after the workroom's `until`, whatever the desk says. */
  killAfterMs: 60_000,
  /** The longest a workroom lives from the moment the runner takes it, whatever `until` the desk sends. */
  lifeMs: 2 * 60 * 60_000,
  /** Without one answer from the desk for this long, the desk has counted the workroom lost. */
  giveUpMs: (ROOM_GRACE_SECONDS + 30) * 1_000,
  /** How long the runner keeps trying to report a workroom's end. */
  reportMs: 120_000,
  /** The longest wait between two tries of a request for a live workroom, so a gap costs little once it closes. */
  retryMaxMs: 5_000,
};
export type RoomTimes = typeof ROOM_TIMES;

/** The VM's output held until the desk confirms it: at most this much unconfirmed before the VM is paused. */
const UP_HELD_MAX = 2 * CHUNK_MAX;
/**
 * Confirmed output kept anyway, so a desk that answers 409 with a count a little behind what it confirmed (it lost
 * the end of what it took) is sent those bytes again instead of losing the workroom.
 */
const UP_HISTORY = CHUNK_MAX;
const PROOF_BYTES_MAX = 64 << 10;
const PROOF_RESOLVE_MS = 10_000;

export interface RoomDeps {
  desk: Desk;
  launcher: VmLauncher;
  /** The runner's X25519 key, which opens the hire's sealed secrets. */
  seal: KeyObject;
  policy: Policy;
  image: string;
  jobs: string;
  clock: Clock;
  log: Log;
  /** Keeps state.json and the Mac's wakefulness in step with the VMs. */
  track: { started(vm: VmRecord): void; ended(instance: string, destroyed: boolean): void };
  times?: Partial<RoomTimes>;
  egressLimits?: EgressLimits;
}

export interface Room {
  readonly instance: string;
  /** The VM's console log, once it runs: the service keeps it under its size limit. */
  console(): string | null;
  /** Ends the workroom now: its VM destroyed and its end reported as `why`. A second call changes nothing. */
  stop(why: "destroyed" | "failed", detail: string): void;
  /** How it ended, once its VM is gone and the end is reported (or the reporting gave up). */
  readonly done: Promise<Closed>;
}

type Ending = Pick<Closed, "why" | "detail">;

function until<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(signal.reason as Error);
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason as Error);
    signal.addEventListener("abort", onAbort, { once: true });
    work.then(
      (value) => (signal.removeEventListener("abort", onAbort), resolve(value)),
      (error: unknown) => (signal.removeEventListener("abort", onAbort), reject(error as Error)),
    );
  });
}

function within<T>(work: Promise<T>, ms: number, why: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<never>((_, reject) => (timer = setTimeout(() => reject(new Error(why)), ms)));
  return Promise.race([work, late]).finally(() => clearTimeout(timer));
}

/** One JSON line of the setup exchange; bytes after it stay in the socket for the workroom's stream. */
async function readLine(socket: Socket, ms: number, signal: AbortSignal): Promise<string> {
  const deadline = Date.now() + ms;
  let held = Buffer.alloc(0);
  for (;;) {
    const chunk = socket.read() as Buffer | null;
    if (chunk) {
      held = Buffer.concat([held, chunk]);
      const at = held.indexOf(0x0a);
      if (at >= 0) {
        if (at + 1 < held.length) socket.unshift(held.subarray(at + 1));
        return held.subarray(0, at).toString("utf8");
      }
      if (held.length > GUEST_LINE_MAX) throw new Error("The VM sent a setup line over 64 KiB.");
      continue;
    }
    if (socket.readableEnded || socket.destroyed) throw new Error("The VM closed its connection during setup.");
    const left = deadline - Date.now();
    if (left <= 0) throw new Error(`The VM did not finish its setup within ${ms / 1000} s.`);
    const settled = new AbortController();
    const quit = AbortSignal.any([settled.signal, signal]);
    await Promise.race([once(socket, "readable", { signal: quit }), once(socket, "end", { signal: quit }), once(socket, "close", { signal: quit }), pause(left, quit)]).catch(() => {});
    settled.abort();
    if (signal.aborted) throw signal.reason as Error;
  }
}

function parseLine<T>(line: string, schema: { safeParse(value: unknown): { success: true; data: T } | { success: false } }, what: string): T {
  let value: unknown;
  try {
    value = JSON.parse(line);
  } catch {
    throw new Error(`The VM's ${what} is not JSON.`);
  }
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw new Error(`The VM's ${what} is not the shape the runner takes.`);
  return parsed.data;
}

/**
 * Boots the image once as a workroom's VM boots, with no network, no secrets and no work, and stops it once its guest
 * says hello: how an operator sees a VM start under the runner's own user and sandbox, which CI cannot show. `started`
 * hears of the VM as soon as it runs, so a check cut short can stop it later, and its console log is copied to `keep`
 * before the VM's folder goes. Answers the boot time and the guest's protocol, or throws why the VM did not come up;
 * the VM is stopped and its folder deleted either way.
 */
export async function bootCheck(launcher: VmLauncher, dir: string, { started = () => {}, keep, signal = new AbortController().signal, times = ROOM_TIMES }: { started?: (vm: Vm) => void; keep?: string; signal?: AbortSignal; times?: Pick<RoomTimes, "bootMs" | "setupMs"> } = {}): Promise<{ bootMs: number; protocol: number }> {
  const began = Date.now();
  const vm = await launcher.start({ instance: "boot-check", dir, egress: (socket) => socket.destroy() });
  started(vm);
  try {
    const gone = vm.exited.then(() => Promise.reject(new Error("The VM stopped before it connected.")));
    gone.catch(() => {});
    const control = await until(within(Promise.race([vm.control, gone]), times.bootMs, `The VM did not connect within ${times.bootMs / 1000} s.`), signal);
    control.on("error", () => {});
    const hello = parseLine(await readLine(control, times.setupMs, signal), guestHelloSchema, "hello");
    return { bootMs: Date.now() - began, protocol: hello.protocol };
  } catch (error) {
    const said = vm.said();
    throw new Error(`${(error as Error).message}${said ? ` vfkit said: ${said}` : ""}`);
  } finally {
    if (keep && existsSync(vm.console)) copyFileSync(vm.console, keep);
    await vm.destroy();
  }
}

/**
 * Whether `site` proves the client's control of it: https://<site>/.well-known/shipped-agents.txt names the client's
 * wallet. Fetched by the same rules as the workroom's own traffic: resolved here once, every address public and none of
 * them the Mac's own, and those answers pinned into the guard, so the fetch connects to an address checked here and
 * cannot resolve again. Answers why not, with the reason the egress summary counts, or null. `ours` marks a failure on
 * the runner's side, a name it could not resolve or a fetch that did not complete, which is not the client's to answer
 * for: the desk checked the same proof when it quoted.
 */
export async function proveSite(site: string, client: string, policy: Policy): Promise<{ reason: Reason; detail: string; ours?: true } | null> {
  const where = `https://${site}${PROOF_PATH}`;
  const unfetched = (reason: Reason, why: string) => ({ reason, detail: `The proof file at ${where} could not be fetched: ${why}` });
  const mapped = policy.map.get(site);
  const answers = mapped ? [{ address: mapped.address, family: isIP(mapped.address) }] : await resolveChecked(site, policy, PROOF_RESOLVE_MS);
  if (answers === "dns_failed") return { ...unfetched("dns_failed", `${site} could not be resolved from the test machine.`), ours: true };
  if (answers === "private_address") return unfetched("private_address", `${site} resolves to an address outside the public internet.`);
  if (answers === "own_address") return unfetched("own_address", `${site} resolves to this machine, its network or the address it is seen from.`);
  if (answers === "no_ipv4") return unfetched("no_ipv4", `${site} has no IPv4 address, and workrooms reach the internet over IPv4 only.`);
  const net = guard({
    limits: { maxBytes: PROOF_BYTES_MAX, timeoutMs: 15_000, idleMs: 10_000, requests: 1 },
    resolve: async () => answers,
    allow: mapped ? (address) => address === mapped.address : policy.allow,
    ...(policy.ca ? { ca: policy.ca } : {}),
  });
  let response: Response;
  try {
    response = await net.fetch(`https://${site}${mapped ? `:${mapped.port}` : ""}${PROOF_PATH}`, { headers: { accept: "text/plain" } });
  } catch (error) {
    return { ...unfetched("connect_failed", (error as Error).message.slice(0, 120)), ours: true };
  }
  const refused = (detail: string) => ({ reason: "proof" as const, detail });
  if (!response.ok) return refused(`The proof file at ${where} answered ${response.status}.`);
  if (net.truncated(response)) return refused(`The proof file at ${where} is larger than ${PROOF_BYTES_MAX / 1024} KiB.`);
  if (!proofNames(await response.text(), client)) return refused(`The proof file at ${where} does not name the client's wallet.`);
  return null;
}

/** The VM's output, held from what the desk confirmed (less `UP_HISTORY`) to what the VM has sent. */
class Outbox {
  /** The offset of the first byte held. */
  base = 0;
  total = 0;
  acked = 0;
  ended = false;
  #chunks: Buffer[] = [];
  #wake: (() => void) | null = null;

  get pending() {
    return this.total - this.acked;
  }
  add(chunk: Buffer) {
    this.#chunks.push(chunk);
    this.total += chunk.length;
    this.#signal();
  }
  end() {
    this.ended = true;
    this.#signal();
  }
  #signal() {
    this.#wake?.();
    this.#wake = null;
  }
  wait(signal: AbortSignal): Promise<void> {
    return until(new Promise<void>((resolve) => (this.#wake = resolve)), signal);
  }
  /** Up to `max` bytes from offset `from`, which is never below `base`. */
  slice(from: number, max: number): Buffer {
    const out: Buffer[] = [];
    let at = this.base;
    let size = 0;
    for (const chunk of this.#chunks) {
      const end = at + chunk.length;
      if (end > from && size < max) {
        const part = chunk.subarray(Math.max(0, from - at), Math.max(0, from - at) + (max - size));
        out.push(part);
        size += part.length;
      }
      at = end;
    }
    return Buffer.concat(out);
  }
  ack(received: number) {
    this.acked = received;
    const keepFrom = received - UP_HISTORY;
    while (this.#chunks.length && this.base + this.#chunks[0]!.length <= keepFrom) this.base += this.#chunks.shift()!.length;
  }
}

/**
 * Runs one workroom from the desk's open to its end: the site proofs, the secrets, the VM, the setup exchange, the
 * stream relayed both ways by byte offset, and the report of how it ended. Whatever ends it, the VM is destroyed and
 * its folder deleted before the end is reported.
 */
export function startRoom(open: Open, deps: RoomDeps): Room {
  const times = { ...ROOM_TIMES, ...deps.times };
  const { instance } = open;
  const { desk, log } = deps;
  const controller = new AbortController();
  const signal = controller.signal;
  let ending: Ending | null = null;
  let vm: Vm | null = null;
  let touched = Date.now();
  const proxy = egressProxy({ network: open.network, policy: deps.policy, ...(deps.egressLimits ? { limits: deps.egressLimits } : {}) });

  const stop = (why: Closed["why"], detail: string) => {
    if (ending) return;
    ending = { why, detail };
    controller.abort(new Error(detail));
  };
  // The desk's `until` is trusted only so far: a workroom never outlives `lifeMs` from now.
  const capped = deps.clock.now() + times.lifeMs;
  const end = Math.min(open.until * 1_000, capped);
  const deadline = deps.clock.at(end + times.killAfterMs, () => stop("timeout", end === capped ? "The workroom reached the runner's two-hour limit, and its VM was stopped." : "The workroom's time ran out, and its VM was stopped a minute after."));

  /** Tries a request for the live workroom until the desk answers, the workroom ends, or the desk has been gone too long. */
  async function retry<T>(what: string, quit: AbortSignal, work: () => Promise<T>): Promise<T> {
    for (let attempt = 0; ; attempt++) {
      try {
        const value = await work();
        touched = Date.now();
        return value;
      } catch (error) {
        if (error instanceof RoomGone || quit.aborted) throw error;
        const e = error as DeskError;
        log(e.kind === "mac" ? "error" : "warn", "desk_retry", { instance, what, kind: e.kind ?? "error", status: e.status ?? null });
        if (Date.now() - touched > times.giveUpMs) throw new Error(`The desk did not answer for ${Math.round(times.giveUpMs / 1000)} s.`);
        await pause(backoff(attempt, times.retryMaxMs), quit);
      }
    }
  }

  async function write(control: Socket, bytes: Buffer) {
    if (control.destroyed || control.writableEnded) return false;
    if (!control.write(bytes)) {
      const settled = new AbortController();
      const quit = AbortSignal.any([settled.signal, signal]);
      await Promise.race([once(control, "drain", { signal: quit }), once(control, "close", { signal: quit })]).catch(() => {});
      settled.abort();
    }
    return !control.destroyed;
  }

  async function downLoop(control: Socket, quit: AbortSignal) {
    let offset = 0;
    while (!quit.aborted) {
      const { bytes, end } = await retry("down", quit, () => desk.down(instance, offset, WAIT_MAX, quit));
      if (bytes.length) {
        if (!(await write(control, bytes))) return;
        offset += bytes.length;
      }
      if (end) return void control.end();
    }
  }

  async function upLoop(control: Socket, quit: AbortSignal) {
    const out = new Outbox();
    control.on("data", (chunk: Buffer) => {
      out.add(chunk);
      if (out.pending > UP_HELD_MAX) control.pause();
    });
    control.once("end", () => out.end());
    control.once("close", () => out.end());
    let offset = 0;
    for (;;) {
      if (offset === out.total && !out.ended) {
        await out.wait(quit);
        continue;
      }
      const bytes = out.slice(offset, CHUNK_MAX);
      const end = out.ended && offset + bytes.length === out.total;
      const answer = await retry("up", quit, () => desk.up(instance, offset, bytes, end, quit));
      if (answer.received < out.base || answer.received > out.total) throw new Error(`The desk holds ${answer.received} bytes of the workroom's output, a count the runner cannot resume from.`);
      if (answer.status === 409) log("warn", "up_resumed", { instance, from: offset, to: answer.received });
      offset = answer.received;
      out.ack(offset);
      if (control.isPaused() && out.pending <= UP_HELD_MAX / 2) control.resume();
      if (answer.status === 200 && end && offset === out.total) return;
    }
  }

  /** Both directions at once, until the VM's output has ended and the desk holds all of it. */
  async function relay(control: Socket) {
    const inner = new AbortController();
    const quit = AbortSignal.any([signal, inner.signal]);
    let failure: unknown = null;
    const down = downLoop(control, quit).catch((error: unknown) => {
      if (quit.aborted) return;
      failure = error;
      inner.abort(error);
    });
    try {
      await upLoop(control, quit);
    } catch (error) {
      throw failure ?? error;
    } finally {
      inner.abort();
      await down;
    }
    if (failure) throw failure;
  }

  async function setup(control: Socket, began: number, secrets: Record<string, string>) {
    parseLine(await readLine(control, times.setupMs, signal), guestHelloSchema, "hello");
    const bootMs = Date.now() - began;
    const message: Setup = { type: "setup", instance, kind: open.kind, until: Math.floor(end / 1_000), browser: open.browser, network: open.network !== null, sites: open.network?.sites ?? [], secrets };
    control.write(`${JSON.stringify(message)}\n`);
    const answer = parseLine(await readLine(control, times.setupMs, signal), setupAnswerSchema, "setup answer");
    return { bootMs, answer };
  }

  async function life(): Promise<Ending> {
    // The desk checks names when it quotes; one that gets here anyway is the desk's fault, not the client's.
    for (const name of [...(open.network?.sites ?? []), ...(open.network?.hosts ?? [])]) {
      const why = hostRefusal(name);
      if (why) return { why: "failed", detail: why };
    }
    // Every site, every time: there is no setting that skips a proof.
    for (const site of open.network?.sites ?? []) {
      const proof = await until(proveSite(site, open.client, deps.policy), signal);
      if (!proof) continue;
      proxy.refuse(site, 443, proof.reason);
      return { why: proof.ours ? "failed" : "refused", detail: proof.detail };
    }
    let secrets: Record<string, string> = {};
    if (open.secrets) {
      try {
        secrets = openSecrets(deps.seal, instance, open.secrets);
      } catch {
        return { why: "failed", detail: "The workroom's secrets could not be opened with this runner's key." };
      }
      const reserved = Object.keys(secrets).find((name) => RESERVED_NAMES.has(name));
      if (reserved) return { why: "failed", detail: `A secret may not be named ${reserved}.` };
    }
    if (signal.aborted) throw signal.reason as Error;
    const began = Date.now();
    const dir = jobDir({ jobs: deps.jobs }, instance);
    // Not raced against the signal: a VM that starts after the workroom ended would be left running.
    vm = await deps.launcher.start({ instance, dir, egress: proxy.handle });
    deps.track.started({ instance, pid: vm.pid, started: vm.started, dir });
    log("info", "vm_started", { instance, pid: vm.pid });
    const gone = vm.exited.then(() => Promise.reject(new Error("The VM stopped before it connected.")));
    gone.catch(() => {});
    const control = await until(within(Promise.race([vm.control, gone]), times.bootMs, `The VM did not connect within ${times.bootMs / 1000} s.`), signal);
    control.on("error", () => {});
    const { bootMs, answer } = await setup(control, began, secrets);
    secrets = {};
    if (answer.type === "setup-failed") return { why: "failed", detail: `The VM's setup failed: ${answer.why}` };
    await retry("opened", signal, () => desk.opened(instance, { image: deps.image, bootMs, wallet: answer.wallet }, signal));
    log("info", "room_opened", { instance, bootMs });
    await relay(control);
    return { why: "ended", detail: "The workroom's stream ended." };
  }

  async function report(closed: Closed) {
    const began = Date.now();
    for (let attempt = 0; ; attempt++) {
      try {
        return await desk.closed(instance, closed);
      } catch (error) {
        if (Date.now() - began > times.reportMs) return log("error", "closed_unreported", { instance, why: closed.why });
        log("warn", "desk_retry", { instance, what: "closed", kind: (error as DeskError).kind ?? "error", status: (error as DeskError).status ?? null });
        await pause(backoff(attempt, 10_000));
      }
    }
  }

  const done = (async (): Promise<Closed> => {
    let end: Ending;
    try {
      end = await life();
    } catch (error) {
      end = ending ?? (error instanceof RoomGone ? { why: "destroyed", detail: "The desk no longer knows this workroom." } : { why: "failed", detail: (error as Error).message });
    }
    deadline.cancel();
    controller.abort();
    // Set inside life(), which the compiler cannot follow.
    const started = vm as Vm | null;
    if (started) {
      let destroyed = false;
      try {
        await started.destroy();
        destroyed = true;
      } catch (error) {
        log("error", "vm_not_destroyed", { instance, pid: started.pid, error: (error as Error).message.slice(0, 160) });
      }
      deps.track.ended(instance, destroyed);
    }
    proxy.close();
    const closed: Closed = { why: end.why, detail: end.detail.slice(0, 300), egress: proxy.summary() };
    log(end.why === "ended" ? "info" : "warn", "room_closed", { instance, why: end.why });
    await report(closed);
    return closed;
  })();

  return { instance, stop, done, console: () => (vm as Vm | null)?.console ?? null };
}
