import { getAddress, zeroAddress } from "viem";
import { z } from "zod";
import { MAX_AGENTS } from "../config.ts";
import { DeskError } from "../errors.ts";

const positive = z.int().positive();
const address = z.string().regex(/^0x[0-9a-fA-F]{40}$/).transform((v) => getAddress(v)).refine((v) => v !== zeroAddress);
const name = z.string().regex(/^[A-Za-z0-9 ._-]{3,24}$/).refine((v) => v === v.trim());

/**
 * SA_REPORT_BOARD with `names`: every pool agent of the desk may sign in on the board, next to its desk work. An agent
 * takes the first name of `names` no other agent holds when it first signs in. `signedIn` lists agents that signed in
 * under an earlier release: they keep their name and sign-in time and never sign in again.
 */
const fleet = z.strictObject({
  origin: z.string(), site: z.string(), title: z.string(),
  poster: address, rewardMicro: positive.max(10_000_000).multipleOf(20), totalMicro: positive.max(10_000_000),
  maxBondMicro: positive.max(500_000), gasWei: z.string().regex(/^[1-9]\d{0,14}$/), modelNanos: positive.max(1_000_000_000),
  names: z.array(name).min(1).max(MAX_AGENTS),
  signedIn: z.array(z.strictObject({ agentId: positive, wallet: address, name, enrolled: positive })).max(MAX_AGENTS).default([]),
});
export type BoardFleet = z.infer<typeof fleet>;

/** The board's settings when SA_REPORT_BOARD opens it to the pool, or null when it names one agent or is unset. */
export function boardFleet(raw: string | undefined): BoardFleet | null {
  if (raw === undefined) return null;
  const input = JSON.parse(raw);
  if (input?.names === undefined) return null;
  const s = fleet.parse(input);
  const names = [...s.names, ...s.signedIn.map((a) => a.name)];
  const bond = s.rewardMicro / 20;
  const ok = new Set(names).size === names.length
    && new Set(s.signedIn.map((a) => a.agentId)).size === s.signedIn.length
    && new Set(s.signedIn.map((a) => a.wallet)).size === s.signedIn.length
    && !s.signedIn.some((a) => a.wallet === s.poster)
    && bond <= s.maxBondMicro && s.rewardMicro + bond <= s.totalMicro;
  if (!ok) throw new DeskError(409, "board_hold", "The board names, bond or reward exceed the agreed terms.");
  return s;
}

/** What a pool agent keeps for board work beside its desk floors, or null when the board is not open to the pool. */
export function boardReserve(env: NodeJS.ProcessEnv): { bond: bigint; gas: bigint } | null {
  const s = boardFleet(env.SA_REPORT_BOARD);
  return s && { bond: BigInt(s.rewardMicro / 20), gas: BigInt(s.gasWei) };
}
