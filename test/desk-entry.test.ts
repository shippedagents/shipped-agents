import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { keccak256, stringToBytes, zeroHash } from "viem";
import { canonical, RPC_URLS } from "@shippedcalls/sdk";
import { buildWeb } from "../ops/build-web.ts";
import { openDesk, webRpc } from "../src/bin/desk.ts";
import { DEV_PRICES, loadConfig, type Config } from "../src/config.ts";
import { logger } from "../src/log.ts";
import { ROUTES } from "../src/openapi.ts";
import { buildQuote, messageToJson, quoteRequest } from "../src/quote.ts";
import { leaks, routePaths } from "../ops/marker-scan.ts";
import { chainProbes } from "../src/server.ts";
import { world, type World } from "./anvil.ts";

// The local chain is the only one this desk reaches.

let w: World;
let dir: string;
let webDir: string;
let desk: Awaited<ReturnType<typeof openDesk>>;
let jobs: { stop: () => unknown }[] = [];
let config: Config;
const lines: { level: string; msg: string; agentId?: string; error?: { message: string } }[] = [];
const mine = (blocks: number) => w.reads.request({ method: "anvil_mine", params: [`0x${blocks.toString(16)}`] } as never);

before(async () => {
  w = await world();
  await w.attest(await w.addAgent(w.accounts.agent), w.accounts.agent.address, "https://example.test/agents/1/evidence.json");
  dir = mkdtempSync(join(tmpdir(), "sa-desk-entry-"));
  const web = await buildWeb({ out: join(dir, "web") });
  webDir = web.out;
  config = loadConfig({ ...DEV_PRICES, SA_DEV: "1", SA_PAY_CHAINS: "", SA_DATA_DIR: join(dir, "data"), SA_CHAIN_ID: "31337", SA_RPC_URL: w.url, SA_ENGAGEMENT_REGISTRY: w.registry, SA_PUBLIC_URL: "http://desk.test" });
  // What a desk that had email updates on kept: this one boots with them off.
  mkdirSync(join(dir, "data"), { recursive: true });
  const earlier = new DatabaseSync(join(dir, "data", "desk.sqlite"));
  earlier.exec("create table notice_requests (id text primary key, sealed blob); create table notice_log (kind text, at integer); insert into notice_requests values ('r1', x'00'); insert into notice_log values ('paid', 1);");
  earlier.close();
  desk = await openDesk(config, { webDir: web.out, logger: logger({ write: (line) => void lines.push(JSON.parse(line)) }) });
  jobs = desk.start();
  // The desk indexes 20 blocks behind the head.
  await mine(20);
  await desk.index.sync();
});

after(async () => {
  for (const job of jobs) await job.stop();
  desk?.booted.store.close();
  w?.stop();
  rmSync(dir, { recursive: true, force: true });
});

test("the desk entry point mounts the public record, the numbers, MCP, A2A and the web app", async () => {
  const { app } = desk.booted;
  for (const path of ["/agents", "/agents.json", "/agents/1", "/agents/1/data.json", "/numbers", "/numbers.json", "/numbers/hires.json", "/catalog", "/llms.txt", "/skill.md", "/.well-known/agent-card.json", "/openapi.json", "/"]) {
    const res = await app.request(path);
    assert.equal(res.status, 200, path);
  }
  assert.match(await (await app.request("/agents")).text(), /href="\/agents\/1"/);
  assert.equal(((await (await app.request("/v1/config")).json()) as { work: string }).work, "model");
  assert.doesNotMatch(await (await app.request("/agents")).text(), /Scripted development desk/);
  assert.deepEqual(((await (await app.request("/web/settings.json")).json()) as { rpc: string[] }).rpc, [w.url]);
  assert.ok(desk.web, "the web build's tree is reported");

  const mcp = await app.request("/mcp", { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1" } } }) });
  assert.equal(mcp.status, 200, await mcp.clone().text());
  const initialized = JSON.parse((await mcp.text()).match(/^data: (.+)$/m)![1]!) as { result: { instructions: string } };
  assert.match(initialized.result.instructions, /This desk runs in development mode, not in an enclave/);
  const a2a = (await (await app.request("/a2a", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "GetTask", params: { id: "nope" } }) })).json()) as { jsonrpc: string; error?: { message: string } };
  assert.equal(a2a.error?.message, "No task has that id.");
});

const RECORD = "The public record, listed in docs/verify/public-record.md.";
const NUMBERS = "The public numbers, explained in docs/verify/numbers.md.";
/** Routes the desk serves that docs/api.md leaves out, each with where it is described instead. */
const OUTSIDE_THE_API: Record<string, string> = {
  "GET /agents": RECORD,
  "GET /agents.json": RECORD,
  "GET /agents/:id": RECORD,
  "GET /agents/:id/priors": RECORD,
  "GET /agents/:id/data.json": RECORD,
  "GET /agents/:id/evidence.json": RECORD,
  "GET /agents/:id/runtimes.json": RECORD,
  "GET /agents/:id/registration.json": RECORD,
  "GET /agents/:id/ledger.jsonl": RECORD,
  "GET /agents/:id/skills.jsonl": RECORD,
  "GET /agents/:id/checkpoints.json": RECORD,
  "GET /agents/:id/checkpoints/:file": RECORD,
  "GET /products/:id": RECORD,
  "GET /products/:id/data.json": RECORD,
  "GET /catalog": RECORD,
  "GET /catalog/:id": RECORD,
  "GET /.well-known/agent-registration.json": RECORD,
  "GET /numbers": NUMBERS,
  "GET /numbers.json": NUMBERS,
  "GET /numbers/hires.json": NUMBERS,
  "GET /seats/:agentId/usage": "The usage statement as a page for the browser; docs/api.md has it as JSON at /v1/seats/{agentId}/usage.",
  "GET /llms.txt": "Text for language models, described in docs/reference/llms-txt.md.",
  "GET /skill.md": "Text for language models, described in docs/reference/llms-txt.md.",
  "GET /.well-known/agent-card.json": "The A2A agent card, described in docs/reference/a2a.md.",
  "POST /a2a": "A2A JSON-RPC, described in docs/reference/a2a.md.",
  "ALL /mcp": "MCP over streamable HTTP, described in docs/reference/mcp.md.",
  "GET /web/settings.json": "The web app's own settings, described in docs/web.md.",
  "GET /web/*": "The web app's files, described in docs/web.md.",
};

test("before a job's acceptance, no route the deployed desk mounts, the public record and the numbers included, serves its report or summary, public or not", async () => {
  const { app, store, deskAccount } = desk.booted;
  const MARKS = ["Wombat83cd", "Ibex29ab"];
  const client = "0x00000000000000000000000000000000000000C1";
  const now = Math.floor(Date.now() / 1000);
  const ids = { tasks: [] as string[], quotes: [] as string[], terms: [] as string[], agents: ["1"] };
  for (const visibility of ["public", "parties"] as const) {
    const request = quoteRequest.parse({ product: "job", client, title: "Market scan", brief: "Find the five largest x402 sellers on Base.", amount: "10", deadline: now + 2 * 3600, reviewer: "0x00000000000000000000000000000000000000C2", visibility });
    const q = buildQuote(request, { config, provider: deskAccount.address, agentId: 1n, agentWallet: w.accounts.agent.address, now, registry: w.registry });
    store.quotes.add({ id: q.terms.quoteId, product: "job", agent_id: "1", client, caller: null, terms: q.document, terms_hash: q.termsHash.toLowerCase(), message: messageToJson(q.message), price: q.terms.price.amount, private: canonical(q.private), expires_at: q.terms.validUntil });
    const taskId = crypto.randomUUID();
    store.tasks.add({ id: taskId, product: "job", quote_id: q.terms.quoteId, engagement_id: null, agent_id: "1", client, job_id: "5", payment_key: null, signature: null, parent: null, brief: null, state: "working" });
    const deliverable = { taskId, product: "job", agentId: "1", agentWallet: w.accounts.agent.address, client, engagementId: null, jobId: "5", termsHash: q.termsHash, summary: `The cheapest is ${MARKS[0]}.`, body: `# Result\n\n${MARKS[1]}`, stuck: [], payments: [], ledgerHead: zeroHash, deliveredAt: now };
    const transcript = [{ seq: 0, at: now, type: "deliver", prev: zeroHash, hash: keccak256(stringToBytes(taskId)) }];
    store.tasks.move(taskId, "working", "delivered", { report: canonical({ format: "shipped-agents/report/v1", deliverable, deliverableHash: keccak256(stringToBytes(canonical(deliverable))), transcript, attestation: { type: "dev", quote: null, attestation: null, reportData: zeroHash } }) });
    ids.tasks.push(taskId);
    ids.quotes.push(q.terms.quoteId);
    ids.terms.push(q.termsHash.toLowerCase());
  }
  const leaked: string[] = [];
  for (const { path } of routePaths(app.routes, ids)) {
    store.db.prepare("delete from rate_buckets").run();
    leaked.push(...leaks(await (await app.request(path)).text(), MARKS).map((m) => `${path}: ${m}`));
  }
  for (const id of ids.tasks) {
    store.db.prepare("delete from rate_buckets").run();
    const a2a = await app.request("/a2a", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "GetTask", params: { id } }) });
    leaked.push(...leaks(await a2a.text(), MARKS).map((m) => `A2A GetTask ${id}: ${m}`));
  }
  assert.deepEqual(leaked, []);
  assert.ok(routePaths(app.routes, ids).some((p) => p.path.startsWith("/numbers")) && routePaths(app.routes, ids).some((p) => p.path === "/agents/1/ledger.jsonl"), "the record and the numbers were searched");
  store.db.prepare("delete from rate_buckets").run();
});

test("a desk that boots with email updates off forgets every request one with them on kept", () => {
  const db = desk.booted.store.db;
  assert.deepEqual([db.prepare("select count(*) as n from notice_requests").get(), db.prepare("select count(*) as n from notice_log").get()].map((r) => Number((r as { n: number }).n)), [0, 0]);
  assert.ok(lines.some((l) => l.msg.startsWith("notices: email updates are off; forgot the requests")));
});

test("every route the desk serves is in the API document, or listed with where it is described instead", () => {
  // Middleware is registered as ALL with a handler that takes next; an endpoint for every method takes the context only.
  const served = new Set(desk.booted.app.routes.filter((r) => r.method !== "ALL" || r.handler.length < 2).map((r) => `${r.method} ${r.path}`));
  const documented = new Set(ROUTES.map((r) => `${r.method.toUpperCase()} ${r.path}`));
  const pages = new Set((JSON.parse(readFileSync(join(webDir, "manifest.json"), "utf8")) as { routes: string[] }).routes.map((path) => `GET ${path}`));
  assert.ok(served.size > documented.size, "the whole router was read");
  assert.deepEqual([...served].filter((r) => !documented.has(r) && !(r in OUTSIDE_THE_API) && !pages.has(r)), [], "served with no section in docs/api.md and no reason above");
  // A runner hire's test secrets go only to a desk whose workrooms run on the test machine; this one answers as before it.
  const runnerOnly = ["PUT /v1/quotes/:id/secrets/:name", "GET /v1/quotes/:id/secrets", "GET /v1/tasks/:id/evidence"];
  assert.deepEqual([...documented].filter((r) => !served.has(r) && !runnerOnly.includes(r)), [], "in docs/api.md but not served");
  assert.deepEqual(runnerOnly.filter((r) => served.has(r)), [], "the test machine's routes only where it runs");
  assert.deepEqual(Object.keys(OUTSIDE_THE_API).filter((r) => !served.has(r) || documented.has(r)), [], "a reason for a route that is not served or is documented");
});

test("a desk with no model key says in /ready and /v1/config that it takes no work", async () => {
  const ready = (await (await desk.booted.app.request("/ready")).json()) as { checks: Record<string, { ok: boolean; detail: string }> };
  assert.deepEqual(ready.checks.model, { ok: false, detail: "SA_ANTHROPIC_API_KEY is not set: the desk cannot review briefs or run agents, so it takes no work." });
  assert.equal(((await (await desk.booted.app.request("/v1/config")).json()) as { takesWork: boolean }).takesWork, false);
});

test("/v1/config lists caps only for the chains the agents pay on", async () => {
  const { caps } = (await (await desk.booted.app.request("/v1/config")).json()) as { caps: { chainId: number }[] };
  assert.deepEqual(caps.filter((c) => c.chainId !== 31337), [], "SA_PAY_CHAINS is empty, so nothing on Base or any other chain");
});

test("/ready reports the indexer's lag against a fresh head", async () => {
  const indexer = async () => ((await (await desk.booted.app.request("/ready")).json()) as { checks: Record<string, { ok: boolean; detail: string }> }).checks.indexer;
  assert.deepEqual(await indexer(), { ok: true, detail: "20 blocks behind the head." });
  await mine(5);
  assert.deepEqual(await indexer(), { ok: true, detail: "25 blocks behind the head." });
});

test("/ready says the RPC is the fault when it does not answer, on the RPC's check and the registry's", async () => {
  const live = chainProbes(w.reads, w.registry);
  assert.equal((await live.rpc()).ok, true);
  assert.deepEqual(await live.registry(), { ok: true, detail: w.registry });
  const down = () => Promise.reject(new Error("HTTP request failed: fetch failed"));
  const dead = chainProbes({ getBlockNumber: down, getCode: down } as never, w.registry);
  assert.deepEqual(await dead.rpc(), { ok: false, detail: "The desk could not read the chain: its RPC did not answer within five seconds, or answered with an error. Check SA_RPC_URL and the endpoint." });
  assert.deepEqual(await dead.registry(), { ok: false, detail: "The Engagement Registry could not be read, because the RPC did not answer." });
});

test("/ready names the kinds of what needs a person once the alerts pass has run", async () => {
  const attention = async () => ((await (await desk.booted.app.request("/ready")).json()) as { checks: Record<string, { ok: boolean; detail: string }> }).checks.attention;
  assert.deepEqual(await attention(), { ok: true, detail: "Not checked yet." });
  await desk.booted.alerts.pass();
  assert.deepEqual(await attention(), { ok: false, detail: "Needs a person: funding." }, "the desk's new wallet has no gas yet");
});

test("a checkpoint that fails is logged as an error on the desk's own log", async () => {
  mkdirSync(join(dir, "data", "ledgers"), { recursive: true });
  writeFileSync(join(dir, "data", "ledgers", "77.jsonl"), "not a ledger entry\n");
  desk.booted.store.agents.add({ agent_id: "77", wallet: "0x0000000000000000000000000000000000000077", key_name: "agent-77", kind: "pool", status: "idle" });
  await desk.record.tick();
  const failed = lines.find((l) => l.msg === "record: checkpoint failed");
  assert.equal(failed?.level, "error");
  assert.equal(failed?.agentId, "77");
  assert.match(failed!.error!.message, /unreadable entry/);
  await desk.record.tick();
  await desk.record.tick();
  await desk.booted.alerts.pass();
  assert.match(desk.booted.alerts.list().alerts.find((a) => a.key === "checkpoint:77")?.detail ?? "", /^Agent 77's checkpoint failed 3 times in a row: .*unreadable entry/, "and three in a row need a person");
});

test("an indexer that keeps failing to sync needs a person, and one pass that works clears it", async () => {
  const sync = desk.index.sync;
  desk.index.sync = async () => {
    throw new Error("The RPC answered HTTP 503.");
  };
  try {
    for (let i = 0; i < 4; i++) await desk.syncIndex();
    await desk.booted.alerts.pass();
    assert.equal(desk.booted.alerts.list().alerts.find((a) => a.key === "loop:indexer")?.detail, "The indexer loop failed 4 passes in a row: The RPC answered HTTP 503.");
    assert.equal(lines.filter((l) => l.msg === "indexer sync failed").length, 4);
  } finally {
    desk.index.sync = sync;
  }
  await desk.syncIndex();
  await desk.booted.alerts.pass();
  assert.equal(desk.booted.alerts.list().alerts.find((a) => a.key === "loop:indexer"), undefined);
});

test("a development desk hands the web app its own local node, also on a fork of Robinhood Chain, and listens on loopback", () => {
  const dev = (env: Record<string, string>) => loadConfig({ ...DEV_PRICES, SA_DEV: "1", ...env });
  assert.deepEqual(webRpc(dev({ SA_CHAIN_ID: "4663", SA_RPC_URL: "http://127.0.0.1:8611" })), ["http://127.0.0.1:8611"], "a fork desk's page reads the fork");
  assert.deepEqual(webRpc(dev({ SA_CHAIN_ID: "31337", SA_RPC_URL: "http://localhost:8545, http://127.0.0.1:8546" })), ["http://localhost:8545", "http://127.0.0.1:8546"]);
  assert.deepEqual(webRpc(dev({ SA_CHAIN_ID: "4663", SA_RPC_URL: "https://rpc.example/key-abc" })), [...RPC_URLS], "a remote endpoint, which can carry a key, is never handed out");
  assert.deepEqual(webRpc(loadConfig({ ...DEV_PRICES, SA_CHAIN_ID: "4663", SA_RPC_URL: "http://127.0.0.1:8611" })), [...RPC_URLS], "outside development only public endpoints");
  assert.equal(dev({}).host, "127.0.0.1");
  assert.equal(loadConfig({ ...DEV_PRICES }).host, undefined, "outside development the desk listens on every interface");
  assert.equal(dev({ SA_HOST: "0.0.0.0" }).host, "0.0.0.0");
  assert.throws(() => dev({ SA_HOST: "everywhere" }), /SA_HOST is an IP address/);
});
