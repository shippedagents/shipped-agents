import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import type { ChildProcess } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { createPublicClient, createTestClient, createWalletClient, defineChain, erc20Abi, http, parseEther, parseUnits, type Address } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { forkEndpoints, forkPatience, startFork } from "../ops/anvil.ts";
import type { Views } from "../src/api.ts";
import { engagementRegistryBytecode } from "../src/abi/engagement-registry.bytecode.ts";
import { engagementRegistryAbi } from "../src/abi/engagement-registry.ts";
import { IDENTITY_REGISTRY, USDG } from "../src/chain.ts";
import { createClient } from "../src/client.ts";
import { loadConfig } from "../src/config.ts";
import { scriptedDriver } from "../src/model.ts";
import { boot } from "../src/server.ts";

/**
 * The whole hire through the client library, with the real Shipped SDK, on an anvil fork of Robinhood Chain: the live
 * Identity Registry, Shipped's job registry and USDG. Off unless SA_FORK_TEST=1; the fork starts from FORK_RPC_URL's
 * endpoints, or the public ones (ops/anvil.ts). Nothing is sent to a real network.
 */
const enabled = process.env.SA_FORK_TEST === "1";
const PORT = 8711;
const LOCAL = `http://127.0.0.1:${PORT}`;
const WHALE: Address = "0x8366a39cc670b4001a1121b8f6a443a643e40951";
const chain = defineChain({ id: 4663, name: "fork", nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 }, rpcUrls: { default: { http: [LOCAL] } } });

let anvil: ChildProcess | null = null;
let dataDir = "";
let app: Awaited<ReturnType<typeof boot>>;
const shop = privateKeyToAccount(generatePrivateKey()).address;

const pub = createPublicClient({ chain, transport: http(LOCAL, { timeout: 120_000 }), pollingInterval: 250 });
const anvilTest = createTestClient({ chain, mode: "anvil", transport: http(LOCAL, { timeout: 120_000 }) });
const fund = async (to: Address, eth: string, usdg: string) => {
  await anvilTest.setBalance({ address: to, value: parseEther(eth) });
  if (usdg === "0") return;
  await anvilTest.setBalance({ address: WHALE, value: parseEther("1") });
  const hash = await createWalletClient({ account: WHALE, chain, transport: http(LOCAL) }).writeContract({ address: USDG, abi: erc20Abi, functionName: "transfer", args: [to, parseUnits(usdg, 6)] });
  await pub.waitForTransactionReceipt({ hash });
};
const desk = () => (async (input: string | URL | Request, init?: RequestInit) => app.app.fetch(new Request(input, init), { incoming: { socket: { remoteAddress: "203.0.113.9" } } })) as typeof fetch;

before(async () => {
  if (!enabled) return;
  anvil = await startFork(process.env.ANVIL_BIN || join(homedir(), ".foundry/versions/stable/anvil"), forkEndpoints(), PORT, { patience: forkPatience(), args: ["--no-storage-caching"] });
  dataDir = mkdtempSync(join(tmpdir(), "sa-iface-fork-"));
  const deployer = privateKeyToAccount(generatePrivateKey());
  await fund(deployer.address, "1", "0");
  const deployed = await createWalletClient({ account: deployer, chain, transport: http(LOCAL) }).deployContract({ abi: engagementRegistryAbi, bytecode: engagementRegistryBytecode, args: [IDENTITY_REGISTRY] });
  const registry = (await pub.waitForTransactionReceipt({ hash: deployed })).contractAddress!;
  const config = loadConfig({ SA_DATA_DIR: dataDir, SA_DEV: "1", SA_RPC_URL: LOCAL, SA_ENGAGEMENT_REGISTRY: registry, SA_REVENUE_WALLET: privateKeyToAccount(generatePrivateKey()).address, SA_PUBLIC_URL: "http://desk.test", SA_IDLE_SEATS: "0", SA_PRICE_RUN: "2" });
  const stub: Views = { agentPage: async () => null, agentData: async () => null, agentsIndex: async () => "", registration: () => null, domainRegistration: () => ({}), agentCard: () => ({}), llmsTxt: () => "", skillMd: () => "" };
  const driver = scriptedDriver(() => [
    { tool: "pay_transfer", input: { to: shop, amount: "1", asset: "USDG", purpose: "Dataset needed for the brief" } },
    { tool: "deliver", input: { summary: "Delivered through the client.", body: "# Result\n\nThe client ran the hire.", stuck: [] } },
  ]);
  const quiet = { info: () => {}, warn: () => {}, error: () => {}, child: () => quiet };
  app = await boot(config, { driver, views: () => stub, screen: () => async () => ({ decision: "take" as const, code: "taken", reason: "Fork test.", retryAfter: null }), logger: quiet } as never);
  await fund(app.deskAccount.address, "1", "0");
  await app.pool.keep();
  for (const { wallet } of app.pool.waiting()) await fund(wallet, "1", "20");
  await app.pool.keep();
});

after(async () => {
  if (!enabled) return;
  await app?.worker.stop();
  anvil?.kill("SIGTERM");
  rmSync(dataDir, { recursive: true, force: true });
});

const clientFor = (key: `0x${string}`) => createClient({ desk: "http://desk.test", wallet: privateKeyToAccount(key), rpc: LOCAL, fetch: desk(), limit: "20" });

test("a job through the client with the real Shipped SDK: funded, delivered, verified on chain, accepted", { skip: !enabled && "set SA_FORK_TEST=1 to run the hire on a fork of Robinhood Chain" }, async () => {
  const clientKey = generatePrivateKey();
  const reviewerKey = generatePrivateKey();
  await fund(privateKeyToAccount(clientKey).address, "1", "15");
  await fund(privateKeyToAccount(reviewerKey).address, "1", "0");
  const client = clientFor(clientKey);
  const { hire, task } = await client.hireJob({ product: "job", client: privateKeyToAccount(clientKey).address, title: "Fork job", brief: "Collect the dataset and summarize it in one page.", amount: "10", deadline: Math.floor(Date.now() / 1000) + 2 * 3600, reviewer: privateKeyToAccount(reviewerKey).address });
  assert.match(hire.funded!, /^0x[0-9a-f]{64}$/);
  assert.equal(task.state, "awaiting_funds");
  await app.worker.tick();
  await app.worker.tick();
  const delivered = await client.waitFor(task.id, { interval: 250, timeout: 60 });
  assert.equal(delivered.state, "delivered", delivered.error ?? "");

  // The job is delivered in two steps: the reviewer rules on step one while the report is sealed.
  const reviewer = clientFor(reviewerKey);
  const stepOne = await reviewer.delivery(task.id, { allowUnattested: true });
  assert.deepEqual(stepOne.verdict.failures, [], JSON.stringify(stepOne.verdict.checks));
  for (const name of ["evidence", "payments"]) assert.ok(stepOne.verdict.checks.some((c) => c.name === name && c.ok), name);
  const ruled = await reviewer.accept(task.id, "Accepted through the client.", { allowUnattested: true });
  assert.match(ruled.tx!, /^0x[0-9a-f]{64}$/);
  await app.worker.tick();
  assert.equal((await client.task(task.id)).state, "paid");
  // Released once the acceptance is 20 blocks deep; a fork mines a block only for a transaction.
  await anvilTest.mine({ blocks: 20, interval: 0 });
  await app.worker.tick();
  const read = await reviewer.report(task.id, { allowUnattested: true });
  assert.deepEqual(read.verdict.failures, [], JSON.stringify(read.verdict.checks));
  for (const name of ["engagement", "evidence", "payments", "delivery"]) assert.ok(read.verdict.checks.some((c) => c.name === name && c.ok), name);
});

test("a run through the client: paid into the till, delivered and verified", { skip: !enabled && "set SA_FORK_TEST=1" }, async () => {
  const key = generatePrivateKey();
  await fund(privateKeyToAccount(key).address, "0", "5");
  const client = clientFor(key);
  const { task } = await client.commissionRun({ product: "run", client: privateKeyToAccount(key).address, docsUrl: "https://docs.example.com/start", brief: "Sign up and make a first paid call using only the public docs." }, { maxPrice: "2" });
  await client.waitFor(task.id, { until: (t) => t.state === "working", interval: 250, timeout: 60 });
  await app.worker.tick();
  const read = await client.report(task.id, { allowUnattested: true });
  assert.deepEqual(read.verdict.failures, [], JSON.stringify(read.verdict.checks));
});
