import { test } from "node:test";
import assert from "node:assert/strict";
import { posix } from "node:path";
import { privateKeyToAccount, generatePrivateKey } from "viem/accounts";
import { readDir, toBundle } from "../src/skills/check.ts";
import { CheckFailed, Declined, DeskRefusal, QuoteExpired, RateLimited, Unreachable } from "../src/client/errors.ts";
import { headerHtml, footerHtml } from "../web/chrome.ts";
import { loadDesk, session } from "../web/desk.ts";
import { problemOf, walletCode } from "../web/errors.ts";
import { retryable } from "../web/uploads.ts";
import { date, dateTime, span, usdg } from "../web/format.ts";
import { addresses, checkJob, checkRun, councilShort, checkSeat, emptyJob, emptyRun, fieldOf, jobRequest, runRequest, saved, seatRequest, type Store } from "../web/hire.ts";
import { foreign, inline, parse, safeHref, type Block } from "../src/markdown.ts";
import { APP_PATHS, href, match } from "../web/routes.ts";
import { posix as shim } from "../web/shims/path.ts";
import { createHash as shimHash } from "../web/shims/crypto.ts";
import { createHash } from "node:crypto";
import { bundleOf, checkPicked, readPicked } from "../web/skills.ts";
import { agentTransfer, following, leadProceeds, moneyIn, paymentTransfer, phaseOf, quoteLeft, viewerOf } from "../web/task.ts";
import { summarize } from "../web/verdict.ts";
import { elsewhere } from "../web/work.ts";
import { skillFolder } from "./web-flows.ts";
import type { DeskConfig, Eip1193, TaskView } from "../src/client.ts";
import type { Hires } from "../src/hires.ts";

const config = { prices: { jobMin: "5000000", jobMax: "25000000", run: "250000000", seat: "300000000" }, workerBondBps: 1000 };
const client = privateKeyToAccount(generatePrivateKey()).address;
const other = privateKeyToAccount(generatePrivateKey()).address;
const NOW = 1_800_000_000;

test("routes: every app page matches, and no API, record or statement path does", () => {
  const id = "6f1c0b8e-2d4a-4c3b-9e1f-0a2b3c4d5e6f";
  assert.deepEqual(match("/"), { page: "start" });
  assert.deepEqual(match("/hire/seat", "?renew=12"), { page: "console", renew: "12", fragment: "product=seat" }, "the earlier forms' addresses open the build sheet");
  assert.deepEqual(match("/hire/job", "?renew=12"), { page: "console", renew: null, fragment: "product=job" });
  assert.deepEqual(match(`/quotes/${id.toUpperCase()}`), { page: "quote", quoteId: id });
  assert.deepEqual(match(`/tasks/${id}/report/`), { page: "report", taskId: id });
  assert.deepEqual(match("/seats/12/billing"), { page: "seat", agentId: "12", tab: "billing" });
  assert.deepEqual(match("/seats/12"), { page: "seat", agentId: "12", tab: "messages" });
  assert.equal(match("/seats/12/usage").page, "missing", "the desk's own statement page is never shadowed");
  assert.equal(match("/agents/12").page, "missing");
  assert.equal(match("/v1/tasks/x").page, "missing");
  assert.equal(APP_PATHS.length, 12);
  for (const path of [href.start(), href.console({ product: "run" }), href.quote(id), href.task(id), href.report(id), href.work(), href.seats(), href.seat("3", "notes"), href.list(), href.submission(id)]) assert.notEqual(match(path.split(/[?#]/)[0]!).page, "missing", path);
});

test("chrome: the header and footer for the record pages carry the product names, mark the current page and claim no relation", () => {
  const header = headerHtml("catalog");
  for (const name of ["Hire an agent", "Commission a run", "List your product", "Agents", "Catalog", "Numbers", "Your work"]) assert.match(header, new RegExp(name));
  assert.match(header, /href="\/catalog" aria-current="page"/);
  assert.doesNotMatch(header + footerHtml(), /Related|independent/i);
});

test("format: amounts in USDG, spans in two units, times in UTC", () => {
  assert.equal(usdg("12500000"), "12.5 USDG");
  assert.equal(usdg(250000n), "0.25 USDG");
  assert.equal(usdg("x"), "Not set");
  assert.equal(span(59), "under a minute");
  assert.equal(span(3 * 86_400 + 4 * 3_600 + 5 * 60), "3 days 4 hours");
  assert.equal(span(3_600), "1 hour");
  assert.equal(dateTime(1_800_000_000), "15 Jan 2027, 08:00 UTC");
});

test("format: a time reads the same in every engine, whatever its Intl says", async () => {
  // Safari's Intl, as WebKit words an en-GB date and time.
  const native = Intl.DateTimeFormat;
  class Safari extends native {
    override format(d?: Date | number) {
      return super.format(d).replace("Sept", "Sep").replace(/, (\d\d:\d\d)$/, " at $1");
    }
  }
  Intl.DateTimeFormat = Safari as typeof Intl.DateTimeFormat;
  try {
    const safari = (await import(new URL("../web/format.ts?safari", import.meta.url).href)) as typeof import("../web/format.ts");
    const september = Date.UTC(2026, 8, 3, 7, 5) / 1000;
    for (const f of [{ date, dateTime }, safari]) {
      assert.equal(f.dateTime(september), "3 Sept 2026, 07:05 UTC");
      assert.equal(f.date(september), "3 Sept 2026");
      assert.equal(f.dateTime(1e20), "a date out of range");
    }
  } finally {
    Intl.DateTimeFormat = native;
  }
});

test("job form: a new job starts with a second wallet of the client's as its reviewer, and asks for that wallet's address", () => {
  const form = { ...emptyJob(), title: "Scan", brief: "Find the five largest x402 sellers on Base.", amount: "1500", deadline: NOW + 86_400 };
  assert.equal(form.reviewer, "wallet");
  const big = { prices: { jobMin: "1000000", jobMax: "1500000000", run: "1", seat: "1" }, workerBondBps: 1000, council: true };
  assert.deepEqual(checkJob(form, { config: big, client, now: NOW }), { reviewerWallet: "Paste the address of your second wallet, or choose Shipped's council." });
  assert.equal(checkJob({ ...form, reviewerWallet: client }, { config: big, client, now: NOW }).reviewerWallet, "This is the wallet that pays, which cannot judge its own job. Paste another wallet of yours, or choose Shipped's council.");
  assert.deepEqual(checkJob({ ...form, reviewer: "council" }, { config: big, client, now: NOW }), {}, "Shipped's council is still one choice away");
  assert.equal(checkJob({ ...form, amount: "1500.000001", reviewerWallet: other }, { config: big, client, now: NOW }).amount, "A job pays between 1 USDG and 1,500 USDG on this desk.");
  assert.deepEqual(jobRequest({ ...form, reviewerWallet: other }, client), { product: "job", client, title: "Scan", brief: "Find the five largest x402 sellers on Base.", amount: "1500", deadline: NOW + 86_400, reviewer: other, visibility: "parties" });
  // A desk whose council does not read step one offers the wallet alone, and a link that names the council asks for one.
  const walletOnly = { ...big, council: false };
  assert.deepEqual(checkJob(form, { config: walletOnly, client, now: NOW }), { reviewerWallet: "Paste the address of your second wallet." });
  assert.deepEqual(checkJob({ ...form, reviewer: "council" }, { config: walletOnly, client, now: NOW }), { reviewerWallet: "Shipped's council does not review jobs on this desk yet. Paste the address of a second wallet of yours." });
});

test("job form: Shipped's council reviews no job below the price its fee needs, and a reviewer wallet of your own has no such floor", () => {
  const low = { prices: { jobMin: "1000000", jobMax: "10000000", run: "1", seat: "1" }, workerBondBps: 1000, council: true };
  const form = { ...emptyJob(), reviewer: "council" as const, title: "Scan", brief: "Find the five largest x402 sellers on Base.", amount: "1", deadline: NOW + 86_400 };
  const line = "Shipped's council reviews jobs of 2.272728 USDG or more on this desk. Raise the price, or choose a second wallet of yours to review it.";
  assert.equal(checkJob(form, { config: low, client, now: NOW }).amount, line);
  assert.equal(councilShort({ ...form, amount: "2.272727" }, low), line);
  assert.equal(councilShort({ ...form, amount: "2.272728" }, low), null, "the floor itself is enough, as the desk's quote takes it");
  assert.equal(councilShort({ ...form, amount: "1.5x" }, low), null, "a price that is not a number has its own line");
  assert.match(councilShort(form, { workerBondBps: 0 })!, /of 2\.5 USDG or more/, "without a bond the price alone holds ten times the fee");
  assert.deepEqual(checkJob({ ...form, reviewer: "wallet", reviewerWallet: other }, { config: low, client, now: NOW }), {});
});

test("job form: price within the desk's range, a future deadline, and a reviewer that is not the paying wallet", () => {
  const form = { ...emptyJob(), title: "Scan", brief: "Find the five largest x402 sellers on Base.", amount: "30", deadline: NOW - 10, reviewer: "wallet" as const, reviewerWallet: client };
  const errors = checkJob(form, { config, client, now: NOW });
  assert.match(errors.amount!, /between 5 USDG and 25 USDG/);
  assert.match(errors.deadline!, /future/);
  assert.match(errors.reviewerWallet!, /wallet that pays/);
  assert.equal(checkJob({ ...form, amount: "1.2345678" }, { config, client, now: NOW }).amount, "Write the price as a number, such as 10 or 12.5, with at most six decimals.");
  assert.match(checkJob({ ...form, title: "ab" }, { config, client, now: NOW }).title!, /at least 3 characters: 1 more/);
  const ok = { ...form, amount: "12.5", deadline: NOW + 86_400, reviewerWallet: other };
  assert.deepEqual(checkJob(ok, { config, client, now: NOW }), {});
  assert.deepEqual(jobRequest(ok, client), { product: "job", client, title: "Scan", brief: "Find the five largest x402 sellers on Base.", amount: "12.5", deadline: NOW + 86_400, reviewer: other, visibility: "parties" });
  assert.equal(jobRequest({ ...ok, reviewer: "council", visibility: "parties" }, client).visibility, "parties", "the council reads step one with its members' keys, so its job stays private");
  assert.equal(jobRequest({ ...ok, reviewer: "council", visibility: "public" }, client).visibility, "public", "unless the client makes it public");
});

test("run and seat forms: an https docs address, payees that are addresses, and the request each becomes", () => {
  assert.match(checkRun({ ...emptyRun(), docsUrl: "http://docs.example.com", brief: "x".repeat(30) }, { client }).docsUrl!, /https/);
  assert.match(checkRun({ ...emptyRun(), docsUrl: "https://docs.example.com", brief: "x".repeat(30), payees: "nope" }, { client }).payees!, /not a wallet address/);
  assert.match(checkRun({ ...emptyRun(), docsUrl: "https://docs.example.com", brief: "x".repeat(30), payees: client }, { client }).payees!, /Leave out the wallet that pays/);
  assert.deepEqual(addresses(`${other.toLowerCase()}\n${other}, x`), { valid: [other], invalid: ["x"] });
  assert.deepEqual(runRequest({ docsUrl: " https://docs.example.com ", brief: "x".repeat(30), visibility: "public", payees: other }, client), { product: "run", client, docsUrl: "https://docs.example.com", brief: "x".repeat(30), visibility: "public", ownPayees: [other] });
  assert.match(checkSeat({ brief: "short", skills: [] }).brief!, /at least 20/);
  assert.deepEqual(seatRequest({ brief: "y".repeat(25), skills: ["acme"] }, client, "12"), { product: "seat", client, brief: "y".repeat(25), skills: ["acme"], agentId: "12" });
  assert.equal(fieldOf("job", "bad_deadline", "A job is due between one hour and fourteen days from now."), "deadline");
  assert.equal(fieldOf("run", "bad_request", "docsUrl: Give the docs as an https URL."), "docsUrl");
  assert.equal(fieldOf("job", "bad_request", "reviewer: Name council"), "reviewerWallet");
  assert.equal(fieldOf("job", "no_agent", "No agent is free"), null);
  const settling = problemOf(new DeskRefusal(402, "settlement_pending", "The payment was sent and is not confirmed yet. It may still settle, so do not pay again: follow https://desk.example/v1/quotes/q until it shows the outcome."));
  assert.deepEqual([settling.title, /\/v1\/|https?:/.test(settling.detail), /do not pay again/.test(settling.detail)], ["Your payment is still settling", false, true]);
  assert.doesNotMatch(problemOf(new DeskRefusal(402, "payment_not_settled", "x")).detail, /nothing was charged/i, "a payment already sent may still land, and then goes back");
  // A payment the desk could not check because the chain did not answer is one to try again, never a bad signature.
  const words = "The desk could not reach the chain to check your payment. Nothing was charged. Try again in a minute.";
  const unchecked = problemOf(new DeskRefusal(503, "chain_unavailable", words, 60));
  assert.deepEqual([unchecked.kind, unchecked.title, unchecked.detail, unchecked.wait], ["busy", "The desk could not reach the chain", words, 60]);
  assert.ok(retryable(unchecked.kind));
  // The desk's words for these name request headers and fields, which the page never shows.
  const apiWords = /X-Wallet|X-Team-Terms|modelKey|visibility|caps\.|headers?\b/i;
  for (const [status, code, words] of [
    [401, "signature_required", "A renewal that leaves modelKey out keeps the seat on the model key it runs on, so on this desk it needs the read proof of the wallet that holds the seat, in X-Wallet headers."],
    [409, "client_outdated", "This seat runs on your own model key, and version 0.1.0 cannot check a renewal that keeps it. Renew with modelKey set to null."],
    [400, "model_key_public", "A public hire runs on the desk's model. Ask again with visibility parties, or leave visibility out."],
    [429, "notice_limit", "This wallet has paid for 10 hires with email updates today, the most a day. Ask again without notifyEmail, or tomorrow."],
  ] as const) {
    const shown = problemOf(new DeskRefusal(status, code, words));
    assert.doesNotMatch(`${shown.title} ${shown.detail}`, apiWords, code);
  }
});

function memory(): Store {
  const map = new Map<string, string>();
  return { getItem: (k) => map.get(k) ?? null, setItem: (k, v) => void map.set(k, v), removeItem: (k) => void map.delete(k), get length() { return map.size; }, key: (i) => [...map.keys()][i] ?? null };
}

test("saved hires: a quote is kept for resume, found again by its task, and dropped once it expires unsigned", () => {
  const store = saved(memory());
  const hire = (id: string, validUntil: number, extra = {}) => ({ product: "run" as const, request: { product: "run" as const, client, docsUrl: "https://d.example", brief: "b" }, quote: { quoteId: id, terms: { validUntil } } as never, signature: null, taskId: null, jobId: null, funded: null, ...extra });
  store.keep(hire("q1", NOW + 100));
  store.keep(hire("q2", NOW - 7_200));
  store.keep(hire("q3", NOW - 7_200, { signature: "0x01", taskId: "t3" }));
  assert.equal(store.hire("q1")?.quote.quoteId, "q1");
  assert.equal(store.hireOfTask("t3")?.quote.quoteId, "q3");
  store.prune(NOW);
  assert.equal(store.hire("q2"), null, "an expired, unsigned quote is dropped");
  assert.ok(store.hire("q1") && store.hire("q3"), "an open quote and a signed one stay");
  store.note({ kind: "task", id: "t3", product: "run", title: "A", at: 1 });
  store.note({ kind: "task", id: "t3", product: "run", title: "B", at: 2 });
  assert.deepEqual(store.work().map((w) => w.title), ["B"], "noting again moves an item up instead of repeating it");
  const team = { kind: "team" as const, id: "bundle", product: "seat" as const, title: "Team of 2 seats", at: 3, seats: ["7", "8"] };
  store.note(team);
  const seat = (agentId: string) => ({ agentId }) as Hires["seats"][number];
  assert.deepEqual(elsewhere(store.work(), { hires: [], seats: [seat("7")] }).map((w) => w.id), ["bundle", "t3"], "a team stays listed while the desk's list misses one of its seats");
  assert.deepEqual(elsewhere(store.work(), { hires: [], seats: [seat("7"), seat("8")] }).map((w) => w.id), ["t3"]);
});

const task = (patch: Partial<TaskView>): TaskView => ({ id: "t", product: "job", state: "working", agentId: "1", client, engagementId: "1", jobId: "101", error: null, notice: null, visibility: "parties", status: "", report: null, envelope: null, payment: null, fund: null, updatedAt: NOW, ...patch });
const terms = { product: "job", deadline: NOW + 3_600, review: { reviewer: other, reviewerFee: "0", window: 86_400, workerBond: "1000000" }, price: { amount: "10000000", asset: "", symbol: "USDG", decimals: 6 }, visibility: "parties", client, seatDays: null } as never;

test("refunded hires describe only the bond in the signed terms", () => {
  const signed = (workerBond: string) => ({ ...(terms as object), review: { reviewer: other, reviewerFee: "0", window: 86_400, workerBond } }) as never;
  for (const outcome of ["rejected", "invalid", "silence"] as const) {
    const refunded = task({ state: "refunded", outcome, delivery: "step-one" });
    assert.doesNotMatch(phaseOf(refunded, { terms: signed("0"), viewer: "client" }).line, /bond/);
    assert.match(phaseOf(refunded, { terms: signed("1000000"), viewer: "client" }).line, /bond/);
  }
});

test("task phases: who acts next, the strip, and what a stop says about the money", () => {
  assert.equal(viewerOf(task({}), terms, client), "client");
  assert.equal(viewerOf(task({}), terms, other.toLowerCase()), "reviewer");
  assert.equal(viewerOf(task({}), terms, null), "other");
  const funding = phaseOf(task({ state: "awaiting_funds" }), { terms, viewer: "client" });
  assert.equal(funding.actor, "you");
  assert.match(funding.next!, /Fund it with 10 USDG/);
  const later = { ...(terms as object), review: { reviewer: other, reviewerFee: "0", window: 86_400, workerBond: "1000000", bondAfterFunding: true, silenceSplitBps: 909 } } as never;
  const bonding = phaseOf(task({ state: "awaiting_funds" }), { terms: later, viewer: "client" });
  assert.equal(bonding.line, "The job is open. It waits for your payment, then for the agent's bond.");
  assert.match(bonding.next!, /^Fund it with 10 USDG, and the agent then posts its 1 USDG bond, usually within a minute\. If it cannot, it gives the job up and the payment is credited back\./);
  assert.match(phaseOf(task({ state: "delivered" }), { terms: later, viewer: "client" }).next!, /If nobody rules in time, the agent keeps only its own bond and the rest goes back to the client\.$/);
  const timed = { ...(later as object), review: { ...(later as { review: object }).review, fundBy: NOW + 900 } } as never;
  assert.match(phaseOf(task({ state: "awaiting_funds" }), { terms: timed, viewer: "client" }).next!, /^Fund it with 10 USDG by .+, and the agent then posts its 1 USDG bond, usually within a minute\. If the payment lands later, or the agent cannot post its bond, it gives the job up and the payment is credited back\./);
  const paidIn = phaseOf(task({ state: "awaiting_funds", fundedAt: NOW - 60 }), { terms: timed, viewer: "client" });
  assert.deepEqual([paidIn.stamp.word, paidIn.actor, paidIn.line], ["Funded", "agent", "Your payment is in. The agent posts its 1 USDG bond when it starts, usually within a minute."]);
  assert.match(paidIn.next!, /^If the agent cannot start by .+, it gives the job up and Shipped's registry credits the whole payment back to you, to withdraw from this page\.$/);
  const waiting = "The agent is finishing other work. It posts its bond and starts this job as soon as it is free.";
  assert.equal(phaseOf(task({ state: "awaiting_funds", fundedAt: NOW - 60, notice: waiting }), { terms: timed, viewer: "client" }).next, paidIn.next, "the desk's own word on the wait shows on its own, not as the next step");
  assert.equal(phaseOf(task({ state: "awaiting_funds", fundedAt: NOW - 60 }), { terms, viewer: "client" }).stamp.word, "Waiting for funds", "older terms, where the bond came first, are as before");
  const agreement = { amount: "10000000", reviewers: [other], worker: other, notAfter: NOW + 3_600, maxReviewerFee: "0", minWorkerBond: "1000000", bondAfterFunding: true, silenceReturnsBond: true, fundBy: NOW + 900 };
  const elsewhere = phaseOf(task({ state: "awaiting_funds", fund: { jobId: "101", agreement, how: "" } }), { terms: null, viewer: "client" });
  assert.match(elsewhere.next!, /^Fund it with 10 USDG by .+, and the agent then posts its 1 USDG bond, usually within a minute\./, "a browser that did not hire reads the agreement the task carries");
  assert.equal(elsewhere.due?.at, NOW + 3_600);
  const paidElsewhere = phaseOf(task({ state: "awaiting_funds", fundedAt: NOW - 60, fund: { jobId: "101", agreement, how: "" } }), { terms: null, viewer: "client" });
  assert.equal(paidElsewhere.stamp.word, "Funded");
  assert.deepEqual(paidElsewhere.steps.map((s) => s.state), ["done", "done", "done", "now", "todo"], "the strip shows the job funded");
  const closed = phaseOf(task({ state: "refunded", outcome: "unfunded", error: "The client did not fund the job in time for the agent to take it, so the agent closed it. Nothing was locked in it." }), { terms: timed, viewer: "client" });
  assert.deepEqual([closed.stamp.word, closed.actor], ["Closed", null]);
  const givenUp = phaseOf(task({ state: "refunded", outcome: "conceded", error: "The job was funded after the time by which the agent takes it, so the agent posted no bond and gave the job up. Shipped's registry credited the client's whole payment back to it, to withdraw from there." }), { terms: timed, viewer: "client" });
  assert.deepEqual([givenUp.stamp.word, givenUp.actor], ["Given up", "you"]);
  assert.deepEqual(givenUp.steps.map((s) => s.state), ["done", "done", "stopped", "todo", "todo"], "given up before the payment was seen: the strip stops at the funding");
  assert.deepEqual(phaseOf(task({ state: "refunded", outcome: "conceded", fundedAt: NOW - 600 }), { terms: timed, viewer: "client" }).steps.map((s) => s.state), ["done", "done", "done", "stopped", "todo"]);
  assert.deepEqual(closed.steps.map((s) => s.state), ["done", "done", "stopped", "todo", "todo"]);
  assert.match(givenUp.line, /^The job was funded after the time by which the agent takes it/);
  assert.equal(givenUp.next, "The registry holds it for your wallet until you withdraw it. Withdraw it below, with this wallet.");
  assert.equal(phaseOf(task({ state: "refunded", outcome: "rejected" }), { terms: timed, viewer: "other" }).stamp.word, "Rejected", "a job refunded by its ruling is called by the ruling, not given up");
  assert.deepEqual(funding.steps.map((s) => s.state), ["done", "done", "now", "todo", "todo"]);
  const delivered = phaseOf(task({ state: "delivered" }), { terms, viewer: "reviewer" });
  assert.equal(delivered.who, "You, as the reviewer");
  assert.equal(delivered.due?.at, NOW + 3_600 + 86_400);
  assert.deepEqual(phaseOf(task({ state: "paid" }), { terms, viewer: "client" }).steps.map((s) => s.state), ["done", "done", "done", "done", "done"]);
  assert.equal(phaseOf(task({ state: "paid" }), { terms, viewer: "client" }).line, "The reviewer accepted the work and the agent was paid.");
  const council = { ...(terms as object), review: { reviewer: "council", reviewerFee: "0", window: 86_400, workerBond: "1000000" } } as never;
  assert.equal(phaseOf(task({ state: "paid", visibility: "public" }), { terms: council, viewer: "client" }).line, "Shipped's council accepted the work and the agent was paid.");
  const stopped = phaseOf(task({ product: "run", state: "failed", error: "The docs could not be reached.", payment: { id: "p", amount: "1", payer: client, state: "refunded", released: "0", refunded: "1", settledTx: "0x1", movedTx: "0x2" } }), { terms: null, viewer: "client" });
  assert.equal(stopped.stamp.tone, "stopped");
  assert.match(stopped.line, /The docs could not be reached\./);
  assert.match(stopped.next!, /went back to the wallet that paid/);
  assert.deepEqual(stopped.steps.map((s) => s.state), ["done", "stopped", "todo"]);
  assert.deepEqual(quoteLeft(NOW + 100, NOW), { left: 100, open: false, words: "Open for 1 minute" });
});

test("a specialist's transfer comes out of aggregate proceeds and an unused fee is returned", () => {
  const view = { terms: null, viewer: "client" } as const;
  const specialist = { agentId: "12", wallet: other, fee: "500000", paid: "500000", tx: "0xa1" };
  const payment = { id: "p", payer: client, settledTx: "0xb", movedTx: "0xc", amount: "1600000", agentWallet: "0xab", agentTx: "0xd", released: "850000", refunded: "750000", specialist, state: "split" as const };
  const delivered = task({ product: "run", state: "delivered", payment });
  assert.equal(leadProceeds(payment), 350_000n);
  assert.match(phaseOf(delivered, view).next!, /0.35 USDG for the lead. 0.5 USDG for the specialist. 0.75 USDG refunded/);
  const unused = { ...payment, released: "350000", refunded: "1250000", specialist: { ...specialist, paid: "0", tx: null } };
  assert.equal(leadProceeds(unused), 350_000n);
  assert.match(phaseOf({ ...delivered, payment: unused }, view).next!, /specialist fee was unused.*1.25 USDG refunded/);
  assert.equal(agentTransfer({ ...payment, released: specialist.paid }), null);
  assert.match(phaseOf({ ...delivered, payment: { ...payment, state: "releasing" } }, view).next!, /settlement is pending/);
  // The Payment line links the return to the payer: named in a refund-first split, the latest transfer in an older one.
  assert.equal(paymentTransfer("run", { ...payment, splitOrder: "refund_first", refundTx: "0xe" }), "0xe");
  assert.equal(paymentTransfer("run", { ...payment, splitOrder: "payouts_first" }), "0xc");
  assert.equal(paymentTransfer("run", { ...payment, state: "releasing", splitOrder: "refund_first", refundTx: "0xe" }), "0xb");
  assert.equal(paymentTransfer("job", { ...payment, splitOrder: "refund_first", refundTx: "0xe" }), "0xb");
});

test("run settlement follows the till through release and refund, even after delivery or failure", () => {
  const view = { terms: null, viewer: "client" } as const;
  const payment = { id: "p", payer: client, settledTx: "0xa", movedTx: null, amount: "1000000", released: "0", refunded: "0" };
  for (const state of ["delivered", "failed"] as const) {
    for (const movement of ["pending", "held", "releasing", "refunding"] as const) {
      const current = task({ product: "run", state, payment: { ...payment, state: movement } });
      assert.equal(following(current), true);
      assert.doesNotMatch(phaseOf(current, view).next!, /went back|went to the desk/);
    }
    for (const movement of ["released", "refunded", "split", "void"] as const) {
      assert.equal(following(task({ product: "run", state, payment: { ...payment, state: movement } })), false);
    }
  }
  const part = { ...payment, released: "200000", movedTx: "0xb" };
  const pending = task({ product: "run", state: "delivered", payment: { ...part, state: "held" } });
  assert.match(phaseOf(pending, view).next!, /0.2 USDG went to the desk. The refund is pending/);
  const split = task({ ...pending, payment: { ...part, state: "split", refunded: "800000", movedTx: "0xc" } });
  assert.match(phaseOf(split, view).next!, /0.2 USDG went to the desk and 0.8 USDG went back/);
  const direct = { ...split.payment!, agentWallet: other, agentTx: "0xd" };
  assert.deepEqual(agentTransfer(direct), { wallet: other, tx: "0xd" });
  assert.match(phaseOf({ ...split, payment: direct }, view).next!, /0.2 USDG went to the agent wallet and 0.8 USDG went back/);
  assert.equal(agentTransfer({ ...direct, state: "refunded", released: "0" }), null);
  assert.equal(agentTransfer({ ...direct, state: "held" }), null);
  assert.equal(agentTransfer({ ...direct, agentTx: null }), null);
  assert.doesNotMatch(phaseOf({ ...split, payment: { ...direct, agentTx: null } }, view).next!, /went to the desk|went to the agent/);
  assert.equal(following(task({ ...pending, product: "seat" })), false);
  assert.equal(following(task({ state: "delivered" })), true);
});

test("verdict: a failed check is never softened, and nothing unchecked reads as passed", () => {
  const verdict = { ok: false, checks: [{ name: "transcript", ok: false, detail: "breaks at line 2" }, { name: "envelope", ok: true, detail: "same" }, { name: "enclave", ok: false, detail: "dev" }], failures: ["transcript"], notChecked: [{ name: "intel", detail: "Run npm run cli -- report in a checkout of the repository, or pass verifyQuote." }], warnings: [] };
  const s = summarize(verdict);
  assert.equal(s.ok, false);
  assert.equal(s.headline, "1 check failed");
  assert.deepEqual(s.rows.map((r) => [r.name, r.status]), [["envelope", "passed"], ["transcript", "failed"], ["enclave", "allowed"], ["intel", "not checked"]]);
  assert.match(s.rows.at(-1)!.detail, /cannot fetch Intel's certificates/);
  const passing = summarize({ ...verdict, ok: true, checks: [{ name: "envelope", ok: true, detail: "" }], failures: [] });
  assert.equal(passing.headline, "1 check passed");
  assert.match(passing.sub, /1 item could not be checked here/);
});

test("a verified specialist delivery can still have an unverified payment", () => {
  const work = { name: "specialist", ok: true, detail: "Signed delivery." };
  const transfer = { name: "split_receipt", detail: "Settlement is pending." };
  const verdict = { ok: true, checks: [work], failures: [], notChecked: [transfer], warnings: [] };
  const pending = summarize(verdict);
  assert.deepEqual(pending.rows.map((r) => [r.label, r.status]), [["Specialist work and API expenses", "passed"], ["Funding, agent payouts and refund", "not checked"]]);
  const failed = summarize({ ...verdict, ok: false, checks: [work, { ...transfer, ok: false, detail: "Wrong recipient." }], failures: [transfer.name], notChecked: [] });
  assert.equal(failed.failed[0]?.short, "the payment transfers");
});

test("errors: wallet refusals by code through any wrapping, and the client's refusals in words to act on", () => {
  assert.equal(walletCode({ cause: { cause: { code: 4001 } } }), 4001);
  assert.equal(problemOf({ name: "UserRejectedRequestError", code: 4001 }).kind, "declined");
  assert.equal(problemOf(new Declined()).kind, "declined");
  assert.equal(problemOf({ code: -32002 }).title, "Your wallet has a request waiting");
  assert.equal(problemOf(new CheckFailed("price", "The quote says 2 USDG. Nothing was paid.")).detail, "The quote says 2 USDG. Nothing was paid.");
  assert.equal(problemOf(new RateLimited(429, "rate_limited", "slow down", 30)).wait, 30);
  assert.equal(problemOf(new DeskRefusal(503, "no_agent", "No agent is free.", 300)).kind, "busy");
  const taken = problemOf(new DeskRefusal(409, "seat_taken", "Another client took this seat first. Nothing was charged. Ask for a new quote."));
  assert.deepEqual([taken.title, taken.detail], ["Someone took this seat first", "Another client took this seat first. Nothing was charged. Ask for a new quote."], "the desk's own message under the app's title");
  assert.equal(problemOf(new QuoteExpired("quote_expired", "gone")).kind, "expired");
  // A job that could not open on its recorded engagement is a spent quote, never a 503 to wait out or send again.
  const unopened = problemOf(new DeskRefusal(503, "not_opened", "Shipped would not open the job: The registry refused the deadline. Ask for a new quote."));
  assert.deepEqual([unopened.kind, unopened.title, unopened.wait], ["expired", "The job could not be opened", null]);
  assert.equal(problemOf(new Unreachable("unreachable", "x")).kind, "network");
  assert.equal(problemOf({ shortMessage: "HTTP request failed", name: "HttpRequestError" }).kind, "network");
  assert.equal(problemOf(null).kind, "bug");
});

test("errors: a desk that answers its settings with an error is shown with its own message, not as a page fault", async (t) => {
  const detail = "This desk is waiting for a backup and serves nothing else yet.";
  t.mock.method(globalThis, "fetch", async () => Response.json({ error: "restoring", detail }, { status: 503 }));
  const error = await loadDesk("https://desk.test").catch((e: unknown) => e);
  assert.ok(error instanceof DeskRefusal);
  const problem = problemOf(error);
  assert.deepEqual([problem.kind, problem.detail, problem.code], ["busy", detail, "restoring"]);
});

test("markdown: no raw HTML, only safe links, images kept as references", () => {
  const blocks = parse("# Title\n\n<img src=x onerror=alert(1)> and [x](javascript:alert(1)) and [ok](https://a.example/p?q=1).\n\n![c](https://img.example/c.png)\n\n- one\n- two\n  - nested\n\n| a | b |\n|---|--:|\n| 1 | 2 |\n\n```js\nconst x = '<b>';\n```");
  const types = blocks.map((b) => b.type);
  assert.deepEqual(types, ["heading", "paragraph", "paragraph", "list", "table", "code"]);
  const para = blocks[1] as Extract<Block, { type: "paragraph" }>;
  assert.equal(para.children[0]!.type, "text");
  assert.match((para.children[0] as { text: string }).text, /<img src=x onerror=alert\(1\)>/);
  assert.equal(para.children.filter((n) => n.type === "link").length, 1, "the javascript: link is dropped to its text");
  assert.equal((para.children.find((n) => n.type === "link") as { href: string }).href, "https://a.example/p?q=1");
  assert.deepEqual((blocks[2] as Extract<Block, { type: "paragraph" }>).children[0], { type: "image", src: "https://img.example/c.png", alt: "c" });
  assert.equal((blocks[4] as Extract<Block, { type: "table" }>).align[1], "right");
  for (const bad of ["javascript:alert(1)", "data:text/html,x", "//evil.example", "vbscript:x", "/\\evil"]) assert.equal(safeHref(bad), null, bad);
  assert.equal(safeHref("mailto:a@b.example"), "mailto:a@b.example");
  assert.deepEqual(inline("**bold** and _em_ and `code` and snake_case_word"), [{ type: "strong", children: [{ type: "text", text: "bold" }] }, { type: "text", text: " and " }, { type: "em", children: [{ type: "text", text: "em" }] }, { type: "text", text: " and " }, { type: "code", text: "code" }, { type: "text", text: " and snake_case_word" }]);
  assert.deepEqual(inline("see https://x.example/a_(b)."), [{ type: "text", text: "see " }, { type: "link", href: "https://x.example/a_(b)", children: [{ type: "text", text: "https://x.example/a_(b)" }] }, { type: "text", text: "." }]);
  assert.ok(parse("> ".repeat(500) + "deep").length === 1, "deep nesting stops instead of overflowing");
});

test("markdown: a 100,000-character report of unclosed markers reads in time linear in its length", () => {
  const SIZE = 100_000;
  const fill = (unit: string) => unit.repeat(Math.ceil(SIZE / unit.length)).slice(0, SIZE);
  // Each input defeats a parser that scans to the end of the text for every opener's closer.
  for (const unit of ["[", "[a", "*a ", "_a ", "**a ", "~~a ", "[a](", "[a](x(", "[*a _b ", "http://%", "https://a.example/" + ")".repeat(50)]) {
    const started = performance.now();
    const blocks = parse(fill(unit));
    const ms = performance.now() - started;
    assert.ok(ms < 2_000, `${JSON.stringify(unit)} took ${Math.round(ms)} ms`);
    assert.equal(blocks.length, 1);
  }
  assert.deepEqual(inline("[a](x(y) [b](https://b.example/(c)) *e*"), [{ type: "text", text: "[a](x(y) " }, { type: "link", href: "https://b.example/(c)", children: [{ type: "text", text: "b" }] }, { type: "text", text: " " }, { type: "em", children: [{ type: "text", text: "e" }] }]);
});

test("markdown: a skill's 256 KB page reads in time proportional to its length, whatever it is made of", () => {
  const SIZE = 256 * 1024;
  const fill = (unit: string, size = SIZE) => unit.repeat(Math.ceil(size / unit.length)).slice(0, size);
  const time = (text: string) => {
    let best = Infinity;
    for (let i = 0; i < 3; i++) {
      const started = performance.now();
      parse(text);
      best = Math.min(best, performance.now() - started);
    }
    return best;
  };
  for (const unit of ["h", "H", "hh ", "ah", "h/", "http", "a\n", "a  \n", "The agent reads the price from the seller and writes it down. "]) {
    const half = time(fill(unit, SIZE / 2));
    const whole = time(fill(unit));
    assert.ok(whole < 1_000, `${JSON.stringify(unit)}: ${Math.round(whole)} ms`);
    assert.ok(whole < 3 * Math.max(half, 15), `${JSON.stringify(unit)}: ${Math.round(half)} ms for half, ${Math.round(whole)} ms for all`);
  }
  assert.deepEqual(inline("xhttps://a.example, a/https://b.example and  \nhttps://c.example"), [{ type: "text", text: "xhttps://a.example, a/https://b.example and" }, { type: "br" }, { type: "link", href: "https://c.example/", children: [{ type: "text", text: "https://c.example" }] }], "an address straight after a letter or a slash stays text, and two spaces still break the line");
});

test("markdown: a skill's page keeps its links to the web and turns links into this site back into text", () => {
  const blocks = foreign(parse("See [the quickstart](/hire#product=job&reviewer=0x01&amount=500), [top](#top) and [docs](https://docs/guide).\n\n- [**seat**](/hire#product=seat&skills=a)\n\n> [q](/work)\n\n| a |\n|---|\n| [t](/seats/1) |"));
  const links: string[] = [];
  const walk = (value: unknown) => {
    if (Array.isArray(value)) value.forEach(walk);
    else if (value && typeof value === "object") {
      if ((value as { type?: string }).type === "link") links.push((value as { href: string }).href);
      Object.values(value).forEach(walk);
    }
  };
  walk(blocks);
  assert.deepEqual(links, ["https://docs/guide"]);
  assert.deepEqual((blocks[0] as Extract<Block, { type: "paragraph" }>).children.slice(0, 3), [{ type: "text", text: "See " }, { type: "text", text: "the quickstart" }, { type: "text", text: ", " }]);
  assert.equal(parse("[x](/hire#product=job)")[0]!.type, "paragraph", "the desk's own pages still link");
});

test("shims: the path and hash functions give node's answers for the paths a folder upload produces", () => {
  for (const p of ["SKILL.md", "a/b/../c.md", "./x", "a//b", "../up", "/abs/x", "a/", "", ".", "references/api.md", "a/./b/"]) assert.equal(shim.normalize(p), posix.normalize(p), p);
  for (const p of ["a/b.md", "a/b", ".hidden", "a/b.tar.gz", "noext."]) assert.equal(shim.extname(p), posix.extname(p), p);
  for (const p of ["a/b.md", "b.md", "/a"]) assert.equal(shim.dirname(p), posix.dirname(p), p);
  assert.equal(shim.join("a/b", "../c.md"), posix.join("a/b", "../c.md"));
  const bytes = new TextEncoder().encode("hello skills");
  assert.equal(shimHash("sha256").update(bytes).digest("hex"), createHash("sha256").update(bytes).digest("hex"));
});

test("skill folders: checked in the page with the desk's own checker, packed exactly as the CLI packs them", async () => {
  const { dir } = skillFolder(client, "price-notes");
  const entries = readDir(dir);
  const files = entries.filter((e) => e.kind === "file").map((e) => ({ path: `price-notes/${e.path}`, size: e.bytes!.length, read: async () => new Uint8Array(e.bytes!) }));
  const picked = await readPicked([...files, { path: "price-notes/.DS_Store", size: 3, read: async () => new Uint8Array([1, 2, 3]) }]);
  assert.equal(picked.folder, "price-notes");
  assert.deepEqual(picked.skipped, [".DS_Store"]);
  const report = await checkPicked(picked);
  assert.equal(report.checked.ok, true, JSON.stringify(report.checked.problems));
  assert.deepEqual(bundleOf(report.entries), toBundle(entries), "the same bundle, so the same signed hash");
  const bad = await checkPicked(await readPicked([{ path: "x/run.sh", size: 2, read: async () => new TextEncoder().encode("#!") }]));
  assert.equal(bad.checked.ok, false);
  assert.ok(bad.files.find((f) => f.path === "run.sh")!.problems.some((p) => /runs no code/.test(p.message) && p.rule === "file-type"));
  assert.ok(bad.files.find((f) => f.path === "SKILL.md")!.problems.length > 0, "a missing SKILL.md is listed against its own path");
});

test("money is in once a job is funded and until it goes back, once a run or a seat is paid", () => {
  assert.equal(moneyIn({ product: "job", state: "awaiting_funds", fundedAt: null }), false);
  assert.equal(moneyIn({ product: "job", state: "awaiting_funds", fundedAt: 1 }), true, "paid in, the agent's bond to follow");
  assert.equal(moneyIn({ product: "job", state: "working" }), true);
  assert.equal(moneyIn({ product: "job", state: "paid", outcome: "accepted", fundedAt: 1 }), true);
  for (const outcome of ["rejected", "conceded", "unfunded"]) assert.equal(moneyIn({ product: "job", state: "refunded", outcome, fundedAt: 1 }), false, outcome);
  assert.equal(moneyIn({ product: "job", state: "failed", fundedAt: 1 }), false);
  assert.equal(moneyIn({ product: "run", state: "paying", payment: "pending" }), false);
  assert.equal(moneyIn({ product: "run", state: "working", payment: "held" }), true);
  assert.equal(moneyIn({ product: "seat", state: "working" }), true);
  assert.equal(moneyIn({ product: "run", state: "refunded", payment: "refunded" }), false);
});

test("the web app's hiring client signs its seat reads as its reader does, so a read on a proof the wallet just gave opens no second prompt", async () => {
  const account = privateKeyToAccount(generatePrivateKey());
  const origin = "https://desk.test";
  const prompts: string[] = [];
  const provider: Eip1193 = {
    request: async ({ method, params }: { method: string; params?: unknown }) => {
      if (method === "eth_requestAccounts" || method === "eth_accounts") return [account.address];
      if (method !== "personal_sign") throw new Error(`no ${method} here`);
      const [raw] = params as [`0x${string}`];
      prompts.push(raw);
      return account.signMessage({ message: { raw } });
    },
  };
  const config = { publicUrl: origin, chainId: 4663, engagementRegistry: "0x00000000000000000000000000000000000000e1" } as unknown as DeskConfig;
  const proofs: (string | null)[] = [];
  const real = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const request = new Request(input, init);
    const path = new URL(request.url).pathname;
    if (path === "/v1/config") return Response.json(config);
    if (path === "/v1/quotes" || path === "/v1/seats/12") {
      proofs.push(request.headers.get("x-wallet-signature"));
      return Response.json(path === "/v1/quotes" ? { quoteId: "q" } : { state: "active" }, { status: path === "/v1/quotes" ? 201 : 200 });
    }
    return Response.json({ error: "not_found", detail: "Not here." }, { status: 404 });
  }) as typeof fetch;
  try {
    const s = session({ origin, config, settings: { rpc: [] }, provider, account: account.address, confirm: () => true });
    await s.reader.quote({ product: "seat", client: account.address, agentId: "12", brief: "Answer our partner inbox." } as never);
    await s.client.seat.status("12");
    assert.equal(prompts.length, 1, "one prompt: the renewal's read proof, which the hiring client's read reuses");
    assert.deepEqual([proofs.length, new Set(proofs).size], [2, 1]);
  } finally {
    globalThis.fetch = real;
  }
});
