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
import { checkRun, fallbackSummary, heldInPart, renderRun, RUN_REPORT_FORMAT, type RunPart } from "../src/runreport.ts";
import { exchangesOf as exchangesOfV1 } from "../src/runreport/v1/exchanges.ts";
import { transcript } from "../src/transcript.ts";
import { parse } from "../web/markdown.ts";
import { envelope, formsPart, formsPayments, formsRecord, js, NAMED, offer, PAYEE, part, payments, record, request, stoppedPart, stopsPart, stopsPayments, stopsRecord, TOKEN, TX, USDC } from "./runreport.fixture.ts";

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
const stopOf = (body: string, n: number) => body.split("\n").find((l) => l.startsWith(`The run stopped at request ${n},`) || l === `The run stopped at request ${n}.`)!;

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
    ["a card's request", /not quoted: the request carried card details\./],
    ["robots, in the list", /was not sent: the site's robots\.txt asks general clients to stay off `\/private`\./],
    ...["the product did not answer in time", "the connection failed", "the host name did not resolve", "the answer could not be read", "the connection failed after the payment was signed"].map((why): [string, RegExp] => [why, new RegExp(`got no answer: ${why}\\.`)]),
    ["an unpaid 402 and its other offers", /answered 402, asking .+, and 2 other offers\. Not paid\./],
    ["an unpaid 402 by what it asked", /answered 402, asking 0\.05 USDC on Base\. Not paid\./],
    ["the 402 a payment answered", /^ {3,4}- Answered 402, asking /m],
    ["settled", /- Paid 0\.01 USDC to 0x\w+ by the exact scheme, settled on Base in transaction 0x\w+\./],
    ["collected, no transaction", /- Paid 0\.01 USDC to 0x\w+ by the exact scheme; Base shows the payment collected, and its transaction was not found\. The seller named transaction 0x\w+\./],
    ["signed, the seller's word", /- Signed a payment of 0\.01 USDC to 0x\w+ by the exact scheme, not yet collected on Base when the report was made\. The seller named transaction 0x\w+\. The seller's answer reported “Facilitator settle failed \(402\)”\./],
    ["signed", /- Signed a payment of 0\.01 USDC to 0x\w+ by the exact scheme, not yet collected on Base when the report was made\.$/m],
    ["expired", /- Signed a payment of 0\.01 USDC to 0x\w+ by the exact scheme, which was never collected: the authorization expired unused, so no money moved\./],
    ["not sent", /- Not paid\./],
    ["the answer a payment bought", /- Then answered 200, application\/json: `\{"rows":3\}`\./],
    ["a stop, in the list", /\. The run stopped here: see “Where the run stopped”\./],
    ["a paid stop, in the list", /- The run stopped here: see “Where the run stopped”\./],
    ["settled, outside the requests", /- Paid 1 USDC on Base to 0x\w+, settled in transaction 0x\w+\./],
    ["collected, outside the requests", /- Paid 1 USDC on Base to 0x\w+; Base shows the payment collected, and its transaction was not found\./],
    ["signed, outside the requests", /- Signed a payment of 1 USDC on Base to 0x\w+, not yet collected on Base when the report was made\./],
    ["expired, outside the requests", /- Signed a payment of 1 USDC on Base to 0x\w+, which was never collected/],
    ["no funds", /The paying wallet held no funds on Base, so it did not pay\./],
    ["less than the amount", /The paying wallet held less than the 0\.5 USDC the 402 asked on Base, so it did not pay\./],
    ["less, no amount", /The paying wallet held less than the 402 asked, so it did not pay\./],
    ["a call's cap", /The 402 asked 0\.5 USDC, more than this run pays for one call, so it did not pay\./],
    ["a call's cap, no amount", /The 402 asked more than this run pays for one call, so it did not pay\./],
    ["the task's cap", /The 402 asked 0\.5 USDC, more than this run had left to pay, so it did not pay\./],
    ["the task's cap, no amount", /The 402 asked more than this run had left to pay, so it did not pay\./],
    ["the day's cap", /The 402 asked 0\.5 USDC, more than the run's wallet had left to pay that day, so it did not pay\./],
    ["the day's cap, no amount", /The 402 asked more than the run's wallet had left to pay that day, so it did not pay\./],
    ["networks", /The 402 asked for payment only on networks this run does not pay on, so it did not pay\./],
    ["tokens", /The 402 asked for payment only in tokens this run does not pay in, so it did not pay\./],
    ["schemes", /The 402 offered only payment schemes this run does not use, so it did not pay\./],
    ["terms", /The 402's terms could not be signed as given, so it did not pay\./],
    ["a probe", /The run read the 402's terms without paying them\./],
    ["a payee", /The 402 named a payee this run does not pay, so it did not pay\./],
    ["the signer", /The 402 asked for terms this run was not set to pay, so it did not pay\./],
    ["time", /which answered 200, application\/json: `\{"rows":\[\]\}`\. The run's time ended here\./],
    ["robots, at the stop", /which was not sent: the site's robots\.txt asks general clients to stay off `\/private`\./],
    ["no answer, at the stop", /which got no answer: the host name did not resolve\./],
    ["a finding, at the stop", /which answered 400, application\/json: `\{"error":"missing_symbol"\}`\. \*\*/],
    ["a stop the record lacks", /^The run stopped at request 99\.$/m],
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
    "5. GET `https://api.acme.example/v1/block?session_id=[a credential the product issued]` with headers `Authorization: [masked]`, `X-Session: [masked]` and `X-Symbol: ETH`.",
    "   - Answered 402, asking 0.001 USDC on Base by the exact or batch-settlement scheme, and 2 other offers.",
    `   - Signed a payment of 0.001 USDC to ${PAYEE} by the exact scheme, not yet collected on Base when the report was made. The seller named transaction ${NAMED}.`,
    '   - Then answered 200, application/json: `{"data":{"result":"0x195c714"},"session":"[a credential the product issued]"}`.',
  ].join("\n"));
  assert.ok(!body.includes("; or"));
  assert.equal(body.split(PAYEE).length - 1, 1, "the payee once, where the payment is");
  assert.doesNotMatch(body, /wallet|balance|not settled|never used|not yet confirmed/i);
});

test("the verb follows the money: paid once it moved, signed while it had not, none where it never could, and nothing for a payment never sent", () => {
  const { body } = renderRun(formsRecord, formsPayments, formsPart());
  const paymentLine = (n: number) => entryOf(body, n).split("\n")[2]!;
  assert.match(paymentLine(22), /^ {4}- Paid /);
  assert.match(paymentLine(23), /^ {4}- Paid /);
  assert.match(paymentLine(24), /^ {4}- Signed a payment of /);
  assert.match(paymentLine(25), /^ {4}- Signed a payment of .*, not yet collected/);
  assert.match(paymentLine(26), /^ {4}- Signed a payment of .*, so no money moved\.$/);
  assert.equal(paymentLine(27), "    - Not paid.");
  const outside = body.slice(body.indexOf("## Payments outside these requests"));
  assert.equal(outside.split("\n").filter((l) => l.startsWith("- ")).length, 4, "the payment never sent is left out");
  assert.doesNotMatch(body, /Paid [^\n]*(expired|not sent|not yet collected)/);
});

test("the product's own terms and a seller's words are quoted as written, and nothing of an answer to a request that carried card details is", () => {
  const card = "{{card:card_00000000000000aa:cvv}}";
  const steps: Step[] = [
    ...request("https://api.merchant.example/v1/charges", true, { status: 200, contentType: "application/json", body: '{"cvc":"737","exp":"12/27","zip":"91723"}', truncated: false, sent: { headers: { "x-cvv": card } } }, { method: "POST", headers: { "x-cvv": card }, body: '{"zip":"{{card:card_00000000000000aa:billing_zip}}"}' }),
    ...request("https://api.acme.example/v1/odd", true, { status: 402, contentType: null, body: null, truncated: false, paid: null, offers: [offer({ amount: null, units: "1e9 *bold*", asset: "<img>", network: "eip155:1‮", chain: null, scheme: "exact" })], asked: ["odd"] }),
  ];
  const { body } = renderRun(steps, [], part({ payments: [], stops: [], findings: [], result: { reached: "yes", requests: [1] } }));
  assert.equal(entryOf(body, 1), "1. POST `https://api.merchant.example/v1/charges` with header `x-cvv: [masked]` and body `{\"zip\":\"[masked]\"}` answered 200, not quoted: the request carried card details.");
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
    payments: [{ payment: 0, request: 6, amount: evil, chain: evil, standing: { state: "signed", tx: null, named: evil, seller: evil } }, { payment: 1, request: null, amount: evil, chain: evil, standing: { state: "settled", tx: evil, named: null, seller: evil } }],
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

test("a credential, whatever its name's case or separator, is masked by its value wherever it appears after", () => {
  const issued = { sessionToken: "tok_abcdefgh12345", idToken: "idt_9876543210zz", authToken: "aut_00112233aabb", clientSecret: "cs_live_445566778899", secretKey: "sk_9988776655443322", api_key: "ak_1234567890abcdef", passwd: "hunter2hunter2" };
  const steps: Step[] = [
    ...request("https://api.acme.example/login", true, { request: 1, status: 200, contentType: "application/json", body: JSON.stringify(issued), truncated: false }),
    ...request(`https://api.acme.example/v1/data?st=${issued.sessionToken}&x=1`, true, { request: 2, status: 302, contentType: null, location: `https://api.acme.example/next?k=${issued.secretKey}`, body: "", truncated: false }, { headers: { "x-id": issued.idToken }, body: `{"a":"${issued.authToken}","b":"${issued.clientSecret}"}`, method: "POST" }),
    ...request("https://api.acme.example/v1/echo", true, { request: 3, status: 400, contentType: "text/plain", body: `bad key ${issued.api_key} and ${issued.passwd}`, truncated: false }),
  ];
  const { body } = renderRun(steps, [], part({ payments: [], findings: [], result: { reached: "no", requests: [] }, stops: [{ request: 3, finding: null, why: "time" }] }));
  for (const [name, value] of Object.entries(issued)) assert.ok(!body.includes(value), name);
  assert.match(entryOf(body, 2), /^2\. POST `https:\/\/api\.acme\.example\/v1\/data\?st=\[a credential the product issued\]&x=1` with header `x-id: \[a credential the product issued\]` and body `\{"a":"\[a credential the product issued\]","b":"\[a credential the product issued\]"\}` answered 302, to `https:\/\/api\.acme\.example\/next\?k=\[a credential the product issued\]`\.$/);
  const fixture = renderRun(record, payments, part()).body;
  assert.ok(!fixture.includes(TOKEN) && !fixture.includes("{{secret:"));
});

test("the findings come before the requests, each with the requests it rests on, and no stop section when the run got there", () => {
  const { body } = renderRun(record, payments, part());
  assert.match(body, /^## Findings\n\n1\. \*\*The API Reference pages show their schemas only after JavaScript runs\.\*\* .* \*Request 1; the run had to go around this\.\*\n2\. .* \*Requests 1 and 5\.\*/);
  assert.ok(!body.includes("Where the run stopped") && !body.includes("The run stopped here"));
  assert.ok(renderRun(record, payments, part({ findings: [] })).body.startsWith("## Requests, in order"), "no findings, no section");
});

test("a stop alone carries its request's answer, and says each reason so it reads right with or without the amount", () => {
  const { body } = renderRun(stopsRecord, stopsPayments, stopsPart());
  assert.equal(entryOf(body, 18), "18. GET `https://docs.acme.example/private`. The run stopped here: see “Where the run stopped”.");
  assert.equal(stopOf(body, 18), "The run stopped at request 18, GET `https://docs.acme.example/private`, which was not sent: the site's robots.txt asks general clients to stay off `/private`.");
  assert.equal(stopOf(body, 3), "The run stopped at request 3, GET `https://api.acme.example/3`, which answered 402, asking 5 of token 0xabc. The paying wallet held less than the 402 asked, so it did not pay.");
  assert.doesNotMatch(body, /the the|asked the price|on that network/);
  const stopped = renderRun(record, payments, stoppedPart());
  assert.equal(stopped.body.match(/robots\.txt/g)?.length, 1, "the robots sentence once in the body");
  assert.equal(stopped.body.match(/did not answer in time/g)?.length, 1);
  assert.equal(stopped.body.match(/wallet/g)?.length, 1, "the wallet once, where the run stopped");
  for (const s of stopped.stuck) assert.ok(!stopped.body.includes(s.replace(/\.$/, "")) || s.startsWith("The API Reference"), `the stuck list does not repeat the body: ${s}`);
});

test("the stuck list is the product's stops and detours, robots and silence included, never the run's own, and empty for a run with neither", () => {
  assert.deepEqual(renderRun(record, payments, stoppedPart()).stuck, ["The API Reference pages show their schemas only after JavaScript runs.", "The site's robots.txt closes `/private` to general clients.", "api.acme.example did not answer in time."]);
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
