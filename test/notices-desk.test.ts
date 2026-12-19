import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import type { PrivateKeyAccount } from "viem/accounts";
import type { MailProvider, OutgoingMail } from "../src/email.ts";
import { NOTICE_ASKED } from "../src/notices.ts";
import { deskWorld, until, type DeskWorld } from "./desk-world.ts";

const DESK = "http://desk.test";
const ADDRESS = "ana.ruiz@example.com";
const runBody = { product: "run", docsUrl: "https://docs.example.com/start", brief: "Sign up and make a first paid call using only the public docs." };

let d: DeskWorld;
const sent: OutgoingMail[] = [];
const provider: MailProvider = { name: "resend", verify: () => "x", events: async () => [], send: async (mail) => (sent.push(mail), { providerId: `p-${sent.length}` }), attachment: async () => null };
const mailEnv = { SA_EMAIL_PROVIDER: "resend", SA_EMAIL_API_KEY: "re_test", SA_EMAIL_WEBHOOK_SECRET: `whsec_${Buffer.from("a signing secret of thirty-two b").toString("base64")}`, SA_EMAIL_DOMAIN: "mail.agents.test" };

before(async () => {
  d = await deskWorld({ env: { ...mailEnv, SA_CLIENT_NOTICES: "1" }, mailProvider: provider });
});
after(() => d.stop());

const pay = async (client: PrivateKeyAccount, q: Awaited<ReturnType<DeskWorld["quote"]>>) => {
  const res = await d.payer(client)(`${DESK}/v1/quotes/${q.quoteId}/pay`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ signature: await d.sign(client, q) }) });
  const body = (await res.json()) as { task: { id: string } };
  assert.equal(res.status, 202, JSON.stringify(body));
  await d.desk.idle();
  await until(() => d.store.tasks.get(body.task.id)!.state === "working", "the hire to start");
  return body.task.id;
};
const linkOf = (mail: OutgoingMail, kind: "confirm" | "stop") => new RegExp(`${DESK}/notices/${kind}/[A-Za-z0-9_-]+`).exec(mail.text)![0];

test("a run asked with an address: the address is in no term or answer, a link to confirm goes once it is paid, and the report's email after", async () => {
  await d.addAgent("pool");
  const client = await d.client(5_000_000n);
  const q = await d.quote({ ...runBody, client: client.address, notifyEmail: ADDRESS });
  assert.deepEqual(q.notices, [NOTICE_ASKED]);
  const row = d.store.quotes.get(q.quoteId)!;
  for (const [what, text] of [["the answer", JSON.stringify(q)], ["the quote kept", JSON.stringify(row)], ["the quote as read", await (await d.request(`/v1/quotes/${q.quoteId}`)).text()]]) assert.equal(text!.toLowerCase().includes("ana.ruiz"), false, what);
  assert.deepEqual(d.notices!.held(q.quoteId), { state: "quoted", sealed: true, sent: null, taskId: null, endsAt: null });

  const taskId = await pay(client, q);
  assert.equal((await (await d.request(`/v1/tasks/${taskId}`)).text()).includes("ana.ruiz"), false, "nor in the task anyone reads");
  await d.notices!.tick();
  assert.equal(sent.length, 1);
  assert.deepEqual([sent[0]!.to, sent[0]!.subject], [[ADDRESS], "Confirm email updates for your hire"]);

  // The link opens a page that says what it does; only its form, posted back, does it.
  const confirm = linkOf(sent[0]!, "confirm").slice(DESK.length);
  const page = await d.request(confirm);
  assert.equal(page.status, 200);
  assert.match(await page.text(), /<form method="post">/);
  assert.equal(d.notices!.held(q.quoteId)!.state, "confirming");
  const done = await d.request(confirm, { method: "POST" });
  assert.equal(done.status, 200);
  assert.match(await done.text(), /This address gets one email when your hire is done\./);
  assert.match(done.headers.get("content-security-policy")!, /form-action 'self'/);

  d.store.tasks.move(taskId, "working", "delivered");
  await d.notices!.tick();
  assert.deepEqual(sent.slice(1).map((m) => [m.to[0], m.subject]), [[ADDRESS, "Your report is ready"]]);
  assert.ok(sent[1]!.text.includes(`${DESK}/tasks/${taskId}/report`));
  assert.equal(sent[1]!.text.includes(runBody.brief), false, "the brief is not in it");
  assert.equal(d.notices!.held(q.quoteId)!.sealed, false, "the address is deleted with its one email");
  assert.equal((await d.request(confirm, { method: "POST" })).status, 404, "the link to confirm is spent");

  // The stop link in the header, posted as a provider's one-click unsubscribe does.
  const stop = /<(.+)>/.exec(sent[1]!.listUnsubscribe)![1]!.slice(DESK.length);
  const stopped = await d.request(stop, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: "List-Unsubscribe=One-Click" });
  assert.equal(stopped.status, 200);
  assert.equal(d.mail.senders.blocked(d.mail.senders.hash(ADDRESS), "notices"), true);
  assert.equal(d.mail.senders.blocked(d.mail.senders.hash(ADDRESS), "seat-1:0x"), false, "seat mail to the address is its own matter");
});

test("an address is checked before the quote, and never taken for a seat", async () => {
  const client = await d.client();
  const ask = async (body: Record<string, unknown>) => {
    const res = await d.post("/v1/quotes", body);
    return [res.status, ((await res.json()) as { error?: string }).error];
  };
  assert.deepEqual(await ask({ ...runBody, client: client.address, notifyEmail: "not an address" }), [400, "bad_request"]);
  assert.deepEqual(await ask({ ...runBody, client: client.address, notifyEmail: "seat-1-abcdef0123@mail.agents.test" }), [400, "bad_request"]);
  assert.deepEqual(await ask({ product: "seat", client: client.address, brief: "Answer our partner inbox and keep notes on every thread.", notifyEmail: ADDRESS }), [400, "bad_request"]);
  assert.equal(((await (await d.request("/v1/config")).json()) as { notices?: boolean }).notices, true);
});
