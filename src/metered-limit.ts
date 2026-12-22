import { DeskError } from "./errors.ts";
import type { Store } from "./store.ts";

const count = "select count(*) as n from metered_admissions";

export function runCount({ db }: Pick<Store, "db">) {
  return Number(db.prepare(count).get()!.n);
}

export const runLimitReached = () => new DeskError(409, "run_limit", "The desk has reached its limit for metered runs. Nothing was charged.");

export function runBudget({ db }: Pick<Store, "db">, task: string, current: number | null) {
  const saved = db.prepare("select model_nanos from metered_admissions where task_id = ?").get(task)?.model_nanos;
  if (saved == null) return current;
  return current === null ? Number(saved) : Math.min(current, Number(saved));
}

/** The quote, task, payment hold and admission commit together. Refunds never return a slot; a payment that never arrived does (`releaseRun`). */
export function admitRun({ db }: Pick<Store, "db">, limit: number, task: string, payment: string, modelNanos: number | null) {
  const result = db.prepare(`insert into metered_admissions (task_id, payment_id, model_nanos) select ?, ?, ? where (${count}) < ?`).run(task, payment, modelNanos, limit);
  if (!result.changes) throw runLimitReached();
}

/** A held payment that lapsed or was called off unpaid ran nothing, so its slot goes to the next hire. */
export function releaseRun({ db }: Pick<Store, "db">, task: string) {
  db.prepare("delete from metered_admissions where task_id = ?").run(task);
}
