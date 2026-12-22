import assert from "node:assert/strict";
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Hono } from "hono";
import { DeskError } from "../src/errors.ts";
import { opsMain, opsRoutes, type OpsDeps } from "../src/operator.ts";

const path = "/v1/ops/buyer";
const status = '{"action":"status"}';
const revoke = '{"action":"revoke","send":true}';

function desk(overrides: { board?: object; boardAuto?: object; buyer?: object } = {}) {
  const calls: unknown[] = [];
  let resumed = 0;
  const auth: OpsDeps["auth"] = {
    enabled: true,
    async check({ method, path: target, headers }) {
      assert.equal(method, "POST");
      assert.ok(target === path || target === "/v1/ops/resume");
      if (!headers.has("x-wallet-signature")) throw new DeskError(401, "operator_signature_required", "Missing signature.");
      return "0x0000000000000000000000000000000000000001";
    },
  };
  const buyer = Object.assign(async (req: unknown) => {
    calls.push(req);
    return { ok: true };
  }, { canResume: async () => true });
  const app = new Hono();
  app.route("/v1/ops", opsRoutes({
    auth, buyer, board: { canResume: async () => true }, pause: { resume: () => { resumed++; return null; } },
    config: { chainId: 4663, caps: [] }, store: {}, gas: {}, chains: {}, till: {}, log: { info: () => {} },
    ...overrides,
  } as unknown as OpsDeps));
  app.onError(error => {
    assert.ok(error instanceof DeskError);
    return new Response(error.code, { status: error.status });
  });
  const post = (body: string, url = path) => app.request(url, { method: "POST", body, headers: { "x-wallet-signature": "test" } });
  return { app, post, calls, resume: () => post("{}", "/v1/ops/resume"), resumed: () => resumed };
}

test("only an operator on a manual desk can invoke the buyer", async () => {
  const { app, post, calls } = desk();
  assert.equal((await app.request(path, { method: "POST", body: status })).status, 401);
  for (const disabled of [{ board: undefined }, { buyer: undefined }, { boardAuto: {} }]) {
    const off = desk(disabled);
    assert.equal((await off.post(status)).status, 404);
    assert.deepEqual(off.calls, []);
  }
  for (const body of ["{", "{}", '{"action":"apply"}', '{"action":"status","send":true}', '{"action":"revoke","send":"true"}']) {
    assert.equal((await post(body)).status, 400);
  }
  assert.deepEqual(calls, []);
  const response = await post(status);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.deepEqual(await response.json(), { ok: true });
  const wantId = "0x" + "24".repeat(32);
  const plan = { action: "plan", wantId };
  assert.equal((await post(JSON.stringify({ ...plan, send: true }))).status, 400);
  assert.equal((await post(JSON.stringify({ action: "fill", wantId, send: true }))).status, 400);
  assert.equal((await post(JSON.stringify(plan))).status, 200);
  assert.deepEqual(calls, [{ action: "status" }, plan]);
});

test("a buyer hold blocks resume while a desk without a buyer keeps its existing checks", async () => {
  const held = desk({ buyer: { canResume: async () => false } });
  assert.equal((await held.resume()).status, 409);
  assert.equal(held.resumed(), 0);
  assert.equal((await desk({ buyer: undefined }).resume()).status, 200);
  assert.equal((await desk({ buyer: undefined, board: { canResume: async () => false } }).resume()).status, 409);
});

test("buyer writes invalidate an earlier resume check and block concurrent resume", async () => {
  const checking = Promise.withResolvers<void>();
  const proceed = Promise.withResolvers<void>();
  const writing = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  let checks = 0;
  const buyer = Object.assign(async () => {
    writing.resolve();
    await finish.promise;
    return { sent: true };
  }, {
    async canResume() {
      if (++checks > 1) return true;
      checking.resolve();
      await proceed.promise;
      return true;
    },
  });
  const { post, resume, resumed } = desk({ buyer });
  const prior = resume();
  await checking.promise;
  const pending = post(revoke);
  await writing.promise;
  assert.equal((await resume()).status, 409);
  finish.resolve();
  assert.equal((await pending).status, 200);
  proceed.resolve();
  assert.equal((await prior).status, 409);
  assert.equal(resumed(), 0);
  assert.equal((await resume()).status, 200);
  assert.equal(resumed(), 1);
});

test("buyer CLI requires a matching bounded file and a pinned origin", async t => {
  const dir = mkdtempSync(join(tmpdir(), "ops-buyer-"));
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
  const cli = ["buyer", "status", file];
  for (const input of ["{", revoke, '{"action":"status","send":true}', status.padEnd(65_537)]) {
    writeFileSync(file, input);
    assert.equal(await opsMain(cli, opts), 2);
  }
  writeFileSync(file, status.padEnd(65_536));
  for (const argv of [["buyer", "status"], ["buyer", "status", link], [...cli, "--now"], [...cli, "--send", "true"]]) {
    assert.equal(await opsMain(argv, opts), 2);
  }
  assert.equal(await opsMain(cli, opts), 1);
  assert.match(errors.at(-1)!, /Pin SHIPPED_AGENTS_PUBLIC_URL/);
});
