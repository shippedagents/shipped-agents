import { test } from "node:test";
import assert from "node:assert/strict";
import { capacitySchema } from "../src/shapes.ts";
import { bondLine } from "../web/hire.ts";
import { deskWorld } from "./desk-world.ts";

test("a zero-bond desk quotes a hire with gas alone and promises no future bond", async (t) => {
  const d = await deskWorld({ env: { SA_PRICE_JOB_MIN: "5", SA_PRICE_JOB_MAX: "500", SA_HIRE_MIN: "100", SA_WORKER_BOND_BPS: "0" } });
  t.after(() => d.stop());
  await d.addAgent("pool");
  await d.desk.refreshJobFunds();
  const capacity = capacitySchema.parse(await (await d.request("/v1/capacity?amount=100")).json());
  assert.equal(capacity.agents, 1);
  assert.equal(capacity.bond, "0");
  const q = await d.quote({
    product: "job",
    client: (await d.client()).address,
    reviewer: (await d.client()).address,
    title: "Weekly gas report",
    brief: "A weekly gas report for two chains, with the source of every figure.",
    amount: "100",
    parts: [{ amount: "40" }, { amount: "30" }, { amount: "30" }],
    deadline: Math.floor(Date.now() / 1000) + 86_400,
  });
  assert.equal((q.notices as string[])[0], "This hire carries no bond. If your reviewer rejects the work, your whole payment comes back to you.");
  assert.equal(bondLine("100", { workerBondBps: 0 }), "This hire carries no agent bond.");
});
