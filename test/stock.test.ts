import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { decodeFunctionData, getAddress, keccak256, stringToBytes, zeroAddress, zeroHash, type Address, type Hash } from "viem";
import { DeskError } from "../src/errors.ts";
import { StockApplicationRefused } from "../src/board/stock-gateway.ts";
import { CHAIN_ID, SendError, type Chains } from "../src/chain.ts";
import { zeniJob as reader } from "../src/board/contract.ts";
import { stockAbi, stockBoard, stockTokens, type StockJob } from "../src/board/stock-chain.ts";
import { openStock, stockRequest } from "../src/board/stock.ts";
import { withBoardLock } from "../src/board/worker.ts";

const digest = (text: string) => keccak256(stringToBytes(text));
const job = 100;
const status = { action: "status", job } as const;
const join = { action: "join", send: true } as const;
const note = "I can check the figures against two readers.";
const report = "The figures match both readers at block 123.";
const statement = "Example eligibility statement.";

const confirm = { action: "confirm", statement, ownerConfirmed: true, send: true } as const;

function fixture(t: TestContext, enrolled: number | null = 1_799_913_600) {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  const clock = 1_800_000_000;
  const row: StockJob = {
    poster: reader.poster, worker: zeroAddress, token: stockTokens.AMZN, amount: 5_600_000_000_000_000n,
    status: 1, terms: digest("job"), delivery: zeroHash, at: clock, deadline: clock + 86_400, reviewWindow: 3600,
    deliveredAt: 0, rejectedAt: 0, disputedAt: 0, nonce: 10, payment: null,
  };
  const writes: string[] = [];
  const calls: string[] = [];
  const feed = { at: clock, contract: stockBoard, ok: true, live: true, jobs: [] as object[] };
  const flags = {
    resumed: true, stopBeforeSign: false, paused: true, rotating: false, busy: false, blocked: [] as Address[], gas: 1n, funds: 10n ** 18n,
    receiptLost: false, refuseApp: false, pending: false, refuse: false, loseApp: false, loseTx: false, withdraw: false, change: false, role: false,
    fleet: [] as Address[],
  };
  const fleet = {
    origin: reader.origin, site: "tokyofuturo.xyz", title: "Tokyo Futuro", poster: reader.poster,
    rewardMicro: 5_000_000, totalMicro: 5_250_000, maxBondMicro: 250_000, gasWei: "1000000000", modelNanos: 100,
    names: ["Other"], signedIn: enrolled === null ? [] : [{ agentId: reader.agentId, wallet: reader.wallet, name: reader.name, enrolled }],
  };
  const agent = {
    id: BigInt(reader.agentId), row: { kind: "pool", status: "idle" },
    account: { address: reader.wallet, signMessage: () => { calls.push("sign"); assert.fail("A mock session should never sign."); } },
  };
  const ctx = {
    config: { env: { SA_REPORT_BOARD: JSON.stringify(fleet) }, chainId: CHAIN_ID, operators: [reader.poster],
      paused: true, dev: false, blocked: [], blockedWallets: flags.blocked },
    enclave: { mode: "tdx", composeHash: digest("release"), sealer: { seal: (v: Buffer) => v, open: (v: Buffer) => v } },
    store: { db, tasks: { forAgent: () => flags.busy ? [{ state: "paid", job_id: 1, outcome: null }] : [] } },
    pool: { get: () => agent, all: () => [agent, ...flags.fleet.map(address => ({ account: { address } }))], ready: () => true, rotating: () => flags.rotating },
    pause: { state: () => flags.paused ? {} : null },
    resumed: () => flags.resumed,
  } as unknown as Parameters<typeof openStock>[0];
  const chains = {
    chain: { id: CHAIN_ID }, writer: () => ({ chain: { id: CHAIN_ID } }),
    reads: {
      getGasPrice: async () => flags.gas, estimateFeesPerGas: async () => ({ maxFeePerGas: 1n }), getBalance: async () => flags.funds,
      getTransactionCount: async () => row.nonce + Number(flags.pending), estimateGas: async () => 55_000n,
      waitForTransactionReceipt: async ({ hash }: { hash: Hash }) => ({ status: "success", transactionHash: hash, blockNumber: 89n }),
    },
  } as unknown as Chains;
  function start() {
    return openStock(ctx, chains, {
      now: () => row.at, identity: async () => digest("evidence"),
      request: async (url, opts) => {
        assert.equal(url, reader.origin + "/mcp");
        assert.equal(opts?.redirect, "error");
        assert.deepEqual(JSON.parse(String(opts?.body)).params, { name: "stock_jobs", arguments: {} });
        return Response.json({ jsonrpc: "2.0", id: 1, result: { content: [{ type: "text", text: JSON.stringify(feed) }] } });
      },
      read: async () => {
        if (flags.receiptLost && row.status === 3) throw new DeskError(409, "two_readers", "Nothing was sent.");
        return { block: 90n, value: { ...row } };
      },
      login: async who => {
        assert.equal(who.wallet, reader.wallet);
        assert.equal(who.agentId, agent.id);
        calls.push("login");
        if (flags.stopBeforeSign) {
          flags.resumed = false;
          await who.sign("challenge");
        }
        if (flags.change) row.amount++;
        return {
          eligibility: async () => ({ statement }),
          confirm: async value => { assert.equal(value, statement); calls.push("confirm"); },
          join: async () => { calls.push("join"); },
          apply: async (id, value) => {
            assert.equal(id, job);
            assert.equal(value, note);
            calls.push("apply");
            if (flags.refuseApp) throw new StockApplicationRefused("full");
            if (flags.loseApp) throw new Error("sensitive content");
          },
          role: async () => flags.role ? "applicant" : null,
          deliver: async (id, value) => {
            assert.equal(id, job);
            assert.equal(value, report);
            calls.push("upload");
            if (flags.withdraw) row.worker = zeroAddress;
          },
        };
      },
      broadcast: async (_, sender, tx, record) => {
        assert.equal(sender.address, reader.wallet);
        assert.equal(tx.to, stockBoard);
        assert.equal(tx.value, undefined);
        const { functionName, args } = decodeFunctionData({ abi: stockAbi, data: tx.data! });
        assert.equal(args[0], BigInt(job));
        writes.push(functionName);
        const hash = digest(String(writes.length));
        record!(hash, row.nonce);
        if (flags.refuse) throw new SendError("rejected", hash, "refused");
        if (flags.loseTx) throw new Error("lost reply");
        row.nonce++;
        if (functionName === "deliver") {
          assert.equal(args[1], digest(report));
          row.status = 3;
          row.delivery = args[1];
          row.deliveredAt = row.at;
        } else {
          assert.equal(functionName, "claim");
          row.status = 6;
          row.payment = hash;
        }
        return hash;
      },
    });
  }
  const run = start();
  async function requests() {
    const { quote } = await run(status) as { quote: Hash };
    return {
      apply: { action: "apply", job, quote, note, send: true },
      deliver: { action: "deliver", job, quote, report, send: true },
      claim: { action: "claim", job, quote, send: true },
    } as const;
  }
  async function assigned() {
    const req = await requests();
    await run(confirm);
    await run(join);
    await run(req.apply);
    row.status = 2;
    row.worker = reader.wallet;
    return req;
  }
  return { run, start, calls, writes, flags, row, requests, assigned, feed };
}

test("stock requests have no stake, sale, transfer, custom target or implicit eligibility confirmation", () => {
  for (const action of ["stake", "assign", "sell", "approve", "transfer", "dispute", "post"]) {
    assert.equal(stockRequest.safeParse({ action, send: true }).success, false);
  }
  for (const request of [{ ...join, desk: "stake" }, { ...join, send: "true" }, { ...join, token: "bad" },
    { ...status, send: true }, { action: "confirm", statement, send: true }, { ...status, contract: reader.wallet },
    { action: "apply", job, note: "hidden\u200btext", quote: zeroHash }]) {
    assert.equal(stockRequest.safeParse(request).success, false);
  }
});

test("stock writes and login require a successful release resume on this boot", async t => {
  const { run, start, calls, writes, flags, requests, row } = fixture(t);
  flags.resumed = false;
  const { apply, deliver, claim } = await requests();
  await run({ action: "list" });
  await run({ action: "join" });
  for (const request of [{ action: "eligibility", send: true }, confirm, join, apply, deliver, claim] as const) {
    await assert.rejects(run(request), /fleet release/);
  }
  assert.equal(calls.length, 0);
  assert.equal(writes.length, 0);

  flags.resumed = true;
  await run(confirm);
  await run(join);
  flags.resumed = false;
  await assert.rejects(start()(apply), /fleet release/);
  assert.deepEqual(calls, ["login", "confirm", "login", "join"]);
  flags.resumed = true;
  await run(apply);
  row.status = 2;
  row.worker = reader.wallet;
  flags.resumed = false;
  await assert.rejects(start()(deliver), /fleet release/);
  assert.ok(!calls.includes("upload"));
  assert.equal(writes.length, 0);
  flags.resumed = true;
  await run(deliver);
  row.at += row.reviewWindow + 1;
  flags.resumed = false;
  await assert.rejects(start()(claim), /fleet release/);
  assert.deepEqual(writes, ["deliver"]);
});

test("stock login rechecks the release before the Reader signs a challenge", async t => {
  const { run, calls, writes, flags } = fixture(t);
  flags.stopBeforeSign = true;
  await assert.rejects(run(join), /fleet release/);
  assert.deepEqual(calls, ["login"]);
  assert.deepEqual(writes, []);
});

test("a missing or future Reader enrollment stops eligibility before login", async t => {
  for (const enrolled of [null, 1_800_000_001]) {
    const { run, calls } = fixture(t, enrolled);
    await assert.rejects(run({ action: "eligibility", send: true }), /existing Tokyo enrollment/);
    assert.deepEqual(calls, []);
  }
});

test("stock previews do not sign in, submit, or confirm eligibility", async t => {
  const { run, calls, writes, flags } = fixture(t);
  flags.paused = false;
  await run(status);
  await run({ action: "eligibility" });
  await run({ action: "confirm", statement, ownerConfirmed: true });
  await run({ action: "join" });
  await assert.rejects(run(join), /paused/);
  flags.paused = true;
  flags.busy = true;
  await assert.rejects(run(join), /paused/);
  flags.busy = false;
  flags.rotating = true;
  await assert.rejects(run(join), /paused/);
  flags.rotating = false;
  await withBoardLock(String(reader.agentId), () => assert.rejects(run(join), /in progress/));
  assert.deepEqual(calls, []);
  assert.deepEqual(writes, []);
  const answer = await run({ action: "eligibility", send: true });
  assert.deepEqual(answer, { agentId: String(reader.agentId), wallet: reader.wallet, statement });
  assert.deepEqual(calls, ["login"]);
  assert.deepEqual(writes, []);
  const state = await run({ action: "status" });
  assert.deepEqual(state, { agentId: String(reader.agentId), wallet: reader.wallet, joinedAt: null, confirmed: null, active: null });
  await run(join);
  assert.deepEqual(calls, ["login", "login", "join"]);
  await run(confirm);
  assert.deepEqual(calls.slice(-2), ["login", "confirm"]);
});

test("only reviewed open stock jobs can receive a single application, even on restart", async t => {
  const { run, requests, flags, row, start, calls } = fixture(t);
  const { apply } = await requests();
  await assert.rejects(run(apply), /Join/);
  await run(join);
  await assert.rejects(run(apply), /eligibility/);
  await run(confirm);
  await run({ ...apply, send: undefined });
  flags.blocked.push(stockTokens.AMZN);
  await assert.rejects(run(apply), /policy/);
  flags.blocked.length = 0;
  row.status = 2;
  await assert.rejects(run(apply), /open/);
  row.status = 1;
  flags.change = true;
  await assert.rejects(run(apply), /terms/);
  flags.change = false;
  row.amount--;
  assert.deepEqual(calls, ["login", "join", "login", "confirm", "login"]);
  flags.loseApp = true;
  await assert.rejects(run(apply), /recorded attempts/);
  await assert.rejects(start()(apply), /Reconcile/);
  flags.role = true;
  assert.deepEqual(await start()(apply), { action: "apply", job, sent: false, applied: true });
  await start()(apply);
  assert.equal(calls.filter(s => s === "apply").length, 1);
  const { quote } = await run({ ...status, job: job + 1 }) as { quote: Hash };
  await assert.rejects(run({ ...apply, job: job + 1, quote }), /outstanding/);
});

test("delivery and claims bind the report, job, recipient and review window across restarts", async t => {
  const { assigned, run, row, start, calls, writes } = fixture(t);
  const { deliver, claim } = await assigned();
  await run({ ...deliver, send: undefined });
  assert.deepEqual(writes, []);
  assert.ok(!calls.includes("upload"));
  await assert.rejects(run({ ...deliver, quote: zeroHash }), /terms/);
  row.worker = reader.poster;
  await assert.rejects(run(deliver), /assignment/);
  row.worker = reader.wallet;
  const result = await start()(deliver);
  assert.deepEqual(result, { action: "deliver", job, sent: true, hash: digest("1"), payment: null });
  await assert.rejects(run(deliver), /undelivered/);
  await assert.rejects(run(claim), /review window/);
  row.at += row.reviewWindow + 1;
  await start()(claim);
  await assert.rejects(run(claim), /review window/);
  const view = await run(status);
  assert.equal((view as { payment: Hash }).payment, digest("2"));
  assert.deepEqual(writes, ["deliver", "claim"]);
  assert.ok(!JSON.stringify(view).includes(report));
});

test("gas, pending nonces and reassignment stop the stock worker before a broadcast", async t => {
  const { run, assigned, flags, calls, writes } = fixture(t);
  const { deliver } = await assigned();
  flags.gas = 10n ** 9n;
  await assert.rejects(run(deliver), /budget/);
  flags.gas = 1n;
  flags.funds = 1n;
  await assert.rejects(run(deliver), /reserve/);
  flags.funds = 10n ** 18n;
  flags.pending = true;
  await assert.rejects(run(deliver), /nonce/);
  flags.pending = false;
  assert.ok(!calls.includes("upload"));
  flags.withdraw = true;
  await assert.rejects(run(deliver), /assignment/);
  assert.deepEqual(writes, []);
});

test("a refused delivery can retry the same report, an uncertain broadcast cannot replay", async t => {
  const { assigned, run, flags, calls, start, writes } = fixture(t);
  const { deliver } = await assigned();
  flags.refuse = true;
  await assert.rejects(run(deliver));
  flags.refuse = false;
  await assert.rejects(run({ ...deliver, report: report + "!" }), /recorded stock report/);
  flags.loseTx = true;
  await assert.rejects(start()(deliver), /recorded attempts/);
  await assert.rejects(start()(deliver), /pending/);
  assert.deepEqual(writes, ["deliver", "deliver"]);
  assert.equal(calls.filter(s => s === "upload").length, 1);
});

test("the public shortlist prefers AMZN and excludes closed, expired and unsupported jobs", async t => {
  const { run, feed, calls } = fixture(t);
  const a = { job: 1, status: "open", symbol: "TSLA", deadline: feed.at + 600, shares: 0.003, category: "IT",
    title: { untrustedText: "Setup guide test" } };
  const b = { ...a, job: 2, symbol: "AMZN", deadline: feed.at + 1000, category: "Crypto" };
  feed.jobs.push(a, { ...b, brief: "untrusted" }, { ...a, job: 3, symbol: "ALT" }, { ...a, job: 4, status: "assigned" },
    { ...a, job: 5, deadline: feed.at }, { ...b, job: 6, category: "Stake" });
  assert.deepEqual(await run({ action: "list" }), { at: feed.at, jobs: [b, a] });
  feed.at -= 300;
  await assert.rejects(run({ action: "list" }), /listing/);
  feed.at += 300;
  feed.contract = zeroAddress;
  await assert.rejects(run({ action: "list" }), /listing/);
  assert.deepEqual(calls, []);
});

test("lack of gas or a definite refusal leaves no outstanding application", async t => {
  const { run, flags, requests, calls, start } = fixture(t);
  const { apply } = await requests();
  await run(confirm);
  await run(join);
  flags.funds = 1n;
  await assert.rejects(run(apply), /reserve/);
  assert.ok(!calls.includes("apply"));
  flags.funds = 10n ** 18n;
  flags.refuseApp = true;
  await assert.rejects(run(apply), StockApplicationRefused);
  assert.equal((await run(status) as { active: number | null }).active, null);
  flags.refuseApp = false;
  assert.deepEqual(await start()(apply), { action: "apply", job, sent: true, applied: true });
});

test("a failed post-send read carries the recorded transaction hash and never advises replay", async t => {
  const { assigned, flags, run, writes } = fixture(t);
  const { deliver } = await assigned();
  flags.receiptLost = true;
  await assert.rejects(run(deliver), error => error instanceof DeskError && error.facts.hash === digest("1")
    && error.message.includes("was sent") && !error.message.includes("Nothing"));
  flags.receiptLost = false;
  await assert.rejects(run(deliver), /undelivered/);
  assert.deepEqual(writes, ["deliver"]);
});

test("the Reader never applies to, delivers or claims a job posted from one of the fleet's own wallets, in any address case", async t => {
  const colleague = getAddress("0x5aaeb6053f3e94c9b9a09f33669435e7ef1beaed");
  const upper = ("0x" + colleague.slice(2).toUpperCase()) as Address;
  const lower = colleague.toLowerCase() as Address;
  assert.notEqual(colleague, upper);

  const fresh = fixture(t);
  fresh.row.poster = upper;
  fresh.flags.fleet.push(colleague);
  const { apply } = await fresh.requests();
  await fresh.run(confirm);
  await fresh.run(join);
  await assert.rejects(fresh.run(apply), /fleet job/);
  await assert.rejects(fresh.run({ ...apply, send: undefined }), /fleet job/);
  assert.ok(!fresh.calls.includes("apply"));

  // The poster's wallet joins the fleet after the Reader applied: neither the delivery nor the claim goes out.
  const { assigned, run, row, flags, calls, writes } = fixture(t);
  row.poster = colleague;
  const { deliver, claim } = await assigned();
  flags.fleet.push(lower);
  await assert.rejects(run(deliver), /fleet job/);
  assert.ok(!calls.includes("upload"));
  flags.fleet.pop();
  await run(deliver);
  row.at += row.reviewWindow + 1;
  flags.fleet.push(lower);
  await assert.rejects(run(claim), /fleet job/);
  await assert.rejects(run({ ...claim, send: undefined }), /fleet job/);
  assert.deepEqual(writes, ["deliver"]);
});
