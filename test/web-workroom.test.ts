import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { keccak256, stringToBytes, toHex, zeroHash } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { canonical } from "@shippedcalls/sdk";
import type { WorkroomPart } from "../src/envelope.ts";
import { termsOf, twoStep } from "../src/quote.ts";
import { transcript } from "../src/transcript.ts";
import { EVIDENCE, INPUT_BYTES_MAX, RECORD, REPORTED, SIGNATURE_HEADER, stoppedWhile } from "../src/workroom/wording.ts";
import { buildOf, emptyBuild, problemsOf, readyToQuote, requestOf, restoreBuild, sameRequest, stepOf, type Build } from "../web/console.ts";
import { fieldOf } from "../web/hire.ts";
import { addInputs, checksProblem, filesFor, inputsProblem, nameProblem, readFiles, repick, unheld } from "../web/workroom.ts";
import { DESK, fillJob, fillRun, getQuote, heading, openStep, reviewAndSign, taskId } from "./web-flows.ts";
import { launch, MISSING, webWorld, type WebWorld } from "./web-world.ts";

type Page = import("playwright-core").Page;

const client = privateKeyToAccount(generatePrivateKey()).address;
const reviewer = privateKeyToAccount(generatePrivateKey()).address;
const NOW = 1_800_000_000;
const config = {
  engagementRegistry: "0x0000000000000000000000000000000000000e01",
  till: "0x0000000000000000000000000000000000000e02",
  revenueWallet: "0x0000000000000000000000000000000000000e03",
  prices: { jobMin: "5000000", jobMax: "25000000", run: "2000000", seat: "3000000" },
  takesWork: true,
  workerBondBps: 1000,
  workroom: true,
  seats: { grace: 604_800, renewWindow: 604_800, markupBps: 0, modelCap: "50000000", spendCap: "50000000" },
};
const ctx = { config, client, now: NOW };
const sha = (bytes: string | Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const file = (name: string, text: string) => ({ name, size: Buffer.byteLength(text), sha256: sha(text) });

const job = (patch: Partial<Build> = {}): Build => ({
  ...emptyBuild(),
  product: "job",
  brief: "Clean the rows in /in/rows.csv and write the result to /work/out/clean.csv.",
  job: { ...emptyBuild().job, title: "Clean the rows", amount: "10", deadline: NOW + 86_400, reviewerWallet: reviewer },
  ...patch,
});

test("workroom: a file's name follows the desk's rule, and picks past the count or the size are refused one by one", () => {
  assert.equal(nameProblem("rows.csv"), null);
  for (const bad of ["my rows.csv", ".hidden", "a..b", "x/y", "a".repeat(101)]) assert.match(nameProblem(bad)!, /^Rename .+ and pick it again\./, bad);
  assert.match(nameProblem("checks")!, /keeps that name for the acceptance checks/);

  const rows = file("rows.csv", "a,b\n1,2\n");
  const again = { ...rows, size: 3, sha256: sha("new") };
  const added = addInputs([rows], [again, file("bad name.csv", "x")]);
  assert.deepEqual(added.list, [again], "a name picked again replaces the first pick");
  assert.equal(added.refused.length, 1);

  const twenty = Array.from({ length: 20 }, (_, n) => file(`f${n}.txt`, String(n)));
  assert.match(addInputs(twenty, [file("one-more.txt", "x")]).refused[0]!, /at most 20 files/);
  const big = { name: "big.bin", size: INPUT_BYTES_MAX, sha256: sha("big") };
  assert.match(addInputs([big], [file("small.txt", "x")]).refused[0]!, /over the 255 MiB a workroom takes/);
  assert.match(inputsProblem([big, { ...big, name: "big2.bin" }])!, /A workroom takes 255 MiB in all/);
});

test("workroom: each check needs a command and 1 to 600 seconds, and at most five are taken", () => {
  assert.equal(checksProblem([{ command: "test -s /work/out/clean.csv", seconds: "300" }]), null);
  assert.equal(checksProblem([{ command: "  ", seconds: "300" }]), "Check 1 has no command. Write one, or remove the check.");
  assert.match(checksProblem([{ command: "true", seconds: "300" }, { command: "true", seconds: "601" }])!, /^Check 2 can run for 1 to 600 seconds/);
  assert.match(checksProblem([{ command: "true", seconds: "1.5" }])!, /^Check 1 can run/);
  assert.match(checksProblem(Array.from({ length: 6 }, () => ({ command: "true", seconds: "5" })))!, /at most 5 acceptance checks/);
});

test("workroom: a job with a workroom asks for it with its files and checks, parties only, and the request reopens the build", () => {
  const rows = file("rows.csv", "a,b\n1,2\n");
  const b = job({ workroom: true, inputs: [rows], job: { ...job().job, visibility: "public", checks: [{ command: " test -s /work/out/clean.csv ", seconds: "60" }] } });
  const p = problemsOf(b, ctx);
  assert.equal(readyToQuote(p), true, JSON.stringify(p));
  const request = requestOf(b, client) as Record<string, unknown>;
  assert.equal(request.workroom, true);
  assert.equal(request.visibility, "parties", "the desk takes a workroom hire for its parties only");
  assert.deepEqual(request.inputs, [rows]);
  assert.deepEqual(request.checks, [{ command: "test -s /work/out/clean.csv", timeoutSeconds: 60 }]);

  const back = buildOf(requestOf(b, client));
  assert.equal(back.workroom, true);
  assert.deepEqual(back.inputs, [rows]);
  assert.deepEqual(back.job.checks, [{ command: "test -s /work/out/clean.csv", seconds: "60" }]);
  assert.ok(sameRequest(requestOf(back, client), requestOf(b, client)), "asking again asks for the same hire");

  const run = requestOf({ ...b, product: "run", run: { ...b.run, docsUrl: "https://docs.example.com" } }, client) as Record<string, unknown>;
  assert.deepEqual([run.workroom, run.inputs, "checks" in run], [true, [rows], false], "a run takes the files and never the checks");
  const off = requestOf({ ...b, workroom: false }, client) as Record<string, unknown>;
  assert.deepEqual(["workroom" in off, "inputs" in off, "checks" in off, off.visibility], [false, false, false, "public"], "turned off, the files and checks stay in the build and out of the request");
});

test("workroom: what stops the quote lands on the Brief step, and a desk without workrooms says so", () => {
  const b = job({ workroom: true, job: { ...job().job, checks: [{ command: "", seconds: "300" }] } });
  const p = problemsOf(b, { ...ctx, config: { ...config, workroom: false } });
  assert.deepEqual(Object.keys(p.brief).sort(), ["checks", "workroom"]);
  assert.match(p.brief.workroom!, /does not offer workrooms/);
  assert.deepEqual(["workroom", "inputs", "checks"].map(stepOf), ["brief", "brief", "brief"]);
  assert.deepEqual(problemsOf({ ...b, product: "seat" }, ctx).brief, {}, "a seat takes no workroom");
  assert.equal(fieldOf("job", "workroom_unavailable", "This desk does not offer a workroom."), "workroom");
  assert.equal(fieldOf("run", "checks_job_only", "Acceptance checks are for jobs."), "checks");
  assert.equal(fieldOf("job", "bad_request", "inputs.0.name: Name each file with letters."), "inputs");
});

test("workroom: a kept build keeps its workroom, and files or checks out of shape are dropped", () => {
  const rows = file("rows.csv", "x");
  const kept = restoreBuild({ ...job(), workroom: true, inputs: [rows, { name: "../x", size: 1, sha256: rows.sha256 }, { name: "big", size: -1, sha256: rows.sha256 }, { name: "upper", size: 1, sha256: rows.sha256.toUpperCase() }], job: { ...job().job, checks: [{ command: "true", seconds: "5" }, { command: 3 }] } }, NOW);
  assert.equal(kept.workroom, true);
  assert.deepEqual(kept.inputs, [rows]);
  assert.deepEqual(kept.job.checks, [{ command: "true", seconds: "5" }]);
  assert.equal(restoreBuild({ workroom: "yes" }, NOW).workroom, false);
});

test("workroom: picked files are held by content, and picking them again matches the quote whatever they are called", async () => {
  const [picked] = await readFiles([new File(["a,b\n1,2\n"], "rows.csv")]);
  assert.deepEqual(picked, file("rows.csv", "a,b\n1,2\n"));
  assert.deepEqual(Object.keys(filesFor([picked!])), ["rows.csv"]);
  const [refused] = await readFiles([new File(["x"], "bad name.txt")]);
  assert.equal(refused!.sha256, "", "a name the workroom refuses is not read");
  assert.deepEqual(addInputs([], [refused!]).list, []);
  const listed = [file("notes.md", "# Notes\n")];
  assert.deepEqual(unheld(listed), listed);
  assert.deepEqual(await repick(listed, [new File(["# Notes\n"], "renamed.md"), new File(["other"], "other.md")]), ["other.md"]);
  assert.deepEqual(unheld(listed), []);
  assert.equal(await (filesFor(listed)["notes.md"] as Blob).text(), "# Notes\n");
});

// In the browser, against the desk on anvil with workrooms on and their files kept. Pages load from http://desk.test,
// where a browser keeps crypto.subtle from the page; the tests lend it a digest from Node, as an https page has its own.

const browser = await launch();
let world: WebWorld;

before(async () => {
  if (browser) world = await webWorld({ browser, env: { SA_SHELL: "1" } });
});
after(async () => {
  await browser?.close();
  world?.stop();
});

/** With WEB_FAIL_SHOTS set to a folder, a failing flow leaves a screenshot of every open page there. */
const it = (name: string, run: () => Promise<void>) =>
  test(name, { skip: browser ? false : MISSING, timeout: 120_000 }, async () => {
    try {
      await run();
    } catch (error) {
      const dir = process.env.WEB_FAIL_SHOTS;
      if (dir && browser) {
        let n = 0;
        for (const context of browser.contexts()) for (const page of context.pages()) await page.screenshot({ path: `${dir}/${name.slice(0, 24).replace(/\W+/g, "-")}-${n++}.png`, fullPage: true }).catch(() => undefined);
      }
      throw error;
    }
  });

const DIGEST = `(() => {
  if (globalThis.crypto.subtle) return;
  const b64 = (bytes) => { let s = ""; for (const b of bytes) s += String.fromCharCode(b); return btoa(s); };
  const digest = async (_alg, data) => {
    const bytes = data instanceof ArrayBuffer ? new Uint8Array(data) : new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
    const out = atob(await window.__sha256(b64(bytes)));
    return Uint8Array.from(out, (c) => c.charCodeAt(0)).buffer;
  };
  Object.defineProperty(globalThis.crypto, "subtle", { value: { digest }, configurable: true });
})();`;

/**
 * A page with every request it makes to the desk's API in order, the signature header each one carried, and each time
 * it fetched the workroom module. With `offer` false, the desk says it offers no workrooms.
 */
async function roomPage(page: Page, { offer = true }: { offer?: boolean } = {}) {
  await page.exposeBinding("__sha256", (_source, b64: string) => createHash("sha256").update(Buffer.from(b64, "base64")).digest("base64"));
  await page.addInitScript(DIGEST);
  const requests: string[] = [];
  const signed: { request: string; signature: string | undefined }[] = [];
  const modules: string[] = [];
  page.on("request", (r) => {
    const url = new URL(r.url());
    if (url.host !== "desk.test") return;
    if (/^\/web\/workroom\.[A-Z0-9]+\.js$/.test(url.pathname)) modules.push(url.pathname);
    if (!url.pathname.startsWith("/v1/")) return;
    requests.push(`${r.method()} ${url.pathname}`);
    if (/\/inputs(\/|$)/.test(url.pathname)) signed.push({ request: `${r.method()} ${url.pathname}`, signature: r.headers()[SIGNATURE_HEADER] });
  });
  if (!offer) {
    await page.route(`${DESK}/v1/config`, async (route) => {
      const served = (await (await world.fetcher()(`${DESK}/v1/config`)).json()) as object;
      await route.fulfill({ json: { ...served, takesWork: true, workroom: false } });
    });
  }
  return Object.assign(requests, { signed, modules });
}

/** The bytes of each file the desk holds for a quote, in the order its terms list them. */
async function held(quoteId: string, count: number) {
  const out: string[] = [];
  for (let at = 0; at < count; at++) {
    const parts: Buffer[] = [];
    for await (const part of world.files!.inputs.read(quoteId, at)) parts.push(part);
    out.push(Buffer.concat(parts).toString());
  }
  return out;
}

const ROWS = "id,amount\n1,10\n2,\n3,30\n";
const NOTES = "# Notes\n\nDrop rows with no amount.\n";
const CHECKS = ["test -s /work/out/clean.csv", "python3 /in/check.py /work/out/clean.csv", "diff /in/expected.csv /work/out/clean.csv", "wc -l /work/out/clean.csv"];
/** What a stopped check says beside it, in the report and in step one. */
const STOPPED = "The workroom stopped while this check ran. It neither passed nor failed.";
/** Why the checks after the third were not run: its workroom stopped while it ran. */
const WHY = stoppedWhile(3, true);

/**
 * Stores a workroom job's report as its worker would: the record of the workroom, the archive and the checks, and the
 * report's workroom part. The first check passed, the second failed, the third's workroom stopped while it ran, and the
 * fourth was not run. Returns the archive's bytes.
 */
async function deliverRoom(taskId: string) {
  const task = world.store.tasks.get(taskId)!;
  const quote = world.store.quotes.get(task.quote_id)!;
  const terms = termsOf(quote);
  const dir = mkdtempSync(join(tmpdir(), "sa-web-room-"));
  try {
    const tar = randomBytes(1536);
    const tx = transcript(join(dir, `${taskId}.jsonl`));
    tx.add({ type: "brief", text: terms.brief });
    tx.add({ type: "workroom", instance: "room-1", limits: {}, inputs: terms.inputs ?? [] });
    tx.add({ type: "tool_call", id: "call-1", name: "shell", input: { command: "wc -l /in/rows.csv" } });
    tx.add({ type: "tool_result", id: "call-1", name: "shell", ok: true, output: { exit: 0 } });
    tx.add({ type: "model", text: "Cleaned the rows.", stop: "end_turn" });
    tx.add({ type: "archive", instance: "room-1", size: tar.length, sha256: sha(tar), entries: 3, skipped: 1 });
    const out = { bytes: 3, sha256: sha("ok\n"), cut: false, head: "ok\n", headSha256: sha("ok\n"), tail: "", tailSha256: sha("") };
    const none = { ...out, bytes: 0, sha256: sha(""), head: "", headSha256: sha("") };
    tx.add({ type: "checks", termsHash: quote.terms_hash, instance: "room-2", results: [{ position: 1, command: CHECKS[0]!, result: "passed", exit: 0, stdout: out, stderr: none }, { position: 2, command: CHECKS[1]!, result: "failed", exit: 1, stdout: none, stderr: out }, { position: 3, command: CHECKS[2]!, result: "stopped" }, { position: 4, command: CHECKS[3]!, result: "not_run" }], why: WHY });
    const workroom: WorkroomPart = { record: RECORD, reported: REPORTED, files: { size: tar.length, sha256: sha(tar), entries: 3, skipped: 1 }, filesNote: null, checks: { evidence: EVIDENCE, results: [{ position: 1, result: "passed" }, { position: 2, result: "failed" }, { position: 3, result: "stopped" }, { position: 4, result: "not_run" }], note: WHY } };
    const deliverable = { format: "shipped-agents/deliverable/v1", heading: `Delivered for ${task.client}`, taskId, product: task.product, agentId: task.agent_id, agentWallet: terms.agentWallet, client: task.client, engagementId: task.engagement_id, jobId: task.job_id, termsHash: quote.terms_hash, summary: "Clean rows in /work/out/clean.csv.", body: "# Result\n\nThe clean rows are in clean.csv.", stuck: [], payments: [], transcriptHead: tx.head(), ledgerHead: zeroHash, deliveredAt: Math.floor(Date.now() / 1000), workroom };
    const deliverableHash = keccak256(stringToBytes(canonical(deliverable)));
    tx.add({ type: "deliver", deliverable: deliverableHash });
    const reportData = keccak256(stringToBytes(canonical({ deliverableHash, transcriptHead: tx.head() })));
    const salt = twoStep(terms) ? { salt: toHex(randomBytes(32)) } : {};
    const report = canonical({ format: "shipped-agents/report/v1", deliverable, deliverableHash, transcript: tx.lines(), attestation: { type: "dev", quote: null, attestation: null, reportData }, ...salt });
    assert.ok(world.files!.archives.reserve(taskId));
    const archive = world.files!.archives.writer(taskId);
    archive.write(tar);
    archive.finish();
    world.files!.archives.release(taskId);
    world.store.tasks.update(taskId, { state: "delivered", deliverable: canonical(deliverable), report });
    await world.postDelivered(taskId);
    return tar;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

it("the workroom choice shows only where the desk offers it, its fields load only once it is chosen, and choosing it keeps the brief and report unpublished", async () => {
  const plain = await world.open();
  const none = await roomPage(plain.page, { offer: false });
  await plain.page.goto(`${DESK}/hire#product=job`);
  await heading(plain.page, "Hire an agent for a job");
  await openStep(plain.page, "brief");
  await plain.page.getByLabel("Brief", { exact: true }).waitFor();
  assert.equal(await plain.page.getByLabel("Have the agent work in a workroom").count(), 0);
  assert.equal(await plain.page.getByText("Workroom", { exact: true }).count(), 0);
  assert.deepEqual(none.modules, [], "a desk without workrooms never loads the workroom module");
  await plain.context.close();

  const { page, problems, context } = await world.open();
  const { modules } = await roomPage(page);
  await fillRun(page);
  await page.getByLabel("Have the agent work in a workroom").waitFor();
  await page.getByText("With a workroom, the run's brief and report are never published. They are shown to you, and the agent works from them, so the public choice under Terms is off.").waitFor();
  assert.deepEqual(modules, [], "the choice is in the app; the fields behind it are not loaded until it is made");
  await page.getByLabel("Have the agent work in a workroom").check();
  await page.getByRole("button", { name: "Choose files" }).waitFor();
  assert.equal(modules.length, 1);
  assert.equal(await page.getByRole("button", { name: "Add an acceptance check" }).count(), 0, "a run takes no checks");
  await openStep(page, "terms");
  assert.equal(await page.getByRole("radio", { name: /Anyone with its link/ }).isDisabled(), true);
  assert.equal(await page.getByRole("radio", { name: /Only you/ }).isChecked(), true);
  await page.getByText("With a workroom, the brief and the report are never published. To publish them, turn the workroom off under Brief.").waitFor();
  assert.equal(modules.length, 1, "loaded once per page");
  assert.deepEqual(problems, []);
  await context.close();
});

it("a workroom job: the files' sizes and sha256 and the checks reach the quote, the files go up signed before the accept, and step one and the report show the workroom with a stopped check as its own state", async () => {
  const wallet = await world.wallet({ usdgUnits: 50_000_000n });
  const { page, problems, context } = await world.open({ wallet });
  const requests = await roomPage(page);
  await fillJob(page, { title: "Clean the rows", brief: "Clean the rows in /in/rows.csv as notes.md says, and write them to /work/out/clean.csv." });
  await openStep(page, "brief");
  await page.getByLabel("Have the agent work in a workroom").check();
  await page.locator("#c-inputs-pick").setInputFiles([
    { name: "rows.csv", mimeType: "text/csv", buffer: Buffer.from(ROWS) },
    { name: "notes.md", mimeType: "text/markdown", buffer: Buffer.from(NOTES) },
    { name: "bad name.txt", mimeType: "text/plain", buffer: Buffer.from("x") },
  ]);
  await page.getByText("/in/notes.md").waitFor();
  await page.getByText(/^Rename bad name\.txt and pick it again\./).waitFor();
  for (const [n, command] of CHECKS.entries()) {
    await page.getByRole("button", { name: n ? "Add another check" : "Add an acceptance check" }).click();
    await page.locator(`#c-check-${n}`).fill(command);
  }
  await page.locator("#c-check-1-seconds").fill("60");
  const quoteId = await getQuote(page);

  const part = JSON.parse(world.store.quotes.get(quoteId)!.private!) as { inputs: unknown; checks: unknown; evidence: string };
  assert.deepEqual(part.inputs, [file("rows.csv", ROWS), file("notes.md", NOTES)]);
  assert.deepEqual(part.checks, [{ command: CHECKS[0], timeoutSeconds: 300 }, { command: CHECKS[1], timeoutSeconds: 60 }, { command: CHECKS[2], timeoutSeconds: 300 }, { command: CHECKS[3], timeoutSeconds: 300 }]);
  assert.equal(part.evidence, EVIDENCE);
  const review = (await page.locator("#step-review-body").textContent()) ?? "";
  assert.match(review, /rows\.csv, 23 bytes/);
  assert.match(review, /Send your 2 files/);
  assert.ok(review.includes(EVIDENCE));

  await reviewAndSign(page);
  const id = await taskId(page);
  await page.getByText("The agent is working.").first().waitFor({ timeout: 20_000 });
  assert.deepEqual(world.files!.missing(quoteId), []);
  assert.deepEqual(await held(quoteId, 2), [ROWS, NOTES]);
  const accepted = requests.indexOf(`POST /v1/quotes/${quoteId}/accept`);
  assert.ok(accepted > requests.indexOf(`PUT /v1/quotes/${quoteId}/inputs/notes.md`) && accepted > requests.indexOf(`PUT /v1/quotes/${quoteId}/inputs/rows.csv`), requests.join("\n"));
  // Every upload, and the question before them of which files the desk holds, carries the signature over the quote.
  const signature = world.store.tasks.get(id)!.signature!.toLowerCase();
  assert.deepEqual(requests.signed.map((r) => r.request), [`GET /v1/quotes/${quoteId}/inputs`, `PUT /v1/quotes/${quoteId}/inputs/rows.csv`, `PUT /v1/quotes/${quoteId}/inputs/notes.md`]);
  for (const r of requests.signed) assert.equal(r.signature?.toLowerCase(), signature, r.request);
  // The desk takes no upload without it, or with another signature, and says nothing of the quote either way.
  const put = (headers: Record<string, string>) => world.fetcher()(`${DESK}/v1/quotes/${quoteId}/inputs/rows.csv`, { method: "PUT", headers, body: ROWS });
  for (const headers of [{}, { [SIGNATURE_HEADER]: `0x${"11".repeat(65)}` }] as Record<string, string>[]) {
    const refused = await put(headers);
    assert.equal(refused.status, 404);
    assert.equal(((await refused.json()) as { error: string }).error, "not_found");
  }
  await page.getByText("2 files from you, 4 acceptance checks").waitFor();

  const tar = await deliverRoom(id);
  await page.getByRole("link", { name: "Read step one" }).click({ timeout: 20_000 });
  await heading(page, "This report is sealed");
  await page.getByRole("button", { name: "Read step one" }).click();
  const stepOne = page.locator("#step-one-workroom").locator("..");
  await stepOne.waitFor({ timeout: 20_000 });
  const one = (await stepOne.textContent()) ?? "";
  assert.match(one, /Commands the agent ran1/);
  assert.match(one, /Check 1Passed/);
  assert.match(one, /Check 2Failed/);
  assert.match(one, /Check 3Stopped/);
  assert.match(one, /Check 4Not run/);
  assert.ok(one.includes(CHECKS[1]!), "the client's browser holds the terms, so each check shows its command");
  const third = stepOne.locator(".checks li").nth(2);
  assert.equal(await third.getAttribute("data-status"), "stopped");
  assert.ok(((await third.textContent()) ?? "").includes(STOPPED), "a stopped check says what stopping means");
  assert.equal(await stepOne.getByText(STOPPED).count(), 1, "and only the stopped check says it");

  world.store.tasks.update(id, { released_at: Math.floor(Date.now() / 1000) });
  await page.goto(`${DESK}/tasks/${id}/report`);
  await page.getByRole("button", { name: "Sign and read the report" }).click();
  await page.getByRole("heading", { level: 2, name: /checks passed/ }).waitFor({ timeout: 20_000 });
  const room = page.locator("#workroom-head").locator("..");
  const shown = (await room.textContent()) ?? "";
  for (const sentence of [RECORD, REPORTED, EVIDENCE, WHY, STOPPED]) assert.ok(shown.includes(sentence), sentence);
  assert.match(shown, /3 files and folders from \/work\/out, 1\.5 KiB as one tar archive/);
  assert.match(shown, /1 link or special file was left out/);
  assert.deepEqual(await room.locator(".checks li").evaluateAll((items) => items.map((li) => li.getAttribute("data-status"))), ["passed", "failed", "stopped", "not checked"]);
  assert.deepEqual(await room.locator(".checks .check-status").allTextContents(), ["Passed", "Failed", "Stopped", "Not run"]);
  assert.equal(await room.locator('.checks li[data-status="stopped"]').getByText(STOPPED).count(), 1);

  const saving = page.waitForEvent("download");
  await room.getByRole("button", { name: "Download the files" }).click();
  const download = await saving;
  assert.equal(download.suggestedFilename(), `task-${id}.tar`);
  assert.deepEqual(readFileSync((await download.path())!), tar);
  assert.ok(requests.includes(`GET /v1/tasks/${id}/files`));
  assert.deepEqual(problems, []);
  await context.close();
});

it("a workroom run reloaded before it is signed asks for every file again, takes only the ones the quote lists, and sends them before paying", async () => {
  const wallet = await world.wallet({ usdgUnits: 10_000_000n });
  const { page, problems, context } = await world.open({ wallet });
  const requests = await roomPage(page);
  await fillRun(page);
  await page.getByLabel("Have the agent work in a workroom").check();
  await page.locator("#c-inputs-pick").setInputFiles([{ name: "rows.csv", mimeType: "text/csv", buffer: Buffer.from(ROWS) }]);
  await page.getByText("/in/rows.csv").waitFor();
  const quoteId = await getQuote(page);

  await page.reload();
  await page.getByText("Pick rows.csv again", { exact: true }).waitFor({ timeout: 20_000 });
  assert.equal(await page.getByRole("button", { name: "Review what you sign" }).isDisabled(), true);
  await page.getByText("Pick rows.csv again to continue. Nothing is signed or sent until you do.").waitFor();
  assert.ok(!requests.includes(`GET /v1/quotes/${quoteId}/inputs`), "without a signature the page cannot ask the desk, so it asks for every file the quote lists");
  await page.locator("#c-repick").setInputFiles([{ name: "rows.csv", mimeType: "text/csv", buffer: Buffer.from("id,amount\n") }]);
  await page.getByText("rows.csv is not a file this quote lists.", { exact: false }).waitFor();
  assert.equal(await page.getByRole("button", { name: "Review what you sign" }).isDisabled(), true);
  await page.locator("#c-repick").setInputFiles([{ name: "rows-copy.csv", mimeType: "text/csv", buffer: Buffer.from(ROWS) }]);
  await page.getByRole("button", { name: "Review what you sign" }).and(page.locator(":enabled")).waitFor();
  assert.equal(await page.getByText("Pick rows.csv again", { exact: true }).count(), 0);

  await reviewAndSign(page);
  await taskId(page);
  assert.deepEqual(await held(quoteId, 1), [ROWS], "sent under the name the quote lists");
  const paid = requests.findIndex((r) => r === `POST /v1/quotes/${quoteId}/pay`);
  assert.ok(paid > requests.indexOf(`PUT /v1/quotes/${quoteId}/inputs/rows.csv`), requests.join("\n"));
  assert.deepEqual(problems, []);
  await context.close();
});

it("a workroom job reloaded after its signature asks only for the files the desk does not have yet, and sends only those", async () => {
  const wallet = await world.wallet({ usdgUnits: 50_000_000n });
  const { page, problems, context } = await world.open({ wallet });
  const requests = await roomPage(page);
  await fillJob(page, { title: "Clean the rows again", brief: "Clean the rows in /in/rows.csv as notes.md says, and write them to /work/out/clean.csv." });
  await openStep(page, "brief");
  await page.getByLabel("Have the agent work in a workroom").check();
  await page.locator("#c-inputs-pick").setInputFiles([
    { name: "rows.csv", mimeType: "text/csv", buffer: Buffer.from(ROWS) },
    { name: "notes.md", mimeType: "text/markdown", buffer: Buffer.from(NOTES) },
  ]);
  await page.getByText("/in/notes.md").waitFor();
  const quoteId = await getQuote(page);

  // The connection drops whenever notes.md goes up, through the client's own retries: the engagement is signed and
  // rows.csv is at the desk.
  const notes = `${DESK}/v1/quotes/${quoteId}/inputs/notes.md`;
  await page.route(notes, (route) => route.abort());
  await reviewAndSign(page);
  await page.getByText("The desk could not be reached").waitFor({ timeout: 30_000 });
  await page.unroute(notes);
  assert.deepEqual(world.files!.missing(quoteId), ["notes.md"]);

  const before = requests.length;
  await page.reload();
  const review = page.locator("#step-review-body");
  await review.getByText("Pick notes.md again", { exact: true }).waitFor({ timeout: 20_000 });
  assert.ok(requests.slice(before).includes(`GET /v1/quotes/${quoteId}/inputs`), "the page asked the desk which files it holds");
  await review.getByText("The desk already has rows.csv.", { exact: false }).waitFor();
  await review.getByText("Pick notes.md again to continue. Nothing is sent until you do.").waitFor();
  assert.equal(await review.getByText("Pick rows.csv again", { exact: true }).count(), 0);
  const go = review.getByRole("button", { name: "Continue" });
  assert.equal(await go.isDisabled(), true);
  await page.locator("#c-repick").setInputFiles([{ name: "notes.md", mimeType: "text/markdown", buffer: Buffer.from(NOTES) }]);
  await go.and(page.locator(":enabled")).waitFor();
  await go.click();

  const id = await taskId(page);
  assert.deepEqual(world.files!.missing(quoteId), []);
  assert.deepEqual(await held(quoteId, 2), [ROWS, NOTES]);
  const after = requests.slice(before);
  assert.deepEqual(after.filter((r) => r.startsWith("PUT ")), [`PUT /v1/quotes/${quoteId}/inputs/notes.md`], after.join("\n"));
  assert.ok(after.indexOf(`PUT /v1/quotes/${quoteId}/inputs/notes.md`) < after.indexOf(`POST /v1/quotes/${quoteId}/accept`), after.join("\n"));
  const signature = world.store.tasks.get(id)!.signature!.toLowerCase();
  for (const r of requests.signed) assert.equal(r.signature?.toLowerCase(), signature, r.request);
  assert.deepEqual(problems, []);
  await context.close();
});

it("a workroom run whose files all reached the desk asks for none after a reload, and goes on to the payment", async () => {
  const wallet = await world.wallet({ usdgUnits: 10_000_000n });
  const { page, problems, context } = await world.open({ wallet });
  const requests = await roomPage(page);
  await fillRun(page);
  await page.getByLabel("Have the agent work in a workroom").check();
  await page.locator("#c-inputs-pick").setInputFiles([{ name: "rows.csv", mimeType: "text/csv", buffer: Buffer.from(ROWS) }]);
  await page.getByText("/in/rows.csv").waitFor();
  const quoteId = await getQuote(page);

  // The connection drops whenever the payment is asked for: the engagement is signed and the file is at the desk.
  const pay = `${DESK}/v1/quotes/${quoteId}/pay`;
  await page.route(pay, (route) => route.abort());
  await reviewAndSign(page);
  await page.getByText("The desk could not be reached").waitFor({ timeout: 30_000 });
  await page.unroute(pay);
  assert.deepEqual(world.files!.missing(quoteId), []);

  const [before, loads] = [requests.length, requests.modules.length];
  await page.reload();
  const review = page.locator("#step-review-body");
  const go = review.getByRole("button", { name: "Continue" });
  await go.and(page.locator(":enabled")).waitFor({ timeout: 20_000 });
  assert.ok(requests.slice(before).includes(`GET /v1/quotes/${quoteId}/inputs`), "the page asked the desk which files it holds");
  assert.equal(await review.getByText(/^Pick .+ again/).count(), 0, "and asks for none");
  assert.equal(requests.modules.length, loads, "with nothing to pick, the workroom module is not loaded");
  await go.click();

  await taskId(page);
  const after = requests.slice(before);
  assert.deepEqual(after.filter((r) => r.startsWith("PUT ")), [], after.join("\n"));
  assert.ok(after.includes(`POST /v1/quotes/${quoteId}/pay`), after.join("\n"));
  assert.deepEqual(problems, []);
  await context.close();
});
