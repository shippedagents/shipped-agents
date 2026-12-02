import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { CallsError } from "@shippedcalls/sdk";
import { agentOf } from "../src/figure/agent.ts";
import { bodyOf } from "../src/figure/claim.ts";
import type { Kit } from "../src/figure/kit.ts";
import { deskWorld, KIT, until, type DeskWorld, type Jobs } from "./desk-world.ts";

let d: DeskWorld;
let kit: Kit = KIT;
let poolId: string;
const opened: unknown[] = [];

before(async () => {
  d = await deskWorld({ kit: () => kit });
  poolId = await d.addAgent("pool");
  await d.mint(d.store.agents.get(poolId)!.wallet as `0x${string}`, 50_000_000n);
  const jobs: Jobs = {
    open: async (input: never) => {
      opened.push(input);
      return { id: String(100 + opened.length), tx: { hash: `0x${String(opened.length).padStart(64, "0")}` } };
    },
  };
  d.jobs.set(poolId, jobs);
});
after(() => d.stop());

const job = (client: string, reviewer: string, figure?: { seed: string; kit: number }) => ({ product: "job", client, title: "Market scan", brief: "Find the five largest x402 sellers on Base and list them with sources.", amount: "10", deadline: Math.floor(Date.now() / 1000) + 7 * 86_400, reviewer, ...(figure ? { figure } : {}) });
const figure = () => ({ seed: randomUUID(), kit: KIT.version });
const asked = (body: Record<string, unknown>) => d.post("/v1/quotes", body);
const errorOf = async (res: Response) => ((await res.json()) as { error: string; detail: string });
const free = async (f: { seed: string; kit: number }) => ((await (await d.request(`/v1/figures/${f.seed}?kit=${f.kit}`)).json()) as { taken: boolean }).taken === false;

/** Quotes and accepts a job for `figure`, as a hirer would from the build sheet. */
async function hire(f: { seed: string; kit: number }) {
  const client = await d.client(10_000_000n);
  const reviewer = await d.client();
  const quote = await d.quote(job(client.address, reviewer.address, f));
  const res = await d.post(`/v1/quotes/${quote.quoteId}/accept`, { signature: await d.sign(client, quote) });
  return { client, reviewer, quote, res };
}

test("two hires from one shared link get different agents: the second is told the first has it, and a new one goes through", async () => {
  const shared = figure();
  assert.ok(await free(shared), "free while nobody has hired it");
  const first = await hire(shared);
  assert.equal(first.res.status, 201);
  assert.ok(!(await free(shared)), "taken once a hire is recorded with it");

  const client = await d.client(10_000_000n);
  const reviewer = await d.client();
  const refused = await asked(job(client.address, reviewer.address, shared));
  assert.equal(refused.status, 409);
  const { error, detail } = await errorOf(refused);
  assert.equal(error, "figure_taken");
  assert.match(detail, /^Another recorded hire already has an agent with this body, and no two recorded hires share one\. Nothing was recorded or charged\./);
  const fresh = figure();
  const second = await d.quote(job(client.address, reviewer.address, fresh));
  assert.notEqual(bodyOf(KIT, fresh), bodyOf(KIT, shared));
  assert.equal((await d.post(`/v1/quotes/${second.quoteId}/accept`, { signature: await d.sign(client, second) })).status, 201);
  assert.equal(d.store.figures.holder(bodyOf(KIT, fresh))?.quote_id, second.quoteId);
  assert.equal(d.store.figures.holder(bodyOf(KIT, shared))?.quote_id, first.quote.quoteId);

  // One hirer hiring twice from one finished build: the same figure, refused the same way.
  assert.equal((await errorOf(await asked(job(first.client.address, first.reviewer.address, shared)))).error, "figure_taken");
  // A hire with no figure is quoted and recorded as before.
  const other = await d.client(10_000_000n);
  const plain = await d.quote(job(other.address, reviewer.address));
  assert.equal((plain.terms as { figure?: unknown }).figure, undefined);
  assert.equal((await d.post(`/v1/quotes/${plain.quoteId}/accept`, { signature: await d.sign(other, plain) })).status, 201);
});

test("two quotes racing for one agent: both are quoted, the first hire recorded takes it, and the other records nothing", async () => {
  const contested = figure();
  const a = { client: await d.client(10_000_000n), reviewer: await d.client() };
  const b = { client: await d.client(10_000_000n), reviewer: await d.client() };
  const qa = await d.quote(job(a.client.address, a.reviewer.address, contested));
  const qb = await d.quote(job(b.client.address, b.reviewer.address, contested));
  const [ra, rb] = await Promise.all([d.post(`/v1/quotes/${qa.quoteId}/accept`, { signature: await d.sign(a.client, qa) }), d.post(`/v1/quotes/${qb.quoteId}/accept`, { signature: await d.sign(b.client, qb) })]);
  const statuses = [ra.status, rb.status].sort();
  assert.deepEqual(statuses, [201, 409], "exactly one wins");
  const [won, lost] = ra.status === 201 ? [qa, qb] : [qb, qa];
  assert.equal((await errorOf(ra.status === 409 ? ra : rb)).error, "figure_taken");
  assert.equal(d.store.figures.holder(bodyOf(KIT, contested))?.quote_id, won.quoteId);
  assert.equal(d.store.tasks.forQuote(lost.quoteId), undefined, "the losing quote recorded no task");
  assert.equal(d.store.quotes.get(lost.quoteId)!.status, "open", "and was not used up");
});

/** A kit with one part per body slot and one build, keeping every fitting: every seed draws the body `from` draws. */
function oneBody(from: string): Kit {
  const one = agentOf(KIT, from).recipe;
  const keep = new Set(Object.values(one.slots));
  return { ...KIT, parts: KIT.parts.filter((p) => keep.has(p.id) || p.slot === "attach").map((p) => (p.slot === "attach" ? p : { ...p, fits: [one.build] })) };
}

test("two seeds that draw the same body with different fittings are the same agent, and the second is refused", async () => {
  kit = oneBody("6b1d2f3a-4c5e-4f60-8a7b-9c0d1e2f3a4b");
  try {
    const [x, y] = [figure(), figure()];
    const [ax, ay] = [agentOf(kit, x.seed).recipe, agentOf(kit, y.seed).recipe];
    assert.deepEqual(ax.slots, ay.slots);
    assert.notDeepEqual(ax.attach, ay.attach, "their fittings differ");
    assert.equal(bodyOf(kit, x), bodyOf(kit, y), "one body, one agent");
    assert.equal((await hire(x)).res.status, 201);
    const client = await d.client(10_000_000n);
    const reviewer = await d.client();
    assert.equal((await errorOf(await asked(job(client.address, reviewer.address, y)))).error, "figure_taken");
    assert.ok(!(await free(y)), "the availability check agrees");
  } finally {
    kit = KIT;
  }
});

test("the same body at two kit versions is the same agent", async () => {
  const base = oneBody("1f2e3d4c-5b6a-4987-8a6b-5c4d3e2f1a0b");
  const extra = base.parts.find((p) => p.slot === "attach")!;
  kit = { ...base, version: KIT.version + 1, issued: [KIT.version, KIT.version + 1], parts: [...base.parts, { ...extra, id: `${extra.id}-later`, since: KIT.version + 1 }] };
  try {
    const older = figure();
    const newer = { seed: randomUUID(), kit: KIT.version + 1 };
    assert.deepEqual(agentOf(kit, older.seed, older.kit).recipe.slots, agentOf(kit, newer.seed, newer.kit).recipe.slots);
    assert.equal(bodyOf(kit, older), bodyOf(kit, newer));
    assert.equal((await hire(older)).res.status, 201);
    const client = await d.client(10_000_000n);
    const reviewer = await d.client();
    assert.equal((await errorOf(await asked(job(client.address, reviewer.address, newer)))).error, "figure_taken");
  } finally {
    kit = KIT;
  }
});

test("a figure at a kit version the desk never issued is refused at the quote, and its availability is not found", async () => {
  const client = await d.client(10_000_000n);
  const reviewer = await d.client();
  // Later than the kit, and earlier versions that hold no agents: each the same refusal, never a failure.
  for (const version of [KIT.version + 1, 1, 3, 9, KIT.version - 1]) {
    const unissued = { seed: randomUUID(), kit: version };
    const res = await asked(job(client.address, reviewer.address, unissued));
    assert.equal(res.status, 422, `version ${version}`);
    const { error, detail } = await errorOf(res);
    assert.equal(error, "figure_unknown");
    assert.equal(detail, `This desk draws agents from parts kit version ${KIT.issued.join(", ")}, not version ${version}. Ask again with a figure it can draw, or with none.`);
    const free = await d.request(`/v1/figures/${unissued.seed}?kit=${version}`);
    assert.equal(free.status, 404, `version ${version}`);
    assert.equal((await errorOf(free)).detail, `This desk cannot draw that figure. Give the seed as a lowercase UUID and kit as a parts kit version it draws from: ${KIT.issued.join(", ")}.`, "the refusal names the versions to ask with");
  }
  assert.equal((await d.request(`/v1/figures/not-a-seed?kit=${KIT.version}`)).status, 404);
});

test("a seat paid over x402 takes its agent as it is recorded, and a second payment for the same agent is refused before anything is charged", async () => {
  const contested = figure();
  const seat = (client: string) => ({ product: "seat", client, brief: "Answer our partner inbox and keep notes on every thread.", figure: contested });
  await d.addAgent("seat");
  await d.addAgent("seat");
  const [a, b] = [await d.client(20_000_000n), await d.client(20_000_000n)];
  const [qa, qb] = [await d.quote(seat(a.address)), await d.quote(seat(b.address))];
  const pay = async (account: typeof a, quote: typeof qa) => d.payer(account)(`http://desk.test/v1/quotes/${quote.quoteId}/pay`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ signature: await d.sign(account, quote) }) });
  const first = await pay(a, qa);
  assert.equal(first.status, 202);
  const paid = ((await first.json()) as { task: { id: string } }).task.id;
  await until(() => d.store.tasks.get(paid)!.state === "working", "the first seat to start");
  const before = await d.balance(b.address);
  const second = await pay(b, qb);
  assert.equal(second.status, 409);
  assert.equal((await errorOf(second)).error, "figure_taken");
  assert.equal(await d.balance(b.address), before, "nothing was charged");
  assert.equal(d.store.tasks.forQuote(qb.quoteId), undefined);
});

test("a hire whose engagement was never recorded frees its agent, so the same build gets it back; a hire on the record keeps it", async () => {
  const lost = figure();
  const open = d.w.deskWrites.openEngagement;
  d.w.deskWrites.openEngagement = async () => Promise.reject(new Error("the RPC is down"));
  try {
    const { quote, res } = await hire(lost);
    assert.equal(res.status, 202, "accepted, the engagement still to be recorded");
    assert.ok(!(await free(lost)), "held while its engagement is being recorded");
    // The signature's deadline passes before the engagement lands: the hire fails without reaching the record.
    await d.travel(3_700);
    d.w.deskWrites.openEngagement = open;
    await d.desk.tick();
    const task = d.store.tasks.forQuote(quote.quoteId)!;
    assert.deepEqual([task.state, task.engagement_id], ["failed", null]);
    assert.ok(await free(lost), "freed: nothing of this hire is on the record");
    const retry = await hire(lost);
    assert.equal(retry.res.status, 201, "the client's retry with the same build gets its agent");
  } finally {
    d.w.deskWrites.openEngagement = open;
  }

  // Shipped refuses to open the job after its engagement is recorded: the hire is on the record, and keeps its agent.
  const kept = figure();
  const jobs = d.jobs.get(poolId)!;
  d.jobs.set(poolId, { open: async () => Promise.reject(new CallsError("The registry refused the deadline.", "InvalidDeadline")) });
  try {
    const { quote, res } = await hire(kept);
    assert.equal(res.status, 503);
    const task = d.store.tasks.forQuote(quote.quoteId)!;
    assert.equal(task.state, "failed");
    assert.ok(task.engagement_id, "its engagement is on the record");
    assert.ok(!(await free(kept)), "so it keeps its agent");
  } finally {
    d.jobs.set(poolId, jobs);
  }
});
