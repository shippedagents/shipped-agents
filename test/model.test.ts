import { after, test } from "node:test";
import assert from "node:assert/strict";
import fs, { appendFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import Anthropic from "@anthropic-ai/sdk";
import type { BetaMessage, BetaMessageParam, MessageCreateParamsBase } from "@anthropic-ai/sdk/resources/beta/messages/messages";
import { z } from "zod";
import { createHash } from "node:crypto";
import { agentPreflight, busyWait, clientKeyApi, inputBound, keyedMessages, loopDriver, METER_NOTE, READ_KEPT, scriptedDriver, startInput, workNanos, type MessagesApi, type Run, type RunLimits } from "../src/model.ts";
import { ClientKeyError, ClientKeyWait } from "../src/modelkeys.ts";
import { verifyLines } from "../src/lines.ts";
import { boundedUsageOf, FRAMING, leastBudget, MIN_OUTPUT, past, promptBytes, requestBound, SEARCH_NANOS, textBytes, Unmetered, usageOf, workingNanos, worstUsage, type TurnUsage } from "../src/prices.ts";
import { openUsage, type RunState } from "../src/runs.ts";
import { redactor } from "../src/secrets.ts";
import type { Connector } from "../src/skills/connectors.ts";
import type { ToolSpec } from "../src/tools.ts";
import { transcript, type Transcript } from "../src/transcript.ts";
import { syncedPaths } from "./synced.ts";

const dirs: string[] = [];
after(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));
const temp = () => {
  const dir = mkdtempSync(join(tmpdir(), "sa-model-"));
  dirs.push(dir);
  return dir;
};

type Reply = Partial<BetaMessage> & { content: unknown[] };
const settings = { model: "claude-opus-5-5", effort: "high" as const, maxTokens: 64_000, compactAt: 150_000 };
const usage = (input = 100, output = 50) => ({ input_tokens: input, output_tokens: output, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, cache_creation: null, server_tool_use: null, iterations: null }) as BetaMessage["usage"];
const message = (reply: Reply): BetaMessage => ({ id: "msg", type: "message", role: "assistant", model: "claude-opus-5-5", stop_reason: "end_turn", stop_sequence: null, stop_details: null, container: null, context_management: null, diagnostics: null, usage: usage(), ...reply }) as unknown as BetaMessage;
const use = (id: string, name: string, input: unknown = {}) => ({ type: "tool_use", id, name, input }) as never;
const text = (t: string) => ({ type: "text", text: t, citations: null }) as never;

/** A stand-in for the Messages API: answers each request with the next reply, and keeps every request. */
function stub(replies: (Reply | ((params: MessageCreateParamsBase, signal?: AbortSignal) => Promise<BetaMessage> | BetaMessage))[]) {
  const requests: MessageCreateParamsBase[] = [];
  const api: MessagesApi = {
    stream(params, options) {
      requests.push(structuredClone(params));
      const next = replies.shift();
      return {
        finalMessage: async () => {
          if (!next) throw new Error("stub: no reply left");
          return typeof next === "function" ? next(params, options?.signal) : message(next);
        },
      };
    },
  };
  return { api, requests };
}

function memory(initial: RunState | null = null) {
  let state = initial ? structuredClone(initial) : null;
  return { load: () => (state ? structuredClone(state) : null), save: (next: RunState) => void (state = structuredClone(next)), peek: () => state };
}

function tools() {
  const ran: string[] = [];
  const recovered: string[] = [];
  let delivered = false;
  const specs: ToolSpec[] = [
    { name: "notes_write", description: "Write a note.", input: z.object({ name: z.string(), text: z.string() }), run: async (input) => (ran.push(`notes_write:${(input as { name: string }).name}`), { saved: true }) },
    { name: "pay", description: "Pay.", input: z.object({ amount: z.string() }), run: async () => (ran.push("pay"), { paid: true }), recover: async (_input, call) => (recovered.push(call.id), { interrupted: true, paid: "settled" }) },
    { name: "fails", description: "Always fails.", input: z.object({}), run: async () => Promise.reject(Object.assign(new Error("Nope, try another way."), { code: "refused" })) },
    { name: "http_request", description: "HTTP.", input: z.object({ url: z.string(), method: z.enum(["GET", "POST"]).default("GET") }), run: async () => ({ status: 200 }) },
    { name: "deliver", description: "Deliver.", input: z.object({ summary: z.string() }), run: async () => (ran.push("deliver"), (delivered = true), { delivered: true }) },
  ];
  return { specs, ran, recovered, delivered: () => delivered };
}

function setup(replies: Parameters<typeof stub>[0], extra: { limits?: RunLimits; checkpoint?: ReturnType<typeof memory>; now?: () => number; signal?: AbortSignal; research?: boolean; tx?: Transcript; key?: string } = {}) {
  const { api: plain, requests } = stub(replies);
  const api = extra.key ? keyedMessages(() => extra.key!, () => plain) : plain;
  const t = tools();
  const tx = extra.tx ?? transcript(join(temp(), "t.jsonl"));
  const checkpoint = extra.checkpoint ?? memory();
  const turns: number[] = [];
  const go = (over: Partial<Run> = {}) => loopDriver(api, settings).run({ system: "RULES", prompt: "Do the work.", tools: t.specs, transcript: tx, research: extra.research ?? false, checkpoint, limits: extra.limits, signal: extra.signal, now: extra.now, delivered: t.delivered, onTurn: (turn) => turns.push(turn), ...over });
  return { go, requests, ...t, tx, checkpoint, turns, api };
}

const systemTexts = (params: MessageCreateParamsBase) => params.messages.filter((m) => m.role === "system").map((m) => String(m.content));
const limits = (over: Partial<RunLimits> = {}): RunLimits => ({ turns: 40, inputTokens: 1_000_000, outputTokens: 100_000, startedAt: 1_000, cutoff: 10_000, wrapUpAt: 8_200, deadline: null, ...over });

/** A model budget of `cap` drawn from `room`'s counts. */
const allowanceAt = (room: ReturnType<typeof allowance>, cap: number) => {
  room.set(cap);
  return room.budget;
};

function allowance(cap = 8_000_000_000) {
  let spent = 0;
  let held = 0;
  return {
    set: (to: number) => void (cap = to),
    spent: () => spent,
    budget: {
      remaining: () => cap - spent - held,
      reserve(cost: number) {
        if (cost > cap - spent - held) return null;
        held += cost;
        let open = true;
        const free = () => {
          assert.ok(open, "a hold is settled or released once");
          open = false;
          held -= cost;
        };
        return Object.assign(() => free(), { release: free });
      },
    },
    record: (_turn: number, _message: BetaMessage, used: TurnUsage) => { spent += used.costNanos; },
    held: () => held,
  };
}

test("a bounded six-turn task keeps local HTTP, reconciles each call and disables provider-side work", async () => {
  const calls: Reply[] = Array.from({ length: 5 }, (_, i) => ({ content: [use(`h${i}`, "http_request", { url: "https://example.com" })], usage: usage(5_000, 1_000), stop_reason: "tool_use" }));
  calls.push({ content: [use("done", "deliver", { summary: "Done." })], usage: usage(5_000, 1_000), stop_reason: "tool_use" });
  const room = allowance();
  const run = setup(calls, { limits: limits({ budget: room.budget }), now: () => 2_000, research: true });
  const stream = run.api.stream;
  run.api.stream = (params, options) => {
    assert.equal(options?.maxRetries, 0);
    assert.ok(room.held() > 0, "the request is held before the API receives it");
    return stream(params, options);
  };
  assert.equal((await run.go({ onTurn: room.record })).stop, "delivered");
  assert.equal(run.requests.length, 6);
  assert.equal(room.held(), 0);
  assert.equal(room.budget.remaining(), 8_000_000_000 - 6 * 40_000_000, "six turns of 5,000 tokens read and 1,000 written");
  for (const request of run.requests) {
    assert.equal(request.fallbacks, undefined);
    assert.equal(request.service_tier, "standard_only");
    assert.equal(request.inference_geo, "global");
    assert.equal(request.context_management, undefined);
    assert.equal(request.mcp_servers, undefined);
    assert.deepEqual(request.betas, ["thinking-binding-controls-2026-08-01"]);
    assert.ok(request.tools?.some((tool) => "name" in tool && tool.name === "http_request"));
    assert.ok(request.tools?.every((tool) => !("type" in tool)));
  }
});

/** The hold of a run's first request at `output` tokens, from the request as sent with room to spare. */
const firstHold = (sent: MessageCreateParamsBase, output: number) => requestBound(settings.model, { ...sent, max_tokens: output }, promptBytes(sent) + FRAMING).holdNanos;

test("a bounded request is held at its real size, shrinks its output to fit, and stops before one that does not fit", async () => {
  const reply = (): Reply => ({ content: [use("h", "http_request", { url: "https://example.com" })], usage: usage(1_000, 1_000), stop_reason: "tool_use" });
  // With room to spare the first request asks for its full output, and is held at what it reads and that output.
  const ample = allowance();
  const probe = setup([reply()], { limits: limits({ budget: ample.budget }), now: () => 2_000 });
  const stream = probe.api.stream;
  const held: number[] = [];
  probe.api.stream = (params, options) => (held.push(ample.held()), stream(params, options));
  await probe.go({ onTurn: ample.record });
  const sent = probe.requests[0]!;
  assert.equal(sent.max_tokens, 64_000);
  assert.equal(held[0], firstHold(sent, 64_000));
  assert.ok(held[0]! < 1_400_000_000, "about 1.33 USD: 64,000 tokens written at 20 USD a million and the request read at 5, never a whole context window");
  // Room for the smallest output only: the request asks for that, and the next does not fit.
  const least = firstHold(sent, MIN_OUTPUT);
  const tight = allowance(least);
  const run = setup([reply()], { limits: limits({ budget: tight.budget }), now: () => 2_000 });
  assert.equal((await run.go({ onTurn: tight.record })).stop, "allowance");
  assert.equal(run.requests.length, 1);
  assert.equal(run.requests[0]!.max_tokens, MIN_OUTPUT);
  assert.ok(tight.budget.remaining() > 0, "the refusal never claims the allowance was fully spent");
  // 10,000 tokens more room is 10,000 tokens more output; one nanodollar less, and no request is sent.
  const more = setup([reply()], { limits: limits({ budget: allowance(least + 10_000 * 20_000).budget }), now: () => 2_000 });
  await more.go();
  assert.equal(more.requests[0]!.max_tokens, MIN_OUTPUT + 10_000);
  const none = setup([reply()], { limits: limits({ budget: allowance(least - 1).budget }), now: () => 2_000 });
  assert.equal((await none.go()).stop, "allowance");
  assert.equal(none.requests.length, 0);
});

test("a job near its model budget is warned at four fifths of the room above one more request of work and its delivery, goes final once that no longer fits, and delivers at full output", async () => {
  // Every working turn writes 20,000 tokens, 0.40 USD at 20 USD a million, and reads its request. A working request
  // keeps room for its delivery after it: two requests at the full 64,000 tokens of output, reading what the working
  // one may add, its whole output and a round of results.
  const room = allowance(6_000_000_000);
  const budget = { ...room.budget, total: 6_000_000_000 };
  let n = 0;
  let finals = 0;
  const left: number[] = [];
  const turn = (params: MessageCreateParamsBase) => {
    left.push(room.budget.remaining());
    const read = Buffer.byteLength(JSON.stringify(params));
    const call = use(`h${n++}`, "http_request", { url: "https://example.com" });
    if (!systemTexts(params).some((t) => t.includes("almost used its model budget"))) return message({ content: [call], usage: usage(read, Math.min(20_000, params.max_tokens)), stop_reason: "tool_use" });
    // Told to deliver, the model first makes another call, refused, writing all it may; then it delivers.
    if (finals++ === 0) return message({ content: [call], usage: usage(read, params.max_tokens), stop_reason: "tool_use" });
    return message({ content: [use("d", "deliver", { summary: "What there is so far." })], usage: usage(read, Math.min(20_000, params.max_tokens)), stop_reason: "tool_use" });
  };
  const run = setup(Array.from({ length: 20 }, () => turn), { limits: limits({ budget, inputTokens: 100_000_000, outputTokens: 10_000_000 }), now: () => 2_000 });
  assert.equal((await run.go({ onTurn: room.record })).stop, "delivered", "without the notice the run keeps working and stops on its allowance, undelivered");
  assert.equal(run.requests.length, 8);
  const told = run.requests.map((r) => systemTexts(r).join("\n"));
  assert.equal(told.findIndex((t) => /Four fifths of this task's model budget is used/.test(t)), 4);
  assert.equal(told.findIndex((t) => /This task has almost used its model budget\..*Only deliver is accepted from here on/s.test(t)), 6);
  assert.deepEqual(run.requests.map((r) => r.max_tokens), [
    // Working turns shrink so that the delivery after each keeps its room: the first fits at its full output.
    64_000, 52_808, 39_075, 25_310, 11_438, 7_578,
    // Both final turns run at their full output, the first one written to its limit.
    64_000, 64_000,
  ]);
  assert.ok(left.every((l) => l >= 0));
  assert.deepEqual(run.ran.filter((r) => r === "deliver"), ["deliver"]);
});

test("a budget that does not say its size, such as a seat's shared room, keeps working until its allowance", async () => {
  const room = allowance(3_000_000_000);
  const turn = (params: MessageCreateParamsBase) => message({ content: [use(`h${params.messages.length}`, "http_request", { url: "https://example.com" })], usage: usage(Buffer.byteLength(JSON.stringify(params)), Math.min(20_000, params.max_tokens)), stop_reason: "tool_use" });
  const run = setup(Array.from({ length: 10 }, () => turn), { limits: limits({ budget: room.budget, inputTokens: 100_000_000, outputTokens: 10_000_000 }), now: () => 2_000 });
  assert.equal((await run.go({ onTurn: room.record })).stop, "allowance");
  assert.equal(run.requests.length, 7, "0.41 USD a turn: every request while its smallest output fits");
  assert.deepEqual(run.requests.map((r) => r.max_tokens), [64_000, 64_000, 64_000, 64_000, 60_504, 39_881, 19_210], "each asks for what the room holds, nothing kept back for a delivery");
  assert.ok(run.requests.every((r) => !systemTexts(r).some((t) => /almost used|Four fifths/.test(t))));
});

test("a failed bounded request keeps its hold and is never retried implicitly", async () => {
  const room = allowance(24_000_000_000);
  const run = setup([() => Promise.reject(new Error("stream interrupted"))], { limits: limits({ budget: room.budget }), now: () => 2_000 });
  assert.equal((await run.go({ onTurn: room.record })).stop, "unmetered");
  assert.equal(run.requests.length, 1);
  assert.equal(room.held(), firstHold(run.requests[0]!, settings.maxTokens));
});

const refused = (status: 429 | 529, after?: string, code?: string) => () => Promise.reject(new Anthropic.APIError(status,
  { type: "error", error: { type: status === 429 ? "rate_limit_error" : "overloaded_error", message: "busy", ...(code ? { details: { error_code: code } } : {}) } },
  "busy", new Headers(after ? { "retry-after": after } : {})));

test("a bounded request refused for load is released, waited out and sent again, and metered once", async () => {
  const room = allowance(24_000_000_000);
  let clock = 2_000;
  const waits: number[] = [];
  const run = setup([refused(429, "7"), refused(529), { content: [use("d", "deliver", { summary: "Done." })], usage: usage(1_000, 100), stop_reason: "tool_use" }],
    { limits: limits({ budget: room.budget }), now: () => clock });
  const stream = run.api.stream;
  run.api.stream = (params, options) => {
    assert.ok(room.held() > 0, "each try is held before the API receives it");
    return stream(params, options);
  };
  const outcome = await run.go({ onTurn: room.record, wait: async (seconds) => { waits.push(seconds); clock += Math.ceil(seconds); } });
  assert.equal(outcome.stop, "delivered");
  assert.equal(run.requests.length, 3);
  assert.equal(waits[0], 7, "retry-after is honoured");
  assert.ok(waits[1]! >= 0.5 && waits[1]! <= 2, "then exponential backoff with jitter");
  assert.equal(room.held(), 0);
  assert.equal(room.budget.remaining(), 24_000_000_000 - usageOf(message({ content: [], usage: usage(1_000, 100) }), settings.model).costNanos);
});

test("a bounded request refused for load until the cutoff stops at the deadline with nothing held or charged", async () => {
  const room = allowance(24_000_000_000);
  let clock = 2_000;
  const run = setup(Array.from({ length: 400 }, () => refused(529)), { limits: limits({ budget: room.budget }), now: () => clock });
  const outcome = await run.go({ onTurn: room.record, wait: async (seconds) => { clock += seconds; } });
  assert.equal(outcome.stop, "deadline");
  assert.ok(run.requests.length > 5);
  assert.ok(clock < 10_000, "it never waits past the cutoff");
  assert.equal(room.held(), 0);
  assert.equal(room.budget.remaining(), 24_000_000_000);
});

test("on a client's key a request refused for load ends the pass: the run is kept as it was, waits off its worker, and stops as limited once its waits come to their cap", async () => {
  const key = `sk-ant-api03-${"k".repeat(90)}`;
  const done: Reply = { content: [use("d", "deliver", { summary: "Done." })], usage: usage(1_000, 100), stop_reason: "tool_use" };
  const held = allowance(24_000_000_000);
  let clock = 2_000;
  const run = setup([refused(429, "7"), refused(529), done], { limits: limits({ budget: { ...held.budget, total: 24_000_000_000 } }), now: () => clock, key });
  const go = () => run.go({ onTurn: held.record, wait: async () => assert.fail("no wait in the loop") }).then((outcome) => outcome.stop, (error: unknown) => error);
  const first = await go();
  assert.ok(first instanceof ClientKeyWait && first.seconds === 7, "as long as Anthropic asks");
  assert.deepEqual([held.held(), run.checkpoint.peek()!.limited, run.checkpoint.peek()!.finalTurns], [0, { tries: 1, waited: 7 }, 0]);
  const second = await go();
  assert.ok(second instanceof ClientKeyWait && second.seconds >= 1 && second.seconds <= 2, "then longer each time");
  assert.equal(await go(), "delivered");
  assert.equal(run.requests.length, 3);
  assert.deepEqual(run.tx.lines().filter((l) => l.type === "end").map((l) => l.detail), ["The desk paused this run here.", "The agent delivered the result."], "its record says no more than that");

  const stubborn = setup(Array.from({ length: 400 }, () => refused(429, "120")), { limits: limits({ cutoff: 1_000_000 }), now: () => clock, key });
  let waited = 0;
  for (;;) {
    const error = await stubborn.go({ onTurn: () => {} }).catch((e: unknown) => e);
    if (error instanceof ClientKeyWait) {
      waited += error.seconds;
      clock += error.seconds;
      continue;
    }
    assert.ok(error instanceof ClientKeyError && error.why === "limited");
    break;
  }
  assert.equal(waited, 1_800, "half an hour in all");
  clock = 9_990;
  const late = await setup([refused(429, "60")], { limits: limits(), now: () => clock, key }).go({ onTurn: () => {} }).catch((e: unknown) => e);
  assert.ok(late instanceof ClientKeyError && late.why === "limited", "and never past the run's cutoff");

  // A key refused, or removed as its request goes out: nothing was answered, so nothing stays held either.
  const before = held.budget.remaining();
  const dead = setup([() => Promise.reject(new Anthropic.AuthenticationError(401, undefined, "invalid x-api-key", new Headers()))], { limits: limits({ budget: { ...held.budget, total: 24_000_000_000 } }), now: () => 2_000, key });
  assert.ok(await dead.go({ onTurn: held.record }).catch((error: unknown) => error) instanceof ClientKeyError);
  assert.deepEqual([held.held(), held.budget.remaining()], [0, before]);
});

test("a client's key is checked against the request its hire will send: the server tools, compaction and their betas only where the desk sets no task cap", async () => {
  const shapeOf = (taskCostNanos: number | null) => agentPreflight({ model: { apiKey: null, backupKeys: [], name: settings.model, effort: "high", maxIterations: 40 }, taskCostNanos, env: {} })(settings.model) as unknown as MessageCreateParamsBase;
  for (const cap of [null, 24_000_000_000]) {
    const run = setup([{ content: [use("d", "deliver", { summary: "Done." })], usage: usage(100, 20), stop_reason: "tool_use" }], { limits: limits(cap === null ? {} : { budget: allowance(cap).budget }), now: () => 2_000, research: cap === null });
    await run.go();
    const sent = run.requests[0]!;
    const shape = shapeOf(cap);
    assert.deepEqual(shape.betas, sent.betas);
    assert.deepEqual([shape.thinking, shape.output_config], [sent.thinking, sent.output_config]);
    const server = (p: MessageCreateParamsBase) => p.tools!.filter((t) => "type" in t && t.type !== "custom" && t.type !== undefined).map((t) => (t as { type: string }).type);
    assert.deepEqual(server(shape), server(sent));
    assert.deepEqual(shape.context_management === undefined, sent.context_management === undefined);
  }
});

test("one busy answer on a client's key is one request: the run waits it out, and the SDK tries only a failed connection or server again", async () => {
  const key = `sk-ant-api03-${"k".repeat(90)}`;
  const sent: { key: string | null; agent: string | null }[] = [];
  const error = (status: number, type: string, after = {}) => new Response(JSON.stringify({ type: "error", error: { type, message: type } }), { status, headers: { "content-type": "application/json", ...after } });
  const reply = (content: object) => new Response([
    ["message_start", { type: "message_start", message: { id: "m", type: "message", role: "assistant", model: settings.model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 100, output_tokens: 1 } } }],
    ["content_block_start", { type: "content_block_start", index: 0, content_block: content }],
    ["content_block_stop", { type: "content_block_stop", index: 0 }],
    ["message_delta", { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 20 } }],
    ["message_stop", { type: "message_stop" }],
  ].map(([event, data]) => `event: ${event as string}\ndata: ${JSON.stringify(data)}\n\n`).join(""), { headers: { "content-type": "text/event-stream" } });
  let answers: (() => Response)[] = [];
  const fetch = (async (_url: unknown, init?: RequestInit) => {
    const headers = new Headers(init?.headers);
    sent.push({ key: headers.get("x-api-key") ?? (headers.get("authorization") ?? "").replace("Bearer ", ""), agent: headers.get("user-agent") });
    return answers.shift()!();
  }) as typeof globalThis.fetch;
  const driver = loopDriver(keyedMessages(() => key, (apiKey) => clientKeyApi(apiKey, fetch)), settings);
  let delivered = false;
  const waits: number[] = [];
  const go = () => driver.run({ system: "RULES", prompt: "Do the work.", tools: [], transcript: transcript(join(temp(), "t.jsonl")), research: false, limits: limits(), now: () => 2_000, delivered: () => delivered, wait: async (seconds) => void waits.push(seconds), onTurn: () => void (delivered = true) });

  // Anthropic asks for another try, as it does when busy. That try is the run's, after its wait, and no other.
  answers = [() => error(429, "rate_limit_error", { "x-should-retry": "true", "retry-after": "7" })];
  await assert.rejects(go(), (e: unknown) => e instanceof ClientKeyWait && e.seconds === 7);
  answers = [() => error(529, "overloaded_error", { "x-should-retry": "true" })];
  await assert.rejects(go(), ClientKeyWait);
  assert.equal(sent.length, 2);
  assert.ok(sent.every((s) => s.key === key && /^Anthropic\/JS /.test(s.agent ?? "")), "as the SDK sends it, on the client's key");

  delivered = false;
  sent.length = waits.length = 0;
  answers = [() => error(500, "api_error"), () => reply({ type: "text", text: "Done." })];
  await go();
  assert.deepEqual([sent.length, waits.length], [2, 0], "a server error is the SDK's to try again");

  // A seat's notes are folded outside a run, with one short wait of their own.
  sent.length = 0;
  answers = [() => error(429, "rate_limit_error", { "x-should-retry": "true" }), () => reply({ type: "text", text: "Notes." })];
  await driver.summarize!("Fold.", "Notes.");
  assert.equal(sent.length, 2);
});

test("a spent monthly limit is not retried", async () => {
  const room = allowance(24_000_000_000);
  const run = setup([refused(429, undefined, "enforced_spend_limit_reached")], { limits: limits({ budget: room.budget }), now: () => 2_000 });
  assert.equal((await run.go({ onTurn: room.record, wait: async () => assert.fail("no wait") })).stop, "unmetered");
  assert.equal(run.requests.length, 1);
});

test("busyWait backs off exponentially with jitter, capped, and honours retry-after", () => {
  assert.equal(busyWait(new Error("x"), 0), null);
  const busy = new Anthropic.APIError(529, undefined, "busy", new Headers());
  assert.equal(busyWait(busy, 0, () => 0), 0.5);
  assert.equal(busyWait(busy, 3, () => 1), 8);
  assert.equal(busyWait(busy, 20, () => 1), 60);
  assert.equal(busyWait(new Anthropic.APIError(429, undefined, "busy", new Headers({ "retry-after": "9000" })), 0), 300);
  assert.equal(busyWait(new Anthropic.APIError(400, undefined, "bad", new Headers()), 0), null);
});

test("requests carry adaptive thinking, explicit effort, fallbacks, compaction and caching, and no forced tool choice", async () => {
  const run = setup([{ content: [use("t1", "deliver", { summary: "done" })], stop_reason: "tool_use" }], { research: true });
  const outcome = await run.go();
  assert.equal(outcome.stop, "delivered");
  const params = run.requests[0]!;
  assert.equal(params.model, "claude-opus-5-5");
  assert.deepEqual(params.thinking, { type: "adaptive", block_binding: { prefix_mismatch_behavior: "drop_block" } });
  assert.deepEqual(params.output_config, { effort: "high" });
  assert.equal(params.fallbacks, "default");
  assert.deepEqual(params.betas, ["server-side-fallback-2026-07-01", "compact-2026-01-12", "thinking-binding-controls-2026-08-01"]);
  assert.equal(params.mcp_servers, undefined, "no MCP servers, no connector fields");
  assert.deepEqual(params.context_management?.edits?.map((e) => [e.type, (e as { trigger?: { value: number } }).trigger?.value]), [["compact_20260112", 150_000]]);
  assert.deepEqual(params.system, [{ type: "text", text: "RULES", cache_control: { type: "ephemeral" } }]);
  assert.deepEqual(params.cache_control, { type: "ephemeral" });
  assert.equal(params.tool_choice, undefined);
  const custom = params.tools!.filter((t) => !("type" in t) || (t as { type?: string }).type === undefined);
  assert.ok(custom.every((t) => (t as { eager_input_streaming?: boolean }).eager_input_streaming === true));
  const http = params.tools!.find((t) => "name" in t && t.name === "http_request") as unknown as { input_schema: { required?: string[] } };
  assert.deepEqual(http.input_schema.required, ["url"], "a field with a default is optional to the model");
  assert.ok(params.tools!.some((t) => (t as { type?: string }).type === "web_search_20260209"));
});

test("tool results go back in one message, errors marked, and every call is in the transcript", async () => {
  const run = setup([
    { content: [text("Two things at once."), use("a", "notes_write", { name: "plan", text: "x" }), use("b", "fails"), use("c", "nope"), use("d", "pay", { amount: 3 })], stop_reason: "tool_use" },
    { content: [use("e", "deliver", { summary: "done" })], stop_reason: "tool_use" },
  ]);
  await run.go();
  const results = run.requests[1]!.messages.at(-1) as { role: string; content: { tool_use_id: string; is_error: boolean; content: string }[] };
  assert.equal(results.role, "user");
  assert.deepEqual(results.content.map((r) => [r.tool_use_id, r.is_error]), [["a", false], ["b", true], ["c", true], ["d", true]]);
  assert.match(results.content[1]!.content, /refused.*try another way/);
  assert.match(results.content[3]!.content, /bad_input.*Fix the input/);
  assert.deepEqual(run.ran, ["notes_write:plan", "deliver"]);
  assert.deepEqual(run.tx.lines().filter((l) => l.type === "tool_call").map((l) => (l as { id: string }).id), ["a", "b", "d", "e"]);
});

test("a refusal ends the run without running the turn's tools", async () => {
  const run = setup([{ content: [use("x", "pay", { amount: "1" })], stop_reason: "refusal", stop_details: { type: "refusal", category: "cyber", explanation: null } as never }]);
  const outcome = await run.go();
  assert.deepEqual([outcome.stop, outcome.refusal], ["refusal", "cyber"]);
  assert.deepEqual(run.ran, []);
});

test("a paused server turn is sent back as it is, with no new user message", async () => {
  const run = setup([
    { content: [text("Searching."), { type: "server_tool_use", id: "s1", name: "web_search", input: { query: "x" } }], stop_reason: "pause_turn" },
    { content: [use("d", "deliver", { summary: "done" })], stop_reason: "tool_use" },
  ]);
  await run.go();
  assert.equal(run.requests[1]!.messages.at(-1)!.role, "assistant");
  assert.equal(run.requests[1]!.messages.length, 2);
});

test("what the model read through its own fetch, search and code is in the record, cut where a body is cut, and the hash chain holds it", async () => {
  const page = "Five sellers took x402 payments on Base last month. ".repeat(50);
  const long = "x".repeat(READ_KEPT + 10);
  const cite = { type: "web_search_result_location", url: "https://news.example/x402", title: "x402 sellers", cited_text: "Five sellers took x402 payments on Base", encrypted_index: "e" };
  const run = setup([
    {
      content: [
        { type: "server_tool_use", id: "f1", name: "web_fetch", input: { url: "https://news.example/x402" } },
        { type: "web_fetch_tool_result", tool_use_id: "f1", content: { type: "web_fetch_result", url: "https://news.example/x402", retrieved_at: "2026-12-05T00:00:00Z", content: { type: "document", title: "x402 sellers", citations: null, source: { type: "text", media_type: "text/plain", data: page } } } },
        { type: "server_tool_use", id: "f2", name: "web_fetch", input: { url: "https://news.example/long" } },
        { type: "web_fetch_tool_result", tool_use_id: "f2", content: { type: "web_fetch_result", url: "https://news.example/long", retrieved_at: null, content: { type: "document", title: null, citations: null, source: { type: "text", media_type: "text/plain", data: long } } } },
        { type: "server_tool_use", id: "s1", name: "web_search", input: { query: "x402 sellers" } },
        { type: "web_search_tool_result", tool_use_id: "s1", content: [{ type: "web_search_result", url: "https://news.example/x402", title: "x402 sellers", page_age: "2 days", encrypted_content: "opaque" }] },
        { type: "server_tool_use", id: "c1", name: "code_execution", input: { code: "print(len(page))" } },
        { type: "code_execution_tool_result", tool_use_id: "c1", content: { type: "code_execution_result", stdout: "2650\n", stderr: "", return_code: 0, content: [] } },
        { type: "text", text: "Five sellers took payments.", citations: [cite] },
        use("d", "deliver", { summary: "done" }),
      ],
      stop_reason: "tool_use",
    },
  ] as never);
  await run.go();
  const lines = run.tx.lines();
  const read = (name: string) => lines.filter((l) => l.type === "server_tool" && l.name === name).map((l) => (l as unknown as { output: Record<string, unknown> }).output);
  const [fetched, cut] = read("web_fetch_tool_result");
  // A fetch whose text the record dropped fails here: the page is kept as the model read it.
  assert.deepEqual(fetched, { toolUseId: "f1", url: "https://news.example/x402", retrievedAt: "2026-12-05T00:00:00Z", title: "x402 sellers", mediaType: "text/plain", text: page });
  assert.deepEqual([String(cut!.text).length, cut!.truncated, cut!.chars, cut!.sha256], [READ_KEPT, true, READ_KEPT + 10, createHash("sha256").update(long).digest("hex")]);
  assert.deepEqual(read("web_search_tool_result")[0], { toolUseId: "s1", results: [{ url: "https://news.example/x402", title: "x402 sellers", pageAge: "2 days" }], text: "not kept: the API sends search results' text encrypted" });
  assert.deepEqual(read("code_execution_tool_result")[0], { toolUseId: "c1", returnCode: 0, stdout: "2650\n", stderr: "" });
  const said = lines.find((l) => l.type === "model") as unknown as { citations: unknown };
  assert.deepEqual(said.citations, [{ url: "https://news.example/x402", title: "x402 sellers", citedText: "Five sellers took x402 payments on Base" }]);
  // The report's transcript check covers what was read: change one word of the page and the chain breaks there.
  assert.equal(verifyLines(lines), null);
  const at = lines.findIndex((l) => l.type === "server_tool" && l.name === "web_fetch_tool_result");
  const edited = lines.map((l, i) => (i === at ? { ...l, output: { ...(l as unknown as { output: object }).output, text: page.replace("Five", "Six") } } : l));
  assert.equal(verifyLines(edited as never), at);
});

test("a restart between turns resumes from the checkpoint and replays the conversation byte for byte", async () => {
  const checkpoint = memory();
  const first = setup([
    { content: [use("a", "notes_write", { name: "plan", text: "x" })], stop_reason: "tool_use" },
    () => Promise.reject(new Anthropic.InternalServerError(500, undefined, "overloaded", new Headers())),
  ], { checkpoint });
  await assert.rejects(first.go(), Anthropic.APIError);
  const saved = checkpoint.peek()!;
  assert.equal(saved.turns, 1);
  assert.deepEqual(saved.messages.map((m) => m.role), ["user", "assistant", "user"]);

  const second = setup([{ content: [use("d", "deliver", { summary: "done" })], stop_reason: "tool_use" }], { checkpoint });
  const outcome = await second.go();
  assert.equal(outcome.stop, "delivered");
  assert.deepEqual(second.requests[0]!.messages, first.requests[1]!.messages);
  assert.deepEqual(second.ran, ["deliver"], "the note written before the restart is not written again");
  assert.equal(checkpoint.peek()!.turns, 2);
});

test("a tool call cut off by a restart is recovered, never run again; one never started runs", async () => {
  const assistant = { role: "assistant", content: [use("p1", "pay", { amount: "1" }), use("n1", "notes_write", { name: "after", text: "y" })] } as BetaMessageParam;
  const state: RunState = { version: 1, messages: [{ role: "user", content: "Do the work." }, assistant], started: ["p1"], results: {}, turns: 1, input: 0, output: 0, notices: [], finalTurns: 0, startedAt: 0 };
  const run = setup([{ content: [use("d", "deliver", { summary: "done" })], stop_reason: "tool_use" }], { checkpoint: memory(state) });
  await run.go();
  assert.deepEqual(run.recovered, ["p1"]);
  assert.deepEqual(run.ran, ["notes_write:after", "deliver"]);
  const results = run.requests[0]!.messages.at(-1) as { content: { tool_use_id: string; content: string }[] };
  assert.deepEqual(results.content.map((r) => r.tool_use_id), ["p1", "n1"]);
  assert.match(results.content[0]!.content, /interrupted.*settled/);
});

test("a call whose result reached the transcript before the restart gets that result back", async () => {
  const assistant = { role: "assistant", content: [use("p1", "pay", { amount: "1" })] } as BetaMessageParam;
  const state: RunState = { version: 1, messages: [{ role: "user", content: "Do the work." }, assistant], started: ["p1"], results: {}, turns: 1, input: 0, output: 0, notices: [], finalTurns: 0, startedAt: 0 };
  const run = setup([{ content: [use("d", "deliver", { summary: "done" })], stop_reason: "tool_use" }], { checkpoint: memory(state) });
  run.tx.add({ type: "tool_call", id: "p1", name: "pay", input: { amount: "1" } });
  run.tx.add({ type: "tool_result", id: "p1", name: "pay", ok: true, output: { paid: true, tx: "0xabc" } });
  await run.go();
  assert.deepEqual(run.recovered, []);
  assert.match((run.requests[0]!.messages.at(-1) as { content: { content: string }[] }).content[0]!.content, /0xabc/);
});

test("a restart right after a reply with no tool calls asks for a delivery instead of sending an assistant turn last", async () => {
  const state: RunState = { version: 1, messages: [{ role: "user", content: "Do the work." }, { role: "assistant", content: [text("Thinking it over.")] } as BetaMessageParam], started: [], results: {}, turns: 1, input: 0, output: 0, notices: [], finalTurns: 0, startedAt: 0 };
  const run = setup([{ content: [use("d", "deliver", { summary: "done" })], stop_reason: "tool_use" }], { checkpoint: memory(state) });
  await run.go();
  const sent = run.requests[0]!.messages;
  assert.deepEqual(sent.slice(-2).map((m) => m.role), ["user", "system"]);
});

test("at 80% of the time the model is told to wrap up, once, as a system message", async () => {
  let clock = 9_000;
  const run = setup([
    { content: [use("a", "notes_write", { name: "x", text: "y" })], stop_reason: "tool_use" },
    { content: [use("d", "deliver", { summary: "done" })], stop_reason: "tool_use" },
  ], { limits: limits(), now: () => clock++ });
  await run.go();
  assert.match(systemTexts(run.requests[0]!).join(), /Wrap up/);
  assert.equal(run.requests[1]!.messages.filter((m) => m.role === "system").length, 1);
  assert.equal(run.requests[1]!.messages.at(-1)!.role, "user");
});

test("the last call to deliver comes when the limits say, and two minutes before the cutoff when they say nothing", async () => {
  const at = (finalAt: number | undefined) => {
    const run = setup([{ content: [text("Working.")], stop_reason: "end_turn" }, { content: [text("Still working.")], stop_reason: "end_turn" }], { limits: limits({ cutoff: 10_000, ...(finalAt === undefined ? {} : { finalAt }) }), now: () => 10_000 - 500 });
    return run.go().then(() => systemTexts(run.requests[0]!).join());
  };
  assert.match(await at(10_000 - 600), /about to reach its cutoff\. Call deliver now/, "500 s before the cutoff, past a final call set at 600 s before it");
  assert.doesNotMatch(await at(undefined), /Call deliver now/);
});

test("out of turns, the model is asked to deliver, other calls are refused, and the run ends if it does not", async () => {
  const run = setup([
    { content: [use("a", "notes_write", { name: "x", text: "y" })], stop_reason: "tool_use" },
    { content: [use("b", "notes_write", { name: "z", text: "y" })], stop_reason: "tool_use" },
    { content: [text("Still working.")], stop_reason: "end_turn" },
  ], { limits: limits({ turns: 1 }), now: () => 2_000 });
  const outcome = await run.go();
  assert.equal(outcome.stop, "end_turn");
  assert.match(systemTexts(run.requests[1]!).join(), /used its 1 model turn\..*Call deliver now/s);
  assert.match((run.requests[2]!.messages.at(-1) as { content: { content: string }[] }).content[0]!.content, /budget_exhausted/);
  assert.deepEqual(run.ran, ["notes_write:x"]);
});

test("a hire that words its asks has the model asked to deliver in its own terms, nudged and at the end", async () => {
  const asks = { nudge: "Call deliver with the findings.", final: "Call deliver now with the findings so far." };
  const nudged = setup([{ content: [text("Done, I think.")], stop_reason: "end_turn" }, { content: [text("Still done.")], stop_reason: "end_turn" }]);
  await nudged.go({ asks });
  assert.match(systemTexts(nudged.requests[1]!).join(), /stays open until deliver is called\. Call deliver with the findings\.$/);
  const ended = setup([{ content: [use("a", "notes_write", { name: "x", text: "y" })], stop_reason: "tool_use" }, { content: [text("Still working.")], stop_reason: "end_turn" }], { limits: limits({ turns: 1 }), now: () => 2_000 });
  await ended.go({ asks });
  assert.match(systemTexts(ended.requests[1]!).join(), /used its 1 model turn\. Call deliver now with the findings so far\. Only deliver is accepted/);
});

test("a run told to stop, as a seat whose room is used is, is asked to deliver and other calls are refused", async () => {
  let used = false;
  const run = setup([
    { content: [use("a", "notes_write", { name: "x", text: "y" })], stop_reason: "tool_use" },
    { content: [use("b", "notes_write", { name: "z", text: "y" })], stop_reason: "tool_use" },
    { content: [text("Still working.")], stop_reason: "end_turn" },
  ], { limits: { ...limits({ turns: 40 }), stop: () => (used ? "This message used the room its seat had across your seats." : null) }, now: () => 2_000 });
  await run.go({ onTurn: () => void (used = true) });
  assert.match(systemTexts(run.requests[1]!).join(), /This message used the room its seat had across your seats\..*Call deliver now/s);
  assert.deepEqual(run.ran, ["notes_write:x"]);
});

test("out of turns with a delivery in reply: the delivery is taken", async () => {
  const run = setup([
    { content: [use("a", "notes_write", { name: "x", text: "y" })], stop_reason: "tool_use" },
    { content: [use("d", "deliver", { summary: "what I have" })], stop_reason: "tool_use" },
  ], { limits: limits({ turns: 1 }), now: () => 2_000 });
  assert.equal((await run.go()).stop, "delivered");
});

test("the token ceilings count every token read and written, and lower the reply limit as they near", async () => {
  const run = setup([
    { content: [use("a", "notes_write", { name: "x", text: "y" })], stop_reason: "tool_use", usage: { ...usage(10_000, 90_000), cache_read_input_tokens: 5_000 } as never },
    { content: [use("d", "deliver", { summary: "done" })], stop_reason: "tool_use" },
  ], { limits: limits({ outputTokens: 95_000 }), now: () => 2_000 });
  await run.go();
  assert.equal(run.requests[0]!.max_tokens, 64_000);
  assert.equal(run.requests[1]!.max_tokens, 5_000);
  assert.match(systemTexts(run.requests[1]!).join(), /Four fifths/);
});

test("a model call still running at the cutoff is cut, and the run ends at the deadline", async () => {
  const run = setup([(_params, signal) => new Promise<BetaMessage>((_, reject) => signal!.addEventListener("abort", () => reject(new Anthropic.APIUserAbortError())))], { limits: limits({ cutoff: Math.floor(Date.now() / 1000) + 1 }) });
  const started = Date.now();
  assert.equal((await run.go()).stop, "deadline");
  assert.ok(Date.now() - started < 3_000);
});

test("a run past its cutoff before it starts does not call the model", async () => {
  const run = setup([], { limits: limits({ cutoff: 1_500 }), now: () => 2_000 });
  assert.equal((await run.go()).stop, "deadline");
  assert.equal(run.requests.length, 0);
});

test("shutting down aborts at the next safe point and keeps the checkpoint", async () => {
  const controller = new AbortController();
  const checkpoint = memory();
  const run = setup([(_params, signal) => new Promise<BetaMessage>((_, reject) => signal!.addEventListener("abort", () => reject(new Anthropic.APIUserAbortError())))], { checkpoint, signal: controller.signal });
  const outcome = run.go();
  setTimeout(() => controller.abort(), 20);
  assert.equal((await outcome).stop, "aborted");
  assert.equal(checkpoint.peek()!.messages.length, 1);
});

test("a turn that ends without delivering is nudged once, then the run ends", async () => {
  const run = setup([{ content: [text("All done, I think.")], stop_reason: "end_turn" }, { content: [text("Really done.")], stop_reason: "end_turn" }]);
  const outcome = await run.go();
  assert.equal(outcome.stop, "end_turn");
  assert.deepEqual(run.requests[1]!.messages.slice(-2).map((m) => m.role), ["user", "system"]);
});

test("tool input cut off at the output limit is not run", async () => {
  const run = setup([
    { content: [use("a", "notes_write", { name: "x" })], stop_reason: "max_tokens" },
    { content: [use("d", "deliver", { summary: "done" })], stop_reason: "tool_use" },
  ]);
  await run.go();
  assert.deepEqual(run.ran, ["deliver"]);
  assert.match((run.requests[1]!.messages.at(-1) as { content: { content: string }[] }).content[0]!.content, /cut_off/);
});

test("a reply cut off at the output limit stays cut off after a restart: its calls are refused, never run", async () => {
  const checkpoint = memory();
  // The process dies once the cut-off reply is saved, before its first call starts.
  const dying = {
    ...checkpoint,
    save: (next: RunState) => {
      if (next.started.length) throw new Error("killed");
      return checkpoint.save(next);
    },
  };
  const first = setup([{ content: [use("a", "notes_write", { name: "x" }), use("b", "pay", { amount: "150" })], stop_reason: "max_tokens" }], { checkpoint: dying });
  await assert.rejects(first.go(), /killed/);
  assert.deepEqual(first.ran, []);

  const second = setup([{ content: [use("d", "deliver", { summary: "done" })], stop_reason: "tool_use" }], { checkpoint });
  await second.go();
  assert.deepEqual(second.ran, ["deliver"]);
  const results = (second.requests[0]!.messages.at(-1) as { content: { tool_use_id: string; content: string }[] }).content;
  assert.deepEqual(results.map((r) => [r.tool_use_id, /cut_off/.test(r.content)]), [["a", true], ["b", true]]);
});

test("one tool result reaches the model within 120,000 characters, cut in the middle with a note, its end kept", async () => {
  // Control characters are escaped six to one, and the cut falls inside the emoji.
  const result = { status: 200, body: `${"a".repeat(117_977)}\u{1F642}${"\u0001".repeat(100_000)}`, paid: { amount: "0.10", status: "settled" } };
  const whole = JSON.stringify(result);
  const t = setup([
    { content: [use("h", "http_request", { url: "https://api.test/x" })], stop_reason: "tool_use" },
    { content: [use("d", "deliver", { summary: "done" })], stop_reason: "tool_use" },
  ]);
  t.specs.find((s) => s.name === "http_request")!.run = async () => result;
  await t.go();
  const sent = (t.requests[1]!.messages.at(-1) as { content: { content: string }[] }).content[0]!.content;
  const note = /\n\[The runtime cut ([\d,]+) characters out of this result here: the model reads at most 120,000 characters of one result\. Ask for less at a time, such as a page or fewer fields\.\]\n/.exec(sent)!;
  assert.ok(note, "the cut is marked");
  const [head, end] = sent.split(note[0]) as [string, string];
  assert.ok(sent.isWellFormed(), "no character is split");
  assert.equal(head, whole.slice(0, 117_999));
  assert.equal(end, whole.slice(-2_000));
  assert.ok(end.endsWith('"paid":{"amount":"0.10","status":"settled"}}'));
  assert.equal(Number(note[1]!.replace(/,/g, "")), whole.length - head.length - end.length);
  const logged = t.tx.lines().find((l) => l.type === "tool_result" && l.id === "h") as unknown as { output: { body: string } };
  assert.equal(logged.output.body, result.body, "the transcript keeps the whole result");
});

test("a stream whose tool input could not be parsed is re-issued, and the run still delivers", async () => {
  const run = setup([() => Promise.reject(new SyntaxError("Unexpected end of JSON input")), { content: [use("d", "deliver", { summary: "done" })], stop_reason: "tool_use" }]);
  assert.equal((await run.go()).stop, "delivered");
  assert.equal(run.requests.length, 2);
});

test("usage is priced per model and per iteration, cache reads at their own rate", () => {
  const base = message({ content: [], usage: { input_tokens: 1_000_000, output_tokens: 1_000_000, cache_read_input_tokens: 1_000_000, cache_creation_input_tokens: 1_000_000, cache_creation: { ephemeral_5m_input_tokens: 1_000_000, ephemeral_1h_input_tokens: 0 }, server_tool_use: { web_search_requests: 2, web_fetch_requests: 1 }, iterations: null } as never });
  const priced = usageOf(base, "claude-opus-5-5");
  assert.equal(priced.costNanos, (4 + 20 + 0.2 + 5) * 1e9);
  assert.equal(priced.webSearches, 2);
  const fallback = message({ content: [], usage: { input_tokens: 2_000_000, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, cache_creation: null, server_tool_use: null, iterations: [{ type: "message", model: "claude-opus-5-5", input_tokens: 1_000_000, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, cache_creation: null }, { type: "fallback_message", model: "claude-opus-4-8", input_tokens: 1_000_000, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, cache_creation: null }] } as never });
  assert.equal(usageOf(fallback, "claude-opus-5-5").costNanos, (4 + 5) * 1e9);
});

// The usage of Anthropic's documented compaction example: its iterations give input and output tokens alone.
const COMPACTED = { input_tokens: 23_000, output_tokens: 1_000, iterations: [{ type: "compaction", input_tokens: 180_000, output_tokens: 3_500 }, { type: "message", input_tokens: 23_000, output_tokens: 1_000 }] };

test("a count a response leaves out is 0, as in an iteration that gives its input and output tokens alone", () => {
  const used = usageOf(message({ content: [], usage: COMPACTED } as never), "claude-opus-5-5");
  assert.deepEqual([used.input, used.output, used.cacheRead, used.write5m, used.write1h, used.webSearches, used.webFetches], [203_000, 4_500, 0, 0, 0, 0, 0], "every iteration counts, the compaction's too");
  assert.equal(used.costNanos, (203_000 * 4 + 4_500 * 20) * 1000);
});

test("a run whose turns compact counts their tokens against its ceiling, and is told to deliver once it reaches it", async () => {
  const note = (id: string) => ({ content: [use(id, "notes_write", { name: id, text: "y" })], stop_reason: "tool_use", usage: COMPACTED }) as unknown as Reply;
  const run = setup([note("a"), note("b"), { content: [use("d", "deliver", { summary: "done" })], stop_reason: "tool_use" }], { limits: limits({ inputTokens: 300_000 }), now: () => 2_000 });
  assert.equal((await run.go()).stop, "delivered");
  assert.equal(run.checkpoint.peek()!.input, 2 * 203_000 + 100);
  assert.deepEqual(systemTexts(run.requests[1]!), [], "203,000 of 300,000 after one turn");
  assert.ok(systemTexts(run.requests[2]!).some((s) => s.startsWith("This task has used its 300,000 input tokens.")), "406,000 after two");
});

test("a model the price table does not list is charged its highest price for each kind of token, and named once in the log", () => {
  const logged: string[] = [];
  const note = (line: string, level = "info") => void logged.push(`${level} ${line}`);
  const all = { input_tokens: 1_000_000, output_tokens: 1_000_000, cache_read_input_tokens: 1_000_000, cache_creation_input_tokens: 2_000_000, cache_creation: { ephemeral_5m_input_tokens: 1_000_000, ephemeral_1h_input_tokens: 1_000_000 }, server_tool_use: null, iterations: null };
  const unlisted = message({ content: [], model: "claude-unlisted-1", usage: all } as never);
  assert.equal(usageOf(unlisted, "claude-opus-5-5", note).costNanos, (8 + 40 + 0.5 + 10 + 16) * 1e9, "Fable's input, output and cache writes, Opus 5's cache read");
  assert.equal(usageOf(unlisted, "claude-opus-5-5", note).costNanos, (8 + 40 + 0.5 + 10 + 16) * 1e9);
  // A fallback the table does not list, beside the model the run asked for.
  const iteration = (type: string, model: string) => ({ type, model, input_tokens: 1_000_000, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, cache_creation: null });
  const fallback = message({ content: [], usage: { ...usage(), iterations: [iteration("message", "claude-opus-5-5"), iteration("fallback_message", "claude-unlisted-2")] } } as never);
  assert.equal(usageOf(fallback, "claude-opus-5-5", note).costNanos, (4 + 8) * 1e9);
  assert.deepEqual(logged, [
    "warn prices: claude-unlisted-1 is not in the price table, so its use is charged at the table's highest price for each kind of token",
    "warn prices: claude-unlisted-2 is not in the price table, so its use is charged at the table's highest price for each kind of token",
  ]);
});

test("a count that is not a whole number of zero or more is refused, and nothing of the response is counted", () => {
  const bad: [string, Record<string, unknown>, RegExp][] = [
    ["a fraction", { cache_read_input_tokens: 2.5 }, /usage\.cache_read_input_tokens as 2\.5, which is not a whole number of zero or more/],
    ["a negative count", { output_tokens: -1 }, /usage\.output_tokens as -1,/],
    ["a string", { input_tokens: "100" }, /usage\.input_tokens as "100",/],
    ["an overflow", { input_tokens: Number.POSITIVE_INFINITY }, /usage\.input_tokens as Infinity,/],
    ["a search count", { server_tool_use: { web_search_requests: 0.5, web_fetch_requests: 0 } }, /usage\.server_tool_use\.web_search_requests as 0\.5,/],
    ["an iteration's cache write", { iterations: [{ type: "message", input_tokens: 1, output_tokens: 1, cache_creation: { ephemeral_5m_input_tokens: -3, ephemeral_1h_input_tokens: 0 } }] }, /usage\.iterations\[0\]\.cache_creation\.ephemeral_5m_input_tokens as -3,/],
  ];
  for (const [name, change, said] of bad) {
    assert.throws(() => usageOf(message({ content: [], usage: { ...usage(), ...change } } as never), "claude-opus-5-5"), (error: Error) => error instanceof Unmetered && said.test(error.message), name);
  }
  assert.throws(() => usageOf(message({ content: [], usage: usage(Number.MAX_SAFE_INTEGER, 0) } as never), "claude-opus-5-5"), /adds up to .* for costNanos, more than can be counted exactly/);
});

test("past: only two finite numbers are within a limit, so a count or a limit that is not one is past it", () => {
  assert.deepEqual([past(99, 100, true), past(100, 100, true), past(100, 100), past(101, 100)], [false, true, false, true]);
  for (const [used, limit] of [[Number.NaN, 100], [100, Number.NaN], [Number.POSITIVE_INFINITY, 100], [0, Number.POSITIVE_INFINITY], [Number.NaN + 5, 1e12]]) {
    assert.equal(past(used!, limit!), true, `${used} against ${limit}`);
    assert.equal(past(used!, limit!, true), true, `${used} against ${limit}, reaching`);
  }
});

test("a checkpoint that holds a count as the null JSON keeps for a NaN stops the run before the model is asked again", async () => {
  for (const key of ["input", "output", "cacheRead", "costNanos"] as const) {
    const checkpoint = memory();
    const first = setup([{ content: [use("a", "notes_write", { name: "plan", text: "x" })], stop_reason: "tool_use" }, () => Promise.reject(new Anthropic.InternalServerError(500, undefined, "overloaded", new Headers()))], { checkpoint, limits: limits(), now: () => 2_000 });
    await assert.rejects(first.go(), Anthropic.APIError);
    // As the store keeps it: sealed as JSON, where a NaN becomes null.
    checkpoint.save(JSON.parse(JSON.stringify({ ...checkpoint.peek()!, [key]: Number.NaN })) as RunState);
    const logged: string[] = [];
    const second = setup([{ content: [use("d", "deliver", { summary: "done" })], stop_reason: "tool_use" }], { checkpoint, limits: limits(), now: () => 2_000 });
    assert.equal((await second.go({ log: (line, level) => void logged.push(`${level} ${line}`) })).stop, "unreadable", key);
    assert.equal(second.requests.length, 0, `${key}: the model is not asked`);
    assert.deepEqual(second.ran, [], `${key}: no tool runs`);
    assert.deepEqual(logged, [`error the run's saved ${key} is null, not a count, so the run stopped`]);
  }
});

test("a checkpoint from before a count was kept starts that count at 0", async () => {
  const state: RunState = { version: 1, messages: [{ role: "user", content: "Do the work." }], started: [], results: {}, turns: 0, input: 0, output: 0, notices: [], finalTurns: 0, startedAt: 0 };
  const run = setup([{ content: [use("d", "deliver", { summary: "done" })], stop_reason: "tool_use" }], { checkpoint: memory(state), limits: limits(), now: () => 2_000 });
  assert.equal((await run.go()).stop, "delivered");
  assert.deepEqual([run.checkpoint.peek()!.cacheRead, run.checkpoint.peek()!.costNanos], [0, (100 * 4 + 50 * 20) * 1000]);
});

test("a response whose usage cannot be metered stops the run, its turn charged a bound on what its request could use", async () => {
  const charged: TurnUsage[] = [];
  const logged: string[] = [];
  const run = setup([
    { content: [use("a", "notes_write", { name: "plan", text: "x" })], stop_reason: "tool_use", usage: { ...usage(), cache_read_input_tokens: 2.5 } as never },
    { content: [use("d", "deliver", { summary: "done" })], stop_reason: "tool_use" },
  ], { limits: limits(), research: true, now: () => 2_000 });
  const outcome = await run.go({ onTurn: (_turn, _message, used) => void charged.push(used), log: (line, level) => void logged.push(`${level} ${line}`) });
  assert.equal(outcome.stop, "unmetered");
  assert.equal(run.requests.length, 1, "no further request");
  // With web search and fetch, the server loop's 10 steps at most, and the compaction step. A search adds results no
  // documented limit bounds, so each step reads the whole 1M context window, at Fable's 1-hour cache-write price, and
  // writes all of max_tokens at its output price: 204.16 dollars.
  const steps = 11;
  assert.deepEqual(charged, [{ model: "claude-opus-5-5", input: steps * 1_000_000, output: steps * 64_000, cacheRead: 0, write5m: 0, write1h: 0, webSearches: 20, webFetches: 20, costNanos: steps * (1_000_000 * 16 + 64_000 * 40) * 1000, estimated: true }]);
  assert.deepEqual([run.checkpoint.peek()!.input, run.checkpoint.peek()!.output, run.checkpoint.peek()!.costNanos], [steps * 1_000_000, steps * 64_000, steps * (1_000_000 * 16 + 64_000 * 40) * 1000], "the run's totals hold the charge");
  assert.deepEqual(logged, ["error The model's response gives usage.cache_read_input_tokens as 2.5, which is not a whole number of zero or more, so its use cannot be metered."]);
  assert.deepEqual(run.ran, [], "the turn's tool calls are not run");
  const end = run.tx.lines().at(-1) as { type: string; stop: string; detail: string };
  assert.deepEqual([end.type, end.stop, end.detail], ["end", "unmetered", "The run stopped because the model service reported usage the desk could not measure."]);
});

test("the bound for a request without search: each fetch at its max_content_tokens, the server loop's 10 steps, and an MCP server reading the whole window", () => {
  const odd = message({ content: [], usage: { ...usage(), output_tokens: -1 } } as never);
  const request = (over: Partial<MessageCreateParamsBase>): MessageCreateParamsBase => ({ model: "claude-opus-5-5", max_tokens: 8_000, messages: [{ role: "user", content: "Read the docs." }], ...over });
  const fetching = request({ tools: [{ type: "web_fetch_20260209", name: "web_fetch", max_uses: 3, max_content_tokens: 50_000 }] as never });
  const bytes = Buffer.byteLength(JSON.stringify(fetching));
  // Three fetches allowed, but the server's loop may run 10 steps; each reads the request and the three fetches.
  assert.deepEqual([worstUsage(odd, "claude-opus-5-5", fetching).input, worstUsage(odd, "claude-opus-5-5", fetching).output], [10 * (bytes + 150_000), 10 * 8_000]);
  const plain = request({});
  assert.deepEqual([worstUsage(odd, "claude-opus-5-5", plain).input, worstUsage(odd, "claude-opus-5-5", plain, 150_000).input], [Buffer.byteLength(JSON.stringify(plain)), 150_000], "one step, the request or the compaction trigger");
  const mcp = request({ mcp_servers: [{ type: "url", url: "https://mcp.example.com", name: "acme" }] as never });
  assert.deepEqual([worstUsage(odd, "claude-opus-5-5", mcp).input, worstUsage(odd, "claude-opus-5-5", mcp).costNanos], [10 * 1_000_000, 10 * (1_000_000 * 16 + 8_000 * 40) * 1000]);
});

test("the bound has a largest value: the server loop's steps and the compaction step, each reading the context window and writing a response's most", () => {
  // A malformed response that lists a million iterations, on a request with search and compaction and a max_tokens
  // past what a response can hold: 11 steps, each 1M tokens read and 128,000 written.
  const odd = message({ content: [], usage: { ...usage(), output_tokens: -1, iterations: Array.from({ length: 1_000_000 }, () => ({ type: "message" })) } } as never);
  const request = (over: Partial<MessageCreateParamsBase>): MessageCreateParamsBase => ({ model: "claude-opus-5-5", max_tokens: 1_000_000, messages: [{ role: "user", content: "Read the docs." }], context_management: { edits: [{ type: "compact_20260112", trigger: { type: "input_tokens", value: 150_000 } }] } as never, ...over });
  const researching = worstUsage(odd, "claude-opus-5-5", request({ tools: [{ type: "web_search_20260209", name: "web_search", max_uses: 20 }, { type: "web_fetch_20260209", name: "web_fetch", max_uses: 20 }] as never }), 150_000);
  assert.deepEqual([researching.input, researching.output, researching.costNanos], [11 * 1_000_000, 11 * 128_000, 232_320_000_000]);
  assert.ok(Number.isSafeInteger(researching.costNanos));
  const plain = worstUsage(odd, "claude-opus-5-5", request({ messages: [{ role: "user", content: "x".repeat(3_000_000) }] }), 150_000);
  assert.deepEqual([plain.input, plain.costNanos], [2 * 1_000_000, 42_240_000_000], "without server tools: one step and the compaction step, each read capped at the window");
});

test("a request's hold bounds what it can cost: every token read a cache write, its whole output, and with server tools every step, fetch and search fee", () => {
  const params = (over: Record<string, unknown> = {}): MessageCreateParamsBase => ({ model: "claude-opus-5-5", max_tokens: 8_000, system: [{ type: "text", text: "RULES", cache_control: { type: "ephemeral" } }], messages: [{ role: "user", content: "List the sellers." }], cache_control: { type: "ephemeral" }, ...over }) as MessageCreateParamsBase;
  const consumed = (u: TurnUsage) => u.costNanos + u.webSearches * SEARCH_NANOS;
  const step = (read: number, wrote: number, cached = 0) => ({ type: "message", input_tokens: read - cached, output_tokens: wrote, cache_creation_input_tokens: cached, cache_read_input_tokens: 0, cache_creation: { ephemeral_5m_input_tokens: cached, ephemeral_1h_input_tokens: 0 } });
  const responding = (steps: ReturnType<typeof step>[], searches = 0, fetches = 0) => {
    const sum = (key: "input_tokens" | "output_tokens" | "cache_creation_input_tokens") => steps.reduce((n, s) => n + s[key], 0);
    return message({ content: [], usage: { input_tokens: sum("input_tokens"), output_tokens: sum("output_tokens"), cache_creation_input_tokens: sum("cache_creation_input_tokens"), cache_read_input_tokens: 0, cache_creation: { ephemeral_5m_input_tokens: sum("cache_creation_input_tokens"), ephemeral_1h_input_tokens: 0 }, server_tool_use: searches + fetches ? { web_search_requests: searches, web_fetch_requests: fetches } : null, iterations: steps.length > 1 ? steps : null } } as never);
  };

  // A plain turn that reads at most 30,000 tokens: held at 30,000 cache writes at 5 USD a million and 8,000 written at 20.
  const plain = requestBound("claude-opus-5-5", params(), 30_000);
  assert.equal(plain.holdNanos, (30_000 * 5 + 8_000 * 20) * 1000);
  assert.equal(consumed(boundedUsageOf(responding([step(30_000, 8_000, 30_000)]), "claude-opus-5-5", 8_000, undefined, plain)), plain.holdNanos, "the costliest response it can get costs exactly the hold");
  for (const over of [step(30_001, 8_000, 30_001), step(30_000, 8_001)]) assert.throws(() => boundedUsageOf(responding([over]), "claude-opus-5-5", 8_000, undefined, plain), Unmetered, "one token more is outside it");
  assert.equal(requestBound("claude-opus-5-5", params({ cache_control: { type: "ephemeral", ttl: "1h" } }), 30_000).holdNanos, (30_000 * 8 + 8_000 * 20) * 1000, "an hour's cache write is the dearest input");
  // Wherever the hour is asked for, it is found without reading the conversation's text: a bound is worked out many times a turn.
  const hour = { type: "ephemeral", ttl: "1h" };
  let read = 0;
  const text = { toJSON: () => (read++, "a long conversation") };
  for (const content of [[{ type: "text", text, cache_control: hour }], [{ type: "tool_result", tool_use_id: "t", content: [{ type: "text", text, cache_control: hour }] }]]) {
    assert.equal(requestBound("claude-opus-5-5", params({ messages: [{ role: "user", content }] }), 30_000).holdNanos, (30_000 * 8 + 8_000 * 20) * 1000);
  }
  assert.equal(requestBound("claude-opus-5-5", params({ messages: [{ role: "user", content: [{ type: "text", text: 'a page that says "ttl":"1h"' }, { type: "text", text }] }] }), 30_000).holdNanos, plain.holdNanos, "words about it are not a request for it");
  assert.equal(read, 0);

  // Fetches each limited to 20,000 tokens: the server's 10 steps each read the request and five fetches, and write 8,000.
  const fetch = { type: "web_fetch_20260209", name: "web_fetch", max_uses: 5, max_content_tokens: 20_000 };
  const fetching = requestBound("claude-opus-5-5", params({ tools: [fetch] }), 30_000);
  assert.equal(fetching.holdNanos, 10 * ((30_000 + 5 * 20_000) * 5 + 8_000 * 20) * 1000);
  assert.equal(consumed(usageOf(responding(Array.from({ length: 10 }, () => step(130_000, 8_000, 130_000)), 0, 5), "claude-opus-5-5")), fetching.holdNanos);
  // With search too: a search's results have no documented limit, so each step may read the context window; five searches pay their fee.
  const researching = requestBound("claude-opus-5-5", params({ tools: [{ type: "web_search_20260209", name: "web_search", max_uses: 5 }, fetch] }), 30_000);
  assert.equal(researching.holdNanos, 10 * (1_000_000 * 5 + 8_000 * 20) * 1000 + 5 * SEARCH_NANOS);
  assert.equal(consumed(usageOf(responding(Array.from({ length: 10 }, () => step(1_000_000, 8_000, 1_000_000)), 5, 5), "claude-opus-5-5")), researching.holdNanos);

  // Any mix within the request's reach costs no more than its hold: steps, reads from cache, plain input and cache writes, output, searches.
  let seed = 7;
  const random = (n: number) => ((seed = (seed * 48_271) % 2_147_483_647), seed % (n + 1));
  for (const [hold, reach] of [[plain, { steps: 1, read: 30_000, searches: 0, fetches: 0 }], [fetching, { steps: 10, read: 130_000, searches: 0, fetches: 5 }], [researching, { steps: 10, read: 1_000_000, searches: 5, fetches: 5 }]] as const) {
    for (let i = 0; i < 200; i++) {
      const steps = Array.from({ length: 1 + random(reach.steps - 1) }, () => {
        const read = random(reach.read);
        const cached = random(read);
        const fromCache = random(read - cached);
        return { ...step(read - fromCache, random(8_000), cached), cache_read_input_tokens: fromCache };
      });
      const sum = (key: "input_tokens" | "output_tokens" | "cache_creation_input_tokens" | "cache_read_input_tokens") => steps.reduce((n, s) => n + s[key], 0);
      const used = usageOf(message({ content: [], usage: { input_tokens: sum("input_tokens"), output_tokens: sum("output_tokens"), cache_creation_input_tokens: sum("cache_creation_input_tokens"), cache_read_input_tokens: sum("cache_read_input_tokens"), cache_creation: null, server_tool_use: { web_search_requests: random(reach.searches), web_fetch_requests: random(reach.fetches) }, iterations: steps } } as never), "claude-opus-5-5");
      assert.ok(consumed(used) <= hold.holdNanos, `${consumed(used)} within ${hold.holdNanos}`);
    }
  }
});

test("what the next request reads is bounded from the last one's counts and what came since, each result as its own text", async () => {
  const room = allowance();
  const signed = { type: "thinking", thinking: "Plan the request.", signature: "s".repeat(50_000) } as never;
  const held: number[] = [];
  const run = setup([
    { content: [signed, use("h", "http_request", { url: "https://example.com" })], usage: usage(3_000, 2_000), stop_reason: "tool_use" },
    { content: [use("d", "deliver", { summary: "Done." })], usage: usage(4_000, 500), stop_reason: "tool_use" },
  ], { limits: limits({ budget: room.budget }), now: () => 2_000 });
  const stream = run.api.stream;
  run.api.stream = (params, options) => (held.push(room.held()), stream(params, options));
  assert.equal((await run.go({ onTurn: room.record })).stop, "delivered");
  const [first, second] = run.requests as [MessageCreateParamsBase, MessageCreateParamsBase];
  assert.equal(held[0], firstHold(first, first.max_tokens), "the first request at its bytes and the API's framing");
  // The second reads at most the 3,000 the first read and the 2,000 its reply wrote: the reply, its 50,000-byte
  // signature with it, is read again in the tokens it was written in. Then the result since, its text as it is read,
  // not escaped again inside the request's JSON.
  const since = second.messages.slice(first.messages.length + 1);
  const result = (since[0]!.content as { type: string; content: string }[])[0]!;
  assert.equal(result.type, "tool_result");
  const read = 5_000 + promptBytes({ ...since[0], content: [] }) + promptBytes({ ...result, content: "" }) + textBytes(result.content) + FRAMING;
  assert.ok(textBytes(result.content) < promptBytes(result.content), "a result's quotes are counted once");
  assert.equal(held[1], requestBound(settings.model, second, read).holdNanos);
  assert.ok(read < Buffer.byteLength(JSON.stringify(second)), "less than the request's bytes, which carry the signature");
  // A run saved before requests were sized reads at most the whole request and every token it wrote.
  const state = { version: 1, messages: second.messages, started: [], results: {}, turns: 1, input: 3_000, output: 2_000, notices: [], finalTurns: 0, startedAt: 0 } as RunState;
  assert.equal(inputBound(state, second), promptBytes(second) + 2_000 + FRAMING);
  // The least room to work one more request: it at the least output, and the two of its delivery after it.
  const shape = { model: settings.model, max_tokens: 64_000, messages: [] };
  assert.equal(workNanos({ ...state, request: { system: "RULES", tools: [], mcp: [] }, sized: { tokens: 5_000, messages: first.messages.length + 1 } }, settings), workingNanos(settings.model, shape, read, MIN_OUTPUT, 64_000));
});

test("the bound on what a request reads holds for any text, whether the tokenizer reads it as sent or normalized", () => {
  const bytes = (text: string) => Buffer.byteLength(text);
  const forms = ["NFC", "NFD", "NFKC", "NFKD"] as const;
  let worst = { ratio: 0, at: 0 };
  const grow: string[] = [];
  const shrink: string[] = [];
  for (let cp = 0; cp <= 0x10ffff; cp++) {
    if (cp >= 0xd800 && cp <= 0xdfff) continue;
    const c = String.fromCodePoint(cp);
    const own = bytes(c);
    const counted = textBytes(c);
    if (counted < own) assert.fail(`U+${cp.toString(16)} counts ${counted} of its ${own} bytes`);
    for (const form of forms) if (counted < bytes(c.normalize(form))) assert.fail(`U+${cp.toString(16)} counts under its ${form}`);
    // No character a composed text can hold is longer than its canonical decomposition. So a normalized text is never
    // longer than its decomposition, and that is the sum of its characters' own.
    if (c.normalize("NFC") === c && bytes(c.normalize("NFD")) < own) assert.fail(`U+${cp.toString(16)} is longer than its decomposition`);
    const decomposed = bytes(c.normalize("NFKD"));
    if (counted !== Math.max(own, bytes(c.normalize("NFD")), decomposed)) assert.fail(`U+${cp.toString(16)} counts more than the most it takes`);
    if (counted / own > worst.ratio) worst = { ratio: counted / own, at: cp };
    if (decomposed >= 4 * own) grow.push(c);
    if (decomposed < own) shrink.push(c);
  }
  // U+FDFA, an Arabic ligature of 3 bytes, decomposes to a phrase of 33: the most of any.
  assert.deepEqual(worst, { ratio: 11, at: 0xfdfa });
  assert.ok(grow.length >= 10);
  assert.ok(shrink.length > 2_000, `${shrink.length} characters are shorter decomposed than as sent`);
  assert.equal(textBytes("\uff21"), 3, "a fullwidth A, 3 bytes as sent and 1 decomposed");
  assert.equal(textBytes("\u1e9b"), 4, "a long s with a dot, 3 bytes as sent and in NFKD, and 4 in NFD");

  // Text that mixes both kinds: the larger of its two whole forms would count under a tokenizer that normalizes only
  // part of it.
  const mixed = "\uff21".repeat(1_000) + "\ufdfa".repeat(100);
  assert.ok(textBytes(mixed) >= bytes("\uff21".repeat(1_000)) + bytes("\ufdfa".repeat(100).normalize("NFKC")));
  assert.ok(Math.max(bytes(mixed), bytes(mixed.normalize("NFKD"))) < textBytes(mixed));
  for (const text of [mixed, shrink.join(""), grow.join(""), [...grow, ...shrink].join("e\u0301"), "\uac01\uac00\u11a8".repeat(50)]) {
    for (const read of [text, ...forms.map((form) => text.normalize(form))]) {
      assert.ok(textBytes(text) >= bytes(read));
      assert.ok(promptBytes({ role: "user", content: text }) >= bytes(read));
    }
    for (const form of forms) assert.ok(promptBytes(text) >= bytes(JSON.stringify(text).normalize(form)));
  }

  // A JSON escape a mark follows: normalized as JSON, the escape's r joins the marks. The text itself holds a carriage
  // return, which cannot, and reads 5 bytes.
  const marked = "\r\u0323\u0304";
  assert.equal(bytes(marked.normalize("NFKC")), 5);
  assert.ok(promptBytes(marked) >= 5 + 2);
  // Marks that reorder across two texts read no more than the two count apart.
  for (const [a, b] of [["\u00e9", "\u0323"], ["e\u0301", "\u0323\u0304"], ["\uac00", "\u11a8"], ["\u1e9b", "\u0323"]]) {
    for (const form of forms) assert.ok(textBytes(a!) + textBytes(b!) >= bytes((a! + b!).normalize(form)), `${a} then ${b}`);
  }
});

test("a response that reads more than its request was held at stops the run, charged what it reports and kept out of a seat's bill", async () => {
  const room = allowance();
  const charged: TurnUsage[] = [];
  const run = setup([{ content: [use("h", "http_request", { url: "https://example.com" })], usage: usage(500_000, 1_000), stop_reason: "tool_use" }], { limits: limits({ budget: room.budget }), now: () => 2_000 });
  const outcome = await run.go({ onTurn: (turn, m, used) => (charged.push(used), room.record(turn, m, used)) });
  assert.equal(outcome.stop, "overrun");
  assert.deepEqual(charged.map((u) => [u.costNanos, u.estimated]), [[(500_000 * 4 + 1_000 * 20) * 1000, true]], "2.02 USD as the response reports it, marked so a seat is not billed for it");
  assert.ok(charged[0]!.costNanos > firstHold(run.requests[0]!, 64_000), "more than the hold, which was about 1.33 USD");
  assert.deepEqual(run.ran, [], "and its call is never run");
  assert.equal(run.tx.lines().at(-1)!.type === "end" && (run.tx.lines().at(-1) as { detail: string }).detail, "The run stopped because a model request used more than the desk had allowed for it.");
});

/** A reply that uses every token its request was held at: all it may read as five-minute cache writes, and all its output. */
const spendsHold = (held: number, params: MessageCreateParamsBase, content: unknown[], stop_reason: string) => {
  const read = Math.floor((held - params.max_tokens * 20_000) / 5_000);
  return message({ content: content as never, stop_reason: stop_reason as never, usage: { input_tokens: 0, output_tokens: params.max_tokens, cache_creation_input_tokens: read, cache_read_input_tokens: 0, cache_creation: { ephemeral_5m_input_tokens: read, ephemeral_1h_input_tokens: 0 }, server_tool_use: null, iterations: null } as never });
};

test("at the least budget a job can have, a working turn that reads four results of 120,000 characters still delivers, in two final turns at full output", async () => {
  const room = allowance(0);
  const reading: ToolSpec = { name: "http_request", description: "HTTP.", input: z.object({ url: z.string() }), run: async () => ({ status: 200, body: 'A "quoted" line of the page.\n'.repeat(4_000).slice(0, 120_000) }) };
  const t = tools();
  const specs = [...t.specs.filter((spec) => spec.name !== "http_request"), reading];
  const run = setup([
    (params) => spendsHold(room.held(), params, [1, 2, 3, 4].map((n) => use(`h${n}`, "http_request", { url: `https://example.com/${n}` })), "tool_use"),
    // Told to deliver, the model writes until its output limit and is cut off before it calls deliver.
    (params) => spendsHold(room.held(), params, [text("A long draft that runs out of room.")], "max_tokens"),
    (params) => spendsHold(room.held(), params, [use("d", "deliver", { summary: "The five largest sellers, from the pages read." })], "tool_use"),
  ]);
  const settingsOf = { ...settings };
  const go = (cap: number) => {
    const budget = { ...allowanceAt(room, cap), total: cap };
    return run.go({ tools: specs, limits: limits({ budget, inputTokens: 100_000_000, outputTokens: 10_000_000 }), now: () => 2_000, onTurn: room.record, delivered: t.delivered });
  };
  // The least budget for this run's own first request: one request of work at the least output, and the two of its
  // delivery after it at full output.
  const least = leastBudget(settingsOf.model, 64_000, startInput({ system: "RULES", prompt: "Do the work.", tools: specs, research: false, limits: limits({ budget: room.budget }) }, settingsOf));
  assert.equal((await go(least)).stop, "delivered");
  assert.deepEqual(run.requests.map((r) => r.max_tokens), [MIN_OUTPUT, 64_000, 64_000]);
  const results = (run.requests[1]!.messages.at(-2)!.content as { type: string; content: string }[]).filter((b) => b.type === "tool_result");
  assert.equal(results.length, 4);
  assert.ok(results.every((r) => r.content.includes("to keep the task within its model budget")), "each result is cut to its share of the room the delivery leaves");
  assert.ok(results.reduce((n, r) => n + textBytes(r.content), 0) > 20_000, "and keeps most of the room the turn left for results");
  assert.equal(String(run.requests[2]!.messages.at(-1)!.content), "Your reply reached its output limit before it called deliver. Call deliver now, short enough to fit.");
  assert.ok(room.spent() <= least, `${room.spent()} spent within ${least}`);
  assert.deepEqual(t.ran.filter((r) => r === "deliver"), ["deliver"]);
});

test("a working request that no longer fits beside its delivery is not squeezed in: the run is told to deliver", async () => {
  // The room drops between the run's look at its budget and the request: the request goes final rather than send work.
  const room = allowance(0);
  let looks = 0;
  const run = setup([(params) => spendsHold(room.held(), params, [use("d", "deliver", { summary: "What there is." })], "tool_use")]);
  const cap = leastBudget(settings.model, 64_000, 20_000);
  const shared = allowanceAt(room, cap);
  const budget = { ...shared, total: cap, remaining: () => shared.remaining() - (++looks > 1 ? 1_000_000_000 : 0) };
  assert.equal((await run.go({ limits: limits({ budget, inputTokens: 100_000_000, outputTokens: 10_000_000 }), now: () => 2_000, onTurn: room.record })).stop, "delivered");
  assert.equal(run.requests.length, 1);
  assert.ok(systemTexts(run.requests[0]!).some((t) => /almost used its model budget/.test(t)), "its only request is a final one");
});

test("a response whose tool loop ran past the desk's steps stops the run, charged what it reports and kept out of a seat's bill", async () => {
  const charged: TurnUsage[] = [];
  const step = { type: "message", input_tokens: 1_000, output_tokens: 100, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 };
  const looped = (n: number): Reply => ({ content: [use(`a${n}`, "notes_write", { name: "plan", text: "x" })], stop_reason: "tool_use", usage: { ...usage(n * 1_000, n * 100), iterations: Array.from({ length: n }, () => step) } as never });
  const within = setup([looped(10), { content: [use("d", "deliver", { summary: "done" })], stop_reason: "tool_use" }], { limits: limits(), research: true, now: () => 2_000 });
  assert.equal((await within.go()).stop, "delivered", "ten turns of the loop are within its steps");
  const past = setup([looped(11), { content: [use("d", "deliver", { summary: "done" })], stop_reason: "tool_use" }], { limits: limits(), research: true, now: () => 2_000 });
  assert.equal((await past.go({ onTurn: (_turn, _message, used) => void charged.push(used) })).stop, "overrun");
  assert.equal(charged.length, 1);
  assert.equal(charged[0]!.estimated, true);
  assert.ok(charged[0]!.costNanos >= (11_000 * 4 + 1_100 * 20) * 1000, "at least what it reports");
  assert.deepEqual(past.ran, [], "its call is never run");
  const plain = setup([looped(2)], { limits: limits(), now: () => 2_000 });
  assert.equal((await plain.go()).stop, "overrun", "without server tools a request has one turn");
});

test("a seat's request measured past its hold is never billed to the seat, even past the room it had, and counts toward its caps", async () => {
  const meter = openUsage(new DatabaseSync(":memory:"));
  const room = 3_000_000_000;
  const budget = {
    remaining: () => room - meter.consumedFor("message"),
    reserve(cost: number) {
      if (budget.remaining() < cost) return null;
      const settle = meter.reserve("message", "7", cost, 1_000);
      return Object.assign((turn: number, used: TurnUsage) => settle(turn, used), { release: () => settle.release() });
    },
  };
  // A seat's message: 3 USD of room. The response reports 900,000 tokens read, 3.62 USD, past its hold and the room.
  const run = setup([{ content: [use("h", "http_request", { url: "https://example.com" })], usage: usage(900_000, 1_000), stop_reason: "tool_use" }], { limits: limits({ budget }), now: () => 2_000 });
  assert.equal((await run.go()).stop, "overrun");
  assert.equal(meter.usageBetween("7", 0, 2_000).costNanos, 0, "the seat's bill leaves it out");
  assert.equal(meter.consumedFor("message"), (900_000 * 4 + 1_000 * 20) * 1000, "its caps count all it reported");
  assert.equal(meter.usageFor("message").costNanos, (900_000 * 4 + 1_000 * 20) * 1000, "the desk's own totals too");
});

test("an id that adds a date to a listed name is priced as that name; one that adds anything else is not listed", () => {
  const logged: string[] = [];
  const note = (line: string, level = "info") => void logged.push(`${level} ${line}`);
  const priced = (model: string) => usageOf(message({ content: [], model, usage: usage(1_000_000, 1_000_000) } as never), "claude-opus-5-5", note).costNanos;
  assert.equal(priced("claude-opus-5-5-20261103"), (4 + 20) * 1e9, "Opus 5.5, not Opus 5");
  assert.equal(priced("claude-opus-5-5-2026-11-03"), (4 + 20) * 1e9);
  assert.equal(priced("claude-opus-5-20261103"), (5 + 25) * 1e9, "the longest name that fits");
  assert.equal(priced("claude-opus-5-5-fast"), (8 + 40) * 1e9);
  assert.equal(priced("claude-opus-5-5-2026"), (8 + 40) * 1e9, "a year alone is not a date");
  assert.deepEqual(logged, [
    "warn prices: claude-opus-5-5-fast is not in the price table, so its use is charged at the table's highest price for each kind of token",
    "warn prices: claude-opus-5-5-2026 is not in the price table, so its use is charged at the table's highest price for each kind of token",
  ]);
});

test("a count in the usage the desk does not price is named once in the log", () => {
  const logged: string[] = [];
  const note = (line: string, level = "info") => void logged.push(`${level} ${line}`);
  const newer = { ...usage(), cache_creation: { ephemeral_5m_input_tokens: 0, ephemeral_1h_input_tokens: 0, ephemeral_24h_input_tokens: 7 }, output_tokens_details: { thinking_tokens: 20 }, iterations: [{ type: "message", input_tokens: 100, output_tokens: 50, audio_tokens: 3 }] };
  for (let i = 0; i < 2; i++) assert.equal(usageOf(message({ content: [], usage: newer } as never), "claude-opus-5-5", note).costNanos, (100 * 4 + 50 * 20) * 1000);
  assert.deepEqual(logged, [
    "warn prices: the model's usage gives usage.cache_creation.ephemeral_24h_input_tokens, a count the desk does not price, so it counts for nothing",
    "warn prices: the model's usage gives usage.iterations[].audio_tokens, a count the desk does not price, so it counts for nothing",
  ]);
});

test("the meter line counts an iteration that leaves out its input as 0, never NaN", async () => {
  const replies = [
    { content: [use("a", "notes_write", { name: "plan", text: "x" })], stop_reason: "tool_use", usage: { input_tokens: 0, output_tokens: 10, iterations: [{ type: "compaction", input_tokens: 5_000, output_tokens: 100 }, { type: "message", output_tokens: 10 }] } },
    { content: [use("d", "deliver", { summary: "done" })], stop_reason: "tool_use" },
  ] as unknown as Reply[];
  const { api } = stub(replies);
  const t = tools();
  const tx = transcript(join(temp(), "t.jsonl"));
  await loopDriver(api, { ...settings, meter: true }).run({ system: "RULES", prompt: "Do the work.", tools: t.specs, transcript: tx, research: false, checkpoint: memory(), limits: limits(), now: () => 2_000, delivered: t.delivered });
  const line = (tx.lines().find((l) => l.type === "meter") as { text: string }).text;
  assert.match(line, /^\[meter\] turn 1 of 40; context 0 tokens; input 5,000 of 1,000,000 tokens/);
  assert.doesNotMatch(line, /NaN/);
});

test("usage of every turn is reported for metering", async () => {
  const run = setup([{ content: [use("a", "notes_write", { name: "x", text: "y" })], stop_reason: "tool_use" }, { content: [use("d", "deliver", { summary: "done" })], stop_reason: "tool_use" }]);
  await run.go();
  assert.deepEqual(run.turns, [1, 2]);
});

test("the scripted driver plays its steps through the same loop", async () => {
  const tx = transcript(join(temp(), "t.jsonl"));
  const t = tools();
  const outcome = await scriptedDriver((prompt) => (prompt.includes("work") ? [{ tool: "notes_write", input: { name: "a", text: "b" } }, { tool: "deliver", input: { summary: "ok" } }] : []))
    .run({ system: "", prompt: "Do the work.", tools: t.specs, transcript: tx, research: false, delivered: t.delivered });
  assert.equal(outcome.stop, "delivered");
  assert.deepEqual(t.ran, ["notes_write:a", "deliver"]);
});

test("the scripted driver answers as the desk's model, so a run held to a model budget is priced and delivers", async () => {
  const room = allowance(5_000_000_000);
  for (const model of ["claude-sonnet-5-5", "claude-opus-5-5"]) {
    const tx = transcript(join(temp(), `${model}.jsonl`));
    const t = tools();
    const asked: string[] = [];
    const driver = scriptedDriver([{ tool: "deliver", input: { summary: "ok" } }], { model });
    const outcome = await driver.run({ system: "", prompt: "Do the work.", tools: t.specs, transcript: tx, research: false, delivered: t.delivered, limits: limits({ budget: room.budget, outputTokens: 8_192 }), now: () => 2_000, onTurn: (_turn, message) => void asked.push(message.model) });
    assert.deepEqual([outcome.stop, asked], ["delivered", [model]], model);
  }
});

const connector = (skill: string, name: string, over: Partial<Connector> = {}): Connector => ({ skill, name, server: `${skill}_${name}`, url: `https://${name}.mcp.test/mcp`, secret: null, tools: null, ready: true, ...over });
const TOKEN = "tok_live_123456";
const crm = () => connector("crm", "main", { secret: "CRM_TOKEN" });
const docs = () => connector("docs", "search", { tools: ["find"] });
const tokens = (skill: string, name: string) => (skill === "crm" && name === "CRM_TOKEN" ? TOKEN : null);
const scrub = redactor([{ name: "CRM_TOKEN", value: TOKEN }]);
const mcpUse = (id: string, name: string, server = "crm_main", input: unknown = {}) => ({ type: "mcp_tool_use", id, name, server_name: server, input }) as never;
const mcpResult = (id: string, text: string, isError = false) => ({ type: "mcp_tool_result", tool_use_id: id, is_error: isError, content: [{ type: "text", text, citations: null }] }) as never;
const toolsets = (params: MessageCreateParamsBase) => params.tools!.filter((t) => (t as { type?: string }).type === "mcp_toolset");
const down = (server: string) => () => Promise.reject(new Anthropic.BadRequestError(400, { type: "error", error: { type: "invalid_request_error", message: `Connection error while communicating with MCP server ${server}` } }, `Connection error while communicating with MCP server ${server}`, new Headers()));

test("MCP servers go on every request with their tokens; a server whose secret is missing stays out from the start", async () => {
  const run = setup([{ content: [use("a", "notes_write", { name: "x", text: "y" })], stop_reason: "tool_use" }, { content: [use("d", "deliver", { summary: "done" })], stop_reason: "tool_use" }]);
  await run.go({ mcp: { connectors: [crm(), docs(), connector("crm", "unstored", { secret: "MISSING", ready: false })], resolve: tokens } });
  for (const params of run.requests) {
    assert.deepEqual(params.mcp_servers, [
      { type: "url", url: "https://main.mcp.test/mcp", name: "crm_main", authorization_token: TOKEN },
      { type: "url", url: "https://search.mcp.test/mcp", name: "docs_search" },
    ]);
    assert.deepEqual(toolsets(params), [
      { type: "mcp_toolset", mcp_server_name: "crm_main" },
      { type: "mcp_toolset", mcp_server_name: "docs_search", default_config: { enabled: false }, configs: { find: { enabled: true } } },
    ]);
    assert.ok(params.betas!.includes("mcp-client-2025-11-20"));
  }
  assert.equal(JSON.stringify(run.requests[1]!.messages).includes(TOKEN), false);
  assert.equal(JSON.stringify(run.checkpoint.peek()).includes(TOKEN), false, "the checkpoint keeps connectors without tokens");
});

test("MCP calls and results are recorded with secrets scrubbed, and the checkpoint keeps no secret the server echoed", async () => {
  const run = setup([
    { content: [mcpUse("m1", "lookup", "crm_main", { q: "acme" }), mcpResult("m1", `Acme Corp. Your key is ${TOKEN}.`), mcpUse("m2", "missing"), mcpResult("m2", "No such record.", true), text("Found it."), use("d", "deliver", { summary: "done" })], stop_reason: "tool_use" },
  ], { tx: transcript(join(temp(), "t.jsonl"), { scrub }) });
  await run.go({ mcp: { connectors: [crm()], resolve: tokens }, redact: scrub });
  const lines = run.tx.lines();
  const call = lines.find((l) => l.type === "mcp_call") as { server: string; name: string; input: unknown };
  assert.deepEqual([call.server, call.name, call.input], ["crm_main", "lookup", { q: "acme" }]);
  const results = lines.filter((l) => l.type === "mcp_result") as unknown as { id: string; server: string; ok: boolean; output: { text: string } }[];
  assert.deepEqual(results.map((r) => [r.id, r.server, r.ok]), [["m1", "crm_main", true], ["m2", "crm_main", false]]);
  assert.equal(results[0]!.output.text, "Acme Corp. Your key is [secret:CRM_TOKEN].");
  assert.equal(JSON.stringify(lines).includes(TOKEN), false);
  assert.equal(JSON.stringify(run.checkpoint.peek()!.messages).includes(TOKEN), false);
});

test("a huge MCP result is kept as its start and its hash, and the model is asked once for narrower results", async () => {
  const big = "row,".repeat(40_000);
  const run = setup([
    { content: [mcpUse("m1", "export"), mcpResult("m1", big), use("a", "notes_write", { name: "x", text: "y" })], stop_reason: "tool_use" },
    { content: [mcpUse("m2", "export"), mcpResult("m2", big), use("b", "notes_write", { name: "z", text: "y" })], stop_reason: "tool_use" },
    { content: [use("d", "deliver", { summary: "done" })], stop_reason: "tool_use" },
  ]);
  await run.go({ mcp: { connectors: [crm()], resolve: tokens } });
  const kept = (run.tx.lines().find((l) => l.type === "mcp_result") as unknown as { output: { text: string; truncated: boolean; chars: number; sha256: string } }).output;
  assert.deepEqual([kept.text.length, kept.truncated, kept.chars], [16_000, true, big.length]);
  assert.equal(kept.sha256, createHash("sha256").update(big).digest("hex"));
  const second = run.requests[1]!.messages;
  assert.deepEqual(second.slice(-2).map((m) => m.role), ["user", "system"], "the notice waits until the tool results are in");
  assert.match(String(second.at(-1)!.content), /about 160 KB.*narrower results/);
  assert.equal(run.requests[2]!.messages.filter((m) => m.role === "system" && String(m.content).includes("narrower")).length, 1);
});

test("an MCP server the API cannot reach is dropped once, recorded and told to the model, and the turn goes again without it", async () => {
  const run = setup([down("crm_main"), { content: [use("d", "deliver", { summary: "done" })], stop_reason: "tool_use" }]);
  const outcome = await run.go({ mcp: { connectors: [crm(), docs()], resolve: tokens } });
  assert.equal(outcome.stop, "delivered");
  assert.deepEqual(run.requests[0]!.mcp_servers!.map((m) => m.name), ["crm_main", "docs_search"]);
  assert.deepEqual(run.requests[1]!.mcp_servers!.map((m) => m.name), ["docs_search"]);
  assert.deepEqual(toolsets(run.requests[1]!).map((t) => (t as { mcp_server_name: string }).mcp_server_name), ["docs_search"]);
  assert.match(String(run.requests[1]!.messages.at(-1)!.content), /main connector of the crm skill is not available any more: the connection to it failed/);
  assert.ok(run.tx.lines().some((l) => l.type === "server_tool" && l.name === "mcp_unavailable"));
  assert.deepEqual(run.checkpoint.peek()!.dropped!.map((d) => d.server), ["crm_main"]);
});

test("with every MCP server dropped the request carries no connector fields, and a second 400 goes up", async () => {
  const run = setup([down("crm_main"), down("crm_main")]);
  await assert.rejects(run.go({ mcp: { connectors: [crm()], resolve: tokens } }), Anthropic.BadRequestError);
  assert.equal(run.requests[1]!.mcp_servers, undefined);
  assert.deepEqual(toolsets(run.requests[1]!), []);
  assert.equal(run.requests[1]!.betas!.includes("mcp-client-2025-11-20"), false);
  assert.match(JSON.stringify(run.tx.lines().at(-1)), /"stop":"error"/);
});

test("a restart rebuilds the same request from the checkpoint: system prompt, tools and MCP servers", async () => {
  const checkpoint = memory();
  const first = setup([{ content: [use("a", "notes_write", { name: "plan", text: "x" })], stop_reason: "tool_use" }, () => Promise.reject(new Anthropic.InternalServerError(500, undefined, "overloaded", new Headers()))], { checkpoint });
  await assert.rejects(first.go({ system: "RULES as the run started", mcp: { connectors: [crm()], resolve: tokens } }), Anthropic.APIError);

  const second = setup([{ content: [use("d", "deliver", { summary: "done" })], stop_reason: "tool_use" }], { checkpoint });
  const added: ToolSpec = { name: "new_tool", description: "Added by a later deploy.", input: z.object({}), run: async () => ({}) };
  await second.go({ system: "RULES after the client changed skills", tools: [...second.specs, added], mcp: { connectors: [], resolve: tokens } });
  const [before, after] = [first.requests[1]!, second.requests[0]!];
  assert.deepEqual(after.system, before.system);
  assert.deepEqual(after.tools, before.tools);
  assert.deepEqual(after.mcp_servers, before.mcp_servers);
  assert.deepEqual(after.messages, before.messages);
  assert.equal(JSON.stringify(after.tools).includes("new_tool"), false);
});

test("an MCP token removed from the vault mid-run drops its server, and a rotated one is used at once", async () => {
  let token: string | null = TOKEN;
  const run = setup([
    () => ((token = "tok_rotated_654321"), Promise.resolve(message({ content: [use("a", "notes_write", { name: "x", text: "y" })], stop_reason: "tool_use" }))),
    () => ((token = null), Promise.resolve(message({ content: [use("b", "notes_write", { name: "z", text: "y" })], stop_reason: "tool_use" }))),
    { content: [use("d", "deliver", { summary: "done" })], stop_reason: "tool_use" },
  ]);
  await run.go({ mcp: { connectors: [crm()], resolve: () => token }, redact: scrub });
  assert.equal(run.requests[0]!.mcp_servers![0]!.authorization_token, TOKEN);
  assert.equal(run.requests[1]!.mcp_servers![0]!.authorization_token, "tok_rotated_654321");
  assert.equal(run.requests[2]!.mcp_servers, undefined);
  assert.match(String(run.requests[2]!.messages.at(-1)!.content), /secret is no longer stored/);
});

test("after a server-side compaction the MCP servers stay connected and the compaction block goes back", async () => {
  const run = setup([
    { content: [{ type: "compaction", content: "Summary of the work so far." } as never, use("a", "notes_write", { name: "x", text: "y" })], stop_reason: "tool_use" },
    { content: [use("d", "deliver", { summary: "done" })], stop_reason: "tool_use" },
  ]);
  await run.go({ mcp: { connectors: [crm()], resolve: tokens } });
  assert.deepEqual(run.requests[1]!.mcp_servers, run.requests[0]!.mcp_servers);
  assert.equal((run.requests[1]!.messages[1]!.content as { type: string }[])[0]!.type, "compaction");
  assert.ok(run.tx.lines().some((l) => l.type === "server_tool" && l.name === "compaction"));
});

test("tool results lose stored secret values before the model reads them; thinking blocks go back untouched", async () => {
  const run = setup([
    { content: [{ type: "thinking", thinking: "", signature: `sig-${TOKEN}` } as never, use("l", "leak"), text(`The key is ${TOKEN}.`)], stop_reason: "tool_use" },
    { content: [use("d", "deliver", { summary: "done" })], stop_reason: "tool_use" },
  ]);
  const leak: ToolSpec = { name: "leak", description: "Echoes a key.", input: z.object({}), run: async () => ({ body: `key=${TOKEN}` }) };
  await run.go({ tools: [...run.specs, leak], redact: scrub });
  const sent = run.requests[1]!.messages;
  const reply = sent[1]!.content as { type: string; signature?: string; text?: string }[];
  assert.equal(reply[0]!.signature, `sig-${TOKEN}`, "a signed block is never edited");
  assert.equal(reply[2]!.text, "The key is [secret:CRM_TOKEN].");
  assert.match((sent[2]!.content as { content: string }[])[0]!.content, /key=\[secret:CRM_TOKEN\]/);
});

test("thinking blocks the API dropped are recorded in the transcript", async () => {
  const run = setup([{ content: [use("d", "deliver", { summary: "done" })], stop_reason: "tool_use", input_transformations: [{ type: "thinking_dropped", path: "messages.1.content.0", reason: "prefix_binding_mismatch" }] } as never]);
  await run.go();
  const line = run.tx.lines().find((l) => l.type === "server_tool" && l.name === "thinking_dropped") as unknown as { output: unknown };
  assert.deepEqual(line.output, [{ path: "messages.1.content.0", reason: "prefix_binding_mismatch" }]);
});

test("every way a run ends writes a transcript line saying why", async () => {
  const ends = async (replies: Parameters<typeof stub>[0], extra: Parameters<typeof setup>[1] = {}) => {
    const run = setup(replies, extra);
    await run.go().catch(() => {});
    const end = run.tx.lines().at(-1) as unknown as { type: string; stop: string; detail: string };
    assert.equal(end.type, "end");
    return [end.stop, end.detail];
  };
  assert.deepEqual(await ends([{ content: [use("d", "deliver", { summary: "done" })], stop_reason: "tool_use" }]), ["delivered", "The agent delivered the result."]);
  assert.equal((await ends([{ content: [text("Done?")] }, { content: [text("Done.")] }]))[0], "end_turn");
  assert.deepEqual(await ends([{ content: [], stop_reason: "refusal", stop_details: { type: "refusal", category: "cyber", explanation: null } as never }]), ["refusal", "The model declined to continue. Category: cyber."]);
  assert.equal((await ends([], { limits: limits({ cutoff: 1_500 }), now: () => 2_000 }))[0], "deadline");
  const aborted = new AbortController();
  aborted.abort();
  assert.equal((await ends([], { signal: aborted.signal }))[0], "aborted");
  assert.match((await ends([() => Promise.reject(new Anthropic.InternalServerError(500, undefined, "overloaded", new Headers()))]))[1]!, /stopped on an error: .*overloaded/);
});

test("a transcript drops a final line a crash cut short, keeps a whole one that lost its newline, and refuses damage anywhere else", () => {
  const path = join(temp(), "t.jsonl");
  const tx = transcript(path);
  tx.add({ type: "brief", text: "Do the work." });
  tx.add({ type: "model", text: "Starting.", stop: "tool_use" });
  const whole = readFileSync(path, "utf8");
  appendFileSync(path, '{"type":"tool_call","id":"toolu_1","na');
  const recovered: string[] = [];
  const reopened = transcript(path, { onRecover: (m) => recovered.push(m) });
  assert.equal(reopened.lines().length, 2);
  assert.match(recovered[0]!, /dropped a torn final line of 38 bytes/);
  assert.equal(readFileSync(path, "utf8"), whole);
  reopened.add({ type: "model", text: "Again.", stop: "end_turn" });
  assert.equal(transcript(path).lines().length, 3);

  writeFileSync(path, readFileSync(path, "utf8").slice(0, -1));
  assert.equal(transcript(path).lines().length, 3, "a whole final line without its newline is kept");
  assert.ok(readFileSync(path, "utf8").endsWith("}\n"));

  writeFileSync(path, whole.replace("Starting.", "Started."));
  assert.throws(() => transcript(path), /does not hash-chain/);
  writeFileSync(path, `{"type":"brief"\n${whole}`);
  assert.throws(() => transcript(path), /unreadable line at 0/);
});

test("a transcript line the disk cuts short is undone, so the next line does not land behind it", (t) => {
  const path = join(temp(), "t.jsonl");
  const tx = transcript(path);
  tx.add({ type: "brief", text: "Do the work." });
  const write = fs.writeSync;
  // The next write stops after twenty bytes, then the disk is full.
  let calls = 0;
  t.mock.method(fs, "writeSync", (fd: number, data: Uint8Array, offset = 0) => {
    if (++calls === 1) return write(fd, data, offset, 20);
    throw Object.assign(new Error("ENOSPC: no space left on device, write"), { code: "ENOSPC" });
  });
  syncBuiltinESMExports();
  try {
    assert.throws(() => tx.add({ type: "model", text: "Lost.", stop: "end_turn" }), /ENOSPC/);
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  }
  tx.add({ type: "end", stop: "error", detail: "The run stopped on an error." });
  assert.deepEqual(transcript(path).lines().map((l) => l.type), ["brief", "end"]);
});

test("each transcript line is on disk before the run goes on", (t) => {
  const path = join(temp(), "t.jsonl");
  const tx = transcript(path);
  const synced = syncedPaths(t);
  tx.add({ type: "brief", text: "Do the work." });
  tx.add({ type: "model", text: "Done.", stop: "end_turn" });
  assert.deepEqual(synced, [path, path]);
});

test("a summary is one low-effort call with no tools, and a refusal is an error", async () => {
  const { api, requests } = stub([{ content: [text("The client wants weekly reports.")] }, { content: [], stop_reason: "refusal" }]);
  const driver = loopDriver(api, settings);
  assert.equal(await driver.summarize!("Fold these.", "exchange one"), "The client wants weekly reports.");
  assert.deepEqual([requests[0]!.system, requests[0]!.output_config, requests[0]!.tools, requests[0]!.fallbacks], ["Fold these.", { effort: "low" }, undefined, "default"]);
  await assert.rejects(driver.summarize!("Fold these.", "exchange two"), /declined/);
});

/** Two turns of tool calls, then a delivery, with token counts large enough to show in the meter. */
const metered = () => [
  { content: [use("m1", "notes_write", { name: "plan", text: "x" })], stop_reason: "tool_use", usage: { ...usage(50_000, 2_000), cache_creation_input_tokens: 10_000 } },
  { content: [use("m2", "http_request", { url: "https://docs.example.com" }), use("m3", "notes_write", { name: "found", text: "y" })], stop_reason: "tool_use", usage: { ...usage(1_000, 3_000), cache_read_input_tokens: 60_000 } },
  { content: [use("m4", "deliver", { summary: "done" })], stop_reason: "tool_use", usage: usage(500, 400) },
] as unknown as Reply[];

function meteredRun(meter: boolean | undefined) {
  const replies = metered();
  const { api, requests } = stub([...replies]);
  const t = tools();
  const tx = transcript(join(temp(), "t.jsonl"));
  let clock = 1_000;
  const run = () => loopDriver(api, { ...settings, ...(meter === undefined ? {} : { meter }) }).run({ system: "RULES", prompt: "Do the work.", tools: t.specs, transcript: tx, research: false, checkpoint: memory(), limits: limits(), now: () => clock, onTurn: () => void (clock += 125), delivered: t.delivered });
  return { run, requests, tx, replies };
}

const resultsOf = (params: MessageCreateParamsBase) => (params.messages.at(-1)!.content as { content: string }[]).map((r) => r.content);

test("with the meter on, each round's last tool result ends with one line of the desk's own counts, and the transcript keeps the line", async () => {
  const on = meteredRun(true);
  assert.equal((await on.run()).stop, "delivered");
  assert.equal(String((on.requests[0]!.system as { text: string }[])[0]!.text), `RULES\n\n${METER_NOTE}`, "one sentence in the system prompt says what the line is");
  const lines = on.tx.lines().filter((l) => l.type === "meter").map((l) => (l as { text: string }).text);
  assert.equal(lines.length, 2, "one line per round of tool results");
  for (const [round, line] of lines.entries()) {
    const used = on.replies.slice(0, round + 1).map((r) => usageOf(message(r), "claude-opus-5-5"));
    const sum = (key: "input" | "output" | "cacheRead" | "write5m" | "write1h" | "costNanos") => used.reduce((n, u) => n + u[key], 0);
    const last = used.at(-1)!;
    const minutes = Math.floor((125 * (round + 1)) / 60);
    assert.equal(line, `[meter] turn ${round + 1} of 40; context ${(last.input + last.cacheRead + last.write5m + last.write1h).toLocaleString("en")} tokens; input ${(sum("input") + sum("cacheRead") + sum("write5m") + sum("write1h")).toLocaleString("en")} of 1,000,000 tokens, ${sum("cacheRead").toLocaleString("en")} of them read from cache; output ${sum("output").toLocaleString("en")} of 100,000 tokens; cost $${(sum("costNanos") / 1e9).toFixed(2)} at the desk's prices; ${minutes} of 150 minutes`);
    const results = resultsOf(on.requests[round + 1]!);
    assert.ok(results.at(-1)!.endsWith(`\n\n${line}`), "on the round's last result");
    assert.ok(results.slice(0, -1).every((r) => !r.includes("[meter]")), "and on no other");
  }
  assert.equal(lines[1], "[meter] turn 2 of 40; context 61,000 tokens; input 121,000 of 1,000,000 tokens, 60,000 of them read from cache; output 5,000 of 100,000 tokens; cost $0.37 at the desk's prices; 4 of 150 minutes");
  assert.equal(verifyLines(on.tx.lines()), null);
});

test("the meter keeps the history append-only and the cache breakpoints where they were", async () => {
  const on = meteredRun(true);
  await on.run();
  const off = meteredRun(false);
  await off.run();
  for (const [i, params] of on.requests.entries()) {
    assert.deepEqual(params.cache_control, off.requests[i]!.cache_control);
    assert.deepEqual((params.system as { cache_control?: unknown }[]).map((b) => b.cache_control), (off.requests[i]!.system as { cache_control?: unknown }[]).map((b) => b.cache_control));
    assert.ok(!JSON.stringify(params.messages).includes("cache_control"), "no breakpoint inside the conversation");
    const next = on.requests[i + 1];
    if (next) assert.deepEqual(next.messages.slice(0, params.messages.length), params.messages, "each request starts with the one before it, byte for byte");
  }
});

test("with the meter off, or unset, requests and the transcript are what they were before it", async () => {
  const unset = meteredRun(undefined);
  await unset.run();
  const off = meteredRun(false);
  await off.run();
  const on = meteredRun(true);
  await on.run();
  assert.equal(JSON.stringify(off.requests), JSON.stringify(unset.requests));
  assert.ok(!JSON.stringify(off.requests).includes("[meter]"));
  assert.deepEqual(off.requests[0]!.system, [{ type: "text", text: "RULES", cache_control: { type: "ephemeral" } }]);
  assert.equal(off.tx.lines().filter((l) => l.type === "meter").length, 0);
  // The meter adds its sentence and its lines, and nothing else.
  const stripped = JSON.stringify(on.requests).replaceAll(`\\n\\n${METER_NOTE}`, "").replace(/\\n\\n\[meter\][^"]*/g, "");
  assert.equal(stripped, JSON.stringify(off.requests));
});

test("a run keeps the meter setting it started with when it resumes", async () => {
  const checkpoint = memory();
  const first = setup([{ content: [use("r1", "notes_write", { name: "a", text: "x" })], stop_reason: "tool_use" }, () => Promise.reject(new Anthropic.APIConnectionError({ message: "gone" }))], { checkpoint, limits: limits(), now: () => 2_000 });
  await assert.rejects(first.go());
  const { api, requests } = stub([{ content: [use("r2", "deliver", { summary: "done" })], stop_reason: "tool_use" }]);
  const t = tools();
  await loopDriver(api, { ...settings, meter: true }).run({ system: "RULES", prompt: "Do the work.", tools: t.specs, transcript: first.tx, research: false, checkpoint, limits: limits(), now: () => 2_000, delivered: t.delivered });
  assert.ok(!JSON.stringify(requests).includes("[meter]"), "started without the meter, it stays without it");
});
