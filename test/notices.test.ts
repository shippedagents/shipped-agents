import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { createMail, emailSettings, type MailProvider, type OutgoingMail } from "../src/email.ts";
import { CONFIRMS_PER_ADDRESS, CONFIRMS_PER_WALLET, createNotices, NOTICE_WINDOW, NOTICES_PER_ADDRESS, noticePage, noticeText } from "../src/notices.ts";
import { sealer } from "../src/seal.ts";
import type { TaskRow } from "../src/store.ts";

const DOMAIN = "mail.agents.test";
const DESK = "https://desk.test";
const W1 = "0x00000000000000000000000000000000000000C1";
const W2 = "0x00000000000000000000000000000000000000c2";

/** The words an email update must never carry: the desk's own workings, or anything a hire keeps private. */
const INTERNAL = /—|webhook|token|quote|engagement|enclave|notifyEmail|api|sealed|limit|state|refund\b/i;

function world({ on = true, domainPerDay = 50 }: { on?: boolean; domainPerDay?: number } = {}) {
  let clock = 1_800_000_000;
  const db = new DatabaseSync(":memory:");
  const seal = sealer(randomBytes(32));
  const sent: OutgoingMail[] = [];
  let failing = false;
  const provider: MailProvider = {
    name: "resend",
    verify: () => "x",
    events: async () => [],
    send: async (mail) => {
      if (failing) throw new Error("Resend answered 500.");
      sent.push(mail);
      return { providerId: `p-${sent.length}` };
    },
    attachment: async () => null,
  };
  const mail = createMail({ db, sealer: seal, provider, settings: { ...emailSettings({}), provider: "resend", domain: DOMAIN, publicUrl: DESK, domainPerDay }, holder: () => null, now: () => clock });
  const tasks = new Map<string, TaskRow & { events: string[] }>();
  const refunds = new Map<string, { state: string; want: string | null; refunded: string }[]>();
  const notices = createNotices({
    db,
    sealer: seal,
    provider,
    mail: mail.senders,
    on,
    publicUrl: DESK,
    tasks: {
      get: (id) => tasks.get(id),
      forQuote: (quoteId) => [...tasks.values()].find((t) => t.quote_id === quoteId),
      events: (id) => (tasks.get(id)?.events ?? []).map((to_state) => ({ to_state })),
    },
    payments: (taskId) => refunds.get(taskId) ?? [],
    now: () => clock,
  });
  /** A quote that asked for updates, and the hire it became once paid. */
  const hire = (address: string, { product = "run", wallet = W1 }: { product?: "job" | "run"; wallet?: string } = {}) => {
    const quoteId = randomUUID();
    notices.ask(quoteId, wallet, notices.check(address, wallet), clock + 3_600);
    const task = { id: randomUUID(), quote_id: quoteId, product, client: wallet, parent: null, state: "working", outcome: null, funded_at: null, events: ["paying", "working"] } as unknown as TaskRow & { events: string[] };
    return {
      quoteId,
      task,
      pay: () => void tasks.set(task.id, task),
      move: (state: TaskRow["state"], patch: Partial<TaskRow> = {}) => {
        Object.assign(task, { state, ...patch });
        task.events.push(state);
      },
    };
  };
  const linkOf = (mail: OutgoingMail, kind: "confirm" | "stop") => new RegExp(`${DESK}/notices/${kind}/([A-Za-z0-9_-]+)`).exec(mail.text)![1]!;
  return { db, notices, sent, refunds, hire, linkOf, mail, tick: () => notices.tick(), travel: (s: number) => void (clock += s), fail: (on: boolean) => void (failing = on) };
}

test("nothing goes out until the hire is paid and its address confirmed, then one email when its report is ready", async () => {
  const w = world();
  const h = w.hire("Ana@Example.com");
  await w.tick();
  assert.equal(w.sent.length, 0, "a quote alone sends nothing");
  h.pay();
  await w.tick();
  assert.equal(w.sent.length, 1);
  const ask = w.sent[0]!;
  assert.deepEqual([ask.to, ask.from, ask.fromName, ask.subject, ask.oneClick], [["ana@example.com"], `no-reply@${DOMAIN}`, "Shipped Agents", "Confirm email updates for your hire", true]);
  assert.match(ask.listUnsubscribe, new RegExp(`^<${DESK}/notices/stop/[A-Za-z0-9_-]+>$`));
  await w.tick();
  assert.equal(w.sent.length, 1, "the link to confirm goes once");

  h.move("delivered");
  await w.tick();
  assert.equal(w.sent.length, 1, "nothing for the report before the address is confirmed");
  assert.equal(w.notices.confirm(w.linkOf(ask, "stop")), false, "a stop link confirms nothing");
  assert.equal(w.notices.confirm(w.linkOf(ask, "confirm")), true);
  await w.tick();
  await w.tick();
  assert.equal(w.sent.length, 2, "one email for the report, once");
  const ready = w.sent[1]!;
  assert.equal(ready.subject, "Your report is ready");
  assert.ok(ready.text.includes(`${DESK}/tasks/${h.task.id}/report`));
  assert.notEqual(ready.idempotencyKey, ask.idempotencyKey);
  assert.deepEqual(w.notices.held(h.quoteId), { state: "done", sealed: false, sent: "ready", taskId: h.task.id, endsAt: null }, "the address is gone once its one email is sent");

  h.move("paid");
  await w.tick();
  assert.equal(w.notices.held(h.quoteId)!.endsAt !== null, true, "the hire's end starts the window");
  w.travel(NOTICE_WINDOW + 1);
  await w.tick();
  assert.equal(w.notices.held(h.quoteId), null, "and the request is deleted after it");
  assert.equal(w.sent.length, 2);
});

test("a hire that stops before delivering, with money on its way back, gets one email saying so; one with nothing to say gets none", async () => {
  const w = world();
  const run = w.hire("ana@example.com");
  const job = w.hire("ana@example.com", { product: "job" });
  const unfunded = w.hire("ana@example.com", { product: "job" });
  for (const h of [run, job, unfunded]) h.pay();
  await w.tick();
  assert.equal(w.sent.length, 3);
  for (const ask of w.sent) assert.equal(w.notices.confirm(w.linkOf(ask, "confirm")), true);

  run.move("failed");
  w.refunds.set(run.task.id, [{ state: "pending", want: null, refunded: "0" }]);
  await w.tick();
  assert.equal(w.sent.length, 3, "a payment still settling is waited for");
  w.refunds.set(run.task.id, [{ state: "held", want: "refund", refunded: "0" }]);
  job.move("failed", { funded_at: 1_800_000_000 });
  await w.tick();
  assert.equal(w.sent.length, 4, "a job is waited for until the registry shows how it ended");
  job.task.outcome = "conceded";
  unfunded.move("failed", { outcome: "unfunded" });
  await w.tick();
  await w.tick();
  assert.deepEqual(w.sent.slice(3).map((m) => m.subject), ["Your hire stopped, and your payment is coming back", "Your hire stopped, and your payment is coming back"]);
  assert.match(w.sent[3]!.text, /Your payment goes back to the wallet that paid\./);
  assert.match(w.sent[4]!.text, /Shipped's job registry credits your payment back to your wallet there/);
  assert.deepEqual(w.notices.held(unfunded.quoteId), { state: "done", sealed: false, sent: null, taskId: unfunded.task.id, endsAt: w.notices.held(unfunded.quoteId)!.endsAt }, "a job nobody funded ends with no email");
});

test("every email is calm and short, links only to the hire's own page, and says nothing the hire keeps private", () => {
  const task = { id: "6f1c0b8e-9999-4999-8999-999999999999", product: "run" as const };
  const links = { publicUrl: DESK, confirm: `${DESK}/notices/confirm/abc`, stop: `${DESK}/notices/stop/def` };
  for (const kind of ["confirm", "ready", "stopped"] as const) {
    for (const product of ["run", "job"] as const) {
      const { subject, text } = noticeText(kind, { ...task, product }, links);
      assert.doesNotMatch(`${subject}\n${text}`.replace(/https:\/\/\S+/g, ""), INTERNAL, `${kind} ${product}`);
      assert.ok(text.length < 600, `${kind} ${product} is short`);
      assert.ok(text.includes(links.stop), "every email says how to stop them");
      for (const url of text.match(/https:\/\/\S+/g)!) assert.ok(url.startsWith(`${DESK}/tasks/${task.id}`) || url.startsWith(`${DESK}/notices/`), url);
    }
  }
});

test("asking answers the same whatever the address: stopped, bounced, at its limit, or never seen, and only some get mail", async () => {
  const w = world();
  // An address whose mail bounced hard, from any of the desk's senders.
  w.mail.suppress("global", "bounced@example.com", "hard bounce");
  // An address that stopped updates, and one that has had its links to confirm for the day.
  const first = w.hire("gone@example.com");
  first.pay();
  await w.tick();
  assert.equal(w.notices.stop(w.linkOf(w.sent[0]!, "stop")), true);
  for (let i = 0; i < CONFIRMS_PER_ADDRESS; i++) w.hire("busy@example.com", { wallet: `0x${String(i).padStart(40, "a")}` }).pay();
  await w.tick();
  const before = w.sent.length;

  const addresses = ["gone@example.com", "bounced@example.com", "busy@example.com", "new@example.com"];
  assert.deepEqual(addresses.map((a) => w.notices.check(a, W2)), addresses, "each is taken the same");
  for (const a of addresses) w.hire(a, { wallet: W2 }).pay();
  await w.tick();
  assert.deepEqual(w.sent.slice(before).map((m) => m.to[0]), ["new@example.com"], "only the address that may be written to is");
});

test("a wallet gets its links to confirm sent at most so many times a day, and is told so before it asks again", async () => {
  const w = world();
  for (let i = 0; i < CONFIRMS_PER_WALLET; i++) w.hire(`c${i}@example.com`).pay();
  await w.tick();
  assert.equal(w.sent.length, CONFIRMS_PER_WALLET);
  assert.throws(() => w.notices.check("next@example.com", W1), (e: Error & { code?: string; status?: number }) => e.code === "notice_limit" && e.status === 429);
  assert.equal(w.notices.check("next@example.com", W2), "next@example.com", "another wallet is not held to it");
  w.travel(86_401);
  assert.equal(w.notices.check("next@example.com", W1), "next@example.com", "and the next day it may ask again");
});

test("an address gets so many updates a day, the domain's daily limit holds for them too, and the rest wait for the next day", async () => {
  const w = world({ domainPerDay: NOTICES_PER_ADDRESS + 30 });
  const hires: ReturnType<typeof w.hire>[] = [];
  for (let i = 0; i <= NOTICES_PER_ADDRESS; i++) {
    const h = w.hire("ana@example.com", { wallet: `0x${String(i).padStart(40, "b")}` });
    hires.push(h);
    h.pay();
    // Each day's links to confirm go to the same address in turn, so the test spreads them as a client's hires would.
    await w.tick();
    w.travel(86_400 / CONFIRMS_PER_ADDRESS + 1);
  }
  assert.equal(w.sent.length, NOTICES_PER_ADDRESS + 1, "every hire's link went, a few a day");
  for (const ask of w.sent) w.notices.confirm(w.linkOf(ask, "confirm"));
  for (const h of hires) h.move("delivered");
  await w.tick();
  const ready = w.sent.filter((m) => m.subject === "Your report is ready").length;
  assert.equal(ready, NOTICES_PER_ADDRESS);
  w.travel(86_401);
  await w.tick();
  assert.equal(w.sent.filter((m) => m.subject === "Your report is ready").length, NOTICES_PER_ADDRESS + 1, "the last one goes the next day");

  const full = world({ domainPerDay: 1 });
  full.mail.senders.sent("seat-1", full.mail.senders.hash("someone@example.com"));
  const h = full.hire("ana@example.com");
  h.pay();
  await full.tick();
  assert.equal(full.sent.length, 0, "a domain at its limit sends nothing more today");
  full.travel(86_401);
  await full.tick();
  assert.equal(full.sent.length, 1, "and the link goes once there is room");
});

test("a stop link, from the body or the one-click header, stops every update to the address and works after its hire is gone", async () => {
  const w = world();
  const a = w.hire("ana@example.com");
  const b = w.hire("ana@example.com", { wallet: W2 });
  a.pay();
  await w.tick();
  const stop = w.linkOf(w.sent[0]!, "stop");
  assert.equal(w.notices.confirm(w.linkOf(w.sent[0]!, "confirm")), true);
  assert.equal(w.notices.stop(stop), true);
  assert.deepEqual([w.notices.held(a.quoteId)!.sealed, w.notices.held(b.quoteId)!.sealed], [false, false], "the address is deleted at once, from every hire that held it");
  b.pay();
  a.move("delivered");
  await w.tick();
  assert.equal(w.sent.length, 1, "neither the other hire's link nor the report's email goes");
  assert.equal(w.notices.stop(stop), true, "the same link works again");
  assert.equal(w.notices.stop("not-a-link-at-all-0000"), false);
  assert.equal(w.notices.confirm(w.linkOf(w.sent[0]!, "confirm")), false, "a stopped address cannot be confirmed again");
});

test("a send that fails is tried again, and given up after five tries", async () => {
  const w = world();
  const h = w.hire("ana@example.com");
  h.pay();
  w.fail(true);
  for (let i = 0; i < 4; i++) await w.tick();
  assert.equal(w.notices.held(h.quoteId)!.state, "quoted");
  w.fail(false);
  await w.tick();
  assert.equal(w.sent.length, 1, "the fifth try goes through");
  const g = w.hire("bo@example.com");
  g.pay();
  w.fail(true);
  for (let i = 0; i < 5; i++) await w.tick();
  assert.deepEqual([w.notices.held(g.quoteId)!.state, w.notices.held(g.quoteId)!.sealed], ["dropped", false]);
});

test("a quote that is never paid keeps its address only until its quote is long over; a desk with updates off takes none", async () => {
  const w = world();
  const h = w.hire("ana@example.com");
  w.travel(3_600 + 3_600 + 1);
  await w.tick();
  assert.equal(w.notices.held(h.quoteId), null);
  const off = world({ on: false });
  assert.throws(() => off.notices.check("ana@example.com", W1), (e: Error & { code?: string }) => e.code === "notices_off");
  for (const bad of ["not an address", `seat-1-abc@${DOMAIN}`, `no-reply@${DOMAIN}`]) assert.throws(() => w.notices.check(bad, W1), (e: Error & { code?: string }) => e.code === "bad_request", bad);
});

test("the pages a link opens show what the link does, and only their form, posted back, does it", () => {
  const confirm = noticePage("confirm");
  assert.match(confirm.html, /<form method="post"><button type="submit" class="button">Confirm<\/button><\/form>/);
  assert.match(confirm.headers["content-security-policy"]!, /form-action 'self'/);
  assert.doesNotMatch(confirm.headers["content-security-policy"]!, /script-src/);
  assert.equal(confirm.headers["cache-control"], "no-store");
  assert.equal(noticePage("gone").status, 404);
  for (const kind of ["confirm", "confirmed", "stop", "stopped", "gone"] as const) assert.doesNotMatch(noticePage(kind).html.replace(/<style>[\s\S]*?<\/style>/, ""), /—/);
});
