import assert from "node:assert/strict";
import { after, test } from "node:test";
import type { Address } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { CheckFailed, createClient } from "../src/client.ts";
import { DEV_PRICES, loadConfig } from "../src/config.ts";
import { QuoteError, taskPrice } from "../src/quote.ts";
import { AGENT_WALLET, fakeDesk, recording, registryNode, SPECIALIST_WALLET } from "./fake-desk.ts";

const meter = { SA_PRICE_RUN_MINUTE: "0.1", SA_RUN_PAYOUT: "agent" };
const node = await registryNode();
after(() => node.close());

test("specialist hires have their own switch: off without SA_SPECIALIST_FEE_MAX, which needs agent payouts", () => {
  const off = loadConfig({ ...DEV_PRICES, ...meter }).runMeter!;
  assert.deepEqual([off.payout, off.specialists, off.specialistFeeMax], ["agent", undefined, undefined]);
  const on = loadConfig({ ...DEV_PRICES, ...meter, SA_SPECIALIST_FEE_MAX: "2.5" }).runMeter!;
  assert.deepEqual([on.payout, on.specialists, on.specialistFeeMax], ["agent", true, "2500000"]);
  for (const env of [{ ...meter, SA_RUN_PAYOUT: "desk" }, { SA_PRICE_RUN_MINUTE: "0.1" }, { ...meter, SA_SPECIALIST_FEE_MAX: "0" }]) {
    assert.throws(() => loadConfig({ ...DEV_PRICES, SA_SPECIALIST_FEE_MAX: "2.5", ...env }), /SA_SPECIALIST_FEE_MAX/, JSON.stringify(env));
  }
});

test("the desk quotes a specialist fee up to its maximum and refuses one over it", () => {
  const config = loadConfig({ ...DEV_PRICES, ...meter, SA_SPECIALIST_FEE_MAX: "2.5" });
  const request = { minutes: 10, specialist: { agent: "13", fee: "2.5", brief: "Compare the closing prices for the last two Fridays." } };
  assert.equal(taskPrice(request, config), 3_500_000n);
  assert.throws(() => taskPrice({ ...request, specialist: { ...request.specialist, fee: "2.500001" } }, config), (e: QuoteError) => e.code === "bad_request" && /at most 2.5 USDG/.test(e.message));
  assert.throws(() => taskPrice(request, loadConfig({ ...DEV_PRICES, ...meter })), (e: QuoteError) => e.code === "agent_unavailable");
});

test("before signing, the client holds the fee to the published maximum and both wallets to the identity registry", async () => {
  const hire = (rpc: string, tamper?: (desk: ReturnType<typeof fakeDesk>) => void) => {
    const desk = fakeDesk({ env: { ...meter, SA_SPECIALIST_FEE_MAX: "5" } });
    const agents = ["12", "13"].map((agentId) => ({ agentId, free: true, takes: ["run"] }));
    desk.tamper.intercept = (request) => (new URL(request.url).pathname === "/v1/agents" ? Response.json({ agents }) : undefined);
    tamper?.(desk);
    const signer = recording(privateKeyToAccount(generatePrivateKey()));
    const client = createClient({ desk: "https://desk.test", chainId: 4663, wallet: signer.wallet, fetch: desk.fetch, rpc, limit: "2" });
    const request = {
      product: "run", mode: "task", agent: "12", minutes: 10, client: signer.address, brief: "Summarize last week's exchange prices with sources.",
      specialist: { agent: "13", fee: "0.2", brief: "Compare the closing prices for the last two Fridays." },
    } as const;
    return { run: () => client.commissionRun(request, { maxPrice: "2" }), desk, signer };
  };
  const honest = hire(node.url);
  await honest.run();
  assert.equal(honest.desk.payments.length, 1);

  const refused = async (rpc: string, why: RegExp, tamper?: (desk: ReturnType<typeof fakeDesk>) => void) => {
    const { run, desk, signer } = hire(rpc, tamper);
    await assert.rejects(run(), (error: Error) => error instanceof CheckFailed && why.test(error.message));
    assert.deepEqual([signer.signed.length, desk.payments.length], [0, 0]);
  };
  // A desk that publishes a lower maximum than the fee it quotes.
  await refused(node.url, /specialist, wallet, fee or private brief/, (desk) => {
    desk.tamper.config = (c) => ({ ...c, runMeter: { ...(c.runMeter as object), specialistFeeMax: "100000" } });
  });
  // The registry names another wallet for the specialist, or for the lead.
  const other = "0x00000000000000000000000000000000000000b3" as Address;
  for (const wallets of [{ "12": AGENT_WALLET, "13": other }, { "12": other, "13": SPECIALIST_WALLET }]) {
    const named = await registryNode(wallets);
    try {
      await refused(named.url, /not the one the identity registry names/);
    } finally {
      await named.close();
    }
  }
  // Nothing is signed when the registry cannot be read.
  const gone = await registryNode();
  await gone.close();
  await refused(gone.url, /identity registry could not be read/);
});
