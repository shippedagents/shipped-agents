import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { createPublicClient, createTestClient, createWalletClient, custom, decodeFunctionData, encodeAbiParameters, encodeFunctionData, encodeFunctionResult, erc20Abi, http, parseAbi, parseEther, parseGwei, zeroAddress, type Address, type Hash, type Hex, type PrivateKeyAccount, type PublicClient } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import Anthropic from "@anthropic-ai/sdk";
import { deedsAbi, silenceSplit } from "@shippedcalls/sdk";
import { accountsOf, gasBook, type GasBook } from "../src/accounts.ts";
import type { Agent } from "../src/agents.ts";
import { DEEDS, meterSends, queued, USDG, type Chains } from "../src/chain.ts";
import { ledger, type Ledger } from "../src/ledger.ts";
import { scriptedDriver, type Driver, type Outcome } from "../src/model.ts";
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
const delivers: Driver = scriptedDriver(() => [{ tool: "deliver", input: { summary: "The scan is done, with sources.", body: "# Scan\n\nThe five sellers, with sources.", stuck: [] } }]);
/** What the worker logged. */
const workerLog: string[] = [];
/** How the agent's model works the next hire. */
let model: Driver = delivers;
const declines: Driver = { run: async () => ({ text: "", stop: "refusal", refusal: "cyber" }) };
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

/** A transaction of the agent's to the registry, which takes about what the registry's own calls do (`WORK`). */
async function toRegistry(data: Hex): Promise<Hash> {
  const hash = await writer(agentAccount).sendTransaction({ to: DEEDS, data });
  await landed(hash);
  return hash;
}
/** Code for the registry's address that counts down from 6,000 and stops: about 156,000 gas. */
const WORK = "0x6117705b6001900380600357" + "00" as Hex;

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
    const tx = await toRegistry(encodeAbiParameters([{ type: "string" }, { type: "bytes32" }], [uri, hash]));
    return { tx: { hash: tx } };
  },
  concede: async (id: string, reason: string) => {
    const hash = await toRegistry(encodeFunctionData({ abi: deedsAbi, functionName: "concede", args: [BigInt(id), reason] }));
    jobs.get(id)!.ended = "conceded";
    return { tx: { hash } };
  },
  owed: async () => owed().toString(),
  collect: async () => {
    await toRegistry(encodeFunctionData({ abi: deedsAbi, functionName: "withdrawFor", args: [agentAccount.address, USDG] }));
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
const requestOf = (client: Address, reviewing: Address | "council" = reviewer) => ({ product: "job", client, reviewer: reviewing, amount: "100", title: "Market scan", brief: "List the five largest sellers on Base with sources.", deadline: deadline() });
async function newClient() {
  const client = await d.client(U(100));
  await test_().setBalance({ address: client.address, value: parseEther("1") });
  return client;
}
/** A client with a hire paid in full and accepted behind it, whose pay came to `earned` after fees. */
async function knownClient(earned = U(99)) {
  const client = await newClient();
  const id = `earlier-${client.address}`;
  d.store.quotes.add({ id, product: "job", agent_id: agentId, client: client.address, caller: null, terms: "{}", terms_hash: `0x${client.address.slice(2).toLowerCase().padEnd(64, "0")}`, message: "{}", price: String((earned * 100n) / 99n), expires_at: 0 });
  // Kept out of the worker's passes: no job on the registry stands behind it.
  d.store.tasks.add({ id, product: "job", quote_id: id, engagement_id: null, agent_id: "0", client: client.address, job_id: null, payment_key: null, signature: null, parent: null, brief: null, state: "paid" });
  d.store.tasks.update(id, { outcome: "accepted", earned: 1 });
  gas.settled({ taskId: id, jobId: "0", price: (earned * 100n) / 99n, bond: 0n, credit: earned, revenue: earned, bondBack: 0n, reviewerFee: 0n, registryFee: 0n, bondFee: 0n });
  return client;
}
/** A hire, by a known client unless another is given, accepted and not funded. */
async function accept(by?: Awaited<ReturnType<typeof newClient>>, reviewing: Address | "council" = reviewer) {
  const client = by ?? (await knownClient());
  await pool.refresh();
  await d.desk.refreshJobFunds();
  const q = await d.quote(requestOf(client.address, reviewing));
  const res = await d.post(`/v1/quotes/${q.quoteId}/accept`, { signature: await d.sign(client, q) });
  assert.ok(res.status < 300, await res.clone().text());
  const id = ((await res.json()) as { task: { id: string } }).task.id;
  const job = () => jobs.get(d.store.tasks.get(id)!.job_id!)!;
  return {
    id,
    client,
    quote: q,
    job,
    task: () => d.store.tasks.get(id)!,
    fund: async (amount = U(100)) => {
      await move(client, DEEDS, amount);
      job().held += amount;
    },
    rule: (how: keyof typeof RULINGS) => {
      job().ended = how;
    },
  };
}
const HOUR = 3_600;
const reviewOf = (q: Record<string, unknown>) => (q.terms as { review: { workerBond: string; silenceSplitBps: number } }).review;

before(async () => {
  d = await deskWorld({
    env: { SA_PRICE_JOB_MIN: "10", SA_PRICE_JOB_MAX: "100", SA_HIRE_MIN: "10", SA_HIRE_BOND_CAP: "10", SA_BOND_DAY: "100", SA_CAPS: "[]", SA_BOND_POOL: "1" },
    bondPool: { room: (...a) => pool.room(...a), networkFee: (u) => pool.networkFee(u), promised: (t) => pool.promised(t), fuel: (...a) => pool.fuel(...a), bonding: (...a) => pool.bonding(...a) },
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
    settings: { bondMax: U(10), openBonds: 10, dayOut: U(100), dayEth: parseEther("1"), headroom: U(30), swap: U(5), clientOpen: 1, firstWaiting: 5 },
    chains, store: d.store, books: d.books,
    agents: { get: () => agent(), all: () => [agent()], waiting: () => [], rotating: () => false },
    account: poolAccount, journal, policy: d.policy, gas,
    witness: witness([createPublicClient({ chain: d.chains.chain, transport: http(d.w.url) }) as PublicClient, other], { chainId: d.chains.chain.id, token: USDG }),
    termsOf: (task) => termsOf(d.store.quotes.get(task.quote_id)!),
    needs: async () => [],
    desk: d.w.accounts.desk.address,
  });
  worker = createWorker({ pause: null, config: d.config, chains, store: d.store, pool: { get: () => agent(), all: () => [agent()] }, books: d.books, policy: d.policy, enclave: d.enclave, driver: { run: (r) => model.run(r) }, skills: () => ({ prompt: "", active: [] }), products: () => [], hooks: d.desk.hooks, seatGate: () => ({ left: () => 0n, stop: () => null, release: () => {} }), gas, bondPool: pool, log: (line, level) => void workerLog.push(`${level ?? "info"} ${line}`) });
  await test_().setCode({ address: DEEDS, bytecode: WORK });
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
  assert.match(late.task().notice!, /^Shipped held the bond for this hire for 15 minutes after you accepted, and that time has passed\./, "the client is told before it funds");
  const prompt = await accept();
  await prompt.fund();
  await late.fund();
  await worker.tick();
  assert.equal(prompt.task().state, "delivered", "the hire funded in time has its bond");
  assert.deepEqual([late.task().state, late.task().outcome], ["refunded", "conceded"], "and the late one is not left waiting");
  assert.match(late.task().error!, /^You funded this job after the 15 minutes Shipped held its bond, and Shipped could not post a bond for it any more\. .* Your whole payment is credited back to you/);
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

const asks = async (client: Address) => {
  await pool.refresh();
  await d.desk.refreshJobFunds();
  return d.post("/v1/quotes", requestOf(client));
};
const errorOf = async (res: Response) => ((await res.json()) as { error: string }).error;
/** The pool's money as the next test wants it, and no losses or tries left over from the one before. */
async function refill(usdg: bigint) {
  await d.travel(86_401);
  const held = await usdgOf(poolAccount.address);
  if (held < usdg) await mint(poolAccount.address, usdg - held);
}

test("a client's hires are bonded from what its hires paid in full and accepted earned, and no acceptance short of that", async () => {
  await refill(U(60));
  const bondOf = async (client: Awaited<ReturnType<typeof newClient>>) => {
    await pool.refresh();
    await d.desk.refreshJobFunds();
    return reviewOf(await d.quote(requestOf(client.address))).workerBond;
  };
  const empty = await accept(await newClient());
  empty.rule("accepted");
  await worker.tick();
  assert.equal(empty.task().earned, null, "accepted with nothing in it: nobody was paid");
  assert.equal(d.store.tasks.lapsed(empty.client.address), 0, "and it counts against nobody, as before");
  assert.equal(await bondOf(empty.client), "0");

  const partial = await accept(await newClient());
  await partial.fund(U(1));
  partial.rule("accepted");
  await worker.tick();
  assert.equal(partial.task().state, "paid");
  assert.equal(await bondOf(partial.client), "0", "a dollar on a hundred is not a paid hire");

  // Bonded terms, accepted before the bond was posted: the agent never put anything up, and nothing is earned.
  const early = await accept(await knownClient(U(10)));
  assert.equal(reviewOf(early.quote).workerBond, String(U(10)));
  await early.fund();
  early.rule("accepted");
  await worker.tick();
  assert.equal(early.task().state, "paid");
  assert.equal(gas.earnedBy(early.client.address), U(10));
});

/** Gives up a bonded hire as `driver` makes it, after `before` has run on it: why, and where it counts. */
async function givesUp(driver: Driver, before?: () => Promise<void>) {
  await refill(U(60));
  model = driver;
  try {
    const hire = await accept(await knownClient());
    assert.equal(reviewOf(hire.quote).workerBond, String(U(10)));
    await hire.fund();
    await before?.();
    for (let i = 0; i < 12 && hire.task().state !== "failed"; i++) {
      await worker.tick();
      await d.travel(400);
    }
    assert.equal(hire.task().state, "failed", hire.task().error ?? "");
    assert.equal(hire.job().ended, "conceded", "the client has its whole payment and the bond");
    await worker.tick();
    assert.equal(hire.task().outcome, "conceded", "and the desk has seen the registry settle it");
    return { strikes: d.store.tasks.lapsed(hire.client.address), lost: pool.bonding(hire.client.address, 0n).held, taken: (await asks(hire.client.address)).status, why: hire.task().error ?? "" };
  } finally {
    model = delivers;
  }
}
const stops = (stop: Outcome["stop"]): Driver => ({ run: async () => ({ text: "", stop, refusal: null }) });
const throws = (error: Error): Driver => ({ run: async () => Promise.reject(error) });
const counted = { strikes: 0, lost: U(10), taken: 201 };

for (const [what, driver] of [
  ["an error in the desk's own code", throws(new TypeError("Cannot read properties of undefined (reading 'content')"))],
  ["its database busy", throws(Object.assign(new Error("database is locked"), { code: "ERR_SQLITE_ERROR", errcode: 5 }))],
  ["its model service refusing a request", throws(new Anthropic.APIError(400, undefined, "prompt is too long", undefined))],
  ["its model service down", throws(new Anthropic.APIConnectionError({ message: "Connection error." }))],
  ["time running out", stops("deadline")],
  ["the budget running out", stops("budget")],
  ["the model stopping without delivering", stops("end_turn")],
  ["the model declining the brief", declines],
] as const) {
  test(`a job given up for ${what} strikes nobody, and its bond counts against what the wallet's paid hires earned`, async () => {
    const { why, ...got } = await givesUp(driver);
    assert.deepEqual(got, counted, why);
  });
}

test("a job whose run resumes past its cutoff after an outage strikes nobody, and its bond counts against what the wallet's paid hires earned", async () => {
  // The run saved its conversation, the desk was out, and it comes back past the run's cutoff.
  let calls = 0;
  const { why, ...got } = await givesUp({
    run: async (run) => {
      calls++;
      run.checkpoint!.save({ version: 1, messages: [{ role: "user", content: run.prompt }], started: [], results: {}, turns: 1, input: 0, output: 0, notices: [], finalTurns: 0, startedAt: run.limits!.startedAt, dropped: [] } as never);
      throw new Anthropic.APIConnectionError({ message: "Connection error." });
    },
  }, async () => {
    await worker.tick();
    await d.travel(7_200);
  });
  assert.match(why, /time ran out before the work could start/);
  assert.equal(calls, 1, "the model is not asked again past the cutoff");
  assert.deepEqual(got, counted);
});

test("a wallet with one paid hire gets no more in bonds than that hire earned, however its jobs end, and is never refused", async () => {
  await refill(U(60));
  const client = await knownClient(U(25));
  await mint(client.address, U(500));
  model = { run: async () => ({ text: "", stop: "end_turn", refusal: null }) };
  try {
    const bonds: string[] = [];
    for (let round = 0; round < 4; round++) {
      const hire = await accept(client);
      bonds.push(reviewOf(hire.quote).workerBond);
      await hire.fund();
      await worker.tick();
      assert.equal(hire.task().state, "failed");
      assert.equal(hire.job().ended, "conceded");
    }
    assert.deepEqual(bonds, [String(U(10)), String(U(10)), "0", "0"], "two bonds of 10 fit in 25, a third does not");
    assert.equal(pool.bonding(client.address, 0n).held, U(20), "the bonds that went to the client stay within what its paid hire earned");
    await pool.refresh();
    await d.desk.refreshJobFunds();
    const next = await d.quote(requestOf(client.address));
    assert.equal((next.notices as string[])[0], "This hire carries no bond. If your reviewer rejects the work, your whole payment comes back to you. Your hires paid in full and accepted earned their agents 25 USDG after fees, and the bonds on your hires in progress and those paid to you come to 20 USDG, so this hire's 10 USDG bond would go past it.");
    assert.equal(d.store.tasks.lapsed(client.address), 0, "and nothing counts against it");
  } finally {
    model = delivers;
  }
});

for (const [rise, times] of [["25%", 125n], ["300%", 400n]] as const) {
  test(`a job settles and another is given up with the gas price up ${rise} since the bond and the day's ETH used up`, async () => {
    await refill(U(60));
    const limit = pool.settings.dayEth;
    try {
      for (const end of ["accepted", "conceded"] as const) {
        pool.settings.dayEth = limit;
        // The agent holds what its job was given and no more.
        await test_().setBalance({ address: agentAccount.address, value: 0n });
        model = end === "accepted" ? delivers : { run: async () => { await dear(times); return { text: "", stop: "refusal", refusal: "cyber" }; } };
        const hire = await accept();
        await hire.fund();
        if (end === "conceded") pool.settings.dayEth = limit;
        await worker.tick();
        pool.settings.dayEth = 1n;
        if (end === "accepted") {
          assert.equal(hire.task().state, "delivered");
          await test_().setBalance({ address: agentAccount.address, value: 1n });
          await dear(times);
          hire.rule("accepted");
        } else await d.travel(60);
        await worker.tick();
        assert.equal(hire.task().state, end === "accepted" ? "paid" : "failed");
        assert.equal(hire.job().ended, end, "the client's money does not wait for tomorrow");
        if (end === "accepted") assert.equal(await usdgOf(agentAccount.address), 0n, "and the pool has the bond and the pay back");
      }
    } finally {
      pool.settings.dayEth = limit;
      model = delivers;
    }
  });
}
/** Raises the chain's gas price to `percent` of what it was. */
async function dear(percent: bigint) {
  const { baseFeePerGas } = await d.w.reads.getBlock({ blockTag: "latest" });
  await test_().setNextBlockBaseFeePerGas({ baseFeePerGas: ((baseFeePerGas! + parseGwei("1")) * percent) / 100n });
  await test_().mine({ blocks: 1 });
}

test("a first hire carries no bond and says so, the council's too, and after the first paid one hires are bonded within what it earned", async () => {
  await refill(U(60));
  const client = await newClient();
  await pool.refresh();
  await d.desk.refreshJobFunds();
  const named = await d.quote(requestOf(client.address, "council"));
  assert.equal(reviewOf(named).workerBond, "0", "the council's first hire carries none either");
  assert.match((named.notices as string[])[0]!, /^This hire carries no bond\. If the council rejects the work or rules that it cannot be judged, your payment comes back to you, less its 0\.25 USDG fee\./);

  const first = await accept(client);
  assert.deepEqual([reviewOf(first.quote).workerBond, reviewOf(first.quote).silenceSplitBps], ["0", 0]);
  const [notice] = first.quote.notices as string[];
  assert.equal(notice, "This hire carries no bond. If your reviewer rejects the work, your whole payment comes back to you. From your first hire that was paid in full and accepted, your hires carry a bond while the bonds in progress and those paid to you stay within what your paid hires earned their agents.");
  assert.equal((await d.post("/v1/quotes", requestOf(client.address))).status, 429, "one at a time until then");
  const before = await usdgOf(poolAccount.address);
  await first.fund();
  await worker.tick();
  assert.equal(first.task().state, "delivered", "the agent starts on the payment alone");
  assert.equal(journal.payments((e) => e.scope === `task:${first.id}`).length, 0, "and no bond leaves the pool");
  first.rule("accepted");
  await worker.tick();
  assert.equal(await usdgOf(poolAccount.address), before + U(99));
  assert.equal(gas.earnedBy(client.address), U(99), "the pay after the registry's fee");

  await mint(client.address, U(200));
  const [next, beside] = [await accept(client), await accept(client)];
  assert.deepEqual([reviewOf(next.quote).workerBond, reviewOf(beside.quote).workerBond], [String(U(10)), String(U(10))]);
  for (const h of [next, beside]) {
    await h.fund();
    await worker.tick();
    h.rule("accepted");
    await worker.tick();
  }

  // Given up without a bond, a first hire costs the pool nothing and counts nowhere.
  model = declines;
  try {
    const bad = await accept(await newClient());
    await bad.fund();
    await worker.tick();
    assert.equal(bad.task().state, "failed");
    assert.equal(d.store.tasks.bondsLost().some((l) => l.id === bad.id), false);
    assert.equal(d.store.tasks.lapsed(bad.client.address), 0);
  } finally {
    model = delivers;
  }
});

test("a hire goes on without a bond once its wallet's bonds would pass what its paid hires earned, and the quote says so before signing", async () => {
  await refill(U(60));
  const client = await knownClient(U(25));
  await mint(client.address, U(500));
  const quote = async () => {
    await pool.refresh();
    await d.desk.refreshJobFunds();
    return d.quote(requestOf(client.address));
  };
  const one = await accept(client);
  // Two quotes taken at once both name a bond: the second accept finds the wallet at its limit and records nothing.
  const [two, beyond] = [await quote(), await quote()];
  assert.deepEqual([reviewOf(one.quote).workerBond, reviewOf(two).workerBond, reviewOf(beyond).workerBond], [String(U(10)), String(U(10)), String(U(10))]);
  assert.ok((await d.post(`/v1/quotes/${two.quoteId}/accept`, { signature: await d.sign(client, two) })).status < 300);
  const late = await d.post(`/v1/quotes/${beyond.quoteId}/accept`, { signature: await d.sign(client, beyond) });
  assert.deepEqual([late.status, await errorOf(late)], [409, "bond_changed"]);
  assert.equal(d.store.tasks.forQuote(beyond.quoteId), undefined);

  const third = await quote();
  assert.equal(reviewOf(third).workerBond, "0", "a third goes on, without a bond");
  assert.equal((third.notices as string[])[0], "This hire carries no bond. If your reviewer rejects the work, your whole payment comes back to you. Your hires paid in full and accepted earned their agents 25 USDG after fees, and the bonds on your hires in progress and those paid to you come to 20 USDG, so this hire's 10 USDG bond would go past it.");
  const res = await d.post(`/v1/quotes/${third.quoteId}/accept`, { signature: await d.sign(client, third) });
  assert.ok(res.status < 300, await res.clone().text());

  // Paid in full and accepted, a hire's pay adds to the room, and its bond comes back out of what is held.
  await one.fund();
  await worker.tick();
  one.rule("accepted");
  await worker.tick();
  assert.equal(one.task().state, "paid");
  assert.equal(gas.earnedBy(client.address), U(25) + gas.settlement(one.id)!.revenue, "its pay as booked");
  assert.equal(reviewOf(await quote()).workerBond, String(U(10)));
});

test("a wallet's room for bonds is its paid hires' pay as booked, after the registry's fee and anything paid back to it", async () => {
  await refill(U(60));
  const bondOf = async (client: Awaited<ReturnType<typeof newClient>>) => {
    await pool.refresh();
    await d.desk.refreshJobFunds();
    return reviewOf(await d.quote(requestOf(client.address))).workerBond;
  };
  assert.equal(await bondOf(await knownClient(U(9.9))), "0", "a 10 USDG hire pays 9.90 after the registry's 1%, short of a 10 USDG bond");
  assert.equal(await bondOf(await knownClient(U(10))), String(U(10)));
});

test("one wallet's bonded hires keep no other client out: with every bond committed, a hire goes on without one, and a signed bonded quote gets a new one", async () => {
  await refill(U(60));
  const holder = await knownClient();
  const other = await knownClient();
  for (const c of [holder, other]) await mint(c.address, U(300));
  const quote = async (client: typeof other) => {
    await pool.refresh();
    await d.desk.refreshJobFunds();
    return d.quote(requestOf(client.address));
  };
  const open = pool.settings.openBonds;
  // One bond left before the pool's limit on bonds open at once.
  pool.settings.openBonds = pool.holds().length + 1;
  try {
    const earlier = await quote(other);
    assert.equal(reviewOf(earlier).workerBond, String(U(10)));
    const first = await accept(holder);
    assert.equal(reviewOf(first.quote).workerBond, String(U(10)), "the holder's hire takes the last bond");

    const next = await quote(other);
    assert.equal(reviewOf(next).workerBond, "0", "the other client's hire is quoted, without a bond");
    assert.equal((next.notices as string[])[0], "This hire carries no bond. If your reviewer rejects the work, your whole payment comes back to you. Every bond Shipped can post right now is committed to hires in progress, so this one goes on without one.");
    const taken = await d.post(`/v1/quotes/${next.quoteId}/accept`, { signature: await d.sign(other, next) });
    assert.ok(taken.status < 300, await taken.clone().text());
    const late = await d.post(`/v1/quotes/${earlier.quoteId}/accept`, { signature: await d.sign(other, earlier) });
    assert.deepEqual([late.status, await errorOf(late)], [409, "bond_changed"], "a quote signed with a bond the pool can no longer post");
    assert.equal(d.store.tasks.forQuote(earlier.quoteId), undefined);

    // Not funded in 15 minutes, the holder's hire lets its bond go to the next client.
    await d.travel(15 * 60 + 301);
    assert.equal(reviewOf(await quote(other)).workerBond, String(U(10)));
    // Funded after all, it is checked again, and the pool has a bond for it.
    await first.fund();
    // A pass that finds the pool's last read too old waits for the next one, as the desk's loop would.
    for (let i = 0; i < 5 && first.task().state === "awaiting_funds"; i++) {
      await pool.refresh();
      await worker.tick();
    }
    assert.equal(first.task().state, "delivered", first.task().error ?? "");
    assert.ok(first.job().posted, "its bond posted from the pool");
  } finally {
    pool.settings.openBonds = open;
  }
});

test("a pool with no bond to post still takes first hires, and the desk shows its agents free for them", async () => {
  await refill(0n);
  await move(poolAccount, fresh().address, await usdgOf(poolAccount.address));
  const client = await newClient();
  await pool.refresh();
  await d.desk.refreshJobFunds();
  assert.deepEqual(d.desk.capacity(U(100)).agents, 1);
  assert.equal(d.desk.agentReady(d.store.agents.get(agentId)!, "job"), true);
  assert.equal((await d.post("/v1/quotes", requestOf(client.address))).status, 201);
  const known = await asks((await knownClient()).address);
  assert.equal(known.status, 201, "a client whose hires are bonded is taken too");
  const q = (await known.json()) as Record<string, unknown>;
  assert.equal(reviewOf(q).workerBond, "0");
  assert.match((q.notices as string[])[0]!, /so this one goes on without one\.$/);
});

test("the worker's passes never reach for the paid hires the tests stand clients on", () => {
  assert.deepEqual(workerLog.filter((l) => l.includes("earlier-")), []);
});
