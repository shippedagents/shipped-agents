import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { concat, keccak256, stringToBytes, stringToHex, zeroHash } from "viem";
import { canonical } from "@shippedcalls/sdk";
import { signRead } from "../src/access.ts";
import { createClient } from "../src/client.ts";
import { checkDelivery, deliveryOf, outcomeOf, sectionsOf, type DeliveryDocument } from "../src/delivery.ts";
import { termsOf } from "../src/quote.ts";
import { transcript } from "../src/transcript.ts";
import { until } from "./desk-world.ts";
import { hireWorld, type HireWorld } from "./hire-world.ts";

// Words that sit only in what step one must not show: a request's body, an answer, a stuck point's text, a payment's
// purpose and the agent's own summary, where an agent puts its best finding.
const MARKS = { body: "Pangolin31aa", answer: "Tapir77bc", stuck: "Kiwi90de", purpose: "Dugong12ef", summary: "Narwhal44ab", path: "Okapi55ff", site: "wallaby66gh" };

const dir = mkdtempSync(join(tmpdir(), "sa-delivery-"));
after(() => rmSync(dir, { recursive: true, force: true }));

/**
 * A report as the worker stores it: two requests and an answer each, a fetched page, two calls paid over x402 (one
 * answered with a success, one with an error) unless told not to, one payment and a stuck point.
 */
function reportWith({ salt = null as `0x${string}` | null, paidCalls = true, stuck = [`The signup page asked for a phone: ${MARKS.stuck}.`], payments = [{ mark: "commissioned", product: null, chainId: 4663, amount: "1000000", asset: "0x0000000000000000000000000000000000000001", to: "0x00000000000000000000000000000000000000a1", via: null, purpose: `Quote ${MARKS.purpose}`, tx: `0x${"ab".repeat(32)}`, status: "settled" }] } = {}) {
  const tx = transcript(join(dir, `${crypto.randomUUID()}.jsonl`), { now: () => 1_800_000_000 });
  tx.add({ type: "brief", text: "Sign up and make a first paid call." });
  tx.add({ type: "tool_call", id: "c1", name: "http_request", input: { url: "https://api.example.com/v1/signup?ref=x", method: "POST", body: MARKS.body, purpose: "Sign up" } });
  tx.add({ type: "tool_result", id: "c1", name: "http_request", ok: true, output: { status: 201, body: MARKS.answer } });
  tx.add({ type: "tool_call", id: "c2", name: "http_request", input: { url: `https://api.example.com/v1/sellers/${MARKS.path}`, purpose: "First call" } });
  tx.add({ type: "tool_result", id: "c2", name: "http_request", ok: false, output: { status: 402 } });
  tx.add({ type: "server_tool", name: "web_fetch", input: { url: `https://${MARKS.site}.example/start` }, output: { text: MARKS.answer } });
  tx.add({ type: "tool_call", id: "c3", name: "notes_write", input: { name: "plan", text: "Pay, then deliver." } });
  if (paidCalls) {
    const paid = { amount: "0.25 USDG", chain: "Robinhood Chain", to: "0x00000000000000000000000000000000000000a1", mark: "commissioned", status: "settled", tx: `0x${"cd".repeat(32)}` };
    tx.add({ type: "tool_call", id: "c4", name: "http_request", input: { url: "https://api.example.com/v1/quote?pair=ETH", purpose: "Paid call" } });
    tx.add({ type: "tool_result", id: "c4", name: "http_request", ok: true, output: { status: 200, body: MARKS.answer, paid } });
    tx.add({ type: "tool_call", id: "c5", name: "http_request", input: { url: "https://api.example.com/v1/quote", purpose: "Paid call again" } });
    tx.add({ type: "tool_result", id: "c5", name: "http_request", ok: true, output: { status: 502, body: MARKS.answer, paid } });
  }
  const deliverable = { format: "shipped-agents/deliverable/v1", heading: "Delivered", taskId: "6f1c0b8e-1111-4111-8111-111111111111", product: "job", agentId: "12", agentWallet: "0x00000000000000000000000000000000000000c2", client: "0x00000000000000000000000000000000000000c1", engagementId: "7", jobId: "101", termsHash: `0x${"11".repeat(32)}`, summary: `The docs say 0.10 and the API asks 0.75: ${MARKS.summary}.`, body: `# Result\n\n${MARKS.answer}`, stuck, payments, transcriptHead: tx.head(), ledgerHead: zeroHash, deliveredAt: 1_800_000_100 };
  const deliverableHash = keccak256(stringToBytes(canonical(deliverable)));
  tx.add({ type: "deliver", deliverable: deliverableHash });
  return canonical({ format: "shipped-agents/report/v1", deliverable, deliverableHash, transcript: tx.lines(), attestation: { type: "dev", quote: null, attestation: null, reportData: zeroHash }, ...(salt ? { salt } : {}) });
}

test("step one counts each checklist section from the report, binds each by its hash, and shows nothing the agent wrote", () => {
  const report = reportWith();
  const doc = deliveryOf(report, 1_800_000_200);
  assert.deepEqual(doc.counts, { requests: 5, payments: 1, stuck: 1, endpoints: 4, origins: 2 }, "four calls and a fetched page on two sites; notes are no request");
  assert.deepEqual(sectionsOf(JSON.parse(report)).endpoints, ["GET https://api.example.com/v1/quote", `GET https://api.example.com/v1/sellers/${MARKS.path}`, `GET https://${MARKS.site}.example/start`, "POST https://api.example.com/v1/signup"], "the sealed section holds each endpoint once, with no query");
  assert.doesNotMatch(canonical(doc), /api\.example\.com|https:/, "step one names no site the agent visited: on a brief that asks which vendors there are, they are the answer");
  assert.deepEqual(doc.delivered, { at: 1_800_000_100, deadline: 1_800_000_200 });
  assert.deepEqual(doc.outcome, { onTime: true, settled: [{ chainId: 4663, asset: "0x0000000000000000000000000000000000000001", amount: "1000000", payments: 1 }], paidCalls: { paid: 2, succeeded: 1 } }, "the desk read each paid call's own answer");
  assert.ok(!("result" in doc), "no line by the agent");
  assert.deepEqual(doc.payments.map((p) => [p.amount, p.to, p.tx]), [["1000000", "0x00000000000000000000000000000000000000a1", `0x${"ab".repeat(32)}`]]);
  assert.equal(doc.report.hash, keccak256(stringToBytes(report)));
  for (const [what, mark] of Object.entries(MARKS)) assert.ok(!canonical(doc).includes(mark), `step one holds no ${what}`);
  assert.deepEqual(checkDelivery(canonical(doc), report), [], "and the report holds every count it shows");
  assert.equal(deliveryOf(report, 1_800_000_050).outcome.onTime, false, "a delivery after the deadline says so");
  assert.equal(deliveryOf(report, null).outcome.onTime, null, "and terms with no deadline give no answer");
  const unpaid = deliveryOf(reportWith({ paidCalls: false }), 1_800_000_200).outcome;
  assert.ok(!("paidCalls" in unpaid), "with no paid call, the record cannot say which worked, so the field is left out");
  assert.deepEqual(deliveryOf(reportWith({ payments: [] }), 1_800_000_200).outcome.settled, [], "nothing settled, nothing summed");
});

test("a step one whose count of sites the report does not bear out fails the check", () => {
  const report = reportWith();
  const doc = deliveryOf(report, 1_800_000_200);
  assert.deepEqual(checkDelivery(canonical({ ...doc, counts: { ...doc.counts, origins: 3 } }), report), ["Step one counts 3 origins, and the report's requests went to 2."]);
});

test("each section's hash is salted with the report's own salt, so a short section cannot be confirmed by a guess", () => {
  const salt = `0x${"5a".repeat(32)}` as const;
  const report = reportWith({ salt });
  const doc = deliveryOf(report, 1_800_000_200);
  const sections = sectionsOf(JSON.parse(report));
  const guess = keccak256(stringToBytes(canonical(sections.stuck)));
  assert.notEqual(doc.sections.stuck, guess, "the stuck line, guessed right, does not give step one's hash without the salt");
  assert.equal(doc.sections.stuck, keccak256(concat([salt, stringToHex(canonical(sections.stuck))])));
  assert.deepEqual(checkDelivery(canonical(doc), report), [], "the released report carries the salt, so the check recomputes every hash");
  assert.ok(!canonical(doc).includes("5a5a5a"), "step one does not carry the salt");
  const other = reportWith({ salt: `0x${"6b".repeat(32)}` });
  assert.match(checkDelivery(canonical(doc), other).join(" "), /stuck section does not hash to the hash step one holds/);
});

test("a report that differs from its step one fails the check, naming the section", () => {
  const doc = canonical(deliveryOf(reportWith(), 1_800_000_200));
  const problems = (report: string) => checkDelivery(doc, report).join(" ");
  assert.match(problems(reportWith({ stuck: [] })), /stuck section does not hash to the hash step one holds for it\. Step one counts 1 stuck, and the report holds 0\./);
  assert.match(problems(reportWith({ payments: [] })), /payments section does not hash/);
  assert.match(problems(reportWith({ paidCalls: false })), /The report's record does not give the outcome step one shows\./);
  assert.equal(problems(`${reportWith()} `), "The report does not hash to the report hash step one holds.", "served with a byte more, it is not the report step one binds, whatever it counts");
  const edited = JSON.parse(doc) as DeliveryDocument;
  assert.match(checkDelivery(canonical({ ...edited, counts: { ...edited.counts, requests: 9 } }), JSON.stringify(JSON.parse(reportWith()))).join(" "), /Step one counts 9 requests, and the report holds 5\./);
});

let h: HireWorld;
before(async () => {
  h = await hireWorld();
});
after(() => h.stop());

test("a job delivered in two steps posts step one's hash as its evidence and serves step one by the report's reading rule", async () => {
  const buyer = await h.client(20_000_000n);
  const reviewer = await h.client();
  const stranger = await h.client();
  const deadline = Math.floor(Date.now() / 1000) + 2 * 3600;
  const q = await h.quote({ product: "job", client: buyer.address, title: "Market scan", brief: "Find the five largest x402 sellers on Base and list them with sources.", amount: "10", deadline, reviewer: reviewer.address });
  const accepted = await h.post(`/v1/quotes/${q.quoteId}/accept`, { signature: await h.sign(buyer, q) });
  const taskId = ((await accepted.json()) as { task: { id: string } }).task.id;
  await until(() => h.store.tasks.get(taskId)!.state === "awaiting_funds", "the job to open");
  h.fundJob();
  await h.deliver(taskId, { payments: [await h.pay(stranger.address, 250_000n)] });
  assert.equal((await h.request(`/v1/tasks/${taskId}/delivery`)).status, 404, "nothing before the evidence is made");
  await h.postDelivered(taskId);

  const task = h.store.tasks.get(taskId)!;
  const evidence = h.desk.hooks.evidenceFor(task, task.report!);
  assert.equal(evidence.uri, `${h.config.publicUrl}/v1/tasks/${taskId}/deliveries/1`, "the evidence names the first delivery's own address");
  assert.equal(evidence.hash, keccak256(stringToBytes(task.delivery!)), "the job's evidence is step one's hash");
  const view = (await (await h.request(`/v1/tasks/${taskId}`)).json()) as { delivery: string | null };
  assert.equal(view.delivery, `${h.config.publicUrl}/v1/tasks/${taskId}/delivery`);

  assert.equal((await h.request(`/v1/tasks/${taskId}/delivery`)).status, 401, "a parties job's step one needs a read proof");
  assert.equal((await h.request(`/v1/tasks/${taskId}/delivery`, { headers: await signRead(stranger, taskId, h.config.publicUrl) })).status, 403);
  for (const party of [buyer, reviewer]) {
    const served = await h.request(`/v1/tasks/${taskId}/delivery`, { headers: await signRead(party, taskId, h.config.publicUrl) });
    assert.equal(served.status, 200);
    assert.equal(await served.text(), task.delivery);
  }
  const doc = JSON.parse(task.delivery!) as DeliveryDocument;
  assert.equal(doc.counts.payments, 1);
  const salt = (JSON.parse(task.report!) as { salt?: string }).salt;
  assert.match(salt ?? "", /^0x[0-9a-f]{64}$/, "the sealed report keeps the salt its step one's hashes are salted with");
  assert.notEqual(doc.sections.payments, keccak256(stringToBytes(canonical(sectionsOf(JSON.parse(task.report!)).payments))));
  assert.equal(doc.delivered.deadline, deadline);

  // The reviewer rules on step one: the client checks its hash is the job's evidence and its payments are on chain.
  const reading = createClient({ desk: h.config.publicUrl, chainId: 31337, rpc: h.w.url, wallet: reviewer, fetch: h.fetcher(), maxWait: 1 });
  const stepOne = await reading.delivery(taskId);
  const checked = (name: string) => stepOne.verdict.checks.find((c) => c.name === name);
  assert.ok(checked("evidence")?.ok, checked("evidence")?.detail);
  assert.match(checked("evidence")!.detail, /is this step one's hash/);
  assert.ok(checked("payments")?.ok, checked("payments")?.detail);

  // Once the worker reads the acceptance on chain, the report is released and held to step one.
  h.store.tasks.update(taskId, { released_at: Math.floor(Date.now() / 1000) });
  const read = await reading.report(taskId, { allowUnattested: true });
  const check = (name: string) => read.verdict.checks.find((c) => c.name === name);
  assert.ok(check("delivery")?.ok, check("delivery")?.detail);
  assert.ok(check("evidence")?.ok, check("evidence")?.detail);
});

test("a run, and a job whose terms predate v2, are delivered whole with no step one", async () => {
  const buyer = await h.client(10_000_000n);
  const run = await h.quote({ product: "run", client: buyer.address, docsUrl: "https://docs.example.com", brief: "Sign up from the docs and make one paid call.", visibility: "public" });
  const row = h.store.quotes.get(run.quoteId)!;
  h.store.tasks.add({ id: crypto.randomUUID(), product: "run", quote_id: row.id, engagement_id: null, agent_id: h.agentId, client: buyer.address, job_id: null, payment_key: null, signature: null, parent: null, brief: null, state: "working" });
  const taskId = h.store.tasks.forQuote(row.id)!.id;
  await h.deliver(taskId);
  const task = h.store.tasks.get(taskId)!;
  assert.equal(h.desk.hooks.evidenceFor({ ...task, job_id: "1" }, task.report!).uri, `${h.config.publicUrl}/v1/tasks/${taskId}/report`);
  assert.equal(h.store.tasks.get(taskId)!.delivery, null);
  const none = await h.request(`/v1/tasks/${taskId}/delivery`);
  assert.equal(none.status, 404);
  assert.match(await none.text(), /delivered whole, with no step one/);

  // A job quoted before v2, its row as that desk wrote it: the envelope stays its evidence, as its client signed for.
  const reviewer = await h.client();
  const q = await h.quote({ product: "job", client: buyer.address, title: "Gas report", brief: "A one-page report on median gas for the past week, with sources.", amount: "10", deadline: Math.floor(Date.now() / 1000) + 2 * 3600, reviewer: reviewer.address });
  const quoted = h.store.quotes.get(q.quoteId)!;
  const { private: _hash, ...words } = termsOf(quoted);
  const document = canonical({ ...words, format: "shipped-agents/terms/v1" });
  h.store.db.prepare("update quotes set terms = ?, terms_hash = ?, private = null where id = ?").run(document, keccak256(stringToBytes(document)), q.quoteId);
  const jobTask = crypto.randomUUID();
  h.store.tasks.add({ id: jobTask, product: "job", quote_id: q.quoteId, engagement_id: "1", agent_id: h.agentId, client: buyer.address, job_id: "1", payment_key: null, signature: null, parent: null, brief: null, state: "working" });
  await h.deliver(jobTask);
  const old = h.store.tasks.get(jobTask)!;
  assert.equal(h.desk.hooks.evidenceFor(old, old.report!).uri, `${h.config.publicUrl}/v1/tasks/${jobTask}/envelope`);
  assert.equal(h.store.tasks.get(jobTask)!.delivery, null);
});

test("step one sums a payment the chain shows used with the settled ones; a report made before the status holds none", () => {
  const payment = (status: string, amount: string) => ({ mark: "earned", product: null, chainId: 4663, amount, asset: "0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168", to: "0x00000000000000000000000000000000000000b1", tx: null, status });
  const report = (payments: ReturnType<typeof payment>[]) => ({ deliverable: { payments, deliveredAt: 1 }, transcript: [] }) as unknown as Parameters<typeof outcomeOf>[0];
  assert.deepEqual(outcomeOf(report([payment("settled", "1000000"), payment("used", "2000000"), payment("sent", "4000000")]), null).settled, [{ chainId: 4663, asset: "0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168", amount: "3000000", payments: 2 }]);
  assert.deepEqual(outcomeOf(report([payment("settled", "1000000"), payment("sent", "4000000")]), null).settled, [{ chainId: 4663, asset: "0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168", amount: "1000000", payments: 1 }], "an earlier report's figure is what its step one showed");
});
