import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { rosterSchema } from "../src/shapes.ts";
import { deskWorld, until, type DeskWorld } from "./desk-world.ts";

/** The agents a client chooses from, and a quote for the one it chose. */
let d: DeskWorld;
before(async () => {
  d = await deskWorld({ env: { SA_LIMITS: JSON.stringify({ ip: { burst: 5000, perMinute: 5000 }, quoteIp: { burst: 500, perMinute: 500 }, quoteClient: { burst: 500, perMinute: 500 } }) } });
});
after(() => d.stop());

const DESK = "http://desk.test";
const brief = "Answer our partner inbox and keep notes on every thread.";
const roster = async () => rosterSchema.parse(await (await d.request("/v1/agents")).json()).agents;
const refusal = async (body: Record<string, unknown>) => {
  const res = await d.post("/v1/quotes", body);
  return { status: res.status, ...((await res.json()) as { error: string; detail: string }) };
};

test("the desk lists each agent a client can choose, with its name, what it takes, whether it is free, its skills and the work its record shows", async () => {
  const pool = await d.addAgent("pool");
  const seat = await d.addAgent("seat");
  const listed = await roster();
  const of = (id: string) => listed.find((a) => a.agentId === id)!;
  assert.deepEqual([of(pool).name, of(pool).takes, of(pool).free], [`Shipped Agent ${pool}`, ["job", "run"], true]);
  assert.deepEqual([of(seat).name, of(seat).takes, of(seat).free], [`Shipped Agent ${seat}`, ["seat"], true]);
  assert.deepEqual(of(seat).record, { since: of(seat).record.since, jobsAccepted: 0, jobsRefunded: 0, runsDelivered: 0, seatMonths: 0 });

  const client = await d.client(20_000_000n);
  const q = await d.quote({ product: "seat", client: client.address, brief, agent: seat });
  const res = await d.payer(client)(`${DESK}/v1/quotes/${q.quoteId}/pay`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ signature: await d.sign(client, q) }) });
  const { task } = (await res.json()) as { task: { id: string } };
  await until(() => d.store.tasks.get(task.id)!.state === "working", "the seat to start");
  const held = (await roster()).find((a) => a.agentId === seat)!;
  assert.deepEqual([held.free, held.record.seatMonths], [false, 1], "a held seat agent is not free, and its month is on its record");

  // A job's ending is the chain's to say; the record counts what the desk recorded.
  for (const [product, state] of [["job", "paid"], ["job", "paid"], ["job", "refunded"], ["run", "delivered"], ["run", "failed"]] as const) {
    d.store.db.prepare("insert into tasks (id, product, quote_id, engagement_id, agent_id, client, job_id, payment_key, signature, parent, brief, state, created_at, updated_at) values (?, ?, ?, null, ?, ?, null, null, null, null, null, ?, 0, 0)").run(crypto.randomUUID(), product, crypto.randomUUID(), pool, client.address, state);
  }
  assert.deepEqual((await roster()).find((a) => a.agentId === pool)!.record, { since: of(pool).record.since, jobsAccepted: 2, jobsRefunded: 1, runsDelivered: 1, seatMonths: 0 });

  d.store.agents.setStatus(pool, "retired");
  assert.equal((await roster()).some((a) => a.agentId === pool), false, "a retired agent is not offered");
  d.store.agents.setStatus(pool, "active");
});

test("a quote goes to the agent the client chose when it is free, and is refused with the free ones named when it is not", async () => {
  const client = await d.client(20_000_000n);
  const first = await d.addAgent("seat");
  const second = await d.addAgent("seat");
  // The desk on its own would quote the agent with the fewest open quotes; the client's choice decides instead.
  await d.quote({ product: "seat", client: client.address, brief, agent: first });
  const chosen = await d.quote({ product: "seat", client: client.address, brief, agent: first });
  assert.equal((chosen.terms as { agentId: string }).agentId, first);
  assert.equal(((await d.quote({ product: "seat", client: client.address, brief, agent: second })).terms as { agentId: string }).agentId, second);

  const pool = (await roster()).find((a) => a.takes.includes("job"))!.agentId;
  const wrong = await refusal({ product: "seat", client: client.address, brief, agent: pool });
  assert.deepEqual([wrong.status, wrong.error], [409, "agent_unavailable"]);
  assert.match(wrong.detail, new RegExp(`^Agent ${pool} is not free for a seat now\\. Free for a seat now: [\\d, ]*${first}[\\d, ]*\\. Nothing was signed\\.$`));
  const unknown = await refusal({ product: "seat", client: client.address, brief, agent: "999999" });
  assert.deepEqual([unknown.status, unknown.error], [409, "agent_unavailable"]);
  assert.match(unknown.detail, /^This desk has no agent 999999\. Free for a seat now: /);
  const forJob = await refusal({ product: "run", client: client.address, docsUrl: "https://docs.example.com/start", brief: "Follow the quickstart and note every place a new customer gets stuck.", agent: first });
  assert.deepEqual([forJob.status, forJob.error], [409, "agent_unavailable"]);
  assert.match(forJob.detail, new RegExp(`Free for a run now: ${pool}\\.`));
  assert.equal(((await d.quote({ product: "run", client: client.address, docsUrl: "https://docs.example.com/start", brief: "Follow the quickstart and note every place a new customer gets stuck.", agent: pool })).terms as { agentId: string }).agentId, pool);
  assert.equal((await refusal({ product: "seat", client: client.address, brief, agent: "first" })).status, 400);
  const renewal = await refusal({ product: "seat", client: client.address, brief, agentId: first, agent: first });
  assert.deepEqual([renewal.status, renewal.error, renewal.detail], [400, "bad_request", "A renewal keeps its seat's agent. Leave agent out."]);
});
