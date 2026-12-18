import { closeSync, fstatSync, fsyncSync, ftruncateSync, mkdirSync, openSync, readFileSync, truncateSync, writeSync } from "node:fs";
import { dirname, join } from "node:path";
import { zeroHash, type Hash } from "viem";
import { canonical, hashJson } from "@shippedcalls/sdk";
import { verifyLines, type Line, type Step } from "./lines.ts";

export { verifyLines, type Line, type Step };

const SECRET = /^(card|cvv|cvc|pan|number|expiry|password|secret|token|private_?key|api_?key|authorization_?token)$/i;

/** Card numbers, keys and passwords are replaced with their hash: the transcript proves they were used, not what they were. */
export function redact(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(redact);
  if (!value || typeof value !== "object") return value;
  const out: Record<string, unknown> = {};
  for (const [key, inner] of Object.entries(value)) {
    out[key] = SECRET.test(key) && inner != null ? { redacted: hashJson(inner) } : redact(inner);
  }
  return out;
}

/** Appends `text` whole and on disk, or not at all: a write the disk cuts short is truncated back off. */
function append(path: string, text: string) {
  const bytes = Buffer.from(text);
  const fd = openSync(path, "a", 0o600);
  try {
    const size = fstatSync(fd).size;
    try {
      for (let done = 0; done < bytes.length; ) done += writeSync(fd, bytes, done);
      fsyncSync(fd);
    } catch (error) {
      // Half a line left behind would end up before the next line, where opening cannot drop it.
      ftruncateSync(fd, size);
      throw error;
    }
  } finally {
    closeSync(fd);
  }
}

/**
 * The lines of a transcript file. A final line cut short by a crash mid-append is cut off the file, and a whole final
 * line that lost only its newline gets it back; a line anywhere else that does not parse refuses the open.
 */
function readLines(path: string, onRecover: (message: string) => void): Line[] {
  let raw: Buffer;
  try {
    raw = readFileSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  const end = raw.lastIndexOf(0x0a) + 1;
  const lines = raw
    .subarray(0, end)
    .toString("utf8")
    .split("\n")
    .filter(Boolean)
    .map((text, i) => {
      try {
        return JSON.parse(text) as Line;
      } catch {
        throw new Error(`The transcript at ${path} has an unreadable line at ${i}.`);
      }
    });
  if (end === raw.length) return lines;
  let last: Line | null = null;
  try {
    // A line cut short never parses: canonical JSON ends with the brace that closes it.
    last = JSON.parse(raw.subarray(end).toString("utf8")) as Line;
  } catch {
    truncateSync(path, end);
    onRecover(`dropped a torn final line of ${raw.length - end} bytes from ${path}`);
    return lines;
  }
  append(path, "\n");
  return [...lines, last];
}

/**
 * `scrub` replaces known secret values (a seat's stored secrets, MCP tokens) wherever they appear in a step, before it
 * is hashed and written. A line is never rewritten later, so this is the one place the values can be kept out.
 */
export function transcript(path: string, { now = () => Math.floor(Date.now() / 1000), scrub = (value: unknown) => value, onRecover = (_message: string) => {} }: { now?: () => number; scrub?: (value: unknown) => unknown; onRecover?: (message: string) => void } = {}) {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const lines = readLines(path, onRecover);
  if (verifyLines(lines) !== null) throw new Error(`The transcript at ${path} does not hash-chain.`);
  return {
    add(step: Step): Line {
      const draft = { ...(redact(scrub(step)) as Step), seq: lines.length, at: now(), prev: lines.at(-1)?.hash ?? zeroHash };
      const line = { ...draft, hash: hashJson(draft) } as Line;
      append(path, `${canonical(line)}\n`);
      lines.push(line);
      return line;
    },
    lines: () => lines as readonly Line[],
    head: (): Hash => lines.at(-1)?.hash ?? zeroHash,
  };
}

/** A stored transcript's lines, or its first `count`, as a JSON array as they were written, or null when there is none. */
export function transcriptText(dataDir: string, key: string, count?: number): string | null {
  try {
    return `[${readFileSync(join(dataDir, "transcripts", `${key}.jsonl`), "utf8").trimEnd().split("\n", count).join(",")}]`;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

export type Transcript = ReturnType<typeof transcript>;
