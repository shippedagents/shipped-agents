import assert from "node:assert/strict";
import { test } from "node:test";
import { createClient } from "../src/client.ts";
import { planHire } from "../src/plan-hire.ts";
import { fakeDesk } from "./fake-desk.ts";

const task = { product: "run", mode: "task", minutes: 10 } as const;

function setup() {
  const desk = fakeDesk({ env: { SA_PRICE_RUN_MINUTE: "0.10", SA_RUN_PAYOUT: "agent", SA_SPECIALIST_FEE_MAX: "5" } });
  desk.tamper.config = config => ({ ...config, takesWork: true });
  desk.tamper.intercept = request => new URL(request.url).pathname === "/v1/agents"
    ? Response.json({ agents: [{ agentId: "1", free: true, takes: ["run"] }] }) : undefined;
  return { desk, client: createClient({ desk: "https://desk.test", fetch: desk.fetch }) };
}

test("task plans keep the API limit inside the minute ceiling and carry the selected skills into the console", async () => {
  const { desk, client } = setup();
  const free = await planHire(client, task);
  assert.equal(free.console, "https://desk.test/hire#product=run&mode=task&minutes=10");
  assert.equal(free.meter?.apiBudgetUSDG, "0");
  assert.ok(free.approvals.every(step => !step.includes("docs")));
  const plan = await planHire(client, { ...task, apiBudget: "0.050001", skills: ["prices", "search-news"], maxPrice: "1" });
  assert.equal(plan.mode, "task");
  assert.equal(plan.available, 1);
  assert.deepEqual(plan.blockers, []);
  assert.equal(plan.upFrontUSDG, "1");
  assert.equal(plan.meter?.payout, "agent");
  assert.equal(plan.meter?.apiMaxUSDG, "0.1");
  assert.equal(plan.meter?.apiBudgetUSDG, "0.050001");
  const fragment = new URLSearchParams(new URL(plan.console).hash.slice(1));
  assert.equal(fragment.get("skills"), "prices,search-news");
  assert.equal(fragment.get("apiBudget"), "0.050001");
  assert.ok(desk.requests.every(request => request.method === "GET"));
});

test("task plans require opt-in, a valid time limit and a bounded budget for selected skills only", async () => {
  const { desk, client } = setup();
  const invalid: [Partial<Parameters<typeof planHire>[1]>, string][] = [
    [{ product: "job" }, "task_unavailable"],
    [{ minutes: undefined }, "bad_minutes"],
    [{ minutes: 10.1 }, "bad_minutes"],
    [{ skills: ["a,b"] }, "bad_skills"],
    [{ skills: ["a", "a"] }, "bad_skills"],
    [{ apiBudget: "0.1" }, "bad_api_budget"],
    [{ apiBudget: "0.100001", skills: ["a"] }, "bad_api_budget"],
    [{ apiBudget: "1e-2", skills: ["a"] }, "bad_api_budget"],
    [{ mode: undefined, apiBudget: "0" }, "bad_request"],
    [{ mode: undefined, skills: [] }, "bad_request"],
  ];
  for (const [changes, code] of invalid) {
    await assert.rejects(planHire(client, { ...task, ...changes }), { code });
  }
  const base = { perMinute: "100000", minMinutes: 5, maxMinutes: 20 };
  const disabled = setup();
  disabled.desk.tamper.config = config => ({ ...config, runMeter: base });
  await assert.rejects(planHire(disabled.client, task), { code: "task_unavailable" });
  const free = setup();
  free.desk.tamper.config = config => ({ ...config, runMeter: { ...base, tasks: true } });
  await assert.rejects(planHire(free.client, { ...task, apiBudget: "0.000001", skills: ["a"] }), { code: "bad_api_budget" });
  assert.ok(desk.requests.every(request => new URL(request.url).pathname === "/v1/config"));
});

test("the specialist ceiling includes the API allowance and fee once and never puts either brief in the plan", async () => {
  const { desk, client } = setup();
  const agents = ["12", "13", "14"].map(agentId => ({ agentId, free: true, takes: ["run"] }));
  desk.tamper.intercept = request => new URL(request.url).pathname === "/v1/agents" ? Response.json({ agents }) : undefined;
  const specialist = { agent: "13", fee: "0.200002", brief: "Privately compare the two series and identify outliers." };
  const ask = { ...task, specialist, apiBudget: "0.050001", skills: ["prices"] };
  const plan = await planHire(client, { ...ask, maxPrice: "1.250003" });
  assert.equal(plan.available, 2);
  assert.deepEqual(plan.blockers, []);
  assert.equal(plan.upFrontUSDG, "1.250003");
  assert.deepEqual(plan.meter?.specialist, { agentId: "13", feeUSDG: "0.200002" });
  assert.doesNotMatch(JSON.stringify(plan), /Privately/);
  const pinned = await planHire(client, { ...ask, agent: "12", maxPrice: "1.250002" });
  assert.equal(pinned.available, 1);
  assert.ok(pinned.blockers.some(message => message.includes("budget")));
  assert.equal(pinned.console, "https://desk.test/hire#product=run&mode=task&minutes=10&apiBudget=0.050001&skills=prices&specialist=13&specialistFee=0.200002&agent=12");
  assert.ok(desk.requests.every(request => request.method === "GET"));
  assert.equal(desk.requests.filter(r => new URL(r.url).pathname === "/v1/agents").length, 2);
});

test("an agent with a live assignment can still lead but cannot be the planned specialist", async () => {
  const { desk, client } = setup();
  const agents = ["1", "2"].map(agentId => ({ agentId, free: true, takes: ["run"], specialistFree: agentId === "2" }));
  desk.tamper.intercept = request => new URL(request.url).pathname === "/v1/agents" ? Response.json({ agents }) : undefined;
  const plan = (agent: string) => planHire(client, { ...task, specialist: { agent, fee: "0.2" } });
  const blocked = await plan("1");
  assert.equal(blocked.available, 1);
  assert.deepEqual(blocked.blockers, ["The selected specialist is unavailable."]);
  const ready = await plan("2");
  assert.equal(ready.available, 1);
  assert.deepEqual(ready.blockers, []);
});

test("a task plan includes just the selected workers' track records from its availability check", async () => {
  const { desk, client } = setup();
  const lead = { open: 1, timed: 2, medianStartSeconds: 9, medianDeliverySeconds: 65, paidLeads: 2, leadPaid: "900000", paidSpecialistCalls: 0, specialistPaid: "0" };
  const specialist = { ...lead, paidSpecialistCalls: 3, specialistPaid: "400000" };
  const agents = [lead, specialist, { ...lead, open: 10 }].map((runs, i) => ({ agentId: String(i + 1), free: true, takes: ["run"], record: { runs } }));
  desk.tamper.intercept = request => new URL(request.url).pathname === "/v1/agents" ? Response.json({ agents }) : undefined;
  assert.equal((await planHire(client, task)).trackRecords, undefined);
  const choice = { ...task, specialist: { agent: "2", fee: "0.1" } };
  assert.deepEqual((await planHire(client, choice)).trackRecords, { specialist });
  assert.deepEqual((await planHire(client, { ...choice, agent: "01" })).trackRecords, { lead, specialist });
  assert.equal(desk.requests.filter(r => new URL(r.url).pathname === "/v1/agents").length, 3);
});

test("specialist planning checks the published offer, distinct workers and stand-alone lead availability", async () => {
  const { client } = setup();
  const specialist = { agent: "13", fee: "0.2" };
  const missing = await planHire(client, { ...task, specialist });
  assert.ok(missing.blockers.some(message => message.includes("specialist")));
  const alone = await planHire(client, { ...task, specialist: { ...specialist, agent: "1" } });
  assert.equal(alone.available, 0);
  assert.ok(alone.blockers.some(message => message.includes("lead")));
  for (const agent of ["13", "013"]) {
    await assert.rejects(planHire(client, { ...task, specialist, agent }), { code: "bad_specialist" });
  }
  for (const change of [{ fee: "0" }, { fee: "0.0000001" }, { fee: "-1" }, { agent: "013" }, { agent: "0" }]) {
    await assert.rejects(planHire(client, { ...task, specialist: { ...specialist, ...change } }), { code: "bad_specialist" });
  }
  await assert.rejects(planHire(client, { product: "run", minutes: 10, specialist }), { code: "bad_request" });
  for (const change of [{ specialists: undefined }, { payout: undefined }]) {
    const disabled = setup();
    disabled.desk.tamper.config = config => ({ ...config, runMeter: { ...disabled.desk.config.runMeter, ...change } });
    await assert.rejects(planHire(disabled.client, { ...task, specialist }), { code: "specialist_unavailable" });
  }
});

test("a full metered desk can still take fixed-price runs", async () => {
  const { desk, client } = setup();
  let remaining = 1;
  desk.tamper.config = config => ({ ...config, takesWork: true, runMeter: { ...desk.config.runMeter, remaining } });
  assert.equal((await planHire(client, task)).meter?.remaining, 1);
  remaining = 0;
  const plan = await planHire(client, task);
  assert.equal(plan.meter?.remaining, 0);
  assert.match(plan.blockers.join(" "), /No metered runs remain/);
  assert.deepEqual((await planHire(client, { product: "run" })).blockers, []);
});
