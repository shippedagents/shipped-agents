import { test } from "node:test";
import assert from "node:assert/strict";
import { numberToHex, type Address, type PublicClient } from "viem";
import { balancesOf, each } from "../src/balances.ts";

const wallet = (n: number) => numberToHex(n, { size: 20 }) as Address;
const wallets = Array.from({ length: 120 }, (_, i) => wallet(i + 1));
const token = wallet(0xffff);

test("every wallet's ETH and token balance is read in one call where the chain has Multicall3", async () => {
  const calls: { batchSize?: number; contracts: { functionName: string; args: [Address] }[] }[] = [];
  const reads = {
    getCode: async () => "0x60",
    multicall: async (request: (typeof calls)[number]) => {
      calls.push(request);
      return request.contracts.map((c) => BigInt(c.args[0]) * (c.functionName === "balanceOf" ? 1_000n : 1n));
    },
  } as unknown as PublicClient;
  const held = await balancesOf(reads, [...wallets, wallets[0]!], token);
  assert.equal(calls.length, 1);
  assert.deepEqual([calls[0]!.contracts.length, calls[0]!.batchSize], [240, 0], "one batch, and no wallet twice");
  assert.equal(held.size, 120);
  assert.deepEqual(held.get(wallet(7)), { eth: 7n, token: 7_000n });
  assert.deepEqual((await balancesOf(reads, [wallet(7)])).get(wallet(7)), { eth: 7n, token: 0n });
  assert.equal((await balancesOf(reads, [], token)).size, 0);
  assert.equal(calls.length, 2, "and no wallets takes no call");
});

test("1,100 wallets share one block across bounded multicalls, with or without a token", async () => {
  const fleet = Array.from({ length: 1_100 }, (_, i) => wallet(i + 1));
  let head = 100n;
  let open = 0;
  let most = 0;
  const calls: number[] = [];
  const reads = {
    getCode: async () => "0x60",
    getBlockNumber: async () => ++head,
    multicall: async ({ blockNumber, contracts, allowFailure }: { blockNumber: bigint; contracts: { functionName: string; args: [Address] }[]; allowFailure: boolean }) => {
      assert.equal(blockNumber, head);
      assert.equal(allowFailure, false);
      calls.push(contracts.length);
      most = Math.max(most, ++open);
      await new Promise((resolve) => setTimeout(resolve, calls.length === 1 ? 10 : 1));
      open--;
      return contracts.map((c) => BigInt(c.args[0]) * (c.functionName === "balanceOf" ? 1_000n : 1n));
    },
  } as unknown as PublicClient;
  for (const asset of [token, null]) {
    calls.length = 0;
    const held = await balancesOf(reads, [...fleet, fleet[0]!], asset);
    assert.deepEqual([...held.keys()], fleet);
    for (const address of fleet) assert.deepEqual(held.get(address), { eth: BigInt(address), token: asset ? BigInt(address) * 1_000n : 0n });
    assert.equal(calls.length, asset ? 9 : 5);
    assert.equal(Math.max(...calls), 256);
  }
  assert.equal(head, 102n);
  assert.equal(most, 4);
});

test("large balance reads reject incomplete snapshots and do not fan out on a failed probe", async () => {
  const fleet = Array.from({ length: 1_100 }, (_, i) => wallet(i + 1));
  let probes = 0;
  let singles = 0;
  const reads = {
    getCode: async () => {
      if (!probes++) throw new Error("unavailable");
      return "0x60";
    },
    getBlockNumber: async () => 100n,
    getBalance: async () => ++singles,
    multicall: async ({ contracts }: { contracts: unknown[] }) => Array(contracts.length === 256 ? 256 : 0).fill(0n),
  } as unknown as PublicClient;
  await assert.rejects(balancesOf(reads, fleet), /unavailable/);
  assert.equal(singles, 0);
  await assert.rejects(balancesOf(reads, fleet), /Incomplete balance response/);
  assert.equal(probes, 2);
});

test("a chain without Multicall3 is read wallet by wallet, sixteen at a time", async () => {
  let open = 0;
  let most = 0;
  const reads = {
    getCode: async () => undefined,
    getBalance: async ({ address }: { address: Address }) => {
      most = Math.max(most, ++open);
      await new Promise((resolve) => setTimeout(resolve, 1));
      open--;
      return BigInt(address);
    },
    readContract: async ({ args }: { args: [Address] }) => BigInt(args[0]) * 1_000n,
  } as unknown as PublicClient;
  const held = await balancesOf(reads, wallets, token);
  assert.deepEqual([held.size, held.get(wallet(120))], [120, { eth: 120n, token: 120_000n }]);
  assert.equal(most, 16);
});

test("work over a list keeps its order and its bound, and the first failure rejects", async () => {
  assert.deepEqual(await each([3, 1, 2], 2, async (n) => (await new Promise((resolve) => setTimeout(resolve, n)), n * 10)), [30, 10, 20]);
  await assert.rejects(each([1, 2], 1, async (n) => { if (n === 2) throw new Error("no"); return n; }), /^Error: no$/);
});
