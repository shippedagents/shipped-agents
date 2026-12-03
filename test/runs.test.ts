import { after, test } from "node:test";
import assert from "node:assert/strict";
import fs, { existsSync, mkdtempSync, rmSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { notebook, notebookRoot } from "../src/notes.ts";
import type { TurnUsage } from "../src/prices.ts";
import { openRuns, openUsage } from "../src/runs.ts";
import { sealer } from "../src/seal.ts";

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

test("forget removes a task's sealed checkpoint, delivery and evidence, and nothing of other tasks", () => {
  const db = new DatabaseSync(":memory:");
  const runs = openRuns(db, SEALER, { publicUrl: "https://desk.example" });
  const state = { version: 1 as const, messages: [{ role: "user" as const, content: "The brief." }], started: [], results: {}, turns: 1, input: 1, output: 1, notices: [], finalTurns: 0, startedAt: 1 };
  for (const id of ["a", "b"]) {
    runs.save(id, state);
    runs.deliver(id, { summary: "Done.", body: "# Done", stuck: [] });
    runs.interim(id).add("call-1", "{}");
  }
  assert.equal(runs.remembered(["a", "b"]), 4);
  runs.forget(["a"]);
  assert.equal(runs.remembered(["a"]), 0);
  assert.equal(runs.exists("a"), false);
  assert.equal(runs.load("a"), null);
  assert.equal(runs.delivery("a"), null);
  assert.equal(runs.evidenceDocument("a", 1), null);
  assert.equal(runs.delivery("b")?.delivery.summary, "Done.");
  assert.equal(runs.remembered([]), 0);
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
