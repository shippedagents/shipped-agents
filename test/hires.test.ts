import { after, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Hono } from "hono";
import { generatePrivateKey, privateKeyToAccount, type PrivateKeyAccount } from "viem/accounts";
import { DeskError } from "../src/errors.ts";
import { HIRES_WINDOW, mountHires, type Hires } from "../src/hires.ts";
import { hiresMessage } from "../src/signing.ts";
import { openStore, type Product } from "../src/store.ts";

const DESK = "http://desk.test";
const NOW = 1_800_000_000;
const dirs: string[] = [];
after(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));

function desk() {
  const dir = mkdtempSync(join(tmpdir(), "sa-hires-"));
  dirs.push(dir);
  const store = openStore(dir);
  let clock = NOW;
  const app = new Hono();
  app.onError((error, c) => (error instanceof DeskError ? c.json({ error: error.code, detail: error.message }, error.status as 400) : c.json({ error: "internal", detail: String(error) }, 500)));
  // A plain wallet's signature is checked without the chain: the chain is never asked.
  const reads = { getCode: async () => undefined, verifyMessage: async () => false } as never;
  mountHires(app, { store, db: store.db, reads, publicUrl: DESK, now: () => clock });
  let n = 0;
  const hire = (client: string, product: Product, extra: { parent?: string; state?: string; at?: number; title?: string } = {}) => {
    const quoteId = randomUUID();
    const id = randomUUID();
    n++;
    store.quotes.add({ id: quoteId, product, agent_id: "7", client, caller: null, terms: JSON.stringify({ title: extra.title ?? `${product} ${n}` }), terms_hash: `0x${String(n).padStart(64, "0")}`, message: "{}", price: "1", expires_at: NOW + 3600 });
    store.tasks.add({ id, product, quote_id: quoteId, engagement_id: null, agent_id: "7", client, job_id: null, payment_key: null, signature: null, parent: extra.parent ?? null, brief: null, state: (extra.state ?? "working") as never });
    store.db.prepare("update tasks set created_at = ?, updated_at = ? where id = ?").run(extra.at ?? NOW - n, extra.at ?? NOW - n, id);
    return id;
  };
  const headers = async (account: PrivateKeyAccount, { at = clock, wallet = account.address, desk: name = DESK, nonce = randomUUID().replace(/-/g, "") }: { at?: number; wallet?: string; desk?: string; nonce?: string } = {}) => ({ "x-wallet": wallet, "x-wallet-at": String(at), "x-wallet-nonce": nonce, "x-wallet-signature": await account.signMessage({ message: hiresMessage(wallet, name, at, nonce) }) });
  const list = async (h: Record<string, string>, query = "") => {
    const res = await app.request(`/v1/hires${query}`, { headers: h });
    return { status: res.status, body: (await res.json()) as Hires & { error?: string; detail?: string }, cache: res.headers.get("cache-control") };
  };
  return { store, hire, headers, list, later: (s: number) => (clock += s) };
}

const wallet = () => privateKeyToAccount(generatePrivateKey());

test("a wallet with nothing on the desk gets empty lists, not an error", async () => {
  const d = desk();
  const me = wallet();
  const { status, body, cache } = await d.list(await d.headers(me));
  assert.equal(status, 200);
  assert.deepEqual(body, { wallet: me.address, hires: [], seats: [], next: null });
  assert.equal(cache, "private, no-store");
});

test("the list holds the wallet's jobs, runs, seat months and seats, newest first, with links, and nobody else's", async () => {
  const d = desk();
  const me = wallet();
  const other = wallet();
  const job = d.hire(me.address, "job", { at: NOW - 300, title: "Market scan", state: "awaiting_funds" });
  const run = d.hire(me.address, "run", { at: NOW - 200, title: "Commissioned run of docs.example.com", state: "delivered" });
  const month = d.hire(me.address, "seat", { at: NOW - 100, title: "Monthly seat" });
  d.hire(me.address, "seat", { parent: month, at: NOW - 50 });
  d.hire(other.address, "job", { at: NOW - 10 });
  d.store.seats.add({ id: randomUUID(), agent_id: "12", client: me.address, opened_at: NOW - 100, ends_at: NOW + 30 * 86_400, billed_through: NOW - 100 });
  const holding = d.store.db.prepare("select id from seat_holdings where agent_id = '12'").get() as { id: string };
  d.store.seats.addPeriod({ task_id: month, holding_id: holding.id, agent_id: "12", start_at: NOW - 100, end_at: NOW + 30 * 86_400, fee: "3000000", usage: "0" });

  const { body } = await d.list(await d.headers(me));
  assert.deepEqual(body.hires.map((h) => [h.taskId, h.product, h.title, h.state]), [[month, "seat", "Monthly seat", "working"], [run, "run", "Commissioned run of docs.example.com", "delivered"], [job, "job", "Market scan", "awaiting_funds"]], "a seat's messages are on the seat, not here");
  assert.deepEqual(body.hires[2]!.links, { api: `${DESK}/v1/tasks/${job}`, page: `${DESK}/tasks/${job}` });
  assert.deepEqual(body.seats, [{ agentId: "12", state: "active", openedAt: NOW - 100, endsAt: NOW + 30 * 86_400, graceUntil: null, releasedAt: null, months: [{ taskId: month, startAt: NOW - 100, endAt: NOW + 30 * 86_400, endedAt: null }], links: { api: `${DESK}/v1/seats/12`, page: `${DESK}/seats/12` } }]);

  const theirs = await d.list(await d.headers(other));
  assert.deepEqual([theirs.body.hires.length, theirs.body.seats.length], [1, 0], "another wallet sees only its own");
});

test("a long list comes in pages of 100, and the seats come with the first", async () => {
  const d = desk();
  const me = wallet();
  for (let i = 0; i < 105; i++) d.hire(me.address, "run", { at: NOW - 1_000 + (i % 7) });
  d.store.seats.add({ id: randomUUID(), agent_id: "12", client: me.address, opened_at: NOW - 100, ends_at: NOW, billed_through: NOW });
  const first = await d.list(await d.headers(me));
  assert.equal(first.body.hires.length, 100);
  assert.equal(first.body.seats.length, 1);
  assert.match(first.body.next!, /^\d+\.[0-9a-f-]{36}$/);
  d.later(1);
  const second = await d.list(await d.headers(me), `?before=${first.body.next}`);
  assert.deepEqual([second.body.hires.length, second.body.seats.length, second.body.next], [5, 0, null]);
  const ids = new Set([...first.body.hires, ...second.body.hires].map((h) => h.taskId));
  assert.equal(ids.size, 105, "every hire once, none twice");
});

test("each refusal says what to sign, and a nonce is taken once and only within two minutes", async () => {
  const d = desk();
  const me = wallet();
  const someone = wallet();
  const refused = async (h: Record<string, string>, query = "") => {
    const { status, body } = await d.list(h, query);
    return [status, body.error];
  };
  assert.deepEqual(await refused({}), [401, "signature_required"]);
  assert.match((await d.list({})).body.detail!, /^Only the wallet itself can list its hires\. Sign the five lines "Shipped Agents", "Read the hires of <wallet>", "Desk http:\/\/desk\.test", "At <unix seconds>" and "Nonce /);
  const { "x-wallet-nonce": _, ...noNonce } = await d.headers(me);
  assert.deepEqual(await refused(noNonce), [401, "signature_required"], "a list signed without a nonce");
  assert.deepEqual(await refused({ "x-wallet": "0x12", "x-wallet-at": String(NOW), "x-wallet-signature": "0x00" }), [400, "bad_proof"]);
  assert.deepEqual(await refused(await d.headers(me, { at: NOW - HIRES_WINDOW - 1 })), [401, "stale"]);
  assert.deepEqual(await refused(await d.headers(me, { at: NOW + HIRES_WINDOW + 1 })), [401, "stale"]);
  assert.deepEqual(await refused(await d.headers(someone, { wallet: me.address })), [401, "bad_signature"], "another wallet's signature");
  assert.deepEqual(await refused(await d.headers(me, { desk: "https://other.desk.test" })), [401, "bad_signature"], "signed for another desk");
  assert.deepEqual(await refused(await d.headers(me), "?before=nope"), [400, "bad_request"]);
  const once = await d.headers(me, { at: NOW - 30 });
  assert.equal((await d.list(once)).status, 200);
  assert.deepEqual(await refused(once), [401, "replayed"], "the same signature again");
  assert.deepEqual(await refused(await d.headers(me, { nonce: once["x-wallet-nonce"] })), [401, "replayed"], "the same nonce in a new signature");
  assert.equal((await d.list(await d.headers(me, { at: NOW - 30 }))).status, 200, "a new nonce in the same second is a new list");
  d.later(HIRES_WINDOW * 3);
  assert.equal((await d.list(await d.headers(me))).status, 200, "old signatures are forgotten as they age out");
});
