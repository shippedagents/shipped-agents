import { erc20Abi, formatUnits, getAddress, keccak256, stringToBytes, type Address, type Hex } from "viem";
import { boardReserve } from "./board/fleet.ts";
import type { Agent, AgentPool } from "./agents.ts";
import { gasFee, JOB_GAS, MAX_OPEN_BYTES, MIN_GAS, openGas, REGISTRATION_GAS, seatGas, seatGasLow } from "./agents.ts";
import { balancesOf } from "./balances.ts";
import { BUNDLE_MAX, SEAT_BY_SEAT_MAX } from "./bundles.ts";
import { on, USDG, type Chains } from "./chain.ts";
import { assetOf, chainName, chainRegistry, type Registry } from "./chains.ts";
import type { Config } from "./config.ts";
import { DAY, type Books } from "./ledger.ts";
import { dayOfBonds } from "./policy.ts";
import { termsOf as termsOfRow } from "./quote.ts";
import { bondOf } from "./terms-shape.ts";
import { plural } from "./plural.ts";
import type { AgentKind, Store } from "./store.ts";
import type { SeatUsage } from "./usage.ts";

/** The least ETH the desk keeps, whatever gas costs: 0.0001 ETH. */
export const DESK_MIN_GAS = 100_000_000_000_000n;
/**
 * Gas units the desk keeps on hand at what gas costs now, when that is more than DESK_MIN_GAS: some twenty-five of its
 * sends (an engagement opened, evidence recorded, an x402 payment settled or moved out of the till), which is
 * DESK_MIN_GAS at 0.02 gwei.
 */
export const DESK_GAS = 5_000_000n;
// The desk records each agent's runtime: 163,000 gas on Robinhood Chain for a new agent, and 84,600 for each one again
// after a release. It settles one payment for a team of seats and opens one engagement, or one for each seat of a bundle
// signed seat by seat, at 260,600 gas each.
const EVIDENCE_GAS = 200_000n;
const RENEWAL_GAS = 110_000n;
const ENGAGEMENT_GAS = 375_000n;
const SETTLEMENT_GAS = 200_000n;
export { REGISTRATION_GAS };

export interface Need {
  address: Address;
  /** Null when the balance could not be read, as on a chain that is not connected. */
  amount: string | null;
  token: string;
  chain: string;
  why: string;
  chainId: number;
  /** The token's contract, or null for the chain's ETH. */
  asset: Address | null;
  decimals: number;
  /** The wallet's floor in the token, in its smallest unit: a need never asks for more. */
  floor: string;
  /** `amount` in the token's smallest unit. */
  units: string | null;
  /** For an agent's wallet, what kind of agent it is; absent for the desk's and the card wallet's. */
  agent?: AgentKind;
}

export const poolGas = (bonds: bigint, fee: bigint) => bonds * (openGas(MAX_OPEN_BYTES) + JOB_GAS) * fee;

export function poolFloor(config: Config) {
  // The bond on the largest job new quotes name, at most SA_HIRE_BOND_CAP.
  const bond = bondOf(config.prices.jobMax, config.workerBondBps, config.bondCap);
  // The bond rule bounds a day of bonds by SA_BOND_DAY, or else by the USDG day cap or one largest bond, whichever is
  // more, so the floor holds bonds on as many of the largest jobs as the agent may bond in a day. A bond is not a
  // purchase, so on a large job one bond can take all of that: the floor then also keeps one task's purchases beside
  // the bond, so the work does not wait for the treasury once the bond is in.
  const cap = config.caps.find((c) => c.chainId === config.chainId && c.asset === USDG);
  const day = dayOfBonds(bond, cap?.perDay ?? 0n, config.bondDay);
  const bonds = bond > 0n && day / bond > 1n ? day / bond : 1n;
  const withWork = bond + (cap?.perJob ?? 0n);
  const bondFloor = bond * bonds >= withWork ? bond * bonds : withWork;
  return { bondFloor, bonds, bond, cap };
}

/** Automatic board work (src/board/auto.ts): the USDG and the gas it keeps in a pool agent's wallet. */
export interface BoardWork {
  keeps(agentId: string): bigint;
  gas(agentId: string): bigint;
}

/**
 * What a pool agent keeps below the bond a board step needs (src/board/chain.ts `funded`), and the jobs its gas covers.
 * With the bond pool on (`pooled`), the bond and the gas of each job come from the pool as the job needs them, so beside
 * the board's bond the agent keeps one task's purchases, as its floor (`pooledFloor`) does, and no gas for jobs.
 */
export function boardWalletFloor(config: Config): ReturnType<typeof poolFloor> & { pooled?: boolean } {
  const floor = poolFloor(config);
  if ((config.env ?? process.env).SA_BOND_POOL !== "1") return floor;
  return { ...floor, bondFloor: floor.cap?.perJob ?? 0n, bonds: 0n, pooled: true };
}

/**
 * A pool agent's USDG floor while the bond pool posts its job bonds: the board's bond when the board is open to the
 * pool, and one task's purchases at the USDG cap.
 */
export function pooledFloor(config: Pick<Config, "caps" | "chainId" | "env">) {
  const cap = config.caps.find((c) => c.chainId === config.chainId && c.asset === USDG);
  return (boardReserve(config.env ?? process.env)?.bond ?? 0n) + (cap?.perJob ?? 0n);
}

/**
 * The ETH a registered pool agent keeps for its work at `fee` a unit of gas, as `fundingNeeds` floors it: the gas of as
 * many jobs as it may bond in a day, at least MIN_GAS, and the board's gas budget when the pool works the board.
 */
export function poolGasFloor(config: Config, fee: bigint): bigint {
  const jobs = poolGas(poolFloor(config).bonds, fee);
  const board = boardReserve(config.env ?? process.env);
  return (jobs > MIN_GAS ? jobs : MIN_GAS) + (board ? board.gas : 0n);
}

/** The agent's desk jobs that their clients have funded and that wait for its bond, as its ledger records the bond. */
export const fundedUnbonded = (store: Pick<Store, "tasks">, books: Books, agentId: string) =>
  store.tasks.forAgent(agentId).filter((t) => t.product === "job" && t.state === "awaiting_funds" && t.funded_at !== null && t.job_ended_at === null
    && !books(agentId).payments((e) => e.scope === `task:${t.id}` && e.kind === "bond").some((e) => e.status === "settled"));

/**
 * The agent's desk jobs that clients accepted and whose bond is neither posted nor on its way, funded or not: what the
 * desk counts against the agent's day of bonds from each accept. A hire still within its fund-by, and one funded before
 * the worker has seen it, are among them.
 */
export const promisedJobs = (store: Pick<Store, "tasks">, books: Books, agentId: string) =>
  store.tasks.forAgent(agentId).filter((t) => t.product === "job" && (t.state === "opening" || t.state === "awaiting_funds") && t.job_ended_at === null
    && !books(agentId).payments((e) => e.scope === `task:${t.id}` && e.kind === "bond").some((e) => e.status !== "failed"));

/**
 * What a pool agent keeps back from board work: the bonds of the hires it accepted and has not bonded yet, and a job's
 * gas for each. A board bond then never takes a bond a client was quoted, and an agent without a hire's bond can still
 * work the board: the desk quotes it a hire only once it holds that bond.
 */
export function deskReserve(store: Pick<Store, "tasks" | "quotes">, books: Books, agentId: string) {
  const promised = promisedJobs(store, books, agentId);
  const bondFloor = promised.reduce((sum, t) => sum + BigInt(termsOfRow(store.quotes.get(t.quote_id)!).review?.workerBond ?? 0), 0n);
  return { bondFloor, bonds: BigInt(promised.length) };
}

/**
 * What a pool agent keeps back from board work, read at each check. Without the bond pool, `deskReserve`. With it, what
 * `boardWalletFloor` keeps, and the bonds of the agent's accepted hires that are in its own wallet or due from it: a
 * funded hire's, which the pool sends just before the agent posts it, and one on terms that lock the bond as the job
 * opens, which the agent posts from its own USDG.
 */
export function boardKeeps(config: Config, store: Pick<Store, "tasks" | "quotes">, books: Books, agentId: string): { bondFloor: bigint; bonds: bigint; pooled?: boolean } {
  if ((config.env ?? process.env).SA_BOND_POOL !== "1") return deskReserve(store, books, agentId);
  const floor = boardWalletFloor(config);
  const review = (t: { quote_id: string }) => termsOfRow(store.quotes.get(t.quote_id)!).review;
  const own = promisedJobs(store, books, agentId).filter((t) => review(t)?.bondAfterFunding !== true || t.funded_at !== null);
  return { ...floor, bondFloor: floor.bondFloor + own.reduce((sum, t) => sum + BigInt(review(t)?.workerBond ?? 0), 0n) };
}

// On a one-bond desk without purchases, a live job can already hold the entire daily allowance.
async function lockedToday(agent: Agent, store: Store, books: Books, bond: bigint, chainId: number) {
  const agentId = String(agent.id);
  const now = Math.floor(Date.now() / 1000);
  const payments = books(agentId).payments((e) => e.kind === "bond" && e.agentId === agentId && e.chainId === chainId
    && getAddress(e.asset) === USDG && e.at > now - DAY && e.at <= now && BigInt(e.amount) === bond);
  const posted = payments.filter((e) => e.status === "settled");
  if (posted.length !== 1) return false;
  const task = store.tasks.forAgent(agentId).find((t) => `task:${t.id}` === posted[0]!.scope);
  if (!task?.job_id || task.product !== "job" || task.funded_at === null || task.job_ended_at !== null
    || task.outcome !== null || !["working", "delivered"].includes(task.state)) return false;
  const job = await agent.shipped.jobs.get(task.job_id).catch(() => null);
  return job && job.id === task.job_id && getAddress(job.worker) === agent.account.address && getAddress(job.asset) === USDG
    && getAddress(job.client) === getAddress(task.client) && ["in_progress", "in_review"].includes(job.state)
    && BigInt(job.workerBond) === bond && BigInt(job.escrow) >= BigInt(job.amount) + bond;
}

/**
 * The least each wallet needs to do its next piece of work: gas for the desk and every agent, and for the pool agent
 * the worker bonds on as many of the largest jobs the desk will quote as it may bond in a day, and never less than one
 * such bond and one task's purchases. Purchases inside a job are paid from what is left. A seat agent that a
 * client holds needs what it may still spend: the month's spending allowance left at cost, and never more than one day
 * of its caps. Agents hold gas only on chains where the registry says they send transactions, at that chain's
 * `minGas`; on Base they buy by signed authorizations and need none.
 *
 * On every other chain agents pay on, the pool agent holds one payment's worth of each dollar stablecoin the caps allow
 * there (its per-payment cap), so it can make a purchase there; a held seat agent holds the same, up to what it may
 * still spend. `extra` adds needs other modules know, such as the card wallet's.
 *
 * With the bond pool on (`bonded`), job bonds come from the pool as each is posted, so a pool agent keeps only its
 * board bond and one task's purchases in USDG.
 */
export async function fundingNeeds({ config, chains, pool, desk, store, books, usage, extra = [], bonded = false, boardWork = null, boardAgents }: { config: Config; chains: Chains; pool: AgentPool; desk: Address; store?: Store; books?: Books; usage?: SeatUsage; extra?: Need[]; bonded?: boolean; boardWork?: BoardWork | null; boardAgents?: ReadonlySet<string> }): Promise<Need[]> {
  const needs: Need[] = [...extra];
  const registry: Registry = chains.registry ?? { chains: new Map(), pay: [] };
  const home = chainName(registry, config.chainId);
  /**
   * What brings a balance below `low`, the floor itself unless a wallet is topped up early, back up to `floor`. A balance
   * that cannot be read is listed with no amount, so the other needs still show.
   */
  const short = async (read: () => Promise<bigint>, floor: bigint, need: Omit<Need, "amount" | "floor" | "units">, low = floor) => {
    let balance: bigint;
    try {
      balance = await read();
    } catch {
      needs.push({ ...need, amount: null, floor: floor.toString(), units: null });
      return;
    }
    if (balance < low) needs.push({ ...need, amount: formatUnits(floor - balance, need.decimals), floor: floor.toString(), units: (floor - balance).toString() });
  };
  const tokenOf = (reads: Pick<Chains["reads"], "readContract">, token: Address, address: Address) => () => reads.readContract({ address: token, abi: erc20Abi, functionName: "balanceOf", args: [address] });
  const usdgOf = (address: Address) => async () => held?.get(address)?.token ?? tokenOf(chains.reads, USDG, address)();
  const usdg = { token: "USDG", chain: home, chainId: config.chainId, asset: USDG, decimals: 6 };
  const waiting = pool.waiting();
  const agents = pool.all().filter((a) => a.row.status !== "retired");
  // Keep the per-wallet fallback for small desks. A failed fleet snapshot must not trigger thousands of retries.
  const wallets = [desk, ...waiting.map((w) => w.wallet), ...agents.map((a) => a.account.address)];
  const held = await balancesOf(chains.reads, wallets, USDG).catch((error) => {
    if (wallets.length > 128) throw error;
    return null;
  });
  const homeGas = (address: Address, floor: bigint, why: string, agent?: AgentKind, low = floor) => short(async () => held?.get(address)?.eth ?? chains.reads.getBalance({ address }), floor, { address, token: "ETH", chain: home, why, chainId: config.chainId, asset: null, decimals: 18, ...(agent ? { agent } : {}) }, low);
  /** Gas on the home chain at `floor`, and on every other connected chain where agents send their own transactions. */
  const gas = async (address: Address, floor: bigint, why: string, agent: AgentKind, low = floor) => {
    await homeGas(address, floor, why, agent, low);
    for (const [id, net] of chains.networks ?? []) {
      if (id === config.chainId || !net.spec?.gas) continue;
      await short(() => net.reads.getBalance({ address }), net.spec.minGas, { address, token: "ETH", chain: net.spec.name, why: `${why} on ${net.spec.name}`, chainId: id, asset: null, decimals: 18, agent });
    }
  };
  /** The dollar stablecoins agents may pay in on each connected chain other than the home chain, with their caps. */
  const floats = config.caps.flatMap((rule) => {
    const net = rule.chainId === config.chainId ? undefined : chains.networks?.get(rule.chainId);
    const spec = assetOf(registry, rule.chainId, rule.asset);
    return net && registry.pay.includes(rule.chainId) && spec?.dollar ? [{ rule, net, spec }] : [];
  });
  /** One payment's worth of each, or `most` dollars at 6 decimals when that is less. */
  const float = async (address: Address, agent: AgentKind, who: string, most?: bigint) => {
    for (const { rule, net, spec } of floats) {
      const cap = most === undefined ? rule.perPayment : scale(most, rule.decimals);
      const floor = cap < rule.perPayment ? cap : rule.perPayment;
      if (floor > 0n) await short(tokenOf(net.reads, rule.asset, address), floor, { address, token: spec.symbol, chain: net.spec?.name ?? `chain ${rule.chainId}`, why: `${who}: one payment at the ${formatUnits(rule.perPayment, rule.decimals)} ${spec.symbol} cap on ${net.spec?.name ?? `chain ${rule.chainId}`}`, chainId: rule.chainId, asset: rule.asset, decimals: rule.decimals, agent });
    }
  };
  const fee = await gasFee(chains.reads).catch(() => 0n);
  if (pool.dedicated && fee <= 0n) throw new Error("Cannot verify gas reserves for both workers.");
  const unfinished = agents.filter((a) => a.row.evidence === null);
  const registering = waiting.length + unfinished.length;
  const pooled = waiting.filter((a) => a.kind === "pool").length + unfinished.filter((a) => a.row.kind === "pool").length;
  // Cover the entire replenishment queue, even when it takes several team orders to hire those seats.
  const poolSlots = Math.max(1, Math.min(config.poolAgents, pooled));
  const seats = waiting.filter((a) => a.kind === "seat").length + agents.filter((a) => a.row.kind === "seat" && a.row.status !== "active").length;
  const evidence = BigInt(Math.min(Math.max(BUNDLE_MAX, config.idleSeats) + poolSlots, registering)) * EVIDENCE_GAS;
  const opening = seats ? BigInt(Math.min(SEAT_BY_SEAT_MAX, seats)) * ENGAGEMENT_GAS + SETTLEMENT_GAS : 0n;
  const renewals = BigInt(agents.length) * RENEWAL_GAS;
  const deskGas = [evidence + opening, renewals, DESK_GAS].reduce((most, units) => (units > most ? units : most)) * fee;
  await homeGas(desk, deskGas > DESK_MIN_GAS ? deskGas : DESK_MIN_GAS, "desk: opens engagements, records evidence, settles x402 payments and moves them out of the till");
  const registration = REGISTRATION_GAS * fee;
  for (const { wallet, kind } of waiting) await homeGas(wallet, kind === "seat" ? seatGas("new", fee) : registration > MIN_GAS ? registration : MIN_GAS, `new ${kind} agent: registers itself on ERC-8004`, kind);
  const { bondFloor, bonds, bond, cap } = poolFloor(config);
  // The bond pool maintains its own fleet-wide reserve. Otherwise only wallets holding a board name need it.
  const board = boardReserve(config.env ?? process.env);
  for (const agent of agents) {
    // A pool agent takes a job only with the gas for everything that job and its other funded jobs can need of it
    // (src/desk.ts), so its floor covers as many jobs as its bonds do, each with the longest brief, at what gas costs now.
    // With the bond pool on, the pool sends each job's gas as the job needs it, and an agent without one needs none.
    const jobs = agent.row.kind === "pool" && !bonded ? poolGas(bonds, fee) : 0n;
    const room = agent.row.evidence === null && registration > jobs ? registration : jobs;
    const onBoard = board !== null && agent.row.kind === "pool" && (bonded || !boardAgents || boardAgents.has(agent.row.agent_id));
    const registered = agent.row.kind === "seat" && agent.row.evidence !== null;
    const seat = agent.row.kind === "seat" ? seatGas(registered ? "registered" : "new", fee) : null;
    // With the bond pool on, it also keeps the gas automatic board work holds back on the agent.
    const autoGas = bonded && agent.row.kind === "pool" ? boardWork?.gas(agent.row.agent_id) ?? 0n : 0n;
    const floor = seat ?? (bonded && agent.row.kind === "pool" && agent.row.evidence !== null && !onBoard && autoGas === 0n ? 0n : (room > MIN_GAS ? room : MIN_GAS) + (onBoard ? board.gas : 0n) + autoGas);
    await gas(agent.account.address, floor, `${seat ? `seat agent ${agent.id}: gas for ten payments it sends itself` : jobs > MIN_GAS ? `agent ${agent.id}: gas for ${plural(Number(bonds), "job")} at what gas costs now` : `agent ${agent.id}: gas`}${onBoard ? " and the board's gas budget" : ""}${autoGas > 0n ? " and its automatic board work's gas" : ""}`, agent.row.kind, registered ? seatGasLow(fee) : floor);
    if (agent.row.kind === "seat" && store && usage) {
      const h = store.seats.live(agent.row.agent_id);
      const period = h?.state === "active" ? store.seats.periods(h.id).find((p) => p.start_at <= Date.now() / 1000 && Date.now() / 1000 < p.end_at && p.ended_at === null) : undefined;
      if (!h || !period) continue;
      const caps = usage.caps(h, period, undefined, { all: false });
      const left = caps.spend.cap > caps.spend.used ? caps.spend.cap - caps.spend.used : 0n;
      const atCost = (left * 10_000n) / BigInt(10_000 + config.seats.markupBps);
      const day = config.caps.find((c) => c.asset === USDG)?.perDay ?? atCost;
      const floor = atCost < day ? atCost : day;
      await short(usdgOf(agent.account.address), floor, { ...usdg, agent: "seat", address: agent.account.address, why: `seat agent ${agent.id}: what it may still spend for its client this month, up to a day of its caps` });
      await float(agent.account.address, "seat", `seat agent ${agent.id}`, atCost);
      continue;
    }
    if (agent.row.kind !== "pool") continue;
    if (pool.dedicated?.agentId === String(agent.id)) {
      const reserve = pool.dedicated.reserve ?? 0n;
      await short(usdgOf(agent.account.address), reserve > bondFloor ? reserve : bondFloor,
        { ...usdg, agent: "pool", address: agent.account.address, why: `agent ${agent.id}: reserve kept separate from the board bond` });
      continue;
    }
    if (bonded) {
      const purchases = cap?.perJob ?? 0n;
      const kept = boardWork?.keeps(agent.row.agent_id) ?? 0n;
      const parts = [...(board ? ["one board bond"] : []), ...(kept > 0n ? ["the bonds its automatic board work keeps"] : []), ...(purchases > 0n ? [`one task's purchases at its ${formatUnits(purchases, 6)} USDG cap`] : [])];
      if (parts.length) await short(usdgOf(agent.account.address), pooledFloor(config) + kept, { ...usdg, agent: "pool", address: agent.account.address, why: `agent ${agent.id}: ${parts.join(", ").replace(/, ([^,]*)$/, " and $1")}` });
      await float(agent.account.address, "pool", `agent ${agent.id}`);
      continue;
    }
    const locked = pool.dedicated && books && store && bond > 0n && config.bondDay === bond && !config.caps.length
      && await lockedToday(agent, store, books, bond, config.chainId);
    const jobMax = `${formatUnits(config.prices.jobMax, 6)} USDG`;
    const own = locked ? bondFloor - bond : bondFloor;
    if (own > 0n || onBoard) {
      const purchases = `one task's purchases at its ${formatUnits(cap?.perJob ?? 0n, 6)} USDG cap`;
      const why = bond === 0n ? purchases : bondFloor === bond * bonds ? `worker bonds on ${bonds} ${bonds === 1n ? "job" : "jobs"} of ${jobMax}, as many as it may bond in a day` : `the worker bond on a job of ${jobMax} and ${purchases}`;
      const reason = own === 0n ? "one board bond" : onBoard ? `${why}, and one board bond` : why;
      await short(usdgOf(agent.account.address), own + (onBoard ? board.bond : 0n), { ...usdg, agent: "pool", address: agent.account.address, why: `agent ${agent.id}: ${reason}` });
    }
    await float(agent.account.address, "pool", `agent ${agent.id}`);
  }
  return needs;
}

/** Dollars at 6 decimals in a token of `decimals`. */
const scale = (dollars: bigint, decimals: number) => (decimals >= 6 ? dollars * 10n ** BigInt(decimals - 6) : dollars / 10n ** BigInt(6 - decimals));

/** The Safe Transaction Builder's batch file (safe-global/safe-react-apps, apps/tx-builder `BatchFile`). */
export interface BatchFile {
  version: "1.0";
  chainId: string;
  createdAt: number;
  meta: { name: string; description: string; createdFromSafeAddress: Address; createdFromOwnerAddress: string; checksum?: Hex };
  transactions: BatchTransaction[];
}

export interface BatchTransaction {
  to: Address;
  value: string;
  data: null;
  contractMethod: { inputs: { internalType: string; name: string; type: string }[]; name: string; payable: boolean } | null;
  contractInputsValues: Record<string, string> | null;
  /** For whoever reads the file. The Transaction Builder keeps it in the checksum and does not show it. */
  description: string;
}

const TRANSFER_METHOD = {
  inputs: [
    { internalType: "address", name: "to", type: "address" },
    { internalType: "uint256", name: "value", type: "uint256" },
  ],
  name: "transfer",
  payable: false,
};

/**
 * The Transaction Builder's own serialization: keys sorted at every level, each object written as its key list and
 * then each value followed by a comma, undefined as null. The checksum is the keccak256 of that, with the batch's
 * name blanked and without the checksum itself.
 */
export function serializeBatch(json: unknown): string {
  if (Array.isArray(json)) return `[${json.map(serializeBatch).join(",")}]`;
  if (typeof json === "object" && json !== null) {
    const keys = Object.keys(json).sort();
    return `{${JSON.stringify(keys)}${keys.map((k) => `${serializeBatch((json as Record<string, unknown>)[k])},`).join("")}}`;
  }
  return JSON.stringify(json === undefined ? null : json);
}

export function batchChecksum(file: BatchFile): Hex {
  const { checksum: _checksum, ...meta } = file.meta;
  return keccak256(stringToBytes(serializeBatch({ ...file, meta: { ...meta, name: null } })));
}

export interface Batch {
  chainId: number;
  chain: string;
  safe: Address;
  file: BatchFile;
  transfers: { to: Address; token: string; amount: string; floor: string; why: string }[];
  /** What the batch moves of each token, and what the Safe holds of it now; `holds` is null when it could not be read. */
  totals: { token: string; amount: string; holds: string | null; enough: boolean | null }[];
}

/**
 * One Safe Transaction Builder batch per chain that tops every wallet up to its floor, from the needs the desk computed.
 * Nothing is sent and no key is used: the owner loads each file into the Safe and signs it there. Before a file is
 * built every transfer is checked: its recipient is a wallet the desk runs and not the Safe, its token is one agents
 * hold on that chain, its amount is above zero and within the wallet's floor, no wallet and token come twice, and the
 * Safe has code on that chain. A chain that fails any check gets no file, and says why.
 */
export async function fundingBatches({ config, chains, safe, needs, wallets, registry = chains.registry ?? chainRegistry(), at = Math.floor(Date.now() / 1000) }: { config: Pick<Config, "chainId" | "caps">; chains: Chains; safe: Address; needs: Need[]; wallets: Address[]; registry?: Registry; at?: number }) {
  const ours = new Set(wallets.map((w) => w.toLowerCase()));
  const batches: Batch[] = [];
  const refused: { chainId: number; chain: string; reason: string }[] = [];
  const chainIds = [...new Set(needs.map((n) => n.chainId))].sort((a, b) => a - b);
  for (const chainId of chainIds) {
    const name = chainName(registry, chainId);
    const list = needs.filter((n) => n.chainId === chainId);
    const reads = on(chains, chainId)?.reads;
    const problem = (() => {
      if (chainId !== config.chainId && !registry.pay.includes(chainId)) return `${name} is not a chain agents pay on.`;
      if (!reads) return `${name} is not connected, so its balances cannot be read.`;
      const seen = new Set<string>();
      for (const n of list) {
        const who = `${n.token} for ${n.address}`;
        if (n.units === null) return `The balance of ${who} could not be read. Ask again once ${name} answers.`;
        if (!ours.has(n.address.toLowerCase())) return `${n.address} is not a wallet the desk runs.`;
        if (n.address.toLowerCase() === safe.toLowerCase()) return `${n.address} is the Safe itself.`;
        const units = BigInt(n.units);
        if (units <= 0n || units > BigInt(n.floor)) return `The ${who} is ${n.amount}, outside its floor of ${formatUnits(BigInt(n.floor), n.decimals)}.`;
        if (n.asset !== null && !knownToken(config, registry, chainId, n.asset)) return `${n.asset} is not a token agents hold on ${name}.`;
        const key = `${n.address.toLowerCase()}:${n.asset ?? "eth"}`;
        if (seen.has(key)) return `${who} is listed twice.`;
        seen.add(key);
      }
      return null;
    })();
    if (problem) {
      refused.push({ chainId, chain: name, reason: problem });
      continue;
    }
    const code = await reads!.getCode({ address: safe }).catch(() => null);
    if (code === null) {
      refused.push({ chainId, chain: name, reason: `Whether ${safe} is a contract on ${name} could not be read. Ask again once ${name} answers.` });
      continue;
    }
    if (!code || code === "0x") {
      refused.push({ chainId, chain: name, reason: `No contract is at ${safe} on ${name}: the Safe in SA_TREASURY is not deployed there.` });
      continue;
    }
    const transactions: BatchTransaction[] = list.map((n) => {
      const description = `${n.why}: ${n.amount} ${n.token} to ${getAddress(n.address)}, its floor ${formatUnits(BigInt(n.floor), n.decimals)} ${n.token}.`;
      return n.asset === null
        ? { to: getAddress(n.address), value: n.units!, data: null, contractMethod: null, contractInputsValues: null, description }
        : { to: getAddress(n.asset), value: "0", data: null, contractMethod: TRANSFER_METHOD, contractInputsValues: { to: getAddress(n.address), value: n.units! }, description };
    });
    const tokens = [...new Map(list.map((n) => [n.asset ?? "eth", n])).values()];
    const totals = await Promise.all(
      tokens.map(async (t) => {
        const moved = list.filter((n) => n.asset === t.asset).reduce((sum, n) => sum + BigInt(n.units!), 0n);
        const holds = await (t.asset === null ? reads!.getBalance({ address: safe }) : reads!.readContract({ address: t.asset, abi: erc20Abi, functionName: "balanceOf", args: [safe] })).catch(() => null);
        return { token: t.token, amount: formatUnits(moved, t.decimals), holds: holds === null ? null : formatUnits(holds, t.decimals), enough: holds === null ? null : holds >= moved };
      }),
    );
    const day = new Date(at * 1000).toISOString().slice(0, 10);
    const file: BatchFile = {
      version: "1.0",
      chainId: String(chainId),
      createdAt: at * 1000,
      meta: {
        name: `Shipped Agents funding, ${name}, ${day}`,
        description: `Tops up ${plural(list.length, "wallet")} the desk runs to ${list.length === 1 ? "its floor" : "their floors"} on ${name}: ${totals.map((t) => `${t.amount} ${t.token}`).join(", ")}. Computed by the desk at ${new Date(at * 1000).toISOString()}.`,
        createdFromSafeAddress: getAddress(safe),
        createdFromOwnerAddress: "",
      },
      transactions,
    };
    file.meta.checksum = batchChecksum(file);
    batches.push({ chainId, chain: name, safe: getAddress(safe), file, transfers: list.map((n) => ({ to: getAddress(n.address), token: n.token, amount: n.amount!, floor: formatUnits(BigInt(n.floor), n.decimals), why: n.why })), totals });
  }
  return { batches, refused };
}

const knownToken = (config: Pick<Config, "chainId" | "caps">, registry: Registry, chainId: number, asset: Address) =>
  (chainId === config.chainId && getAddress(asset) === USDG) || Boolean(assetOf(registry, chainId, asset)) || config.caps.some((r) => r.chainId === chainId && getAddress(r.asset) === getAddress(asset));

