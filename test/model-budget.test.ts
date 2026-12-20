import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEV_PRICES, loadConfig } from "../src/config.ts";
import type { Books } from "../src/ledger.ts";
import { boundedUsage, type TurnUsage } from "../src/prices.ts";
import { openUsage } from "../src/runs.ts";
import type { Till } from "../src/settlement.ts";
import { openStore } from "../src/store.ts";
import { seatUsage, type SeatGrant } from "../src/usage.ts";

const cost = (costNanos: number): TurnUsage => ({ model: "claude-opus-5-5", input: 20_000, output: 1_000, cacheRead: 0, write5m: 0, write1h: 0, webSearches: 0, webFetches: 0, costNanos });
const bound = boundedUsage("claude-opus-5-5", 8_192).costNanos;

function setup(t: TestContext, allSeats?: string, count = 5) {
  const dir = mkdtempSync(join(tmpdir(), "sa-model-budget-"));
  const store = openStore(dir);
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  const config = loadConfig({ ...DEV_PRICES, SA_TASK_MODEL_CAP: "12", SA_SEAT_MODEL_CAP: "8", SA_SEAT_SPEND_CAP: "2" });
  const runs = openUsage(store.db);
  let at = 1_000;
  const books = (() => ({ payments: () => [] })) as unknown as Books;
  const usage = seatUsage({ store, runs, books, till: {} as Till, settings: config.seats, now: () => at });
  const seats = Array.from({ length: count }, (_, i) => {
    const client = "0x" + String(1 + Math.floor(i / 100)).padStart(40, "0");
    const id = String(i + 1);
    const month = `month-${id}`;
    const task = `message-${id}`;
    store.quotes.add({ id: month, product: "seat", agent_id: id, client, caller: null, terms: JSON.stringify({ issuedAt: 900, caps: { model: "8000000", spend: "2000000", ...(allSeats ? { allSeats } : {}) } }), terms_hash: `0x${id.padStart(64, "0")}`, message: "{}", price: "30000000", expires_at: 2_000 });
    for (const key of [month, task]) store.tasks.add({ id: key, product: "seat", quote_id: key, engagement_id: null, agent_id: id, client, job_id: null, payment_key: null, signature: null, parent: key === month ? null : month, brief: null, state: "working" });
    store.seats.add({ id, agent_id: id, client, opened_at: 900, ends_at: 2_000, billed_through: 900 });
    store.seats.addPeriod({ task_id: month, holding_id: id, agent_id: id, start_at: 900, end_at: 2_000, fee: "30000000", usage: "0" });
    const holding = store.seats.get(id)!;
    const period = store.seats.period(month)!;
    return { id, task, holding, period, begin: () => usage.begin(holding, period, task) };
  });
  return { store, usage, runs, seats, time: (value: number) => { at = value; } };
}

test("a hundred-seat team on a thousand-seat desk only scans its own seats once per decision and sees new reservations", (t) => {
  const d = setup(t, "20000000", 1_000);
  const first = d.seats[0]!.begin() as SeatGrant;
  const last = d.seats[99]!;
  const reads = t.mock.method(d.runs, "consumedBetween");
  const scans = () => reads.mock.calls.filter(({ arguments: [id] }) => id === last.id).length;
  const second = d.seats[1]!.begin() as SeatGrant;
  assert.equal(scans(), 1);
  assert.equal(second.model!(), 8_000_000n);
  assert.equal(scans(), 2);
  assert.equal(second.spend(), 2_000_000n);
  assert.equal(scans(), 3);
  assert.ok(reads.mock.calls.every(({ arguments: [id] }) => Number(id) <= 100));

  const held = d.runs.reserve(last.task, last.id, bound, 1_000);
  assert.equal(second.model!(), 4_836_160n);
  assert.ok("wait" in d.seats[2]!.begin());
  held.release();
  assert.equal(second.model!(), 8_000_000n);
  first.release();
  second.release();
});

test("the wallet meter uses only the active month, including its top-ups, across a renewal", (t) => {
  const d = setup(t, "20000000");
  const { task, holding, id } = d.seats[0]!;
  const topup = d.usage.order(holding, { model: 2_000_000n, spend: 0n });
  d.store.db.prepare("update seat_topups set state = 'paid', paid_at = 1000 where id = ?").run(topup.id);
  d.store.seats.addPeriod({ task_id: "month-next", holding_id: holding.id, agent_id: id, start_at: 2_000, end_at: 3_000, fee: "30000000", usage: "0" });
  d.runs.record(task, id, 1, cost(100_000_000), 1_999);
  d.runs.record(task, id, 2, cost(200_000_000), 2_000);
  const totals = (at: number) => {
    const { cap, used } = d.usage.across(holding.client, at)!;
    return [cap, used];
  };
  assert.deepEqual(totals(1_999), [22_000_000n, 100_000n]);
  assert.deepEqual(totals(2_000), [20_000_000n, 200_000n]);
  d.store.seats.cut("month-next", 2_001);
  assert.deepEqual(totals(2_001), [20_000_000n, 0n]);
});

test("five bounded seats share a signed total cap without unusable half-grants or duplicate reservations", (t) => {
  const d = setup(t, "50000000");
  const grants = d.seats.map((s) => s.begin());
  for (const [i, start] of grants.entries()) {
    assert.ok("model" in start);
    const grant = start as SeatGrant;
    assert.equal(grant.model!(), 8_000_000n);
    const seat = d.seats[i]!;
    const settle = d.runs.reserve(seat.task, seat.id, bound, 1_000);
    assert.equal(grant.model!(), 2_836_160n);
    settle(1, cost(100_000_000));
    assert.equal(grant.model!(), 7_900_000n);
  }
  for (const start of grants) (start as SeatGrant).release();
  assert.equal(d.usage.across(d.seats[0]!.holding.client)!.used, 500_000n);
});

test("a smaller shared cap queues another seat until the first releases its grant", (t) => {
  const d = setup(t, "12000000");
  const first = d.seats[0]!.begin();
  assert.ok("model" in first);
  assert.equal(first.model!(), 8_000_000n);
  assert.ok("wait" in d.seats[1]!.begin());
  const settle = d.runs.reserve(d.seats[0]!.task, d.seats[0]!.id, bound, 1_000);
  assert.ok("wait" in d.seats[1]!.begin(), "an API request in flight cannot be shared");
  settle(1, cost(100_000_000));
  first.release();
  const second = d.seats[1]!.begin();
  assert.ok("model" in second);
  assert.equal(second.model!(), 8_000_000n);
  second.release();
});

test("lowered caps and prepaid top-ups apply to unfinished requests without billing the estimate", (t) => {
  const d = setup(t);
  const seat = d.seats[0]!;
  const grant = seat.begin() as SeatGrant;
  d.runs.reserve(seat.task, seat.id, bound, 1_000);
  d.usage.lowerCaps(seat.holding, seat.period, { model: 6_000_000n })();
  assert.equal(grant.model!(), 836_160n);
  const state = d.usage.caps(seat.holding, seat.period);
  assert.equal(state.reached, "model");
  assert.match(state.warnings.join(" "), /used or reserved/);
  const measured = d.usage.meter(seat.id, 900, 2_000);
  assert.equal(d.usage.charge(measured.cost.model), 0n);
  assert.equal(d.usage.bill(seat.holding, 30_000_000n).total, "30000000");
  const topup = d.usage.order(seat.holding, { model: 2_000_000n, spend: 0n });
  d.store.db.prepare("update seat_topups set state = 'paid', paid_at = 1000 where id = ?").run(topup.id);
  assert.equal(grant.model!(), 2_836_160n);
  d.time(2_000);
  assert.equal(grant.model!(), 0n, "a request cannot start after its paid month ends");
});

test("a response after renewal settles only against the month that held its request", (t) => {
  const d = setup(t);
  const seat = d.seats[0]!;
  d.time(1_999);
  const grant = seat.begin() as SeatGrant;
  const settle = d.runs.reserve(seat.task, seat.id, bound, 1_999);
  d.time(2_001);
  assert.equal(grant.model!(), 0n);
  d.store.tx(() => settle(1, cost(170_000_000)));
  const reopened = openUsage(d.store.db);
  assert.equal(reopened.consumedBetween(seat.id, 900, 2_000), 170_000_000);
  assert.equal(reopened.usageBetween(seat.id, 900, 2_000).costNanos, 170_000_000);
  assert.equal(reopened.consumedBetween(seat.id, 2_000, 3_000), 0);
  assert.equal(reopened.usageBetween(seat.id, 2_000, 3_000).costNanos, 0);
  grant.release();
});

test("intake can queue behind a live turn without sharing its room, even without a wallet cap", (t) => {
  for (const allSeats of [undefined, "8000000"]) {
    const d = setup(t, allSeats);
    const seat = d.seats[0]!;
    const grant = seat.begin() as SeatGrant;
    const settle = d.runs.reserve(seat.task, seat.id, bound, 1_000);
    const queued = "later-" + seat.id;
    assert.equal(d.usage.caps(seat.holding, seat.period).reached, "model");
    assert.equal(d.usage.caps(seat.holding, seat.period, 1_000, { queue: true }).reached, null);
    assert.ok("wait" in d.usage.begin(seat.holding, seat.period, queued));
    assert.equal(grant.model!(), 2_836_160n);
    if (allSeats) {
      const other = d.seats[1]!;
      assert.equal(d.usage.caps(other.holding, other.period).reached, "allSeats");
      assert.equal(d.usage.caps(other.holding, other.period, 1_000, { queue: true }).reached, null);
      assert.ok("wait" in other.begin());
    }
    settle(1, cost(100_000_000));
    grant.release();
    const next = d.usage.begin(seat.holding, seat.period, queued) as SeatGrant;
    assert.equal(next.model!(), 7_900_000n);
    next.release();
  }
});

test("a lost response, an estimate or a settled turn that exhausts room still blocks queued work", (t) => {
  for (const outcome of ["lost", "estimated", "measured"]) {
    const d = setup(t, "8000000");
    const seat = d.seats[0]!;
    const grant = seat.begin() as SeatGrant;
    const settle = d.runs.reserve(seat.task, seat.id, bound, 1_000);
    if (outcome !== "lost") settle(1, { ...cost(3_000_000_000), estimated: outcome === "estimated" ? true : undefined });
    grant.release();
    assert.equal(d.usage.caps(seat.holding, seat.period, 1_000, { queue: true }).reached, "model");
    const other = d.seats[1]!;
    assert.equal(d.usage.caps(other.holding, other.period, 1_000, { queue: true }).reached, "allSeats");
    assert.ok("refused" in other.begin());
    assert.ok("refused" in d.usage.begin(seat.holding, seat.period, "later"));
    assert.equal(d.usage.meter(seat.id, 900, 2_000).cost.model, outcome === "measured" ? 3_000_000n : 0n);
  }
});
