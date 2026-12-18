/**
 * What a job delivered in two steps means for the people who hired it, at each point a client or a reviewer meets:
 * step one waiting for a ruling, an acceptance the desk is about to release the report on, the released report, and
 * each way the job can end without an acceptance. The library, the CLI, the MCP server, A2A and the web app all say
 * these same sentences. No Node-only import, for readers in a browser.
 */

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
export function endingLine(task: Ending): string | null {
  if (!twoStep(task)) return null;
  if (task.state === "delivered") return task.revisions?.working ? REVISING : STEP_ONE_WAITS;
  if (task.state === "paid") return task.sealed ? RELEASING : task.visibility === "public" ? RELEASED_PUBLIC : RELEASED;
  if (task.state === "refunded") return ENDINGS[task.outcome ?? ""] ?? null;
  return null;
}

/** How far a hire worked by subagents is, in one line. */
export function partsLine(p: { total: number; delivered: number; notDelivered: number; working: number; queued: number }): string {
  const rest = [p.working && `${p.working} at work`, p.queued && `${p.queued} waiting to start`, p.notDelivered && `${p.notDelivered} not delivered`].filter(Boolean);
  return `${p.delivered} of ${p.total} parts delivered${rest.length ? `: ${rest.join(", ")}` : ""}.`;
}
