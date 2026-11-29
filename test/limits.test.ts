import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, before } from "node:test";
import { clientIp, ipKey, limiter, proxyList } from "../src/limits.ts";
import { deskWorld, type DeskWorld } from "./desk-world.ts";

// One chain per file: the send queue keeps each account's nonces for the life of the process.
let d: DeskWorld;
before(async () => {
  d = await deskWorld({ env: { SA_LIMITS: JSON.stringify({ quoteIp: { burst: 3, perMinute: 0.1 }, quoteClient: { burst: 4, perMinute: 0.1 }, openQuotes: 2 }) } });
  await d.addAgent("pool");
});
after(() => d.stop());

const db = () => new DatabaseSync(join(mkdtempSync(join(tmpdir(), "sa-limits-")), "l.sqlite"));

test("a bucket spends its burst, refills at its rate, and keeps its count across a restart", () => {
  const file = db();
  let clock = 1_000;
  const bucket = { burst: 3, perMinute: 6 };
  const limits = limiter(file, () => clock);
  for (let i = 0; i < 3; i++) assert.deepEqual(limits.take("ip:1", bucket), { ok: true });
  assert.deepEqual(limits.take("ip:1", bucket), { ok: false, retryAfter: 10 });
  assert.deepEqual(limiter(file, () => clock).take("ip:1", bucket), { ok: false, retryAfter: 10 }, "a restart does not refill it");
  clock += 10;
  assert.deepEqual(limits.take("ip:1", bucket), { ok: true });
  assert.deepEqual(limits.take("ip:2", bucket), { ok: true }, "buckets are per key");
  clock += 100_000;
  assert.equal(limits.prune(86_400), 2);
});

test("the client address comes from the socket unless a trusted proxy forwarded it", () => {
  const header = "x-forwarded-for";
  const spoofed = new Headers({ [header]: "1.1.1.1" });
  assert.equal(clientIp("203.0.113.7", spoofed, { proxies: null, header }), "203.0.113.7", "no trusted proxy: the header is ignored");
  const proxies = proxyList(["10.0.0.0/8", "fd00::/8"]);
  assert.equal(clientIp("203.0.113.7", spoofed, { proxies, header }), "203.0.113.7", "a direct caller cannot claim an address");
  assert.equal(clientIp("10.1.2.3", new Headers({ [header]: "1.1.1.1, 198.51.100.4" }), { proxies, header }), "198.51.100.4", "the hop the proxy saw, not what the client wrote");
  assert.equal(clientIp("10.1.2.3", new Headers({ [header]: "198.51.100.4, 10.9.9.9" }), { proxies, header }), "198.51.100.4", "trusted hops are skipped");
  assert.equal(clientIp("::ffff:10.1.2.3", new Headers({ [header]: "198.51.100.4:5123" }), { proxies, header }), "198.51.100.4");
  assert.equal(clientIp("10.1.2.3", new Headers({ [header]: "not-an-ip" }), { proxies, header }), "10.1.2.3");
  assert.equal(clientIp("10.1.2.3", new Headers({ "x-real-ip": "198.51.100.9" }), { proxies, header: "x-real-ip" }), "198.51.100.9");
  assert.equal(ipKey("2001:db8:1:2:3:4:5:6"), "2001:db8:1:2::/64");
  assert.equal(ipKey("2001:db8::1"), "2001:db8:0:0::/64");
  assert.equal(ipKey("198.51.100.4"), "198.51.100.4");
});

test("quotes are limited per address, per client and in how many a client holds; silence stops a wallet", async () => {
  const body = (client: string) => ({ product: "run", client, docsUrl: "https://docs.example.com", brief: "Sign up from the docs and make one paid call." });
  const a = await d.client();
  const b = await d.client();
  assert.equal((await d.post("/v1/quotes", body(a.address), {}, "198.51.100.1")).status, 201);
  assert.equal((await d.post("/v1/quotes", body(a.address), {}, "198.51.100.1")).status, 201);
  const full = await d.post("/v1/quotes", body(a.address), {}, "198.51.100.1");
  assert.equal(full.status, 429);
  assert.equal(((await full.json()) as { error: string }).error, "too_many_open_quotes");
  const throttled = await d.post("/v1/quotes", body(b.address), {}, "198.51.100.1");
  assert.equal(throttled.status, 429);
  assert.equal(((await throttled.json()) as { error: string }).error, "rate_limited");
  assert.ok(Number(throttled.headers.get("retry-after")) > 0);
  assert.equal((await d.post("/v1/quotes", body(b.address), {}, "198.51.100.2")).status, 201, "another address has its own bucket");
  assert.equal((await d.request("/health", {}, "198.51.100.1")).status, 200, "health is never limited");

  const c = await d.client();
  for (let i = 0; i < 2; i++) {
    const q = await d.quote(body(c.address), `198.51.100.${10 + i}`);
    d.store.db.prepare("update quotes set status = 'accepted' where id = ?").run(q.quoteId);
  }
  for (let i = 0; i < 2; i++) assert.equal((await d.post("/v1/quotes", body(c.address), {}, `198.51.100.${20 + i}`)).status, 201);
  const perClient = await d.post("/v1/quotes", body(c.address), {}, "198.51.100.30");
  assert.equal(((await perClient.json()) as { error: string }).error, "too_many_quotes", "the client's own bucket holds from any address");

  const silent = await d.client();
  const reviewer = await d.client();
  for (let i = 0; i < 2; i++) {
    const q = await d.quote({ product: "job", client: silent.address, title: "Market scan", brief: "Find the five largest x402 sellers on Base and list them with sources.", amount: "10", deadline: Math.floor(Date.now() / 1000) + 7200, reviewer: reviewer.address }, `198.51.100.${40 + i}`);
    const id = crypto.randomUUID();
    d.store.tasks.add({ id, product: "job", quote_id: q.quoteId, engagement_id: "1", agent_id: "1", client: silent.address, job_id: String(100 + i), payment_key: null, signature: null, parent: null, brief: null, state: "working" });
    d.store.tasks.update(id, { state: "delivered", report: "{}" });
    d.store.tasks.update(id, { state: "refunded", outcome: "silence" });
  }
  const refused = await d.post("/v1/quotes", body(silent.address), {}, "198.51.100.50");
  assert.equal(refused.status, 403);
  assert.equal(((await refused.json()) as { error: string }).error, "not_taking_work");
});

test("expired quotes nobody accepted are pruned; accepted terms stay served", async () => {
  const a = await d.client();
  const body = { product: "run", client: a.address, docsUrl: "https://docs.example.com", brief: "Sign up from the docs and make one paid call." };
  const stale = await d.quote(body);
  const used = await d.quote(body);
  d.store.db.prepare("update quotes set expires_at = expires_at - 200000").run();
  d.store.db.prepare("update quotes set status = 'accepted' where id = ?").run(used.quoteId);
  d.store.tasks.add({ id: crypto.randomUUID(), product: "run", quote_id: used.quoteId, engagement_id: null, agent_id: "1", client: a.address, job_id: null, payment_key: null, signature: null, parent: null, brief: null, state: "paying" });
  await d.desk.tick();
  assert.equal(d.store.quotes.get(stale.quoteId), undefined);
  assert.equal((await d.request(`/v1/terms/${(used as unknown as { termsHash: string }).termsHash}`)).status, 200);
});
