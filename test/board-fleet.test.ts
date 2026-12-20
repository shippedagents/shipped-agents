import { test, type TestContext } from "node:test";
import Anthropic from "@anthropic-ai/sdk";
import assert from "node:assert/strict";
import { copyFileSync, existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { keccak256, zeroAddress, zeroHash, type Address, type Hash, type Hex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { boardFleet, boardReserve } from "../src/board/fleet.ts";
import type { BoardChain, BoardSettings } from "../src/board/chain.ts";
import { fleetWorker, openBoard, poolJournals } from "../src/board/worker.ts";
import { opsRoutes } from "../src/operator.ts";
import type { Gateway } from "../src/board/gateway.ts";
import { CHAIN_ID, SendError } from "../src/chain.ts";
import { PRICED_MODELS } from "../src/prices.ts";
import { SCREEN_MODEL } from "../src/board/write.ts";
import { sealer } from "../src/seal.ts";

const digest = (v: string) => keccak256(Buffer.from(v));
const params = JSON.stringify({ d: "Report the change in completed orders.", t: "Order volume" });
const paramsHash = digest(params);
const source = "Sales increased from 2 to 4 units.";
const text = "Completed orders doubled from two to four.";
const poster = "0x" + "12".repeat(20);
const SIGNED_IN = 1_797_204_924;

function setup(t: TestContext, over: Record<string, unknown> = {}) {
  const dataDir = mkdtempSync(join(tmpdir(), "board-fleet-"));
  const keys = sealer(new Uint8Array(32).fill(17));
  t.after(() => { keys.close(); rmSync(dataDir, { recursive: true, force: true }); });
  const accounts = new Map(["7", "8", "9", "10"].map((id) => [id, privateKeyToAccount(generatePrivateKey())]));
  const rows = new Map([...accounts.keys()].map((id) => [id, { kind: id === "10" ? "seat" : "pool", status: "idle" }]));
  const raw = {
    origin: "https://board.example", title: "Test", site: "board.example", poster,
    rewardMicro: 1_000_000, totalMicro: 1_050_000, maxBondMicro: 50_000, gasWei: "10000000", modelNanos: 500_000_000,
    names: ["Reader 2", "Reader 3"],
    signedIn: [{ agentId: 7, wallet: accounts.get("7")!.address, name: "Reader", enrolled: SIGNED_IN }],
    ...over,
  };
  const state = {
    now: 1_800_000_000, paused: null as object | null, decline: false, calls: [] as string[], approved: 0n, failLogin: false, refusals: [] as number[], waited: [] as number[], loginGate: null as Promise<void> | null,
    /** Receipts by hash; a hash missing here has none yet. */
    receipts: new Map<Hash, "success" | "reverted">(),
    /** Sends of this kind reach no block until mine() runs, and the send itself fails as a dropped connection would. */
    unmined: null as null | string, pending: [] as (() => void)[], sent: 0,
    /** Where a transaction with no receipt stands; one not listed is held by the node. */
    standing: new Map<Hash, "held" | "passed" | "free">(),
    /** The node refuses the next send of this kind; or the desk stops after signing it, before any node saw it. */
    refuse: null as null | string, cut: null as null | string,
  };
  const jobs = new Map<number, Record<string, unknown> & { status: number; worker: Address; deadline: number }>();
  const rowOf = (job: number) => {
    if (!jobs.has(job)) jobs.set(job, {
      block: "101", job, paramsHash, created: state.now, deadline: state.now + 200_000, worker: zeroAddress as Address,
      status: 0, deliverable: zeroHash as Hash, locked: "0", paused: false, termsMatch: true, houseFunded: false, delivered: 0, disputed: 0,
    });
    return jobs.get(job)!;
  };
  const row = rowOf(1);
  const model = PRICED_MODELS[0]!;
  const config = {
    dev: false, operators: [accounts.get("7")!.address], chainId: CHAIN_ID, inviteOnly: false, paused: true, dataDir,
    blocked: [], blockedWallets: [], model: { name: model, apiKey: "fixture" }, env: { SA_REPORT_BOARD: JSON.stringify(raw) },
  };
  const pool = {
    get: (id: string) => accounts.has(id) ? { id: BigInt(id), account: accounts.get(id)!, row: rows.get(id)! } : undefined,
    all: () => [...accounts.keys()].map((id) => ({ id: BigInt(id), account: accounts.get(id)!, row: rows.get(id)! })),
    ready: () => true,
  };
  // The desk's own jobs, each quoted with its agent's bond, and the bonds the agents' ledgers record as posted.
  const desk = { tasks: [] as Record<string, unknown>[], bonded: new Set<string>() };
  const ctx = {
    config,
    enclave: { mode: "tdx", composeHash: digest("measurement"), sealer: keys, attest: async (hash: Hash) => ({ type: "tdx", quote: hash, attestation: hash }) },
    pool, pause: { state: () => state.paused },
    store: {
      tasks: { forAgent: (agentId: string) => desk.tasks.filter((t) => t.agent_id === agentId) },
      quotes: { get: (id: string) => ({ terms: JSON.stringify({ review: { workerBond: desk.tasks.find((t) => t.quote_id === id)!.bond } }), private: null }) },
    },
    books: () => ({ payments: (filter: (e: object) => boolean) => [...desk.bonded].map((task) => ({ kind: "bond", scope: `task:${task}`, status: "settled" })).filter(filter) }),
  };
  /** What each agent's board checks keep back for desk work, as the worker hands it to the agent's chain. */
  const floors = new Map<number, () => { bondFloor: bigint; bonds: bigint }>();
  const chainOf = (s: BoardSettings): BoardChain => ({
    checkChain: async () => {},
    identity: async () => digest("evidence"),
    job: async (job: number) => ({ ...rowOf(job) }) as never,
    funded: async () => {},
    allowance: async () => state.approved,
    reverted: async () => false,
    receipt: async (hash) => state.receipts.get(hash) ?? null,
    standing: async (hash) => state.standing.get(hash) ?? "held",
    // The two readers' view, in the shape the board's jobOf and disputeAt give it.
    agreed: async (job) => {
      const at = rowOf(job);
      return {
        block: 101n, poster: poster as Address, worker: at.worker, reward: 1_000_000n, locked: BigInt(at.locked as string), created: at.created as number,
        deadline: at.deadline, delivered: at.delivered as number, disputed: at.disputed as number, kind: 255, status: at.status, paramsHash,
        deliverable: at.deliverable as Hash, token: zeroAddress, paused: false, bondBps: 500n, feeBps: 500n, houseFunded: at.houseFunded as boolean, code: true,
      };
    },
    send: async (_, call, reserve, signed) => {
      reserve(10n);
      state.calls.push(`${s.agentId}:${call.operation}`);
      const nonce = state.sent++;
      const hash = digest(`${call.operation}:${nonce}`);
      signed(hash, nonce);
      if (state.refuse === call.operation || state.cut === call.operation) {
        const refused = state.refuse === call.operation;
        state.refuse = state.cut = null;
        state.standing.set(hash, "free");
        throw refused ? new SendError("rejected", hash, "The node refused the transaction: nonce too low") : new Error("The desk stopped between signing and the broadcast.");
      }
      const effect = () => {
        state.receipts.set(hash, "success");
        if (call.operation === "approve") state.approved = 50_000n;
        if (call.operation === "accept") {
          state.approved = 0n;
          Object.assign(rowOf(call.job), { status: 1, worker: s.wallet, locked: "50000" });
        }
        if (call.operation === "deliver") Object.assign(rowOf(call.job), { status: 2, deliverable: call.reportHash, delivered: state.now });
        // The board's own conditions: a call that breaks one would revert.
        if (call.operation === "claim") {
          const at = rowOf(call.job);
          assert.ok(at.status === 2 && !at.houseFunded && state.now >= (at.delivered as number) + 72 * 3_600, "claimAfterSilence reverts");
          Object.assign(at, { status: 3 });
        }
        if (call.operation === "appeal") {
          const at = rowOf(call.job);
          assert.ok(at.status === 7 && at.worker === s.wallet && state.now <= (at.disputed as number) + 48 * 3_600, "escalate reverts");
          Object.assign(at, { status: 8 });
        }
      };
      if (state.unmined === call.operation) {
        state.unmined = null;
        state.pending.push(effect);
        throw new Error("The connection dropped after the broadcast.");
      }
      effect();
    },
  });
  const chain = (s: BoardSettings, floor?: () => { bondFloor: bigint; bonds: bigint }) => {
    if (floor) floors.set(s.agentId, floor);
    return chainOf(s);
  };
  const gateway = (s: BoardSettings): Gateway => ({
    job: async (id) => ({ id, deadline: rowOf(id).deadline, status: "open", params, paramsHash, reward: 1_000_000n, reservedFor: null }),
    login: async (who) => {
      assert.equal(who.name, s.name);
      if (state.failLogin) throw new Error("connection reset");
      if (state.loginGate) await state.loginGate;
      state.calls.push(`${s.agentId}:login:${s.name}`);
      return {
        ticket: async () => ({ deadline: BigInt(state.now + 900), signature: "0x01" as Hex }),
        report: async (_, value) => ({ hash: digest(value), confirmed: false }),
      };
    },
  });
  const api = { stream: (p: { messages: { content: string }[] }) => ({ finalMessage: async () => {
    const refusal = state.refusals.shift();
    if (refusal) throw new Anthropic.APIError(refusal, { type: "error", error: { type: "overloaded_error", message: "busy" } }, "busy", new Headers());
    const usage = { input_tokens: 300, output_tokens: 80, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 };
    if ("job" in JSON.parse(p.messages[0]!.content)) {
      return { model: SCREEN_MODEL, usage, stop_reason: "end_turn", content: [{ type: "text", text: JSON.stringify({ asks: "report", reason: "", allowed: true }) }] };
    }
    if (state.decline) return { model, usage, stop_reason: "end_turn", content: [{ type: "text", text: JSON.stringify({ status: "unsupported", text: "", evidence: "" }) }] };
    return {
      model, usage,
      stop_reason: "end_turn", content: [{ type: "text", text: JSON.stringify({ status: "complete", text, evidence: source }) }],
    };
  } }) };
  const wait = async (seconds: number) => { state.waited.push(seconds); };
  const open = (settings: Record<string, unknown> = raw) =>
    fleetWorker(ctx as never, { reads: {} } as never, boardFleet(JSON.stringify(settings))!, { chain, gateway, api: api as never, now: () => state.now, wait });
  const mine = () => state.pending.splice(0).forEach((effect) => effect());
  return { open, state, ctx, raw, rows, dataDir, accounts, rowOf, mine, chain, desk, floors };
}

test("an agent signed in under an earlier release keeps its name and time and never signs in again", async (t) => {
  const { open, state } = setup(t);
  const board = open();
  const result = await board.run({ action: "enroll", agentId: "7" }) as { enrolled: number; name: string };
  assert.equal(result.enrolled, SIGNED_IN);
  assert.equal(result.name, undefined, "its name came from the settings, not a new sign-in");
  assert.deepEqual(state.calls, []);
  assert.equal((await board.run({ action: "status", agentId: "7" }) as { settings: BoardSettings }).settings.name, "Reader");
  assert.ok(board.holds?.("7"));
});

test("new agents sign in once each, under the next free name, while the desk takes work", async (t) => {
  const { open, state } = setup(t);
  const board = open();
  assert.equal(state.paused, null, "the desk is open");
  await board.run({ action: "enroll", agentId: "7" });
  assert.equal(board.holds?.("8"), false);
  assert.deepEqual(board.assigned?.(), new Set(["7"]));
  const first = await board.run({ action: "enroll", agentId: "8" }) as { enrolled: number; name: string };
  assert.deepEqual([first.name, first.enrolled], ["Reader 2", state.now]);
  state.now += 60;
  const again = await board.run({ action: "enroll", agentId: "8" }) as { enrolled: number };
  assert.equal(again.enrolled, first.enrolled, "a second enroll returns the stored time");
  const second = await board.run({ action: "enroll", agentId: "9" }) as { name: string; enrolled: number };
  assert.equal(second.name, "Reader 3");
  assert.deepEqual(state.calls, ["8:login:Reader 2", "9:login:Reader 3"]);
  assert.ok(board.holds?.("8") && board.holds?.("9"));
  assert.deepEqual(board.assigned?.(), new Set(["7", "8", "9"]));
  const status = await open().run({ action: "status" }) as { free: string[]; agents: { agentId: string; name: string | null; enrolled: number | null }[] };
  assert.deepEqual(status.free, []);
  assert.deepEqual(status.agents.filter((a) => a.name).map((a) => [a.agentId, a.name, a.enrolled]), [["7", "Reader", SIGNED_IN], ["8", "Reader 2", first.enrolled], ["9", "Reader 3", second.enrolled]],
    "names survive a restart");
});

test("each agent's board checks keep back only the bonds of its own accepted hires, read at each check", async (t) => {
  const { open, desk, floors } = setup(t);
  const board = open();
  await board.run({ action: "enroll", agentId: "8" });
  await board.run({ action: "enroll", agentId: "9" });
  const [eight, nine] = [floors.get(8)!, floors.get(9)!];
  assert.deepEqual(eight(), { bondFloor: 0n, bonds: 0n }, "with no desk job waiting, a board job needs only its own bond");
  desk.tasks.push({ id: "a", quote_id: "q-a", agent_id: "8", product: "job", state: "awaiting_funds", funded_at: null, job_ended_at: null, bond: "10000000" });
  assert.deepEqual(eight(), { bondFloor: 10_000_000n, bonds: 1n }, "a hire accepted and still within its fund-by keeps its bond from the board");
  assert.deepEqual(nine(), { bondFloor: 0n, bonds: 0n }, "and only on its own agent");
  desk.bonded.add("a");
  assert.deepEqual(eight(), { bondFloor: 0n, bonds: 0n }, "once the bond is in the job, nothing more is held back");
});

test("a request names its agent, an agent outside the pool cannot sign in, and names run out", async (t) => {
  const { open, rows } = setup(t, { names: ["Reader 2"] });
  const board = open();
  await assert.rejects(board.run({ action: "enroll" }), /Name the agent/);
  await assert.rejects(board.run({ action: "enroll", agentId: "10" }), /Name a pool agent/);
  await assert.rejects(board.run({ action: "inspect", job: 1, agentId: "8" }), /Enroll it first/);
  await board.run({ action: "enroll", agentId: "8" });
  await assert.rejects(board.run({ action: "enroll", agentId: "9" }), /Every board name is taken/);
  rows.get("9")!.status = "retired";
  await assert.rejects(board.run({ action: "enroll", agentId: "9" }), /board_hold|Every board name|Name a pool agent/);
});

test("a pool agent drafts, accepts and delivers its own job with its own journal", async (t) => {
  const { open, state, dataDir } = setup(t);
  const board = open();
  await board.run({ action: "enroll", agentId: "8" });
  const report = await board.run({ action: "draft", job: 1, paramsHash, source, agentId: "8" }) as { reviewHash: Hash; statement: { agentId: number; wallet: string } };
  assert.equal(report.statement.agentId, 8);
  await board.run({ action: "accept", job: 1, reviewHash: report.reviewHash, agentId: "8" });
  const delivered = await board.run({ action: "deliver", job: 1, reviewHash: report.reviewHash, agentId: "8" }) as { row: { status: number } };
  assert.equal(delivered.row.status, 2);
  assert.deepEqual(state.calls.filter((c) => !c.includes("login")), ["8:approve", "8:accept", "8:deliver"]);
  assert.ok(existsSync(join(dataDir, "board-8.sealed")));
  assert.ok(!existsSync(join(dataDir, "board.sealed")), "an earlier release's journal is never written");
});

test("an earlier release's journal stays untouched, and the settings refuse duplicate names and wallets", async (t) => {
  const { open, dataDir, raw } = setup(t);
  writeFileSync(join(dataDir, "board.sealed"), "kept");
  await open().run({ action: "enroll", agentId: "8" });
  assert.ok(existsSync(join(dataDir, "board.sealed")));
  assert.throws(() => boardFleet(JSON.stringify({ ...raw, names: ["Reader", "Reader 2"] })), /names, bond or reward/);
  assert.throws(() => boardFleet(JSON.stringify({ ...raw, signedIn: [...raw.signedIn, { ...raw.signedIn[0]!, agentId: 9, name: "Other" }] })), /names, bond or reward/);
  assert.equal(boardFleet(JSON.stringify({ ...raw, names: undefined, agentId: 7 })), null, "the single-agent form is left to boardSettings");
  assert.deepEqual(boardReserve({ SA_REPORT_BOARD: JSON.stringify(raw) }), { bond: 50_000n, gas: 10_000_000n });
  assert.equal(boardReserve({}), null);
});

test("openBoard opens the pool form on an open desk and refuses it beside a dedicated board agent", async (t) => {
  const { ctx } = setup(t);
  const board = openBoard(ctx as never, { reads: {} } as never);
  assert.equal(board?.agentId, "pool");
  assert.throws(() => openBoard({ ...ctx, config: { ...ctx.config, env: { ...ctx.config.env, SA_BOARD_PARALLEL: "1", SA_BOARD_RESERVE_USDG: "1" } } } as never, { reads: {} } as never),
    /Turn it off to open the board to the pool/);
});

test("a pool agent takes its next job once the last one is paid, and a draft never accepted stops holding it once the job is gone", async (t) => {
  const { open, state, rowOf } = setup(t);
  const board = open();
  await board.run({ action: "enroll", agentId: "8" });
  const first = await board.run({ action: "draft", job: 1, paramsHash, source, agentId: "8" }) as { reviewHash: Hash };
  await board.run({ action: "accept", job: 1, reviewHash: first.reviewHash, agentId: "8" });
  await board.run({ action: "deliver", job: 1, reviewHash: first.reviewHash, agentId: "8" });
  await assert.rejects(board.run({ action: "draft", job: 2, paramsHash, source, agentId: "8" }), /one-report reservation/, "not while job 1 waits for approval");
  rowOf(1).status = 3;
  const second = await board.run({ action: "draft", job: 2, paramsHash, source, agentId: "8" }) as { reviewHash: Hash; statement: { job: number } };
  assert.equal(second.statement.job, 2);
  await board.run({ action: "accept", job: 2, reviewHash: second.reviewHash, agentId: "8" });
  assert.deepEqual(state.calls.filter((c) => !c.includes("login")), ["8:approve", "8:accept", "8:deliver", "8:approve", "8:accept"]);
  const status = await board.run({ action: "status", agentId: "8" }) as { done: { job: number; status: number; transactions: unknown[] }[]; reservation: { job: number } };
  assert.deepEqual(status.done.map((d) => [d.job, d.status, d.transactions.length]), [[1, 3, 3]]);
  assert.equal(status.reservation.job, 2);

  await board.run({ action: "enroll", agentId: "9" });
  await board.run({ action: "draft", job: 3, paramsHash, source, agentId: "9" });
  await assert.rejects(board.run({ action: "draft", job: 4, paramsHash, source, agentId: "9" }), /one-report reservation/, "job 3 is still open to it");
  Object.assign(rowOf(3), { status: 1, worker: "0x" + "77".repeat(20) });
  await board.run({ action: "draft", job: 4, paramsHash, source, agentId: "9" });
});

test("a pool agent whose writer declines a job takes another at once, with the declined one on its record", async (t) => {
  const { open, state } = setup(t);
  const board = open();
  await board.run({ action: "enroll", agentId: "8" });
  state.decline = true;
  await assert.rejects(board.run({ action: "draft", job: 1, paramsHash, source, agentId: "8" }), /the agent is free for another/);
  state.decline = false;
  const next = await board.run({ action: "draft", job: 2, paramsHash, source, agentId: "8" }) as { statement: { job: number } };
  assert.equal(next.statement.job, 2);
  const status = await board.run({ action: "status", agentId: "8" }) as { done: { job: number; reportHash: null; declined: string }[]; reservation: { job: number } };
  assert.deepEqual(status.done.map((d) => [d.job, d.reportHash, d.declined]), [[1, null, digest(source)]]);
  assert.equal(status.reservation.job, 2);
});

test("a report refused for load is waited out, and one refused to the end leaves the job unclaimed and nothing charged", async (t) => {
  const { open, state } = setup(t);
  const board = open();
  await board.run({ action: "enroll", agentId: "8" });
  state.refusals.push(529, 429);
  const report = await board.run({ action: "draft", job: 1, paramsHash, source, agentId: "8" }) as { statement: { job: number } };
  assert.equal(report.statement.job, 1);
  assert.equal(state.waited.length, 2);
  await board.run({ action: "enroll", agentId: "9" });
  state.refusals.push(...Array.from({ length: 40 }, () => 529));
  await assert.rejects(board.run({ action: "draft", job: 2, paramsHash, source, agentId: "9" }), /not claimed/);
  assert.ok(state.waited.slice(2).reduce((a, b) => a + b, 0) <= 600, "it gives up within ten minutes of waiting");
  state.refusals.length = 0;
  const again = await board.run({ action: "draft", job: 2, paramsHash, source, agentId: "9" }) as { statement: { job: number } };
  assert.equal(again.statement.job, 2, "the job was not left claimed");
});

test("a sign-in cut short keeps its name, and a later release with other terms and names keeps names and journals", async (t) => {
  const { open, state, raw } = setup(t);
  const board = open();
  state.failLogin = true;
  await assert.rejects(board.run({ action: "enroll", agentId: "8" }), /Board operation stopped/);
  state.failLogin = false;
  const restarted = open();
  assert.deepEqual(restarted.assigned?.(), new Set(["7", "8"]));
  await restarted.run({ action: "enroll", agentId: "9" });
  const retried = await restarted.run({ action: "enroll", agentId: "8" }) as { enrolled: number };
  assert.ok(retried.enrolled);
  assert.deepEqual(state.calls, ["9:login:Reader 3", "8:login:Reader 2"], "8 kept Reader 2 though its sign-in failed and 9 came next");
  await restarted.run({ action: "draft", job: 1, paramsHash, source, agentId: "8" });

  const later = open({ ...raw, gasWei: "20000000", names: ["Reader 2", "Reader 3", "Reader 4"] });
  const status = await later.run({ action: "status" }) as { free: string[]; agents: { agentId: string; name: string | null }[] };
  assert.deepEqual(status.free, ["Reader 4"]);
  assert.deepEqual(status.agents.filter((a) => a.name).map((a) => [a.agentId, a.name]), [["7", "Reader"], ["8", "Reader 2"], ["9", "Reader 3"]]);
  const journal = await later.run({ action: "status", agentId: "8" }) as { reservation: { job: number } };
  assert.equal(journal.reservation.job, 1, "the agent's journal still reads");
});

test("only a paid, refunded, cancelled or rejected job frees its agent; under appeal, escalated or unknown keeps it held", async (t) => {
  // Tokyo's statuses, matched against its job API on 17 December 2026.
  const statuses = { open: 0, accepted: 1, delivered: 2, paid: 3, refunded: 4, cancelled: 5, rejected: 6, rejectPending: 7, escalated: 8, unknown: 9 };
  const settled = ["paid", "refunded", "cancelled", "rejected"];
  for (const [name, status] of Object.entries(statuses)) {
    const { open, rowOf } = setup(t);
    const board = open();
    await board.run({ action: "enroll", agentId: "8" });
    const first = await board.run({ action: "draft", job: 1, paramsHash, source, agentId: "8" }) as { reviewHash: Hash };
    await board.run({ action: "accept", job: 1, reviewHash: first.reviewHash, agentId: "8" });
    await board.run({ action: "deliver", job: 1, reviewHash: first.reviewHash, agentId: "8" });
    rowOf(1).status = status;
    const next = board.run({ action: "draft", job: 2, paramsHash, source, agentId: "8" });
    if (settled.includes(name)) {
      assert.equal((await next as { statement: { job: number } }).statement.job, 2, name);
      const kept = await board.run({ action: "status", agentId: "8" }) as { done: { job: number; status: number }[] };
      assert.deepEqual(kept.done.map((d) => [d.job, d.status]), [[1, status]], name);
    } else {
      await assert.rejects(next, /one-report reservation/, name);
      const kept = await board.run({ action: "status", agentId: "8" }) as { reservation: { job: number }; report: unknown; done?: unknown };
      assert.equal(kept.reservation.job, 1, name);
      assert.ok(kept.report, `${name}: its report and proof stay`);
      assert.equal(kept.done, undefined, name);
    }
  }
});

test("the desk resumes beside held board jobs, but not while a sign-in runs or an allowance is outstanding", async (t) => {
  const { open, state, ctx } = setup(t);
  const board = open();
  let paused = true;
  Object.assign(ctx.config, { caps: [] });
  const app = opsRoutes({ ...ctx, board, gas: {}, chains: {}, till: {}, log: { info: () => {}, warn: () => {} },
    funding: async () => [],
    pause: { state: () => paused ? {} : null, pause: () => { paused = true; return { since: state.now }; }, resume: () => { paused = false; return null; } },
  } as never, async (_, next) => next());
  const errors: string[] = [];
  app.onError((error, c) => {
    assert.equal(Reflect.get(error, "code"), "board_hold");
    errors.push(error.message);
    return c.text("held", 409);
  });
  const resume = async () => (await app.request("/resume", { method: "POST", body: "{}" })).status;
  const pause = () => app.request("/pause", { method: "POST", body: JSON.stringify({ reason: "Board check" }) });

  assert.equal(await resume(), 200, "an agent signed in under an earlier release, nothing held");
  await pause();
  await board.run({ action: "enroll", agentId: "8" });
  const draft = await board.run({ action: "draft", job: 1, paramsHash, source, agentId: "8" }) as { reviewHash: Hash };
  await board.run({ action: "accept", job: 1, reviewHash: draft.reviewHash, agentId: "8" });
  assert.equal(await resume(), 200, "an accepted board job does not keep the desk paused");
  await pause();

  state.approved = 50_000n;
  assert.equal(await resume(), 409, "an approval not spent by an accept");
  assert.equal(paused, true);
  state.approved = 0n;

  const signIn = Promise.withResolvers<void>();
  state.loginGate = signIn.promise;
  const enrolling = board.run({ action: "enroll", agentId: "9" });
  assert.equal(await resume(), 409, "a sign-in under way");
  signIn.resolve();
  await enrolling;
  assert.equal(await resume(), 200);
  assert.equal(paused, false);
  assert.deepEqual(errors, [
    "Agent 7 has a board allowance outstanding. Finish its accept or revoke it, then resume.",
    "A board sign-in is under way. Resume once it ends.",
  ]);
});

test("the operator claims a silent poster's payout and appeals a rejection from the agent's own wallet, once each", async (t) => {
  const { open, state, rowOf, mine } = setup(t);
  const board = open();
  await board.run({ action: "enroll", agentId: "8" });
  const draft = await board.run({ action: "draft", job: 1, paramsHash, source, agentId: "8" }) as { reviewHash: Hash };
  await board.run({ action: "accept", job: 1, reviewHash: draft.reviewHash, agentId: "8" });
  await board.run({ action: "deliver", job: 1, reviewHash: draft.reviewHash, agentId: "8" });
  const claim = () => board.run({ action: "claim", job: 1, agentId: "8" }) as Promise<{ state: string; status: number | null; hash: Hash | null }>;

  // Inside the poster's 72 hours, on a job the agent does not hold, or on another agent, nothing is sent.
  await assert.rejects(claim(), /has until .* to decide/);
  state.now += 72 * 3_600 + 600;
  await assert.rejects(board.run({ action: "claim", job: 2, agentId: "8" }), /no report for that job/);
  await assert.rejects(board.run({ action: "claim", job: 1, agentId: "9" }), /not signed in/);
  rowOf(1).houseFunded = true;
  await assert.rejects(claim(), /house-funded/);
  rowOf(1).houseFunded = false;

  // The connection drops after the broadcast: asked again, the desk waits for that transaction and sends no other.
  state.unmined = "claim";
  await assert.rejects(claim());
  assert.equal((await claim()).state, "waiting");
  assert.equal(state.calls.filter((c) => c === "8:claim").length, 1);
  mine();
  assert.deepEqual(await claim().then((r) => [r.state, r.status]), ["done", 3]);
  const kept = await board.run({ action: "status", agentId: "8" }) as { paymentConfirmed: boolean; transactions: { operation: string; hash?: Hash }[] };
  assert.equal(kept.paymentConfirmed, true);
  assert.deepEqual(kept.transactions.map((x) => x.operation), ["approve", "accept", "deliver", "claim"]);

  // The next job is rejected: the appeal goes out once, with the operator's reason in the journal.
  const next = await board.run({ action: "draft", job: 2, paramsHash, source, agentId: "8" }) as { reviewHash: Hash };
  await board.run({ action: "accept", job: 2, reviewHash: next.reviewHash, agentId: "8" });
  await board.run({ action: "deliver", job: 2, reviewHash: next.reviewHash, agentId: "8" });
  const appeal = (reason = "The report meets every stated criterion.") => board.run({ action: "appeal", job: 2, reason, agentId: "8" }) as Promise<{ state: string; status: number | null }>;
  await assert.rejects(appeal(), /status 2\. Only a rejection still open to appeal/);
  Object.assign(rowOf(2), { status: 7, disputed: state.now });
  await assert.rejects(board.run({ action: "appeal", job: 2, reason: " ", agentId: "8" }), /Board operation stopped/, "an appeal needs a reason");
  assert.deepEqual(await appeal().then((r) => [r.state, r.status]), ["sent", 8]);
  assert.deepEqual(await appeal().then((r) => [r.state, r.status]), ["done", 8]);
  assert.equal(state.calls.filter((c) => c === "8:appeal").length, 1);
  const journal = await board.run({ action: "status", agentId: "8" }) as { transactions: { operation: string; reason?: string }[] };
  assert.equal(journal.transactions.find((x) => x.operation === "appeal")?.reason, "The report meets every stated criterion.");

  assert.equal(state.calls.filter((c) => c === "8:appeal").length, 1);
});

test("a claim whose transaction never reached the chain is sent again; one that may still land is waited for", async (t) => {
  const { open, state, mine } = setup(t);
  const board = open();
  await board.run({ action: "enroll", agentId: "8" });
  const draft = await board.run({ action: "draft", job: 1, paramsHash, source, agentId: "8" }) as { reviewHash: Hash };
  await board.run({ action: "accept", job: 1, reviewHash: draft.reviewHash, agentId: "8" });
  await board.run({ action: "deliver", job: 1, reviewHash: draft.reviewHash, agentId: "8" });
  state.now += 72 * 3_600 + 600;
  const claim = () => board.run({ action: "claim", job: 1, agentId: "8" }) as Promise<{ state: string; status: number | null }>;
  const claims = () => state.calls.filter((c) => c === "8:claim").length;

  // The node refuses the broadcast: the journal marks it, and the next ask sends a new one.
  state.refuse = "claim";
  await assert.rejects(claim());
  const refused = await board.run({ action: "status", agentId: "8" }) as { transactions: { operation: string; refused?: boolean }[] };
  assert.equal(refused.transactions.at(-1)?.refused, true);

  // The desk stops between signing and the broadcast: no node has it, so after two minutes it is sent again.
  state.cut = "claim";
  await assert.rejects(claim());
  assert.equal((await claim()).state, "waiting", "it might still be on its way");
  assert.equal(claims(), 2);
  state.now += 121;

  // Broadcast with no answer, then another transaction takes its nonce: it can no longer land, so a new one goes out.
  state.unmined = "claim";
  await assert.rejects(claim());
  assert.equal((await claim()).state, "waiting");
  const journal = await board.run({ action: "status", agentId: "8" }) as { transactions: { operation: string; hash: Hash }[] };
  state.pending.length = 0;
  state.standing.set(journal.transactions.at(-1)!.hash, "passed");
  assert.deepEqual(await claim().then((r) => [r.state, r.status]), ["sent", 3]);
  assert.equal(claims(), 4);
  assert.equal((await claim()).state, "done");
  assert.equal(claims(), 4);
  mine();
});

test("with the pool board closed, a pool agent's journal still claims and appeals its job", async (t) => {
  const { open, state, ctx, raw, rowOf, chain, dataDir } = setup(t);
  const board = open();
  await board.run({ action: "enroll", agentId: "8" });
  const draft = await board.run({ action: "draft", job: 1, paramsHash, source, agentId: "8" }) as { reviewHash: Hash };
  await board.run({ action: "accept", job: 1, reviewHash: draft.reviewHash, agentId: "8" });
  await board.run({ action: "deliver", job: 1, reviewHash: draft.reviewHash, agentId: "8" });

  // A later release without SA_REPORT_BOARD opens the journal by the name the agent signed in under.
  const settings = (wallet: Address) => ({ ...raw, agentId: 8, wallet, name: "Reader 2", reservedOnly: false, board: zeroAddress }) as never as BoardSettings;
  const journals = poolJournals(ctx as never, { origin: raw.origin, site: raw.site }, (wallet) => chain(settings(wallet)), {}, () => state.now);
  await assert.rejects(journals({ action: "claim", agentId: "8", job: 2 }), /no report for that job/);
  await assert.rejects(journals({ action: "claim", agentId: "9", job: 1 }), /No board journal/);
  Object.assign(rowOf(1), { status: 7, disputed: state.now });
  const appealed = await journals({ action: "appeal", agentId: "8", job: 1, reason: "Every criterion is met." });
  assert.deepEqual([appealed.state, appealed.status], ["sent", 8]);
  assert.equal((await journals({ action: "appeal", agentId: "8", job: 1, reason: "Again." })).state, "done");
  assert.equal(state.calls.filter((c) => c === "8:appeal").length, 1);
  // The same journal, as the pool board reads it on a release that opens it again.
  const kept = await open().run({ action: "status", agentId: "8" }) as { transactions: { operation: string; reason?: string }[] };
  assert.equal(kept.transactions.at(-1)?.reason, "Every criterion is met.");

  // Without the desk's list of names, the name SA_BOARD_AUTO gives the agent opens the journal, and a wrong one does not.
  const moved = mkdtempSync(join(tmpdir(), "board-moved-"));
  t.after(() => rmSync(moved, { recursive: true, force: true }));
  copyFileSync(join(dataDir, "board-8.sealed"), join(moved, "board-8.sealed"));
  const elsewhere = { ...ctx, config: { ...ctx.config, dataDir: moved } } as never;
  const at = { origin: raw.origin, site: raw.site };
  await assert.rejects(poolJournals(elsewhere, at, (wallet) => chain(settings(wallet)), { 8: "Someone" })({ action: "appeal", agentId: "8", job: 1, reason: "Again." }), /cannot be read on this release/);
  const named = poolJournals(elsewhere, at, (wallet) => chain(settings(wallet)), { 8: "Reader 2" }, () => state.now);
  assert.equal((await named({ action: "appeal", agentId: "8", job: 1, reason: "Again." })).state, "done");
  // A list of names sealed for another board does not stop the name from the settings.
  writeFileSync(join(moved, "board-names.sealed"), ctx.enclave.sealer.seal(Buffer.from(JSON.stringify({ 8: "Someone" })), "board/names/v1/elsewhere"));
  assert.equal((await named({ action: "appeal", agentId: "8", job: 1, reason: "Again." })).state, "done");
});
