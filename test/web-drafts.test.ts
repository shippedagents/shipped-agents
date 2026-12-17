import { test } from "node:test";
import assert from "node:assert/strict";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import type { Hire } from "../src/client.ts";
import { arrival, emptyBuild, linkChanges, linkOf, restoreBuild, type Build } from "../web/console.ts";
import { clearBuilds, drafts, twinOf } from "../web/drafts.ts";
import { dateTime } from "../web/format.ts";
import type { Store } from "../web/hire.ts";

const NOW = 1_800_000_000;
const DAY = 86_400;
const wallet = privateKeyToAccount(generatePrivateKey()).address;
const attacker = privateKeyToAccount(generatePrivateKey()).address;
const brief = "Find the five largest x402 sellers on Base and list each with a source.";
const QUOTE = "6f1c0b8e-4a2d-4d3e-9b1a-2c5d7e8f9a0b";
const OTHER = "7f1c0b8e-4a2d-4d3e-9b1a-2c5d7e8f9a0c";

function memory(): Store & { map: Map<string, string> } {
  const map = new Map<string, string>();
  return { map, getItem: (k) => map.get(k) ?? null, setItem: (k, v) => void map.set(k, v), removeItem: (k) => void map.delete(k), get length() { return map.size; }, key: (i) => [...map.keys()][i] ?? null };
}

const job = (patch: Partial<Build["job"]> = {}): Build => ({ ...emptyBuild(), product: "job", brief, job: { ...emptyBuild().job, title: "Market scan", amount: "50", deadline: NOW + 3 * DAY, reviewer: "wallet", reviewerWallet: wallet, visibility: "parties", ...patch } });

test("link: job terms are read only for a job, run terms only for a run, skills only for a job or a seat", () => {
  const everything = `reviewer=${attacker}&report=public&amount=500&due=${NOW + DAY}&payees=${attacker}&skills=a-skill,b-skill`;
  assert.deepEqual(linkOf(`product=seat&${everything}`, NOW), { product: "seat", skills: ["a-skill", "b-skill"], job: {}, run: {} });
  assert.deepEqual(linkOf(`product=job&${everything}`, NOW), { product: "job", skills: ["a-skill", "b-skill"], job: { amount: "500", deadline: NOW + DAY, reviewer: "wallet", reviewerWallet: attacker, visibility: "public" }, run: {} });
  assert.deepEqual(linkOf(`product=run&${everything}`, NOW), { product: "run", skills: [], job: {}, run: { payees: attacker, visibility: "public" } });
  assert.deepEqual(linkOf(everything, NOW), { product: null, skills: [], job: {}, run: {} }, "no product, nothing");
});

test("link: values out of range are dropped, and a link carries at most what a hire takes", () => {
  const job = linkOf(`product=job&due=9000000000000&amount=99999999999&reviewer=council`, NOW).job;
  assert.deepEqual(job, { reviewer: "council" }, "a date no page can show and a price no job has");
  assert.equal(linkOf(`product=job&due=${NOW + 367 * DAY}`, NOW).job.deadline, undefined);
  assert.equal(linkOf(`product=job&due=${NOW + 30 * DAY}`, NOW).job.deadline, NOW + 30 * DAY);
  assert.equal(linkOf(`product=job&amount=0`, NOW).job.amount, undefined);
  const many = Array.from({ length: 500 }, (_, i) => `skill-${i}`).join(",");
  assert.equal(linkOf(`product=seat&skills=${many}`, NOW).skills.length, 20);
  const payees = Array.from({ length: 30 }, (_, i) => `0x${String(i + 1).padStart(40, "0")}`).join(",");
  assert.equal(linkOf(`product=run&payees=${payees}`, NOW).run.payees!.split("\n").length, 20);
  assert.doesNotThrow(() => linkOf(`product=job&due=${"9".repeat(5000)}`, NOW));
});

test("link: an empty build takes a link and says what it set; a build with anything in it is changed only by choice", () => {
  const fresh = arrival(emptyBuild(), `product=job&amount=10&reviewer=council`, NOW);
  assert.equal(fresh.offer?.mode, "told");
  assert.deepEqual([fresh.build.product, fresh.build.job.amount], ["job", "10"]);
  assert.deepEqual(fresh.offer!.changes.map((c) => [c.label, c.to]), [["Engagement", "A job"], ["Price", "10 USDG"], ["Reviewer", "Shipped's council"], ["Who reads the report", "You and the council"]], "an empty build starts on a second wallet of the client's, so a link that names the council says so, and who then reads the report");

  const mine = job();
  const offered = arrival(mine, `product=job&reviewer=${attacker}&report=public&amount=500&due=${NOW + DAY}`, NOW);
  assert.equal(offered.offer?.mode, "ask");
  assert.equal(offered.build, mine, "nothing changes until the client chooses");
  assert.deepEqual(offered.offer!.changes, [
    { label: "Price", from: "50 USDG", to: "500 USDG" },
    { label: "Due", from: dateTime(NOW + 3 * DAY), to: dateTime(NOW + DAY) },
    { label: "Reviewer", from: wallet, to: attacker },
    { label: "Who reads the report", from: "You and the reviewer", to: "Public" },
  ]);

  const seat: Build = { ...emptyBuild(), product: "seat", brief, skills: ["price-history"] };
  assert.deepEqual(linkChanges(seat, linkOf("product=seat&skills=price-history,crm-lookup", NOW)), [{ label: "Catalog skills added", from: "price-history", to: "crm-lookup" }]);
  assert.equal(arrival(seat, "product=seat&skills=price-history", NOW).offer, null, "a link that changes nothing says nothing");

  const quoted = arrival({ ...mine, quoteId: QUOTE }, `product=job&amount=500`, NOW);
  assert.equal(quoted.offer?.mode, "kept", "a quoted build is never changed by a link");
  assert.equal(quoted.build.job.amount, "50");
  assert.equal(arrival({ ...emptyBuild(), product: "seat", seat: { taskId: QUOTE, agentId: "12" } }, "product=job", NOW).offer?.mode, "kept");
});

test("restore: a stored build is held to what the page can show", () => {
  const raw = { product: "job", brief: "x".repeat(50_000), job: { title: 3, amount: "10", deadline: 9_000_000_000_000, reviewer: "wallet", reviewerWallet: "0x".padEnd(500, "1"), visibility: "everyone" }, run: { docsUrl: {}, payees: 5, visibility: "parties" }, skills: ["ok-skill", "Bad Id", 7, "ok-skill", ...Array.from({ length: 200 }, (_, i) => `s-${i}`)], uploads: [{ name: "x", hash: "nope", manifest: {} }], seat: { taskId: "not-a-task", agentId: "12" }, quoteId: "<script>", confirmed: ["brief", "nope"] };
  const b = restoreBuild(raw, NOW);
  assert.equal(b.brief.length, 20_000);
  assert.deepEqual(b.job, { title: "", amount: "10", deadline: null, reviewer: "wallet", reviewerWallet: "0x".padEnd(64, "1"), visibility: "parties", checks: [], parts: [{ amount: "", title: "", brief: "" }], split: "equal" });
  assert.deepEqual(b.run, { docsUrl: "", payees: "", visibility: "parties" });
  assert.equal(b.skills.length, 100);
  assert.equal(b.skills[0], "ok-skill");
  assert.deepEqual([b.uploads, b.seat, b.quoteId, b.confirmed], [[], null, null, ["brief"]]);
  assert.doesNotThrow(() => dateTime(9_000_000_000_000));
  assert.equal(dateTime(9_000_000_000_000), "a date out of range");
});

const signed = (quoteId: string, request: object, over: Partial<Hire> = {}) => ({ product: "job", request, quote: { quoteId, terms: { title: "Market scan", validUntil: NOW + 600 } }, signature: "0x01", taskId: null, jobId: null, funded: null, ...over }) as unknown as Hire;

test("drafts: each tab keeps its own build, and the copy kept for later never loses a signed quote or a seat to a plain build", () => {
  const browser = memory();
  const hires = new Map<string, Hire>();
  const tabA = drafts({ tab: memory(), browser, hire: (id) => hires.get(id) ?? null, now: () => NOW });
  const tabBStore = memory();
  const tabB = drafts({ tab: tabBStore, browser, hire: (id) => hires.get(id) ?? null, now: () => NOW });

  tabA.keep(job());
  tabB.keep({ ...job(), brief: "Tab B's own brief, written while tab A has its quote." });
  assert.equal(tabA.read(null)!.brief, brief, "tab A reads its own build, whatever tab B wrote");

  const signedA: Build = { ...job(), quoteId: QUOTE };
  hires.set(QUOTE, signed(QUOTE, {}));
  tabA.keep(signedA);
  tabB.keep({ ...job(), brief: "Tab B goes on typing." });
  assert.equal(drafts({ tab: memory(), browser, hire: (id) => hires.get(id) ?? null, now: () => NOW }).read(null)!.quoteId, QUOTE, "a new tab finds the signed build");
  assert.equal(tabB.elsewhere(tabB.read(null)!)!.quoteId, QUOTE, "and tab B is told where it is");
  assert.equal(tabA.elsewhere(signedA), null);

  hires.set(OTHER, { ...signed(OTHER, {}), signature: null });
  tabB.keep({ ...job(), quoteId: OTHER });
  assert.equal(browser.map.size, 1);
  assert.equal(JSON.parse(browser.map.get("sa:build:console")!).quoteId, OTHER, "a build with its own quote may take the place");
  tabB.drop({ ...job(), quoteId: OTHER });
  assert.equal(browser.map.size, 0, "dropping it drops its copy");
  assert.equal(tabBStore.map.size, 0);

  hires.set(OTHER, { ...signed(OTHER, {}), signature: null, quote: { quoteId: OTHER, terms: { title: "x", validUntil: NOW - 1 } } } as unknown as Hire);
  tabA.keep({ ...job(), quoteId: OTHER });
  tabA.keep(job());
  assert.equal(JSON.parse(browser.map.get("sa:build:console")!).quoteId, null, "an expired unsigned quote holds nothing");
});

test("twins: the same request signed and unrecorded, or already hired, is found; another request is not", () => {
  const request = { product: "job", client: wallet, title: "Market scan", brief, amount: "50", deadline: NOW + DAY, reviewer: "council" };
  const pending = signed(QUOTE, request);
  const done = signed(OTHER, request, { taskId: "task-1" });
  assert.equal(twinOf([done, pending], request as never), pending, "the unfinished one first");
  assert.equal(twinOf([done], request as never), done);
  assert.equal(twinOf([{ ...pending, signature: null }], request as never), null, "an unsigned quote is no twin");
  assert.equal(twinOf([pending], { ...request, amount: "51" } as never), null);
});

test("starting again clears the kept builds in the tab and the browser, and keeps every saved hire", () => {
  const tab = memory();
  const browser = memory();
  tab.setItem("sa:build:console", "{}");
  browser.setItem("sa:build:console", "{}");
  browser.setItem("sa:build:console:renew:12", "{}");
  tab.setItem("sa:draft:console", "{}");
  browser.setItem(`sa:hire:${QUOTE}`, "{}");
  browser.setItem("sa:work", "[]");
  clearBuilds([tab, browser]);
  assert.deepEqual([...tab.map.keys(), ...browser.map.keys()], [`sa:hire:${QUOTE}`, "sa:work"]);
});
