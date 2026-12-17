import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import type { Address, PublicClient } from "viem";
import type { Hire, Room } from "../src/pool/pool.ts";
import { deskWorld, type DeskWorld } from "./desk-world.ts";

type Problem = { error: string; detail: string };

/** Balance reads the desk made through the client no single endpoint holds up. */
let quickly = 0;
let kept = true;
let room: Room | null = null;
let fee: bigint | null = null;
const asked: bigint[] = [];
const hires: Hire[] = [];
let d: DeskWorld;
let agentId: string;
before(async () => {
  d = await deskWorld({ env: { SA_PRICE_JOB_MIN: "1", SA_PRICE_JOB_MAX: "100", SA_HIRE_MIN: "10", SA_HIRE_BOND_CAP: "10", SA_BOND_DAY: "11" }, quick: (reads) => ({ ...reads, getBalance: (args: never) => (quickly++, reads.getBalance(args)) }) as PublicClient, bondPool: { room: (bond, hire = {}) => (asked.push(bond), hires.push(hire), room), networkFee: () => fee, promised: () => kept, fuel: async () => true, firstBonds: () => true, bonding: () => ({ bonds: true, paid: 1, bonded: 0 }) } });
  agentId = await d.addAgent("pool");
});
after(() => d.stop());

test("with the bond pool on, an agent without USDG takes a hire, and the pool's refusals reach the client in plain words", async () => {
  let opened = 0;
  d.jobs.set(agentId, { open: async () => ({ id: String(500 + ++opened), tx: { hash: `0x${String(opened).padStart(64, "0")}` } }) });
  const client = await d.client(20_000_000n);
  const request = { product: "job", client: client.address, reviewer: (await d.client()).address, amount: "10", title: "Market scan", brief: "List the five largest sellers on Base with sources.", deadline: Math.floor(Date.now() / 1000) + 7 * 86_400 };
  assert.equal(await d.balance(d.store.agents.get(agentId)!.wallet as Address), 0n);
  await d.desk.refreshJobFunds();
  assert.ok(quickly > 0, "the balances a quote counts on are read where one endpoint cannot hold them up");

  const first = await d.quote(request);
  assert.equal(first.typedData.message.agentId, agentId, "the agent holds gas and no USDG, and the pool holds the bond");
  assert.ok(asked.length && asked.every((b) => b === 1_000_000n), "the pool is asked for the hire's own bond");
  assert.ok(hires.some((h) => h.client === client.address && h.council === false), "and told whose hire it is and that a wallet reviews it");

  const refused = async (why: Room, retry: string | null, detail: RegExp, status = 503, code = "agent_unavailable") => {
    room = why;
    const res = await d.post("/v1/quotes", request);
    assert.equal(res.status, status);
    const body = (await res.json()) as Problem;
    assert.equal(body.error, code);
    assert.match(body.detail, detail);
    assert.doesNotMatch(body.detail, /—|pool target|promised|reserved/);
    if (retry !== null) assert.equal(res.headers.get("retry-after"), retry === "none" ? null : retry);
    room = null;
  };
  const at = Math.floor(Date.now() / 1000) + 7_200;
  const iso = new Date(at * 1000).toISOString().replace(/\.\d{3}Z$/, "Z");
  const busy = { code: "short", free: 0n, bond: 1_000_000n, empty: false } as const;
  await refused({ ...busy, at: null }, "none", /^Every bond Shipped can post right now is committed to hires in progress\. One frees up when one of those hires settles\. Nothing was signed\.$/);
  await refused({ ...busy, at }, null, new RegExp(`^Every bond Shipped can post right now is committed to hires in progress\\. One frees up by ${iso} if a hire accepted earlier is not funded, or when one settles\\. Nothing was signed\\.$`));
  await refused({ code: "open_bonds", open: 10, most: 10, at: null }, "none", /committed to hires in progress/);
  await refused({ ...busy, at: null, empty: true }, "none", /^Shipped has no bond to post for a new hire of this size, and takes none until it adds one\. Nothing was signed\.$/);
  await refused({ code: "day", left: 0n, bond: 1_000_000n, at }, null, new RegExp(`^Shipped has posted all the bonds it posts in a day\\. Nothing was signed\\. Ask again after ${iso}\\.$`));
  await refused({ code: "stale" }, "300", /^Shipped cannot post a bond for this hire right now\. Nothing was signed\. Ask again in a few minutes\.$/);
  await refused({ code: "gas" }, "none", /^Shipped cannot cover the network fees of a new hire right now\. Nothing was signed\.$/);
  await refused({ code: "gas_day", at }, null, new RegExp(`^Shipped has paid all the network fees it pays for hires in a day\\. Nothing was signed\\. Ask again after ${iso}\\.$`));
  await refused({ code: "client_open" }, null, /^This wallet has no hire that was paid in full and accepted yet, so Shipped takes on no more for it until the one in progress settles\. Nothing was signed\. The limit ends with its first such hire\.$/, 429, "too_many_open_hires");
  await refused({ code: "first_open", at }, null, new RegExp(`^Shipped is holding as many first hires waiting for their payment as it takes at once\\. Nothing was signed\\. Ask again after ${iso}\\.$`));
  await refused({ code: "first_address", at }, null, new RegExp(`^A first hire asked for from this network address is waiting for its payment\\. Fund that job, or ask again after ${iso}\\. Nothing was signed\\.$`), 429, "too_many_open_hires");
  await refused({ code: "no_bond" }, null, /^This hire no longer carries the bond its quote names\. Nothing was signed\. Ask for a new quote, which says what it carries\.$/, 409, "bond_changed");

  // The pool can be spoken for between the quote and its accept: the accept reads it again and records nothing.
  room = { ...busy, at: null };
  const late = await d.post(`/v1/quotes/${first.quoteId}/accept`, { signature: await d.sign(client, first) });
  assert.equal(late.status, 503);
  assert.match(((await late.json()) as Problem).detail, /Nothing was recorded\./);
  assert.equal(d.store.tasks.forQuote(first.quoteId), undefined);

  room = null;
  const second = await d.quote(request);
  const accepted = await d.post(`/v1/quotes/${second.quoteId}/accept`, { signature: await d.sign(client, second) });
  assert.ok(accepted.status < 300, await accepted.clone().text());
  assert.ok(d.store.tasks.forQuote(second.quoteId));
});

test("a hire quote says the bond comes from Shipped's bond pool and that network fees are in the price", async () => {
  const client = await d.client(200_000_000n);
  const reviewer = (await d.client()).address;
  await d.desk.refreshJobFunds();
  const ask = () => d.quote({ product: "job", client: client.address, reviewer, amount: "100", title: "Market scan", brief: "List the five largest sellers on Base with sources.", deadline: Math.floor(Date.now() / 1000) + 7 * 86_400 });
  assert.equal(((await ask()).notices as string[])[2], "The price includes the hire's network fees.", "with no price read yet, the figure is left out");
  fee = 260_000n;
  const notices = (await ask()).notices as string[];
  assert.equal(notices[0], "The agent's bond on this hire is 10 USDG: 10% of the hire, up to 10 USDG. Shipped posts it from its bond pool. If your reviewer rejects the work, your whole payment comes back to you, and the bond with it.");
  assert.equal(notices[1], "Shipped holds the bond for an hour after you accept. Fund the job in that hour: funded later, it starts only if a bond is free, and otherwise your whole payment is credited back to you.");
  assert.equal(notices[2], "The price includes the hire's network fees, at most 0.26 USDG at today's gas price.");
  for (const line of notices) assert.doesNotMatch(line, /—|payment funds|from your payment/);
});

test("an accept the pool no longer holds a bond for frees the agent's day of bonds too", async () => {
  const client = await d.client(200_000_000n);
  const reviewer = (await d.client()).address;
  await d.desk.refreshJobFunds();
  const request = (amount: string) => ({ product: "job", client: client.address, reviewer, amount, title: "Market scan", brief: "List the five largest sellers on Base with sources.", deadline: Math.floor(Date.now() / 1000) + 7 * 86_400 });
  const q = await d.quote(request("100"));
  assert.ok((await d.post(`/v1/quotes/${q.quoteId}/accept`, { signature: await d.sign(client, q) })).status < 300);
  assert.equal((await d.post("/v1/quotes", request("10"))).status, 503, "its 11 USDG of bonds a day are promised");
  kept = false;
  assert.equal((await d.post("/v1/quotes", request("10"))).status, 201, "and come back when the pool lets them go");
  kept = true;
});
