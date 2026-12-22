import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { keccak256, stringToBytes, zeroHash } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { canonical } from "@shippedcalls/sdk";
import { createClient } from "../src/client.ts";
import type { Egress } from "../src/runner/wire.ts";
import { evidenceFiles } from "../src/runner/evidence.ts";
import { runnerPartOf } from "../src/runner/part.ts";
import { tarReader } from "../src/runner/tar.ts";
import { TRUST, withheldNote } from "../src/runner/wording.ts";
import { termsOf } from "../src/quote.ts";
import { transcript } from "../src/transcript.ts";
import { RECORD, REPORTED, SIGNATURE_HEADER } from "../src/workroom/wording.ts";
import { buildOf, emptyBuild, problemsOf, readyToQuote, requestOf, restoreBuild, sameRequest, stepOf, type Build } from "../web/console.ts";
import { drafts } from "../web/drafts.ts";
import { fieldOf, type Store } from "../web/hire.ts";
import { emptyRunner, forgetSecrets, holdSecret, secretsFor, unheldSecrets } from "../web/runner.ts";
import { until } from "./desk-world.ts";
import { evidenceTar } from "./runner-fake.ts";
import { DESK, fillJob, fillRun, getQuote, heading, openStep, pickWallet, reviewAndSign, taskId } from "./web-flows.ts";
import { launch, MISSING, webWorld, type WebWorld } from "./web-world.ts";

type Page = import("playwright-core").Page;

const client = privateKeyToAccount(generatePrivateKey()).address;
const reviewer = privateKeyToAccount(generatePrivateKey()).address;
const NOW = 1_800_000_000;
const OFFER = { live: true, browser: true, network: true, secrets: true, steps: 300, waitSeconds: 600, sitesMax: 5, hostsMax: 20, secretsMax: 10, codeHosts: ["github.com", "registry.npmjs.org"] };
const config = {
  engagementRegistry: "0x0000000000000000000000000000000000000e01",
  till: "0x0000000000000000000000000000000000000e02",
  revenueWallet: "0x0000000000000000000000000000000000000e03",
  prices: { jobMin: "5000000", jobMax: "25000000", run: "2000000", seat: "3000000" },
  takesWork: true,
  workerBondBps: 1000,
  workroom: true,
  runner: OFFER,
  seats: { grace: 604_800, renewWindow: 604_800, markupBps: 0, modelCap: "50000000", spendCap: "50000000" },
};
const ctx = { config, client, now: NOW };
const KEY = `0x${"ef".repeat(32)}`;

const job = (patch: Partial<Build> = {}): Build => ({
  ...emptyBuild(),
  product: "job",
  brief: "Test the sign-up flow on our staging app at desktop and phone sizes and report what breaks.",
  job: { ...emptyBuild().job, title: "Test the sign-up flow", amount: "10", deadline: NOW + 86_400, reviewerWallet: reviewer },
  workroom: true,
  ...patch,
});
const machine = (patch: Partial<Build["runner"]> = {}): Build["runner"] => ({ ...emptyRunner(), on: true, ...patch });

/** A store in memory, as a tab's or the browser's storage would hold the build. */
function memory(): Store & { dump: () => string } {
  const map = new Map<string, string>();
  return {
    getItem: (k) => map.get(k) ?? null,
    setItem: (k, v) => void map.set(k, v),
    removeItem: (k) => void map.delete(k),
    get length() {
      return map.size;
    },
    key: (i) => [...map.keys()][i] ?? null,
    dump: () => JSON.stringify([...map.values()]),
  };
}

test("test machine: a job on it asks for its sites, hosts, browser and secret names, parties only, and the request reopens the build", () => {
  const b = job({ job: { ...job().job, visibility: "public" }, runner: machine({ sites: "App.Example.com\n", hosts: "api.app.example.com, cdn.app.example.com", browser: true, secrets: ["DEPLOYER_KEY"] }) });
  const p = problemsOf(b, ctx);
  assert.equal(readyToQuote(p), true, JSON.stringify(p));
  const request = requestOf(b, client) as Record<string, unknown>;
  assert.equal(request.visibility, "parties");
  assert.deepEqual(request.runner, { sites: ["app.example.com"], hosts: ["api.app.example.com", "cdn.app.example.com"], browser: true, secrets: ["DEPLOYER_KEY"] });
  const back = buildOf(requestOf(b, client));
  assert.equal(back.runner.on, true);
  assert.ok(sameRequest(requestOf(back, client), requestOf(b, client)), "asking again asks for the same hire");
  const plain = requestOf(job(), client) as Record<string, unknown>;
  assert.equal("runner" in plain, false, "a workroom on a desk without the test machine asks for none");
  assert.deepEqual((requestOf(job(), client, config) as Record<string, unknown>).runner, { sites: [], hosts: [], browser: false, secrets: [] }, "on a desk whose workrooms run on the test machine, every workroom asks for it");
  assert.equal("runner" in (requestOf(job({ workroom: false }), client, config) as Record<string, unknown>), false, "a hire without a workroom asks for no machine on any desk");
  const unasked = job();
  assert.ok(sameRequest(requestOf(buildOf(requestOf(unasked, client, config)), client, config), requestOf(unasked, client, config)), "asking again asks for the same machine");
  assert.deepEqual((requestOf(job({ runner: machine() }), client) as Record<string, unknown>).runner, { sites: [], hosts: [], browser: false, secrets: [] }, "on alone, the public code hosts only");
  assert.equal("runner" in (requestOf({ ...b, workroom: false }, client) as Record<string, unknown>), false, "with the workroom off, the machine stays in the build and out of the request");
});

test("test machine: what the desk would refuse stops the quote on the Brief step, field by field", () => {
  const brief = (runner: Build["runner"], offer: Partial<typeof OFFER> | null = {}) => problemsOf(job({ runner }), { ...ctx, config: { ...config, runner: offer === null ? undefined : { ...OFFER, ...offer } } } as never).brief;
  for (const runner of [machine(), emptyRunner()]) assert.match(brief(runner, { live: false }).workroom!, /^Shipped's test machine, where this desk runs every workroom, is offline right now\. Ask again in a few minutes, or turn the workroom off\.$/);
  assert.match(brief(machine(), null).runner!, /This desk runs no workroom on a test machine\. Turn it off to ask for a quote\./);
  assert.deepEqual(brief(emptyRunner(), null), {}, "a desk without the machine runs a workroom without it");
  assert.match(brief(machine({ sites: "127.0.0.1" })).runnerSites!, /is not a host name in lowercase/);
  assert.match(brief(machine({ hosts: "staging.internal" })).runnerHosts!, /is not a public internet host/);
  assert.match(brief(machine({ sites: "a.example.com b.example.com c.example.com d.example.com e.example.com f.example.com" })).runnerSites!, /List at most 5 sites/);
  assert.match(brief(machine({ sites: "app.example.com", hosts: "app.example.com" })).runnerHosts!, /app\.example\.com is listed twice/);
  assert.equal(brief(machine({ sites: "app.example.com", hosts: "api.example.com" })).runnerHosts, "api.example.com is not one of your sites or a host under one. List only hosts your sites need under them, such as api.app.example.com for app.example.com, or add it as a site with its own proof file.");
  assert.match(brief(machine({ hosts: "rpc.example.org" })).runnerHosts!, /rpc\.example\.org is not one of your sites or a host under one/);
  assert.deepEqual(brief(machine({ sites: "app.example.com example.com", hosts: "api.app.example.com cdn.example.com" })), {}, "a host under any of the sites");
  assert.match(brief(machine({ browser: true })).runnerBrowser!, /The browser opens only your own sites/);
  assert.match(brief(machine({ sites: "app.example.com", browser: true }), { browser: false }).runnerBrowser!, /offers no browser now/);
  assert.match(brief(machine({ hosts: "api.example.com" }), { network: false }).runnerSites!, /reaches only the public code hosts now/);
  assert.match(brief(machine({ secrets: ["DEPLOYER_KEY"] }), { secrets: false }).runnerSecrets!, /takes no test secrets now/);
  assert.match(brief(machine({ secrets: ["deployer"] })).runnerSecrets!, /is not a name a test secret can take/);
  assert.match(brief(machine({ secrets: ["PATH"] })).runnerSecrets!, /keeps for itself/);
  assert.match(brief(machine({ secrets: ["A_KEY", "A_KEY"] })).runnerSecrets!, /A_KEY is named twice/);
  assert.match(brief(machine({ secrets: [""] })).runnerSecrets!, /Give each test secret a name/);
  holdSecret("BIG_KEY", "x".repeat(4097));
  assert.match(brief(machine({ secrets: ["BIG_KEY"] })).runnerSecrets!, /over the 4,096 bytes/);
  forgetSecrets(["BIG_KEY"]);
  assert.deepEqual(brief(machine({ secrets: ["NO_VALUE_YET"] })), {}, "a secret with no value yet is asked for before signing, not here");
  assert.deepEqual(["runner", "runnerSites", "runnerHosts", "runnerBrowser", "runnerSecrets"].map(stepOf), ["brief", "brief", "brief", "brief", "brief"]);
  assert.equal(fieldOf("job", "site_unproven", "https://app.example.com/.well-known/shipped-agents.txt does not name your wallet."), "runnerSites");
  assert.equal(fieldOf("run", "bad_runner", "Name each secret once."), "runnerSecrets");
  assert.equal(fieldOf("run", "bad_runner", "x is listed twice. Name each host once, as a site or as a host."), "runnerHosts");
  assert.equal(fieldOf("run", "runner_unavailable", "This desk does not run hires on a test machine."), "runner");
  assert.equal(fieldOf("job", "host_outside_sites", "api.example.com is not one of the hire's sites or under one."), "runnerHosts");
  assert.equal(fieldOf("run", "runner_needed", "A workroom on this desk runs on its test machine."), "workroom");
});

test("test machine: a secret's value never reaches the build, a kept draft or the request, and a reload holds none", () => {
  holdSecret("DEPLOYER_KEY", KEY);
  const b = job({ runner: machine({ secrets: ["DEPLOYER_KEY"] }) });
  assert.deepEqual(secretsFor(["DEPLOYER_KEY"]), { DEPLOYER_KEY: KEY });
  const [tab, browser] = [memory(), memory()];
  drafts({ tab, browser, hire: () => null }).keep(b);
  for (const held of [JSON.stringify(b), JSON.stringify(requestOf(b, client)), tab.dump(), browser.dump()]) assert.ok(held.includes("DEPLOYER_KEY") && !held.includes(KEY));
  const kept = restoreBuild(JSON.parse(JSON.stringify(b)), NOW);
  assert.deepEqual(kept.runner, b.runner);
  forgetSecrets(["DEPLOYER_KEY"]);
  assert.deepEqual(unheldSecrets(kept.runner.secrets), ["DEPLOYER_KEY"], "once the page lets go, the value is asked for again");
  assert.deepEqual(restoreBuild({ ...b, runner: { on: "yes", sites: 3, secrets: ["A", 4, "x".repeat(65)] } }, NOW).runner, { on: false, sites: "", hosts: "", browser: false, secrets: ["A"] });
});

// In the browser, against the desk on anvil with workrooms on the test machine, which is checked in.

const browser = await launch();
let world: WebWorld;

before(async () => {
  if (browser) world = await webWorld({ browser, env: { SA_SHELL: "1" }, runner: {} });
});
after(async () => {
  await browser?.close();
  world?.stop();
});

const it = (name: string, run: () => Promise<void>) => test(name, { skip: browser ? false : MISSING, timeout: 120_000 }, run);

/**
 * A page with every request it makes to the desk's API, the signature header on each test secret's request, and a
 * check that no storage the page can write holds `value`. With `live` false, the desk says its machine is offline.
 */
async function machinePage(page: Page, { live = true }: { live?: boolean } = {}) {
  const requests: string[] = [];
  const signed: { request: string; signature: string | undefined }[] = [];
  page.on("request", (r) => {
    const url = new URL(r.url());
    if (url.host !== "desk.test" || !url.pathname.startsWith("/v1/")) return;
    requests.push(`${r.method()} ${url.pathname}`);
    if (/\/secrets(\/|$)/.test(url.pathname)) signed.push({ request: `${r.method()} ${url.pathname}`, signature: r.headers()[SIGNATURE_HEADER] });
  });
  if (!live) {
    await page.route(`${DESK}/v1/config`, async (route) => {
      const served = (await (await world.fetcher()(`${DESK}/v1/config`)).json()) as { runner: object };
      await route.fulfill({ json: { ...served, workroom: true, runner: { ...served.runner, live: false } } });
    });
  }
  const stored = () => page.evaluate(() => JSON.stringify([Object.entries(localStorage), Object.entries(sessionStorage)]));
  return Object.assign(requests, { signed, stored });
}

/** Turns the workroom on in the open Brief step and fills its test machine: a site, a host, the browser and one secret. */
async function fillMachine(page: Page, value = KEY) {
  await page.getByLabel("Have the agent work in a workroom").check();
  await page.locator("#c-runnerSites").fill("app.example.com");
  await page.locator("#c-runnerHosts").fill("api.app.example.com");
  await page.getByLabel("Give the agent a browser on your sites").check();
  await page.getByRole("button", { name: "Add a test secret" }).click();
  await page.getByLabel("Secret 1: name").fill("deployer_key");
  await page.getByLabel("Secret 1: value").fill(value);
}

it("the test machine shows in the workroom only while the desk says it is checked in, with the proof file and the code hosts, and every workroom runs on it", async () => {
  const off = await world.open();
  await machinePage(off.page, { live: false });
  await fillRun(off.page);
  await off.page.getByLabel("Have the agent work in a workroom").check();
  await off.page.getByRole("button", { name: "Choose files" }).waitFor();
  assert.match((await off.page.locator("#c-workroom-hint").textContent()) ?? "", /^On this desk every workroom runs on Shipped's test machine, outside the attested enclave, and the report says so\./);
  assert.equal(await off.page.locator("#c-runner-title").count(), 0);
  await off.context.close();

  const { page, problems, context } = await world.open();
  await machinePage(page);
  await fillRun(page);
  await page.getByLabel("Have the agent work in a workroom").check();
  assert.match((await page.locator("#c-workroom-hint").textContent()) ?? "", /The shell reaches the public code hosts and the sites you list below\./);
  assert.equal(await page.getByLabel("Run the workroom on Shipped's test machine").count(), 0, "nothing to turn on: every workroom here runs on the machine");
  const section = page.locator("#c-runner-title").locator("..");
  const text = (await section.textContent()) ?? "";
  assert.equal(await page.locator("#c-runner-title").textContent(), "Test machine");
  assert.match(text, /Every workroom on this desk runs on Shipped's test machine, a separate computer outside the attested enclave, and the report says so\./);
  assert.match(text, /It always reaches the public code hosts: github\.com, codeload\.github\.com/);
  assert.match(text, /Each site must serve https:\/\/<site>\/\.well-known\/shipped-agents\.txt with your wallet's address on a line of its own\./);
  assert.equal(await page.getByLabel("Secret 1: value").count(), 0);
  await page.getByRole("button", { name: "Add a test secret" }).click();
  assert.equal(await page.getByLabel("Secret 1: value").getAttribute("type"), "password");
  assert.deepEqual(problems, []);
  await context.close();
});

it("a runner run: its machine reaches the quote by name, the secret goes up once, signed, before the payment, and no storage ever holds its value", async () => {
  const wallet = await world.wallet({ usdgUnits: 10_000_000n });
  const { page, problems, context } = await world.open({ wallet });
  const requests = await machinePage(page);
  await fillRun(page);
  await fillMachine(page);
  assert.ok(!(await requests.stored()).includes(KEY));
  const quoteId = await getQuote(page);

  const part = JSON.parse(world.store.quotes.get(quoteId)!.private!) as { runner: unknown };
  assert.deepEqual(part.runner, { sites: ["app.example.com"], hosts: ["api.app.example.com"], browser: true, secrets: ["DEPLOYER_KEY"], wait: 600 });
  const review = (await page.locator("#step-review-body").textContent()) ?? "";
  assert.match(review, /Send your test secret/);
  assert.match(review, /DEPLOYER_KEY, sent sealed once you sign/);
  assert.match(review, /Outside the attested enclave\. Its network reaches only your site and the hosts under it, and the public code hosts\. The report lists every connection it made\./);
  assert.ok(!(await requests.stored()).includes(KEY));

  await reviewAndSign(page);
  const id = await taskId(page);
  assert.deepEqual(world.files!.secrets!.reveal(quoteId), { DEPLOYER_KEY: KEY });
  assert.ok(requests.indexOf(`PUT /v1/quotes/${quoteId}/secrets/DEPLOYER_KEY`) < requests.indexOf(`POST /v1/quotes/${quoteId}/pay`), requests.join("\n"));
  const signature = world.store.tasks.get(id)!.signature!.toLowerCase();
  assert.deepEqual(requests.signed.map((r) => r.request), [`GET /v1/quotes/${quoteId}/secrets`, `PUT /v1/quotes/${quoteId}/secrets/DEPLOYER_KEY`]);
  for (const r of requests.signed) assert.equal(r.signature?.toLowerCase(), signature, r.request);
  assert.ok(!(await requests.stored()).includes(KEY), "no storage holds the value after the hire either");
  assert.deepEqual(problems, []);
  await context.close();
});

it("a runner job reloaded before it is signed asks for its test secret again, and sends it before the accept", async () => {
  const wallet = await world.wallet({ usdgUnits: 50_000_000n });
  const { page, problems, context } = await world.open({ wallet });
  const requests = await machinePage(page);
  await fillJob(page, { title: "Test the sign-up flow", brief: "Test the sign-up flow on our staging app at desktop and phone sizes and report what breaks." });
  await openStep(page, "brief");
  await fillMachine(page);
  const quoteId = await getQuote(page);

  await page.reload();
  const review = page.locator("#step-review-body");
  await review.getByText("Enter DEPLOYER_KEY again", { exact: true }).waitFor({ timeout: 20_000 });
  assert.equal(await review.getByRole("button", { name: "Review what you sign" }).isDisabled(), true);
  await review.getByText("Enter DEPLOYER_KEY again to continue. Nothing is signed or sent until you do.").waitFor();
  assert.ok(!requests.includes(`GET /v1/quotes/${quoteId}/secrets`), "without a signature the page cannot ask the desk, so it asks for every secret");
  const use = review.getByRole("button", { name: "Use this value" });
  assert.equal(await use.isDisabled(), true);
  await review.getByLabel("DEPLOYER_KEY").fill(KEY);
  await use.click();
  await review.getByRole("button", { name: "Review what you sign" }).and(page.locator(":enabled")).waitFor();

  await reviewAndSign(page);
  await page.getByText("The agent is working.").first().waitFor({ timeout: 20_000 });
  assert.deepEqual(world.files!.secrets!.reveal(quoteId), { DEPLOYER_KEY: KEY });
  assert.ok(requests.indexOf(`PUT /v1/quotes/${quoteId}/secrets/DEPLOYER_KEY`) < requests.indexOf(`POST /v1/quotes/${quoteId}/accept`), requests.join("\n"));
  assert.ok(!(await requests.stored()).includes(KEY));
  assert.deepEqual(problems, []);
  await context.close();
});

const WALLET = "0x00000000000000000000000000000000000fa11e";
const EGRESS: Egress = {
  hosts: [
    { host: "app.example.com", port: 443, connections: 12, bytesIn: 482_113, bytesOut: 20_480 },
    { host: "github.com", port: 443, connections: 2, bytesIn: 3_100, bytesOut: 900 },
  ],
  refused: [{ host: "tracker.example.net", port: 443, reason: "not_listed", count: 3 }],
  bytesIn: 485_213,
  bytesOut: 21_380,
};

/**
 * Stores a runner run's report as its worker would: the workroom on the test machine with its wallet, two browser
 * steps, the delivered files with one left out for holding a secret, the evidence and the network the machine reported,
 * and the report's workroom and runner sections built from that record. Returns the evidence archive.
 */
async function deliverRunner(id: string) {
  const task = world.store.tasks.get(id)!;
  const quote = world.store.quotes.get(task.quote_id)!;
  const terms = termsOf(quote);
  const dir = mkdtempSync(join(tmpdir(), "sa-web-runner-"));
  try {
    const { tar, manifest } = evidenceTar(WALLET);
    const reader = tarReader(() => {
      const hash = createHash("sha256");
      return { update: (bytes: Uint8Array) => void hash.update(bytes), digest: () => hash.digest("hex") };
    });
    reader.add(tar);
    const files = evidenceFiles(reader.done().files, manifest);
    const sha = createHash("sha256").update(tar).digest("hex");
    const out = Buffer.from("delivered files");
    const outSha = createHash("sha256").update(out).digest("hex");
    const tx = transcript(join(dir, `${id}.jsonl`));
    tx.add({ type: "brief", text: terms.brief });
    tx.add({ type: "workroom", instance: "room-1", limits: {}, wallet: WALLET });
    for (const [n, action] of [{ action: "open", session: "home", viewport: "desktop" }, { action: "goto", session: "home", url: "https://app.example.com/signup" }].entries()) {
      tx.add({ type: "tool_call", id: `call-${n}`, name: "browser", input: action });
      tx.add({ type: "tool_result", id: `call-${n}`, name: "browser", ok: true, output: { step: n + 1 } });
    }
    tx.add({ type: "model", text: "Tested the sign-up flow.", stop: "end_turn" });
    tx.add({ type: "archive", instance: "room-1", size: out.length, sha256: outSha, entries: 1, skipped: 0, withheld: 1 });
    tx.add({ type: "evidence", instance: "room-1", size: tar.length, sha256: sha, ...files });
    tx.add({ type: "workroom_closed", instance: "room-1", why: "ended", destroyed: true, tries: 1, egress: EGRESS });
    const workroom = { record: RECORD, reported: REPORTED, files: { size: out.length, sha256: outSha, entries: 1, skipped: 0 }, filesNote: null };
    const deliverable = { format: "shipped-agents/deliverable/v1", heading: `Delivered for ${task.client}`, taskId: id, product: task.product, agentId: task.agent_id, agentWallet: terms.agentWallet, client: task.client, engagementId: task.engagement_id, jobId: task.job_id, termsHash: quote.terms_hash, summary: "The sign-up flow breaks on a phone.", body: "# Result\n\nThe sign-up button is under the fold on a phone.", stuck: [], payments: [], transcriptHead: tx.head(), ledgerHead: zeroHash, deliveredAt: Math.floor(Date.now() / 1000), workroom, runner: runnerPartOf(tx.lines()) };
    const deliverableHash = keccak256(stringToBytes(canonical(deliverable)));
    tx.add({ type: "deliver", deliverable: deliverableHash });
    const reportData = keccak256(stringToBytes(canonical({ deliverableHash, transcriptHead: tx.head() })));
    const report = canonical({ format: "shipped-agents/report/v1", deliverable, deliverableHash, transcript: tx.lines(), attestation: { type: "dev", quote: null, attestation: null, reportData } });
    for (const [pool, bytes] of [[world.files!.archives, out], [world.files!.evidence, tar]] as const) {
      assert.ok(pool.reserve(id));
      const writer = pool.writer(id);
      writer.write(bytes);
      writer.finish();
      pool.release(id);
    }
    if (task.state !== "working") world.store.tasks.update(id, { state: "working" });
    world.store.tasks.update(id, { state: "delivered", deliverable: canonical(deliverable), report });
    await world.desk.hooks.delivered(world.store.tasks.get(id)!);
    return tar;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

it("a runner report shows the trust sentence, the test wallet, the network and each evidence file, and saves the evidence only once it matches the report", async () => {
  const wallet = await world.wallet({ usdgUnits: 10_000_000n });
  const lib = createClient({ desk: DESK, chainId: 31337, rpc: world.w.url, wallet: wallet.account, fetch: world.fetcher() });
  const { task } = await lib.commissionRun({ product: "run", client: wallet.account.address, docsUrl: "https://docs.example.com/start", brief: "Test the sign-up flow on our staging app at desktop and phone sizes and report what breaks.", workroom: true, runner: { sites: ["app.example.com"], browser: true } }, { maxPrice: "50" });
  // The engagement is recorded once the run is open; the report names it.
  await until(() => world.store.tasks.get(task.id)?.state !== "opening", "the run to open", 20_000);
  const tar = await deliverRunner(task.id);

  const { page, problems, context } = await world.open({ wallet });
  const requests = await machinePage(page);
  await page.goto(`${DESK}/tasks/${task.id}/report`);
  await heading(page, "This report is private");
  const read = page.getByRole("button", { name: /^(Sign and read the report|Connect a wallet to read it)$/ });
  if ((await read.textContent())?.includes("Connect")) {
    await read.click();
    await pickWallet(page);
  }
  await page.getByRole("button", { name: "Sign and read the report" }).click();
  await page.getByRole("heading", { level: 2, name: /checks passed/ }).waitFor({ timeout: 20_000 });
  const section = page.locator("#runner-head").locator("..");
  const shown = (await section.textContent()) ?? "";
  for (const words of [TRUST, WALLET, "app.example.com", "471 KiB", "tracker.example.net, not on this hire's list, 3 times", "In all, 474 KiB received and 21 KiB sent.", "home-1.png", "browser.jsonl", "manifest.json", "The browser left out 1 screenshot at its limits.", withheldNote(1)]) assert.ok(shown.includes(words), words);
  assert.match(shown, /Browser steps2/);
  assert.match(shown, /4 files from the browser/);
  const checks = page.locator("#verdict-head").locator("..").locator("..");
  const row = (label: string) => checks.locator("li").filter({ hasText: label });
  assert.match((await row("The test machine section matches the work log").textContent()) ?? "", /passed/);
  assert.match((await row("The test machine's work, outside the attestation").textContent()) ?? "", /not checked.*outside the attested enclave\. Its screenshots, recordings, command output and network record/);
  assert.match((await page.locator("#verdict-head").locator("..").textContent()) ?? "", /The browser and shell work ran on Shipped's test machine, outside the attested enclave, and no check covers it\./);

  const saving = page.waitForEvent("download");
  await section.getByRole("button", { name: "Download the evidence" }).click();
  const download = await saving;
  assert.equal(download.suggestedFilename(), `evidence-${task.id}.tar`);
  assert.deepEqual(readFileSync((await download.path())!), tar);
  assert.ok(requests.includes(`GET /v1/tasks/${task.id}/evidence`));

  // The same archive with one byte changed is not saved, and the page says why.
  await page.route(`${DESK}/v1/tasks/${task.id}/evidence`, async (route) => {
    const served = Buffer.from(await (await world.fetcher()(route.request().url(), { headers: await route.request().allHeaders() })).arrayBuffer());
    served.writeUInt8(served.at(-1)! ^ 1, served.length - 1);
    await route.fulfill({ status: 200, headers: { "content-type": "application/x-tar" }, body: served });
  });
  let saved = false;
  page.on("download", () => void (saved = true));
  await section.getByRole("button", { name: "Download the evidence" }).click();
  await section.getByText("The evidence was not saved").waitFor({ timeout: 20_000 });
  assert.match((await section.textContent()) ?? "", /does not hash to the sha256 the report names/);
  assert.equal(saved, false);
  assert.deepEqual(problems, []);
  await context.close();
});
