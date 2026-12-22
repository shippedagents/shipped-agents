import { randomBytes } from "node:crypto";
import { Readable, Writable } from "node:stream";
import type { Context, Hono } from "hono";
import { OpenRefused, type Launcher, type LauncherAlert, type Opened, type OpenOptions } from "../workroom/launcher.ts";
import type { RunnerSettings } from "./settings.ts";
import { AUTH_HEADER, AuthError, authenticate, beatSchema, CHUNK_MAX, closedSchema, END_HEADER, LIVE_SECONDS, mac, MAC_HEADER, NonceCache, OFFSET_HEADER, openedSchema, openSchema, ROOM_GRACE_SECONDS, RUNNER_PROTOCOL, sealSecrets, WAIT_MAX, type Beat, type Closed, type Egress, type Open, type RunnerKey } from "./wire.ts";

/**
 * The desk's side of the runner: a workroom launcher whose workrooms run on the runner's machine, and the routes that
 * machine polls. The desk never connects to the runner. Each workroom's stream is two byte logs: down, what the
 * protocol writes, which the runner reads from an offset; and up, what the runner posts from an offset, pushed to the
 * protocol in order. A request lost either way is sent again from where the other end stands.
 *
 * Every request is the runner's, signed by a key `SA_RUNNER_KEYS` pins, and every answer carries the desk's MAC under
 * `SA_RUNNER_SECRET`, so neither end takes the other's word from anyone else.
 */

/** How long a runner has, once it took a workroom, to say it opened. */
const OPENED_MS = 240_000;
/** How long a destroy waits for the runner to say the workroom is gone before it counts as not done yet. */
const DESTROY_WAIT_MS = 15_000;
/**
 * How long the desk keeps a workroom it asked to destroy while its runner is away, in seconds. Past that it forgets
 * it: the runner destroys every workroom it holds that the desk does not know, as stale, when it next checks in, and
 * kills each VM a minute after its end whatever happens.
 */
const FORGET_SECONDS = 600;
/** How much of a workroom's down log the runner may leave unread before the protocol's writes wait. */
const DOWN_HIGH = 8 << 20;
/** How much of a workroom's up stream the protocol may leave unread before an up request waits to be answered. */
const UP_HIGH = 8 << 20;
/** The most a request's body may be: a chunk, or a small JSON document. */
const BODY_MAX = CHUNK_MAX + 4096;
/**
 * The most of a body read to check a request's signature before the rate limit has let it in: every request the runner
 * sends but a large stream chunk, which waits for the limit's word like any other caller's.
 */
const PRECHECK_BYTES = 64 << 10;
const SWEEP_MS = 5_000;
const INSTANCE = /^[0-9a-f]{32}$/;

type State = "waiting" | "queued" | "taken" | "opened" | "destroying" | "closed";

interface Room {
  instance: string;
  task: string;
  runner: string | null;
  state: State;
  open: Open | null;
  /** When the runner last touched the workroom: took it, opened it, or moved its stream. */
  touched: number;
  /** When the desk asked for it to be destroyed; null before. */
  destroying: number | null;
  wallet: string | null;
  image: string | null;
  closed: Closed | null;
  down: Down;
  up: Up;
}

interface RunnerState {
  key: RunnerKey;
  beat: Beat | null;
  at: number;
}

/** What the protocol wrote and the runner has not confirmed reading yet, from `base` on. */
interface Down {
  base: number;
  chunks: Buffer[];
  held: number;
  ended: boolean;
  /** A write held back while the runner is far behind, released as it catches up. */
  blocked: (() => void) | null;
  input: Writable;
}

interface Up {
  received: number;
  ended: boolean;
  output: Readable;
  /** Called once the protocol reads again, so an up request held for room can be answered. */
  wanted: (() => void) | null;
}

export interface RunnerDeskOptions {
  settings: Pick<RunnerSettings, "keys" | "image" | "secret" | "waitSeconds">;
  log?: (text: string, level?: "info" | "warn" | "error") => void;
  /** Unix seconds. */
  now?: () => number;
  /** Shorter waits for the tests: how long a taken workroom has to open, and a destroy waits to be confirmed. */
  openedMs?: number;
  destroyWaitMs?: number;
  graceSeconds?: number;
  forgetSeconds?: number;
  sweepMs?: number;
}

export function runnerLauncher({ settings, log = () => {}, now = () => Math.floor(Date.now() / 1000), openedMs = OPENED_MS, destroyWaitMs = DESTROY_WAIT_MS, graceSeconds = ROOM_GRACE_SECONDS, forgetSeconds = FORGET_SECONDS, sweepMs = SWEEP_MS }: RunnerDeskOptions) {
  const runners = new Map<string, RunnerState>(settings.keys.map((key) => [key.id, { key, beat: null, at: 0 }]));
  const rooms = new Map<string, Room>();
  const nonces = new NonceCache();
  /** Requests the rate limit's check read and authenticated, so their route takes them as they are and spends no nonce twice. */
  const prechecked = new WeakMap<Context, { body: Uint8Array; auth: Authenticated | AuthError }>();
  /** Requests refused for their signature, counted for the operator: anyone can send them, so none is a log line. */
  let refusals = 0;
  /** Everyone waiting for something to change: a beat, work queued, bytes down, a room opened or closed. */
  const listeners = new Set<() => void>();
  const notify = () => {
    for (const listener of [...listeners]) listener();
  };
  /** Resolves at the next change, after `ms`, or once `signal` aborts, whichever comes first. */
  const change = (ms: number, signal?: AbortSignal) =>
    new Promise<void>((resolve) => {
      const done = () => {
        listeners.delete(done);
        clearTimeout(timer);
        signal?.removeEventListener("abort", done);
        resolve();
      };
      const timer = setTimeout(done, Math.max(0, ms));
      timer.unref();
      listeners.add(done);
      signal?.addEventListener("abort", done, { once: true });
    });
  let offlineSince: number | null = null;

  const live = (r: RunnerState) => r.beat !== null && now() - r.at < LIVE_SECONDS && r.beat.image === settings.image;
  const mine = (runner: string) => [...rooms.values()].filter((room) => room.runner === runner);
  /** A runner's free slots: what its last beat said, less the workrooms handed to it since that it did not list. */
  const freeOf = (r: RunnerState) => {
    if (!live(r) || !r.beat!.accepting) return 0;
    const since = mine(r.key.id).filter((room) => ["queued", "taken", "opened"].includes(room.state) && !r.beat!.rooms.includes(room.instance)).length;
    return Math.max(0, r.beat!.free - since);
  };
  const anyLive = () => [...runners.values()].some(live);
  const pick = () => [...runners.values()].find((r) => freeOf(r) > 0) ?? null;

  function newRoom(task: string): Room {
    const instance = randomBytes(16).toString("hex");
    const down: Down = { base: 0, chunks: [], held: 0, ended: false, blocked: null, input: null as unknown as Writable };
    down.input = new Writable({
      highWaterMark: 1 << 20,
      write(chunk: Buffer, _encoding, callback) {
        down.chunks.push(Buffer.from(chunk));
        down.held += chunk.length;
        notify();
        if (down.held < DOWN_HIGH) callback();
        else down.blocked = () => callback();
      },
      final(callback) {
        down.ended = true;
        notify();
        callback();
      },
      destroy(error, callback) {
        down.ended = true;
        down.blocked = null;
        notify();
        callback(error);
      },
    });
    const up: Up = { received: 0, ended: false, wanted: null, output: null as unknown as Readable };
    up.output = new Readable({
      highWaterMark: 1 << 20,
      read() {
        const wanted = up.wanted;
        up.wanted = null;
        wanted?.();
      },
    });
    return { instance, task, runner: null, state: "waiting", open: null, touched: now(), destroying: null, wallet: null, image: null, closed: null, down, up };
  }

  /** The first `max` bytes of `chunks`, joining only the chunks they span. */
  function head(chunks: Buffer[], max: number) {
    const taken: Buffer[] = [];
    let size = 0;
    for (const chunk of chunks) {
      if (size >= max) break;
      taken.push(chunk.subarray(0, max - size));
      size += taken.at(-1)!.length;
    }
    return Buffer.concat(taken);
  }

  /** Drops what the runner confirmed reading: everything before `offset`. */
  function trim(down: Down, offset: number) {
    let drop = offset - down.base;
    while (drop > 0 && down.chunks.length) {
      const first = down.chunks[0]!;
      if (first.length <= drop) {
        down.chunks.shift();
        drop -= first.length;
        down.held -= first.length;
        down.base += first.length;
      } else {
        down.chunks[0] = first.subarray(drop);
        down.held -= drop;
        down.base += drop;
        drop = 0;
      }
    }
    if (down.blocked && down.held < DOWN_HIGH) {
      const release = down.blocked;
      down.blocked = null;
      release();
    }
  }

  /**
   * The workroom's stream ends from the runner's side. While the protocol still reads it, it sees the stream end, and
   * the lost-workroom path takes over.
   */
  function end(room: Room, why: string, level: "info" | "warn" = "warn") {
    if (room.up.ended) return;
    log(`runner workroom ${room.instance} of task ${room.task}: ${why}`, level);
    room.up.ended = true;
    room.up.output.push(null);
  }

  /** The workroom is gone from the runner: as it said, with its egress, or as its beat showed, with none. */
  function close(room: Room, closed: Closed | null) {
    room.closed = closed;
    room.state = "closed";
    end(room, closed ? `the runner closed it (${closed.why}${closed.detail ? `: ${closed.detail.slice(0, 160)}` : ""})` : "its runner no longer holds it", "info");
    rooms.delete(room.instance);
    notify();
  }

  /** Marks the workroom for its runner to destroy, from now. */
  function toDestroy(room: Room) {
    room.state = "destroying";
    room.destroying ??= now();
  }

  /**
   * Opened workrooms nobody touched for the grace period are lost. A taken one has its own bound, to open. One the desk
   * asked to destroy, whose runner stayed away past `forgetSeconds`, is forgotten, so nothing waits on a machine gone.
   */
  function sweep() {
    const at = now();
    for (const room of [...rooms.values()]) {
      if (room.state === "opened" && at - room.touched > graceSeconds) end(room, `the runner has not touched it for ${at - room.touched} s`);
      if (room.state === "destroying" && at - room.destroying! > forgetSeconds && !live(runners.get(room.runner!)!)) {
        log(`runner workroom ${room.instance} of task ${room.task}: forgotten after ${at - room.destroying!} s with its runner away; the runner destroys it as stale when it checks in`, "warn");
        close(room, null);
      }
    }
    if (anyLive()) offlineSince = null;
    else offlineSince ??= at;
  }
  const sweeper = setInterval(sweep, sweepMs);
  sweeper.unref();

  /** The runner's workroom for `task` once it says it opened, waiting for a runner first when none can take one. */
  async function open(task: string, signal?: AbortSignal, { kind = "build", until = now() + 7_200, runner }: OpenOptions = {}): Promise<Opened> {
    signal?.throwIfAborted();
    const asked = now();
    const room = newRoom(task);
    rooms.set(room.instance, room);
    const giveUp = (why: string) => {
      room.state = "closed";
      rooms.delete(room.instance);
      notify();
      return new Error(why);
    };
    try {
      // The wait the hire was quoted, or less if the desk now offers less, so its timings hold whatever changed since.
      const wait = Math.min(runner?.wait ?? settings.waitSeconds, settings.waitSeconds);
      const by = Math.min(now() + wait, until);
      for (;;) {
        if (signal?.aborted) throw giveUp("The open was given up.");
        const chosen = room.state === "waiting" ? pick() : runners.get(room.runner!)!;
        if (room.state === "waiting" && chosen) {
          // Held to the runner's own format before it is offered: one open the runner cannot read would fail its every poll.
          const open = openSchema.safeParse({
            instance: room.instance,
            kind,
            until,
            protocol: RUNNER_PROTOCOL,
            network: kind === "acceptance" ? null : (runner?.network ?? null),
            browser: kind === "build" && runner?.browser === true,
            secrets: kind === "build" && runner && Object.keys(runner.secrets).length ? sealSecrets(chosen.key.seal, room.instance, runner.secrets) : null,
            client: runner?.client ?? "0x0000000000000000000000000000000000000000",
          });
          if (!open.success) throw giveUp(`The workroom's open is not in the runner's format (${open.error.issues.map((i) => `${i.path.join(".") || "open"}: ${i.message}`).join("; ").slice(0, 300)}), so it was not offered.`);
          room.runner = chosen.key.id;
          room.state = "queued";
          room.open = open.data;
          notify();
        }
        if (room.state === "queued" && !live(chosen!)) {
          // The runner went away before it took the workroom: another may take it, within the same wait.
          room.runner = null;
          room.open = null;
          room.state = "waiting";
        }
        if (room.state === "taken" || room.state === "opened" || room.state === "closed") break;
        if (now() >= by) throw giveUp(`No runner took the workroom within ${wait} s.`);
        await change(Math.min(5_000, (by - now()) * 1000), signal);
      }
      const takenBy = Date.now() + openedMs;
      while (room.state === "taken") {
        if (signal?.aborted) {
          void destroy(room).catch(() => {});
          throw new Error("The open was given up.");
        }
        if (Date.now() >= takenBy) {
          void destroy(room).catch(() => {});
          throw new Error(`The runner took the workroom and did not open it within ${openedMs / 1000} s.`);
        }
        await change(takenBy - Date.now(), signal);
      }
      if (room.state !== "opened") {
        const detail = room.closed?.detail ? `: ${room.closed.detail.slice(0, 160).replace(/\.$/, "")}` : "";
        throw room.closed?.why === "refused" ? new OpenRefused(`The runner refused to open the workroom${detail}.`) : new Error(`The runner could not open the workroom (${room.closed?.why ?? "closed"}${detail}).`);
      }
    } catch (error) {
      if (room.state === "waiting" || room.state === "queued") giveUp("");
      throw error;
    }
    return {
      instance: room.instance,
      protocol: RUNNER_PROTOCOL,
      ...(room.image ? { image: room.image } : {}),
      wallet: room.wallet,
      waited: now() - asked,
      input: room.down.input,
      output: room.up.output,
      egress: () => room.closed?.egress ?? null,
      destroy: (signal?: AbortSignal) => destroy(room, signal),
    };
  }

  /** Asks the runner to destroy the workroom; done once it says so, or its beat no longer lists it. */
  async function destroy(room: Room, signal?: AbortSignal) {
    if (room.state === "closed") return;
    if (room.state === "waiting" || room.state === "queued") {
      room.state = "closed";
      rooms.delete(room.instance);
      notify();
      return;
    }
    toDestroy(room);
    end(room, "destroyed on the desk's word", "info");
    notify();
    const by = Date.now() + destroyWaitMs;
    const gone = () => (room.state as State) === "closed";
    while (!gone() && Date.now() < by && !signal?.aborted) await change(by - Date.now(), signal);
    if (!gone()) throw new Error("the runner has not confirmed it destroyed the workroom");
  }

  /** The `x-desk-mac`'d answer to a request that carried `nonce`. */
  function answer(c: Context, status: number, nonce: string, body: Uint8Array | Record<string, unknown> | null, headers: Record<string, string> = {}) {
    const bytes = body === null ? new Uint8Array() : body instanceof Uint8Array ? body : Buffer.from(JSON.stringify(body), "utf8");
    const all = { ...headers, [MAC_HEADER]: mac({ secret: settings.secret, status, nonce, body: bytes, stream: { offset: headers[OFFSET_HEADER] ?? null, end: headers[END_HEADER] ?? null }, now: now() }), "cache-control": "no-store", ...(body === null ? {} : { "content-type": body instanceof Uint8Array ? "application/octet-stream" : "application/json" }) };
    return status === 204 ? c.body(null, 204, all) : c.body(bytes as Uint8Array<ArrayBuffer>, status as 200, all);
  }

  /** The request's body, refused past `max` before more of it is read. */
  async function bodyOf(c: Context, max = BODY_MAX): Promise<Uint8Array | null> {
    const declared = Number(c.req.header("content-length") ?? 0);
    if (declared > max) return null;
    const stream = c.req.raw.body;
    if (!stream) return new Uint8Array();
    const parts: Uint8Array[] = [];
    let size = 0;
    for await (const chunk of stream as AsyncIterable<Uint8Array>) {
      size += chunk.length;
      if (size > max) return null;
      parts.push(chunk);
    }
    return Buffer.concat(parts);
  }

  /** The path and query exactly as the runner sent them, which its signature covers. */
  const sentPath = (c: Context) => {
    const url = c.req.raw.url;
    return url.slice(url.indexOf("/", url.indexOf("//") + 2));
  };

  type Authenticated = ReturnType<typeof authenticate>;
  type Signed = { runner: RunnerState; nonce: string; body: Uint8Array };

  /** The request's signature checked over `body`, its nonce spent; the refusal when it does not hold. */
  function check(c: Context, body: Uint8Array): Authenticated | AuthError {
    try {
      return authenticate(c.req.header(AUTH_HEADER), { keys: settings.keys, method: c.req.method, path: sentPath(c), body, end: c.req.header(END_HEADER) ?? null, now: now(), seen: nonces });
    } catch (error) {
      if (!(error instanceof AuthError)) throw error;
      refusals++;
      return error;
    }
  }

  /** Checks the runner's signature, answering for it when it fails. */
  async function signed(c: Context): Promise<Signed | Response> {
    // A refusal is MAC'd to the nonce the request claims, so a runner whose clock is off learns why from the desk.
    const claimed = /^v1 [0-9a-f]{16} \d{1,12} ([0-9a-f]{32}) /.exec(c.req.header(AUTH_HEADER) ?? "")?.[1] ?? "0".repeat(32);
    const pre = prechecked.get(c);
    const body = pre?.body ?? (await bodyOf(c));
    if (!body) return answer(c, 413, claimed, { error: "too_large", detail: `A request to the desk's runner routes is at most ${BODY_MAX} bytes.` });
    const auth = pre?.auth ?? check(c, body);
    if (auth instanceof AuthError) return answer(c, 401, claimed, { error: "unauthorized", detail: `The desk refused the request: ${auth.message}.` });
    return { runner: runners.get(auth.runner.id)!, nonce: auth.nonce, body };
  }

  /**
   * Whether the request is a pinned runner's, by its signature checked in full: never by the key id alone, which anyone
   * can write. Only a body small enough to read before the rate limit is checked here; the route takes what was read.
   */
  async function exempt(c: Context): Promise<boolean> {
    if (!runners.has(/^v1 ([0-9a-f]{16}) /.exec(c.req.header(AUTH_HEADER) ?? "")?.[1] ?? "")) return false;
    const declared = c.req.header("content-length");
    if (c.req.raw.body && (declared === undefined || Number(declared) > PRECHECK_BYTES)) return false;
    const body = await bodyOf(c, PRECHECK_BYTES);
    if (!body) return false;
    const auth = check(c, body);
    prechecked.set(c, { body, auth });
    return !(auth instanceof AuthError);
  }

  const json = (body: Uint8Array): unknown => {
    try {
      return JSON.parse(Buffer.from(body).toString("utf8"));
    } catch {
      return undefined;
    }
  };

  /** A count from the query: a whole number of at most `max`, or null. */
  const count = (value: string | undefined, max: number) => (value !== undefined && /^\d{1,15}$/.test(value) && Number(value) <= max ? Number(value) : null);

  /** The room a request names, when it is this runner's; an answer for why not otherwise. */
  function roomFor(c: Context, s: Signed): Room | Response {
    const instance = c.req.param("instance") ?? "";
    const room = INSTANCE.test(instance) ? rooms.get(instance) : undefined;
    if (!room || room.runner !== s.runner.key.id) return answer(c, 404, s.nonce, { error: "unknown_room", detail: "The desk holds no workroom by that instance for this runner. Destroy it." });
    if (room.state === "destroying") return answer(c, 410, s.nonce, { error: "room_gone", detail: "The desk has given this workroom up. Destroy it." });
    return room;
  }

  function mount(app: Hono, seenOf: (c: Context) => string | null = () => null) {
    app.post("/v1/runner/beat", async (c) => {
      const s = await signed(c);
      if (s instanceof Response) return s;
      const parsed = beatSchema.safeParse(json(s.body));
      if (!parsed.success) return answer(c, 400, s.nonce, { error: "bad_beat", detail: parsed.error.issues.map((i) => `${i.path.join(".") || "beat"}: ${i.message}`).join("; ").slice(0, 500) });
      const beat = parsed.data;
      const was = live(s.runner);
      const before = s.runner.beat;
      s.runner.beat = beat;
      s.runner.at = now();
      if (beat.image !== settings.image) log(`runner ${s.runner.key.id} boots image ${beat.image}, not ${settings.image}: it gets no work`, "warn");
      else if (!was) log(`runner ${s.runner.key.id} checked in: ${beat.free} of ${beat.slots} slots free${beat.accepting ? "" : `, taking no work (${beat.why ?? "no reason given"})`}`, "info");
      else if (before && before.accepting !== beat.accepting) log(beat.accepting ? `runner ${s.runner.key.id} takes work again: ${beat.free} of ${beat.slots} slots free` : `runner ${s.runner.key.id} takes no work now (${beat.why ?? "no reason given"})`, "info");
      // A workroom the runner no longer lists after the desk asked for it to go is gone.
      for (const room of mine(s.runner.key.id)) if (room.state === "destroying" && !beat.rooms.includes(room.instance)) close(room, null);
      const stale = beat.rooms.filter((instance) => {
        const room = rooms.get(instance);
        return !room || room.runner !== s.runner.key.id || room.state === "destroying";
      });
      sweep();
      notify();
      return answer(c, 200, s.nonce, { now: now(), seen: seenOf(c), stale, image: settings.image });
    });

    app.get("/v1/runner/work", async (c) => {
      const s = await signed(c);
      if (s instanceof Response) return s;
      const wait = count(c.req.query("wait"), 3_600) ?? 0;
      const by = Date.now() + Math.min(wait, WAIT_MAX) * 1000;
      for (;;) {
        // An open is offered again on every poll until the runner says it opened or closed, so a lost answer loses
        // nothing; the runner starts an instance once, whatever it is offered. The open's own time runs from the first.
        const offered = live(s.runner) ? mine(s.runner.key.id).filter((room) => room.state === "queued" || room.state === "taken").slice(0, 4) : [];
        const destroys = mine(s.runner.key.id).filter((room) => room.state === "destroying").slice(0, 8).map((room) => room.instance);
        if (offered.some((room) => room.state === "queued") || destroys.length || Date.now() >= by) {
          const fresh = offered.filter((room) => room.state === "queued");
          for (const room of fresh) {
            room.state = "taken";
            room.touched = now();
          }
          if (fresh.length) notify();
          return answer(c, 200, s.nonce, { opens: offered.map((room) => room.open!), destroys });
        }
        await change(by - Date.now(), c.req.raw.signal);
        if (c.req.raw.signal.aborted) return answer(c, 200, s.nonce, { opens: [], destroys: [] });
      }
    });

    app.post("/v1/runner/rooms/:instance/opened", async (c) => {
      const s = await signed(c);
      if (s instanceof Response) return s;
      const room = roomFor(c, s);
      if (room instanceof Response) return room;
      const parsed = openedSchema.safeParse(json(s.body));
      if (!parsed.success) return answer(c, 400, s.nonce, { error: "bad_opened", detail: "The opened document is not in its format." });
      if (room.state === "opened") return answer(c, 200, s.nonce, { ok: true });
      if (room.state !== "taken") return answer(c, 409, s.nonce, { error: "not_taken", detail: "This workroom was not handed to this runner to open." });
      if (parsed.data.image !== settings.image) {
        log(`runner workroom ${room.instance}: opened on image ${parsed.data.image}, not ${settings.image}`, "warn");
        toDestroy(room);
        notify();
        return answer(c, 410, s.nonce, { error: "wrong_image", detail: `The desk takes workrooms on image ${settings.image} only. Destroy this one.` });
      }
      room.state = "opened";
      room.touched = now();
      room.image = parsed.data.image;
      room.wallet = parsed.data.wallet;
      notify();
      return answer(c, 200, s.nonce, { ok: true });
    });

    app.get("/v1/runner/rooms/:instance/down", async (c) => {
      const s = await signed(c);
      if (s instanceof Response) return s;
      const room = roomFor(c, s);
      if (room instanceof Response) return room;
      if (room.state !== "opened") return answer(c, 409, s.nonce, { error: "not_opened", detail: "Say the workroom opened before reading its stream." });
      const offset = count(c.req.query("offset"), Number.MAX_SAFE_INTEGER);
      if (offset === null) return answer(c, 400, s.nonce, { error: "bad_offset", detail: "Give offset as a whole number of bytes." });
      const down = room.down;
      const tip = () => down.base + down.held;
      if (offset < down.base || offset > tip()) return answer(c, 409, s.nonce, { error: "bad_offset", detail: `The desk holds the stream from ${down.base} to ${tip()}.`, base: down.base, end: tip() });
      room.touched = now();
      trim(down, offset);
      const wait = count(c.req.query("wait"), 3_600) ?? 0;
      const by = Date.now() + Math.min(wait, WAIT_MAX) * 1000;
      while (tip() === offset && !down.ended && Date.now() < by && !c.req.raw.signal.aborted) await change(by - Date.now(), c.req.raw.signal);
      room.touched = now();
      const ending: Record<string, string> = down.ended ? { [END_HEADER]: String(tip()) } : {};
      if (tip() === offset) return answer(c, 204, s.nonce, null, { [OFFSET_HEADER]: String(offset), ...ending });
      const bytes = head(down.chunks, CHUNK_MAX);
      const last = offset + bytes.length === tip();
      return answer(c, 200, s.nonce, bytes, { [OFFSET_HEADER]: String(offset), ...(last ? ending : {}) });
    });

    app.post("/v1/runner/rooms/:instance/up", async (c) => {
      const s = await signed(c);
      if (s instanceof Response) return s;
      const room = roomFor(c, s);
      if (room instanceof Response) return room;
      if (room.state !== "opened") return answer(c, 409, s.nonce, { error: "not_opened", detail: "Say the workroom opened before sending its stream." });
      const offset = count(c.req.query("offset"), Number.MAX_SAFE_INTEGER);
      if (offset === null) return answer(c, 400, s.nonce, { error: "bad_offset", detail: "Give offset as a whole number of bytes." });
      const up = room.up;
      // Where the desk stands, and nothing else: the runner sends again from there.
      if (offset > up.received) return answer(c, 409, s.nonce, { received: up.received });
      room.touched = now();
      const fresh = s.body.subarray(Math.min(s.body.length, up.received - offset));
      if (fresh.length && !up.ended) {
        up.received += fresh.length;
        up.output.push(Buffer.from(fresh));
      }
      const total = count(c.req.header(END_HEADER), Number.MAX_SAFE_INTEGER);
      if (total !== null && total === up.received && !up.ended) {
        up.ended = true;
        up.output.push(null);
      }
      // Answered once the protocol has room again, so a fast runner cannot fill the desk's memory.
      if (!up.ended && up.output.readableLength > UP_HIGH) {
        await new Promise<void>((resolve) => {
          up.wanted = resolve;
          setTimeout(resolve, WAIT_MAX * 1000).unref();
        });
      }
      room.touched = now();
      return answer(c, 200, s.nonce, { received: up.received });
    });

    app.post("/v1/runner/rooms/:instance/closed", async (c) => {
      const s = await signed(c);
      if (s instanceof Response) return s;
      const instance = c.req.param("instance");
      const room = rooms.get(instance);
      if (!room || room.runner !== s.runner.key.id) return answer(c, 200, s.nonce, { ok: true });
      const parsed = closedSchema.safeParse(json(s.body));
      if (!parsed.success) return answer(c, 400, s.nonce, { error: "bad_closed", detail: "The closed document is not in its format." });
      close(room, parsed.data);
      return answer(c, 200, s.nonce, { ok: true });
    });
  }

  const launcher = {
    open,
    /** Free slots of the live runners that take work, less the workrooms already handed to them. */
    free: () => [...runners.values()].reduce((sum, r) => sum + freeOf(r), 0),
    /** The longest a workroom waits for a runner, then for it to open, with a margin for the hello. */
    openMs: (settings.waitSeconds + openedMs / 1000 + 30) * 1000,
    offline: () => !anyLive(),
    /** Whether a runner has checked in within `LIVE_SECONDS` with the image the desk takes. */
    live: anyLive,
    alerts(): LauncherAlert[] {
      const at = now();
      sweep();
      const waiting = [...rooms.values()].filter((room) => room.state !== "closed");
      if (anyLive() || !waiting.length) return [];
      const since = offlineSince ?? at;
      const last = Math.max(0, ...[...runners.values()].map((r) => r.at));
      return [{ kind: "runner_offline", key: "runner", detail: `No runner has checked in with image ${settings.image.slice(0, 12)} ${last ? `since ${new Date(last * 1000).toISOString()}` : "since the desk started"}, and ${waiting.length} runner ${waiting.length === 1 ? "workroom waits" : "workrooms wait"} on one. Each waits up to SA_RUNNER_WAIT_SECONDS for a check-in, then its work fails and is refunded. Run shipped-runner doctor on the runner's machine.`, since }];
    },
    routes: { mount, exempt },
    /** Requests refused for their signature since the desk started. */
    refusals: () => refusals,
    /** Workrooms the desk holds for the runners, by state, and the egress of each the runner closed. For the tests and the operator. */
    rooms: () => [...rooms.values()].map((room) => ({ instance: room.instance, task: room.task, runner: room.runner, state: room.state })),
    sweep,
    stop: () => clearInterval(sweeper),
  } satisfies Launcher & Record<string, unknown>;
  return launcher;
}

export type RunnerLauncher = ReturnType<typeof runnerLauncher>;
export type { Egress };
