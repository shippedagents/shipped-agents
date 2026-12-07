import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { IllegalMove, MOVES, openStore, outcomeOf, TASK_STATES, type NewTask } from "../src/store.ts";

const task = (over: Partial<NewTask> = {}): NewTask => ({ id: crypto.randomUUID(), product: "run", quote_id: crypto.randomUUID(), engagement_id: null, agent_id: "1", client: "0x00000000000000000000000000000000000000c1", job_id: null, payment_key: null, signature: null, parent: null, brief: null, state: "paying", ...over });

test("a settled job's outcome tells a rejection from a ruling that it cannot be judged and from an overturned ruling", () => {
  const ruled = (ruling: number, remainderBps: number, overturned = false, ruledBy = "0x00000000000000000000000000000000000000aa") => outcomeOf({ ruling, remainderBps, overturned, ruledBy });
  assert.equal(ruled(1, 10_000), "accepted");
  assert.equal(ruled(2, 0), "rejected");
  assert.equal(ruled(4, 909), "invalid");
  assert.equal(ruled(5, 0), "conceded");
  assert.equal(ruled(6, 909, false, "0x0000000000000000000000000000000000000000"), "silence");
  assert.equal(ruled(2, 0, true), "overturned", "an acceptance a panel reversed is not the client's rejection");
  assert.equal(ruled(1, 10_000, true), "accepted", "a rejection a panel reversed pays the agent");
});

test("a desk that adds the release column marks every task already delivered as released, and nothing else", () => {
  const dir = mkdtempSync(join(tmpdir(), "sa-store-"));
  const before = openStore(dir);
  const [delivered, working] = [task({ state: "working" }), task({ state: "working" })];
  before.tasks.add(delivered);
  before.tasks.add(working);
  before.tasks.update(delivered.id, { state: "delivered", report: "{}" });
  before.db.close();
  // The database as a desk from before two-step delivery left it.
  const old = new DatabaseSync(join(dir, "desk.sqlite"));
  old.exec("alter table tasks drop column released_at");
  old.close();
  const after = openStore(dir);
  assert.ok(after.tasks.get(delivered.id)!.released_at !== null, "a report delivered whole stays readable");
  assert.equal(after.tasks.get(working.id)!.released_at, null);
  const again = task({ state: "working" });
  after.tasks.add(again);
  after.tasks.update(again.id, { state: "delivered", report: "{}" });
  assert.equal(after.tasks.get(again.id)!.released_at, null, "the mark is made once, when the column comes, never for a later delivery");
});

test("a task moves only along the lifecycle, and each move is recorded", () => {
  const store = openStore(mkdtempSync(join(tmpdir(), "sa-store-")));
  const t = task();
  store.tasks.add(t);
  assert.throws(() => store.tasks.update(t.id, { state: "delivered" }), IllegalMove);
  store.tasks.update(t.id, { state: "opening" });
  store.tasks.update(t.id, { attempts: 2, next_at: 99 });
  store.tasks.update(t.id, { state: "failed", error: "The engagement could not be recorded." });
  const failed = store.tasks.get(t.id)!;
  assert.equal(failed.failed_from, "opening");
  assert.equal(failed.attempts, 0, "a move resets the step's tries");
  assert.deepEqual(store.tasks.events(t.id).map((e) => [e.from_state, e.to_state]), [[null, "paying"], ["paying", "opening"], ["opening", "failed"]]);
  assert.equal(store.tasks.events(t.id).at(-1)!.note, "The engagement could not be recorded.");
  assert.throws(() => store.tasks.update(t.id, { state: "delivered" }), /cannot move from failed to delivered/);
  for (const end of ["paid", "refunded", "ended", "failed"] as const) assert.deepEqual(MOVES[end], [], `${end} is final`);
  assert.ok(TASK_STATES.every((s) => MOVES[s].every((next) => TASK_STATES.includes(next))));
});

test("a job ends refunded only with its outcome, written by the move that refunds it", () => {
  const store = openStore(mkdtempSync(join(tmpdir(), "sa-store-")));
  const t = task({ product: "job", job_id: "7", state: "awaiting_funds" });
  store.tasks.add(t);
  assert.throws(() => store.tasks.move(t.id, "awaiting_funds", "refunded"), new RegExp(`^Error: Task ${t.id} ends refunded only with its outcome\\.$`));
  assert.equal(store.tasks.get(t.id)!.state, "awaiting_funds");
  store.tasks.move(t.id, "awaiting_funds", "refunded", { outcome: "conceded" });
  assert.deepEqual([store.tasks.get(t.id)!.state, store.tasks.get(t.id)!.outcome], ["refunded", "conceded"]);
  assert.deepEqual(store.tasks.openOutcomes(), [], "so no refunded job waits for one");
});

test("a move only happens from the state the caller saw, so two callers never both make it", () => {
  const store = openStore(mkdtempSync(join(tmpdir(), "sa-store-")));
  const t = task();
  store.tasks.add(t);
  assert.equal(store.tasks.move(t.id, "paying", "opening"), true);
  assert.equal(store.tasks.move(t.id, "paying", "opening"), false);
  assert.equal(store.tasks.get(t.id)!.state, "opening");
});

test("a transaction rolls back every write when one fails, nested ones included", () => {
  const store = openStore(mkdtempSync(join(tmpdir(), "sa-store-")));
  const a = task();
  assert.throws(() =>
    store.tx(() => {
      store.tasks.add(a);
      store.tx(() => store.tasks.update(a.id, { state: "opening" }));
      throw new Error("then something failed");
    }),
  );
  assert.equal(store.tasks.get(a.id), undefined);
});

test("a commit that fails throws its own error, and the next transactions still work", () => {
  const store = openStore(mkdtempSync(join(tmpdir(), "sa-store-")));
  store.db.exec("pragma foreign_keys = on; create table parents (id text primary key); create table children (parent text references parents(id) deferrable initially deferred)");
  assert.throws(() => store.tx(() => store.db.exec("insert into children values ('missing')")), /FOREIGN KEY constraint failed/);
  assert.equal(store.db.isTransaction, false);
  assert.equal(store.tx(() => 1), 1);
  const t = task();
  store.tasks.add(t);
  assert.equal(store.tasks.get(t.id)!.state, "paying");
  assert.equal(store.tx(() => store.tx(() => 2)), 2, "savepoints are named from zero again");
});

test("a data directory from an older build gains the new columns when it opens", () => {
  const dir = mkdtempSync(join(tmpdir(), "sa-store-"));
  const old = new DatabaseSync(join(dir, "desk.sqlite"));
  old.exec("create table tasks (id text primary key, product text not null, quote_id text not null unique, engagement_id text, agent_id text not null, client text not null, job_id text, payment_key text unique, signature text, parent text, brief text, state text not null, deliverable text, report text, error text, created_at integer not null, updated_at integer not null)");
  old.exec("insert into tasks values ('t1', 'run', 'q1', null, '1', '0xc1', null, null, null, null, null, 'working', null, null, null, 1, 1)");
  old.close();
  const store = openStore(dir);
  const row = store.tasks.get("t1")!;
  assert.equal(row.attempts, 0);
  assert.equal(row.envelope, null);
  store.tasks.update("t1", { state: "delivered", report: "{}" });
  assert.equal(store.tasks.get("t1")!.state, "delivered");
});
