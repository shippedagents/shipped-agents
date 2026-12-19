import { encodeFunctionData, erc20Abi, formatEther, formatUnits, getAddress, isAddressEqual, TransactionReceiptNotFoundError, zeroAddress, type Address, type Hash, type Hex, type PrivateKeyAccount } from "viem";
import type { Agent, AgentPool } from "../agents.ts";
import { CONCEDE_GAS, gasFee, JOB_GAS } from "../agents.ts";
import type { GasBook } from "../accounts.ts";
import { board as boardContract } from "../board/chain.ts";
import { boardReserve } from "../board/fleet.ts";
import { confirm, SendError, sendGas, submit, USDG, type Chains } from "../chain.ts";
import type { Config } from "../config.ts";
import { networkOf } from "../limits.ts";
import { pooledFloor, type Need } from "../funding.ts";
import { spending } from "../gas.ts";
import { DAY, type Authorization, type Authorized, type Books, type Ledger } from "../ledger.ts";
import { silent, type Logger } from "../log.ts";
import { resolve } from "../payments.ts";
import type { Policy } from "../policy.ts";
import type { Terms } from "../quote.ts";
import { PART_REFUND_TAKEN } from "../refund.ts";
import { refundsHeld, refundsOpen } from "../refunds.ts";
import { LIVE, type Store, type TaskRow } from "../store.ts";
import { bondOf as bondOn } from "../terms-shape.ts";
import { excessOf, freeOf, outOf, refusal, reservedOf, sendable, spendable, targetOf, type Hold, type PoolView, type Refusal } from "./book.ts";
import type { Price, Route } from "./route.ts";
import { MIN_SWAP, type PoolSettings } from "./settings.ts";
import { Disagreement, READ_TIMEOUT, type Seen, type Witness } from "./witness.ts";

/** The pool's key in the enclave's keystore, sealed like every agent's. */
export const POOL_KEY = "bond-pool";
/**
 * Gas units the pool budgets for one of its own sends, a USDG transfer or an ETH send: more than twice a USDG transfer on
 * Robinhood Chain (66,208), with room for the part a send pays for posting to the parent chain, which read 0 to 217 gas
 * in December 2026 and can grow.
 */
export const POOL_SEND_GAS = 150_000n;
/** Sends the pool makes for one hire: the gas to open its job, the gas to work it, and its bond. */
const HIRE_SENDS = 3n;
/** What a hire adds in gas with the pool on: those sends, and the agent's sending the money back. */
export const HIRE_POOL_GAS = POOL_SEND_GAS * (HIRE_SENDS + 1n);
/**
 * Gas units of each send finishing a job can take of its agent, the costliest way, as Robinhood Chain charged them in
 * December 2026 (receipts on Shipped's registry, whose parent-chain part read 0 to 217 gas): posting its evidence (30,119),
 * giving the job up (no give-up is on the registry yet: the settlement it runs took up to 286,988 in a finalize, and a
 * reason adds about 5,000), collecting its money (up to 65,416), and sending it on and paying a client back (a USDG
 * transfer from an agent's wallet, 66,208 each).
 */
export const FINISH_SENDS = [30_119n, 292_000n, 65_416n, 66_208n, 66_208n] as const;
/** How far the gas price may rise between a job's start and its end with the job still finished. */
export const FINISH_RISE = 4n;
/**
 * Gas units, at today's price, the pool keeps back for each job in progress, so it can always be finished at
 * FINISH_RISE times that price: each send as the agent estimates it (a quarter on top) and is sent its gas (a quarter
 * more), with the pool's own send of that gas.
 */
export const FINISH_GAS = FINISH_RISE * FINISH_SENDS.reduce((sum, units) => sum + (sendGas(units) * 5n) / 4n + POOL_SEND_GAS, 0n);
/** The most jobs whose finishing the pool buys ETH ahead for. */
const FINISH_JOBS = 10;
/** Gas units a swap budgets: its two approvals, the swap, and taking an approval back should it fail. */
const SWAP_GAS = POOL_SEND_GAS * 5n;
/**
 * How long an accepted hire holds its bond before its client has funded the job: the agent opens the job within a
 * minute or two, and the client's library or page funds it as soon as it is open. Funded later, the hire is bonded
 * again if the pool can then (`claim`).
 */
export const PROMISE = 900;
/** Past that, how long the desk may take to see a payment that landed in time. */
const SEEN_WITHIN = 300;
/** How old a snapshot may be for a quote or an accept to count on it: the pool is read every 15 seconds, and a read takes a few. */
const FRESH = 60;
/** How often the pool funds floors, refills its gas, sweeps and takes agents' surplus back. */
const SLOW_EVERY = 300;
const SWEEP_MIN = 1_000_000n;
const SWEEP_EVERY = 3_600;
const SWAPS_PER_DAY = 4;
const SWAP_EVERY = 3_600;
/** How long a price read for the quote's network fee line is used. */
const PRICE_EVERY = 600;
/** Less than this stays with an agent: a transfer would cost a noticeable share of it. */
const RETURN_MIN = 500_000n;
/** A settled send is taken to be in every snapshot read this long after it was recorded. */
const LANDED_WITHIN = 3_600;
/** How far the desk's clock and a block's may be apart when a ledger entry is held against a balance. */
const CLOCK_SLACK = 120;
/** How long a send may stay unresolved, or a step keep failing, before a person is told. */
const STUCK = 1_800;

const ETH: Address = zeroAddress;
const usdg = (units: bigint) => `${formatUnits(units, 6)} USDG`;
/** Sends whose outcome the ledger does not know yet. */
const unresolved = (book: Ledger, filter: (e: Authorized) => boolean = () => true) => book.payments(filter).filter((e) => e.status === "pending" || e.status === "sent");
/** A job the registry has settled and the desk has recorded. */
const final = (task: TaskRow) => task.state === "paid" || task.state === "refunded" || (task.state === "failed" && task.outcome !== null);
const least = (a: bigint, b: bigint) => (a < b ? a : b);
const atLeast = (a: bigint, b: bigint) => (a > b ? a : b);
/** `work`, given up on after `ms`. */
const within = <T>(work: Promise<T>, ms: number): Promise<T> => {
  let timer: NodeJS.Timeout;
  return Promise.race([work, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(`no answer in ${ms} ms`)), ms); })]).finally(() => clearTimeout(timer));
};
const transfer = (to: Address, amount: bigint): Hex => encodeFunctionData({ abi: erc20Abi, functionName: "transfer", args: [to, amount] });

interface Snapshot {
  block: bigint;
  /** The block's time, unix seconds. */
  at: number;
  held: bigint;
  eth: bigint;
  /** When the desk read it, unix seconds. */
  readAt: number;
}

export interface PoolDeps {
  config: Pick<Config, "chainId" | "revenueWallet" | "caps" | "env" | "prices" | "workerBondBps" | "bondCap">;
  settings: PoolSettings;
  chains: Chains;
  store: Store;
  books: Books;
  agents: Pick<AgentPool, "get" | "all" | "waiting" | "rotating">;
  account: PrivateKeyAccount;
  journal: Ledger;
  witness: Witness;
  policy: Policy;
  termsOf: (task: TaskRow) => Terms;
  /** The desk wallet and its agents' floors as `fundingNeeds` computes them with the pool on. */
  needs: () => Promise<Need[]>;
  desk: Address;
  /** Automatic board work (src/board/auto.ts): the USDG it keeps in an agent's wallet, and whether a board job is open. */
  boardWork?: { keeps(agentId: string): bigint; holds(agentId: string): boolean } | null;
  /** Pinned holdings (src/pinned/holdings.ts): why an agent's wallet stays as it is, or null when it need not. */
  pinned?: { holds(agentId: string): string | null } | null;
  /** The gas units the largest hire the desk quotes can take of its agent, from opening its job to the end. */
  hireGas?: () => bigint;
  /** The desk's gas book: what the pool's own transactions cost, and how each job settled. */
  gas?: Pick<GasBook, "costs" | "settlement" | "earnedBy"> | null;
  route?: Route | null;
  log?: Logger;
  now?: () => number;
}

export type TopUp = "ready" | "wait";

/** The hire a bond is for: its client, and the ETH its agent lacks for it. */
export interface Hire {
  client?: string;
  gas?: bigint;
  /** The network address the hire's quote was asked from, as the desk keys it. */
  caller?: string;
  /** The hire itself, where it is already recorded, so it does not count against its own room. */
  task?: string;
}

/**
 * Whether a client's next hire carries its bond: what the client's hires paid in full and accepted brought in, net
 * (`earned`), against the bonds that went to the client and those on its hires in progress (`held`).
 */
export interface Bonding {
  bonds: boolean;
  earned: bigint;
  held: bigint;
  /**
   * Why the pool itself has no bond for the hire now, or null when it has: none to post for a hire of this size
   * (`empty`), every bond committed to hires in progress (`busy`), its rolling day of bonds used (`day`), a bond over
   * SA_POOL_BOND_MAX (`over_bond_max`), or a snapshot too old to count on (`stale`).
   */
  full: "empty" | "busy" | "day" | "over_bond_max" | "stale" | null;
}

/**
 * Why the pool cannot promise a bond now, or null when it can. `at` is when enough frees up at the latest, where the
 * pool knows. `empty`: everything the pool holds and has out together is less than the bond, so only money sent to it
 * helps.
 */
export type Room =
  | Extract<Refusal, { code: "over_bond_max" }>
  | (Extract<Refusal, { code: "open_bonds" }> & { at: number | null })
  | (Extract<Refusal, { code: "short" }> & { at: number | null; empty: boolean })
  | (Extract<Refusal, { code: "day" }> & { at: number })
  | { code: "stale" }
  | { code: "gas" }
  | { code: "gas_day"; at: number }
  | { code: "client_open" }
  | { code: "first_open"; at: number }
  | { code: "first_address"; at: number }
  | { code: "no_bond" };

/** How many first hires one network may have waiting for their payment at once: one IPv4 address, or one IPv6 /48. */
const FIRST_PER_NETWORK = 1;
/**
 * How long an unfunded first hire holds its place among those waiting: its agent opens the job within a minute or two,
 * and the client's library or page funds it as soon as it is open. The job itself stays open to its fund-by time.
 */
export const FIRST_HOLD = 900;
/** The share of the rolling day's ETH that first hires may spend, in basis points: the rest is kept for paying clients. */
export const FIRST_DAY_BPS = 5_000n;

/**
 * Shipped's bond pool: one wallet whose key is generated and sealed in the enclave like the agents' keys. It sends a
 * hire's bond to the hire's agent just before the agent posts it, keeps the desk's and the agents' gas, and takes back
 * returned bonds and earnings until it holds its target; only what is above the target goes on to revenue. Nothing
 * else moves its money: no operator request names a payee or an amount, and its limits are measured settings.
 *
 * Every send is written to the pool's journal before it is signed, then its transaction, then its outcome, so a
 * restart resolves it from the chain and never sends it twice. Money moves only on balances that two chain readers on
 * different hosts agree on at one block.
 */
export function bondPool({ config, settings, chains, store, books, agents, account, journal, witness, policy, termsOf, needs, desk, boardWork = null, pinned = null, hireGas = () => 0n, gas = null, route = null, log = silent, now = () => Math.floor(Date.now() / 1000) }: PoolDeps) {
  const address = account.address;
  const reads = chains.reads;
  const board = boardReserve(config.env ?? process.env);
  const floor = pooledFloor(config);
  const largest = bondOn(config.prices.jobMax, config.workerBondBps, config.bondCap);
  // Accepted hires whose bond the pool holds beyond the first hour, because their client funded the job.
  store.db.exec("create table if not exists pool_claims (task_id text primary key, at integer not null)");
  const claimed = (task: string) => !!store.db.prepare("select 1 from pool_claims where task_id = ?").get(task);
  let snap: Snapshot | null = null;
  let fee = 0n;
  let price: (Price & { readAt: number }) | null = null;
  let lastSlow = 0;
  /** The block each recent send landed in, so a snapshot read before it still counts it as pending. */
  const landed = new Map<number, bigint>();
  const inflight = new Set<number>();
  const returning = new Set<string>();
  /** Floors the pool covers and could not fund, by wallet and token, since when. */
  const unmet = new Map<string, { since: number; detail: string }>();
  /** Agents whose next step waits for gas the pool could not send, since when. */
  const dry = new Map<string, { since: number; detail: string }>();
  let disagreeing: { since: number; error: string } | null = null;
  /** Since when a sweep that is due has not gone out, and why. */
  let unswept: { since: number; error: string } | null = null;
  /** Since when the pool holds less than one bond, with nothing out to come back. */
  let empty: number | null = null;
  /** Since when the pool has held less ETH than it keeps, with no swap buying more, and why the last pass bought none. */
  let wanting: { since: number; why: string } | null = null;
  /** Since when hires have been refused for the pool's gas, with none taken since. */
  let refusedForGas: number | null = null;
  /** The failed swap whose approval is known to be taken back. */
  let revoked = -1;
  let reading: Promise<void> | null = null;
  let queue: Promise<unknown> = Promise.resolve();

  /** One pool send at a time: each decides on what the one before left. */
  function locked<T>(work: () => Promise<T>): Promise<T> {
    const next = queue.catch(() => {}).then(work);
    queue = next;
    return next;
  }

  const entries = (kind: Authorization["kind"], asset?: Address) => journal.payments((e) => e.kind === kind && (asset === undefined || isAddressEqual(e.asset, asset)));
  const outflows = (asset: Address) => journal.payments((e) => (e.kind === "topup" || e.kind === "swap" || e.kind === "sweep") && isAddressEqual(e.asset, asset)).filter((e) => e.status !== "failed");

  /** What left the wallet after `block`, or may still leave it: sends not settled, and settled ones that landed later. */
  function pendingOut(asset: Address, block: bigint) {
    return outflows(asset).reduce((sum, e) => {
      if (e.status !== "settled") return sum + BigInt(e.amount);
      const at = landed.get(e.seq);
      if (at === undefined ? e.at > now() - LANDED_WITHIN : at > block) return sum + BigInt(e.amount);
      return sum;
    }, 0n);
  }

  const inDay = (kinds: Authorization["kind"][], asset: Address) => journal.payments((e) => kinds.includes(e.kind) && isAddressEqual(e.asset, asset) && e.at > now() - DAY).filter((e) => e.status !== "failed");
  const total = (list: { amount: string }[]) => list.reduce((sum, e) => sum + BigInt(e.amount), 0n);
  const dayOut = () => total(inDay(["topup", "swap"], USDG));
  /** ETH out in the rolling day: the gas it sent, and what its own transactions cost, with those not yet mined at their budget. */
  const ethOut = () => [
    ...inDay(["topup"], ETH).map((e) => ({ at: e.at, wei: BigInt(e.amount) })),
    ...(gas?.costs(config.chainId, address, now() - DAY) ?? []).map((c) => ({ at: c.at, wei: c.wei ?? POOL_SEND_GAS * fee })),
  ];
  const dayEth = () => ethOut().reduce((sum, e) => sum + e.wei, 0n);
  /** When the rolling day has room for `wei` more, going by when each send leaves the window. */
  function ethFreesAt(wei: bigint, limit = settings.dayEth) {
    let used = dayEth();
    for (const e of ethOut().sort((a, b) => a.at - b.at)) if (limit - (used -= e.wei) >= wei) return e.at + DAY;
    return now() + DAY;
  }
  /** When the rolling day has room for `bond` beyond what is promised, going by when each send in it leaves the window. */
  function dayFreesAt(bond: bigint, reserved: bigint) {
    let used = dayOut() + reserved;
    for (const e of inDay(["topup", "swap"], USDG)) {
      used -= BigInt(e.amount);
      if (settings.dayOut - used >= bond) return e.at + DAY;
    }
    return now() + DAY;
  }

  /** The bond the pool sends for a hire: none for terms that lock the bond as the job opens, which the agent posts itself. */
  const bondOf = (task: TaskRow) => {
    const review = termsOf(task).review;
    return review?.bondAfterFunding === true ? BigInt(review.workerBond ?? 0) : 0n;
  };
  const topUps = (task: TaskRow) => journal.payments((e) => e.kind === "topup" && e.scope === `task:${task.id}` && isAddressEqual(e.asset, USDG));
  /** Whether the agent posted, or is posting, the job's bond from what it already held. */
  const ownBond = (task: TaskRow) => books(task.agent_id).payments((e) => e.scope === `task:${task.id}` && e.kind === "bond").some((e) => e.status !== "failed");

  /**
   * Whether the pool still holds a bond for an accepted hire it has not sent one to: for PROMISE from its acceptance,
   * and past it only once its client has funded the job and the pool took it on again (`claim`). So an accept nobody
   * funds gives its bond back to other hires within about 20 minutes, whatever its deadline.
   */
  const promised = (task: TaskRow) => claimed(task.id) || (task.funded_at === null && now() < task.created_at + PROMISE + SEEN_WITHIN);

  /**
   * The hires that count on the pool, from the desk's own records: a job accepted and not ended whose bond the pool has
   * not sent is promised, while the promise lasts; one it sent, until the job ends, is out.
   */
  function holds(): Hold[] {
    const list: Hold[] = [];
    for (const task of store.tasks.inState("opening", "awaiting_funds", "working", "delivered")) {
      if (task.product !== "job" || task.parent) continue;
      const bond = bondOf(task);
      if (bond <= 0n) continue;
      if (topUps(task).some((e) => e.status !== "failed")) list.push({ task: task.id, bond, state: "out" });
      else if ((task.state === "opening" || task.state === "awaiting_funds") && task.job_ended_at === null && !ownBond(task) && promised(task)) list.push({ task: task.id, bond, state: "reserved" });
    }
    return list;
  }

  /** Gas units the pool still sends for a hire whose bond it has not sent: its gas to work, and the bond. */
  const HIRE_LEFT = 2n * POOL_SEND_GAS + JOB_GAS - CONCEDE_GAS;
  /** ETH the hires it already took may still take of the pool's day, in wei. */
  const leftToSend = (holds: readonly Hold[]) => BigInt(holds.filter((h) => h.state === "reserved").length) * HIRE_LEFT * fee;
  /** ETH the pool keeps so every job its agents have can be finished, in wei: those in progress, and those given up until the registry settles them. */
  function finishing(holds: readonly Hold[]) {
    const jobs = new Set(holds.map((h) => h.task));
    for (const t of [...store.tasks.inState("awaiting_funds", "working", "delivered"), ...store.tasks.unconceded()]) {
      if (t.product === "job" && !t.parent && t.job_ended_at === null && (t.funded_at !== null || t.state !== "awaiting_funds")) jobs.add(t.id);
    }
    return BigInt(jobs.size) * FINISH_GAS * fee;
  }
  const heldGas = (holds: readonly Hold[]) => leftToSend(holds) + finishing(holds);
  /** What it keeps besides, whatever else it pays for: the next hire's sends, and what finishing it or a swap takes. */
  const ownGas = () => (HIRE_SENDS * POOL_SEND_GAS + atLeast(SWAP_GAS, FINISH_GAS)) * fee;

  function view(): (PoolView & { eth: bigint }) | null {
    if (!snap || now() - snap.readAt > FRESH) return null;
    return { held: snap.held - pendingOut(USDG, snap.block), eth: snap.eth - pendingOut(ETH, snap.block), holds: holds(), dayOut: dayOut() };
  }

  /**
   * Reads the pool's balances and the gas price. Two rounds of reads on every reader at once, each held to READ_TIMEOUT,
   * so an endpoint that hangs costs a few seconds and the next quote finds a fresh snapshot. Calls that overlap share
   * one read.
   */
  const refresh = (): Promise<void> => (reading ??= read().finally(() => { reading = null; }));

  async function read() {
    let seen: Seen;
    let rate: bigint | null;
    try {
      [seen, rate] = await Promise.all([witness.balances([address]), within(gasFee(reads), READ_TIMEOUT).catch(() => null)]);
    } catch (error) {
      if (!(error instanceof Disagreement)) throw error;
      disagreeing = { since: disagreeing?.since ?? now(), error: error.message };
      throw error;
    }
    disagreeing = null;
    // The desk's own endpoint may be the one that hangs: the fee then comes from the block the readers agreed on.
    fee = rate ?? (seen.baseFee * 12n) / 10n;
    snap = { block: seen.block, at: seen.at, held: seen.token.get(address)!, eth: seen.eth.get(address)!, readAt: now() };
    const open = [...outflows(USDG), ...outflows(ETH)].filter((e) => e.status === "settled" && !landed.has(e.seq) && e.at > now() - LANDED_WITHIN);
    // Not known yet, a settled send counts as pending, which only understates what the pool holds.
    await Promise.allSettled(open.map(async (e) => landed.set(e.seq, (await within(reads.getTransactionReceipt({ hash: journal.status(e.seq).tx! }), READ_TIMEOUT)).blockNumber)));
  }

  /** When the unfunded promises that stand now will have lapsed far enough that `enough` is met, or null when they never do. */
  function lapses(enough: (freed: bigint, hires: number) => boolean): number | null {
    let freed = 0n;
    const unfunded = holds().filter((h) => h.state === "reserved" && !claimed(h.task)).map((h) => ({ ...h, at: store.tasks.get(h.task)!.created_at + PROMISE + SEEN_WITHIN })).sort((a, b) => a.at - b.at);
    for (const [i, h] of unfunded.entries()) {
      freed += h.bond;
      if (enough(freed, i + 1)) return h.at;
    }
    return null;
  }

  /** Hires in progress, bonded or not, other than `except`; an accept nobody funded counts for the hour its promise lasts. */
  const inProgress = (except?: string) =>
    store.tasks.inState("opening", "awaiting_funds", "working", "delivered")
      .filter((t) => t.product === "job" && !t.parent && t.id !== except && t.job_ended_at === null && (t.funded_at !== null || t.state === "working" || t.state === "delivered" || promised(t)));
  const ofClient = (client: string, except?: string) => inProgress(except).filter((t) => t.client.toLowerCase() === client.toLowerCase());

  /**
   * Whether this client's next hire carries a bond of `bond`. The bonds that went to a client, for any cause, never come
   * to more than its hires paid in full and accepted brought in, net: so a bond is posted only while those already lost
   * to it, those on its hires in progress and this one fit in that, and only while the pool itself has the bond to
   * promise. Otherwise the hire goes on without a bond, so no client's hires keep another's out.
   */
  function bonding(client: string, bond: bigint, except?: string): Bonding {
    const earned = gas?.earnedBy(client) ?? 0n;
    const lost = store.tasks.bondsLost({ client }).filter((l) => l.id !== except).reduce((sum, l) => sum + bondOf(store.tasks.get(l.id)!), 0n);
    const held = lost + ofClient(client, except).reduce((sum, t) => sum + bondOf(t), 0n);
    const v = view();
    const why = v === null ? null : refusal(bond, v, settings);
    const full = v === null ? "stale" : !why ? null : why.code === "short" ? (v.held + outOf(v) + owedBack() < bond ? "empty" : "busy") : why.code === "open_bonds" ? "busy" : why.code;
    return { bonds: held + bond <= earned && full === null, earned, held, full };
  }

  /** When an unfunded first hire stops holding a place among those waiting for their payment. */
  const placeLapses = (t: TaskRow) => t.created_at + FIRST_HOLD;
  /**
   * First hires waiting for their payment, from wallets with no hire paid in full and accepted: each had its job opened
   * on chain at Shipped's gas. They count for FIRST_HOLD from their acceptance, and only those asked for from `caller`'s
   * network (`networkOf`) where it is given. Oldest first.
   */
  const firstWaiting = (caller?: string, except?: string) =>
    inProgress(except)
      .filter((t) => t.funded_at === null && (t.state === "opening" || t.state === "awaiting_funds") && placeLapses(t) > now() && !store.tasks.paidBefore(t.client))
      .filter((t) => {
        if (caller === undefined) return true;
        const asked = store.quotes.get(t.quote_id)?.caller;
        return !!asked && networkOf(asked) === networkOf(caller);
      });

  /**
   * Why a new hire with this bond cannot be promised now, or null when it can. Read without touching the chain, from the
   * last snapshot, so a quote and an accept decide at once; a snapshot older than FRESH refuses. Without a client, as
   * when the desk asks which agents could take a hire, only the pool's own room is read.
   */
  function room(bond: bigint, { client, gas: lacking = 0n, caller, task }: Hire = {}): Room | null {
    // Until a client has paid for a hire, it has so many open at a time, and so many may wait for their payment across
    // the desk and from one network.
    const first = client !== undefined && !store.tasks.paidBefore(client);
    if (first) {
      if (ofClient(client, task).length >= settings.clientOpen) return { code: "client_open" };
      const waiting = firstWaiting(undefined, task);
      if (waiting.length >= settings.firstWaiting) return { code: "first_open", at: placeLapses(waiting[waiting.length - settings.firstWaiting]!) };
      const near = caller === undefined ? [] : firstWaiting(caller, task);
      if (near.length >= FIRST_PER_NETWORK) return { code: "first_address", at: placeLapses(near[near.length - FIRST_PER_NETWORK]!) };
    }
    const v = view();
    if (v === null) return { code: "stale" };
    // A client's hire that cannot be bonded goes on without a bond: its quote says so, and an accept of a quote that
    // named one is answered with a new quote. Only the pool's own room is refused, where no client is named.
    if (client !== undefined && bond > 0n && !bonding(client, bond, task).bonds) return { code: "no_bond" };
    // A hire without a bond takes only gas.
    const why = bond > 0n ? refusal(bond, v, settings) : null;
    if (why?.code === "day") return { ...why, at: dayFreesAt(bond, reservedOf(v)) };
    if (why?.code === "short") return { ...why, at: lapses((freed) => freeOf(v) + freed >= bond), empty: v.held + outOf(v) + owedBack() < bond };
    if (why?.code === "open_bonds") return { ...why, at: lapses((_, hires) => v.holds.length - hires < settings.openBonds) };
    if (why) return why;
    const sends = lacking + HIRE_SENDS * POOL_SEND_GAS * fee + leftToSend(v.holds);
    // A first hire spends of the day's ETH only up to its share, so that the rest stays for clients who have paid.
    const dayLimit = first ? (settings.dayEth * FIRST_DAY_BPS) / 10_000n : settings.dayEth;
    if (fee > 0n && dayEth() + sends > dayLimit) return { code: "gas_day", at: ethFreesAt(sends, dayLimit) };
    if (fee > 0n && v.eth < sends + finishing(v.holds) + FINISH_GAS * fee) {
      refusedForGas ??= now();
      return { code: "gas" };
    }
    refusedForGas = null;
    return null;
  }

  /**
   * Holds the bond of a hire whose client has funded its job until the agent posts it. Funded in its first hour, the
   * promise simply stands. Funded later, the hire is taken on again like a new one, from what the pool has then: null
   * once it is held, else why it is not, and nothing is.
   */
  function claim(task: TaskRow): Room | null {
    if (bondOf(task) <= 0n || claimed(task.id) || topUps(task).some((e) => e.status !== "failed")) return null;
    const why = promised(task) ? null : room(bondOf(task), { client: task.client, task: task.id });
    if (why === null) store.db.prepare("insert or ignore into pool_claims (task_id, at) values (?, ?)").run(task.id, now());
    return why;
  }

  /**
   * A hire's network fees at twice the gas price now, in USDG at Chainlink's price, rounded up to the cent; null while
   * the pool has neither read yet. `units` is the gas the hire takes of its agent and of the pool.
   */
  function networkFee(units: bigint): bigint | null {
    if (!price || fee <= 0n) return null;
    const usdg = (units * fee * 2n * price.usdgPerEth + 10n ** 18n - 1n) / 10n ** 18n;
    return ((usdg + 9_999n) / 10_000n) * 10_000n;
  }

  /** Sends one journalled transaction from the pool and records its outcome; a send whose fate is unknown stays open. */
  async function send(seq: number, tx: { to: Address; data?: Hex; value?: bigint }) {
    inflight.add(seq);
    try {
      const onSigned = (hash: Hash, nonce: number) => journal.sent(seq, { tx: hash, nonce });
      const receipt = await spending({ purpose: "pool" }, async () => confirm(reads, await submit(chains.writer(account), account, tx, onSigned), { onSigned }));
      journal.settle(seq, receipt.transactionHash);
      landed.set(seq, receipt.blockNumber);
      return receipt;
    } catch (error) {
      const unknown = error instanceof SendError ? error.code === "unknown" : journal.status(seq).status === "sent";
      if (!unknown) journal.fail(seq, (error as Error).message.slice(0, 200));
      throw error;
    } finally {
      inflight.delete(seq);
    }
  }

  const authorize = (auth: Omit<Authorization, "mark" | "skill" | "chainId"> & { skill?: null }) =>
    journal.authorize(policy, address, { mark: null, skill: null, chainId: config.chainId, ...auth });

  /**
   * Sends a funded job's bond to its agent, exactly the bond its client signed for, before the agent posts it. "ready"
   * once the pool's transfer has landed (now or earlier), "wait" when it cannot be sent yet or its fate is not known;
   * the job then waits for the next pass, and the worker gives it up if its time to start runs out.
   */
  async function topUp(task: TaskRow, agent: Agent): Promise<TopUp> {
    const bond = bondOf(task);
    if (bond <= 0n) return "ready";
    if (task.agent_id !== agent.row.agent_id) return "wait";
    return locked(async () => {
      const prior = topUps(task).filter((e) => e.status !== "failed").at(-1);
      if (prior) {
        if (!isAddressEqual(prior.to, agent.account.address)) {
          log.error("pool: a bond went to a wallet the agent no longer uses", { task: task.id, agent: agent.row.agent_id });
          return "wait";
        }
        if (prior.status === "settled") return "ready";
        if (inflight.has(prior.seq)) return "wait";
        const outcome = await resolve(chains, journal, prior, address);
        if (outcome.status === "settled") return "ready";
        if (outcome.status !== "failed") return "wait";
      }
      // The pool never sends a hire's bond once that hire has paid anything into it: the client would be bonding itself.
      if (books(task.agent_id).payments((e) => e.scope === `task:${task.id}` && e.kind === "sweep" && isAddressEqual(e.to, address)).length) {
        log.error("pool: refused a bond for a hire whose earnings already reached the pool", { task: task.id });
        return "wait";
      }
      await refresh().catch(() => {});
      const v = view();
      const why = v === null ? "The pool's balance could not be read on two chain readers." : sendable(task.id, bond, v, settings) ?? (v.eth < POOL_SEND_GAS * fee ? "The pool holds too little ETH for the transfer." : null);
      if (why) {
        log.warn("pool: a bond waits", { task: task.id, bond: usdg(bond), why });
        return "wait";
      }
      const entry = authorize({ kind: "topup", agentId: task.agent_id, scope: `task:${task.id}`, client: getAddress(task.client), product: "job", purpose: `Bond for job ${task.job_id}`, asset: USDG, amount: bond, to: agent.account.address });
      log.info("pool: sending a bond to its agent", { task: task.id, agent: agent.row.agent_id, bond: usdg(bond) });
      try {
        await send(entry.seq, { to: USDG, data: transfer(agent.account.address, bond) });
      } catch (error) {
        log.warn("pool: the bond transfer did not land", { task: task.id, error });
        return "wait";
      }
      return "ready";
    });
  }

  /**
   * Sees that an agent's wallet holds `wei` of ETH for the next step of a job, sending it what it lacks: an agent holds
   * no gas for jobs it does not have. False while the pool cannot send it, or its last send is not known to have landed.
   * Gas to finish a job (`finishing`) goes out whatever the day's limit has left, and counts in it: a client's money,
   * and the pool's, wait on that job, and the pool keeps the ETH for it.
   */
  async function fuel(agent: Pick<Agent, "account" | "row">, wei: bigint, what: string, { finishing: last = false } = {}): Promise<boolean> {
    const wallet = agent.account.address;
    return locked(async () => {
      const scope = `gas:${wallet.toLowerCase()}`;
      for (const e of unresolved(journal, (p) => p.scope === scope)) if (inflight.has(e.seq) || (await resolve(chains, journal, e, address)).status === "sent") return false;
      await refresh().catch(() => {});
      const v = view();
      const has = v && (await witness.balances([wallet]).catch(() => null))?.eth.get(wallet);
      if (v === null || has === null || has === undefined) return false;
      const landed = () => {
        dry.delete(wallet);
        return true;
      };
      if (has >= wei) return landed();
      const amount = wei - has;
      const why = !last && dayEth() + amount > settings.dayEth ? "the day's ETH is used up" : v.eth < amount + (last ? 1n : 2n) * POOL_SEND_GAS * fee ? "the pool's ETH is low" : null;
      if (why) {
        log.warn("pool: an agent's gas waits", { agent: agent.row.agent_id, what, eth: formatEther(amount), why });
        dry.set(wallet, { since: dry.get(wallet)?.since ?? now(), detail: `Agent ${agent.row.agent_id} lacks ${formatEther(amount)} ETH to ${what}, held back because ${why}.` });
        return false;
      }
      const entry = authorize({ kind: "topup", agentId: agent.row.agent_id, scope, client: null, product: null, purpose: `Gas to ${what}`.slice(0, 200), asset: ETH, amount, to: wallet });
      return send(entry.seq, { to: wallet, value: amount }).then(landed, (error: Error) => (log.warn("pool: an agent's gas did not land", { agent: agent.row.agent_id, error }), false));
    });
  }

  /** Sends nobody in this process is still waiting on, from before a restart: settled or failed from the chain. */
  async function settleOpen() {
    for (const e of unresolved(journal)) {
      if (inflight.has(e.seq)) continue;
      await resolve(chains, journal, e, address).catch((error: Error) => log.warn("pool: a send could not be resolved", { seq: e.seq, error }));
    }
  }

  /** What the pool funds: gas for the desk, its agents and new wallets, and a pool agent's board reserve. */
  const covered = (n: Need, pooled: Set<string>, funded: Set<string>) =>
    n.chainId === config.chainId && (n.asset === null ? funded.has(n.address.toLowerCase()) : isAddressEqual(n.asset, USDG) && pooled.has(n.address.toLowerCase()));

  function wallets() {
    const live = agents.all().filter((a) => a.row.status !== "retired");
    const pooled = new Set(live.filter((a) => a.row.kind === "pool").map((a) => a.account.address.toLowerCase()));
    const funded = new Set([desk, ...live.map((a) => a.account.address), ...agents.waiting().map((w) => w.wallet)].map((w) => w.toLowerCase()));
    return { live, pooled, funded };
  }

  /** Tops up every floor the pool covers, read again on two readers first, within the day's limits. */
  async function keepFloors(list: Need[]) {
    const { pooled, funded } = wallets();
    const mine = list.filter((n) => covered(n, pooled, funded) && n.units !== null && BigInt(n.units) > 0n);
    const open = new Set<string>();
    if (mine.length) {
      const seen = await witness.balances([...new Set(mine.map((n) => getAddress(n.address)))]);
      for (const n of mine) {
        const v = view();
        if (!v) return;
        const to = getAddress(n.address);
        const has = n.asset === null ? seen.eth.get(to)! : seen.token.get(to)!;
        const want = BigInt(n.floor);
        if (has >= want) continue;
        // USDG goes out at most one bond at a time, as a bond does; the rest follows on the next pass.
        const amount = n.asset !== null && want - has > settings.bondMax ? settings.bondMax : want - has;
        const key = `${to.toLowerCase()}:${n.token}`;
        const scope = `${n.asset === null ? "gas" : "floor"}:${to.toLowerCase()}`;
        // A top-up whose outcome is not known yet is not sent again.
        if (unresolved(journal, (e) => e.scope === scope).length) continue;
        const why = n.asset === null
          ? dayEth() + amount > settings.dayEth ? "the day's ETH is used up" : v.eth - amount < ownGas() + heldGas(v.holds) ? "the pool's ETH is low" : null
          : spendable(v, settings) - settings.bondMax < amount ? "no USDG is free beyond the promised bonds and the next one" : v.eth < POOL_SEND_GAS * fee ? "the pool's ETH is low" : null;
        if (why) {
          open.add(key);
          if (!unmet.has(key)) log.warn("pool: a floor waits", { to, token: n.token, amount: n.amount, why });
          unmet.set(key, { since: unmet.get(key)?.since ?? now(), detail: `${n.why}: ${n.amount} ${n.token} to ${to}, held back because ${why}.` });
          continue;
        }
        const entry = authorize({ kind: "topup", agentId: "pool", scope, client: null, product: null, purpose: n.why.slice(0, 200), asset: n.asset === null ? ETH : USDG, amount, to });
        await send(entry.seq, n.asset === null ? { to, value: amount } : { to: USDG, data: transfer(to, amount) }).catch((error: Error) => log.warn("pool: a top-up did not land", { to, token: n.token, error }));
      }
    }
    for (const key of unmet.keys()) if (!open.has(key)) unmet.delete(key);
  }

  /** Takes back the approval a swap that failed left standing, which lets Permit2 move that much USDG until it is. */
  async function revokeApproval() {
    const last = entries("swap").at(-1);
    if (!route || !last || last.status !== "failed" || last.seq === revoked) return;
    if ((await route.allowance(address)) > 0n) await approve(route.revoke);
    revoked = last.seq;
  }

  /** An approval moves nothing, so it is in the gas book alone. */
  const approve = (call: { to: Address; data: Hex }) => spending({ purpose: "pool" }, async () => confirm(reads, await submit(chains.writer(account), account, call)));

  /**
   * Buys ETH with USDG when the pool's ETH is below what the floors it covers, its hires and its own sends need, with the
   * finishing kept for as many jobs as were hired in the last day, at most FINISH_JOBS, however few are in progress, so
   * the next day's hires find it there. A swap
   * spends only what is free beyond the promised bonds and one more bond, at most SA_POOL_SWAP_USDG, and its least ETH
   * out is set from a price the route did not make. It is tried at most four times a day and an hour apart, failed
   * tries included, and only while the day's ETH holds its gas or finishing a job depends on it. It is in the journal
   * before its approvals are sent.
   */
  async function refillGas(short: bigint) {
    await revokeApproval();
    const v = view();
    if (!v || !route) return;
    const expected = BigInt(Math.min(FINISH_JOBS, store.tasks.jobsSince(now() - DAY)));
    const want = short + ownGas() + atLeast(heldGas(v.holds), expected * FINISH_GAS * fee) + hireGas() * fee;
    if (v.eth >= want) {
      wanting = null;
      refusedForGas = null;
      return;
    }
    const note = (why: string) => void (wanting = { since: wanting?.since ?? now(), why });
    const tries = entries("swap").filter((e) => e.at > now() - DAY);
    if (tries.length >= SWAPS_PER_DAY) return note(`it has tried ${SWAPS_PER_DAY} swaps in the last day`);
    if ((tries.at(-1)?.at ?? 0) > now() - SWAP_EVERY) return note("it tried a swap less than an hour ago");
    if (unresolved(journal, (e) => e.kind === "swap").length) return note("a swap has no outcome yet");
    // With less than finishing its jobs takes, it buys whatever the day's limit has left.
    const needed = v.eth < finishing(v.holds);
    if (v.eth < SWAP_GAS * fee || (!needed && dayEth() + SWAP_GAS * fee > settings.dayEth)) {
      log.warn("pool: no gas to buy gas with", { eth: formatEther(v.eth), day: formatEther(dayEth()) });
      return note(v.eth < SWAP_GAS * fee ? "it holds too little ETH for a swap's own gas" : "the day's ETH would not hold a swap's gas");
    }
    const budget = spendable(v, settings) - settings.bondMax;
    let rate: Price;
    let plan: Awaited<ReturnType<Route["plan"]>>;
    let amount: bigint;
    try {
      rate = await route.price();
      // Twice the shortfall at Chainlink's price, in steps of 0.1 USDG, from MIN_SWAP to SA_POOL_SWAP_USDG.
      const step = 100_000n;
      const lacking = ((want - v.eth) * 2n * rate.usdgPerEth) / 10n ** 18n;
      amount = least(atLeast(((lacking + step - 1n) / step) * step, MIN_SWAP), settings.swap);
      if (amount > budget) {
        log.warn("pool: gas is low and no USDG is free to buy more", { eth: formatEther(v.eth), free: usdg(atLeast(budget, 0n)) });
        return note("no USDG is free beyond the promised bonds and the next one");
      }
      plan = await route.plan(address, amount, rate);
    } catch (error) {
      note((error as Error).message.slice(0, 300));
      throw error;
    }
    const entry = authorize({ kind: "swap", agentId: "pool", scope: "gas", client: null, product: null, purpose: `USDG to ETH, at least ${formatEther(plan.minOut)} ETH`, asset: USDG, amount, to: plan.router });
    log.info("pool: buying gas", { usdg: usdg(amount), quoted: formatEther(plan.quoted), least: formatEther(plan.minOut) });
    try {
      for (const call of plan.calls.slice(0, -1)) await approve(call);
    } catch (error) {
      journal.fail(entry.seq, `its approvals did not land: ${(error as Error).message}`.slice(0, 200));
      note(`its approvals did not land: ${(error as Error).message}`.slice(0, 300));
      throw error;
    }
    try {
      await send(entry.seq, plan.calls.at(-1)!);
      // Gas bought: hires are not refused for it until a hire check finds it short again.
      refusedForGas = null;
    } catch (error) {
      log.warn("pool: the swap did not land", { error });
      note(`the swap did not land: ${(error as Error).message}`.slice(0, 300));
      await revokeApproval();
    }
  }

  /**
   * Moves what the pool holds above its target to the revenue wallet. Read at the chain's safe block as well, so money
   * a reorganisation could still take back never leaves; at most once an hour.
   */
  async function sweep() {
    const v = view();
    if (!v || !config.revenueWallet) return;
    const last = entries("sweep").filter((e) => e.status !== "failed").at(-1);
    if (last && last.at > now() - SWEEP_EVERY) return;
    if (excessOf(v, settings) < SWEEP_MIN) {
      unswept = null;
      return;
    }
    try {
      const safe = await witness.balances([address], "safe");
      const amount = excessOf({ held: least(safe.token.get(address)! - pendingOut(USDG, safe.block), v.held), holds: v.holds }, settings);
      if (amount >= SWEEP_MIN) {
        if (v.eth < POOL_SEND_GAS * fee) throw new Error("the pool holds too little ETH for the transfer");
        const entry = authorize({ kind: "sweep", agentId: "pool", scope: "revenue", client: null, product: null, purpose: "Above the bond pool's target, to revenue", asset: USDG, amount, to: config.revenueWallet });
        log.info("pool: moving what is above the target to revenue", { amount: usdg(amount), to: config.revenueWallet });
        await send(entry.seq, { to: USDG, data: transfer(config.revenueWallet, amount) });
      }
      unswept = null;
    } catch (error) {
      unswept = { since: unswept?.since ?? now(), error: (error as Error).message.slice(0, 300) };
      throw error;
    }
  }

  const postedBy = (task: TaskRow) => books(task.agent_id).payments((e) => e.scope === `task:${task.id}` && e.kind === "bond").filter((e) => e.status === "settled");

  /**
   * What an agent still holds of the pool's from jobs that ended: a bond the job gave back when nobody ruled or its
   * ruling split it, with any pay that came with it, and a bond that was never posted. An accepted job's money the
   * worker sends itself, and a lost bond went to the client.
   */
  function dueBack(agent: Agent): { task: TaskRow; amount: bigint }[] {
    const book = books(agent.id);
    const list: { task: TaskRow; amount: bigint }[] = [];
    for (const e of journal.payments((p) => p.kind === "topup" && p.scope.startsWith("task:") && p.agentId === agent.row.agent_id).filter((p) => p.status === "settled")) {
      const task = store.tasks.get(e.scope.slice(5));
      if (!task || !final(task)) continue;
      const ended = store.tasks.endedAt(task.id) ?? task.updated_at;
      // Sent back for this job already, or with the rest of an idle agent's surplus since.
      if (book.payments((p) => (p.kind === "return" || p.kind === "sweep") && isAddressEqual(p.to, address) && (p.scope === e.scope || (p.scope === "pool" && p.at >= ended))).some((p) => p.status !== "failed")) continue;
      const split = gas?.settlement(task.id);
      const amount = !postedBy(task).length ? BigInt(e.amount) : split ? split.bondBack + split.revenue : 0n;
      if (amount >= RETURN_MIN) list.push({ task, amount });
    }
    return list;
  }
  const poolAgents = () => wallets().live.filter((a) => a.row.kind === "pool");
  const owedBack = () => poolAgents().flatMap(dueBack).reduce((sum, d) => sum + d.amount, 0n);

  /**
   * USDG in an agent's wallet that other work counts on: its floor and its board work's bonds, a bond on its way into
   * another job, what it collected for a job not finished yet, the refund orders it has out, and payments with no
   * outcome. Read after the balance it is held against, so nothing in that balance goes uncounted.
   */
  function spokenFor(agent: Agent, seenAt: number): bigint {
    const book = books(agent.id);
    let sum = floor + (boardWork?.keeps(agent.row.agent_id) ?? 0n) + refundsHeld(store.db, agent.row.agent_id);
    for (const task of store.tasks.forAgent(agent.row.agent_id)) {
      if (task.product !== "job" || final(task)) continue;
      const bonded = postedBy(task).some((e) => e.at < seenAt - CLOCK_SLACK);
      if (!bonded) sum += total(topUps(task).filter((e) => e.status !== "failed"));
      sum += total(book.payments((e) => e.scope === `task:${task.id}` && e.kind === "float").filter((e) => e.status !== "failed"));
    }
    return sum + total(unresolved(book, (e) => e.chainId === config.chainId && isAddressEqual(e.asset, USDG) && ["payment", "refund", "return", "sweep"].includes(e.kind)));
  }

  /** Sends USDG from an agent to the pool through the agent's own ledger. */
  async function giveBack(agent: Agent, scope: string, amount: bigint, purpose: string) {
    const wallet = agent.account.address;
    const book = books(agent.id);
    if (!(await fuel(agent, POOL_SEND_GAS * fee, "send a bond back"))) return;
    returning.add(agent.row.agent_id);
    const entry = book.authorize(policy, wallet, { kind: "return", agentId: agent.row.agent_id, scope, client: null, mark: null, product: null, skill: null, purpose, chainId: config.chainId, asset: USDG, amount, to: address });
    try {
      const onSigned = (hash: Hash, nonce: number) => book.sent(entry.seq, { tx: hash, nonce });
      const receipt = await spending({ purpose: "pool", agentId: agent.row.agent_id }, async () => confirm(reads, await submit(chains.writer(agent.account), agent.account, { to: USDG, data: transfer(address, amount) }, onSigned), { onSigned }));
      book.settle(entry.seq, receipt.transactionHash);
      log.info("pool: took USDG back from an agent", { agent: agent.row.agent_id, scope, amount: usdg(amount) });
    } catch (error) {
      const unknown = error instanceof SendError ? error.code === "unknown" : book.status(entry.seq).status === "sent";
      if (!unknown) book.fail(entry.seq, (error as Error).message.slice(0, 200));
      log.warn("pool: an agent's USDG did not come back", { agent: agent.row.agent_id, scope, error });
    } finally {
      returning.delete(agent.row.agent_id);
    }
  }

  /**
   * Takes back the bonds of jobs that ended, job by job, while their agent works on others: what the agent holds beyond
   * what that work counts on, up to what the job left with it. What its other work needs of it stays, and the pool
   * would have sent the agent that much anyway.
   */
  async function takeBondsBack() {
    for (const agent of poolAgents()) {
      if (agents.rotating(agent.row.agent_id) || returning.has(agent.row.agent_id)) continue;
      const [due] = dueBack(agent);
      if (!due) continue;
      const wallet = agent.account.address;
      const seen = await witness.balances([wallet]);
      const amount = least(due.amount, seen.token.get(wallet)! - spokenFor(agent, seen.at));
      if (amount >= RETURN_MIN) await giveBack(agent, `task:${due.task.id}`, amount, "Bond back to the bond pool");
    }
  }

  /**
   * Takes back from an idle pool agent what it holds in USDG above its floor, such as board pay. Only while it has no
   * work under way or waiting for its reviewer, no board allowance standing and no refund order out, so nothing it is
   * about to post, sweep or pay back is taken.
   */
  async function takeBack() {
    for (const agent of poolAgents()) {
      if (agents.rotating(agent.row.agent_id) || returning.has(agent.row.agent_id) || refundsOpen(store.db, agent.row.agent_id)) continue;
      if (store.tasks.forAgent(agent.row.agent_id).some((t) => LIVE.includes(t.state) || t.state === "delivered")) continue;
      if (unresolved(books(agent.id)).length) continue;
      const wallet = agent.account.address;
      if (board && (await reads.readContract({ address: USDG, abi: erc20Abi, functionName: "allowance", args: [wallet, boardContract] })) > 0n) continue;
      if (boardWork?.holds(agent.row.agent_id)) continue;
      // A wallet pinned to buy and hold a token stays as it is until the holding is done.
      if (pinned?.holds(agent.row.agent_id)) continue;
      const seen = await witness.balances([wallet]);
      const amount = seen.token.get(wallet)! - floor - (boardWork?.keeps(agent.row.agent_id) ?? 0n);
      if (amount >= RETURN_MIN) await giveBack(agent, "pool", amount, "Back to the bond pool");
    }
  }

  /** Agents' own sends back to the pool that a restart left open. */
  async function settleReturns() {
    for (const agent of wallets().live) {
      if (returning.has(agent.row.agent_id)) continue;
      const book = books(agent.id);
      for (const e of unresolved(book, (p) => p.kind === "return")) {
        await resolve(chains, book, e, agent.account.address).catch((error: Error) => log.warn("pool: a send back to the pool could not be resolved", { agent: agent.row.agent_id, error }));
      }
    }
  }

  /**
   * One pass of the loop that moves the pool's money: resolve what a restart left open, take back the bonds of jobs
   * that ended, and every few minutes fund the floors it covers, buy gas when it runs low, sweep what is above the
   * target and take back idle agents' surplus. Its sends wait for their receipts, so the snapshot quotes count on is
   * read by a loop of its own (`refresh`).
   */
  async function pass() {
    await refresh();
    await settleOpen();
    await settleReturns();
    await takeBondsBack().catch((error: Error) => log.warn("pool: no bond taken back this pass", { error }));
    if (now() - lastSlow < SLOW_EVERY) return;
    lastSlow = now();
    if (route && (!price || now() - price.readAt > PRICE_EVERY)) {
      price = await route.price().then((p) => ({ ...p, readAt: now() })).catch((error: Error) => (log.warn("pool: no price for network fees", { error }), price));
    }
    const list = await needs();
    await locked(async () => {
      await refresh();
      await keepFloors(list);
      const { pooled, funded } = wallets();
      const short = list.filter((n) => n.asset === null && covered(n, pooled, funded)).reduce((sum, n) => sum + BigInt(n.units ?? "0"), 0n);
      await refillGas(short).catch((error: Error) => log.warn("pool: gas could not be bought", { error }));
      await sweep().catch((error: Error) => log.warn("pool: nothing swept this pass", { error }));
    });
    await takeBack();
  }

  /**
   * What the pool lacks to bond the largest hire the desk quotes, with every bond that can still come back counted: 0n
   * while it can, or will once the hires in progress settle. Only money sent to the pool makes it up. Nothing is missing
   * while no hire would carry a bond: no client's hires carry one before one of them was paid, and that one brings the
   * pool more than a bond. Null while the pool could not be read.
   */
  function missing(): bigint | null {
    const v = view();
    if (v && !store.tasks.anyPaid()) return 0n;
    return v && atLeast(largest - v.held - outOf(v) - owedBack(), 0n);
  }

  /**
   * The ETH the pool lacks to take one hire from start to settlement and then buy its own: the floors it covers that
   * are short, the gas the best-supplied agent lacks for the job, and its own sends and swap, with a quarter on top for
   * a gas price that moves. 0n while it holds that, or can buy it.
   */
  async function missingGas(list: Need[]): Promise<bigint> {
    const v = view();
    if (!v) return 0n;
    const { pooled, funded } = wallets();
    const floors = list.filter((n) => n.asset === null && covered(n, pooled, funded)).reduce((sum, n) => sum + BigInt(n.units ?? "0"), 0n);
    const all = poolAgents().map((a) => a.account.address);
    const seen = all.length ? await witness.balances(all) : null;
    const best = all.reduce((most, a) => atLeast(most, seen!.eth.get(a)!), 0n);
    // A desk with no agent yet takes its first hire with the agent that registers, on what registering leaves it.
    const job = all.length ? atLeast(hireGas() * fee - best, 0n) : 0n;
    // With a hire in progress, what is left of it: its settlement pays for the next one's. The swap that follows a
    // settlement uses what was kept to finish the job.
    const open = heldGas(v.holds);
    const need = floors + (open > 0n ? atLeast(open, SWAP_GAS * fee) : job + ownGas());
    const buys = route !== null && v.eth >= SWAP_GAS * fee && spendable(v, settings) >= settings.bondMax + MIN_SWAP;
    if (v.eth >= need || buys) return 0n;
    const step = 10n ** 13n;
    return (((need * 5n) / 4n - v.eth + step - 1n) / step) * step;
  }

  /** The floors the pool does not cover, for the Safe's funding batch, with what the pool itself lacks to take a hire. */
  async function uncovered(list: Need[]): Promise<Need[]> {
    const { pooled, funded } = wallets();
    const rest = list.filter((n) => !covered(n, pooled, funded));
    const v = view();
    if (!v) return rest;
    const eth = await missingGas(list).catch(() => 0n);
    for (const s of [
      { asset: USDG, token: "USDG", decimals: 6, units: missing() ?? 0n, has: v.held, why: "bond pool: holds less than one bond, with none to come back" },
      { asset: null, token: "ETH", decimals: 18, units: eth, has: v.eth, why: "bond pool: gas for one hire and for buying its own after it" },
    ]) {
      if (s.units > 0n) rest.push({ address, token: s.token, chain: "Robinhood Chain", chainId: config.chainId, asset: s.asset, decimals: s.decimals, floor: (s.has + s.units).toString(), units: s.units.toString(), amount: formatUnits(s.units, s.decimals), why: s.why });
    }
    return rest;
  }

  /** What needs a person: a pool with no bond left, readers that disagree, a sweep or send that stays open, gas it cannot cover. */
  function alerts(): { key: string; detail: string; since: number }[] {
    const list: { key: string; detail: string; since: number }[] = [];
    const lacks = missing();
    if (lacks !== null) empty = lacks > 0n ? empty ?? now() : null;
    if (lacks && empty !== null) list.push({ key: "bond_pool:empty", detail: `The bond pool holds ${usdg(view()!.held)} and no bond is out to come back, so hires of its largest size go on without a bond until it has one. Send ${usdg(lacks)} to ${address}. Lost in the last 7 days, to bonds and refund orders on jobs that owed none: ${usdg(lost(7 * DAY))}.`, since: empty });
    for (const [key, u] of unmet) if (now() - u.since > STUCK) list.push({ key: `bond_pool:floor:${key}`, detail: u.detail, since: u.since });
    for (const [wallet, d] of dry) if (now() - d.since > STUCK) list.push({ key: `bond_pool:agent_gas:${wallet.toLowerCase()}`, detail: d.detail, since: d.since });
    if (disagreeing && (snap === null || now() - disagreeing.since > STUCK)) list.push({ key: "bond_pool:readers", detail: `The bond pool has not had two agreeing chain readers since ${new Date(disagreeing.since * 1000).toISOString()}: ${disagreeing.error}`, since: disagreeing.since });
    if (unswept && now() - unswept.since >= STUCK) list.push({ key: "bond_pool:sweep", detail: `The bond pool has held money above its target since ${new Date(unswept.since * 1000).toISOString()} and could not send it on to revenue: ${unswept.error}`, since: unswept.since });
    for (const e of unresolved(journal, (p) => p.at < now() - STUCK)) {
      list.push({ key: `bond_pool:send:${e.seq}`, detail: `The bond pool's ${e.kind} of ${isAddressEqual(e.asset, ETH) ? `${formatEther(BigInt(e.amount))} ETH` : usdg(BigInt(e.amount))} to ${e.to} has had no outcome since ${new Date(e.at * 1000).toISOString()}.`, since: e.at });
    }
    const v = view();
    const sends = HIRE_SENDS * POOL_SEND_GAS * fee;
    if (v && fee > 0n && dayEth() + sends > settings.dayEth) {
      list.push({ key: "bond_pool:day_eth", detail: `The bond pool has used ${formatEther(dayEth())} of the ${formatEther(settings.dayEth)} ETH it may spend in a day (SA_POOL_DAY_ETH), so the desk takes no new hire until ${new Date(ethFreesAt(sends) * 1000).toISOString()}. Jobs in progress are still settled or given up.`, since: snap!.readAt });
    }
    const short = [wanting?.since, refusedForGas].filter((t): t is number => t !== null && t !== undefined);
    if (short.length && now() - Math.min(...short) >= STUCK) {
      const at = (t: number) => new Date(t * 1000).toISOString();
      const parts = [...(refusedForGas !== null ? [`has refused hires for want of gas since ${at(refusedForGas)}`] : []), ...(wanting ? [`has held less ETH than it keeps for its sends and its jobs since ${at(wanting.since)}, and no swap has bought more: ${wanting.why}`] : [])];
      list.push({ key: "bond_pool:buy", detail: `The bond pool ${parts.join(", and ")}.`, since: Math.min(...short) });
    }
    if (v && fee > 0n && v.eth < HIRE_SENDS * POOL_SEND_GAS * fee) list.push({ key: "bond_pool:gas", detail: `The bond pool holds ${formatEther(v.eth)} ETH, under the gas for one hire's sends, and ${route ? "has not been able to buy more" : "no swap route on this chain"}.`, since: snap!.readAt });
    return list;
  }

  /**
   * What the pool lost in the last `seconds`: bonds a ruling or the agent's giving up sent to the client, the fee on those
   * that came back, and refund orders their holders sent while the desk was down on jobs that owed none, which drew on
   * the float the pool keeps in its agents' wallets.
   */
  function lost(seconds: number): bigint {
    const ids = new Set(journal.payments((e) => e.kind === "topup" && e.scope.startsWith("task:")).filter((e) => e.status === "settled").map((e) => e.scope.slice(5)));
    const bonds = [...ids].reduce((sum, id) => {
      const task = store.tasks.get(id);
      const posted = task && final(task) && (store.tasks.endedAt(id) ?? task.updated_at) > now() - seconds ? total(postedBy(task)) : 0n;
      return posted === 0n ? sum : sum + atLeast(posted - (gas?.settlement(id)?.bondBack ?? 0n), 0n);
    }, 0n);
    const taken = store.agents.list().filter((r) => r.kind === "pool").flatMap((r) => books(r.agent_id).payments((e) => e.kind === "refund" && e.purpose === PART_REFUND_TAKEN && e.at > now() - seconds).filter((e) => e.status === "settled"));
    return bonds + total(taken);
  }

  /** The pool as an operator reads it: balances, target, what it holds for which hire, and its limits. */
  function status() {
    const v = view();
    const all = holds();
    const lacks = missing();
    return {
      address,
      block: snap ? snap.block.toString() : null,
      readAt: snap?.readAt ?? null,
      held: v ? formatUnits(v.held, 6) : null,
      eth: v ? formatEther(v.eth) : null,
      promised: formatUnits(reservedOf({ holds: all }), 6),
      out: formatUnits(outOf({ holds: all }), 6),
      openBonds: all.length,
      target: formatUnits(targetOf({ holds: all }, settings), 6),
      free: v ? formatUnits(freeOf(v), 6) : null,
      aboveTarget: v ? formatUnits(excessOf(v, settings), 6) : null,
      day: { out: formatUnits(dayOut(), 6), eth: formatEther(dayEth()) },
      /** The ETH it keeps for its own sends, the next hire's and finishing every job in progress at four times today's gas. */
      ethKept: v ? formatEther(ownGas() + heldGas(v.holds)) : null,
      /** What has to be sent to the pool before it can bond the largest hire the desk quotes; "0" while it can, or will once hires settle. */
      missing: lacks === null ? null : formatUnits(lacks, 6),
      lostThisWeek: formatUnits(lost(7 * DAY), 6),
      limits: { bondMax: formatUnits(settings.bondMax, 6), openBonds: settings.openBonds, dayOut: formatUnits(settings.dayOut, 6), dayEth: formatEther(settings.dayEth), headroom: formatUnits(settings.headroom, 6), swap: formatUnits(settings.swap, 6), clientOpen: settings.clientOpen, firstWaiting: settings.firstWaiting },
      sweepsTo: config.revenueWallet,
      swaps: route ? "on" : "off",
      holds: all.map((h) => ({ task: h.task, job: store.tasks.get(h.task)?.job_id ?? null, bond: formatUnits(h.bond, 6), state: h.state === "reserved" ? "promised" : "out" })),
    };
  }

  return { address, holds, promised, claim, bonding, room, networkFee, topUp, fuel, refresh, pass, uncovered, alerts, status, settings, close: () => journal.close() };
}

export type BondPool = ReturnType<typeof bondPool>;
