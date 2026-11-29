// Turns the dstack simulator's stock fixture into one that measures our own app compose, so a simulator run can be
// checked end to end (compose hash, RTMR3 replay, report data) against the compose we deploy:
//
//   node test/simulator/attestation.ts <stock v1 attestation> <app-compose.json> <out> [1|2]
//
// The input is what the stock simulator answers to v1 Attest (MessagePack). The compose-hash runtime event is set to
// sha256 of the app compose, every runtime event is written in event log version 1 or 2, digests are recomputed and
// the quote's RTMR3 is set to the replay. Run with a `mock_attestation_seed`, the simulator then signs a fresh quote
// over these measurements with dstack's mock PKI; without one, the quote's signature does not hold.
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { DSTACK_RUNTIME_EVENT, eventPreimage } from "../../src/evidence.ts";

type Value = null | boolean | number | string | Uint8Array | Value[] | Map<string, Value>;

export function decode(bytes: Uint8Array): Value {
  let at = 0;
  const take = (n: number) => bytes.subarray(at, (at += n));
  const uint = (n: number) => take(n).reduce((v, b) => v * 256 + b, 0);
  const text = (n: number) => Buffer.from(take(n)).toString("utf8");
  const list = (n: number): Value[] => Array.from({ length: n }, read);
  const map = (n: number) => new Map(Array.from({ length: n }, () => [read() as string, read()] as const));
  function read(): Value {
    const tag = take(1)[0]!;
    if (tag <= 0x7f) return tag;
    if (tag >= 0x80 && tag <= 0x8f) return map(tag & 0x0f);
    if (tag >= 0x90 && tag <= 0x9f) return list(tag & 0x0f);
    if (tag >= 0xa0 && tag <= 0xbf) return text(tag & 0x1f);
    const sizes: Record<number, () => Value> = {
      0xc0: () => null, 0xc2: () => false, 0xc3: () => true,
      0xc4: () => take(uint(1)).slice(), 0xc5: () => take(uint(2)).slice(), 0xc6: () => take(uint(4)).slice(),
      0xcc: () => uint(1), 0xcd: () => uint(2), 0xce: () => uint(4), 0xcf: () => uint(8),
      0xd9: () => text(uint(1)), 0xda: () => text(uint(2)), 0xdb: () => text(uint(4)),
      0xdc: () => list(uint(2)), 0xdd: () => list(uint(4)), 0xde: () => map(uint(2)), 0xdf: () => map(uint(4)),
    };
    const reader = sizes[tag];
    if (!reader) throw new Error(`MessagePack type 0x${tag.toString(16)} is not handled.`);
    return reader();
  }
  return read();
}

export function encode(value: Value): Buffer {
  const parts: Buffer[] = [];
  const head = (small: number, tags: [number, number][], n: number, limit: number) => {
    if (n < limit) return parts.push(Buffer.from([small | n]));
    for (const [tag, bytes] of tags) {
      if (n < 2 ** (8 * bytes)) {
        const out = Buffer.alloc(1 + bytes);
        out[0] = tag;
        out.writeUIntBE(n, 1, bytes);
        return parts.push(out);
      }
    }
    throw new Error("Too long.");
  };
  const write = (v: Value) => {
    if (v === null) parts.push(Buffer.from([0xc0]));
    else if (typeof v === "boolean") parts.push(Buffer.from([v ? 0xc3 : 0xc2]));
    else if (typeof v === "number") {
      if (!Number.isInteger(v) || v < 0) throw new Error("Only unsigned integers are written.");
      if (v < 0x80) parts.push(Buffer.from([v]));
      else head(0, [[0xcc, 1], [0xcd, 2], [0xce, 4]], v, 0);
    } else if (typeof v === "string") {
      const s = Buffer.from(v, "utf8");
      head(0xa0, [[0xd9, 1], [0xda, 2], [0xdb, 4]], s.length, 32);
      parts.push(s);
    } else if (v instanceof Uint8Array) {
      head(0, [[0xc4, 1], [0xc5, 2], [0xc6, 4]], v.length, 0);
      parts.push(Buffer.from(v));
    } else if (Array.isArray(v)) {
      head(0x90, [[0xdc, 2], [0xdd, 4]], v.length, 16);
      v.forEach(write);
    } else {
      head(0x80, [[0xde, 2], [0xdf, 4]], v.size, 16);
      for (const [k, item] of v) {
        write(k);
        write(item);
      }
    }
  };
  write(value);
  return Buffer.concat(parts);
}

const get = (m: Value, ...path: string[]) => path.reduce((v, key) => (v as Map<string, Value>).get(key)!, m);
const sha = (alg: string, ...parts: Uint8Array[]) => parts.reduce((h, p) => h.update(p), createHash(alg)).digest();

export function measure(stock: Uint8Array, appCompose: Uint8Array, version: 1 | 2): Buffer {
  const root = decode(stock);
  const composeHash = sha("sha256", appCompose);
  const events = get(root, "platform", "data", "event_log") as Map<string, Value>[];
  const runtime = get(root, "stack", "data", "runtime_events") as Map<string, Value>[];
  const rewrite = (event: Map<string, Value>, payloadKey: string) => {
    if (event.get("event") === "compose-hash") event.set(payloadKey, new Uint8Array(composeHash));
    if (version === 2) event.set("version", 2);
    else event.delete("version");
  };
  for (const event of runtime) rewrite(event, "payload");
  let rtmr3: Buffer = Buffer.alloc(48);
  for (const event of events) {
    if (event.get("imr") !== 3) continue;
    if (event.get("event_type") !== DSTACK_RUNTIME_EVENT) throw new Error("RTMR3 holds a non-runtime event.");
    rewrite(event, "event_payload");
    event.delete("preimage");
    const preimage = eventPreimage({ event: event.get("event") as string, event_payload: Buffer.from(event.get("event_payload") as Uint8Array).toString("hex"), version: version === 2 ? 2 : undefined });
    const digest = sha("sha384", preimage);
    event.set("digest", new Uint8Array(digest));
    rtmr3 = sha("sha384", rtmr3, digest);
  }
  const quote = get(root, "platform", "data", "quote") as number[];
  if (quote[0] !== 4) throw new Error("Only v4 quotes are rewritten.");
  rtmr3.forEach((byte, i) => (quote[48 + 472 + i] = byte));
  return encode(root);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const [stock, compose, out, version = "1"] = process.argv.slice(2);
  if (!stock || !compose || !out || (version !== "1" && version !== "2")) {
    console.error("Usage: node test/simulator/attestation.ts <stock v1 attestation> <app-compose.json> <out> [1|2]");
    process.exit(2);
  }
  writeFileSync(out, measure(readFileSync(stock), readFileSync(compose), version === "2" ? 2 : 1));
}
