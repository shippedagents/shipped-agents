import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { submitHash, type ProductInput } from "../src/catalog.ts";
import { rosterSchema } from "../src/shapes.ts";
import { toBundle, type Entry } from "../src/skills/check.ts";
import { catalogMessage } from "../src/skills/signed.ts";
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

  await listProduct("acme-prices");
  const client = await d.client(20_000_000n);
  const q = await d.quote({ product: "seat", client: client.address, brief, agent: seat, skills: ["acme-prices"] });
  const res = await d.payer(client)(`${DESK}/v1/quotes/${q.quoteId}/pay`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ signature: await d.sign(client, q) }) });
  const { task } = (await res.json()) as { task: { id: string } };
  await until(() => d.store.tasks.get(task.id)!.state === "working", "the seat to start");
  const held = (await roster()).find((a) => a.agentId === seat)!;
  assert.deepEqual([held.free, held.record.seatMonths], [false, 1], "a held seat agent is not free, and its month is on its record");
  const record = (await (await d.request(`/v1/agents/${seat}/skills`)).json()) as { current: { name: string }[] };
  assert.ok(record.current.some((k) => k.name === "acme-prices"), "the client picked a skill for its seat");
  assert.deepEqual(held.skills, [], "and the list of agents shows none of what the client chose");
  assert.doesNotMatch(await (await d.request("/v1/agents")).text(), /acme-prices/);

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

test("an agent whose registration has not finished is not free and is quoted to nobody, alone, chosen or in a bundle", async () => {
  const client = await d.client(20_000_000n);
  const ready = await d.addAgent("seat");
  const unfinished = await d.addAgent("seat");
  // As the pool leaves an agent between its row and its evidence: the desk may not be its provider on chain yet.
  d.store.db.prepare("update agents set evidence = null where agent_id = ?").run(unfinished);
  for (const id of (await roster()).filter((a) => a.free && a.takes.includes("seat") && a.agentId !== ready && a.agentId !== unfinished).map((a) => a.agentId)) d.store.agents.setStatus(id, "active");
  assert.deepEqual((await roster()).filter((a) => a.takes.includes("seat") && a.free).map((a) => a.agentId), [ready], "the unfinished agent is not listed free");
  for (let i = 0; i < 3; i++) assert.equal(((await d.quote({ product: "seat", client: client.address, brief })).terms as { agentId: string }).agentId, ready, "a seat quote names the finished agent, however many quotes it already has");
  const chosen = await refusal({ product: "seat", client: client.address, brief, agent: unfinished });
  assert.deepEqual([chosen.status, chosen.error], [409, "agent_unavailable"]);
  const bundle = await d.post("/v1/bundles", { seats: 2, request: { product: "seat", client: client.address, brief } });
  assert.deepEqual([bundle.status, ((await bundle.json()) as { error: string }).error], [409, "not_enough_seats"], "a bundle counts only finished agents");
});

test("a failed runtime refresh withdraws the seat and any unspent quote until it is verified", async () => {
  const seat = await d.addAgent("seat");
  const client = await d.client();
  const request = { product: "seat", client: client.address, brief, agent: seat };
  const q = await d.quote(request);
  const signature = await d.sign(client, q);
  const offered = async () => (await roster()).find((a) => a.agentId === seat)!.free;
  assert.equal(await offered(), true);
  d.unverified.add(seat);
  assert.equal(await offered(), false);
  assert.equal((await refusal(request)).error, "agent_unavailable");
  const bundle = await d.post("/v1/bundles", { seats: 2, request: { product: "seat", client: client.address, brief } });
  assert.equal(((await bundle.json()) as { error: string }).error, "not_enough_seats");
  await assert.rejects(d.desk.payable(q.quoteId, signature), { code: "agent_unavailable" });
  assert.equal(d.store.tasks.forQuote(q.quoteId) ?? null, null);
  d.unverified.delete(seat);
  assert.equal(await offered(), true);
  assert.equal(await d.desk.payable(q.quoteId, signature), null);
});

async function listProduct(id: string) {
  const owner = privateKeyToAccount(generatePrivateKey());
  const file = (path: string, content: string): Entry => ({ path, kind: "file", executable: false, bytes: Buffer.from(content) });
  const bundle = toBundle([
    file("SKILL.md", `---\nname: ${id}\ndescription: Works with ${id} for the client's partner desk.\n---\n\n# ${id}\n\nCall the API at ${id}.example.com.\n`),
    file("shipped.json", JSON.stringify({ schema: 2, name: id, version: "1.0.0", hosts: [`${id}.example.com`], spend: [], payees: [], secrets: [], publisher: owner.address })),
  ]);
  const product: ProductInput = { id, name: id, description: `${id} sells daily figures agents can read while they work.`, site: `https://${id}.example.com`, owner: owner.address, payees: [] };
  const at = Math.floor(Date.now() / 1000);
  const queued = await d.catalog.submit({ product, bundle, at, signature: await owner.signMessage({ message: catalogMessage(product.id, d.config.publicUrl, at, submitHash(product, bundle)) }) });
  const approve = `/v1/ops/catalog/submissions/${queued.id}/approve`;
  assert.equal((await d.request(approve, { method: "POST", headers: await d.opsHeaders("POST", approve) })).status, 200);
}
