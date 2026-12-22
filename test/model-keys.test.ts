import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { copyFileSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Anthropic from "@anthropic-ai/sdk";
import type { BetaMessage } from "@anthropic-ai/sdk/resources/beta/messages/messages";
import { hashJson } from "@shippedcalls/sdk";
import { generatePrivateKey, privateKeyToAccount, type PrivateKeyAccount } from "viem/accounts";
import type { Agent } from "../src/agents.ts";
import { KEY_OUTDATED, OWN_KEY_SEAT, OWN_KEY_TASK, PUBLIC_DESK_MODEL, RENEWAL_PROOF } from "../src/desk.ts";
import { keyedMessages, loopDriver, type MessagesApi } from "../src/model.ts";
import { anthropicKeyCheck, ClientKeyError, keyFailure, keyProblem, limitedOnClientKey, modelKeys, type KeyCheck, type KeyVerdict } from "../src/modelkeys.ts";
import { sealer } from "../src/seal.ts";
import { forWorker, messageHash } from "../src/seats.ts";
import { readMessage, seatMessage, seatReadMessage, taskMessage } from "../src/signing.ts";
import { createWorker } from "../src/worker.ts";
import { deskWorld, until, type DeskWorld } from "./desk-world.ts";

const apiKey = () => `sk-ant-api03-${randomBytes(48).toString("base64url")}-${randomBytes(4).toString("hex")}AA`;
const forms = (key: string) => [key, Buffer.from(key).toString("base64"), Buffer.from(key).toString("base64url"), encodeURIComponent(key)];

const dirs: string[] = [];
after(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));
const scratch = () => {
  const dir = mkdtempSync(join(tmpdir(), "sa-keys-"));
  dirs.push(dir);
  return dir;
};

test("only an Anthropic API key is taken: subscription sign-ins, claude.ai sessions, Admin keys and anything else are refused without repeating them", () => {
  assert.equal(keyProblem(apiKey()), null);
  assert.equal(keyProblem(`sk-ant-usr-${randomBytes(48).toString("base64url")}`), null, "a Console key in the user form");
  assert.equal(keyProblem(`sk-ant-api01-${randomBytes(48).toString("base64url")}`), null);
  const refused: [string, RegExp][] = [
    [`sk-ant-oat01-${"a".repeat(80)}`, /sign-in token from a Claude subscription, and the desk takes Anthropic API keys only/],
    [`sk-ant-ort01-${"a".repeat(80)}`, /sign-in token from a Claude subscription/],
    [`sk-ant-sid01-${"a".repeat(80)}`, /claude\.ai session key/],
    [`sk-ant-admin01-${"a".repeat(80)}`, /Admin API key, which manages an organization/],
    [`sk-proj-${"a".repeat(80)}`, /not an Anthropic API key/],
    [`AIza${"a".repeat(35)}`, /not an Anthropic API key/],
    [`sk-ant-api03-short`, /not an Anthropic API key/],
    [`sk-ant-api-${"a".repeat(80)}`, /not an Anthropic API key/],
    [`sk-ant-usrx-${"a".repeat(80)}`, /not an Anthropic API key/],
    [`sk-ant-${"a".repeat(80)}`, /not an Anthropic API key/],
    [` ${apiKey()}`, /spaces or a line break/],
    [`${apiKey()}\n`, /spaces or a line break/],
    [`sk-ant-api03-${"a".repeat(600)}`, /longer than any Anthropic API key/],
  ];
  for (const [key, why] of refused) {
    const problem = keyProblem(key);
    assert.match(problem ?? "", why, key.slice(0, 16));
    assert.equal(problem!.includes(key.trim().slice(12)), false, "the answer never repeats the key");
  }
});

test("a key its client removed is told from one the desk lost, until another is stored", () => {
  const dir = scratch();
  let clock = 1_000;
  const keys = modelKeys(dir, sealer(randomBytes(32)), { now: () => clock });
  const seat = { kind: "seat" as const, id: "26705" };
  assert.deepEqual(keys.gone(seat), { since: 1_000 }, "never stored, or lost with the data it was in");
  clock = 5_000;
  assert.deepEqual(keys.gone(seat), { since: 1_000 }, "since it was first missed, a restart later too");
  keys.put(seat, apiKey());
  assert.equal(keys.gone(seat), null);
  assert.equal(keys.remove(seat), true);
  assert.equal(keys.gone(seat), "removed");
  assert.deepEqual([keys.held("seat"), keys.known("seat")], [[], ["26705"]]);
  keys.put(seat, apiKey());
  keys.drop(seat);
  assert.deepEqual(keys.known("seat"), [], "the sweep leaves nothing behind");
  keys.gone(seat);
  assert.equal(keys.remove(seat), true, "a client can end the wait for a lost key as well");
  assert.equal(keys.gone(seat), "removed");
});

test("a key is sealed under its scope, opens there alone, moves from a quote to its seat, and is shredded on removal", () => {
  const dir = scratch();
  let clock = 1_000;
  const keys = modelKeys(dir, sealer(randomBytes(32)), { now: () => clock });
  const key = apiKey();
  const quote = { kind: "quote" as const, id: randomUUID() };
  assert.deepEqual(keys.put(quote, key), { provider: "anthropic", storedAt: 1_000, checkedAt: 1_000 });
  const file = join(dir, "model-keys", "quote", `${quote.id}.sealed`);
  const raw = readFileSync(file);
  for (const form of forms(key)) assert.equal(raw.includes(form), false, "the file holds no form of the key");
  assert.equal(statSync(join(dir, "model-keys", "quote")).mode & 0o777, 0o700);
  assert.equal(keys.reveal(quote), key);
  assert.deepEqual(keys.info(quote), { provider: "anthropic", storedAt: 1_000, checkedAt: 1_000 });
  assert.equal(JSON.stringify(keys.info(quote)).includes(key), false);
  clock = 2_000;
  keys.checked(quote);
  assert.deepEqual(keys.info(quote), { provider: "anthropic", storedAt: 1_000, checkedAt: 2_000 });

  // A sealed file copied to another scope does not open there.
  const other = { kind: "quote" as const, id: randomUUID() };
  copyFileSync(file, join(dir, "model-keys", "quote", `${other.id}.sealed`));
  assert.equal(keys.reveal(other), null);
  // Another enclave key opens nothing.
  assert.equal(modelKeys(dir, sealer(randomBytes(32))).reveal(quote), null);

  assert.throws(() => keys.put(quote, `sk-ant-oat01-${"a".repeat(80)}`), /sign-in token/);
  assert.throws(() => keys.reveal({ kind: "seat", id: "../quote" }), /is not a seat id/);
  assert.equal(keys.reveal(quote), key, "a refused key leaves the stored one");

  assert.equal(keys.adopt("26705", quote.id), true);
  assert.equal(keys.reveal({ kind: "seat", id: "26705" }), key);
  assert.equal(keys.reveal(quote), null, "the quote's copy is gone once the seat holds the key");
  assert.equal(keys.adopt("26705", randomUUID()), false, "a quote that brought no key leaves the seat's");
  assert.deepEqual(keys.held("seat"), ["26705"]);

  const seatFile = join(dir, "model-keys", "seat", "26705.sealed");
  assert.equal(keys.remove({ kind: "seat", id: "26705" }), true);
  assert.equal(keys.remove({ kind: "seat", id: "26705" }), false);
  assert.throws(() => statSync(seatFile));
  assert.deepEqual(keys.held("seat"), []);
});

test("the key check asks Anthropic's models endpoint for the desk's model, then counts a request in the agents' shape, and its answers say what to fix without the key", async () => {
  const key = apiKey();
  const headers = new Headers();
  const shape = (model: string) => ({ model, messages: [{ role: "user", content: "." }], betas: ["compact-2026-01-12"] });
  const errors: [unknown, KeyVerdict["ok"], string | null, RegExp][] = [
    [null, true, null, /./],
    [new Anthropic.AuthenticationError(401, undefined, `invalid x-api-key ${key}`, headers), false, "model_key_refused", /did not accept this key/],
    [new Anthropic.PermissionDeniedError(403, undefined, "forbidden", headers), false, "model_key_refused", /does not let it use the API/],
    [new Anthropic.NotFoundError(404, undefined, "model: claude-opus-5-5", headers), false, "model_key_refused", /cannot use claude-opus-5-5, the model this desk runs/],
    [new Anthropic.APIError(402, { type: "error", error: { type: "billing_error", message: "credit" } }, "credit", headers), false, "model_key_refused", /billing/],
    [new Anthropic.RateLimitError(429, undefined, "slow down", headers), false, "model_key_unchecked", /limiting this key's requests/],
    [new Anthropic.APIConnectionError({ message: "fetch failed" }), false, "model_key_unchecked", /could not reach Anthropic/],
  ];
  for (const [error, ok, code, detail] of errors) {
    const asked: string[] = [];
    const counted: unknown[] = [];
    const check = anthropicKeyCheck(shape, (apiKey) => ({ models: { retrieve: async (model: string) => (asked.push(`${apiKey === key}:${model}`), error ? Promise.reject(error) : { id: model }) }, beta: { messages: { countTokens: async (params: unknown) => (counted.push(params), { input_tokens: 9 }) } } }) as never);
    const verdict = await check(key, "claude-opus-5-5");
    assert.deepEqual(asked, ["true:claude-opus-5-5"]);
    assert.deepEqual(counted, error ? [] : [shape("claude-opus-5-5")], "the count runs once the model is known to be open to the key");
    assert.equal(verdict.ok, ok);
    if (verdict.ok) continue;
    assert.equal(verdict.code, code);
    assert.match(verdict.detail, detail);
    assert.equal(JSON.stringify(verdict).includes(key), false);
    if (code === "model_key_unchecked") assert.equal(verdict.retryAfter, 60);
  }

  // The model is open to the key, and the request the agents send is not.
  const narrow = anthropicKeyCheck(shape, () => ({ models: { retrieve: async (model: string) => ({ id: model }) }, beta: { messages: { countTokens: async () => Promise.reject(new Anthropic.BadRequestError(400, { type: "error", error: { type: "invalid_request_error", message: `compact-2026-01-12 is not enabled for ${key}` } }, "bad", headers)) } } }) as never);
  const verdict = await narrow(key, "claude-opus-5-5");
  assert.equal(verdict.ok, false);
  assert.equal(!verdict.ok && verdict.code, "model_key_refused");
  assert.match(!verdict.ok ? verdict.detail : "", /cannot use what the desk's agents send/);
  assert.equal(JSON.stringify(verdict).includes(key), false);
});

test("on the client's key every request reads the key: a replaced key goes out next, a removed one stops the run, and errors never carry it", async () => {
  const keys = [apiKey(), apiKey()];
  let current: string | null = keys[0]!;
  const made: string[] = [];
  const sent: string[] = [];
  let fail: ((key: string) => unknown) | null = null;
  const api = keyedMessages(
    () => current,
    (key) => {
      made.push(key);
      return { stream: () => ({ finalMessage: async () => (sent.push(key), fail ? Promise.reject(fail(key)) : ({} as BetaMessage)) }) };
    },
  );
  const request = () => api.stream({ model: "claude-opus-5-5", max_tokens: 10, messages: [] }).finalMessage();
  await request();
  await request();
  current = keys[1]!;
  await request();
  assert.deepEqual(sent, [keys[0], keys[0], keys[1]]);
  assert.deepEqual(made, [keys[0], keys[1]], "one client for each key");

  fail = (key) => new Anthropic.InternalServerError(500, undefined, `upstream saw ${key}`, new Headers());
  const outage = await request().catch((error: unknown) => error);
  assert.ok(outage instanceof Anthropic.InternalServerError, "an outage is the loop's to retry");
  assert.equal((outage as Error).message.includes(keys[1]!), false);
  assert.match((outage as Error).message, /\[secret:MODEL_KEY\]/);

  // A key that cannot serve the run stops it, by the same rule for credit as the desk's own keys.
  const LOW = "Your credit balance is too low to access the Anthropic API. Please go to Plans & Billing to upgrade or purchase credits.";
  type Failure = [status: number, type: string, why: "refused" | "limited" | "itself", extra?: { message?: string; code?: string }];
  const failures: Failure[] = [
    [401, "authentication_error", "refused"], [402, "x", "refused"], [403, "billing_error", "refused"], [400, "billing_error", "refused"],
    [403, "permission_error", "refused"], [404, "not_found_error", "refused"],
    [400, "invalid_request_error", "refused", { message: LOW }], [400, "invalid_request_error", "itself"],
    [429, "rate_limit_error", "refused", { code: "enforced_spend_limit_reached" }], [429, "rate_limit_error", "refused", { code: "contract_spend_limit_reached" }],
    [429, "rate_limit_error", "limited"], [529, "overloaded_error", "limited"],
  ];
  for (const [status, type, why, { message, code } = {}] of failures) {
    fail = (key) => Anthropic.APIError.generate(status, { type: "error", error: { type, message: message ?? key, ...(code ? { details: { error_code: code } } : {}) } }, message ?? key, new Headers());
    const error = await request().catch((e: unknown) => e);
    assert.equal((error as Error).message.includes(keys[1]!), false);
    assert.equal(((error as Error).stack ?? "").includes(keys[1]!), false, "nor its stack");
    if (why === "refused") {
      assert.ok(error instanceof ClientKeyError, `${status} ${type}`);
      assert.equal(error.why, "refused");
      continue;
    }
    assert.ok(error instanceof Anthropic.APIError && !(error instanceof ClientKeyError), `${status} ${type} is the loop's to handle`);
    assert.equal(limitedOnClientKey(error), why === "limited", `${status} is waited out on the client's key`);
  }

  current = null;
  assert.ok(api.blocked?.() instanceof ClientKeyError);
  assert.throws(() => api.stream({ model: "claude-opus-5-5", max_tokens: 10, messages: [] }), (error: unknown) => error instanceof ClientKeyError && error.why === "removed");
  const plain = new Error(`bad ${keys[0]}`, { cause: new Error(`deeper ${keys[0]}`) });
  assert.equal(keyFailure(plain, keys[0]!) instanceof ClientKeyError, false, "a plain error stays itself, scrubbed");
  for (const text of [plain.message, plain.stack ?? "", (plain.cause as Error).message, (plain.cause as Error).stack ?? ""]) assert.equal(text.includes(keys[0]!), false);
});

/** A desk that takes clients' keys, with Anthropic's check stood in for: each key's verdict is set by the test. */
let d: DeskWorld;
const verdicts = new Map<string, KeyVerdict>();
const checked: string[] = [];
const keyCheck: KeyCheck = async (key, model) => {
  checked.push(model);
  return verdicts.get(key) ?? { ok: true };
};
const used: string[] = [];
const logs: string[] = [];
const keysUsed = new Set<string>();
/** Requests on clients' keys still to be refused for load before one goes through. */
let busy = 0;
before(async () => {
  const roomy = { burst: 1_000, perMinute: 60 };
  d = await deskWorld({ env: { SA_CLIENT_MODEL_KEYS: "1", SA_SEAT_RELEASE_EVERY: "3600", SA_LIMITS: JSON.stringify({ keyIp: roomy, keyClient: roomy, ip: roomy, quoteIp: { burst: 100, perMinute: 60 } }) }, keyCheck });
});
after(() => d.stop());

const fresh = () => privateKeyToAccount(generatePrivateKey());
const now = () => Math.floor(Date.now() / 1000);
const DESK = "http://desk.test";
const brief = "Answer our partner inbox and keep notes on every thread.";
const runBody = { product: "run", docsUrl: "https://docs.example.com/start", brief: "Sign up and make a first paid call using only the public docs." };
const errorOf = async (res: Response) => ((await res.json()) as { error: string; detail: string });
const own = (key: string) => (keysUsed.add(key), key);

/**
 * The model on the client's key, answered here: each request is recorded with the key it went out on, and the agent
 * delivers at once, naming the key in its delivery as a model that saw it in an error might.
 */
const keyed = (key: () => string | null) =>
  loopDriver(
    keyedMessages(key, (apiKey) => ({
      stream(params) {
        used.push(apiKey);
        if (busy > 0) {
          busy--;
          return { finalMessage: async () => Promise.reject(Anthropic.APIError.generate(429, { type: "error", error: { type: "rate_limit_error", message: "busy" } }, "busy", new Headers({ "retry-after": "1" }))) };
        }
        const turn = params.messages.filter((m) => m.role === "assistant").length;
        const content = turn === 0 ? [{ type: "tool_use", id: "toolu_0", name: "deliver", input: { summary: "The message is answered.", body: `# Answer\n\nThe request went out on ${apiKey}.`, stuck: [] } }] : [{ type: "text", text: "Done.", citations: null }];
        const message = { id: `msg_${turn}`, type: "message", role: "assistant", model: "claude-opus-5-5", content, stop_reason: turn === 0 ? "tool_use" : "end_turn", stop_sequence: null, stop_details: null, container: null, context_management: null, diagnostics: null, usage: { input_tokens: 2_000, output_tokens: 500, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, cache_creation: null, server_tool_use: null, iterations: null } } as unknown as BetaMessage;
        return { finalMessage: async () => message };
      },
    }) satisfies MessagesApi),
    { model: "claude-opus-5-5", effort: "high", maxTokens: 64_000, compactAt: 150_000 },
  );
const accounts = new Map<string, PrivateKeyAccount>();
const agentOf = (id: string) => ({ id: BigInt(id), row: d.store.agents.get(id)!, account: accounts.get(id)!, shipped: { jobs: {} } }) as unknown as Agent;
const worker = () =>
  createWorker({
    pause: null,
    config: d.config,
    chains: d.chains,
    store: d.store,
    pool: { get: (id) => agentOf(String(id)), all: () => [...accounts.keys()].map(agentOf) },
    books: d.books,
    policy: d.policy,
    enclave: d.enclave,
    driver: { run: async () => assert.fail("nothing here runs on the desk's key") },
    skills: () => ({ prompt: "", active: [] }),
    products: () => [],
    hooks: d.desk.hooks,
    seatGate: (task, started) => forWorker(d.seats.gate(task, started)),
    log: (line) => logs.push(line),
    checkReports: false,
    clientKeys: d.modelKeys.keys,
    keyed,
    keyCheck: d.modelKeys.check,
  });
const agent = async (kind: "seat" | "pool") => {
  const account = fresh();
  const id = await d.addAgent(kind, account);
  accounts.set(id, account);
  return id;
};
const pay = async (client: PrivateKeyAccount, q: Awaited<ReturnType<DeskWorld["quote"]>>) => {
  const res = await d.payer(client)(`${DESK}/v1/quotes/${q.quoteId}/pay`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ signature: await d.sign(client, q) }) });
  const body = (await res.json()) as { task: { id: string } };
  assert.equal(res.status, 202, JSON.stringify(body));
  await d.desk.idle();
  await until(() => d.store.tasks.get(body.task.id)!.state === "working", "the hire to start");
  return body.task.id;
};
const seatAct = async (client: PrivateKeyAccount, agentId: string, action: Record<string, unknown>) => {
  const at = now();
  return { at, signature: await client.signMessage({ message: seatMessage(agentId, d.config.publicUrl, at, hashJson(action)) }) };
};
const taskAct = async (signer: PrivateKeyAccount, taskId: string, action: Record<string, unknown>, at = now()) => {
  return { at, signature: await signer.signMessage({ message: taskMessage(taskId, d.config.publicUrl, at, hashJson(action)) }) };
};
/** A seat renewal's quote asked with the holder's read proof. */
const asHolder = async (client: PrivateKeyAccount, agentId: string, body: Record<string, unknown>, { current = true } = {}) => {
  const at = now();
  const signature = await client.signMessage({ message: seatReadMessage(agentId, d.config.publicUrl, at) });
  // The current client says it reads team terms; version 0.1.0 sends no such header.
  const team = current ? { "x-team-terms": "shipped-agents/team-terms/v1" } : {};
  return d.request("/v1/quotes", { method: "POST", headers: { "content-type": "application/json", "x-wallet": client.address, "x-wallet-at": String(at), "x-wallet-signature": signature, ...team }, body: JSON.stringify(body) });
};
const payFor = async (client: PrivateKeyAccount, q: Awaited<ReturnType<DeskWorld["quote"]>>) =>
  d.payer(client)(`${DESK}/v1/quotes/${q.quoteId}/pay`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ signature: await d.sign(client, q) }) });
const put = (path: string, body: unknown) => d.request(path, { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
const message = async (client: PrivateKeyAccount, agentId: string, text: string) => {
  const at = now();
  return d.post(`/v1/seats/${agentId}/messages`, { text, at, signature: await client.signMessage({ message: seatMessage(agentId, d.config.publicUrl, at, messageHash(text)) }) });
};

test("a quote on the client's key is checked with Anthropic first, says model use is on that key, and keeps the key out of the terms; refusals quote nothing", async () => {
  const config = (await (await d.request("/v1/config")).json()) as { modelKeys?: boolean };
  assert.equal(config.modelKeys, true);
  await agent("pool");
  const client = fresh();
  const key = own(apiKey());
  const before = d.modelKeys.keys.held("quote").length;
  const q = await d.quote({ ...runBody, client: client.address, modelKey: key });
  assert.equal(JSON.stringify(q).includes(key), false, "the quote never echoes the key");
  assert.deepEqual(q.notices, [OWN_KEY_TASK]);
  assert.equal(checked.at(-1), d.config.model.name, "checked against the model the desk runs");
  const row = d.store.quotes.get(q.quoteId)!;
  assert.deepEqual(JSON.parse(row.private!).model, { provider: "anthropic", key: "client", name: d.config.model.name });
  assert.equal(JSON.stringify(row).includes(key), false);
  assert.equal(d.modelKeys.keys.reveal({ kind: "quote", id: q.quoteId }), key);

  const refusals: [Record<string, unknown>, number, string, RegExp][] = [
    [{ modelKey: `sk-ant-oat01-${"b".repeat(90)}` }, 400, "model_key_refused", /sign-in token from a Claude subscription.*Nothing was quoted\./],
    [{ modelKey: own(apiKey()), refusedBy: "anthropic" }, 400, "model_key_refused", /^[^]*"The desk did not take this model key\. Nothing was quoted\. Check the key in the Claude Console: it must be an active API key whose organization has credit and can use claude-[^]*$/],
    [{ modelKey: own(apiKey()), refusedBy: "network" }, 503, "model_key_unchecked", /could not check this model key just now\. Nothing was quoted\. Try again in a minute\./],
  ];
  for (const [{ modelKey, refusedBy }, status, error, detail] of refusals) {
    if (refusedBy === "anthropic") verdicts.set(modelKey as string, { ok: false, code: "model_key_refused", detail: "Anthropic did not accept this key." });
    if (refusedBy === "network") verdicts.set(modelKey as string, { ok: false, code: "model_key_unchecked", detail: "The desk could not reach Anthropic to check the key. Try again in a minute.", retryAfter: 60 });
    const res = await d.post("/v1/quotes", { ...runBody, client: client.address, modelKey });
    const text = await res.clone().text();
    assert.equal(res.status, status, text);
    assert.deepEqual([(await errorOf(res)).error, text.includes(modelKey as string)], [error, false]);
    assert.match(text, detail);
    assert.equal(/Anthropic did not accept|could not reach Anthropic/.test(text), false, "an unsigned request hears only that the key was not taken");
    if (status === 503) assert.equal(res.headers.get("retry-after"), "60");
  }
  assert.equal(d.modelKeys.keys.held("quote").length, before + 1, "only the accepted key was sealed");

  d.config.clientKeys = false;
  try {
    const res = await d.post("/v1/quotes", { ...runBody, client: client.address, modelKey: own(apiKey()) });
    assert.deepEqual([res.status, (await errorOf(res)).error], [400, "model_keys_off"]);
    assert.equal((await d.post("/v1/quotes", { ...runBody, client: client.address })).status, 201, "a hire on the desk's key is quoted as before");
  } finally {
    d.config.clientKeys = true;
  }
});

test("a run on the client's key: the client replaces the key with a fresh signature, and removing it stops the run, which fails and is refunded", async () => {
  const id = await agent("pool");
  const client = await d.client(5_000_000n);
  const first = own(apiKey());
  const taskId = await pay(client, await d.quote({ ...runBody, client: client.address, agent: id, modelKey: first }));
  const path = `/v1/tasks/${taskId}/model-key`;

  const next = own(apiKey());
  const action = { action: "model-key.put", key: next };
  let res = await put(path, { key: next, ...(await taskAct(fresh(), taskId, action)) });
  assert.deepEqual([res.status, (await errorOf(res)).error], [401, "bad_signature"]);
  const bad = own(apiKey());
  verdicts.set(bad, { ok: false, code: "model_key_refused", detail: "Anthropic did not accept this key." });
  res = await put(path, { key: bad, ...(await taskAct(client, taskId, { action: "model-key.put", key: bad })) });
  const refusal = await errorOf(res);
  assert.deepEqual([res.status, refusal.error, refusal.detail], [400, "model_key_refused", "Anthropic did not accept this key. The hire's key was not changed."], "the signed client hears Anthropic's reason");
  assert.equal(d.modelKeys.keys.reveal({ kind: "quote", id: d.store.tasks.get(taskId)!.quote_id }), first, "a refused key changes nothing");
  const signed = { key: next, ...(await taskAct(client, taskId, action)) };
  res = await put(path, signed);
  const text = await res.text();
  assert.equal(res.status, 200, text);
  assert.equal(text.includes(next), false);
  assert.deepEqual(Object.keys((JSON.parse(text) as { modelKey: object }).modelKey).sort(), ["checkedAt", "provider", "storedAt"]);
  assert.equal(d.modelKeys.keys.reveal({ kind: "quote", id: d.store.tasks.get(taskId)!.quote_id }), next);
  res = await put(path, signed);
  assert.deepEqual([res.status, (await errorOf(res)).error], [409, "replayed"]);

  const removal = await taskAct(client, taskId, { action: "model-key.delete" });
  res = await d.post(`${path}/delete`, removal);
  assert.equal(res.status, 200);
  assert.match((await res.json() as { detail: string }).detail, /the run fails, and your payment goes back/);
  // Signed a second earlier than the first removal, so it is another request, whenever the clock turns.
  res = await d.post(`${path}/delete`, await taskAct(client, taskId, { action: "model-key.delete" }, removal.at - 1));
  assert.deepEqual([res.status, (await errorOf(res)).error], [404, "no_model_key"]);

  const sent = used.length;
  await worker().tick();
  assert.equal(used.length, sent, "no request went out with no key");
  const task = d.store.tasks.get(taskId)!;
  assert.equal(task.state, "failed");
  assert.match(task.error ?? "", /^The agent stopped before the work was finished\. Your payment of 2 USDG goes back to 0x[0-9a-fA-F]{40}\.$/, "what any stopped run says, naming no key");
  const why = async () => {
    const at = now();
    const res = await d.request(path, { headers: { "x-wallet": client.address, "x-wallet-at": String(at), "x-wallet-signature": await client.signMessage({ message: readMessage(taskId, d.config.publicUrl, at) }) } });
    return ((await res.json()) as { modelKey: { stopped: string | null } }).modelKey.stopped;
  };
  assert.equal(await why(), "removed", "its client alone reads why");
  await until(async () => {
    await d.holdings.tick();
    await d.till.push();
    return d.till.forTask(taskId).at(-1)?.state === "refunded";
  }, "the run's payment to go back");
  const later = own(apiKey());
  res = await put(path, { key: later, ...(await taskAct(client, taskId, { action: "model-key.put", key: later })) });
  assert.deepEqual([res.status, (await errorOf(res)).error], [409, "hire_ended"]);
  assert.equal(await why(), "removed", "and still reads it once the run is over");

  const deskKey = await pay(client, await d.quote({ ...runBody, client: client.address, agent: id }));
  res = await put(`/v1/tasks/${deskKey}/model-key`, { key: next, ...(await taskAct(client, deskKey, action)) });
  assert.deepEqual([res.status, (await errorOf(res)).error], [409, "not_on_own_key"]);
  await d.desk.fail(deskKey, "Not needed for this test.");
});

test("a seat on the client's key: the key moves to the seat, messages run on it and bill no model use, and the client replaces and removes it", async () => {
  const id = await agent("seat");
  const client = await d.client(10_000_000n);
  const first = own(apiKey());
  const q = await d.quote({ product: "seat", client: client.address, brief, agent: id, caps: { allSeats: "4" }, modelKey: first });
  assert.deepEqual(q.notices, [OWN_KEY_SEAT]);
  await pay(client, q);
  assert.equal(d.modelKeys.keys.reveal({ kind: "seat", id }), first, "the seat holds the key once its month is recorded");
  assert.equal(d.modelKeys.keys.reveal({ kind: "quote", id: q.quoteId }), null);
  const h = d.store.seats.live(id)!;
  assert.equal(d.holdings.view(h, null).modelKey?.month, "own");

  // A message runs on the client's key; Anthropic refuses its first request for load, and it is waited out. Its
  // delivery named the key, and what the desk keeps has it scrubbed.
  busy = 1;
  let res = await message(client, id, "Summarise the partner threads.");
  assert.equal(res.status, 202);
  const one = ((await res.json()) as { taskId: string }).taskId;
  const at = worker();
  await at.tick();
  assert.equal(d.store.tasks.get(one)!.state, "working", "the run waits off its worker");
  await new Promise((resolve) => setTimeout(resolve, 1_050));
  await at.tick();
  await until(() => d.store.tasks.get(one)!.state === "delivered", "the message to be delivered");
  assert.equal(busy, 0);
  assert.equal(used.at(-1), first);
  assert.equal((d.store.db.prepare("select count(*) as n from model_reservations where task_id = ?").get(one) as { n: number }).n, 0, "no hold is left on the seat's model cap");
  assert.deepEqual(d.store.db.prepare("select own_key from run_usage where task_id = ?").all(one).map((r) => (r as { own_key: number }).own_key), [1], "the turn is metered once, as on the client's key");
  assert.match(d.store.tasks.get(one)!.report!, /The request went out on \[secret:MODEL_KEY\]\./);

  // Its model use counts toward the seat's cap and is on no invoice.
  const period = d.store.seats.periods(h.id)[0]!;
  const to = now() + 1;
  assert.equal(d.usage.meter(id, period.start_at, to).model.turns, 0, "the invoice bills no turn on the client's key");
  assert.equal(d.usage.meter(id, period.start_at, to, "limits").model.turns, 1, "the cap counts the turn");
  assert.equal(d.usage.onClientKey(id, period.start_at, to).turns, 1);

  // Replaced: checked, then used from the next request.
  const next = own(apiKey());
  const oauth = `sk-ant-oat01-${"c".repeat(90)}`;
  res = await put(`/v1/seats/${id}/model-key`, { key: oauth, ...(await seatAct(client, id, { action: "model-key.put", key: oauth })) });
  const refused = await res.text();
  assert.equal(res.status, 400);
  assert.equal(refused.includes(oauth), false);
  assert.match(refused, /Anthropic API keys only/);
  res = await put(`/v1/seats/${id}/model-key`, { key: next, ...(await seatAct(fresh(), id, { action: "model-key.put", key: next })) });
  assert.equal(res.status, 401);
  res = await put(`/v1/seats/${id}/model-key`, { key: next, ...(await seatAct(client, id, { action: "model-key.put", key: next })) });
  assert.equal(res.status, 200, await res.clone().text());
  assert.equal((await res.text()).includes(next), false);
  res = await message(client, id, "List the senders.");
  const two = ((await res.json()) as { taskId: string }).taskId;
  await worker().tick();
  await until(() => d.store.tasks.get(two)!.state === "delivered", "the second message to be delivered");
  assert.equal(used.at(-1), next);

  // Removed: nothing more runs, and a renewal that keeps the key is refused until a key is stored again.
  res = await d.post(`/v1/seats/${id}/model-key/delete`, await seatAct(client, id, { action: "model-key.delete" }));
  assert.equal(res.status, 200);
  assert.match(((await res.json()) as { detail: string }).detail, new RegExp(`seat ${id} takes no message until you store a key again`));
  res = await message(client, id, "Anything new?");
  assert.deepEqual([res.status, (await errorOf(res)).error], [409, "model_key_missing"]);
  res = await asHolder(client, id, { product: "seat", client: client.address, agentId: id, brief });
  assert.deepEqual([res.status, (await errorOf(res)).error], [409, "model_key_missing"]);
  d.modelKeys.keys.stopped({ kind: "seat", id }, "missing");
  assert.equal(d.holdings.view(h, null).modelKey?.stopped, "lost", "the holder's own view says why a message last stopped for the key");
  d.config.clientKeys = false;
  try {
    res = await asHolder(client, id, { product: "seat", client: client.address, agentId: id, brief });
    const off = await errorOf(res);
    assert.deepEqual([res.status, off.error], [400, "model_keys_off"]);
    assert.match(off.detail, /Renew with modelKey set to null to run the next month on the desk's key\./);
  } finally {
    d.config.clientKeys = true;
  }

  // A seat on the desk's key takes no key.
  const plain = await agent("seat");
  await pay(client, await d.quote({ product: "seat", client: client.address, brief, agent: plain, caps: { allSeats: "4" } }));
  res = await put(`/v1/seats/${plain}/model-key`, { key: next, ...(await seatAct(client, plain, { action: "model-key.put", key: next })) });
  assert.deepEqual([res.status, (await errorOf(res)).error], [409, "not_on_own_key"]);
  assert.equal(d.holdings.view(d.store.seats.live(plain)!, null).modelKey, undefined);
});

test("a renewal keeps the seat's key for the seat's holder alone: every unsigned renewal that leaves modelKey out gets one refusal, and paying checks the key", async () => {
  const id = await agent("seat");
  const client = await d.client(20_000_000n);
  const key = own(apiKey());
  await pay(client, await d.quote({ product: "seat", client: client.address, brief, agent: id, caps: { allSeats: "4" }, modelKey: key }));
  const plain = await agent("seat");
  await pay(client, await d.quote({ product: "seat", client: client.address, brief, agent: plain, caps: { allSeats: "8" } }));
  await d.travel(d.store.seats.live(id)!.ends_at - now() - 6 * 86_400);
  const renew = { product: "seat", client: client.address, agentId: id, brief };
  const asked = checked.length;

  // Without the holder's proof, a renewal that leaves modelKey out gets the same refusal whatever the seat: on its own
  // key or not, held by the wallet it names or not, or no seat at all.
  const stranger = fresh();
  verdicts.set(key, { ok: false, code: "model_key_refused", detail: "Anthropic did not accept this key." });
  const said: [number, unknown][] = [];
  for (const ask of [{ ...renew }, { ...renew, agentId: plain }, { ...renew, client: stranger.address }, { ...renew, agentId: "987654" }]) {
    const res = await d.post("/v1/quotes", ask);
    said.push([res.status, await res.json()]);
  }
  const refusal = [401, { error: "signature_required", detail: RENEWAL_PROOF }];
  assert.deepEqual(said.map(([status, body]) => [status, { error: (body as { error: string }).error, detail: (body as { detail: string }).detail }]), [refusal, refusal, refusal, refusal]);
  assert.equal(new Set(said.map(([, body]) => JSON.stringify(body))).size, 1, "one answer, word for word");
  assert.equal(checked.length, asked, "the seat's key was neither read nor sent to Anthropic");
  // Naming the desk's key or a key of its own, an unsigned renewal is quoted as before, with nothing said of the seat's key.
  let res = await d.post("/v1/quotes", { ...renew, agentId: plain, modelKey: null });
  assert.equal(res.status, 201, await res.clone().text());

  // A holder on version 0.1.0, which cannot check a renewal that keeps the key, hears to update, each time it asks.
  for (let i = 0; i < 2; i++) {
    res = await asHolder(client, id, renew, { current: false });
    const outdated = await errorOf(res);
    assert.deepEqual([res.status, outdated.error, outdated.detail], [409, "client_outdated", KEY_OUTDATED]);
  }
  assert.equal(checked.length, asked, "and the key is not checked for it");
  res = await asHolder(client, plain, { ...renew, agentId: plain }, { current: false });
  assert.equal(res.status, 201, "a seat on the desk's key renews as before");
  res = await asHolder(client, id, { ...renew, modelKey: null }, { current: false });
  assert.equal(res.status, 201, "and so does one moved to the desk's key");

  // The holder's proof reads it, and Anthropic's reason comes back in full.
  res = await asHolder(client, id, renew);
  assert.deepEqual([res.status, (await errorOf(res)).detail], [400, "Anthropic did not accept this key. Nothing was quoted."]);
  assert.equal(checked.length, asked + 1);
  verdicts.delete(key);
  res = await asHolder(client, id, renew);
  assert.equal(res.status, 201, await res.clone().text());
  const kept = (await res.json()) as Awaited<ReturnType<DeskWorld["quote"]>>;
  assert.deepEqual(kept.notices, [OWN_KEY_SEAT]);

  // Paying, which the holder signs, checks the key when its last acceptance is old.
  verdicts.set(key, { ok: false, code: "model_key_refused", detail: "Anthropic did not accept this key." });
  modelKeys(d.dataDir, d.enclave.sealer, { now: () => now() - 3_600 }).put({ kind: "seat", id }, key);
  res = await payFor(client, kept);
  assert.deepEqual([res.status, (await errorOf(res)).detail], [400, "Anthropic did not accept this key. Nothing was charged."]);
  verdicts.delete(key);
  res = await d.post(`/v1/seats/${id}/model-key/delete`, await seatAct(client, id, { action: "model-key.delete" }));
  assert.equal(res.status, 200);
  res = await payFor(client, kept);
  assert.deepEqual([res.status, (await errorOf(res)).error], [409, "model_key_missing"]);
});

test("a hire quoted on a key the desk no longer holds, as after a restore, is refused before anything is taken", async () => {
  const client = await d.client(10_000_000n);
  const id = await agent("pool");
  const q = await d.quote({ ...runBody, client: client.address, agent: id, modelKey: own(apiKey()) });
  rmSync(join(d.dataDir, "model-keys", "quote", `${q.quoteId}.sealed`));
  const res = await payFor(client, q);
  assert.deepEqual([res.status, await errorOf(res)], [409, { error: "model_key_missing", detail: "The desk no longer holds the model key this quote was asked with. Nothing was charged. Ask for a new quote with modelKey." }]);
});

test("why a hire stopped for its key is kept for its client: past the key's deletion, until a new key is stored or the seat is wiped", () => {
  const keys = d.modelKeys.keys;
  const scope = { kind: "seat" as const, id: "424242" };
  keys.put(scope, own(apiKey()));
  keys.stopped(scope, "limited");
  assert.equal(keys.stopOf(scope), "limited");
  keys.drop(scope);
  assert.equal(keys.stopOf(scope), "limited", "a key deleted once its hire is over leaves why for the client");
  keys.put(scope, own(apiKey()));
  assert.equal(keys.stopOf(scope), null, "a new key starts afresh");
  keys.stopped(scope, "refused");
  keys.drop(scope, true);
  assert.equal(keys.stopOf(scope), null, "a wipe leaves nothing for the seat's next holder");
});

test("nobody but the client learns whether a hire runs on its own key: every key route checks the signature or read proof first, and answers others alike", async () => {
  const client = await d.client(20_000_000n);
  const pool = await agent("pool");
  const owned = await pay(client, await d.quote({ ...runBody, client: client.address, agent: pool, modelKey: own(apiKey()) }));
  const plain = await pay(client, await d.quote({ ...runBody, client: client.address, agent: pool }));
  const ownSeat = await agent("seat");
  await pay(client, await d.quote({ product: "seat", client: client.address, brief, agent: ownSeat, caps: { allSeats: "4" }, modelKey: own(apiKey()) }));
  const plainSeat = await agent("seat");
  const seatTask = await pay(client, await d.quote({ product: "seat", client: client.address, brief, agent: plainSeat, caps: { allSeats: "8" } }));
  const ended = await pay(client, await d.quote({ ...runBody, client: client.address, agent: pool, modelKey: own(apiKey()) }));
  await d.desk.fail(ended, "Not needed for this test.");
  const stranger = fresh();
  const asked = checked.length;
  const answer = async (res: Response, id: string) => [res.status, (await res.text()).replaceAll(id, "<id>")];
  const alike = (answers: unknown[][], what: string) => {
    assert.equal(new Set(answers.map((a) => JSON.stringify(a))).size, 1, `${what}: ${JSON.stringify(answers)}`);
    return answers[0]!;
  };

  // A job's or run's key: read, replaced and removed, by nobody, by a stranger, and with a stranger's signature.
  const tasks = [owned, plain, seatTask, ended];
  const key = own(apiKey());
  const reads = async (signer?: PrivateKeyAccount) =>
    alike(await Promise.all(tasks.map(async (id) => {
      const at = now();
      const headers = signer ? { "x-wallet": signer.address, "x-wallet-at": String(at), "x-wallet-signature": await signer.signMessage({ message: readMessage(id, d.config.publicUrl, at) }) } : undefined;
      return answer(await d.request(`/v1/tasks/${id}/model-key`, headers ? { headers } : {}), id);
    })), signer ? "a stranger's read" : "an unsigned read");
  assert.equal((await reads())[0], 401);
  assert.equal((await reads(stranger))[0], 403);
  const puts = alike(await Promise.all(tasks.map(async (id) => answer(await put(`/v1/tasks/${id}/model-key`, { key, ...(await taskAct(stranger, id, { action: "model-key.put", key })) }), id))), "a stranger's replacement");
  const deletes = alike(await Promise.all(tasks.map(async (id) => answer(await d.post(`/v1/tasks/${id}/model-key/delete`, await taskAct(stranger, id, { action: "model-key.delete" })), id))), "a stranger's removal");
  assert.deepEqual([puts[0], deletes[0]], [401, 401]);
  const shapeless = alike(await Promise.all(tasks.map(async (id) => answer(await put(`/v1/tasks/${id}/model-key`, { key: "not a key", ...(await taskAct(stranger, id, { action: "model-key.put", key: "not a key" })) }), id))), "a stranger's malformed key");
  assert.equal(shapeless[0], 401, "the key's form is judged only for its client");

  // A seat's key, replaced and removed with a stranger's signature, on a seat with its own key and one without.
  const seats = [ownSeat, plainSeat];
  const said = async (res: Response) => [res.status, await res.text()];
  const seatPut = alike(await Promise.all(seats.map(async (id) => said(await put(`/v1/seats/${id}/model-key`, { key: "not a key", ...(await seatAct(stranger, id, { action: "model-key.put", key: "not a key" })) })))), "a stranger's seat key");
  const seatDelete = alike(await Promise.all(seats.map(async (id) => said(await d.post(`/v1/seats/${id}/model-key/delete`, await seatAct(stranger, id, { action: "model-key.delete" }))))), "a stranger's seat removal");
  assert.deepEqual([seatPut[0], seatDelete[0]], [401, 401]);
  assert.equal(checked.length, asked, "nothing went to Anthropic");

  // The client, signed, hears the difference.
  const signedRead = async (id: string) => {
    const at = now();
    const res = await d.request(`/v1/tasks/${id}/model-key`, { headers: { "x-wallet": client.address, "x-wallet-at": String(at), "x-wallet-signature": await client.signMessage({ message: readMessage(id, d.config.publicUrl, at) }) } });
    return [res.status, ((await res.json()) as { error?: string }).error ?? "read"];
  };
  assert.deepEqual(await Promise.all([owned, plain, seatTask].map(signedRead)), [[200, "read"], [409, "not_on_own_key"], [400, "wrong_route"]]);
  for (const id of [owned, plain]) await d.desk.fail(id, "Not needed for this test.");
});

test("after a restore a hire waits for a new key, and only its client reads why and until when", async () => {
  const client = await d.client(10_000_000n);
  const id = await agent("pool");
  const taskId = await pay(client, await d.quote({ ...runBody, client: client.address, agent: id, modelKey: own(apiKey()) }));
  const quoteId = d.store.tasks.get(taskId)!.quote_id;
  rmSync(join(d.dataDir, "model-keys", "quote", `${quoteId}.sealed`));
  const read = async (signer?: PrivateKeyAccount) => {
    const at = now();
    const headers = signer ? { "x-wallet": signer.address, "x-wallet-at": String(at), "x-wallet-signature": await signer.signMessage({ message: readMessage(taskId, d.config.publicUrl, at) }) } : {};
    const res = await d.request(`/v1/tasks/${taskId}/model-key`, { headers });
    return { status: res.status, body: (await res.json()) as { error?: string; modelKey?: { waitsUntil: number | null; storedAt: number | null; removed: boolean } } };
  };
  const waiting = await read(client);
  assert.equal(waiting.status, 200);
  assert.ok(waiting.body.modelKey!.waitsUntil! > now() + 86_000, "a day from when the desk missed it");
  assert.deepEqual([(await read()).status, (await read(fresh())).body.error], [401, "not_a_party"], "nobody else reads it");
  const shown = await (await d.request(`/v1/tasks/${taskId}`)).text();
  assert.doesNotMatch(shown, /restore|lost|model key/i, "the task anyone can read says nothing of it");
  // The wait ends unanswered: nothing more is said of it.
  writeFileSync(join(d.dataDir, "model-keys", "quote", `${quoteId}.missing`), String(now() - 86_401));
  assert.deepEqual((await read(client)).body.modelKey, { storedAt: null, checkedAt: null, removed: false, waitsUntil: null, stopped: null });
  await d.desk.fail(taskId, "Not needed for this test.");
});

test("a public hire runs on the desk's model: a key sent with one is refused before it is checked, and nothing is quoted", async () => {
  await agent("pool");
  for (let i = 0; i < 2; i++) await agent("seat");
  const client = fresh();
  const asked = checked.length;
  const held = d.modelKeys.keys.held("quote").length;
  const deadline = now() + 7 * 86_400;
  const job = { product: "job", client: client.address, title: "Market scan", brief: "Find the five largest x402 sellers on Base and list them with sources.", amount: "10", deadline, reviewer: "council" };
  const asks = [{ ...runBody, client: client.address }, job, { product: "seat", client: client.address, brief }];
  for (const ask of asks) {
    const res = await d.post("/v1/quotes", { ...ask, visibility: "public", modelKey: own(apiKey()) });
    const refusal = await errorOf(res);
    assert.deepEqual([res.status, refusal.error, refusal.detail], [400, "model_key_public", PUBLIC_DESK_MODEL], ask.product);
  }
  const bundle = await d.post("/v1/bundles", { seats: 2, request: { product: "seat", client: client.address, brief, visibility: "public", modelKey: own(apiKey()) } });
  assert.deepEqual([bundle.status, (await errorOf(bundle)).error], [400, "model_key_public"]);
  assert.deepEqual([checked.length, d.modelKeys.keys.held("quote").length], [asked, held], "no key was checked or kept");
  // Private to its parties, as without visibility, the same hire runs on the key.
  const q = await d.quote({ ...runBody, client: client.address, visibility: "parties", modelKey: own(apiKey()) });
  assert.deepEqual(q.notices, [OWN_KEY_TASK]);
});

test("key checks are limited by address for requests nobody signed and by wallet for signed ones, so naming a wallet never uses up its checks", async () => {
  const limits = d.config.limits;
  const client = await d.client(10_000_000n);
  const id = await agent("pool");
  const taskId = await pay(client, await d.quote({ ...runBody, client: client.address, agent: id, modelKey: own(apiKey()) }));
  const replace = async () => {
    const key = own(apiKey());
    const res = await put(`/v1/tasks/${taskId}/model-key`, { key, ...(await taskAct(client, taskId, { action: "model-key.put", key })) });
    return res.status === 200 ? "stored" : (await errorOf(res)).error;
  };
  const named = async () => d.post("/v1/quotes", { ...runBody, client: client.address, modelKey: own(apiKey()) });
  try {
    d.config.limits = { ...limits, keyIp: { burst: 3, perMinute: 0.1 }, keyClient: { burst: 2, perMinute: 0.1 } };
    // A stranger names the wallet in as many quotes as its address may ask for.
    for (let i = 0; i < 3; i++) assert.equal((await named()).status, 201);
    const asked = checked.length;
    const res = await named();
    const refusal = await errorOf(res);
    assert.deepEqual([res.status, refusal.error], [429, "too_many_key_checks"]);
    assert.match(refusal.detail, /for this address too often in a short time\. Nothing was quoted\. Try again in /);
    assert.ok(Number(res.headers.get("retry-after")) > 0);
    assert.equal(checked.length, asked, "a refused check sends nothing to Anthropic");
    assert.equal((await d.post("/v1/quotes", { ...runBody, client: client.address })).status, 201, "a quote on the desk's key is not a key check");
    // The wallet itself still has all of its own.
    assert.deepEqual([await replace(), await replace(), await replace()], ["stored", "stored", "too_many_key_checks"]);
  } finally {
    d.config.limits = limits;
  }
  await d.desk.fail(taskId, "Not needed for this test.");
});

test("no form of any client key is in a file the desk keeps, its database, its logs or a report", () => {
  assert.ok(keysUsed.size >= 8);
  const files: string[] = [];
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) walk(path);
      else if (entry.isFile()) files.push(path);
    }
  };
  walk(d.dataDir);
  assert.ok(files.some((f) => f.endsWith(".sqlite") || f.endsWith(".db")), "the database is among the files read");
  assert.ok(files.some((f) => f.includes("transcripts")), "transcripts are among the files read");
  const reports = d.store.db.prepare("select report from tasks where report is not null").all() as { report: string }[];
  assert.ok(reports.length >= 2);
  const texts = [d.lines.join("\n"), logs.join("\n"), ...reports.map((r) => r.report)];
  for (const key of keysUsed) {
    for (const form of forms(key)) {
      for (const file of files) assert.equal(readFileSync(file).includes(form), false, `${file.slice(d.dataDir.length)} holds a key`);
      for (const text of texts) assert.equal(text.includes(form), false);
    }
  }
});
