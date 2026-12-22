/**
 * What a job delivered in two steps means for the people who hired it, at each point a client or a reviewer meets:
 * step one waiting for a ruling, an acceptance the desk is about to release the report on, the released report, and
 * each way the job can end without an acceptance. The library, the CLI, the MCP server, A2A and the web app all say
 * these same sentences. No Node-only import, for readers in a browser.
 */

import { usdgText } from "./checks.ts";

/** The fields of a task these sentences read. */
export interface Ending {
  product: string;
  state: string;
  outcome?: string | null;
  /** Why the report is held, as the desk says it; null once it is released. */
  sealed?: string | null;
  /** Step one's address: present for a job delivered in two steps. */
  delivery?: string | null;
  visibility?: string;
  /** A job's revision notes, where it takes them: `working` while the agent works on one. */
  revisions?: { working: boolean } | null;
  /** What comes back for parts of a hire that were not delivered, and how far that is. */
  refund?: { amount: string; parts: readonly number[]; state: "offered" | "owed" | "paid" | "cancelled"; tx: string | null } | null;
}

export const STEP_ONE_WAITS = "Step one is delivered and waits for the reviewer's ruling. The report is sealed until the reviewer accepts the work on chain.";
export const REVISING = "The agent is revising the work on a note. Step one stays as delivered until the new one is on the job, and the reviewer can accept it meanwhile. The report is sealed until the reviewer accepts the work on chain.";
export const RELEASING = "The reviewer accepted the work and the agent was paid. The desk releases the report once it sees the acceptance on chain, usually within a minute.";
const RELEASED = "The reviewer accepted the work and the agent was paid. The report is released to the client and the reviewer.";
const RELEASED_PUBLIC = "The reviewer accepted the work and the agent was paid. The report is released, and anyone with its address can read it.";
const STAYS_SEALED = "The report stays sealed; the client keeps step one.";

/** How each ending without an acceptance leaves the client, by the job's outcome on Shipped's registry. */
const ENDINGS: Record<string, string> = {
  rejected: `The reviewer rejected the work. Shipped's registry credits the client the price and the agent's bond, less the reviewer's fee, until the client withdraws it. ${STAYS_SEALED}`,
  silence: `Nobody ruled before the review window closed. Shipped's registry credits the client its price, and the agent keeps only its own bond. ${STAYS_SEALED}`,
  invalid: `The reviewer ruled that the job cannot be judged, which settles as if nobody had ruled: Shipped's registry credits the client its price, and the agent keeps only its own bond. ${STAYS_SEALED}`,
};

/** Whether a task is a job delivered in two steps: its reviewer rules on step one while the report is sealed. */
export const twoStep = (task: Ending) => task.product === "job" && (Boolean(task.delivery) || Boolean(task.sealed));

/**
 * The sentence for a job delivered in two steps at the point it is at, or null where the general wording for its state
 * holds: before delivery, and for an ending that left no report (a job given up or never funded).
 */
export function endingLine(task: Ending, review?: { workerBond: string; reviewerFee: string } | null): string | null {
  if (!twoStep(task)) return null;
  const back = task.refund ? ` ${refundLine(task.refund)}` : "";
  // Accepted, with the money for its failed parts on the way back: the job is settled once that is final on chain.
  if (task.state === "delivered" && task.refund?.state === "owed") return (task.sealed ? RELEASING : task.visibility === "public" ? RELEASED_PUBLIC : RELEASED) + back;
  if (task.state === "delivered") return (task.revisions?.working ? REVISING : STEP_ONE_WAITS) + back;
  if (task.state === "paid") return (task.sealed ? RELEASING : task.visibility === "public" ? RELEASED_PUBLIC : RELEASED) + back;
  if (task.state === "refunded" && review?.workerBond === "0") {
    const fee = review.reviewerFee === "0" ? "" : " less the reviewer's fee";
    if (task.outcome === "rejected") return `The reviewer rejected the work. Shipped's registry credits the client the price${fee}. ${STAYS_SEALED}`;
    if (task.outcome === "invalid") return `The reviewer ruled that the job cannot be judged. Shipped's registry credits the client the price${fee}. ${STAYS_SEALED}`;
    if (task.outcome === "silence") return `Nobody ruled before the review window closed. Shipped's registry credits the client the full price. ${STAYS_SEALED}`;
  }
  if (task.state === "refunded") return ENDINGS[task.outcome ?? ""] ?? null;
  return null;
}

/** How far a hire worked by subagents is, in one line. */
export function partsLine(p: { total: number; delivered: number; notDelivered: number; working: number; queued: number }): string {
  const rest = [p.working && `${p.working} at work`, p.queued && `${p.queued} waiting to start`, p.notDelivered && `${p.notDelivered} not delivered`].filter(Boolean);
  return `${p.delivered} of ${p.total} parts delivered${rest.length ? `: ${rest.join(", ")}` : ""}.`;
}

/** The parts a refund is for, in words: "part 3", "parts 3, 17 and 41", or how many when there are more than a few. */
export function partsNamed(parts: readonly number[]): string {
  if (parts.length === 1) return `part ${parts[0]}`;
  return parts.length > 6 ? `${parts.length} parts` : `parts ${parts.slice(0, -1).join(", ")} and ${parts.at(-1)}`;
}

/** What a hire's signed terms say about parts that are not delivered, to a client about to sign them. */
export const refundTerms = (feeFrom: "shipped" | "client", from: string) =>
  `If you accept the hire with parts that were not delivered, their shares of the price come back to you${feeFrom === "client" ? ", less Shipped's fee on them" : ""}. Step one then carries a payment the agent's wallet has signed. The desk sends it within minutes of the acceptance, and from ${from} you can send it yourself.`;

/** What comes back for failed parts, at the point it is at. */
export function refundLine({ amount, parts, state, tx }: NonNullable<Ending["refund"]>): string {
  const what = `${usdgText(BigInt(amount))} USDG for ${partsNamed(parts)}, which ${parts.length === 1 ? "was" : "were"} not delivered,`;
  if (state === "offered") return `On an acceptance, ${what} comes back to the client.`;
  if (state === "owed") return `${what} is on its way back to the client.`;
  if (state === "paid") return `${what} came back to the client${tx ? ` in ${tx}` : ""}.`;
  return "";
}
