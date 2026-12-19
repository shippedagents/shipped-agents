import type { DatabaseSync } from "node:sqlite";
import { encodeAbiParameters, encodeFunctionData, erc20Abi, formatEther, formatUnits, parseEther, isAddressEqual, keccak256, parseAbi, parseAbiParameters, parseEventLogs, TransactionNotFoundError, TransactionReceiptNotFoundError, type Address, type Hash, type Hex, type PublicClient, type TransactionReceipt } from "viem";
import type { Agent } from "../agents.ts";
import { gasFee } from "../agents.ts";
import { mayLand, refusedSend, type StepTx } from "../board/settle.ts";
import { readersOf } from "../board/witness.ts";
import { confirm, SendError, sendGas, submit, type Chains } from "../chain.ts";
import type { Config } from "../config.ts";
import { DeskError } from "../errors.ts";
import { poolGasFloor } from "../funding.ts";
import { spending } from "../gas.ts";
import type { Logger } from "../log.ts";
import type { Store } from "../store.ts";
import { BUY_ATTEMPTS, type HoldingPin, type PoolKey } from "./settings.ts";

/**
 * Pinned holdings: an agent named in SA_PINNED_HOLDINGS buys its one token once, with ETH from its own wallet, through
 * the route the setting fixes, and holds it until the setting's time. The operator starts the buy; nothing else does.
 * The quote is read from the pinned pool on two chain readers that agree at one block, the ETH in never passes the cap,
 * the gas the agent keeps for its work stays in the wallet, and every attempt is journalled before it is signed, so a
 * buy that may still land is never sent again. Nothing here sells, approves or moves the token. While an agent is
 * pinned its wallet is not rotated and the agent is not retired, and a balance below what it bought raises an alert.
 */

const SCHEMA = `
create table if not exists pinned_holdings (
  agent_id text primary key,
  wallet text not null,
  token text not null,
  state text not null check (state in ('buying', 'held', 'done')),
  attempts text not null default '[]',
  hold_until integer not null,
  bought text, decimals integer, tx text, block integer, bought_at integer,
  done_at integer, done_reason text
);
`;

type State = "buying" | "held" | "done";

interface Row {
  agent_id: string;
  wallet: string;
  token: string;
  state: State;
  attempts: string;
  hold_until: number;
  bought: string | null;
  decimals: number | null;
  tx: string | null;
  block: number | null;
  bought_at: number | null;
  done_at: number | null;
  done_reason: string | null;
}

/** One buy, journalled before it is signed: what it was for, then the hash and nonce it was signed with. */
export interface Attempt extends StepTx {
  operation: "buy";
  quote: string;
  minOut: string;
  gas: string;
  gasPrice: string;
  block: string;
  deadline: number;
  /** Mined and reverted, as chain readers on two hosts agree: set with `settled`. */
  reverted?: true;
  /** No reader has it and its nonce moved on or was never taken: it cannot land. */
  lost?: true;
  /**
   * What chain readers on two hosts agree on: it reverted, so only its gas was spent, or it is gone, known to neither
   * and its nonce taken by another transaction. Until then the desk-wide cap counts it in full.
   */
  settled?: "reverted" | "gone";
}

/** What an attempt counts toward the desk-wide cap: in full until two readers settle it. */
const costOf = (a: Attempt) => (a.settled === "gone" ? 0n : BigInt(a.gas) * BigInt(a.gasPrice) + (a.settled === "reverted" ? 0n : BigInt(a.wei)));

/** What every attempt that reached a signature has spent or may still spend, together. */
export const spentOf = (attempts: readonly Attempt[]) => attempts.reduce((sum, a) => (a.hash ? sum + costOf(a) : sum), 0n);

/** Sends that went out and did not hold the token: a buy that reverted or was refused may be tried again, up to this many. */
export const MAX_ATTEMPTS = BUY_ATTEMPTS;
/** How long after the block it was quoted at the router still takes the buy. */
export const DEADLINE = 300;
/** How far a reader's newest block may be from the desk's clock before it counts as behind. */
const CURRENT = 120;
/** How long a buy may wait for its receipt in one call. Its fee is fixed: the desk never reprices it. */
const RECEIPT_WAIT = 180_000;

const V4_SWAP = "0x10";
/** Uniswap v4's SWAP_EXACT_IN_SINGLE (0x06), SETTLE_ALL (0x0c) and TAKE_ALL (0x0f): pay ETH in, take the token to the sender. */
const ACTIONS = "0x060c0f";
const ROUTER_ABI = parseAbi(["function execute(bytes commands, bytes[] inputs, uint256 deadline) payable"]);
const POOL_KEY = { type: "tuple", components: [{ name: "currency0", type: "address" }, { name: "currency1", type: "address" }, { name: "fee", type: "uint24" }, { name: "tickSpacing", type: "int24" }, { name: "hooks", type: "address" }] } as const;
/** IV4Router.ExactInputSingleParams as Universal Router 2.1 takes it, with its per-hop price floor left at zero. */
const EXACT_IN_SINGLE = [{ type: "tuple", components: [{ name: "poolKey", ...POOL_KEY }, { name: "zeroForOne", type: "bool" }, { name: "amountIn", type: "uint128" }, { name: "amountOutMinimum", type: "uint128" }, { name: "minHopPriceX36", type: "uint256" }, { name: "hookData", type: "bytes" }] }] as const;
const QUOTER_ABI = [{ type: "function", name: "quoteExactInputSingle", stateMutability: "nonpayable", inputs: [{ name: "params", type: "tuple", components: [{ name: "poolKey", ...POOL_KEY }, { name: "zeroForOne", type: "bool" }, { name: "exactAmount", type: "uint128" }, { name: "hookData", type: "bytes" }] }], outputs: [{ name: "amountOut", type: "uint256" }, { name: "gasEstimate", type: "uint256" }] }] as const;
const DECIMALS = parseAbi(["function decimals() view returns (uint8)"]);

/** The router call that buys the token with exactly `amountIn` of ETH, for at least `minOut`, sent to the caller. */
export function buyCalldata(pool: PoolKey, amountIn: bigint, minOut: bigint, deadline: bigint): Hex {
  const swap = encodeAbiParameters(EXACT_IN_SINGLE, [{ poolKey: pool, zeroForOne: true, amountIn, amountOutMinimum: minOut, minHopPriceX36: 0n, hookData: "0x" }]);
  const settle = encodeAbiParameters(parseAbiParameters("address, uint256"), [pool.currency0, amountIn]);
  const take = encodeAbiParameters(parseAbiParameters("address, uint256"), [pool.currency1, minOut]);
  const input = encodeAbiParameters(parseAbiParameters("bytes, bytes[]"), [ACTIONS, [swap, settle, take]]);
  return encodeFunctionData({ abi: ROUTER_ABI, functionName: "execute", args: [V4_SWAP, [input], deadline] });
}

/** The least the buy takes: the quote less the slippage, rounded down. */
export const minOutOf = (quote: bigint, slippageBps: number) => (quote * BigInt(10_000 - slippageBps)) / 10_000n;
/** The gas limit for an estimate: half again, and at least 120,000 more, since the pool's hook can do more work when it lands. */
export const gasWithMargin = (estimate: bigint) => estimate + (estimate / 2n > 120_000n ? estimate / 2n : 120_000n);

/**
 * What the wallet could buy with and what it still needs: the ETH in, `maxIn` or what the wallet holds past the buy's gas
 * and the gas it keeps for its work, whichever is less, and `short`, what it needs to buy with `maxIn`.
 */
export function spendOf({ balance, maxIn, gasCost, keep }: { balance: bigint; maxIn: bigint; gasCost: bigint; keep: bigint }) {
  const free = balance - gasCost - keep;
  const amountIn = free <= 0n ? 0n : free < maxIn ? free : maxIn;
  const need = maxIn + gasCost + keep;
  return { amountIn, short: need > balance ? need - balance : 0n };
}

/** The step a buy is sized in: 0.00001 ETH. */
export const SIZE_STEP = 10_000_000_000_000n;

/**
 * The least ETH in, a whole number of SIZE_STEP within the cap, whose least take after slippage reaches `need`, found
 * by halving on the pool's own quotes; the cap when even it falls short, which the plan then refuses.
 */
export async function sizeTo(need: bigint, pin: Pick<HoldingPin, "maxIn" | "slippageBps">, quoteOf: (amount: bigint) => Promise<bigint>): Promise<bigint> {
  const top = (pin.maxIn + SIZE_STEP - 1n) / SIZE_STEP;
  const reaches = async (steps: bigint) => minOutOf(await quoteOf(steps * SIZE_STEP < pin.maxIn ? steps * SIZE_STEP : pin.maxIn), pin.slippageBps) >= need;
  if (need === 0n || !(await reaches(top))) return need === 0n ? SIZE_STEP : pin.maxIn;
  let [low, high] = [0n, top];
  while (high - low > 1n) {
    const mid = (low + high) / 2n;
    if (await reaches(mid)) high = mid;
    else low = mid;
  }
  return high * SIZE_STEP < pin.maxIn ? high * SIZE_STEP : pin.maxIn;
}

const json = (value: unknown) => JSON.stringify(value, (_, v) => (typeof v === "bigint" ? v.toString() : v));
const iso = (t: number) => new Date(t * 1000).toISOString().replace(/\.\d{3}Z$/, "Z");

/**
 * Reads `read` on every reader at one block, the second-newest of their current heads unless `at` names one, and
 * returns it once at least two readers answered alike. Readers on one host are one reader.
 */
export async function agreed<T>(readers: readonly PublicClient[], chainId: number, now: number, read: (reads: PublicClient, block: bigint) => Promise<T>, at?: bigint): Promise<{ block: bigint; value: T }> {
  if (readers.length < 2) throw new DeskError(409, "two_readers", "A pinned buy reads the pool on chain readers on two hosts. Give the desk a second RPC host for the chain.");
  let block = at;
  if (block === undefined) {
    const heads = (await Promise.allSettled(readers.map(async (reads) => {
      const [id, head] = await Promise.all([reads.getChainId(), reads.getBlock({ blockTag: "latest" })]);
      if (id !== chainId || head.number === null || Math.abs(now - Number(head.timestamp)) > CURRENT) throw new Error("behind");
      return head.number;
    }))).flatMap((r) => (r.status === "fulfilled" ? [r.value] : []));
    if (heads.length < 2) throw new DeskError(409, "two_readers", "Two current chain readers are needed for a pinned buy, and fewer answered. Try again shortly.");
    block = heads.sort((a, b) => (a > b ? -1 : a < b ? 1 : 0))[1]!;
  }
  const answers = (await Promise.allSettled(readers.map((reads) => read(reads, block)))).flatMap((r) => (r.status === "fulfilled" ? [r.value] : []));
  if (answers.length < 2 || !answers.every((a) => json(a) === json(answers[0]))) throw new DeskError(409, "readers_disagree", `The chain readers do not agree at block ${block}. Nothing was sent. Try again shortly.`);
  return { block, value: answers[0]! };
}

/** Transfers of `token` to `wallet` in a receipt. */
export const receivedIn = (receipt: Pick<TransactionReceipt, "logs">, token: Address, wallet: Address) =>
  parseEventLogs({ abi: erc20Abi, eventName: "Transfer", logs: receipt.logs }).filter((l) => isAddressEqual(l.address, token) && isAddressEqual(l.args.to, wallet)).reduce((sum, l) => sum + l.args.value, 0n);

export interface HoldingView {
  agentId: string;
  wallet: Address;
  token: Address;
  /** pinned: named and not bought; buying: a buy is journalled; held: bought and kept; done: the operator marked it done. */
  state: "pinned" | State;
  holdUntil: number;
  holdUntilAt: string;
  bought: string | null;
  decimals: number | null;
  tx: string | null;
  boughtAt: number | null;
  /** The token the wallet held at the last check, and when; null before the first. */
  balance: string | null;
  checkedAt: number | null;
  doneAt: number | null;
  doneReason: string | null;
}

export type HoldingAlert = { kind: "holding_short" | "holding_open"; key: string; detail: string; since: number };

/** Whether a desk has kept pinned holdings, so a desk without the setting reads nothing and makes nothing. */
const hasTable = (db: DatabaseSync) => db.prepare("select 1 from sqlite_master where type = 'table' and name = 'pinned_holdings'").get() !== undefined;

export function openPinnedHoldings({ config, store, chains, log, readers = () => readersOf(chains.urls), now = () => Math.floor(Date.now() / 1000), receiptWait = RECEIPT_WAIT }: { config: Config; store: Pick<Store, "db" | "tx" | "agents">; chains: Pick<Chains, "reads" | "writer" | "urls">; log: Logger; readers?: () => PublicClient[]; now?: () => number; receiptWait?: number }) {
  const pins = config.pinnedHoldings;
  if (pins.length) store.db.exec(SCHEMA);
  const on = () => pins.length > 0 || hasTable(store.db);
  const pinOf = (agentId: string) => pins.find((p) => p.agentId === agentId) ?? null;
  const rowOf = (agentId: string) => (on() ? (store.db.prepare("select * from pinned_holdings where agent_id = ?").get(agentId) as Row | undefined) ?? null : null);
  const rows = () => (on() ? (store.db.prepare("select * from pinned_holdings order by agent_id").all() as unknown as Row[]) : []);
  const attemptsOf = (row: Row | null) => (row ? (JSON.parse(row.attempts) as Attempt[]) : []);
  let busy: string | null = null;
  const checked = new Map<string, { balance: bigint; at: number }>();
  const opened = new Map<string, number>();

  /** Journals the attempts of a holding being bought; false once it is no longer being bought, as after it was marked done. */
  function save(pin: HoldingPin, attempts: Attempt[]) {
    return Number(store.db.prepare(`insert into pinned_holdings (agent_id, wallet, token, state, attempts, hold_until) values (?, ?, ?, 'buying', ?, ?)
      on conflict (agent_id) do update set attempts = excluded.attempts where pinned_holdings.state = 'buying'`).run(pin.agentId, pin.wallet, pin.token, JSON.stringify(attempts), pin.holdUntil).changes) === 1;
  }

  /** Why an agent's wallet and standing must stay as they are, or null: it is pinned and not done, or it holds a buy. */
  function holds(agentId: string): string | null {
    const row = rowOf(agentId);
    if (row?.state === "done") return null;
    if (row?.state === "held") return `Agent ${agentId} holds a pinned token until ${iso(row.hold_until)}. Its wallet stays as it is until then and the holding is marked done.`;
    if (row?.state === "buying" || pinOf(agentId)) return `Agent ${agentId} is pinned to buy and hold a token with its own wallet (SA_PINNED_HOLDINGS). Its wallet stays as it is until the holding is marked done.`;
    return null;
  }

  function view(agentId: string): HoldingView {
    const pin = pinOf(agentId);
    const row = rowOf(agentId);
    const seen = checked.get(agentId);
    const holdUntil = row?.hold_until ?? pin!.holdUntil;
    return {
      agentId,
      wallet: (row?.wallet ?? pin!.wallet) as Address,
      token: (row?.token ?? pin!.token) as Address,
      state: row?.state ?? "pinned",
      holdUntil,
      holdUntilAt: iso(holdUntil),
      bought: row?.bought ?? null,
      decimals: row?.decimals ?? null,
      tx: row?.tx ?? null,
      boughtAt: row?.bought_at ?? null,
      balance: seen ? seen.balance.toString() : null,
      checkedAt: seen?.at ?? null,
      doneAt: row?.done_at ?? null,
      doneReason: row?.done_reason ?? null,
    };
  }

  const ids = () => [...new Set([...pins.map((p) => p.agentId), ...rows().map((r) => r.agent_id)])];

  function agentOf(agent: Agent | null, agentId: string): { pin: HoldingPin; agent: Agent } {
    const pin = pinOf(agentId);
    if (!pin) throw new DeskError(404, "not_pinned", `Agent ${agentId} has no pinned holding: SA_PINNED_HOLDINGS does not name it.`);
    if (!agent) throw new DeskError(404, "not_found", "No agent has that id.");
    if (agent.row.kind !== "pool" || agent.row.status === "retired") throw new DeskError(409, "not_pool", "Only a pool agent that is not retired holds a pinned token.");
    if (!isAddressEqual(agent.account.address, pin.wallet) || !isAddressEqual(agent.row.wallet as Address, pin.wallet)) throw new DeskError(409, "wrong_wallet", `Agent ${agentId}'s wallet is ${agent.account.address}, not the ${pin.wallet} SA_PINNED_HOLDINGS names. Nothing was sent.`);
    if (pin.chainId !== config.chainId) throw new DeskError(409, "wrong_chain", `The holding is pinned to chain ${pin.chainId}, and the desk runs on ${config.chainId}.`);
    return { pin, agent };
  }

  /** A transaction's receipt once a later block holds it, or null while no node shows one. */
  async function receiptOf(hash: Hash) {
    const found = await chains.reads.getTransactionReceipt({ hash }).catch((error: unknown) => {
      if (error instanceof TransactionReceiptNotFoundError) return null;
      throw error;
    });
    if (!found || found.transactionHash !== hash) return null;
    return (await chains.reads.getBlockNumber({ cacheTime: 0 })) > found.blockNumber ? found : null;
  }

  /** Where a sent buy stands on every reader: one that any of them still holds, or whose nonce any has not passed, may land. */
  const standingOf = (wallet: Address) => async (hash: Hash, nonce?: number): Promise<"held" | "passed" | "free"> => {
    const views = await Promise.all([chains.reads, ...readers()].map(async (reads) => {
      const [mined, pending, known] = await Promise.all([
        reads.getTransactionCount({ address: wallet, blockTag: "latest" }),
        reads.getTransactionCount({ address: wallet, blockTag: "pending" }),
        reads.getTransaction({ hash }).then(() => true, (error: unknown) => {
          if (error instanceof TransactionNotFoundError) return false;
          throw error;
        }),
      ]);
      return { mined, pending, known };
    }));
    if (views.some((v) => v.known)) return "held";
    if (nonce === undefined) return "free";
    if (views.every((v) => v.mined > nonce)) return "passed";
    return views.every((v) => v.pending <= nonce) ? "free" : "held";
  };

  /**
   * A version of the attempt at its nonce that landed under another hash, as the gas book of the desk's own sends
   * records it: a buy no one but the desk may reprice is still found once another version of it took the nonce.
   */
  async function landedVersion(pin: HoldingPin, attempt: Attempt) {
    if (attempt.nonce === undefined || !store.db.prepare("select 1 from sqlite_master where type = 'table' and name = 'gas'").get()) return null;
    const versions = store.db.prepare("select tx from gas where chain_id = ? and lower(wallet) = lower(?) and nonce = ? and tx != lower(?)").all(config.chainId, pin.wallet, attempt.nonce, attempt.hash ?? "") as { tx: Hash }[];
    for (const { tx } of versions) {
      const receipt = await receiptOf(tx);
      if (receipt?.status === "success" && receipt.to !== null && isAddressEqual(receipt.to, pin.route.router)) return receipt;
    }
    return null;
  }

  /** Records the buy that landed: the token it took, from its own receipt. */
  async function finish(pin: HoldingPin, attempt: Attempt, receipt: TransactionReceipt) {
    const received = receivedIn(receipt, pin.token, pin.wallet);
    const decimals = await chains.reads.readContract({ address: pin.token, abi: DECIMALS, functionName: "decimals" }).catch(() => null);
    store.db.prepare("update pinned_holdings set state = 'held', bought = ?, decimals = ?, tx = ?, block = ?, bought_at = ? where agent_id = ? and state = 'buying'").run(received.toString(), decimals, receipt.transactionHash, Number(receipt.blockNumber), now(), pin.agentId);
    log.info("pinned: holding bought", { agent: pin.agentId, token: pin.token, received: received.toString(), minOut: attempt.minOut, tx: receipt.transactionHash });
    checked.set(pin.agentId, { balance: received, at: now() });
    return { ...view(pin.agentId), sent: true as const, minOut: attempt.minOut, paid: formatEther(BigInt(attempt.wei)) };
  }

  /** What every pinned buy of the desk has spent or may still spend: the ETH in and the gas of each that went out. */
  function spentAll() {
    return spentOf(rows().flatMap((r) => attemptsOf(r)));
  }

  /** What two chain readers on different hosts agree on, or null when fewer than two answer alike. */
  async function twoAgree<T>(read: (reads: PublicClient) => Promise<T>): Promise<T | null> {
    const answers = (await Promise.allSettled(readers().map(read))).flatMap((r) => (r.status === "fulfilled" ? [r.value] : []));
    return answers.length >= 2 && answers.every((a) => json(a) === json(answers[0])) ? answers[0]! : null;
  }

  /** Whether two readers agree the transaction was mined and reverted, in the same block. */
  const revertedOnTwo = async (hash: Hash) => (await twoAgree(async (reads) => {
    const r = await reads.getTransactionReceipt({ hash });
    return { status: r.status, block: r.blockHash };
  }))?.status === "reverted";

  /** Whether two readers agree the attempt is gone: neither knows it, and another transaction took its nonce. */
  const goneOnTwo = async (wallet: Address, attempt: Attempt) => attempt.nonce !== undefined && (await twoAgree(async (reads) => {
    const [known, mined] = await Promise.all([
      reads.getTransaction({ hash: attempt.hash! }).then(() => true, (error: unknown) => {
        if (error instanceof TransactionNotFoundError) return false;
        throw error;
      }),
      reads.getTransactionCount({ address: wallet, blockTag: "latest" }),
    ]);
    return { known, passed: mined > attempt.nonce! };
  }).then((agreed) => agreed?.known === false && agreed.passed));

  /** Settles, on two readers, every failed attempt of the desk's that still counts in full. */
  async function settleAll() {
    for (const row of rows()) {
      const attempts = attemptsOf(row);
      let changed = false;
      for (const a of attempts) {
        if (!a.hash || a.settled || !(a.reverted || a.refused || a.lost)) continue;
        if (a.reverted ? await revertedOnTwo(a.hash) : await goneOnTwo(row.wallet as Address, a)) {
          a.settled = a.reverted ? "reverted" : "gone";
          changed = true;
        }
      }
      if (changed) store.db.prepare("update pinned_holdings set attempts = ? where agent_id = ? and attempts = ?").run(JSON.stringify(attempts), row.agent_id, row.attempts);
    }
  }

  /** The newest block a pinned buy of the desk landed in: a quote from before it does not price the pool as it is. */
  const lastBought = () => rows().reduce((most, r) => (r.block !== null && r.block > most ? r.block : most), 0);

  /** Another agent's pinned buy that has no outcome yet: no quote prices the pool while it may still land. */
  const openElsewhere = (agentId: string) => rows().find((r) => r.agent_id !== agentId && r.state === "buying" && attemptsOf(r).some((a) => a.hash && !a.refused && !a.reverted && !a.lost));

  /**
   * The buy as it would go now, for `asked` ETH in or, without it, the least ETH in, in steps of SIZE_STEP and within
   * the cap, whose least take reaches the holding's floor: the agreed reads, the quote, the gas and what the wallet
   * keeps. Sends nothing.
   */
  async function plan(pin: HoldingPin, asked: bigint | null) {
    const { router, quoter, pool } = pin.route;
    const list = readers();
    const at = now();
    const { block, value: snap } = await agreed(list, config.chainId, at, async (reads, blockNumber) => {
      const [head, chainId, codes, eth, held, decimals, nonce] = await Promise.all([
        reads.getBlock({ blockNumber }),
        reads.getChainId(),
        Promise.all([router, quoter, pin.token].map((address) => reads.getCode({ address, blockNumber }))),
        reads.getBalance({ address: pin.wallet, blockNumber }),
        reads.readContract({ address: pin.token, abi: erc20Abi, functionName: "balanceOf", args: [pin.wallet], blockNumber }),
        reads.readContract({ address: pin.token, abi: DECIMALS, functionName: "decimals", blockNumber }),
        reads.getTransactionCount({ address: pin.wallet, blockNumber }),
      ]);
      return { hash: head.hash, timestamp: head.timestamp, chainId, codes: codes.map((c) => (c && c !== "0x" ? keccak256(c) : null)), eth, held, decimals, nonce };
    });
    if (snap.chainId !== config.chainId) throw new DeskError(409, "wrong_chain", `The chain readers answer for chain ${snap.chainId}, not ${config.chainId}.`);
    if (snap.codes.some((c) => c === null)) throw new DeskError(409, "no_contract", "The router, the quoter or the token has no code on this chain. Nothing was sent.");
    const [price, fee, latest, pending] = await Promise.all([chains.reads.getGasPrice(), gasFee(chains.reads), chains.reads.getTransactionCount({ address: pin.wallet, blockTag: "latest" }), chains.reads.getTransactionCount({ address: pin.wallet, blockTag: "pending" })]);
    if (price <= 0n || fee <= 0n) throw new DeskError(409, "no_gas_price", "The chain gave no gas price. Nothing was sent.");
    // The router takes the buy no later than the holding's own time, so none lands after it.
    const deadline = snap.timestamp + BigInt(DEADLINE) < BigInt(pin.holdUntil) ? snap.timestamp + BigInt(DEADLINE) : BigInt(pin.holdUntil);
    const estimate = await chains.reads.estimateGas({ account: pin.wallet, to: router, value: pin.maxIn, data: buyCalldata(pool, pin.maxIn, 0n, deadline), blockNumber: block, stateOverride: [{ address: pin.wallet, balance: pin.maxIn + 10n ** 18n }] }).catch((error: unknown) => {
      throw new DeskError(409, "route_refused", `The pinned route refused the buy in a simulation: ${(error as { shortMessage?: string }).shortMessage ?? (error as Error).message}`.slice(0, 400));
    });
    const gas = gasWithMargin(estimate);
    const gasPrice = sendGas(price);
    const gasCost = gas * gasPrice;
    const keep = poolGasFloor(config, fee);
    // Each quote is this agent's own, read on both readers at the plan's one block.
    const quoteOf = async (amount: bigint) => (await agreed(list, config.chainId, at, async (reads, blockNumber) => (await reads.simulateContract({ address: quoter, abi: QUOTER_ABI, functionName: "quoteExactInputSingle", args: [{ poolKey: pool, zeroForOne: true, exactAmount: amount, hookData: "0x" }], blockNumber })).result[0], block)).value;
    const need = pin.minHold > snap.held ? pin.minHold - snap.held : 0n;
    const amountIn = asked ?? (await sizeTo(need, pin, quoteOf));
    const quote = amountIn > 0n && amountIn <= pin.maxIn ? await quoteOf(amountIn) : 0n;
    const minOut = minOutOf(quote, pin.slippageBps);
    const { short } = spendOf({ balance: snap.eth, maxIn: amountIn, gasCost, keep });
    const spent = spentAll();
    const other = openElsewhere(pin.agentId);
    const units = (n: bigint) => formatUnits(n, snap.decimals);
    // A buy that landed unrecorded, as after a restore from an older backup, shows as the token in the wallet: a share of
    // a buy's worth refuses a second one. Less is left alone, so a stray transfer of a little cannot stop the buy.
    const why =
      amountIn > pin.maxIn ? `${formatEther(amountIn)} ETH is over the ${formatEther(pin.maxIn)} ETH cap. Nothing was sent.`
      : amountIn <= 0n ? "Name more than 0 ETH. Nothing was sent."
      : gasCost > pin.maxGas ? `The buy's gas would cost up to ${formatEther(gasCost)} ETH, over the ${formatEther(pin.maxGas)} ETH the setting allows. Try again when gas is cheaper.`
      : snap.held * 100n >= quote && snap.held > 0n ? `The wallet already holds ${units(snap.held)} of the token, and no buy of the desk's is recorded. Find where it came from before buying.`
      : Number(snap.timestamp) + 60 >= pin.holdUntil ? `The chain's clock is within a minute of the holding's time, ${iso(pin.holdUntil)}. Nothing is bought.`
      : pending > latest ? `The wallet has a transaction waiting at nonce ${latest}. Run this again once it lands.`
      : other ? `Agent ${other.agent_id}'s pinned buy has no outcome yet, and the pool may still move with it. Run ops holding buy ${other.agent_id} to read it first.`
      : block < BigInt(lastBought()) ? `This quote is from block ${block}, before the last pinned buy landed in block ${lastBought()}. Run it again for a quote after it.`
      : spent + amountIn + gasCost > config.pinnedHoldingsCap! ? `Every pinned buy may spend ${formatEther(config.pinnedHoldingsCap!)} ETH together, gas and failed buys included. ${formatEther(spent)} ETH is spent or may still be, and this buy could take ${formatEther(amountIn + gasCost)} more. Nothing was sent.`
      : quote === 0n || minOut === 0n ? "The pool quotes nothing for this amount. Nothing was sent."
      : snap.held + minOut < pin.minHold ? `For ${formatEther(amountIn)} ETH the buy takes at least ${units(minOut)}, which leaves the wallet under its floor of ${units(pin.minHold)}. ${asked === null ? "The cap does not reach it at this price." : "Ask for more, within the cap."}`
      : short > 0n ? `The wallet holds ${formatEther(snap.eth)} ETH, and this buy takes ${formatEther(amountIn)} ETH, its gas and the ${formatEther(keep)} ETH the wallet keeps for its work. Send it ${formatEther(short)} ETH.`
      : null;
    return { block, snap, deadline, gas, gasPrice, gasCost, keep, amountIn, short, quote, minOut, spent, why };
  }

  /**
   * The operator's buy. Without `send` it says what would happen, for `input` ETH in or sized to the holding's floor;
   * with `send`, it buys once for exactly that much ETH, if the fresh quote still takes the wallet to its floor within
   * every cap. An earlier buy that landed or may still land answers first. One buy of the desk's runs at a time.
   */
  async function buy(agent: Agent | null, agentId: string, { send, input }: { send?: string; input?: string } = {}) {
    const { pin } = agentOf(agent, agentId);
    if (busy !== null) throw new DeskError(409, "busy", `A pinned buy for agent ${busy} is under way. Wait for it, then run the dry run again.`);
    busy = agentId;
    try {
      // Settled first, so the attempts read below carry what two readers agree on.
      await settleAll();
      const row = rowOf(agentId);
      if (row?.state === "held" || row?.state === "done") return { ...view(agentId), sent: false as const, note: row.state === "held" ? "The holding is bought. Nothing more is bought." : "The holding is done. Nothing more is bought." };
      const attempts = attemptsOf(row);
      const persist = () => save(pin, attempts);
      for (const attempt of attempts) {
        if (!attempt.hash || attempt.refused || attempt.reverted || attempt.lost) continue;
        const receipt = await receiptOf(attempt.hash);
        if (receipt?.status === "success") return finish(pin, attempt, receipt);
        if (receipt?.status === "reverted") {
          // One reader's word is not enough to send another buy.
          if (!(await revertedOnTwo(attempt.hash))) {
            if (send !== undefined) throw new DeskError(409, "buy_pending", `The chain readers do not yet agree that the buy ${attempt.hash} reverted, so no other is sent. Run ops holding buy ${agentId} again to read where it stands.`);
            return { ...view(agentId), sent: false as const, pending: attempt.hash, note: "The chain readers do not yet agree this buy reverted. Run this again to read where it stands; no other is sent until they do." };
          }
          Object.assign(attempt, { reverted: true, settled: "reverted" });
          persist();
          continue;
        }
        if (await mayLand(attempt, { standing: standingOf(pin.wallet) }, now())) {
          if (send !== undefined) throw new DeskError(409, "buy_pending", `The buy sent in ${attempt.hash} may still land, so no other is sent. Run ops holding buy ${agentId} again to read where it stands.`);
          return { ...view(agentId), sent: false as const, pending: attempt.hash, note: "A buy is on its way. Run this again to read where it stands; no other is sent while it may land." };
        }
        const other = await landedVersion(pin, attempt);
        if (other) return finish(pin, attempt, other);
        attempt.lost = true;
        persist();
      }
      if (attempts.filter((a) => a.hash && !a.refused).length >= MAX_ATTEMPTS) throw new DeskError(409, "buy_attempts", `${MAX_ATTEMPTS} buys went out and none holds the token. Nothing more is sent. Read the attempts in ops holdings.`);
      if (now() >= pin.holdUntil) throw new DeskError(409, "hold_passed", `The holding's time, ${iso(pin.holdUntil)}, has passed. Nothing is bought.`);
      const asked = send ?? input;
      const p = await plan(pin, asked === undefined ? null : parseEther(asked));
      const shown = {
        ...view(agentId),
        router: pin.route.router,
        poolId: pin.route.poolId,
        block: p.block.toString(),
        balance: formatEther(p.snap.eth),
        maxIn: formatEther(pin.maxIn),
        amountIn: formatEther(p.amountIn),
        sized: asked === undefined,
        short: formatEther(p.short),
        keep: formatEther(p.keep),
        gasLimit: p.gas.toString(),
        gasPrice: p.gasPrice.toString(),
        gasCost: formatEther(p.gasCost),
        maxGas: formatEther(pin.maxGas),
        quote: formatUnits(p.quote, p.snap.decimals),
        minOut: formatUnits(p.minOut, p.snap.decimals),
        minHold: formatUnits(pin.minHold, p.snap.decimals),
        slippageBps: pin.slippageBps,
        spentAll: formatEther(p.spent),
        capAll: formatEther(config.pinnedHoldingsCap!),
        ready: p.why === null,
        why: p.why,
      };
      if (send === undefined) return { ...shown, sent: false as const, tx: null };
      if (p.why) throw new DeskError(409, "not_ready", p.why);
      const tx = { to: pin.route.router, value: p.amountIn, data: buyCalldata(pin.route.pool, p.amountIn, p.minOut, p.deadline), gas: p.gas, gasPrice: p.gasPrice, type: "legacy" as const };
      const check = await chains.reads.estimateGas({ account: pin.wallet, to: tx.to, value: tx.value, data: tx.data }).catch((error: unknown) => {
        throw new DeskError(409, "route_refused", `The buy would not go through now: ${(error as { shortMessage?: string }).shortMessage ?? (error as Error).message}`.slice(0, 400));
      });
      if (check > p.gas) throw new DeskError(409, "changed", "The buy needs more gas than the plan allows. Run it again without --send to see it.");
      const attempt: Attempt = { operation: "buy", wei: p.amountIn.toString(), quote: p.quote.toString(), minOut: p.minOut.toString(), gas: p.gas.toString(), gasPrice: p.gasPrice.toString(), block: p.block.toString(), deadline: Number(p.deadline), at: now() };
      attempts.push(attempt);
      if (!persist()) throw new DeskError(409, "already_done", `Agent ${agentId}'s holding was marked done while the buy was planned. Nothing was sent.`);
      log.warn("pinned: buying a holding", { agent: agentId, token: pin.token, amountIn: shown.amountIn, minOut: attempt.minOut, spentAll: shown.spentAll });
      let hash: Hash;
      try {
        hash = await spending({ purpose: "holding", agentId }, () => submit(chains.writer(agent!.account), agent!.account, tx, (signed, nonce) => {
          Object.assign(attempt, { hash: signed, nonce, at: now() });
          // Runs before the broadcast: a holding no longer being bought sends nothing.
          if (!persist()) throw new DeskError(409, "already_done", `Agent ${agentId}'s holding was marked done while the buy was signed. Nothing was sent.`);
        }));
      } catch (error) {
        if (refusedSend(error, attempt)) persist();
        throw new DeskError(502, "buy_not_sent", `${(error as Error).message.slice(0, 300)} Run ops holding buy ${agentId} to read where it stands before anything else.`);
      }
      let receipt: TransactionReceipt;
      try {
        receipt = await confirm(chains.reads, hash, { timeout: receiptWait, stuckAfter: receiptWait * 2 });
      } catch (error) {
        if (error instanceof SendError && error.code === "reverted" && (await revertedOnTwo(hash))) {
          Object.assign(attempt, { reverted: true, settled: "reverted" });
          persist();
          throw new DeskError(502, "buy_reverted", `The buy ${hash} was mined and reverted: only its gas was spent. Run the dry run again before another.`);
        }
        throw new DeskError(502, "buy_unconfirmed", `The buy ${hash} was sent and its receipt has not come. Run ops holding buy ${agentId} again to read where it stands; no other is sent while it may land.`);
      }
      return finish(pin, attempt, receipt);
    } finally {
      busy = null;
    }
  }

  /** The operator marks a holding done once its time has passed on the desk's clock and the chain's. Nothing is sold or moved. */
  async function done(agentId: string, reason: string) {
    const pin = pinOf(agentId);
    const row = rowOf(agentId);
    if (!pin && !row) throw new DeskError(404, "not_pinned", `Agent ${agentId} has no pinned holding.`);
    if (row?.state === "done") throw new DeskError(409, "already_done", `Agent ${agentId}'s holding was marked done at ${iso(row.done_at!)}.`);
    if (busy === agentId) throw new DeskError(409, "busy", "A pinned buy for this agent is under way. Wait for it, then mark the holding done.");
    const attempts = attemptsOf(row);
    if (attempts.some((a) => a.hash && !a.refused && !a.reverted && !a.lost) && row?.state !== "held") throw new DeskError(409, "buy_pending", `A buy for agent ${agentId} has no outcome yet. Run ops holding buy ${agentId} to read where it stands first.`);
    const lost = attempts.filter((a) => a.lost);
    if (row?.state !== "held" && lost.length) {
      const held = await chains.reads.readContract({ address: row!.token as Address, abi: erc20Abi, functionName: "balanceOf", args: [row!.wallet as Address] });
      if (lost.some((a) => held * 100n >= BigInt(a.quote))) throw new DeskError(409, "holding_unrecorded", `Agent ${agentId}'s wallet holds the token although no buy of the desk's is recorded as landed. Find the transaction that bought it before marking the holding done.`);
    }
    if (row?.state === "held") {
      const head = await chains.reads.getBlock({ blockTag: "latest" });
      const until = row.hold_until;
      if (now() < until || Number(head.timestamp) < until) throw new DeskError(409, "holding_until", `Agent ${agentId} holds its token until ${iso(until)}. It can be marked done only after that, on the desk's clock and the chain's.`);
    }
    // A buy may have started while the chain was read: the holding is marked done only as it was read, and never then.
    const current = rowOf(agentId);
    if (busy === agentId || current?.state !== row?.state || current?.attempts !== row?.attempts) throw new DeskError(409, "busy", "The holding changed while it was checked. Run it again.");
    const at = now();
    const marked = pin && !row
      ? store.db.prepare("insert into pinned_holdings (agent_id, wallet, token, state, hold_until, done_at, done_reason) values (?, ?, ?, 'done', ?, ?, ?) on conflict (agent_id) do nothing").run(agentId, pin.wallet, pin.token, pin.holdUntil, at, reason)
      : store.db.prepare("update pinned_holdings set state = 'done', done_at = ?, done_reason = ? where agent_id = ? and state = ? and attempts = ?").run(at, reason, agentId, row!.state, row!.attempts);
    if (Number(marked.changes) !== 1) throw new DeskError(409, "busy", "The holding changed while it was checked. Run it again.");
    log.warn("pinned: holding marked done", { agent: agentId, reason });
    return view(agentId);
  }

  /** Reads what each held holding's wallet holds now, and what needs a person: a balance under what it bought, or a buy left without an outcome. */
  async function alerts(): Promise<HoldingAlert[]> {
    const out: HoldingAlert[] = [];
    const at = now();
    for (const row of rows()) {
      if (row.state === "held") {
        const balance = await chains.reads.readContract({ address: row.token as Address, abi: erc20Abi, functionName: "balanceOf", args: [row.wallet as Address] }).catch((error: unknown) => {
          log.warn("pinned: holding balance not read", { agent: row.agent_id, error });
          return null;
        });
        if (balance === null) continue;
        checked.set(row.agent_id, { balance, at });
        const bought = BigInt(row.bought ?? "0");
        if (balance < bought) {
          const units = (n: bigint) => (row.decimals === null ? n.toString() : formatUnits(n, row.decimals));
          out.push({ kind: "holding_short", key: `holding:${row.agent_id}`, detail: `Agent ${row.agent_id}'s wallet ${row.wallet} holds ${units(balance)} of the pinned token ${row.token}, less than the ${units(bought)} it bought in ${row.tx}. Nothing the desk runs moves it: read the wallet's transfers on the explorer.`, since: at });
        }
      }
      if (row.state === "buying") {
        const open = attemptsOf(row).find((a) => a.hash && !a.refused && !a.reverted && !a.lost);
        if (!open) continue;
        const since = opened.get(row.agent_id) ?? open.at ?? at;
        opened.set(row.agent_id, since);
        if (at - since >= 600) out.push({ kind: "holding_open", key: `holding-buy:${row.agent_id}`, detail: `Agent ${row.agent_id}'s pinned buy ${open.hash} has had no outcome recorded for ${Math.round((at - since) / 60)} minutes. Run ops holding buy ${row.agent_id} to read where it stands.`, since });
      } else opened.delete(row.agent_id);
    }
    return out;
  }

  return {
    /** Whether any agent is pinned now, or ever held a pinned token on this desk. */
    on,
    holds,
    view,
    list: () => ids().map(view),
    attempts: (agentId: string) => attemptsOf(rowOf(agentId)),
    buy,
    done,
    alerts,
  };
}

export type PinnedHoldings = ReturnType<typeof openPinnedHoldings>;
