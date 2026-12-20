import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { PrivateKeyAccount } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { signRead } from "../src/access.ts";
import { PRIVATE_SUMMARY } from "../src/envelope.ts";
import { hireWorld, type HireWorld } from "./hire-world.ts";

let h: HireWorld;
before(async () => {
  h = await hireWorld({ env: { SA_SHELL: "1" } });
});
after(() => h.stop());

test("a workroom hire is private: public visibility is refused, its envelope carries the fixed line, and only its parties read the report", async () => {
  const buyer = await h.client();
  const stranger = privateKeyToAccount(generatePrivateKey());
  const request = { product: "run", client: buyer.address, docsUrl: "https://docs.product.test/start", brief: "Count the rows in my files and list the malformed ones, with their line numbers.", workroom: true };

  const refused = await h.post("/v1/quotes", { ...request, visibility: "public" });
  assert.equal(refused.status, 400);
  assert.deepEqual(await refused.json(), { error: "workroom_private", detail: "A hire with a workroom is private to its parties. Ask again with visibility parties, or leave visibility out." });

  const quote = (await h.quote(request)) as unknown as { quoteId: string; terms: { workroom?: boolean; visibility: string } };
  assert.deepEqual([quote.terms.workroom, quote.terms.visibility], [true, "parties"]);

  // The hire as the desk records it once paid: how it was paid is not the point here.
  const taskId = randomUUID();
  h.store.tasks.add({ id: taskId, product: "run", quote_id: quote.quoteId, engagement_id: "1", agent_id: h.agentId, client: buyer.address, job_id: null, payment_key: null, signature: null, parent: null, brief: null, state: "working" });
  await h.deliver(taskId, { summary: "Counted 1,204 rows, of which 3 are malformed." });

  const envelope = (await (await h.request(`/v1/tasks/${taskId}/envelope`)).json()) as { summary: string };
  assert.equal(envelope.summary, PRIVATE_SUMMARY, "the public envelope carries the fixed line, never what the workroom returned");
  const read = async (signer?: PrivateKeyAccount) => h.request(`/v1/tasks/${taskId}/report`, { headers: signer ? await signRead(signer, taskId, h.config.publicUrl) : {} });
  assert.equal((await read()).status, 401);
  assert.equal((await read(stranger)).status, 403);
  const own = await read(buyer);
  assert.equal(own.status, 200);
  assert.match(await own.text(), /Counted 1,204 rows, of which 3 are malformed\./);
});

test("with workrooms off the test machine, a quote naming runner and the test-secret routes answer exactly as before the machine existed", async () => {
  const buyer = await h.client();
  const request = { product: "run", client: buyer.address, docsUrl: "https://docs.product.test/start", brief: "Count the rows in my files and list the malformed ones, with their line numbers.", workroom: true };
  // What the desk answered before the test machine: runner is no field it knows.
  for (const runner of [{}, { sites: ["app.example.com"], browser: true }]) {
    const named = await h.post("/v1/quotes", { ...request, runner });
    assert.equal(named.status, 400);
    assert.deepEqual(await named.json(), { error: "bad_request", detail: 'request: Unrecognized key: "runner"' });
  }
  const quote = (await h.quote(request)) as unknown as { quoteId: string; terms: Record<string, unknown> };
  assert.equal("runner" in quote.terms, false, "and a workroom needs none");
  const id = quote.quoteId;
  for (const [method, path] of [["PUT", `/v1/quotes/${id}/secrets/DEPLOYER_KEY`], ["GET", `/v1/quotes/${id}/secrets`]] as const) {
    const answer = await h.request(path, { method, headers: { "x-engagement-signature": "0x1234" }, ...(method === "PUT" ? { body: "0xabc" } : {}) });
    assert.equal(answer.status, 404);
    assert.deepEqual(await answer.json(), { error: "not_found", detail: `Nothing is at ${method} ${path}. The API is described at ${h.config.publicUrl}/openapi.json.` });
  }
});
