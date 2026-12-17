import { encodeFunctionData, erc20Abi, formatEther, formatUnits, getAddress, isAddressEqual, TransactionReceiptNotFoundError, zeroAddress, type Address, type Hash, type Hex, type PrivateKeyAccount } from "viem";
import type { Agent, AgentPool } from "../agents.ts";
import { gasFee, MIN_GAS } from "../agents.ts";
import { board as boardContract } from "../board/chain.ts";
import { boardReserve } from "../board/fleet.ts";
import { confirm, SendError, submit, USDG, type Chains } from "../chain.ts";
import type { Config } from "../config.ts";
import { pooledFloor, type Need } from "../funding.ts";
import { spending } from "../gas.ts";
import { DAY, type Authorization, type Authorized, type Books, type Ledger } from "../ledger.ts";
import { silent, type Logger } from "../log.ts";
import { resolve } from "../payments.ts";
import type { Policy } from "../policy.ts";
import type { Terms } from "../quote.ts";
import { LIVE, type Store, type TaskRow } from "../store.ts";
import { excessOf, freeOf, outOf, refusal, reservedOf, sendable, spendable, targetOf, type Hold, type PoolView, type Refusal } from "./book.ts";
import type { Price, Route } from "./route.ts";
import { MIN_SWAP, type PoolSettings } from "./settings.ts";
import { Disagreement, type Witness } from "./witness.ts";

/** The pool's key in the enclave's keystore, sealed like every agent's. */
export const POOL_KEY = "bond-pool";
/**
 * Gas units the pool budgets for one of its own sends, a USDG transfer or an ETH send. On Robinhood Chain most of a
 * send's cost is posting it to the parent chain, which is why this is several times what the transfer executes.
 */
export const POOL_SEND_GAS = 150_000n;
/** What a hire adds in gas with the pool on: the pool sends the bond, the agent collects and sends the money back. */
export const HIRE_POOL_GAS = POOL_SEND_GAS * 3n;
/** Sends the pool keeps the gas for, whatever else it pays for. */
const OWN_SENDS = 8n;
/** How old a snapshot may be for a quote or an accept to count on it. */
const FRESH = 45;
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
/** How long a send may stay unresolved, or the readers keep disagreeing, before a person is told. */
const STUCK = 1_800;

const ETH: Address = zeroAddress;
const usdg = (units: bigint) => `${formatUnits(units, 6)} USDG`;
/** Sends whose outcome the ledger does not know yet. */
const unresolved = (book: Ledger, filter: (e: Authorized) => boolean = () => true) => book.payments(filter).filter((e) => e.status === "pending" || e.status === "sent");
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
  config: Pick<Config, "chainId" | "revenueWallet" | "caps" | "env">;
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
  route?: Route | null;
  log?: Logger;
  now?: () => number;
}

export type TopUp = "ready" | "wait";

/** Why the pool cannot promise a bond now. `at`, for a full day, is when enough of it frees up. */
export type Room = Exclude<Refusal, { code: "day" }> | { code: "day"; left: bigint; bond: bigint; at: number } | { code: "stale" } | { code: "gas" } | { code: "client_open" } | { code: "client_rejects"; at: number };

/** How far back a client's rejections count against its next pool-bonded hire. */
const REJECTS_WITHIN = 30 * DAY;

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
export function bondPool({ config, settings, chains, store, books, agents, account, journal, witness, policy, termsOf, needs, desk, boardWork = null, route = null, log = silent, now = () => Math.floor(Date.now() / 1000) }: PoolDeps) {
  const address = account.address;
  const reads = chains.reads;
  const board = boardReserve(config.env ?? process.env);
  const floor = pooledFloor(config);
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
  let disagreeing: { since: number; error: string } | null = null;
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
  const dayEth = () => total(inDay(["topup"], ETH));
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
   * The hires that count on the pool, from the desk's own records: a job accepted and not ended whose bond the pool has
   * not sent is promised; one it sent, until the job ends, is out.
   */
  function holds(): Hold[] {
    const list: Hold[] = [];
    for (const task of store.tasks.inState("opening", "awaiting_funds", "working", "delivered")) {
      if (task.product !== "job" || task.parent) continue;
      const bond = bondOf(task);
      if (bond <= 0n) continue;
      if (topUps(task).some((e) => e.status !== "failed")) list.push({ task: task.id, bond, state: "out" });
      else if ((task.state === "opening" || task.state === "awaiting_funds") && task.job_ended_at === null && !ownBond(task)) list.push({ task: task.id, bond, state: "reserved" });
    }
    return list;
  }

  const ownGas = (fee: bigint) => POOL_SEND_GAS * fee * OWN_SENDS;

  function view(): (PoolView & { eth: bigint }) | null {
    if (!snap || now() - snap.readAt > FRESH) return null;
    return { held: snap.held - pendingOut(USDG, snap.block), eth: snap.eth - pendingOut(ETH, snap.block), holds: holds(), dayOut: dayOut() };
  }

  async function refresh() {
    try {
      const [seen, rate] = await Promise.all([witness.balances([address]), gasFee(reads)]);
      fee = rate;
      snap = { block: seen.block, at: seen.at, held: seen.token.get(address)!, eth: seen.eth.get(address)!, readAt: now() };
      disagreeing = null;
    } catch (error) {
      if (!(error instanceof Disagreement)) throw error;
      disagreeing = { since: disagreeing?.since ?? now(), error: error.message };
      throw error;
    }
    for (const e of [...outflows(USDG), ...outflows(ETH)]) {
      if (e.status !== "settled" || landed.has(e.seq) || e.at <= now() - LANDED_WITHIN) continue;
      const tx = journal.status(e.seq).tx;
      const receipt = tx ? await reads.getTransactionReceipt({ hash: tx }).catch((error) => (error instanceof TransactionReceiptNotFoundError ? null : Promise.reject(error))) : null;
      if (receipt) landed.set(e.seq, receipt.blockNumber);
    }
  }

  /**
   * Why a new hire with this bond cannot be promised now, or null when it can. Read without touching the chain, from the
   * last snapshot, so a quote and an accept decide at once; a snapshot older than FRESH refuses.
   */
  function room(bond: bigint, client?: string): Room | null {
    // One client's hires: the pool bonds only so many at once, and none after too many recent rejections by its reviewer.
    // Without a client, as when the desk asks which agents could take a hire, only the pool's own room is read.
    if (client !== undefined) {
      const times = store.tasks.rejections(client, now() - REJECTS_WITHIN);
      if (times.length > settings.clientRejects) return { code: "client_rejects", at: times[times.length - settings.clientRejects - 1]! + REJECTS_WITHIN };
      const mine = holds().filter((h) => store.tasks.get(h.task)?.client.toLowerCase() === client.toLowerCase()).length;
      if (mine >= settings.clientOpen) return { code: "client_open" };
    }
    const v = view();
    if (v === null) return { code: "stale" };
    const why = refusal(bond, v, settings);
    if (why?.code === "day") return { ...why, at: dayFreesAt(bond, reservedOf(v)) };
    if (why) return why;
    // Gas for this bond's transfer and for every promised one.
    const sends = BigInt(v.holds.filter((h) => h.state === "reserved").length + 1);
    return fee > 0n && v.eth < POOL_SEND_GAS * fee * sends ? { code: "gas" } : null;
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
          ? dayEth() + amount > settings.dayEth ? "the day's ETH is used up" : v.eth - amount < ownGas(fee) ? "the pool's ETH is low" : null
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

  /**
   * Buys ETH with USDG when the pool's ETH is below what the floors it covers and its own sends need. A swap spends
   * only what is free beyond the promised bonds and one more bond, at most SA_POOL_SWAP_USDG, at most four a day and an
   * hour apart, and its least ETH out is set from a price the route did not make.
   */
  async function refillGas(short: bigint) {
    const v = view();
    if (!v || !route) return;
    const want = short + ownGas(fee) * 2n;
    if (v.eth >= want) return;
    const swaps = entries("swap").filter((e) => e.status !== "failed" && e.at > now() - DAY);
    if (swaps.length >= SWAPS_PER_DAY || (swaps.at(-1)?.at ?? 0) > now() - SWAP_EVERY) return;
    if (unresolved(journal, (e) => e.kind === "swap").length) return;
    const budget = spendable(v, settings) - settings.bondMax;
    const rate = await route.price();
    // Twice the shortfall at Chainlink's price, in steps of 0.1 USDG, from MIN_SWAP to SA_POOL_SWAP_USDG.
    const step = 100_000n;
    const need = ((want - v.eth) * 2n * rate.usdgPerEth) / 10n ** 18n;
    let amount = ((need + step - 1n) / step) * step;
    if (amount < MIN_SWAP) amount = MIN_SWAP;
    if (amount > settings.swap) amount = settings.swap;
    if (amount > budget) {
      log.warn("pool: gas is low and no USDG is free to buy more", { eth: formatEther(v.eth), free: usdg(budget > 0n ? budget : 0n) });
      return;
    }
    const plan = await route.plan(address, amount, rate);
    // The approvals move nothing; the swap is in the journal before it is signed.
    for (const call of plan.calls.slice(0, -1)) await spending({ purpose: "pool" }, async () => confirm(reads, await submit(chains.writer(account), account, call)));
    const entry = authorize({ kind: "swap", agentId: "pool", scope: "gas", client: null, product: null, purpose: `USDG to ETH, at least ${formatEther(plan.minOut)} ETH`, asset: USDG, amount, to: plan.router });
    log.info("pool: buying gas", { usdg: usdg(amount), quoted: formatEther(plan.quoted), least: formatEther(plan.minOut) });
    await send(entry.seq, plan.calls.at(-1)!).catch((error: Error) => log.warn("pool: the swap did not land", { error }));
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
    const safe = await witness.balances([address], "safe");
    const held = safe.token.get(address)! - pendingOut(USDG, safe.block);
    const amount = excessOf({ held: held < v.held ? held : v.held, holds: v.holds }, settings);
    if (amount < SWEEP_MIN || v.eth < POOL_SEND_GAS * fee) return;
    const entry = authorize({ kind: "sweep", agentId: "pool", scope: "revenue", client: null, product: null, purpose: "Above the bond pool's target, to revenue", asset: USDG, amount, to: config.revenueWallet });
    log.info("pool: moving what is above the target to revenue", { amount: usdg(amount), to: config.revenueWallet });
    await send(entry.seq, { to: USDG, data: transfer(config.revenueWallet, amount) }).catch((error: Error) => log.warn("pool: the sweep did not land", { error }));
  }

  /**
   * Takes back from an idle pool agent what it holds in USDG above its floor: a bond the job paid back after a default
   * split, board pay, a bond sent for a job that never started. Only while it has no work under way or waiting for its
   * reviewer and no board allowance standing, so nothing it is about to post or sweep is taken.
   */
  async function takeBack() {
    for (const agent of wallets().live) {
      if (agent.row.kind !== "pool" || agents.rotating(agent.row.agent_id) || returning.has(agent.row.agent_id)) continue;
      if (store.tasks.forAgent(agent.row.agent_id).some((t) => LIVE.includes(t.state) || t.state === "delivered")) continue;
      const book = books(agent.id);
      if (unresolved(book).length) continue;
      const wallet = agent.account.address;
      if (board && (await reads.readContract({ address: USDG, abi: erc20Abi, functionName: "allowance", args: [wallet, boardContract] })) > 0n) continue;
      if (boardWork?.holds(agent.row.agent_id)) continue;
      const seen = await witness.balances([wallet]);
      const balance = seen.token.get(wallet)!;
      const amount = balance - floor - (boardWork?.keeps(agent.row.agent_id) ?? 0n);
      if (amount < RETURN_MIN) continue;
      returning.add(agent.row.agent_id);
      const entry = book.authorize(policy, wallet, { kind: "sweep", agentId: agent.row.agent_id, scope: "pool", client: null, mark: null, product: null, skill: null, purpose: "Back to the bond pool", chainId: config.chainId, asset: USDG, amount, to: address });
      try {
        const onSigned = (hash: Hash, nonce: number) => book.sent(entry.seq, { tx: hash, nonce });
        const receipt = await spending({ purpose: "pool", agentId: agent.row.agent_id }, async () => confirm(reads, await submit(chains.writer(agent.account), agent.account, { to: USDG, data: transfer(address, amount) }, onSigned), { onSigned }));
        book.settle(entry.seq, receipt.transactionHash);
        log.info("pool: took back an agent's surplus", { agent: agent.row.agent_id, amount: usdg(amount) });
      } catch (error) {
        const unknown = error instanceof SendError ? error.code === "unknown" : book.status(entry.seq).status === "sent";
        if (!unknown) book.fail(entry.seq, (error as Error).message.slice(0, 200));
        log.warn("pool: an agent's surplus did not come back", { agent: agent.row.agent_id, error });
      } finally {
        returning.delete(agent.row.agent_id);
      }
    }
  }

  /** Agents' own sends back to the pool that a restart left open. */
  async function settleReturns() {
    for (const agent of wallets().live) {
      if (returning.has(agent.row.agent_id)) continue;
      const book = books(agent.id);
      for (const e of unresolved(book, (p) => p.scope === "pool" && p.kind === "sweep")) {
        await resolve(chains, book, e, agent.account.address).catch((error: Error) => log.warn("pool: a send back to the pool could not be resolved", { agent: agent.row.agent_id, error }));
      }
    }
  }

  /**
   * One pass of the pool's loop: read the pool, resolve what a restart left open, and every few minutes fund the floors
   * it covers, buy gas when it runs low, sweep what is above the target and take back idle agents' surplus.
   */
  async function pass() {
    await refresh();
    await settleOpen();
    await settleReturns();
    if (now() - lastSlow < SLOW_EVERY) return;
    lastSlow = now();
    if (route && (!price || now() - price.readAt > PRICE_EVERY)) {
      price = await route.price().then((p) => ({ ...p, readAt: now() })).catch((error: Error) => (log.warn("pool: no price for network fees", { error }), price));
    }
    const list = await needs();
    await locked(async () => {
      await keepFloors(list);
      const { pooled, funded } = wallets();
      const short = list.filter((n) => n.asset === null && covered(n, pooled, funded)).reduce((sum, n) => sum + BigInt(n.units ?? "0"), 0n);
      await refillGas(short).catch((error: Error) => log.warn("pool: gas could not be bought", { error }));
      await sweep().catch((error: Error) => log.warn("pool: nothing swept this pass", { error }));
    });
    await takeBack();
  }

  /** The floors the pool does not cover, for the Safe's funding batch, with the pool's one seed while it has none. */
  function uncovered(list: Need[]): Need[] {
    const { pooled, funded } = wallets();
    const rest = list.filter((n) => !covered(n, pooled, funded));
    if (journal.entries().length || !snap) return rest;
    const seed = [
      { asset: USDG, token: "USDG", decimals: 6, floor: settings.bondMax, has: snap.held, why: "bond pool: its seed, one bond" },
      { asset: null, token: "ETH", decimals: 18, floor: MIN_GAS * 2n, has: snap.eth, why: "bond pool: its seed of gas" },
    ];
    for (const s of seed) {
      if (s.has >= s.floor) continue;
      const units = s.floor - s.has;
      rest.push({ address, token: s.token, chain: "Robinhood Chain", chainId: config.chainId, asset: s.asset, decimals: s.decimals, floor: s.floor.toString(), units: units.toString(), amount: formatUnits(units, s.decimals), why: s.why });
    }
    return rest;
  }

  /** What needs a person: readers that keep disagreeing, a send that stays open, gas the pool cannot cover. */
  function alerts(): { key: string; detail: string; since: number }[] {
    const list: { key: string; detail: string; since: number }[] = [];
    for (const [key, u] of unmet) if (now() - u.since > STUCK) list.push({ key: `bond_pool:floor:${key}`, detail: u.detail, since: u.since });
    if (disagreeing && now() - disagreeing.since > STUCK) list.push({ key: "bond_pool:readers", detail: `The bond pool has not had two agreeing chain readers since ${new Date(disagreeing.since * 1000).toISOString()}: ${disagreeing.error}`, since: disagreeing.since });
    for (const e of unresolved(journal, (p) => p.at < now() - STUCK)) {
      list.push({ key: `bond_pool:send:${e.seq}`, detail: `The bond pool's ${e.kind} of ${isAddressEqual(e.asset, ETH) ? `${formatEther(BigInt(e.amount))} ETH` : usdg(BigInt(e.amount))} to ${e.to} has had no outcome since ${new Date(e.at * 1000).toISOString()}.`, since: e.at });
    }
    const v = view();
    if (v && fee > 0n && v.eth < ownGas(fee)) list.push({ key: "bond_pool:gas", detail: `The bond pool holds ${formatEther(v.eth)} ETH, under the gas for ${OWN_SENDS} of its own sends, and ${route ? "has no USDG free to buy more" : "no swap route on this chain"}.`, since: snap!.readAt });
    return list;
  }

  /** The pool as an operator reads it: balances, target, what it holds for which hire, and its limits. */
  function status() {
    const v = view();
    const all = holds();
    const lost = journal.payments((e) => e.kind === "topup" && e.scope.startsWith("task:") && e.at > now() - 7 * DAY).filter((e) => e.status === "settled" && store.tasks.get(e.scope.slice(5))?.outcome === "rejected");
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
      lostThisWeek: formatUnits(total(lost), 6),
      limits: { bondMax: formatUnits(settings.bondMax, 6), openBonds: settings.openBonds, dayOut: formatUnits(settings.dayOut, 6), dayEth: formatEther(settings.dayEth), headroom: formatUnits(settings.headroom, 6), swap: formatUnits(settings.swap, 6), clientOpen: settings.clientOpen, clientRejects: settings.clientRejects },
      sweepsTo: config.revenueWallet,
      swaps: route ? "on" : "off",
      holds: all.map((h) => ({ task: h.task, job: store.tasks.get(h.task)?.job_id ?? null, bond: formatUnits(h.bond, 6), state: h.state === "reserved" ? "promised" : "out" })),
    };
  }

  return { address, holds, room, networkFee, topUp, refresh, pass, uncovered, alerts, status, settings, close: () => journal.close() };
}

export type BondPool = ReturnType<typeof bondPool>;
