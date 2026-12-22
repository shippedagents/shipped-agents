import assert from "node:assert/strict";
import { test } from "node:test";
import { decodePaymentSignatureHeader, encodePaymentResponseHeader } from "@x402/core/http";
import { privateKeyToAccount, generatePrivateKey } from "viem/accounts";
import { chainRegistry } from "../src/chains.ts";
import { USDG, USDG_DOMAIN } from "../src/chain.ts";
import type { Agent } from "../src/agents.ts";
import { submitHash } from "../src/catalog.ts";
import { CheckFailed, createClient, type Hire } from "../src/client.ts";
import { matchesRunBill, runBill } from "../src/meter.ts";
import { invoke, loopDriver, modelSettings, type Driver, type MessagesApi, type Run } from "../src/model.ts";
import { guard } from "../src/net.ts";
import { draftRequest, quoteRequest } from "../src/quote-request.ts";
import { toBundle } from "../src/skills/check.ts";
import { catalogMessage } from "../src/skills/signed.ts";
import { verifiesSpecialist } from "../src/specialist-proof.ts";
import { createWorker } from "../src/worker.ts";
import { localFacilitator } from "../src/x402.ts";
import { deskWorld, type DeskWorld } from "./desk-world.ts";
import { fakeDesk, recording } from "./fake-desk.ts";
import { mockSeller, offer, publicDns } from "./tool-world.ts";

const env = { SA_PRICE_RUN_MINUTE: "0.30", SA_RUN_PAYOUT: "agent", SA_SPECIALIST_FEE_MAX: "5" };
const specialist = { agent: "13", fee: "1.20", brief: "Verify the Q4 growth outlook on page seven of the published filing." };
const order = { product: "run", mode: "task", minutes: 12, brief: "Check my watchlist before the bell. Flag the outlook change and verify it.", specialist } as const;

test("the signed task commits to both briefs, both workers and the whole price", async () => {
  const desk = fakeDesk({ env });
  const signer = recording(privateKeyToAccount(generatePrivateKey()));
  const client = createClient({ desk: "https://desk.test", chainId: 4663, wallet: signer.wallet, fetch: desk.fetch, limit: "5" });
  const ask = { ...order, client: signer.address, skills: ["rates"], apiBudget: "0.20" };
  for (const changes of [{ specialist: { ...specialist, fee: "0" } }, { specialist: { ...specialist, brief: "" } }, { mode: undefined, docsUrl: "https://example.com" }]) {
    for (const schema of [quoteRequest, draftRequest]) assert.ok(!schema.safeParse({ ...ask, ...changes }).success);
  }
  for (const changes of [{ agent: "13" }, { agent: "013" }, { workroom: true }]) assert.ok(!quoteRequest.safeParse({ ...ask, ...changes }).success);
  const quote = await client.quote(ask);
  assert.equal(quote.terms.price.amount, "5000000");
  assert.ok(!JSON.stringify(quote.terms).includes(specialist.brief));
  assert.equal(quote.private?.specialistBrief, specialist.brief);
  const bill = runBill(quote.terms.meter!, 301, true, 200000n);
  assert.ok(matchesRunBill(quote.terms, bill));
  for (const changes of [{ specialistFee: "1000000" }, { apiSpend: "200001" }, { charge: "5000000" }, { refund: "0" }]) {
    assert.ok(!matchesRunBill(quote.terms, { ...bill, ...changes }));
  }
  for (const change of [undefined, { ...specialist, fee: "1.19" }, { ...specialist, agent: "12" }, { ...specialist, brief: "A different assignment to sign." }]) {
    const changed = { ...ask, specialist: change };
    const resume: Hire = { product: "run", request: changed, quote, signature: null, taskId: null, jobId: null, funded: null };
    await assert.rejects(client.commissionRun(changed, { resume }), CheckFailed);
  }
  assert.equal(signer.signed.length, 0);
});

async function listData(d: DeskWorld) {
  const owner = await d.client();
  const id = "watchlist-data";
  const product = { id, name: "Watchlist data", description: "A source of daily filing changes with public references.", site: "https://data.example.com", owner: owner.address, payees: [owner.address] };
  const manifest = { schema: 2, name: id, version: "1.0.0", hosts: ["data.example.com"], spend: [{ chainId: 31337, asset: USDG, perCall: "200000", perJob: "400000" }], payees: product.payees, secrets: [], publisher: owner.address };
  const bundle = toBundle([
    { path: "SKILL.md", kind: "file", executable: false, bytes: Buffer.from(`---\nname: ${id}\ndescription: Check a watchlist of public filings.\n---\n\nRead the filing list from data.example.com.\n`) },
    { path: "shipped.json", kind: "file", executable: false, bytes: Buffer.from(JSON.stringify(manifest)) },
  ]);
  const at = Math.floor(Date.now() / 1000);
  const queued = await d.catalog.submit({ product, bundle, at, signature: await owner.signMessage({ message: catalogMessage(id, d.config.publicUrl, at, submitHash(product, bundle)) }) });
  d.catalog.approve(queued.id);
  const network = "eip155:31337";
  const facilitator = localFacilitator(d.chains, d.w.accounts.desk);
  const shop = mockSeller([offer({ amount: "200000", network, payTo: owner.address })], null, async (_, request) => {
    const payment = decodePaymentSignatureHeader(request.headers.get("PAYMENT-SIGNATURE")!);
    const settled = await facilitator.settle(payment, payment.accepted);
    assert.ok(settled.success, JSON.stringify(settled));
    return Response.json({ filings: 12, changed: "08" }, { headers: { "PAYMENT-RESPONSE": encodePaymentResponseHeader(settled) } });
  });
  return { shop, owner, id };
}

const invokeTool = (run: Run, name: string, input: unknown) => invoke(run.tools.find((t) => t.name === name)!, input, run.transcript);
const ended = (stop: "delivered" | "deadline" | "end_turn") => ({ stop, text: "", refusal: null });

test("one customer authorization funds two distinct agents and a paid data source", async (t) => {
  const d = await deskWorld({ env: {
    ...env, SA_MODEL: "claude-sonnet-5-5", SA_TASK_MODEL_CAP: "12.5", SA_MAX_TOKENS_PER_TURN: "8192", SA_RUN_MODEL_CAP: "1",
  } });
  t.after(() => d.stop());
  const asset = { symbol: "USDG", address: USDG, decimals: 6, domain: USDG_DOMAIN, dollar: true };
  d.chains.registry = chainRegistry({ SA_CHAINS: JSON.stringify([{ id: 31337, slug: "anvil", name: "Anvil", assets: [asset] }]) });
  const { shop, owner, id } = await listData(d);
  const agents = new Map<string, Agent>();
  for (const balance of [200000n, 0n]) {
    const account = await d.client(balance);
    const agentId = await d.addAgent("pool", account);
    agents.set(agentId, { id: BigInt(agentId), account, row: d.store.agents.get(agentId)!, shipped: { jobs: {} } } as Agent);
  }
  const [lead, second] = [...agents.values()] as [Agent, Agent];
  const specialistId = second.row.agent_id;
  const source = "https://filings.example.com/08.pdf";
  const findings = { summary: "Growth outlook cut to 4%.", body: `Page 7 shows 4%, down from 6%. Source: ${source}` };
  const fetcher = d.fetcher();
  const fetchDesk: typeof fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : input);
    if (url.pathname === `/agents/${specialistId}/data.json`) return Response.json({ agentId: specialistId, identity: { wallet: second.account.address } });
    return fetcher(input, init);
  };
  // "unverified": the lead buys data as in "used", but the desk's books no longer show that purchase settled as claimed.
  for (const scenario of ["used", "skipped", "declined", "parent failed", "unverified"] as const) await t.test(scenario, async () => {
    const buys = scenario === "used" || scenario === "unverified";
    const payer = await d.client(5000000n);
    const client = createClient({ desk: d.config.publicUrl, chainId: 31337, rpc: d.w.url, wallet: payer, fetch: fetchDesk, limit: "5" });
    const request = { ...order, client: payer.address, specialist: { ...specialist, agent: specialistId }, apiBudget: "0.2", skills: [id] };
    const balances = () => Promise.all([lead.account.address, second.account.address, owner.address, payer.address, d.tillAddress, d.revenue].map(d.balance));
    const before = await balances();
    const { task, hire } = await client.commissionRun(request, { maxPrice: "5" });
    await d.desk.idle();
    assert.equal(hire.quote.terms.agentId, lead.row.agent_id);
    assert.equal(await d.balance(payer.address), 0n);
    assert.equal(await d.balance(d.tillAddress), 5000000n);
    assert.equal(d.till.specialistBusy(specialistId), true);
    assert.equal((await d.post("/v1/quotes", request)).status, 409);
    let at = Math.floor(Date.now() / 1000);
    let attempts = 0;
    const checks: unknown[] = [];
    const driver: Driver = {
      async run(run) {
        if (run.prompt === specialist.brief) {
          assert.ok(run.limits?.budget && run.limits.budget.remaining() <= 1_000_000_000);
          attempts++;
          checks.push(run.tools.map((tool) => tool.name), run.research, run.mcp);
          at += 100;
          if (scenario === "declined") return ended("end_turn");
          const out = await invokeTool(run, "deliver", findings);
          return ended(out.ok ? "delivered" : "deadline");
        }
        if (buys) {
          const data = { url: "https://data.example.com/filings", purpose: "Find the changed filing", skill: id };
          const first = await invokeTool(run, "http_request", data);
          const again = await invokeTool(run, "http_request", data);
          await d.travel(301);
          await d.w.reads.request({ method: "anvil_mine", params: ["0x40", "0x0"] } as never);
          checks.push((first.output as { status?: number }).status === 200 ? 200 : first, (again.output as { status?: number }).status ?? again);
        }
        at += 301;
        if (scenario !== "skipped") {
          const tamper = await invokeTool(run, "hire_agent", { fee: "50" });
          const work = await invokeTool(run, "hire_agent", {});
          const retry = await invokeTool(run, "hire_agent", {});
          checks.push(tamper.ok, work.ok, JSON.stringify(work) === JSON.stringify(retry));
        }
        if (scenario === "parent failed") return ended("deadline");
        const out = await invokeTool(run, "deliver", { ...findings, stuck: [] });
        return ended(out.ok ? "delivered" : "deadline");
      },
    };
    // The desk checks the claimed purchases against its books when the run is delivered. Only then do they disagree.
    const delivered: typeof d.desk.hooks.delivered = async (...args) => {
      if (scenario !== "unverified") return d.desk.hooks.delivered(...args);
      const ledger = d.books(lead.row.agent_id);
      const real = ledger.payments;
      ledger.payments = (filter) => real(filter).map((entry) => ({ ...entry, tx: `0x${"ab".repeat(32)}` }));
      try {
        return await d.desk.hooks.delivered(...args);
      } finally {
        ledger.payments = real;
      }
    };
    const worker = createWorker({
      pause: null,
      config: d.config, store: d.store, chains: d.chains, books: d.books, policy: d.policy, enclave: d.enclave,
      pool: { get: (id) => agents.get(String(id)) ?? null, all: () => [...agents.values()] }, hooks: { ...d.desk.hooks, delivered }, clock: () => at,
      skills: (task, terms) => d.seatSkills.load(task, terms), products: () => [], seatGate: () => assert.fail("not a seat"),
      net: () => guard({ resolve: publicDns, transport: shop.handler }), driver,
    });
    await worker.tick();
    await worker.stop();
    await d.desk.idle();
    const row = d.store.tasks.get(task.id)!;
    assert.equal(row.state, scenario === "parent failed" ? "failed" : "delivered", row.error ?? JSON.stringify(checks));
    assert.deepEqual(checks, [
      ...(buys ? [200, 402] : []),
      ...(scenario === "skipped" ? [] : [["deliver"], false, undefined, false, scenario !== "declined", true]),
    ]);
    assert.equal(attempts, scenario === "skipped" ? 0 : 1);
    for (let i = 0; i < 4; i++) {
      await d.desk.tick();
      await d.desk.idle();
    }
    const after = await balances();
    const delta = after.map((v, i) => v - before[i]!);
    assert.equal(d.till.specialistBusy(specialistId), false);
    assert.equal(d.till.forTask(task.id).length, 1);
    if (scenario === "parent failed") {
      assert.deepEqual(delta, [0n, 0n, 0n, 0n, 0n, 0n]);
      return;
    }
    if (scenario === "unverified") {
      // A reimbursement the books cannot confirm stops the whole charge: the payer gets everything back.
      assert.deepEqual(delta, [-200000n, 0n, 200000n, 0n, 0n, 0n]);
      assert.equal(d.till.forTask(task.id)[0]!.refunded, "5000000");
      return;
    }
    const used = scenario === "used";
    assert.deepEqual(delta, used ? [1800000n, 1200000n, 200000n, -3200000n, 0n, 0n] : [1800000n, 0n, 0n, -1800000n, 0n, 0n]);
    const read = await client.report(task.id, { allowUnattested: true, termsHash: hire.quote.termsHash });
    assert.ok(read.verdict.ok, JSON.stringify(read.verdict));
    assert.ok(read.verdict.checks.some((c) => c.name === "split_receipt" && c.ok), JSON.stringify(read.verdict));
    const delivery = read.report!.deliverable;
    assert.equal(delivery.paymentId, read.task.payment?.id);
    assert.equal(delivery.meter!.minutes, 6);
    assert.equal(delivery.meter!.refund, used ? "1800000" : "3200000");
    assert.equal(delivery.specialist?.body, used ? findings.body : undefined);
    assert.equal(read.task.payment?.specialist?.paid, used ? "1200000" : "0");
    if (used) {
      assert.equal(shop.seen.length, 1);
      const altered = { ...delivery.specialist!, body: "A substituted report." };
      for (const change of [{ specialist: altered }, { taskId: "different" }, { payments: [] }, { specialist: undefined }]) {
        assert.ok(!await verifiesSpecialist(hire.quote.terms, { ...delivery, ...change }, 31337));
      }
    }
  });

  await t.test("only settled earnings appear in the roster, without briefs or reimbursements", async () => {
    const client = createClient({ desk: d.config.publicUrl, chainId: 31337, fetch: fetchDesk });
    const { agents } = await client.roster();
    const records = (id: string) => agents.find((a) => a.agentId === id)?.record.runs;
    assert.equal(records(specialistId)?.paidSpecialistCalls, 1);
    assert.equal(records(specialistId)?.specialistPaid, "1200000");
    assert.equal(records(lead.row.agent_id)?.leadPaid, "5400000");
    assert.ok(!JSON.stringify(agents).includes(specialist.brief));
  });

  await t.test("a specialist that goes offline between quoting and payment cannot be substituted", async () => {
    const buyer = await d.client(5000000n);
    const quote = await d.quote({ ...order, client: buyer.address, specialist: { ...specialist, agent: specialistId } });
    d.unverified.add(specialistId);
    try {
      const res = await d.payer(buyer)(`http://desk.test/v1/quotes/${quote.quoteId}/pay`, {
        method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ signature: await d.sign(buyer, quote) }),
      });
      assert.equal(res.status, 409, await res.text());
      await d.desk.idle();
      assert.equal(d.store.tasks.forQuote(quote.quoteId), undefined);
      assert.equal(await d.balance(buyer.address), 5000000n);
    } finally {
      d.unverified.delete(specialistId);
    }
  });

  await t.test("a worker restart reuses the signed specialist answer and releases the fee once", async () => {
    const buyer = await d.client(5000000n);
    const client = createClient({ desk: d.config.publicUrl, chainId: 31337, rpc: d.w.url, wallet: buyer, fetch: fetchDesk, limit: "5" });
    const { task } = await client.commissionRun({ ...order, client: buyer.address, specialist: { ...specialist, agent: specialistId } }, { maxPrice: "5" });
    await d.desk.idle();
    let attempts = 0;
    let at = Math.floor(Date.now() / 1000);
    const before = await d.balance(second.account.address);
    const restart = async (run: Driver["run"]) => {
      const worker = createWorker({
        pause: null,
        config: d.config, store: d.store, chains: d.chains, books: d.books, policy: d.policy, enclave: d.enclave, driver: { run },
        pool: { get: (id) => agents.get(String(id)) ?? null, all: () => [...agents.values()] }, hooks: d.desk.hooks, clock: () => at,
        skills: () => ({ prompt: "", active: [] }), products: () => [], seatGate: () => assert.fail("not a seat"),
      });
      await worker.tick();
      await worker.stop();
    };
    let original: unknown;
    await restart(async (run) => {
      if (run.prompt === specialist.brief) {
        attempts++;
        at += 100;
        await invokeTool(run, "deliver", findings);
        return ended("delivered");
      }
      at += 31;
      run.checkpoint!.save({ version: 1, startedAt: run.limits!.startedAt, messages: [], started: [], results: {}, turns: 1, input: 0, output: 0, notices: [], finalTurns: 0 });
      original = (await invokeTool(run, "hire_agent", {})).output;
      return { stop: "aborted", text: "", refusal: null };
    });
    assert.equal(d.store.tasks.get(task.id)?.state, "working");
    assert.equal(await d.balance(second.account.address), before);
    at += 70;
    const returned: unknown[] = [];
    await restart(async (run) => {
      if (run.prompt === specialist.brief) {
        attempts++;
        return ended("deadline");
      }
      const tool = run.tools.find((t) => t.name === "hire_agent")!;
      returned.push(await tool.recover!({} as never, { id: "interrupted" }));
      returned.push((await invokeTool(run, "hire_agent", {})).output);
      at += 30;
      await invokeTool(run, "deliver", { ...findings, stuck: [] });
      return ended("delivered");
    });
    await d.desk.idle();
    assert.equal(attempts, 1);
    assert.deepEqual(returned, [original, original]);
    const read = await client.report(task.id, { allowUnattested: true });
    assert.equal(read.report?.deliverable.meter?.seconds, 61);
    assert.equal(await d.balance(second.account.address), before + 1200000n);
    assert.equal(await d.balance(buyer.address), 3200000n);
  });

  await t.test("the model loop runs a separate, source-bound conversation on a shared model allowance", async () => {
    const buyer = await d.client(5000000n);
    const client = createClient({ desk: d.config.publicUrl, chainId: 31337, rpc: d.w.url, wallet: buyer, fetch: fetchDesk, limit: "5" });
    const url = "https://filings.example.com/08.html";
    const assignment = { ...specialist, agent: specialistId, brief: `${specialist.brief} Read ${url}` };
    const { task } = await client.commissionRun({ ...order, client: buyer.address, specialist: assignment }, { maxPrice: "5" });
    await d.desk.idle();
    const calls: [string, unknown][] = [
      ["hire_agent", {}],
      ["http_request", { url: "https://outside.example.com" }],
      ["http_request", { url }],
      ["deliver", findings],
      ["deliver", { ...findings, stuck: [] }],
    ];
    const prompts: string[] = [];
    const api: MessagesApi = {
      stream(params) {
        prompts.push(JSON.stringify(params));
        const [name, input] = calls.shift()!;
        return { finalMessage: async () => ({
          type: "message", role: "assistant", id: `msg${prompts.length}`, stop_reason: "tool_use", model: d.config.model.name,
          content: [{ type: "tool_use", name, input, id: `use${prompts.length}` }],
          usage: { input_tokens: 100, output_tokens: 50, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, cache_creation: null, server_tool_use: null, iterations: null },
        } as never) };
      },
    };
    const sent: string[] = [];
    const loop = loopDriver(api, { ...modelSettings(d.config.env), model: d.config.model.name, effort: d.config.model.effort });
    let reserved = 0;
    const driver: Driver = {
      run(run) {
        if (run.prompt === assignment.brief) {
          const budget = run.limits!.budget!;
          reserved = 1_000_000_000 - d.runUsage.consumedFor(task.id) - budget.remaining();
          assert.equal(budget.reserve(budget.remaining() + 1), null);
        }
        return loop.run(run);
      },
    };
    const worker = createWorker({
      pause: null,
      config: d.config, store: d.store, chains: d.chains, books: d.books, policy: d.policy, enclave: d.enclave, driver,
      pool: { get: (id) => agents.get(String(id)) ?? null, all: () => [...agents.values()] }, hooks: d.desk.hooks,
      skills: () => ({ prompt: "", active: [] }), products: () => [], seatGate: () => assert.fail("not a seat"),
      net: () => guard({ resolve: publicDns, transport: async (request) => {
        sent.push(request.url);
        return new Response("Page seven. Updated Q4 outlook is 4% (was 6%).");
      } }),
    });
    await worker.tick();
    await worker.stop();
    await d.desk.idle();
    const row = d.store.tasks.get(task.id)!;
    assert.equal(row.state, "delivered", row.error ?? "");
    assert.deepEqual(sent, [url]);
    assert.ok(reserved > 0, "the lead keeps room for delivery before the specialist makes its first call");
    assert.equal(prompts.length, 5);
    assert.ok(prompts[0]!.includes("hire_agent"));
    assert.ok(prompts[0]!.includes("Cite the specialist"));
    for (const prompt of [prompts[0]!, prompts[4]!]) {
      const { tools } = JSON.parse(prompt) as { tools: { name: string }[] };
      assert.ok(!tools.some(({ name }) => ["http_request", "web_search", "web_fetch"].includes(name)));
      assert.ok(!prompt.includes("Use http_request for web addresses"));
    }
    for (const prompt of prompts.slice(1, 4)) {
      assert.ok(prompt.includes(assignment.brief));
      assert.ok(!prompt.includes(order.brief) && !prompt.includes("hire_agent") && !prompt.includes(buyer.address));
    }
    assert.ok(prompts[3]!.includes("Updated Q4 outlook"));
    assert.ok(prompts[4]!.includes(findings.summary));
    assert.equal(d.runUsage.usageFor(task.id).turns, 2);
    assert.equal(d.runUsage.usageFor(`${task.id}.specialist`).turns, 3);
    const result = await client.report(task.id, { allowUnattested: true });
    assert.ok(result.verdict.ok, JSON.stringify(result.verdict));
    assert.equal(result.report!.deliverable.specialist!.sources![0]!.url, url);
  });
});
