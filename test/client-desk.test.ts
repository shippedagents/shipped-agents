import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { custom, type Address } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { CheckFailed, createClient, DeskRefusal, OverLimit, Sealed, ShippedError, type ClientOptions, type Hire, type Step } from "../src/client.ts";
import { contentHash } from "../src/client/messages.ts";
import { checkRun } from "../src/runreport.ts";
import { seatMessage } from "../src/signing.ts";
import { toBundle, type Entry } from "../src/skills/check.ts";
import { until } from "./desk-world.ts";
import { hireWorld, type HireWorld } from "./hire-world.ts";
import { checkedPart, record } from "./runreport.fixture.ts";

let h: HireWorld;
let seatId: string;
const shop = privateKeyToAccount(generatePrivateKey()).address;

before(async () => {
  h = await hireWorld();
  seatId = await h.addAgent("seat");
});
after(() => h.stop());

/** The Shipped SDK's jobs client as a stand-in: Shipped's job registry on this anvil only records evidence. */
function shippedJobs() {
  const calls: string[] = [];
  const jobs: ClientOptions["jobs"] = () =>
    ({
      get: async (id: string) => ({ id, funded: calls.some((c) => c.startsWith(`fund ${id}`)), escrow: calls.some((c) => c.startsWith(`fund ${id}`)) ? "11000000" : "0", state: calls.some((c) => c.startsWith(`accept ${id}`)) ? "paid" : "in_review" }),
      check: async (id: string, agreement: { amount: bigint; worker: string }) => {
        calls.push(`check ${id} ${agreement.amount} ${agreement.worker}`);
        return { ok: true, problems: [] };
      },
      fund: async (id: string, agreement: { amount: bigint }) => {
        calls.push(`fund ${id} ${agreement.amount}`);
        h.fundJob();
        return { id, tx: { hash: `0x${"ab".repeat(32)}` }, amount: agreement.amount.toString() };
      },
      accept: async (id: string, reason?: string) => {
        calls.push(`accept ${id} ${reason ?? ""}`);
        return { id, tx: { hash: `0x${"cd".repeat(32)}` } };
      },
      reject: async (id: string, reason: string) => {
        calls.push(`reject ${id} ${reason}`);
        return { id, tx: { hash: `0x${"ef".repeat(32)}` } };
      },
    }) as never;
  return { jobs, calls };
}

const clientFor = (wallet: ClientOptions["wallet"], extra: Partial<ClientOptions> = {}) =>
  createClient({ desk: "http://desk.test", chainId: 31337, rpc: h.w.url, wallet, fetch: h.fetcher(), maxWait: 1, ...extra });

const job = (client: Address, reviewer: Address) => ({ product: "job" as const, client, title: "Market scan", brief: "Find the five largest x402 sellers on Base and list them with sources.", amount: "10", deadline: Math.floor(Date.now() / 1000) + 2 * 3600, reviewer });

test("a job from quote to released report: the reviewer rules on step one, verified on chain, and the acceptance releases the report", async () => {
  const buyer = await h.client(10_000_000n);
  const reviewer = await h.client();
  const sdk = shippedJobs();
  const client = clientFor(buyer, { jobs: sdk.jobs });
  const { hire, task } = await client.hireJob(job(buyer.address, reviewer.address));
  assert.equal(task.state, "awaiting_funds");
  assert.equal(task.visibility, "parties");
  assert.deepEqual(sdk.calls, [`check ${hire.jobId} 10000000 ${h.agent.address}`, `fund ${hire.jobId} 10000000`]);

  const replay = await h.post(`/v1/quotes/${hire.quote.quoteId}/accept`, { signature: hire.signature });
  assert.equal(((await replay.json()) as { task: { id: string } }).task.id, task.id, "a replayed acceptance returns the same task");
  const resumed = await client.hireJob(job(buyer.address, reviewer.address), { resume: hire });
  assert.equal(resumed.task.id, task.id);
  assert.equal(sdk.calls.filter((c) => c.startsWith("fund")).length, 1, "and funds nothing twice");
  const engagements = await h.w.reads.readContract({ address: h.w.registry, abi: [{ type: "function", name: "getClientEngagements", inputs: [{ type: "address" }], outputs: [{ type: "uint256[]" }], stateMutability: "view" }], functionName: "getClientEngagements", args: [buyer.address] });
  assert.equal(engagements.length, 1, "one engagement on chain");
  const other = await h.quote(job(buyer.address, reviewer.address));
  assert.equal((await h.post(`/v1/quotes/${other.quoteId}/accept`, { signature: hire.signature })).status, 401, "the signature opens no other quote");

  const payment = await h.pay(shop, 1_000_000n);
  await h.deliver(task.id, { payments: [payment] });
  await h.postDelivered(task.id);

  const stranger = clientFor(privateKeyToAccount(generatePrivateKey()));
  await assert.rejects(stranger.delivery(task.id), (e: unknown) => (e as { status?: number }).status === 403, "a stranger cannot read step one");
  await assert.rejects(stranger.report(task.id), (e: unknown) => e instanceof Sealed && e.state === "sealed", "nor anyone the report before the acceptance");

  // The reviewer rules on step one: its hash is the job's evidence, and its payment is on chain.
  const review = clientFor(reviewer, { jobs: sdk.jobs });
  const stepOne = await review.delivery(task.id, { allowUnattested: true });
  assert.deepEqual(stepOne.verdict.failures, [], JSON.stringify(stepOne.verdict.checks));
  assert.deepEqual(stepOne.verdict.checks.filter((c) => c.ok).map((c) => c.name).sort(), ["attestation", "engagement", "evidence", "format", "payments", "step_one"]);
  assert.equal(stepOne.verdict.checks.find((c) => c.name === "enclave")?.ok, false, "a development runtime's attestation fails, allowed");
  await assert.rejects(review.report(task.id), (e: unknown) => e instanceof Sealed, "the reviewer too reads step one alone");

  await assert.rejects(client.accept(task.id, "Looks right."), (e: unknown) => e instanceof CheckFailed && e.check === "reviewer", "the client is not the reviewer");
  const ruled = await review.accept(task.id, "Five sellers, each with a source.", { allowUnattested: true });
  assert.equal(ruled.jobId, hire.jobId);
  assert.ok(sdk.calls.includes(`accept ${hire.jobId} Five sellers, each with a source.`));
  const twice = await review.accept(task.id, "Again.", { allowUnattested: true });
  assert.equal(twice.tx, null, "a job already ruled on is not ruled on again");

  // The worker releases the report when it reads the acceptance on chain; the reviewer then reads it in full.
  h.store.tasks.update(task.id, { released_at: Math.floor(Date.now() / 1000) });
  const read = await review.report(task.id, { allowUnattested: true });
  assert.deepEqual(read.verdict.failures, [], JSON.stringify(read.verdict.checks));
  assert.equal(read.verdict.ok, true, "the enclave failure on a development runtime is allowed");
  assert.equal(read.verdict.checks.find((c) => c.name === "enclave")?.ok, false, "and stays failed in checks");
  assert.deepEqual(read.verdict.checks.filter((c) => c.ok).map((c) => c.name).sort(), ["attestation", "deliverable", "delivery", "engagement", "envelope", "evidence", "payments", "task", "transcript"]);
  assert.match(read.verdict.warnings.join(" "), /development runtime/);
  assert.match(read.report!.deliverable.body, /The work, in full/);
});

test("a step one that is not the job's evidence fails its check and is not accepted by accident, and a report changed after it fails once released", async () => {
  const buyer = await h.client(10_000_000n);
  const reviewer = await h.client();
  const sdk = shippedJobs();
  const { task } = await clientFor(buyer, { jobs: sdk.jobs }).hireJob(job(buyer.address, reviewer.address));
  const { report } = await h.deliver(task.id);
  await h.postDelivered(task.id);
  assert.equal((await h.request(`/v1/tasks/${task.id}/envelope`)).status, 200, "the envelope is fixed when first served");
  const posted = h.store.tasks.get(task.id)!.delivery!;
  const edited = JSON.parse(posted) as { counts: { requests: number } };
  h.store.tasks.update(task.id, { delivery: JSON.stringify({ ...edited, counts: { ...edited.counts, requests: edited.counts.requests + 3 } }) });

  const review = clientFor(reviewer, { jobs: sdk.jobs });
  const stepOne = await review.delivery(task.id, { allowUnattested: true });
  assert.equal(stepOne.verdict.ok, false);
  assert.deepEqual(stepOne.verdict.failures, ["evidence"], "the served step one is not the one whose hash is on the job");
  await assert.rejects(review.accept(task.id, "Fine.", { allowUnattested: true }), (e: unknown) => e instanceof CheckFailed && e.check === "report" && e.message === "Step one failed verification (evidence). Nothing was sent. Read it with delivery; to accept it anyway, call accept again with force: true in its options.");
  assert.ok(!sdk.calls.some((c) => c.startsWith("accept")), "nothing was sent");
  const rejected = await review.reject(task.id, "Step one does not match the job's evidence.", { allowUnattested: true });
  assert.equal(rejected.state, "refunded");

  // A report the desk changed after delivery is caught by the client who reads it once it is released.
  h.store.tasks.update(task.id, { delivery: posted, released_at: Math.floor(Date.now() / 1000), report: report.replace("The work, in full.", "Different work.") });
  const read = await clientFor(buyer).report(task.id, { allowUnattested: true });
  assert.deepEqual(read.verdict.failures, ["envelope", "deliverable", "delivery"], "it is not the report step one binds");
});

test("an acceptance whose evidence could not be read from the chain is refused, and only force sends it, naming what was not checked", async () => {
  const buyer = await h.client(10_000_000n);
  const reviewer = await h.client();
  const sdk = shippedJobs();
  const { task } = await clientFor(buyer, { jobs: sdk.jobs }).hireJob(job(buyer.address, reviewer.address));
  await h.deliver(task.id);
  await h.postDelivered(task.id);
  // An RPC that answers everything but the logs the evidence is read from.
  const transport = custom({
    async request({ method, params }: { method: string; params?: unknown }) {
      if (method === "eth_getLogs") throw new Error("upstream timed out");
      const res = await fetch(h.w.url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
      const body = (await res.json()) as { result?: unknown; error?: { message: string } };
      if (body.error) throw new Error(body.error.message);
      return body.result;
    },
  });
  const steps: Step[] = [];
  const review = clientFor(reviewer, { jobs: sdk.jobs, transport, rpc: undefined, confirm: (step) => (steps.push(step), true) });
  const stepOne = await review.delivery(task.id, { allowUnattested: true });
  assert.equal(stepOne.verdict.ok, true, "nothing failed");
  assert.match(stepOne.verdict.notChecked.find((c) => c.name === "evidence")!.detail, /^Could not be read from the chain/);
  await assert.rejects(review.accept(task.id, "Fine.", { allowUnattested: true }), (e: unknown) => e instanceof CheckFailed && e.check === "evidence" && /^The evidence on job \d+ was not checked against step one: Could not be read from the chain: .+ Nothing was sent\. Try again once the chain answers; to accept without that check, call accept again with force: true in its options\.$/.test(e.message));
  assert.ok(!sdk.calls.some((c) => c.startsWith("accept")), "nothing was sent");
  const forced = await review.accept(task.id, "Accepted without the chain.", { allowUnattested: true, force: true });
  assert.ok(forced.tx);
  assert.match(steps.at(-1)!.lines.join("\n"), /^Accepted without these checks: evidence \(Could not be read from the chain/m);
  // The tests after this one start with the desk's request allowance full.
  h.store.db.prepare("delete from rate_buckets").run();
});

test("a run paid over x402 into the till, followed to delivery, with a public report that verifies", async () => {
  const buyer = await h.client(10_000_000n);
  const client = clientFor(buyer);
  const before = await h.balance(buyer.address);
  const { task } = await client.commissionRun({ product: "run", client: buyer.address, docsUrl: "https://docs.example.com/start", brief: "Sign up and make a first paid call using only the public docs.", visibility: "public" }, { maxPrice: "2" });
  assert.equal(before - (await h.balance(buyer.address)), 2_000_000n);
  assert.equal(h.till.forTask(task.id)[0]!.state, "held");

  const states: string[] = [];
  const working = await client.waitFor(task.id, { until: (t) => t.state === "working", interval: 20, onProgress: (p) => states.push(p.detail) });
  assert.equal(working.state, "working");
  assert.ok(states.at(-1)!.startsWith("The agent is working"));

  const { report } = await h.deliver(task.id, { payments: [await h.pay(shop, 500_000n)] });
  await h.desk.hooks.delivered(h.store.tasks.get(task.id)!);
  const anyone = createClient({ desk: "http://desk.test", chainId: 31337, rpc: h.w.url, fetch: h.fetcher() });
  const read = await anyone.report(task.id, { allowUnattested: true });
  assert.equal(read.raw, report);
  assert.deepEqual(read.verdict.failures, []);
  assert.ok(read.verdict.checks.some((c) => c.name === "payments" && c.ok));
  await until(() => h.till.forTask(task.id)[0]!.state === "released", "the release to revenue");
});

test("a run's findings report is re-rendered with the run check, which the client loads only for a report that has a run part", async () => {
  const buyer = await h.client(10_000_000n);
  const client = clientFor(buyer);
  const delivered = async (run?: Parameters<HireWorld["deliver"]>[1]) => {
    const { task } = await client.commissionRun({ product: "run", client: buyer.address, docsUrl: "https://docs.example.com/start", brief: "Sign up and make a first paid call using only the public docs.", visibility: "public" }, { maxPrice: "2" });
    await client.waitFor(task.id, { until: (t) => t.state === "working", interval: 20 });
    await h.deliver(task.id, run);
    return task.id;
  };
  let loads = 0;
  const counted = createClient({ desk: "http://desk.test", chainId: 31337, rpc: h.w.url, fetch: h.fetcher(), runCheck: async () => (loads++, checkRun) });

  const plain = await counted.report(await delivered(), { allowUnattested: true });
  assert.deepEqual([plain.verdict.failures, loads, plain.verdict.checks.some((c) => c.name === "run")], [[], 0, false], "a report with no run part loads nothing");

  const findings = await delivered({ run: { requests: record.slice(1), part: checkedPart() } });
  const read = await counted.report(findings, { allowUnattested: true });
  assert.equal(loads, 1);
  assert.deepEqual(read.verdict.failures, []);
  assert.equal(read.verdict.checks.find((c) => c.name === "run")?.ok, true);
  const checkout = await createClient({ desk: "http://desk.test", chainId: 31337, rpc: h.w.url, fetch: h.fetcher() }).report(findings, { allowUnattested: true });
  assert.equal(checkout.verdict.checks.find((c) => c.name === "run")?.ok, true, "without a loader, the client imports it from the checkout");
  // A loader that fails leaves the report readable: every other check is made, and this one is listed as not made.
  let tries = 0;
  const flaky = createClient({ desk: "http://desk.test", chainId: 31337, rpc: h.w.url, fetch: h.fetcher(), runCheck: async () => (tries++ === 0 ? Promise.reject(new Error("Failed to fetch\u0007 the module\nat line 2")) : checkRun) });
  const failed = await flaky.report(findings, { allowUnattested: true });
  assert.ok(failed.report, "the report is read");
  assert.deepEqual(failed.verdict.notChecked.find((c) => c.name === "run"), { name: "run", detail: "The check of the desk's parts could not be loaded: Failed to fetch  the module. Read the report again to try once more." });
  assert.equal(failed.verdict.checks.some((c) => c.name === "run"), false, "never passed silently");
  const again = await flaky.report(findings, { allowUnattested: true });
  assert.deepEqual([tries, again.verdict.checks.find((c) => c.name === "run")?.ok], [2, true], "the next read tries again");
  h.store.db.prepare("delete from rate_buckets").run();
});

test("a desk that raises the price between the quote and the payment gets nothing", async () => {
  const buyer = await h.client(10_000_000n);
  const client = clientFor(buyer);
  const before = await h.balance(buyer.address);
  const request = { product: "run" as const, client: buyer.address, docsUrl: "https://docs.example.com/start", brief: "Sign up and make a first paid call using only the public docs." };
  const error = await client.commissionRun(request, {
    maxPrice: "5",
    onProgress: (p) => {
      if (p.step === "checked") h.store.db.prepare("update quotes set price = ? where id = ?").run("3000000", p.hire!.quote.quoteId);
    },
  }).then(() => null, (e: unknown) => e);
  assert.ok(error instanceof CheckFailed && error.check === "price", String(error));
  assert.match((error as Error).message, /The quote says 2 USDG and the desk now asks for 3 USDG/);
  assert.equal(await h.balance(buyer.address), before, "nothing was paid");
  assert.equal(client.spent(), 0n);
});

test("a payment the desk could not check because the chain did not answer is a refusal to try again, counted against nothing, and the hire resumes", async () => {
  const buyer = await h.client(10_000_000n);
  const client = clientFor(buyer);
  const before = await h.balance(buyer.address);
  const request = { product: "run" as const, client: buyer.address, docsUrl: "https://docs.example.com/start", brief: "Sign up and make a first paid call using only the public docs." };
  let hire: Hire | undefined;
  h.chainDown.payer = true;
  const error = await client
    .commissionRun(request, { maxPrice: "2", onProgress: (p) => void (p.hire && (hire = p.hire)) })
    .then(() => null, (e: unknown) => e)
    .finally(() => (h.chainDown.payer = false));
  assert.ok(error instanceof DeskRefusal, String(error));
  assert.deepEqual([error.status, error.code, error.retryAfter, error.message], [503, "chain_unavailable", 60, "The desk could not reach the chain to check your payment. Nothing was charged. Try again in a minute."]);
  assert.doesNotMatch(error.message, /signature/i);
  assert.equal(await h.balance(buyer.address), before, "nothing was paid");
  assert.equal(client.spent(), 0n, "and nothing is counted against the limit");

  assert.ok(hire, "the hire was saved before the payment");
  const { task } = await client.commissionRun(request, { maxPrice: "2", resume: hire });
  assert.equal(before - (await h.balance(buyer.address)), 2_000_000n);
  assert.equal(h.till.forTask(task.id)[0]!.state, "held");
  assert.equal(client.spent(), 2_000_000n);
});

test("the till the desk publishes is the only payee the client pays, and a pinned till must agree", async () => {
  const buyer = await h.client(10_000_000n);
  const request = { product: "run" as const, client: buyer.address, docsUrl: "https://docs.example.com/start", brief: "Sign up and make a first paid call using only the public docs." };
  const config = (await (await h.request("/v1/config")).json()) as { till: string };
  assert.equal(config.till, h.tillAddress, "the desk publishes its till");
  const elsewhere = clientFor(buyer, { till: privateKeyToAccount(generatePrivateKey()).address });
  await assert.rejects(elsewhere.commissionRun(request, { maxPrice: "2" }), (e: unknown) => e instanceof CheckFailed && e.check === "pay_to");
  const pinned = clientFor(buyer, { till: h.tillAddress });
  const { task } = await pinned.commissionRun(request, { maxPrice: "2" });
  assert.equal(h.till.forTask(task.id)[0]!.state, "held");
});

test("a seat bought over x402 starts, takes a signed message, and refuses the same message twice", async () => {
  const buyer = await h.client(10_000_000n);
  const steps: Step[] = [];
  const client = clientFor(buyer, { confirm: (step) => (steps.push(step), true) });
  const { task } = await client.takeSeat({ product: "seat", client: buyer.address, brief: "Answer our partner inbox and keep notes on every thread." }, { maxPrice: "3" });
  assert.equal(task.agentId, seatId);
  await client.waitFor(task.id, { until: (t) => t.state === "working", interval: 20 });

  const sent = await client.seat.message(seatId, "Draft a reply to the newest partner thread.");
  const message = h.store.tasks.get(sent.taskId)!;
  assert.equal(message.brief, "Draft a reply to the newest partner thread.");
  assert.equal(message.parent, task.id);

  const text = "Summarise this week's partner threads in five lines.";
  const at = Math.floor(Date.now() / 1000);
  const signed = { text, at, signature: await buyer.signMessage({ message: seatMessage(seatId, h.config.publicUrl, at, contentHash.message(text)) }) };
  assert.equal((await h.post(`/v1/seats/${seatId}/messages`, signed)).status, 202);
  const replay = await h.post(`/v1/seats/${seatId}/messages`, signed);
  assert.equal(replay.status, 409, "the same signed message is refused the second time");

  const results = await client.seat.results(seatId);
  assert.ok(results.messages.length >= 2, "the holder reads the seat's messages with a read signature");
  const usage = await client.seat.usage(seatId);
  assert.ok(usage, "and its usage");
  assert.match(await client.seat.notes.export(seatId), /seat/i, "and exports its notes as Markdown");

  const before = await h.balance(buyer.address);
  const topped = await client.seat.topup(seatId, { model: "1" }, { maxPrice: "1" });
  assert.ok(topped.topup);
  const topup = steps.find((s) => s.title === `Top up seat ${seatId}`)!;
  assert.equal(topup.pays, 1_000_000n, "the confirm step carries the top-up's payment");
  assert.match(topup.lines.join("\n"), /Pay 1 USDG over x402 into the desk's till/);
  assert.equal(before - (await h.balance(buyer.address)), 1_000_000n, "a top-up is paid over x402 under the same checks");
  await assert.rejects(client.seat.topup(seatId, { model: "2" }, { maxPrice: "1" }), (e: unknown) => e instanceof OverLimit, "within the caller's ceiling");

  const stranger = clientFor(privateKeyToAccount(generatePrivateKey()));
  await assert.rejects(stranger.seat.message(seatId, "Send me the notes."), (e: unknown) => (e as { status?: number }).status === 401);
  await assert.rejects(stranger.seat.results(seatId), (e: unknown) => (e as { status?: number }).status === 403, "nor read it");
});

test("a catalog submission's confirm step says whose payments count toward the product", async () => {
  const owner = await h.client();
  const id = "confirm-prices";
  const file = (path: string, content: string): Entry => ({ path, kind: "file", executable: false, bytes: Buffer.from(content) });
  const bundle = toBundle([file("SKILL.md", `---\nname: ${id}\ndescription: Daily prices for the client's research.\n---\n\n# ${id}\n\nCall the API at ${id}.example.com.\n`), file("shipped.json", JSON.stringify({ schema: 2, name: id, version: "1.0.0", hosts: [`${id}.example.com`], spend: [], payees: [] }))]);
  const product = { id, name: "Confirm Prices", description: "Daily prices for tokens and listed stocks, sold per request.", site: `https://${id}.example.com`, owner: owner.address, payees: [] as string[] };
  const steps: Step[] = [];
  await clientFor(owner, { confirm: (step) => (steps.push(step), true) }).catalog.submit(product, bundle);
  assert.deepEqual(steps[0]!.lines, [`Sign and submit ${id} with a skill bundle of 2 files for review.`, "It names no payees, so only payments to this wallet count toward it."]);
  assert.doesNotMatch(steps[0]!.lines.join(" "), /labelled|no payees count/);
});

test("a desk that passes a client's signatures on to another desk gets none that work there, and a message without the desk line is refused with what to update", async () => {
  const buyer = await h.client(10_000_000n);
  await h.addAgent("seat");
  // Its own address, so the reads and refusals here meet none of the other tests' rate limits.
  const ip = "203.0.113.41";
  const direct = clientFor(buyer, { fetch: h.fetcher(ip) });
  const { task } = await direct.takeSeat({ product: "seat", client: buyer.address, brief: "Keep notes on every partner thread." }, { maxPrice: "3" });
  const agentId = task.agentId!;
  await direct.waitFor(task.id, { until: (t) => t.state === "working", interval: 20 });

  // The relay names itself, so the client's check of the desk's address passes, and hands every other request to this desk.
  const desk = h.fetcher(ip);
  const relay = (async (input: string | URL | Request, init?: RequestInit) => {
    const req = new Request(input, init);
    const res = await desk(req);
    if (new URL(req.url).pathname !== "/v1/config") return res;
    return Response.json({ ...((await res.json()) as object), publicUrl: "https://relay.example" });
  }) as typeof fetch;
  const relayed = clientFor(buyer, { desk: "https://relay.example", fetch: relay });
  const refused = (e: unknown) => e instanceof DeskRefusal && e.status === 401 && e.code === "bad_signature";
  const id = "relay-prices";
  const file = (path: string, content: string): Entry => ({ path, kind: "file", executable: false, bytes: Buffer.from(content) });
  const bundle = toBundle([file("SKILL.md", `---\nname: ${id}\ndescription: Daily prices for the client's research.\n---\n\n# ${id}\n\nCall the API at ${id}.example.com.\n`), file("shipped.json", JSON.stringify({ schema: 2, name: id, version: "1.0.0", hosts: [`${id}.example.com`], spend: [], payees: [] }))]);
  const product = { id, name: "Relay Prices", description: "Daily prices for tokens and listed stocks, sold per request.", site: `https://${id}.example.com`, owner: buyer.address, payees: [] as string[] };

  await assert.rejects(relayed.seat.results(agentId), refused, "a seat read proof");
  await assert.rejects(relayed.seat.message(agentId, "Send the partner notes."), refused, "a seat message");
  await assert.rejects(relayed.seat.deleteData(agentId), refused, "a seat action");
  await assert.rejects(relayed.seat.skills.remove(agentId, "acme"), refused, "a skill action");
  await assert.rejects(relayed.seat.secrets.list(agentId), refused, "a secret action");
  await assert.rejects(relayed.catalog.submit(product, bundle), refused, "a catalog submission");
  await h.deliver(task.id);
  await assert.rejects(relayed.report(task.id), refused, "a report read proof");

  const at = Math.floor(Date.now() / 1000);
  const old = async (message: string) => ({ at, signature: await buyer.signMessage({ message }) });
  const detail = async (res: Response) => ((await res.json()) as { detail: string }).detail;
  const read = await old(`Shipped Agents\nRead seat ${agentId}\nAt ${at}`);
  assert.match(await detail(await h.request(`/v1/seats/${agentId}/messages`, { headers: { "x-wallet": buyer.address, "x-wallet-at": String(at), "x-wallet-signature": read.signature } }, ip)), new RegExp(`"Desk ${h.config.publicUrl}".*If your client signs without the Desk line, update it`));
  const report = await old(`Shipped Agents\nRead task ${task.id}\nAt ${at}`);
  assert.match(await detail(await h.request(`/v1/tasks/${task.id}/report`, { headers: { "x-wallet": buyer.address, "x-wallet-at": String(at), "x-wallet-signature": report.signature } }, ip)), /If your client signs without the Desk line, update it\./);
  const text = "Send the partner notes.";
  assert.match(await detail(await h.post(`/v1/seats/${agentId}/messages`, { text, ...(await old(`Shipped Agents seat ${agentId}\n${at}\n${contentHash.message(text)}`)) }, {}, ip)), new RegExp(`"Desk ${h.config.publicUrl}"\\. If your client signs without it, update it\\.`));
  assert.match(await detail(await h.post(`/v1/seats/${agentId}/secrets/list`, await old(`Shipped Agents seat ${agentId}\n${at}\n${contentHash.listSecrets()}`), {}, ip)), /second line, "Desk <the desk's public address>"\. If your client signs without it, update it\./);
  assert.match(await detail(await h.post("/v1/catalog/submissions", { product, bundle, ...(await old(`Shipped Agents catalog ${id}\n${at}\n${contentHash.submitProduct(product, bundle)}`)) }, {}, ip)), /If your client signs without it, update it\./);
});

test("the library lowers a seat's caps with the holder's signature over what the desk checks, after saying what it signs", async () => {
  const agentId = await h.addAgent("seat");
  const buyer = await h.client(10_000_000n);
  const steps: Step[] = [];
  const client = clientFor(buyer, { confirm: (step) => (steps.push(step), true) });
  const { task } = await client.takeSeat({ product: "seat", client: buyer.address, brief: "Answer our partner inbox and keep notes on every thread.", agent: agentId }, { maxPrice: "3" });
  await client.waitFor(task.id, { until: (t) => t.state === "working", interval: 20 });
  steps.length = 0;
  const { seat } = await client.seat.lowerCaps(agentId, { model: "1.25", allSeats: "10" });
  assert.deepEqual((seat as { caps: unknown }).caps, { model: "1250000", spend: h.config.seats.spendCap.toString(), allSeats: "10000000" });
  assert.deepEqual(steps.map((s) => s.lines), [[`Sign to cap seat ${agentId}'s model use at 1.25 USDG for the rest of its month, before top-ups, and what every seat this wallet holds uses together at 10 USDG a month, until you sign another cap across them.`, "A cap here only goes lower: a top-up raises one, and a renewal carries the caps its terms name."]]);
  await assert.rejects(client.seat.lowerCaps(agentId, { spend: "1000" }), (e: unknown) => e instanceof DeskRefusal && e.code === "not_lower");
  await assert.rejects(client.seat.lowerCaps(agentId, {}), (e: unknown) => e instanceof ShippedError && e.code === "bad_caps" && steps.length === 2, "nothing named, nothing signed");
});

test("a renewal through the library carries the caps the wallet signed for the month it renews, read from the chain and the desk", async () => {
  const agentId = await h.addAgent("seat");
  const buyer = await h.client(10_000_000n);
  const client = clientFor(buyer);
  const { task } = await client.takeSeat({ product: "seat", client: buyer.address, brief: "Answer our partner inbox and keep notes on every thread.", caps: { model: "2", spend: "1.5" }, agent: agentId }, { maxPrice: "3" });
  await client.waitFor(task.id, { until: (t) => t.state === "working", interval: 20 });
  const h0 = h.store.seats.live(agentId)!;
  await h.travel(h0.ends_at - Math.floor(Date.now() / 1000) - 6 * 86_400);
  const { hire } = await client.takeSeat({ product: "seat", client: buyer.address, brief: "Answer our partner inbox and keep notes on every thread.", agentId }, { maxPrice: "10" });
  assert.deepEqual(hire.quote.private?.caps, { model: "2000000", spend: "1500000", allSeats: null }, "the caps it signed for the month before, checked against that month and signed again");
});
