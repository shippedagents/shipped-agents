import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { parseUnits, type Address } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { opsMain } from "../src/operator.ts";
import { openRefunds } from "../src/refunds.ts";
import { deskWorld, type DeskWorld } from "./desk-world.ts";

let d: DeskWorld;
let poolId: string;
let seatId: string;
const safe = privateKeyToAccount(generatePrivateKey()).address;

before(async () => {
  d = await deskWorld({ env: { SA_TREASURY: safe, SA_CAPS: "[]" } });
  poolId = await d.addAgent("pool");
  seatId = await d.addAgent("seat");
});
after(() => d.stop());

const post = async (path: string, body: unknown) => {
  const text = JSON.stringify(body);
  return d.request(path, { method: "POST", headers: { "content-type": "application/json", ...(await d.opsHeaders("POST", path, text)) }, body: text });
};
type Sweep = { agentId: string; from: Address; to: Address; balance: string; floor: string; amount: string; tx: string | null };

test("a pool agent's USDG above its floors moves to the Safe only while the desk is paused, and only the amount confirmed", async () => {
  const wallet = d.store.agents.get(poolId)!.wallet as Address;
  const sweep = `/v1/ops/agents/${poolId}/sweep`;
  const refused = await post(sweep, {});
  assert.equal(refused.status, 409);
  assert.equal(((await refused.json()) as { error: string }).error, "not_paused");

  assert.equal((await post("/v1/ops/pause", { reason: "Moving a surplus to the Safe." })).status, 200);
  const dry = (await (await post(sweep, {})).json()) as Sweep;
  const floor = parseUnits(dry.floor, 6);
  await d.mint(wallet, floor + 19_500_000n - parseUnits(dry.balance, 6));
  const seen = (await (await post(sweep, {})).json()) as Sweep;
  assert.deepEqual([seen.from, seen.to, seen.amount, seen.tx], [wallet, safe, "19.5", null], "a dry run moves nothing");
  assert.equal(await d.balance(safe), 0n);

  // A refund order the agent's wallet signed for a hire's failed parts keeps what the wallet holds until it is paid or cancelled.
  openRefunds(d.store.db).offer("t-refund", poolId, { amount: "1", parts: [2], delivery: 1 } as never, 1);
  const held = await post(sweep, { amount: "19.5" });
  assert.deepEqual([held.status, ((await held.json()) as { error: string }).error], [409, "busy"]);
  openRefunds(d.store.db).end("t-refund", 1, "paid", null, 2);

  const wrong = await post(sweep, { amount: "20" });
  assert.equal(wrong.status, 409);
  assert.equal(((await wrong.json()) as { error: string }).error, "changed");

  const sent = (await (await post(sweep, { amount: "19.5" })).json()) as Sweep;
  assert.match(String(sent.tx), /^0x[0-9a-f]{64}$/, JSON.stringify(sent));
  assert.equal(await d.balance(safe), 19_500_000n);
  assert.equal(await d.balance(wallet), floor, "the agent keeps exactly its floor");

  const again = await post(sweep, { amount: "0.1" });
  assert.equal(((await again.json()) as { error: string }).error, "nothing_to_move");
  assert.equal(((await (await post(`/v1/ops/agents/${seatId}/sweep`, {})).json()) as { error: string }).error, "not_pool");
  assert.equal((await post("/v1/ops/resume", {})).status, 200);
});

test("ops sweep prints a dry run by default and moves the confirmed amount with --send", async () => {
  const wallet = d.store.agents.get(poolId)!.wallet as Address;
  const printed: string[] = [];
  const cli = (args: string[]) => opsMain(args, { env: { SA_OPERATOR_KEY: d.operatorKey, SHIPPED_AGENTS_URL: "http://desk.test" }, fetcher: d.fetcher(), out: (t) => printed.push(t), err: (t) => printed.push(t) });
  assert.equal(await cli(["pause", "Moving", "a", "surplus."]), 0);
  await d.mint(wallet, 2_000_000n);
  assert.equal(await cli(["sweep", poolId]), 0);
  const dry = JSON.parse(printed.at(-1)!) as Sweep;
  assert.deepEqual([dry.amount, dry.tx], ["2", null]);
  assert.equal(await cli(["sweep", poolId, "--send", dry.amount]), 0);
  assert.match(String((JSON.parse(printed.at(-1)!) as Sweep).tx), /^0x[0-9a-f]{64}$/);
  assert.equal(await d.balance(safe), 21_500_000n);
  assert.equal(await cli(["sweep"]), 2);
  assert.equal(await cli(["resume"]), 0);
});

test("two sweeps of one agent at once move the surplus once", async () => {
  const wallet = d.store.agents.get(poolId)!.wallet as Address;
  assert.equal((await post("/v1/ops/pause", { reason: "Moving a surplus to the Safe." })).status, 200);
  await d.mint(wallet, 1_000_000n);
  const before = await d.balance(safe);
  const sweep = `/v1/ops/agents/${poolId}/sweep`;
  const answers = await Promise.all([post(sweep, { amount: "1" }), post(sweep, { amount: "1" })]);
  const bodies = await Promise.all(answers.map(async (r) => [r.status, ((await r.json()) as { error?: string }).error ?? "sent"] as const));
  assert.deepEqual(bodies.map(([status, error]) => `${status} ${error}`).sort(), ["200 sent", "409 busy"]);
  assert.equal(await d.balance(safe) - before, 1_000_000n);
  assert.equal((await post("/v1/ops/resume", {})).status, 200);
});
