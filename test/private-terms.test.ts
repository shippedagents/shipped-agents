import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { Hono } from "hono";
import { keccak256, stringToBytes, type PrivateKeyAccount } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { canonical, jobTerms, readJobTag, type OpenJobInput } from "@shippedcalls/sdk";
import { bytesText, leaks as leaksOf, routePaths } from "../ops/marker-scan.ts";
import { A2A_PATH, mountA2a } from "../src/a2a.ts";
import { signRead } from "../src/access.ts";
import { createClient } from "../src/client.ts";
import { PRIVATE_SUMMARY } from "../src/envelope.ts";
import { remoteHiring } from "../src/hiring.ts";
import { mountMcp } from "../src/mcp.ts";
import { jobSuffix, messageFromJson, messageToJson, termsOf } from "../src/quote.ts";
import { engagementTypedData } from "../src/registry.ts";
import { until } from "./desk-world.ts";
import { hireWorld, type HireWorld } from "./hire-world.ts";

let h: HireWorld;
before(async () => {
  h = await hireWorld();
});
after(() => h.stop());

// What only the client wrote, each with a word found nowhere else. None may reach a public response, a log line or a
// transaction the desk sends.
const TITLE = "Okapi7f3a vendor map";
const BRIEF = "Map the Quokka91c2 vendors selling over x402 on Base, each with its public price page and a source.";
const DOCS = "https://wombat55d1.example.com/start";
const MARKS = ["okapi7f3a", "quokka91c2", "wombat55d1"];

const clean = (what: string, text: string) => assert.deepEqual(leaksOf(text, MARKS), [], `${what} carries what the client wrote`);

/** Reads a desk route with no proof, or with `signer`'s read proof for `taskId`; returns the status and the body. */
async function read(path: string, proof?: { signer: PrivateKeyAccount; taskId: string }) {
  const headers = proof ? await signRead(proof.signer, proof.taskId, h.config.publicUrl) : {};
  const response = await h.request(path, { headers });
  return { status: response.status, text: await response.text() };
}

/** The A2A endpoint and the MCP server over this desk, as the deployed desk mounts them. */
function surfaces() {
  const app = new Hono();
  app.all("/v1/*", (c) => h.fetcher()(c.req.raw));
  const hiring = remoteHiring(h.config.publicUrl, h.fetcher());
  mountA2a(app, { hiring, publicUrl: h.config.publicUrl });
  mountMcp(app, { hiring, verify: async () => ({ ok: true }), publicUrl: h.config.publicUrl });
  const rpc = async (method: string, params: unknown) => {
    const response = await app.request(A2A_PATH, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
    return { text: await response.text() };
  };
  /** What the desk's MCP tools that read a task answer for it, as text. */
  const mcp = async (taskId: string) => {
    const client = new Client({ name: "test", version: "1" });
    await client.connect(new StreamableHTTPClientTransport(new URL(`${h.config.publicUrl}/mcp`), { fetch: async (url, init) => app.request(String(url), init) }));
    try {
      const said = [];
      for (const name of ["task_status", "read_report"]) said.push(JSON.stringify(await client.callTool({ name, arguments: { taskId } })));
      return said.join("\n");
    } finally {
      await client.close();
    }
  };
  return { rpc, mcp };
}

test("a private job's title and brief reach its client and reviewer alone: no public response, log line or transaction carries them", async () => {
  const buyer = await h.client(10_000_000n);
  const reviewer = await h.client();
  const stranger = privateKeyToAccount(generatePrivateKey());
  const { rpc, mcp } = surfaces();
  const deadline = Math.floor(Date.now() / 1000) + 2 * 3600;
  const request = { product: "job", client: buyer.address, title: TITLE, brief: BRIEF, amount: "10", deadline, reviewer: reviewer.address };

  // The answer to the quote request is the asker's: it holds what the client wrote, and its hash is in the terms.
  const started = JSON.parse((await rpc("SendMessage", { message: { messageId: crypto.randomUUID(), role: "ROLE_USER", parts: [{ data: request }] } })).text) as { result: { task: { id: string; artifacts: { parts: { data: { terms: Record<string, unknown>; private: Record<string, unknown>; termsHash: string; typedData: { message: Record<string, string> } } }[] }[] } } };
  const quote = started.result.task.artifacts[0]!.parts[0]!.data;
  const quoteId = started.result.task.id;
  assert.equal(quote.private.title, TITLE);
  assert.equal(quote.private.brief, BRIEF);
  assert.equal(quote.terms.private, keccak256(stringToBytes(canonical(quote.private))));
  assert.equal(quote.terms.title, "Shipped Agents job");
  assert.equal(quote.terms.visibility, "parties", "a job is for its parties unless the client makes it public");
  clean("the public terms in the quote's answer", JSON.stringify(quote.terms));

  const before = await read(`/v1/quotes/${quoteId}`);
  assert.equal(before.status, 200);
  const lookup = await h.request(`/v1/quotes/${quoteId}`);
  assert.deepEqual([lookup.headers.get("cache-control"), lookup.headers.get("vary")], ["private, no-store", "x-wallet, x-wallet-at, x-wallet-signature"], "no cache keeps a lookup that can carry the private part");
  assert.equal((JSON.parse(before.text) as { quote: { private: unknown } }).quote.private, null, "a quote read by its id holds no private part");
  clean("a quote read by its id", before.text);
  const unasked = await read(`/v1/terms/${quote.termsHash}/private`);
  assert.equal(unasked.status, 403);
  assert.match(unasked.text, /The wallet that asked for the quote has it in the quote's answer\./);

  const signature = await h.sign(buyer, quote);
  const accepted = JSON.parse((await rpc("SendMessage", { message: { messageId: crypto.randomUUID(), role: "ROLE_USER", taskId: quoteId, parts: [{ data: { signature } }] } })).text) as { result: { task: { metadata: { shippedTaskId: string } } } };
  const taskId = accepted.result.task.metadata.shippedTaskId;
  await until(() => h.store.tasks.get(taskId)!.state === "awaiting_funds", "the job to open");

  // The job on Shipped's registry: a generic title and a line naming the engagement, then the amounts tag exactly as
  // the Shipped app reads it.
  const opened = h.opened.at(-1) as OpenJobInput;
  assert.equal(opened.title, "Shipped Agents job");
  assert.match(opened.brief, /^Shipped Agents engagement \d+\. Terms: https?:\/\/\S+\/v1\/terms\/0x[0-9a-f]{64}$/);
  const onChain = jobTerms(opened, { worker: h.agent.address, now: Math.floor(Date.now() / 1000) });
  assert.match(onChain.milestone, /\n\n\[shipped-job:1 amount=10000000 bond=1000000\]$/);
  assert.deepEqual(readJobTag(onChain.milestone), { brief: opened.brief, amount: 10_000_000n, bond: 1_000_000n });
  clean("the job the agent opens", `${onChain.title}\n${onChain.milestone}`);

  h.fundJob();
  // The agent's summary restates the task, as a model's does.
  const summary = "Mapped the Quokka91c2 vendors for the Okapi7f3a vendor map, each with a source.";
  const { envelope } = await h.deliver(taskId, { summary });
  await h.postDelivered(taskId);
  assert.equal((JSON.parse(envelope) as { summary: string }).summary, PRIVATE_SUMMARY, "the public envelope carries the fixed line");
  // Once the work is accepted on chain, the worker releases the report to the parties.
  h.store.tasks.update(taskId, { released_at: Math.floor(Date.now() / 1000) });
  const verified = await createClient({ desk: h.config.publicUrl, chainId: 31337, rpc: h.w.url, wallet: reviewer, fetch: h.fetcher(), maxWait: 1 }).report(taskId, { allowUnattested: true });
  assert.equal(verified.report?.deliverable.summary, summary, "and the parties read the agent's own with the report");
  assert.ok(verified.verdict.checks.find((c) => c.name === "envelope")?.ok, "which is the one its envelope describes");

  // Every GET route the desk registers, filled in with this hire's ids, as anyone without a proof reads it.
  const paths = routePaths(h.app.routes, { tasks: [taskId], quotes: [quoteId], terms: [quote.termsHash], agents: [h.agentId] });
  assert.ok(paths.length > 40, `${paths.length} routes`);
  for (const { path } of paths) clean(path, (await read(path)).text);
  clean("the desk's MCP tools that read the task", await mcp(taskId));
  for (const id of [quoteId, taskId]) {
    const { text } = await rpc("GetTask", { id });
    assert.ok((JSON.parse(text) as { result?: { task?: unknown } }).result?.task, text);
    clean(`A2A GetTask by ${id === quoteId ? "quote" : "task"} id`, text);
  }
  assert.equal((await read(`/v1/terms/${quote.termsHash}/private`)).status, 401, "a recorded hire's private part needs a read proof");
  assert.equal((await read(`/v1/terms/${quote.termsHash}/private`, { signer: stranger, taskId })).status, 403);
  const strangerQuote = await read(`/v1/quotes/${quoteId}`, { signer: stranger, taskId });
  assert.equal(strangerQuote.status, 403, "a read proof from anyone else is refused");

  // The client and the reviewer read it with a read proof, at the terms' hash and in the quote.
  for (const party of [buyer, reviewer]) {
    const part = await read(`/v1/terms/${quote.termsHash}/private`, { signer: party, taskId });
    assert.equal(part.status, 200);
    assert.equal(keccak256(stringToBytes(canonical(JSON.parse(part.text)))), quote.terms.private);
    const looked = JSON.parse((await read(`/v1/quotes/${quoteId}`, { signer: party, taskId })).text) as { quote: { private: { brief: string } } };
    assert.equal(looked.quote.private.brief, BRIEF);
  }

  clean("the desk's log lines", h.lines.join("\n"));
  // A refusal at the staging route says nothing of the terms either.
  clean("a staging refusal", await (await h.post(`/v1/quotes/${quoteId}/skills`, { bundle: { files: [] } })).text());
  // Every transaction on this chain and every event it emitted: the engagement, the evidence, and the rest.
  const latest = await h.w.reads.getBlockNumber();
  const sent: string[] = [];
  for (let n = 0n; n <= latest; n++) {
    const block = await h.w.reads.getBlock({ blockNumber: n, includeTransactions: true });
    for (const tx of block.transactions) (clean(`transaction ${tx.hash}`, bytesText(tx.input)), sent.push(tx.hash));
  }
  assert.ok(sent.length >= 2, "the engagement and the evidence, at least");
  for (const log of await h.w.reads.getLogs({ fromBlock: 0n, toBlock: latest })) clean(`an event in ${log.transactionHash}`, bytesText(log.data));
});

test("an open v1 quote, made before the upgrade, is accepted on the upgraded desk and opens its job with the title and brief its terms carry", async () => {
  const buyer = await h.client(10_000_000n);
  const reviewer = await h.client();
  const brief = "A one-page report on median gas for the past week, with sources.";
  const q = await h.quote({ product: "job", client: buyer.address, title: "Gas report", brief, amount: "10", deadline: Math.floor(Date.now() / 1000) + 2 * 3600, reviewer: reviewer.address });
  // The row as the desk before the upgrade wrote it: the client's words in the terms, and nothing private.
  const row = h.store.quotes.get(q.quoteId)!;
  const { private: _hash, ...words } = termsOf(row);
  const document = canonical({ ...words, format: "shipped-agents/terms/v1" });
  const termsHash = keccak256(stringToBytes(document));
  const message = { ...messageFromJson(row.message), termsHash };
  h.store.db.prepare("update quotes set terms = ?, terms_hash = ?, message = ?, private = null where id = ?").run(document, termsHash, messageToJson(message), q.quoteId);

  const accepted = await h.post(`/v1/quotes/${q.quoteId}/accept`, { signature: await buyer.signTypedData(engagementTypedData(31337, h.w.registry, message)) });
  assert.ok(accepted.status < 300, await accepted.clone().text());
  const taskId = ((await accepted.json()) as { task: { id: string } }).task.id;
  await until(() => h.store.tasks.get(taskId)!.state === "awaiting_funds", "the job to open");
  const opened = h.opened.at(-1) as OpenJobInput;
  assert.equal(opened.title, "Gas report");
  assert.equal(opened.brief, `${brief}${jobSuffix(h.store.tasks.get(taskId)!.engagement_id!, `${h.config.publicUrl}/v1/terms/${termsHash}`)}`);
  assert.equal((await read(`/v1/terms/${termsHash}`)).text, document, "its terms are served byte for byte");
  const none = await read(`/v1/terms/${termsHash}/private`);
  assert.equal(none.status, 404);
  assert.match(none.text, /These terms keep nothing private/);
});

test("a public hire serves what the client wrote to anyone at its hash, and a private run keeps its docs address to its client", async () => {
  const buyer = await h.client();
  const reviewer = await h.client();
  const deadline = Math.floor(Date.now() / 1000) + 2 * 3600;
  const shared = (await h.quote({ product: "job", client: buyer.address, title: TITLE, brief: BRIEF, amount: "10", deadline, reviewer: reviewer.address, visibility: "public" })) as unknown as { quoteId: string; termsHash: string; private: { brief: string } };
  const anyone = await read(`/v1/terms/${shared.termsHash}/private`);
  assert.equal(anyone.status, 200);
  assert.equal((JSON.parse(anyone.text) as { brief: string }).brief, BRIEF);
  assert.equal((JSON.parse((await read(`/v1/quotes/${shared.quoteId}`)).text) as { quote: { private: { title: string } } }).quote.private.title, TITLE);

  const run = (await h.quote({ product: "run", client: buyer.address, docsUrl: DOCS, brief: BRIEF })) as unknown as { quoteId: string; termsHash: string; terms: { title: string; visibility: string }; private: { title: string; docsUrl: string } };
  assert.equal(run.terms.visibility, "parties", "a run is its client's unless it asks otherwise");
  assert.equal(run.terms.title, "Commissioned run");
  assert.equal(run.private.title, "Commissioned run of wombat55d1.example.com");
  assert.equal(run.private.docsUrl, DOCS);
  clean("a private run's terms", (await read(`/v1/terms/${run.termsHash}`)).text);
  clean("a private run's quote read by its id", (await read(`/v1/quotes/${run.quoteId}`)).text);
  assert.equal((await read(`/v1/terms/${run.termsHash}/private`)).status, 403);
});
