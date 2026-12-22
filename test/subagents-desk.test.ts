import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { concat, encodeAbiParameters, numberToHex, pad, type Hash, type PrivateKeyAccount } from "viem";
import type { BetaMessage, MessageCreateParamsBase } from "@anthropic-ai/sdk/resources/beta/messages/messages";
import type { Agent } from "../src/agents.ts";
import { equalParts } from "../src/bin/cli.ts";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { DEEDS } from "@shippedcalls/sdk";
import { USDG } from "../src/chain.ts";
import { CheckFailed, createClient, describeState } from "../src/client.ts";
import { ModelKeysOut } from "../src/deskkey.ts";
import { loadConfig } from "../src/config.ts";
import { checkDelivery, DELIVERY_V4, type DeliveryDocument } from "../src/delivery.ts";
import type { Deliverable } from "../src/envelope.ts";
import { loopDriver, type MessagesApi } from "../src/model.ts";
import { revisionMessage } from "../src/signing.ts";
import { checkManifest } from "../src/subagents/check.ts";
import { openParts, partKey, partsNow, progressOf } from "../src/subagents/table.ts";
import { openRuns } from "../src/runs.ts";
import { transcript } from "../src/transcript.ts";
import { createWorker } from "../src/worker.ts";
import { leaks, routePaths } from "../ops/marker-scan.ts";
import { readsOf, withDeeds } from "./deeds.ts";
import { until } from "./desk-world.ts";
import { hireWorld, type HireWorld } from "./hire-world.ts";

const AT_ONCE = 4;
let h: HireWorld;
before(async () => {
  h = await hireWorld({ env: { SA_PRICE_JOB_MIN: "5", SA_PRICE_JOB_MAX: "1000", SA_HIRE_MIN: "50", SA_HIRE_BOND_CAP: "10", SA_SUBAGENTS: String(AT_ONCE), SA_TASK_MODEL_CAP: "40", SA_TASK_MODEL_SHARE_BPS: "5000", SA_HIRE_MODEL_CAP: "100", SA_REPORT_READING: "0", SA_REPORT_EDIT: "0", SA_LIMITS: JSON.stringify({ ip: { burst: 5000, perMinute: 5000 } }) } });
});
after(() => h.stop());

type Turn = { tool: string; input: unknown } | string;
const deliver = (body: string, stuck: string[] = []): Turn => ({ tool: "deliver", input: { summary: `Found: ${body.slice(0, 40)}`, body, stuck } });
const begin = (part: number): Turn => ({ tool: "notes_write", input: { name: "plan", text: `Part ${part} begun.` } });
const partOf = (params: MessageCreateParamsBase) => Number(/This is part (\d+) of/.exec(JSON.stringify(params.messages[0]))![1]);

/**
 * The model, as each part's turns: the nth request of a part's conversation gets its nth turn, and a second subagent on
 * the part the turns of the second list. `hold` keeps an answer back until it resolves.
 */
function model(turns: (part: number, tried: number) => Turn[], hold: (part: number, turn: number, signal?: AbortSignal) => Promise<void> = async () => {}, desk = "claude-opus-5-5") {
  const asked: { part: number; turn: number; model: string; output: number; waits: boolean }[] = [];
  const tries = new Map<number, number>();
  let live = 0;
  const peak = { at: 0 };
  const api: MessagesApi = {
    stream(params, options, wait) {
      const part = partOf(params);
      const turn = params.messages.filter((m) => m.role === "assistant").length;
      if (turn === 0) tries.set(part, (tries.get(part) ?? 0) + 1);
      const step = turns(part, tries.get(part)!)[turn] ?? "Done.";
      asked.push({ part, turn, model: params.model, output: params.max_tokens, waits: wait?.part === true });
      const content = typeof step === "string" ? [{ type: "text", text: step, citations: null }] : [{ type: "tool_use", id: `toolu_${part}_${turn}`, name: step.tool, input: step.input }];
      const message = { id: `msg_${part}_${turn}`, type: "message", role: "assistant", model: "claude-opus-5-5", content, stop_reason: typeof step === "string" ? "end_turn" : "tool_use", stop_sequence: null, stop_details: null, container: null, context_management: null, diagnostics: null, usage: { input_tokens: 1_000, output_tokens: 200, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, cache_creation: null, server_tool_use: null, iterations: null } } as unknown as BetaMessage;
      return {
        async finalMessage() {
          peak.at = Math.max(peak.at, ++live);
          try {
            await hold(part, turn, options?.signal);
            return message;
          } finally {
            live--;
          }
        },
      };
    },
  };
  return { driver: loopDriver(api, { model: desk, effort: "high", maxTokens: 64_000, compactAt: 150_000 }), asked, peak };
}

/** A hire of `parts` quoted with subagents, accepted and set to work, on the registry as this anvil plays it. */
async function hired(parts: number, { titles }: { titles?: string[] } = {}) {
  const buyer = await h.client(1_000_000_000n);
  const reviewer = await h.client();
  const deadline = Math.floor(Date.now() / 1000) + 4 * 3600;
  const shares = equalParts(String(Math.max(50, parts * 5)), parts);
  const q = await h.quote({ product: "job", client: buyer.address, title: "Seller scan", brief: "Profile the x402 sellers on Base, each with its source.", amount: String(Math.max(50, parts * 5)), deadline, reviewer: reviewer.address, parts: shares.map((amount, i) => ({ amount, title: titles?.[i] ?? `Seller ${i + 1}` })), subagents: true });
  const accepted = await h.post(`/v1/quotes/${q.quoteId}/accept`, { signature: await h.sign(buyer, q) });
  assert.equal(accepted.status, 201, await accepted.clone().text());
  const taskId = ((await accepted.json()) as { task: { id: string } }).task.id;
  await until(() => h.store.tasks.get(taskId)!.state === "awaiting_funds", "the job to open");
  Object.assign(h.jobs.get(h.agentId)!, {
    get: async (id: string) => ({ id, state: "in_progress", funded: true, escrow: "110000000" }),
    owed: async () => "0",
    evidence: async (id: string, uri: string, hash: Hash) => {
      const tx = await h.chains.writer(h.agent).sendTransaction({ account: h.agent, chain: h.chains.chain, to: DEEDS, data: concat([pad(numberToHex(BigInt(id)), { size: 32 }), encodeAbiParameters([{ type: "string" }, { type: "bytes32" }], [uri, hash])]) });
      await h.w.reads.waitForTransactionReceipt({ hash: tx });
      return { id, tx: { hash: tx } };
    },
  });
  h.store.tasks.update(taskId, { state: "working" });
  return { buyer, reviewer, taskId, quote: q };
}

const agentWith = (account = h.agent) => ({ id: BigInt(h.agentId), row: h.store.agents.get(h.agentId)!, account, shipped: { jobs: h.jobs.get(h.agentId) } }) as unknown as Agent;
const workerWith = (driver: ReturnType<typeof model>["driver"], { config = h.config, account = h.agent }: { config?: typeof h.config; account?: typeof h.agent } = {}) =>
  createWorker({ pause: null, config, chains: { ...h.chains, reads: readsOf(withDeeds(h)) }, store: h.store, pool: { get: () => agentWith(account), all: () => [agentWith(account)] }, books: h.books, policy: h.policy, enclave: h.enclave, driver, skills: () => ({ prompt: "", active: [] }), products: () => [], hooks: h.desk.hooks, seatGate: () => ({ left: () => 0n, stop: () => null, release: () => {} }) });
const clientFor = (wallet: PrivateKeyAccount) => createClient({ desk: "http://desk.test", chainId: 31337, transport: withDeeds(h), wallet, fetch: h.fetcher(), maxWait: 1 });
const deliverableOf = (taskId: string) => JSON.parse(h.store.tasks.get(taskId)!.deliverable!) as Deliverable;

test("a hire's parts are worked at the same time up to the desk's limit, and come back as one report whose manifest verifies", async () => {
  const agents = (await (await h.request("/v1/agents")).json()) as unknown;
  const { buyer, reviewer, taskId, quote } = await hired(12);
  const notices = quote.notices as string[];
  assert.ok(notices.some((n) => /each of the 12 parts is worked by a subagent it certifies\. The desk works up to 4 parts at once/.test(n)), notices.join(" "));
  const { driver, asked, peak } = model((part) => [begin(part), deliver(`# Seller ${part}\n\nFound with its source.`, part === 5 ? ["The volume page was down."] : [])], () => new Promise((r) => setTimeout(r, 400)));
  const worker = workerWith(driver);
  const working = worker.tick();
  await until(() => (progressOf(h.store.db, taskId)?.working ?? 0) >= 2, "several parts to be at work");
  const during = await clientFor(buyer).task(taskId);
  assert.deepEqual([during.parts!.total, during.parts!.parts.length], [12, 12]);
  const live = partsNow(h.store.db);
  assert.ok(live.working >= 2 && live.working <= AT_ONCE && live.queued > 0, "the operator's gauge counts them too");
  assert.match(describeState(during), /^\d+ of 12 parts delivered: \d+ at work, \d+ waiting to start\.$/);
  await working;
  assert.deepEqual(partsNow(h.store.db), { working: 0, queued: 0 });
  assert.equal(peak.at, AT_ONCE, "never more at once than the desk's limit, and as many as it allows");
  assert.equal(asked.length, 24, "each part took its two turns once");
  assert.ok(asked.every((a) => a.waits), "every request a part makes waits at the gate, however the desk is set when it is made");

  const task = h.store.tasks.get(taskId)!;
  assert.equal(task.state, "delivered", task.error ?? "");
  const d = deliverableOf(taskId);
  assert.deepEqual(await checkManifest(d), []);
  assert.equal(d.summary, "12 of 12 parts delivered.");
  assert.equal(d.body.match(/^## Part \d+: Seller \d+ \(subagent 0x[0-9a-fA-F]{4}…[0-9a-fA-F]{4}\)$/gm)!.length, 12);
  assert.ok(d.body.split("\n").every((line) => !line || line.startsWith("## Part ") || line.startsWith(">")), "a subagent's own lines are quoted under its part");
  assert.ok(d.stuck.includes("Part 5: The volume page was down."));
  assert.equal(new Set(d.subagents!.parts.map((p) => p.state === "delivered" && p.subagent)).size, 12, "each part has a key of its own");
  assert.deepEqual(await (await h.request("/v1/agents")).json(), agents, "no subagent is listed as an agent");
  assert.ok(!JSON.stringify(d).includes("nanos") && !/model(Cost|Budget)/i.test(JSON.stringify(d)), "the report says nothing about model cost");

  // The reviewer reads step one without the report, and it verifies against the evidence on chain.
  const stepOne = JSON.parse(task.delivery!) as DeliveryDocument;
  assert.equal(stepOne.format, DELIVERY_V4);
  assert.deepEqual(stepOne.parts!.map((p) => [p.part, p.title, p.state]), Array.from({ length: 12 }, (_, i) => [i + 1, `Seller ${i + 1}`, "delivered"]));
  assert.ok(!task.delivery!.includes("Found with its source"), "step one holds none of the report's text");
  assert.deepEqual(checkDelivery(task.delivery!, task.report!, DELIVERY_V4), []);
  const seen = await clientFor(reviewer).delivery(taskId, { allowUnattested: true });
  assert.deepEqual(seen.verdict.failures, [], JSON.stringify(seen.verdict.checks));
  assert.ok(seen.verdict.checks.some((c) => c.name === "parts" && c.ok), "its parts are the ones the client signed");
  const withheld = createClient({ desk: "http://desk.test", chainId: 31337, transport: withDeeds(h), wallet: reviewer, fetch: (async (input: string | URL | Request, init?: RequestInit) => (String(input instanceof Request ? input.url : input).endsWith("/private") ? Response.json({ error: "not_found", detail: "No such terms." }, { status: 404 }) : h.fetcher()(input, init))) as typeof fetch, maxWait: 1 });
  assert.ok(!(await withheld.delivery(taskId, { allowUnattested: true })).verdict.checks.some((c) => c.name === "parts"), "parts the desk does not let the reviewer compare are not passed");
  await assert.rejects(withheld.accept(taskId, "Good.", { allowUnattested: true }), (e: unknown) => e instanceof CheckFailed && e.check === "parts" && /^The parts were not checked against the ones the client signed\. .*Nothing was sent\./.test(e.message));
  assert.equal((await h.request(`/v1/tasks/${taskId}/parts/transcripts`)).status, 403);
  assert.equal((await h.request(`/v1/tasks/${taskId}/parts/5/transcript`)).status, 403, "a part's work log is sealed with the report");

  // Nobody without a read proof meets a part's title, a word of the report or a step of the work, before the release or after.
  const open = async () => {
    for (const { route, path } of routePaths(h.app.routes, { tasks: [taskId], quotes: [quote.quoteId], terms: [quote.termsHash as string], agents: [h.agentId] })) {
      const answer = await h.request(path);
      assert.notEqual(answer.status, 429, route);
      assert.deepEqual(leaks(await answer.text(), ["Seller 5", "Found with its source", "Part 5 begun", "volume page was down"]), [], route);
    }
  };
  await open();
  h.store.tasks.update(taskId, { released_at: Math.floor(Date.now() / 1000) });
  await open();
  const client = clientFor(buyer);
  const read = await client.report(taskId, { allowUnattested: true });
  assert.deepEqual(read.verdict.failures, [], JSON.stringify(read.verdict.checks));
  assert.match(read.verdict.checks.find((c) => c.name === "subagents")!.detail, /Each of the 12 parts is signed by a subagent the agent certified.*as the client signed them\.$/);
  assert.match(read.verdict.checks.find((c) => c.name === "part_logs")!.detail, /holds the requests and paid calls the report counts/);
  // A hundred logs can be slow or cut short: the report reads without them, and they are checked after it, or not checked.
  const first = await client.report(taskId, { allowUnattested: true, partLogs: false });
  assert.deepEqual([first.verdict.failures, first.verdict.notChecked.map((c) => c.name)], [[], ["part_logs"]]);
  const then = await client.partLogs(first);
  assert.deepEqual([then.verdict.ok, then.verdict.notChecked, then.verdict.checks.find((c) => c.name === "part_logs")?.ok], [true, [], true]);
  const cut = (shorten: (text: string) => string) => (async (input: string | URL | Request, init?: RequestInit) => {
    const answer = await h.fetcher()(input, init);
    return String(input instanceof Request ? input.url : input).endsWith("/parts/transcripts") ? new Response(shorten(await answer.text()), answer) : answer;
  }) as typeof fetch;
  const unread: [(text: string) => string, RegExp][] = [
    [(t) => t.slice(0, t.length / 2), /the answer was cut short or is not JSON\.$/],
    [() => "{", /the answer was cut short or is not JSON\.$/],
    [() => "null", /the answer is not a work log for each part\.$/],
    [() => "42", /the answer is not a work log for each part\.$/],
    [() => '{"1":[1,2],"2":null}', /the answer is not a work log for each part\.$/],
    [() => '[[{"seq":0}]]', /the answer is not a work log for each part\.$/],
  ];
  for (const [shorten, why] of unread) {
    const partial = await createClient({ desk: "http://desk.test", chainId: 31337, transport: withDeeds(h), wallet: buyer, fetch: cut(shorten), maxWait: 1 }).report(taskId, { allowUnattested: true });
    assert.deepEqual([partial.verdict.ok, partial.verdict.notChecked.map((c) => c.name)], [true, ["part_logs"]]);
    assert.match(partial.verdict.notChecked[0]!.detail, /^The parts' work logs were not read, so their requests and paid calls were not recounted: /);
    assert.match(partial.verdict.notChecked[0]!.detail, why);
  }

  // A desk that does not serve the terms the client signed leaves the parts not checked, never passed, and an acceptance waits for them.
  const hidden = createClient({ desk: "http://desk.test", chainId: 31337, transport: withDeeds(h), wallet: buyer, fetch: (async (input: string | URL | Request, init?: RequestInit) => (String(input instanceof Request ? input.url : input).endsWith("/private") ? Response.json({ error: "not_found", detail: "No such terms." }, { status: 404 }) : h.fetcher()(input, init))) as typeof fetch, maxWait: 1 });
  const unsigned = await hidden.report(taskId, { allowUnattested: true });
  assert.ok(!unsigned.verdict.checks.some((c) => c.name === "subagents"));
  assert.match(unsigned.verdict.notChecked.find((c) => c.name === "subagents")!.detail, /^The parts were not compared with the ones the client signed: .* Apart from that, each of the 12 parts is signed/);
  const lines = await client.partLog(taskId, 5, d.subagents!);
  assert.ok(JSON.stringify(lines).includes("Part 5 begun."));
  assert.equal((await h.request(`/v1/tasks/${taskId}/parts/5/transcript`)).status, 401, "and only its parties read it");
  await assert.rejects(client.partLog(taskId, 13, d.subagents!), /no delivered part 13/);
  await worker.stop();
});

test("a part that stops is taken over once by another subagent; one that stops twice is marked in the report, and a note can still bring it", async () => {
  const { buyer, reviewer, taskId } = await hired(3);
  const { driver, asked } = model((part, tried) => {
    if (part === 2 && tried === 1) return ["I could not find it.", "Still nothing.", "No."];
    if (part === 3 && tried <= 2) return ["I could not find it.", "Still nothing.", "No.", deliver("Found at last, with its source.")];
    return [deliver(`Seller ${part}, try ${tried}.`), deliver(`Seller ${part}, worked again.`)];
  });
  const worker = workerWith(driver);
  await worker.tick();
  const task = h.store.tasks.get(taskId)!;
  assert.equal(task.state, "delivered", task.error ?? "");
  const d = deliverableOf(taskId);
  assert.deepEqual(await checkManifest(d), []);
  assert.deepEqual(d.subagents!.parts.map((p) => [p.part, p.state, p.tries]), [[1, "delivered", 1], [2, "delivered", 2], [3, "not_delivered", 2]]);
  assert.equal(d.summary, "2 of 3 parts delivered. Not delivered: part 3.");
  assert.match(d.body, /## Part 3: Seller 3 \(not delivered\)\n\n> This part was not delivered\. The subagent stopped before it was finished\.$/);
  assert.equal(asked.filter((a) => a.part === 1).length, 1, "the parts that delivered are never run again");
  assert.deepEqual((JSON.parse(task.delivery!) as DeliveryDocument).parts!.map((p) => p.state), ["delivered", "delivered", "not_delivered"]);
  assert.deepEqual((await clientFor(buyer).task(taskId)).parts!.parts, ["delivered", "delivered", "not_delivered"]);

  // A note names its part. One that names none is refused before it counts as one of the job's revisions.
  const note = async (text: string, n: number) => {
    const at = Math.floor(Date.now() / 1000);
    const res = await h.post(`/v1/tasks/${taskId}/revisions`, { note: text, wallet: reviewer.address, at, signature: await reviewer.signMessage({ message: revisionMessage(taskId, n, h.config.publicUrl, at, text) }) });
    return [res.status, ((await res.json()) as { error?: string }).error];
  };
  assert.deepEqual(await note("Look again for the third seller.", 1), [400, "name_the_part"]);
  assert.deepEqual(await note("Part 4: look again.", 1), [400, "name_the_part"]);
  await assert.rejects(clientFor(reviewer).revise(taskId, "Look again."), /Name the part, 1 to 3/);
  await clientFor(reviewer).revise(taskId, "Look again for this seller.", { part: 3 });
  await worker.tick();
  const again = deliverableOf(taskId);
  assert.deepEqual(await checkManifest(again), []);
  assert.equal(again.summary, "3 of 3 parts delivered.");
  assert.match(again.body, /## Part 3: Seller 3 \(subagent \S+\)\n\n> Found: Found at last/);
  assert.deepEqual(again.subagents!.parts.slice(0, 2), d.subagents!.parts.slice(0, 2), "the other parts stand as they were signed");
  assert.deepEqual((await clientFor(buyer).task(taskId)).parts!.parts, ["delivered", "delivered", "delivered"]);

  // A second note, on a part that had delivered: its new section replaces the old one, and the third part keeps its own.
  await clientFor(reviewer).revise(taskId, "Give its monthly volume.", { part: 1 });
  await worker.tick();
  const third = deliverableOf(taskId);
  assert.deepEqual(await checkManifest(third), []);
  assert.match(third.body, /## Part 1: Seller 1 \(subagent \S+\)\n\n> Found: Seller 1, worked again\./);
  assert.deepEqual(third.subagents!.parts.slice(1), again.subagents!.parts.slice(1));
  const seen = await clientFor(reviewer).delivery(taskId, { allowUnattested: true });
  assert.deepEqual(seen.verdict.failures, [], JSON.stringify(seen.verdict.checks));
  h.store.tasks.update(taskId, { released_at: Math.floor(Date.now() / 1000) });
  const read = await clientFor(buyer).report(taskId, { allowUnattested: true });
  assert.deepEqual(read.verdict.failures, [], JSON.stringify(read.verdict.checks));
  assert.deepEqual(read.report!.transcript.filter((l) => l.type === "revision").map((l) => l.note), ["Part 3: Look again for this seller.", "Part 1: Give its monthly volume."], "the hire's own record holds the notes");
  assert.equal((await clientFor(buyer).partLog(taskId, 1, third.subagents!)).filter((l) => l.type === "deliver" || l.type === "tool_call").length, 2, "and the part's log goes on into its new delivery");
  await worker.stop();
});

test("a hire of which no part can be delivered is given up", async () => {
  const { taskId } = await hired(2);
  const { driver, asked } = model(() => ["I could not.", "No.", "No."]);
  const worker = workerWith(driver);
  await worker.tick();
  const task = h.store.tasks.get(taskId)!;
  assert.deepEqual([task.state, task.report], ["failed", null]);
  assert.match(task.error!, /No part of the hire could be delivered/);
  assert.match(task.notice!, /giv(es|ing) the job up/, "the desk gives a failed job up, which credits its client everything it holds");
  assert.equal(new Set(asked.map((a) => a.part)).size, 2);
  await worker.stop();
});

test("a desk that stops in the middle of a hire goes on with the parts that had not finished, from where each was", async () => {
  const { taskId } = await hired(6);
  let stopping = false;
  // Parts 1 and 2 finish; the others wait on their second request when the desk stops.
  const held = (part: number, turn: number, signal?: AbortSignal) => (part > 2 && turn === 1 && !stopping ? new Promise<void>((_, reject) => signal!.addEventListener("abort", () => reject(new Error("aborted")), { once: true })) : Promise.resolve());
  const turns = (part: number): Turn[] => [begin(part), deliver(`Seller ${part}, with its source.`)];
  const first = model(turns, held);
  const worker = workerWith(first.driver);
  const working = worker.tick();
  await until(() => first.asked.filter((a) => a.part > 2 && a.turn === 1).length === AT_ONCE, "four parts to be held mid-work");
  const before = progressOf(h.store.db, taskId)!;
  assert.deepEqual(before.parts, ["delivered", "delivered", "working", "working", "working", "working"]);
  await worker.stop();
  await working;
  assert.equal(h.store.tasks.get(taskId)!.state, "working");
  assert.deepEqual(progressOf(h.store.db, taskId)!.parts, ["delivered", "delivered", "queued", "queued", "queued", "queued"]);

  stopping = true;
  const second = model(turns);
  const restarted = workerWith(second.driver);
  await restarted.tick();
  const task = h.store.tasks.get(taskId)!;
  assert.equal(task.state, "delivered", task.error ?? "");
  assert.deepEqual(second.asked.map((a) => a.part).sort(), [3, 4, 5, 6], "a finished part is never asked of the model again");
  assert.ok(second.asked.every((a) => a.turn === 1), "and one cut short goes on from its checkpoint");
  const d = deliverableOf(taskId);
  assert.deepEqual(await checkManifest(d), []);
  assert.ok(d.subagents!.parts.every((p) => p.tries === 1), "a restart is not a second try");
  await restarted.stop();
});

test("when the desk's model keys run out, every part at work meets the outage itself, keeps its try and is not charged the wait", async () => {
  const { taskId } = await hired(4);
  // Part 3 pays for something before anything else.
  const pay: Turn = { tool: "pay_transfer", input: { to: h.w.accounts.desk.address, amount: "0.01", asset: "USDG", purpose: "Data the part needed" } };
  const turns = (part: number): Turn[] => [...(part === 3 ? [pay] : []), begin(part), deliver(`Seller ${part}, with its source.`)];
  // Part 2's second request finds every key of the desk out of credit. Parts 1, 3 and 4 are mid-request then, as a request
  // to the model is, and their own requests fail on the outage a moment later; a part cut off instead would lose its wait.
  let out = false;
  const first = model(turns, (part, turn, signal) => {
    if (turn === 0) return Promise.resolve();
    if (part === 2) {
      out = true;
      return Promise.reject(new ModelKeysOut());
    }
    return new Promise<void>((_, reject) => {
      const meet = setInterval(() => out && (clearInterval(meet), reject(new ModelKeysOut())), 5);
      signal?.addEventListener("abort", () => (clearInterval(meet), reject(new Error("aborted"))), { once: true });
    });
  });
  const worker = workerWith(first.driver);
  await worker.tick();
  await worker.stop();
  assert.equal(h.store.tasks.get(taskId)!.state, "working", "the hire neither fails nor delivers");
  const paid = () => h.books(h.agentId).payments((e) => e.scope === `task:${taskId}` && e.kind === "payment").filter((e) => e.status === "settled").length;
  assert.equal(paid(), 1, "part 3 paid before the outage");
  const parts = openParts(h.store.db, h.enclave.sealer);
  const runs = openRuns(h.store.db, h.enclave.sealer, { publicUrl: h.config.publicUrl });
  for (const part of [1, 2, 3, 4]) {
    assert.equal(parts.row(taskId, part).try, 1, `part ${part} is not taken over`);
    assert.notEqual(runs.load(partKey(taskId, part, 1))?.heldAt, undefined, `part ${part} counts the wait as held, not worked`);
  }

  const second = model(turns);
  const restarted = workerWith(second.driver);
  await restarted.tick();
  const task = h.store.tasks.get(taskId)!;
  assert.equal(task.state, "delivered", task.error ?? "");
  const d = deliverableOf(taskId);
  assert.ok(d.subagents!.parts.every((p) => p.state === "delivered" && p.tries === 1), "a key that ran out is not a failed try");
  assert.deepEqual(second.asked.map((a) => [a.part, a.turn]).sort(), [[1, 1], [2, 1], [3, 1], [3, 2], [4, 1]].sort(), "each part goes on from where it met the outage");
  assert.equal(paid(), 1, "the part that had paid is neither handed on nor started over, and pays once");
  await restarted.stop();
});

test("a hire open when the desk turns subagents off, or changes its model, is worked as it was sized", async () => {
  const { taskId } = await hired(6);
  const { SA_SUBAGENTS: _, SA_HIRE_MODEL_CAP: __, ...off } = h.config.env!;
  const config = loadConfig({ ...off, SA_MODEL: "claude-sonnet-5-5" });
  assert.equal(config.hire!.subagents, null);
  const { driver, asked, peak } = model((part) => [begin(part), deliver(`Seller ${part}, with its source.`)], () => new Promise((r) => setTimeout(r, 400)), "claude-sonnet-5-5");
  const worker = workerWith(driver, { config });
  await worker.tick();
  const task = h.store.tasks.get(taskId)!;
  assert.equal(task.state, "delivered", task.error ?? "");
  assert.equal(deliverableOf(taskId).summary, "6 of 6 parts delivered.");
  assert.equal(peak.at, AT_ONCE, "with as many parts at once as its deadline counted on");
  assert.ok(asked.every((a) => a.output <= 16_000), "in replies as short as its parts are budgeted for");
  assert.deepEqual([...new Set(asked.map((a) => a.model))], ["claude-opus-5-5"], "by the model it was priced on");
  await worker.stop();
});

test("a part that had paid and has no saved work is not started over", async () => {
  const { taskId, buyer } = await hired(2);
  // What a desk that lost the part's checkpoint after its payment holds: the call in its work log, and the payment.
  const log = transcript(join(h.config.dataDir, "transcripts", `${taskId}.1.1.jsonl`));
  log.add({ type: "tool_call", id: "toolu_paid", name: "pay_transfer", input: {} });
  const book = h.books(h.agentId);
  const entry = book.authorize(h.policy, h.agent.address, { kind: "payment", agentId: h.agentId, scope: `task:${taskId}`, client: buyer.address, mark: "earned", product: null, skill: null, purpose: "Data for the part", chainId: 31337, asset: USDG, amount: 50_000n, to: privateKeyToAccount(generatePrivateKey()).address, call: "toolu_paid" });
  book.settle(entry.seq, `0x${"aa".repeat(32)}`);
  const { driver, asked } = model((part) => [deliver(`Seller ${part}.`)]);
  const worker = workerWith(driver);
  await worker.tick();
  assert.deepEqual([...new Set(asked.map((a) => a.part))], [2], "the model is not asked to work it again");
  assert.deepEqual(deliverableOf(taskId).payments.map((p) => [p.amount, p.part]), [["50000", 1]], "and the report says which part paid");
  assert.match(deliverableOf(taskId).body, /## Part 1: Seller 1 \(not delivered\)\n\n> This part was not delivered\. It stopped after it had paid for something, and starting it again could pay twice\./);
  await worker.stop();
});

test("a desk that stops in the middle of a revision lists the same subagent in the report and in the work log", async () => {
  const { reviewer, buyer, taskId } = await hired(2);
  const { driver } = model((part) => [deliver(`Seller ${part}.`), deliver(`Seller ${part}, worked again.`)]);
  const first = workerWith(driver);
  await first.tick();
  await first.stop();
  await clientFor(reviewer).revise(taskId, "Give its source.", { part: 2 });
  // The desk stops between the hire's work log naming the part's new key and the new report being kept.
  let stops = 1;
  const account = { ...h.agent, signTypedData: (async (data: { primaryType: string }) => {
    if (data.primaryType === "Manifest" && stops-- > 0) throw new Error("the desk stopped here");
    return h.agent.signTypedData(data as never);
  }) as typeof h.agent.signTypedData };
  const second = workerWith(driver, { account });
  await second.tick();
  await second.stop();
  assert.equal(stops, 0);
  const third = workerWith(driver);
  await third.tick();
  await third.stop();
  const d = deliverableOf(taskId);
  assert.match(d.body, /worked again/);
  h.store.tasks.update(taskId, { released_at: Math.floor(Date.now() / 1000) });
  const read = await clientFor(buyer).report(taskId, { allowUnattested: true });
  assert.deepEqual(read.verdict.failures, [], JSON.stringify(read.verdict.checks));
  const logged = read.report!.transcript.filter((l) => l.type === "part" && l.part === 2).at(-1) as { subagent: string };
  assert.equal(logged.subagent, (d.subagents!.parts[1] as { subagent: string }).subagent);
});
