import { AsyncLocalStorage } from "node:async_hooks";

/**
 * Hyperliquid limits each IP address to 1,200 request weight a minute. One desk trades for every seat from one address,
 * so it keeps its own count: the agent's reads and order checks, and the record a client reads, stop short of a part
 * kept for Stop trading, wind-down and the loss marks, and each seat's agent stops at its own share. Work runs in a
 * lane; a request outside any lane counts as the desk's.
 *
 * - `agent`: what one seat's agent asks for, held to SEAT_SHARE and to what the reserve leaves.
 * - `desk`: the desk's own reads for a seat (its record, its fills), held to what the reserve leaves.
 * - `safety`: Stop trading, wind-down and the period marks. Never refused here, so they always have room.
 */
export type Lane = "agent" | "desk" | "safety";

export const PER_MINUTE = 1_200;
/** Weight a minute only the safety lane may use. */
export const RESERVE = 300;
/**
 * Weight a minute one seat's agent may use: room for three opening orders' checks on a mandate across every dex,
 * at most about 342. With what the reserve leaves, two seats can act at their full pace at once.
 */
export const SEAT_SHARE = 360;

const WINDOW_MS = 60_000;

export class OverBudget extends Error {}

export function requestBudget({ perMinute = PER_MINUTE, reserve = RESERVE, seatShare = SEAT_SHARE, now = () => Date.now() }: { perMinute?: number; reserve?: number; seatShare?: number; now?: () => number } = {}) {
  const spent: { at: number; weight: number; lane: Lane; seat: string | null }[] = [];
  const context = new AsyncLocalStorage<{ lane: Lane; seat: string | null }>();
  const recent = () => {
    const from = now() - WINDOW_MS;
    while (spent.length && spent[0]!.at <= from) spent.shift();
    return spent;
  };
  const total = (rows: { weight: number }[]) => rows.reduce((sum, r) => sum + r.weight, 0);
  const here = () => context.getStore() ?? { lane: "desk" as Lane, seat: null };

  return {
    /** Runs `work` in a lane, for a seat when it is one seat's. */
    run: <T>(lane: Lane, seat: string | null, work: () => Promise<T>): Promise<T> => context.run({ lane, seat }, work),
    /** Runs a read every seat shares, such as the list of markets, as the desk's: no one seat's share pays for it. */
    apart: <T>(work: () => Promise<T>): Promise<T> => context.run({ lane: here().lane === "safety" ? "safety" : "desk", seat: null }, work),
    /** Charges a request's weight before it is sent, or throws OverBudget when its lane has no room this minute. */
    take(weight: number) {
      const { lane, seat } = here();
      const rows = recent();
      if (lane !== "safety" && total(rows) + weight > perMinute - reserve) throw new OverBudget(`This desk's requests to the venue are at their limit for this minute, less what it keeps for Stop trading.`);
      if (lane === "agent" && seat !== null && total(rows.filter((r) => r.lane === "agent" && r.seat === seat)) + weight > seatShare) throw new OverBudget(`This seat's requests to the venue are at its share for this minute.`);
      spent.push({ at: now(), weight, lane, seat });
    },
    /** Weight a request turned out to cost beyond what was taken, such as a long list's extra; never refused. */
    add(weight: number) {
      if (weight <= 0) return;
      const { lane, seat } = here();
      spent.push({ at: now(), weight, lane, seat });
    },
    /** Weight spent in the last minute: all of it, or one seat's agent's. */
    used: (seat?: string) => total(recent().filter((r) => seat === undefined || (r.lane === "agent" && r.seat === seat))),
  };
}

export type RequestBudget = ReturnType<typeof requestBudget>;
