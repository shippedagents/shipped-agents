import assert from "node:assert/strict";
import { test } from "node:test";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import type { Agent } from "../src/agents.ts";
import { draftOf } from "../src/briefs.ts";
import { CheckFailed, createClient, type Hire } from "../src/client.ts";
import { DEV_PRICES, loadConfig } from "../src/config.ts";
import { checkReport, envelopeOf } from "../src/envelope.ts";
import { invoke } from "../src/model.ts";
import { draftRequest, quoteRequest } from "../src/quote-request.ts";
import { createWorker } from "../src/worker.ts";
import { deskWorld } from "./desk-world.ts";
import { fakeDesk, recording } from "./fake-desk.ts";

const env = { SA_PRICE_RUN_MINUTE: "0.1", SA_RUN_PAYOUT: "agent", SA_SPECIALIST_FEE_MAX: "5" };
const task = { product: "run", mode: "task", minutes: 10, brief: "Compare the two published freight rates and cite your sources." } as const;

test("task drafts and quotes require a duration and cannot fall back to a product test", () => {
  const client = privateKeyToAccount(generatePrivateKey()).address;
  const docsUrl = "https://docs.example.com/";
  for (const schema of [draftRequest, quoteRequest]) {
    const input = { ...task, client };
    assert.ok(schema.safeParse(input).success);
    for (const changes of [{ minutes: undefined }, { docsUrl }, { mode: undefined }, { mode: undefined, docsUrl, skills: [] }, { mode: undefined, docsUrl, apiBudget: "1" }]) {
      assert.equal(schema.safeParse({ ...input, ...changes }).success, false);
    }
    const commissioned = schema.parse({ ...input, mode: undefined, docsUrl });
    assert.ok(!("skills" in commissioned));
  }
  const pricing = loadConfig({ ...DEV_PRICES, ...env, SA_DEV: "1" });
  const draft = draftOf(draftRequest.parse(task), pricing);
  assert.equal(draft.docsUrl, null);
  assert.equal(draft.mode, "task");
  assert.deepEqual(draft.meter, { minutes: 10, perMinute: "100000", apiBudget: "0", payout: "agent" });
  assert.throws(() => draftOf(draftRequest.parse(task), { ...pricing, runMeter: undefined }), /fixed-price/);
  const spend = (apiBudget: string, skills: string[]) => draftOf(draftRequest.parse({ ...task, skills, apiBudget }), pricing);
  assert.throws(() => spend("0.01", []), /catalog skill/);
  assert.throws(() => spend("0.100001", ["rates"]), /at most/);
  assert.deepEqual(spend("0.1", ["rates"]).own, [1_000_000n]);
  assert.throws(() => loadConfig({ ...DEV_PRICES, SA_RUN_PAYOUT: "agent", SA_SPECIALIST_FEE_MAX: "5" }), /SA_PRICE_RUN_MINUTE/);
  assert.throws(() => loadConfig({ ...DEV_PRICES, SA_RUN_PAYOUT: "other" }), /desk or agent/);
});

test("the signature covers the task, selected APIs, included budget and worker payout", async () => {
  const request = { ...task, skills: ["rates"], apiBudget: "0.05" };
  const make = () => {
    const desk = fakeDesk({ env });
    const signer = recording(privateKeyToAccount(generatePrivateKey()));
    const client = createClient({ desk: "https://desk.test", chainId: 4663, wallet: signer.wallet, fetch: desk.fetch, limit: "1" });
    return { client, signer, desk, ask: { ...request, client: signer.address } };
  };
  const { client, desk, ask } = make();
  const { hire } = await client.commissionRun(ask);
  assert.equal(hire.quote.terms.mode, "task");
  assert.deepEqual(hire.quote.terms.meter, { minutes: 10, perMinute: "100000", apiBudget: "50000", payout: "agent" });
  assert.equal(hire.quote.terms.catalog?.[0]?.id, "rates");
  assert.equal(desk.payments[0]!.authorization.value, "1000000");
  for (const changes of [{ skills: ["weather"] }, { apiBudget: "0.04" }, { mode: undefined, docsUrl: "https://docs.example.com/", skills: undefined, apiBudget: undefined }]) {
    const buyer = make();
    const quote = await buyer.client.quote(buyer.ask);
    const changed = { ...buyer.ask, ...changes };
    const resume: Hire = { product: "run", request: changed, quote, signature: null, taskId: null, jobId: null, funded: null };
    await assert.rejects(buyer.client.commissionRun(changed, { resume }), CheckFailed);
    assert.equal(buyer.signer.signed.length, 0);
  }
  for (const changes of [{ tasks: undefined }, { payout: undefined }, { apiMax: "49999" }]) {
    const buyer = make();
    buyer.desk.tamper.config = (c) => ({ ...c, runMeter: { perMinute: "100000", minMinutes: 7, maxMinutes: 120, tasks: true, apiMax: "100000", payout: "agent", ...changes } });
    await assert.rejects(buyer.client.commissionRun(buyer.ask), CheckFailed);
    assert.equal(buyer.signer.signed.length, 0);
  }
});

const cases = [
  { title: "a one-off task delivers a sourced answer, pays its worker and returns unused minutes", tamper: false },
  { title: "a changed task budget stops before the first tool call and refunds the whole payment", tamper: true },
];

test("one-off task settlement", async (t) => {
  const d = await deskWorld({ env });
  t.after(() => d.stop());
  const account = await d.client();
  const id = await d.addAgent("pool", account);
  const agent = { id: BigInt(id), row: d.store.agents.get(id)!, account, shipped: { jobs: {} } } as unknown as Agent;
  for (const { title, tamper } of cases) await t.test(title, async () => {
    const client = await d.client(2_000_000n);
    const before = await d.balance(account.address);
    const q = await d.quote({ ...task, client: client.address });
    const res = await d.payer(client)(`http://desk.test/v1/quotes/${q.quoteId}/pay`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ signature: await d.sign(client, q) }),
    });
    const data = await res.json() as { task: { id: string } };
    assert.equal(res.status, 202, JSON.stringify(data));
    await d.desk.idle();
    if (tamper) {
      const terms = JSON.parse(d.store.quotes.get(q.quoteId)!.terms);
      terms.meter.apiBudget = "50000";
      d.store.db.prepare("update quotes set terms = ? where id = ?").run(JSON.stringify(terms), q.quoteId);
    }
    let at = Math.floor(Date.now() / 1000);
    const tools: string[] = [];
    const worker = createWorker({
      pause: null,
      config: d.config, store: d.store, chains: d.chains, books: d.books, policy: d.policy, enclave: d.enclave,
      pool: { get: () => agent, all: () => [agent] }, hooks: d.desk.hooks, clock: () => at,
      skills: () => ({ prompt: "", active: [] }), products: () => [], seatGate: () => assert.fail("not a seat"),
      driver: {
        async run(run) {
          tools.push(...run.tools.map((tool) => tool.name));
          at += 61;
          const out = await invoke(run.tools.find((x) => x.name === "deliver")!, {
            summary: "One rate is six dollars lower.", body: "The rates are $18 and $24. Sources: https://example.com/a and https://example.com/b", stuck: [],
          }, run.transcript);
          return { stop: out.ok ? "delivered" : "deadline", text: "", refusal: null };
        },
      },
    });
    await worker.tick();
    await worker.stop();
    await d.desk.idle();
    const row = d.store.tasks.get(data.task.id)!;
    if (tamper) {
      assert.equal(row.state, "failed");
      assert.match(row.error ?? "", /signed quote/);
      assert.deepEqual(tools, []);
      assert.equal(await d.balance(account.address), before);
      assert.equal(await d.balance(client.address), 2_000_000n);
      return;
    }
    assert.equal(row.state, "delivered", row.error ?? "");
    assert.ok(!tools.includes("http_request"));
    assert.ok(!tools.some((name) => /transfer|sign_|card_/.test(name)));
    assert.deepEqual(checkReport(row.report!, envelopeOf(row.report!)), []);
    assert.equal(JSON.parse(row.report!).deliverable.meter.charge, "200000");
    await d.desk.tick();
    await d.desk.idle();
    assert.equal(await d.balance(account.address), before + 200_000n);
    assert.equal(await d.balance(client.address), 1_800_000n);
    assert.equal(await d.balance(d.revenue), 0n);
  });
});
