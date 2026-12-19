import { after, before, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createPublicClient, createTestClient, createWalletClient, custom, encodeFunctionData, erc20Abi, http, parseEther, type Address, type PublicClient } from "viem";
import { generatePrivateKey, privateKeyToAccount, type PrivateKeyAccount } from "viem/accounts";
import { gasBook, type GasBook } from "../src/accounts.ts";
import type { Agent } from "../src/agents.ts";
import { chainOf, DEEDS, meterSends, quickReads, sendGas, USDG, type Chains } from "../src/chain.ts";
import { DEV_PRICES, loadConfig } from "../src/config.ts";
import type { Need } from "../src/funding.ts";
import { books as openBooks, ledger, type Books, type Ledger } from "../src/ledger.ts";
import { deskPolicy } from "../src/policy.ts";
import { networkOf } from "../src/limits.ts";
import { bondPool, FINISH_GAS, FINISH_RISE, FINISH_SENDS, PROMISE, type BondPool } from "../src/pool/pool.ts";
import { RouteError, type Route } from "../src/pool/route.ts";
import type { PoolSettings } from "../src/pool/settings.ts";
import { readersOf, serving, witness } from "../src/pool/witness.ts";
import type { Terms } from "../src/quote.ts";
import { openStore, type Store, type TaskRow } from "../src/store.ts";
import { world, type World } from "./anvil.ts";
import { usdg3009Abi, usdg3009Runtime } from "./fixtures/usdg3009.ts";

const U = (n: number) => BigInt(Math.round(n * 1e6));
const settings: PoolSettings = { bondMax: U(10), openBonds: 10, dayOut: U(100), dayEth: parseEther("0.01"), headroom: U(30), swap: U(5), clientOpen: 1, firstWaiting: 5 };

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
let gas: GasBook;
let offset = 0;
let needs: Need[] = [];
const bonds = new Map<string, bigint>();
const revenue = privateKeyToAccount(generatePrivateKey()).address;
const desk = privateKeyToAccount(generatePrivateKey()).address;
const config = () => loadConfig({ ...DEV_PRICES, SA_DEV: "1", SA_CHAIN_ID: "31337", SA_REVENUE_WALLET: revenue, SA_CAPS: "[]", SA_PRICE_JOB_MAX: "100", SA_HIRE_BOND_CAP: "10", SA_BOND_DAY: "100" });
const now = () => Math.floor(Date.now() / 1000) + offset;

const mint = async (to: Address, units: bigint) => {
  const hash = await createWalletClient({ account: w.accounts.desk, chain: chains.chain, transport: http(w.url) }).writeContract({ address: USDG, abi: usdg3009Abi, functionName: "mint", args: [to, units] });
  await w.reads.waitForTransactionReceipt({ hash });
};
const balance = (address: Address) => w.reads.readContract({ address: USDG, abi: erc20Abi, functionName: "balanceOf", args: [address] });
const readers = (count = 2): PublicClient[] => Array.from({ length: count }, () => createPublicClient({ chain: chains.chain, transport: http(w.url) }) as PublicClient);

type Options = { readers?: PublicClient[]; settings?: PoolSettings; chains?: Chains; route?: Route; boardWork?: { keeps(agentId: string): bigint; holds(agentId: string): boolean }; pinned?: { holds(agentId: string): string | null } };
const open = (options: Options = {}) => bondPool({ ...poolDeps(), ...options, witness: witness(options.readers ?? readers(), { chainId: 31337, token: USDG }) });

const fresh = () => privateKeyToAccount(generatePrivateKey());
let n = 0;
function hire(bond: bigint, state: TaskRow["state"] = "awaiting_funds", client: Address = privateKeyToAccount(generatePrivateKey()).address, reviewer = "0x" + "77".repeat(20), caller: string | null = null) {
  const id = `task-${++n}`;
  bonds.set(id, bond);
  store.quotes.add({ id: `quote-${id}`, product: "job", agent_id: agent.row.agent_id, client, caller, terms: JSON.stringify({ review: { reviewer, workerBond: String(bond) } }), terms_hash: `0x${Buffer.from(id).toString("hex").padEnd(64, "0")}`, message: "{}", price: "100000000", expires_at: 0 });
  store.tasks.add({ id, product: "job", quote_id: `quote-${id}`, engagement_id: null, agent_id: agent.row.agent_id, client, job_id: String(n), payment_key: null, signature: null, parent: null, brief: null, state });
  return store.tasks.get(id)!;
}

/** A client with a hire paid in full and accepted behind it, whose pay came to `earned` after fees. */
function paidClient(earned = U(99)): Address {
  const client = fresh().address;
  const id = hire(0n, "paid", client).id;
  store.tasks.update(id, { outcome: "accepted", earned: 1 });
  gas.settled({ taskId: id, jobId: id, price: U(100), bond: 0n, credit: earned, revenue: earned, bondBack: 0n, reviewerFee: 0n, registryFee: U(1), bondFee: 0n });
  return client;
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
  gas = gasBook(store.db);
  meterSends(gas.meter);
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
  assert.deepEqual(pool.room(U(10)), { code: "short", free: 0n, bond: U(10), at: task.created_at + PROMISE + 300, empty: false }, "and only one, while that one is promised");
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
  let lie = true;
  const lying = createPublicClient({ chain: chains.chain, transport: custom({ async request({ method, params }) { const answer = await local.request({ method, params } as never); return lie && method === "eth_getBalance" ? `0x${(BigInt(answer as string) + 1n).toString(16)}` : answer; } }) }) as PublicClient;
  const split = open({ readers: [honest, lying] });
  await assert.rejects(split.refresh(), /disagree/);
  assert.deepEqual(split.room(U(1)), { code: "stale" });
  const task = hire(U(5));
  assert.equal(await split.topUp(task, agent), "wait");
  assert.equal(await balance(account.address), U(10), "nothing left the pool");
  assert.match(split.alerts()[0]?.key ?? "", /^bond_pool:readers$/, "a pool never read since the start says so at once");
  lie = false;
  await split.refresh();
  assert.deepEqual(split.alerts(), []);
  lie = true;
  await assert.rejects(split.refresh(), /disagree/);
  assert.deepEqual(split.alerts(), [], "a disagreement may pass");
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
  const left = await withWaiting.uncovered([...needs, need(waiting, null, parseEther("0.00005"), 0n, "new pool agent: registers")]);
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

test("a client has one open hire until one is paid and accepted, and its bonds stay within what its paid hires earned", async () => {
  await mint(account.address, U(40));
  await pool.refresh();
  const client = fresh().address;
  const first = hire(0n, "awaiting_funds", client);
  assert.deepEqual(pool.room(0n, { client }), { code: "client_open" });
  assert.deepEqual(pool.room(0n, { client: client.toLowerCase() }), { code: "client_open" }, "whatever the address's case");
  assert.equal(pool.room(0n, { client: fresh().address }), null, "another client's hire is taken");
  assert.deepEqual(pool.room(U(10), { client: fresh().address }), { code: "no_bond" }, "without a bond");
  assert.equal(pool.room(U(10)), null, "without a client, the pool's own room alone");
  store.tasks.move(first.id, "awaiting_funds", "failed");
  assert.equal(pool.room(0n, { client }), null, "once the hire ends, the next one is taken");

  // An acceptance of a job that paid nobody changes nothing.
  const second = hire(0n, "awaiting_funds", client);
  store.tasks.move(second.id, "awaiting_funds", "working");
  store.tasks.move(second.id, "working", "delivered");
  store.tasks.move(second.id, "delivered", "paid", { outcome: "accepted" });
  const third = hire(0n, "awaiting_funds", client);
  assert.deepEqual(pool.room(0n, { client }), { code: "client_open" });
  store.tasks.move(third.id, "awaiting_funds", "failed");

  // Paid in full and accepted, 25 USDG to its agent after fees: two 10 USDG bonds fit in it at a time, not three.
  store.tasks.update(second.id, { earned: 1 });
  gas.settled({ taskId: second.id, jobId: second.id, price: U(25.25), bond: 0n, credit: U(25), revenue: U(25), bondBack: 0n, reviewerFee: 0n, registryFee: U(0.25), bondFee: 0n });
  const bonded: TaskRow[] = [];
  for (let open = 1; open <= 2; open++) {
    assert.equal(pool.room(U(10), { client }), null, `bonded hire ${open}`);
    bonded.push(hire(U(10), "awaiting_funds", client));
  }
  assert.deepEqual(pool.room(U(10), { client }), { code: "no_bond" });
  assert.deepEqual(pool.bonding(client, U(10)), { bonds: false, earned: U(25), held: U(20), full: null });
  assert.equal(pool.room(0n, { client }), null, "and a hire without a bond goes on");
  // A bond that went to the client stays counted once its job ends; one that came back to the pool does not.
  store.tasks.move(bonded[0]!.id, "awaiting_funds", "working");
  store.tasks.move(bonded[0]!.id, "working", "failed");
  assert.deepEqual(pool.bonding(client, U(10)), { bonds: false, earned: U(25), held: U(20), full: null }, "given up: the bond went to the client");
  store.tasks.move(bonded[1]!.id, "awaiting_funds", "working");
  store.tasks.move(bonded[1]!.id, "working", "delivered");
  store.tasks.move(bonded[1]!.id, "delivered", "refunded", { outcome: "silence" });
  assert.equal(pool.room(U(10), { client }), null, "nobody ruled: the bond came back, and 10 USDG of room with it");

  // A client whose paid hires earned enough has only the pool's own money as its limit.
  const rich = paidClient(U(1_000));
  for (let open = 1; open <= 4; open++) {
    assert.equal(pool.room(U(10), { client: rich }), null, `bonded hire ${open}`);
    hire(U(10), "awaiting_funds", rich);
  }
  assert.deepEqual(pool.room(U(10), { client: rich }), { code: "no_bond" }, "until the pool's own money is the limit, and then its hires go on without a bond");
  assert.equal(pool.bonding(rich, U(10)).full, "busy");
  assert.equal(pool.room(0n, { client: rich }), null);
});

test("first hires waiting for their payment are capped across the desk and per network, for the quarter hour they hold", async () => {
  await mint(account.address, U(40));
  const capped = open({ settings: { ...settings, firstWaiting: 2 } });
  await capped.refresh();
  const room = (caller: string, client: Address = fresh().address) => capped.room(0n, { client, caller });
  const one = hire(0n, "awaiting_funds", fresh().address, undefined, "203.0.113.1");
  assert.deepEqual(room("203.0.113.1"), { code: "first_address", at: one.created_at + 900 }, "one at a time from a network address");
  hire(U(10), "awaiting_funds", paidClient(), undefined, "203.0.113.2");
  assert.equal(room("203.0.113.2"), null, "a hire from a wallet with a paid hire is not a first hire");
  hire(0n, "awaiting_funds", fresh().address, undefined, "203.0.113.2");
  assert.deepEqual(room("203.0.113.3"), { code: "first_open", at: one.created_at + 900 }, "two across the desk");
  assert.equal(room("203.0.113.3", paidClient()), null, "a client with a paid hire is none of them");
  const funded = store.tasks.get(one.id)!;
  store.tasks.update(funded.id, { funded_at: now() });
  assert.equal(room("203.0.113.1"), null, "a hire whose payment arrived no longer waits");
  hire(0n, "awaiting_funds", fresh().address, undefined, "203.0.113.4");
  assert.equal(room("203.0.113.5")?.code, "first_open");
  offset = 901;
  await capped.refresh();
  assert.equal(room("203.0.113.5"), null, "15 minutes on, unfunded first hires hold no place");
});

test("one first hire waits for its payment per IPv6 /48, whichever /64 in it asks", async () => {
  await mint(account.address, U(40));
  await pool.refresh();
  const one = hire(0n, "awaiting_funds", fresh().address, undefined, "2001:db8:1:1::/64");
  const room = (caller: string) => pool.room(0n, { client: fresh().address, caller });
  assert.deepEqual(room("2001:db8:1:ff::/64"), { code: "first_address", at: one.created_at + 900 });
  assert.equal(room("2001:db8:2:1::/64"), null, "another /48 is another network");
  assert.equal(room("192.0.2.1"), null);
  assert.equal(networkOf("2001:db8:1:ff::/64"), "2001:db8:1::/48");
  assert.equal(networkOf("192.0.2.1"), "192.0.2.1");
});

test("first hires spend at most half of the day's ETH, and the rest stays for clients who have paid", async () => {
  await mint(account.address, U(30));
  const tight = open({ settings: { ...settings, dayEth: parseEther("0.004") } });
  await tight.refresh();
  await test_.setBalance({ address: agentAccount.address, value: 0n });
  assert.equal(await tight.fuel(agent, parseEther("0.0019"), "open job 1"), true);
  const first = tight.room(0n, { client: fresh().address });
  assert.equal(first?.code, "gas_day", "a first hire finds its half used");
  const client = paidClient();
  assert.equal(tight.room(0n, { client }), null, "a client with a paid hire is taken");
  assert.equal(tight.room(U(10), { client }), null);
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
  assert.deepEqual(back.map((e) => [e.kind, e.status, e.amount, e.to]), [["return", "settled", String(U(3)), account.address]]);
});

test("a wallet pinned to buy and hold a token keeps its USDG, and gives its surplus back once the holding is done", async () => {
  let held: string | null = "Agent 7 holds a pinned token until 2027-01-31T00:00:00Z.";
  pool = open({ pinned: { holds: () => held } });
  await mint(agentAccount.address, U(3));
  await pool.pass();
  assert.equal(await balance(agentAccount.address), U(3), "its wallet stays as it is");
  held = null;
  offset += 301;
  await pool.pass();
  assert.equal(await balance(agentAccount.address), 0n);
  assert.equal(await balance(account.address), U(3));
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

/** A client with a paid and accepted hire behind it: from then on there are bonded hires to post for. */
function knownClient() {
  const client = fresh().address;
  const done = hire(U(1), "working", client);
  store.tasks.move(done.id, "working", "delivered");
  store.tasks.move(done.id, "delivered", "paid", { outcome: "accepted", earned: 1 });
  return client;
}

test("the pool asks the Safe for gas alone until a hire has a bond, then for what one hire takes, and for no more", async () => {
  await test_.setBalance({ address: account.address, value: 0n });
  await pool.refresh();
  assert.deepEqual((await pool.uncovered([])).map((s) => s.token), ["ETH"], "first hires carry no bond, and the first one paid brings more than one");
  assert.equal(pool.alerts().some((a) => a.key === "bond_pool:empty"), false);
  await test_.setBalance({ address: account.address, value: parseEther("1") });
  knownClient();
  await pool.refresh();
  assert.deepEqual((await pool.uncovered([])).map((s) => [s.address, s.token, s.amount]), [[account.address, "USDG", "10"]], "it holds gas already, so only one bond is asked for");
  await test_.setBalance({ address: account.address, value: 0n });
  await pool.refresh();
  const seed = await pool.uncovered([]);
  assert.deepEqual(seed.map((s) => s.token), ["USDG", "ETH"]);
  await mint(account.address, BigInt(seed[0]!.units!));
  await test_.setBalance({ address: account.address, value: BigInt(seed[1]!.units!) });
  await pool.refresh();
  assert.equal(pool.room(U(10), { client: paidClient() }), null, "and with it the pool takes a hire");
  assert.deepEqual(await pool.uncovered([]), []);

  const task = hire(U(10));
  const status = pool.status();
  assert.deepEqual([status.held, status.promised, status.target, status.free, status.openBonds, status.sweepsTo], ["10", "10", "40", "0", 1, revenue]);
  assert.deepEqual(status.holds, [{ task: task.id, job: task.job_id, bond: "10", state: "promised" }]);
  assert.deepEqual(status.limits, { bondMax: "10", openBonds: 10, dayOut: "100", dayEth: "0.01", headroom: "30", swap: "5", clientOpen: 1, firstWaiting: 5 });
  assert.deepEqual(await pool.uncovered([]), [], "nor anything while the hire is in progress");
});

test("an accept nobody funds gives its bond back within about 20 minutes, and funded later the hire is bonded again only from what is free", async () => {
  await mint(account.address, U(10));
  await pool.refresh();
  const late = hire(U(10), "awaiting_funds", paidClient(), "council");
  const busy = pool.room(U(10));
  assert.deepEqual(busy, { code: "short", free: 0n, bond: U(10), at: late.created_at + PROMISE + 300, empty: false }, "the pool knows when the bond comes free");
  assert.deepEqual(pool.room(U(10), { client: paidClient() }), { code: "no_bond" }, "and another client's hire goes on without one meanwhile");
  offset = PROMISE + 301;
  await pool.refresh();
  assert.deepEqual(pool.holds(), [], "20 minutes on, the unfunded accept holds nothing");
  assert.equal(pool.room(U(10), { client: paidClient() }), null, "and another client is served");

  // Another hire takes the bond, and then the first client funds after all.
  const taken = hire(U(10), "awaiting_funds", paidClient(), "council");
  assert.equal(pool.claim(taken), null);
  assert.equal(pool.claim(store.tasks.get(late.id)!)?.code, "no_bond", "nothing is promised twice");
  assert.deepEqual(pool.holds().map((h) => h.task), [taken.id]);
  assert.equal(await pool.topUp(late, agent), "wait", "and no bond goes out for it");
  store.tasks.move(taken.id, "awaiting_funds", "failed");

  // With the bond free again, the late hire is taken on, and keeps it however long its agent takes.
  assert.equal(pool.claim(store.tasks.get(late.id)!), null);
  store.tasks.update(late.id, { funded_at: now() });
  offset += 20 * 3_600;
  const restarted = open();
  await restarted.refresh();
  assert.deepEqual(restarted.holds(), [{ task: late.id, bond: U(10), state: "reserved" }], "a restart remembers it");
  assert.equal(restarted.room(U(10))?.code, "short");
  assert.equal(await restarted.topUp(store.tasks.get(late.id)!, agent), "ready");
});

/** The job's bond as the worker posts it: out of the agent's wallet, and in its ledger. */
async function posts(task: TaskRow, bond: bigint) {
  const entry = books("7").authorize(deskPolicy(config()), agentAccount.address, { kind: "bond", agentId: "7", scope: `task:${task.id}`, client: null, mark: null, product: null, skill: null, purpose: "Worker bond on the job", chainId: 31337, asset: USDG, amount: bond, to: DEEDS });
  const hash = await createWalletClient({ account: agentAccount, chain: chains.chain, transport: http(w.url) }).sendTransaction({ to: USDG, data: encodeFunctionData({ abi: erc20Abi, functionName: "transfer", args: [DEEDS, bond] }) });
  await w.reads.waitForTransactionReceipt({ hash });
  books("7").settle(entry.seq, hash);
}
/** A hire bonded by the pool and at work. */
async function working(bond: bigint, client?: Address, reviewer?: string) {
  const task = hire(bond, "awaiting_funds", client, reviewer);
  assert.equal(await pool.topUp(task, agent), "ready");
  await posts(task, bond);
  store.tasks.move(task.id, "awaiting_funds", "working");
  return task;
}
const reject = (task: TaskRow) => {
  store.tasks.move(task.id, "working", "delivered");
  store.tasks.move(task.id, "delivered", "refunded", { outcome: "rejected" });
};

test("a pool with no bond left says so, asks for what it lacks and counts every bond it lost", async () => {
  knownClient();
  await mint(account.address, U(10));
  const first = await working(U(10));
  await pool.refresh();
  assert.deepEqual([pool.alerts(), await pool.uncovered([])], [[], []], "with its bond in a job that can still return it, the pool is busy, not empty");
  reject(first);
  const [alert] = pool.alerts();
  assert.equal(alert?.key, "bond_pool:empty");
  assert.match(alert!.detail, new RegExp(`Send 10 USDG to ${account.address}\\. Lost in the last 7 days, to bonds and refund orders on jobs that owed none: 10 USDG\\.$`));
  assert.deepEqual((await pool.uncovered([])).map((n) => [n.address, n.token, n.amount]), [[account.address, "USDG", "10"]]);
  assert.deepEqual(pool.room(U(10)), { code: "short", free: 0n, bond: U(10), at: null, empty: true });
  assert.equal(pool.bonding(paidClient(), U(10)).full, "empty", "a client's hire goes on without a bond, and says why");

  // A partial top-up is asked for the rest alone; a bond lost because the agent gave the job up counts too.
  await mint(account.address, U(4));
  await pool.refresh();
  assert.deepEqual([(await pool.uncovered([]))[0]!.amount, pool.status().missing], ["6", "6"]);
  await mint(account.address, U(6));
  const given = await working(U(10));
  store.tasks.move(given.id, "working", "failed");
  assert.equal(pool.status().lostThisWeek, "10", "not before the registry settles it");
  store.tasks.update(given.id, { outcome: "conceded" });
  assert.equal(pool.status().lostThisWeek, "20");
});

test("every bond that went to a client counts against what its paid hires earned, whatever the cause, and nobody is refused", async () => {
  await mint(account.address, U(60));
  await pool.refresh();
  const client = paidClient(U(30));
  assert.equal(pool.room(U(10), { client }), null);
  reject(await working(U(10), client));
  const given = await working(U(10), client);
  store.tasks.move(given.id, "working", "failed");
  const appealed = await working(U(10), client);
  store.tasks.move(appealed.id, "working", "delivered");
  store.tasks.move(appealed.id, "delivered", "refunded", { outcome: "overturned" });
  await pool.refresh();
  assert.deepEqual(pool.bonding(client, U(10)), { bonds: false, earned: U(30), held: U(30), full: null }, "a rejection, a give-up and an appeal");
  assert.deepEqual(pool.room(U(10), { client }), { code: "no_bond" });
  assert.equal(pool.room(0n, { client }), null, "its hires go on without a bond");
  assert.equal(pool.room(U(10), { client: paidClient() }), null, "and another client's are bonded");
  offset = 30 * 86_400;
  await pool.refresh();
  assert.deepEqual(pool.room(U(10), { client }), { code: "no_bond" }, "time does not wipe what went to a client");
});

test("a bond a job gave back returns to the pool while its agent works on, less what its other jobs need", async () => {
  await mint(account.address, U(40));
  const silent = await working(U(10));
  store.tasks.move(silent.id, "working", "delivered");
  // Nobody ruled: the registry paid the bond back less its 1%, and the agent collected it.
  await mint(agentAccount.address, U(9.9));
  gas.settled({ taskId: silent.id, jobId: "1", price: U(100), bond: U(10), credit: U(9.9), revenue: 0n, bondBack: U(9.9), reviewerFee: 0n, registryFee: 0n, bondFee: U(0.1) });
  store.tasks.move(silent.id, "delivered", "refunded", { outcome: "silence" });
  // The same agent has a bond in hand for its next job, and is at work on a third.
  const next = hire(U(10));
  assert.equal(await pool.topUp(next, agent), "ready");
  hire(U(10), "working");
  // Its work has spent 3 USDG of what the wallet holds.
  const bought = await createWalletClient({ account: agentAccount, chain: chains.chain, transport: http(w.url) }).sendTransaction({ to: USDG, data: encodeFunctionData({ abi: erc20Abi, functionName: "transfer", args: [fresh().address, U(3)] }) });
  await w.reads.waitForTransactionReceipt({ hash: bought });
  assert.equal(await balance(agentAccount.address), U(16.9));
  await pool.pass();
  assert.equal(await balance(agentAccount.address), U(10), "the next job's bond stays whole");
  assert.equal(await balance(account.address), U(40 - 20 + 6.9));
  assert.deepEqual(books("7").payments((e) => e.kind === "return").map((e) => [e.scope, e.status, e.amount]), [[`task:${silent.id}`, "settled", String(U(6.9))]]);
  // That job ends before its bond is posted: the whole bond comes back.
  store.tasks.move(next.id, "awaiting_funds", "refunded", { outcome: "conceded" });
  await pool.pass();
  await pool.pass();
  assert.equal(await balance(agentAccount.address), 0n);
  assert.equal(books("7").payments((e) => e.kind === "return").length, 2, "each once");
});

test("an agent gets the gas a step needs when it needs it, and only what it lacks", async () => {
  await pool.refresh();
  await test_.setBalance({ address: agentAccount.address, value: parseEther("0.001") });
  assert.equal(await pool.fuel(agent, parseEther("0.003"), "open job 1"), true);
  assert.equal(await w.reads.getBalance({ address: agentAccount.address }), parseEther("0.003"));
  assert.equal(await pool.fuel(agent, parseEther("0.003"), "open job 1"), true);
  assert.deepEqual(topups().map((e) => [e.agentId, e.amount]), [["7", String(parseEther("0.002"))]], "one send");
  assert.equal(await pool.fuel(agent, parseEther("0.5"), "open job 2"), false, "the day's ETH bounds it");
  assert.equal(topups().length, 1);
  offset = 1_801;
  assert.deepEqual(pool.alerts().map((a) => a.key), [`bond_pool:agent_gas:${agentAccount.address.toLowerCase()}`]);
});

test("gas to finish a job goes out on a used-up ETH day, and a new hire is refused with the time it clears", async () => {
  await mint(account.address, U(30));
  const tight = open({ settings: { ...settings, dayEth: parseEther("0.003") } });
  await tight.refresh();
  assert.equal(tight.room(U(10), { client: paidClient() }), null);
  await test_.setBalance({ address: agentAccount.address, value: 0n });
  assert.equal(await tight.fuel(agent, parseEther("0.0028"), "open job 1"), true);
  const full = tight.room(U(10), { client: paidClient() });
  assert.equal(full?.code, "gas_day");
  const [sent] = topups();
  assert.ok(full?.code === "gas_day" && full.at >= sent!.at + 86_400 && full.at < now() + 86_460, "when that send leaves the day");
  const [alert] = tight.alerts().filter((a) => a.key === "bond_pool:day_eth");
  assert.match(alert!.detail, /SA_POOL_DAY_ETH/, "and the operator is told which limit it is");
  assert.equal(await tight.fuel(agent, parseEther("0.004"), "open job 2"), false);
  assert.equal(await tight.fuel(agent, parseEther("0.004"), "give job 1 up", { finishing: true }), true, "a job the agent has is always finished");
});

test("the pool keeps the ETH to finish every job in progress, whatever a new hire or a floor asks for", async () => {
  await mint(account.address, U(40));
  for (let i = 0; i < 3; i++) await working(U(10));
  await pool.refresh();
  const fee = (await w.reads.estimateFeesPerGas()).maxFeePerGas;
  const units = (n: bigint) => n * fee;
  // Three jobs' finish, then a new one's sends and its own finish.
  await test_.setBalance({ address: account.address, value: units(3n * FINISH_GAS + 450_000n + FINISH_GAS) * 2n });
  await pool.refresh();
  assert.equal(pool.room(U(10), { client: paidClient() }), null);
  await test_.setBalance({ address: account.address, value: units(2n * FINISH_GAS + 450_000n + FINISH_GAS) });
  await pool.refresh();
  assert.equal(pool.room(U(10), { client: paidClient() })?.code, "gas");
});

test("ten jobs in progress all finish at four times today's gas, at what Robinhood Chain charges for each send", async () => {
  for (let i = 0; i < 10; i++) hire(0n, "working");
  await pool.refresh();
  const kept = parseEther(pool.status().ethKept!);
  await test_.setBalance({ address: account.address, value: kept });
  const today = (await w.reads.estimateFeesPerGas()).maxFeePerGas;
  // The base fee that makes the price a send pays FINISH_RISE times today's, held there for every send.
  const { baseFeePerGas } = await w.reads.getBlock({ blockTag: "latest" });
  const dear = (FINISH_RISE * today * 10n) / 12n + 1n;
  const held = async () => {
    await test_.setNextBlockBaseFeePerGas({ baseFeePerGas: dear });
    await test_.mine({ blocks: 1 });
    await test_.setNextBlockBaseFeePerGas({ baseFeePerGas: dear });
  };
  await held();
  const fee = (await w.reads.estimateFeesPerGas()).maxFeePerGas;
  assert.ok(fee >= FINISH_RISE * today && baseFeePerGas! < dear, `${fee} against ${today}`);
  for (let job = 0; job < 10; job++) {
    for (const units of FINISH_SENDS) {
      // The agent spent what it was sent, and asks for the next send as the worker does: its estimate and a quarter.
      await test_.setBalance({ address: agentAccount.address, value: 0n });
      await held();
      assert.equal(await pool.fuel(agent, (sendGas(units) * fee * 5n) / 4n, `finish job ${job}`, { finishing: true }), true, `job ${job}, a send of ${units}`);
    }
  }
  assert.equal(topups().length, 10 * FINISH_SENDS.length);
});

/** A route whose swap the chain refuses after its approval landed. */
function brokenRoute() {
  const spender = fresh().address;
  let plans = 0;
  const call = (functionName: "approve" | "transferFrom", args: readonly unknown[]) => ({ to: USDG, data: encodeFunctionData({ abi: erc20Abi, functionName, args } as never) });
  const route: Route = {
    price: async () => ({ usdgPerEth: U(1_500), updatedAt: now() }),
    plan: async (_from, amount) => (plans++, { router: spender, quoted: 1n, minOut: 1n, calls: [call("approve", [spender, amount]), call("transferFrom", [spender, spender, 1n])] }),
    allowance: (from) => w.reads.readContract({ address: USDG, abi: erc20Abi, functionName: "allowance", args: [from, spender] }),
    revoke: call("approve", [spender, 0n]),
  };
  return { route, plans: () => plans };
}

test("a swap that fails counts as one of the day's tries, leaves no approval, and its gas counts against the day's ETH", async () => {
  await mint(account.address, U(50));
  const { route, plans } = brokenRoute();
  // Enough for the swap's own gas, and short of what the pool wants to hold.
  const low = async () => test_.setBalance({ address: account.address, value: parseEther("0.005") });
  await low();
  needs = [{ address: desk, asset: null, floor: String(parseEther("0.9")), units: String(parseEther("0.9")), amount: "0.9", token: "ETH", decimals: 18, chain: "local", chainId: 31337, why: "desk: gas" }];
  const swapping = open({ route });
  await swapping.pass();
  assert.deepEqual(journal.payments((e) => e.kind === "swap").map((e) => e.status), ["failed"]);
  assert.equal(await route.allowance(account.address), 0n, "the approval is taken back");
  const spent = parseEther(swapping.status().day.eth);
  assert.ok(spent > 0n && spent === gas.costs(31337, account.address, 0).reduce((sum, c) => sum + c.wei!, 0n), `its gas counts (${spent})`);
  for (let i = 0; i < 40; i++) {
    offset += 901;
    await low();
    await swapping.pass();
  }
  assert.equal(plans(), 4, "four tries in a day, an hour apart, though every one failed");

  offset += 2 * 86_400;
  await low();
  const capped = open({ route, settings: { ...settings, dayEth: 1_000n } });
  await capped.pass();
  assert.equal(plans(), 4, "none at all once the day's ETH would not hold its gas");
});

test("the pool buys gas toward finishing as many jobs as were hired in the last day, at most ten", async () => {
  await mint(account.address, U(50));
  const { route, plans } = brokenRoute();
  const buying = open({ route });
  await buying.refresh();
  const own = parseEther(buying.status().ethKept!);
  const fee = (await w.reads.estimateFeesPerGas()).maxFeePerGas;
  const holding = (jobs: bigint) => test_.setBalance({ address: account.address, value: own + jobs * FINISH_GAS * fee });
  await holding(1n);
  await buying.pass();
  assert.equal(plans(), 0, "no hire in the last day: what it keeps for the next hire is enough");
  for (let i = 0; i < 5; i++) hire(0n, "paid");
  offset += 3_601;
  await holding(3n);
  await buying.pass();
  assert.equal(plans(), 1, "five hires in the last day, none in progress: it buys toward five jobs' finishing");
  for (let i = 0; i < 15; i++) hire(0n, "paid");
  offset += 3_601;
  await holding(11n);
  await buying.pass();
  assert.equal(plans(), 1, "twenty hires: it keeps ten jobs' finishing and no more");
});

test("the operator is told when the pool has gone 30 minutes without buying the gas it keeps, or refusing hires for gas", async () => {
  await mint(account.address, U(50));
  const offMarket: Route = {
    price: async () => ({ usdgPerEth: U(1_500), updatedAt: now() }),
    plan: async () => {
      throw new RouteError("The pool quotes 1 wei, which less 0.3% is under Chainlink's 2 less 1%: no swap.");
    },
    allowance: async () => 0n,
    revoke: { to: USDG, data: "0x" },
  };
  const buying = open({ route: offMarket });
  await buying.refresh();
  const fee = (await w.reads.estimateFeesPerGas()).maxFeePerGas;
  await test_.setBalance({ address: account.address, value: FINISH_GAS * fee });
  await buying.pass();
  assert.deepEqual(buying.alerts().filter((a) => a.key === "bond_pool:buy"), [], "not at once");
  offset += 1_801;
  await buying.pass();
  const [alert] = buying.alerts().filter((a) => a.key === "bond_pool:buy");
  assert.match(alert!.detail, /has held less ETH than it keeps for its sends and its jobs since .*, and no swap has bought more: The pool quotes 1 wei/);

  // Hires refused for the pool's gas are named too, and the alert clears once a hire is taken.
  const refusing = open();
  await test_.setBalance({ address: account.address, value: 1n });
  await refusing.refresh();
  assert.equal(refusing.room(0n, { client: paidClient() })?.code, "gas");
  offset += 1_801;
  await refusing.refresh();
  assert.equal(refusing.room(0n, { client: paidClient() })?.code, "gas");
  assert.match(refusing.alerts().find((a) => a.key === "bond_pool:buy")!.detail, /^The bond pool has refused hires for want of gas since /);
  await test_.setBalance({ address: account.address, value: parseEther("1") });
  await refusing.refresh();
  assert.equal(refusing.room(0n, { client: paidClient() }), null);
  assert.equal(refusing.alerts().find((a) => a.key === "bond_pool:buy"), undefined);
});

test("hires refused for gas stop counting toward the alert as soon as a swap buys gas", async () => {
  await mint(account.address, U(50));
  const spender = fresh().address;
  const call = (functionName: "approve" | "transfer", args: readonly unknown[]) => ({ to: USDG, data: encodeFunctionData({ abi: erc20Abi, functionName, args } as never) });
  // A route whose swap lands: its last call moves the pool's USDG, as a swap does.
  const route: Route = {
    price: async () => ({ usdgPerEth: U(1_500), updatedAt: now() }),
    plan: async (_from, amount) => ({ router: spender, quoted: 1n, minOut: 1n, calls: [call("approve", [spender, amount]), call("transfer", [spender, amount])] }),
    allowance: async () => 0n,
    revoke: call("approve", [spender, 0n]),
  };
  const buying = open({ route });
  const fee = (await w.reads.estimateFeesPerGas()).maxFeePerGas;
  // Enough for a swap's own gas, short of a hire's.
  await test_.setBalance({ address: account.address, value: 1_000_000n * fee });
  await buying.refresh();
  assert.equal(buying.room(0n, { client: paidClient() })?.code, "gas");
  await buying.pass();
  assert.deepEqual(journal.payments((e) => e.kind === "swap").map((e) => e.status), ["settled"], "the swap landed");
  offset += 1_801;
  const alert = buying.alerts().find((a) => a.key === "bond_pool:buy");
  assert.doesNotMatch(alert?.detail ?? "", /refused hires/, "no hire check came in between, and the refusal is not held against the pool");
});

test("a sweep that cannot read the safe block raises an alert, and clears once it goes out", async () => {
  await mint(account.address, U(50));
  await test_.mine({ blocks: 40 });
  let shallow = true;
  // As a public endpoint that keeps only recent state: balances at an older block are refused.
  const pruned = readers().map(() => {
    const local = http(w.url)({ chain: chains.chain });
    return createPublicClient({ chain: chains.chain, transport: custom({ async request({ method, params }: { method: string; params?: unknown[] }) {
      const tag = method === "eth_call" || method === "eth_getBalance" ? params?.[1] : undefined;
      const head = BigInt((await local.request({ method: "eth_blockNumber" } as never)) as string);
      if (shallow && typeof tag === "string" && tag.startsWith("0x") && BigInt(tag) < head - 10n) throw Object.assign(new Error("historical state is not available"), { code: -32000 });
      return local.request({ method, params } as never);
    } }, { retryCount: 0 }) }) as PublicClient;
  });
  const before = await balance(revenue);
  const stuck = open({ readers: pruned });
  await stuck.pass();
  assert.equal(await balance(revenue), before);
  offset += 1_801;
  await stuck.pass();
  const [alert] = stuck.alerts();
  assert.equal(alert?.key, "bond_pool:sweep");
  assert.match(alert!.detail, /could not send it on to revenue: Only 0 chain readers answered for the safe block/);
  shallow = false;
  offset += 301;
  await stuck.pass();
  assert.equal(await balance(revenue), before + U(20));
  assert.deepEqual(stuck.alerts(), []);
});

/** An endpoint that takes the connection and never answers. */
async function hanging() {
  const server: Server = createServer(() => {});
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, stop: () => (server.closeAllConnections(), server.close()) };
}

test("an endpoint that never answers holds up neither the pool's snapshot nor the desk's", async () => {
  await mint(account.address, U(10));
  const dead = await hanging();
  try {
    const slow = createPublicClient({ chain: chains.chain, transport: http(dead.url, { timeout: 15_000 }) }) as PublicClient;
    const beside = open({ readers: [...readersOf([dead.url]), ...readers()], chains: { ...chains, reads: slow } });
    const started = Date.now();
    await beside.refresh();
    assert.ok(Date.now() - started < 6_000, `read in ${Date.now() - started} ms`);
    assert.equal(beside.room(U(10), { client: paidClient() }), null, "and a hire is taken");
    const quick = quickReads({ chain: chains.chain, urls: [dead.url, w.url] });
    const asked = Date.now();
    assert.equal(await quick.getBalance({ address: account.address }), parseEther("1"));
    assert.ok(Date.now() - asked < 4_000, `answered by the next endpoint in ${Date.now() - asked} ms`);
  } finally {
    dead.stop();
  }
});

test("at boot, an endpoint that cannot serve balances behind the safe block is not a reader, and a silent one may still be", async () => {
  await test_.mine({ blocks: 80 });
  const local = http(w.url)({ chain: chains.chain });
  const head = await w.reads.getBlockNumber({ cacheTime: 0 });
  const reader = (answer: (method: string, params: unknown[] | undefined) => unknown) => createPublicClient({ chain: chains.chain, transport: custom({ request: async ({ method, params }: { method: string; params?: unknown[] }) => answer(method, params) ?? local.request({ method, params } as never) }, { retryCount: 0 }) }) as PublicClient;
  // Holds balances to the safe block and a few blocks past it, as Robinhood Chain's public endpoint does on some days.
  const shallow = reader((method, params) => { if (method === "eth_getBalance" && BigInt(params![1] as string) < head - 40n) throw Object.assign(new Error("historical state is not available"), { code: -32000 }); });
  const other = reader((method) => (method === "eth_chainId" ? "0x1" : undefined));
  const dead = await hanging();
  try {
    const all = [readers()[0]!, shallow, other, readersOf([dead.url])[0]!];
    const { able, refused, silent } = await serving(all, { chainId: 31337, address: account.address, tries: 1 });
    assert.deepEqual([refused, silent], [[1, 2], [3]]);
    assert.deepEqual(able, [all[0], all[3]]);
  } finally {
    dead.stop();
  }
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
    termsOf: (task: TaskRow) => ({ review: { ...(JSON.parse(store.quotes.get(task.quote_id)!.terms) as Terms).review, workerBond: String(bonds.get(task.id) ?? 0n), bondAfterFunding: true } }) as Terms,
    needs: async () => needs,
    desk,
    gas,
    now,
  };
}

after(() => {
  journal?.close();
  rmSync(dir, { recursive: true, force: true });
});
