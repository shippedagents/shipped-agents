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
import { exchangesOf } from "../src/exchanges.ts";
import { agentWords, checkRun, fallbackSummary, heldInPart, renderRun, RUN_REPORT_FORMAT, RUN_REPORT_V1, type RunPart } from "../src/runreport.ts";
import { exchangesOf as exchangesOfV1 } from "../src/runreport/v1/exchanges.ts";
import { transcript } from "../src/transcript.ts";
import { parse } from "../src/markdown.ts";
import { envelope, formsPart, formsPayments, formsRecord, js, NAMED, offer, OTHER, PAYEE, part, payments, record, request, stoppedPart, stopsPart, stopsPayments, stopsRecord, TOKEN, TX, USDC } from "./runreport.fixture.ts";

const dir = mkdtempSync(join(tmpdir(), "sa-runreport-"));
after(() => rmSync(dir, { recursive: true, force: true }));

const frozen = (name: string) => readFileSync(new URL(`./fixtures/${name}`, import.meta.url), "utf8").trimEnd();
const written = (r: { body: string; stuck: string[] }) => `${r.body}\n\n<!-- stuck -->\n${r.stuck.map((s) => `- ${s}`).join("\n")}`.trimEnd();
const FIXTURES = {
  "run-report-v1.md": () => renderRun(record, payments, part()),
  "run-report-v1-stopped.md": () => renderRun(record, payments, stoppedPart()),
  "run-report-v1-forms.md": () => renderRun(formsRecord, formsPayments, formsPart()),
  "run-report-v1-stops.md": () => renderRun(stopsRecord, stopsPayments, stopsPart()),
};
/** A request's entry in the list: its line, and the lines under it. */
const entryOf = (body: string, n: number) => {
  const lines = body.slice(body.indexOf("## Requests, in order")).split("\n");
  const at = lines.findIndex((l) => l.startsWith(`${n}. `));
  const end = lines.findIndex((l, i) => i > at && !l.startsWith(" "));
  return lines.slice(at, end === -1 ? undefined : end).join("\n");
};
const stopOf = (body: string, n: number) => body.split("\n").find((l) => l.startsWith(`Request ${n},`) || l.startsWith(`Request ${n}:`))!;

const V2 = { format: RUN_REPORT_FORMAT };
const FIXTURES_V2 = {
  "run-report-v2.md": () => renderRun(record, payments, { ...part(), ...V2 }),
  "run-report-v2-stopped.md": () => renderRun(record, payments, { ...stoppedPart(), ...V2 }),
  "run-report-v2-forms.md": () => renderRun(formsRecord, formsPayments, { ...formsPart(), ...V2 }),
  "run-report-v2-stops.md": () => renderRun(stopsRecord, stopsPayments, { ...stopsPart(), ...V2 }),
};

test("version 2 writes, byte for byte, what it wrote when it was frozen, and is the version a desk writes now", () => {
  for (const [name, render] of Object.entries(FIXTURES_V2)) assert.equal(written(render()), frozen(name), name);
  assert.equal(RUN_REPORT_FORMAT, "shipped-agents/run-report/v2");
});

test("version 2 says why a 402 went unpaid once, as the run's own fact naming the offer it tried; an offer of zero it does not take, plainly; and the other offers by name", () => {
  const zero = offer({ amount: "0 USDC", units: "0" });
  const trial = [...request("https://api.acme.example/v1/try", false, { request: 1, error: "waiting_for_funds", detail: "", asked: ["0 USDC on Base", "0.01 USDC on Base"], offers: [zero, offer({ amount: "0.01 USDC", units: "10000" }), offer({ amount: "0.01 USDC", units: "10000", network: "eip155:137", chain: "Polygon" })], declined: { kind: "funds", amount: "0.01 USDC", chain: "Base", held: "0 USDC" }, answer: { status: 402, contentType: "application/json", body: "{}", truncated: false } })];
  const stopped = { ...part({ result: { reached: "no", requests: [] }, findings: [], stops: [{ request: 1, finding: null, why: "funds" }] }), ...V2 };
  const at = stopOf(renderRun(trial, [], stopped).body, 1);
  assert.match(at, /answered 402, asking 0\.01 USDC on Base to 0x[0-9a-fA-F]{40} by the exact scheme\. The 402 also offered, by the same scheme, 0\.01 USDC on Polygon, and a call at no charge \(0 USDC on Base\), which this run did not take\. This run did not pay 0\.01 USDC on Base: its wallet held nothing there\.$/, "the offer it tried first, the others by name, a call at no charge said as one, then the reason once");
  assert.doesNotMatch(at, /other offers?\b|of token|\bdesk\b/, "never counted, never raw units, never the desk");
  const summarized = renderRun(trial, [], { ...stopped, check: { ...stopped.check, summary: "desk" } }).body;
  assert.doesNotMatch(summarized, /This run did not pay/, "when the desk writes the summary, the reason is said there, once");
  assert.equal(fallbackSummary(trial, stopped), "The run reached the paid call and did not pay it: `GET /v1/try` answered 402 asking 0.01 USDC on Base, with two other x402 offers, and the run's wallet held no funds on Base.", "two other ways: the two the stop section names, the call at no charge among them");
});

test("version 2 names each other offer as a person would: a known token's amount on the network's plain name, the same amount once across networks, another token by the name its 402 gives, and another scheme as a scheme", () => {
  const SOLANA = "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp";
  const ALGORAND = "algorand:wGHE2Pwdvd7S12BL5FaOP20EGYesN73k";
  const EURC = "0x60a3e35cc302bfa44cb288bc5a4f316fdb1adb42";
  const RLUSD = "524C555344000000000000000000000000000000";
  const offers = [
    offer({ amount: "0.018 USDC", units: "18000" }),
    offer({ amount: "0.018 USDC", units: "18000", scheme: "upto" }),
    offer({ amount: null, units: "18000", asset: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v", network: SOLANA, chain: null }),
    offer({ amount: null, units: "18000", asset: "31566704", network: ALGORAND, chain: null }),
    offer({ amount: null, units: "18000", asset: "0x1111111111111111111111111111111111111111", network: "eip155:137", chain: null }),
    offer({ amount: null, units: "5", asset: "rToken", network: "chain:unknown", chain: null }),
    offer({ amount: null, units: "17000", asset: EURC }),
    offer({ amount: null, units: "0.02", asset: RLUSD, network: "xrpl:0", chain: null, payTo: "rPayee" }),
    offer({ amount: null, units: "17000", asset: "0x2222222222222222222222222222222222222222", network: "eip155:10", chain: null }),
  ];
  // The 402's own body names the tokens it offers; a name that could not be printed as one is not taken.
  const body = JSON.stringify({ x402Version: 2, accepts: [{ asset: EURC, payTo: PAYEE, extra: { name: "EURC", version: "2" } }, { asset: "0x2222222222222222222222222222222222222222", payTo: PAYEE, extra: { name: "<b>Coin</b>" } }] });
  const lines = [...request("https://api.acme.example/v1/speech", false, { request: 1, error: "waiting_for_funds", detail: "", asked: ["0.018 USDC on Base"], offers, declined: { kind: "funds", amount: "0.018 USDC", chain: "Base", held: "0 USDC" }, answer: { status: 402, contentType: "application/json", body, truncated: false } })];
  const stopped = { ...part({ result: { reached: "no", requests: [] }, findings: [], stops: [{ request: 1, finding: null, why: "funds" }] }), ...V2 };
  assert.equal(
    stopOf(renderRun(lines, [], stopped).body, 1),
    `Request 1, GET \`https://api.acme.example/v1/speech\`, answered 402, asking 0.018 USDC on Base to ${PAYEE} by the exact scheme, or, by the upto scheme, up to 0.018 USDC on Base. The 402 also offered, by the same scheme, 0.018 USDC on Solana and on Algorand, one on Base in EURC, one on the XRP Ledger in RLUSD, and one each on Polygon, on \`chain:unknown\` and on OP Mainnet in other tokens. This run did not pay 0.018 USDC on Base: its wallet held nothing there.`,
  );
  assert.equal(fallbackSummary(lines, stopped), "The run reached the paid call and did not pay it: `GET /v1/speech` answered 402 asking 0.018 USDC on Base, with eight other x402 offers, and the run's wallet held no funds on Base.", "counted as the stop section names them: the upto scheme, Solana, Algorand, EURC, RLUSD and three in other tokens");
});

test("version 2 writes no line of the run's own on a finding, lists a detour the record shows among the stuck, and says an answer held in part by its status and type alone", () => {
  const went = (requests: number[]) => renderRun(record, payments, { ...part({ findings: [{ title: "The old route fails", text: "The block route answered once the session was made.", requests, support: [], detour: true, guess: false }] }), ...V2 });
  assert.match(went([3, 5]).body, /\*Requests 3 and 5\.\*/);
  assert.doesNotMatch(went([3, 5]).body, /go around/);
  assert.ok(went([3, 5]).stuck.includes("The old route fails."), "a cited request failed, and a later one it cites answered");
  assert.ok(!went([1, 5]).stuck.includes("The old route fails."), "no cited request failed: not among the stuck");
  assert.match(entryOf(went([1, 5]).body, 2), /answered 200, application\/json\.$/);
  assert.doesNotMatch(went([1, 5]).body, /characters long|first part|in part/);
});

test("a reader re-renders a report by the version it names: one written by version 1 still checks", () => {
  const v1 = renderRun(record, payments, part());
  assert.deepEqual(checkRun({ ...v1, payments, run: part() }, record), []);
  assert.notEqual(v1.body, renderRun(record, payments, { ...part(), ...V2 }).body, "the two versions write differently");
});

test("version 1 writes, byte for byte, what it wrote when it was frozen: a change to its output is a new version", () => {
  for (const [name, render] of Object.entries(FIXTURES)) assert.equal(written(render()), frozen(name), name);
  assert.throws(() => renderRun(record, payments, part({ format: "shipped-agents/run-report/v9" })), /No renderer/);
});

test("the frozen reports hold every sentence form version 1 writes", () => {
  const all = Object.keys(FIXTURES).map(frozen).join("\n");
  const forms: [string, RegExp][] = [
    ["a page by its title", /answered 200, the page “[^”]+”\./],
    ["a page with none", /answered 200, an HTML page\./],
    ["a page held in part", /the page “Guide”, more than 300,000 characters long\./],
    ["an answer held in part", /application\/json, 1,370,000 characters long\./],
    ["an answer by its type", /answered 201, application\/json\./],
    ["an answer with no type", /answered 400\.$/m],
    ["the same answer", /the same answer as request 3\./],
    ["a file", /answered 200, image\/png\./],
    ["a file held in part", /at least 2,000,000 bytes of image\/png\./],
    ["a redirect", /answered 301, to `https:\/\/docs\.acme\.example\/new`\./],
    ["no body", /answered 204, with no body\./],
    ["a card's request", /with an `x-cvc` header answered 200, not quoted: the request carried card details\./],
    ["a masked header by its name, and one shown", /with an `Authorization` header, an `X-Session` header and the header `X-Symbol: ETH`\./],
    ["a body sent", /with the body `\{"symbol":"ETH","session":"\[masked\]"\}`/],
    ["robots, in the list", /was not sent: the site's robots\.txt asks general clients to stay off `\/private`\./],
    ...["the product did not answer in time", "the connection failed", "the host name did not resolve", "the answer could not be read", "the connection failed after the payment was signed"].map((why): [string, RegExp] => [why, new RegExp(`got no answer: ${why}\\.`)]),
    ["an unpaid 402 and its other offers", /answered 402, asking .+, and 2 other offers\. Not paid\./],
    ["an unpaid 402 by what it asked", /answered 402, asking 0\.05 USDC on Base\. Not paid\./],
    ["the 402 a payment answered", /^ {3,4}- Answered 402, asking /m],
    ["settled", /- Paid 0\.01 USDC to 0x\w+ by the exact scheme, settled on Base in transaction 0x\w+\./],
    ["collected, none identified", /- Paid 1 USDC on Base to 0x\w+; the chain shows the payment collected, and the transaction that collected it was not identified\./],
    ["collected, the seller's word", /- Paid 0\.01 USDC to 0x\w+ by the exact scheme; Base shows the payment collected; the seller named transaction 0x\w+; the transaction that collected it was not identified\./],
    ["signed, not seen collected, the seller's word", /- Signed a payment of 0\.01 USDC to 0x\w+ by the exact scheme, which Base had not shown collected when the report was made\. The seller named transaction 0x\w+\. The seller's answer reported “Facilitator settle failed \(402\)”\./],
    ["signed, not seen collected", /- Signed a payment of 0\.01 USDC to 0x\w+ by the exact scheme, which Base had not shown collected when the report was made\.$/m],
    ["seen collected, not final", /- Signed a payment of 0\.01 USDC to 0x\w+ by the exact scheme; Base showed it collected when the report was made, but not yet final\. The seller named transaction 0x\w+\./],
    ["expired", /- Signed a payment of 0\.01 USDC to 0x\w+ by the exact scheme, which was never collected: the authorization expired unused, so no money moved\./],
    ["not sent", /- Not paid\./],
    ["the answer a payment bought", /- Then answered 200, application\/json: `\{"rows":3\}`\./],
    ["a stop, in the list", /^\d+\. GET `[^`]+`: see “Where the run stopped”\.$/m],
    ["a paid stop, in the list", /- Then: see “Where the run stopped”\./],
    ["settled, outside the requests", /- Paid 1 USDC on Base to 0x\w+, settled in transaction 0x\w+\./],
    ["signed, outside the requests", /- Signed a payment of 1 USDC on Base to 0x\w+, which the chain had not shown collected when the report was made\./],
    ["seen, outside the requests", /- Signed a payment of 1 USDC on Base to 0x\w+; the chain showed it collected when the report was made, but not yet final\./],
    ["expired, outside the requests", /- Signed a payment of 1 USDC on Base to 0x\w+, which was never collected/],
    ["a transfer", /- Paid 2 USDC on Base to 0x\w+ in transaction 0x\w+\./],
    ["a transfer not yet in a block", /- Sent a transfer of 2 USDC on Base to 0x\w+ in transaction 0x\w+, not yet in a block when the report was made\./],
    ["a transfer that failed", /- A transfer of 2 USDC on Base to 0x\w+ did not go through, so no money moved\./],
    ["no funds", /The paying wallet held no funds on Base, so this run did not pay\./],
    ["less than the amount", /The paying wallet held less than the 0\.5 USDC the 402 asked on Base, so this run did not pay\./],
    ["less, no amount", /The paying wallet held less than the 402 asked, so this run did not pay\./],
    ["a call's cap", /The 402 asked 0\.5 USDC, more than this run pays for one call, so this run did not pay\./],
    ["a call's cap, no amount", /The 402 asked more than this run pays for one call, so this run did not pay\./],
    ["the task's cap", /The 402 asked 0\.5 USDC, more than this run had left to pay, so this run did not pay\./],
    ["the task's cap, no amount", /The 402 asked more than this run had left to pay, so this run did not pay\./],
    ["the day's cap", /The 402 asked 0\.5 USDC, more than this run could still pay that day, so this run did not pay\./],
    ["the day's cap, no amount", /The 402 asked more than this run could still pay that day, so this run did not pay\./],
    ["networks", /This run pays on none of the networks the 402 offered, so it did not pay\./],
    ["tokens", /This run pays in none of the tokens the 402 offered, so it did not pay\./],
    ["schemes", /This run uses none of the payment schemes the 402 offered, so it did not pay\./],
    ["terms", /This run could not sign the 402's terms as given, so it did not pay\./],
    ["a probe", /This run read the 402's terms without paying them\./],
    ["a payee", /The 402 named a payee this run does not pay, so this run did not pay\./],
    ["the signer", /This run was not set to pay the terms the 402 asked, so it did not pay\./],
    ["a stop on a 402", /^Request 1, GET `https:\/\/api\.acme\.example\/1`, answered 402, asking /m],
    ["time", /^Request 17, GET `[^`]+`, answered 200, application\/json: `\{"rows":\[\]\}`\. Time for this run ran out here\.$/m],
    ["robots, at the stop", /^Request 18, GET `[^`]+`, was not sent: the site's robots\.txt asks general clients to stay off `\/private`\.$/m],
    ["no answer, at the stop", /^Request 19, GET `[^`]+`, got no answer: the host name did not resolve\.$/m],
    ["a finding, at the stop", /^Request 20, GET `[^`]+`, answered 400, application\/json: `\{"error":"missing_symbol"\}`\. \*\*/m],
    ["a finding said once", /^Request 22, GET `[^`]+`, answered 404, application\/json: `\{"error":"not_found"\}`\. The same finding as at request 20 explains it\.$/m],
    ["a stop the record lacks", /^Request 99: the record holds no such request\.$/m],
    ["robots, stuck", /^- The site's robots\.txt closes `\/private` to general clients\.$/m],
    ["no answer, stuck", /^- gone\.acme\.example did not resolve\.$/m],
    ["a finding, stuck", /^- The API Reference pages show their schemas only after JavaScript runs\.$/m],
  ];
  for (const [form, pattern] of forms) assert.match(all, pattern, form);
});

test("version 1 reads the record only through its own frozen copies of the helpers it needs", () => {
  const source = readFileSync(new URL("../src/runreport/v1/render.ts", import.meta.url), "utf8");
  const imports = [...source.matchAll(/^import (type )?.* from "([^"]+)";$/gm)].filter((m) => !m[1]).map((m) => m[2]);
  assert.deepEqual(imports, ["./exchanges.ts", "./shown.ts"]);
  for (const file of ["render.ts", "exchanges.ts", "shown.ts"]) {
    const text = readFileSync(new URL(`../src/runreport/v1/${file}`, import.meta.url), "utf8");
    assert.doesNotMatch(text, /[^\x00-\x7f]/, `${file} is plain ASCII, its controls and quotes written as escapes`);
  }
  assert.deepEqual(exchangesOfV1(record), exchangesOf(record), "the copy reads today's record as the shared reader does");
});

test("every request that reached the product is listed once, in order; answers say their length only when the record holds part of them", () => {
  const { body } = renderRun(record, payments, part());
  assert.ok(!body.includes("elsewhere.example"), "a request refused before it left is the run's own, not the product's");
  assert.equal(entryOf(body, 4), "4. POST `https://api.acme.example/v1/sessions` answered 201, application/json.");
  assert.equal(entryOf(body, 12), "12. GET `https://api.acme.example/v1/plain` answered 400.");
  assert.doesNotMatch(body.replace(/1,370,000 characters long/, ""), /\d characters/, "no counts on answers held whole");
  for (const n of [1, 2, 3, 4, 6, 7, 8, 9, 10, 11, 12]) assert.ok(!entryOf(body, n).includes(": `{"), `request ${n} has no excerpt`);
});

test("two answers are the same only when their status, type and whole text are, never when the record holds part of them", () => {
  const { body } = renderRun(formsRecord, formsPayments, formsPart());
  assert.match(entryOf(body, 5), /the same answer as request 3\.$/);
  assert.match(entryOf(body, 6), /answered 201, application\/json\.$/, "the same text with another status");
  assert.match(entryOf(body, 8), /400,000 characters long\.$/, "the same first 100,000 characters, and a longer answer");
});

test("a paid request reads in short lines: what the 402 asked and how many other offers, the payment, then the answer", () => {
  const { body } = renderRun(record, payments, part());
  assert.equal(entryOf(body, 5), [
    "5. GET `https://api.acme.example/v1/block?session_id=[masked]` with an `Authorization` header, an `X-Session` header and the header `X-Symbol: ETH`.",
    "   - Answered 402, asking 0.001 USDC on Base by the exact or batch-settlement scheme, and 2 other offers.",
    `   - Signed a payment of 0.001 USDC to ${PAYEE} by the exact scheme, which Base had not shown collected when the report was made. The seller named transaction ${NAMED}.`,
    '   - Then answered 200, application/json: `{"data":{"result":"0x195c714"},"session":"[masked]"}`.',
  ].join("\n"));
  assert.ok(!body.includes("; or"));
  assert.equal(body.split(PAYEE).length - 1, 1, "the payee once, where the payment is");
  assert.doesNotMatch(body, /wallet|balance|not settled|never used|not yet confirmed/i);
});

test("only the headers worth knowing are listed: the ones any client sends are left out", () => {
  const steps: Step[] = [...request("https://api.acme.example/a", true, { request: 1, status: 200, contentType: "text/plain", body: "ok", truncated: false, sent: { headers: { "content-type": "application/json", accept: "*/*", "user-agent": "x", "content-length": "2", host: "api.acme.example", "x-symbol": "ETH" } } })];
  assert.equal(entryOf(renderRun(steps, [], part({ payments: [], findings: [] })).body, 1), "1. GET `https://api.acme.example/a` with the header `x-symbol: ETH` answered 200, text/plain.");
});

test("the verb follows the money: paid once it is final, signed while it was not, none where it never could, and nothing for a payment never sent", () => {
  const { body } = renderRun(formsRecord, formsPayments, formsPart());
  const paymentLine = (n: number) => entryOf(body, n).split("\n")[2]!;
  assert.match(paymentLine(22), /^ {4}- Paid /);
  assert.match(paymentLine(23), /^ {4}- Paid [^\n]*; Base shows the payment collected; the seller named transaction 0x\w+; the transaction that collected it was not identified\.$/, "only what is known: a failed read is not a fact about the chain");
  assert.match(paymentLine(25), /^ {4}- Signed a payment of .*, which Base had not shown collected when the report was made\.$/);
  assert.match(paymentLine(29), /^ {4}- Signed a payment of .*; Base showed it collected when the report was made, but not yet final\./, "seen at the latest block: collected, and not yet final");
  assert.match(paymentLine(26), /^ {4}- Signed a payment of .*, so no money moved\.$/);
  assert.equal(paymentLine(27), "    - Not paid.");
  const outside = body.slice(body.indexOf("## Payments outside these requests")).split("\n").filter((l) => l.startsWith("- "));
  assert.equal(outside.length, 8, "the payment never sent is left out");
  for (const l of outside) assert.equal(l.match(/\bBase\b/g)?.length, 1, `the chain once: ${l}`);
  assert.deepEqual(outside.slice(5), [
    `- Paid 2 USDC on Base to ${OTHER} in transaction ${TX}.`,
    `- Sent a transfer of 2 USDC on Base to ${OTHER} in transaction ${NAMED}, not yet in a block when the report was made.`,
    `- A transfer of 2 USDC on Base to ${OTHER} did not go through, so no money moved.`,
  ], "a transfer is said as one, from the ledger's kind");
  assert.doesNotMatch(body, /Paid [^\n]*(expired|not sent|not yet|had not shown|but not yet final)/);
});

test("the product's own terms and a seller's words are quoted as written, and nothing of an answer to a request that carried card details is", () => {
  const card = "{{card:card_00000000000000aa:cvv}}";
  const steps: Step[] = [
    ...request("https://api.merchant.example/v1/charges", true, { status: 200, contentType: "application/json", body: '{"cvc":"737","exp":"12/27","zip":"91723"}', truncated: false, sent: { headers: { "x-cvv": card } } }, { method: "POST", headers: { "x-cvv": card }, body: '{"zip":"{{card:card_00000000000000aa:billing_zip}}"}' }),
    ...request("https://api.acme.example/v1/odd", true, { status: 402, contentType: null, body: null, truncated: false, paid: null, offers: [offer({ amount: null, units: "1e9 *bold*", asset: "<img>", network: "eip155:1\u202e", chain: null, scheme: "exact" })], asked: ["odd"] }),
  ];
  const { body } = renderRun(steps, [], part({ payments: [], stops: [], findings: [], result: { reached: "yes", requests: [1] } }));
  assert.equal(entryOf(body, 1), "1. POST `https://api.merchant.example/v1/charges` with an `x-cvv` header and the body `{\"zip\":\"[masked]\"}` answered 200, not quoted: the request carried card details.");
  for (const value of ["737", "12/27", "91723"]) assert.ok(!body.includes(value), value);
  assert.match(entryOf(body, 2), /asking 1e9 \\\*bold\\\* of token \\<img\\>, in its smallest unit, on eip155:1\\\\u\\\{202E\\\} to 0x\w{40} by the exact scheme\. Not paid\./);
});

test("text from the product, a seller or the record is shown as written wherever the report quotes it: no image, link, heading, table, fence, markup or direction control", () => {
  const evil = "![i](https://t.example/p.png) [l](https://t.example) \n# h\n| a | b |\n```\n<b>x</b> ‮evil⁦ &#x202E; &amp;";
  const paidEvil = { amount: evil, chain: evil, to: PAYEE, status: "sent", tx: evil, scheme: evil, asset: USDC, units: "1", reason: evil };
  const steps: Step[] = [
    ...request(`https://api.acme.example/${evil}`, true, { request: 1, status: 302, contentType: evil, location: `https://t.example/${evil}`, body: "", truncated: false }, { headers: { "x-note": evil }, body: evil, method: "POST" }),
    ...request("https://docs.acme.example/page", true, { request: 2, status: 200, contentType: "text/html", body: `<html><title>${evil} &#x202E;x</title></html>`, truncated: false }),
    ...request("https://api.acme.example/stop", true, { request: 3, status: 400, contentType: evil, body: evil, truncated: false }),
    ...request(`https://docs.acme.example/private/${evil}`, false, { request: 4, error: "blocked_host", detail: "robots.txt" }),
    ...request(evil, false, { request: 5, error: "timeout", detail: "" }),
    ...request("https://api.acme.example/pay", true, { request: 6, status: 200, contentType: evil, body: evil, truncated: false, paid: paidEvil, offers: [offer({ amount: evil, units: evil, asset: evil, network: evil, chain: evil, payTo: evil, scheme: evil })], asked: [evil] }),
    ...request("https://api.acme.example/quote", true, { request: 7, status: 402, contentType: null, body: null, truncated: false, paid: null, asked: [evil, evil] }),
    ...request("https://api.acme.example/cap", true, { request: 8, status: 402, contentType: null, body: null, truncated: false, paid: null, offers: [offer({ network: evil, chain: null })], declined: { kind: "call_cap", amount: evil, chain: evil } }),
  ];
  const run = part({
    result: { reached: "no", requests: [] },
    findings: [],
    stops: [{ request: 3, finding: null, why: "time" }, { request: 4, finding: null, why: "robots" }, { request: 5, finding: null, why: "no_answer" }, { request: 8, finding: null, why: "call_cap" }],
    payments: [{ payment: 0, request: 6, amount: evil, chain: evil, kind: "x402", standing: { state: "signed", tx: null, named: evil, seller: evil } }, { payment: 1, request: null, amount: evil, chain: evil, kind: "x402", standing: { state: "settled", tx: evil, named: null, seller: evil } }],
  });
  const { body, stuck } = renderRun(steps, [{ amount: "1", asset: USDC, chainId: 8453, to: PAYEE, tx: null, status: "sent" }, { amount: "1", asset: USDC, chainId: 8453, to: evil, tx: null, status: "settled" }], run);
  const blocks = parse([body, ...stuck].join("\n\n"));
  const seen: string[] = [];
  const walk = (nodes: unknown[]) => {
    for (const n of nodes as { type: string; level?: number; children?: unknown[]; items?: unknown[][]; text?: string }[]) {
      seen.push(n.type === "heading" ? `heading ${n.level}` : n.type);
      if (n.type === "text" || n.type === "code") assert.doesNotMatch(n.text!, /[‪-‮⁦-⁩]/, "no direction control");
      if (n.children) walk(n.children);
      if (n.items) for (const item of n.items) walk(item);
    }
  };
  walk(blocks);
  assert.deepEqual([...new Set(seen)].filter((t) => !["paragraph", "text", "code", "list", "strong", "em", "heading 2"].includes(t)), [], "nothing but the report's own structure");
  assert.equal(blocks.filter((b) => b.type === "heading").length, 3, "where it stopped, the requests, the payments outside them");
  assert.ok(!/[‪-‮⁦-⁩]/.test(body + stuck.join("")));
});

/** A record whose answers and requests carry `values` as the steps give them, rendered with a stop at its last request. */
function rendered(steps: Step[], findings: RunPart["findings"] = []) {
  const last = Math.max(...steps.flatMap((s) => (s.type === "tool_result" ? [(s.output as { request?: number }).request ?? 0] : [])));
  return renderRun(steps, [], part({ payments: [], findings, result: { reached: "no", requests: [] }, stops: [{ request: last, finding: null, why: "time" }] }));
}
const answer = (n: number, body: string, contentType = "application/json") => ({ request: n, status: 200, contentType, body, truncated: false });

test("a credential is masked, whole and wherever it appears, when it came under a credential's name: (i)", () => {
  const issued = { sessionToken: "tok_abcdefgh12345", idToken: "idt_9876543210zz", clientSecret: "cs_live_44556677", api_key: "ak_1234567890abc", passwd: "hunter2hunter2" };
  const steps: Step[] = [
    ...request("https://api.acme.example/login", true, answer(1, JSON.stringify(issued))),
    ...request(`https://api.acme.example/v1/${issued.idToken}?st=${issued.sessionToken}`, true, { request: 2, status: 302, contentType: null, location: `https://api.acme.example/next?k=${issued.api_key}`, body: "", truncated: false }, { headers: { "x-id": issued.idToken }, body: `{"b":"${issued.clientSecret}"}`, method: "POST" }),
    ...request("https://api.acme.example/v1/echo", true, answer(3, `bad ${issued.passwd}; not "xtok_abcdefgh12345x" nor tok_abcdefgh12345.more`, "text/plain")),
  ];
  const { body } = rendered(steps, [{ ...envelope, text: `The login gave ${issued.sessionToken} and the docs never say so.` }]);
  for (const [name, value] of Object.entries(issued)) assert.ok(!new RegExp(`(^|[^A-Za-z0-9_-])${value}([^A-Za-z0-9_.-]|$)`).test(body), name);
  assert.match(entryOf(body, 2), /^2\. POST `https:\/\/api\.acme\.example\/v1\/\[masked\]\?st=\[masked\]` with an `x-id` header and the body `\{"b":"\[masked\]"\}` answered 302, to `https:\/\/api\.acme\.example\/next\?k=\[masked\]`\.$/, "in a path, a query, a header whose whole value it is, a body and a location");
  assert.match(body, /bad \[masked\];/, "in an excerpt");
  assert.match(body, /"xtok_abcdefgh12345x" nor tok_abcdefgh12345\.more/, "never part of a longer token");
  assert.match(body, /The login gave \\\[masked\\\] and the docs never say so\./, "the agent's own words too, its brackets shown as text");
});

test("a value of a secret's shape is masked wherever it appears: (ii)", () => {
  const jwt = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.c2lnbmF0dXJlLXZhbHVl";
  const shapes = ["sk_live_abcdefgh1234", "sk-proj-abcdefgh1234", "rk_test_abcdefgh1234", "whsec_abcdefgh1234", "ghp_abcdefgh12345678", "gho_abcdefgh12345678", "github_pat_11ABCDEFG_abcdefgh", "xoxb-1234-5678-abcdefgh", "AKIAABCDEFGHIJKLMNOP", jwt];
  const pem = "-----BEGIN PRIVATE KEY-----\nMIIBVQIBADANBg\n-----END PRIVATE KEY-----";
  const steps: Step[] = [
    ...shapes.map((v, i) => request(`https://api.acme.example/v1/${v}/x`, true, answer(i + 1, "{}"))).flat(),
    ...request("https://api.acme.example/v1/note", true, answer(shapes.length + 1, `${pem} then`, "text/plain"), { headers: { "x-note": "Bearer opaque.token-value_1", "x-other": "Basic dXNlcjpwYXNz" } }),
  ];
  const { body } = rendered(steps);
  for (const v of [...shapes, "MIIBVQIBADANBg", "opaque.token-value_1", "dXNlcjpwYXNz"]) assert.ok(!body.includes(v), v);
  for (let n = 1; n <= shapes.length; n += 1) assert.match(entryOf(body, n), /\/v1\/\[masked\]\/x`/, shapes[n - 1]);
  assert.match(body, /the header `x-note: Bearer \[masked\]`/);
  assert.match(body, /`\[masked\] then`/, "a PEM block whole");
});

test("a value the run sent in a credential's place is masked wherever else it appears, earlier answers and paths included: (iii)", () => {
  const steps: Step[] = [
    ...request("https://api.acme.example/me", true, answer(1, '{"handle":"opaque-handle-0042"}')),
    ...request("https://api.acme.example/orders/opaque-handle-0042", true, answer(2, "{}")),
    ...request("https://api.acme.example/v1/data?q=1", true, answer(3, "{}"), { headers: { authorization: "Token opaque-handle-0042", cookie: "sid=cookie-value-778899; theme=dark" } }),
    ...request("https://api.acme.example/v1/next?ref=cookie-value-778899", true, answer(4, "{}")),
  ];
  const { body } = rendered(steps);
  assert.ok(!body.includes("opaque-handle-0042") && !body.includes("cookie-value-778899"));
  assert.match(entryOf(body, 2), /^2\. GET `https:\/\/api\.acme\.example\/orders\/\[masked\]` answered 200/, "the path of an earlier request");
  assert.match(entryOf(body, 3), /with an `authorization` header and a `cookie` header/);
});

test("a value a page gives after a credential's word is masked: (iv)", () => {
  const page = "<html><body><p>Your key: <code>live9XY7k2pQ4567</code></p><p>API key: plainvalue7712345 and token: tok-plain-99a12345</p><p>secret = s3cr3t-value-0001.</p></body></html>";
  const values = ["live9XY7k2pQ4567", "plainvalue7712345", "tok-plain-99a12345", "s3cr3t-value-0001"];
  const steps: Step[] = [...request("https://docs.acme.example/start", true, answer(1, page, "text/plain")), ...request(`https://api.acme.example/v1/live9XY7k2pQ4567/x?a=${values.slice(1).join("&b=")}`, true, answer(2, "{}"))];
  const { body } = rendered(steps);
  for (const v of values) assert.ok(!body.includes(v), v);
  assert.match(entryOf(body, 2), /`https:\/\/api\.acme\.example\/v1\/\[masked\]\/x\?/, "a key printed on a page, then used in a path");
});

test("never masked: payees, transaction hashes, amounts, ids a team looks up, a mint, a name that starts with public, and an ordinary id that meets no rule", () => {
  const steps: Step[] = [
    ...request("https://api.acme.example/me", true, answer(1, JSON.stringify({ publicKey: PAYEE, publicToken: "pub_visible_123456", tx: TX, amount: "1000000", order_id: "ord_77665544", request_id: "9f86d081884c7d659a2feaa0c55ad015", mint: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v" }))),
    ...request(`https://api.acme.example/orders/ord_77665544?pk=pub_visible_123456&to=${PAYEE}`, true, answer(2, `{"tx":"${TX}","request_id":"9f86d081884c7d659a2feaa0c55ad015","uuid":"123e4567-e89b-12d3-a456-426614174000","amount":"1000000"}`)),
  ];
  const mint = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
  const { body } = rendered(steps, [{ ...envelope, text: `The docs name the USDC mint ${mint} and never say which network.` }]);
  for (const v of [PAYEE, "pub_visible_123456", "ord_77665544", TX, "9f86d081884c7d659a2feaa0c55ad015", "123e4567-e89b-12d3-a456-426614174000", "1000000", mint]) assert.ok(body.includes(v), v);
});

test("a value found in a credential's place is masked whatever its shape: the shape rule's exemptions are its alone", () => {
  const steps: Step[] = [
    ...request("https://api.acme.example/key", true, answer(1, '{"api_key":"8392017465538291","session_token":"' + TX + '"}')),
    ...request(`https://api.acme.example/v1/data?api_key=8392017465538291&h=${TX}`, true, answer(2, "{}")),
  ];
  const line = entryOf(rendered(steps).body, 2);
  assert.ok(!line.includes("8392017465538291") && !line.includes(TX), line);
});

test("a bare field called key names files and objects, so only the kinds of key that are secrets mask", () => {
  const steps: Step[] = [
    ...request("https://api.acme.example/upload", true, answer(1, '{"key":"uploads/2026/12/a.pdf","private_key":"pk-9988776655443322","signing_key":"sg-1122334455667788"}')),
    ...request("https://api.acme.example/files/uploads/2026/12/a.pdf?s=sg-1122334455667788", true, answer(2, "{}")),
  ];
  const line = entryOf(rendered(steps).body, 2);
  assert.match(line, /files\/uploads\/2026\/12\/a\.pdf\?s=\[masked\]`/, line);
});

test("a field named just token keeps a contract's address visible; one named for an access token, or holding a JWT, is masked", () => {
  const usdc = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
  const mint = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
  const jwt = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.c2lnbmF0dXJlLXZhbHVl";
  const line = (body: string, url: string) => entryOf(rendered([...request("https://api.acme.example/a", true, answer(1, body)), ...request(url, true, answer(2, "{}"))]).body, 2);
  assert.match(line(`{"token":"${usdc}"}`, `https://api.acme.example/price?asset=${usdc}`), new RegExp(`asset=${usdc}\``));
  assert.match(line(`{"token":"${mint}"}`, `https://api.acme.example/price?asset=${mint}`), new RegExp(`asset=${mint}\``));
  assert.match(line(`{"access_token":"${usdc}"}`, `https://api.acme.example/price?asset=${usdc}`), /asset=\[masked\]`/);
  assert.match(line(`{"token":"${jwt}"}`, `https://api.acme.example/me?t=${jwt}`), /t=\[masked\]`/);
  assert.match(line('{"token":"opaque-session-778899"}', "https://api.acme.example/me?t=opaque-session-778899"), /t=\[masked\]`/, "a bare token that is no address is still masked");
});

test("a page's word for a credential masks only what looks like a secret, never the name of a header or a field", () => {
  const page = "<p>Send your API key: X-Api-Key header. Your key: abcdEFGH12345678wxyz. token: short1</p>";
  const steps: Step[] = [...request("https://docs.acme.example/auth", true, answer(1, page, "text/plain")), ...request("https://api.acme.example/v1/abcdEFGH12345678wxyz", true, answer(2, "{}"))];
  const { body } = rendered(steps, [{ ...envelope, text: "The docs ask for the key in an `X-Api-Key` header and never say where to get one." }]);
  assert.match(body, /an `X-Api-Key` header and never say/, "a finding about the header keeps its name");
  assert.match(entryOf(body, 2), /\/v1\/\[masked\]`/, "a value that looks like a secret is masked");
});

test("the agent's words are taken on one line, its links, images, HTML and headings shown as text, its code and bold kept", () => {
  const hostile = "Look **here**: `a<b>` then\n## Requests, in order\n![i](https://t.example/p.png) [l](https://t.example) <img src=x> &#x202E; #tag";
  const { body, stuck } = rendered([...request("https://api.acme.example/a", true, answer(1, "{}"))], [{ ...js, title: hostile, text: hostile }]);
  assert.deepEqual(body.match(/^## .*/gm), ["## Where the run stopped", "## Findings", "## Requests, in order"], "no heading the agent wrote");
  const blocks = parse(body);
  const types: string[] = [];
  const walk = (nodes: { type: string; children?: unknown[]; items?: unknown[][] }[]) => {
    for (const n of nodes) {
      types.push(n.type);
      if (n.children) walk(n.children as never);
      if (n.items) for (const i of n.items) walk(i as never);
    }
  };
  walk(blocks as never);
  assert.ok(!types.some((t) => ["image", "link", "table", "quote"].includes(t)), types.join());
  assert.ok(types.includes("strong") && types.includes("code"), "bold and code spans kept");
  assert.match(body, /`a<b>`/, "a code span as written");
  assert.equal(agentWords([])(hostile).includes("\n"), false, "the summary too, on one line");
  assert.ok(stuck.length > 0 && stuck.every((s) => !s.includes("\n") && !/(?<!\\)\]\(/.test(s) && !/(?<!\\)<img/.test(s)), "the stuck list's titles too");
});

test("no sentence the renderer writes is about the sender, save the one wallet sentence", () => {
  const all = Object.values(FIXTURES).map((render) => written(render())).join("\n");
  assert.doesNotMatch(all, /\bthe desk\b|\bthe run's\b|\bwe\b|\bour\b/i);
});

test("an id handed out as a session id is masked wherever it appears, even where the same string is an order id", () => {
  // The product gave this string as session_id, a credential's name, so rule (i) applies to the string itself: the report
  // cannot tell the later order id from the session, and a masked order id costs a reader far less than a leaked session.
  // The same order id given only as order_id meets no rule and stays (the test above).
  const steps: Step[] = [
    ...request("https://api.acme.example/start", true, answer(1, '{"session_id":"ord_12345678","order":"ord_99990000"}')),
    ...request("https://api.acme.example/orders/ord_12345678", true, answer(2, "{}")),
    ...request("https://api.acme.example/orders/ord_99990000", true, answer(3, "{}")),
  ];
  const { body } = rendered(steps);
  assert.match(entryOf(body, 2), /orders\/\[masked\]`/);
  assert.match(entryOf(body, 3), /orders\/ord_99990000`/);
});

test("the findings come before the requests, each with the requests it rests on, and no stop section when the run got there", () => {
  const { body } = renderRun(record, payments, part());
  assert.match(body, /^## Findings\n\n1\. \*\*The API Reference pages show their schemas only after JavaScript runs\.\*\* .* \*Request 1; the run had to go around this\.\*\n2\. .* \*Requests 1 and 5\.\*/);
  assert.ok(!body.includes("Where the run stopped") && !body.includes("The run stopped here"));
  assert.ok(renderRun(record, payments, part({ findings: [] })).body.startsWith("## Requests, in order"), "no findings, no section");
});

test("a stop alone carries its request's answer, and says each reason so it reads right with or without the amount", () => {
  const { body } = renderRun(stopsRecord, stopsPayments, stopsPart());
  assert.equal(entryOf(body, 18), "18. GET `https://docs.acme.example/private`: see “Where the run stopped”.");
  assert.equal(stopOf(body, 18), "Request 18, GET `https://docs.acme.example/private`, was not sent: the site's robots.txt asks general clients to stay off `/private`.");
  assert.equal(stopOf(body, 3), "Request 3, GET `https://api.acme.example/3`, answered 402, asking 5 of token 0xabc. The paying wallet held less than the 402 asked, so this run did not pay.");
  assert.doesNotMatch(body, /the the|asked the price|on that network|The run stopped at/);
  const stopped = renderRun(record, payments, stoppedPart());
  assert.equal(stopped.body.match(/robots\.txt/g)?.length, 1, "the robots sentence once in the body");
  assert.equal(stopped.body.match(/did not answer in time/g)?.length, 1);
  assert.equal(stopped.body.match(/wallet/g)?.length, 1, "the wallet once, where the run stopped");
});

test("a stop's line gives its answer's text only when the finding that explains it does not already quote it", () => {
  const body = '{"error":"session_required","detail":"This call needs a session."}';
  const lines = request("https://api.acme.example/v1/price?symbol=ETH", true, { request: 1, status: 401, contentType: "application/json", body, truncated: false });
  const quoting = { title: "The price endpoint asks for a session", text: 'The call answered 401 "session_required", and its detail, "This call needs a session.", names no place to get one.', requests: [1], support: [], detour: false, guess: false };
  const at = (finding: typeof quoting) => stopOf(renderRun(lines, [], part({ ...V2, result: { reached: "no", requests: [] }, findings: [], payments: [], stops: [{ request: 1, finding, why: null }] })).body, 1);
  assert.match(at(quoting), /^Request 1, GET `https:\/\/api\.acme\.example\/v1\/price\?symbol=ETH`, answered 401, application\/json\. \*\*The price endpoint asks for a session\.\*\*/);
  assert.equal(at(quoting).match(/session_required/g)?.length, 1, "the answer given once, in the finding's words");
  assert.match(at({ ...quoting, text: "The docs never say what a session is or how to get one." }), /answered 401, application\/json: `\{"error":"session_required"/, "a finding that does not quote it: the answer's text stays");
  assert.match(at({ ...quoting, text: 'The call answered 401 with an "error" field.' }), /: `\{"error"/, "a quote under eight code points is not quoting the answer");
});

test("each stop for one of the run's own reasons says why in one sentence, once, with the run as its subject", () => {
  const { body } = renderRun(stopsRecord, stopsPayments, stopsPart());
  const own = ["funds", "funds", "funds", "call_cap", "call_cap", "task_cap", "task_cap", "day_cap", "day_cap", "network", "token", "scheme", "terms", "probe", "payee", "signer", "time"];
  own.forEach((why, i) => {
    const [, ...reasons] = stopOf(body, i + 1).split(/(?<=\.) (?=[A-Z])/);
    assert.equal(reasons.length, 1, `${why}: one sentence after the answer`);
    assert.match(reasons[0]!, /\b(this run|This run|The paying wallet)\b/, `${why}: ${reasons[0]}`);
    if (why.endsWith("_cap")) assert.match(reasons[0]!, /more than this run /, `${why}: the limit is the run's, not the product's`);
  });
  assert.equal(body.match(/Time for this run ran out here\./g)?.length, 1);
});

test("stops follow the request order, and a finding two stops share is said once, the later stop pointing to the earlier", () => {
  const { body, stuck } = renderRun(stopsRecord, stopsPayments, stopsPart());
  const order = [...body.slice(0, body.indexOf("## Requests")).matchAll(/^Request (\d+)[,:]/gm)].map((m) => Number(m[1]));
  assert.deepEqual(order, [...order].sort((a, b) => a - b));
  assert.equal(body.match(/The API Reference pages show their schemas only after JavaScript runs/g)?.length, 1);
  assert.equal(stopOf(body, 22), "Request 22, GET `https://api.acme.example/22`, answered 404, application/json: `{\"error\":\"not_found\"}`. The same finding as at request 20 explains it.");
  assert.equal(stuck.filter((s) => s.startsWith("The API Reference")).length, 1, "and once in the stuck list");
});

test("the stuck list is the product's stops and detours, robots and silence included, never the run's own, and empty for a run with neither", () => {
  assert.deepEqual(renderRun(record, payments, stoppedPart()).stuck, ["The site's robots.txt closes `/private` to general clients.", "api.acme.example did not answer in time.", "The API Reference pages show their schemas only after JavaScript runs."]);
  assert.deepEqual(renderRun(record, payments, part({ findings: [envelope] })).stuck, [], "the control's case");
});

test("a finding left out is nowhere in the report's text", () => {
  const { body } = renderRun(record, payments, part({ findings: [envelope], withheld: [{ finding: js, why: "Request 1 does not show it.", passage: { request: 1, text: "Overview" } }] }));
  assert.ok(!body.includes("JavaScript"));
});

test("the desk's summary, when the agent's is left out, gives the result first, then the request, how far it got and why it stopped, its request masked and quoted like every other", () => {
  assert.equal(fallbackSummary(record, part()), "The paid call succeeded: `GET /v1/block?session_id=[masked]` asked 0.001 USDC on Base, was paid, and answered 200.");
  const hostile = [...request("https://api.acme.example/p/![i](https:%2F%2Ft.example)/sk_live_abcdefgh1234", true, answer(1, "{}"))];
  assert.equal(fallbackSummary(hostile, part({ result: { reached: "yes", requests: [1] } })), "The run did what the brief asks: `GET /p/![i](https:%2F%2Ft.example)/[masked]` answered 200.");
  const unpaid = { request: 6, finding: null, why: "funds" as const };
  assert.equal(fallbackSummary(record, part({ result: { reached: "no", requests: [] }, stops: [unpaid] })), "The run reached the paid call and did not pay it: `POST /v1/quote` answered 402 asking 0.05 USDC on Base, and the run's wallet held no funds on Base.");
  assert.equal(fallbackSummary(record, part({ result: { reached: "partly", requests: [5] }, stops: [unpaid] })), "The run reached the paid call and did not pay it: `POST /v1/quote` answered 402 asking 0.05 USDC on Base, and the run's wallet held no funds on Base.", "partly or not, an unpaid 402 is one sentence");
  assert.equal(fallbackSummary(record, part({ result: { reached: "partly", requests: [5] }, stops: [{ request: 7, finding: null, why: "no_answer" }] })), "The run reached part of what the brief asks: `GET /v1/block?session_id=[masked]` answered 200. It stopped before any payment was asked: `GET /v1/slow` got no answer.");
  assert.equal(fallbackSummary(record, part({ result: { reached: "no", requests: [] }, stops: [{ request: 7, finding: null, why: "no_answer" }] })), "The run stopped before any payment was asked: `GET /v1/slow` got no answer.");
  const refused = [...request("https://api.acme.example/v1/price", true, { request: 1, status: 401, contentType: "application/json", body: '{"error":"session_required","detail":"This call needs a session."}', truncated: false })];
  assert.equal(fallbackSummary(refused, part({ result: { reached: "no", requests: [] }, stops: [{ request: 1, finding: null, why: null }] })), "The run stopped before any payment was asked: `GET /v1/price` answered 401 with `session_required`.");
  for (const said of [fallbackSummary(record, part({ result: { reached: "no", requests: [] }, stops: [unpaid] }))]) assert.doesNotMatch(said, /below|see /i, "never a pointer to another section");
});

test("a call at no charge refused because the seller answered one with 402 earlier says so, in the stop and in the desk's summary", () => {
  const refused = [...request("https://api.acme.example/v1/try", true, { request: 1, status: 402, contentType: "application/json", body: "{}", truncated: false, paid: null, refused: "", asked: ["0 USDC on Base"], offers: [offer({ amount: "0 USDC", units: "0" })], declined: { kind: "terms", amount: "0 USDC", chain: "Base", freeRefused: true } })];
  const stopped = { ...part({ result: { reached: "no", requests: [] }, findings: [], stops: [{ request: 1, finding: null, why: "terms" }] }), ...V2 };
  assert.match(stopOf(renderRun(refused, [], stopped).body, 1), /This run did not take the call at no charge: the seller had answered one with 402 earlier in the run, so it signed no other\.$/);
  assert.equal(fallbackSummary(refused, stopped), "The run reached the paid call and did not pay it: `GET /v1/try` answered 402 asking 0 USDC on Base, and the seller had answered a call at no charge with 402 earlier in the run, so the run signed no other.");
});

test("version 2 says a 402's terms and why it went unpaid once: a request with a stop's terms, or an earlier request's, points there", () => {
  const offers = [offer({ amount: "0.02 USDC", units: "20000" }), offer({ amount: "0.02 USDC", units: "20000", network: "eip155:137", chain: "Polygon" })];
  const unpaid = (n: number, path: string) => request(`https://api.acme.example${path}`, false, { request: n, error: "waiting_for_funds", detail: "", asked: ["0.02 USDC on Base"], offers, declined: { kind: "funds", amount: "0.02 USDC", chain: "Base", held: "0 USDC" }, answer: { status: 402, contentType: "application/json", body: "{}", truncated: false } });
  const lines = [...unpaid(1, "/v1/pdf"), ...unpaid(2, "/v1/pdf?url=a"), ...unpaid(3, "/v1/pdf?url=b")];
  const stopped = renderRun(lines, [], { ...part({ result: { reached: "no", requests: [] }, findings: [], stops: [{ request: 3, finding: null, why: "funds" }] }), ...V2 }).body;
  assert.equal((stopped.match(/its wallet held nothing there/g) ?? []).length, 1, "the reason once, where the run stopped");
  assert.match(entryOf(stopped, 1), /answered 402 with the same terms as request 3: see “Where the run stopped”\.$/);
  assert.match(entryOf(stopped, 2), /answered 402 with the same terms as request 3: see “Where the run stopped”\.$/);
  const listed = renderRun(lines.slice(0, 2 * 2), [], { ...part({ result: { reached: "no", requests: [] }, findings: [], stops: [] }), ...V2 }).body;
  assert.match(entryOf(listed, 1), /answered 402, asking 0\.02 USDC on Base .* This run did not pay 0\.02 USDC on Base: its wallet held nothing there\.$/);
  assert.match(entryOf(listed, 2), /answered 402 with the same terms as request 1, and went unpaid for the same reason\.$/);
});

test("version 2 says the other offers' scheme only when it is the asked offer's one scheme", () => {
  const terms = (others: ReturnType<typeof offer>[]) => {
    const lines = [...request("https://api.acme.example/v1/x", false, { request: 1, error: "waiting_for_funds", detail: "", asked: ["0.01 USDC on Base"], offers: [offer({ amount: "0.01 USDC", units: "10000" }), ...others], declined: { kind: "funds", amount: "0.01 USDC", chain: "Base", held: "0 USDC" }, answer: { status: 402, contentType: "application/json", body: "{}", truncated: false } })];
    return entryOf(renderRun(lines, [], { ...part({ result: { reached: "no", requests: [] }, findings: [], stops: [] }), ...V2 }).body, 1);
  };
  assert.match(terms([offer({ amount: "0.01 USDC", units: "10000", network: "eip155:137", chain: "Polygon" })]), /The 402 also offered, by the same scheme, 0\.01 USDC on Polygon\./);
  assert.match(terms([offer({ amount: "0.01 USDC", units: "10000", network: "eip155:137", chain: "Polygon", scheme: "batch-settlement" })]), /The 402 also offered 0\.01 USDC on Polygon\./, "another scheme: none is said");
});

test("version 2 shows no stop where the run's paid call succeeded: the finding given for it is one of the findings, and the stop section gives a stop's answer", () => {
  const { body, stuck } = renderRun(stopsRecord, stopsPayments, { ...stopsPart(), ...V2 });
  const section = body.slice(0, body.indexOf("## Findings"));
  assert.doesNotMatch(section, /^Request 21,/m, "request 21 is the paid call that answered 200");
  assert.match(body, /## Findings\n\n1\. \*\*The answer leaves out the documented error field\.\*\*/);
  assert.ok(!stuck.includes("The answer leaves out the documented error field."));
  assert.match(stopOf(body, 20), /answered 400, application\/json: `\{"error":"missing_symbol"\}`\. \*\*The API Reference pages/, "the request and its answer, then the finding's point");
});

test("a run that took a call at no charge because it could not pay the paid offers says why, beside the payment and in the desk's summary", () => {
  const free = [
    ...request("https://api.acme.example/v1/try", true, {
      request: 1, status: 200, contentType: "application/json", body: '{"rows":3}', truncated: false, refused: null, asked: ["0 USDC on Base", "0.01 USDC on Base"],
      paid: { amount: "0 USDC", chain: "Base", to: PAYEE, mark: "commissioned", status: "settled", tx: null, detail: "", scheme: "exact", asset: offer({}).asset, units: "0", reason: null },
      offers: [offer({ amount: "0 USDC", units: "0" }), offer({ amount: "0.01 USDC", units: "10000" })],
      declined: { kind: "funds", amount: "0.01 USDC", chain: "Base", held: "0 USDC" },
    }),
  ];
  const reached = { ...part({ result: { reached: "yes", requests: [1] }, findings: [], stops: [] }), ...V2 };
  assert.match(entryOf(renderRun(free, [], reached).body, 1), /Signed a payment of 0 USDC to 0x[0-9a-fA-F]{40} by the exact scheme\.\n\s+- The 0 USDC offer was taken; the paid offers were not tried\.\n/);
  assert.equal(fallbackSummary(free, reached), "The call succeeded at no charge: `GET /v1/try` offered a free call on Base, the run took it, and it answered 200. The paid offers were not tried.");
  assert.doesNotMatch(renderRun(free, [], reached).body, /wallet/, "why the run passed them over is the run's: it stays in the work log");
});

test("a call at no charge the run took is said as one: in the summary, and beside the 402's other offers", () => {
  const free = [
    ...request("https://api.acme.example/v1/try", true, {
      request: 1, status: 200, contentType: "application/json", body: '{"rows":3}', truncated: false, refused: null, asked: ["0 USDC on Base", "0.01 USDC on Base"],
      paid: { amount: "0 USDC", chain: "Base", to: PAYEE, mark: "commissioned", status: "settled", tx: null, detail: "", scheme: "exact", asset: offer({}).asset, units: "0", reason: null },
      offers: [offer({ amount: "0 USDC", units: "0" }), offer({ amount: "0.01 USDC", units: "10000" }), offer({ amount: "0 USDC", units: "0", network: "eip155:137", chain: "Polygon" })],
    }),
  ];
  const reached = { ...part({ result: { reached: "yes", requests: [1] }, findings: [], stops: [] }), ...V2 };
  assert.equal(fallbackSummary(free, reached), "The call succeeded at no charge: `GET /v1/try` offered a free call on Base, the run took it, and it answered 200.");
  const line = entryOf(renderRun(free, [], reached).body, 1);
  assert.match(line, /Answered 402, asking 0 USDC on Base by the exact scheme\. The 402 also offered, by the same scheme, 0\.01 USDC on Base, and a call at no charge \(0 USDC on Polygon\), which this run did not take\./);
  assert.doesNotMatch(line, /signs no payment/);
  assert.match(line, /Signed a payment of 0 USDC to 0x[0-9a-fA-F]{40} by the exact scheme\.\n/, "a payment of nothing is said as signed, and nothing of collection");
  assert.doesNotMatch(line, /collected/);
  // Paid in full beside a call at no charge on another network: that one is still the one not taken.
  const paidBeside = [...request("https://api.acme.example/v1/try", true, { request: 1, status: 200, contentType: "application/json", body: "{}", truncated: false, refused: null, asked: [], paid: { amount: "0.01 USDC", chain: "Base", to: PAYEE, mark: "commissioned", status: "settled", tx: null, detail: "", scheme: "exact", asset: offer({}).asset, units: "10000", reason: null }, offers: [offer({ amount: "0.01 USDC", units: "10000" }), offer({ amount: "0 USDC", units: "0", network: "eip155:137", chain: "Polygon" })] })];
  assert.match(entryOf(renderRun(paidBeside, [], reached).body, 1), /a call at no charge \(0 USDC on Polygon\), which this run did not take\./);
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
  assert.equal(renderRun(old, [], part({ payments: [], findings: [], result: { reached: "no", requests: [] }, stops: [] })).body, ["## Requests, in order", "", "1. GET `https://x.example/` answered 200, text/plain.", `2. GET \`https://x.example/pay\` answered 402, asking 0.01 USDC on Base to ${PAYEE} (scheme exact, network eip155:8453, asset ${USDC}, authorization valid up to 300 s). Not paid.`].join("\n"));
});

test("an excerpt is cut on code points and fenced past any backticks it holds", () => {
  const long = `${"é".repeat(299)}😀${"x".repeat(400)}`;
  const odd: Step[] = [
    ...request("https://x.example/a", true, { request: 1, status: 200, contentType: "text/plain", body: "use `x` and ``y`` here", truncated: false, paid: { amount: "0.001 USDC", chain: "Base", to: PAYEE, status: "settled", tx: TX, scheme: "exact" }, offers: [] }),
    ...request("https://x.example/b", true, { request: 2, status: 200, contentType: "text/plain", body: long, truncated: false, paid: { amount: "0.001 USDC", chain: "Base", to: PAYEE, status: "settled", tx: TX, scheme: "exact" }, offers: [] }),
  ];
  const { body } = renderRun(odd, [], part({ payments: [], findings: [], result: { reached: "yes", requests: [1] } }));
  assert.match(entryOf(body, 1), /: ```use `x` and ``y`` here```\.$/);
  assert.match(entryOf(body, 2), /: `é{299}😀…`\.$/u, "the 300th code point is the whole emoji, never half of it");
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

test("the client's check holds the seller's named transaction and the seller's words to the paid result in the work log", () => {
  const p = part();
  const check = (standing: Partial<RunPart["payments"][number]["standing"]>) => {
    const run = { ...p, payments: [{ ...p.payments[0]!, standing: { ...p.payments[0]!.standing, ...standing } }] };
    return checkRun({ ...renderRun(record, payments, run), payments, run }, record)!;
  };
  assert.deepEqual(check({}), []);
  assert.deepEqual(check({ named: TX }), ["Payment 1: the seller did not name that transaction in request 5's result."]);
  assert.deepEqual(check({ seller: "Settled fine." }), ["Payment 1: the seller's words are not the ones request 5's result records."]);
});

/** A run report built the way the desk builds one, with `body` as given: the desk's own rendering, or another. */
function madeReport(edit: (body: string) => string = (b) => b, run: RunPart = part()) {
  const tx = transcript(join(dir, `${crypto.randomUUID()}.jsonl`));
  for (const step of record) tx.add(step);
  // The fixture's parts are version 1's; a desk writes the current version, so the report is made as the desk makes it.
  const { body, stuck } = renderRun(tx.lines(), payments, { ...run, format: RUN_REPORT_FORMAT });
  if (run.format === RUN_REPORT_V1) run = { ...run, format: RUN_REPORT_FORMAT };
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
  const ok = offlineChecks(honest.report, honest.envelope, { task: honest.task }, checkRun);
  assert.deepEqual(failed(ok.checks), []);
  assert.equal(ok.checks.find((c) => c.name === "run")?.detail, "The request list, the payments and where the run stopped, which the desk wrote, are the ones the work log records.");
  const unhanded = offlineChecks(honest.report, honest.envelope, { task: honest.task });
  assert.deepEqual([unhanded.checks.some((c) => c.name === "run"), unhanded.notChecked], [false, [{ name: "run", detail: "The desk's parts of this run's report were not re-rendered here. Pass checkRun from src/runreport.ts as runCheck." }]], "without the check, a caller is told it was not made, never that it passed");

  const lying = madeReport((b) => b.replace("answered 200, the page", "answered 404, the page"));
  const caught = offlineChecks(lying.report, lying.envelope, { task: lying.task }, checkRun);
  assert.deepEqual(failed(caught.checks), ["run"], "hashed, chained and attested as it was written, and still not the record's");
  assert.match(caught.checks.find((c) => c.name === "run")!.detail, /^The desk's parts of the report \(its request list, payments and stops\) differ from what its work log records/);

  const later = madeReport(undefined, part({ format: "shipped-agents/run-report/v9" }));
  const unknown = offlineChecks(later.report, later.envelope, { task: later.task }, checkRun);
  assert.deepEqual([failed(unknown.checks), unknown.checks.some((c) => c.name === "run")], [[], false]);
  assert.deepEqual(unknown.notChecked, [{ name: "run", detail: "This report's request list was written by a renderer version this client cannot re-render (shipped-agents/run-report/v9)." }]);
});
