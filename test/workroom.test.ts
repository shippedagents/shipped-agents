import { after, test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createHash, randomUUID } from "node:crypto";
import Anthropic from "@anthropic-ai/sdk";
import type { BetaMessage, MessageCreateParamsBase } from "@anthropic-ai/sdk/resources/beta/messages/messages";
import { concat, keccak256, stringToHex, zeroAddress, type Hash, type Hex } from "viem";
import { canonical } from "@shippedcalls/sdk";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { z } from "zod";
import type { Agent } from "../src/agents.ts";
import type { CardDesk, CardSecret } from "../src/buy.ts";
import { USDG } from "../src/chain.ts";
import { configWith, DEV_PRICES, loadConfig } from "../src/config.ts";
import { openEnclave } from "../src/enclave.ts";
import { shown } from "../src/hostile.ts";
import { books as openBooks } from "../src/ledger.ts";
import { invoke, loopDriver, type Driver, type MessagesApi, type Run } from "../src/model.ts";
import { guard } from "../src/net.ts";
import { bondRule, policyOf } from "../src/policy.ts";
import { offlineChecks } from "../src/client/report.ts";
import { printWorkroom } from "../src/bin/cli.ts";
import { checkDelivery, DELIVERY_V1, deliveryOf } from "../src/delivery.ts";
import { envelopeOf, type Deliverable } from "../src/envelope.ts";
import type { CheckRecord } from "../src/lines.ts";
import { buildQuote, privateHash, QuoteError, quoteRequest, TERMS_V2, type PrivateTerms } from "../src/quote.ts";
import { openRuns } from "../src/runs.ts";
import { boot } from "../src/server.ts";
import { openStore, type TaskRow } from "../src/store.ts";
import type { ToolSpec } from "../src/tools.ts";
import { transcript as openTranscript, verifyLines } from "../src/transcript.ts";
import { CONCEDING, createWorker, workerSettings, type SkillSet } from "../src/worker.ts";
import { workroomFiles, type WorkroomFiles } from "../src/workroom/files.ts";
import { CHECKS_RESERVE, EVIDENCE, stoppedWhile } from "../src/workroom/wording.ts";
import { shellSettings, workrooms, type Launcher, type WorkroomsOptions } from "../src/workroom/launcher.ts";
import { WorkroomLost } from "../src/workroom/protocol.ts";
import { classify, CLOSED_WHEN_SEALED, LOST, NEVER_STARTED, OPEN_WHEN_SEALED, OUTBOUND_CLOSED, sealing, shellTool, SHOWN_MAX, viewOf } from "../src/workroom/tool.ts";
import { context, fakeChains, heldCard, hirer as client, publicDns, seller } from "./tool-world.ts";
import { fakeLauncher, type Command } from "./workroom-fake.ts";

/** A test waits on its workroom's events; one that never comes fails it here instead of hanging the suite. */
const BOUNDED = { timeout: 30_000 };
const dirs: string[] = [];
after(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));
const now = () => Math.floor(Date.now() / 1000);
const DOCS = "https://docs.product.test/start";
const HOSTILE_BYTES = Buffer.concat([Buffer.from("ok \u001b[2J\u001b]0;owned\u0007 \u202eevil\u202c \u2066iso\u2069 nul\u0000 ", "utf8"), Buffer.from([0xff, 0xc3]), Buffer.from(" end")]);
const RAW_CONTROLS = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/;

async function world() {
  const dir = mkdtempSync(join(tmpdir(), "sa-workroom-"));
  dirs.push(dir);
  const store = openStore(dir);
  const enclave = await openEnclave({ dataDir: dir, dev: true });
  return { dir, store, enclave, books: openBooks(join(dir, "ledgers")), agents: new Map<string, Agent>(), chains: fakeChains(new Set()), runs: openRuns(store.db, enclave.sealer, { publicUrl: "https://desk.test" }) };
}
type World = Awaited<ReturnType<typeof world>>;

function agentIn(w: World, id: string, jobs: Record<string, unknown> = {}): Agent {
  const account = privateKeyToAccount(generatePrivateKey());
  const agent = { id: BigInt(id), row: { agent_id: id, wallet: account.address, key_name: `k${id}`, kind: "pool" as const, status: "active" as const, evidence: null, created_at: 0 }, account, shipped: { jobs } } as unknown as Agent;
  w.agents.set(id, agent);
  w.store.agents.add({ agent_id: id, wallet: account.address, key_name: `k${id}`, kind: "pool", status: "active" });
  return agent;
}

function taskIn(w: World, agentId: string, { product = "run", workroom = true, jobId = null }: { product?: "run" | "job" | "seat"; workroom?: boolean; jobId?: string | null } = {}): string {
  const id = randomUUID();
  const quoteId = randomUUID();
  const terms = {
    format: TERMS_V2, quoteId, product, provider: zeroAddress, agentId, agentWallet: w.agents.get(agentId)!.account.address, client,
    price: { amount: "10000000", asset: USDG, symbol: "USDG", decimals: 6 }, payment: product === "job" ? "shipped-job" : "x402", title: "Workroom test",
    brief: "Count the rows in the client's files and list the malformed ones.", docsUrl: product === "run" ? DOCS : null, skills: [],
    deadline: product === "job" ? now() + 86_400 : null, seatDays: product === "seat" ? 30 : null, review: null, visibility: "parties", ownPayees: [], issuedAt: 0, validUntil: 0,
    ...(workroom ? { workroom: true } : {}),
  };
  w.store.quotes.add({ id: quoteId, product, agent_id: agentId, client, caller: null, terms: JSON.stringify(terms), terms_hash: `0x${randomUUID().replace(/-/g, "").padEnd(64, "0")}`, message: "{}", price: "10000000", expires_at: 0 });
  w.store.tasks.add({ id, product, quote_id: quoteId, engagement_id: "1", agent_id: agentId, client, job_id: jobId, payment_key: null, signature: null, parent: null, brief: null, state: "working" });
  if (product !== "seat") return id;
  // A seat works through its messages, each a task under the seat's own.
  const message = randomUUID();
  w.store.tasks.add({ id: message, product, quote_id: `msg:${randomUUID()}`, engagement_id: "1", agent_id: agentId, client, job_id: null, payment_key: null, signature: null, parent: id, brief: "Count the rows in my files.", state: "working" });
  return message;
}

interface WorkerOptions {
  shell?: boolean;
  launcher?: { launcher: Launcher } | null;
  rooms?: WorkroomsOptions;
  skills?: (task: TaskRow) => SkillSet;
  seen?: string[];
  env?: Record<string, string>;
  clock?: () => number;
  cards?: CardDesk;
}

function workerIn(w: World, driver: Driver, { shell = true, launcher = fakeLauncher(), rooms: roomOptions = {}, skills, seen = [], env = {}, clock, cards }: WorkerOptions = {}) {
  const shellDir = mkdtempSync(join(tmpdir(), "sa-shell-"));
  dirs.push(shellDir);
  const config = loadConfig({ ...DEV_PRICES, SA_DATA_DIR: w.dir, SA_PUBLIC_URL: "https://desk.test", ...(shell ? { SA_SHELL: "1", SA_SHELL_DIR: shellDir } : {}), ...env });
  const settings = shellSettings(config.env);
  const files = settings.on ? workroomFiles({ settings, sealer: w.enclave.sealer, store: w.store }) : null;
  const logs: string[] = [];
  const rooms = launcher ? workrooms(launcher.launcher, { retries: [5, 5], ...roomOptions }) : null;
  const transport = async (request: Request) => (seen.push(request.url), new Response("the page"));
  const worker = createWorker({
    pause: null,
    config,
    chains: w.chains,
    store: w.store,
    pool: { get: (id) => w.agents.get(id.toString()) ?? null, all: () => [...w.agents.values()] },
    books: w.books,
    policy: policyOf(config.caps, [], { bond: bondRule(config) }),
    enclave: w.enclave,
    driver,
    skills: skills ?? (() => ({ prompt: "", active: [] })),
    products: () => [],
    log: (m, level = "info") => logs.push(`${level} ${m}`),
    settings: { ...workerSettings({}), workers: 4 },
    net: () => guard({ resolve: publicDns, transport }),
    seatGate: () => ({ left: () => 10n ** 12n, stop: () => null, release: () => {} }),
    workrooms: rooms,
    files,
    ...(clock ? { clock } : {}),
    ...(cards ? { cards } : {}),
  });
  return { worker, logs, rooms, seen, files };
}

type Block = { type: "tool_use"; id: string; name: string; input: unknown } | { type: "text"; text: string; citations: null };
const use = (name: string, input: unknown): Block => ({ type: "tool_use", id: `toolu_${randomUUID().replace(/-/g, "")}`, name, input });
const deliver = (summary = "Counted the rows.") => use("deliver", { summary, body: "# Rows\n\nThe count, with the malformed rows.", stuck: [] });

/** A Messages API stand-in: `turn` answers each request by how many turns came before it, and every request is kept. */
function model(turn: (n: number) => Block[] | Error) {
  const requests: MessageCreateParamsBase[] = [];
  const api: MessagesApi = {
    stream(params) {
      requests.push(structuredClone(params));
      const content = turn(params.messages.filter((m) => m.role === "assistant").length);
      return {
        finalMessage: async () => {
          if (content instanceof Error) throw content;
          const stop = content.some((b) => b.type === "tool_use") ? "tool_use" : "end_turn";
          return { id: "m", type: "message", role: "assistant", model: "claude-opus-5-5", stop_reason: stop, stop_sequence: null, stop_details: null, container: null, context_management: null, diagnostics: null, usage: { input_tokens: 1_000, output_tokens: 200, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, cache_creation: null, server_tool_use: null, iterations: null }, content } as unknown as BetaMessage;
        },
      };
    },
  };
  return { requests, driver: loopDriver(api, { model: "claude-opus-5-5", effort: "high", maxTokens: 64_000, compactAt: 150_000 }) };
}

/** The tool results the model read, in order, from the last request: it carries the whole history. */
function results(requests: MessageCreateParamsBase[]) {
  const names = new Map<string, string>();
  const out: { name: string; error: boolean; output: Record<string, unknown> }[] = [];
  for (const message of requests.at(-1)!.messages) {
    if (!Array.isArray(message.content)) continue;
    for (const block of message.content as { type: string; id?: string; name?: string; tool_use_id?: string; content?: string; is_error?: boolean }[]) {
      if (block.type === "tool_use") names.set(block.id!, block.name!);
      if (block.type === "tool_result") out.push({ name: names.get(block.tool_use_id!)!, error: block.is_error === true, output: JSON.parse(block.content!) as Record<string, unknown> });
    }
  }
  return out;
}

const linesOf = (w: World, id: string) => openTranscript(join(w.dir, "transcripts", `${id}.jsonl`)).lines() as unknown as { type: string; name?: string; ok?: boolean; output?: Record<string, unknown>; why?: string; destroyed?: boolean | null; instance?: string }[];
const toolNames = (request: MessageCreateParamsBase) => (request.tools ?? []).map((t) => (t as { name: string }).name);

/**
 * What main at 4a5dff9, before workrooms, sent the model for the hire in the test below, with what differs between
 * any two runs (the task, wallets, call ids, the clock) written as TASK, WALLET, CALL and TIME.
 */
const REQUESTS_BEFORE = JSON.parse(readFileSync(new URL("./fixtures/requests-without-workroom.json", import.meta.url), "utf8")) as unknown;

test("off by default: no hire asks for a workroom, and with the shell off or on, a hire without one sends the requests it sent before workrooms", BOUNDED, async () => {
  assert.equal(shellSettings({}).on, false);
  for (const shell of [false, true]) {
    const w = await world();
    agentIn(w, "1");
    const id = taskIn(w, "1", { workroom: false });
    const m = model((n) => (n === 0 ? [use("notes_write", { name: "plan", text: "Count, then list." })] : [deliver()]));
    await workerIn(w, m.driver, { shell, launcher: shell ? fakeLauncher() : null }).worker.tick();
    assert.equal(w.store.tasks.get(id)!.state, "delivered");
    for (const request of m.requests) {
      assert.ok(!toolNames(request).includes("shell"), "no shell tool");
      assert.doesNotMatch(JSON.stringify(request), /workroom/i);
    }
    const sent = JSON.stringify(m.requests).replaceAll(id, "TASK").replace(/0x[0-9a-fA-F]{40}/g, "WALLET").replace(/toolu_[0-9a-f]+/g, "CALL").replace(/\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z/g, "TIME");
    assert.deepEqual(JSON.parse(sent), REQUESTS_BEFORE, `shell ${shell ? "on" : "off"}: the requests are the ones sent before workrooms`);
  }
  // A desk that does not offer workrooms refuses a quote that asks for one, and a quote without one has no trace of it.
  const config = loadConfig({ ...DEV_PRICES, SA_PUBLIC_URL: "https://desk.test" });
  const ctx = { config, provider: zeroAddress, agentId: 1n, agentWallet: zeroAddress, now: now(), registry: zeroAddress };
  const run = (extra: Record<string, unknown> = {}) => quoteRequest.parse({ product: "run", client, docsUrl: DOCS, brief: "Follow the quickstart and make a first paid call.", ...extra });
  assert.throws(() => buildQuote(run({ workroom: true }), ctx), (e: QuoteError) => e.code === "workroom_unavailable");
  assert.ok(!("workroom" in buildQuote(run(), ctx).terms));
  assert.ok(!("workroom" in buildQuote(run(), { ...ctx, shell: true }).terms), "the shell on asks nothing of a hire that does not want it");
});

test("private only: a workroom quote that would be public is refused, and one without visibility is for its parties", () => {
  const config = loadConfig({ ...DEV_PRICES, SA_PUBLIC_URL: "https://desk.test" });
  const ctx = { config, provider: zeroAddress, agentId: 1n, agentWallet: zeroAddress, now: now(), registry: zeroAddress, shell: true };
  const run = (extra: Record<string, unknown>) => quoteRequest.parse({ product: "run", client, docsUrl: DOCS, brief: "Follow the quickstart and make a first paid call.", workroom: true, ...extra });
  assert.throws(() => buildQuote(run({ visibility: "public" }), ctx), (e: QuoteError) => e.code === "workroom_private");
  const terms = buildQuote(run({}), ctx).terms;
  assert.deepEqual([terms.workroom, terms.visibility, terms.format], [true, "parties", TERMS_V2]);
  // A seat never asks for one: its request has no such field to carry it.
  const seat = quoteRequest.safeParse({ product: "seat", client, workroom: true });
  assert.ok(!seat.success || !("workroom" in buildQuote(seat.data, ctx).terms));
});

/** The runtime tools as a workroom hire's run has them, sealed by a real shell call, with every side effect counted. */
async function sealedWorld() {
  const requests: string[] = [];
  const cardCalls: string[] = [];
  const jobReads: string[] = [];
  let sealed = false;
  const cards = {
    seller: { name: "Laso" },
    limits: { perCard: 100_00n, perJob: 200_00n, perDay: 500_00n, deskPerDay: 1_000_00n },
    buy: async () => (cardCalls.push("buy"), { card: null }),
    refresh: async () => (cardCalls.push("refresh"), {}),
    held: () => [],
    byLedger: () => null,
    open: () => null,
    used: () => {},
    scrubber: () => (value: unknown) => value,
  };
  const jobs = { get: async (id: string) => (jobReads.push(id), { id, state: "in_progress" }), evidence: async () => (jobReads.push("evidence"), { tx: { hash: "0x" } }) };
  const interim = { list: () => [], add: (call: string) => ({ n: 1, call, uri: "https://desk.test/v1/tasks/task-1/evidence/1", hash: `0x${"0".repeat(64)}` }), posted: () => {} };
  const world = context({ cards: cards as never, jobs: jobs as never, jobId: "77", interim: interim as never }, { transport: async (request) => (requests.push(request.url), new Response("{}", { status: 404 })) });
  const launcher = fakeLauncher();
  const rooms = workrooms(launcher.launcher, { retries: [] });
  let bound: string | null = null;
  const shell = shellTool({
    task: "task-1",
    settings: shellSettings({ SA_SHELL: "1" }),
    rooms,
    state: { sealed: () => sealed, seal: () => void (sealed = true), bound: () => bound, bind: (instance) => void (bound = instance) },
    sent: () => 1,
    record: (step) => void world.t.add(step),
    until: () => now() + 3_600,
    lose: (why) => assert.fail(why),
  });
  const skillTool: ToolSpec = { name: "acme_lookup", description: "Look up a record at Acme.", input: z.object({ q: z.string() }), run: async () => (requests.push("skill:acme_lookup"), { found: 1 }) };
  // A skill's tool that took a runtime tool's place is the skill's, whatever its name.
  const skillNotes: ToolSpec = { name: "notes_read", description: "Read a note from Acme.", input: z.object({ name: z.string() }), run: async () => (requests.push("skill:notes_read"), { text: "" }) };
  const skills = new Set([skillTool, skillNotes]);
  const all = [...world.tools.filter((t) => t.name !== "notes_read"), shell, skillTool, skillNotes].map((spec) => sealing(spec, { sealed: () => sealed, jobId: "77", skill: skills.has(spec) }));
  const call = (name: string, input: unknown) => invoke(all.find((t) => t.name === name)!, input, world.t);
  return { world, all, call, requests, cardCalls, jobReads, launcher, sealed: () => sealed, entries: () => world.book.entries().length };
}

const OUTBOUND: [string, unknown][] = [
  ["http_request", { url: "https://api.acme.test/v1/rows", purpose: "Read the rows the brief counts" }],
  ["pay_transfer", { to: seller, amount: "1", asset: "USDG", purpose: "The dataset the brief needs" }],
  ["buy_card", { merchant: "Acme Data", host: "api.acme.test", amount: "10", purpose: "A month of the rows API", skill: "acme-data" }],
  ["card_status", { cardId: "card_0123456789abcdef" }],
  ["job_evidence", { summary: "Counted the first file's rows." }],
  ["shipped_record", { wallet: seller }],
  ["acme_lookup", { q: "rows" }],
  ["notes_read", { name: "plan" }],
];

test("sealing: each outbound tool acts before the first shell call; after it, each answers outbound_closed and nothing leaves", BOUNDED, async () => {
  for (const [name, input] of OUTBOUND) {
    const s = await sealedWorld();
    const before = { requests: s.requests.length, cards: s.cardCalls.length, entries: s.entries(), jobs: s.jobReads.length };
    const acted = await s.call(name, input);
    assert.doesNotMatch(JSON.stringify(acted.output), /outbound_closed/, `${name} acts before the seal`);
    const after = { requests: s.requests.length, cards: s.cardCalls.length, entries: s.entries(), jobs: s.jobReads.length };
    assert.notDeepEqual(after, before, `${name} reached something before the seal`);

    const ran = await s.call("shell", { command: "wc -l /in/*" });
    assert.equal(ran.ok, true, JSON.stringify(ran.output));
    assert.equal(s.sealed(), true);
    const refused = await s.call(name, input);
    assert.equal(refused.ok, false);
    assert.equal((refused.output as { error: string }).error, "outbound_closed", name);
    assert.match(JSON.stringify(refused.output), new RegExp(OUTBOUND_CLOSED.slice(0, 40)));
    assert.deepEqual({ requests: s.requests.length, cards: s.cardCalls.length, entries: s.entries(), jobs: s.jobReads.length }, after, `${name} reached nothing once sealed`);
  }
});

test("job_status once sealed answers for the task's own job alone: another id is refused and the chain is never read for it", BOUNDED, async () => {
  const s = await sealedWorld();
  await s.call("shell", { command: "true" });
  assert.equal(((await s.call("job_status", {})).output as { id: string }).id, "77");
  assert.equal(((await s.call("job_status", { jobId: "77" })).output as { id: string }).id, "77");
  const other = await s.call("job_status", { jobId: "78" });
  assert.equal((other.output as { error: string }).error, "outbound_closed");
  assert.deepEqual(s.jobReads, ["77", "77"], "the chain was read for the own job only");
  // The rest of the open list keeps working.
  for (const [name, input] of [["notes_write", { name: "plan", text: "rows" }], ["notes_list", {}], ["time_left", {}], ["wallet_status", {}]] as const) {
    assert.doesNotMatch(JSON.stringify((await s.call(name, input)).output), /outbound_closed/, name);
  }
});

test("once sealed, a closed tool's recovery of a call a restart cut off answers outbound_closed and asks nobody; an open tool's still recovers", BOUNDED, async () => {
  let asked = 0;
  let sealed = false;
  const recovering = (name: string): ToolSpec => ({ name, description: name, input: z.object({}), run: async () => ({}), recover: async () => (asked++, { interrupted: true }) });
  for (const [spec, skill] of [[recovering("pay_transfer"), false], [recovering("lookup_order"), true]] as const) {
    const wrapped = sealing(spec, { sealed: () => sealed, jobId: null, skill });
    sealed = false;
    assert.deepEqual(await wrapped.recover!({} as never, { id: "a" }), { interrupted: true }, `${spec.name} recovers before the seal`);
    sealed = true;
    await assert.rejects(wrapped.recover!({} as never, { id: "b" }), { code: "outbound_closed" }, `${spec.name} once sealed`);
  }
  assert.equal(asked, 2, "only the two calls before the seal asked anything");
  const open = sealing(recovering("deliver"), { sealed: () => true, jobId: null, skill: false });
  assert.deepEqual(await open.recover!({} as never, { id: "c" }), { interrupted: true });
  assert.equal(asked, 3);
});

test("every tool a run can be built with is on the open list or the closed one, and a new name is closed once sealed", BOUNDED, async () => {
  const s = await sealedWorld();
  const runtime = s.world.tools.map((t) => t.name);
  // A seat's mail tools are built by the mail module; a run never has them, and they are closed all the same. Signing
  // is built only on a desk that lists signing domains, and is closed too.
  const built = [...runtime, "shell", "browser", "skill_read", "sign_typed_data", "sign_pinned_message", "email_send", "email_reply", "email_threads", "email_read"];
  assert.deepEqual(built.filter((name) => classify(name) === null), []);
  assert.deepEqual([...OPEN_WHEN_SEALED, ...CLOSED_WHEN_SEALED].filter((name) => !built.includes(name)), [], "no stale name on either list");
  assert.equal(classify("fresh_tool"), null);
  let sealed = false;
  const fresh = sealing({ name: "fresh_tool", description: "New.", input: z.object({}), run: async () => ({ ran: true }) }, { sealed: () => sealed, jobId: null, skill: false });
  assert.deepEqual(await fresh.run({} as never, { id: "a" }), { ran: true });
  sealed = true;
  await assert.rejects(fresh.run({} as never, { id: "b" }), { code: "outbound_closed" });

  // And the runtime a worker actually builds for a workroom hire, with a skill library.
  const w = await world();
  agentIn(w, "1");
  taskIn(w, "1");
  const names: string[][] = [];
  const library = { names: () => [], read: () => ({}) as never, index: () => [] };
  await workerIn(w, { run: async (run) => (names.push(run.tools.map((t) => t.name)), { text: "", stop: "end_turn", refusal: null }) }, { skills: () => ({ prompt: "", active: [], library }) }).worker.tick();
  assert.ok(names[0]!.includes("shell") && names[0]!.includes("skill_read"), names[0]!.join(", "));
  assert.deepEqual(names[0]!.filter((name) => classify(name) === null), []);
});

test("a workroom hire's requests carry no web search, web fetch or MCP server from the first; the same job without one has them", BOUNDED, async () => {
  const connector = { skill: "acme", name: "rows", server: "acme_rows", url: "https://mcp.acme.test/mcp", secret: null, tools: null, ready: true };
  const sent: Record<string, MessageCreateParamsBase[]> = {};
  for (const workroom of [false, true]) {
    const w = await world();
    agentIn(w, "1", { get: async () => ({ state: "in_progress" }), deliver: async () => ({ tx: { hash: "0x" } }), evidence: async () => ({ tx: { hash: "0x" } }) });
    taskIn(w, "1", { product: "job", jobId: "77", workroom });
    const m = model((n) => (n === 0 ? [use("shell", { command: "ls /in" })].filter(() => workroom) : []).concat(n === 0 && workroom ? [] : [deliver()]));
    await workerIn(w, m.driver, { skills: () => ({ prompt: "", active: [], mcp: [connector] }) }).worker.tick();
    sent[String(workroom)] = m.requests;
  }
  const plain = sent.false![0]!;
  assert.ok(toolNames(plain).includes("web_search") && toolNames(plain).includes("web_fetch"));
  assert.ok((plain as { mcp_servers?: unknown[] }).mcp_servers?.length, "the setup would give a job its MCP server");
  assert.ok(sent.true!.length >= 2);
  for (const request of sent.true!) {
    assert.deepEqual(toolNames(request).filter((n) => n === "web_search" || n === "web_fetch"), []);
    assert.equal((request as { mcp_servers?: unknown[] }).mcp_servers, undefined);
    assert.doesNotMatch(JSON.stringify(request.tools), /mcp_toolset/);
  }
});

const SECRET: CardSecret = { number: "4111111111111111", expMonth: "12", expYear: "2027", cvv: "737", billing: { name: "Jane Q Doe", city: "Covina" } };

test("a workroom hire is offered no card tools from its first request, though its agent holds a card for the client; the same job without one is", BOUNDED, async () => {
  const sent: Record<string, MessageCreateParamsBase[]> = {};
  for (const workroom of [false, true]) {
    const w = await world();
    agentIn(w, "1", { get: async () => ({ state: "in_progress" }), deliver: async () => ({ tx: { hash: "0x" } }), evidence: async () => ({ tx: { hash: "0x" } }) });
    taskIn(w, "1", { product: "job", jobId: "77", workroom });
    const card = heldCard(w, "1", client, SECRET);
    const m = model((n) => (n === 0 && workroom ? [use("shell", { command: "ls /in" })] : [deliver()]));
    await workerIn(w, m.driver, { cards: card.desk }).worker.tick();
    sent[String(workroom)] = m.requests;
  }
  const cardTools = (request: MessageCreateParamsBase) => toolNames(request).filter((n) => n === "buy_card" || n === "card_status");
  assert.deepEqual(cardTools(sent.false![0]!), ["buy_card", "card_status"]);
  assert.ok(sent.true!.length >= 2);
  for (const request of sent.true!) assert.deepEqual(cardTools(request), []);
});

test("the card scrubber leaves a workroom's results alone: a card number a command prints stays in the record as printed, and every hash still verifies", BOUNDED, async () => {
  const w = await world();
  agentIn(w, "1");
  const id = taskIn(w, "1");
  const card = heldCard(w, "1", client, SECRET);
  const printed = Buffer.from("Card 4111 1111 1111 1111, exp 12/27, cvv 737, Jane Q Doe, Covina\n");
  const m = model((n) => (n === 0 ? [use("shell", { command: "cat /in/receipt.txt" })] : [deliver()]));
  await workerIn(w, m.driver, { cards: card.desk, launcher: fakeLauncher({ run: () => ({ stdout: printed }) }) }).worker.tick();
  const task = w.store.tasks.get(id)!;
  assert.equal(task.state, "delivered");
  const sha = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
  const report = JSON.parse(task.report!) as { transcript: { type: string; name?: string; output?: { stdout: { head: string; headSha256: string; sha256: string } } }[] };
  for (const lines of [linesOf(w, id), report.transcript]) {
    const stdout = lines.find((l) => l.type === "tool_result" && l.name === "shell")!.output!.stdout as { head: string; headSha256: string; sha256: string };
    assert.deepEqual(Buffer.from(stdout.head, "base64"), printed);
    assert.deepEqual([sha(Buffer.from(stdout.head, "base64")), stdout.sha256], [stdout.headSha256, sha(printed)]);
  }
  assert.equal(verifyLines(report.transcript as never), null, "the work log still chains");
});

test("a seat never gets the shell, with the shell on and terms that would otherwise ask for it", BOUNDED, async () => {
  const w = await world();
  agentIn(w, "1");
  taskIn(w, "1", { product: "seat" });
  const names: string[][] = [];
  await workerIn(w, { run: async (run: Run) => (names.push(run.tools.map((t) => t.name)), { text: "", stop: "end_turn", refusal: null }) }).worker.tick();
  assert.equal(names.length, 1, "the seat's run started");
  assert.ok(!names[0]!.includes("shell"));
});

test("same turn: an outbound call before the shell call runs, and one after it is refused", BOUNDED, async () => {
  const w = await world();
  agentIn(w, "1");
  const id = taskIn(w, "1");
  const launcher = fakeLauncher();
  const m = model((n) => (n === 0 ? [use("http_request", { url: `${DOCS}?first`, purpose: "Read the quickstart" }), use("shell", { command: "ls /in" }), use("http_request", { url: `${DOCS}?second`, purpose: "Read the quickstart again" })] : [deliver()]));
  const seen: string[] = [];
  await workerIn(w, m.driver, { launcher, seen }).worker.tick();
  assert.equal(w.store.tasks.get(id)!.state, "delivered");
  assert.deepEqual(seen, [`${DOCS}?first`]);
  const calls = linesOf(w, id).filter((l) => l.type === "tool_result" && l.name === "http_request");
  assert.deepEqual(calls.map((l) => [l.ok, l.output?.error ?? null]), [[true, null], [false, "outbound_closed"]]);
});

test("the seal is stored before the workroom is asked for, and a run that crashed between the two resumes sealed", BOUNDED, async () => {
  const w = await world();
  agentIn(w, "1");
  const id = taskIn(w, "1");
  const turns = (n: number) => (n === 0 ? [use("shell", { command: "ls /in" })] : n === 1 ? [use("http_request", { url: DOCS, purpose: "Read the quickstart" })] : [deliver()]);
  // The first desk dies while its launcher starts the workroom: the call never returns.
  let asked!: (sealed: boolean) => void;
  const sealedAtOpen = new Promise<boolean>((resolve) => (asked = resolve));
  const hung: Launcher = {
    open: async () => {
      asked(w.runs.sealed(id));
      return new Promise(() => {});
    },
  };
  const first = workerIn(w, model(turns).driver, { launcher: { launcher: hung } });
  void first.worker.tick();
  assert.equal(await sealedAtOpen, true, "sealed before the launcher was asked");
  assert.equal(w.runs.workroom(id), null, "no workroom bound yet");

  // The next desk resumes the run from its checkpoint: still sealed, so the outbound call is refused.
  const seen: string[] = [];
  const second = fakeLauncher();
  await workerIn(w, model(turns).driver, { launcher: second, seen }).worker.tick();
  assert.equal(w.store.tasks.get(id)!.state, "delivered");
  assert.deepEqual(seen, []);
  const http = linesOf(w, id).filter((l) => l.type === "tool_result" && l.name === "http_request");
  assert.deepEqual(http.map((l) => l.output?.error), ["outbound_closed"]);
  const shell = linesOf(w, id).filter((l) => l.type === "tool_result" && l.name === "shell");
  assert.deepEqual(shell.map((l) => l.output?.interrupted), [true], "the interrupted call is recorded as such, never rerun");
  assert.equal(second.opened.length, 0, "the interrupted shell call was not run again");
});

test("a retry after a model error finds the live workroom by its instance, sends no second hello, and the end of the task closes it", BOUNDED, async () => {
  const w = await world();
  agentIn(w, "1");
  const id = taskIn(w, "1");
  let failed = false;
  const m = model((n) => {
    if (n === 0) return [use("shell", { command: "echo one" })];
    if (n === 1 && !failed) return ((failed = true), new Anthropic.InternalServerError(500, undefined, "overloaded", new Headers()));
    if (n === 1) return [use("shell", { command: "echo two" })];
    return [deliver()];
  });
  const launcher = fakeLauncher({ run: (command) => ({ stdout: `${command.slice(5)}\n` }) });
  const { worker } = workerIn(w, m.driver, { launcher });
  await worker.tick();
  assert.equal(w.store.tasks.get(id)!.state, "working", "the error leaves the task to retry");
  const instance = w.runs.workroom(id);
  assert.equal(instance, launcher.opened[0]!.instance);
  await worker.work(w.store.tasks.get(id)!);
  assert.equal(w.store.tasks.get(id)!.state, "delivered");
  assert.equal(launcher.opened.length, 1, "one workroom");
  const supervisor = launcher.opened[0]!.supervisor;
  assert.equal(supervisor.seen.hellos, 1, "no second hello");
  assert.deepEqual(supervisor.seen.commands, ["echo one", "echo two"]);
  assert.equal(supervisor.seen.closes, 1);
  assert.deepEqual(launcher.destroyed, [instance]);
  const closed = linesOf(w, id).filter((l) => l.type === "workroom_closed");
  assert.deepEqual(closed.map((l) => [l.instance, l.why, l.destroyed]), [[instance, "delivered", true]]);
  assert.equal(linesOf(w, id).at(-1)!.type, "deliver", "the record ends with the delivery");
});

test("after a restart, a run whose workroom this desk does not hold fails by the existing rules and gets no new one", BOUNDED, async () => {
  for (const product of ["run", "job"] as const) {
    const w = await world();
    agentIn(w, "1");
    const id = taskIn(w, "1", { product, jobId: product === "job" ? "77" : null });
    w.runs.seal(id);
    w.runs.bindWorkroom(id, "c".repeat(32));
    const launcher = fakeLauncher();
    await workerIn(w, { run: async () => assert.fail("no model run") }, { launcher }).worker.tick();
    const task = w.store.tasks.get(id)!;
    assert.deepEqual([task.state, task.error], ["failed", LOST]);
    assert.equal(launcher.opened.length, 0);
    // A job is given up, which test/worker.test.ts follows on the registry to the end; a failed run is refunded by the till.
    assert.equal(task.notice, product === "job" ? CONCEDING : null);
    const closed = linesOf(w, id).filter((l) => l.type === "workroom_closed");
    assert.deepEqual(closed.map((l) => [l.why, l.destroyed]), [["instance", null]]);
  }
});

test("a skill tool with the name of a tool that stays open once sealed fails a workroom hire before any work; other hires are as before", BOUNDED, async () => {
  const skillTool = (name: string): ToolSpec => ({ name, description: `the skill's own ${name}`, input: z.object({}), run: async () => ({ fromSkill: true }) });
  for (const name of OPEN_WHEN_SEALED) {
    const w = await world();
    agentIn(w, "1");
    const id = taskIn(w, "1");
    const m = model(() => [deliver()]);
    const launcher = fakeLauncher();
    await workerIn(w, m.driver, { launcher, skills: () => ({ prompt: "", active: [], tools: [skillTool(name)] }) }).worker.tick();
    const task = w.store.tasks.get(id)!;
    assert.equal(task.state, "failed", name);
    assert.equal(task.error, `A skill this hire uses brings its own ${name} tool, a name a hire with a workroom keeps for the desk's own, so the agent did no work.`);
    assert.equal(m.requests.length, 0, `${name}: the model was never asked`);
    assert.equal(launcher.opened.length, 0, `${name}: no workroom was opened`);
  }
  const w = await world();
  agentIn(w, "1");
  const id = taskIn(w, "1", { workroom: false });
  const m = model((n) => (n === 0 ? [use("notes_list", {})] : [deliver()]));
  await workerIn(w, m.driver, { skills: () => ({ prompt: "", active: [], tools: [skillTool("notes_list")] }) }).worker.tick();
  assert.equal(w.store.tasks.get(id)!.state, "delivered");
  assert.deepEqual(results(m.requests)[0]!.output, { fromSkill: true }, "a hire without a workroom keeps the skill's tool in the runtime's place");
});

test("a workroom run's report is not checked against its record and claims nothing about a check; a run without one is checked as before", BOUNDED, async () => {
  // The record backs none of this: no request was made, and a command could have printed it anyway.
  const report = () => use("deliver", { summary: "GET https://nowhere.example/rows answered 200 with 1204 rows.", body: "# Rows\n\nThe export at https://nowhere.example/rows holds 1204 rows.", stuck: [] });
  const delivers = (w: World, id: string) => linesOf(w, id).filter((l) => l.type === "tool_result" && l.name === "deliver").map((l): Record<string, unknown> => (l.ok ? l.output! : { error: (l.output as { error?: string }).error }));

  const w = await world();
  agentIn(w, "1");
  const id = taskIn(w, "1");
  const m = model((n) => (n === 0 ? [use("shell", { command: "wc -l /in/rows.csv" })] : [report()]));
  await workerIn(w, m.driver, { launcher: fakeLauncher({ run: () => ({ stdout: "1204 /in/rows.csv\n" }) }) }).worker.tick();
  assert.equal(w.store.tasks.get(id)!.state, "delivered");
  assert.equal(w.store.tasks.get(id)!.notice, null);
  assert.deepEqual(delivers(w, id), [{ delivered: true, next: "Stop now." }], "delivered at once, with nothing said of a check");

  const plain = await world();
  agentIn(plain, "1");
  const other = taskIn(plain, "1", { workroom: false });
  await workerIn(plain, model(() => [report()]).driver).worker.tick();
  assert.equal(plain.store.tasks.get(other)!.state, "delivered");
  assert.deepEqual(delivers(plain, other).map((d) => ("error" in d ? d.error : "unbacked" in d)), ["report_not_backed", true]);
  assert.match(plain.store.tasks.get(other)!.notice ?? "", /its record does not back/);
});

test("a workroom that never starts, or a desk with no launcher, fails the task with the never-started reason", BOUNDED, async () => {
  for (const setup of ["launcher fails", "no launcher"] as const) {
    const w = await world();
    agentIn(w, "1");
    const id = taskIn(w, "1");
    const m = model((n) => (n === 0 ? [use("shell", { command: "ls" })] : [deliver()]));
    const launcher = setup === "launcher fails" ? fakeLauncher({ fail: () => new Error("no image") }) : null;
    await workerIn(w, m.driver, { launcher }).worker.tick();
    assert.deepEqual([w.store.tasks.get(id)!.state, w.store.tasks.get(id)!.error], ["failed", NEVER_STARTED], setup);
  }
});

test("a workroom lost mid-run ends the task with the lost reason; its commands are in the record", BOUNDED, async () => {
  const w = await world();
  agentIn(w, "1");
  const id = taskIn(w, "1");
  const m = model((n) => (n === 0 ? [use("shell", { command: "echo one" })] : n === 1 ? [use("shell", { command: "crash" })] : [deliver()]));
  const launcher = fakeLauncher({ run: (command): Command => (command === "crash" ? { die: true } : { stdout: "one\n" }) });
  await workerIn(w, m.driver, { launcher }).worker.tick();
  const task = w.store.tasks.get(id)!;
  assert.deepEqual([task.state, task.error], ["failed", LOST]);
  assert.equal(m.requests.length, 2, "no turn after the loss");
  assert.deepEqual(launcher.destroyed, [launcher.opened[0]!.instance]);
  const lines = linesOf(w, id);
  assert.deepEqual(lines.filter((l) => l.type === "tool_call" && l.name === "shell").length, 2);
  assert.deepEqual(lines.filter((l) => l.type === "workroom_closed").map((l) => [l.why, l.destroyed]), [["lost", true]]);
});

test("hostile output reaches the model escaped, and the record keeps the bytes as base64 with the desk's own hash", BOUNDED, async () => {
  const w = await world();
  agentIn(w, "1");
  const id = taskIn(w, "1");
  const m = model((n) => (n === 0 ? [use("shell", { command: "cat /in/evil" })] : [deliver()]));
  const launcher = fakeLauncher({ run: () => ({ stdout: HOSTILE_BYTES, stderr: HOSTILE_BYTES }) });
  await workerIn(w, m.driver, { launcher }).worker.tick();
  assert.equal(w.store.tasks.get(id)!.state, "delivered");
  const read = results(m.requests).find((r) => r.name === "shell")!.output as { stdout: { bytes: number; text: string }; stderr: { text: string } };
  assert.equal(read.stdout.bytes, HOSTILE_BYTES.length);
  assert.equal(read.stdout.text, shown(HOSTILE_BYTES));
  assert.equal(read.stdout.text, "ok \\u{001B}[2J\\u{001B}]0;owned\\u{0007} \\u{202E}evil\\u{202C} \\u{2066}iso\\u{2069} nul\\u{0000} \\x{FF}\\x{C3} end");
  for (const text of [read.stdout.text, read.stderr.text]) assert.doesNotMatch(text, RAW_CONTROLS);
  const result = linesOf(w, id).find((l) => l.type === "tool_result" && l.name === "shell")!;
  const stdout = (result.output as { stdout: { head: string; sha256: string } }).stdout;
  assert.deepEqual(Buffer.from(stdout.head, "base64"), HOSTILE_BYTES);
  const report = w.store.tasks.get(id)!.report!;
  assert.doesNotMatch(report, RAW_CONTROLS, "the report holds no raw control or direction mark");
});

test("the model is shown all of what its result says: escaping that would run past the loop's limit shows less of each end, stated, and the record keeps how much", BOUNDED, async () => {
  // Control bytes on both streams, each over 32 KiB: escaped whole, the ends would come to some 590,000 characters.
  const controls = Buffer.alloc(40 << 10, 0x01);
  const text = Buffer.alloc(40 << 10, "a");
  for (const [output, ends] of [[controls, 2_048], [text, 16_384]] as const) {
    const w = await world();
    agentIn(w, "1");
    const id = taskIn(w, "1");
    const m = model((n) => (n === 0 ? [use("shell", { command: "cat /in/evil" })] : [deliver()]));
    await workerIn(w, m.driver, { launcher: fakeLauncher({ run: () => ({ stdout: output, stderr: output }) }) }).worker.tick();
    const raw = m.requests.at(-1)!.messages.flatMap((message) => (Array.isArray(message.content) ? message.content : [])).find((b) => b.type === "tool_result") as { content: string };
    assert.ok(raw.content.length <= SHOWN_MAX, `${raw.content.length} characters`);
    assert.doesNotMatch(raw.content, /The runtime cut/);
    const read = JSON.parse(raw.content) as { ends: number; stdout: { bytes: number; text: string } };
    assert.equal(read.ends, ends);
    assert.equal(read.stdout.bytes, output.length);
    assert.equal(read.stdout.text, `${shown(output.subarray(0, ends))}\n[${(output.length - 2 * ends).toLocaleString("en")} bytes left out here, of ${output.length.toLocaleString("en")} in all]\n${shown(output.subarray(-ends))}`);
    const result = linesOf(w, id).find((l) => l.type === "tool_result" && l.name === "shell")!;
    assert.equal(result.output!.ends, ends, "the record keeps how much of each end was shown");
    assert.deepEqual(viewOf(result.output), read, "and the text shown is a function of the record alone");
  }
});

test("boot refuses the shell outside development mode, beside a dstack socket, without a launcher, and with a deadline margin too short for checks", BOUNDED, async () => {
  const base = loadConfig({ ...DEV_PRICES, SA_DEV: "1", SA_SHELL: "1", SA_DATA_DIR: "/dev/null/data", SA_SHELL_DIR: "/dev/null/shell" });
  const release = configWith(base, { dev: false, blocked: [], blockedWallets: [], operators: [privateKeyToAccount(generatePrivateKey()).address], publicUrl: "https://desk.example.test", inviteOnly: false });
  const views = () => ({}) as never;
  const socket = join(mkdtempSync(join(tmpdir(), "sa-dstack-")), "dstack.sock");
  dirs.push(join(socket, ".."));
  writeFileSync(socket, "");
  const nowhere = join(tmpdir(), `no-dstack-${randomUUID()}.sock`);
  const launcher = fakeLauncher().launcher;
  await assert.rejects(boot(release, { views, launcher, dstackSocket: nowhere }), /^Error: SA_SHELL=1 runs only in development mode \(SA_DEV=1\)\.$/);
  await assert.rejects(boot(base, { views, launcher, dstackSocket: socket }), /^Error: SA_SHELL=1 is refused where \/var\/run\/dstack\.sock exists/);
  await assert.rejects(boot(release, { views, launcher, dstackSocket: socket }), /dstack\.sock exists/, "the socket is refused whatever development mode says");
  await assert.rejects(boot(base, { views, dstackSocket: nowhere }), /^Error: SA_SHELL=1 needs a workroom launcher, and this desk has none\.$/);
  // The workroom files live in a folder of their own, never inside the data folder, with room for at least one archive.
  const without = loadConfig({ ...DEV_PRICES, SA_DEV: "1", SA_SHELL: "1", SA_DATA_DIR: "/dev/null/data" });
  await assert.rejects(boot(without, { views, launcher, dstackSocket: nowhere }), /^Error: SA_SHELL=1 needs SA_SHELL_DIR/);
  for (const inside of ["/dev/null/data", "/dev/null/data/shell", "/dev/null/data/../data/x"]) {
    await assert.rejects(boot(loadConfig({ ...DEV_PRICES, SA_DEV: "1", SA_SHELL: "1", SA_DATA_DIR: "/dev/null/data", SA_SHELL_DIR: inside }), { views, launcher, dstackSocket: nowhere }), /^Error: SA_SHELL_DIR is inside SA_DATA_DIR\. Put it outside/, inside);
  }
  await assert.rejects(boot(loadConfig({ ...DEV_PRICES, SA_DEV: "1", SA_SHELL: "1", SA_DATA_DIR: "/dev/null/data", SA_SHELL_DIR: "/dev/null/shell", SA_SHELL_ARCHIVE_MAX: "256", SA_SHELL_ARCHIVE_QUOTA: "255" }), { views, launcher, dstackSocket: nowhere }), /^Error: SA_SHELL_ARCHIVE_QUOTA/);
  // The deadline margin holds a job's report after its checks, and what still runs after the cutoff: a turn and the last pack.
  const margined = (margin: string, archive = "256") => loadConfig({ ...DEV_PRICES, SA_DEV: "1", SA_SHELL: "1", SA_DATA_DIR: "/dev/null/data", SA_SHELL_DIR: "/dev/null/shell", SA_DEADLINE_MARGIN_SECONDS: margin, SA_SHELL_ARCHIVE_MAX: archive });
  await assert.rejects(boot(margined("871"), { views, launcher, dstackSocket: nowhere }), /^Error: SA_DEADLINE_MARGIN_SECONDS is 871; with workrooms it must be above 871: 300 seconds for a job's report and evidence after its checks, and 571 for what still runs after the work's cutoff and before the checks, a model turn in flight and the packing of the delivered files, which may take 286\.$/);
  await assert.rejects(boot(margined("679", "64"), { views, launcher, dstackSocket: nowhere }), /must be above 679/, "a smaller delivery limit, a smaller floor");
  for (const fine of [margined("872"), margined("680", "64")]) await assert.rejects(boot(fine, { views, launcher, dstackSocket: nowhere }), (error: Error) => !/SA_SHELL|SA_DEADLINE_MARGIN/.test(error.message));
  // Development mode, a launcher, a folder of its own and no socket: the shell is allowed, and the boot goes on to what this test cannot open.
  await assert.rejects(boot(base, { views, launcher, dstackSocket: nowhere }), (error: Error) => !/SA_SHELL/.test(error.message));
  const off = loadConfig({ ...DEV_PRICES, SA_DEV: "1", SA_DATA_DIR: "/dev/null/data" });
  await assert.rejects(boot(off, { views, dstackSocket: socket }), (error: Error) => !/SA_SHELL/.test(error.message), "off, nothing is refused");
});

test("a workroom past its time is destroyed and ends as a deadline, and the shell then says the time is over without losing the run", BOUNDED, async () => {
  const launcher = fakeLauncher();
  const rooms = workrooms(launcher.launcher, { retries: [] });
  const room = await rooms.open("task-1", { until: now() + 1, bind: () => {}, limits: {} });
  assert.equal(rooms.live("task-1", room.instance), room);
  const until = Date.now() + 5_000;
  while (rooms.size() > 0 && Date.now() < until) await new Promise((r) => setTimeout(r, 20));
  assert.equal(rooms.live("task-1", room.instance), null);
  assert.deepEqual(await rooms.close("task-1", "delivered"), { instance: room.instance, why: "deadline", destroyed: true, tries: 1 });
  assert.deepEqual(launcher.destroyed, [room.instance]);

  // A run's shell, its workroom living one second: the next command after that is told the time is over, and the run
  // is not lost.
  const lines: { type: string; why?: string }[] = [];
  const lost: string[] = [];
  let bound: string | null = null;
  let sealed = false;
  const end = now() + 1;
  const shell = shellTool({
    task: "task-2",
    settings: shellSettings({ SA_SHELL: "1" }),
    rooms: workrooms(fakeLauncher({ run: () => ({ stdout: "one\n" }) }).launcher, { retries: [] }),
    state: { sealed: () => sealed, seal: () => void (sealed = true), bound: () => bound, bind: (instance) => void (bound = instance) },
    sent: () => 1,
    record: (step) => void lines.push(step),
    until: () => end,
    lose: (why) => void lost.push(why),
  });
  assert.equal(((await shell.run({ command: "echo one", timeout_s: 120 } as never, { id: "a" })) as { exit: number }).exit, 0);
  while (now() <= end) await new Promise((r) => setTimeout(r, 50));
  await assert.rejects(shell.run({ command: "echo two", timeout_s: 120 } as never, { id: "b" }), { code: "workroom_ended" });
  assert.deepEqual(lost, []);
  assert.deepEqual(lines.map((l) => l.type), ["workroom"]);
});

/** Waits for `done`, polling; the test's own timeout fails it if that never comes. */
async function until(done: () => boolean) {
  while (!done()) await new Promise((resolve) => setTimeout(resolve, 10));
}

test("a destroy that hangs or fails never holds up the end of the work: the record says null, the tries go on, and the operator is alerted until one works", BOUNDED, async () => {
  const fake = fakeLauncher();
  let tries = 0;
  let aborted = 0;
  let mode: "hang" | "fail" | "work" = "hang";
  const launcher: Launcher = {
    open: async (task) => ({
      ...(await fake.launcher.open(task)),
      destroy: (signal) => {
        tries++;
        if (mode === "work") return Promise.resolve();
        if (mode === "fail") return Promise.reject(new Error("the daemon is gone"));
        // A runtime that never answers: only the try's time limit ends it.
        return new Promise<void>((_, reject) => signal?.addEventListener("abort", () => (aborted++, reject(new Error("given up")))));
      },
    }),
  };
  const logs: string[] = [];
  // Each wait before a retry ends only when the test lets it, so every count below is exact, however slow the machine.
  const waits: { ms: number; go: () => void }[] = [];
  const wait = (ms: number) => new Promise<void>((go) => waits.push({ ms, go }));
  const next = async (ms: number) => {
    await until(() => waits.length > 0);
    assert.equal(waits.length, 1, "one wait at a time");
    const w = waits.shift()!;
    assert.equal(w.ms, ms);
    w.go();
  };
  const rooms = workrooms(launcher, { retries: [1_000, 5_000, 30_000], destroyMs: 50, wait, log: (text, level) => logs.push(`${level} ${text}`), now: () => 1_800_000_000 });
  const room = await rooms.open("task-9", { until: now() + 3_600, bind: () => {}, limits: {} });
  const started = Date.now();
  assert.deepEqual(await rooms.close("task-9", "delivered"), { instance: room.instance, why: "delivered", destroyed: null, tries: 1 });
  assert.ok(Date.now() - started < 2_000, "the close waited out one try's limit and no more");
  assert.equal(aborted, 1, "the hung try was told to give up");
  mode = "fail";
  for (const [n, ms] of [[1, 1_000], [2, 5_000], [3, 30_000]] as const) {
    assert.equal(tries, n, `try ${n + 1} waits for wait ${n}`);
    assert.deepEqual(rooms.alerts(), [], "no alert while the waits last");
    await next(ms);
  }
  // After the third wait's try fails, the alert is raised and the next wait begins, which nothing lets end yet.
  await until(() => waits.length > 0);
  assert.equal(tries, 4, "the first try and one after each of the three waits");
  assert.deepEqual(rooms.alerts(), [{ kind: "workroom_not_destroyed", key: `workroom:${room.instance}`, detail: `The workroom ${room.instance} of task task-9 could not be destroyed (the daemon is gone). The desk keeps trying; remove it by hand if this stays.`, since: 1_800_000_000 }]);
  assert.ok(logs.includes(`error workroom ${room.instance}: not destroyed after 4 tries; trying on in the background`));
  mode = "work";
  await next(30_000);
  await until(() => rooms.alerts().length === 0);
  assert.equal(tries, 5, "the try after the last wait is the one that worked");
  assert.ok(logs.includes(`info workroom ${room.instance}: destroyed after 5 tries`), "the try that worked clears the alert");
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual([tries, waits.length], [5, 0], "nothing is tried or waited for after the one that worked");
});

test("a launcher whose destroy ignores its signal gets one destroy in flight, never a new hung one each retry, and the tries stop at their bound", BOUNDED, async () => {
  const fake = fakeLauncher();
  let calls = 0;
  const launcher: Launcher = { open: async (task) => ({ ...(await fake.launcher.open(task)), destroy: () => (calls++, new Promise<void>(() => {})) }) };
  const logs: string[] = [];
  const rooms = workrooms(launcher, { retries: [5, 5], tries: 5, destroyMs: 20, log: (text, level) => logs.push(`${level} ${text}`), now: () => 1_800_000_000 });
  const room = await rooms.open("task-7", { until: now() + 3_600, bind: () => {}, limits: {} });
  assert.deepEqual(await rooms.close("task-7", "delivered"), { instance: room.instance, why: "delivered", destroyed: null, tries: 1 });
  await until(() => logs.some((l) => l.includes("the desk stopped trying")));
  assert.equal(calls, 1, "every later try waited on the one destroy still running");
  assert.ok(logs.some((l) => l === `error workroom ${room.instance}: not destroyed after 5 tries; the desk stopped trying`));
  assert.match(rooms.alerts()[0]!.detail, /The desk stopped after 5 tries: remove it by hand, or restart the desk, whose boot cleanup removes it\.$/);
});

test("a launcher that does not start a workroom in time fails the open, and one that starts after all is destroyed at once", BOUNDED, async () => {
  const fake = fakeLauncher();
  let started!: () => void;
  const late = new Promise<void>((resolve) => (started = resolve));
  let signal: AbortSignal | undefined;
  const launcher: Launcher = {
    open: async (task, s) => {
      signal = s;
      await late;
      return fake.launcher.open(task);
    },
  };
  const rooms = workrooms(launcher, { openMs: 50 });
  await assert.rejects(rooms.open("task-3", { until: now() + 3_600, bind: () => assert.fail("nothing to bind"), limits: {} }), (error: Error) => error instanceof WorkroomLost && /did not start within 0.05 s/.test(error.message));
  assert.equal(signal?.aborted, true, "the launcher was told to give up");
  started();
  await until(() => fake.destroyed.length === 1);
  assert.deepEqual(fake.destroyed, [fake.opened[0]!.instance]);
  assert.equal(rooms.size(), 0);
});

test("a workroom still starting does not keep a stopping process alive for the start's bound", BOUNDED, async () => {
  // A process whose only work left is a launcher that never answers: it ends at once, not when the 30 s bound passes.
  const code = `import { workrooms } from ${JSON.stringify(join(import.meta.dirname, "..", "src", "workroom", "launcher.ts"))};
workrooms({ open: () => new Promise(() => {}) }).open("task-1", { until: Math.floor(Date.now() / 1000) + 3600, bind: () => {}, limits: {} }).catch(() => {});`;
  const started = Date.now();
  const child = spawn(process.execPath, ["--disable-warning=ExperimentalWarning", "--input-type=module", "-e", code], { stdio: "ignore" });
  const [exit] = (await once(child, "exit")) as [number];
  assert.equal(exit, 0);
  assert.ok(Date.now() - started < 10_000, `it ended after ${Date.now() - started} ms`);
});

test("with the container runtime hung on destroy, a run still delivers and a failed one still fails, each recording destroyed as null", BOUNDED, async () => {
  for (const outcome of ["delivered", "failed"] as const) {
    const w = await world();
    agentIn(w, "1");
    const id = taskIn(w, "1");
    const m = model((n) => (n === 0 ? [use("shell", { command: "wc -l /in/rows.csv" })] : outcome === "delivered" ? [deliver()] : [{ type: "text", text: "I stop here.", citations: null }]));
    const launcher = fakeLauncher({ run: () => ({ stdout: "3 /in/rows.csv\n" }), destroy: () => new Promise<void>(() => {}) });
    await workerIn(w, m.driver, { launcher, rooms: { destroyMs: 50, retries: [] } }).worker.tick();
    assert.equal(w.store.tasks.get(id)!.state, outcome);
    const closed = linesOf(w, id).filter((l) => l.type === "workroom_closed");
    assert.deepEqual(closed.map((l) => [l.why, l.destroyed]), [[outcome, null]], outcome);
  }
});

// A workroom hire's files and a job's acceptance checks, on the worker's side.

const ROWS = Buffer.from("id,amount\n1,10\n2,x\n3,30\n");
const NOTES = Buffer.from("Column amount is in cents.\n");
const TAR = Buffer.concat([Buffer.from("rows.txt\0"), Buffer.alloc(1015, 7)]);
const sha256 = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
const listed = (name: string, bytes: Buffer) => ({ name, size: bytes.length, sha256: sha256(bytes) });
const JOB_CHAIN = { get: async () => ({ state: "in_progress" }), deliver: async () => ({ tx: { hash: "0x" } }), evidence: async () => ({ tx: { hash: "0x" } }) };
const CHECKS = [
  { command: "python3 /in/checks/rows.py /work/out/rows.txt", timeoutSeconds: 60 },
  { command: "test -s /work/out/summary.txt", timeoutSeconds: 60 },
  { command: "python3 /in/checks/slow.py", timeoutSeconds: 2 },
];

/**
 * A workroom job whose private terms list `inputs`, held in the input pool, and `checks`. With `tamper`, the private
 * part the desk stores is not the one whose hash the signed terms carry.
 */
function jobIn(w: World, files: WorkroomFiles, { inputs = [] as [string, Buffer][], checks = CHECKS, tamper = false, deadline = undefined as number | undefined } = {}) {
  const id = taskIn(w, "1", { product: "job", jobId: "77" });
  const row = w.store.quotes.get(w.store.tasks.get(id)!.quote_id)!;
  const part: PrivateTerms = { format: "shipped-agents/terms-private/v1", salt: `0x${"ab".repeat(32)}`, title: "Workroom test", brief: "Count the rows in the client's files and list the malformed ones.", docsUrl: null, uploads: [], ...(inputs.length ? { inputs: inputs.map(([name, bytes]) => listed(name, bytes)) } : {}), ...(checks.length ? { checks, evidence: EVIDENCE } : {}) };
  const stored = tamper ? { ...part, checks: [{ command: "true", timeoutSeconds: 1 }] } : part;
  w.store.db.prepare("update quotes set terms = ?, private = ? where id = ?").run(JSON.stringify({ ...JSON.parse(row.terms), private: privateHash(part), ...(deadline ? { deadline } : {}) }), canonical(stored), row.id);
  for (const [at, [, bytes]] of inputs.entries()) {
    const writer = files.inputs.writer(row.id, at, bytes.length);
    writer.write(bytes);
    writer.finish();
  }
  return { id, quote: row.id, termsHash: row.terms_hash };
}

/** What the agent ran in a build workroom, and what the checks get, as the fake supervisor answers. */
function checkRunner() {
  return fakeLauncher({
    pack: () => ({ bytes: TAR, entries: 2 }),
    run: (command, kind): Command => {
      if (kind === "build") return { stdout: "4 /in/rows.csv\n" };
      if (command === CHECKS[0]!.command) return { stdout: "3 rows, 1 malformed\n" };
      if (command === CHECKS[1]!.command) return { exit: 1, stderr: "missing\n" };
      return { timedOut: true };
    },
  });
}

test("a workroom job: its files reach /in, the prompt names them by name and size alone, and the checks run in a fresh workroom on the delivered files", BOUNDED, async () => {
  const w = await world();
  agentIn(w, "1", JOB_CHAIN);
  const launcher = checkRunner();
  const m = model((n) => (n === 0 ? [use("shell", { command: "wc -l /in/rows.csv" })] : [deliver()]));
  const { worker, files } = workerIn(w, m.driver, { launcher });
  const { id, quote, termsHash } = jobIn(w, files!, { inputs: [["rows.csv", ROWS], ["notes.txt", NOTES]] });
  await worker.tick();
  assert.equal(w.store.tasks.get(id)!.state, "delivered");

  // The prompt names each file by name and size, and holds no hash and no check.
  const prompt = JSON.stringify(m.requests[0]);
  assert.match(prompt, /The client's files are in your workroom's \/in, read-only: rows\.csv \(24 bytes\), notes\.txt \(27 bytes\)\./);
  assert.match(prompt, /They are in \/in\/checks in your workroom\./);
  for (const request of m.requests) {
    const text = JSON.stringify(request);
    for (const hash of [sha256(ROWS), sha256(NOTES)]) assert.ok(!text.includes(hash), "no file's hash reaches the model");
    for (const c of CHECKS) assert.ok(!text.includes(c.command), "no check reaches the model unless it reads one");
  }

  // The build workroom gets the files, then the checks; the acceptance one is fresh and gets the files and the archive.
  const [build, acceptance] = launcher.opened;
  assert.deepEqual(launcher.opened.map((o) => o.kind), ["build", "acceptance"]);
  assert.notEqual(build!.instance, acceptance!.instance);
  assert.deepEqual(build!.supervisor.seen.puts.map((p) => p.name), ["rows.csv", "notes.txt", "checks/1", "checks/2", "checks/3"]);
  assert.deepEqual(build!.supervisor.seen.puts.slice(2).map((p) => p.bytes.toString("utf8")), CHECKS.map((c) => c.command));
  assert.deepEqual(acceptance!.supervisor.seen.puts.map((p) => [p.name, p.bytes]), [["rows.csv", ROWS], ["notes.txt", NOTES]]);
  assert.deepEqual(acceptance!.supervisor.seen.unpacked, [TAR], "the delivered files, exactly as archived");
  assert.deepEqual(acceptance!.supervisor.seen.commands, CHECKS.map((c) => c.command), "the checks alone, in order: none of the agent's commands");

  // The record: the archive, then the checks with pass and fail, a check past its time a fail.
  const lines = openTranscript(join(w.dir, "transcripts", `${id}.jsonl`)).lines();
  const archive = lines.find((l) => l.type === "archive")!;
  assert.deepEqual(archive.type === "archive" && [archive.instance, archive.size, archive.sha256, archive.entries], [build!.instance, TAR.length, sha256(TAR), 2]);
  const checks = lines.find((l) => l.type === "checks")!;
  assert.ok(checks.type === "checks");
  assert.equal(checks.termsHash, termsHash);
  assert.equal(checks.instance, acceptance!.instance);
  assert.deepEqual(checks.results.map((r) => [r.position, r.result, r.exit, r.timedOut]), [[1, "passed", 0, false], [2, "failed", 1, false], [3, "failed", null, true]]);
  assert.equal(checks.why, undefined);
  assert.deepEqual(lines.filter((l) => l.type === "workroom").map((l) => l.type === "workroom" && [l.instance, l.role ?? "build"]), [[build!.instance, "build"], [acceptance!.instance, "checks"]]);

  // The report says what the record shows, beside the line on what the workroom reported, and what the checks decide.
  const report = JSON.parse(w.store.tasks.get(id)!.report!) as { deliverable: Deliverable; salt: Hash };
  assert.deepEqual(report.deliverable.workroom, {
    record: "The record shows every command the desk ran and what it printed during this run; rerunning may differ, and the work is checked by your own tests on the delivered files.",
    reported: "Exit codes, signals and timings in the record are as the workroom reported them.",
    files: { size: TAR.length, sha256: sha256(TAR), entries: 2, skipped: 0 },
    filesNote: null,
    checks: { evidence: "The acceptance checks are evidence for the reviewer. The reviewer's ruling decides the payment.", results: [{ position: 1, result: "passed" }, { position: 2, result: "failed" }, { position: 3, result: "failed" }], note: null },
  });

  // The archive stays for the report; the client's files and the room the work held go with the work.
  assert.equal(files!.archives.has(id), true);
  assert.equal(files!.archives.held(id), false);
  assert.equal(files!.inputs.quotes().includes(quote), false);
});

test("step one shows a workroom job's counts and salted hashes alone, which the parties can match and nobody can guess", BOUNDED, async () => {
  const w = await world();
  agentIn(w, "1", JOB_CHAIN);
  const m = model((n) => (n === 0 ? [use("shell", { command: "wc -l /in/rows.csv" })] : [deliver()]));
  const { worker, files } = workerIn(w, m.driver, { launcher: checkRunner() });
  const { id } = jobIn(w, files!, { inputs: [["rows.csv", ROWS]] });
  await worker.tick();
  const served = w.store.tasks.get(id)!.report!;
  const report = JSON.parse(served) as { salt: Hash; transcript: { type: string; results?: CheckRecord[] }[] };
  const step = deliveryOf(served, null);
  const salted = (bytes: Hex) => keccak256(concat([report.salt, bytes]));
  const ran = report.transcript.find((l) => l.type === "checks")!.results!;
  assert.deepEqual(step.workroom, {
    commands: 1,
    workrooms: 2,
    archive: salted(`0x${sha256(TAR)}`),
    checks: ran.map((r) => ({ position: r.position, result: r.result, command: salted(stringToHex(r.command)), output: salted(`0x${r.stdout!.sha256}${r.stderr!.sha256}`) })),
  });
  for (const c of step.workroom!.checks) {
    const command = CHECKS[c.position - 1]!.command;
    assert.notEqual(c.command, keccak256(stringToHex(command)), "unsalted, a short command could be confirmed by a guess");
    assert.notEqual(c.command.slice(2), sha256(Buffer.from(command)));
  }
  const text = JSON.stringify(step);
  for (const c of CHECKS) assert.ok(!text.includes(c.command), "no check command in step one");
  assert.ok(!text.includes("rows.csv") && !text.includes(sha256(ROWS)), "nor a file's name or hash");
  assert.deepEqual(Object.keys(step.workroom!).sort(), ["archive", "checks", "commands", "workrooms"]);
  assert.deepEqual(checkDelivery(canonical(step), served, DELIVERY_V1), []);
  const altered = JSON.parse(served) as { transcript: { type: string; results?: CheckRecord[] }[] };
  altered.transcript.find((l) => l.type === "checks")!.results![1]!.result = "passed";
  assert.ok(checkDelivery(canonical(step), JSON.stringify(altered), DELIVERY_V1).some((p) => /workroom, files and checks/.test(p)), "a report whose checks differ from step one's fails the match");

  const row = w.store.tasks.get(id)!;
  const expected = { task: { id, product: row.product, agentId: row.agent_id, client: row.client, jobId: row.job_id, engagementId: row.engagement_id } };
  const workroomCheck = (raw: string) => offlineChecks(raw, envelopeOf(served), expected).checks.find((c) => c.name === "workroom")!;
  assert.equal(workroomCheck(served).ok, true, workroomCheck(served).detail);
  const claimed = JSON.parse(served) as { deliverable: Deliverable };
  claimed.deliverable.workroom!.files!.sha256 = "0".repeat(64);
  claimed.deliverable.workroom!.checks!.results[0]!.result = claimed.deliverable.workroom!.checks!.results[0]!.result === "passed" ? "failed" : "passed";
  assert.match(workroomCheck(JSON.stringify(claimed)).detail, /differs from the record in the delivered files, the acceptance checks\.$/);
  // The other way: checks the record ran that the deliverable leaves out, and the sentences it must give word for word.
  const dropped = JSON.parse(served) as { deliverable: Deliverable };
  delete dropped.deliverable.workroom!.checks;
  assert.match(workroomCheck(JSON.stringify(dropped)).detail, /differs from the record in the acceptance checks\.$/);
  const shorter = JSON.parse(served) as { deliverable: Deliverable };
  shorter.deliverable.workroom!.checks!.results.pop();
  assert.match(workroomCheck(JSON.stringify(shorter)).detail, /in the acceptance checks\.$/);
  const worded = JSON.parse(served) as { deliverable: Deliverable };
  worded.deliverable.workroom!.record = "The record shows what the agent did.";
  worded.deliverable.workroom!.checks!.evidence = "The checks decide the payment.";
  assert.match(workroomCheck(JSON.stringify(worded)).detail, /in the record's sentences, the sentence on what the checks decide\.$/);
});

test("a stored private part that does not hash to the signed terms runs no check, and the report says the checks were not run", BOUNDED, async () => {
  const w = await world();
  agentIn(w, "1", JOB_CHAIN);
  const launcher = checkRunner();
  const m = model((n) => (n === 0 ? [use("shell", { command: "wc -l /in/rows.csv" })] : [deliver()]));
  const { worker, files } = workerIn(w, m.driver, { launcher });
  const { id } = jobIn(w, files!, { inputs: [["rows.csv", ROWS]], tamper: true });
  await worker.tick();
  assert.equal(w.store.tasks.get(id)!.state, "delivered");
  assert.deepEqual(launcher.opened.map((o) => o.kind), ["build"], "no acceptance workroom");
  assert.deepEqual(launcher.opened[0]!.supervisor.seen.puts.map((p) => p.name), ["rows.csv"], "and no check in /in/checks");
  const why = "The checks the desk holds do not match the terms you signed, so none was run.";
  const deliverable = (JSON.parse(w.store.tasks.get(id)!.report!) as { deliverable: Deliverable }).deliverable;
  assert.deepEqual(deliverable.workroom!.checks, { evidence: EVIDENCE, results: [], note: `The acceptance checks could not be run (neither passed nor failed). ${why}` }, "nothing of checks the client did not sign is named");
});

test("a job's checks come off the run's cutoff: their timeouts, a minute to open their workroom, and a second a MiB for its files", BOUNDED, async () => {
  const w = await world();
  agentIn(w, "1", JOB_CHAIN);
  const m = model((n) => (n === 0 ? [use("shell", { command: "ls /in" })] : [deliver()]));
  const { worker, files } = workerIn(w, m.driver, { launcher: checkRunner() });
  const deadline = Math.floor(Date.now() / 1000) + 3_600;
  jobIn(w, files!, { inputs: [["rows.csv", ROWS]], deadline });
  await worker.tick();
  const cutoff = /This run is cut off at (\S+?);/.exec(JSON.stringify(m.requests[0]))?.[1];
  // 900 seconds of margin; 122 of check timeouts, 60 to open, 1 for a 24-byte file and 256 for the largest delivery.
  assert.equal(Date.parse(cutoff!) / 1000, deadline - 900 - (122 + 60 + 1 + 256));
});

/**
 * A workroom job run to its delivery on a clock the test moves: at the delivery the job's deadline becomes `due`
 * seconds after the clock, and `launcher` answers the checks. Returns the record's checks line and the report's.
 */
async function checkedAt(due: number, launcher: ReturnType<typeof fakeLauncher>, clock: { skew: number }) {
  const w = await world();
  agentIn(w, "1", JOB_CHAIN);
  const at = () => Math.floor(Date.now() / 1000) + clock.skew;
  let job: ReturnType<typeof jobIn> | null = null;
  const m = model((n) => {
    if (n === 0) return [use("shell", { command: "wc -l /in/rows.csv" })];
    const row = w.store.quotes.get(job!.quote)!;
    w.store.db.prepare("update quotes set terms = ? where id = ?").run(JSON.stringify({ ...JSON.parse(row.terms), deadline: at() + due }), row.id);
    return [deliver()];
  });
  const { worker, files } = workerIn(w, m.driver, { launcher, clock: at });
  job = jobIn(w, files!, { inputs: [["rows.csv", ROWS]] });
  await worker.tick();
  assert.equal(w.store.tasks.get(job.id)!.state, "delivered");
  const line = openTranscript(join(w.dir, "transcripts", `${job.id}.jsonl`)).lines().findLast((l) => l.type === "checks")!;
  assert.ok(line.type === "checks");
  const served = w.store.tasks.get(job.id)!.report!;
  const deliverable = (JSON.parse(served) as { deliverable: Deliverable }).deliverable;
  return { line, checks: deliverable.workroom!.checks!, launcher, served, workroom: deliverable.workroom! };
}

test("checks that cannot open, fill and unpack their workroom before the deadline's reserve are not run, and no workroom opens for them", BOUNDED, async () => {
  // 61 seconds before the reserve: opening takes a minute, then a second a MiB for the files and a second for the delivery.
  const { line, checks, launcher } = await checkedAt(CHECKS_RESERVE + 61, checkRunner(), { skew: 0 });
  assert.deepEqual(launcher.opened.map((o) => o.kind), ["build"]);
  assert.deepEqual(line.results.map((r) => r.result), ["not_run", "not_run", "not_run"]);
  assert.equal(checks.note, "The acceptance checks could not be run (neither passed nor failed). The job's deadline came before the checks could start.");
});

test("a fill or unpack still going at the deadline's reserve is given up, and the checks are not run", BOUNDED, async () => {
  const clock = { skew: 0 };
  const launcher = fakeLauncher({ pack: () => ({ bytes: TAR, entries: 2 }), unpack: () => ((clock.skew += 3_600), { hang: true }), run: () => ({}) });
  const { line, checks } = await checkedAt(CHECKS_RESERVE + 600, launcher, clock);
  assert.deepEqual(launcher.opened.map((o) => o.kind), ["build", "acceptance"]);
  assert.deepEqual(launcher.opened[1]!.supervisor.seen.commands, [], "no check started");
  assert.deepEqual(line.results.map((r) => r.result), ["not_run", "not_run", "not_run"]);
  assert.equal(line.why, "The job's deadline came before the checks could start.");
  assert.deepEqual(launcher.destroyed, launcher.opened.map((o) => o.instance), "and its workroom is gone");
  assert.match(checks.note!, /^The acceptance checks could not be run/);
});

test("the deadline's reserve stops the checks: one it cut short and those after it are not run, with what it printed kept", BOUNDED, async () => {
  const clock = { skew: 0 };
  const launcher = fakeLauncher({
    pack: () => ({ bytes: TAR, entries: 2 }),
    run: (command, kind) => {
      if (kind === "build") return {};
      // The first takes 50 of the 100 seconds left, so the second's 60 would run past the reserve: the desk cuts it at 50.
      if (command === CHECKS[0]!.command) return (clock.skew += 50), { stdout: "3 rows\n" };
      clock.skew += 50;
      return { stdout: "half done\n", timedOut: true };
    },
  });
  const { line, checks } = await checkedAt(CHECKS_RESERVE + 100, launcher, clock);
  assert.deepEqual(line.results.map((r) => r.result), ["passed", "not_run", "not_run"]);
  assert.deepEqual(launcher.opened[1]!.supervisor.seen.commands, [CHECKS[0]!.command, CHECKS[1]!.command], "the third never starts");
  assert.ok(line.results[1]!.timedOut && line.results[1]!.stdout, "the cut check's output stays in the record");
  assert.equal(checks.note, "Some acceptance checks could not be run (neither passed nor failed). The job's deadline came before every check could finish.");
  assert.deepEqual(checks.results, [{ position: 1, result: "passed" }, { position: 2, result: "not_run" }, { position: 3, result: "not_run" }]);
});

test("an acceptance workroom that does not start leaves every check not run, and the delivery stands", BOUNDED, async () => {
  let opens = 0;
  const launcher = fakeLauncher({ pack: () => ({ bytes: TAR, entries: 2 }), fail: () => (opens++ === 0 ? null : new Error("no room")) });
  const { line, checks } = await checkedAt(86_400, launcher, { skew: 0 });
  assert.deepEqual(launcher.opened.map((o) => o.kind), ["build"]);
  assert.equal(line.instance, null);
  assert.deepEqual(line.results.map((r) => r.result), ["not_run", "not_run", "not_run"]);
  assert.equal(checks.note, "The acceptance checks could not be run (neither passed nor failed). The workroom for the checks could not be started.");
});

test("a workroom that stops while a check runs records that check as stopped, neither passed nor not run, and those after it as not run", BOUNDED, async () => {
  const launcher = fakeLauncher({
    pack: () => ({ bytes: TAR, entries: 2 }),
    run: (command, kind) => (kind === "build" || command === CHECKS[0]!.command ? {} : { die: true }),
  });
  const { line, checks, served, workroom } = await checkedAt(86_400, launcher, { skew: 0 });
  assert.deepEqual(line.results.map((r) => r.result), ["passed", "stopped", "not_run"]);
  assert.deepEqual(deliveryOf(served, null).workroom!.checks.map((c) => c.result), ["passed", "stopped", "not_run"], "step one shows it as stopped");
  const printed: string[] = [];
  printWorkroom({ out: (text) => void printed.push(text) }, workroom, "t");
  assert.match(printed.join("\n"), /^ +1 +passed\n +2 +stopped \(its workroom stopped while it ran\)\n +3 +not run$/m, "and so does the CLI");
  assert.equal(line.why, stoppedWhile(2, true));
  assert.equal(line.why, "The workroom stopped while check 2 ran. Check 2 is recorded as stopped, which is neither a pass nor a fail, and the checks after it were not run.");
  assert.deepEqual(checks.results, [{ position: 1, result: "passed" }, { position: 2, result: "stopped" }, { position: 3, result: "not_run" }]);
  assert.equal(checks.note, line.why);
});

test("a workroom hire waits for a free slot and for room for its delivery, each taken before its workroom opens", BOUNDED, async () => {
  for (const wait of ["slot", "room"] as const) {
    const w = await world();
    agentIn(w, "1");
    agentIn(w, "2");
    const first = taskIn(w, "1");
    const second = taskIn(w, "2");
    const launcher = fakeLauncher(wait === "slot" ? { slots: 1 } : {});
    const env: Record<string, string> = wait === "room" ? { SA_SHELL_ARCHIVE_MAX: "1", SA_SHELL_ARCHIVE_QUOTA: "2" } : {};
    const m = model((n) => (n === 0 ? [use("shell", { command: "ls /in" })] : [deliver()]));
    const { worker, files } = workerIn(w, m.driver, { launcher, env });
    const heldAtOpen: boolean[] = [];
    const open = launcher.launcher.open;
    launcher.launcher.open = (task, signal, options) => (heldAtOpen.push(files!.archives.held(task)), open(task, signal, options));
    await worker.tick();
    const states = [first, second].map((id) => w.store.tasks.get(id)!.state);
    assert.equal(states.filter((s) => s === "delivered").length, 1, `${wait}: one delivered`);
    const waiting = states[0] === "working" ? first : second;
    assert.equal(launcher.opened.length, 1, `${wait}: the other's workroom never opened`);
    assert.deepEqual(linesOf(w, waiting), [], `${wait}: the other never started`);
    await worker.tick();
    assert.deepEqual([first, second].map((id) => w.store.tasks.get(id)!.state), ["delivered", "delivered"], `${wait}: it starts once the first is done`);
    assert.deepEqual(heldAtOpen, [true, true], `${wait}: the room for a delivery is taken before the workroom opens`);
  }
});
