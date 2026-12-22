import { after, test } from "node:test";
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { BetaMessage, MessageCreateParamsBase } from "@anthropic-ai/sdk/resources/beta/messages/messages";
import { Hono } from "hono";
import { concat, getAddress, keccak256, zeroAddress, type Hash, type Hex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { canonical } from "@shippedcalls/sdk";
import type { Agent } from "../src/agents.ts";
import { USDG } from "../src/chain.ts";
import { DEV_PRICES, loadConfig } from "../src/config.ts";
import { offlineChecks } from "../src/client/report.ts";
import { deliveryOf } from "../src/delivery.ts";
import { openEnclave } from "../src/enclave.ts";
import { envelopeOf, type Deliverable } from "../src/envelope.ts";
import { books as openBooks } from "../src/ledger.ts";
import { loopDriver, type MessagesApi } from "../src/model.ts";
import { guard } from "../src/net.ts";
import { bondRule, policyOf } from "../src/policy.ts";
import { privateHash, TERMS_V2, type PrivateTerms } from "../src/quote.ts";
import { runnerLauncher } from "../src/runner/desk.ts";
import { checkEvidence } from "../src/runner/evidence-check.ts";
import type { RunnerPart } from "../src/runner/part.ts";
import { testSecrets } from "../src/runner/secrets.ts";
import type { Egress, Open } from "../src/runner/wire.ts";
import { CONDUCT, MACHINE_UNCHECKED, TRUST, UNPROVEN, UNPROVEN_DELIVERY } from "../src/runner/wording.ts";
import { openRuns } from "../src/runs.ts";
import { openStore } from "../src/store.ts";
import { transcript as openTranscript } from "../src/transcript.ts";
import type { EvidenceFile } from "../src/lines.ts";
import { CONCEDING, createWorker, workerSettings } from "../src/worker.ts";
import { workroomFiles } from "../src/workroom/files.ts";
import { shellSettings, workrooms } from "../src/workroom/launcher.ts";
import { LOST, NEVER_STARTED } from "../src/workroom/tool.ts";
import { fakeChains, hirer as client, publicDns } from "./tool-world.ts";
import { browsed, evidenceTar, fakeRunner, IMAGE, relay, runnerKeys, scriptedGuest, tarOf, type FakeRunner, type GuestScript } from "./runner-fake.ts";

const BOUNDED = { timeout: 60_000 };
const dirs: string[] = [];
after(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));
const now = () => Math.floor(Date.now() / 1000);
const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const WALLET = "0x00000000000000000000000000000000000000a1";
const DEPLOYER_KEY = `0x${"4b".repeat(32)}`;
const MACHINE = { sites: ["app.example.com"], hosts: ["rpc.app.example.com"], browser: true, secrets: ["DEPLOYER_KEY"], wait: 600 };
const EGRESS: Egress = { hosts: [{ host: "app.example.com", port: 443, connections: 4, bytesIn: 52_000, bytesOut: 3_100 }], refused: [{ host: "tracker.example.net", port: 443, reason: "not_listed", count: 2 }], bytesIn: 52_000, bytesOut: 3_100 };
const JOB_CHAIN = { get: async () => ({ state: "in_progress" }), deliver: async () => ({ tx: { hash: "0x" } }), evidence: async () => ({ tx: { hash: "0x" } }) };

/**
 * The runner's machine as the test plays it: it beats, takes each workroom, opens a scripted guest for it, relays its
 * stream, and says it closed with its egress once the desk's side ends or the desk asks. `away` stops it answering at
 * all, as a sleeping or crashed machine would. With `refuse`, it refuses every workroom as it opens, for that reason.
 */
function machine(runner: FakeRunner, script: () => GuestScript, { refuse }: { refuse?: string } = {}) {
  const opens: Open[] = [];
  const guests = new Map<string, ReturnType<typeof scriptedGuest>>();
  const relays: ReturnType<typeof relay>[] = [];
  let stopped = false;
  let away = false;
  const close = async (instance: string, why: "ended" | "destroyed") => {
    if (away || !guests.delete(instance)) return;
    await runner.closed(instance, { why, egress: EGRESS });
  };
  const loop = (async () => {
    while (!stopped) {
      if (!away) {
        await runner.beat({ rooms: [...guests.keys()] });
        const work = await runner.work(0);
        for (const open of work.opens) {
          if (opens.some((o) => o.instance === open.instance)) continue;
          opens.push(open);
          if (refuse) {
            await runner.closed(open.instance, { why: "refused", detail: refuse });
            continue;
          }
          const guest = scriptedGuest(open.instance, script());
          guests.set(open.instance, guest);
          await runner.opened(open.instance, { wallet: open.browser ? WALLET : null });
          const moving = relay(runner, open.instance, guest.guest);
          relays.push(moving);
          void moving.ended.then(() => close(open.instance, "ended"));
        }
        for (const instance of work.destroys) await close(instance, "destroyed");
      }
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  })();
  return {
    opens,
    guests,
    away() {
      away = true;
      for (const r of relays) r.stop();
    },
    async stop() {
      stopped = true;
      for (const r of relays) r.stop();
      await loop;
    },
  };
}

async function world({ graceSeconds = 90, waitSeconds = 5 } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "sa-runner-worker-"));
  const shellDir = mkdtempSync(join(tmpdir(), "sa-runner-shell-"));
  dirs.push(dir, shellDir);
  const store = openStore(dir);
  const enclave = await openEnclave({ dataDir: dir, dev: true });
  const keys = runnerKeys();
  const launcher = runnerLauncher({ settings: { ...keys.settings, waitSeconds }, graceSeconds, sweepMs: 100, destroyWaitMs: 2_000 });
  const app = new Hono();
  launcher.routes.mount(app);
  const config = loadConfig({ ...DEV_PRICES, SA_DATA_DIR: dir, SA_PUBLIC_URL: "https://desk.test", SA_SHELL: "1", SA_SHELL_DIR: shellDir, SA_SHELL_LAUNCHER: "runner", SA_RUNNER_KEYS: keys.own.pinned, SA_RUNNER_IMAGE: IMAGE, SA_RUNNER_SECRET: keys.secret.toString("hex"), SA_RUNNER_STEPS: "5" });
  const files = workroomFiles({ settings: shellSettings(config.env), sealer: enclave.sealer, store, secrets: testSecrets({ db: store.db, sealer: enclave.sealer, store }) });
  const agents = new Map<string, Agent>();
  const account = privateKeyToAccount(generatePrivateKey());
  agents.set("1", { id: 1n, row: { agent_id: "1", wallet: account.address, key_name: "k1", kind: "pool", status: "active", evidence: null, created_at: 0 }, account, shipped: { jobs: JOB_CHAIN } } as unknown as Agent);
  store.agents.add({ agent_id: "1", wallet: account.address, key_name: "k1", kind: "pool", status: "active" });
  const runs = openRuns(store.db, enclave.sealer, { publicUrl: "https://desk.test" });
  return { dir, store, enclave, config, files, launcher, runner: fakeRunner(app, keys), agents, runs, books: openBooks(join(dir, "ledgers")) };
}
type World = Awaited<ReturnType<typeof world>>;

/** A runner job, its test secret sent, as the desk records it once funded. */
function jobIn(w: World, { product = "job" as "job" | "run" } = {}) {
  const id = randomUUID();
  const quoteId = randomUUID();
  const part: PrivateTerms = { format: "shipped-agents/terms-private/v1", salt: `0x${"cd".repeat(32)}`, title: "Test the sign-up flow", brief: "Test the sign-up flow on our staging app at desktop and phone sizes, run the contract tests, and report what breaks.", docsUrl: product === "run" ? "https://docs.product.test/start" : null, uploads: [], runner: MACHINE };
  const terms = {
    format: TERMS_V2, private: privateHash(part), quoteId, product, provider: zeroAddress, agentId: "1", agentWallet: w.agents.get("1")!.account.address, client,
    price: { amount: "10000000", asset: USDG, symbol: "USDG", decimals: 6 }, payment: product === "job" ? "shipped-job" : "x402", title: product === "job" ? "Shipped Agents job" : "Commissioned run", skills: [],
    deadline: now() + 86_400, seatDays: null, review: null, visibility: "parties", ownPayees: [], issuedAt: now(), validUntil: now() + 3_600, workroom: true, runner: true,
  };
  w.store.quotes.add({ id: quoteId, product, agent_id: "1", client, caller: null, terms: canonical(terms), terms_hash: keccak256(Buffer.from(canonical(terms))), message: "{}", price: "10000000", private: canonical(part), expires_at: now() + 3_600 });
  w.files.secrets!.put(quoteId, "DEPLOYER_KEY", Buffer.from(DEPLOYER_KEY));
  w.store.tasks.add({ id, product, quote_id: quoteId, engagement_id: "1", agent_id: "1", client, job_id: product === "job" ? "77" : null, payment_key: null, signature: null, parent: null, brief: null, state: "working" });
  return { id, quoteId };
}

type Block = { type: "tool_use"; id: string; name: string; input: unknown };
const use = (name: string, input: unknown): Block => ({ type: "tool_use", id: `toolu_${randomUUID().replace(/-/g, "")}`, name, input });

function model(turn: (n: number) => Block[]) {
  const requests: MessageCreateParamsBase[] = [];
  const api: MessagesApi = {
    stream(params) {
      requests.push(structuredClone(params));
      const content = turn(params.messages.filter((m) => m.role === "assistant").length);
      return { finalMessage: async () => ({ id: "m", type: "message", role: "assistant", model: "claude-opus-5-5", stop_reason: "tool_use", stop_sequence: null, stop_details: null, container: null, context_management: null, diagnostics: null, usage: { input_tokens: 1_000, output_tokens: 200, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, cache_creation: null, server_tool_use: null, iterations: null }, content }) as unknown as BetaMessage };
    },
  };
  return { requests, driver: loopDriver(api, { model: "claude-opus-5-5", effort: "high", maxTokens: 64_000, compactAt: 150_000 }) };
}

function workerIn(w: World, driver: ReturnType<typeof model>["driver"], extra: Partial<Parameters<typeof createWorker>[0]> = {}) {
  const rooms = workrooms(w.launcher, { retries: [5, 5] });
  const worker = createWorker({
    config: w.config,
    chains: fakeChains(new Set()),
    store: w.store,
    pool: { get: (id) => w.agents.get(id.toString()) ?? null, all: () => [...w.agents.values()] },
    books: w.books,
    policy: policyOf(w.config.caps, [], { bond: bondRule(w.config) }),
    enclave: w.enclave,
    driver,
    skills: () => ({ prompt: "", active: [] }),
    products: () => [],
    settings: { ...workerSettings({}), workers: 2 },
    net: () => guard({ resolve: publicDns, transport: async () => new Response("") }),
    seatGate: () => ({ left: () => 10n ** 12n, stop: () => null, release: () => {} }),
    workrooms: rooms,
    files: w.files,
    pause: null,
    ...extra,
  });
  return { worker, rooms };
}

/** What the agent left in /work/out, as the guest packs it, one file held back for holding the secret. */
const OUT = tarOf([{ name: "report.md", bytes: Buffer.from("# Findings\n\nThe sign-up button overflows on a phone.\n") }]);

test("a runner job: shell, a background command and the browser on the test machine, its evidence kept, and a report whose runner section the record backs", BOUNDED, async () => {
  const w = await world();
  const { id, quoteId } = jobIn(w);
  const evidence = evidenceTar(WALLET);
  const m = model((n) =>
    [
      [use("shell", { command: "forge test" })],
      [use("shell", { command: "anvil --port 8545", background: true })],
      [use("browser", { action: "open", session: "home", viewport: "phone", wallet: true, url: "https://app.example.com/" })],
      [use("browser", { action: "click", session: "home", target: { role: "button", name: "Sign up" } })],
      [use("deliver", { summary: "Tested the sign-up flow.", body: "# Findings\n\nThe sign-up button overflows on a phone.", stuck: [] })],
    ][n] ?? [],
  );
  const box = machine(w.runner, () => ({ run: (command) => ({ stdout: `ran ${command}\n` }), out: { bytes: OUT, withheld: 1 }, evidence: evidence.tar }));
  try {
    await workerIn(w, m.driver).worker.tick();
  } finally {
    await box.stop();
    w.launcher.stop();
  }
  const task = w.store.tasks.get(id)!;
  assert.equal(task.state, "delivered", task.error ?? "");

  // The workroom went to the runner with the hire's network and browser, and its secret sealed to the runner's key.
  const [open] = box.opens;
  assert.equal(box.opens.length, 1);
  assert.deepEqual([open!.kind, open!.network, open!.browser, open!.client], ["build", { sites: MACHINE.sites, hosts: MACHINE.hosts }, true, getAddress(client)]);
  assert.deepEqual(w.runner.secretsOf(open!), { DEPLOYER_KEY });
  const guest = [...box.guests.values()][0] ?? null;
  assert.equal(guest, null, "the runner closed it");

  // The model: the conduct rules, the browser, and a shell that can run in the background and names the network.
  const first = m.requests[0]!;
  assert.match(JSON.stringify(first.system), new RegExp(CONDUCT.slice(0, 60).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
  const tools = Object.fromEntries((first.tools ?? []).map((t) => [(t as { name: string }).name, t as { description: string; input_schema: { properties: Record<string, unknown> } }]));
  assert.ok(tools.browser, "the browser tool");
  assert.ok("background" in tools.shell!.input_schema.properties);
  assert.match(tools.shell!.description, /only network is a proxy to the client's hosts \(app\.example\.com, rpc\.app\.example\.com\) and the public code hosts \(github\.com/);
  assert.match(tools.shell!.description, /environment variables of every command: DEPLOYER_KEY/);
  assert.match(JSON.stringify(first.messages), /The client's sites, which you may open and test with the browser tool: app\.example\.com\./);
  for (const request of m.requests) assert.ok(!JSON.stringify(request).includes(DEPLOYER_KEY.slice(2)), "the secret's value never reaches the model");
  const shown = JSON.stringify(m.requests.at(-1)!.messages);
  assert.match(shown, /home-1\.png/, "the model reads the screenshot's name");
  assert.ok(!shown.includes(browsed(1, { session: "home" }).screenshot!.sha256), "and not its hash, which the record keeps");

  // The record and the report's runner section.
  const lines = openTranscript(join(w.dir, "transcripts", `${id}.jsonl`)).lines();
  const browserResults = lines.filter((l) => l.type === "tool_result" && l.name === "browser");
  assert.equal(browserResults.length, 2);
  assert.equal((browserResults[0] as { output: { screenshot: { name: string; sha256: string } } }).output.screenshot.name, "home-1.png", "each step with its screenshot's name and sha256");
  const spawned = lines.find((l) => l.type === "tool_result" && l.name === "shell" && (l.output as { background?: boolean }).background);
  assert.deepEqual((spawned as { output: unknown }).output, { background: true, n: 1, pid: 4001, log: "/work/.bg/1.log" });
  const report = JSON.parse(task.report!) as { deliverable: Deliverable; salt?: Hash };
  const files = evidence.manifest.files.map((f) => ({ name: f.name, kind: f.kind as EvidenceFile["kind"], bytes: f.bytes, sha256: f.sha256 }));
  const manifestBytes = Buffer.from(JSON.stringify(evidence.manifest));
  const opened = lines.find((l) => l.type === "workroom");
  assert.equal(typeof (opened?.type === "workroom" && opened.waited), "number", "the record says how long the workroom waited for the machine");
  const expected: RunnerPart = {
    trust: TRUST,
    wallet: WALLET,
    steps: 2,
    waited: opened?.type === "workroom" ? opened.waited! : -1,
    egress: EGRESS,
    evidence: { size: evidence.tar.length, sha256: sha256(evidence.tar), files: [files[2]!, files[0]!, files[1]!, { name: "manifest.json", kind: "manifest", bytes: manifestBytes.length, sha256: sha256(manifestBytes) }] },
    evidenceNote: null,
    dropped: { screenshots: 1, videos: 0 },
    withheld: 1,
  };
  assert.deepEqual(report.deliverable.runner, expected);
  assert.equal(report.deliverable.workroom?.files?.sha256, sha256(OUT));
  assert.deepEqual(checkEvidence(evidence.tar, report.deliverable.runner!), []);
  assert.match(checkEvidence(Buffer.concat([evidence.tar.subarray(0, 512), Buffer.alloc(evidence.tar.length - 512)]), report.deliverable.runner!).join(), /does not hash/);

  // The evidence is kept sealed, byte for byte, and the hire's secret is gone with its workroom.
  const kept: Buffer[] = [];
  for await (const part of w.files.evidence.read(id)) kept.push(part);
  assert.deepEqual(Buffer.concat(kept), evidence.tar);
  assert.equal(w.files.evidence.held(id), false, "the room it held is free again");
  assert.deepEqual(w.files.secrets!.reveal(quoteId), {});

  // The client's own check of the section, and what step one shows: counts and a salted hash alone.
  const row = w.store.tasks.get(id)!;
  const expectedTask = { task: { id, product: row.product, agentId: row.agent_id, client: row.client, jobId: row.job_id, engagementId: row.engagement_id } };
  const runnerCheck = (raw: string) => offlineChecks(raw, envelopeOf(task.report!), expectedTask).checks.find((c) => c.name === "runner")!;
  assert.equal(runnerCheck(task.report!).ok, true, runnerCheck(task.report!).detail);
  // However well the section matches the record, the machine's own work is listed as not checked.
  assert.deepEqual(offlineChecks(task.report!, envelopeOf(task.report!), expectedTask).notChecked.filter((c) => c.name === "test_machine"), [{ name: "test_machine", detail: MACHINE_UNCHECKED }]);
  const claimed = JSON.parse(task.report!) as { deliverable: Deliverable };
  claimed.deliverable.runner!.steps = 1;
  claimed.deliverable.runner!.trust = "The browser work was attested.";
  assert.match(runnerCheck(JSON.stringify(claimed)).detail, /in the trust sentence, the browser steps\.$/);
  const step = deliveryOf(task.report!, null);
  const salted = (bytes: Hex) => (report.salt ? keccak256(concat([report.salt, bytes])) : keccak256(bytes));
  assert.deepEqual(step.workroom?.runner, { steps: 2, evidenceFiles: 4, evidence: salted(`0x${sha256(evidence.tar)}`) });
  assert.doesNotMatch(JSON.stringify(step), /app\.example\.com|home-1|tracker/);
});

test("a runner that disappears mid-run loses the workroom after the grace period, and the run ends by the lost-workroom path", BOUNDED, async () => {
  const w = await world({ graceSeconds: 1 });
  const { id, quoteId } = jobIn(w, { product: "run" });
  const m = model((n) => [[use("shell", { command: "echo one" })], [use("shell", { command: "forge test" })], [use("deliver", { summary: "Done.", body: "# Done", stuck: [] })]][n] ?? []);
  let box: ReturnType<typeof machine>;
  box = machine(w.runner, () => ({
    run: (command) => {
      if (command === "forge test") box.away();
      return { stdout: "one\n" };
    },
  }));
  try {
    await workerIn(w, m.driver).worker.tick();
  } finally {
    await box.stop();
    w.launcher.stop();
  }
  const task = w.store.tasks.get(id)!;
  assert.deepEqual([task.state, task.error], ["failed", LOST]);
  assert.equal(m.requests.length, 2, "no turn after the loss");
  const lines = openTranscript(join(w.dir, "transcripts", `${id}.jsonl`)).lines();
  assert.deepEqual(lines.filter((l) => l.type === "workroom_closed").map((l) => l.type === "workroom_closed" && [l.why, l.destroyed, l.egress ?? null]), [["lost", null, null]], "lost, not confirmed destroyed while the runner is away");
  const evidence = lines.find((l) => l.type === "evidence");
  assert.equal(evidence?.type === "evidence" && evidence.why, "The workroom stopped before its evidence could be collected.");
  assert.deepEqual(w.files.secrets!.reveal(quoteId), {}, "the secret goes with the failed work");
});

test("with no runner checked in, the workroom waits its bound and the run ends as never started", BOUNDED, async () => {
  const w = await world({ waitSeconds: 1 });
  const { id } = jobIn(w, { product: "run" });
  const m = model((n) => [[use("shell", { command: "ls" })]][n] ?? []);
  try {
    await workerIn(w, m.driver).worker.tick();
  } finally {
    w.launcher.stop();
  }
  const task = w.store.tasks.get(id)!;
  assert.deepEqual([task.state, task.error], ["failed", "The workroom for this work could not be started, so the agent could not do the work."]);
});

test("a site whose proof fails as the workroom opens is the client's doing: a job is delivered with the runtime's account for its reviewer, and a run fails", BOUNDED, async () => {
  for (const product of ["job", "run"] as const) {
    const w = await world();
    const { id, quoteId } = jobIn(w, { product });
    const m = model((n) => [[use("browser", { action: "open", session: "home", viewport: "desktop", url: "https://app.example.com/" })]][n] ?? []);
    const box = machine(w.runner, () => ({}), { refuse: "https://app.example.com/.well-known/shipped-agents.txt answered 503." });
    try {
      await workerIn(w, m.driver).worker.tick();
    } finally {
      await box.stop();
      w.launcher.stop();
    }
    const task = w.store.tasks.get(id)!;
    const lines = openTranscript(join(w.dir, "transcripts", `${id}.jsonl`)).lines();
    const result = lines.find((l) => l.type === "tool_result" && l.name === "browser") as { output?: unknown } | undefined;
    assert.deepEqual(result?.output, { error: "workroom_refused", detail: "The runner refused to open the workroom: https://app.example.com/.well-known/shipped-agents.txt answered 503. The run ends here." }, "the record says what the test machine said");
    assert.equal(m.requests.length, 1, "no turn after the refusal");
    assert.deepEqual(w.files.secrets!.reveal(quoteId), {}, "the secret goes with the work");
    if (product === "run") {
      assert.deepEqual([task.state, task.error], ["failed", UNPROVEN]);
      continue;
    }
    // Delivered for the reviewer to rule on: never conceded, which would credit the client the bond for its own site.
    assert.equal(task.state, "delivered", task.error ?? "");
    assert.notEqual(task.notice, CONCEDING);
    const report = JSON.parse(task.report!) as { deliverable: Deliverable };
    assert.deepEqual([report.deliverable.summary, report.deliverable.stuck], [UNPROVEN_DELIVERY, [UNPROVEN_DELIVERY]]);
  }
});

test("time spent waiting for the test machine is in the work log and the report's runner section", BOUNDED, async () => {
  const w = await world({ waitSeconds: 10 });
  const { id } = jobIn(w);
  const m = model((n) => [[use("shell", { command: "forge test" })], [use("deliver", { summary: "Ran the tests.", body: "# Tests\n\nAll passed.", stuck: [] })]][n] ?? []);
  let box: ReturnType<typeof machine> | null = null;
  // The machine checks in two seconds after the workroom asks for it.
  const late = setTimeout(() => (box = machine(w.runner, () => ({ run: () => ({ stdout: "ok\n" }) }))), 2_000);
  try {
    await workerIn(w, m.driver).worker.tick();
  } finally {
    clearTimeout(late);
    await (box as ReturnType<typeof machine> | null)?.stop();
    w.launcher.stop();
  }
  const task = w.store.tasks.get(id)!;
  const lines = openTranscript(join(w.dir, "transcripts", `${id}.jsonl`)).lines();
  const opened = lines.find((l) => l.type === "workroom");
  const waited = opened?.type === "workroom" ? (opened.waited ?? -1) : -1;
  assert.ok(waited >= 2 && waited <= 5, `waited ${waited} s`);
  assert.equal(task.state, "delivered", task.error ?? "");
  assert.equal((JSON.parse(task.report!) as { deliverable: Deliverable }).deliverable.runner?.waited, waited);
});

test("a browser workroom keeps time before its end for the evidence, and hands it over before it goes even when its time runs out mid-run", BOUNDED, async () => {
  const w = await world();
  const { id } = jobIn(w, { product: "run" });
  const evidence = evidenceTar(WALLET);
  const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
  // The workroom lives 5 s and keeps its last 2 for the evidence. The model's next turns come after the tools stop,
  // and after the workroom's end.
  const requests: unknown[] = [];
  const turns: [number, Block[]][] = [
    [0, [use("browser", { action: "open", session: "home", viewport: "desktop", url: "https://app.example.com/" })]],
    [3_500, [use("browser", { action: "click", session: "home", target: { role: "button", name: "Sign up" } })]],
    [2_500, []],
  ];
  const api: MessagesApi = {
    stream(params) {
      requests.push(params);
      const [wait, content] = turns[params.messages.filter((m) => m.role === "assistant").length] ?? [0, []];
      return { finalMessage: async () => (await sleep(wait), { id: "m", type: "message", role: "assistant", model: "claude-opus-5-5", stop_reason: content.length ? "tool_use" : "end_turn", stop_sequence: null, stop_details: null, container: null, context_management: null, diagnostics: null, usage: { input_tokens: 1_000, output_tokens: 200, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, cache_creation: null, server_tool_use: null, iterations: null }, content }) as unknown as BetaMessage };
    },
  };
  const box = machine(w.runner, () => ({ evidence: evidence.tar }));
  try {
    await workerIn(w, loopDriver(api, { model: "claude-opus-5-5", effort: "high", maxTokens: 64_000, compactAt: 150_000 }), { shell: { ...shellSettings(w.config.env), maxSeconds: 5 }, evidenceReserve: 2 }).worker.tick();
  } finally {
    await box.stop();
    w.launcher.stop();
  }
  const lines = openTranscript(join(w.dir, "transcripts", `${id}.jsonl`)).lines();
  const late = lines.filter((l) => l.type === "tool_result" && l.name === "browser").at(-1) as { output?: { error?: string } };
  assert.equal(late.output?.error, "workroom_ended", "no browser step once the tools stop");
  const kept = lines.find((l) => l.type === "evidence");
  assert.deepEqual(kept?.type === "evidence" && [kept.sha256, kept.why ?? null], [sha256(evidence.tar), null], "collected while the workroom lived");
  const at = (type: string) => lines.findIndex((l) => l.type === type);
  assert.ok(at("evidence") < at("workroom_closed"), "before the workroom was destroyed");
  assert.equal(w.store.tasks.get(id)!.state, "failed", "the run itself ended without a delivery");
});

test("a secret the test machine let through reaches neither the record nor the model: the desk scrubs it too", BOUNDED, async () => {
  const w = await world();
  const { id } = jobIn(w);
  const m = model((n) =>
    [
      [use("shell", { command: "env" })],
      [use("browser", { action: "open", session: "home", viewport: "desktop", url: "https://app.example.com/" })],
      [use("deliver", { summary: "Checked the environment and the home page.", body: "# Findings\n\nNothing broke.", stuck: [] })],
    ][n] ?? [],
  );
  const encoded = Buffer.from(DEPLOYER_KEY).toString("base64");
  const box = machine(w.runner, () => ({
    run: () => ({ stdout: `DEPLOYER_KEY=${DEPLOYER_KEY}\n${encoded}\n`, stderr: `${DEPLOYER_KEY.slice(2).toUpperCase()}\n` }),
    browse: (action, step) => browsed(step, action, { title: `Key ${DEPLOYER_KEY}` }),
    evidence: evidenceTar(WALLET).tar,
  }));
  try {
    await workerIn(w, m.driver).worker.tick();
  } finally {
    await box.stop();
    w.launcher.stop();
  }
  assert.equal(w.store.tasks.get(id)!.state, "delivered", w.store.tasks.get(id)!.error ?? "");
  const record = readFileSync(join(w.dir, "transcripts", `${id}.jsonl`), "utf8");
  const shown = JSON.stringify(m.requests);
  for (const form of [DEPLOYER_KEY.slice(2), DEPLOYER_KEY.slice(2).toUpperCase(), encoded.slice(4, 60)]) {
    assert.ok(!record.includes(form), `the record holds ${form.slice(0, 12)}`);
    assert.ok(!shown.includes(form), `the model read ${form.slice(0, 12)}`);
  }
  const lines = openTranscript(join(w.dir, "transcripts", `${id}.jsonl`)).lines();
  const ran = lines.find((l) => l.type === "tool_result" && l.name === "shell") as { output: { stdout: { head: string } } };
  assert.match(Buffer.from(ran.output.stdout.head, "base64").toString(), /^DEPLOYER_KEY=\[secret:DEPLOYER_KEY\]\n/);
});

test("a runner job with no runner checked in, or whose runner never returns, is given up: the client is credited everything the job holds, the bond included", BOUNDED, async () => {
  for (const runner of ["missing", "gone"] as const) {
    const w = await world({ waitSeconds: 1, graceSeconds: 1 });
    const { id } = jobIn(w);
    const logs: string[] = [];
    let box: ReturnType<typeof machine> | null = null;
    const m = model((n) => [[use("shell", { command: "echo one" })], [use("shell", { command: "forge test" })], [use("deliver", { summary: "Done.", body: "# Done", stuck: [] })]][n] ?? []);
    if (runner === "gone") {
      box = machine(w.runner, () => ({
        run: (command) => {
          if (command === "forge test") box!.away();
          return { stdout: "one\n" };
        },
      }));
    }
    try {
      await workerIn(w, m.driver, { log: (line) => void logs.push(line) }).worker.tick();
    } finally {
      await box?.stop();
      w.launcher.stop();
    }
    const task = w.store.tasks.get(id)!;
    // The test machine is Shipped's: its absence is never the client's doing, so the job is conceded, not delivered.
    assert.deepEqual([task.state, task.error], ["failed", runner === "missing" ? NEVER_STARTED : LOST], runner);
    assert.equal(task.notice, CONCEDING, "the desk gives the job up on the registry, which credits the client all it holds");
    assert.equal(w.runs.delivery(id), null, "no runtime delivery stands in for the work");
    assert.ok(logs.some((line) => line.startsWith(`task ${id}: job 77 not given up yet`) || line.includes(`task ${id}: job 77 given up`)), `the concede was sent for ${runner}: ${logs.join(" | ")}`);
  }
});
