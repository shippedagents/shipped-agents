import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { getAddress, type Address, type Hex, type PrivateKeyAccount } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { hashJson } from "@shippedcalls/sdk";
import { signSeatRead } from "../src/access.ts";
import { USDG } from "../src/chain.ts";
import { PolicyError } from "../src/policy.ts";
import { LIVE, type HoldingRow, type PeriodRow } from "../src/store.ts";
import { submitHash, type ProductInput } from "../src/catalog.ts";
import { contactsSchema, messageSchema, messagesSchema, schedulesSchema, seatViewSchema, sentSchema, statementSchema, termsSchema, wipeSchema } from "../src/hiring.ts";
import { lowerCapsHash, messageHash, nextDue, notebookMarkdown, seatMessage } from "../src/seats.ts";
import { seatUsage } from "../src/usage.ts";
import { RENEWAL_CAPS } from "../src/desk.ts";
import { toBundle, type Entry } from "../src/skills/check.ts";
import { catalogMessage } from "../src/skills/signed.ts";
import { deskWipers, openHoldings, type Wiper } from "../src/lifecycle.ts";
import type { Terms } from "../src/quote.ts";
import type { SkillSource } from "../src/worker.ts";
import { filesUnder } from "../src/seal.ts";
import { notebookRoot } from "../src/notes.ts";
import { FIGURE_VERSION } from "../src/figure/version.ts";
import { deskWorld, until, type DeskWorld } from "./desk-world.ts";
import { spellings } from "./spellings.ts";

const DAY = 86_400;
const SEAT = 3_000_000n;
let d: DeskWorld;
let failing = 0;
const flaky: Wiper = {
  name: "flaky",
  wipe: () => {
    if (failing > 0) {
      failing--;
      throw new Error("disk busy");
    }
  },
  left: () => [],
};

let fundsAsked = 0;
before(async () => {
  d = await deskWorld({ env: { SA_SEAT_RELEASE_EVERY: "3600", SA_SEAT_MODEL_CAP: "2", SA_SEAT_SPEND_CAP: "2", SA_EMAIL_DOMAIN: "mail.agents.test" }, wipers: [flaky], needsFunds: () => void fundsAsked++ });
});
after(() => d.stop());

const now = () => Math.floor(Date.now() / 1000);
const brief = "Answer our partner inbox and keep notes on every thread.";
const act = async (account: PrivateKeyAccount, agentId: string, contentHash: string) => {
  const at = now();
  return { at, signature: await account.signMessage({ message: seatMessage(agentId, d.config.publicUrl, at, contentHash) }) };
};
/** Passes of the seats loop and the till's loop, as the desk runs them, until `check` holds. */
const settled = (check: () => boolean, what: string) =>
  until(async () => {
    await d.holdings.tick();
    await d.till.push();
    return check();
  }, what);
const read = async (account: PrivateKeyAccount, agentId: string, path: string) => d.request(path, { headers: await signSeatRead(account, agentId, d.config.publicUrl) });
const send = async (account: PrivateKeyAccount, agentId: string, text: string) => d.post(`/v1/seats/${agentId}/messages`, { text, ...(await act(account, agentId, messageHash(text))) });
const pay = (account: PrivateKeyAccount, path: string, body?: unknown) => d.payer(account)(`http://desk.test${path}`, { method: "POST", headers: { "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });

async function buy(account?: PrivateKeyAccount, extra: Record<string, unknown> = {}) {
  await d.addAgent("seat");
  const client = account ?? (await d.client(20_000_000n));
  const q = await d.quote({ product: "seat", client: client.address, brief, ...extra });
  const res = await pay(client, `/v1/quotes/${q.quoteId}/pay`, { signature: await d.sign(client, q) });
  const body = (await res.json()) as { task: { id: string } };
  assert.equal(res.status, 202, JSON.stringify(body));
  await until(() => d.store.tasks.get(body.task.id)!.state === "working", "the seat to start");
  const agentId = (q.terms as { agentId: string }).agentId;
  return { client, agentId, taskId: body.task.id, holding: () => d.store.seats.live(agentId)! };
}

async function renew(client: PrivateKeyAccount, agentId: string) {
  const q = await d.quote({ product: "seat", client: client.address, brief, agentId });
  const res = await pay(client, `/v1/quotes/${q.quoteId}/pay`, { signature: await d.sign(client, q) });
  const body = (await res.json()) as { task: { id: string } };
  assert.equal(res.status, 202, JSON.stringify(body));
  await until(() => d.store.tasks.get(body.task.id)!.state === "working", "the renewal to open");
  return { q, taskId: body.task.id };
}

/** What a run of the seat starting now may pay from now, as its gate grants it, given back at once. */
const room = (usage: ReturnType<typeof seatUsage>, h: HoldingRow, period: PeriodRow) => {
  const gate = usage.begin(h, period, randomUUID(), { started: true });
  if (!("spend" in gate)) throw new Error(`the gate did not grant: ${JSON.stringify(gate)}`);
  const left = gate.spend();
  gate.release();
  return left;
};

let turn = 0;
/** Model cost for the seat agent, recorded as the worker does for one turn of a message. */
const spendModel = (agentId: string, taskId: string, usdg: number) =>
  d.runUsage.record(taskId, agentId, ++turn, { model: "claude-opus-5-5", input: 1000, output: 100, cacheRead: 0, write5m: 0, write1h: 0, webSearches: 0, webFetches: 0, costNanos: Math.round(usdg * 1e9) });
const finish = (taskId: string, summary = "Done.") => d.store.tasks.update(taskId, { state: "delivered", deliverable: JSON.stringify({ summary, body: "# Result", stuck: [], payments: [] }), report: "{}" });

test("a seat's month opens a holding, keeps the fee in the till, and moves it to revenue as the month is used", async () => {
  const { client, agentId, taskId, holding } = await buy();
  const h = holding();
  assert.equal(h.state, "active");
  assert.equal(d.store.agents.get(agentId)!.status, "active");
  const period = d.store.seats.periods(h.id)[0]!;
  const engagement = await d.w.reader.engagement(BigInt(d.store.tasks.get(taskId)!.engagement_id!));
  assert.equal(period.start_at, Number(engagement.start));
  assert.equal(period.end_at, Number(engagement.end));
  assert.equal(d.till.forTask(taskId)[0]!.state, "held");

  const view = seatViewSchema.parse(await (await read(client, agentId, `/v1/seats/${agentId}`)).json());
  assert.equal(view.state, "active");
  assert.equal(view.inbox, null, "no inbox while this desk has no mail provider");
  assert.equal((await d.request(`/v1/seats/${agentId}`)).status, 401, "a seat is read only by its holder");
  const stranger = privateKeyToAccount(generatePrivateKey());
  assert.equal((await read(stranger, agentId, `/v1/seats/${agentId}`)).status, 403);

  const revenue = await d.balance(d.revenue);
  await d.travel(2 * 3_600 + 60);
  await d.holdings.tick();
  const length = BigInt(period.end_at - period.start_at);
  const earned = (SEAT * 7_200n) / length;
  await settled(() => d.till.forTask(taskId)[0]!.released === earned.toString(), "the first part to move");
  assert.equal((await d.balance(d.revenue)) - revenue, earned, "two whole steps of the month, in arrears");
  await d.holdings.tick();
  assert.equal(d.till.moves(d.till.forTask(taskId)[0]!.id).filter((m) => m.state === "done").length, 1, "nothing moves twice for the same step");
});

test("messages go to the month they are sent in, are listed by page and read with their result", async () => {
  const { client, agentId } = await buy();
  const ids: string[] = [];
  for (const text of ["Summarise the partner thread from Monday.", "Draft a reply to the newest partner email.", "List open questions for the call."]) {
    const res = await send(client, agentId, text);
    const sent = sentSchema.parse(await res.json());
    assert.equal(res.status, 202);
    ids.push(sent.taskId);
  }
  const replayBody = { text: "Once", ...(await act(client, agentId, messageHash("Once"))) };
  const once = sentSchema.parse(await (await d.post(`/v1/seats/${agentId}/messages`, replayBody)).json());
  const replayed = await d.post(`/v1/seats/${agentId}/messages`, replayBody);
  assert.equal(replayed.status, 409, "a signed message runs once");
  assert.equal(((await replayed.json()) as { taskId: string }).taskId, once.taskId, "and the answer names its task");
  finish(ids[0]!, "Monday's thread, summarised.");

  const first = messagesSchema.parse(await (await read(client, agentId, `/v1/seats/${agentId}/messages?limit=2`)).json());
  assert.equal(first.messages.length, 2);
  assert.ok(first.next);
  const rest = messagesSchema.parse(await (await read(client, agentId, `/v1/seats/${agentId}/messages?limit=2&before=${first.next}`)).json());
  const all = [...first.messages, ...rest.messages].map((m) => m.id);
  assert.equal(new Set(all).size, all.length, "pages do not overlap");
  assert.equal(all.length, 4, "three messages and the one sent once");
  const one = messageSchema.parse(await (await read(client, agentId, `/v1/seats/${agentId}/messages/${ids[0]}`)).json());
  assert.equal(one.result?.summary, "Monday's thread, summarised.");
  assert.equal(one.source, "client");
  assert.equal((await read(client, agentId, `/v1/seats/${agentId}/messages?before=nonsense`)).status, 400);
});

test("every signed seat action takes effect once, however its signature is spelled", async () => {
  const { client, agentId, holding } = await buy();
  // From an address of its own, so its many requests leave the other tests' rate limit alone.
  const call = (method: string, path: string, body: unknown) => d.request(path, { method, headers: { "content-type": "application/json" }, body: JSON.stringify(body) }, "198.51.100.23");
  const once = async (method: string, path: string, body: Record<string, unknown> & { signature: Hex }, refusals = ["replayed", "bad_signature", "bad_request"]) => {
    const first = await call(method, path, body);
    assert.ok(first.ok, `${path}: ${await first.clone().text()}`);
    for (const signature of spellings(body.signature)) {
      const res = await call(method, path, { ...body, signature });
      const { error } = (await res.json()) as { error: string };
      assert.ok(refusals.includes(error), `${method} ${path} with the signature spelled ${signature}: ${res.status} ${error}`);
    }
  };
  const signed = (action: unknown) => act(client, agentId, hashJson(action));
  const base = `/v1/seats/${agentId}`;

  const owner = privateKeyToAccount(generatePrivateKey());
  const bundle = toBundle(skillFiles("acme-notes", { publisher: owner.address }));
  const product: ProductInput = { id: "acme-notes", name: "Acme Notes", description: "Acme Notes keeps meeting notes that agents can search.", site: "https://acme-notes.example.com", owner: owner.address, payees: [] };
  const at = now();
  const queued = await d.catalog.submit({ product, bundle, at, signature: await owner.signMessage({ message: catalogMessage(product.id, d.config.publicUrl, at, submitHash(product, bundle)) }) });
  d.catalog.approve(queued.id);

  const upload = toBundle(skillFiles("partner-desk"));
  await once("POST", `${base}/skills`, { bundle: upload, ...(await signed(upload)) });
  await once("POST", `${base}/skills/catalog`, { product: "acme-notes", ...(await signed({ action: "skill.select", product: "acme-notes" })) });
  const secret = { action: "secret.put", skill: "partner-desk", name: "PARTNER_API_KEY", value: "sk-live-0123456789" };
  await once("PUT", `${base}/secrets/partner-desk/PARTNER_API_KEY`, { value: secret.value, ...(await signed(secret)) });
  await once("POST", `${base}/secrets/list`, await signed({ action: "secret.list" }));
  await once("POST", `${base}/secrets/partner-desk/PARTNER_API_KEY/delete`, await signed({ action: "secret.delete", skill: "partner-desk", name: "PARTNER_API_KEY" }));
  await once("POST", `${base}/skills/partner-desk/remove`, await signed({ action: "skill.remove", name: "partner-desk" }));

  const schedule = { text: "Every Monday morning, summarise new partner mail.", days: ["mon"], times: ["08:30"], timeZone: "UTC" };
  await once("POST", `${base}/schedules`, { ...schedule, ...(await signed({ action: "schedule.add", ...schedule })) });
  const [added] = schedulesSchema.parse(await (await read(client, agentId, `${base}/schedules`)).json()).schedules;
  assert.ok(added);
  await once("POST", `${base}/schedules/${added.id}/delete`, await signed({ action: "schedule.delete", id: added.id }), ["replayed", "bad_signature", "bad_request", "not_found"]);

  await once("POST", `${base}/topups`, { model: "1000000", spend: "0", ...(await signed({ action: "usage.topup", model: "1000000", spend: "0" })) });
  // Once lowered, the same cap is no longer lower: a repeat is refused before its signature is read.
  await once("POST", `${base}/caps`, { model: "1500000", ...(await act(client, agentId, lowerCapsHash({ model: "1500000" }))) }, ["replayed", "bad_signature", "bad_request", "not_lower"]);
  assert.equal(statementSchema.parse(await (await read(client, agentId, `${base}/usage`)).json()).topups.length, 1, "one top-up order");
  await d.travel(holding().ends_at - now() - 2 * DAY);
  await renew(client, agentId);
  await once("POST", `${base}/renewal/cancel`, await signed({ action: "renewal.cancel" }));
  await once("POST", `${base}/data/delete`, await signed({ action: "data.delete" }));

  const text = "Pay invoice 42 from the partner account.";
  await once("POST", `${base}/messages`, { text, ...(await act(client, agentId, messageHash(text))) });
  assert.equal(d.store.tasks.forAgent(agentId).filter((t) => t.brief === text).length, 1, "the message runs once");
  assert.equal(holding().state, "active");
});

test("a quote is paid for only with its signature in the form the Engagement Registry accepts", async () => {
  await d.addAgent("seat");
  const client = await d.client(20_000_000n);
  const q = await d.quote({ product: "seat", client: client.address, brief });
  const signature = await d.sign(client, q);
  const before = await d.balance(client.address);
  for (const spelled of spellings(signature).filter((s) => s.toLowerCase() !== signature)) {
    const res = await pay(client, `/v1/quotes/${q.quoteId}/pay`, { signature: spelled });
    assert.ok([400, 401].includes(res.status), `paid with the signature spelled ${spelled}: ${res.status}`);
  }
  assert.equal(await d.balance(client.address), before, "nothing was charged");
  const res = await pay(client, `/v1/quotes/${q.quoteId}/pay`, { signature });
  assert.equal(res.status, 202, await res.clone().text());
});

test("usage warns at 80% of the month's allowance, refuses new messages at the cap, and a top-up raises it as credit", async () => {
  const { client, agentId, holding } = await buy();
  const first = sentSchema.parse(await (await send(client, agentId, "Check the partner inbox.")).json());
  spendModel(agentId, first.taskId, 1.7);
  const warned = sentSchema.parse(await (await send(client, agentId, "Check it again.")).json());
  assert.equal(warned.warnings.length, 1);
  assert.match(warned.warnings[0]!, /85% of its model usage allowance/);

  spendModel(agentId, warned.taskId, 0.4);
  const capped = await send(client, agentId, "And once more.");
  assert.equal(capped.status, 409);
  const refusal = (await capped.json()) as { error: string; detail: string };
  assert.equal(refusal.error, "usage_cap");
  assert.match(refusal.detail, /New messages are refused until you top up or the next month starts on \d{4}-\d\d-\d\d\. Top up with POST/);

  const statement = statementSchema.parse(await (await read(client, agentId, `/v1/seats/${agentId}/usage`)).json());
  assert.equal(statement.months[0]!.model.charge, "2100000");
  assert.equal(statement.unbilled.charge, "2100000");
  assert.ok(statement.notices.length >= 2);

  const order = await d.post(`/v1/seats/${agentId}/topups`, { model: "1000000", spend: "0", ...(await act(client, agentId, hashJson({ action: "usage.topup", model: "1000000", spend: "0" }))) });
  assert.equal(order.status, 201);
  const { topup } = (await order.json()) as { topup: { id: string; amount: string; pay: string } };
  assert.equal(topup.amount, "1000000");
  const paid = await pay(client, `/v1/seats/${agentId}/topups/${topup.id}/pay`);
  assert.equal(paid.status, 202, await paid.clone().text());
  await until(() => d.usage.get(topup.id)!.state === "paid", "the top-up to settle");
  assert.equal(d.usage.credit(holding().id), 1_000_000n);
  assert.equal((await send(client, agentId, "And once more.")).status, 202, "the cap rose");
  const again = await pay(client, `/v1/seats/${agentId}/topups/${topup.id}/pay`);
  assert.equal(again.status, 200, "paying a top-up again charges nothing");
  assert.equal((await d.request(`/seats/${agentId}/usage`)).status, 401);
  const proof = await signSeatRead(client, agentId, d.config.publicUrl);
  const page = await d.request(`/seats/${agentId}/usage?wallet=${proof["x-wallet"]}&at=${proof["x-wallet-at"]}&signature=${proof["x-wallet-signature"]}`);
  assert.equal(page.status, 200);
  assert.match(await page.text(), /Usage of seat/);
});

test("the usage statement page carries the policy every record page does, for its own stylesheet", async () => {
  const { client, agentId } = await buy();
  const proof = await signSeatRead(client, agentId, d.config.publicUrl);
  const page = await d.request(`/seats/${agentId}/usage?wallet=${proof["x-wallet"]}&at=${proof["x-wallet-at"]}&signature=${proof["x-wallet-signature"]}`);
  assert.equal(page.status, 200);
  const style = (await page.text()).match(/<style>([\s\S]*?)<\/style>/)![1]!;
  assert.deepEqual(page.headers.get("content-security-policy")?.split("; ").sort(), ["base-uri 'none'", "default-src 'none'", "font-src 'self'", "form-action 'none'", "frame-ancestors 'none'", `style-src 'sha256-${createHash("sha256").update(style).digest("base64")}'`]);
  assert.equal(page.headers.get("x-content-type-options"), "nosniff");
  assert.equal(page.headers.get("x-frame-options"), "DENY");
  assert.equal(page.headers.get("referrer-policy"), "no-referrer");
});

test("a seat's spending allowance is what can still be paid before the charge for it passes the month's cap", async () => {
  const { holding } = await buy();
  const h = holding();
  const period = d.holdings.covering(h, now())!;
  assert.equal(room(d.usage, h, period), 2_000_000n, "nothing spent yet: the whole cap");
  const marked = seatUsage({ store: d.store, books: d.books, runs: d.runUsage, till: d.till, settings: { ...d.config.seats, markupBps: 1_500 } });
  const left = room(marked, h, period);
  assert.ok(marked.charge(left) <= 2_000_000n && marked.charge(left + 1n) > 2_000_000n, String(left));
});

test("a seat with zero spending can run messages and schedules but cannot pay even one USDG unit", async () => {
  const cap = d.config.seats.spendCap;
  d.config.seats.spendCap = 0n;
  try {
    const { client, agentId, holding } = await buy();
    const res = await send(client, agentId, "Read the free API and summarise the results.");
    assert.equal(res.status, 202, await res.clone().text());
    const msg = sentSchema.parse(await res.json());
    assert.deepEqual(msg.warnings, []);
    const gate = d.seats.gate(d.store.tasks.get(msg.taskId)!, false);
    assert.ok("spend" in gate);
    assert.equal(gate.stop(), null);
    assert.equal(gate.spend(), 0n);
    const book = d.books(agentId);
    const wallet = d.store.agents.get(agentId)!.wallet as Address;
    const run = { ...d.policy, allowance: { left: gate.spend(), from: book.entries().length } };
    const payment = { kind: "payment" as const, agentId, scope: `task:${msg.taskId}`, client: client.address, mark: "earned" as const, product: null, skill: null, purpose: "Closes", chainId: 31337, asset: USDG, amount: 1n, to: getAddress("0x8ba1f109551bD432803012645Ac136ddd64DBA72") };
    assert.throws(() => book.authorize(run, wallet, payment), (e: unknown) => e instanceof PolicyError && e.code === "over_seat_allowance");
    gate.release();
    finish(msg.taskId);

    const schedule = { text: "Summarise the free market reports.", days: ["mon"], times: ["09:00"], timeZone: "UTC" };
    const added = await d.post(`/v1/seats/${agentId}/schedules`, { ...schedule, ...(await act(client, agentId, hashJson({ action: "schedule.add", ...schedule }))) });
    assert.equal(added.status, 201);
    d.store.db.prepare("update seat_schedules set next_at = ? where holding_id = ?").run(now(), holding().id);
    d.seats.fire();
    const listed = schedulesSchema.parse(await (await read(client, agentId, `/v1/seats/${agentId}/schedules`)).json());
    const firing = listed.schedules[0]!.recent[0]!;
    assert.equal(firing.outcome, "fired");
    spendModel(agentId, firing.taskId!, 2);
    finish(firing.taskId!);
    assert.equal((await send(client, agentId, "Repeat the report.")).status, 409, "the model cap still applies");
  } finally {
    d.config.seats.spendCap = cap;
  }
});

test("the desk's policy counts USDG as dollars, so a seat run's allowance holds its purchases as a desk's does", async () => {
  const { client, agentId } = await buy();
  const msg = sentSchema.parse(await (await send(client, agentId, "Buy last week's closes.")).json());
  const book = d.books(agentId);
  const wallet = d.store.agents.get(agentId)!.wallet as Address;
  const payment = (amount: bigint) => ({ kind: "payment" as const, agentId, scope: `task:${msg.taskId}`, client: client.address, mark: "earned" as const, product: null, skill: null, purpose: "Closes", chainId: 31337, asset: USDG, amount, to: getAddress("0x8ba1f109551bD432803012645Ac136ddd64DBA72") });
  // A run the worker starts with 1 USDG left of its seat's allowance, as dollars at 18 decimals.
  const run = { ...d.policy, allowance: { left: 10n ** 18n, from: book.entries().length } };
  assert.throws(() => book.authorize(run, wallet, payment(1_500_000n)), (e: unknown) => e instanceof PolicyError && e.code === "over_seat_allowance", "1.5 USDG is over the 1 left");
  book.authorize(run, wallet, payment(600_000n));
  assert.throws(() => book.authorize(run, wallet, payment(600_000n)), (e: unknown) => e instanceof PolicyError && e.code === "over_seat_allowance", "and what it paid counts: 0.4 is left");
});

test("a renewal in the last week joins the month at its end, bills the usage in its terms and itemises it for the holder only", async () => {
  const { client, agentId, taskId, holding } = await buy();
  const early = await d.post("/v1/quotes", { product: "seat", client: client.address, brief, agentId });
  assert.equal(early.status, 409);
  assert.equal(((await early.json()) as { error: string }).error, "renewal_not_open");

  const msg = sentSchema.parse(await (await send(client, agentId, "Work through the partner inbox.")).json());
  spendModel(agentId, msg.taskId, 0.75);
  const bought = d.books(agentId).authorize(d.policy, d.store.agents.get(agentId)!.wallet as Address, { kind: "payment", agentId, scope: `task:${msg.taskId}`, client: client.address, mark: "earned", product: null, skill: null, purpose: "A dataset", chainId: 31337, asset: USDG, amount: 250_000n, to: getAddress("0x8ba1f109551bD432803012645Ac136ddd64DBA72") });
  d.books(agentId).settle(bought.seq, `0x${"ab".repeat(32)}`);
  finish(msg.taskId);

  const end = holding().ends_at;
  await d.travel(end - now() - 6 * DAY);
  const { q, taskId: next } = await renew(client, agentId);
  const terms = termsSchema.parse(q.terms);
  assert.deepEqual(terms.bill, { fee: SEAT.toString(), usage: { due: "1000000" }, total: (SEAT + 1_000_000n).toString() }, "the public terms carry the totals only");
  assert.equal(terms.price.amount, terms.bill!.total);
  assert.equal(terms.renews, d.store.tasks.get(taskId)!.engagement_id);
  const published = await (await d.request(`/v1/terms/${q.termsHash}`)).text();
  assert.doesNotMatch(published, /"model"|"spend"|"credit"|"charge"/, "nothing of the usage itself is published");
  const statement = statementSchema.parse(await (await read(client, agentId, `/v1/seats/${agentId}/usage`)).json());
  const bill = statement.bills.find((b) => b.taskId === next)!.usage!;
  assert.equal(bill.model.cost, "750000");
  assert.deepEqual(bill.spend.map((s) => [s.label, s.amount]), [["earned", "250000"]]);
  assert.equal(bill.due, "1000000");

  const engagement = await d.w.reader.engagement(BigInt(d.store.tasks.get(next)!.engagement_id!));
  assert.equal(Number(engagement.start), end, "the new month starts where the old one ends: no gap, no overlap");
  assert.equal(holding().ends_at, end + 30 * DAY);
  assert.equal(holding().billed_through, bill.to);
  await d.holdings.tick();
  await settled(() => d.till.forTask(next)[0]!.released === "1000000", "the billed usage to move to revenue");

  const twice = await d.post("/v1/quotes", { product: "seat", client: client.address, brief, agentId });
  assert.equal(((await twice.json()) as { error: string }).error, "renewal_not_open", "the next renewal opens a week before the new end");
  await d.travel(end - now() + 60);
  await d.holdings.tick();
  assert.equal(holding().state, "active", "the renewed month carries on");
  assert.equal(d.store.tasks.get(taskId)!.state, "delivered", "the first month ran out and was delivered");
  assert.equal(d.holdings.current(agentId).period.task_id, next);
  await settled(() => d.till.forTask(taskId)[0]!.state === "released", "the first month's fee to move in full");
});

test("the month ends into grace, a late renewal starts when recorded, and the gap stays on the record", async () => {
  const { client, agentId, holding } = await buy();
  const end = holding().ends_at;
  await d.travel(end - now() + 3_600);
  await d.holdings.tick();
  assert.equal(holding().state, "grace");
  assert.equal(d.store.agents.get(agentId)!.status, "reserved", "a seat in grace is not offered");
  const refused = await send(client, agentId, "Are you there?");
  assert.equal(refused.status, 410);
  assert.match(((await refused.json()) as { detail: string }).detail, /^This seat's month ended on \d{4}-\d\d-\d\d, so it takes no new messages\. Your data is kept until \d{4}-\d\d-\d\d\. To continue, ask for a renewal quote/);
  assert.equal(seatViewSchema.parse(await (await read(client, agentId, `/v1/seats/${agentId}`)).json()).state, "grace", "the data is still there to read");

  d.rotating.add(agentId);
  const held = await d.post("/v1/quotes", { product: "seat", client: client.address, brief, agentId });
  assert.deepEqual([held.status, held.headers.get("retry-after"), await held.json()], [503, "300", { error: "no_agent", detail: "This seat's agent is busy for a few minutes. Nothing was signed. Ask for the renewal quote again then." }], "no renewal names a wallet its rotation is moving");
  d.rotating.delete(agentId);

  const { taskId } = await renew(client, agentId);
  const engagement = await d.w.reader.engagement(BigInt(d.store.tasks.get(taskId)!.engagement_id!));
  assert.ok(Number(engagement.start) >= end + 3_600, "it starts when recorded, not back at the old end");
  assert.equal(holding().state, "active");
  assert.equal(d.store.agents.get(agentId)!.status, "active");
  assert.equal((await send(client, agentId, "Back to work.")).status, 202);
});

test("a seat's agent can rotate its wallet only between months, and between months no message, schedule or mail starts work on it", async () => {
  const { client, agentId, taskId, holding } = await buy();
  // A wallet rotation refuses an agent with a task in flight (src/agents.ts `rotate`), and a seat's month is one.
  assert.ok(LIVE.includes(d.store.tasks.get(taskId)!.state), "in its month the seat's task is in flight, so no rotation starts");
  const schedule = { text: "Every day, summarise new partner mail.", days: ["mon", "tue", "wed", "thu", "fri", "sat", "sun"], times: ["08:30"], timeZone: "UTC" };
  assert.equal((await d.post(`/v1/seats/${agentId}/schedules`, { ...schedule, ...(await act(client, agentId, hashJson({ action: "schedule.add", ...schedule }))) })).status, 201);
  await d.travel(holding().ends_at - now() + 3_600);
  await d.holdings.tick();
  assert.equal(holding().state, "grace");
  assert.deepEqual(d.store.tasks.forAgent(agentId).filter((t) => LIVE.includes(t.state)), [], "between months nothing is in flight, so a rotation may run then");
  const tasks = () => d.store.tasks.forAgent(agentId).length;
  const count = tasks();
  assert.equal((await send(client, agentId, "Are you there?")).status, 410, "a message starts nothing");
  d.seats.fire();
  assert.equal(tasks(), count, "a schedule that falls due starts nothing");
  const woken = d.seats.wake({ agentId, client: client.address }, { thread: "thread-1", message: "message-1", from: "partner@example.com" });
  assert.match("refused" in woken ? woken.refused : "", /^This seat's month ended on/, "mail starts nothing");
  assert.equal(tasks(), count);
});

test("after grace the release wipes every part, checks each one, ends the engagements and offers the agent clean", async () => {
  const { client, agentId, holding } = await buy();
  const h = holding();
  d.notes(agentId).write("partners", "Acme prefers mail before noon.");
  const bundle = toBundle(skillFiles("partner-desk"));
  assert.equal((await d.post(`/v1/seats/${agentId}/skills`, { bundle, ...(await act(client, agentId, hashJson(bundle))) })).status, 201);
  const put = await d.request(`/v1/seats/${agentId}/secrets/partner-desk/PARTNER_API_KEY`, { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ value: "sk-live-0123456789", ...(await act(client, agentId, hashJson({ action: "secret.put", skill: "partner-desk", name: "PARTNER_API_KEY", value: "sk-live-0123456789" }))) }) });
  assert.equal(put.status, 201, await put.clone().text());
  const addresses = ["partner@example.com", "ops@acme.example"];
  const off = await d.post(`/v1/seats/${agentId}/contacts`, { addresses, ...(await act(client, agentId, hashJson({ action: "contacts.allow", addresses }))) });
  assert.equal(off.status, 503, "no provider here, so the route says mail is off");
  assert.equal(d.mail.allow({ agentId, client: h.client }, addresses), 2);
  assert.equal(contactsSchema.parse(await (await read(client, agentId, `/v1/seats/${agentId}/contacts`)).json()).contacts.length, 2);
  const schedule = { text: "Every weekday morning, summarise new partner mail.", days: ["mon", "tue", "wed", "thu", "fri"], times: ["08:30"], timeZone: "Europe/Berlin" };
  assert.equal((await d.post(`/v1/seats/${agentId}/schedules`, { ...schedule, ...(await act(client, agentId, hashJson({ action: "schedule.add", ...schedule }))) })).status, 201);
  const msg = sentSchema.parse(await (await send(client, agentId, "Note what Acme wants.")).json());
  mkdirSync(join(d.dataDir, "transcripts"), { recursive: true });
  writeFileSync(join(d.dataDir, "transcripts", `${msg.taskId}.jsonl`), "{}\n");
  d.runs.save(msg.taskId, { version: 1, messages: [{ role: "user", content: "Note what Acme wants." }], started: [], results: {}, turns: 1, input: 10, output: 5, notices: [], finalTurns: 0, startedAt: now() });
  d.runs.deliver(msg.taskId, { summary: "Acme wants mail before noon.", body: "# Acme", stuck: [] });
  finish(msg.taskId);
  const plain = ["Acme prefers mail before noon", "Call the API at partner-desk.example.com", "sk-live-0123456789"];
  const inTheClear = () => filesUnder(d.dataDir).filter((f) => plain.some((text) => readFileSync(f).includes(text)));
  assert.deepEqual(inTheClear(), [], "notes, skills and secrets are sealed at rest");
  assert.ok(filesUnder(join(d.dataDir, "seats", agentId)).every((f) => f.endsWith(".sealed")));

  await d.travel(h.ends_at - now() + 60);
  await d.holdings.tick();
  await d.travel(d.config.seats.grace + 60);
  await d.holdings.tick();
  await d.holdings.tick();
  const done = d.store.seats.get(h.id)!;
  assert.equal(done.state, "released", done.wipe_error ?? "");
  assert.equal(d.store.agents.get(agentId)!.status, "idle", "offered again");

  for (const path of [join(d.dataDir, "notes", `seat-${agentId}`), join(d.dataDir, "seats", agentId), join(d.dataDir, "secrets", agentId), join(d.dataDir, "transcripts", `${msg.taskId}.jsonl`)]) assert.equal(existsSync(path), false, `${path} is gone`);
  const count = (sql: string, ...args: string[]) => (d.store.db.prepare(sql).get(...args) as { n: number }).n;
  assert.deepEqual(d.mail.held({ agentId, client: h.client }), { messages: 0, contacts: 0 });
  assert.equal(count("select count(*) as n from seat_schedules where holding_id = ?", h.id), 0);
  assert.equal(count("select count(*) as n from seat_catalog where agent_id = ?", agentId), 0);
  assert.equal(count("select count(*) as n from tasks where id = ? and (brief is not null or deliverable is not null or report is not null)", msg.taskId), 0);
  assert.equal(count("select count(*) as n from runs where task_id = ?", msg.taskId), 0, "the run's sealed checkpoint and delivery are gone");
  assert.equal(d.runs.load(msg.taskId), null);
  assert.equal(d.runs.delivery(msg.taskId), null);
  assert.deepEqual(inTheClear(), []);
  assert.equal(d.vault.list(agentId).length, 0);
  assert.equal(d.notes(agentId).list().length, 0);
  assert.equal(await d.w.reader.isEngaged(BigInt(agentId), client.address, BigInt(now())), false);
  assert.equal(d.seatSkills.record(agentId).current.filter((s) => s.source !== "built-in").length, 0, "the record shows nothing of the old client's");

  const next = await d.client(20_000_000n);
  for (const row of d.store.agents.idle("seat")) if (row.agent_id !== agentId) d.store.agents.setStatus(row.agent_id, "reserved");
  const q = await d.quote({ product: "seat", client: next.address, brief });
  assert.equal((q.terms as { agentId: string }).agentId, agentId, "the released agent is offered to the next client");
});

test("mail wakes an active seat once per message, as a message under the caps, and never in grace", async () => {
  const { agentId, holding } = await buy();
  const h = holding();
  const wake = { thread: "t-1", message: "m-1", from: "partner@example.com" };
  const first = d.seats.wake({ agentId, client: h.client }, wake);
  assert.ok("taskId" in first);
  const task = d.store.tasks.get(first.taskId)!;
  assert.equal(task.quote_id, "mail:m-1");
  assert.match(task.brief!, /^New mail from partner@example\.com is in thread t-1/);
  assert.equal(task.parent, d.holdings.current(agentId).period.task_id);
  assert.deepEqual(d.seats.wake({ agentId, client: h.client }, wake), first, "the same message wakes it once");
  assert.ok("refused" in d.seats.wake({ agentId, client: "0x0000000000000000000000000000000000000001" }, { ...wake, message: "m-2" }), "mail for an earlier holder wakes nothing");
  await d.travel(h.ends_at - now() + 60);
  await d.holdings.tick();
  const late = d.seats.wake({ agentId, client: h.client }, { ...wake, message: "m-3" });
  assert.ok("refused" in late && /month ended/.test(late.refused));
});

test("a wipe that fails holds the agent back and is retried until it is clean", async () => {
  const { agentId, holding } = await buy();
  const h = holding();
  await d.holdings.end(agentId, { reason: "Test of a failing wipe.", grace: false });
  failing = 2;
  await d.holdings.tick();
  let row = d.store.seats.get(h.id)!;
  assert.equal(row.state, "releasing");
  assert.match(row.wipe_error!, /flaky: the wipe failed: disk busy/);
  assert.equal(d.store.agents.get(agentId)!.status, "reserved", "never offered while a part is not clean");
  await d.holdings.tick();
  assert.equal(d.store.seats.get(h.id)!.wipe_attempts, 1, "a retry waits its turn");
  const retried = await d.post(`/v1/ops/seats/${agentId}/release`, {}, await d.opsHeaders("POST", `/v1/ops/seats/${agentId}/release`, "{}"));
  assert.equal(retried.status, 200);
  row = d.store.seats.get(h.id)!;
  assert.equal(row.state, "releasing");
  assert.equal(row.wipe_attempts, 2);
  await d.travel(400);
  await d.holdings.tick();
  assert.equal(d.store.seats.get(h.id)!.state, "released");
  assert.equal(d.store.agents.get(agentId)!.status, "idle");
});

test("a release cut off before its engagement ended on chain finishes after a restart, and ends it once", async () => {
  const { client, agentId, taskId, holding } = await buy();
  const h = holding();
  d.notes(agentId).write("plan", "Keep this until the release.");
  let calls = 0;
  const restart = (endEngagement: (id: bigint) => Promise<unknown>) =>
    openHoldings({ store: d.store, till: d.till, usage: d.usage, settings: d.config.seats, reads: d.w.reads, reader: d.w.reader, endEngagement, skills: d.seatSkills, wipers: [...deskWipers({ store: d.store, dataDir: d.dataDir, skills: d.seatSkills, vault: d.vault, runs: d.runs, notebook: d.notes }), d.seats.wiper] });
  const down = restart(async () => {
    calls++;
    throw new Error("the process stopped before the transaction was sent");
  });
  await down.end(agentId, { reason: "Testing a crash during release.", grace: false });
  await down.tick();
  assert.equal(d.store.seats.get(h.id)!.state, "releasing");
  assert.match(d.store.seats.get(h.id)!.wipe_error!, /could not be ended on chain/);
  assert.equal(d.notes(agentId).list().length, 0, "the wipe ran and was checked before the chain step");
  assert.ok(await d.w.reader.isEngaged(BigInt(agentId), client.address, BigInt(now())), "still open on chain");
  assert.equal(d.store.agents.get(agentId)!.status, "reserved");

  const up = restart((id) => d.w.deskWrites.endEngagement(id));
  d.store.seats.set(h.id, { wipe_next: 0 });
  await up.tick();
  assert.equal(d.store.seats.get(h.id)!.state, "released");
  assert.equal(await d.w.reader.isEngaged(BigInt(agentId), client.address, BigInt(now() + 1)), false);
  assert.ok(d.store.tasks.get(taskId)!.engagement_ended_at);
  assert.ok(calls >= 2, "the crashed instance tried, and tried again");
  assert.equal(d.store.agents.get(agentId)!.status, "idle");
  await up.tick();
  assert.equal(d.store.seats.get(h.id)!.state, "released", "a second pass changes nothing");
});

test("a renewal quote asked for in the holder's name leaves the holder's own payable, and is stale once that is paid", async () => {
  const { client, agentId, holding } = await buy();
  await d.travel(holding().ends_at - now() - 3 * DAY);
  const own = await d.quote({ product: "seat", client: client.address, brief, agentId });
  const named = await d.quote({ product: "seat", client: client.address, brief, agentId }, "198.51.100.66");
  const res = await pay(client, `/v1/quotes/${own.quoteId}/pay`, { signature: await d.sign(client, own) });
  assert.equal(res.status, 202, "the holder's own renewal quote stays payable");
  const seen: Request[] = [];
  const stale = await d.payer(client, undefined, seen)(`http://desk.test/v1/quotes/${named.quoteId}/pay`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ signature: await d.sign(client, named) }) });
  assert.equal(stale.status, 409, "a second renewal of the same month is refused");
  assert.equal(((await stale.json()) as { error: string }).error, "renewal_stale");
  assert.equal(seen.length, 1, "no payment was asked for");
  const other = await d.client();
  const notHers = await d.post("/v1/quotes", { product: "seat", client: other.address, brief, agentId });
  assert.equal(notHers.status, 404, "only the holder renews");
});

test("an operator ends a seat early: the fee for the time used moves to revenue and the rest goes back, to the second", async () => {
  const { client, agentId, taskId, holding } = await buy();
  const period = d.store.seats.periods(holding().id)[0]!;
  await d.travel(5 * DAY);
  const before = { client: await d.balance(client.address) };
  const path = `/v1/ops/seats/${agentId}/end`;
  const body = JSON.stringify({ reason: "The client asked us to stop.", grace: true });
  const res = await d.request(path, { method: "POST", headers: { "content-type": "application/json", ...(await d.opsHeaders("POST", path, body)) }, body });
  assert.equal(res.status, 200, await res.clone().text());
  const cut = d.store.seats.period(taskId)!;
  const used = BigInt(cut.ended_at! - period.start_at);
  const length = BigInt(period.end_at - period.start_at);
  const released = (SEAT * used) / length;
  await settled(() => d.till.forTask(taskId)[0]!.state === "split", "the split");
  const payment = d.till.forTask(taskId)[0]!;
  assert.equal(payment.released, released.toString());
  assert.equal(payment.refunded, (SEAT - released).toString(), "the payer gets the rest, rounding in its favour");
  assert.equal((await d.balance(client.address)) - before.client, SEAT - released);
  assert.equal(await d.w.reader.isEngaged(BigInt(agentId), client.address, BigInt(now() + 5)), false, "the engagement ended on chain");
  assert.equal(holding().state, "grace");
  assert.equal(d.store.tasks.get(taskId)!.state, "ended");
  const renewal = await d.post("/v1/quotes", { product: "seat", client: client.address, brief, agentId });
  assert.equal(((await renewal.json()) as { error: string }).error, "seat_closed");
  const view = seatViewSchema.parse(await (await read(client, agentId, `/v1/seats/${agentId}`)).json());
  assert.equal(view.endedBy, "operator");
  assert.match(view.next!, /^This seat was ended early and cannot be renewed\. Take what you need from it before \d{4}-\d\d-\d\d, when its data is wiped\.$/);
  const message = await send(client, agentId, "Are you still there?");
  assert.equal(message.status, 410);
  const refused = (await message.json()) as { error: string; detail: string };
  assert.equal(refused.error, "seat_ended");
  assert.match(refused.detail, /^This seat was ended early on \d{4}-\d\d-\d\d and cannot be renewed\. Its data is kept until \d{4}-\d\d-\d\d, then wiped\. To continue, take a new seat\.$/);
});

test("an operator ends or retires a seat already in grace: it takes no renewal and keeps the day its data is wiped", async () => {
  const ops = async (path: string, body: unknown) => {
    const text = JSON.stringify(body);
    return d.request(path, { method: "POST", headers: { "content-type": "application/json", ...(await d.opsHeaders("POST", path, text)) }, body: text });
  };
  const inGrace = async () => {
    const seat = await buy();
    await d.travel(seat.holding().ends_at - now() + 3_600);
    await d.holdings.tick();
    assert.equal(seat.holding().state, "grace");
    return { ...seat, wipedAfter: seat.holding().grace_until };
  };

  const ended = await inGrace();
  const res = await ops(`/v1/ops/seats/${ended.agentId}/end`, { reason: "The client asked us to stop.", grace: true });
  assert.equal(res.status, 200, await res.clone().text());
  assert.equal(ended.holding().state, "grace");
  assert.equal(ended.holding().ended_by, "operator");
  assert.equal(ended.holding().grace_until, ended.wipedAfter, "ending it does not move the day its data is wiped");
  const renewal = await d.post("/v1/quotes", { product: "seat", client: ended.client.address, brief, agentId: ended.agentId });
  assert.equal(((await renewal.json()) as { error: string }).error, "seat_closed");
  assert.match(seatViewSchema.parse(await (await read(ended.client, ended.agentId, `/v1/seats/${ended.agentId}`)).json()).next!, /^This seat was ended early and cannot be renewed\./);
  const wipe = await ops(`/v1/ops/seats/${ended.agentId}/end`, { reason: "The client asked for the data to go now.", grace: false });
  assert.equal(wipe.status, 200, await wipe.clone().text());
  assert.equal(ended.holding().state, "releasing");

  const retired = await inGrace();
  const retiring = await ops(`/v1/ops/agents/${retired.agentId}/retire`, { reason: "The agent is being replaced." });
  assert.equal(retiring.status, 200, await retiring.clone().text());
  assert.equal(d.store.agents.get(retired.agentId)!.status, "retired");
  assert.equal(retired.holding().state, "grace");
  assert.equal(retired.holding().retire, 1);
  assert.equal(retired.holding().grace_until, retired.wipedAfter);
});

test("an operator ending a seat early stops the messages it is running", async () => {
  const { client, agentId } = await buy();
  const sent = sentSchema.parse(await (await send(client, agentId, "Summarise the partner thread from Monday.")).json());
  assert.equal(d.store.tasks.get(sent.taskId)!.state, "working");
  const path = `/v1/ops/seats/${agentId}/end`;
  const body = JSON.stringify({ reason: "The client asked us to stop.", grace: true });
  const res = await d.request(path, { method: "POST", headers: { "content-type": "application/json", ...(await d.opsHeaders("POST", path, body)) }, body });
  assert.equal(res.status, 200, await res.clone().text());
  const message = d.store.tasks.get(sent.taskId)!;
  assert.equal(message.state, "failed");
  assert.match(message.error!, /ended early.*The client asked us to stop\./);
});

test("cancelling renewal refunds a renewal paid for a month that has not started, and keeps the usage it paid for", async () => {
  const { client, agentId, holding } = await buy();
  const view = async () => seatViewSchema.parse(await (await read(client, agentId, `/v1/seats/${agentId}`)).json());
  const cancel = async () => d.post(`/v1/seats/${agentId}/renewal/cancel`, await act(client, agentId, hashJson({ action: "renewal.cancel" })));
  assert.equal((await view()).renews, false, "nothing renews by itself");
  const nothing = await cancel();
  assert.equal(nothing.status, 409);
  assert.deepEqual(await nothing.json(), { error: "no_renewal", detail: "This seat has no paid renewal to take back. Nothing renews by itself: a seat continues only when you pay a renewal quote." });
  const msg = sentSchema.parse(await (await send(client, agentId, "One thing before the month ends.")).json());
  spendModel(agentId, msg.taskId, 0.5);
  finish(msg.taskId);
  const end = holding().ends_at;
  await d.travel(end - now() - 2 * DAY);
  const { taskId: next } = await renew(client, agentId);
  assert.equal((await view()).renews, true, "a paid month follows this one");
  const before = await d.balance(client.address);
  const res = await cancel();
  assert.equal(res.status, 200, await res.clone().text());
  const body = (await res.json()) as { seat: { renews: boolean; endsAt: number }; refunded: string[] };
  assert.deepEqual(body.refunded, [next]);
  assert.equal(body.seat.renews, false);
  assert.equal(body.seat.endsAt, end);
  await settled(() => ["split", "refunded"].includes(d.till.forTask(next)[0]!.state), "the refund");
  const payment = d.till.forTask(next)[0]!;
  assert.equal(payment.released, "500000", "the usage it billed stays paid");
  assert.equal(payment.refunded, SEAT.toString(), "the whole fee goes back");
  assert.equal((await d.balance(client.address)) - before, SEAT);
  assert.equal(d.store.seats.period(next)!.ended_at, end, "cut at its start, never active");
});

test("an operator sees a seat's paused mail and lets it send again", async () => {
  const { client, agentId } = await buy();
  const ops = async (method: string, path: string, body?: unknown) => {
    const text = body === undefined ? "" : JSON.stringify(body);
    return d.request(path, { method, headers: { ...(text ? { "content-type": "application/json" } : {}), ...(await d.opsHeaders(method, path, text)) }, body: text || undefined });
  };
  const resume = () => ops("POST", `/v1/ops/seats/${agentId}/mail/resume`, { reason: "Reviewed the complaint; the recipient asked for the mail." });
  assert.equal((await resume()).status, 409, "nothing to resume");
  // What a complaint leaves, as the mail module records it.
  d.store.db.prepare("insert into mail_paused (seat, reason, at) values (?, ?, ?)").run(`${agentId}:${client.address.toLowerCase()}`, "a recipient marked its mail as spam", now());
  const seat = (await (await ops("GET", `/v1/ops/seats/${agentId}`)).json()) as { mail: { paused: { reason: string } | null } };
  assert.match(seat.mail.paused!.reason, /spam/);
  const res = await resume();
  assert.equal(res.status, 200, await res.clone().text());
  assert.deepEqual(await res.json(), { resumed: true });
  assert.equal(d.mail.paused({ agentId, client: client.address }), null);
  assert.ok(d.lines.some((l) => l.includes('"msg":"ops: seat mail resumed"')));
  assert.equal((await ops("POST", "/v1/ops/seats/9999/mail/resume", { reason: "No such seat here." })).status, 404);
});

test("the client deletes the seat's data before the end, and the seat runs on empty", async () => {
  await listProduct("acme-ledger");
  const { client, agentId, holding } = await buy(undefined, { skills: ["acme-ledger"] });
  assert.deepEqual(d.seatSkills.list(agentId).catalog.map((c) => c.name), ["acme-ledger"]);
  d.notes(agentId).write("plan", "Call Acme on Tuesday.");
  const msg = sentSchema.parse(await (await send(client, agentId, "Remember Acme's preferences.")).json());
  const busy = await d.post(`/v1/seats/${agentId}/data/delete`, await act(client, agentId, hashJson({ action: "data.delete" })));
  assert.equal(busy.status, 409, "it waits for the message that is running");
  assert.equal(((await busy.json()) as { detail: string }).detail, "A message is still running. Delete the data once it finishes.");
  finish(msg.taskId);
  const res = await d.post(`/v1/seats/${agentId}/data/delete`, await act(client, agentId, hashJson({ action: "data.delete" })));
  const report = wipeSchema.parse(await res.json());
  assert.equal(res.status, 200);
  assert.ok(report.deleted && report.parts.every((p) => p.clean));
  assert.equal(d.notes(agentId).list().length, 0);
  assert.equal(d.store.tasks.get(msg.taskId)!.brief, null);
  assert.equal(holding().state, "active");
  const fresh = sentSchema.parse(await (await send(client, agentId, "Start fresh.")).json());
  // The worker loads the next message's skills with the terms of the month it belongs to.
  const task = d.store.tasks.get(fresh.taskId)!;
  const source: SkillSource = d.seatSkills.source();
  source(task, JSON.parse(d.store.quotes.get(d.store.tasks.get(task.parent!)!.quote_id)!.terms) as Terms);
  assert.deepEqual(d.seatSkills.list(agentId).catalog, [], "the picks named in the quote stay deleted");
});

test("the notebook exports as Markdown, one note at a time and as one document", async () => {
  const { client, agentId } = await buy();
  d.notes(agentId).write("partners", "Acme prefers mail before noon.");
  d.notes(agentId).write("open-questions", "- Pricing for Q1\n- Who signs");
  const list = (await (await read(client, agentId, `/v1/seats/${agentId}/notes`)).json()) as { notes: Record<string, unknown>[] };
  assert.deepEqual(list.notes.map((n) => n.name), ["open-questions", "partners"]);
  assert.deepEqual(list.notes[1], { name: "partners", bytes: 30, url: `http://desk.test/v1/seats/${agentId}/notes/partners` });
  const one = await read(client, agentId, `/v1/seats/${agentId}/notes/partners`);
  assert.equal(one.headers.get("content-type"), "text/markdown; charset=utf-8");
  assert.equal(await one.text(), "# partners\n\nAcme prefers mail before noon.\n");
  const all = await (await read(client, agentId, `/v1/seats/${agentId}/notebook`)).text();
  assert.match(all, /^# Notebook of seat \d+/);
  assert.match(all, /## open-questions\n\n- Pricing for Q1\n- Who signs/);
  assert.match(all, /## partners\n\nAcme prefers mail before noon\./);
  assert.equal((await read(client, agentId, `/v1/seats/${agentId}/notes/missing`)).status, 404);
  assert.match(notebookMarkdown("1", client.address, [], 0), /The notebook is empty\./);
});

test("a seat that starts and a top-up that settles each ask for the treasury's funds at once", async () => {
  const before = fundsAsked;
  const { client, agentId } = await buy();
  assert.equal(fundsAsked, before + 1, "the seat's agent needs its float as soon as the seat starts");
  const order = await d.post(`/v1/seats/${agentId}/topups`, { model: "0", spend: "1000000", ...(await act(client, agentId, hashJson({ action: "usage.topup", model: "0", spend: "1000000" }))) });
  const { topup } = (await order.json()) as { topup: { id: string } };
  assert.equal((await pay(client, `/v1/seats/${agentId}/topups/${topup.id}/pay`)).status, 202);
  await until(() => d.usage.get(topup.id)!.state === "paid", "the top-up to settle");
  assert.equal(fundsAsked, before + 2, "a settled top-up raises what the agent may spend, so it asks again");
  assert.equal((await pay(client, `/v1/seats/${agentId}/topups/${topup.id}/pay`)).status, 200);
  await d.desk.tick();
  assert.equal(fundsAsked, before + 2, "paying again, or the desk's next pass, asks for nothing more");
});

test("what the desk tells the holder about a message, such as a payment that waited for funds, is shown with it and wiped with it", async () => {
  const { client, agentId } = await buy();
  const sent = await send(client, agentId, "Buy this week's partner dataset.");
  const { taskId } = (await sent.json()) as { taskId: string };
  const notice = "The seat is waiting for funds from the desk: a payment of 0.85 USDG could not be made, because its wallet holds 0.15 USDG. Nothing was paid, and nothing was charged to you.";
  assert.equal(messageSchema.parse(await (await read(client, agentId, `/v1/seats/${agentId}/messages/${taskId}`)).json()).notice, null);
  d.store.tasks.update(taskId, { notice });
  assert.equal(messageSchema.parse(await (await read(client, agentId, `/v1/seats/${agentId}/messages/${taskId}`)).json()).notice, notice);
  assert.equal(d.store.tasks.remembered([taskId]), 1);
  d.store.tasks.forget([taskId]);
  assert.equal(d.store.tasks.get(taskId)!.notice, null);
  assert.equal(d.store.tasks.remembered([taskId]), 0);
});

test("a note that no longer opens is listed as unreadable, left out of the export and refused when read on its own, and its holder can remove it", async () => {
  const { client, agentId } = await buy();
  d.notes(agentId).write("partners", "Acme prefers mail before noon.");
  d.notes(agentId).write("prices", "Example Prices charges 0.05 USDG a request.");
  writeFileSync(join(notebookRoot(d.dataDir, `seat-${agentId}`), "prices.sealed"), "cut short");
  const list = (await (await read(client, agentId, `/v1/seats/${agentId}/notes`)).json()) as { notes: Record<string, unknown>[] };
  assert.deepEqual(list.notes, [
    { name: "partners", bytes: 30, url: `http://desk.test/v1/seats/${agentId}/notes/partners` },
    { name: "prices", bytes: null, unreadable: true, url: `http://desk.test/v1/seats/${agentId}/notes/prices` },
  ]);
  const one = await read(client, agentId, `/v1/seats/${agentId}/notes/prices`);
  assert.equal(one.status, 409);
  assert.deepEqual(await one.json(), { error: "note_unreadable", detail: "This note's stored copy can no longer be opened. Remove it to clear it; the agent can write it again." });
  assert.equal((await read(client, agentId, `/v1/seats/${agentId}/notes/partners`)).status, 200);
  const all = await (await read(client, agentId, `/v1/seats/${agentId}/notebook`)).text();
  assert.match(all, /1 note, and 1 left out because its stored copy can no longer be opened: prices\.\n/);
  assert.match(all, /## partners\n\nAcme prefers mail before noon\./);

  const remove = async (name: string, by = client) => d.post(`/v1/seats/${agentId}/notes/${name}/delete`, await act(by, agentId, hashJson({ action: "note.delete", name })));
  assert.equal((await remove("prices", privateKeyToAccount(generatePrivateKey()))).status, 401, "only the holder removes a note");
  assert.deepEqual(d.notes(agentId).list(), ["partners", "prices"]);
  const removed = await remove("prices");
  assert.deepEqual([removed.status, await removed.json()], [200, { deleted: "prices" }]);
  assert.deepEqual(d.notes(agentId).list(), ["partners"]);
  assert.equal((await remove("missing")).status, 404);
  assert.match(notebookMarkdown("1", client.address, [{ name: "prices", text: null }], 0), /0 notes, and 1 left out because its stored copy can no longer be opened: prices\.\n$/);
  assert.match(notebookMarkdown("1", client.address, [{ name: "prices", text: null }, { name: "rates", text: null }], 0), /0 notes, and 2 left out because their stored copies can no longer be opened: prices, rates\.\n$/);
});

test("schedules are limited, run as ordinary messages under the caps, and a firing missed by downtime is skipped", async () => {
  const { client, agentId, holding } = await buy();
  const add = async (plan: Record<string, unknown>) => d.post(`/v1/seats/${agentId}/schedules`, { ...plan, ...(await act(client, agentId, hashJson({ action: "schedule.add", ...plan }))) });
  const base = { text: "Summarise yesterday's partner mail for the team.", days: ["mon", "tue", "wed", "thu", "fri", "sat", "sun"], timeZone: "UTC" };
  const tooClose = await add({ ...base, times: ["08:00", "08:30"] });
  assert.deepEqual([tooClose.status, await tooClose.json()], [400, { error: "too_often", detail: "Times in a schedule are at least an hour apart." }]);
  const gap = d.config.seats.schedules.gap;
  d.config.seats.schedules.gap = 5_400;
  try {
    const set = await add({ ...base, times: ["08:00", "09:00"] });
    assert.deepEqual([set.status, await set.json()], [400, { error: "too_often", detail: "Times in a schedule are at least 90 minutes apart." }], "the message follows SA_SEAT_SCHEDULE_GAP");
  } finally {
    d.config.seats.schedules.gap = gap;
  }
  assert.equal((await add({ ...base, times: ["08:00"], timeZone: "Mars/Olympus" })).status, 400);
  const at = new Date(Date.now() + 2 * 3_600_000);
  const hh = String(at.getUTCHours()).padStart(2, "0");
  const res = await add({ ...base, times: [`${hh}:00`] });
  assert.equal(res.status, 201, await res.clone().text());
  for (let i = 0; i < 4; i++) assert.equal((await add({ ...base, text: `${base.text} Number ${i}.`, times: [`${String((at.getUTCHours() + 2 + 2 * i) % 24).padStart(2, "0")}:00`] })).status, 201);
  assert.equal((await add({ ...base, times: ["03:00"] })).status, 409, "five schedules at most");

  const listed = schedulesSchema.parse(await (await read(client, agentId, `/v1/seats/${agentId}/schedules`)).json());
  const first = listed.schedules.find((s) => s.times[0] === `${hh}:00`)!;
  await d.travel(first.nextAt! - now() + 30);
  d.seats.fire();
  const fired = schedulesSchema.parse(await (await read(client, agentId, `/v1/seats/${agentId}/schedules`)).json()).schedules.find((s) => s.id === first.id)!;
  assert.equal(fired.fired, 1);
  const task = d.store.tasks.get(fired.recent[0]!.taskId!)!;
  assert.equal(task.state, "working");
  assert.equal(task.parent, d.holdings.current(agentId).period.task_id, "a firing is a message in the current month");
  assert.match(task.brief!, /^Scheduled instruction/);
  d.seats.fire();
  assert.equal(d.store.tasks.page({ parents: [task.parent!], limit: 50 }).filter((t) => t.quote_id.startsWith(`sched:${first.id}`)).length, 1, "a due firing runs once");

  await d.travel(fired.nextAt! - now() + 3 * 3_600);
  d.seats.fire();
  const missed = schedulesSchema.parse(await (await read(client, agentId, `/v1/seats/${agentId}/schedules`)).json()).schedules.find((s) => s.id === first.id)!;
  assert.equal(missed.missed, 1, "after downtime the missed firing is skipped, not replayed");
  assert.equal(missed.fired, 1);
  assert.ok(missed.nextAt! > now());

  spendModel(agentId, task.id, 2.5);
  finish(task.id);
  await d.travel(missed.nextAt! - now() + 10);
  d.seats.fire();
  assert.equal(schedulesSchema.parse(await (await read(client, agentId, `/v1/seats/${agentId}/schedules`)).json()).schedules.find((s) => s.id === first.id)!.recent[0]!.outcome, "cap", "a firing counts against the caps like any message");
  assert.equal(holding().state, "active");
});

test("schedule times follow the time zone across a clock change", () => {
  const plan = { days: ["mon", "tue", "wed", "thu", "fri"], times: ["08:30"], timeZone: "Europe/Berlin" };
  // Friday 27 March 2026, 12:00 UTC: next is Monday 30 March, 08:30 summer time (06:30 UTC).
  assert.equal(new Date(nextDue(plan, Date.UTC(2026, 2, 27, 12) / 1000) * 1000).toISOString(), "2026-03-30T06:30:00.000Z");
  // Thursday 26 March: next is Friday 27 March, 08:30 winter time (07:30 UTC).
  assert.equal(new Date(nextDue(plan, Date.UTC(2026, 2, 26, 12) / 1000) * 1000).toISOString(), "2026-03-27T07:30:00.000Z");
  const daily = { days: ["sun"], times: ["02:30"], timeZone: "Europe/Berlin" };
  // 02:30 does not exist on 29 March 2026 in Berlin; it runs an hour later on the clock, 01:30 UTC.
  assert.equal(new Date(nextDue(daily, Date.UTC(2026, 2, 28, 12) / 1000) * 1000).toISOString(), "2026-03-29T01:30:00.000Z");
  assert.equal(new Date(nextDue({ days: ["wed"], times: ["23:00"], timeZone: "America/New_York" }, Date.UTC(2026, 10, 25, 12) / 1000) * 1000).toISOString(), "2026-11-26T04:00:00.000Z");
});

test("a seat quote's catalog skills must be listed, and a pick made at purchase loads from the start", async () => {
  const unknown = await d.post("/v1/quotes", { product: "seat", client: (await d.client()).address, brief, skills: ["no-such-skill"] });
  assert.equal(unknown.status, 400);
  assert.match(((await unknown.json()) as { detail: string }).detail, /Nothing is listed in the catalog as no-such-skill/);
  const owner = privateKeyToAccount(generatePrivateKey());
  const files = skillFiles("acme-prices", { publisher: owner.address });
  const bundle = toBundle(files);
  const product: ProductInput = { id: "acme-prices", name: "Acme Prices", description: "Acme Prices sells daily closes for tokens and listed stocks.", site: "https://acme-prices.example.com", owner: owner.address, payees: [] };
  const at = now();
  const queued = await d.catalog.submit({ product, bundle, at, signature: await owner.signMessage({ message: catalogMessage(product.id, d.config.publicUrl, at, submitHash(product, bundle)) }) });
  const approve = `/v1/ops/catalog/submissions/${queued.id}/approve`;
  const approved = await d.request(approve, { method: "POST", headers: await d.opsHeaders("POST", approve) });
  assert.equal(approved.status, 200, await approved.clone().text());
  assert.equal((await d.request(approve, { method: "POST" })).status, 401, "catalog review needs an operator");
  const { agentId } = await buy(undefined, { skills: ["acme-prices"] });
  assert.ok(d.seatSkills.list(agentId).catalog.some((c) => c.name === "acme-prices"));
});

async function listProduct(id: string) {
  const owner = privateKeyToAccount(generatePrivateKey());
  const bundle = toBundle(skillFiles(id, { publisher: owner.address }));
  const product: ProductInput = { id, name: id, description: `${id} sells daily figures agents can read while they work.`, site: `https://${id}.example.com`, owner: owner.address, payees: [] };
  const at = now();
  const queued = await d.catalog.submit({ product, bundle, at, signature: await owner.signMessage({ message: catalogMessage(product.id, d.config.publicUrl, at, submitHash(product, bundle)) }) });
  const approve = `/v1/ops/catalog/submissions/${queued.id}/approve`;
  assert.equal((await d.request(approve, { method: "POST", headers: await d.opsHeaders("POST", approve) })).status, 200);
}

function skillFiles(id: string, { publisher }: { publisher?: Address } = {}): Entry[] {
  const file = (path: string, content: string): Entry => ({ path, kind: "file", executable: false, bytes: Buffer.from(content) });
  return [
    file("SKILL.md", `---\nname: ${id}\ndescription: Works with ${id} for the client's partner desk.\n---\n\n# ${id}\n\nCall the API at ${id}.example.com.\n`),
    file("shipped.json", JSON.stringify({ schema: 2, name: id, version: "1.0.0", hosts: [`${id}.example.com`], spend: [], payees: [], secrets: id === "partner-desk" ? ["PARTNER_API_KEY"] : [], ...(publisher ? { publisher } : {}) })),
  ];
}

test("a renewal keeps the seat's picture whatever its request names", async () => {
  const figure = { seed: randomUUID(), version: FIGURE_VERSION };
  const { client, agentId, holding } = await buy(undefined, { figure });
  await d.travel(holding().ends_at - now() - 6 * DAY);
  for (const asked of [undefined, { seed: randomUUID(), version: FIGURE_VERSION }, figure]) {
    const q = await d.quote({ product: "seat", client: client.address, brief, agentId, ...(asked ? { figure: asked } : {}) });
    assert.deepEqual((q.terms as { figure?: unknown }).figure, figure, `asked for ${JSON.stringify(asked)}`);
  }
  const { q } = await renew(client, agentId);
  assert.deepEqual((q.terms as { figure?: unknown }).figure, figure, "the renewal is recorded with the seat's picture");
});

test("a client's own caps hold its seat as the desk's do: a warning at 80% of them, new work refused at them, purchases held to them", async () => {
  const { client, agentId, holding } = await buy(undefined, { caps: { model: "1", spend: "0.5" } });
  const period = d.holdings.covering(holding(), now())!;
  assert.equal(room(d.usage, holding(), period), 500_000n, "a run's purchases are held to the client's spending cap");
  const first = sentSchema.parse(await (await send(client, agentId, "Check the partner inbox.")).json());
  spendModel(agentId, first.taskId, 0.85);
  const warned = sentSchema.parse(await (await send(client, agentId, "Check it again.")).json());
  assert.deepEqual(warned.warnings, ["This seat used 85% of its model usage allowance for the month: 0.85 USDG of 1 USDG. A top-up raises it."]);
  spendModel(agentId, warned.taskId, 0.2);
  const capped = await send(client, agentId, "And once more.");
  assert.equal(capped.status, 409);
  assert.match(((await capped.json()) as { detail: string }).detail, /^This seat reached its model usage allowance for the month: 1\.05 USDG of 1 USDG\. New messages are refused until you top up/);
  const status = seatViewSchema.parse(await (await read(client, agentId, `/v1/seats/${agentId}`)).json());
  assert.deepEqual([status.usage!.model.cap, status.usage!.spend.cap, status.usage!.allSeats, status.usage!.reached], ["1000000", "500000", null, "model"]);
  const statement = statementSchema.parse(await (await read(client, agentId, `/v1/seats/${agentId}/usage`)).json());
  assert.deepEqual([statement.months[0]!.model.cap, statement.months[0]!.spend.cap, statement.allSeats], ["1000000", "500000", null]);
});

test("a cap across a wallet's seats holds every one of them: it warns, refuses new work on each, holds purchases to what is left, and a top-up on one raises it", async () => {
  const client = await d.client(20_000_000n);
  const a = await buy(client, { caps: { allSeats: "3" } });
  assert.equal(d.usage.walletCap(client.address), 3_000_000n);
  const parsed: string[] = [];
  const get = d.store.quotes.get;
  d.store.quotes.get = (id) => (parsed.push(id), get(id));
  try {
    assert.equal(d.usage.walletCap(client.address), 3_000_000n);
    assert.deepEqual(parsed, [], "read again before another month, the cap parses no terms");
  } finally {
    d.store.quotes.get = get;
  }
  const b = await buy(client, { caps: { allSeats: "2" } });
  const other = await buy(undefined, { caps: { allSeats: "1" } });
  assert.equal(d.usage.walletCap(client.address), 2_000_000n, "the wallet's cap is the one it signed last");
  const first = sentSchema.parse(await (await send(client, a.agentId, "Check the partner inbox.")).json());
  spendModel(a.agentId, first.taskId, 1);
  const second = sentSchema.parse(await (await send(client, b.agentId, "Check the other inbox.")).json());
  assert.deepEqual(second.warnings, [], "half of the wallet's cap across its seats");
  spendModel(b.agentId, second.taskId, 0.7);
  const warned = sentSchema.parse(await (await send(client, b.agentId, "And the third inbox.")).json());
  assert.deepEqual(warned.warnings, ["Your seats together used 85% of the cap you set across them: 1.7 USDG of 2 USDG this month. A top-up on any of them raises it."]);
  const period = () => d.holdings.covering(a.holding(), now())!;
  assert.equal(room(d.usage, a.holding(), period()), 150_000n, "a run on one seat may pay half of the 0.3 USDG left across them, the rest kept for the wallet's other seat");

  spendModel(b.agentId, warned.taskId, 0.3);
  for (const seat of [a, b]) {
    const refused = await send(client, seat.agentId, "Anything new?");
    assert.equal(refused.status, 409, seat.agentId);
    const body = (await refused.json()) as { error: string; detail: string };
    assert.equal(body.error, "usage_cap");
    assert.match(body.detail, /^Your seats together reached the cap you set across them: 2 USDG of 2 USDG this month\. New messages to any of them are refused until you top one up or its next month starts\. Top up with POST/);
  }
  assert.equal(d.usage.caps(a.holding(), period()).reached, "allSeats", "scheduled runs and mail wait as messages do");
  assert.equal(room(d.usage, a.holding(), period()), 0n, "a run that resumes at the cap may pay nothing");
  assert.equal((await send(other.client, other.agentId, "Another wallet's seat is not held by this one.")).status, 202);
  const status = seatViewSchema.parse(await (await read(client, a.agentId, `/v1/seats/${a.agentId}`)).json());
  assert.deepEqual([status.usage!.allSeats, status.usage!.reached], [{ used: "2000000", cap: "2000000", percent: 100 }, "allSeats"]);
  assert.ok(status.notices.some((n) => n.text.startsWith("Your seats together reached the cap you set across them")));

  const order = await d.post(`/v1/seats/${b.agentId}/topups`, { model: "1000000", spend: "0", ...(await act(client, b.agentId, hashJson({ action: "usage.topup", model: "1000000", spend: "0" }))) });
  assert.equal(order.status, 201);
  const { topup } = (await order.json()) as { topup: { id: string } };
  assert.equal((await pay(client, `/v1/seats/${b.agentId}/topups/${topup.id}/pay`)).status, 202);
  await until(() => d.usage.get(topup.id)!.state === "paid", "the top-up to settle");
  assert.equal((await send(client, a.agentId, "Anything new?")).status, 202, "a top-up on one seat raises the cap across them");
  const statement = statementSchema.parse(await (await read(client, a.agentId, `/v1/seats/${a.agentId}/usage`)).json());
  assert.deepEqual(statement.allSeats, { used: "2000000", cap: "3000000", percent: 66.66 });
});

test("a seat quote carries its caps in its private part, never above the desk's, and a renewal keeps them unless it names new ones", async () => {
  await d.addAgent("seat");
  const client = await d.client(20_000_000n);
  const plain = await d.quote({ product: "seat", client: client.address, brief });
  const capsOf = (q: Record<string, unknown>) => (q.private as { caps?: unknown }).caps;
  assert.deepEqual(capsOf(plain), { model: "2000000", spend: "2000000", allSeats: null }, "the desk's caps, signed for");
  assert.doesNotMatch(await (await d.request(`/v1/terms/${plain.termsHash}`)).text(), /caps|allSeats/, "what a client budgets is not published");
  assert.deepEqual(capsOf(await d.quote({ product: "seat", client: client.address, brief, caps: { model: "1.5", allSeats: "40" } })), { model: "1500000", spend: "2000000", allSeats: "40000000" });
  for (const [caps, code, detail] of [
    [{ model: "2.5" }, "bad_caps", /at most 2 USDG a month/],
    [{ spend: "0" }, "bad_caps", /more than 0 USDG/],
    [{ model: "1.1234567" }, "bad_caps", /caps\.model: Give a cap in USDG as a decimal string/],
    [{ total: "5" }, "bad_caps", /caps/],
    [{ model: 5 }, "bad_caps", /caps\.model/],
  ] as const) {
    const res = await d.post("/v1/quotes", { product: "seat", client: client.address, brief, caps });
    assert.equal(res.status, 400, JSON.stringify(caps));
    const body = (await res.json()) as { error: string; detail: string };
    assert.equal(body.error, code);
    assert.match(body.detail, detail);
  }

  const { client: holder, agentId, holding } = await buy(undefined, { caps: { model: "1", spend: "0.5", allSeats: "9" } });
  await d.travel(holding().ends_at - now() - 6 * DAY);
  const blind = await d.quote({ product: "seat", client: holder.address, brief, agentId });
  assert.deepEqual(capsOf(blind), { model: "2000000", spend: "2000000", allSeats: null }, "a renewal asked for without the holder's proof shows nothing of the seat's caps");
  assert.deepEqual(blind.notices, [RENEWAL_CAPS]);
  const proved = await d.post("/v1/quotes", { product: "seat", client: holder.address, brief, agentId }, await signSeatRead(holder, agentId, d.config.publicUrl));
  assert.equal(proved.status, 201);
  const kept = (await proved.json()) as Record<string, unknown>;
  assert.deepEqual([capsOf(kept), kept.notices], [{ model: "1000000", spend: "500000", allSeats: null }, undefined], "with the holder's proof the renewal keeps the seat's own caps; the wallet's cap across seats stays the wallet's");
  const forged = await d.post("/v1/quotes", { product: "seat", client: holder.address, brief, agentId }, await signSeatRead(privateKeyToAccount(generatePrivateKey()), agentId, d.config.publicUrl));
  assert.deepEqual([forged.status, ((await forged.json()) as { error: string }).error], [403, "not_the_holder"], "a proof that does not hold is refused, not dropped");
  assert.deepEqual(seatViewSchema.parse(await (await read(holder, agentId, `/v1/seats/${agentId}`)).json()).caps, { model: "1000000", spend: "500000", allSeats: "9000000" }, "the holder reads its seat's caps in its status");
  const { q } = await renewWith(holder, agentId, { caps: { model: "2" } });
  assert.deepEqual(capsOf(q), { model: "2000000", spend: "500000", allSeats: null });
  assert.equal(d.usage.walletCap(holder.address), 9_000_000n, "a renewal that sets no cap across seats leaves the wallet's as it was");
  const next = d.store.seats.periods(holding().id).at(-1)!;
  assert.equal(d.usage.caps(holding(), next, next.start_at).model.cap, 2_000_000n, "the renewed month runs under the caps its renewal signed for");
});

test("a client lowers caps mid-month with its signature: only lower, held at once for the rest of the month, never carried into a renewal, and the cap across seats until it signs another", async () => {
  const { client, agentId, holding } = await buy(undefined, { caps: { model: "1.5", spend: "1" } });
  const lower = async (caps: Record<string, string>, by = client) => d.post(`/v1/seats/${agentId}/caps`, { ...caps, ...(await act(by, agentId, lowerCapsHash(caps))) });
  for (const [caps, status, code, detail] of [
    [{ model: "1500000" }, 409, "not_lower", /^This seat's model use is capped at 1\.5 USDG this month before top-ups, and a cap here only goes lower\. Raise it with a top-up\. Nothing was changed\.$/],
    [{ model: "1000000", spend: "1200000" }, 409, "not_lower", /^This seat's spending is capped at 1 USDG this month/],
    [{ spend: "0" }, 400, "bad_caps", /^A cap on spending is more than 0 USDG\.$/],
    [{}, 400, "bad_caps", /^Name a cap to lower/],
  ] as const) {
    const res = await lower(caps as Record<string, string>);
    const body = (await res.json()) as { error: string; detail: string };
    assert.deepEqual([res.status, body.error], [status, code], JSON.stringify(caps));
    assert.match(body.detail, detail);
  }
  assert.deepEqual(seatViewSchema.parse(await (await read(client, agentId, `/v1/seats/${agentId}`)).json()).caps, { model: "1500000", spend: "1000000", allSeats: null }, "a refused request changes nothing, the other cap it named included");
  const stranger = await lower({ model: "1000000" }, privateKeyToAccount(generatePrivateKey()));
  assert.equal(stranger.ok, false, "only the holder's signature lowers its caps");

  const done = await lower({ model: "1000000", allSeats: "5000000" });
  assert.equal(done.status, 200, await done.clone().text());
  assert.deepEqual(seatViewSchema.parse(((await done.json()) as { seat: unknown }).seat).caps, { model: "1000000", spend: "1000000", allSeats: "5000000" });
  assert.equal(d.usage.walletCap(client.address), 5_000_000n, "a wallet that set no cap across its seats now has one");
  const first = sentSchema.parse(await (await send(client, agentId, "Check the partner inbox.")).json());
  spendModel(agentId, first.taskId, 1);
  const capped = await send(client, agentId, "Check it again.");
  assert.equal(capped.status, 409);
  assert.match(((await capped.json()) as { detail: string }).detail, /^This seat reached its model usage allowance for the month: 1 USDG of 1 USDG\./, "held to the lowered cap at once");
  assert.equal((await lower({ allSeats: "6000000" })).status, 409, "the cap across seats only goes lower too");

  await d.travel(holding().ends_at - now() - 6 * DAY);
  const { q } = await renewWith(client, agentId, {});
  assert.deepEqual((q.private as { caps?: unknown }).caps, { model: "1500000", spend: "1000000", allSeats: null }, "a renewal carries the caps the client signed, not the ones it lowered");
  const next = d.store.seats.periods(holding().id).at(-1)!;
  assert.equal(d.usage.caps(holding(), next, next.start_at).model.cap, 1_500_000n, "the next month runs under them");
  assert.equal(d.usage.walletCap(client.address), 5_000_000n, "a renewal that names no cap across seats leaves the lowered one");
  await buy(client, { caps: { allSeats: "8" } });
  assert.equal(d.usage.walletCap(client.address), 8_000_000n, "a cap across seats the wallet signs later takes its place");
});

test("lowered caps hold whatever order they come in, and hold runs already under way: the lowest lowering is in force, the share across seats shrinks to the wallet's room, and a lowering beats a quote issued before it", async () => {
  const client = await d.client(20_000_000n);
  const a = await buy(client, { caps: { model: "1.5", allSeats: "8" } });
  const b = await buy(client);
  const month = () => d.holdings.covering(a.holding(), now())!;

  // Two lowerings checked side by side: whichever is written second is checked again as it is written.
  const five = d.usage.lowerCaps(a.holding(), month(), { model: 1_200_000n });
  const eight = d.usage.lowerCaps(a.holding(), month(), { model: 1_400_000n });
  five();
  assert.throws(() => eight(), (e: unknown) => (e as { code?: string }).code === "not_lower", "the higher one, checked before the lower was written, is refused when written");
  assert.equal(d.usage.monthCaps(month()).model, 1_200_000n);
  const sent = await Promise.all([1_100_000n, 1_150_000n].map(async (v) => (await d.post(`/v1/seats/${a.agentId}/caps`, { model: v.toString(), ...(await act(client, a.agentId, lowerCapsHash({ model: v.toString() }))) })).status));
  assert.ok(sent.includes(200), String(sent));
  assert.equal(d.usage.monthCaps(month()).model, 1_100_000n, "sent together over HTTP, the lower one is in force");

  // A run under way on seat A holds a share of the cap across the wallet's seats; lowering that cap from seat B holds it.
  const message = sentSchema.parse(await (await send(client, a.agentId, "Buy the closes as they come.")).json());
  const gate = d.usage.begin(a.holding(), month(), message.taskId);
  assert.ok("spend" in gate);
  assert.equal(gate.spend(), 2_000_000n, "its own spending room binds before the cap across seats is lowered");
  const lowered = await d.post(`/v1/seats/${b.agentId}/caps`, { allSeats: "1000000", ...(await act(client, b.agentId, lowerCapsHash({ allSeats: "1000000" }))) });
  assert.equal(lowered.status, 200);
  assert.equal(gate.spend(), 1_000_000n, "the run may pay no more than the wallet's room now");
  spendModel(a.agentId, message.taskId, 1);
  assert.match(gate.stop() ?? "", /^This message used the room its seat had across your seats\./, "and is told to stop once that is used");
  gate.release();

  // A lowering beats a cap across seats signed in a quote issued before it, and the lower of the two holds.
  await d.addAgent("seat");
  const before = await d.quote({ product: "seat", client: client.address, brief, caps: { allSeats: "9" } });
  d.usage.lowerCaps(a.holding(), month(), { allSeats: 500_000n })();
  const res = await pay(client, `/v1/quotes/${before.quoteId}/pay`, { signature: await d.sign(client, before) });
  assert.equal(res.status, 202);
  await until(() => d.store.tasks.forQuote(before.quoteId)?.state === "working", "the seat to start");
  assert.equal(d.usage.walletCap(client.address), 500_000n, "a quote issued before the lowering does not raise it");
  // A lowering in the same second as a quote's issue counts as made after it, so the next quote comes a second later.
  await d.travel(2);
  const after = await buy(client, { caps: { allSeats: "9" } });
  assert.ok(after);
  assert.equal(d.usage.walletCap(client.address), 9_000_000n, "a cap signed in a quote issued after it does");
});

test("a run that began before its wallet had a cap across seats is held by one set while it runs", async () => {
  const { client, agentId, holding } = await buy();
  assert.equal(d.usage.walletCap(client.address), null);
  const month = d.holdings.covering(holding(), now())!;
  const message = sentSchema.parse(await (await send(client, agentId, "Buy the closes as they come.")).json());
  const gate = d.usage.begin(holding(), month, message.taskId);
  assert.ok("spend" in gate);
  assert.equal(gate.spend(), 2_000_000n, "no cap across seats: its own spending room");
  const set = await d.post(`/v1/seats/${agentId}/caps`, { allSeats: "1000000", ...(await act(client, agentId, lowerCapsHash({ allSeats: "1000000" }))) });
  assert.equal(set.status, 200);
  assert.equal(gate.spend(), 1_000_000n, "a cap set mid-run holds it at its next payment");
  spendModel(agentId, message.taskId, 1);
  assert.match(gate.stop() ?? "", /^This message used the room its seat had across your seats\./, "and at its next turn");
  gate.release();
});

test("a seat's model cap lowered while a run goes on stops the run at its next turn", async () => {
  const { client, agentId, holding } = await buy(undefined, { caps: { model: "1.5" } });
  const month = d.holdings.covering(holding(), now())!;
  const message = sentSchema.parse(await (await send(client, agentId, "Draft replies to the newest partner threads.")).json());
  const gate = d.usage.begin(holding(), month, message.taskId);
  assert.ok("spend" in gate);
  spendModel(agentId, message.taskId, 1);
  assert.equal(gate.stop(), null);
  d.usage.lowerCaps(holding(), month, { model: 1_000_000n })();
  assert.equal(gate.stop(), "This seat reached its model usage allowance for the month: 1 USDG of 1 USDG. Deliver what you have now; the client can top up or send the rest next month.");
  gate.release();
});

async function renewWith(client: PrivateKeyAccount, agentId: string, extra: Record<string, unknown>) {
  const asked = await d.post("/v1/quotes", { product: "seat", client: client.address, brief, agentId, ...extra }, await signSeatRead(client, agentId, d.config.publicUrl));
  const q = (await asked.json()) as Record<string, unknown> & { quoteId: string; typedData: { message: Record<string, string> } };
  assert.equal(asked.status, 201, JSON.stringify(q));
  const res = await pay(client, `/v1/quotes/${q.quoteId}/pay`, { signature: await d.sign(client, q) });
  assert.equal(res.status, 202, await res.clone().text());
  await until(() => d.store.seats.periods(d.store.seats.live(agentId)!.id).length === 2, "the renewal to open");
  return { q };
}

test("seats of one wallet running at once never share the room across them: each run holds what it was granted until it ends, and a queued message is held to the caps as it starts", async () => {
  const client = await d.client(20_000_000n);
  const a = await buy(client, { caps: { allSeats: "2" } });
  const b = await buy(client);
  const c = await buy(client);
  let n = 0;
  const queue = async (seat: { agentId: string }) => sentSchema.parse(await (await send(client, seat.agentId, `Check the partner inbox, pass ${++n}.`)).json()).taskId;
  const [ta, tb, tcEarlier, tc, tcLater] = [await queue(a), await queue(b), await queue(c), await queue(c), await queue(c)];
  type Granted = { spend: () => bigint; stop: () => string | null; release: () => void };
  const start = (seat: { holding: () => ReturnType<typeof d.store.seats.live> }, task: string) => d.usage.begin(seat.holding()!, d.holdings.covering(seat.holding()!, now())!, task);

  const ga = start(a, ta) as Granted;
  const gb = start(b, tb) as Granted;
  assert.deepEqual([ga.spend(), gb.spend()], [1_000_000n, 500_000n], "with other seats active, a run holds half the room left across them, so two never hold the same room");
  spendModel(a.agentId, ta, 0.6);
  assert.deepEqual([ga.spend(), ga.stop()], [400_000n, null], "what the run pays and its model use share what it holds");
  spendModel(a.agentId, ta, 0.4);
  assert.match(ga.stop()!, /^This message used the room its seat had across your seats\./, "and once it is used, the run is told to deliver");
  ga.release();

  spendModel(c.agentId, tcEarlier, 0.5);
  assert.deepEqual(start(c, tc), { wait: "Other seats of this wallet hold the room left across its seats for runs under way." }, "room another run holds is not handed out twice: the message waits");
  gb.release();
  const gc = start(c, tc) as Granted;
  assert.equal(gc.spend(), 250_000n, "once that run ends, its room is free again");
  gc.release();

  spendModel(c.agentId, tcEarlier, 0.6);
  const refused = start(c, tcLater) as { refused: string };
  assert.match(refused.refused, /^Your seats together reached the cap you set across them: 2\.1 USDG of 2 USDG this month\..* The message did not run, and nothing was charged for it\.$/, "a message queued before the cap was reached is refused as it starts, in the cap's own words");

  const h = a.holding()!;
  d.store.seats.set(h.id, { state: "grace" });
  try {
    assert.equal(d.usage.walletCap(client.address), 2_000_000n, "the cap is the wallet's: it holds when the seat that carried it is in grace");
    assert.equal(d.usage.across(client.address)!.cap, 2_000_000n);
  } finally {
    d.store.seats.set(h.id, { state: "active" });
  }
});
