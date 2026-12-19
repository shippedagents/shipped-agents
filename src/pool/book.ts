import type { PoolSettings } from "./settings.ts";

/**
 * A hire's claim on the pool. `reserved`: accepted, its bond not yet sent to the agent. `out`: sent, the job not yet
 * ended, so the bond is in the job or on its way there.
 */
export interface Hold {
  task: string;
  bond: bigint;
  state: "reserved" | "out";
}

/** The pool as the rules see it: what it holds, the hires that count on it, and what left it in the last day. */
export interface PoolView {
  held: bigint;
  holds: readonly Hold[];
  /** USDG that left in the rolling day, to agents and into swaps, sends not yet confirmed included. */
  dayOut: bigint;
}

export type Refusal =
  | { code: "over_bond_max"; bond: bigint; most: bigint }
  | { code: "open_bonds"; open: number; most: number }
  | { code: "short"; free: bigint; bond: bigint }
  | { code: "day"; left: bigint; bond: bigint };

const sum = (holds: readonly Hold[], state: Hold["state"]) => holds.reduce((total, h) => (h.state === state ? total + h.bond : total), 0n);

export const reservedOf = (view: Pick<PoolView, "holds">) => sum(view.holds, "reserved");
export const outOf = (view: Pick<PoolView, "holds">) => sum(view.holds, "out");

/** What the pool holds beyond the bonds it promised: negative when a loss or a reorganisation took it below them. */
export const freeOf = (view: Pick<PoolView, "held" | "holds">) => view.held - reservedOf(view);

/**
 * The USDG the pool keeps in its wallet: the bonds promised to accepted hires, plus the headroom for the next ones.
 * Counted with the bonds already in jobs, which come back when they settle, it is the bonds of every open hire plus
 * the headroom.
 */
export const targetOf = (view: Pick<PoolView, "holds">, settings: Pick<PoolSettings, "headroom">) => reservedOf(view) + settings.headroom;

/** What the pool holds above its target: the only USDG that ever leaves it for revenue. */
export function excessOf(view: Pick<PoolView, "held" | "holds">, settings: Pick<PoolSettings, "headroom">): bigint {
  const over = view.held - targetOf(view, settings);
  return over > 0n ? over : 0n;
}

/**
 * Why the pool cannot promise a new hire's bond now, or null when it can. A bond is promised only from what the pool
 * holds beyond the bonds it already promised, within the open-bond count, and with room in the day for every promised
 * bond to go out as well as this one, so a promise never runs into a limit when its job is funded.
 */
export function refusal(bond: bigint, view: PoolView, settings: Pick<PoolSettings, "bondMax" | "openBonds" | "dayOut">): Refusal | null {
  if (bond > settings.bondMax) return { code: "over_bond_max", bond, most: settings.bondMax };
  if (view.holds.length >= settings.openBonds) return { code: "open_bonds", open: view.holds.length, most: settings.openBonds };
  const free = freeOf(view);
  if (free < bond) return { code: "short", free: free > 0n ? free : 0n, bond };
  const left = settings.dayOut - view.dayOut - reservedOf(view);
  if (left < bond) return { code: "day", left: left > 0n ? left : 0n, bond };
  return null;
}

/**
 * Whether a promised bond may go to its agent now: the hire holds it, the amount is exactly its bond, and the pool and
 * its day have room. The day counts what left already, not the promises, since this bond is one of them.
 */
export function sendable(task: string, amount: bigint, view: PoolView, settings: Pick<PoolSettings, "bondMax" | "dayOut">): string | null {
  const hold = view.holds.find((h) => h.task === task);
  if (!hold || hold.state !== "reserved") return "The pool holds no promised bond for this hire.";
  if (amount !== hold.bond) return "The amount is not the hire's bond.";
  if (amount > settings.bondMax) return "The bond is over the pool's most per bond.";
  if (view.held < amount) return "The pool holds less than the bond.";
  if (view.dayOut + amount > settings.dayOut) return "The pool's day of outflow is used up.";
  return null;
}

/**
 * How much of a free balance may be spent on something other than a bond (a swap for gas, an agent's board reserve),
 * leaving the promised bonds whole and staying within the day.
 */
export function spendable(view: PoolView, settings: Pick<PoolSettings, "dayOut">): bigint {
  const free = freeOf(view);
  const day = settings.dayOut - view.dayOut - reservedOf(view);
  const most = free < day ? free : day;
  return most > 0n ? most : 0n;
}
