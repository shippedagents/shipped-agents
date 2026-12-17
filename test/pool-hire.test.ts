import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { createPublicClient, createTestClient, createWalletClient, custom, decodeFunctionData, encodeAbiParameters, encodeFunctionResult, erc20Abi, http, parseAbi, parseEther, zeroAddress, type Address, type Hash, type Hex, type PrivateKeyAccount, type PublicClient } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { silenceSplit } from "@shippedcalls/sdk";
import { accountsOf, gasBook, type GasBook } from "../src/accounts.ts";
import type { Agent } from "../src/agents.ts";
import { DEEDS, meterSends, queued, USDG, type Chains } from "../src/chain.ts";
import { ledger, type Ledger } from "../src/ledger.ts";
import { scriptedDriver } from "../src/model.ts";
import { bondPool, type BondPool } from "../src/pool/pool.ts";
import { witness } from "../src/pool/witness.ts";
import { termsOf } from "../src/quote.ts";
import { createWorker, type Worker } from "../src/worker.ts";
import { deskWorld, type DeskWorld } from "./desk-world.ts";
import { usdg3009Abi } from "./fixtures/usdg3009.ts";

/**
 * Hires on a desk that runs the bond pool, from the quote to the settlement: the real desk, worker, pool and ledgers on
 * a local chain, with Shipped's job registry played by the test. The agent starts with no ETH and no USDG.
 */
const deedAbi = parseAbi([
  "struct Terms { string title; string milestone; address project; uint8 projectKind; address asset; uint64 deadline; address verifier; address backupVerifier; address appealPanel; address check; bytes checkData; address refundTo; uint16 defaultRemainderBps; uint16 refundCapBps; bool allowPartial; uint32 verifierGrace; uint32 backupGrace; uint32 appealWindow; uint32 panelWindow; uint128 appealBond; uint128 verifierFee; address[] refundExcluded; }",
  "struct Deed { address creator; uint8 status; uint8 ruling; uint16 remainderBps; uint16 feeBps; bool overturned; uint64 createdAt; uint64 ruledAt; uint64 appealedAt; uint64 settledAt; uint64 checkMetAt; uint64 windowEnd; address ruledBy; address appellant; uint256 balance; Terms terms; }",
  "function getDeed(uint256 deedId) view returns (Deed)",
]);
const fresh = () => privateKeyToAccount(generatePrivateKey());
const U = (n: number) => BigInt(Math.round(n * 1e6));
/** The registry's rulings this test plays, and the share of the job each leaves its agent. */
const RULINGS = { accepted: { ruling: 1, state: "paid" }, silence: { ruling: 6, state: "partly_paid" }, conceded: { ruling: 5, state: "refunded" } } as const;
type Job = { price: bigint; bond: bigint; held: bigint; posted: boolean; ended: keyof typeof RULINGS | null; collected: boolean; deadline: number };

const jobs = new Map<string, Job>();
const agentAccount = queued(fresh());
const poolAccount = queued(fresh());
const minter = fresh();
const reviewer = fresh().address;
let d: DeskWorld;
let gas: GasBook;
let journal: Ledger;
let pool: BondPool;
let worker: Worker;
let agentId: string;
/** Whether the pool's two chain readers disagree. */
let split = false;

const shareOf = (j: Job) => (j.held * BigInt(j.ended === "accepted" ? 10_000 : j.ended === "silence" ? silenceSplit(j.price, j.bond) : 0)) / 10_000n;
const creditOf = (j: Job) => shareOf(j) - shareOf(j) / 100n;
const owed = () => [...jobs.values()].filter((j) => j.ended && !j.collected).reduce((sum, j) => sum + creditOf(j), 0n);

const test_ = () => createTestClient({ mode: "anvil", chain: d.chains.chain, transport: http(d.w.url) });
const usdgOf = (address: Address) => d.w.reads.readContract({ address: USDG, abi: erc20Abi, functionName: "balanceOf", args: [address] });
const ethOf = (address: Address) => d.w.reads.getBalance({ address });
const landed = (hash: Hash) => d.w.reads.waitForTransactionReceipt({ hash });
const writer = (account: PrivateKeyAccount | Address) => createWalletClient({ account, chain: d.chains.chain, transport: http(d.w.url) });
const mint = async (to: Address, amount: bigint) => landed(await writer(minter).writeContract({ address: USDG, abi: usdg3009Abi, functionName: "mint", args: [to, amount] }));
const move = async (from: PrivateKeyAccount, to: Address, amount: bigint) => landed(await writer(from).writeContract({ address: USDG, abi: erc20Abi, functionName: "transfer", args: [to, amount] }));
async function asRegistry(to: Address, amount: bigint): Promise<Hash> {
  await test_().impersonateAccount({ address: DEEDS });
  await test_().setBalance({ address: DEEDS, value: parseEther("1") });
  const hash = await writer(DEEDS).writeContract({ address: USDG, abi: erc20Abi, functionName: "transfer", args: [to, amount] });
  await landed(hash);
  return hash;
}

const registry = {
  open: async (input: { amount: bigint; workerBond: bigint; deadline: number }) => {
    const id = String(7 + jobs.size);
    jobs.set(id, { price: input.amount, bond: input.workerBond, held: 0n, posted: false, ended: null, collected: false, deadline: input.deadline });
    return { id, tx: { hash: `0x${id.padStart(64, "0")}` } };
  },
  get: async (id: string) => {
    const j = jobs.get(id)!;
    return { id, state: j.ended ? RULINGS[j.ended].state : j.held >= j.price + j.bond ? "in_progress" : j.held >= j.price ? "awaiting_bond" : "awaiting_funds", funded: j.posted, escrow: j.held.toString(), deadline: j.deadline };
  },
  postBond: async (id: string) => {
    const j = jobs.get(id)!;
    const { transactionHash: hash } = await move(agentAccount, DEEDS, j.bond);
    Object.assign(j, { posted: true, held: j.held + j.bond });
    return { id, amount: j.bond.toString(), tx: { hash } };
  },
  evidence: async (_id: string, uri: string, hash: Hash) => {
    const tx = await writer(agentAccount).sendTransaction({ to: DEEDS, data: encodeAbiParameters([{ type: "string" }, { type: "bytes32" }], [uri, hash]) });
    await landed(tx);
    return { tx: { hash: tx } };
  },
  concede: async (id: string) => {
    jobs.get(id)!.ended = "conceded";
    return { tx: { hash: `0x${"c0".repeat(32)}` } };
  },
  owed: async () => owed().toString(),
  collect: async () => {
    const hash = await asRegistry(agentAccount.address, owed());
    for (const j of jobs.values()) if (j.ended) j.collected = true;
    return { tx: { hash } };
  },
};

/** The desk's chain with `getDeed` answered as the registry above would. */
function withDeeds(): Chains {
  const inner = http(d.w.url)({ chain: d.chains.chain, retryCount: 0 });
  const transport = custom({
    async request({ method, params }: { method: string; params?: unknown }) {
      const [call] = (params ?? []) as [{ to?: string; data?: Hex } | undefined];
      if (method !== "eth_call" || call?.to?.toLowerCase() !== DEEDS.toLowerCase()) return inner.request({ method, params } as never);
      const j = jobs.get(String(decodeFunctionData({ abi: deedAbi, data: call.data! }).args[0]))!;
      const bps = j.ended ? Number((shareOf(j) * 10_000n + j.held - 1n) / j.held) : 0;
      const terms = { title: "", milestone: "", project: zeroAddress, projectKind: 0, asset: USDG, deadline: 0n, verifier: reviewer, backupVerifier: zeroAddress, appealPanel: zeroAddress, check: zeroAddress, checkData: "0x", refundTo: zeroAddress, defaultRemainderBps: silenceSplit(j.price, j.bond), refundCapBps: 0, allowPartial: false, verifierGrace: 0, backupGrace: 0, appealWindow: 0, panelWindow: 0, appealBond: 0n, verifierFee: 0n, refundExcluded: [] } as const;
      return encodeFunctionResult({ abi: deedAbi, functionName: "getDeed", result: { creator: agentAccount.address, status: j.ended ? 4 : 1, ruling: j.ended ? RULINGS[j.ended].ruling : 0, remainderBps: bps, feeBps: 100, overturned: false, createdAt: 0n, ruledAt: 0n, appealedAt: 0n, settledAt: 0n, checkMetAt: 0n, windowEnd: 0n, ruledBy: j.ended === "accepted" ? reviewer : zeroAddress, appellant: zeroAddress, balance: j.held, terms } });
    },
  });
  return { ...d.chains, reads: createPublicClient({ chain: d.chains.chain, transport, pollingInterval: 50 }) as PublicClient };
}

const deadline = () => Math.floor(Date.now() / 1000) + 10 * 86_400;
const requestOf = (client: Address) => ({ product: "job", client, reviewer, amount: "100", title: "Market scan", brief: "List the five largest sellers on Base with sources.", deadline: deadline() });
/** A new client's hire, accepted and not funded. */
async function accept() {
  const client = await d.client(U(100));
  await test_().setBalance({ address: client.address, value: parseEther("1") });
  await pool.refresh();
  await d.desk.refreshJobFunds();
  const q = await d.quote(requestOf(client.address));
  const res = await d.post(`/v1/quotes/${q.quoteId}/accept`, { signature: await d.sign(client, q) });
  assert.ok(res.status < 300, await res.clone().text());
  const id = ((await res.json()) as { task: { id: string } }).task.id;
  const job = () => jobs.get(d.store.tasks.get(id)!.job_id!)!;
  return {
    id,
    task: () => d.store.tasks.get(id)!,
    fund: async () => {
      await move(client, DEEDS, U(100));
      job().held += U(100);
    },
    rule: (how: keyof typeof RULINGS) => {
      job().ended = how;
    },
  };
}
const HOUR = 3_600;

before(async () => {
  d = await deskWorld({
    env: { SA_PRICE_JOB_MIN: "10", SA_PRICE_JOB_MAX: "100", SA_HIRE_MIN: "10", SA_HIRE_BOND_CAP: "10", SA_BOND_DAY: "100", SA_CAPS: "[]" },
    bondPool: { room: (...a) => pool.room(...a), networkFee: (u) => pool.networkFee(u), promised: (t) => pool.promised(t), fuel: (...a) => pool.fuel(...a) },
  });
  await test_().setBalance({ address: minter.address, value: parseEther("1") });
  agentId = await d.addAgent("pool", agentAccount);
  await test_().setBalance({ address: agentAccount.address, value: 0n });
  d.jobs.set(agentId, registry as never);
  gas = gasBook(d.store.db);
  meterSends(gas.meter);
  journal = ledger(join(d.dataDir, "pool-journal.jsonl"));
  const chains = withDeeds();
  const agent = () => ({ id: BigInt(agentId), row: d.store.agents.get(agentId)!, account: agentAccount, shipped: { jobs: registry } }) as unknown as Agent;
  const inner = http(d.w.url)({ chain: d.chains.chain });
  const other = createPublicClient({ chain: d.chains.chain, transport: custom({ async request({ method, params }: { method: string; params?: unknown }) {
    const answer = await inner.request({ method, params } as never);
    return split && method === "eth_getBalance" ? "0x1" : answer;
  } }) }) as PublicClient;
  pool = bondPool({
    config: { ...d.config, revenueWallet: d.revenue },
    settings: { bondMax: U(10), openBonds: 10, dayOut: U(100), dayEth: parseEther("1"), headroom: U(30), swap: U(5), clientOpen: 1, lossDay: U(20) },
    chains, store: d.store, books: d.books,
    agents: { get: () => agent(), all: () => [agent()], waiting: () => [], rotating: () => false },
    account: poolAccount, journal, policy: d.policy, gas,
    witness: witness([createPublicClient({ chain: d.chains.chain, transport: http(d.w.url) }) as PublicClient, other], { chainId: d.chains.chain.id, token: USDG }),
    termsOf: (task) => termsOf(d.store.quotes.get(task.quote_id)!),
    needs: async () => [],
    desk: d.w.accounts.desk.address,
  });
  worker = createWorker({ config: d.config, chains, store: d.store, pool: { get: () => agent(), all: () => [agent()] }, books: d.books, policy: d.policy, enclave: d.enclave, driver: scriptedDriver(() => [{ tool: "deliver", input: { summary: "The scan is done, with sources.", body: "# Scan\n\nThe five sellers, with sources.", stuck: [] } }]), skills: () => ({ prompt: "", active: [] }), products: () => [], hooks: d.desk.hooks, seatGate: () => ({ left: () => 0n, stop: () => null, release: () => {} }), gas, bondPool: pool });
  await mint(poolAccount.address, U(10));
  await test_().setBalance({ address: poolAccount.address, value: parseEther("1") });
});
after(() => {
  meterSends(null);
  journal?.close();
  d?.stop();
});

const totals = (item: string) => {
  const report = accountsOf({ config: d.config, store: d.store, books: d.books }).report({ from: 0, to: Math.floor(Date.now() / 1000) + 60, label: "test" }, {}, {});
  return (report.totals as { item: string; amount: string; symbol: string }[]).filter((l) => l.item === item).map((l) => `${l.amount} ${l.symbol}`);
};

test("an agent with neither ETH nor USDG works a hire on the pool's bond and gas, and only the pay is booked as revenue", async () => {
  assert.deepEqual([await ethOf(agentAccount.address), await usdgOf(agentAccount.address)], [0n, 0n]);
  const hire = await accept();
  assert.equal(hire.task().state, "awaiting_funds");
  const opening = await ethOf(agentAccount.address);
  assert.ok(opening > 0n, "the gas to open the job came as it opened");
  await hire.fund();
  await worker.tick();
  assert.equal(hire.task().state, "delivered");
  hire.rule("accepted");
  await worker.tick();
  assert.equal(hire.task().state, "paid");
  assert.equal(await usdgOf(poolAccount.address), U(108.9), "the bond and the pay, less the registry's 1%");
  assert.deepEqual(totals("revenue"), ["98.9 USDG"], "the pay alone is revenue");
  assert.deepEqual(totals("to_pool"), ["10 USDG"], "the bond only came back");
  assert.deepEqual([totals("bond_locked"), totals("bond_returned"), totals("bond_lost")], [["10 USDG"], ["10 USDG"], []]);
  assert.equal(totals("margin").length, 0);
});

test("a client who funds after its bond was let go is credited whole at once when no bond is left, and served when one is", async () => {
  // The pool holds one bond.
  await move(poolAccount, fresh().address, U(98.9));
  const late = await accept();
  await d.travel(HOUR + 400);
  await worker.tick();
  assert.match(late.task().notice!, /^Shipped held the bond for this hire for an hour after you accepted, and the hour has passed\./, "the client is told before it funds");
  const prompt = await accept();
  await prompt.fund();
  await late.fund();
  await worker.tick();
  assert.equal(prompt.task().state, "delivered", "the hire funded in time has its bond");
  assert.deepEqual([late.task().state, late.task().outcome], ["refunded", "conceded"], "and the late one is not left waiting");
  assert.match(late.task().error!, /^You funded this job after the hour Shipped held its bond, and Shipped could not post a bond for it any more\. .* Your whole payment is credited back to you/);
  assert.equal(jobs.get(late.task().job_id!)!.posted, false);

  // Nobody rules on the prompt one, so its bond comes back, less the registry's fee, as a transfer and no revenue.
  prompt.rule("silence");
  await worker.tick();
  assert.deepEqual([prompt.task().state, prompt.task().outcome], ["refunded", "silence"]);
  const held = await usdgOf(agentAccount.address);
  assert.ok(held > U(9.8) && held < U(10));
  await pool.pass();
  assert.equal(await usdgOf(agentAccount.address), 0n);
  assert.equal(await usdgOf(poolAccount.address), held);
  assert.deepEqual(totals("revenue"), ["98.9 USDG"]);
  assert.equal(BigInt(Math.round(Number(totals("to_pool")[0]!.split(" ")[0]) * 1e6)), U(10) + held);

  await mint(poolAccount.address, U(10) - held);
  const free = await accept();
  await d.travel(5 * HOUR);
  await free.fund();
  await worker.tick();
  assert.equal(free.task().state, "awaiting_funds", "not decided on balances read hours ago");
  await pool.refresh();
  await worker.tick();
  assert.equal(free.task().state, "delivered", "funded late with a bond free, the hire goes on");
  assert.equal(free.task().notice, null);
  free.rule("accepted");
  await worker.tick();
  assert.equal(free.task().state, "paid");
});

test("a funded hire whose bond the pool cannot send for an hour is given up, and the client credited whole", async () => {
  const hire = await accept();
  await hire.fund();
  split = true;
  await d.travel(61);
  await worker.tick();
  assert.equal(hire.task().state, "awaiting_funds", "it waits while the readers may yet agree");
  await d.travel(HOUR + 1);
  await worker.tick();
  split = false;
  assert.deepEqual([hire.task().state, hire.task().outcome], ["refunded", "conceded"]);
  assert.match(hire.task().error!, /within an hour of your payment/);
  assert.equal(journal.payments((e) => e.scope === `task:${hire.id}`).length, 0, "no bond left the pool for it");
});
