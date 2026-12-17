import { after, test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Anthropic from "@anthropic-ai/sdk";
import { z } from "zod";
import { creditRefusal, deskKeys, keysOut, ModelKeysOut, type DeskKeys } from "../src/deskkey.ts";
import { loopDriver, type MessagesApi, type ModelBudget, type RunLimits } from "../src/model.ts";
import type { TurnUsage } from "../src/prices.ts";
import type { RunState } from "../src/runs.ts";
import type { ToolSpec } from "../src/tools.ts";
import { transcript } from "../src/transcript.ts";

const PRIMARY = `sk-ant-api03-${"p".repeat(90)}AA`;
const BACKUP = `sk-ant-api03-${"b".repeat(90)}AA`;
const MODEL = "claude-opus-5-5";

const dirs: string[] = [];
after(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));
const temp = () => {
  const dir = mkdtempSync(join(tmpdir(), "sa-desk-key-"));
  dirs.push(dir);
  return dir;
};

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", "request-id": "req_test" } });
const refusal = (status: number, type: string, message: string, code?: string) => json(status, { type: "error", error: { type, message, ...(code ? { details: { error_code: code } } : {}) }, request_id: "req_test" });
const NO_CREDIT = () => refusal(400, "invalid_request_error", "Your credit balance is too low to access the Anthropic API. Please go to Plans & Billing to upgrade or purchase credits.");

type Block = { type: "text"; text: string } | { type: "tool_use"; id: string; name: string; input: unknown };

/** A model answer as the Messages API streams it. */
function streamed(content: Block[], { input = 1_000, output = 200 } = {}) {
  const usage = { input_tokens: input, output_tokens: output, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 };
  const events: [string, unknown][] = [
    ["message_start", { type: "message_start", message: { id: "msg_test", type: "message", role: "assistant", model: MODEL, content: [], stop_reason: null, stop_sequence: null, usage: { ...usage, output_tokens: 1 } } }],
    ...content.flatMap((block, index): [string, unknown][] => [
      ["content_block_start", { type: "content_block_start", index, content_block: block.type === "text" ? { type: "text", text: "", citations: null } : { type: "tool_use", id: block.id, name: block.name, input: {} } }],
      ["content_block_delta", { type: "content_block_delta", index, delta: block.type === "text" ? { type: "text_delta", text: block.text } : { type: "input_json_delta", partial_json: JSON.stringify(block.input) } }],
      ["content_block_stop", { type: "content_block_stop", index }],
    ]),
    ["message_delta", { type: "message_delta", delta: { stop_reason: content.some((b) => b.type === "tool_use") ? "tool_use" : "end_turn", stop_sequence: null }, usage }],
    ["message_stop", { type: "message_stop" }],
  ];
  return new Response(events.map(([event, data]) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`).join(""), { headers: { "content-type": "text/event-stream" } });
}

type Answer = (probe: boolean) => Response;

/**
 * Anthropic's API as the desk's keys meet it: each key answers with what the test gives it, told whether the request is
 * the one-token call that confirms a refusal, and every request is kept.
 */
function anthropic(answers: Record<string, Answer>) {
  const sent: { key: string; body: string; probe: boolean; headers: Headers }[] = [];
  const fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
    const headers = new Headers(init?.headers);
    const key = (headers.get("authorization") ?? "").replace(/^Bearer /, "");
    const body = String(init?.body ?? "");
    const parsed = (() => {
      try {
        return JSON.parse(body) as { max_tokens?: number; messages?: { content?: unknown }[] };
      } catch {
        return null;
      }
    })();
    const probe = parsed?.max_tokens === 1 && parsed.messages?.[0]?.content === ".";
    sent.push({ key: key === PRIMARY ? "primary" : key === BACKUP ? "backup" : "other", body, probe, headers });
    const answer = answers[key === PRIMARY ? "primary" : "backup"];
    if (!answer) throw new Error("no answer for this key");
    return answer(probe);
  }) as typeof globalThis.fetch;
  return { fetch, sent, calls: () => sent.filter((s) => !s.probe).map((s) => s.key), probes: () => sent.filter((s) => s.probe).map((s) => s.key) };
}

function keysWith(answers: Record<string, Answer>, { backup = BACKUP as string | null } = {}) {
  const api = anthropic(answers);
  const lines: string[] = [];
  let outs = 0;
  const keys = deskKeys({ primary: PRIMARY, backup, model: MODEL, fetch: api.fetch, log: (message, level) => lines.push(`${level} ${message}`), onOut: () => void outs++ });
  return { keys, ...api, lines, outs: () => outs, answer: (key: "primary" | "backup", next: Answer) => void (answers[key] = next) };
}

const messagesOf = (keys: DeskKeys, retries = 0) => keys.client(retries).beta.messages as unknown as MessagesApi;
const ask = (keys: DeskKeys) => messagesOf(keys).stream({ model: MODEL, max_tokens: 64, messages: [{ role: "user", content: "Say done." }] } as never).finalMessage();
const noKey = (text: string) => assert.ok(!text.includes(PRIMARY) && !text.includes(BACKUP) && !text.includes("p".repeat(40)) && !text.includes("b".repeat(40)), `no key in: ${text.slice(0, 200)}`);

test("a refusal for credit or billing is told from every other refusal, which another key would not change", async () => {
  const said = async (response: Response) => creditRefusal(response);
  assert.equal(await said(NO_CREDIT()), "its credit balance is too low");
  assert.equal(await said(refusal(402, "billing_error", "Payment required.")), "Anthropic refused it over billing");
  assert.equal(await said(refusal(400, "billing_error", "Billing.")), "Anthropic refused it over billing");
  assert.equal(await said(refusal(429, "rate_limit_error", "Monthly usage threshold reached.", "enforced_spend_limit_reached")), "its organization reached its spend limit");
  assert.equal(await said(refusal(429, "rate_limit_error", "Contract limit.", "contract_spend_limit_reached")), "its organization reached its spend limit");
  assert.equal(await said(refusal(403, "billing_error", "Billing.")), "Anthropic refused it over billing");
  for (const other of [
    // Free text is never searched: an error can quote a tool's name or a field the request carried.
    refusal(403, "permission_error", "This organization's billing is disabled."),
    refusal(400, "invalid_request_error", "tools.0.name: 'credit balance' is not a valid name"),
    refusal(400, "invalid_request_error", `${"Your credit balance is too low to access the Anthropic API."} Quoted from the request.`),
    refusal(429, "rate_limit_error", "Rate limited.", "enforced_spend_limit_reached_by_name"),
    refusal(429, "rate_limit_error", "Number of request tokens has exceeded your per-minute rate limit."),
    refusal(529, "overloaded_error", "Overloaded"),
    refusal(400, "invalid_request_error", "max_tokens: Field required"),
    refusal(401, "authentication_error", "invalid x-api-key"),
    refusal(403, "permission_error", "Your API key does not have permission to use the specified resource."),
    json(200, { ok: true }),
    new Response("<html>bad gateway</html>", { status: 400 }),
  ]) assert.equal(await said(other), null);
  // It reads a copy: the response is still whole for the SDK.
  const response = NO_CREDIT();
  await said(response);
  assert.match(await response.text(), /credit balance/);
});

test("a call the primary key cannot pay for goes once more on the backup, and the desk stays there until an operator moves it", async () => {
  const k = keysWith({ primary: NO_CREDIT, backup: () => streamed([{ type: "text", text: "done" }]) });
  const message = await ask(k.keys);
  assert.equal((message.content[0] as { text: string }).text, "done");
  assert.deepEqual(k.calls(), ["primary", "backup"], "the same call, once on each key");
  assert.deepEqual(k.probes(), ["primary"], "after one confirming call on the refused key");
  const [first, second] = k.sent.filter((s) => !s.probe);
  assert.equal(first!.body, second!.body, "word for word");
  const probe = k.sent.find((s) => s.probe)!;
  assert.equal(probe.headers.get("user-agent"), first!.headers.get("user-agent"), "with the SDK's own headers");
  assert.equal(probe.headers.get("anthropic-beta"), null);
  assert.deepEqual(k.keys.view(), { using: "backup", backup: true, spent: { primary: { at: k.keys.view().spent.primary!.at, why: "its credit balance is too low" }, backup: null }, out: false });
  const [alert] = k.keys.alerts();
  assert.equal(alert!.kind, "model_key_backup");
  assert.match(alert!.detail, /backup Anthropic API key: its primary key was refused at .* \(its credit balance is too low\)\. Add credit .* ops model-key primary/);
  assert.match(k.lines.join("\n"), /^warn model: the desk's primary Anthropic API key was refused \(its credit balance is too low\), so its model calls now go out on the backup key/m);

  // Later calls go straight to the backup, the primary untried.
  await ask(k.keys);
  assert.deepEqual(k.calls(), ["primary", "backup", "backup"]);
  assert.equal(k.outs(), 0);

  // An operator says the primary has credit; it has not, so the call goes once more on the backup, as the first did.
  k.keys.use("primary");
  assert.equal((await ask(k.keys)).content.length, 1);
  assert.deepEqual(k.calls().slice(-2), ["primary", "backup"]);
  assert.equal(k.keys.view().using, "backup");
  for (const line of [...k.lines, ...k.keys.alerts().map((a) => a.detail), JSON.stringify(k.keys.view())]) noKey(line);
});

test("a refusal the confirming call does not repeat moves nothing", async () => {
  // Refused once for credit, then the one-token call goes through: the key has credit, and the caller sees the refusal.
  const k = keysWith({ primary: (probe) => (probe ? json(200, { type: "message", content: [], usage: { input_tokens: 1, output_tokens: 1 } }) : NO_CREDIT()), backup: () => streamed([{ type: "text", text: "done" }]) });
  await assert.rejects(ask(k.keys), (error: unknown) => error instanceof Anthropic.BadRequestError);
  assert.deepEqual([k.calls(), k.probes()], [["primary"], ["primary"]]);
  assert.deepEqual(k.keys.view().spent, { primary: null, backup: null });
  assert.deepEqual(k.keys.alerts(), []);
});

test("a rate limit or an overload stays on the key it came from", async () => {
  const k = keysWith({ primary: () => refusal(429, "rate_limit_error", "Rate limited."), backup: () => streamed([{ type: "text", text: "done" }]) });
  await assert.rejects(ask(k.keys), (error: unknown) => error instanceof Anthropic.RateLimitError);
  assert.deepEqual(k.calls(), ["primary"]);
  assert.deepEqual(k.probes(), []);
  assert.equal(k.keys.view().using, "primary");
  assert.deepEqual(k.keys.alerts(), []);
});

/**
 * The agent loop on the desk's keys under a model allowance, as the live desk runs it, with every hold counted. `cap` is
 * the allowance, and `job` says it is the task's whole budget, as a job's or a run's is and a seat's is not.
 */
function boundedRun(keys: DeskKeys, { cap = 8_000_000_000, job = false, wait }: { cap?: number; job?: boolean; wait?: (seconds: number) => Promise<void> } = {}) {
  const held = { reserved: 0, settled: [] as TurnUsage[], released: 0, sizes: [] as number[], open: 0 };
  const left = () => cap - held.open - held.settled.reduce((sum, used) => sum + used.costNanos, 0);
  const budget: ModelBudget = {
    ...(job ? { total: cap } : {}),
    remaining: left,
    reserve(cost) {
      if (cost > left()) return null;
      held.reserved++;
      held.sizes.push(cost);
      held.open += cost;
      let open = true;
      const free = () => {
        assert.ok(open, "a hold is settled or released once");
        open = false;
        held.open -= cost;
      };
      return Object.assign((_turn: number, used: TurnUsage) => (free(), void held.settled.push(used)), { release: () => (free(), void held.released++) });
    },
  };
  let delivered = false;
  const tools: ToolSpec[] = [{ name: "deliver", description: "Deliver.", input: z.object({ summary: z.string() }), run: async () => ((delivered = true), { delivered: true }) }];
  let state: RunState | null = null;
  const limits: RunLimits = { turns: 40, inputTokens: 1_000_000, outputTokens: 100_000, startedAt: 1_000, cutoff: 10_000, wrapUpAt: 8_200, deadline: null, budget };
  const turns: number[] = [];
  const run = () => loopDriver(messagesOf(keys), { model: MODEL, effort: "high", maxTokens: 8_192, compactAt: 150_000 }).run({
    system: "RULES",
    prompt: "Do the work.",
    tools,
    transcript: transcript(join(temp(), "t.jsonl")),
    research: false,
    checkpoint: { load: () => (state ? structuredClone(state) : null), save: (next) => void (state = structuredClone(next)) },
    limits,
    now: () => 2_000,
    delivered: () => delivered,
    onTurn: (turn) => turns.push(turn),
    ...(wait ? { wait } : {}),
  });
  return { run, held, turns, left, state: () => state };
}

test("a run's turn the primary cannot pay for is answered on the backup and metered once", async () => {
  const k = keysWith({ primary: NO_CREDIT, backup: () => streamed([{ type: "tool_use", id: "toolu_1", name: "deliver", input: { summary: "Done." } }], { input: 1_200, output: 300 }) });
  const r = boundedRun(k.keys);
  const outcome = await r.run();
  assert.equal(outcome.stop, "delivered");
  assert.deepEqual(k.calls(), ["primary", "backup"]);
  assert.equal(r.held.reserved, 1, "one hold for the turn");
  assert.equal(r.held.released, 0);
  assert.equal(r.held.settled.length, 1, "settled once, with the backup's answer");
  assert.deepEqual([r.held.settled[0]!.input, r.held.settled[0]!.output], [1_200, 300]);
});

test("with no key left a run stops before its next call, frees its hold, and the desk is told once", async () => {
  const k = keysWith({ primary: NO_CREDIT, backup: () => refusal(402, "billing_error", "Payment required.") });
  const r = boundedRun(k.keys);
  const stopped = await r.run().then(() => null, (error: unknown) => error);
  assert.ok(stopped instanceof ModelKeysOut && keysOut(stopped), "the run waits for a key; it did not end");
  assert.deepEqual(k.calls(), ["primary", "backup"]);
  assert.deepEqual(k.probes(), ["primary", "backup"]);
  assert.deepEqual([r.held.reserved, r.held.released, r.held.settled.length], [1, 1, 0], "nothing was charged, so nothing is held or metered");
  assert.equal(k.outs(), 1);
  assert.equal(k.keys.out(), true);
  const [alert] = k.keys.alerts();
  assert.equal(alert!.kind, "model_keys_out");
  assert.match(alert!.detail, /^The desk has no Anthropic API key with credit: its primary key was refused at .*, and its backup key was refused at .*\. It paused itself .* work under way waits for a key without failing\. Add credit, run ops model-key primary or ops model-key backup, then ops resume\.$/);
  assert.match(k.lines.join("\n"), /^error model: the desk's backup Anthropic API key was refused \(Anthropic refused it over billing\), and no other key of the desk has credit: the desk takes no new work/m);

  // Nothing is sent while no key has credit, a run without an allowance included.
  const again = await loopDriver(messagesOf(k.keys), { model: MODEL, effort: "high", maxTokens: 8_192, compactAt: 150_000 }).run({ system: "RULES", prompt: "Do the work.", tools: [], transcript: transcript(join(temp(), "t.jsonl")), research: false, checkpoint: { load: () => null, save: () => {} } }).then(() => null, (error: unknown) => error);
  assert.ok(keysOut(again));
  assert.equal(k.sent.length, 4, "no request left the desk");
  assert.equal(k.outs(), 1, "told once");

  // An operator restores the backup: the desk is on it, with the primary still out.
  assert.deepEqual(k.keys.use("backup").out, false);
  assert.deepEqual(k.keys.alerts().map((a) => a.kind), ["model_key_backup"]);
  for (const line of [...k.lines, alert!.detail]) noKey(line);
});

const DELIVER: Block[] = [{ type: "tool_use", id: "toolu_1", name: "deliver", input: { summary: "Done." } }];

test("a job's model budget pays for a turn moved to the backup once, also when the backup is busy first", async () => {
  let busy = 1;
  const waits: number[] = [];
  const k = keysWith({ primary: NO_CREDIT, backup: () => (busy-- > 0 ? refusal(529, "overloaded_error", "Overloaded.") : streamed(DELIVER, { input: 1_200, output: 300 })) });
  const r = boundedRun(k.keys, { job: true, wait: async (seconds) => void waits.push(seconds) });
  assert.equal((await r.run()).stop, "delivered");
  assert.deepEqual(k.calls(), ["primary", "backup", "backup"], "the wait goes back to the backup, never to the spent key");
  assert.equal(waits.length, 1);
  assert.deepEqual([r.held.reserved, r.held.released, r.held.settled.length], [2, 1, 1], "let go while it waits, taken again, settled once");
  assert.equal(r.held.sizes[0], r.held.sizes[1], "at the same size");
  assert.equal(r.held.open, 0);
  assert.equal(r.left(), 8_000_000_000 - r.held.settled[0]!.costNanos, "charged the one answer alone");
});

test("a job stopped for want of a key on its way to deliver keeps the room left for its delivery, and then sends what it would have sent", async () => {
  // Too little room for another turn of work beside the delivery, so the run is told to deliver at once.
  const cap = 400_000_000;
  const sound = keysWith({ primary: () => streamed(DELIVER), backup: () => streamed(DELIVER) });
  const plain = boundedRun(sound.keys, { cap, job: true });
  assert.equal((await plain.run()).stop, "delivered");

  const k = keysWith({ primary: NO_CREDIT, backup: () => streamed(DELIVER) }, { backup: null });
  const r = boundedRun(k.keys, { cap, job: true });
  for (let i = 0; i < 3; i++) assert.ok(keysOut(await r.run().then(() => null, (error: unknown) => error)));
  assert.deepEqual([r.held.open, r.left(), r.held.settled.length], [0, cap, 0], "nothing is held or charged while it waits");
  assert.equal(r.state()!.finalTurns, 0, "and no final turn is spent");
  k.answer("primary", () => streamed(DELIVER));
  k.keys.use("primary");
  assert.equal((await r.run()).stop, "delivered");
  const body = k.sent.filter((s) => !s.probe).at(-1)!.body;
  assert.match(body, /Only deliver is accepted from here on/);
  assert.equal(body, sound.sent.at(-1)!.body, "the same request, at the same output");
  assert.deepEqual([r.held.sizes.at(-1), r.left()], [plain.held.sizes[0], plain.left()]);
});

test("a desk with no backup key is out once its key is refused, and says it has no backup", async () => {
  const k = keysWith({ primary: NO_CREDIT }, { backup: null });
  await assert.rejects(ask(k.keys), (error: unknown) => keysOut(error));
  assert.deepEqual(k.calls(), ["primary"]);
  assert.equal(k.outs(), 1);
  assert.match(k.keys.alerts()[0]!.detail, /its primary key was refused at .*, and no backup key is set\. .* run ops model-key primary, then ops resume\.$/);
  assert.throws(() => k.keys.use("backup"), /no backup key/);
  // The same key twice is no backup.
  const same = deskKeys({ primary: PRIMARY, backup: PRIMARY, model: MODEL, log: () => {} });
  assert.equal(same.view().backup, false);
});
