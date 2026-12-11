import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { Hono } from "hono";
import type { Address, PrivateKeyAccount } from "viem";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { leaks, routePaths } from "../ops/marker-scan.ts";
import { A2A_PATH, mountA2a } from "../src/a2a.ts";
import { partyOf, signRead } from "../src/access.ts";
import { createClient, Sealed } from "../src/client.ts";
import { STEP_ONE_WAITS } from "../src/client/endings.ts";
import { SEALED_SUMMARY } from "../src/envelope.ts";
import { COUNCIL_UNAVAILABLE } from "../src/quote.ts";
import { remoteHiring } from "../src/hiring.ts";
import { mountMcp } from "../src/mcp.ts";
import { until } from "./desk-world.ts";
import { hireWorld, type HireWorld } from "./hire-world.ts";

// Words only the sealed report holds: one in its body, one in the agent's summary, one in the interim evidence that
// quotes the work.
const MARKS = ["narwhal55ab", "quoll61cd", "axolotl72ef"];
const BODY = "# Result\n\nThe five sellers are listed with sources. Narwhal55ab.";
const SUMMARY = "Listed the five sellers; the cheapest is Quoll61cd.";

let council: Address[] = [];
/** Every address the desk asked the council's membership about. */
const asked: Address[] = [];
let h: HireWorld;
before(async () => {
  h = await hireWorld({ councilMember: async (address) => (asked.push(address), council.includes(address)) });
});
after(() => h.stop());

/** A job quoted, accepted and funded, delivered with the marked report, and its step one posted as the evidence. */
async function deliveredJob(reviewer: Address | "council", visibility: "public" | "parties" = "parties") {
  const buyer = await h.client(20_000_000n);
  const deadline = Math.floor(Date.now() / 1000) + 2 * 3600;
  const q = await h.quote({ product: "job", client: buyer.address, title: "Market scan", brief: "Find the five largest x402 sellers on Base and list them with sources.", amount: "10", deadline, reviewer, visibility });
  const accepted = await h.post(`/v1/quotes/${q.quoteId}/accept`, { signature: await h.sign(buyer, q) });
  const taskId = ((await accepted.json()) as { task: { id: string } }).task.id;
  await until(() => h.store.tasks.get(taskId)!.state === "awaiting_funds", "the job to open");
  h.fundJob();
  await h.deliver(taskId, { body: BODY, summary: SUMMARY });
  await h.postDelivered(taskId);
  h.interim.set(`${taskId}:1`, JSON.stringify({ summary: "Progress on the sellers: Axolotl72ef so far." }));
  return { buyer, taskId, quoteId: q.quoteId, termsHash: h.store.quotes.get(q.quoteId)!.terms_hash };
}

/** The A2A endpoint and the MCP server over this desk, as the deployed desk mounts them. */
function surfaces() {
  const app = new Hono();
  app.all("/v1/*", (c) => h.fetcher()(c.req.raw));
  const hiring = remoteHiring(h.config.publicUrl, h.fetcher());
  mountA2a(app, { hiring, publicUrl: h.config.publicUrl });
  mountMcp(app, { hiring, verify: async () => ({ ok: true }), publicUrl: h.config.publicUrl });
  return {
    a2a: async (id: string) => (await app.request(A2A_PATH, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "GetTask", params: { id } }) })).text(),
    /** What the desk's MCP read tools answer for the task, with `as`'s read proof when given. */
    mcp: async (taskId: string, as?: PrivateKeyAccount) => {
      const client = new Client({ name: "test", version: "1" });
      await client.connect(new StreamableHTTPClientTransport(new URL(`${h.config.publicUrl}/mcp`), { fetch: async (url, init) => app.request(String(url), init) }));
      try {
        const proof = as ? await signRead(as, taskId, h.config.publicUrl) : null;
        const args = { taskId, ...(proof ? { wallet: proof["x-wallet"], at: Number(proof["x-wallet-at"]), signature: proof["x-wallet-signature"] } : {}) };
        const said = [];
        for (const name of ["task_status", "read_report", "read_step_one"]) said.push(JSON.stringify(await client.callTool({ name, arguments: args })));
        return said.join("\n");
      } finally {
        await client.close();
      }
    },
  };
}

test("before an acceptance is on chain, no route or client serves the report, its summary or the interim evidence, to the client, the reviewer or anyone", async () => {
  const reviewer = await h.client();
  const stranger = await h.client();
  const { buyer, taskId, quoteId, termsHash } = await deliveredJob(reviewer.address);
  const { a2a, mcp } = surfaces();
  const clean = (what: string, text: string) => assert.deepEqual(leaks(text, MARKS), [], `${what} carries the sealed report`);
  // The scan asks far faster than any client may: the desk's request allowance is filled before each ask, so a rate
  // limit never stands in for an answer.
  const ask = (path: string, headers: Record<string, string> = {}) => {
    h.store.db.prepare("delete from rate_buckets").run();
    return h.request(path, { headers });
  };
  const paths = routePaths(h.app.routes, { tasks: [taskId], quotes: [quoteId], terms: [termsHash], agents: [h.agentId] });
  for (const viewer of [null, buyer, reviewer, stranger]) {
    const who = viewer ? viewer.address : "anyone";
    for (const { path } of paths) {
      const headers = viewer ? await signRead(viewer, taskId, h.config.publicUrl) : {};
      clean(`${path} to ${who}`, await (await ask(path, headers)).text());
    }
    for (const path of [`/v1/tasks/${taskId}/report`, `/v1/tasks/${taskId}/evidence/1`]) {
      const res = await ask(path, viewer ? await signRead(viewer, taskId, h.config.publicUrl) : {});
      assert.equal(res.status, 403, `${path} to ${who}`);
      assert.equal(((await res.json()) as { error: string }).error, "sealed");
    }
    h.store.db.prepare("delete from rate_buckets").run();
    clean(`MCP to ${who}`, await mcp(taskId, viewer ?? undefined));
  }
  h.store.db.prepare("delete from rate_buckets").run();
  const said = await a2a(taskId);
  clean("A2A GetTask", said);
  assert.ok(said.includes(STEP_ONE_WAITS), "A2A says step one waits for the ruling and the report is sealed");
  h.store.db.prepare("delete from rate_buckets").run();
  assert.ok((await mcp(taskId, buyer)).includes(STEP_ONE_WAITS), "and so does the MCP server's task status");
  h.store.db.prepare("delete from rate_buckets").run();
  assert.match(await mcp(taskId, reviewer), /heading\\*": *\\*"Result/, "its read_step_one gives the reviewer the report's outline");
  const view = (await (await h.request(`/v1/tasks/${taskId}`)).json()) as { sealed: string | null };
  assert.match(view.sealed!, /^The report is sealed until the reviewer accepts the work on chain/);

  const reading = createClient({ desk: h.config.publicUrl, chainId: 31337, rpc: h.w.url, wallet: reviewer, fetch: h.fetcher(), maxWait: 1 });
  const refused = await reading.report(taskId, { allowUnattested: true }).then(() => null, (e: unknown) => e);
  assert.ok(refused instanceof Sealed && refused.state === "sealed", String(refused));
  const stepOne = await reading.delivery(taskId, { allowUnattested: true });
  assert.deepEqual(stepOne.verdict.failures, [], JSON.stringify(stepOne.verdict.checks));
  clean("step one", stepOne.raw);

  // The worker saw the acceptance on chain and released the report, as it does.
  h.store.tasks.update(taskId, { released_at: Math.floor(Date.now() / 1000) });
  const read = await reading.report(taskId, { allowUnattested: true });
  assert.ok(read.verdict.checks.find((c) => c.name === "delivery")?.ok, "the released report holds every count step one showed");
  assert.match(read.report!.deliverable.body, /Narwhal55ab/, "to its parties");
  assert.equal((await h.request(`/v1/tasks/${taskId}/report`, { headers: await signRead(stranger, taskId, h.config.publicUrl) })).status, 403, "and to nobody else");
  assert.equal(((await (await h.request(`/v1/tasks/${taskId}`)).json()) as { sealed: string | null }).sealed, null);
});

test("a public job's report, summary and envelope are sealed on every route until the acceptance, and then the report is anyone's", async () => {
  const reviewer = await h.client();
  const { taskId, quoteId, termsHash } = await deliveredJob(reviewer.address, "public");
  const { a2a, mcp } = surfaces();
  const clean = (what: string, text: string) => assert.deepEqual(leaks(text, MARKS), [], `${what} carries the sealed report`);
  for (const { path } of routePaths(h.app.routes, { tasks: [taskId], quotes: [quoteId], terms: [termsHash], agents: [h.agentId] })) {
    h.store.db.prepare("delete from rate_buckets").run();
    clean(path, await (await h.request(path)).text());
  }
  h.store.db.prepare("delete from rate_buckets").run();
  clean("A2A GetTask", await a2a(taskId));
  h.store.db.prepare("delete from rate_buckets").run();
  clean("MCP", await mcp(taskId));
  const envelope = (await (await h.request(`/v1/tasks/${taskId}/envelope`)).json()) as { summary: string };
  assert.equal(envelope.summary, SEALED_SUMMARY, "a public job's envelope carries the fixed line while the report is sealed");
  assert.equal((await h.request(`/v1/tasks/${taskId}/report`)).status, 403);

  h.store.tasks.update(taskId, { released_at: Math.floor(Date.now() / 1000) });
  const read = await h.request(`/v1/tasks/${taskId}/report`);
  assert.equal(read.status, 200, "once released, a public job's report is anyone's to read");
  assert.match(await read.text(), /Narwhal55ab/);
});

test("a read proof's signature is checked before the council's membership is read from the chain", async () => {
  const member = await h.client();
  council = [member.address];
  const { taskId } = await deliveredJob("council");
  const outsider = await h.client();
  asked.length = 0;
  // A proof that names the member's address but is signed by another key.
  const forged = { ...(await signRead(outsider, taskId, h.config.publicUrl)), "x-wallet": member.address };
  const res = await h.request(`/v1/tasks/${taskId}/delivery`, { headers: forged });
  assert.deepEqual([res.status, ((await res.json()) as { error: string }).error], [401, "bad_signature"]);
  assert.deepEqual(asked, [], "no chain read for a proof that does not hold");
  assert.equal((await h.request(`/v1/tasks/${taskId}/delivery`, { headers: await signRead(member, taskId, h.config.publicUrl) })).status, 200);
  assert.deepEqual(asked, [member.address], "a proof that holds is then asked about");
});

test("a council quote made while the desk offered the council is refused at the accept once it stops, with nothing recorded", async () => {
  const buyer = await h.client(20_000_000n);
  const q = await h.quote({ product: "job", client: buyer.address, title: "Market scan", brief: "Find the five largest x402 sellers on Base and list them with sources.", amount: "10", deadline: Math.floor(Date.now() / 1000) + 2 * 3600, reviewer: "council" });
  h.config.councilReadsStepOne = false;
  try {
    const res = await h.post(`/v1/quotes/${q.quoteId}/accept`, { signature: await h.sign(buyer, q) });
    const body = (await res.json()) as { error: string; detail: string };
    assert.deepEqual([res.status, body.error, body.detail], [400, "council_unavailable", COUNCIL_UNAVAILABLE]);
    assert.equal(h.store.tasks.forQuote(q.quoteId), undefined, "no task");
    assert.equal(h.store.quotes.get(q.quoteId)!.status, "open", "the quote was not taken");
    const engagements = await h.w.reads.readContract({ address: h.w.registry, abi: [{ type: "function", name: "getClientEngagements", inputs: [{ type: "address" }], outputs: [{ type: "uint256[]" }], stateMutability: "view" }], functionName: "getClientEngagements", args: [buyer.address] });
    assert.equal(engagements.length, 0, "and no engagement on chain");
  } finally {
    h.config.councilReadsStepOne = true;
  }
});

test("an ending without an acceptance keeps the report sealed, and the task says which ending it was", async () => {
  const reviewer = await h.client();
  const { taskId } = await deliveredJob(reviewer.address);
  for (const [outcome, said] of [
    ["rejected", /^The reviewer rejected the work, so the report stays sealed/],
    ["silence", /^Nobody ruled before the review window closed/],
    ["invalid", /^The reviewer ruled that the job cannot be judged/],
  ] as const) {
    h.store.db.prepare("update tasks set outcome = ? where id = ?").run(outcome, taskId);
    const res = await h.request(`/v1/tasks/${taskId}/report`, { headers: await signRead(reviewer, taskId, h.config.publicUrl) });
    assert.equal(res.status, 403, outcome);
    assert.match(((await res.json()) as { detail: string }).detail, said);
    assert.match(((await (await h.request(`/v1/tasks/${taskId}`)).json()) as { sealed: string }).sealed, said);
  }
});

test("a job Shipped's council reviews is private by default, and the council's members read its step one with their own keys", async () => {
  const member = await h.client();
  council = [member.address];
  const { taskId, quoteId } = await deliveredJob("council");
  assert.equal((JSON.parse(h.store.quotes.get(quoteId)!.terms) as { visibility: string }).visibility, "parties");
  assert.equal((await h.request(`/v1/tasks/${taskId}/delivery`)).status, 401);
  const outsider = await h.client();
  assert.equal((await h.request(`/v1/tasks/${taskId}/delivery`, { headers: await signRead(outsider, taskId, h.config.publicUrl) })).status, 403);
  const read = await h.request(`/v1/tasks/${taskId}/delivery`, { headers: await signRead(member, taskId, h.config.publicUrl) });
  assert.equal(read.status, 200, "a member of the council reads step one");
  assert.equal((await h.request(`/v1/tasks/${taskId}/report`, { headers: await signRead(member, taskId, h.config.publicUrl) })).status, 403, "and nothing sealed");
});

test("a council member reads step one of a job the council reviews and nothing more, on every route, over MCP and A2A, before the release or after it, and nothing of a job a wallet reviews", async () => {
  const member = await h.client();
  council = [member.address];
  const { buyer, taskId, quoteId, termsHash } = await deliveredJob("council");
  const { a2a, mcp } = surfaces();
  // The title and the brief's words too: what the client wrote is for the client alone on a job the council reviews.
  const marks = [...MARKS, "Market scan", "largest x402 sellers"];
  const fresh = () => h.store.db.prepare("delete from rate_buckets").run();
  const ask = async (path: string, as: PrivateKeyAccount = member, task = taskId) => {
    fresh();
    return h.request(path, { headers: await signRead(as, task, h.config.publicUrl) });
  };
  const errorOf = async (res: Response) => [res.status, ((await res.json()) as { error: string }).error];
  /** Every GET route with the member's read proof: nothing of the marks, no server error, and the status of each. */
  const sweep = async (when: string) => {
    const status = new Map<string, number>();
    for (const { path } of routePaths(h.app.routes, { tasks: [taskId], quotes: [quoteId], terms: [termsHash], agents: [h.agentId] })) {
      const res = await ask(path);
      status.set(path, res.status);
      assert.ok(res.status < 500, `${path} to a council member ${when}: ${res.status}`);
      assert.deepEqual(leaks(await res.text(), marks), [], `${path} to a council member ${when}`);
    }
    fresh();
    const said = await mcp(taskId, member);
    assert.deepEqual(leaks(said, marks), [], `MCP to a council member ${when}`);
    // task_status, read_report and read_step_one, in that order.
    const [, report, stepOne] = said.split("\n").map((line) => JSON.parse(line) as { content: { text: string }[]; isError?: boolean });
    const read = JSON.parse(stepOne!.content[0]!.text) as { verdict: { checks: { name: string; ok: boolean }[] }; delivery: { format: string; taskId: string } };
    assert.deepEqual([read.delivery.format, read.delivery.taskId, read.verdict.checks.find((c) => c.name === "step_one")?.ok], ["shipped-agents/delivery/v1", taskId, true], `read_step_one answers a council member with step one ${when}`);
    const tools = { report: report!.isError ? report!.content[0]!.text : null };
    fresh();
    assert.deepEqual(leaks(await a2a(taskId), marks), [], `A2A GetTask ${when}`);
    return { status, tools };
  };
  const task = `/v1/tasks/${taskId}`;
  const statusOf = (swept: Map<string, number>) => Object.fromEntries([task, `${task}/delivery`, `${task}/envelope`, `${task}/report`, `${task}/evidence/1`, `${task}/files`, `/v1/terms/${termsHash}`, `/v1/terms/${termsHash}/private`, `/v1/quotes/${quoteId}`].map((p) => [p, swept.get(p)]));
  const expected = { [task]: 200, [`${task}/delivery`]: 200, [`${task}/envelope`]: 200, [`${task}/report`]: 403, [`${task}/evidence/1`]: 403, [`${task}/files`]: 404, [`/v1/terms/${termsHash}`]: 200, [`/v1/terms/${termsHash}/private`]: 403, [`/v1/quotes/${quoteId}`]: 403 };

  const before = await sweep("before the release");
  assert.deepEqual(statusOf(before.status), expected);
  assert.match(before.tools.report ?? "", /^sealed: The report is sealed/, "read_report refuses it: sealed");
  assert.deepEqual(await errorOf(await ask(`${task}/report`)), [403, "sealed"]);
  assert.deepEqual(await errorOf(await ask(`/v1/terms/${termsHash}/private`)), [403, "not_a_party"]);

  h.store.tasks.update(taskId, { released_at: Math.floor(Date.now() / 1000) });
  const after = await sweep("after the release");
  assert.deepEqual(statusOf(after.status), expected);
  assert.match(after.tools.report ?? "", /^not_a_party: Only the client can read this report/, "read_report refuses it: not a party");
  assert.equal((await ask(`${task}/report`, buyer)).status, 200, "released to the client");
  for (const path of [`${task}/report`, `${task}/evidence/1`, `/v1/terms/${termsHash}/private`]) assert.deepEqual(await errorOf(await ask(path)), [403, "not_a_party"], path);

  const reviewed = await deliveredJob((await h.client()).address);
  assert.deepEqual(await errorOf(await ask(`/v1/tasks/${reviewed.taskId}/delivery`, member, reviewed.taskId)), [403, "not_a_party"]);
});

test("a read proof as Shipped's council service signs it is the one the desk takes from a member", async () => {
  // The same vector is in the council service's own tests: a published test key, never funded.
  const member = "0x19E7E376E7C213B7E7e7e46cc70A5dD086DAff2A";
  const headers = new Headers({ "x-wallet": member, "x-wallet-at": "1765450000", "x-wallet-signature": "0x8f9fd087cc752035bdd2a4ca046fe2b876e461ed800102f1e8e011b9d581ac33479af4eb47b7eb828ec39ee7487b7fd8b87f2b1dc4c9478ca05204b4bbc953cf1b" });
  const read = { taskId: "3f2c8a1e-5b7d-4c9e-8a2f-6d1b0e4c7a93", desk: "https://desk.shippedagents.com", parties: [(await h.client()).address], headers, what: "step one of this delivery", member: async (address: Address) => address === member };
  assert.equal(await partyOf(h.w.reads, { ...read, now: 1_765_450_000 }), member);
  await assert.rejects(partyOf(h.w.reads, { ...read, desk: "https://desk2.example", now: 1_765_450_000 }), /does not match/);
  await assert.rejects(partyOf(h.w.reads, { ...read, now: 1_765_450_301 }), /more than five minutes off/);
});

test("a run paid over x402 is released at delivery", async () => {
  const buyer = await h.client(10_000_000n);
  const run = await h.quote({ product: "run", client: buyer.address, docsUrl: "https://docs.example.com", brief: "Sign up from the docs and make one paid call." });
  const row = h.store.quotes.get(run.quoteId)!;
  h.store.tasks.add({ id: crypto.randomUUID(), product: "run", quote_id: row.id, engagement_id: null, agent_id: h.agentId, client: buyer.address, job_id: null, payment_key: null, signature: null, parent: null, brief: null, state: "working" });
  const taskId = h.store.tasks.forQuote(row.id)!.id;
  await h.deliver(taskId, { body: BODY });
  const res = await h.request(`/v1/tasks/${taskId}/report`, { headers: await signRead(buyer, taskId, h.config.publicUrl) });
  assert.equal(res.status, 200);
  assert.match(await res.text(), /Narwhal55ab/);
});
