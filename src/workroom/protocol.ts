import { createHash, type Hash } from "node:crypto";
import { once } from "node:events";
import type { Readable, Writable } from "node:stream";
import { z } from "zod";

/**
 * The desk's side of the workroom protocol: one byte stream per workroom, framed as a kind byte, a 4-byte big-endian
 * length and the payload. Strictly request and answer. Anything the supervisor sends that does not fit is a fault, and a
 * fault loses the workroom: the desk never guesses what a bad frame meant.
 */

export const PROTOCOL = 1;
/**
 * A runner workroom's protocol (src/runner/wire.ts): version 1, and background commands, browser actions, the evidence
 * archive, delivered files withheld for holding a secret, and output scrubbed of the hire's secrets.
 */
export const RUNNER_PROTOCOL = 2;
/** The most a browser action's result may be, as its JSON. */
export const BROWSED_MAX = 256 << 10;
export const FRAME_MAX = 1 << 20;
/** The most of one stream a command may print. The supervisor kills it there; the desk faults past it. */
export const OUTPUT_MAX = 64 << 20;
/** A stream up to twice this is kept and shown whole; past it, its first and last `KEPT` bytes. */
export const KEPT = 16 << 10;
export const IDLE_MS = 10_000;
const ANSWER_MS = 30_000;
const EXEC_GRACE_MS = 10_000;
/** A transfer's deadline: 30 s, and a second for every MiB it declares. */
export const transferMs = (size: number, answerMs = ANSWER_MS) => answerMs + Math.ceil(size / (1 << 20)) * 1_000;

type Kind = "J" | "D" | "O" | "E";
const KINDS = new Set<string>(["J", "D", "O", "E"]);

export function frame(kind: Kind, payload: Uint8Array): Buffer {
  if (payload.length > FRAME_MAX) throw new Error(`A ${kind} frame holds at most ${FRAME_MAX} bytes.`);
  const header = Buffer.alloc(5);
  header.write(kind, 0, "latin1");
  header.writeUInt32BE(payload.length, 1);
  return Buffer.concat([header, payload]);
}

export const message = (body: Record<string, unknown>) => frame("J", Buffer.from(JSON.stringify(body), "utf8"));

/** Why a workroom was lost, in words for the operator's log and the record; never shown to the client as is. */
export class WorkroomLost extends Error {
  readonly code = "workroom_lost";
}

/** A request the supervisor would not do, by one of its fixed codes. The workroom is still there. */
export class WorkroomRefused extends Error {
  readonly code: string;
  constructor(code: string) {
    super(`The workroom refused the request (${code}).`);
    this.code = code;
  }
}

/** What a command printed on one stream, as the desk counted and hashed it itself. */
export interface Captured {
  bytes: number;
  sha256: string;
  /** The whole stream when it is at most `2 * KEPT` bytes; otherwise its first `KEPT` bytes. */
  head: Buffer;
  /** The last `KEPT` bytes of a longer stream; empty otherwise. */
  tail: Buffer;
  cut: boolean;
}

export interface Exited {
  exit: number | null;
  signal: string | null;
  timedOut: boolean;
  killedFor: "timeout" | "output" | null;
  ms: number;
  stdout: Captured;
  stderr: Captured;
}

/** Counts, hashes and keeps the ends of one stream as its bytes pass, in memory bounded by `3 * KEPT`. */
export class Capture {
  bytes = 0;
  readonly #hash: Hash = createHash("sha256");
  #first: Buffer[] = [];
  #firstLength = 0;
  #last = Buffer.alloc(0);

  add(chunk: Buffer) {
    this.bytes += chunk.length;
    this.#hash.update(chunk);
    if (this.#firstLength < 2 * KEPT) {
      const take = chunk.subarray(0, 2 * KEPT - this.#firstLength);
      this.#first.push(Buffer.from(take));
      this.#firstLength += take.length;
    }
    this.#last = Buffer.concat([this.#last, chunk.subarray(Math.max(0, chunk.length - KEPT))]);
    if (this.#last.length > KEPT) this.#last = Buffer.from(this.#last.subarray(this.#last.length - KEPT));
  }

  done(): Captured {
    const first = Buffer.concat(this.#first);
    const sha256 = this.#hash.digest("hex");
    if (this.bytes <= 2 * KEPT) return { bytes: this.bytes, sha256, head: first, tail: Buffer.alloc(0), cut: false };
    return { bytes: this.bytes, sha256, head: first.subarray(0, KEPT), tail: this.#last, cut: true };
  }
}

const id = z.number().int().nonnegative();
const sha256 = z.string().regex(/^[0-9a-f]{64}$/);
const count = z.number().int().nonnegative();
const answers = {
  ready: z.strictObject({ type: z.literal("ready"), id, instance: z.string(), protocol: z.union([z.literal(PROTOCOL), z.literal(RUNNER_PROTOCOL)]) }),
  stored: z.strictObject({ type: z.literal("stored"), id, instance: z.string(), name: z.string(), size: count, sha256 }),
  exited: z.strictObject({
    type: z.literal("exited"),
    id,
    instance: z.string(),
    exit: z.number().int().nullable(),
    signal: z.string().max(16).nullable(),
    timedOut: z.boolean(),
    killedFor: z.enum(["timeout", "output"]).nullable(),
    ms: count,
    bytes: z.strictObject({ stdout: count, stderr: count }),
  }),
  /** `withheld`, from a runner workroom only: files left out because they hold one of the hire's secrets. */
  archive: z.strictObject({ type: z.literal("archive"), id, instance: z.string(), size: count, sha256, entries: count, skipped: count, withheld: count.optional() }),
  unpacked: z.strictObject({ type: z.literal("unpacked"), id, instance: z.string(), entries: count, skipped: count }),
  closed: z.strictObject({ type: z.literal("closed"), id, instance: z.string() }),
  spawned: z.strictObject({ type: z.literal("spawned"), id, instance: z.string(), n: z.number().int().positive(), pid: z.number().int().positive() }),
  browsed: z.strictObject({ type: z.literal("browsed"), id, instance: z.string(), result: z.record(z.string(), z.unknown()) }),
};
/** `limit`: a background command over the workroom's limit. `unsupported`: a request a version 1 workroom does not take. */
const refused = z.strictObject({ type: z.literal("refused"), id, instance: z.string(), code: z.enum(["name", "hash", "size", "busy", "limit", "unsupported"]) });

type Answer<K extends keyof typeof answers> = z.infer<(typeof answers)[K]>;

interface Pending {
  expect: keyof typeof answers;
  id: number;
  /** Frames other than the answer the request takes: a command's output, an archive's bytes. */
  onData?: (kind: Kind, payload: Buffer) => void | Promise<void>;
  /** Called with the answer before the next frame is read; true keeps the request open for bytes that follow it. */
  onAnswer?: (answer: unknown) => boolean;
  resolve: (answer: unknown) => void;
  reject: (error: Error) => void;
  /**
   * Whether the idle timer runs, restarted on every frame either way: only while a transfer's frames move. It is off
   * while the supervisor works without sending, packing an archive before its first frame or unpacking after the
   * desk's last, and the request's own deadline, a second a MiB, bounds that.
   */
  idle: boolean;
}

export interface Workroom {
  readonly instance: string;
  /** Opens the protocol at `protocol`: 1, or 2 for a runner workroom. The supervisor must answer the same. */
  hello(limits: Record<string, number>, protocol?: 1 | 2): Promise<void>;
  put(name: string, size: number, digest: string, chunks: AsyncIterable<Uint8Array> | Iterable<Uint8Array>): Promise<void>;
  exec(command: string, timeoutMs: number): Promise<Exited>;
  /**
   * The archive of `/work/out`, or of the browser's `/evidence` on a runner workroom, its bytes handed to `sink` frame
   * by frame; `size` alone when it is over `max`.
   */
  archive(max: number, sink: (chunk: Buffer) => void | Promise<void>, dir?: "out" | "evidence"): Promise<Answer<"archive"> & { sent: boolean }>;
  /** Protocol 2: starts `command` in the background, its output in /work/.bg/<n>.log; it lives until the workroom closes. */
  spawn(command: string): Promise<{ n: number; pid: number }>;
  /** Protocol 2: one browser action, answered with its result as the browser service gave it. */
  browse(action: Record<string, unknown>, timeoutMs: number): Promise<Record<string, unknown>>;
  unpack(size: number, digest: string, max: number, chunks: AsyncIterable<Uint8Array> | Iterable<Uint8Array>): Promise<Answer<"unpacked">>;
  close(): Promise<void>;
  /** Set once the workroom is lost; every later request fails with it. */
  readonly lost: WorkroomLost | null;
  /** Resolves when the workroom is lost or closed, with why. */
  readonly ended: Promise<WorkroomLost | null>;
}

/**
 * Takes a runner hire's test secrets out of what its workroom answers, as the desk receives it, before anything counts,
 * hashes, records or shows it: each output stream through a scrubber of its own, and each browser result whole.
 */
export interface Scrub {
  stream: () => { push(chunk: Buffer): Buffer; end(): Buffer };
  json: (value: unknown) => unknown;
}

export interface Stream {
  /** The supervisor's stdin. */
  input: Writable;
  /** The supervisor's stdout. */
  output: Readable;
}

/**
 * The desk's end of one workroom's stream. `onLost` runs once, at the first fault, so the launcher can destroy the
 * workroom; the desk stops reading there and holds at most one frame of the stream in memory.
 */
export function connect(stream: Stream, instance: string, { onLost = () => {}, idleMs = IDLE_MS, answerMs = ANSWER_MS, scrub }: { onLost?: (error: WorkroomLost) => void; idleMs?: number; answerMs?: number; scrub?: Scrub } = {}): Workroom {
  let next = 0;
  let pending: Pending | null = null;
  let timer: NodeJS.Timeout | null = null;
  let idleTimer: NodeJS.Timeout | null = null;
  let lost: WorkroomLost | null = null;
  let closed = false;
  let version: 1 | 2 = PROTOCOL;
  let end!: (why: WorkroomLost | null) => void;
  const ended = new Promise<WorkroomLost | null>((resolve) => (end = resolve));

  const clearTimers = () => {
    if (timer) clearTimeout(timer);
    if (idleTimer) clearTimeout(idleTimer);
    timer = idleTimer = null;
  };
  const fault = (why: string) => {
    if (lost || closed) return;
    lost = new WorkroomLost(why);
    clearTimers();
    const p = pending;
    pending = null;
    stream.output.destroy();
    stream.input.destroy();
    p?.reject(lost);
    onLost(lost);
    end(lost);
  };
  const touch = () => {
    if (!pending?.idle) return;
    if (idleTimer) clearTimeout(idleTimer);
    idleTimer = setTimeout(() => fault(`no frame for ${idleMs / 1000} s inside a transfer`), idleMs);
    idleTimer.unref();
  };

  async function handle(kind: Kind, payload: Buffer) {
    const p = pending;
    if (!p) return fault(`a ${kind} frame came with no request open`);
    touch();
    if (kind !== "J") {
      if (!p.onData) return fault(`a ${kind} frame came that the open request does not take`);
      return p.onData(kind, payload);
    }
    let body: unknown;
    try {
      body = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(payload));
    } catch {
      return fault("a J frame was not UTF-8 JSON");
    }
    const no = refused.safeParse(body);
    const parsed = no.success ? no : answers[p.expect].safeParse(body);
    if (!parsed.success) return fault(`the answer to a request was not the ${p.expect} it waited for`);
    const answer = parsed.data as { id: number; instance: string };
    if (answer.id !== p.id) return fault("an answer carried another request's id");
    if (answer.instance !== instance) return fault("an answer carried another workroom's instance");
    if (no.success) {
      pending = null;
      clearTimers();
      return p.reject(new WorkroomRefused(no.data.code));
    }
    // An archive's bytes follow its answer: the request stays open until they are in.
    if (p.onAnswer?.(answer)) return;
    pending = null;
    clearTimers();
    p.resolve(answer);
  }

  (async () => {
    const chunks: Buffer[] = [];
    let held = 0;
    // The first n bytes held, joining only the chunks they span. Joining everything held to read a 5-byte header
    // copied a frame's bytes once for every chunk it arrived in: a 1 MiB frame in 64 KiB reads made 8 MiB of garbage.
    const peek = (n: number) => {
      if (chunks[0]!.length < n) {
        let spans = 0;
        for (let joined = 0; joined < n; spans++) joined += chunks[spans]!.length;
        chunks.splice(0, spans, Buffer.concat(chunks.slice(0, spans)));
      }
      return chunks[0]!.subarray(0, n);
    };
    const take = (n: number) => {
      const out = peek(n);
      const rest = chunks[0]!.subarray(n);
      if (rest.length) chunks[0] = rest;
      else chunks.shift();
      held -= n;
      return out;
    };
    try {
      for await (const chunk of stream.output as AsyncIterable<Buffer>) {
        if (lost || closed) return;
        chunks.push(chunk);
        held += chunk.length;
        while (held >= 5) {
          const header = peek(5);
          const kind = String.fromCharCode(header[0]!);
          const length = header.readUInt32BE(1);
          if (!KINDS.has(kind)) return fault(`a frame of unknown kind ${header[0]}`);
          if (length > FRAME_MAX) return fault(`a ${kind} frame of ${length} bytes, over the ${FRAME_MAX} a frame holds`);
          if (held < 5 + length) break;
          const payload = Buffer.from(take(5 + length).subarray(5));
          await handle(kind as Kind, payload);
          if (lost || closed) return;
        }
      }
      fault(held > 0 ? "the stream ended inside a frame" : "the stream ended");
    } catch (error) {
      fault(`the stream failed: ${(error as Error).message.slice(0, 160)}`);
    }
  })();

  /** Writes frames in order. Each one written restarts the idle timer, as each one read does: a transfer moves either way. */
  async function send(...frames: Buffer[]) {
    for (const f of frames) {
      if (!stream.input.write(f)) await Promise.race([once(stream.input, "drain"), ended]);
      if (lost || closed) return;
      touch();
    }
  }

  function request<K extends keyof typeof answers>(expect: K, body: Record<string, unknown>, ms: number, extra: Partial<Pick<Pending, "onData" | "onAnswer" | "idle">> = {}, after?: () => Promise<void>): Promise<Answer<K>> {
    if (lost) return Promise.reject(lost);
    if (closed) return Promise.reject(new WorkroomLost("the workroom is closed"));
    if (pending) return Promise.reject(new Error("A workroom takes one request at a time."));
    const n = next++;
    const answer = new Promise<Answer<K>>((resolve, reject) => {
      pending = { expect, id: n, resolve: resolve as (a: unknown) => void, reject, idle: extra.idle ?? false, ...(extra.onData ? { onData: extra.onData } : {}), ...(extra.onAnswer ? { onAnswer: extra.onAnswer } : {}) };
    });
    timer = setTimeout(() => fault(`no ${expect} within ${Math.round(ms / 1000)} s`), ms);
    timer.unref();
    touch();
    void (async () => {
      await send(message({ type: body.type, id: n, ...body }));
      if (!after) return;
      await after();
      // The desk's last frame is out; the supervisor sends nothing until it answers.
      const open = pending as Pending | null;
      if (open?.id === n) {
        open.idle = false;
        if (idleTimer) clearTimeout(idleTimer);
        idleTimer = null;
      }
    })().catch((error: Error) => fault(`could not write to the workroom: ${error.message.slice(0, 160)}`));
    return answer;
  }

  async function* framed(chunks: AsyncIterable<Uint8Array> | Iterable<Uint8Array>) {
    for await (const chunk of chunks) for (let at = 0; at < chunk.length; at += FRAME_MAX) yield frame("D", chunk.subarray(at, at + FRAME_MAX));
  }

  async function sendAll(chunks: AsyncIterable<Uint8Array> | Iterable<Uint8Array>, size: number) {
    let sent = 0;
    for await (const f of framed(chunks)) {
      sent += f.length - 5;
      if (sent > size) throw new Error(`more than the ${size} bytes declared`);
      await send(f);
      if (lost) return;
    }
    if (sent !== size) throw new Error(`${sent} bytes, not the ${size} declared`);
  }

  return {
    instance,
    get lost() {
      return lost;
    },
    ended,
    async hello(limits, protocol = PROTOCOL) {
      const ready = await request("ready", { type: "hello", protocol, instance, limits }, answerMs);
      if (ready.protocol !== protocol) {
        fault(`the workroom answered protocol ${ready.protocol} to a hello at ${protocol}`);
        throw lost!;
      }
      version = protocol;
    },
    async put(name, size, digest, chunks) {
      const stored = await request("stored", { type: "put", name, size, sha256: digest }, transferMs(size, answerMs), { idle: true }, () => sendAll(chunks, size));
      if (stored.name !== name || stored.size !== size || stored.sha256 !== digest) fault("a stored answer named another file");
      if (lost) throw lost;
    },
    async exec(command, timeoutMs) {
      // What arrived on each stream, counted as it came, and what the record keeps of it: the same bytes, or with a
      // runner hire's secrets the desk found in them taken out.
      const arrived = { O: 0, E: 0 };
      const kept = { O: new Capture(), E: new Capture() };
      const scrubbers = scrub ? { O: scrub.stream(), E: scrub.stream() } : null;
      const onData = (kind: Kind, payload: Buffer) => {
        if (kind !== "O" && kind !== "E") return fault(`a ${kind} frame came while a command ran`);
        if (arrived[kind] + payload.length > OUTPUT_MAX) return fault(`more than ${OUTPUT_MAX} bytes on one stream`);
        arrived[kind] += payload.length;
        kept[kind].add(scrubbers ? scrubbers[kind].push(payload) : payload);
      };
      const exited = await request("exited", { type: "exec", command, timeoutMs }, timeoutMs + EXEC_GRACE_MS, { onData });
      // The supervisor's count is its word; the desk's own count of what reached it is the record.
      if (exited.bytes.stdout !== arrived.O || exited.bytes.stderr !== arrived.E) {
        fault(`the workroom said ${exited.bytes.stdout} and ${exited.bytes.stderr} bytes, and ${arrived.O} and ${arrived.E} arrived`);
        throw lost!;
      }
      if (scrubbers) for (const kind of ["O", "E"] as const) kept[kind].add(scrubbers[kind].end());
      return { exit: exited.exit, signal: exited.signal, timedOut: exited.timedOut, killedFor: exited.killedFor, ms: exited.ms, stdout: kept.O.done(), stderr: kept.E.done() };
    },
    async archive(max, sink, dir = "out") {
      if (dir !== "out" && version < RUNNER_PROTOCOL) throw new WorkroomRefused("unsupported");
      let received = 0;
      let declared: Answer<"archive"> | null = null;
      const hash = createHash("sha256");
      let done!: (answer: Answer<"archive">) => void;
      const all = new Promise<Answer<"archive">>((resolve) => (done = resolve));
      const onAnswer = (answer: unknown) => {
        declared = answer as Answer<"archive">;
        if (declared.size === 0 || declared.size > max) return false;
        if (timer) clearTimeout(timer);
        timer = setTimeout(() => fault(`the archive's ${declared!.size} bytes did not arrive in time`), transferMs(declared.size, answerMs));
        timer.unref();
        return true;
      };
      const onData = async (kind: Kind, payload: Buffer) => {
        if (kind !== "D" || !declared) return fault("archive bytes came before the archive's answer");
        // From the first frame on, the bytes have to keep moving.
        if (!received && pending) {
          pending.idle = true;
          touch();
        }
        received += payload.length;
        if (received > declared.size) return fault("an archive sent more bytes than it declared");
        hash.update(payload);
        await sink(payload);
        if (received < declared.size) return;
        pending = null;
        clearTimers();
        done(declared);
      };
      // The supervisor packs and hashes /work/out before it answers, up to `max` bytes of it.
      const answering = request("archive", { type: "archive", max, ...(dir === "out" ? {} : { dir }) }, transferMs(max, answerMs), { onData, onAnswer });
      const answer = await Promise.race([answering, all]);
      if (answer.size === 0 || answer.size > max) return { ...answer, sent: false };
      await all;
      if (hash.digest("hex") !== answer.sha256) {
        fault("the archive's bytes do not hash to what its answer said");
        throw lost!;
      }
      return { ...answer, sent: true };
    },
    async unpack(size, digest, max, chunks) {
      return request("unpacked", { type: "unpack", size, sha256: digest, max }, transferMs(size, answerMs), { idle: true }, () => sendAll(chunks, size));
    },
    async spawn(command) {
      if (version < RUNNER_PROTOCOL) throw new WorkroomRefused("unsupported");
      const { n, pid } = await request("spawned", { type: "spawn", command }, answerMs);
      return { n, pid };
    },
    async browse(action, timeoutMs) {
      if (version < RUNNER_PROTOCOL) throw new WorkroomRefused("unsupported");
      const { result } = await request("browsed", { type: "browse", action, timeoutMs }, timeoutMs + EXEC_GRACE_MS);
      if (JSON.stringify(result).length > BROWSED_MAX) {
        fault(`a browser result over ${BROWSED_MAX} bytes`);
        throw lost!;
      }
      return scrub ? (scrub.json(result) as Record<string, unknown>) : result;
    },
    async close() {
      if (lost || closed) return;
      try {
        await request("closed", { type: "close" }, answerMs);
      } finally {
        closed = true;
        clearTimers();
        stream.input.end();
        end(null);
      }
    },
  };
}
