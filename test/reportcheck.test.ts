import { test } from "node:test";
import assert from "node:assert/strict";
import type { Step } from "../src/lines.ts";
import { checkReport, evidenceOf } from "../src/reportcheck.ts";

const USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
const PAYEE = "0x3c1A1E01e790Cd326495631B3b38Bd7068F08d6F";

let n = 0;
/** One request the agent made and what came back, as the transcript records them. */
function request(url: string, output: Record<string, unknown>, { method = "GET", ok = true, body }: { method?: string; ok?: boolean; body?: string } = {}): Step[] {
  const id = `toolu_${++n}`;
  return [
    { type: "tool_call", id, name: "http_request", input: { url, method, purpose: "Read the docs", ...(body ? { body } : {}) } },
    { type: "tool_result", id, name: "http_request", ok, output },
  ];
}

const asked = `0.003 USDC on Base to ${PAYEE} (scheme exact, network eip155:8453, asset ${USDC}, authorization valid up to 300 s)`;
const index = request("https://api.transcribe.example/", { status: 200, contentType: "application/json", body: JSON.stringify({ service: "Transcribe", paid: ["/v1/transcribe"], free: ["/health", "/v1/capacity", "/v1/stats", "/openapi.json"], price: "$0.003 per audio minute" }) });
const capacity = request("https://api.transcribe.example/v1/capacity", { status: 200, contentType: "application/json", body: '{"free_slots":3}' });
const paid = request("https://api.transcribe.example/v1/transcribe?audio_url=https%3A%2F%2Fapi.transcribe.example%2Fsample.mp3", { error: "waiting_for_funds", detail: "Your wallet holds 0 USDC.", asked: [asked], answer: { status: 402, contentType: "application/json", body: '{"error":"payment_required","hint":"Pay with the terms in the PAYMENT-REQUIRED header."}' } }, { ok: false });
const record = [...index, ...capacity, ...paid];

const clean = {
  summary: "No paid transcription came back. GET https://api.transcribe.example/v1/transcribe?audio_url=https%3A%2F%2Fapi.transcribe.example%2Fsample.mp3 answered 402 asking 0.003 USDC on Base, and the wallet held no funds on that network, so nothing was paid.",
  body: [
    "1. GET https://api.transcribe.example/ answered 200. It lists `/v1/transcribe` as paid at \"$0.003 per audio minute\" and `/health`, `/v1/capacity`, `/v1/stats` and `/openapi.json` as free.",
    "2. GET https://api.transcribe.example/v1/capacity answered 200 with `free_slots: 3`.",
    `3. The paid call answered 402 \`payment_required\`, asking 3000 units (0.003 USDC) of ${USDC} on Base (eip155:8453) to ${PAYEE}, by the exact scheme. This is where the run stopped: the wallet held no funds on that network.`,
    "Not checked: `/health`, `/v1/stats` and `/openapi.json` were not requested.",
  ].join("\n"),
  stuck: [],
};

test("a report that states only what its record holds passes", () => {
  assert.deepEqual(checkReport(clean, evidenceOf(record)), []);
});

test("the readers' examples are caught: a claim about every endpoint, docs the record does not hold, a path past the part read", () => {
  // "Every free endpoint worked", when three of them were never requested.
  const every = checkReport({ ...clean, summary: `Every free endpoint worked. ${clean.summary}` }, evidenceOf(record));
  assert.ok(every.some((p) => /Every free endpoint worked at once/.test(p)), every.join("\n"));

  // The Exa docs claims: read through the model's own fetch, so the record keeps the address and not the page.
  const exa: Step[] = [
    { type: "server_tool", name: "web_fetch", input: { url: "https://exa.example/docs/x402/quickstart" }, output: null },
    ...request("https://api.exa.example/search", { status: 402, contentType: "application/json", body: '{"error":"X402_PAYMENT_REQUIRED"}', asked: [asked] }, { method: "POST" }),
  ];
  const claims = checkReport({ summary: "POST https://api.exa.example/search answered 402.", body: "The quickstart at https://exa.example/docs/x402/quickstart says supported networks are Base `eip155:8453`, Solana mainnet and Arc, and its pricing table also has `lite`.", stuck: [] }, evidenceOf(exa));
  for (const missing of [/names https:\/\/exa\.example\/docs\/x402\/quickstart/, /names Solana, a network/, /names Arc, a network/, /marks `lite`/]) assert.ok(claims.some((p) => missing.test(p)), `${missing}\n${claims.join("\n")}`);

  // A guess about what lies past the cut, stated as fact.
  const cut = checkReport({ ...clean, body: `${clean.body}\nThe \`/v1/audio/speech\` path comes after the part I read of openapi.json.` }, evidenceOf(record));
  assert.ok(cut.some((p) => /the part I read/.test(p)) && cut.some((p) => /`\/v1\/audio\/speech`/.test(p)), cut.join("\n"));
});

test("a report says nothing of the run's own setup, and its wallet's empty balance once in each place", () => {
  const leaks = checkReport({ ...clean, body: `${clean.body}\nThe payment waited for funds. To finish, fund the wallet with 0.003 USDC on Base, as the brief asked. Total: 0 USDC, 0 USDG.` }, evidenceOf(record));
  for (const said of [/waited for funds/, /fund the wallet/, /refers to the brief/, /names USDG \("0 USDG"\)/]) assert.ok(leaks.some((p) => said.test(p)), `${said}\n${leaks.join("\n")}`);
  const twice = checkReport({ ...clean, stuck: ["The wallet held no funds on Base, so the paid call was not made."] }, evidenceOf(record));
  assert.ok(twice.some((p) => /held no funds more than once in the summary or the body, or in the stuck list/.test(p)));
  assert.ok(checkReport({ ...clean, body: `${clean.body}\nIt held no funds on Base.` }, evidenceOf(record)).some((p) => /more than once/.test(p)));
});

test("what a report says a request answered, the amounts, payees and lines it quotes must be in the record", () => {
  const wrong = checkReport({
    ...clean,
    body: [
      "GET https://api.transcribe.example/v1/capacity answered 404.",
      "GET https://api.transcribe.example/v1/stats answered 200.",
      "The 402 asked 0.004 USDC to 0x1111111111111111111111111111111111111111.",
      'The index says "transcripts are kept for thirty days".',
      "The payee was 0x3c1A…ffff.",
    ].join("\n"),
  }, evidenceOf(record));
  for (const said of [/https:\/\/api\.transcribe\.example\/v1\/capacity answered 404; the record shows it answered 200/, /names https:\/\/api\.transcribe\.example\/v1\/stats, which no request/, /0\.004 USDC, an amount the record does not show/, /names 0x1111111111111111111111111111111111111111/, /quotes "transcripts are kept for thirty days"/, /0x3c1A…ffff, which matches no address/]) assert.ok(wrong.some((p) => said.test(p)), `${said}\n${wrong.join("\n")}`);
});

test("no section of a report says the same thing as another", () => {
  const sentence = "GET https://api.transcribe.example/v1/capacity answered 200 with three free slots.";
  const repeated = checkReport({ ...clean, body: `${clean.body}\n${sentence}`, stuck: [sentence] }, evidenceOf(record));
  assert.ok(repeated.some((p) => /says the same thing twice \(in the body and the stuck list\)/.test(p)), repeated.join("\n"));
});

test("a paid call answered 402 before it answered 200, and a report may say both", () => {
  const paidCall = request("https://api.transcribe.example/v1/transcribe?audio_url=x", { status: 200, contentType: "application/json", body: '{"text":"hello"}', paid: { amount: "0.003 USDC", chain: "Base", to: PAYEE, status: "settled", tx: `0x${"ab".repeat(32)}` }, asked: [asked] });
  const report = { summary: "GET https://api.transcribe.example/v1/transcribe?audio_url=x answered 402, was paid 0.003 USDC, and then answered 200 with the text.", body: `The payment settled in 0x${"ab".repeat(32)}.`, stuck: [] };
  assert.deepEqual(checkReport(report, evidenceOf([...index, ...paidCall])), []);
  assert.ok(checkReport({ ...report, summary: "GET https://api.transcribe.example/v1/transcribe?audio_url=x answered 500." }, evidenceOf([...index, ...paidCall])).some((p) => /answered 500; the record shows it answered 200 and 402/.test(p)));
});

test("a page's words are matched as a reader sees them, entities decoded, and a quote with a gap piece by piece", () => {
  const page = request("https://kronos.example/", { status: 200, contentType: "text/html", body: "<p>Most routes: <b>$0.02</b> USDC &middot; Options IV: $0.03 &#183; Forecasts: $0.10</p><p>Pay per call, no account. Workers paid since 2026-10-22, every day.</p>" });
  const ok = { summary: "GET https://kronos.example/ answered 200.", body: 'It reads "Most routes: $0.02 USDC · Options IV: $0.03 · Forecasts: $0.10" and "Pay per call, no account… Workers paid since 2026-10-22, every day".', stuck: [] };
  assert.deepEqual(checkReport(ok, evidenceOf(page)), []);
  assert.ok(checkReport({ ...ok, body: 'It reads "Pay per call, no account… Workers paid since 2025, every day".' }, evidenceOf(page)).some((p) => /quotes/.test(p)));
});

test("an address with brackets in its query is read whole, and a quote of the report's own heading is the report's", () => {
  const url = "https://api.zerion.example/v1/wallets/0xd8dA6BF26964aF9D7eEd9e03E53415D37aA96045/portfolio?filter[positions]=only_simple";
  const record = request(url, { error: "waiting_for_funds", detail: "Your wallet holds 0 USDC.", asked: [asked] }, { ok: false });
  const report = { summary: `GET ${url} answered 402 (see [the call](${url})).`, body: '## Where I stopped\n\nThe call in "Where I stopped" asked 0.003 USDC on Base.', stuck: [] };
  assert.deepEqual(checkReport(report, evidenceOf(record)), []);
});

/** A command the agent ran in its workroom, and what it printed, as the transcript records them. */
function command(text: string, stdout: Buffer, stderr = Buffer.alloc(0)): Step[] {
  const id = `toolu_${++n}`;
  const stream = (b: Buffer) => ({ bytes: b.length, sha256: "0".repeat(64), cut: b.length > 32 << 10, head: b.subarray(0, b.length > 32 << 10 ? 16 << 10 : b.length).toString("base64"), headSha256: "0".repeat(64), tail: b.length > 32 << 10 ? b.subarray(-(16 << 10)).toString("base64") : "", tailSha256: "0".repeat(64) });
  return [
    { type: "tool_call", id, name: "shell", input: { command: text, timeout_s: 120 } },
    { type: "tool_result", id, name: "shell", ok: true, output: { exit: 0, signal: null, timedOut: false, killedFor: null, ms: 40, ends: 16 << 10, stdout: stream(stdout), stderr: stream(stderr) } },
  ];
}

test("in a workroom, the commands run and the output the model was shown are evidence, and the part it was not shown is not", () => {
  const counted = command("python3 count.py /in/rows.csv", Buffer.from("rows: 1204\nmalformed: 3\nrow 17: missing amount\nsource https://data.example/export.csv\n"));
  const report = {
    summary: "The file holds 1204 rows, 3 of them malformed.",
    body: 'Counted with `python3 count.py /in/rows.csv`. It printed "row 17: missing amount" for the first bad row; the rows came from https://data.example/export.csv.',
    stuck: [],
  };
  assert.deepEqual(checkReport(report, evidenceOf(counted)), []);

  // 40 KiB of output: the model was shown its first and last 16 KiB, and a count printed in the middle is not evidence.
  const long = Buffer.concat([Buffer.alloc(20 << 10, "."), Buffer.from(" total 98765 "), Buffer.alloc(20 << 10, ".")]);
  const problems = checkReport({ summary: "The total came to $98765.", body: "It printed one total.", stuck: [] }, evidenceOf(command("cat /in/total.txt", long)));
  assert.deepEqual(problems, ["It gives $98765, an amount the record does not show."]);
});
