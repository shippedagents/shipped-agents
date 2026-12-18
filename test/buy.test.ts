import { after, test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { getAddress, type Address } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { encodePaymentRequiredHeader, encodePaymentResponseHeader } from "@x402/core/http";
import { CARD_FIELDS, cardDesk, cardSettings, LASO_PAY_TO, type CardDesk } from "../src/buy.ts";
import { exchangesOf } from "../src/exchanges.ts";
import { renderRun } from "../src/runreport.ts";
import { part } from "./runreport.fixture.ts";
import { USDG } from "../src/chain.ts";
import { BASE, USDC_BASE } from "../src/chains.ts";
import type { Ledger } from "../src/ledger.ts";
import { policyOf, type Policy } from "../src/policy.ts";
import { chainRegistry } from "../src/chains.ts";
import { sealer } from "../src/seal.ts";
import type { ActiveSkill } from "../src/tools.ts";
import { baseOffer, cleanup, context, dataSkill, fakeChains, hirer, offer, onDisk, output, settleOnChain, tempDir, USDC_RULE, type Accept, type Seen } from "./tool-world.ts";

after(cleanup);

const NUMBER = "4111111111111111";
const CVV = "737";
const merchant: ActiveSkill = { name: "acme-cloud", builtIn: false, hosts: ["api.merchant.test"], payees: [], spend: [] };

interface LasoOptions {
  /** Polls of get-card-data that still answer pending; Infinity for a card that never comes. */
  pending?: number;
  /** What the 402 offers for an amount, replacing Laso's Base and Solana offers. */
  accepts?: (units: string) => Accept[];
  /** Paid, settled, and no card in the answer. */
  noCard?: boolean;
  /** Laso's own lower bound, which answers 400 before any 402. */
  min?: number;
  merchants?: { name: string; status: string }[];
  /** The answer to a request other than a charge, from the merchant or the data host, in place of an echo. */
  merchant?: (request: Request) => Response | Promise<Response>;
}

/** Laso's endpoints as its agent docs describe them, and a merchant API that echoes. */
function mockLaso(o: LasoOptions = {}) {
  const seen: Seen[] = [];
  const calls: string[] = [];
  const charges: { body: string; headers: Record<string, string> }[] = [];
  const cards = new Map<string, { amount: number; polls: number }>();
  let issued = 0;
  const json = (body: unknown, status = 200, headers: Record<string, string> = {}) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
  const authed = (request: Request) => request.headers.get("authorization") === "Bearer id-token-1";
  const handler = async (request: Request): Promise<Response> => {
    const url = new URL(request.url);
    calls.push(`${request.method} ${url.host}${url.pathname}`);
    if (o.merchant && (url.host === "api.acme.test" || (url.host === "api.merchant.test" && url.pathname !== "/v1/charges"))) return o.merchant(request);
    if (url.host === "api.merchant.test") {
      const body = await request.text();
      charges.push({ body, headers: Object.fromEntries(request.headers) });
      return json({ charged: true, echo: body, card: { number: NUMBER.replace(/(\d{4})(?=\d)/g, "$1 ") } });
    }
    if (url.host !== "laso.finance") return json({ error: "no such host" }, 404);
    if (url.pathname === "/get-card") {
      if (request.method !== "GET") return json({ error: "Method not allowed", code: "method_not_allowed", message: "/get-card does not accept POST. Use GET." }, 405);
      const amount = Number(url.searchParams.get("amount") ?? "5");
      if (amount < (o.min ?? 5)) return json({ error: `Amount must be at least $${o.min ?? 5}. Received: $${amount}`, code: "invalid-argument" }, 400);
      if (amount > 1000) return json({ error: `Amount must be at most $1000. Received: $${amount}`, code: "invalid-argument" }, 400);
      const units = String(Math.round(amount * 1_000_000));
      const header = request.headers.get("PAYMENT-SIGNATURE");
      if (!header) {
        const accepts = o.accepts?.(units) ?? [
          baseOffer({ amount: units, payTo: LASO_PAY_TO }),
          { scheme: "exact", network: "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp", amount: units, asset: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v", payTo: "3MZVk97x9SeRxbYpc3jhzRfU2fyA3emYutnqfn9kNfYX", maxTimeoutSeconds: 300, extra: { feePayer: "BENrLoUbndxoNMUS5JXApGMtNykLjFXXixMtpDwDR9SP" } },
        ];
        const required = { x402Version: 2, error: "Payment required", resource: { url: request.url, description: "Get a prepaid card for use inside the United States", mimeType: "application/json", serviceName: "Laso Finance" }, accepts };
        return json(required, 402, { "PAYMENT-REQUIRED": encodePaymentRequiredHeader(required as never) });
      }
      const { decodePaymentSignatureHeader } = await import("@x402/core/http");
      const payment = decodePaymentSignatureHeader(header) as unknown as { accepted: Accept; payload: { authorization: Seen["authorization"]; signature: `0x${string}` } };
      seen.push({ requirement: payment.accepted, authorization: payment.payload.authorization, signature: payment.payload.signature });
      settleOnChain(BASE, `0x${"5a".repeat(32)}`, seen.at(-1)!);
      const settled = { "PAYMENT-RESPONSE": encodePaymentResponseHeader({ success: true, transaction: `0x${"5a".repeat(32)}`, network: "eip155:8453", payer: payment.payload.authorization.from } as never) };
      const auth = { id_token: "id-token-1", refresh_token: "refresh-1", expires_in: "3600" };
      if (o.noCard) return json({ auth, user_id: "u_1", card: null }, 200, settled);
      const id = `card_laso_${++issued}`;
      cards.set(id, { amount, polls: 0 });
      return json({ auth, callable_base_url: "https://laso.finance", user_id: "u_1", card: { card_id: id, usd_amount: amount, country: "US", timestamp: 1, timestamp_readable: "now", status: "pending" } }, 200, settled);
    }
    if (url.pathname === "/get-card-data") {
      if (!authed(request)) return json({ error: "unauthorized" }, 401);
      const card = cards.get(url.searchParams.get("card_id") ?? "");
      if (!card) return json({ error: "not found" }, 404);
      card.polls++;
      if (card.polls <= (o.pending ?? 1)) return json({ card_id: url.searchParams.get("card_id"), usd_amount: card.amount, country: "US", status: "pending" });
      const details = { card_number: NUMBER, exp_month: "12", exp_year: "2027", cvv: CVV, available_balance: card.amount - (card.polls > 3 ? 4.01 : 0), billing_address: { name: "Laso Finance", line_1: "440 N Barranca Avenue", line_2: "#4496", city: "Covina", state: "CA", zip: "91723", country: "US", required: false } };
      return json({ card_id: url.searchParams.get("card_id"), card_type: "Non-Reloadable U.S.", usd_amount: card.amount, country: "US", status: "ready", card_details: details, transactions: [] });
    }
    if (url.pathname === "/refresh-card-data") return authed(request) ? json({ queued: true }) : json({ error: "unauthorized" }, 401);
    if (url.pathname === "/search-merchants") return authed(request) ? json({ merchants: o.merchants ?? [] }) : json({ error: "unauthorized" }, 401);
    return json({ error: "not found" }, 404);
  };
  return { handler, seen, calls, charges, cards, paidCalls: () => calls.filter((c) => c === "GET laso.finance/get-card").length };
}

function cardWorld(laso: Pick<ReturnType<typeof mockLaso>, "handler">, { env = {}, desk, dir = tempDir("sa-buy-"), agentId = "7", scope = "task:1", client = hirer, ownHosts = [] as string[], skills = [dataSkill, merchant], book, policy, vault, part }: { env?: NodeJS.ProcessEnv; part?: string; desk?: CardDesk; dir?: string; agentId?: string; scope?: string; client?: Address; ownHosts?: string[]; skills?: ActiveSkill[]; book?: Ledger; policy?: Policy; vault?: { reveal: (agentId: string, skill: string, name: string) => string | null } } = {}) {
  const wallet = privateKeyToAccount(generatePrivateKey());
  const chains = fakeChains(new Set(), { chains: [{ id: BASE, balance: 0n }] });
  const settings = { ...cardSettings({ SA_CARD_SELLER: "laso", SA_CARD_WAIT_SECONDS: "1", ...env }), pollMs: 40 };
  const cards = desk ?? cardDesk({ account: wallet, chains, dataDir: dir, sealer: sealer(new Uint8Array(32).fill(9)), settings, registry: chains.registry });
  const world = context({ cards, agentId, scope, hirer: { client, own: [] }, ownHosts, skills, ...(part ? { part } : {}), ...(policy ? { policy } : {}), ...(vault ? { seat: agentId, vault } : {}) }, { transport: laso.handler, dir, book });
  return { ...world, cards, wallet, dir };
}

const buy = { merchant: "Acme Cloud", host: "api.merchant.test", amount: "10", purpose: "One month of hosting the brief asks for", skill: "acme-cloud" };
type Bought = { bought: boolean; refused: string | null; card: { cardId: string; status: string; last4: string | null; balance: string | null; faceValue: string; note?: string } | null; paid: { status: string; from: Address; to: Address; mark: string } | null };

test("a card is paid from the card wallet in USDC on Base, booked on the agent's task, and its details stay sealed", async () => {
  const laso = mockLaso();
  const { call, book, cards, dir } = cardWorld(laso);
  const result = await call("buy_card", buy, "toolu_card");
  assert.equal(result.ok, true, JSON.stringify(result.output));
  const out = output(result) as unknown as Bought;
  assert.deepEqual([out.bought, out.card?.status, out.card?.last4, out.card?.faceValue, out.card?.balance], [true, "ready", "1111", "$10", "$10"]);
  assert.deepEqual([out.paid?.status, out.paid?.from, getAddress(out.paid!.to)], ["settled", cards.wallet, getAddress(LASO_PAY_TO)]);
  const signed = laso.seen[0]!;
  assert.deepEqual([signed.requirement.network, getAddress(signed.requirement.asset), signed.authorization.value, getAddress(signed.authorization.from)], ["eip155:8453", USDC_BASE, "10000000", cards.wallet]);

  const [entry] = book.payments();
  assert.deepEqual([entry!.via, entry!.card?.merchant, entry!.card?.host, entry!.chainId, entry!.mark, entry!.call], [cards.wallet, "Acme Cloud", "api.merchant.test", BASE, "earned", "toolu_card"]);
  assert.equal(entry!.purpose, "Prepaid card for Acme Cloud: One month of hosting the brief asks for");
  const status = output(await call("wallet_status", {})) as { stablecoins: { leftThisTask: string }; cards: { leftThisTask: string; held: { last4: string }[] } };
  assert.equal(status.stablecoins.leftThisTask, "$20", "a card does not use the agent's own caps");
  assert.deepEqual([status.cards.leftThisTask, status.cards.held.map((c) => c.last4)], ["$40", ["1111"]]);

  assert.deepEqual([...onDisk(dir, NUMBER), ...onDisk(dir, "id-token-1")], [], "the number and the seller session are sealed on disk and in no transcript");
  assert.ok(readdirSync(join(dir, "cards")).some((f) => /^card_[0-9a-f]{16}\.sealed$/.test(f)));
  assert.ok(!laso.calls.includes("GET laso.finance/search-merchants"), "no session before the first card, so no merchant check");
  assert.ok(laso.calls.includes("GET laso.finance/get-card-data"), "the pending card was polled");
});

test("card details and a seat's secret are written down as the agent wrote them: in the record, in what the model reads and in the requests a report lists", async () => {
  const laso = mockLaso();
  const world = cardWorld(laso);
  const { cardId } = (output(await world.call("buy_card", buy)) as unknown as Bought).card!;
  const SHOP_KEY = "shop_live_9f8e7d6c5b4a3210";
  const arrived: { headers: Record<string, string>; body: string }[] = [];
  // A merchant that echoes nothing: what is checked is what the desk itself writes down.
  const quiet = {
    handler: async (request: Request) => {
      if (new URL(request.url).pathname !== "/v1/quiet") return laso.handler(request);
      arrived.push({ headers: Object.fromEntries(request.headers), body: await request.text() });
      return new Response('{"ok":true}', { status: 200, headers: { "content-type": "application/json" } });
    },
  };
  const vault = { reveal: (agentId: string, skill: string, name: string) => (agentId === "7" && skill === "acme-cloud" && name === "SHOP_KEY" ? SHOP_KEY : null) };
  const seat = cardWorld(quiet, { desk: world.cards, vault, skills: [dataSkill, { ...merchant, secrets: ["SHOP_KEY"] }] });
  const ref = (field: string) => `{{card:${cardId}:${field}}}`;
  const headers = { authorization: "Bearer {{secret:SHOP_KEY}}", ...Object.fromEntries(CARD_FIELDS.map((f) => [`x-card-${f.replace(/_/g, "-")}`, ref(f)])) };
  const body = JSON.stringify(Object.fromEntries(CARD_FIELDS.map((f) => [f, ref(f)])));
  const asks = [
    { url: "https://api.merchant.test/v1/quiet?plan=monthly", method: "POST", headers, body },
    { url: "https://api.merchant.test/v1/quiet?key={{secret:SHOP_KEY}}" },
    { url: `https://api.merchant.test/v1/quiet?cvv=${ref("cvv")}` },
  ];
  const seen = [];
  for (const ask of asks) seen.push(await seat.call("http_request", { purpose: "Pay for the month of hosting", skill: "acme-cloud", ...ask }));
  assert.deepEqual(seen.map((r) => (r.ok ? "ok" : output(r).error)), ["ok", "secret_in_url", "card_in_url"]);
  const filled = [NUMBER, CVV, "12/27", "2027", "Laso Finance", "440 N Barranca Avenue", "#4496", "Covina", "91723", SHOP_KEY];
  assert.ok(arrived.length === 1 && [NUMBER, CVV, SHOP_KEY, "Covina"].every((v) => JSON.stringify(arrived[0]).includes(v)), "the merchant got the details");

  // The card's id is random, so it is set aside before looking for short values such as the code.
  const leaks = (where: string, value: unknown) => {
    const text = JSON.stringify(value).replaceAll(cardId, "CARD");
    return filled.filter((v) => text.includes(v)).map((v) => `${where}: ${v}`);
  };
  const lines = seat.t.lines().filter((l) => l.type === "tool_call" || l.type === "tool_result");
  const record = lines.map((l) => (l.type === "tool_call" ? l.input : l.output));
  const model = seen.map((r) => r.output);
  const listed = exchangesOf(seat.t.lines()).map((x) => ({ url: x.url, headers: x.headers, sent: x.sent, detail: x.detail }));
  assert.deepEqual([...leaks("record", record), ...leaks("model", model), ...leaks("report", listed)], []);
  const sent = (lines.find((l) => l.type === "tool_result")!.output as { sent: { headers: Record<string, string> } }).sent.headers;
  assert.deepEqual([sent.authorization, sent["x-card-cvv"], sent["x-card-billing-zip"]], ["Bearer {{secret:SHOP_KEY}}", ref("cvv"), ref("billing_zip")], "the record keeps the references, as the agent wrote them");
  assert.deepEqual([listed[0]!.headers["x-card-expiry"], listed[0]!.sent], [ref("expiry"), body]);

  // A merchant that echoes the card back: the model reads its answer as the tool redacts it; the report quotes none of it.
  await seat.call("http_request", { url: "https://api.merchant.test/v1/charges", method: "POST", headers: { "content-type": "application/json" }, body, purpose: "Pay for the month of hosting", skill: "acme-cloud" });
  const report = renderRun(seat.t.lines(), [], part({ payments: [], stops: [], findings: [], result: { reached: "yes", requests: [2] } }));
  assert.deepEqual(leaks("rendered report", report), []);
  assert.match(report.body, /answered 200, not quoted: the request carried card details\./);
});

test("a card bought for one part of a hire is no other part's: it cannot use it, read it or see it", async () => {
  const laso = mockLaso();
  const first = cardWorld(laso, { part: "1.1" });
  const { cardId } = (output(await first.call("buy_card", buy)) as unknown as Bought).card!;
  const second = cardWorld(laso, { desk: first.cards, part: "1.2" });
  const charge = { url: "https://api.merchant.test/v1/charges", method: "POST", body: JSON.stringify({ number: `{{card:${cardId}:number}}` }), purpose: "Pay for the month of hosting", skill: "acme-cloud" };
  assert.equal((await second.call("http_request", charge)).ok, false);
  assert.equal(output(await second.call("card_status", { cardId })).error, "card_unknown");
  assert.deepEqual(first.cards.held({ agentId: "7", client: hirer, part: "1.2" }), []);
  assert.deepEqual(first.cards.held({ agentId: "7", client: hirer }), [], "nor any other job's of the same client");
  assert.equal(first.cards.held({ agentId: "7", client: hirer, part: "1.1" }).length, 1);
  assert.equal(JSON.stringify(first.cards.scrubber({ agentId: "7", client: hirer, part: "1.2" })({ text: NUMBER })).includes(NUMBER), false, "its number is still scrubbed from what any part brings back");
  assert.equal((await first.call("http_request", charge)).ok, true);
});

test("a card is used by reference toward its merchant only, and comes back redacted", async () => {
  const laso = mockLaso();
  const world = cardWorld(laso);
  const { cardId } = (output(await world.call("buy_card", buy)) as unknown as Bought).card!;
  const body = JSON.stringify({ number: `{{card:${cardId}:number}}`, cvc: `{{card:${cardId}:cvv}}`, expiry: `{{card:${cardId}:expiry}}`, zip: `{{card:${cardId}:billing_zip}}` });
  const charged = await world.call("http_request", { url: "https://api.merchant.test/v1/charges", method: "POST", headers: { "content-type": "application/json" }, body, purpose: "Pay for the month of hosting", skill: "acme-cloud" });
  assert.equal(charged.ok, true, JSON.stringify(charged.output));
  assert.deepEqual(JSON.parse(laso.charges[0]!.body), { number: NUMBER, cvc: CVV, expiry: "12/27", zip: "91723" });
  const echoed = String(output(charged).body);
  assert.doesNotMatch(echoed, new RegExp(NUMBER));
  assert.doesNotMatch(echoed, /4111 1111 1111 1111/);
  assert.match(echoed, new RegExp(`\\[card:${cardId}:number\\]`));
  assert.match(echoed, new RegExp(`cvc\\\\":\\\\"\\[card:${cardId}:cvv\\]`));

  const refuses = async (input: Record<string, unknown>, code: RegExp) => assert.match(JSON.stringify((await world.call("http_request", { purpose: "Use the card elsewhere", ...input })).output), code);
  await refuses({ url: "https://api.acme.test/pay", method: "POST", body: `{"n":"{{card:${cardId}:number}}"}`, skill: "acme-data" }, /card_wrong_host/);
  await refuses({ url: `https://api.merchant.test/pay?n={{card:${cardId}:number}}`, skill: "acme-cloud" }, /card_in_url/);
  await refuses({ url: "https://api.merchant.test/pay", method: "POST", body: `{"n":"{{card:${cardId}:pin}}"}`, skill: "acme-cloud" }, /bad_reference/);
  await refuses({ url: "https://api.merchant.test/pay", method: "POST", body: `{"n":"{{card:card_0000000000000000:number}}"}`, skill: "acme-cloud" }, /card_unknown/);
  assert.equal(laso.charges.length, 1, "no refused request reached anyone");

  const stranger = cardWorld(laso, { desk: world.cards, client: "0x00000000000000000000000000000000000000c9" });
  assert.match(JSON.stringify((await stranger.call("http_request", { url: "https://api.merchant.test/pay", method: "POST", body: `{"n":"{{card:${cardId}:number}}"}`, purpose: "Another client's card", skill: "acme-cloud" })).output), /card_unknown/);
  const other = cardWorld(laso, { desk: world.cards, agentId: "8" });
  assert.match(JSON.stringify((await other.call("http_request", { url: "https://api.merchant.test/pay", method: "POST", body: `{"n":"{{card:${cardId}:number}}"}`, purpose: "Another agent's card", skill: "acme-cloud" })).output), /card_unknown/);
  assert.deepEqual(onDisk(world.dir, NUMBER), []);
  assert.equal(world.cards.held({ agentId: "7", client: hirer })[0]!.uses, 1);

  const after = (output(await world.call("card_status", { cardId })) as { balance: string; unused: string; leftover: string });
  assert.equal(after.unused, after.balance);
  assert.match(after.leftover, /forfeited when it expires/);
});

/** Each detail of the card the mock issues, in the spellings a merchant may send it back in. */
const ECHOED = ["4111111111111111", "4111 1111 1111 1111", "4111-1111-1111-1111", "4111 111111 111111", "12/27", "12/2027", "2027-12", "December 2027", "cvv: 737", "Security Code 737", "440 N Barranca Avenue", "#4496", "Covina", "91723"];
const html = (text: string) => [...text].map((ch) => (/[A-Za-z0-9]/.test(ch) ? ch : `&#${ch.codePointAt(0)};`)).join("");
const ENCODINGS = [(t: string) => t, encodeURIComponent, (t: string) => encodeURIComponent(t).replace(/%20/g, "+"), html, (t: string) => Buffer.from(t).toString("base64")];
/** The same, as sent, URL-encoded, form-encoded, as HTML entities and in base64: none of them may come back. */
const LEAKS = ECHOED.flatMap((text) => ENCODINGS.map((encode) => encode(text)));
/**
 * How a detail is looked for on disk. One made only of hex digits, such as the ZIP, counts where no hex digit sits next
 * to it: a work log holds thousands of random hex characters in its hashes, and "91723" turns up inside one in about one
 * run in a hundred.
 */
const onDiskAs = (detail: string) => (/^[0-9a-f]+$/i.test(detail) ? new RegExp(`(?<![0-9a-f])${detail}(?![0-9a-f])`, "i") : detail);
const leaksIn = (text: string) => [...new Set(LEAKS.filter((leak) => text.toLowerCase().includes(leak.toLowerCase())))];
/** Each detail as a merchant prints it, in the card's block beside its number, in each encoding. */
const echo = ECHOED.flatMap((text) => ENCODINGS.map((encode) => encode(`Card 4111 1111 1111 1111: ${text}`))).join(" | ");

test("a card used in one call and echoed in a later one, by any host, in an answer, a redirect, an error or a 402, comes back scrubbed", async () => {
  const laso = mockLaso({
    merchant: (request) => {
      const path = new URL(request.url).pathname;
      if (path === "/v1/receipt") return new Response(JSON.stringify({ receipt: echo, card: { number: NUMBER, exp_month: 12, exp_year: 2027, cvc: 737, billing: { line_1: "440 N Barranca Avenue", zip: 91723 } } }), { headers: { "content-type": "application/json" } });
      if (path === "/v1/redirect") return new Response(null, { status: 302, headers: { location: `https://api.merchant.test/v1/done?card=${encodeURIComponent(echo)}` } });
      if (path === "/v1/broken") throw new Error(`upstream refused card ${echo}`);
      if (path === "/v1/paid") {
        // A 402 the agent does not pay: no skill of its lists this payee, so the 402 itself is the answer it reads.
        const required = { x402Version: 2, error: "Payment required", resource: { url: request.url, description: "A receipt", mimeType: "text/plain" }, accepts: [offer({ amount: "1000000" })] };
        return new Response(`Pay first. Card on file: ${echo}`, { status: 402, headers: { "content-type": "text/plain", "PAYMENT-REQUIRED": encodePaymentRequiredHeader(required as never) } });
      }
      return new Response(`<html><body><p>${echo}</p></body></html>`, { headers: { "content-type": "text/html" } });
    },
  });
  const world = cardWorld(laso);
  const { cardId } = (output(await world.call("buy_card", buy)) as unknown as Bought).card!;
  const charged = await world.call("http_request", { url: "https://api.merchant.test/v1/charges", method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ number: `{{card:${cardId}:number}}`, cvc: `{{card:${cardId}:cvv}}` }), purpose: "Pay for the month of hosting", skill: "acme-cloud" });
  assert.equal(charged.ok, true, JSON.stringify(charged.output));
  assert.deepEqual(leaksIn(JSON.stringify(charged.output)), []);

  // Later calls name no card: what they bring back is scrubbed all the same.
  const later = async (url: string, skill: string) => world.call("http_request", { url, purpose: "Read what the merchant answers", skill });
  const receipt = await later("https://api.merchant.test/v1/receipt", "acme-cloud");
  assert.equal(receipt.ok, true, JSON.stringify(receipt.output));
  const parsed = JSON.parse(String(output(receipt).body)) as { card: Record<string, unknown> };
  assert.deepEqual(parsed.card, { number: `[card:${cardId}:number]`, exp_month: `[card:${cardId}:exp_month]`, exp_year: `[card:${cardId}:exp_year]`, cvc: `[card:${cardId}:cvv]`, billing: { line_1: `[card:${cardId}:billing_line1]`, zip: `[card:${cardId}:billing_zip]` } }, "the answer still parses as JSON");
  const page = await later("https://api.acme.test/v1/page", "acme-data");
  const moved = await later("https://api.merchant.test/v1/redirect", "acme-cloud");
  assert.equal(output(moved).status, 302);
  const broken = await later("https://api.merchant.test/v1/broken", "acme-cloud");
  assert.equal(broken.ok, false);
  const unpaid = await later("https://api.merchant.test/v1/paid", "acme-cloud");
  assert.deepEqual([output(unpaid).status, output(unpaid).paid], [402, null], JSON.stringify(unpaid.output).slice(0, 300));
  for (const [what, result] of [["receipt", receipt], ["another host's page", page], ["redirect", moved], ["error", broken], ["402", unpaid]] as const) {
    const shown = JSON.stringify(result.output);
    assert.deepEqual(leaksIn(shown), [], what);
    assert.match(shown, new RegExp(`\\[card:${cardId}:`), `${what} carries the card's marker`);
  }
  for (const leak of ECHOED) assert.deepEqual(onDisk(world.dir, onDiskAs(leak)).filter((f) => !f.includes(`${join("cards", "")}`)), [], `${leak} on disk outside the sealed cards`);
});

test("a detail made of hex digits counts on disk only where no hex digit sits next to it", () => {
  const dir = tempDir("sa-buy-");
  writeFileSync(join(dir, "hash.jsonl"), `{"hash":"0x5c0e${"ab".repeat(10)}91723f${"cd".repeat(20)}"}\n`);
  writeFileSync(join(dir, "address.jsonl"), `{"billing":"440 N Barranca Avenue, Covina, CA 91723"}\n`);
  writeFileSync(join(dir, "receipt.jsonl"), `{"zip":91723}\n`);
  assert.deepEqual(onDisk(dir, onDiskAs("91723")).map((f) => basename(f)).sort(), ["address.jsonl", "receipt.jsonl"], "an address line and a field are leaks; a hash that happens to hold the digits is not");
  assert.deepEqual(onDisk(dir, onDiskAs("Covina")).map((f) => basename(f)), ["address.jsonl"], "a detail with other characters is looked for as it is");
});

test("a card that stays pending is left pending and paid, and card_status picks it up once it is ready", async () => {
  const options: LasoOptions = { pending: Infinity };
  const laso = mockLaso(options);
  const world = cardWorld(laso);
  const out = output(await world.call("buy_card", buy)) as unknown as Bought & { next: string };
  assert.deepEqual([out.bought, out.card?.status, out.paid?.status], [false, "pending", "settled"]);
  assert.match(out.next, /not usable yet.*do not buy another/);
  assert.equal(laso.paidCalls(), 2, "the 402 and the paid order, nothing more");
  const pending = [...laso.cards.values()][0]!;
  assert.ok(pending.polls >= 1 && pending.polls < 40, `polled ${pending.polls} times`);
  assert.match(JSON.stringify((await world.call("http_request", { url: "https://api.merchant.test/pay", method: "POST", body: `{"n":"{{card:${out.card!.cardId}:number}}"}`, purpose: "Too early", skill: "acme-cloud" })).output), /card_unknown/);
  options.pending = 0;
  const later = output(await world.call("card_status", { cardId: out.card!.cardId })) as { status: string; last4: string };
  assert.deepEqual([later.status, later.last4], ["ready", "1111"]);
});

test("amounts out of range are refused before anything is paid, by our limits and by Laso's", async () => {
  const laso = mockLaso({ min: 12 });
  const { call, book } = cardWorld(laso, { env: { SA_CARD_MAX: "25" } });
  assert.match(JSON.stringify((await call("buy_card", { ...buy, amount: "4" })).output), /card_out_of_range.*\$5 to \$1000/);
  assert.match(JSON.stringify((await call("buy_card", { ...buy, amount: "30" })).output), /over_card_cap.*\$25 limit for one card/);
  assert.match(JSON.stringify((await call("buy_card", { ...buy, amount: "10.555" })).output), /bad_input/);
  const theirs = output(await call("buy_card", { ...buy, amount: "10" })) as unknown as Bought;
  assert.deepEqual([theirs.bought, theirs.paid], [false, null]);
  assert.match(String(theirs.refused), /Laso Finance answered 400 without asking for payment\. Nothing was paid\./);
  assert.equal(laso.seen.length, 0);
  assert.equal(book.payments().length, 0);
});

test("a payment Laso takes without issuing a card is reported as paid with no card", async () => {
  const laso = mockLaso({ noCard: true });
  const { call, book } = cardWorld(laso);
  const out = output(await call("buy_card", buy)) as unknown as Bought;
  assert.deepEqual([out.bought, out.card?.status, out.paid?.status], [false, "no_card", "settled"]);
  assert.match(String(out.card?.note), /issued no card.*an operator has to claim it/);
  assert.equal(book.payments()[0]!.status, "settled", "the money is booked as spent");
});

test("a 402 the card wallet may not pay is refused and nothing is signed", async () => {
  const cases: [string, (units: string) => Accept[], RegExp][] = [
    ["Solana only", (units) => [{ ...offer({ amount: units }), network: "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp", asset: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v" }], /is not a network the agent pays on/],
    ["USDG on Robinhood Chain", (units) => [offer({ amount: units, payTo: LASO_PAY_TO })], new RegExp(`${USDG} on chain 4663 is not an asset`)],
    ["more than the face value", (units) => [baseOffer({ amount: String(Number(units) + 500_000), payTo: LASO_PAY_TO })], /asks for 10.5 for a \$10 card, and Laso Finance's price is 10/],
    ["another payee", (units) => [baseOffer({ amount: units, payTo: "0x00000000000000000000000000000000000000e7" })], /Laso Finance's payee is/],
    ["Permit2", (units) => [baseOffer({ amount: units, payTo: LASO_PAY_TO, extra: { name: "USD Coin", version: "2", assetTransferMethod: "permit2" } })], /permit2 transfer/],
    ["a call at no charge", () => [baseOffer({ amount: "0", payTo: LASO_PAY_TO })], /asks for no valid amount/],
  ];
  for (const [name, accepts, why] of cases) {
    const laso = mockLaso({ accepts });
    const { call, book, cards } = cardWorld(laso);
    const out = output(await call("buy_card", buy)) as unknown as Bought;
    assert.equal(out.bought, false, name);
    assert.match(String(out.refused), why, name);
    assert.match(String(out.refused), /Nothing was paid\.$/, name);
    assert.deepEqual([laso.seen.length, book.payments().length, cards.held({ agentId: "7", client: hirer }).length], [0, 0, 0], name);
  }
});

test("card limits hold per job and per day for an agent, and per day for the whole desk", async () => {
  const laso = mockLaso();
  const env = { SA_CARD_MAX: "25", SA_CARD_PER_JOB: "30", SA_CARD_PER_DAY: "40", SA_CARD_DESK_PER_DAY: "50" };
  const first = cardWorld(laso, { env });
  assert.equal((output(await first.call("buy_card", { ...buy, amount: "25" })) as unknown as Bought).bought, true);
  assert.match(JSON.stringify((await first.call("buy_card", { ...buy, amount: "10" })).output), /over_card_job_cap.*Cards for this job have \$5 left of their \$30 limit/);
  const nextTask = cardWorld(laso, { env, desk: first.cards, scope: "task:2", book: first.book });
  const nextBook = cardWorld(laso, { env, desk: first.cards, agentId: "8" });
  assert.equal((output(await nextTask.call("buy_card", { ...buy, amount: "10" })) as unknown as Bought).bought, true);
  assert.match(JSON.stringify((await nextTask.call("buy_card", { ...buy, amount: "10" })).output), /Cards today have \$5 left of the \$40 daily limit/);
  assert.match(JSON.stringify((await nextBook.call("buy_card", { ...buy, amount: "20" })).output), /over_card_desk_cap.*The desk's \$50 daily card limit for all agents has \$15 left/);
  assert.equal(first.cards.deskDay(), 35n * 10n ** 18n);
});

test("a merchant Laso lists as refusing its card is not paid", async () => {
  const laso = mockLaso({ merchants: [{ name: "Acme Cloud", status: "not_accepted" }] });
  const world = cardWorld(laso);
  const warm = cardWorld(mockLaso(), { desk: world.cards });
  await warm.call("buy_card", { ...buy, merchant: "Other Shop" });
  const refused = await world.call("buy_card", buy);
  assert.match(JSON.stringify(refused.output), /merchant_refuses_card.*Nothing was paid/);
  assert.equal(laso.seen.length, 0);
});

test("a card for the hirer's own product is commissioned, and a restart keeps the cards and reports an interrupted purchase", async () => {
  const laso = mockLaso();
  const world = cardWorld(laso, { ownHosts: ["merchant.test"] });
  const out = output(await world.call("buy_card", { ...buy, skill: undefined }, "toolu_own")) as unknown as Bought;
  assert.equal(out.paid?.mark, "commissioned");

  const reopened = cardDesk({ account: privateKeyToAccount(generatePrivateKey()), chains: fakeChains(new Set(), { chains: [{ id: BASE }] }), dataDir: world.dir, sealer: sealer(new Uint8Array(32).fill(9)), settings: cardSettings({ SA_CARD_SELLER: "laso" }) });
  assert.deepEqual(reopened.held({ agentId: "7", client: hirer }).map((c) => [c.status, c.last4]), [["ready", "1111"]]);
  const spec = world.tools.find((t) => t.name === "buy_card")!;
  const told = (await spec.recover!(buy as never, { id: "toolu_own" })) as { card: { last4: string }; paid: { status: string }; note: string };
  assert.deepEqual([told.card.last4, told.paid.status], ["1111", "settled"]);
  assert.match(told.note, /do not buy again/);
});

test("the card wallet's funding need is one card at the limit, and no gas", async () => {
  const chains = fakeChains(new Set(), { chains: [{ id: BASE, balance: 4_000_000n }] });
  const desk = cardDesk({ account: privateKeyToAccount(generatePrivateKey()), chains, dataDir: tempDir("sa-buy-"), sealer: sealer(new Uint8Array(32).fill(9)), settings: cardSettings({ SA_CARD_SELLER: "laso", SA_CARD_MAX: "25" }), registry: chains.registry });
  assert.deepEqual((await desk.funding()).map((n) => [n.amount, n.token, n.chain]), [["21", "USDC", "Base"]]);
  const full = fakeChains(new Set(), { chains: [{ id: BASE, balance: 25_000_000n }] });
  const funded = cardDesk({ account: privateKeyToAccount(generatePrivateKey()), chains: full, dataDir: tempDir("sa-buy-"), sealer: sealer(new Uint8Array(32).fill(9)), settings: cardSettings({ SA_CARD_SELLER: "laso", SA_CARD_MAX: "25" }), registry: full.registry });
  assert.deepEqual(await funded.funding(), []);
  assert.throws(() => cardSettings({ SA_CARD_SELLER: "laso", SA_CARD_MAX: "60", SA_CARD_PER_JOB: "50" }), /have to grow from a card/);
  assert.throws(() => cardDesk({ account: privateKeyToAccount(generatePrivateKey()), chains, dataDir: tempDir("sa-buy-"), sealer: sealer(new Uint8Array(32).fill(9)), settings: cardSettings({ SA_CARD_MAX: "4" }) }), /below the smallest card Laso Finance sells/);
});

test("a card seller whose payee is blocked is never paid, and the refusal names nothing", async () => {
  const laso = mockLaso();
  const { call, book, cards } = cardWorld(laso, { policy: policyOf([USDC_RULE], [LASO_PAY_TO], { registry: chainRegistry({}) }) });
  const result = await call("buy_card", buy);
  const text = JSON.stringify(result.output);
  assert.match(text, /This payee is not allowed/);
  assert.ok(!text.toLowerCase().includes(LASO_PAY_TO.slice(2).toLowerCase()), text);
  assert.equal(laso.seen.length, 0, "nothing was signed");
  assert.equal(laso.paidCalls(), 1, "the 402 was read and refused");
  assert.equal(book.entries().length, 0);
  assert.deepEqual(cards.held({ agentId: "7", client: hirer }), []);
});

