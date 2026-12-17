import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import type { Address, PrivateKeyAccount } from "viem";
import { hashJson } from "@shippedcalls/sdk";
import { signSeatRead } from "../src/access.ts";
import { seatMessage } from "../src/seats.ts";
import { STOP_TRADING, type Mandate } from "../src/trading/mandate.ts";
import { createHyperliquid } from "../src/trading/hyperliquid/venue.ts";
import type { ToolSpec } from "../src/tools.ts";
import { deskWorld, until, type DeskWorld } from "./desk-world.ts";
import { hyperliquidStandIn } from "./hyperliquid-standin.ts";

const hl = hyperliquidStandIn();
let d: DeskWorld;
before(async () => {
  d = await deskWorld({ env: { SA_TRADING: "1", SA_TRADING_NETWORK: "testnet" }, venue: (network) => createHyperliquid({ network, fetch: hl.fetch, url: hl.url }) });
});
after(() => d.stop());

const now = () => Math.floor(Date.now() / 1000);
const pay = (account: PrivateKeyAccount, path: string, body: unknown) => d.payer(account)(`http://desk.test${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
const asked = (account: string) => ({ venue: "hyperliquid", account, markets: ["BTC", "outcomes:BTC"], maxPosition: "500", maxTotal: "800", maxLeverage: 2, maxLossDay: "50", maxLossMonth: "200", maxOrdersHour: 5, ends: now() + 20 * 86_400 });

test("a seat quoted with a mandate trades the client's account through the desk's key, its holder reads the record, and Stop trading closes it", async () => {
  await d.addAgent("seat");
  const client = await d.client(20_000_000n);
  const q = await d.quote({ product: "seat", client: client.address, brief: "Trade BTC in my Hyperliquid account within the mandate and report each trade.", trading: asked(client.address) });
  // The mandate is in the terms' private part, which only the client and the desk read.
  assert.equal((q.terms as { trading?: unknown }).trading, undefined);
  const mandate = (q.private as { trading: Mandate }).trading;
  assert.deepEqual([mandate.network, mandate.account, mandate.markets, mandate.maxPosition, mandate.skill.name], ["testnet", client.address, ["BTC", "outcomes:BTC"], "500000000", "trade"]);
  assert.notEqual(mandate.agent.toLowerCase(), (q.terms as { agentWallet: string }).agentWallet.toLowerCase(), "the trading key is not the agent's own wallet");

  const res = await pay(client, `/v1/quotes/${q.quoteId}/pay`, { signature: await d.sign(client, q) });
  const { task } = (await res.json()) as { task: { id: string } };
  assert.equal(res.status, 202);
  await until(() => d.store.tasks.get(task.id)!.state === "working", "the seat to start");
  const agentId = (q.terms as { agentId: string }).agentId;
  const row = d.store.tasks.get(task.id)!;

  const tools = new Map<string, ToolSpec>(d.trading!.toolsFor(row).map((t) => [t.name, t]));
  assert.deepEqual([...tools.keys()], ["trade_markets", "trade_account", "trade_order", "trade_cancel", "trade_close_all"]);
  assert.match(d.trading!.prompt(agentId), new RegExp(`This seat's mandate, as the client signed it:[^]*Agent key: ${mandate.agent}\\. Approve it on Hyperliquid's API page`));
  const order = (input: Record<string, unknown>) => tools.get("trade_order")!.run(tools.get("trade_order")!.input.parse(input) as never) as Promise<Record<string, unknown>>;

  await assert.rejects(order({ market: "BTC", side: "buy", size: "0.002", price: "95000" }), (e: { code: string }) => e.code === "not_approved", "nothing is signed before the client approves the key");
  hl.deposit(client.address, "1000");
  assert.equal((await hl.approve(client, mandate.agent as Address)).status, "ok");
  assert.equal((await order({ market: "BTC", side: "buy", size: "0.002", price: "95000" })).state, "resting");
  await assert.rejects(order({ market: "ETH", side: "buy", size: "0.1", price: "3400" }), (e: { code: string }) => e.code === "market_not_allowed");

  const read = async (account: PrivateKeyAccount) => d.request(`/v1/seats/${agentId}/trading`, { headers: await signSeatRead(account, agentId, d.config.publicUrl) });
  const record = (await (await read(client)).json()) as { mandate: { words: { label: string }[] }; stopped: unknown; actions: { kind: string; decision: string; refusal: { code: string } | null }[]; live: { approved: boolean; orders: unknown[] } };
  assert.deepEqual(record.mandate.words.map((w) => w.label), ["Account", "Agent key", "Markets", "Largest position", "Leverage", "Loss limits", "Orders", "Ends", "To stop"]);
  assert.deepEqual(record.actions.map((a) => [a.kind, a.decision, a.refusal?.code ?? null]), [["order", "refused", "not_approved"], ["set_leverage", "signed", null], ["order", "signed", null], ["order", "refused", "market_not_allowed"]]);
  assert.deepEqual([record.stopped, record.live.approved, record.live.orders.length], [null, true, 1]);
  const stranger = await d.client();
  assert.notEqual((await read(stranger)).status, 200, "only the holder reads the record");

  const stop = async (account: PrivateKeyAccount) => {
    const at = now();
    return d.post(`/v1/seats/${agentId}/trading/stop`, { at, signature: await account.signMessage({ message: seatMessage(agentId, d.config.publicUrl, at, hashJson(STOP_TRADING)) }) });
  };
  assert.notEqual((await stop(stranger)).status, 200, "only the holder stops it");
  const stopped = await stop(client);
  const body = (await stopped.json()) as { stopped: { by: string }; cancelled: { ok: boolean }[]; closed: unknown[] };
  assert.equal(stopped.status, 200, JSON.stringify(body));
  assert.deepEqual([body.stopped.by, body.cancelled.map((c) => c.ok), body.closed], ["client", [true], []]);
  assert.deepEqual(hl.resting(client.address), []);
  await assert.rejects(order({ market: "BTC", side: "buy", size: "0.002", price: "95000" }), (e: { code: string }) => e.code === "stopped");
});
