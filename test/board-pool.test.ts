import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getAddress, zeroHash, type Address, type PrivateKeyAccount } from "viem";
import { agentPool, MIN_GAS, type AgentPool } from "../src/agents.ts";
import { IDENTITY_REGISTRY, type Chains } from "../src/chain.ts";
import { DEV_PRICES, loadConfig } from "../src/config.ts";
import { createDesk, type DeskDeps } from "../src/desk.ts";
import type { Enclave } from "../src/enclave.ts";
import { evidenceHashOf } from "../src/evidence.ts";
import type { Keystore } from "../src/keystore.ts";
import { bindingOf } from "../src/registry.ts";
import { openStore } from "../src/store.ts";

const address = (byte: string) => getAddress("0x" + byte.repeat(20));
const board = { agentId: "7", wallet: address("ab") };
const client = address("cc");
const request = { product: "run", client, docsUrl: "https://docs.example.com/start", brief: "Identify the three hardest parts of getting started." };

function setup(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "board-pool-"));
  const store = openStore(dir);
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  const desk = { type: "local", address: address("dd") } as PrivateKeyAccount;
  const config = loadConfig({ ...DEV_PRICES, SA_DEV: "1", SA_DATA_DIR: dir, SA_ENGAGEMENT_REGISTRY: address("ee"), SA_IDLE_SEATS: "0" });
  const evidence = JSON.stringify({ composeHash: zeroHash, createdAt: Math.floor(Date.now() / 1000) });
  const enclave = { mode: "tdx", composeHash: zeroHash, evidence: async () => evidence } as unknown as Enclave;
  const accounts = new Map<string, Address>();
  const keys = {
    create: (key: string) => {
      accounts.set(key, address("ff"));
      return { address: accounts.get(key) };
    },
    load: (key: string) => ({ type: "local", address: accounts.get(key) }),
  } as unknown as Keystore;
  let registered = false;
  const reads = {
    getBalance: async () => registered ? MIN_GAS : 0n,
    getTransactionCount: async () => 1,
    getBlockNumber: async () => 50n,
    getLogs: async () => [{ args: { agentId: 8n } }],
    readContract: async ({ functionName }: { functionName: string }) => {
      if (functionName === "tokenURI") return "https://desk.example/agents/8/registration.json";
      if (functionName === "providerOf") return desk.address;
      if (functionName === "bindingOf") return bindingOf(config.chainId, IDENTITY_REGISTRY, 8n, address("ff"));
      assert.equal(functionName, "runtimeOf");
      return ["tdx", zeroHash, evidenceHashOf(evidence), zeroHash, 1n];
    },
  };
  const chains = { reads, writer: () => ({}), urls: ["http://localhost"] } as unknown as Chains;
  function add(id: string, wallet: Address) {
    const key = "agent-" + id;
    accounts.set(key, wallet);
    store.agents.add({ agent_id: id, wallet, key_name: key, kind: "pool", status: "idle" });
    store.agents.setEvidence(id, evidence);
    return store.agents.get(id)!;
  }
  const row = add(board.agentId, board.wallet);
  const open = (dedicated?: typeof board) => agentPool({ config, chains, keys, enclave, store, desk, dedicated });
  const quote = (pool: AgentPool) => createDesk({ config, chains, store, pool, provider: desk.address } as unknown as DeskDeps).quote;
  return { store, row, open, add, quote, registered: () => { registered = true; } };
}

test("board enrollment takes the worker out of desk quotes without replacing its identity", async t => {
  const { open, row, store, registered, quote } = setup(t);
  const original = open();
  await original.keep();
  assert.equal(original.pick("pool")?.id, 7n);
  assert.equal(original.boardReady(row), false);
  const before = quote(original);
  const existing = await before(request, "test", { admitted: true });
  const accepted = await before(request, "test", { admitted: true });
  assert.equal(store.quotes.accept(accepted.terms.quoteId), true);

  const pool = open(board);
  assert.equal(store.quotes.get(existing.terms.quoteId)?.status, "open", "constructing an unverified pool cannot revoke quotes");
  assert.equal(store.quotes.get(accepted.terms.quoteId)?.status, "accepted");
  assert.equal(pool.boardReady(row), false);
  await pool.keep();
  assert.equal(pool.boardReady(row), true);
  assert.equal(pool.ready(row), false);
  assert.equal(pool.pick("pool"), null);
  const ask = quote(pool);
  await assert.rejects(ask(request, "test", { admitted: true }), { code: "no_agent" });
  await assert.rejects(ask({ ...request, agent: "7" }, "test", { admitted: true }), { code: "agent_unavailable" });
  const [pending] = store.pending.list();
  assert.deepEqual(pool.waiting(), [{ wallet: pending!.wallet, kind: "pool" }]);
  await pool.keep();
  assert.deepEqual(store.pending.list(), [pending]);

  store.pending.registering(pending!.key_name, 42);
  registered();
  const attest = t.mock.method(pool.deskWrites, "setRuntime", async () => ({ transactionHash: zeroHash, blockNumber: 50n }));
  await pool.keep();
  await pool.keep();
  const normal = store.agents.get("8")!;
  assert.equal(normal.wallet, pending!.wallet);
  assert.equal(attest.mock.callCount(), 1);
  assert.deepEqual(pool.waiting(), []);
  assert.equal(pool.pick("pool")?.id, 8n);
  assert.equal(pool.boardReady(normal), false);
  assert.equal((await ask(request, "test", { admitted: true })).terms.agentId, "8");
  await assert.rejects(ask({ ...request, agent: "7" }, "test", { admitted: true }), { code: "agent_unavailable" });
  assert.equal((await ask({ ...request, agent: "8" }, "test", { admitted: true })).terms.agentId, "8");
});

test("neither side of a mismatched board identity can be selected, funded or rotated for the desk", async t => {
  const { open, row, store, add } = setup(t);
  const alias = board.wallet.toLowerCase() as Address;
  const pool = open({ ...board, wallet: alias });
  store.pending.add("wrong", alias, "pool");
  await pool.keep();
  assert.equal(pool.boardReady(row), true);
  assert.deepEqual(pool.waiting(), [{ wallet: address("ff"), kind: "pool" }]);
  assert.equal(pool.boardReady({ ...row, kind: "seat" }), false);
  assert.equal(pool.boardReady({ ...row, wallet: address("bc") }), false);
  assert.equal(pool.ready({ ...row, wallet: address("bc") }), false);
  assert.equal(pool.boardReady({ ...row, status: "retired" }), false);
  await assert.rejects(pool.attest(7n, address("bc")), /board assignment/);
  await assert.rejects(pool.attest(8n, alias), /board assignment/);
  await assert.rejects(pool.rotate("7"), { code: "busy" });
  assert.deepEqual(pool.rotations(), []);
  store.db.prepare("insert into wallet_rotations values (?, ?, ?, ?)").run("7", "agent-7", "next", 1);
  assert.equal(pool.boardReady(row), false);
  store.db.exec("delete from wallet_rotations");

  const duplicate = add("8", alias);
  await pool.keep();
  assert.equal(pool.boardReady(row), false);
  assert.equal(pool.boardReady(duplicate), false);
  assert.equal(pool.ready(duplicate), false);
  assert.equal(pool.pick("pool"), null);
  await assert.rejects(pool.rotate("8"), { code: "busy" });
  add("07", address("bc"));
  await assert.rejects(pool.rotate("07"), { code: "busy" });
  assert.deepEqual(pool.rotations(), []);
});
