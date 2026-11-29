import { createInterface } from "node:readline/promises";
import { askSecret } from "./node.ts";

/** Everything the CLI touches outside itself, so a test can play the terminal. */
export interface Io {
  out: (text: string) => void;
  err: (text: string) => void;
  /** Asks a question and returns the answer as typed. */
  ask: (question: string) => Promise<string>;
  /** Asks without echoing the answer: passphrases and secret values. */
  secret: (question: string) => Promise<string>;
  /** True when a person can answer questions: stdin and stderr are a terminal. */
  interactive: boolean;
  env: NodeJS.ProcessEnv;
  fetch: typeof fetch;
  stdin: () => Promise<string>;
}

export function processIo(): Io {
  return {
    out: (text) => process.stdout.write(`${text}\n`),
    err: (text) => process.stderr.write(`${text}\n`),
    async ask(question) {
      const rl = createInterface({ input: process.stdin, output: process.stderr });
      try {
        return (await rl.question(question)).trim();
      } finally {
        rl.close();
      }
    },
    secret: (question) => askSecret(question),
    interactive: Boolean(process.stdin.isTTY && process.stderr.isTTY),
    env: process.env,
    fetch: globalThis.fetch,
    async stdin() {
      const chunks: Buffer[] = [];
      for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
      return Buffer.concat(chunks).toString("utf8");
    },
  };
}

/** Asks until `parse` accepts the answer, three times at most. `parse` throws with what to change. */
export async function askUntil<T>(io: Io, question: string, parse: (answer: string) => T): Promise<T> {
  for (let tries = 1; ; tries++) {
    const answer = await io.ask(question);
    try {
      return parse(answer);
    } catch (error) {
      if (tries === 3) throw error;
      io.err(`  ${(error as Error).message}`);
    }
  }
}

const UNITS: Record<string, number> = { m: 60, h: 3_600, d: 86_400 };

/** A deadline as unix seconds: `3d`, `48h` or `90m` from now, an ISO date or time, or unix seconds. */
export function parseWhen(value: string, now = Math.floor(Date.now() / 1000)): number {
  const text = value.trim();
  const relative = /^(\d+)\s*([mhd])$/i.exec(text);
  if (relative) return now + Number(relative[1]) * UNITS[relative[2]!.toLowerCase()]!;
  if (/^\d{9,11}$/.test(text)) return Number(text);
  const at = Date.parse(/^\d{4}-\d{2}-\d{2}$/.test(text) ? `${text}T23:59:59Z` : text);
  if (Number.isNaN(at)) throw new Error(`"${value}" is not a time. Write 3d for three days from now, a date such as 2026-12-03, or unix seconds.`);
  return Math.floor(at / 1000);
}

export const time = (seconds: number) => new Date(seconds * 1000).toISOString().replace(".000Z", "Z").replace("T", " ");

/** Rows of label and value, the labels padded to one column. */
export const rows = (pairs: [string, string | number | null | undefined][], indent = "  ") => {
  const shown = pairs.filter(([, v]) => v !== null && v !== undefined && v !== "");
  const width = Math.max(...shown.map(([k]) => k.length));
  return shown.map(([k, v]) => `${indent}${k.padEnd(width)}  ${v}`).join("\n");
};
