import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { keccak256, zeroAddress, zeroHash, type Address, type Hash, type Hex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { readBoardFile } from "../src/board/file.ts";
import { boardSettings, dedicatedBoard, type BoardChain } from "../src/board/chain.ts";
import { zeniJob, zeniTerms } from "../src/board/contract.ts";
import { boardFloor, boardRequest, boardWorker, enrollmentWorker, openBoard, withBoardLock } from "../src/board/worker.ts";
import type { Gateway } from "../src/board/gateway.ts";
import { CHAIN_ID } from "../src/chain.ts";
import { boundedUsage, MIN_OUTPUT, PRICED_MODELS, priceOf } from "../src/prices.ts";
import { reportExtra, reportReserve, SCREEN_MODEL, screenReserve } from "../src/board/write.ts";
import { sealer } from "../src/seal.ts";
import { opsMain, opsRoutes } from "../src/operator.ts";
import { DEV_PRICES, jobModelBudget, loadConfig } from "../src/config.ts";

const digest = (v: string) => keccak256(Buffer.from(v));
const params = JSON.stringify({ d: "Report the change in completed orders.", t: "Order volume" });
const paramsHash = digest(params);
const source = "Sales increased from 2 to 4 units.";
const text = "Completed orders doubled from two to four.";
const draft = { action: "draft", job: 1, paramsHash, source } as const;
const enroll = { action: "enroll" } as const;

function setup(t: TestContext, reservedOnly = false, reward = 1_000_000) {
  const bond = reward / 20;
  const dataDir = mkdtempSync(join(tmpdir(), "board-"));
  const keys = sealer(new Uint8Array(32).fill(17));
  t.after(() => { keys.close(); rmSync(dataDir, { recursive: true, force: true }); });
  const account = privateKeyToAccount(generatePrivateKey());
  const wallet = account.address;
  const raw = {
    reservedOnly, origin: "https://board.example", title: "Test", site: "board.example", name: "Reader",
    agentId: 7, wallet, poster: "0x" + "12".repeat(20), rewardMicro: reward, totalMicro: reward + bond,
    maxBondMicro: Math.max(50_000, bond), gasWei: "10000000", modelNanos: 500_000_000,
  };
  const model = PRICED_MODELS[0]!;
  const state = {
    now: 1_800_000_000, paused: true, ready: true, verified: true, approved: 0n, calls: [] as string[],
    held: false, hold: 300, ticketDelay: 0, withdraw: false, reorg: "",
    failed: "", gas: 10n, reverted: false, other: false, paid: false, kind: "pool", asks: "report",
  };
  const row = {
    block: "101", job: 1, paramsHash, created: state.now, deadline: state.now + 200_000, worker: zeroAddress as Address,
    status: 0, deliverable: zeroHash as Hash, locked: "0", paused: false, termsMatch: true, houseFunded: false,
  };
  const config = {
    dev: false, operators: [wallet], chainId: CHAIN_ID, inviteOnly: true, paused: true, dataDir,
    blocked: [], blockedWallets: [], model: { name: model, apiKey: "fixture" },
  };
  const ctx = {
    config,
    enclave: { mode: "tdx", composeHash: digest("measurement"), sealer: keys,
      attest: async (hash: Hash) => ({ type: "tdx", quote: hash, attestation: hash }) },
    pool: {
      get: () => ({ id: 7n, account, row: { kind: state.kind, status: "idle" } }),
      ready: () => state.ready,
    },
    pause: { state: () => state.paused },
    store: { tasks: { forAgent: () => [] } },
  };
  const chain: BoardChain = {
    checkChain: async () => {},
    identity: async () => {
      if (!state.verified) throw new Error("untrusted response");
      return digest("evidence");
    },
    job: async () => ({ ...row }),
    funded: async () => { if (state.failed === "funds") throw new Error("funding"); },
    allowance: async () => state.approved,
    reverted: async () => state.reverted,
    receipt: async () => (state.reverted ? "reverted" : "success"),
    standing: async () => "held",
    agreed: async () => { throw new Error("Not read in these tests."); },
    send: async (_, call, reserve, signed) => {
      reserve(state.gas);
      state.calls.push(call.operation);
      signed(digest(call.operation), state.calls.length);
      if (state.failed === call.operation) throw new Error("private receipt");
      switch (call.operation) {
        case "approve":
          state.approved = BigInt(bond);
          if (state.withdraw) state.held = false;
          if (state.reorg === "approve") row.created--;
          break;
        case "revoke": state.approved = 0n; break;
        case "accept":
          state.approved = 0n;
          Object.assign(row, { status: 1, worker: wallet, locked: String(bond) });
          break;
        case "deliver":
          Object.assign(row, { status: 2, deliverable: call.reportHash });
          break;
      }
    },
  };
  const gateway: Gateway = {
    job: async (id) => ({ id, deadline: row.deadline, status: "open", params, paramsHash, reward: BigInt(reward), reservedFor: state.other ? "Another" : state.held ? "Reader" : null, reservedUntil: state.now + state.hold }),
    login: async () => {
      state.calls.push("login");
      return {
        ticket: async () => {
          state.calls.push("ticket");
          if (state.failed === "ticket") throw new Error("ticket denied");
          state.now += state.ticketDelay;
          if (state.reorg === "ticket") row.created--;
          return { deadline: BigInt(state.now + 900), signature: "0x01" as Hex };
        },
        report: async (_, value) => {
          state.calls.push("upload");
          assert.equal(value, text);
          return { hash: digest(value), confirmed: false };
        },
      };
    },
  };
  const api = { stream: (p: { messages: { content: string }[] }) => ({ finalMessage: async () => {
    const usage = { input_tokens: 300, output_tokens: 80, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 };
    if ("job" in JSON.parse(p.messages[0]!.content)) {
      state.calls.push("screen");
      if (state.failed === "screen") throw new Error(source);
      return { model: SCREEN_MODEL, usage, stop_reason: "end_turn", content: [{ type: "text", text: JSON.stringify({ asks: state.asks, reason: "", allowed: state.asks === "report" }) }] };
    }
    state.calls.push("model");
    if (state.failed === "model") throw new Error(source);
    if (state.failed === "declined") return { model, usage, stop_reason: "end_turn", content: [{ type: "text", text: JSON.stringify({ status: "unsupported", text: "", evidence: "" }) }] };
    return {
      model, usage,
      stop_reason: "end_turn", content: [{ type: "text", text: JSON.stringify({ status: "complete", text, evidence: source }) }],
    };
  } }) };
  const { origin, site, title, name, agentId } = raw;
  const identity = { mode: "identity", origin, site, title, name, agentId, wallet };
  const enrollment = (change = {}, login = gateway.login) => {
    const s = boardSettings(JSON.stringify({ ...identity, ...change }));
    assert.ok("mode" in s);
    return enrollmentWorker(ctx as never, s, { checkChain: chain.checkChain, identity: chain.identity }, login, () => state.now);
  };
  const open = (change = {}) => {
    const s = boardSettings(JSON.stringify({ ...raw, ...change }));
    assert.ok(!("mode" in s));
    return boardWorker(ctx as never, s, chain, gateway, api as never, () => state.now);
  };
  const { run } = open();
  async function prepare() {
    await run(enroll);
    const result = await run(draft);
    assert.ok("reviewHash" in result && typeof result.reviewHash === "string");
    return { job: 1, reviewHash: result.reviewHash };
  }
  return { state, config, ctx, row, open, run, prepare, raw, wallet, dataDir, identity, enrollment, chain, gateway, api };
}

function parallel(t: TestContext, fixture = setup(t, true)) {
  const { ctx, state, raw, wallet, config } = fixture;
  const env = { SA_BOARD_PARALLEL: "1", SA_REPORT_BOARD: JSON.stringify(raw), SA_BOARD_RESERVE_USDG: "15" };
  Object.assign(config, { env, caps: [] });
  const desk = { id: 8n, account: { address: zeroAddress as Address }, row: { kind: "pool" } };
  const pool = Object.assign(ctx.pool, {
    dedicated: dedicatedBoard(env)!, boardReady: () => state.ready, rotating: (): boolean => false,
    ready: (row: unknown) => row === desk.row, pick: () => desk as typeof desk | null,
  });
  const tasks: object[] = [];
  Object.assign(ctx.store, { agents: { list: () => [] }, tasks: { forAgent: () => tasks } });
  return { ...fixture, desk, pool, tasks, env };
}

test("parallel settings require paid, reserved terms and a separate reserve", (t) => {
  const { env, raw, identity, wallet } = parallel(t);
  assert.equal(dedicatedBoard({}), undefined);
  assert.equal(dedicatedBoard({ SA_BOARD_PARALLEL: "0" }), undefined);
  assert.deepEqual(dedicatedBoard(env), { agentId: "7", wallet, reserve: 15_000_000n });
  for (const change of [{ SA_BOARD_PARALLEL: "true" }, { SA_BOARD_PARALLEL: "0" }, { SA_REPORT_BOARD: undefined },
    { SA_REPORT_BOARD: JSON.stringify(identity) }, { SA_REPORT_BOARD: JSON.stringify({ ...raw, reservedOnly: false }) },
    { SA_BOARD_RESERVE_USDG: undefined }, { SA_BOARD_RESERVE_USDG: "0" }, { SA_BOARD_RESERVE_USDG: "-1" }]) {
    assert.throws(() => dedicatedBoard({ ...env, ...change }));
  }
  const config = loadConfig({ ...DEV_PRICES, ...env, SA_DEV: "1", SA_PRICE_JOB_MAX: "5", SA_PRICE_JOB_MIN: "5",
    SA_BOND_DAY: "0.5", SA_CAPS: "[]", SA_ENGAGEMENT_REGISTRY: wallet });
  assert.equal(boardFloor(config).bondFloor, 15_000_000n);
  config.env!.SA_BOARD_RESERVE_USDG = "0.1";
  assert.equal(boardFloor(config).bondFloor, 500_000n);
});

test("a board assignment refuses outstanding desk tasks, a rotation or a different wallet", (t) => {
  const { open, tasks, pool, env } = parallel(t);
  for (const task of [{ state: "working" }, { state: "delivered", job_id: "1", outcome: null },
    { state: "failed", job_id: "1", outcome: null }, { state: "paid", job_id: "1", released_at: null }]) {
    tasks.push(task);
    assert.throws(() => open(), /outstanding desk work/);
    tasks.pop();
  }
  assert.throws(() => open({ reservedOnly: false }), /assignment/);
  pool.rotating = () => true;
  assert.throws(() => open(), /rotation/);
  pool.rotating = () => false;
  pool.dedicated.wallet = zeroAddress;
  assert.throws(() => open(), /assignment/);
  Object.assign(env, { SA_BOARD_PARALLEL: undefined, SA_BOARD_RESERVE_USDG: undefined });
  assert.throws(() => open(), /assignment/);
});

test("parallel hiring requires a readable, current enrollment on the same board terms", async (t) => {
  const { open, state, dataDir } = parallel(t);
  const worker = open();
  const canResume = () => worker.canResume!(async () => true);
  assert.equal(await canResume(), false);
  await worker.run(enroll);
  assert.equal(await canResume(), true);
  state.failed = "funds";
  await assert.rejects(canResume(), { code: "board_hold" });
  state.failed = "";
  assert.equal(await worker.canResume!(async () => { state.ready = false; return true; }), false);
  state.ready = true;
  state.now--;
  assert.equal(await canResume(), false);
  state.now++;
  await assert.rejects(open({ gasWei: "30000000" }).canResume!(async () => true), { code: "board_hold" });
  writeFileSync(join(dataDir, "board.sealed"), "invalid");
  await assert.rejects(canResume(), { code: "board_hold" });
});

test("the operator can resume only with a funded, separate worker and the board keeps its sealed enrollment", async (t) => {
  const original = setup(t, true);
  await original.run(enroll);
  const { ctx, state, row, open, pool, desk, wallet, tasks } = parallel(t, original);
  const board = open();
  let funded = false;
  let delay: Promise<void> | undefined;
  const started = Promise.withResolvers<void>();
  const app = opsRoutes({ ...ctx, board, gas: {}, chains: {}, till: {}, log: { info: () => {}, warn: () => {} },
    funding: async () => {
      if (delay) { started.resolve(); await delay; }
      return funded ? [] : [{}];
    },
    pause: {
      pause: () => { state.paused = true; return { since: state.now }; },
      resume: () => { state.paused = false; return null; },
    },
  } as never, async (_, next) => next());
  app.onError((error, c) => {
    assert.equal(Reflect.get(error, "code"), "board_hold");
    return c.text("held", 409);
  });
  const resume = async () => (await app.request("/resume", { method: "POST", body: "{}" })).status;
  assert.equal(await resume(), 409);
  funded = true;
  pool.pick = () => null;
  assert.equal(await resume(), 409);
  pool.pick = () => desk;
  desk.account.address = wallet;
  assert.equal(await resume(), 409);
  desk.account.address = zeroAddress;
  state.ready = false;
  assert.equal(await resume(), 409);
  state.ready = true;
  const checked = Promise.withResolvers<void>();
  delay = checked.promise;
  const stale = resume();
  await started.promise;
  assert.equal((await app.request("/pause", { method: "POST", body: JSON.stringify({ reason: "Stop new work" }) })).status, 200);
  checked.resolve();
  assert.equal(await stale, 409);
  assert.equal(state.paused, true);
  assert.equal(await board.canResume!(async () => { desk.id = 9n; return true; }), false);
  assert.equal(await resume(), 200);
  assert.equal(state.paused, false);
  state.held = true;
  row.deadline = state.now + 72 * 3600;
  tasks.push({ state: "working" });
  await assert.rejects(board.run(draft), /ready and idle/);
  tasks.pop();
  const report = await board.run(draft);
  const reviewHash = Reflect.get(report, "reviewHash");
  await board.run({ action: "accept", job: 1, reviewHash });
  await board.run({ action: "deliver", job: 1, reviewHash });
  assert.equal(row.status, 2);
  assert.equal(state.calls.filter((c) => c === "model").length, 1);
});

test("identity-only releases have no terms, model, contract writes or job actions", async (t) => {
  const { identity, config, ctx, raw, state, dataDir } = setup(t);
  for (const change of [{ mode: "report" }, { mode: undefined }, { origin: "http://board.example" }, { name: " Reader" },
    { poster: raw.poster }, { reservedOnly: true }, { modelNanos: raw.modelNanos }, { rewardMicro: 20 }, { ...raw }]) {
    assert.throws(() => boardSettings(JSON.stringify({ ...identity, ...change })));
  }
  Object.assign(config, { env: { SA_REPORT_BOARD: JSON.stringify(identity) }, model: undefined });
  const worker = openBoard(ctx as never, { reads: {} } as never)!;
  assert.equal(worker.agentId, String(identity.agentId));
  for (const req of [
    { action: "revoke", wallet: raw.wallet }, { action: "inspect", job: 1 }, draft,
    { action: "accept", job: 1, reviewHash: zeroHash }, { action: "deliver", job: 1, reviewHash: zeroHash },
  ] as const) await assert.rejects(worker.run(req), /only board status and enrollment/);
  await assert.rejects(worker.run({ action: "enroll", job: 1 } as never), /stopped/);
  assert.deepEqual(state.calls, []);
  assert.equal(existsSync(join(dataDir, "board.sealed")), false);
});

test("enrollment requires the measured, unblocked and idle pool wallet and successful board login", async (t) => {
  const { enrollment, config, state, wallet, dataDir, ctx } = setup(t);
  const standby = enrollment();
  const status = await standby.run({ action: "status" });
  assert.equal(Reflect.get(status, "enrolled"), null);
  assert.equal("eligibleAt" in status, false);
  assert.equal("settings" in status || "model" in status || "transactions" in status, false);
  for (const delta of [{ dev: true }, { chainId: 1 }, { paused: false }, { inviteOnly: false }, { operators: [] },
    { blockedWallets: [wallet] }, { blocked: [wallet] }]) {
    const restore = { ...config };
    Object.assign(config, delta);
    assert.throws(() => enrollment());
    Object.assign(config, restore);
  }
  ctx.enclave.mode = "dev";
  assert.throws(() => enrollment());
  ctx.enclave.mode = "tdx";
  for (const key of ["verified", "ready", "paused"] as const) {
    state[key] = false;
    await assert.rejects(standby.run(enroll), { code: "board_hold" });
    state[key] = true;
  }
  await assert.rejects(enrollment({ agentId: 8 }).run(enroll), /wallet/);
  await assert.rejects(enrollment({}, async () => { throw new Error("private login error"); }).run(enroll), /stopped/);
  assert.equal(existsSync(join(dataDir, "board-identity.sealed")), false);
  assert.deepEqual(state.calls, []);
});

test("a sealed identity carries its exact original enrollment into one terms journal without another login", async (t) => {
  const { enrollment, open, state, wallet, row, dataDir } = setup(t, true);
  const original = state.now;
  const worker = enrollment();
  const result = await Promise.allSettled([worker.run(enroll), worker.run(enroll)]);
  assert.deepEqual(result.map(r => r.status), ["fulfilled", "rejected"]);
  assert.equal(existsSync(join(dataDir, "board.sealed")), false);
  state.now += 30;
  assert.deepEqual(await enrollment().run(enroll), {
    mode: "identity", agentId: "7", wallet, name: "Reader", verified: true, enrolled: original,
  });
  for (const change of [{ title: "Other" }, { origin: "https://new.board.example" }, { name: "Other" }]) {
    await assert.rejects(enrollment(change).run(enroll), /stopped/);
    await assert.rejects(open(change).run(enroll), /stopped/);
  }
  assert.deepEqual(await open().run(enroll), { agentId: "7", wallet, enrolled: original });
  assert.deepEqual(state.calls, ["login"]);
  state.held = true;
  assert.equal(row.created, original);
  await open().run(draft);
  await assert.rejects(enrollment().run(enroll), /existing board journal/);
  await assert.rejects(open({ poster: "0x" + "34".repeat(20) }).run(enroll), /stopped/);
  await assert.rejects(open().run(draft), /reservation/);
  assert.deepEqual(state.calls, ["login", "screen", "model"]);
  rmSync(join(dataDir, "board.sealed"));
  await assert.rejects(enrollment().run(enroll), /receipt/);
  await assert.rejects(open().run(enroll), /receipt/);
});

test("neither a broken receipt nor an unreadable job journal starts a new enrollment", async (t) => {
  const { run, enrollment, state, dataDir } = setup(t);
  const path = join(dataDir, "board-identity.sealed");
  writeFileSync(path, "invalid");
  await assert.rejects(run(enroll), /stopped/);
  await assert.rejects(enrollment().run(enroll), /stopped/);
  rmSync(path);
  await enrollment().run(enroll);
  writeFileSync(join(dataDir, "board.sealed"), "invalid");
  await assert.rejects(run(enroll), /stopped/);
  await assert.rejects(enrollment().run(enroll), /existing board journal/);
  assert.deepEqual(state.calls, ["login"]);
});

test("links, directories, empty and oversized board files stop enrollment before decryption", async (t) => {
  const { run, enrollment, state, dataDir, ctx } = setup(t);
  const target = join(dataDir, "target");
  const decrypt = t.mock.method(ctx.enclave.sealer, "open");
  for (const name of ["board-identity.sealed", "board.sealed"]) {
    const path = join(dataDir, name);
    const refused = async () => {
      await assert.rejects(run(enroll), /stopped/);
      await assert.rejects(enrollment().run(enroll), { code: "board_hold" });
    };
    symlinkSync(target, path);
    await refused();
    writeFileSync(target, "linked");
    await refused();
    assert.equal(readFileSync(target, "utf8"), "linked");
    rmSync(target);
    rmSync(path);
    mkdirSync(path);
    await refused();
    rmSync(path, { recursive: true });
    for (const size of [0, 1024 * 1024 + 1]) {
      writeFileSync(path, Buffer.alloc(size));
      await refused();
    }
    rmSync(path);
  }
  assert.equal(decrypt.mock.callCount(), 0);
  assert.deepEqual(state.calls, []);
});

test("enroll once, inspect without a ticket, review before bonding, recover after restart and distinguish payment", async (t) => {
  const { run, open, row, state, dataDir } = setup(t);
  await run(enroll);
  await run(enroll);
  const view = await run({ action: "inspect", job: 1 });
  assert.equal(Reflect.get(view, "row").paramsHash, paramsHash);
  assert.equal(Reflect.get(view, "enrolled"), state.now);
  assert.equal("eligibleAt" in view, false);
  const result = await run(draft);
  assert.equal(Reflect.get(result, "text"), text);
  const reviewHash = digest(JSON.stringify(Reflect.get(result, "statement")));
  assert.equal(Reflect.get(result, "proof").quote, reviewHash);
  assert.ok(!readFileSync(join(dataDir, "board.sealed")).includes(text));
  assert.deepEqual(state.calls, ["login", "screen", "model"]);
  const accept = { action: "accept", job: 1, reviewHash } as const;
  await assert.rejects(run({ ...accept, reviewHash: zeroHash }), /digest/);
  await assert.rejects(run({ ...accept, job: 2 }), /digest/);
  await assert.rejects(run({ ...accept, action: "deliver" }), /acceptance/);
  row.houseFunded = true;
  await assert.rejects(run(accept), /reviewed runtime/);
  row.houseFunded = false;
  await open().run(accept);
  assert.equal(row.status, 1);
  await assert.rejects(run(accept), /open reports/);
  row.termsMatch = false;
  const delivery = await run({ ...accept, action: "deliver" });
  assert.equal(Reflect.get(delivery, "paymentConfirmed"), false);
  assert.equal(row.deliverable, digest(text));
  row.status = 3;
  const status = await open().run({ action: "status" });
  assert.equal(Reflect.get(status, "paymentConfirmed"), true);
  assert.deepEqual(state.calls, ["login", "screen", "model", "login", "ticket", "approve", "accept", "login", "upload", "deliver"]);
});

test("a draft whose text counts past modelNanos is refused before the job is reserved, and drafts on a modelNanos that covers it", async (t) => {
  const wide = `${source} ${"서울의 반도체 수출은 지난해 같은 달보다 늘었고 재고는 줄었다. ".repeat(130).trim()}`;
  assert.ok(reportExtra("", wide) > 0);
  const { state, config, open } = setup(t);
  const least = Number(screenReserve() + reportReserve(config.model.name));
  const small = open({ modelNanos: least }).run;
  await small(enroll);
  await assert.rejects(small({ ...draft, source: wide }), /larger model reserve than modelNanos/);
  assert.deepEqual(state.calls, ["login"], "no model call");
  await small(draft);
  assert.deepEqual(state.calls, ["login", "screen", "model"], "the job was not reserved, so a reference that fits drafts");
  const ample = setup(t);
  await ample.run(enroll);
  assert.equal(Reflect.get(await ample.run({ ...draft, source: wide }), "text"), text);
});

test("a 5 USDG board job drafts with a job model share and cap set, which do not reach board work", async (t) => {
  const { open, state, config, raw } = setup(t, false, 5_000_000);
  const capped = loadConfig({ ...DEV_PRICES, SA_DEV: "1", SA_CAPS: "[]", SA_ENGAGEMENT_REGISTRY: zeroAddress,
    SA_HIRE_MIN: "120", SA_PRICE_JOB_MIN: "14", SA_PRICE_JOB_MAX: "900", SA_HIRE_BOND_CAP: "12",
    SA_TASK_MODEL_CAP: "40", SA_TASK_MODEL_SHARE_BPS: "4000", SA_REPORT_READING: "0", SA_REPORT_EDIT: "0" });
  Object.assign(config, { taskCostNanos: capped.taskCostNanos, taskModelShareBps: capped.taskModelShareBps, env: capped.env });
  // As a desk job at this share, 5 USDG would not cover one desk model request; the board's report reserve is its own.
  const share = jobModelBudget(capped, BigInt(raw.rewardMicro))!;
  assert.equal(share, 2_000_000_000);
  assert.ok(share < boundedUsage(config.model.name, MIN_OUTPUT).costNanos);
  const { run } = open();
  await run(enroll);
  const result = await run(draft);
  assert.equal(Reflect.get(result, "text"), text);
  assert.deepEqual(state.calls, ["login", "screen", "model"]);
});

test("refuse unsafe releases, roles, missing holds, duplicate drafts and concurrent use", async (t) => {
  const { open, run, state, config, raw } = setup(t);
  for (const change of [{ poster: raw.wallet }, { totalMicro: 1 }, { rewardMicro: 777 }, { maxBondMicro: 1 }, { target: raw.wallet }]) {
    assert.throws(() => boardSettings(JSON.stringify({ ...raw, ...change })));
  }
  for (const key of ["dev", "paused", "inviteOnly"] as const) {
    config[key] = !config[key];
    assert.throws(open);
    config[key] = !config[key];
  }
  config.operators.push(raw.wallet);
  assert.throws(open);
  config.operators.pop();
  await run(enroll);
  state.kind = "seat";
  await assert.rejects(run(draft), /wallet/);
  state.kind = "pool";
  state.other = true;
  await assert.rejects(run(draft), /reserved/);
  state.other = false;
  await assert.rejects(run({ ...draft, paramsHash: zeroHash }), /brief hash/);
  const results = await Promise.allSettled([run(draft), run(draft)]);
  assert.deepEqual(results.map(r => r.status), ["fulfilled", "rejected"]);
  await assert.rejects(open().run(draft), /reservation/);
  assert.deepEqual(state.calls, ["login", "screen", "model"]);
});

test("failed generation consumes the reservation without echoing private data", async t => {
  const { open, run, state } = setup(t);
  await run(enroll);
  state.failed = "model";
  await assert.rejects(run(draft), /Board operation stopped/);
  await assert.rejects(open().run(draft), /reservation/);
  assert.deepEqual(state.calls, ["login", "screen", "model"]);
});

test("a job the screen refuses, or cannot read, never claims the agent, and a declined draft frees it for its next job", async t => {
  const { run, open, state } = setup(t);
  await run(enroll);
  const reservation = async () => Reflect.get(await open().run({ action: "status" }), "reservation");
  const done = async () => Reflect.get(await open().run({ action: "status" }), "done") as { job: number; refused?: string; declined?: string; modelNanos: number }[];
  state.asks = "money";
  await assert.rejects(run({ ...draft, job: 2 }), /more than writing \(money\), so the job is not claimed/);
  assert.deepEqual((await done()).map((d) => [d.job, d.refused, d.modelNanos > 0]), [[2, "money", true]], "the screen's spend is on the record");
  state.asks = "report";
  const screens = state.calls.length;
  await assert.rejects(run({ ...draft, job: 2 }), /model screen refused this job for this agent before/);
  assert.equal(state.calls.length, screens, "and it is not paid for twice");
  state.failed = "screen";
  await assert.rejects(run(draft), /gave no clear answer, so the job is not claimed/);
  assert.equal(await reservation(), undefined);
  assert.ok(!state.calls.includes("model"), "no draft is paid for");

  state.failed = "declined";
  await assert.rejects(run(draft), /cannot support this report\. The model spend counts\. The job is not claimed, and the agent is free/);
  assert.equal(await reservation(), undefined);
  const declined = (await done()).find((d) => d.declined)!;
  // The screen on Claude Haiku 5.5 and the draft on the desk's model, each at 300 tokens read and 80 written.
  const screenCost = (300 * 0.1 + 80 * 0.5) * 1_000;
  const draftCost = (300 * priceOf(PRICED_MODELS[0]!)!.input + 80 * priceOf(PRICED_MODELS[0]!)!.output) * 1_000;
  assert.deepEqual([declined.job, declined.declined, declined.modelNanos], [1, digest(source), screenCost + draftCost]);
  state.failed = "";
  const calls = state.calls.length;
  await assert.rejects(open().run(draft), /declined this job with this reference/);
  assert.equal(state.calls.length, calls, "the same request is not paid for twice");
  // Another reference may do, and so may another job.
  const other = `${source} Orders were counted weekly.`;
  assert.equal(Reflect.get(await run({ ...draft, source: other }), "text"), text);
  assert.equal((await reservation() as { job: number }).job, 1);
});

test("a missed acceptance leaves a zero-only revocation path despite stale evidence", async t => {
  const { open, run, state, prepare, wallet } = setup(t);
  const pin = await prepare();
  state.failed = "accept";
  await assert.rejects(run({ ...pin, action: "accept" }), /stopped/);
  await assert.rejects(run({ ...pin, action: "accept" }), /existing transactions/);
  state.ready = state.verified = false;
  state.now--;
  const status = await open().run({ action: "status" });
  assert.equal(Reflect.get(status, "allowance"), "50000");
  assert.match(Reflect.get(status, "enrollmentError"), /enrollment/);
  await assert.rejects(run({ action: "revoke", wallet: zeroAddress }), /wallet/);
  await run({ action: "revoke", wallet });
  assert.equal(state.approved, 0n);
});

test("a failed delivery requires a confirmed revert and never uploads twice", async t => {
  const { open, run, state, prepare } = setup(t);
  const pin = await prepare();
  await run({ ...pin, action: "accept" });
  state.failed = "deliver";
  await assert.rejects(run({ ...pin, action: "deliver" }), /stopped/);
  state.failed = "";
  await assert.rejects(open().run({ ...pin, action: "deliver" }), /existing delivery/);
  state.reverted = true;
  await run({ ...pin, action: "deliver" });
  assert.equal(state.calls.filter(c => c === "upload").length, 1);
});

test("recheck funds after drafting and leave gas for recovery", async t => {
  const { run, state, prepare } = setup(t);
  const pin = await prepare();
  state.failed = "funds";
  await assert.rejects(run({ ...pin, action: "accept" }), /stopped/);
  assert.deepEqual(state.calls, ["login", "screen", "model"]);
  state.failed = "";
  state.gas = 9_000_000n;
  await assert.rejects(run({ ...pin, action: "accept" }), /gas budget/);
  assert.equal(state.approved, 0n);
});

test("operator command rejects extra parameters and refuses to sign a different action", async t => {
  const { dataDir } = setup(t);
  assert.equal(boardRequest.safeParse({ ...draft, data: "0x" }).success, false);
  const path = join(dataDir, "input.json");
  writeFileSync(path, JSON.stringify(draft));
  let reached = false;
  const result = await opsMain(["board", "inspect", path], {
    env: { SA_OPERATOR_KEY: generatePrivateKey() }, fetcher: async () => { reached = true; throw new Error(); }, err: () => {},
  });
  assert.equal(result, 2);
  assert.equal(reached, false);
});

test("operator inputs use one regular file of bounded size and valid UTF-8", t => {
  const { dataDir } = setup(t);
  const path = join(dataDir, "data");
  const link = join(dataDir, "other");
  writeFileSync(path, "例");
  assert.equal(readBoardFile(path, 3), "例");
  assert.throws(() => readBoardFile(path, 2));
  assert.throws(() => readBoardFile(dataDir, 3));
  symlinkSync(path, link);
  assert.throws(() => readBoardFile(link, 3));
  writeFileSync(path, Buffer.from([0xff]));
  assert.throws(() => readBoardFile(path, 3));
});

test("an unfunded wallet cannot consume the one report reservation", async (t) => {
  const { state, run } = setup(t);
  await run(enroll);
  state.failed = "funds";
  await assert.rejects(run(draft), /Board operation stopped/);
  assert.ok(!state.calls.includes("model"));
  state.failed = "";
  assert.ok("reviewHash" in await run(draft));
});

test("drafts require a confirmed enrollment and a clock at or after that enrollment", async (t) => {
  const { state, run, open } = setup(t);
  const status = await run({ action: "status" });
  assert.equal(Reflect.get(status, "enrolled"), null);
  assert.equal("eligibleAt" in status, false);
  await assert.rejects(run(draft), /enrollment/);
  assert.deepEqual(state.calls, []);
  const stamp = state.now;
  await run(enroll);
  state.now--;
  await assert.rejects(open().run(draft), /enrollment/);
  await assert.rejects(open().run(enroll), /enrollment/);
  state.now += 60;
  assert.equal(Reflect.get(await open().run(enroll), "enrolled"), stamp);
  assert.deepEqual(state.calls, ["login"]);
});

test("a fresh reservation can proceed immediately only with the board's ticket", async (t) => {
  const { state, run, row, prepare } = setup(t, true);
  state.held = true;
  row.deadline = state.now + 72 * 3600;
  const report = await prepare();
  const accept = { action: "accept", ...report } as const;
  state.failed = "ticket";
  await assert.rejects(run(accept), { code: "board_hold" });
  assert.equal(state.approved, 0n);
  assert.deepEqual(state.calls, ["login", "screen", "model", "login", "ticket"]);
  state.failed = "";
  await run(accept);
  assert.equal(row.status, 1);
  assert.equal(state.now, row.created);
  assert.deepEqual(state.calls.slice(5), ["login", "ticket", "approve", "accept"]);
});

test("a reserved job cannot predate enrollment or have a future posting time", async (t) => {
  const { state, run, row } = setup(t, true);
  await run(enroll);
  state.held = true;
  row.deadline = state.now + 72 * 3600;
  row.created = state.now - 1;
  await assert.rejects(run(draft), /posting time/);
  row.created = state.now + 1;
  await assert.rejects(run(draft), /posting time/);
  assert.deepEqual(state.calls, ["login"]);

  row.created = state.now;
  const report = await run(draft);
  assert.ok("reviewHash" in report && typeof report.reviewHash === "string");
  row.created--;
  await assert.rejects(run({ action: "accept", job: 1, reviewHash: report.reviewHash }), /posting time/);
  assert.deepEqual(state.calls, ["login", "screen", "model"]);
});

test("a reserved job must still belong to this agent before model use and bond approval", async (t) => {
  const { state, run, row } = setup(t, true);
  await run(enroll);
  await assert.rejects(run(draft), /reservation/);
  state.held = true;
  row.deadline = state.now + 48 * 3600;
  await assert.rejects(run(draft), /48 hours/);
  row.deadline = state.now + 72 * 3600;
  state.hold = 120;
  await assert.rejects(run(draft), /reservation/);
  assert.ok(!state.calls.includes("model"));
  state.hold = 300;
  const report = await run(draft);
  assert.ok("reviewHash" in report && typeof report.reviewHash === "string");
  const accept = { action: "accept", job: 1, reviewHash: report.reviewHash } as const;
  state.held = false;
  await assert.rejects(run(accept), /reservation/);
  state.held = true;
  state.ticketDelay = 181;
  await assert.rejects(run(accept), /reservation/);
  assert.ok(!state.calls.includes("approve"));
  assert.equal(state.approved, 0n);
});

test("a change in posting time stops the next signature before and after approval", async (t) => {
  const { state, run, row, prepare } = setup(t, true);
  state.held = true;
  row.deadline = state.now + 4 * 86_400;
  const report = await prepare();
  state.reorg = "ticket";
  await assert.rejects(run({ action: "accept", ...report }), /before approving/);
  assert.equal(state.approved, 0n);
  assert.ok(!state.calls.includes("approve"));

  row.created++;
  state.reorg = "approve";
  await assert.rejects(run({ action: "accept", ...report }), /Revoke the allowance/);
  assert.equal(state.approved, 50_000n);
  assert.ok(!state.calls.includes("accept"));
});

test("withdrawal during approval stops acceptance and leaves a revocable allowance", async (t) => {
  const { state, run, row, prepare, wallet } = setup(t, true);
  state.held = true;
  row.deadline = state.now + 4 * 86_400;
  const report = await prepare();
  state.withdraw = true;
  await assert.rejects(run({ action: "accept", ...report }), /Revoke the allowance/);
  assert.equal(state.approved, 50_000n);
  assert.ok(!state.calls.includes("accept"));
  await run({ action: "revoke", wallet });
  assert.equal(state.approved, 0n);
});

test("the approved Reader can accept and deliver under the ZENI hold after the first 24 hours", async t => {
  const { state, ctx, row, raw, dataDir, chain, gateway, api } = setup(t);
  const { id: job, wallet, poster, agentId, name, origin, reward, bond, paramsHash, created, deadline, reservedUntil } = zeniJob;
  state.now = reservedUntil - 900;
  const settings = boardSettings(JSON.stringify({ ...raw, origin, site: "tokyofuturo.xyz", title: "Tokyo Futuro", name, agentId, wallet, poster }));
  assert.ok(!("mode" in settings));
  const agent = { id: BigInt(agentId), account: { address: wallet }, row: { kind: "pool", status: "idle" } };
  const context = { ...ctx, pool: { ...ctx.pool, get: () => agent } };
  Object.assign(row, { job, paramsHash, created, deadline });
  gateway.job = async () => ({ id: job, status: "open", deadline, params, paramsHash, reward, reservedFor: name, reservedUntil });
  chain.funded = async id => { assert.equal(id, job); };
  chain.allowance = async id => id === job ? state.approved : 0n;
  const send = chain.send;
  chain.send = async (agent, call, reserve, signed) => {
    assert.equal(call.job, job);
    await send(agent, call, reserve, signed);
    if (call.operation === "approve") state.approved = bond;
    if (call.operation === "accept") Object.assign(row, { worker: wallet, locked: String(bond) });
  };
  const open = () => boardWorker(context as never, settings, chain, gateway, api as never, () => state.now, {
    path: join(dataDir, "reader.sealed"), enrolled: created - 3600,
    verifyZeni: async reference => {
      if (reference !== source) throw new Error("unverified source");
      return "Report the change in completed orders.";
    },
  });
  const reader = open();
  await reader.run(enroll);
  await withBoardLock(String(agentId), async () => {
    await assert.rejects(reader.run({ action: "inspect", job }), /operation is in progress/);
  });
  const request = { ...draft, job, paramsHash };
  await assert.rejects(reader.run({ ...request, source: "Different data" }));
  assert.deepEqual(state.calls, []);
  const report = await reader.run(request) as { statement: Record<string, unknown>; reviewHash: Hash };
  for (const [key, value] of Object.entries(zeniTerms)) assert.equal(report.statement[key], value);
  assert.equal(report.statement.rewardMicro, undefined);
  const review = { job, reviewHash: report.reviewHash };
  const restored = open();
  state.now = reservedUntil - 120;
  await assert.rejects(restored.run({ ...review, action: "accept" }), /reservation/);
  state.now = reservedUntil - 600;
  await restored.run({ ...review, action: "accept" });
  assert.equal(row.locked, "20000000000000000000");
  assert.equal(state.approved, 0n);
  state.now = reservedUntil + 60;
  await open().run({ ...review, action: "deliver" });
  assert.equal(row.deliverable, report.statement.reportHash);
  assert.deepEqual(state.calls, ["screen", "model", "login", "ticket", "approve", "accept", "login", "upload", "deliver"]);
});

/** The Reader's ZENI job as the first ZENI test sets it up, with `change` to the settings, the desk's policy or the worker. */
function readerSetup(t: TestContext, { settings: over = {}, blocked = [] as string[], own = true } = {}) {
  const fixture = setup(t);
  const { state, ctx, row, raw, dataDir, chain, gateway, api } = fixture;
  const { id: job, wallet, poster, agentId, name, origin, reward, bond, paramsHash, created, deadline, reservedUntil } = zeniJob;
  state.now = reservedUntil - 900;
  const settings = boardSettings(JSON.stringify({ ...raw, origin, site: "tokyofuturo.xyz", title: "Tokyo Futuro", name, agentId, wallet, poster, ...over }));
  assert.ok(!("mode" in settings));
  const agent = { id: BigInt(agentId), account: { address: wallet }, row: { kind: "pool", status: "idle" } };
  const context = { ...ctx, config: { ...ctx.config, blocked }, pool: { ...ctx.pool, get: () => agent } };
  Object.assign(row, { job, paramsHash, created, deadline });
  const holds: string[] = [];
  gateway.job = async () => ({ id: job, status: "open", deadline, params, paramsHash, reward, reservedFor: holds.shift() ?? name, reservedUntil });
  chain.funded = async () => {};
  chain.allowance = async (id) => id === job ? state.approved : 0n;
  const send = chain.send;
  chain.send = async (who, call, reserve, signed) => {
    await send(who, call, reserve, signed);
    if (call.operation === "approve") state.approved = bond;
  };
  const open = () => boardWorker(context as never, settings, chain, gateway, api as never, () => state.now, own ? {
    path: join(dataDir, "reader.sealed"), enrolled: created - 3600, verifyZeni: async () => "Report the change in completed orders.",
  } : undefined);
  return { ...fixture, open, holds, request: { ...draft, job, paramsHash } };
}

test("the ZENI job is the approved Reader's alone, refused while the desk blocks its token, and held to its name up to the approval", async (t) => {
  const job = zeniJob.id;
  // Another name, or a desk without the Reader's own journal, cannot take it.
  for (const options of [{ settings: { name: "Reader" } }, { own: false }]) {
    const { open, state } = readerSetup(t, options);
    if (options.own !== false) await open().run(enroll);
    await assert.rejects(open().run({ action: "inspect", job }), /Only the approved Reader may take this ZENI assignment/, JSON.stringify(options));
    assert.deepEqual(state.calls.filter((c) => c !== "login"), []);
  }
  const blocked = readerSetup(t, { blocked: [zeniJob.token] });
  await blocked.open().run(enroll);
  await assert.rejects(blocked.open().run({ action: "inspect", job }), /ZENI token policy/);

  // The hold moves to another name after the ticket: the bond is never approved.
  const { open, state, holds, request } = readerSetup(t);
  const reader = open();
  await reader.run(enroll);
  const report = await reader.run(request) as { reviewHash: Hash };
  state.now = zeniJob.reservedUntil - 600;
  holds.push(zeniJob.name, "Another Reader");
  await assert.rejects(open().run({ action: "accept", job, reviewHash: report.reviewHash }), /reservation/);
  assert.ok(!state.calls.includes("approve"), "no approval was sent");
});
