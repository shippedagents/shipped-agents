import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { encodeFunctionData, keccak256, numberToHex, zeroHash, type Hash, type LocalAccount, type TransactionSerializable } from "viem";
import { gasBook } from "../src/accounts.ts";
import { CHAIN_ID, IDENTITY_REGISTRY, meterSends, queued } from "../src/chain.ts";
import { EVIDENCE_FORMAT, evidenceHashOf, sha256Hex } from "../src/evidence.ts";
import { spending } from "../src/gas.ts";
import { bindingOf, engagementRegistryAbi } from "../src/registry.ts";
import { releaseGas } from "../src/release-gas.ts";
import { openStore } from "../src/store.ts";

const desk = "0xc0ffee0000000000000000000000000000000001";
const registry = "0x2e9f000000000000000000000000000000000002";
const previous = sha256Hex("measurement before the renewal");
const enclave = { mode: "tdx", composeHash: sha256Hex("synthetic renewal") } as const;
const first = 41;
const config = {
  publicUrl: "https://desk.example", engagementRegistry: registry, dev: false, paused: true, chainId: CHAIN_ID,
  env: { SA_RELEASE_GAS: JSON.stringify({ firstNonce: first, wallet: desk, registry, previous: [previous], agents: 1_100, wallets: 1_102,
    capWei: "2900000000000000", txWei: "4000000000000" }) },
} as const;

function proof(n: number) {
  const agentId = String(n);
  const agentWallet = numberToHex(n, { size: 20 });
  const binding = bindingOf(CHAIN_ID, IDENTITY_REGISTRY, BigInt(n), agentWallet);
  const evidence = JSON.stringify({ format: EVIDENCE_FORMAT, type: "tdx", chainId: CHAIN_ID, identityRegistry: IDENTITY_REGISTRY,
    agentId, agentWallet, binding, composeHash: enclave.composeHash, createdAt: 1 });
  const evidenceHash = evidenceHashOf(evidence);
  const data = encodeFunctionData({ abi: engagementRegistryAbi, functionName: "setRuntime",
    args: [BigInt(n), "tdx", enclave.composeHash, `${config.publicUrl}/agents/${agentId}/evidence.json`, evidenceHash] });
  const use = { purpose: "evidence", agentId, release: true, evidence, evidenceHash } as const;
  const request = { to: registry, chainId: CHAIN_ID, data, nonce: first + n - 1, type: "legacy", gas: 100_000n, gasPrice: 12_000_000n } as const;
  return { agentWallet, use, request };
}

test("a renewal commits its measured gas reservation and signed hash together across the entire roster", async t => {
  const dir = mkdtempSync(join(tmpdir(), "sa-atomic-"));
  let store = openStore(dir);
  t.after(() => {
    meterSends(null);
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const roster = Array.from({ length: 1_100 }, (_, i) => proof(i + 1));
  store.tx(() => {
    for (const { agentWallet, use } of roster) {
      const id = use.agentId;
      store.agents.add({ agent_id: id, wallet: agentWallet, key_name: id, status: "idle", kind: Number(id) <= 100 ? "pool" : "seat" });
      store.agents.setEvidence(id, use.evidence.replace(enclave.composeHash, previous));
    }
  });

  let interrupt = false;
  const account = queued({
    address: desk, type: "local",
    async signTransaction(tx: TransactionSerializable) {
      assert.equal(store.db.isTransaction, false);
      if (interrupt) throw new Error("interrupted before signing");
      assert.ok(tx.type === "legacy" && tx.nonce !== undefined && tx.gasPrice);
      return numberToHex((BigInt(tx.nonce) << 64n) + tx.gasPrice, { size: 32 });
    },
  } as unknown as LocalAccount);

  function boot() {
    const gas = gasBook(store.db);
    const guard = releaseGas(store, { getGasPrice: async () => 10_000_000n, getBlock: async () => ({ baseFeePerGas: 10_000_000n }) } as never, desk, config, enclave)!;
    meterSends({ ...gas.meter, prepare: (address, request) => guard.prepare(address, request, true) });
    return guard;
  }
  let guard = boot();
  function restart() {
    store.close();
    store = openStore(dir);
    guard = boot();
  }

  // Each proof lands before the next nonce is taken, as the renewal sends them: booked at a receipt's cost.
  const land = (hash: Hash, nonce: number) => guard.settle(nonce, { hash, status: "success", spent: 71_500n * 10_000_000n, blockNumber: 1n, blockHash: zeroHash });
  for (const { use, request } of roster) {
    const n = Number(use.agentId);
    const sign = () => spending(use, () => account.signTransaction(request));
    if (n !== 1 && n !== 550 && n !== 1_100) {
      land(keccak256(await sign()), request.nonce);
      continue;
    }
    await t.test(`interruption and context-free replacement at renewal ${n}`, async () => {
      const hashes = () => store.db.prepare("select tx from gas where chain_id = ? and wallet = ? and nonce = ? order by tx")
        .all(CHAIN_ID, desk, request.nonce).map(r => r.tx);
      const maximum = () => store.db.prepare("select max(wei) as wei from renewal_sends where nonce = ?").get(request.nonce)?.wei;
      const empty = () => {
        assert.equal(guard.count(), n - 1);
        assert.deepEqual(guard.versionsAt(request.nonce), []);
        assert.equal(guard.lookup(use.agentId), undefined);
        assert.deepEqual(hashes(), []);
      };
      interrupt = true;
      await assert.rejects(sign(), /interrupted before signing/);
      interrupt = false;
      restart();
      empty();

      for (const failure of ["abort, 'book failed'", "ignore"]) {
        store.db.exec(`create temp trigger fail_book before insert on gas begin select raise(${failure}); end`);
        await assert.rejects(sign());
        store.db.exec("drop trigger fail_book");
        empty();
      }

      // Stop after the book commit, before any network transport could receive bytes.
      const hash = keccak256(await sign());
      restart();
      assert.equal(guard.count(), n - 1);
      assert.equal(guard.lookup(use.agentId)?.evidence, use.evidence);
      assert.equal(guard.lookup(use.agentId)?.nonce, request.nonce);
      assert.equal(guard.lookup(use.agentId)?.call, keccak256(request.data));
      assert.deepEqual(hashes(), [hash]);
      // Twice the base fee, whatever the caller bid.
      assert.equal(maximum(), Number(request.gas * 20_000_000n));

      const replacement = { ...request, gasPrice: 18_000_000n };
      await assert.rejects(account.signTransaction({ ...replacement, nonce: request.nonce + 1 }), { code: "release_gas" });
      await assert.rejects(account.signTransaction({ ...replacement, data: "0x" }), { code: "release_gas" });
      await assert.rejects(account.signTransaction({ ...replacement, gas: 150_001n }), { code: "release_gas" });
      store.db.exec("create temp trigger ignore_book before insert on gas begin select raise(ignore); end");
      await assert.rejects(account.signTransaction(replacement));
      store.db.exec("drop trigger ignore_book");
      assert.equal(maximum(), Number(request.gas * 20_000_000n));
      assert.deepEqual(hashes(), [hash]);

      const next = keccak256(await account.signTransaction(replacement));
      restart();
      assert.equal(guard.count(), n - 1);
      // A tenth over the version it replaces.
      assert.equal(maximum(), Number(request.gas * 22_000_001n));
      assert.deepEqual(hashes(), [hash, next].sort());
      land(next, request.nonce);
      assert.equal(guard.count(), n);
    });
  }
  assert.equal(guard.count(), 1_100);
  assert.ok(guard.exposure() <= 2_900_000_000_000_000n);
  assert.equal(store.db.prepare("select count(*) as n from gas").get()?.n, 1_103);
});
