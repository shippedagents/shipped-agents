import { closeSync, constants, existsSync, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, rmdirSync, rmSync, unlinkSync, writeSync } from "node:fs";
import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from "node:crypto";
import { dirname, join, relative, sep } from "node:path";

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

/** A blob sealed under other epochs than the sealer's: re-seal it with `reseal` before opening it here. */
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

const BACKUP = "shipped-agents/backup/v1";
// Files a running desk rewrites or that a restore must not bring back: write-ahead logs, half-written temporaries.
const TRANSIENT = /(\.tmp|-wal|-shm|-journal)$/;

/**
 * Every file under `dir` in one blob sealed under the app's key: sealed files as they are, everything else (the sqlite
 * store) encrypted by the archive itself. It opens in any CVM of the same app whose compose hash the KMS allows at
 * these epochs, so it can be kept anywhere. Take it from a consistent copy of the store (sqlite `VACUUM INTO`).
 */
export function backup(dir: string, sealer: Sealer, at = Math.floor(Date.now() / 1000)): Buffer {
  const files: Record<string, string> = {};
  const walk = (path: string) => {
    for (const entry of readdirSync(path, { withFileTypes: true })) {
      const full = join(path, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile() && !TRANSIENT.test(entry.name)) files[relative(dir, full).split(sep).join("/")] = readFileSync(full).toString("base64");
    }
  };
  walk(dir);
  const plain = Buffer.from(JSON.stringify({ format: BACKUP, at, files }));
  try {
    return sealer.seal(plain, BACKUP);
  } finally {
    plain.fill(0);
  }
}

/** Writes a backup into an empty `dir`. An archive from older key epochs opens with `keyFor`, as in `reseal`. */
export async function restore(archive: Uint8Array, dir: string, current: Sealer, keyFor?: (epochs: Epochs) => Promise<Sealer>): Promise<{ at: number; files: string[] }> {
  if (existsSync(dir) && readdirSync(dir).length) throw new Error(`${dir} is not empty; restore into an empty data directory.`);
  const { epochs } = header(archive);
  const same = epochs.root === current.epochs.root && epochs.app === current.epochs.app;
  if (!same && !keyFor) throw new EpochMismatch(epochs, current.epochs);
  const opener = same ? current : await keyFor!(epochs);
  const plain = opener.open(archive, BACKUP);
  if (opener !== current) opener.close();
  const { format, at, files } = JSON.parse(plain.toString("utf8")) as { format: string; at: number; files: Record<string, string> };
  plain.fill(0);
  if (format !== BACKUP) throw new Error(`The archive is ${format}, not a ${BACKUP}.`);
  const written: string[] = [];
  for (const [name, content] of Object.entries(files)) {
    if (name.split("/").some((part) => part === ".." || part === "") || name.startsWith("/")) throw new Error(`The archive names a path outside the data directory: ${name}.`);
    const path = join(dir, ...name.split("/"));
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    writeAtomic(path, Buffer.from(content, "base64"));
    written.push(name);
  }
  if (!same && keyFor) await reseal(dir, current, keyFor);
  return { at, files: written.sort() };
}
