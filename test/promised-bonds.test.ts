import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { deskWorld, type DeskWorld } from "./desk-world.ts";

// A day of bonds that holds one job's bond, so a single accepted job that has not posted it fills the day.
let d: DeskWorld;
let poolId: string;
before(async () => {
  d = await deskWorld({ env: { SA_BOND_DAY: "1.5" } });
  poolId = await d.addAgent("pool");
  await d.mint(d.store.agents.get(poolId)!.wallet as `0x${string}`, 3_000_000n);
  let jobs = 0;
  d.jobs.set(poolId, { open: async () => ({ id: String(700 + ++jobs), tx: { hash: `0x${String(jobs).padStart(64, "0")}` } }) });
});
after(() => d.stop());

const job = (client: string, reviewer: string) => ({ product: "job", client, title: "Market scan", brief: "Find the five largest x402 sellers on Base and list them with sources.", amount: "10", deadline: Math.floor(Date.now() / 1000) + 7 * 86_400, reviewer });

test("a day full of bonds still only promised says to ask again once those jobs start or close, with no time to wait for", async () => {
  const prepare = async () => {
    const client = await d.client(20_000_000n);
    const q = await d.quote(job(client.address, (await d.client()).address));
    return async () => ({ q, answer: await d.post(`/v1/quotes/${q.quoteId}/accept`, { signature: await d.sign(client, q) }) });
  };
  const first = await prepare();
  const second = await prepare();
  const taken = await first();
  assert.ok(taken.answer.status < 300, await taken.answer.clone().text());
  const { task } = (await taken.answer.json()) as { task: { id: string } };
  const view = (await (await d.request(`/v1/tasks/${task.id}`)).json()) as { review?: { workerBond: string; reviewerFee: string } };
  assert.equal(view.review?.workerBond, "1000000", "the job's view names the bond its terms set");

  // The accept of a quote made before the day filled.
  const refused = await second();
  assert.equal(refused.answer.status, 503);
  assert.equal(refused.answer.headers.get("retry-after"), null, "no release time is known");
  const detail = ((await refused.answer.json()) as { detail: string }).detail;
  assert.ok(detail.endsWith("Nothing was recorded. Ask again once the agent's other accepted jobs have started or closed."), detail);
  assert.equal(d.store.tasks.forQuote(refused.q.quoteId), undefined);

  // A new quote while the day stays full.
  const quoted = await d.post("/v1/quotes", job((await d.client()).address, (await d.client()).address));
  assert.equal(quoted.status, 503);
  assert.equal(quoted.headers.get("retry-after"), null);
  assert.match(((await quoted.json()) as { detail: string }).detail, /Nothing was signed\. Ask for a new quote later\.$/);
});
