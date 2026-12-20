import { test } from "node:test";
import assert from "node:assert/strict";
import { scheduleProblem } from "../src/schedule.ts";
import { cadence, DAYS, upcoming } from "../web/schedule.ts";

const plan = { text: "Summarise the latest news.", days: ["mon", "wed"], times: ["09:00", "12:30"], timeZone: "Asia/Tokyo" };
const limits = { max: 5, perDay: 4, gap: 3600 };
const at = (utc: string) => Date.parse(utc) / 1000;

test("the review shows times in the selected zone and up to three runs in the paid period", () => {
  assert.equal(cadence(plan), "Mon, Wed at 09:00, 12:30 (Asia/Tokyo)");
  assert.equal(cadence({ ...plan, days: [...DAYS] }), "Every day at 09:00, 12:30 (Asia/Tokyo)");
  const now = at("2026-03-30T00:00Z");
  const end = at("2026-04-01T03:30Z");
  assert.deepEqual(upcoming(plan, now, end), [at("2026-03-30T03:30Z"), at("2026-04-01T00:00Z")]);
  assert.deepEqual(upcoming(plan, now, end + 604_800), [at("2026-03-30T03:30Z"), at("2026-04-01T00:00Z"), end]);
  assert.deepEqual(upcoming(plan, now, now + 60), []);
});

test("a clock change skips the wall-clock hour without dropping or doubling the previewed run", () => {
  const berlin = { ...plan, days: ["sun"], times: ["02:30"], timeZone: "Europe/Berlin" };
  assert.deepEqual(upcoming(berlin, at("2026-03-28T12:00Z"), at("2026-04-06T12:00Z")), [at("2026-03-29T01:30Z"), at("2026-04-05T00:30Z")]);
});

test("the same gap and daily limits apply before the wallet opens and on the desk", () => {
  assert.equal(scheduleProblem(plan, [plan], limits), null);
  assert.equal(scheduleProblem({ ...plan, times: ["12:00", "12:00"] }, [], limits)?.code, "bad_schedule");
  assert.equal(scheduleProblem({ ...plan, times: ["23:45", "00:30"] }, [], limits)?.code, "too_often");
  assert.equal(scheduleProblem({ ...plan, times: ["23:45", "00:45"] }, [], limits), null);
  assert.equal(scheduleProblem(plan, [plan, plan], limits)?.code, "too_often");
  assert.equal(scheduleProblem({ ...plan, days: ["fri"] }, [plan, plan], limits), null);
  assert.equal(scheduleProblem(plan, [plan], { ...limits, max: 1 })?.code, "too_many_schedules");
  assert.equal(scheduleProblem({ ...plan, timeZone: "Bad/Zone" }, [], limits)?.code, "bad_time_zone");
});
