import { test } from "node:test";
import assert from "node:assert/strict";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { adviceOf, buildOf, capsOf, changedOf, chosenAt, pinnedElsewhere, keyedText, linkFor, linkOf, declinedAtSigning, declineText, draftOf, dueNow, emptyBuild, withFixedPrice, nextStep, problemsOf, readyToQuote, requestOf, restoreBuild, sameRequest, spendLater, statusOf, stepOf, unitsOf, type Build } from "../web/console.ts";
import type { Advice } from "../src/screen.ts";
import { jobPrice } from "../web/format.ts";
import { href, match } from "../web/routes.ts";

const client = privateKeyToAccount(generatePrivateKey()).address;
const reviewer = privateKeyToAccount(generatePrivateKey()).address;
const NOW = 1_800_000_000;
const config = {
  engagementRegistry: "0x0000000000000000000000000000000000000e01",
  till: "0x0000000000000000000000000000000000000e02",
  revenueWallet: "0x0000000000000000000000000000000000000e03",
  prices: { jobMin: "5000000", jobMax: "25000000", run: "2000000", seat: "3000000" },
  takesWork: true,
  workerBondBps: 1000,
  caps: [
    { chainId: 8453, asset: "0xusdc", symbol: "USDC", decimals: 6, perPayment: "5000000", perJob: "20000000", perDay: "50000000" },
    { chainId: 4663, asset: "0xusdg", symbol: "USDG", decimals: 6, perPayment: "4000000", perJob: "15000000", perDay: "40000000" },
  ],
  seats: { grace: 604_800, renewWindow: 604_800, markupBps: 1000, modelCap: "50000000", spendCap: "40000000" },
};
const ctx = { config, client, now: NOW };
const brief = "Find the five largest x402 sellers on Base and list each with a source.";

const job = (patch: Partial<Build["job"]> = {}): Build => ({ ...emptyBuild(), product: "job", brief, job: { ...emptyBuild().job, title: "Market scan", amount: "10", deadline: NOW + 86_400, reviewerWallet: reviewer, ...patch } });

test("console: an empty build asks for the engagement first, and every step but the readout waits", () => {
  const b = emptyBuild();
  const p = problemsOf(b, ctx);
  assert.deepEqual(p.engagement, { product: "Choose a job, a run or a seat." });
  assert.equal(readyToQuote(p), false);
  assert.deepEqual(["engagement", "brief", "skills", "terms", "wallet", "review"].map((k) => statusOf(k as never, b, p)), ["todo", "todo", "todo", "todo", "info", "todo"]);
  assert.equal(nextStep("engagement", b, p), "brief");
});

test("console: each check lands on the step that holds its field, and shows only once that step is confirmed", () => {
  const b = { ...job({ amount: "30", deadline: NOW - 5, reviewer: "wallet", reviewerWallet: client, title: "ab" }), brief: "short" };
  const p = problemsOf(b, ctx);
  assert.deepEqual(Object.keys(p.brief).sort(), ["brief", "title"]);
  assert.deepEqual(Object.keys(p.terms).sort(), ["amount", "deadline", "reviewerWallet"]);
  assert.match(p.terms.amount!, /between 5 USDG and 25 USDG/);
  assert.match(p.terms.reviewerWallet!, /wallet that pays/);
  assert.equal(statusOf("terms", b, p), "todo", "an unconfirmed step never opens on errors");
  assert.equal(statusOf("terms", { ...b, confirmed: ["terms"] }, p), "problem");
  assert.equal(stepOf("docsUrl"), "brief");
  assert.equal(stepOf("payees"), "terms");
  assert.equal(stepOf("skills"), "skills");
});

test("console: a ready job becomes the same request the job form sends", () => {
  const b = job({ reviewer: "wallet", reviewerWallet: reviewer, visibility: "public" });
  const p = problemsOf(b, ctx);
  assert.equal(readyToQuote(p), true);
  assert.deepEqual(requestOf(b, client), { product: "job", client, title: "Market scan", brief, amount: "10", deadline: NOW + 86_400, reviewer, visibility: "public" });
  assert.equal(statusOf("skills", b, p), "todo", "a job's skills are the client's to choose, none included");
  assert.equal(nextStep("brief", b, p), "skills");
  assert.equal(nextStep("brief", { ...b, confirmed: ["skills"] }, p), "review", "once the client has looked, none chosen is an answer");
  assert.equal(statusOf("skills", { ...b, product: "run" }, problemsOf({ ...b, product: "run" }, ctx)), "none", "a run takes none");
});

test("console: a job's catalog skills go into its request and its link, each kept at the version it was chosen at", () => {
  const listings = [{ id: "tide-prices", version: 2, skill: { hash: `0x${"AB".repeat(32)}` } }];
  const picked: Build = { ...job({ reviewer: "wallet", reviewerWallet: reviewer }), skills: ["tide-prices"], versions: chosenAt({}, ["tide-prices"], listings) };
  assert.deepEqual(picked.versions, { "tide-prices": { version: 2, hash: `0x${"ab".repeat(32)}` } });
  assert.deepEqual((requestOf(picked, client) as { skills?: string[] }).skills, ["tide-prices"]);
  assert.equal("skills" in requestOf({ ...picked, skills: [] }, client), false, "a job with none asks as it always did");
  assert.deepEqual(buildOf(requestOf(picked, client)).skills, ["tide-prices"]);
  assert.deepEqual(linkOf(linkFor(picked)).skills, ["tide-prices"], "a job's link carries its skills");
  assert.deepEqual(restoreBuild(JSON.parse(JSON.stringify(picked)), NOW).versions, picked.versions);
  assert.deepEqual(restoreBuild({ ...picked, versions: { "tide-prices": { version: 0, hash: "x" }, "../x": { version: 1, hash: `0x${"ab".repeat(32)}` } } }, NOW).versions, {}, "versions out of shape are dropped");

  assert.deepEqual(changedOf(picked, listings), []);
  const moved = [{ id: "tide-prices", version: 3, skill: { hash: `0x${"cd".repeat(32)}` } }];
  assert.deepEqual(changedOf(picked, moved), ["tide-prices"]);
  const p = problemsOf(picked, { ...ctx, listed: ["tide-prices"], changed: ["tide-prices"] });
  assert.equal(p.skills.skills, "tide-prices changed in the catalog since you chose it. Read the new version, then keep it to ask for a quote.");
  assert.equal(readyToQuote(p), false);
  assert.deepEqual(changedOf({ ...picked, versions: chosenAt(picked.versions, ["tide-prices"], moved) }, moved), [], "keeping the new version clears it");
  assert.deepEqual(changedOf({ ...picked, versions: {} }, moved), [], "a skill chosen before versions were kept is not called changed");

  const keyed = problemsOf(picked, { ...ctx, listed: ["tide-prices"], keyed: ["tide-prices"] });
  assert.equal(keyed.skills.skills, keyedText(["tide-prices"]));
  assert.equal(keyedText(["tide-prices"]), "tide-prices needs a secret, such as an API key, which only a monthly seat can hold. Take a seat to use it, or pick other skills for the job.");
  assert.deepEqual(problemsOf({ ...picked, product: "seat" }, { ...ctx, listed: ["tide-prices"], keyed: ["tide-prices"] }).skills, {}, "a seat holds secrets");
  assert.match(problemsOf({ ...picked, skills: Array.from({ length: 21 }, (_, i) => `s${i}`) }, ctx).skills.skills!, /at most 20/);
});

test("console: choosing another engagement keeps every earlier answer, and choosing back restores them", () => {
  const seat: Build = { ...job(), skills: ["acme"] };
  const asRun = { ...seat, product: "run" as const };
  assert.equal(asRun.job.amount, "10");
  assert.deepEqual(asRun.skills, ["acme"]);
  const back = { ...asRun, product: "seat" as const };
  assert.deepEqual(requestOf(back, client), { product: "seat", client, brief, skills: ["acme"] });
  assert.equal(requestOf({ ...back, product: "job" }, client).product, "job");
});

test("console: run payees and seat skills are checked where they are chosen", () => {
  const run: Build = { ...emptyBuild(), product: "run", brief, run: { docsUrl: "http://docs.example.com", payees: `nope\n${client}`, visibility: "public" } };
  const p = problemsOf(run, ctx);
  assert.match(p.brief.docsUrl!, /https/);
  assert.match(p.terms.payees!, /not a wallet address/);
  const seat: Build = { ...emptyBuild(), product: "seat", brief, skills: Array.from({ length: 21 }, (_, i) => `s${i}`) };
  assert.match(problemsOf(seat, ctx).skills.skills!, /at most 20/);
  assert.equal(statusOf("skills", seat, problemsOf(seat, ctx)), "problem");
});

test("console: a product the desk does not take is a problem on the engagement step", () => {
  const closed = { ...config, till: null };
  const p = problemsOf({ ...emptyBuild(), product: "seat", brief }, { ...ctx, config: closed });
  assert.match(p.engagement.product!, /not taking payments for runs and seats/);
  assert.equal(readyToQuote(p), false);
});

test("console: a saved quote matches the build only while the build is unchanged", () => {
  const b = job({ reviewer: "council" });
  const asked = requestOf(b, client);
  assert.equal(sameRequest(asked, requestOf(b, client)), true);
  assert.equal(sameRequest(asked, requestOf(job({ reviewer: "council", amount: "11" }), client)), false);
  assert.equal(sameRequest(asked, requestOf(b, reviewer)), false, "a quote for another wallet is not this build's");
});

test("console: a request reopens as the build it came from", () => {
  const b = job({ reviewer: "wallet", reviewerWallet: reviewer, visibility: "parties" });
  const back = buildOf(requestOf(b, client));
  assert.deepEqual(requestOf(back, client), requestOf(b, client));
  const run: Build = { ...emptyBuild(), product: "run", brief, run: { docsUrl: "https://docs.example.com", payees: reviewer, visibility: "parties" } };
  assert.deepEqual(requestOf(buildOf(requestOf(run, client)), client), requestOf(run, client));
  const renewal = buildOf({ product: "seat", client, brief, skills: ["acme"], agentId: "12" });
  assert.deepEqual([renewal.product, renewal.renew, renewal.skills], ["seat", "12", ["acme"]]);
});

test("console: a saved build from an older draft or a stranger is filled out to the current shape", () => {
  assert.deepEqual(restoreBuild(null), emptyBuild());
  const r = restoreBuild({ product: "plane", brief: 3, job: { title: "Kept" }, skills: ["a", 2], renew: "x", confirmed: ["brief", "nope"] });
  assert.equal(r.product, null);
  assert.equal(r.brief, "");
  assert.equal(r.job.title, "Kept");
  assert.equal(r.job.reviewer, "wallet", "a build that names no reviewer starts on a second wallet of the client's");
  assert.deepEqual(r.skills, ["a"]);
  assert.equal(r.renew, null);
  assert.deepEqual(r.confirmed, ["brief"]);
});

test("console: the desk's answer on the brief holds while the brief is unchanged, and a decline stops the quote at step 02", () => {
  const declined: Advice = { decision: "declined", code: "too_broad", reason: "Mapping every seller is too broad for one run.", change: "Narrow it to one result the agent can finish in one run.", deliverable: null, by: "model", complete: true, unreviewed: null };
  const b = job();
  assert.deepEqual(draftOf(b), { product: "job", title: "Market scan", brief, amount: "10" });
  assert.deepEqual(draftOf({ ...emptyBuild(), product: "run", brief: ` ${brief} `, run: { ...emptyBuild().run, docsUrl: " https://docs.example.com ", payees: client } }), { product: "run", docsUrl: "https://docs.example.com", brief }, "a run's payees are not part of what the desk reads");
  assert.equal(draftOf(emptyBuild()), null);
  const checked: Build = { ...b, check: { for: draftOf(b)!, advice: declined } };
  assert.equal(adviceOf(checked), declined);
  assert.deepEqual(problemsOf(checked, ctx).brief, { brief: "Mapping every seller is too broad for one run. Narrow it to one result the agent can finish in one run." });
  assert.equal(readyToQuote(problemsOf(checked, ctx)), false);
  assert.equal(statusOf("brief", { ...checked, confirmed: ["brief"] }, problemsOf(checked, ctx)), "problem");
  const edited = { ...checked, brief: `${brief} Only on Base.` };
  assert.equal(adviceOf(edited), null, "an edit sets the answer aside");
  assert.equal(readyToQuote(problemsOf(edited, ctx)), true);
  assert.equal(adviceOf({ ...checked, job: { ...checked.job, title: "Another scan" } }), null, "so does a new title");
  assert.equal(adviceOf({ ...checked, job: { ...checked.job, amount: "12" } }), declined, "the terms are not part of it");
  const overCaps: Advice = { ...declined, code: "over_caps", reason: "The brief asks the agent to spend $1500, and one task may spend at most $20." };
  assert.equal(adviceOf({ ...checked, check: { for: draftOf(b)!, advice: overCaps }, job: { ...checked.job, amount: "1500" } }), null, "but a new price is part of a decline over the caps: money in the brief at the price is the price");
  assert.deepEqual(problemsOf({ ...checked, brief: "short" }, ctx).brief, { brief: "Write at least 20 characters: 15 more." }, "the brief's own problem comes first");

  const atSigning = declinedAtSigning(b, `${declineText(declined)} Nothing was charged.`);
  assert.deepEqual(problemsOf(atSigning, ctx).brief, problemsOf(checked, ctx).brief, "a decline at signing reads as the one before it");
  const beforeSigning = declinedAtSigning(b, `${declineText(declined)} Nothing was signed.`);
  assert.deepEqual(problemsOf(beforeSigning, ctx).brief, problemsOf(checked, ctx).brief, "and so does the client's own check before the wallet signs");
  assert.equal(declinedAtSigning(emptyBuild(), "Declined.").check, null);
});

test("console: a quote that pins another version of a chosen skill than the one read is caught", () => {
  const versions = { prices: { version: 2, hash: `0x${"ab".repeat(32)}` }, notes: { version: 1, hash: `0x${"cd".repeat(32)}` } };
  const pin = (id: string, version: number, hash: string) => ({ id, version, skillVersion: "1.0.0", hash });
  assert.deepEqual(pinnedElsewhere({ versions }, [pin("prices", 2, `0x${"AB".repeat(32)}`), pin("notes", 1, `0x${"cd".repeat(32)}`)]), [], "the versions read, whatever the case of the hash");
  assert.deepEqual(pinnedElsewhere({ versions }, [pin("prices", 3, `0x${"ef".repeat(32)}`), pin("notes", 1, `0x${"00".repeat(32)}`)]), ["prices", "notes"]);
  assert.deepEqual(pinnedElsewhere({ versions }, [pin("other", 1, `0x${"00".repeat(32)}`)]), [], "a skill chosen before versions were kept counts as read");
});

test("console: a kept answer is restored only in the shape the desk gives", () => {
  const advice: Advice = { decision: "accepted", code: "taken", reason: "The work is narrow and checkable.", change: null, deliverable: "A table of five sellers.", by: "model", complete: true, unreviewed: null };
  const kept = JSON.parse(JSON.stringify({ ...job(), check: { for: draftOf(job()), advice } }));
  assert.deepEqual(restoreBuild(kept).check, { for: draftOf(job()), advice });
  assert.equal(restoreBuild({ ...kept, check: { for: { product: "job", brief }, advice } }).check, null, "a draft missing its title");
  assert.equal(restoreBuild({ ...kept, check: { for: { ...draftOf(job()), extra: "x" }, advice } }).check, null);
  assert.equal(restoreBuild({ ...kept, check: { for: draftOf(job()), advice: { ...advice, decision: "maybe" } } }).check, null);
  assert.equal(restoreBuild({ ...job(), check: "yes" }).check, null);
  assert.equal(emptyBuild().check, null);
});

test("console: due now and what the agent may spend later are two figures from the desk and the quote, never one", () => {
  assert.deepEqual(dueNow(emptyBuild(), config, null), { units: null, from: "none" });
  assert.deepEqual(dueNow(job({ amount: "12.5" }), config, null), { units: 12_500_000n, from: "build" });
  assert.deepEqual(dueNow(job({ amount: "x" }), config, null), { units: null, from: "none" });
  assert.deepEqual(dueNow({ ...emptyBuild(), product: "run" }, config, null), { units: BigInt(config.prices.run), from: "desk" });
  assert.deepEqual(dueNow({ ...emptyBuild(), product: "seat" }, config, null), { units: BigInt(config.prices.seat), from: "desk" });
  assert.deepEqual(dueNow({ ...emptyBuild(), product: "seat" }, config, 7_000_000n), { units: 7_000_000n, from: "quote" }, "the quote wins once there is one");
  const later = spendLater(job(), config);
  assert.equal(later.month, null);
  assert.deepEqual(later.caps.map((c) => [c.chainId, c.perPayment, c.perTask, c.perDay]), [[4663, 4_000_000n, 15_000_000n, 40_000_000n], [8453, 5_000_000n, 20_000_000n, 50_000_000n]]);
  assert.deepEqual(spendLater({ ...emptyBuild(), product: "seat" }, config).month, { model: 50_000_000n, spend: 40_000_000n, allSeats: null, markupBps: 1000 });
  assert.deepEqual(capsOf({ caps: [] }), []);
  assert.equal(unitsOf("1.0000001"), null);
  assert.equal(unitsOf(" 3 "), 3_000_000n);
});

test("console: the agent chosen goes into the request of any product, never a renewal's, and is kept with the build", () => {
  const ready = (product: "job" | "run" | "seat") => {
    const b = emptyBuild();
    return product === "job" ? { ...b, product, brief, job: { ...b.job, title: "Market scan", amount: "10", deadline: NOW + 2 * 86_400, reviewerWallet: reviewer } } : product === "run" ? { ...b, product, brief, run: { ...b.run, docsUrl: "https://docs.example.com" } } : { ...b, product, brief };
  };
  for (const product of ["job", "run", "seat"] as const) {
    const request = requestOf({ ...ready(product), agent: "26705" } as Build, client) as { agent?: string };
    assert.equal(request.agent, "26705", product);
    assert.equal((requestOf(ready(product) as Build, client) as { agent?: string }).agent, undefined, `${product}: no choice, no agent`);
  }
  assert.equal((requestOf({ ...ready("seat"), agent: "26705", renew: "26705" } as Build, client) as { agent?: string }).agent, undefined, "a renewal keeps its seat's agent");
  assert.equal(buildOf(requestOf({ ...ready("seat"), agent: "26705" } as Build, client)).agent, "26705");
  assert.equal(restoreBuild(JSON.parse(JSON.stringify({ ...ready("seat"), agent: "26705" }))).agent, "26705");
  assert.equal(restoreBuild({ ...ready("seat"), agent: "not an id" }).agent, null);
  assert.equal(sameRequest(requestOf({ ...ready("seat"), agent: "1" } as Build, client), requestOf({ ...ready("seat"), agent: "2" } as Build, client)), false, "another agent asks for a new quote");
});

test("console: a seat's own caps are checked at the Wallet step, sent only when typed, kept with the build and shown as what the seat may use", () => {
  const seat = (caps: Partial<Build["caps"]>): Build => ({ ...emptyBuild(), product: "seat", brief, caps: { model: "", spend: "", allSeats: "", ...caps } });
  assert.deepEqual(problemsOf(seat({}), ctx).wallet, {}, "no caps of its own: the desk's");
  const bounded = { ...ctx, config: { ...config, seats: { ...config.seats, modelReserve: "5081920" } } };
  assert.deepEqual(Object.keys(problemsOf(seat({ model: "5", allSeats: "5", spend: "1" }), bounded).wallet), ["capModel", "capAllSeats"]);
  assert.deepEqual(problemsOf(seat({ model: "5.08192", allSeats: "5.08192", spend: "1" }), bounded).wallet, {});
  const wrong = problemsOf(seat({ model: "50.5", spend: "ten", allSeats: "0" }), ctx).wallet;
  assert.deepEqual(wrong, { capModel: "The desk's cap is 50 USDG. Yours can be that or lower.", capSpend: "Give an amount in USDG, such as 20 or 12.5.", capAllSeats: "Give an amount above 0, or leave it empty for no cap across your seats." });
  assert.equal(problemsOf(seat({ spend: "40.000001" }), ctx).wallet.capSpend, "The desk's cap is 40 USDG. Yours can be that or lower.");
  assert.equal(statusOf("wallet", seat({ model: "0" }), problemsOf(seat({ model: "0" }), ctx)), "todo", "a problem shows once the step is confirmed");
  assert.equal(statusOf("wallet", { ...seat({ model: "0" }), confirmed: ["wallet"] }, problemsOf(seat({ model: "0" }), ctx)), "problem");
  assert.equal(statusOf("wallet", seat({ model: "12" }), problemsOf(seat({ model: "12" }), ctx)), "info");
  assert.equal(readyToQuote(problemsOf(seat({ model: "0" }), ctx)), false);
  assert.equal(stepOf("capAllSeats"), "wallet");

  const request = requestOf(seat({ model: " 12.5 ", allSeats: "100" }), client);
  assert.deepEqual(request.product === "seat" && request.caps, { model: "12.5", allSeats: "100" });
  assert.equal("caps" in requestOf(seat({}), client), false, "nothing typed, nothing sent");
  assert.deepEqual(buildOf(request).caps, { model: "12.5", spend: "", allSeats: "100" });
  assert.deepEqual(restoreBuild(JSON.parse(JSON.stringify(seat({ spend: "5" })))).caps, { model: "", spend: "5", allSeats: "" });
  assert.deepEqual(restoreBuild({ product: "seat" }).caps, { model: "", spend: "", allSeats: "" }, "a build saved before caps opens with none");
  assert.deepEqual(spendLater(seat({ model: "12.5", spend: "60", allSeats: "100" }), config).month, { model: 12_500_000n, spend: 40_000_000n, allSeats: 100_000_000n, markupBps: 1000 }, "a cap above the desk's shows the desk's");
});

test("console: one route for the console, a product or a renewal in its address, and the old forms still matched", () => {
  assert.deepEqual(match("/hire"), { page: "console", renew: null, fragment: "" });
  assert.deepEqual(match("/hire", "?renew=12", "#product=seat"), { page: "console", renew: "12", fragment: "product=seat" });
  assert.deepEqual(match("/hire", "?renew=abc"), { page: "console", renew: null, fragment: "" });
  assert.equal(href.console({ product: "run" }), "/hire#product=run");
  assert.equal(href.console({ renew: "12" }), "/hire?renew=12");
  assert.deepEqual(match("/hire/job"), { page: "console", renew: null, fragment: "product=job" }, "an earlier form's address opens the build sheet on its product");
  assert.deepEqual(match("/"), { page: "start" });
});

test("fixed prices fill blank job amounts without changing a link or saved quote", () => {
  const fixed = { prices: { ...config.prices, jobMin: "5250000", jobMax: "5250000" } };
  const blank = job({ amount: "" });
  assert.equal(withFixedPrice(blank, fixed).job.amount, "5.25");
  assert.equal(blank.job.amount, "");
  assert.equal(withFixedPrice(blank, config), blank);
  assert.equal(withFixedPrice(job({ amount: "10" }), fixed).job.amount, "10");
  assert.equal(withFixedPrice({ ...blank, quoteId: "saved" }, fixed).job.amount, "");
  const empty = emptyBuild();
  assert.equal(withFixedPrice(empty, fixed), empty);
});

test("the job price uses the whole hire minimum without changing the price of a part", () => {
  const prices = { ...config.prices, jobMax: "500000000" };
  const hire = { min: "100000000", partsPerAgent: 10 };
  assert.equal(jobPrice({ prices, hire }), "100 USDG to 500 USDG");
  assert.equal(jobPrice({ prices, hire: { ...hire, min: "2000000" } }), "5 USDG to 500 USDG");
  assert.equal(jobPrice({ prices }), "5 USDG to 500 USDG");
  const fixed = { prices, hire: { ...hire, min: prices.jobMax } };
  assert.equal(jobPrice(fixed), "500 USDG");
  assert.equal(withFixedPrice(job({ amount: "" }), fixed).job.amount, "500");
  const parts = ["a", "b"].map(title => ({ title, brief: "", amount: "" }));
  const equal = withFixedPrice(job({ amount: "", parts }), fixed);
  assert.deepEqual(equal.job.parts.map(p => p.amount), ["250", "250"]);
  const custom = job({ amount: "", parts, split: "custom" });
  assert.equal(withFixedPrice(custom, fixed).job.parts, parts);
  assert.equal(withFixedPrice(job({ amount: "20" }), fixed).job.amount, "20");
  assert.equal(prices.jobMin, "5000000");
});
