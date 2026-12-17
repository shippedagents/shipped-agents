import { after, before, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createPublicClient, createTestClient, createWalletClient, custom, encodeFunctionData, erc20Abi, http, parseEther, type Address, type PublicClient } from "viem";
import { generatePrivateKey, privateKeyToAccount, type PrivateKeyAccount } from "viem/accounts";
import type { Agent } from "../src/agents.ts";
import { chainOf, USDG, type Chains } from "../src/chain.ts";
import { DEV_PRICES, loadConfig } from "../src/config.ts";
import type { Need } from "../src/funding.ts";
import { books as openBooks, ledger, type Books, type Ledger } from "../src/ledger.ts";
import { deskPolicy } from "../src/policy.ts";
import { bondPool, type BondPool } from "../src/pool/pool.ts";
import type { PoolSettings } from "../src/pool/settings.ts";
import { witness } from "../src/pool/witness.ts";
import type { Terms } from "../src/quote.ts";
import { openStore, type Store, type TaskRow } from "../src/store.ts";
import { world, type World } from "./anvil.ts";
import { usdg3009Abi, usdg3009Runtime } from "./fixtures/usdg3009.ts";

const U = (n: number) => BigInt(Math.round(n * 1e6));
const settings: PoolSettings = { bondMax: U(10), openBonds: 10, dayOut: U(100), dayEth: parseEther("0.01"), headroom: U(30), swap: U(5), clientOpen: 1, clientRejects: 1 };

let w: World;
let chains: Chains;
let test_: ReturnType<typeof createTestClient>;
let dir: string;
let store: Store;
let books: Books;
let journal: Ledger;
let account: PrivateKeyAccount;
let agentAccount: PrivateKeyAccount;
let agent: Agent;
let pool: BondPool;
let offset = 0;
let needs: Need[] = [];
const bonds = new Map<string, bigint>();
const revenue = privateKeyToAccount(generatePrivateKey()).address;
const desk = privateKeyToAccount(generatePrivateKey()).address;
const config = () => loadConfig({ ...DEV_PRICES, SA_DEV: "1", SA_CHAIN_ID: "31337", SA_REVENUE_WALLET: revenue, SA_CAPS: "[]", SA_PRICE_JOB_MAX: "100", SA_HIRE_BOND_CAP: "10" });
const now = () => Math.floor(Date.now() / 1000) + offset;

const mint = async (to: Address, units: bigint) => {
  const hash = await createWalletClient({ account: w.accounts.desk, chain: chains.chain, transport: http(w.url) }).writeContract({ address: USDG, abi: usdg3009Abi, functionName: "mint", args: [to, units] });
  await w.reads.waitForTransactionReceipt({ hash });
};
const balance = (address: Address) => w.reads.readContract({ address: USDG, abi: erc20Abi, functionName: "balanceOf", args: [address] });
const readers = (count = 2): PublicClient[] => Array.from({ length: count }, () => createPublicClient({ chain: chains.chain, transport: http(w.url) }) as PublicClient);

function open(options: { readers?: PublicClient[]; settings?: PoolSettings; boardWork?: { keeps(agentId: string): bigint; holds(agentId: string): boolean } } = {}) {
  return bondPool({
    config: { ...config(), revenueWallet: revenue },
    settings: options.settings ?? settings,
    chains,
    store,
    books,
    agents: { get: (id) => (String(id) === agent.row.agent_id ? agent : null), all: () => [agent], waiting: () => [], rotating: () => false },
    account,
    journal,
    witness: witness(options.readers ?? readers(), { chainId: 31337, token: USDG }),
    policy: deskPolicy(config()),
    termsOf: (task) => ({ review: { workerBond: String(bonds.get(task.id) ?? 0n), bondAfterFunding: true } }) as Terms,
    needs: async () => needs,
    desk,
    boardWork: options.boardWork,
    now,
  });
}

let n = 0;
function hire(bond: bigint, state: TaskRow["state"] = "awaiting_funds", client: Address = privateKeyToAccount(generatePrivateKey()).address, reviewer = "0x" + "77".repeat(20)) {
  const id = `task-${++n}`;
  bonds.set(id, bond);
  store.quotes.add({ id: `quote-${id}`, product: "job", agent_id: agent.row.agent_id, client, caller: null, terms: JSON.stringify({ review: { reviewer } }), terms_hash: `0x${Buffer.from(id).toString("hex").padEnd(64, "0")}`, message: "{}", price: "100000000", expires_at: 0 });
  store.tasks.add({ id, product: "job", quote_id: `quote-${id}`, engagement_id: null, agent_id: agent.row.agent_id, client, job_id: String(n), payment_key: null, signature: null, parent: null, brief: null, state });
  return store.tasks.get(id)!;
}

before(async () => {
  w = await world();
  chains = { chain: chainOf(31337, [w.url]), urls: [w.url], reads: w.reads, writer: (a) => createWalletClient({ account: a, chain: chainOf(31337, [w.url]), transport: http(w.url), pollingInterval: 20 }) };
  test_ = createTestClient({ mode: "anvil", chain: chains.chain, transport: http(w.url) });
  await test_.setCode({ address: USDG, bytecode: usdg3009Runtime });
  // The safe block trails the newest by 32 on anvil: past the token's code, so reads at it find the token.
  await test_.mine({ blocks: 40 });
});
after(() => w.stop());

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "sa-pool-"));
  store = openStore(dir);
  books = openBooks(join(dir, "ledgers"));
  journal?.close();
  journal = ledger(join(dir, "pool", "journal.jsonl"));
  account = privateKeyToAccount(generatePrivateKey());
  agentAccount = privateKeyToAccount(generatePrivateKey());
  store.agents.add({ agent_id: "7", wallet: agentAccount.address, key_name: `agent-${dir}`, kind: "pool", status: "active" });
  agent = { id: 7n, row: store.agents.get("7")!, account: agentAccount, shipped: {} as never };
  await test_.setBalance({ address: account.address, value: parseEther("1") });
  await test_.setBalance({ address: agentAccount.address, value: parseEther("1") });
  offset = 0;
  needs = [];
  pool = open();
});

const topups = () => journal.payments((e) => e.kind === "topup");

test("a hire's bond goes from the pool to its agent once, exactly as signed, and the promise holds the pool until then", async () => {
  await mint(account.address, U(10));
  await pool.refresh();
  assert.equal(pool.room(U(10)), null, "the seed covers one bond");
  const task = hire(U(10));
  assert.deepEqual(pool.room(U(10)), { code: "short", free: 0n, bond: U(10) }, "and only one, while that one is promised");
  assert.deepEqual(pool.holds(), [{ task: task.id, bond: U(10), state: "reserved" }]);

  assert.equal(await pool.topUp(task, agent), "ready");
  assert.equal(await balance(agentAccount.address), U(10));
  assert.equal(await balance(account.address), 0n);
  assert.deepEqual(pool.holds(), [{ task: task.id, bond: U(10), state: "out" }]);
  assert.equal(await pool.topUp(task, agent), "ready", "asked again, it is already there");
  assert.equal(topups().length, 1, "one transfer, however often the worker asks");
  assert.equal(await balance(agentAccount.address), U(10));
  const [sent] = topups();
  assert.deepEqual([sent!.status, sent!.to, sent!.amount, sent!.scope], ["settled", agentAccount.address, String(U(10)), `task:${task.id}`]);

  store.tasks.move(task.id, "awaiting_funds", "working");
  store.tasks.move(task.id, "working", "delivered");
  store.tasks.move(task.id, "delivered", "paid");
  assert.deepEqual(pool.holds(), [], "a hire that ended holds nothing");
});

test("a bond the pool signed before a restart is found on chain, not sent again; one never signed is sent anew", async () => {
  await mint(account.address, U(15));
  const landed = hire(U(10));
  const unsigned = hire(U(5));
  // The transfer went out and the desk stopped before it saw the receipt.
  const entry = journal.authorize(deskPolicy(config()), account.address, { kind: "topup", agentId: "7", scope: `task:${landed.id}`, client: null, mark: null, product: "job", skill: null, purpose: "Bond", chainId: 31337, asset: USDG, amount: U(10), to: agentAccount.address });
  const hash = await createWalletClient({ account, chain: chains.chain, transport: http(w.url) }).sendTransaction({ to: USDG, data: encodeFunctionData({ abi: erc20Abi, functionName: "transfer", args: [agentAccount.address, U(10)] }) });
  journal.sent(entry.seq, { tx: hash, nonce: 0 });
  await w.reads.waitForTransactionReceipt({ hash });
  journal.authorize(deskPolicy(config()), account.address, { kind: "topup", agentId: "7", scope: `task:${unsigned.id}`, client: null, mark: null, product: "job", skill: null, purpose: "Bond", chainId: 31337, asset: USDG, amount: U(5), to: agentAccount.address });

  journal.close();
  journal = ledger(join(dir, "pool", "journal.jsonl"));
  const restarted = open();
  await restarted.refresh();
  assert.deepEqual(restarted.holds().map((h) => h.state), ["out", "out"], "an open send holds its bond as out until it is known");
  assert.equal(await restarted.topUp(landed, agent), "ready");
  assert.equal(await balance(agentAccount.address), U(10), "the landed bond is not sent twice");
  await restarted.pass();
  assert.equal(journal.payments((e) => e.scope === `task:${unsigned.id}`)[0]!.status, "failed", "one never signed is failed from the chain");
  assert.equal(await restarted.topUp(unsigned, agent), "ready");
  assert.equal(await balance(agentAccount.address), U(15));
  assert.equal(await balance(account.address), 0n);
});

test("the pool never bonds a hire whose own money already reached it", async () => {
  await mint(account.address, U(10));
  const task = hire(U(10));
  books("7").authorize(deskPolicy(config()), agentAccount.address, { kind: "sweep", agentId: "7", scope: `task:${task.id}`, client: null, mark: null, product: null, skill: null, purpose: "Bond and pay back to the bond pool", chainId: 31337, asset: USDG, amount: U(1), to: account.address });
  assert.equal(await pool.topUp(task, agent), "wait");
  assert.equal(topups().length, 0);
  assert.equal(await balance(account.address), U(10));
});

test("a task of another agent, or one past the day's outflow, waits with nothing sent", async () => {
  await mint(account.address, U(30));
  const small = open({ settings: { ...settings, dayOut: U(10) } });
  const first = hire(U(10));
  const second = hire(U(10));
  await small.refresh();
  assert.equal(await small.topUp(first, { ...agent, row: { ...agent.row, agent_id: "8" } }), "wait");
  assert.equal(await small.topUp(first, agent), "ready");
  assert.equal(await small.topUp(second, agent), "wait", "the day is used up");
  const full = small.room(U(10));
  assert.equal(full?.code, "day");
  assert.ok(full?.code === "day" && full.at > now() + 86_000, "and it says when the day frees up");
  assert.equal(await balance(agentAccount.address), U(10));
});

test("money moves only on balances two chain readers agree on, and readers that keep disagreeing raise an alert", async () => {
  await mint(account.address, U(10));
  const honest = readers(1)[0]!;
  const local = http(w.url)({ chain: chains.chain });
  const lying = createPublicClient({ chain: chains.chain, transport: custom({ async request({ method, params }) { const answer = await local.request({ method, params } as never); return method === "eth_getBalance" ? `0x${(BigInt(answer as string) + 1n).toString(16)}` : answer; } }) }) as PublicClient;
  const split = open({ readers: [honest, lying] });
  await assert.rejects(split.refresh(), /disagree/);
  assert.deepEqual(split.room(U(1)), { code: "stale" });
  const task = hire(U(5));
  assert.equal(await split.topUp(task, agent), "wait");
  assert.equal(await balance(account.address), U(10), "nothing left the pool");
  assert.deepEqual(split.alerts(), []);
  offset = 1_801;
  assert.match(split.alerts()[0]?.key ?? "", /^bond_pool:readers$/);
  const alone = open({ readers: [honest] });
  await assert.rejects(alone.refresh(), /needs 2|agree on/);
});

test("a pass funds the gas floors the pool covers, leaves the rest to the Safe, and sweeps only what is above its target at the safe block", async () => {
  await mint(account.address, U(50));
  await test_.mine({ blocks: 40 });
  const waiting = privateKeyToAccount(generatePrivateKey()).address;
  const seat = privateKeyToAccount(generatePrivateKey()).address;
  const need = (address: Address, asset: Address | null, floor: bigint, has: bigint, why: string): Need => ({ address, asset, floor: String(floor), units: String(floor - has), amount: "", token: asset ? "USDG" : "ETH", decimals: asset ? 6 : 18, chain: "local", chainId: 31337, why });
  needs = [need(desk, null, parseEther("0.0001"), 0n, "desk: gas"), need(seat, USDG, U(4), 0n, "seat agent 9: spending")];
  await test_.setBalance({ address: waiting, value: 0n });
  const withWaiting = bondPool({ ...poolDeps(), agents: { get: () => agent, all: () => [agent], waiting: () => [{ wallet: waiting, kind: "pool" as const }], rotating: () => false }, needs: async () => [...needs, need(waiting, null, parseEther("0.00005"), 0n, "new pool agent: registers")] });
  await withWaiting.pass();
  assert.equal(await w.reads.getBalance({ address: desk }), parseEther("0.0001"));
  assert.equal(await w.reads.getBalance({ address: waiting }), parseEther("0.00005"));
  assert.equal(await balance(seat), 0n, "a seat agent's spending is the client's, not the pool's");
  assert.equal(await balance(revenue), U(20), "50 held, 30 the target: 20 to revenue");
  assert.equal(await balance(account.address), U(30));
  const left = withWaiting.uncovered([...needs, need(waiting, null, parseEther("0.00005"), 0n, "new pool agent: registers")]);
  assert.deepEqual(left.map((l) => l.why), ["seat agent 9: spending"]);

  // Earnings that landed after the safe block are not swept until the chain has gone past them.
  await mint(account.address, U(5));
  offset += 3_601;
  await withWaiting.pass();
  assert.equal(await balance(revenue), U(20));
  await test_.mine({ blocks: 40 });
  offset += 3_601;
  await withWaiting.pass();
  assert.equal(await balance(revenue), U(25));
  assert.equal(await balance(account.address), U(30));
});

test("the pool bonds one open hire per client, and none for a client whose own reviewer rejected more than once in 30 days", async () => {
  await mint(account.address, U(40));
  await pool.refresh();
  const client = privateKeyToAccount(generatePrivateKey()).address;
  const first = hire(U(10), "awaiting_funds", client);
  assert.deepEqual(pool.room(U(10), client), { code: "client_open" });
  assert.deepEqual(pool.room(U(10), client.toLowerCase()), { code: "client_open" }, "whatever the address's case");
  assert.equal(pool.room(U(10), privateKeyToAccount(generatePrivateKey()).address), null, "another client's hire is taken");
  assert.equal(pool.room(U(10)), null, "without a client, the pool's own room alone");
  store.tasks.move(first.id, "awaiting_funds", "failed");
  assert.equal(pool.room(U(10), client), null, "once the hire ends, the next one is taken");

  const rejected = (reviewer?: string, started = true) => {
    const t = hire(U(10), started ? "working" : "awaiting_funds", client, reviewer);
    if (started) store.tasks.move(t.id, "working", "delivered");
    store.tasks.move(t.id, started ? "delivered" : "awaiting_funds", "refunded", { outcome: "rejected" });
  };
  rejected();
  assert.equal(pool.room(U(10), client), null, "one rejection in 30 days is allowed");
  rejected("council");
  rejected(undefined, false);
  assert.equal(pool.room(U(10), client), null, "the council's rulings, and rejections before the agent started, do not count");
  rejected();
  const [oldest] = store.tasks.rejections(client, 0);
  assert.deepEqual(pool.room(U(10), client), { code: "client_rejects", at: oldest! + 30 * 86_400 }, "a second one stops the pool bonding this client's hires until the first is 30 days old");
  offset += 30 * 86_400 + 1;
  await pool.refresh();
  assert.equal(pool.room(U(10), client), null);
});

test("an agent's floor beyond a bond, as its board bonds can make it, is topped up one bond at a time", async () => {
  await mint(account.address, U(60));
  needs = [{ address: agentAccount.address, asset: USDG, floor: String(U(25)), units: String(U(25)), amount: "25", token: "USDG", decimals: 6, chain: "local", chainId: 31337, why: "agent 7: the bonds its automatic board work keeps" }];
  pool = open({ boardWork: { keeps: () => U(25), holds: () => false } });
  for (const held of [U(10), U(20), U(25)]) {
    await pool.pass();
    assert.equal(await balance(agentAccount.address), held);
    offset += 301;
  }
  assert.deepEqual(topups().map((e) => e.amount), [String(U(10)), String(U(10)), String(U(5))]);
  assert.equal(pool.status().day.out, "25", "every top-up counts against the pool's day");
  assert.equal(books("7").payments((e) => e.scope === "pool").length, 0, "and the agent keeps what its board work needs");
});

test("an idle pool agent's surplus comes back to the pool, through the agent's own ledger", async () => {
  await mint(agentAccount.address, U(3));
  const busy = hire(U(10), "working");
  await pool.pass();
  assert.equal(await balance(agentAccount.address), U(3), "not while it has work under way");
  store.tasks.move(busy.id, "working", "delivered");
  store.tasks.move(busy.id, "delivered", "paid");
  offset += 301;
  await pool.pass();
  assert.equal(await balance(agentAccount.address), 0n);
  assert.equal(await balance(account.address), U(3));
  const back = books("7").payments((e) => e.scope === "pool");
  assert.deepEqual(back.map((e) => [e.kind, e.status, e.amount, e.to]), [["sweep", "settled", String(U(3)), account.address]]);
});

test("an agent keeps what its automatic board work needs, and keeps all of it while a board job is open", async () => {
  let open_ = true;
  pool = open({ boardWork: { keeps: () => U(1), holds: () => open_ } });
  await mint(agentAccount.address, U(3));
  await pool.pass();
  assert.equal(await balance(agentAccount.address), U(3), "nothing while a board job is open");
  open_ = false;
  offset += 301;
  await pool.pass();
  assert.equal(await balance(agentAccount.address), U(1), "the next board bond stays");
  assert.equal(await balance(account.address), U(2));
});

test("the pool asks the Safe for its seed until it has one, and says what it holds for which hire", async () => {
  await pool.refresh();
  assert.deepEqual(pool.uncovered([]).map((s) => [s.address, s.token, s.amount]), [[account.address, "USDG", "10"]], "it holds gas already, so only one bond is asked for");
  await test_.setBalance({ address: account.address, value: 0n });
  await pool.refresh();
  assert.deepEqual(pool.uncovered([]).map((s) => [s.token, s.amount]), [["USDG", "10"], ["ETH", "0.0001"]], "10 USDG and 0.0001 ETH: one bond and the gas to start");
  await mint(account.address, U(10));
  await test_.setBalance({ address: account.address, value: parseEther("0.0001") });
  await pool.refresh();
  assert.deepEqual(pool.uncovered([]), []);

  const task = hire(U(10));
  const status = pool.status();
  assert.deepEqual([status.held, status.promised, status.target, status.free, status.openBonds, status.sweepsTo], ["10", "10", "40", "0", 1, revenue]);
  assert.deepEqual(status.holds, [{ task: task.id, job: task.job_id, bond: "10", state: "promised" }]);
  assert.deepEqual(status.limits, { bondMax: "10", openBonds: 10, dayOut: "100", dayEth: "0.01", headroom: "30", swap: "5", clientOpen: 1, clientRejects: 1 });
});

function poolDeps() {
  return {
    config: { ...config(), revenueWallet: revenue },
    settings,
    chains,
    store,
    books,
    agents: { get: () => agent, all: () => [agent], waiting: () => [], rotating: () => false },
    account,
    journal,
    witness: witness(readers(), { chainId: 31337, token: USDG }),
    policy: deskPolicy(config()),
    termsOf: (task: TaskRow) => ({ review: { workerBond: String(bonds.get(task.id) ?? 0n), bondAfterFunding: true } }) as Terms,
    needs: async () => needs,
    desk,
    now,
  };
}

after(() => {
  journal?.close();
  rmSync(dir, { recursive: true, force: true });
});
