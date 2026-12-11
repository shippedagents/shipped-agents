/**
 * MessagePack as Python's msgpack.packb writes it by default, byte for byte, for the values Hyperliquid actions carry:
 * the action hash is taken over these bytes, so one byte off is a signature from a stranger. Maps keep insertion order.
 * Floats are refused: actions carry prices and sizes as strings, and an integer past 2^53 must come as a bigint.
 */

export type Packable = null | boolean | number | bigint | string | readonly Packable[] | { readonly [key: string]: Packable };

const MAX_U64 = (1n << 64n) - 1n;
const MIN_I64 = -(1n << 63n);
// JS objects list array-index keys first, whatever order they were written in, so such a key would pack out of order.
const INDEX_KEY = /^(0|[1-9]\d{0,9})$/;
const utf8 = new TextEncoder();

export function pack(value: Packable): Uint8Array {
  const out: number[] = [];
  write(out, value);
  return Uint8Array.from(out);
}

function write(out: number[], value: Packable): void {
  if (value === null) out.push(0xc0);
  else if (value === false) out.push(0xc2);
  else if (value === true) out.push(0xc3);
  else if (typeof value === "number") {
    if (!Number.isSafeInteger(value)) throw new Error(`${value} cannot be packed: actions carry integers only, and past 2^53 as a bigint.`);
    int(out, BigInt(value));
  } else if (typeof value === "bigint") int(out, value);
  else if (typeof value === "string") str(out, value);
  else if (Array.isArray(value)) {
    head(out, value.length, 0x90, 0xdc, 0xdd);
    for (const item of value) write(out, item);
  } else if (typeof value === "object") {
    const keys = Object.keys(value);
    head(out, keys.length, 0x80, 0xde, 0xdf);
    for (const key of keys) {
      if (INDEX_KEY.test(key)) throw new Error(`The key ${JSON.stringify(key)} cannot be packed in order.`);
      str(out, key);
      write(out, (value as { readonly [key: string]: Packable })[key]!);
    }
  } else throw new Error(`A ${typeof value} cannot be packed.`);
}

/** Python picks the smallest form: unsigned for 0 and up, signed below. */
function int(out: number[], v: bigint): void {
  if (v > MAX_U64 || v < MIN_I64) throw new Error(`${v} is outside 64 bits.`);
  if (v >= 0n) {
    if (v < 0x80n) out.push(Number(v));
    else if (v <= 0xffn) be(out, 0xcc, v, 1);
    else if (v <= 0xffffn) be(out, 0xcd, v, 2);
    else if (v <= 0xffffffffn) be(out, 0xce, v, 4);
    else be(out, 0xcf, v, 8);
  } else if (v >= -32n) out.push(Number(v) & 0xff);
  else if (v >= -0x80n) be(out, 0xd0, v, 1);
  else if (v >= -0x8000n) be(out, 0xd1, v, 2);
  else if (v >= -0x80000000n) be(out, 0xd2, v, 4);
  else be(out, 0xd3, v, 8);
}

function be(out: number[], tag: number, v: bigint, bytes: number): void {
  out.push(tag);
  const u = BigInt.asUintN(bytes * 8, v);
  for (let i = bytes - 1; i >= 0; i--) out.push(Number((u >> BigInt(i * 8)) & 0xffn));
}

function str(out: number[], s: string): void {
  const bytes = utf8.encode(s);
  const n = bytes.length;
  if (n < 32) out.push(0xa0 | n);
  else if (n <= 0xff) out.push(0xd9, n);
  else if (n <= 0xffff) be(out, 0xda, BigInt(n), 2);
  else be(out, 0xdb, BigInt(n), 4);
  for (const b of bytes) out.push(b);
}

function head(out: number[], n: number, fix: number, of16: number, of32: number): void {
  if (n < 16) out.push(fix | n);
  else if (n <= 0xffff) be(out, of16, BigInt(n), 2);
  else be(out, of32, BigInt(n), 4);
}
