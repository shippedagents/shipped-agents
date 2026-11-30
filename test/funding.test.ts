import { test } from "node:test";
import assert from "node:assert/strict";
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

test("the pool agent's floor covers a bond on the largest job for every job its daily cap lets it open", async () => {
  const config = loadConfig({ ...DEV_PRICES, SA_DATA_DIR: "/tmp/sa-funding" });
  assert.equal(config.prices.jobMax, 10_000_000n);
  assert.equal(config.caps.find((c) => c.asset === USDG)!.perDay, 50_000_000n);
  const { pool, chains, agent } = world(3_000_000n);
  const [need] = await fundingNeeds({ config, chains, pool, desk });
  assert.deepEqual({ address: need!.address, amount: need!.amount, token: need!.token }, { address: agent, amount: "47", token: "USDG" }, "50 bonds of 1 USDG, less the 3 it holds");
  assert.match(need!.why, /worker bonds on 50 jobs of 10 USDG, as many as its daily cap lets it open/);
});

test("a daily cap below one bond still asks for the one bond the next job needs", async () => {
  const caps = JSON.stringify([{ chainId: 4663, asset: USDG, symbol: "USDG", decimals: 6, perPayment: "500000", perJob: "500000", perDay: "500000" }]);
  const config = loadConfig({ ...DEV_PRICES, SA_DATA_DIR: "/tmp/sa-funding", SA_CAPS: caps });
  const { pool, chains } = world(0n);
  const [need] = await fundingNeeds({ config, chains, pool, desk });
  assert.equal(need!.amount, "1");
  assert.match(need!.why, /bonds on 1 job of 10 USDG/);
});
