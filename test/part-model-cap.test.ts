import { test } from "node:test";
import assert from "node:assert/strict";
import { DEV_PRICES, jobModelBudget, loadConfig, taskModelNanos } from "../src/config.ts";
import { leastBudget } from "../src/prices.ts";
import { hireWorld } from "./hire-world.ts";

const BASE = { ...DEV_PRICES, SA_PUBLIC_URL: "https://agents.example", SA_ENGAGEMENT_REGISTRY: "0x1111111111111111111111111111111111111111" };
// A desk with a share and a cap, taking hires of 120 USDG or more. Figures for the test, none of them a live setting.
const CAPPED = { SA_PRICE_JOB_MIN: "14", SA_PRICE_JOB_MAX: "900", SA_HIRE_MIN: "120", SA_HIRE_BOND_CAP: "12", SA_TASK_MODEL_CAP: "40", SA_TASK_MODEL_SHARE_BPS: "4000" };
const USDG = 1_000_000n;
/** A budget in nanos, as USDG base units: the arithmetic is in units, and the meter counts nanos. */
const units = (nanos: number | null) => (nanos === null ? null : BigInt(nanos) / 1000n);
const job = (price: string, parts?: string[]) => ({ product: "job", price: { amount: String(BigInt(Math.round(Number(price) * 1e6))) }, ...(parts ? { parts: parts.map((p) => ({ amount: String(BigInt(Math.round(Number(p) * 1e6))) })) } : {}) });

test("a job part's model budget is the share of its price, in USDG base units, and the parts add up", () => {
  const config = loadConfig({ ...BASE, ...CAPPED });
  assert.equal(config.taskModelShareBps, 4000);
  assert.equal(units(taskModelNanos(config, job("100"))), 40n * USDG, "a plain job is one part: two fifths of its price");
  assert.equal(units(taskModelNanos(config, job("60.5"))), 24_200_000n);
  assert.equal(units(taskModelNanos(config, job("33.333333"))), 13_333_333n, "the share rounds down to the base unit");
  assert.equal(units(taskModelNanos(config, job("100", ["40", "30", "30"]))), 40n * USDG, "16 + 12 + 12");
  assert.equal(units(taskModelNanos(config, job("100", ["33.333334", "33.333333", "33.333333"]))), 39_999_999n, "13.333333 three times, each part rounded down");
  const tenth = loadConfig({ ...BASE, ...CAPPED, SA_PRICE_JOB_MIN: "60", SA_TASK_MODEL_SHARE_BPS: "1000" });
  assert.equal(units(taskModelNanos(tenth, job("250", ["60", "90", "100"]))), 25n * USDG, "6 + 9 + 10");
  assert.equal(jobModelBudget(tenth, 250n * USDG, [{ amount: "60000000" }, { amount: "90000000" }, { amount: "100000000" }]), 25_000_000_000, "in nanos, the meter's unit");
  // A job with no parts listed is one part, its price.
  assert.equal(units(jobModelBudget(config, 15n * USDG)), 6n * USDG);
});

test("no task's model budget goes over SA_TASK_MODEL_CAP, and runs and seats keep the cap", () => {
  const config = loadConfig({ ...BASE, ...CAPPED });
  const cap = 40n * USDG;
  assert.equal(units(taskModelNanos(config, job("900"))), cap, "one part at 360 is held to the cap");
  assert.equal(units(taskModelNanos(config, job("400", ["200", "200"]))), cap, "80 + 80, each held to 40, the sum held to 40");
  assert.equal(units(taskModelNanos(config, job("900", Array.from({ length: 9 }, () => "100")))), cap, "nine parts of 40 come to the cap, never nine caps");
  for (let price = 14n; price <= 900n; price += 37n) assert.ok(units(taskModelNanos(config, job(String(price))))! <= cap, `the budget on ${price}`);
  assert.equal(units(taskModelNanos(config, { product: "run", price: { amount: "2000000" } })), cap, "a run has the cap, whatever its price");
  assert.equal(units(taskModelNanos(config, { product: "seat", price: { amount: "3000000" } })), cap, "a seat has the cap");
  assert.equal(units(taskModelNanos(config, { ...job("14"), model: { provider: "anthropic" } })), cap, "a job on its client's own key has the cap: its price pays for none of its model use");
  // Without a share every task has the cap, and without a cap none has a budget.
  const capOnly = loadConfig({ ...BASE, SA_TASK_MODEL_CAP: "40" });
  assert.equal(capOnly.taskModelShareBps, null);
  assert.equal(units(taskModelNanos(capOnly, job("1"))), cap);
  assert.equal(taskModelNanos(loadConfig(BASE), job("10")), null);
});

test("the desk does not start when a task's model budget could not hold one request of work and two to deliver after it", () => {
  // Opus 5.5 at 64,000 output tokens. A first request reads 52,000 tokens at 5 USD a million, a cache write, and writes
  // the least 4,096 at 20 USD: 0.34192 USD. The delivery after it reads that, its output, a round of results (32,768),
  // the API's framing (8,192) and the runtime's notes (4,096), 101,152 tokens, and writes 64,000: 1.78576 USD. The last
  // reads that, its 64,000 and the same again, 210,208 tokens: 2.33104 USD. 4.45872 USD in all; Sonnet 5.5 costs half.
  assert.equal(loadConfig(BASE).model.name, "claude-opus-5-5");
  assert.deepEqual([leastBudget("claude-opus-5-5", 64_000), leastBudget("claude-sonnet-5-5", 64_000)], [4_458_720_000, 2_229_360_000]);
  // At two fifths of the price, a part needs 11.1468 USDG.
  assert.throws(() => loadConfig({ ...BASE, ...CAPPED, SA_PRICE_JOB_MIN: "11.146" }), /^Error: SA_TASK_MODEL_SHARE_BPS of 4000 leaves a job part of SA_PRICE_JOB_MIN, 11\.146 USDG, 4\.4584 USDG of model use, under the 4\.45872 USDG a task needs for one model request of work and two to deliver after it\. Raise SA_PRICE_JOB_MIN or SA_TASK_MODEL_SHARE_BPS, or lower SA_MAX_TOKENS_PER_TURN\.$/);
  assert.doesNotThrow(() => loadConfig({ ...BASE, ...CAPPED, SA_PRICE_JOB_MIN: "11.147" }));
  assert.doesNotThrow(() => loadConfig({ ...BASE, ...CAPPED }), "a part of 14 USDG, 5.60 of model use");
  // Shorter turns need less: at 16,000 output tokens, 2.29872 USD.
  assert.equal(leastBudget("claude-opus-5-5", 16_000), 2_298_720_000);
  assert.doesNotThrow(() => loadConfig({ ...BASE, ...CAPPED, SA_PRICE_JOB_MIN: "5.75", SA_MAX_TOKENS_PER_TURN: "16000" }));
  assert.throws(() => loadConfig({ ...BASE, ...CAPPED, SA_PRICE_JOB_MIN: "5.74", SA_MAX_TOKENS_PER_TURN: "16000" }), /under the 2\.29872 USDG a task needs/);
  assert.throws(() => loadConfig({ ...BASE, ...CAPPED, SA_PRICE_JOB_MIN: "60", SA_HIRE_MIN: "43", SA_TASK_MODEL_SHARE_BPS: "1000" }), /leaves a job part of SA_HIRE_MIN, 43 USDG, 4\.3 USDG of model use, under the 4\.45872 USDG a task needs/);
  assert.throws(() => loadConfig({ ...BASE, SA_TASK_MODEL_CAP: "4.45" }), /^Error: SA_TASK_MODEL_CAP is under the 4\.45872 USDG a task needs for one model request of work and two to deliver after it\. Raise it, or lower SA_MAX_TOKENS_PER_TURN\.$/);
  assert.doesNotThrow(() => loadConfig({ ...BASE, SA_TASK_MODEL_CAP: "4.46" }));
  // A desk that lists signing domains counts them in every first request: its least budget is a little more.
  const signing = JSON.stringify([{ name: "Sample Record", version: "1", salt: `0x${"5a".repeat(32)}`, types: { Mail: "Mail(address to,string body)" } }]);
  assert.throws(() => loadConfig({ ...BASE, SA_TASK_MODEL_CAP: "4.46", SA_SIGN_DOMAINS: signing }), /^Error: SA_TASK_MODEL_CAP is under the 4\.46\d* USDG a task needs/);
  assert.throws(() => loadConfig({ ...BASE, SA_TASK_MODEL_SHARE_BPS: "4000" }), /SA_TASK_MODEL_SHARE_BPS goes with SA_TASK_MODEL_CAP/);
  assert.throws(() => loadConfig({ ...BASE, ...CAPPED, SA_TASK_MODEL_SHARE_BPS: "0" }), /SA_TASK_MODEL_SHARE_BPS/);
  assert.throws(() => loadConfig({ ...BASE, ...CAPPED, SA_TASK_MODEL_SHARE_BPS: "10001" }), /SA_TASK_MODEL_SHARE_BPS/);
});

test("no answer a client reads holds the model budget, its share or its ceiling", async (t) => {
  // Figures no other setting here uses, so finding one means finding the budget: 29% of 150 is 43.5, under a 47 ceiling.
  const d = await hireWorld({ env: { ...CAPPED, SA_TASK_MODEL_CAP: "47", SA_TASK_MODEL_SHARE_BPS: "2900", SA_PRICE_JOB_MIN: "20", SA_REPORT_READING: "0", SA_REPORT_EDIT: "0" } });
  t.after(() => d.stop());
  assert.equal(units(taskModelNanos(d.config, job("150", ["90", "60"]))), 43_500_000n, "the budget the figures below would show");
  await d.desk.refreshJobFunds();
  const client = await d.client(300n * USDG);
  const reviewer = await d.client();
  const request = { product: "job", client: client.address, reviewer: reviewer.address, amount: "150", title: "Weekly gas report", brief: "A weekly gas report for two chains, with the source of every figure.", deadline: Math.floor(Date.now() / 1000) + 3 * 86_400, parts: [{ amount: "90" }, { amount: "60" }] };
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
    ["the capacity", await read("/v1/capacity?amount=150")],
    ["the agents", await read("/v1/agents")],
    ["the agent card", await read("/.well-known/agent-card.json")],
    ["llms.txt", await read("/llms.txt")],
    ["the API document", await read("/openapi.json")],
  ];
  for (const [what, text] of answers) {
    assert.doesNotMatch(text, /SA_TASK_MODEL|taskModel|modelShare|ModelShare|taskCost/, `${what} names no budget setting`);
    assert.doesNotMatch(text, /\b43500000(000)?\b|\b47000000(000)?\b|\b43\.50* USDG|\b47(\.0+)? USDG|\b2900\b|\b29%/, `${what} holds no budget figure or share`);
  }
  assert.doesNotMatch(answers[0]![1] + answers[2]![1], /budget/i, "the quote and the task never mention a model budget");
});
