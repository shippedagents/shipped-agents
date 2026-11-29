import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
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

/**
 * `scrub` replaces known secret values (a seat's stored secrets, MCP tokens) wherever they appear in a step, before it
 * is hashed and written. A line is never rewritten later, so this is the one place the values can be kept out.
 */
export function transcript(path: string, { now = () => Math.floor(Date.now() / 1000), scrub = (value: unknown) => value }: { now?: () => number; scrub?: (value: unknown) => unknown } = {}) {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const lines: Line[] = existsSync(path) ? readFileSync(path, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as Line) : [];
  if (verifyLines(lines) !== null) throw new Error(`The transcript at ${path} does not hash-chain.`);
  return {
    add(step: Step): Line {
      const draft = { ...(redact(scrub(step)) as Step), seq: lines.length, at: now(), prev: lines.at(-1)?.hash ?? zeroHash };
      const line = { ...draft, hash: hashJson(draft) } as Line;
      appendFileSync(path, `${canonical(line)}\n`, { mode: 0o600 });
      lines.push(line);
      return line;
    },
    lines: () => lines as readonly Line[],
    head: (): Hash => lines.at(-1)?.hash ?? zeroHash,
  };
}

export type Transcript = ReturnType<typeof transcript>;

