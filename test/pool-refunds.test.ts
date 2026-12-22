import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { createPublicClient, createTestClient, createWalletClient, custom, decodeFunctionData, encodeAbiParameters, encodeFunctionData, encodeFunctionResult, erc20Abi, formatUnits, http, parseAbi, parseEther, zeroAddress, type Address, type Hash, type Hex, type PrivateKeyAccount, type PublicClient } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import type { BetaMessage } from "@anthropic-ai/sdk/resources/beta/messages/messages";
import { deedsAbi, silenceSplit } from "@shippedcalls/sdk";
import { accountsOf, gasBook, type GasBook } from "../src/accounts.ts";
import type { Agent } from "../src/agents.ts";
import { DEEDS, meterSends, queued, USDG, type Chains } from "../src/chain.ts";
import type { Deliverable } from "../src/envelope.ts";
import { ledger, type Ledger } from "../src/ledger.ts";
import { loopDriver, type MessagesApi } from "../src/model.ts";
import { bondPool, type BondPool } from "../src/pool/pool.ts";
import { witness } from "../src/pool/witness.ts";
import { termsOf } from "../src/quote.ts";
import { payArgs, REFUND_ABI, type Refund } from "../src/refund.ts";
import { createWorker, type Worker } from "../src/worker.ts";
import { deskWorld, type DeskWorld } from "./desk-world.ts";
import { usdg3009Abi } from "./fixtures/usdg3009.ts";

/**
 * Refunds for missing parts on a desk that runs the bond pool: the real desk, worker, pool and ledgers on a local chain,
 * with Shipped's job registry played by the test, as in test/pool-hire.test.ts. The agent starts with no ETH and no
 * USDG, so everything it holds is the pool's float or a job's pay.
 */
const deedAbi = parseAbi([
  "struct Terms { string title; string milestone; address project; uint8 projectKind; address asset; uint64 deadline; address verifier; address backupVerifier; address appealPanel; address check; bytes checkData; address refundTo; uint16 defaultRemainderBps; uint16 refundCapBps; bool allowPartial; uint32 verifierGrace; uint32 backupGrace; uint32 appealWindow; uint32 panelWindow; uint128 appealBond; uint128 verifierFee; address[] refundExcluded; }",
  "struct Deed { address creator; uint8 status; uint8 ruling; uint16 remainderBps; uint16 feeBps; bool overturned; uint64 createdAt; uint64 ruledAt; uint64 appealedAt; uint64 settledAt; uint64 checkMetAt; uint64 windowEnd; address ruledBy; address appellant; uint256 balance; Terms terms; }",
  "function getDeed(uint256 deedId) view returns (Deed)",
]);
const fresh = () => privateKeyToAccount(generatePrivateKey());
const U = (n: number) => BigInt(Math.round(n * 1e6));
const RULINGS = { accepted: { ruling: 1, state: "paid" }, silence: { ruling: 6, state: "partly_paid" } } as const;
/** `from`: the block from which the registry shows the ruling, so a read at an earlier one finds the job open. */
type Job = { price: bigint; bond: bigint; held: bigint; posted: boolean; ended: keyof typeof RULINGS | null; from: bigint; collected: boolean; deadline: number };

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
/** The pool's clock, moved on by a test to let its slower steps run again. */
let later = 0;
/** What the worker asked the pool for gas to do, and whether as the gas to finish a job. */
const fuels: [string, boolean | undefined][] = [];

/** Parts whose title says "missing" never deliver. */
function driver() {
  const api: MessagesApi = {
    stream(params) {
      const deliver = !JSON.stringify(params.messages[0]).includes("missing");
      const turn = params.messages.filter((m) => m.role === "assistant").length;
      const content = deliver ? [{ type: "tool_use", id: `toolu_${Math.random()}`, name: "deliver", input: { summary: "Profiled the seller, with its source.", body: "The seller, what it sells and where that is stated.", stuck: [] } }] : [{ type: "text", text: "Nothing.", citations: null }];
      return { finalMessage: async () => ({ id: `msg_${turn}`, type: "message", role: "assistant", model: "claude-opus-5-5", content, stop_reason: deliver ? "tool_use" : "end_turn", stop_sequence: null, stop_details: null, container: null, context_management: null, diagnostics: null, usage: { input_tokens: 500, output_tokens: 50, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, cache_creation: null, server_tool_use: null, iterations: null } }) as unknown as BetaMessage };
    },
  };
  return loopDriver(api, { model: "claude-opus-5-5", effort: "high", maxTokens: 64_000, compactAt: 150_000 });
}

const shareOf = (j: Job) => (j.held * BigInt(j.ended === "accepted" ? 10_000 : j.ended === "silence" ? silenceSplit(j.price, j.bond) : 0)) / 10_000n;
const creditOf = (j: Job) => shareOf(j) - shareOf(j) / 100n;
const owed = () => [...jobs.values()].filter((j) => j.ended && !j.collected).reduce((sum, j) => sum + creditOf(j), 0n);

const chain = () => createTestClient({ mode: "anvil", chain: d.chains.chain, transport: http(d.w.url) });
const usdgOf = (address: Address) => d.w.reads.readContract({ address: USDG, abi: erc20Abi, functionName: "balanceOf", args: [address] });
const landed = (hash: Hash) => d.w.reads.waitForTransactionReceipt({ hash });
const writer = (account: PrivateKeyAccount | Address) => createWalletClient({ account, chain: d.chains.chain, transport: http(d.w.url) });
const mint = async (to: Address, amount: bigint) => landed(await writer(minter).writeContract({ address: USDG, abi: usdg3009Abi, functionName: "mint", args: [to, amount] }));
const move = async (from: PrivateKeyAccount, to: Address, amount: bigint) => landed(await writer(from).writeContract({ address: USDG, abi: erc20Abi, functionName: "transfer", args: [to, amount] }));
async function asRegistry(to: Address, amount: bigint): Promise<Hash> {
  await chain().impersonateAccount({ address: DEEDS });
  await chain().setBalance({ address: DEEDS, value: parseEther("1") });
  const hash = await writer(DEEDS).writeContract({ address: USDG, abi: erc20Abi, functionName: "transfer", args: [to, amount] });
  await landed(hash);
  return hash;
}
async function toRegistry(data: Hex): Promise<Hash> {
  const hash = await writer(agentAccount).sendTransaction({ to: DEEDS, data });
  await landed(hash);
  return hash;
}
/** Code for the registry's address that counts down from 6,000 and stops: about what its own calls take. */
const WORK = "0x6117705b6001900380600357" + "00" as Hex;

const registry = {
  open: async (input: { amount: bigint; workerBond: bigint; deadline: number }) => {
    const id = String(7 + jobs.size);
    jobs.set(id, { price: input.amount, bond: input.workerBond, held: 0n, posted: false, ended: null, from: 0n, collected: false, deadline: input.deadline });
    return { id, tx: { hash: `0x${id.padStart(64, "0")}` } };
  },
  get: async (id: string) => {
    const j = jobs.get(id)!;
    return { id, state: j.ended ? RULINGS[j.ended].state : j.held >= j.price + j.bond ? "in_progress" : j.held >= j.price ? "awaiting_bond" : "awaiting_funds", funded: j.posted, escrow: j.held.toString(), deadline: j.deadline, refundableAt: j.deadline };
  },
  postBond: async (id: string) => {
    const j = jobs.get(id)!;
    const { transactionHash: hash } = await move(agentAccount, DEEDS, j.bond);
    Object.assign(j, { posted: true, held: j.held + j.bond });
    return { id, amount: j.bond.toString(), tx: { hash } };
  },
  evidence: async (_id: string, uri: string, hash: Hash) => ({ tx: { hash: await toRegistry(encodeAbiParameters([{ type: "string" }, { type: "bytes32" }], [uri, hash])) } }),
  concede: async (id: string, reason: string) => ({ tx: { hash: await toRegistry(encodeFunctionData({ abi: deedsAbi, functionName: "concede", args: [BigInt(id), reason] })) } }),
  owed: async () => owed().toString(),
  collect: async () => {
    await toRegistry(encodeFunctionData({ abi: deedsAbi, functionName: "withdrawFor", args: [agentAccount.address, USDG] }));
    const hash = await asRegistry(agentAccount.address, owed());
    for (const j of jobs.values()) if (j.ended) j.collected = true;
    return { tx: { hash } };
  },
};

/** The desk's chain with `getDeed` answered as the registry above would, at the block asked for. */
function withDeeds(): Chains {
  const inner = http(d.w.url)({ chain: d.chains.chain, retryCount: 0 });
  const transport = custom({
    async request({ method, params }: { method: string; params?: unknown }) {
      const [call, block] = (params ?? []) as [{ to?: string; data?: Hex } | undefined, string | undefined];
      if (method !== "eth_call" || call?.to?.toLowerCase() !== DEEDS.toLowerCase()) return inner.request({ method, params } as never);
      const j = jobs.get(String(decodeFunctionData({ abi: deedAbi, data: call.data! }).args[0]))!;
      const ended = j.ended && !(block?.startsWith("0x") && BigInt(block) < j.from) ? j.ended : null;
      const bps = ended ? Number((shareOf(j) * 10_000n + j.held - 1n) / j.held) : 0;
      const terms = { title: "", milestone: "", project: zeroAddress, projectKind: 0, asset: USDG, deadline: 0n, verifier: reviewer, backupVerifier: zeroAddress, appealPanel: zeroAddress, check: zeroAddress, checkData: "0x", refundTo: zeroAddress, defaultRemainderBps: silenceSplit(j.price, j.bond), refundCapBps: 0, allowPartial: false, verifierGrace: 0, backupGrace: 0, appealWindow: 0, panelWindow: 0, appealBond: 0n, verifierFee: 0n, refundExcluded: [] } as const;
      return encodeFunctionResult({ abi: deedAbi, functionName: "getDeed", result: { creator: agentAccount.address, status: ended ? 4 : 1, ruling: ended ? RULINGS[ended].ruling : 0, remainderBps: bps, feeBps: 100, overturned: false, createdAt: 0n, ruledAt: 0n, appealedAt: 0n, settledAt: 0n, checkMetAt: 0n, windowEnd: 0n, ruledBy: ended === "accepted" ? reviewer : zeroAddress, appellant: zeroAddress, balance: j.held, terms } });
    },
  });
  return { ...d.chains, reads: createPublicClient({ chain: d.chains.chain, transport, pollingInterval: 50 }) as PublicClient };
}

/** A client with a hire paid in full and accepted behind it, so its hires carry a bond. */
async function knownClient() {
  const client = await d.client(U(100));
  await chain().setBalance({ address: client.address, value: parseEther("1") });
  const id = `earlier-${client.address}`;
  d.store.quotes.add({ id, product: "job", agent_id: agentId, client: client.address, caller: null, terms: "{}", terms_hash: `0x${client.address.slice(2).toLowerCase().padEnd(64, "0")}`, message: "{}", price: String(U(100)), expires_at: 0 });
  d.store.tasks.add({ id, product: "job", quote_id: id, engagement_id: null, agent_id: "0", client: client.address, job_id: null, payment_key: null, signature: null, parent: null, brief: null, state: "paid" });
  d.store.tasks.update(id, { outcome: "accepted", earned: 1 });
  gas.settled({ taskId: id, jobId: "0", price: U(100), bond: 0n, credit: U(99), revenue: U(99), bondBack: 0n, reviewerFee: 0n, registryFee: 0n, bondFee: 0n });
  return client;
}

/** A hire of two parts of 50 USDG, the second of which is not delivered: accepted, funded and delivered. */
async function delivered() {
  const client = await knownClient();
  await pool.refresh();
  await d.desk.refreshJobFunds();
  const q = await d.quote({ product: "job", client: client.address, reviewer, amount: "100", title: "Seller scan", brief: "Profile the x402 sellers on Base, each with its source.", deadline: Math.floor(Date.now() / 1000) + 10 * 86_400, parts: [{ amount: "50", title: "One" }, { amount: "50", title: "Two, missing" }], subagents: true });
  const res = await d.post(`/v1/quotes/${q.quoteId}/accept`, { signature: await d.sign(client, q) });
  assert.ok(res.status < 300, await res.clone().text());
  const id = ((await res.json()) as { task: { id: string } }).task.id;
  const task = () => d.store.tasks.get(id)!;
  const job = () => jobs.get(task().job_id!)!;
  await move(client, DEEDS, U(100));
  job().held += U(100);
  for (let i = 0; i < 4 && task().state !== "delivered"; i++) await worker.tick();
  assert.equal(task().state, "delivered", task().error ?? "");
  const refund = (JSON.parse(task().deliverable!) as Deliverable).refund!;
  assert.deepEqual([refund.amount, refund.parts], [String(U(50)), [2]]);
  return {
    id, client, task, job, refund,
    /** The registry rules, shown from the next block on. */
    rule: async (how: keyof typeof RULINGS) => Object.assign(job(), { ended: how, from: (await d.w.reads.getBlockNumber()) + 1n }),
  };
}

/** Worker passes with blocks between them, so what landed is past any reorganisation. */
async function passes(n = 3) {
  for (let i = 0; i < n; i++) {
    await worker.tick();
    await chain().mine({ blocks: 80 });
  }
}
const rowOf = (taskId: string) => d.store.db.prepare("select state from part_refunds where task_id = ?").get(taskId) as { state: string };
const totals = (item: string, label?: string) => {
  const report = accountsOf({ config: d.config, store: d.store, books: d.books }).report({ from: 0, to: Math.floor(Date.now() / 1000) + 60, label: "test" }, {}, {});
  return (report.totals as { item: string; label: string | null; amount: string }[]).filter((l) => l.item === item && (label === undefined || l.label === label)).reduce((sum, l) => sum + U(Number(l.amount)), 0n);
};
/** What the agent holds of USDG, made to be exactly `units`. */
async function holding(units: bigint) {
  const held = await usdgOf(agentAccount.address);
  if (held > units) await move(agentAccount, minter.address, held - units);
  if (held < units) await mint(agentAccount.address, units - held);
}

before(async () => {
  d = await deskWorld({
    env: { SA_PRICE_JOB_MIN: "10", SA_PRICE_JOB_MAX: "100", SA_HIRE_MIN: "10", SA_HIRE_BOND_CAP: "10", SA_BOND_DAY: "1000", SA_CAPS: "[]", SA_BOND_POOL: "1", SA_SUBAGENTS: "8", SA_TASK_MODEL_CAP: "40", SA_TASK_MODEL_SHARE_BPS: "5000", SA_HIRE_MODEL_CAP: "100", SA_REPORT_READING: "0", SA_REPORT_EDIT: "0" },
    bondPool: { room: (...a) => pool.room(...a), networkFee: (u) => pool.networkFee(u), promised: (t) => pool.promised(t), fuel: (...a) => pool.fuel(...a), bonding: (...a) => pool.bonding(...a) },
  });
  await chain().setBalance({ address: minter.address, value: parseEther("1") });
  agentId = await d.addAgent("pool", agentAccount);
  await chain().setBalance({ address: agentAccount.address, value: 0n });
  d.jobs.set(agentId, registry as never);
  gas = gasBook(d.store.db);
  meterSends(gas.meter);
  journal = ledger(join(d.dataDir, "pool-journal.jsonl"));
  const chains = withDeeds();
  const agent = () => ({ id: BigInt(agentId), row: d.store.agents.get(agentId)!, account: agentAccount, shipped: { jobs: registry } }) as unknown as Agent;
  const reads = () => createPublicClient({ chain: d.chains.chain, transport: http(d.w.url) }) as PublicClient;
  pool = bondPool({
    config: { ...d.config, revenueWallet: d.revenue },
    settings: { bondMax: U(10), openBonds: 10, dayOut: U(1000), dayEth: parseEther("1"), headroom: U(30), swap: U(5), clientOpen: 10, firstWaiting: 5 },
    chains, store: d.store, books: d.books,
    agents: { get: () => agent(), all: () => [agent()], waiting: () => [], rotating: () => false },
    account: poolAccount, journal, policy: d.policy, gas,
    witness: witness([reads(), reads()], { chainId: d.chains.chain.id, token: USDG }),
    termsOf: (task) => termsOf(d.store.quotes.get(task.quote_id)!),
    needs: async () => [],
    desk: d.w.accounts.desk.address,
    now: () => Math.floor(Date.now() / 1000) + later,
  });
  worker = createWorker({ pause: null, config: d.config, chains, store: d.store, pool: { get: () => agent(), all: () => [agent()] }, books: d.books, policy: d.policy, enclave: d.enclave, driver: driver(), skills: () => ({ prompt: "", active: [] }), products: () => [], hooks: d.desk.hooks, seatGate: () => ({ left: () => 0n, stop: () => null, release: () => {} }), gas, bondPool: { ...pool, fuel: (agent, wei, what, options) => (fuels.push([what, options?.finishing]), pool.fuel(agent, wei, what, options)) } });
  await chain().setCode({ address: DEEDS, bytecode: WORK });
  await mint(poolAccount.address, U(100));
  await chain().setBalance({ address: poolAccount.address, value: parseEther("1") });
});
after(async () => {
  meterSends(null);
  await worker?.stop();
  journal?.close();
  d?.stop();
});

test("with the bond pool on, an accepted hire's refund waits for the report's release, leaves before the bond and pay go back to the pool, and only the pay less it is revenue", async () => {
  const hire = await delivered();
  const before = { client: await usdgOf(hire.client.address), pool: await usdgOf(poolAccount.address), revenue: totals("revenue"), toPool: totals("to_pool") };
  await hire.rule("accepted");
  await worker.tick();
  assert.equal(hire.task().released_at, null, "the acceptance is not deep enough to release the report");
  assert.deepEqual([await usdgOf(hire.client.address), await usdgOf(poolAccount.address)], [before.client, before.pool], "so nothing goes back, to the client or the pool");
  // With no ETH left, the gas for the refund comes from the pool as the gas to finish a job, which no day's limit holds back.
  await chain().setBalance({ address: agentAccount.address, value: 0n });

  await passes(4);
  assert.notEqual(hire.task().released_at, null);
  assert.equal(hire.task().state, "paid", hire.task().error ?? "");
  assert.equal((await usdgOf(hire.client.address)) - before.client, U(50), "the missing part's share came back");
  assert.equal((await usdgOf(poolAccount.address)) - before.pool, U(108.9) - U(50), "the pool has its bond back whole, and the pay less the refund");
  const book = d.books(agentId);
  const moves = book.payments((e) => e.scope === `task:${hire.id}` && (e.kind === "refund" || e.kind === "sweep"));
  assert.deepEqual(moves.map((e) => [e.kind, e.amount, e.status]), [["refund", String(U(50)), "settled"], ["sweep", String(U(58.9)), "settled"]], "the refund left first");
  const blockOf = async (tx: string | null) => (await d.w.reads.getTransactionReceipt({ hash: tx as Hash })).blockNumber;
  assert.ok((await blockOf(moves[0]!.tx)) < (await blockOf(moves[1]!.tx)));
  assert.deepEqual([totals("revenue") - before.revenue, totals("to_pool") - before.toPool, totals("refunded", "part_refund")], [U(48.9), U(10), U(50)], "revenue is the pay less the refund, and the bond only came back");
  assert.equal(gas.earnedBy(hire.client.address), U(99) + U(48.9), "what the hire earned, for the client's room for bonds, is net of the refund");
  assert.deepEqual(fuels.filter(([what]) => what.endsWith("back for failed parts")), [[`pay client ${hire.client.address} back for failed parts`, true]]);
});

test("the pool takes no surplus from an idle agent while a refund order is out, and takes it once the order is cancelled", async () => {
  const hire = await delivered();
  // Nobody ruled, and the desk settles the job at its default split; the order is still out until the desk cancels it.
  await hire.rule("silence");
  for (let i = 0; i < 4 && hire.task().state !== "refunded"; i++) {
    await worker.tick();
    await chain().mine({ blocks: 2 });
  }
  assert.equal(hire.task().state, "refunded", hire.task().error ?? "");
  // What came back of the bond, and pay from elsewhere: surplus above the agent's floor, as idle as an agent gets.
  await mint(agentAccount.address, U(20));
  if (rowOf(hire.id).state !== "open") assert.fail("the order was cancelled before the pool's pass");
  const held = await usdgOf(agentAccount.address);
  later += 3_600;
  await pool.pass();
  assert.equal(await usdgOf(agentAccount.address), held, "nothing is taken while the order is out");

  await passes(3);
  assert.equal(rowOf(hire.id).state, "void", "the desk cancelled the order");
  later += 3_600;
  await pool.pass();
  assert.ok((await usdgOf(agentAccount.address)) < held, "and then the surplus goes back to the pool");
});

test("a bond the pool takes back from an agent with a refund order out leaves the order's amount in its wallet", async () => {
  // A hire the agent delivered, its order out while the reviewer reads it.
  const out = await delivered();
  // Another that ended in silence, whose bond the pool takes back while the agent works on.
  const ended = await delivered();
  await ended.rule("silence");
  for (let i = 0; i < 4 && ended.task().state !== "refunded"; i++) await worker.tick();
  assert.equal(ended.task().state, "refunded", ended.task().error ?? "");
  await passes(3);
  assert.deepEqual([rowOf(ended.id).state, rowOf(out.id).state], ["void", "open"], "the ended hire's order is cancelled, the delivered one's is out");
  const due = gas.settlement(ended.id)!;
  const back = due.bondBack + due.revenue;
  assert.ok(back > 0n);
  // Long enough after the delivered hire's bond went in that the pool no longer counts that bond as on its way. The agent
  // holds the bond that came back and 45 USDG more: less than that and the open order together.
  await d.travel(200);
  await holding(back + U(45));
  await pool.pass();
  const left = await usdgOf(agentAccount.address);
  assert.ok(left >= U(50), `the order's 50 USDG stays: the agent holds ${formatUnits(left, 6)} USDG`);
  const [taken] = d.books(agentId).payments((e) => e.kind === "return" && e.scope === `task:${ended.id}`);
  assert.equal(taken?.status, "settled", "and the rest of the bond went back");
  assert.ok(BigInt(taken!.amount) < back);
});

test("an order its holder sent while the desk was down, on a job that owed none, is booked as the pool's loss and comes off the client's room for bonds", async () => {
  const hire = await delivered();
  await hire.rule("silence");
  // The desk is down from here to past the order's date. Its agent's wallet holds the pool's float.
  await holding(U(60));
  const { order } = hire.refund as Refund;
  await d.travel(order.validAfter - Math.floor(Date.now() / 1000) + 60);
  const sent = await writer(hire.client).writeContract({ address: USDG, abi: REFUND_ABI, functionName: "transferWithAuthorization", args: payArgs(order) });
  await landed(sent);
  const lostBefore = U(Number(pool.status().lostThisWeek));
  const madeGood = totals("made_good");
  const room = gas.earnedBy(hire.client.address);
  await passes(4);
  assert.equal(hire.task().state, "refunded", hire.task().error ?? "");
  assert.equal(rowOf(hire.id).state, "taken");
  const due = gas.settlement(hire.id)!;
  const bondLost = hire.job().bond - due.bondBack;
  assert.equal(U(Number(pool.status().lostThisWeek)) - lostBefore, bondLost + U(50), "the order and the bond's fee are the pool's loss");
  assert.equal(totals("made_good") - madeGood >= U(50), true, "and the books count the order as made good");
  assert.equal(room - gas.earnedBy(hire.client.address), U(50), "and it comes off what the client's paid hires earned, its room for bonds");
  assert.equal(pool.bonding(hire.client.address, U(10)).earned, room - U(50));
});
