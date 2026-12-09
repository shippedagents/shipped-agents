/**
 * Text from a workroom, or from anyone who could have read one, made safe to show: controls that move a terminal's
 * cursor or reorder a line on screen are written out as `\u{XXXX}`, and bytes that are not UTF-8 as `\x{HH}`. Newline
 * and tab stay. The same input always gives the same text, so a reader holding the raw bytes can recompute what was
 * shown. No Node-only import: the web app shows reports through it too.
 */

/** C0 and C1 controls except tab and newline, DEL, and the bidirectional controls. */
const UNSAFE = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]|[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g;

const hex = (n: number, width: number) => n.toString(16).toUpperCase().padStart(width, "0");

const escapeText = (text: string) => text.replace(UNSAFE, (c) => `\\u{${hex(c.charCodeAt(0), 4)}}`);

/** The length of the UTF-8 sequence starting at `i`, or 0 when the byte there does not start a valid one. */
function sequenceAt(bytes: Uint8Array, i: number): number {
  const b0 = bytes[i]!;
  if (b0 < 0x80) return 1;
  const cont = (k: number) => i + k < bytes.length && (bytes[i + k]! & 0xc0) === 0x80;
  if (b0 >= 0xc2 && b0 <= 0xdf) return cont(1) ? 2 : 0;
  if (b0 >= 0xe0 && b0 <= 0xef) {
    if (!cont(1) || !cont(2)) return 0;
    const b1 = bytes[i + 1]!;
    // No overlong forms, and no surrogates.
    if ((b0 === 0xe0 && b1 < 0xa0) || (b0 === 0xed && b1 > 0x9f)) return 0;
    return 3;
  }
  if (b0 >= 0xf0 && b0 <= 0xf4) {
    if (!cont(1) || !cont(2) || !cont(3)) return 0;
    const b1 = bytes[i + 1]!;
    if ((b0 === 0xf0 && b1 < 0x90) || (b0 === 0xf4 && b1 > 0x8f)) return 0;
    return 4;
  }
  return 0;
}

const decoder = new TextDecoder("utf-8", { fatal: true });

export function shown(input: string | Uint8Array): string {
  if (typeof input === "string") return escapeText(input);
  let out = "";
  let run = 0;
  let i = 0;
  const flush = (end: number) => {
    if (end > run) out += escapeText(decoder.decode(input.subarray(run, end)));
  };
  while (i < input.length) {
    const length = sequenceAt(input, i);
    if (length > 0) {
      i += length;
      continue;
    }
    flush(i);
    out += `\\x{${hex(input[i]!, 2)}}`;
    i += 1;
    run = i;
  }
  flush(i);
  return out;
}
