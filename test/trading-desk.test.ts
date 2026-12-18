import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import type { Address, PrivateKeyAccount } from "viem";
import { hashJson } from "@shippedcalls/sdk";
import { signSeatRead } from "../src/access.ts";
import { seatMessage } from "../src/seats.ts";
import { RESUME_TRADING, STOP_TRADING, type Mandate } from "../src/trading/mandate.ts";
import { requestBudget } from "../src/trading/budget.ts";
import { createHyperliquid } from "../src/trading/hyperliquid/venue.ts";
import { tradeKeyName } from "../src/trading/guard.ts";
import type { ToolSpec } from "../src/tools.ts";
import { deskWorld, until, type DeskWorld } from "./desk-world.ts";
import { hyperliquidStandIn } from "./hyperliquid-standin.ts";

const hl = hyperliquidStandIn();
/** When set, the next order reaches the venue and its answer is lost on the way back. */
let loseNext = false;
const venueFetch: typeof hl.fetch = async (url, init) => {
  const order = url.endsWith("/exchange") && (JSON.parse(String(init.body)) as { action: { type: string } }).action.type === "order";
  if (!order || !loseNext) return hl.fetch(url, init);
  loseNext = false;
  await hl.fetch(url, init);
  throw new TypeError("socket hang up");
};
let d: DeskWorld;
before(async () => {
  // These tests run a seat's whole life within seconds of the wall clock: the request budget is tested on its own.
  d = await deskWorld({ env: { SA_TRADING: "1", SA_TRADING_NETWORK: "testnet" }, venue: (network) => createHyperliquid({ network, fetch: venueFetch, url: hl.url, budget: requestBudget({ perMinute: 100_000, seatShare: 100_000, holderShare: 100_000 }) }) });
});
after(() => d.stop());

const now = () => Math.floor(Date.now() / 1000);
const pay = (account: PrivateKeyAccount, path: string, body: unknown) => d.payer(account)(`http://desk.test${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
const signed = async (account: PrivateKeyAccount, agentId: string, action: unknown) => {
  const at = now();
  return { at, signature: await account.signMessage({ message: seatMessage(agentId, d.config.publicUrl, at, hashJson(action)) }) };
};
const DAY = 86_400;
const asked = (account: string, markets = ["BTC", "outcomes:BTC"]) => ({ venue: "hyperliquid", account, markets, maxPosition: "500", maxTotal: "800", maxLeverage: 2, maxLossDay: "50", maxLossMonth: "200", maxOrdersHour: 5, ends: now() + 20 * 86_400 });

const BRIEF = "Trade BTC in my Hyperliquid account within the mandate and report each trade.";

/** The trade_order tool of a seat task, as the model loop calls it. */
const orderTool = (taskId: string) => {
  const tool = d.trading!.toolsFor(d.store.tasks.get(taskId)!).find((t) => t.name === "trade_order")!;
  return (input: Record<string, unknown>) => tool.run(tool.input.parse(input) as never) as Promise<Record<string, unknown>>;
};

/** A paid seat whose month carries a mandate on the client's account, working, with the key approved and 1,000 USDC in. */
async function tradingSeat({ approve = false } = {}) {
  await d.addAgent("seat");
  const client = await d.client(20_000_000n);
  const q = await d.quote({ product: "seat", client: client.address, brief: BRIEF, trading: asked(client.address) });
  const res = await pay(client, `/v1/quotes/${q.quoteId}/pay`, { signature: await d.sign(client, q) });
  const { task } = (await res.json()) as { task: { id: string } };
  await until(() => d.store.tasks.get(task.id)!.state === "working", "the seat to start");
  const agentId = (q.terms as { agentId: string }).agentId;
  const row = d.store.tasks.get(task.id)!;
  const order = orderTool(task.id);
  const read = async (account: PrivateKeyAccount = client) => (await d.request(`/v1/seats/${agentId}/trading`, { headers: await signSeatRead(account, agentId, d.config.publicUrl) })).json() as Promise<{ key: Address | null; stopped: { by: string } | null; resting: { market: string; oid: number | null; cloid: string | null; reduceOnly: boolean }[]; actions: { kind: string; decision: string; refusal: { code: string } | null }[] }>;
  if (approve) {
    hl.deposit(client.address, "1000");
    assert.equal((await hl.approve(client, (await read()).key!)).status, "ok");
  }
  return { client, q, agentId, row, order, read, holding: () => d.store.seats.live(agentId)! };
}

test("a seat quoted with a mandate trades the client's account through the desk's key, its holder reads the record, and Stop trading closes it", async () => {
  await d.addAgent("seat");
  const client = await d.client(20_000_000n);
  const q = await d.quote({ product: "seat", client: client.address, brief: "Trade BTC in my Hyperliquid account within the mandate and report each trade.", trading: asked(client.address) });
  // The mandate is in the terms' private part, which only the client and the desk read.
  assert.equal((q.terms as { trading?: unknown }).trading, undefined);
  const mandate = (q.private as { trading: Mandate }).trading;
  assert.deepEqual([mandate.network, mandate.account, mandate.markets, mandate.maxPosition, mandate.skill.name], ["testnet", client.address, ["BTC", "outcomes:BTC"], "500000000", "trade"]);
  assert.equal("agent" in mandate, false, "a quote is unsigned, so it makes no key: the seat's key is made once the seat is paid");

  const res = await pay(client, `/v1/quotes/${q.quoteId}/pay`, { signature: await d.sign(client, q) });
  const { task } = (await res.json()) as { task: { id: string } };
  assert.equal(res.status, 202);
  await until(() => d.store.tasks.get(task.id)!.state === "working", "the seat to start");
  const agentId = (q.terms as { agentId: string }).agentId;
  const row = d.store.tasks.get(task.id)!;

  const tools = new Map<string, ToolSpec>(d.trading!.toolsFor(row).map((t) => [t.name, t]));
  assert.deepEqual([...tools.keys()], ["trade_markets", "trade_account", "trade_order", "trade_cancel", "trade_close_all"]);
  assert.match(d.trading!.prompt(agentId), /This seat's mandate, as the client signed it:[^]*Agent key: Made for this seat in the desk's enclave once you pay/);
  const read = async (account: PrivateKeyAccount) => d.request(`/v1/seats/${agentId}/trading`, { headers: await signSeatRead(account, agentId, d.config.publicUrl) });
  const key = ((await (await read(client)).json()) as { key: Address }).key;
  assert.notEqual(key.toLowerCase(), (q.terms as { agentWallet: string }).agentWallet.toLowerCase(), "the trading key is not the agent's own wallet");
  const order = (input: Record<string, unknown>) => tools.get("trade_order")!.run(tools.get("trade_order")!.input.parse(input) as never) as Promise<Record<string, unknown>>;

  await assert.rejects(order({ market: "BTC", side: "buy", size: "0.002", price: "95000" }), (e: { code: string }) => e.code === "not_approved", "nothing is signed before the client approves the key");
  hl.deposit(client.address, "1000");
  assert.equal((await hl.approve(client, key)).status, "ok");
  assert.equal((await order({ market: "BTC", side: "buy", size: "0.002", price: "95000" })).state, "resting");
  await assert.rejects(order({ market: "ETH", side: "buy", size: "0.1", price: "3400" }), (e: { code: string }) => e.code === "market_not_allowed");

  const record = (await (await read(client)).json()) as { mandate: { words: { label: string }[] }; stopped: unknown; actions: { kind: string; decision: string; refusal: { code: string } | null }[]; live: { approved: boolean; orders: unknown[] } };
  assert.deepEqual(record.mandate.words.map((w) => w.label), ["Account", "Agent key", "Markets", "Largest position", "Leverage", "Loss limits", "Orders", "Ends", "To stop", "When the seat ends"]);
  assert.deepEqual(record.actions.map((a) => [a.kind, a.decision, a.refusal?.code ?? null]), [["order", "refused", "not_approved"], ["margin", "signed", null], ["order", "signed", null], ["order", "refused", "market_not_allowed"]]);
  assert.deepEqual([record.stopped, record.live.approved, record.live.orders.length], [null, true, 1]);
  const stranger = await d.client();
  assert.notEqual((await read(stranger)).status, 200, "only the holder reads the record");

  const stop = async (account: PrivateKeyAccount) => {
    const at = now();
    return d.post(`/v1/seats/${agentId}/trading/stop`, { at, signature: await account.signMessage({ message: seatMessage(agentId, d.config.publicUrl, at, hashJson(STOP_TRADING)) }) });
  };
  assert.notEqual((await stop(stranger)).status, 200, "only the holder stops it");
  const stopped = await stop(client);
  const body = (await stopped.json()) as { stopped: { by: string }; cancelled: { ok: boolean }[]; closed: unknown[] };
  assert.equal(stopped.status, 200, JSON.stringify(body));
  assert.deepEqual([body.stopped.by, body.cancelled.map((c) => c.ok), body.closed], ["client", [true], []]);
  assert.deepEqual(hl.resting(client.address), []);
  await d.travel(61);
  await assert.rejects(order({ market: "BTC", side: "buy", size: "0.002", price: "95000" }), (e: { code: string }) => e.code === "stopped");
});

test("Stop outlasts a delete of the seat's data and is lifted only by the holder's resume; when the month ends the agent's orders are cancelled, Stop still works in grace, and the release deletes the key", async () => {
  const seat = await tradingSeat();
  const { client, agentId } = seat;
  const key = (await seat.read()).key!;
  hl.deposit(client.address, "1000");
  assert.equal((await hl.approve(client, key)).status, "ok");
  const post = async (path: string, action: unknown, by: PrivateKeyAccount = client) => d.post(`/v1/seats/${agentId}/${path}`, await signed(by, agentId, action));

  const early = await post("trading/resume", RESUME_TRADING);
  assert.deepEqual([early.status, ((await early.json()) as { error: string }).error], [409, "not_stopped"]);
  const stranger = await post("trading/stop", STOP_TRADING, await d.client());
  assert.notEqual(((await stranger.json()) as { error: string }).error, "no_mandate", "a stranger learns nothing of the seat's trading");
  assert.equal((await post("trading/stop", STOP_TRADING)).status, 200);
  const deleted = await post("data/delete", { action: "data.delete" });
  assert.equal(deleted.status, 200, JSON.stringify(await deleted.clone().json()));
  const kept = await seat.read();
  assert.deepEqual([kept.stopped?.by, kept.key], ["client", key], "the delete leaves the stop and the key");
  await assert.rejects(seat.order({ market: "BTC", side: "buy", size: "0.002", price: "95000" }), (e: { code: string }) => e.code === "stopped");
  assert.notEqual((await post("trading/resume", RESUME_TRADING, await d.client())).status, 200, "only the holder resumes");
  await d.travel(2);
  assert.equal((await post("trading/resume", RESUME_TRADING)).status, 200);
  assert.equal((await seat.read()).stopped, null);

  const mine = await seat.order({ market: "BTC", side: "buy", size: "0.002", price: "95000" });
  assert.equal(mine.state, "resting");
  const theirs = hl.clientOrder(client.address, "BTC", true, "0.002", "90000");
  hl.setPosition(client.address, "BTC", "0.002", "97000");
  const h = seat.holding();
  const last = d.trading!.lastOf(agentId)!;
  d.store.seats.set(h.id, { state: "grace", grace_until: now() + 7 * 86_400 });
  assert.equal(d.trading!.seatOf(agentId), null);
  await d.trading!.tick();
  assert.deepEqual(hl.resting(client.address).map((o) => o.oid), [theirs], "the month is over: the agent's order is cancelled and the client's stays");

  await d.travel(2);
  const stop = await post("trading/stop", STOP_TRADING);
  const body = (await stop.json()) as { closed: { market: string; ok: boolean }[] };
  assert.deepEqual([stop.status, body.closed], [200, [{ market: "BTC", size: "0.002", ok: true, error: null }]], "Stop works in grace");
  assert.equal(hl.position(client.address, "BTC"), 0n);

  d.store.seats.set(h.id, { state: "releasing" });
  await d.holdings.retryRelease(agentId).catch(() => null);
  assert.equal(d.trading!.guard.keyIfMade(last), null, "the key is deleted");
  assert.equal(d.keys.list().includes(tradeKeyName(last)) || d.keys.retired().includes(tradeKeyName(last)), false, "and kept nowhere, retired keys included");
  assert.deepEqual(d.trading!.trades.left(h.id), []);
});

test("an order the agent places after the mandate's end rests only while the mandate is live: the month's end cancels it, and so does the release", async () => {
  const seat = await tradingSeat({ approve: true });
  const { client, agentId } = seat;
  hl.setPosition(client.address, "BTC", "0.004", "97000");
  const ends = d.trading!.seatOf(agentId)!.mandate.ends;
  await d.travel(ends - now() + 60);
  await assert.rejects(seat.order({ market: "BTC", side: "buy", size: "0.002", price: "95000" }), (e: { code: string }) => e.code === "mandate_ended");
  const late = await seat.order({ market: "BTC", side: "sell", size: "0.002", price: "99000", reduceOnly: true });
  assert.equal(late.state, "resting", "a reduce-only order still passes after the end");
  await d.travel(61);
  await d.trading!.tick();
  assert.equal(hl.resting(client.address).length, 1, "while the month is live, the order stays");
  assert.deepEqual((await seat.read()).resting.map((r) => r.reduceOnly), [true]);
  d.store.seats.set(seat.holding().id, { state: "grace", grace_until: now() + 7 * DAY });
  await d.travel(61);
  await d.trading!.tick();
  assert.deepEqual(hl.resting(client.address), [], "the month is over: it is cancelled");
  assert.deepEqual((await seat.read()).resting, []);

  // A seat released straight after such an order: the release cancels it, and waits while the venue is down.
  const next = await tradingSeat({ approve: true });
  hl.setPosition(next.client.address, "BTC", "0.004", "97000");
  await d.travel(d.trading!.seatOf(next.agentId)!.mandate.ends - now() + 60);
  assert.equal((await next.order({ market: "BTC", side: "sell", size: "0.002", price: "99000", reduceOnly: true })).state, "resting");
  const h = next.holding();
  const last = d.trading!.lastOf(next.agentId)!;
  d.store.seats.set(h.id, { state: "releasing" });
  hl.down(true);
  try {
    const held = await d.holdings.retryRelease(next.agentId);
    assert.equal(held.state, "releasing", "not released while the order may rest");
    assert.match(held.wipe_error ?? "", /trading: 1 of the agent's orders may still rest on the venue/);
    assert.notEqual(d.trading!.guard.keyIfMade(last), null, "the key stays to cancel it with");
  } finally {
    hl.down(false);
  }
  await d.holdings.retryRelease(next.agentId);
  assert.deepEqual(hl.resting(next.client.address), []);
  assert.equal(d.trading!.guard.keyIfMade(last), null);
  assert.deepEqual(d.trading!.trades.left(h.id), []);
});

test("a renewal on the same account that drops a market: the agent's orders there are cancelled, it may only reduce there, and Stop closes it", async () => {
  const seat = await tradingSeat({ approve: true });
  const { client, agentId } = seat;
  hl.setPosition(client.address, "BTC", "0.004", "97000");
  const opening = await seat.order({ market: "BTC", side: "buy", size: "0.001", price: "95000" });
  assert.equal(opening.state, "resting");

  const end = seat.holding().ends_at;
  await d.travel(end - now() - 6 * DAY);
  const q = await d.quote({ product: "seat", client: client.address, brief: BRIEF, agentId, trading: asked(client.address, ["outcomes:BTC"]) });
  const res = await pay(client, `/v1/quotes/${q.quoteId}/pay`, { signature: await d.sign(client, q) });
  const { task } = (await res.json()) as { task: { id: string } };
  assert.equal(res.status, 202, JSON.stringify(task));
  await until(() => d.store.tasks.get(task.id)!.state === "working", "the renewal to open");
  await d.travel(end - now() + 60);
  await d.holdings.tick();
  const renewed = d.trading!.seatOf(agentId)!;
  assert.deepEqual([renewed.mandate.markets, renewed.reach], [["outcomes:BTC"], ["BTC"]]);
  assert.equal(d.trading!.guard.keyOf(renewed), (await seat.read()).key, "the same holding and account keep the key");

  await d.travel(61);
  await d.trading!.tick();
  assert.deepEqual(hl.resting(client.address), [], "the opening order in the dropped market is cancelled");
  const order = orderTool(task.id);
  await assert.rejects(order({ market: "BTC", side: "buy", size: "0.001", price: "95000" }), (e: { code: string }) => e.code === "market_not_allowed");
  assert.equal((await order({ market: "BTC", side: "sell", size: "0.001", price: "96000", type: "ioc", reduceOnly: true })).state, "filled");
  await d.travel(2);
  const stop = await d.post(`/v1/seats/${agentId}/trading/stop`, await signed(client, agentId, STOP_TRADING));
  const body = (await stop.json()) as { flat: boolean; closed: { market: string; ok: boolean }[] };
  assert.deepEqual([stop.status, body.flat, body.closed.map((c) => [c.market, c.ok])], [200, true, [["BTC", true]]]);
  assert.equal(hl.position(client.address, "BTC"), 0n);
});

test("an order whose answer was lost is cancelled by Stop and at the month's end, found by its client order id", async () => {
  const seat = await tradingSeat({ approve: true });
  const { client, agentId } = seat;
  loseNext = true;
  await assert.rejects(seat.order({ market: "BTC", side: "buy", size: "0.002", price: "95000" }), (e: { code: string }) => e.code === "outcome_unknown");
  assert.equal(hl.resting(client.address).length, 1, "it reached the venue");
  assert.deepEqual((await seat.read()).resting.map((r) => [r.oid !== null, r.cloid === hl.resting(client.address)[0]!.cloid]), [[true, true]], "the record's read finds it by its client order id");
  await d.travel(2);
  const stop = await d.post(`/v1/seats/${agentId}/trading/stop`, await signed(client, agentId, STOP_TRADING));
  const body = (await stop.json()) as { flat: boolean; cancelled: { ok: boolean }[] };
  assert.deepEqual([stop.status, body.flat, body.cancelled.map((c) => c.ok)], [200, true, [true]]);
  assert.deepEqual(hl.resting(client.address), []);

  await d.travel(2);
  assert.equal((await d.post(`/v1/seats/${agentId}/trading/resume`, await signed(client, agentId, RESUME_TRADING))).status, 200);
  await d.travel(61);
  loseNext = true;
  await assert.rejects(seat.order({ market: "BTC", side: "buy", size: "0.002", price: "95000" }), (e: { code: string }) => e.code === "outcome_unknown");
  assert.equal(hl.resting(client.address).length, 1);
  d.store.seats.set(seat.holding().id, { state: "grace", grace_until: now() + 7 * DAY });
  await d.travel(61);
  await d.trading!.tick();
  assert.deepEqual(hl.resting(client.address), [], "the month is over: it is cancelled though its answer never came");
  assert.deepEqual((await seat.read()).resting, []);
});

test("a Stop that leaves a position open is run again until flat, waiting longer while nothing changes, the operator is alerted after its second run, and the record says how it went", async () => {
  const seat = await tradingSeat({ approve: true });
  const { client, agentId } = seat;
  hl.setPosition(client.address, "BTC", "0.004", "97000");
  hl.setDepth("BTC", "0");
  try {
    const stop = await d.post(`/v1/seats/${agentId}/trading/stop`, await signed(client, agentId, STOP_TRADING));
    assert.equal(((await stop.json()) as { flat: boolean }).flat, false);
    const alerts = () => d.trading!.alerts().filter((a) => a.key === `stop:${agentId}`);
    assert.deepEqual(alerts(), [], "one round is no alert yet");
    await d.travel(61);
    await d.trading!.tick();
    assert.match(alerts()[0]?.detail ?? "", /has not closed everything after 2 runs/);
    assert.equal(alerts()[0]!.kind, "stop_failing");
    const record = (await (await d.request(`/v1/seats/${agentId}/trading`, { headers: await signSeatRead(client, agentId, d.config.publicUrl) })).json()) as { stopped: { flatAt: number | null; runs: number; error: string | null } };
    assert.deepEqual([record.stopped.flatAt, record.stopped.runs], [null, 2]);
    assert.match(record.stopped.error!, /BTC/);

    hl.setDepth("BTC", "1000");
    await d.travel(61);
    await d.trading!.tick();
    assert.notEqual(hl.position(client.address, "BTC"), 0n, "nothing changed, so the third run waits two minutes");
    await d.travel(61);
    await d.trading!.tick();
    assert.equal(hl.position(client.address, "BTC"), 0n, "the desk's third run closed it");
    assert.deepEqual(alerts(), []);
    const after = (await (await d.request(`/v1/seats/${agentId}/trading`, { headers: await signSeatRead(client, agentId, d.config.publicUrl) })).json()) as { stopped: { flatAt: number | null; runs: number } };
    assert.equal(after.stopped.runs, 3);
    assert.ok(after.stopped.flatAt !== null);
  } finally {
    hl.setDepth("BTC", "1000000");
  }
});

test("a stopped seat keeps none of the agent's orders: the minute's tidy cancels one that rests, reduce-only included", async () => {
  const seat = await tradingSeat({ approve: true });
  const { client } = seat;
  hl.setPosition(client.address, "BTC", "0.004", "97000");
  const out = await seat.order({ market: "BTC", side: "sell", size: "0.002", price: "120000", reduceOnly: true });
  assert.equal(out.state, "resting");
  // A stop recorded as flat while this order rests, as when it landed after the stop's last read.
  const h = seat.holding();
  d.trading!.trades.stop(h.id, now(), "client");
  d.trading!.trades.tried(h.id, now(), true, null);
  await d.travel(61);
  await d.trading!.tick();
  assert.deepEqual(hl.resting(client.address), []);
  assert.equal(d.trading!.trades.actions(h.id).at(-1)!.source, "desk");
});

test("a Stop on a key the client revoked alerts the operator at once and is not run again", async () => {
  const seat = await tradingSeat({ approve: true });
  const { client, agentId } = seat;
  hl.setPosition(client.address, "BTC", "0.004", "97000");
  hl.revoke((await seat.read()).key!);
  await d.travel(61);
  const stop = await d.post(`/v1/seats/${agentId}/trading/stop`, await signed(client, agentId, STOP_TRADING));
  assert.match(((await stop.json()) as { error: string }).error, /no longer approved/);
  const alert = d.trading!.alerts().find((a) => a.key === `stop:${agentId}`);
  assert.match(alert?.detail ?? "", /does not try again/);
  const sent = hl.exchanged().length;
  await d.travel(61);
  await d.trading!.tick();
  assert.equal(hl.exchanged().length, sent);
});
