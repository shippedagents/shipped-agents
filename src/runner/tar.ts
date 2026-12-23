/**
 * Reads a ustar archive as its bytes pass, the way the workroom's supervisor writes one: 512-byte headers, a pax record
 * for a long name, regular files and folders, two zero blocks at the end. It counts and hashes every regular file
 * itself, keeps the bytes of the few files `keep` names, and holds no more than one header at a time otherwise. No
 * Node-only import: the hash comes from the caller, so a browser can check an archive too.
 */

export interface Hasher {
  update: (bytes: Uint8Array) => void;
  /** The SHA-256, in lowercase hex. */
  digest: () => string;
}

export interface TarFile {
  name: string;
  bytes: number;
  sha256: string;
}

export class TarError extends Error {}

const BLOCK = 512;
const PAX_MAX = 1 << 20;
const text = new TextDecoder("utf-8");

const octal = (h: Uint8Array, at: number, width: number) => {
  const field = text.decode(h.subarray(at, at + width)).replace(/[\0 ].*$/s, "").trim();
  if (!/^[0-7]+$/.test(field)) throw new TarError("A tar header holds a number that is not octal.");
  return parseInt(field, 8);
};
const until0 = (bytes: Uint8Array) => {
  const end = bytes.indexOf(0);
  return bytes.subarray(0, end < 0 ? bytes.length : end);
};

export function tarReader(hasher: () => Hasher, { keep = () => false, keepMax = 1 << 20 }: { keep?: (name: string) => boolean; keepMax?: number } = {}) {
  const files: TarFile[] = [];
  const kept = new Map<string, Uint8Array>();
  let header = new Uint8Array(BLOCK);
  let filled = 0;
  let zeros = 0;
  let ended = false;
  let longName: string | null = null;
  /** The entry whose bytes are passing, and what is left of them and of the padding after them. */
  let entry: { kind: "file" | "pax" | "skip"; name: string; size: number; left: number; hash: Hasher | null; parts: Uint8Array[] | null } | null = null;
  let padding = 0;

  function headerDone() {
    if (header.every((b) => b === 0)) {
      if (++zeros === 2) ended = true;
      return;
    }
    if (zeros) throw new TarError("A tar archive goes on after a zero block.");
    let sum = 0;
    for (let i = 0; i < BLOCK; i++) sum += i >= 148 && i < 156 ? 32 : header[i]!;
    if (sum !== octal(header, 148, 8)) throw new TarError("A tar header's checksum does not match.");
    const type = String.fromCharCode(header[156]!);
    const size = octal(header, 124, 12);
    const short = text.decode(until0(header.subarray(0, 100)));
    const prefix = text.decode(until0(header.subarray(345, 500)));
    const name = longName ?? (prefix ? `${prefix}/${short}` : short);
    longName = null;
    if (type === "x") {
      if (size > PAX_MAX) throw new TarError("A tar pax record is too large.");
      entry = { kind: "pax", name, size, left: size, hash: null, parts: [] };
    } else if (type === "0" || type === "\0") {
      entry = { kind: "file", name, size, left: size, hash: hasher(), parts: keep(name) && size <= keepMax ? [] : null };
    } else entry = { kind: "skip", name, size, left: size, hash: null, parts: null };
    if (size === 0) entryDone();
  }

  function entryDone() {
    const e = entry!;
    entry = null;
    padding = (BLOCK - (e.size % BLOCK)) % BLOCK;
    if (e.kind === "file") {
      files.push({ name: e.name, bytes: e.size, sha256: e.hash!.digest() });
      if (e.parts) kept.set(e.name, join(e.parts));
    } else if (e.kind === "pax") {
      const pax = join(e.parts!);
      for (let at = 0; at < pax.length; ) {
        const space = pax.indexOf(0x20, at);
        const length = Number(text.decode(pax.subarray(at, space)));
        if (space < 0 || !Number.isInteger(length) || length <= 0 || at + length > pax.length) throw new TarError("A tar pax record is malformed.");
        const record = text.decode(pax.subarray(space + 1, at + length - 1));
        if (record.startsWith("path=")) longName = record.slice(5);
        at += length;
      }
    }
  }

  return {
    add(chunk: Uint8Array) {
      let at = 0;
      while (at < chunk.length) {
        if (ended) throw new TarError("A tar archive goes on after its end.");
        if (padding) {
          const take = Math.min(padding, chunk.length - at);
          padding -= take;
          at += take;
          continue;
        }
        if (entry) {
          const take = Math.min(entry.left, chunk.length - at);
          const part = chunk.subarray(at, at + take);
          entry.hash?.update(part);
          entry.parts?.push(part.slice());
          entry.left -= take;
          at += take;
          if (entry.left === 0) entryDone();
          continue;
        }
        const take = Math.min(BLOCK - filled, chunk.length - at);
        header.set(chunk.subarray(at, at + take), filled);
        filled += take;
        at += take;
        if (filled === BLOCK) {
          filled = 0;
          headerDone();
          header = new Uint8Array(BLOCK);
        }
      }
    },
    /** Every regular file, in the archive's order, and the bytes of those kept. Throws on an archive cut short. */
    done(): { files: TarFile[]; kept: Map<string, Uint8Array> } {
      if (!ended || entry || padding || filled) throw new TarError("The tar archive is cut short.");
      return { files, kept };
    },
  };
}

function join(parts: Uint8Array[]) {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}
