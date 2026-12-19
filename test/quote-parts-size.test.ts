import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { DEV_PRICES, loadConfig } from "../src/config.ts";
import { hireWorld, type HireWorld } from "./hire-world.ts";

// Parts of 10 USDG, each with 2.40 of that for model use, under a hire cap that gives ten parts the least one needs and
// no more. Figures for the test, none of them a live setting.
const env = { SA_PRICE_JOB_MIN: "10", SA_PRICE_JOB_MAX: "1000", SA_HIRE_MIN: "20", SA_HIRE_BOND_CAP: "10", SA_SUBAGENTS: "10", SA_TASK_MODEL_CAP: "40", SA_TASK_MODEL_SHARE_BPS: "2400", SA_REPORT_READING: "0", SA_REPORT_EDIT: "0" };
const { leastNanos } = loadConfig({ ...DEV_PRICES, ...env, SA_HIRE_MODEL_CAP: "1000", SA_PUBLIC_URL: "https://a.example", SA_ENGAGEMENT_REGISTRY: "0x1111111111111111111111111111111111111111" }).hire!.subagents!;
// Each of these counts 33 bytes, the length of its normalized form.
const WIDE = "ﷺ";

let d: HireWorld;
before(async () => {
  d = await hireWorld({ env: { ...env, SA_HIRE_MODEL_CAP: ((leastNanos * 10.001) / 1e9).toFixed(6) } });
});
after(() => d.stop());

test("a brief a part's share would hold, which the hire's cap leaves no room for, is refused with that reason and what helps", async () => {
  const reviewer = await d.client();
  const ask = async (parts: number, extra: number) => {
    const client = await d.client(10_000n * 1_000_000n);
    return d.post("/v1/quotes", { product: "job", client: client.address, reviewer: reviewer.address, amount: String(10 * parts), title: "Seller profiles", brief: `Profile each seller with its sources. ${WIDE.repeat(extra)}`, deadline: Math.floor(Date.now() / 1000) + 3 * 86_400, parts: Array.from({ length: parts }, () => ({ amount: "10" })), subagents: true });
  };
  const capped = await ask(10, 100);
  assert.equal(capped.status, 400);
  assert.deepEqual(await capped.json(), { error: "brief_over_price", detail: "This hire's 10 parts together need more model use than this desk gives one hire, which leaves part 1 too little for its brief and the skills it names. Shorten the briefs, name fewer skills, or split the work into fewer parts. Nothing was quoted." });
  assert.equal((await ask(10, 0)).status, 201, "a short brief fits");
  assert.equal((await ask(2, 100)).status, 201, "and so do fewer parts");
  const priced = await ask(2, 1_400);
  assert.equal(priced.status, 400);
  assert.match(((await priced.json()) as { detail: string }).detail, /^Part 1's brief and the skills it names are more than its share of the price covers\. Raise its share/, "a share that would not hold it alone says so");
});

test("a hire worked by subagents runs on the desk's model key, so one asked on the client's own is refused before its key is read", async () => {
  const reviewer = await d.client();
  const client = await d.client(100n * 1_000_000n);
  const asked = await d.post("/v1/quotes", { product: "job", client: client.address, reviewer: reviewer.address, amount: "20", title: "Seller profiles", brief: "Profile each seller with its sources.", deadline: Math.floor(Date.now() / 1000) + 3 * 86_400, parts: [{ amount: "10" }, { amount: "10" }], subagents: true, modelKey: `sk-ant-api03-${"k".repeat(90)}AA` });
  assert.equal(asked.status, 400);
  assert.deepEqual(await asked.json(), { error: "subagents_unavailable", detail: "A hire worked by subagents runs on the desk's model key. Leave modelKey out, or leave subagents out to have one agent work the parts in turn. Nothing was quoted." });
});

