import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createPublicClient, createTestClient, createWalletClient, custom, decodeFunctionData, encodeAbiParameters, encodeFunctionResult, erc20Abi, formatUnits, http, parseAbi, parseEventLogs, zeroAddress, type Address, type Hash, type Hex, type PrivateKeyAccount, type PublicClient, type TransactionReceipt } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import type { BetaMessage } from "@anthropic-ai/sdk/resources/beta/messages/messages";
import { COUNCIL, COUNCIL_MIN_FEE } from "@shippedcalls/sdk";
import { accountsOf, CSV_COLUMNS, gasBook, periodOf, pricesOf, type GasBook, type Period } from "../src/accounts.ts";
import type { Agent } from "../src/agents.ts";
import { DEEDS, meterSends, queued, USDG, type Chains } from "../src/chain.ts";
import { spending } from "../src/gas.ts";
import { loopDriver, type MessagesApi } from "../src/model.ts";
import { opsMain } from "../src/operator.ts";
import { bondRule, policyOf } from "../src/policy.ts";
import { createWorker, type Worker } from "../src/worker.ts";
import { deskWorld, until, type DeskWorld } from "./desk-world.ts";
import { usdg3009Abi } from "./fixtures/usdg3009.ts";

const deedAbi = parseAbi([
  "struct Terms { string title; string milestone; address project; uint8 projectKind; address asset; uint64 deadline; address verifier; address backupVerifier; address appealPanel; address check; bytes checkData; address refundTo; uint16 defaultRemainderBps; uint16 refundCapBps; bool allowPartial; uint32 verifierGrace; uint32 backupGrace; uint32 appealWindow; uint32 panelWindow; uint128 appealBond; uint128 verifierFee; address[] refundExcluded; }",
  "struct Deed { address creator; uint8 status; uint8 ruling; uint16 remainderBps; uint16 feeBps; bool overturned; uint64 createdAt; uint64 ruledAt; uint64 appealedAt; uint64 settledAt; uint64 checkMetAt; uint64 windowEnd; address ruledBy; address appellant; uint256 balance; Terms terms; }",
  "function getDeed(uint256 deedId) view returns (Deed)",
]);
const FEE_BPS = 100;
const fresh = () => privateKeyToAccount(generatePrivateKey());
const now = () => Math.floor(Date.now() / 1000);
const units = (amount: string) => BigInt(Math.round(Number(amount) * 1e6));

/** The model, scripted per brief, reporting the usage a real turn of 2,000 tokens in and 500 out would. */
function meteredDriver(script: (prompt: string) => { tool: string; input: unknown }[]) {
  const api: MessagesApi = {
    stream(params) {
      const first = params.messages[0];
      const steps = script(typeof first?.content === "string" ? first.content : "");
      const turn = params.messages.filter((m) => m.role === "assistant").length;
      const step = steps[turn];
      const content = step ? [{ type: "tool_use", id: `toolu_metered_${turn}`, name: step.tool, input: step.input }] : [{ type: "text", text: "Done.", citations: null }];
      const usage = { input_tokens: 2_000, output_tokens: 500, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, cache_creation: null, server_tool_use: null, iterations: null };
      const message = { id: `msg_metered_${turn}`, type: "message", role: "assistant", model: "claude-opus-5-5", content, stop_reason: step ? "tool_use" : "end_turn", stop_sequence: null, stop_details: null, container: null, context_management: null, diagnostics: null, usage } as unknown as BetaMessage;
      return { finalMessage: async () => message };
    },
  };
  return { run: loopDriver(api, { model: "claude-opus-5-5", effort: "high", maxTokens: 64_000, compactAt: 150_000 }).run };
}

let d: DeskWorld;
let gas: GasBook;
let worker: Worker;
let startBlock: bigint;
let start: number;
const agentA = queued(fresh());
const seatB = queued(fresh());
const minter = fresh();
const shop = fresh().address;
const reviewer = fresh().address;
let poolId: string;
let float: bigint;
let seatId: string;
type Job = { price: bigint; bond: bigint; deadline: number; reviewerFee: bigint; verifier: Address; funded: boolean; bonded: boolean; evidenced: boolean; collected: boolean };
const jobs = new Map<string, Job>();
const ids = { job: "", council: "", run: "", refunded: "", seat: "" };
const clients: Record<string, PrivateKeyAccount> = {};

const mint = async (to: Address, amount: bigint) => {
  const hash = await createWalletClient({ account: minter, chain: d.chains.chain, transport: http(d.w.url) }).writeContract({ address: USDG, abi: usdg3009Abi, functionName: "mint", args: [to, amount] });
  await d.w.reads.waitForTransactionReceipt({ hash });
};
const clientWith = async (amount: bigint) => {
  const account = fresh();
  await createTestClient({ mode: "anvil", chain: d.chains.chain, transport: http(d.w.url) }).setBalance({ address: account.address, value: 10n ** 17n });
  await mint(account.address, amount);
  return account;
};
const usdgOf = (address: Address) => d.w.reads.readContract({ address: USDG, abi: erc20Abi, functionName: "balanceOf", args: [address] });
const pay = async (client: PrivateKeyAccount, body: Record<string, unknown>) => {
  const q = await d.quote({ client: client.address, ...body });
  const res = await d.payer(client)(`http://desk.test/v1/quotes/${q.quoteId}/pay`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ signature: await d.sign(client, q) }) });
  const { task } = (await res.json()) as { task: { id: string } };
  // The payment's settlement and the task's opening go on after the answer; the desk says when they are done.
  await d.desk.idle();
  assert.equal(d.store.tasks.get(task.id)?.state, "working", `the ${String(body.product)} started`);
  return task.id;
};
const moved = (taskId: string, state: string) =>
  until(async () => {
    await d.holdings.tick();
    await d.till.push();
    return d.till.forTask(taskId).at(-1)?.state === state;
  }, `the till's payment for ${taskId} to be ${state}`);

/**
 * What Shipped's job registry credits the worker of an accepted job, as its `_settle` does: a reviewer's fee off the
 * whole job, at most a tenth of it, then Shipped's fee off what is left.
 */
const creditOf = (j: Job) => {
  const total = j.price + j.bond;
  const net = total - (j.reviewerFee < total / 10n ? j.reviewerFee : total / 10n);
  return net - (net * BigInt(FEE_BPS)) / 10_000n;
};

/**
 * Shipped's registry as the agent meets it, on a plain anvil: the bond and the client's money really move to the job
 * registry's address, the agent's evidence is a transaction of its own, and the payout is a transfer from that address.
 */
function shippedJobs() {
  const asAgent = createWalletClient({ account: agentA, chain: d.chains.chain, transport: http(d.w.url) });
  const owed = () => [...jobs.values()].filter((j) => j.evidenced && !j.collected).reduce((sum, j) => sum + creditOf(j), 0n);
  return {
    open: async (input: { amount: bigint; workerBond: bigint; deadline: number; reviewer: Address | "council"; reviewerFee: bigint }) => {
      const id = String(7 + jobs.size);
      jobs.set(id, { price: input.amount, bond: input.workerBond, deadline: input.deadline, reviewerFee: input.reviewerFee, verifier: input.reviewer === "council" ? COUNCIL : input.reviewer, funded: false, bonded: false, evidenced: false, collected: false });
      return { id, tx: { hash: `0x${id.padStart(64, "0")}` } };
    },
    get: async (id: string) => {
      const j = jobs.get(id)!;
      return { id, state: j.evidenced ? "paid" : j.funded ? (j.bonded ? "in_progress" : "awaiting_bond") : "awaiting_funds", funded: j.funded && j.bonded, escrow: ((j.funded ? j.price : 0n) + (j.bonded ? j.bond : 0n)).toString(), deadline: j.deadline };
    },
    postBond: async (id: string) => {
      const j = jobs.get(id)!;
      const hash = await asAgent.writeContract({ address: USDG, abi: erc20Abi, functionName: "transfer", args: [DEEDS, j.bond] });
      await d.w.reads.waitForTransactionReceipt({ hash });
      j.bonded = true;
      return { id, amount: j.bond.toString(), tx: { hash } };
    },
    evidence: async (id: string, uri: string, hash: Hash) => {
      const tx = await asAgent.sendTransaction({ to: DEEDS, data: encodeAbiParameters([{ type: "string" }, { type: "bytes32" }], [uri, hash]) });
      await d.w.reads.waitForTransactionReceipt({ hash: tx });
      jobs.get(id)!.evidenced = true;
      return { tx: { hash: tx } };
    },
    owed: async () => owed().toString(),
    collect: async () => {
      const amount = owed();
      const test = createTestClient({ mode: "anvil", chain: d.chains.chain, transport: http(d.w.url) });
      await test.impersonateAccount({ address: DEEDS });
      await test.setBalance({ address: DEEDS, value: 10n ** 18n });
      const hash = await createWalletClient({ account: DEEDS, chain: d.chains.chain, transport: http(d.w.url) }).writeContract({ address: USDG, abi: erc20Abi, functionName: "transfer", args: [agentA.address, amount] });
      await d.w.reads.waitForTransactionReceipt({ hash });
      await test.stopImpersonatingAccount({ address: DEEDS });
      for (const j of jobs.values()) if (j.evidenced) j.collected = true;
      return { tx: { hash } };
    },
  };
}

/** The desk's chain with `getDeed` answered as Shipped's registry would for each accepted job, ruled by its reviewer. */
function withDeeds(): Chains {
  const inner = http(d.w.url)({ chain: d.chains.chain, retryCount: 0 });
  const transport = custom({
    async request({ method, params }: { method: string; params?: unknown }) {
      const [call] = (params ?? []) as [{ to?: string; data?: Hex } | undefined];
      if (method === "eth_call" && call?.to?.toLowerCase() === DEEDS.toLowerCase()) {
        const { args } = decodeFunctionData({ abi: deedAbi, data: call.data! });
        const j = jobs.get(String(args[0]))!;
        const terms = { title: "", milestone: "", project: zeroAddress, projectKind: 0, asset: USDG, deadline: 0n, verifier: j.verifier, backupVerifier: zeroAddress, appealPanel: zeroAddress, check: zeroAddress, checkData: "0x", refundTo: zeroAddress, defaultRemainderBps: 0, refundCapBps: 0, allowPartial: false, verifierGrace: 0, backupGrace: 0, appealWindow: 0, panelWindow: 0, appealBond: 0n, verifierFee: j.reviewerFee, refundExcluded: [] } as const;
        return encodeFunctionResult({ abi: deedAbi, functionName: "getDeed", result: { creator: agentA.address, status: 2, ruling: 1, remainderBps: 10_000, feeBps: FEE_BPS, overturned: false, createdAt: 0n, ruledAt: 0n, appealedAt: 0n, settledAt: 0n, checkMetAt: 0n, windowEnd: 0n, ruledBy: j.verifier, appellant: zeroAddress, balance: j.price + j.bond, terms } });
      }
      return inner.request({ method, params } as never);
    },
  });
  return { ...d.chains, reads: createPublicClient({ chain: d.chains.chain, transport, pollingInterval: 50 }) as PublicClient };
}

/** A job through the desk: engagement, bond, the client's funding, the run, evidence, the payout and the sweep. */
async function hireJob(reviewing: Address | "council") {
  const client = await clientWith(20_000_000n);
  const q = await d.quote({ product: "job", client: client.address, title: "Market scan", brief: "Find the five largest x402 sellers on Base and list them with sources.", amount: "4", deadline: now() + 2 * 86_400, reviewer: reviewing });
  const accepted = (await (await d.post(`/v1/quotes/${q.quoteId}/accept`, { signature: await d.sign(client, q) })).json()) as { task: { id: string } };
  const task = d.store.tasks.get(accepted.task.id)!;
  assert.equal(task.state, "awaiting_funds");
  const funding = await createWalletClient({ account: client, chain: d.chains.chain, transport: http(d.w.url) }).writeContract({ address: USDG, abi: erc20Abi, functionName: "transfer", args: [DEEDS, jobs.get(task.job_id!)!.price] });
  await d.w.reads.waitForTransactionReceipt({ hash: funding });
  jobs.get(task.job_id!)!.funded = true;
  await worker.tick();
  assert.equal(d.store.tasks.get(task.id)!.state, "paid");
  return task.id;
}

before(async () => {
  d = await deskWorld({ env: { SA_SEAT_RELEASE_EVERY: "3600" } });
  const test = createTestClient({ mode: "anvil", chain: d.chains.chain, transport: http(d.w.url) });
  await test.setBalance({ address: minter.address, value: 10n ** 18n });
  poolId = await d.addAgent("pool", agentA);
  seatId = await d.addAgent("seat", seatB);
  await mint(agentA.address, 30_000_000n);
  d.jobs.set(poolId, shippedJobs() as never);
  const agentOf = (id: string) => ({ id: BigInt(id), row: d.store.agents.get(id)!, account: id === poolId ? agentA : seatB, shipped: { jobs: d.jobs.get(id) } }) as unknown as Agent;
  gas = gasBook(d.store.db);
  meterSends(gas.meter);
  startBlock = await d.w.reads.getBlockNumber();
  start = now();
  const script = (prompt: string) =>
    prompt.includes("This is a commissioned run")
      ? [
          { tool: "pay_transfer", input: { to: shop, amount: "1.5", asset: "USDG", purpose: "The paid tier the docs point new customers to" } },
          { tool: "deliver", input: { summary: "Signed up and made the first paid call.", body: "# Steps\n\nEvery step, with what it cost.", stuck: [] } },
        ]
      : [{ tool: "deliver", input: { summary: "The scan is done, with sources.", body: "# Scan\n\nThe five sellers, with sources.", stuck: [] } }];
  worker = createWorker({ config: d.config, chains: withDeeds(), store: d.store, pool: { get: (id) => agentOf(String(id)), all: () => [agentOf(poolId), agentOf(seatId)] }, books: d.books, policy: policyOf(d.config.caps, [], { bond: bondRule(d.config) }), enclave: d.enclave, driver: meteredDriver(script), skills: () => ({ prompt: "", active: [] }), products: () => [], hooks: d.desk.hooks, seatGate: () => ({ left: () => 0n, stop: () => null, release: () => {} }), gas });

  // Two jobs, one reviewed by a wallet and one by Shipped's council, whose fee the registry pays out of the job.
  float = await usdgOf(agentA.address);
  ids.job = await hireJob(reviewer);
  ids.council = await hireJob("council");
  assert.equal(await usdgOf(agentA.address), float, "the agent's float is whole again once both jobs are swept");

  // A run the agent pays for something during, delivered and released to revenue.
  clients.run = await clientWith(5_000_000n);
  ids.run = await pay(clients.run, { product: "run", docsUrl: "https://docs.example.com/start", brief: "Sign up and make a first paid call using only the public docs." });
  await worker.tick();
  await moved(ids.run, "released");

  // A run that fails before any work and is refunded.
  clients.refunded = await clientWith(5_000_000n);
  ids.refunded = await pay(clients.refunded, { product: "run", docsUrl: "https://docs.example.com/start", brief: "Sign up and make a first paid call using only the public docs." });
  await d.desk.fail(ids.refunded, "The product's docs are down.");
  await moved(ids.refunded, "refunded");

  // A seat month, three days of it used, then ended: the used part to revenue, the rest back.
  clients.seat = await clientWith(5_000_000n);
  ids.seat = await pay(clients.seat, { product: "seat", brief: "Answer our partner inbox and keep notes on every thread." });
  await d.travel(3 * 86_400);
  await until(async () => {
    await d.holdings.tick();
    await d.till.push();
    return BigInt(d.till.forTask(ids.seat)[0]!.released) > 0n;
  }, "part of the seat's fee to move to revenue");
  await d.holdings.end(seatId, { reason: "The client asked to stop.", grace: true });
  await moved(ids.seat, "split");

  // A minute later the operator reads the accounts: receipts nobody waited on through the queue are read then.
  await d.travel(60);
  await gas.reconcile(d.chains);
});

after(() => {
  meterSends(null);
  d?.stop();
});

/** Every transaction the desk and its agents sent since the meter was set, with what it cost, from the blocks. */
async function sentOnChain() {
  const ours = new Set([d.w.accounts.desk.address, agentA.address, seatB.address].map((a) => a.toLowerCase()));
  const head = await d.w.reads.getBlockNumber();
  const sent = new Map<string, TransactionReceipt>();
  for (let n = startBlock + 1n; n <= head; n++) {
    const block = await d.w.reads.getBlock({ blockNumber: n, includeTransactions: true });
    for (const tx of block.transactions) if (ours.has(tx.from.toLowerCase())) sent.set(tx.hash, await d.w.reads.getTransactionReceipt({ hash: tx.hash }));
  }
  return sent;
}

/** USDG Transfer logs since the meter was set. */
async function transfers() {
  const logs = await d.w.reads.getLogs({ address: USDG, fromBlock: startBlock + 1n, toBlock: "latest" });
  return parseEventLogs({ abi: erc20Abi, eventName: "Transfer", logs }).map((l) => ({ from: l.args.from, to: l.args.to, value: l.args.value }));
}

type Line = { item: string; label: string | null; product?: Product | null; chainId: number | null; symbol: string; amount: string };
type Product = "job" | "run" | "seat";
const sum = (lines: Line[], item: string) => lines.filter((l) => l.item === item).reduce((total, l) => total + parse(l), 0n);
const decimalsOf = (l: Line) => (l.symbol === "ETH" ? 18 : l.symbol === "USD" ? 9 : 6);
const parse = (l: Line) => {
  const [whole, frac = ""] = l.amount.replace("-", "").split(".");
  const value = BigInt(whole!) * 10n ** BigInt(decimalsOf(l)) + BigInt((frac + "0".repeat(decimalsOf(l))).slice(0, decimalsOf(l)) || "0");
  return l.amount.startsWith("-") ? -value : value;
};

test("every figure of a desk that ran a job, a run, a refunded run and a seat month reconciles with the chain and the ledger", async () => {
  const accounts = accountsOf({ config: d.config, store: d.store, books: d.books });
  const period: Period = { from: start - 60, to: now() + 60, label: "test" };
  const report = accounts.report(period, {}, { prices: pricesOf("ETH=3000,USDG=1") });
  const t = report.totals as Line[];
  const chain = await sentOnChain();
  const moves = await transfers();
  const till = d.tillAddress;
  const terms = JSON.parse(d.store.quotes.get(d.store.tasks.get(ids.job)!.quote_id)!.terms) as { price: { amount: string }; review: { workerBond: string } };
  const price = BigInt(terms.price.amount);
  const bond = BigInt(terms.review.workerBond);
  const fee = (units: bigint) => (units * BigInt(FEE_BPS)) / 10_000n;
  // The registry pays each accepted job its price and bond, less the reviewer's fee and then Shipped's fee on the rest;
  // the agent keeps the bond and sweeps the remainder, so the fees are the job's and none comes out of the float.
  const walletJob = { credit: price + bond - fee(price + bond), revenue: price - fee(price + bond) };
  const councilJob = { credit: price + bond - COUNCIL_MIN_FEE - fee(price + bond - COUNCIL_MIN_FEE), revenue: price - COUNCIL_MIN_FEE - fee(price + bond - COUNCIL_MIN_FEE) };
  const seat = d.till.forTask(ids.seat)[0]!;

  // Gas: every transaction from the desk's and the agents' wallets, at what its receipt says it cost; nothing else.
  const rows = d.store.db.prepare("select * from gas where state = 'mined'").all() as { tx: string; fee: string; purpose: string; task_id: string | null }[];
  assert.deepEqual(rows.map((r) => r.tx).sort(), [...chain.keys()].map((h) => h.toLowerCase()).sort(), "one booked row per transaction sent, the one that landed");
  for (const r of rows) {
    const receipt = chain.get(r.tx as Hash) ?? [...chain.values()].find((x) => x.transactionHash.toLowerCase() === r.tx)!;
    assert.equal(BigInt(r.fee), receipt.gasUsed * receipt.effectiveGasPrice, `the fee of ${r.tx} is its receipt's`);
  }
  assert.equal(rows.filter((r) => r.purpose === "other").length, 0, "every send is booked for what it was for");
  assert.equal(report.pendingGas, 0);
  const gasOnChain = [...chain.values()].reduce((total, r) => total + r.gasUsed * r.effectiveGasPrice, 0n);
  assert.equal(sum(t, "gas"), gasOnChain);
  assert.deepEqual(report.overhead, [], "nothing in this period belongs to no task");

  const task = (id: string) => report.tasks.find((x) => x.taskId === id)!;
  const purposes = (id: string) => [...new Set((task(id).lines as Line[]).filter((l) => l.item === "gas").map((l) => l.label))].sort();
  assert.deepEqual(purposes(ids.job), ["engagement", "evidence", "job", "sweep"]);
  assert.deepEqual(purposes(ids.council), ["engagement", "evidence", "job", "sweep"]);
  assert.deepEqual(purposes(ids.run), ["engagement", "payment", "till"]);
  assert.deepEqual(purposes(ids.refunded), ["engagement", "till"]);
  assert.deepEqual(purposes(ids.seat), ["engagement", "till"]);

  // Money in and out of the till, read from the token's transfers.
  const into = (to: Address) => moves.filter((m) => m.to === to).reduce((s, m) => s + m.value, 0n);
  const outOf = (from: Address, to?: Address) => moves.filter((m) => m.from === from && (!to || m.to === to)).reduce((s, m) => s + m.value, 0n);
  assert.equal(sum(t, "taken"), into(till));
  assert.equal(sum(t, "taken"), units("2") * 2n + units("3"));
  assert.deepEqual(t.filter((l) => l.item === "taken").map((l) => [l.product, l.amount]), [["run", "4"], ["seat", "3"]]);
  assert.equal(sum(t, "refunded"), outOf(till) - outOf(till, d.revenue));
  assert.equal(sum(t, "refunded"), units("2") + BigInt(seat.refunded));
  assert.equal(await usdgOf(till), 0n, "the till holds nothing once every payment moved");

  // Revenue: what reached the revenue wallet, each job's net of every fee the registry took.
  assert.equal(sum(t, "revenue"), await usdgOf(d.revenue));
  assert.deepEqual(t.filter((l) => l.item === "revenue").map((l) => [l.product, parse(l)]), [["job", walletJob.revenue + councilJob.revenue], ["run", units("2")], ["seat", BigInt(seat.released)]]);
  const fees = (id: string) => Object.fromEntries((task(id).lines as Line[]).filter((l) => ["revenue", "registry_fee", "bond_fee", "reviewer_fee"].includes(l.item)).map((l) => [l.item, parse(l)]));
  assert.deepEqual(fees(ids.job), { revenue: walletJob.revenue, registry_fee: fee(price), bond_fee: fee(bond) }, "a wallet reviewer that asks no fee costs nothing");
  assert.deepEqual(fees(ids.council), { revenue: councilJob.revenue, registry_fee: fee(price + bond - COUNCIL_MIN_FEE) - fee(bond), bond_fee: fee(bond), reviewer_fee: COUNCIL_MIN_FEE }, "the council's fee is the job's own line");
  for (const id of [ids.job, ids.council]) assert.equal(Object.values(fees(id)).reduce((a, b) => a + b, 0n), price, "revenue and the registry's fees make up the job's price");
  assert.ok(BigInt(seat.released) > 0n && BigInt(seat.refunded) > 0n && BigInt(seat.released) + BigInt(seat.refunded) === units("3"));

  // The agent's spending and the job's bond, from its ledger and the chain.
  assert.deepEqual(t.filter((l) => l.item === "spend").map((l) => [l.label, l.amount]), [["earned", "1.5"]]);
  assert.equal(await usdgOf(shop), units("1.5"));
  assert.equal(sum(t, "spend_open"), 0n);
  assert.equal(sum(t, "bond_locked"), 2n * bond);
  assert.equal(outOf(agentA.address, DEEDS), 2n * bond, "both bonds moved to the registry");
  assert.equal(sum(t, "bond_returned"), 2n * bond);
  assert.equal(sum(t, "bond_lost"), 0n);
  assert.equal(sum(t, "collected"), outOf(DEEDS, agentA.address));
  assert.equal(outOf(DEEDS, agentA.address), walletJob.credit + councilJob.credit);
  const ledger = d.books(poolId).payments();
  assert.deepEqual(ledger.map((e) => [e.kind, e.status, e.amount]), [
    ["bond", "settled", bond.toString()], ["float", "settled", walletJob.credit.toString()], ["sweep", "settled", walletJob.revenue.toString()],
    ["bond", "settled", bond.toString()], ["float", "settled", councilJob.credit.toString()], ["sweep", "settled", councilJob.revenue.toString()],
    ["payment", "settled", units("1.5").toString()],
  ]);

  // Model cost: what the metered turns of the run and both jobs cost, in dollars.
  const nanos = (d.store.db.prepare("select coalesce(sum(cost_nanos), 0) as n from run_usage").get() as { n: number }).n;
  assert.ok(nanos > 0);
  assert.equal(sum(t, "model"), BigInt(nanos));
  assert.equal([ids.run, ids.job, ids.council].reduce((total, id) => total + sum(task(id).lines as Line[], "model"), 0n), BigInt(nanos));

  // The margin, per asset and never across them, and in dollars only at the prices given.
  const margin = report.margin as Line[];
  assert.deepEqual(margin.map((l) => l.symbol), ["USD", "ETH", "USDG"]);
  const usdgMargin = sum(t, "revenue") - sum(t, "spend") - sum(t, "bond_lost");
  assert.equal(parse(margin.find((l) => l.symbol === "USDG")!), usdgMargin);
  assert.equal(parse(margin.find((l) => l.symbol === "ETH")!), -gasOnChain);
  assert.equal(parse(margin.find((l) => l.symbol === "USD")!), -BigInt(nanos));
  const dollars = usdgMargin * 10n ** 12n - gasOnChain * 3000n - BigInt(nanos) * 10n ** 9n;
  assert.equal(report.converted?.usd, formatUnits(dollars, 18));
  assert.deepEqual(accounts.report(period, {}, { prices: pricesOf("USDG=1") }).converted, { usd: null, missing: ["ETH"] }, "no dollar figure without a price for every asset");
  assert.equal(accounts.report(period).converted, null);

  assert.deepEqual((task(ids.refunded).margin as Line[]).map((l) => l.symbol), ["ETH"], "a refunded run earned nothing and cost its gas");
  const runs = accounts.report(period, { product: "run" });
  assert.deepEqual(runs.tasks.map((x) => x.taskId).sort(), [ids.run, ids.refunded].sort());
  assert.equal(sum(runs.totals as Line[], "revenue"), units("2"));
  const seats = accounts.report(period, { agent: seatId });
  assert.deepEqual(seats.tasks.map((x) => x.taskId), [ids.seat]);
  const one = accounts.report({ from: 0, to: 1, label: "ignored" }, { task: ids.job });
  assert.equal(one.period.label, "all time");
  assert.deepEqual(one.tasks.map((x) => x.taskId), [ids.job]);
  assert.equal(task(ids.job).price, "4");

  // The months the test ran across add up to the whole of it.
  const months = new Set([start, now()].map((at) => new Date(at * 1000).toISOString().slice(0, 7)));
  const byMonth = [...months].flatMap((month) => accounts.report(periodOf({ month })).totals as Line[]);
  for (const item of ["taken", "refunded", "revenue", "registry_fee", "bond_fee", "reviewer_fee", "gas", "model", "spend", "bond_locked", "bond_returned", "collected"]) assert.equal(sum(byMonth, item), sum(t, item), `${item} over the months is ${item} over the whole`);

  // The CSV export: stable columns, one row per task and figure, the same amounts.
  const { text, rows: count } = accounts.csv(period);
  const [header, ...body] = text.trimEnd().split("\n");
  assert.equal(header, CSV_COLUMNS.join(","));
  assert.equal(body.length, count);
  const cells = body.map((line) => Object.fromEntries(line.split(",").map((value, i) => [CSV_COLUMNS[i], value])));
  for (const x of report.tasks) {
    for (const l of x.lines as Line[]) {
      const row = cells.find((c) => c.task_id === x.taskId && c.item === l.item && c.label === (l.label ?? "") && c.symbol === l.symbol);
      assert.equal(row?.amount, l.amount, `${x.taskId} ${l.item} ${l.label ?? ""}`);
    }
  }
  assert.ok(cells.every((c) => c.period_from === new Date(period.from * 1000).toISOString().replace(".000Z", "Z")));
});

test("ops accounts reads a period over the route and writes the export as CSV or JSON", async () => {
  const month = new Date(start * 1000).toISOString().slice(0, 7);
  const path = `/v1/ops/accounts?month=${month}&product=run&prices=ETH%3D3000%2CUSDG%3D1`;
  const res = await d.request(path, { headers: await d.opsHeaders("GET", path) });
  assert.equal(res.status, 200);
  const body = (await res.json()) as { period: { label: string }; revenue: { usdg: string }; till: { usdg: string }; tasks: { taskId: string }[]; converted: { usd: string | null } };
  assert.equal(body.period.label, month);
  assert.equal(body.revenue.usdg, formatUnits(await usdgOf(d.revenue), 6));
  assert.equal(body.till.usdg, "0");
  assert.deepEqual(body.tasks.map((x) => x.taskId).sort(), [ids.run, ids.refunded].sort());
  assert.match(body.converted.usd!, /^-?\d+(\.\d+)?$/);
  const bad = `/v1/ops/accounts?month=2026-13`;
  const refused = await d.request(bad, { headers: await d.opsHeaders("GET", bad) });
  assert.equal(refused.status, 400);
  assert.match(((await refused.json()) as { detail: string }).detail, /month is a UTC month such as 2026-11\./);

  const out: string[] = [];
  const cli = (args: string[]) => opsMain(["accounts", ...args], { env: { SA_OPERATOR_KEY: d.operatorKey, SHIPPED_AGENTS_URL: "http://desk.test" }, fetcher: d.fetcher(), out: (line) => out.push(line), err: (line) => out.push(line) });
  const csv = `${d.dataDir}/accounts.csv`;
  assert.equal(await cli(["--from", String(start - 60), "--csv", csv]), 0);
  const written = readFileSync(csv, "utf8");
  assert.equal(written.split("\n")[0], CSV_COLUMNS.join(","));
  assert.equal(out.at(-1), `Wrote ${written.trimEnd().split("\n").length - 1} rows of accounts to ${csv}.`);
  const json = `${d.dataDir}/accounts.json`;
  assert.equal(await cli(["--from", String(start - 60), "--agent", seatId, "--json", json]), 0);
  assert.deepEqual((JSON.parse(readFileSync(json, "utf8")) as { tasks: { taskId: string }[] }).tasks.map((x) => x.taskId), [ids.seat]);
  assert.equal(out.at(-1), `Wrote the accounts of 1 task to ${json}.`);
  assert.equal(await cli(["--csv", csv, "--json", json]), 2, "one export at a time");
});

test("of the versions sent at one nonce only the one that landed costs gas, and a nonce taken by another send costs nothing", async () => {
  let clock = 1_000;
  const book = gasBook(d.store.db, { clock: () => clock });
  const wallet = fresh().address;
  const hash = (n: number) => `0x${n.toString(16).padStart(64, "0")}` as Hash;
  spending({ purpose: "payment", taskId: "t1", agentId: "1" }, () => book.meter.signed({ hash: hash(1), chainId: 31337, wallet, nonce: 4 }));
  book.meter.signed({ hash: hash(2), chainId: 31337, wallet, nonce: 4 });
  book.meter.repriced(31337, hash(2), hash(1));
  spending({ purpose: "sweep", taskId: "t1", agentId: "1" }, () => book.meter.signed({ hash: hash(3), chainId: 31337, wallet, nonce: 5 }));
  book.meter.signed({ hash: hash(4), chainId: 31337, wallet, nonce: 6 });
  const receipt = (h: Hash, status: "success" | "reverted" = "success") => ({ transactionHash: h, gasUsed: 21_000n, effectiveGasPrice: 2_000_000_000n, blockNumber: 9n, status, l1Fee: "0x64" }) as unknown as TransactionReceipt;
  book.meter.landed(31337, receipt(hash(2)));
  const state = () => Object.fromEntries((d.store.db.prepare("select tx, state, fee, reverted from gas where wallet = ?").all(wallet.toLowerCase()) as { tx: string; state: string; fee: string | null; reverted: number }[]).map((r) => [r.tx, [r.state, r.fee, r.reverted]]));
  assert.deepEqual(state()[hash(1)], ["replaced", null, 0]);
  assert.deepEqual({ ...d.store.db.prepare("select purpose, task_id, agent_id from gas where tx = ?").get(hash(2)) }, { purpose: "payment", task_id: "t1", agent_id: "1" }, "a repriced version is booked for what the one it replaced was sent for");
  assert.equal((d.store.db.prepare("select purpose from gas where tx = ?").get(hash(4)) as { purpose: string }).purpose, "other", "a send outside any purpose is booked as other");
  assert.deepEqual(state()[hash(2)], ["mined", (21_000n * 2_000_000_000n + 100n).toString(), 0], "the L1 fee a rollup's receipt states is part of the cost");

  const reads = {
    getTransactionCount: async () => 7,
    getTransactionReceipt: async ({ hash: h }: { hash: Hash }) => {
      if (h === hash(4)) return receipt(h, "reverted");
      const { TransactionReceiptNotFoundError } = await import("viem");
      throw new TransactionReceiptNotFoundError({ hash: h });
    },
  } as unknown as PublicClient;
  clock += 60;
  await book.reconcile({ chain: { id: 31337 }, urls: [], reads, writer: () => null } as unknown as Chains);
  assert.deepEqual(state()[hash(3)], ["dropped", null, 0], "its nonce went to a send never booked here, so it will never land");
  assert.deepEqual(state()[hash(4)], ["mined", (21_000n * 2_000_000_000n + 100n).toString(), 1], "a reverted transaction still cost its gas");
});

test("a period is a UTC month, a UTC day or a range, and prices are SYMBOL=price", () => {
  assert.deepEqual(periodOf({ month: "2026-11" }), { from: Date.UTC(2026, 10, 1) / 1000, to: Date.UTC(2026, 11, 1) / 1000, label: "2026-11" });
  assert.deepEqual(periodOf({ month: "2026-12" }).to, Date.UTC(2027, 0, 1) / 1000);
  assert.deepEqual(periodOf({ day: "2026-11-30" }), { from: Date.UTC(2026, 10, 30) / 1000, to: Date.UTC(2026, 11, 1) / 1000, label: "2026-11-30" });
  assert.deepEqual(periodOf({ from: "2026-11-01", to: "1796083200" }), { from: Date.UTC(2026, 10, 1) / 1000, to: 1_796_083_200, label: "2026-11-01T00:00:00Z to 2026-12-01T00:00:00Z" });
  assert.equal(periodOf({}, Date.UTC(2026, 10, 30, 12) / 1000).label, "2026-11");
  assert.throws(() => periodOf({ month: "2026-13" }), /month is a UTC month/);
  assert.throws(() => periodOf({ month: "2026-11", day: "2026-11-30" }), /Pick one period/);
  assert.throws(() => periodOf({ from: "2026-12-01", to: "2026-11-01" }), /to has to come after from/);
  assert.throws(() => periodOf({ from: "yesterday" }), /from is unix seconds or a date/);
  assert.deepEqual([...pricesOf("eth=3150.25, USDG=1")!], [["ETH", 3_150_250_000_000_000_000_000n], ["USDG", 10n ** 18n]]);
  assert.throws(() => pricesOf("ETH:3000"), /is not SYMBOL=price/);
  assert.equal(pricesOf(undefined), null);
});
