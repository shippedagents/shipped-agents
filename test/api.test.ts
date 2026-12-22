import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { keccak256, stringToBytes } from "viem";
import { WEBHOOK_MAX } from "../src/email.ts";
import { acceptedSchema, configSchema, quoteLookupSchema, quoteViewSchema, taskView, taskViewSchema } from "../src/hiring.ts";
import { openapi, openapiPath, ROUTES } from "../src/openapi.ts";
import { OPENING_HOLD } from "../src/desk.ts";
import { messageFromJson } from "../src/quote.ts";
import { loops, run } from "../src/server.ts";
import type { TaskRow } from "../src/store.ts";
import { NOTICES_OFF } from "../src/notices.ts";
import { deskWorld, until, type DeskWorld, type Jobs } from "./desk-world.ts";

const SCRAPER = "scrape-token-0123456789abcdef";
let d: DeskWorld;
let poolId: string;
const opened: unknown[] = [];
let failOpen = 0;

before(async () => {
  d = await deskWorld({ env: { SA_EMAIL_DOMAIN: "mail.agents.test", SA_EMAIL_WEBHOOK_SECRET: `whsec_${Buffer.from("k".repeat(24)).toString("base64")}`, SA_METRICS_TOKEN_SHA256: createHash("sha256").update(SCRAPER).digest("hex") } });
  poolId = await d.addAgent("pool");
  await d.mint(d.store.agents.get(poolId)!.wallet as `0x${string}`, 50_000_000n);
  const jobs: Jobs = {
    open: async (input: never) => {
      if (failOpen > 0) {
        failOpen--;
        throw new Error("fetch failed");
      }
      opened.push(input);
      return { id: String(100 + opened.length), tx: { hash: `0x${String(opened.length).padStart(64, "0")}` } };
    },
  };
  d.jobs.set(poolId, jobs);
});
after(() => d.stop());

const job = (client: string, reviewer: string) => ({ product: "job", client, title: "Market scan", brief: "Find the five largest x402 sellers on Base and list them with sources.", amount: "10", deadline: Math.floor(Date.now() / 1000) + 7 * 86_400, reviewer });

test("a desk that sends no email updates has none of them: no field in its config, no table, no page, and a quote that asks is a bad request", async () => {
  // Refused before any agent is picked for it.
  const res = await d.post("/v1/quotes", { product: "run", client: (await d.client()).address, docsUrl: "https://docs.example.com/start", brief: "Sign up and make a first paid call using only the public docs.", notifyEmail: "ana@example.com" });
  const refusal = (await res.json()) as { error: string; detail: string };
  assert.deepEqual([res.status, refusal.error, refusal.detail], [400, "bad_request", NOTICES_OFF]);
  assert.equal("notices" in ((await (await d.request("/v1/config")).json()) as object), false);
  assert.deepEqual(d.store.db.prepare("select name from sqlite_master where name like 'notice%'").all(), []);
  for (const method of ["GET", "POST"]) assert.doesNotMatch(await (await d.request("/notices/stop/abcdefghijklmnopqrstuvwx", { method })).text(), /email updates/i, method);
});

/** The routes only a desk whose workrooms run on the test machine serves. */
const RUNNER_ONLY = ["put /v1/quotes/{id}/secrets/{name}", "get /v1/quotes/{id}/secrets", "get /v1/tasks/{id}/evidence"];

test("every route the app serves is in the OpenAPI document, and nothing else is", () => {
  const served = new Set(
    (d.app.routes as { method: string; path: string }[])
      .filter((r) => r.method !== "ALL" && (r.path.startsWith("/v1/") || ["/health", "/ready", "/metrics", "/openapi.json"].includes(r.path)))
      .map((r) => `${r.method.toLowerCase()} ${openapiPath(r.path)}`),
  );
  const documented = new Set(ROUTES.map((r) => `${r.method} ${openapiPath(r.path)}`));
  assert.deepEqual([...served].filter((r) => !documented.has(r)), [], "served but not documented");
  // A runner hire's test secrets go only to a desk whose workrooms run on the test machine; this one answers as before it.
  assert.deepEqual([...documented].filter((r) => !served.has(r) && !RUNNER_ONLY.includes(r)), [], "documented but not served");
  assert.deepEqual(RUNNER_ONLY.filter((r) => served.has(r)), [], "the test machine's routes only where it runs");
  const doc = openapi(d.config) as { openapi: string; paths: Record<string, Record<string, { requestBody?: { content: Record<string, { schema: { oneOf?: unknown[] } }> } }>> };
  assert.equal(doc.openapi, "3.1.0");
  assert.equal(doc.paths["/v1/quotes"]!.post!.requestBody!.content["application/json"]!.schema.oneOf!.length, 3, "the quote body is the schema the desk parses");
});

test("the OpenAPI document says how the till releases a run's payment and a seat's fee, as the hire steps do", async () => {
  const served = JSON.stringify(await (await d.request("/openapi.json")).json());
  assert.match(served, /A run's payment moves to the desk when the report is delivered\. A seat's fee for the month moves to the desk in steps as the month passes\./);
  assert.doesNotMatch(served, /delivered, used or refunded/);
});

test("a look is never a reason to refuse: no figures route, and no figure codes", async () => {
  const doc = openapi(d.config) as { paths: Record<string, unknown> };
  assert.ok(!Object.keys(doc.paths).some((p) => p.startsWith("/v1/figures")));
  const errors = readFileSync(join(import.meta.dirname, "..", "docs", "reference", "errors.md"), "utf8");
  assert.doesNotMatch(errors, /figure_taken|figure_unknown/);
});

test("answers match their schemas exactly, so the document cannot drift from them", async () => {
  const client = await d.client(10_000_000n);
  const reviewer = await d.client();
  const quote = await d.quote(job(client.address, reviewer.address));
  quoteViewSchema.parse(quote);
  const res = await d.post(`/v1/quotes/${quote.quoteId}/accept`, { signature: await d.sign(client, quote) });
  const accepted = acceptedSchema.parse(await res.json());
  taskViewSchema.parse(await (await d.request(`/v1/tasks/${accepted.task.id}`)).json());
  const lookup = quoteLookupSchema.parse(await (await d.request(`/v1/quotes/${quote.quoteId}`)).json());
  assert.equal(lookup.status, "accepted");
  assert.equal(lookup.task?.id, accepted.task.id, "a hire can be picked up again from its quote id");
  assert.deepEqual(lookup.quote.typedData, quote.typedData, "the same typed data the client signed");
  assert.equal((await d.request(`/v1/quotes/${crypto.randomUUID()}`)).status, 404);
  assert.equal(configSchema.parse(await (await d.request("/v1/config")).json()).till, d.tillAddress);
  assert.equal((await d.request("/openapi.json")).status, 200);
});

test("accepting a job twice with the same signature returns the same task and opens one engagement and one job", async () => {
  const client = await d.client(10_000_000n);
  const reviewer = await d.client();
  const quote = await d.quote(job(client.address, reviewer.address));
  const signature = await d.sign(client, quote);
  const before = opened.length;
  const [first, second] = await Promise.all([d.post(`/v1/quotes/${quote.quoteId}/accept`, { signature }), d.post(`/v1/quotes/${quote.quoteId}/accept`, { signature })]);
  const a = (await first.json()) as { task: { id: string; state: string }; fund: { jobId: string } | null };
  const b = (await second.json()) as { task: { id: string } };
  assert.equal(a.task.id, b.task.id);
  await until(() => d.store.tasks.get(a.task.id)!.state === "awaiting_funds", "the job to open");
  const third = (await (await d.post(`/v1/quotes/${quote.quoteId}/accept`, { signature })).json()) as { task: { id: string }; fund: { jobId: string } };
  assert.equal(third.task.id, a.task.id);
  assert.match(third.fund.jobId, /^\d+$/);
  assert.equal(opened.length - before, 1, "one job opened");
  const ids = (await d.w.reads.readContract({ address: d.w.registry, abi: [{ type: "function", name: "getClientEngagements", inputs: [{ type: "address" }], outputs: [{ type: "uint256[]" }], stateMutability: "view" }], functionName: "getClientEngagements", args: [client.address] })) as readonly bigint[];
  assert.equal(ids.length, 1, "one engagement on chain");
  const stranger = await d.client();
  assert.equal((await d.post(`/v1/quotes/${quote.quoteId}/accept`, { signature: await d.sign(stranger, quote) })).status, 401, "only the client's signature finds the task");
});

test("a job whose opening hits a network error waits and opens on a later pass", async () => {
  const client = await d.client(10_000_000n);
  const reviewer = await d.client();
  const quote = await d.quote(job(client.address, reviewer.address));
  failOpen = 1;
  const res = await d.post(`/v1/quotes/${quote.quoteId}/accept`, { signature: await d.sign(client, quote) });
  assert.equal(res.status, 202);
  const { task } = (await res.json()) as { task: { id: string } };
  const row = d.store.tasks.get(task.id)!;
  assert.equal(row.state, "opening");
  assert.ok(row.engagement_id, "the engagement opened; the job is what waits");
  assert.ok(row.next_at > Date.now() / 1000);
  d.store.tasks.update(task.id, { next_at: 0 });
  await d.desk.tick();
  assert.equal(d.store.tasks.get(task.id)!.state, "awaiting_funds");
  assert.equal(d.store.tasks.get(task.id)!.engagement_id, row.engagement_id, "the engagement was not opened twice");
});

test("an engagement that landed before a crash is found by its nonce, never opened twice", async () => {
  const buyer = await d.client(10_000_000n);
  const quote = await d.quote({ product: "run", client: buyer.address, docsUrl: "https://docs.example.com", brief: "Sign up from the docs and make one paid call." });
  const signature = await d.sign(buyer, quote);
  const id = crypto.randomUUID();
  d.store.quotes.accept(quote.quoteId);
  d.store.tasks.add({ id, product: "run", quote_id: quote.quoteId, engagement_id: null, agent_id: poolId, client: buyer.address, job_id: null, payment_key: null, signature, parent: null, brief: null, state: "opening" });
  const row = d.store.quotes.get(quote.quoteId)!;
  const { id: landed } = await d.w.deskWrites.openEngagement(messageFromJson(row.message), `http://desk.test/v1/terms/${row.terms_hash}`, signature);
  await d.desk.tick();
  const task = d.store.tasks.get(id)!;
  assert.equal(task.engagement_id, landed.toString());
  assert.equal(task.state, "working");
});

test("a run held past the opening hold whose engagement landed unrecorded is failed with that engagement ended on chain", async () => {
  const buyer = await d.client(10_000_000n);
  const quote = await d.quote({ product: "run", client: buyer.address, docsUrl: "https://docs.example.com", brief: "Sign up from the docs and make one paid call." });
  const signature = await d.sign(buyer, quote);
  const id = crypto.randomUUID();
  d.store.quotes.accept(quote.quoteId);
  d.store.tasks.add({ id, product: "run", quote_id: quote.quoteId, engagement_id: null, agent_id: poolId, client: buyer.address, job_id: null, payment_key: null, signature, parent: null, brief: null, state: "opening" });
  // A try whose receipt read timed out: the engagement is on chain, the task does not know its id, the next try is not due.
  const row = d.store.quotes.get(quote.quoteId)!;
  const { id: landed } = await d.w.deskWrites.openEngagement(messageFromJson(row.message), `http://desk.test/v1/terms/${row.terms_hash}`, signature);
  const now = Math.floor(Date.now() / 1000);
  d.store.tasks.update(id, { attempts: 1, next_at: now + 3_600 });
  d.store.db.prepare("update tasks set created_at = ? where id = ?").run(now - OPENING_HOLD - 60, id);
  const jobQuote = await d.quote({ product: "job", client: buyer.address, title: "Market scan", brief: "Find the five largest x402 sellers on Base and list them with sources.", amount: "10", deadline: now + 7 * 86_400, reviewer: (await d.client()).address });
  d.store.quotes.accept(jobQuote.quoteId);
  const waiting = crypto.randomUUID();
  d.store.tasks.add({ id: waiting, product: "job", quote_id: jobQuote.quoteId, engagement_id: "998", agent_id: poolId, client: buyer.address, job_id: "77", payment_key: null, signature: null, parent: null, brief: null, state: "awaiting_funds" });
  d.store.tasks.update(waiting, { funded_at: now });
  try {
    await d.desk.tick();
    const task = d.store.tasks.get(id)!;
    assert.equal(task.state, "failed");
    assert.equal(task.engagement_id, landed.toString(), "the landed engagement is recorded");
    assert.ok(task.engagement_ended_at, "and ended");
    assert.ok((await d.w.reader.engagement(landed)).end <= (await d.w.reads.getBlock()).timestamp, "on chain too");
  } finally {
    d.store.tasks.move(waiting, "awaiting_funds", "refunded", { outcome: "conceded" });
  }
});

test("a held run waits for nothing while the desk has a transaction pending: it takes its tries, and fails when they run out as any run does", async () => {
  const buyer = await d.client(10_000_000n);
  const quote = await d.quote({ product: "run", client: buyer.address, docsUrl: "https://docs.example.com", brief: "Sign up from the docs and make one paid call." });
  const signature = await d.sign(buyer, quote);
  const id = crypto.randomUUID();
  d.store.quotes.accept(quote.quoteId);
  d.store.tasks.add({ id, product: "run", quote_id: quote.quoteId, engagement_id: null, agent_id: poolId, client: buyer.address, job_id: null, payment_key: null, signature, parent: null, brief: null, state: "opening" });
  const now = Math.floor(Date.now() / 1000);
  d.store.tasks.update(id, { attempts: 7, next_at: 0 });
  d.store.db.prepare("update tasks set created_at = ? where id = ?").run(now - OPENING_HOLD - 60, id);
  const jobQuote = await d.quote({ product: "job", client: buyer.address, title: "Market scan", brief: "Find the five largest x402 sellers on Base and list them with sources.", amount: "10", deadline: now + 7 * 86_400, reviewer: (await d.client()).address });
  d.store.quotes.accept(jobQuote.quoteId);
  const waiting = crypto.randomUUID();
  d.store.tasks.add({ id: waiting, product: "job", quote_id: jobQuote.quoteId, engagement_id: "998", agent_id: poolId, client: buyer.address, job_id: "77", payment_key: null, signature: null, parent: null, brief: null, state: "awaiting_funds" });
  d.store.tasks.update(waiting, { funded_at: now });
  // One desk transaction stuck in the mempool, and the engagement's own send not going through either.
  const counted = d.chains.reads.getTransactionCount;
  const open = d.w.deskWrites.openEngagement;
  d.chains.reads.getTransactionCount = (async ({ blockTag }: { blockTag?: string }) => (blockTag === "pending" ? 2 : 1)) as typeof counted;
  d.w.deskWrites.openEngagement = async () => Promise.reject(new Error("the RPC is down"));
  try {
    await d.desk.tick();
    const task = d.store.tasks.get(id)!;
    assert.equal(task.state, "failed", "its last try ran and failed it, as for any run");
    assert.match(task.error!, /^The engagement could not be recorded on Robinhood Chain after several tries\./);
  } finally {
    d.chains.reads.getTransactionCount = counted;
    d.w.deskWrites.openEngagement = open;
    d.store.tasks.move(waiting, "awaiting_funds", "refunded", { outcome: "conceded" });
  }
});

test("CORS is open on the public routes and closed on the operator's", async () => {
  const preflight = await d.request("/v1/quotes", { method: "OPTIONS", headers: { origin: "https://hire.example", "access-control-request-method": "POST", "access-control-request-headers": "content-type, payment-signature" } });
  assert.equal(preflight.headers.get("access-control-allow-origin"), "*");
  assert.match(preflight.headers.get("access-control-allow-headers") ?? "", /payment-signature/);
  const report = await d.request("/v1/tasks/x/report", { headers: { origin: "https://hire.example" } });
  assert.equal(report.headers.get("access-control-allow-origin"), "*");
  const ops = await d.request("/v1/ops/tasks", { method: "OPTIONS", headers: { origin: "https://hire.example", "access-control-request-method": "GET" } });
  assert.equal(ops.headers.get("access-control-allow-origin"), null);
});

test("errors say what to do, and nothing private reaches the logs", async () => {
  const bad = await d.post("/v1/quotes", { product: "job", client: "0x12" });
  assert.equal(bad.status, 400);
  const body = (await bad.json()) as { error: string; detail: string };
  assert.equal(body.error, "bad_request");
  assert.match(body.detail, /client: Expected an address/);
  assert.equal((await d.request("/v1/quotes", { method: "POST", headers: { "content-type": "application/json" }, body: "{" })).status, 400);
  assert.equal((await d.request("/v1/tasks/not-a-task")).status, 404);
  const missing = await d.request("/v1/nothing");
  assert.equal(missing.status, 404);
  assert.match(((await missing.json()) as { detail: string }).detail, /openapi\.json/);

  const res = await d.request("/v1/config", { headers: { "x-request-id": "req-12345678" } });
  assert.equal(res.headers.get("x-request-id"), "req-12345678");
  const line = d.lines.map((l) => JSON.parse(l) as Record<string, unknown>).find((l) => l.request === "req-12345678")!;
  assert.equal(line.msg, "request");
  assert.equal(line.status, 200);
  const all = d.lines.join("\n");
  assert.ok(!all.includes(d.w.url), "the RPC URL never reaches the logs");
  assert.ok(!/0x[0-9a-f]{130}/i.test(all), "no signature reaches the logs");
});

test("a scraper reads /metrics with its bearer token, and nothing else opens it without an operator's signature", async () => {
  const scrape = (authorization?: string) => d.request("/metrics", { headers: authorization ? { authorization } : {} });
  const ok = await scrape(`Bearer ${SCRAPER}`);
  assert.equal(ok.status, 200);
  assert.match(await ok.text(), /# TYPE shipped_agents_http_requests_total counter/);
  assert.equal((await scrape(`Bearer ${SCRAPER}x`)).status, 401);
  assert.equal((await scrape(`Basic ${SCRAPER}`)).status, 401);
  assert.equal((await scrape()).status, 401);
  assert.equal((await d.request("/metrics", { headers: await d.opsHeaders("GET", "/metrics") })).status, 200, "an operator's signature still reads it");
  assert.equal((await d.request("/v1/ops/tasks", { headers: { authorization: `Bearer ${SCRAPER}` } })).status, 401, "the token opens /metrics only");
});

test("while draining, requests get 503 and health still answers", async () => {
  d.lifecycle.draining = true;
  try {
    const res = await d.request("/v1/config");
    assert.equal(res.status, 503);
    assert.equal(res.headers.get("connection"), "close");
    assert.equal((await d.request("/health")).status, 200);
    assert.equal((await d.request("/ready")).status, 503);
    for (const path of ["/mcp", "/a2a"]) {
      const rpc = await d.post(path, { jsonrpc: "2.0", id: 1, method: "tools/list" });
      assert.equal(rpc.status, 503, path);
      assert.deepEqual(await rpc.json(), { jsonrpc: "2.0", id: null, error: { code: -32030, message: "The desk is restarting. Try again in a few seconds." } }, `${path} answers its clients in JSON-RPC`);
    }
  } finally {
    d.lifecycle.draining = false;
  }
});

test("stopping the loops waits for the steps in flight, and one failing part does not stop the others", async () => {
  const ran: string[] = [];
  let release!: () => void;
  const slow = new Promise<void>((resolve) => (release = resolve));
  const worker = { start: () => void ran.push("worker started"), stop: async () => { ran.push("worker stopping"); await slow; ran.push("worker stopped"); } };
  const running = loops({ desk: { tick: async () => { throw new Error("desk broke"); } }, worker, pool: { keep: async () => void ran.push("pool") }, log: { error: (msg: string) => void ran.push(msg) } as never, metrics: { count: () => {} } }, { every: 60_000 });
  await until(() => ran.includes("pool") && ran.includes("desk loop failed"), "the pool to run beside the desk's loop, which failed");
  let stopped = false;
  const stopping = running.stop().then(() => (stopped = true));
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(stopped, false, "stop waits for the worker's steps");
  release();
  await stopping;
  assert.deepEqual(ran.slice(0, 3).sort(), ["desk loop failed", "pool", "worker started"]);
  assert.deepEqual(ran.slice(3), ["worker stopping", "worker stopped"]);
});

test("the till's movements run in a loop of their own, so one waiting for its receipt holds no other loop", async () => {
  let passes = 0;
  let release!: () => void;
  const waiting = new Promise<void>((resolve) => (release = resolve));
  let pushes = 0;
  const till = { push: async () => { pushes++; await waiting; } };
  const running = loops({ desk: { tick: async () => void passes++ }, worker: { start: () => {}, stop: async () => {} }, pool: { keep: async () => {} }, till, log: { error: () => {} } as never, metrics: { count: () => {} } }, { every: 20 });
  try {
    await until(() => passes >= 3, "the desk to keep passing while a movement waits");
    assert.equal(pushes, 1, "a till pass starts only once the one before has finished");
  } finally {
    release();
    await running.stop();
  }
});

test("the mail webhook and the unsubscribe links answer through the mail service", async () => {
  const res = await d.request("/v1/inbound/email", { method: "POST", body: "{}" });
  assert.equal(res.status, 404, "no provider is configured here");
  assert.equal(((await res.json()) as { error: string }).error, "no_inbox");
  const large = await d.request("/v1/inbound/email", { method: "POST", body: "x".repeat(4 * 1024 * 1024) });
  assert.equal(((await large.json()) as { error: string }).error, "no_inbox", "mail over the 3 MB request limit still reaches the mail service");
  const huge = await d.request("/v1/inbound/email", { method: "POST", body: "x".repeat(40 * 1024 * 1024 + 1) });
  assert.equal(huge.status, 413);
  assert.deepEqual(await huge.json(), { error: "too_large", detail: "Mail is at most 40 MB." });
  const documented = ROUTES.find((r) => r.path === "/v1/inbound/email")!.responses[413]!.description;
  assert.match(documented, new RegExp(`\\b${WEBHOOK_MAX / 1024 / 1024} MB\\b`), "the API document gives the webhook's own limit");
  const link = await d.request(`/v1/mail/unsubscribe/${"A".repeat(40)}`, { method: "POST" });
  assert.equal(link.status, 404);
  assert.match(((await link.json()) as { detail: string }).detail, /ask to stop/);
});

test("a task view carries what the desk recorded about how the task ran", async () => {
  const task = d.store.tasks.list({ state: "awaiting_funds" })[0]!;
  const view = async () => taskViewSchema.parse(await (await d.request(`/v1/tasks/${task.id}`)).json());
  assert.equal((await view()).notice, null);
  const notice = "The agent is waiting for funds from the desk: a payment of 0.85 USDG could not be made, because its wallet holds 0.15 USDG. Nothing was paid, and nothing was charged to you.";
  d.store.tasks.update(task.id, { notice });
  assert.equal((await view()).notice, notice);
});

test("the envelope route serves the same bytes every time, and keeps them", async () => {
  const id = d.store.tasks.list({ state: "awaiting_funds" })[0]!.id;
  d.store.tasks.update(id, { state: "working" });
  const report = JSON.stringify({ deliverable: { taskId: id, product: "job", agentId: poolId, agentWallet: "0x", client: "0x", engagementId: null, jobId: null, termsHash: "0x", summary: "s", deliveredAt: 1, ledgerHead: `0x${"00".repeat(32)}` }, deliverableHash: `0x${"11".repeat(32)}`, transcript: [{ hash: `0x${"22".repeat(32)}` }], attestation: { type: "dev", quote: null, attestation: null, reportData: `0x${"33".repeat(32)}` } });
  d.store.tasks.update(id, { state: "delivered", report });
  const first = await d.request(`/v1/tasks/${id}/envelope`);
  assert.equal(first.headers.get("cache-control"), "no-cache");
  const a = await first.text();
  const b = await (await d.request(`/v1/tasks/${id}/envelope`)).text();
  assert.equal(a, b);
  assert.equal(JSON.parse(a).reportHash, keccak256(stringToBytes(report)));
  assert.equal(d.store.tasks.get(id)!.envelope, a, "what was served is what is kept");
  const revised = report.replace('"deliveredAt":1', '"deliveredAt":2');
  d.store.tasks.update(id, { report: revised, envelope: null });
  const next = await d.request(`/v1/tasks/${id}/envelope`, { headers: { "if-none-match": first.headers.get("etag")! } });
  assert.equal(next.status, 200);
  assert.notEqual(next.headers.get("etag"), first.headers.get("etag"));
  assert.equal(JSON.parse(await next.text()).reportHash, keccak256(stringToBytes(revised)));
});

test("a delivered job its reviewer left past the window is refunded to the client by the agent", async () => {
  const client = await d.client(10_000_000n);
  const reviewer = await d.client();
  const quote = await d.quote(job(client.address, reviewer.address));
  const res = await d.post(`/v1/quotes/${quote.quoteId}/accept`, { signature: await d.sign(client, quote) });
  const { task } = (await res.json()) as { task: { id: string } };
  await until(() => d.store.tasks.get(task.id)!.state === "awaiting_funds", "the job to open");
  d.store.tasks.update(task.id, { state: "working" });
  d.store.tasks.update(task.id, { state: "delivered", report: "{}" });
  const row = d.store.quotes.get(quote.quoteId)!;
  const terms = JSON.parse(row.terms) as { deadline: number; review: { window: number } };
  d.store.db.prepare("update quotes set terms = ? where id = ?").run(JSON.stringify({ ...terms, deadline: Math.floor(Date.now() / 1000) - terms.review.window - 60 }), quote.quoteId);
  const refunded: string[] = [];
  const jobs = d.jobs.get(poolId)!;
  jobs.get = async (id: never) => ({ id, state: "refundable" });
  jobs.refund = async (id: never) => void refunded.push(id);
  await d.desk.tick();
  assert.deepEqual(refunded, [d.store.tasks.get(task.id)!.job_id]);
});

test("shutdown stops taking requests, lets the one in flight finish, then closes the store", async () => {
  const { createServer } = await import("node:net");
  const port = await new Promise<number>((resolve) => {
    const probe = createServer().listen(0, "127.0.0.1", () => {
      const { port } = probe.address() as { port: number };
      probe.close(() => resolve(port));
    });
  });
  const { Hono } = await import("hono");
  const app = new Hono();
  const lifecycle = { draining: false, inflight: 0 };
  let release!: () => void;
  app.get("/slow", async (c) => {
    lifecycle.inflight++;
    await new Promise<void>((resolve) => (release = resolve));
    lifecycle.inflight--;
    return c.text("done");
  });
  let closed = false;
  let scheduled = "not started";
  const booted = {
    config: { port, host: "127.0.0.1", shutdownGrace: 5 },
    log: { info: () => {}, error: () => {} },
    lifecycle,
    app,
    desk: { tick: async () => {} },
    pool: { keep: async () => {} },
    worker: { start: () => {}, stop: async () => {} },
    metrics: { count: () => {} },
    store: { close: () => (closed = true) },
    backups: { start: () => ((scheduled = "started"), { stop: () => void (scheduled = "stopped") }) },
  };
  const served = run(booted as never);
  assert.equal(scheduled, "started");
  await new Promise((r) => setTimeout(r, 50));
  assert.equal((served.server.address() as { address: string }).address, "127.0.0.1", "the desk listens where SA_HOST says");
  assert.equal((served.server as { requestTimeout?: number }).requestTimeout, 300_000, "without workroom files, Node's five minutes");
  const slow = fetch(`http://127.0.0.1:${port}/slow`).then((r) => r.text());
  await until(() => lifecycle.inflight === 1, "the request to arrive");
  const stopping = served.shutdown("test");
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(lifecycle.draining, true);
  assert.equal(closed, false, "the store stays open while a request is in flight");
  await assert.rejects(fetch(`http://127.0.0.1:${port}/slow`), "no new connections are taken");
  release();
  assert.equal(await slow, "done");
  await stopping;
  assert.equal(closed, true);
  assert.equal(scheduled, "stopped", "the backup schedule stops with the desk");
});

test("a desk that takes workroom files gives a request the time the largest file has: a minute and a second a MiB", async () => {
  const { Hono } = await import("hono");
  const booted = {
    config: { port: 0, host: "127.0.0.1", shutdownGrace: 1 },
    log: { info: () => {}, error: () => {} },
    lifecycle: { draining: false, inflight: 0 },
    app: new Hono(),
    desk: { tick: async () => {} },
    pool: { keep: async () => {} },
    worker: { start: () => {}, stop: async () => {} },
    metrics: { count: () => {} },
    store: { close: () => {} },
    backups: { start: () => ({ stop: () => {} }) },
    takesFiles: true,
  };
  const served = run(booted as never);
  try {
    assert.equal((served.server as { requestTimeout?: number }).requestTimeout, (60 + 255 + 30) * 1000);
  } finally {
    await served.shutdown("test");
  }
});

test("a hire still being recorded carries what the desk says about its chain, and a hire past that keeps its own notice", () => {
  const rows: Record<string, TaskRow> = {
    opening: { id: "a", parent: null, quote_id: "q", state: "opening", notice: null } as TaskRow,
    working: { id: "b", parent: null, quote_id: "q", state: "working", notice: "The agent is waiting for funds from the desk." } as TaskRow,
  };
  let said: string | null = null;
  const sources = { config: { publicUrl: "https://desk.test" }, store: { quotes: { get: () => ({ terms: "{}" }) }, tasks: { get: () => undefined } }, chainNotice: () => said } as never;
  assert.equal(taskView(rows.opening!, sources).notice, null);
  said = "This development desk's fork of Robinhood Chain has gone stale.";
  assert.equal(taskView(rows.opening!, sources).notice, said);
  assert.equal(taskView(rows.working!, sources).notice, "The agent is waiting for funds from the desk.");
});

test("a job's view carries the bond and reviewer fee its terms set, and a run's view has no review", () => {
  const review = { workerBond: "1000000", reviewerFee: "50000", reviewer: "0x00000000000000000000000000000000000000a1" };
  const sources = { config: { publicUrl: "https://desk.test" }, store: { quotes: { get: () => ({ terms: JSON.stringify({ review }) }) }, tasks: { get: () => undefined } }, chainNotice: () => null } as never;
  const job = { id: "a", parent: null, quote_id: "q", product: "job", state: "delivered", notice: null } as TaskRow;
  assert.deepEqual(taskView(job, sources).review, { workerBond: "1000000", reviewerFee: "50000" });
  assert.equal("review" in taskView({ ...job, product: "run" }, sources), false);
});
