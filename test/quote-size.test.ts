import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { OWN_KEY_CAPPED } from "../src/desk.ts";
import { hireWorld, type HireWorld } from "./hire-world.ts";

const USDG = 1_000_000n;
// Two fifths of a job part's price, at most 5 USDG, for model use: a part of 11.2 USDG has 4.48, a run the 5. Figures
// for the test, none of them a live setting.
const env = { SA_CLIENT_MODEL_KEYS: "1", SA_PRICE_JOB_MIN: "11.2", SA_PRICE_JOB_MAX: "900", SA_HIRE_MIN: "11.2", SA_HIRE_BOND_CAP: "12", SA_TASK_MODEL_CAP: "5", SA_TASK_MODEL_SHARE_BPS: "4000", SA_REPORT_READING: "0", SA_REPORT_EDIT: "0" };
// Each of these counts 33 bytes, the length of its normalized form.
const WIDE = "ﷺ";

let d: HireWorld;
before(async () => {
  d = await hireWorld({ env });
});
after(() => d.stop());

test("a job whose first request would need more than its model budget is refused at the quote, with what to change", async () => {
  const client = await d.client(100n * USDG);
  const reviewer = await d.client();
  const deadline = Math.floor(Date.now() / 1000) + 3 * 86_400;
  const plain = { product: "job", client: client.address, reviewer: reviewer.address, amount: "11.2", title: "Weekly gas report", brief: "A weekly gas report for two chains, with the source of every figure. ".repeat(21).slice(0, 1_500), deadline };
  assert.ok(await d.quote(plain), "a plain job at the least price is quoted, its brief at full length");
  const heavy = { ...plain, brief: `${WIDE.repeat(750)} ${"Report the figures. ".repeat(38).slice(0, 749)}` };
  const refused = await d.post("/v1/quotes", heavy);
  assert.equal(refused.status, 400);
  assert.deepEqual(await refused.json(), { error: "brief_over_price", detail: "This job's brief and the skills it names are more than its price covers. Raise the price, or shorten the brief or name fewer skills. Nothing was quoted." });
  assert.ok(await d.quote({ ...heavy, amount: "14" }), "at a higher price the same brief is quoted");
});

test("a run whose first request would need more than the cap holds is refused at the quote", async () => {
  const buyer = await d.client(100n * USDG);
  const run = { product: "run", client: buyer.address, docsUrl: "https://docs.example.com", brief: "Sign up from the docs and make one paid call." };
  assert.ok(await d.quote(run));
  const over = await d.post("/v1/quotes", { ...run, brief: WIDE.repeat(1_500) });
  assert.equal(over.status, 400);
  assert.deepEqual(await over.json(), { error: "brief_over_price", detail: "This run's brief is more than the run price covers. Shorten the brief. Nothing was quoted." });
});

test("on the client's own key a job is held to the desk's cap, never to a share of its price, and the client is told no figure", async () => {
  const client = await d.client(100n * USDG);
  const reviewer = await d.client();
  const modelKey = `sk-ant-api03-${"q".repeat(90)}`;
  const job = { product: "job", client: client.address, reviewer: reviewer.address, amount: "11.2", title: "Weekly gas report", brief: `${WIDE.repeat(750)} ${"Report the figures. ".repeat(38).slice(0, 749)}`, deadline: Math.floor(Date.now() / 1000) + 3 * 86_400 };
  assert.equal((await d.post("/v1/quotes", job)).status, 400, "over the price's share on the desk's key");
  const q = await d.quote({ ...job, modelKey });
  assert.ok((q.notices as string[]).includes(OWN_KEY_CAPPED));
  assert.doesNotMatch(JSON.stringify(q), /\b5(\.0+)? USD|budget|5000000000/, "the cap's figure is the desk's");

  const run = await d.post("/v1/quotes", { product: "run", client: client.address, docsUrl: "https://docs.example.com", brief: WIDE.repeat(1_500), modelKey });
  assert.deepEqual([run.status, await run.json()], [400, { error: "brief_over_price", detail: "This run's brief is more than this desk lets one hire use on your own model key. Shorten the brief. Nothing was quoted." }]);
});
