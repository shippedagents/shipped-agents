import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { connect, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, before } from "node:test";
import { createAdaptorServer } from "@hono/node-server";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { createPublicClient, http } from "viem";
import { mountA2a } from "../src/a2a.ts";
import { gasFee, JOB_GAS, openGas } from "../src/agents.ts";
import { DEEDS, USDG } from "../src/chain.ts";
import { DEFAULT_LIMITS } from "../src/config.ts";
import { OPENING_HOLD } from "../src/desk.ts";
import { deskHiring } from "../src/hiring.ts";
import { acceptProxied, addressOf, clientIp, ipKey, limiter, proxyHeader, proxyList, seconds } from "../src/limits.ts";
import { mountMcp } from "../src/mcp.ts";
import { LAPSE_RULE, type Outcome } from "../src/store.ts";
import { deskWorld, until, type DeskWorld } from "./desk-world.ts";

// One chain per file: the send queue keeps each account's nonces for the life of the process.
let d: DeskWorld;
let poolId: string;
before(async () => {
  d = await deskWorld({ env: { SA_LIMITS: JSON.stringify({ ip: { burst: 40, perMinute: 0.1 }, quoteIp: { burst: 3, perMinute: 0.1 }, quoteClient: { burst: 4, perMinute: 0.1 }, openQuotes: 2 }) } });
  const hiring = deskHiring({ config: d.config, store: d.store, desk: d.desk, payments: d.till.forTask });
  mountMcp(d.app, { hiring, verify: async () => ({ ok: true }), publicUrl: d.config.publicUrl });
  mountA2a(d.app, { hiring, publicUrl: d.config.publicUrl });
  poolId = await d.addAgent("pool");
  // One bond for a 10 USDG job, and a Shipped jobs client that opens every job it is asked to.
  await d.mint(d.store.agents.get(poolId)!.wallet as `0x${string}`, 1_000_000n);
  let jobs = 0;
  d.jobs.set(poolId, { open: async () => ({ id: String(500 + ++jobs), tx: { hash: `0x${String(jobs).padStart(64, "0")}` } }) });
});
after(() => d.stop());

const db = () => new DatabaseSync(join(mkdtempSync(join(tmpdir(), "sa-limits-")), "l.sqlite"));
const run = (client: string) => ({ product: "run", client, docsUrl: "https://docs.example.com", brief: "Sign up from the docs and make one paid call." });
// A week away, so the jobs these tests accept leave each other time to start.
const job = (client: string, reviewer: string) => ({ product: "job", client, title: "Market scan", brief: "Find the five largest x402 sellers on Base and list them with sources.", amount: "10", deadline: Math.floor(Date.now() / 1000) + 7 * 86_400, reviewer });
const errorOf = async (res: Response) => ((await res.json()) as { error: string }).error;

/** A PROXY protocol v2 header as haproxy's send-proxy-v2 writes it: `source`, a destination, then any TLVs. */
function proxyV2(source: number[], tlvs = Buffer.alloc(0)) {
  const v6 = source.length === 16;
  const body = Buffer.concat([Buffer.from([...source, ...(v6 ? [...Array(15).fill(0), 1] : [10, 0, 0, 1]), 0xc3, 0x50, 0x1f, 0x90]), tlvs]);
  return Buffer.concat([Buffer.from("\r\n\r\n\0\r\nQUIT\n", "latin1"), Buffer.from([0x21, v6 ? 0x21 : 0x11, body.length >> 8, body.length & 0xff]), body]);
}

async function listening(server: Server) {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return (server.address() as AddressInfo).port;
}

/** Writes each part a moment after the last over one connection, and returns all that comes back before it closes. */
async function exchange(port: number, ...parts: (Buffer | string)[]) {
  const socket = connect(port, "127.0.0.1");
  const chunks: Buffer[] = [];
  socket.on("data", (chunk: Buffer) => chunks.push(chunk));
  socket.on("error", () => {});
  const closed = new Promise((resolve) => socket.on("close", resolve));
  await new Promise((resolve) => socket.once("connect", resolve));
  for (const part of parts) {
    socket.write(part);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  await closed;
  return Buffer.concat(chunks).toString();
}

const get = (path: string, close = true) => `GET ${path} HTTP/1.1\r\nHost: desk.test\r\n${close ? "Connection: close\r\n" : ""}\r\n`;
const post = (path: string, body: string, type = "text/plain") => `POST ${path} HTTP/1.1\r\nHost: desk.test\r\nContent-Type: ${type}\r\nContent-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`;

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

test("the largest bundle fits a full quote bucket and an oversized first request spends nothing", () => {
  const file = new DatabaseSync(":memory:");
  let at = 0;
  const limits = limiter(file, () => at);
  const bucket = DEFAULT_LIMITS.quoteIp;
  const key = "quote-ip:1";
  assert.equal(limits.take(key, { ...bucket, burst: 5 }, 6).ok, false);
  assert.equal(limits.take(key, bucket, 25).ok, true);
  assert.deepEqual(limits.take(key, bucket, 25), { ok: false, retryAfter: 3_000 });
  at += 3_000;
  assert.equal(limits.take(key, bucket, 25).ok, true);
  file.close();
});

test("the client address comes from the socket unless a trusted proxy forwarded it", () => {
  const header = "x-forwarded-for";
  const untrusted = new Headers({ [header]: "1.1.1.1" });
  assert.equal(clientIp("203.0.113.7", untrusted, { proxies: null, header }), "203.0.113.7", "no trusted proxy: the header is ignored");
  const proxies = proxyList(["10.0.0.0/8", "fd00::/8"]);
  assert.equal(clientIp("203.0.113.7", untrusted, { proxies, header }), "203.0.113.7", "a direct caller cannot claim an address");
  assert.equal(clientIp("10.1.2.3", new Headers({ [header]: "1.1.1.1, 198.51.100.4" }), { proxies, header }), "198.51.100.4", "the hop the proxy saw, not what the client wrote");
  assert.equal(clientIp("10.1.2.3", new Headers({ [header]: "198.51.100.4, 10.9.9.9" }), { proxies, header }), "198.51.100.4", "trusted hops are skipped");
  assert.equal(clientIp("::ffff:10.1.2.3", new Headers({ [header]: "198.51.100.4:5123" }), { proxies, header }), "198.51.100.4");
  assert.equal(clientIp("10.1.2.3", new Headers({ [header]: "not-an-ip" }), { proxies, header }), "10.1.2.3");
  assert.equal(clientIp("10.1.2.3", new Headers({ "x-real-ip": "198.51.100.9" }), { proxies, header: "x-real-ip" }), "198.51.100.9");
  assert.equal(clientIp("10.1.2.3", new Headers({ [header]: "1.1.1.1" }), { proxies, header: null }), "10.1.2.3", "behind a PROXY protocol proxy no header is read");
  assert.equal(ipKey("2001:db8:1:2:3:4:5:6"), "2001:db8:1:2::/64");
  assert.equal(ipKey("2001:db8::1"), "2001:db8:0:0::/64");
  assert.equal(ipKey("198.51.100.4"), "198.51.100.4");
});

test("a PROXY protocol v2 header names the client, and nothing else passes for one", () => {
  assert.deepEqual(proxyHeader(proxyV2([203, 0, 113, 9])), { length: 28, client: "203.0.113.9" });
  assert.deepEqual(proxyHeader(Buffer.concat([proxyV2([203, 0, 113, 9]), Buffer.from(get("/"))])), { length: 28, client: "203.0.113.9" }, "the request after it is left alone");
  assert.deepEqual(proxyHeader(proxyV2([203, 0, 113, 9], Buffer.from([0x01, 0x00, 0x02, 0x68, 0x32]))), { length: 33, client: "203.0.113.9" }, "TLVs are part of the header");
  const v6 = proxyHeader(proxyV2([0x20, 0x01, 0x0d, 0xb8, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 7]));
  assert.deepEqual(v6, { length: 52, client: "2001:db8:0:0:0:0:0:7" });
  assert.equal(ipKey((v6 as { client: string }).client), "2001:db8:0:0::/64");
  assert.deepEqual(proxyHeader(proxyV2([...Array(10).fill(0), 0xff, 0xff, 198, 51, 100, 4])), { length: 52, client: "198.51.100.4" }, "an IPv4 client in IPv6 form is keyed as IPv4");
  assert.deepEqual(proxyHeader(Buffer.from("\r\n\r\n\0\r\nQUIT\n\x20\x00\x00\x00", "latin1")), { length: 16, client: null }, "the proxy's own connection");
  assert.equal(proxyHeader(proxyV2([203, 0, 113, 9]).subarray(0, 9)), "short");
  assert.equal(proxyHeader(proxyV2([203, 0, 113, 9]).subarray(0, 20)), "short");
  assert.equal(proxyHeader(Buffer.from("PROXY TCP4 203.0.113.9 10.0.0.1 50000 8080\r\n")), "bad", "version 1 is not read");
  assert.equal(proxyHeader(Buffer.from(get("/"))), "bad");
  const v1 = proxyV2([203, 0, 113, 9]);
  v1[12] = 0x11;
  assert.equal(proxyHeader(v1), "bad");
  assert.equal(seconds(1), "1 second");
  assert.equal(seconds(600), "600 seconds");
});

test("a trusted proxy's connections are served as the client its PROXY header names, and must open with one", async () => {
  const echo = () =>
    createServer(async (req, res) => {
      let body = "";
      for await (const chunk of req) body += chunk;
      res.writeHead(200, { "content-type": "text/plain" }).end(`[${addressOf(req.socket)} ${req.url} ${body}]`);
    });
  const behind = echo();
  acceptProxied(behind, proxyList(["127.0.0.1"]), 300);
  const proxied = await listening(behind);
  const header = proxyV2([203, 0, 113, 9]);
  assert.match(await exchange(proxied, Buffer.concat([header, Buffer.from(get("/one"))])), /\[203\.0\.113\.9 \/one \]/, "header and request in one write");
  assert.match(await exchange(proxied, header.subarray(0, 10), header.subarray(10), get("/two")), /\[203\.0\.113\.9 \/two \]/, "header in pieces, the request after it");
  const both = await exchange(proxied, header, get("/a", false) + post("/b", "hello"));
  assert.deepEqual(both.match(/\[[^\]]*\]/g), ["[203.0.113.9 /a ]", "[203.0.113.9 /b hello]"], "every request on the connection, bodies whole");
  assert.equal(await exchange(proxied, get("/plain")), "", "without a header the connection is closed unanswered");
  assert.equal(await exchange(proxied), "", "and when none comes in time");

  const direct = echo();
  acceptProxied(direct, proxyList(["10.0.0.0/8"]));
  const port = await listening(direct);
  assert.match(await exchange(port, get("/plain")), /\[127\.0\.0\.1 \/plain \]/, "other addresses connect as they are");
  const claimed = await exchange(port, header, get("/claim"));
  assert.doesNotMatch(claimed, /203\.0\.113\.9/, "and cannot name a client");
  assert.match(claimed, /^HTTP\/1\.1 400/);
  behind.close();
  direct.close();
});

test("behind one proxy, each client it names spends its own quote budget", async () => {
  const server = createAdaptorServer({ fetch: d.app.fetch });
  acceptProxied(server, proxyList(["127.0.0.1"]));
  const port = await listening(server as Server);
  const quote = async (client: number[]) => {
    const raw = await exchange(port, proxyV2(client), post("/v1/quotes", JSON.stringify(run((await d.client()).address)), "application/json"));
    return Number(/^HTTP\/1\.1 (\d{3})/.exec(raw)?.[1]);
  };
  for (let i = 0; i < 3; i++) assert.equal(await quote([192, 0, 2, 1]), 201);
  assert.equal(await quote([192, 0, 2, 1]), 429, "one client spends its own budget");
  assert.equal(await quote([192, 0, 2, 2]), 201, "and the next client behind the same proxy still has all of its own");
  server.close();
});

test("quotes are limited per address and in how many one address holds for a wallet, and a wallet that leaves delivered jobs unreviewed gets no new work", async () => {
  const a = await d.client();
  const b = await d.client();
  assert.equal((await d.post("/v1/quotes", run(a.address), {}, "198.51.100.1")).status, 201);
  assert.equal((await d.post("/v1/quotes", run(a.address), {}, "198.51.100.1")).status, 201);
  const full = await d.post("/v1/quotes", run(a.address), {}, "198.51.100.1");
  assert.equal(full.status, 429);
  assert.equal(((await full.json()) as { error: string }).error, "too_many_open_quotes");
  const throttled = await d.post("/v1/quotes", run(b.address), {}, "198.51.100.1");
  assert.equal(throttled.status, 429);
  assert.equal(((await throttled.json()) as { error: string }).error, "rate_limited");
  assert.ok(Number(throttled.headers.get("retry-after")) > 0);
  assert.equal((await d.post("/v1/quotes", run(b.address), {}, "198.51.100.2")).status, 201, "another address has its own bucket");
  assert.equal((await d.request("/health", {}, "198.51.100.1")).status, 200, "health is never limited");

  const named = await d.client();
  for (let i = 0; i < 5; i++) assert.equal((await d.post("/v1/quotes", run(named.address), {}, `198.51.100.${20 + i}`)).status, 201, "quotes asked for in a wallet's name are not the wallet's");
  for (let i = 0; i < 2; i++) assert.equal((await d.post("/v1/quotes", run(named.address), {}, "198.51.100.25")).status, 201);
  assert.equal(await errorOf(await d.post("/v1/quotes", run(named.address), {}, "198.51.100.25")), "too_many_open_quotes", "the address that holds them is refused");
  assert.equal((await d.post("/v1/quotes", run(named.address), {}, "198.51.100.30")).status, 201, "and the wallet still gets quotes from its own");

  const silent = await d.client();
  const reviewer = await d.client();
  for (let i = 0; i < 2; i++) {
    const q = await d.quote({ product: "job", client: silent.address, title: "Market scan", brief: "Find the five largest x402 sellers on Base and list them with sources.", amount: "10", deadline: Math.floor(Date.now() / 1000) + 7200, reviewer: reviewer.address }, `198.51.100.${40 + i}`);
    const id = crypto.randomUUID();
    d.store.tasks.add({ id, product: "job", quote_id: q.quoteId, engagement_id: "1", agent_id: "1", client: silent.address, job_id: String(100 + i), payment_key: null, signature: null, parent: null, brief: null, state: "working" });
    d.store.tasks.update(id, { state: "delivered", report: "{}" });
    d.store.tasks.update(id, { state: "refunded", outcome: "silence" });
  }
  const refused = await d.post("/v1/quotes", run(silent.address), {}, "198.51.100.50");
  assert.equal(refused.status, 403);
  assert.equal(((await refused.json()) as { error: string }).error, "not_taking_work");
});

/** A wallet whose two delivered jobs ended in `outcome`, reviewed by a wallet of its own or by Shipped's council. */
async function endedTwice(outcome: Outcome, reviewer: "wallet" | "council", ip: number) {
  const client = await d.client();
  const named = reviewer === "council" ? "council" : (await d.client()).address;
  for (let i = 0; i < 2; i++) {
    const q = await d.quote(job(client.address, named), `198.51.100.${ip + i}`);
    const id = crypto.randomUUID();
    d.store.tasks.add({ id, product: "job", quote_id: q.quoteId, engagement_id: "1", agent_id: "1", client: client.address, job_id: String(300 + ip + i), payment_key: null, signature: null, parent: null, brief: null, state: "working" });
    d.store.tasks.update(id, { state: "delivered", report: "{}" });
    d.store.tasks.update(id, { state: "refunded", outcome });
  }
  return d.post("/v1/quotes", run(client.address), {}, `198.51.100.${ip + 2}`);
}

test("rejections by a reviewer wallet the client named count toward its limit", async () => {
  const refused = await endedTwice("rejected", "wallet", 110);
  assert.equal(refused.status, 403);
  assert.equal(((await refused.json()) as { detail: string }).detail, `This wallet has 2 jobs that count against it, and the desk takes no new work from a wallet with 2 such jobs. ${LAPSE_RULE} The count does not lift with time. Nothing was charged.`);
});

test("rejections by Shipped's council never count against the client", async () => {
  assert.equal((await endedTwice("rejected", "council", 120)).status, 201, "the client did not make the council's ruling");
});

test("rulings an appeal panel overturned do not count against the client", async () => {
  assert.equal((await endedTwice("overturned", "wallet", 130)).status, 201);
});

test("rulings that a job cannot be judged do not count against the client", async () => {
  assert.equal((await endedTwice("invalid", "wallet", 140)).status, 201);
});

test("a silence under Shipped's council never counts against the client", async () => {
  assert.equal((await endedTwice("silence", "council", 150)).status, 201);
});

test("a job the agent gave up never counts against the client", async () => {
  assert.equal((await endedTwice("conceded", "wallet", 155)).status, 201);
});

const agentWallet = () => d.store.agents.get(poolId)!.wallet as `0x${string}`;
const setEth = (wei: bigint) => fetch(d.w.url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "anvil_setBalance", params: [agentWallet(), `0x${wei.toString(16)}`] }) });

test("an agent takes a job only with the gas for everything the job can need of it: opening, the bond, the evidence and a concession", async () => {
  const client = await d.client(20_000_000n);
  const q = await d.quote(job(client.address, (await d.client()).address), "198.51.100.160");
  // Enough for one opening and nothing after it, at one gwei.
  await setEth(500_000n * 1_000_000_000n);
  try {
    const refused = await d.post(`/v1/quotes/${q.quoteId}/accept`, { signature: await d.sign(client, q) }, {}, "198.51.100.160");
    assert.equal(refused.status, 503);
    assert.equal(await errorOf(refused), "agent_unavailable");
    assert.equal(d.store.tasks.forQuote(q.quoteId), undefined, "nothing recorded");
  } finally {
    await setEth(10n ** 18n);
  }
});

test("the gas an agent holds for opening a job is reckoned from what the job holds on chain, which leaves a private brief off", async () => {
  assert.ok(openGas(1_950) >= (1_779_782n * 5n) / 4n, "the longest brief measured on a fork, with the quarter a send adds");
  assert.ok(openGas(266) < 700_000n, "and a short one reserves little more than it takes");
  const fee = await gasFee(createPublicClient({ transport: http(d.w.url) }));
  // Enough for a job whose title and milestone take 800 bytes, far short of what a 1,500-character brief would take.
  await setEth((JOB_GAS + openGas(800)) * fee);
  try {
    const client = await d.client(20_000_000n);
    const reviewer = (await d.client()).address;
    const long = await d.quote({ ...job(client.address, reviewer), brief: "List the five largest x402 sellers on Base with sources. ".repeat(26).slice(0, 1_500) }, "198.51.100.163");
    const taken = await d.post(`/v1/quotes/${long.quoteId}/accept`, { signature: await d.sign(client, long) }, {}, "198.51.100.163");
    assert.ok(taken.status < 300, `the job opens with its engagement line, not its 1,500-character brief: ${await taken.clone().text()}`);
    const task = d.store.tasks.forQuote(long.quoteId)!;
    await until(() => d.store.tasks.get(task.id)!.state === "awaiting_funds", "the job to open");
    d.store.tasks.move(task.id, "awaiting_funds", "refunded", { outcome: "conceded" });
  } finally {
    await setEth(10n ** 18n);
  }
});

test("a job's bond is held to the desk's bond rule at accept, never to the agent's purchase caps", async () => {
  const book = d.books(BigInt(poolId));
  const { policy } = d;
  const agent = agentWallet();
  const shop = "0x000000000000000000000000000000000000dEaD";
  // A whole day of purchases at the caps, which a bond used to share.
  const spent = [];
  for (let i = 0; i < 10; i++) spent.push(book.authorize(policy, agent, { kind: "payment", agentId: poolId, scope: `task:cap-${i}`, client: null, mark: "earned", product: null, skill: null, purpose: "A day of purchases", chainId: d.config.chainId, asset: USDG, amount: 5_000_000n, to: shop }).seq);
  try {
    const client = await d.client(40_000_000n);
    const reviewer = (await d.client()).address;
    const q = await d.quote(job(client.address, reviewer), "198.51.100.161");
    const taken = await d.post(`/v1/quotes/${q.quoteId}/accept`, { signature: await d.sign(client, q) }, {}, "198.51.100.161");
    assert.ok(taken.status < 300, await taken.clone().text());
    const task = d.store.tasks.forQuote(q.quoteId)!;
    await until(() => d.store.tasks.get(task.id)!.state === "awaiting_funds", "the job to open");
    d.store.tasks.move(task.id, "awaiting_funds", "refunded", { outcome: "conceded" });

    // A quote made while the desk quoted larger jobs or bonds than it does now.
    const over = await d.quote(job(client.address, reviewer), "198.51.100.165");
    const terms = JSON.parse(d.store.quotes.get(over.quoteId)!.terms) as { review: Record<string, unknown> };
    terms.review.workerBond = "2000000";
    d.store.db.prepare("update quotes set terms = ? where id = ?").run(JSON.stringify(terms), over.quoteId);
    const refused = await d.post(`/v1/quotes/${over.quoteId}/accept`, { signature: await d.sign(client, over) }, {}, "198.51.100.165");
    assert.equal(refused.status, 503);
    assert.equal(refused.headers.get("retry-after"), null, "asking again changes nothing");
    assert.equal(((await refused.json()) as { detail: string }).detail, "The agent cannot post this job's 2 USDG bond under the desk's settings now: A bond of 2 USDG is over the 1 USDG bond on the largest job this desk quotes. Nothing was recorded. Ask for a new quote.");
    assert.equal(d.store.tasks.forQuote(over.quoteId), undefined, "nothing was recorded");
  } finally {
    for (const seq of spent) book.fail(seq, "A stand-in for a day of purchases.");
  }
});

test("quotes and accepts count bonds locked in the last day and those promised to accepted jobs, and a full day says when room opens", async () => {
  const book = d.books(BigInt(poolId));
  const { policy } = d;
  const agent = agentWallet();
  const posted = [];
  for (let i = 0; i < 49; i++) posted.push(book.authorize(policy, agent, { kind: "bond", agentId: poolId, scope: `task:day-${i}`, client: null, mark: null, product: null, skill: null, purpose: "Worker bond on the job", chainId: d.config.chainId, asset: USDG, amount: 1_000_000n, to: DEEDS }).seq);
  const prepare = async (ip: string) => {
    const client = await d.client(20_000_000n);
    const q = await d.quote(job(client.address, (await d.client()).address), ip);
    return async () => ({ q, answer: await d.post(`/v1/quotes/${q.quoteId}/accept`, { signature: await d.sign(client, q) }, {}, ip) });
  };
  const close = async (quoteId: string) => {
    const task = d.store.tasks.forQuote(quoteId)!;
    await until(() => d.store.tasks.get(task.id)!.state === "awaiting_funds", "the job to open");
    d.store.tasks.move(task.id, "awaiting_funds", "refunded", { outcome: "conceded" });
  };
  try {
    const first = await prepare("198.51.100.171");
    const second = await prepare("198.51.100.172");
    const waiting = await first();
    assert.ok(waiting.answer.status < 300, await waiting.answer.clone().text());
    const blocked = await d.post("/v1/quotes", job((await d.client()).address, (await d.client()).address), {}, "198.51.100.174");
    assert.equal(blocked.status, 503);
    assert.ok(Number(blocked.headers.get("retry-after")) > 86_000);
    assert.match(((await blocked.json()) as { detail: string }).detail, /Nothing was signed. Ask again after/);
    const refused = await second();
    assert.equal(refused.answer.status, 503);
    assert.match(((await refused.answer.json()) as { detail: string }).detail, /^The agent has taken on all the bonds it may lock in a day: 50 USDG of 50 USDG, and this job's bond is 1 USDG\. Nothing was recorded\. Ask again after \d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ\.$/, "the job accepted and not funded yet holds its bond's room");
    assert.ok(Number(refused.answer.headers.get("retry-after")) > 86_000, "room opens a day after the first bond");
    assert.equal(d.store.tasks.forQuote(refused.q.quoteId), undefined, "nothing was recorded");
    await close(waiting.q.quoteId);
    const next = await prepare("198.51.100.173");
    const after = await next();
    assert.ok(after.answer.status < 300, `a closed job frees its promised bond: ${await after.answer.clone().text()}`);
    await close(after.q.quoteId);
  } finally {
    for (const seq of posted) book.fail(seq, "A stand-in for a day of bonds.");
  }
});

test("a quote signed under terms that lock the bond at opening opens that way, with the bond in the agent's ledger", async () => {
  const opened: { bondAfterFunding?: boolean; silenceReturnsBond?: boolean }[] = [];
  const prior = d.jobs.get(poolId)!;
  d.jobs.set(poolId, { ...prior, open: async (input: never) => (opened.push(input), { id: "777", tx: { hash: `0x${"7e".repeat(32)}` } }) });
  try {
    const client = await d.client(20_000_000n);
    const q = await d.quote(job(client.address, (await d.client()).address), "198.51.100.162");
    const terms = JSON.parse(d.store.quotes.get(q.quoteId)!.terms) as { review: Record<string, unknown> };
    delete terms.review.bondAfterFunding;
    delete terms.review.silenceSplitBps;
    delete terms.review.fundBy;
    d.store.db.prepare("update quotes set terms = ? where id = ?").run(JSON.stringify(terms), q.quoteId);
    const accepted = await d.post(`/v1/quotes/${q.quoteId}/accept`, { signature: await d.sign(client, q) }, {}, "198.51.100.162");
    assert.ok(accepted.status < 300, await accepted.clone().text());
    const task = d.store.tasks.forQuote(q.quoteId)!;
    await until(() => d.store.tasks.get(task.id)!.state === "awaiting_funds", "the job to open");
    assert.deepEqual([opened[0]!.bondAfterFunding, opened[0]!.silenceReturnsBond], [false, false], "nothing a client already signed is changed");
    assert.deepEqual(d.books(BigInt(poolId)).payments((e) => e.scope === `task:${task.id}`).map((e) => [e.kind, e.status, e.tx]), [["bond", "settled", `0x${"7e".repeat(32)}`]]);
  } finally {
    d.jobs.set(poolId, prior);
  }
});

test("a wallet's own limit counts the quotes it takes up, and two accepts at the same moment cannot share one funded job's bond", async () => {
  const reviewer = await d.client();
  const quote = async (client: { address: string }, ip: string) => d.quote(job(client.address, reviewer.address), ip);
  const accept = async (client: Parameters<DeskWorld["sign"]>[0], q: Awaited<ReturnType<DeskWorld["quote"]>>, ip: string) => d.post(`/v1/quotes/${q.quoteId}/accept`, { signature: await d.sign(client, q) }, {}, ip);

  const [x, y] = [await d.client(10_000_000n), await d.client(10_000_000n)];
  const [qx, qy] = [await quote(x, "198.51.100.60"), await quote(y, "198.51.100.61")];
  const both = await Promise.all([accept(x, qx, "198.51.100.60"), accept(y, qy, "198.51.100.61")]);
  assert.deepEqual(both.map((r) => r.status < 300), [true, true], "a job accepted and not funded reserves none of the float");
  const taken = [qx, qy].map((q) => d.store.tasks.forQuote(q.quoteId)!);
  for (const t of taken) await until(() => d.store.tasks.get(t.id)!.state === "awaiting_funds", "the job to open");

  // Once the worker sees a job's price in, its bond has a claim on the float until it is posted.
  d.store.tasks.update(taken[0]!.id, { funded_at: Math.floor(Date.now() / 1000) });
  const third = await d.client(10_000_000n);
  const later = await accept(third, await quote(third, "198.51.100.66"), "198.51.100.66");
  assert.equal(await errorOf(later), "agent_unavailable", "a funded job still waiting for its bond keeps its claim on the float");
  for (const t of taken) d.store.tasks.move(t.id, "awaiting_funds", "refunded", { outcome: "conceded" });

  // The bond of every job still waiting for its funds stays the agent's to post: enough float for the jobs below.
  await d.mint(d.store.agents.get(poolId)!.wallet as `0x${string}`, 10_000_000n);
  const wallet = await d.client(50_000_000n);
  for (let i = 0; i < 4; i++) {
    const res = await accept(wallet, await quote(wallet, `198.51.100.${70 + i}`), `198.51.100.${70 + i}`);
    assert.ok(res.status < 300, await res.clone().text());
    const { task } = (await res.json()) as { task: { id: string } };
    await until(() => d.store.tasks.get(task.id)!.state === "awaiting_funds", "the job to open");
  }
  const fifth = await quote(wallet, "198.51.100.74");
  const over = await accept(wallet, fifth, "198.51.100.74");
  assert.equal(over.status, 429);
  assert.equal(await errorOf(over), "too_many_quotes");
  assert.ok(Number(over.headers.get("retry-after")) > 0);
  assert.equal(d.store.quotes.get(fifth.quoteId)!.status, "open", "the quote is left as it was");
});

test("a wallet has to hold what its jobs still need to be funded, and jobs it left unfunded count against it", async () => {
  const reviewer = await d.client();
  const client = await d.client();
  const q = await d.quote(job(client.address, reviewer.address), "198.51.100.90");
  const signature = await d.sign(client, q);
  const broke = await d.post(`/v1/quotes/${q.quoteId}/accept`, { signature }, {}, "198.51.100.90");
  assert.equal(broke.status, 409);
  assert.match(((await broke.json()) as { detail: string }).detail, /^This wallet holds 0 USDG\. Funding this job takes 10 USDG\. Nothing was recorded/);
  assert.equal(d.store.quotes.get(q.quoteId)!.status, "open", "the quote waits for the wallet to be topped up");
  assert.equal(d.store.tasks.forQuote(q.quoteId), undefined);

  await d.mint(client.address, 15_000_000n);
  const accepted = await d.post(`/v1/quotes/${q.quoteId}/accept`, { signature }, {}, "198.51.100.90");
  assert.ok(accepted.status < 300, await accepted.clone().text());
  const first = d.store.tasks.forQuote(q.quoteId)!;
  await until(() => d.store.tasks.get(first.id)!.state === "awaiting_funds", "the job to open");
  const second = await d.quote(job(client.address, reviewer.address), "198.51.100.91");
  const short = await d.post(`/v1/quotes/${second.quoteId}/accept`, { signature: await d.sign(client, second) }, {}, "198.51.100.91");
  assert.equal(short.status, 409);
  assert.match(((await short.json()) as { detail: string }).detail, /holds 15 USDG\. Funding this job takes 10 USDG, plus 10 USDG for its jobs still waiting to be funded/);

  d.store.tasks.move(first.id, "awaiting_funds", "refunded", { outcome: "unfunded" });
  assert.equal((await d.post("/v1/quotes", run(client.address), {}, "198.51.100.92")).status, 201, "one job left unfunded is under the limit");
  const other = await d.quote(job(client.address, reviewer.address), "198.51.100.93");
  const id = crypto.randomUUID();
  d.store.tasks.add({ id, product: "job", quote_id: other.quoteId, engagement_id: "1", agent_id: poolId, client: client.address, job_id: "777", payment_key: null, signature: null, parent: null, brief: null, state: "awaiting_funds" });
  d.store.tasks.move(id, "awaiting_funds", "refunded", { outcome: "unfunded" });
  const refused = await d.post("/v1/quotes", run(client.address), {}, "198.51.100.94");
  assert.equal(refused.status, 403);
  assert.match(((await refused.json()) as { detail: string }).detail, /^This wallet has 2 jobs that count against it, and the desk takes no new work from a wallet with 2 such jobs\./);
});

test("a job whose agent stays short of what opening it takes fails and says the agent was short", async () => {
  const client = await d.client();
  const q = await d.quote(job(client.address, (await d.client()).address), "198.51.100.80");
  const id = crypto.randomUUID();
  d.store.quotes.accept(q.quoteId);
  d.store.tasks.add({ id, product: "job", quote_id: q.quoteId, engagement_id: "999", agent_id: poolId, client: client.address, job_id: null, payment_key: null, signature: null, parent: null, brief: null, state: "opening" });
  d.store.tasks.update(id, { attempts: 7 });
  const agent = d.store.agents.get(poolId)!.wallet;
  const setBalance = (wei: bigint) => fetch(d.w.url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "anvil_setBalance", params: [agent, `0x${wei.toString(16)}`] }) });
  await setBalance(0n);
  try {
    await d.desk.advance(d.store.tasks.get(id)!);
  } finally {
    await setBalance(10n ** 18n);
  }
  const task = d.store.tasks.get(id)!;
  assert.equal(task.state, "failed");
  assert.equal(task.error, "The agent did not hold enough to open the job in time. Nothing was funded. Ask for a new quote.");
});

test("an address over its limit is answered in the protocol it speaks, and its operator still gets in", async () => {
  const ip = "198.51.100.200";
  let refused: Response | undefined;
  for (let i = 0; i < 100 && !refused; i++) {
    const res = await d.request("/v1/config", {}, ip);
    if (res.status === 429) refused = res;
  }
  assert.ok(refused, "the address runs out");
  const retry = Number(refused.headers.get("retry-after"));
  assert.deepEqual(await refused.json(), { error: "rate_limited", detail: `Too many requests from this address. Try again in ${seconds(retry)}.` });
  for (const path of ["/mcp", "/a2a"]) {
    const res = await d.post(path, { jsonrpc: "2.0", id: 1, method: "tools/list" }, { accept: "application/json, text/event-stream" }, ip);
    assert.equal(res.status, 429, path);
    const wait = Number(res.headers.get("retry-after"));
    assert.ok(wait > 0, path);
    assert.deepEqual(await res.json(), { jsonrpc: "2.0", id: null, error: { code: -32029, message: `Too many requests from this address. Try again in ${seconds(wait)}.`, data: { retryAfter: wait } } }, path);
  }
  for (const path of ["/v1/ops/tasks", "/metrics"]) assert.equal((await d.request(path, { headers: await d.opsHeaders("GET", path) }, ip)).status, 200, `${path}: operator requests count apart`);
});

test("MCP and A2A spend the quote budget on quotes only, and share it with the API", async () => {
  const ip = "198.51.100.210";
  const mcp = new Client({ name: "test", version: "1" });
  await mcp.connect(new StreamableHTTPClientTransport(new URL("http://desk.test/mcp"), { fetch: (url, init) => d.fetcher(ip)(String(url), init) }));
  const a2a = async (method: string, params: unknown) => (await (await d.post("/a2a", { jsonrpc: "2.0", id: 1, method, params }, {}, ip)).json()) as { result?: any; error?: { code: number } };
  const text = (result: unknown) => (result as { content: { text: string }[] }).content[0]!.text;
  const ask = async () => ({ message: { messageId: crypto.randomUUID(), role: "ROLE_USER", parts: [{ data: run((await d.client()).address) }] } });
  try {
    for (let i = 0; i < 5; i++) {
      assert.ok((await mcp.listTools()).tools.some((t) => t.name === "quote"));
      assert.match(text(await mcp.callTool({ name: "task_status", arguments: { taskId: crypto.randomUUID() } })), /^not_found/);
      assert.equal((await a2a("GetTask", { id: crypto.randomUUID() })).error?.code, -32001, "a poll is answered, not refused");
    }
    assert.equal((await a2a("SendMessage", await ask())).result.task.status.state, "TASK_STATE_INPUT_REQUIRED", "an A2A quote spends one");
    for (let i = 0; i < 2; i++) {
      const quoted = await mcp.callTool({ name: "quote", arguments: run((await d.client()).address) });
      assert.ok(!quoted.isError, text(quoted));
    }
    const limited = await mcp.callTool({ name: "quote", arguments: run((await d.client()).address) });
    assert.equal(limited.isError, true);
    assert.match(text(limited), /^rate_limited: Too many requests from this address\. Try again in \d+ seconds\.$/);
    assert.match((await a2a("SendMessage", await ask())).result.message.parts[0].text, /^Too many requests from this address/);
    assert.equal((await d.post("/v1/quotes", run((await d.client()).address), {}, ip)).status, 429, "one budget, wherever the quotes come from");
  } finally {
    await mcp.close();
  }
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

test("the desk takes no job that the agent's funded jobs and paid runs could keep from starting by its fund-by time, and names the deadline it could take", async () => {
  const reviewer = await d.client();
  const client = await d.client(30_000_000n);
  // Float for the two bonds this test leaves waiting, so only the agent's queue can refuse.
  await d.mint(d.store.agents.get(poolId)!.wallet as `0x${string}`, 2_000_000n);
  const accept = async (q: Awaited<ReturnType<DeskWorld["quote"]>>, ip: string) => d.post(`/v1/quotes/${q.quoteId}/accept`, { signature: await d.sign(client, q) }, {}, ip);
  const soonQuote = async (ip: string) => d.quote({ ...job(client.address, reviewer.address), deadline: Math.floor(Date.now() / 1000) + 3_700 }, ip);
  const first = await d.quote(job(client.address, reviewer.address), "198.51.100.170");
  const ahead = await accept(first, "198.51.100.170");
  assert.ok(ahead.status < 300, await ahead.clone().text());
  const firstTask = d.store.tasks.forQuote(first.quoteId)!;
  await until(() => d.store.tasks.get(firstTask.id)!.state === "awaiting_funds", "the job to open");
  const short = await soonQuote("198.51.100.173");
  const unreserved = await accept(short, "198.51.100.173");
  assert.ok(unreserved.status < 300, `a job accepted and not funded keeps no other job out: ${await unreserved.clone().text()}`);
  const unreservedTask = d.store.tasks.forQuote(short.quoteId)!;
  await until(() => d.store.tasks.get(unreservedTask.id)!.state === "awaiting_funds", "the job to open");
  d.store.tasks.move(unreservedTask.id, "awaiting_funds", "refunded", { outcome: "conceded" });

  // Once it holds its price, the job reserves the agent.
  d.store.tasks.update(firstTask.id, { funded_at: Math.floor(Date.now() / 1000) });
  const due = Math.floor(Date.now() / 1000) + 3_700;
  const soon = await d.quote({ ...job(client.address, reviewer.address), deadline: due }, "198.51.100.171");
  const refused = await accept(soon, "198.51.100.171");
  assert.equal(refused.status, 503);
  const { error, detail, earliestDeadline, startBy } = (await refused.json()) as { error: string; detail: string; earliestDeadline: number; startBy: number };
  assert.equal(error, "agent_unavailable");
  const named = /^The agent has work it already took on that can last until (\S+), so it could not start this job by (\S+), the latest time it can\. Nothing was recorded\. Ask for a new quote with a deadline at (\S+) or later\.$/.exec(detail);
  assert.ok(named, detail);
  assert.equal(Date.parse(named[2]!) / 1000, due - 2_700, "the latest start is the job's fund-by time");
  assert.deepEqual([startBy, earliestDeadline], [due - 2_700, Date.parse(named[3]!) / 1000], "the same figures beside the message, for a client to offer the later deadline");
  assert.equal(d.store.tasks.forQuote(soon.quoteId), undefined, "nothing recorded");
  const later = await d.quote({ ...job(client.address, reviewer.address), deadline: Date.parse(named[3]!) / 1000 }, "198.51.100.172");
  const taken = await accept(later, "198.51.100.172");
  assert.ok(taken.status < 300, `the deadline it named is taken: ${await taken.clone().text()}`);
  const laterTask = d.store.tasks.forQuote(later.quoteId)!;
  await until(() => d.store.tasks.get(laterTask.id)!.state === "awaiting_funds", "the job to open");
  for (const id of [firstTask.id, laterTask.id]) d.store.tasks.move(id, "awaiting_funds", "refunded", { outcome: "conceded" });

  // A paid run waiting for the agent counts the same way.
  const paid = await d.quote(run(client.address), "198.51.100.175");
  const runTask = crypto.randomUUID();
  d.store.tasks.add({ id: runTask, product: "run", quote_id: paid.quoteId, engagement_id: "1", agent_id: poolId, client: client.address, job_id: null, payment_key: null, signature: null, parent: null, brief: null, state: "opening" });
  try {
    const behindRun = await accept(await soonQuote("198.51.100.174"), "198.51.100.174");
    assert.equal(behindRun.status, 503, "a short job waits behind no paid run");
  } finally {
    d.store.tasks.move(runTask, "opening", "failed", { error: "A stand-in for a paid run." });
  }
});

// Last in the file: its desk ticks run the hourly prune, which an earlier test needs to run first.
test("a paid run still opening ten minutes after its payment is failed while a funded job waits for its agent", async () => {
  const client = await d.client();
  const now = Math.floor(Date.now() / 1000);
  const jobQuote = await d.quote(job(client.address, (await d.client()).address), "198.51.100.180");
  d.store.quotes.accept(jobQuote.quoteId);
  const jobTask = crypto.randomUUID();
  d.store.tasks.add({ id: jobTask, product: "job", quote_id: jobQuote.quoteId, engagement_id: "998", agent_id: poolId, client: client.address, job_id: "77", payment_key: null, signature: null, parent: null, brief: null, state: "awaiting_funds" });
  const runQuote = await d.quote(run(client.address), "198.51.100.181");
  const runTask = crypto.randomUUID();
  d.store.tasks.add({ id: runTask, product: "run", quote_id: runQuote.quoteId, engagement_id: null, agent_id: poolId, client: client.address, job_id: null, payment_key: null, signature: null, parent: null, brief: null, state: "opening" });
  // Its next try is not due, so only the hold can move it.
  d.store.tasks.update(runTask, { attempts: 3, next_at: now + 3_600 });
  const paidAgo = (seconds: number) => d.store.db.prepare("update tasks set created_at = ? where id = ?").run(now - seconds, runTask);
  try {
    paidAgo(OPENING_HOLD + 60);
    await d.desk.tick();
    assert.equal(d.store.tasks.get(runTask)!.state, "opening", "no funded job waits, so the run keeps its tries");
    d.store.tasks.update(jobTask, { funded_at: now, job_ended_at: now });
    await d.desk.tick();
    assert.equal(d.store.tasks.get(runTask)!.state, "opening", "a funded job that has ended waits for nothing, though its payment stays on record");
    d.store.tasks.update(jobTask, { job_ended_at: null });
    paidAgo(OPENING_HOLD - 60);
    await d.desk.tick();
    assert.equal(d.store.tasks.get(runTask)!.state, "opening", "inside the hold the run keeps its tries");
    paidAgo(OPENING_HOLD + 60);
    await d.desk.tick();
    const failed = d.store.tasks.get(runTask)!;
    assert.equal(failed.state, "failed");
    assert.match(failed.error!, /^The engagement could not be recorded on Robinhood Chain within 10 minutes of your payment\./);
  } finally {
    d.store.tasks.move(jobTask, "awaiting_funds", "refunded", { outcome: "conceded" });
  }
});
