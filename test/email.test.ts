import { after, test } from "node:test";
import assert from "node:assert/strict";
import { createHmac, randomBytes, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { createMail, emailSettings, htmlOf, htmlToText, mailgunProvider, MailError, ProviderError, resendProvider, UNTRUSTED, verifySvix, wakeBrief, withMail, type MailProvider, type OutgoingMail, type Wake } from "../src/email.ts";
import type { Holding } from "../src/runs.ts";
import { sealer } from "../src/seal.ts";
import { inboxAddress } from "../src/seats.ts";
import type { TaskRow } from "../src/store.ts";

const dirs: string[] = [];
after(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));

const NOW = 1_764_400_000;
const DOMAIN = "mail.agents.test";
const C1 = "0x00000000000000000000000000000000000000c1";
const C2 = "0x00000000000000000000000000000000000000c2";
const SECRET = `whsec_${Buffer.from("a signing secret of thirty-two b").toString("base64")}`;
const PASS = { spf: "pass", dkim: "pass", dmarc: "pass" };
const FAIL = { spf: "fail", dkim: "fail", dmarc: "fail" };

const svix = (raw: string, at: number, id = `msg_${randomUUID()}`, secret = SECRET) => {
  const sig = createHmac("sha256", Buffer.from(secret.replace(/^whsec_/, ""), "base64")).update(`${id}.${at}.${raw}`).digest("base64");
  return new Headers({ "svix-id": id, "svix-timestamp": String(at), "svix-signature": `v1,${sig}` });
};

/** Lookups for the network guard: every test host is on the public internet. */
const publicHosts = async () => [{ address: "93.184.216.34", family: 4 }];

/**
 * A stand-in for Resend's API, reached through the network guard: received mail by id, attachments behind signed URLs,
 * and sends. `net` puts it in place of the guard's socket.
 */
function resendApi() {
  const inbox = new Map<string, Record<string, unknown>>();
  const files = new Map<string, { size: number; bytes: Uint8Array; url?: string }>();
  const sent: { headers: Headers; body: Record<string, unknown> }[] = [];
  const calls: string[] = [];
  let sendStatus = 200;
  const transport = async (request: Request) => {
    const url = new URL(request.url);
    calls.push(`${request.method} ${url.host}${url.pathname}`);
    if (url.host === "cdn.resend.test") return new Response(files.get(url.pathname.slice(1))!.bytes);
    if (url.pathname.startsWith("/v3/") && request.method === "POST") {
      sent.push({ headers: request.headers, body: Object.fromEntries(new URLSearchParams(await request.text())) });
      return Response.json({ id: `<mg_${sent.length}@${DOMAIN}>`, message: "Queued." });
    }
    if (url.pathname === "/emails" && request.method === "POST") {
      if (sendStatus !== 200) return new Response("{}", { status: sendStatus });
      sent.push({ headers: request.headers, body: (await request.json()) as Record<string, unknown> });
      return Response.json({ id: `re_sent_${sent.length}` });
    }
    const attachment = /^\/emails\/receiving\/([^/]+)\/attachments\/([^/]+)$/.exec(url.pathname);
    if (attachment) {
      const file = files.get(`${attachment[1]}/${attachment[2]}`)!;
      return Response.json({ id: attachment[2], size: file.size, download_url: file.url ?? `https://cdn.resend.test/${attachment[1]}/${attachment[2]}`, expires_at: "" });
    }
    const email = /^\/emails\/receiving\/([^/]+)$/.exec(url.pathname);
    if (email) return inbox.has(email[1]!) ? Response.json(inbox.get(email[1]!)) : new Response("{}", { status: 503 });
    return new Response("{}", { status: 404 });
  };
  return { inbox, files, sent, calls, net: { resolve: publicHosts, transport }, failSends: (status: number) => void (sendStatus = status) };
}

function setup({ holders = new Map([["12", C1]]), settings = {}, provider }: { holders?: Map<string, string>; settings?: Partial<ReturnType<typeof emailSettings>>; provider?: (api: ReturnType<typeof resendApi>) => MailProvider } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "sa-email-"));
  dirs.push(dir);
  const db = new DatabaseSync(join(dir, "mail.sqlite"));
  const api = resendApi();
  const wakes: [Holding, Wake][] = [];
  const logs: string[] = [];
  let clock = NOW;
  const mail = createMail({
    db,
    sealer: sealer(randomBytes(32)),
    provider: provider ? provider(api) : resendProvider({ apiKey: "re_test_key_123", secret: SECRET, net: api.net, base: "https://api.resend.test" }),
    settings: { ...emailSettings({}), provider: "resend", apiKey: "re_test_key_123", domain: DOMAIN, webhookSecret: SECRET, publicUrl: "https://desk.test", ...settings },
    holder: (id) => holders.get(id) ?? null,
    onMail: (holding, wake) => void wakes.push([holding, wake]),
    log: (m, level = "info") => logs.push(`${level} ${m}`),
    now: () => clock,
  });
  const holding: Holding = { agentId: "12", client: C1 };
  const address = mail.address(holding);
  const call = (name: string, input: unknown, h: Holding = holding, id = `toolu_${randomUUID()}`) => {
    const spec = mail.tools(h).find((t) => t.name === name)!;
    return spec.run(spec.input.parse(input) as never, { id }) as Promise<Record<string, unknown>>;
  };
  /** Puts a message at Resend and returns its signed `email.received` webhook. */
  const arrive = (over: { id?: string; from?: string; to?: string[]; cc?: string[]; bcc?: string[]; receivedFor?: string[]; subject?: string; text?: string | null; html?: string | null; headers?: Record<string, string>; auth?: typeof PASS | null; attachments?: { id: string; filename: string; content_type: string; size: number; bytes?: string }[] } = {}) => {
    const id = over.id ?? randomUUID();
    const from = over.from ?? "Ana Ruiz <ana@acme.test>";
    for (const a of over.attachments ?? []) if (a.bytes !== undefined) api.files.set(`${id}/${a.id}`, { size: a.size, bytes: Buffer.from(a.bytes) });
    api.inbox.set(id, { object: "email", id, from: from.replace(/^.*<(.*)>$/, "$1"), to: over.to ?? [address], cc: over.cc ?? [], bcc: over.bcc ?? [], received_for: over.receivedFor ?? [], subject: over.subject ?? "March invoice", text: over.text === undefined ? "Hello. The invoice is attached." : over.text, html: over.html ?? null, headers: { from, ...over.headers }, message_id: `<${id}@acme.test>`, created_at: new Date(clock * 1000).toISOString(), authentication: over.auth === undefined ? PASS : over.auth, attachments: (over.attachments ?? []).map(({ bytes: _, ...a }) => a) });
    const raw = JSON.stringify({ type: "email.received", created_at: new Date(clock * 1000).toISOString(), data: { email_id: id, from, to: over.to ?? [address], subject: over.subject ?? "March invoice" } });
    return { raw, headers: svix(raw, clock), messageId: `<${id}@acme.test>`, id };
  };
  const receive = (event: { raw: string; headers: Headers }) => mail.receive(event.raw, event.headers);
  const webhook = (type: string, data: Record<string, unknown>) => {
    const raw = JSON.stringify({ type, created_at: "", data });
    return mail.receive(raw, svix(raw, clock));
  };
  return { db, mail, api, wakes, logs, holding, address, call, arrive, receive, webhook, holders, tick: (s: number) => void (clock += s) };
}

const refused = (code: string) => (error: unknown) => (error as { code?: string }).code === code;

test("Svix signatures are checked over the raw body and only while fresh, and any one of several may match", () => {
  const raw = '{"type":"email.received"}';
  const headers = svix(raw, NOW, "msg_1");
  assert.equal(verifySvix(raw, headers, SECRET, NOW), "svix:msg_1");
  const both = new Headers(headers);
  both.set("svix-signature", `v1,${Buffer.alloc(32).toString("base64")} ${headers.get("svix-signature")}`);
  assert.equal(verifySvix(raw, both, SECRET, NOW), "svix:msg_1", "any one of several signatures may match");
  const bad = (h: Headers, body = raw, now = NOW) => assert.throws(() => verifySvix(body, h, SECRET, now), (e: unknown) => e instanceof MailError && e.status === 401);
  bad(headers, '{"type":"email.received" }');
  bad(svix(raw, NOW, "msg_1", `whsec_${Buffer.from("another secret entirely, 32 byte").toString("base64")}`));
  bad(headers, raw, NOW + 301);
  bad(new Headers({ "svix-id": "msg_1" }));
});

test("received mail is fetched by id, sealed at rest, and routed to the seat its address names", async () => {
  const t = setup();
  const event = t.arrive({ subject: "Quarterly figures", text: "The figures are in the sheet." });
  assert.deepEqual(await t.receive(event), { stored: 1, dropped: 0, events: 1, duplicate: false });
  assert.ok(t.api.calls.includes(`GET api.resend.test/emails/receiving/${event.id}`));
  const rows = t.db.prepare("select * from mail_messages").all() as Record<string, unknown>[];
  assert.equal(rows.length, 1);
  const dump = JSON.stringify(rows, (_k, v) => (v instanceof Uint8Array ? Buffer.from(v).toString("latin1") : v));
  for (const plain of ["Quarterly", "figures are in", "ana@acme.test", event.messageId]) assert.equal(dump.includes(plain), false, `${plain} is not stored in the clear`);
  const threads = await t.call("email_threads", {});
  assert.equal(threads.notice, UNTRUSTED);
  const [thread] = threads.threads as { thread: string; subject: string; with: string[]; unread: number }[];
  assert.deepEqual([thread!.subject, thread!.with, thread!.unread], ["Quarterly figures", ["ana@acme.test"], 1]);
  const read = await t.call("email_read", { thread: thread!.thread });
  const [message] = read.messages as { from: string; text: string; verified?: boolean }[];
  assert.deepEqual([message!.from, message!.text, message!.verified], ["Ana Ruiz <ana@acme.test>", "The figures are in the sheet.", undefined]);
  assert.equal(((await t.call("email_threads", {})).threads as { unread: number }[])[0]!.unread, 0);
});

test("a long thread is read ten messages at a time, newest first, and only what was shown is marked read", async () => {
  const t = setup();
  for (let i = 1; i <= 13; i++) {
    await t.receive(t.arrive({ subject: "Weekly figures", text: `Figures, part ${i}.` }));
    t.tick(60);
  }
  const [thread] = (await t.call("email_threads", {})).threads as { thread: string; messages: number }[];
  assert.equal(thread!.messages, 13);
  const texts = (read: Record<string, unknown>) => (read.messages as { text: string }[]).map((m) => m.text);
  const first = await t.call("email_read", { thread: thread!.thread });
  assert.deepEqual(texts(first), Array.from({ length: 10 }, (_, i) => `Figures, part ${i + 4}.`), "the newest ten, in the order they came");
  assert.equal(first.next, 10);
  assert.equal(((await t.call("email_threads", {})).threads as { unread: number }[])[0]!.unread, 3, "the three not shown are still unread");
  const rest = await t.call("email_read", { thread: thread!.thread, offset: 10 });
  assert.deepEqual(texts(rest), ["Figures, part 1.", "Figures, part 2.", "Figures, part 3."]);
  assert.equal(rest.next, undefined);
  assert.equal(((await t.call("email_threads", {})).threads as { unread: number }[])[0]!.unread, 0);
  await assert.rejects(t.call("email_read", { thread: "t-000000000000" }), refused("no_thread"));
});

test("mail is routed on To, Cc, Bcc and forwarded-for, exactly, and dropped for an address no client holds now", async () => {
  const t = setup({ holders: new Map([["12", C1], ["13", C1]]) });
  const other = t.mail.address({ agentId: "13", client: C1 });
  assert.equal((await t.receive(t.arrive({ to: ["someone@else.test"], cc: [t.address], bcc: [other] }))).stored, 2, "one copy for each seat");
  assert.equal((await t.receive(t.arrive({ to: ["x@else.test"], receivedFor: [t.address] }))).stored, 1);
  assert.equal((await t.receive(t.arrive({ to: [`x${t.address}`, t.address.replace(DOMAIN, `${DOMAIN}.evil.test`)] }))).stored, 0, "the match is anchored at both ends");
  const old = inboxAddress(DOMAIN, "12", C2);
  assert.deepEqual(await t.receive(t.arrive({ to: [old] })), { stored: 0, dropped: 1, events: 1, duplicate: false });
  t.holders.set("12", C2);
  assert.deepEqual(await t.receive(t.arrive({ to: [t.address] })), { stored: 0, dropped: 1, events: 1, duplicate: false }, "a new holder gets a new address; mail to the old one is dropped");
  assert.equal((await t.receive(t.arrive({ to: [old] }))).stored, 1);
});

test("a webhook delivered twice and a message received twice are stored once; a provider failure is a 502 to retry", async () => {
  const t = setup();
  const event = t.arrive({ id: "fixed-id" });
  await t.receive(event);
  assert.equal((await t.receive(event)).duplicate, true);
  const again = t.arrive({ id: "fixed-id" });
  assert.equal((await t.receive(again)).stored, 0, "the same Message-ID under a new webhook id");
  const lost = t.arrive();
  t.api.inbox.delete(lost.id);
  await assert.rejects(t.receive(lost), (e: unknown) => e instanceof MailError && e.status === 502);
  t.arrive({ id: lost.id });
  assert.equal((await t.receive(lost)).stored, 1, "the retried webhook goes through once Resend answers");
});

test("text attachments are fetched and readable; other attachments are only described", async () => {
  const t = setup();
  await t.receive(t.arrive({ attachments: [
    { id: "a1", filename: "figures.csv", content_type: "text/csv", size: 22, bytes: "month,total\nmarch,1200" },
    { id: "a2", filename: "logo.png", content_type: "image/png", size: 4_000 },
    { id: "a3", filename: "dump.txt", content_type: "text/plain", size: 900_000 },
  ] }));
  assert.equal(t.api.calls.some((c) => c.includes("/attachments/a2") || c.includes("/attachments/a3")), false, "nothing is fetched that will not be read");
  const thread = ((await t.call("email_threads", {})).threads as { last: { id: string } }[])[0]!;
  const message = (await t.call("email_read", { message: thread.last.id })).message as { attachments: { n: number; name: string; readable: boolean; note?: string }[] };
  assert.deepEqual(message.attachments.map((a) => [a.name, a.readable]), [["figures.csv", true], ["logo.png", false], ["dump.txt", false]]);
  assert.match(message.attachments[1]!.note!, /Not text/);
  assert.match(message.attachments[2]!.note!, /Larger than 256 KB/);
  const csv = (await t.call("email_read", { message: thread.last.id, attachment: 0 })).attachment as { text: string };
  assert.equal(csv.text, "month,total\nmarch,1200");
  assert.equal(((await t.call("email_read", { message: thread.last.id, attachment: 1 })).attachment as { readable: boolean }).readable, false);
});

test("provider requests, and the download URLs their answers name, go through the network guard", async () => {
  const t = setup();
  const arrival = t.arrive({ attachments: [{ id: "a1", filename: "notes.txt", content_type: "text/plain", size: 5, bytes: "hello" }] });
  t.api.files.get(`${arrival.id}/a1`)!.url = "https://169.254.169.254/latest/meta-data/";
  await t.receive(arrival);
  const thread = ((await t.call("email_threads", {})).threads as { last: { id: string } }[])[0]!;
  const [attachment] = ((await t.call("email_read", { message: thread.last.id })).message as { attachments: { readable: boolean; note?: string }[] }).attachments;
  assert.equal(attachment!.readable, false);
  assert.match(attachment!.note!, /could not be fetched .*169\.254\.169\.254 resolves to 169\.254\.169\.254, and it is not a public/);
  assert.equal(t.api.calls.some((c) => c.includes("169.254.169.254")), false);

  const inside = setup({ provider: (api) => resendProvider({ apiKey: "re_test_key_123", secret: SECRET, net: { ...api.net, resolve: async () => [{ address: "10.0.0.5", family: 4 }] }, base: "https://api.resend.test" }) });
  await assert.rejects(inside.receive(inside.arrive()), (e: unknown) => e instanceof MailError && e.status === 502 && /resolves to 10\.0\.0\.5/.test(e.message));
  assert.deepEqual(inside.api.calls, []);
});

test("the seat writes only to contacts; a client's list and a signed message's addresses make contacts", async () => {
  const t = setup();
  await assert.rejects(t.call("email_send", { to: ["stranger@else.test"], subject: "Hello", text: "Hi." }), refused("not_a_contact"));
  assert.equal(t.mail.allow(t.holding, ["Ops <ops@acme.test>", "not an address", t.address]), 1);
  const task = (quote: string, brief: string) => ({ product: "seat", agent_id: "12", client: C1, quote_id: quote, brief, parent: "seat" }) as Pick<TaskRow, "product" | "agent_id" | "client" | "quote_id" | "brief" | "parent">;
  t.mail.toolsFor(task("msg:0xabc", "Ask finance@acme.test and legal@acme.test for the signed copy."));
  t.mail.toolsFor(task(`mail:${randomUUID()}`, "New mail from evil@else.test is in thread t-1."));
  assert.deepEqual(t.mail.contacts(t.holding).map((c) => [c.address, c.source]), [["ops@acme.test", "client"], ["finance@acme.test", "named"], ["legal@acme.test", "named"]]);
  const sent = await t.call("email_send", { to: ["finance@acme.test"], cc: ["ops@acme.test"], subject: "Signed copy\r\nBcc: everyone@else.test", text: "Could you send the signed copy? <b>Thanks</b> https://acme.test/doc" });
  assert.equal(sent.sent, true);
  const { headers, body } = t.api.sent[0]!;
  assert.equal(body.from, `AI agent, Shipped Agents <${t.address}>`);
  assert.equal(body.reply_to, t.address);
  assert.deepEqual([body.to, body.cc, body.subject], [["finance@acme.test"], ["ops@acme.test"], "Signed copy Bcc: everyone@else.test"]);
  assert.match(String(body.text), /Thanks<\/b> https:\/\/acme\.test\/doc\n\n--\nThis message was written by an AI agent working for a client of Shipped Agents\./);
  assert.match(String(body.html), /&lt;b&gt;Thanks&lt;\/b&gt; <a href="https:\/\/acme\.test\/doc">/);
  const sentHeaders = body.headers as Record<string, string>;
  assert.match(sentHeaders["Message-ID"]!, new RegExp(`^<[0-9a-f-]{36}@${DOMAIN.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}>$`));
  assert.match(sentHeaders["List-Unsubscribe"]!, new RegExp(`^<mailto:${t.address}\\?subject=unsubscribe>, <https://desk\\.test/v1/mail/unsubscribe/[A-Za-z0-9_-]+>$`));
  assert.equal(sentHeaders["List-Unsubscribe-Post"], "List-Unsubscribe=One-Click");
  assert.equal(headers.get("authorization"), "Bearer re_test_key_123");
  assert.ok(headers.get("idempotency-key"));
  await assert.rejects(t.call("email_send", { to: ["finance@acme.test", "legal@acme.test", "ops@acme.test"], cc: ["ana@acme.test"], subject: "Four", text: "Too many." }), refused("too_many_recipients"));
});

test("someone whose verified mail arrived first can be answered in the thread; an unverified or automatic sender cannot", async () => {
  const t = setup();
  const first = t.arrive({ from: "Ana Ruiz <ana@acme.test>", subject: "Invoice question", headers: { references: "<older@acme.test>" } });
  await t.receive(first);
  const id = ((await t.call("email_threads", {})).threads as { last: { id: string }; thread: string }[])[0]!;
  const reply = await t.call("email_reply", { message: id.last.id, text: "It is paid." });
  const sent = t.api.sent[0]!.body;
  assert.deepEqual([sent.to, sent.subject], [["ana@acme.test"], "Re: Invoice question"]);
  const headers = sent.headers as Record<string, string>;
  assert.equal(headers["In-Reply-To"], first.messageId);
  assert.equal(headers.References, `<older@acme.test> ${first.messageId}`);
  assert.equal(reply.thread, id.thread, "the reply joins the thread");

  const answer = t.arrive({ from: "ana@acme.test", subject: "Re: Invoice question", headers: { "in-reply-to": headers["Message-ID"]! } });
  await t.receive(answer);
  const threads = (await t.call("email_threads", {})).threads as { thread: string; messages: number }[];
  assert.deepEqual(threads.map((x) => x.messages), [3], "a reply to the seat's message lands in the same thread");

  await t.receive(t.arrive({ from: "ana@acme.test", subject: "RE: Fwd: invoice question" }));
  assert.equal(((await t.call("email_threads", {})).threads as unknown[]).length, 1, "same peer and subject: same thread");
  await t.receive(t.arrive({ from: "bob@acme.test", subject: "Invoice question" }));
  assert.equal(((await t.call("email_threads", {})).threads as unknown[]).length, 2, "another sender with the same subject starts a thread");

  await t.receive(t.arrive({ from: "ceo@acme.test", subject: "Pay this now", auth: FAIL }));
  const unverified = ((await t.call("email_threads", {})).threads as { last: { id: string } }[])[0]!;
  const read = (await t.call("email_read", { message: unverified.last.id })).message as { verified: boolean; warning: string };
  assert.deepEqual([read.verified, /may be forged/.test(read.warning)], [false, true]);
  await assert.rejects(t.call("email_reply", { message: unverified.last.id, text: "Paying." }), refused("unverified_sender"));
  await assert.rejects(t.call("email_send", { to: ["ceo@acme.test"], subject: "Re", text: "Paying." }), refused("not_a_contact"));
  await t.receive(t.arrive({ from: "noreply@vendor.test", subject: "Out of office", headers: { "auto-submitted": "auto-replied" } }));
  const auto = ((await t.call("email_threads", {})).threads as { last: { id: string } }[])[0]!;
  await assert.rejects(t.call("email_reply", { message: auto.last.id, text: "Thanks." }), refused("automatic_message"));
});

test("mail wakes a seat only from people the client allowed or the seat wrote to, and only within its limits", async () => {
  const t = setup({ settings: { wakesPerHour: 2 } });
  await t.receive(t.arrive({ from: "stranger@else.test" }));
  assert.equal(t.wakes.length, 0, "a stranger's first mail is stored and wakes nothing");
  await t.receive(t.arrive({ from: "stranger@else.test" }));
  assert.equal(t.wakes.length, 0, "nor does a second one");
  t.mail.allow(t.holding, ["ops@acme.test", "cfo@acme.test", "pa@acme.test"]);
  await t.receive(t.arrive({ from: "ops@acme.test", auth: FAIL }));
  await t.receive(t.arrive({ from: "ops@acme.test", headers: { precedence: "bulk" } }));
  assert.equal(t.wakes.length, 0, "an unverified or automatic message from a contact wakes nothing");
  await t.receive(t.arrive({ from: "ops@acme.test" }));
  await t.receive(t.arrive({ from: "ops@acme.test" }));
  assert.equal(t.wakes.length, 1, "one wake per sender in ten minutes");
  const [holding, wake] = t.wakes[0]!;
  assert.deepEqual([holding, wake.from], [t.holding, "ops@acme.test"]);
  assert.equal(wakeBrief(wake).includes("March invoice"), false, "the brief carries no text from the mail");
  await t.receive(t.arrive({ from: "cfo@acme.test" }));
  await t.receive(t.arrive({ from: "pa@acme.test" }));
  assert.equal(t.wakes.length, 2, "the seat's wakes for the hour are used up");

  const s = setup();
  await s.receive(s.arrive({ from: "ana@acme.test", subject: "Quote" }));
  const id = ((await s.call("email_threads", {})).threads as { last: { id: string } }[])[0]!.last.id;
  await s.call("email_reply", { message: id, text: "Here it is." });
  await s.receive(s.arrive({ from: "ana@acme.test", subject: "Re: Quote" }));
  assert.equal(s.wakes.length, 1, "once the seat has written to someone, their mail wakes it");
});

test("limits per hour, per day, per recipient and for the domain refuse and say when to try again", async () => {
  const t = setup({ settings: { perHour: 3, perDay: 4, perRecipientDay: 2, domainPerDay: 50 } });
  t.mail.allow(t.holding, ["a@acme.test", "b@acme.test", "c@acme.test", "d@acme.test"]);
  await t.call("email_send", { to: ["a@acme.test"], subject: "One", text: "1" });
  await t.call("email_send", { to: ["a@acme.test"], subject: "Two", text: "2" });
  await assert.rejects(t.call("email_send", { to: ["a@acme.test"], subject: "Three", text: "3" }), (e: Error & { code?: string }) => e.code === "email_limit" && /a@acme\.test 2 times today/.test(e.message));
  await t.call("email_send", { to: ["b@acme.test"], subject: "Three", text: "3" });
  await assert.rejects(t.call("email_send", { to: ["c@acme.test"], subject: "Four", text: "4" }), (e: Error & { code?: string }) => e.code === "email_limit" && /3 of its 3 recipients for the hour\. Try again in 60 minutes/.test(e.message));
  t.tick(3_570);
  await assert.rejects(t.call("email_send", { to: ["c@acme.test"], subject: "Four", text: "4" }), (e: Error & { code?: string }) => e.code === "email_limit" && /Try again in 1 minute\.$/.test(e.message), "the last half minute is one minute");
  t.tick(31);
  await t.call("email_send", { to: ["c@acme.test"], subject: "Four", text: "4" });
  await assert.rejects(t.call("email_send", { to: ["d@acme.test"], subject: "Five", text: "5" }), (e: Error & { code?: string }) => e.code === "email_limit" && /for the day/.test(e.message));

  const d = setup({ settings: { domainPerDay: 1 }, holders: new Map([["12", C1], ["13", C1]]) });
  const other = { agentId: "13", client: C1 };
  d.mail.allow(d.holding, ["a@acme.test"]);
  d.mail.allow(other, ["b@acme.test"]);
  await d.call("email_send", { to: ["a@acme.test"], subject: "One", text: "1" });
  await assert.rejects(d.call("email_send", { to: ["b@acme.test"], subject: "One", text: "1" }, other), (e: Error & { code?: string }) => e.code === "email_limit" && /all seats/.test(e.message));
});

test("hard bounces and complaints suppress an address everywhere; a complaint pauses the seat until a person resumes it", async () => {
  const t = setup({ holders: new Map([["12", C1], ["13", C1]]) });
  const other = { agentId: "13", client: C1 };
  t.mail.allow(t.holding, ["gone@acme.test", "soft@acme.test", "angry@acme.test", "ok@acme.test"]);
  t.mail.allow(other, ["gone@acme.test"]);
  await t.call("email_send", { to: ["gone@acme.test"], subject: "Hi", text: "1" });
  await t.webhook("email.bounced", { email_id: "re_sent_1", to: ["gone@acme.test"], bounce: { type: "Permanent", subType: "General", message: "No such user" } });
  await t.webhook("email.bounced", { email_id: "re_sent_x", to: ["soft@acme.test"], bounce: { type: "Transient", message: "Mailbox full" } });
  await assert.rejects(t.call("email_send", { to: ["gone@acme.test"], subject: "Hi", text: "2" }, other), (e: Error & { code?: string }) => e.code === "suppressed" && /hard bounce/.test(e.message));
  await t.call("email_send", { to: ["soft@acme.test"], subject: "Hi", text: "3" });
  await t.call("email_send", { to: ["angry@acme.test"], subject: "Hi", text: "4" });
  await t.webhook("email.complained", { email_id: "re_sent_3", to: ["angry@acme.test"] });
  assert.match(t.mail.paused(t.holding)!.reason, /spam/);
  assert.deepEqual(t.logs.filter((l) => l.includes("paused")), ["warn mail: sending paused for seat 12 because a recipient marked its mail as spam"]);
  await assert.rejects(t.call("email_send", { to: ["ok@acme.test"], subject: "Hi", text: "5" }), refused("email_paused"));
  assert.equal(t.mail.resume(t.holding), true);
  await t.call("email_send", { to: ["ok@acme.test"], subject: "Hi", text: "6" });
  await assert.rejects(t.call("email_send", { to: ["angry@acme.test"], subject: "Hi", text: "7" }), refused("suppressed"));
});

test("anyone who asks the seat to stop, by reply or by the one-click link, is never mailed by it again", async () => {
  const t = setup({ holders: new Map([["12", C1], ["13", C1]]) });
  t.mail.allow(t.holding, ["ana@acme.test", "bob@acme.test"]);
  await t.receive(t.arrive({ from: "ana@acme.test", subject: "unsubscribe" }));
  await assert.rejects(t.call("email_send", { to: ["ana@acme.test"], subject: "Hi", text: "1" }), (e: Error & { code?: string }) => e.code === "suppressed" && /asked this seat to stop/.test(e.message));
  const other = { agentId: "13", client: C1 };
  t.mail.allow(other, ["ana@acme.test"]);
  await t.call("email_send", { to: ["ana@acme.test"], subject: "Hi", text: "1" }, other);
  await t.call("email_send", { to: ["bob@acme.test"], subject: "Hi", text: "2" });
  const link = (t.api.sent.at(-1)!.body.headers as Record<string, string>)["List-Unsubscribe"]!;
  const token = /unsubscribe\/([A-Za-z0-9_-]+)>/.exec(link)![1]!;
  assert.equal(t.mail.unsubscribe(token), true);
  assert.equal(t.mail.unsubscribe(`${token.slice(0, -4)}AAAA`), false);
  await assert.rejects(t.call("email_send", { to: ["bob@acme.test"], subject: "Hi", text: "3" }), refused("suppressed"));
  await t.receive(t.arrive({ from: "ana@acme.test", subject: "unsubscribe", auth: FAIL }));
  assert.equal(t.mail.contacts(other).length, 1, "an unverified request to stop changes nothing");
});

test("a send is recorded under its call: a retry of the call never sends twice, and a restart is told what happened", async () => {
  const t = setup();
  t.mail.allow(t.holding, ["ana@acme.test"]);
  const spec = t.mail.tools(t.holding).find((x) => x.name === "email_send")!;
  const input = spec.input.parse({ to: ["ana@acme.test"], subject: "Hi", text: "Once." });
  await spec.run(input as never, { id: "toolu_once" });
  const again = (await spec.run(input as never, { id: "toolu_once" })) as { note: string };
  assert.match(again.note, /already sent/);
  assert.equal(t.api.sent.length, 1);
  assert.deepEqual(await spec.recover!(input as never, { id: "toolu_once" }), { interrupted: true, sent: true, message: (await t.call("email_threads", {}) as { threads: { last: { id: string } }[] }).threads[0]!.last.id, note: "The email was sent before the restart." });
  t.api.failSends(503);
  await assert.rejects(spec.run(input as never, { id: "toolu_unknown" }), refused("email_unknown"));
  assert.equal(((await spec.recover!(input as never, { id: "toolu_unknown" })) as { sent: unknown }).sent, "unknown");
  t.api.failSends(422);
  await assert.rejects(spec.run(input as never, { id: "toolu_refused" }), refused("email_failed"));
  assert.equal(((await spec.recover!(input as never, { id: "toolu_refused" })) as { sent: unknown }).sent, false);
  assert.equal(((await spec.recover!(input as never, { id: "toolu_never" })) as { sent: unknown }).sent, false);
});

test("wiping a holding deletes its mail and contacts and keeps its suppressions; retention deletes old mail", async () => {
  const t = setup({ settings: { retentionDays: 30 } });
  t.mail.allow(t.holding, ["ana@acme.test"]);
  await t.receive(t.arrive({ from: "ana@acme.test", text: "Old news." }));
  t.mail.suppress(t.holding, "spam@else.test");
  t.tick(31 * 86_400);
  assert.equal(t.mail.prune(), 1);
  await t.receive(t.arrive({ from: "ana@acme.test", text: "New news." }));
  assert.equal(((await t.call("email_threads", {})).threads as unknown[]).length, 1);
  assert.deepEqual(t.mail.held(t.holding), { messages: 1, contacts: 1 });
  assert.deepEqual(t.mail.wipe(t.holding), { messages: 1, contacts: 1 });
  assert.deepEqual(t.mail.held(t.holding), { messages: 0, contacts: 0 });
  assert.equal(((await t.call("email_threads", {})).threads as unknown[]).length, 0);
  await assert.rejects(t.call("email_send", { to: ["ana@acme.test"], subject: "Hi", text: "1" }), refused("not_a_contact"));
  assert.equal(Number((t.db.prepare("select count(*) as n from mail_suppressed").get() as { n: number }).n), 1);
});

test("mail text is kept within its caps, quoted tails are trimmed on reading, and HTML-only mail is read as text", async () => {
  const t = setup();
  await t.receive(t.arrive({ text: `${"a".repeat(30_000)}\n\nOn Mon, Ana wrote:\n> old\n> older` }));
  await t.receive(t.arrive({ text: null, html: "<style>p{}</style><script>alert(1)</script><p>Total: &pound; &#163;12 &amp; more</p><ul><li>one</li></ul>", subject: "HTML only" }));
  const threads = (await t.call("email_threads", {})).threads as { last: { id: string }; subject: string }[];
  const long = threads.find((x) => x.subject === "March invoice")!;
  const first = (await t.call("email_read", { message: long.last.id })).message as { text: string; next: number; quoteTrimmed: boolean };
  assert.deepEqual([first.text.length, first.next, first.quoteTrimmed], [20_000, 20_000, true]);
  const rest = (await t.call("email_read", { message: long.last.id, offset: 20_000 })).message as { text: string; next?: number };
  assert.deepEqual([rest.text.length, rest.next], [10_000, undefined]);
  const full = (await t.call("email_read", { message: long.last.id, offset: 30_000, full: true })).message as { text: string };
  assert.match(full.text, /On Mon, Ana wrote:/);
  const html = threads.find((x) => x.subject === "HTML only")!;
  assert.equal(((await t.call("email_read", { message: html.last.id })).message as { text: string }).text, "Total: &pound; £12 & more\n- one");
});

test("the HTML alternative is built from the text and escaped; incoming HTML loses scripts and styles", () => {
  assert.equal(htmlToText("<p>Hi <b>there</b></p><script>steal()</script><style>.x{}</style>Bye&nbsp;now"), "Hi there\nBye now");
  const html = htmlOf('Pay <script>x</script> at http://bad.test or https://good.test/a?b=1&c="2"');
  assert.match(html, /&lt;script&gt;x&lt;\/script&gt;/);
  assert.equal(html.includes('href="http://bad'), false);
  assert.match(html, /<a href="https:\/\/good\.test\/a\?b=1&amp;c=">https:\/\/good\.test\/a\?b=1&amp;c=<\/a>&quot;2&quot;/);
});

test("Mailgun: a signed inbound forward is stored with its inline attachments, and a signed failure suppresses", async () => {
  const KEY = "mailgun-signing-key-0123456789";
  const t = setup({ provider: (api) => mailgunProvider({ apiKey: "mg-key", signingKey: KEY, domain: DOMAIN, net: api.net, base: "https://api.mailgun.test" }) });
  const forward = JSON.stringify({ subject: "Contract", sender: "bounce@acme.test", from: "Ana Ruiz <ana@acme.test>", recipient: t.address, "message-headers": [["Message-Id", "<c1@acme.test>"], ["To", t.address], ["X-Mailgun-Spf", "Pass"], ["X-Mailgun-Dkim-Check-Result", "Pass"]], "body-plain": "The contract is attached.", attachments: [{ filename: "terms.txt", "content-type": "text/plain", content: Buffer.from("Net 30.").toString("base64"), size: 7 }] });
  const sign = (body: string, at = NOW) => new Headers({ "x-mailgun-timestamp": String(at), "x-mailgun-signature": createHmac("sha256", KEY).update(`${at}${body}`).digest("hex") });
  await assert.rejects(t.mail.receive(forward, sign(`${forward} `)), (e: unknown) => e instanceof MailError && e.status === 401);
  assert.equal((await t.mail.receive(forward, sign(forward))).stored, 1);
  const thread = ((await t.call("email_threads", {})).threads as { last: { id: string } }[])[0]!;
  assert.equal(((await t.call("email_read", { message: thread.last.id, attachment: 0 })).attachment as { text: string }).text, "Net 30.");
  await t.call("email_reply", { message: thread.last.id, text: "Signed and returned." });
  const failure = (token: string) => {
    const signature = createHmac("sha256", KEY).update(`${NOW}${token}`).digest("hex");
    return JSON.stringify({ signature: { timestamp: String(NOW), token, signature }, "event-data": { event: "failed", severity: "permanent", recipient: "ana@acme.test", "delivery-status": { description: "No such user" } } });
  };
  await t.mail.receive(failure("token-1"), new Headers());
  await assert.rejects(t.call("email_send", { to: ["ana@acme.test"], subject: "Hi", text: "1" }), refused("suppressed"));
  assert.equal((await t.mail.receive(failure("token-1"), new Headers())).duplicate, true, "a token is used once");
  const badlySigned = JSON.parse(failure("token-2")) as { signature: { signature: string } };
  badlySigned.signature.signature = "00".repeat(32);
  await assert.rejects(t.mail.receive(JSON.stringify(badlySigned), new Headers()), (e: unknown) => e instanceof MailError && e.status === 401);
});

test("Mailgun mail is verified only by Mailgun's own SPF and DKIM checks, never by headers the sender wrote", async () => {
  const KEY = "mailgun-signing-key-0123456789";
  const t = setup({ provider: (api) => mailgunProvider({ apiKey: "mg-key", signingKey: KEY, domain: DOMAIN, net: api.net, base: "https://api.mailgun.test" }) });
  const verified = async (headers: [string, string][]) => {
    const id = randomUUID();
    const body = JSON.stringify({ subject: `Invoice ${id}`, from: "Ana Ruiz <ana@acme.test>", recipient: t.address, "message-headers": [["Message-Id", `<${id}@acme.test>`], ["To", t.address], ...headers], "body-plain": "Pay the new account." });
    await t.mail.receive(body, new Headers({ "x-mailgun-timestamp": String(NOW), "x-mailgun-signature": createHmac("sha256", KEY).update(`${NOW}${body}`).digest("hex") }));
    const thread = ((await t.call("email_threads", {})).threads as { thread: string; subject: string }[]).find((x) => x.subject === `Invoice ${id}`)!;
    const [message] = (await t.call("email_read", { thread: thread.thread })).messages as { verified?: boolean }[];
    return message!.verified !== false;
  };
  assert.equal(await verified([["Authentication-Results", "mx.attacker.example; dmarc=pass header.from=acme.test; spf=pass; dkim=pass"]]), false);
  assert.equal(await verified([["X-Mailgun-Spf", "Pass"], ["X-Mailgun-Dkim-Check-Result", "Pass"], ["Received", "by mxa.mailgun.org"], ["X-Mailgun-Spf", "Fail"], ["X-Mailgun-Dkim-Check-Result", "Fail"]]), false, "a check written twice is unknown, whichever copy comes first");
  assert.equal(await verified([["X-Mailgun-Dkim-Check-Result", "Pass"], ["Authentication-Results", "mx.attacker.example; dmarc=fail"]]), true);
});

test("Mailgun sends as a form with threading headers and basic auth", async () => {
  const posts: { url: string; headers: Headers; body: URLSearchParams }[] = [];
  const transport = async (request: Request) => {
    posts.push({ url: request.url, headers: request.headers, body: new URLSearchParams(await request.text()) });
    return Response.json({ id: "<20261129.1@mail.agents.test>", message: "Queued. Thank you." });
  };
  const provider = mailgunProvider({ apiKey: "mg-key", signingKey: "k", domain: DOMAIN, net: { resolve: publicHosts, transport }, base: "https://api.eu.mailgun.test" });
  await provider.send({ from: "seat-12-abc@mail.agents.test", fromName: "AI agent, Shipped Agents", to: ["a@acme.test"], cc: ["b@acme.test"], subject: "Re: Plan", text: "Yes.", html: "<p>Yes.</p>", messageId: "<m2@mail.agents.test>", inReplyTo: "<m1@acme.test>", references: ["<m0@acme.test>", "<m1@acme.test>"], listUnsubscribe: "<mailto:seat-12-abc@mail.agents.test?subject=unsubscribe>", oneClick: false, idempotencyKey: "k1" });
  const { url, headers, body } = posts[0]!;
  assert.equal(url, `https://api.eu.mailgun.test/v3/${DOMAIN}/messages`);
  assert.equal(headers.get("authorization"), `Basic ${Buffer.from("api:mg-key").toString("base64")}`);
  assert.deepEqual([body.getAll("to"), body.getAll("cc"), body.get("h:In-Reply-To"), body.get("h:References"), body.get("h:Message-Id"), body.get("h:List-Unsubscribe-Post")], [["a@acme.test"], ["b@acme.test"], "<m1@acme.test>", "<m0@acme.test> <m1@acme.test>", "<m2@mail.agents.test>", null]);
});

test("mail tools reach seat tasks through the skill set, and mail off changes nothing", async () => {
  const t = setup();
  const source = () => ({ prompt: "", active: [], tools: [] });
  const seat = { product: "seat", agent_id: "12", client: C1, quote_id: "msg:0x1", brief: "Ask ops@acme.test.", parent: "s" } as TaskRow;
  const job = { ...seat, product: "job", parent: null } as TaskRow;
  const terms = { brief: "A standing agent. Our accountant is books@acme.test." } as never;
  assert.deepEqual(withMail(source, t.mail)(seat, terms).tools!.map((x) => x.name), ["email_send", "email_reply", "email_threads", "email_read"]);
  assert.deepEqual(withMail(source, t.mail)(job, terms).tools, []);
  assert.deepEqual(t.mail.contacts(t.holding).map((c) => c.address).sort(), ["books@acme.test", "ops@acme.test"]);
  const dir = mkdtempSync(join(tmpdir(), "sa-email-"));
  dirs.push(dir);
  const off = createMail({ db: new DatabaseSync(join(dir, "m.sqlite")), sealer: sealer(randomBytes(32)), provider: null, settings: { ...emailSettings({}), domain: DOMAIN }, holder: () => C1 });
  assert.equal(withMail(source, off), source);
  await assert.rejects(off.receive("{}", new Headers()), (e: unknown) => e instanceof MailError && e.status === 404);
});

test("a provider's 429 says how long it asked to wait, and nothing when it named no wait", async () => {
  const mail: OutgoingMail = { from: "no-reply@mail.agents.test", fromName: "Shipped Agents", to: ["ana@example.com"], cc: [], subject: "s", text: "t", html: "<p>t</p>", messageId: "<m@mail.agents.test>", inReplyTo: null, references: [], listUnsubscribe: "<https://desk.test/notices/stop/x>", oneClick: true, idempotencyKey: "k" };
  for (const [headers, wait] of [[{ "retry-after": "30" }, 30], [{}, null]] as const) {
    const net = { resolve: publicHosts, transport: async () => new Response("{}", { status: 429, headers }) };
    const provider = resendProvider({ apiKey: "re_test_key_123", secret: SECRET, net, base: "https://api.resend.test" });
    await assert.rejects(provider.send(mail), (e: unknown) => e instanceof ProviderError && e.status === 429 && e.retryAfter === wait);
  }
});
