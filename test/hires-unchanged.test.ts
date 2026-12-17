import { test } from "node:test";
import assert from "node:assert/strict";
import type { Address } from "viem";
import { capacitySchema } from "../src/shapes.ts";
import { deskWorld } from "./desk-world.ts";

// One desk world a file: the nonce queues are the process's, and a second chain behind them would wait out the first.
const USDG = 1_000_000n;

test("a desk without the hire settings answers capacity with no minimum and no parts, and quotes no notices", async (t) => {
  const d = await deskWorld();
  t.after(() => d.stop());
  const agent = await d.addAgent("pool");
  await d.mint(d.store.agents.get(agent)!.wallet as Address, 5n * USDG);
  await d.desk.refreshJobFunds();
  const c = capacitySchema.parse(await (await d.request("/v1/capacity")).json());
  assert.deepEqual(c, { amount: "1000000", bond: "100000", agents: 1, of: 1, min: null, partsPerAgent: null });
  const buyer = await d.client(10n * USDG);
  const q = await d.quote({ product: "job", client: buyer.address, reviewer: (await d.client()).address, amount: "1", title: "Market scan", brief: "List the five largest sellers on Base with sources.", deadline: Math.floor(Date.now() / 1000) + 3 * 86_400 });
  assert.equal(q.typedData.message.agentId, agent);
  assert.ok(!("notices" in q) || (q.notices as unknown[]).length === 0, "no hire notices on a desk that takes no hires");
  const parts = await d.post("/v1/quotes", { product: "job", client: buyer.address, reviewer: (await d.client()).address, amount: "2", title: "Market scan", brief: "List the five largest sellers on Base with sources.", deadline: Math.floor(Date.now() / 1000) + 3 * 86_400, parts: [{ amount: "1" }, { amount: "1" }] });
  assert.equal(parts.status, 400);
  assert.equal(((await parts.json()) as { error: string }).error, "parts_unavailable");
});
