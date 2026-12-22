import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import type { Address, Hash } from "viem";
import { agentPool } from "../src/agents.ts";
import { CHAIN_ID, IDENTITY_REGISTRY, SendError } from "../src/chain.ts";
import { bindingOf } from "../src/registry.ts";
import { spendingNow } from "../src/gas.ts";
import { reconcileRenewal } from "../src/release-reconcile.ts";
import { callOf, desk, doc, live, r20, registry, renewalWorld, wallet } from "./renewal-world.ts";

type Step = "refuse" | "mine" | "revert" | "lose" | "crash";

/**
 * The renewal's pool over a mock chain. The desk's sends are scripted: each signs through the renewal's guard as the
 * queued account does, at the chain's next nonce, and then is refused, mined, reverted, lost before any reader saw it,
 * or mined while the desk stops before recording it.
 */
function renewing(t: TestContext, count = 3) {
  const world = renewalWorld(t, count);
  let opened = world.open();
  const sent: { agent: string; hash: Hash; nonce: number; maxFee: bigint }[] = [];
  const build = (script: Step[] = []) => {
    const { guard, sign } = opened;
    const pool = agentPool({
      config: { publicUrl: world.config.publicUrl, engagementRegistry: registry, chainId: CHAIN_ID, env: {}, poolAgents: 1, idleSeats: 0, maxSeats: count, caps: [], prices: {} },
      chains: { reads: world.mock.reads, writer: () => ({}), urls: [] },
      store: world.store(), keys: {}, desk: { type: "local", address: desk as Address },
      enclave: { mode: "tdx", composeHash: live, evidence: async ({ agentId }: { agentId: bigint }) => doc(Number(agentId), live, Math.floor(Date.now() / 1000)) },
      release: guard, renewal: { enabled: () => true, resumed: () => false }, readers: () => world.mock.readers,
      reconcile: () => reconcileRenewal(guard, world.mock.readers, { desk, registry, quiet: 300, now: () => world.clock.now }),
    } as unknown as Parameters<typeof agentPool>[0]);
    pool.deskWrites.setRuntime = async (agentId: bigint) => {
      const step = script.shift() ?? "mine";
      const evidence = spendingNow()!.evidence!;
      const data = callOf(Number(agentId), evidence);
      const nonce = world.mock.chain.pending;
      const signedAt = world.clock.now;
      if (step === "lose") world.clock.now -= 200;
      const { hash, request } = await sign({ type: "eip1559", chainId: CHAIN_ID, to: registry, data, nonce, gas: 90_702n, maxFeePerGas: 1n, maxPriorityFeePerGas: 0n });
      world.clock.now = signedAt;
      sent.push({ agent: String(agentId), hash, nonce, maxFee: (request as { maxFeePerGas: bigint }).maxFeePerGas });
      if (step === "refuse") throw new SendError("rejected", hash, "The node refused the transaction: max fee per gas less than block base fee");
      world.mock.chain.hold(hash, nonce, data);
      if (step === "lose") {
        world.mock.chain.forget(hash);
        world.mock.chain.pending = world.mock.chain.latest;
        throw new SendError("unknown", hash, `Transaction ${hash} was sent and no receipt came. It may still land.`);
      }
      world.mock.chain.mine(hash, { status: step === "revert" ? "reverted" : "success", agent: Number(agentId), evidence });
      if (step === "revert") throw new SendError("reverted", hash, `setRuntime reverted in ${hash}`);
      if (step === "crash") throw new Error("the desk stopped before recording the receipt");
      return { transactionHash: hash, blockNumber: world.mock.chain.head - 2n } as never;
    };
    return { pool, guard };
  };
  return { world, sent, build, restart() {
    opened = world.reopen();
  } };
}

const evidenceOf = (world: ReturnType<typeof renewalWorld>, id: string) => JSON.parse(world.store().agents.get(id)!.evidence!).composeHash;

test("a proof the node refuses at broadcast frees its nonce, is rebid at once, and the renewal carries on", async (t) => {
  const { world, sent, build } = renewing(t);
  const { pool, guard } = build(["refuse", "mine", "mine", "mine"]);
  await pool.keep();
  assert.deepEqual(pool.failing(), []);
  for (const id of ["1", "2", "3"]) assert.equal(evidenceOf(world, id), live);
  assert.deepEqual(sent.map((s) => [s.agent, s.nonce]), [["1", 0], ["1", 0], ["2", 1], ["3", 2]]);
  // The refused version is dropped once another version at its nonce lands.
  assert.deepEqual(guard.versionsAt(0).map((v) => v.state).sort(), ["dropped", "mined"]);
  assert.equal(guard.count(), 3);
  assert.equal(guard.exposure(), 3n * 71_500n * 20_030_000n);
});

test("after a restart the renewal goes on where it stopped: a proof already on chain is recorded, never sent again", async (t) => {
  const { world, sent, build, restart } = renewing(t);
  const first = build(["mine", "crash"]);
  await first.pool.keep();
  assert.equal(evidenceOf(world, "1"), live);
  assert.notEqual(evidenceOf(world, "2"), live, "agent 2's proof landed, and the desk stopped before recording it");
  assert.equal(sent.length, 2);
  restart();
  const { pool, guard } = build(["mine"]);
  await pool.keep();
  assert.deepEqual(pool.failing(), []);
  for (const id of ["1", "2", "3"]) assert.equal(evidenceOf(world, id), live);
  assert.deepEqual(sent.map((s) => s.agent), ["1", "2", "3"], "agent 2 was settled from the chain, not sent again");
  assert.equal(guard.count(), 3);
  // A further pass with every proof current sends nothing.
  await pool.keep();
  assert.equal(sent.length, 3);
});

test("a registry that already holds this measurement's proof is read on two readers, and nothing is sent", async (t) => {
  const { world, sent, build, restart } = renewing(t, 1);
  const first = build(["mine"]);
  await first.pool.keep();
  // A restore from a backup taken after the proof landed but before the agent's record was written.
  world.store().agents.setEvidence("1", doc(1, r20));
  restart();
  const { pool } = build([]);
  pool.deskWrites.setRuntime = async () => assert.fail("a proof on chain must not be sent again");
  await pool.keep();
  assert.equal(evidenceOf(world, "1"), live);
  assert.equal(sent.length, 1);
});

test("a mined revert is booked, the renewal moves on to the next agent, and the reverted one is tried again", async (t) => {
  const { world, sent, build } = renewing(t);
  const { pool, guard } = build(["revert", "mine", "mine", "mine"]);
  await pool.keep();
  assert.match(pool.failing()[0]?.error ?? "", /reverted/);
  assert.equal(evidenceOf(world, "2"), live);
  assert.equal(evidenceOf(world, "3"), live);
  assert.equal(guard.reverts("1"), 1);
  await pool.keep();
  assert.equal(evidenceOf(world, "1"), live);
  assert.deepEqual(sent.map((s) => [s.agent, s.nonce]), [["1", 0], ["2", 1], ["3", 2], ["1", 3]]);
  assert.equal(guard.count(), 3);
});

test("a proof no reader ever saw is sent again at its nonce for at least a tenth more", async (t) => {
  const { world, sent, build } = renewing(t, 1);
  const { pool, guard } = build(["lose", "mine"]);
  await pool.keep();
  assert.match(pool.failing()[0]?.error ?? "", /may still land/);
  assert.equal(guard.lookup("1")?.nonce, 0);
  await pool.keep();
  assert.deepEqual(pool.failing(), []);
  assert.equal(evidenceOf(world, "1"), live);
  assert.deepEqual(sent.map((s) => s.nonce), [0, 0]);
  assert.ok(sent[1]!.maxFee >= (sent[0]!.maxFee * 11n) / 10n);
  assert.deepEqual(guard.versionsAt(0).map((v) => v.state).sort(), ["dropped", "mined"]);
});

test("before the operator starts the renewal the pool's pass holds: no read, no reconcile, no proof", async (t) => {
  const world = renewalWorld(t, 2);
  const { guard } = world.open();
  let touched = 0;
  const count = <T extends object>(target: T) => new Proxy(target, { get: (o, key) => (touched++, Reflect.get(o, key)) });
  const pool = agentPool({
    config: { publicUrl: world.config.publicUrl, engagementRegistry: registry, chainId: CHAIN_ID, env: {}, poolAgents: 1, idleSeats: 1, maxSeats: 2, caps: [], prices: {} },
    chains: { reads: count(world.mock.reads), writer: () => count({}), urls: [] },
    store: world.store(), keys: count({}), desk: { type: "local", address: desk as Address },
    enclave: { mode: "tdx", composeHash: live, evidence: async () => assert.fail("no proof before the start") },
    release: guard, renewal: { enabled: () => false, resumed: () => false }, readers: () => assert.fail("no readers before the start"),
    reconcile: () => assert.fail("no reconcile before the start"),
  } as unknown as Parameters<typeof agentPool>[0]);
  const before = touched;
  await pool.keep();
  assert.equal(touched, before);
  assert.deepEqual(pool.failing(), []);
  assert.equal(world.store().pending.list().length, 0, "no wallet is made for a new agent either");
  for (const id of ["1", "2"]) assert.notEqual(JSON.parse(world.store().agents.get(id)!.evidence!).composeHash, live);
});

test("a landed version left in another state is found from the registry's record and settled, not sent again", async (t) => {
  const { world, sent, build, restart } = renewing(t, 1);
  const first = build(["crash"]);
  await first.pool.keep();
  // A read that missed the receipt left the landed version dropped, and the desk stopped before recording it.
  world.store().db.prepare("update renewal_sends set state = 'dropped'").run();
  restart();
  const { pool, guard } = build([]);
  pool.deskWrites.setRuntime = async () => assert.fail("a proof on chain must not be sent again");
  await pool.keep();
  assert.deepEqual(pool.failing(), []);
  assert.equal(evidenceOf(world, "1"), live);
  assert.equal(guard.renewed("1"), true);
  assert.equal(sent.length, 1);
});

test("a registry record of this measurement that no version of the desk carries is recorded from the registry, and nothing is sent", async (t) => {
  const { world, sent, build } = renewing(t, 1);
  // As after a restore from a backup taken mid-renewal: the registry names a document the desk no longer holds.
  const lost = `0x${"ab".repeat(32)}` as const;
  world.mock.chain.runtimes.set("1", ["tdx", live, lost, bindingOf(CHAIN_ID, IDENTITY_REGISTRY, 1n, wallet(1)), 1n]);
  const { pool } = build([]);
  pool.deskWrites.setRuntime = async () => assert.fail("the registry already carries this measurement: nothing is sent");
  await pool.keep();
  assert.deepEqual(pool.failing(), []);
  assert.equal(sent.length, 0);
  const record = JSON.parse(world.store().agents.get("1")!.evidence!);
  assert.deepEqual([record.composeHash, record.recordedFrom, record.evidenceHash, record.createdAt], [live, "registry", lost, 0]);
  assert.equal(pool.ready(world.store().agents.get("1")!), false, "it takes no work until a refresh gives it a document the desk can serve");
  // Later passes of the renewal leave it as it is.
  await pool.keep();
  assert.equal(sent.length, 0);
  assert.deepEqual(pool.failing(), []);
});

test("while one proof is open the pass settles that agent first and makes or sends no other proof", async (t) => {
  const { world, build } = renewing(t, 4);
  const refuse = Array(6).fill("refuse") as Step[];
  const first = build([...refuse, "lose"]);
  const calls: string[] = [];
  const counted = (pool: typeof first.pool) => {
    const send = pool.deskWrites.setRuntime;
    pool.deskWrites.setRuntime = async (...args: Parameters<typeof send>) => {
      calls.push(String(args[0]));
      return send(...args);
    };
  };
  counted(first.pool);
  // Agents 1 and 2 are refused three times each and wait; agent 3's proof goes out and no reader ever sees it, so
  // nothing is made or sent for agent 4 behind it.
  await first.pool.keep();
  assert.deepEqual(calls.splice(0), ["1", "1", "1", "2", "2", "2", "3"]);
  assert.equal(first.guard.lookup("3")?.nonce, 0);
  const { pool, guard } = build(["mine", "mine", "mine", "mine"]);
  counted(pool);
  await pool.keep();
  assert.deepEqual(calls, ["3", "1", "2", "4"], "the open agent goes first, then the rest in the same pass");
  assert.deepEqual(pool.failing(), []);
  for (const id of ["1", "2", "3", "4"]) assert.equal(evidenceOf(world, id), live);
  assert.equal(guard.count(), 4);
});
