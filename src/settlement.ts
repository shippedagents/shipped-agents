import { randomBytes } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { concat, getAddress, keccak256, parseAbi, parseAbiItem, parseSignature, toHex, type Address, type Hash, type Hex, type LocalAccount, type PublicClient } from "viem";
import { z } from "zod";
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
 *   one was used or can no longer be (its validBefore has passed unused). A movement is never sent twice.
 *
 * A payment can also move in parts: a seat's fee goes to revenue as its month is used, and when a seat ends early the
 * unused part goes back to the payer. Each part is its own movement, one at a time, and the parts never add up to more
 * than was paid.
 *
 * `task_id` names the task the payment is for, or `topup:<id>` for a seat's usage top-up.
 */
export const tokenAbi = parseAbi([
  "function balanceOf(address account) view returns (uint256)",
  "function authorizationState(address authorizer, bytes32 nonce) view returns (bool)",
  "function transferWithAuthorization(address from, address to, uint256 value, uint256 validAfter, uint256 validBefore, bytes32 nonce, uint8 v, bytes32 r, bytes32 s)",
]);
const authorizationUsed = parseAbiItem("event AuthorizationUsed(address indexed authorizer, bytes32 indexed nonce)");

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
/** A payment verified but not settled this long ago is checked against the chain. */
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

/** What is still in the till of a payment. */
export const remaining = (p: Pick<PaymentRow, "amount" | "released" | "refunded">) => BigInt(p.amount) - BigInt(p.released) - BigInt(p.refunded);

export type Submit = (request: { address: Address; abi: typeof tokenAbi; functionName: "transferWithAuthorization"; args: readonly unknown[] }) => Promise<Hash>;

type Reads = Pick<PublicClient, "readContract" | "getBlock" | "getBlockNumber" | "getLogs" | "waitForTransactionReceipt">;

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
  for (const [name, type] of [["want_amount", "text"], ["released", "text not null default '0'"], ["refunded", "text not null default '0'"]] as const) {
    if (!have.has(name)) db.exec(`alter table till_payments add column ${name} ${type}`);
  }
  const now = () => Math.floor(Date.now() / 1000);
  const one = <T>(sql: string, ...args: (string | number | null)[]) => db.prepare(sql).get(...args) as T | undefined;
  const all = <T>(sql: string, ...args: (string | number | null)[]) => db.prepare(sql).all(...args) as T[];
  const run = (sql: string, ...args: (string | number | null)[]) => db.prepare(sql).run(...args);

  const get = (id: string) => one<PaymentRow>("select * from till_payments where id = ?", id);
  const live = (id: string) => one<MoveRow>("select * from till_moves where payment_id = ? and state = 'signed'", id);
  const setPayment = (id: string, from: PaymentState, patch: Partial<Pick<PaymentRow, "state" | "payer" | "settle_tx" | "want" | "want_amount" | "released" | "refunded" | "moved_tx" | "reason">>) => {
    const keys = Object.keys(patch) as (keyof typeof patch)[];
    return Number(run(`update till_payments set ${keys.map((k) => `${k} = ?`).join(", ")}, updated_at = ? where id = ? and state = ?`, ...keys.map((k) => patch[k] ?? null), now(), id, from).changes) === 1;
  };
  const chainTime = async () => (await reads.getBlock({ blockTag: "latest" })).timestamp;
  const used = (authorizer: string, nonce: string) => reads.readContract({ address: asset, abi: tokenAbi, functionName: "authorizationState", args: [authorizer as Address, nonce as Hex] });

  async function txOf(authorizer: string, nonce: string, fromBlock: number): Promise<Hash | null> {
    try {
      const logs = await reads.getLogs({ address: asset, event: authorizationUsed, args: { authorizer: authorizer as Address, nonce: nonce as Hex }, fromBlock: BigInt(fromBlock), toBlock: "latest" });
      return logs[0]?.transactionHash ?? null;
    } catch {
      return null;
    }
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
  async function landed(move: MoveRow): Promise<boolean> {
    if (!(await used(till.address, move.nonce))) return false;
    finish(move, move.tx ? (move.tx as Hash) : await txOf(till.address, move.nonce, move.block));
    return true;
  }

  async function push(move: MoveRow) {
    if (await landed(move)) return;
    if (move.tx) {
      // Sent before: wait for that transaction rather than send the authorization again.
      await reads.waitForTransactionReceipt({ hash: move.tx as Hash, timeout: receiptTimeout }).catch(() => null);
      if (await landed(move)) return;
    }
    if ((await chainTime()) >= BigInt(move.valid_before)) {
      // Unused and past its validBefore: the token will never accept it, so a fresh one is safe to sign.
      run("update till_moves set state = 'dead', error = 'expired unused' where nonce = ? and state = 'signed'", move.nonce);
      return;
    }
    const { r, s, v, yParity } = parseSignature(move.signature as Hex);
    let hash: Hash;
    try {
      hash = await submit({ address: asset, abi: tokenAbi, functionName: "transferWithAuthorization", args: [till.address, move.to_address, BigInt(move.value), 0n, BigInt(move.valid_before), move.nonce, Number(v ?? BigInt(yParity + 27)), r, s] });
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

  /** Moves a payment the desk decided on until the chain says it moved. Safe to call any number of times. */
  const drive = (id: string) =>
    serial(async () => {
      for (let round = 0; round < 3; round++) {
        const payment = get(id);
        if (!payment || payment.state !== "held" || !payment.want) return payment ?? null;
        const move = live(id) ?? (await begin(payment));
        await push(move);
      }
      return get(id) ?? null;
    });

  /**
   * Records what should happen to a task's payment: release to revenue or refund to the payer, all of what is left in
   * the till or `amount` of it. A decision stands once made; a refund asked for while a release is under way (or the
   * other way round) is refused rather than raced.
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
      const parsed = exactPayload.parse(payload);
      const auth = parsed.authorization;
      if (auth.to !== getAddress(till.address)) throw new Error("The payment is not addressed to the till.");
      const id = paymentIdOf(auth);
      run(
        "insert into till_payments (id, task_id, quote_id, payer, amount, authorization, block, settle_tx, state, want, want_amount, released, refunded, moved_tx, reason, created_at, updated_at) values (?, ?, ?, null, ?, ?, ?, null, 'pending', null, null, '0', '0', null, null, ?, ?)",
        id, taskId, quoteId, auth.value, JSON.stringify(parsed), Number(block), now(), now(),
      );
      return get(id)!;
    },

    /** The settlement went through: the payer is the settlement's, which the token took from the signed authorization. */
    settled(id: string, { payer, tx: hash }: { payer: string | undefined; tx: string }): boolean {
      const payment = get(id);
      if (!payment) return false;
      const signer = (JSON.parse(payment.authorization) as { authorization: Authorization }).authorization.from;
      const who = payer && /^0x[0-9a-fA-F]{40}$/.test(payer) ? getAddress(payer) : signer;
      if (who !== signer) log.warn("till: settlement payer differs from the authorization's signer", { payment: id, payer: who, signer });
      return setPayment(id, "pending", { state: "held", payer: who, settle_tx: hash });
    },

    /** Never settled and never will be: nothing reached the till. */
    voided: (id: string, reason: string) => setPayment(id, "pending", { state: "void", reason }),

    decide,

    /** Takes back a decision no movement has acted on yet, so an operator can retry the task instead. */
    undecide: (id: string) =>
      tx(() => {
        const payment = get(id);
        if (!payment || payment.state !== "held" || live(id) || all<MoveRow>("select * from till_moves where payment_id = ? and state = 'done'", id).length > 0) return false;
        return setPayment(id, "held", { want: null, want_amount: null, reason: null });
      }),

    drive,

    /**
     * Moves a task's payment one step toward `release` in all to revenue and, when `final`, the rest back to the payer:
     * a seat's fee as its month is used, or what is left of it when the month is cut short. A step already under way is
     * pushed on instead. Safe to call on every pass.
     */
    async toward(taskId: string, release: bigint, final: boolean, reason: string): Promise<PaymentRow | null> {
      let payment: PaymentRow | null = null;
      // At most two parts move in one call: the release, then the refund of what is left.
      for (let step = 0; step < 3; step++) {
        payment = all<PaymentRow>("select * from till_payments where task_id = ? and state = 'held' order by created_at", taskId).at(-1) ?? null;
        if (!payment) return null;
        if (payment.want) {
          payment = await drive(payment.id);
          if (payment?.want) return payment;
          continue;
        }
        const left = remaining(payment);
        const owed = release - BigInt(payment.released);
        const kind: MoveKind | null = owed > 0n ? "release" : final && left > 0n ? "refund" : null;
        if (!kind) return payment;
        const decided = decide(taskId, kind, reason, kind === "release" && owed < left ? owed : left);
        if (!decided) return payment;
        payment = await drive(decided.id);
        if (payment?.want) return payment;
      }
      return payment;
    },

    /**
     * Brings every payment in line with the chain: verified payments whose settlement was lost are found by their
     * authorization, dead ones are voided, and decided movements are pushed. Callbacks run inside the transaction that
     * changes the payment, so the task moves with it.
     */
    async reconcile({ onHeld, onVoid }: { onHeld: (p: PaymentRow) => void; onVoid: (p: PaymentRow) => void }) {
      const at = await chainTime();
      for (const payment of all<PaymentRow>("select * from till_payments where state = 'pending' and created_at < ?", now() - SETTLE_GRACE)) {
        const auth = (JSON.parse(payment.authorization) as { authorization: Authorization }).authorization;
        if (await used(auth.from, auth.nonce)) {
          const hash = await txOf(auth.from, auth.nonce, payment.block);
          tx(() => {
            if (setPayment(payment.id, "pending", { state: "held", payer: auth.from, settle_tx: hash })) onHeld(get(payment.id)!);
          });
          log.info("till: found a settlement that was not recorded", { payment: payment.id, tx: hash });
        } else if (at > BigInt(auth.validBefore)) {
          tx(() => {
            if (setPayment(payment.id, "pending", { state: "void", reason: "The payment was never settled." })) onVoid(get(payment.id)!);
          });
        }
      }
      for (const payment of all<PaymentRow>("select * from till_payments where state = 'held' and want is not null order by created_at")) {
        await drive(payment.id).catch((error: Error) => log.warn("till: movement not done yet", { payment: payment.id, error }));
      }
    },
  };
}

export type Till = ReturnType<typeof createTill>;
