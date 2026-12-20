/**
 * Keeps a runner workroom's test secrets out of everything that leaves its VM: command output, browser results, the
 * browser's evidence log and the delivered files. A value is looked for as it is; when it is hex, in any letter case,
 * with and without `0x`; and in base64, standard and URL-safe, unwrapped or wrapped as `base64` (76 columns) and
 * `openssl base64` (64) write it. Every match becomes `[secret:NAME]`.
 *
 * It has no dependencies, so the supervisor, its archive child and the browser service all import it as it is.
 */

export interface Pattern {
  name: string;
  bytes: Buffer;
  /** Matched in any letter case: a hex spelling, kept in lowercase. */
  folded: boolean;
}

const HEX = /^(?:0[xX])?([0-9a-fA-F]+)$/;
/** Base64 shorter than this would match ordinary text as often as the secret: a value under 3 bytes gets no base64 form. */
const BASE64_MIN = 4;
/** The line lengths the common tools wrap base64 at: coreutils' base64 and OpenSSL's. */
const WRAPS = [76, 64];

/**
 * The base64 characters a value fixes whatever follows it: its whole encoding when its length is a multiple of 3, and
 * otherwise all but the last character, which also takes bits from the next byte. So the value is found both where it
 * ends the encoded text (`base64 <<< value` adds a newline after it) and where it is the whole of it.
 */
function base64Forms(bytes: Buffer): string[] {
  const fixed = Math.floor((bytes.length * 8) / 6);
  if (fixed < BASE64_MIN) return [];
  const standard = bytes.toString("base64").slice(0, fixed);
  // Wrapped, a value is found from the start of the encoded text, where `printf %s "$SECRET" | base64` puts it.
  const wrapped = WRAPS.filter((width) => standard.length > width).map((width) => standard.match(new RegExp(`.{1,${width}}`, "g"))!.join("\n"));
  return [standard, bytes.toString("base64url").slice(0, fixed), ...wrapped];
}

/** Every form of every secret to look for, longest first within a secret; empty values have none. */
export function patternsOf(secrets: Record<string, string>): Pattern[] {
  const patterns: Pattern[] = [];
  const seen = new Set<string>();
  const add = (name: string, text: string, folded: boolean) => {
    const key = `${folded ? "i" : "s"}:${text}`;
    if (!text || seen.has(key)) return;
    seen.add(key);
    patterns.push({ name, bytes: Buffer.from(text, "utf8"), folded });
  };
  for (const [name, value] of Object.entries(secrets)) {
    if (!value) continue;
    const hex = HEX.exec(value);
    if (hex) {
      const digits = hex[1]!.toLowerCase();
      add(name, `0x${digits}`, true);
      add(name, digits, true);
      if (digits.length % 2 === 0) for (const form of base64Forms(Buffer.from(digits, "hex"))) add(name, form, false);
    } else add(name, value, false);
    for (const form of base64Forms(Buffer.from(value, "utf8"))) add(name, form, false);
  }
  return patterns;
}

/** The bytes with ASCII capitals lowered and every other byte as it was, so offsets in one are offsets in the other. */
function lowered(bytes: Buffer): Buffer {
  const out = Buffer.from(bytes);
  for (let i = 0; i < out.length; i++) if (out[i]! >= 0x41 && out[i]! <= 0x5a) out[i]! += 0x20;
  return out;
}

const longest = (patterns: readonly Pattern[]) => patterns.reduce((n, p) => Math.max(n, p.bytes.length), 0);

/**
 * One pass over `window`: every match that ends by `limit` replaced, leftmost first and longest at a tie, a match that
 * starts inside another and runs past it joined to it so no part of either shows. The rest from the first match that
 * ends past `limit`, or from `limit` when there is none, is left in `rest` for the next pass.
 */
function scan(window: Buffer, patterns: readonly Pattern[], limit: number): { out: Buffer; rest: Buffer } {
  const folded = patterns.some((p) => p.folded) ? lowered(window) : window;
  const hay = (p: Pattern) => (p.folded ? folded : window);
  const next = patterns.map((p) => hay(p).indexOf(p.bytes));
  const parts: Buffer[] = [];
  let pos = 0;
  let cut = limit;
  for (;;) {
    let best = -1;
    for (let i = 0; i < patterns.length; i++) {
      if (next[i]! >= 0 && next[i]! < pos) next[i] = hay(patterns[i]!).indexOf(patterns[i]!.bytes, pos);
      if (next[i]! < 0) continue;
      if (best < 0 || next[i]! < next[best]! || (next[i] === next[best] && patterns[i]!.bytes.length > patterns[best]!.bytes.length)) best = i;
    }
    if (best < 0 || next[best]! >= limit) break;
    const start = next[best]!;
    let end = start + patterns[best]!.bytes.length;
    for (let grown = true; grown; ) {
      grown = false;
      for (const p of patterns) {
        for (let at = hay(p).indexOf(p.bytes, start + 1); at >= 0 && at < end; at = hay(p).indexOf(p.bytes, at + 1)) {
          if (at + p.bytes.length <= end) continue;
          end = at + p.bytes.length;
          grown = true;
        }
      }
    }
    // Past `limit`, a form that starts before this match ends may not have fully arrived: the match waits for it.
    if (end > limit) {
      cut = start;
      break;
    }
    parts.push(window.subarray(pos, start), Buffer.from(`[secret:${patterns[best]!.name}]`, "utf8"));
    pos = end;
  }
  const emit = Math.max(pos, cut);
  parts.push(window.subarray(pos, emit));
  return { out: Buffer.concat(parts), rest: Buffer.from(window.subarray(emit)) };
}

/**
 * Scrubs one stream as it passes. It holds back the last bytes of what it has seen, one fewer than the longest form,
 * until more arrive or the stream ends, so a value split between two chunks is still found whole.
 */
export class Scrubber {
  readonly #patterns: readonly Pattern[];
  readonly #hold: number;
  #held: Buffer = Buffer.alloc(0);

  constructor(patterns: readonly Pattern[]) {
    this.#patterns = patterns;
    this.#hold = Math.max(0, longest(patterns) - 1);
  }

  /** What can go now of what has come so far. */
  push(chunk: Buffer): Buffer {
    const window = this.#held.length ? Buffer.concat([this.#held, chunk]) : chunk;
    const { out, rest } = scan(window, this.#patterns, Math.max(0, window.length - this.#hold));
    this.#held = rest;
    return out;
  }

  /** The rest, at the stream's end. */
  end(): Buffer {
    const { out } = scan(this.#held, this.#patterns, this.#held.length);
    this.#held = Buffer.alloc(0);
    return out;
  }
}

/** A whole text, scrubbed. */
export function scrubText(text: string, patterns: readonly Pattern[]): string {
  if (!patterns.length || !text) return text;
  const bytes = Buffer.from(text, "utf8");
  return scan(bytes, patterns, bytes.length).out.toString("utf8");
}

/** Every string in a JSON value scrubbed, each cut to its own length again if a marker made it longer. */
export function scrubJson(value: unknown, patterns: readonly Pattern[]): unknown {
  if (!patterns.length) return value;
  if (typeof value === "string") {
    const scrubbed = scrubText(value, patterns);
    return scrubbed.length > value.length ? scrubbed.slice(0, value.length) : scrubbed;
  }
  if (Array.isArray(value)) return value.map((v) => scrubJson(v, patterns));
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, scrubJson(v, patterns)]));
  return value;
}

/** Tells whether a stream holds any form of a secret, reading it chunk by chunk with the same hold as the scrubber. */
export class Finder {
  readonly #patterns: readonly Pattern[];
  readonly #hold: number;
  #tail: Buffer = Buffer.alloc(0);
  found = false;

  constructor(patterns: readonly Pattern[]) {
    this.#patterns = patterns;
    this.#hold = Math.max(0, longest(patterns) - 1);
  }

  push(chunk: Buffer) {
    if (this.found || !this.#patterns.length) return;
    const window = this.#tail.length ? Buffer.concat([this.#tail, chunk]) : chunk;
    const folded = this.#patterns.some((p) => p.folded) ? lowered(window) : window;
    this.found = this.#patterns.some((p) => (p.folded ? folded : window).includes(p.bytes));
    this.#tail = Buffer.from(window.subarray(Math.max(0, window.length - this.#hold)));
  }
}
