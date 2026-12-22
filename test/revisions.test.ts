import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { concat, encodeAbiParameters, keccak256, numberToHex, pad, parseAbiItem, stringToBytes, type Hash, type Hex, type PrivateKeyAccount } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import type { BetaMessage, MessageCreateParamsBase } from "@anthropic-ai/sdk/resources/beta/messages/messages";
import { CallsError, DEEDS } from "@shippedcalls/sdk";
import type { Agent } from "../src/agents.ts";
import { createClient, describeState, ShippedError } from "../src/client.ts";
import { REVISING } from "../src/client/endings.ts";
import { DELIVERED_BEFORE } from "../src/revisions.ts";
import { checkDelivery, DELIVERY_V2 } from "../src/delivery.ts";
import { loopDriver, type MessagesApi } from "../src/model.ts";
import { revisionMessage } from "../src/signing.ts";
import { createWorker } from "../src/worker.ts";
import { until } from "./desk-world.ts";
import { hireWorld, type HireWorld } from "./hire-world.ts";

let h: HireWorld;
before(async () => {
  h = await hireWorld();
});
after(() => h.stop());

const postedJobs = new Map<string, { posted: { uri: string; hash: Hash; tx: Hash }[] }>();

const NOTE = "Give the source for each seller's monthly volume, and drop the two sellers on testnets.";
const deliver = (body: string) => ({ tool: "deliver", input: { summary: "Listed the five largest x402 sellers with sources.", body, stuck: [] } });

/**
 * The model, as a list of turns: a tool call, or a reply with no tool call. It answers the nth assistant turn of the
 * conversation with the nth entry, through the worker's own loop, and keeps every request it was sent.
 */
function model(turns: ({ tool: string; input: unknown } | string)[]) {
  const seen: MessageCreateParamsBase[] = [];
  const api: MessagesApi = {
    stream(params) {
      seen.push(structuredClone(params));
      const turn = params.messages.filter((m) => m.role === "assistant").length;
      const step = turns[turn] ?? "Done.";
      const content = typeof step === "string" ? [{ type: "text", text: step, citations: null }] : [{ type: "tool_use", id: `toolu_${turn}`, name: step.tool, input: step.input }];
      const message = { id: `msg_${turn}`, type: "message", role: "assistant", model: "scripted", content, stop_reason: typeof step === "string" ? "end_turn" : "tool_use", stop_sequence: null, stop_details: null, container: null, context_management: null, diagnostics: null, usage: { input_tokens: 0, output_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, cache_creation: null, server_tool_use: null, iterations: null } } as unknown as BetaMessage;
      return { finalMessage: async () => message };
    },
  };
  return { driver: loopDriver(api, { model: "scripted", effort: "high", maxTokens: 64_000, compactAt: 150_000 }), seen };
}

/**
 * A job quoted, accepted and set to work, on Shipped's registry as this anvil plays it: its state is what the test says,
 * and its evidence lands as the registry's event, refused once the job is no longer open, as the registry refuses it.
 */
async function hiredJob(visibility: "public" | "parties" = "parties") {
  const buyer = await h.client(20_000_000n);
  const reviewer = await h.client();
  const deadline = Math.floor(Date.now() / 1000) + 2 * 3600;
  const q = await h.quote({ product: "job", client: buyer.address, title: "Market scan", brief: "Find the five largest x402 sellers on Base and list them with sources.", amount: "10", deadline, reviewer: reviewer.address, visibility });
  const accepted = await h.post(`/v1/quotes/${q.quoteId}/accept`, { signature: await h.sign(buyer, q) });
  const taskId = ((await accepted.json()) as { task: { id: string } }).task.id;
  await until(() => h.store.tasks.get(taskId)!.state === "awaiting_funds", "the job to open");
  const job = { state: "in_progress", posted: [] as { uri: string; hash: Hash; tx: Hash }[], conceded: 0 };
  Object.assign(h.jobs.get(h.agentId)!, {
    get: async (id: string) => ({ id, state: job.state, funded: true, escrow: "11000000" }),
    owed: async () => "0",
    concede: async () => {
      job.conceded++;
      return { tx: { hash: `0x${"cc".repeat(32)}` } };
    },
    evidence: async (id: string, uri: string, hash: Hash) => {
      if (job.state !== "in_progress" && job.state !== "in_review") throw new CallsError("The job is not open.", "NotOpen");
      const data = concat([pad(numberToHex(BigInt(id)), { size: 32 }), encodeAbiParameters([{ type: "string" }, { type: "bytes32" }], [uri, hash])]);
      const tx = await h.chains.writer(h.agent).sendTransaction({ account: h.agent, chain: h.chains.chain, to: DEEDS, data });
      await h.w.reads.waitForTransactionReceipt({ hash: tx });
      job.posted.push({ uri, hash, tx });
      return { id, tx: { hash: tx } };
    },
  });
  postedJobs.set(h.store.tasks.get(taskId)!.job_id!, job);
  h.store.tasks.update(taskId, { state: "working" });
  return { buyer, reviewer, taskId, deadline, job };
}

const agent = () => ({ id: BigInt(h.agentId), row: h.store.agents.get(h.agentId)!, account: h.agent, shipped: { jobs: h.jobs.get(h.agentId) } }) as unknown as Agent;
const workerWith = (driver: ReturnType<typeof model>["driver"]) => {
  const worker = createWorker({ pause: null, config: h.config, chains: h.chains, store: h.store, pool: { get: () => agent(), all: () => [agent()] }, books: h.books, policy: h.policy, enclave: h.enclave, driver, skills: () => ({ prompt: "", active: [] }), products: () => [], hooks: h.desk.hooks, seatGate: () => ({ left: () => 0n, stop: () => null, release: () => {} }) });
  return {
    ...worker,
    async tick() {
      await worker.tick();
      for (const [id, job] of postedJobs) {
        const events = await h.chains.reads.getLogs({ address: DEEDS, event: parseAbiItem("event EvidencePosted(uint256 indexed deedId, address indexed by, string uri, bytes32 contentHash)"), args: { deedId: BigInt(id) }, fromBlock: 0n, toBlock: "latest" });
        job.posted.splice(0, job.posted.length, ...events.map((e) => ({ uri: e.args.uri!, hash: e.args.contentHash!, tx: e.transactionHash })));
      }
    },
  };
};
const clientFor = (wallet: PrivateKeyAccount) => createClient({ desk: "http://desk.test", chainId: 31337, rpc: h.w.url, wallet, fetch: h.fetcher(), maxWait: 1 });

/** A note as the desk takes it, signed by `by` as revision `n`, sent without the library's checks. */
async function send(taskId: string, by: PrivateKeyAccount, n: number, note = NOTE) {
  const at = Math.floor(Date.now() / 1000);
  const signature = await by.signMessage({ message: revisionMessage(taskId, n, h.config.publicUrl, at, note) });
  const res = await h.post(`/v1/tasks/${taskId}/revisions`, { note, wallet: by.address, at, signature });
  return { status: res.status, body: (await res.json()) as { error?: string; detail?: string; revisions?: { state: string; why: string | null; by: string }[] } };
}

const stepOneAt = async (taskId: string, path: string, reader: PrivateKeyAccount) => {
  const { signRead } = await import("../src/access.ts");
  return (await h.request(`/v1/tasks/${taskId}/${path}`, { headers: await signRead(reader, taskId, h.config.publicUrl) })).text();
};

test("a job's reviewer asks for a revision; the agent reads the note, delivers again, and the new step one verifies on chain while the first keeps its own address; notes the desk must not take are refused", async () => {
  const { buyer, reviewer, taskId, deadline, job } = await hiredJob();
  const progress = { tool: "job_evidence", input: { summary: "Looking for a fee table for each seller." } };
  const { driver, seen } = model([deliver("# Sellers\n\nFive sellers, with sources."), deliver("# Sellers\n\nThree sellers on Base, each volume with its source."), progress, "There is nothing more I can change.", "Nothing more.", deliver("# Sellers\n\nThree sellers, sources checked again.")]);
  const worker = workerWith(driver);
  const review = clientFor(reviewer);

  // Before step one is on the job, the desk takes no note, from the library or by hand.
  await assert.rejects(review.revise(taskId, NOTE), (e: unknown) => e instanceof ShippedError && e.code === "not_delivered");
  assert.deepEqual(await send(taskId, reviewer, 1).then((r) => [r.status, r.body.error]), [409, "not_delivered"]);

  await worker.tick();
  const first = h.store.tasks.get(taskId)!;
  assert.equal(first.state, "delivered");
  assert.equal(job.posted.length, 1);
  assert.equal(job.posted[0]!.uri, `${h.config.publicUrl}/v1/tasks/${taskId}/deliveries/1`);

  // Only the client and the reviewer wallet may ask; a stranger's note is refused and nothing is recorded.
  const stranger = privateKeyToAccount(generatePrivateKey());
  assert.deepEqual(await send(taskId, stranger, 1).then((r) => [r.status, r.body.error]), [403, "not_a_party"]);
  assert.deepEqual(await send(taskId, reviewer, 1, "x".repeat(2_001)).then((r) => [r.status, r.body.error]), [400, "bad_request"]);
  const forged = await send(taskId, reviewer, 2);
  assert.deepEqual([forged.status, forged.body.error], [401, "bad_signature"], "a signature for another revision number does not take");
  const view = (await review.task(taskId)).revisions!;
  assert.deepEqual([view.asked, view.left, view.working, view.until], [0, 3, false, deadline - 900 - 600]);

  // The reviewer's note, through the library: signed, taken, and shown on the task while the agent works on it.
  const sent = await review.revise(taskId, NOTE);
  assert.deepEqual(sent.revisions.map((r) => [r.n, r.by, r.note, r.state]), [[1, "reviewer", NOTE, "asked"]]);
  const waiting = await review.task(taskId);
  assert.equal(waiting.revisions!.working, true);
  assert.equal(describeState(waiting), REVISING);
  assert.deepEqual(await send(taskId, buyer, 2).then((r) => [r.status, r.body.error]), [409, "revision_under_way"], "one revision at a time");

  await worker.tick();
  // The agent read the note in the conversation it delivered from, after its first delivery.
  const round = seen.at(-1)!;
  const said = JSON.stringify(round.messages.at(-1));
  assert.ok(said.includes(NOTE), "the note reaches the model");
  assert.ok(round.messages.some((m) => m.role === "assistant" && JSON.stringify(m.content).includes("Five sellers, with sources.")), "in the conversation it delivered from");
  const second = h.store.tasks.get(taskId)!;
  assert.equal(second.state, "delivered");
  assert.notEqual(second.delivery, first.delivery, "a new step one is in force");
  assert.deepEqual(job.posted.map((p) => p.uri.split("/v1/tasks/")[1]), [`${taskId}/deliveries/1`, `${taskId}/deliveries/2`]);
  assert.equal(job.posted[1]!.hash, keccak256(stringToBytes(second.delivery!)));
  assert.deepEqual(checkDelivery(second.delivery!, second.report!, DELIVERY_V2), [], "the new step one binds the new report");
  const report = JSON.parse(second.report!) as { transcript: { type: string; note?: string; by?: string }[]; deliverable: { body: string } };
  assert.match(report.deliverable.body, /Three sellers on Base/);
  assert.deepEqual(report.transcript.filter((l) => l.type === "revision").map((l) => [l.by, l.note]), [["reviewer", NOTE]], "the note is in the work log the report seals");
  assert.equal(report.transcript.filter((l) => l.type === "deliver").length, 2);

  // The second delivery verifies against the chain, and each delivery's step one stays at its own address.
  const checked = await review.delivery(taskId, { allowUnattested: true });
  assert.deepEqual(checked.verdict.failures, [], JSON.stringify(checked.verdict.checks));
  assert.equal(checked.verdict.checks.find((c) => c.name === "evidence")?.ok, true);
  assert.equal(await stepOneAt(taskId, "deliveries/1", buyer), first.delivery);
  assert.equal(keccak256(stringToBytes(await stepOneAt(taskId, "deliveries/1", buyer))), job.posted[0]!.hash);
  assert.equal(await stepOneAt(taskId, "deliveries/2", buyer), second.delivery);
  assert.equal((await h.request(`/v1/tasks/${taskId}/deliveries/1`)).status, 401, "read like step one: a parties job's needs a read proof");
  const listed = await clientFor(buyer).revisions(taskId);
  assert.deepEqual(listed.revisions.map((r) => [r.n, r.state, r.evidenceTx]), [[1, "delivered", job.posted[1]!.tx]], "the client sees the note and what came of it");

  // A round that ends without a new delivery leaves the job as it was: never given up.
  assert.equal((await send(taskId, buyer, 2, "Add a table of fees.")).status, 201);
  await worker.tick();
  const kept = h.store.tasks.get(taskId)!;
  assert.deepEqual([kept.state, kept.delivery, kept.report], ["delivered", second.delivery, second.report]);
  assert.equal(job.conceded, 0);
  assert.equal(job.posted.length, 2, "nothing was posted on the job, interim evidence included: step one stays its latest evidence");
  assert.ok(JSON.stringify(seen.at(-1)!.messages).includes("evidence_closed"), "the agent is told why it cannot post progress");
  assert.equal((await review.delivery(taskId, { allowUnattested: true })).verdict.failures.length, 0, "and step one still verifies");
  const lapsed = (await clientFor(buyer).revisions(taskId)).revisions[1]!;
  assert.deepEqual([lapsed.by, lapsed.state], ["client", "lapsed"]);
  assert.match(lapsed.why!, /did not deliver again.*The delivery before it stands/);

  // The third is taken and delivered; a fourth is refused, whoever sends it.
  assert.equal((await send(taskId, reviewer, 3, "Check the sources again.")).status, 201);
  await worker.tick();
  assert.equal(job.posted.length, 3);
  assert.equal(keccak256(stringToBytes(h.store.tasks.get(taskId)!.delivery!)), job.posted[2]!.hash);
  assert.equal((await review.task(taskId)).revisions!.left, 0);
  assert.equal(await stepOneAt(taskId, "deliveries/1", buyer), first.delivery, "the first delivery keeps its address after a note that brought none");
  assert.equal(await stepOneAt(taskId, "deliveries/4", buyer), h.store.tasks.get(taskId)!.delivery);
  assert.equal(JSON.parse(await stepOneAt(taskId, "deliveries/3", buyer)).error, "not_found", "the note that lapsed brought no delivery");
  assert.deepEqual(await send(taskId, buyer, 4).then((r) => [r.status, r.body.error]), [409, "revisions_used"]);
  await assert.rejects(review.revise(taskId, NOTE), (e: unknown) => e instanceof ShippedError && e.code === "revisions_used");

  // Once the reviewer accepts, the report released is the delivery in force, and it verifies in full.
  h.store.tasks.update(taskId, { released_at: Math.floor(Date.now() / 1000) });
  const read = await review.report(taskId, { allowUnattested: true });
  assert.deepEqual(read.verdict.failures, [], JSON.stringify(read.verdict.checks));
  assert.equal(read.verdict.checks.find((c) => c.name === "delivery")?.ok, true);
  await worker.stop();
});

test("a public job keeps its original and revised previews private until acceptance and verifies only the latest", async () => {
  const { reviewer, taskId } = await hiredJob("public");
  const { driver } = model([deliver("# First draft\n\nFive sellers."), deliver("# Revised list\n\nThree sellers.")]);
  const worker = workerWith(driver);
  const review = clientFor(reviewer);
  const path = `/v1/tasks/${taskId}`;
  try {
    await worker.tick();
    const first = h.store.tasks.get(taskId)!.delivery!;
    assert.equal((await h.request(`${path}/deliveries/1`)).status, 401);
    await review.revise(taskId, NOTE);
    await worker.tick();
    const second = h.store.tasks.get(taskId)!.delivery!;
    assert.notEqual(second, first);
    for (const [route, document] of [["delivery", second], ["deliveries/1", first], ["deliveries/2", second]] as const) {
      assert.equal((await h.request(`${path}/${route}`)).status, 401, route);
      assert.equal(await stepOneAt(taskId, route, reviewer), document, route);
      assert.equal(JSON.parse(document).format, DELIVERY_V2);
    }
    const current = await review.delivery(taskId, { allowUnattested: true });
    assert.equal(current.delivery?.outline?.[0]?.heading, "Revised list");
    assert.deepEqual(current.verdict.failures, []);
    h.store.tasks.update(taskId, { delivery: first });
    const stale = await review.delivery(taskId, { allowUnattested: true });
    assert.ok(stale.verdict.failures.includes("evidence"), "a previous delivery still hashes to its own evidence, but is no longer in force");
    h.store.tasks.update(taskId, { delivery: second, released_at: Math.floor(Date.now() / 1000) });
    assert.equal(await (await h.request(`${path}/deliveries/1`)).text(), first);
    assert.equal(await (await h.request(`${path}/deliveries/2`)).text(), second);
  } finally {
    await worker.stop();
  }
});

test("a job delivered before the desk took notes takes none, and /delivery keeps serving the step one its evidence on chain names", async () => {
  const buyer = await h.client(20_000_000n);
  const reviewer = await h.client();
  const q = await h.quote({ product: "job", client: buyer.address, title: "Market scan", brief: "Find the five largest x402 sellers on Base and list them with sources.", amount: "10", deadline: Math.floor(Date.now() / 1000) + 2 * 3600, reviewer: reviewer.address });
  const accepted = await h.post(`/v1/quotes/${q.quoteId}/accept`, { signature: await h.sign(buyer, q) });
  const taskId = ((await accepted.json()) as { task: { id: string } }).task.id;
  await until(() => h.store.tasks.get(taskId)!.state === "awaiting_funds", "the job to open");
  await h.deliver(taskId, { body: "# Sellers\n\nFive sellers, with sources." });
  // Step one as the desk writes it, posted where a build before revisions posted it, and recorded as that build did.
  const task = h.store.tasks.get(taskId)!;
  const { hash } = h.desk.hooks.evidenceFor(task, task.report!);
  const uri = `${h.config.publicUrl}/v1/tasks/${taskId}/delivery`;
  const data = concat([pad(numberToHex(BigInt(task.job_id!)), { size: 32 }), encodeAbiParameters([{ type: "string" }, { type: "bytes32" }], [uri, hash as Hash])]);
  const tx = await h.chains.writer(h.agent).sendTransaction({ account: h.agent, chain: h.chains.chain, to: DEEDS, data });
  await h.w.reads.waitForTransactionReceipt({ hash: tx });
  h.runs.postedEvidence(taskId, tx);
  const stepOne = h.store.tasks.get(taskId)!.delivery!;

  const refused = await send(taskId, reviewer, 1);
  assert.deepEqual([refused.status, refused.body.error, refused.body.detail], [409, "not_revisable", DELIVERED_BEFORE]);
  assert.equal(await send(taskId, buyer, 1).then((r) => r.body.error), "not_revisable", "from the client too");
  assert.equal((await clientFor(reviewer).task(taskId)).revisions, null, "the task offers no notes");
  await assert.rejects(clientFor(reviewer).revise(taskId, NOTE), (e: unknown) => e instanceof ShippedError && e.code === "not_revisable");

  // The address on chain still serves the bytes its hash covers, and step one verifies against it.
  assert.equal(await stepOneAt(taskId, "delivery", buyer), stepOne);
  assert.equal(keccak256(stringToBytes(await stepOneAt(taskId, "delivery", buyer))), hash);
  const checked = await clientFor(reviewer).delivery(taskId, { allowUnattested: true });
  assert.deepEqual(checked.verdict.failures, [], JSON.stringify(checked.verdict.checks));
  assert.equal(h.store.tasks.get(taskId)!.delivery, stepOne);
});

test("a note is refused once the agent no longer has time before the deadline, and after it; a round the job was ruled on first ends with the delivery before it in force", async () => {
  const { buyer, reviewer, taskId, deadline, job } = await hiredJob();
  const { driver } = model([deliver("# Sellers\n\nFive sellers, with sources."), deliver("# Sellers\n\nNever taken.")]);
  const worker = workerWith(driver);
  await worker.tick();
  const delivered = h.store.tasks.get(taskId)!;

  // The reviewer accepts while the note waits for the agent: the round ends, and nothing is posted.
  assert.equal((await send(taskId, buyer, 1)).status, 201);
  job.state = "paid";
  await worker.tick();
  const after = h.store.tasks.get(taskId)!;
  assert.equal(after.delivery, delivered.delivery);
  assert.equal(job.posted.length, 1);
  const [ended] = (await clientFor(reviewer).revisions(taskId)).revisions;
  assert.deepEqual([ended!.state, ended!.why], ["lapsed", "The job was ruled on before the agent delivered again, so the ruling is on the delivery before it."]);
  job.state = "in_progress";
  h.store.db.prepare("update tasks set state = 'delivered', outcome = null where id = ?").run(taskId);

  const until = deadline - 900 - 600;
  await h.travel(until - Math.floor(Date.now() / 1000) + 5);
  const late = await send(taskId, reviewer, 2);
  assert.deepEqual([late.status, late.body.error], [409, "too_late"]);
  assert.match(late.body.detail!, /takes notes until/);
  await h.travel(deadline - Math.floor(Date.now() / 1000) + 5);
  const past = await send(taskId, reviewer, 2);
  assert.deepEqual([past.status, past.body.error], [409, "past_deadline"]);
  await assert.rejects(clientFor(reviewer).revise(taskId, NOTE), (e: unknown) => e instanceof ShippedError && e.code === "too_late");
  await worker.stop();
});
