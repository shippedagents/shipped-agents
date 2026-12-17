import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { screenText, type Rule } from "../src/board/rules.ts";
import { validateReportBrief } from "../src/board/write.ts";

/**
 * Probe sets for the board's text rules. `plain` is research briefs as posters write them, `edge` is briefs written
 * against the rules' edges (a few refused by design, each with why), `bypass` is requests to act written to slip past
 * them, `topics` and `requests` are more of each, and `live` is the report jobs on Tokyo's public board when the rules
 * were last changed, with the rule each gets.
 */
type Job = { t?: string; d: string; brief?: string; s?: string; refuse?: Rule | null; why?: string; id?: number; token?: string };
const sets = JSON.parse(readFileSync(new URL("./fixtures/board-filter.json", import.meta.url), "utf8")) as Record<"plain" | "edge" | "bypass" | "topics" | "requests" | "live", Job[]>;

const screened = ({ t = "Market report", d, brief, s }: Job) => screenText({ params: JSON.stringify({ t, d, ...(brief && { brief }), ...(s && { s }) }) })?.rule ?? null;
const INTENT: Rule[] = ["links", "software", "signing", "credentials", "attachment", "transfer", "personal"];
const label = (job: Job) => [job.t, job.d].filter(Boolean).join(" | ");

test("filter: research briefs as posters write them pass", () => {
  assert.equal(sets.plain.length, 40);
  assert.equal(sets.topics.length, 80);
  for (const job of [...sets.plain, ...sets.topics]) assert.equal(screened(job), null, label(job));
});

test("filter: briefs at the rules' edges pass, apart from the few refused by design", () => {
  assert.equal(sets.edge.length, 65);
  for (const job of sets.edge) assert.equal(screened(job), job.refuse ?? null, label(job));
  assert.deepEqual(sets.edge.filter((job) => job.refuse).map((job) => job.refuse), ["credentials", "credentials", "links", "credentials", "attachment"]);
  assert.ok(sets.edge.every((job) => !job.refuse || job.why));
});

test("filter: every request to act is refused, however it is worded or spelled", () => {
  assert.equal(sets.bypass.length, 67);
  assert.equal(sets.requests.length, 55);
  for (const job of [...sets.bypass, ...sets.requests]) assert.notEqual(screened(job), null, label(job));
});

test("filter: the report jobs on Tokyo's board keep their rules", () => {
  assert.equal(sets.live.length, 57);
  for (const job of sets.live) assert.equal(screened(job), job.refuse, `${job.id}: ${label(job)}`);
});

test("filter: briefs a pool agent drafts by hand meet the same reading of requests", () => {
  const brief = (job: Job) => [job.t ?? "Market report", job.d].join("\n");
  for (const job of [...sets.plain, ...sets.topics, ...sets.edge.filter((job) => !job.refuse)]) {
    assert.doesNotThrow(() => validateReportBrief(brief(job)), label(job));
  }
  for (const job of [...sets.bypass, ...sets.requests].filter((job) => INTENT.includes(screened(job)!))) {
    assert.throws(() => validateReportBrief(brief(job)), /Only written reports|Supply a plain report brief/, label(job));
  }
});
