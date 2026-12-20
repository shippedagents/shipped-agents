import { twoStep, type Terms } from "./quote.ts";
import type { TaskRow } from "./store.ts";

/**
 * Why a job's report is still held, as a sentence for its client and reviewer, or null when it is released: a job
 * delivered in two steps keeps its report sealed on every route until the worker sees the chain show the work accepted.
 * A run, a seat and a job under terms from before v2 are released at delivery.
 */
export function sealedWhy(task: Pick<TaskRow, "id" | "outcome" | "report" | "released_at">, terms: Pick<Terms, "format" | "product"> & Partial<Pick<Terms, "review">>, publicUrl: string): string | null {
  if (!task.report || !twoStep(terms) || task.released_at !== null) return null;
  const stepOne = `Step one stays with the client, at ${publicUrl}/v1/tasks/${task.id}/delivery.`;
  switch (task.outcome) {
    case "rejected":
      if (terms.review?.workerBond === "0") return `The reviewer rejected the work. The report stays sealed, and the registry credits the client the price${terms.review.reviewerFee === "0" ? "" : " less the reviewer's fee"}. ${stepOne}`;
      return `The reviewer rejected the work, so the report stays sealed; the client was credited the price and the agent's bond. ${stepOne}`;
    case "silence":
      return `Nobody ruled before the review window closed, so the client was credited its price and the report stays sealed. ${stepOne}`;
    case "invalid":
      return `The reviewer ruled that the job cannot be judged, which settles as if nobody had ruled, so the report stays sealed. ${stepOne}`;
    case "accepted":
      return "The reviewer accepted the work on chain. The desk releases the report to the client and the reviewer within a minute.";
    case "conceded":
    case "unfunded":
      return `The job ended without an acceptance, so the report stays sealed. ${stepOne}`;
    default:
      return `The report is sealed until the reviewer accepts the work on chain; the desk releases it to the client and the reviewer within a minute of seeing the acceptance. The reviewer rules on step one, at ${publicUrl}/v1/tasks/${task.id}/delivery.`;
  }
}
