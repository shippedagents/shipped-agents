// Boots the real server entry (src/bin/desk.ts) in dev mode against an anvil fork of Robinhood Chain mainnet, funds
// what it asks for, waits for its pool agent, then reads every public surface and runs `verify` on the agent.
//
//   node --disable-warning=ExperimentalWarning ops/smoke-desk.ts [--keep] [--scripted]
//
// --scripted boots the scripted development desk (ops/scripted-desk.ts) instead: the same entry with a script for a
// model, so /ready passes and says so.
//
// FORK_RPC_URL names the Robinhood Chain mainnet endpoints to fork, comma-separated and never printed; the SDK's public
// ones when it is not set. ANVIL_BIN names the anvil to start; CI pins 1.5.1, the version tested on a Robinhood Chain
// fork, and the script prints which anvil it starts. When every endpoint refuses or does not answer, the script tries
// them again with growing waits for up to FORK_RETRY_SECONDS, then stops with one line that says so; a port another
// program holds stops it at once (FORK_PORT moves the fork and the desk). Killing it, or the npm that started it,
// stops the fork and the desk.
import { spawn, spawnSync } from "node:child_process";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createPublicClient, createTestClient, createWalletClient, defineChain, erc20Abi, http, parseEther, parseUnits, type Address } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { signOperator } from "../src/access.ts";
import { engagementRegistryBytecode } from "../src/abi/engagement-registry.bytecode.ts";
import { engagementRegistryAbi } from "../src/abi/engagement-registry.ts";
import { IDENTITY_REGISTRY, USDG } from "../src/chain.ts";
import { anvilBin, exitOnSecondSignal, exitWithParent, forkEndpoints, forkFailed, forkPatience, forkTrouble, portFree, startFork, watchFork } from "./anvil.ts";

const PORT = Number(process.env.FORK_PORT ?? 8621);
const API = `http://127.0.0.1:${PORT + 1}`;
const LOCAL = `http://127.0.0.1:${PORT}`;
// Before anything that can fail on the fork: each such failure is one line, not a stack.
process.on("uncaughtException", forkFailed);
const ANVIL = anvilBin();
const WHALE: Address = "0x8366a39cc670b4001a1121b8f6a443a643e40951";
const KEEP = process.argv.includes("--keep");
const SCRIPTED = process.argv.includes("--scripted");
const OUT = join(import.meta.dirname, "out");

const chain = defineChain({ id: 4663, name: "fork", nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 }, rpcUrls: { default: { http: [LOCAL] } } });
const pub = createPublicClient({ chain, transport: http(LOCAL, { timeout: 120_000 }) });
const test = createTestClient({ chain, mode: "anvil", transport: http(LOCAL, { timeout: 120_000 }) });
const step = (message: string) => console.log(`- ${message}`);
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

exitWithParent();
exitOnSecondSignal();
step(ANVIL.line);
await portFree(PORT + 1, "desk");
const upstreams = forkEndpoints();
const anvil = await startFork(ANVIL.path, upstreams, PORT, { patience: forkPatience() });
watchFork(PORT, (answer) => console.log(forkTrouble(answer)));
const children = [anvil];
const dataDir = mkdtempSync(join(tmpdir(), "shipped-agents-smoke-"));
process.on("exit", () => {
  children.forEach((c) => c.kill("SIGTERM"));
  rmSync(dataDir, { recursive: true, force: true });
});
// Ctrl-C ends a --keep run; exiting through process.exit runs the cleanup above.
for (const signal of ["SIGINT", "SIGTERM"] as const) process.on(signal, () => process.exit(signal === "SIGINT" ? 130 : 143));

const fund = async (to: Address, eth: string, usdg: string) => {
  await test.setBalance({ address: to, value: parseEther(eth) });
  if (usdg === "0") return;
  await test.setBalance({ address: WHALE, value: parseEther("1") });
  const hash = await createWalletClient({ account: WHALE, chain, transport: http(LOCAL) }).writeContract({ address: USDG, abi: erc20Abi, functionName: "transfer", args: [to, parseUnits(usdg, 6)] });
  await pub.waitForTransactionReceipt({ hash });
};

const deployer = privateKeyToAccount(generatePrivateKey());
await fund(deployer.address, "1", "0");
const deploy = await pub.waitForTransactionReceipt({ hash: await createWalletClient({ account: deployer, chain, transport: http(LOCAL) }).deployContract({ abi: engagementRegistryAbi, bytecode: engagementRegistryBytecode, args: [IDENTITY_REGISTRY] }) });
const registry = deploy.contractAddress!;
step("registry deployed on the fork");

const operator = privateKeyToAccount(generatePrivateKey());
const desk = spawn(process.execPath, ["--disable-warning=ExperimentalWarning", SCRIPTED ? "ops/scripted-desk.ts" : "src/bin/desk.ts"], {
  cwd: join(import.meta.dirname, ".."),
  env: { PATH: process.env.PATH, SA_DEV: "1", SA_DATA_DIR: dataDir, SA_PORT: String(PORT + 1), SA_PUBLIC_URL: API, SA_RPC_URL: LOCAL, SA_ENGAGEMENT_REGISTRY: registry, SA_REGISTRY_FROM_BLOCK: deploy.blockNumber.toString(), SA_REVENUE_WALLET: privateKeyToAccount(generatePrivateKey()).address, SA_IDLE_SEATS: "1", SA_OPERATORS: operator.address, SA_PAY_CHAINS: "" },
  stdio: ["ignore", "pipe", "pipe"],
});
children.push(desk);
let logs = "";
desk.stdout.on("data", (d) => (logs += d));
desk.stderr.on("data", (d) => (logs += d));
let exited: number | null = null;
desk.once("exit", (code) => (exited = code ?? 1));
for (let i = 0; ; i++) {
  if (exited !== null) throw new Error(`the desk stopped (exit ${exited}) before it answered:\n${logs}`);
  if (await fetch(`${API}/health`).then((res) => res.ok, () => false)) break;
  if (i > 60) throw new Error(`the desk did not answer ${API}/health within 30 s:\n${logs}`);
  await wait(500);
}
step("desk up");

const get = async (path: string, headers: Record<string, string> = {}) => {
  const res = await fetch(`${API}${path}`, { headers });
  return { status: res.status, type: res.headers.get("content-type") ?? "", text: await res.text() };
};

/** The first agent the agents page lists whose record says it takes jobs and runs: with an idle seat, both kinds are listed. */
async function poolAgent(): Promise<string | null> {
  const ids = [...new Set([...(await get("/agents")).text.matchAll(/\/agents\/(\d+)/g)].map((m) => m[1]!))];
  for (const id of ids) {
    const record = await get(`/agents/${id}/data.json`);
    if (record.status === 200 && (JSON.parse(record.text) as { service: { kind: string } | null }).service?.kind === "pool") return id;
  }
  return null;
}

/** Sends what the desk's funding needs list, as the treasury would; a new agent's bond float shows once it exists. */
async function fundNeeds() {
  const { needs } = JSON.parse((await get("/v1/ops/funding", await signOperator(operator, { desk: API, method: "GET", path: "/v1/ops/funding" }))).text) as { needs: { address: Address; amount: string | null; token: string }[] };
  for (const need of needs) await fund(need.address, need.token === "ETH" ? "0.01" : "0", need.token === "USDG" ? (need.amount ?? "0") : "0");
}

let agentId: string | null = null;
for (let round = 0; round < 40 && !agentId; round++) {
  await fundNeeds();
  // The indexer reads the registry 20 blocks behind the head, and the fork only mines when something is sent.
  await test.mine({ blocks: 25 });
  agentId = await poolAgent();
  if (!agentId) await wait(5_000);
}
assert.ok(agentId, `no agent appeared:\n${logs}`);
step(`pool agent ${agentId} provisioned after the desk's funding needs were met`);
await fundNeeds();
await wait(40_000);

const surfaces = ["/agents", "/agents.json", `/agents/${agentId}`, `/agents/${agentId}/data.json`, `/agents/${agentId}/ledger.jsonl`, `/agents/${agentId}/checkpoints.json`, "/numbers", "/numbers.json", `/agents/${agentId}/registration.json`, `/agents/${agentId}/evidence.json`, "/.well-known/agent-card.json", "/.well-known/agent-registration.json", "/llms.txt", "/skill.md", "/v1/config", "/openapi.json", "/v1/catalog", "/catalog", `/v1/agents/${agentId}/skills`];
mkdirSync(OUT, { recursive: true });
const dump: Record<string, string> = {};
for (const path of surfaces) {
  const res = await get(path);
  assert.equal(res.status, 200, `${path}: ${res.status} ${res.text.slice(0, 200)}`);
  dump[path] = res.text;
}
step(`all ${surfaces.length} public surfaces answer 200`);
assert.equal((await get("/v1/ops/funding")).status, 401, "funding needs are behind operator auth");
const ready = await get("/ready");
const checks = (JSON.parse(ready.text) as { checks: Record<string, { ok: boolean; detail: string }> }).checks;
assert.equal(ready.status, SCRIPTED ? 200 : 503, "not ready without a model key, unless a script plays the model");
assert.deepEqual(Object.entries(checks).filter(([, c]) => !c.ok).map(([name]) => name), SCRIPTED ? [] : ["model"]);
if (SCRIPTED) assert.match(checks.model!.detail, /^Scripted development desk/);
assert.ok(!upstreams.some((url) => ready.text.includes(url)), "the RPC URL is not in the readiness answer");
step(SCRIPTED ? "ready passes every check and says a script plays the model" : "ready names each check; only the model key is missing");
assert.ok(!upstreams.some((url) => JSON.stringify(dump).includes(url)), "the RPC URL leaked into a public surface");

const mcp = await fetch(`${API}/mcp`, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "smoke", version: "1" } } }) });
assert.equal(mcp.status, 200, await mcp.text());
step("MCP answers initialize");

const verify = spawnSync(process.execPath, ["--disable-warning=ExperimentalWarning", "src/bin/cli.ts", "verify", agentId!, "--registry", registry, "--rpc", LOCAL, "--desk", API, "--allow-unattested"], { cwd: join(import.meta.dirname, ".."), encoding: "utf8" });
dump.verify = verify.stdout + verify.stderr;
writeFileSync(join(OUT, "smoke-desk.json"), JSON.stringify(dump, null, 2));
// Exit 3 is verify's "not fully checked": no check failed, and dev evidence leaves attestation and the release list open.
assert.ok(verify.status === 0 || (verify.status === 3 && /no check failed/.test(dump.verify)), dump.verify);
step("verify passes every check it can run on the agent (dev evidence allowed)");
console.log("PASS");
if (!KEEP) process.exit(0);
console.log(`kept running: desk ${API}, fork ${LOCAL}`);
