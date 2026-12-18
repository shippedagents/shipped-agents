import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { signOperator } from "../src/access.ts";
import { openDesk } from "../src/bin/desk.ts";
import { DEV_PRICES, loadConfig, type Config } from "../src/config.ts";
import { keysOut, KEYS_OUT } from "../src/deskkey.ts";
import { gateOf } from "../src/model.ts";
import { logger } from "../src/log.ts";
import { PAUSED_DETAIL } from "../src/pause.ts";
import { world, type World } from "./anvil.ts";

// The desk as deployed, on its own two keys, with Anthropic's answers given by the test: nothing leaves the machine.
const FIRST = `sk-ant-api03-${"p".repeat(90)}AA`;
const SECOND = `sk-ant-api03-${"b".repeat(90)}AA`;
const MODEL = "claude-opus-5-5";

let w: World;
let dir: string;
let desk: Awaited<ReturnType<typeof openDesk>>;
let config: Config;
const operator = privateKeyToAccount(generatePrivateKey());
const lines: string[] = [];
const sent: string[] = [];
const credit = { first: true, second: true };
/** Seconds Anthropic asks the next call to wait, once. */
let limited = 0;

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const anthropic = (async (url: string | URL | Request, init?: RequestInit) => {
  const key = (new Headers(init?.headers).get("authorization") ?? "").replace(/^Bearer /, "");
  const name = key === FIRST ? "first" : key === SECOND ? "second" : "other";
  // Whether Anthropic takes a key is asked at the models endpoint, which no credit is needed for.
  if (!String(url).endsWith("/v1/messages")) return json(200, { type: "model", id: MODEL, display_name: "Claude Opus 5.5", created_at: "2026-06-01T00:00:00Z" });
  if ((JSON.parse(String(init?.body)) as { max_tokens: number }).max_tokens > 1) sent.push(name);
  if (limited) {
    const after = limited;
    limited = 0;
    return new Response(JSON.stringify({ type: "error", error: { type: "rate_limit_error", message: "Slow down." } }), { status: 429, headers: { "content-type": "application/json", "retry-after": String(after) } });
  }
  if (name === "other") return json(401, { type: "error", error: { type: "authentication_error", message: "invalid x-api-key" } });
  if (!credit[name]) return json(400, { type: "error", error: { type: "invalid_request_error", message: "Your credit balance is too low to access the Anthropic API. Please go to Plans & Billing to upgrade or purchase credits." } });
  return json(200, { id: "msg", type: "message", role: "assistant", model: MODEL, content: [], stop_reason: "end_turn", stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } });
}) as typeof fetch;

before(async () => {
  w = await world();
  dir = mkdtempSync(join(tmpdir(), "sa-desk-key-"));
  config = loadConfig({ ...DEV_PRICES, SA_DEV: "1", SA_PAY_CHAINS: "", SA_DATA_DIR: join(dir, "data"), SA_CHAIN_ID: "31337", SA_RPC_URL: w.url, SA_ENGAGEMENT_REGISTRY: w.registry, SA_PUBLIC_URL: "http://desk.test", SA_OPERATORS: operator.address, SA_ANTHROPIC_API_KEY: FIRST, SA_ANTHROPIC_API_KEY_BACKUP: SECOND });
  desk = await openDesk(config, { webDir: join(dir, "no-web"), modelFetch: anthropic, logger: logger({ write: (line) => void lines.push(line) }) });
});

after(() => {
  desk?.booted.store.close();
  w?.stop();
  rmSync(dir, { recursive: true, force: true });
});

const ops = async (method: "GET" | "POST", path: string, body?: unknown) => {
  const text = body === undefined ? "" : JSON.stringify(body);
  const headers = await signOperator(operator, { desk: config.publicUrl, method, path, body: text });
  const res = await desk.booted.app.request(path, { method, headers: { ...headers, ...(text ? { "content-type": "application/json" } : {}) }, body: text || undefined });
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
};
const ready = async () => {
  await desk.booted.alerts.pass();
  return ((await (await desk.booted.app.request("/ready")).json()) as { checks: Record<string, { ok: boolean; detail: string }> }).checks;
};
/** The public readiness check says nothing of the desk's credit: the model is ready, and no alert about it is named. */
const quiet = async () => {
  const checks = await ready();
  assert.deepEqual(checks.model, { ok: true, detail: MODEL });
  assert.doesNotMatch(checks.attention!.detail, /model|key|credit/i);
  return checks;
};
/** A desk model call, as any of the desk's clients makes one. */
const call = () => desk.booted.modelKeys!.client(0).messages.create({ model: MODEL, max_tokens: 64, messages: [{ role: "user", content: "Say done." }] });
const alerts = async () => {
  await desk.booted.alerts.pass();
  return (await ops("GET", "/v1/ops/alerts")).body as { alerts: { kind: string; detail: string }[] };
};

test("the desk moves to its next key when the first runs dry, pauses itself when none is left, and an operator brings it back", async () => {
  await quiet();
  assert.deepEqual(((await ops("GET", "/v1/ops/model-key")).body.modelKey as { using: number }).using, 1);

  // The first key runs dry: the call is answered on the second.
  credit.first = false;
  await call();
  assert.deepEqual(sent, ["first", "second"]);
  await quiet();
  assert.deepEqual((await alerts()).alerts.filter((a) => a.kind.startsWith("model")).map((a) => a.kind), ["model_key_last"]);
  assert.equal(desk.booted.pause.state(), null, "the desk still takes work");

  // Then the second: the call is refused unsent to the model, and the desk stops taking new work.
  credit.second = false;
  await assert.rejects(call(), (error: unknown) => keysOut(error));
  assert.deepEqual(desk.booted.pause.state()?.reason, KEYS_OUT);
  // In public the desk is paused, as for any pause, and no more.
  assert.match((await quiet()).attention!.detail, /^Needs a person: paused[,.]/);
  const quote = await desk.booted.app.request("/v1/quotes", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ product: "run", client: operator.address, docsUrl: "https://docs.example.com/start", brief: "Sign up from the docs and make one paid call." }) });
  assert.equal(quote.status, 503);
  assert.deepEqual((await quote.json()) as unknown, { error: "paused", detail: PAUSED_DETAIL }, "a client is told the desk takes no work, never why");
  assert.deepEqual((await alerts()).alerts.map((a) => a.kind).filter((k) => k === "paused" || k.startsWith("model")).sort(), ["model_keys_out", "paused"]);
  const status = await ops("GET", "/v1/ops/status");
  assert.equal((status.body.modelKey as { out: boolean }).out, true);
  const resumed = await ops("POST", "/v1/ops/resume", {});
  assert.deepEqual([resumed.status, resumed.body.error], [409, "model_keys_out"], "no resume while no key has credit");
  const before = sent.length;
  await assert.rejects(call(), (error: unknown) => keysOut(error));
  assert.equal(sent.length, before, "nothing is sent while no key has credit");

  // The owner tops the second up; the operator has it tried, then resumes.
  credit.second = true;
  const moved = await ops("POST", "/v1/ops/model-key", { key: 2 });
  assert.deepEqual([moved.status, (moved.body.modelKey as { using: number }).using, (moved.body.modelKey as { out: boolean }).out], [200, 2, false]);
  assert.ok(desk.booted.pause.state(), "still paused until the operator resumes");
  assert.equal((await ops("POST", "/v1/ops/resume", {})).status, 200);
  await call();
  assert.equal(sent.at(-1), "second");
  assert.deepEqual((await alerts()).alerts.filter((a) => a.kind === "paused" || a.kind.startsWith("model")).map((a) => a.kind), ["model_key_last"]);

  // And back to the first once it has credit again.
  credit.first = true;
  assert.equal(((await ops("POST", "/v1/ops/model-key", { key: 1 })).body.modelKey as { using: number }).using, 1);
  assert.deepEqual(await ops("POST", "/v1/ops/model-key", { key: 3 }), { status: 409, body: { error: "no_such_key", detail: "This desk has 2 model keys. Name one by its position, from 1." } });
  await call();
  assert.equal(sent.at(-1), "first");
  assert.deepEqual((await alerts()).alerts.filter((a) => a.kind.startsWith("model")), []);

  // Neither key is in any log line, alert or answer.
  const said = [...lines, JSON.stringify(await ops("GET", "/v1/ops/status")), JSON.stringify(await ready())].join("\n");
  assert.ok(!said.includes("p".repeat(40)) && !said.includes("b".repeat(40)));
  assert.match(said, /model: the desk's Anthropic API key 1 of 2 was refused \(its credit balance is too low\), so its model calls now go out on key 2/);
  assert.match(said, /desk: paused itself: no Anthropic API key can be used/);
});

test("a refusal on the desk's own keys that names a wait holds every request at the model gate that long", async () => {
  limited = 40;
  await assert.rejects(call(), /429/);
  assert.ok(gateOf(desk.booted.config).pausedFor() > 30, "the gate heard the wait through the keys' client");
});
