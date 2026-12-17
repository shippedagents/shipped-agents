import { isAddressEqual, type Address, type Hash } from "viem";
import { SendError } from "../chain.ts";
import type { Call } from "./chain.ts";
import { requireBoard } from "./contract.ts";
import type { Snapshot } from "./rules.ts";

/**
 * Tokyo's final job statuses: 3 paid, 4 refunded, 5 cancelled, 6 rejected. Matched on 17 December 2026 against
 * Tokyo's job API for jobs in each state (0 open, 1 accepted, 2 delivered, 7 rejection open to appeal), and on chain:
 * on a job at 6 the board refuses every settling call. A worker's bond stays held under appeal, escalation and any
 * status not listed here.
 */
export const SETTLED: readonly number[] = [3, 4, 5, 6];

const DELIVERED = 2;
const PAID = 3;
const REJECTED = 7;
/** The board's REVIEW_WINDOW: a delivery the poster has not decided this long after may be claimed. */
export const SILENCE = 72 * 3_600;
/** How long after a rejection its worker may appeal it to the board's guardian. */
export const APPEAL = 48 * 3_600;
/** The desk's clock may run this far from the chain's, so a step waits this much past a window and stops this much before one. */
const MARGIN = 300;

/** The two steps only the operator starts, from the wallet that delivered: a claim after the poster's silence, and an appeal of a rejection. */
export type Step = "claim" | "appeal";

const utc = (t: number) => new Date(t * 1000).toISOString().replace(/\.\d+Z$/, "Z");

/** Why the step cannot be taken on this job now, "done" when the board already shows its effect, or null when it can. */
export function stepState(step: Step, at: Snapshot, mine: { wallet: Address; reportHash: Hash; now: number }): string | null {
  if (!isAddressEqual(at.worker, mine.wallet) || at.deliverable !== mine.reportHash) return "The board does not show this agent's delivery on the job.";
  if (at.paused) return "The board is paused.";
  if (step === "claim") {
    if (at.status === PAID) return "done";
    if (at.status !== DELIVERED) return `The job is at status ${at.status}. Only a delivery the poster has not decided can be claimed.`;
    if (at.houseFunded) return "The poster is house-funded, and silence pays nothing on its jobs.";
    if (at.delivered === 0 || mine.now < at.delivered + SILENCE + MARGIN) return `The poster has until ${utc(at.delivered + SILENCE)} to decide. Claim after that.`;
    return null;
  }
  if (at.status !== REJECTED) return `The job is at status ${at.status}. Only a rejection still open to appeal can be appealed.`;
  if (at.disputed === 0 || mine.now + MARGIN > at.disputed + APPEAL) return `The appeal window closed at ${utc(at.disputed + APPEAL)}.`;
  return null;
}

/** One transaction in an agent's journal, in the shape both the pool board and the loop keep it. */
export interface StepTx {
  operation: string;
  wei: string;
  hash?: Hash;
  /** The nonce it was signed with, to tell when it can no longer land. */
  nonce?: number;
  /** When it was signed for, in seconds. */
  at?: number;
  /** The node refused the broadcast, so it never reached the chain. */
  refused?: true;
  /** The operator's, for an appeal. */
  reason?: string;
}

/** The agent's wallet, as a step needs it. */
export interface StepWallet {
  receipt: (hash: Hash) => Promise<"success" | "reverted" | null>;
  standing: (hash: Hash, nonce?: number) => Promise<"held" | "passed" | "free">;
  send: (call: Call, reserve: (wei: bigint) => void, record: (hash: Hash, nonce: number) => void) => Promise<void>;
}

/**
 * How long after signing a transaction the desk's node does not have, at a nonce nothing waits at, counts as on its
 * way. The desk's own queue gives such a nonce back after a minute; a restart frees it at once.
 */
const QUIET = 120;

/**
 * Takes a step once. The journal decides first: a transaction of this kind that went through is not sent again, and one
 * with no receipt yet is waited for while it can still land. One the node refused, one that reverted and one that can
 * no longer land (another transaction took its nonce, or none ever reached the node) are passed over. Only then is the
 * job read on two chain readers and a transaction sent, written to `txs` before it is signed and given its hash before
 * it is broadcast. `persist` stores `txs` each time, so a restart lands here again.
 */
export async function takeStep({ step, job, reason, txs, persist, wallet, read, mine, clock }: {
  step: Step;
  job: number;
  reason?: string;
  txs: StepTx[];
  persist: () => void;
  wallet: StepWallet;
  read: (job: number) => Promise<Snapshot>;
  mine: { wallet: Address; reportHash: Hash; now: number };
  /** The time a transaction is signed, which may be a while after the step starts when the wallet's queue is busy. */
  clock: () => number;
}) {
  // After the transaction, a reader that lags only leaves the status unknown: the journal already answers the next ask.
  const status = () => read(job).then((at) => at.status, () => null);
  for (const tx of txs) {
    if (tx.operation !== step || !tx.hash || tx.refused) continue;
    const outcome = await wallet.receipt(tx.hash);
    if (outcome === "success") return { step, job, state: "done" as const, hash: tx.hash, status: await status() };
    if (outcome === null && await mayLand(tx, wallet, mine.now)) return { step, job, state: "waiting" as const, hash: tx.hash, status: null };
  }
  const at = await read(job);
  const problem = stepState(step, at, mine);
  if (problem === "done") return { step, job, state: "done" as const, hash: null, status: at.status };
  requireBoard(problem === null, problem ?? "");
  const tx: StepTx = { operation: step, wei: "0", at: mine.now, ...(reason && { reason }) };
  try {
    await wallet.send({ operation: step, job }, (wei) => {
      tx.wei = String(wei);
      txs.push(tx);
      persist();
    }, (hash, nonce) => {
      Object.assign(tx, { hash, nonce, at: clock() });
      persist();
    });
  } catch (error) {
    if (refusedSend(error, tx)) persist();
    throw error;
  }
  return { step, job, state: "sent" as const, hash: tx.hash ?? null, status: await status() };
}

export type StepResult = Awaited<ReturnType<typeof takeStep>>;

/**
 * Whether a journalled transaction with no receipt can still land. One journalled before nonces were, with no nonce to
 * check, can while the desk's node has it; one with no time either is older than any wait.
 */
export async function mayLand(tx: StepTx, wallet: Pick<StepWallet, "standing">, now: number) {
  if (tx.refused || !tx.hash) return false;
  const where = await wallet.standing(tx.hash, tx.nonce);
  return where === "held" || (where === "free" && now - (tx.at ?? 0) <= QUIET);
}

/** Marks a journalled transaction the node refused to take, which never reached the chain. True when it did. */
export function refusedSend(error: unknown, tx: StepTx): boolean {
  if (!(error instanceof SendError) || error.code !== "rejected" || !tx.hash || error.hash !== tx.hash) return false;
  tx.refused = true;
  return true;
}
