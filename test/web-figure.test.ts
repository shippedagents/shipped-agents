import { test } from "node:test";
import assert from "node:assert/strict";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { arrival, buildOf, draftOf, emptyBuild, linkFor, linkOf, problemsOf, progressLine, progressOf, requestOf, restoreBuild, sameRequest, withFigure, withLink, type Build } from "../web/console.ts";
import { isSeed } from "../src/figure/kit.ts";
import { KIT_VERSION } from "../src/figure/version.ts";
import { figureOf, type FigureInput, type PartKey } from "../web/figure.ts";

const client = privateKeyToAccount(generatePrivateKey()).address;
const reviewer = privateKeyToAccount(generatePrivateKey()).address;
const NOW = 1_800_000_000;
const config = { engagementRegistry: "0x01", till: "0x02", revenueWallet: "0x03", prices: { jobMin: "1000000", jobMax: "10000000", run: "2000000", seat: "3000000" }, takesWork: true };
const brief = "Find the five largest x402 sellers on Base and list each with a source.";
const nothing = { accepted: false, paid: false };
const KEYS: PartKey[] = ["head", "torso", "arms", "shoulders", "hips", "legs", "core"];

const input = (build: Build, over: Partial<FigureInput> = {}): FigureInput => ({ build, problems: problemsOf(build, { config, client, now: NOW }), hire: nothing, verdict: null, refused: null, ...over });
const job = (patch: Partial<Build["job"]> = {}): Build => ({ ...emptyBuild(), product: "job", brief, job: { ...emptyBuild().job, title: "Market scan", amount: "5", deadline: NOW + 7 * 86_400, ...patch } });
const statuses = (b: Build, over: Partial<FigureInput> = {}) => Object.fromEntries(KEYS.map((k) => [k, figureOf(input(b, over)).parts[k].status]));
const upload = { name: "price-notes", version: "1.0.0", hash: "0x01" as const, files: 3, warnings: 0, manifest: {} as never, state: "waiting" as const, reason: null };

test("figure: an empty build draws nothing", () => {
  const f = figureOf(input(emptyBuild()));
  assert.deepEqual(Object.values(f.parts).map((p) => [p.target, p.status]), Array(7).fill([0, "absent"]));
  assert.deepEqual(f.fittings, []);
});

test("figure: every state of each step maps to its parts, in pairs", () => {
  // The brief orders the head and the torso, always together.
  const written = statuses(job());
  assert.deepEqual([written.head, written.torso], ["hollow", "hollow"], "written and unchecked: hollow");
  assert.deepEqual([statuses(job(), { verdict: "accepted" }).head, statuses(job(), { verdict: "accepted" }).torso], ["solid", "solid"]);
  assert.deepEqual([statuses(job(), { verdict: "declined" }).head, statuses(job(), { verdict: "declined" }).torso], ["struck", "struck"]);
  assert.equal(statuses({ ...job(), brief: "short", confirmed: ["brief"] }, { verdict: "declined" }).torso, "struck", "the desk's decline shows over the brief's own problems");
  const unwritten = { ...job(), brief: "short" };
  assert.deepEqual([statuses(unwritten).head, statuses(unwritten).torso], ["absent", "absent"]);
  assert.deepEqual([statuses({ ...unwritten, confirmed: ["brief"] }).head, statuses({ ...unwritten, confirmed: ["brief"] }).torso], ["hollow", "hollow"]);
  assert.equal(statuses({ ...emptyBuild(), brief }).head, "hollow", "a brief written before the engagement is chosen already orders the head");

  // The skills order the arms and the shoulder guards: a pick, an upload or Continue answers the step.
  assert.deepEqual([written.arms, written.shoulders], ["absent", "absent"], "a job with no pick and the step not confirmed");
  assert.deepEqual([statuses({ ...job(), confirmed: ["skills"] }).arms, statuses({ ...job(), confirmed: ["skills"] }).shoulders], ["solid", "solid"], "Continue with no skill answers it");
  assert.equal(statuses({ ...job(), skills: ["price-history"] }).arms, "solid");
  assert.equal(statuses({ ...job(), skills: Array.from({ length: 21 }, (_, i) => `s${i}`) }).arms, "hollow", "a blocked skills step leaves them hollow");
  const run: Build = { ...emptyBuild(), product: "run", brief, run: { docsUrl: "https://docs.example.com", payees: "", visibility: "public" } };
  assert.deepEqual([statuses(run).arms, statuses(run).shoulders], ["solid", "solid"], "a run takes no skills, so choosing it answers the step");
  assert.equal(statuses({ ...emptyBuild(), skills: ["price-history"] }).arms, "absent", "no engagement, no arms");

  // The terms order the hips and the legs.
  assert.deepEqual([written.hips, written.legs], ["solid", "solid"]);
  const blocked = job({ amount: "500" });
  assert.deepEqual([statuses(blocked).hips, statuses(blocked).legs], ["absent", "absent"]);
  assert.deepEqual([statuses({ ...blocked, confirmed: ["terms"] }).hips, statuses({ ...blocked, confirmed: ["terms"] }).legs], ["hollow", "hollow"]);
  assert.equal(statuses({ ...emptyBuild(), product: "seat" }).legs, "solid", "a seat's month needs no answer");
});

test("figure: the core lights only when the money is in, and nothing else does", () => {
  const recorded = { accepted: true, paid: false };
  assert.equal(statuses(emptyBuild()).core, "absent");
  assert.equal(statuses(job()).core, "hollow");
  assert.equal(statuses(job(), { verdict: "accepted" }).core, "hollow", "an accepted brief is not money");
  assert.equal(statuses(job(), { hire: recorded }).core, "hollow", "a recorded engagement is not money");
  assert.equal(statuses(job(), { hire: { ...recorded, paid: true } }).core, "solid");
  const lit = Object.entries(statuses(job(), { hire: { ...recorded, paid: true } })).filter(([, s]) => s === "solid").map(([k]) => k);
  assert.deepEqual(lit, ["head", "torso", "hips", "legs", "core"], "paying changes the core and the brief's accepted state, nothing more");
});

test("figure: a fitting per skill, solid for the catalog, hollow until an upload loads, struck for a refused folder", () => {
  const seat: Build = { ...emptyBuild(), product: "seat", brief, skills: ["price-history"], uploads: [upload] };
  const f = figureOf(input(seat, { refused: "broken-skill" }));
  assert.deepEqual(f.fittings.map((p) => [p.skill, p.source, p.status]), [["price-history", "catalog", "solid"], ["price-notes", "own", "hollow"], ["broken-skill", "own", "struck"]]);
  assert.deepEqual(figureOf(input({ ...seat, product: "job" })).fittings.map((x) => x.skill), ["price-history"], "a job's fittings are its catalog skills only");
  assert.deepEqual(figureOf(input({ ...seat, product: "run" })).fittings, [], "a run has none");
});

test("the live line: each change to the order once, in the build sheet's words, and nothing for what was only typed", () => {
  const unsigned = { signed: false, recorded: false, paid: false, active: false };
  const at = (b: Build, hire = unsigned) => progressOf(b, problemsOf(b, { config, client, now: NOW }), hire);
  const line = (a: Build, b: Build, hire = unsigned) => progressLine(at(a), at(b, hire));
  const accepted = { decision: "accepted" as const, code: "accepted", reason: "A clear one-off job.", change: null, deliverable: "A list", by: "model" as const, complete: true, unreviewed: null };
  const declined = { ...accepted, decision: "declined" as const, code: "standing", reason: "This is standing work.", change: "Ask for one report." };
  const checked = (b: Build, advice: typeof accepted | typeof declined): Build => ({ ...b, check: { for: draftOf(b)!, advice } });

  assert.equal(line(emptyBuild(), { ...emptyBuild(), product: "job" }), "Engagement: a job");
  assert.equal(line({ ...emptyBuild(), product: "job" }, { ...emptyBuild(), product: "seat", renew: "7" }), "Engagement: the renewal of seat 7");
  assert.equal(line(job(), { ...job(), product: null }), "Engagement cleared");
  assert.equal(line({ ...job(), brief: "" }, job()), null, "a brief typed in is the client's own doing");
  assert.equal(line(job({ amount: "" }), job()), "Terms set");
  assert.equal(line(job(), job({ amount: "500" })), "Terms need a fix");
  assert.equal(line(job(), { ...job(), skills: ["price-history", "crm-lookup"] }), "2 skills chosen");
  assert.equal(line({ ...job(), skills: ["price-history"] }, job()), "No skills chosen");
  const seat: Build = { ...emptyBuild(), product: "seat", brief, uploads: [upload] };
  assert.equal(line(seat, { ...seat, uploads: [{ ...upload, state: "loaded" }] }), "Skill loaded: price-notes");
  assert.equal(line(job(), job(), { ...unsigned, signed: true }), "Signed, pending until the hire is recorded");
  assert.equal(line(job(), job(), { signed: true, recorded: true, paid: true, active: false }), "Brief accepted by the desk. Payment in", "a recorded hire's brief was accepted");
  assert.equal(line(seat, seat, { signed: true, recorded: true, paid: true, active: true }), "Brief accepted by the desk. Seat active");
  assert.equal(line(job(), job()), null);

  // The desk's answer on the brief, in the words the build sheet gives it.
  assert.equal(line(job(), checked(job(), accepted)), "Brief accepted by the desk");
  assert.equal(line(job(), checked(job(), declined)), "Brief declined by the desk: This is standing work. Ask for one report.");
  assert.equal(line(checked(job(), accepted), { ...checked(job(), accepted), brief: `${brief} Today.` }), null, "an edit sets the answer aside without a word");

  // The open step speaks for itself: its own changes are left out of the line, and the rest still said.
  const open = (a: Build, b: Build, step: Parameters<typeof progressLine>[2], hire = unsigned) => progressLine(at(a), at(b, hire), step);
  assert.equal(open(job(), checked(job(), accepted), "brief"), null);
  assert.equal(open(job(), checked(job(), accepted), "skills"), "Brief accepted by the desk");
  assert.equal(open(job({ amount: "" }), job(), "terms"), null);
  assert.equal(open(job(), { ...job(), skills: ["price-history"] }, "skills"), null);
  assert.equal(open(emptyBuild(), { ...emptyBuild(), product: "job" }, "engagement"), null);
  assert.equal(open(job(), job(), "review", { signed: true, recorded: true, paid: true, active: false }), "Brief accepted by the desk", "signing and paying are read in the hire's own progress");
  assert.equal(open(seat, seat, "review", { signed: true, recorded: true, paid: true, active: true }), "Brief accepted by the desk. Seat active");

  for (const words of [line(emptyBuild(), job()), line(job(), job({ amount: "500" })), line(seat, { ...seat, uploads: [{ ...upload, state: "loaded" }] })]) assert.doesNotMatch(words ?? "", /fitted|hollow|struck|part|fitting|body|head|torso|arm|leg|core/i);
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

test("the agent's seed: a draft id pinned with its kit version, kept in the browser, carried by the link and the quote request, and back", () => {
  const b = withFigure(job());
  assert.ok(isSeed(b.figure!.id));
  assert.equal(b.figure!.kit, KIT_VERSION);
  assert.deepEqual(withFigure(b).figure, b.figure, "a build keeps its agent");
  assert.notEqual(withFigure(job()).figure!.id, b.figure!.id, "a new build draws a new agent");
  assert.deepEqual(restoreBuild(JSON.parse(JSON.stringify(b)), NOW).figure, b.figure, "the same agent after a reload");
  for (const bad of [{ id: b.figure!.id.toUpperCase(), kit: KIT_VERSION }, { id: b.figure!.id, kit: 0 }, { id: b.figure!.id, kit: 3 }, { id: b.figure!.id, kit: KIT_VERSION + 1 }, { id: "order-1", kit: KIT_VERSION }, "x"]) assert.equal(restoreBuild({ ...b, figure: bad }, NOW).figure, null, JSON.stringify(bad));
  assert.equal(linkOf(`product=job&figure=${b.figure!.id}&kit=3`, NOW).figure, undefined, "a link naming a kit version that holds no agents draws anew");

  const link = linkFor(b);
  assert.match(link, new RegExp(`figure=${b.figure!.id}&kit=${KIT_VERSION}$`));
  assert.equal(linkFor(withFigure(emptyBuild())), "", "an empty build's address stays bare");
  assert.deepEqual(arrival(withFigure(emptyBuild()), link, NOW).build.figure, b.figure, "whoever opens the link sees the same agent");
  assert.equal(linkOf(link.replace(b.figure!.id, "not-a-uuid"), NOW).figure, undefined, "a seed that is not a draft id is dropped");

  const request = requestOf(b, client);
  assert.deepEqual(request.figure, { seed: b.figure!.id, kit: KIT_VERSION });
  assert.ok(sameRequest(request, requestOf({ ...b, figure: withFigure(emptyBuild()).figure }, client)), "the figure is not a term: the same order with another agent is the same request");
  assert.deepEqual(buildOf(request).figure, b.figure, "Ask again reopens the same agent");
});
