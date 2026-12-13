import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { decodeFunctionData, hashTypedData, keccak256, parseAbi, stringToBytes, zeroHash, type Address, type Hex, type PrivateKeyAccount } from "viem";
import { canonical } from "@shippedcalls/sdk";
import { readMessage, signRead, signedBy, signedEngagement } from "../src/access.ts";
import { openEnclave } from "../src/enclave.ts";
import { checkReport, PRIVATE_SUMMARY } from "../src/envelope.ts";
import type { Terms } from "../src/quote.ts";
import type { TaskRow } from "../src/store.ts";
import { transcript } from "../src/transcript.ts";
import { deskWorld, type DeskWorld } from "./desk-world.ts";

let d: DeskWorld;
let agentId: string;
const dir = mkdtempSync(join(tmpdir(), "sa-reports-"));

before(async () => {
  d = await deskWorld();
  agentId = await d.addAgent("pool");
});
after(() => d.stop());

const deadline = () => Math.floor(Date.now() / 1000) + 2 * 3600;
const job = (client: Address, reviewer: string, extra: Record<string, unknown> = {}) => ({ product: "job", client, title: "Market scan", brief: "Find the five largest x402 sellers on Base and list them with sources.", amount: "10", deadline: deadline(), reviewer, ...extra });

/** A report built the way the worker builds one: deliverable, transcript chain, attestation over both heads. */
async function reportFor(task: TaskRow, terms: Terms) {
  const enclave = await openEnclave({ dataDir: dir, dev: true });
  const tx = transcript(join(dir, `${task.id}.jsonl`));
  tx.add({ type: "brief", text: terms.brief });
  const deliverable = { format: "shipped-agents/deliverable/v1", heading: "Market scan", taskId: task.id, product: task.product, agentId: task.agent_id, agentWallet: terms.agentWallet, client: task.client, engagementId: task.engagement_id, jobId: task.job_id, termsHash: "0x00", summary: "Five sellers, with sources.", body: "# The confidential body", stuck: [], payments: [], transcriptHead: tx.head(), ledgerHead: zeroHash, deliveredAt: Math.floor(Date.now() / 1000) };
  const deliverableHash = keccak256(stringToBytes(canonical(deliverable)));
  tx.add({ type: "deliver", deliverable: deliverableHash });
  const reportData = keccak256(stringToBytes(canonical({ deliverableHash, transcriptHead: tx.head() })));
  return canonical({ format: "shipped-agents/report/v1", deliverable, deliverableHash, transcript: tx.lines(), attestation: { ...(await enclave.attest(reportData)), reportData } });
}

/**
 * A task delivered with its report released, as a job's is once its acceptance is on chain: these tests read the report
 * under its reading rule. Sealing until the acceptance is tested in test/release.test.ts.
 */
async function delivered(request: Record<string, unknown>) {
  const q = await d.quote(request);
  const terms = q.terms as unknown as Terms;
  const id = randomUUID();
  d.store.tasks.add({ id, product: terms.product, quote_id: q.quoteId, engagement_id: "1", agent_id: agentId, client: terms.client, job_id: terms.product === "job" ? "42" : null, payment_key: null, signature: null, parent: null, brief: null, state: "working" });
  const task = d.store.tasks.get(id)!;
  const report = await reportFor(task, terms);
  d.store.tasks.update(id, { state: "delivered", report, released_at: Math.floor(Date.now() / 1000) });
  return { task: d.store.tasks.get(id)!, terms, report };
}

const read = async (taskId: string, signer?: PrivateKeyAccount, at?: number) => d.request(`/v1/tasks/${taskId}/report`, { headers: signer ? await signRead(signer, taskId, d.config.publicUrl, at) : {} });

test("a parties job posts step one as its evidence, and serves its envelope to anyone: public, without the body", async () => {
  const client = await d.client();
  const reviewer = await d.client();
  const { task, terms, report } = await delivered(job(client.address, reviewer.address));
  assert.equal(terms.visibility, "parties");
  const evidence = d.desk.hooks.evidenceFor(task, report);
  assert.equal(evidence.uri, `http://desk.test/v1/tasks/${task.id}/deliveries/1`);
  assert.equal(evidence.hash, keccak256(stringToBytes(d.store.tasks.get(task.id)!.delivery!)), "the hash on the job is step one's");
  const res = await d.request(`/v1/tasks/${task.id}/envelope`);
  assert.equal(res.status, 200);
  const envelope = await res.text();
  assert.ok(!envelope.includes("confidential body"));
  assert.equal(JSON.parse(envelope).summary, PRIVATE_SUMMARY, "a private hire's envelope carries the fixed line, never the agent's summary");
  assert.equal((JSON.parse(report) as { deliverable: { summary: string } }).deliverable.summary, "Five sellers, with sources.", "which its parties read in the report");
  assert.equal(JSON.parse(envelope).reportHash, keccak256(stringToBytes(report)));
  assert.deepEqual(checkReport(report, envelope), [], "the full report checks out against the envelope");
  assert.ok(checkReport(report.replace("confidential", "edited"), envelope).length > 0, "an edited report does not");
});

test("a parties report is served to the client and the reviewer only, on a fresh signature", async () => {
  const client = await d.client();
  const reviewer = await d.client();
  const stranger = await d.client();
  const { task, report } = await delivered(job(client.address, reviewer.address));

  const unsigned = await read(task.id);
  assert.equal(unsigned.status, 401);
  const asked = (await unsigned.json()) as { error: string; detail: string };
  assert.equal(asked.error, "signature_required");
  assert.match(asked.detail, /^Only the client and the reviewer can read this report\. Sign .* with the client or reviewer wallet \(personal_sign\)/);
  const refused = await read(task.id, stranger);
  assert.deepEqual([refused.status, await refused.json()], [403, { error: "not_a_party", detail: "Only the client and the reviewer can read this report." }]);
  for (const party of [client, reviewer]) {
    const res = await read(task.id, party);
    assert.equal(res.status, 200);
    assert.equal(await res.text(), report);
    assert.equal(res.headers.get("cache-control"), "private, no-store");
  }
  assert.equal((await read(task.id, client, Math.floor(Date.now() / 1000) - 900)).status, 401, "a signature older than five minutes is refused");
  const other = await signRead(client, randomUUID(), d.config.publicUrl);
  assert.equal((await d.request(`/v1/tasks/${task.id}/report`, { headers: other })).status, 401, "a signature for another task does not open this one");

  const status = (await (await d.request(`/v1/tasks/${task.id}`)).json()) as { visibility: string; report: string; envelope: string };
  assert.equal(status.visibility, "parties");
  assert.equal(status.report, `http://desk.test/v1/tasks/${task.id}/report`);
  assert.equal(status.envelope, `http://desk.test/v1/tasks/${task.id}/envelope`);
});

test("a parties run's report is the client's alone, and its refusals name no reviewer", async () => {
  const client = await d.client();
  const stranger = await d.client();
  const { task, report } = await delivered({ product: "run", client: client.address, docsUrl: "https://docs.example.com", brief: "Sign up from the docs and make one paid call.", visibility: "parties" });
  const unsigned = (await (await read(task.id)).json()) as { detail: string };
  assert.match(unsigned.detail, /^Only the client can read this report\. Sign .* with the client wallet \(personal_sign\)/);
  const refused = await read(task.id, stranger);
  assert.deepEqual([refused.status, await refused.json()], [403, { error: "not_a_party", detail: "Only the client can read this report." }]);
  assert.equal(await (await read(task.id, client)).text(), report);
});

test("a run is its client's alone by default and public when asked, and so is a job Shipped's council reviews", async () => {
  const client = await d.client();
  const own = await delivered({ product: "run", client: client.address, docsUrl: "https://docs.example.com", brief: "Sign up from the docs and make one paid call." });
  assert.equal((await read(own.task.id)).status, 401, "a run's report needs its client's read proof unless it was made public");
  const { task, report } = await delivered({ product: "run", client: client.address, docsUrl: "https://docs.example.com", brief: "Sign up from the docs and make one paid call.", visibility: "public" });
  const res = await read(task.id);
  assert.equal(res.status, 200);
  assert.equal(await res.text(), report);
  assert.equal(d.desk.hooks.evidenceFor(task, report).uri, `http://desk.test/v1/tasks/${task.id}/report`);

  assert.equal(((await d.quote(job(client.address, "council"))).terms as unknown as Terms).visibility, "parties", "the council reads step one with its members' keys");
  assert.equal(((await d.quote(job(client.address, "council", { visibility: "public" }))).terms as unknown as Terms).visibility, "public");

});

test("a smart account's signature is checked through the chain, and an unreachable chain is not a refusal", async () => {
  const wallet = "0x00000000000000000000000000000000000000a1";
  const message = readMessage("t", "https://desk.test", 1);
  const signature = `0x${"12".repeat(65)}` as const;
  const account = { getCode: async () => "0x6080" as const };
  assert.equal(await signedBy({ ...account, verifyMessage: async () => true } as never, wallet, message, signature), true);
  assert.equal(await signedBy({ ...account, verifyMessage: async () => false } as never, wallet, message, signature), false);
  await assert.rejects(signedBy({ ...account, verifyMessage: async () => Promise.reject(new Error("fetch failed")) } as never, wallet, message, signature), { code: "chain_unavailable", status: 503 });
});

test("an Engagement signature is taken exactly as the Engagement Registry takes it", async () => {
  const typed = { domain: { name: "EngagementRegistry", version: "1", chainId: 31337, verifyingContract: "0x00000000000000000000000000000000000000e1" }, types: { Note: [{ name: "text", type: "string" }] }, primaryType: "Note", message: { text: "hire" } } as const;
  const undeployed = "0x00000000000000000000000000000000000000b1";
  const wrapped = `0x${"00".repeat(96)}${"12".repeat(65)}${"6492".repeat(16)}` as Hex;
  const nothing = { getCode: async () => undefined, call: async () => assert.fail("an account with no code is never asked") };
  assert.equal(await signedEngagement(nothing as never, undeployed, typed, wrapped), false, "an ERC-6492 signature of an account not deployed yet");

  const deployed = "0x00000000000000000000000000000000000000b2";
  const signature = `0x${"34".repeat(80)}` as Hex;
  const asked: { hash: Hex; signature: Hex }[] = [];
  const account = (answer: () => Promise<{ data?: Hex }>) => ({
    getCode: async () => "0x6080" as const,
    call: async ({ data }: { data: Hex }) => {
      const { args } = decodeFunctionData({ abi: parseAbi(["function isValidSignature(bytes32 hash, bytes signature) view returns (bytes4)"]), data });
      asked.push({ hash: args[0], signature: args[1] });
      return answer();
    },
  });
  assert.equal(await signedEngagement(account(async () => ({ data: `0x1626ba7e${"0".repeat(56)}` })) as never, deployed, typed, signature), true);
  assert.deepEqual(asked[0], { hash: hashTypedData(typed), signature }, "ERC-1271 with the digest and the signature as sent");
  assert.equal(await signedEngagement(account(async () => ({ data: "0x1626ba7e" })) as never, deployed, typed, signature), false, "an answer shorter than a word");
  assert.equal(await signedEngagement(account(async () => ({ data: `0xffffffff${"0".repeat(56)}` })) as never, deployed, typed, signature), false);
  assert.equal(await signedEngagement(account(async () => Promise.reject(new Error("Execution reverted for an unknown reason."))) as never, deployed, typed, signature), false);
  await assert.rejects(signedEngagement(account(async () => Promise.reject(new Error("fetch failed"))) as never, deployed, typed, signature), { code: "chain_unavailable", status: 503 });
});

test("a plain wallet's wrong signature is refused without asking the chain to check it, also while the chain is down", async () => {
  const wallet = "0x00000000000000000000000000000000000000a2";
  const message = readMessage("t", "https://desk.test", 1);
  const signature = `0x${"12".repeat(65)}` as const;
  const calls: string[] = [];
  let up = true;
  const reads = {
    getCode: async () => (calls.push("getCode"), up ? undefined : Promise.reject(new Error("fetch failed"))),
    verifyMessage: async () => (calls.push("verifyMessage"), Promise.reject(new Error("fetch failed"))),
  };
  assert.equal(await signedBy(reads as never, wallet, message, signature), false);
  up = false;
  assert.equal(await signedBy(reads as never, wallet, message, signature), false, "the wallet is known to hold no code");
  assert.deepEqual(calls, ["getCode"], "one look at the code, and never a verification call");
  await assert.rejects(signedBy(reads as never, "0x00000000000000000000000000000000000000a3", message, signature), { code: "chain_unavailable", status: 503 }, "an address not seen before cannot be told apart while the chain is down");
});

test("interim evidence the agent posted is served byte for byte, under the report's rule", async () => {
  const client = await d.client();
  const reviewer = await d.client();
  const stranger = await d.client();
  const { task } = await delivered(job(client.address, reviewer.address));
  const document = canonical({ format: "shipped-agents/interim-evidence/v1", taskId: task.id, jobId: "42", agentId, n: 1, summary: "Halfway: three sellers found.", url: null, at: 1 });
  d.interim.set(`${task.id}:1`, document);
  assert.equal((await d.request(`/v1/tasks/${task.id}/evidence/1`)).status, 401);
  assert.equal((await d.request(`/v1/tasks/${task.id}/evidence/1`, { headers: await signRead(stranger, task.id, d.config.publicUrl) })).status, 403);
  const res = await d.request(`/v1/tasks/${task.id}/evidence/1`, { headers: await signRead(reviewer, task.id, d.config.publicUrl) });
  assert.equal(res.status, 200);
  assert.equal(await res.text(), document);
  assert.equal((await d.request(`/v1/tasks/${task.id}/evidence/2`, { headers: await signRead(reviewer, task.id, d.config.publicUrl) })).status, 404);
  assert.equal((await d.request(`/v1/tasks/${task.id}/evidence/0`)).status, 404);

  const run = await delivered({ product: "run", client: client.address, docsUrl: "https://docs.example.com", brief: "Sign up from the docs and make one paid call.", visibility: "public" });
  d.interim.set(`${run.task.id}:1`, document);
  assert.equal((await d.request(`/v1/tasks/${run.task.id}/evidence/1`)).status, 200, "a public task's evidence is public");
});
