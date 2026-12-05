import { test } from "node:test";
import assert from "node:assert/strict";
import type { PublicClient } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import type { AgentPool } from "../src/agents.ts";
import { USDG, type Chains } from "../src/chain.ts";
import { DEV_PRICES, loadConfig } from "../src/config.ts";
import { fundingNeeds } from "../src/funding.ts";

/** One pool agent holding `usdg` and plenty of gas, and the desk with gas too. */
function world(usdg: bigint) {
  const account = privateKeyToAccount(generatePrivateKey());
  const agent = { id: 1n, row: { agent_id: "1", kind: "pool", status: "active" }, account };
  const pool = { waiting: () => [], all: () => [agent] } as unknown as AgentPool;
  const chains = { reads: { getBalance: async () => 10n ** 18n, readContract: async () => usdg } } as unknown as Chains;
  return { pool, chains, agent: account.address };
}

const desk = privateKeyToAccount(generatePrivateKey()).address;

test("the pool agent's floor covers a bond on the largest job for every job it may bond in a day", async () => {
  const config = loadConfig({ ...DEV_PRICES, SA_DATA_DIR: "/tmp/sa-funding" });
  assert.equal(config.prices.jobMax, 10_000_000n);
  assert.equal(config.caps.find((c) => c.asset === USDG)!.perDay, 50_000_000n);
  const { pool, chains, agent } = world(3_000_000n);
  const [need] = await fundingNeeds({ config, chains, pool, desk });
  assert.deepEqual({ address: need!.address, amount: need!.amount, token: need!.token }, { address: agent, amount: "47", token: "USDG" }, "50 bonds of 1 USDG, less the 3 it holds");
  assert.match(need!.why, /worker bonds on 50 jobs of 10 USDG, as many as it may bond in a day/);
});

test("a daily cap below one bond still asks for the one bond the next job needs, and a task's purchases beside it", async () => {
  const caps = JSON.stringify([{ chainId: 4663, asset: USDG, symbol: "USDG", decimals: 6, perPayment: "500000", perJob: "500000", perDay: "500000" }]);
  const config = loadConfig({ ...DEV_PRICES, SA_DATA_DIR: "/tmp/sa-funding", SA_CAPS: caps });
  const { pool, chains } = world(0n);
  const [need] = await fundingNeeds({ config, chains, pool, desk });
  assert.equal(need!.amount, "1.5");
  assert.match(need!.why, /the worker bond on a job of 10 USDG and one task's purchases at its 0.5 USDG cap/);
});

test("on a desk that quotes jobs up to 1,500 USDG, the floor is that job's 150 USDG bond and a task's purchases, with the default caps", async () => {
  const config = loadConfig({ ...DEV_PRICES, SA_PRICE_JOB_MAX: "1500", SA_DATA_DIR: "/tmp/sa-funding" });
  const { pool, chains, agent } = world(0n);
  const [need] = await fundingNeeds({ config, chains, pool, desk });
  assert.deepEqual({ address: need!.address, amount: need!.amount, token: need!.token }, { address: agent, amount: "170", token: "USDG" });
  assert.match(need!.why, /the worker bond on a job of 1500 USDG and one task's purchases at its 20 USDG cap/);
});

test("with SA_BOND_DAY at two largest bonds, the floor holds both", async () => {
  const config = loadConfig({ ...DEV_PRICES, SA_PRICE_JOB_MAX: "1500", SA_BOND_DAY: "300", SA_DATA_DIR: "/tmp/sa-funding" });
  const { pool, chains } = world(0n);
  const [need] = await fundingNeeds({ config, chains, pool, desk });
  assert.equal(need!.amount, "300");
  assert.match(need!.why, /worker bonds on 2 jobs of 1500 USDG, as many as it may bond in a day/);
});

test("the desk's gas floor follows what gas costs now, and never drops below 0.0001 ETH", async () => {
  const config = loadConfig({ ...DEV_PRICES, SA_DATA_DIR: "/tmp/sa-funding" });
  const pool = { waiting: () => [], all: () => [] } as unknown as AgentPool;
  const deskNeed = async (maxFeePerGas: bigint) => {
    const chains = { reads: { getBalance: async () => 0n, estimateFeesPerGas: async () => ({ maxFeePerGas }) } } as unknown as Chains;
    return (await fundingNeeds({ config, chains, pool, desk })).find((n) => n.address === desk)!.amount;
  };
  assert.equal(await deskNeed(20_000_000n), "0.0001", "at 0.02 gwei, as before");
  assert.equal(await deskNeed(1_000_000n), "0.0001", "the floor holds when gas is cheaper");
  assert.equal(await deskNeed(1_000_000_000n), "0.005", "at 1 gwei it keeps twenty-five sends' worth");
});

test("a chain that cannot be read lists its needs with no amount, and the other chains' needs still show", async () => {
  const config = loadConfig({ ...DEV_PRICES, SA_DEV: "1", SA_CHAIN_ID: "4663" });
  const agent = privateKeyToAccount(generatePrivateKey()).address;
  const down = () => Promise.reject(new Error("rate limited"));
  const home = { getBalance: async () => 0n, readContract: async () => 0n } as unknown as PublicClient;
  const other = { getBalance: down } as unknown as PublicClient;
  const chains = {
    reads: home,
    networks: new Map([
      [4663, { reads: home, spec: { name: "chain 4663", gas: true, minGas: 1n } }],
      [9999, { reads: other, spec: { name: "Another Chain", gas: true, minGas: 1n } }],
    ]),
  } as unknown as Chains;
  const pool = { waiting: () => [], all: () => [{ id: 1n, row: { agent_id: "1", kind: "pool", status: "idle" }, account: { address: agent } }] } as unknown as AgentPool;

  const needs = await fundingNeeds({ config, chains, pool, desk });
  assert.deepEqual(
    needs.map((n) => [n.address, n.token, n.chain, n.amount]),
    [
      [desk, "ETH", "chain 4663", "0.0001"],
      [agent, "ETH", "chain 4663", "0.00005"],
      [agent, "ETH", "Another Chain", null],
      [agent, "USDG", "chain 4663", "50"],
    ],
  );

  const failing = { getBalance: down, readContract: down } as unknown as PublicClient;
  const offline = await fundingNeeds({ config, chains: { reads: failing } as unknown as Chains, pool, desk });
  assert.deepEqual(offline.map((n) => [n.address, n.token, n.amount]), [[desk, "ETH", null], [agent, "ETH", null], [agent, "USDG", null]], "the home chain down still lists every wallet");
});
