import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { closeSync, existsSync, linkSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, readSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import os, { tmpdir } from "node:os";
import { syncBuiltinESMExports } from "node:module";
import { basename, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { Hex } from "viem";
import { CallsError } from "@shippedcalls/sdk";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { operatorAuth, signOperator } from "../src/access.ts";
import { REATTEST_AFTER, staleEvidence } from "../src/agents.ts";
import { backupSchedule, tidy } from "../src/backup.ts";
import { submitHash } from "../src/catalog.ts";
import { USDG } from "../src/chain.ts";
import { logger } from "../src/log.ts";
import { opsMain } from "../src/operator.ts";
import { policyOf } from "../src/policy.ts";
import { restore } from "../src/seal.ts";
import { catalogMessage } from "../src/signing.ts";
import { toBundle } from "../src/skills/check.ts";
import { deskWorld, until, type DeskWorld } from "./desk-world.ts";
import { spellings } from "./spellings.ts";

let d: DeskWorld;
let poolId: string;

before(async () => {
  d = await deskWorld();
  poolId = await d.addAgent("pool");
});
after(() => d.stop());

const get = async (path: string, headers?: Record<string, string>) => d.request(path, { headers: headers ?? (await d.opsHeaders("GET", path)) });
const post = async (path: string, body: unknown) => {
  const text = JSON.stringify(body);
  return d.request(path, { method: "POST", headers: { "content-type": "application/json", ...(await d.opsHeaders("POST", path, text)) }, body: text });
};

async function paidRun() {
  const buyer = await d.client(10_000_000n);
  const q = await d.quote({ product: "run", client: buyer.address, docsUrl: "https://docs.example.com/start", brief: "Sign up and make a first paid call using only the public docs." });
  const res = await d.payer(buyer)(`http://desk.test/v1/quotes/${q.quoteId}/pay`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ signature: await d.sign(buyer, q) }) });
  const { task } = (await res.json()) as { task: { id: string } };
  await until(() => d.store.tasks.get(task.id)!.state === "working", "the run to start");
  return { buyer, taskId: task.id };
}

test("operator routes need a fresh signature from an operator wallet, used once", async () => {
  assert.equal((await d.request("/v1/ops/tasks")).status, 401);
  const stranger = privateKeyToAccount(generatePrivateKey());
  assert.equal((await d.request("/v1/ops/tasks", { headers: await d.opsHeaders("GET", "/v1/ops/tasks", "", stranger) })).status, 403);
  const headers = await d.opsHeaders("GET", "/v1/ops/tasks");
  assert.equal((await get("/v1/ops/tasks", headers)).status, 200);
  const replay = await get("/v1/ops/tasks", headers);
  assert.equal(replay.status, 401);
  assert.equal(((await replay.json()) as { error: string }).error, "replayed");
  for (const signature of spellings(headers["x-wallet-signature"] as Hex)) assert.ok([400, 401].includes((await get("/v1/ops/tasks", { ...headers, "x-wallet-signature": signature })).status), `taken again with the signature spelled ${signature}`);
  const stale = await signOperator(d.operator, { desk: d.config.publicUrl, method: "GET", path: "/v1/ops/tasks", now: Math.floor(Date.now() / 1000) - 300 });
  assert.equal((await get("/v1/ops/tasks", stale)).status, 401);
  const elsewhere = await signOperator(d.operator, { desk: "https://staging.example", method: "GET", path: "/v1/ops/tasks" });
  assert.equal((await get("/v1/ops/tasks", elsewhere)).status, 401, "a signature for another desk does not work here");
  const forOther = await d.opsHeaders("GET", "/v1/ops/agents");
  assert.equal((await get("/v1/ops/funding", forOther)).status, 401, "a signature covers one path");

  const body = JSON.stringify({ reason: "testing" });
  const signed = await d.opsHeaders("POST", "/v1/ops/agents/1/retire", body);
  const tampered = await d.request("/v1/ops/agents/1/retire", { method: "POST", headers: { "content-type": "application/json", ...signed }, body: JSON.stringify({ reason: "something else" }) });
  assert.equal(tampered.status, 401, "the body is covered by the signature");
  assert.equal(d.store.agents.get("1")!.status !== "retired", true);

  const restarted = operatorAuth({ db: d.store.db, reads: d.w.reads, operators: d.config.operators, desk: d.config.publicUrl });
  await assert.rejects(restarted.check({ method: "GET", path: "/v1/ops/tasks", body: "", headers: new Headers(headers) }), { code: "replayed" }, "used nonces survive a restart");
  assert.equal((await d.request("/v1/ops/funding")).status, 401, "funding needs are behind operator auth");
  assert.equal((await d.request("/metrics")).status, 401, "so are metrics");
});

test("an operator lists and inspects tasks, refunds a held payment and reads the accounts", async () => {
  const { buyer, taskId } = await paidRun();
  const list = (await (await get("/v1/ops/tasks?state=working")).json()) as { tasks: { id: string }[] };
  assert.ok(list.tasks.some((t) => t.id === taskId));
  const one = (await (await get(`/v1/ops/tasks/${taskId}`)).json()) as { events: { to_state: string }[]; payments: { state: string; payer: string }[]; terms: { product: string } };
  assert.deepEqual(one.events.map((e) => e.to_state), ["paying", "opening", "working"]);
  assert.equal(one.payments[0]!.state, "held");
  assert.equal(one.payments[0]!.payer, buyer.address);

  const before = await d.balance(buyer.address);
  const refunded = await post(`/v1/ops/tasks/${taskId}/refund`, { reason: "The client asked to cancel." });
  assert.equal(refunded.status, 200);
  await until(() => d.till.forTask(taskId)[0]!.state === "refunded", "the refund");
  assert.equal((await d.balance(buyer.address)) - before, 2_000_000n);
  const twice = await post(`/v1/ops/tasks/${taskId}/refund`, { reason: "Again." });
  assert.equal(twice.status, 409, "money that left the till is not refunded twice");

  const accounts = (await (await get(`/v1/ops/accounts?task=${taskId}`)).json()) as { till: { payments: { state: string; n: number }[] }; tasks: { taskId: string; price: string; lines: { item: string; amount: string }[] }[] };
  assert.ok(accounts.till.payments.some((p) => p.state === "refunded"));
  assert.equal(accounts.tasks[0]!.price, "2");
  assert.deepEqual(accounts.tasks[0]!.lines.map((l) => [l.item, l.amount]), [["taken", "2"], ["refunded", "2"]]);
  const metrics = await (await get("/metrics")).text();
  assert.match(metrics, /^shipped_agents_http_requests_total\{/m);
  assert.match(metrics, /^shipped_agents_tasks\{product="run",state="working"\} \d+$/m);
});

test("the task listing pages through tasks created in the same second without skipping any", async () => {
  const { quoteId } = await d.quote({ product: "run", client: d.w.accounts.clientA.address, docsUrl: "https://docs.example.com/start", brief: "Sign up and make a first paid call using only the public docs." });
  const task = (id: string, parent: string | null) => d.store.tasks.add({ id, product: "run", quote_id: parent ? crypto.randomUUID() : quoteId, engagement_id: null, agent_id: parent ? "909" : "908", client: d.w.accounts.clientA.address, job_id: null, payment_key: null, signature: null, parent, brief: null, state: "working" });
  const parent = crypto.randomUUID();
  task(parent, null);
  const ids = [0, 1, 2].map(() => crypto.randomUUID());
  for (const id of ids) task(id, parent);
  d.store.db.prepare("update tasks set created_at = 1000 where agent_id = '909'").run();
  const page = async (query: string) => (await (await get(`/v1/ops/tasks?agent=909&limit=2${query}`)).json()) as { tasks: { id: string }[]; next: string | null };
  const first = await page("");
  assert.equal(first.tasks.length, 2);
  assert.match(first.next!, /^1000:[0-9a-f-]{36}$/);
  const second = await page(`&before=${first.next}`);
  assert.deepEqual([...first.tasks, ...second.tasks].map((t) => t.id).sort(), [...ids].sort());
  assert.equal(second.next, null);
  assert.equal((await get("/v1/ops/tasks?before=1000")).status, 400, "a cursor is the next value a page gave");
});

test("failing a working run refunds it, and a refunded task is not retried", async () => {
  const { buyer, taskId } = await paidRun();
  const before = await d.balance(buyer.address);
  const failed = await post(`/v1/ops/tasks/${taskId}/fail`, { reason: "The product's docs are down." });
  assert.equal(failed.status, 200);
  assert.equal(((await failed.json()) as { task: { state: string } }).task.state, "failed");
  await until(() => d.till.forTask(taskId)[0]!.state === "refunded", "the refund");
  assert.equal((await d.balance(buyer.address)) - before, 2_000_000n);
  assert.equal((await post(`/v1/ops/tasks/${taskId}/retry`, {})).status, 409, "a refunded task is not retried");
});

test("a failed task's engagement ends, and an end that did not go through is tried again on the next pass", async () => {
  const { taskId } = await paidRun();
  const end = d.w.deskWrites.endEngagement;
  d.w.deskWrites.endEngagement = async () => Promise.reject(new Error("the RPC is down"));
  assert.equal((await post(`/v1/ops/tasks/${taskId}/fail`, { reason: "The product's docs are down." })).status, 200);
  assert.equal(d.store.tasks.get(taskId)!.engagement_ended_at, null);
  d.w.deskWrites.endEngagement = end;
  await d.desk.tick();
  assert.ok(d.store.tasks.get(taskId)!.engagement_ended_at, "the next pass ends it");
  const engagement = await d.w.reader.engagement(BigInt(d.store.tasks.get(taskId)!.engagement_id!));
  assert.ok(engagement.end <= (await d.w.reads.getBlock()).timestamp, "ended on chain");
});

test("a job that fails while opening stays failed: retry refuses it and opens nothing", async () => {
  await d.mint(d.store.agents.get(poolId)!.wallet as `0x${string}`, 10_000_000n);
  let opened = 0;
  d.jobs.set(poolId, {
    open: async () => {
      opened++;
      throw new CallsError("The registry refused the deadline.", "InvalidDeadline");
    },
  });
  const buyer = await d.client(20_000_000n);
  const reviewer = await d.client();
  const q = await d.quote({ product: "job", client: buyer.address, title: "Market scan", brief: "Find the five largest x402 sellers on Base and list them with sources.", amount: "10", deadline: Math.floor(Date.now() / 1000) + 7 * 86_400, reviewer: reviewer.address });
  const accepted = await d.post(`/v1/quotes/${q.quoteId}/accept`, { signature: await d.sign(buyer, q) });
  assert.equal(((await accepted.json()) as { error: string }).error, "not_opened");
  const task = d.store.tasks.forQuote(q.quoteId)!;
  assert.equal(d.store.tasks.get(task.id)!.failed_from, "opening");
  const retried = await post(`/v1/ops/tasks/${task.id}/retry`, {});
  assert.equal(retried.status, 409);
  assert.match(((await retried.json()) as { detail: string }).detail, /failed while opening.*final/);
  assert.equal(d.store.tasks.get(task.id)!.state, "failed");
  assert.equal(opened, 1, "nothing is opened again");
  d.jobs.delete(poolId);
});

test("a call that fails with no reason while opening a job is tried twice more, then fails saying what it may be", async () => {
  await d.mint(d.store.agents.get(poolId)!.wallet as `0x${string}`, 10_000_000n);
  let opened = 0;
  // What the SDK makes of an RPC that answers the registry call with an error, and of a refusal it cannot name.
  d.jobs.set(poolId, {
    open: async () => {
      opened++;
      throw new CallsError("The contract refused this.", "reverted");
    },
  });
  const buyer = await d.client(20_000_000n);
  const reviewer = await d.client();
  const q = await d.quote({ product: "job", client: buyer.address, title: "Market scan", brief: "Find the five largest x402 sellers on Base and list them with sources.", amount: "10", deadline: Math.floor(Date.now() / 1000) + 7 * 86_400, reviewer: reviewer.address });
  const accepted = await d.post(`/v1/quotes/${q.quoteId}/accept`, { signature: await d.sign(buyer, q) });
  assert.equal(accepted.status, 202, "the job is still being opened");
  const task = d.store.tasks.forQuote(q.quoteId)!;
  assert.ok(d.store.tasks.get(task.id)!.engagement_id, "the engagement is recorded");

  d.store.tasks.update(task.id, { next_at: 0 });
  await d.desk.tick();
  assert.equal(d.store.tasks.get(task.id)!.state, "opening", "tried again");
  d.store.tasks.update(task.id, { next_at: 0 });
  await d.desk.tick();
  const failed = d.store.tasks.get(task.id)!;
  assert.equal(failed.state, "failed", "three tries, not the eight a network fault gets");
  assert.equal(failed.error, "The job could not be opened: the call failed 3 times without a reason. Nothing was funded. Ask for a new quote.");
  assert.equal(opened, 3);
  d.jobs.delete(poolId);
});

test("a job is never opened within two minutes of its fund-by time, so a retry cannot leave its client a job it cannot fund", async () => {
  await d.mint(d.store.agents.get(poolId)!.wallet as `0x${string}`, 10_000_000n);
  let opened = 0;
  d.jobs.set(poolId, {
    open: async () => {
      opened++;
      if (opened === 1) throw new CallsError("The contract refused this.", "reverted");
      return { id: "901", tx: { hash: `0x${"9".repeat(64)}` } };
    },
  });
  const buyer = await d.client(20_000_000n);
  const reviewer = await d.client();
  const q = await d.quote({ product: "job", client: buyer.address, title: "Market scan", brief: "Find the five largest x402 sellers on Base and list them with sources.", amount: "10", deadline: Math.floor(Date.now() / 1000) + 7 * 86_400, reviewer: reviewer.address });
  assert.equal((await d.post(`/v1/quotes/${q.quoteId}/accept`, { signature: await d.sign(buyer, q) })).status, 202);
  const task = d.store.tasks.forQuote(q.quoteId)!;
  // The retry comes due with the fund-by time a minute away, as it does after a few backoffs on the shortest job.
  const terms = JSON.parse(d.store.quotes.get(q.quoteId)!.terms) as { review: { fundBy: number } };
  terms.review.fundBy = Math.floor(Date.now() / 1000) + 60;
  d.store.db.prepare("update quotes set terms = ? where id = ?").run(JSON.stringify(terms), q.quoteId);
  d.store.tasks.update(task.id, { next_at: 0 });
  await d.desk.tick();
  const failed = d.store.tasks.get(task.id)!;
  assert.equal(failed.state, "failed");
  assert.equal(failed.job_id, null, "no job was opened");
  assert.equal(failed.error, "The job could not be opened in time for you to fund it. Nothing was funded. Ask for a new quote.");
  assert.equal(opened, 1, "the retry stopped before opening");
  assert.equal(d.store.tasks.lapsed(buyer.address), 0, "no strike against the client");
  d.jobs.delete(poolId);
});

test("retiring an agent ends its seat and its finished engagements, and expires its quotes", async () => {
  const seatId = await d.addAgent("seat");
  const buyer = await d.client(10_000_000n);
  const q = await d.quote({ product: "seat", client: buyer.address, brief: "Answer our partner inbox and keep notes on every thread." });
  const res = await d.payer(buyer)(`http://desk.test/v1/quotes/${q.quoteId}/pay`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ signature: await d.sign(buyer, q) }) });
  const { task } = (await res.json()) as { task: { id: string } };
  await until(() => d.store.tasks.get(task.id)!.state === "working", "the seat to start");
  const other = await d.client();
  const open = await d.quote({ product: "run", client: other.address, docsUrl: "https://docs.example.com", brief: "Sign up from the docs and make one paid call." });
  assert.equal(d.store.quotes.get(open.quoteId)!.agent_id, poolId);

  const now = () => BigInt(Math.floor(Date.now() / 1000));
  assert.ok(await d.w.reader.isEngaged(BigInt(seatId), buyer.address, now()));
  const retired = (await (await post(`/v1/ops/agents/${seatId}/retire`, { reason: "Hardware swap." })).json()) as { ended: string[]; inFlight: string[] };
  assert.equal(d.store.agents.get(seatId)!.status, "retired");
  assert.equal(d.store.tasks.get(task.id)!.state, "ended");
  assert.ok(retired.ended.includes(d.store.tasks.get(task.id)!.engagement_id!));
  await d.later(2);
  assert.equal(await d.w.reader.isEngaged(BigInt(seatId), buyer.address, now() + 2n), false, "the engagement ended on chain");
  const again = await d.post("/v1/quotes", { product: "seat", client: other.address, brief: "Answer our partner inbox and keep notes on every thread." });
  assert.equal(again.status, 503, "a retired seat is not offered");
});

test("an operator lists agents with their balances, re-attests one and reads funding needs", async () => {
  const agents = (await (await get("/v1/ops/agents")).json()) as { agents: { agentId: string; kind: string; eth: string }[] };
  assert.ok(agents.agents.some((a) => a.agentId === poolId && a.kind === "pool" && Number(a.eth) > 0));
  const attested = await post(`/v1/ops/agents/${poolId}/attest`, {});
  assert.equal(attested.status, 200);
  assert.match(((await attested.json()) as { evidenceHash: string }).evidenceHash, /^0x[0-9a-f]{64}$/);
  assert.equal((await post("/v1/ops/agents/999999/attest", {})).status, 404);
  assert.deepEqual(await (await get("/v1/ops/funding")).json(), { needs: [] });
});

test("OTC requires an operator, a manual board and a matching action", async t => {
  const path = "/v1/ops/otc";
  assert.equal((await d.request(path, { method: "POST", body: "{}" })).status, 401);
  assert.equal((await post(path, { action: "status" })).status, 404);
  const dir = mkdtempSync(join(tmpdir(), "ops-otc-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "request.json");
  const opts = { env: { SA_OPERATOR_KEY: d.operatorKey }, fetcher: async () => assert.fail("unexpected request"), err: () => {} };
  writeFileSync(file, JSON.stringify({ action: "revoke", send: true }));
  assert.equal(await opsMain(["otc", "status", file], opts), 2);
  writeFileSync(file, JSON.stringify({ action: "status", send: true }));
  assert.equal(await opsMain(["otc", "status", file], opts), 2);
  writeFileSync(file, JSON.stringify({ action: "status" }));
  const cli = ["otc", "status", file];
  assert.equal(await opsMain(cli, opts), 1);
  const origin = "https://desk.test";
  const urls: string[] = [];
  assert.equal(await opsMain(cli, {
    env: { ...opts.env, SHIPPED_AGENTS_PUBLIC_URL: origin, SHIPPED_AGENTS_URL: origin },
    fetcher: async (url, init) => {
      urls.push(String(url));
      assert.equal(init?.redirect, "error");
      if (init?.method === "POST") {
        assert.equal(init.body, '{"action":"status"}');
        assert.ok(new Headers(init.headers).has("x-wallet-signature"));
        return Response.json({ paid: false });
      }
      return Response.json({ publicUrl: origin });
    },
    out: () => {},
  }), 0);
  assert.deepEqual(urls, [origin + "/v1/config", origin + path]);
});

test("the ops CLI signs its requests from SA_OPERATOR_KEY and never prints the key", async () => {
  const printed: string[] = [];
  const out = (t: string) => printed.push(t);
  const env = (key: string) => ({ SA_OPERATOR_KEY: key, SHIPPED_AGENTS_URL: "http://desk.test" });
  assert.equal(await opsMain(["tasks", "--state", "working", "--limit", "5"], { env: env(d.operatorKey), fetcher: d.fetcher(), out, err: out }), 0);
  assert.ok(Array.isArray(JSON.parse(printed.at(-1)!).tasks));
  assert.equal(await opsMain(["agents"], { env: env(d.operatorKey), fetcher: d.fetcher(), out, err: out }), 0);
  assert.equal(await opsMain(["metrics"], { env: env(d.operatorKey), fetcher: d.fetcher(), out, err: out }), 0);
  assert.match(printed.at(-1)!, /shipped_agents_/);

  const stranger = generatePrivateKey();
  assert.equal(await opsMain(["tasks"], { env: env(stranger), fetcher: d.fetcher(), out, err: out }), 1, "a key that is not an operator's is refused by the desk");
  assert.equal(await opsMain([], { env: {}, out, err: out }), 2);
  assert.equal(await opsMain(["fail", "some-task"], { env: env(d.operatorKey), out, err: out }), 2, "fail needs a reason");
  assert.equal(await opsMain(["tasks"], { env: env("0x1234"), out, err: out }), 2);
  const all = printed.join("\n");
  for (const key of [d.operatorKey, stranger]) assert.ok(!all.includes(key.slice(2)), "a key never reaches the output");
});

/** Takes a backup through the route, reading the stream as `ops backup` does. */
const backup = async () => {
  const res = await d.request("/v1/ops/backup", { method: "POST", headers: await d.opsHeaders("POST", "/v1/ops/backup") });
  assert.equal(res.status, 200, await res.clone().text());
  assert.equal(res.headers.get("content-type"), "application/octet-stream");
  return Buffer.from(await res.arrayBuffer());
};
const count = (db: DatabaseSync, sql: string) => (db.prepare(sql).get() as { n: number }).n;

test("the ops CLI prints a refusal as the desk's sentence and its code, as for approving a reviewed submission", async () => {
  const owner = privateKeyToAccount(generatePrivateKey());
  const id = "ops-closes";
  const file = (path: string, content: string) => ({ path, kind: "file" as const, executable: false, bytes: Buffer.from(content) });
  const bundle = toBundle([
    file("SKILL.md", `---\nname: ${id}\ndescription: Daily closes for the brief.\n---\n\n# ${id}\n\nCall the API at ${id}.example.com.\n`),
    file("shipped.json", JSON.stringify({ schema: 2, name: id, version: "1.0.0", hosts: [`${id}.example.com`], spend: [], payees: [], publisher: owner.address })),
  ]);
  const product = { id, name: id, description: `${id} sells daily closes agents can read while they work.`, site: `https://${id}.example.com`, owner: owner.address, payees: [] };
  const at = Math.floor(Date.now() / 1000);
  const queued = await d.catalog.submit({ product, bundle, at, signature: await owner.signMessage({ message: catalogMessage(id, d.config.publicUrl, at, submitHash(product, bundle)) }) });
  const printed: string[] = [];
  const run = () => opsMain(["approve", queued.id], { env: { SA_OPERATOR_KEY: d.operatorKey, SHIPPED_AGENTS_URL: "http://desk.test" }, fetcher: d.fetcher(), out: (t) => printed.push(t), err: (t) => printed.push(t) });
  assert.equal(await run(), 0);
  assert.equal(await run(), 1);
  assert.equal(printed.at(-1), "This submission is approved. (not_pending)");
});

test("the ops CLI says the desk could not be reached only when no answer came, and shows what it answered otherwise", async () => {
  const printed: string[] = [];
  const run = (argv: string[], fetcher: typeof fetch) => opsMain(argv, { env: { SA_OPERATOR_KEY: d.operatorKey, SHIPPED_AGENTS_URL: "http://desk.test" }, fetcher, out: (t) => printed.push(t), err: (t) => printed.push(t) });
  const proxy = new Response("<html>Bad gateway</html>", { status: 502, headers: { "content-type": "text/html" } });
  assert.equal(await run(["tasks"], async () => { throw new TypeError("fetch failed"); }), 1);
  assert.equal(printed.at(-1), "The desk at http://desk.test could not be reached: fetch failed");
  assert.equal(await run(["tasks"], async () => proxy.clone()), 1);
  assert.equal(printed.at(-1), "The desk at http://desk.test answered 502 for /v1/config without its public URL, which an operator request is signed for.");
  const desk = d.fetcher();
  assert.equal(await run(["tasks"], async (url, init) => (String(url).endsWith("/v1/config") ? desk(url, init) : proxy.clone())), 1);
  assert.equal(printed.at(-1), "The desk at http://desk.test answered 502, not in JSON: <html>Bad gateway</html>");
  const dir = mkdtempSync(join(tmpdir(), "sa-ops-restore-"));
  try {
    const missing = join(dir, "desk.sealed");
    assert.equal(await run(["restore", missing], desk), 1);
    assert.ok(printed.at(-1)!.startsWith(`${missing} could not be read: ENOENT`), printed.at(-1));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a backup is a sealed archive of the data directory with a consistent copy of the store, and it restores", async () => {
  const sealed = await backup();
  assert.ok(!sealed.includes(Buffer.from("SQLite format 3")), "the store is not in it as plain SQLite");
  assert.deepEqual(readdirSync(d.dataDir).filter((f) => f.startsWith(".backup")), [], "the staging folder is gone");
  const dir = join(mkdtempSync(join(tmpdir(), "sa-ops-restore-")), "data");
  try {
    const { files } = await restore([sealed], dir, d.enclave.sealer);
    assert.ok(files.includes("desk.sqlite"));
    assert.ok(!files.some((f) => /-wal$|-shm$|\.lock$/.test(f)));
    const copy = new DatabaseSync(join(dir, "desk.sqlite"));
    assert.equal(count(copy, "select count(*) as n from tasks"), count(d.store.db, "select count(*) as n from tasks"));
    copy.close();
  } finally {
    rmSync(join(dir, ".."), { recursive: true, force: true });
  }
});

test("the desk keeps working while a backup is taken, and the archive holds the store and the ledgers as they were when it started", async () => {
  // Enough pages that the store is copied in several steps.
  d.store.db.exec("create table if not exists ballast (pad text)");
  const pad = d.store.db.prepare("insert into ballast values (?)");
  for (let i = 0; i < 2_000; i++) pad.run("x".repeat(1_000));
  const book = d.books(poolId);
  const entry = (n: number) => ({ kind: "float" as const, agentId: poolId, scope: "treasury", client: null, mark: null, product: null, skill: null, purpose: `float ${n}`, chainId: 31337, asset: USDG, amount: 1n, to: d.w.accounts.agent.address });
  book.authorize(policyOf([], []), d.w.accounts.agent.address, entry(1));
  const before = book.entries().length;
  let finished = false;
  let during = false;
  const taking = backup().finally(() => (finished = true));
  setImmediate(() => {
    during = !finished;
    book.authorize(policyOf([], []), d.w.accounts.agent.address, entry(2));
    d.store.db.prepare("insert into ballast values ('written during the backup')").run();
  });
  const sealed = await taking;
  assert.equal(during, true, "the desk ran other work before the backup finished");
  const dir = join(mkdtempSync(join(tmpdir(), "sa-ops-restore-")), "data");
  try {
    await restore([sealed], dir, d.enclave.sealer);
    const copy = new DatabaseSync(join(dir, "desk.sqlite"));
    assert.equal(count(copy, "select count(*) as n from ballast where pad = 'written during the backup'"), 0);
    copy.close();
    assert.equal(readFileSync(join(dir, "ledgers", `${poolId}.jsonl`), "utf8").trim().split("\n").length, before, "the ledger stops where the store does");
  } finally {
    rmSync(join(dir, ".."), { recursive: true, force: true });
    d.store.db.exec("drop table ballast");
  }
});

test("a start removes the temporary files a crash left beside sealed files, and nothing else", () => {
  const dir = mkdtempSync(join(tmpdir(), "sa-tidy-"));
  const put = (path: string, text = "x") => {
    mkdirSync(join(dir, path, ".."), { recursive: true });
    writeFileSync(join(dir, path), text);
  };
  put("secrets/7/crm/TOKEN.sealed", "live secret");
  linkSync(join(dir, "secrets/7/crm/TOKEN.sealed"), join(dir, "secrets/7/crm/TOKEN.sealed.0a1b2c3d4e5f.tmp"));
  put("record/commit.sealed.00112233aabb.tmp");
  put("dev-seal.key.abcdefabcdef.tmp");
  put("seats/7/skills/notes/SKILL.md.sealed.ffeeddccbbaa.tmp");
  const kept = ["catalog/acme/v1/acme/data.0a1b2c3d4e5f.tmp", "seats/7/skills/notes/draft.tmp", "notes.sealed.tmp", "secrets/7/crm/OLD.sealed.0A1B2C3D4E5F.tmp", "backups/desk.sealed.part"];
  for (const path of kept) put(path);
  const lines: { msg: string; files?: number }[] = [];
  tidy(dir, logger({ write: (line) => void lines.push(JSON.parse(line)) }));
  const left = (readdirSync(dir, { recursive: true, withFileTypes: true }) as { name: string; parentPath: string; isFile: () => boolean }[]).filter((e) => e.isFile()).map((e) => join(e.parentPath, e.name).slice(dir.length + 1)).sort();
  assert.deepEqual(left, [...kept, "secrets/7/crm/TOKEN.sealed"].sort());
  assert.equal(readFileSync(join(dir, "secrets/7/crm/TOKEN.sealed"), "utf8"), "live secret", "a spare name of the live file is unlinked, never overwritten");
  assert.deepEqual(lines.map((l) => [l.msg, l.files]), [["tidy: removed temporary files a crash left", 4]]);
  rmSync(dir, { recursive: true, force: true });
});

test("a crash-left copy that is the only name of a secret's old value is shredded, not only unlinked", () => {
  const dir = mkdtempSync(join(tmpdir(), "sa-tidy-"));
  mkdirSync(join(dir, "secrets", "7", "crm"), { recursive: true });
  const spare = join(dir, "secrets", "7", "crm", "TOKEN.sealed.0a1b2c3d4e5f.tmp");
  writeFileSync(spare, "old sealed value");
  const fd = openSync(spare, "r");
  try {
    tidy(dir, logger({ write: () => {} }));
    assert.equal(existsSync(spare), false);
    const after = Buffer.alloc(16);
    readSync(fd, after, 0, 16, 0);
    assert.notEqual(after.toString(), "old sealed value", "the bytes were overwritten before the name went");
  } finally {
    closeSync(fd);
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the start's cleanup stays in the data folder: a link to a folder outside it is not followed", () => {
  const dir = mkdtempSync(join(tmpdir(), "sa-tidy-"));
  const outside = mkdtempSync(join(tmpdir(), "sa-outside-"));
  writeFileSync(join(outside, "notes.sealed.0a1b2c3d4e5f.tmp"), "someone else's");
  symlinkSync(outside, join(dir, "linked"));
  tidy(dir, logger({ write: () => {} }));
  assert.deepEqual(readdirSync(outside), ["notes.sealed.0a1b2c3d4e5f.tmp"]);
  rmSync(dir, { recursive: true, force: true });
  rmSync(outside, { recursive: true, force: true });
});

test("a restore whose move a restart cut short is finished at the next start, without the alert events it held", () => {
  const dir = mkdtempSync(join(tmpdir(), "sa-tidy-"));
  mkdirSync(join(dir, ".restore"));
  const db = new DatabaseSync(join(dir, ".restore", "desk.sqlite"));
  db.exec("create table alert_events (id integer primary key autoincrement, body text not null)");
  db.prepare("insert into alert_events (body) values (?)").run("{}");
  db.close();
  writeFileSync(join(dir, ".restore", ".complete"), "");
  const lines: { msg: string; events?: number; codes?: number }[] = [];
  tidy(dir, logger({ write: (line) => void lines.push(JSON.parse(line)) }));
  const moved = new DatabaseSync(join(dir, "desk.sqlite"));
  assert.equal((moved.prepare("select count(*) as n from alert_events").get() as { n: number }).n, 0);
  moved.close();
  // The codes were ended in the staged store before it was marked complete, so finishing the move leaves them be.
  assert.deepEqual(lines.map((l) => [l.msg, l.events ?? l.codes]), [["restore: finished moving the restored backup into place", undefined], ["restore: dropped the alert events the backup held", 1]]);
  rmSync(dir, { recursive: true, force: true });
});

test("scheduled backups are whole sealed archives kept in their folder, the newest three, and never inside the next one", async () => {
  let clock = Math.floor(Date.now() / 1000);
  const dir = join(d.dataDir, "backups");
  const kept: string[] = [];
  const schedule = backupSchedule({ dataDir: d.dataDir, dir, every: 3_600, sealer: d.enclave.sealer, log: logger({ write: (line) => void kept.push(JSON.parse(line).msg) }), now: () => clock });
  const first = await schedule.due();
  assert.ok(first && existsSync(first), "the first is taken at once");
  assert.equal(await schedule.due(), null, "the next is not due within the hour");
  for (let i = 0; i < 3; i++) {
    clock += 3_601;
    assert.ok(await schedule.due());
  }
  const names = readdirSync(dir).sort();
  assert.equal(names.length, 3, "the newest three are kept");
  assert.ok(!names.includes(basename(first)), "the oldest is removed");
  assert.equal(kept.filter((m) => m === "backup: scheduled backup kept").length, 4);
  assert.equal(schedule.newest(), Math.floor(statSync(join(dir, names.at(-1)!)).mtimeMs / 1000));

  const target = join(mkdtempSync(join(tmpdir(), "sa-scheduled-")), "data");
  try {
    const { files } = await restore([readFileSync(join(dir, names.at(-1)!))], target, d.enclave.sealer);
    assert.ok(files.includes("desk.sqlite"));
    assert.deepEqual(files.filter((f) => f.startsWith("backups/")), [], "a backup never holds the ones before it");
  } finally {
    rmSync(join(target, ".."), { recursive: true, force: true });
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a backup does not need the temporary directory, which the container caps at 64 MB", async (t) => {
  t.mock.method(os, "tmpdir", () => join(d.dataDir, "no-such-dir"));
  syncBuiltinESMExports();
  try {
    assert.ok((await backup()).length > 0);
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  }
});

test("seat and usage views for the operator, and a desk without wallet rotation says so", async () => {
  const seats = await get("/v1/ops/seats");
  assert.equal(seats.status, 200);
  assert.ok(Array.isArray(((await seats.json()) as { seats: unknown[] }).seats));
  const usage = (await (await get("/v1/ops/usage")).json()) as { products: Record<string, { tasks: number; model: string }>; tasks: { taskId: string; model: string }[] };
  assert.ok(usage.products.run!.tasks >= 1);
  assert.ok(usage.tasks.every((t) => /^\d+$/.test(t.model)));
  const rotate = await post(`/v1/ops/agents/${poolId}/rotate`, { reason: "Key hygiene." });
  assert.equal(rotate.status, 503, "a desk without rotation says so");
  assert.equal((await post("/v1/ops/seats/999/end", { reason: "No such seat." })).status, 404);
});

test("an operator reads what needs a person, as the last alerts pass found it", async () => {
  for (let i = 0; i < 4; i++) d.alerts.loop("pool", new Error("The registry's binding for agent 3 is not the one computed."));
  await d.alerts.pass();
  const { alerts, checkedAt } = (await (await get("/v1/ops/alerts")).json()) as { alerts: { kind: string; key: string; detail: string }[]; checkedAt: number };
  assert.ok(checkedAt > 0);
  assert.deepEqual(alerts.map((a) => [a.kind, a.key]), [["loop_failing", "loop:pool"]]);
  assert.match(alerts[0]!.detail, /The pool loop failed 4 passes in a row: The registry's binding/);
  assert.ok(d.lines.some((l) => l.includes('"level":"warn"') && l.includes('"msg":"alert: loop_failing"')));
  d.alerts.loop("pool");
  await d.alerts.pass();
  assert.deepEqual(((await (await get("/v1/ops/alerts")).json()) as { alerts: unknown[] }).alerts, []);
});

test("evidence is renewed when it is old or names code other than what the CVM runs", () => {
  const now = 1_900_000_000;
  const doc = (createdAt: number, composeHash = "0xaa") => JSON.stringify({ createdAt, composeHash });
  assert.equal(staleEvidence(doc(now - 60), "0xAA", now), false);
  assert.equal(staleEvidence(doc(now - REATTEST_AFTER - 1), "0xaa", now), true);
  assert.equal(staleEvidence(doc(now - 60, "0xbb"), "0xaa", now), true, "an upgraded CVM attests its agents again");
});

test("the ops CLI ends seats, lifts a mail pause, writes a sealed backup to a file and refuses a restore on a running desk", async () => {
  const printed: string[] = [];
  const out = (t: string) => printed.push(t);
  const env = { SA_OPERATOR_KEY: d.operatorKey, SHIPPED_AGENTS_URL: "http://desk.test" };
  const seen: Request[] = [];
  assert.equal(await opsMain(["end-seat", "999", "The", "client", "asked", "to", "stop.", "--now"], { env, fetcher: d.fetcher(undefined, seen), out, err: out }), 1, "the desk answers that nobody holds seat 999");
  const sent = seen.find((r) => r.url.endsWith("/v1/ops/seats/999/end"))!;
  assert.deepEqual(await sent.json(), { reason: "The client asked to stop.", grace: false });
  assert.equal(await opsMain(["end-seat", "999"], { env, out, err: out }), 2, "a seat is ended with a reason");
  assert.equal(await opsMain(["resume-mail", "999"], { env, out, err: out }), 2, "a pause is lifted with a reason");
  assert.equal(await opsMain(["resume-mail", "999", "Reviewed", "the", "bounces."], { env, fetcher: d.fetcher(undefined, seen), out, err: out }), 1, "nobody holds seat 999");
  assert.deepEqual(await seen.find((r) => r.url.endsWith("/v1/ops/seats/999/mail/resume"))!.json(), { reason: "Reviewed the bounces." });
  const dir = mkdtempSync(join(tmpdir(), "sa-seats-cli-"));
  try {
    const file = join(dir, "desk.sealed");
    assert.equal(await opsMain(["backup", "--out", file], { env, fetcher: d.fetcher(), out, err: out }), 0);
    assert.match(printed.at(-1)!, /Wrote a sealed backup of \d+ bytes/);
    assert.equal(statSync(file).mode & 0o777, 0o600);
    assert.equal(await opsMain(["backup"], { env, out, err: out }), 2, "a backup needs --out");

    const cut = join(dir, "cut.sealed");
    const short: typeof fetch = async (input, init) => {
      const res = await d.fetcher()(input, init);
      if (!String(input).endsWith("/v1/ops/backup")) return res;
      const whole = Buffer.from(await res.arrayBuffer());
      return new Response(whole.subarray(0, whole.length - 100), { status: 200, headers: res.headers });
    };
    assert.equal(await opsMain(["backup", "--out", cut], { env, fetcher: short, out, err: out }), 1);
    assert.match(printed.at(-1)!, /did not arrive whole, so nothing was kept/);
    assert.deepEqual(readdirSync(dir), ["desk.sealed"], "a backup cut short leaves no file");
    assert.equal(await opsMain(["restore", file], { env, fetcher: d.fetcher(), out, err: out }), 1, "a running desk never restores over its own data");
    assert.match(printed.at(-1)!, /not_empty/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
