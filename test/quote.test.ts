import { test } from "node:test";
import assert from "node:assert/strict";
import { keccak256, stringToBytes, type Address } from "viem";
import { canonical } from "@shippedcalls/sdk";
import { DEV_PRICES, loadConfig } from "../src/config.ts";
import { priceFloor } from "../src/client/checks.ts";
import { buildQuote, jobSuffix, messageFromJson, messageToJson, onChainJob, QuoteError, quoteRequest, seatCaps, termsOf } from "../src/quote.ts";

const config = loadConfig({ ...DEV_PRICES, SA_COUNCIL_READS_STEP_ONE: "1", SA_PUBLIC_URL: "https://agents.example", SA_ENGAGEMENT_REGISTRY: "0x1111111111111111111111111111111111111111" });
const now = 1_800_000_000;
const ctx = { config, provider: "0x3333333333333333333333333333333333333333" as Address, agentId: 22n, agentWallet: "0x4444444444444444444444444444444444444444" as Address, now, registry: "0x1111111111111111111111111111111111111111" as Address };
const client = "0x2222222222222222222222222222222222222222";
const job = (over: Record<string, unknown> = {}) => quoteRequest.parse({ product: "job", client, title: "One-page market scan", brief: "Find the five largest x402 sellers on Base by buyers and list them with sources.", amount: "10", deadline: now + 7200, reviewer: "0x5555555555555555555555555555555555555555", ...over });

test("a job quote binds the terms by hash and opens no earlier than the block", () => {
  const q = buildQuote(job(), ctx);
  assert.equal(q.termsHash, keccak256(stringToBytes(q.document)));
  assert.equal(q.termsURI, `https://agents.example/v1/terms/${q.termsHash}`);
  assert.equal(q.message.start, 0n);
  assert.equal(q.message.end, BigInt(now + 7200 + config.reviewWindow + 86_400));
  assert.equal(q.message.deadline, BigInt(now + 3600));
  assert.equal(q.terms.review!.workerBond, "1000000");
  assert.deepEqual([q.terms.review!.bondAfterFunding, q.terms.review!.silenceSplitBps], [true, 909], "the agent posts its bond once the client has funded, and silence returns it");
  assert.equal(q.terms.review!.fundBy, now + 7200 - 2700, "the client funds it by the deadline less the work time the desk needs, an hour less the run's margin by default");
  assert.deepEqual(messageFromJson(messageToJson(q.message)), q.message);
});

test("v2 terms hold a salted hash of what the client wrote, and a v1 row reads and opens its job as it always did", () => {
  const q = buildQuote(job(), ctx);
  assert.equal(q.terms.format, "shipped-agents/terms/v2");
  assert.equal(q.terms.title, "Shipped Agents job");
  assert.ok(!("brief" in q.terms) && !("docsUrl" in q.terms) && !("uploads" in q.terms), "the public terms carry none of the client's words");
  assert.deepEqual(Object.keys(q.private).sort(), ["brief", "docsUrl", "format", "salt", "title", "uploads"]);
  assert.match(q.private.salt, /^0x[0-9a-f]{64}$/);
  assert.equal(q.terms.private, keccak256(stringToBytes(canonical(q.private))));
  assert.notEqual(buildQuote(job(), ctx).terms.private, q.terms.private, "the same words hash differently in each quote, so a guess cannot be checked against the hash");
  const merged = termsOf({ terms: q.document, private: canonical(q.private) });
  assert.deepEqual([merged.title, merged.brief, merged.docsUrl], ["One-page market scan", "Find the five largest x402 sellers on Base by buyers and list them with sources.", null]);
  // A docs address is a run's alone: on a job the agent would treat its site as the client's own and pay it as such.
  assert.throws(() => termsOf({ terms: q.document, private: canonical({ ...q.private, docsUrl: "https://shop.example.com" }) }), /private part does not fit a job/);
  assert.throws(() => termsOf({ terms: q.document, private: canonical({ ...q.private, uploads: [{ name: "notes", hash: `0x${"ab".repeat(32)}` }] }) }), /private part does not fit a job/);
  assert.throws(() => termsOf({ terms: q.document, private: canonical({ ...q.private, salt: "0x01" }) }), /private part does not fit a job/);
  const uri = `https://agents.example/v1/terms/${q.termsHash}`;
  assert.deepEqual(onChainJob(merged, 7n, uri), { title: "Shipped Agents job", brief: `Shipped Agents engagement 7. Terms: ${uri}` });

  const { private: _hash, ...rest } = q.terms;
  const v1 = { ...rest, format: "shipped-agents/terms/v1" as const, title: merged.title, brief: merged.brief, docsUrl: null };
  assert.deepEqual(termsOf({ terms: canonical(v1), private: null }), v1, "a row from before the upgrade has no private part");
  assert.deepEqual(onChainJob(v1, 7n, uri), { title: "One-page market scan", brief: `${merged.brief}${jobSuffix(7n, uri)}` });
});

test("job quotes refuse what Shipped's registry would", () => {
  assert.throws(() => buildQuote(job({ amount: "0.99" }), ctx), QuoteError);
  assert.throws(() => buildQuote(job({ amount: "10.01" }), ctx), QuoteError);
  assert.throws(() => buildQuote(job({ deadline: now + 600 }), ctx), /between one hour/);
  assert.throws(() => buildQuote(job({ reviewer: client }), ctx), /different wallet from the client/);
  assert.throws(() => buildQuote(job({ reviewer: ctx.agentWallet }), ctx), /^Error: The reviewer is the agent's own wallet\. Name another wallet, or the council\.$/);
  assert.throws(() => buildQuote(job({ ownPayees: [client] }), ctx), /other than the client/);
});

test("a desk whose council does not read step one refuses a quote naming it, and names the reviewer wallet instead", () => {
  const off = loadConfig({ ...DEV_PRICES, SA_PUBLIC_URL: "https://agents.example", SA_ENGAGEMENT_REGISTRY: "0x1111111111111111111111111111111111111111" });
  assert.equal(off.councilReadsStepOne, false, "off unless set");
  assert.throws(() => buildQuote(job({ reviewer: "council" }), { ...ctx, config: off }), (e: unknown) => e instanceof QuoteError && e.code === "council_unavailable" && e.message === "Shipped's council does not review jobs on this desk yet: it cannot read the work it would rule on. Name a reviewer wallet instead, a second wallet of yours other than the client.");
  assert.equal(buildQuote(job(), { ...ctx, config: off }).terms.product, "job", "a reviewer wallet is quoted as before");
});

test("a council-reviewed job carries the council's fee", () => {
  const q = buildQuote(job({ reviewer: "council" }), ctx);
  assert.equal(q.terms.review!.reviewerFee, "250000");
});

test("a council-reviewed job under the registry's floor is refused with the least price that fits", () => {
  assert.equal(priceFloor(250_000n, 1000), 2_272_728n, "with a tenth of the price as bond, 2.272728 USDG and its bond hold 2.5 USDG");
  assert.equal(priceFloor(250_000n, 0), 2_500_000n);
  const error = (() => {
    try {
      buildQuote(job({ reviewer: "council", amount: "2.272727" }), ctx);
    } catch (e) {
      return e;
    }
  })();
  assert.ok(error instanceof QuoteError && error.code === "fee_over_cap", String(error));
  assert.equal(error.message, "A job the council reviews needs a price of at least 2.272728 USDG. Shipped's registry pays a reviewer at most a tenth of what a job holds, the price and the agent's bond together, and the council's fee is 0.25 USDG. Raise the price, or name a reviewer wallet of your own.");
  assert.equal(buildQuote(job({ reviewer: "council", amount: "2.272728" }), ctx).terms.price.amount, "2272728", "the floor itself is accepted");
});

test("runs and seats are paid over x402 and priced by the desk", () => {
  const run = buildQuote(quoteRequest.parse({ product: "run", client, docsUrl: "https://docs.product.test/start", brief: "Sign up and make one paid call from the public docs only." }), ctx);
  assert.equal(run.terms.payment, "x402");
  assert.equal(run.terms.price.amount, "2000000");
  assert.equal(run.terms.title, "Commissioned run", "the public title is the product's own");
  assert.equal(run.private.title, "Commissioned run of docs.product.test");
  assert.equal(run.terms.visibility, "parties", "a run's brief and report stay with its client unless it asks otherwise");
  const seat = buildQuote(quoteRequest.parse({ product: "seat", client, brief: "Answer our partner inbox and keep notes on every thread." }), ctx);
  assert.equal(seat.terms.seatDays, 30);
  assert.equal(seat.message.end, BigInt(now + 3600 + 30 * 86_400));
  assert.throws(() => quoteRequest.parse({ product: "run", client, docsUrl: "http://docs.product.test", brief: "x".repeat(30) }));
});

test("a job quote leaves time to fund it before its agent stops taking it, and the settings that decide that are bounded", () => {
  const slow = loadConfig({ ...DEV_PRICES, SA_PUBLIC_URL: "https://agents.example", SA_ENGAGEMENT_REGISTRY: "0x1111111111111111111111111111111111111111", SA_MIN_WORK_SECONDS: "3300" });
  assert.throws(() => buildQuote(job({ deadline: now + 3_700 }), { ...ctx, config: slow }), (e: unknown) => e instanceof QuoteError && e.message === "A job is due at least 65 minutes from now, so it can be funded in time for the agent to take it.");
  assert.equal(buildQuote(job({ deadline: now + 4_000 }), { ...ctx, config: slow }).terms.review!.fundBy, now + 700);
  assert.throws(() => loadConfig({ ...DEV_PRICES, SA_MIN_WORK_SECONDS: "900" }), /SA_MIN_WORK_SECONDS is 900, and it has to be at least 1260/);
  assert.throws(() => loadConfig({ ...DEV_PRICES, SA_WORKER_BOND_BPS: "2001" }), /SA_WORKER_BOND_BPS is at most 2000, a fifth of the price\./);
  assert.equal(loadConfig({ ...DEV_PRICES, SA_WORKER_BOND_BPS: "2000" }).workerBondBps, 2_000);
  assert.equal(loadConfig({ ...DEV_PRICES, SA_DEADLINE_MARGIN_SECONDS: "600" }).minWorkSeconds, 3_000, "the default follows the run's margin");
});

test("the agent's figure a build drew goes into the terms unchanged, and only a lowercase draft id with a version passes", () => {
  const figure = { seed: "3f6c2a1e-8b4d-4c7a-9e2f-0a1b2c3d4e5f", version: 31 };
  const q = buildQuote(job({ figure }), ctx);
  assert.deepEqual(q.terms.figure, figure);
  assert.match(q.document, /"figure":\{"seed":"3f6c2a1e-8b4d-4c7a-9e2f-0a1b2c3d4e5f","version":31\}/, "the terms' hash covers it, so the engagement on chain does too");
  assert.equal(buildQuote(job(), ctx).terms.figure, undefined, "a request that names none gets terms without one");
  for (const run of [quoteRequest.parse({ product: "run", client, docsUrl: "https://docs.example.com", brief: "Sign up from the docs and make a first paid call, noting every step.", figure }), quoteRequest.parse({ product: "seat", client, brief: "Each week, list the new x402 sellers on Base with their prices.", figure })]) assert.deepEqual(buildQuote(run, ctx).terms.figure, figure);
  for (const bad of [{ ...figure, seed: figure.seed.toUpperCase() }, { ...figure, version: 0 }, { ...figure, version: 1.5 }, { ...figure, extra: 1 }, { seed: "order-1", version: 31 }]) assert.throws(() => job({ figure: bad }), Error, JSON.stringify(bad));
});

test("a seat's caps go into its private part: the desk's unless the client asks for lower ones, never higher, and a renewal's carried over within the desk's", () => {
  const seat = (over: Record<string, unknown> = {}) => quoteRequest.parse({ product: "seat", client, brief: "Answer our partner inbox and keep notes on every thread.", ...over });
  const desk = { modelCap: config.seats.modelCap, spendCap: config.seats.spendCap };
  const plain = buildQuote(seat(), ctx);
  assert.deepEqual(plain.private.caps, { model: desk.modelCap.toString(), spend: desk.spendCap.toString(), allSeats: null });
  assert.ok(!("caps" in plain.terms) && !plain.document.includes("allSeats"), "what a client budgets is not in the public terms");
  assert.deepEqual(termsOf({ terms: plain.document, private: canonical(plain.private) }).caps, plain.private.caps);
  const own = buildQuote(seat({ caps: { model: "12.5", allSeats: "200" } }), ctx);
  assert.deepEqual(own.private.caps, { model: "12500000", spend: desk.spendCap.toString(), allSeats: "200000000" });
  assert.equal(own.terms.private, keccak256(stringToBytes(canonical(own.private))), "the signature covers them through the private hash");
  assert.equal(buildQuote(job(), ctx).private.caps, undefined, "a job carries none");
  assert.throws(() => termsOf({ terms: buildQuote(job(), ctx).document, private: canonical({ ...buildQuote(job(), ctx).private, caps: own.private.caps }) }), /private part does not fit a job/);

  for (const [caps, message] of [
    [{ model: "50.000001" }, /at most 50 USDG a month/],
    [{ spend: "51" }, /spending come to at most 50 USDG/],
    [{ model: "0" }, /more than 0 USDG/],
    [{ allSeats: "0.000000" }, /across your seats is more than 0 USDG/],
  ] as const) {
    assert.throws(() => buildQuote(seat({ caps }), ctx), (error: unknown) => error instanceof QuoteError && error.code === "bad_caps" && message.test(error.message), JSON.stringify(caps));
  }
  for (const caps of [{ model: "1.1234567" }, { model: "-1" }, { total: "5" }, { model: 5 }]) assert.equal(quoteRequest.safeParse({ product: "seat", client, brief: "Answer our partner inbox and keep notes on every thread.", caps }).success, false, JSON.stringify(caps));

  const bounded = { ...desk, modelReserve: 5_081_920n };
  assert.throws(() => seatCaps({ model: "5" }, bounded), /at least 5.08192 USDG/);
  assert.throws(() => seatCaps({ allSeats: "5.081919" }, bounded), /at least 5.08192 USDG/);
  assert.equal(seatCaps({ model: "5.08192", spend: "0.01" }, bounded).spend, "10000");
  const carried = { model: "10000000", spend: "60000000", allSeats: "90000000" };
  assert.deepEqual(seatCaps(undefined, desk, carried), { model: "10000000", spend: desk.spendCap.toString(), allSeats: null }, "a carried cap above the desk's now is lowered to it, and the wallet's cap across seats is not carried");
  assert.deepEqual(seatCaps({ spend: "2", allSeats: "80" }, desk, carried), { model: "10000000", spend: "2000000", allSeats: "80000000" }, "a renewal changes only the caps it names");
});
