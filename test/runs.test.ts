import { after, test } from "node:test";
import assert from "node:assert/strict";
import fs, { existsSync, mkdtempSync, rmSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { notebook, notebookRoot } from "../src/notes.ts";
import type { TurnUsage } from "../src/prices.ts";
import { deliveryHash, openRuns, openUsage } from "../src/runs.ts";
import { sealer } from "../src/seal.ts";
import { openStore, type NewTask } from "../src/store.ts";

const made: string[] = [];
const dir = () => {
  const path = mkdtempSync(join(tmpdir(), "sa-runs-"));
  made.push(path);
  return path;
};
after(() => {
  for (const path of made) rmSync(path, { recursive: true, force: true });
});

const SEALER = sealer(new Uint8Array(32).fill(4));
const turn = (costNanos: number): TurnUsage => ({ model: "claude-opus-5-5", input: 100, output: 10, cacheRead: 0, write5m: 0, write1h: 0, webSearches: 0, webFetches: 0, costNanos });

test("usage between two times counts from the first up to the second, and rounds the cost once", () => {
  const usage = openUsage(new DatabaseSync(":memory:"));
  for (const [i, [at, nanos]] of [[99, 400], [100, 400], [150, 400], [200, 600]].entries()) usage.record(`t${i}`, "7", 1, turn(nanos!), at);
  usage.record("other", "8", 1, turn(1_000_000), 150);
  const between = usage.usageBetween("7", 100, 200);
  assert.equal(between.turns, 2, "the turn at 100 is in, the turn at 200 is out");
  assert.equal(between.costNanos, 800);
  assert.equal(between.costUsd, "0.000001");
  const subtracted = Number(usage.usageForAgent("7", 100).costUsd) - Number(usage.usageForAgent("7", 200).costUsd);
  assert.equal(subtracted, 0, "two rounded totals lose what one exact sum keeps");
});

test("a turn charged at an estimate counts in a task's and an agent's totals, and stays off a seat's bill", () => {
  const db = new DatabaseSync(":memory:");
  // A store from before the estimate was marked gets the column, and its turns count as measured.
  db.exec("create table run_usage (task_id text not null, agent_id text not null, turn integer not null, at integer not null, model text not null, input integer not null, output integer not null, cache_read integer not null, cache_write_5m integer not null, cache_write_1h integer not null, web_searches integer not null, web_fetches integer not null, cost_nanos integer not null, primary key (task_id, turn))");
  db.prepare("insert into run_usage values ('t1', '7', 1, 100, 'claude-opus-5-5', 100, 10, 0, 0, 0, 0, 0, 400)").run();
  const usage = openUsage(db);
  usage.record("t1", "7", 2, { ...turn(9_000), estimated: true }, 110);
  assert.equal(usage.usageFor("t1").costNanos, 9_400, "the operator's accounts read the estimate");
  assert.equal(usage.usageForAgent("7", 0).costNanos, 9_400);
  assert.deepEqual([usage.usageBetween("7", 0, 200).turns, usage.usageBetween("7", 0, 200).costNanos], [1, 400], "a seat's bill reads the measured turn alone");
  assert.equal(usage.consumedBetween("7", 0, 200), 9_400, "failed-use estimates still consume the allowance");
});

test("an unfinished request survives reopening the meter and is never added to an invoice", () => {
  const db = new DatabaseSync(":memory:");
  const usage = openUsage(db);
  const settle = usage.reserve("task", "7", 5_163_840_000, 100);
  assert.equal(openUsage(db).consumedFor("task"), 5_163_840_000);
  assert.equal(usage.consumedBetween("7", 100, 101), 5_163_840_000);
  assert.equal(usage.usageBetween("7", 0, 200).costNanos, 0);
  settle(1, { ...turn(120_000_000), webSearches: 2 });
  assert.throws(() => settle(1, turn(1)), /already metered/);
  assert.equal(usage.consumedFor("task"), 140_000_000, "the reservation is replaced by actual token and search costs");
  assert.equal(usage.usageBetween("7", 0, 200).costNanos, 120_000_000, "the existing token-only invoice remains measured");
  db.close();
});

test("a released hold leaves no usage, and the try after it is metered once", () => {
  const db = new DatabaseSync(":memory:");
  const usage = openUsage(db);
  const refused = usage.reserve("task", "7", 5_000_000, 100);
  refused.release();
  assert.equal(usage.consumedFor("task"), 0, "a request the service refused before it started costs nothing");
  assert.throws(() => refused(1, turn(1)), /already settled/);
  assert.throws(() => refused.release(), /already settled/);
  const sent = usage.reserve("task", "7", 5_000_000, 100);
  sent(1, turn(1_000_000));
  assert.equal(usage.consumedFor("task"), 1_000_000);
  assert.equal(usage.usageFor("task").turns, 1);
  db.close();
});

test("forget removes a task's sealed checkpoint, delivery and evidence, and nothing of other tasks", () => {
  const db = new DatabaseSync(":memory:");
  const runs = openRuns(db, SEALER, { publicUrl: "https://desk.example" });
  const state = { version: 1 as const, messages: [{ role: "user" as const, content: "The brief." }], started: [], results: {}, turns: 1, input: 1, output: 1, notices: [], finalTurns: 0, startedAt: 1 };
  for (const id of ["a", "b"]) {
    runs.save(id, state);
    runs.deliver(id, { summary: "Done.", body: "# Done", stuck: [] });
    runs.interim(id).add("call-1", "{}");
    runs.startReading(id, deliveryHash({ summary: "Done." }));
  }
  assert.equal(runs.remembered(["a", "b"]), 6);
  runs.forget(["a"]);
  assert.equal(runs.remembered(["a"]), 0);
  assert.equal(runs.exists("a"), false);
  assert.equal(runs.load("a"), null);
  assert.equal(runs.delivery("a"), null);
  assert.equal(runs.evidenceDocument("a", 1), null);
  assert.equal(runs.readings("a"), 0);
  assert.equal(runs.delivery("b")?.delivery.summary, "Done.");
  assert.equal(runs.remembered([]), 0);
});

test("the delivered tasks with work left are a job until it settles and any other task until its hooks ran, found without reading a hooked run", () => {
  const store = openStore(dir());
  const runs = openRuns(store.db, SEALER, { publicUrl: "https://desk.example" });
  const conversation = { version: 1 as const, messages: [{ role: "user" as const, content: "x".repeat(300_000) }], started: [], results: {}, turns: 9, input: 1, output: 1, notices: [], finalTurns: 0, startedAt: 1 };
  const add = (id: string, over: Partial<NewTask>, run: "hooked" | "unhooked" | null) => {
    store.tasks.add({ id, product: "seat", quote_id: `q-${id}`, engagement_id: null, agent_id: "7", client: "0x00000000000000000000000000000000000000c1", job_id: null, payment_key: null, signature: null, parent: "month", brief: null, state: "working", ...over });
    if (run) runs.save(id, conversation);
    if (run === "hooked") runs.markHooked(id);
  };
  add("job", { product: "job", job_id: "12", parent: null }, "hooked");
  add("fresh", {}, "unhooked");
  add("answered", {}, "hooked");
  add("at-work", {}, "unhooked");
  add("no-run", {}, null);
  for (const id of ["job", "fresh", "answered", "no-run"]) store.tasks.update(id, { state: "delivered", deliverable: "{}" });
  for (let i = 0; i < 50; i++) {
    add(`old-${i}`, {}, "hooked");
    store.tasks.update(`old-${i}`, { state: "delivered", deliverable: "{}" });
  }
  const read: string[] = [];
  const prepare = store.db.prepare.bind(store.db);
  store.db.prepare = (sql: string) => (read.push(sql), prepare(sql));
  assert.deepEqual(runs.deliveredOpen().map((t) => t.id).sort(), ["fresh", "job"], "a job until it settles, a message until its hooks ran");
  store.db.prepare = prepare;
  const plan = read.flatMap((sql) => (store.db.prepare(`explain query plan ${sql}`).all() as { detail: string }[]).map((r) => r.detail));
  assert.ok(plan.some((d) => /runs USING COVERING INDEX runs_unhooked/.test(d)), `the runs are read through the index alone: ${plan.join("; ")}`);
  assert.ok(!plan.some((d) => /^(SCAN|SEARCH) runs\b(?! USING COVERING INDEX runs_unhooked)/.test(d)), `no run's row, and so no saved conversation, is read: ${plan.join("; ")}`);
});

test("a note the disk cuts short leaves the old note in place", (t) => {
  const book = notebook(dir(), "seat-7", SEALER);
  book.write("plan", "Keep this.");
  const write = fs.writeSync;
  // The next write stops after ten bytes, then the disk is full.
  let calls = 0;
  t.mock.method(fs, "writeSync", (fd: number, data: Uint8Array, offset = 0) => {
    if (++calls === 1) return write(fd, data, offset, 10);
    throw Object.assign(new Error("ENOSPC: no space left on device, write"), { code: "ENOSPC" });
  });
  syncBuiltinESMExports();
  try {
    assert.throws(() => book.write("plan", "A longer plan that does not fit."), /ENOSPC/);
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  }
  assert.equal(book.read("plan"), "Keep this.");
  assert.deepEqual(book.list(), ["plan"]);
});

test("a notebook wipe removes every note and the notebook's folder", () => {
  const data = dir();
  const book = notebook(data, "seat-7", SEALER);
  book.write("plan", "Keep this.");
  book.write("contacts", "Acme.");
  assert.equal(book.wipe(), 2);
  assert.equal(existsSync(notebookRoot(data, "seat-7")), false);
  assert.deepEqual(notebook(data, "seat-7", SEALER).list(), []);
});

test("a reading is claimed before it runs and stored, sealed, under the hash of the delivery it read; a restart finds what became of it", () => {
  const path = join(dir(), "runs.db");
  const first = { summary: "The product answered.", body: "# Findings", stuck: [] };
  const rewritten = { ...first, body: "# Findings, rewritten" };
  let runs = openRuns(new DatabaseSync(path), SEALER, { publicUrl: "https://desk.example" });
  assert.equal(deliveryHash(first), deliveryHash({ stuck: [], body: "# Findings", summary: "The product answered." }), "the same delivery, whatever order its keys come in");
  assert.notEqual(deliveryHash(first), deliveryHash(rewritten));
  assert.equal(runs.reading("t", deliveryHash(first)), null);
  assert.equal(runs.startReading("t", deliveryHash(first)), true);
  assert.equal(runs.startReading("t", deliveryHash(first)), false, "a reading started is not started again");
  assert.deepEqual(runs.reading("t", deliveryHash(first)), { state: "started" });
  assert.equal(runs.storeReading("t", deliveryHash(first), { problems: ["Finding 1 found no support in the record."] }), true);
  assert.equal(runs.storeReading("t", deliveryHash(first), { problems: [] }), false, "a finished reading is not stored over");
  assert.equal(runs.storeReading("t", deliveryHash(rewritten), { problems: [] }), false, "only a reading this process started is finished");
  runs.startReading("t", deliveryHash(rewritten));
  assert.equal(runs.readings("t"), 2, "a reading started counts, finished or not");
  assert.equal(runs.readings("other"), 0);

  // A crash in the middle of the second reading: after the restart it is not run again, and it did not finish.
  runs = openRuns(new DatabaseSync(path), SEALER, { publicUrl: "https://desk.example" });
  assert.deepEqual(runs.reading("t", deliveryHash(first)), { state: "done", result: { problems: ["Finding 1 found no support in the record."] } });
  assert.deepEqual(runs.reading("t", deliveryHash(rewritten)), { state: "started" });
  assert.equal(runs.startReading("t", deliveryHash(rewritten)), false);
  assert.ok(!fs.readFileSync(path).includes("no support in the record"), "sealed on disk");

  // A stored reading that cannot be read back is said so, never thrown, and still counts.
  const other = openRuns(new DatabaseSync(path), sealer(new Uint8Array(32).fill(5)), { publicUrl: "https://desk.example" });
  assert.deepEqual(other.reading("t", deliveryHash(first)), { state: "unreadable" });
  assert.equal(other.readings("t"), 2);
  runs.forgetReadings("t");
  assert.equal(runs.readings("t"), 0);
});
