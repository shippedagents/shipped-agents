import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import type { Address } from "viem";
import type { Room } from "../src/pool/pool.ts";
import { deskWorld, type DeskWorld } from "./desk-world.ts";

type Problem = { error: string; detail: string };

let room: Room | null = null;
let fee: bigint | null = null;
const asked: bigint[] = [];
const clients: (string | undefined)[] = [];
let d: DeskWorld;
let agentId: string;
before(async () => {
  d = await deskWorld({ env: { SA_PRICE_JOB_MIN: "1", SA_PRICE_JOB_MAX: "100", SA_HIRE_MIN: "10", SA_HIRE_BOND_CAP: "10" }, bondPool: { room: (bond, client) => (asked.push(bond), clients.push(client), room), networkFee: () => fee } });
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

  const first = await d.quote(request);
  assert.equal(first.typedData.message.agentId, agentId, "the agent holds gas and no USDG, and the pool holds the bond");
  assert.ok(asked.length && asked.every((b) => b === 1_000_000n), "the pool is asked for the hire's own bond");
  assert.ok(clients.includes(client.address), "and for this client's hires");

  const refused = async (why: Room, retry: string | null, detail: RegExp, status = 503, code = "agent_unavailable") => {
    room = why;
    const res = await d.post("/v1/quotes", request);
    assert.equal(res.status, status);
    const body = (await res.json()) as Problem;
    assert.equal(body.error, code);
    assert.match(body.detail, detail);
    assert.doesNotMatch(body.detail, /—|pool target|promised|reserved/);
    if (retry !== null) assert.equal(res.headers.get("retry-after"), retry);
    room = null;
  };
  await refused({ code: "short", free: 0n, bond: 1_000_000n }, "3600", /^Every bond Shipped can post right now is committed to hires in progress, so no agent can take this hire yet\. Nothing was signed\. Ask again in an hour\.$/);
  await refused({ code: "open_bonds", open: 10, most: 10 }, "3600", /committed to hires in progress/);
  const at = Math.floor(Date.now() / 1000) + 7_200;
  await refused({ code: "day", left: 0n, bond: 1_000_000n, at }, null, new RegExp(`^Shipped has posted all the bonds it posts in a day\\. Nothing was signed\\. Ask again after ${new Date(at * 1000).toISOString().replace(/\.\d{3}Z$/, "Z")}\\.$`));
  await refused({ code: "stale" }, "300", /^Shipped cannot post a bond for this hire right now\. Nothing was signed\. Ask again in a few minutes\.$/);
  await refused({ code: "gas" }, "300", /cannot post a bond/);
  await refused({ code: "client_open" }, null, /^Shipped is already posting bonds for this wallet's hires in progress, and takes on no more for it until one of them settles\. Nothing was signed\.$/, 429, "too_many_open_hires");
  await refused({ code: "client_rejects", at }, null, new RegExp(`^Shipped posts no bond for this wallet's hires for now, after recent rejections on its earlier hires\\. Nothing was signed\\. Ask again after ${new Date(at * 1000).toISOString().replace(/\.\d{3}Z$/, "Z")}\\.$`), 403, "recent_rejections");

  // The pool can be spoken for between the quote and its accept: the accept reads it again and records nothing.
  room = { code: "short", free: 0n, bond: 1_000_000n };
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
  assert.equal(((await ask()).notices as string[])[1], "The price includes the hire's network fees.", "with no price read yet, the figure is left out");
  fee = 260_000n;
  const notices = (await ask()).notices as string[];
  assert.equal(notices[0], "The agent's bond on this hire is 10 USDG: 10% of the hire, up to 10 USDG. Shipped posts it from its bond pool. If your reviewer rejects the work, the bond comes to you.");
  assert.equal(notices[1], "The price includes the hire's network fees, at most 0.26 USDG at today's gas price.");
  for (const line of notices) assert.doesNotMatch(line, /—|payment funds|from your payment/);
});
