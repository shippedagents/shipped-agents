import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { createMail, emailSettings, type MailProvider, type OutgoingMail } from "../src/email.ts";
import { ProviderError } from "../src/email.ts";
import { CONFIRMS_PER_ADDRESS, createNotices, forgetNotices, NOTICE_LIMIT, NOTICE_WINDOW, NOTICES_PER_ADDRESS, noticePage, noticeText, PAID_PER_WALLET } from "../src/notices.ts";
import { sealer } from "../src/seal.ts";
import type { TaskRow } from "../src/store.ts";

const DOMAIN = "mail.agents.test";
const DESK = "https://desk.test";
const W1 = "0x00000000000000000000000000000000000000C1";
const W2 = "0x00000000000000000000000000000000000000c2";

/** The words an email update must never carry: the desk's own workings, or anything a hire keeps private. */
const INTERNAL = /—|webhook|token|quote|engagement|enclave|notifyEmail|api|sealed|limit|state|refund\b/i;

function world({ perDay = 50, dedupes = true, mailOn = true }: { perDay?: number; dedupes?: boolean; mailOn?: boolean } = {}) {
  const paces: number[] = [];
  let clock = 1_800_000_000;
  const db = new DatabaseSync(":memory:");
  const seal = sealer(randomBytes(32));
  const sent: OutgoingMail[] = [];
  let failing: Error | null = null;
  const provider: MailProvider = {
    name: dedupes ? "resend" : "mailgun",
    dedupes,
    verify: () => "x",
    events: async () => [],
    send: async (mail) => {
      if (failing) throw failing;
      sent.push(mail);
      return { providerId: `p-${sent.length}` };
    },
    attachment: async () => null,
  };
  const mail = createMail({ db, sealer: seal, provider, settings: { ...emailSettings({}), provider: "resend", domain: DOMAIN, publicUrl: DESK }, holder: () => null, now: () => clock });
  const tasks = new Map<string, TaskRow & { events: string[] }>();
  const payments = new Map<string, { state: string; want: string | null; refunded: string }[]>();
  const notices = createNotices({
    db,
    sealer: seal,
    provider: mailOn ? provider : null,
    mail: mail.senders,
    perDay,
    publicUrl: DESK,
    tasks: {
      get: (id) => tasks.get(id),
      forQuote: (quoteId) => [...tasks.values()].find((t) => t.quote_id === quoteId),
      events: (id) => (tasks.get(id)?.events ?? []).map((to_state) => ({ to_state })),
    },
    payments: (taskId) => payments.get(taskId) ?? [],
    now: () => clock,
    pace: async (ms) => void paces.push(ms),
  });
  /** A quote that asked for updates, and the hire it became once paid. */
  const hire = (address: string, { product = "run", wallet = W1 }: { product?: "job" | "run"; wallet?: string } = {}) => {
    const quoteId = randomUUID();
    notices.ask(quoteId, wallet, notices.check(address, wallet), clock + 3_600);
    const task = { id: randomUUID(), quote_id: quoteId, product, client: wallet, parent: null, state: "working", outcome: null, funded_at: null, events: ["paying", "working"] } as unknown as TaskRow & { events: string[] };
    /** The hire as recorded, before its money is in: a job accepted, a run whose payment is still settling. */
    const record = () => {
      tasks.set(task.id, task);
      if (product === "run") payments.set(task.id, [{ state: "pending", want: null, refunded: "0" }]);
    };
    /** Its money in: the job funded, the run's payment settled. */
    const fund = () => {
      if (product === "job") task.funded_at = clock;
      else payments.set(task.id, [{ state: "held", want: null, refunded: "0" }]);
    };
    return {
      quoteId,
      task,
      record,
      fund,
      pay: () => (record(), fund()),
      move: (state: TaskRow["state"], patch: Partial<TaskRow> = {}) => {
        Object.assign(task, { state, ...patch });
        task.events.push(state);
      },
    };
  };
  const linkOf = (mail: OutgoingMail, kind: "confirm" | "stop") => new RegExp(`${DESK}/notices/${kind}/([A-Za-z0-9_-]+)`).exec(mail.text)![1]!;
  return { db, notices, sent, payments, paces, hire, linkOf, mail, tick: () => notices.tick(), travel: (s: number) => void (clock += s), fail: (error: Error | null) => void (failing = error) };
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
  w.payments.set(run.task.id, [{ state: "pending", want: null, refunded: "0" }]);
  await w.tick();
  assert.equal(w.sent.length, 3, "a payment still settling is waited for");
  w.payments.set(run.task.id, [{ state: "held", want: "refund", refunded: "0" }]);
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

test("a wallet's limit counts the hires it paid for with updates, whatever their addresses, and tells it before it asks again", async () => {
  const w = world();
  // Every address here stopped updates, so none of these hires writes to anyone: they count all the same.
  w.mail.suppress("global", "gone@example.com", "asked to stop");
  for (let i = 0; i < PAID_PER_WALLET; i++) w.hire("gone@example.com").pay();
  await w.tick();
  assert.equal(w.sent.length, 0);
  assert.throws(() => w.notices.check("next@example.com", W1), (e: Error & { code?: string; status?: number }) => e.code === "notice_limit" && e.status === 429);
  assert.equal(w.notices.check("next@example.com", W2), "next@example.com", "another wallet is not held to it");
  w.travel(86_401);
  assert.equal(w.notices.check("next@example.com", W1), "next@example.com", "and the next day it may ask again");
});

test("a hire's money must be in before anything is written to its address: a job funded, a run's payment settled", async () => {
  const w = world();
  const job = w.hire("ana@example.com", { product: "job" });
  const run = w.hire("bo@example.com");
  job.record();
  run.record();
  await w.tick();
  assert.equal(w.sent.length, 0, "a job accepted and not funded, and a run whose payment is settling, write to no one");
  job.fund();
  run.fund();
  await w.tick();
  assert.deepEqual(w.sent.map((m) => m.to[0]).sort(), ["ana@example.com", "bo@example.com"]);
  // A job nobody ever funded ends with no email, and its link was never sent.
  const unfunded = w.hire("cy@example.com", { product: "job" });
  unfunded.record();
  unfunded.move("refunded", { outcome: "unfunded" });
  await w.tick();
  assert.deepEqual([w.sent.length, w.notices.held(unfunded.quoteId)!.state, w.notices.held(unfunded.quoteId)!.sealed], [2, "done", false]);
});

test("updates have a daily allowance of their own, and never count toward seat mail's", async () => {
  // Links to confirm may use three of four: the fourth is kept for the emails that say a hire is done.
  const w = world({ perDay: 4 });
  for (const a of ["a@example.com", "b@example.com", "c@example.com", "d@example.com"]) w.hire(a, { wallet: `0x${a[0]!.repeat(40)}` }).pay();
  await w.tick();
  assert.equal(w.sent.length, 3, "past the allowance, the rest wait");
  assert.equal(Number((w.db.prepare("select count(*) as n from mail_send_peers").get() as { n: number }).n), 0, "seat mail's daily count is untouched");
  w.travel(86_401);
  await w.tick();
  assert.equal(w.sent.length, 4, "and go once there is room");
});

test("an address gets so many updates a day, and the rest wait for the next day", async () => {
  const w = world();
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

test("a send that may have failed is tried again where the provider drops repeats, never twice where it does not, and never after a refusal", async () => {
  const w = world();
  const h = w.hire("ana@example.com");
  h.pay();
  w.fail(new ProviderError("The mail provider answered 503.", 503, false));
  for (let i = 0; i < 4; i++) await w.tick();
  assert.equal(w.notices.held(h.quoteId)!.state, "quoted");
  w.fail(null);
  await w.tick();
  assert.equal(w.sent.length, 1, "the fifth try goes through, under the same idempotency key");
  const g = w.hire("bo@example.com");
  g.pay();
  w.fail(new ProviderError("The mail provider answered 503.", 503, false));
  for (let i = 0; i < 5; i++) await w.tick();
  assert.deepEqual([w.notices.held(g.quoteId)!.state, w.notices.held(g.quoteId)!.sealed], ["dropped", false], "given up after five");

  const refused = w.hire("cy@example.com");
  refused.pay();
  w.fail(new ProviderError("The mail provider answered 422.", 422, true));
  await w.tick();
  assert.deepEqual([w.notices.held(refused.quoteId)!.state, w.notices.held(refused.quoteId)!.sealed], ["dropped", false], "a refusal is final at once");

  const mailgun = world({ dedupes: false });
  const m = mailgun.hire("ana@example.com");
  m.pay();
  mailgun.fail(new ProviderError("The mail provider could not be reached (socket hang up).", null, false));
  await mailgun.tick();
  assert.equal(mailgun.notices.held(m.quoteId)!.state, "confirming", "an email that may have gone counts as sent");
  mailgun.fail(null);
  await mailgun.tick();
  assert.equal(mailgun.sent.length, 0, "and is never sent a second time");
});

test("a quote that is never paid keeps its address only until its quote is long over, and an address on the desk's own domain is refused", async () => {
  const w = world();
  const h = w.hire("ana@example.com");
  w.travel(3_600 + 3_600 + 1);
  await w.tick();
  assert.equal(w.notices.held(h.quoteId), null);
  for (const bad of ["not an address", `seat-1-abc@${DOMAIN}`, `no-reply@${DOMAIN}`]) assert.throws(() => w.notices.check(bad, W1), (e: Error & { code?: string }) => e.code === "bad_request", bad);
});

test("a provider's 429 holds every send for as long as it asks, counts against no try, and sends in a pass are spaced", async () => {
  const w = world();
  const hires = ["a@example.com", "b@example.com", "c@example.com"].map((a, i) => w.hire(a, { wallet: `0x${String(i).padStart(40, "c")}` }));
  for (const h of hires) h.pay();
  w.fail(new ProviderError("The mail provider answered 429.", 429, true, 120));
  for (let i = 0; i < 8; i++) await w.tick();
  assert.deepEqual(hires.map((h) => w.notices.held(h.quoteId)!.state), ["quoted", "quoted", "quoted"], "nothing is dropped, however many passes");
  w.fail(null);
  await w.tick();
  assert.equal(w.sent.length, 0, "and nothing goes before the wait is over");
  w.travel(121);
  await w.tick();
  assert.equal(w.sent.length, 3, "then every link goes");
  assert.deepEqual(w.paces, [500, 500], "spaced within the pass");

  const bare = world();
  const h = bare.hire("ana@example.com");
  h.pay();
  bare.fail(new ProviderError("The mail provider answered 429.", 429, true));
  await bare.tick();
  bare.fail(null);
  bare.travel(59);
  await bare.tick();
  assert.equal(bare.sent.length, 0, "a 429 that names no wait holds for a minute");
  bare.travel(2);
  await bare.tick();
  assert.equal(bare.sent.length, 1);
});

test("links to confirm leave a share of the day's allowance to the emails that say a hire is done", async () => {
  const w = world({ perDay: 4 });
  const first = w.hire("ana@example.com");
  first.pay();
  await w.tick();
  w.notices.confirm(w.linkOf(w.sent[0]!, "confirm"));
  for (const a of ["b@example.com", "c@example.com", "d@example.com", "e@example.com"]) w.hire(a, { wallet: `0x${a[0]!.repeat(40)}` }).pay();
  await w.tick();
  assert.equal(w.sent.filter((m) => m.subject.startsWith("Confirm")).length, 3, "a flood of new hires takes no more than its share");
  first.move("delivered");
  await w.tick();
  assert.equal(w.sent.at(-1)!.subject, "Your report is ready", "and the report's email still goes the same day");
});

test("an email that is due waits for room past the usual window, up to its limit, and is deleted after", async () => {
  const w = world();
  const h = w.hire("ana@example.com");
  h.pay();
  await w.tick();
  w.notices.confirm(w.linkOf(w.sent[0]!, "confirm"));
  w.fail(new ProviderError("The mail provider answered 429.", 429, true, 5 * 86_400));
  h.move("delivered");
  await w.tick();
  h.move("paid");
  await w.tick();
  w.fail(null);
  w.travel(NOTICE_WINDOW + 86_400);
  await w.tick();
  assert.deepEqual([w.notices.held(h.quoteId)!.state, w.notices.held(h.quoteId)!.sealed], ["confirmed", true], "kept past the usual window while it is due");
  w.travel(86_400 + 1);
  await w.tick();
  assert.equal(w.sent.at(-1)!.subject, "Your report is ready");

  const late = world();
  const g = late.hire("ana@example.com");
  g.pay();
  await late.tick();
  late.notices.confirm(late.linkOf(late.sent[0]!, "confirm"));
  late.fail(new ProviderError("The mail provider answered 429.", 429, true, 30 * 86_400));
  g.move("delivered");
  g.move("paid");
  await late.tick();
  late.travel(NOTICE_LIMIT + 1);
  await late.tick();
  assert.equal(late.notices.held(g.quoteId), null, "and deleted once its limit is past");
});

test("what is due is deleted even while the desk's mail is off", async () => {
  const w = world({ mailOn: false });
  const h = w.hire("ana@example.com");
  w.travel(2 * 3_600 + 1);
  await w.tick();
  assert.equal(w.notices.held(h.quoteId), null);
});

test("forgetting a store's requests, as a restore or a desk turned off does, keeps every stop", async () => {
  const w = world();
  const h = w.hire("ana@example.com");
  h.pay();
  await w.tick();
  w.notices.stop(w.linkOf(w.sent[0]!, "stop"));
  w.hire("bo@example.com");
  assert.equal(forgetNotices(w.db), 2);
  assert.deepEqual([w.notices.held(h.quoteId), Number((w.db.prepare("select count(*) as n from notice_log").get() as { n: number }).n)], [null, 0]);
  assert.equal(w.mail.senders.blocked(w.mail.senders.hash("ana@example.com"), "notices"), true, "the stop stays");
  assert.equal(forgetNotices(new DatabaseSync(":memory:")), 0, "a store that never had updates is left as it is");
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
