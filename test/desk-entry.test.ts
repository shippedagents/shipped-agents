import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RPC_URLS } from "@shippedcalls/sdk";
import { buildWeb } from "../ops/build-web.ts";
import { openDesk, webRpc } from "../src/bin/desk.ts";
import { DEV_PRICES, loadConfig } from "../src/config.ts";
import { logger } from "../src/log.ts";
import { world, type World } from "./anvil.ts";

// The local chain is the only one this desk reaches.
process.env.SA_PAY_CHAINS = "";

let w: World;
let dir: string;
let desk: Awaited<ReturnType<typeof openDesk>>;
let jobs: { stop: () => unknown }[] = [];
const lines: { level: string; msg: string; agentId?: string; error?: { message: string } }[] = [];
const mine = (blocks: number) => w.reads.request({ method: "anvil_mine", params: [`0x${blocks.toString(16)}`] } as never);

before(async () => {
  w = await world();
  await w.attest(await w.addAgent(w.accounts.agent), w.accounts.agent.address, "https://example.test/agents/1/evidence.json");
  dir = mkdtempSync(join(tmpdir(), "sa-desk-entry-"));
  const web = await buildWeb({ out: join(dir, "web") });
  const config = loadConfig({ ...DEV_PRICES, SA_DEV: "1", SA_DATA_DIR: join(dir, "data"), SA_CHAIN_ID: "31337", SA_RPC_URL: w.url, SA_ENGAGEMENT_REGISTRY: w.registry, SA_PUBLIC_URL: "http://desk.test" });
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
