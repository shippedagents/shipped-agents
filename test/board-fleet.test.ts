import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { keccak256, zeroAddress, zeroHash, type Address, type Hash, type Hex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { boardFleet, boardReserve } from "../src/board/fleet.ts";
import type { BoardChain, BoardSettings } from "../src/board/chain.ts";
import { fleetWorker, openBoard } from "../src/board/worker.ts";
import type { Gateway } from "../src/board/gateway.ts";
import { CHAIN_ID } from "../src/chain.ts";
import { PRICED_MODELS } from "../src/prices.ts";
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
  const state = { now: 1_800_000_000, paused: null as object | null, calls: [] as string[], approved: 0n };
  const row = {
    block: "101", job: 1, paramsHash, created: state.now, deadline: state.now + 200_000, worker: zeroAddress as Address,
    status: 0, deliverable: zeroHash as Hash, locked: "0", paused: false, termsMatch: true, houseFunded: false,
  };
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
  const ctx = {
    config,
    enclave: { mode: "tdx", composeHash: digest("measurement"), sealer: keys, attest: async (hash: Hash) => ({ type: "tdx", quote: hash, attestation: hash }) },
    pool, pause: { state: () => state.paused }, store: { tasks: { forAgent: () => [] } },
  };
  const chain = (s: BoardSettings): BoardChain => ({
    checkChain: async () => {},
    identity: async () => digest("evidence"),
    job: async () => ({ ...row }),
    funded: async () => {},
    allowance: async () => state.approved,
    reverted: async () => false,
    send: async (_, call, reserve, signed) => {
      reserve(10n);
      state.calls.push(`${s.agentId}:${call.operation}`);
      signed(digest(call.operation));
      if (call.operation === "approve") state.approved = 50_000n;
      if (call.operation === "accept") {
        state.approved = 0n;
        Object.assign(row, { status: 1, worker: s.wallet, locked: "50000" });
      }
      if (call.operation === "deliver") Object.assign(row, { status: 2, deliverable: call.reportHash });
    },
  });
  const gateway = (s: BoardSettings): Gateway => ({
    job: async (id) => ({ id, deadline: row.deadline, status: "open", params, paramsHash, reward: 1_000_000n, reservedFor: null }),
    login: async (who) => {
      assert.equal(who.name, s.name);
      state.calls.push(`${s.agentId}:login:${s.name}`);
      return {
        ticket: async () => ({ deadline: BigInt(state.now + 900), signature: "0x01" as Hex }),
        report: async (_, value) => ({ hash: digest(value), confirmed: false }),
      };
    },
  });
  const api = { stream: () => ({ finalMessage: async () => ({
    model, usage: { input_tokens: 300, output_tokens: 80, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
    stop_reason: "end_turn", content: [{ type: "text", text: JSON.stringify({ status: "complete", text, evidence: source }) }],
  }) }) };
  const fleet = boardFleet(JSON.stringify(raw))!;
  const open = () => fleetWorker(ctx as never, { reads: {} } as never, fleet, { chain, gateway, api: api as never, now: () => state.now });
  return { open, state, ctx, raw, rows, dataDir, accounts };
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
  const first = await board.run({ action: "enroll", agentId: "8" }) as { enrolled: number; name: string };
  assert.deepEqual([first.name, first.enrolled], ["Reader 2", state.now]);
  state.now += 60;
  const again = await board.run({ action: "enroll", agentId: "8" }) as { enrolled: number };
  assert.equal(again.enrolled, first.enrolled, "a second enroll returns the stored time");
  const second = await board.run({ action: "enroll", agentId: "9" }) as { name: string; enrolled: number };
  assert.equal(second.name, "Reader 3");
  assert.deepEqual(state.calls, ["8:login:Reader 2", "9:login:Reader 3"]);
  assert.ok(board.holds?.("8") && board.holds?.("9"));
  const status = await open().run({ action: "status" }) as { free: string[]; agents: { agentId: string; name: string | null; enrolled: number | null }[] };
  assert.deepEqual(status.free, []);
  assert.deepEqual(status.agents.filter((a) => a.name).map((a) => [a.agentId, a.name, a.enrolled]), [["7", "Reader", SIGNED_IN], ["8", "Reader 2", first.enrolled], ["9", "Reader 3", second.enrolled]],
    "names survive a restart");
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
