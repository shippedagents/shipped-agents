import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { domainSeparator, keccak256, stringToBytes, type Address, type Hash } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { USDG } from "../src/chain.ts";
import { checkQuote, wordsOf } from "../src/client/checks.ts";
import { CheckFailed, createClient } from "../src/client.ts";
import { DEV_PRICES, loadConfig, publicView } from "../src/config.ts";
import { openInvites } from "../src/invites.ts";
import { buildQuote, quoteRequest } from "../src/quote.ts";
import { signingPins } from "../src/pinned/settings.ts";
import { deskWorld, type DeskWorld } from "./desk-world.ts";
import { fakeDesk, recording, REGISTRY } from "./fake-desk.ts";
import { signing } from "./pinned-world.ts";

// A desk that takes hires of at least 100 USDG, parts of at least 5, and lets invited wallets hire one private part.
const HIRES = { SA_PRICE_JOB_MIN: "5", SA_PRICE_JOB_MAX: "1000", SA_HIRE_MIN: "100", SA_HIRE_BOND_CAP: "10", SA_INVITED_SINGLE_JOBS: "1" };

let d: DeskWorld;
let held: string;
let free: string;
const payer = privateKeyToAccount(generatePrivateKey());
const stranger = privateKeyToAccount(generatePrivateKey());
const reviewer = privateKeyToAccount(generatePrivateKey()).address;

before(async () => {
  d = await deskWorld({ env: HIRES });
  held = await d.addAgent("pool");
  free = await d.addAgent("pool");
  openInvites(d.store.db).add(payer.address, "the commissioning client");
});
after(() => d.stop());

const job = (client: Address, over: Record<string, unknown> = {}) => ({ product: "job", client, title: "Weekly summary", brief: "Review this week's open items and sign the weekly summary from your own wallet.", amount: "5", deadline: Math.floor(Date.now() / 1000) + 7 * 86_400, reviewer, visibility: "parties", ...over });
const ask = async (body: Record<string, unknown>) => {
  const res = await d.post("/v1/quotes", body);
  return { status: res.status, json: (await res.json()) as Record<string, unknown> & { error?: string; quoteId: string; typedData: { message: Record<string, string> }; terms: { agentId: string; agentWallet: Address; price: { amount: string } }; private: Record<string, unknown> } };
};

test("an invited wallet hires one private part at the job minimum; anyone else, a public hire or a hire in parts still meets the hire minimum", async () => {
  const single = await ask(job(payer.address));
  assert.equal(single.status, 201, JSON.stringify(single.json));
  assert.equal(single.json.terms.price.amount, "5000000");
  for (const body of [job(stranger.address), job(payer.address, { visibility: "public" }), job(payer.address, { amount: "10", parts: [{ amount: "5" }, { amount: "5" }] })]) {
    const refused = await ask(body);
    assert.deepEqual([refused.status, refused.json.error], [400, "below_hire_minimum"], JSON.stringify(body).slice(0, 120));
  }
  // The prices are the desk's own, and hire.invited tells a client such a quote may come under the minimum.
  const config = (await (await d.request("/v1/config")).json()) as { hire: { min: string; invited?: true }; prices: { jobMin: string } };
  assert.deepEqual([config.hire.min, config.prices.jobMin, config.hire.invited], ["100000000", "5000000", true]);
  d.config.invitedSingleJobs = false;
  try {
    assert.equal((await ask(job(payer.address))).json.error, "below_hire_minimum");
    const off = (await (await d.request("/v1/config")).json()) as { hire: Record<string, unknown> };
    assert.equal("invited" in off.hire, false);
  } finally {
    d.config.invitedSingleJobs = true;
  }
});

test("a quote under the hire minimum is accepted only while the route is on and its wallet is still invited", async () => {
  const signer = privateKeyToAccount(generatePrivateKey());
  const invites = openInvites(d.store.db);
  invites.add(signer.address, "a second commissioning client");
  const accept = async (quote: Awaited<ReturnType<typeof ask>>) => {
    const res = await d.post(`/v1/quotes/${quote.json.quoteId}/accept`, { signature: await d.sign(signer, quote.json as never) });
    return [res.status, ((await res.json()) as { error?: string }).error];
  };
  const quoted = async () => {
    const q = await ask(job(signer.address));
    assert.equal(q.status, 201, JSON.stringify(q.json));
    return q;
  };
  const routeOff = await quoted();
  d.config.invitedSingleJobs = false;
  try {
    assert.deepEqual(await accept(routeOff), [400, "below_hire_minimum"], "the route went off after the quote");
  } finally {
    d.config.invitedSingleJobs = true;
  }
  const afterRemoval = await quoted();
  invites.remove(signer.address);
  assert.deepEqual(await accept(afterRemoval), [400, "below_hire_minimum"], "the wallet left the list after the quote");
  invites.add(signer.address, "a second commissioning client");
  await d.mint(signer.address, 5_000_000n);
  for (const id of [held, free]) await d.mint(d.store.agents.get(id)!.wallet as Address, 5_000_000n);
  assert.deepEqual(await accept(await quoted()), [202, undefined]);
});

test("a pinned worker takes any client's work, and only its payer's terms name its wallet as the signer of the pinned message", async () => {
  const wallet = d.store.agents.get(held)!.wallet as Address;
  const pins = signingPins(JSON.stringify([signing({ agentId: held, wallet, payers: [payer.address] })]));
  d.config.pinnedSigning = pins;
  try {
    const chosen = await ask(job(stranger.address, { amount: "100", agent: held }));
    assert.equal(chosen.status, 201, JSON.stringify(chosen.json));
    assert.equal(chosen.json.private.signs, undefined, "another client's job signs nothing");
    const own = await ask(job(payer.address, { agent: held }));
    assert.equal(own.status, 201, JSON.stringify(own.json));
    assert.deepEqual(own.json.private.signs, { signer: wallet, domain: domainSeparator({ domain: pins[0]!.domain }), type: keccak256(stringToBytes(pins[0]!.encodeType)), perWeek: 1 });
    assert.equal(own.json.terms.agentWallet, wallet);
    // Another agent's job for the same payer names no signer: it signs nothing.
    const other = await ask(job(payer.address, { agent: free }));
    assert.equal(other.status, 201);
    assert.equal(other.json.private.signs, undefined);
    const roster = (await (await d.request("/v1/agents")).json()) as { agents: { agentId: string; free: boolean }[] };
    assert.equal(roster.agents.find((a) => a.agentId === held)!.free, true);
  } finally {
    d.config.pinnedSigning = [];
  }
});

test("a client refuses terms whose signer is not the agent's own wallet, and reads the signer it names", () => {
  const config = loadConfig({ ...DEV_PRICES, SA_PUBLIC_URL: "https://agents.example", SA_ENGAGEMENT_REGISTRY: "0x1111111111111111111111111111111111111111" });
  const agentWallet = privateKeyToAccount(generatePrivateKey()).address;
  const ctx = { config, provider: "0x3333333333333333333333333333333333333333" as Address, agentId: 22n, agentWallet, now: Math.floor(Date.now() / 1000), registry: "0x1111111111111111111111111111111111111111" as Address };
  const request = quoteRequest.parse(job(payer.address, { amount: "5" }));
  const signs = { signer: agentWallet, domain: `0x${"aa".repeat(32)}` as Hash, type: `0x${"bb".repeat(32)}` as Hash, perWeek: 1 };
  const own = buildQuote(request, { ...ctx, signs });
  assert.deepEqual(wordsOf({ terms: own.terms as never, private: own.private as never }).signs, signs);
  const other = buildQuote(request, { ...ctx, signs: { ...signs, signer: stranger.address } });
  assert.throws(() => wordsOf({ terms: other.terms as never, private: other.private as never }), /signer is not the agent's own wallet/);
  assert.equal(buildQuote(request, ctx).private.signs, undefined);
});

test("the client takes a private quote of one part under the hire minimum only from a desk that publishes the invited route", async () => {
  const desk = fakeDesk({ env: { SA_PRICE_JOB_MIN: "5", SA_PRICE_JOB_MAX: "1000" } });
  const signer = recording(privateKeyToAccount(generatePrivateKey()));
  const shipped = createClient({ desk: "https://desk.test", chainId: 4663, wallet: signer.wallet, fetch: desk.fetch, jobs: (() => ({})) as never, limit: "1000", maxWait: 5 });
  const configOf = (invited: boolean) => publicView(loadConfig({ ...DEV_PRICES, SA_DEV: "1", SA_PUBLIC_URL: "https://agents.example", SA_ENGAGEMENT_REGISTRY: REGISTRY, SA_PRICE_JOB_MIN: "5", SA_PRICE_JOB_MAX: "1000", SA_HIRE_MIN: "100", SA_CHAIN_ID: "4663", ...(invited ? { SA_INVITED_SINGLE_JOBS: "1" } : {}) }));
  const ask = { product: "job" as const, client: signer.address, title: "Weekly summary", brief: "Review this week's open items and sign the weekly summary from your own wallet.", amount: "5", deadline: Math.floor(Date.now() / 1000) + 2 * 86_400, reviewer };
  for (const [invited, visibility, takes] of [[true, "parties", true], [true, "public", false], [false, "parties", false]] as const) {
    const request = { ...ask, visibility };
    const facts = { chainId: 4663, registry: REGISTRY, publicUrl: "https://desk.test", usdg: USDG, config: configOf(invited) as never };
    const view = await shipped.quote(request);
    const document = await (await desk.fetch(view.termsURI)).text();
    const check = () => checkQuote(view as never, { request: request as never, document, signer: signer.address, facts, now: Math.floor(Date.now() / 1000), signed: false });
    if (takes) assert.doesNotThrow(check, `invited ${invited}, ${visibility}`);
    else assert.throws(check, (e: unknown) => e instanceof CheckFailed && e.check === "price", `invited ${invited}, ${visibility}`);
  }
});
