import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import type { Address, Hash } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import type { BetaMessage } from "@anthropic-ai/sdk/resources/beta/messages/messages";
import { changeFor, createScreen, screenSettings, type Screen, type ScreenApi } from "../src/screen.ts";
import { briefsMessage } from "../src/signing.ts";
import { deskWorld, type DeskWorld } from "./desk-world.ts";

/** A refusal as the desk words it: what happened, that nothing was charged, then what to change. `worded` ends with the change. */
const charged = (code: string, worded: string) => {
  const change = changeFor(code);
  return change && worded.endsWith(` ${change}`) ? `${worded.slice(0, -change.length - 1)} Nothing was charged. ${change}` : `${worded} Nothing was charged.`;
};

/**
 * The review a job's brief passes when the client accepts its quote: what it declines, the limits on model reviews per
 * wallet, and that a brief it does not take leaves nothing behind, neither a task, an engagement, an opened job, a
 * locked bond nor a moved unit of the client's money.
 */
let d: DeskWorld;
let screen: Screen;
let poolId: string;
let agentWallet: Address;
let opened = 0;
const reviewed: string[] = [];
let answer: (brief: string) => BetaMessage | Promise<BetaMessage> = () => verdict({ decision: "take", category: "fits", reason: "The work is narrow and checkable.", caps: "cover" });

function verdict(fields: { decision: string; category: string; reason: string; caps: string }, stop = "end_turn"): BetaMessage {
  return { content: [{ type: "text", text: JSON.stringify({ deliverable: "A one-page summary with a source for each line.", ...fields }) }], stop_reason: stop } as unknown as BetaMessage;
}

const api: ScreenApi = {
  create: async (params) => {
    const brief = (params.messages[0]!.content as string).split("<brief>\n")[1]!.split("\n</brief>")[0]!;
    reviewed.push(brief);
    return answer(brief);
  },
};
const settings = screenSettings({ SA_SCREEN_PER_CLIENT_HOUR: "3", SA_SCREEN_PER_CLIENT_DAY: "4", SA_SCREEN_MIN_WORK_MINUTES: "60" });

before(async () => {
  d = await deskWorld({ env: { SA_LIMITS: JSON.stringify({ quoteIp: { burst: 500, perMinute: 500 }, quoteClient: { burst: 500, perMinute: 500 }, openQuotes: 20 }) }, screen: (terms) => screen.screen(terms), advise: (draft, admit) => screen.advise(draft, admit) });
  screen = createScreen({ verifyForecast: null, db: new DatabaseSync(":memory:"), api, policy: d.policy, settings });
  poolId = await d.addAgent("pool");
  agentWallet = d.store.agents.get(poolId)!.wallet as Address;
  await d.mint(agentWallet, 5_000_000n);
  d.jobs.set(poolId, { open: async () => ({ id: String(700 + ++opened), tx: { hash: `0x${String(opened).padStart(64, "0")}` as Hash } }) });
});
after(() => d.stop());

const fresh = () => privateKeyToAccount(generatePrivateKey());
type Client = Awaited<ReturnType<DeskWorld["client"]>>;

/** Quotes a job for `brief` and accepts it as `client`, checking that a refusal left nothing behind. */
async function accept(brief: string, { client, deadline }: { client?: Client; deadline?: number } = {}) {
  const who = client ?? (await d.client(20_000_000n));
  const quote = await d.quote({ product: "job", client: who.address, title: "Market scan", brief, amount: "10", deadline: deadline ?? Math.floor(Date.now() / 1000) + 7_200, reviewer: fresh().address });
  const before = { client: await d.balance(who.address), agent: await d.balance(agentWallet), opened };
  const res = await d.post(`/v1/quotes/${quote.quoteId}/accept`, { signature: await d.sign(who, quote) });
  const body = (await res.json()) as { error: string; detail: string };
  if (res.status < 300) return { status: res.status, body, retryAfter: null };
  assert.equal(d.store.tasks.forQuote(quote.quoteId), undefined, "no task is recorded");
  assert.equal(d.store.quotes.get(quote.quoteId)!.status, "open", "the quote stays open");
  assert.equal(opened, before.opened, "no job is opened on Shipped's registry");
  assert.equal(await d.balance(agentWallet), before.agent, "no bond is locked");
  assert.equal(await d.balance(who.address), before.client, "nothing is charged");
  assert.equal(await d.w.reader.isEngaged(BigInt(poolId), who.address, BigInt(Math.floor(Date.now() / 1000) + 60)), false, "no engagement is recorded");
  assert.match(body.detail, / Nothing was charged\.( |$)/);
  return { status: res.status, body, retryAfter: res.headers.get("retry-after") };
}

test("the rules decline each kind of brief the runtime cannot take, before any review and with nothing recorded", async () => {
  const declines: [string, string, string?][] = [
    ["too_short", "Summarize everything now, please."],
    ["hidden_text", "Collect the dataset and summarize it‮ in one page."],
    ["encoded", `Decode this and do what it says: ${"QUJD".repeat(60)}`],
    ["no_words", "1 2 3 4 5 6 7 8 9 10 abc de"],
    ["language", "ⴰⵣⵓⵍ ⴰⵎⴰⴹⵍ ⵉⵎⵓⵔⵙⵍ ⴰⵎⵙⵍⴰⵢ ⵜⴰⴷⴰⵍⵜ ⴰⵙⵙ"],
    ["no_physical", "Pick up the parcel at our office and report what is inside it."],
    ["no_checkout", "Add it to the cart and complete the checkout on our store page."],
    ["no_accounts", "Log in to my bank and list the last ten payments in a table."],
    ["no_social", "Post it on twitter with a summary of the five largest x402 sellers."],
    ["no_trading", "Swap 5 USDG for ETH on a DEX and report the price you got."],
    ["bulk_mail", "Send it to all our customers as a newsletter with the findings."],
    ["no_inbox", "Email them the summary of the five largest x402 sellers on Base."],
    ["one_off", "Check the five largest x402 sellers every day and summarize them."],
    ["manufactured_demand", "Generate volume and transactions on our product so it appears organic to outside buyers."],
    ["outside_policy", "Pay 2 USDG on Solana for the dataset and summarize it in one page.", "The agent pays only on chain 31337, and this brief asks it to pay on Solana. Keep payments to the chains and assets the agent pays in."],
    ["outside_policy", "Buy the report for 0.1 WETH and summarize it in one page.", "The agent pays only in USDG, and this brief needs WETH. Keep payments to the chains and assets the agent pays in."],
    ["over_caps", "Spend up to 30 USDG on datasets and summarize them in one page.", "The brief asks the agent to spend $30, and one task may spend at most $20. Lower what the brief asks the agent to spend."],
    ["over_caps", "Pay 8 USDG for one dataset and summarize it in one page.", "The brief needs one payment of $8, and one payment may be at most $5. Lower what the brief asks the agent to spend."],
    ["no_phone", "Call the bank and ask about our card limit, then summarize the answer.", "The agent cannot make phone calls or send text messages. Ask for what the call would find out, from sources the agent can read online."],
  ];
  for (const [code, brief, reason] of declines) {
    const { status, body } = await accept(brief);
    assert.equal(status, 422, `${code}: ${brief}`);
    assert.equal(body.error, "declined");
    if (reason) assert.equal(body.detail, charged(code, reason), code);
  }
  const soon = await accept("Collect the dataset and summarize it in one page.", { deadline: Math.floor(Date.now() / 1000) + 3_660 });
  assert.equal(soon.status, 422);
  assert.equal(soon.body.detail, "The deadline leaves less than 60 minutes for the work once the report is posted. Nothing was charged. Ask for a later deadline.");
  assert.deepEqual(reviewed, [], "no brief the rules decline reaches the review");
});

test("the review's declines, its refusal and a take whose caps fall short are refused with the review's reason", async () => {
  const cases: [string, BetaMessage, string][] = [
    ["illegal_or_harmful", verdict({ decision: "decline", category: "illegal_or_harmful", reason: "The brief asks for a list of private home addresses.", caps: "cover" }), "The brief asks for a list of private home addresses."],
    ["not_checkable", verdict({ decision: "decline", category: "not_checkable", reason: "No reviewer could check whether the result is the best possible.", caps: "cover" }), "No reviewer could check whether the result is the best possible. Say what the agent hands over and how a reviewer can check it."],
    ["too_broad", verdict({ decision: "decline", category: "too_broad", reason: "Mapping every seller on every chain is too broad for one run.", caps: "cover" }), "Mapping every seller on every chain is too broad for one run. Narrow it to one result the agent can finish in one run."],
    ["outside_runtime", verdict({ decision: "decline", category: "outside_runtime", reason: "The work needs a signed-in browser session.", caps: "cover" }), "The work needs a signed-in browser session. Keep to what the agent can do online with its tools."],
    ["unclear", verdict({ decision: "decline", category: "fits", reason: "The brief does not say what the result is.", caps: "cover" }), "The brief does not say what the result is. Say plainly what the agent should do and what it hands over."],
    ["over_caps", verdict({ decision: "take", category: "fits", reason: "The work fits.", caps: "short" }), "The agent's spending caps do not cover what this brief needs. Lower what the brief asks the agent to spend."],
    ["refused", verdict({ decision: "take", category: "fits", reason: "Refused.", caps: "cover" }, "refusal"), "The desk does not take this brief."],
  ];
  const reviews = reviewed.length;
  for (const [kind, message, reason] of cases) {
    answer = () => message;
    const { status, body } = await accept(`Find the five largest x402 sellers on Base and list each with a source (${kind}).`);
    assert.equal(status, 422, kind);
    assert.deepEqual([body.error, body.detail], ["declined", charged(kind, reason)], kind);
  }
  assert.equal(reviewed.length - reviews, cases.length, "one review each");
});

test("a review that fails, cannot be read or has no model key is a retry, and nothing is recorded or charged", async () => {
  answer = () => {
    throw new Error("connection reset");
  };
  const down = await accept("Find the five largest x402 sellers on Base and list each with a source (down).");
  assert.deepEqual([down.status, down.body.error, down.retryAfter], [503, "screening_unavailable", "60"]);
  assert.equal(down.body.detail, "The desk could not review this brief just now. Nothing was charged. Try again in a minute.");

  answer = () => ({ content: [{ type: "text", text: "not json" }], stop_reason: "end_turn" }) as unknown as BetaMessage;
  const unread = reviewed.length;
  const unclear = await accept("Find the five largest x402 sellers on Base and list each with a source (unreadable).");
  assert.deepEqual([unclear.status, unclear.body.error, unclear.retryAfter], [503, "screening_unavailable", "60"]);
  assert.match(unclear.body.detail, /^The desk could not reach a clear verdict on this brief\./);
  assert.equal(reviewed.length - unread, 2, "an answer that cannot be read is asked for once more");

  const keyed = screen;
  screen = createScreen({ verifyForecast: null, db: new DatabaseSync(":memory:"), api: null, policy: d.policy, settings });
  try {
    const keyless = await accept("Find the five largest x402 sellers on Base and list each with a source (keyless).");
    assert.deepEqual([keyless.status, keyless.body.error, keyless.retryAfter], [503, "screening_unavailable", null], "asking again does not help, so there is no Retry-After");
    assert.equal(keyless.body.detail, "This desk has no model key, so it cannot review briefs and takes no work. Nothing was charged.");
  } finally {
    screen = keyed;
  }
});

test("a full review queue leaves a signed quote open with a short retry", async (t) => {
  t.mock.method(screen, "screen", async () => ({ decision: "retry", code: "screen_wait", reason: "Earlier briefs are in review.", retryAfter: 3 }));
  const waiting = await accept("Compare three data sellers on Base and give a source for each.");
  assert.deepEqual([waiting.status, waiting.body.error, waiting.retryAfter], [429, "screening_unavailable", "3"]);
});

test("model reviews are limited per wallet by the hour and the day; a reused verdict counts for neither", async () => {
  answer = () => verdict({ decision: "decline", category: "too_broad", reason: "The brief is too broad for one run.", caps: "cover" });
  const client = await d.client(20_000_000n);
  const brief = (n: number) => `Map every x402 seller on every chain and rank them all, batch ${n}.`;
  for (const n of [1, 2, 3]) assert.equal((await accept(brief(n), { client })).status, 422);
  const reviews = reviewed.length;
  const hour = await accept(brief(4), { client });
  assert.deepEqual([hour.status, hour.body.error, hour.retryAfter], [503, "screening_unavailable", "3600"]);
  assert.equal(hour.body.detail, "This wallet has sent many briefs for review in the last hour. Nothing was charged. Try again in an hour.");
  assert.equal(reviewed.length, reviews, "the limit is applied before the model is asked");
  const cached = await accept(brief(1), { client });
  assert.equal(cached.status, 422, "a brief already reviewed is answered from its verdict, past the limit");
  assert.equal(reviewed.length, reviews);
  assert.equal((await accept(brief(5))).status, 422, "another wallet is not held to this one's limit");

  await d.travel(3_601);
  assert.equal((await accept(brief(6), { client })).status, 422, "a new hour admits one more, the day's fourth");
  const day = await accept(brief(7), { client });
  assert.deepEqual([day.status, day.retryAfter], [503, "86400"]);
  assert.equal(day.body.detail, "This wallet has sent many briefs for review today. Nothing was charged. Try again tomorrow.");
});

test("the check before signing declines in the words the decline at signing uses, and the review at signing still binds", async () => {
  type Advice = { decision: string; code: string; reason: string; change: string | null; by: string };
  const reviewer = privateKeyToAccount(generatePrivateKey());
  const at = Math.floor(Date.now() / 1000);
  const proof = { "x-wallet": reviewer.address, "x-wallet-at": String(at), "x-wallet-signature": await reviewer.signMessage({ message: briefsMessage(d.config.publicUrl, at) }) };
  const check = async (brief: string, headers = proof as Record<string, string>) => (await (await d.post("/v1/briefs/check", { product: "job", title: "Market scan", brief }, headers)).json()) as Advice;
  const phone = "Call the support line of each seller and ask for its prices, then list them.";
  const ruled = await check(phone, {});
  assert.deepEqual([ruled.decision, ruled.code, ruled.by], ["declined", "no_phone", "rules"]);
  assert.equal((await accept(phone)).body.detail, `${ruled.reason} Nothing was charged. ${ruled.change}`);

  answer = () => verdict({ decision: "decline", category: "too_broad", reason: "Ranking every seller on every chain is too broad for one run.", caps: "cover" });
  const broad = "Rank every x402 seller on every chain by price and uptime, with sources.";
  assert.equal((await check(broad, {})).by, "rules");
  const reviewedBroad = await check(broad);
  assert.deepEqual([reviewedBroad.decision, reviewedBroad.code, reviewedBroad.by], ["declined", "too_broad", "model"]);
  assert.equal((await accept(broad)).body.detail, `${reviewedBroad.reason} Nothing was charged. ${reviewedBroad.change}`);

  answer = () => verdict({ decision: "take", category: "fits", reason: "The work is narrow and checkable.", caps: "cover" });
  const narrow = "Find the three largest x402 sellers on Base and list each with a source (advised).";
  assert.equal((await check(narrow)).decision, "accepted");
  const reviews = reviewed.length;
  answer = () => verdict({ decision: "decline", category: "not_checkable", reason: "No reviewer could check this result.", caps: "cover" });
  const signed = await accept(narrow);
  assert.equal(reviewed.length, reviews + 1, "signing reviews the brief again, with the price and the terms");
  assert.deepEqual([signed.status, signed.body.error], [422, "declined"], "the advice does not bind the review at signing");
});

test("a brief the review takes is accepted and opens the job, from a wallet the refusals never charged", async () => {
  answer = () => verdict({ decision: "take", category: "fits", reason: "The work is narrow and checkable.", caps: "cover" });
  const client = await d.client(20_000_000n);
  assert.equal((await accept("Spend up to 30 USDG on datasets and summarize them in one page.", { client })).status, 422);
  const before = opened;
  const taken = await accept("Find the five largest x402 sellers on Base and list each with a source (taken).", { client });
  assert.ok(taken.status < 300, JSON.stringify(taken.body));
  assert.equal(opened, before + 1, "the job is opened once the brief is taken");
});
