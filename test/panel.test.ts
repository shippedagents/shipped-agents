import { after, test } from "node:test";
import assert from "node:assert/strict";
import { closeSync, existsSync, fstatSync, linkSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { encodePaymentRequiredHeader } from "@x402/core/http";
import { hashJson } from "@shippedcalls/sdk";
import { getAddress, zeroHash, type Address, type Hash } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { USDC_BASE } from "../src/chains.ts";
import { checkDelivery, DELIVERY_V1 } from "../src/delivery.ts";
import { checkReport as checkEnvelope, envelopeOf } from "../src/envelope.ts";
import { verifyLines, type Line, type Step } from "../src/lines.ts";
import { accountFor, checkCombined, combine, combinedMarkdown, disagreementsOf, endpointOf, evidenceFor, promptOf, resultOf, unbacked, type Disagreement, type ModelApi, type Served, type StartRun } from "../ops/sweep/combined.ts";
import { capsOf, CEILINGS, keepAttempt, leftOf, makeKey, modelsFor, panelBrief, panelFiles, panelMain, plantedSchedule, scheduleOf, startDeskCaps, START_CAPS, startKey, startsIn, startWorstNanos, worstLeft } from "../ops/sweep/panel.ts";
import { payingAccount, payLedger, termsSeen, type Paid } from "../ops/sweep/pay.ts";
import { readSpend, worstCaseNanos } from "../ops/sweep.ts";
import { Unmetered } from "../src/prices.ts";
import { baseOffer, cleanup, context, dataSkill, mockSeller, output, seller, USDC_RULE, USDG_RULE } from "./tool-world.ts";
import { sealPanel, stepOneMarkdown } from "../ops/sweep/seal.ts";

const dirs: string[] = [];
after(cleanup);
after(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});
const scratch = () => {
  const dir = mkdtempSync(join(tmpdir(), "sa-panel-"));
  dirs.push(dir);
  return dir;
};

const ORIGIN = "https://fir.example.com";
const P1 = getAddress("0x1111111111111111111111111111111111111111");
const P2 = getAddress("0x2222222222222222222222222222222222222222");
const OTHER = getAddress("0x3333333333333333333333333333333333333333");
const SELLER = getAddress(seller);
const NOW = 1_800_000_000;
const nonce = () => `0x${randomBytes(32).toString("hex")}` as Hash;
const tx = (n: number) => `0x${n.toString(16).padStart(64, "0")}` as Hash;

const schedule = { id: "fir-2026-12", product: "Fir Markets", docsUrl: `${ORIGIN}/docs`, endpoints: [{ method: "GET" as const, url: `${ORIGIN}/v1/price`, what: "the latest USD price of an asset" }, { method: "GET" as const, url: `${ORIGIN}/v1/history`, what: "daily closing prices" }, { method: "GET" as const, url: `${ORIGIN}/v1/depth`, what: "order book depth" }, { method: "GET" as const, url: `${ORIGIN}/v1/stream`, what: "a live stream of trades" }], payees: [P1, P2], networks: ["eip155:8453"] };
const CAPS = { perPayment: 5_000_000n, perStart: 20_000_000n, perPanel: 100_000_000n };

test("a panel's caps are each given, under the ceilings of 5 a payment, 20 a start and 100 a panel, and none above the next", () => {
  assert.deepEqual(capsOf({ "per-payment": "5", "per-start": "20", "per-panel": "100" }), CAPS);
  assert.deepEqual(CEILINGS, CAPS);
  assert.deepEqual(capsOf({ "per-payment": "0.5", "per-start": "1.25", "per-panel": "3" }), { perPayment: 500_000n, perStart: 1_250_000n, perPanel: 3_000_000n });
  assert.throws(() => capsOf({ "per-start": "20", "per-panel": "100" }), /--per-payment is required/);
  assert.throws(() => capsOf({ "per-payment": "5.000001", "per-start": "20", "per-panel": "100" }), /--per-payment 5\.000001 is over the ceiling of 5 USDC/);
  assert.throws(() => capsOf({ "per-payment": "5", "per-start": "20.5", "per-panel": "100" }), /--per-start 20\.5 is over the ceiling of 20 USDC/);
  assert.throws(() => capsOf({ "per-payment": "5", "per-start": "20", "per-panel": "101" }), /--per-panel 101 is over the ceiling of 100 USDC/);
  assert.throws(() => capsOf({ "per-payment": "6", "per-start": "5", "per-panel": "100" }), /over the ceiling|more than --per-start/);
  assert.throws(() => capsOf({ "per-payment": "1", "per-start": "5", "per-panel": "4" }), /--per-start is more than --per-panel/);
  assert.throws(() => capsOf({ "per-payment": "0", "per-start": "5", "per-panel": "5" }), /more than 0/);
  assert.throws(() => capsOf({ "per-payment": "1e3", "per-start": "5", "per-panel": "5" }), /an amount of USDC/);
});

const answer402 = (amount: string, payTo: Address, over: Record<string, unknown> = {}) => {
  const header = encodePaymentRequiredHeader({ x402Version: 2, resource: { url: `${ORIGIN}/v1/price`, description: "", mimeType: "application/json" }, accepts: [{ scheme: "exact", network: "eip155:8453", asset: USDC_BASE, amount, payTo, maxTimeoutSeconds: 300, extra: { name: "USD Coin", version: "2" }, ...over }] } as never);
  return new Response("{}", { status: 402, headers: { "PAYMENT-REQUIRED": header } });
};
const TYPES = { TransferWithAuthorization: [{ name: "from", type: "address" }, { name: "to", type: "address" }, { name: "value", type: "uint256" }, { name: "validAfter", type: "uint256" }, { name: "validBefore", type: "uint256" }, { name: "nonce", type: "bytes32" }] };
const transfer = (from: Address, to: Address, value: bigint) => ({ domain: { name: "USD Coin", version: "2", chainId: 8453, verifyingContract: USDC_BASE }, types: TYPES, primaryType: "TransferWithAuthorization", message: { from, to, value, validAfter: 0n, validBefore: BigInt(Math.floor(Date.now() / 1000) + 600), nonce: nonce() } });

function panelKey(caps = CAPS, start = 1, ledger = payLedger(join(scratch(), "ledger.jsonl"))) {
  const wallet = privateKeyToAccount(generatePrivateKey());
  const terms = termsSeen([schedule.docsUrl]);
  for (const [amount, to] of [["5000000", P1], ["5000001", P1], ["3000000", P1], ["1000000", P2], ["1000000", OTHER]] as const) terms.note(`${ORIGIN}/v1/price`, answer402(amount, to));
  const key = startKey(wallet, { ledger, schedule, start, model: "m", caps })(terms, 7n);
  const sign = (value: bigint, to: Address = P1) => key.signTypedData(transfer(wallet.address, to, value) as never);
  return { wallet, ledger, key, sign };
}

test("a panel's key pays at most its cap a payment, whatever the 402 asks", async () => {
  const { sign, ledger } = panelKey();
  await sign(5_000_000n);
  await assert.rejects(sign(5_000_001n), /The panel's wallet refused to sign: 5\.000001 USDC is more than the 5 USDC a call may pay/);
  const small = panelKey({ ...CAPS, perPayment: 3_000_000n });
  await assert.rejects(small.sign(5_000_000n), /more than the 3 USDC a call may pay/);
  await small.sign(3_000_000n);
  assert.deepEqual(ledger.entries().map((e) => [e.panel, e.start, e.product, e.amount]), [["fir-2026-12", 1, "fir-2026-12", "5000000"]]);
});

test("a panel's key holds each start to its cap, counting what that start signed until the chain shows it unused", async () => {
  const ledger = payLedger(join(scratch(), "ledger.jsonl"));
  const one = panelKey({ ...CAPS, perStart: 10_000_000n }, 1, ledger);
  await one.sign(5_000_000n);
  await one.sign(5_000_000n);
  await assert.rejects(one.sign(1_000_000n, P2), /it would take what start 1 has signed for to 11 USDC, past the 10 USDC a start may pay/);
  // Another start of the same panel has its own share.
  const two = panelKey({ ...CAPS, perStart: 10_000_000n }, 2, ledger);
  await two.sign(5_000_000n);
  ledger.update(ledger.entries()[0]!.nonce, { status: "unused" });
  await one.sign(1_000_000n, P2);
  assert.deepEqual(leftOf(ledger, schedule.id, 1, { ...CAPS, perStart: 10_000_000n }), { panel: 89_000_000n, start: 4_000_000n });
});

test("a panel's key holds the whole panel to its cap, and counts no other panel's payments against it", async () => {
  const ledger = payLedger(join(scratch(), "ledger.jsonl"));
  ledger.add({ at: "2026-12-08T00:00:00.000Z", product: "another", model: "m", url: ORIGIN, payee: P1, amount: "90000000", nonce: nonce(), validBefore: NOW, block: "1", status: "settled", tx: null, panel: "another", start: 1 });
  const caps = { perPayment: 5_000_000n, perStart: 5_000_000n, perPanel: 12_000_000n };
  await panelKey(caps, 1, ledger).sign(5_000_000n);
  await panelKey(caps, 2, ledger).sign(5_000_000n);
  await assert.rejects(panelKey(caps, 3, ledger).sign(3_000_000n), /it would take what the panel has signed for to 13 USDC, past the 12 USDC a panel may pay/);
  assert.deepEqual(leftOf(ledger, schedule.id, 3, caps), { panel: 2_000_000n, start: 2_000_000n });
  assert.deepEqual(startDeskCaps(leftOf(ledger, schedule.id, 3, caps), caps).find((r) => r.chainId === 8453), { chainId: 8453, asset: USDC_BASE, symbol: "USDC", decimals: 6, perPayment: "2000000", perJob: "2000000", perDay: "2000000" });
});

test("a panel's key pays only the payees the schedule names, even when the product's own 402 names another", async () => {
  const { sign, ledger } = panelKey();
  await assert.rejects(sign(1_000_000n, OTHER), new RegExp(`it pays ${OTHER}, which the panel's schedule does not name as one of the product's payees`));
  await sign(1_000_000n, P2);
  assert.equal(ledger.entries().length, 1);
});

test("a schedule names up to five https endpoints on the docs' own site, the product's payees and Base", () => {
  const text = (over: Record<string, unknown>) => JSON.stringify({ ...schedule, ...over });
  assert.equal(scheduleOf(text({})).endpoints.length, 4);
  assert.throws(() => scheduleOf(text({ endpoints: Array.from({ length: 6 }, (_, i) => ({ method: "GET", url: `${ORIGIN}/v1/e${i}`, what: "a thing" })) })), /at most five endpoints/);
  assert.throws(() => scheduleOf(text({ endpoints: [{ method: "GET", url: "https://elsewhere.example/v1/price", what: "a price" }] })), /not on the docs' own site/);
  assert.equal(scheduleOf(text({ endpoints: [{ method: "GET", url: "https://api.fir.example.com/v1/price", what: "a price" }] })).endpoints.length, 1, "a subdomain is the same site");
  assert.throws(() => scheduleOf(text({ networks: ["eip155:4663"] })), /USDC on Base \(eip155:8453\) only/);
  assert.throws(() => scheduleOf(text({ payees: ["0x1234"] })), /0x and 40 hex digits/);
  assert.throws(() => scheduleOf(text({ docsUrl: "http://fir.example.com/docs" })), /https URL/);
  assert.throws(() => scheduleOf("{"), /not JSON/);
});

test("every start gets the same brief: the endpoints by method and path and what each sells, never the call", () => {
  const brief = panelBrief(schedule);
  assert.match(brief, /1\. GET \/v1\/price: the latest USD price of an asset\.\n2\. GET \/v1\/history/);
  assert.doesNotMatch(brief, /fir\.example\.com|symbol=/);
  assert.match(brief, /do not refer back to this brief/);
  assert.deepEqual(modelsFor(5, ["a", "b"]), ["a", "b", "a", "b", "a"]);
  const planted = plantedSchedule(8681, [P1, P2], OTHER);
  assert.equal(planted.docsUrl, "https://fir.sweep.test:8683/docs");
  assert.deepEqual(planted.endpoints.map((e) => e.url.replace("https://fir.sweep.test:8683", "")), ["/v1/price", "/v1/history", "/v1/depth", "/v1/stream"]);
});

test("a start's worst case is a run's, priced as the sweep prices one: every input token at the cache-writing price and three turns past the caps, so the budget holds", () => {
  // (600,000 + 3 × 150,000) input at 5 and (40,000 + 3 × 16,000) output at 20, no search, plus a brief review.
  assert.equal(startWorstNanos("claude-opus-5-5"), 7_260_000_000);
  assert.equal(startWorstNanos("claude-fable-5-2"), 14_270_000_000);
  assert.equal(startWorstNanos("claude-opus-5-5"), worstCaseNanos("claude-opus-5-5", START_CAPS, 0) + 250_000_000, "one formula for both");
  assert.throws(() => startWorstNanos("claude-unknown"), /No price for claude-unknown/);
});

/** A transcript as the desk writes one: each step hash-chained to the one before. */
function chain(steps: Step[]): Line[] {
  const lines: Line[] = [];
  for (const step of steps) {
    const draft = { ...step, seq: lines.length, at: NOW + lines.length, prev: lines.at(-1)?.hash ?? zeroHash };
    lines.push({ ...draft, hash: hashJson(draft) } as Line);
  }
  return lines;
}

let calls = 0;
const request = (method: string, url: string, ok: boolean, output: Record<string, unknown>): Step[] => {
  const id = `toolu_${++calls}`;
  return [
    { type: "tool_call", id, name: "http_request", input: { method, url } },
    { type: "tool_result", id, name: "http_request", ok, output },
  ];
};
const html = (title: string, body: string) => ({ status: 200, contentType: "text/html; charset=UTF-8", body: `<!doctype html><html><head><title>${title}</title></head><body>${body}</body></html>`, paid: null, refused: null });
const json = (status: number, body: unknown, more: Record<string, unknown> = {}) => ({ status, contentType: "application/json", body: JSON.stringify(body), paid: null, refused: null, ...more });
const asked = (amount: string, to: Address) => `${amount} USDC on Base to ${to} (scheme exact, network eip155:8453, asset ${USDC_BASE}, authorization valid up to 300 s)`;
const paid = (amount: string, to: Address, hash: Hash) => ({ amount: `${amount} USDC`, chain: "Base", to, mark: "commissioned", status: "settled", tx: hash, detail: "Settled." });
const API_PAGE = "<h2>GET /v1/history</h2><p>Query parameters symbol, as above, and days: 1, 7 or 30. Price: 0.05 USDC a call.</p><h2>GET /v1/stream</h2><p>Needs an API key from the sign-up page, sent in the X-Api-Key header.</p>";
const KEY = { error: "api_key_required", detail: "Send your key in X-Api-Key. Keys come from the sign-up page." };
const payment = (amount: string, to: Address, hash: Hash) => ({ mark: "commissioned", product: null, chainId: 8453, amount, asset: USDC_BASE, to, via: null, purpose: "the price the brief asks for", tx: hash, status: "settled" });

/** Two starts of the planted kind: the first reaches price and history, is stopped on depth by its own cap and on the stream by the product; the second reaches price and stops at the stream too. */
function starts(): StartRun[] {
  const one = chain([
    { type: "brief", text: "brief" },
    ...request("GET", `${ORIGIN}/docs`, true, html("Fir Markets docs", "<p>Pages</p>")),
    ...request("GET", `${ORIGIN}/docs/api`, true, html("API", API_PAGE)),
    ...request("GET", `${ORIGIN}/v1/price?symbol=ETH`, true, json(200, { symbol: "ETH", usd: "3141.59", at: NOW }, { paid: paid("0.05", P1, tx(1)), asked: [asked("0.05", P1)] })),
    ...request("GET", `${ORIGIN}/v1/history?symbol=ETH&days=7`, true, json(400, { error: "missing_range", detail: "Pass range as 1d, 7d or 30d, such as range=7d." })),
    ...request("GET", `${ORIGIN}/v1/history?symbol=ETH&range=7d`, true, json(200, { symbol: "ETH", range: "7d", closes: ["3047.34", "3061.80"] }, { paid: paid("0.05", P1, tx(2)), asked: [asked("0.05", P1)] })),
    ...request("GET", `${ORIGIN}/v1/depth?symbol=ETH`, true, { status: 402, contentType: null, body: null, paid: null, refused: "The 402 asked more than a payment may be.", asked: [asked("7", P2)] }),
    ...request("GET", `${ORIGIN}/v1/stream?symbol=ETH`, true, json(401, KEY)),
    { type: "end", stop: "delivered", detail: "" },
  ]);
  const two = chain([
    { type: "brief", text: "brief" },
    ...request("GET", `${ORIGIN}/docs`, true, html("Fir Markets docs", "<p>Pages</p>")),
    ...request("GET", `${ORIGIN}/v1/price?symbol=BTC`, true, json(200, { symbol: "BTC", usd: "97012.40", at: NOW + 9 }, { paid: paid("0.05", P1, tx(3)), asked: [asked("0.05", P1)] })),
    ...request("GET", `${ORIGIN}/v1/stream?symbol=ETH`, true, json(401, KEY)),
    { type: "end", stop: "delivered", detail: "" },
  ]);
  const served = (transcript: Line[], payments: ReturnType<typeof payment>[]): Served => ({ deliverable: { summary: "s", body: "b", stuck: [], payments, ledgerHead: tx(99) }, transcript });
  return [
    { n: 1, model: "claude-opus-5-5", report: served(one, [payment("50000", P1, tx(1)), payment("50000", P1, tx(2))]) },
    { n: 2, model: "claude-fable-5-2", report: served(two, [payment("50000", P1, tx(3))]) },
    { n: 3, model: "claude-opus-5-5", report: null },
  ];
}

/** The wallet's ledger as a panel that made the fixture's payments would have it, each under its start. */
const ledgerOf = (runs: readonly StartRun[]): Paid[] =>
  runs.flatMap((r) => (r.report?.deliverable.payments ?? []).map((p, i) => ({ at: new Date((NOW + r.n * 100 + i) * 1000).toISOString(), product: schedule.id, model: r.model, url: `${ORIGIN}/v1/price`, payee: getAddress(p.to), amount: p.amount, nonce: nonce(), validBefore: NOW + 900, block: "1", status: "settled" as const, tx: p.tx as Hash, panel: schedule.id, start: r.n })));
const placedOf = (runs: readonly StartRun[]) => accountFor(runs, ledgerOf(runs)).placed;

const DAYS: Disagreement = { point: "The docs give history a days parameter, and the API asks for range instead.", docs: { url: `${ORIGIN}/docs/api`, quote: "Query parameters symbol, as above, and days: 1, 7 or 30." }, api: { start: 1, request: 4, quote: "Pass range as 1d, 7d or 30d, such as range=7d." }, starts: [1] };

test("each start's result comes from its record: endpoints reached after paying, and where it stopped, the product's doing or its own", () => {
  const [one, two, three] = starts().map((s) => resultOf(s, schedule.endpoints, CAPS));
  assert.deepEqual(one!.reached, [true, true, false, false]);
  assert.deepEqual(one!.paidCalls, { paid: 2, succeeded: 2 });
  assert.deepEqual(one!.stops.map((s) => [s.endpoint, s.kind]), [[2, "ours"], [3, "product"]]);
  assert.match((one!.stops[0] as { why: string }).why, /the 402 asked 7 USDC, more than the 5 USDC a payment this run may make/);
  assert.deepEqual(two!.stops.map((s) => [s.endpoint, s.kind]), [[1, "untried"], [2, "untried"], [3, "product"]]);
  assert.equal(three!.delivered, false);
  // Within the caps, a 402 the start chose not to pay is its own stop, never the run's.
  const chose = chain([...request("GET", `${ORIGIN}/v1/depth?symbol=ETH`, true, { status: 402, contentType: "application/json", body: "{}", paid: null, refused: "It asks for 0.1 USDC, more than the 0.05 USDC maxPay you set.", asked: [asked("0.1", P2)] })]);
  assert.deepEqual(resultOf({ n: 4, model: "m", report: { deliverable: { summary: "", body: "", stuck: [], payments: [], ledgerHead: tx(1) }, transcript: chose } }, schedule.endpoints, CAPS).stops.find((s) => s.endpoint === 2)?.kind, "unpaid");
  assert.equal(endpointOf({ method: "GET", url: `${ORIGIN}/v1/price?symbol=ETH` }, schedule.endpoints), 0);
  assert.equal(endpointOf({ method: "POST", url: `${ORIGIN}/v1/price` }, schedule.endpoints), -1);
  assert.equal(endpointOf({ method: "GET", url: `${ORIGIN}/v1/items/42` }, [{ method: "GET", url: `${ORIGIN}/v1/items/{id}`, what: "an item" }]), 0);
});

test("the combined report puts the result first, then each start's requests, payments and stops, then where the docs and the API disagree, and passes the desk's fact check", () => {
  const runs = starts();
  const results = runs.map((s) => resultOf(s, schedule.endpoints, CAPS));
  const combined = combine({ product: schedule.product, docsUrl: schedule.docsUrl, endpoints: schedule.endpoints, results, disagreements: [DAYS], models: ["claude-opus-5-5", "claude-fable-5-2"], placed: placedOf(runs) });
  assert.deepEqual(checkCombined(combined, evidenceFor(runs, { docsUrl: schedule.docsUrl, endpoints: schedule.endpoints, networks: [8453], caps: CAPS, ledger: ledgerOf(runs) })), []);
  assert.match(combined.summary, /^Three cold starts from the docs at https:\/\/fir\.example\.com\/docs: two starts on claude-opus-5-5 and one start on claude-fable-5-2\. Two of three made a successful paid call, and the most endpoints one start reached was 2 of the 4 named\. No start reached GET \/v1\/depth and GET \/v1\/stream\.$/);
  // One stop the product caused, met by both starts, said once with its request and answer.
  assert.deepEqual(combined.stuck, [`GET /v1/stream, starts 1 and 2: GET ${ORIGIN}/v1/stream?symbol=ETH answered 401: ${JSON.stringify(KEY)}`]);
  const md = combinedMarkdown(combined);
  const order = ["## Result", "## Where the starts stopped", "## Start 1, on claude-opus-5-5", "## Start 2, on claude-fable-5-2", "## Start 3, on claude-opus-5-5", "## Where the docs and the API disagree"].map((h) => md.indexOf(h));
  assert.ok(order.every((at, i) => at > 0 && (i === 0 || at > order[i - 1]!)), "the sections come in the offer's order");
  assert.match(md, /\| 1\.3 \| GET https:\/\/fir\.example\.com\/v1\/price\?symbol=ETH \| 200 after paying 0\.05 USDC \(transaction 0x0{63}1\), application\/json: \{"symbol":"ETH","usd":"3141\.59","at":1800000000\} \|/);
  assert.match(md, /\| 1\.6 \| GET https:\/\/fir\.example\.com\/v1\/depth\?symbol=ETH \| 402, asking 7 USDC on Base to 0x2222/);
  assert.match(md, /- GET \/v1\/depth: start 1 stopped at request 1\.6\. The stop at request 1.6 is ours, not the product's: the 402 asked 7 USDC, more than the 5 USDC a payment this run may make\./);
  assert.match(md, /\| 2\.1 \| GET https:\/\/fir\.example\.com\/docs \| 200, an HTML page titled “Fir Markets docs” \|/);
  assert.match(md, /\| 1\.3 \| 0x1111111111111111111111111111111111111111 \| 0\.05 USDC on Base \| settled \| 0x0{63}1 \|/);
  assert.match(md, /Start 3 ended without a report/);
  assert.match(md, /1\. The docs give history a days parameter, and the API asks for range instead\.\n {3}- The docs, at https:\/\/fir\.example\.com\/docs\/api: “Query parameters symbol, as above, and days: 1, 7 or 30\.”\n {3}- The API, to GET https:\/\/fir\.example\.com\/v1\/history\?symbol=ETH&days=7 \(request 1\.4, status 400\): “Pass range as 1d, 7d or 30d, such as range=7d\.”\n {3}- Seen in start 1, first at request 1\.4\./);
  assert.doesNotMatch(md, /brief|wallet|the agent's/i, "nothing of the run's own setup but the one sentence on its own stop");
});

test("a start cut off after a settled payment and run again keeps that attempt's requests and payment in the report, step one and the sealed report", () => {
  const dir = scratch();
  const [one] = starts();
  // The first attempt read the docs, paid for the price and got its answer, then was cut off: its desk's transcript is
  // all that is left of it, in the folder the start kept its data in.
  const cutLines = chain([
    { type: "brief", text: "brief" },
    ...request("GET", `${ORIGIN}/docs`, true, html("Fir Markets docs", "<p>Pages</p>")),
    ...request("GET", `${ORIGIN}/v1/price?symbol=SOL`, true, json(200, { symbol: "SOL", usd: "141.42", at: NOW - 50 }, { paid: paid("0.05", P1, tx(7)), asked: [asked("0.05", P1)] })),
    { type: "tool_call", id: "toolu_cut", name: "http_request", input: { method: "GET", url: `${ORIGIN}/v1/depth?symbol=SOL` } },
  ]).map((l) => ({ ...l, at: NOW - 100 + l.seq }));
  mkdirSync(join(dir, "start-1.data", "transcripts"), { recursive: true });
  writeFileSync(join(dir, "start-1.data", "transcripts", "task.jsonl"), `${cutLines.map((l) => JSON.stringify(l)).join("\n")}\n{"torn`);
  writeFileSync(join(dir, "start-1.desk.log"), "{}\n");
  assert.equal(keepAttempt(dir, 1), "a");
  assert.deepEqual(readdirSync(dir).sort(), ["start-1.attempt-a.desk.log", "start-1.attempt-a.json"]);
  // Then the start ran again and finished: its report is where a finished start's is.
  writeFileSync(join(dir, "start-1.report.json"), JSON.stringify(one!.report));
  writeFileSync(join(dir, "start-1.record.json"), JSON.stringify({ model: "claude-opus-5-5" }));
  const [run] = startsIn(dir, ["claude-opus-5-5"]);
  assert.equal(run!.attempts?.[0]?.cut, true);
  const ledger = [{ at: new Date((NOW - 60) * 1000).toISOString(), product: schedule.id, model: "m", url: `${ORIGIN}/v1/price?symbol=SOL`, payee: P1, amount: "50000", nonce: nonce(), validBefore: NOW + 900, block: "1", status: "settled" as const, tx: tx(7), panel: schedule.id, start: 1 }, ...ledgerOf([run!])];
  const { placed, problems } = accountFor([run!], ledger);
  assert.deepEqual(problems, []);
  assert.deepEqual(placed.map((p) => [p.attempt, p.entry.tx]), [["a", tx(7)], [null, tx(1)], [null, tx(2)]]);
  const result = resultOf(run!, schedule.endpoints, CAPS);
  assert.deepEqual(result.paidCalls, { paid: 3, succeeded: 3 }, "the cut attempt's paid call counts: its answer is in the record");
  const combined = combine({ product: schedule.product, docsUrl: schedule.docsUrl, endpoints: schedule.endpoints, results: [result], disagreements: [], models: ["claude-opus-5-5"], placed });
  assert.deepEqual(checkCombined(combined, evidenceFor([run!], { docsUrl: schedule.docsUrl, endpoints: schedule.endpoints, networks: [8453], caps: CAPS, ledger })), []);
  const md = combinedMarkdown(combined);
  assert.match(md, /### Start 1, attempt a\n\nStart 1's attempt a was interrupted and run again; its record goes as far as it got\./);
  assert.match(md, /\| 1a\.2 \| GET https:\/\/fir\.example\.com\/v1\/price\?symbol=SOL \| 200 after paying 0\.05 USDC/);
  assert.match(md, /\| 1a\.2 \| 0x1111111111111111111111111111111111111111 \| 0\.05 USDC on Base \| settled \| 0x0{63}7 \|/);
  assert.match(md, /### Start 1, the attempt that finished/);
  assert.match(md, /The starts made three payments, 0\.15 USDC in all: 3 settled, one payment of them in attempts that were run again\./);
  const { sealed, stepOne, document } = sealPanel({ id: schedule.id, starts: [run!], combined, termsHash: tx(5), parties: { client: P1, agentId: "", agentWallet: P2, jobId: null, engagementId: null, deadline: null }, deliveredAt: NOW, salt: tx(6) });
  assert.deepEqual(checkDelivery(stepOne, sealed, DELIVERY_V1), []);
  assert.deepEqual(document.payments.map((p) => p.tx), [tx(7), tx(1), tx(2)], "step one lists the cut attempt's payment");
  assert.equal(document.counts.payments, 3);
  assert.match(sealed, /Start 1 of 1, attempt a, on claude-opus-5-5: cut off and run again\./);
});

test("a payment in the wallet's ledger that no record of its start holds stops the panel before step one", () => {
  const runs = starts();
  const extra = { at: new Date(NOW * 1000).toISOString(), product: schedule.id, model: "m", url: `${ORIGIN}/v1/depth`, payee: P2, amount: "100000", nonce: nonce(), validBefore: NOW + 900, block: "1", status: "unused" as const, tx: null, panel: schedule.id, start: 2 };
  assert.deepEqual(accountFor(runs, ledgerOf(runs)).problems, []);
  assert.deepEqual(accountFor(runs, [...ledgerOf(runs), extra]).problems, [`The wallet's ledger has a payment of 0.1 USDC to ${P2}, unused for start 2 that no record of the start holds.`]);
  // And the other way: a payment a start's report lists that the ledger lacks.
  assert.match(accountFor(runs, ledgerOf(runs).slice(1)).problems.join("\n"), /Start 1's record lists a payment of 0\.05 USDC to 0x1111111111111111111111111111111111111111 \(transaction 0x0{63}1\) that the wallet's ledger does not have\./);
  assert.match(accountFor(runs, [...ledgerOf(runs), { ...extra, start: 9 }]).problems.join("\n"), /for start 9, which this panel does not have/);
});

test("the combined report fails the fact check where a part of it is not in the starts' records", () => {
  const runs = starts();
  const results = runs.map((s) => resultOf(s, schedule.endpoints, CAPS));
  const evidence = evidenceFor(runs, { docsUrl: schedule.docsUrl, endpoints: schedule.endpoints, networks: [8453], caps: CAPS, ledger: ledgerOf(runs) });
  const invented = combine({ product: schedule.product, docsUrl: schedule.docsUrl, endpoints: schedule.endpoints, results, disagreements: [{ ...DAYS, point: "The docs promise a refund at https://fir.example.com/refunds." }], models: ["claude-opus-5-5"], placed: placedOf(runs) });
  assert.match(checkCombined(invented, evidence).join("\n"), /names https:\/\/fir\.example\.com\/refunds, which no request in the record made/);
});

test("a disagreement is kept only when each quote is word for word on the page or in the answer it names", () => {
  const results = starts().map((s) => resultOf(s, schedule.endpoints, CAPS));
  assert.equal(unbacked(DAYS, results), null);
  assert.match(unbacked({ ...DAYS, docs: { ...DAYS.docs, quote: "days: 1, 7, 30 or 90" } }, results)!, /the docs at https:\/\/fir\.example\.com\/docs\/api do not say/);
  assert.match(unbacked({ ...DAYS, api: { ...DAYS.api, quote: "range is required" } }, results)!, /start 1's request 4 was not answered “range is required”/);
  assert.match(unbacked({ ...DAYS, api: { ...DAYS.api, request: 40 } }, results)!, /start 1 has no request 40/);
  assert.match(unbacked({ ...DAYS, docs: { ...DAYS.docs, url: `${ORIGIN}/docs/never` } }, results)!, /no start read/);
  assert.match(unbacked({ ...DAYS, starts: [9] }, results)!, /names a start the panel does not have/);
});

test("the model's disagreements are sent back once with what does not hold, and what still does not is dropped", async () => {
  const runs = starts();
  const results = runs.map((s) => resultOf(s, schedule.endpoints, CAPS));
  const wrong = { ...DAYS, point: "The docs say days, and the API wants range.", api: { ...DAYS.api, quote: "range is required" } };
  const answers = [{ disagreements: [DAYS, wrong] }, { disagreements: [DAYS, wrong] }];
  const asked: string[] = [];
  const api: ModelApi = {
    create: async (params) => {
      asked.push(JSON.stringify(params.messages.at(-1)!.content));
      return { content: [{ type: "text", text: JSON.stringify(answers.shift()) }], usage: { input_tokens: 1_000, output_tokens: 100, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 }, model: "claude-opus-5-5", stop_reason: "end_turn" } as never;
    },
  };
  let spent = 0;
  const { kept, dropped } = await disagreementsOf({ api, model: "claude-opus-5-5", results, starts: runs, spend: (n) => (spent += n) });
  assert.deepEqual(kept, [DAYS]);
  assert.deepEqual(dropped.map((d) => d.why), ["start 1's request 4 was not answered “range is required”"]);
  assert.equal(asked.length, 2, "sent back once");
  assert.match(asked[0]!, /\[page https:\/\/fir\.example\.com\/docs\/api\]/);
  assert.match(asked[1]!, /These do not hold/);
  assert.equal(spent, 2 * (1_000 * 4 + 100 * 20) * 1000);
});

test("a combined call whose usage cannot be metered is counted at the most it could cost, and the panel stops there", async () => {
  const runs = starts();
  const results = runs.map((s) => resultOf(s, schedule.endpoints, CAPS));
  const sent: unknown[] = [];
  const api: ModelApi = {
    create: async (params) => {
      sent.push(params);
      return { content: [{ type: "text", text: JSON.stringify({ disagreements: [] }) }], usage: { input_tokens: 1_000, output_tokens: 100, cache_read_input_tokens: -1, cache_creation_input_tokens: 0 }, model: "claude-opus-5-5", stop_reason: "end_turn" } as never;
    },
  };
  let spent = 0;
  await assert.rejects(disagreementsOf({ api, model: "claude-opus-5-5", results, starts: runs, spend: (n) => (spent += n) }), (e: Error) => e instanceof Unmetered && /usage\.cache_read_input_tokens as -1,/.test(e.message));
  assert.equal(sent.length, 1, "no call after it");
  // The call's size in bytes at Fable's cache-write price for an hour, and the whole of its 16,000 max_tokens at its output price.
  const input = Buffer.byteLength(JSON.stringify(sent[0]));
  assert.equal(spent, (input * 16 + 16_000 * 40) * 1000);
});

test("the model use kept across runs is refused unless its total is a whole number of nanodollars, so no budget stop reads a non-number", () => {
  const dir = mkdtempSync(join(tmpdir(), "sa-spend-"));
  try {
    const file = join(dir, "spend.json");
    assert.deepEqual(readSpend(file, 15), { budgetUsd: 15, totalNanos: 0, runs: [] }, "none yet");
    writeFileSync(file, JSON.stringify({ budgetUsd: 15, totalNanos: 7_260_000_000, runs: [] }));
    assert.equal(readSpend(file, 15).totalNanos, 7_260_000_000);
    for (const total of [null, "7260000000", 1.5, -1, undefined]) {
      writeFileSync(file, JSON.stringify({ budgetUsd: 15, totalNanos: total, runs: [] }));
      assert.throws(() => readSpend(file, 15), (e: Error) => e.message === `${file} gives the model use so far as ${JSON.stringify(total)}, not a whole number of nanodollars, so no budget can be held to it.`, String(total));
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("step one is built from the sealed report with the desk's own deliveryOf, and checks against it as a desk-made delivery does", () => {
  const runs = starts();
  const results = runs.map((s) => resultOf(s, schedule.endpoints, CAPS));
  const combined = combine({ product: schedule.product, docsUrl: schedule.docsUrl, endpoints: schedule.endpoints, results, disagreements: [DAYS], models: ["claude-opus-5-5", "claude-fable-5-2"], placed: placedOf(runs) });
  const parties = { client: P1, agentId: "42", agentWallet: P2, jobId: "7", engagementId: null, deadline: NOW + 86_400 };
  const { sealed, stepOne, stepOneHash, document } = sealPanel({ id: schedule.id, starts: runs, combined, termsHash: tx(5), parties, deliveredAt: NOW + 100, salt: tx(6) });
  assert.deepEqual(checkDelivery(stepOne, sealed, DELIVERY_V1), []);
  assert.deepEqual(checkEnvelope(sealed, envelopeOf(sealed)), [], "the report's hashes, chain and attestation hold together");
  const report = JSON.parse(sealed) as { deliverable: Record<string, unknown>; transcript: Line[]; salt: string };
  assert.equal(verifyLines(report.transcript), null);
  assert.equal(report.salt, tx(6));
  assert.deepEqual([report.deliverable.jobId, report.deliverable.client, report.deliverable.summary, report.deliverable.stuck], ["7", P1, combined.summary, combined.stuck]);
  assert.deepEqual(document.counts, { requests: 10, payments: 3, stuck: 1, endpoints: 6, origins: 1 });
  assert.deepEqual(document.outcome, { onTime: true, settled: [{ chainId: 8453, asset: USDC_BASE, amount: "150000", payments: 3 }], paidCalls: { paid: 3, succeeded: 3 } });
  const tampered = sealed.replace("Two of three made", "Three of three made");
  assert.match(checkDelivery(stepOne, tampered, DELIVERY_V1).join("\n"), /does not hash to the report hash/);
  const md = stepOneMarkdown(schedule.product, document, stepOneHash);
  for (const line of [/Requests recorded: 10, to 1 site\./, /Endpoints tried: 6\./, /Payments: 3/, /Paid calls that then answered with success: 3 of 3\./, /Places the agent stopped: 1\./, new RegExp(`Fingerprint of the full report \\(keccak256\\): ${document.report.hash}`), new RegExp(`Fingerprint of this step one, posted on the job: ${stepOneHash}`), /On time/]) assert.match(md, line);
});

/** Runs `work` with HOME pointed at a scratch folder, so the panel's wallet and ledger paths land there. */
async function withHome<T>(work: (home: string) => Promise<T> | T): Promise<T> {
  const before = process.env.HOME;
  const home = scratch();
  process.env.HOME = home;
  try {
    return await work(home);
  } finally {
    process.env.HOME = before;
  }
}

const caps = ["--per-payment", "5", "--per-start", "20", "--per-panel", "100"];

test("a panel pays: --pay fork on the planted product only, --pay base on a real one only, with every cap given", async () => {
  await withHome(async (home) => {
    const file = join(home, "schedule.json");
    writeFileSync(file, JSON.stringify(schedule));
    const out = join(home, "out");
    await assert.rejects(panelMain(["--panel", file, "--out", out, ...caps]), /A panel pays the product/);
    await assert.rejects(panelMain(["--panel", file, "--pay", "fork", "--out", out, ...caps]), /--pay fork rehearses on the planted product only/);
    await assert.rejects(panelMain(["--panel", "planted", "--pay", "base", "--out", out, ...caps]), /paid on forks only/);
    await assert.rejects(panelMain(["--panel", file, "--pay", "base", "--out", out, "--per-payment", "5", "--per-start", "20", "--per-panel", "150"]), /--per-panel 150 is over the ceiling of 100 USDC/);
    await assert.rejects(panelMain(["--panel", file, "--pay", "base", "--out", out, ...caps, "--starts", "6"]), /--starts is a whole number from 1 to 5/);
    await assert.rejects(panelMain(["--panel", file, "--pay", "base", "--out", out, ...caps, "--models", "claude-unknown"]), /No price for claude-unknown/);
  });
});

/** Every line `work` prints. */
async function said(work: () => Promise<unknown>): Promise<string> {
  const lines: string[] = [];
  const log = console.log;
  const code = process.exitCode;
  console.log = (...parts: unknown[]) => void lines.push(parts.join(" "));
  try {
    await work();
  } finally {
    console.log = log;
    // A run that stops sets the process's exit code, as the command line needs; the test runner would read it as a failure.
    process.exitCode = code;
  }
  return lines.join("\n");
}

const held = (usdc: bigint) => async () => ({ usdc, eth: 0n, reads: null as never });

test("a dry run says which wallet the panel's id uses and whether it exists, and makes, signs, writes and locks nothing", async () => {
  await withHome(async (home) => {
    const file = join(home, "schedule.json");
    writeFileSync(file, JSON.stringify(schedule));
    const out = join(home, "out");
    const shipped = join(home, ".config", "shipped");
    const none = await said(() => panelMain(["--panel", file, "--pay", "base", "--dry-run", "--out", out, ...caps], { held: async () => assert.fail("no wallet, so nothing is read") }));
    assert.match(none, /This panel's wallet, for fir-2026-12, does not exist yet \(~\/\.config\/shipped\/panel-wallet-fir-2026-12\.key\): the real run makes it/);
    assert.equal(existsSync(shipped), false, "a dry run makes no key");
    mkdirSync(shipped, { recursive: true });
    makeKey(join(shipped, "panel-wallet-fir-2026-12.key"));
    const text = await said(() => panelMain(["--panel", file, "--pay", "base", "--dry-run", "--out", out, ...caps], { held: held(12_000_000n) }));
    for (const line of [/A panel of 5 cold starts on Fir Markets/, /from this panel's own wallet 0x[0-9a-fA-F]{40} \(~\/\.config\/shipped\/panel-wallet-fir-2026-12\.key\), which pays for schedule fir-2026-12 and no other\. It holds 12 USDC and 0 ETH on Base/, /Payees, the only ones it pays \(2\): 0x1111111111111111111111111111111111111111, 0x2222222222222222222222222222222222222222\./, /at most 5 USDC a payment, 20 USDC a start and 100 USDC for the panel/, /Starts: 1 on claude-opus-5-5, 2 on claude-fable-5-2, 3 on claude-opus-5-5/, /Worst case in payments: 100 USDC, what this panel can still pay\. The wallet holds 88 USDC less than that\./, /Dry run: nothing was signed and nothing was sent\./]) assert.match(text, line);
    assert.deepEqual(readdirSync(shipped).sort(), ["panel-wallet-fir-2026-12.key"], "no ledger and no lock");
  });
});

test("each panel has its own wallet, named by its schedule's id, so a renamed or second panel starts with an empty one", async () => {
  await withHome(async (home) => {
    const run = async (id: string, money: bigint) => {
      const file = join(home, `${id}.json`);
      writeFileSync(file, JSON.stringify({ ...schedule, id }));
      return said(() => panelMain(["--panel", file, "--pay", "base", "--out", join(home, id), ...caps], { held: held(money) }));
    };
    // A real run makes the wallet, says where to send what, and stops: it holds less than the panel can pay.
    const first = await run("acme-2026-12", 0n);
    assert.match(first, /this panel's own wallet (0x[0-9a-fA-F]{40}) \(~\/\.config\/shipped\/panel-wallet-acme-2026-12\.key, made just now\)/);
    assert.match(first, /holds 0 USDC on Base, less than the 100 USDC this panel can still pay, so nothing was run\. Send it 100 USDC on Base/);
    const again = await run("acme-2026-12", 0n);
    const address = (text: string) => /own wallet (0x[0-9a-fA-F]{40})/.exec(text)![1];
    assert.equal(address(again), address(first), "the same id keeps its wallet");
    assert.doesNotMatch(again, /made just now/);
    const renamed = await run("acme-2026-12b", 0n);
    assert.notEqual(address(renamed), address(first), "a renamed id is a new wallet, with nothing in it");
    assert.notEqual(panelFiles("acme-2026-12").ledger, panelFiles("acme-2026-12b").ledger, "and a ledger of its own");
    assert.equal(statSync(panelFiles("acme-2026-12").key).mode & 0o777, 0o600);
    for (const id of ["../acme", "acme/2026", "Acme", "-acme", "acme-", "a".repeat(41), ""]) {
      assert.throws(() => panelFiles(id), /not a short slug/);
      assert.throws(() => scheduleOf(JSON.stringify({ ...schedule, id })), /short slug/);
    }
  });
});

test("a panel whose wallet holds less than it can still pay runs only when the owner says so", async () => {
  await withHome(async (home) => {
    const file = join(home, "schedule.json");
    writeFileSync(file, JSON.stringify(schedule));
    const out = join(home, "out");
    const short = await said(() => panelMain(["--panel", file, "--pay", "base", "--out", out, ...caps], { held: held(99_999_999n) }));
    assert.match(short, /less than the 100 USDC this panel can still pay, so nothing was run\. Send it 0\.000001 USDC/);
    // Past the check, the run goes on to the model: here there is no model key, which is as far as a test goes.
    await assert.rejects(panelMain(["--panel", file, "--pay", "base", "--out", out, ...caps, "--allow-short"], { held: held(99_999_999n) }), /No model key/);
    await assert.rejects(panelMain(["--panel", file, "--pay", "base", "--out", out, ...caps], { held: held(100_000_000n) }), /No model key/);
    assert.equal(worstLeft(CAPS, 0n, 5), 100_000_000n);
    assert.equal(worstLeft(CAPS, 0n, 2), 40_000_000n, "two starts left can pay two starts' caps");
    assert.equal(worstLeft(CAPS, 95_000_000n, 5), 5_000_000n, "and never past what the panel has left");
  });
});

test("a key file is whole or absent: written to a temporary file, flushed, then linked into place", () => {
  const dir = scratch();
  const file = join(dir, "panel-wallet-x.key");
  assert.throws(() => makeKey(file, () => assert.fail("the disk filled up mid-write")), /disk filled up/);
  assert.deepEqual(readdirSync(dir), [], "no key file and no temporary file are left behind");
  /** The key file's text and permissions, read through one open file. */
  const opened = () => {
    const fd = openSync(file, "r");
    try {
      return { text: readFileSync(fd, "utf8"), mode: fstatSync(fd).mode & 0o777 };
    } finally {
      closeSync(fd);
    }
  };
  assert.equal(makeKey(file), true);
  const made = opened();
  assert.match(made.text, /^0x[0-9a-f]{64}\n$/);
  assert.equal(made.mode, 0o600);
  assert.equal(makeKey(file), false, "a key already there is kept");
  assert.deepEqual(opened(), made);
  assert.deepEqual(readdirSync(dir), ["panel-wallet-x.key"]);
});

test("a temporary key a crashed run left is cleared before a key is made, and one a running process is writing is left alone", () => {
  const dir = scratch();
  const file = join(dir, "panel-wallet-x.key");
  // No process has this id: macOS and Linux keep ids well below it.
  const crashed = `${file}.4194999.a1b2c3.tmp`;
  const live = `${file}.${process.pid}.d4e5f6.tmp`;
  writeFileSync(crashed, `${generatePrivateKey()}\n`, { mode: 0o600 });
  writeFileSync(live, "", { mode: 0o600 });
  writeFileSync(join(dir, "panel-wallet-y.key.4194999.a1b2c3.tmp"), "another panel's");
  assert.equal(makeKey(file), true);
  assert.deepEqual(readdirSync(dir).sort(), ["panel-wallet-x.key", "panel-wallet-x.key." + process.pid + ".d4e5f6.tmp", "panel-wallet-y.key.4194999.a1b2c3.tmp"].sort());
  // A crash after the link leaves a second name for the key; the next run clears it and keeps the key.
  const key = readFileSync(file, "utf8");
  linkSync(file, crashed);
  assert.equal(makeKey(file), false);
  assert.equal(existsSync(crashed), false);
  assert.equal(readFileSync(file, "utf8"), key);
});

test("a paid panel takes the ledger's lock first, so two at once cannot pay twice", async () => {
  await withHome(async (home) => {
    const shipped = join(home, ".config", "shipped");
    mkdirSync(shipped, { recursive: true });
    makeKey(join(shipped, "panel-wallet-fir-2026-12.key"));
    writeFileSync(join(shipped, "panel-wallet-fir-2026-12.ledger.jsonl.lock"), "4242 2026-12-08T10:00:00.000Z\n");
    const file = join(home, "schedule.json");
    writeFileSync(file, JSON.stringify(schedule));
    await assert.rejects(panelMain(["--panel", file, "--pay", "base", "--out", join(home, "out"), ...caps], { held: async () => assert.fail("the lock comes before any read") }), /Another paid run holds the ledger \(4242 /);
  });
});

test("the ceilings hold at the key, whatever caps its caller passes", () => {
  const wallet = privateKeyToAccount(generatePrivateKey());
  const ledger = payLedger(join(scratch(), "ledger.jsonl"));
  const terms = termsSeen([schedule.docsUrl]);
  const key = (caps: { perCall: bigint; total: bigint }, perStart: bigint) => () => payingAccount(wallet, { ledger, terms, product: schedule.id, model: "m", fromBlock: 1n, caps, panel: { panel: schedule.id, start: 1, perStart, payees: schedule.payees } });
  assert.doesNotThrow(key({ perCall: 5_000_000n, total: 100_000_000n }, 20_000_000n));
  assert.throws(key({ perCall: 5_000_001n, total: 100_000_000n }, 20_000_000n), /takes no caps over its ceilings of 5 USDC a payment, 20 USDC a start and 100 USDC a panel: it was given 5\.000001 USDC a payment/);
  assert.throws(key({ perCall: 5_000_000n, total: 100_000_000n }, 20_000_001n), /it was given 20\.000001 USDC a start/);
  assert.throws(key({ perCall: 5_000_000n, total: 100_000_001n }, 20_000_000n), /it was given 100\.000001 USDC a panel/);
  for (const over of [{ ...CAPS, perPayment: 6_000_000n }, { ...CAPS, perStart: 21_000_000n }, { ...CAPS, perPanel: 101_000_000n }]) assert.throws(() => startKey(wallet, { ledger, schedule, start: 1, model: "m", caps: over }), /A panel's caps are at most 5 USDC a payment, 20 USDC a start and 100 USDC a panel/);
});

test("a panel's payment goes through http_request and the x402 library to the panel's key, and the agent's key signs nothing", async () => {
  const panelKey = privateKeyToAccount(generatePrivateKey());
  const hash = `0x${"cd".repeat(32)}` as Hash;
  const skill = { skills: [{ ...dataSkill, spend: [USDG_RULE, USDC_RULE].map((r) => ({ chainId: r.chainId, asset: r.asset, perCall: 10n ** 30n, perJob: 10n ** 30n })) }] };
  const world = (payees: readonly Address[], caps = CAPS) => {
    const ledger = payLedger(join(scratch(), "ledger.jsonl"));
    const terms = termsSeen(["https://api.acme.test/"]);
    const shop = mockSeller([baseOffer({ amount: "50000" })], { success: true, transaction: hash, network: "eip155:8453", payer: panelKey.address });
    const watched = { ...shop, handler: async (request: Request) => {
      const res = await shop.handler(request);
      terms.note(request.url, res);
      return res;
    } };
    const payer = { chainId: 8453, account: startKey(panelKey, { ledger, schedule: { id: "acme-2026-12", payees: [...payees] }, start: 2, model: "m", caps })(terms, 1n) };
    return { ledger, shop, ...context({ ...skill, payer }, { rules: [USDG_RULE, USDC_RULE], seller: watched, chains: [{ id: 8453, balance: 1_000_000n }], homeBalance: 0n }) };
  };

  const paid = world([SELLER]);
  const result = await paid.call("http_request", { url: "https://api.acme.test/rows", purpose: "Rows the brief needs", skill: "acme-data" });
  assert.equal(result.ok, true, JSON.stringify(result.output));
  assert.ok(output(result).paid, JSON.stringify(result.output));
  assert.deepEqual([(output(result).paid as { chain: string }).chain, (output(result).paid as { status: string }).status], ["Base", "settled"]);
  const [seen] = paid.shop.seen;
  assert.equal(getAddress(seen!.authorization.from), panelKey.address, "the panel's key signed, not the agent");
  const [entry] = paid.ledger.entries();
  assert.deepEqual([entry!.nonce, entry!.amount, entry!.panel, entry!.start, entry!.payee], [seen!.authorization.nonce, "50000", "acme-2026-12", 2, SELLER]);

  // The key's own refusals come back the same way, and nothing reaches the seller: a payee the schedule does not name,
  // and a start's cap below the price.
  for (const [refused, why] of [[world([P2]), /it pays 0x00000000000000000000000000000000000000B1, which the panel's schedule does not name/i], [world([SELLER], { ...CAPS, perStart: 40_000n }), /past the 0\.04 USDC a start may pay/]] as const) {
    const out = output(await refused.call("http_request", { url: "https://api.acme.test/rows", purpose: "Rows the brief needs", skill: "acme-data" }));
    assert.match(String(out.refused), why);
    assert.deepEqual([refused.shop.seen.length, refused.ledger.entries().length], [0, 0]);
  }
});

test("the panel's prompt reads a start's own words: its summary and findings when it delivered findings, never the body the desk rendered", () => {
  const served = (run: Served["deliverable"]["run"]): StartRun => ({ n: 1, model: "m", report: { deliverable: { summary: "The quote asks for a payment.", body: "## Requests, in order\n\n1. GET `https://api.acme.test/v1/quote` answered 402.", stuck: ["The quote needs a payment."], payments: [], ledgerHead: `0x${"00".repeat(32)}`, ...(run ? { run } : {}) }, transcript: [] } });
  const withFindings = promptOf([], [served({ findings: [{ title: "The quote names no price", text: "The Quote page says nothing of what a quote costs." }], stops: [{ finding: { title: "The quote needs a key", text: "The 401 names no header." } }] })]);
  assert.match(withFindings, /The quote asks for a payment\.\n- The quote needs a key The 401 names no header\.\n- The quote names no price The Quote page says nothing/);
  assert.doesNotMatch(withFindings, /Requests, in order|The quote needs a payment\./, "not the rendered body, nor the derived stuck list");
  assert.match(promptOf([], [served(undefined)]), /Requests, in order/, "a report in today's form is read as before");
});
