import { test } from "node:test";
import assert from "node:assert/strict";
import type { Address } from "viem";
import { DEEDS, USDG } from "../src/chain.ts";
import { rosterSchema } from "../src/shapes.ts";
import { deskWorld } from "./desk-world.ts";

test("a fixed-price job skips a full agent without switching a named hire or taking the agent off runs", async (t) => {
  const d = await deskWorld({ env: { SA_PRICE_JOB_MIN: "5", SA_PRICE_JOB_MAX: "5", SA_BOND_DAY: "0.5" } });
  t.after(() => d.stop());
  const first = await d.addAgent("pool");
  const second = await d.addAgent("pool");
  const client = await d.client(5_000_000n);
  const request = { product: "job", client: client.address, reviewer: (await d.client()).address, amount: "5", title: "Market scan", brief: "List the five largest sellers on Base with sources.", deadline: Math.floor(Date.now() / 1000) + 7 * 86_400 };
  const full = (id: string) => d.books(id).authorize(d.policy, d.store.agents.get(id)!.wallet as Address, { kind: "bond", agentId: id, scope: "task:day", client: null, mark: null, product: null, skill: null, purpose: "Worker bond on the job", chainId: d.config.chainId, asset: USDG, amount: 500_000n, to: DEEDS }).seq;
  const roster = async () => rosterSchema.parse(await (await d.request("/v1/agents")).json()).agents.map(({ agentId, takes, free }) => [agentId, takes, free]);
  const count = () => d.store.db.prepare("select count(*) as n from quotes").get();
  for (const id of [first, second]) await d.mint(d.store.agents.get(id)!.wallet as Address, 500_000n);
  await d.desk.refreshJobFunds();
  const posted = full(first);
  assert.deepEqual(await roster(), [[first, ["run"], true], [second, ["job", "run"], true]]);
  assert.equal((await d.quote(request)).typedData.message.agentId, second);
  assert.equal((await d.quote({ product: "run", client: client.address, docsUrl: "https://docs.example.com", brief: "Sign up from the docs and make one paid call.", agent: first })).typedData.message.agentId, first);
  const before = count();
  const named = await d.post("/v1/quotes", { ...request, agent: first });
  assert.equal(named.status, 409);
  assert.ok(((await named.json()) as { detail: string }).detail.includes(`Free for a job now: ${second}.`));
  full(second);
  const blocked = await d.post("/v1/quotes", request);
  assert.equal(blocked.status, 503);
  assert.equal(((await blocked.json()) as { error: string }).error, "agent_unavailable");
  const unavailable = await d.post("/v1/quotes", { ...request, agent: second });
  assert.equal(unavailable.status, 503);
  for (const response of [blocked, unavailable]) {
    const wait = Number(response.headers.get("retry-after"));
    assert.ok(wait > 0 && wait <= 15, "a returned bond can free capacity by the next refresh");
  }
  assert.deepEqual(count(), before, "a refusal stores no quote");
  assert.deepEqual(d.store.tasks.forAgent(first), []);
  assert.deepEqual(d.store.tasks.forAgent(second), []);
  assert.deepEqual([d.books(first).entries().length, d.books(second).entries().length], [1, 1], "the preview writes neither ledger");
  d.books(first).fail(posted, "Job canceled.");
  assert.deepEqual(await roster(), [[first, ["job", "run"], true], [second, ["run"], true]]);
  assert.equal((await d.quote(request)).typedData.message.agentId, first);
});
