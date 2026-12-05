import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { deskWorld, until, type DeskWorld } from "./desk-world.ts";

/**
 * SA_BLOCKED_WALLETS: a wallet the desk takes no work from, as the client or a named reviewer. Each step refuses it
 * before anything is recorded or charged, names no list and no reason, and the desk's log keeps the decision.
 */
let d: DeskWorld;
let poolId: string;

before(async () => {
  d = await deskWorld({ env: { SA_BLOCKED_WALLETS: "", SA_LIMITS: JSON.stringify({ quoteIp: { burst: 50, perMinute: 50 }, quoteClient: { burst: 50, perMinute: 50 }, openQuotes: 20 }) } });
  poolId = await d.addAgent("pool");
  await d.mint(d.store.agents.get(poolId)!.wallet as `0x${string}`, 5_000_000n);
  let opened = 0;
  d.jobs.set(poolId, { open: async () => ({ id: String(900 + ++opened), tx: { hash: `0x${String(opened).padStart(64, "0")}` } }) });
});
after(() => d?.stop());

const job = (client: string, reviewer: string) => ({ product: "job", client, title: "Market scan", brief: "Find the five largest x402 sellers on Base and list them with sources.", amount: "10", deadline: Math.floor(Date.now() / 1000) + 3 * 86_400, reviewer });
const run = (client: string) => ({ product: "run", client, docsUrl: "https://docs.example.com/start", brief: "Follow the quickstart, make a first paid call and note where a new customer gets stuck." });
const someone = () => privateKeyToAccount(generatePrivateKey()).address;
const block = (...wallets: string[]) => void (d.config.blockedWallets = wallets.map((w) => w as `0x${string}`));

/** The desk's log lines that record a refusal, as the operator reads them. */
const refusals = () => d.lines.map((l) => JSON.parse(l) as { msg: string; wallet?: string; role?: string; step?: string }).filter((l) => l.msg === "desk: refused a wallet").map((l) => [l.wallet, l.role, l.step]);
const quotesOf = (client: string) => (d.store.db.prepare("select count(*) as n from quotes where client = ?").get(client) as { n: number }).n;
const refusal = async (res: Response) => [res.status, ((await res.json()) as { error: string; detail: string })] as const;

test("a blocked client is refused at quote, and a blocked reviewer the client names; nothing is recorded, and the log says which wallet and where", async () => {
  const client = await d.client(20_000_000n);
  const reviewer = someone();
  block(client.address);
  const [status, body] = await refusal(await d.post("/v1/quotes", job(client.address, reviewer), {}, "198.51.100.201"));
  assert.deepEqual([status, body.error, body.detail], [403, "wallet_refused", "This desk does not take work from this wallet. Nothing was recorded or charged."]);
  assert.equal(quotesOf(client.address), 0);

  block(reviewer);
  const [reviewed, why] = await refusal(await d.post("/v1/quotes", job(client.address, reviewer), {}, "198.51.100.201"));
  assert.deepEqual([reviewed, why.error, why.detail], [403, "wallet_refused", "This desk does not take work reviewed by this wallet. Nothing was recorded or charged."]);
  assert.equal(quotesOf(client.address), 0);
  assert.equal((await d.post("/v1/quotes", job(client.address, "council"), {}, "198.51.100.201")).status, 201, "the council as reviewer is no wallet of the list's");
  assert.deepEqual(refusals().slice(-2), [[client.address, "client", "quote"], [reviewer, "reviewer", "quote"]]);
  block();
});

test("a client blocked after its quote is refused at accept, before the engagement is recorded or the job opened", async () => {
  const client = await d.client(20_000_000n);
  const q = await d.quote(job(client.address, someone()), "198.51.100.202");
  block(client.address);
  const [status, body] = await refusal(await d.post(`/v1/quotes/${q.quoteId}/accept`, { signature: await d.sign(client, q) }, {}, "198.51.100.202"));
  assert.deepEqual([status, body.error, body.detail], [403, "wallet_refused", "This desk does not take work from this wallet. Nothing was recorded or charged."]);
  assert.equal(d.store.tasks.forQuote(q.quoteId), undefined, "nothing was recorded");
  assert.equal(d.store.quotes.get(q.quoteId)!.status, "open");
  assert.deepEqual(refusals().at(-1), [client.address, "client", "accept"]);

  block();
  const taken = await d.post(`/v1/quotes/${q.quoteId}/accept`, { signature: await d.sign(client, q) }, {}, "198.51.100.202");
  assert.ok(taken.status < 300, "once off the list, the same quote is taken");
  const task = d.store.tasks.forQuote(q.quoteId)!;
  await until(() => d.store.tasks.get(task.id)!.state === "awaiting_funds", "the job to open");
  d.store.tasks.move(task.id, "awaiting_funds", "refunded", { outcome: "conceded" });
});

test("a client blocked after its quote for a run is refused before its payment is asked for or taken", async () => {
  const client = await d.client(20_000_000n);
  const q = await d.quote(run(client.address), "198.51.100.203");
  block(client.address);
  const before = await d.balance(client.address);
  const res = await d.payer(client)(`http://desk.test/v1/quotes/${q.quoteId}/pay`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ signature: await d.sign(client, q) }) });
  const [status, body] = await refusal(res);
  assert.deepEqual([status, body.error, body.detail], [403, "wallet_refused", "This desk does not take work from this wallet. Nothing was recorded or charged."]);
  assert.equal(await d.balance(client.address), before, "nothing was paid");
  assert.equal(d.store.tasks.forQuote(q.quoteId), undefined);
  assert.deepEqual(refusals().at(-1), [client.address, "client", "pay"]);
  block();
});
