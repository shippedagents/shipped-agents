import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { generatePrivateKey, privateKeyToAccount, type PrivateKeyAccount } from "viem/accounts";
import Anthropic from "@anthropic-ai/sdk";
import type { BetaMessage, BetaMessageParam } from "@anthropic-ai/sdk/resources/beta/messages/messages";
import { hashJson, usdgToUnits } from "@shippedcalls/sdk";
import type { Agent } from "../src/agents.ts";
import { queued } from "../src/chain.ts";
import { signSeatRead } from "../src/access.ts";
import { createClient, DeskRefusal } from "../src/client.ts";
import { seatViewSchema } from "../src/hiring.ts";
import { guard, type Net } from "../src/net.ts";
import { loopDriver, type Driver, type MessagesApi } from "../src/model.ts";
import { SESSION_NOTE, SESSION_SCOPE } from "../src/runs.ts";
import { forWorker, messageHash, SESSION_STOPPED } from "../src/seats.ts";
import { clientSessionMessage, seatMessage } from "../src/signing.ts";
import { createWorker } from "../src/worker.ts";
import { deskWorld, until, type DeskWorld } from "./desk-world.ts";

/**
 * A seat message's one gate with the worker that runs it: a session's ceiling, a wallet's cap across its seats and two
 * seats at once, through a run that pays, fails and resumes, and a session ended while a message it sent is launching.
 */
let d: DeskWorld;
before(async () => {
  d = await deskWorld({ env: { SA_SEAT_RELEASE_EVERY: "3600" } });
});
after(() => d.stop());

const fresh = () => privateKeyToAccount(generatePrivateKey());
const now = () => Math.floor(Date.now() / 1000);
const DESK = "http://desk.test";
const brief = "Answer our partner inbox and keep notes on every thread.";
const shop = fresh().address;

async function seat(client: PrivateKeyAccount, agentId: string, caps: Record<string, string> = { allSeats: "4" }, visibility: "parties" | "public" = "parties") {
  const q = await d.quote({ product: "seat", client: client.address, brief, agent: agentId, caps, visibility });
  const res = await d.payer(client)(`${DESK}/v1/quotes/${q.quoteId}/pay`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ signature: await d.sign(client, q) }) });
  const body = (await res.json()) as { task: { id: string } };
  assert.equal(res.status, 202, JSON.stringify(body));
  await until(() => d.store.tasks.get(body.task.id)!.state === "working", "the seat to start");
}
const open = async (client: PrivateKeyAccount, spend: string) => {
  const nonce = randomUUID().replace(/-/g, "");
  const at = now();
  const res = await d.post("/v1/sessions", { wallet: client.address, hours: 1, spend, at, nonce, signature: await client.signMessage({ message: clientSessionMessage(client.address, DESK, 1, usdgToUnits(spend, "spend"), at, nonce) }) });
  return ((await res.json()) as { token: string }).token;
};
const onSession = async (token: string, agentId: string, text: string) => {
  const res = await d.request(`/v1/seats/${agentId}/messages`, { method: "POST", headers: { "content-type": "application/json", "x-client-session": token }, body: JSON.stringify({ text }) });
  assert.equal(res.status, 202);
  return ((await res.json()) as { taskId: string }).taskId;
};
const signed = async (client: PrivateKeyAccount, agentId: string, text: string) => {
  const at = now();
  const res = await d.post(`/v1/seats/${agentId}/messages`, { text, at, signature: await client.signMessage({ message: seatMessage(agentId, d.config.publicUrl, at, messageHash(text)) }) });
  assert.equal(res.status, 202);
  return ((await res.json()) as { taskId: string }).taskId;
};
const end = async (token: string) => (await (await d.request("/v1/sessions/end", { method: "POST", headers: { "x-client-session": token } })).json()) as { ended: boolean; stopped: number };
const paid = (agentId: string, taskId: string) =>
  d
    .books(agentId)
    .payments((e) => e.scope === `task:${taskId}` && e.kind === "payment")
    .filter((p) => p.status !== "failed")
    .map((p) => BigInt(p.amount));

type Step = { tool: string; input: unknown };
/**
 * The model, scripted per message: each turn a tool call, and an API error the first time a message's run reaches its
 * turn in `failAt`. Every first prompt and every tool result the model is sent are kept, by message.
 */
function scripted(scripts: Record<string, Step[]>, failAt: Record<string, number>, results: Map<string, string[]>, prompts: Map<string, string>) {
  const failed = new Set<string>();
  const api: MessagesApi = {
    stream(params) {
      const first = params.messages[0];
      const prompt = typeof first?.content === "string" ? first.content : JSON.stringify(first?.content);
      const text = Object.keys(scripts).find((t) => prompt.endsWith(t));
      const turn = params.messages.filter((m) => m.role === "assistant").length;
      const last = params.messages.at(-1) as BetaMessageParam | undefined;
      if (text && turn === 0) prompts.set(text, prompt);
      if (text && turn > 0 && last?.role === "user") results.set(text, [...(results.get(text) ?? []), JSON.stringify(last.content)]);
      if (text && failAt[text] === turn && !failed.has(text)) {
        failed.add(text);
        throw new Anthropic.InternalServerError(500, undefined, "overloaded", new Headers());
      }
      const call = text ? (scripts[text]![turn] ?? null) : null;
      const content = call ? [{ type: "tool_use", id: `toolu_${turn}`, name: call.tool, input: call.input }] : [{ type: "text", text: "Done.", citations: null }];
      const usage = { input_tokens: 2_000, output_tokens: 500, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, cache_creation: null, server_tool_use: null, iterations: null };
      const message = { id: `msg_${turn}`, type: "message", role: "assistant", model: "claude-opus-5-5", content, stop_reason: call ? "tool_use" : "end_turn", stop_sequence: null, stop_details: null, container: null, context_management: null, diagnostics: null, usage } as unknown as BetaMessage;
      return { finalMessage: async () => message };
    },
  };
  return loopDriver(api, { model: "claude-opus-5-5", effort: "high", maxTokens: 64_000, compactAt: 150_000 });
}
const accounts = new Map<string, PrivateKeyAccount>();
/** A seat agent whose account this file holds, with gas and 5 USDG to pay with. */
async function payingAgent() {
  const account = queued(fresh());
  const id = await d.addAgent("seat", account);
  accounts.set(id, account);
  await d.mint(account.address, 5_000_000n);
  return id;
}
const agentOf = (id: string) => ({ id: BigInt(id), row: d.store.agents.get(id)!, account: accounts.get(id)!, shipped: { jobs: {} } }) as unknown as Agent;
/** The desk's worker for this file's agents, each seat message through the desk's one gate. */
const workerWith = (driver: Driver, net?: () => Net) => createWorker({ vault: d.vault, net, pause: d.pause, config: d.config, chains: d.chains, store: d.store, pool: { get: (id) => agentOf(String(id)), all: () => [...accounts.keys()].map(agentOf) }, books: d.books, policy: d.policy, enclave: d.enclave, driver, skills: () => ({ prompt: "", active: [] }), products: () => [], hooks: d.desk.hooks, seatGate: (task, started) => forWorker(d.seats.gate(task, started)) });
const charge = (units: bigint) => units + (units * BigInt(d.config.seats.markupBps) + 9_999n) / 10_000n;

const pay = (amount: string) => ({ tool: "pay_transfer", input: { to: shop, amount, asset: "USDG", purpose: "Market data for the message" } });
const deliver = { tool: "deliver", input: { summary: "The message is answered.", body: "# Answer\n\nWhat the message asked for.", stuck: [] } };

test("Grok rejects ordinary message signatures, altered commands and unsigned sessions before queuing work", async () => {
  const wallet = await d.client(20_000_000n);
  const agentId = await payingAgent();
  await seat(wallet, agentId);
  const path = `/v1/seats/${agentId}/messages`;
  const text = "/grok bot game play.example.com";
  const at = now();
  for (const hash of [messageHash(text), hashJson({ action: "grok.qa", text, externalCharges: false }), hashJson({ action: "grok.qa", text: "/grok bot visit play.example.com", externalCharges: true })]) {
    const signature = await wallet.signMessage({ message: seatMessage(agentId, DESK, at, hash) });
    const response = await d.post(path, { text, at, signature });
    assert.equal(response.status, 401);
    assert.equal(((await response.json()) as { error: string }).error, "bad_signature");
  }
  const session = await open(wallet, "0");
  const response = await d.request(path, { method: "POST", headers: { "content-type": "application/json", "x-client-session": session }, body: JSON.stringify({ text }) });
  assert.equal(response.status, 401);
  assert.equal(((await response.json()) as { error: string }).error, "signature_required");
  assert.deepEqual(await end(session), { ended: true, stopped: 0 });
  const { seat: api } = createClient({ desk: DESK, chainId: 31337, wallet, fetch: d.fetcher(), confirm: () => true });
  await assert.rejects(api.message(agentId, "/grok bot game play.example.com extra"), (e: unknown) => e instanceof DeskRefusal && e.status === 400 && e.code === "bad_request");
  assert.deepEqual((await api.results(agentId)).messages, []);
});

test("a public seat refuses a signed Grok command", async () => {
  const wallet = await d.client(20_000_000n);
  const agentId = await payingAgent();
  await seat(wallet, agentId, {}, "public");
  const { seat: api } = createClient({ desk: DESK, chainId: 31337, wallet, fetch: d.fetcher(), confirm: () => true });
  await assert.rejects(api.message(agentId, "/grok prove play.example.com"), (e: unknown) => e instanceof DeskRefusal && e.status === 400 && e.code === "bad_request" && /private seat/.test(e.message));
  assert.deepEqual((await api.results(agentId)).messages, []);
});

test("a seat's view offers Grok QA on a private seat only", async () => {
  const wallet = await d.client(40_000_000n);
  const view = async (agentId: string) => seatViewSchema.parse(await (await d.request(`/v1/seats/${agentId}`, { headers: await signSeatRead(wallet, agentId, d.config.publicUrl) })).json());
  const parties = await payingAgent();
  await seat(wallet, parties);
  const open = await payingAgent();
  await seat(wallet, open, {}, "public");
  assert.deepEqual([(await view(parties)).grokQa, (await view(open)).grokQa], [true, false]);
});

test("the signed Grok Bot request uses sealed seat secrets and returns the receipt to the client", async () => {
  const wallet = await d.client(20_000_000n);
  const agentId = await payingAgent();
  await seat(wallet, agentId);
  const { seat: api } = createClient({ desk: DESK, chainId: 31337, wallet, fetch: d.fetcher(), confirm: () => true });
  const url = "https://api2.cursor.sh/automations/webhook/site-qa";
  const key = "test-routine-token";
  await api.secrets.put(agentId, "shipped-grok", "BOT_URL", url);
  await api.secrets.put(agentId, "shipped-grok", "BOT_KEY", key);
  let status = 200;
  let posts = 0;
  let proof = "";
  const net = () => guard({
    env: {},
    resolve: async () => [{ address: "93.184.216.34", family: 4 }],
    transport: async (req) => {
      if (req.url === "https://play.example.com/.well-known/shipped-agents.txt") return new Response(proof);
      assert.equal(req.url, url);
      assert.equal(req.headers.get("authorization"), `Bearer ${key}`);
      posts++;
      return new Response(key, { status });
    },
  });
  const worker = workerWith({ run: async () => assert.fail("Grok commands are handled directly") }, net);
  const request = await api.message(agentId, "/grok prove play.example.com");
  await worker.tick();
  const result = await api.result(agentId, request.taskId);
  assert.equal(result.state, "delivered", JSON.stringify(result));
  const body = (result.result as { body: string }).body;
  assert.ok(!body.toLowerCase().includes(wallet.address.toLowerCase()));
  const line = body.match(/^shipped-grok=[a-f0-9]{64}$/m)?.[0];
  assert.ok(line);
  proof = line;
  assert.equal(posts, 0);
  const launch = await api.message(agentId, "/grok bot game play.example.com");
  assert.match(d.store.tasks.get(launch.taskId)!.quote_id, /^msg:grok:/);
  await worker.tick();
  const receipt = await api.result(agentId, launch.taskId);
  assert.equal(receipt.state, "delivered", JSON.stringify(receipt));
  assert.match(JSON.stringify(receipt.result), /accepted the webhook/);
  assert.equal(posts, 1);
  assert.deepEqual(paid(agentId, launch.taskId), []);

  status = 503;
  const refused = await api.message(agentId, "/grok bot visit play.example.com");
  await worker.tick();
  const failure = await api.result(agentId, refused.taskId);
  assert.equal(failure.state, "failed");
  assert.match(String(failure.error), /HTTP 503/);
  assert.equal(posts, 2);
  for (const secret of [key, url]) assert.ok(!JSON.stringify([receipt, failure]).includes(secret));

  const pending = await api.message(agentId, "/grok bot game beta.example.com");
  await api.secrets.put(agentId, "shipped-grok", "BOT_URL", url + "-other");
  await worker.tick();
  const stopped = await api.result(agentId, pending.taskId);
  assert.equal(stopped.state, "failed");
  assert.match(String(stopped.error), /credentials changed/);
  assert.equal(posts, 2);
});

test("a desk paused or with Grok launches off takes no new launch and sends none it queued, but still takes proofs", async () => {
  const wallet = await d.client(20_000_000n);
  const agentId = await payingAgent();
  await seat(wallet, agentId);
  const { seat: api } = createClient({ desk: DESK, chainId: 31337, wallet, fetch: d.fetcher(), confirm: () => true });
  const url = "https://api2.cursor.sh/automations/webhook/site-qa";
  await api.secrets.put(agentId, "shipped-grok", "BOT_URL", url);
  await api.secrets.put(agentId, "shipped-grok", "BOT_KEY", "test-routine-token");
  let proof = "";
  let posts = 0;
  const net = () => guard({
    env: {},
    resolve: async () => [{ address: "93.184.216.34", family: 4 }],
    transport: async (req) => {
      if (req.url === "https://play.example.com/.well-known/shipped-agents.txt") return new Response(proof);
      posts++;
      return new Response("", { status: 200 });
    },
  });
  const worker = workerWith({ run: async () => assert.fail("Grok commands are handled directly") }, net);
  const asked = await api.message(agentId, "/grok prove play.example.com");
  await worker.tick();
  proof = ((await api.result(agentId, asked.taskId)).result as { body: string }).body.match(/^shipped-grok=[a-f0-9]{64}$/m)![0];
  const launch = "/grok bot game play.example.com";
  const refused = (code: string, why: RegExp) => (e: unknown) => e instanceof DeskRefusal && e.code === code && why.test(e.message);
  try {
    // Signed before the pause, sent after it: the worker drops it with nothing sent.
    const queuedLaunch = await api.message(agentId, launch);
    d.pause.pause("Grok spend review");
    await worker.tick();
    const held = await api.result(agentId, queuedLaunch.taskId);
    assert.equal(held.state, "failed");
    assert.match(String(held.error), /desk is paused, so it sends no Grok launch/);
    await assert.rejects(api.message(agentId, launch), refused("paused", /not taking new work/));
    const proven = await api.message(agentId, "/grok prove beta.example.com");
    assert.ok(proven.taskId, "a proof is no launch and is still taken");
    d.pause.resume();

    d.config.grokLaunches = false;
    await assert.rejects(api.message(agentId, launch), refused("bad_request", /launches switched off/));
    await assert.rejects(api.message(agentId, "/grok build visit play.example.com"), refused("bad_request", /launches switched off/));
    assert.equal(posts, 0);
    d.config.grokLaunches = true;
    // Another flow, so it is not the same signed message as the one dropped above within the same second.
    const sent = await api.message(agentId, "/grok bot visit play.example.com");
    for (let i = 0; i < 3 && d.store.tasks.get(sent.taskId)!.state !== "delivered"; i++) await worker.tick();
    assert.equal(d.store.tasks.get(proven.taskId)!.state, "delivered");
    assert.equal((await api.result(agentId, sent.taskId)).state, "delivered");
    assert.equal(posts, 1);
  } finally {
    d.pause.resume();
    d.config.grokLaunches = true;
  }
});

test("a Grok key rotated while the site proof is read stops the launch before anything reaches Grok", async () => {
  const wallet = await d.client(20_000_000n);
  const agentId = await payingAgent();
  await seat(wallet, agentId);
  const { seat: api } = createClient({ desk: DESK, chainId: 31337, wallet, fetch: d.fetcher(), confirm: () => true });
  await api.secrets.put(agentId, "shipped-grok", "BOT_URL", "https://api2.cursor.sh/automations/webhook/site-qa");
  await api.secrets.put(agentId, "shipped-grok", "BOT_KEY", "test-routine-token");
  let proof = "";
  let rotate = false;
  let posts = 0;
  const net = () => guard({
    env: {},
    resolve: async () => [{ address: "93.184.216.34", family: 4 }],
    transport: async (req) => {
      if (!req.url.endsWith("/.well-known/shipped-agents.txt")) return (posts++, new Response("", { status: 200 }));
      // The launch was claimed with the old key; the client rotates it while the desk reads the site.
      if (rotate) d.vault.put(agentId, "shipped-grok", "BOT_KEY", "rotated-routine-token");
      return new Response(proof);
    },
  });
  const worker = workerWith({ run: async () => assert.fail("Grok commands are handled directly") }, net);
  const asked = await api.message(agentId, "/grok prove play.example.com");
  await worker.tick();
  proof = ((await api.result(agentId, asked.taskId)).result as { body: string }).body.match(/^shipped-grok=[a-f0-9]{64}$/m)![0];
  rotate = true;
  const launch = await api.message(agentId, "/grok bot game play.example.com");
  await worker.tick();
  const stopped = await api.result(agentId, launch.taskId);
  assert.equal(stopped.state, "failed");
  assert.match(String(stopped.error), /credentials changed before the Grok request/);
  assert.equal(posts, 0);
});

test("a pause that lands while the site proof is read stops the launch before anything reaches Grok", async () => {
  const wallet = await d.client(20_000_000n);
  const agentId = await payingAgent();
  await seat(wallet, agentId);
  const { seat: api } = createClient({ desk: DESK, chainId: 31337, wallet, fetch: d.fetcher(), confirm: () => true });
  await api.secrets.put(agentId, "shipped-grok", "BOT_URL", "https://api2.cursor.sh/automations/webhook/site-qa");
  await api.secrets.put(agentId, "shipped-grok", "BOT_KEY", "test-routine-token");
  let proof = "";
  let pauseOnRead = false;
  let posts = 0;
  const net = () => guard({
    env: {},
    resolve: async () => [{ address: "93.184.216.34", family: 4 }],
    transport: async (req) => {
      if (!req.url.endsWith("/.well-known/shipped-agents.txt")) return (posts++, new Response("", { status: 200 }));
      if (pauseOnRead) d.pause.pause("Grok spend review");
      return new Response(proof);
    },
  });
  const worker = workerWith({ run: async () => assert.fail("Grok commands are handled directly") }, net);
  const asked = await api.message(agentId, "/grok prove play.example.com");
  await worker.tick();
  proof = ((await api.result(agentId, asked.taskId)).result as { body: string }).body.match(/^shipped-grok=[a-f0-9]{64}$/m)![0];
  try {
    pauseOnRead = true;
    const launch = await api.message(agentId, "/grok bot game play.example.com");
    await worker.tick();
    const stopped = await api.result(agentId, launch.taskId);
    assert.equal(stopped.state, "failed");
    assert.match(String(stopped.error), /desk is paused, so it sends no Grok launch/);
    assert.equal(posts, 0);
  } finally {
    d.pause.resume();
  }
});

test("one gate holds a seat message's run to the least of its seat's room, its share across the wallet's seats and its session's ceiling, from now, through a retry, two seats at once and an end while it launches, and a session's message steers its own run only", async () => {
  const client = await d.client(20_000_000n);
  const idA = await payingAgent();
  const idB = await payingAgent();
  await seat(client, idA);
  await seat(client, idB);
  const results = new Map<string, string[]>();
  const scripts: Record<string, Step[]> = {
    "Buy last week's closes for TSLA.": [pay("0.6"), pay("0.6"), deliver],
    "Buy the TSLA tape.": [pay("1"), deliver],
    "Buy the AAPL tape.": [pay("1.2"), deliver],
    "Count the partner threads.": [{ tool: "notes_write", input: { name: "threads", text: "12 partner threads." } }, deliver],
    "Then list their senders.": [deliver],
  };
  const prompts = new Map<string, string>();
  const loop = scripted(scripts, { "Buy last week's closes for TSLA.": 1 }, results, prompts);
  let ending: (() => Promise<{ ended: boolean; stopped: number }>) | null = null;
  let endedInLaunch: { ended: boolean; stopped: number } | null = null;
  const driver: Driver = {
    run: async (run) => {
      // The session ends after this message's run was launched and before it does anything: no checkpoint, no turn.
      if (ending && run.prompt.includes("Count the partner threads.")) endedInLaunch = await ending();
      return loop.run(run);
    },
  };
  const worker = () => workerWith(driver);

  // A session that lets its messages pay 1 USDG in all. Its message pays 0.6, the model fails, and the run resumes:
  // from now only 0.4 is left, so the same 0.6 again is refused in the session's words.
  const session = await open(client, "1");
  const tsla = await onSession(session, idA, "Buy last week's closes for TSLA.");
  await worker().tick();
  assert.deepEqual([d.store.tasks.get(tsla)!.state, paid(idA, tsla)], ["working", [600_000n]], "it paid, then failed, and waits to be tried again");
  await worker().tick();
  assert.deepEqual([d.store.tasks.get(tsla)!.state, paid(idA, tsla)], ["delivered", [600_000n]], "the retry paid nothing more than the session had left");
  assert.match(results.get("Buy last week's closes for TSLA.")!.at(-1)!, /This message came through a session that lets its messages pay at most 1 USDG in all, and 0\.4 USDG of it is left\. Do not pay/);
  assert.ok(prompts.get("Buy last week's closes for TSLA.")!.includes(`came through a session the client opened, not signed by the client. ${SESSION_SCOPE}`), "the agent is told the message steers this run only");
  const listed = (await (await d.request(`/v1/seats/${idA}/messages`, { headers: { "x-client-session": session } })).json()) as { messages: { id: string; source: string }[] };
  assert.equal(listed.messages.find((m) => m.id === tsla)?.source, "session");

  // Two signed messages start together on the wallet's two seats under its cap across them: the first takes half the
  // room left, rounded up, and the second half of what the first does not hold, so the second cannot pay what the
  // first holds.
  const h = d.store.seats.live(idA)!;
  const tape = await signed(client, idA, "Buy the TSLA tape.");
  const aapl = await signed(client, idB, "Buy the AAPL tape.");
  await worker().tick();
  assert.deepEqual([d.store.tasks.get(tape)!.state, d.store.tasks.get(aapl)!.state], ["delivered", "delivered"]);
  assert.deepEqual([paid(idA, tape), paid(idB, aapl)], [[1_000_000n], []], "the second seat's share has no room for 1.2 USDG");
  assert.match(results.get("Buy the AAPL tape.")!.at(-1)!, /over_seat_allowance|left of its spending allowance/);
  const together = d.usage.caps(h, d.holdings.covering(h, now())!).allSeats!;
  assert.ok(together.cap - together.used >= charge(1_200_000n), `the cap across the seats still had room for it: ${together.used} of ${together.cap} used`);
  assert.match(prompts.get("Buy the TSLA tape.")!, /Through a session the client opened, not signed by the client, for that run only:\nBuy last week's closes for TSLA\./, "a later run remembers the session's message as one, not as the client's own words");

  // A second session's two messages to one seat: the first is launched, and the session ends as its run begins. It runs
  // to the end; the second, still queued, never starts.
  const other = await open(client, "0");
  const count = await onSession(other, idB, "Count the partner threads.");
  const senders = await onSession(other, idB, "Then list their senders.");
  ending = () => end(other);
  await worker().tick();
  assert.deepEqual(endedInLaunch, { ended: true, stopped: 1 }, "the launched message is not counted as stopped; the queued one is");
  assert.equal(d.store.tasks.get(count)!.state, "delivered", "a launched message runs to its end");
  assert.deepEqual([d.store.tasks.get(senders)!.state, d.store.tasks.get(senders)!.error], ["failed", SESSION_STOPPED]);
  assert.equal(d.notes(idB).read("threads"), `${SESSION_NOTE}\n\n12 partner threads.`, "a note the session's message wrote says where it came from");
});

test("a run that goes on past its seat's month pays from the room it started with, less what it has paid since", async () => {
  const client = await d.client(10_000_000n);
  const id = await payingAgent();
  await seat(client, id, { spend: "2" });
  const ends = d.store.seats.live(id)!.ends_at;
  const text = "Buy each close as it comes in.";
  const results = new Map<string, string[]>();
  const loop = scripted({ [text]: [pay("0.4"), pay("0.4"), pay("0.4"), pay("0.4"), pay("0.4"), pay("0.4"), deliver] }, {}, results, new Map());
  // The message starts two minutes before the month ends, and its run makes every purchase after it has ended.
  await d.travel(ends - now() - 120);
  const message = await signed(client, id, text);
  await workerWith({ run: async (run) => (await d.travel(180), loop.run(run)) }).tick();
  const spent = paid(id, message);
  assert.equal(d.store.tasks.get(message)!.state, "delivered");
  const total = spent.reduce((sum, p) => sum + p, 0n);
  assert.ok(charge(total) <= 2_000_000n, `the month's spending cap of 2 USDG holds past its end: ${spent.length} purchases, ${total} paid`);
  assert.ok(spent.length < 6 && spent.length >= 4, `the purchases past the room were refused, the ones within it made: ${spent.length}`);
  assert.match(results.get(text)!.at(-1)!, /left of its spending allowance this month/);
});
