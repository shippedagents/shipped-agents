import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { domainSeparator, keccak256, stringToBytes, type Address, type Hash } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { USDG } from "../src/chain.ts";
import { configSchema, quoteViewSchema } from "../src/shapes.ts";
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
const pinnedIds = new Set<string>();
const payer = privateKeyToAccount(generatePrivateKey());
const stranger = privateKeyToAccount(generatePrivateKey());
const reviewer = privateKeyToAccount(generatePrivateKey()).address;

before(async () => {
  d = await deskWorld({ env: HIRES, pinned: { holds: (id) => (pinnedIds.has(id) ? `Agent ${id} is pinned.` : null) } });
  held = await d.addAgent("pool");
  free = await d.addAgent("pool");
  openInvites(d.store.db).add(payer.address, "the commissioning client");
});
after(() => d.stop());

const job = (client: Address, over: Record<string, unknown> = {}) => ({ product: "job", client, title: "Weekly lines", brief: "Price this week's open markets and sign the weekly lines from your own wallet.", amount: "5", deadline: Math.floor(Date.now() / 1000) + 7 * 86_400, reviewer, visibility: "parties", ...over });
const ask = async (body: Record<string, unknown>) => {
  const res = await d.post("/v1/quotes", body);
  return { status: res.status, json: (await res.json()) as Record<string, unknown> & { error?: string; terms: { agentId: string; agentWallet: Address; price: { amount: string } }; private: Record<string, unknown> } };
};

test("an invited wallet hires one private part at the job minimum; anyone else, a public hire or a hire in parts still meets the hire minimum", async () => {
  const single = await ask(job(payer.address));
  assert.equal(single.status, 201, JSON.stringify(single.json));
  assert.equal(single.json.terms.price.amount, "5000000");
  for (const body of [job(stranger.address), job(payer.address, { visibility: "public" }), job(payer.address, { amount: "10", parts: [{ amount: "5" }, { amount: "5" }] })]) {
    const refused = await ask(body);
    assert.deepEqual([refused.status, refused.json.error], [400, "below_hire_minimum"], JSON.stringify(body).slice(0, 120));
  }
  // The public prices are the desk's own: /v1/config says nothing of the invited route.
  const config = (await (await d.request("/v1/config")).json()) as { hire: { min: string }; prices: { jobMin: string } };
  assert.deepEqual([config.hire.min, config.prices.jobMin], ["100000000", "5000000"]);
  d.config.invitedSingleJobs = false;
  try {
    assert.equal((await ask(job(payer.address))).json.error, "below_hire_minimum");
  } finally {
    d.config.invitedSingleJobs = true;
  }
});

test("a holding worker works for its payers alone, and its payer's terms name its wallet as the signer of the weekly message", async () => {
  const wallet = d.store.agents.get(held)!.wallet as Address;
  const pins = signingPins(JSON.stringify([signing({ agentId: held, wallet, payers: [payer.address] })]));
  d.config.pinnedSigning = pins;
  pinnedIds.add(held);
  try {
    const chosen = await ask(job(stranger.address, { amount: "100", agent: held }));
    assert.deepEqual([chosen.status, chosen.json.error], [409, "agent_unavailable"]);
    for (let i = 0; i < 3; i++) {
      const picked = await ask(job(stranger.address, { amount: "100" }));
      assert.equal(picked.json.terms.agentId, free, "a client who names no agent never gets the holding worker");
    }
    const own = await ask(job(payer.address, { agent: held }));
    assert.equal(own.status, 201, JSON.stringify(own.json));
    assert.deepEqual(own.json.private.signs, { signer: wallet, domain: domainSeparator({ domain: pins[0]!.domain }), type: keccak256(stringToBytes(pins[0]!.encodeType)), perWeek: 1 });
    assert.equal(own.json.terms.agentWallet, wallet);
    // Another agent's job for the same payer names no signer: it signs nothing.
    const other = await ask(job(payer.address, { agent: free }));
    assert.equal(other.status, 201);
    assert.equal(other.json.private.signs, undefined);
    // The public roster does not offer the holding worker to anyone.
    const roster = (await (await d.request("/v1/agents")).json()) as { agents: { agentId: string; free: boolean }[] };
    assert.equal(roster.agents.find((a) => a.agentId === held)!.free, false);
  } finally {
    pinnedIds.clear();
    d.config.pinnedSigning = [];
  }
  const after = await ask(job(stranger.address, { amount: "100", agent: held }));
  assert.equal(after.status, 201, "once the holding is done, the worker takes anyone's work again");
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

test("the client rejects public and private jobs below the hire minimum without an invitation", async () => {
  const desk = fakeDesk({ env: { SA_PRICE_JOB_MIN: "5", SA_PRICE_JOB_MAX: "1000" } });
  const signer = recording(privateKeyToAccount(generatePrivateKey()));
  const shipped = createClient({ desk: "https://desk.test", chainId: 4663, wallet: signer.wallet, fetch: desk.fetch, jobs: (() => ({})) as never, limit: "1000", maxWait: 5 });
  const minimum = loadConfig({ ...DEV_PRICES, SA_PUBLIC_URL: "https://agents.example", SA_ENGAGEMENT_REGISTRY: REGISTRY, SA_PRICE_JOB_MIN: "5", SA_PRICE_JOB_MAX: "1000", SA_HIRE_MIN: "100", SA_CHAIN_ID: "4663" });
  const facts = { chainId: 4663, registry: REGISTRY, publicUrl: "https://desk.test", usdg: USDG, config: publicView(minimum) as never };
  const ask = { product: "job" as const, client: signer.address, title: "Weekly lines", brief: "Price this week's open markets and sign the weekly lines from your own wallet.", amount: "5", deadline: Math.floor(Date.now() / 1000) + 2 * 86_400, reviewer };
  for (const visibility of ["parties", "public"] as const) {
    const request = { ...ask, visibility };
    const view = await shipped.quote(request);
    const document = await (await desk.fetch(view.termsURI)).text();
    const check = () => checkQuote(view as never, { request: request as never, document, signer: signer.address, facts, now: Math.floor(Date.now() / 1000), signed: false });
    assert.throws(check, (e: unknown) => e instanceof CheckFailed && e.check === "price");
  }
});

test("an invited single job passes the public client, with the invitation bound to its private terms", async () => {
  const request = quoteRequest.parse(job(payer.address, { agent: free }));
  const raw = await d.quote(request);
  const view = quoteViewSchema.parse(raw);
  assert.equal(view.private?.invitedSingle, true);
  const document = await (await d.request(new URL(view.termsURI).pathname)).text();
  const config = configSchema.parse(await (await d.request("/v1/config")).json());
  const facts = { config, registry: d.w.registry, chainId: config.chainId, publicUrl: config.publicUrl, usdg: USDG };
  const args = { request, document, signer: payer.address, facts, now: Math.floor(Date.now() / 1000) };
  checkQuote(view, args);
  assert.throws(() => checkQuote({ ...view, private: { ...view.private!, invitedSingle: undefined } }, args));
  const signature = await d.sign(payer, raw);
  d.invites.remove(payer.address);
  try {
    const refused = await d.post("/v1/quotes/" + raw.quoteId + "/accept", { signature });
    assert.equal(refused.status, 400, JSON.stringify(await refused.json()));
    assert.equal(d.store.tasks.forQuote(raw.quoteId) ?? null, null);
  } finally {
    d.invites.add(payer.address, "the commissioning client");
  }
});

test("the signed skill has to load at quote and acceptance", async () => {
  const agent = d.store.agents.get(free)!;
  const { loadSkills } = await import("../src/skills/load.ts");
  const hash = loadSkills({ dataDir: d.config.dataDir }).active.find((s) => s.name === "research")!.hash;
  const assign = (skillHash: string) => {
    const skill = { hash: skillHash, hosts: ["api.example.test"] };
    d.config.pinnedSigning = signingPins(JSON.stringify([signing({ agentId: free, wallet: agent.wallet, payers: [payer.address], skill })]));
  };
  const missing = `0x${"aa".repeat(32)}`;
  try {
    assign(missing);
    const request = job(payer.address, { agent: free });
    assert.equal((await ask(request)).json.error, "skill_unavailable");
    assign(hash);
    const quote = await d.quote(request);
    assert.equal(quoteViewSchema.parse(quote).private?.signs?.skillHash, hash);
    const signature = await d.sign(payer, quote);
    assign(missing);
    const res = await d.post("/v1/quotes/" + quote.quoteId + "/accept", { signature });
    assert.equal(res.status, 409);
    assert.equal(d.store.tasks.forQuote(quote.quoteId) ?? null, null);
  } finally {
    d.config.pinnedSigning = [];
  }
});
