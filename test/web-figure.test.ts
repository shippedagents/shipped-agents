import { test } from "node:test";
import assert from "node:assert/strict";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { arrival, buildOf, draftOf, emptyBuild, linkFor, linkOf, problemsOf, progressLine, progressOf, requestOf, restoreBuild, sameRequest, withFigure, withLink, type Build } from "../web/console.ts";
import { isSeed, FIGURE_VERSION } from "../src/figure/version.ts";
import { poseOf, seedOf, wholePose, type PoseInput } from "../web/figure.ts";

const client = privateKeyToAccount(generatePrivateKey()).address;
const reviewer = privateKeyToAccount(generatePrivateKey()).address;
const NOW = 1_800_000_000;
const config = { engagementRegistry: "0x01", till: "0x02", revenueWallet: "0x03", prices: { jobMin: "1000000", jobMax: "10000000", run: "2000000", seat: "3000000" }, takesWork: true, workerBondBps: 1000, seats: { grace: 604800, renewWindow: 604800, markupBps: 0, modelCap: "50000000", spendCap: "50000000" } };
const brief = "Find the five largest x402 sellers on Base and list each with a source.";
const input = (build: Build, over: Partial<PoseInput> = {}): PoseInput => ({ build, problems: problemsOf(build, { config, client, now: NOW }), verdict: null, recorded: false, paid: false, ...over });
const pose = (b: Build, over: Partial<PoseInput> = {}) => poseOf(input(b, over));
const job = (patch: Partial<Build["job"]> = {}): Build => ({ ...emptyBuild(), product: "job", brief, job: { ...emptyBuild().job, title: "Market scan", amount: "5", deadline: NOW + 7 * 86_400, reviewerWallet: reviewer, ...patch } });
const upload = { name: "price-notes", version: "1.0.0", hash: "0x01" as const, files: 3, warnings: 0, manifest: {} as never, state: "waiting" as const, reason: null };

test("the figure: an empty build shows nothing, and each step brings its parts only once it is answered without a problem", () => {
  const none = { torso: 0, head: 0, armL: 0, armR: 0, shoulderL: 0, shoulderR: 0, hips: 0, legL: 0, legR: 0, paid: 0 };
  assert.deepEqual(pose(emptyBuild()), none);
  const written = pose(job());
  assert.deepEqual([written.torso, written.head], [1, 0], "a brief written brings the torso; the head waits for the desk");
  assert.deepEqual([pose(job(), { verdict: "accepted" }).head, pose(job(), { recorded: true }).head], [1, 1]);
  assert.deepEqual([pose(job(), { verdict: "declined" }).torso, pose(job(), { verdict: "declined" }).head], [0, 0], "a declined brief brings nothing");
  assert.equal(pose({ ...job(), brief: "short", confirmed: ["brief"] }).torso, 0, "nor does a brief with a problem");

  assert.deepEqual([written.armL, written.shoulderR], [0, 0], "a job with no pick and the step not answered");
  assert.equal(pose({ ...job(), confirmed: ["skills"] }).armL, 1, "Continue with no skill answers it");
  assert.equal(pose({ ...job(), skills: ["price-history"] }).shoulderL, 1);
  assert.equal(pose({ ...job(), skills: Array.from({ length: 21 }, (_, i) => `s${i}`) }).armR, 0, "a skills step with a problem brings nothing");
  const run: Build = { ...emptyBuild(), product: "run", brief, run: { docsUrl: "https://docs.example.com", payees: "", visibility: "public" } };
  assert.equal(pose(run).armL, 1, "a run takes no skills, so choosing it answers the step");
  assert.equal(pose({ ...emptyBuild(), product: "seat", uploads: [upload] }).armL, 1);

  assert.deepEqual([written.hips, written.legL, written.legR], [1, 1, 1]);
  assert.deepEqual([pose(job({ amount: "500" })).hips, pose(job({ amount: "500" })).legL], [0, 0], "terms with a problem bring nothing");
  assert.equal(pose({ ...emptyBuild(), product: "seat" }).legR, 1, "a seat's month needs no answer");
});

test("the figure: the core lights only once the money is in, a hire's figure is whole, and the seed is the draft's id", () => {
  assert.equal(pose(job()).paid, 0);
  assert.equal(pose(job(), { verdict: "accepted", recorded: true }).paid, 0, "a recorded hire is not money");
  assert.equal(pose(job(), { paid: true }).paid, 1);
  assert.deepEqual(Object.values(wholePose(false)), [1, 1, 1, 1, 1, 1, 1, 1, 1, 0]);
  assert.equal(wholePose(true).paid, 1);
  assert.equal(seedOf("3F6C2A1E-8B4D-4C7A-9E2F-0A1B2C3D4E5F"), "3f6c2a1e8b4d4c7a9e2f0a1b2c3d4e5f");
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

test("the figure's seed: a draft id pinned with its version, kept in the browser, carried by the link and the quote request, and back", () => {
  const b = withFigure(job());
  assert.ok(isSeed(b.figure!.id));
  assert.equal(b.figure!.version, FIGURE_VERSION);
  assert.deepEqual(withFigure(b).figure, b.figure, "a build keeps its agent");
  assert.notEqual(withFigure(job()).figure!.id, b.figure!.id, "a new build draws a new agent");
  assert.deepEqual(restoreBuild(JSON.parse(JSON.stringify(b)), NOW).figure, b.figure, "the same agent after a reload");
  for (const bad of [{ id: b.figure!.id.toUpperCase(), version: FIGURE_VERSION }, { id: b.figure!.id, version: 0 }, { id: b.figure!.id, kit: FIGURE_VERSION }, { id: b.figure!.id, version: 31 }, { id: b.figure!.id, version: FIGURE_VERSION + 1 }, { id: "order-1", version: FIGURE_VERSION }, "x"]) assert.equal(restoreBuild({ ...b, figure: bad }, NOW).figure, null, JSON.stringify(bad));
  assert.equal(linkOf(`product=job&figure=${b.figure!.id}&version=3`, NOW).figure, undefined, "a link naming a version no longer drawn draws anew");

  const link = linkFor(b);
  assert.match(link, new RegExp(`figure=${b.figure!.id}&version=${FIGURE_VERSION}$`));
  assert.equal(linkFor(withFigure(emptyBuild())), "", "an empty build's address stays bare");
  assert.deepEqual(arrival(withFigure(emptyBuild()), link, NOW).build.figure, b.figure, "whoever opens the link sees the same agent");
  assert.equal(linkOf(link.replace(b.figure!.id, "not-a-uuid"), NOW).figure, undefined, "a seed that is not a draft id is dropped");

  const request = requestOf(b, client);
  assert.deepEqual(request.figure, { seed: b.figure!.id, version: FIGURE_VERSION });
  assert.ok(sameRequest(request, requestOf({ ...b, figure: withFigure(emptyBuild()).figure }, client)), "the figure is not a term: the same order with another agent is the same request");
  assert.deepEqual(buildOf(request).figure, b.figure, "Ask again reopens the same agent");
});
