import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import type { ChildProcess } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { createPublicClient, createTestClient, createWalletClient, defineChain, erc20Abi, http, parseAbi, parseEther, parseUnits, type Address, type PublicClient } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { DEEDS } from "@shippedcalls/sdk";
import { forkEndpoints, forkPatience, startFork, usdgFromWhale } from "../ops/anvil.ts";
import type { Views } from "../src/api.ts";
import { engagementRegistryBytecode } from "../src/abi/engagement-registry.bytecode.ts";
import { engagementRegistryAbi } from "../src/abi/engagement-registry.ts";
import { accountsOf } from "../src/accounts.ts";
import { IDENTITY_REGISTRY, USDG } from "../src/chain.ts";
import { createClient } from "../src/client.ts";
import { loadConfig } from "../src/config.ts";
import { scriptedDriver } from "../src/model.ts";
import { robinhoodRoute, RouteError, ROBINHOOD_ROUTE } from "../src/pool/route.ts";
import { witness } from "../src/pool/witness.ts";
import { boot } from "../src/server.ts";

/**
 * The bond pool on an anvil fork of Robinhood Chain, with Shipped's live job registry, USDG, Uniswap and Chainlink:
 * given the gas `ops funding` asks for and nothing else, it pays a new agent's registration and the gas of each job as
 * the job needs it. The first client's hire carries no bond, and what it pays fills the pool, which buys its own gas and
 * sends on to revenue only what is above its target. That client's next hires are bonded from the pool: one is accepted
 * and the bond comes back with the pay, one is rejected and the client gets both. The pool then asks for a bond, and a
 * new client's first hire goes on without one. No agent is given anything by hand. Off unless SA_FORK_TEST=1; every key
 * is fresh and nothing reaches a real network.
 */
const enabled = process.env.SA_FORK_TEST === "1";
const PORT = 8714;
const LOCAL = `http://127.0.0.1:${PORT}`;
/**
 * The desk reads the fork through this, which answers as Robinhood Chain does: no priority fee, and no
 * eth_fillTransaction. Anvil suggests 1 gwei, and from 1.8 fills it in through that method as well.
 */
const DESK_PORT = 8715;
const DESK_RPC = `http://127.0.0.1:${DESK_PORT}`;
const chain = defineChain({ id: 4663, name: "fork", nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 }, rpcUrls: { default: { http: [LOCAL] } } });

let anvil: ChildProcess | null = null;
let proxy: Server | null = null;
let dataDir = "";
let app: Awaited<ReturnType<typeof boot>>;
const revenue = privateKeyToAccount(generatePrivateKey()).address;
const pub = createPublicClient({ chain, transport: http(LOCAL, { timeout: 120_000 }), pollingInterval: 250 });
const anvilTest = createTestClient({ chain, mode: "anvil", transport: http(LOCAL, { timeout: 120_000 }) });
const fund = async (to: Address, eth: string, usdg: string) => {
  await anvilTest.setBalance({ address: to, value: parseEther(eth) });
  if (usdg !== "0") await usdgFromWhale(LOCAL, to, parseUnits(usdg, 6));
};
const usdg = (address: Address) => pub.readContract({ address: USDG, abi: erc20Abi, functionName: "balanceOf", args: [address] });
const desk = () => (async (input: string | URL | Request, init?: RequestInit) => app.app.fetch(new Request(input, init), { incoming: { socket: { remoteAddress: "203.0.113.9" } } })) as typeof fetch;
const clientFor = (key: `0x${string}`) => createClient({ desk: "http://desk.test", wallet: privateKeyToAccount(key), rpc: DESK_RPC, fetch: desk(), limit: "200" });
const real = Date.now.bind(Date);
let ahead = 0;
/** A base fee near Robinhood Chain's. Empty blocks would lower the fork's, which the chain's does not follow. */
const BASE_FEE = 20_000_000n;
/** Moves the desk's clock and the fork's together, and mines past the safe block. */
const travel = async (seconds: number) => {
  ahead += seconds;
  Date.now = () => real() + ahead * 1000;
  await anvilTest.increaseTime({ seconds });
  await anvilTest.mine({ blocks: 80, interval: 0 });
  await anvilTest.setNextBlockBaseFeePerGas({ baseFeePerGas: BASE_FEE });
  await anvilTest.mine({ blocks: 1 });
};

before(async () => {
  if (!enabled) return;
  // The fork's gas costs what it costs on Robinhood Chain: a base fee near 0.02 gwei and no priority fee.
  anvil = await startFork(process.env.ANVIL_BIN || join(homedir(), ".foundry/versions/stable/anvil"), forkEndpoints(), PORT, { patience: forkPatience(), args: ["--no-storage-caching", "--base-fee", String(BASE_FEE)] });
  proxy = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const asked = JSON.parse(Buffer.concat(chunks).toString()) as { id: number; method: string } | { id: number; method: string }[];
    const calls = Array.isArray(asked) ? asked : [asked];
    const own = new Map(calls.flatMap((c) => (c.method === "eth_maxPriorityFeePerGas" ? [[c.id, { result: "0x0" }]] : c.method === "eth_fillTransaction" ? [[c.id, { error: { code: -32601, message: "the method eth_fillTransaction does not exist/is not available" } }]] : []) as [number, object][]));
    const forwarded = calls.filter((c) => !own.has(c.id));
    const answers = forwarded.length ? ((await (await fetch(LOCAL, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(Array.isArray(asked) ? forwarded : forwarded[0]) })).json()) as unknown) : [];
    const all = [...(Array.isArray(answers) ? answers : [answers]), ...[...own].map(([id, answer]) => ({ jsonrpc: "2.0", id, ...answer }))];
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify(Array.isArray(asked) ? all : all[0]));
  }).listen(DESK_PORT, "127.0.0.1");
  dataDir = mkdtempSync(join(tmpdir(), "sa-pool-fork-"));
  const deployer = privateKeyToAccount(generatePrivateKey());
  await fund(deployer.address, "1", "0");
  const deployed = await createWalletClient({ account: deployer, chain, transport: http(LOCAL) }).deployContract({ abi: engagementRegistryAbi, bytecode: engagementRegistryBytecode, args: [IDENTITY_REGISTRY] });
  const registry = (await pub.waitForTransactionReceipt({ hash: deployed })).contractAddress!;
  const config = loadConfig({ SA_DATA_DIR: dataDir, SA_DEV: "1", SA_RPC_URL: DESK_RPC, SA_ENGAGEMENT_REGISTRY: registry, SA_REVENUE_WALLET: revenue, SA_PUBLIC_URL: "http://desk.test", SA_IDLE_SEATS: "0", SA_CAPS: "[]", SA_PRICE_JOB_MIN: "10", SA_PRICE_JOB_MAX: "100", SA_HIRE_BOND_CAP: "10", SA_BOND_DAY: "30", SA_BOND_POOL: "1", SA_POOL_HEADROOM: "10" });
  const stub: Views = { agentPage: async () => null, agentData: async () => null, agentsIndex: async () => "", registration: () => null, domainRegistration: () => ({}), agentCard: () => ({}), llmsTxt: () => "", skillMd: () => "" };
  const driver = scriptedDriver(() => [{ tool: "deliver", input: { summary: "Delivered on the fork.", body: "# Result\n\nThe pool bonded this hire.", stuck: [] } }]);
  const quiet = { info: () => {}, warn: () => {}, error: () => {}, child: () => quiet };
  // Two clients of the one fork stand in for the desk's readers on separate hosts.
  const readers = () => [0, 1].map(() => createPublicClient({ chain, transport: http(DESK_RPC, { timeout: 60_000 }) }) as PublicClient);
  app = await boot(config, { driver, views: () => stub, screen: () => async () => ({ decision: "take" as const, code: "taken", reason: "Fork test.", retryAfter: null }), logger: quiet, readers } as never);
  // The desk wallet is funded as it was before the pool: its own floor and a little over.
  await fund(app.deskAccount.address, "0.0002", "0");
});

after(async () => {
  if (!enabled) return;
  Date.now = real;
  await app?.worker.stop();
  app?.bondPool?.close();
  proxy?.close();
  anvil?.kill("SIGTERM");
  rmSync(dataDir, { recursive: true, force: true });
});

test("from gas alone the pool sees a first hire through without a bond, bonds the next ones from what it earned, and sweeps only what is above its target", { skip: !enabled && "set SA_FORK_TEST=1 to run the bond pool on a fork of Robinhood Chain" }, async () => {
  const pool = app.bondPool!;
  assert.ok(pool, "SA_BOND_POOL=1 runs the pool");
  const escrowOf = async (jobId: string) => (await pub.readContract({ address: DEEDS, abi: parseAbi(["function getDeed(uint256) view returns ((address creator, uint8 status, uint8 ruling, uint16 remainderBps, uint16 feeBps, bool overturned, uint64 createdAt, uint64 ruledAt, uint64 appealedAt, uint64 settledAt, uint64 checkMetAt, uint64 windowEnd, address ruledBy, address appellant, uint256 balance, (string title, string milestone, address project, uint8 projectKind, address asset, uint64 deadline, address verifier, address backupVerifier, address appealPanel, address check, bytes checkData, address refundTo, uint16 defaultRemainderBps, uint16 refundCapBps, bool allowPartial, uint32 verifierGrace, uint32 backupGrace, uint32 appealWindow, uint32 panelWindow, uint128 appealBond, uint128 verifierFee, address[] refundExcluded) terms))"]), functionName: "getDeed", args: [BigInt(jobId)] })).balance;
  await app.pool.keep();
  const [waiting] = app.pool.waiting();
  assert.ok(waiting, "the desk wants a pool agent");
  // The seed, once, from the Safe: the gas the pool asks for, no USDG, and nothing to any other wallet.
  await pool.refresh();
  const asked = await app.funding();
  assert.deepEqual(asked.map((n) => [n.address, n.token]), [[pool.address, "ETH"]]);
  const seed = asked[0]!.amount!;
  assert.ok(Number(seed) > 0.00005 && Number(seed) <= 0.0003, `0.00005 ETH of it registers the agent, and the rest sees a first hire through at four times today's gas (${seed})`);
  await fund(pool.address, seed, "0");

  // A new agent's registration gas comes from the pool.
  assert.equal(await pub.getBalance({ address: waiting.wallet }), 0n);
  await pool.pass();
  const gas = await pub.getBalance({ address: waiting.wallet });
  assert.ok(gas >= parseEther("0.00005"), `the pool paid the registration gas (${gas})`);
  await app.pool.keep();
  const agent = app.pool.all().find((a) => a.row.kind === "pool")!;
  assert.ok(agent.row.evidence, "the agent registered on its own gas from the pool");

  const [clientKey, reviewerKey, newKey] = [generatePrivateKey(), generatePrivateKey(), generatePrivateKey()];
  await fund(privateKeyToAccount(clientKey).address, "1", "300");
  await fund(privateKeyToAccount(reviewerKey).address, "1", "0");
  await fund(privateKeyToAccount(newKey).address, "1", "100");
  const reviewer = clientFor(reviewerKey);
  const request = (key: `0x${string}`) => ({ product: "job" as const, client: privateKeyToAccount(key).address, title: "Fork hire", brief: "Collect the dataset and summarize it in one page.", amount: "100", deadline: Math.floor(Date.now() / 1000) + 2 * 3600, reviewer: privateKeyToAccount(reviewerKey).address });
  const ask = (key: `0x${string}`) => desk()("http://desk.test/v1/quotes", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(request(key)) });
  const ready = async () => {
    await pool.refresh();
    await app.refreshJobFunds();
  };
  /** A hire from its quote to the delivery; returns the bond its signed terms name. */
  const hire = async (key: `0x${string}`) => {
    await ready();
    const { hire: signed, task } = await clientFor(key).hireJob(request(key));
    return { id: task.id, bond: signed.quote.terms.review!.workerBond, jobId: app.store.tasks.get(task.id)!.job_id! };
  };
  const deliver = async (key: `0x${string}`, id: string) => {
    await app.worker.tick();
    await app.worker.tick();
    const task = await clientFor(key).waitFor(id, { interval: 250, timeout: 90 });
    assert.equal(task.state, "delivered", task.error ?? "");
    await reviewer.delivery(id, { allowUnattested: true });
  };

  // With no USDG in the pool the desk is open: a first hire carries no bond, and the live registry takes a job without one.
  await ready();
  const capacity = (await (await desk()("http://desk.test/v1/capacity?amount=100")).json()) as { agents: number; of: number };
  assert.deepEqual([capacity.agents, capacity.of], [1, 1]);
  const first = await hire(clientKey);
  assert.equal(first.bond, "0");
  await pool.refresh();
  const again = await ask(clientKey);
  assert.deepEqual([again.status, ((await again.json()) as { error: string }).error], [429, "too_many_open_hires"], "a client's first hire is one at a time");
  await deliver(clientKey, first.id);
  assert.equal(await escrowOf(first.jobId), 100_000_000n, "the job holds the price alone");
  await reviewer.accept(first.id, "Accepted on the fork.", { allowUnattested: true });
  // Gas costs four times what it did when the agent got its own, and the day's ETH is used up: the job settles all the same.
  const limit = pool.settings.dayEth;
  pool.settings.dayEth = 1n;
  await anvilTest.setNextBlockBaseFeePerGas({ baseFeePerGas: BASE_FEE * 4n });
  await anvilTest.mine({ blocks: 1 });
  await app.worker.tick();
  pool.settings.dayEth = limit;
  assert.equal((await clientFor(clientKey).task(first.id)).state, "paid");
  assert.equal(await usdg(pool.address), 99_000_000n, "the pay, less the registry's 1%, fills the pool");
  assert.equal(await usdg(revenue), 0n, "nothing reaches revenue before the pool has its target");

  // The seed's gas saw the hire through. With pay in hand the pool buys its own, then sweeps what is above its target.
  const spent = parseEther(seed) - (await pub.getBalance({ address: pool.address }));
  assert.ok(spent > 0n && spent < parseEther(seed), `the pool sent and spent ${spent} wei`);
  await travel(3_601);
  // The live pool can stand more than 1% off Chainlink's price at the fork's block. The pool then sends no swap, since
  // one could only revert, and buys its gas on a later pass.
  const route = robinhoodRoute(witness([pub, pub], { chainId: chain.id, token: USDG }));
  const offMarket = await route.plan(pool.address, 500_000n, await route.price()).then(() => false, (error: unknown) => error instanceof RouteError);
  await pool.pass();
  const eth = await pub.getBalance({ address: pool.address });
  if (!offMarket) assert.ok(eth > parseEther("0.0002"), `the swap bought ETH (${eth})`);
  const left = await pub.readContract({ address: ROBINHOOD_ROUTE.permit2, abi: parseAbi(["function allowance(address, address, address) view returns (uint160, uint48, uint48)"]), functionName: "allowance", args: [pool.address, USDG, ROBINHOOD_ROUTE.router] });
  assert.equal(left[0], 0n, "the swap used its whole approval");
  assert.equal(await pub.readContract({ address: USDG, abi: erc20Abi, functionName: "allowance", args: [pool.address, ROBINHOOD_ROUTE.permit2] }), 0n, "and the token's own");
  assert.equal(await usdg(pool.address), 10_000_000n, "the pool keeps its target: no hires open, 10 USDG of headroom");
  // The swap bought gas toward finishing the one job hired that day at four times today's price, not ten.
  const swapped = parseUnits(pool.status().day.out, 6);
  if (offMarket) assert.equal(swapped, 0n, "off the market, no swap and no approval");
  else assert.ok(swapped > 0n && swapped <= 2_000_000n, `the swap spent ${swapped}`);
  assert.equal(await usdg(revenue), 99_000_000n - 10_000_000n - swapped, "revenue gets the rest, less what the swap spent");

  // From its first paid hire on, the client's hires are bonded, from the pool.
  const second = await hire(clientKey);
  assert.equal(second.bond, "10000000");
  assert.deepEqual(pool.holds(), [{ task: second.id, bond: 10_000_000n, state: "reserved" }]);
  await pool.refresh();
  const busy = await ask(clientKey);
  assert.equal(busy.status, 201, "with its one bond out, the pool takes the next hire without a bond");
  const unbonded = (await busy.json()) as { terms: { review: { workerBond: string } }; notices: string[] };
  assert.equal(unbonded.terms.review.workerBond, "0");
  assert.match(unbonded.notices[0]!, /Every bond Shipped can post right now is committed to hires in progress, so this one goes on without one\.$/);
  await deliver(clientKey, second.id);
  assert.equal(await escrowOf(second.jobId), 110_000_000n, "the price and the bond the agent posted from the pool");
  assert.equal(await usdg(pool.address), 0n);
  await reviewer.accept(second.id, "Accepted on the fork.", { allowUnattested: true });
  await app.worker.tick();
  assert.equal(await usdg(pool.address), 108_900_000n, "the bond back and the pay, less the registry's 1%");
  assert.equal(await usdg(agent.account.address), 0n, "the agent keeps none of it");
  const booked = accountsOf({ config: app.config, store: app.store, books: app.books }).report({ from: 0, to: Math.floor(Date.now() / 1000) + 60, label: "fork" }, {}, {}).totals as { item: string; amount: string }[];
  assert.deepEqual(["revenue", "to_pool"].map((item) => booked.find((l) => l.item === item)?.amount), ["197.9", "10"], "the books hold both hires' pay as revenue, and the bond as money that came back");
  await travel(3_601);
  await pool.pass();
  assert.equal(await usdg(pool.address), 10_000_000n);

  // A rejected hire takes its bond to the client. The pool then asks for one, and bonded hires wait for it.
  const third = await hire(clientKey);
  await deliver(clientKey, third.id);
  // A reviewer rejects only once the deadline has passed.
  await travel(2 * 3600 + 60);
  await reviewer.reject(third.id, "Rejected on the fork.", { allowUnattested: true });
  await app.worker.tick();
  await ready();
  assert.deepEqual([await usdg(pool.address), pool.status().lostThisWeek], [0n, "10"]);
  const next = await ask(clientKey);
  assert.equal(next.status, 201, "an empty pool takes the hire without a bond");
  assert.match(((await next.json()) as { notices: string[] }).notices[0]!, /Shipped has no bond to post for a hire of this size right now, so this one goes on without one\.$/);
  assert.deepEqual((await app.funding()).map((n) => [n.address, n.token, n.amount]), [[pool.address, "USDG", "10"]], "and the Safe is asked for one bond");
  assert.equal(pool.alerts()[0]?.key, "bond_pool:empty");

  // A new client's first hire goes on without one, and fills the pool again.
  const fourth = await hire(newKey);
  assert.equal(fourth.bond, "0");
  await deliver(newKey, fourth.id);
  await reviewer.accept(fourth.id, "Accepted on the fork.", { allowUnattested: true });
  await app.worker.tick();
  assert.equal(await usdg(pool.address), 99_000_000n);
});
