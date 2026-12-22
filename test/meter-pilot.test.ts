import assert from "node:assert/strict";
import { test } from "node:test";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { DEV_PRICES, loadConfig } from "../src/config.ts";
import { deskWorld } from "./desk-world.ts";

const env = { SA_PRICE_RUN_MINUTE: "0.1", SA_RUN_PAYOUT: "agent", SA_SPECIALIST_FEE_MAX: "5" };
const task = { product: "run", mode: "task", minutes: 8, brief: "Check the documentation and cite each source." } as const;

test("the metered pilot checks the client and payer without restricting fixed-price work", async (t) => {
  const pilot = privateKeyToAccount(generatePrivateKey());
  const d = await deskWorld({ env: { ...env, SA_RUN_PILOT: pilot.address } });
  t.after(() => d.stop());
  await d.addAgent("pool", await d.client());
  const visitor = await d.client(10_000_000n);
  assert.equal(d.config.runMeter?.pilot, true);
  assert.throws(() => loadConfig({ ...DEV_PRICES, SA_RUN_PILOT: pilot.address }), /SA_PRICE_RUN_MINUTE/);
  await assert.rejects(d.quote({ ...task, client: visitor.address }), /not_invited/);
  await d.quote({ product: "run", client: visitor.address, docsUrl: "https://docs.example.com/", brief: task.brief });
  const quote = await d.quote({ ...task, client: pilot.address });
  const pay = () => d.payer(visitor)(`http://desk.test/v1/quotes/${quote.quoteId}/pay`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ signature }),
  });
  const signature = await d.sign(pilot, quote);
  assert.equal((await pay()).status, 403);
  assert.equal(await d.balance(visitor.address), 10_000_000n);
  d.config.runPilot = visitor.address;
  assert.equal((await pay()).status, 403);
  assert.equal(await d.balance(visitor.address), 10_000_000n);
  assert.equal(d.store.quotes.get(quote.quoteId)?.status, "open");
});
