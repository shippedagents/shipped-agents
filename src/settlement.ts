import { randomBytes } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { concat, getAddress, isAddressEqual, keccak256, parseAbi, parseAbiItem, parseEventLogs, parseSignature, toHex, type Address, type Hash, type Hex, type LocalAccount, type PublicClient } from "viem";
import { z } from "zod";
import { LOG_SPAN } from "./chain.ts";
import { spending } from "./gas.ts";
import { DeskError } from "./errors.ts";
import type { Logger } from "./log.ts";

/**
 * The till: every x402 payment lands in a wallet the desk holds, and stays there until the work it paid for is
 * delivered (a run) or started (a seat), when it moves to the revenue wallet, or fails, when it goes back to whoever
 * paid. Nothing here sends a plain transfer. The till signs an EIP-3009 authorization for each movement and the desk
 * submits it and pays the gas, so:
 *
 * - the till never needs gas;
 * - a movement is recorded, signed and stored before anything is sent, and a restart resumes it from the record;
 * - one authorization moves money at most once (its nonce), and a new one is signed only after the chain shows the old
 *   one was used or can no longer be (its validBefore has passed unused).
 *
 * A payment can also move in parts: a seat's fee goes to revenue as its month is used, and when a seat ends early the
 * unused part goes back to the payer. Each part is its own movement, one at a time, and the parts never add up to more
 * than was paid.
 *
 * `task_id` names the task the payment is for, or `topup:<id>` for a seat's usage top-up.
 *
 * A bundle of seats is paid with one authorization for their total. The till records one row for each seat, funded by
 * that one settlement, with the authorization's payment id in `bundle`: each seat's part is then released or refunded on
 * its own, exactly as a seat paid alone, and the parts add up to the authorization's value.
 */
export const tokenAbi = parseAbi([
  "function balanceOf(address account) view returns (uint256)",
  "function authorizationState(address authorizer, bytes32 nonce) view returns (bool)",
  "function transferWithAuthorization(address from, address to, uint256 value, uint256 validAfter, uint256 validBefore, bytes32 nonce, uint8 v, bytes32 r, bytes32 s)",
]);
const authorizationUsed = parseAbiItem("event AuthorizationUsed(address indexed authorizer, bytes32 indexed nonce)");
const transferEvent = parseAbiItem("event Transfer(address indexed from, address indexed to, uint256 value)");

const transferTypes = {
  TransferWithAuthorization: [
    { name: "from", type: "address" },
    { name: "to", type: "address" },
    { name: "value", type: "uint256" },
    { name: "validAfter", type: "uint256" },
    { name: "validBefore", type: "uint256" },
    { name: "nonce", type: "bytes32" },
  ],
} as const;

/** How long a movement's authorization stays valid. A dead one is replaced on the next pass. */
export const MOVE_TTL = 3_600;
/** How long a client's x402 authorization is asked to stay valid: the pay routes' maxTimeoutSeconds. */
export const PAY_TIMEOUT = 300;
/**
 * The longest a client's authorization may stay valid when the till takes it, for a client clock that runs a little
 * ahead. Every payment the till holds as pending settles or lapses within this.
 */
export const PAY_WINDOW = PAY_TIMEOUT + 120;
/** How long a settlement is given to show on chain before the till decides without it. */
const SETTLE_GRACE = 60;

const units = z.union([z.string().regex(/^\d+$/), z.number().int().nonnegative()]).transform(String);
const hexAddress = z.string().regex(/^0x[0-9a-fA-F]{40}$/).transform((v) => getAddress(v));
export const exactPayload = z.object({
  signature: z.string().regex(/^0x[0-9a-fA-F]+$/),
  authorization: z.object({ from: hexAddress, to: hexAddress, value: units, validAfter: units, validBefore: units, nonce: z.string().regex(/^0x[0-9a-fA-F]{64}$/) }),
});
export type Authorization = z.infer<typeof exactPayload>["authorization"];

/** `split`: all of it moved, part to revenue and the rest back to the payer. */
export type PaymentState = "pending" | "held" | "released" | "refunded" | "split" | "void";
export type MoveKind = "release" | "refund";

export interface PaymentRow {
  id: string;
  task_id: string;
  quote_id: string;
  /** Who paid: the settlement's payer, which is the authorization's signer. Refunds go here. */
  payer: string | null;
  amount: string;
  authorization: string;
  block: number;
  settle_tx: string | null;
  state: PaymentState;
  /** What the desk decided should happen to the money, recorded before anything is sent. */
  want: MoveKind | null;
  /** How much of it the decision moves. Null: everything still in the till. */
  want_amount: string | null;
  /** What has moved so far, to revenue and back to the payer. */
  released: string;
  refunded: string;
  /** For one seat's part of a bundle's payment: the id of the authorization that paid the whole bundle. */
  bundle: string | null;
  moved_tx: string | null;
  reason: string | null;
  created_at: number;
  updated_at: number;
}

export interface MoveRow {
  nonce: string;
  payment_id: string;
  kind: MoveKind;
  to_address: string;
  value: string;
  valid_before: number;
  signature: string;
  block: number;
  tx: string | null;
  state: "signed" | "done" | "dead";
  error: string | null;
  created_at: number;
}

export interface PaymentView {
  id: string;
  amount: string;
  payer: string | null;
  state: "pending" | "held" | "releasing" | "released" | "refunding" | "refunded" | "split" | "void";
  released: string;
  refunded: string;
  settledTx: string | null;
  movedTx: string | null;
}

/** The id of a payment: one per authorizer and nonce, which is what the token itself refuses to use twice. */
export const paymentIdOf = (auth: { from: Address; nonce: string }) => keccak256(concat([auth.from, auth.nonce as Hex]));

export const stateOf = (p: Pick<PaymentRow, "state" | "want">): PaymentView["state"] => (p.state === "held" && p.want ? (p.want === "release" ? "releasing" : "refunding") : p.state);

export const paymentView = (p: PaymentRow): PaymentView => ({ id: p.id, amount: p.amount, payer: p.payer, state: stateOf(p), released: p.released, refunded: p.refunded, settledTx: p.settle_tx, movedTx: p.moved_tx });

/** The id of one seat's part of a bundle's payment: the authorization's id and the seat's place in the bundle. */
export const bundlePartId = (bundle: string, n: number) => keccak256(concat([bundle as Hex, toHex(n, { size: 32 })]));

/** What is still in the till of a payment. */
export const remaining = (p: Pick<PaymentRow, "amount" | "released" | "refunded">) => BigInt(p.amount) - BigInt(p.released) - BigInt(p.refunded);

export type Submit = (request: { address: Address; abi: typeof tokenAbi; functionName: "transferWithAuthorization"; args: readonly unknown[] }) => Promise<Hash>;

type Reads = Pick<PublicClient, "readContract" | "getBlock" | "getBlockNumber" | "getLogs" | "getTransactionReceipt" | "waitForTransactionReceipt">;

export function createTill({ db, tx, reads, chainId, asset, domain, till, submit, revenue, log, receiptTimeout = 120_000 }: { db: DatabaseSync; tx: <T>(work: () => T) => T; reads: Reads; chainId: number; asset: Address; domain: { name: string; version: string }; till: LocalAccount; submit: Submit; revenue: Address | null; log: Logger; receiptTimeout?: number }) {
  db.exec(`
    create table if not exists till_payments (
      id text primary key, task_id text not null, quote_id text not null, payer text, amount text not null,
      authorization text not null, block integer not null, settle_tx text, state text not null, want text,
      moved_tx text, reason text, created_at integer not null, updated_at integer not null
    );
    create index if not exists till_payments_task on till_payments(task_id);
    create index if not exists till_payments_state on till_payments(state);
    create table if not exists till_moves (
      nonce text primary key, payment_id text not null, kind text not null, to_address text not null, value text not null,
      valid_before integer not null, signature text not null, block integer not null, tx text, state text not null,
      error text, created_at integer not null
    );
    create index if not exists till_moves_payment on till_moves(payment_id, state);
  `);
  const have = new Set((db.prepare("pragma table_info(till_payments)").all() as { name: string }[]).map((c) => c.name));
  for (const [name, type] of [["want_amount", "text"], ["released", "text not null default '0'"], ["refunded", "text not null default '0'"], ["bundle", "text"]] as const) {
    if (!have.has(name)) db.exec(`alter table till_payments add column ${name} ${type}`);
  }
  db.exec("create index if not exists till_payments_bundle on till_payments(bundle)");
  const now = () => Math.floor(Date.now() / 1000);
  const one = <T>(sql: string, ...args: (string | number | null)[]) => db.prepare(sql).get(...args) as T | undefined;
  const all = <T>(sql: string, ...args: (string | number | null)[]) => db.prepare(sql).all(...args) as T[];
  const run = (sql: string, ...args: (string | number | null)[]) => db.prepare(sql).run(...args);

  const get = (id: string) => one<PaymentRow>("select * from till_payments where id = ?", id);
  /** A client's x402 authorization, as the till takes one: to the till, and valid no longer than a payment is waited for. */
  const checked = (payload: unknown) => {
    const parsed = exactPayload.parse(payload);
    const auth = parsed.authorization;
    if (auth.to !== getAddress(till.address)) throw new DeskError(400, "bad_payment", "The payment is not addressed to the till /v1/config names. Nothing was charged. Sign a new payment to that till.");
    if (BigInt(auth.validBefore) > BigInt(now() + PAY_WINDOW)) throw new DeskError(400, "bad_payment", `The payment authorization stays valid too long. Sign one that expires within ${PAY_TIMEOUT} seconds. Nothing was charged.`);
    return parsed;
  };
  const insert = (id: string, taskId: string, quoteId: string, amount: string, parsed: z.infer<typeof exactPayload>, block: bigint, bundle: string | null) =>
    run(
      "insert into till_payments (id, task_id, quote_id, payer, amount, authorization, block, settle_tx, state, want, want_amount, released, refunded, moved_tx, reason, bundle, created_at, updated_at) values (?, ?, ?, null, ?, ?, ?, null, 'pending', null, null, '0', '0', null, null, ?, ?, ?)",
      id, taskId, quoteId, amount, JSON.stringify(parsed), Number(block), bundle, now(), now(),
    );
  const live = (id: string) => one<MoveRow>("select * from till_moves where payment_id = ? and state = 'signed'", id);
  const setPayment = (id: string, from: PaymentState, patch: Partial<Pick<PaymentRow, "state" | "payer" | "settle_tx" | "want" | "want_amount" | "released" | "refunded" | "moved_tx" | "reason">>) => {
    const keys = Object.keys(patch) as (keyof typeof patch)[];
    return Number(run(`update till_payments set ${keys.map((k) => `${k} = ?`).join(", ")}, updated_at = ? where id = ? and state = ?`, ...keys.map((k) => patch[k] ?? null), now(), id, from).changes) === 1;
  };
  const chainTime = async () => (await reads.getBlock({ blockTag: "latest" })).timestamp;
  const used = (authorizer: string, nonce: string, blockNumber?: bigint) => reads.readContract({ address: asset, abi: tokenAbi, functionName: "authorizationState", args: [authorizer as Address, nonce as Hex], blockNumber });

  /** The transaction that used an authorization, from its logs up to `head`, or up to a fresh head. A failed read throws. */
  async function txOf(authorizer: string, nonce: string, fromBlock: number, head?: bigint): Promise<Hash | null> {
    const to = head ?? (await reads.getBlock({ blockTag: "latest" })).number;
    return (await usedLog(authorizer as Address, nonce as Hex, BigInt(fromBlock), to))?.transactionHash ?? null;
  }

  /** The log of a nonce being used between two blocks, read in spans the RPC accepts. */
  async function usedLog(authorizer: Address, nonce: Hex, fromBlock: bigint, toBlock: bigint) {
    for (let from = fromBlock; from <= toBlock; from += LOG_SPAN) {
      const [entry] = await reads.getLogs({ address: asset, event: authorizationUsed, args: { authorizer, nonce }, fromBlock: from, toBlock: from + LOG_SPAN - 1n < toBlock ? from + LOG_SPAN - 1n : toBlock });
      if (entry) return entry;
    }
    return undefined;
  }

  /**
   * What the chain says, at `head`, about a client's authorization: the transaction that paid the till with it, the
   * reason nothing reached the till, or null while it can still settle. A read that fails throws.
   *
   * A used nonce alone does not mean the till was paid: cancelling the authorization, or another transfer signed with
   * the same nonce, uses it too. USDG logs the transfer an authorization makes right after marking its nonce used, so
   * that Transfer has to move exactly the authorized amount from the payer to the till.
   */
  async function arrival(auth: Authorization, fromBlock: number, head: { number: bigint; timestamp: bigint }): Promise<{ tx: Hash } | { reason: string } | null> {
    const lapsed = (by: number) => head.timestamp > BigInt(auth.validBefore) + BigInt(by);
    if (!(await used(auth.from, auth.nonce, head.number))) return lapsed(0) ? { reason: "The payment was never settled." } : null;
    const unpaid = { reason: "The authorization was used without paying the till." };
    const entry = await usedLog(auth.from, auth.nonce as Hex, BigInt(fromBlock), head.number);
    // No log shows a transaction that used it: the authorization was cancelled, or the node is behind. Decide only once
    // any settlement would have shown.
    if (!entry) return lapsed(SETTLE_GRACE) ? unpaid : null;
    const { logs } = await reads.getTransactionReceipt({ hash: entry.transactionHash });
    const [transfer] = parseEventLogs({ abi: [transferEvent], logs: logs.filter((l) => l.logIndex === entry.logIndex + 1 && isAddressEqual(l.address, asset)) });
    const paid = transfer && isAddressEqual(transfer.args.from, auth.from) && isAddressEqual(transfer.args.to, till.address) && transfer.args.value === BigInt(auth.value);
    return paid ? { tx: entry.transactionHash } : unpaid;
  }

  // Movements go one at a time: each waits for the chain before the next is decided.
  let queue: Promise<unknown> = Promise.resolve();
  const serial = <T>(work: () => Promise<T>): Promise<T> => {
    const next = queue.then(work, work);
    queue = next.catch(() => {});
    return next;
  };

  function finish(move: MoveRow, hash: Hash | null) {
    tx(() => {
      if (Number(run("update till_moves set state = 'done', tx = coalesce(?, tx) where nonce = ? and state = 'signed'", hash, move.nonce).changes) !== 1) return;
      const payment = get(move.payment_id)!;
      const released = BigInt(payment.released) + (move.kind === "release" ? BigInt(move.value) : 0n);
      const refunded = BigInt(payment.refunded) + (move.kind === "refund" ? BigInt(move.value) : 0n);
      const left = BigInt(payment.amount) - released - refunded;
      const state: PaymentState = left > 0n ? "held" : refunded === 0n ? "released" : released === 0n ? "refunded" : "split";
      setPayment(move.payment_id, "held", { state, released: released.toString(), refunded: refunded.toString(), want: null, want_amount: null, moved_tx: hash ?? move.tx });
    });
    log.info(`till: ${move.kind === "release" ? "released" : "refunded"} payment`, { payment: move.payment_id, to: move.to_address, value: move.value, tx: hash ?? move.tx });
  }

  async function begin(payment: PaymentRow): Promise<MoveRow> {
    const to = payment.want === "release" ? revenue : payment.payer;
    if (!to) throw new Error(payment.want === "release" ? "No revenue wallet is configured." : "The payment has no payer to refund.");
    const [block, at] = await Promise.all([reads.getBlockNumber(), chainTime()]);
    const nonce = toHex(randomBytes(32));
    const value = payment.want_amount === null ? remaining(payment) : BigInt(payment.want_amount);
    if (value <= 0n || value > remaining(payment)) throw new Error(`Payment ${payment.id} has ${remaining(payment)} left in the till, not ${value}.`);
    const message = { from: till.address, to: getAddress(to), value, validAfter: 0n, validBefore: at + BigInt(MOVE_TTL), nonce };
    const signature = await till.signTypedData({ domain: { ...domain, chainId, verifyingContract: asset }, types: transferTypes, primaryType: "TransferWithAuthorization", message });
    const move: MoveRow = { nonce, payment_id: payment.id, kind: payment.want!, to_address: message.to, value: value.toString(), valid_before: Number(message.validBefore), signature, block: Number(block), tx: null, state: "signed", error: null, created_at: now() };
    tx(() => {
      if (live(payment.id)) throw new Error(`Payment ${payment.id} already has a movement in flight.`);
      // The decision may have changed while this was being signed; a stale signature is dropped, never sent.
      const current = get(payment.id);
      if (current?.want !== move.kind || current.want_amount !== payment.want_amount || current.released !== payment.released || current.refunded !== payment.refunded) {
        throw new Error(`Payment ${payment.id} changed its movement while it was being signed.`);
      }
      run(
        "insert into till_moves (nonce, payment_id, kind, to_address, value, valid_before, signature, block, tx, state, error, created_at) values (?, ?, ?, ?, ?, ?, ?, ?, null, 'signed', null, ?)",
        move.nonce, move.payment_id, move.kind, move.to_address, move.value, move.valid_before, move.signature, move.block, move.created_at,
      );
    });
    return move;
  }

  /** True, and the movement recorded as done, once the chain shows the authorization used. */
  async function landed(move: MoveRow, blockNumber?: bigint): Promise<boolean> {
    if (!(await used(till.address, move.nonce, blockNumber))) return false;
    finish(move, move.tx ? (move.tx as Hash) : await txOf(till.address, move.nonce, move.block, blockNumber));
    return true;
  }

  async function push(move: MoveRow) {
    if (await landed(move)) return;
    if (move.tx) {
      // Sent before: give that transaction time to land before sending the authorization again.
      await reads.waitForTransactionReceipt({ hash: move.tx as Hash, timeout: receiptTimeout }).catch(() => null);
      if (await landed(move)) return;
    }
    const head = await reads.getBlock({ blockTag: "latest" });
    if (head.timestamp >= BigInt(move.valid_before)) {
      // Unused and past its validBefore: the token will never accept it, so a fresh one is safe to sign. Both are read at
      // one block, so a node that is behind cannot call a used one unused.
      if (await landed(move, head.number)) return;
      run("update till_moves set state = 'dead', error = 'expired unused' where nonce = ? and state = 'signed'", move.nonce);
      return;
    }
    const { r, s, v, yParity } = parseSignature(move.signature as Hex);
    let hash: Hash;
    const payment = get(move.payment_id);
    try {
      hash = await spending({ purpose: "till", taskId: payment?.task_id ?? null }, () => submit({ address: asset, abi: tokenAbi, functionName: "transferWithAuthorization", args: [till.address, move.to_address, BigInt(move.value), 0n, BigInt(move.valid_before), move.nonce, Number(v ?? BigInt(yParity + 27)), r, s] }));
    } catch (error) {
      // An earlier send of this same authorization may have landed while this one was being prepared.
      if (await landed(move)) return;
      run("update till_moves set error = ? where nonce = ?", (error as Error).message.slice(0, 300), move.nonce);
      throw error;
    }
    run("update till_moves set tx = ?, error = null where nonce = ?", hash, move.nonce);
    const receipt = await reads.waitForTransactionReceipt({ hash, timeout: receiptTimeout });
    if (receipt.status === "success") return finish({ ...move, tx: hash }, hash);
    if (await landed({ ...move, tx: null })) return;
    run("update till_moves set error = 'reverted' where nonce = ?", move.nonce);
    throw new Error(`The till movement for payment ${move.payment_id} reverted in ${hash}.`);
  }

  /** Payments being pushed now: a payment is queued once however often it is asked for while it waits for the chain. */
  const pushing = new Map<string, Promise<PaymentRow | null>>();

  /** Moves a payment the desk decided on until the chain says it moved. Safe to call any number of times. */
  const drive = (id: string): Promise<PaymentRow | null> => {
    const running = pushing.get(id);
    if (running) return running;
    const next = serial(async () => {
      for (let round = 0; round < 3; round++) {
        const payment = get(id);
        if (!payment || payment.state !== "held" || !payment.want) return payment ?? null;
        const move = live(id) ?? (await begin(payment));
        await push(move);
      }
      return get(id) ?? null;
    }).finally(() => pushing.delete(id));
    pushing.set(id, next);
    return next;
  };

  /**
   * Records what should happen to a task's payment: release to revenue or refund to the payer, all of what is left in
   * the till or `amount` of it. A decision stands once made: a refund asked for while a release is under way, or the
   * other way round, is refused.
   */
  function decide(taskId: string, kind: MoveKind, reason: string, amount?: bigint): PaymentRow | null {
    return tx(() => {
      const payment = all<PaymentRow>("select * from till_payments where task_id = ? and state in ('pending', 'held') order by created_at", taskId).at(-1);
      if (!payment) return null;
      const part = amount === undefined ? null : amount.toString();
      if (amount !== undefined && (amount <= 0n || amount > remaining(payment))) throw new Error(`Payment ${payment.id} has ${remaining(payment)} left in the till, not ${amount}.`);
      if (payment.want === kind && payment.want_amount === part) return payment;
      if (payment.want && live(payment.id)) throw new Error(`A ${payment.want} of this payment is already under way.`);
      setPayment(payment.id, payment.state, { want: kind, want_amount: part, reason });
      return get(payment.id)!;
    });
  }

  return {
    address: till.address,
    get,
    forTask: (taskId: string) => all<PaymentRow>("select * from till_payments where task_id = ? order by created_at", taskId),
    moves: (paymentId: string) => all<MoveRow>("select * from till_moves where payment_id = ? order by created_at", paymentId),
    list: (state?: PaymentState, limit = 100) => (state ? all<PaymentRow>("select * from till_payments where state = ? order by created_at desc limit ?", state, limit) : all<PaymentRow>("select * from till_payments order by created_at desc limit ?", limit)),
    /** Payments by state; for money still in the till, what is left of it. */
    totals: () => all<{ state: PaymentView["state"]; n: number; amount: string }>(
      "select case when state = 'held' and want = 'release' then 'releasing' when state = 'held' and want = 'refund' then 'refunding' else state end as state, count(*) as n, cast(sum(case when state = 'held' then cast(amount as integer) - cast(released as integer) - cast(refunded as integer) else cast(amount as integer) end) as text) as amount from till_payments group by 1",
    ),
    balance: () => reads.readContract({ address: asset, abi: tokenAbi, functionName: "balanceOf", args: [till.address] }),

    /** Records a verified payment before it settles. Runs inside the request's transaction, so it never half-exists. */
    hold({ taskId, quoteId, payload, block }: { taskId: string; quoteId: string; payload: unknown; block: bigint }): PaymentRow {
      const parsed = checked(payload);
      const id = paymentIdOf(parsed.authorization);
      insert(id, taskId, quoteId, parsed.authorization.value, parsed, block, null);
      return get(id)!;
    },

    /**
     * Records a verified payment for a bundle of seats before it settles: one row for each seat, its own id derived from
     * the authorization's, for exactly that seat's price. The parts must add up to the authorization's value, or nothing
     * is recorded. Runs inside the request's transaction.
     */
    holdBundle({ items, payload, block }: { items: { taskId: string; quoteId: string; amount: bigint }[]; payload: unknown; block: bigint }): PaymentRow[] {
      const parsed = checked(payload);
      const bundle = paymentIdOf(parsed.authorization);
      const total = items.reduce((sum, i) => sum + i.amount, 0n);
      if (total !== BigInt(parsed.authorization.value)) throw new DeskError(400, "bad_payment", `The payment authorizes ${parsed.authorization.value} USDG units, and the bundle's seats come to ${total}. Nothing was charged.`);
      return items.map((item, n) => {
        const id = bundlePartId(bundle, n);
        insert(id, item.taskId, item.quoteId, item.amount.toString(), parsed, block, bundle);
        return get(id)!;
      });
    },

    /** The rows of a bundle's payment, one for each seat, in the bundle's order. */
    bundle: (id: string) => all<PaymentRow>("select * from till_payments where bundle = ? order by rowid", id),

    /** The settlement went through: the payer is the settlement's, which the token took from the signed authorization. */
    settled(id: string, { payer, tx: hash }: { payer: string | undefined; tx: string }): boolean {
      const payment = get(id);
      if (!payment) return false;
      const signer = (JSON.parse(payment.authorization) as { authorization: Authorization }).authorization.from;
      const who = payer && /^0x[0-9a-fA-F]{40}$/.test(payer) ? getAddress(payer) : signer;
      if (who !== signer) log.warn("till: settlement payer differs from the authorization's signer", { payment: id, payer: who, signer });
      return setPayment(id, "pending", { state: "held", payer: who, settle_tx: hash });
    },

    /** The transaction that paid the till with a pending payment, or null when the chain shows none now. */
    async arrived(id: string): Promise<Hash | null> {
      const payment = get(id);
      if (payment?.state !== "pending") return null;
      const { authorization } = JSON.parse(payment.authorization) as { authorization: Authorization };
      const found = await arrival(authorization, payment.block, await reads.getBlock({ blockTag: "latest" }));
      return found && "tx" in found ? found.tx : null;
    },

    decide,

    drive,

    /** Decided movements that have not reached the chain since `before` (unix seconds), with the last send error. */
    stuck: (before: number) => all<PaymentRow>("select * from till_payments where state = 'held' and want is not null and updated_at < ? order by updated_at", before).map((payment) => ({ payment, error: live(payment.id)?.error ?? null })),

    /**
     * Decides the next step for a task's payment: toward `release` in total to revenue and, when `final`, the rest back
     * to the payer. That is a seat's fee as its month is used, or what is left of it when the month is cut short.
     * `push` moves it; while a step is under way nothing more is decided, so the release and the refund of the rest go
     * one after the other, a pass apart. Safe to call on every pass.
     */
    toward(taskId: string, release: bigint, final: boolean, reason: string): PaymentRow | null {
      const payment = all<PaymentRow>("select * from till_payments where task_id = ? and state = 'held' order by created_at", taskId).at(-1);
      if (!payment || payment.want) return payment ?? null;
      const left = remaining(payment);
      const owed = release - BigInt(payment.released);
      const kind: MoveKind | null = owed > 0n ? "release" : final && left > 0n ? "refund" : null;
      if (!kind) return payment;
      return decide(taskId, kind, reason, kind === "release" && owed < left ? owed : left);
    },

    /**
     * One pass of the till's own loop: pushes every decided movement in turn, each until the chain shows it moved or it
     * fails for this pass. A movement can wait minutes for its receipt, so nothing else waits on this.
     */
    async push() {
      for (const payment of all<PaymentRow>("select * from till_payments where state = 'held' and want is not null order by created_at")) {
        await drive(payment.id).catch((error: Error) => log.warn("till: movement not done yet", { payment: payment.id, error }));
      }
    },

    /**
     * Brings every payment in line with the chain: verified payments whose settlement was lost are found by the transfer
     * their authorization made, and ones that never paid the till are voided. A payment the chain cannot be read for
     * stays pending. Callbacks run inside the transaction that changes the payment, so the task moves with it. Decided
     * movements are left to `push`.
     */
    async reconcile({ onHeld, onVoid, onBundle = (parts, held) => parts.forEach(held ? onHeld : onVoid) }: { onHeld: (p: PaymentRow) => void; onVoid: (p: PaymentRow) => void; onBundle?: (parts: PaymentRow[], held: boolean) => void }) {
      const head = await reads.getBlock({ blockTag: "latest" });
      const seen = new Set<string>();
      for (const payment of all<PaymentRow>("select * from till_payments where state = 'pending' and created_at < ?", now() - SETTLE_GRACE)) {
        if (payment.bundle) {
          // A bundle's parts share one authorization: the chain is read once for them, and they move together.
          if (seen.has(payment.bundle)) continue;
          seen.add(payment.bundle);
        }
        const auth = (JSON.parse(payment.authorization) as { authorization: Authorization }).authorization;
        const found = await arrival(auth, payment.block, head).catch((error: Error) => {
          log.warn("till: payment not checked against the chain yet", { payment: payment.id, error });
          return null;
        });
        if (!found) continue;
        if (payment.bundle) {
          const id = payment.bundle;
          tx(() => {
            const parts = all<PaymentRow>("select * from till_payments where bundle = ? and state = 'pending' order by rowid", id).filter((p) => setPayment(p.id, "pending", "tx" in found ? { state: "held", payer: auth.from, settle_tx: found.tx } : { state: "void", reason: found.reason }));
            if (parts.length) onBundle(parts.map((p) => get(p.id)!), "tx" in found);
          });
          if ("tx" in found) log.info("till: found a bundle's settlement that was not recorded", { bundle: id, tx: found.tx });
          continue;
        }
        if ("tx" in found) {
          tx(() => {
            if (setPayment(payment.id, "pending", { state: "held", payer: auth.from, settle_tx: found.tx })) onHeld(get(payment.id)!);
          });
          log.info("till: found a settlement that was not recorded", { payment: payment.id, tx: found.tx });
          continue;
        }
        tx(() => {
          if (setPayment(payment.id, "pending", { state: "void", reason: found.reason })) onVoid(get(payment.id)!);
        });
      }
    },
  };
}

export type Till = ReturnType<typeof createTill>;
