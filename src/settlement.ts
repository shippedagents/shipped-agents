import { randomBytes } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { concat, getAddress, isAddressEqual, keccak256, parseAbi, parseAbiItem, parseEventLogs, parseSignature, toHex, zeroAddress, type Address, type Hash, type Hex, type LocalAccount, type PublicClient, type TransactionReceipt } from "viem";
import { z } from "zod";
import { LOG_SPAN } from "./chain.ts";
import { spending } from "./gas.ts";
import { DeskError } from "./errors.ts";
import type { Logger } from "./log.ts";
import { passHeads, type Heads } from "./payments.ts";

/**
 * The till: every x402 payment lands in a wallet the desk holds, and stays there until the work it paid for is
 * delivered (a run) or started (a seat), or fails and goes back to whoever paid. Releases go to revenue unless the
 * signed run names its worker as recipient. The till signs an EIP-3009 authorization for each movement and the desk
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

/** `split`: all of it moved, part earned and the rest back to the payer. */
export type PaymentState = "pending" | "held" | "released" | "refunded" | "split" | "void";
export type MoveKind = "release" | "refund";

export interface Specialist {
  agentId: string;
  wallet: Address;
  fee: string;
}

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
  /** A direct run payout, pinned before settlement. Its receipt survives a later partial refund. */
  agent_wallet: string | null;
  agent_tx: string | null;
  specialist_id: string | null;
  specialist_wallet: string | null;
  specialist_fee: string | null;
  specialist_tx: string | null;
  specialist_paid: string;
  /** A two-worker decision is fixed before the first signature. Both amounts are null until then. */
  lead_due: string | null;
  specialist_due: string | null;
  /**
   * The order of a two-worker split, fixed with it: `refund_first` returns the payer's unused funds before either
   * payout. Null on a split decided before that order existed, which pays the lead, then the specialist, then refunds.
   */
  split_order: "refund_first" | null;
  /** A refund-first split's return of unused funds, which goes before either payout. */
  refund_tx: string | null;
  /** What has moved so far, earned and back to the payer. */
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
  agentWallet?: string;
  agentTx?: string | null;
  specialist?: { agentId: string; wallet: string; fee: string; paid: string; tx: string | null };
  /** Once a two-worker split is decided: whether the payer's unused funds go back before the payouts or after them. */
  splitOrder?: "refund_first" | "payouts_first";
  /** In a refund-first split: the return of the payer's unused funds, sent before either payout so neither can hold it up. */
  refundTx?: string | null;
}

/** The id of a payment: one per authorizer and nonce, which is what the token itself refuses to use twice. */
export const paymentIdOf = (auth: { from: Address; nonce: string }) => keccak256(concat([auth.from, auth.nonce as Hex]));

export const stateOf = (p: Pick<PaymentRow, "state" | "want">): PaymentView["state"] => (p.state === "held" && p.want ? (p.want === "release" ? "releasing" : "refunding") : p.state);

export const paymentView = (p: PaymentRow): PaymentView => ({
  id: p.id, amount: p.amount, payer: p.payer, state: stateOf(p), released: p.released, refunded: p.refunded, settledTx: p.settle_tx, movedTx: p.moved_tx,
  ...(p.agent_wallet ? { agentWallet: p.agent_wallet, agentTx: p.agent_tx } : {}),
  ...(p.specialist_wallet ? { specialist: { agentId: p.specialist_id!, wallet: p.specialist_wallet, fee: p.specialist_fee!, paid: p.specialist_paid, tx: p.specialist_tx } } : {}),
  ...(p.specialist_wallet && p.lead_due ? (p.split_order === "refund_first" ? { splitOrder: "refund_first", refundTx: p.refund_tx } as const : { splitOrder: "payouts_first" } as const) : {}),
});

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
  for (const [name, type] of [
    ["agent_wallet", "text"], ["agent_tx", "text"], ["want_amount", "text"], ["released", "text not null default '0'"], ["refunded", "text not null default '0'"], ["bundle", "text"],
    ["specialist_id", "text"], ["specialist_wallet", "text"], ["specialist_fee", "text"], ["specialist_tx", "text"], ["specialist_paid", "text not null default '0'"],
    ["lead_due", "text"], ["specialist_due", "text"], ["split_order", "text"], ["refund_tx", "text"],
  ] as const) {
    if (!have.has(name)) db.exec(`alter table till_payments add column ${name} ${type}`);
  }
  // A retry or a rollback must never redirect a previously approved worker release.
  tx(() => db.exec(`
    create index if not exists till_payments_bundle on till_payments(bundle);
    create trigger if not exists till_pin_worker before update of agent_wallet on till_payments
      when new.agent_wallet is not old.agent_wallet
      begin select raise(abort, 'The run payout wallet is fixed.'); end;
    create unique index if not exists till_active_specialist on till_payments(specialist_id) where state in ('pending','held') and specialist_id is not null;
    create trigger if not exists till_pin_specialist before update of specialist_id, specialist_wallet, specialist_fee, lead_due, specialist_due on till_payments
      when new.specialist_id is not old.specialist_id or new.specialist_wallet is not old.specialist_wallet or new.specialist_fee is not old.specialist_fee
        or (old.lead_due is not null and (new.lead_due is not old.lead_due or new.specialist_due is not old.specialist_due))
      begin select raise(abort, 'The run specialist and agreed payouts are fixed.'); end;
    create trigger if not exists till_pin_split_order before update of split_order on till_payments
      when old.lead_due is not null and new.split_order is not old.split_order
      begin select raise(abort, 'The order of a decided split is fixed.'); end;
    drop trigger if exists till_check_worker;
    create trigger till_check_worker before insert on till_moves
      when new.kind = 'release' and exists (
        select 1 from till_payments where id = new.payment_id and agent_wallet is not null
          and (want is not 'release' or want_amount is not new.value or
            case when agent_tx is null then agent_wallet is not new.to_address or (specialist_id is not null and lead_due is not new.value)
            else specialist_wallet is not new.to_address or specialist_tx is not null or specialist_fee is not new.value or specialist_due is not new.value end)
      )
      begin select raise(abort, 'The run payout does not match the recorded decision.'); end;
    create trigger if not exists till_check_change before insert on till_moves
      when new.kind = 'refund' and exists (
        select 1 from till_payments where id = new.payment_id and lead_due is not null
          and (payer is null or lower(new.to_address) is not lower(payer)
            or cast(new.value as integer) is not (cast(amount as integer) - cast(lead_due as integer) - cast(specialist_due as integer) - cast(refunded as integer)))
      )
      begin select raise(abort, 'A split refund must return the rest of the payment to its payer.'); end;
    create trigger if not exists till_pin_refund before update of refund_tx on till_payments
      when old.refund_tx is not null and old.refund_tx is not new.refund_tx
      begin select raise(abort, 'A split payment cannot change its payer or receipts.'); end;
    create trigger if not exists till_pin_receipts before update of payer, agent_tx, specialist_tx, specialist_paid on till_payments
      when old.specialist_id is not null and (
        (old.payer is not null and old.payer is not new.payer)
        or (old.agent_tx is not null and old.agent_tx is not new.agent_tx)
        or (old.specialist_tx is not null and old.specialist_tx is not new.specialist_tx)
        or (new.specialist_paid is not case when new.specialist_tx is null then '0' else old.specialist_fee end)
      )
      begin select raise(abort, 'A split payment cannot change its payer or receipts.'); end;
  `));
  const now = () => Math.floor(Date.now() / 1000);
  const anvil = chainId === 31337;
  const one = <T>(sql: string, ...args: (string | number | null)[]) => db.prepare(sql).get(...args) as T | undefined;
  const all = <T>(sql: string, ...args: (string | number | null)[]) => db.prepare(sql).all(...args) as T[];
  const run = (sql: string, ...args: (string | number | null)[]) => db.prepare(sql).run(...args);

  const get = (id: string) => one<PaymentRow>("select * from till_payments where id = ?", id);
  const specialistBusy = (agentId: string) => !!one("select 1 from till_payments where specialist_id = ? and state in ('pending','held')", agentId);
  /** A client's x402 authorization, as the till takes one: to the till, and valid no longer than a payment is waited for. */
  const checked = (payload: unknown) => {
    const parsed = exactPayload.parse(payload);
    const auth = parsed.authorization;
    if (auth.to !== getAddress(till.address)) throw new DeskError(400, "bad_payment", "The payment is not addressed to the till /v1/config names. Nothing was charged. Sign a new payment to that till.");
    if (BigInt(auth.validBefore) > BigInt(now() + PAY_WINDOW)) throw new DeskError(400, "bad_payment", `The payment authorization stays valid too long. Sign one that expires within ${PAY_TIMEOUT} seconds. Nothing was charged.`);
    return parsed;
  };
  const insert = (id: string, taskId: string, quoteId: string, amount: string, parsed: z.infer<typeof exactPayload>, block: bigint, bundle: string | null, agentWallet: Address | null = null, specialist?: Specialist) =>
    run(
      "insert into till_payments (id, task_id, quote_id, payer, amount, authorization, block, settle_tx, state, want, want_amount, released, refunded, moved_tx, reason, bundle, agent_wallet, specialist_id, specialist_wallet, specialist_fee, created_at, updated_at) values (?, ?, ?, null, ?, ?, ?, null, 'pending', null, null, '0', '0', null, null, ?, ?, ?, ?, ?, ?, ?)",
      id, taskId, quoteId, amount, JSON.stringify(parsed), Number(block), bundle, agentWallet, specialist?.agentId ?? null, specialist?.wallet ?? null, specialist?.fee ?? null, now(), now(),
    );
  const live = (id: string) => one<MoveRow>("select * from till_moves where payment_id = ? and state = 'signed'", id);
  const setPayment = (id: string, from: PaymentState, patch: Partial<Pick<PaymentRow, "state" | "payer" | "settle_tx" | "want" | "want_amount" | "released" | "refunded" | "agent_tx" | "specialist_tx" | "specialist_paid" | "refund_tx" | "moved_tx" | "reason">>) => {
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
    const receipt = await reads.getTransactionReceipt({ hash: entry.transactionHash });
    if (receipt.status !== "success" || receipt.transactionHash !== entry.transactionHash || receipt.blockNumber !== entry.blockNumber || receipt.blockHash !== entry.blockHash || receipt.blockNumber > head.number) return null;
    const [transfer] = parseEventLogs({ abi: [transferEvent], logs: receipt.logs.filter((l) => l.logIndex === entry.logIndex + 1 && isAddressEqual(l.address, asset)) });
    const paid = transfer && isAddressEqual(transfer.args.from, auth.from) && isAddressEqual(transfer.args.to, till.address) && transfer.args.value === BigInt(auth.value);
    return paid ? { tx: entry.transactionHash } : unpaid;
  }

  /** A facilitator's notification can precede finality or name a transaction that a reorg replaced. */
  async function funded(payment: PaymentRow, heads: Heads) {
    const { safe } = await heads(reads, chainId);
    if (safe.number < BigInt(payment.block)) return false;
    const { authorization } = JSON.parse(payment.authorization) as { authorization: Authorization };
    const found = await arrival(authorization, payment.block, safe);
    if (!found) return false;
    if ("reason" in found || authorization.from !== payment.payer || authorization.value !== payment.amount || paymentIdOf(authorization) !== payment.id) {
      throw new Error("The confirmed settlement does not fund this run.");
    }
    if (found.tx !== payment.settle_tx) setPayment(payment.id, "held", { settle_tx: found.tx });
    return true;
  }

  // Movements go one at a time: each waits for the chain before the next is decided.
  let queue: Promise<unknown> = Promise.resolve();
  const serial = <T>(work: () => Promise<T>): Promise<T> => {
    const next = queue.then(work, work);
    queue = next.catch(() => {});
    return next;
  };

  function recipientOf(payment: PaymentRow) {
    if (payment.want === "refund") return payment.payer;
    if (payment.agent_tx) return payment.specialist_wallet;
    return payment.agent_wallet ?? (revenue && getAddress(revenue));
  }

  /** What a two-worker payment returns to its payer: all it holds beyond the two agreed payouts. */
  const changeOf = (payment: PaymentRow) => BigInt(payment.amount) - BigInt(payment.lead_due!) - BigInt(payment.specialist_due!);

  // Commit the next leg with the receipt of the preceding one. A restarted desk needs only the till to finish. A
  // refund-first split returns the payer's unused funds first, so a worker payout that cannot land never holds them
  // back. A split decided before that order finishes as it began: lead, specialist, then the rest to the payer.
  function splitStep(payment: PaymentRow): Pick<PaymentRow, "want" | "want_amount"> {
    const change = changeOf(payment);
    const first = payment.split_order === "refund_first";
    if (first && BigInt(payment.refunded) < change) return { want: "refund", want_amount: (change - BigInt(payment.refunded)).toString() };
    if (!payment.agent_tx) return { want: "release", want_amount: payment.lead_due };
    if (payment.specialist_due === payment.specialist_fee && !payment.specialist_tx) return { want: "release", want_amount: payment.specialist_fee };
    if (!first && remaining(payment) > 0n) return { want: "refund", want_amount: remaining(payment).toString() };
    return { want: null, want_amount: null };
  }

  function finish(move: MoveRow, hash: Hash | null) {
    tx(() => {
      if (Number(run("update till_moves set state = 'done', tx = coalesce(?, tx) where nonce = ? and state = 'signed'", hash, move.nonce).changes) !== 1) return;
      const payment = get(move.payment_id)!;
      const direct = !!payment.agent_wallet && move.kind === "release";
      const specialist = direct && !!payment.agent_tx;
      if (direct && (!hash || move.to_address !== recipientOf(payment) || move.value !== payment.want_amount || payment.specialist_tx)) throw new Error("The agent payout does not match the recorded decision.");
      const released = BigInt(payment.released) + (move.kind === "release" ? BigInt(move.value) : 0n);
      const refunded = BigInt(payment.refunded) + (move.kind === "refund" ? BigInt(move.value) : 0n);
      const left = BigInt(payment.amount) - released - refunded;
      const state: PaymentState = left > 0n ? "held" : refunded === 0n ? "released" : released === 0n ? "refunded" : "split";
      const change = payment.split_order === "refund_first" && move.kind === "refund" && !payment.refund_tx;
      const receipt = specialist ? { specialist_tx: hash, specialist_paid: move.value } : direct ? { agent_tx: hash } : change ? { refund_tx: hash ?? move.tx } : {};
      const totals = { released: released.toString(), refunded: refunded.toString() };
      const next = payment.lead_due ? splitStep({ ...payment, ...totals, ...receipt }) : { want: null, want_amount: null };
      if (!setPayment(move.payment_id, "held", { state, ...totals, ...next, moved_tx: hash ?? move.tx, ...receipt })) throw new Error("The payment is no longer held.");
    });
    log.info(`till: ${move.kind === "release" ? "released" : "refunded"} payment`, { payment: move.payment_id, to: move.to_address, value: move.value, tx: hash ?? move.tx });
  }

  async function begin(payment: PaymentRow): Promise<MoveRow> {
    const to = recipientOf(payment);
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
      if (current?.want !== move.kind || recipientOf(current) !== move.to_address || current.want_amount !== payment.want_amount || current.released !== payment.released || current.refunded !== payment.refunded) {
        throw new Error(`Payment ${payment.id} changed its movement while it was being signed.`);
      }
      run(
        "insert into till_moves (nonce, payment_id, kind, to_address, value, valid_before, signature, block, tx, state, error, created_at) values (?, ?, ?, ?, ?, ?, ?, ?, null, 'signed', null, ?)",
        move.nonce, move.payment_id, move.kind, move.to_address, move.value, move.valid_before, move.signature, move.block, move.created_at,
      );
    });
    return move;
  }

  /** The payer can inspect the exact transfer to the worker even after a refund replaces moved_tx. */
  function workerReceipt(move: MoveRow, hash: Hash, receipt: TransactionReceipt) {
    const logs = receipt.logs.filter((log) => isAddressEqual(log.address, asset));
    const used = parseEventLogs({ abi: [authorizationUsed], logs }).find((l) => l.args.nonce === move.nonce && isAddressEqual(l.args.authorizer, till.address));
    const transfer = used && parseEventLogs({ abi: [transferEvent], logs }).find((l) => l.logIndex === used.logIndex + 1);
    if (receipt.status !== "success" || receipt.transactionHash !== hash || !transfer || !isAddressEqual(transfer.args.from, till.address) || !isAddressEqual(transfer.args.to, move.to_address as Address) || transfer.args.value !== BigInt(move.value)) {
      throw new Error("The receipt does not show the authorized agent payout.");
    }
    finish(move, receipt.transactionHash);
  }

  /** A use visible only at the tip stops rebroadcasts but leaves the same signed movement open for the next pass. */
  async function landed(move: MoveRow, heads: Heads, blockNumber?: bigint): Promise<boolean> {
    if (!(await used(till.address, move.nonce, blockNumber))) return false;
    const payment = get(move.payment_id);
    if (payment?.agent_wallet && (!anvil || move.kind === "release" || payment.specialist_id)) {
      if (!anvil && blockNumber === undefined) {
        blockNumber = (await heads(reads, chainId)).safe.number;
        if (blockNumber < BigInt(move.block) || !(await used(till.address, move.nonce, blockNumber))) return true;
      }
      const to = blockNumber ?? (await reads.getBlock({ blockTag: "latest" })).number;
      const entry = await usedLog(till.address, move.nonce as Hex, BigInt(move.block), to);
      if (!entry) throw new Error("The agent payout is waiting for its transaction log.");
      const receipt = await reads.getTransactionReceipt({ hash: entry.transactionHash });
      if (receipt.blockNumber > to || receipt.blockNumber !== entry.blockNumber || receipt.blockHash !== entry.blockHash) throw new Error("The payout receipt does not match the confirmed block.");
      workerReceipt(move, entry.transactionHash, receipt);
    } else finish(move, move.tx ? (move.tx as Hash) : await txOf(till.address, move.nonce, move.block, blockNumber));
    return true;
  }

  async function push(move: MoveRow, heads: Heads, retry: boolean) {
    if (await landed(move, heads)) return;
    if (move.tx) {
      // Sent before: give that transaction time to land before sending the authorization again.
      await reads.waitForTransactionReceipt({ hash: move.tx as Hash, timeout: receiptTimeout }).catch(() => null);
      if (await landed(move, heads)) return;
    }
    const head = await reads.getBlock({ blockTag: "latest" });
    if (head.timestamp >= BigInt(move.valid_before)) {
      // Replacing a nonce on the latest block alone could pay twice if a reorg restores its use before expiry.
      const safe = anvil ? head : (await heads(reads, chainId)).safe;
      if (safe.timestamp < BigInt(move.valid_before) || await landed(move, heads, safe.number)) return;
      run("update till_moves set state = 'dead', error = 'expired unused' where nonce = ? and state = 'signed'", move.nonce);
      return;
    }
    const payment = get(move.payment_id);
    // A movement saved by an earlier release may have been signed before funding was confirmed.
    if (retry && !anvil && payment?.agent_wallet && !(await funded(payment, heads))) return;
    const { r, s, v, yParity } = parseSignature(move.signature as Hex);
    let hash: Hash;
    try {
      hash = await spending({ purpose: "till", taskId: payment?.task_id ?? null }, () => submit({ address: asset, abi: tokenAbi, functionName: "transferWithAuthorization", args: [till.address, move.to_address, BigInt(move.value), 0n, BigInt(move.valid_before), move.nonce, Number(v ?? BigInt(yParity + 27)), r, s] }));
    } catch (error) {
      // An earlier send of this same authorization may have landed while this one was being prepared.
      if (await landed(move, heads)) return;
      run("update till_moves set error = ? where nonce = ? and state = 'signed'", (error as Error).message.slice(0, 300), move.nonce);
      throw error;
    }
    run("update till_moves set tx = ?, error = null where nonce = ? and state = 'signed'", hash, move.nonce);
    const receipt = await reads.waitForTransactionReceipt({ hash, timeout: receiptTimeout });
    if (receipt.status === "success") {
      if (!anvil && payment?.agent_wallet) return;
      if ((move.kind === "release" && payment?.agent_wallet) || payment?.specialist_id) return workerReceipt(move, hash, receipt);
      return finish({ ...move, tx: hash }, hash);
    }
    if (await landed({ ...move, tx: null }, heads)) return;
    run("update till_moves set error = 'reverted' where nonce = ? and state = 'signed'", move.nonce);
    throw new Error(`The till movement for payment ${move.payment_id} reverted in ${hash}.`);
  }

  /** Payments being pushed now: a payment is queued once however often it is asked for while it waits for the chain. */
  const pushing = new Map<string, Promise<PaymentRow | null>>();

  /** Moves a payment the desk decided on until the chain says it moved. Safe to call any number of times. */
  const drive = (id: string, heads: Heads): Promise<PaymentRow | null> => {
    const running = pushing.get(id);
    if (running) return running;
    const next = serial(async () => {
      for (let round = 0; round < 3; round++) {
        const payment = get(id);
        if (!payment || payment.state !== "held" || !payment.want) return payment ?? null;
        if (payment.lead_due) {
          const next = splitStep(payment);
          if (next.want !== payment.want || next.want_amount !== payment.want_amount) throw new Error("The movement does not match the approved split.");
        }
        const signed = live(id);
        if (!anvil && payment.agent_wallet && !signed && !(await funded(payment, heads))) break;
        const move = signed ?? (await begin(payment));
        if (payment.agent_wallet && (move.kind !== payment.want || move.value !== (payment.want_amount ?? remaining(payment).toString()) || move.to_address !== recipientOf(payment))) {
          throw new Error("The signed movement does not match the run payment.");
        }
        await push(move, heads, !!signed);
        if (live(id)?.nonce === move.nonce) break;
      }
      return get(id) ?? null;
    }).finally(() => pushing.delete(id));
    pushing.set(id, next);
    return next;
  };

  /**
   * Records what should happen to a task's payment: release to its recipient or refund to the payer, all of what is left in
   * the till or `amount` of it. A decision stands once made: a refund asked for while a release is under way, or the
   * other way round, is refused.
   */
  function decide(taskId: string, kind: MoveKind, reason: string, amount?: bigint, agentWallet?: Address): PaymentRow | null {
    return tx(() => {
      const payment = all<PaymentRow>("select * from till_payments where task_id = ? and state in ('pending', 'held') order by created_at", taskId).at(-1);
      if (!payment) return null;
      if (payment.specialist_id && (kind === "release" || payment.lead_due || (amount !== undefined && amount !== BigInt(payment.amount)))) {
        throw new Error("The two-worker payment requires its approved split or a full refund before release.");
      }
      if (kind === "release" && (payment.agent_wallet !== (agentWallet ?? null) || (agentWallet && (payment.agent_tx || amount === undefined)))) {
        throw new Error("A direct release must match the run's approved wallet and charge.");
      }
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
    specialistBusy,
    forTask: (taskId: string) => all<PaymentRow>("select * from till_payments where task_id = ? order by created_at", taskId),
    moves: (paymentId: string) => all<MoveRow>("select * from till_moves where payment_id = ? order by created_at, rowid", paymentId),
    list: (state?: PaymentState, limit = 100) => (state ? all<PaymentRow>("select * from till_payments where state = ? order by created_at desc limit ?", state, limit) : all<PaymentRow>("select * from till_payments order by created_at desc limit ?", limit)),
    /** Payments by state; for money still in the till, what is left of it. */
    totals: () => all<{ state: PaymentView["state"]; n: number; amount: string }>(
      "select case when state = 'held' and want = 'release' then 'releasing' when state = 'held' and want = 'refund' then 'refunding' else state end as state, count(*) as n, cast(sum(case when state = 'held' then cast(amount as integer) - cast(released as integer) - cast(refunded as integer) else cast(amount as integer) end) as text) as amount from till_payments group by 1",
    ),
    balance: () => reads.readContract({ address: asset, abi: tokenAbi, functionName: "balanceOf", args: [till.address] }),

    /** Records a verified payment before it settles. Runs inside the request's transaction, so it never half-exists. */
    hold({ taskId, quoteId, payload, block, agentWallet, specialist }: { taskId: string; quoteId: string; payload: unknown; block: bigint; agentWallet?: Address; specialist?: Specialist }): PaymentRow {
      const parsed = checked(payload);
      const id = paymentIdOf(parsed.authorization);
      const recipient = agentWallet === undefined ? null : getAddress(agentWallet);
      if (recipient === zeroAddress || recipient === till.address) throw new DeskError(409, "bad_payment", "The agent cannot receive this payment. Nothing was charged.");
      if (specialist) {
        const { agentId, fee } = specialist;
        const wallet = getAddress(specialist.wallet);
        if (!recipient || wallet === recipient || wallet === zeroAddress || wallet === till.address || typeof agentId !== "string" || !/^[1-9]\d{0,19}$/.test(agentId) ||
            typeof fee !== "string" || !/^[1-9]\d{0,77}$/.test(fee) || BigInt(fee) >= BigInt(parsed.authorization.value)) {
          throw new DeskError(409, "bad_payment", "The specialist or fee is invalid. Nothing was charged.");
        }
        if (specialistBusy(agentId)) throw new DeskError(409, "agent_unavailable", "The specialist is already working on another task. Nothing was charged.");
        specialist = { agentId, wallet, fee };
      }
      insert(id, taskId, quoteId, parsed.authorization.value, parsed, block, null, recipient, specialist);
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
      return setPayment(id, "pending", { state: "held", payer: payment.agent_wallet ? signer : who, settle_tx: hash });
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

    drive: (id: string) => drive(id, passHeads()),

    /** Decided movements that have not reached the chain since `before` (unix seconds), with the last send error. */
    stuck: (before: number) => all<PaymentRow>("select * from till_payments where state = 'held' and want is not null and updated_at < ? order by updated_at", before).map((payment) => ({ payment, error: live(payment.id)?.error ?? null })),

    /**
     * Decides the next step for a task's payment: toward `release` in total to its recipient and, when `final`, the rest back
     * to the payer. That is a seat's fee as its month is used, or what is left of it when the month is cut short.
     * `push` moves it; while a step is under way nothing more is decided, so the release and the refund of the rest go
     * one after the other, a pass apart. With a specialist, the whole plan is recorded at once. Pass the signed
     * specialist only when used, and include the fee in the total release in that case.
     */
    toward(taskId: string, release: bigint, final: boolean, reason: string, agentWallet?: Address, specialist?: Specialist): PaymentRow | null {
      const payment = all<PaymentRow>("select * from till_payments where task_id = ? and state = 'held' order by created_at", taskId).at(-1);
      if (!payment || payment.want) return payment ?? null;
      if (specialist && (specialist.agentId !== payment.specialist_id || getAddress(specialist.wallet) !== payment.specialist_wallet || specialist.fee !== payment.specialist_fee)) {
        throw new Error("The specialist does not match the signed payment.");
      }
      if (payment.specialist_id && (release !== 0n || specialist)) {
        const fee = BigInt(payment.specialist_fee!);
        const lead = release - (specialist ? fee : 0n);
        if (!final || agentWallet !== payment.agent_wallet || lead <= 0n || lead + fee > BigInt(payment.amount) || payment.lead_due) {
          throw new Error("The two-worker release does not match its wallet or prepaid limits.");
        }
        // The first decision wins even if a separate process has just started a release or refund.
        const due = { lead_due: lead.toString(), specialist_due: specialist ? payment.specialist_fee : "0", split_order: "refund_first" as const };
        const first = splitStep({ ...payment, ...due });
        run(`update till_payments set lead_due = ?, specialist_due = ?, split_order = ?, want = ?, want_amount = ?, reason = ?, updated_at = ?
          where id = ? and state = 'held' and want is null and lead_due is null`,
          due.lead_due, due.specialist_due, due.split_order, first.want, first.want_amount, reason, now(), payment.id);
        return get(payment.id)!;
      }
      const left = remaining(payment);
      const owed = release - BigInt(payment.released);
      const kind: MoveKind | null = owed > 0n ? "release" : final && left > 0n ? "refund" : null;
      if (!kind) return payment;
      return decide(taskId, kind, reason, kind === "release" && owed < left ? owed : left, agentWallet);
    },

    /**
     * One pass of the till's own loop: pushes every decided movement in turn, each until the chain shows it moved or it
     * fails for this pass. A movement can wait minutes for its receipt, so nothing else waits on this.
     */
    async push() {
      const heads = passHeads();
      for (const payment of all<PaymentRow>("select * from till_payments where state = 'held' and want is not null order by created_at")) {
        await drive(payment.id, heads).catch((error: Error) => log.warn("till: movement not done yet", { payment: payment.id, error }));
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
      const heads = passHeads();
      const inspect = async (payment: PaymentRow, auth: Authorization) => {
        const found = await arrival(auth, payment.block, head);
        if (anvil || !payment.agent_wallet || !found || "tx" in found) return found;
        // Voiding is irreversible. A payment missing from the tip can still return before expiry on the canonical chain.
        return arrival(auth, payment.block, (await heads(reads, chainId)).safe);
      };
      const seen = new Set<string>();
      for (const payment of all<PaymentRow>("select * from till_payments where state = 'pending' and created_at < ?", now() - SETTLE_GRACE)) {
        if (payment.bundle) {
          // A bundle's parts share one authorization: the chain is read once for them, and they move together.
          if (seen.has(payment.bundle)) continue;
          seen.add(payment.bundle);
        }
        const auth = (JSON.parse(payment.authorization) as { authorization: Authorization }).authorization;
        const found = await inspect(payment, auth).catch((error: Error) => {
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
