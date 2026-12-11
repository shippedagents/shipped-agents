import { test } from "node:test";
import assert from "node:assert/strict";
import { checksReserve, deliverBy, editLimit, readingLimit, sendBackUntil, wrapUpAt } from "../src/checkclock.ts";

test("the checks' reserve is two readings at their limit and one rewrite turn, about seven minutes", () => {
  assert.equal(checksReserve({ readings: 2, rewrite: true }), 420);
  assert.equal(checksReserve({ readings: 0, rewrite: true }), 120, "code checks alone: the rewrite turn");
  assert.equal(checksReserve({ readings: 5, rewrite: true }), 420, "never more than two readings a report");
  assert.equal(checksReserve({ readings: 0, rewrite: false }), 0);
  assert.equal(checksReserve({ readings: 2, rewrite: true, edit: true }), 480, "the editing pass keeps a minute more");
});

test("the editing pass has a minute, less when the cutoff is nearer, and none under twenty seconds", () => {
  assert.equal(editLimit(10_000, 0), 60);
  assert.equal(editLimit(1_000, 900), 40, "the cutoff's margin comes first");
  assert.equal(editLimit(1_000, 925), null, "fifteen seconds is too little");
});

test("the wrap-up comes earlier by the checks' reserve, and never before the start", () => {
  assert.equal(wrapUpAt(1_000, 8_200), 6_760);
  assert.equal(wrapUpAt(1_000, 8_200, 420), 6_340);
  assert.equal(wrapUpAt(1_000, 1_300, 420), 1_000);
});

test("a reading gets the lesser of 150 seconds and the time left less a minute, and none with under 30", () => {
  assert.equal(readingLimit(10_000, 9_000), 150);
  assert.equal(readingLimit(10_000, 9_850), 90);
  assert.equal(readingLimit(10_000, 9_910), 30);
  assert.equal(readingLimit(10_000, 9_911), null);
  assert.equal(readingLimit(10_000, 10_100), null);
});

test("a report is sent back until a rewrite, the readings and a minute are left, and the final call to deliver comes a rewrite before that", () => {
  assert.equal(sendBackUntil(10_000, { readings: 0, rewrite: true }), 9_820);
  assert.equal(deliverBy(10_000, { readings: 0, rewrite: true }), 9_700);
  assert.equal(sendBackUntil(10_000, { readings: 2, rewrite: true }), 9_520);
  assert.equal(deliverBy(10_000, { readings: 2, rewrite: true }), 9_400);
});
