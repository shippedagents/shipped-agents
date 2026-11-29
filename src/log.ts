export type Fields = Record<string, unknown>;

export interface Logger {
  info: (msg: string, fields?: Fields) => void;
  warn: (msg: string, fields?: Fields) => void;
  error: (msg: string, fields?: Fields) => void;
  child: (fields: Fields) => Logger;
}

const URL = /\b[a-z][a-z0-9+.-]*:\/\/[^\s"'<>)]+/gi;
// Signatures, calldata and payment payloads: longer than any hash or address the logs need.
const BLOB = /0x[0-9a-fA-F]{80,}/g;

/**
 * RPC URLs carry API keys and errors from viem quote them, so every URL in a log line is cut to its scheme and host
 * marker. Long hex blobs are dropped: a log needs tx hashes and addresses, never signatures or payloads.
 */
export function scrub(text: string): string {
  return text.replace(URL, (match) => `${match.split("://")[0]}://[redacted]`).replace(BLOB, "0x[redacted]");
}

function clean(value: unknown, depth = 0): unknown {
  if (typeof value === "string") return scrub(value);
  if (typeof value === "bigint") return value.toString();
  if (value instanceof Error) return { name: value.name, message: scrub(value.message) };
  if (depth > 4 || value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map((v) => clean(v, depth + 1));
  return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, clean(v, depth + 1)]));
}

/** JSON lines on stdout: one object per event, with the time, the level and the message first. */
export function logger({ write = (line) => void process.stdout.write(`${line}\n`), base = {} }: { write?: (line: string) => void; base?: Fields } = {}): Logger {
  const emit = (level: string) => (msg: string, fields: Fields = {}) =>
    write(JSON.stringify({ time: new Date().toISOString(), level, msg: scrub(msg), ...(clean(base) as Fields), ...(clean(fields) as Fields) }));
  return {
    info: emit("info"),
    warn: emit("warn"),
    error: emit("error"),
    child: (fields) => logger({ write, base: { ...base, ...fields } }),
  };
}

export const silent: Logger = { info: () => {}, warn: () => {}, error: () => {}, child: () => silent };
