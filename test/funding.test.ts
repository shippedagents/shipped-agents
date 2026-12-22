import { test } from "node:test";
import assert from "node:assert/strict";
import { parseEther, toHex, type PublicClient } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import type { AgentPool } from "../src/agents.ts";
import { BUNDLE_MAX } from "../src/bundles.ts";
import { USDG, type Chains } from "../src/chain.ts";
import { DEV_PRICES, loadConfig } from "../src/config.ts";
import { boardKeeps, boardWalletFloor, deskReserve, fundingNeeds, fundedUnbonded, poolFloor } from "../src/funding.ts";

/** One pool agent holding `usdg` and plenty of gas, and the desk with gas too. */
function world(usdg: bigint) {
  const account = privateKeyToAccount(generatePrivateKey());
  const agent = { id: 1n, row: { agent_id: "1", kind: "pool", status: "active" }, account };
  const pool = { waiting: () => [], all: () => [agent] } as unknown as AgentPool;
  const chains = { reads: { getBalance: async () => 10n ** 18n, readContract: async () => usdg } } as unknown as Chains;
  return { pool, chains, agent: account.address };
}

const desk = privateKeyToAccount(generatePrivateKey()).address;

test("a dedicated board reserve stays separate while a verified job holds the desk's only bond", async () => {
  const config = loadConfig({ ...DEV_PRICES, SA_PRICE_JOB_MAX: "5", SA_PRICE_JOB_MIN: "5", SA_BOND_DAY: "0.5", SA_CAPS: "[]" });
  const { pool, agent, chains } = world(0n);
  const job = { id: "9", client: desk, asset: USDG, worker: agent, amount: "5000000", workerBond: "500000", escrow: "5500000", state: "in_review" };
  const [worker] = pool.all();
  const task = { id: "a", job_id: "9", product: "job", client: desk, funded_at: 1, job_ended_at: null, outcome: null, state: "delivered" };
  const payment = { agentId: "1", status: "settled", kind: "bond", chainId: config.chainId, asset: USDG,
    scope: "task:a", amount: "500000", at: Math.floor(Date.now() / 1000) };
  const books = (() => ({ payments: (filter: (e: typeof payment) => boolean) => [payment].filter(filter) })) as never;
  const store = { tasks: { forAgent: () => [task] } } as never;
  Object.assign(chains.reads, { getGasPrice: async () => 1n });
  Object.assign(pool, { dedicated: { agentId: "2", wallet: desk, reserve: 15_000_000n }, all: () => [
    { ...worker, shipped: { jobs: { get: async () => job } } }, { ...worker, id: 2n, account: { address: desk } },
  ] });
  const needs = async () => (await fundingNeeds({ config, chains, pool, desk, store, books })).map((n) => n.amount);
  assert.deepEqual(await needs(), ["15"]);
  job.escrow = "5000000";
  assert.deepEqual(await needs(), ["0.5", "15"]);
  job.escrow = "5500000";
  job.worker = desk;
  assert.deepEqual(await needs(), ["0.5", "15"]);
  job.worker = agent;
  payment.status = "sent";
  assert.deepEqual(await needs(), ["0.5", "15"]);
  payment.status = "settled";
  payment.at -= 86_400;
  assert.deepEqual(await needs(), ["0.5", "15"]);
  Object.assign(chains.reads, { getGasPrice: async () => 0n });
  await assert.rejects(needs(), /gas reserves/);
});

test("the pool agent's floor covers a bond on the largest job for every job it may bond in a day", async () => {
  const config = loadConfig({ ...DEV_PRICES, SA_DATA_DIR: "/tmp/sa-funding" });
  assert.equal(config.prices.jobMax, 10_000_000n);
  assert.equal(config.caps.find((c) => c.asset === USDG)!.perDay, 50_000_000n);
  const { pool, chains, agent } = world(3_000_000n);
  const [need] = await fundingNeeds({ config, chains, pool, desk });
  assert.deepEqual({ address: need!.address, amount: need!.amount, token: need!.token }, { address: agent, amount: "47", token: "USDG" }, "50 bonds of 1 USDG, less the 3 it holds");
  assert.match(need!.why, /worker bonds on 50 jobs of 10 USDG, as many as it may bond in a day/);
});

test("only agents assigned a board name keep the board bond and gas above their desk floors", async () => {
  const board = JSON.stringify({
    origin: "https://agents.tokyofuturo.xyz", site: "tokyofuturo.xyz", title: "Tokyo Futuro", poster: "0x" + "12".repeat(20),
    rewardMicro: 5_000_000, totalMicro: 5_250_000, maxBondMicro: 250_000, gasWei: "30000000000000", modelNanos: 500_000_000, names: ["Reader 2"],
  });
  const settings = { ...DEV_PRICES, SA_DATA_DIR: "/tmp/sa-funding", SA_PRICE_JOB_MAX: "5", SA_PRICE_JOB_MIN: "5", SA_BOND_DAY: "0.5", SA_CAPS: "[]" };
  const account = privateKeyToAccount(generatePrivateKey());
  const agent = { id: 1n, row: { agent_id: "1", kind: "pool", status: "active", evidence: "{}" }, account };
  const pool = { waiting: () => [], all: () => [agent] } as unknown as AgentPool;
  const chains = { reads: { getBalance: async () => 0n, readContract: async () => 0n, estimateFeesPerGas: async () => ({ maxFeePerGas: 24_002_400n }) } } as unknown as Chains;
  const needs = async (env: Record<string, string>, ...assigned: string[]) =>
    (await fundingNeeds({ config: loadConfig({ ...settings, ...env }), chains, pool, desk, boardAgents: new Set(assigned) })).filter((n) => n.address === account.address);
  const [gas, usdg] = await needs({ SA_REPORT_BOARD: board }, "1");
  const [deskGas, deskUsdg] = await needs({});
  assert.deepEqual(await needs({ SA_REPORT_BOARD: board }, "2"), [deskGas, deskUsdg]);
  assert.deepEqual([deskUsdg!.amount, usdg!.amount], ["0.5", "0.75"], "a 0.50 job bond and a 0.25 board bond");
  assert.equal(parseEther(gas!.amount!) - parseEther(deskGas!.amount!), 30_000_000_000_000n, "and the board's 0.00003 ETH");
  assert.deepEqual([deskGas!.amount, gas!.amount], ["0.00007791659088", "0.00010791659088"], "3,246,200 gas a job at 0.0240024 gwei");
  assert.match(usdg!.why, /one board bond/);
  assert.match(gas!.why, /board's gas budget/);

  const zero = { SA_REPORT_BOARD: board, SA_WORKER_BOND_BPS: "0" };
  const [assignedGas, boardBond] = await needs(zero, "1");
  assert.deepEqual(assignedGas, gas);
  assert.equal(boardBond!.amount, "0.25");
  assert.equal(boardBond!.why, "agent 1: one board bond");
  assert.deepEqual(await needs(zero), [deskGas], "no board reserve on an unassigned agent");
  Object.assign(chains.reads, { readContract: async () => { throw new Error("unavailable balance"); }, getBalance: async () => parseEther("1") });
  assert.deepEqual(await needs(zero), [], "a failed balance read cannot raise a funding alert for a zero floor");
  assert.equal((await needs(zero, "1"))[0]!.units, null, "an assigned agent still reports a failed read");
});

test("with the bond pool on, a pool agent keeps one task's purchases, and the bonds and gas its automatic board work keeps", async () => {
  const settings = { ...DEV_PRICES, SA_DATA_DIR: "/tmp/sa-funding", SA_PRICE_JOB_MAX: "100", SA_HIRE_BOND_CAP: "10", SA_BOND_DAY: "30" };
  const account = privateKeyToAccount(generatePrivateKey());
  const agent = { id: 1n, row: { agent_id: "1", kind: "pool", status: "active", evidence: "{}" }, account };
  const pool = { waiting: () => [], all: () => [agent] } as unknown as AgentPool;
  const chains = { reads: { getBalance: async () => 0n, readContract: async () => 0n, estimateFeesPerGas: async () => ({ maxFeePerGas: 24_002_400n }) } } as unknown as Chains;
  const config = loadConfig(settings);
  const needs = async (boardWork: Parameters<typeof fundingNeeds>[0]["boardWork"]) => (await fundingNeeds({ config, chains, pool, desk, bonded: true, boardWork })).filter((n) => n.address === account.address);
  const [usdg, ...more] = await needs(null);
  assert.deepEqual(more, [], "no gas at all: each job's comes from the pool as the job needs it, whatever SA_BOND_DAY is");
  assert.equal(usdg!.amount, "20", "one task's purchases at the 20 USDG cap; job bonds come from the pool");
  assert.doesNotMatch(usdg!.why, /board/);
  const board = { keeps: (id: string) => (id === "1" ? 750_000n : 0n), gas: (id: string) => (id === "1" ? 100_000_000_000_000n : 0n) };
  const [boardGas, boardUsdg] = await needs(board);
  assert.equal(boardUsdg!.amount, "20.75", "and the 0.75 USDG of board bonds its automatic work keeps");
  assert.equal(boardUsdg!.why, "agent 1: the bonds its automatic board work keeps and one task's purchases at its 20 USDG cap");
  assert.equal(parseEther(boardGas!.amount!), 150_000_000_000_000n, "and the gas it keeps, above the 0.00005 ETH a board step leaves");
  assert.match(boardGas!.why, /its automatic board work's gas/);
  // A board step checks the wallet against the same floor, so the pool's top-ups are enough for it.
  assert.equal(boardWalletFloor(loadConfig({ ...settings, SA_BOND_POOL: "1", SA_REVENUE_WALLET: desk })).bondFloor, 20_000_000n);
  assert.equal(boardWalletFloor(loadConfig({ ...settings, SA_BOND_POOL: "1", SA_REVENUE_WALLET: desk })).bonds, 0n, "with no gas kept for jobs");
  assert.deepEqual(boardWalletFloor(config), poolFloor(config), "without the pool, a day of job bonds as before");
});

test("a daily cap below one bond still asks for the one bond the next job needs, and a task's purchases beside it", async () => {
  const caps = JSON.stringify([{ chainId: 4663, asset: USDG, symbol: "USDG", decimals: 6, perPayment: "500000", perJob: "500000", perDay: "500000" }]);
  const config = loadConfig({ ...DEV_PRICES, SA_DATA_DIR: "/tmp/sa-funding", SA_CAPS: caps });
  const { pool, chains } = world(0n);
  const [need] = await fundingNeeds({ config, chains, pool, desk });
  assert.equal(need!.amount, "1.5");
  assert.match(need!.why, /the worker bond on a job of 10 USDG and one task's purchases at its 0.5 USDG cap/);
});

test("on a desk that quotes jobs up to 1,500 USDG, the floor is that job's 150 USDG bond and a task's purchases, with the default caps", async () => {
  const config = loadConfig({ ...DEV_PRICES, SA_PRICE_JOB_MAX: "1500", SA_DATA_DIR: "/tmp/sa-funding" });
  const { pool, chains, agent } = world(0n);
  const [need] = await fundingNeeds({ config, chains, pool, desk });
  assert.deepEqual({ address: need!.address, amount: need!.amount, token: need!.token }, { address: agent, amount: "170", token: "USDG" });
  assert.match(need!.why, /the worker bond on a job of 1500 USDG and one task's purchases at its 20 USDG cap/);
});

test("with SA_BOND_DAY at two largest bonds, the floor holds both", async () => {
  const config = loadConfig({ ...DEV_PRICES, SA_PRICE_JOB_MAX: "1500", SA_BOND_DAY: "300", SA_DATA_DIR: "/tmp/sa-funding" });
  const { pool, chains } = world(0n);
  const [need] = await fundingNeeds({ config, chains, pool, desk });
  assert.equal(need!.amount, "300");
  assert.match(need!.why, /worker bonds on 2 jobs of 1500 USDG, as many as it may bond in a day/);
});

test("the desk's gas floor follows what gas costs now, and never drops below 0.0001 ETH", async () => {
  const config = loadConfig({ ...DEV_PRICES, SA_DATA_DIR: "/tmp/sa-funding" });
  const pool = { waiting: () => [], all: () => [] } as unknown as AgentPool;
  const deskNeed = async (maxFeePerGas: bigint) => {
    const chains = { reads: { getBalance: async () => 0n, estimateFeesPerGas: async () => ({ maxFeePerGas }) } } as unknown as Chains;
    return (await fundingNeeds({ config, chains, pool, desk })).find((n) => n.address === desk)!.amount;
  };
  assert.equal(await deskNeed(20_000_000n), "0.0001", "at 0.02 gwei, as before");
  assert.equal(await deskNeed(1_000_000n), "0.0001", "the floor holds when gas is cheaper");
  assert.equal(await deskNeed(1_000_000_000n), "0.005", "at 1 gwei it keeps twenty-five sends' worth");
});

test("a full seat fleet budgets every registration and does not retry failed snapshots wallet by wallet", async () => {
  const config = loadConfig({ ...DEV_PRICES, SA_IDLE_SEATS: "1000", SA_POOL_AGENTS: "100", SA_WORKER_BOND_BPS: "0" });
  const queued = Array.from({ length: 1081 }, (_, i) => ({ wallet: toHex(i + 1, { size: 20 }), kind: i < 91 ? "pool" : "seat" }));
  const pool = { waiting: () => queued, all: () => [] } as unknown as AgentPool;
  const reads = {
    getCode: async () => "0x60",
    getBlockNumber: async () => 1n,
    estimateFeesPerGas: async () => ({ maxFeePerGas: 10_000_000n }),
    multicall: async ({ contracts }: { contracts: unknown[] }) => contracts.map(() => 0n),
  };
  const chains = { reads } as unknown as Chains;
  const needs = await fundingNeeds({ config, chains, pool, desk });
  assert.equal(needs[0]!.units, "2201500000000000");
  assert.equal(needs.length, 1082);
  assert.ok(needs.every(n => n.token === "ETH"));
  reads.multicall = async () => { throw new Error("snapshot failed"); };
  await assert.rejects(fundingNeeds({ config, chains, pool, desk }), /snapshot failed/);
});

test("desk evidence covers 200 pool registrations and one batch of seats without enlarging the seat allowance", async () => {
  const config = loadConfig({ ...DEV_PRICES, SA_POOL_AGENTS: "200", SA_IDLE_SEATS: "100" });
  const queued = Array.from({ length: 303 }, (_, i) => ({ wallet: toHex(i + 1, { size: 20 }), kind: i < 200 ? "pool" : "seat" }));
  const fee = 1_000_000_000n;
  const chains = { reads: { getCode: async () => undefined, getBlockNumber: async () => 1n, getBalance: async () => 0n, readContract: async () => 0n, estimateFeesPerGas: async () => ({ maxFeePerGas: fee }) } } as unknown as Chains;
  const opening = 10n * 375_000n + 200_000n;
  const floor = async (waiting: typeof queued, unfinished: typeof queued = []) => {
    const agents = unfinished.map(({ wallet, kind }, i) => ({ id: BigInt(i + 1), account: { address: wallet }, row: { kind, status: "idle", evidence: null } }));
    const pool = { waiting: () => waiting, all: () => agents } as unknown as AgentPool;
    const [need] = await fundingNeeds({ config, chains, pool, desk });
    assert.equal(need!.address, desk);
    return BigInt(need!.units!);
  };
  const full = (opening + 300n * 200_000n) * fee;
  assert.equal(await floor(queued.slice(0, 300)), full);
  assert.equal(await floor(queued.slice(50), queued.slice(0, 50)), full, "50 pool agents still need evidence and only one batch of the 103 seats counts");
  assert.equal(await floor(queued.slice(200)), (opening + 101n * 200_000n) * fee, "unused pool slots do not expand the seat batch");
});

test("registration and a team of seats fit the gas floors, and funded balances need no more", async () => {
  const config = loadConfig({ ...DEV_PRICES, SA_LIMITS: JSON.stringify({ quoteIp: { burst: 40, perMinute: 1 } }) });
  const queued = Array.from({ length: BUNDLE_MAX + 3 }, () => ({ wallet: privateKeyToAccount(generatePrivateKey()).address, kind: "seat" }));
  const idle = queued.map(({ wallet }, i) => ({ id: BigInt(i + 1), account: { address: wallet }, row: { kind: "seat", status: "idle", evidence: "registered" } }));
  let pending = queued;
  let agents: typeof idle = [];
  const pool = { waiting: () => pending, all: () => agents } as unknown as AgentPool;
  const balances = new Map<string, bigint>();
  let fee = 1_000_000_000n;
  const chains = { reads: { getBalance: async ({ address }: { address: string }) => balances.get(address) ?? 0n, estimateFeesPerGas: async () => ({ maxFeePerGas: fee }) } } as unknown as Chains;
  const needs = () => fundingNeeds({ config, chains, pool, desk });
  const listed = await needs();
  // One signature opens one engagement for a whole team; ten is room for clients that still sign seat by seat.
  const opening = 10n * 375_000n + 200_000n;
  const evidence = BigInt(BUNDLE_MAX + 1) * 200_000n;
  assert.equal(listed[0]!.units, ((opening + evidence) * fee).toString(), "no more than one batch and the pool");
  assert.equal(listed[1]!.units, "1000000000000000", "registration, agent URI and provider, and ten payments");
  for (const need of listed) balances.set(need.address, BigInt(need.units!));
  assert.deepEqual(await needs(), []);
  balances.set(desk, balances.get(desk)! - 1n);
  assert.equal((await needs())[0]!.units, "1", "only the shortfall is requested");
  balances.clear();
  pending = [];
  agents = idle;
  const renewals = BigInt(agents.length) * 110_000n;
  const registered = await needs();
  assert.equal(registered[0]!.units, (renewals * fee).toString(), "a release records every agent's evidence again");
  assert.equal(registered[1]!.units, (600_000n * fee).toString(), "a registered seat keeps ten payments of gas, less than registering leaves of 1,000,000");
  for (const agent of agents) agent.row.status = "active";
  const hired = await needs();
  assert.equal(hired[0]!.units, (renewals * fee).toString());
  assert.equal(hired[1]!.units, (600_000n * fee).toString(), "and a hired one the same, so a hire asks for no top-up");
  assert.deepEqual([hired[0]!.agent, hired[1]!.agent, hired[1]!.why], [undefined, "seat", "seat agent 1: gas for ten payments it sends itself"]);

  // A working seat is topped up while it still has five payments of gas left, back to ten, before any can fail.
  const seat = agents[0]!.account.address;
  const transfer = 56_952n * fee;
  const left = (payments: bigint) => {
    balances.set(seat, 600_000n * fee - payments * transfer);
    return needs().then((list) => list.find((n) => n.address === seat));
  };
  assert.equal(await left(5n), undefined, "five payments made: no top-up yet");
  const asked = await left(6n);
  assert.deepEqual([asked!.units, asked!.floor], [(6n * transfer).toString(), (600_000n * fee).toString()], "the sixth asks for what brings it back to ten");
  agents = [];
  pending = queued.slice(0, 5);
  fee = 24_900_000n;
  const small = await needs();
  assert.equal(small[0]!.amount, "0.0001245");
  assert.equal(small[1]!.amount, "0.0000249", "a seat's floor follows what gas costs");
  fee = 1_000_000n;
  const cheap = await needs();
  assert.equal(cheap[1]!.amount, "0.00001", "and is reckoned at 0.01 gwei when gas is cheaper, so what is left still covers the seat");
});

test("a chain that cannot be read lists its needs with no amount, and the other chains' needs still show", async () => {
  const config = loadConfig({ ...DEV_PRICES, SA_DEV: "1", SA_CHAIN_ID: "4663" });
  const agent = privateKeyToAccount(generatePrivateKey()).address;
  const down = () => Promise.reject(new Error("rate limited"));
  const home = { getBalance: async () => 0n, readContract: async () => 0n } as unknown as PublicClient;
  const other = { getBalance: down } as unknown as PublicClient;
  const chains = {
    reads: home,
    networks: new Map([
      [4663, { reads: home, spec: { name: "chain 4663", gas: true, minGas: 1n } }],
      [9999, { reads: other, spec: { name: "Another Chain", gas: true, minGas: 1n } }],
    ]),
  } as unknown as Chains;
  const pool = { waiting: () => [], all: () => [{ id: 1n, row: { agent_id: "1", kind: "pool", status: "idle" }, account: { address: agent } }] } as unknown as AgentPool;

  const needs = await fundingNeeds({ config, chains, pool, desk });
  assert.deepEqual(
    needs.map((n) => [n.address, n.token, n.chain, n.amount]),
    [
      [desk, "ETH", "chain 4663", "0.0001"],
      [agent, "ETH", "chain 4663", "0.00005"],
      [agent, "ETH", "Another Chain", null],
      [agent, "USDG", "chain 4663", "50"],
    ],
  );

  const failing = { getBalance: down, readContract: down } as unknown as PublicClient;
  const offline = await fundingNeeds({ config, chains: { reads: failing } as unknown as Chains, pool, desk });
  assert.deepEqual(offline.map((n) => [n.address, n.token, n.amount]), [[desk, "ETH", null], [agent, "ETH", null], [agent, "USDG", null]], "the home chain down still lists every wallet");
});

/** A desk's job tasks for agent 1, each quoted with its bond, and the bonds its ledger records as posted. */
function deskJobs() {
  const tasks: Record<string, unknown>[] = [];
  const posted = new Map<string, string>();
  const job = (id: string, bond: bigint, over: Record<string, unknown> = {}) => {
    tasks.push({ id, quote_id: `q-${id}`, agent_id: "1", product: "job", state: "awaiting_funds", funded_at: 1_800_000_000, job_ended_at: null, bond, ...over });
  };
  const store = {
    tasks: { forAgent: (agentId: string) => tasks.filter((t) => t.agent_id === agentId) },
    quotes: { get: (id: string) => { const t = tasks.find((t) => t.quote_id === id)!; return { terms: JSON.stringify({ review: { workerBond: String(t.bond), bondAfterFunding: t.afterFunding ?? true } }), private: null }; } },
  } as never;
  const books = ((agentId: string) => ({
    payments: (filter: (e: object) => boolean) => [...posted].map(([task, status]) => ({ agentId, kind: "bond", scope: `task:${task}`, status })).filter(filter),
  })) as never;
  return { job, posted, store, books };
}

test("a pool agent keeps back from board work the bonds of every hire it accepted and has not bonded, funded or not", () => {
  const { job, posted, store, books } = deskJobs();
  assert.deepEqual(deskReserve(store, books, "1"), { bondFloor: 0n, bonds: 0n }, "no hire is accepted, so the board needs only its own bond");
  job("funded", 10_000_000n);
  job("unfunded", 7_000_000n, { funded_at: null });
  job("opening", 3_000_000n, { state: "opening", funded_at: null });
  job("pending", 5_000_000n);
  job("failed", 2_000_000n);
  job("working", 9_000_000n, { state: "working" });
  job("ended", 8_000_000n, { job_ended_at: 1_800_000_100 });
  job("other", 6_000_000n, { agent_id: "2" });
  job("run", 4_000_000n, { product: "run" });
  posted.set("pending", "pending");
  posted.set("failed", "failed");
  assert.deepEqual(deskReserve(store, books, "1"), { bondFloor: 22_000_000n, bonds: 4n },
    "a hire within its fund-by, or funded before the worker saw it, is held as one seen funded; a failed bond is still owed");
  posted.set("funded", "settled");
  assert.deepEqual(deskReserve(store, books, "1"), { bondFloor: 12_000_000n, bonds: 3n }, "a bond in its job, or on its way there, is no longer held back");
  assert.deepEqual(fundedUnbonded(store, books, "1").map((t) => t.id), ["pending", "failed"], "the desk's own funded-and-waiting count is unchanged");
});

test("with the bond pool on, board work keeps back the bonds an agent holds or owes itself, and keeps no job's gas", () => {
  const { job, posted, store, books } = deskJobs();
  const config = loadConfig({ ...DEV_PRICES, SA_DATA_DIR: "/tmp/sa-funding", SA_PRICE_JOB_MAX: "100", SA_HIRE_BOND_CAP: "10", SA_BOND_DAY: "30", SA_CAPS: "[]", SA_BOND_POOL: "1", SA_REVENUE_WALLET: desk });
  const floor = boardWalletFloor(config);
  assert.deepEqual(boardKeeps(config, store, books, "1"), floor, "no hire accepted: one task's purchases, and no job's gas");
  assert.equal(floor.pooled, true);
  job("funded", 10_000_000n);
  job("unfunded", 7_000_000n, { funded_at: null });
  job("old terms", 3_000_000n, { funded_at: null, afterFunding: false });
  job("posting", 5_000_000n);
  posted.set("posting", "pending");
  const kept = boardKeeps(config, store, books, "1");
  // The funded hire's bond may already be in the wallet, sent by the pool for the agent to post; the hire on old terms
  // is bonded from the agent's own USDG. The unfunded one's comes later, and the one being posted has left.
  assert.deepEqual([kept.bondFloor, kept.bonds, kept.pooled], [floor.bondFloor + 13_000_000n, 0n, true]);
});
