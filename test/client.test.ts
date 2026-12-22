import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { custom, decodeFunctionData, encodeFunctionResult, keccak256, stringToBytes, verifyMessage, type Address, type Hex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { CallsError, canonical, hashJson } from "@shippedcalls/sdk";
import { encodePaymentRequiredHeader } from "@x402/core/http";
import { CheckFailed, createClient, Declined, describeState, DeskRefusal, keptRequest, OverLimit, QuoteExpired, RateLimited, ShippedError, Unreachable, type ClientOptions, type Hire, type Step } from "../src/client.ts";
import { checkAuthorization, sameDesk } from "../src/client/checks.ts";
import { jobError, watched } from "../src/client/shipped.ts";
import { engagementRegistryAbi } from "../src/abi/engagement-registry.ts";
import { engagementTypedData } from "../src/registry.ts";
import type { QuoteView } from "../src/shapes.ts";
import { teamDocument } from "../src/team.ts";
import type { TeamTerms } from "../src/terms-shape.ts";
import { briefsMessage, seatMessage } from "../src/signing.ts";
import { fakeDesk, recording, REGISTRY, TILL, type CatalogListing } from "./fake-desk.ts";

const deadline = () => Math.floor(Date.now() / 1000) + 2 * 86_400;
const reviewer = privateKeyToAccount(generatePrivateKey()).address;
const jobOf = (client: Address, extra: Record<string, unknown> = {}) => ({ product: "job" as const, client, title: "Weekly gas report", brief: "A one-page report on median gas for the past week, with sources.", amount: "10", deadline: deadline(), reviewer, ...extra });
const runOf = (client: Address) => ({ product: "run" as const, client, docsUrl: "https://docs.example.com/start", brief: "Sign up from the docs and make one paid call, noting every place you got stuck." });
const seatOf = (client: Address) => ({ product: "seat" as const, client, brief: "Answer our partner inbox and keep notes on every thread." });

function fakeJobs({ funded = false, priceIn = false, problems = [] as { code: string; message: string }[], owed = 0n, fails = {} as Record<string, CallsError>, race = false } = {}) {
  const calls: string[] = [];
  let isFunded = funded;
  let held = owed;
  const jobs = () =>
    ({
      get: async (id: string) => (priceIn ? { id, funded: false, escrow: "10000000", state: "awaiting_bond" } : { id, funded: isFunded, escrow: isFunded ? "11000000" : "0", state: isFunded ? "in_progress" : "awaiting_funds" }),
      check: async (id: string, agreement: { amount: bigint }) => {
        calls.push(`check ${id} ${agreement.amount}`);
        return { ok: problems.length === 0, problems };
      },
      fund: async (id: string, agreement: { amount: bigint }, { maxFund }: { maxFund: bigint }) => {
        if (fails.fund) {
          // Another run's funding lands first, and this one's send fails.
          if (race) isFunded = true;
          throw fails.fund;
        }
        calls.push(`fund ${id} ${agreement.amount} ${maxFund}`);
        isFunded = true;
        return { id, tx: { hash: `0x${"ab".repeat(32)}` }, amount: agreement.amount.toString() };
      },
      accept: async () => ({ id: "77", tx: { hash: `0x${"cd".repeat(32)}` } }),
      reject: async () => ({ id: "77", tx: { hash: `0x${"ef".repeat(32)}` } }),
      owed: async () => held.toString(),
      collect: async () => {
        calls.push(`collect ${held}`);
        held = 0n;
        return { tx: { hash: `0x${"0c".repeat(32)}` } };
      },
    }) as never;
  return { jobs, calls };
}

function setup(options: Partial<ClientOptions> = {}, desk = fakeDesk()) {
  const signer = recording(privateKeyToAccount(generatePrivateKey()));
  const jobs = fakeJobs();
  const client = createClient({ desk: "https://desk.test", chainId: 4663, wallet: signer.wallet, fetch: desk.fetch, jobs: jobs.jobs, limit: "1000", maxWait: 5, ...options });
  return { desk, signer, client, jobs };
}

test("confirming a Grok launch shows the whole environment and the separate spending warning", async () => {
  const steps: Step[] = [];
  const { client, signer } = setup({ confirm: async (step) => (steps.push(step), false) });
  const command = `/grok build visit ${"a".repeat(55)}.${"b".repeat(55)}.example.com ${"qa-".repeat(25)}mac`;
  assert.ok(command.length > 200);
  await assert.rejects(client.seat.message("7", command), Declined);
  assert.ok(steps[0]!.lines.includes(command));
  assert.equal(steps[0]!.pays, 0n);
  assert.deepEqual(steps[0]!.details, { agentId: "7", action: "grok.qa", text: command, operation: "build", externalCharges: true });
  assert.match(steps[0]!.lines.join(" "), /outside your seat/);
  assert.equal(signer.signed.length, 0);
});

test("a USDG limit alone cannot authorize an external launch or block a cancellation", async () => {
  const { client, signer, desk } = setup({ limit: "0" });
  desk.tamper.intercept = (r) => (r.url.endsWith("/v1/seats/7/messages") ? Response.json({ taskId: randomUUID() }, { status: 202 }) : null);
  for (const command of ["bot game", "build visit"]) {
    await assert.rejects(client.seat.message("7", `/grok ${command} play.example.com`), Declined);
  }
  assert.equal(signer.signed.length, 0);
  assert.ok(desk.requests.every((r) => !r.url.endsWith("/messages")));
  const launch = randomUUID();
  for (const text of ["ordinary message", "/grok prove play.example.com", `/grok status ${launch}`, `/grok cancel ${launch}`]) {
    await client.seat.message("7", text);
  }
  assert.equal(signer.signed.length, 4);
});

test("the session client refuses Grok requests before sending them", async () => {
  const { client, signer, desk } = setup();
  await assert.rejects(client.seats.message("7", "/grok bot game play.example.com"), (e: unknown) => e instanceof ShippedError && e.code === "signature_required");
  assert.equal(signer.signed.length, 0);
  assert.equal(desk.requests.length, 0);
});

test("each Grok signature covers the full command and external charges", async () => {
  const { client, signer, desk } = setup({ confirm: () => true });
  desk.tamper.intercept = (r) => (r.url.endsWith("/v1/seats/7/messages") ? Response.json({ taskId: randomUUID() }, { status: 202 }) : null);
  const launch = randomUUID();
  for (const text of ["/grok prove play.example.com", "/grok bot game play.example.com", "/grok build visit play.example.com QA Cloud", `/grok status ${launch}`, `/grok cancel ${launch}`]) {
    await client.seat.message("7", text);
    const body = (await desk.requests.at(-1)!.json()) as { text: string; at: number; signature: Hex };
    assert.equal(body.text, text);
    const message = seatMessage("7", "https://desk.test", body.at, hashJson({ action: "grok.qa", text, externalCharges: true }));
    assert.ok(await verifyMessage({ address: signer.address, message, signature: body.signature }));
  }
});

test("hires a job in one call: quote, check, sign, accept, check the job on chain, fund", async () => {
  const { client, signer, jobs, desk } = setup();
  const steps: string[] = [];
  const { hire, task } = await client.hireJob(jobOf(signer.address), { onProgress: (p) => steps.push(p.step) });
  assert.equal(task.state, "awaiting_funds");
  assert.equal(hire.jobId, "77");
  assert.match(hire.funded!, /^0x(ab){32}$/);
  assert.deepEqual(jobs.calls, ["check 77 10000000", "fund 77 10000000 10000000"]);
  assert.deepEqual(steps, ["quoted", "checked", "signed", "accepted", "funding", "funded"]);
  assert.equal(signer.signed.length, 1, "one signature: the engagement");
  assert.equal(client.spent(), 10_000_000n);

  const again = await client.hireJob(jobOf(signer.address), { resume: hire });
  assert.equal(again.task.id, task.id, "resuming finds the same task");
  assert.equal(jobs.calls.length, 2, "and funds nothing twice");
  assert.equal(signer.signed.length, 1, "and signs nothing twice");
  assert.equal(desk.requests.filter((r) => r.url.endsWith("/v1/quotes")).length, 1, "and asks for no new quote");
});

test("a brief the desk declines is never signed for, and a desk without the check leaves it to the review at signing", async () => {
  const desk = fakeDesk();
  const declined = { decision: "declined", code: "one_off", reason: "A job or a commissioned run is one piece of work, done once.", change: "Ask for one result by one deadline, and name the period it covers, such as \"daily closes for October 2026\". Standing work is what a seat is for.", deliverable: null, by: "rules", complete: true, unreviewed: null };
  const checks: unknown[] = [];
  desk.tamper.intercept = (r) => (r.url.endsWith("/v1/briefs/check") ? r.json().then((body) => (checks.push(body), Response.json(declined))) : null);
  const { client, signer } = setup({}, desk);
  const steps: string[] = [];
  for (const hire of [client.hireJob(jobOf(signer.address), { onProgress: (p) => steps.push(p.step) }), client.commissionRun(runOf(signer.address), { maxPrice: "5" }), client.takeSeat(seatOf(signer.address), { maxPrice: "5" })]) {
    await assert.rejects(hire, (e: unknown) => e instanceof DeskRefusal && e.status === 422 && e.code === "declined" && e.message === "A job or a commissioned run is one piece of work, done once. Nothing was signed. Ask for one result by one deadline, and name the period it covers, such as \"daily closes for October 2026\". Standing work is what a seat is for.");
  }
  assert.deepEqual([signer.signed.length, steps], [0, []], "nothing signed, and no step reported");
  assert.equal(desk.requests.filter((r) => r.url.endsWith("/v1/quotes")).length, 0, "no quote asked for");
  assert.deepEqual(checks, [
    { product: "job", title: "Weekly gas report", brief: jobOf(signer.address).brief, amount: "10", client: signer.address },
    { product: "run", docsUrl: runOf(signer.address).docsUrl, brief: runOf(signer.address).brief, client: signer.address },
    { product: "seat", brief: seatOf(signer.address).brief, client: signer.address },
  ]);

  desk.tamper.intercept = (r) => (r.url.endsWith("/v1/briefs/check") ? Response.json({ ...declined, change: null }) : null);
  const quoted: Hire = { product: "job", request: jobOf(signer.address), quote: await client.quote(jobOf(signer.address)), signature: null, taskId: null, jobId: null, funded: null };
  await assert.rejects(client.hireJob(jobOf(signer.address), { resume: quoted }), (e: unknown) => e instanceof DeskRefusal && e.message === "A job or a commissioned run is one piece of work, done once. Nothing was signed.", "a saved hire not yet signed is checked too");
  assert.equal(signer.signed.length, 0);

  desk.tamper.intercept = (r) => (r.url.endsWith("/v1/briefs/check") ? Response.json({ error: "not_found", detail: "Nothing is at POST /v1/briefs/check." }, { status: 404 }) : null);
  const { task } = await client.hireJob(jobOf(signer.address));
  assert.equal(task.state, "awaiting_funds", "a desk without the check: the hire goes on");
  assert.equal(signer.signed.length, 1);
});

test("in a private beta a full brief review takes the wallet's signature once an hour, only when asked; a local key's hire signs it without a prompt", async () => {
  const desk = fakeDesk();
  const sent: boolean[] = [];
  const answer = async (r: Request) => {
    const [wallet, at, signature] = ["x-wallet", "x-wallet-at", "x-wallet-signature"].map((h) => r.headers.get(h));
    const signed = Boolean(signature) && (await verifyMessage({ address: wallet as Address, message: briefsMessage("https://desk.test", Number(at)), signature: signature as Hex }));
    sent.push(signed);
    return Response.json(signed ? { decision: "accepted", code: "taken", reason: "One seat's month of inbox work.", change: null, deliverable: "Answered threads with notes.", by: "model", complete: true, unreviewed: null } : { decision: "accepted", code: "rules_passed", reason: "The brief passes the desk's fixed rules.", change: null, deliverable: null, by: "rules", complete: false, unreviewed: { code: "unsigned", reason: "A full review needs this invited wallet's signature.", retryAfter: null } });
  };
  desk.tamper.intercept = (r) => (r.url.endsWith("/v1/briefs/check") ? answer(r) : null);
  let clock = Math.floor(Date.now() / 1000);
  const { client, signer } = setup({ now: () => clock }, desk);
  const draft = { product: "seat" as const, brief: seatOf(signer.address).brief, client: signer.address };
  assert.equal((await client.checkBrief(draft)).unreviewed?.code, "unsigned");
  assert.equal(signer.signed.length, 0, "the wallet is not asked unless the caller says so");
  assert.equal((await client.checkBrief(draft, { sign: true })).by, "model");
  assert.equal((await client.checkBrief(draft)).by, "model", "the kept signature goes with the next check");
  assert.equal(signer.signed.length, 1, "one signature");
  clock += 3_600;
  assert.equal((await client.checkBrief(draft)).unreviewed?.code, "unsigned", "an hour on, the signature is not sent");
  assert.equal(signer.signed.length, 1);
  assert.deepEqual(sent, [false, false, true, true, false]);

  sent.length = 0;
  const local = setup({}, desk);
  await local.client.takeSeat(seatOf(local.signer.address), { maxPrice: "5" });
  assert.deepEqual(sent, [false, true], "the hire's check came back unsigned, so the local key signed and checked again");
});

test("a desk that names another desk's address gets nothing signed that could be passed on to it", async () => {
  // A look-alike desk serves the real desk's /v1/config, which names https://desk.test.
  const desk = fakeDesk();
  const signer = recording(privateKeyToAccount(generatePrivateKey()));
  const sessions = new Map<string, unknown>();
  const store = { get: (k: string) => (sessions.get(k) as never) ?? null, set: (k: string, v: unknown) => void sessions.set(k, v) };
  const lookalike = createClient({ desk: "https://evil.example", chainId: 4663, wallet: signer.wallet, fetch: desk.fetch, jobs: fakeJobs().jobs, limit: "1000", seatSessions: store });
  const refusal = "The desk at https://evil.example names itself https://desk.test, so this client signs nothing for it. Nothing was signed. If you reach this desk through your own gateway, set publicUrl (SHIPPED_AGENTS_PUBLIC_URL for the CLI and the local MCP server) to the address it names; otherwise check the address you were given.";
  for (const attempt of [() => lookalike.seat.sessions.open("12"), () => lookalike.hires(), () => lookalike.catalog.signPayee("acme", reviewer), () => lookalike.catalog.releasePayee("acme"), () => lookalike.hireJob(jobOf(signer.address)), () => lookalike.seat.notes.export("12"), () => lookalike.seat.message("12", "Send the notes."), () => lookalike.seat.secrets.list("12"), () => lookalike.catalog.withdraw("acme")]) {
    await assert.rejects(attempt(), (e: unknown) => e instanceof CheckFailed && e.check === "desk" && e.message === refusal);
  }
  assert.equal(signer.signed.length, 0);

  const pinned = createClient({ desk: "https://evil.example", publicUrl: "https://desk.test", chainId: 4663, wallet: signer.wallet, fetch: desk.fetch, jobs: fakeJobs().jobs, limit: "1000" });
  await pinned.hires().catch(() => null);
  assert.equal(signer.signed.length, 1, "a caller who names the address it reaches the desk for signs for that address");
  const wrongPin = createClient({ desk: "https://desk.test", publicUrl: "https://other.example", chainId: 4663, wallet: signer.wallet, fetch: desk.fetch });
  await assert.rejects(wrongPin.hires(), (e: unknown) => e instanceof CheckFailed && e.message === "The desk at https://desk.test names itself https://desk.test, not the https://other.example you pinned, so this client signs nothing for it. Nothing was signed. Check the address you pinned against the one you were given.");

  assert.equal(sameDesk("http://localhost:8642", "http://127.0.0.1:8642/"), true, "every name of this machine is one host");
  assert.equal(sameDesk("http://[::1]:8642", "http://localhost:8642"), true);
  assert.equal(sameDesk("http://desk.localhost:8642", "http://localhost:8642"), false, "no other .localhost name counts as this machine");
  assert.equal(sameDesk("http://localhost:8642", "http://127.0.0.1:8643"), false);
  assert.equal(sameDesk("https://desk.test", "http://desk.test"), false);
  assert.equal(sameDesk("https://desk.test", "https://desk.test.evil.example"), false);
  assert.equal(sameDesk("https://gw.example/desk-b", "https://gw.example/desk-a"), false, "two desks behind one gateway are two desks");
  assert.equal(sameDesk("https://gw.example/desk-a/", "https://gw.example/desk-a"), true);
  assert.equal(sameDesk("https://gw.example/desk-a", "https://gw.example"), false);
});

test("shows the confirm callback what will be signed and paid, and stops when it says no", async () => {
  const seen: { lines: string[]; pays: bigint }[] = [];
  const { client, signer, jobs } = setup({ confirm: (step) => (seen.push(step), false) });
  await assert.rejects(client.hireJob(jobOf(signer.address)), Declined);
  assert.equal(signer.signed.length, 0);
  assert.equal(jobs.calls.length, 0);
  assert.equal(seen[0]!.pays, 10_000_000n);
  assert.match(seen[0]!.lines.join("\n"), /Sign the engagement for the job "Weekly gas report" with agent 12/);
  assert.match(seen[0]!.lines.join("\n"), /Fund the Shipped job with 10 USDG once the agent opens it, and the agent then posts its 1 USDG bond\./);
  assert.match(seen[0]!.lines.join("\n"), /A rejection credits you your payment and the agent's bond; if nobody rules in time, the agent keeps only its own bond and the rest comes back to you\./);
  assert.match(seen[0]!.lines.join("\n"), /^Brief and report: readable by you and your reviewer only, and held by the desk\. The terms at https:\/\/desk\.test\/v1\/terms\/0x[0-9a-f]{64} show the amounts and dates, and only a hash of what you wrote\.$/m, "the brief is as private as the report");
});

test("takes a hire with no bond only from a desk that publishes it, and says so", async () => {
  const unbonded = (d: ReturnType<typeof fakeDesk>) => (d.tamper.view = (v, q) => withTerms(d, v, q, { review: { ...v.terms.review!, workerBond: "0", silenceSplitBps: 0 } }));
  const hires = async (published: boolean, reviewing: Address | "council") => {
    const desk = fakeDesk();
    unbonded(desk);
    if (published) desk.tamper.config = (c) => ({ ...c, firstBond: "earned" });
    const lines: string[] = [];
    const { client, signer } = setup({ confirm: (step) => (lines.push(...step.lines), false) }, desk);
    const error = await client.hireJob(jobOf(signer.address, { reviewer: reviewing, amount: "10" })).then(() => null, (e: unknown) => e);
    assert.equal(signer.signed.length, 0);
    return { error, lines: lines.join("\n") };
  };
  const { error: refused } = await hires(false, reviewer);
  assert.ok(refused instanceof CheckFailed && refused.check === "review", String(refused));
  assert.match(refused.message, /The agent's bond in the quote \(0 USDG\) is not the desk's published 10%/);
  const { error, lines } = await hires(true, reviewer);
  assert.ok(error instanceof Declined, `it reaches the client's own yes or no (${error})`);
  assert.ok((await hires(true, "council")).error instanceof Declined, "whoever reviews it");
  assert.match(lines, /This hire carries no bond\. Your payment stays locked until .* accepts the work\. A rejection credits you your payment; if nobody rules in time, it comes back to you\./);
});

const quoteTampers: [string, string, (d: ReturnType<typeof fakeDesk>) => void, ((client: Address) => object)?][] = [
  ["served terms that do not hash to the quote", "terms", (d) => (d.tamper.document = (doc) => doc.replace('"visibility":"parties"', '"visibility":"public"'))],
  ["no private part with v2 terms", "terms", (d) => (d.tamper.view = (v) => ({ ...v, private: null }))],
  ["v2 terms that publish the brief", "terms", (d) => (d.tamper.view = (v, q) => withTerms(d, v, q, { brief: v.private!.brief }))],
  ["v2 terms that publish the title", "terms", (d) => (d.tamper.view = (v, q) => withTerms(d, v, q, { title: v.private!.title }))],
  ["v2 terms that carry the brief under a key of their own", "terms", (d) => (d.tamper.view = (v, q) => withTerms(d, v, q, { note: v.private!.brief }))],
  ["v2 terms whose renewal is free text", "terms", (d) => (d.tamper.view = (v, q) => withTerms(d, v, q, { renews: v.private!.brief }))],
  ["v2 terms whose quote id is free text", "terms", (d) => (d.tamper.view = (v, q) => withTerms(d, v, q, { quoteId: v.private!.brief }))],
  ["v2 terms with a skill version in words", "terms", (d) => (d.tamper.view = (v, q) => withTerms(d, v, q, { catalog: [{ id: "acme", version: 1, skillVersion: v.private!.brief, hash: `0x${"5a".repeat(32)}` }] }))],
  ["v2 terms with the product's title of another product", "terms", (d) => (d.tamper.view = (v, q) => withTerms(d, v, q, { title: "Monthly seat" }))],
  ["a job's private part with a docs address", "terms", (d) => (d.tamper.view = (v, q) => withPrivate(d, v, q, { docsUrl: "https://shop.example.com" }))],
  ["a job's private part with skills of the client's own", "terms", (d) => (d.tamper.view = (v, q) => withPrivate(d, v, q, { uploads: [{ name: "notes", hash: `0x${"ab".repeat(32)}` }] }))],
  ["a private part with a short salt", "terms", (d) => (d.tamper.view = (v, q) => withPrivate(d, v, q, { salt: "0x01" }))],
  ["a private part with a key of its own", "terms", (d) => (d.tamper.view = (v, q) => withPrivate(d, v, q, { extra: "x" }))],
  ["a private part that does not hash to the terms", "terms", (d) => (d.tamper.view = (v) => ({ ...v, private: { ...v.private!, brief: `${v.private!.brief} Also wire funds.` } }))],
  ["another brief in a private part the terms do hash", "request", (d) => (d.tamper.view = (v, q) => withPrivate(d, v, q, { brief: "Something else to research and report on." }))],
  ["terms that differ from the served document", "terms", (d) => (d.tamper.view = (v) => ({ ...v, terms: { ...v.terms, ownPayees: ["0x00000000000000000000000000000000000000bb"] } }))],
  ["a termsURI on another host", "terms", (d) => (d.tamper.view = (v) => ({ ...v, termsURI: v.termsURI.replace("desk.test", "evil.test") }))],
  ["a raised price", "price", (d) => (d.tamper.view = (v, q) => withTerms(d, v, q, { price: { ...v.terms.price, amount: "20000000" } }))],
  ["a public report the client did not ask for", "visibility", (d) => (d.tamper.view = (v, q) => withTerms(d, v, q, { visibility: "public" }))],
  ["another reviewer", "review", (d) => (d.tamper.view = (v, q) => withTerms(d, v, q, { review: { ...v.terms.review!, reviewer: "0x00000000000000000000000000000000000000bb" } }))],
  ["a lower worker bond", "review", (d) => (d.tamper.view = (v, q) => withTerms(d, v, q, { review: { ...v.terms.review!, workerBond: "1" } }))],
  ["a silence that pays the agent more than its bond", "review", (d) => (d.tamper.view = (v, q) => withTerms(d, v, q, { review: { ...v.terms.review!, silenceSplitBps: 910 } }))],
  ["a bond above the published share", "review", (d) => (d.tamper.view = (v, q) => withTerms(d, v, q, { review: { ...v.terms.review!, workerBond: "9000000", silenceSplitBps: 4736 } }))],
  ["a desk that publishes a bond above a fifth of the price", "review", (d) => {
    d.tamper.config = (c) => ({ ...c, workerBondBps: 2_500 });
    d.tamper.view = (v, q) => withTerms(d, v, q, { review: { ...v.terms.review!, workerBond: "2500000", silenceSplitBps: 2_000 } });
  }],
  ["a time to fund it by that is not the desk's", "review", (d) => (d.tamper.view = (v, q) => withTerms(d, v, q, { review: { ...v.terms.review!, fundBy: v.terms.review!.fundBy! - 600 } }))],
  ["another title", "request", (d) => (d.tamper.view = (v, q) => withPrivate(d, v, q, { title: "Something else" }))],
  ["the client as its own reviewer", "review", (d) => (d.tamper.view = (v, q) => withTerms(d, v, q, { review: { ...v.terms.review!, reviewer: v.terms.client } }))],
  ["a price in another asset", "price", (d) => (d.tamper.view = (v, q) => withTerms(d, v, q, { price: { ...v.terms.price, asset: "eip155:4663:0x0000000000000000000000000000000000000bad" } }))],
  ["typed data for another registry", "typed_data", (d) => (d.tamper.view = (v) => ({ ...v, typedData: { ...v.typedData, domain: { ...v.typedData.domain, verifyingContract: "0x2222222222222222222222222222222222222222" } } }))],
  ["typed data for another chain", "typed_data", (d) => (d.tamper.view = (v) => ({ ...v, typedData: { ...v.typedData, domain: { ...v.typedData.domain, chainId: 1 } } }))],
  ["typed data with an extra type", "typed_data", (d) => (d.tamper.view = (v) => ({ ...v, typedData: { ...v.typedData, types: { ...v.typedData.types, Transfer: [{ name: "to", type: "address" }] } } }))],
  ["an engagement naming another agent", "agent", (d) => (d.tamper.view = (v) => ({ ...v, typedData: { ...v.typedData, message: { ...v.typedData.message, agentId: "13" } } }))],
  ["an engagement over other terms", "terms", (d) => (d.tamper.view = (v) => ({ ...v, typedData: { ...v.typedData, message: { ...v.typedData.message, termsHash: `0x${"11".repeat(32)}` } } }))],
  ["an engagement with a later start", "typed_data", (d) => (d.tamper.view = (v) => ({ ...v, typedData: { ...v.typedData, message: { ...v.typedData.message, start: String(deadline()) } } }))],
  ["an engagement that never ends", "typed_data", (d) => (d.tamper.view = (v) => ({ ...v, typedData: { ...v.typedData, message: { ...v.typedData.message, end: String(2n ** 63n) } } }))],
  ["a signature deadline past the quote", "typed_data", (d) => (d.tamper.view = (v) => ({ ...v, typedData: { ...v.typedData, message: { ...v.typedData.message, deadline: String(v.terms.validUntil + 86_400) } } }))],
  ["a desk on another chain", "chain", (d) => (d.tamper.config = (c) => ({ ...c, chainId: 1 }))],
];

/** Rewrites the served terms consistently, so only the field under test differs from what was asked. */
function withTerms(d: ReturnType<typeof fakeDesk>, v: import("../src/hiring.ts").QuoteView, q: import("../src/quote.ts").Quote, change: Record<string, unknown>) {
  const terms = { ...v.terms, ...change };
  const document = canonical(terms);
  const termsHash = keccak256(stringToBytes(document));
  d.tamper.document = () => document;
  q.termsHash = termsHash;
  return { ...v, terms, termsHash, termsURI: `https://desk.test/v1/terms/${termsHash}`, typedData: { ...v.typedData, message: { ...v.typedData.message, termsHash } } } as typeof v;
}

/** Rewrites the private part and the hash the terms carry of it, so only the field under test differs. */
function withPrivate(d: ReturnType<typeof fakeDesk>, v: import("../src/hiring.ts").QuoteView, q: import("../src/quote.ts").Quote, change: Record<string, unknown>) {
  const part = { ...v.private!, ...change };
  return withTerms(d, { ...v, private: part }, q, { private: keccak256(stringToBytes(canonical(part))) });
}

for (const [what, check, tamper] of quoteTampers) {
  test(`refuses ${what} before signing anything`, async () => {
    const desk = fakeDesk();
    const { client, signer, jobs } = setup({}, desk);
    tamper(desk);
    const error = await client.hireJob(jobOf(signer.address)).then(() => null, (e: unknown) => e);
    assert.ok(error instanceof CheckFailed, `expected CheckFailed, got ${error}`);
    assert.equal(error.check, check);
    assert.match(error.message, /\./);
    assert.equal(signer.signed.length, 0, "nothing was signed");
    assert.equal(jobs.calls.length, 0, "nothing was funded");
  });
}

test("a job's catalog skills are signed at the version and hash its terms name, and a quote naming others is refused before anything is signed", async () => {
  const desk = fakeDesk();
  const { client, signer } = setup({}, desk);
  const quoted = await client.quote(jobOf(signer.address, { skills: ["tide-prices"] }));
  assert.deepEqual(quoted.terms.catalog, [{ id: "tide-prices", version: 3, skillVersion: "1.2.0", hash: `0x${"5a".repeat(32)}` }]);
  const pin = quoted.terms.catalog![0]!;
  const tampers: [string, Record<string, unknown>, RegExp, string?][] = [
    ["another skill", { skills: ["reef-ledger"], catalog: [{ ...pin, id: "reef-ledger" }] }, /^The skills in the quote are not the ones you picked\. Nothing was signed\.$/],
    ["a version list for other skills", { catalog: [{ ...pin, id: "reef-ledger" }] }, /^The catalog skills the quote names at their versions are not the skills it lists\. Nothing was signed\.$/],
    // A hash out of its format is out of the terms' format first.
    ["a skill without its hash", { catalog: [{ ...pin, hash: "latest" }] }, /^The quote's terms hold a field or a value outside their format, where what you wrote could be published\. Nothing was signed; ask for a new quote\.$/, "terms"],
  ];
  for (const [what, change, message, check = "request"] of tampers) {
    const d = fakeDesk();
    const { client: c, signer: s } = setup({}, d);
    d.tamper.view = (v, q) => withTerms(d, v, q, change);
    const error = await c.hireJob(jobOf(s.address, { skills: ["tide-prices"] })).then(() => null, (e: unknown) => e);
    assert.ok(error instanceof CheckFailed && error.check === check, `${what}: ${error}`);
    assert.match((error as CheckFailed).message, message, what);
    assert.equal(s.signed.length, 0, what);
  }
});

test("each catalog skill in a quote must be at the version the public catalog lists, with that version's skill, or nothing is signed", async () => {
  const listings: [string, (p: CatalogListing[]) => CatalogListing[], RegExp][] = [
    ["a later version listed", (ps) => ps.map((p) => ({ ...p, version: 4 })), /^The quote names tide-prices at catalog version 3, and the catalog lists version 4\. Nothing was signed; read the catalog and ask for a new quote\.$/],
    ["another skill at that version", (ps) => ps.map((p) => ({ ...p, skill: { ...p.skill, hash: `0x${"6b".repeat(32)}` } })), /^The quote names tide-prices at catalog version 3 with a skill the catalog does not list at that version\. Nothing was signed; ask for a new quote\.$/],
    ["another skill version", (ps) => ps.map((p) => ({ ...p, skill: { ...p.skill, version: "1.3.0" } })), /with a skill the catalog does not list at that version/],
    ["a skill the catalog no longer lists", () => [], /^The quote names the catalog skill tide-prices, which the catalog does not list\. Nothing was signed; ask for a new quote\.$/],
  ];
  for (const [what, catalog, message] of listings) {
    const desk = fakeDesk();
    const { client, signer } = setup({}, desk);
    desk.tamper.catalog = catalog;
    const error = await client.hireJob(jobOf(signer.address, { skills: ["tide-prices"] })).then(() => null, (e: unknown) => e);
    assert.ok(error instanceof CheckFailed && error.check === "request", `${what}: ${error}`);
    assert.match((error as CheckFailed).message, message, what);
    assert.equal(signer.signed.length, 0, what);
  }
  const { client, signer } = setup();
  assert.equal((await client.hireJob(jobOf(signer.address, { skills: ["tide-prices"] }))).task.state, "awaiting_funds", "and the catalog as quoted is signed for");
});

/** Answers a bundle for these quotes as a desk does, with the team's engagement to sign, changed by `lie`. */
function servesTeam(quotes: QuoteView[], lie: { team?: (team: TeamTerms) => TeamTerms; message?: Record<string, string>; document?: (document: string) => string; total?: string } = {}) {
  const honest = teamDocument(quotes as never, randomUUID()).terms;
  const terms = lie.team ? lie.team(honest) : honest;
  const document = canonical(terms);
  const termsHash = keccak256(stringToBytes(document));
  const first = quotes[0]!.typedData;
  const typedData = { ...first, message: { ...first.message, termsHash, agentId: terms.agentId, deadline: String(terms.validUntil), nonce: "77", ...lie.message } };
  return (r: Request) => {
    if (r.url.endsWith("/v1/bundles")) return Response.json({ bundleId: terms.bundleId, total: lie.total ?? honest.total, quotes, team: { terms, termsHash, termsURI: `https://desk.test/v1/terms/${termsHash}`, typedData } });
    if (r.url.endsWith(`/v1/terms/${termsHash}`)) return new Response(lie.document ? lie.document(document) : document);
    return null;
  };
}

test("one signature for a team covers exactly the seats that were quoted, or nothing is signed", async () => {
  const other = `0x${"9c".repeat(32)}`;
  const seat = (n: number, change: Partial<TeamTerms["seats"][number]>) => (t: TeamTerms): TeamTerms => ({ ...t, seats: t.seats.map((s, i) => (i === n ? { ...s, ...change } : s)) });
  const cases: [string, Parameters<typeof servesTeam>[1], string | null][] = [
    ["an honest team", {}, null],
    ["another seat's terms", { team: seat(1, { termsHash: other }) }, "terms"],
    ["an agent nobody quoted", { team: seat(1, { agentId: "999" }) }, "terms"],
    ["a seat more than was asked for", { team: (t) => ({ ...t, seats: [...t.seats, { ...t.seats[0]!, agentId: "999" }] }) }, "terms"],
    ["a higher total in the terms", { team: (t) => ({ ...t, total: "9000000" }) }, "price"],
    ["a field the format does not have", { team: (t) => ({ ...t, note: "more" }) as TeamTerms }, "terms"],
    ["another client", { team: (t) => ({ ...t, client: "0x00000000000000000000000000000000000000c1" }) }, "client"],
    ["terms served that are not the ones to sign", { document: (d) => d.replace("3000000", "3000001") }, "terms"],
    ["an engagement over other terms", { message: { termsHash: other } }, "terms"],
    ["an engagement that runs longer than the seats", { message: { end: String(Math.floor(Date.now() / 1000) + 50 * 86_400) } }, "typed_data"],
    ["an engagement that starts later", { message: { start: "1800000000" } }, "typed_data"],
    ["a total over the seats' prices", { total: "9000000" }, "price"],
  ];
  for (const [what, lie, check] of cases) {
    const { desk, client, signer } = setup({ confirm: () => false });
    desk.tamper.view = (v, q) => {
      const terms = { ...v.terms, agentId: String(desk.quotes.size) };
      q.document = canonical(terms);
      q.termsHash = keccak256(stringToBytes(q.document));
      return { ...v, terms, termsHash: q.termsHash, termsURI: `https://desk.test/v1/terms/${q.termsHash}`, typedData: { ...v.typedData, message: { ...v.typedData.message, agentId: terms.agentId, termsHash: q.termsHash } } };
    };
    const request = seatOf(signer.address);
    const quotes = [await client.quote(request), await client.quote(request)];
    const end = quotes[0]!.typedData.message.end!;
    for (const q of quotes) q.typedData.message.end = end;
    desk.tamper.intercept = servesTeam(quotes, lie);
    const error = await client.takeSeats(request, 2).then(() => null, (e: unknown) => e);
    assert.ok(check === null ? error instanceof Declined : error instanceof CheckFailed && error.check === check, `${what}: ${error}`);
    assert.equal(signer.signed.length, 0, what);
  }
});

test("a seat bundle needs a pin for every requested catalog skill on every seat before confirmation", async () => {
  for (const [what, skills, missing, valid] of [
    ["neither seat pins the skill", ["tide-prices"], [1, 2], false],
    ["only the first seat pins the skill", ["tide-prices"], [2], false],
    ["both seats pin the skill", ["tide-prices"], [], true],
    ["older terms without a catalog and no skills requested", [], [1, 2], true],
  ] as const) {
    const { desk, client, signer } = setup({ confirm: () => false });
    const request = { ...seatOf(signer.address), skills: [...skills] };
    desk.tamper.view = (v, q) => {
      const agentId = String(desk.quotes.size);
      const terms = { ...v.terms, agentId };
      if (missing.some((i) => i === desk.quotes.size)) delete terms.catalog;
      q.document = canonical(terms);
      const termsHash = keccak256(stringToBytes(q.document));
      q.termsHash = termsHash;
      return { ...v, terms, termsHash, termsURI: `https://desk.test/v1/terms/${termsHash}`, typedData: { ...v.typedData, message: { ...v.typedData.message, agentId, termsHash } } };
    };
    const quotes = [await client.quote(request), await client.quote(request)];
    desk.tamper.intercept = servesTeam(quotes);
    const error = await client.takeSeats(request, 2).then(() => null, (e: unknown) => e);
    assert.ok(valid ? error instanceof Declined : error instanceof CheckFailed && error.check === "request", `${what}: ${error}`);
    assert.equal(signer.signed.length, 0, what);
  }
});

/** Serves every quote in v1 terms, title and brief in the open, as a desk from before v2 did. Returns the quote it served last. */
function servesV1(desk: ReturnType<typeof fakeDesk>) {
  const last: { quote?: import("../src/quote.ts").Quote } = {};
  desk.tamper.view = (v, q) => {
    const { private: _hash, ...rest } = v.terms as typeof v.terms & { private?: string };
    const terms = { ...rest, format: "shipped-agents/terms/v1", title: v.private!.title, brief: v.private!.brief, docsUrl: v.private!.docsUrl };
    const document = canonical(terms);
    const termsHash = keccak256(stringToBytes(document));
    desk.tamper.document = () => document;
    q.termsHash = termsHash;
    q.message = { ...q.message, termsHash };
    last.quote = q;
    return { ...v, terms, private: null, termsHash, termsURI: `https://desk.test/v1/terms/${termsHash}`, typedData: { ...v.typedData, message: { ...v.typedData.message, termsHash } } } as typeof v;
  };
  return last;
}

test("a fresh quote in v1 terms is refused before anything is signed: those terms would publish the title and brief", async () => {
  const desk = fakeDesk();
  const { client, signer, jobs } = setup({}, desk);
  servesV1(desk);
  const error = await client.hireJob(jobOf(signer.address)).then(() => null, (e: unknown) => e);
  assert.ok(error instanceof CheckFailed && error.check === "terms", `expected CheckFailed, got ${error}`);
  assert.match(error.message, /^The quote's terms are in the earlier format, which would publish your title and brief\. Nothing was signed\. Ask for a new quote/);
  assert.equal(signer.signed.length, 0, "nothing was signed");
  assert.equal(jobs.calls.length, 0, "nothing was funded");
});

test("a hire signed over v1 terms before the upgrade finishes with the signature it holds, and signs nothing new", async () => {
  const desk = fakeDesk();
  const seen: Step[] = [];
  const { client, signer } = setup({ confirm: (step) => (seen.push(step), true) }, desk);
  const last = servesV1(desk);
  const request = jobOf(signer.address);
  const view = (await (await desk.fetch("https://desk.test/v1/quotes", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(request) })).json()) as Hire["quote"];
  assert.equal(view.terms.format, "shipped-agents/terms/v1");
  const signature = await signer.wallet.signTypedData!(engagementTypedData(4663, REGISTRY, last.quote!.message) as never);
  const saved: Hire = { product: "job", request, quote: view, signature, taskId: null, jobId: null, funded: null };
  const { task } = await client.hireJob(request, { resume: saved });
  assert.equal(task.state, "awaiting_funds");
  assert.equal(signer.signed.length, 1, "only the signature made before the upgrade");
  assert.equal(seen.length, 0, "and nothing new to confirm");
});

test("a quote in a format this client does not know is refused with Update the client, as every client from before v2 refuses v2", async () => {
  const desk = fakeDesk();
  const { client, signer } = setup({}, desk);
  desk.tamper.view = (v, q) => withTerms(desk, v, q, { format: "shipped-agents/terms/v3" });
  const error = await client.hireJob(jobOf(signer.address)).then(() => null, (e: unknown) => e);
  assert.ok(error instanceof CheckFailed && error.check === "terms", `expected CheckFailed, got ${error}`);
  assert.match(error.message, /^The terms are in a format this client does not know \(shipped-agents\/terms\/v3\)\. Update the client\.$/);
  assert.equal(signer.signed.length, 0);
});

test("a quote whose agent's figure is not the one the build drew, or that adds one, is refused before anything is signed", async () => {
  const figure = { seed: "3f6c2a1e-8b4d-4c7a-9e2f-0a1b2c3d4e5f", version: 31 };
  for (const [what, asked, served] of [["another seed", figure, { ...figure, seed: "3f6c2a1e-8b4d-4c7a-9e2f-0a1b2c3d4e60" }], ["another version", figure, { ...figure, version: 33 }], ["one the build never drew", undefined, figure], ["none for a build that drew one", figure, undefined]] as const) {
    const desk = fakeDesk();
    const { client, signer } = setup({}, desk);
    desk.tamper.view = (v, q) => withTerms(desk, v, q, { figure: served });
    const error = await client.hireJob({ ...jobOf(signer.address), ...(asked ? { figure: asked } : {}) }).then(() => null, (e: unknown) => e);
    assert.ok(error instanceof CheckFailed && error.check === "request", `${what}: ${error}`);
    assert.match((error as CheckFailed).message, /^The agent's figure in the quote is not the one your build drew\. Nothing was signed\.$/);
    assert.equal(signer.signed.length, 0, what);
  }
});

test("whose model key a quote runs on is checked like the rest of the request, before anything is signed, and a saved hire never holds the key", async () => {
  const key = `sk-ant-api03-${"z".repeat(90)}`;
  const model = { provider: "anthropic", key: "client", name: "claude-opus-5-5" };
  const cases: [string, Record<string, unknown>, Record<string, unknown> | null, RegExp][] = [
    ["a key sent and a quote on the desk's key", { modelKey: key }, { model: undefined }, /^You sent a model key and the quote runs on the desk's key\. Nothing was signed\.$/],
    ["a quote on a key never sent", {}, { model }, /^The quote runs on your own model key, which you did not send\. Nothing was signed\.$/],
    ["another model", { modelKey: key }, { model: { ...model, name: "claude-haiku-4-5" } }, /^The quote runs your key on claude-haiku-4-5, and the desk publishes claude-opus-5-5 as its model\. Nothing was signed\.$/],
  ];
  for (const [what, asked, served, message] of cases) {
    const desk = fakeDesk();
    const { client, signer } = setup({}, desk);
    if (served) desk.tamper.view = (v, q) => withPrivate(desk, v, q, served);
    const error = await client.commissionRun({ ...runOf(signer.address), ...asked }, { maxPrice: "5" }).then(() => null, (e: unknown) => e);
    assert.ok(error instanceof CheckFailed && error.check === "request", `${what}: ${error}`);
    assert.match((error as CheckFailed).message, message);
    assert.equal(signer.signed.length, 0, what);
  }

  const { client, signer } = setup();
  const saved: string[] = [];
  const { hire } = await client.commissionRun({ ...runOf(signer.address), modelKey: key }, { maxPrice: "5", onProgress: (p) => void saved.push(JSON.stringify(p.hire ?? null)) });
  assert.ok(saved.length > 0);
  for (const kept of [...saved, JSON.stringify(hire)]) assert.equal(kept.includes(key), false, "a hire to save holds no key");
  assert.equal(hire.request.modelKey, undefined);
});

test("a seat quote whose own skills are not the ones asked for is refused before anything is signed", async () => {
  const hash = `0x${"ab".repeat(32)}`;
  for (const [what, uploads] of [["another hash", [{ name: "price-notes", hash: `0x${"cd".repeat(32)}` }]], ["one more skill", [{ name: "price-notes", hash }, { name: "crm-notes", hash }]], ["none at all", undefined]] as const) {
    const desk = fakeDesk();
    const { client, signer } = setup({}, desk);
    desk.tamper.view = (v, q) => withPrivate(desk, v, q, { uploads: uploads ?? [] });
    const error = await client.takeSeat({ ...seatOf(signer.address), uploads: [{ name: "price-notes", hash }] }, { maxPrice: "10" }).then(() => null, (e: unknown) => e);
    assert.ok(error instanceof CheckFailed && error.check === "request", `${what}: ${error}`);
    assert.match((error as CheckFailed).message, /^The skills of your own in the quote are not the ones you checked\. Nothing was signed\.$/);
    assert.equal(signer.signed.length, 0, what);
  }
});

test("a quote for another agent than the one chosen is refused before anything is signed", async () => {
  for (const hire of ["job", "run", "seat"] as const) {
    const { client, signer } = setup();
    const request = hire === "job" ? client.hireJob(jobOf(signer.address, { agent: "13" })) : hire === "run" ? client.commissionRun({ ...runOf(signer.address), agent: "13" }, { maxPrice: "5" }) : client.takeSeat({ ...seatOf(signer.address), agent: "13" }, { maxPrice: "5" });
    const error = await request.then(() => null, (e: unknown) => e);
    assert.ok(error instanceof CheckFailed && error.check === "agent", `${hire}: ${error}`);
    assert.equal((error as CheckFailed).message, "You chose agent 13 and the quote is for agent 12. Nothing was signed.");
    assert.equal(signer.signed.length, 0, hire);
  }
  const { client, signer } = setup();
  await client.takeSeat({ ...seatOf(signer.address), agent: "12" }, { maxPrice: "5" });
  assert.ok(signer.signed.length > 0, "the agent chosen is signed for");
});

test("a seat quote's caps are the ones asked for, the desk's otherwise, never above the desk's published ones, or nothing is signed", async () => {
  const cases: [string, Record<string, unknown> | undefined, Record<string, unknown> | null, RegExp][] = [
    ["a higher model cap", { model: "5" }, { model: "6000000" }, /You asked for model use capped at 5 USDG a month and the quote says 6 USDG/],
    ["no cap across seats", { allSeats: "40" }, { allSeats: null }, /You asked for a cap of 40 USDG across your seats and the quote sets none/],
    ["a cap across seats not asked for", undefined, { allSeats: "1000000" }, /The quote sets a cap across your seats, which you did not ask for/],
    ["a spending cap above the desk's", undefined, { spend: "50000001" }, /caps the seat's spending at 50\.000001 USDG a month, above the desk's published 50 USDG/],
    ["no caps at all", { spend: "1" }, null, /The quote carries none of the caps you set/],
  ];
  for (const [what, asked, change, message] of cases) {
    const desk = fakeDesk();
    const { client, signer } = setup({}, desk);
    desk.tamper.view = (v, q) => {
      const { caps, ...rest } = v.private as typeof v.private & { caps?: Record<string, unknown> };
      return withPrivate(desk, { ...v, private: rest as typeof v.private }, q, change === null ? {} : { caps: { ...caps, ...change } });
    };
    const error = await client.takeSeat({ ...seatOf(signer.address), ...(asked ? { caps: asked } : {}) }, { maxPrice: "10" }).then(() => null, (e: unknown) => e);
    assert.ok(error instanceof CheckFailed && error.check === "caps", `${what}: ${error}`);
    assert.match((error as CheckFailed).message, message, what);
    assert.equal(signer.signed.length, 0, what);
  }
  const seen: Step[] = [];
  const { client, signer } = setup({ confirm: (step) => (seen.push(step), false) });
  await assert.rejects(client.takeSeat({ ...seatOf(signer.address), caps: { model: "12.5", allSeats: "100" } }), Declined);
  assert.match(seen[0]!.lines.join("\n"), /The seat's model use and spending are billed on your next renewal, at cost\. The terms cap them at 12\.5 USDG and 50 USDG a month, and 100 USDG across every seat this wallet holds, in place of any cap across them you set before\. At a cap the seat takes no new work until you top it up or its next month starts\./);
});

test("a renewal goes with the holder's read proof, and its caps are the ones the wallet signed for the seat's latest month, read through that month's engagement: a desk that lifts one, serves another month's or names an earlier month is refused before anything is signed", async () => {
  const signed = { format: "shipped-agents/terms-private/v1", salt: `0x${"11".repeat(32)}`, title: "Monthly seat", brief: "Answer our partner inbox.", docsUrl: null, uploads: [], caps: { model: "1000000", spend: "500000", allSeats: null } };
  const month = (part: unknown) => {
    const document = canonical({ format: "shipped-agents/terms/v2", product: "seat", private: keccak256(stringToBytes(canonical(part))) });
    return { document, termsHash: keccak256(stringToBytes(document)) };
  };
  const at = Math.floor(Date.now() / 1000);
  type Renewal = { client?: (signer: Address) => Address; part?: unknown; served?: unknown; ended?: bigint; start?: string; chain?: "down"; caps?: Record<string, string>; seatDays?: number; keyed?: boolean };
  const renewal = async ({ client: holder, part = signed, served = part, ended = BigInt(at - 3_600), start, chain, caps, seatDays, keyed = false }: Renewal = {}) => {
    const desk = fakeDesk();
    let signerAddress: Address = "0x0000000000000000000000000000000000000000";
    let reads = 0;
    const before = month(part);
    const transport = custom({
      request: async ({ method, params }: { method: string; params?: unknown }) => {
        if (method === "eth_chainId") return "0x122f";
        if (method !== "eth_call") throw new Error(`no ${method} here`);
        reads++;
        if (chain === "down") throw new Error("connect ECONNREFUSED 127.0.0.1:8545");
        const { data } = (params as [{ data: Hex }])[0];
        const { functionName, args } = decodeFunctionData({ abi: engagementRegistryAbi, data });
        assert.deepEqual([functionName, args], ["getEngagement", [7n]], "the month the quote renews is read from the chain");
        return encodeFunctionResult({ abi: engagementRegistryAbi, functionName: "getEngagement", result: { agentId: 12n, client: holder ? holder(signerAddress) : signerAddress, provider: REGISTRY, start: ended - 30n * 86_400n, end: ended, openedAt: ended - 30n * 86_400n, termsHash: before.termsHash } as never });
      },
    });
    const { client, signer } = setup({ transport }, desk);
    signerAddress = signer.address;
    let proof: string | null = null;
    desk.tamper.view = (v, q) => {
      const renewed = withTerms(desk, v, q, { renews: "7", ...(seatDays ? { seatDays } : {}) });
      return start === undefined ? renewed : { ...renewed, typedData: { ...renewed.typedData, message: { ...renewed.typedData.message, start } } };
    };
    desk.tamper.intercept = (request) => {
      const url = new URL(request.url);
      if (url.pathname === "/v1/quotes" && request.method === "POST") proof = request.headers.get("x-wallet");
      if (url.pathname === "/v1/seats/12") return Response.json({ periods: [{ taskId: "0f6b5b8e-0f4e-4a43-9d3c-2a4c6f5d7e10", engagementId: "7" }], caps: { model: "50000000", spend: "50000000", allSeats: null }, ...(keyed ? { modelKey: { storedAt: at, checkedAt: at, waitsUntil: null, stopped: null } } : {}) });
      if (url.pathname === `/v1/terms/${before.termsHash}`) return new Response(before.document);
      if (url.pathname === `/v1/terms/${before.termsHash}/private`) return Response.json(served);
      return null;
    };
    const error = await client.takeSeat({ ...seatOf(signer.address), agentId: "12", ...(caps ? { caps } : {}) }, { maxPrice: "10" }).then(() => null, (e: unknown) => e);
    assert.equal(proof, signer.address, "the renewal quote was asked for with the holder's read proof");
    return { error, reads, engagements: signer.signed.filter((s) => typeof s === "object" && s !== null && "domain" in s).length, proofs: signer.signed.filter((s) => typeof (s as { message?: unknown }).message === "string").length };
  };
  const refused = async (r: Renewal = {}, check = "caps") => {
    const { error, engagements } = await renewal(r);
    assert.ok(error instanceof CheckFailed && error.check === check, String(error));
    assert.equal(engagements, 0, "no engagement was signed");
    return error.message;
  };
  assert.equal(await refused(), "Your seat's model use is capped at 1 USDG a month, and the renewal quote says 50 USDG, which you did not ask for. Nothing was signed.", "the seat's status says 50, and the month it signed says 1");
  assert.equal(await refused({ served: { ...signed, caps: { ...signed.caps, model: "50000000" } } }), "What the terms of engagement 7 keep private, as the desk serves it, does not hash to those terms. Nothing was signed.");
  assert.equal(await refused({ client: () => "0x00000000000000000000000000000000000000c1" }), "The renewal quote renews engagement 7, which is not this wallet's month with agent 12. Nothing was signed.");
  const earlier = "The renewal quote renews engagement 7, which is not this seat's latest month. Nothing was signed.";
  assert.equal(await refused({ ended: BigInt(at - 10 * 86_400) }), earlier, "from grace, a month that ended before the desk's published grace of 7 days is an earlier one");
  assert.equal(await refused({ ended: BigInt(at - 10 * 86_400), seatDays: 60 }), earlier, "a quote that names a longer month does not widen the window");
  assert.equal(await refused({ ended: BigInt(at + 5 * 86_400), start: String(at + 35 * 86_400) }), earlier, "a renewal that starts where another month ends renews that month, not this one");

  const down = await renewal({ chain: "down" });
  assert.ok(down.error instanceof Unreachable, String(down.error));
  assert.equal(down.engagements, 0);
  assert.match(down.error.message, /^The chain could not be read for engagement 7, the month this renewal renews, so its caps could not be checked\. Nothing was signed\./);

  // This desk refuses the signature over terms the test rewrote; the client signed them, with nothing read from the chain.
  const named = await renewal({ caps: { model: "1", spend: "0.5" } });
  assert.deepEqual([named.error instanceof CheckFailed, named.engagements], [false, 1], "a renewal that names both caps is held to them alone");
  assert.deepEqual([named.reads, named.proofs], [0, 1], "the seat's own view says it runs on the desk's key, so the month is not read, and that view went on the quote's proof");

  // A seat on its own model key, renewed without asking to move: a quote on the desk's key is refused, caps named or not.
  const ownKey = { ...signed, model: { provider: "anthropic", key: "client", name: "claude-opus-5-5" } };
  const moved = "Your seat runs on your own model key, and this renewal quote moves it to the desk's key, which you did not ask for. Nothing was signed. Ask again with the seat's read proof to keep your key, or with modelKey set to null to move the seat to the desk's key.";
  assert.equal(await refused({ part: ownKey, keyed: true, caps: { model: "1", spend: "0.5" } }, "request"), moved);
  assert.equal(await refused({ part: ownKey }, "request"), moved);
});

test("a kept read proof the desk finds stale is signed again once, not sent again until it ages out", async () => {
  const desk = fakeDesk();
  const { client, signer } = setup({}, desk);
  const seen: string[] = [];
  let stale = 0;
  desk.tamper.intercept = (request) => {
    const url = new URL(request.url);
    if (url.pathname !== "/v1/seats/12") return null;
    seen.push(request.headers.get("x-wallet-signature")!);
    if (stale > 0) {
      stale--;
      return Response.json({ error: "stale", detail: "The signed time is more than five minutes off." }, { status: 401 });
    }
    return Response.json({ state: "active" });
  };
  await client.seat.status("12");
  await client.seat.status("12");
  assert.equal(signer.signed.length, 1, "a proof is kept for the reads after it");
  stale = 1;
  await client.seat.status("12");
  assert.deepEqual([signer.signed.length, seen.length], [2, 4], "the stale one is signed again, and the read sent once more");
  stale = 2;
  await assert.rejects(client.seat.status("12"), (e: unknown) => e instanceof DeskRefusal && e.code === "stale", "a proof signed just now and still stale is the answer");
});

test("with `reads`, read proofs are signed by the reading wallet at its time, so a proof it already gave opens no prompt", async () => {
  const desk = fakeDesk();
  const account = privateKeyToAccount(generatePrivateKey());
  const reader = recording(account);
  const moment = Math.floor(Date.now() / 1000) - 100;
  const { client, signer } = setup({ reads: { wallet: reader.wallet, now: () => moment } }, desk);
  const headers: string[] = [];
  desk.tamper.intercept = (request) => {
    if (new URL(request.url).pathname !== "/v1/seats/12") return null;
    headers.push(`${request.headers.get("x-wallet")}@${request.headers.get("x-wallet-at")}`);
    return Response.json({ state: "active" });
  };
  await client.seat.status("12");
  await client.seat.status("12");
  assert.deepEqual([signer.signed.length, reader.signed.length], [0, 1], "the hiring wallet signed no read, and the reader one");
  assert.deepEqual(headers, [`${account.address}@${moment}`, `${account.address}@${moment}`]);
});

test("a hire saved to resume keeps neither the model key nor the address for email updates, which go to the desk once", async () => {
  const request = { product: "run" as const, client: "0x00000000000000000000000000000000000000C1", docsUrl: "https://docs.example.com", brief: "Sign up from the docs and make one paid call.", notifyEmail: "ana@example.com", modelKey: "sk-ant-api03-x" };
  const kept = keptRequest(request);
  assert.equal(JSON.stringify(kept).includes("ana@example.com"), false);
  assert.equal(JSON.stringify(kept).includes("sk-ant"), false);
  assert.deepEqual(keptRequest({ ...request, modelKey: undefined }).request, { product: "run", client: request.client, docsUrl: request.docsUrl, brief: request.brief });

  const { client, signer, desk } = setup();
  const saved: unknown[] = [];
  await client.commissionRun({ ...runOf(signer.address), notifyEmail: "ana@example.com" }, { maxPrice: "2", onProgress: (p) => void (p.hire && saved.push(p.hire)) });
  const asked = desk.requests.find((r) => r.method === "POST" && new URL(r.url).pathname === "/v1/quotes")!;
  assert.equal(((await asked.clone().json()) as { notifyEmail?: string }).notifyEmail, "ana@example.com", "the address went with the quote");
  assert.ok(saved.length > 0);
  assert.equal(JSON.stringify(saved).includes("ana@example.com"), false, "and no saved hire holds it");
});

test("a malformed amount throws a ShippedError, like every error the client throws", async () => {
  assert.throws(() => setup({ limit: "ten" }), (e: unknown) => e instanceof ShippedError && e.code === "bad_amount" && e.message === "The limit has to be a USDG amount with up to six decimals, such as 25 or 0.25.");
  const { client, signer } = setup();
  await assert.rejects(client.commissionRun(runOf(signer.address), { maxPrice: "2.0000001" }), (e: unknown) => e instanceof ShippedError && e.code === "bad_amount");
  await assert.rejects(client.seat.topup("12", { model: "lots" }, { maxPrice: "5" }), (e: unknown) => e instanceof ShippedError && e.code === "bad_amount");
});

test("refuses to sign with a wallet that is not the quote's client", async () => {
  const { client } = setup();
  const other = privateKeyToAccount(generatePrivateKey()).address;
  await assert.rejects(client.hireJob(jobOf(other)), (e: unknown) => e instanceof CheckFailed && e.check === "client");
});

test("refuses a quote that expired or is about to, and the desk's own 410", async () => {
  const desk = fakeDesk();
  desk.setClock(() => Math.floor(Date.now() / 1000) - 3_570);
  const { client, signer } = setup({}, desk);
  await assert.rejects(client.hireJob(jobOf(signer.address)), (e: unknown) => e instanceof QuoteExpired && /under 1 minute,|has expired/.test(e.message));
  assert.equal(signer.signed.length, 0);

  const later = fakeDesk();
  later.tamper.intercept = (r) => (r.url.endsWith("/accept") ? new Response(JSON.stringify({ error: "quote_expired", detail: "That quote has expired. Ask for a new one." }), { status: 410 }) : null);
  const second = setup({}, later);
  await assert.rejects(second.client.hireJob(jobOf(second.signer.address)), QuoteExpired);
});

test("refuses a funding agreement that differs from the signed terms, and a job on chain that differs", async () => {
  const desk = fakeDesk();
  desk.tamper.fund = (f) => ({ ...f, agreement: { ...f.agreement, worker: "0x00000000000000000000000000000000000000ee" } });
  const { client, signer, jobs } = setup({}, desk);
  await assert.rejects(client.hireJob(jobOf(signer.address)), (e: unknown) => e instanceof CheckFailed && e.check === "agreement" && /worker/.test(e.message));
  assert.equal(jobs.calls.length, 0);

  const silent = fakeDesk();
  silent.tamper.fund = (f) => ({ ...f, agreement: { ...f.agreement, silenceReturnsBond: false } });
  const third = setup({}, silent);
  await assert.rejects(third.client.hireJob(jobOf(third.signer.address)), (e: unknown) => e instanceof CheckFailed && e.check === "agreement" && /what silence pays/.test(e.message));

  const bad = fakeJobs({ problems: [{ code: "reviewer", message: "The job names another reviewer." }] });
  const second = setup({ jobs: bad.jobs });
  await assert.rejects(second.client.hireJob(jobOf(second.signer.address)), (e: unknown) => e instanceof CheckFailed && e.check === "job" && /another reviewer/.test(e.message));
  assert.deepEqual(bad.calls, ["check 77 10000000"], "checked, never funded");
  assert.equal(second.client.spent(), 0n);
});

test("a job is never funded after the time its terms give for funding it", async () => {
  const failing = fakeJobs({ fails: { fund: new CallsError("This wallet holds 1 USDG, and this needs 10 USDG.", "insufficient_usdg") } });
  const desk = fakeDesk();
  const { client, signer } = setup({ jobs: failing.jobs }, desk);
  let saved: Hire | undefined;
  await client.hireJob(jobOf(signer.address), { onProgress: (p) => void (p.hire && (saved = p.hire)) }).catch(() => null);
  const fundBy = saved!.quote.terms.review!.fundBy!;
  const late = fakeJobs();
  const resumed = setup({ jobs: late.jobs, now: () => fundBy + 1, wallet: signer.wallet }, desk);
  const error = await resumed.client.hireJob(jobOf(signer.address), { resume: saved }).then(() => null, (e: unknown) => e);
  assert.ok(error instanceof ShippedError && error.code === "too_late", String(error));
  assert.equal(error.message, `Job 77 had to be funded by ${new Date(fundBy * 1000).toISOString().replace("T", " ").replace(".000Z", "Z")} for the agent to take it, and that time has passed. Nothing was funded. Ask for a new quote.`);
  assert.deepEqual(late.calls, [], "nothing checked, nothing funded");
});

test("a job another run funds while this one sends is reported funded, not as a chain that did not answer", async () => {
  const raced = fakeJobs({ race: true, fails: { fund: new CallsError("Robinhood Chain did not answer.", "rpc_unavailable") } });
  const { client, signer } = setup({ jobs: raced.jobs });
  const said: string[] = [];
  const { hire } = await client.hireJob(jobOf(signer.address), { onProgress: (p) => said.push(p.detail) });
  assert.equal(said.at(-1), "Job 77 was funded by another run while this one was sending, so this run funded nothing.");
  assert.equal(hire.funded, null);

  const down = setup({ jobs: fakeJobs({ fails: { fund: new CallsError("Robinhood Chain did not answer.", "rpc_unavailable") } }).jobs });
  await assert.rejects(down.client.hireJob(jobOf(down.signer.address)), (e: unknown) => e instanceof ShippedError && e.code === "chain_unavailable", "a job nobody funded still says the chain did not answer");
});

test("a job already funded on chain is not funded again", async () => {
  const funded = fakeJobs({ funded: true });
  const { client, signer } = setup({ jobs: funded.jobs });
  const { hire } = await client.hireJob(jobOf(signer.address));
  assert.equal(hire.funded, null);
  assert.deepEqual(funded.calls, []);

  const paid = fakeJobs({ priceIn: true });
  const second = setup({ jobs: paid.jobs });
  const said: string[] = [];
  await second.client.hireJob(jobOf(second.signer.address), { onProgress: (p) => said.push(p.detail) });
  assert.deepEqual(paid.calls, [], "a job that holds the client's payment and not yet the bond is not funded again");
  assert.equal(said.at(-1), "Job 77 holds your payment. The agent posts its bond next.");
});

test("a payment the desk refuses for the wallet's balance says so in words, and that the authorization was not used", async () => {
  const desk = fakeDesk();
  const refused = { x402Version: 2, error: "invalid_exact_evm_insufficient_balance", resource: { url: "https://desk.test/v1/quotes/x/pay", description: "Shipped Agents", mimeType: "application/json" }, accepts: [] };
  desk.tamper.intercept = (r) => (r.headers.get("payment-signature") ? Promise.resolve(new Response("{}", { status: 402, headers: { "payment-required": encodePaymentRequiredHeader(refused as never) } })) : null);
  const { client, signer } = setup({}, desk);
  await assert.rejects(client.commissionRun(runOf(signer.address), { maxPrice: "5" }), (e: unknown) => {
    assert.ok(e instanceof DeskRefusal && e.code === "payment_refused", String(e));
    assert.match(e.message, /^The desk refused the payment: the wallet holds less USDG than the price\. The authorization was not used\. Check the wallet holds [\d.]+ USDG on chain 4663, then pay again\.$/);
    return true;
  });
});

test("commissions a run over x402: the wallet signs only the checked authorization to the till", async () => {
  const { client, signer, desk } = setup();
  const { task } = await client.commissionRun(runOf(signer.address));
  assert.equal(task.state, "paying");
  assert.equal(desk.payments.length, 1);
  const auth = desk.payments[0]!.authorization;
  assert.equal(auth.to!.toLowerCase(), TILL.toLowerCase());
  assert.equal(auth.value, "2000000");
  assert.equal(auth.from!.toLowerCase(), signer.address.toLowerCase());
  assert.equal(signer.signed.length, 2, "the engagement and the payment");
  assert.equal(client.spent(), 2_000_000n);

  const again = await client.commissionRun(runOf(signer.address), { resume: { product: "run", request: runOf(signer.address), quote: [...desk.quotes.values()].map((q) => ({ quoteId: q.terms.quoteId })).at(-1) as never, signature: null, taskId: task.id, jobId: null, funded: null } });
  assert.equal(again.task.id, task.id);
  assert.equal(desk.payments.length, 1, "nothing paid twice");
});

const requirementTampers: [string, string, (r: import("./fake-desk.ts").Requirement) => import("./fake-desk.ts").Requirement][] = [
  ["a price that changed after the quote", "price", (r) => ({ ...r, amount: "260000000" })],
  ["a payee that is not the till", "pay_to", (r) => ({ ...r, payTo: "0x00000000000000000000000000000000000000ee" })],
  ["another asset", "asset", (r) => ({ ...r, asset: "0x0000000000000000000000000000000000000bad" })],
  ["another network", "asset", (r) => ({ ...r, network: "eip155:8453" })],
  ["another token domain", "asset", (r) => ({ ...r, extra: { name: "USD Coin", version: "2" } })],
  ["an authorization that stays open for a day", "payment", (r) => ({ ...r, maxTimeoutSeconds: 86_400 })],
];

for (const [what, check, tamper] of requirementTampers) {
  test(`refuses a payment requirement with ${what}, after signing only the engagement`, async () => {
    const desk = fakeDesk();
    desk.tamper.requirement = tamper;
    const { client, signer } = setup({}, desk);
    await assert.rejects(client.commissionRun(runOf(signer.address)), (e: unknown) => e instanceof CheckFailed && e.check === check);
    assert.equal(signer.signed.length, 1, "the engagement only: no payment was signed");
    assert.equal(desk.payments.length, 0);
    assert.equal(client.spent(), 0n);
  });
}

test("refuses to pay when the desk publishes no till and none is pinned, or a different one", async () => {
  const unpublished = setup({}, fakeDesk({ till: null }));
  await assert.rejects(unpublished.client.commissionRun(runOf(unpublished.signer.address)), (e: unknown) => e instanceof CheckFailed && e.check === "pay_to");
  assert.equal(unpublished.signer.signed.length, 0);

  const pinned = setup({ till: TILL }, fakeDesk({ till: null }));
  await pinned.client.commissionRun(runOf(pinned.signer.address));

  const other = setup({ till: "0x00000000000000000000000000000000000000ee" });
  await assert.rejects(other.client.commissionRun(runOf(other.signer.address)), (e: unknown) => e instanceof CheckFailed && e.check === "pay_to");
});

test("the payment signer refuses any typed data other than the checked authorization", () => {
  const option = { scheme: "exact", network: "eip155:4663", asset: "0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168", amount: "250000000", payTo: TILL, maxTimeoutSeconds: 300, extra: {} };
  const facts = { chainId: 4663, registry: "0x1111111111111111111111111111111111111111", publicUrl: "https://desk.test", usdg: "0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168", config: {} } as never;
  const from = "0x00000000000000000000000000000000000000c1";
  const now = 1_000;
  const good = { primaryType: "TransferWithAuthorization", domain: { name: "Global Dollar", version: "1", chainId: 4663, verifyingContract: option.asset }, message: { from, to: TILL, value: 250000000n, validAfter: 0n, validBefore: BigInt(now + 300), nonce: `0x${"00".repeat(32)}` } };
  checkAuthorization(good as never, { from, option, facts, now });
  for (const bad of [{ ...good, primaryType: "Permit" }, { ...good, message: { ...good.message, value: 260000000n } }, { ...good, message: { ...good.message, to: from } }, { ...good, domain: { ...good.domain, chainId: 1 } }, { ...good, message: { ...good.message, validBefore: BigInt(now + 86_400) } }]) {
    assert.throws(() => checkAuthorization(bad as never, { from, option, facts, now }), (e: unknown) => e instanceof CheckFailed && e.check === "authorization");
  }
});

test("every payment needs a ceiling, and the session limit holds across calls", async () => {
  const none = setup({ limit: undefined });
  await assert.rejects(none.client.commissionRun(runOf(none.signer.address)), (e: unknown) => e instanceof ShippedError && e.code === "limit_required" && /^This run needs a spending limit: set limit when you create the client, or maxPrice on this call\./.test(e.message));
  assert.equal(none.signer.signed.length, 0);
  await none.client.commissionRun(runOf(none.signer.address), { maxPrice: "2" });

  const low = setup({ limit: undefined });
  await assert.rejects(low.client.commissionRun(runOf(low.signer.address), { maxPrice: "1" }), OverLimit);
  assert.equal(low.signer.signed.length, 0);

  const session = setup({ limit: "4" });
  await session.client.commissionRun(runOf(session.signer.address));
  await assert.rejects(session.client.takeSeat(seatOf(session.signer.address)), (e: unknown) => e instanceof OverLimit && /2 USDG of its 4 USDG limit left/.test(e.message));
  await assert.rejects(session.client.hireJob(jobOf(session.signer.address)), OverLimit);
  assert.equal(session.client.spent(), 2_000_000n);
  assert.equal(session.signer.signed.length, 2, "only the run was signed");
});

test("honours Retry-After on a rate limit, and hands back one that is too long", async () => {
  const desk = fakeDesk();
  let limited = 1;
  desk.tamper.intercept = (r) => (r.url.endsWith("/v1/quotes") && limited-- > 0 ? new Response(JSON.stringify({ error: "rate_limited", detail: "Too many requests. Try again in 1 seconds." }), { status: 429, headers: { "retry-after": "1" } }) : null);
  const waits: number[] = [];
  const { client, signer } = setup({ onRetry: (r) => waits.push(r.waitMs) }, desk);
  await client.quote(jobOf(signer.address));
  assert.deepEqual(waits, [1000]);

  desk.tamper.intercept = (r) => (r.url.endsWith("/v1/quotes") ? new Response(JSON.stringify({ error: "too_many_quotes", detail: "Wait an hour." }), { status: 429, headers: { "retry-after": "3600" } }) : null);
  await assert.rejects(client.quote(jobOf(signer.address)), (e: unknown) => e instanceof RateLimited && e.retryAfter === 3600 && e.code === "too_many_quotes");
});

test("waits out a desk that restarts mid-flow, and says so when it stays down", async () => {
  const desk = fakeDesk();
  let down = 2;
  desk.tamper.intercept = (r) => {
    if (!r.url.endsWith("/accept") || down-- <= 0) return null;
    if (down === 1) throw new TypeError("fetch failed");
    return new Response(JSON.stringify({ error: "shutting_down", detail: "The desk is restarting." }), { status: 503 });
  };
  const retries: string[] = [];
  const { client, signer } = setup({ onRetry: (r) => retries.push(r.reason), maxWait: 0.001 }, desk);
  const { task } = await client.hireJob(jobOf(signer.address));
  assert.equal(task.state, "awaiting_funds");
  assert.deepEqual(retries, ["unreachable", "restarting"]);

  desk.tamper.intercept = () => {
    throw new TypeError("fetch failed");
  };
  await assert.rejects(client.quote(jobOf(signer.address)), (e: unknown) => e instanceof Unreachable && /could not be reached/.test(e.message));
});

test("desk refusals come back typed, with the desk's words", async () => {
  const { client, signer } = setup();
  await assert.rejects(client.quote({ ...jobOf(signer.address), amount: "ten" }), (e: unknown) => e instanceof DeskRefusal && e.status === 400 && e.code === "bad_request" && /amount/.test(e.message));
  await assert.rejects(client.task("not-a-task"), (e: unknown) => e instanceof ShippedError && e.code === "bad_id");
});

test("without a wallet the client quotes and reads, and says what signing needs", async () => {
  const desk = fakeDesk();
  const client = createClient({ desk: "https://desk.test", fetch: desk.fetch });
  const quote = await client.quote(jobOf("0x00000000000000000000000000000000000000C1"));
  assert.equal(quote.terms.agentId, "12");
  await assert.rejects(client.hireJob(jobOf("0x00000000000000000000000000000000000000C1")), (e: unknown) => e instanceof ShippedError && e.code === "no_wallet");
  await assert.rejects(client.verifyAgent("12"), (e: unknown) => e instanceof ShippedError && e.code === "needs_node");
});

test("signs and pays through an EIP-1193 wallet, as a browser does", async () => {
  const account = privateKeyToAccount(generatePrivateKey());
  const methods: string[] = [];
  const provider = {
    async request({ method, params }: { method: string; params?: unknown }) {
      methods.push(method);
      const args = params as unknown[];
      if (method === "eth_requestAccounts" || method === "eth_accounts") return [account.address];
      if (method === "personal_sign") return account.signMessage({ message: { raw: args[0] as `0x${string}` } });
      if (method === "eth_signTypedData_v4") {
        const { types, ...rest } = JSON.parse(args[1] as string) as { types: Record<string, unknown> };
        const { EIP712Domain: _, ...own } = types;
        return account.signTypedData({ ...rest, types: own } as never);
      }
      throw new Error(`unexpected ${method}`);
    },
  };
  const desk = fakeDesk();
  const client = createClient({ desk: "https://desk.test", wallet: provider, fetch: desk.fetch, limit: "20" });
  assert.equal(await client.address(), account.address);
  const { task } = await client.commissionRun(runOf(account.address));
  assert.equal(task.state, "paying");
  assert.equal(desk.payments[0]!.authorization.from!.toLowerCase(), account.address.toLowerCase());
  assert.deepEqual(methods.filter((m) => m.startsWith("eth_sign")), ["eth_signTypedData_v4", "eth_signTypedData_v4"]);
});

test("a resumed hire that has a signature and no task id continues from the task the desk holds, even past its quote's end", async () => {
  const desk = fakeDesk();
  const { client, signer } = setup({}, desk);
  let saved: Hire | null = null;
  const { task } = await client.commissionRun(runOf(signer.address), { onProgress: (p) => p.step === "signed" && (saved = structuredClone(p.hire!)) });
  assert.equal(saved!.taskId, null, "the hire was saved before the desk answered with the task");

  const later = createClient({ desk: "https://desk.test", chainId: 4663, wallet: signer.wallet, fetch: desk.fetch, limit: "1000", now: () => saved!.quote.terms.validUntil - 60 });
  const steps: string[] = [];
  const again = await later.commissionRun(runOf(signer.address), { resume: saved!, onProgress: (p) => steps.push(p.step) });
  assert.equal(again.task.id, task.id);
  assert.equal(again.hire.taskId, task.id);
  assert.deepEqual(steps, ["accepted"]);
  assert.equal(desk.payments.length, 1, "nothing paid twice");

  const unsigned = { ...saved!, signature: null };
  await assert.rejects(later.commissionRun(runOf(signer.address), { resume: unsigned }), QuoteExpired, "an unsigned hire still needs an open quote");
});

test("the confirm step says how a run's and a seat's payment moves, and who reads the report", async () => {
  const seen: Step[] = [];
  const { client, signer } = setup({ confirm: (step) => (seen.push(step), false) });
  await assert.rejects(client.commissionRun(runOf(signer.address)), Declined);
  await assert.rejects(client.takeSeat({ ...seatOf(signer.address), visibility: "parties" }), Declined);
  const [run, seat] = seen.map((s) => s.lines.join("\n"));
  assert.match(run!, /It moves to the desk when the report is delivered, and comes back to you if the run fails\./);
  assert.match(seat!, /The till releases the month's fee to the desk in steps as the month passes\. If the seat does not open, all of it comes back to you; if it ends early, the unused part of the fee does\./);
  assert.doesNotMatch(seat!, /seat's start|seat starts/);
  assert.match(seat!, /Brief and report: readable by you only, and held by the desk\. The terms at https:\/\/desk\.test\/v1\/terms\/0x[0-9a-f]{64} show the amounts and dates, and only a hash of what you wrote\./);
  assert.match(run!, /Brief and report: readable by you only, and held by the desk\./, "a run's brief and report stay with its client by default");
  assert.doesNotMatch(seat!, /reviewer/);
});

test("errors from Shipped's SDK come back as the client's own, saying what did not happen", async () => {
  const usdg = fakeJobs({ fails: { fund: new CallsError("This wallet holds 1 USDG, and this needs 10 USDG.", "insufficient_usdg") } });
  const { client, signer } = setup({ jobs: usdg.jobs });
  const error = await client.hireJob(jobOf(signer.address)).then(() => null, (e: unknown) => e);
  assert.ok(error instanceof ShippedError && error.code === "no_usdg", String(error));
  assert.equal(error.message, `${signer.address} holds 1 USDG, and funding job 77 needs 10 USDG. Nothing was funded. Add USDG to it and run the hire again.`);
  assert.equal(client.spent(), 0n, "the failed funding is not counted against the limit");

  const address = signer.address;
  const sdk = (message: string, code: string) => new CallsError(message, code);
  const cases: [CallsError, Parameters<typeof jobError>[1], string, RegExp][] = [
    [sdk("Robinhood Chain did not answer on any RPC endpoint. Try again, or set CALLS_RPC_URL.", "rpc_unavailable"), { step: "fund", address, jobId: "77" }, "chain_unavailable", /^Robinhood Chain did not answer on any RPC endpoint\. Nothing was funded\. Try again in a minute/],
    [sdk("Not enough ETH for gas. A USDG Call takes its stake in USDG and its gas in ETH.", "insufficient_funds"), { step: "rule", address, jobId: "77" }, "no_gas", /has too little ETH for gas on Robinhood Chain\. No ruling was sent\./],
    [sdk("Before the deadline a reviewer can only accept.", "TooEarly"), { step: "rule", address, jobId: "77", deadline: 1_900_000_000 }, "too_early", /Reject job 77 after 2030-03-17 17:46:40Z\./],
    [sdk("The reviewer's window has closed. Anyone can now refund the client.", "WindowClosed"), { step: "rule", address, jobId: "77" }, "window_closed", /review window of job 77 has closed/],
    [sdk("This job has already been ruled on.", "NotOpen"), { step: "fund", address, jobId: "77" }, "job_closed", /^Job 77 is closed: it was ruled on or refunded\. Nothing was funded\.$/],
    [sdk("Nothing to collect for this wallet.", "NothingOwed"), { step: "withdraw", address }, "nothing_owed", /owes 0x[0-9a-fA-F]{40} no USDG\. Nothing was withdrawn\./],
    [sdk(`Transaction 0x${"12".repeat(32)} was sent and its receipt could not be read. Check it before sending this again.`, "receipt_unknown"), { step: "fund", address, jobId: "77" }, "receipt_unknown", /^Transaction 0x(12){32} was sent, and its receipt could not be read\..*never funds it twice\.$/],
    [sdk("The transaction failed onchain.", "reverted"), { step: "withdraw", address }, "chain_refused", /failed on chain\. Nothing was withdrawn\./],
    [sdk("This RPC endpoint serves chain 1, not chain 4663.", "wrong_chain"), { step: "read", address }, "wrong_chain", /serves chain 1, not Robinhood Chain/],
    [sdk("The request did not go through.", "unknown"), { step: "rule", address, jobId: "77" }, "chain_refused", /did not go through\. No ruling was sent\./],
  ];
  for (const [raised, context, code, message] of cases) {
    const mapped = jobError(raised, context);
    assert.ok(mapped instanceof ShippedError, `${raised.code} becomes a ShippedError`);
    assert.equal(mapped.code, code, raised.code);
    assert.match(mapped.message, message);
    assert.doesNotMatch(mapped.message, /\bCall\b|CALLS_/, `${raised.code} names nothing of another product`);
  }
  const changed = jobError(sdk("Not funded. The job asks for 12 USDG, not the 10 USDG you agreed.", "wrong_amount"), { step: "fund", address, jobId: "77" });
  assert.ok(changed instanceof CheckFailed && changed.check === "job" && /^Job 77 on chain does not match the terms you signed: The job asks for 12 USDG/.test(changed.message));
  const plain = new Error("not from the SDK");
  assert.equal(jobError(plain, { step: "read", address }), plain);
});

test("a transaction declined in the wallet reads as declined, not as an unreachable chain", async () => {
  const refusal = Object.assign(new Error("User rejected the request."), { code: 4001 });
  const wallet = watched((() => ({ config: {}, request: async () => { throw refusal; }, value: {} })) as never);
  await assert.rejects(wallet.transport({} as never).request({ method: "eth_sendTransaction" } as never), refusal);
  const mapped = jobError(new CallsError("Robinhood Chain did not answer on any RPC endpoint. Try again, or set CALLS_RPC_URL.", "rpc_unavailable"), { step: "fund", address: "0x00000000000000000000000000000000000000c1", jobId: "77", refusal: wallet.take() });
  assert.ok(mapped instanceof Declined && /declined in your wallet\. Nothing was funded\./.test(mapped.message), String(mapped));
  assert.equal(wallet.take(), null, "a refusal is read once");
});

test("withdraw shows what Shipped's registry holds before it sends, and sends nothing when nothing is held", async () => {
  const seen: Step[] = [];
  const held = fakeJobs({ owed: 5_500_000n });
  const { client, signer } = setup({ jobs: held.jobs, confirm: (step) => (seen.push(step), true) });
  assert.equal(await client.owed(), 5_500_000n);
  const result = await client.withdraw();
  assert.deepEqual(result, { amount: 5_500_000n, tx: `0x${"0c".repeat(32)}` });
  assert.equal(seen[0]!.kind, "withdraw");
  assert.equal(seen[0]!.title, "Withdraw 5.5 USDG from Shipped's registry");
  assert.match(seen[0]!.lines[0]!, new RegExp(`holds 5\\.5 USDG for ${signer.address} from jobs that settled`));
  assert.deepEqual(held.calls, ["collect 5500000"]);

  assert.deepEqual(await client.withdraw(), { amount: 0n, tx: null });
  assert.equal(seen.length, 1, "nothing to confirm when nothing is held");
  assert.deepEqual(held.calls, ["collect 5500000"]);

  const declining = setup({ jobs: fakeJobs({ owed: 1n }).jobs, confirm: () => false });
  await assert.rejects(declining.client.withdraw(), Declined);
});

test("a task's state reads by product: a run or a seat has no job, and a job's refund waits in the registry", () => {
  assert.equal(describeState({ state: "opening", product: "job", error: null }), "The engagement is being recorded and the job opened.");
  assert.equal(describeState({ state: "opening", product: "job", error: null, notice: "The fork has gone stale." }), "The engagement is being recorded and the job opened. The fork has gone stale.", "what the desk says about its chain, while the hire waits on it");
  assert.equal(describeState({ state: "opening", product: "run", error: null }), "The payment settled, and the engagement is being recorded.");
  assert.equal(describeState({ state: "working", product: "seat", error: null }), "The seat is active.");
  assert.equal(describeState({ state: "refunded", product: "job", error: null }), "Shipped's registry holds the job's money for the client to withdraw.");
  assert.equal(describeState({ state: "refunded", product: "run", error: null }), "The payment went back to the wallet that paid.");
});

test("a job delivered in two steps says at each point what is sealed and what each ending leaves the client with", () => {
  const job = { product: "job", error: null, delivery: "https://desk.test/v1/tasks/1/delivery", sealed: "The report is sealed." } as const;
  assert.equal(describeState({ ...job, state: "delivered" }), "Step one is delivered and waits for the reviewer's ruling. The report is sealed until the reviewer accepts the work on chain.");
  assert.equal(describeState({ ...job, state: "paid", outcome: "accepted" }), "The reviewer accepted the work and the agent was paid. The desk releases the report once it sees the acceptance on chain, usually within a minute.");
  assert.equal(describeState({ ...job, state: "paid", outcome: "accepted", sealed: null }), "The reviewer accepted the work and the agent was paid. The report is released to the client and the reviewer.");
  assert.equal(describeState({ ...job, state: "paid", outcome: "accepted", sealed: null, visibility: "public" }), "The reviewer accepted the work and the agent was paid. The report is released, and anyone with its address can read it.");
  assert.match(describeState({ ...job, state: "refunded", outcome: "rejected" }), /^The reviewer rejected the work\. Shipped's registry credits the client the price and the agent's bond, less the reviewer's fee, until the client withdraws it\. The report stays sealed; the client keeps step one\.$/);
  assert.match(describeState({ ...job, state: "refunded", outcome: "silence" }), /^Nobody ruled before the review window closed\. .* The report stays sealed; the client keeps step one\.$/);
  assert.match(describeState({ ...job, state: "refunded", outcome: "invalid" }), /^The reviewer ruled that the job cannot be judged, which settles as if nobody had ruled: .* The report stays sealed; the client keeps step one\.$/);
  assert.equal(describeState({ ...job, delivery: null, sealed: null, state: "delivered" }), "The report is delivered.", "a job from before v2 is delivered whole");
  // A job with no bond names none, whichever way it ends.
  const unbonded = { ...job, state: "refunded", review: { workerBond: "0", reviewerFee: "0" } } as const;
  for (const outcome of ["rejected", "silence", "invalid"] as const) {
    assert.doesNotMatch(describeState({ ...unbonded, outcome }), /bond/, outcome);
  }
  assert.match(describeState({ ...unbonded, outcome: "rejected" }), /^The reviewer rejected the work\. Shipped's registry credits the client the price\. /);
  assert.equal(describeState({ ...job, state: "delivered", notice: "The agent pays you back 0.04 USDG as soon as it can." }), "The report is delivered.", "a settled job waiting on a payback is told by its notice");
});


test("readRaw revalidates an envelope cached before a revision", async () => {
  const desk = fakeDesk();
  const caches: (string | undefined)[] = [];
  let envelope = "first envelope";
  const fetcher: typeof fetch = async (input, init) => {
    const request = new Request(input, init);
    if (new URL(request.url).pathname.endsWith("/envelope")) {
      caches.push(init?.cache);
      return new Response(init?.cache === "no-cache" ? envelope : "first envelope");
    }
    return desk.fetch(input, init);
  };
  const { client, signer } = setup({ fetch: fetcher }, desk);
  const { task } = await client.hireJob(jobOf(signer.address));
  Object.assign(desk.tasks.get(task.id)!, { state: "paid", sealed: null, visibility: "public", report: `https://desk.test/v1/tasks/${task.id}/report`, envelope: `https://desk.test/v1/tasks/${task.id}/envelope` });
  desk.tamper.intercept = (request) => new URL(request.url).pathname.endsWith("/report") ? new Response("{}") : null;
  assert.equal((await client.readRaw(task.id)).envelopeRaw, "first envelope");
  envelope = "revised envelope";
  assert.equal((await client.readRaw(task.id)).envelopeRaw, "revised envelope");
  assert.deepEqual(caches, ["no-cache", "no-cache"]);
});

test("a metered run signs the ceiling, checks the rate, and refuses an unrequested pricing mode", async () => {
  const env = { SA_PRICE_RUN_MINUTE: "0.100001" };
  const { desk, signer, client } = setup({}, fakeDesk({ env }));
  const request = { ...runOf(signer.address), minutes: 10 };
  await assert.rejects(client.commissionRun(request, { maxPrice: "1" }), OverLimit);
  assert.equal(signer.signed.length, 0);
  const { hire } = await client.commissionRun(request, { maxPrice: "1.00001" });
  assert.equal(hire.quote.terms.price.amount, "1000010");
  assert.equal(desk.payments[0]!.authorization.value, "1000010");
  assert.equal(client.spent(), 1_000_010n);
  for (const rate of ["100000", null]) {
    const d = fakeDesk({ env });
    d.tamper.config = (c) => ({ ...c, runMeter: rate && { perMinute: rate, minMinutes: 7, maxMinutes: 120 } });
    const buyer = setup({}, d);
    await assert.rejects(buyer.client.commissionRun({ ...runOf(buyer.signer.address), minutes: 10 }), (e: unknown) => e instanceof CheckFailed && e.check === "price");
    assert.equal(buyer.signer.signed.length, 0);
  }
  for (const minutes of [undefined, 11]) {
    const buyer = setup({}, fakeDesk({ env }));
    const saved = await buyer.client.quote({ ...runOf(buyer.signer.address), minutes: 10 });
    const asked = { ...runOf(buyer.signer.address), minutes };
    const resume: Hire = { product: "run", request: asked, quote: saved, signature: null, taskId: null, jobId: null, funded: null };
    await assert.rejects(buyer.client.commissionRun(asked, { resume }), (e: unknown) => e instanceof CheckFailed && e.check === "price");
    assert.equal(buyer.signer.signed.length, 0);
  }
});
