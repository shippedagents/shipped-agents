import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { Hono, type Context } from "hono";
import type { BetaMessage } from "@anthropic-ai/sdk/resources/beta/messages/messages";
import { USDG } from "../src/chain.ts";
import { generatePrivateKey, privateKeyToAccount, type PrivateKeyAccount } from "viem/accounts";
import { verifyMessage, type Address, type Hex } from "viem";
import { partyOf, verifier } from "../src/access.ts";
import { mountBriefs, type BriefAccess } from "../src/briefs.ts";
import { DEFAULT_LIMITS, type Limits } from "../src/config.ts";
import { DeskError } from "../src/errors.ts";
import { limiter } from "../src/limits.ts";
import type { Policy } from "../src/policy.ts";
import { createScreen, type Advice, type ScreenApi } from "../src/screen.ts";
import { BRIEF_WINDOW, briefsMessage, hiresMessage, inviteMessage, readMessage, seatReadMessage, SESSION_HOURS, sessionMessage } from "../src/signing.ts";

const policy: Policy = { rules: [{ chainId: 4663, asset: USDG, symbol: "USDG", decimals: 6, perPayment: 5_000_000n, perJob: 20_000_000n, perDay: 50_000_000n }], blocked: [] };
const BRIEF = "Compare the three cheapest x402 data sellers for token prices on Base and report their prices, uptime and response format, with links.";
const DESK = "https://desk.example";
const NOW = 1_764_400_000;
const INVITED = privateKeyToAccount(generatePrivateKey());
const WALLET = INVITED.address.toLowerCase();

const take = (over: Record<string, unknown> = {}) => ({ content: [{ type: "text", text: JSON.stringify({ decision: "take", category: "fits", reason: "The brief asks for a short comparison with sources, which a reviewer can check.", deliverable: "A table of three sellers with price, uptime and format, each with a link.", caps: "cover", ...over }) }], stop_reason: "end_turn" }) as unknown as BetaMessage;

/** The route on its own, with the desk's error shape, a real limiter and a screen whose model is a stub. */
function desk({ api = "model" as "model" | "keyless" | "scripted", limits = {} as Partial<Limits>, reply = (_brief: string): BetaMessage | Promise<BetaMessage> => take(), privateBeta = null as BriefAccess | null } = {}) {
  const db = new DatabaseSync(":memory:");
  let clock = 1_764_400_000;
  const reviewed: string[] = [];
  const model: ScreenApi = {
    create: async (params) => {
      const brief = (params.messages[0]!.content as string).split("<brief>\n")[1]!.split("\n</brief>")[0]!;
      reviewed.push(params.messages[0]!.content as string);
      return reply(brief);
    },
  };
  const screen = createScreen({ verifyForecast: null, db, api: api === "model" ? model : null, policy, scripted: api === "scripted", now: () => clock });
  const app = new Hono();
  app.onError((error, c) => (error instanceof DeskError ? c.json({ error: error.code, detail: error.message }, error.status as 400) : c.json({ error: "internal" }, 500)));
  const callerOf = (c: Context) => c.req.header("x-test-ip") ?? "203.0.113.7";
  mountBriefs(app, { advise: screen.advise, limits: limiter(db, () => clock), buckets: { ...DEFAULT_LIMITS, ...limits }, callerOf, access: privateBeta ?? beta({ invited: null }), pricing: { prices: { jobMin: 1_000_000n, jobMax: 1_500_000_000n, run: 1_500_000_000n, seat: 3_000_000n }, workerBondBps: 1_000 } });
  const check = async (body: unknown, ip = "203.0.113.7", headers?: Record<string, string>) => {
    const auth = headers ?? (privateBeta ? {} : await proof(INVITED, briefsMessage(DESK, NOW)));
    const res = await app.request("/v1/briefs/check", { method: "POST", headers: { "content-type": "application/json", "x-test-ip": ip, ...auth }, body: typeof body === "string" ? body : JSON.stringify(body) });
    return { status: res.status, body: (await res.json()) as Advice & { error?: string; detail?: string } };
  };
  return { check, reviewed, db, later: (seconds: number) => (clock += seconds) };
}

const job = (brief = BRIEF, over: Record<string, unknown> = {}) => ({ product: "job", title: "Price feed comparison", brief, ...over });

test("a brief the fixed rules decline gets the reason and what to change, and never reaches the model", async () => {
  const d = desk();
  const short = await d.check(job("Summarize everything now, please."));
  assert.equal(short.status, 200);
  assert.deepEqual(short.body, { decision: "declined", code: "too_short", reason: "The brief is too short to say what the agent should deliver.", change: "Describe the result in a sentence or two.", deliverable: null, by: "rules", complete: true, unreviewed: null });
  const phone = await d.check(job("Call the bank and ask about our card limit, then summarize the answer."));
  assert.deepEqual([phone.body.code, phone.body.reason, phone.body.change], ["no_phone", "The agent cannot make phone calls or send text messages.", "Ask for what the call would find out, from sources the agent can read online."]);
  const weekly = await d.check({ product: "run", docsUrl: "https://docs.example.com/start", brief: "Check the five largest x402 sellers every day and summarize them." });
  assert.deepEqual([weekly.body.code, weekly.body.change], ["one_off", 'Ask for one result by one deadline, and name the period it covers, such as "daily closes for October 2026". Standing work is what a seat is for.']);
  assert.equal((await d.check({ product: "seat", brief: "Check the five largest x402 sellers every day and summarize them." })).body.decision, "accepted", "a seat takes standing work");
  assert.equal(d.reviewed.length, 1, "only the seat's brief, which the rules pass, was reviewed");
});

test("a hire in parts read in pieces is complete only when the model read every piece", async () => {
  const d = desk({ limits: { briefClient: { burst: 1, perMinute: 0.001 } } });
  const long = (n: number) => ({ amount: "10", title: `Section ${n}`, brief: "Collect and cite the figures for this market. ".repeat(30).slice(0, 1400) });
  const res = await d.check(job(BRIEF, { amount: "100", parts: Array.from({ length: 10 }, (_, i) => long(i + 1)) }));
  assert.equal(res.status, 200);
  assert.equal(d.reviewed.length, 1, "the wallet's one review went to the first piece");
  assert.deepEqual([res.body.decision, res.body.by, res.body.complete, res.body.unreviewed?.code], ["accepted", "rules", false, "check_limit"], "a later piece the rules alone read leaves the hire's review incomplete");
});

test("money a brief names at the job's own price or bond is not a purchase; money it asks the agent to spend is held to the caps", async () => {
  const d = desk({ api: "scripted" });
  const priced = "We pay 1,500 USDG for this report: compare the three cheapest x402 data sellers for token prices on Base, with links.";
  assert.deepEqual([(await d.check(job(priced, { amount: "1500" }))).body.decision, (await d.check(job(priced, { amount: "1500" }))).body.code], ["accepted", "rules_passed"], "the job's own price");
  assert.equal((await d.check(job("You post a 150 USDG bond, and then compare the three cheapest x402 data sellers for token prices on Base, with links.", { amount: "1500" }))).body.decision, "accepted", "the job's own bond, a tenth of its price");
  assert.equal((await d.check({ product: "run", docsUrl: "https://docs.example.com/start", brief: "We pay 1,500 USDG for this run: follow the quickstart and note where a new customer gets stuck." })).body.decision, "accepted", "a run's price is the desk's");
  const unpriced = await d.check(job(priced));
  assert.deepEqual([unpriced.body.code, unpriced.body.reason], ["over_caps", "The brief asks the agent to spend $1500, and one task may spend at most $20."], "without the price the check cannot tell it from a purchase");
  const buy = await d.check(job("Buy the 100 USDG price dataset from the cheapest x402 data seller and report what it holds, with links.", { amount: "1500" }));
  assert.deepEqual([buy.body.code, buy.body.reason], ["over_caps", "The brief asks the agent to spend $100, and one task may spend at most $20."], "a purchase above the caps is still declined on a four-figure job");
});

test("a brief the rules pass is reviewed once, and the answer says what the agent would deliver", async () => {
  const d = desk();
  const first = await d.check({ ...job(), client: WALLET });
  assert.deepEqual(first.body, { decision: "accepted", code: "taken", reason: "The brief asks for a short comparison with sources, which a reviewer can check.", change: null, deliverable: "A table of three sellers with price, uptime and format, each with a link.", by: "model", complete: true, unreviewed: null });
  const content = d.reviewed[0]!;
  assert.match(content, /^Product: job\nTitle: Price feed comparison\n/);
  assert.doesNotMatch(content, /^Price:/m, "a draft has no price yet");
  assert.equal((await d.check({ ...job(), client: WALLET })).body.deliverable, first.body.deliverable);
  assert.equal(d.reviewed.length, 1, "the same draft within ten minutes costs no second review");
  d.later(601);
  await d.check(job());
  assert.equal(d.reviewed.length, 2, "after ten minutes it is reviewed again");
  const run = await d.check({ product: "run", docsUrl: "https://docs.example.com/start", brief: "Sign up from the docs, make a first paid call, and note every place a new customer would get stuck." });
  assert.equal(run.body.decision, "accepted");
  assert.match(d.reviewed[2]!, /^Product: commissioned run\nTitle: Commissioned run of docs\.example\.com\nThe client's product docs: https:\/\/docs\.example\.com\/start\n/);
});

const beta = (over: Partial<BriefAccess> = {}): BriefAccess => ({ invited: (wallet) => wallet === INVITED.address.toLowerCase(), requestAccessUrl: "https://shippedagents.com/access", desk: DESK, signedBy: (address, message, signature) => verifyMessage({ address, message, signature }), now: () => NOW, ...over });
const proof = async (account: PrivateKeyAccount, message: string, at = NOW) => ({ "x-wallet": account.address, "x-wallet-at": String(at), "x-wallet-signature": await account.signMessage({ message }) });

test("while the desk is invite only, the model reads a brief only for an invited wallet that signed for it within the hour; anyone else gets the fixed rules and uses up nothing", async () => {
  const d = desk({ privateBeta: beta(), limits: { briefAll: { burst: 2, perMinute: 0.001 } } });
  const stranger = privateKeyToAccount(generatePrivateKey());
  const notInvited = { code: "not_invited", reason: "Shipped Agents is in private beta, so only the desk's fixed rules read briefs from wallets not on its invite list. Request access at https://shippedagents.com/access.", retryAfter: null };
  for (const [body, headers] of [[job(), {}], [{ ...job(), client: stranger.address }, {}], [{ ...job(), client: stranger.address }, await proof(stranger, briefsMessage(DESK, NOW))]] as const) {
    const answer = await d.check(body, "203.0.113.7", headers);
    assert.deepEqual([answer.status, answer.body.by, answer.body.complete, answer.body.unreviewed], [200, "rules", false, notInvited]);
  }

  // Naming an invited address is not enough: it is public on chain and at /v1/invites/check.
  const named = { ...job(), client: INVITED.address };
  const signed = await proof(INVITED, briefsMessage(DESK, NOW));
  const tries: [string, Record<string, string>][] = [
    ["no proof", {}],
    ["a malformed proof", { "x-wallet": INVITED.address, "x-wallet-at": "soon", "x-wallet-signature": "0x12" }],
    ["another wallet's signature", { ...(await proof(stranger, briefsMessage(DESK, NOW))), "x-wallet": INVITED.address }],
    ["a signature for another desk", await proof(INVITED, briefsMessage("https://other.example", NOW))],
    ["a signature over an hour old", await proof(INVITED, briefsMessage(DESK, NOW - BRIEF_WINDOW - 1), NOW - BRIEF_WINDOW - 1)],
    ["a signature from the future", await proof(INVITED, briefsMessage(DESK, NOW + 301), NOW + 301)],
    ["a read proof for a task", await proof(INVITED, readMessage("6f9619ff-8b86-4011-b42d-00c04fc964ff", DESK, NOW))],
    ["a read proof for a seat", await proof(INVITED, seatReadMessage("7", DESK, NOW))],
    ["a seat's read session", await proof(INVITED, sessionMessage("7", DESK, SESSION_HOURS, NOW, "n".repeat(16)))],
    ["a list of hires", await proof(INVITED, hiresMessage(INVITED.address, DESK, NOW, "n".repeat(16)))],
    ["an invite redemption", await proof(INVITED, inviteMessage("0123456789ABCDEFGHJKMNPQRS", DESK, NOW))],
    ["the client's proof with someone else named", { ...signed }],
  ];
  for (const [what, headers] of tries) {
    const answer = await d.check(what.startsWith("the client's proof") ? { ...job(), client: stranger.address } : named, "203.0.113.7", headers);
    assert.equal(answer.status, 200, `${what}: drafting is never refused`);
    assert.equal(answer.body.by, "rules", what);
    assert.equal(answer.body.unreviewed?.code, what.startsWith("the client's proof") ? "not_invited" : "unsigned", what);
  }
  const unsigned = await d.check(named);
  assert.equal(unsigned.body.unreviewed?.reason, `A full review needs this invited wallet's signature, so only the fixed rules read the brief. Sign the four lines "Shipped Agents", "Review briefs for one hour", "Desk ${DESK}" and "At <unix seconds>" with it (personal_sign), and send X-Wallet, X-Wallet-At and X-Wallet-Signature with each check for the hour.`);
  assert.equal(d.reviewed.length, 0, "the model read none of them");

  const first = await d.check(named, "203.0.113.7", signed);
  assert.deepEqual([first.body.by, first.body.unreviewed], ["model", null], "the desk's reviews were still there for the invited wallet");
  const later = await d.check({ product: "job", title: "Price feed comparison", brief: `${BRIEF} Second draft.` }, "203.0.113.7", await proof(INVITED, briefsMessage(DESK, NOW - BRIEF_WINDOW + 60), NOW - BRIEF_WINDOW + 60));
  assert.equal(later.body.by, "model", "one signature serves every check for the hour, with or without client in the body");
  assert.equal(d.reviewed.length, 2);
});

test("the brief check takes a signature as the desk's other signed requests do: another 65-byte form of a wallet's signature gets the fixed rules as unsigned, a contract wallet's own is accepted", async () => {
  const at = { "x-wallet-at": String(NOW) };
  const plain = { getCode: async () => "0x" as const, verifyMessage: async () => false };
  const d = desk({ privateBeta: beta({ signedBy: (address, message, signature) => verifier(plain)({ address, message, signature }) }) });
  const named = { ...job(), client: INVITED.address };
  const signature = await INVITED.signMessage({ message: briefsMessage(DESK, NOW) });
  const r = signature.slice(2, 66);
  const s = BigInt(`0x${signature.slice(66, 130)}`);
  const v = parseInt(signature.slice(130), 16);
  const N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;
  const forms: [string, string][] = [
    ["v as 0 or 1", `0x${r}${s.toString(16).padStart(64, "0")}${(v - 27).toString(16).padStart(2, "0")}`],
    ["the high-s twin", `0x${r}${(N - s).toString(16).padStart(64, "0")}${(v === 27 ? 28 : 27).toString(16)}`],
  ];
  for (const [what, other] of forms) {
    assert.equal(await verifyMessage({ address: INVITED.address, message: briefsMessage(DESK, NOW), signature: other as Hex }), true, `${what} recovers to the wallet`);
    const answer = await d.check(named, "203.0.113.7", { "x-wallet": INVITED.address, ...at, "x-wallet-signature": other });
    assert.deepEqual([answer.status, answer.body.by, answer.body.unreviewed?.code, answer.body.unreviewed?.retryAfter], [200, "rules", "unsigned", null], `${what}: refused like a wrong signature, not "ask again in a minute"`);
  }
  assert.equal((await d.check(named, "203.0.113.7", { "x-wallet": INVITED.address, ...at, "x-wallet-signature": signature })).body.by, "model", "the form wallets return");

  // A contract wallet signs in its own form, and the chain says whether it is the account's (ERC-1271).
  const contract: Address = "0x00000000000000000000000000000000000000a1";
  const own = `0x${"12".repeat(65)}` as Hex;
  let up = true;
  const asked: string[] = [];
  const chain = {
    getCode: async () => "0x6080" as const,
    verifyMessage: async ({ message, signature: sent }: { message: string; signature: Hex }) => (up ? (asked.push(message), message === briefsMessage(DESK, NOW) && sent === own) : Promise.reject(new Error("fetch failed"))),
  };
  const account = desk({ privateBeta: beta({ invited: (wallet) => wallet === contract, signedBy: (address, message, sent) => verifier(chain as never)({ address, message, signature: sent }) }) });
  const headers = { "x-wallet": contract, ...at, "x-wallet-signature": own };
  assert.equal((await account.check({ ...job(), client: contract }, "203.0.113.7", headers)).body.by, "model", "accepted through the chain");
  assert.deepEqual(asked, [briefsMessage(DESK, NOW)]);
  assert.equal((await account.check({ ...job(`${BRIEF} Once more.`), client: contract }, "203.0.113.7", { ...headers, "x-wallet-signature": `0x${"34".repeat(65)}` })).body.unreviewed?.code, "unsigned", "the chain refuses another signature");
  up = false;
  const down = await account.check({ ...job(`${BRIEF} Again.`), client: contract }, "203.0.113.7", headers);
  assert.deepEqual([down.body.by, down.body.unreviewed?.code, down.body.unreviewed?.retryAfter], ["rules", "review_unavailable", 60], "only a chain that cannot be read is worth asking again for");
});

test("a brief signature is not a read proof: the task's report refuses it", async () => {
  const taskId = "6f9619ff-8b86-4011-b42d-00c04fc964ff";
  const reads = { getCode: async () => "0x" as const, verifyMessage: async () => false };
  const read = (headers: Record<string, string>) => partyOf(reads as never, { taskId, desk: DESK, parties: [INVITED.address], headers: new Headers(headers), now: NOW });
  assert.equal(await read(await proof(INVITED, readMessage(taskId, DESK, NOW))), INVITED.address);
  await assert.rejects(read(await proof(INVITED, briefsMessage(DESK, NOW))), (e: DeskError) => e.code === "bad_signature");
});

test("on a public desk only a wallet's own valid proof can spend a review, with or without a named client", async () => {
  const d = desk({ limits: { briefAll: { burst: 1, perMinute: 0.001 } } });
  const stranger = privateKeyToAccount(generatePrivateKey());
  const signed = await proof(stranger, briefsMessage(DESK, NOW));
  const named = job(BRIEF, { client: WALLET });
  for (const [body, headers] of [
    [job(), {}],
    [named, {}],
    [named, { "x-wallet": "nobody", "x-wallet-at": "soon", "x-wallet-signature": "0x12" }],
    [named, signed],
    [job(), await proof(stranger, briefsMessage("https://other.example", NOW))],
    [job(), await proof(stranger, briefsMessage(DESK, NOW - BRIEF_WINDOW - 1), NOW - BRIEF_WINDOW - 1)],
  ] as const) {
    const { status, body: answer } = await d.check(body, undefined, headers);
    assert.deepEqual([status, answer.by, answer.complete, answer.unreviewed?.code], [200, "rules", false, "unsigned"]);
    assert.doesNotMatch(answer.unreviewed!.reason, /invited/);
  }
  assert.equal((await d.check(job("Summarize everything now, please."), undefined, {})).body.code, "too_short");
  assert.equal(d.reviewed.length, 0);
  assert.deepEqual(d.db.prepare("select key from rate_buckets").all(), []);
  assert.equal((await d.check(job(), undefined, signed)).body.by, "model");
  assert.equal((await d.check(job(BRIEF, { client: stranger.address }), undefined, signed)).body.by, "model");
  assert.equal(d.reviewed.length, 1);
});

test("a draft review stays with the wallet that signed for it", async () => {
  const d = desk();
  const other = privateKeyToAccount(generatePrivateKey());
  const signed = await proof(other, briefsMessage(DESK, NOW));
  await d.check(job());
  await d.check(job(), undefined, signed);
  await d.check(job(BRIEF, { client: other.address }), undefined, signed);
  assert.equal(d.reviewed.length, 2);
  assert.ok(d.reviewed.every((prompt) => !prompt.toLowerCase().includes(other.address.toLowerCase())));
});

test("guests cannot join a running review or read its cached answer on either desk", async () => {
  for (const privateBeta of [null, beta()]) {
    const started = Promise.withResolvers<void>();
    const pending = Promise.withResolvers<BetaMessage>();
    const d = desk({ privateBeta, reply: () => { started.resolve(); return pending.promise; } });
    const signed = d.check(job(), undefined, await proof(INVITED, briefsMessage(DESK, NOW)));
    await started.promise;
    const guest = d.check(job(), undefined, {});
    await new Promise((resolve) => setImmediate(resolve));
    pending.resolve(take());
    assert.equal((await signed).body.by, "model");
    for (const { body } of [await guest, await d.check(job(), undefined, {})]) {
      assert.deepEqual([body.by, body.complete, body.deliverable, body.unreviewed?.code], ["rules", false, null, privateBeta ? "not_invited" : "unsigned"]);
    }
    assert.equal(d.reviewed.length, 1);
  }
});

test("nothing is recorded against the client: no quote, no kept verdict, no call against the reviews signing allows", async () => {
  const d = desk();
  await d.check({ ...job(), client: WALLET });
  const count = (table: string) => Number((d.db.prepare(`select count(*) as n from ${table}`).get() as { n: number }).n);
  assert.deepEqual([count("screen_verdicts"), count("screen_calls")], [0, 0]);
  const keys = (d.db.prepare("select key from rate_buckets order by key").all() as { key: string }[]).map((r) => r.key);
  assert.deepEqual(keys, ["brief-all", `brief-client:${WALLET}`, "brief-ip:203.0.113.7"], "only the advice's own buckets move");
});

test("the model's decline names its category and what to change; a refusal has nothing to change", async () => {
  let answer = take({ decision: "decline", category: "too_broad", reason: "Mapping every seller on every chain is too broad for one run." });
  const d = desk({ reply: () => answer });
  const broad = await d.check(job());
  assert.deepEqual([broad.body.decision, broad.body.code, broad.body.reason, broad.body.change, broad.body.deliverable, broad.body.by], ["declined", "too_broad", "Mapping every seller on every chain is too broad for one run.", "Narrow it to one result the agent can finish in one run.", null, "model"]);
  answer = { content: [], stop_reason: "refusal" } as unknown as BetaMessage;
  const refused = await d.check(job(`${BRIEF} A second wording.`));
  assert.deepEqual([refused.body.code, refused.body.reason, refused.body.change], ["refused", "The desk does not take this brief.", null]);
});

test("a keyless desk answers from the fixed rules and says so; a scripted desk's rules are its whole review", async () => {
  const keyless = await desk({ api: "keyless" }).check(job());
  assert.deepEqual(keyless.body, { decision: "accepted", code: "rules_passed", reason: "The brief passes the desk's fixed rules.", change: null, deliverable: null, by: "rules", complete: false, unreviewed: { code: "no_model", reason: "This desk has no model key, so only its fixed rules read the brief. It takes no work until it has one.", retryAfter: null } });
  const scripted = await desk({ api: "scripted" }).check(job());
  assert.deepEqual([scripted.body.decision, scripted.body.by, scripted.body.complete, scripted.body.unreviewed?.code], ["accepted", "rules", true, "scripted"]);
  assert.equal((await desk({ api: "keyless" }).check(job("Call the bank and ask about our card limit, then summarize the answer."))).body.code, "no_phone", "the rules still decline");
});

test("a review that fails leaves the rules' answer, with when to ask again", async () => {
  const d = desk({ reply: () => Promise.reject(new Error("overloaded")) });
  const down = await d.check(job());
  assert.deepEqual([down.body.decision, down.body.complete, down.body.unreviewed], ["accepted", false, { code: "review_unavailable", reason: "The desk's review did not answer just now, so only the fixed rules read the brief. Ask again in a minute.", retryAfter: 60 }]);
  const unclear = desk({ reply: () => ({ content: [{ type: "text", text: "not json" }], stop_reason: "end_turn" }) as unknown as BetaMessage });
  assert.equal((await unclear.check(job())).body.unreviewed?.code, "review_unclear");
});

test("model reviews are limited per address, per wallet and for the whole desk; past a limit the rules answer alone", async () => {
  const variant = (n: number) => job(`${BRIEF} Variant ${n} of the brief.`);
  const byIp = desk({ limits: { briefIp: { burst: 2, perMinute: 0.2 } } });
  assert.equal((await byIp.check(variant(1))).body.by, "model");
  assert.equal((await byIp.check(variant(2))).body.by, "model");
  const third = await byIp.check(variant(3));
  assert.deepEqual([third.status, third.body.decision, third.body.by, third.body.complete], [200, "accepted", "rules", false]);
  assert.deepEqual(third.body.unreviewed, { code: "check_limit", reason: "This address has asked for many reviews in a short time, so only the fixed rules read the brief. Ask again in 5 minutes.", retryAfter: 300 });
  assert.equal((await byIp.check(variant(1))).body.by, "model", "a draft already reviewed is answered from memory, past the limit");
  assert.equal((await byIp.check(job("Call the bank and ask about our card limit, then summarize the answer."))).body.code, "no_phone", "the rules still decline past the limit");
  assert.equal((await byIp.check(variant(3), "198.51.100.9")).body.by, "model", "another address has its own bucket");
  byIp.later(300);
  assert.equal((await byIp.check(variant(4))).body.by, "model", "one review comes back every five minutes");
  assert.equal(byIp.reviewed.length, 4);

  const byWallet = desk({ limits: { briefClient: { burst: 1, perMinute: 0.2 } } });
  assert.equal((await byWallet.check({ ...variant(1), client: WALLET })).body.by, "model");
  const wallet = await byWallet.check({ ...variant(2), client: WALLET }, "198.51.100.9");
  assert.equal(wallet.body.unreviewed?.code, "check_limit");
  assert.match(wallet.body.unreviewed!.reason, /^This wallet has asked for many reviews/);
  assert.equal((await byWallet.check(variant(2), "198.51.100.9")).body.unreviewed?.code, "check_limit", "omitting client still charges the signed wallet");
  const other = privateKeyToAccount(generatePrivateKey());
  assert.equal((await byWallet.check(variant(2), "198.51.100.9", await proof(other, briefsMessage(DESK, NOW)))).body.by, "model", "another signing wallet has its own bucket");

  const all = desk({ limits: { briefAll: { burst: 1, perMinute: 1 } } });
  await all.check(variant(1));
  const busy = await all.check(variant(2), "198.51.100.9");
  assert.deepEqual(busy.body.unreviewed, { code: "checks_busy", reason: "The desk is reviewing many briefs right now, so only the fixed rules read this one. Ask again in a few minutes.", retryAfter: 60 });
});

test("each refusal has a code and says what to fix", async () => {
  const d = desk();
  const refused = async (body: unknown) => {
    const { status, body: b } = await d.check(body);
    return [status, b.error, b.detail];
  };
  assert.deepEqual(await refused("{"), [400, "bad_request", "The body is not JSON."]);
  assert.deepEqual(await refused({ product: "gig", brief: BRIEF }), [400, "bad_request", 'product: Set product to "job", "run" or "seat".']);
  assert.deepEqual(await refused({ product: "job", brief: BRIEF }), [400, "bad_request", "title: Send title as well."]);
  assert.deepEqual(await refused(job("Too short.")), [400, "bad_request", "brief: Write the brief in 20 to 1,500 characters."]);
  assert.deepEqual(await refused(job("x".repeat(1501))), [400, "bad_request", "brief: Write the brief in 20 to 1,500 characters."]);
  assert.deepEqual(await refused({ product: "run", docsUrl: "http://docs.example.com", brief: BRIEF }), [400, "bad_request", "docsUrl: Give the docs as an https URL."]);
  assert.deepEqual(await refused({ product: "run", docsUrl: "https://docs.example.com", brief: BRIEF, ownPayees: Array(21).fill(WALLET) }), [400, "bad_request", "ownPayees: List at most 20 payees."]);
  assert.deepEqual(await refused({ product: "run", docsUrl: "https://docs.example.com", brief: BRIEF, ownPayees: [WALLET], client: WALLET }), [400, "bad_payees", "List payees other than the client. The client's own address always counts as one of its payees."]);
  assert.deepEqual(await refused({ ...job(), client: "0x123" }), [400, "bad_request", "client: Expected an address: 0x and 40 hex characters."]);
  assert.deepEqual(await refused({ ...job(), deadline: 1_800_000_000 }), [400, "bad_request", 'body: Unrecognized key: "deadline"']);
  assert.deepEqual(await refused({ ...job(), amount: "ten" }), [400, "bad_request", 'amount: Give the price in USDG as a decimal string, such as "10" or "12.5".']);
  assert.equal(d.reviewed.length, 0);
});

test("the advice says which checks complete covers, since the deadline, the price and the skills wait for the terms", async () => {
  const { openapi } = await import("../src/openapi.ts");
  const doc = JSON.stringify(openapi({ publicUrl: "https://desk.example" }));
  assert.ok(doc.includes("True when the brief went through every check a draft can take: the fixed rules and, on a desk with a model, its review. The deadline, the price and the skills are reviewed with the terms at signing, and that review decides."));
  assert.ok(!doc.includes("every check the desk runs at signing"));
});
