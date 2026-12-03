import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { FIGURE_VERSION } from "../src/figure/version.ts";
import { deskWorld, until, type DeskWorld, type Jobs } from "./desk-world.ts";

let d: DeskWorld;
let poolId: string;
const opened: unknown[] = [];

before(async () => {
  d = await deskWorld();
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

const job = (client: string, reviewer: string, figure?: { seed: string; version: number }) => ({ product: "job", client, title: "Market scan", brief: "Find the five largest x402 sellers on Base and list them with sources.", amount: "10", deadline: Math.floor(Date.now() / 1000) + 7 * 86_400, reviewer, ...(figure ? { figure } : {}) });
const figure = () => ({ seed: randomUUID(), version: FIGURE_VERSION });

/** Quotes and accepts a job for `figure`, as a hirer would from the build sheet. */
async function hire(f?: { seed: string; version: number }) {
  const client = await d.client(10_000_000n);
  const reviewer = await d.client();
  const quote = await d.quote(job(client.address, reviewer.address, f));
  const res = await d.post(`/v1/quotes/${quote.quoteId}/accept`, { signature: await d.sign(client, quote) });
  return { quote, res };
}

test("a look costs nothing: hires from one shared link, and two racing for one look, are all recorded with the picture they asked for", async () => {
  const shared = figure();
  for (const { quote, res } of [await hire(shared), await hire(shared)]) {
    assert.equal(res.status, 201);
    assert.deepEqual((quote.terms as { figure?: unknown }).figure, shared, "the terms carry the picture, for the task and record pages");
  }
  const raced = figure();
  const [a, b] = await Promise.all([hire(raced), hire(raced)]);
  assert.deepEqual([a.res.status, b.res.status], [201, 201]);

  const plain = await hire();
  assert.equal(plain.res.status, 201);
  assert.equal((plain.quote.terms as { figure?: unknown }).figure, undefined, "a hire that names no picture has none");
  assert.equal((await d.request(`/v1/figures/${shared.seed}?version=${shared.version}`)).status, 404, "there is nothing to ask about a look");
});

test("a figure at a version the web app no longer draws is quoted as asked", async () => {
  for (const version of [FIGURE_VERSION + 1, 1]) {
    const unissued = { seed: randomUUID(), version: version };
    const { quote, res } = await hire(unissued);
    assert.equal(res.status, 201, `version ${version}`);
    assert.deepEqual((quote.terms as { figure?: unknown }).figure, unissued);
  }
  const client = await d.client();
  const res = await d.post("/v1/quotes", job(client.address, client.address, { seed: "Not-A-Seed", version: FIGURE_VERSION }));
  assert.equal(res.status, 400, "a figure is still a lowercase UUID and a version");
});

test("two seats paid over x402 with the same picture both start", async () => {
  const shared = figure();
  const seat = (client: string) => ({ product: "seat", client, brief: "Answer our partner inbox and keep notes on every thread.", figure: shared });
  await d.addAgent("seat");
  await d.addAgent("seat");
  const [a, b] = [await d.client(20_000_000n), await d.client(20_000_000n)];
  const [qa, qb] = [await d.quote(seat(a.address)), await d.quote(seat(b.address))];
  const pay = async (account: typeof a, quote: typeof qa) => d.payer(account)(`http://desk.test/v1/quotes/${quote.quoteId}/pay`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ signature: await d.sign(account, quote) }) });
  for (const [account, quote] of [[a, qa], [b, qb]] as const) {
    const res = await pay(account, quote);
    assert.equal(res.status, 202);
    const id = ((await res.json()) as { task: { id: string } }).task.id;
    await until(() => d.store.tasks.get(id)!.state === "working", "the seat to start");
  }
});
