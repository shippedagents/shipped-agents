import { closeSync, constants, existsSync, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, rmdirSync, rmSync, unlinkSync, writeSync } from "node:fs";
import { open } from "node:fs/promises";
import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from "node:crypto";
import { dirname, join } from "node:path";

const VERSION = 2;
const IV = 12;
const TAG = 16;
const MAX_LABEL = 512;

/**
 * The KMS key epochs a sealing key was derived under. dstack derives app keys from the KMS root of `root` and the
 * app's key generation `app`; either one changing gives a different key, so every sealed blob records both.
 */
export interface Epochs {
  root: number;
  app: number;
}

export interface Sealer {
  epochs: Epochs;
  seal: (plain: Uint8Array, label: string) => Buffer;
  open: (sealed: Uint8Array, label: string) => Buffer;
  /** Wipes the derived key. The sealer cannot be used afterwards. */
  close: () => void;
}

/** A blob sealed under epochs other than the sealer's: re-seal it with `reseal` before opening it here. */
export class EpochMismatch extends Error {
  readonly sealed: Epochs;
  readonly current: Epochs;
  constructor(sealed: Epochs, current: Epochs) {
    super(`Sealed under key epochs ${sealed.root}/${sealed.app}, but the current sealing key is ${current.root}/${current.app}.`);
    this.sealed = sealed;
    this.current = current;
  }
}

/**
 * The header in front of every sealed blob: version, root epoch and app epoch (u32, big endian), then the label. The
 * whole header is the AES-GCM associated data, so a blob moved to another slot or relabelled fails to open.
 */
export function header(sealed: Uint8Array): { epochs: Epochs; label: string; body: number } {
  const data = Buffer.from(sealed.buffer, sealed.byteOffset, sealed.byteLength);
  if (data.length < 11 || data[0] !== VERSION) throw new Error("The sealed data is not in a known format.");
  const length = data.readUInt16BE(9);
  if (length > MAX_LABEL || data.length < 11 + length + IV + TAG) throw new Error("The sealed data is truncated.");
  return { epochs: { root: data.readUInt32BE(1), app: data.readUInt32BE(5) }, label: data.subarray(11, 11 + length).toString("utf8"), body: 11 + length };
}

function headerFor(epochs: Epochs, label: string) {
  const name = Buffer.from(label, "utf8");
  if (name.length > MAX_LABEL) throw new Error("A sealing label is at most 512 bytes.");
  const out = Buffer.alloc(11 + name.length);
  out[0] = VERSION;
  out.writeUInt32BE(epochs.root, 1);
  out.writeUInt32BE(epochs.app, 5);
  out.writeUInt16BE(name.length, 9);
  name.copy(out, 11);
  return out;
}

/** AES-256-GCM under a key derived from `root`. The caller's copy of `root` is left alone; wipe it once this returns. */
export function sealer(root: Uint8Array, epochs: Epochs = { root: 0, app: 0 }): Sealer {
  if (root.length < 32) throw new Error("The sealing root has to be at least 32 bytes.");
  for (const value of [epochs.root, epochs.app]) if (!Number.isInteger(value) || value < 0 || value > 0xffffffff) throw new Error("Key epochs are 32-bit counts.");
  const key = Buffer.from(hkdfSync("sha256", root, Buffer.alloc(0), "shipped-agents/seal/v1", 32));
  let closed = false;
  const usable = () => {
    if (closed) throw new Error("The sealer was closed.");
    return key;
  };
  return {
    epochs: { ...epochs },
    seal(plain, label) {
      const aad = headerFor(epochs, label);
      const iv = randomBytes(IV);
      const cipher = createCipheriv("aes-256-gcm", usable(), iv);
      cipher.setAAD(aad);
      const body = Buffer.concat([cipher.update(plain), cipher.final()]);
      return Buffer.concat([aad, iv, body, cipher.getAuthTag()]);
    },
    open(sealed, label) {
      const data = Buffer.from(sealed);
      const parsed = header(data);
      if (parsed.label !== label) throw new Error(`Sealed data for ${parsed.label} cannot be opened as ${label}.`);
      if (parsed.epochs.root !== epochs.root || parsed.epochs.app !== epochs.app) throw new EpochMismatch(parsed.epochs, epochs);
      const decipher = createDecipheriv("aes-256-gcm", usable(), data.subarray(parsed.body, parsed.body + IV));
      decipher.setAAD(data.subarray(0, parsed.body));
      decipher.setAuthTag(data.subarray(data.length - TAG));
      try {
        return Buffer.concat([decipher.update(data.subarray(parsed.body + IV, data.length - TAG)), decipher.final()]);
      } catch {
        throw new Error(`Sealed data for ${label} does not open with this key.`);
      }
    },
    close() {
      key.fill(0);
      closed = true;
    },
  };
}

/**
 * Replaces `path` with `data` so that a crash leaves the old file or the new one, never a mix: write a temporary file
 * next to it, flush it, rename it over the target and flush the directory entry.
 */
export function writeAtomic(path: string, data: Uint8Array, mode = 0o600) {
  const tmp = `${path}.${randomBytes(6).toString("hex")}.tmp`;
  const fd = openSync(tmp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, mode);
  try {
    let written = 0;
    while (written < data.length) written += writeSync(fd, data, written);
    fsyncSync(fd);
  } catch (error) {
    closeSync(fd);
    rmSync(tmp, { force: true });
    throw error;
  }
  closeSync(fd);
  renameSync(tmp, path);
  const dir = openSync(dirname(path), constants.O_RDONLY);
  try {
    fsyncSync(dir);
  } finally {
    closeSync(dir);
  }
}

/** Overwrites every file under `path` with random bytes, flushes it and removes it, then removes the folders. Links are removed, never followed. */
export function shred(path: string) {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat) return;
  if (stat.isDirectory()) {
    for (const name of readdirSync(path)) shred(join(path, name));
    rmdirSync(path);
    return;
  }
  if (stat.isFile()) overwrite(path);
  unlinkSync(path);
}

/** Fills a file with random bytes and flushes it. A link found in its place is refused, never written through. */
function overwrite(path: string) {
  const fd = openSync(path, constants.O_RDWR | constants.O_NOFOLLOW);
  try {
    const { size: length } = fstatSync(fd);
    for (let at = 0; at < length; at += 1 << 20) {
      const size = Math.min(1 << 20, length - at);
      writeSync(fd, randomBytes(size), 0, size, at);
    }
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

/** Every file under `path`, or `path` itself when it is not a folder. */
export function filesUnder(path: string): string[] {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat) return [];
  if (!stat.isDirectory()) return [path];
  return readdirSync(path).flatMap((name) => filesUnder(join(path, name)));
}

/** Every sealed file under `dir`, at any depth. */
export function sealedFiles(dir: string): string[] {
  const out: string[] = [];
  const walk = (at: string) => {
    let entries;
    try {
      entries = readdirSync(at, { withFileTypes: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      throw error;
    }
    for (const entry of entries) {
      const path = join(at, entry.name);
      if (entry.isDirectory()) walk(path);
      else if (entry.isFile() && entry.name.endsWith(".sealed")) out.push(path);
    }
  };
  walk(dir);
  return out.sort();
}

/**
 * Moves every sealed file under `dir` to the current sealer's epochs. `keyFor` gives a sealer for older epochs; in a
 * CVM that is `getKey` with those epochs, which the KMS answers only while this compose hash is allowed at them.
 */
export async function reseal(dir: string, current: Sealer, keyFor: (epochs: Epochs) => Promise<Sealer>): Promise<string[]> {
  const old = new Map<string, Promise<Sealer>>();
  const moved: string[] = [];
  try {
    for (const path of sealedFiles(dir)) {
      const sealed = readFileSync(path);
      const { epochs, label } = header(sealed);
      if (epochs.root === current.epochs.root && epochs.app === current.epochs.app) continue;
      const id = `${epochs.root}/${epochs.app}`;
      if (!old.has(id)) old.set(id, keyFor(epochs));
      const plain = (await old.get(id)!).open(sealed, label);
      try {
        writeAtomic(path, current.seal(plain, label));
      } finally {
        plain.fill(0);
      }
      moved.push(path);
    }
  } finally {
    for (const pending of old.values()) await pending.then((s) => s.close(), () => {});
  }
  return moved;
}

const BACKUP = "shipped-agents/backup/v2";
const CHUNK = 1 << 20;
const MAX_NAME = 1_024;
/** The largest frame a backup holds: a chunk, its file's name, the label and the seal around them. */
const MAX_FRAME = CHUNK + MAX_NAME + 2_048;
/** Where a restore unpacks before it moves anything into the data directory, and the mark that it unpacked whole. */
export const RESTORING = ".restore";
const COMPLETE = ".complete";

/** An archive that is not a whole backup this desk can open: refused before anything is written. */
export class BackupError extends Error {}

/** A file as a backup takes it: its name in the archive, where to read it, and how many of its bytes. */
export interface BackupFile {
  name: string;
  path: string;
  size: number;
}

const frameOf = (sealed: Buffer) => {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(sealed.length);
  return Buffer.concat([length, sealed]);
};

/**
 * A backup as a stream of frames, each a 4-byte length and a blob sealed under the app's key: a start, the files in
 * chunks of at most 1 MiB, and an end. Every frame's label names the archive and the frame's place in it, so a frame
 * dropped, repeated, moved or taken from another archive does not open, and an archive without its end is incomplete.
 * The labels are readable without the key; the contents are not. A file is read up to `size` bytes, as it was when the
 * list was made. The archive opens in any CVM of the same app whose compose hash the KMS allows at these epochs.
 */
export async function* backupFrames(files: readonly BackupFile[], sealer: Sealer, at = Math.floor(Date.now() / 1000)): AsyncGenerator<Buffer> {
  const id = randomBytes(16).toString("hex");
  let n = 0;
  const seal = (kind: "start" | "file" | "end", plain: Buffer) => {
    try {
      return frameOf(sealer.seal(plain, `${BACKUP} ${id} ${n++} ${kind}`));
    } finally {
      plain.fill(0);
    }
  };
  yield seal("start", Buffer.from(JSON.stringify({ at })));
  for (const file of files) {
    const name = Buffer.from(file.name, "utf8");
    if (name.length > MAX_NAME) throw new Error(`The file name ${file.name.slice(0, 80)}… is too long to back up.`);
    const prefix = Buffer.alloc(2);
    prefix.writeUInt16BE(name.length);
    const handle = await open(file.path, "r");
    try {
      let done = 0;
      do {
        const chunk = Buffer.alloc(Math.min(CHUNK, file.size - done));
        const { bytesRead } = await handle.read(chunk, 0, chunk.length, done);
        if (bytesRead !== chunk.length) throw new Error(`${file.name} shrank while it was being backed up.`);
        done += bytesRead;
        yield seal("file", Buffer.concat([prefix, name, chunk]));
        chunk.fill(0);
      } while (done < file.size);
    } finally {
      await handle.close();
    }
  }
  yield seal("end", Buffer.from(JSON.stringify({ files: files.length })));
}

/** The sealed blobs of a backup stream, one per frame. Throws when the stream ends part way through a frame. */
export async function* backupBlobs(source: AsyncIterable<Uint8Array> | Iterable<Uint8Array>): AsyncGenerator<Buffer> {
  let pending = Buffer.alloc(0);
  for await (const chunk of source) {
    pending = pending.length ? Buffer.concat([pending, chunk]) : Buffer.from(chunk);
    while (pending.length >= 4) {
      const length = pending.readUInt32BE(0);
      if (length > MAX_FRAME) throw new BackupError("This is not a backup of a Shipped Agents desk.");
      if (pending.length < 4 + length) break;
      yield pending.subarray(4, 4 + length);
      pending = pending.subarray(4 + length);
    }
  }
  if (pending.length) throw new BackupError("The archive is cut short.");
}

/** Whether a stream of blobs ended with a backup's end frame: true for a whole archive. Needs no key. */
export const isEnd = (blob: Uint8Array) => / end$/.test(header(blob).label);

/** What `dir` holds besides a restore under way and the development seal key: a restore never writes over it. */
export function occupied(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir).filter((name) => name !== RESTORING && name !== "dev-seal.key").sort();
}

/**
 * Moves a restore that unpacked whole into the data directory, also when a restart cut the move short; a restore that
 * did not unpack whole is dropped. Runs before anything else opens the data directory.
 */
export function settleRestore(dir: string): boolean {
  const staging = join(dir, RESTORING);
  if (!existsSync(staging)) return false;
  if (!existsSync(join(staging, COMPLETE))) {
    rmSync(staging, { recursive: true, force: true });
    return false;
  }
  for (const name of readdirSync(staging)) if (name !== COMPLETE) renameSync(join(staging, name), join(dir, name));
  syncDir(dir);
  rmSync(staging, { recursive: true, force: true });
  return true;
}

/**
 * Restores a backup into `dir`, which may hold nothing but the development seal key. Every frame is opened and every
 * file written under `dir/.restore` first, so a wrong, tampered or partial archive leaves `dir` as it was; only a whole
 * archive is moved into place. An archive from older key epochs opens with `keyFor`, as in `reseal`, and is re-sealed
 * under the current ones before it is moved. `prepare` gets the staged copy, whole, before it is marked complete, with
 * the time the backup was taken, or null when its start frame names none: what it changes there is in place however
 * the restore ends. `at` is that time as well.
 */
export async function restore(source: AsyncIterable<Uint8Array> | Iterable<Uint8Array>, dir: string, current: Sealer, keyFor?: (epochs: Epochs) => Promise<Sealer>, prepare?: (staging: string, at: number | null) => void, limit?: { bytes: number; files: number }): Promise<{ at: number | null; files: string[] }> {
  let bytes = 0;
  const holding = occupied(dir);
  if (holding.length) throw new Error(`${dir} already holds ${holding.slice(0, 5).join(", ")}; restore into an empty data directory.`);
  const staging = join(dir, RESTORING);
  rmSync(staging, { recursive: true, force: true });
  mkdirSync(staging, { recursive: true, mode: 0o700 });
  let opener: Sealer | null = null;
  let fd: number | null = null;
  const closeFile = () => {
    if (fd === null) return;
    fsyncSync(fd);
    closeSync(fd);
    fd = null;
  };
  let at: number | null = null;
  const files = new Set<string>();
  try {
    let id = "";
    let n = 0;
    let ended = false;
    let writing: string | null = null;
    for await (const blob of backupBlobs(source)) {
      if (ended) throw new BackupError("The archive goes on after its end.");
      let parsed: ReturnType<typeof header>;
      try {
        parsed = header(blob);
      } catch (error) {
        throw new BackupError((error as Error).message);
      }
      const { epochs, label } = parsed;
      if (n === 0) {
        const start = new RegExp(`^${BACKUP} ([0-9a-f]{32}) 0 start$`).exec(label);
        if (!start) throw new BackupError("This is not a backup of a Shipped Agents desk.");
        id = start[1]!;
        const same = epochs.root === current.epochs.root && epochs.app === current.epochs.app;
        if (!same && !keyFor) throw new EpochMismatch(epochs, current.epochs);
        opener = same ? current : await keyFor!(epochs);
      }
      const kind = n === 0 ? "start" : label === `${BACKUP} ${id} ${n} end` ? "end" : "file";
      if (label !== `${BACKUP} ${id} ${n} ${kind}`) throw new BackupError(`Frame ${n} of the archive is missing or out of place.`);
      let plain: Buffer;
      try {
        plain = opener!.open(blob, label);
      } catch (error) {
        throw error instanceof EpochMismatch ? error : new BackupError((error as Error).message);
      }
      n++;
      if (kind === "start") {
        at = timeOf(plain);
        continue;
      }
      if (kind === "end") {
        closeFile();
        if ((JSON.parse(plain.toString("utf8")) as { files: number }).files !== files.size) throw new BackupError("The archive's end does not match its files.");
        ended = true;
        continue;
      }
      const length = plain.readUInt16BE(0);
      const name = plain.subarray(2, 2 + length).toString("utf8");
      if (name !== writing) {
        closeFile();
        const parts = name.split("/");
        if (limit && (files.size >= limit.files || parts.length > 16)) throw new BackupError("Too many files or directories for the restore check.");
        if (name.startsWith("/") || parts.some((part) => part === "" || part === "." || part === "..") || parts[0] === RESTORING || name === "dev-seal.key" || files.has(name)) {
          throw new BackupError(`The archive names a file it may not restore: ${name.slice(0, 200)}.`);
        }
        const path = join(staging, ...parts);
        mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
        fd = openSync(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600);
        writing = name;
        files.add(name);
      }
      const body = plain.subarray(2 + length);
      bytes += body.length;
      if (limit && bytes > limit.bytes) throw new BackupError("The restored files exceed the scratch limit.");
      for (let done = 0; done < body.length; ) done += writeSync(fd!, body, done);
      plain.fill(0);
    }
    if (!ended) throw new BackupError("The archive is cut short: it has no end.");
    if (opener !== current) await reseal(staging, current, keyFor!);
    prepare?.(staging, at);
    writeAtomic(join(staging, COMPLETE), Buffer.alloc(0));
  } catch (error) {
    if (fd !== null) closeSync(fd);
    rmSync(staging, { recursive: true, force: true });
    throw error;
  } finally {
    if (opener && opener !== current) opener.close();
  }
  settleRestore(dir);
  return { at, files: [...files].sort() };
}

/** The time a backup's start frame names, in unix seconds, or null when it names none that reads as one. */
function timeOf(start: Buffer): number | null {
  let at: unknown;
  try {
    at = (JSON.parse(start.toString("utf8")) as { at?: unknown }).at;
  } catch {
    return null;
  }
  return typeof at === "number" && Number.isSafeInteger(at) && at > 0 ? at : null;
}

/** Flushes a folder's entries, so a file created or renamed in it is still there after a crash. */
export function syncDir(dir: string) {
  const fd = openSync(dir, constants.O_RDONLY);
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}
