import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import type { Address, TransactionSerializable } from "viem";
import { spending } from "../src/gas.ts";
import { pilotGas } from "../src/pilot-gas.ts";
import { openStore } from "../src/store.ts";

const desk: Address = "0x00000000000000000000000000000000000000d1";
const agent: Address = "0x00000000000000000000000000000000000000a1";
const cap = 80_000_000_000_000n;
const price = 25_000_000n;
const release = { purpose: "evidence", release: true } as const;
const funding = { purpose: "till", paymentId: "authorization" } as const;
const engagement = { purpose: "engagement", taskId: "run" } as const;
const payout = { purpose: "till", taskId: "run" } as const;
const request = (nonce: number, gas: bigint, bid = price) => ({
  type: "eip1559", chainId: 4663, nonce, to: agent, data: "0x1234", gas, maxFeePerGas: bid, maxPriorityFeePerGas: bid,
} as const);

function setup(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "sa-pilot-gas-"));
  const market = { fee: 20_038_000n, balance: cap };
  const open = () => {
    const store = openStore(dir);
    const pilot = pilotGas(store, { getGasPrice: async () => market.fee, getBalance: async () => market.balance }, desk);
    const reserved = () => BigInt(Number(store.db.prepare("select sum(wei) as total from pilot_gas").get()!.total));
    return { store, pilot, reserved };
  };
  let saved = open();
  t.after(() => {
    saved.store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return {
    ...saved, market,
    restart() {
      saved.store.close();
      saved = open();
      return saved;
    },
  };
}

test("19 changed measurements and one hire, through both payouts and the refund, fit exactly at the ceiling", async (t) => {
  const { pilot, reserved } = setup(t);
  await Promise.all(Array.from({ length: 19 }, (_, i) => spending(release, () => pilot.prepare(desk, request(i, 100_000n)))));
  await pilot.checkFunds();
  pilot.admit("run", "authorization");
  await assert.rejects(spending(release, () => pilot.prepare(desk, request(19, 21_000n))), { code: "pilot_gas" });
  await assert.rejects(spending(funding, () => pilot.prepare(desk, request(19, 200_001n))), { code: "pilot_gas" });
  await spending(funding, () => pilot.prepare(desk, request(19, 200_000n)));
  await spending(engagement, () => pilot.prepare(desk, request(20, 375_000n)));
  await spending(engagement, () => pilot.prepare(desk, request(21, 125_000n)));
  await assert.rejects(spending(engagement, () => pilot.prepare(desk, request(22, 21_000n))), { code: "pilot_gas" });
  for (const nonce of [22, 23, 24]) await spending(payout, () => pilot.prepare(desk, request(nonce, 200_000n)));
  assert.equal(reserved(), cap);
  await assert.rejects(spending(payout, () => pilot.prepare(desk, request(25, 21_000n))), { code: "pilot_gas" });
  assert.equal(reserved(), cap);
});

test("restarts preserve the claim and the greatest exposure of a nonce even for a reprice outside the original request", async (t) => {
  const first = setup(t);
  assert.throws(() => first.store.tx(() => {
    first.pilot.admit("wrong", "wrong");
    throw new Error("declined");
  }), /declined/);
  first.pilot.admit("run", "authorization");
  await spending(funding, () => first.pilot.prepare(desk, request(7, 100_000n, 20_000_000n)));
  const { pilot, reserved } = first.restart();
  assert.throws(() => pilot.admit("next", "other"), { code: "pilot_used" });
  assert.equal(reserved(), 2_000_000_000_000n);
  const bumped = await pilot.prepare(desk, request(7, 100_000n, 1_000_000_000n));
  assert.equal(bumped.maxFeePerGas, price);
  assert.equal(bumped.maxPriorityFeePerGas, price);
  await pilot.prepare(desk, request(7, 100_000n, 19_000_000n));
  assert.equal(reserved(), 100_000n * price);
  await spending(funding, () => pilot.prepare(desk, request(8, 100_000n)));
  await assert.rejects(spending(funding, () => pilot.prepare(desk, request(9, 100_000n))), { code: "pilot_gas" });
  assert.equal(reserved(), 200_000n * price);
});

test("the last available fees can be reserved only once, and a release that consumed the reserve cannot admit a hire", async (t) => {
  const { pilot, reserved } = setup(t);
  const attempts = await Promise.allSettled([0, 1].map((nonce) => spending(release, () => pilot.prepare(desk, request(nonce, 2_000_000n, 50_000_000n)))));
  assert.equal(attempts.filter((a) => a.status === "fulfilled").length, 1);
  assert.equal(reserved(), 2_000_000n * price);
  assert.throws(() => pilot.admit("run", "authorization"), { code: "pilot_gas" });
});

test("ordinary work, old obligations, unrelated settlements and routine renewals stay outside the pilot", async (t) => {
  const { pilot, reserved, market } = setup(t);
  pilot.admit("run", "authorization");
  market.fee = price + 1n;
  const ordinary = request(4, 5_000_000n, 2_000_000_000n);
  for (const use of [{ purpose: "job", taskId: "job" }, { purpose: "till", taskId: "prior" }, { purpose: "till", paymentId: "other" }, { purpose: "evidence", release: false }] as const) {
    assert.equal(await spending(use, () => pilot.prepare(desk, ordinary)), ordinary);
  }
  await assert.rejects(spending(engagement, () => pilot.prepare(desk, ordinary)), { code: "pilot_gas" });
  assert.equal(reserved(), 0n);
});

test("bad fees, an underfunded desk, other chains and unsupported transactions fail closed", async (t) => {
  const { pilot, reserved, market } = setup(t);
  market.balance = 32_500_000_000_000n - 1n;
  await assert.rejects(pilot.checkFunds(), { code: "pilot_gas" });
  market.balance = cap;
  market.fee = price + 1n;
  await assert.rejects(pilot.checkFunds(), { code: "pilot_gas" });
  market.fee = price;
  const tx = request(1, 21_000n);
  const invalid: TransactionSerializable[] = [
    { ...tx, nonce: undefined }, { ...tx, chainId: 8453 }, { ...tx, gas: 0n }, { ...tx, value: 1n },
    { ...tx, maxFeePerGas: 0n }, { ...tx, type: "eip7702", authorizationList: [] },
  ];
  for (const send of invalid) await assert.rejects(spending(release, () => pilot.prepare(desk, send)), { code: "pilot_gas" });
  assert.equal(reserved(), 0n);
  const legacy = await spending(release, () => pilot.prepare(desk, { type: "legacy", to: agent, chainId: 4663, nonce: 0, gas: 21_000n, gasPrice: price * 2n }));
  assert.equal(legacy.gasPrice, price);
  assert.equal(reserved(), 21_000n * price);
});
