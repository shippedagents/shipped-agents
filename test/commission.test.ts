import assert from "node:assert/strict";
import { test } from "node:test";
import { domainSeparator, getAddress, keccak256, stringToBytes } from "viem";
import { DEV_PRICES, loadConfig } from "../src/config.ts";
import { DeskError } from "../src/errors.ts";
import { verifiedForecast } from "../src/pinned/commission.ts";
import type { HoldingView } from "../src/pinned/holdings.ts";
import { buildQuote, quoteRequest, termsOf, type Terms } from "../src/quote.ts";
import { holding, PAYER, sealed, signing, TOKEN, WALLET } from "./pinned-world.ts";

const now = Date.parse("2028-01-08T00:00:00Z") / 1000;
const holdUntil = Date.parse("2028-01-24T00:00:00Z") / 1000;
const holdingPin = holding({ holdUntil });
const token = getAddress(TOKEN);
const tx = keccak256(stringToBytes("example purchase"));
const skillHash = keccak256(stringToBytes("example research bundle"));
const skill = { id: "sample-forecast", version: 1, skillVersion: "2.0.0", hash: skillHash };
const hosts = ["api.example.test"];
const domain = { name: "Example Forecast", version: "1" };
const type = "PayoutLines(address holder,string week,PayoutLine[] lines,uint64 time,uint64 nonce)PayoutLine(uint32 outcome,string market,string side,uint16 probabilityBps)";
const fields = {
  holder: { is: "signer" }, week: { is: "utcWeek" }, lines: { items: [1, 20] },
  "lines[].outcome": { range: ["0", "4294967295"], distinct: true },
  "lines[].market": { length: [1, 400] }, "lines[].side": { length: [1, 200] },
  "lines[].probabilityBps": { range: ["100", "9900"] },
  time: { is: "now", within: 120 }, nonce: { is: "fresh" },
};
const config = loadConfig({
  ...DEV_PRICES, SA_CHAIN_ID: "4663", SA_PRICE_JOB_MIN: "5", SA_PRICE_JOB_MAX: "500", SA_HIRE_MIN: "100",
  ...sealed({
    SA_INVITED_SINGLE_JOBS: "1",
    SA_PINNED_HOLDINGS: JSON.stringify([holdingPin]),
    SA_PINNED_HOLDINGS_CAP: (BigInt(holdingPin.maxIn) + BigInt(holdingPin.maxGas)).toString(),
    SA_PINNED_SIGNING: JSON.stringify([signing({ domain, type, fields, hosts, skill: { hash: skillHash, hosts } })]),
  }),
});
const held: HoldingView = {
  agentId: "7", wallet: WALLET, token, state: "held", holdUntil, holdUntilAt: new Date(holdUntil * 1000).toISOString(),
  bought: holdingPin.minHold, decimals: 18, tx, boughtAt: now - 60, balance: holdingPin.minHold, checkedAt: now, doneAt: null, doneReason: null,
};
const page = "https://example.test/payout#commissioned";
const disclosure = {
  version: 1, label: "Commissioned", page, operator: "Shipped Agents", compensation: "fixed-fee research", holderRewards: true,
  weeks: ["2028-01-10", "2028-01-17"], wallets: [{ id: "7", wallet: WALLET }],
};
const request = quoteRequest.parse({
  product: "job", agent: "7", client: PAYER, reviewer: "0x0000000000000000000000000000000000003003", amount: "5",
  title: "One probability report", brief: `Commissioned research. See ${page}. Check receipt ${tx}. Submit one PayoutLines batch only if eligible.`,
  visibility: "parties", deadline: now + 14 * 86400, skills: [skill.id],
});
const quote = buildQuote(request, {
  config, now, provider: "0x0000000000000000000000000000000000004004", registry: "0x0000000000000000000000000000000000005005",
  agentId: 7n, agentWallet: WALLET, single: true, pins: [skill],
  signs: { signer: WALLET, domain: domainSeparator({ domain }), type: keccak256(stringToBytes(type)), perWeek: 1, skillHash },
});
const terms = termsOf({ terms: quote.document, private: JSON.stringify(quote.private) });
const lookup = (id: string) => id === held.agentId ? held : undefined;
const read = async () => JSON.stringify(disclosure);

test("a private invitation matches the pinned forecast, operator receipt and public disclosure", async () => {
  const urls: string[] = [];
  assert.equal(await verifiedForecast(terms, config, lookup, now, async (url) => {
    urls.push(url);
    return read();
  }), true);
  assert.deepEqual(urls, ["https://example.test/payout/commissions.json"]);
  const wallets = [{ id: "8", wallet: quote.terms.provider }, ...disclosure.wallets];
  assert.equal(await verifiedForecast(terms, config, lookup, now, async () => JSON.stringify({ ...disclosure, wallets })), true);
});

test("a brief naming the product grants nothing without its signing skill and makes no disclosure request", async () => {
  let reads = 0;
  for (const signs of [undefined, { ...terms.signs!, skillHash: tx }]) {
    assert.equal(await verifiedForecast({ ...terms, signs }, config, lookup, now, async () => { reads++; return read(); }), false);
  }
  assert.equal(reads, 0);
});

test("the signed scope must match a single invited private job through the holding deadline", async () => {
  const changes: Partial<Terms>[] = [
    { visibility: "public" }, { invitedSingle: undefined }, { workroom: true }, { subagents: true },
    { agentWallet: PAYER }, { client: WALLET }, { payment: "x402" },
    { price: { ...terms.price, amount: "6000000" } }, { price: { ...terms.price, asset: `eip155:4663:${token}` } },
    { price: { ...terms.price, asset: terms.price.asset.replace("eip155:4663:", "eip155:1:") } },
    { signs: { ...terms.signs!, type: tx } }, { signs: { ...terms.signs!, signer: PAYER } },
    { signs: { ...terms.signs!, domain: tx } }, { signs: { ...terms.signs!, perWeek: 2 } },
    { catalog: [{ ...skill, hash: tx }] }, { catalog: [{ ...skill, id: "other-forecast" }] },
    { deadline: holdUntil + 1 }, { deadline: now + 86400 }, { brief: terms.brief.replace("Commissioned", "") },
    { brief: terms.brief.replace(tx, "") }, { brief: terms.brief.replace(page, "") },
  ];
  for (const change of changes) await assert.rejects(verifiedForecast({ ...terms, ...change }, config, lookup, now, read), DeskError, JSON.stringify(change));
});

test("wrong signing hosts, missing holdings and mismatched receipts cannot authorize a forecast", async () => {
  const pin = config.pinnedSigning[0]!;
  const wrong = ["other.example.test"];
  for (const changed of [{ ...pin, hosts: wrong }, { ...pin, skill: { ...pin.skill!, hosts: wrong } }]) {
    await assert.rejects(verifiedForecast(terms, { ...config, pinnedSigning: [changed] }, lookup, now, read), DeskError);
  }
  for (const entry of [
    undefined, { ...held, wallet: PAYER }, { ...held, state: "buying" as const },
    { ...held, tx: null }, { ...held, bought: (BigInt(holdingPin.minHold) - 1n).toString() }, { ...held, balance: "0" },
  ]) {
    await assert.rejects(verifiedForecast(terms, config, () => entry, now, read), DeskError);
  }
});

test("disclosure failures and mismatched commissioning details stop the hire", async () => {
  for (const change of [
    { operator: "Other" }, { compensation: "performance" }, { holderRewards: false }, { page: "https://example.test/" },
    { wallets: [] }, { wallets: [{ id: "7", wallet: PAYER }] }, { wallets: [{ id: "8", wallet: WALLET }] },
    { wallets: [...disclosure.wallets, { id: "7", wallet: PAYER }] }, { wallets: [...disclosure.wallets, { id: "8", wallet: WALLET }] },
    { weeks: ["2028-01-10", "2028-01-18"] }, { weeks: ["2028-01-10T00:00:00Z", "2028-01-17"] }, { extra: true },
  ]) {
    await assert.rejects(verifiedForecast(terms, config, lookup, now, async () => JSON.stringify({ ...disclosure, ...change })), DeskError, JSON.stringify(change));
  }
  await assert.rejects(verifiedForecast(terms, config, lookup, now, async () => "<html>"), DeskError);
  await assert.rejects(verifiedForecast(terms, config, lookup, now, async () => { throw new Error("offline"); }), DeskError);
});
