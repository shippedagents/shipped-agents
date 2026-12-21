import { after, before, test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createTestClient, createWalletClient, http, type Abi, type Address, type Hash } from "viem";
import { engagementRegistryAbi } from "../src/abi/engagement-registry.ts";
import { engagementRegistryBytecode } from "../src/abi/engagement-registry.bytecode.ts";
import { agentPool, gasFee, registrationUri, seatGas, type AgentPool } from "../src/agents.ts";
import { chainOf, IDENTITY_REGISTRY, type Chains } from "../src/chain.ts";
import { DEV_PRICES, loadConfig, type Config } from "../src/config.ts";
import { openEnclave } from "../src/enclave.ts";
import { evidenceHashOf, serialize, type EvidenceDocument } from "../src/evidence.ts";
import { fundingNeeds } from "../src/funding.ts";
import { keystore } from "../src/keystore.ts";
import { logger } from "../src/log.ts";
import { readRegistry } from "../src/registry.ts";
import { openRefunds } from "../src/refunds.ts";
import { openStore, type Store } from "../src/store.ts";
import { world, type World } from "./anvil.ts";
import { identity8004Abi, identity8004Runtime } from "./fixtures/identity8004.ts";

let w: World;
let dir: string;
let store: Store;
let pool: AgentPool;
let chains: Chains;
let config: Config;
let registry: Address;
const lines: { level: string; msg: string; agent?: string; wallet?: string; error?: { message?: string } }[] = [];
const test8004 = () => createTestClient({ mode: "anvil", chain: chainOf(31337, [w.url]), transport: http(w.url) });
const identities = () => w.reads.readContract({ address: IDENTITY_REGISTRY, abi: identity8004Abi, functionName: "count" });

before(async () => {
  w = await world();
  const node = test8004();
  await node.setCode({ address: IDENTITY_REGISTRY, bytecode: identity8004Runtime });
  const chain = chainOf(31337, [w.url]);
  const writer = (account: Parameters<Chains["writer"]>[0]) => createWalletClient({ account, chain, transport: http(w.url), pollingInterval: 20 });
  const hash = await writer(w.accounts.desk).deployContract({ abi: engagementRegistryAbi as Abi, bytecode: engagementRegistryBytecode, args: [IDENTITY_REGISTRY] } as never);
  registry = (await w.reads.waitForTransactionReceipt({ hash })).contractAddress!;
  dir = mkdtempSync(join(tmpdir(), "sa-agents-"));
  config = loadConfig({ ...DEV_PRICES, SA_DEV: "1", SA_DATA_DIR: dir, SA_CHAIN_ID: "31337", SA_RPC_URL: w.url, SA_ENGAGEMENT_REGISTRY: registry, SA_PUBLIC_URL: "http://desk.test", SA_IDLE_SEATS: "1" });
  const enclave = await openEnclave({ dataDir: dir, dev: true });
  store = openStore(dir);
  chains = { chain, urls: [w.url], reads: w.reads, writer };
  pool = agentPool({ config, chains, keys: keystore(dir, enclave.sealer), enclave, store, desk: w.accounts.desk, log: logger({ write: (line) => void lines.push(JSON.parse(line)) }) });
});

after(() => {
  store?.close();
  w?.stop();
  rmSync(dir, { recursive: true, force: true });
});

test("evidence stored without its hash on chain is recorded again, and one agent that fails does not stop the rest", async () => {
  const node = test8004();
  await pool.keep();
  const waiting = store.pending.list();
  assert.deepEqual(waiting.map((p) => p.kind), ["pool", "seat"], "both wallets wait for gas");
  for (const p of waiting) await node.setBalance({ address: p.wallet as Address, value: 10n ** 18n });
  await pool.keep();
  // Both register at once, so either may hold the first id.
  const [first, second] = (["pool", "seat"] as const).map((kind) => store.agents.list().find((a) => a.kind === kind));
  const reader = readRegistry(w.reads, registry);
  for (const row of [first!, second!]) {
    const agentId = BigInt(row.agent_id);
    assert.equal(await w.reads.readContract({ address: IDENTITY_REGISTRY, abi: identity8004Abi, functionName: "tokenURI", args: [agentId] }), registrationUri(config, agentId));
    assert.equal(await reader.providerOf(agentId), w.accounts.desk.address);
    assert.equal((await reader.runtimeOf(agentId))?.evidenceHash, evidenceHashOf(row.evidence!));
  }

  const proof = JSON.parse(first!.evidence!);
  const expired = { ...first!, evidence: JSON.stringify({ ...proof, createdAt: 1 }) };
  assert.equal(pool.expiredForCleanup(first!), false);
  assert.equal(pool.expiredForCleanup(expired), true);
  assert.equal(pool.ready(expired), false);
  for (const change of [{ createdAt: 0 }, { createdAt: -1 }, { createdAt: "1" }, { createdAt: 1, composeHash: "other" }]) {
    assert.equal(pool.expiredForCleanup({ ...expired, evidence: JSON.stringify({ ...proof, ...change }) }), false);
  }
  assert.equal(pool.ready(second!), true);
  const original = pool.deskWrites.setRuntime;
  pool.deskWrites.setRuntime = async () => { throw new Error("Runtime submission failed."); };
  try {
    store.db.prepare("update agents set evidence = null where agent_id = ?").run(second!.agent_id);
    await assert.rejects(pool.attest(BigInt(second!.agent_id), second!.wallet as Address), /submission failed/);
    assert.equal(store.agents.get(second!.agent_id)!.evidence, null);
    assert.equal(pool.pick("seat"), null, "an agent cannot be hired before its first confirmed runtime");
  } finally {
    pool.deskWrites.setRuntime = original;
  }

  // Older desks could serve a document whose hash never reached the registry.
  const doc = JSON.parse(second!.evidence!) as EvidenceDocument;
  const unrecorded = serialize({ ...doc, createdAt: doc.createdAt - 60 });
  store.agents.setEvidence(second!.agent_id, unrecorded);
  assert.equal(pool.pick("seat"), null, "an altered document must be recorded before a seat is offered");
  // The first agent's renewal fails every pass: the wallet on record is not the one the registry binds.
  store.agents.setEvidence(first!.agent_id, JSON.stringify({ ...JSON.parse(first!.evidence!), createdAt: 1 }));
  store.db.prepare("update agents set wallet = ? where agent_id = ?").run("0x000000000000000000000000000000000000dEaD", first!.agent_id);

  lines.length = 0;
  await pool.keep();
  assert.deepEqual(lines.filter((l) => l.level === "error").map((l) => [l.msg, l.agent]), [["pool: agent not attested", first!.agent_id]]);
  assert.equal(pool.pick("pool"), null, "old evidence cannot keep an agent available after renewal failed");
  assert.equal(pool.pick("seat")?.row.agent_id, second!.agent_id, "a confirmed renewal restores availability");
  const renewed = store.agents.get(second!.agent_id)!.evidence!;
  assert.notEqual(renewed, unrecorded, "the agent was attested again");
  assert.equal((await reader.runtimeOf(BigInt(second!.agent_id)))?.evidenceHash, evidenceHashOf(renewed), "the registry holds the hash of what is served");

  // Every runtime recorded is kept with its transaction, newest first, so a report from an earlier one can be checked.
  const kept = store.agents.runtimes(second!.agent_id);
  assert.equal(kept[0]?.evidence, renewed, "the runtime recorded last comes first");
  assert.ok(kept.some((r) => r.evidence === second!.evidence), "and the first one is kept");
  for (const r of kept) {
    const receipt = await w.reads.getTransactionReceipt({ hash: r.tx as Hash });
    assert.equal(receipt.blockNumber, BigInt(r.block));
    assert.equal(r.evidence_hash, evidenceHashOf(r.evidence));
  }
  assert.ok(!kept.some((r) => r.evidence === unrecorded), "evidence never recorded on chain is not kept as recorded");
});

test("a registration whose receipt was not seen is found on the next pass, never registered twice", async () => {
  const node = test8004();
  const owner = await w.reads.readContract({ address: IDENTITY_REGISTRY, abi: identity8004Abi, functionName: "ownerOf", args: [1n] });
  store.db.prepare("update agents set wallet = ? where agent_id = '1'").run(owner);
  const seat = store.agents.list().find((r) => r.kind === "seat")!;
  store.agents.setStatus(seat.agent_id, "reserved");
  await pool.keep();
  const [pending] = store.pending.list();
  assert.equal(pending?.kind, "seat", "a new seat wallet waits for gas");
  await node.setBalance({ address: pending!.wallet as Address, value: 10n ** 18n });

  process.env.SA_RECEIPT_TIMEOUT_MS = "1500";
  await node.setAutomine(false);
  lines.length = 0;
  await pool.keep().finally(async () => {
    await node.mine({ blocks: 1 });
    await node.setAutomine(true);
    delete process.env.SA_RECEIPT_TIMEOUT_MS;
  });
  assert.ok(lines.some((l) => l.level === "error" && l.msg === "pool: agent not provisioned"), "the lost receipt is logged");
  assert.equal(store.agents.list().length, 2, "nothing is recorded before the receipt is seen");

  await pool.keep();
  assert.equal(await identities(), 3n, "one identity per wallet");
  assert.deepEqual(store.pending.list(), []);
  const added = store.agents.list().find((r) => r.wallet === pending!.wallet)!;
  const agentId = BigInt(added.agent_id);
  assert.equal(await w.reads.readContract({ address: IDENTITY_REGISTRY, abi: identity8004Abi, functionName: "tokenURI", args: [agentId] }), registrationUri(config, agentId), "the URI is set on the identity it found");
  assert.equal((await readRegistry(w.reads, registry).runtimeOf(agentId))?.evidenceHash, evidenceHashOf(added.evidence!));
});

test("a wallet rotation waits for the agent's work in flight, and says how much there is", async () => {
  const agent = store.agents.list()[0]!.agent_id;
  const task = (id: string) => store.tasks.add({ id, product: "run", quote_id: `quote-${id}`, engagement_id: null, agent_id: agent, client: w.accounts.desk.address, job_id: null, payment_key: null, signature: null, parent: null, brief: null, state: "working" });
  task("busy-1");
  await assert.rejects(pool.rotate(agent), { code: "busy", message: `Agent ${agent} has 1 task in flight or waiting for a reviewer. Rotate it once the task finishes.` });
  task("busy-2");
  await assert.rejects(pool.rotate(agent), { code: "busy", message: `Agent ${agent} has 2 tasks in flight or waiting for a reviewer. Rotate it once they finish.` });
  for (const id of ["busy-1", "busy-2"]) store.tasks.update(id, { state: "delivered" });
  store.tasks.add({ id: "bonded", product: "job", quote_id: "bonded-quote", engagement_id: "1", agent_id: agent, client: w.accounts.desk.address, job_id: "1", payment_key: null, signature: null, parent: null, brief: null, state: "awaiting_funds" });
  for (const state of ["awaiting_funds", "working", "delivered"] as const) {
    store.tasks.update("bonded", { state });
    await assert.rejects(pool.rotate(agent), { code: "busy" });
  }
  store.tasks.update("bonded", { released_at: 1 });
  await assert.rejects(pool.rotate(agent), { code: "busy" }, "acceptance seen, collection or sweep still outstanding");
  store.tasks.move("bonded", "delivered", "paid", { outcome: "accepted" });
  // A refund order the agent's wallet signed draws on that wallet until it is paid or cancelled.
  openRefunds(store.db).offer("busy-1", agent, { amount: "1", parts: [2], delivery: 1 } as never, 1);
  await assert.rejects(pool.rotate(agent), { code: "busy", message: `Agent ${agent}'s wallet has a refund for a hire's failed parts out: it is paid or cancelled first. Rotate it once that is done.` });
  openRefunds(store.db).end("busy-1", 1, "void", null, 2);
});

test("from its start a wallet rotation keeps the agent from new work and expires its open quotes, which name the old wallet", async () => {
  const seat = pool.pick("seat")!.row.agent_id;
  const quote = (id: string) => store.quotes.add({ id, product: "seat", agent_id: seat, client: w.accounts.clientA.address, caller: null, terms: "{}", terms_hash: `0x${id.padStart(64, "0")}`, message: "{}", price: "1", expires_at: Math.floor(Date.now() / 1000) + 3_600 });
  quote("a1");
  quote("b2");
  // This agent's identity cannot move on this chain's stand-in registry, so the rotation stops after it has begun.
  const rotation = pool.rotate(seat);
  assert.equal(pool.rotating(seat), true);
  assert.notEqual(pool.pick("seat")?.row.agent_id, seat, "no quote names it while its wallet moves");
  assert.deepEqual(store.quotes.openFor(seat), [], "and its open quotes expired");
  await assert.rejects(rotation);
  assert.equal(pool.rotating(seat), true, "a rotation that stopped partway keeps it from new work until it is run again");
  assert.deepEqual(pool.rotations().map((r) => r.agentId), [seat], "and is listed for the alerts loop");
});

/**
 * A pass of the pool, then one more when it left a seat behind. A seat whose registration or evidence fails is logged
 * and tried again on the next pass, and no client is offered it meanwhile; every seat left behind has to have logged
 * why, and what was logged goes with the test's output.
 */
async function passes(t: TestContext, wallets: readonly string[], what: string) {
  lines.length = 0;
  await pool.keep();
  const behind = wallets.filter((wallet) => {
    const row = store.agents.byWallet(wallet);
    return !row || !pool.ready(row);
  });
  if (!behind.length) return 0;
  const errors = lines.filter((l) => l.level === "error");
  t.diagnostic(`${what}: ${behind.length} of ${wallets.length} seats waited for a second pass: ${JSON.stringify(errors.map((l) => ({ msg: l.msg, wallet: l.wallet, agent: l.agent, error: l.error?.message })))}`);
  for (const wallet of behind) {
    const id = store.agents.byWallet(wallet)?.agent_id;
    assert.ok(errors.some((l) => l.wallet === wallet || (id !== undefined && l.agent === id)), `seat ${wallet} was left behind with no error logged`);
  }
  await pool.keep();
  return behind.length;
}

test("a hundred idle seats register on the gas they are sent, several at a time, and a new release attests them all", { timeout: 180_000 }, async (t) => {
  const node = test8004();
  config.idleSeats = 100;
  const had = store.agents.idle("seat").length;
  await pool.keep();
  const waiting = pool.waiting().filter((p) => p.kind === "seat");
  assert.equal(waiting.length, 100 - had, "one wallet waits for each seat missing");
  const funded = waiting.slice(0, -1).map((p) => p.wallet);
  for (const address of funded) await node.setBalance({ address, value: seatGas("new", await gasFee(w.reads)) });
  const ready = () => store.agents.idle("seat").filter((row) => funded.includes(row.wallet as Address) && pool.ready(row)).length;
  let open = 0;
  let most = 0;
  // The first evidence fails once, so the pass after it is always exercised.
  let failOnce = true;
  const { setRuntime } = pool.deskWrites;
  pool.deskWrites.setRuntime = async (...args) => {
    if (failOnce) {
      failOnce = false;
      throw new Error("Runtime submission failed once.");
    }
    most = Math.max(most, ++open);
    return setRuntime(...args).finally(() => open--);
  };
  try {
    assert.ok(await passes(t, funded, "registration") >= 1, "the seat whose evidence failed waited for the next pass");
    assert.equal(ready(), funded.length, "every funded seat is ready after its pass, or the next for one whose pass failed and logged why");
    assert.deepEqual(pool.waiting().map((p) => p.wallet), [waiting.at(-1)!.wallet], "and the one without gas waits");
    assert.ok(most > 1 && most <= 8, `${most} at a time`);
    const fee = await gasFee(w.reads);
    for (const address of funded) assert.ok((await w.reads.getBalance({ address })) >= seatGas("registered", fee), "what registering leaves is enough for an idle seat");

    const seats = funded.map((address) => ({ id: 1n, row: { ...store.agents.byWallet(address)!, status: "active" as const }, account: { address } }));
    const fleet = { waiting: () => [], all: () => seats } as never;
    const needs = await fundingNeeds({ config, chains, pool: fleet, desk: w.accounts.desk.address });
    assert.deepEqual(needs.filter((n) => n.agent === "seat"), [], "nor does any of them need a top-up once all are hired");

    for (const row of store.agents.idle("seat")) store.agents.setEvidence(row.agent_id, JSON.stringify({ ...JSON.parse(row.evidence!), composeHash: `0x${"99".repeat(32)}` }));
    assert.equal(ready(), 0, "evidence from other code offers no seat");
    await passes(t, funded, "renewal");
    assert.equal(ready(), funded.length, "a new release attests them all, a seat whose renewal failed on the next pass");
  } finally {
    pool.deskWrites.setRuntime = setRuntime;
    config.idleSeats = 1;
  }
});
