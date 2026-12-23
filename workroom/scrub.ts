/**
 * Keeps a runner workroom's test secrets out of everything that leaves its VM: command output, browser results, the
 * browser's evidence log and the delivered files. A value is looked for as it is, and when it is hex, as its digits in
 * any letter case, with and without `0x`. Its UTF-8 bytes are looked for in hex, in any letter case, and in base64,
 * standard and URL-safe, wherever the value sits in a longer encoding: an HTTP Basic header is the base64 of
 * `user:password`, so the password starts partway into it.
 *
 * Line endings are taken out of what is searched, so base64 or hex wrapped at any width (`base64` writes 76 columns,
 * `openssl base64` 64, `xxd -p` 60) is found, and the whole of it, line breaks and all, becomes `[secret:NAME]`.
 *
 * It has no dependencies, so the supervisor, its archive child and the browser service all import it as it is.
 */

export interface Pattern {
  name: string;
  /** The form as it is searched for: with its line endings taken out, as they are from what is searched. */
  bytes: Buffer;
  /** Matched in any letter case: a hex spelling, kept in lowercase. */
  folded: boolean;
}

const HEX = /^(?:0[xX])?([0-9a-fA-F]+)$/;
/**
 * The shortest encoded forms looked for: 24 bits of the value, as four base64 characters or six hex digits. Shorter,
 * a form would turn up in ordinary text, and in other base64 and hex, about as often as the secret does.
 */
const BASE64_MIN = 4;
const HEX_MIN = 6;
const CR = 0x0d;
const LF = 0x0a;
/**
 * The longest run of CR and LF bytes taken out as a line ending: `\n`, `\r\n`, and the `\r\r\n` a terminal makes of a
 * program's own `\r\n`. A longer run is no wrapping any encoder writes, so it stays in and breaks a match. That also
 * bounds what a scrubber holds back: at most three bytes of line endings for each byte it searches.
 */
const LINE_END_MAX = 3;

/**
 * The base64 characters a value fixes wherever it starts in a longer encoding. Base64 turns each three bytes into four
 * characters, so a value that starts one or two bytes into a group shares its first character or two with the bytes
 * before it, and its last with the bytes after: the run between depends on the value alone. A value at the start of
 * the encoded text, with a length that is a multiple of 3, has its whole encoding fixed.
 */
function base64Forms(bytes: Buffer): string[] {
  const forms: string[] = [];
  for (let offset = 0; offset < 3; offset++) {
    const from = Math.ceil((offset * 4) / 3);
    const to = Math.floor(((offset + bytes.length) * 4) / 3);
    if (to - from < BASE64_MIN) continue;
    const standard = Buffer.concat([Buffer.alloc(offset), bytes]).toString("base64").slice(from, to);
    forms.push(standard, standard.replaceAll("+", "-").replaceAll("/", "_"));
  }
  return forms;
}

const hexForms = (bytes: Buffer) => (bytes.length * 2 >= HEX_MIN ? [bytes.toString("hex")] : []);

/** Every form of every secret to look for; empty values have none. */
export function patternsOf(secrets: Record<string, string>): Pattern[] {
  const patterns: Pattern[] = [];
  const seen = new Set<string>();
  const add = (name: string, form: string, folded: boolean) => {
    const bytes = new View(Buffer.from(form, "utf8"), false).bytes;
    const key = `${folded ? "i" : "s"}:${bytes.toString("base64")}`;
    if (!bytes.length || seen.has(key)) return;
    seen.add(key);
    patterns.push({ name, bytes, folded });
  };
  for (const [name, value] of Object.entries(secrets)) {
    if (!value) continue;
    const text = Buffer.from(value, "utf8");
    const hex = HEX.exec(value);
    if (hex) {
      const digits = hex[1]!;
      add(name, `0x${digits.toLowerCase()}`, true);
      add(name, digits.toLowerCase(), true);
      if (digits.length % 2 === 0) for (const form of base64Forms(Buffer.from(digits, "hex"))) add(name, form, false);
      // The digits as text, without the `0x`, as `printf %s "${KEY#0x}" | xxd -p` or `| base64` encodes them.
      const spelled = Buffer.from(digits, "utf8");
      for (const form of hexForms(spelled)) add(name, form, true);
      for (const form of base64Forms(spelled)) add(name, form, false);
    } else add(name, value, false);
    for (const form of hexForms(text)) add(name, form, true);
    for (const form of base64Forms(text)) add(name, form, false);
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
 * A window of output as it is searched: its line endings taken out, and lowered as well for the hex spellings. Each
 * stretch between two line endings is a segment, and the segments map an offset in the view back to the window, so a
 * match is replaced over its whole span there.
 */
class View {
  readonly bytes: Buffer;
  readonly #lower: Buffer | null;
  readonly #window: Buffer;
  /** Where each segment starts in the view, and in the window. */
  readonly #starts: number[] = [0];
  readonly #origins: number[] = [0];

  constructor(window: Buffer, fold: boolean) {
    this.#window = window;
    const parts: Buffer[] = [];
    let kept = 0;
    let size = 0;
    // The next CR and the next LF, each looked for again only once passed, so a window of LFs alone is read once.
    let cr = window.indexOf(CR);
    let lf = window.indexOf(LF);
    const next = (from: number) => {
      if (cr >= 0 && cr < from) cr = window.indexOf(CR, from);
      if (lf >= 0 && lf < from) lf = window.indexOf(LF, from);
      return Math.min(cr < 0 ? window.length : cr, lf < 0 ? window.length : lf);
    };
    for (let at = next(0); at < window.length; ) {
      let end = at + 1;
      while (end < window.length && (window[end] === CR || window[end] === LF)) end++;
      if (end - at <= LINE_END_MAX) {
        parts.push(window.subarray(kept, at));
        size += at - kept;
        kept = end;
        this.#starts.push(size);
        this.#origins.push(end);
      }
      at = next(end);
    }
    this.bytes = parts.length ? Buffer.concat([...parts, window.subarray(kept)]) : window;
    this.#lower = fold ? lowered(this.bytes) : null;
  }

  get length() {
    return this.bytes.length;
  }

  /** Where `p` is next found at or after `from` in the view, or -1. */
  find(p: Pattern, from: number): number {
    return (p.folded ? this.#lower! : this.bytes).indexOf(p.bytes, from);
  }

  /** Where the view's byte `i` is in the window; the view's length maps to the window's. */
  start(i: number): number {
    if (i >= this.bytes.length) return this.#window.length;
    let lo = 0;
    for (let hi = this.#starts.length - 1; lo < hi; ) {
      const mid = (lo + hi + 1) >> 1;
      if (this.#starts[mid]! <= i) lo = mid;
      else hi = mid - 1;
    }
    return this.#origins[lo]! + i - this.#starts[lo]!;
  }

  /** Where a span of the view that ends before `end` ends in the window. */
  end(end: number): number {
    return this.start(end - 1) + 1;
  }
}

/**
 * One pass over `window`: every match that ends before the last `hold` bytes of its view replaced, leftmost first and
 * longest at a tie, a match that starts inside another and runs past it joined to it so no part of either shows. The
 * rest, from the first match that ends among the held bytes or from the held bytes when there is none, is left in
 * `rest` for the next pass.
 */
function scan(window: Buffer, patterns: readonly Pattern[], hold: number): { out: Buffer; rest: Buffer } {
  const view = new View(window, patterns.some((p) => p.folded));
  const limit = Math.max(0, view.length - hold);
  const next = patterns.map((p) => view.find(p, 0));
  const parts: Buffer[] = [];
  let pos = 0;
  let emitted = 0;
  let cut = view.start(limit);
  for (;;) {
    let best = -1;
    for (let i = 0; i < patterns.length; i++) {
      if (next[i]! >= 0 && next[i]! < pos) next[i] = view.find(patterns[i]!, pos);
      if (next[i]! < 0) continue;
      if (best < 0 || next[i]! < next[best]! || (next[i] === next[best] && patterns[i]!.bytes.length > patterns[best]!.bytes.length)) best = i;
    }
    if (best < 0 || next[best]! >= limit) break;
    const start = next[best]!;
    let end = start + patterns[best]!.bytes.length;
    for (let grown = true; grown; ) {
      grown = false;
      for (const p of patterns) {
        for (let at = view.find(p, start + 1); at >= 0 && at < end; at = view.find(p, at + 1)) {
          if (at + p.bytes.length <= end) continue;
          end = at + p.bytes.length;
          grown = true;
        }
      }
    }
    // Past `limit`, a form that starts before this match ends may not have fully arrived: the match waits for it. A
    // chain of forms longer than the hold, which only a value printed over and over makes, is replaced now up to the
    // first form that crosses `limit`, so what waits stays within twice the hold.
    if (end > limit) {
      const crossing = start < limit - hold ? crossingAt(view, patterns, limit) : start;
      if (crossing > start) {
        parts.push(window.subarray(emitted, view.start(start)), marker(patterns[best]!));
        emitted = view.start(crossing);
      }
      cut = view.start(crossing);
      break;
    }
    parts.push(window.subarray(emitted, view.start(start)), marker(patterns[best]!));
    pos = end;
    emitted = view.end(end);
  }
  const emit = Math.max(emitted, cut);
  parts.push(window.subarray(emitted, emit));
  return { out: Buffer.concat(parts), rest: Buffer.from(window.subarray(emit)) };
}

const marker = (p: Pattern) => Buffer.from(`[secret:${p.name}]`, "utf8");

/** Where the first form that starts before `limit` and ends past it starts. */
function crossingAt(view: View, patterns: readonly Pattern[], limit: number): number {
  let first = limit;
  for (const p of patterns) {
    const at = view.find(p, Math.max(0, limit - p.bytes.length + 1));
    if (at >= 0 && at < first) first = at;
  }
  return first;
}

/**
 * Scrubs one stream as it passes. It holds back the end of what it has seen, one byte fewer than the longest form
 * with any line endings among them, until more arrive or the stream ends, so a value split between two chunks is
 * still found whole.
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
    const { out, rest } = scan(window, this.#patterns, this.#hold);
    this.#held = rest;
    return out;
  }

  /** The rest, at the stream's end. */
  end(): Buffer {
    const { out } = scan(this.#held, this.#patterns, 0);
    this.#held = Buffer.alloc(0);
    return out;
  }
}

/** A whole text, scrubbed. */
export function scrubText(text: string, patterns: readonly Pattern[]): string {
  if (!patterns.length || !text) return text;
  return scan(Buffer.from(text, "utf8"), patterns, 0).out.toString("utf8");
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
    const view = new View(window, this.#patterns.some((p) => p.folded));
    this.found = this.#patterns.some((p) => view.find(p, 0) >= 0);
    this.#tail = Buffer.from(window.subarray(view.start(Math.max(0, view.length - this.#hold))));
  }
}
