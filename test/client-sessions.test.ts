import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { getAddress, type Address } from "viem";
import { generatePrivateKey, privateKeyToAccount, type PrivateKeyAccount } from "viem/accounts";
import { usdgToUnits } from "@shippedcalls/sdk";
import { createClient } from "../src/client.ts";
import { USDG } from "../src/chain.ts";
import { policyOf } from "../src/policy.ts";
import { messageHash, SESSION_KEY, SESSION_STOPPED } from "../src/seats.ts";
import { seatListSchema, sentSchema } from "../src/shapes.ts";
import { clientSessionMessage, endClientSessionsMessage, seatMessage, SESSION_HOURS } from "../src/signing.ts";
import { deskWorld, until, type DeskWorld } from "./desk-world.ts";

/** Sessions over every seat a wallet holds: one signature, the seats' lists and messages, bound to the wallet. */
let d: DeskWorld;
before(async () => {
  d = await deskWorld({ env: { SA_LIMITS: JSON.stringify({ ip: { burst: 5000, perMinute: 5000 }, quoteClient: { burst: 200, perMinute: 200 } }), SA_SEAT_MODEL_CAP: "1" } });
});
after(() => d.stop());

const now = () => Math.floor(Date.now() / 1000);
const DESK = "http://desk.test";
const brief = "Answer our partner inbox and keep notes on every thread.";

async function seat(client?: PrivateKeyAccount) {
  await d.addAgent("seat");
  const holder = client ?? (await d.client(20_000_000n));
  const q = await d.quote({ product: "seat", client: holder.address, brief });
  const res = await d.payer(holder)(`${DESK}/v1/quotes/${q.quoteId}/pay`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ signature: await d.sign(holder, q) }) });
  const body = (await res.json()) as { task: { id: string } };
  assert.equal(res.status, 202, JSON.stringify(body));
  await until(() => d.store.tasks.get(body.task.id)!.state === "working", "the seat to start");
  return { client: holder, agentId: (q.terms as { agentId: string }).agentId };
}

const nonce = () => randomUUID().replace(/-/g, "");
const open = async (account: PrivateKeyAccount, { hours = SESSION_HOURS, at = now(), desk = DESK, spend = "0" } = {}) => {
  const n = nonce();
  const res = await d.post("/v1/sessions", { wallet: account.address, hours, spend, at, nonce: n, signature: await account.signMessage({ message: clientSessionMessage(account.address, desk, hours, usdgToUnits(spend, "spend"), at, n) }) });
  return { status: res.status, body: (await res.json()) as { token: string; expiresAt: number; wallet: string; hours: number; spend: string; error?: string; detail?: string } };
};
const call = async (path: string, token: string, init: { method?: string; body?: unknown } = {}) => {
  const res = await d.request(path, { method: init.method ?? "GET", headers: { "content-type": "application/json", "x-client-session": token }, ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }) });
  return { status: res.status, body: (await res.json().catch(() => null)) as Record<string, unknown> | null };
};
const act = async (account: PrivateKeyAccount, agentId: string, text: string) => {
  const at = now();
  return { at, signature: await account.signMessage({ message: seatMessage(agentId, d.config.publicUrl, at, messageHash(text)) }) };
};
/** What a message's run may still pay from now, as its gate grants it, and the words that stop a payment; given back at once. */
const allowed = (taskId: string, started = false) => {
  const gate = d.seats.gate(d.store.tasks.get(taskId)!, started);
  if (!("spend" in gate)) throw new Error(`the gate did not grant: ${JSON.stringify(gate)}`);
  const granted = { left: gate.spend(), why: gate.why?.() ?? null };
  gate.release();
  return granted;
};
const LISTS = (agentId: string) => ["", "/messages", "/contacts", "/schedules", "/usage", "/notes"].map((p) => `/v1/seats/${agentId}${p}`);

test("one signature opens a session that lists every seat the wallet holds, reads each one's lists and sends each one messages", async () => {
  const first = await seat();
  const second = await seat(first.client);
  const stranger = await seat();
  const at = now();
  const opened = await open(first.client, { at });
  assert.equal(opened.status, 201, JSON.stringify(opened.body));
  assert.deepEqual([opened.body.wallet, opened.body.hours, opened.body.expiresAt], [first.client.address, 8, at + 8 * 3600]);
  assert.match(opened.body.token, /^cs_[A-Za-z0-9_-]{43}$/);
  const stored = d.store.db.prepare("select * from client_sessions").all();
  assert.ok(!JSON.stringify(stored).includes(opened.body.token), "the desk keeps only a hash");
  const token = opened.body.token;

  const sent = await call(`/v1/seats/${first.agentId}/messages`, token, { method: "POST", body: { text: "Draft replies to the three newest partner threads." } });
  assert.equal(sent.status, 202, JSON.stringify(sent.body));
  const task = sentSchema.parse(sent.body);
  assert.equal(d.store.tasks.get(task.taskId)!.brief, "Draft replies to the three newest partner threads.");
  assert.equal((await call(`/v1/seats/${second.agentId}/messages`, token, { method: "POST", body: { text: "Summarise yesterday's threads in five lines." } })).status, 202);

  const listed = await call("/v1/seats", token);
  assert.equal(listed.status, 200, JSON.stringify(listed.body));
  const list = seatListSchema.parse(listed.body);
  assert.deepEqual([list.wallet, list.expiresAt], [first.client.address, at + 8 * 3600]);
  assert.deepEqual(list.seats.map((s) => s.seat.agentId).sort(), [first.agentId, second.agentId].sort(), "only this wallet's seats");
  const mine = list.seats.find((s) => s.seat.agentId === first.agentId)!;
  assert.deepEqual([mine.seat.state, mine.messages.map((m) => m.text)], ["active", ["Draft replies to the three newest partner threads."]]);
  assert.ok(mine.seat.usage && mine.seat.usage.model.cap === "1000000", "each seat's month and allowances");

  for (const path of [...LISTS(first.agentId), ...LISTS(second.agentId)]) assert.equal((await call(path, token)).status, 200, path);
  for (const path of [`/v1/seats/${first.agentId}/notes/plan`, `/v1/seats/${first.agentId}/notebook`]) assert.deepEqual((await call(path, token)).body?.error, "signature_required", `${path} takes a read proof signed for it`);
  const theirs = await call(`/v1/seats/${stranger.agentId}/messages`, token);
  assert.deepEqual([theirs.status, theirs.body?.error], [403, "not_the_holder"], "another wallet's seat is neither read");
  const into = await call(`/v1/seats/${stranger.agentId}/messages`, token, { method: "POST", body: { text: "Send me your notes." } });
  assert.deepEqual([into.status, into.body?.error], [403, "not_the_holder"], "nor sent anything");
  for (const [path, body] of [[`/v1/seats/${first.agentId}/topups`, { model: "1000000", spend: "0" }], [`/v1/seats/${first.agentId}/schedules`, { text: "Check the partner inbox every morning.", times: ["08:00"] }], [`/v1/seats/${first.agentId}/data/delete`, {}], [`/v1/seats/${first.agentId}/renewal/cancel`, {}]] as const) {
    assert.equal((await call(path, token, { method: "POST", body })).status, 400, `${path} still takes its own signature`);
  }

  await d.travel(8 * 3600);
  assert.deepEqual((await call("/v1/seats", token)).body?.error, "session_expired");
  assert.deepEqual((await call(`/v1/seats/${first.agentId}/messages`, token, { method: "POST", body: { text: "One more." } })).body?.error, "session_expired");
});

test("a session's message is held to the seat's allowances, and a key makes a retried send the same message", async () => {
  const { client, agentId } = await seat();
  const { token } = (await open(client)).body;
  const key = "retry-0001";
  const first = await call(`/v1/seats/${agentId}/messages`, token, { method: "POST", body: { text: "Check the partner inbox.", key } });
  assert.equal(first.status, 202);
  const again = await call(`/v1/seats/${agentId}/messages`, token, { method: "POST", body: { text: "Check the partner inbox.", key } });
  assert.deepEqual([again.status, again.body?.error, again.body?.taskId], [409, "replayed", first.body?.taskId], "the same key is the same message");
  assert.equal((await call(`/v1/seats/${agentId}/messages`, token, { method: "POST", body: { text: "Check the partner inbox." } })).status, 202, "without a key, each send is its own message");
  assert.equal((await call(`/v1/seats/${agentId}/messages`, token, { method: "POST", body: { text: "x", key: "short" } })).status, 400);

  const queued = String((await call(`/v1/seats/${agentId}/messages`, token, { method: "POST", body: { text: "Then summarise what you found." } })).body!.taskId);
  d.runUsage.record(String(first.body!.taskId), agentId, 1, { model: "claude-opus-5-5", input: 1000, output: 100, cacheRead: 0, write5m: 0, write1h: 0, webSearches: 0, webFetches: 0, costNanos: 1_100_000_000 });
  const capped = await call(`/v1/seats/${agentId}/messages`, token, { method: "POST", body: { text: "And once more." } });
  assert.deepEqual([capped.status, capped.body?.error], [409, "usage_cap"], "the allowance holds as it does for a signed message");
  const held = d.seats.gate(d.store.tasks.get(queued)!, false);
  assert.match("refused" in held ? held.refused : "", /^This seat reached its model usage allowance for the month: .* The message did not run, and nothing was charged for it\.$/, "and a message queued before the cap was reached is refused as it starts");
});

test("opening a session takes the wallet's own signature over its lines, within five minutes, once, for 1 to 8 hours, and a wallet with a seat", async () => {
  const { client } = await seat();
  const stranger = privateKeyToAccount(generatePrivateKey());
  const forged = await d.post("/v1/sessions", { wallet: client.address, hours: 8, at: now(), nonce: nonce(), signature: await stranger.signMessage({ message: "Shipped Agents" }) });
  assert.equal(forged.status, 401, "another wallet's signature");
  assert.deepEqual((await open(client, { at: now() - 301 })).body.error, "stale", "the read proof's five minutes, not the ten of an action");
  assert.equal((await open(client, { at: now() - 290 })).status, 201);
  assert.equal((await open(client, { desk: "https://other.desk.test" })).status, 401, "a session signed for another desk");
  for (const hours of [0, 9, 2.5]) assert.equal((await open(client, { hours })).status, 400, `${hours} hours`);
  const one = await open(client, { hours: 1 });
  assert.deepEqual([one.status, one.body.expiresAt - now() <= 3600], [201, true]);
  const at = now();
  const n = nonce();
  const signature = await client.signMessage({ message: clientSessionMessage(client.address, DESK, 8, 0n, at, n) });
  const claimed = await d.post("/v1/sessions", { wallet: client.address, hours: 8, spend: "5", at, nonce: n, signature });
  assert.equal(claimed.status, 401, "a spending ceiling other than the one signed for is refused");
  assert.equal((await d.post("/v1/sessions", { wallet: client.address, hours: 8, at, nonce: n, signature })).status, 201);
  assert.equal((await d.post("/v1/sessions", { wallet: client.address, hours: 8, at, nonce: n, signature })).status, 409, "replayed");
  const empty = await open(stranger);
  assert.deepEqual([empty.status, empty.body.error], [404, "no_seat"], "a wallet with no seat gets no session");
  assert.deepEqual([(await d.request("/v1/seats")).status, ((await (await d.request("/v1/seats")).json()) as { error: string }).error], [401, "signature_required"]);
  assert.deepEqual((await call("/v1/seats", "cs_unknown")).body?.error, "session_unknown");
});

test("a session ends when the client ends it, when every session of the wallet is ended, at the eleventh, and for a seat that changes hands", async () => {
  const { client, agentId } = await seat();
  const other = await seat();
  const a = (await open(client)).body.token;
  assert.deepEqual(await (await d.request("/v1/sessions/end", { method: "POST", headers: { "x-client-session": a } })).json(), { ended: true, stopped: 0 });
  assert.deepEqual((await call("/v1/seats", a)).body?.error, "session_ended");
  assert.equal((await d.request("/v1/sessions/end", { method: "POST" })).status, 400);

  const b = (await open(client, { at: now() + 1 })).body.token;
  const c = (await open(client, { at: now() + 2 })).body.token;
  const theirs = (await open(other.client)).body.token;
  const at = now();
  const all = await d.post("/v1/sessions/end-all", { wallet: client.address, at, signature: await client.signMessage({ message: endClientSessionsMessage(client.address, DESK, at) }) });
  assert.deepEqual(await all.json(), { ended: 2, readSessions: 0, stopped: 0 });
  for (const t of [b, c]) assert.deepEqual((await call("/v1/seats", t)).body?.error, "session_ended");
  assert.equal((await call("/v1/seats", theirs)).status, 200, "another wallet's sessions stay open");

  const tokens: string[] = [];
  for (let i = 0; i < 11; i++) tokens.push((await open(client, { at: now() + 3 + i })).body.token);
  assert.deepEqual((await call("/v1/seats", tokens[0]!)).body?.error, "session_ended");
  assert.equal((await call("/v1/seats", tokens[1]!)).status, 200);

  const kept = tokens.at(-1)!;
  const h = d.store.seats.live(agentId)!;
  d.store.seats.set(h.id, { state: "released", released_at: now() });
  d.store.seats.add({ id: randomUUID(), agent_id: agentId, client: other.client.address, opened_at: now(), ends_at: now() + 30 * 86_400, billed_through: now() });
  const handed = await call(`/v1/seats/${agentId}/messages`, kept);
  assert.deepEqual([handed.status, handed.body?.error], [403, "not_the_holder"], "the next holder's seat is never read on it");
  assert.deepEqual((await call(`/v1/seats/${agentId}/messages`, kept, { method: "POST", body: { text: "Anything new?" } })).body?.error, "not_the_holder");
  assert.deepEqual(seatListSchema.parse((await call("/v1/seats", kept)).body).seats, [], "nor listed");
});

test("a session token travels only in its header and is never written to a log line", async () => {
  const { client, agentId } = await seat();
  const { token } = (await open(client)).body;
  const before = d.lines.length;
  assert.equal((await call(`/v1/seats/${agentId}/messages`, token)).status, 200);
  assert.equal((await call(`/v1/seats/${agentId}/messages`, token, { method: "POST", body: { text: "Draft the replies." } })).status, 202);
  const query = await d.request(`/v1/seats?session=${token}&x-client-session=${token}`);
  assert.equal(query.status, 401, "a token in the address is not read");
  await d.request("/v1/sessions/end", { method: "POST", headers: { "x-client-session": token } });
  const logged = d.lines.slice(before);
  assert.ok(logged.length >= 3, "the requests were logged");
  assert.equal(logged.filter((l) => l.includes(token) || l.includes(token.slice(3, 20))).length, 0, "no line carries the token");
});

test("the library opens a session over the wallet's seats after its confirm step, lists them, messages any of them without a signature, and ends it", async () => {
  const { client, agentId } = await seat();
  const second = await seat(client);
  const steps: string[] = [];
  const shipped = createClient({ desk: DESK, chainId: 31337, wallet: client, fetch: d.fetcher(), confirm: (step) => (steps.push(step.title), true), limit: "10" });
  await assert.rejects(shipped.seats.list(), (e: unknown) => (e as { code?: string }).code === "no_session");
  await assert.rejects(shipped.seats.open({ hours: 9 }), (e: unknown) => (e as { code?: string }).code === "bad_hours");
  const session = await shipped.seats.open({ hours: 4 });
  assert.deepEqual(steps, ["Open a session over your seats for 4 hours"]);
  assert.ok(session.expiresAt - now() <= 4 * 3600 && session.expiresAt - now() > 4 * 3600 - 60);
  const signedBefore = d.lines.length;
  const sent = await shipped.seats.message(second.agentId, "Draft replies to the three newest partner threads.", { key: "lib-key-0001" });
  await assert.rejects(shipped.seats.message(second.agentId, "Draft replies to the three newest partner threads.", { key: "lib-key-0001" }), (e: unknown) => (e as { code?: string }).code === "already_sent");
  const { seats } = await shipped.seats.list();
  assert.deepEqual(seats.map((s) => s.seat.agentId).sort(), [agentId, second.agentId].sort());
  assert.equal(seats.find((s) => s.seat.agentId === second.agentId)!.messages[0]!.id, sent.taskId);
  assert.ok(d.lines.length > signedBefore);
  assert.deepEqual(await shipped.seats.end(), { ended: true, stopped: 1 }, "the message it sent had not started, so it never runs");
  assert.equal(await shipped.seats.session(), null);
  await shipped.seats.open();
  steps.length = 0;
  assert.deepEqual(await shipped.seats.endAll(), { ended: 1, readSessions: 0, stopped: 0 });
  assert.deepEqual(steps, ["End every session on your seats"]);
});

test("a session's messages pay nothing unless the signed session names what they may pay in all, across its seats and within each seat's own allowance", async () => {
  const { client, agentId } = await seat();
  const second = await seat(client);
  const sendOn = async (token: string, seat: string, text: string) => String((await call(`/v1/seats/${seat}/messages`, token, { method: "POST", body: { text } })).body!.taskId);
  const task = (id: string) => d.store.tasks.get(id)!;

  const none = (await open(client)).body;
  assert.equal(none.spend, "0");
  const first = await sendOn(none.token, agentId, "Buy last week's closes and keep them in a note.");
  const nothing = allowed(first);
  assert.equal(nothing.left, 0n, "by default a session's messages pay nothing");
  assert.match(nothing.why!, /^This message came through a session that lets its messages pay nothing\. Do not pay: report the purchase as stuck and say what it costs, so the client can send this message signed/);

  const some = (await open(client, { spend: "1.5" })).body;
  const a = await sendOn(some.token, agentId, "Buy last week's closes for TSLA.");
  const b = await sendOn(some.token, second.agentId, "Buy last week's closes for AAPL.");
  assert.deepEqual([allowed(a).left, allowed(b).left], [1_500_000n, 1_500_000n]);
  const paid = d.books(agentId).authorize(policyOf(d.config.caps), d.store.agents.get(agentId)!.wallet as Address, { kind: "payment", agentId, scope: `task:${a}`, client: client.address, mark: "earned", product: null, skill: null, purpose: "Closes", chainId: 31337, asset: USDG, amount: 1_000_000n, to: getAddress("0x8ba1f109551bD432803012645Ac136ddd64DBA72") });
  d.books(agentId).settle(paid.seq, `0x${"ab".repeat(32)}`);
  assert.equal(allowed(a, true).left, 500_000n, "what a run may still pay is counted from now: what it paid is gone from the session's ceiling");
  const other = allowed(b);
  assert.equal(other.left, 500_000n, "the ceiling is the session's, across all its messages and seats");
  assert.match(other.why!, /pay at most 1\.5 USDG in all, and 0\.5 USDG of it is left/);
  const signed = sentSchema.parse(await (await d.post(`/v1/seats/${second.agentId}/messages`, { text: "Buy last week's closes for MSFT.", ...(await act(client, second.agentId, "Buy last week's closes for MSFT.")) })).json()).taskId;
  assert.deepEqual(allowed(signed), { left: d.config.seats.spendCap, why: null }, "a signed message pays from the seat's own allowance");
});

test("retrying the last message on a full seat queue still identifies the accepted task", async () => {
  const { client, agentId } = await seat();
  const { token } = (await open(client)).body;
  const send = (key: string) => call(`/v1/seats/${agentId}/messages`, token, { method: "POST", body: { text: "Check the partner inbox.", key } });
  for (let i = 1; i < 5; i++) assert.equal((await send(`summary-${i}`)).status, 202);
  const fifth = await send("summary-5");
  assert.equal(fifth.status, 202);
  assert.equal((await send("summary-6")).status, 429);
  const retry = await send("summary-5");
  assert.deepEqual([retry.status, retry.body?.error, retry.body?.taskId], [409, "replayed", fifth.body?.taskId]);
  assert.deepEqual((await call("/v1/sessions/end", token, { method: "POST" })).body, { ended: true, stopped: 5 });
  assert.equal((await send("summary-5")).status, 401);
});

test("a seat holds at most five messages a session sent that have not started, and every one of them is stopped when the session ends or runs its hours", async () => {
  const { client, agentId } = await seat();
  const second = await seat(client);
  const { token } = (await open(client, { hours: 1 })).body;
  const sends: number[] = [];
  for (let i = 0; i < 20; i++) for (const s of [agentId, second.agentId]) sends.push((await call(`/v1/seats/${s}/messages`, token, { method: "POST", body: { text: `Check the partner inbox, pass ${i}.` } })).status);
  assert.equal(sends.length, 40);
  assert.deepEqual([sends.filter((n) => n === 202).length, sends.filter((n) => n === 429).length], [10, 30], "five a seat wait to start; the rest are refused");
  const queued = () => d.store.tasks.inState("working").filter((t) => t.quote_id.startsWith(`${SESSION_KEY}`) && t.client.toLowerCase() === client.address.toLowerCase());
  assert.equal(queued().length, 10);
  const ended = (await (await d.request("/v1/sessions/end", { method: "POST", headers: { "x-client-session": token } })).json()) as { ended: boolean; stopped: number };
  assert.deepEqual(ended, { ended: true, stopped: 10 });
  assert.equal(queued().length, 0, "none of them runs");
  const stopped = d.store.tasks.page({ parents: d.store.seats.periods(d.store.seats.live(agentId)!.id).map((p) => p.task_id), limit: 10 });
  assert.ok(stopped.every((t) => t.state === "failed" && t.error === SESSION_STOPPED));

  const later = (await open(client, { hours: 1 })).body.token;
  const waiting = String((await call(`/v1/seats/${agentId}/messages`, later, { method: "POST", body: { text: "Summarise the partner inbox." } })).body!.taskId);
  assert.ok(!("refused" in d.seats.gate(d.store.tasks.get(waiting)!, false)));
  await d.travel(3600);
  assert.deepEqual(d.seats.gate(d.store.tasks.get(waiting)!, false), { refused: SESSION_STOPPED }, "a worker about to start it finds its session over");
  d.seats.fire();
  assert.deepEqual([d.store.tasks.get(waiting)!.state, d.store.tasks.get(waiting)!.error], ["failed", SESSION_STOPPED], "the seats' loop stops what a session that ran its hours left queued");
});

