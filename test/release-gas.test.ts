import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { encodeFunctionData, keccak256, numberToHex, zeroAddress, zeroHash, type Address, type TransactionSerializable } from "viem";
import { gasBook } from "../src/accounts.ts";
import { agentPool } from "../src/agents.ts";
import { CHAIN_ID, IDENTITY_REGISTRY, sendGas } from "../src/chain.ts";
import { EVIDENCE_FORMAT, evidenceHashOf, sha256Hex } from "../src/evidence.ts";
import { spending } from "../src/gas.ts";
import { openPause } from "../src/pause.ts";
import { bindingOf, engagementRegistryAbi } from "../src/registry.ts";
import { releaseGas } from "../src/release-gas.ts";
import { openStore } from "../src/store.ts";

const desk = "0xc87f1abf58b84e7507ca4ea9fc675247197e8cd2";
const registry = "0x496c356d9a266cd0b9234dd18350e04a7b64bfad";
const previous = "0x198072b62b0b3879aa01234ce0fde01d98e99c59dbb3de54c9e326ebb77eaeed";
const enclave = { mode: "tdx", composeHash: sha256Hex("release") } as const;
const first = 41;
const config = {
  publicUrl: "https://desk.shippedagents.com", engagementRegistry: registry, dev: false, paused: true,
  chainId: CHAIN_ID, env: { SA_RELEASE_GAS: String(first) },
} as const;
const held = { code: "release_gas" };
const cap = 2_900_000_000_000_000n;
const price = 22_500_000n;
const wallet = (n: number): Address => numberToHex(n, { size: 20 });

function sample(n = 1, nonce = first + n - 1) {
  const agentId = String(n);
  const binding = bindingOf(CHAIN_ID, IDENTITY_REGISTRY, BigInt(n), wallet(n));
  const evidence = JSON.stringify({ format: EVIDENCE_FORMAT, type: "tdx", chainId: CHAIN_ID, identityRegistry: IDENTITY_REGISTRY,
    agentId, agentWallet: wallet(n), binding, composeHash: enclave.composeHash, createdAt: 1 });
  const evidenceHash = evidenceHashOf(evidence);
  const use = { purpose: "evidence", agentId, release: true, evidence, evidenceHash } as const;
  const data = encodeFunctionData({ abi: engagementRegistryAbi, functionName: "setRuntime",
    args: [BigInt(n), "tdx", enclave.composeHash, `${config.publicUrl}/agents/${agentId}/evidence.json`, evidenceHash] });
  const request = { type: "eip1559", chainId: CHAIN_ID, to: registry, data, nonce, gas: sendGas(108_765n),
    maxFeePerGas: 30_000_000n, maxPriorityFeePerGas: 1_000_000n } as const;
  return { use, request, binding };
}

function fixture(t: TestContext, count = 2) {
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
      store.agents.setEvidence(id, sample(i).use.evidence.replace(enclave.composeHash, previous));
    }
  });
  const market = { fee: 19_000_000n };
  const reads = { getGasPrice: async () => market.fee };
  const start = () => {
    const { meter } = gasBook(store.db);
    const guard = releaseGas(store, reads, desk, config, enclave)!;
    return {
      ...guard,
      async sign(signer: Address, request: TransactionSerializable, exclusive = false) {
        const plan = await guard.prepare(signer, request, exclusive);
        if (!("commit" in plan)) return plan;
        const hash = sha256Hex(JSON.stringify(plan.request, (_, value) => typeof value === "bigint" ? String(value) : value));
        const send = { hash, chainId: CHAIN_ID, wallet: signer, nonce: request.nonce! };
        plan.commit(send, () => meter.signed(send));
        return plan.request;
      },
    };
  };
  const guard = start();
  return {
    store, reads, market, guard,
    restart() {
      store.close();
      store = openStore(dir);
      return start();
    },
    spent: () => BigInt(Number(store.db.prepare("select coalesce(sum(wei), 0) as spent from release_gas").get()!.spent)),
  };
}

test("a measured release binds its first nonce, signer, chain, registry and measurement across restarts", t => {
  const { store, reads } = fixture(t);
  const open = (change = {}) => releaseGas(store, reads, desk, { ...config, ...change }, enclave);
  assert.equal(open({ env: {} }), undefined);
  for (const change of [{ runPilot: desk }, { dev: true }, { paused: false }, { engagementRegistry: zeroAddress },
    { chainId: 1 }, { publicUrl: "https://example.test" }, ...["", "0x29", "041", "-1", "42"].map(v => ({ env: { SA_RELEASE_GAS: v } }))]) {
    assert.throws(() => open(change), held);
  }
  assert.throws(() => releaseGas(store, reads, zeroAddress, config, enclave), held);
  for (const composeHash of [zeroHash, previous, sha256Hex("next")] as const) {
    assert.throws(() => releaseGas(store, reads, desk, config, { ...enclave, composeHash }), held);
  }
});

test("handback commits the pause and exact measurement together, only after all reservations", t => {
  const { guard, store, restart } = fixture(t);
  const { db } = store;
  const pause = openPause(db);
  const stopped = pause.pause("release");
  const measurement = enclave.composeHash;
  const handback = () => guard.handback(measurement, pause.resume);
  assert.equal(guard.handedBack(measurement), false);
  assert.throws(handback, held);
  db.exec(`with recursive ids(i) as (values(1) union all select i+1 from ids where i < 1100)
    insert into release_gas select cast(i as text), i+${first}-1, 'call', 'evidence', 'legacy', 90000, 123 from ids`);
  assert.throws(() => guard.handback(sha256Hex("other"), pause.resume), held);
  assert.throws(() => store.tx(handback), held);
  assert.throws(() => guard.handback(measurement, () => {
    pause.resume();
    throw new Error("pause failed");
  }), /pause failed/);
  assert.deepEqual(pause.state(), stopped);
  assert.equal(guard.handedBack(measurement), false);
  db.exec("create trigger fail_marker before insert on release_handback begin select raise(abort, 'write failed'); end");
  assert.throws(handback, /write failed/);
  assert.deepEqual(pause.state(), stopped);
  assert.equal(guard.handedBack(measurement), false);
  db.exec("drop trigger fail_marker");
  pause.resume();
  assert.throws(handback, held);
  assert.equal(guard.handedBack(measurement), false);
  const paused = pause.pause("release");
  assert.deepEqual(handback(), paused);
  assert.equal(pause.state(), null);
  assert.equal(guard.handedBack(measurement), true);
  assert.equal(guard.handedBack(sha256Hex("other")), false);
  assert.equal(restart().handedBack(measurement), true);
});

test("a stale handback cannot authorize a different measurement or an incomplete release", t => {
  const { store, reads } = fixture(t);
  const { db } = store;
  const open = () => releaseGas(store, reads, desk, config, enclave);
  db.prepare("insert into release_handback values (1, ?)").run(enclave.composeHash);
  assert.throws(open, held);
  db.exec(`with recursive ids(i) as (values(1) union all select i+1 from ids where i < 1100)
    insert into release_gas select cast(i as text), i+${first}-1, 'call', 'evidence', 'legacy', 90000, 123 from ids`);
  db.prepare("update release_handback set measurement = ?").run(sha256Hex("other"));
  assert.throws(open, held);
});

test("only a bound runtime call for an existing agent can start a reservation", async t => {
  const { guard, store, spent } = fixture(t);
  const { request, use } = sample();
  await assert.rejects(guard.sign(desk, request), held);
  await assert.rejects(spending(use, () => guard.sign(wallet(1), request)), held);
  for (const change of [{ purpose: "payment" }, { release: false }, { agentId: "2" }, { agentId: "999" },
    { evidenceHash: zeroHash }, { evidence: sample(2).use.evidence }, { paymentId: "payment" }, { taskId: "task" }] as const) {
    await assert.rejects(spending({ ...use, ...change }, () => guard.sign(desk, request)), held);
  }
  for (const change of [{ to: desk }, { data: "0x" }, { data: request.data + "00" }, { chainId: 1 }, { nonce: first - 1 },
    { nonce: first + 1 }, { nonce: undefined }, { nonce: 1.5 }, { value: 1n }, { gas: 0n }, { gas: 150_001n },
    { maxFeePerGas: 0n }, { maxPriorityFeePerGas: 40_000_000n }, { type: "eip7702" }]) {
    await assert.rejects(spending(use, () => guard.sign(desk, { ...request, ...change } as TransactionSerializable)), held);
  }
  store.agents.setStatus("1", "retired");
  await assert.rejects(spending(use, () => guard.sign(desk, request)), held);
  assert.equal(spent(), 0n);
});

test("a stale source, inconsistent evidence or another release cannot authorize a signature", async t => {
  const { guard, store, spent } = fixture(t);
  const { request, use } = sample();
  const old = store.agents.get("1")!.evidence!;
  for (const change of [{ composeHash: zeroHash }, { binding: zeroHash }, { agentWallet: wallet(2) }, { type: "dev" }]) {
    store.agents.setEvidence("1", JSON.stringify({ ...JSON.parse(old), ...change }));
    await assert.rejects(spending(use, () => guard.sign(desk, request)), held);
  }
  store.agents.setEvidence("1", old);
  const issued = spending(use, () => guard.sign(desk, request));
  store.agents.setStatus("1", "retired");
  await assert.rejects(issued, held);
  assert.equal(spent(), 0n);
});

test("the full prepared gas limit is kept, and a price over the share holds the release", async t => {
  const { guard, market, spent } = fixture(t);
  const { use, request } = sample();
  const max = cap / 1_100n / request.gas;
  assert.equal(max, 19_391_300n);
  market.fee = max + 1n;
  await assert.rejects(spending(use, () => guard.sign(desk, request)), held);
  assert.equal(spent(), 0n);
  market.fee = max;
  const prepared = await spending(use, () => guard.sign(desk, { ...request, maxPriorityFeePerGas: request.maxFeePerGas }));
  assert.equal(prepared.gas, 135_956n);
  assert.equal(prepared.maxFeePerGas, max);
  assert.equal(prepared.maxPriorityFeePerGas, max);
  assert.equal(spent(), prepared.gas * max);
});

test("the funded ceiling rejects the prior bid for a large call but keeps the sampled gas margin", async t => {
  const { guard, market, spent } = fixture(t);
  const { request, use } = sample();
  market.fee = 20_000_000n;
  await assert.rejects(spending(use, () => guard.sign(desk, request)), held);
  assert.equal(spent(), 0n);
  const prepared = await spending(use, () => guard.sign(desk, { ...request, gas: 89_382n }));
  assert.equal(prepared.gas, 89_382n);
  assert.equal(prepared.maxFeePerGas, price);
  assert.equal(spent(), 89_382n * price);
  assert.ok(spent() * 1_100n <= cap);
});

test("only the exact saved call can reprice without its original context, never at another nonce", async t => {
  const { guard, restart, spent } = fixture(t);
  const { request, use } = sample();
  const tx = { type: "legacy", data: request.data, gas: 95_000n, gasPrice: 20_000_000n, chainId: CHAIN_ID, nonce: first, to: registry } as const;
  await spending(use, () => guard.sign(desk, tx));
  assert.equal(spent(), tx.gas * tx.gasPrice);
  const restored = restart();
  const record = restored.lookup("1")!;
  assert.equal(record.evidence, use.evidence);
  assert.equal(record.nonce, first);
  assert.equal(record.call, keccak256(tx.data));
  const replacement = await restored.sign(desk, { ...tx, gasPrice: 35_000_000n });
  assert.equal(replacement.gasPrice, price);
  await restored.sign(desk, tx);
  assert.equal(spent(), tx.gas * price);
  await assert.rejects(restored.sign(desk, { ...tx, gas: 94_000n }), held);
  await assert.rejects(restored.sign(desk, { ...tx, data: "0x" }), held);
  await assert.rejects(restored.sign(desk, { ...tx, nonce: first + 1 }), held);
  await assert.rejects(spending(use, () => restored.sign(desk, { ...tx, nonce: first + 1 })), held);
  await assert.rejects(spending(sample(2).use, () => restored.sign(desk, sample(2, first).request)), held);
  assert.equal(spent(), tx.gas * price);
});

test("all 1,100 reservations, including reprices, stay under the Robinhood allowance", async t => {
  const { guard, spent } = fixture(t, 1_101);
  for (let i = 1; i <= 1_100; i++) {
    const { request, use } = sample(i);
    await spending(use, () => guard.sign(desk, request));
  }
  const max = cap / 1_100n / sample().request.gas;
  assert.equal(spent(), 1_100n * sample().request.gas * max);
  assert.ok(spent() <= cap);
  const { request, use } = sample(1_101);
  await assert.rejects(spending(use, () => guard.sign(desk, request)), held);
});

test("concurrent attempts cannot double-allocate a nonce or commit an over-budget reservation", async t => {
  const { guard, store, spent } = fixture(t);
  const { use, request } = sample();
  const other = sample(2, first);
  const firstSend = spending(use, () => guard.sign(desk, request));
  const collision = spending(other.use, () => guard.sign(desk, other.request));
  await firstSend;
  await assert.rejects(collision, held);
  assert.equal(guard.lookup("2"), undefined);
  store.db.prepare("update release_gas set wei = ?").run(cap);
  await assert.rejects(spending(other.use, () => guard.sign(desk, sample(2).request)), held);
  assert.equal(spent(), cap);
  assert.equal(guard.lookup("2"), undefined);
});

test("a stale ledger cannot restart and a later routine refresh does not consume a release slot", async t => {
  const { store, guard, restart, spent } = fixture(t);
  const { use, request } = sample();
  await spending(use, () => guard.sign(desk, request));
  const exposure = spent();
  const next = { ...request, nonce: first + 1 };
  store.agents.setEvidence("1", use.evidence);
  assert.equal(await spending({ ...use, release: false }, () => guard.sign(desk, next)), next);
  await assert.rejects(spending(use, () => guard.sign(desk, next)), held);
  assert.equal(await guard.sign(desk, { ...next, data: "0x" }).then(tx => tx.data), "0x");
  assert.equal(spent(), exposure);
  store.db.exec("update release_gas set nonce = nonce + 1");
  assert.throws(restart, held);
});

test("a paused startup attributes changed runtime publication before any signature", async t => {
  const { store, guard } = fixture(t, 1);
  const { request, use, binding } = sample();
  const pool = agentPool({
    config: { ...config, poolAgents: 1, idleSeats: 0, maxSeats: 0 },
    store, release: guard, renewal: { enabled: () => true }, desk: { type: "local", address: desk, signTransaction: () => assert.fail("unexpected signature") },
    enclave: { ...enclave, evidence: async () => use.evidence },
    chains: {
      reads: {
        readContract: async () => binding,
        simulateContract: async () => {
          await guard.prepare(desk, request);
          throw new Error("stop before signing");
        },
      },
      writer: () => ({}),
    },
  } as unknown as Parameters<typeof agentPool>[0]);
  await pool.keep();
  assert.equal(guard.lookup("1"), undefined);
  assert.equal(pool.failing()[0]?.error, "stop before signing");
});

test("during renewal only a measured proof or its exact replacement can use a desk nonce", async t => {
  const { guard, spent } = fixture(t);
  const { request, use } = sample();
  await assert.rejects(guard.sign(desk, { ...request, data: "0x" }, true), held);
  await assert.rejects(spending({ ...use, release: false }, () => guard.sign(desk, request, true)), held);
  assert.equal(spent(), 0n);
  await spending(use, () => guard.sign(desk, request, true));
  assert.equal(guard.count(), 1);
  await guard.sign(desk, request, true);
  assert.equal(guard.count(), 1);
});
