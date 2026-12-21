import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { getAddress, keccak256, numberToHex, toHex, zeroHash, type Address, type PrivateKeyAccount } from "viem";
import { agentPool, byLoad, MIN_GAS } from "../src/agents.ts";
import { openRevisions } from "../src/revisions.ts";
import { DEEDS, IDENTITY_REGISTRY, USDG, type Chains } from "../src/chain.ts";
import { DEV_PRICES, loadConfig } from "../src/config.ts";
import type { Enclave } from "../src/enclave.ts";
import { evidenceHashOf } from "../src/evidence.ts";
import type { Keystore } from "../src/keystore.ts";
import { bindingOf } from "../src/registry.ts";
import { openStore, type Store } from "../src/store.ts";
import { deskWorld } from "./desk-world.ts";

const address = (n: number) => getAddress(numberToHex(n, { size: 20 }));

function setup(t: TestContext, env: Record<string, string>) {
  const dir = mkdtempSync(join(tmpdir(), "pool-agents-"));
  const store = openStore(dir);
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  const desk = { type: "local", address: address(0xdd) } as PrivateKeyAccount;
  const configOf = (over: Record<string, string>) => loadConfig({ ...DEV_PRICES, SA_DEV: "1", SA_DATA_DIR: dir, SA_ENGAGEMENT_REGISTRY: address(0xee), SA_IDLE_SEATS: "0", ...over });
  const config = configOf(env);
  const evidence = JSON.stringify({ composeHash: zeroHash, createdAt: Math.floor(Date.now() / 1000) });
  const enclave = { mode: "tdx", composeHash: zeroHash, evidence: async () => evidence } as unknown as Enclave;
  const accounts = new Map<string, Address>();
  let made = 0x100;
  const keys = {
    create: (key: string) => {
      accounts.set(key, address(made++));
      return { address: accounts.get(key) };
    },
    load: (key: string) => ({ type: "local", address: accounts.get(key) }),
  } as unknown as Keystore;
  const balances = new Map<Address, bigint>();
  const reads = {
    getCode: async () => undefined,
    getBalance: async ({ address }: { address: Address }) => balances.get(address) ?? 0n,
    getTransactionCount: async () => 1,
    getBlockNumber: async () => 50n,
    getLogs: async ({ args }: { args: { owner: Address } }) => [{ args: { agentId: BigInt(args.owner) } }],
    readContract: async ({ functionName, args }: { functionName: string; args: [bigint] }) => {
      if (functionName === "tokenURI") return `https://desk.test/agents/${args[0]}/registration.json`;
      if (functionName === "providerOf") return desk.address;
      if (functionName === "bindingOf") return bindingOf(config.chainId, IDENTITY_REGISTRY, args[0], address(Number(args[0])));
      assert.equal(functionName, "runtimeOf");
      return ["tdx", zeroHash, evidenceHashOf(evidence), zeroHash, 1n];
    },
  };
  const chains = { reads, writer: () => ({}), urls: ["http://localhost"] } as unknown as Chains;
  const add = (id: string) => {
    accounts.set(`agent-${id}`, address(Number(id)));
    store.agents.add({ agent_id: id, wallet: address(Number(id)), key_name: `agent-${id}`, kind: "pool", status: "idle" });
    store.agents.setEvidence(id, evidence);
  };
  const poolWith = (over: Record<string, string>, dedicated?: { agentId: string; wallet: Address }) => agentPool({ config: configOf(over), chains, keys, enclave, store, desk, dedicated });
  return { store, add, balances, pool: agentPool({ config, chains, keys, enclave, store, desk }), poolWith };
}

const quoted = (store: Store, agentId: string) => {
  const id = randomUUID();
  store.quotes.add({ id, product: "run", agent_id: agentId, client: address(0xcc), caller: "test", terms: "{}", terms_hash: keccak256(toHex(id)), message: "{}", price: "0", expires_at: Math.floor(Date.now() / 1000) + 600 });
  return id;
};

const working = (store: Store, agentId: string, state: "working" | "delivered" = "working") => {
  const quoteId = quoted(store, agentId);
  store.quotes.accept(quoteId);
  const id = randomUUID();
  store.tasks.add({ id, product: "run", quote_id: quoteId, engagement_id: null, agent_id: agentId, client: address(0xcc), job_id: null, payment_key: null, signature: "0x", parent: null, brief: null, state });
  return id;
};

test("the desk keeps SA_POOL_AGENTS pool agents, with a wallet waiting for gas for each one missing and no more", async (t) => {
  const { store, add, pool } = setup(t, { SA_POOL_AGENTS: "5" });
  add("7");
  add("8");
  await pool.keep();
  const waiting = pool.waiting();
  assert.equal(waiting.length, 3);
  assert.ok(waiting.every((w) => w.kind === "pool"));
  assert.equal(new Set(waiting.map((w) => w.wallet)).size, 3);
  await pool.keep();
  assert.deepEqual(pool.waiting(), waiting, "a pass reuses the waiting wallets");
  store.agents.setStatus("8", "retired");
  await pool.keep();
  assert.equal(pool.waiting().length, 4, "a retired agent is replaced");
});

test("a lower SA_POOL_AGENTS, or an earlier release's count, lists no waiting wallet it would never register", async (t) => {
  const { add, pool, poolWith } = setup(t, { SA_POOL_AGENTS: "5" });
  add("7");
  add("8");
  await pool.keep();
  assert.equal(pool.waiting().length, 3);
  assert.equal(poolWith({ SA_POOL_AGENTS: "3" }).waiting().length, 1);
  assert.deepEqual(poolWith({ SA_POOL_AGENTS: "2" }).waiting(), []);
  assert.deepEqual(poolWith({}).waiting(), [], "the default of one asks for none while two agents exist");
});

test("one pool agent stays the default", async (t) => {
  const empty = setup(t, {});
  await empty.pool.keep();
  assert.deepEqual(empty.pool.waiting().map((w) => w.kind), ["pool"]);
  const one = setup(t, {});
  one.add("7");
  await one.pool.keep();
  assert.deepEqual(one.pool.waiting(), []);
  assert.throws(() => setup(t, { SA_POOL_AGENTS: "0" }), /SA_POOL_AGENTS is a whole number from 1 to 200\./);
  assert.throws(() => setup(t, { SA_POOL_AGENTS: "201" }), /SA_POOL_AGENTS is a whole number from 1 to 200\./);
  assert.throws(() => setup(t, { SA_IDLE_SEATS: "1001" }), /SA_IDLE_SEATS is a whole number from 0 to 1000\./);
});

test("a thousand seats can wait for registration alongside a hundred job agents", async (t) => {
  const { pool } = setup(t, { SA_IDLE_SEATS: "1000", SA_MAX_SEATS: "1000", SA_POOL_AGENTS: "100" });
  await pool.keep();
  const waiting = pool.waiting();
  assert.equal(waiting.filter((a) => a.kind === "seat").length, 1000);
  assert.equal(waiting.filter((a) => a.kind === "pool").length, 100);
  assert.equal(new Set(waiting.map((a) => a.wallet)).size, 1100);
  await pool.keep();
  assert.deepEqual(pool.waiting(), waiting);
});

test("200 pool identities reuse pending wallets across restarts and route work apart from seats and the board", async (t) => {
  const { add, store, balances, poolWith } = setup(t, {});
  const board = { agentId: "7", wallet: address(7) };
  add(board.agentId);
  const settings = { SA_POOL_AGENTS: "200", SA_IDLE_SEATS: "1" };
  const initial = poolWith(settings, board);
  const pending = t.mock.method(store.pending, "list");
  await initial.keep();
  assert.equal(pending.mock.callCount(), 1);
  const waiting = initial.waiting();
  const wallets = waiting.filter((p) => p.kind === "pool");
  const seat = waiting.find((p) => p.kind === "seat")!;
  assert.equal(new Set(wallets.map((p) => p.wallet)).size, 200);
  assert.equal(waiting.length, 201);
  assert.equal(initial.pick("pool"), null);
  assert.ok(initial.boardReady(store.agents.get(board.agentId)!));

  // Recover registrations whose receipts were lost. A smaller pool must leave the surplus wallets alone.
  for (const row of store.pending.list()) store.pending.registering(row.key_name, 42);
  for (const { wallet } of wallets) balances.set(wallet, MIN_GAS);
  const short = wallets[132]!;
  balances.set(short.wallet, MIN_GAS - 1n);
  const reduced = poolWith({ ...settings, SA_POOL_AGENTS: "133" }, board);
  const receipts = t.mock.method(reduced.deskWrites, "setRuntime", async () => ({ transactionHash: zeroHash, blockNumber: 50n }));
  assert.deepEqual(reduced.waiting(), [...wallets.slice(0, 133), seat]);
  await reduced.keep();
  assert.equal(receipts.mock.callCount(), 132);
  assert.deepEqual(reduced.waiting(), [short, seat]);
  assert.equal(store.pending.list().length, 69);

  balances.set(short.wallet, MIN_GAS);
  const restored = poolWith(settings, board);
  const resumed = t.mock.method(restored.deskWrites, "setRuntime", async () => ({ transactionHash: zeroHash, blockNumber: 50n }));
  assert.deepEqual(restored.waiting(), [...wallets.slice(132), seat]);
  assert.equal(restored.pick("pool"), null, "a restart first checks the recorded evidence");
  await restored.keep();
  assert.equal(resumed.mock.callCount(), 68);
  assert.deepEqual(restored.waiting(), [seat]);
  assert.deepEqual(restored.failing(), []);

  const selected = new Set<Address>();
  for (let i = 0; i < 200; i++) {
    const agent = restored.pick("pool")!;
    selected.add(agent.account.address);
    quoted(store, agent.row.agent_id);
  }
  assert.deepEqual(selected, new Set(wallets.map((p) => p.wallet)));
  assert.equal(restored.pick("seat"), null);
});

test("a run goes to the least busy pool agent, then to the one with the fewest open quotes, then the first listed", async (t) => {
  const { store, add, pool } = setup(t, { SA_POOL_AGENTS: "3" });
  for (const id of ["7", "8", "9"]) add(id);
  await pool.keep();
  assert.equal(pool.pick("pool")?.row.agent_id, "7");
  working(store, "7");
  assert.equal(pool.pick("pool")?.row.agent_id, "8");
  quoted(store, "8");
  assert.equal(pool.pick("pool")?.row.agent_id, "9");
  assert.deepEqual(byLoad(store, store.agents.list()).map((r) => r.agent_id), ["9", "8", "7"]);
});

test("a revision under way counts as work, and an expired quote does not", async (t) => {
  const { store, add } = setup(t, {});
  for (const id of ["7", "8"]) add(id);
  const revisions = openRevisions(store.db);
  const delivered = working(store, "7", "delivered");
  assert.deepEqual(byLoad(store, store.agents.list()).map((r) => r.agent_id), ["7", "8"], "a delivered task is not work");
  revisions.ask({ task_id: delivered, n: 1, wallet: address(0xcc), role: "client", note: "Add the sources.", signed_at: 1, signature: "0x" });
  assert.deepEqual(byLoad(store, store.agents.list()).map((r) => r.agent_id), ["8", "7"], "a revision asked for is");
  store.quotes.add({ id: randomUUID(), product: "run", agent_id: "8", client: address(0xcc), caller: "test", terms: "{}", terms_hash: keccak256(toHex(randomUUID())), message: "{}", price: "0", expires_at: 1 });
  assert.deepEqual(byLoad(store, store.agents.list()).map((r) => r.agent_id), ["8", "7"], "an expired quote counts for nothing");
});

test("five pool agents each take a 5 USDG job on the same day, and a sixth waits for a day's room", async (t) => {
  const d = await deskWorld({ env: { SA_PRICE_JOB_MIN: "5", SA_PRICE_JOB_MAX: "5", SA_BOND_DAY: "0.5", SA_POOL_AGENTS: "5" } });
  t.after(() => d.stop());
  const agents: string[] = [];
  for (let i = 0; i < 5; i++) agents.push(await d.addAgent("pool"));
  for (const id of agents) await d.mint(d.store.agents.get(id)!.wallet as Address, 500_000n);
  await d.desk.refreshJobFunds();
  const reviewer = (await d.client()).address;
  const named: string[] = [];
  for (let i = 0; i < 5; i++) {
    const client = await d.client(5_000_000n);
    const request = { product: "job", client: client.address, reviewer, amount: "5", title: "Market scan", brief: "List the five largest sellers on Base with sources.", deadline: Math.floor(Date.now() / 1000) + 2 * 86_400 };
    named.push(String((await d.quote(request)).typedData.message.agentId));
  }
  assert.deepEqual([...named].sort(), [...agents].sort(), "five quotes at once name five different agents");
  for (const id of agents) {
    d.books(id).authorize(d.policy, d.store.agents.get(id)!.wallet as Address, { kind: "bond", agentId: id, scope: "task:day", client: null, mark: null, product: null, skill: null, purpose: "Worker bond on the job", chainId: d.config.chainId, asset: USDG, amount: 500_000n, to: DEEDS });
  }
  const client = await d.client(5_000_000n);
  const sixth = await d.post("/v1/quotes", { product: "job", client: client.address, reviewer, amount: "5", title: "Market scan", brief: "List the five largest sellers on Base with sources.", deadline: Math.floor(Date.now() / 1000) + 2 * 86_400 });
  assert.equal(sixth.status, 503);
  assert.equal(((await sixth.json()) as { error: string }).error, "agent_unavailable");
});
