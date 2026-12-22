import assert from "node:assert/strict";
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Hono } from "hono";
import { DeskError } from "../src/errors.ts";
import { opsMain, opsRoutes, type OpsDeps } from "../src/operator.ts";

const path = "/v1/ops/stock";
const status = { action: "status", job: 83 };
const request = JSON.stringify(status);

function desk(overrides: { board?: object; stock?: OpsDeps["stock"]; boardAuto?: object; pause?: object; renewal?: OpsDeps["renewal"] } = {}) {
  const calls: unknown[] = [];
  const auth: OpsDeps["auth"] = {
    enabled: true,
    async check({ method, path: target, headers }) {
      assert.equal(method, "POST");
      assert.ok(target === path || target === "/v1/ops/resume" || target === "/v1/ops/renew-proofs");
      if (!headers.has("x-wallet-signature")) throw new DeskError(401, "operator_signature_required", "Missing signature.");
      return "0x0000000000000000000000000000000000000001";
    },
  };
  const app = new Hono();
  app.route("/v1/ops", opsRoutes({
    auth, board: {}, config: { chainId: 4663, caps: [] }, store: {}, gas: {}, chains: {}, till: {}, log: { info: () => {} },
    stock: async (body: unknown) => { calls.push(body); return { ok: true }; },
    ...overrides,
  } as unknown as OpsDeps));
  app.onError(error => {
    assert.ok(error instanceof DeskError);
    return new Response(error.code, { status: error.status });
  });
  const post = (body: string) => app.request(path, { method: "POST", body, headers: { "x-wallet-signature": "test" } });
  return { app, post, calls };
}

test("stock requests need an operator and a manual board without automatic work", async () => {
  const { app, post, calls } = desk();
  assert.equal((await app.request(path, { method: "POST", body: request })).status, 401);
  for (const disabled of [{ board: undefined }, { stock: undefined }, { boardAuto: {} }]) {
    const off = desk(disabled);
    assert.equal((await off.post(request)).status, 404);
    assert.deepEqual(off.calls, []);
  }
  for (const body of ["{", "{}", '{"action":"stake"}', JSON.stringify({ ...status, send: true })]) {
    assert.equal((await post(body)).status, 400);
  }
  assert.deepEqual(calls, []);
  const response = await post(request);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.deepEqual(await response.json(), { ok: true });
  const joinBoth = { action: "join", send: true };
  assert.equal((await post(JSON.stringify(joinBoth))).status, 200);
  assert.deepEqual(calls, [status, joinBoth]);
});

test("stock CLI requires one bounded regular file matching the action and pins the desk before signing", async t => {
  const dir = mkdtempSync(join(tmpdir(), "ops-stock-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "request.json");
  const link = join(dir, "link.json");
  symlinkSync(file, link);
  const errors: string[] = [];
  const opts = {
    env: { SA_OPERATOR_KEY: "0x" + "01".repeat(32) },
    fetcher: async () => assert.fail("unexpected request"),
    err: (message: string) => errors.push(message),
  };
  const cli = ["stock", "status", file];
  for (const input of ["{", '{"action":"join","send":true}', JSON.stringify({ ...status, send: true }), request.padEnd(65_537)]) {
    writeFileSync(file, input);
    assert.equal(await opsMain(cli, opts), 2);
  }
  writeFileSync(file, request.padEnd(65_536));
  for (const argv of [["stock", "status"], ["stock", "status", link], [...cli, "--now"], [...cli, "--send", "true"]]) {
    assert.equal(await opsMain(argv, opts), 2);
  }
  assert.equal(await opsMain(cli, opts), 1);
  assert.match(errors.at(-1)!, /Pin SHIPPED_AGENTS_PUBLIC_URL/);
  const origin = "https://desk.test";
  const seen: string[] = [];
  assert.equal(await opsMain(cli, {
    ...opts,
    env: { ...opts.env, SHIPPED_AGENTS_PUBLIC_URL: origin, SHIPPED_AGENTS_URL: origin },
    fetcher: async (url, init) => {
      seen.push(String(url));
      assert.equal(init?.redirect, "error");
      return Response.json({ publicUrl: "https://other.test" });
    },
  }), 1);
  assert.match(errors.at(-1)!, /Nothing was signed/);
  assert.deepEqual(seen, [origin + "/v1/config"]);
});

test("the desk cannot resume during stock work or from a check that predates it", async () => {
  const writing = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  const checking = Promise.withResolvers<void>();
  const proceed = Promise.withResolvers<void>();
  let resumed = 0;
  const { app, post } = desk({
    board: { canResume: async () => { checking.resolve(); await proceed.promise; return true; } },
    stock: async () => { writing.resolve(); await finish.promise; return { sent: true }; },
    pause: { resume: () => { resumed++; return null; } },
  });
  const resume = () => app.request("/v1/ops/resume", { method: "POST", body: "{}", headers: { "x-wallet-signature": "test" } });
  const prior = resume();
  await checking.promise;
  const join = post(JSON.stringify({ action: "join", send: true }));
  await writing.promise;
  proceed.resolve();
  assert.equal((await prior).status, 409);
  assert.equal((await resume()).status, 409);
  assert.equal(resumed, 0);
  finish.resolve();
  assert.equal((await join).status, 200);
  assert.equal((await resume()).status, 200);
  assert.equal(resumed, 1);
});

test("only an authenticated operator can start a configured proof renewal on a paused desk", async () => {
  const sha256 = "f".repeat(64);
  const target = "/v1/ops/renew-proofs";
  const request = { method: "POST", body: JSON.stringify({ sha256 }) };
  const signed = { ...request, headers: { "x-wallet-signature": "test" } };
  const starts: string[] = [];
  let paused = false;
  const { app } = desk({ pause: { state: () => paused ? {} : null },
    renewal: { start: digest => starts.push(digest), finish: () => assert.fail("unexpected resume") } });
  assert.equal((await desk().app.request(target, signed)).status, 404);
  assert.equal((await app.request(target, request)).status, 401);
  assert.equal((await app.request(target, signed)).status, 409);
  paused = true;
  assert.equal((await app.request(target, { ...signed, body: JSON.stringify({ sha256, fee: 1 }) })).status, 400);
  assert.deepEqual(starts, []);
  assert.equal((await app.request(target, signed)).status, 200);
  assert.deepEqual(starts, [sha256]);
});
