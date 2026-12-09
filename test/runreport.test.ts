import { after, test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { keccak256, stringToBytes, zeroHash } from "viem";
import { canonical } from "@shippedcalls/sdk";
import { offlineChecks } from "../src/client/report.ts";
import { envelopeOf } from "../src/envelope.ts";
import type { Step } from "../src/lines.ts";
import { checkRun, fallbackSummary, heldInPart, renderRun, RUN_REPORT_FORMAT, type RunPart, type StopWhy } from "../src/runreport.ts";
import { transcript } from "../src/transcript.ts";
import { envelope, js, NAMED, offer, OTHER, PAYEE, part, payments, record, request, TOKEN, TX, USDC } from "./runreport.fixture.ts";

const dir = mkdtempSync(join(tmpdir(), "sa-runreport-"));
after(() => rmSync(dir, { recursive: true, force: true }));

const frozen = (name: string) => readFileSync(new URL(`./fixtures/${name}`, import.meta.url), "utf8").trimEnd();
const stoppedPart = (over: Partial<RunPart> = {}) => part({ result: { reached: "no", requests: [] }, findings: [envelope], stops: [{ request: 6, finding: null, why: "funds" }, { request: 12, finding: js, why: null }, { request: 3, finding: null, why: "robots" }, { request: 7, finding: null, why: "no_answer" }], ...over });
const lineOf = (body: string, n: number) => body.slice(body.indexOf("## Requests, in order")).split("\n").find((l) => l.startsWith(`${n}. `))!;

test("version 1 writes, byte for byte, what it wrote when it was frozen: a change to its output is a new version", () => {
  assert.equal(renderRun(record, payments, part()).body, frozen("run-report-v1.md"));
  assert.equal(renderRun(record, payments, stoppedPart()).body, frozen("run-report-v1-stopped.md"));
  assert.throws(() => renderRun(record, payments, part({ format: "shipped-agents/run-report/v9" })), /No renderer/);
});

test("every request that reached the product is listed once, in order, without excerpts, and none the desk refused", () => {
  const { body } = renderRun(record, payments, part());
  assert.ok(!body.includes("elsewhere.example"), "a request refused before it left is the run's own, not the product's");
  assert.equal(lineOf(body, 1), "1. GET https://docs.acme.example/ answered 200, the page “Overview \\| Acme \\*API\\*”.");
  assert.equal(lineOf(body, 2), "2. GET https://docs.acme.example/openapi.json answered 200, application/json, 1,370,000 characters.", "an answer held in part gives its length as served, a plain fact");
  assert.equal(lineOf(body, 3), "3. GET https://docs.acme.example/private was not sent: the site's robots.txt asks general clients to stay off /private.");
  assert.equal(lineOf(body, 7), "7. GET https://api.acme.example/v1/slow got no answer: the product did not answer in time.");
  assert.equal(lineOf(body, 8), "8. GET https://docs.acme.example/ answered 200, the same answer as request 1.");
  assert.equal(lineOf(body, 9), "9. GET https://docs.acme.example/logo.png answered 200, 551 bytes of image/png.");
  assert.equal(lineOf(body, 10), "10. GET https://docs.acme.example/big.png answered 200, at least 2,000,000 bytes of image/png.");
  assert.equal(lineOf(body, 12), "12. GET https://api.acme.example/v1/plain answered 400, an answer of 26 characters.", "no content type, and no excerpt off the stop and the paid answer");
  for (const n of [1, 2, 3, 4, 6, 7, 8, 9, 10, 11, 12]) assert.ok(!lineOf(body, n).includes(": `{"), `request ${n} has no excerpt`);
  assert.doesNotMatch(body.slice(body.indexOf("3. ")), /3\. .* answered/, "nothing answered a request that was not sent");
});

test("the payment is said once, on its request's line: amount, payee, scheme, transaction and how it stood, and nothing of the wallet", () => {
  const { body } = renderRun(record, payments, part());
  const paid = lineOf(body, 5);
  assert.match(paid, /answered 402, asking 0\.001 USDC on Base by the exact or batch-settlement scheme; or up to 0\.018 USDC on Base by the upto scheme; or 1000 of token 0x3c499c542cEF5E3811e1192ce70d8cC03d5c3359, in its smallest unit, on eip155:137 by the exact scheme\./, "offers that differ only in scheme or timeout are one offer; upto asks at most its amount");
  assert.match(paid, new RegExp(`Paid 0\\.001 USDC to ${PAYEE} by the exact scheme: signed and handed to the seller, who named transaction ${NAMED}\\. Then 200, application/json, 65 characters: \``));
  assert.equal(body.split(PAYEE).length - 1, 1, "the payee once, where the payment is, since every offer names it");
  assert.equal(body.split("Paid ").length - 1, 1);
  assert.doesNotMatch(body, /wallet|balance|not settled|never used|not yet confirmed/i);
  assert.match(lineOf(body, 6), new RegExp(`asking 0\\.05 USDC on Base to ${OTHER} by the exact scheme\\. Not paid\\.`), "an unpaid 402 names its payee");
});

test("how a payment stood is said from its authorization's state, and only the chain's read ever says it was not collected", () => {
  const standing = (state: "settled" | "used" | "signed" | "expired" | "unsent", over: Record<string, unknown> = {}) =>
    lineOf(renderRun(record, payments, part({ payments: [{ payment: 0, request: 5, amount: "0.001 USDC", chain: "Base", standing: { state, tx: null, named: null, seller: null, ...over } }] })).body, 5).replace(/.*by the exact scheme: /, "").replace(/\. Then .*/, "");
  assert.equal(standing("settled", { tx: TX }), `settled on Base in transaction ${TX}`);
  assert.equal(standing("used"), "collected: Base shows the authorization used, and no transaction that used it was found");
  assert.equal(standing("used", { named: NAMED }), `collected: Base shows the authorization used, and no transaction that used it was found; the seller named transaction ${NAMED}`);
  assert.equal(standing("signed"), "signed and handed to the seller");
  assert.equal(standing("signed", { named: NAMED }), `signed and handed to the seller, who named transaction ${NAMED}`, "a use only the latest block showed is not final, so it is said as handed over");
  assert.equal(standing("expired"), "not collected: the authorization expired unused");
  assert.equal(standing("unsent"), "not sent");
  assert.equal(standing("signed", { seller: "Facilitator settle failed (402)" }), "signed and handed to the seller; the seller's answer reported “Facilitator settle failed (402)”");
  assert.equal(standing("signed", { seller: "ok\u202e *paid* <b>" }), "signed and handed to the seller; the seller's answer reported “ok\\\\u\\{202E\\} \\*paid\\* \\<b\\>”", "the seller's words as written: no direction change, no markup");
});

test("the product's own terms are quoted as written, and nothing of an answer to a request that carried card details is", () => {
  const card = "{{card:card_00000000000000aa:cvv}}";
  const steps: Step[] = [
    ...request("https://api.merchant.example/v1/charges", true, { status: 200, contentType: "application/json", body: '{"cvc":"737","exp":"12/27","zip":"91723"}', truncated: false, sent: { headers: { "x-cvv": card } } }, { method: "POST", headers: { "x-cvv": card }, body: '{"zip":"{{card:card_00000000000000aa:billing_zip}}"}' }),
    ...request("https://api.acme.example/v1/odd", true, { status: 402, contentType: null, body: null, truncated: false, paid: null, offers: [offer({ amount: null, units: "1e9 *bold*", asset: "<img>", network: "eip155:1\u202e", chain: null, scheme: "exact" })], asked: ["odd"] }),
  ];
  const { body } = renderRun(steps, [], part({ payments: [], stops: [], findings: [], result: { reached: "yes", requests: [1] } }));
  assert.equal(lineOf(body, 1), "1. POST https://api.merchant.example/v1/charges with header `x-cvv: [masked]` and body `{\"zip\":\"[masked]\"}` answered 200, an answer of 41 characters, not quoted: the request carried card details.");
  for (const value of ["737", "12/27", "91723"]) assert.ok(!body.includes(value), value);
  assert.match(lineOf(body, 2), /asking 1e9 \\\*bold\\\* of token \\<img\\>, in its smallest unit, on eip155:1\\\\u\\\{202E\\\} to 0x\w{40} by the exact scheme\. Not paid\./);
});

test("a credential the product issued, or one the run sent, is masked wherever it would appear", () => {
  const { body } = renderRun(record, payments, part());
  assert.ok(!body.includes(TOKEN), "the session token appears nowhere");
  assert.ok(!body.includes("{{secret:"), "nor the tool's placeholders");
  const paid = lineOf(body, 5);
  assert.match(paid, /^5\. GET `https:\/\/api\.acme\.example\/v1\/block\?session_id=\[a credential the product issued\]`/, "in a query string, as a code span so the link does not break");
  assert.match(paid, /`Authorization: \[masked\]`, `X-Session: \[masked\]` and `X-Symbol: ETH`/, "in a header by its name, and user-agent left out");
  assert.match(paid, /"session":"\[a credential the product issued\]"/, "in an excerpt");
  assert.match(lineOf(body, 6), /body `\{"symbol":"ETH","session":"\[a credential the product issued\]"\}`/, "in a body sent");
  assert.equal(lineOf(body, 11), "11. GET https://docs.acme.example/docs answered 302, to `https://docs.acme.example/docs/?token=[a credential the product issued]`.", "in a location");
  const kept = [...record, ...request(`https://docs.acme.example/private/${TOKEN}`, false, { request: 13, error: "blocked_host", detail: "robots.txt asks general clients to stay off /private" })];
  const robots = renderRun(kept, payments, part({ result: { reached: "no", requests: [] }, findings: [], stops: [{ request: 13, finding: null, why: "robots" }] }));
  assert.ok(!robots.body.includes(TOKEN) && !robots.stuck.join(" ").includes(TOKEN), "in a path a stop or the stuck list names");
});

test("the findings come before the requests, each with the requests it rests on, and no stop section when the run got there", () => {
  const { body } = renderRun(record, payments, part());
  assert.equal(body.slice(0, body.indexOf("## Requests, in order")).trim(), frozen("run-report-v1.md").slice(0, frozen("run-report-v1.md").indexOf("## Requests, in order")).trim());
  assert.match(body, /^## Findings\n\n1\. \*\*The API Reference pages show their schemas only after JavaScript runs\.\*\* .* \*Request 1; the run had to go around this\.\*\n2\. .* \*Requests 1 and 5\.\*/);
  assert.ok(!body.includes("Where the run stopped"));
  assert.ok(renderRun(record, payments, part({ findings: [] })).body.startsWith("## Requests, in order"), "no findings, no section");
});

test("each stop says where, with the answer that came back, and why: one true sentence a kind, never 'answered' where nothing did", () => {
  const sentenceFor = (why: StopWhy, at: number, over: Record<string, unknown> = {}) => {
    const changed = record.map((s) => (s.type === "tool_result" && (s.output as { request?: number }).request === at && Object.keys(over).length ? { ...s, output: { ...(s.output as object), ...over } } : s));
    const body = renderRun(changed, payments, part({ result: { reached: "no", requests: [] }, findings: [], stops: [{ request: at, finding: null, why }] })).body;
    return body.slice(body.indexOf("The run stopped"), body.indexOf("\n\n## Requests"));
  };
  const at402 = "The run stopped at request 6, POST https://api.acme.example/v1/quote, which answered 402. ";
  const declined = (kind: string, more: Record<string, unknown> = {}) => ({ declined: { kind, amount: "0.05 USDC", chain: "Base", ...more } });
  assert.equal(sentenceFor("funds", 6), `${at402}The paying wallet held no funds on Base, so it did not pay.`);
  assert.equal(sentenceFor("funds", 6, declined("funds", { held: "0.02 USDC" })), `${at402}The paying wallet held less than the 0.05 USDC the 402 asked on Base, so it did not pay.`);
  assert.equal(sentenceFor("network", 6, declined("network")), `${at402}The 402 asked for payment only on networks this run does not pay on, so it did not pay.`);
  assert.equal(sentenceFor("token", 6, declined("token")), `${at402}The 402 asked for payment only in tokens this run does not pay in, so it did not pay.`);
  assert.equal(sentenceFor("scheme", 6, declined("scheme")), `${at402}The 402 offered only payment schemes this run does not use, so it did not pay.`);
  assert.equal(sentenceFor("terms", 6, declined("terms")), `${at402}The 402's terms could not be signed as given, so it did not pay.`);
  assert.equal(sentenceFor("call_cap", 6, declined("call_cap")), `${at402}The 402 asked 0.05 USDC, more than this run pays for one call, so it did not pay.`);
  assert.equal(sentenceFor("task_cap", 6, declined("task_cap")), `${at402}The 402 asked 0.05 USDC, more than this run had left to pay, so it did not pay.`);
  assert.equal(sentenceFor("day_cap", 6, declined("day_cap")), `${at402}The 402 asked 0.05 USDC, more than the run's wallet had left to pay that day, so it did not pay.`);
  assert.equal(sentenceFor("probe", 6, declined("probe")), `${at402}The run read the 402's terms without paying them.`);
  assert.equal(sentenceFor("payee", 6, declined("payee")), `${at402}The 402 named a payee this run does not pay, so it did not pay.`);
  assert.equal(sentenceFor("signer", 6, declined("signer")), `${at402}The 402 asked for terms this run was not set to pay, so it did not pay.`);
  assert.equal(sentenceFor("time", 12), "The run stopped at request 12, GET https://api.acme.example/v1/plain, which answered 400, an answer of 26 characters: `{\"error\":\"missing_symbol\"}`. The run's time ended here.");
  assert.equal(sentenceFor("robots", 3), "The run stopped at request 3, GET https://docs.acme.example/private: the site's robots.txt asks general clients to stay off /private, so the request was not sent.");
  assert.equal(sentenceFor("no_answer", 7), "The run stopped at request 7, GET https://api.acme.example/v1/slow: api.acme.example did not answer in time.");
  const stopped = renderRun(record, payments, stoppedPart()).body;
  assert.equal(stopped.match(/wallet/g)?.length, 1, "the wallet once, where the run stopped");
});

test("the stuck list is the product's stops and detours, robots and silence included, never the run's own, and empty for a run with neither", () => {
  assert.deepEqual(renderRun(record, payments, stoppedPart()).stuck, [
    "The API Reference pages show their schemas only after JavaScript runs.",
    "The site's robots.txt asks general clients to stay off /private, so the request was not sent.",
    "api.acme.example did not answer in time.",
  ]);
  assert.deepEqual(renderRun(record, payments, part({ findings: [envelope] })).stuck, [], "the control's case");
});

test("a finding left out is nowhere in the report's text", () => {
  const { body } = renderRun(record, payments, part({ findings: [envelope], withheld: [{ finding: js, why: "Request 1 does not show it.", passage: { request: 1, text: "Overview" } }] }));
  assert.ok(!body.includes("JavaScript"));
});

test("the desk's summary, when the agent's is left out, states neither the payment nor the stop again", () => {
  assert.equal(fallbackSummary(record, part()), "GET /v1/block answered 200.");
  assert.equal(fallbackSummary(record, part({ result: { reached: "partly", requests: [5] } })), "The run reached part of what it set out to do; where it stopped and why are below.");
  assert.equal(fallbackSummary(record, part({ result: { reached: "no", requests: [] } })), "The run did not reach a successful answer; where it stopped and why are below.");
});

test("the requests held only in part are named for the client's checks", () => {
  assert.deepEqual(heldInPart(record), [2, 10]);
});

test("a transcript from before requests were numbered renders by the same rule, its 402 by the terms it asked", () => {
  const old: Step[] = [
    { type: "tool_call", id: "a", name: "http_request", input: { url: "https://x.example/" } },
    { type: "tool_result", id: "a", name: "http_request", ok: true, output: { status: 200, contentType: "text/plain", body: "hello", truncated: false } },
    { type: "tool_call", id: "b", name: "http_request", input: { url: "https://x.example/pay" } },
    { type: "tool_result", id: "b", name: "http_request", ok: false, output: { error: "waiting_for_funds", detail: "Your wallet holds 0 USDC.", asked: [`0.01 USDC on Base to ${PAYEE} (scheme exact, network eip155:8453, asset ${USDC}, authorization valid up to 300 s)`], answer: { status: 402, body: "{}" } } },
  ];
  assert.equal(renderRun(old, [], part({ payments: [], findings: [], result: { reached: "no", requests: [] }, stops: [] })).body, ["## Requests, in order", "", "1. GET https://x.example/ answered 200, text/plain, 5 characters.", `2. GET https://x.example/pay answered 402, asking 0.01 USDC on Base to ${PAYEE} (scheme exact, network eip155:8453, asset ${USDC}, authorization valid up to 300 s). Not paid.`].join("\n"));
});

test("an excerpt is cut on code points and fenced past any backticks it holds", () => {
  const long = `${"é".repeat(299)}😀${"x".repeat(400)}`;
  const odd: Step[] = [
    ...request("https://x.example/a", true, { request: 1, status: 200, contentType: "text/plain", body: "use `x` and ``y`` here", truncated: false, paid: { amount: "0.001 USDC", chain: "Base", to: PAYEE, status: "settled", tx: TX, scheme: "exact" }, offers: [] }),
    ...request("https://x.example/b", true, { request: 2, status: 200, contentType: "text/plain", body: long, truncated: false, paid: { amount: "0.001 USDC", chain: "Base", to: PAYEE, status: "settled", tx: TX, scheme: "exact" }, offers: [] }),
  ];
  const { body } = renderRun(odd, [], part({ payments: [], findings: [], result: { reached: "yes", requests: [1] } }));
  assert.match(lineOf(body, 1), /: ```use `x` and ``y`` here```\.$/);
  assert.match(lineOf(body, 2), /: `é{299}😀…`\.$/u, "the 300th code point is the whole emoji, never half of it");
});

test("the rendering does not depend on the order the record's JSON keeps its keys in", () => {
  const sorted = JSON.parse(canonical(record)) as Step[];
  assert.equal(renderRun(sorted, payments, part()).body, renderRun(record, payments, part()).body);
});

test("a report's desk parts check against its record only as the version that wrote them renders them", () => {
  const p = part();
  const { body, stuck } = renderRun(record, payments, p);
  const deliverable = { body, stuck, payments, run: p };
  assert.deepEqual(checkRun(deliverable, record), []);
  assert.deepEqual(checkRun({ ...deliverable, body: body.replace("answered 200, the page", "answered 404, the page") }, record), ["Its body is not the one the desk renders from the record."]);
  assert.deepEqual(checkRun({ ...deliverable, stuck: [] }, record), ["Its stuck list is not the one its findings and stops give."]);
  const rerendered = (run: RunPart) => ({ ...deliverable, ...renderRun(record, payments, run), run });
  assert.ok(checkRun(rerendered({ ...p, payments: [{ ...p.payments[0]!, request: 6 }] }), record)!.includes("Payment 1 is not the one request 6's result records."));
  assert.ok(checkRun(rerendered({ ...p, payments: [] }), record)!.includes("Its payments are not each listed once against the record."));
  assert.ok(checkRun(rerendered({ ...p, payments: [{ ...p.payments[0]!, standing: { state: "settled", tx: TX, named: null, seller: null } }] }), record)!.includes("Payment 1 stands otherwise in the ledger than the report says."), "a report cannot call settled what the ledger has open");
  assert.ok(checkRun(rerendered({ ...p, payments: [{ ...p.payments[0]!, standing: { state: "used", tx: null, named: null, seller: null } }] }), record)!.includes("Payment 1 stands otherwise in the ledger than the report says."), "nor collected what the ledger has only signed");
  const usedPayments = [{ ...payments[0]!, status: "used" }];
  const used = { ...p, payments: [{ ...p.payments[0]!, standing: { state: "used" as const, tx: null, named: NAMED, seller: null } }] };
  assert.deepEqual(checkRun({ ...renderRun(record, usedPayments, used), payments: usedPayments, run: used }, record), [], "a payment the ledger records as used is collected");
  assert.ok(checkRun(rerendered({ ...p, findings: [{ ...envelope, requests: [40] }] }), record)!.includes("It cites request 40, which the record does not have."));
  assert.equal(checkRun({ ...deliverable, run: { ...p, format: "shipped-agents/run-report/v9" } }, record), null, "a version it does not have is one it cannot re-render, not one that differs");
});

/** A run report built the way the desk builds one, with `body` as given: the desk's own rendering, or another. */
function madeReport(edit: (body: string) => string = (b) => b, run: RunPart = part()) {
  const tx = transcript(join(dir, `${crypto.randomUUID()}.jsonl`));
  for (const step of record) tx.add(step);
  const { body, stuck } = renderRun(tx.lines(), payments, { ...run, format: RUN_REPORT_FORMAT });
  const task = { id: "6f1c0b8e-3333-4333-8333-333333333333", product: "run" as const, agentId: "12", client: "0x00000000000000000000000000000000000000C1", jobId: null, engagementId: "5" };
  const deliverable = { format: "shipped-agents/deliverable/v1", heading: "Commissioned run", taskId: task.id, product: task.product, agentId: task.agentId, agentWallet: "0x00000000000000000000000000000000000000a1", client: task.client, engagementId: task.engagementId, jobId: task.jobId, termsHash: `0x${"aa".repeat(32)}`, summary: "The paid call worked.", body: edit(body), stuck, payments: payments.map((p) => ({ ...p, mark: "commissioned", product: null, via: null, purpose: "Block height" })), transcriptHead: tx.head(), ledgerHead: zeroHash, deliveredAt: 1_800_000_000, run };
  const deliverableHash = keccak256(stringToBytes(canonical(deliverable)));
  tx.add({ type: "deliver", deliverable: deliverableHash });
  const reportData = keccak256(stringToBytes(canonical({ deliverableHash, transcriptHead: tx.head() })));
  const report = canonical({ format: "shipped-agents/report/v1", deliverable, deliverableHash, transcript: tx.lines(), attestation: { type: "dev", quote: null, attestation: null, reportData } });
  return { report, envelope: envelopeOf(report), task };
}

test("the client re-renders a run report's desk parts: a desk that wrote a request list its record does not hold fails that check alone", () => {
  const failed = (checks: { name: string; ok: boolean }[]) => checks.filter((c) => !c.ok).map((c) => c.name);
  const honest = madeReport();
  const ok = offlineChecks(honest.report, honest.envelope, { task: honest.task });
  assert.deepEqual(failed(ok.checks), []);
  assert.equal(ok.checks.find((c) => c.name === "run")?.detail, "The request list, the payments and where the run stopped, which the desk wrote, are the ones the work log records.");

  const lying = madeReport((b) => b.replace("answered 200, the page", "answered 404, the page"));
  const caught = offlineChecks(lying.report, lying.envelope, { task: lying.task });
  assert.deepEqual(failed(caught.checks), ["run"], "hashed, chained and attested as it was written, and still not the record's");
  assert.match(caught.checks.find((c) => c.name === "run")!.detail, /^The desk's parts of the report \(its request list, payments and stops\) differ from what its work log records/);

  const later = madeReport(undefined, part({ format: "shipped-agents/run-report/v9" }));
  const unknown = offlineChecks(later.report, later.envelope, { task: later.task });
  assert.deepEqual([failed(unknown.checks), unknown.checks.some((c) => c.name === "run")], [[], false]);
  assert.deepEqual(unknown.notChecked, [{ name: "run", detail: "This report's request list was written by a renderer version this client cannot re-render (shipped-agents/run-report/v9)." }]);
});
