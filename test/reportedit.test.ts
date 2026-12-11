import { test } from "node:test";
import assert from "node:assert/strict";
import { broughtIn, EDIT_CALLS, EDIT_OUTPUT, editBound, EDITOR, editReport, editRequest, quantifiedCuts, recordWords, type Edited } from "../src/reportedit.ts";
import type { RunDelivery } from "../src/runpart.ts";
import type { Finding } from "../src/runreport.ts";
import { record, request, TOKEN } from "./runreport.fixture.ts";

const finding = (over: Partial<Finding> = {}): Finding => ({ title: "The Overview page names the base URL", text: "The Overview page gives the base URL https://api.acme.example. It says nothing more about it.", requests: [1], support: [], detour: false, guess: false, ...over });
const delivery = (over: Partial<RunDelivery> = {}, summary = "The block endpoint answered once paid, and the Overview page gives the base URL."): { summary: string; run: RunDelivery } => ({ summary, run: { result: { reached: "partly", requests: [5] }, stops: [], findings: [finding()], ...over } });
const edits = (...answers: (Edited | Error)[]) => {
  const requests: ReturnType<typeof editRequest>[] = [];
  const call = async (request: ReturnType<typeof editRequest>) => {
    requests.push(request);
    const next = answers.shift();
    if (!next || next instanceof Error) throw next ?? new Error("no answer");
    return next;
  };
  return { requests, call };
};

test("an edit's request carries the rules, the desk's part for the result, the parts by number, and the rule a last try broke", () => {
  const request = editRequest({ model: "claude-opus-5-5", lines: record, delivery: delivery() });
  assert.equal(request.system, EDITOR);
  assert.equal(request.max_tokens, EDIT_OUTPUT);
  assert.match(EDITOR, /Replace words only to take out a claim the record does not show or a sentence about the sender, and then only with words that part already has or the desk's part shows\./);
  assert.match(EDITOR, /Keep the summary to two sentences and 60 words at most\./);
  const [desk, parts] = request.messages[0]!.content.map((b) => b.text);
  assert.match(desk!, /## Requests, in order/);
  assert.deepEqual(JSON.parse(parts!.replace(/^The parts to edit:\n/, "")).findings.map((f: { n: number }) => f.n), [1]);
  const again = editRequest({ model: "claude-opus-5-5", lines: record, delivery: delivery(), broke: "The summary runs to 3 sentences." });
  assert.match(again.messages[0]!.content.at(-1)!.text, /^Your last edit broke this rule of the desk's, so it was not kept: The summary runs to 3 sentences\./);
  assert.equal(editBound("claude-opus-5-5").estimated, true);
  assert.equal(EDIT_CALLS, 2);
});

test("an edit may bring in no fact its part does not name, and no word that neither its part nor the record holds", () => {
  const words = recordWords(record);
  assert.deepEqual(broughtIn("The quote endpoint asks for a payment and nothing more.", "The quote endpoint asks for a payment.", words), [], "deleting brings in nothing");
  assert.deepEqual(broughtIn("A payment, which the quote endpoint asks for.", "The quote endpoint asks for a payment.", words), [], "reordering, with function words, brings in nothing");
  assert.deepEqual(broughtIn("The quote endpoint asks for a payment.", "The quote endpoint demands a payment.", words), ['the word "demands"']);
  assert.deepEqual(broughtIn("The quote endpoint asks for a payment.", "The quote endpoint's answer asks for a payment.", words).filter((b) => b.includes("endpoint")), [], "a possessive is its word");
  assert.ok(broughtIn("The quote endpoint asks for a payment.", "The quote endpoint asks for 5 USDC.", words).includes('the fact "5"'), "a number its part does not give");
  assert.deepEqual(broughtIn("The quote endpoint asks for a payment.", 'The quote endpoint asks for a "payment".', words), ['the fact "\\"payment\\""']);
});

test("the editing pass keeps an edit that holds, with what went in and came out", async () => {
  const { requests, call } = edits({ summary: "The block endpoint answered once paid.", findings: [{ n: 1, text: "The Overview page gives the base URL https://api.acme.example." }] });
  const out = await editReport({ delivery: delivery(), lines: record, model: "claude-opus-5-5", call });
  assert.equal(requests.length, 1);
  assert.equal(out.summary, "The block endpoint answered once paid.");
  assert.equal(out.run.findings[0]!.text, "The Overview page gives the base URL https://api.acme.example.");
  assert.deepEqual(out.run.findings[0]!.requests, [1], "a finding keeps its requests and passages");
  assert.deepEqual(out.run.edit, { model: "claude-opus-5-5", before: { summary: delivery().summary, findings: [finding().text] }, after: { summary: "The block endpoint answered once paid.", findings: ["The Overview page gives the base URL https://api.acme.example."] }, kept: true, why: null, tries: 1 });
});

test("a summary over the rules' length gets one more try with the rule stated; any other failure keeps the report as delivered", async () => {
  const long = { summary: "The block endpoint answered. It answered once paid. The Overview page gives the base URL.", findings: [{ n: 1, text: finding().text }] };
  const short = { summary: "The block endpoint answered once paid.", findings: [{ n: 1, text: finding().text }] };
  const retried = edits(long, short);
  const kept = await editReport({ delivery: delivery(), lines: record, model: "claude-opus-5-5", call: retried.call });
  assert.equal(retried.requests.length, 2);
  assert.match(retried.requests[1]!.messages[0]!.content.at(-1)!.text, /^Your last edit broke this rule of the desk's, so it was not kept: The summary runs to 3 sentences/);
  assert.deepEqual([kept.summary, kept.run.edit.kept, kept.run.edit.tries], ["The block endpoint answered once paid.", true, 2]);

  const twice = edits(long, long);
  const notKept = await editReport({ delivery: delivery(), lines: record, model: "claude-opus-5-5", call: twice.call });
  assert.deepEqual([notKept.summary, notKept.run.edit.kept, notKept.run.edit.tries], [delivery().summary, false, 2]);
  assert.match(notKept.run.edit.why!, /^The code rules found in the edit what they had not found in the report: The summary/);

  const outside = edits({ summary: "The block endpoint demands payment.", findings: [{ n: 1, text: finding().text }] });
  const wrong = await editReport({ delivery: delivery(), lines: record, model: "claude-opus-5-5", call: outside.call });
  assert.equal(outside.requests.length, 1, "no second try for a word from outside");
  assert.deepEqual([wrong.summary, wrong.run.findings[0]!.text, wrong.run.edit.kept], [delivery().summary, finding().text, false]);

  const missing = edits({ summary: delivery().summary, findings: [] });
  assert.match((await editReport({ delivery: delivery(), lines: record, model: "claude-opus-5-5", call: missing.call })).run.edit.why!, /^The edit gave back findings none, not each of the report's\.$/);

  const failed = edits(new Error("overloaded"));
  const down = await editReport({ delivery: delivery(), lines: record, model: "claude-opus-5-5", call: failed.call });
  assert.deepEqual([down.summary, down.run.edit.kept, down.run.edit.why], [delivery().summary, false, "The edit did not come back: overloaded"]);
});

test("the parts go to the model masked as the report masks them, and a kept edit comes back masked", async () => {
  const withToken = delivery({ findings: [finding({ text: `The Sessions page gives the session ${TOKEN}. It says nothing more about it.` })] });
  const { requests, call } = edits({ summary: withToken.summary, findings: [{ n: 1, text: "The Sessions page gives the session [masked]." }] });
  const out = await editReport({ delivery: withToken, lines: record, model: "claude-opus-5-5", call });
  assert.ok(!JSON.stringify(requests[0]).includes(TOKEN), "the session's value never goes to the model");
  assert.equal(out.run.edit.kept, true, out.run.edit.why ?? "");
  assert.equal(out.run.findings[0]!.text, "The Sessions page gives the session [masked].");
  assert.ok(!JSON.stringify(out.run.edit).includes(TOKEN));
});

test("a pronoun may give way to a noun phrase from the same part, its title included, and to nothing from outside", async () => {
  const words = recordWords(record);
  assert.ok(!words.has("customer") && !words.has("buyer"), "the fixture's record has neither word");
  const payer = finding({ title: "A customer pays the first offer in full", text: "If it takes the first offer, it pays twice the documented price." });
  const kept = await editReport({ delivery: delivery({ findings: [payer] }), lines: record, model: "claude-opus-5-5", call: edits({ summary: delivery().summary, findings: [{ n: 1, text: "If a customer takes the first offer, it pays twice the documented price." }] }).call });
  assert.equal(kept.run.edit.kept, true, kept.run.edit.why ?? "");
  const outside = await editReport({ delivery: delivery({ findings: [payer] }), lines: record, model: "claude-opus-5-5", call: edits({ summary: delivery().summary, findings: [{ n: 1, text: "If a buyer takes the first offer, it pays twice the documented price." }] }).call });
  assert.match(outside.run.edit.why!, /finding 1, the word "buyer"/);
});

test("a summary the desk wrote from the record is the desk's: the edit leaves it as it is", async () => {
  const { call } = edits({ summary: "The block endpoint answered once paid.", findings: [{ n: 1, text: finding().text }] });
  const desk = delivery({ summaryFromRecord: true }, "The run reached the paid call and did not pay it.");
  const out = await editReport({ delivery: desk, lines: record, model: "claude-opus-5-5", call });
  assert.equal(out.summary, "The run reached the paid call and did not pay it.");
});

test("the edit is given the sentences said again to delete; one it keeps gets one more try, and an edit that held stays when that try does not", async () => {
  const title = "The Overview page gives the base URL and nothing more about it";
  const repeated = "The Overview page gives the base URL and nothing more.";
  const said = finding({ title, text: `${repeated} The block endpoint answered once paid.` });
  const given = delivery({ findings: [said] });
  const deleted = { summary: given.summary, findings: [{ n: 1, text: "The block endpoint answered once paid." }] };
  const kept = { summary: given.summary, findings: [{ n: 1, text: said.text }] };
  const once = edits(deleted);
  const out = await editReport({ delivery: given, lines: record, model: "claude-opus-5-5", call: once.call });
  assert.match(once.requests[0]!.messages[0]!.content.at(-1)!.text, /^Sentences the desk found said again[^]*- finding 1 \(its title says it\): "The Overview page gives the base URL and nothing more\."/);
  assert.deepEqual([out.run.findings[0]!.text, out.run.edit.kept, out.run.edit.tries], ["The block endpoint answered once paid.", true, 1]);

  const again = edits(kept, deleted);
  const second = await editReport({ delivery: given, lines: record, model: "claude-opus-5-5", call: again.call });
  assert.equal(again.requests.length, 2);
  assert.match(again.requests[1]!.messages[0]!.content.at(-1)!.text, /It kept sentences it was to delete: finding 1, "The Overview page gives the base URL and nothing more\."/);
  assert.deepEqual([second.run.findings[0]!.text, second.run.edit.tries], ["The block endpoint answered once paid.", 2]);

  const worse = edits({ ...kept, summary: "The block endpoint demands payment." }, { ...deleted, summary: "The block endpoint demands payment." });
  const held = await editReport({ delivery: given, lines: record, model: "claude-opus-5-5", call: worse.call });
  assert.equal(worse.requests.length, 1, "a word from outside is no edit to hold");
  assert.equal(held.run.edit.kept, false);
  const shorter = "The block endpoint answered once paid, and the Overview page gives the URL.";
  const failing = edits({ ...kept, summary: shorter }, new Error("overloaded"));
  const fallback = await editReport({ delivery: given, lines: record, model: "claude-opus-5-5", call: failing.call });
  assert.equal(failing.requests.length, 2);
  assert.deepEqual([fallback.summary, fallback.run.edit.kept, fallback.run.edit.tries], [shorter, true, 1], "the first edit held; the second try failing keeps it");
});

test("an edit keeps quantified sentences intact or deletes them whole", async () => {
  const delivered = "No paid text-to-speech call was made: the speech endpoint answered 402 with a $0.018 USDC quote, payable only in USDC on Base or in stablecoins on Tempo. The landing page led straight to a working quote.";
  const narrowed = "No paid text-to-speech call was made: the speech endpoint answered 402 with a $0.018 USDC quote, payable only in USDC on Base. The landing page led straight to a working quote.";
  assert.ok(quantifiedCuts(delivered, narrowed).length);
  assert.ok(quantifiedCuts(delivered, delivered.replace("payable only in", "payable in")).length, "the word alone, its clause kept");
  assert.ok(quantifiedCuts(delivered, "No paid text-to-speech call was made: the speech endpoint answered 402 with a $0.018 USDC quote. The landing page led straight to a working quote.").length, "punctuation alone cannot establish a clause's scope");
  assert.deepEqual(quantifiedCuts(delivered, "The landing page led straight to a working quote."), [], "its sentence deleted whole");
  assert.deepEqual(quantifiedCuts(delivered, "The landing page led straight to a working quote. No paid text-to-speech call was made: the speech endpoint answered 402 with a $0.018 USDC quote, payable only in USDC on Base or in stablecoins on Tempo."), [], "sentences moved");
  assert.ok(quantifiedCuts("Every pick has just one network.", "Every pick has one network.").length);
  assert.ok(quantifiedCuts("All five picks are weak, none tested.", "All five picks are weak.").length, "deleting a clause still changes its quantified sentence");
  assert.doesNotMatch(EDITOR, /The one exception|does not list for that request/, "an unlisted network is no longer the edit's to take out");
  assert.match(EDITOR, /Keep a sentence containing "only", "every", "all", "no", "none" or "just" exactly as it is, or delete the whole sentence/);

  const summary = delivered;
  const given = delivery({}, summary);
  const record = [...request("https://api.acme.example/v1/audio/speech", true, { request: 9, status: 402, contentType: "application/json", body: '{"detail":"x402: USDC on Base. MPP: tempo/charge on Tempo, in stablecoins."}', truncated: false })];
  const out = await editReport({ delivery: given, lines: record, model: "claude-opus-5-5", call: edits({ summary: narrowed, findings: [{ n: 1, text: finding().text }] }).call });
  assert.deepEqual([out.summary, out.run.edit.kept], [summary, false]);
  assert.match(out.run.edit.why!, /^The edit changed a sentence containing a quantifier: the summary/);
});

test("a shortened, reordered or re-scoped quantified claim is rejected before the edited report is kept", async () => {
  const cases = [
    ["The endpoint accepts only coins that are listed on the page and approved for payments on the named network.", "The endpoint accepts only coins."],
    ["The endpoint accepts only USDC, USDT and DAI.", "The endpoint accepts only USDC."],
    ["The endpoint accepts only these tokens: USDC and DAI.", "The endpoint accepts only these tokens: USDC."],
    ["Only admins can read files.", "Admins can read only files."],
    ["Only admins can read files.", "Not only admins can read files."],
    ["The test endpoint accepts only USDC.", "The endpoint accepts only USDC."],
    ["The endpoint returns no files.", "The endpoint returns files."],
    ["No one.", "One."],
    ["The endpoint returns files.", "The endpoint returns only files."],
    ["Only admins can read files.", "Only admins can read files. Admins can read only files."],
  ] as const;
  for (const [summary, changed] of cases) {
    const lines = request("https://api.acme.example/quote", true, { request: 1, status: 200, contentType: "text/plain", body: summary, truncated: false });
    const given = delivery({ result: { reached: "yes", requests: [1] }, findings: [] }, summary);
    const { call } = edits({ summary: changed, findings: [] });
    const out = await editReport({ delivery: given, lines, model: "claude-opus-5-5", call });
    assert.deepEqual([out.summary, out.run.edit.kept], [summary, false], `${summary} -> ${changed}`);
    assert.match(out.run.edit.why!, /^The edit changed a sentence containing a quantifier:/);
  }
});

test("unchanged sentences are matched once before deciding whether a quantified sentence was deleted", () => {
  const restricted = "The legacy endpoint accepts only USDC.";
  const current = "The current endpoint accepts USDT.";
  const summary = `${restricted} ${current}`;
  assert.deepEqual(quantifiedCuts(summary, current), [], "a similar sentence remains after a whole sentence is deleted");
  assert.deepEqual(quantifiedCuts(summary, `${current} ${restricted}`), [], "sentences may change order");
  assert.deepEqual(quantifiedCuts(`${restricted} ${restricted}`, restricted), [], "one copy is deleted");
  assert.ok(quantifiedCuts(restricted, `${restricted} ${restricted}`).length, "one source sentence cannot justify two copies");
  assert.ok(quantifiedCuts(summary, "The endpoint accepts USDT.").length, "a deletion alongside another rewrite is ambiguous");
  assert.deepEqual(quantifiedCuts(summary, `${restricted} The endpoint accepts USDT.`), [], "an intact quantified sentence does not prevent editing another sentence");
});

test("the edit is given the words of a payment the record does not show, and may put the 402's own \"asked\" in their place", async () => {
  const summary = "The block endpoint asked for a payment. The Overview price does not match the price charged.";
  const unpaid = [...request("https://api.acme.example/v1/block", true, { request: 1, status: 402, contentType: "application/json", body: '{"price":"0.01"}', truncated: false })];
  const given = delivery({ result: { reached: "no", requests: [] }, findings: [finding({ text: "The Overview page gives the base URL https://api.acme.example." })] }, summary);
  const fixed = { summary: "The block endpoint asked for a payment. The Overview price does not match the price asked.", findings: [{ n: 1, text: "The Overview page gives the base URL https://api.acme.example." }] };
  const { requests, call } = edits(fixed);
  const out = await editReport({ delivery: given, lines: unpaid, model: "claude-opus-5-5", call });
  assert.match(requests[0]!.messages[0]!.content.map((b) => b.text).join("\n"), /Words that say a payment was made, where the record shows none settled[^]*- the summary, "charged": "The Overview price does not match the price charged\."/);
  assert.deepEqual([out.summary, out.run.edit.kept], [fixed.summary, true], "\"asked\" is allowed in its place");
});
