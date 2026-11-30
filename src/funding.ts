import { erc20Abi, formatUnits, type Address } from "viem";
import type { AgentPool } from "./agents.ts";
import { MIN_GAS } from "./agents.ts";
import { USDG, type Chains } from "./chain.ts";
import { chainName } from "./chains.ts";
import type { Config } from "./config.ts";
import type { Store } from "./store.ts";
import type { SeatUsage } from "./usage.ts";

export const DESK_MIN_GAS = 100_000_000_000_000n;

export interface Need {
  address: Address;
  /** Null when the balance could not be read, as on a chain that is not connected. */
  amount: string | null;
  token: string;
  chain: string;
  why: string;
}

/**
 * The least each wallet needs to do its next piece of work: gas for the desk and every agent, and for the pool agent
 * the worker bonds on as many of the largest jobs the desk will quote as its daily cap lets it open. Purchases inside
 * a job are paid from what is left; the floor does not pre-fund them. A seat agent that a client holds needs what it
 * may still spend: the month's spending allowance left at cost, and never more than one day of its caps. Agents hold
 * gas only on chains where the registry says they send transactions, at that chain's `minGas`; on Base they buy by
 * signed authorizations and need none. `extra` adds needs other modules know, such as the card wallet's.
 */
export async function fundingNeeds({ config, chains, pool, desk, store, usage, extra = [] }: { config: Config; chains: Chains; pool: AgentPool; desk: Address; store?: Store; usage?: SeatUsage; extra?: Need[] }): Promise<Need[]> {
  const needs: Need[] = [...extra];
  const home = chainName(chains.registry ?? { chains: new Map(), pay: [] }, config.chainId);
  /** The shortfall below `floor`; a balance that cannot be read is listed with no amount, so the other needs still show. */
  const short = async (read: () => Promise<bigint>, floor: bigint, decimals: number, need: Omit<Need, "amount">) => {
    let balance: bigint;
    try {
      balance = await read();
    } catch {
      needs.push({ ...need, amount: null });
      return;
    }
    if (balance < floor) needs.push({ ...need, amount: formatUnits(floor - balance, decimals) });
  };
  const usdgOf = (address: Address) => () => chains.reads.readContract({ address: USDG, abi: erc20Abi, functionName: "balanceOf", args: [address] });
  const homeGas = (address: Address, floor: bigint, why: string) => short(() => chains.reads.getBalance({ address }), floor, 18, { address, token: "ETH", chain: home, why });
  /** Gas on the home chain at `floor`, and on every other connected chain where agents send their own transactions. */
  const gas = async (address: Address, floor: bigint, why: string) => {
    await homeGas(address, floor, why);
    for (const [id, net] of chains.networks ?? []) {
      if (id === config.chainId || !net.spec?.gas) continue;
      await short(() => net.reads.getBalance({ address }), net.spec.minGas, 18, { address, token: "ETH", chain: net.spec.name, why: `${why} on ${net.spec.name}` });
    }
  };
  await homeGas(desk, DESK_MIN_GAS, "desk: opens engagements, records evidence, settles x402 payments and moves them out of the till");
  for (const { wallet, kind } of pool.waiting()) await homeGas(wallet, MIN_GAS, `new ${kind} agent: registers itself on ERC-8004`);
  const bond = (config.prices.jobMax * BigInt(config.workerBondBps)) / 10_000n;
  // A bond counts against the agent's daily USDG cap like any payment, so a day of that cap bounds the jobs it can open
  // before the next funding: the floor covers that many bonds on the largest job.
  const perDay = config.caps.find((c) => c.asset === USDG)?.perDay ?? 0n;
  const bonds = bond > 0n && perDay / bond > 1n ? perDay / bond : 1n;
  for (const agent of pool.all()) {
    if (agent.row.status === "retired") continue;
    await gas(agent.account.address, MIN_GAS, `agent ${agent.id}: gas`);
    if (agent.row.kind === "seat" && store && usage) {
      const h = store.seats.live(agent.row.agent_id);
      const period = h?.state === "active" ? store.seats.periods(h.id).find((p) => p.start_at <= Date.now() / 1000 && Date.now() / 1000 < p.end_at && p.ended_at === null) : undefined;
      if (!h || !period) continue;
      const caps = usage.caps(h, period);
      const left = caps.spend.cap > caps.spend.used ? caps.spend.cap - caps.spend.used : 0n;
      const atCost = (left * 10_000n) / BigInt(10_000 + config.seats.markupBps);
      const day = config.caps.find((c) => c.asset === USDG)?.perDay ?? atCost;
      const floor = atCost < day ? atCost : day;
      await short(usdgOf(agent.account.address), floor, 6, { address: agent.account.address, token: "USDG", chain: home, why: `seat agent ${agent.id}: what it may still spend for its client this month, up to a day of its caps` });
      continue;
    }
    if (agent.row.kind !== "pool") continue;
    await short(usdgOf(agent.account.address), bond * bonds, 6, { address: agent.account.address, token: "USDG", chain: home, why: `agent ${agent.id}: worker bonds on ${bonds} ${bonds === 1n ? "job" : "jobs"} of ${formatUnits(config.prices.jobMax, 6)} USDG, as many as its daily cap lets it open` });
  }
  return needs;
}
