import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { BaseError, ContractFunctionRevertedError, createPublicClient, createTestClient, createWalletClient, defineChain, erc20Abi, http, parseAbi, parseEther, parseUnits, type Address, type Hash, type PrivateKeyAccount, type PublicClient } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { createClient as createShipped, DEEDS } from "@shippedcalls/sdk";
import type { Views } from "../src/api.ts";
import { engagementRegistryBytecode } from "../src/abi/engagement-registry.bytecode.ts";
import { engagementRegistryAbi } from "../src/abi/engagement-registry.ts";
import { IDENTITY_REGISTRY, USDG } from "../src/chain.ts";
import { loadConfig } from "../src/config.ts";
import { silenceSplit, withBondAfterFunding } from "../src/jobs.ts";
import { scriptedDriver } from "../src/model.ts";
import { engagementTypedData } from "../src/registry.ts";
import { boot } from "../src/server.ts";

/**
 * A job opens with nothing locked and the agent posts its bond once the client has funded, on an anvil fork of Robinhood
 * Chain with Shipped's live job registry and USDG: what the registry does with a job nobody funds and with one its
 * reviewer leaves silent, and what the desk does about a job nobody funds. Off unless SA_FORK_TEST=1, which also needs
 * FORK_RPC_URL (a Robinhood Chain mainnet endpoint, never printed). Every key is fresh.
 */
const enabled = process.env.SA_FORK_TEST === "1";
const PORT = 8712;
const LOCAL = `http://127.0.0.1:${PORT}`;
const WHALE: Address = "0x8366a39cc670b4001a1121b8f6a443a643e40951";
const chain = defineChain({ id: 4663, name: "fork", nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 }, rpcUrls: { default: { http: [LOCAL] } } });
const deedsAbi = parseAbi([
  "struct Terms { string title; string milestone; address project; uint8 projectKind; address asset; uint64 deadline; address verifier; address backupVerifier; address appealPanel; address check; bytes checkData; address refundTo; uint16 defaultRemainderBps; uint16 refundCapBps; bool allowPartial; uint32 verifierGrace; uint32 backupGrace; uint32 appealWindow; uint32 panelWindow; uint128 appealBond; uint128 verifierFee; address[] refundExcluded; }",
  "struct Deed { address creator; uint8 status; uint8 ruling; uint16 remainderBps; uint16 feeBps; bool overturned; uint64 createdAt; uint64 ruledAt; uint64 appealedAt; uint64 settledAt; uint64 checkMetAt; uint64 windowEnd; address ruledBy; address appellant; uint256 balance; Terms terms; }",
  "function getDeed(uint256 deedId) view returns (Deed)",
  "function owed(address account, address asset) view returns (uint256)",
  "function timeline(uint256 deedId) view returns (uint64 deadline, uint64 verifierEnd, uint64 backupEnd, uint64 defaultAt, uint64 appealEnd, uint64 panelEnd)",
  "function rule(uint256 deedId, uint16 remainderBps, string reason)",
  "function settleDefault(uint256 deedId)",
  "function fund(uint256 deedId, uint256 amount)",
  "function withdraw(address asset) returns (uint256)",
  "error NotVerifier()",
  "error NothingOwed()",
  "error TooEarly()",
]);
const SETTLED = 4;
const CONCEDED = 5;
const DEFAULT = 6;

let anvil: ChildProcess | null = null;
let dataDir = "";
let app: Awaited<ReturnType<typeof boot>>;

const upstream = () => {
  const url = process.env.FORK_RPC_URL;
  if (!url) throw new Error("SA_FORK_TEST=1 needs FORK_RPC_URL, a Robinhood Chain mainnet RPC endpoint.");
  return url;
};
const pub = createPublicClient({ chain, transport: http(LOCAL, { timeout: 120_000 }), pollingInterval: 250 });
const anvilTest = createTestClient({ chain, mode: "anvil", transport: http(LOCAL, { timeout: 120_000 }) });
const fund = async (to: Address, eth: string, usdg: string) => {
  await anvilTest.setBalance({ address: to, value: parseEther(eth) });
  if (usdg === "0") return;
  await anvilTest.setBalance({ address: WHALE, value: parseEther("1") });
  const hash = await createWalletClient({ account: WHALE, chain, transport: http(LOCAL) }).writeContract({ address: USDG, abi: erc20Abi, functionName: "transfer", args: [to, parseUnits(usdg, 6)] });
  await pub.waitForTransactionReceipt({ hash });
};
const fresh = () => privateKeyToAccount(generatePrivateKey());
const owed = (who: Address) => pub.readContract({ address: DEEDS, abi: deedsAbi, functionName: "owed", args: [who, USDG] });
const deed = (id: string) => pub.readContract({ address: DEEDS, abi: deedsAbi, functionName: "getDeed", args: [BigInt(id)] });
const revertOf = async (who: PrivateKeyAccount, functionName: "rule" | "settleDefault" | "fund" | "withdraw", args: readonly unknown[]) => {
  try {
    await pub.simulateContract({ account: who, address: DEEDS, abi: deedsAbi, functionName, args } as never);
    return null;
  } catch (error) {
    return ((error as BaseError).walk((e) => e instanceof ContractFunctionRevertedError) as ContractFunctionRevertedError | null)?.data?.errorName ?? "reverted";
  }
};
const chainNow = async () => (await pub.getBlock()).timestamp;
const desk = () => (async (input: string | URL | Request, init?: RequestInit) => app.app.fetch(new Request(input, init), { incoming: { socket: { remoteAddress: "203.0.113.9" } } })) as typeof fetch;
const post = (path: string, body: unknown) => desk()(`http://desk.test${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

before(async () => {
  if (!enabled) return;
  anvil = spawn(process.env.ANVIL_BIN ?? join(homedir(), ".foundry/versions/stable/anvil"), ["--fork-url", upstream(), "--port", String(PORT), "--chain-id", "4663", "--retries", "20", "--timeout", "60000", "--auto-impersonate", "--no-storage-caching", "--silent"], { stdio: "ignore" });
  for (let i = 0; ; i++) {
    try {
      await pub.getChainId();
      break;
    } catch {
      if (i > 240) throw new Error("anvil did not start");
      await new Promise((r) => setTimeout(r, 500));
    }
  }
  dataDir = mkdtempSync(join(tmpdir(), "sa-job-fork-"));
  const deployer = fresh();
  await fund(deployer.address, "1", "0");
  const deployed = await createWalletClient({ account: deployer, chain, transport: http(LOCAL) }).deployContract({ abi: engagementRegistryAbi, bytecode: engagementRegistryBytecode, args: [IDENTITY_REGISTRY] });
  const registry = (await pub.waitForTransactionReceipt({ hash: deployed })).contractAddress!;
  const config = loadConfig({ SA_DATA_DIR: dataDir, SA_DEV: "1", SA_RPC_URL: LOCAL, SA_ENGAGEMENT_REGISTRY: registry, SA_REVENUE_WALLET: fresh().address, SA_PUBLIC_URL: "http://desk.test", SA_IDLE_SEATS: "0", SA_LIMITS: JSON.stringify({ silences: 1 }) });
  const stub: Views = { agentPage: async () => null, agentData: async () => null, agentsIndex: async () => "", registration: () => null, domainRegistration: () => ({}), agentCard: () => ({}), llmsTxt: () => "", skillMd: () => "" };
  const quiet = { info: () => {}, warn: () => {}, error: () => {}, child: () => quiet };
  app = await boot(config, { driver: scriptedDriver(() => []), views: () => stub, screen: () => async () => ({ decision: "take" as const, code: "taken", reason: "Fork test.", retryAfter: null }), logger: quiet } as never);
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

test("a job nobody funds holds nothing and ends moving nothing, and a silent reviewer returns the price to the client and the bond to the agent", { skip: !enabled && "set SA_FORK_TEST=1 and FORK_RPC_URL to run on a fork of Robinhood Chain" }, async () => {
  const snapshot = await anvilTest.snapshot();
  try {
    const [worker, client, reviewer] = [fresh(), fresh(), fresh()];
    await fund(worker.address, "1", "5");
    await fund(client.address, "1", "20");
    await fund(reviewer.address, "1", "0");
    const shipped = (account: PrivateKeyAccount) => {
      const sdk = createShipped({ account, chainId: 4663, rpc: [LOCAL] });
      return withBondAfterFunding(sdk.jobs, { reads: pub as PublicClient, writes: createWalletClient({ account, chain, transport: http(LOCAL) }), chainId: 4663, maxFund: 25_000_000n });
    };
    const open = async () => (await shipped(worker).open({ title: "Bond after funding", brief: "A job opened to read what the registry does before and after the client funds it.", client: client.address, amount: 10_000_000n, deadline: Number(await chainNow()) + 3_600, reviewer: reviewer.address, reviewWindow: 3_600, workerBond: 1_000_000n, bondAfterFunding: true, silenceReturnsBond: true })).id;
    const agreement = { amount: 10_000_000n, reviewers: [reviewer.address], worker: worker.address, client: client.address, maxReviewerFee: 0n, minWorkerBond: 1_000_000n, bondAfterFunding: true, silenceReturnsBond: true };
    const money = async () => ({ worker: (await owed(worker.address)) + (await pub.readContract({ address: USDG, abi: erc20Abi, functionName: "balanceOf", args: [worker.address] })), client: (await owed(client.address)) + (await pub.readContract({ address: USDG, abi: erc20Abi, functionName: "balanceOf", args: [client.address] })) });

    const closed = await open();
    const empty = await open();
    const funded = await open();
    assert.deepEqual([(await deed(closed)).balance, (await deed(closed)).terms.defaultRemainderBps], [0n, silenceSplit(10_000_000n, 1_000_000n)], "nothing is locked, and silence returns the bond");
    assert.equal((await shipped(worker).postBond(closed).catch((e: { code: string }) => e.code)), "not_funded", "the bond waits for the client's price");
    await shipped(client).fund(funded, agreement);
    assert.equal((await shipped(worker).get(funded)).state, "awaiting_bond");
    await shipped(worker).postBond(funded);
    assert.deepEqual([(await deed(funded)).balance, (await shipped(worker).get(funded)).state], [11_000_000n, "in_progress"]);

    const before = await money();
    await createShipped({ account: worker, chainId: 4663, rpc: [LOCAL] }).jobs.concede(closed, "Not funded in time for the work.");
    assert.deepEqual([(await deed(closed)).status, (await deed(closed)).ruling], [SETTLED, CONCEDED]);
    assert.deepEqual(await money(), before, "closing a job nobody funded moves nothing");

    const [, , , defaultAt] = await pub.readContract({ address: DEEDS, abi: deedsAbi, functionName: "timeline", args: [BigInt(funded)] });
    assert.equal(await revertOf(client, "settleDefault", [BigInt(funded)]), "TooEarly");
    await anvilTest.setNextBlockTimestamp({ timestamp: defaultAt + 1n });
    await anvilTest.mine({ blocks: 1 });
    const lapsed = await money();
    await createShipped({ account: client, chainId: 4663, rpc: [LOCAL] }).jobs.refund(empty);
    assert.deepEqual([(await deed(empty)).status, (await deed(empty)).ruling], [SETTLED, DEFAULT]);
    assert.deepEqual(await money(), lapsed, "settling a job nobody funded after its window moves nothing either");
    await createShipped({ account: client, chainId: 4663, rpc: [LOCAL] }).jobs.refund(funded);
    const settled = await deed(funded);
    assert.deepEqual([settled.status, settled.ruling, settled.remainderBps], [SETTLED, DEFAULT, 909]);
    const after = await money();
    assert.equal(after.client - lapsed.client, 10_000_100n, "the client gets its whole price back, and the split's 0.0001 USDG of rounding");
    assert.equal(after.worker - lapsed.worker, 989_901n, "the agent gets its bond back less Shipped's 1% fee on it and the rounding");
  } finally {
    await anvilTest.revert({ id: snapshot });
  }
});

test("a bond whose funding fails leaves no allowance to the registry standing", { skip: !enabled && "set SA_FORK_TEST=1 and FORK_RPC_URL" }, async () => {
  const snapshot = await anvilTest.snapshot();
  try {
    const [worker, client, reviewer] = [fresh(), fresh(), fresh()];
    await fund(worker.address, "1", "5");
    await fund(client.address, "1", "20");
    await fund(reviewer.address, "1", "0");
    const allowance = () => pub.readContract({ address: USDG, abi: erc20Abi, functionName: "allowance", args: [worker.address, DEEDS] });
    const writes = createWalletClient({ account: worker, chain, transport: http(LOCAL) });
    let jobId = "";
    // The job is accepted, and so closed, just after the agent's approval lands and before its bond goes in.
    const racing = { ...writes, writeContract: async (args: Parameters<typeof writes.writeContract>[0]) => {
      const hash = await writes.writeContract(args);
      const call = args as unknown as { functionName: string; args: readonly unknown[] };
      if (call.functionName === "approve" && (call.args[1] as bigint) > 0n) {
        await pub.waitForTransactionReceipt({ hash });
        await pub.waitForTransactionReceipt({ hash: await createWalletClient({ account: reviewer, chain, transport: http(LOCAL) }).writeContract({ address: DEEDS, abi: deedsAbi, functionName: "rule", args: [BigInt(jobId), 10_000, "Accepted before the bond."] }) });
      }
      return hash;
    } } as typeof writes;
    const sdk = createShipped({ account: worker, chainId: 4663, rpc: [LOCAL] });
    const jobs = withBondAfterFunding(sdk.jobs, { reads: pub as PublicClient, writes: racing, chainId: 4663, maxFund: 25_000_000n });
    jobId = (await jobs.open({ title: "Racing bond", brief: "A job closed between the agent's approval and its bond.", client: client.address, amount: 10_000_000n, deadline: Number(await chainNow()) + 3_600, reviewer: reviewer.address, reviewWindow: 3_600, workerBond: 1_000_000n, bondAfterFunding: true, silenceReturnsBond: true })).id;
    const clientJobs = withBondAfterFunding(createShipped({ account: client, chainId: 4663, rpc: [LOCAL] }).jobs, { reads: pub as PublicClient, writes: createWalletClient({ account: client, chain, transport: http(LOCAL) }), chainId: 4663, maxFund: 25_000_000n });
    await clientJobs.fund(jobId, { amount: 10_000_000n, reviewers: [reviewer.address], worker: worker.address, client: client.address, maxReviewerFee: 0n, minWorkerBond: 1_000_000n, bondAfterFunding: true, silenceReturnsBond: true });
    assert.equal(await allowance(), 0n);
    const refused = await jobs.postBond(jobId).then(() => null, (e: { code: string }) => e.code);
    assert.equal(refused, "NotOpen", "the bond's funding failed: the job had closed");
    assert.equal(await allowance(), 0n, "the approval the failed post gave was taken back");
  } finally {
    await anvilTest.revert({ id: snapshot });
  }
});

test("the desk takes a job only from a wallet that can fund it, closes an unfunded one once its time to fund has passed, with nothing locked, and stops taking work from the wallet", { skip: !enabled && "set SA_FORK_TEST=1 and FORK_RPC_URL" }, async () => {
  const [client, reviewer] = [fresh(), fresh()];
  await fund(client.address, "1", "0");
  const request = { product: "job", client: client.address, title: "Fork job", brief: "Collect the dataset and summarize it in one page.", amount: "10", deadline: Math.floor(Date.now() / 1000) + 3_700, reviewer: reviewer.address };
  const quote = (await (await post("/v1/quotes", request)).json()) as { quoteId: string; typedData: { message: Record<string, string> } };
  const m = quote.typedData.message;
  const signature = await client.signTypedData(engagementTypedData(4663, app.config.engagementRegistry!, { agentId: BigInt(m.agentId!), client: m.client as Address, provider: m.provider as Address, start: BigInt(m.start!), end: BigInt(m.end!), termsHash: m.termsHash as Hash, nonce: BigInt(m.nonce!), deadline: BigInt(m.deadline!) }));

  const broke = await post(`/v1/quotes/${quote.quoteId}/accept`, { signature });
  assert.equal(broke.status, 409);
  assert.equal(((await broke.json()) as { error: string }).error, "insufficient_usdg");
  assert.equal(app.store.tasks.forQuote(quote.quoteId), undefined, "nothing recorded, nothing opened");

  await fund(client.address, "1", "15");
  const accepted = await post(`/v1/quotes/${quote.quoteId}/accept`, { signature });
  assert.ok(accepted.status < 300, await accepted.clone().text());
  const task = app.store.tasks.forQuote(quote.quoteId)!;
  assert.equal(app.store.tasks.get(task.id)!.state, "awaiting_funds");
  const jobId = app.store.tasks.get(task.id)!.job_id!;
  const agent = app.pool.get(task.agent_id)!.account.address;
  assert.equal((await deed(jobId)).balance, 0n, "nothing is locked until the client funds");
  const before = { client: await owed(client.address), agent: await owed(agent) };

  await app.worker.tick();
  assert.equal(app.store.tasks.get(task.id)!.state, "awaiting_funds", "with time left for the work, the job waits");

  // Past the time to fund it by (the deadline less the work time the desk needs) the agent no longer takes it.
  const real = Date.now.bind(Date);
  const ahead = 3_700 - app.config.minWorkSeconds + 30;
  Date.now = () => real() + ahead * 1000;
  try {
    await anvilTest.increaseTime({ seconds: ahead });
    await anvilTest.mine({ blocks: 1 });
    await app.worker.tick();
    const given = app.store.tasks.get(task.id)!;
    assert.deepEqual([given.state, given.outcome], ["refunded", "unfunded"]);
    assert.deepEqual([(await deed(jobId)).status, (await deed(jobId)).ruling], [SETTLED, CONCEDED], "conceded on Shipped's registry");
    assert.equal((await owed(client.address)) - before.client, 0n, "nothing was locked, so nothing is credited");
    assert.equal((await owed(agent)) - before.agent, 0n);

    const again = await post("/v1/quotes", { ...request, deadline: Math.floor(Date.now() / 1000) + 3_700 });
    assert.equal(again.status, 403);
    assert.equal(((await again.json()) as { error: string }).error, "not_taking_work");
  } finally {
    Date.now = real;
  }
});
