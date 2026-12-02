import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { generatePrivateKey, privateKeyToAccount, type PrivateKeyAccount } from "viem/accounts";
import { hashJson } from "@shippedcalls/sdk";
import { signSeatRead } from "../src/access.ts";
import { createClient, type SeatSession } from "../src/client.ts";
import { SESSION_HOURS, seatMessage, sessionMessage } from "../src/signing.ts";
import { deskWorld, until, type DeskWorld } from "./desk-world.ts";

/** Read sessions on a seat: one signature, the seat's lists only, bound to the seat, the holding and the wallet. */
let d: DeskWorld;
before(async () => {
  d = await deskWorld({ env: { SA_LIMITS: JSON.stringify({ ip: { burst: 5000, perMinute: 5000 } }) } });
});
after(() => d.stop());

const now = () => Math.floor(Date.now() / 1000);
const DESK = "http://desk.test";

async function seat() {
  await d.addAgent("seat");
  const client = await d.client(20_000_000n);
  const q = await d.quote({ product: "seat", client: client.address, brief: "Answer our partner inbox and keep notes on every thread." });
  const res = await d.payer(client)(`${DESK}/v1/quotes/${q.quoteId}/pay`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ signature: await d.sign(client, q) }) });
  const body = (await res.json()) as { task: { id: string } };
  assert.equal(res.status, 202, JSON.stringify(body));
  await until(() => d.store.tasks.get(body.task.id)!.state === "working", "the seat to start");
  return { client, agentId: (q.terms as { agentId: string }).agentId };
}

const nonce = () => randomUUID().replace(/-/g, "");
const open = async (account: PrivateKeyAccount, agentId: string, at = now()) => {
  const n = nonce();
  const res = await d.post(`/v1/seats/${agentId}/sessions`, { at, nonce: n, signature: await account.signMessage({ message: sessionMessage(agentId, DESK, SESSION_HOURS, at, n) }) });
  return { status: res.status, body: (await res.json()) as SeatSession & { error?: string; detail?: string; agentId: string; wallet: string; hours: number } };
};
const get = async (path: string, token: string) => {
  const res = await d.request(path, { headers: { "x-seat-session": token } });
  return { status: res.status, body: (await res.json().catch(() => null)) as { error?: string; detail?: string } | null };
};
const LISTS = (agentId: string) => ["", "/messages", "/contacts", "/schedules", "/usage", "/notes"].map((p) => `/v1/seats/${agentId}${p}`);

test("one signature opens a read session that reads the seat's lists for eight hours, and nothing else", async () => {
  const { client, agentId } = await seat();
  const at = now();
  const opened = await open(client, agentId, at);
  assert.equal(opened.status, 201, JSON.stringify(opened.body));
  assert.deepEqual([opened.body.agentId, opened.body.wallet, opened.body.hours, opened.body.expiresAt], [agentId, client.address, 8, at + 8 * 3600]);
  assert.match(opened.body.token, /^ss_[A-Za-z0-9_-]{43}$/);
  const stored = d.store.db.prepare("select * from seat_sessions").all() as { hash: string }[];
  assert.ok(stored.every((r) => !JSON.stringify(r).includes(opened.body.token)), "the desk keeps only a hash");

  for (const path of LISTS(agentId)) assert.equal((await get(path, opened.body.token)).status, 200, path);
  const note = await get(`/v1/seats/${agentId}/notes/plan`, opened.body.token);
  assert.deepEqual([note.status, note.body?.error], [401, "signature_required"], "a note's text takes a read proof");
  assert.equal((await get(`/v1/seats/${agentId}/notebook`, opened.body.token)).status, 401, "so does the notebook export");
  const act = await d.request(`/v1/seats/${agentId}/messages`, { method: "POST", headers: { "content-type": "application/json", "x-seat-session": opened.body.token }, body: JSON.stringify({ text: "Draft the replies." }) });
  assert.equal(act.status, 400, "an action still needs its own signature");
  const secrets = await d.request(`/v1/seats/${agentId}/secrets/list`, { method: "POST", headers: { "content-type": "application/json", "x-seat-session": opened.body.token }, body: "{}" });
  assert.equal(secrets.status, 400, "secrets are never read on a session");

  await d.travel(8 * 3600);
  assert.deepEqual((await get(`/v1/seats/${agentId}/messages`, opened.body.token)).body?.error, "session_expired");
});

test("a session lasts eight hours from the signature, however late it is sent", async () => {
  const { client, agentId } = await seat();
  const signed = now() - 300;
  const opened = await open(client, agentId, signed);
  assert.equal(opened.status, 201, JSON.stringify(opened.body));
  assert.equal(opened.body.expiresAt, signed + 8 * 3600);
});

test("opening a session is refused to anyone but the holder, outside the time window and twice on one signature", async () => {
  const { client, agentId } = await seat();
  const stranger = privateKeyToAccount(generatePrivateKey());
  assert.deepEqual([(await open(stranger, agentId)).status, (await open(stranger, agentId)).body.error], [401, "bad_signature"]);
  assert.deepEqual((await open(client, agentId, now() - 700)).body.error, "stale");
  const at = now();
  const n = nonce();
  const signature = await client.signMessage({ message: sessionMessage(agentId, DESK, SESSION_HOURS, at, n) });
  assert.equal((await d.post(`/v1/seats/${agentId}/sessions`, { at, nonce: n, signature })).status, 201);
  assert.equal((await d.post(`/v1/seats/${agentId}/sessions`, { at, nonce: n, signature })).status, 409, "replayed");
  const elsewhere = await client.signMessage({ message: sessionMessage(agentId, "https://other.desk.test", SESSION_HOURS, at, n) });
  assert.equal((await d.post(`/v1/seats/${agentId}/sessions`, { at, nonce: n, signature: elsewhere })).status, 401, "a session signed for another desk");
  assert.equal((await d.post(`/v1/seats/${agentId}/sessions`, { at, signature })).status, 400, "no nonce");
  assert.equal((await d.post("/v1/seats/999999/sessions", { at, nonce: n, signature })).status, 404);
});

test("a session ends when the client ends it, when every session is ended, and when the seat changes hands", async () => {
  const { client, agentId } = await seat();
  const other = await seat();
  const a = (await open(client, agentId)).body.token;
  assert.deepEqual((await get(`/v1/seats/${other.agentId}/messages`, a)).body?.error, "session_unknown", "a session reads only its own seat");

  const ended = await d.request(`/v1/seats/${agentId}/sessions/end`, { method: "POST", headers: { "x-seat-session": a } });
  assert.deepEqual(await ended.json(), { ended: true });
  assert.deepEqual((await get(`/v1/seats/${agentId}/messages`, a)).body?.error, "session_ended");
  assert.deepEqual(await (await d.request(`/v1/seats/${agentId}/sessions/end`, { method: "POST", headers: { "x-seat-session": a } })).json(), { ended: false });

  const b = (await open(client, agentId, now() + 1)).body.token;
  const c = (await open(client, agentId, now() + 2)).body.token;
  const at = now();
  const all = await d.post(`/v1/seats/${agentId}/sessions/end-all`, { at, signature: await client.signMessage({ message: seatMessage(agentId, d.config.publicUrl, at, hashJson({ action: "sessions.end" })) }) });
  assert.deepEqual(await all.json(), { ended: 2 });
  for (const t of [b, c]) assert.deepEqual((await get(`/v1/seats/${agentId}/messages`, t)).body?.error, "session_ended");

  const kept = (await open(client, agentId, now() + 3)).body.token;
  const h = d.store.seats.live(agentId)!;
  d.store.seats.set(h.id, { state: "released", released_at: now() });
  d.store.seats.add({ id: randomUUID(), agent_id: agentId, client: other.client.address, opened_at: now(), ends_at: now() + 30 * 86_400, billed_through: now() });
  const handed = await get(`/v1/seats/${agentId}/messages`, kept);
  assert.deepEqual([handed.status, handed.body?.error], [401, "session_ended"], "the next holder's seat is never read on it");
});

test("a session token travels only in its header: never read from an address, never written to a log line", async () => {
  const { client, agentId } = await seat();
  const { token } = (await open(client, agentId)).body;
  const before = d.lines.length;
  assert.equal((await get(`/v1/seats/${agentId}/messages`, token)).status, 200);
  assert.equal((await get(`/v1/seats/${agentId}/notebook`, token)).status, 401);
  assert.equal((await get(`/v1/seats/999999/messages`, token)).status, 404);
  const query = await d.request(`/v1/seats/${agentId}/contacts?session=${token}&x-seat-session=${token}`);
  assert.deepEqual([query.status, ((await query.json()) as { error: string }).error], [401, "signature_required"], "a token in the address is not read");
  await d.request(`/v1/seats/${agentId}/sessions/end`, { method: "POST", headers: { "x-seat-session": token } });
  const logged = d.lines.slice(before);
  assert.ok(logged.length >= 4, "the requests were logged");
  assert.equal(logged.filter((l) => l.includes(token) || l.includes(token.slice(3, 20))).length, 0, "no line carries the token");
});

test("at most ten sessions stay open on a holding; the eleventh ends the oldest", async () => {
  const { client, agentId } = await seat();
  const tokens: string[] = [];
  for (let i = 0; i < 11; i++) tokens.push((await open(client, agentId, now() + i)).body.token);
  assert.deepEqual((await get(`/v1/seats/${agentId}/messages`, tokens[0]!)).body?.error, "session_ended");
  assert.equal((await get(`/v1/seats/${agentId}/messages`, tokens[1]!)).status, 200);
});

test("the library reads a seat's lists on one signature, opens a new session when one ends, and signs a proof for a note's text", async () => {
  const { client, agentId } = await seat();
  const signed: string[] = [];
  const wallet = { ...client, signMessage: async (args: { message: string }) => (signed.push(args.message), client.signMessage(args)) } as unknown as PrivateKeyAccount;
  const kept = new Map<string, SeatSession>();
  const reader = createClient({ desk: DESK, chainId: 31337, rpc: d.w.url, wallet, fetch: d.fetcher(), maxWait: 1, seatSessions: { get: (k) => kept.get(k) ?? null, set: (k, v) => (v ? kept.set(k, v) : kept.delete(k), undefined) } });
  await reader.seat.status(agentId);
  await reader.seat.results(agentId);
  await reader.seat.contacts.list(agentId);
  await reader.seat.schedules.list(agentId);
  await reader.seat.usage(agentId);
  await reader.seat.notes.list(agentId);
  assert.equal(signed.length, 1, "six reads, one signature");
  assert.match(signed[0]!, new RegExp(`^Shipped Agents\\nRead seat ${agentId} for 8 hours\\nDesk http://desk\\.test\\nAt \\d+\\nNonce [0-9a-f]{32}$`));

  await reader.seat.notes.export(agentId);
  assert.match(signed[1]!, new RegExp(`^Shipped Agents\\nRead seat ${agentId}\\nDesk http://desk\\.test\\nAt \\d+$`), "the export signs a proof of its own");

  await reader.seat.sessions.end(agentId);
  await reader.seat.results(agentId);
  assert.equal(signed.length, 3, "a new session after the client ended the last one");
  const [token] = [...kept.values()].map((s) => s.token);
  const at = now();
  await d.post(`/v1/seats/${agentId}/sessions/end-all`, { at, signature: await client.signMessage({ message: seatMessage(agentId, d.config.publicUrl, at, hashJson({ action: "sessions.end" })) }) });
  await reader.seat.results(agentId);
  assert.equal(signed.length, 4, "a session ended elsewhere is opened again, once");
  assert.notEqual([...kept.values()][0]!.token, token);
  assert.equal((await d.request(`/v1/seats/${agentId}/messages`, { headers: await signSeatRead(client, agentId, d.config.publicUrl) })).status, 200, "a read proof still works without a session");
});
