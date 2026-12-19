import type { DatabaseSync } from "node:sqlite";
import type { Hash } from "viem";
import type { Refund } from "./refund.ts";

/**
 * Every refund order an agent's wallet has signed for a hire's failed parts (src/refund.ts), until its number is spent:
 * `open` while the job is not settled or the number not spent, `paid` once the client of an accepted job was paid (by
 * the order, or by plain transfer when its number was spent without paying), `void` once the number was cancelled on a
 * job that owed nothing, `taken` when its holder sent one the job did not owe before that. Which it becomes is read from
 * the job and the chain each time, so this table only says where to look: a desk that stopped at any point carries on
 * from it.
 */
export interface RefundRow {
  task_id: string;
  delivery: number;
  agent_id: string;
  refund: string;
  state: "open" | "paid" | "void" | "taken";
  /** Each cancellation the desk has signed, comma-separated: whichever landed ended the order. */
  void_txs: string | null;
  /** The transaction that spent the number of an order its job owed without paying the client; the agent then pays by plain transfer. */
  cancelled_in: string | null;
  tx: string | null;
  at: number;
  ended_at: number | null;
}

const schema = (db: DatabaseSync) =>
  db.exec(`
    create table if not exists part_refunds (
      task_id text not null, delivery integer not null, agent_id text not null, refund text not null,
      state text not null default 'open', void_txs text, cancelled_in text, tx text, at integer not null, ended_at integer,
      primary key (task_id, delivery)
    );
    create index if not exists part_refunds_open on part_refunds(state, agent_id);
  `);

/**
 * Whether an agent's wallet still has an order out: it is not emptied, rotated or retired until each is spent. The bond
 * pool takes back no idle agent's surplus while it has one, and a bond it takes back leaves the orders' amounts in the
 * wallet (`refundsHeld`), so an order never finds it short.
 */
export function refundsOpen(db: DatabaseSync, agentId: string): boolean {
  schema(db);
  return db.prepare("select 1 from part_refunds where state = 'open' and agent_id = ? limit 1").get(agentId) !== undefined;
}

/** What an agent's open orders could draw on its wallet together, in USDG base units. */
export function refundsHeld(db: DatabaseSync, agentId: string): bigint {
  schema(db);
  return (db.prepare("select refund from part_refunds where state = 'open' and agent_id = ?").all(agentId) as { refund: string }[]).reduce((sum, r) => sum + BigInt((JSON.parse(r.refund) as Refund).amount), 0n);
}

/** What a client took with orders it sent on jobs that owed none, in USDG base units. */
export function takenBy(db: DatabaseSync, client: string): bigint {
  schema(db);
  return (db.prepare("select r.refund from part_refunds r join tasks t on t.id = r.task_id where r.state = 'taken' and lower(t.client) = lower(?)").all(client) as { refund: string }[]).reduce((sum, r) => sum + BigInt((JSON.parse(r.refund) as Refund).amount), 0n);
}

/** What a task shows of its refund: the order of one of its deliveries, or null when that one carries none. */
export function refundOfTask(db: DatabaseSync, taskId: string, delivery: number): RefundRow | null {
  schema(db);
  return (db.prepare("select * from part_refunds where task_id = ? and delivery = ?").get(taskId, delivery) as RefundRow | undefined) ?? null;
}

/** The order of a task that moved money: at most one does, since only the accepted delivery's is ever paid. */
export function paidRefund(db: DatabaseSync, taskId: string): RefundRow | null {
  schema(db);
  return (db.prepare("select * from part_refunds where task_id = ? and state = 'paid'").get(taskId) as RefundRow | undefined) ?? null;
}

export function openRefunds(db: DatabaseSync) {
  schema(db);
  return {
    /** Kept before the delivery that carries the order is posted on the job, so no order is ever out and not listed. */
    offer: (taskId: string, agentId: string, refund: Refund, now: number) =>
      void db.prepare("insert into part_refunds (task_id, delivery, agent_id, refund, at) values (?, ?, ?, ?, ?) on conflict do nothing").run(taskId, refund.delivery, agentId, JSON.stringify(refund), now),
    open: () => db.prepare("select * from part_refunds where state = 'open' order by at").all() as unknown as RefundRow[],
    taken: (since: number) => db.prepare("select * from part_refunds where state = 'taken' and ended_at >= ?").all(since) as unknown as RefundRow[],
    voiding: (taskId: string, delivery: number, tx: Hash) => void db.prepare("update part_refunds set void_txs = coalesce(void_txs || ',', '') || ? where task_id = ? and delivery = ?").run(tx, taskId, delivery),
    cancelled: (taskId: string, delivery: number, tx: Hash) => void db.prepare("update part_refunds set cancelled_in = ? where task_id = ? and delivery = ?").run(tx, taskId, delivery),
    /** Orders their jobs owed whose numbers were spent without paying the client: still open, or ended since `since`. */
    cancelledOwed: (since: number) => db.prepare("select * from part_refunds where cancelled_in is not null and (state = 'open' or ended_at >= ?)").all(since) as unknown as RefundRow[],
    end: (taskId: string, delivery: number, state: Exclude<RefundRow["state"], "open">, tx: Hash | null, now: number) =>
      void db.prepare("update part_refunds set state = ?, tx = ?, ended_at = ? where task_id = ? and delivery = ? and state = 'open'").run(state, tx, now, taskId, delivery),
  };
}
