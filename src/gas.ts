import { AsyncLocalStorage } from "node:async_hooks";

/** What a transaction is sent for, as the operator's accounts book its gas. */
export type GasPurpose = "payment" | "job" | "engagement" | "evidence" | "till" | "sweep" | "rotation" | "registration" | "holding" | "sale" | "pool";

export interface GasUse {
  purpose: GasPurpose;
  taskId?: string | null;
  agentId?: string | null;
  release?: boolean;
  buyerRevoke?: { nonce: number; gas: bigint; gasPrice: bigint };
  evidence?: string;
  evidenceHash?: string;
  paymentId?: string;
}

const uses = new AsyncLocalStorage<GasUse>();

/** Books the gas of every transaction signed while `work` runs, and while what it starts runs, for `use`. */
export const spending = <T>(use: GasUse, work: () => T): T => uses.run(use, work);

/** What the transaction being signed now is for; null outside any `spending` call. */
export const spendingNow = (): GasUse | null => uses.getStore() ?? null;
