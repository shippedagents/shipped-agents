import { test } from "node:test";
import assert from "node:assert/strict";
import type { Hash } from "viem";
import { markedAsGuess, outsideRecord, recorded, runReportOf, type LedgerPayment, type RunDelivery } from "../src/runpart.ts";
import { checkRun, type RunPart } from "../src/runreport.ts";
import { envelope, js, NAMED, offer, OTHER, PAYEE, record, request, TOKEN, TX, USDC } from "./runreport.fixture.ts";

const NONCE = `0x${"11".repeat(32)}` as Hash;
const ledgered = (over: Partial<LedgerPayment>): LedgerPayment => ({ amount: "1000", asset: USDC, chainId: 8453, to: PAYEE, tx: null, status: "sent", call: null, sent: null, reason: null, ...over });
/** The tool call that made the fixture's paid request, which ties its payment to it. */
const PAID_CALL = (record.find((s) => s.type === "tool_result" && (s.output as { request?: number }).request === 5) as { id: string }).id;
const delivery = (run: Partial<RunDelivery> = {}): { summary: string; run: RunDelivery } => ({ summary: "The block endpoint answered once paid; its session_id is sess_4f9a2c1d8e7b6a50.", run: { result: { reached: "no", requests: [] }, stops: [{ request: 6 }, { request: 12, finding: 1 }], findings: [js, envelope], ...run } });
const build = (payments: LedgerPayment[], over: Partial<Parameters<typeof runReportOf>[0]> = {}) =>
  runReportOf({ lines: record, delivery: delivery(), payments, sentBack: false, unbacked: false, timeUp: false, amountOf: () => "1 USDC", chainOf: () => "Base", ...over });

test("a finding its own words mark as a guess is recorded as one, whatever its guess field said", () => {
  const guessed = { title: "Guess: the live ETH price may be the docs' sample value, not a real reading.", text: "The paid answer from GET /v1/price?symbol=ETH gave \"usd\":\"3141.59\". This is the same figure the API page uses in its example answer. Only the \"at\" timestamp was different. This is a guess: the endpoint may be returning a fixed sample price instead of the latest market price. If so, paying customers get data with no value. The team should check that the endpoint serves live prices.", requests: [1], support: [], detour: false, guess: false };
  const plain = { ...guessed, title: "The paid ETH price equals the API page's sample", text: "The paid answer gave the API page's sample figure." };
  const part = build([], { delivery: delivery({ stops: [], findings: [guessed, plain] }) });
  assert.deepEqual(part.run.findings.map((f) => f.guess), [true, false]);
  assert.equal(markedAsGuess({ title: 'The page says "a guess"', text: "It says `a guess` in code." }), false, "words in quotes or code are someone else's");
  assert.equal(markedAsGuess({ title: "The price is fixed", text: "This is not a guess." }), false);
});

test("a finding given for a stop the run made for its own reason stays a finding, and the stop keeps the desk's reason", () => {
  const own = build([], { delivery: delivery({ stops: [{ request: 6, finding: 1 }], findings: [envelope] }) });
  assert.deepEqual(own.run.stops.map((s) => [s.request, s.why, s.finding]), [[6, "funds", null]]);
  assert.deepEqual(own.run.findings, [envelope], "kept among the findings, not dropped");
  assert.match(own.body, /^## Where the run stopped\n\nRequest 6, [^\n]*This run did not pay 0\.05 USDC on Base: its wallet held nothing there\.\n/);
  const product = build([], { delivery: delivery({ stops: [{ request: 12, finding: 1 }], findings: [js] }) });
  assert.deepEqual(product.run.stops.map((s) => [s.request, s.why, s.finding?.title ?? null]), [[12, null, js.title]], "a stop the product made still takes its finding");
});

test("a delivery's report: the desk's parts rendered from the record, the stop's finding out of the list, and a client's check passes it", () => {
  const payments = [ledgered({ call: PAID_CALL, tx: NAMED, sent: { authorization: { nonce: NONCE, validBefore: 1 }, tx: NAMED as Hash } })];
  const report = build(payments);
  assert.deepEqual(report.run.findings, [envelope], "the finding that explains a stop is said there, not again");
  assert.deepEqual(report.run.stops.map((s) => [s.request, s.why, s.finding?.title ?? null]), [[6, "funds", null], [12, null, js.title]]);
  assert.match(report.body, /^## Where the run stopped\n\nRequest 6, POST .*This run did not pay 0\.05 USDC on Base: its wallet held nothing there\./);
  assert.equal(report.summary, "The block endpoint answered once paid; its session_id is [masked].", "the agent's summary masked, as plain text for the envelope");
  assert.deepEqual(checkRun({ body: report.body, stuck: report.stuck, payments, run: report.run }, record), []);
});

test("the summary cannot call a successful free request paid, even after the edit", () => {
  const trial = request("https://api.acme.example/v1/search", true, {
    request: 1, status: 200, contentType: "application/json", body: '{"rows":3}', truncated: false,
    paid: { amount: "0 USDC", chain: "Base", to: PAYEE, mark: "commissioned", status: "sent", tx: null, detail: "", scheme: "exact", asset: USDC, units: "0" },
    offers: [offer({ amount: "0 USDC", units: "0" }), offer({})],
    declined: { kind: "funds", amount: "0.001 USDC", chain: "Base", held: "0 USDC" },
  });
  const lines = [...trial, ...request("https://docs.acme.example/limits", true, { request: 2, status: 200, contentType: "text/plain", body: "Trial", truncated: false })];
  assert.ok(trial[0]?.type === "tool_call");
  const payments = [ledgered({ amount: "0", call: trial[0].id })];
  const run: RunDelivery = { result: { reached: "yes", requests: [1] }, stops: [], findings: [] };
  const summary = "A paid Search call returned three rows.";
  const edited = { model: "test", kept: true, tries: 1, before: { summary: "Search returned three rows.", findings: [] }, after: { summary, findings: [] }, why: null };
  for (const edit of [undefined, edited, { ...edited, kept: false, after: null, why: "Unavailable" }]) {
    const report = build(payments, { lines, delivery: { summary, run: { ...run, edit } } });
    assert.equal(report.run.check.summary, "desk");
    assert.match(report.summary, /^The call succeeded at no charge: `GET \/v1\/search`/);
    assert.match(report.body, /The 0 USDC offer was taken; the paid offers were not tried/);
    assert.deepEqual(checkRun({ ...report, payments }, lines), []);
  }
  for (const summary of [
    "The run paid 0.001 USDC.",
    "The paid call returned results and no errors.",
    "A paid call returned three rows, which may be cached.",
    "The paid request returned two entries that did not have call details.",
    "A paid search call for a sample address returned three rows.",
    "The run was charged for an item that never arrived.",
  ]) {
    assert.equal(build(payments, { lines, delivery: { summary, run } }).run.check.summary, "desk");
  }
  for (const summary of [
    "A paid call costs 0.001 USDC. The trial returned three rows.",
    "No paid call was made.",
    "The trial is free. The paid call requires a card.",
    "The paid call returns a receipt when authorized.",
    "A paid request could have returned more rows.",
    "A paid request was available but the trial was used.",
    "The free call succeeded without a paid request.",
    'The docs mention "a paid request returned an invoice".',
    "The paid call failed to start.",
    "The free trial returned three rows. The paid offer was declined.",
    "The paid request was not tried.",
    "The paid request wasn't attempted. The trial returned three rows.",
    "The docs say “a paid call returns three rows”.",
    "The run paid nothing.",
    "The run paid 0 USDC.",
    "A paid call would have cost 0.001 USDC, so we used the free trial.",
  ]) {
    assert.equal(build(payments, { lines, delivery: { summary, run } }).summary, summary);
  }
  const other = { ...run, result: { ...run.result, requests: [2] } };
  assert.equal(build(payments, { lines, delivery: { summary, run: other } }).run.check.summary, "written");
  assert.equal(build([...payments, ledgered({ status: "settled", tx: TX })], { lines, delivery: { summary, run } }).run.check.summary, "written");
});

test("each payment stands as the ledger has it after the chain was read again, tied to its request, the seller's word kept as its own", () => {
  const authorization = (used?: "seen" | "final") => ({ authorization: { nonce: NONCE, validBefore: 1 }, tx: NAMED as Hash, ...(used ? { used } : {}) });
  const standing = (p: LedgerPayment) => build([p]).run.payments[0]!;
  const tied = (over: Partial<LedgerPayment>) => standing(ledgered({ call: PAID_CALL, ...over }));
  assert.deepEqual(tied({ status: "settled", tx: TX, sent: authorization() }), { payment: 0, request: 5, amount: "0.001 USDC", chain: "Base", kind: "x402", standing: { state: "settled", tx: TX, named: null, seller: null } });
  assert.deepEqual(tied({ status: "used", sent: authorization("final") }).standing, { state: "used", tx: null, named: NAMED, seller: null });
  assert.deepEqual(tied({ status: "sent", sent: authorization("seen") }).standing.state, "seen");
  assert.deepEqual(tied({ status: "sent", sent: authorization() }).standing, { state: "signed", tx: null, named: NAMED, seller: null });
  assert.equal(tied({ status: "failed", sent: authorization(), reason: "the signed authorization expired unused" }).standing.state, "expired");
  assert.equal(tied({ status: "failed", sent: authorization(), reason: "never sent: the seller refused the call before it was paid" }).standing.state, "unsent", "a payment never sent is left out, whatever was signed");
  assert.equal(tied({ status: "failed", sent: authorization(), reason: "the authorization could not be signed" }).standing.state, "unsent");
  assert.equal(tied({ status: "failed", sent: null }).standing.state, "unsent");
  assert.equal(standing(ledgered({ status: "failed", to: OTHER, tx: TX, sent: { tx: TX as Hash, nonce: 3 }, reason: `reverted in ${TX}` })).standing.state, "expired", "a transfer that did not go through");
  const transfer = standing(ledgered({ status: "sent", to: OTHER, tx: TX, sent: { tx: TX as Hash, nonce: 3 } }));
  assert.deepEqual([transfer.request, transfer.kind, transfer.amount, transfer.standing], [null, "transfer", "1 USDC", { state: "signed", tx: TX, named: null, seller: null }]);
});

test("the desk gives a stop's reason from the record, and the run's time only at its last request, cut by time, when it was no error", () => {
  const whys = (stops: number[], timeUp: boolean, lines = record) => runReportOf({ lines, delivery: delivery({ stops: stops.map((request) => ({ request })), findings: [] }), payments: [], sentBack: false, unbacked: false, timeUp, amountOf: () => "", chainOf: () => "" }).run.stops.map((s) => s.why);
  assert.deepEqual(whys([3, 6, 7, 12], false), ["robots", "funds", "no_answer", null]);
  assert.deepEqual(whys([3, 6, 7, 12], true), ["robots", "funds", "no_answer", null], "the last request answered 400: an error is the product's, never the run's time");
  const ending = [...record, ...request("https://api.acme.example/v1/next", true, { request: 13, status: 200, contentType: "application/json", body: "{}", truncated: false })];
  assert.deepEqual(whys([4, 13], true, ending), [null, "time"], "only the last request, and only when the run was cut by time");
  assert.deepEqual(whys([13], false, ending), [null]);
});

test("a delivery is held to the record: every request it cites is one the record holds, and every stop's finding one it gives", () => {
  const held = recorded(record);
  assert.deepEqual([...held].sort((a, b) => a - b), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);
  assert.deepEqual(outsideRecord(delivery().run, held), []);
  assert.deepEqual(outsideRecord(delivery({ result: { reached: "partly", requests: [13] }, stops: [{ request: 6, finding: 3 }], findings: [{ ...js, support: [{ request: 40, text: "x" }] }] }).run, held), [
    "Request 13 is not in the record: cite only the numbers your requests' results carry.",
    "Request 40 is not in the record: cite only the numbers your requests' results carry.",
    "The stop at request 6 names finding 3, and there are 1.",
  ]);
});

test("the report says how the desk checked it: sent back or not, what the code checks found, and that no reading ran", () => {
  const { check } = build([], { sentBack: true, unbacked: true }).run;
  assert.deepEqual(check, { sentBack: true, code: "found", reading: { readings: 0, model: null, outcome: "not_run", why: "this desk does not read reports" }, summary: "written" });
});

test("a finding left out is masked at the desk, as the rest of the agent's words: its title, text, passages, why and the passage that showed it", () => {
  const withheld: RunPart["withheld"] = [
    {
      finding: { ...envelope, title: `Session ${TOKEN} expires`, text: `POST /v1/sessions returned ${TOKEN}, good for an hour.`, support: [{ request: 4, text: `"session":"${TOKEN}"` }] },
      why: `A reading found that request 4 says otherwise: "session ${TOKEN}".`,
      passage: { request: 4, text: `{"session":"${TOKEN}","expires_in":3600}` },
    },
    { finding: js, why: "It speaks of the run's own tools.", passage: null },
  ];
  const kept = build([], { delivery: { summary: "The block endpoint answered once paid.", run: { ...delivery().run, withheld } } }).run.withheld;
  assert.ok(!JSON.stringify(kept).includes(TOKEN), "the token the product issued is nowhere in what the client is shown");
  assert.deepEqual(kept[0], {
    finding: { ...envelope, title: "Session [masked] expires", text: "POST /v1/sessions returned [masked], good for an hour.", support: [{ request: 4, text: '"session":"[masked]"' }] },
    why: 'A reading found that request 4 says otherwise: "session [masked]".',
    passage: { request: 4, text: '{"session":"[masked]","expires_in":3600}' },
  });
  assert.deepEqual(kept[1], withheld[1], "a finding with nothing to mask is kept as it was");
});

test("the summary goes on the envelope as plain text: masked, its Markdown taken down to the words, never escaped", () => {
  const plain = runReportOf({ lines: record, delivery: { summary: "See [the **docs**](https://docs.acme.example/) at https://docs.acme.example/, `GET /v1/block` and <b>sess_4f9a2c1d8e7b6a50</b>.\n# Done", run: delivery().run }, payments: [], sentBack: false, unbacked: false, timeUp: false, amountOf: () => "", chainOf: () => "" }).summary;
  assert.equal(plain, "See the docs at https://docs.acme.example/, GET /v1/block and [masked] . Done");
});
