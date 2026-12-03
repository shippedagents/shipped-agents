// What a paid run on Base would do, worked out before anything is signed: which products it would call and at what
// price, the most it can pay, and what it leaves out and why. The prices are the ones the sweep recorded from each
// product's own 402; the run pays a product at most that, once, and the key holds it there (ops/sweep/pay.ts).
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { formatUnits, parseUnits } from "viem";
import type { Paid } from "./pay.ts";
import { PAY_CAPS } from "./pay.ts";

/** What a product's 402 asked on Base, in USDC's smallest unit, as the latest record of it says. */
export interface Asked {
  amount: bigint;
  /** Null when the record is from before the payee was kept. */
  payTo: string | null;
  /** The record it was read from. */
  from: string;
}

interface RecordLike {
  terms?: string | null;
  requests?: { status: number | null; asked?: string }[];
}

const OFFER = /([\d.]+) USDC on Base to (0x[0-9a-fA-F]{40}) \(scheme ([\w-]+)/g;

/** The Base USDC offer a record shows, or why there is none: the exact scheme only, as the key signs nothing else. */
export function askedIn(record: RecordLike, from: string): Asked | { none: string } {
  const lists = (record.requests ?? []).filter((q) => q.status === 402 && q.asked).map((q) => q.asked!);
  if (lists.length) {
    const offers = [...lists.at(-1)!.matchAll(OFFER)].map((m) => ({ amount: m[1]!, payTo: m[2]!, scheme: m[3]! }));
    const exact = offers.find((o) => o.scheme === "exact");
    if (!exact) return { none: offers.length ? `its 402 offered USDC on Base only by the ${offers[0]!.scheme} scheme, and only the exact scheme is paid` : "its 402 offered no USDC on Base" };
    return { amount: parseUnits(exact.amount, 6), payTo: exact.payTo, from };
  }
  // Records from before each offer was listed keep the price in the refusal or the wait.
  const older = /payment of ([\d.]+) USDC\b/.exec(record.terms ?? "") ?? /([\d.]+) USDC on Base\b/.exec(record.terms ?? "");
  if (older) return { amount: parseUnits(older[1]!, 6), payTo: null, from };
  return { none: record.terms ? "its 402 offered no USDC on Base" : "no 402 was recorded for it" };
}

/** The latest record of a product across the models' directories, earlier runs included, read for its Base offer. */
export function lastAsked(dir: string, models: readonly string[], id: string): Asked | { none: string } {
  const files = models.flatMap((m) => (existsSync(join(dir, m)) ? readdirSync(join(dir, m)).filter((f) => f.startsWith(`${id}.`) && f.endsWith(".record.json") && /^[^.]+(\.[a-z]+)?\.record\.json$/.test(f)).map((f) => join(dir, m, f)) : []));
  if (!files.length) return { none: "the sweep did not run it (its robots.txt asks general clients to stay off), so no 402 is recorded" };
  const newest = files.sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs);
  let found: Asked | { none: string } = { none: "no 402 was recorded for it" };
  for (const file of newest) {
    found = askedIn(JSON.parse(readFileSync(file, "utf8")) as RecordLike, file);
    if ("amount" in found) return found;
  }
  return found;
}

export interface Plan {
  call: { id: string; asked: Asked }[];
  refuse: { id: string; why: string }[];
  /** What the products called would cost, one paid call each at the recorded price. */
  worst: bigint;
  /** What is left of the sweep's total before the run. */
  left: bigint;
  /** Whether the wallet holds less than the worst case, so the cheapest run first. */
  short: boolean;
}

/** Which products a paid run calls, in which order, and what it leaves out, from what each recorded 402 asked. */
export function planOf(products: readonly { id: string }[], asked: (id: string) => Asked | { none: string }, { ledger, held }: { ledger: readonly Paid[]; held: bigint }): Plan {
  const paid = new Set(ledger.filter((e) => e.status !== "unused").map((e) => e.product));
  const left = PAY_CAPS.total > committedOf(ledger) ? PAY_CAPS.total - committedOf(ledger) : 0n;
  const call: Plan["call"] = [];
  const refuse: Plan["refuse"] = [];
  for (const { id } of products) {
    if (paid.has(id)) {
      refuse.push({ id, why: "the sweep's wallet already paid it in an earlier run" });
      continue;
    }
    const a = asked(id);
    if ("none" in a) refuse.push({ id, why: a.none });
    else if (a.amount > PAY_CAPS.perCall) refuse.push({ id, why: `its 402 asked ${usdc(a.amount)}, more than the ${usdc(PAY_CAPS.perCall)} a call may pay` });
    else if (a.amount === 0n) refuse.push({ id, why: "its 402 asked nothing" });
    else call.push({ id, asked: a });
  }
  // What the cap leaves out, cheapest kept first.
  const byPrice = [...call].sort((x, y) => (x.asked.amount < y.asked.amount ? -1 : x.asked.amount > y.asked.amount ? 1 : 0));
  let room = left;
  const kept = new Set<string>();
  for (const c of byPrice) {
    if (c.asked.amount > room) refuse.push({ id: c.id, why: `it would take the sweep past its ${usdc(PAY_CAPS.total)} total` });
    else {
      room -= c.asked.amount;
      kept.add(c.id);
    }
  }
  const chosen = call.filter((c) => kept.has(c.id));
  const worst = chosen.reduce((sum, c) => sum + c.asked.amount, 0n);
  const short = held < worst;
  return { call: short ? byPrice.filter((c) => kept.has(c.id)) : chosen, refuse, worst, left, short };
}

const committedOf = (ledger: readonly Paid[]) => ledger.filter((e) => e.status !== "unused").reduce((sum, e) => sum + BigInt(e.amount), 0n);

export const usdc = (units: bigint) => `${formatUnits(units, 6)} USDC`;
