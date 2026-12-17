import { isAddressEqual, type Address, type Hash } from "viem";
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

export interface StepTx {
  operation: string;
  hash?: Hash;
}

/**
 * Takes a step once. The journal decides first: a transaction of this kind that has no receipt yet is waited for and one
 * that went through is not sent again. Only when none did is the job read on two chain readers and the transaction sent.
 * `send` writes it to the journal before it is signed and its hash before it is broadcast, so a restart lands here again,
 * and returns that hash.
 */
export async function takeStep({ step, job, txs, receipt, read, mine, send }: {
  step: Step;
  job: number;
  txs: StepTx[];
  receipt: (hash: Hash) => Promise<"success" | "reverted" | null>;
  read: (job: number) => Promise<Snapshot>;
  mine: { wallet: Address; reportHash: Hash; now: number };
  send: () => Promise<Hash | null>;
}) {
  // After the transaction, a reader that lags only leaves the status unknown: the journal already answers the next ask.
  const status = () => read(job).then((at) => at.status, () => null);
  for (const tx of txs.filter((t) => t.operation === step && t.hash)) {
    const outcome = await receipt(tx.hash!);
    if (outcome === null) return { step, job, state: "waiting" as const, hash: tx.hash!, status: null };
    if (outcome === "success") return { step, job, state: "done" as const, hash: tx.hash!, status: await status() };
  }
  const at = await read(job);
  const problem = stepState(step, at, mine);
  if (problem === "done") return { step, job, state: "done" as const, hash: null, status: at.status };
  requireBoard(problem === null, problem ?? "");
  const hash = await send();
  return { step, job, state: "sent" as const, hash, status: await status() };
}
