import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { createClient, type Verdict } from "../src/client.ts";
import { FRESH_SECONDS, openFeatured, readerCheck, RETRY_SECONDS, type FeaturedState, type ReportCheck } from "../src/featured.ts";
import { featuredSchema } from "../src/hiring.ts";
import { silent } from "../src/log.ts";
import { opsMain } from "../src/operator.ts";
import { until } from "./desk-world.ts";
import { hireWorld, type HireWorld, type Payment } from "./hire-world.ts";

let h: HireWorld;
let reader: ReportCheck;
/** What the desk's own run of the checks answers: the reader's checks, unless a test stands in for them. */
let check: ReportCheck;
const shop = privateKeyToAccount(generatePrivateKey()).address;

before(async () => {
  h = await hireWorld({ env: { SA_LIMITS: JSON.stringify({ ip: { burst: 500, perMinute: 500 } }) }, featuredCheck: (taskId, signal) => check(taskId, signal) });
  reader = readerCheck({ fetch: h.fetcher(), publicUrl: h.config.publicUrl, chainId: 31337, rpc: h.w.url, registry: h.w.registry });
  check = reader;
});
after(() => h.stop());

const RUN_CHECKS = ["envelope", "deliverable", "transcript", "attestation", "task", "engagement", "payments", "enclave", "runtime", "release", "intel"];
const JOB_CHECKS = [...RUN_CHECKS, "delivery", "evidence"];
const passing = (names: string[]): Verdict => ({ ok: true, checks: names.map((name) => ({ name, ok: true, detail: `${name} passed.` })), failures: [], notChecked: [], warnings: [] });

async function ops(method: string, path: string, body?: unknown) {
  const text = body === undefined ? "" : JSON.stringify(body);
  const headers = await h.opsHeaders(method, path, text);
  const res = await h.request(path, { method, headers: { ...headers, ...(text ? { "content-type": "application/json" } : {}) }, ...(text ? { body: text } : {}) });
  return { status: res.status, body: (await res.json()) as { featured: FeaturedState | null; error?: string; detail?: string; cleared?: unknown } };
}

const featured = async () => {
  const res = await h.request("/v1/featured");
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
};

/** A commissioned run, paid and delivered with two payments of the agent's own. */
async function deliveredRun(visibility: "public" | "parties" = "public") {
  const buyer = await h.client(10_000_000n);
  const client = createClient({ desk: "http://desk.test", chainId: 31337, rpc: h.w.url, wallet: buyer, fetch: h.fetcher(), maxWait: 1 });
  const { task } = await client.commissionRun({ product: "run", client: buyer.address, docsUrl: "https://docs.example.com/start", brief: "Sign up and make a first paid call using only the public docs.", visibility }, { maxPrice: "2" });
  await client.waitFor(task.id, { until: (t) => t.state === "working", interval: 20 });
  await h.deliver(task.id, { payments: [await h.pay(shop, 500_000n), await h.pay(shop, 250_000n)], summary: "Signed up and made a first paid call in four steps." });
  await h.desk.hooks.delivered(h.store.tasks.get(task.id)!);
  return task.id;
}

/** A public job, delivered in two steps: its report is sealed until the work is accepted. */
async function deliveredJob() {
  const buyer = await h.client(10_000_000n);
  const reviewer = await h.client();
  const quote = await h.quote({ product: "job", client: buyer.address, title: "Weekly gas report", brief: "A one-page report on median gas on Robinhood Chain for the past week, with each figure's source.", amount: "10", deadline: Math.floor(Date.now() / 1000) + 2 * 3600, reviewer: reviewer.address, visibility: "public" });
  const res = await h.post(`/v1/quotes/${quote.quoteId}/accept`, { signature: await h.sign(buyer, quote) });
  const { task } = (await res.json()) as { task: { id: string } };
  await until(() => h.store.tasks.get(task.id)!.state === "awaiting_funds", "the job to open");
  await h.deliver(task.id, { payments: [await h.pay(shop, 1_000_000n)], summary: "Median gas for the week, day by day, with sources." });
  await h.postDelivered(task.id);
  return task.id;
}

test("a desk features nothing until an operator names a report", async () => {
  assert.deepEqual(await featured(), { status: 404, body: { error: "not_found", detail: "This desk features no report right now." } });
  assert.deepEqual((await ops("GET", "/v1/ops/featured")).body, { featured: null });
  assert.equal((await h.request("/v1/ops/featured")).status, 401, "the operator's view needs an operator's signature");
});

test("a report made outside an enclave is never featured: the reader's own checks fail it through the desk's API", async () => {
  const taskId = await deliveredRun();
  const set = await ops("POST", "/v1/ops/featured", { taskId });
  assert.equal(set.status, 200);
  const ran = set.body.featured!.check!;
  assert.equal(ran.shown, false);
  assert.deepEqual(ran.failed.map((c) => c.name), ["enclave"], JSON.stringify(ran));
  assert.match(ran.failed[0]!.detail, /type dev/);
  for (const name of ["envelope", "deliverable", "transcript", "attestation", "task", "engagement", "payments"]) assert.ok(ran.passed.includes(name), `${name} was checked and passed`);
  assert.equal(ran.why, "Failed: enclave.");
  assert.equal((await featured()).status, 404, "and nothing stands in its place");
  await ops("DELETE", "/v1/ops/featured");
});

test("a public run that passes every check is served with what was asked, what came back, what it cost and where to check it", async () => {
  const taskId = await deliveredRun();
  check = async () => passing(RUN_CHECKS);
  try {
    const set = await ops("POST", "/v1/ops/featured", { taskId });
    assert.equal(set.body.featured!.check!.shown, true);
    assert.equal(set.body.featured!.check!.why, null);
    const { status, body } = await featured();
    assert.equal(status, 200);
    assert.equal((await h.request("/v1/featured")).headers.get("cache-control"), "public, max-age=60", "a cache keeps it a minute at most");
    const view = featuredSchema.parse(body);
    const report = JSON.parse(h.store.tasks.get(taskId)!.report!) as { deliverable: { heading: string; deliveredAt: number } };
    assert.deepEqual(view, {
      taskId,
      product: "run",
      agentId: h.agentId,
      jobId: null,
      title: view.title,
      brief: "Sign up and make a first paid call using only the public docs.",
      docsUrl: "https://docs.example.com/start",
      heading: report.deliverable.heading,
      summary: "Signed up and made a first paid call in four steps.",
      deliveredAt: report.deliverable.deliveredAt,
      price: "2000000",
      spent: [{ chainId: 31337, asset: view.spent[0]!.asset, symbol: "USDG", decimals: 6, amount: "750000", payments: 2 }],
      report: `http://desk.test/tasks/${taskId}/report`,
      check: `npm run cli -- report ${taskId}`,
      checkedAt: view.checkedAt,
      checks: RUN_CHECKS,
    });
    assert.ok(Math.abs(view.checkedAt - Date.now() / 1000) < 60);
  } finally {
    check = reader;
    await ops("DELETE", "/v1/ops/featured");
  }
});

test("a private report, a sealed job and a job nobody accepted cannot be named, and a job accepted on chain can", async () => {
  check = async () => passing(JOB_CHECKS);
  try {
    const hidden = await ops("POST", "/v1/ops/featured", { taskId: await deliveredRun("parties") });
    assert.deepEqual([hidden.status, hidden.body.error, hidden.body.detail], [409, "not_featurable", "Its report is for its parties alone: only a public report is featured."]);
    assert.equal((await ops("POST", "/v1/ops/featured", { taskId: crypto.randomUUID() })).status, 404);
    assert.equal((await ops("POST", "/v1/ops/featured", { taskId: "not-a-task" })).status, 400);

    const jobId = await deliveredJob();
    const sealed = await ops("POST", "/v1/ops/featured", { taskId: jobId });
    assert.equal(sealed.status, 409);
    assert.match(sealed.body.detail!, /^Its report is sealed\. The report is sealed until the reviewer accepts the work on chain/);

    // Released without an acceptance, as a report never is: still not an example.
    h.store.tasks.update(jobId, { released_at: Math.floor(Date.now() / 1000) });
    const unruled = await ops("POST", "/v1/ops/featured", { taskId: jobId });
    assert.deepEqual([unruled.status, unruled.body.detail], [409, "Its reviewer has not accepted the work, so the job is not featured."]);
    assert.deepEqual((await ops("GET", "/v1/ops/featured")).body, { featured: null }, "a refused report is not named");

    h.store.tasks.update(jobId, { state: "paid", outcome: "accepted" });
    check = async () => passing(JOB_CHECKS.filter((name) => name !== "delivery"));
    assert.equal((await h.featured.set(jobId)).check!.why, "Never made: delivery.");
    assert.equal(h.featured.current(), null);
    check = async () => passing(JOB_CHECKS);
    assert.equal((await ops("POST", "/v1/ops/featured", { taskId: jobId })).body.featured!.check!.shown, true);
    const view = featuredSchema.parse((await featured()).body);
    assert.deepEqual([view.product, view.jobId, view.title, view.price, view.docsUrl], ["job", h.store.tasks.get(jobId)!.job_id, "Weekly gas report", "10000000", null]);
    assert.equal(view.brief, "A one-page report on median gas on Robinhood Chain for the past week, with each figure's source.");

    // A ruling overturned after the last run of the checks takes it down on the next request, without waiting for them.
    h.store.tasks.update(jobId, { outcome: "overturned" });
    assert.equal((await featured()).status, 404);
  } finally {
    check = reader;
    await ops("DELETE", "/v1/ops/featured");
  }
});

test("a featured report may have no spending, but every amount it shows must have been checked", async () => {
  const taskId = await deliveredRun();
  const report = JSON.parse(h.store.tasks.get(taskId)!.report!) as { deliverable: { payments: Payment[] } };
  const [first, second] = report.deliverable.payments;
  const f = openFeatured({ db: new DatabaseSync(":memory:"), store: h.store, terms: (task) => h.desk.termsOf(task), publicUrl: h.config.publicUrl, log: silent, check: async () => passing(report.deliverable.payments.length ? RUN_CHECKS : RUN_CHECKS.filter((name) => name !== "payments")) });
  for (const status of ["used", "settled"]) {
    report.deliverable.payments = [first!, { ...second!, tx: null, status }];
    h.store.tasks.update(taskId, { report: JSON.stringify(report) });
    assert.equal((await f.set(taskId)).check!.why, "Not checked: payments.", status);
    assert.equal(f.current(), null, status);
  }
  report.deliverable.payments = [];
  h.store.tasks.update(taskId, { report: JSON.stringify(report) });
  assert.equal((await f.set(taskId)).check!.shown, true);
  assert.deepEqual(f.current()?.spent, []);
});

test("a check that fails, leaves anything unchecked, skips a check the example needs or cannot run takes the report down", async () => {
  const taskId = await deliveredRun();
  const cases: [string, ReportCheck, string][] = [
    ["a failed check", async () => ({ ...passing(RUN_CHECKS.filter((n) => n !== "runtime")), checks: [...passing(RUN_CHECKS.filter((n) => n !== "runtime")).checks, { name: "runtime", ok: false, detail: "Measured differently." }], ok: false, failures: ["runtime"] }), "Failed: runtime."],
    ["a check not made", async () => ({ ...passing(RUN_CHECKS.filter((n) => n !== "intel")), notChecked: [{ name: "intel", detail: "Intel's collateral could not be fetched." }] }), "Not checked: intel."],
    ["missing approval", async () => passing(RUN_CHECKS.filter((n) => n !== "release")), "Never made: release."],
    ["missing settled payment checks", async () => passing(RUN_CHECKS.filter((n) => n !== "payments")), "Never made: payments."],
    ["a check never listed", async () => passing(RUN_CHECKS.filter((n) => n !== "enclave" && n !== "intel")), "Never made: enclave, intel."],
    ["checks that could not run", async () => Promise.reject(new Error("the RPC is down")), "The checks could not run: the RPC is down"],
  ];
  try {
    for (const [what, given, why] of cases) {
      check = given;
      const set = await ops("POST", "/v1/ops/featured", { taskId });
      assert.deepEqual([set.status, set.body.featured!.check!.shown, set.body.featured!.check!.why], [200, false, why], what);
      assert.equal((await featured()).status, 404, what);
    }
  } finally {
    check = reader;
    await ops("DELETE", "/v1/ops/featured");
  }
});

test("a passing check stands for ten minutes and anything else for two; the report stays up while the next one runs, and goes once it fails", async () => {
  const taskId = await deliveredRun();
  let at = 1_000_000;
  let runs = 0;
  let verdict = passing(RUN_CHECKS);
  const f = openFeatured({ db: new DatabaseSync(":memory:"), store: h.store, terms: (task) => h.desk.termsOf(task), publicUrl: h.config.publicUrl, log: silent, now: () => at, check: async () => (runs++, verdict) });
  assert.equal(f.current(), null);
  await f.set(taskId);
  assert.equal(runs, 1);
  assert.equal(f.current()?.taskId, taskId);
  at += FRESH_SECONDS - 1;
  assert.ok(f.current());
  assert.equal(runs, 1, "a pass younger than ten minutes is not checked again");
  at += 1;
  verdict = { ...passing(RUN_CHECKS.filter((n) => n !== "intel")), notChecked: [{ name: "intel", detail: "Not fetched." }] };
  assert.equal(f.current()?.taskId, taskId, "the last pass is served while the next run goes");
  await f.refresh();
  assert.equal(runs, 2, "the request started one run, which refresh joined");
  assert.equal(f.current(), null);
  at += RETRY_SECONDS - 1;
  f.current();
  await f.refresh();
  assert.equal(runs, 3, "refresh runs the checks now");
  verdict = passing(RUN_CHECKS);
  at += RETRY_SECONDS;
  assert.equal(f.current(), null);
  await f.refresh();
  assert.equal(f.current()?.taskId, taskId);
  assert.deepEqual(f.clear(), { taskId, since: 1_000_000 });
  assert.equal(f.current(), null);
  assert.equal(f.state(), null);
});

test("anything that fails after the checks pass takes the report down: the store, the report, building the answer", async () => {
  const taskId = await deliveredRun();
  let at = 1_000_000;
  let fault: "report" | "store" | null = null;
  const store = {
    tasks: {
      ...h.store.tasks,
      get: (id: string) => {
        if (fault === "store") throw new Error("disk I/O error");
        const row = h.store.tasks.get(id);
        return row && fault === "report" ? { ...row, report: "{" } : row;
      },
    },
  };
  const f = openFeatured({ db: new DatabaseSync(":memory:"), store, terms: (task) => h.desk.termsOf(task), publicUrl: h.config.publicUrl, log: silent, now: () => at, check: async () => passing(RUN_CHECKS) });
  await f.set(taskId);
  assert.equal(f.current()?.taskId, taskId);
  for (const [what, why] of [["report", /^The checks could not finish: /], ["store", /^The checks could not finish: disk I\/O error/]] as const) {
    fault = null;
    at += FRESH_SECONDS;
    await f.refresh();
    assert.equal(f.current()?.taskId, taskId, `shown again before the ${what} fails`);
    fault = what;
    at += FRESH_SECONDS;
    await f.refresh();
    assert.equal(f.state()?.check?.shown, false, what);
    assert.match(f.state()?.check?.why ?? "", why, what);
    assert.equal(f.current(), null, `${what}: no earlier pass is served`);
  }
});

test("a pass is served no longer than ten minutes and the check's own limit, however the next run goes", async () => {
  const taskId = await deliveredRun();
  let at = 1_000_000;
  let hang = false;
  const f = openFeatured({ db: new DatabaseSync(":memory:"), store: h.store, terms: (task) => h.desk.termsOf(task), publicUrl: h.config.publicUrl, log: silent, now: () => at, timeoutMs: 3_600_000, check: async (_, signal) => (hang ? new Promise<never>((_, reject) => signal.addEventListener("abort", () => reject(signal.reason))) : passing(RUN_CHECKS)) });
  await f.set(taskId);
  hang = true;
  at += FRESH_SECONDS;
  assert.equal(f.current()?.taskId, taskId, "the pass is served while the run it started goes on");
  at += 3_600;
  assert.ok(f.current(), "up to ten minutes and the limit");
  at += 1;
  assert.equal(f.current(), null, "and not a second longer");
});

test("a run of the checks that takes too long is cancelled, counts as not made, and the next run starts afresh", async () => {
  const taskId = await deliveredRun();
  const signals: AbortSignal[] = [];
  const f = openFeatured({ db: new DatabaseSync(":memory:"), store: h.store, terms: (task) => h.desk.termsOf(task), publicUrl: h.config.publicUrl, log: silent, timeoutMs: 50, check: (_, signal) => (signals.push(signal), new Promise<never>((_, reject) => signal.addEventListener("abort", () => reject(signal.reason)))) });
  const state = await f.set(taskId);
  assert.deepEqual([state.check?.shown, state.check?.why], [false, "The checks could not run: they took more than 0.05 seconds"]);
  assert.equal(signals[0]?.aborted, true, "the run's requests are told to stop");
  await f.refresh();
  assert.equal(signals.length, 2, "a new run, not one waiting behind the last");
  assert.equal(signals[1]?.aborted, true);
});

test("the reader's checks stop when their run is cancelled, without waiting on the desk or the chain", async () => {
  const taskId = await deliveredRun();
  const controller = new AbortController();
  controller.abort(new Error("cancelled"));
  const started = Date.now();
  await assert.rejects(reader(taskId, controller.signal));
  assert.ok(Date.now() - started < 10_000, `stopped after ${Date.now() - started} ms`);
});

test("ops feature, featured and unfeature say in one line whether the report is shown, and why not", async () => {
  const taskId = await deliveredRun();
  const run = async (...argv: string[]) => {
    const out: string[] = [];
    const err: string[] = [];
    const code = await opsMain(argv, { env: { SA_OPERATOR_KEY: h.operatorKey, SHIPPED_AGENTS_URL: "http://desk.test" }, fetcher: h.fetcher(), out: (t) => out.push(t), err: (t) => err.push(t) });
    return { code, out, err };
  };
  const named = await run("feature", taskId);
  assert.equal(named.code, 0);
  assert.match(named.out[0]!, new RegExp(`^Task ${taskId}, featured since \\d{4}-\\d\\d-\\d\\dT\\d\\d:\\d\\d:\\d\\dZ: NOT SHOWN, as of .+Z\\. Failed: enclave\\.$`));
  check = async () => passing(RUN_CHECKS);
  try {
    await h.featured.refresh();
    const shown = await run("featured");
    assert.match(shown.out[0]!, new RegExp(`^Task ${taskId}, featured since .+Z: SHOWN\\. Every one of its ${RUN_CHECKS.length} checks passed at .+Z\\.$`));
  } finally {
    check = reader;
  }
  const cleared = await run("unfeature");
  assert.deepEqual([cleared.code, cleared.out[0]], [0, "No report is featured."], cleared.err.join("\n"));
  const refused = await run("feature", crypto.randomUUID());
  assert.deepEqual([refused.code, refused.err[0]], [1, "No task has that id. (not_found)"]);
  assert.equal((await run("feature")).code, 2, "a task id is needed");
});
