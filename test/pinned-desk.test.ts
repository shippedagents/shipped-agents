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
import { loadSkills } from "../src/skills/load.ts";
import { byLoad } from "../src/agents.ts";
import { submitHash, type ProductInput } from "../src/catalog.ts";
import { toBundle, type Entry } from "../src/skills/check.ts";
import { catalogMessage } from "../src/skills/signed.ts";
import { deskWorld, type DeskWorld } from "./desk-world.ts";
import { fakeDesk, recording, REGISTRY } from "./fake-desk.ts";
import { signing } from "./pinned-world.ts";

// A desk that takes hires of at least 100 USDG, parts of at least 5, and lets invited wallets hire one private part.
const HIRES = { SA_PRICE_JOB_MIN: "5", SA_PRICE_JOB_MAX: "1000", SA_HIRE_MIN: "100", SA_HIRE_BOND_CAP: "10", SA_INVITED_SINGLE_JOBS: "1", SA_LIMITS: JSON.stringify({ quoteIp: { burst: 100, perMinute: 100 }, quoteClient: { burst: 100, perMinute: 100 }, openQuotes: 50 }) };

let d: DeskWorld;
/** Reviews the desk's screen ran; it takes every job, as a desk with no screen does. */
let reviews = 0;
let held: string;
let free: string;
const payer = privateKeyToAccount(generatePrivateKey());
const stranger = privateKeyToAccount(generatePrivateKey());
const reviewer = privateKeyToAccount(generatePrivateKey()).address;

before(async () => {
  d = await deskWorld({ env: HIRES, screen: async () => (reviews++, { decision: "take", code: "taken", reason: "Taken.", retryAfter: null }) });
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

test("an invited quote under the minimum carries the invitation in its signed terms, and none is accepted under the minimum without it", async () => {
  const signer = privateKeyToAccount(generatePrivateKey());
  openInvites(d.store.db).add(signer.address, "a third commissioning client");
  const invitedQuote = await ask(job(signer.address));
  assert.equal(invitedQuote.json.private.invitedSingle, true);
  const atMinimum = await ask(job(signer.address, { amount: "100" }));
  assert.equal(atMinimum.status, 201, JSON.stringify(atMinimum.json));
  assert.equal(atMinimum.json.private.invitedSingle, undefined, "a price at the minimum needs no invitation");
  // The minimum rose after the quote: the client is invited and the route is on, yet its terms grant no invitation.
  const min = d.config.hire!.min;
  d.config.hire!.min = 200_000_000n;
  try {
    const res = await d.post(`/v1/quotes/${atMinimum.json.quoteId}/accept`, { signature: await d.sign(signer, atMinimum.json as never) });
    assert.deepEqual([res.status, ((await res.json()) as { error?: string }).error], [400, "below_hire_minimum"]);
  } finally {
    d.config.hire!.min = min;
  }
});

test("a pinned skill is named in the signed terms, has to load at the quote, and has to be the same at accept", async () => {
  const agent = d.store.agents.get(free)!;
  const builtIns = loadSkills({ dataDir: d.config.dataDir }).active;
  const builtIn = builtIns.find((s) => s.name === "research")!.hash;
  const another = builtIns.find((s) => s.name === "notes")!.hash;
  const pinWith = (hash: string) => (d.config.pinnedSigning = signingPins(JSON.stringify([signing({ agentId: free, wallet: agent.wallet, payers: [payer.address], skill: { hash, hosts: ["api.example.test"] } })])));
  try {
    pinWith(`0x${"aa".repeat(32)}`);
    const refused = await ask(job(payer.address, { agent: free }));
    assert.deepEqual([refused.status, refused.json.error], [409, "skill_unavailable"]);
    pinWith(builtIn);
    const quote = await ask(job(payer.address, { agent: free }));
    assert.equal(quote.status, 201, JSON.stringify(quote.json));
    assert.equal((quote.json.private.signs as { skillHash?: string }).skillHash, builtIn.toLowerCase());
    const signature = await d.sign(payer, quote.json as never);
    // The pin moved to another skill after the client signed: refused before the brief is reviewed, which is paid for.
    pinWith(another);
    const reviewed = reviews;
    const res = await d.post(`/v1/quotes/${quote.json.quoteId}/accept`, { signature });
    assert.deepEqual([res.status, ((await res.json()) as { error?: string }).error], [409, "signer_changed"]);
    assert.equal(reviews, reviewed, "no review ran");
    assert.equal(d.store.tasks.forQuote(quote.json.quoteId) ?? null, null, "nothing was recorded");
  } finally {
    d.config.pinnedSigning = [];
  }
});

/** Lists a catalog skill `id` through the operator's approval, and gives its hash. */
async function listSkill(id: string) {
  const owner = privateKeyToAccount(generatePrivateKey());
  const file = (path: string, content: string): Entry => ({ path, kind: "file", executable: false, bytes: Buffer.from(content) });
  const bundle = toBundle([
    file("SKILL.md", `---\nname: ${id}\ndescription: Sends a signed ballot for the client each week.\n---\n\n# ${id}\n\nCall the API at api.example.test.\n`),
    file("shipped.json", JSON.stringify({ schema: 2, name: id, version: "1.0.0", hosts: ["api.example.test"], spend: [], payees: [], secrets: [], publisher: owner.address })),
  ]);
  const product: ProductInput = { id, name: id, description: `${id} sends a signed ballot for the client each week.`, site: "https://api.example.test", owner: owner.address, payees: [] };
  const at = Math.floor(Date.now() / 1000);
  const queued = await d.catalog.submit({ product, bundle, at, signature: await owner.signMessage({ message: catalogMessage(product.id, d.config.publicUrl, at, submitHash(product, bundle)) }) });
  const approve = `/v1/ops/catalog/submissions/${queued.id}/approve`;
  assert.equal((await d.request(approve, { method: "POST", headers: await d.opsHeaders("POST", approve) })).status, 200);
  return d.catalog.get(id)!.skill.hash;
}

test("a payer's job that does not load the pinned agent's sending skill goes to another free agent, or says which skill to name", async () => {
  const hash = await listSkill("ballot-sender");
  // The pinned agent is the one a request naming no agent would get: the least busy.
  const [first, other] = byLoad(d.store, [held, free].map((id) => d.store.agents.get(id)!));
  const pinned = first!.agent_id;
  const pinWith = (skillHash: string) => (d.config.pinnedSigning = signingPins(JSON.stringify([signing({ agentId: pinned, wallet: first!.wallet, payers: [payer.address], skill: { hash: skillHash, hosts: ["api.example.test"] } })])));
  try {
    pinWith(hash);
    const elsewhere = await ask(job(payer.address));
    assert.equal(elsewhere.status, 201, JSON.stringify(elsewhere.json));
    assert.equal(elsewhere.json.terms.agentId, other!.agent_id, "the job went to the agent that signs nothing for this payer");
    assert.equal(elsewhere.json.private.signs, undefined);
    const named = await ask(job(payer.address, { agent: pinned }));
    assert.deepEqual([named.status, named.json.error], [409, "skill_unavailable"]);
    assert.equal(named.json.detail, `Agent ${pinned} sends the message it signs for this wallet through the catalog skill ballot-sender. Name ballot-sender in skills and ask again. Nothing was signed.`);
    const withSkill = await ask(job(payer.address, { agent: pinned, skills: ["ballot-sender"] }));
    assert.equal(withSkill.status, 201, JSON.stringify(withSkill.json));
    assert.equal((withSkill.json.private.signs as { skillHash?: string }).skillHash, hash.toLowerCase());
    pinWith(`0x${"aa".repeat(32)}`);
    const unlisted = await ask(job(payer.address, { agent: pinned }));
    assert.equal(unlisted.json.detail, `Agent ${pinned} sends the message it signs for this wallet through a skill the catalog does not list now, so it cannot take the job. Nothing was signed.`);
  } finally {
    d.config.pinnedSigning = [];
  }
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

test("the client takes a private quote of one part under the hire minimum only with the invitation in its signed terms, from a desk that publishes the route", async () => {
  const signer = recording(privateKeyToAccount(generatePrivateKey()));
  const hires = { SA_DEV: "1", SA_PRICE_JOB_MIN: "5", SA_PRICE_JOB_MAX: "1000", SA_HIRE_MIN: "100", SA_INVITED_SINGLE_JOBS: "1" };
  const configOf = (invited: boolean) => publicView(loadConfig({ ...DEV_PRICES, SA_PUBLIC_URL: "https://agents.example", SA_ENGAGEMENT_REGISTRY: REGISTRY, SA_CHAIN_ID: "4663", ...hires, ...(invited ? {} : { SA_INVITED_SINGLE_JOBS: "0" }) }));
  const ask = { product: "job" as const, client: signer.address, title: "Weekly summary", brief: "Review this week's open items and sign the weekly summary from your own wallet.", amount: "5", deadline: Math.floor(Date.now() / 1000) + 2 * 86_400, reviewer };
  // An invited desk writes the invitation into the private terms; a desk without a hire minimum quotes the same price without it.
  const invitedDesk = fakeDesk({ env: hires, invited: true });
  const plainDesk = fakeDesk({ env: { SA_PRICE_JOB_MIN: "5", SA_PRICE_JOB_MAX: "1000" } });
  for (const [desk, published, visibility, takes] of [[invitedDesk, true, "parties", true], [plainDesk, true, "parties", false], [invitedDesk, false, "parties", false], [plainDesk, true, "public", false]] as const) {
    const shipped = createClient({ desk: "https://desk.test", chainId: 4663, wallet: signer.wallet, fetch: desk.fetch, jobs: (() => ({})) as never, limit: "1000", maxWait: 5 });
    const request = { ...ask, visibility };
    const facts = { chainId: 4663, registry: REGISTRY, publicUrl: "https://desk.test", usdg: USDG, config: configOf(published) as never };
    const view = await shipped.quote(request);
    assert.equal(view.private?.invitedSingle, desk === invitedDesk && visibility === "parties" ? true : undefined);
    const document = await (await desk.fetch(view.termsURI)).text();
    const check = () => checkQuote(view as never, { request: request as never, document, signer: signer.address, facts, now: Math.floor(Date.now() / 1000), signed: false });
    const label = `${desk === invitedDesk ? "invitation in the terms" : "no invitation"}, route ${published ? "published" : "not published"}, ${visibility}`;
    if (takes) assert.doesNotThrow(check, label);
    else assert.throws(check, (e: unknown) => e instanceof CheckFailed && e.check === "price", label);
  }
});
