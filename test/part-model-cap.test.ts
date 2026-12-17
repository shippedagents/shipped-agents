import { test } from "node:test";
import assert from "node:assert/strict";
import { DEV_PRICES, jobModelBudget, loadConfig, taskModelNanos } from "../src/config.ts";
import { leastBudget } from "../src/prices.ts";
import { hireWorld } from "./hire-world.ts";

const BASE = { ...DEV_PRICES, SA_PUBLIC_URL: "https://agents.example", SA_ENGAGEMENT_REGISTRY: "0x1111111111111111111111111111111111111111" };
// A desk with a share and a cap, taking hires of 100 USDG or more.
const CAPPED = { SA_PRICE_JOB_MIN: "11", SA_PRICE_JOB_MAX: "1000", SA_HIRE_MIN: "100", SA_HIRE_BOND_CAP: "10", SA_TASK_MODEL_CAP: "50", SA_TASK_MODEL_SHARE_BPS: "5000" };
const USDG = 1_000_000n;
/** A budget in nanos, as USDG base units: the arithmetic is in units, and the meter counts nanos. */
const units = (nanos: number | null) => (nanos === null ? null : BigInt(nanos) / 1000n);
const job = (price: string, parts?: string[]) => ({ product: "job", price: { amount: String(BigInt(Math.round(Number(price) * 1e6))) }, ...(parts ? { parts: parts.map((p) => ({ amount: String(BigInt(Math.round(Number(p) * 1e6))) })) } : {}) });

test("a job part's model budget is the share of its price, in USDG base units, and the parts add up", () => {
  const config = loadConfig({ ...BASE, ...CAPPED });
  assert.equal(config.taskModelShareBps, 5000);
  assert.equal(units(taskModelNanos(config, job("100"))), 50n * USDG, "a plain job is one part: half its price");
  assert.equal(units(taskModelNanos(config, job("60.5"))), 30_250_000n);
  assert.equal(units(taskModelNanos(config, job("33.333333"))), 16_666_666n, "the share rounds down to the base unit");
  assert.equal(units(taskModelNanos(config, job("100", ["40", "30", "30"]))), 50n * USDG, "20 + 15 + 15");
  assert.equal(units(taskModelNanos(config, job("100", ["33.333334", "33.333333", "33.333333"]))), 49_999_999n, "16.666667 + 16.666666 + 16.666666, each part rounded down");
  const tenth = loadConfig({ ...BASE, ...CAPPED, SA_PRICE_JOB_MIN: "60", SA_TASK_MODEL_SHARE_BPS: "1000" });
  assert.equal(units(taskModelNanos(tenth, job("250", ["60", "90", "100"]))), 25n * USDG, "6 + 9 + 10");
  assert.equal(jobModelBudget(tenth, 250n * USDG, [{ amount: "60000000" }, { amount: "90000000" }, { amount: "100000000" }]), 25_000_000_000, "in nanos, the meter's unit");
  // A job with no parts listed is one part, its price.
  assert.equal(units(jobModelBudget(config, 12n * USDG)), 6n * USDG);
});

test("no task's model budget goes over SA_TASK_MODEL_CAP, and runs and seats keep the cap", () => {
  const config = loadConfig({ ...BASE, ...CAPPED });
  const cap = 50n * USDG;
  assert.equal(units(taskModelNanos(config, job("1000"))), cap, "one part at 500 is held to the cap");
  assert.equal(units(taskModelNanos(config, job("400", ["200", "200"]))), cap, "100 + 100, each held to 50, the sum held to 50");
  assert.equal(units(taskModelNanos(config, job("1000", Array.from({ length: 10 }, () => "100")))), cap, "ten parts of 50 come to the cap, never ten caps");
  for (let price = 11n; price <= 1000n; price += 37n) assert.ok(units(taskModelNanos(config, job(String(price))))! <= cap, `the budget on ${price}`);
  assert.equal(units(taskModelNanos(config, { product: "run", price: { amount: "2000000" } })), cap, "a run has the cap, whatever its price");
  assert.equal(units(taskModelNanos(config, { product: "seat", price: { amount: "3000000" } })), cap, "a seat has the cap");
  // Without a share every task has the cap, and without a cap none has a budget.
  const capOnly = loadConfig({ ...BASE, SA_TASK_MODEL_CAP: "50" });
  assert.equal(capOnly.taskModelShareBps, null);
  assert.equal(units(taskModelNanos(capOnly, job("1"))), cap);
  assert.equal(taskModelNanos(loadConfig(BASE), job("10")), null);
});

test("the desk does not start when a task's model budget could not hold one full request of work and two to deliver", () => {
  // Opus 5.5 at 64,000 output tokens: a first request reads 48,000 tokens at 5 USD a million, a cache write, and writes
  // 64,000 at 20 USD, 1.52 USD; three of them are 4.56 USD. Sonnet 5.5 costs half.
  assert.equal(loadConfig(BASE).model.name, "claude-opus-5-5");
  assert.deepEqual([leastBudget("claude-opus-5-5", 64_000), leastBudget("claude-sonnet-5-5", 64_000)], [4_560_000_000, 2_280_000_000]);
  // At half the price, a part needs twice that.
  assert.throws(() => loadConfig({ ...BASE, ...CAPPED, SA_PRICE_JOB_MIN: "9" }), /^Error: SA_TASK_MODEL_SHARE_BPS of 5000 leaves a job part of SA_PRICE_JOB_MIN, 9 USDG, 4\.5 USDG of model use, under the 4\.56 USDG a task needs for one full model request of work and two to deliver\. Raise SA_PRICE_JOB_MIN or SA_TASK_MODEL_SHARE_BPS, or lower SA_MAX_TOKENS_PER_TURN\.$/);
  assert.doesNotThrow(() => loadConfig({ ...BASE, ...CAPPED, SA_PRICE_JOB_MIN: "9.12" }));
  assert.doesNotThrow(() => loadConfig({ ...BASE, ...CAPPED }), "a part of 11 USDG, 5.50 of model use");
  // Shorter turns need less: at 16,000 output tokens three first requests are 1.68 USD.
  assert.doesNotThrow(() => loadConfig({ ...BASE, ...CAPPED, SA_PRICE_JOB_MIN: "3.36", SA_MAX_TOKENS_PER_TURN: "16000" }));
  assert.throws(() => loadConfig({ ...BASE, ...CAPPED, SA_PRICE_JOB_MIN: "3.35", SA_MAX_TOKENS_PER_TURN: "16000" }), /under the 1\.68 USDG a task needs/);
  assert.throws(() => loadConfig({ ...BASE, ...CAPPED, SA_PRICE_JOB_MIN: "60", SA_HIRE_MIN: "45", SA_TASK_MODEL_SHARE_BPS: "1000" }), /leaves a job part of SA_HIRE_MIN, 45 USDG, 4\.5 USDG of model use, under the 4\.56 USDG a task needs/);
  assert.throws(() => loadConfig({ ...BASE, SA_TASK_MODEL_CAP: "4.55" }), /^Error: SA_TASK_MODEL_CAP is under the 4\.56 USDG a task needs for one full model request of work and two to deliver\. Raise it, or lower SA_MAX_TOKENS_PER_TURN\.$/);
  assert.doesNotThrow(() => loadConfig({ ...BASE, SA_TASK_MODEL_CAP: "4.56" }));
  assert.throws(() => loadConfig({ ...BASE, SA_TASK_MODEL_SHARE_BPS: "5000" }), /SA_TASK_MODEL_SHARE_BPS goes with SA_TASK_MODEL_CAP/);
  assert.throws(() => loadConfig({ ...BASE, ...CAPPED, SA_TASK_MODEL_SHARE_BPS: "0" }), /SA_TASK_MODEL_SHARE_BPS/);
  assert.throws(() => loadConfig({ ...BASE, ...CAPPED, SA_TASK_MODEL_SHARE_BPS: "10001" }), /SA_TASK_MODEL_SHARE_BPS/);
});

test("no answer a client reads holds the model budget, its share or its ceiling", async (t) => {
  // Figures no other setting here uses, so finding one means finding the budget: 29% of 100 is 29, under a 47 ceiling.
  const d = await hireWorld({ env: { ...CAPPED, SA_TASK_MODEL_CAP: "47", SA_TASK_MODEL_SHARE_BPS: "2900", SA_PRICE_JOB_MIN: "20", SA_REPORT_READING: "0", SA_REPORT_EDIT: "0" } });
  t.after(() => d.stop());
  assert.equal(units(taskModelNanos(d.config, job("100", ["60", "40"]))), 29n * USDG, "the budget the figures below would show");
  await d.desk.refreshJobFunds();
  const client = await d.client(200n * USDG);
  const reviewer = await d.client();
  const request = { product: "job", client: client.address, reviewer: reviewer.address, amount: "100", title: "Weekly gas report", brief: "A weekly gas report for two chains, with the source of every figure.", deadline: Math.floor(Date.now() / 1000) + 3 * 86_400, parts: [{ amount: "60" }, { amount: "40" }] };
  const quote = await d.quote(request);
  const accepted = await (await d.post(`/v1/quotes/${quote.quoteId}/accept`, { signature: await d.sign(client, quote) })).json();
  const taskId = (accepted as { task: { id: string } }).task.id;
  const read = async (path: string) => {
    const res = await d.request(path);
    assert.equal(res.status, 200, path);
    return res.text();
  };
  const answers: [string, string][] = [
    ["the quote", JSON.stringify(quote)],
    ["the accepted hire", JSON.stringify(accepted)],
    ["the task", await read(`/v1/tasks/${taskId}`)],
    ["the quote looked up", await read(`/v1/quotes/${quote.quoteId}`)],
    ["the terms", await read(`/v1/terms/${(quote as unknown as { termsHash: string }).termsHash}`)],
    ["the config", await read("/v1/config")],
    ["the capacity", await read("/v1/capacity?amount=100")],
    ["the agents", await read("/v1/agents")],
    ["the agent card", await read("/.well-known/agent-card.json")],
    ["llms.txt", await read("/llms.txt")],
    ["the API document", await read("/openapi.json")],
  ];
  for (const [what, text] of answers) {
    assert.doesNotMatch(text, /SA_TASK_MODEL|taskModel|modelShare|ModelShare|taskCost/, `${what} names no budget setting`);
    assert.doesNotMatch(text, /\b29000000(000)?\b|\b47000000(000)?\b|\b29(\.0+)? USDG|\b47(\.0+)? USDG|\b2900\b|\b29%/, `${what} holds no budget figure or share`);
  }
  assert.doesNotMatch(answers[0]![1] + answers[2]![1], /budget/i, "the quote and the task never mention a model budget");
});
