import { test } from "node:test";
import assert from "node:assert/strict";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { emptyBuild, linkFor, linkOf, problemsOf, withLink, type Build } from "../web/console.ts";
import { changeLine, figureOf, PARTS, partWords, type FigureInput } from "../web/figure.ts";

const client = privateKeyToAccount(generatePrivateKey()).address;
const reviewer = privateKeyToAccount(generatePrivateKey()).address;
const NOW = 1_800_000_000;
const config = { engagementRegistry: "0x01", till: "0x02", revenueWallet: "0x03", prices: { jobMin: "1000000", jobMax: "10000000", run: "2000000", seat: "3000000" }, takesWork: true };
const brief = "Find the five largest x402 sellers on Base and list each with a source.";
const nothing = { signed: false, accepted: false, paid: false, active: false };

const input = (build: Build, over: Partial<FigureInput> = {}): FigureInput => ({ build, problems: problemsOf(build, { config, client, now: NOW }), limit: 20, network: "Robinhood Chain", wallet: "Up to 5 USDG a payment", hire: nothing, verdict: null, refused: null, now: NOW, ...over });
const job = (patch: Partial<Build["job"]> = {}): Build => ({ ...emptyBuild(), product: "job", brief, job: { ...emptyBuild().job, title: "Market scan", amount: "5", deadline: NOW + 7 * 86_400, ...patch } });
const statuses = (b: Build, over: Partial<FigureInput> = {}) => Object.fromEntries(PARTS.map((p) => [p.key, figureOf(input(b, over)).parts[p.key].status]));

test("figure: an empty build has no parts, and every part is named in the strip's order", () => {
  const f = figureOf(input(emptyBuild()));
  assert.deepEqual(PARTS.map((p) => p.key), ["frame", "head", "arms", "plates", "legs", "core", "stand"]);
  assert.deepEqual(Object.values(f.parts).map((p) => [p.target, p.status]), Array(7).fill([0, "absent"]));
  assert.deepEqual([f.state, f.dial.mode, f.labels.deliverable], ["draft", null, null]);
  assert.equal(partWords("head", f.parts.head), "Head: not fitted");
});

test("figure: a ready job fits every part but the stand, and the head and the core stay hollow until the desk accepts and the money is in", () => {
  const s = statuses(job());
  assert.deepEqual(s, { frame: "solid", head: "hollow", arms: "solid", plates: "absent", legs: "solid", core: "hollow", stand: "absent" });
  const f = figureOf(input(job()));
  assert.deepEqual([f.labels.deliverable, f.dial.mode, f.dial.hand], ["Market scan", "deadline", 0.5]);
  assert.deepEqual(statuses(job(), { hire: { ...nothing, signed: true } }), { ...s, stand: "hollow" }, "signed is Pending: the stand fits hollow");
  assert.deepEqual(statuses(job(), { hire: { signed: true, accepted: true, paid: true, active: false } }), { ...s, head: "solid", core: "solid", stand: "hollow" });
  assert.deepEqual(statuses(job(), { verdict: "accepted" }), { ...s, head: "solid" }, "the desk accepting the brief before signing makes the head solid, and nothing else");
  assert.equal(statuses(job(), { verdict: "declined" }).head, "struck", "a declined brief strikes the head");
  assert.equal(statuses({ ...job(), brief: "short", confirmed: ["brief"] }, { verdict: "declined" }).head, "struck", "the desk's decline shows over the brief's own problems");
  assert.equal(figureOf(input(job(), { hire: { ...nothing, signed: true, active: true } })).state, "active");
});

test("figure: a blocked step leaves its part hollow once confirmed, and absent before", () => {
  const blocked = job({ amount: "500" });
  assert.equal(statuses(blocked).legs, "absent");
  assert.equal(statuses({ ...blocked, confirmed: ["terms"] }).legs, "hollow");
  const unwritten = { ...job(), brief: "short" };
  assert.equal(statuses(unwritten).head, "absent");
  assert.equal(statuses({ ...unwritten, confirmed: ["brief"] }).head, "hollow");
});

test("figure: a seat has a plate per skill, solid for the catalog, hollow until an upload loads, struck for a refused folder", () => {
  const upload = { name: "price-notes", version: "1.0.0", hash: "0x01" as const, files: 3, warnings: 0, manifest: {} as never, state: "waiting" as const, reason: null };
  const seat: Build = { ...emptyBuild(), product: "seat", brief, skills: ["price-history"], uploads: [upload] };
  const f = figureOf(input(seat, { refused: "broken-skill" }));
  assert.deepEqual(f.plates.map((p) => [p.skill, p.source, p.status]), [["price-history", "catalog", "solid"], ["price-notes", "own", "hollow"], ["broken-skill", "own", "struck"]]);
  assert.equal(f.parts.plates.status, "struck");
  assert.deepEqual(f.labels.skills, { catalog: 1, own: 1, limit: 20 });
  assert.deepEqual([f.dial.mode, f.labels.deliverable], ["month", "Monthly seat"]);
  const loaded = figureOf(input({ ...seat, uploads: [{ ...upload, state: "loaded" }] }));
  assert.equal(loaded.parts.plates.status, "solid");
  assert.deepEqual(figureOf(input({ ...seat, product: "job" })).plates, [], "a job has no plates");
});

test("figure: the live line says what changed, once, and nothing when nothing did", () => {
  const a = figureOf(input(emptyBuild()));
  const b = figureOf(input({ ...emptyBuild(), product: "job" }));
  assert.match(changeLine(a, b)!, /^Frame fitted/);
  const c = figureOf(input(job()));
  assert.match(changeLine(b, c)!, /Head fitted: brief written, hollow until the desk accepts it/);
  assert.equal(changeLine(c, figureOf(input(job(), { verdict: "accepted" }))), "Head solid: the desk accepted the brief");
  assert.equal(changeLine(c, figureOf(input(job(), { verdict: "declined" }))), "Head struck: the desk declined the brief");
  assert.match(changeLine(c, figureOf(input(job(), { hire: { signed: true, accepted: true, paid: true, active: false } })))!, /Head solid: the desk accepted the brief\. .*Core filled: the money is in\. Stand fitted: signed, pending until the chain confirms/);
  assert.equal(changeLine(c, figureOf(input(job()))), null);
});

test("link: product, skills and terms go into the link, and the brief, a job's title and a run's docs address never do", () => {
  const b = job({ reviewer: "wallet", reviewerWallet: reviewer, visibility: "public" });
  const link = linkFor(b);
  assert.doesNotMatch(link, /brief|largest|Market|scan|title/i);
  assert.match(link, /product=job/);
  assert.match(link, /amount=5/);
  const back = withLink(emptyBuild(), linkOf(link, NOW));
  assert.deepEqual([back.product, back.brief, back.job.title], ["job", "", ""], "only what the link carries comes back");
  assert.deepEqual([back.job.amount, back.job.deadline, back.job.reviewer, back.job.reviewerWallet, back.job.visibility], ["5", NOW + 7 * 86_400, "wallet", reviewer, "public"]);
  const run: Build = { ...emptyBuild(), product: "run", brief, run: { docsUrl: "https://docs.secret.example", payees: `${reviewer}\nnope`, visibility: "parties" } };
  const runLink = linkFor(run);
  assert.doesNotMatch(runLink, /secret|docs/);
  assert.deepEqual(linkOf(runLink, NOW).run, { payees: reviewer, visibility: "parties" });
  const seat: Build = { ...emptyBuild(), product: "seat", brief, skills: ["price-history", "crm-lookup"] };
  assert.equal(linkFor(seat), "product=seat&skills=price-history,crm-lookup");
  assert.deepEqual(withLink({ ...emptyBuild(), brief: "kept" }, linkOf(linkFor(seat), NOW)).brief, "kept", "a link never touches what the client wrote");
  assert.deepEqual(linkOf("product=job&amount=1.2345678&due=-3&reviewer=nobody&report=open", NOW).job, {}, "values that are not terms are dropped");
});
