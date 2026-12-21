import assert from "node:assert/strict";
import { test } from "node:test";
import { encodeFunctionData, erc20Abi, zeroAddress, type TransactionSerializable } from "viem";
import { zeniJob as reader } from "../src/board/contract.ts";
import { seaport } from "../src/board/otc-wire.ts";
import { CHAIN_ID, USDG } from "../src/chain.ts";
import { spending } from "../src/gas.ts";
import { releaseStart } from "../src/release-start.ts";
import type { ReleaseGas } from "../src/release-gas.ts";
import type { Store } from "../src/store.ts";

const sha256 = "1".repeat(64);
const resume = () => ({ reason: "release", since: 1 });

function fixture() {
  const clock = 1_800_000_000;
  const row = { status: "idle", evidence: JSON.stringify({ composeHash: "previous" }) };
  const store = {
    agents: { list: () => Array.from({ length: 1100 }, (_, i) => ({ ...row, wallet: String(i), kind: i < 100 ? "pool" : "seat" })) },
    pending: { list: () => [] },
  } as unknown as Store;
  let marker: string | undefined;
  const guard: ReleaseGas = {
    count: () => 1100, lookup: () => undefined,
    handedBack: measurement => marker === measurement,
    handback(measurement, lift) {
      const was = lift();
      if (!was) throw new Error("no pause");
      marker = measurement;
      return was;
    },
    prepare: async (_, req, exclusive) => {
      if (exclusive) throw new Error("release only");
      return req;
    },
  };
  const boot = () => releaseStart(guard, store, "new", () => clock);
  const release = boot();
  const verify = async (age = 60, wallets = 1102) => release.verify(async () => ({
    statement: { format: "shipped-agents/backup-check/v1", sha256, backupAt: clock - age, wallets, files: 2460, nonce: "a".repeat(32) },
    proof: { type: "tdx", quote: "0x01", attestation: "0x01" },
  }))(new Request("https://desk.test"));
  return { boot, release, row, verify };
}

test("a new release needs a fresh full backup, then explicit approval of that digest", async () => {
  const { boot, release, row, verify } = fixture();
  const start = () => release.start(sha256);
  assert.throws(start, /fresh/);
  await verify(0, 21);
  assert.throws(start, /fresh/);
  await verify(1801);
  assert.throws(start, /fresh/);
  await verify(-10);
  assert.throws(start, /fresh/);
  await verify();
  assert.throws(() => release.start("2".repeat(64)), /fresh/);
  assert.equal(release.enabled(), false);
  await assert.rejects(release.prepare(zeroAddress, { type: "legacy" }), /backup/);
  start();
  assert.equal(release.enabled(), true);
  assert.equal(release.complete(), false);
  assert.throws(() => release.finish(() => null), /all runtime/);
  await assert.rejects(release.prepare(zeroAddress, { type: "legacy" }), /release only/);
  assert.throws(start, /fresh/);
  assert.equal(boot().enabled(), false);
  row.evidence = JSON.stringify({ composeHash: "new" });
  assert.equal(release.complete(), true);
  await assert.rejects(release.prepare(zeroAddress, { type: "legacy" }), /release only/);
  assert.throws(() => release.finish(() => null), /no pause/);
  assert.equal(release.resumed(), false);
  release.finish(resume);
  assert.equal(release.resumed(), true);
  assert.deepEqual(await release.prepare(zeroAddress, { type: "legacy" }), { type: "legacy" });
  const restarted = boot();
  assert.equal(restarted.enabled(), true);
  await assert.rejects(restarted.prepare(zeroAddress, { type: "legacy" }), /release only/);
  assert.throws(() => restarted.finish(() => { throw new Error("storage failed"); }), /storage failed/);
  await assert.rejects(restarted.prepare(zeroAddress, { type: "legacy" }), /release only/);
  restarted.finish(resume);
  assert.deepEqual(await restarted.prepare(zeroAddress, { type: "legacy" }), { type: "legacy" });
});

test("after a restart only the exact Reader revocation can clear a blocked resume, with all proofs complete", async () => {
  const { boot, release, row, verify } = fixture();
  const buyerRevoke = { nonce: 31, gas: 70000n, gasPrice: 20_000_000n };
  const use = { purpose: "holding", agentId: String(reader.agentId), buyerRevoke } as const;
  const approve = (amount: bigint) => encodeFunctionData({ abi: erc20Abi, functionName: "approve", args: [seaport, amount] });
  const tx = { type: "legacy", chainId: CHAIN_ID, to: USDG, data: approve(0n), ...buyerRevoke } as const;
  const prepare = (guard: typeof release, change = {}, signer = reader.wallet) =>
    spending(use, () => guard.prepare(signer, { ...tx, ...change } as TransactionSerializable));
  await assert.rejects(prepare(release), /backup/);
  await verify();
  release.start(sha256);
  await assert.rejects(prepare(release), /release only/);
  row.evidence = JSON.stringify({ composeHash: "new" });
  await assert.rejects(prepare(release), /release only/);
  const unconfirmed = boot();
  await assert.rejects(prepare(unconfirmed), /release only/);
  assert.throws(() => unconfirmed.finish(() => { throw new Error("storage failed"); }), /storage failed/);
  assert.equal(unconfirmed.resumed(), false);
  await assert.rejects(prepare(boot()), /release only/);
  release.finish(resume);
  await assert.rejects(prepare(unconfirmed), /release only/);
  const restarted = boot();
  assert.equal(restarted.resumed(), false);
  await assert.rejects(restarted.prepare(reader.wallet, tx), /release only/);
  await assert.rejects(prepare(restarted, {}, zeroAddress), /release only/);
  for (const change of [{ to: seaport }, { chainId: 8453 }, { data: approve(1n) }, { data: "0x" }, { value: 1n },
    { nonce: 32 }, { gasPrice: 21_000_000n }, { gas: 71_000n }, { type: "eip1559" }]) {
    await assert.rejects(prepare(restarted, change), /release only/);
  }
  for (const change of [{ agentId: "1" }, { purpose: "job" as const }, { release: true }, { taskId: "x" }]) {
    await assert.rejects(spending({ ...use, ...change }, () => restarted.prepare(reader.wallet, tx)), /release only/);
  }
  assert.deepEqual(await prepare(restarted), tx);
  assert.equal(restarted.resumed(), false);
  await assert.rejects(restarted.prepare(reader.wallet, tx), /release only/);
  row.evidence = JSON.stringify({ composeHash: "previous" });
  await assert.rejects(prepare(restarted), /release only/);
});
