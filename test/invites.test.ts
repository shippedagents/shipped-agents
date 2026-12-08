import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { hashJson } from "@shippedcalls/sdk";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import type { PrivateKeyAccount } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { mountA2a } from "../src/a2a.ts";
import { EXIT, main } from "../src/bin/cli.ts";
import type { Io } from "../src/client/terminal.ts";
import { deskHiring } from "../src/hiring.ts";
import { mountMcp } from "../src/mcp.ts";
import { createClient, DeskRefusal, ShippedError } from "../src/client.ts";
import { INVITE_REFUSED, inviteGate, newCode, openInvites } from "../src/invites.ts";
import { opsMain } from "../src/operator.ts";
import { PAUSED_DETAIL } from "../src/pause.ts";
import { messageHash, seatMessage } from "../src/seats.ts";
import { inviteMessage } from "../src/signing.ts";
import { openStore } from "../src/store.ts";
import { deskWorld, until, type DeskWorld } from "./desk-world.ts";

const BLOCKED = privateKeyToAccount(generatePrivateKey());
let d: DeskWorld;
before(async () => {
  d = await deskWorld({ env: { SA_INVITE_ONLY: "1", SA_BLOCKED_WALLETS: BLOCKED.address, SA_SEAT_MODEL_CAP: "2", SA_SEAT_SPEND_CAP: "2" } });
  const hiring = deskHiring({ config: d.config, store: d.store, desk: d.desk, payments: d.till.forTask });
  mountMcp(d.app, { hiring, verify: async () => ({ ok: true }), publicUrl: d.config.publicUrl });
  mountA2a(d.app, { hiring, publicUrl: d.config.publicUrl });
});
after(() => d.stop());

const SENTENCE = "Shipped Agents is in private beta. Request access at https://shippedagents.com/access. Nothing was recorded or charged.";
const now = () => Math.floor(Date.now() / 1000);
const brief = "Answer our partner inbox and keep notes on every thread.";
const job = (client: string, reviewer: string) => ({ product: "job", client, title: "Market scan", brief: "Find the five largest x402 sellers on Base and list them with sources.", amount: "10", deadline: now() + 2 * 3600, reviewer });
const run = (client: string) => ({ product: "run" as const, client, docsUrl: "https://docs.example.com/start", brief: "Sign up from the docs and make one paid call." });
const pay = (account: PrivateKeyAccount, path: string, body?: unknown) => d.payer(account)(`http://desk.test${path}`, { method: "POST", headers: { "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
const ops = async (method: "GET" | "POST" | "DELETE", path: string, body?: unknown) => {
  const text = body === undefined ? "" : JSON.stringify(body);
  return d.request(path, { method, headers: { ...(await d.opsHeaders(method, path, text)), ...(text ? { "content-type": "application/json" } : {}) }, body: text || undefined });
};
const invite = async (wallet: string, note = "test") => assert.equal((await ops("POST", "/v1/ops/invites", { wallet, note })).status, 201);
const uninvite = async (wallet: string) => assert.equal((await ops("DELETE", `/v1/ops/invites/${wallet}`)).status, 200);
const fresh = () => {
  d.store.db.prepare("delete from rate_buckets").run();
};
const act = async (account: PrivateKeyAccount, agentId: string, contentHash: string) => {
  const at = now();
  return { at, signature: await account.signMessage({ message: seatMessage(agentId, d.config.publicUrl, at, contentHash) }) };
};
/** Signs what the desk's message would be for any string, well formed or not, as a hostile client could. */
const signed = (account: PrivateKeyAccount, code: string, at: number) => account.signMessage({ message: `Shipped Agents\nRedeem invite ${code}\nDesk ${d.config.publicUrl}\nAt ${at}` });
const redeem = async (account: PrivateKeyAccount, code: string, at = now()) => d.post("/v1/invites/redeem", { code, wallet: account.address, at, signature: await signed(account, code, at) });
const makeCode = async (body: Record<string, unknown> = {}) => (await (await ops("POST", "/v1/ops/invites/codes", body)).json()) as { code: string; link: string; id: string };

async function notInvited(res: Response, what: string) {
  const text = await res.text();
  assert.equal(res.status, 403, `${what}: ${text}`);
  assert.deepEqual(JSON.parse(text), { error: "not_invited", detail: SENTENCE }, what);
}

test("the refusal is one sentence, naming where to ask for access; off, or for a wallet on the list, nothing is refused", () => {
  const invites = openInvites(new DatabaseSync(":memory:"));
  const wallet = privateKeyToAccount(generatePrivateKey()).address;
  const gate = inviteGate({ on: true, invites, requestAccessUrl: "https://shippedagents.com/access" });
  assert.throws(() => gate(wallet), { status: 403, code: "not_invited", message: SENTENCE });
  invites.add(wallet, null);
  gate(wallet);
  inviteGate({ on: false, invites, requestAccessUrl: "https://shippedagents.com/access" })(privateKeyToAccount(generatePrivateKey()).address);
});

test("while invite only, a wallet not on the list gets no quote, accept or paid hire, by client or by payer; the reviewer is not gated; the blocked list and the pause refuse first", async () => {
  await d.addAgent("pool");
  const buyer = await d.client(20_000_000n);
  const reviewer = await d.client();
  const outsider = await d.client(20_000_000n);
  fresh();
  for (const [what, body] of [["a job", job(outsider.address, reviewer.address)], ["a run", run(outsider.address)], ["a seat", { product: "seat", client: outsider.address, brief }]] as const) await notInvited(await d.post("/v1/quotes", body), `a quote for ${what}`);

  // Invited, the buyer gets its quotes, naming a reviewer that is not invited: reviewers are not gated.
  await invite(buyer.address, "Acme, by email");
  const jobQuote = await d.quote(job(buyer.address, reviewer.address));
  const runQuote = await d.quote(run(buyer.address));
  const paidBy = await d.quote(run(buyer.address));

  // A run paid by a wallet that is not invited is refused, before anything is charged.
  const before = await d.balance(outsider.address);
  await notInvited(await pay(outsider, `/v1/quotes/${paidBy.quoteId}/pay`, { signature: await d.sign(buyer, paidBy) }), "a run paid by a wallet not on the list");
  assert.equal(await d.balance(outsider.address), before, "nothing charged");
  assert.equal(d.store.tasks.forQuote(paidBy.quoteId), undefined, "nothing recorded");

  // Uninvited after its quotes: no accept and no paid hire, nothing recorded or charged.
  await uninvite(buyer.address);
  fresh();
  await notInvited(await d.post(`/v1/quotes/${jobQuote.quoteId}/accept`, { signature: await d.sign(buyer, jobQuote) }), "a job's accept");
  assert.equal(d.store.tasks.forQuote(jobQuote.quoteId), undefined);
  const held = await d.balance(buyer.address);
  await notInvited(await pay(buyer, `/v1/quotes/${runQuote.quoteId}/pay`, { signature: await d.sign(buyer, runQuote) }), "a run's payment");
  assert.equal(await d.balance(buyer.address), held);

  // The blocked list is checked first, and the pause before both.
  const blocked = await d.post("/v1/quotes", run(BLOCKED.address));
  assert.equal(((await blocked.json()) as { error: string }).error, "wallet_refused");
  assert.equal((await ops("POST", "/v1/ops/pause", { reason: "test" })).status, 200);
  fresh();
  const paused = await d.post("/v1/quotes", run(outsider.address));
  assert.deepEqual([paused.status, ((await paused.json()) as { detail: string }).detail], [503, PAUSED_DETAIL]);
  assert.equal((await ops("POST", "/v1/ops/resume", {})).status, 200);

  // Invited again, the same wallet hires.
  await invite(buyer.address);
  fresh();
  const again = await d.quote(run(buyer.address));
  assert.equal((await pay(buyer, `/v1/quotes/${again.quoteId}/pay`, { signature: await d.sign(buyer, again) })).status, 202);
});

test("uninviting the holder of a seat stops new work only: its messages, top-ups and renewal go on", async () => {
  await d.addAgent("seat");
  const holder = await d.client(20_000_000n);
  await invite(holder.address);
  fresh();
  const seatQuote = await d.quote({ product: "seat", client: holder.address, brief });
  const bought = await pay(holder, `/v1/quotes/${seatQuote.quoteId}/pay`, { signature: await d.sign(holder, seatQuote) });
  assert.equal(bought.status, 202, await bought.clone().text());
  const seatTask = ((await bought.json()) as { task: { id: string } }).task.id;
  await until(() => d.store.tasks.get(seatTask)!.state === "working", "the seat to start");
  const seatId = (seatQuote.terms as { agentId: string }).agentId;
  await uninvite(holder.address);
  fresh();
  const text = "Draft a reply to the newest thread.";
  assert.equal((await d.post(`/v1/seats/${seatId}/messages`, { text, ...(await act(holder, seatId, messageHash(text))) })).status, 202);
  const order = await d.post(`/v1/seats/${seatId}/topups`, { model: "1000000", spend: "0", ...(await act(holder, seatId, hashJson({ action: "usage.topup", model: "1000000", spend: "0" }))) });
  assert.equal(order.status, 201, await order.clone().text());
  const { topup } = (await order.json()) as { topup: { id: string } };
  assert.equal((await pay(holder, `/v1/seats/${seatId}/topups/${topup.id}/pay`)).status, 202, "a top-up of a seat already held");
  const ends = d.store.seats.live(seatId)!.ends_at;
  await d.travel(ends - now() + 3_600);
  await d.holdings.tick();
  fresh();
  const renewal = await d.quote({ product: "seat", client: holder.address, brief, agentId: seatId });
  assert.equal((await pay(holder, `/v1/quotes/${renewal.quoteId}/pay`, { signature: await d.sign(holder, renewal) })).status, 202, "the holder renews its seat");
  await notInvited(await d.post("/v1/quotes", { product: "seat", client: holder.address, brief }), "a new seat");
});

test("an invite code is shown once and kept as a hash: redeemed by a signed wallet, one use each, the same wallet twice spending one, the last use raced, and every code that cannot be used refused alike", async () => {
  const made = await makeCode({ uses: 2, note: "Beta list, row 4" });
  assert.match(made.code, /^[0-9A-HJKMNP-TV-Z]{5}(-[0-9A-HJKMNP-TV-Z]{5}){4}-[0-9A-HJKMNP-TV-Z]$/);
  assert.equal(made.link, `${d.config.publicUrl}/hire#invite=${made.code}`, "in the fragment, which a browser never sends");
  const [a, b, c] = [privateKeyToAccount(generatePrivateKey()), privateKeyToAccount(generatePrivateKey()), privateKeyToAccount(generatePrivateKey())];
  fresh();
  const first = await redeem(a, made.code.toLowerCase().replaceAll("-", ""));
  assert.equal(first.status, 200, await first.clone().text());
  assert.equal((await redeem(a, made.code)).status, 200, "the same wallet again spends nothing more");
  fresh();
  // Two wallets race for the last use: exactly one gets it.
  const raced = await Promise.all([redeem(b, made.code), redeem(c, made.code)]);
  assert.deepEqual(raced.map((r) => r.status).sort(), [200, 403]);
  const listed = (await (await ops("GET", "/v1/ops/invites")).json()) as { invited: { wallet: string; via: string; codeNote: string | null }[]; codes: { id: string; uses: number; used: number }[] };
  assert.deepEqual(listed.invited.filter((i) => i.via === "code").map((i) => i.codeNote), ["Beta list, row 4", "Beta list, row 4"]);
  assert.deepEqual(listed.codes.map((x) => [x.id, x.uses, x.used]), [[made.id, 2, 2]]);

  // Spent, expired, unknown and malformed: one refusal, the same words.
  const expired = await makeCode();
  d.store.db.prepare("update invite_codes set expires_at = 1 where hash like ?").run(`${expired.id}%`);
  const d1 = privateKeyToAccount(generatePrivateKey());
  fresh();
  const answers = [];
  for (const code of [made.code, expired.code, newCode(), "not a code at all", "X".repeat(300), `${made.code}\nDesk https://elsewhere.example`, made.code.replace(/.$/, "U")]) {
    fresh();
    const res = await redeem(d1, code);
    answers.push([res.status, await res.text()]);
  }
  assert.deepEqual(new Set(answers.map((x) => JSON.stringify(x))).size, 1, JSON.stringify(answers));
  assert.deepEqual(JSON.parse(answers[0]![1] as string), { error: "invite_refused", detail: INVITE_REFUSED });

  // A code of the wrong shape is refused before any signed message is built or checked: no signature is needed.
  fresh();
  const unsigned = await d.post("/v1/invites/redeem", { code: `${made.code}\nAt 1`, wallet: d1.address, at: now(), signature: "0x00" });
  assert.deepEqual([unsigned.status, ((await unsigned.json()) as { error: string }).error], [403, "invite_refused"]);
  assert.throws(() => inviteMessage(`${made.code}\nDesk https://elsewhere.example`, d.config.publicUrl, now()), /not an invite code/);

  // A wallet an operator takes off the list cannot let itself back in with the code it used.
  await uninvite(a.address);
  fresh();
  assert.equal((await redeem(a, made.code)).status, 403);
  await invite(a.address);

  // A signature that is not the wallet's, or out of its window, redeems nothing.
  const fresh2 = await makeCode();
  fresh();
  const forged = await d.post("/v1/invites/redeem", { code: fresh2.code, wallet: d1.address, at: now(), signature: await a.signMessage({ message: inviteMessage(fresh2.code, d.config.publicUrl, now()) }) });
  assert.equal(forged.status, 401);
  fresh();
  assert.equal((await redeem(d1, fresh2.code, now() - 3_600)).status, 401);

  // Neither the code nor anything it could be read back from is in the store, the log or the config.
  const everything = (d.store.db.prepare("select name from sqlite_master where type = 'table'").all() as { name: string }[]).map((t) => JSON.stringify(d.store.db.prepare(`select * from "${t.name}"`).all())).join("\n");
  for (const code of [made.code, expired.code, fresh2.code]) {
    for (const form of [code, code.replaceAll("-", ""), code.toLowerCase()]) {
      assert.ok(!everything.includes(form), "no table holds a code");
      assert.ok(!d.lines.join("\n").includes(form), "no log line holds a code");
      assert.ok(!(await (await d.request("/v1/config")).text()).includes(form));
    }
  }
});

test("the redeem route has limits of its own, by address and by wallet", async () => {
  const wallet = privateKeyToAccount(generatePrivateKey());
  fresh();
  const statuses = [];
  for (let i = 0; i < 4; i++) statuses.push((await redeem(wallet, newCode())).status);
  assert.deepEqual(statuses, [403, 403, 403, 429], "a wallet trying codes is held back");
  fresh();
  // An unsigned request naming a wallet spends none of that wallet's tries.
  for (let i = 0; i < 5; i++) await d.post("/v1/invites/redeem", { code: newCode(), wallet: wallet.address, at: now(), signature: "0x00" });
  d.store.db.prepare("delete from rate_buckets where key like 'redeem-ip:%'").run();
  assert.equal((await redeem(wallet, newCode())).status, 403);
  fresh();
  const others = Array.from({ length: 6 }, () => privateKeyToAccount(generatePrivateKey()));
  const fromOne = [];
  for (const other of others) fromOne.push((await redeem(other, newCode())).status);
  assert.deepEqual(fromOne, [403, 403, 403, 403, 403, 429], "one address trying codes with many wallets is held back");
  fresh();
});

test("ops invite, invites and uninvite; ops invite --code prints the code and its link once; ops status says the desk is invite only and how many are invited", async () => {
  const lines: string[] = [];
  const env = { SA_OPERATOR_KEY: d.operatorKey, SHIPPED_AGENTS_URL: "http://desk.test" };
  const fetcher = ((input: string | URL | Request, init?: RequestInit) => d.fetcher()(input, init)) as typeof fetch;
  const io = { env, fetcher, out: (t: string) => lines.push(t), err: (t: string) => lines.push(t) };
  const wallet = privateKeyToAccount(generatePrivateKey()).address;
  fresh();
  assert.equal(await opsMain(["invite", wallet, "--note", "Acme, by email"], io), 0, lines.join("\n"));
  lines.length = 0;
  assert.equal(await opsMain(["invite", "--code", "--uses", "3", "--expires", "2d", "--note", "Beta list"], io), 0, lines.join("\n"));
  assert.match(lines[0]!, /^Invite code [0-9A-Z-]{31}, for 3 wallets until \d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ\. Send this link; it is shown only now:\nhttp:\/\/desk\.test\/hire#invite=[0-9A-Z-]{31}$/);
  lines.length = 0;
  assert.equal(await opsMain(["invites"], io), 0);
  const shown = JSON.parse(lines.join("\n")) as { invited: { wallet: string; note: string; via: string }[]; codes: { note: string }[] };
  assert.ok(shown.invited.some((i) => i.wallet === wallet && i.note === "Acme, by email" && i.via === "operator"));
  assert.ok(shown.codes.some((c) => c.note === "Beta list"));
  lines.length = 0;
  assert.equal(await opsMain(["status"], io), 0);
  assert.match(lines[1]!, /^INVITE ONLY: new work is taken from the \d+ invited wallets alone\.$/);
  lines.length = 0;
  assert.equal(await opsMain(["uninvite", wallet], io), 0, lines.join("\n"));
  assert.equal(await opsMain(["uninvite", wallet], io), 1, "a wallet not on the list");
});

test("the library, the CLI, MCP and A2A pass the refusal on in the same sentence; the library and the CLI redeem a code", async () => {
  const key = generatePrivateKey();
  const wallet = privateKeyToAccount(key);
  fresh();
  const client = createClient({ desk: "http://desk.test", chainId: 31337, rpc: d.w.url, wallet, fetch: d.fetcher(), attempts: 1 });
  const refusal = await client.quote(run(wallet.address)).then(() => null, (error: unknown) => error);
  assert.ok(refusal instanceof DeskRefusal);
  assert.deepEqual([refusal.status, refusal.code, refusal.message], [403, "not_invited", SENTENCE]);

  const out: string[] = [];
  const io: Io = { out: (t: string) => out.push(t), err: (t: string) => out.push(t), ask: async () => "", secret: async () => "", interactive: false, env: { SHIPPED_AGENTS_URL: "http://desk.test", SHIPPED_AGENTS_RPC: d.w.url, SHIPPED_AGENTS_CHAIN_ID: "31337", SHIPPED_AGENTS_KEY: key }, fetch: d.fetcher(), stdin: async () => JSON.stringify(run(wallet.address)) };
  assert.equal(await main(["quote", "-"], io), EXIT.refused, out.join("\n"));
  assert.ok(out.join("\n").includes(SENTENCE), out.join("\n"));

  const ip = "198.51.100.77";
  const mcp = new Client({ name: "test", version: "1" });
  await mcp.connect(new StreamableHTTPClientTransport(new URL("http://desk.test/mcp"), { fetch: (url, init) => d.fetcher(ip)(String(url), init) }));
  try {
    const called = (await mcp.callTool({ name: "quote", arguments: run(wallet.address) })) as { content: { text: string }[]; isError?: boolean };
    assert.equal(called.isError, true);
    assert.equal(called.content[0]!.text, `not_invited: ${SENTENCE}`);
  } finally {
    await mcp.close();
  }
  const a2a = (await (await d.post("/a2a", { jsonrpc: "2.0", id: 1, method: "SendMessage", params: { message: { messageId: crypto.randomUUID(), role: "ROLE_USER", parts: [{ data: run(wallet.address) }] } } }, {}, ip)).json()) as { result: { message: { parts: { text: string }[] } } };
  assert.equal(a2a.result.message.parts[0]!.text, SENTENCE);

  // Redeemed from the CLI, the same wallet gets its quote from the library.
  const { code } = await makeCode({ note: "CLI" });
  out.length = 0;
  fresh();
  assert.equal(await main(["invite", "redeem", code], io), EXIT.ok, out.join("\n"));
  assert.match(out.join("\n"), /^You're in: 0x[0-9a-fA-F]{40} is on this desk's invite list\./);
  fresh();
  assert.ok((await client.quote(run(wallet.address))).quoteId);
  const other = createClient({ desk: "http://desk.test", chainId: 31337, rpc: d.w.url, wallet: privateKeyToAccount(generatePrivateKey()), fetch: d.fetcher(), attempts: 1 });
  const second = await makeCode();
  assert.deepEqual(await other.redeemInvite(second.code), { invited: true, wallet: await other.address() });
  const spent = await other.redeemInvite(newCode()).then(() => null, (error: unknown) => error);
  assert.ok(spent instanceof DeskRefusal);
  assert.deepEqual([spent.code, spent.message], ["invite_refused", INVITE_REFUSED]);

  // The library checks a code's shape before the wallet signs anything.
  let signatures = 0;
  const account = privateKeyToAccount(generatePrivateKey());
  const counting = createClient({ desk: "http://desk.test", chainId: 31337, rpc: d.w.url, wallet: { ...account, signMessage: async (args: Parameters<typeof account.signMessage>[0]) => (signatures++, account.signMessage(args)) }, fetch: d.fetcher(), attempts: 1 });
  const bad = await counting.redeemInvite(`${second.code}\nDesk https://elsewhere.example`).then(() => null, (error: unknown) => error);
  assert.ok(bad instanceof ShippedError);
  assert.deepEqual([bad.code, signatures], ["bad_invite", 0]);
});

test("the list and the codes are kept in the store, so a restart keeps them", () => {
  const dir = mkdtempSync(join(tmpdir(), "sa-invites-"));
  try {
    const store = openStore(dir);
    const invites = openInvites(store.db);
    const wallet = privateKeyToAccount(generatePrivateKey()).address;
    invites.add(wallet, "kept");
    const { code } = invites.code({ uses: 1, expiresAt: now() + 3_600, note: "kept" });
    store.close();
    const again = openInvites(openStore(dir).db);
    assert.equal(again.invited(wallet), true);
    assert.equal(again.redeem(code, privateKeyToAccount(generatePrivateKey()).address).via, "code", "a code made before the restart redeems after it");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a code has at least 128 random bits, in an alphabet a person can paste back", () => {
  const codes = new Set(Array.from({ length: 200 }, () => newCode()));
  assert.equal(codes.size, 200);
  for (const code of codes) assert.match(code, /^[0-9A-HJKMNP-TV-Z-]+$/);
  assert.ok(26 * 5 >= 128, "26 base32 characters carry 130 bits");
  const db = new DatabaseSync(":memory:");
  const invites = openInvites(db);
  const { code } = invites.code({ uses: 1, expiresAt: now() + 60, note: null });
  // Read back in any case, with or without dashes, and with the letters people mistake for digits.
  const typed = code.toLowerCase().replaceAll("-", "").replace(/1/g, "l").replace(/0/g, "o");
  assert.equal(invites.redeem(typed, privateKeyToAccount(generatePrivateKey()).address).via, "code");
});
