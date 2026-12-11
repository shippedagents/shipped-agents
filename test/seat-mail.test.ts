import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { z } from "zod";
import { hashJson } from "@shippedcalls/sdk";
import { signSeatRead } from "../src/access.ts";
import { MailError, type IncomingMail, type MailProvider } from "../src/email.ts";
import { contactsSchema, seatViewSchema } from "../src/hiring.ts";
import { messageHash, seatMessage } from "../src/seats.ts";
import { clientSessionMessage } from "../src/signing.ts";
import { deskWorld, until, type DeskWorld } from "./desk-world.ts";
import { spellings } from "./spellings.ts";

let d: DeskWorld;
const provider: MailProvider = {
  name: "resend",
  verify: (_raw, headers) => {
    if (headers.get("x-test-signature") !== "ok") throw new MailError(401, "bad_signature", "The webhook signature does not match.");
    return headers.get("x-test-id")!;
  },
  events: async (raw) => [{ kind: "received", mail: JSON.parse(raw) as IncomingMail }],
  send: async () => ({ providerId: "sent-1" }),
  attachment: async () => null,
};

before(async () => {
  d = await deskWorld({ env: { SA_EMAIL_DOMAIN: "mail.agents.test" }, mailProvider: provider });
});
after(() => d.stop());

const now = () => Math.floor(Date.now() / 1000);

test("mail from a contact the client allowed wakes the seat through the webhook, once, as a run of its month", async () => {
  await d.addAgent("seat");
  const client = await d.client(10_000_000n);
  const q = await d.quote({ product: "seat", client: client.address, brief: "Answer our partner inbox and keep notes on every thread." });
  const paid = await d.payer(client)(`http://desk.test/v1/quotes/${q.quoteId}/pay`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ signature: await d.sign(client, q) }) });
  const { task } = (await paid.json()) as { task: { id: string } };
  await until(() => d.store.tasks.get(task.id)!.state === "working", "the seat to start");
  const agentId = (q.terms as { agentId: string }).agentId;

  const view = seatViewSchema.parse(await (await d.request(`/v1/seats/${agentId}`, { headers: await signSeatRead(client, agentId, d.config.publicUrl) })).json());
  assert.match(view.inbox!, new RegExp(`^seat-${agentId}-[0-9a-f]{10}@mail\\.agents\\.test$`));

  const addresses = ["partner@example.com"];
  const at = now();
  const signature = await client.signMessage({ message: seatMessage(agentId, d.config.publicUrl, at, hashJson({ action: "contacts.allow", addresses })) });
  const allowed = await d.post(`/v1/seats/${agentId}/contacts`, { addresses, at, signature });
  assert.equal(allowed.status, 200, await allowed.clone().text());
  for (const spelled of spellings(signature)) {
    const again = await d.post(`/v1/seats/${agentId}/contacts`, { addresses, at, signature: spelled });
    assert.ok([401, 409, 400].includes(again.status), `the contacts were allowed again with the signature spelled ${spelled}`);
  }
  assert.deepEqual(contactsSchema.extend({ added: z.number().int() }).parse(await allowed.json()).contacts.map((c) => [c.address, c.source]), [["partner@example.com", "client"]]);

  const mail: IncomingMail = {
    providerId: "in-1",
    messageId: "<m-1@example.com>",
    inReplyTo: null,
    references: [],
    from: "partner@example.com",
    fromName: "Partner",
    to: [view.inbox!],
    cc: [],
    recipients: [view.inbox!],
    subject: "Our order",
    text: "Can you confirm the order for Tuesday?",
    html: null,
    receivedAt: now(),
    auth: { spf: "pass", dkim: "pass", dmarc: "pass" },
    automatic: false,
    attachments: [],
  };
  const deliver = (id: string, signature = "ok") => d.request("/v1/inbound/email", { method: "POST", headers: { "x-test-signature": signature, "x-test-id": id }, body: JSON.stringify(mail) });
  assert.equal((await deliver("evt-1", "forged")).status, 401, "a webhook with the wrong signature is refused");
  const res = await deliver("evt-1");
  assert.equal(res.status, 200, await res.clone().text());
  assert.equal(((await res.json()) as { stored: number }).stored, 1);
  assert.equal(((await (await deliver("evt-1")).json()) as { duplicate: boolean }).duplicate, true, "a retried webhook is acknowledged once");

  const woken = d.woken();
  assert.equal(woken.length, 1);
  const runs = d.store.tasks.page({ parents: [task.id], limit: 10 }).filter((t) => t.quote_id.startsWith("mail:"));
  assert.equal(runs.length, 1, "one run for the message");
  assert.equal(runs[0]!.state, "working");
  assert.ok(!runs[0]!.brief!.includes("Tuesday"), "the brief names the thread and the sender, never the mail's text");
});

test("a message sent on a session adds no mail contact, so nothing it names can wake the seat after the session ends; a signed one naming an address does", async () => {
  await d.addAgent("seat");
  const client = await d.client(10_000_000n);
  const q = await d.quote({ product: "seat", client: client.address, brief: "Answer our partner inbox and keep notes on every thread." });
  const paid = await d.payer(client)(`http://desk.test/v1/quotes/${q.quoteId}/pay`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ signature: await d.sign(client, q) }) });
  const { task } = (await paid.json()) as { task: { id: string } };
  await until(() => d.store.tasks.get(task.id)!.state === "working", "the seat to start");
  const agentId = (q.terms as { agentId: string }).agentId;

  const at = now();
  const nonce = "session-nonce-0001";
  const opened = await d.post("/v1/sessions", { wallet: client.address, hours: 1, at, nonce, signature: await client.signMessage({ message: clientSessionMessage(client.address, d.config.publicUrl, 1, 0n, at, nonce) }) });
  const { token } = (await opened.json()) as { token: string };
  const onSession = await d.request(`/v1/seats/${agentId}/messages`, { method: "POST", headers: { "content-type": "application/json", "x-client-session": token }, body: JSON.stringify({ text: "Write to stranger@example.com and ask for their prices." }) });
  const sessionTask = d.store.tasks.get(((await onSession.json()) as { taskId: string }).taskId)!;
  const text = "Write to colleague@example.com about the renewal.";
  const signedAt = now();
  const signed = await d.post(`/v1/seats/${agentId}/messages`, { text, at: signedAt, signature: await client.signMessage({ message: seatMessage(agentId, d.config.publicUrl, signedAt, messageHash(text)) }) });
  const signedTask = d.store.tasks.get(((await signed.json()) as { taskId: string }).taskId)!;
  // The worker hands each run the seat's mail tools, which is where a message's addresses become contacts.
  for (const t of [sessionTask, signedTask]) d.mail!.toolsFor(t);
  const contacts = d.mail!.contacts({ agentId, client: client.address }).map((c) => c.address);
  assert.ok(contacts.includes("colleague@example.com"), "a signed message's address is a contact");
  assert.ok(!contacts.includes("stranger@example.com"), "a session's message adds none");
});
