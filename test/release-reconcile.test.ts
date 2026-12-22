import assert from "node:assert/strict";
import { test } from "node:test";
import type { Hash, PublicClient } from "viem";
import { gasBook } from "../src/accounts.ts";
import { CHAIN_ID } from "../src/chain.ts";
import { evidenceHashOf, sha256Hex } from "../src/evidence.ts";
import { spending } from "../src/gas.ts";
import { reconcileRenewal } from "../src/release-reconcile.ts";
import { callOf, desk, doc, live, r21, registry, renewalWorld } from "./renewal-world.ts";

const evidenceUse = (n: number, evidence: string) => ({ purpose: "evidence", agentId: String(n), release: true, evidence, evidenceHash: evidenceHashOf(evidence) }) as const;

test("the stopped renewal's refused reservation is freed on two readers, and the renewal goes on at that nonce", async (t) => {
  // The state the desk stopped in: proofs landed through nonce 1655, and agent 27481's proof reserved at 1656, refused by
  // the node and never seen again. Both readers show 1656 as the mined and the pending nonce.
  const world = renewalWorld(t, 2, { firstNonce: 1656 });
  const store = world.store();
  gasBook(store.db);
  store.db.exec(`create table release_window (slot integer primary key check (slot = 1), measurement text not null, first_nonce integer not null);
    create table release_gas (agent_id text primary key, nonce integer not null unique, call text not null, evidence text not null,
      kind text not null, gas integer not null check (gas > 0), wei integer not null check (wei > 0));`);
  store.db.prepare("insert into release_window values (1, ?, 1398)").run(r21);
  const stuck = sha256Hex("agent 2 at 1656") as Hash;
  store.db.prepare("insert into release_gas values ('1', 1655, 'call', ?, 'eip1559', 90702, 2040795000000)").run(doc(1, r21));
  store.db.prepare("insert into release_gas values ('2', 1656, 'call', ?, 'eip1559', 90702, 2040795000000)").run(doc(2, r21));
  store.db.prepare("insert into gas (chain_id, tx, wallet, nonce, purpose, agent_id, state, at) values (?, ?, ?, 1656, 'evidence', '2', 'sent', ?)").run(CHAIN_ID, stuck, desk, world.clock.now - 36_000);
  Object.assign(world.mock.chain, { latest: 1656, pending: 1656 });
  const { guard, sign } = world.open();
  assert.deepEqual(guard.openNonces(), [1656]);

  // Until it is freed, no new proof can take 1656 or the nonce after it.
  const proof = doc(2, live);
  const request = { type: "eip1559", chainId: CHAIN_ID, to: registry, data: callOf(2, proof), nonce: 1656, gas: 90_702n, maxFeePerGas: 1n, maxPriorityFeePerGas: 0n } as const;
  await assert.rejects(spending(evidenceUse(2, proof), () => sign(request)), { code: "release_gas" });

  const reconcile = (quiet = 300) => reconcileRenewal(guard, world.mock.readers, { desk, registry, quiet, now: () => world.clock.now });
  assert.deepEqual(await reconcile(48 * 3600), {
    latest: 1656, pending: [1656, 1656], settled: [], freed: [], dropped: [],
    held: [{ nonce: 1656, agentId: "2", reason: "No reader shows it yet. It is freed once 172800 seconds have passed since it was signed." }],
  });
  const report = await reconcile();
  assert.deepEqual(report.freed, [{ nonce: 1656, agentId: "2", versions: [stuck] }]);
  assert.deepEqual(guard.openNonces(), []);
  assert.deepEqual(guard.lookup("2"), undefined);

  // The renewal resumes at 1656 with the measured proof for this release.
  const sent = await spending(evidenceUse(2, proof), () => sign(request));
  assert.equal(guard.lookup("2")?.nonce, 1656);
  assert.equal((sent.request as { maxFeePerGas: bigint }).maxFeePerGas, 2n * 20_030_000n);
  // A second reconcile leaves the fresh proof alone: no reader shows it yet, and it is too young to free.
  assert.deepEqual((await reconcile()).freed, []);
  assert.equal(guard.lookup("2")?.hashes[0], sent.hash);
});

test("reconcile books a landed version at its cost, drops a nonce someone else used, and leaves a held one", async (t) => {
  const world = renewalWorld(t, 3);
  const { guard, sign } = world.open();
  const proof = doc(1, live);
  const request = { type: "eip1559", chainId: CHAIN_ID, to: registry, data: callOf(1, proof), nonce: 0, gas: 90_702n, maxFeePerGas: 1n, maxPriorityFeePerGas: 0n } as const;
  const v1 = await spending(evidenceUse(1, proof), () => sign(request));
  const v2 = await spending(evidenceUse(1, proof), () => sign(request));
  world.mock.chain.hold(v1.hash, 0, request.data);
  world.mock.chain.hold(v2.hash, 0, request.data);
  const reconcile = () => reconcileRenewal(guard, world.mock.readers, { desk, registry, quiet: 300, now: () => world.clock.now });
  assert.equal((await reconcile()).held[0]?.nonce, 0);
  world.mock.chain.mine(v1.hash, { gasUsed: 71_000n, price: 20_000_000n });
  const settled = await reconcile();
  assert.deepEqual(settled.settled, [{ nonce: 0, agentId: "1", hash: v1.hash, status: "success", spentWei: String(71_000n * 20_000_000n) }]);
  assert.equal(guard.exposure(), 71_000n * 20_000_000n);
  assert.equal(guard.versionsAt(0).find((v) => v.hash === v2.hash)?.state, "dropped");

  const other = doc(2, live);
  const next = { ...request, data: callOf(2, other), nonce: 1 };
  await spending(evidenceUse(2, other), () => sign(next));
  // A transaction this renewal did not sign took nonce 1.
  world.mock.chain.latest = 2;
  world.mock.chain.pending = 2;
  const bid = guard.versionsAt(1)[0]!.wei;
  assert.deepEqual((await reconcile()).dropped, [{ nonce: 1, agentId: "2" }]);
  assert.deepEqual(guard.openNonces(), []);
  assert.equal(guard.exposure(), 71_000n * 20_000_000n + bid, "a nonce used without a receipt of ours stays counted at its highest bid");
});

test("reconcile never frees a version signed while it was reading", async (t) => {
  const world = renewalWorld(t, 2);
  const { guard, sign } = world.open();
  const proof = doc(1, live);
  const request = { type: "eip1559", chainId: CHAIN_ID, to: registry, data: callOf(1, proof), nonce: 0, gas: 90_702n, maxFeePerGas: 1n, maxPriorityFeePerGas: 0n } as const;
  world.clock.now -= 600;
  await spending(evidenceUse(1, proof), () => sign(request));
  world.clock.now += 600;
  // The pool sends the proof again at its nonce while the operator's reconcile is between its read and its write.
  const reader = world.mock.readers[0]!;
  let pendingReads = 0;
  let resent: { hash: Hash } | undefined;
  // The second pending read is reconcile's own read of the nonce, after it listed the versions there.
  const slow = { ...reader, getTransactionCount: async (req: never) => {
    const count = await reader.getTransactionCount(req);
    if ((req as { blockTag?: string }).blockTag === "pending" && ++pendingReads === 2) {
      resent = await spending(evidenceUse(1, proof), () => sign(request));
    }
    return count;
  } } as PublicClient;
  const report = await reconcileRenewal(guard, [slow, world.mock.readers[1]!], { desk, registry, quiet: 300, now: () => world.clock.now });
  assert.deepEqual(report.freed, []);
  assert.match(report.held[0]?.reason ?? "", /newer version/);
  assert.deepEqual(guard.lookup("1")?.hashes.includes(resent!.hash), true);
});

test("a freed version that lands after all is still found and booked", async (t) => {
  const world = renewalWorld(t, 2);
  const { guard, sign } = world.open();
  const proof = doc(1, live);
  const request = { type: "eip1559", chainId: CHAIN_ID, to: registry, data: callOf(1, proof), nonce: 0, gas: 90_702n, maxFeePerGas: 1n, maxPriorityFeePerGas: 0n } as const;
  world.clock.now -= 600;
  const v1 = await spending(evidenceUse(1, proof), () => sign(request));
  world.clock.now += 600;
  const reconcile = () => reconcileRenewal(guard, world.mock.readers, { desk, registry, quiet: 300, now: () => world.clock.now });
  assert.equal((await reconcile()).freed.length, 1);
  assert.ok(guard.exposure() > 0n, "a freed version counts while its nonce is unsettled");
  world.mock.chain.hold(v1.hash, 0, request.data);
  world.mock.chain.mine(v1.hash);
  assert.equal((await reconcile()).settled[0]?.hash, v1.hash);
  assert.equal(guard.renewed("1"), true);
});
