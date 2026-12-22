import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { concat, createTestClient, custom, encodeAbiParameters, encodeEventTopics, getAddress, http, keccak256, numberToHex, pad, parseAbiItem, parseUnits, stringToBytes, zeroAddress, type Address, type Hash, type PrivateKeyAccount } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import type { BetaMessage } from "@anthropic-ai/sdk/resources/beta/messages/messages";
import { canonical, DEEDS } from "@shippedcalls/sdk";
import { accountsOf, gasBook } from "../src/accounts.ts";
import type { Agent } from "../src/agents.ts";
import { EXIT, main } from "../src/bin/cli.ts";
import { USDG } from "../src/chain.ts";
import type { Io } from "../src/client/terminal.ts";
import { CheckFailed, createClient, describeState, ShippedError } from "../src/client.ts";
import { DELIVERY_V3, DELIVERY_V4, type DeliveryDocument } from "../src/delivery.ts";
import type { Deliverable } from "../src/envelope.ts";
import { loopDriver, type MessagesApi } from "../src/model.ts";
import { MAX_AUTHORIZATION_SECONDS } from "../src/ledger.ts";
import { storeHires } from "../src/numbers.ts";
import { checkRefund, PART_REFUND, PART_REFUND_TAKEN, payArgs, REFUND_ABI, REFUND_AFTER, refundFor, refundNonce, refundOn, spentIn, usableNow, voidArgs, type Refund, type RefundJob } from "../src/refund.ts";
import { refundsOpen } from "../src/refunds.ts";
import { createWorker, paybackOf } from "../src/worker.ts";
import { readsOf, withDeeds, type Deed } from "./deeds.ts";
import { until } from "./desk-world.ts";
import { hireWorld, type HireWorld } from "./hire-world.ts";

let h: HireWorld;
before(async () => {
  h = await hireWorld({ env: { SA_PRICE_JOB_MIN: "5", SA_PRICE_JOB_MAX: "1000", SA_HIRE_MIN: "50", SA_HIRE_BOND_CAP: "10", SA_BOND_DAY: "1000", SA_SUBAGENTS: "8", SA_TASK_MODEL_CAP: "40", SA_TASK_MODEL_SHARE_BPS: "5000", SA_HIRE_MODEL_CAP: "100", SA_REPORT_READING: "0", SA_REPORT_EDIT: "0" } });
});
after(() => h.stop());

const SHARE = 25_000_000n;

const deeds = new Map<string, Deed>();
const transport = () => withDeeds(h, deeds);

/** Parts whose title says "missing" never deliver until a note asks for them again. */
function driver() {
  const api: MessagesApi = {
    stream(params) {
      const first = JSON.stringify(params.messages[0]);
      const turn = params.messages.filter((m) => m.role === "assistant").length;
      const asked = JSON.stringify(params.messages.slice(1)).includes("asks for a revision");
      const deliver = !first.includes("missing") || asked;
      const content = deliver ? [{ type: "tool_use", id: `toolu_${Math.random()}`, name: "deliver", input: { summary: "Profiled the seller, with its source.", body: "The seller, what it sells and where that is stated.", stuck: [] } }] : [{ type: "text", text: "Nothing.", citations: null }];
      return { finalMessage: async () => ({ id: `msg_${turn}`, type: "message", role: "assistant", model: "claude-opus-5-5", content, stop_reason: deliver ? "tool_use" : "end_turn", stop_sequence: null, stop_details: null, container: null, context_management: null, diagnostics: null, usage: { input_tokens: 500, output_tokens: 50, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, cache_creation: null, server_tool_use: null, iterations: null } }) as unknown as BetaMessage };
    },
  };
  return loopDriver(api, { model: "claude-opus-5-5", effort: "high", maxTokens: 64_000, compactAt: 150_000 });
}

const anvil = () => createTestClient({ mode: "anvil", chain: h.chains.chain, transport: http(h.w.url) });
const balance = (who: Address) => h.balance(who);

async function hired(titles: string[], { old = false, buyer: named }: { old?: boolean; buyer?: PrivateKeyAccount } = {}) {
  const buyer = named ?? (await h.client(1_000_000_000n));
  const reviewer = await h.client();
  const price = SHARE * BigInt(titles.length);
  const q = await h.quote({ product: "job", client: buyer.address, title: "Seller scan", brief: "Profile the x402 sellers on Base, each with its source.", amount: String(price / 1_000_000n), deadline: Math.floor(Date.now() / 1000) + 3 * 3600, reviewer: reviewer.address, parts: titles.map((title) => ({ amount: "25", title })), subagents: true });
  if (old) {
    // As a desk quoted and the client signed before the refund was in the terms.
    const { refund: _, ...terms } = q.terms as Record<string, unknown>;
    h.store.db.prepare("update quotes set terms = ? where id = ?").run(canonical({ ...terms, stepOne: DELIVERY_V3 }), q.quoteId);
  }
  const { task } = (await (await h.post(`/v1/quotes/${q.quoteId}/accept`, { signature: await h.sign(buyer, q) })).json()) as { task: { id: string } };
  await until(() => h.store.tasks.get(task.id)!.state === "awaiting_funds", "the job to open");
  const jobId = h.store.tasks.get(task.id)!.job_id!;
  const bond = price / 10n < 10_000_000n ? price / 10n : 10_000_000n;
  const deed: Deed = { status: 1, ruling: 0, remainderBps: 0, balance: price + bond, client: getAddress(buyer.address), reviewer: getAddress(reviewer.address) };
  deeds.set(jobId, deed);
  const stateOf = () => (deed.status === 1 ? "in_progress" : deed.remainderBps === 10_000 ? "paid" : "refunded");
  Object.assign(h.jobs.get(h.agentId)!, {
    get: async (id: string) => ({ id, state: deeds.get(id)!.status === 1 ? "in_progress" : deeds.get(id)!.remainderBps === 10_000 ? "paid" : "refunded", funded: true, escrow: String(deeds.get(id)!.balance), deadline: 0, refundableAt: 0, url: null }),
    owed: async () => "0",
    evidence: async (id: string, uri: string, hash: Hash) => {
      const tx = await h.chains.writer(h.agent).sendTransaction({ account: h.agent, chain: h.chains.chain, to: DEEDS, data: concat([pad(numberToHex(BigInt(id)), { size: 32 }), encodeAbiParameters([{ type: "string" }, { type: "bytes32" }], [uri, hash])]) });
      await h.w.reads.waitForTransactionReceipt({ hash: tx });
      return { id, tx: { hash: tx } };
    },
  });
  // The agent posted its bond, as its ledger has it.
  const book = h.books(h.agentId);
  const entry = book.authorize(h.policy, h.agent.address, { kind: "bond", agentId: h.agentId, scope: `task:${task.id}`, client: buyer.address, mark: null, product: null, skill: null, purpose: "Worker bond on the job", chainId: 31337, asset: USDG, amount: bond, to: DEEDS });
  book.settle(entry.seq, `0x${"b0".repeat(32)}`);
  h.store.tasks.update(task.id, { state: "working" });
  const settle = async (accepted: boolean, blocks = 25) => {
    Object.assign(deed, { status: 4, ruling: accepted ? 1 : 2, remainderBps: accepted ? 10_000 : 0, at: (await h.w.reads.getBlockNumber()) + 1n });
    // What the registry then credits the agent: price and bond less its 1%, which it collects to its wallet.
    if (accepted) await h.mint(h.agent.address, deed.balance - deed.balance / 100n);
    if (blocks) await anvil().mine({ blocks });
  };
  return { buyer, reviewer, taskId: task.id, jobId, price, bond, settle, stateOf };
}

const agentWith = (account: PrivateKeyAccount) => ({ id: BigInt(h.agentId), row: h.store.agents.get(h.agentId)!, account, shipped: { jobs: h.jobs.get(h.agentId) } }) as unknown as Agent;
function worker(account: PrivateKeyAccount = h.agent, { refuses = () => false, clock }: { refuses?: () => boolean; clock?: () => number } = {}) {
  const gas = gasBook(h.store.db);
  const writer: typeof h.chains.writer = (by, ...rest) => {
    if (refuses()) throw new Error("USDG refuses the transfer");
    return h.chains.writer(by, ...rest);
  };
  const chains = { ...h.chains, writer, reads: readsOf(transport()) };
  return createWorker({ pause: null, config: h.config, chains, store: h.store, pool: { get: () => agentWith(account), all: () => [agentWith(account)] }, books: h.books, policy: h.policy, enclave: h.enclave, driver: driver(), skills: () => ({ prompt: "", active: [] }), products: () => [], hooks: h.desk.hooks, seatGate: () => ({ left: () => 0n, stop: () => null, release: () => {} }), gas, ...(clock ? { clock } : {}) });
}
const clientFor = (wallet: PrivateKeyAccount, extra: Record<string, unknown> = {}) => createClient({ desk: "http://desk.test", chainId: 31337, transport: transport(), wallet, fetch: h.fetcher(), maxWait: 1, ...extra });
const refundIn = (taskId: string) => (JSON.parse(h.store.tasks.get(taskId)!.deliverable!) as Deliverable).refund!;
const spent = (r: Refund) => h.w.reads.readContract({ address: USDG, abi: REFUND_ABI, functionName: "authorizationState", args: [r.order.from, r.order.nonce] });
/** Sends an order as anyone can; false when USDG refuses it. */
async function send(order: Refund["order"], by = h.agent) {
  const wallet = h.chains.writer(by);
  try {
    const hash = await wallet.writeContract({ account: by, chain: h.chains.chain, address: USDG, abi: REFUND_ABI, functionName: "transferWithAuthorization", args: payArgs(order) });
    return (await h.w.reads.waitForTransactionReceipt({ hash })).status === "success";
  } catch {
    return false;
  }
}
async function passes(w: ReturnType<typeof worker>, n = 3) {
  for (let i = 0; i < n; i++) {
    await w.tick();
    // Blocks enough that what just landed is past any reorganisation.
    await anvil().mine({ blocks: 80 });
  }
}

test("what comes back is the failed parts' shares, out of the pay after Shipped's fee and never out of the bond", () => {
  const job = { price: 500_000_000n, bond: 10_000_000n, feeBps: 100, shares: Array.from({ length: 100 }, () => "5000000"), rule: { feeFrom: "shipped" as const } };
  assert.equal(refundFor(job, [3, 17, 41]), 15_000_000n);
  assert.equal(refundFor(job, []), 0n);
  // 99 of 100: their shares are 495, and the pay after the fee on price and bond is 494.90.
  assert.equal(refundFor(job, Array.from({ length: 99 }, (_, i) => i + 1)), 494_900_000n);
  // Where the terms have the client bear the fee, it is the 1% of what comes back.
  const bears = { ...job, rule: { feeFrom: "client" as const } };
  assert.equal(refundFor(bears, [3, 17, 41]), 14_850_000n);
  assert.equal(refundFor(bears, Array.from({ length: 99 }, (_, i) => i + 1)), 490_050_000n);
  assert.equal(refundFor({ ...job, shares: ["400000000", "100000000"] }, [1]), 400_000_000n, "by each part's own share");
});

test("a client's check holds the refund to the signed terms: the parts, the amount, the payee, the date, the number and the signature", async () => {
  const agent = privateKeyToAccount(generatePrivateKey());
  const job: RefundJob = { chainId: 4663, jobId: "77", client: privateKeyToAccount(generatePrivateKey()).address, agentWallet: agent.address, rule: { rule: PART_REFUND, from: 1_900_000_000, feeFrom: "shipped" }, price: 100_000_000n, bond: 10_000_000n, feeBps: 100, shares: ["40000000", "30000000", "30000000"] };
  const good = (await refundOn(agent, job, [2], 1))!;
  assert.deepEqual(await checkRefund(job, [2], good), []);
  assert.equal(await refundOn(agent, job, [], 1), null);
  assert.deepEqual(await checkRefund(job, [], null), []);
  const cases: [string, Refund | null, RegExp][] = [
    ["none for a missing part", null, /carries no refund/],
    ["another part", { ...good, parts: [3] }, /not for the parts/],
    ["a smaller amount", (await refundOn(agent, { ...job, shares: ["40000000", "20000000", "40000000"] }, [2], 1))!, /not those parts' shares/],
    ["the fee taken off when the terms say it is not", (await refundOn(agent, { ...job, rule: { ...job.rule, feeFrom: "client" } }, [2], 1))!, /not those parts' shares/],
    ["another payee", (await refundOn(agent, { ...job, client: agent.address }, [2], 1))!, /does not pay the client/],
    ["another wallet", (await refundOn(privateKeyToAccount(generatePrivateKey()), job, [2], 1))!, /not signed by the agent's wallet/],
    ["a later date", (await refundOn(agent, { ...job, rule: { ...job.rule, from: job.rule.from + 1 } }, [2], 1))!, /cannot be used from the date/],
    ["another job's number", (await refundOn(agent, { ...job, jobId: "78" }, [2], 1))!, /number of this job/],
    ["an order good for a minute", { ...good, order: { ...good.order, validBefore: good.order.validAfter + 60 } }, /from the date the terms give, for a year/],
    ["an amount that is no number", { ...good, amount: "lots" }, /cannot be read/],
    ["no order", { ...good, order: undefined } as never, /cannot be read/],
    ["an address that is none", { ...good, order: { ...good.order, to: "0x12" } } as never, /cannot be read/],
    ["a changed order", { ...good, order: { ...good.order, validBefore: good.order.validBefore + 1 } }, /not signed by the agent's wallet/],
  ];
  for (const [what, refund, says] of cases) assert.match((await checkRefund(job, [2], refund)).join(" "), says, what);
  assert.notEqual(refundNonce(job, 1), refundNonce(job, 2), "each delivery's order has a number of its own");
});

test("an accepted hire with parts missing pays their shares back once, before any revenue, and books it apart", async () => {
  const { buyer, reviewer, taskId, price, bond, settle } = await hired(["One", "Two, missing", "Three", "Four, missing"]);
  const w = worker();
  await w.tick();
  const task = h.store.tasks.get(taskId)!;
  assert.equal(task.state, "delivered", task.error ?? "");
  const doc = JSON.parse(task.delivery!) as DeliveryDocument;
  assert.equal(doc.format, DELIVERY_V4);
  assert.deepEqual([doc.refund!.amount, doc.refund!.parts, doc.parts!.map((p) => p.amount)], [String(2n * SHARE), [2, 4], Array(4).fill(String(SHARE))]);

  // The client and the reviewer see the choice and its exact amount before anyone rules, checked against the signed terms.
  const seen = await clientFor(reviewer).delivery(taskId, { allowUnattested: true });
  assert.deepEqual(seen.verdict.failures, [], JSON.stringify(seen.verdict.checks));
  assert.match(seen.verdict.checks.find((c) => c.name === "refund")!.detail, /^50 USDG comes back to the client on an acceptance, for parts 2 and 4/);
  const view = await clientFor(buyer).task(taskId);
  assert.deepEqual([view.refund!.state, view.refund!.amount], ["offered", "50000000"]);
  assert.match(describeState(view), /On an acceptance, 50 USDG for parts 2 and 4, which were not delivered, comes back to the client\.$/);
  const said: string[] = [];
  const ruling = clientFor(reviewer, { confirm: (step: { lines: string[] }) => (said.push(...step.lines), false), jobs: () => ({ get: async () => ({ state: "in_progress" }) }) });
  await assert.rejects(ruling.accept(taskId, "Good", { allowUnattested: true }));
  assert.match(said[0]!, /50 USDG comes back to the client 0x\w+ for parts 2 and 4, which were not delivered, and the agent is paid the other 50 USDG, less Shipped's fee\./);

  // Accepting pays out the price less that amount, so an amount the chain did not let the client check is not accepted.
  const blind = clientFor(reviewer, { transport: custom({ request: async ({ method, params }: { method: string; params?: unknown }) => {
    if (method === "eth_call" && (params as [{ to?: string }])[0]?.to?.toLowerCase() === DEEDS.toLowerCase()) throw new Error("The node is down.");
    return transport()({}).request({ method, params } as never);
  } }) });
  await assert.rejects(blind.accept(taskId, "Good", { allowUnattested: true }), (e: unknown) => e instanceof CheckFailed && e.check === "refund" && /was not checked against the signed terms/.test(e.message));

  const refund = refundIn(taskId);
  assert.equal(await send(refund.order), false, "the order cannot be sent before its date");
  assert.equal(refundsOpen(h.store.db, h.agentId), true);

  const before = { client: await balance(buyer.address), revenue: await balance(h.config.revenueWallet!) };
  await settle(true, 0);
  await w.tick();
  assert.deepEqual([await balance(buyer.address), h.store.tasks.get(taskId)!.released_at], [before.client, null], "nothing goes back while a reorganisation could still take the acceptance away");
  await passes(w);
  assert.equal((await balance(buyer.address)) - before.client, 2n * SHARE);
  const fee = (price + bond) / 100n;
  assert.equal((await balance(h.config.revenueWallet!)) - before.revenue, price - fee - 2n * SHARE, "only what is left of the pay is revenue, and the bond stays with the agent");
  const ended = h.store.tasks.get(taskId)!;
  assert.deepEqual([ended.state, ended.outcome], ["paid", "accepted"]);
  const paid = (await clientFor(buyer).task(taskId)).refund!;
  assert.deepEqual([paid.state, paid.tx !== null], ["paid", true]);
  assert.equal(refundsOpen(h.store.db, h.agentId), false);
  const listed = storeHires({ config: h.config, store: h.store, index: { allEngagements: () => [] } as never, desk: h.w.accounts.desk.address })().hires.find((x) => x.job?.id === task.job_id)!;
  assert.deepEqual(listed.job!.refund, { amount: String(2n * SHARE), tx: paid.tx }, "the public hires export names the refund");
  await passes(w);
  assert.equal((await balance(buyer.address)) - before.client, 2n * SHARE, "and nothing more on any later pass");

  const entries = h.books(h.agentId).payments((e) => e.scope === `task:${taskId}` && (e.kind === "refund" || e.kind === "sweep"));
  assert.deepEqual(entries.map((e) => [e.kind, e.amount, e.status]), [["refund", "50000000", "settled"], ["sweep", String(price - fee - 2n * SHARE), "settled"]]);
  const { totals } = accountsOf({ store: h.store, books: h.books, config: h.config }).report({ from: 0, to: Math.floor(Date.now() / 1000) + 60, label: "all" }, { task: taskId });
  const sum = (item: string, label?: string) => totals.filter((l) => l.item === item && (label === undefined || l.label === label)).reduce((n, l) => n + parseUnits(l.amount, 6), 0n);
  assert.equal(sum("revenue") + sum("registry_fee") + sum("bond_fee") + sum("refunded", "part_refund"), price, "the price is accounted for, and the refund is in no revenue");
  assert.deepEqual([sum("refunded", "made_good"), sum("made_good")], [0n, 0n]);
  await w.stop();
});

test("a desk that stops anywhere between the acceptance and the booking still pays the client back, and once", async () => {
  for (const where of ["before the payment is signed", "after it landed"] as const) {
    const { buyer, taskId, settle } = await hired(["One", "Two, missing", "Three"]);
    const first = worker();
    await first.tick();
    await settle(true);
    const before = await balance(buyer.address);
    let stops = 1;
    const stopping = { ...h.agent, signTypedData: (async (data: { primaryType: string }) => {
      if (where === "before the payment is signed" && data.primaryType === "TransferWithAuthorization" && stops-- > 0) throw new Error("the desk stopped here");
      return h.agent.signTypedData(data as never);
    }) as typeof h.agent.signTypedData } as PrivateKeyAccount;
    await first.stop();
    const second = worker(stopping);
    await second.tick();
    await second.stop();
    assert.equal((await balance(buyer.address)) - before, where === "after it landed" ? SHARE : 0n, where);
    const third = worker();
    await passes(third, 5);
    assert.equal((await balance(buyer.address)) - before, SHARE, `${where}: once`);
    assert.equal(h.store.tasks.get(taskId)!.state, "paid", where);
    await third.stop();
  }
});

test("a client collects without the desk once the date has come, and the desk then books that payment and sends none", async () => {
  const { buyer, taskId, settle } = await hired(["One", "Two, missing"]);
  const w = worker();
  await w.tick();
  const kept = h.store.tasks.get(taskId)!.delivery!;
  await w.stop();
  const alone = clientFor(buyer, { fetch: async () => { throw new Error("the desk is gone"); } });
  await assert.rejects(alone.collectRefund(taskId, { stepOne: kept }), (e: unknown) => e instanceof ShippedError && e.code === "not_accepted");
  await settle(true);
  await assert.rejects(alone.collectRefund(taskId, { stepOne: kept }), (e: unknown) => e instanceof ShippedError && e.code === "too_early");
  const forged = JSON.parse(kept) as DeliveryDocument;
  forged.refund!.order.value = "49000000";
  await assert.rejects(alone.collectRefund(taskId, { stepOne: canonical(forged) }), /not one job \d+'s agent signed/);
  // Signed well, by a wallet that is not the job's agent: the client sends nothing on it.
  const stranger = privateKeyToAccount(generatePrivateKey());
  const { order } = forged.refund!;
  forged.refund = (await refundOn(stranger, { chainId: 31337, jobId: forged.jobId!, client: getAddress(buyer.address), agentWallet: stranger.address, rule: { rule: PART_REFUND, from: order.validAfter, feeFrom: "shipped" }, price: 2n * SHARE, bond: 0n, feeBps: 100, shares: [String(SHARE), String(SHARE)] }, [2], 1))!;
  await assert.rejects(alone.collectRefund(taskId, { stepOne: canonical(forged) }), (e: unknown) => e instanceof CheckFailed && /not one job \d+'s agent signed/.test(e.message));

  const before = await balance(buyer.address);
  const { deadline } = JSON.parse(kept).delivered as { deadline: number };
  await h.travel(deadline + h.config.reviewWindow + REFUND_AFTER - Math.floor(Date.now() / 1000) + 60);
  await assert.rejects(alone.collectRefund(taskId, { stepOne: kept }), (e: unknown) => e instanceof ShippedError && e.code === "no_gas");
  await anvil().setBalance({ address: buyer.address, value: 10n ** 18n });
  const sent = await alone.collectRefund(taskId, { stepOne: kept });
  assert.deepEqual([sent.amount, sent.to, sent.state, sent.tx !== null], [SHARE, getAddress(buyer.address), "sent", true]);
  assert.equal((await balance(buyer.address)) - before, SHARE);
  const again = await alone.collectRefund(taskId, { stepOne: kept });
  assert.deepEqual([again.state, again.tx, await balance(buyer.address) - before], ["paid", sent.tx, SHARE], "asked again, it names the payment and sends nothing");

  const back = worker();
  await passes(back, 4);
  assert.equal((await balance(buyer.address)) - before, SHARE);
  const [entry] = h.books(h.agentId).payments((e) => e.scope === `task:${taskId}` && e.kind === "refund");
  assert.deepEqual([entry!.status, entry!.tx], ["settled", sent.tx]);
  assert.equal(h.store.tasks.get(taskId)!.state, "paid");
  await back.stop();
});

test("in the CLI, step one is saved before the ruling and the refund sent from that file with no desk", async () => {
  const key = generatePrivateKey();
  const buyer = privateKeyToAccount(key);
  await h.mint(buyer.address, 1_000_000_000n);
  const { taskId, settle } = await hired(["One", "Two, missing"], { buyer });
  const w = worker();
  await w.tick();
  await w.stop();
  const dir = mkdtempSync(join(tmpdir(), "sa-refund-"));
  const run = async (argv: string[], fetch: typeof globalThis.fetch = h.fetcher()) => {
    const out: string[] = [];
    const io = { out: (t: string) => out.push(t), err: (t: string) => out.push(t), ask: async () => "", secret: async () => "", interactive: false, env: { SHIPPED_AGENTS_URL: "http://desk.test", SHIPPED_AGENTS_RPC: h.w.url, SHIPPED_AGENTS_CHAIN_ID: "31337", SHIPPED_AGENTS_HOME: dir, SHIPPED_AGENTS_KEY: key }, fetch, stdin: async () => "" } as unknown as Io;
    const code = await main(argv, io, { transport: transport(), maxWait: 1 });
    return { code, text: out.join("\n") };
  };
  try {
    const file = join(dir, "step-one.json");
    const saved = await run(["report", taskId, "--out", file, "--allow-unattested"]);
    assert.match(saved.text, /On an acceptance, 25 USDG comes back to the client for part 2\./);
    assert.match(saved.text, /Saved step one, byte for byte as served, to /);
    assert.equal(readFileSync(file, "utf8"), h.store.tasks.get(taskId)!.delivery);

    await settle(true);
    const { order } = refundIn(taskId);
    await h.travel(order.validAfter - Math.floor(Date.now() / 1000) + 60);
    await anvil().setBalance({ address: buyer.address, value: 10n ** 18n });
    const before = await balance(buyer.address);
    const gone = (async () => { throw new Error("the desk is gone"); }) as typeof globalThis.fetch;
    const sent = await run(["refund", taskId, "--step-one", file, "--yes"], gone);
    assert.equal(sent.code, 0, sent.text);
    assert.match(sent.text, new RegExp(`25 USDG went to ${buyer.address}: 0x`));
    assert.equal((await balance(buyer.address)) - before, SHARE);
    assert.match((await run(["refund", taskId, "--step-one", file, "--yes"], gone)).text, /already paid to .* Nothing was sent\./);
    writeFileSync(file, "not json");
    const bad = await run(["refund", taskId, "--step-one", file], gone);
    assert.equal(bad.code, EXIT.usage);
    assert.match(bad.text, /is not JSON\. Give the file/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a rejected hire's order is cancelled, so it pays nothing once its date has come", async () => {
  const { buyer, taskId, settle } = await hired(["One", "Two, missing"]);
  const w = worker();
  await w.tick();
  const refund = refundIn(taskId);
  await settle(false);
  await passes(w, 4);
  assert.equal(h.store.tasks.get(taskId)!.state, "refunded");
  assert.equal(await spent(refund), true, "its number is spent");
  assert.equal((await clientFor(buyer).task(taskId)).refund!.state, "cancelled");
  assert.equal(refundsOpen(h.store.db, h.agentId), false);
  const before = await balance(buyer.address);
  await h.travel(refund.order.validAfter - Math.floor(Date.now() / 1000) + 60);
  await send(refund.order);
  assert.equal(await balance(buyer.address), before);
  assert.equal(h.books(h.agentId).payments((e) => e.scope === `task:${taskId}` && e.kind === "refund").length, 0);
  await w.stop();
});

test("a refund USDG refuses stays owed: the operator hears of it, nothing of the pay is swept, and it goes out once it can", async () => {
  const { buyer, taskId, settle } = await hired(["One", "Two, missing"]);
  let refused = false;
  const w = worker(h.agent, { refuses: () => refused });
  await w.tick();
  await settle(true);
  const before = { client: await balance(buyer.address), revenue: await balance(h.config.revenueWallet!) };
  refused = true;
  await passes(w, 3);
  assert.equal(h.store.tasks.get(taskId)!.state, "delivered");
  assert.deepEqual([await balance(buyer.address), await balance(h.config.revenueWallet!)], [before.client, before.revenue]);
  const alerts = (at: number) => w.jobAlerts(at).filter((a) => a.kind === "part_refund");
  const at = Math.floor(Date.now() / 1000);
  assert.deepEqual(alerts(at), [], "not in the minutes it normally takes");
  assert.match(alerts(at + 1_000)[0]!.detail, /owes the client 25 USDG for them and has not paid it yet/);
  refused = false;
  await w.stop();
  const again = worker();
  await passes(again, 4);
  assert.equal((await balance(buyer.address)) - before.client, SHARE);
  assert.equal(h.store.tasks.get(taskId)!.state, "paid");
  assert.deepEqual(again.jobAlerts(at + 1_000).filter((a) => a.kind === "part_refund"), []);
  await again.stop();
});

test("a cancellation sent in two versions ends the order by the one that landed, and an order sent before any is booked and shown", async () => {
  const cancelled = await hired(["One", "Two, missing"]);
  const w = worker();
  await w.tick();
  const refund = refundIn(cancelled.taskId);
  const tx = await h.chains.writer(h.agent).writeContract({ account: h.agent, chain: h.chains.chain, address: USDG, abi: REFUND_ABI, functionName: "cancelAuthorization", args: await voidArgs(h.agent, 31337, refund.order) });
  h.store.db.prepare("update part_refunds set void_txs = ? where task_id = ?").run(`${tx},0x${"de".repeat(32)}`, cancelled.taskId);
  await cancelled.settle(false);
  await passes(w, 3);
  const row = () => h.store.db.prepare("select state, tx from part_refunds where task_id = ?").get(cancelled.taskId);
  assert.deepEqual({ ...row() }, { state: "void", tx });
  assert.equal(h.books(h.agentId).payments((e) => e.scope === `task:${cancelled.taskId}` && e.kind === "refund").length, 0);

  // The desk away from the ruling until after the order's date, and the client sends it on a rejected job.
  const taken = await hired(["One", "Two, missing"]);
  await w.tick();
  await w.stop();
  const order = refundIn(taken.taskId).order;
  await taken.settle(false);
  await h.mint(h.agent.address, SHARE);
  await h.travel(order.validAfter - Math.floor(Date.now() / 1000) + 60);
  assert.equal(await send(order), true);
  const back = worker();
  await passes(back, 4);
  const [entry] = h.books(h.agentId).payments((e) => e.scope === `task:${taken.taskId}` && e.kind === "refund");
  assert.deepEqual([entry!.amount, entry!.status], [String(SHARE), "settled"]);
  const { totals } = accountsOf({ store: h.store, books: h.books, config: h.config }).report({ from: 0, to: Math.floor(Date.now() / 1000) + 40 * 86_400, label: "all" }, { task: taken.taskId });
  assert.deepEqual(totals.filter((l) => ["refunded", "made_good", "revenue"].includes(l.item)).map((l) => [l.item, l.label, l.amount]), [["refunded", "part_refund", "25"], ["made_good", null, "25"]], "a loss, and in no revenue");
  assert.match(back.jobAlerts().find((a) => a.kind === "part_refund")!.detail, /was sent to 0x\w+, which its job did not owe/);
  await back.stop();
});

test("a revision that brings a missing part shrinks the refund, and the order before it is cancelled", async () => {
  const { buyer, reviewer, taskId, settle } = await hired(["One", "Two, missing", "Three, missing"]);
  const w = worker();
  await w.tick();
  const first = refundIn(taskId);
  assert.equal(first.amount, String(2n * SHARE));
  await clientFor(reviewer).revise(taskId, "Look again.", { part: 2 });
  await w.tick();
  const second = refundIn(taskId);
  assert.deepEqual([second.amount, second.parts, second.delivery], [String(SHARE), [3], 2]);
  const seen = await clientFor(reviewer).delivery(taskId, { allowUnattested: true });
  assert.deepEqual(seen.verdict.failures, [], JSON.stringify(seen.verdict.checks));
  await passes(w, 3);
  assert.deepEqual([await spent(first), await spent(second)], [true, false], "the larger order is gone while the job still waits for a ruling");
  const before = await balance(buyer.address);
  await settle(true);
  await passes(w, 4);
  assert.equal((await balance(buyer.address)) - before, SHARE);
  assert.equal(h.store.tasks.get(taskId)!.state, "paid");
  await w.stop();
});

test("a hire signed before the rule pays the whole price on an acceptance, whatever release the desk runs", async () => {
  const { buyer, taskId, price, bond, settle } = await hired(["One", "Two, missing"], { old: true });
  const w = worker();
  await w.tick();
  const doc = JSON.parse(h.store.tasks.get(taskId)!.delivery!) as DeliveryDocument;
  assert.equal(doc.format, DELIVERY_V3);
  assert.ok(!("refund" in doc) && doc.parts!.every((p) => !("amount" in p)));
  assert.ok(!("refund" in (await clientFor(buyer).task(taskId))));
  const before = { client: await balance(buyer.address), revenue: await balance(h.config.revenueWallet!) };
  await settle(true);
  await passes(w);
  assert.equal(await balance(buyer.address), before.client);
  assert.equal((await balance(h.config.revenueWallet!)) - before.revenue, price - (price + bond) / 100n);
  await w.stop();
});

test("the desk's payment and the client's order carry one number, so USDG takes one of them", async () => {
  const agent = h.agent;
  const buyer = await h.client();
  const job: RefundJob = { chainId: 31337, jobId: "9001", client: buyer.address, agentWallet: agent.address, rule: { rule: PART_REFUND, from: Math.floor(Date.now() / 1000) - 10, feeFrom: "shipped" }, price: 100_000_000n, bond: 10_000_000n, feeBps: 100, shares: ["50000000", "50000000"] };
  await h.mint(agent.address, 100_000_000n);
  const refund = (await refundOn(agent, job, [1], 1))!;
  assert.equal(await send(await usableNow(agent, 31337, refund.order, Math.floor(Date.now() / 1000) + 600)), true);
  await send(refund.order);
  assert.equal(await balance(buyer.address), 50_000_000n);
});

type AgentJobs = { get: (id: string) => Promise<{ state: string }>; evidence: (id: string, uri: string, hash: Hash) => Promise<unknown> };

/** Cancels an order's number with the agent's own key, as nothing but that wallet can; the cancellation's hash. */
async function cancel(order: Refund["order"]): Promise<Hash> {
  const hash = await h.chains.writer(h.agent).writeContract({ account: h.agent, chain: h.chains.chain, address: USDG, abi: REFUND_ABI, functionName: "cancelAuthorization", args: await voidArgs(h.agent, 31337, order) });
  await h.w.reads.waitForTransactionReceipt({ hash });
  return hash;
}

test("an order its job owes whose number was cancelled pays nothing, so the agent pays by plain transfer and the operator hears of it", async () => {
  for (const when of ["before the desk paid", "after the desk booked its payment"] as const) {
    const { buyer, taskId, price, bond, settle } = await hired(["One", "Two, missing"]);
    const first = worker();
    await first.tick();
    await settle(true);
    await first.stop();
    const { order } = refundIn(taskId);
    if (when === "after the desk booked its payment") {
      const stopping = { ...h.agent, signTypedData: (async (data: { primaryType: string }) => {
        if (data.primaryType === "TransferWithAuthorization") throw new Error("the desk stopped here");
        return h.agent.signTypedData(data as never);
      }) as typeof h.agent.signTypedData } as PrivateKeyAccount;
      const stopped = worker(stopping);
      await stopped.tick();
      await stopped.stop();
      assert.equal(h.books(h.agentId).payments((e) => e.scope === `task:${taskId}` && e.kind === "refund").length, 1, "the payment is in the ledger, unsigned");
    }
    const cancelled = await cancel(order);
    const before = { client: await balance(buyer.address), revenue: await balance(h.config.revenueWallet!) };
    const w = worker();
    await passes(w, 4);
    assert.equal((await balance(buyer.address)) - before.client, SHARE, `${when}: the client is paid all the same`);
    assert.equal((await balance(h.config.revenueWallet!)) - before.revenue, price - (price + bond) / 100n - SHARE, `${when}: and the refund is in no revenue`);
    assert.deepEqual({ ...h.store.db.prepare("select state, cancelled_in from part_refunds where task_id = ?").get(taskId) }, { state: "paid", cancelled_in: cancelled }, when);
    const entries = h.books(h.agentId).payments((e) => e.scope === `task:${taskId}` && e.kind === "refund");
    assert.deepEqual(entries.map((e) => e.status), when === "before the desk paid" ? ["settled"] : ["failed", "settled"], `${when}: the cancelled number is booked as no payment`);
    assert.notEqual(entries.at(-1)!.tx, cancelled);
    const alert = w.jobAlerts().find((a) => a.key === `part_refund:${taskId}:1:cancelled`);
    assert.match(alert?.detail ?? "", new RegExp(`was spent without paying its client, in ${cancelled}, although the job owes it\\..*paid the client by plain transfer instead, in ${entries.at(-1)!.tx}`), when);
    await w.stop();
  }
});

test("the client's refund and the CLI say whether an order was paid or cancelled, and once the desk pays a cancelled one directly, that it did", async () => {
  const key = generatePrivateKey();
  const buyer = privateKeyToAccount(key);
  await h.mint(buyer.address, 1_000_000_000n);
  const { taskId, settle } = await hired(["One", "Two, missing"], { buyer });
  const first = worker();
  await first.tick();
  await first.stop();
  const kept = h.store.tasks.get(taskId)!.delivery!;
  await settle(true);
  const cancelled = await cancel(refundIn(taskId).order);
  const gone = async () => { throw new Error("the desk is gone"); };
  const alone = clientFor(buyer, { fetch: gone });
  const owed = { amount: SHARE, to: getAddress(buyer.address), state: "cancelled", tx: cancelled };
  assert.deepEqual(await alone.collectRefund(taskId, { stepOne: kept }), { ...owed, instead: null });
  const dir = mkdtempSync(join(tmpdir(), "sa-refund-"));
  const cli = async (fetch: typeof globalThis.fetch) => {
    const out: string[] = [];
    const io = { out: (t: string) => out.push(t), err: (t: string) => out.push(t), ask: async () => "", secret: async () => "", interactive: false, env: { SHIPPED_AGENTS_URL: "http://desk.test", SHIPPED_AGENTS_RPC: h.w.url, SHIPPED_AGENTS_CHAIN_ID: "31337", SHIPPED_AGENTS_HOME: dir, SHIPPED_AGENTS_KEY: key }, fetch, stdin: async () => "" } as unknown as Io;
    assert.equal(await main(["refund", taskId, "--step-one", join(dir, "step-one.json"), "--yes"], io, { transport: transport(), maxWait: 1 }), EXIT.ok);
    return out.join("\n");
  };
  try {
    writeFileSync(join(dir, "step-one.json"), kept);
    const before = await cli(gone as typeof globalThis.fetch);
    assert.match(before, new RegExp(`The agent's wallet cancelled this order in ${cancelled}, so it can pay nothing\\. The job was accepted, so the desk pays the 25 USDG to ${getAddress(buyer.address)} by a direct transfer instead\\. If it has not arrived, give the desk's operator that transaction\\. Nothing was sent\\.`));

    const w = worker();
    await passes(w, 4);
    await w.stop();
    const direct = (await clientFor(buyer).task(taskId)).refund!.tx!;
    assert.notEqual(direct, cancelled);
    assert.deepEqual(await clientFor(buyer).collectRefund(taskId, { stepOne: kept }), { ...owed, instead: direct });
    const after = await cli(h.fetcher());
    assert.match(after, new RegExp(`The agent's wallet cancelled this order in ${cancelled}, so it can pay nothing\\. The desk paid the 25 USDG to ${getAddress(buyer.address)} by a direct transfer instead, in ${direct}\\. Nothing was sent\\.`));
    assert.doesNotMatch(after, /owes|has not arrived/, "a client who was paid is never told it is owed");

    // A desk that names a transaction which moved nothing to the client is not taken at its word.
    h.store.db.prepare("update part_refunds set tx = ? where task_id = ?").run(cancelled, taskId);
    assert.equal((await clientFor(buyer).collectRefund(taskId, { stepOne: kept })).instead, null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the client accepts only on an order whose number is unspent and whose delivery is the one in force on chain", async () => {
  const { reviewer, taskId } = await hired(["One", "Two, missing"]);
  const w = worker();
  await w.tick();
  await w.stop();
  const refund = refundIn(taskId);
  const accepted: string[] = [];
  const ruling = (confirm: () => Promise<boolean> = async () => true) => clientFor(reviewer, { confirm, jobs: () => ({ get: async () => ({ state: "in_progress" }), accept: async (id: string) => (accepted.push(id), { id, tx: { hash: `0x${"ac".repeat(32)}` } }) }) });
  const refundCheck = async () => (await clientFor(reviewer).delivery(taskId, { allowUnattested: true })).verdict.checks.find((c) => c.name === "refund")!;
  assert.equal((await refundCheck()).ok, true);

  // Spent while the reviewer reads the confirmation: nothing is sent.
  await assert.rejects(ruling(async () => (await cancel(refund.order), true)).accept(taskId, "Good", { allowUnattested: true }), (e: unknown) => e instanceof CheckFailed && e.check === "refund" && /spent while you were confirming/.test(e.message));
  assert.match((await refundCheck()).detail, /USDG shows the refund's order number already spent, by a payment or a cancellation, so the order can pay nothing\./);
  await assert.rejects(ruling().accept(taskId, "Good", { allowUnattested: true }), (e: unknown) => e instanceof CheckFailed && e.check === "report" && /refund/.test(e.message));

  // A step one whose hash is the job's latest evidence, posted as a later delivery than its refund is for.
  const other = await hired(["One", "Two, missing"]);
  const again = worker();
  await again.tick();
  await again.stop();
  const stepOne = h.store.tasks.get(other.taskId)!.delivery!;
  await (h.jobs.get(h.agentId) as unknown as AgentJobs).evidence(other.jobId, `${h.config.publicUrl}/v1/tasks/${other.taskId}/deliveries/2`, keccak256(stringToBytes(stepOne)));
  const seen = await clientFor(other.reviewer).delivery(other.taskId, { allowUnattested: true });
  assert.equal(seen.verdict.checks.find((c) => c.name === "evidence")!.ok, true, "the evidence is this step one's hash");
  assert.match(seen.verdict.checks.find((c) => c.name === "refund")!.detail, new RegExp(`The refund is for delivery 1, and the chain shows delivery 2 in force on job ${other.jobId}\\.`));
  await assert.rejects(clientFor(other.reviewer, { confirm: async () => true, jobs: () => ({ get: async () => ({ state: "in_progress" }), accept: async (id: string) => (accepted.push(id), { id, tx: { hash: `0x${"ac".repeat(32)}` } }) }) }).accept(other.taskId, "Good", { allowUnattested: true }), (e: unknown) => e instanceof CheckFailed && e.check === "report");
  assert.deepEqual(accepted, [], "no acceptance was sent");
});

test("an order is cancelled once the review window closes with no acceptance, whether or not the job has settled", async () => {
  const { buyer, taskId, jobId } = await hired(["One", "Two, missing"]);
  const first = worker();
  await first.tick();
  await first.stop();
  const refund = refundIn(taskId);
  const closes = refund.order.validAfter - REFUND_AFTER;
  const jobs = h.jobs.get(h.agentId) as unknown as AgentJobs;
  const get = jobs.get;
  let state = "ruled";
  jobs.get = async (id) => (id === jobId ? { ...(await get(id)), state } : get(id));
  try {
    // The reviewer accepted in the window, and the job is not settled yet: the order stays owed.
    deeds.set(jobId, { ...deeds.get(jobId)!, status: 2, ruling: 1 });
    const w = worker(h.agent, { clock: () => closes + 60 });
    await passes(w, 3);
    assert.equal(await spent(refund), false, "an acceptance in the window keeps the order");
    assert.match(w.jobAlerts(closes + 3_700).find((a) => a.key === `part_refund:${taskId}:1`)!.detail, /review window closed at .+, and the agent's order for 25 USDG on it is still open: the desk cancels it once the chain shows the job was not accepted\./);
    // No ruling came, and nobody has settled the job at its default split.
    deeds.set(jobId, { ...deeds.get(jobId)!, status: 1, ruling: 0 });
    state = "refundable";
    await passes(w, 3);
    assert.equal(await spent(refund), true, "the order is cancelled");
    assert.equal(h.store.tasks.get(taskId)!.state, "delivered", "though the job has not settled");
    assert.equal(h.store.db.prepare("select state from part_refunds where task_id = ?").get(taskId)!.state, "void");
    assert.equal((await clientFor(buyer).task(taskId)).refund!.state, "cancelled");
    await w.stop();
  } finally {
    jobs.get = get;
  }
});

test("a job settled by silence pays its client back what the split credited beyond the bond, whatever refund order was sent on it", async () => {
  const { buyer, reviewer, taskId, jobId, price, bond } = await hired(["One", "Two, missing"]);
  const first = worker();
  await first.tick();
  await first.stop();
  const { order } = refundIn(taskId);
  // An order its client sent while the desk was away, booked as the desk books one on a job that owed none.
  const book = h.books(h.agentId);
  const client = getAddress(buyer.address);
  const taken = book.authorize(h.policy, h.agent.address, { kind: "refund", agentId: h.agentId, scope: `task:${taskId}`, client, mark: null, product: null, skill: null, purpose: PART_REFUND_TAKEN, chainId: 31337, asset: USDG, amount: SHARE, to: client });
  book.sent(taken.seq, { authorization: { nonce: order.nonce, validBefore: taken.at }, tx: `0x${"7a".repeat(32)}` });
  book.settle(taken.seq, `0x${"7a".repeat(32)}`);
  // Nobody ruled, and the default split credited the agent half the job, more than its bond.
  deeds.set(jobId, { ...deeds.get(jobId)!, status: 4, ruling: 6, remainderBps: 5_000 });
  const { owe } = paybackOf({ ruling: 6, remainderBps: 5_000, feeBps: 100, overturned: false, ruledBy: zeroAddress, balance: price + bond, terms: { verifier: getAddress(reviewer.address), backupVerifier: zeroAddress, verifierFee: 0n } }, price, bond);
  await h.mint(h.agent.address, owe);
  const jobs = h.jobs.get(h.agentId) as unknown as AgentJobs;
  const get = jobs.get;
  jobs.get = async (id) => (id === jobId ? { ...(await get(id)), state: "partly_paid" } : get(id));
  try {
    const before = await balance(buyer.address);
    const w = worker();
    await passes(w, 3);
    assert.ok(owe > 0n);
    assert.equal((await balance(buyer.address)) - before, owe);
    assert.equal(h.store.tasks.get(taskId)!.outcome, "silence");
    await w.stop();
  } finally {
    jobs.get = get;
  }
});

test("a payment the desk signed that lapses unused is signed again under the order's number", async () => {
  const { buyer, taskId, settle } = await hired(["One", "Two, missing"]);
  let refused = false;
  const w = worker(h.agent, { refuses: () => refused });
  await w.tick();
  await settle(true);
  refused = true;
  await passes(w, 2);
  const before = await balance(buyer.address);
  refused = false;
  await h.travel(MAX_AUTHORIZATION_SECONDS + 120);
  await passes(w, 4);
  assert.equal((await balance(buyer.address)) - before, SHARE);
  assert.deepEqual(h.books(h.agentId).payments((e) => e.scope === `task:${taskId}` && e.kind === "refund").map((e) => e.status), ["failed", "settled"]);
  await w.stop();
});

test("a transaction counts as an order's payment only when it moved the order's amount to the client under its number", async () => {
  const agent = privateKeyToAccount(generatePrivateKey());
  const client = privateKeyToAccount(generatePrivateKey()).address;
  const job: RefundJob = { chainId: 4663, jobId: "77", client, agentWallet: agent.address, rule: { rule: PART_REFUND, from: 1_900_000_000, feeFrom: "shipped" }, price: 100_000_000n, bond: 0n, feeBps: 100, shares: ["50000000", "50000000"] };
  const { order } = (await refundOn(agent, job, [1], 1))!;
  const tx = `0x${"5e".repeat(32)}` as Hash;
  const event = (signature: string, args: Record<string, unknown>, data: Hash | "0x" = "0x", address: Address = USDG) => ({ address, topics: encodeEventTopics({ abi: [parseAbiItem(signature)], args } as never), data });
  const used = event("event AuthorizationUsed(address indexed authorizer, bytes32 indexed nonce)", { authorizer: agent.address, nonce: order.nonce });
  const transfer = (to: Address, value: bigint) => event("event Transfer(address indexed from, address indexed to, uint256 value)", { from: agent.address, to }, encodeAbiParameters([{ type: "uint256" }], [value]));
  const of = (logs: object[], status: "success" | "reverted" = "success") => spentIn({ status, transactionHash: tx, logs } as never, order);
  assert.deepEqual(of([used, transfer(client, BigInt(order.value))]), { how: "paid", tx });
  assert.deepEqual(of([used, transfer(agent.address, BigInt(order.value))]), { how: "other", tx }, "to someone else");
  assert.deepEqual(of([used, transfer(client, BigInt(order.value) - 1n)]), { how: "other", tx }, "less than the order");
  assert.deepEqual(of([event("event AuthorizationCanceled(address indexed authorizer, bytes32 indexed nonce)", { authorizer: agent.address, nonce: order.nonce })]), { how: "cancelled", tx });
  assert.equal(of([used, transfer(client, BigInt(order.value))], "reverted"), null);
  assert.equal(of([transfer(client, BigInt(order.value))]), null, "a transfer under no number");
  assert.equal(of([event("event AuthorizationUsed(address indexed authorizer, bytes32 indexed nonce)", { authorizer: agent.address, nonce: `0x${"01".repeat(32)}` }), transfer(client, BigInt(order.value))]), null, "another number");
  assert.equal(of([{ ...used, address: DEEDS }, transfer(client, BigInt(order.value))]), null, "another contract's log");
});

test("an earlier delivery's order its client sent stays booked when the accepted delivery's refund is paid", async () => {
  const { buyer, taskId, settle } = await hired(["One", "Two, missing"]);
  const w = worker();
  await w.tick();
  const book = h.books(h.agentId);
  const client = getAddress(buyer.address);
  const taken = book.authorize(h.policy, h.agent.address, { kind: "refund", agentId: h.agentId, scope: `task:${taskId}`, client, mark: null, product: null, skill: null, purpose: PART_REFUND_TAKEN, chainId: 31337, asset: USDG, amount: 2n * SHARE, to: client });
  book.sent(taken.seq, { authorization: { nonce: `0x${"0d".repeat(32)}`, validBefore: taken.at }, tx: `0x${"7b".repeat(32)}` });
  book.settle(taken.seq, `0x${"7b".repeat(32)}`);
  const before = await balance(buyer.address);
  await settle(true);
  await passes(w);
  assert.equal((await balance(buyer.address)) - before, SHARE);
  assert.deepEqual(book.payments((e) => e.scope === `task:${taskId}` && e.kind === "refund").map((e) => [e.purpose === PART_REFUND_TAKEN, e.status]), [[true, "settled"], [false, "settled"]]);
  await w.stop();
});
