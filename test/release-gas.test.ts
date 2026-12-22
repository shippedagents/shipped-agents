import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { encodeFunctionData, keccak256, numberToHex, zeroAddress, zeroHash, type Address, type Hash, type TransactionSerializable } from "viem";
import { gasBook } from "../src/accounts.ts";
import { CHAIN_ID, IDENTITY_REGISTRY } from "../src/chain.ts";
import { EVIDENCE_FORMAT, evidenceHashOf, sha256Hex } from "../src/evidence.ts";
import { spending } from "../src/gas.ts";
import { openPause } from "../src/pause.ts";
import { bindingOf, engagementRegistryAbi } from "../src/registry.ts";
import { readHandback, releaseGas, REVERTS } from "../src/release-gas.ts";
import { openStore } from "../src/store.ts";

const desk = "0xc0ffee0000000000000000000000000000000001";
const registry = "0x2e9f000000000000000000000000000000000002";
const r20 = sha256Hex("measurement before the first renewal");
const r21 = sha256Hex("measurement of the renewal that stopped");
const enclave = { mode: "tdx", composeHash: sha256Hex("recovery") } as const;
const first = 41;
const GAS = 90_702n;
const held = { code: "release_gas" };
const wallet = (n: number): Address => numberToHex(n, { size: 20 });

function settingsOf(count: number, change: Record<string, unknown> = {}) {
  return JSON.stringify({ firstNonce: first, wallet: desk, registry, previous: [r20, r21], agents: count, wallets: count + 2,
    capWei: "2529900000000000", txWei: "5000000000000", ...change });
}
const base = { publicUrl: "https://desk.example", engagementRegistry: registry, dev: false, paused: true, chainId: CHAIN_ID } as const;

function sample(n = 1, nonce = first + n - 1, from = r20) {
  const agentId = String(n);
  const binding = bindingOf(CHAIN_ID, IDENTITY_REGISTRY, BigInt(n), wallet(n));
  const doc = (composeHash: string) => JSON.stringify({ format: EVIDENCE_FORMAT, type: "tdx", chainId: CHAIN_ID, identityRegistry: IDENTITY_REGISTRY,
    agentId, agentWallet: wallet(n), binding, composeHash, createdAt: 1 });
  const evidence = doc(enclave.composeHash);
  const evidenceHash = evidenceHashOf(evidence);
  const use = { purpose: "evidence", agentId, release: true, evidence, evidenceHash } as const;
  const data = encodeFunctionData({ abi: engagementRegistryAbi, functionName: "setRuntime",
    args: [BigInt(n), "tdx", enclave.composeHash, `${base.publicUrl}/agents/${agentId}/evidence.json`, evidenceHash] });
  const request = { type: "eip1559", chainId: CHAIN_ID, to: registry, data, nonce, gas: GAS,
    maxFeePerGas: 22_500_000n, maxPriorityFeePerGas: 0n } as const;
  return { use, request, binding, old: doc(from) };
}

function fixture(t: TestContext, count = 3, change: Record<string, unknown> = {}) {
  const dir = mkdtempSync(join(tmpdir(), "sa-release-gas-"));
  let store = openStore(dir);
  t.after(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  store.tx(() => {
    for (let i = 1; i <= count; i++) {
      const id = String(i);
      store.agents.add({ agent_id: id, wallet: wallet(i), key_name: id, status: "idle", kind: "pool" });
      store.agents.setEvidence(id, sample(i, 0, i % 2 ? r20 : r21).old);
    }
  });
  const market = { base: 20_030_000n, price: 20_000_000n };
  const reads = { getGasPrice: async () => market.price, getBlock: async () => ({ baseFeePerGas: market.base }) } as never;
  const config = { ...base, env: { SA_RELEASE_GAS: settingsOf(count, change) } };
  let clock = 1_800_000_000;
  let signed = 0;
  const start = () => {
    const { meter } = gasBook(store.db);
    const guard = releaseGas(store, reads, desk, config, enclave, () => clock)!;
    return {
      ...guard,
      /** Signs through the guard as the queued account does: the plan's request, its reservation and the book together. */
      async sign(signer: Address, request: TransactionSerializable, exclusive = false) {
        const plan = await guard.prepare(signer, request, exclusive);
        if (!("commit" in plan)) return { ...plan, hash: zeroHash as Hash };
        const hash = sha256Hex(`${++signed}:${JSON.stringify(plan.request, (_, v) => (typeof v === "bigint" ? String(v) : v))}`) as Hash;
        const send = { hash, chainId: CHAIN_ID, wallet: signer, nonce: request.nonce! };
        plan.commit(send, () => meter.signed(send));
        return { ...plan.request, hash };
      },
    };
  };
  const guard = start();
  return {
    store, market, guard, config,
    tick: (seconds: number) => (clock += seconds),
    restart() {
      store.close();
      store = openStore(dir);
      return start();
    },
    landed: (hash: Hash, spent: bigint, status: "success" | "reverted" = "success") => ({ hash, spent, status, blockNumber: 100n, blockHash: zeroHash as Hash }),
  };
}

test("a release binds its settings, signer, chain, registry and measurement, and refuses the bare-nonce form", (t) => {
  const { store, config } = fixture(t);
  const reads = { getGasPrice: async () => 1n, getBlock: async () => ({}) } as never;
  const open = (change = {}, settings?: string) => releaseGas(store, reads, desk, { ...config, ...change, ...(settings === undefined ? {} : { env: { SA_RELEASE_GAS: settings } }) }, enclave);
  assert.equal(releaseGas(store, reads, desk, { ...config, env: {} }, enclave), undefined);
  for (const change of [{ runPilot: desk }, { dev: true }, { paused: false }, { engagementRegistry: zeroAddress }, { chainId: 1 }]) {
    assert.throws(() => open(change), held);
  }
  for (const settings of ["41", "", "{}", settingsOf(3, { firstNonce: -1 }), settingsOf(3, { wallets: 4 }), settingsOf(3, { txWei: "3000000000000000" }),
    settingsOf(3, { previous: [] }), settingsOf(3, { previous: [r20, r20] }), settingsOf(3, { capWei: "10000000000000000000" }), settingsOf(3, { extra: 1 })]) {
    assert.throws(() => open({}, settings), /SA_RELEASE_GAS is a JSON object/);
  }
  assert.throws(() => releaseGas(store, reads, zeroAddress, config, enclave), held);
  for (const composeHash of [zeroHash, r20, r21] as const) {
    assert.throws(() => releaseGas(store, reads, desk, config, { ...enclave, composeHash }), held);
  }
  // The window keeps its first nonce: the same measurement cannot reopen it elsewhere.
  open();
  assert.throws(() => open({}, settingsOf(3, { firstNonce: first + 1 })), held);
});

test("a proof bids twice the base fee plus its tip, never past the per-transaction cap, and holds without headroom", async (t) => {
  const { guard, market } = fixture(t, 3, { txWei: String(GAS * 30_000_000n) });
  const { use, request } = sample();
  // At the old ceiling the bid sat at the market and the node refused it once the base fee moved.
  market.base = 20_030_000n;
  market.price = 20_000_000n;
  const capped = await spending(use, () => guard.sign(desk, request));
  assert.equal(capped.maxFeePerGas, 30_000_000n, "twice the base fee is over the cap: the cap is the bid");
  assert.ok(capped.maxFeePerGas! > market.base * 5n / 4n);

  const roomy = fixture(t, 3);
  const second = sample(1);
  roomy.market.base = 20_030_000n;
  const bid = await spending(second.use, () => roomy.guard.sign(desk, { ...second.request, maxPriorityFeePerGas: 7n }));
  assert.equal(bid.maxFeePerGas, 2n * 20_030_000n + 7n);
  assert.equal(bid.maxPriorityFeePerGas, 7n);

  // A cap that leaves less than a quarter over the base fee holds the proof unsigned.
  const tight = fixture(t, 3, { txWei: String(GAS * 25_000_000n - 1n) });
  const third = sample(1);
  await assert.rejects(spending(third.use, () => tight.guard.sign(desk, third.request)), held);
  assert.deepEqual(tight.guard.versionsAt(first), []);
});

test("a replacement at the same nonce bids at least a tenth more, within the per-transaction cap", async (t) => {
  const { guard, market } = fixture(t, 3, { txWei: String(GAS * 50_000_000n) });
  const { use, request } = sample();
  const v1 = await spending(use, () => guard.sign(desk, request));
  assert.equal(v1.maxFeePerGas, 40_060_000n);
  market.base = 10_000_000n;
  market.price = 10_000_000n;
  const v2 = await guard.sign(desk, request);
  assert.equal(v2.maxFeePerGas, 40_060_000n * 11n / 10n + 1n, "the bump keeps a tenth over the highest version even when the base fee fell");
  const v3 = await guard.sign(desk, request);
  assert.ok(v3.maxFeePerGas! >= (v2.maxFeePerGas! * 11n) / 10n);
  // The next tenth would pass 50 M wei a unit of gas: held, not sent above the cap.
  await assert.rejects(guard.sign(desk, request), held);
  assert.equal(guard.versionsAt(first).length, 3);
  assert.equal(guard.exposure(), GAS * v3.maxFeePerGas!, "an open nonce counts its highest version once");
});

test("the total cap counts a settled nonce at its cost and an open one at its highest version", async (t) => {
  const count = 1_100;
  const { guard, market, landed } = fixture(t, count + 1, { agents: count, wallets: count + 2 });
  market.base = 20_080_000n;
  market.price = 20_080_000n;
  // Measured on Robinhood Chain: 71,500 gas a proof, settled at the base fee.
  const cost = 71_550n * 20_080_000n;
  for (let i = 1; i <= count; i++) {
    const { use, request } = sample(i);
    const send = await spending(use, () => guard.sign(desk, request));
    assert.equal(send.maxFeePerGas, 2n * 20_080_000n);
    guard.settle(request.nonce, landed(send.hash, cost));
  }
  assert.equal(guard.count(), count);
  assert.equal(guard.exposure(), BigInt(count) * cost);
  assert.ok(guard.exposure() <= 2_529_900_000_000_000n);
  // Every proof renewed once: the roster bound holds the next one.
  const extra = sample(count + 1);
  await assert.rejects(spending(extra.use, () => guard.sign(desk, extra.request)), held);
});

test("unsettled maxima stop at the cap: no version is signed past it", async (t) => {
  const cap = (GAS * 40_060_000n * 3n) / 2n;
  const { guard, market, landed } = fixture(t, 3, { capWei: String(cap), txWei: String(GAS * 50_000_000n) });
  market.base = 20_030_000n;
  const a = sample(1);
  const v1 = await spending(a.use, () => guard.sign(desk, a.request));
  // A replacement counts once at its nonce: its maximum replaces the first version's, within the cap.
  const v2 = await guard.sign(desk, a.request);
  assert.equal(guard.exposure(), GAS * v2.maxFeePerGas!);
  guard.settle(first, landed(v1.hash, GAS * v1.maxFeePerGas!));
  assert.equal(guard.exposure(), GAS * 40_060_000n, "settled at its cost, whatever the higher version could have cost");
  const b = sample(2);
  await assert.rejects(spending(b.use, () => guard.sign(desk, b.request)), held, "the next proof's maximum would pass the total cap");
  assert.equal(guard.versionsAt(first + 1).length, 0);
  assert.ok(guard.exposure() <= cap);
});

test("a proof the node refused frees its nonce at once, and the next proof rebids there", async (t) => {
  const { guard, market } = fixture(t);
  const a = sample(1);
  const refused = await spending(a.use, () => guard.sign(desk, a.request));
  const b = sample(2, first);
  // Before: every later agent got the same nonce and was held behind the lone reservation.
  await assert.rejects(spending(b.use, () => guard.sign(desk, b.request)), held);
  assert.equal(guard.refused(refused.hash), true);
  assert.equal(guard.lookup("1"), undefined);
  market.base = 25_000_000n;
  const rebid = await spending(b.use, () => guard.sign(desk, b.request));
  assert.equal(rebid.maxFeePerGas, 50_000_000n);
  assert.equal(guard.lookup("2")?.nonce, first);
  // The refused version still counts while its nonce is open: only one version there can ever land.
  assert.equal(guard.exposure(), GAS * 50_000_000n);
});

test("nonces run on from the first without a gap, one open at a time", async (t) => {
  const { guard, store, landed } = fixture(t, 4);
  const a = sample(1);
  await assert.rejects(spending(a.use, () => guard.sign(desk, { ...a.request, nonce: first + 1 })), held);
  await assert.rejects(spending(a.use, () => guard.sign(desk, { ...a.request, nonce: first - 1 })), held);
  const sent = await spending(a.use, () => guard.sign(desk, a.request));
  const b = sample(2);
  await assert.rejects(spending(b.use, () => guard.sign(desk, b.request)), held, "a second nonce waits for the open one");
  guard.settle(first, landed(sent.hash, 1n));
  await spending(b.use, () => guard.sign(desk, b.request));
  // A record that skips a nonce holds everything.
  store.db.prepare("update renewal_sends set nonce = nonce + 5 where agent_id = '2'").run();
  const c = sample(3, first + 2);
  await assert.rejects(spending(c.use, () => guard.sign(desk, c.request)), held);
});

test("an agent never has live proofs on two nonces, and a landed proof is never sent again", async (t) => {
  const { guard, landed, tick } = fixture(t, 3);
  const a = sample(1);
  const v1 = await spending(a.use, () => guard.sign(desk, a.request));
  await assert.rejects(spending(a.use, () => guard.sign(desk, { ...a.request, nonce: first + 1 })), held);
  tick(600);
  assert.equal(guard.free(first, []), 0, "a version not read is never freed");
  assert.equal(guard.free(first, [v1.hash]), 1);
  const again = await spending(a.use, () => guard.sign(desk, a.request));
  assert.equal(guard.lookup("1")?.hashes.join(), again.hash);
  guard.settle(first, landed(again.hash, 5n));
  assert.equal(guard.versionsAt(first).find((v) => v.hash === v1.hash)?.state, "dropped");
  assert.equal(guard.renewed("1"), true);
  await assert.rejects(spending(a.use, () => guard.sign(desk, { ...a.request, nonce: first + 1 })), held);
});

test("a mined revert consumes its nonce, is booked at its cost, and the renewal moves on", async (t) => {
  const { guard, landed } = fixture(t, 3);
  const a = sample(1);
  let nonce = first;
  for (let i = 0; i < REVERTS; i++) {
    const sent = await spending(a.use, () => guard.sign(desk, { ...a.request, nonce }));
    guard.settle(nonce, landed(sent.hash, 1_000n, "reverted"));
    nonce++;
  }
  assert.equal(guard.reverts("1"), REVERTS);
  assert.equal(guard.exposure(), BigInt(REVERTS) * 1_000n);
  await assert.rejects(spending(a.use, () => guard.sign(desk, { ...a.request, nonce })), held, "left to the operator");
  const b = sample(2, nonce);
  await spending(b.use, () => guard.sign(desk, b.request));
  assert.equal(guard.lookup("2")?.nonce, nonce);
  assert.deepEqual(guard.status().reverted, [{ agentId: "1", reverts: REVERTS }]);
});

test("a receipt that costs more than its signed maximum, or lands at another nonce, is refused", async (t) => {
  const { guard, landed } = fixture(t);
  const a = sample(1);
  const sent = await spending(a.use, () => guard.sign(desk, a.request));
  assert.throws(() => guard.settle(first, landed(sent.hash, GAS * 40_060_000n + 1n)), held);
  assert.throws(() => guard.settle(first + 1, landed(sent.hash, 1n)), held);
  assert.throws(() => guard.settle(first, landed(sha256Hex("unknown") as Hash, 1n)), held);
  guard.settle(first, landed(sent.hash, 1n));
  assert.throws(() => guard.settle(first, landed(sent.hash, 2n)), held, "a settled cost does not change");
});

test("the stopped renewal's reservations at or above the first nonce are taken over as open, and those below are history", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "sa-release-legacy-"));
  const store = openStore(dir);
  t.after(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  gasBook(store.db);
  const done = sample(1, 1398, r20);
  const stuck = sample(2, 1656, r20);
  store.tx(() => {
    for (const n of [1, 2]) {
      store.agents.add({ agent_id: String(n), wallet: wallet(n), key_name: String(n), status: "idle", kind: "pool" });
      store.agents.setEvidence(String(n), sample(n, 0, n === 1 ? r21 : r20).old);
    }
  });
  store.db.exec(`create table release_window (slot integer primary key check (slot = 1), measurement text not null, first_nonce integer not null);
    create table release_handback (slot integer primary key check (slot = 1), measurement text not null);
    create table release_gas (agent_id text primary key, nonce integer not null unique, call text not null, evidence text not null,
      kind text not null, gas integer not null check (gas > 0), wei integer not null check (wei > 0));`);
  store.db.prepare("insert into release_window values (1, ?, 1398)").run(r21);
  const insertGas = store.db.prepare("insert into gas (chain_id, tx, wallet, nonce, purpose, agent_id, state, at) values (?, ?, ?, ?, 'evidence', ?, 'sent', 1700000000)");
  for (const [id, s] of [["1", done], ["2", stuck]] as const) {
    store.db.prepare("insert into release_gas values (?, ?, ?, ?, 'eip1559', 90702, ?)").run(id, s.request.nonce, keccak256(s.request.data), s.old, 90_702n * 22_500_000n);
    insertGas.run(CHAIN_ID, sha256Hex(`legacy ${id}`), desk, s.request.nonce, id);
  }
  const reads = { getGasPrice: async () => 20_000_000n, getBlock: async () => ({ baseFeePerGas: 20_000_000n }) } as never;
  const guard = releaseGas(store, reads, desk, { ...base, env: { SA_RELEASE_GAS: settingsOf(2, { firstNonce: 1656 }) } }, enclave)!;
  assert.deepEqual(guard.openNonces(), [1656]);
  assert.equal(guard.lookup("2")?.measurement, r21);
  assert.equal(guard.lookup("1"), undefined, "a reservation below the first nonce is history");
  assert.equal(guard.exposure(), 90_702n * 22_500_000n);
  assert.equal(readHandback(store.db, enclave.composeHash), false);
  // Opening again adopts nothing twice.
  releaseGas(store, reads, desk, { ...base, env: { SA_RELEASE_GAS: settingsOf(2, { firstNonce: 1656 }) } }, enclave);
  assert.equal(guard.versionsAt(1656).length, 1);
});

test("handback commits the pause and the measurement together, only when complete with nothing open", async (t) => {
  const { guard, store, restart, landed } = fixture(t, 1);
  const pause = openPause(store.db);
  const stopped = pause.pause("release");
  const measurement = enclave.composeHash;
  let done = false;
  const handback = () => guard.handback(measurement, () => done, pause.resume);
  assert.equal(guard.handedBack(measurement), false);
  assert.throws(handback, held);
  const a = sample(1);
  const sent = await spending(a.use, () => guard.sign(desk, a.request));
  done = true;
  assert.throws(handback, held, "an open nonce holds the handback");
  guard.settle(first, landed(sent.hash, 1n));
  assert.throws(() => guard.handback(sha256Hex("other"), () => true, pause.resume), held);
  assert.throws(() => store.tx(handback), held);
  assert.throws(() => guard.handback(measurement, () => true, () => {
    pause.resume();
    throw new Error("pause failed");
  }), /pause failed/);
  assert.deepEqual(pause.state(), stopped);
  assert.equal(guard.handedBack(measurement), false);
  store.db.exec("create trigger fail_marker before update on renewal_window begin select raise(abort, 'write failed'); end");
  assert.throws(handback, /write failed/);
  assert.deepEqual(pause.state(), stopped);
  store.db.exec("drop trigger fail_marker");
  pause.resume();
  assert.throws(handback, held);
  const paused = pause.pause("release");
  assert.deepEqual(handback(), paused);
  assert.equal(pause.state(), null);
  assert.equal(guard.handedBack(measurement), true);
  assert.equal(readHandback(store.db, measurement), true);
  assert.equal(guard.handedBack(sha256Hex("other")), false);
  assert.equal(restart().handedBack(measurement), true);
});

test("only a bound runtime call for an existing agent can start a reservation", async (t) => {
  const { guard, store } = fixture(t);
  const { request, use } = sample();
  await assert.rejects(guard.sign(desk, request), held);
  await assert.rejects(spending(use, () => guard.sign(wallet(1), request)), held);
  for (const change of [{ purpose: "payment" }, { release: false }, { agentId: "2" }, { agentId: "999" },
    { evidenceHash: zeroHash }, { evidence: sample(2).use.evidence }, { paymentId: "payment" }, { taskId: "task" }] as const) {
    await assert.rejects(spending({ ...use, ...change }, () => guard.sign(desk, request)), held);
  }
  for (const change of [{ to: desk }, { data: "0x" }, { data: request.data + "00" }, { chainId: 1 }, { nonce: first - 1 },
    { nonce: first + 1 }, { nonce: undefined }, { nonce: 1.5 }, { value: 1n }, { gas: 0n }, { gas: 150_001n },
    { maxPriorityFeePerGas: -1n }, { type: "eip7702" }]) {
    await assert.rejects(spending(use, () => guard.sign(desk, { ...request, ...change } as TransactionSerializable)), held);
  }
  store.agents.setStatus("1", "retired");
  await assert.rejects(spending(use, () => guard.sign(desk, request)), held);
  assert.equal(guard.exposure(), 0n);
});

test("a stale source, inconsistent evidence or another measurement cannot authorize a signature", async (t) => {
  const { guard, store } = fixture(t);
  const { request, use } = sample();
  const old = store.agents.get("1")!.evidence!;
  for (const change of [{ composeHash: zeroHash }, { composeHash: enclave.composeHash }, { binding: zeroHash }, { agentWallet: wallet(2) }, { type: "dev" }]) {
    store.agents.setEvidence("1", JSON.stringify({ ...JSON.parse(old), ...change }));
    await assert.rejects(spending(use, () => guard.sign(desk, request)), held);
  }
  store.agents.setEvidence("1", old);
  const issued = spending(use, () => guard.sign(desk, request));
  store.agents.setStatus("1", "retired");
  await assert.rejects(issued, held);
  assert.equal(guard.exposure(), 0n);
});

test("a proof renewed from the stopped renewal's measurement is accepted, as one from the measurement before it", async (t) => {
  const { guard, landed } = fixture(t, 2);
  const a = sample(1);
  const b = sample(2, first + 1);
  const one = await spending(a.use, () => guard.sign(desk, a.request));
  guard.settle(first, landed(one.hash, 1n));
  await spending(b.use, () => guard.sign(desk, b.request));
  assert.equal(guard.lookup("2")?.nonce, first + 1);
});

test("only the exact saved call can be replaced without its context, never at another nonce", async (t) => {
  const { guard, restart } = fixture(t);
  const { request, use } = sample();
  await spending(use, () => guard.sign(desk, request));
  const restored = restart();
  const record = restored.lookup("1")!;
  assert.equal(record.evidence, use.evidence);
  assert.equal(record.nonce, first);
  assert.equal(record.call, keccak256(request.data));
  await restored.sign(desk, request);
  await restored.sign(desk, { ...request, gas: 94_000n });
  await assert.rejects(restored.sign(desk, { ...request, data: "0x" }), held);
  await assert.rejects(restored.sign(desk, { ...request, nonce: first + 1 }), held);
  await assert.rejects(spending(use, () => restored.sign(desk, { ...request, nonce: first + 1 })), held);
  await assert.rejects(spending(sample(2).use, () => restored.sign(desk, sample(2, first).request)), held);
  assert.equal(restored.versionsAt(first).length, 3);
});

test("during renewal only a measured proof or its exact replacement can use a desk nonce", async (t) => {
  const { guard } = fixture(t);
  const { request, use } = sample();
  await assert.rejects(guard.sign(desk, { ...request, data: "0x" }, true), held);
  await assert.rejects(spending({ ...use, release: false }, () => guard.sign(desk, request, true)), held);
  assert.equal(guard.exposure(), 0n);
  await spending(use, () => guard.sign(desk, request, true));
  assert.equal(guard.lookup("1")?.nonce, first);
  await guard.sign(desk, request, true);
  assert.equal(guard.versionsAt(first).length, 2);
});

test("a routine refresh after the renewal does not take a renewal nonce", async (t) => {
  const { guard, store, landed } = fixture(t);
  const { use, request } = sample();
  const sent = await spending(use, () => guard.sign(desk, request));
  guard.settle(first, landed(sent.hash, 1n));
  store.agents.setEvidence("1", use.evidence);
  const next = { ...request, nonce: first + 1 };
  assert.equal((await spending({ ...use, release: false }, () => guard.sign(desk, next))).hash, zeroHash);
  assert.equal(guard.versionsAt(first + 1).length, 0);
  assert.equal((await guard.sign(desk, { ...next, data: "0x" })).data, "0x");
});
