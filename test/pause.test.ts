import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PrivateKeyAccount } from "viem";
import { hashJson } from "@shippedcalls/sdk";
import { opsMain } from "../src/operator.ts";
import { openPause, PAUSED_DETAIL } from "../src/pause.ts";
import { messageHash, seatMessage } from "../src/seats.ts";
import { openStore } from "../src/store.ts";
import { deskWorld, until, type DeskWorld } from "./desk-world.ts";

let d: DeskWorld;
before(async () => {
  d = await deskWorld({ env: { SA_SEAT_MODEL_CAP: "2", SA_SEAT_SPEND_CAP: "2" } });
});
after(() => d.stop());

// The reason's marker has letters past f, so no address or hash a desk shows can hold it by chance.
const MARKER = "quokka";
const REASON = `Model provider incident ${MARKER}: hold new work`;
const now = () => Math.floor(Date.now() / 1000);
const brief = "Answer our partner inbox and keep notes on every thread.";
const job = (client: string, reviewer: string) => ({ product: "job", client, title: "Market scan", brief: "Find the five largest x402 sellers on Base and list them with sources.", amount: "10", deadline: now() + 2 * 3600, reviewer });
const run = (client: string) => ({ product: "run", client, docsUrl: "https://docs.example.com/start", brief: "Sign up from the docs and make one paid call." });
const pay = (account: PrivateKeyAccount, path: string, body?: unknown) => d.payer(account)(`http://desk.test${path}`, { method: "POST", headers: { "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
const act = async (account: PrivateKeyAccount, agentId: string, contentHash: string) => {
  const at = now();
  return { at, signature: await account.signMessage({ message: seatMessage(agentId, d.config.publicUrl, at, contentHash) }) };
};
/** An operator request, signed as `ops` signs it. */
const ops = async (method: "GET" | "POST", path: string, body?: unknown) => {
  const text = body === undefined ? "" : JSON.stringify(body);
  return d.request(path, { method, headers: { ...(await d.opsHeaders(method, path, text)), ...(text ? { "content-type": "application/json" } : {}) }, body: text || undefined });
};
const fresh = () => {
  d.store.db.prepare("delete from rate_buckets").run();
};

async function refused(res: Response, what: string) {
  const text = await res.text();
  assert.equal(res.status, 503, `${what}: ${text}`);
  assert.deepEqual(JSON.parse(text).error, "paused", what);
  assert.equal(JSON.parse(text).detail, PAUSED_DETAIL, what);
  assert.equal(res.headers.get("retry-after"), "900", `${what}: a retry hint`);
  assert.ok(!text.toLowerCase().includes(MARKER), `${what}: the operator's reason is never shown to a client`);
}

test("while paused the desk takes no new quote, accept or paid hire, and the holder of a seat keeps its messages, top-ups and renewal", async () => {
  // Hired before the pause: a seat, a job quote and a run quote.
  await d.addAgent("pool");
  await d.addAgent("seat");
  const holder = await d.client(20_000_000n);
  const seatQuote = await d.quote({ product: "seat", client: holder.address, brief });
  const bought = await pay(holder, `/v1/quotes/${seatQuote.quoteId}/pay`, { signature: await d.sign(holder, seatQuote) });
  const seatTask = ((await bought.json()) as { task: { id: string } }).task.id;
  await until(() => d.store.tasks.get(seatTask)!.state === "working", "the seat to start");
  const seatId = (seatQuote.terms as { agentId: string }).agentId;
  const buyer = await d.client(20_000_000n);
  const reviewer = await d.client();
  const jobQuote = await d.quote(job(buyer.address, reviewer.address));
  const runQuote = await d.quote(run(buyer.address));

  const paused = await ops("POST", "/v1/ops/pause", { reason: REASON });
  assert.equal(paused.status, 200, await paused.clone().text());
  fresh();

  for (const [what, body] of [["a job", job(buyer.address, reviewer.address)], ["a run", run(buyer.address)], ["a seat", { product: "seat", client: buyer.address, brief }]] as const) {
    await refused(await d.post("/v1/quotes", body), `a quote for ${what}`);
  }
  await refused(await d.post(`/v1/quotes/${jobQuote.quoteId}/accept`, { signature: await d.sign(buyer, jobQuote) }), "a job quote made before the pause");
  assert.equal(d.store.tasks.forQuote(jobQuote.quoteId), undefined, "nothing recorded");
  assert.equal(d.store.quotes.get(jobQuote.quoteId)!.status, "open");
  const before = await d.balance(buyer.address);
  await refused(await pay(buyer, `/v1/quotes/${runQuote.quoteId}/pay`, { signature: await d.sign(buyer, runQuote) }), "a run quote made before the pause");
  assert.equal(await d.balance(buyer.address), before, "nothing charged");
  assert.equal(d.store.tasks.forQuote(runQuote.quoteId), undefined);

  // The seat's holder: a message, a top-up and a renewal go through.
  const text = "Draft a reply to the newest thread.";
  const message = await d.post(`/v1/seats/${seatId}/messages`, { text, ...(await act(holder, seatId, messageHash(text))) });
  assert.equal(message.status, 202, await message.clone().text());
  const order = await d.post(`/v1/seats/${seatId}/topups`, { model: "1000000", spend: "0", ...(await act(holder, seatId, hashJson({ action: "usage.topup", model: "1000000", spend: "0" }))) });
  assert.equal(order.status, 201, await order.clone().text());
  const { topup } = (await order.json()) as { topup: { id: string } };
  assert.equal((await pay(holder, `/v1/seats/${seatId}/topups/${topup.id}/pay`)).status, 202, "a top-up of a seat already held");
  const ends = d.store.seats.live(seatId)!.ends_at;
  await d.travel(ends - now() + 3_600);
  await d.holdings.tick();
  assert.equal(d.store.seats.live(seatId)!.state, "grace");
  fresh();
  const renewal = await d.quote({ product: "seat", client: holder.address, brief, agentId: seatId });
  const renewed = await pay(holder, `/v1/quotes/${renewal.quoteId}/pay`, { signature: await d.sign(holder, renewal) });
  assert.equal(renewed.status, 202, `the holder renews its seat: ${await renewed.clone().text()}`);

  // Resumed, a quote is taken again.
  assert.equal((await ops("POST", "/v1/ops/resume", {})).status, 200);
  fresh();
  assert.equal((await d.post("/v1/quotes", run(buyer.address))).status, 201);
});

test("the pause shows in /v1/config for anyone, and with its reason only to operators: status and alert", async () => {
  fresh();
  assert.equal(((await (await d.request("/v1/config")).json()) as { paused: boolean }).paused, false);
  const set = await ops("POST", "/v1/ops/pause", { reason: REASON });
  const { paused } = (await set.json()) as { paused: { since: number; reason: string } };
  assert.equal(paused.reason, REASON);
  const config = await (await d.request("/v1/config")).text();
  assert.equal((JSON.parse(config) as { paused: boolean }).paused, true);
  assert.ok(!config.toLowerCase().includes(MARKER), "the public config says paused, never why");

  const status = (await (await ops("GET", "/v1/ops/status")).json()) as Record<string, unknown>;
  assert.equal(Object.keys(status)[0], "paused", "the status says it first");
  assert.deepEqual([status.paused, status.takesNewWork], [paused, false]);
  await d.alerts.pass();
  const alert = d.alerts.list().alerts.find((a) => a.kind === "paused");
  assert.ok(alert && alert.since === paused.since && alert.detail.includes(REASON), "an alert while it lasts");

  // Paused again with a new reason, it keeps the time it began.
  const again = (await (await ops("POST", "/v1/ops/pause", { reason: `Still holding: incident ${MARKER}` })).json()) as { paused: { since: number } };
  assert.equal(again.paused.since, paused.since);

  const resumed = (await (await ops("POST", "/v1/ops/resume", {})).json()) as { paused: null; resumed: { since: number } };
  assert.deepEqual([resumed.paused, resumed.resumed.since], [null, paused.since]);
  await d.alerts.pass();
  assert.equal(d.alerts.list().alerts.some((a) => a.kind === "paused"), false, "and cleared once lifted");
  assert.equal((await ops("POST", "/v1/ops/pause", {})).status, 400, "a pause needs a reason for the log");
});

test("a pause is kept in the store, so a desk that restarts while paused is still paused", () => {
  const dir = mkdtempSync(join(tmpdir(), "sa-pause-"));
  try {
    const first = openStore(dir);
    const pause = openPause(first.db, () => 1_800_000_000);
    pause.pause(REASON);
    first.close();
    const second = openStore(dir);
    assert.deepEqual(openPause(second.db).state(), { reason: REASON, since: 1_800_000_000 });
    assert.throws(() => openPause(second.db).refuse(), (e: unknown) => (e as { code?: string; status?: number }).code === "paused" && (e as { status: number }).status === 503);
    openPause(second.db).resume();
    assert.equal(openPause(second.db).state(), null);
    second.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("ops status prints whether the desk takes new work first, and ops pause and resume set it", async () => {
  const lines: string[] = [];
  const env = { SA_OPERATOR_KEY: d.operatorKey, SHIPPED_AGENTS_URL: "http://desk.test" };
  const fetcher = ((input: string | URL | Request, init?: RequestInit) => d.fetcher()(input, init)) as typeof fetch;
  fresh();
  assert.equal(await opsMain(["pause", "Upgrading", "the", "model", "key"], { env, fetcher, out: (t) => lines.push(t), err: (t) => lines.push(t) }), 0, lines.join("\n"));
  assert.match(lines[0]!, /^PAUSED since \d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ: Upgrading the model key\. No new quote, accept or paid hire is taken; work already accepted goes on\. ops resume lifts it\.$/);
  lines.length = 0;
  assert.equal(await opsMain(["status"], { env, fetcher, out: (t) => lines.push(t), err: (t) => lines.push(t) }), 0, lines.join("\n"));
  assert.match(lines[0]!, /^PAUSED since /, "the first line says it");
  lines.length = 0;
  assert.equal(await opsMain(["resume"], { env, fetcher, out: (t) => lines.push(t), err: (t) => lines.push(t) }), 0, lines.join("\n"));
  assert.equal(lines[0], "Taking new work.");
});
