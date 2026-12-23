import { appendFileSync, mkdirSync, renameSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";

export type Level = "info" | "warn" | "error";
/** A line's fields: plain values only, so no object (a desk answer, a setup message) can be logged whole by accident. */
export type Fields = Record<string, string | number | boolean | null>;
export type Log = (level: Level, event: string, fields?: Fields) => void;

export const LOG_BYTES_MAX = 10 << 20;
export const LOG_KEPT = 3;

/**
 * The runner's log: JSON lines in `dir/runner.log`, moved to `runner.log.1` at 10 MiB, with three old files kept. It
 * records what the runner did, by event name and plain fields: never a secret, a command, or anything a workroom
 * printed.
 */
export function logger(dir: string, { maxBytes = LOG_BYTES_MAX, kept = LOG_KEPT, echo = false }: { maxBytes?: number; kept?: number; echo?: boolean } = {}): Log {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const path = join(dir, "runner.log");
  let size = statSync(path, { throwIfNoEntry: false })?.size ?? 0;
  const rotate = () => {
    rmSync(`${path}.${kept}`, { force: true });
    for (let n = kept - 1; n >= 1; n--) if (statSync(`${path}.${n}`, { throwIfNoEntry: false })) renameSync(`${path}.${n}`, `${path}.${n + 1}`);
    renameSync(path, `${path}.1`);
    size = 0;
  };
  return (level, event, fields = {}) => {
    const line = `${JSON.stringify({ t: new Date().toISOString(), level, event, ...fields })}\n`;
    if (size > 0 && size + line.length > maxBytes) rotate();
    appendFileSync(path, line, { mode: 0o600 });
    size += Buffer.byteLength(line);
    if (echo) process.stderr.write(line);
  };
}

/** A log that keeps its lines in memory, for tests. */
export function memoryLog(): Log & { lines: ({ level: Level; event: string } & Fields)[] } {
  const lines: ({ level: Level; event: string } & Fields)[] = [];
  const log = ((level: Level, event: string, fields: Fields = {}) => void lines.push({ level, event, ...fields })) as Log & { lines: typeof lines };
  log.lines = lines;
  return log;
}
