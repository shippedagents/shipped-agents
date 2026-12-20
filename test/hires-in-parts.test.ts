import { test } from "node:test";
import assert from "node:assert/strict";
import { keccak256, stringToBytes, type Address } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { canonical } from "@shippedcalls/sdk";
import { DEV_PRICES, loadConfig, publicView } from "../src/config.ts";
import { buildQuote, jobBond, partsOf, QuoteError, quoteRequest, screenPieces, termsOf, workBrief } from "../src/quote.ts";
import { bondOf } from "../src/terms-shape.ts";
import { capacitySchema } from "../src/shapes.ts";
import { bondDay, checkBond, deskPolicy } from "../src/policy.ts";
import { checkQuote } from "../src/client/checks.ts";
import { DEEDS, USDG as USDG_TOKEN } from "../src/chain.ts";
import { CheckFailed, createClient, Declined } from "../src/client.ts";
import { equalParts } from "../src/bin/cli.ts";
import { bondLine, checkJob, emptyJob, equalShares, jobRequest, spread, withParts } from "../web/hire.ts";
import { fakeDesk, recording, REGISTRY } from "./fake-desk.ts";
import { deskWorld } from "./desk-world.ts";

// The settings the owner set for a desk that takes hires: at least 100 USDG a hire, and a bond of 10% up to 10 USDG.
const HIRES = { SA_PRICE_JOB_MIN: "5", SA_PRICE_JOB_MAX: "1000", SA_HIRE_MIN: "100", SA_HIRE_BOND_CAP: "10" };
const BASE = { ...DEV_PRICES, SA_PUBLIC_URL: "https://agents.example", SA_ENGAGEMENT_REGISTRY: "0x1111111111111111111111111111111111111111" };
const USDG = 1_000_000n;
const now = 1_800_000_000;
const client = "0x2222222222222222222222222222222222222222";
const reviewer = "0x5555555555555555555555555555555555555555";
const ctxOf = (config: ReturnType<typeof loadConfig>) => ({ config, provider: "0x3333333333333333333333333333333333333333" as Address, agentId: 22n, agentWallet: "0x4444444444444444444444444444444444444444" as Address, now, registry: "0x1111111111111111111111111111111111111111" as Address });
const job = (over: Record<string, unknown> = {}) => quoteRequest.parse({ product: "job", client, title: "Weekly gas report", brief: "A weekly gas report for two chains, with the source of every figure.", amount: "100", deadline: now + 7200, reviewer, ...over });
const refused = (code: string, detail?: RegExp) => (e: unknown) => e instanceof QuoteError && e.code === code && (!detail || detail.test(e.message));
const three = [
  { amount: "40", title: "Gas on Robinhood Chain", brief: "Median and 95th percentile gas on Robinhood Chain for the past week, by day." },
  { amount: "30", title: "Gas on Base", brief: "Median and 95th percentile gas on Base for the past week, by day." },
  { amount: "30" },
];

test("a desk without the hire settings quotes, publishes and bonds exactly as before, and refuses parts", () => {
  const config = loadConfig(BASE);
  assert.equal(config.hire, null);
  assert.equal(config.bondCap, null);
  const view = publicView(config) as Record<string, unknown>;
  assert.ok(!("hire" in view) && !("bondCap" in view), "/v1/config gains no field on a desk that sets neither");
  const q = buildQuote(job({ amount: "1" }), ctxOf(config));
  assert.equal(q.terms.price.amount, String(USDG), "a 1 USDG job still quotes");
  assert.equal(q.terms.review!.workerBond, "100000", "and its bond is 10% of the price");
  assert.equal(buildQuote(job({ amount: "10" }), ctxOf(config)).terms.review!.workerBond, String(USDG), "with no cap on the largest job");
  assert.ok(!("parts" in q.private), "a hire of one part carries no parts");
  assert.throws(() => buildQuote(job({ amount: "10", parts: [{ amount: "5" }, { amount: "5" }] }), ctxOf(config)), refused("parts_unavailable", /does not split a hire into parts/));
  assert.equal(jobBond(10n * USDG, config), USDG);
});

test("the minimum holds for a hire of one part and for one in parts, and says so plainly", () => {
  const config = loadConfig({ ...BASE, ...HIRES });
  assert.deepEqual(config.hire, { min: 100n * USDG, partsPerAgent: 10, subagents: null });
  assert.deepEqual((publicView(config) as Record<string, unknown>).hire, { min: "100000000", partsPerAgent: 10 });
  const message = /^A job hire on this desk is at least 100 USDG, whether one agent works it or it is split into parts\. Ask for 100 USDG or more\. Nothing was quoted\.$/;
  assert.throws(() => buildQuote(job({ amount: "99.99" }), ctxOf(config)), refused("below_hire_minimum", message));
  assert.throws(() => buildQuote(job({ amount: "5" }), ctxOf(config)), refused("below_hire_minimum", message), "the job minimum alone no longer reaches a quote");
  assert.throws(() => buildQuote(job({ amount: "60", parts: [{ amount: "30" }, { amount: "30" }] }), ctxOf(config)), refused("below_hire_minimum", message));
  assert.equal(buildQuote(job(), ctxOf(config)).terms.price.amount, String(100n * USDG));
  assert.throws(() => buildQuote(job({ amount: "1000.01" }), ctxOf(config)), refused("above_maximum"));
  // Runs and seats keep their own prices.
  const run = buildQuote(quoteRequest.parse({ product: "run", client, docsUrl: "https://docs.example.com", brief: "Sign up from the docs and make one paid call." }), ctxOf(config));
  assert.equal(run.terms.price.amount, String(2n * USDG));
});

test("the bond on a hire is 10% of the hire, up to the cap, and the bond day is checked against the capped bond", () => {
  const config = loadConfig({ ...BASE, ...HIRES });
  assert.equal(config.bondCap, 10n * USDG);
  assert.equal((publicView(config) as Record<string, unknown>).bondCap, "10000000");
  for (const [amount, bond] of [["100", 10n], ["50", 5n], ["1000", 10n], ["250", 10n]] as const) {
    if (BigInt(amount) * USDG >= config.hire!.min) assert.equal(buildQuote(job({ amount }), ctxOf(config)).terms.review!.workerBond, String(bond * USDG), `the bond on ${amount}`);
    assert.equal(bondOf(BigInt(amount) * USDG, 1000, config.bondCap), bond * USDG);
  }
  assert.equal(bondOf(100n * USDG, 1000), 10n * USDG, "no cap without one");
  assert.equal(loadConfig({ ...BASE, ...HIRES, SA_BOND_DAY: "10" }).bondDay, 10n * USDG, "a day of one capped bond holds the largest job");
  assert.throws(() => loadConfig({ ...BASE, ...HIRES, SA_BOND_DAY: "9.99" }), /below the 10 USDG bond on the largest job this desk quotes \(SA_PRICE_JOB_MAX times SA_WORKER_BOND_BPS, at most SA_HIRE_BOND_CAP\)/);
  assert.throws(() => loadConfig({ ...BASE, ...HIRES, SA_PRICE_JOB_MAX: "99" }), /SA_HIRE_MIN is 100 USDG, above SA_PRICE_JOB_MAX of 99 USDG/);
  assert.throws(() => loadConfig({ ...BASE, ...HIRES, SA_HIRE_BOND_CAP: "0" }), /SA_HIRE_BOND_CAP is more than 0 USDG/);
  assert.throws(() => loadConfig({ ...BASE, SA_HIRE_PARTS_PER_AGENT: "4" }), /SA_HIRE_PARTS_PER_AGENT goes with SA_HIRE_MIN/);
  assert.throws(() => loadConfig({ ...BASE, ...HIRES, SA_PRICE_JOB_MIN: "25", SA_PRICE_JOB_MAX: "100", SA_HIRE_PARTS_PER_AGENT: "5" }), /Lower it to at most 4/);
  assert.equal(loadConfig({ ...BASE, ...HIRES, SA_PRICE_JOB_MIN: "25", SA_PRICE_JOB_MAX: "100" }).hire!.partsPerAgent, 4, "unset, as many parts as fit in the largest job");
});

test("a hire in parts is one quote for the whole price, with the parts in its private terms", () => {
  const config = loadConfig({ ...BASE, ...HIRES });
  const q = buildQuote(job({ parts: three }), ctxOf(config));
  assert.equal(q.terms.price.amount, String(100n * USDG), "one price, the whole hire");
  assert.equal(q.message.agentId, 22n, "one engagement, for one agent");
  assert.equal(q.terms.review!.workerBond, String(10n * USDG), "one bond on the whole hire");
  assert.ok(!("parts" in q.terms), "the public terms show no part");
  assert.deepEqual(q.private.parts, [
    { amount: "40000000", title: "Gas on Robinhood Chain", brief: three[0]!.brief },
    { amount: "30000000", title: "Gas on Base", brief: three[1]!.brief },
    { amount: "30000000", title: null, brief: null },
  ]);
  assert.equal(q.terms.private, keccak256(stringToBytes(canonical(q.private))), "the hash the engagement signs covers the parts");
  const merged = termsOf({ terms: q.document, private: canonical(q.private) });
  assert.equal(merged.parts!.length, 3);
  // A run or seat never carries parts, even in a private part the desk wrote.
  const run = buildQuote(quoteRequest.parse({ product: "run", client, docsUrl: "https://docs.example.com", brief: "Sign up from the docs and make one paid call." }), ctxOf(config));
  assert.throws(() => termsOf({ terms: run.document, private: canonical({ ...run.private, parts: q.private.parts }) }), /private part does not fit a run/);
});

test("the splits: shares add up to the price, each pays the job minimum, and one agent works at most its parts", () => {
  const config = loadConfig({ ...BASE, ...HIRES });
  const ten = Array.from({ length: 10 }, () => ({ amount: "10" }));
  assert.equal(buildQuote(job({ parts: ten }), ctxOf(config)).private.parts!.length, 10);
  assert.throws(() => buildQuote(job({ amount: "110", parts: [...ten, { amount: "10" }] }), ctxOf(config)), refused("too_many_parts", /^One agent works every part of a hire on this desk, so a hire has at most 10 parts, and this one has 11\. Ask for 10 parts or fewer\. Nothing was quoted\.$/));
  assert.throws(() => buildQuote(job({ parts: [{ amount: "40" }, { amount: "40" }] }), ctxOf(config)), refused("bad_parts", /come to 80 USDG/));
  assert.throws(() => buildQuote(job({ parts: [{ amount: "96" }, { amount: "4" }] }), ctxOf(config)), refused("bad_parts", /Part 2 is 4 USDG, and each part is at least 5 USDG/));
  assert.throws(() => partsOf(job({ parts: [{ amount: "50" }, { amount: "50" }], workroom: true }), 100n * USDG, config), refused("bad_parts", /A hire with a workroom is one part/));
  assert.throws(() => quoteRequest.parse({ ...job(), parts: [{ amount: "100" }] }), /parts/, "a hire of one part lists no parts");
  assert.equal(loadConfig({ ...BASE, ...HIRES, SA_HIRE_PARTS_PER_AGENT: "4" }).hire!.partsPerAgent, 4, "a desk sets how many parts one agent works");

  // The presets every surface offers split the price evenly, to the last base unit.
  assert.deepEqual(equalParts("100", 3), ["33.333334", "33.333333", "33.333333"]);
  assert.deepEqual(equalShares("100", 4), ["25", "25", "25", "25"]);
  const sum = (xs: string[]) => xs.reduce((a, x) => a + BigInt(Math.round(Number(x) * 1e6)), 0n);
  for (const n of [2, 3, 7, 10]) assert.equal(sum(equalParts("100", n)), 100n * USDG, `${n} equal parts add up`);
  const q = buildQuote(job({ parts: equalParts("100", 3).map((amount) => ({ amount })) }), ctxOf(config));
  assert.equal(q.private.parts!.length, 3, "an equal split from the CLI quotes");
});

test("the agent works every part from one brief, in order, and every part's brief is screened", () => {
  const config = loadConfig({ ...BASE, ...HIRES });
  const terms = termsOf({ terms: buildQuote(job({ parts: three }), ctxOf(config)).document, private: canonical(buildQuote(job({ parts: three }), ctxOf(config)).private) });
  const brief = workBrief(terms);
  assert.ok(brief.startsWith(terms.brief), "the hire's brief comes first");
  assert.match(brief, /This hire has 3 parts\. Work each part from its own brief, in order/);
  assert.match(brief, /Deliver one report with one top-level section for each part, in this order, each headed "Part n: " and the part's title\./);
  assert.match(brief, /Part 1: Gas on Robinhood Chain \(40 of 100 USDG, 40% of the hire\)/);
  assert.match(brief, /Part 3: Weekly gas report \(30 of 100 USDG, 30% of the hire\)\nWork from the hire's brief above\./);
  const one = termsOf({ terms: buildQuote(job(), ctxOf(config)).document, private: canonical(buildQuote(job(), ctxOf(config)).private) });
  assert.equal(workBrief(one), one.brief, "a hire of one part is worked from its brief alone, as before");
  assert.deepEqual(screenPieces(one), [one]);

  // Parts whose briefs together outrun what the screen reads are screened in pieces, numbered as the agent reads them.
  const long = (n: number) => ({ amount: "10", title: `Section ${n}`, brief: `${"Collect and cite the figures for this market. ".repeat(30)}`.slice(0, 1400) });
  const many = termsOf({ terms: buildQuote(job({ parts: Array.from({ length: 10 }, (_, i) => long(i + 1)) }), ctxOf(config)).document, private: canonical(buildQuote(job({ parts: Array.from({ length: 10 }, (_, i) => long(i + 1)) }), ctxOf(config)).private) });
  const pieces = screenPieces(many);
  assert.ok(pieces.length > 1, "too long to screen as one");
  for (const piece of pieces) assert.ok(piece.brief.length <= 10_000 && piece.parts === undefined, "each piece is read whole, as the brief it holds");
  const seen = pieces.flatMap((p) => [...p.brief.matchAll(/^Part (\d+): Section (\d+)/gm)].map((m) => [m[1], m[2]]));
  assert.deepEqual(seen, Array.from({ length: 10 }, (_, i) => [String(i + 1), String(i + 1)]), "every part is screened once, under its own number");
});

const hireOf = (address: Address, extra: Record<string, unknown> = {}) => ({ product: "job" as const, client: address, title: "Weekly gas report", brief: "A weekly gas report for two chains, with the source of every figure.", amount: "100", deadline: Math.floor(Date.now() / 1000) + 2 * 86_400, reviewer: privateKeyToAccount(generatePrivateKey()).address, ...extra });

function fakeJobs() {
  const calls: string[] = [];
  let funded = false;
  const jobs = () =>
    ({
      get: async (id: string) => ({ id, funded, escrow: funded ? "110000000" : "0", state: funded ? "in_progress" : "awaiting_funds" }),
      check: async (id: string, agreement: { amount: bigint }) => (calls.push(`check ${id} ${agreement.amount}`), { ok: true, problems: [] }),
      fund: async (id: string, agreement: { amount: bigint }, { maxFund }: { maxFund: bigint }) => {
        calls.push(`fund ${id} ${agreement.amount} ${maxFund}`);
        funded = true;
        return { id, tx: { hash: `0x${"ab".repeat(32)}` }, amount: agreement.amount.toString() };
      },
    }) as never;
  return { jobs, calls };
}

test("all or none: a hire in parts is signed once and funded in one payment of the whole price", async () => {
  const desk = fakeDesk({ env: HIRES });
  const signer = recording(privateKeyToAccount(generatePrivateKey()));
  const jobs = fakeJobs();
  const lines: string[] = [];
  const shipped = createClient({ desk: "https://desk.test", chainId: 4663, wallet: signer.wallet, fetch: desk.fetch, jobs: jobs.jobs, limit: "1000", maxWait: 5, confirm: (step) => (lines.push(...step.lines), true) });
  const { hire } = await shipped.hireJob(hireOf(signer.address, { parts: three }));
  assert.equal(signer.signed.length, 1, "one signature, the engagement, however many parts");
  assert.deepEqual(jobs.calls, ["check 77 100000000", "fund 77 100000000 100000000"], "one funding of the whole price, never one per part");
  assert.equal(shipped.spent(), 100n * USDG);
  assert.equal(hire.quote.private!.parts!.length, 3);
  const text = lines.join("\n");
  assert.match(text, /The hire is one job in 3 parts: you sign once and fund once\. The agent is asked for one report with a section for each part, and your reviewer checks that each is there and rules on the hire as a whole\./);
  assert.match(text, /Part 1: Gas on Robinhood Chain, 40 USDG\.\nPart 2: Gas on Base, 30 USDG\.\nPart 3: Weekly gas report, 30 USDG, from the hire's brief\./);
  assert.match(text, /posts its 10 USDG bond/);

  // A client that declines pays nothing for any part.
  const none = fakeJobs();
  const declining = createClient({ desk: "https://desk.test", chainId: 4663, wallet: signer.wallet, fetch: fakeDesk({ env: HIRES }).fetch, jobs: none.jobs, limit: "1000", maxWait: 5, confirm: () => false });
  await assert.rejects(declining.hireJob(hireOf(signer.address, { parts: three })), Declined);
  assert.deepEqual(none.calls, []);
});

test("a hire worked by subagents is still signed once and funded once, and the client signs no quote that differs on them", async () => {
  const env = { ...HIRES, SA_SUBAGENTS: "10", SA_TASK_MODEL_CAP: "40", SA_TASK_MODEL_SHARE_BPS: "5000", SA_HIRE_MODEL_CAP: "250" };
  const signer = recording(privateKeyToAccount(generatePrivateKey()));
  const jobs = fakeJobs();
  const lines: string[] = [];
  const hundred = equalParts("500", 100).map((amount) => ({ amount }));
  const shipped = createClient({ desk: "https://desk.test", chainId: 4663, wallet: signer.wallet, fetch: fakeDesk({ env }).fetch, jobs: jobs.jobs, limit: "1000", maxWait: 5, confirm: (step) => (lines.push(...step.lines), true) });
  const { hire } = await shipped.hireJob(hireOf(signer.address, { amount: "500", parts: hundred, subagents: true }));
  assert.equal(signer.signed.length, 1, "one signature for a hundred parts");
  assert.deepEqual(jobs.calls, ["check 77 500000000", "fund 77 500000000 500000000"]);
  assert.equal(hire.quote.private!.subagents, true);
  assert.ok(lines.includes("Parts 1 to 100: Weekly gas report, 5 USDG each, from the hire's brief."), "and one line for a hundred parts alike");
  assert.match(lines.join("\n"), /The hire is one job in 100 parts: you sign once and fund once\. Each part is worked by a subagent of its own, at the same time as the others as far as the desk has room\. Agent 12 certifies each one and answers for the whole hire, in one report with a section for each part, and your reviewer/);

  for (const asked of [true, undefined]) {
    const desk = fakeDesk({ env });
    desk.tamper.view = (v, q) => {
      const { subagents: _, ...rest } = v.private as Record<string, unknown>;
      const part = asked ? rest : { ...rest, subagents: true };
      const terms = { ...v.terms, private: keccak256(stringToBytes(canonical(part))) };
      const document = canonical(terms);
      const termsHash = keccak256(stringToBytes(document));
      desk.tamper.document = () => document;
      q.termsHash = termsHash;
      return { ...v, private: part, terms, termsHash, termsURI: `https://desk.test/v1/terms/${termsHash}`, typedData: { ...v.typedData, message: { ...v.typedData.message, termsHash } } } as unknown as typeof v;
    };
    const none = fakeJobs();
    const careful = createClient({ desk: "https://desk.test", chainId: 4663, wallet: signer.wallet, fetch: desk.fetch, jobs: none.jobs, limit: "1000", maxWait: 5 });
    await assert.rejects(careful.hireJob(hireOf(signer.address, { parts: three, ...(asked ? { subagents: true } : {}) })), (e: unknown) => e instanceof CheckFailed && (asked ? /the quote has one agent work them in turn/ : /which you did not ask for/).test(e.message));
    assert.deepEqual(none.calls, []);
  }
});

test("the client signs no hire whose refund for missing parts could be sent before the review is over", async () => {
  const env = { ...HIRES, SA_SUBAGENTS: "10", SA_TASK_MODEL_CAP: "40", SA_TASK_MODEL_SHARE_BPS: "5000", SA_HIRE_MODEL_CAP: "250" };
  const desk = fakeDesk({ env });
  desk.tamper.view = (v, q) => {
    const terms = { ...v.terms, refund: { ...(v.terms as { refund: { from: number } }).refund, from: (v.terms as { refund: { from: number } }).refund.from - 86_400 } };
    const document = canonical(terms);
    const termsHash = keccak256(stringToBytes(document));
    desk.tamper.document = () => document;
    q.termsHash = termsHash;
    return { ...v, terms, termsHash, termsURI: `https://desk.test/v1/terms/${termsHash}`, typedData: { ...v.typedData, message: { ...v.typedData.message, termsHash } } } as unknown as typeof v;
  };
  const signer = recording(privateKeyToAccount(generatePrivateKey()));
  const jobs = fakeJobs();
  const shipped = createClient({ desk: "https://desk.test", chainId: 4663, wallet: signer.wallet, fetch: desk.fetch, jobs: jobs.jobs, limit: "1000", maxWait: 5 });
  const error = await shipped.hireJob(hireOf(signer.address, { amount: "500", parts: equalParts("500", 10).map((amount) => ({ amount })), subagents: true })).then(() => null, (e: unknown) => e);
  assert.ok(error instanceof CheckFailed && error.check === "review" && /could be sent is not three days after the review window/.test(error.message), String(error));
  assert.deepEqual([signer.signed.length, jobs.calls.length], [0, 0]);
});

test("the client refuses a quote whose parts or bond are not what it asked for, before signing", async () => {
  const cases: [string, (v: import("../src/hiring.ts").QuoteView) => Record<string, unknown>, "terms" | "review" | "request"][] = [
    ["parts moved between shares", (v) => ({ private: { ...v.private!, parts: [{ ...v.private!.parts![0]!, amount: "30000000" }, { ...v.private!.parts![1]!, amount: "40000000" }, v.private!.parts![2]!] } }), "request"],
    ["a part dropped", (v) => ({ private: { ...v.private!, parts: v.private!.parts!.slice(0, 2) } }), "request"],
    ["a bond above the cap", (v) => ({ terms: { ...v.terms, review: { ...v.terms.review!, workerBond: "20000000", silenceSplitBps: 1666 } } }), "review"],
  ];
  for (const [what, change, check] of cases) {
    const desk = fakeDesk({ env: HIRES });
    const signer = recording(privateKeyToAccount(generatePrivateKey()));
    const jobs = fakeJobs();
    desk.tamper.view = (v, q) => {
      const next = change(v);
      const part = (next.private ?? v.private) as Record<string, unknown>;
      const terms = { ...((next.terms ?? v.terms) as Record<string, unknown>), private: keccak256(stringToBytes(canonical(part))) };
      const document = canonical(terms);
      const termsHash = keccak256(stringToBytes(document));
      desk.tamper.document = () => document;
      q.termsHash = termsHash;
      return { ...v, private: part, terms, termsHash, termsURI: `https://desk.test/v1/terms/${termsHash}`, typedData: { ...v.typedData, message: { ...v.typedData.message, termsHash } } } as unknown as typeof v;
    };
    const shipped = createClient({ desk: "https://desk.test", chainId: 4663, wallet: signer.wallet, fetch: desk.fetch, jobs: jobs.jobs, limit: "1000", maxWait: 5 });
    const error = await shipped.hireJob(hireOf(signer.address, { parts: three })).then(() => null, (e: unknown) => e);
    assert.ok(error instanceof CheckFailed, `${what}: expected CheckFailed, got ${error}`);
    assert.equal(error.check, check, what);
    assert.deepEqual([signer.signed.length, jobs.calls.length], [0, 0], `${what}: nothing signed or funded`);
  }
});

test("the web form splits the price, holds the minimum and says what the bond is", () => {
  const config = { prices: { jobMin: "5000000", jobMax: "1000000000", run: "2000000", seat: "3000000" }, workerBondBps: 1000, council: false, hire: { min: "100000000", partsPerAgent: 10 }, bondCap: "10000000" } as never;
  const at = 1_800_000_000;
  const base = { ...emptyJob(), title: "Weekly gas report", brief: "A weekly gas report for two chains, with sources.", deadline: at + 86_400, reviewerWallet: reviewer };
  assert.equal(checkJob({ ...base, amount: "50" }, { config, client, now: at }).amount, "A hire on this desk is at least 100 USDG, whether one agent works it or it is split into parts.");
  const split = withParts({ ...base, amount: "100" }, 3);
  assert.deepEqual(split.parts.map((p) => p.amount), ["33.333334", "33.333333", "33.333333"]);
  assert.deepEqual(checkJob(split, { config, client, now: at }), {});
  assert.deepEqual(spread({ ...split, amount: "120" }).parts.map((p) => p.amount), ["40", "40", "40"], "an equal split follows the price");
  assert.ok(!("subagents" in jobRequest(split, client, [], config)), "a desk that works parts in turn is asked for nothing more");
  assert.match(checkJob(withParts({ ...base, amount: "100" }, 11), { config, client, now: at }).parts ?? "", /One agent works at most 10 parts/);

  // Where the desk works parts at once, a split hire asks for it, and takes as many parts as the desk says.
  const together = { ...(config as object), hire: { min: "100000000", partsPerAgent: 10, subagents: { atOnce: 10, parts: 100, partMin: "5000000" } } } as never;
  const hundred = withParts({ ...base, amount: "500" }, 100);
  assert.deepEqual(checkJob(hundred, { config: together, client, now: at }), {});
  assert.equal(checkJob({ ...hundred, deadline: at + 9 * 3_600 }, { config: together, client, now: at }).deadline, "The desk works up to 10 parts at once. Give 100 parts at least 10 hours.");
  const asked = jobRequest(hundred, client, [], together);
  assert.deepEqual([asked.parts!.length, asked.subagents], [100, true]);
  assert.ok(!("subagents" in jobRequest({ ...base, amount: "500" }, client, [], together)), "a hire of one part is one agent's");
  assert.match(checkJob(withParts({ ...base, amount: "1000" }, 101), { config: together, client, now: at }).parts ?? "", /A hire on this desk has at most 100 parts/);
  const council = { ...withParts({ ...base, amount: "500" }, 11), reviewer: "council" as const };
  assert.ok(!("subagents" in jobRequest(council, client, [], together)), "the council does not review these hires yet");
  assert.match(checkJob(council, { config: { ...(together as object), council: true } as never, client, now: at }).parts ?? "", /With Shipped's council as the reviewer, one agent works every part, and it works at most 10 parts/);
  const custom = { ...split, split: "custom" as const, parts: split.parts.map((p, i) => ({ ...p, amount: ["50", "30", "10"][i]! })) };
  assert.equal(checkJob(custom, { config, client, now: at }).parts, "The parts come to 90 USDG and the price is 100 USDG. Make them add up.");
  assert.equal(checkJob(withParts({ ...base, amount: "100" }, 11), { config, client, now: at }).parts, "One agent works at most 10 parts in a hire on this desk.");
  assert.deepEqual(jobRequest(split, client).parts, [{ amount: "33.333334" }, { amount: "33.333333" }, { amount: "33.333333" }]);
  assert.ok(!("parts" in jobRequest({ ...base, amount: "100" }, client)), "a hire of one part asks for no parts");
  assert.equal(bondLine("100", config), "The agent's bond on this hire is 10 USDG: 10% of the hire, up to 10 USDG. If your reviewer rejects the work, the bond comes to you.");
  assert.equal(bondLine("400", config), "The agent's bond on this hire is 10 USDG: 10% of the hire, up to 10 USDG. If your reviewer rejects the work, the bond comes to you.");
  // A desk without the settings: no minimum beyond the job range, and no parts.
  const plain = { ...(config as object), hire: undefined, bondCap: undefined } as never;
  assert.equal(checkJob({ ...base, amount: "5" }, { config: plain, client, now: at }).amount, undefined);
  assert.equal(checkJob(withParts({ ...base, amount: "10" }, 2), { config: plain, client, now: at }).parts, "This desk does not split a hire into parts.");
});

test("a zero-bond desk quotes a hire with gas alone and promises no future bond", async (t) => {
  const d = await deskWorld({ env: { SA_PRICE_JOB_MIN: "5", SA_PRICE_JOB_MAX: "500", SA_HIRE_MIN: "100", SA_WORKER_BOND_BPS: "0" } });
  t.after(() => d.stop());
  await d.addAgent("pool");
  await d.desk.refreshJobFunds();
  const capacity = capacitySchema.parse(await (await d.request("/v1/capacity?amount=100")).json());
  assert.equal(capacity.agents, 1);
  assert.equal(capacity.bond, "0");
  const q = await d.quote({ ...job({ parts: three }), deadline: Math.floor(Date.now() / 1000) + 86_400 });
  assert.equal((q.notices as string[])[0], "This hire carries no bond. If your reviewer rejects the work, your whole payment comes back to you.");
  assert.equal(bondLine("100", { workerBondBps: 0 }), "This hire carries no agent bond.");
});

test("capacity: a quote goes only to an agent that can take the hire now, says how many can, and is refused with nothing queued", async (t) => {
  const d = await deskWorld({ env: { ...HIRES, SA_BOND_DAY: "10" } });
  t.after(() => d.stop());
  const first = await d.addAgent("pool");
  const second = await d.addAgent("pool");
  const buyer = await d.client(200n * USDG);
  const request = { product: "job", client: buyer.address, reviewer: (await d.client()).address, amount: "100", title: "Weekly gas report", brief: "A weekly gas report for two chains, with the source of every figure.", deadline: Math.floor(Date.now() / 1000) + 3 * 86_400, parts: three };
  const capacity = async (amount: string) => capacitySchema.parse(await (await d.request(`/v1/capacity?amount=${amount}`)).json());
  const count = () => d.store.db.prepare("select count(*) as n from quotes").get();

  // Only the first holds the 10 USDG bond.
  await d.mint(d.store.agents.get(first)!.wallet as Address, 10n * USDG);
  await d.mint(d.store.agents.get(second)!.wallet as Address, 5n * USDG);
  await d.desk.refreshJobFunds();
  assert.deepEqual(await capacity("100"), { amount: "100000000", bond: "10000000", agents: 1, of: 2, min: "100000000", partsPerAgent: 10 });
  assert.deepEqual(await capacity("50"), { amount: "50000000", bond: "5000000", agents: 2, of: 2, min: "100000000", partsPerAgent: 10 }, "the bond on a smaller price fits both");
  assert.equal((await d.request("/v1/capacity?amount=ten")).status, 400);
  const q = await d.quote(request);
  assert.equal(q.typedData.message.agentId, first, "the hire goes to the agent that can take it");
  assert.deepEqual(q.notices, [
    "The agent's bond on this hire is 10 USDG: 10% of the hire, up to 10 USDG. If your reviewer rejects the work, your whole payment comes back to you, and the bond with it.",
    `1 of this desk's 2 agents can take a hire of 100 USDG now. One agent works every part, so a hire has at most 10 parts. This quote is for agent ${first}.`,
  ]);
  const named = await d.post("/v1/quotes", { ...request, agent: second });
  assert.ok([409, 503].includes(named.status), "a named agent that cannot take it is refused, not queued");

  // Neither can now: the quote is refused, and nothing is stored.
  await d.desk.refreshJobFunds();
  const before = count();
  const drained = d.store.agents.get(first)!.wallet as Address;
  // Spend the first agent's day of bonds, as a posted bond would.
  d.books(first).authorize(d.policy, drained, { kind: "bond", agentId: first, scope: "task:day", client: null, mark: null, product: null, skill: null, purpose: "Worker bond on the job", chainId: d.config.chainId, asset: USDG_TOKEN, amount: 10n * USDG, to: DEEDS });
  assert.equal((await capacity("100")).agents, 0);
  const refusal = await d.post("/v1/quotes", request);
  assert.equal(refusal.status, 503);
  const body = (await refusal.json()) as { error: string; detail: string };
  assert.equal(body.error, "agent_unavailable");
  assert.match(body.detail, /None of this desk's 2 agents can take it now, and nothing is queued for you\. Nothing was signed\./);
  assert.deepEqual(count(), before, "a refusal stores no quote");
});

test("hires in parts need room for two parts, and one agent works at most ten", () => {
  // A fixed job price of 100 with a 100 minimum leaves no second part: the desk does not start with it.
  assert.throws(() => loadConfig({ ...BASE, SA_PRICE_JOB_MIN: "100", SA_PRICE_JOB_MAX: "100", SA_HIRE_MIN: "100" }), /SA_HIRE_MIN takes hires in parts, and SA_PRICE_JOB_MAX of 100 USDG holds only 1 part at the 100 USDG SA_PRICE_JOB_MIN\. Set SA_PRICE_JOB_MIN to the least a part pays, and SA_PRICE_JOB_MAX to at least twice that and at least SA_HIRE_MIN\./);
  assert.deepEqual(loadConfig({ ...BASE, SA_PRICE_JOB_MIN: "5", SA_PRICE_JOB_MAX: "100", SA_HIRE_MIN: "100" }).hire, { min: 100n * USDG, partsPerAgent: 10, subagents: null }, "parts of 5 or more, hires of 100 or more");
  assert.throws(() => loadConfig({ ...BASE, ...HIRES, SA_HIRE_PARTS_PER_AGENT: "11" }), /SA_HIRE_PARTS_PER_AGENT is a whole number from 2 to 10\./);
  assert.throws(() => loadConfig({ ...BASE, ...HIRES, SA_HIRE_PARTS_PER_AGENT: "1" }), /SA_HIRE_PARTS_PER_AGENT is a whole number from 2 to 10\./);
  assert.equal(loadConfig({ ...BASE, ...HIRES, SA_PRICE_JOB_MAX: "100000" }).hire!.partsPerAgent, 10, "never more than ten, however many fit");
});

test("a job accepted before the bond cap was set still posts the bond its signed terms name", () => {
  const before = loadConfig({ ...BASE, SA_PRICE_JOB_MIN: "5", SA_PRICE_JOB_MAX: "1000" });
  const after = loadConfig({ ...BASE, ...HIRES });
  const signed = buildQuote(job({ amount: "200" }), ctxOf(before)).terms.review!.workerBond;
  assert.equal(signed, String(20n * USDG), "quoted at 10% with no cap");
  const policy = deskPolicy(after);
  const self = "0x4444444444444444444444444444444444444444" as Address;
  const bond = (amount: bigint) => ({ kind: "bond" as const, agentId: "22", scope: "task:day" as const, client: null, mark: null, product: null, skill: null, purpose: "Worker bond on the job", chainId: after.chainId, asset: USDG_TOKEN, amount, to: DEEDS });
  assert.doesNotThrow(() => checkBond(policy, bond(BigInt(signed)), self, { today: [] }), "the cap lowers new quotes' bonds, not the one this job signed");
  assert.throws(() => checkBond(policy, bond(100n * USDG + 1n), self), /over_bond_cap|over the/, "still at most the share of the largest job");
  assert.equal(bondDay(policy), 50n * USDG, "unset, a day of bonds is the USDG day cap or one capped bond, whichever is more");
  const tight = deskPolicy(loadConfig({ ...BASE, ...HIRES, SA_BOND_DAY: "10" }));
  assert.equal(bondDay(tight), 10n * USDG);
  assert.doesNotThrow(() => checkBond(tight, bond(BigInt(signed)), self, { today: [] }), "a day holds the one bond a job signed before the cap, over the day's figure");
  assert.throws(() => checkBond(tight, bond(BigInt(signed)), self, { today: [{ amount: 10n * USDG, freesAt: 1 }] }), /all the bonds it may lock in a day/, "and only that one: other bonds that day still count");
  assert.equal(bondDay(deskPolicy(loadConfig({ ...BASE, ...HIRES, SA_CAPS: JSON.stringify([{ chainId: after.chainId, asset: USDG_TOKEN, symbol: "USDG", decimals: 6, perPayment: "1000000", perJob: "2000000", perDay: "3000000" }]) }))), 10n * USDG, "one capped bond, not one uncapped");
});

test("a hire signed before the desk raised its minimum or set its bond cap resumes; an unsigned one is checked anew", async () => {
  const desk = fakeDesk({ env: { SA_PRICE_JOB_MIN: "5", SA_PRICE_JOB_MAX: "1000" } });
  const signer = recording(privateKeyToAccount(generatePrivateKey()));
  const shipped = createClient({ desk: "https://desk.test", chainId: 4663, wallet: signer.wallet, fetch: desk.fetch, jobs: fakeJobs().jobs, limit: "1000", maxWait: 5 });
  const request = hireOf(signer.address, { amount: "200" });
  const view = await shipped.quote(request);
  const document = await (await desk.fetch(view.termsURI)).text();
  const later = loadConfig({ ...BASE, ...HIRES, SA_HIRE_MIN: "300", SA_CHAIN_ID: "4663" });
  const facts = { chainId: 4663, registry: REGISTRY, publicUrl: "https://desk.test", usdg: USDG_TOKEN, config: publicView(later) as never };
  const check = (signed: boolean) => checkQuote(view as never, { request: request as never, document, signer: signer.address, facts, now: Math.floor(Date.now() / 1000), signed });
  assert.throws(() => check(false), (e: unknown) => e instanceof CheckFailed && e.check === "review", "a new quote is held to the cap");
  assert.doesNotThrow(() => check(true), "a signed one is held to the terms it signed");
});

test("a hire signed on a desk that takes no bond resumes", async () => {
  const desk = fakeDesk({ env: { SA_PRICE_JOB_MIN: "5", SA_PRICE_JOB_MAX: "1000", SA_WORKER_BOND_BPS: "0" } });
  const signer = recording(privateKeyToAccount(generatePrivateKey()));
  const shipped = createClient({ desk: "https://desk.test", chainId: 4663, wallet: signer.wallet, fetch: desk.fetch, jobs: fakeJobs().jobs, limit: "1000", maxWait: 5 });
  const request = hireOf(signer.address, { amount: "200" });
  const view = await shipped.quote(request);
  assert.equal(view.terms.review!.workerBond, "0");
  const document = await (await desk.fetch(view.termsURI)).text();
  const config = loadConfig({ ...BASE, SA_PRICE_JOB_MIN: "5", SA_PRICE_JOB_MAX: "1000", SA_WORKER_BOND_BPS: "0", SA_CHAIN_ID: "4663" });
  const facts = { chainId: 4663, registry: REGISTRY, publicUrl: "https://desk.test", usdg: USDG_TOKEN, config: publicView(config) as never };
  const check = (signed: boolean) => checkQuote(view as never, { request: request as never, document, signer: signer.address, facts, now: Math.floor(Date.now() / 1000), signed });
  assert.doesNotThrow(() => check(false));
  assert.doesNotThrow(() => check(true), "a zero bond is the published bond, signed or not");
});
