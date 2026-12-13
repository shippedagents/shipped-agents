import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { concat, keccak256, stringToBytes, stringToHex, zeroHash } from "viem";
import { canonical } from "@shippedcalls/sdk";
import { signRead } from "../src/access.ts";
import { CheckFailed, createClient, Declined, DeskRefusal } from "../src/client.ts";
import { checkDelivery, cutText, DELIVERY_V1, DELIVERY_V2, deliveryOf, HEADING_CUT, OUTLINE_SECTIONS, outlineOf, outcomeOf, sectionsOf, STUCK_CUT, STUCK_POINTS, stuckOf, type DeliveryDocument } from "../src/delivery.ts";
import { termsOf } from "../src/quote.ts";
import { transcript } from "../src/transcript.ts";
import { until } from "./desk-world.ts";
import { hireWorld, type HireWorld } from "./hire-world.ts";

// Words that sit only in what step one must not show: a request's body, an answer, a stuck point's text, a payment's
// purpose and the agent's own summary, where an agent puts its best finding.
const MARKS = { body: "Pangolin31aa", answer: "Tapir77bc", stuck: "Kiwi90de", purpose: "Dugong12ef", summary: "Narwhal44ab", path: "Okapi55ff", site: "wallaby66gh" };

const dir = mkdtempSync(join(tmpdir(), "sa-delivery-"));
after(() => rmSync(dir, { recursive: true, force: true }));

/**
 * A report as the worker stores it: two requests and an answer each, a fetched page, two calls paid over x402 (one
 * answered with a success, one with an error) unless told not to, one payment and a stuck point.
 */
function reportWith({ salt = null as `0x${string}` | null, paidCalls = true, body = `# Result\n\n${MARKS.answer}`, stuck = [`The signup page asked for a phone: ${MARKS.stuck}.`], payments = [{ mark: "commissioned", product: null, chainId: 4663, amount: "1000000", asset: "0x0000000000000000000000000000000000000001", to: "0x00000000000000000000000000000000000000a1", via: null, purpose: `Quote ${MARKS.purpose}`, tx: `0x${"ab".repeat(32)}`, status: "settled" }] } = {}) {
  const tx = transcript(join(dir, `${crypto.randomUUID()}.jsonl`), { now: () => 1_800_000_000 });
  tx.add({ type: "brief", text: "Sign up and make a first paid call." });
  tx.add({ type: "tool_call", id: "c1", name: "http_request", input: { url: "https://api.example.com/v1/signup?ref=x", method: "POST", body: MARKS.body, purpose: "Sign up" } });
  tx.add({ type: "tool_result", id: "c1", name: "http_request", ok: true, output: { status: 201, body: MARKS.answer } });
  tx.add({ type: "tool_call", id: "c2", name: "http_request", input: { url: `https://api.example.com/v1/sellers/${MARKS.path}`, purpose: "First call" } });
  tx.add({ type: "tool_result", id: "c2", name: "http_request", ok: false, output: { status: 402 } });
  tx.add({ type: "server_tool", name: "web_fetch", input: { url: `https://${MARKS.site}.example/start` }, output: { text: MARKS.answer } });
  tx.add({ type: "tool_call", id: "c3", name: "notes_write", input: { name: "plan", text: "Pay, then deliver." } });
  if (paidCalls) {
    const paid = { amount: "0.25 USDG", chain: "Robinhood Chain", to: "0x00000000000000000000000000000000000000a1", mark: "commissioned", status: "settled", tx: `0x${"cd".repeat(32)}` };
    tx.add({ type: "tool_call", id: "c4", name: "http_request", input: { url: "https://api.example.com/v1/quote?pair=ETH", purpose: "Paid call" } });
    tx.add({ type: "tool_result", id: "c4", name: "http_request", ok: true, output: { status: 200, body: MARKS.answer, paid } });
    tx.add({ type: "tool_call", id: "c5", name: "http_request", input: { url: "https://api.example.com/v1/quote", purpose: "Paid call again" } });
    tx.add({ type: "tool_result", id: "c5", name: "http_request", ok: true, output: { status: 502, body: MARKS.answer, paid } });
  }
  const deliverable = { format: "shipped-agents/deliverable/v1", heading: "Delivered", taskId: "6f1c0b8e-1111-4111-8111-111111111111", product: "job", agentId: "12", agentWallet: "0x00000000000000000000000000000000000000c2", client: "0x00000000000000000000000000000000000000c1", engagementId: "7", jobId: "101", termsHash: `0x${"11".repeat(32)}`, summary: `The docs say 0.10 and the API asks 0.75: ${MARKS.summary}.`, body, stuck, payments, transcriptHead: tx.head(), ledgerHead: zeroHash, deliveredAt: 1_800_000_100 };
  const deliverableHash = keccak256(stringToBytes(canonical(deliverable)));
  tx.add({ type: "deliver", deliverable: deliverableHash });
  return canonical({ format: "shipped-agents/report/v1", deliverable, deliverableHash, transcript: tx.lines(), attestation: { type: "dev", quote: null, attestation: null, reportData: zeroHash }, ...(salt ? { salt } : {}) });
}

test("step one counts each checklist section from the report, binds each by its hash, and shows nothing the agent wrote", () => {
  const report = reportWith();
  const doc = deliveryOf(report, 1_800_000_200);
  assert.deepEqual(doc.counts, { requests: 5, payments: 1, stuck: 1, endpoints: 4, origins: 2 }, "four calls and a fetched page on two sites; notes are no request");
  assert.deepEqual(sectionsOf(JSON.parse(report)).endpoints, ["GET https://api.example.com/v1/quote", `GET https://api.example.com/v1/sellers/${MARKS.path}`, `GET https://${MARKS.site}.example/start`, "POST https://api.example.com/v1/signup"], "the sealed section holds each endpoint once, with no query");
  assert.doesNotMatch(canonical(doc), /api\.example\.com|https:/, "step one names no site the agent visited: on a brief that asks which vendors there are, they are the answer");
  assert.deepEqual(doc.delivered, { at: 1_800_000_100, deadline: 1_800_000_200 });
  assert.deepEqual(doc.outcome, { onTime: true, settled: [{ chainId: 4663, asset: "0x0000000000000000000000000000000000000001", amount: "1000000", payments: 1 }], paidCalls: { paid: 2, succeeded: 1 } }, "the desk read each paid call's own answer");
  assert.ok(!("result" in doc), "no line by the agent");
  assert.deepEqual(doc.payments.map((p) => [p.amount, p.to, p.tx]), [["1000000", "0x00000000000000000000000000000000000000a1", `0x${"ab".repeat(32)}`]]);
  assert.equal(doc.report.hash, keccak256(stringToBytes(report)));
  for (const [what, mark] of Object.entries(MARKS)) assert.ok(!canonical(doc).includes(mark), `step one holds no ${what}`);
  assert.deepEqual(checkDelivery(canonical(doc), report, DELIVERY_V1), [], "and the report holds every count it shows");
  assert.equal(deliveryOf(report, 1_800_000_050).outcome.onTime, false, "a delivery after the deadline says so");
  assert.equal(deliveryOf(report, null).outcome.onTime, null, "and terms with no deadline give no answer");
  const unpaid = deliveryOf(reportWith({ paidCalls: false }), 1_800_000_200).outcome;
  assert.ok(!("paidCalls" in unpaid), "with no paid call, the record cannot say which worked, so the field is left out");
  assert.deepEqual(deliveryOf(reportWith({ payments: [] }), 1_800_000_200).outcome.settled, [], "nothing settled, nothing summed");
});

test("a step one whose count of sites the report does not bear out fails the check", () => {
  const report = reportWith();
  const doc = deliveryOf(report, 1_800_000_200);
  assert.deepEqual(checkDelivery(canonical({ ...doc, counts: { ...doc.counts, origins: 3 } }), report, DELIVERY_V1), ["Step one counts 3 origins, and the report's requests went to 2."]);
});

test("each section's hash is salted with the report's own salt, so a short section cannot be confirmed by a guess", () => {
  const salt = `0x${"5a".repeat(32)}` as const;
  const report = reportWith({ salt });
  const doc = deliveryOf(report, 1_800_000_200);
  const sections = sectionsOf(JSON.parse(report));
  const guess = keccak256(stringToBytes(canonical(sections.stuck)));
  assert.notEqual(doc.sections.stuck, guess, "the stuck line, guessed right, does not give step one's hash without the salt");
  assert.equal(doc.sections.stuck, keccak256(concat([salt, stringToHex(canonical(sections.stuck))])));
  assert.deepEqual(checkDelivery(canonical(doc), report, DELIVERY_V1), [], "the released report carries the salt, so the check recomputes every hash");
  assert.ok(!canonical(doc).includes("5a5a5a"), "step one does not carry the salt");
  const other = reportWith({ salt: `0x${"6b".repeat(32)}` });
  assert.match(checkDelivery(canonical(doc), other, DELIVERY_V1).join(" "), /stuck section does not hash to the hash step one holds/);
});

test("a report that differs from its step one fails the check, naming the section", () => {
  const doc = canonical(deliveryOf(reportWith(), 1_800_000_200));
  const problems = (report: string) => checkDelivery(doc, report, DELIVERY_V1).join(" ");
  assert.match(problems(reportWith({ stuck: [] })), /stuck section does not hash to the hash step one holds for it\. Step one counts 1 stuck, and the report holds 0\./);
  assert.match(problems(reportWith({ payments: [] })), /payments section does not hash/);
  assert.match(problems(reportWith({ paidCalls: false })), /The report's record does not give the outcome step one shows\./);
  assert.equal(problems(`${reportWith()} `), "The report does not hash to the report hash step one holds.", "served with a byte more, it is not the report step one binds, whatever it counts");
  const edited = JSON.parse(doc) as DeliveryDocument;
  assert.match(checkDelivery(canonical({ ...edited, counts: { ...edited.counts, requests: 9 } }), JSON.stringify(JSON.parse(reportWith())), DELIVERY_V1).join(" "), /Step one counts 9 requests, and the report holds 5\./);
});

// A body as a job delivers it: text before the first heading, a table with links, a vendor under a heading of its own
// (deeper, so step one never shows it), a code block, a list and a heading that states its finding, which step one cuts
// to eight words.
const VENDOR = "Wombat88cd";
const BODY = `Read on 3 December. Sources: <https://a.example/one>.

# Summary

Five vendors, ranked by price. ${MARKS.answer}.

# Vendors compared

| Vendor | Price | Source |
| --- | --- | --- |
| Acme | 5 USDG | [pricing](https://acme.example/pricing) |
| Beta | 7 USDG | https://beta.example/plans |

## Acme ${VENDOR}

Starter plan at 5 USDG.

\`\`\`sh
curl https://acme.example/pricing
\`\`\`

# The cheapest vendor is Acme at five USDG a month for its starter plan

- Starter plan, ${MARKS.body}
- [Plan page](https://acme.example/starter)
`;

test("v1 is what it was: a job quoted before v2 gets a step one with no outline and no stuck points, checked as before", () => {
  const report = reportWith({ body: BODY });
  const doc = deliveryOf(report, 1_800_000_200);
  assert.deepEqual(doc, deliveryOf(report, 1_800_000_200, DELIVERY_V1), "v1 stays the default");
  assert.equal(doc.format, DELIVERY_V1);
  assert.ok(!("outline" in doc) && !("stuck" in doc), "no field of v2's");
  for (const [what, mark] of Object.entries(MARKS)) assert.ok(!canonical(doc).includes(mark), `v1 holds no ${what}`);
  assert.deepEqual(checkDelivery(canonical(doc), report, DELIVERY_V1), []);
  assert.deepEqual(checkDelivery(canonical({ ...doc, outline: outlineOf(BODY) }), report, DELIVERY_V1), ["The report's body does not have the outline step one shows."], "a v1 step one that grew an outline is not the one its job binds");
});

test("v2 shows the body's outline and every stuck point, and checks both against the released report", () => {
  const stuck = [`The signup page asked for a phone: ${MARKS.stuck}.`, "Beta's prices need an account, so they are from its public plans page."];
  const report = reportWith({ body: BODY, stuck });
  const doc = deliveryOf(report, 1_800_000_200, DELIVERY_V2);
  assert.equal(doc.format, DELIVERY_V2);
  assert.deepEqual(doc.outline, [
    { heading: null, cut: false, words: 6, tables: 0, links: 1, code: 0 },
    { heading: "Summary", cut: false, words: 6, tables: 0, links: 0, code: 0 },
    { heading: "Vendors compared", cut: false, words: 18, tables: 1, links: 2, code: 1 },
    { heading: "The cheapest vendor is Acme at five USDG", cut: true, words: 5, tables: 0, links: 1, code: 0 },
  ]);
  assert.ok(!canonical(doc).includes(VENDOR), "a deeper heading counts into its section, and its text is not shown");
  assert.deepEqual(doc.stuck, { points: stuck.map((text) => ({ text, cut: false })), more: 0 }, "the stuck points, in the agent's words");
  const { outline: _outline, stuck: _stuck, format: _format, ...rest } = doc;
  const { format: _v1, ...v1 } = deliveryOf(report, 1_800_000_200);
  assert.deepEqual(rest, v1, "and everything v1 shows, unchanged");
  for (const [what, mark] of Object.entries(MARKS).filter(([what]) => what !== "stuck")) assert.ok(!canonical(doc).includes(mark), `step one holds no ${what}`);
  assert.deepEqual(checkDelivery(canonical(doc), report, DELIVERY_V2), [], "the released report holds the outline and the stuck points step one showed");
});

test("a step one whose outline or stuck points the released report does not bear out fails the check", () => {
  const report = reportWith({ body: BODY });
  const doc = deliveryOf(report, 1_800_000_200, DELIVERY_V2);
  const check = (edited: DeliveryDocument) => checkDelivery(canonical(edited), report, DELIVERY_V2);
  const outline = doc.outline!;
  assert.deepEqual(check({ ...doc, outline: outline.map((s, i) => (i === 2 ? { ...s, words: 900 } : s)) }), ["The report's body does not have the outline step one shows."], "a section made to look longer");
  assert.deepEqual(check({ ...doc, outline: outline.map((s, i) => (i === 1 ? { ...s, heading: "Full results" } : s)) }), ["The report's body does not have the outline step one shows."], "a heading reworded");
  assert.deepEqual(check({ ...doc, outline: [...outline, { heading: "Appendix", cut: false, words: 400, tables: 2, links: 0, code: 0 }] }), ["The report's body does not have the outline step one shows."], "a section the report does not have");
  assert.deepEqual(check({ ...doc, stuck: { points: [], more: 0 } }), ["The report's stuck points are not the ones step one shows."], "a stuck point left out");
  assert.deepEqual(check({ ...doc, stuck: { points: [{ text: "Nothing blocked the work.", cut: false }], more: 0 } }), ["The report's stuck points are not the ones step one shows."], "a stuck point reworded");
  assert.deepEqual(check({ ...doc, stuck: { ...doc.stuck!, more: 3 } }), ["The report's stuck points are not the ones step one shows."], "more of them than the report holds");
  assert.deepEqual(checkDelivery(canonical(deliveryOf(report, 1_800_000_200, DELIVERY_V1)), report, DELIVERY_V2), ["Step one is in shipped-agents/delivery/v1, and the job's terms name shipped-agents/delivery/v2."], "a v1 step one for a v2 job fails, whatever it claims to be");
  const { outline: _gone, ...without } = doc;
  assert.deepEqual(check(without as DeliveryDocument), ["The report's body does not have the outline step one shows."], "a v2 step one with no outline");
  // The report's body itself changed after step one was bound: its hash fails, and so does the outline.
  assert.ok(checkDelivery(canonical(doc), reportWith({ body: `${BODY}\n## Appendix\n\nMore.` }), DELIVERY_V2).includes("The report's body does not have the outline step one shows."));
});

test("a heading longer than eight words is cut to its first eight, and its section is still shown", () => {
  assert.deepEqual(HEADING_CUT, { words: 8, chars: 80, unspaced: 24 });
  const [long] = outlineOf("## The cheapest vendor is Acme at five USDG a month for its starter plan\n\nTwo words.");
  assert.deepEqual(long, { heading: "The cheapest vendor is Acme at five USDG", cut: true, words: 2, tables: 0, links: 0, code: 0 });
  const [eight] = outlineOf("# One two three four five six seven eight");
  assert.deepEqual([eight!.heading, eight!.cut], ["One two three four five six seven eight", false], "eight words are kept whole");
  const [dashed] = outlineOf("# Acme-5-USDG-Beta-7-USDG-Gamma-9-USDG-Delta-11-USDG");
  assert.deepEqual([dashed!.heading, dashed!.cut], ["Acme-5-USDG-Beta-7-USDG-Gamma-9", true], "words joined by dashes count one by one");
  const joined = "AcmeFiveUsdgBetaSevenUsdgGammaNineUsdgDeltaElevenUsdgEpsilonThirteenUsdgZetaFifteenUsdgEtaSeventeen";
  const [one] = outlineOf(`# ${joined}`);
  assert.deepEqual([one!.heading, one!.cut], [joined.slice(0, 80), true], "one word run long is cut at 80 characters");
  const [marked] = outlineOf("### **Method**, with [sources](https://a.example)");
  assert.deepEqual(marked, { heading: "Method, with sources", cut: false, words: 0, tables: 0, links: 1, code: 0 }, "a heading's markup is dropped, and its link counted");
  assert.deepEqual(outlineOf("Setext heading\n==\n\n```\n# not a heading\n```"), [{ heading: "Setext heading", cut: false, words: 0, tables: 0, links: 0, code: 1 }], "read as the web app renders the body");
});

test("the outline shows the top-level headings alone: thirty vendors under one heading each show none of their names", () => {
  const vendors = Array.from({ length: 30 }, (_, i) => `## Vendor${i + 1}Quokka at ${i + 5} USDG\n\nPlan page: https://v${i + 1}.example/plans`).join("\n\n");
  const body = `# Vendors compared\n\nThirty vendors, cheapest first.\n\n${vendors}`;
  const outline = outlineOf(body);
  assert.deepEqual(outline, [{ heading: "Vendors compared", cut: false, words: 4 + 30 * (4 + 3), tables: 0, links: 30, code: 0 }], "one section, the thirty counted into it");
  assert.doesNotMatch(canonical(outline), /Quokka/, "and no vendor's name");
  const report = reportWith({ body });
  assert.deepEqual(checkDelivery(canonical(deliveryOf(report, null, DELIVERY_V2)), report, DELIVERY_V2), []);
});

test("the outline shows twelve top-level sections at most, and the rest on one line with their size and no heading", () => {
  assert.equal(OUTLINE_SECTIONS, 12);
  const body = Array.from({ length: 15 }, (_, i) => `# Part ${i + 1} Okapi${i + 1}\n\nThree words here.`).join("\n\n");
  const outline = outlineOf(body);
  assert.deepEqual(outline.slice(0, 12).map((s) => s.heading), Array.from({ length: 12 }, (_, i) => `Part ${i + 1} Okapi${i + 1}`));
  assert.deepEqual(outline.slice(12), [{ heading: null, cut: false, words: 3 * (3 + 3), tables: 0, links: 0, code: 0, more: 3 }], "3 more sections, their headings counted as words");
  for (const n of [13, 14, 15]) assert.ok(!canonical(outline).includes(`Okapi${n}`), `the heading of section ${n} is not shown`);
  const report = reportWith({ body });
  const doc = deliveryOf(report, null, DELIVERY_V2);
  assert.deepEqual(checkDelivery(canonical(doc), report, DELIVERY_V2), []);
  assert.deepEqual(checkDelivery(canonical({ ...doc, outline: doc.outline!.map((s) => (s.more ? { ...s, more: 1 } : s)) }), report, DELIVERY_V2), ["The report's body does not have the outline step one shows."], "the count of the rest is bound too");
});

test("words glued by invisible characters count one by one: a zero-width space, a joiner or a soft hyphen is a break", () => {
  const words = ["Acme", "5", "USDG", "Beta", "7", "USDG", "Gamma", "9", "USDG", "Delta", "11"];
  for (const glue of ["\u200b", "\u200c", "\u200d", "\u2060", "\ufeff", "\u00ad", "\u200e"]) {
    const [s] = outlineOf(`# ${words.join(glue)}`);
    assert.deepEqual([s!.heading, s!.cut], ["Acme 5 USDG Beta 7 USDG Gamma 9", true], `glued with U+${glue.codePointAt(0)!.toString(16).toUpperCase().padStart(4, "0")}`);
  }
  assert.deepEqual(cutText(`A stuck point ${"word\u200b".repeat(40)}`, STUCK_CUT).cut, true, "and in a stuck point");
});

test("text in a script written without spaces is cut by characters: Japanese and Chinese headings at 24", () => {
  const japanese = "東京都内のクラウド事業者の料金比較と各社の無料枠についての調査結果";
  const chinese = "云服务供应商价格比较以及每家公司免费额度的详细调查结果汇总";
  for (const heading of [japanese, chinese]) {
    const [s] = outlineOf(`# ${heading}\n\n本文。`);
    assert.deepEqual([s!.heading, s!.cut], [Array.from(heading).slice(0, 24).join(""), true]);
  }
  assert.deepEqual(outlineOf("# 料金比較\n\n本文。").map((s) => [s.heading, s.cut]), [["料金比較", false]], "a short one is whole");
  const mixed = "Acme の料金と各社の無料枠についての詳しい調査結果のまとめ";
  assert.deepEqual(outlineOf(`# ${mixed}`).map((s) => s.heading), [Array.from(mixed).slice(0, 24).join("")], "mixed with Latin, still by characters");
  assert.deepEqual(cutText(japanese.repeat(4), STUCK_CUT), { text: Array.from(japanese.repeat(4)).slice(0, 75).join(""), cut: true }, "a stuck point at 75");
});

test("a brief that asks for vendors with prices as stuck points shows ten cut lines at most, with no address", () => {
  assert.deepEqual([STUCK_POINTS, STUCK_CUT.words], [10, 25]);
  const stuck = Array.from({ length: 30 }, (_, i) => `Vendor${i + 1}Quokka: the starter plan is ${i + 5} USDG a month, see https://v${i + 1}.example/pricing or [its plans page](https://v${i + 1}.example/plans) and www.v${i + 1}.example, billed yearly with 2 GB of storage and 10 GB of egress included each month, support by email only`);
  const shown = stuckOf(stuck);
  assert.equal(shown.points.length, 10);
  assert.equal(shown.more, 20);
  assert.ok(shown.points.every((p) => p.cut), "each one cut");
  assert.doesNotMatch(canonical(shown), /https?:|www\.|\.example/, "no address, in any form");
  assert.deepEqual(shown.points[0], { text: "Vendor1Quokka: the starter plan is 5 USDG a month, see (link) or its plans page and (link), billed yearly with 2 GB of storage and", cut: true });
  assert.deepEqual(stuckOf(["The quote page (acme.example/pricing) asked for a phone number."]).points[0]!.text, "The quote page ((link)) asked for a phone number.", "a host with a path is an address");
  assert.deepEqual(stuckOf(["Plans cost 0.25/month; the docs say e.g. 5."]).points[0]!.text, "Plans cost 0.25/month; the docs say e.g. 5.", "a price per month is not");
  const report = reportWith({ stuck });
  const doc = deliveryOf(report, null, DELIVERY_V2);
  assert.equal(doc.counts.stuck, 30, "the count is all of them");
  assert.deepEqual(checkDelivery(canonical(doc), report, DELIVERY_V2), []);
});

test("stuck points hide bare hosts, email addresses and protocol-relative addresses", () => {
  const points = [
    "Could not access acme.example.",
    "Could not access //acme.example.",
    "Could not contact help+plans@acme.example.",
    "Could not access <api.acme.example:8443/pricing?plan=starter#limits>.",
    "Could not follow [acme.example](https://elsewhere.example/start).",
    "Could not access acme.example?plan=starter.",
  ];
  const shown = stuckOf(points);
  assert.deepEqual(shown.points.map((p) => p.text), [
    "Could not access (link).",
    "Could not access (link).",
    "Could not contact (link).",
    "Could not access (link).",
    "Could not follow (link).",
    "Could not access (link).",
  ]);
  assert.ok(shown.points.every((p) => !p.cut));
  assert.doesNotMatch(canonical(shown), /acme|example|help|starter|8443/);
});

test("how v2 reads a body is pinned: any change to it is a new step-one format", () => {
  const cases = JSON.parse(readFileSync(join(import.meta.dirname, "fixtures", "step-one-outline.json"), "utf8")) as { name: string; body: string; outline: unknown }[];
  for (const c of cases) assert.deepEqual(outlineOf(c.body), c.outline, `${c.name}: the v2 outline of this body changed, so step ones already posted would no longer check. Make the change a new step-one format.`);
});

let h: HireWorld;
before(async () => {
  h = await hireWorld();
});
after(() => h.stop());

test("a job delivered in two steps posts step one's hash as its evidence and serves step one by the report's reading rule", async () => {
  const buyer = await h.client(20_000_000n);
  const reviewer = await h.client();
  const stranger = await h.client();
  const deadline = Math.floor(Date.now() / 1000) + 2 * 3600;
  const q = await h.quote({ product: "job", client: buyer.address, title: "Market scan", brief: "Find the five largest x402 sellers on Base and list them with sources.", amount: "10", deadline, reviewer: reviewer.address });
  const accepted = await h.post(`/v1/quotes/${q.quoteId}/accept`, { signature: await h.sign(buyer, q) });
  const taskId = ((await accepted.json()) as { task: { id: string } }).task.id;
  await until(() => h.store.tasks.get(taskId)!.state === "awaiting_funds", "the job to open");
  h.fundJob();
  await h.deliver(taskId, { payments: [await h.pay(stranger.address, 250_000n)] });
  assert.equal((await h.request(`/v1/tasks/${taskId}/delivery`)).status, 404, "nothing before the evidence is made");
  await h.postDelivered(taskId);

  const task = h.store.tasks.get(taskId)!;
  const evidence = h.desk.hooks.evidenceFor(task, task.report!);
  assert.equal(evidence.uri, `${h.config.publicUrl}/v1/tasks/${taskId}/deliveries/1`, "the evidence names the first delivery's own address");
  assert.equal(evidence.hash, keccak256(stringToBytes(task.delivery!)), "the job's evidence is step one's hash");
  const view = (await (await h.request(`/v1/tasks/${taskId}`)).json()) as { delivery: string | null };
  assert.equal(view.delivery, `${h.config.publicUrl}/v1/tasks/${taskId}/delivery`);

  assert.equal((await h.request(`/v1/tasks/${taskId}/delivery`)).status, 401, "a parties job's step one needs a read proof");
  assert.equal((await h.request(`/v1/tasks/${taskId}/delivery`, { headers: await signRead(stranger, taskId, h.config.publicUrl) })).status, 403);
  for (const party of [buyer, reviewer]) {
    const served = await h.request(`/v1/tasks/${taskId}/delivery`, { headers: await signRead(party, taskId, h.config.publicUrl) });
    assert.equal(served.status, 200);
    assert.equal(await served.text(), task.delivery);
  }
  const doc = JSON.parse(task.delivery!) as DeliveryDocument;
  assert.equal(doc.counts.payments, 1);
  const salt = (JSON.parse(task.report!) as { salt?: string }).salt;
  assert.match(salt ?? "", /^0x[0-9a-f]{64}$/, "the sealed report keeps the salt its step one's hashes are salted with");
  assert.notEqual(doc.sections.payments, keccak256(stringToBytes(canonical(sectionsOf(JSON.parse(task.report!)).payments))));
  assert.equal(doc.delivered.deadline, deadline);

  // The reviewer rules on step one: the client checks its hash is the job's evidence and its payments are on chain.
  const reading = createClient({ desk: h.config.publicUrl, chainId: 31337, rpc: h.w.url, wallet: reviewer, fetch: h.fetcher(), maxWait: 1 });
  const stepOne = await reading.delivery(taskId);
  const checked = (name: string) => stepOne.verdict.checks.find((c) => c.name === name);
  assert.ok(checked("evidence")?.ok, checked("evidence")?.detail);
  assert.match(checked("evidence")!.detail, /is this step one's hash/);
  assert.ok(checked("payments")?.ok, checked("payments")?.detail);

  // Once the worker reads the acceptance on chain, the report is released and held to step one.
  h.store.tasks.update(taskId, { released_at: Math.floor(Date.now() / 1000) });
  const read = await reading.report(taskId, { allowUnattested: true });
  const check = (name: string) => read.verdict.checks.find((c) => c.name === name);
  assert.ok(check("delivery")?.ok, check("delivery")?.detail);
  assert.ok(check("evidence")?.ok, check("evidence")?.detail);
});

/** A job quoted, accepted, funded and delivered with `BODY` and a stuck point, its step one posted as the evidence. */
async function deliveredJob(visibility: "public" | "parties", terms?: (row: Record<string, unknown>) => Record<string, unknown>) {
  const buyer = await h.client(20_000_000n);
  const reviewer = await h.client();
  const q = await h.quote({ product: "job", client: buyer.address, title: "Vendor scan", brief: "Compare five vendors' starter plans, with sources.", amount: "10", deadline: Math.floor(Date.now() / 1000) + 2 * 3600, reviewer: reviewer.address, visibility });
  if (terms) {
    // The terms as a desk quoted them before v2, hashed and signed as such.
    const row = h.store.quotes.get(q.quoteId)!;
    const document = canonical(terms(JSON.parse(row.terms) as Record<string, unknown>));
    const termsHash = keccak256(stringToBytes(document));
    h.store.db.prepare("update quotes set terms = ?, terms_hash = ?, message = ? where id = ?").run(document, termsHash, JSON.stringify({ ...JSON.parse(row.message), termsHash }), q.quoteId);
    q.typedData.message.termsHash = termsHash;
  }
  const accepted = await h.post(`/v1/quotes/${q.quoteId}/accept`, { signature: await h.sign(buyer, q) });
  const taskId = ((await accepted.json()) as { task: { id: string } }).task.id;
  await until(() => h.store.tasks.get(taskId)!.state === "awaiting_funds", "the job to open");
  h.fundJob();
  await h.deliver(taskId, { body: BODY, stuck: [`The signup page asked for a phone: ${MARKS.stuck}.`] });
  await h.postDelivered(taskId);
  return { buyer, reviewer, taskId };
}

test("a v2 step one is read by the job's parties alone while the report is sealed, public job or not, and checked in the library", async () => {
  const { buyer, reviewer, taskId } = await deliveredJob("public");
  const stranger = await h.client();
  const doc = JSON.parse(h.store.tasks.get(taskId)!.delivery!) as DeliveryDocument;
  assert.equal(doc.format, DELIVERY_V2, "a job quoted now names v2 in its terms");
  assert.deepEqual(doc.outline!.map((s) => s.heading), [null, "Summary", "Vendors compared", "The cheapest vendor is Acme at five USDG"]);
  assert.deepEqual(doc.stuck, { points: [{ text: `The signup page asked for a phone: ${MARKS.stuck}.`, cut: false }], more: 0 });

  const unsigned = await h.request(`/v1/tasks/${taskId}/delivery`);
  assert.equal(unsigned.status, 401, "it quotes the agent's words, so nobody reads it unsigned");
  assert.match(((await unsigned.json()) as { detail: string }).detail, /^Only the client and the reviewer can read step one of this delivery\./);
  assert.equal((await h.request(`/v1/tasks/${taskId}/delivery`, { headers: await signRead(stranger, taskId, h.config.publicUrl) })).status, 403, "nor anyone but a party");
  for (const party of [buyer, reviewer]) {
    const served = await h.request(`/v1/tasks/${taskId}/delivery`, { headers: await signRead(party, taskId, h.config.publicUrl) });
    assert.equal(served.status, 200);
    assert.equal(served.headers.get("cache-control"), "private, no-store");
    assert.equal(await served.text(), h.store.tasks.get(taskId)!.delivery);
  }

  // The library reads a public job's step one unsigned first, and signs when the desk asks for a party.
  const reading = createClient({ desk: h.config.publicUrl, chainId: 31337, rpc: h.w.url, wallet: reviewer, fetch: h.fetcher(), maxWait: 1 });
  const stepOne = await reading.delivery(taskId, { allowUnattested: true });
  assert.deepEqual(stepOne.verdict.failures, [], JSON.stringify(stepOne.verdict.checks));
  assert.deepEqual(stepOne.delivery!.stuck, doc.stuck);
  const anyone = createClient({ desk: h.config.publicUrl, chainId: 31337, rpc: h.w.url, fetch: h.fetcher(), maxWait: 1 });
  await assert.rejects(anyone.delivery(taskId), (e: unknown) => e instanceof DeskRefusal && e.status === 401);

  // A desk that served v1 for it would hide what the client signed for: the library fails step one.
  const v1 = canonical(deliveryOf(h.store.tasks.get(taskId)!.report!, doc.delivered.deadline, DELIVERY_V1));
  const kept = h.store.tasks.get(taskId)!.delivery!;
  h.store.tasks.update(taskId, { delivery: v1 });
  const downgraded = await reading.delivery(taskId, { allowUnattested: true });
  assert.equal(downgraded.verdict.checks.find((c) => c.name === "format")?.detail, "Step one is in shipped-agents/delivery/v1, and the job's terms name shipped-agents/delivery/v2.");
  assert.ok(downgraded.verdict.checks.find((c) => c.name === "step_one")?.ok, "it is still this task's");
  h.store.tasks.update(taskId, { delivery: kept });

  // Released on the acceptance: a public job's report is anyone's, and so is its step one.
  h.store.tasks.update(taskId, { released_at: Math.floor(Date.now() / 1000) });
  const open = await h.request(`/v1/tasks/${taskId}/delivery`);
  assert.equal(open.status, 200);
  assert.equal(await open.text(), kept);
  const read = await anyone.report(taskId, { allowUnattested: true });
  assert.ok(read.verdict.checks.find((c) => c.name === "delivery")?.ok, read.verdict.checks.find((c) => c.name === "delivery")?.detail);
});

test("when the desk does not serve the job's terms, step one's format and the report's match to it are not checked, never passed", async () => {
  const { reviewer, taskId } = await deliveredJob("parties");
  const desk = h.fetcher();
  const noTerms: typeof fetch = async (input, init) => (new URL(input instanceof Request ? input.url : String(input)).pathname.startsWith("/v1/terms/") ? new Response(JSON.stringify({ error: "not_found", detail: "No terms have that hash." }), { status: 404, headers: { "content-type": "application/json" } }) : desk(input, init));
  const reading = createClient({ desk: h.config.publicUrl, chainId: 31337, rpc: h.w.url, wallet: reviewer, fetch: noTerms, maxWait: 1 });
  const stepOne = await reading.delivery(taskId, { allowUnattested: true });
  assert.equal(stepOne.verdict.checks.find((c) => c.name === "format"), undefined, "not a pass");
  assert.match(stepOne.verdict.notChecked.find((c) => c.name === "format")?.detail ?? "", /^Step one's format was not checked against the job's terms: the desk did not serve them \(No terms have that hash\.\)/);
  h.store.tasks.update(taskId, { released_at: Math.floor(Date.now() / 1000) });
  const read = await reading.report(taskId, { allowUnattested: true });
  assert.equal(read.verdict.checks.find((c) => c.name === "delivery"), undefined, "not a pass");
  assert.match(read.verdict.notChecked.find((c) => c.name === "delivery")?.detail ?? "", /^The report was not checked against step one, since the job's terms name its format and the desk did not serve them/);
});

test("acceptance requires a checked format when a later terms read recovers", async () => {
  const { reviewer, taskId } = await deliveredJob("parties");
  const desk = h.fetcher();
  let termsReads = 0;
  let reviews = 0;
  let lines: string[] = [];
  const missingFirst: typeof fetch = async (input, init) => {
    if (new URL(input instanceof Request ? input.url : String(input)).pathname.startsWith("/v1/terms/") && ++termsReads === 1) return new Response(JSON.stringify({ error: "not_found", detail: "No terms have that hash." }), { status: 404, headers: { "content-type": "application/json" } });
    return desk(input, init);
  };
  const reading = createClient({
    desk: h.config.publicUrl, chainId: 31337, rpc: h.w.url, wallet: reviewer, fetch: missingFirst, maxWait: 1,
    jobs: () => ({ get: async () => ({ state: "delivered" }), accept: async () => assert.fail("No ruling should be sent.") }) as never,
    confirm: (step) => {
      if (step.kind !== "review") return true;
      reviews++;
      lines = step.lines;
      return false;
    },
  });
  await assert.rejects(reading.accept(taskId, "", { allowUnattested: true }), (e: unknown) => e instanceof CheckFailed && e.check === "format");
  assert.equal(termsReads, 2, "the reviewer terms read recovered, but the format was never checked");
  assert.equal(reviews, 0, "no ruling was proposed");
  await assert.rejects(reading.accept(taskId, "", { allowUnattested: true }), Declined);
  assert.equal(reviews, 1, "a fresh read checks the format and reaches confirmation");
  termsReads = 0;
  await assert.rejects(reading.accept(taskId, "", { force: true, allowUnattested: true }), Declined);
  assert.equal(reviews, 2, "an explicit override reaches confirmation");
  assert.ok(lines.some((line) => /Accepted without these checks:.*format/.test(line)), "the override keeps the missing format check visible");
});

test("a revision after reading step one requires a new read before acceptance", async () => {
  h.store.db.prepare("delete from rate_buckets").run();
  const { reviewer, taskId } = await deliveredJob("parties");
  const reading = createClient({
    desk: h.config.publicUrl, chainId: 31337, rpc: h.w.url, wallet: reviewer, fetch: h.fetcher(), maxWait: 1,
    jobs: () => ({ get: async () => ({ state: "in_progress" }) }) as never,
    confirm: (step) => step.kind !== "review",
  });
  const opts = { allowUnattested: true };
  await reading.delivery(taskId, opts);
  const report = JSON.parse(h.store.tasks.get(taskId)!.report!);
  report.deliverable.body = "# New findings\n\nThe answer changed.";
  h.store.tasks.update(taskId, { report: canonical(report) });
  await h.postDelivered(taskId);
  await assert.rejects(reading.accept(taskId, "", { ...opts, force: true }), (e: unknown) => e instanceof CheckFailed && e.check === "evidence" && /since you read/.test(e.message));
  await reading.delivery(taskId, opts);
  await assert.rejects(reading.accept(taskId, "", opts), Declined);
});

test("a revision that lands during confirmation stops the ruling before the wallet sends it", async () => {
  h.store.db.prepare("delete from rate_buckets").run();
  const { reviewer, taskId } = await deliveredJob("parties");
  const reading = createClient({
    desk: h.config.publicUrl, chainId: 31337, rpc: h.w.url, wallet: reviewer, fetch: h.fetcher(), maxWait: 1,
    jobs: () => ({ get: async () => ({ state: "in_progress" }), accept: async () => assert.fail("A changed delivery was accepted.") }) as never,
    confirm: async (step) => {
      if (step.kind === "review") {
        const report = JSON.parse(h.store.tasks.get(taskId)!.report!);
        report.deliverable.body = "# New findings\n\nThe answer changed.";
        h.store.tasks.update(taskId, { report: canonical(report) });
        await h.postDelivered(taskId);
      }
      return true;
    },
  });
  await assert.rejects(reading.accept(taskId, "", { allowUnattested: true }), (e: unknown) => e instanceof CheckFailed && e.check === "evidence" && /changed while/.test(e.message));
});

test("forcing acceptance still requires terms with a verified hash", async () => {
  const { reviewer, taskId } = await deliveredJob("parties");
  const desk = h.fetcher();
  for (const [status, body] of [[404, JSON.stringify({ error: "not_found", detail: "No terms have that hash." })], [200, "{}"]] as const) {
    let reviews = 0;
    const noTerms: typeof fetch = async (input, init) => new URL(input instanceof Request ? input.url : String(input)).pathname.startsWith("/v1/terms/") ? new Response(body, { status, headers: { "content-type": "application/json" } }) : desk(input, init);
    const reading = createClient({ desk: h.config.publicUrl, chainId: 31337, rpc: h.w.url, wallet: reviewer, fetch: noTerms, maxWait: 1, confirm: (step) => { if (step.kind === "review") reviews++; return true; } });
    await assert.rejects(reading.accept(taskId, "", { force: true, allowUnattested: true }), (e: unknown) => status === 404 ? e instanceof DeskRefusal && e.status === 404 : e instanceof CheckFailed && e.check === "terms");
    assert.equal(reviews, 0);
  }
});

test("a job quoted before v2 keeps a v1 step one, read and checked as before", async () => {
  const { taskId } = await deliveredJob("public", ({ stepOne: _v2, ...terms }) => terms);
  const doc = JSON.parse(h.store.tasks.get(taskId)!.delivery!) as DeliveryDocument;
  assert.equal(doc.format, DELIVERY_V1);
  assert.ok(!("outline" in doc) && !("stuck" in doc));
  assert.ok(!h.store.tasks.get(taskId)!.delivery!.includes(MARKS.stuck), "the stuck point stays sealed");
  assert.equal((await h.request(`/v1/tasks/${taskId}/delivery`)).status, 200, "a public job's v1 step one is anyone's, as it was");
  const anyone = createClient({ desk: h.config.publicUrl, chainId: 31337, rpc: h.w.url, fetch: h.fetcher(), maxWait: 1 });
  const stepOne = await anyone.delivery(taskId, { allowUnattested: true });
  assert.deepEqual(stepOne.verdict.failures, [], JSON.stringify(stepOne.verdict.checks));
  h.store.tasks.update(taskId, { released_at: Math.floor(Date.now() / 1000) });
  const read = await anyone.report(taskId, { allowUnattested: true });
  assert.ok(read.verdict.checks.find((c) => c.name === "delivery")?.ok, read.verdict.checks.find((c) => c.name === "delivery")?.detail);
});

test("a run, and a job whose terms predate v2, are delivered whole with no step one", async () => {
  const buyer = await h.client(10_000_000n);
  const run = await h.quote({ product: "run", client: buyer.address, docsUrl: "https://docs.example.com", brief: "Sign up from the docs and make one paid call.", visibility: "public" });
  const row = h.store.quotes.get(run.quoteId)!;
  h.store.tasks.add({ id: crypto.randomUUID(), product: "run", quote_id: row.id, engagement_id: null, agent_id: h.agentId, client: buyer.address, job_id: null, payment_key: null, signature: null, parent: null, brief: null, state: "working" });
  const taskId = h.store.tasks.forQuote(row.id)!.id;
  await h.deliver(taskId);
  const task = h.store.tasks.get(taskId)!;
  assert.equal(h.desk.hooks.evidenceFor({ ...task, job_id: "1" }, task.report!).uri, `${h.config.publicUrl}/v1/tasks/${taskId}/report`);
  assert.equal(h.store.tasks.get(taskId)!.delivery, null);
  const none = await h.request(`/v1/tasks/${taskId}/delivery`);
  assert.equal(none.status, 404);
  assert.match(await none.text(), /delivered whole, with no step one/);

  // A job quoted before v2, its row as that desk wrote it: the envelope stays its evidence, as its client signed for.
  const reviewer = await h.client();
  const q = await h.quote({ product: "job", client: buyer.address, title: "Gas report", brief: "A one-page report on median gas for the past week, with sources.", amount: "10", deadline: Math.floor(Date.now() / 1000) + 2 * 3600, reviewer: reviewer.address });
  const quoted = h.store.quotes.get(q.quoteId)!;
  const { private: _hash, ...words } = termsOf(quoted);
  const document = canonical({ ...words, format: "shipped-agents/terms/v1" });
  h.store.db.prepare("update quotes set terms = ?, terms_hash = ?, private = null where id = ?").run(document, keccak256(stringToBytes(document)), q.quoteId);
  const jobTask = crypto.randomUUID();
  h.store.tasks.add({ id: jobTask, product: "job", quote_id: q.quoteId, engagement_id: "1", agent_id: h.agentId, client: buyer.address, job_id: "1", payment_key: null, signature: null, parent: null, brief: null, state: "working" });
  await h.deliver(jobTask);
  const old = h.store.tasks.get(jobTask)!;
  assert.equal(h.desk.hooks.evidenceFor(old, old.report!).uri, `${h.config.publicUrl}/v1/tasks/${jobTask}/envelope`);
  assert.equal(h.store.tasks.get(jobTask)!.delivery, null);
});

test("step one sums a payment the chain shows used with the settled ones; a report made before the status holds none", () => {
  const payment = (status: string, amount: string) => ({ mark: "earned", product: null, chainId: 4663, amount, asset: "0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168", to: "0x00000000000000000000000000000000000000b1", tx: null, status });
  const report = (payments: ReturnType<typeof payment>[]) => ({ deliverable: { payments, deliveredAt: 1 }, transcript: [] }) as unknown as Parameters<typeof outcomeOf>[0];
  assert.deepEqual(outcomeOf(report([payment("settled", "1000000"), payment("used", "2000000"), payment("sent", "4000000")]), null).settled, [{ chainId: 4663, asset: "0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168", amount: "3000000", payments: 2 }]);
  assert.deepEqual(outcomeOf(report([payment("settled", "1000000"), payment("sent", "4000000")]), null).settled, [{ chainId: 4663, asset: "0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168", amount: "1000000", payments: 1 }], "an earlier report's figure is what its step one showed");
});
