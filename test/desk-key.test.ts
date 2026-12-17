import { after, test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Anthropic from "@anthropic-ai/sdk";
import { z } from "zod";
import { DEV_PRICES, loadConfig } from "../src/config.ts";
import { creditRefusal, deskKeys, keysOut, ModelKeysOut, type DeskKeys } from "../src/deskkey.ts";
import { loopDriver, type MessagesApi, type ModelBudget, type RunLimits } from "../src/model.ts";
import type { TurnUsage } from "../src/prices.ts";
import type { RunState } from "../src/runs.ts";
import type { ToolSpec } from "../src/tools.ts";
import { transcript } from "../src/transcript.ts";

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

/** What a key answers a call with; `probe` for the one-token call that asks whether it can pay. */
type Answer = (probe: boolean) => Response | Promise<Response>;
const OK = () => json(200, { id: "msg", type: "message", role: "assistant", model: MODEL, content: [], stop_reason: "end_turn", stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } });

/**
 * Anthropic's API as the desk's keys meet it, each key under its position: it answers with what the test gives it, the
 * models endpoint with a model unless `models` says otherwise, and every request is kept.
 */
function keysWith(answers: Answer[], { models = {}, at = { now: 1_800_000_000 } }: { models?: Record<number, () => Response>; at?: { now: number } } = {}) {
  const sent: { key: number; body: string; kind: "call" | "probe" | "model"; headers: Headers }[] = [];
  const value = (position: number) => `sk-ant-api03-${String(position).repeat(90)}AA`;
  const fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    const headers = new Headers(init?.headers);
    const key = Number(/^sk-ant-api03-(\d)/.exec(headers.get("x-api-key") ?? (headers.get("authorization") ?? "").replace(/^Bearer /, ""))?.[1]);
    const body = String(init?.body ?? "");
    const model = /\/v1\/models\//.test(String(url));
    const probe = !model && (JSON.parse(body) as { max_tokens?: number }).max_tokens === 1;
    sent.push({ key, body, kind: model ? "model" : probe ? "probe" : "call", headers });
    if (model) return models[key]?.() ?? json(200, { type: "model", id: MODEL, display_name: "Claude", created_at: "2026-06-01T00:00:00Z" });
    return answers[key - 1]!(probe);
  }) as typeof globalThis.fetch;
  const lines: string[] = [];
  let outs = 0;
  const keys = deskKeys({ primary: value(1), backups: answers.slice(1).map((_, i) => value(i + 2)), model: MODEL, fetch, now: () => at.now, log: (message, level) => lines.push(`${level} ${message}`), onOut: () => void outs++ });
  const of = (kind: string) => () => sent.filter((x) => x.kind === kind).map((x) => x.key);
  const refused = () => keys.view().keys.filter((k) => k.refused).map((k) => k.position);
  return { keys, sent, calls: of("call"), probes: of("probe"), asked: of("model"), lines, refused, outs: () => outs, at, models, answer: (position: number, next: Answer) => void (answers[position - 1] = next) };
}
const DONE = () => streamed([{ type: "text", text: "done" }]);
const BUSY = () => refusal(529, "overloaded_error", "Overloaded.");
const UNKNOWN = () => refusal(401, "authentication_error", "invalid x-api-key");

const messagesOf = (keys: DeskKeys, retries = 0) => keys.client(retries).beta.messages as unknown as MessagesApi;
const ask = (keys: DeskKeys) => messagesOf(keys).stream({ model: MODEL, max_tokens: 64, messages: [{ role: "user", content: "Say done." }] } as never).finalMessage();
const noKey = (text: string) => assert.doesNotMatch(text, /sk-ant|(\d)\1{11}/, `no part of a key in: ${text.slice(0, 200)}`);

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

test("a call the first key cannot pay for goes once more on the next, and later calls go straight there", async () => {
  const k = keysWith([NO_CREDIT, DONE]);
  const message = await ask(k.keys);
  assert.equal((message.content[0] as { text: string }).text, "done");
  assert.deepEqual([k.calls(), k.probes()], [[1, 2], [1]], "the same call, once on each key, after one confirming call on the refused one");
  const [first, second] = k.sent.filter((x) => x.kind === "call");
  assert.equal(first!.body, second!.body, "word for word");
  assert.equal(k.sent.find((x) => x.kind === "probe")!.headers.get("user-agent"), first!.headers.get("user-agent"), "each as the SDK sends it");
  assert.deepEqual(k.keys.view(), { using: 2, keys: [{ position: 1, refused: { kind: "credit", why: "its credit balance is too low", at: k.at.now } }, { position: 2, refused: null }], out: false });
  assert.match(k.lines.join("\n"), /^warn model: the desk's Anthropic API key 1 of 2 was refused \(its credit balance is too low\), so its model calls now go out on key 2\.$/m);
  await ask(k.keys);
  assert.deepEqual(k.calls(), [1, 2, 2]);
  assert.equal(k.outs(), 0);
  for (const line of [...k.lines, ...k.keys.alerts().map((a) => a.detail), JSON.stringify(k.keys.view())]) noKey(line);
});

test("five keys are used in order, the operator is told of each move and when one is left, and with all spent the work waits", async () => {
  const k = keysWith([DONE, DONE, DONE, DONE, DONE]);
  const kinds = () => k.keys.alerts().map((a) => `${a.kind} ${a.key}`);
  const seen: string[][] = [kinds()];
  for (let spent = 1; spent <= 4; spent++) {
    k.answer(spent, NO_CREDIT);
    await ask(k.keys);
    assert.deepEqual(k.calls().slice(-2), [spent, spent + 1]);
    assert.equal(k.keys.view().using, spent + 1);
    seen.push(kinds());
  }
  assert.deepEqual(seen, [[], ["model_key_moved model-key:2"], ["model_key_moved model-key:3"], ["model_key_moved model-key:4"], ["model_key_last model-key-last:5"]]);
  assert.match(k.keys.alerts()[0]!.detail, /^Only key 5 of the desk's 5 Anthropic API keys can be used: key 1 was refused at .* \(its credit balance is too low\); key 2 was refused/);
  k.answer(5, NO_CREDIT);
  await assert.rejects(ask(k.keys), (error: unknown) => keysOut(error));
  assert.deepEqual([k.keys.out(), k.outs(), k.keys.view().using, kinds()], [true, 1, null, ["model_keys_out model-keys"]]);
  const before = k.sent.length;
  await assert.rejects(ask(k.keys), (error: unknown) => keysOut(error));
  assert.equal(k.sent.length, before, "nothing is sent while none can pay");
  for (const line of [...k.lines, ...k.keys.alerts().map((a) => a.detail), JSON.stringify(k.keys.view())]) noKey(line);
});

test("a spent key is tried once a day, and once it answers new calls go back to it while a call under way stays where it is", async () => {
  const k = keysWith([NO_CREDIT, DONE, DONE]);
  await k.keys.tick();
  await ask(k.keys);
  k.answer(2, NO_CREDIT);
  await ask(k.keys);
  assert.equal(k.keys.view().using, 3);
  const probes = k.probes().length;
  k.at.now += 86_000;
  await k.keys.tick();
  assert.equal(k.probes().length, probes, "not before the day is up");

  // The month turns: the first key has credit again, the second has not. A call is out on the third as that is found.
  k.answer(1, (probe) => (probe ? OK() : DONE()));
  let release = () => {};
  const gate = new Promise<void>((resolve) => (release = resolve));
  k.answer(3, async () => (await gate, NO_CREDIT()));
  const underWay = ask(k.keys).then(() => null, (error: unknown) => error);
  k.at.now += 600;
  await k.keys.tick();
  assert.deepEqual(k.probes().slice(probes), [1, 2], "each spent key, one call each");
  assert.deepEqual([k.keys.view().using, k.refused()], [1, [2]]);
  assert.match(k.lines.at(-1)!, /^info model: Anthropic takes the desk's API key 1 of 3 again, so new model calls go out on key 1\.$/);
  await ask(k.keys);
  assert.equal(k.calls().at(-1), 1, "a new call goes out on the earliest key that works");
  release();
  assert.ok(keysOut(await underWay), "the call under way never moves back: its work waits and starts again");
  assert.deepEqual(k.calls().filter((key) => key === 1).length, 2, "the refused first try, and the new call");

  // The operator asks for one now: still dry, then not.
  assert.deepEqual((await k.keys.retry(2)).using, 1);
  assert.deepEqual(k.refused(), [2, 3]);
  k.answer(2, OK);
  await k.keys.retry(2);
  assert.deepEqual(k.refused(), [3]);
  await assert.rejects(k.keys.retry(9), /The desk has 3 model keys\./);
});

test("a key Anthropic does not take is found at the first check, passed over for the others, and used again once it is taken", async () => {
  const k = keysWith([DONE, UNKNOWN, DONE], { models: { 2: UNKNOWN } });
  await k.keys.tick();
  assert.deepEqual(k.asked().sort(), [1, 2, 3], "every key is asked about, for free");
  assert.deepEqual([k.probes(), k.refused(), k.keys.view().using], [[], [2], 1]);
  assert.deepEqual(k.keys.alerts().map((a) => [a.kind, a.detail]), [["model_key_refused", k.keys.alerts()[0]!.detail]]);
  assert.match(k.keys.alerts()[0]!.detail, /^The desk cannot move to its Anthropic API key 2 of 3: key 2 was refused at .* \(Anthropic does not accept it\)\. Its other keys are not affected\.$/);
  k.answer(1, NO_CREDIT);
  await ask(k.keys);
  assert.deepEqual(k.calls(), [1, 3], "never on the bad one");
  assert.deepEqual(k.keys.alerts().map((a) => a.kind), ["model_key_last"]);
  delete k.models[2];
  k.answer(2, DONE);
  await k.keys.tick();
  assert.deepEqual(k.refused(), [1, 2], "asked again only every ten minutes");
  k.at.now += 600;
  await k.keys.tick();
  assert.deepEqual([k.refused(), k.keys.view().using], [[1], 2]);
});

test("a key refused as a call goes out is told from a request the key may not make", async () => {
  // The key stops being taken between two checks: the call moves on, and the models endpoint confirms it.
  const gone = keysWith([UNKNOWN, DONE], { models: { 1: UNKNOWN } });
  await ask(gone.keys);
  assert.deepEqual([gone.calls(), gone.asked(), gone.refused()], [[1, 2], [1], [1]]);
  // The key is fine and the request is not: the caller hears it, and nothing moves.
  const k = keysWith([() => refusal(403, "permission_error", "Not this feature."), DONE]);
  await assert.rejects(ask(k.keys), (error: unknown) => error instanceof Anthropic.PermissionDeniedError);
  assert.deepEqual([k.calls(), k.refused()], [[1], []]);
  // None is taken: as with no credit, the desk is out.
  const none = keysWith([UNKNOWN, UNKNOWN], { models: { 1: UNKNOWN, 2: UNKNOWN } });
  await none.keys.tick();
  assert.deepEqual([none.keys.out(), none.outs(), none.calls()], [true, 1, []], "found before any work is routed to them");
});

test("a key is marked only on a second word: no answer makes the work wait, and a call that goes through sends it once more", async () => {
  for (const silent of [() => refusal(429, "rate_limit_error", "Slow down."), BUSY, () => refusal(500, "api_error", "Error."), () => Promise.reject(new TypeError("fetch failed"))] as Answer[]) {
    const k = keysWith([(probe) => (probe ? silent(true) : NO_CREDIT()), DONE]);
    await assert.rejects(ask(k.keys), (error: unknown) => keysOut(error));
    assert.deepEqual([k.calls(), k.refused(), k.keys.out()], [[1], [], false], "not spent, and not sent elsewhere on a guess");
    assert.match(k.keys.alerts()[0]!.detail, /^Anthropic refused a call on the desk's API key 1 of 2 at .* and has not confirmed/);
    k.answer(1, DONE);
    await ask(k.keys);
    assert.deepEqual(k.keys.alerts(), [], "and it is over once a call is answered");
  }
  let refusals = 1;
  const passing = keysWith([(probe) => (probe ? OK() : refusals-- > 0 ? NO_CREDIT() : DONE()), DONE]);
  await ask(passing.keys);
  assert.deepEqual([passing.calls(), passing.probes(), passing.refused()], [[1, 1], [1], []], "the key can pay, so the call is sent on it once more");
  // It pays for one token, and refuses the same call for credit again: it cannot pay for the desk's work, so the call
  // moves on, and the desk with it, rather than waiting on it for good.
  const stubborn = keysWith([(probe) => (probe ? OK() : NO_CREDIT()), DONE]);
  await ask(stubborn.keys);
  assert.deepEqual([stubborn.calls(), stubborn.probes(), stubborn.refused(), stubborn.keys.view().using], [[1, 1, 2], [1], [1], 2]);
  assert.match(stubborn.keys.view().keys[0]!.refused!.why, /refused the call for credit twice, though a one-token call went through/);
  assert.deepEqual(stubborn.keys.alerts().map((a) => a.kind), ["model_key_last"]);
  // The same refused for its access, which the models endpoint denies again: that one waits, as before.
  const silent = keysWith([(probe) => (probe ? BUSY() : NO_CREDIT()), DONE]);
  await assert.rejects(ask(silent.keys), (error: unknown) => keysOut(error));
  assert.match(silent.keys.alerts()[0]!.detail, / The work waits and is tried again every 30 seconds\. /);
});

test("a call refused on a key that another call has settled meanwhile moves on without asking about it again", async () => {
  let release = () => {};
  const gate = new Promise<void>((resolve) => (release = resolve));
  let n = 0;
  const k = keysWith([(probe) => (!probe && n++ === 0 ? gate.then(NO_CREDIT) : NO_CREDIT()), DONE]);
  const slow = ask(k.keys);
  while (n === 0) await new Promise((resolve) => setImmediate(resolve));
  await ask(k.keys);
  release();
  await slow;
  assert.deepEqual(k.probes(), [1], "the second refusal finds the key marked already");
  assert.deepEqual(k.calls(), [1, 1, 2, 2]);
});

test("a rate limit or an overload stays on the key it came from", async () => {
  const k = keysWith([() => refusal(429, "rate_limit_error", "Rate limited."), DONE]);
  await assert.rejects(ask(k.keys), (error: unknown) => error instanceof Anthropic.RateLimitError);
  assert.deepEqual([k.calls(), k.probes(), k.refused(), k.keys.alerts()], [[1], [], [], []]);
});

test("a repeated key counts once, and more than four after the first are left out", () => {
  const lines: string[] = [];
  const key = (n: number) => `sk-ant-api03-${String(n).repeat(90)}AA`;
  const keys = deskKeys({ primary: key(1), backups: [key(1), ...[2, 3, 4, 5, 6].map(key)], model: MODEL, log: (line) => lines.push(line) });
  assert.equal(keys.view().keys.length, 5);
  assert.deepEqual(lines, ["SA_ANTHROPIC_API_KEY_BACKUP repeats a key the desk already has. Each key counts once.", "SA_ANTHROPIC_API_KEY_BACKUP holds more than 4 keys. The desk uses the first 4."]);
  assert.deepEqual(loadConfig({ ...DEV_PRICES, SA_DEV: "1", SA_PUBLIC_URL: "http://desk.test", SA_ANTHROPIC_API_KEY_BACKUP: ` ${key(2)}, ${key(3)},` }).model.backupKeys, [key(2), key(3)]);
  assert.deepEqual(loadConfig({ ...DEV_PRICES, SA_DEV: "1", SA_PUBLIC_URL: "http://desk.test", SA_ANTHROPIC_API_KEY_BACKUP: "" }).model.backupKeys, []);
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
  const tx = transcript(join(temp(), "t.jsonl"));
  const run = () => loopDriver(messagesOf(keys), { model: MODEL, effort: "high", maxTokens: 8_192, compactAt: 150_000 }).run({
    system: "RULES",
    prompt: "Do the work.",
    tools,
    transcript: tx,
    research: false,
    checkpoint: { load: () => (state ? structuredClone(state) : null), save: (next) => void (state = structuredClone(next)) },
    limits,
    now: () => 2_000,
    delivered: () => delivered,
    onTurn: (turn) => turns.push(turn),
    ...(wait ? { wait } : {}),
  });
  return { run, held, turns, left, state: () => state, tx };
}

test("a run's turn the first key cannot pay for is answered on the next and metered once", async () => {
  const k = keysWith([NO_CREDIT, () => streamed([{ type: "tool_use", id: "toolu_1", name: "deliver", input: { summary: "Done." } }], { input: 1_200, output: 300 })]);
  const r = boundedRun(k.keys);
  const outcome = await r.run();
  assert.equal(outcome.stop, "delivered");
  assert.deepEqual(k.calls(), [1, 2]);
  assert.equal(r.held.reserved, 1, "one hold for the turn");
  assert.equal(r.held.released, 0);
  assert.equal(r.held.settled.length, 1, "settled once, with the backup's answer");
  assert.deepEqual([r.held.settled[0]!.input, r.held.settled[0]!.output], [1_200, 300]);
});

test("with no key left a run stops before its next call, frees its hold, and the desk is told once", async () => {
  const k = keysWith([NO_CREDIT, () => refusal(402, "billing_error", "Payment required.")]);
  const r = boundedRun(k.keys);
  const stopped = await r.run().then(() => null, (error: unknown) => error);
  assert.ok(stopped instanceof ModelKeysOut && keysOut(stopped), "the run waits for a key; it did not end");
  assert.deepEqual([k.calls(), k.probes()], [[1, 2], [1, 2]]);
  assert.deepEqual([r.held.reserved, r.held.released, r.held.settled.length], [1, 1, 0], "nothing was charged, so nothing is held or metered");
  assert.equal(k.outs(), 1);
  assert.match(k.lines.join("\n"), /^error model: the desk's Anthropic API key 2 of 2 was refused \(Anthropic refused it over billing\), and no other key of the desk can be used: the desk takes no new work/m);

  // Nothing is sent while no key can pay, a run without an allowance included.
  const again = await loopDriver(messagesOf(k.keys), { model: MODEL, effort: "high", maxTokens: 8_192, compactAt: 150_000 }).run({ system: "RULES", prompt: "Do the work.", tools: [], transcript: transcript(join(temp(), "t.jsonl")), research: false, checkpoint: { load: () => null, save: () => {} } }).then(() => null, (error: unknown) => error);
  assert.ok(keysOut(again));
  assert.deepEqual([k.sent.length, k.outs()], [4, 1], "no request left the desk, and it is told once");
});

test("a refusal with no answer to its check holds a bounded run, which neither ends nor keeps its hold, and its record says only that it paused", async () => {
  const k = keysWith([(probe) => (probe ? BUSY() : NO_CREDIT()), DONE]);
  const r = boundedRun(k.keys, { job: true });
  for (let i = 0; i < 3; i++) assert.ok(keysOut(await r.run().then((outcome) => outcome, (error: unknown) => error)), "held, where it ended as unmetered");
  assert.deepEqual([r.held.open, r.held.settled.length], [0, 0]);
  const said = r.tx.lines().filter((l) => l.type === "end");
  assert.deepEqual(said.map((l) => [l.stop, l.detail]), [["paused", "The desk paused this run here."]], "said once, however often it is tried");
  assert.doesNotMatch(JSON.stringify(r.tx.lines()), /credit|Anthropic|API key|billing/i, "the record can be public: it never says why");
  k.answer(1, () => streamed(DELIVER));
  assert.equal((await r.run()).stop, "delivered");
});

const DELIVER: Block[] = [{ type: "tool_use", id: "toolu_1", name: "deliver", input: { summary: "Done." } }];

test("a job's model budget pays for a turn moved to the next key once, also when that key is busy first", async () => {
  let busy = 1;
  const waits: number[] = [];
  const k = keysWith([NO_CREDIT, () => (busy-- > 0 ? BUSY() : streamed(DELIVER, { input: 1_200, output: 300 }))]);
  const r = boundedRun(k.keys, { job: true, wait: async (seconds) => void waits.push(seconds) });
  assert.equal((await r.run()).stop, "delivered");
  assert.deepEqual(k.calls(), [1, 2, 2], "the wait goes back to the same key, never to the spent one");
  assert.equal(waits.length, 1);
  assert.deepEqual([r.held.reserved, r.held.released, r.held.settled.length], [2, 1, 1], "let go while it waits, taken again, settled once");
  assert.equal(r.held.sizes[0], r.held.sizes[1], "at the same size");
  assert.equal(r.held.open, 0);
  assert.equal(r.left(), 8_000_000_000 - r.held.settled[0]!.costNanos, "charged the one answer alone");
});

test("a job stopped for want of a key on its way to deliver keeps the room left for its delivery, and then sends what it would have sent", async () => {
  // Too little room for another turn of work beside the delivery, so the run is told to deliver at once.
  const cap = 400_000_000;
  const sound = keysWith([() => streamed(DELIVER)]);
  const plain = boundedRun(sound.keys, { cap, job: true });
  assert.equal((await plain.run()).stop, "delivered");

  const k = keysWith([NO_CREDIT]);
  const r = boundedRun(k.keys, { cap, job: true });
  for (let i = 0; i < 3; i++) assert.ok(keysOut(await r.run().then(() => null, (error: unknown) => error)));
  assert.deepEqual([r.held.open, r.left(), r.held.settled.length], [0, cap, 0], "nothing is held or charged while it waits");
  assert.equal(r.state()!.finalTurns, 0, "and no final turn is spent");
  k.answer(1, (probe) => (probe ? OK() : streamed(DELIVER)));
  await k.keys.retry(1);
  assert.equal((await r.run()).stop, "delivered");
  const body = k.sent.filter((x) => x.kind === "call").at(-1)!.body;
  assert.match(body, /Only deliver is accepted from here on/);
  assert.equal(body, sound.sent.at(-1)!.body, "the same request, at the same output");
  assert.deepEqual([r.held.sizes.at(-1), r.left()], [plain.held.sizes[0], plain.left()]);
});
