import { formatEther, parseEther } from "viem";
import { usdgToUnits } from "@shippedcalls/sdk";
import { leastHire, type Config } from "../config.ts";
import { bondOf } from "../terms-shape.ts";

/**
 * The bond pool's hard limits, read once from measured settings: a change is a new release, which the Safe approves on
 * Base before the enclave runs it. Amounts are in USDG units and wei.
 */
export interface PoolSettings {
  /** The most one bond comes to (SA_POOL_BOND_MAX). */
  bondMax: bigint;
  /** The most bonds out at once: hires accepted and not yet bonded, and bonds in jobs not yet settled (SA_POOL_OPEN_BONDS). */
  openBonds: number;
  /** The most USDG that leaves the pool in a rolling day, to agents and into swaps; sweeps to revenue are apart (SA_POOL_DAY_OUT). */
  dayOut: bigint;
  /** The most ETH that leaves the pool in a rolling day: gas it sends, and the gas of its own transactions (SA_POOL_DAY_ETH). */
  dayEth: bigint;
  /** What the pool keeps free beyond the bonds of open hires: its target is those bonds plus this (SA_POOL_HEADROOM). */
  headroom: bigint;
  /** The most USDG one swap to ETH spends (SA_POOL_SWAP_USDG). */
  swap: bigint;
  /**
   * The most hires in progress at once, bonded or not, for a client with no hire paid in full and accepted yet, from
   * acceptance until the job ends (SA_POOL_CLIENT_OPEN). A client with one has no such limit.
   */
  clientOpen: number;
  /**
   * The most first hires, across the desk, that wait for their payment at once: each has its job opened on chain at
   * Shipped's gas, and holds its place for the hour after its acceptance (SA_POOL_FIRST_WAITING). One network address
   * has at most one.
   */
  firstWaiting: number;
  /**
   * Once bonds that went to clients come to this in a rolling day, by a rejection, an appeal or a give-up for any
   * reason, a first hire carries no bond even when Shipped's council reviews it (SA_POOL_LOSS_DAY). It refuses nobody.
   */
  lossDay: bigint;
}

export const POOL_SETTINGS = ["SA_BOND_POOL", "SA_POOL_BOND_MAX", "SA_POOL_OPEN_BONDS", "SA_POOL_DAY_OUT", "SA_POOL_DAY_ETH", "SA_POOL_HEADROOM", "SA_POOL_SWAP_USDG", "SA_POOL_CLIENT_OPEN", "SA_POOL_FIRST_WAITING", "SA_POOL_LOSS_DAY"] as const;

/** What each limit is while its setting is unset. */
export const POOL_DEFAULTS = { bondMax: 10_000_000n, openBonds: 10, dayOut: 100_000_000n, dayEth: parseEther("0.001"), headroom: 30_000_000n, swap: 5_000_000n, clientOpen: 1, firstWaiting: 5, lossDay: 20_000_000n };

const MAX_OPEN_BONDS = 1_000;
/** A swap tops up gas: it never needs more than this, and a typo in the setting cannot spend the pool on one trade. */
export const MAX_SWAP = 25_000_000n;
export const MIN_SWAP = 500_000n;
const MAX_DAY_ETH = parseEther("0.05");

const say = (units: bigint) => `${Number(units) / 1e6} USDG`;

function count(env: NodeJS.ProcessEnv, key: string, fallback: number, max: number): number {
  const raw = env[key];
  if (raw === undefined || raw === "") return fallback;
  if (!/^\d+$/.test(raw) || Number(raw) < 1 || Number(raw) > max) throw new Error(`${key} is a whole number from 1 to ${max}.`);
  return Number(raw);
}

function usdg(env: NodeJS.ProcessEnv, key: string, fallback: bigint): bigint {
  const raw = env[key];
  if (raw === undefined || raw === "") return fallback;
  const units = usdgToUnits(raw, key);
  if (units <= 0n) throw new Error(`${key} is more than 0 USDG.`);
  return units;
}

function eth(env: NodeJS.ProcessEnv, key: string, fallback: bigint): bigint {
  const raw = env[key];
  if (raw === undefined || raw === "") return fallback;
  if (!/^\d{1,3}(\.\d{1,18})?$/.test(raw)) throw new Error(`${key} is an amount of ETH, such as 0.001.`);
  const wei = parseEther(raw);
  if (wei <= 0n || wei > MAX_DAY_ETH) throw new Error(`${key} is more than 0 and at most ${formatEther(MAX_DAY_ETH)} ETH.`);
  return wei;
}

/**
 * SA_BOND_POOL=1 turns the pool on: job bonds come from one sealed desk wallet just before each is posted, returned
 * bonds and earnings flow back to it until it holds its target, and it keeps the agents' gas and board bonds. Null when
 * it is off, and then no SA_POOL_ setting may be given. Unset limits take POOL_DEFAULTS. A pool that could not bond the
 * largest hire the desk quotes, or whose day could not hold one bond, is refused at start.
 */
export function poolSettings(env: NodeJS.ProcessEnv = process.env, config: Pick<Config, "prices" | "hire" | "workerBondBps" | "bondCap" | "revenueWallet">): PoolSettings | null {
  const on = env.SA_BOND_POOL;
  if (on !== undefined && on !== "" && on !== "0" && on !== "1") throw new Error("SA_BOND_POOL is 1 for a bond pool, or 0 or unset for none.");
  const given = POOL_SETTINGS.slice(1).filter((key) => env[key] !== undefined && env[key] !== "");
  if (on !== "1") {
    if (given.length) throw new Error(`${given.join(", ")} ${given.length === 1 ? "goes" : "go"} with SA_BOND_POOL=1.`);
    return null;
  }
  if (!config.revenueWallet) throw new Error("SA_BOND_POOL needs SA_REVENUE_WALLET: what the pool holds above its target goes there.");
  if (env.SA_BOARD_PARALLEL === "1") throw new Error("SA_BOND_POOL and SA_BOARD_PARALLEL do not run together: the pool keeps a board bond on every pool agent, and a dedicated board agent keeps a reserve of its own.");
  const largest = bondOf(config.prices.jobMax, config.workerBondBps, config.bondCap);
  if (largest <= 0n) throw new Error("SA_BOND_POOL holds bonds, and this desk quotes none: SA_WORKER_BOND_BPS is 0.");
  const bondMax = usdg(env, "SA_POOL_BOND_MAX", POOL_DEFAULTS.bondMax);
  if (bondMax < largest) throw new Error(`SA_POOL_BOND_MAX${env.SA_POOL_BOND_MAX ? "" : ", unset,"} is ${say(bondMax)}, below the ${say(largest)} bond on the largest hire this desk quotes, so the pool could never bond that hire. Raise it to at least ${say(largest)}, or lower SA_HIRE_BOND_CAP or SA_PRICE_JOB_MAX.`);
  // A wallet may have one more bonded hire in progress than it has hires paid in full and accepted, so a hire has to pay
  // at least two of the largest bonds: the hires behind a wallet's bonds then always come to more than the bonds.
  const least = leastHire(config);
  if (least < 2n * largest) throw new Error(`SA_BOND_POOL lets a wallet have one more bonded hire in progress than it has hires paid in full and accepted, so the least a hire pays is at least twice the largest bond this desk quotes, ${say(2n * largest)}. It is ${say(least)}, ${config.hire ? "SA_HIRE_MIN" : "SA_PRICE_JOB_MIN with SA_HIRE_MIN unset"}. Raise it to at least ${say(2n * largest)}, or lower SA_WORKER_BOND_BPS, SA_HIRE_BOND_CAP or SA_PRICE_JOB_MAX.`);
  const openBonds = count(env, "SA_POOL_OPEN_BONDS", POOL_DEFAULTS.openBonds, MAX_OPEN_BONDS);
  const dayOut = usdg(env, "SA_POOL_DAY_OUT", POOL_DEFAULTS.dayOut);
  if (dayOut < bondMax) throw new Error(`SA_POOL_DAY_OUT is ${say(dayOut)}, below one ${say(bondMax)} bond, so no bond could ever leave the pool.`);
  const headroom = usdg(env, "SA_POOL_HEADROOM", POOL_DEFAULTS.headroom);
  if (headroom < bondMax) throw new Error(`SA_POOL_HEADROOM is ${say(headroom)}, below one ${say(bondMax)} bond: an idle pool could not take the next hire.`);
  const swap = usdg(env, "SA_POOL_SWAP_USDG", POOL_DEFAULTS.swap);
  if (swap < MIN_SWAP || swap > MAX_SWAP) throw new Error(`SA_POOL_SWAP_USDG is from ${say(MIN_SWAP)} to ${say(MAX_SWAP)}.`);
  const clientOpen = count(env, "SA_POOL_CLIENT_OPEN", Math.min(POOL_DEFAULTS.clientOpen, openBonds), openBonds);
  const firstWaiting = count(env, "SA_POOL_FIRST_WAITING", POOL_DEFAULTS.firstWaiting, MAX_OPEN_BONDS);
  return { bondMax, openBonds, dayOut, dayEth: eth(env, "SA_POOL_DAY_ETH", POOL_DEFAULTS.dayEth), headroom, swap, clientOpen, firstWaiting, lossDay: usdg(env, "SA_POOL_LOSS_DAY", POOL_DEFAULTS.lossDay) };
}
