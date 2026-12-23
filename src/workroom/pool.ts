import { closeSync, constants, existsSync, fstatSync, fsyncSync, mkdirSync, openSync, readdirSync, readSync, renameSync, rmSync, statSync, writeSync } from "node:fs";
import { createHash, randomBytes } from "node:crypto";
import { dirname, join } from "node:path";
import { header, syncDir, type Sealer } from "../seal.ts";

/** The most plain bytes one sealed frame holds. */
export const FRAME = 1 << 20;
/** A sealed frame is its plain bytes and a header, tag and label of well under a KiB. */
const SEALED_MAX = FRAME + 4096;

/** The most a framed file of `bytes` plain bytes takes on disk: each frame, the start and the end, sealed, with its length. */
export const roomFor = (bytes: number) => bytes + (Math.ceil(bytes / FRAME) + 2) * (SEALED_MAX - FRAME + 4);

export class PoolError extends Error {}

/** What a framed file holds, as its end frame says and the reader checks: its plain size and sha256. */
export interface Stored {
  size: number;
  sha256: string;
}

/**
 * Writes bytes to `path` as a file of sealed frames, each a 4-byte length and a blob sealed under
 * `${label} ${n} ${kind}`: a start, the bytes in frames of at most 1 MiB, and an end that names their size and sha256.
 * So a frame dropped, repeated, moved, cut short or taken from another file does not open, and a file without its end
 * is incomplete. It holds one frame of plain bytes and its sealed copy at a time, never the whole file. The file
 * appears at `path` only once its end is written and flushed; until then it is a temporary file beside it.
 */
export function frameWriter(path: string, label: string, sealer: Sealer) {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const tmp = `${path}.${randomBytes(6).toString("hex")}.part`;
  const fd = openSync(tmp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600);
  const staged = Buffer.allocUnsafe(FRAME);
  const hash = createHash("sha256");
  const length = Buffer.alloc(4);
  let filled = 0;
  let size = 0;
  let n = 0;
  let open = true;
  const put = (kind: "start" | "data" | "end", plain: Buffer) => {
    const sealed = sealer.seal(plain, `${label} ${n++} ${kind}`);
    length.writeUInt32BE(sealed.length);
    for (const part of [length, sealed]) for (let at = 0; at < part.length; ) at += writeSync(fd, part, at);
  };
  const flush = () => {
    if (!filled) return;
    put("data", staged.subarray(0, filled));
    filled = 0;
  };
  const close = () => {
    if (!open) return;
    open = false;
    staged.fill(0);
    closeSync(fd);
  };
  put("start", Buffer.from("{}"));
  return {
    write(chunk: Uint8Array) {
      if (!open) throw new PoolError("The file is closed.");
      hash.update(chunk);
      size += chunk.length;
      for (let at = 0; at < chunk.length; ) {
        const take = Math.min(FRAME - filled, chunk.length - at);
        staged.set(chunk.subarray(at, at + take), filled);
        filled += take;
        at += take;
        if (filled === FRAME) flush();
      }
    },
    /**
     * Writes the end frame, flushes the file and moves it into place. `accept` sees the size and sha256 first, and
     * whatever it throws leaves the file out of place, for the caller to abort.
     */
    finish(accept: (stored: Stored) => void = () => {}): Stored {
      flush();
      const stored = { size, sha256: hash.digest("hex") };
      accept(stored);
      put("end", Buffer.from(JSON.stringify(stored)));
      fsyncSync(fd);
      close();
      renameSync(tmp, path);
      syncDir(dirname(path));
      return stored;
    },
    /** Drops what was written: nothing appears at `path`. */
    abort() {
      close();
      rmSync(tmp, { force: true });
    },
  };
}

/**
 * The plain bytes of a file `frameWriter` wrote, frame by frame, each checked to open under its label in order. Throws
 * on a frame that does not open, a file cut short, or an end whose size or sha256 differs from the bytes read; the
 * bytes already handed out are then not the whole file, and the caller drops what it made of them.
 */
export async function* frameReader(path: string, label: string, sealer: Sealer): AsyncGenerator<Buffer> {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const total = fstatSync(fd).size;
    const length = Buffer.alloc(4);
    let at = 0;
    let n = 0;
    const next = (): { kind: string; plain: Buffer } | null => {
      if (at === total) return null;
      if (readSync(fd, length, 0, 4, at) !== 4) throw new PoolError("The stored file is cut short.");
      const bytes = length.readUInt32BE(0);
      if (bytes > SEALED_MAX || at + 4 + bytes > total) throw new PoolError("The stored file is cut short.");
      const sealed = Buffer.allocUnsafe(bytes);
      if (readSync(fd, sealed, 0, bytes, at + 4) !== bytes) throw new PoolError("The stored file is cut short.");
      at += 4 + bytes;
      // The label is readable without the key: it says which frame this claims to be, and opening checks the claim.
      let claimed: string;
      try {
        claimed = header(sealed).label;
      } catch {
        throw new PoolError(`Frame ${n} of the stored file is not a sealed frame.`);
      }
      const kind = claimed.slice(`${label} ${n} `.length);
      if (!claimed.startsWith(`${label} ${n} `) || !["start", "data", "end"].includes(kind)) throw new PoolError(`Frame ${n} of the stored file is not in its place.`);
      n++;
      try {
        return { kind, plain: sealer.open(sealed, claimed) };
      } catch {
        throw new PoolError(`Frame ${n - 1} of the stored file does not open.`);
      }
    };
    const first = next();
    if (first?.kind !== "start") throw new PoolError("The stored file does not begin with its start.");
    const hash = createHash("sha256");
    let size = 0;
    for (;;) {
      const frame = next();
      if (!frame) throw new PoolError("The stored file ends without its end.");
      if (frame.kind === "start") throw new PoolError("The stored file has a second start.");
      if (frame.kind === "end") {
        const end = JSON.parse(frame.plain.toString("utf8")) as Stored;
        if (end.size !== size || end.sha256 !== hash.digest("hex")) throw new PoolError("The stored file's bytes are not the ones its end names.");
        if (next()) throw new PoolError("The stored file goes on after its end.");
        return;
      }
      hash.update(frame.plain);
      size += frame.plain.length;
      yield frame.plain;
    }
  } finally {
    closeSync(fd);
  }
}

export type FrameWriter = ReturnType<typeof frameWriter>;

const sizeOf = (path: string) => statSync(path, { throwIfNoEntry: false })?.size ?? 0;

/** Clears what a write cut off by a restart left behind: temporary files never moved into place. */
function tidy(dir: string) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  for (const name of readdirSync(dir)) if (name.endsWith(".part")) rmSync(join(dir, name), { force: true });
}

/**
 * The delivered files of workroom hires, one framed archive per task under `archives/`, within `quota` bytes on disk;
 * and, as a pool of its own under `evidence/`, a runner workroom's evidence, under the same rules.
 * A task reserves room for the largest archive, `max`, before its workroom opens, and holds it until its work ends, so
 * the archive it delivers always has room. The archive stays until its report is deleted.
 */
export function archivePool({ dir, quota, max, sealer, folder = "archives", kind = "workroom-archive" }: { dir: string; quota: number; max: number; sealer: Sealer; folder?: string; kind?: string }) {
  const root = join(dir, folder);
  tidy(root);
  const reserved = new Set<string>();
  const file = (task: string) => join(root, `${task}.sealed`);
  const label = (task: string) => `${kind} ${task}`;
  const room = roomFor(max);
  const tasks = () => readdirSync(root).filter((n) => n.endsWith(".sealed")).map((n) => n.slice(0, -".sealed".length));
  /** What the pool holds and has promised, apart from `except`'s: each task's archive, or its reservation if larger. */
  const taken = (except: string | null = null) => {
    let sum = 0;
    for (const task of new Set([...tasks(), ...reserved])) if (task !== except) sum += Math.max(sizeOf(file(task)), reserved.has(task) ? room : 0);
    return sum;
  };
  return {
    /** Takes room for the task's archive, once; false when the pool cannot promise it now, and the task waits. */
    reserve(task: string): boolean {
      if (reserved.has(task)) return true;
      if (taken(task) + Math.max(room, sizeOf(file(task))) > quota) return false;
      reserved.add(task);
      return true;
    },
    release: (task: string) => void reserved.delete(task),
    held: (task: string) => reserved.has(task),
    /** Writes the task's archive in place of any it had, within the room it reserved. */
    writer(task: string): FrameWriter {
      if (!reserved.has(task)) throw new PoolError(`Task ${task} holds no room for its archive.`);
      return frameWriter(file(task), label(task), sealer);
    },
    has: (task: string) => existsSync(file(task)),
    read: (task: string) => frameReader(file(task), label(task), sealer),
    drop: (task: string) => rmSync(file(task), { force: true }),
    tasks,
    used: () => taken(),
  };
}

export type ArchivePool = ReturnType<typeof archivePool>;

/**
 * The clients' files for workroom hires, framed and sealed under `inputs/<quote>/<n>`, n the file's place in the
 * terms, within `quota` bytes on disk. A file being uploaded holds the room its terms name until it is stored or
 * dropped, so two uploads never both count on the same room.
 */
export function inputPool({ dir, quota, sealer }: { dir: string; quota: number; sealer: Sealer }) {
  const root = join(dir, "inputs");
  mkdirSync(root, { recursive: true, mode: 0o700 });
  for (const quote of readdirSync(root)) tidy(join(root, quote));
  const uploading = new Map<string, number>();
  const folder = (quote: string) => join(root, quote);
  const file = (quote: string, at: number) => join(folder(quote), `${at}.sealed`);
  const label = (quote: string, at: number) => `workroom-input ${quote} ${at}`;
  const used = () => {
    let sum = [...uploading.values()].reduce((a, b) => a + b, 0);
    for (const quote of readdirSync(root)) for (const name of readdirSync(folder(quote))) sum += sizeOf(join(folder(quote), name));
    return sum;
  };
  return {
    has: (quote: string, at: number) => existsSync(file(quote, at)),
    uploading: (quote: string, at: number) => uploading.has(`${quote}/${at}`),
    /** Whether `bytes` more fit now. */
    fits: (bytes: number) => used() + roomFor(bytes) <= quota,
    /** Starts writing a file of `size` bytes, holding its room until `finish` or `abort`. */
    writer(quote: string, at: number, size: number): FrameWriter {
      const key = `${quote}/${at}`;
      if (uploading.has(key)) throw new PoolError("This file is being uploaded already.");
      const writer = frameWriter(file(quote, at), label(quote, at), sealer);
      uploading.set(key, roomFor(size));
      return {
        write: writer.write,
        finish: (accept?: (stored: Stored) => void) => {
          try {
            return writer.finish(accept);
          } finally {
            uploading.delete(key);
          }
        },
        abort: () => {
          uploading.delete(key);
          writer.abort();
        },
      };
    },
    read: (quote: string, at: number) => frameReader(file(quote, at), label(quote, at), sealer),
    drop: (quote: string) => rmSync(folder(quote), { recursive: true, force: true }),
    quotes: () => readdirSync(root),
    used,
  };
}

export type InputPool = ReturnType<typeof inputPool>;
