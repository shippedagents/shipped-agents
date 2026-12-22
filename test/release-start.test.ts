import assert from "node:assert/strict";
import { test } from "node:test";
import { encodeFunctionData, erc20Abi, zeroAddress, type Address, type TransactionSerializable } from "viem";
import { zeniJob as reader } from "../src/board/contract.ts";
import { seaport } from "../src/board/otc-wire.ts";
import { CHAIN_ID, USDG } from "../src/chain.ts";
import { spending } from "../src/gas.ts";
import { releaseStart } from "../src/release-start.ts";
import type { ReleaseGas } from "../src/release-gas.ts";
import type { Store } from "../src/store.ts";

const sha256 = "1".repeat(64);
const desk = "0xc0ffee0000000000000000000000000000000001";
const agentWallet: Address = "0x00000000000000000000000000000000000000aa";
const resume = () => ({ reason: "release", since: 1 });

function fixture() {
  const clock = 1_800_000_000;
  const row = { status: "idle", evidence: JSON.stringify({ composeHash: "previous" }) };
  const store = {
    agents: { list: () => Array.from({ length: 1100 }, (_, i) => ({ ...row, wallet: String(i), kind: i < 100 ? "pool" : "seat" })) },
    pending: { list: () => [] },
  } as unknown as Store;
  let marker: string | undefined;
  const open: number[] = [];
  const guard = {
    settings: { agents: 1100, wallets: 1102, wallet: desk },
    unsettledNonces: () => open,
    versionsAt: () => [{ state: "signed" }],
    status: () => ({}),
    handedBack: (measurement: string) => marker === measurement,
    handback(measurement: string, complete: () => boolean, lift: () => unknown) {
      if (!complete()) throw new Error("incomplete");
      const was = lift();
      if (!was) throw new Error("no pause");
      marker = measurement;
      return was;
    },
    prepare: async (_: Address, req: TransactionSerializable, exclusive: boolean) => {
      if (exclusive) throw new Error("release only");
      return req;
    },
  } as unknown as ReleaseGas;
  const boot = () => releaseStart(guard, store, "new", { pool: 100, now: () => clock });
  const release = boot();
  const verify = async (age = 60, wallets = 1102) => release.verify(async () => ({
    statement: { format: "shipped-agents/backup-check/v1", sha256, backupAt: clock - age, wallets, files: 2460, nonce: "a".repeat(32) },
    proof: { type: "tdx", quote: "0x01", attestation: "0x01" },
  }))(new Request("https://desk.test"));
  return { boot, release, row, verify, open };
}

const home = { type: "legacy", chainId: CHAIN_ID } as const;

test("a new release needs a fresh full backup, then explicit approval of that digest", async () => {
  const { boot, release, row, verify, open } = fixture();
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
  await assert.rejects(release.prepare(desk, home), /backup/);
  start();
  assert.equal(release.enabled(), true);
  assert.equal(release.complete(), false);
  assert.throws(() => release.finish(() => null), /all runtime/);
  await assert.rejects(release.prepare(desk, home), /release only/);
  assert.throws(start, /fresh/);
  assert.equal(boot().enabled(), false);
  row.evidence = JSON.stringify({ composeHash: "new" });
  open.push(1700);
  assert.equal(release.complete(), false, "a proof that may still land holds the renewal open");
  open.pop();
  assert.equal(release.complete(), true);
  await assert.rejects(release.prepare(desk, home), /release only/);
  assert.throws(() => release.finish(() => null), /no pause/);
  assert.equal(release.resumed(), false);
  release.finish(resume);
  assert.equal(release.resumed(), true);
  assert.deepEqual(await release.prepare(desk, home), home);
  const restarted = boot();
  assert.equal(restarted.enabled(), true);
  await assert.rejects(restarted.prepare(desk, home), /release only/);
  assert.throws(() => restarted.finish(() => { throw new Error("storage failed"); }), /storage failed/);
  await assert.rejects(restarted.prepare(desk, home), /release only/);
  restarted.finish(resume);
  assert.deepEqual(await restarted.prepare(desk, home), home);
});

test("while a renewal is open only the renewal wallet's home-chain nonce is held; other wallets keep the paused desk's rules", async () => {
  const { release, verify } = fixture();
  // Before: every send from every wallet was refused until the renewal finished, refunds and payouts included.
  const refund = { type: "legacy", chainId: CHAIN_ID, to: USDG, data: encodeFunctionData({ abi: erc20Abi, functionName: "transfer", args: [zeroAddress, 1n] }) } as const;
  for (const purpose of ["payment", "job", "pool", "holding", "sweep", "till"] as const) {
    assert.deepEqual(await spending({ purpose }, () => release.prepare(agentWallet, refund)), refund);
  }
  // The desk wallet on another chain shares no nonce with the renewal.
  const base = { ...refund, chainId: 8453 };
  assert.deepEqual(await release.prepare(desk, base), base);
  // What would change the roster or a binding waits for the handback, from any wallet.
  for (const use of [{ purpose: "registration" }, { purpose: "rotation" }, { purpose: "evidence", release: true }] as const) {
    await assert.rejects(spending(use, () => release.prepare(agentWallet, refund)), { code: "release_gas" });
  }
  // The till's payouts and refunds go out from the desk wallet on the home chain: held before and during the renewal.
  await assert.rejects(spending({ purpose: "till" }, () => release.prepare(desk, refund)), /backup/);
  await assert.rejects(release.prepare(desk, { ...refund, chainId: undefined }), /backup/);
  await verify();
  release.start(sha256);
  await assert.rejects(spending({ purpose: "till" }, () => release.prepare(desk, refund)), /release only/);
});

test("the Reader's revocation is an agent-wallet send and passes the renewal's gate; the buyer's own checks still decide it", async () => {
  const { release, verify } = fixture();
  const buyerRevoke = { nonce: 31, gas: 70000n, gasPrice: 20_000_000n };
  const tx = { type: "legacy", chainId: CHAIN_ID, to: USDG, data: encodeFunctionData({ abi: erc20Abi, functionName: "approve", args: [seaport, 0n] }), ...buyerRevoke } as const;
  const use = { purpose: "holding", agentId: String(reader.agentId), buyerRevoke } as const;
  assert.deepEqual(await spending(use, () => release.prepare(reader.wallet, tx)), tx);
  await verify();
  release.start(sha256);
  assert.deepEqual(await spending(use, () => release.prepare(reader.wallet, tx)), tx);
});
