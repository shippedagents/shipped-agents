import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { Hono } from "hono";
import { Client, InMemoryTransport, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { createClient } from "../src/client.ts";
import { DEV_PRICES, loadConfig } from "../src/config.ts";
import { DeskError, type Desk } from "../src/desk.ts";
import { deskHiring, quoteView, remoteHiring, type Hiring } from "../src/hiring.ts";
import { createMcpServer, mountMcp, MCP_VERSION, NO_KEYS, type McpOptions, type Verify } from "../src/mcp.ts";
import { buildQuote, quoteRequest, type Quote } from "../src/quote.ts";
import type { QuoteRow, Store, TaskRow } from "../src/store.ts";
import { fakeDesk, recording, SPECIALIST_WALLET } from "./fake-desk.ts";
import { hireWorld } from "./hire-world.ts";

type Result = { content: { type: string; text: string }[]; isError?: boolean };

const config = loadConfig({ ...DEV_PRICES, SA_COUNCIL_READS_STEP_ONE: "1", SA_PUBLIC_URL: "https://desk.shippedagents.com", SA_ENGAGEMENT_REGISTRY: "0x1111111111111111111111111111111111111111" });
const client = "0x00000000000000000000000000000000000000C1";
const agentWallet = "0x00000000000000000000000000000000000000a1";

function stubDesk(): Hiring {
  const quotes = new Map<string, Quote>();
  const tasks = new Map<string, TaskRow>();
  const desk: Pick<Desk, "acceptJob"> & { quote: (input: unknown) => Quote } = {
    quote(input) {
      const parsed = quoteRequest.safeParse(input);
      if (!parsed.success) throw new DeskError(400, "bad_request", parsed.error.issues.map((i) => `${i.path.join(".") || "request"}: ${i.message}`).join("; "));
      const q = buildQuote(parsed.data, { config, provider: "0x00000000000000000000000000000000000000d1", agentId: 12n, agentWallet, now: Math.floor(Date.now() / 1000), registry: config.engagementRegistry! });
      quotes.set(q.terms.quoteId, q);
      return q;
    },
    async acceptJob(quoteId) {
      if (quoteId === "00000000-0000-4000-8000-00000000b00b") throw new Error("request to https://rpc.example/secret-key failed");
      const q = quotes.get(quoteId);
      if (!q) throw new DeskError(404, "unknown_quote", "No quote has that id.");
      const task = { id: "6f1c0b8e-1111-4111-8111-111111111111", product: "job", quote_id: quoteId, engagement_id: "5", agent_id: "12", client, job_id: "77", payment_key: null, signature: "0x01", state: "awaiting_funds", deliverable: null, report: null, error: null, created_at: 0, updated_at: 0 } as TaskRow;
      tasks.set(task.id, task);
      return task;
    },
  };
  const store = {
    quotes: { get: (id: string) => (quotes.has(id) ? ({ terms: quotes.get(id)!.document } as QuoteRow) : undefined) },
    tasks: { get: (id: string) => tasks.get(id) },
  } as unknown as Pick<Store, "quotes" | "tasks">;
  return { ...deskHiring({ config, store, desk }), quote: async (input) => quoteView(await desk.quote(input), config) };
}

async function connected(options: Partial<McpOptions> = {}) {
  const server = createMcpServer({ hiring: stubDesk(), verify: async (agentId) => ({ ok: true, agentId }), publicUrl: config.publicUrl, ...options });
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  const mcp = new Client({ name: "test", version: "1" });
  await Promise.all([server.connect(serverSide as never), mcp.connect(clientSide)]);
  return mcp;
}

const call = async (mcp: Client, name: string, args: Record<string, unknown>) => (await mcp.callTool({ name, arguments: args })) as Result;
const text = (result: Result) => result.content[0]!.text;
const body = (result: Result) => JSON.parse(text(result));

const job = { product: "job", client, title: "Weekly gas report", brief: "A one-page report on median gas for the past week.", amount: "10", deadline: Math.floor(Date.now() / 1000) + 2 * 86_400, reviewer: "council" };

test("without a client it lists the quote-and-read tools, with their inputs", async () => {
  const { tools } = await (await connected()).listTools();
  assert.deepEqual(tools.map((t) => t.name).sort(), ["accept_job", "check_skill", "quote", "task_status", "verify_agent"]);
  const quote = tools.find((t) => t.name === "quote")!;
  assert.deepEqual([...(quote.inputSchema.required ?? [])].sort(), ["brief", "client", "product"]);
  assert.ok(quote.inputSchema.properties?.docsUrl);
  const described = (name: string) => (quote.inputSchema.properties?.[name] as { description?: string }).description ?? "";
  assert.match(described("visibility"), /^Who reads the title, the brief and the report: "parties" \(the default\)[^]*"public" for anyone with the link\.[^]*Either way the desk holds them, and the public terms carry only a salted hash of what the client wrote\.$/, "where the client chooses who reads what it wrote");
  assert.match(described("brief"), /It is read by whoever visibility names\./);
  for (const t of tools) assert.doesNotMatch(t.description ?? "", /—/, `${t.name}: no em dashes in a description`);
});

test("the instructions name the enclave only when the desk runs in one", async () => {
  const enclave = (await connected()).getInstructions() ?? "";
  assert.match(enclave, /^Shipped Agents hires out AI agents that work inside an Intel TDX enclave/);
  const dev = (await connected({ runtime: "dev" })).getInstructions() ?? "";
  assert.match(dev, /^Shipped Agents hires out AI agents\. This desk runs in development mode, not in an enclave/);
  assert.doesNotMatch(dev, /inside an Intel TDX enclave/);
  assert.match(dev, /There are three products/);
  assert.doesNotMatch(dev, /attested report|real money/);
  const scripted = (await connected({ runtime: "scripted" })).getInstructions() ?? "";
  assert.match(scripted, /canned/);
  assert.match(scripted, /POST \/v1\/bundles.*caps\.allSeats.*POST \/v1\/sessions.*GET \/v1\/seats/);
  assert.doesNotMatch(scripted, /attested report|real money/);
  const unknown = (await connected({ runtime: null })).getInstructions() ?? "";
  assert.match(unknown, /^Shipped Agents hires out AI agents\. Where an agent runs is in its runtime evidence, which verify_agent checks\. There are three products/);
});

test("quotes a job and accepts it", async () => {
  const mcp = await connected();
  const quote = body(await call(mcp, "quote", job));
  assert.equal(quote.typedData.primaryType, "Engagement");
  assert.equal(quote.typedData.message.agentId, "12");
  assert.equal(quote.next.accept, `https://desk.shippedagents.com/v1/quotes/${quote.quoteId}/accept`);

  const accepted = body(await call(mcp, "accept_job", { quoteId: quote.quoteId, signature: "0x1234" }));
  assert.equal(accepted.fund.jobId, "77");
  assert.deepEqual(accepted.fund.agreement, { amount: "10000000", reviewers: ["council"], worker: agentWallet, notAfter: job.deadline, maxReviewerFee: "250000", minWorkerBond: "1000000", bondAfterFunding: true, silenceReturnsBond: true, fundBy: job.deadline - 2_700 });
  const status = body(await call(mcp, "task_status", { taskId: accepted.task.id }));
  assert.equal(status.state, "awaiting_funds");
  assert.equal(status.summary, "The job is open. It waits for the client's payment.");
});

test("a run quote points at the x402 route", async () => {
  const quote = body(await call(await connected(), "quote", { product: "run", client, docsUrl: "https://docs.example.com", brief: "Sign up and make a first paid call from the docs." }));
  assert.equal(quote.terms.payment, "x402");
  assert.equal(quote.next.pay, `https://desk.shippedagents.com/v1/quotes/${quote.quoteId}/pay`);
});

test("no tool takes a model key: a hiring tool refuses one with where to send it, and quotes nothing", async () => {
  const mcp = await connected();
  const key = `sk-ant-api03-${"k".repeat(90)}`;
  for (const args of [{ ...job, modelKey: key }, { product: "run", client, docsUrl: "https://docs.example.com", brief: "Sign up and make a first paid call from the docs.", modelKey: key }]) {
    const refused = await call(mcp, "quote", args);
    assert.equal(refused.isError, true);
    assert.equal(text(refused), `model_key_refused: ${NO_KEYS}`);
    assert.equal(text(refused).includes(key), false);
  }
  const { tools } = await mcp.listTools();
  const quote = tools.find((t) => t.name === "quote")!;
  assert.match(JSON.stringify(quote.inputSchema), /Never a key here\. On a seat renewal, null runs the next month on the desk's key/);
  const renewal = await call(mcp, "quote", { product: "seat", client, brief: "Answer our partner inbox and keep notes.", agentId: "12", modelKey: null });
  assert.doesNotMatch(text(renewal), /model_key_refused/, "null is not a key: a renewal may ask for the desk's");
  assert.equal(JSON.stringify(tools.find((t) => t.name === "task_status")!.inputSchema).includes("modelKey"), false);
});

test("desk refusals come back as tool errors, and internal errors say nothing", async () => {
  const mcp = await connected();
  const wrongField = await call(mcp, "quote", { product: "run", client, docsUrl: "https://docs.example.com", brief: "Sign up and make a first paid call.", title: "Nope" });
  assert.equal(wrongField.isError, true);
  assert.match(text(wrongField), /^bad_request: .*title/);

  const missing = await call(mcp, "task_status", { taskId: "6f1c0b8e-9999-4999-8999-999999999999" });
  assert.equal(missing.isError, true);
  assert.equal(text(missing), "not_found: No task has that id.");

  const original = console.error;
  console.error = () => {};
  try {
    const boom = await call(mcp, "accept_job", { quoteId: "00000000-0000-4000-8000-00000000b00b", signature: "0x12" });
    assert.equal(boom.isError, true);
    assert.equal(text(boom), "Something went wrong on our side.");
  } finally {
    console.error = original;
  }
});

test("check_skill checks a bundle", async () => {
  const mcp = await connected();
  const b64 = (s: string) => Buffer.from(s).toString("base64");
  const files = [
    { path: "SKILL.md", content: b64("---\nname: gas-report\ndescription: Writes a weekly gas report.\n---\n\nRead gas from https://api.example.com.\n") },
    { path: "shipped.json", content: b64(JSON.stringify({ name: "gas-report", version: "1", hosts: ["api.example.com"], spend: [], payees: [] })) },
  ];
  const ok = body(await call(mcp, "check_skill", { files }));
  assert.equal(ok.ok, true);
  assert.match(ok.hash, /^0x[0-9a-f]{64}$/);
  const bad = body(await call(mcp, "check_skill", { files: [...files, { path: "run.sh", content: b64("#!/bin/sh\n") }] }));
  assert.equal(bad.ok, false);
  assert.ok(bad.problems.some((p: { path: string }) => p.path === "run.sh"));
});

test("verify_agent passes its arguments and hides RPC URLs", async () => {
  const seen: unknown[] = [];
  const verify: Verify = async (agentId, options) => {
    seen.push([agentId, options]);
    if (agentId === "13") throw new Error("HTTP request failed. URL: https://rpc.example/secret-key");
    return { ok: true, agentId };
  };
  const mcp = await connected({ verify });
  assert.deepEqual(body(await call(mcp, "verify_agent", { agentId: "12" })), { ok: true, agentId: "12" });
  await call(mcp, "verify_agent", { agentId: "12", allowUnattested: true });
  assert.deepEqual(seen, [["12", { allowUnattested: false }], ["12", { allowUnattested: true }]]);
  const failed = await call(mcp, "verify_agent", { agentId: "13" });
  assert.equal(failed.isError, true);
  assert.match(text(failed), /^verify_failed: Verification could not run/);
  assert.doesNotMatch(text(failed), /secret-key/);
  assert.equal((await call(mcp, "verify_agent", { agentId: "twelve" })).isError, true);
});

function deskApp() {
  const desk = fakeDesk();
  const app = new Hono();
  app.all("/v1/*", (c) => desk.fetch(c.req.raw));
  app.all("/.well-known/*", () => Response.json({ registrations: [] }));
  mountMcp(app, { hiring: remoteHiring("https://desk.test", desk.fetch), verify: async () => ({ ok: true }), publicUrl: "https://desk.test" });
  return app;
}

test("a request over 4 MB is refused in JSON-RPC, and a desk refusal read in process keeps its Retry-After", async () => {
  const big = await deskApp().request("/mcp", { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: { pad: "x".repeat(4 * 1024 * 1024) } }) });
  assert.equal(big.status, 413);
  assert.deepEqual(await big.json(), { jsonrpc: "2.0", id: null, error: { code: -32600, message: "Requests are at most 4 MB." } });

  const limited = remoteHiring("https://desk.test", async () => Response.json({ error: "too_many_quotes", detail: "This wallet took up too many quotes in a short time. Nothing was charged. Try again in 90 seconds." }, { status: 429, headers: { "retry-after": "90" } }));
  await assert.rejects(limited.quote({}), (e: unknown) => e instanceof DeskError && e.status === 429 && e.code === "too_many_quotes" && e.retryAfter === 90);
});

const over = (app: Hono) => new StreamableHTTPClientTransport(new URL("http://desk.test/mcp"), { fetch: async (url, init) => app.request(String(url), init) });

test(`serves the ${MCP_VERSION} protocol over streamable HTTP at /mcp`, async () => {
  const app = deskApp();
  const mcp = new Client({ name: "test", version: "1" }, { versionNegotiation: { mode: { pin: MCP_VERSION } } });
  await mcp.connect(over(app));
  try {
    assert.equal(mcp.getNegotiatedProtocolVersion(), "2026-07-28");
    assert.equal(mcp.getServerVersion()?.name, "shipped-agents");
    const { tools } = await mcp.listTools();
    assert.ok(tools.some((t) => t.name === "read_report"), "the desk's server reads through the client");
    assert.ok(!tools.some((t) => t.name === "hire_job"), "and never signs");
    const quote = body((await mcp.callTool({ name: "quote", arguments: { ...job, client: "0x00000000000000000000000000000000000000C1" } })) as Result);
    assert.match(quote.quoteId, /^[0-9a-f-]{36}$/);
  } finally {
    await mcp.close();
  }
});

test("still serves 2025-era clients that open with initialize", async () => {
  const mcp = new Client({ name: "legacy", version: "1" });
  await mcp.connect(over(deskApp()));
  try {
    assert.equal(mcp.getNegotiatedProtocolVersion(), "2025-11-25");
    assert.ok((await mcp.listTools()).tools.some((t) => t.name === "quote"));
  } finally {
    await mcp.close();
  }
});

function signingServer(limit: string) {
  const desk = fakeDesk();
  const signer = recording(privateKeyToAccount(generatePrivateKey()));
  const shipped = createClient({ desk: "https://desk.test", wallet: signer.wallet, fetch: desk.fetch, limit, jobs: () => ({ get: async () => ({ funded: false, escrow: "0", state: "awaiting_funds" }), check: async () => ({ ok: true, problems: [] }), fund: async (id: string) => ({ id, tx: { hash: `0x${"ab".repeat(32)}` }, amount: "10000000" }) }) as never });
  return { desk, signer, mcp: connected({ client: shipped, signing: { address: signer.address, limit: BigInt(limit) * 1_000_000n }, hiring: remoteHiring("https://desk.test", desk.fetch) }) };
}

test("the hiring tools for a job or a run take an address for email updates and send it with the quote; a seat's do not", async () => {
  const { desk, mcp: pending } = signingServer("14");
  const mcp = await pending;
  const { tools } = await mcp.listTools();
  for (const name of ["quote", "hire_job", "commission_run"]) assert.match((tools.find((t) => t.name === name)!.inputSchema.properties?.notifyEmail as { description?: string }).description ?? "", /one email when the hire is done/, name);
  for (const name of ["take_seat", "take_seats"]) assert.equal(tools.find((t) => t.name === name)!.inputSchema.properties?.notifyEmail, undefined, name);
  body(await call(mcp, "hire_job", { title: "Weekly gas report", brief: "A one-page report on median gas for the past week, with sources.", amount: "10", deadline: Math.floor(Date.now() / 1000) + 86_400, reviewer: "council", notifyEmail: "ana@example.com" }));
  body(await call(mcp, "commission_run", { docsUrl: "https://docs.example.com/start", brief: "Sign up from the docs and make one paid call, noting every place you got stuck.", notifyEmail: "ana@example.com" }));
  const asked = await Promise.all(desk.requests.filter((r) => r.method === "POST" && new URL(r.url).pathname === "/v1/quotes").map(async (r) => (await r.clone().json()) as { product: string; notifyEmail?: string }));
  assert.deepEqual(asked.map((q) => [q.product, q.notifyEmail]), [["job", "ana@example.com"], ["run", "ana@example.com"]]);
});

test("the signing MCP server cannot authorize an externally billed Grok request", async () => {
  const { signer, mcp } = signingServer("14");
  const refused = await call(await mcp, "seat_message", { agentId: "7", text: "/grok bot visit play.example.com" });
  assert.equal(refused.isError, true);
  assert.match(text(refused), /outside this server's USDG limit/);
  assert.equal(signer.signed.length, 0);
});

test("with a key and a limit it hires and pays, and every signing tool names the wallet and what is left of the limit", async () => {
  const { signer, mcp: pending } = signingServer("14");
  const mcp = await pending;
  const { tools } = await mcp.listTools();
  for (const name of ["hire_job", "commission_run", "take_seat", "review_job", "seat_message", "wallet_status"]) {
    const description = tools.find((t) => t.name === name)?.description ?? "";
    assert.match(description, new RegExp(`Wallet ${signer.address}; 14 of 14 USDG left`), name);
  }
  assert.ok(!tools.some((t) => t.name === "accept_job"), "hire_job replaces the bare accept");
  for (const name of ["hire_job", "commission_run", "take_seat"]) assert.match((tools.find((t) => t.name === name)!.inputSchema.properties?.visibility as { description?: string }).description ?? "", /Either way the desk holds them, and the public terms carry only a salted hash of what the client wrote\./, name);

  const hired = body(await call(mcp, "hire_job", { title: "Weekly gas report", brief: "A one-page report on median gas for the past week, with sources.", amount: "10", deadline: Math.floor(Date.now() / 1000) + 86_400, reviewer: "council" }));
  assert.equal(hired.jobId, "77");
  assert.match(hired.spending, /4 of 14 USDG left/);

  const run = body(await call(mcp, "commission_run", { docsUrl: "https://docs.example.com/start", brief: "Sign up from the docs and make one paid call, noting every place you got stuck." }));
  assert.equal(run.price, "2");
  assert.match(run.spending, /2 of 14 USDG left/);

  const refused = await call(mcp, "take_seat", { brief: "Answer our partner inbox and keep notes on every thread." });
  assert.equal(refused.isError, true);
  assert.match(text(refused), /^over_limit: This seat costs 3 USDG and this client has 2 USDG of its 14 USDG limit left/);
  const { spending: _, ...status } = body(await call(mcp, "wallet_status", {}));
  assert.deepEqual(status, { wallet: signer.address, limit: "14", spent: "12", left: "2" });
});

test("a payment the desk could not check because the chain did not answer comes back as one to try again, with the call that resumes it, and costs nothing of the limit", async () => {
  const h = await hireWorld();
  try {
    const buyer = await h.client(10_000_000n);
    const shipped = createClient({ desk: "http://desk.test", chainId: 31337, rpc: h.w.url, wallet: buyer, fetch: h.fetcher(), limit: "14", maxWait: 1 });
    const mcp = await connected({ client: shipped, signing: { address: buyer.address, limit: 14_000_000n }, hiring: remoteHiring("http://desk.test", h.fetcher()) });
    const before = await h.balance(buyer.address);
    const run = { docsUrl: "https://docs.example.com/start", brief: "Sign up from the docs and make one paid call, noting every place you got stuck.", maxPrice: "2" };
    h.chainDown.payer = true;
    let refused: Result;
    try {
      refused = await call(mcp, "commission_run", run);
    } finally {
      h.chainDown.payer = false;
    }
    assert.equal(refused.isError, true);
    const quoteId = /To pay again, call commission_run with resumeQuoteId ([0-9a-f-]{36})\.$/.exec(text(refused))?.[1];
    assert.ok(quoteId, text(refused));
    assert.match(text(refused), /^chain_unavailable: The desk could not reach the chain to check your payment\. Nothing was charged\. Try again in a minute\. /);
    assert.doesNotMatch(text(refused), /signature|refused the payment/i);
    assert.equal(await h.balance(buyer.address), before, "nothing was paid");
    const { spending: _, ...status } = body(await call(mcp, "wallet_status", {}));
    assert.deepEqual(status, { wallet: buyer.address, limit: "14", spent: "0", left: "14" });

    const changed = await call(mcp, "commission_run", { ...run, resumeQuoteId: quoteId, minutes: 10 });
    assert.match(text(changed), /^bad_resume:/);
    assert.equal(await h.balance(buyer.address), before);
    const paid = body(await call(mcp, "commission_run", { ...run, resumeQuoteId: quoteId }));
    assert.equal(paid.quoteId, quoteId);
    assert.equal(before - (await h.balance(buyer.address)), 2_000_000n);
  } finally {
    await h.stop();
  }
});

test("your own server verifies a report on this machine without a key, and needs a read signature only to fetch a parties report", async () => {
  const desk = fakeDesk();
  const id = "7d1c0b8e-2222-4222-8222-222222222222";
  let visibility = "public";
  const signedBy: (string | null)[] = [];
  const fetcher = (async (input: string | URL | Request, init?: RequestInit) => {
    const request = new Request(input, init);
    const path = new URL(request.url).pathname;
    if (path === `/v1/tasks/${id}`) return Response.json({ id, product: "run", state: "delivered", agentId: "12", client, engagementId: "5", jobId: null, error: null, visibility, status: `https://desk.test${path}`, report: `https://desk.test${path}/report`, envelope: `https://desk.test${path}/envelope`, payment: null, fund: null, updatedAt: 0 });
    if (path === `/v1/tasks/${id}/envelope`) return new Response("{}");
    if (path === `/v1/tasks/${id}/report`) {
      signedBy.push(request.headers.get("x-wallet"));
      return new Response("not a report");
    }
    return desk.fetch(input, init);
  }) as typeof fetch;
  const mcp = await connected({ client: createClient({ desk: "https://desk.test", fetch: fetcher }), local: true });
  const { tools } = await mcp.listTools();
  assert.match(tools.find((t) => t.name === "read_report")!.description ?? "", /^Fetch a delivered task's report and verify it on this machine: /);
  assert.match(mcp.getInstructions() ?? "", /read_report fetches the report and verifies it on this machine/);

  const verified = body(await call(mcp, "read_report", { taskId: id }));
  assert.equal(verified.verdict.ok, false, "what is not a report fails its checks, here and not at the desk");
  assert.ok(verified.verdict.failures.length > 0);

  visibility = "parties";
  const unsigned = await call(mcp, "read_report", { taskId: id });
  assert.equal(unsigned.isError, true);
  assert.match(text(unsigned), /^signature_required: Only the task's parties \(the client, and a job's reviewer wallet\) can read this report, so it was not fetched and none of its checks ran\. Pass a party's read signature: personal_sign over/);
  const reader = privateKeyToAccount(generatePrivateKey());
  assert.equal(body(await call(mcp, "read_report", { taskId: id, wallet: reader.address, at: 1, signature: `0x${"12".repeat(65)}` })).verdict.ok, false);
  assert.equal(signedBy.at(-1), reader.address, "the read signature given is passed on");
});

test("when your own server cannot start, its error names the command that runs it from a checkout", () => {
  const out = spawnSync(process.execPath, ["--disable-warning=ExperimentalWarning", join(import.meta.dirname, "..", "src", "bin", "mcp.ts")], { env: { PATH: process.env.PATH ?? "", SHIPPED_AGENTS_REGISTRY: "nope" }, encoding: "utf8" });
  assert.equal(out.status, 1);
  assert.equal(out.stderr, "npm run cli -- mcp could not start: SHIPPED_AGENTS_REGISTRY must be an address.\n");
});

const stdio = async (env: Record<string, string>) => {
  const mcp = new Client({ name: "stdio", version: "1" });
  const transport = new StdioClientTransport({ command: process.execPath, args: ["--disable-warning=ExperimentalWarning", join(import.meta.dirname, "..", "src", "bin", "mcp.ts")], env: { PATH: process.env.PATH ?? "", SHIPPED_AGENTS_URL: "http://127.0.0.1:9", ...env }, stderr: "pipe" });
  await mcp.connect(transport);
  return mcp;
};

test("over stdio it says how the desk runs, as the desk's config says, and claims nothing when the desk does not answer", async () => {
  const unreachable = await stdio({});
  try {
    assert.match(unreachable.getInstructions() ?? "", /^Shipped Agents hires out AI agents\. Where an agent runs is in its runtime evidence/);
  } finally {
    await unreachable.close();
  }
  const desk = createServer((req, res) => void res.writeHead(req.url === "/v1/config" ? 200 : 404, { "content-type": "application/json" }).end(JSON.stringify({ runtime: "dev", work: "scripted" })));
  await new Promise<void>((resolve) => desk.listen(0, "127.0.0.1", resolve));
  try {
    const dev = await stdio({ SHIPPED_AGENTS_URL: `http://127.0.0.1:${(desk.address() as AddressInfo).port}` });
    try {
      assert.match(dev.getInstructions() ?? "", /Its work is canned/);
    } finally {
      await dev.close();
    }
  } finally {
    desk.close();
  }
});

test("over stdio it stays read-and-quote until both a key and a limit are set", async () => {
  const key = generatePrivateKey();
  for (const [env, signs] of [[{}, false], [{ SHIPPED_AGENTS_KEY: key }, false], [{ SHIPPED_AGENTS_KEY: key, SHIPPED_AGENTS_MAX_SPEND: "25" }, true]] as const) {
    const mcp = await stdio(env);
    try {
      const names = (await mcp.listTools()).tools.map((t) => t.name);
      assert.equal(names.includes("hire_job"), signs, JSON.stringify(Object.keys(env)));
      assert.equal(names.includes("accept_job"), !signs);
      const instructions = mcp.getInstructions() ?? "";
      if (signs) assert.match(instructions, new RegExp(`signs and pays with the wallet ${privateKeyToAccount(key).address}, and pays at most 25 USDG in this session`));
      else assert.match(instructions, /holds no key/);
      if (!signs) assert.match((await mcp.listTools()).tools.find((t) => t.name === "read_report")!.description ?? "", /verify it on this machine/, "without a key it still verifies reports here");
      assert.doesNotMatch(instructions, new RegExp(key.slice(2)), "the key is never shown");
    } finally {
      await mcp.close();
    }
  }
  const zero = await stdio({ SHIPPED_AGENTS_KEY: key, SHIPPED_AGENTS_MAX_SPEND: "0" });
  try {
    assert.match(zero.getInstructions() ?? "", /A wallet is configured but SHIPPED_AGENTS_MAX_SPEND is 0, so this server does not sign or pay\./);
  } finally {
    await zero.close();
  }
});

test("planning checks the live roster and budget before a metered quote and signs nothing", async () => {
  const desk = fakeDesk({ env: { SA_PRICE_RUN_MINUTE: "0.10" } });
  desk.tamper.intercept = (request) => {
    const path = new URL(request.url).pathname;
    if (path === "/v1/agents") return Response.json({ agents: [
      { agentId: "1", free: true, takes: ["run", "job"] },
      { agentId: "2", free: false, takes: ["run"] },
      { agentId: "3", free: true, takes: ["seat"] },
    ] });
    if (path === "/v1/capacity") return Response.json({ agents: 0 });
  };
  const client = createClient({ desk: "https://desk.test", fetch: desk.fetch });
  const mcp = await connected({ client, hiring: remoteHiring("https://desk.test", desk.fetch) });
  const plan = body(await call(mcp, "plan_hire", { product: "run", maxPrice: "0.99", minutes: 10 }));
  assert.equal(plan.upFrontUSDG, "1");
  assert.equal(plan.available, 1);
  assert.equal(plan.meter.perMinuteUSDG, "0.1");
  assert.equal(plan.console, "https://desk.test/hire#product=run&minutes=10");
  assert.equal(plan.reserved, false);
  assert.ok(plan.blockers.some((s: string) => s.includes("budget")));
  assert.equal(body(await call(mcp, "plan_hire", { product: "job" })).available, 0);
  assert.equal(body(await call(mcp, "plan_hire", { product: "seat" })).upFrontUSDG, "3");
  assert.match(text(await call(mcp, "plan_hire", { product: "run", minutes: 2 })), /bad_minutes/);
  assert.match(text(await call(mcp, "plan_hire", { product: "job", minutes: 10 })), /meter_unavailable/);
  assert.ok(desk.requests.every((r) => r.method === "GET"));
  const quote = body(await call(mcp, "quote", { product: "run", client: job.client, minutes: 10, docsUrl: "https://docs.example.com/", brief: "Test the quickstart and list each blocked step." }));
  assert.deepEqual(quote.terms.meter, { minutes: 10, perMinute: "100000" });
  assert.equal(quote.terms.price.amount, "1000000");
  assert.equal(desk.payments.length, 0);
});

test("MCP plans and quotes one-off tasks with an included API limit and no docs URL", async () => {
  const desk = fakeDesk({ env: { SA_PRICE_RUN_MINUTE: "0.10" } });
  desk.tamper.intercept = request => new URL(request.url).pathname === "/v1/agents" ? Response.json({ agents: [] }) : undefined;
  const shipped = createClient({ desk: "https://desk.test", fetch: desk.fetch });
  const mcp = await connected({ client: shipped, hiring: remoteHiring("https://desk.test", desk.fetch) });
  const task = { product: "run", mode: "task", minutes: 10, skills: ["prices"], apiBudget: "0.05" };
  const plan = body(await call(mcp, "plan_hire", task));
  assert.equal(plan.console, "https://desk.test/hire#product=run&mode=task&minutes=10&apiBudget=0.05&skills=prices");
  assert.equal(plan.upFrontUSDG, "1");
  const ask = { ...task, client, brief: "Summarize last week's exchange prices with sources." };
  const quote = body(await call(mcp, "quote", ask));
  assert.equal(quote.terms.mode, "task");
  assert.equal(quote.terms.price.amount, "1000000");
  assert.deepEqual(quote.terms.skills, task.skills);
  assert.deepEqual(quote.terms.meter, { minutes: 10, perMinute: "100000", apiBudget: "50000" });
  const before = desk.requests.length;
  for (const change of [{ minutes: undefined }, { docsUrl: "https://example.org" }, { mode: undefined, docsUrl: "https://example.org" }]) {
    assert.ok((await call(mcp, "quote", { ...ask, ...change })).isError);
  }
  assert.equal(desk.requests.length, before);
  assert.equal(desk.payments.length, 0);
});

test("commission_run checks task pricing and refuses a changed budget, skills or mode on resume", async () => {
  const desk = fakeDesk({ env: { SA_PRICE_RUN_MINUTE: "0.10", SA_RUN_PAYOUT: "agent" } });
  const signer = recording(privateKeyToAccount(generatePrivateKey()));
  const shipped = createClient({ desk: "https://desk.test", wallet: signer.wallet, fetch: desk.fetch, limit: "1" });
  const mcp = await connected({ client: shipped, signing: { address: signer.address, limit: 1_000_000n } });
  const brief = "Summarize last week's exchange prices with sources.";
  const task = { mode: "task", minutes: 10, skills: ["prices"], apiBudget: "0.05", ownPayees: [agentWallet], brief };
  for (const ask of [{ ...task, minutes: undefined }, { ...task, docsUrl: "https://example.org" }, { brief, docsUrl: "https://example.org", skills: [] }]) {
    assert.ok((await call(mcp, "commission_run", ask)).isError);
  }
  assert.equal(desk.requests.length, 0);
  assert.ok((await call(mcp, "commission_run", { ...task, maxPrice: "0.99" })).isError);
  assert.equal(desk.payments.length, 0);
  const result = await call(mcp, "commission_run", { ...task, maxPrice: "1" });
  assert.ok(!result.isError, text(result));
  const paid = body(result);
  assert.equal(paid.price, "1");
  assert.equal(paid.mode, "task");
  assert.deepEqual(paid.meter, { minutes: 10, perMinute: "100000", apiBudget: "50000", payout: "agent" });
  assert.equal(shipped.spent(), 1_000_000n);
  assert.equal(desk.payments.length, 1);
  const before = desk.requests.length;
  for (const change of [{ apiBudget: "0" }, { skills: ["other"] }, { minutes: 9 }, { mode: undefined, skills: undefined, apiBudget: undefined, docsUrl: "https://example.org" }]) {
    const changed = await call(mcp, "commission_run", { ...task, ...change, resumeQuoteId: paid.quoteId });
    assert.match(text(changed), /^bad_resume:/);
  }
  assert.equal(desk.requests.length, before);
  const repeated = body(await call(mcp, "commission_run", { ...task, resumeQuoteId: paid.quoteId }));
  assert.equal(repeated.task.id, paid.task.id);
  assert.equal(desk.payments.length, 1);
});

test("MCP shows a specialist's exact ceiling and honors the approved terms on resume", async () => {
  const desk = fakeDesk({ env: { SA_PRICE_RUN_MINUTE: "0.10", SA_RUN_PAYOUT: "agent" } });
  const agents = ["12", "13"].map(agentId => ({ agentId, free: true, takes: ["run"] }));
  desk.tamper.intercept = request => new URL(request.url).pathname === "/v1/agents" ? Response.json({ agents }) : undefined;
  const signer = recording(privateKeyToAccount(generatePrivateKey()));
  const shipped = createClient({ desk: "https://desk.test", wallet: signer.wallet, fetch: desk.fetch, limit: "1.250001" });
  const mcp = await connected({ client: shipped, signing: { address: signer.address, limit: 1_250_001n }, hiring: remoteHiring("https://desk.test", desk.fetch) });
  const brief = "Summarize last week's exchange prices with sources.";
  const specialist = { agent: "13", fee: "0.200001", brief: "Compare the closing prices for the last two Fridays." };
  const task = { mode: "task", agent: "12", minutes: 10, apiBudget: "0.05", skills: ["prices"], specialist };
  const plan = body(await call(mcp, "plan_hire", { product: "run", ...task, specialist: { agent: "13", fee: specialist.fee } }));
  assert.equal(plan.upFrontUSDG, "1.250001");
  assert.equal(plan.available, 1);
  const quote = body(await call(mcp, "quote", { product: "run", ...task, client, brief }));
  assert.equal(quote.private.specialistBrief, specialist.brief);
  assert.equal(quote.terms.specialistBrief, undefined);
  assert.equal(quote.terms.price.amount, "1250001");
  assert.deepEqual(quote.terms.meter.specialist, { agentId: "13", wallet: SPECIALIST_WALLET, fee: "200001" });
  const count = desk.requests.length;
  for (const change of [
    { mode: undefined, docsUrl: "https://example.org" }, { agent: "013" }, { specialist: { ...specialist, fee: "0" } },
    { specialist: { ...specialist, brief: "short" } }, { specialist: { ...specialist, wallet: agentWallet } },
  ]) assert.ok((await call(mcp, "commission_run", { ...task, brief, ...change })).isError);
  assert.equal(desk.requests.length, count);
  assert.ok((await call(mcp, "commission_run", { ...task, brief, maxPrice: "1.25" })).isError);
  assert.equal(desk.payments.length, 0);
  assert.equal(shipped.spent(), 0n);
  const result = await call(mcp, "commission_run", { ...task, brief, maxPrice: plan.upFrontUSDG });
  assert.ok(!result.isError, text(result));
  const paid = body(result);
  assert.deepEqual(paid.meter.specialist, quote.terms.meter.specialist);
  assert.equal(paid.price, plan.upFrontUSDG);
  assert.equal(shipped.spent(), 1_250_001n);
  const before = desk.requests.length;
  for (const revised of [undefined, { ...specialist, fee: "0.01" }, { ...specialist, agent: "14" }, { ...specialist, brief }]) {
    const changed = await call(mcp, "commission_run", { ...task, brief, specialist: revised, resumeQuoteId: paid.quoteId });
    assert.match(text(changed), /^bad_resume:/);
  }
  assert.equal(desk.requests.length, before);
  assert.equal(desk.payments.length, 1);
});

test("a large roster is searchable in one read per page without fetching every agent record", async () => {
  const desk = fakeDesk();
  const agents = Array.from({ length: 200 }, (_, i) => ({
    agentId: String(i + 1), takes: [i < 190 ? "run" : "seat"], free: i !== 0, skills: i % 2 ? [{ name: "Research" }] : [],
  }));
  desk.tamper.intercept = (request) => new URL(request.url).pathname === "/v1/agents" ? Response.json({ agents }) : undefined;
  const client = createClient({ desk: "https://desk.test", fetch: desk.fetch });
  const mcp = await connected({ client });
  const filter = { product: "run", skill: "research" };
  const first = body(await call(mcp, "find_agents", filter));
  assert.equal(first.total, 95);
  assert.equal(first.agents.length, 10);
  assert.equal(first.next, "20");
  agents[19]!.free = false;
  const second = body(await call(mcp, "find_agents", { ...filter, after: first.next }));
  assert.equal(second.agents[0].agentId, "22");
  const last = body(await call(mcp, "find_agents", { product: "seat" }));
  assert.equal(last.total, 10);
  assert.equal(last.next, null);
  assert.equal(desk.requests.length, 3);
});

test("find_agents applies minimum run samples and confirmed specialist counts before paging", async () => {
  const desk = fakeDesk();
  const agents = Array.from({ length: 28 }, (_, i) => ({
    agentId: String(i + 1), free: i !== 0, takes: ["run"], skills: [{ name: "Research" }],
    specialistFree: i !== 5, record: i === 1 ? {} : { runs: { timed: i, paidSpecialistCalls: i % 2 } },
  }));
  desk.tamper.intercept = request => new URL(request.url).pathname === "/v1/agents" ? Response.json({ agents }) : undefined;
  const mcp = await connected({ client: createClient({ desk: "https://desk.test", fetch: desk.fetch }) });
  const criteria = { product: "run", skill: "research", minTimedRuns: 5, minPaidSpecialistCalls: 1 };
  const first = body(await call(mcp, "find_agents", criteria));
  assert.equal(first.total, 12);
  assert.equal(first.agents[0].agentId, "6");
  assert.equal(first.next, "24");
  const second = body(await call(mcp, "find_agents", { ...criteria, after: first.next }));
  assert.deepEqual(second.agents.map((a: { agentId: string }) => a.agentId), ["26", "28"]);
  assert.equal(second.next, null);
  const specialists = body(await call(mcp, "find_agents", { ...criteria, specialist: true }));
  assert.equal(specialists.total, 11);
  assert.equal(specialists.agents[0].agentId, "8");
  assert.match(text(await call(mcp, "find_agents", { ...criteria, product: "seat" })), /bad_request/);
  assert.match(text(await call(mcp, "find_agents", { product: "job", specialist: true })), /bad_request/);
  assert.equal(desk.requests.length, 3);
});

test("Priors credit is a separate, explicit mainnet read with an optional owner handoff", async () => {
  const desk = fakeDesk();
  const client = createClient({ desk: "https://desk.test", fetch: desk.fetch });
  const seen: string[] = [];
  const priors: NonNullable<McpOptions["priors"]> = async (agentId) => {
    seen.push(agentId);
    return { agentId, chain: "eip155:4663", timestamp: 1234, block: 100, verdict: "no record", record: null, url: `https://priors.trade/agent?id=${agentId}` };
  };
  const mcp = await connected({ client, priors });
  assert.equal((await call(mcp, "priors_credit", { agentId: "1&x=2" })).isError, true);
  assert.deepEqual(seen, []);
  const first = body(await call(mcp, "priors_credit", { agentId: "26970" }));
  assert.equal(first.record, null);
  assert.equal(first.ownerSetup, undefined);
  assert.equal(first.autoRepay, undefined);
  const own = body(await call(mcp, "priors_credit", { agentId: "42", ownerSetup: true }));
  assert.equal(own.ownerSetup, "https://priors.trade/invite?id=42&bond=42#bond");
  assert.equal(own.autoRepay.ownerReviewUrl, "https://go.priors.trade/account#ac-auto");
  const dev = await connected({ client, priors, runtime: "scripted" });
  assert.ok(!(await dev.listTools()).tools.some((t) => t.name === "priors_credit"));
  assert.deepEqual(seen, ["26970", "42"]);
  assert.ok(desk.requests.every((r) => r.method === "GET"));
});

test("Priors loan reviews require explicit ownership and reject extra fields before contacting Priors", async () => {
  const desk = fakeDesk();
  const client = createClient({ desk: "https://desk.test", fetch: desk.fetch });
  const seen: unknown[] = [];
  const prepare: NonNullable<McpOptions["prepare"]> = async (ask) => {
    seen.push(ask);
    throw new DeskError(409, "priors_not_ready", "No offer.");
  };
  const mcp = await connected({ client, prepare });
  const loan = { agentId: "42", amount: "12.5", days: 7 };
  for (const args of [loan, { ...loan, ownerConfirmed: false }, { ...loan, ownerConfirmed: true, days: 3 }, { ...loan, ownerConfirmed: true, privateKey: "refuse" }]) {
    assert.ok((await call(mcp, "priors_prepare_borrow", args)).isError);
  }
  assert.ok((await call(mcp, "priors_prepare_repay", { ...loan, ownerConfirmed: true })).isError);
  assert.deepEqual(seen, []);
  assert.match(text(await call(mcp, "priors_prepare_borrow", { ...loan, ownerConfirmed: true })), /^priors_not_ready:/);
  assert.match(text(await call(mcp, "priors_prepare_repay", { agentId: "42", ownerConfirmed: true })), /^priors_not_ready:/);
  assert.deepEqual(seen, [{ action: "borrow", ...loan }, { action: "repay", agentId: "42" }]);
  assert.equal(desk.payments.length, 0);
});

test("only seats enabled for recurring work can be scheduled from a signing MCP server", async () => {
  const desk = fakeDesk();
  const signer = recording(privateKeyToAccount(generatePrivateKey()));
  const client = createClient({ desk: "https://desk.test", fetch: desk.fetch, wallet: signer.wallet, limit: "1" });
  const signing = { address: signer.address, limit: 1_000_000n };
  const hosted = await connected({ client });
  const normal = await connected({ client, signing });
  const enabled = await connected({ client, signing: { ...signing, scheduleSeats: ["12"] } });
  assert.ok(!(await hosted.listTools()).tools.some((t) => t.name.startsWith("seat_")));
  const tools = (await normal.listTools()).tools.map((t) => t.name);
  assert.ok(tools.includes("seat_schedules"));
  assert.ok(!tools.includes("seat_add_schedule") && !tools.includes("seat_delete_schedule"));
  const instruction = { text: "Check the docs and report any changes.", days: ["mon"], times: ["08:00"], timeZone: "UTC" };
  const scheduleId = "fe3bd44c-c051-44f4-97a3-270b405ac83c";
  assert.equal((await call(enabled, "seat_add_schedule", { agentId: "13", ...instruction })).isError, true);
  assert.equal((await call(enabled, "seat_delete_schedule", { agentId: "13", scheduleId })).isError, true);
  assert.equal(signer.signed.length, 0);
  desk.tamper.intercept = (request) => {
    const path = new URL(request.url).pathname;
    if (path === "/v1/seats/12/schedules") return Response.json(request.method === "GET" ? { schedules: [] } : { schedule: { id: scheduleId } });
    if (path === `/v1/seats/12/schedules/${scheduleId}/delete`) return Response.json({ deleted: scheduleId });
  };
  assert.deepEqual(body(await call(enabled, "seat_schedules", { agentId: "12" })).schedules, []);
  assert.equal(body(await call(enabled, "seat_add_schedule", { agentId: "12", ...instruction })).schedule.id, scheduleId);
  assert.equal(body(await call(enabled, "seat_delete_schedule", { agentId: "12", scheduleId })).deleted, scheduleId);
  assert.equal(signer.signed.length, 3);
  assert.equal(client.spent(), 0n);
});
