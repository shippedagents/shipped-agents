import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { brotliDecompressSync, gunzipSync } from "node:zlib";
import { createPublicClient, http } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { forkTrouble, startFork, watchFork } from "../ops/anvil.ts";
import { buildWeb } from "../ops/build-web.ts";
import { renderCompose, type Release } from "../ops/release-compose.ts";
import { deskLog, firstCheckpoints, fundingNeeds, rulesOnly, scriptedWork } from "../ops/scripted.ts";
import { SCRIPTED } from "../src/api.ts";
import { openDesk } from "../src/bin/desk.ts";
import { DEV_PRICES, loadConfig } from "../src/config.ts";
import { silent } from "../src/log.ts";
import { chainRegistry } from "../src/chains.ts";
import { capSettings, policyOf } from "../src/policy.ts";
import type { Terms } from "../src/quote.ts";
import { freePort, tool, world, type World } from "./anvil.ts";

const root = join(import.meta.dirname, "..");
const shop = privateKeyToAccount(generatePrivateKey()).address;
let w: World;
let dir: string;
let desk: Awaited<ReturnType<typeof openDesk>>;

const local = (env: Record<string, string> = {}) => ({ ...DEV_PRICES, SA_DEV: "1", SA_PAY_CHAINS: "", SA_DATA_DIR: join(dir, `data-${Math.random().toString(36).slice(2)}`), SA_CHAIN_ID: "31337", SA_RPC_URL: w.url, SA_ENGAGEMENT_REGISTRY: w.registry, SA_PUBLIC_URL: "http://desk.test", ...env });

before(async () => {
  w = await world();
  await w.attest(await w.addAgent(w.accounts.agent), w.accounts.agent.address, "https://example.test/agents/1/evidence.json");
  dir = mkdtempSync(join(tmpdir(), "sa-scripted-"));
  const web = await buildWeb({ out: join(dir, "web") });
  desk = await openDesk(loadConfig(local()), { webDir: web.out, logger: silent, scripted: scriptedWork(shop, "claude-opus-5-5") });
});

after(() => {
  desk?.booted.store.close();
  w?.stop();
  rmSync(dir, { recursive: true, force: true });
});

test("a scripted desk says so on /ready, /v1/config and every page of its record, and nowhere claims a model", async () => {
  const { app } = desk.booted;
  const ready = (await (await app.request("/ready")).json()) as { checks: Record<string, { ok: boolean; detail: string }> };
  assert.deepEqual(ready.checks.model, { ok: true, detail: SCRIPTED });
  const config = (await (await app.request("/v1/config")).json()) as { work: string; runtime: string; takesWork: boolean };
  assert.deepEqual([config.work, config.runtime, config.takesWork], ["scripted", "dev", true], "it takes work with no model key");
  for (const path of ["/agents", "/agents/1", "/numbers", "/catalog", "/agents/404"]) {
    const html = await (await app.request(path)).text();
    assert.match(html, /<main><div class="notice"><strong>Scripted development desk\.<\/strong> A script plays the model here, so the work in every report is canned\./, path);
  }
  assert.doesNotMatch(await (await app.request("/")).text(), /Scripted development desk\./, "the web app says it in its own top strip, from /v1/config");
  assert.equal((await app.request("/agents.json")).headers.get("content-type")?.startsWith("application/json"), true);
});

test("a browser that asks a scripted desk for compression gets pages that decode, and the record's pages still carry the notice", async () => {
  const { app } = desk.booted;
  const plain = await (await app.request("/")).text();
  for (const [accept, encoding, decode] of [["br, gzip", "br", brotliDecompressSync], ["gzip, deflate", "gzip", gunzipSync]] as const) {
    const page = await app.request("/", { headers: { "accept-encoding": accept } });
    assert.equal(page.headers.get("content-encoding"), encoding, accept);
    assert.equal(decode(Buffer.from(await page.arrayBuffer())).toString("utf8"), plain, `the app's page arrives whole when asked for ${accept}`);
    for (const path of ["/agents", "/catalog"]) {
      const record = await app.request(path, { headers: { "accept-encoding": accept } });
      const body = Buffer.from(await record.arrayBuffer());
      const html = record.headers.get("content-encoding") === encoding ? decode(body).toString("utf8") : body.toString("utf8");
      assert.match(html, /<main><div class="notice"><strong>Scripted development desk\.<\/strong>/, `${path} with ${accept}`);
    }
  }
});

test("the scripted review declines what the rules decline and takes the rest, with no model", async () => {
  const config = loadConfig(local());
  const policy = policyOf(config.caps, [], { registry: chainRegistry(config.env), ...capSettings(config.env) });
  const terms = (brief: string) => ({ product: "run", brief, title: "Run", deadline: null, docsUrl: "https://docs.example.com", skills: [], client: shop, price: { amount: "2000000", decimals: 6, symbol: "USDG" } }) as unknown as Terms;
  const screen = rulesOnly(policy, config.env);
  assert.deepEqual(await screen(terms("Call the bank and ask them to raise the card limit for our office.")), { decision: "decline", code: "no_phone", reason: "The agent cannot make phone calls or send text messages.", deliverable: null, caps: null, by: "rules", retryAfter: null });
  assert.equal((await screen(terms("Sign up from the public docs, make a first paid call and note where a new customer gets stuck."))).decision, "take");
  // Its timing rules come from the desk's settings: 45 minutes of work passes the default 30 and not 60 asked there.
  const job = { ...terms("Compare the three cheapest x402 price feeds on Base and report their prices and uptime."), product: "job", docsUrl: null, deadline: Math.floor(Date.now() / 1000) + 900 + 45 * 60 } as unknown as Terms;
  assert.equal((await screen(job)).decision, "take");
  assert.equal(process.env.SA_SCREEN_MIN_WORK_MINUTES, undefined);
  assert.equal((await rulesOnly(policy, { ...config.env, SA_SCREEN_MIN_WORK_MINUTES: "60" })(job)).code, "too_soon");
});

test("a scripted desk checks a draft brief with the same rules and says they are its whole review", async () => {
  const check = async (brief: string) => (await (await desk.booted.app.request("/v1/briefs/check", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ product: "run", docsUrl: "https://docs.example.com", brief }) })).json()) as Record<string, unknown>;
  assert.deepEqual(await check("Sign up from the public docs, make a first paid call and note where a new customer gets stuck."), { decision: "accepted", code: "rules_passed", reason: "The brief passes the desk's fixed rules.", change: null, deliverable: null, by: "rules", complete: true, unreviewed: { code: "scripted", reason: "On this scripted development desk the fixed rules are the whole review, here and when you sign.", retryAfter: null } });
  const declined = await check("Call the bank and ask them to raise the card limit for our office.");
  assert.deepEqual([declined.decision, declined.code, declined.change], ["declined", "no_phone", "Ask for what the call would find out, from sources the agent can read online."]);
});

test("a scripted desk is refused outside development mode, and no release file can turn development mode on", async () => {
  const released = loadConfig(local({ SA_DEV: "0", SA_BLOCKED_PAYEES: "", SA_PUBLIC_URL: "https://desk.test" }));
  assert.equal(released.dev, false);
  await assert.rejects(openDesk(released, { logger: silent, scripted: scriptedWork(shop, "claude-opus-5-5") }), /A scripted desk runs only in development mode \(SA_DEV=1\)/);
  await assert.rejects(openDesk(released, { logger: silent, payer: { chainId: 8453, account: privateKeyToAccount(generatePrivateKey()) } }), /A desk with a payer of its own runs only in development mode \(SA_DEV=1\)/);
  await assert.rejects(openDesk(loadConfig(local()), { logger: silent, scripted: { driver: scriptedWork(shop, "claude-opus-5-5").driver } }), /needs the script's driver and screen/);

  // A release file cannot turn development mode on, so its desk refuses a script as above.
  const recorded = JSON.parse(readFileSync(join(import.meta.dirname, "fixtures", "dstack", "release.json"), "utf8")) as Release;
  const template = readFileSync(join(root, "deploy", "docker-compose.template.yml"), "utf8");
  assert.throws(() => renderCompose(template, { ...recorded, settings: { ...recorded.settings, ...DEV_PRICES, SA_DEV: "1" } }), /SA_DEV has no place in a release/);

  // The script lives under ops/, which the image does not carry, and nothing the image runs imports from there.
  const stages = readFileSync(join(root, "Dockerfile"), "utf8").split(/^FROM /m).slice(1);
  const runtime = stages.at(-1)!;
  assert.deepEqual([...runtime.matchAll(/^COPY (.+)$/gm)].map((m) => m[1]!.split(/\s+/)[0]), ["--from=build", "--from=build"], "the runtime image is the build stage's /app and /data");
  const build = stages.find((s) => /\bAS build\b/.test(s.split("\n")[0]!))!;
  const copied = [...build.matchAll(/^COPY (?!--from)(.+)$/gm)].flatMap((m) => m[1]!.trim().split(/\s+/).slice(0, -1));
  assert.deepEqual(copied.filter((path) => path.startsWith("ops")), []);
  assert.ok(copied.includes("src") && !copied.includes("."), JSON.stringify(copied));
  const imports: string[] = [];
  const walk = (at: string) => {
    for (const entry of readdirSync(at, { withFileTypes: true })) {
      const path = join(at, entry.name);
      if (entry.isDirectory()) walk(path);
      else if (entry.name.endsWith(".ts") && /from "(\.\.\/)+ops\//.test(readFileSync(path, "utf8"))) imports.push(path);
    }
  };
  walk(join(root, "src"));
  assert.deepEqual(imports, []);
});

test("the scripted entry refuses to start with development mode off, and its startup line says the work is scripted", async () => {
  const entry = join(root, "ops", "scripted-desk.ts");
  const refused = spawnSync(process.execPath, ["--disable-warning=ExperimentalWarning", entry], { cwd: root, env: { PATH: process.env.PATH, SA_DEV: "0", SA_RPC_URL: w.url }, encoding: "utf8" });
  assert.equal(refused.status, 2);
  assert.match(refused.stderr, /A scripted desk runs only in development mode: its work is canned\./);

  const port = 20_000 + Math.floor(Math.random() * 20_000);
  const child = spawn(process.execPath, ["--disable-warning=ExperimentalWarning", entry], { cwd: root, env: { PATH: process.env.PATH, ...local({ SA_PORT: String(port), SA_PUBLIC_URL: `http://127.0.0.1:${port}`, SA_WEB_DIR: join(dir, "web") }) }, stdio: ["ignore", "pipe", "pipe"] });
  try {
    let out = "";
    const line = await new Promise<Record<string, unknown>>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`no startup line:\n${out}`)), 30_000);
      child.stdout.on("data", (chunk) => {
        out += chunk;
        const found = out.split("\n").find((l) => l.includes('"msg":"listening"'));
        if (found) {
          clearTimeout(timer);
          resolve(JSON.parse(found));
        }
      });
      child.stderr.on("data", (chunk) => (out += chunk));
      child.once("exit", (code) => reject(new Error(`exited ${code}:\n${out}`)));
    });
    assert.equal(line.work, "scripted");
    assert.equal((line.config as { runtime: string }).runtime, "dev");
    let config: Response | null = null;
    for (let i = 0; i < 50 && !config; i++) config = await fetch(`http://127.0.0.1:${port}/v1/config`).catch(() => new Promise<null>((r) => setTimeout(() => r(null), 100)));
    const served = (await config!.json()) as { work: string; takesWork: boolean };
    assert.equal(served.work, "scripted");
    assert.deepEqual([(line.config as { takesWork: boolean }).takesWork, served.takesWork], [true, true], "the startup line says it takes work, as /v1/config does");
  } finally {
    const exited = new Promise((resolve) => child.once("exit", resolve));
    child.kill("SIGTERM");
    await exited;
  }
});

test("when its fork goes stale, a scripted desk says so once, in one plain line after the desk's own", async (t) => {
  // An upstream that serves the block anvil forks at, then prunes its state as a public node does after a while.
  let pruned = false;
  const block = { number: "0x100", hash: `0x${"11".repeat(32)}`, parentHash: `0x${"22".repeat(32)}`, nonce: "0x0000000000000000", sha3Uncles: `0x${"33".repeat(32)}`, logsBloom: `0x${"00".repeat(256)}`, transactionsRoot: `0x${"44".repeat(32)}`, stateRoot: `0x${"55".repeat(32)}`, receiptsRoot: `0x${"44".repeat(32)}`, miner: `0x${"00".repeat(20)}`, difficulty: "0x0", totalDifficulty: "0x0", extraData: "0x", size: "0x200", gasLimit: "0x1c9c380", gasUsed: "0x0", timestamp: `0x${Math.floor(Date.now() / 1000).toString(16)}`, transactions: [], uncles: [], baseFeePerGas: "0x1", mixHash: `0x${"00".repeat(32)}` };
  const results: Record<string, unknown> = { eth_chainId: "0x1237", eth_blockNumber: "0x100", eth_getBlockByNumber: block, eth_gasPrice: "0x1", eth_getBalance: "0x0", eth_getTransactionCount: "0x0", eth_getCode: "0x" };
  const upstream = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    const answer = (call: { id: number; method: string }) => {
      if (pruned && call.method.startsWith("eth_get") && call.method !== "eth_getBlockByNumber") return { jsonrpc: "2.0", id: call.id, error: { code: -32000, message: `historical state ${"55".repeat(32)} is not available` } };
      return call.method in results ? { jsonrpc: "2.0", id: call.id, result: results[call.method] } : { jsonrpc: "2.0", id: call.id, error: { code: -32601, message: "the method does not exist" } };
    };
    const parsed = JSON.parse(body) as { id: number; method: string } | { id: number; method: string }[];
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(Array.isArray(parsed) ? parsed.map(answer) : answer(parsed)));
  });
  await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  const port = await freePort();
  const anvil = await startFork(tool("anvil"), `http://127.0.0.1:${(upstream.address() as AddressInfo).port}`, port);
  t.after(() => {
    anvil.kill("SIGKILL");
    upstream.closeAllConnections();
    upstream.close();
  });

  pruned = true;
  const reads = createPublicClient({ transport: http(`http://127.0.0.1:${port}`, { retryCount: 0 }) });
  const error = await reads.getBalance({ address: privateKeyToAccount(generatePrivateKey()).address }).then(() => null, (e: Error) => e);
  assert.match(String(error), /historical state \w+ is not available/, "anvil passes the upstream's answer on");
  const lines: string[] = [];
  const log = deskLog((line) => lines.push(line));
  log.warn("treasury pass failed", { error });
  log.error("pool loop failed", { error });
  log.info("ops: request", { path: "/v1/ops/funding" });
  const STALE = "The fork has gone stale: its RPC no longer serves the state of the block it was forked from, so the fork cannot read anything it has not read already, and new jobs fail to open. Start it again to fork from the latest block, or set FORK_RPC_URL to an archive endpoint.";
  assert.deepEqual(lines.map((line) => (line.startsWith("{") ? (JSON.parse(line) as { msg: string }).msg : line)), ["treasury pass failed", STALE, "pool loop failed"]);

  // The watch notices it with no request at all, and says so once.
  const told: string[] = [];
  const stop = watchFork(port, (answer) => told.push(answer), { seconds: 0.1 });
  t.after(stop);
  for (let i = 0; i < 50 && told.length === 0; i++) await new Promise((resolve) => setTimeout(resolve, 100));
  await new Promise((resolve) => setTimeout(resolve, 400));
  assert.equal(told.length, 1, "the watch noticed once");
  assert.equal(forkTrouble(told[0]!), STALE);
});

test("the scripted treasury says the fork stopped when the funding list cannot be read for that reason", async () => {
  const need = { address: shop, amount: "0.01", token: "ETH" };
  assert.deepEqual(await fundingNeeds(async () => Response.json({ needs: [need] }), w.url), [need]);
  const unreadable = async () => Response.json({ error: "chain_unavailable", detail: "Robinhood Chain did not answer." }, { status: 503 });
  const stopped = `http://127.0.0.1:${await freePort()}`;
  await assert.rejects(fundingNeeds(unreadable, stopped), { message: `The fork at ${stopped} has stopped answering, so the treasury funded nothing. Stop the desk with Ctrl-C and start it again.` });
  await assert.rejects(fundingNeeds(async () => Promise.reject(new TypeError("fetch failed")), stopped), /has stopped answering/, "nor when the desk did not answer at all");
  await assert.rejects(fundingNeeds(unreadable, w.url), { message: "The desk's funding list could not be read, so the treasury funded nothing: Robinhood Chain did not answer." });
});

test("the tour reads the numbers only once every ledger they name has its first checkpoint", async () => {
  // An agent provisioned a moment ago: its ledger is named at once, its first checkpoint comes a few reads later.
  let reads = 0;
  const get = (async (url: string) => {
    if (url.endsWith("/numbers.json")) return Response.json({ ledgers: [{ agentId: "1", checkpoints: "/agents/1/checkpoints.json" }, { agentId: "3", checkpoints: "/agents/3/checkpoints.json" }] });
    const fresh = url.includes("/agents/3/") && ++reads < 3;
    return Response.json({ latest: fresh ? null : { count: 1 } });
  }) as typeof fetch;
  const waits: number[] = [];
  await firstCheckpoints("http://desk.test", { get, wait: async (ms) => void waits.push(ms) });
  assert.equal(waits.length, 2, "it waited for agent 3's first checkpoint instead of racing it");
  const never = (async (url: string) => Response.json(url.endsWith("/numbers.json") ? { ledgers: [{ agentId: "3", checkpoints: "/agents/3/checkpoints.json" }] } : { latest: null })) as typeof fetch;
  await assert.rejects(firstCheckpoints("http://desk.test", { seconds: 0, get: never, wait: async () => {} }), /Agent 3 still has no checkpoint 0 s on/);
});
