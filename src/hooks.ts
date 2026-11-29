import type { Hash } from "viem";
import type { TaskRow } from "./store.ts";

/**
 * Where the worker hands off to the desk. The worker runs the task; what a delivery or a failure means for money and
 * for who may read the report is the desk's business.
 */
export interface TaskHooks {
  /** What goes on the Shipped job as evidence for a report: the address and the keccak256 of what that address serves. */
  evidenceFor?: (task: TaskRow, report: string) => { uri: string; hash: Hash };
  /** Called once a task's report is stored. */
  delivered?: (task: TaskRow) => Promise<void>;
  /** Called once a task is marked failed. */
  failed?: (task: TaskRow, reason: string) => Promise<void>;
}
