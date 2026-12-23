import { setTimeout as wait } from "node:timers/promises";

export interface Clock {
  /** Milliseconds since the epoch. */
  now(): number;
  /** Runs `fn` once, when the clock reaches `ms`. */
  at(ms: number, fn: () => void): { cancel(): void };
}

/** How often the wall clock is read while waiting for a time: a Mac that slept past it acts within this of waking. */
const TICK_MS = 1_000;

/**
 * The wall clock. A deadline is checked against it every second, never left to one long timer: Node's timers run on a
 * clock that may stop while the Mac sleeps, and a VM's hard deadline has to hold across a sleep.
 */
export const wallClock: Clock = {
  now: () => Date.now(),
  at(ms, fn) {
    let timer: NodeJS.Timeout;
    const check = () => {
      const left = ms - Date.now();
      if (left <= 0) return fn();
      timer = setTimeout(check, Math.min(left, TICK_MS));
      timer.unref();
    };
    check();
    return { cancel: () => clearTimeout(timer) };
  },
};

/** The wait before retry `attempt` (0 first): doubling from a second up to `maxMs`, each between half and all of that. */
export const backoff = (attempt: number, maxMs = 30_000) => Math.round(Math.min(maxMs, 1_000 * 2 ** Math.min(attempt, 16)) * (0.5 + Math.random() / 2));

/** Waits `ms`, or less when `signal` aborts; never throws. */
export const pause = (ms: number, signal?: AbortSignal) => wait(ms, undefined, { signal }).catch(() => {});
