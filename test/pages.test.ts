import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Hono } from "hono";
import { getAddress, type Address, type Hash } from "viem";
import { canonical } from "@shippedcalls/sdk";
import { catalogPage, productPage, type ProductDetail } from "../src/catalog.ts";
import { openRecord, type PublicRecord } from "../src/checkpoints.ts";
import { USDG } from "../src/chain.ts";
import { configWith, DEV_PRICES, loadConfig, type Config } from "../src/config.ts";
import type { QuoteVerdict } from "../src/evidence.ts";
import { indexer, shippedRecords, type Indexer, type RecordOf } from "../src/indexer.ts";
import { books as openBooks, type Books } from "../src/ledger.ts";
import { LEGEND, type Product } from "../src/marks.ts";
import { layout, mountRecord, pages, shownStatus, VERDICT_TTL, type PagesOptions } from "../src/pages.ts";
import { CONNECT_LINK, PRODUCT_NAV, RECORD_NAV, WORK_LINK } from "../src/nav.ts";
import { policyOf } from "../src/policy.ts";
import type { SkillRecord } from "../src/skills/seat.ts";
import { openStore, type Store } from "../src/store.ts";
import { world, type World } from "./anvil.ts";
import { tdxEvidence as tdxFixture } from "./fixtures/tdx.ts";
import { addAgentWith, identityEvents, pinsFor } from "./record-world.ts";

const shopOwner: Address = getAddress("0x00000000000000000000000000000000000000b0");
const shop: Address = getAddress("0x00000000000000000000000000000000000000b1");
const tools: Address = getAddress("0x00000000000000000000000000000000000000d1");
const blocked: Address = getAddress("0x00000000000000000000000000000000000000f9");
const shippedClient: Address = getAddress("0x00000000000000000000000000000000000000e1");
const products: Product[] = [
  { id: "shop", name: "Shop", owner: shopOwner, payees: [shop] },
  { id: "tools", name: "Tools", owner: getAddress("0x00000000000000000000000000000000000000d0"), payees: [tools] },
];
const listing: ProductDetail = {
  id: "shop", name: "Shop", description: "Sells <data> for research.", site: "https://shop.example.com", owner: shopOwner, payees: [shop], provenPayees: [shop], version: 2,
  skill: { name: "shop", version: "1.2.0", hash: `0x${"a".repeat(64)}`, hosts: ["shop.example.com"] }, listedAt: 1_800_000_000, updatedAt: 1_800_000_100,
  versions: [{ version: 1, skillVersion: "1.0.0", hash: `0x${"b".repeat(64)}`, approvedAt: 1_800_000_000, supersededAt: 1_800_000_100 }, { version: 2, skillVersion: "1.2.0", hash: `0x${"a".repeat(64)}`, approvedAt: 1_800_000_100, supersededAt: null }], updatePending: false,
};
const skills: SkillRecord = {
  current: [{ at: 1_800_000_000, source: "catalog", name: "shop", version: "1.2.0", hash: `0x${"a".repeat(64)}`, productVersion: 2 }, { at: 1_800_000_000, source: "built-in", name: "pay", version: "1.0.0", hash: `0x${"c".repeat(64)}`, productVersion: null }],
  history: [{ at: 1_800_000_000, action: "selected", source: "catalog", name: "shop", version: "1.2.0", hash: `0x${"a".repeat(64)}`, productVersion: 2 }],
};
const rule = { chainId: 31337, asset: USDG, symbol: "USDG", decimals: 6, perPayment: 5_000_000n, perJob: 20_000_000n, perDay: 50_000_000n };

let w: World;
let dir: string;
let config: Config;
let store: Store;
let index: Indexer;
let ledgers: Books;
let record: PublicRecord;
let recordOf: RecordOf;
let quoteChecks = 0;
let other: bigint;
let otherDoc: string;
const otherDocs = new Map<string, string>();
const OTHER_URI = "https://other.example/evidence/4.json";
const ids = { dev: "1", tdx: "2", bare: "3", other: "4" };
const verifyQuote = async (): Promise<QuoteVerdict> => {
  quoteChecks++;
  return { ok: true, status: "UpToDate", advisories: [] };
};

const build = (extra: Partial<PagesOptions> = {}) =>
  pages({ config, agentReady: (row) => row.evidence !== null, reads: w.reads, store, index, recordOf, books: ledgers, record, products: () => products, listing: (id) => (id === "shop" ? listing : null), skills: (id) => (id === ids.tdx ? skills : { current: [], history: [] }), desk: w.accounts.desk.address, excluded: () => [{ address: shippedClient, role: "operator" }], verifyQuote, fetchEvidence: async (url) => otherDocs.get(url) ?? Promise.reject(new Error("down")), ...extra });
const text = (html: string) => html.replace(/<style>[\s\S]*?<\/style>/, "").replace(/<[^>]+>/g, " ").replace(/&#39;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&").replace(/\s+/g, " ");

const fixturePins = () => pinsFor(store.agents.get(ids.tdx)!.evidence!);

before(async () => {
  w = await world();
  const { agent, owner, clientA, clientB } = w.accounts;
  dir = mkdtempSync(join(tmpdir(), "sa-record-pages-"));
  config = configWith(loadConfig({ ...DEV_PRICES, SA_DATA_DIR: dir, SA_CHAIN_ID: "31337", SA_ENGAGEMENT_REGISTRY: w.registry, SA_BLOCKED_PAYEES: blocked }), { caps: [rule] });
  store = openStore(dir);

  const dev = await w.addAgent(agent);
  store.agents.add({ agent_id: dev.toString(), wallet: agent.address, key_name: "agent-dev", kind: "pool", status: "active" });
  store.agents.setEvidence(dev.toString(), await w.attest(dev, agent.address, "https://example.test/agents/1/evidence.json"));
  await w.hire(dev, clientA, 30n * 86_400n);
  await w.end(await w.hire(dev, clientB, 7n * 86_400n));

  const tdx = await w.addAgent(owner);
  store.agents.add({ agent_id: tdx.toString(), wallet: owner.address, key_name: "agent-tdx", kind: "seat", status: "idle" });
  store.agents.setEvidence(tdx.toString(), await w.attest(tdx, owner.address, "https://example.test/agents/2/evidence.json", tdxFixture({ chainId: 31337, identityRegistry: w.identity, agentId: tdx, agentWallet: owner.address, binding: await w.reader.bindingOf(tdx) })));

  const bare = await w.addAgent(w.accounts.wallet);
  store.agents.add({ agent_id: bare.toString(), wallet: w.accounts.wallet.address, key_name: "agent-bare", kind: "pool", status: "idle" });

  other = await addAgentWith(w, clientB, clientA);
  assert.equal(other.toString(), ids.other);
  const uri = OTHER_URI;
  const binding = await w.reader.bindingOf(other);
  const { openEnclave } = await import("../src/enclave.ts");
  const enclave = await openEnclave({ dataDir: join(dir, "other-enclave"), dev: true });
  otherDoc = await enclave.evidence({ chainId: 31337, identityRegistry: w.identity, agentId: other, agentWallet: clientB.address, binding });
  otherDocs.set(uri, otherDoc);
  const { writeRegistry, sender } = await import("../src/registry.ts");
  const { createWalletClient, http } = await import("viem");
  const { chainOf } = await import("../src/chain.ts");
  const writes = writeRegistry(sender(w.reads, createWalletClient({ account: clientA, chain: chainOf(31337, [w.url]), transport: http(w.url) }), clientA), w.registry);
  const parsed = JSON.parse(otherDoc) as { type: string; composeHash: Hash };
  const { evidenceHashOf } = await import("../src/evidence.ts");
  await writes.setRuntime(other, parsed.type, parsed.composeHash, uri, evidenceHashOf(otherDoc));
  await w.hire(other, clientB, 0n).catch(() => null);

  ledgers = openBooks(join(dir, "ledgers"));
  const book = ledgers(dev);
  const policy = policyOf([rule], config.blocked ?? []);
  const pay = (amount: bigint, to: Address, client: Address, mark: "earned" | "commissioned", product: string) =>
    book.authorize(policy, agent.address, { kind: "payment", agentId: dev.toString(), scope: `task:${client}`, client, mark, product, skill: "pay", purpose: "data for the client's study", chainId: 31337, asset: USDG, amount, to });
  book.settle(pay(2_000_000n, shop, clientB.address, "earned", "shop").seq, `0x${"aa".repeat(32)}`);
  book.settle(pay(3_000_000n, shop, shopOwner, "commissioned", "shop").seq, `0x${"bb".repeat(32)}`);
  pay(1_000_000n, tools, clientA.address, "earned", "tools");
  assert.throws(() => pay(1_000_000n, blocked, clientA.address, "earned", "tools"), { code: "payee_not_allowed" });
  book.fail(pay(4_000_000n, shop, clientA.address, "earned", "shop").seq, "reverted");
  book.settle(pay(1_500_000n, shop, shippedClient, "earned", "shop").seq, `0x${"cc".repeat(32)}`);
  // A call at no charge: settled, and neither listed nor counted as demand.
  book.settle(book.authorize(policy, agent.address, { kind: "payment", agentId: dev.toString(), scope: `task:${clientA.address}`, client: clientA.address, mark: "earned", product: "shop", skill: "pay", purpose: "the free trial", chainId: 31337, asset: USDG, amount: 0n, to: shop, zero: true }).seq, `0x${"dd".repeat(32)}`);

  index = indexer({ db: store.db, reads: w.reads, registry: w.registry, confirmations: 0n });
  await index.sync();
  record = openRecord({ db: store.db, books: ledgers, key: new Uint8Array(32).fill(3), agents: () => store.agents.list().map((a) => a.agent_id), enclave: { attest: async () => ({ type: "dev", quote: null, attestation: null }) }, chainId: 31337, identity: () => index.identity() });

  const shipped = { deeds: [], record: { opened: 3, settled: 1, delivered: 2, partial: 0, notShipped: 0, void: 0, unruled: 0, open: 1 }, usd: { bonded: "0.00", shipped: "0.00", lost: "0.00" } };
  recordOf = shippedRecords({
    fetch: (async (url: string) => {
      if (url.endsWith(agent.address)) return Response.json(shipped);
      throw new TypeError("fetch failed");
    }) as unknown as typeof fetch,
  });
});

after(() => {
  ledgers?.close();
  store?.close();
  w?.stop();
  if (dir) rmSync(dir, { recursive: true, force: true });
});

const BANNED = /\b(delve|seamless|robust|leverage|unlock|empower|journey|landscape|harness|independent|third-party|trustless|guaranteed|canary|rollout|migration)\b|—|keeps the operator out|us included|operator is kept out/i;

test("an agent page carries who runs it, its evidence, its hirers, its Shipped record, its payments and its ledger", async () => {
  const html = (await build().agentPage(ids.dev))!;
  const page = text(html);
  for (const heading of ["<h2>Who runs it</h2>", "<h2>Runtime evidence</h2>", "<h2>Who hired it</h2>", "<h2>Record on Shipped</h2>", "<h2>Payments</h2>", "<h2>Ledger</h2>"]) assert.ok(html.includes(heading), heading);
  assert.ok(page.includes("Run by Shipped Agents. Takes paid jobs and commissioned runs."));
  assert.ok(html.includes(`<a href="/agents/${ids.dev}/skills.jsonl">Skill chain</a>`), "the ledger section links the skill chain");
  assert.ok(page.includes("one line per hire and skill, written at its first load"), "and says what a line is");
  assert.ok(page.includes("Shipped Agents runs this agent."));
  assert.ok(page.includes("Not attested.") && page.includes("development runtime"));
  assert.ok(page.includes("Not checked The measured code is a published release."), "a missing pin is shown as not checked");
  assert.ok(!/Passed The measured code is a published release/.test(page));

  assert.ok(html.includes(w.accounts.clientA.address) && html.includes(w.accounts.clientB.address));
  assert.ok(page.includes("Active") && page.includes("until it was ended on"));
  assert.ok(page.includes("Jobs opened 3") && page.includes("Accepted 2"), "Shipped's delivered count is accepted work");
  assert.ok(page.includes("Settled without a ruling 0") && page.includes("Rejected, given up or refunded 0"), "unruled is settled, not waiting");
  assert.ok(!page.includes("Awaiting a ruling"));

  for (const line of Object.values(LEGEND)) assert.ok(page.includes(line), line);
  for (const label of ["Earned", "Commissioned", "Shop", "Tools", "2 USDG", "3 USDG", "1 USDG", "Pending", "Paid"]) assert.ok(page.includes(label), label);
  assert.ok(!page.includes("Related"), "two labels only");
  assert.ok(!page.includes("4 USDG"), "a failed payment is not shown");
  assert.ok(!page.includes("data for the client's study"), "purposes stay private");
  assert.ok(page.includes("It has 11 entries.") && page.includes("No checkpoint has been made yet."));
  assert.ok(page.includes("npm run cli -- verify ledger 1"));

  assert.ok(html.includes("-webkit-font-smoothing:antialiased") && html.includes('name="viewport"') && html.includes('<th scope="col">'));
  assert.doesNotMatch(page, BANNED);
  assert.doesNotMatch(page, /verified|Every check passed/i);
});

test("agentData is the same content as JSON, with failed, not checked and passed apart", async () => {
  const json = JSON.parse(JSON.stringify(await build().agentData(ids.dev)));
  assert.equal(json.runBy.name, "Shipped Agents");
  assert.equal(json.runBy.provider, w.accounts.desk.address);
  assert.equal(json.runtime.state, "dev");
  assert.equal(json.runtime.evidenceURI, "https://example.test/agents/1/evidence.json");
  assert.ok(json.runtime.checks.every((c: { ok: boolean }) => c.ok));
  assert.deepEqual(json.runtime.notChecked.map((c: { name: string }) => c.name), ["allowed"]);
  assert.deepEqual(json.hirers.map((h: { client: string }) => h.client), [w.accounts.clientA.address, w.accounts.clientB.address]);
  assert.equal(json.hirers[1].engagements[0].endedEarly, true);
  assert.equal(json.record.record.opened, 3);
  assert.deepEqual(json.payments.items.map((p: { mark: string; status: string }) => `${p.mark}:${p.status}`), ["earned:paid", "earned:paid", "earned:pending", "commissioned:paid", "earned:paid"], "the agent's own payments, a call at no charge among them");
  assert.equal(json.payments.items.at(-1).client, w.accounts.clientB.address);
  assert.equal(json.payments.items.at(-1).product.name, "Shop");
  assert.equal(json.ledger.count, 11);
  assert.equal(json.ledger.skillChain, "/agents/1/skills.jsonl", "the record points to the skill chain beside the ledger");
  assert.deepEqual(json.legend, Object.values(LEGEND));
});

test("TDX evidence: attested, every unpinned item listed as not checked, and what it does not show", async () => {
  const views = build();
  const html = (await views.agentPage(ids.tdx))!;
  const page = text(html);
  assert.ok(page.includes("Attested by Intel TDX hardware.") && page.includes("5 items were not checked"));
  for (const label of ["The app is the published deployment.", "The key management service is the published one.", "The OS image is a published dstack release.", "Firmware and boot measurements match a known OS image."]) assert.ok(page.includes(`Not checked ${label}`), label);
  assert.ok(page.includes("Passed Intel's certificates confirm the hardware quote."));
  assert.ok(page.includes("What it does not show") && page.includes("Phala Cloud's key service"));
  assert.ok(page.includes("Published values used None."));
  assert.doesNotMatch(page, /Every check passed/);
  assert.doesNotMatch(page, BANNED);
  assert.ok(page.includes("Shipped's record could not be loaded right now."));
  assert.equal(quoteChecks, 1);
  await build().agentPage(ids.tdx);
  await build().agentData(ids.tdx);
  assert.equal(quoteChecks, 1, "a fresh process reads the stored verdict");

  assert.ok(html.includes("<h2>Skills</h2>") && page.includes("From the catalog") && page.includes("1.2.0 (catalog version 2)") && page.includes(`0x${"a".repeat(64)}`));
  assert.ok(page.includes("Picked from the catalog"));
});

test("while Intel's collateral cannot be fetched, the quote is shown as not checked and nothing is claimed for it", async () => {
  store.db.exec("delete from quote_verdicts");
  const page = text((await build({ verifyQuote: async () => Promise.reject(new Error("PCCS unreachable")) }).agentPage(ids.tdx))!);
  assert.ok(page.includes("Intel's check has not run yet."));
  assert.ok(page.includes("Not checked Intel's certificates confirm the hardware quote."));
  assert.ok(!page.includes("What this evidence shows") && !page.includes("Attested by Intel"));
  store.db.exec("delete from quote_verdicts");
});

test("the catalog and product pages show a product's name and description without direction controls", async () => {
  const reordered = { ...listing, name: "Shop\u202E 0x1234\u202C", description: "Sells\u2066 data\u2069 for\u200F research.\u061C" };
  for (const html of [catalogPage([reordered]), productPage(reordered), (await build({ products: () => products.map((p) => (p.id === "shop" ? { ...p, name: reordered.name } : p)), listing: (id) => (id === "shop" ? reordered : null) }).productPage("shop"))!]) {
    assert.doesNotMatch(html, /[\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069]/u);
    assert.ok(html.includes("Shop 0x1234") && html.includes("Sells data for research."));
  }
});

test("Intel's verdict stands for a day: after that the quote is checked again, so a change in Intel's TCB data reaches the page", async () => {
  const first = build();
  store.db.exec("delete from quote_verdicts");
  const outOfDate = async (): Promise<QuoteVerdict> => ({ ok: false, status: "OutOfDate", advisories: ["INTEL-SA-01404"] });
  const at = (seconds: number) => () => Math.floor(Date.now() / 1000) + seconds;
  const runtime = async (site: ReturnType<typeof build>) => (JSON.parse(JSON.stringify(await site.agentData(ids.tdx))) as { runtime: { state: string; quote: QuoteVerdict | null } }).runtime;
  assert.equal((await runtime(first)).quote?.status, "UpToDate");
  assert.equal((await runtime(build({ now: at(VERDICT_TTL - 3_600), verifyQuote: outOfDate }))).quote?.status, "UpToDate", "within the day the stored verdict stands");
  const unreachable = await runtime(build({ now: at(VERDICT_TTL + 3_600), verifyQuote: async () => Promise.reject(new Error("PCCS unreachable")) }));
  assert.deepEqual([unreachable.state, unreachable.quote], ["unchecked", null], "a verdict past its day is not shown while the collateral cannot be fetched");
  const later = await runtime(build({ now: at(VERDICT_TTL + 3_600), verifyQuote: outOfDate }));
  assert.deepEqual([later.state, later.quote?.status], ["failed", "OutOfDate"]);
  store.db.exec("delete from quote_verdicts");
});

test("with every published value supplied and matching, the page says every check passed; a wrong one fails", async () => {
  const page = text((await build({ pins: fixturePins() }).agentPage(ids.tdx))!);
  assert.ok(page.includes("Every check passed."), page.slice(0, 400));
  assert.ok(page.includes("1 release compose hash, 1 app id, 1 key service, 1 OS image, 1 boot measurement set"));
  assert.ok(!page.includes("Not checked"));

  const wrong = text((await build({ pins: { ...fixturePins(), composeHashes: [`0x${"0".repeat(64)}`] } }).agentPage(ids.tdx))!);
  assert.ok(wrong.includes("The evidence does not check out.") && wrong.includes("Failed The measured code is a published release."));
});

test("an agent another provider runs is on the record with its provider, its fetched evidence and no payments", async () => {
  const views = build();
  const page = text((await views.agentPage(ids.other))!);
  assert.ok(page.includes(`Run by ${w.accounts.clientA.address.slice(0, 6)}`) && page.includes("Shipped Agents does not run this agent"));
  assert.ok(!page.includes("Shipped Agents runs this agent."));
  assert.ok(page.includes("Not attested.") && page.includes("Passed The document is the one recorded on chain."));
  assert.ok(page.includes("Shipped Agents keeps payment records only for the agents it runs."));
  assert.ok(!page.includes("<h2>Ledger</h2>"));

  otherDocs.clear();
  const unfetched = text((await build().agentPage(ids.other))!);
  assert.ok(unfetched.includes("The evidence could not be fetched.") && unfetched.includes("other.example") && unfetched.includes("Nothing was checked."));
});

test("a fetched evidence document that does not hash to the record is fetched again, never kept as the record's", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const views = build();
  otherDocs.set(OTHER_URI, `${otherDoc} `);
  const swapped = text((await views.agentPage(ids.other))!);
  assert.ok(swapped.includes("The evidence does not check out.") && swapped.includes("Failed The document is the one recorded on chain."), swapped.slice(0, 600));
  otherDocs.set(OTHER_URI, otherDoc);
  t.mock.timers.tick(11 * 60_000);
  const page = text((await views.agentPage(ids.other))!);
  assert.ok(page.includes("Passed The document is the one recorded on chain."), page.slice(0, 600));
});

test("the index lists every agent on the registry, filters by provider and pages", async () => {
  const views = build({ pageSize: 2 });
  const all = text(await views.agentsIndex());
  assert.ok(all.includes("4 agents on the registry") && all.includes("Page 1 of 2"));
  const json = views.agentsData({ page: 2 })!;
  assert.equal(json.agents.length, 2);
  assert.equal(views.agentsData({ provider: "shipped" })!.total, 3);
  assert.deepEqual(views.agentsData({ provider: w.accounts.clientA.address })!.agents.map((a) => a.agentId), [ids.other]);
  assert.deepEqual(views.agentsData({ sort: "id", page: 1 })!.agents.map((a) => a.agentId), ["1", "2"]);
  assert.equal(views.agentsData({ provider: "nobody" }), null);
  const ours = text(await views.agentsIndex({ provider: "shipped" }));
  assert.ok(ours.includes("3 agents run by Shipped Agents") && ours.includes("Recorded"));
});

test("the index opens on this desk's own agents: each one's name, what it takes, whether it is free, the skills it loads and its accepted work", async () => {
  const page = text(await build().agentsIndex());
  assert.ok(page.indexOf("This desk's agents") < page.indexOf("On the registry"), "the desk's own agents come first");
  assert.ok(page.includes("3 agents run by this desk"), page.slice(0, 800));
  assert.ok(page.includes(`Shipped Agent ${ids.dev} Jobs and commissioned runs Free now`), "the pool agent takes jobs and runs");
  assert.ok(page.includes(`Shipped Agent ${ids.tdx} A monthly seat Free now shop , pay 0 seat months`), "a seat agent, its skills and its months");
  assert.match(page, /0 jobs accepted, 0 jobs refunded, 0 runs delivered/);
  assert.ok(page.includes("This list as JSON"));
  const limited = text(await build({ agentReady: (_row, product) => product !== "job" }).agentsIndex());
  assert.ok(limited.includes(`Shipped Agent ${ids.dev} Commissioned runs Free now`));
  const stale = text(await build({ agentReady: () => false }).agentsIndex());
  assert.ok(stale.includes(`Shipped Agent ${ids.tdx} A monthly seat Not taking work shop , pay`), "an idle seat while its runtime is being verified belongs to no client");
  store.agents.setStatus(ids.tdx, "active");
  try {
    const held = text(await build().agentsIndex());
    assert.ok(held.includes(`Shipped Agent ${ids.tdx} A monthly seat Held by a client Not shown while a client holds it 0 seat months`), "a held seat agent's skills are its client's choice, and are not shown");
  } finally {
    store.agents.setStatus(ids.tdx, "idle");
  }
});

test("the public desk record shows measured timing and fees without disclosing assignments or confusing credit with work", async (t) => {
  const local = openStore(join(dir, "run-records"));
  t.after(() => local.close());
  for (const id of [ids.dev, ids.bare, ids.tdx]) local.agents.add(store.agents.get(id)!);
  const views = build({ store: local });
  const { db } = local;
  db.exec(`insert into tasks (id, product, quote_id, agent_id, client, payment_key, state, created_at, updated_at, brief, deliverable)
    values ('run1','run','q1','1','client','p1','delivered',10,500,'secret assignment','{"meter":{"apiSpend":"10000"},"summary":"secret report"}'),
      ('run2','run','q2','1','client','p2','opening',30,90,'secret prompt',null);
    insert into task_events (task_id,at,to_state) values ('run1',90,'delivered')`);
  const early = await views.agentData(ids.dev);
  assert.equal(early?.runs?.open, 1, "open tasks survive a desk with no payment till");
  assert.equal(early?.runs?.timed, 0);
  db.exec(`create table till_payments(id text, task_id text, state text, amount text, released text, refunded text);
    insert into till_payments values ('p1','run1','split','1000000','510000','490000');
    create table run_usage(task_id text, at integer);
    insert into run_usage values ('run1', 18)`);
  const old = await views.agentData(ids.dev);
  assert.equal(old?.runs?.timed, 1, "older desk payments can still support timings");
  assert.equal(old?.runs?.paidLeads, 0);
  db.exec(`alter table till_payments add column agent_wallet text;
    alter table till_payments add column agent_tx text;
    alter table till_payments add column specialist_id text;
    alter table till_payments add column specialist_fee text;
    alter table till_payments add column specialist_paid text;
    alter table till_payments add column specialist_tx text`);
  db.prepare(`update till_payments set agent_wallet = ?, agent_tx = ?, specialist_id = ?, specialist_fee = '100000',
    specialist_paid = '100000', specialist_tx = ?`).run(w.accounts.agent.address, `0x${"a".repeat(64)}`, ids.bare, `0x${"b".repeat(64)}`);
  const page = text((await views.agentPage(ids.dev))!);
  assert.match(page, /Runs on this desk 1 open lead run/);
  assert.match(page, /Across 1 settled lead run, the median time to the first recorded model turn was 8s/);
  assert.match(page, /Median time to delivery was 1m 20s/);
  assert.match(page, /0.4 USDG for 1 run as lead/);
  const specialist = text((await views.agentPage(ids.bare))!);
  assert.match(specialist, /0.1 USDG for 1 specialist call/);
  assert.doesNotMatch(specialist, /Median time/);
  const list = text(await views.agentsIndex());
  assert.match(list, /1 paid specialist call/);
  assert.match(list, /1m 20s median delivery across 1 settled run/);
  assert.doesNotMatch(page + specialist + list + JSON.stringify(await views.agentData(ids.dev)), /secret (assignment|report|prompt)/);
  assert.equal((await views.agentData(ids.tdx))?.runs, undefined);
  assert.equal((await views.agentData(ids.other))?.runs, undefined);
});

test("a product page shows earned first, commissioned apart, and the listing", () => {
  const views = build();
  const page = text(views.productPage("shop")!);
  const earned = page.indexOf("Earned: 2 USDG");
  const commissioned = page.indexOf("Commissioned: 3 USDG");
  assert.ok(earned >= 0 && commissioned > earned);
  assert.doesNotMatch(page, /(^|[^.\d])(5|3\.5|6\.5) USDG/, "totals are never added together");
  assert.ok(page.includes("1 earned payment made on jobs for wallets Shipped Agents runs is left out of it."));
  assert.ok(page.includes("Sells <data> for research.") && page.includes("Site shop.example.com") && page.includes("Hosts shop.example.com") && page.includes("Approved versions"));
  assert.ok(!page.includes("Related"), "two labels only");
  assert.ok(page.includes("Earned payments") && page.includes("Commissioned payments"));

  const unlisted = text(views.productPage("tools")!);
  assert.ok(unlisted.includes("Earned: None yet") && unlisted.includes("1 payment still pending is listed and not counted"));
  assert.ok(unlisted.includes(LEGEND.commissioned) && unlisted.includes("This product is not listed in the catalog."));
  assert.equal(views.productPage("nope"), null);
  assert.equal(views.productData("tools")!.payments.commissioned.pages, 1, "a label with no payments still has one page");

  const data = views.productData("shop")!;
  assert.deepEqual(data.totals.earned.totals.map((t) => t.amount), ["2000000"]);
  assert.deepEqual([data.totals.earned.payments, data.totals.earned.clients], [1, 1], "a call at no charge is not counted as demand");
  assert.ok(data.payments.earned.items.every((p) => p.amount.value !== "0"), "nor listed");
  assert.deepEqual(Object.keys(data.totals), ["earned", "commissioned"]);
  assert.deepEqual(Object.keys(data.payments), ["earned", "commissioned"]);
  assert.equal(views.productData("shop", { label: "earned" })!.shown, "earned");
  assert.doesNotMatch(page, BANNED);
});

test("a product page counts a payee's payments only once that wallet signed for the product, and says which did not", () => {
  const claimed: ProductDetail = { ...listing, payees: [shop, tools], provenPayees: [shop] };
  const views = build({ listing: (id) => (id === "shop" ? claimed : null) });
  assert.equal(views.productData("shop")!.payments.earned.total, 2, "the payment to tools' payee is not counted toward shop");
  const page = text(views.productPage("shop")!);
  assert.ok(page.includes(`${shop} Signed for this product.`));
  assert.ok(page.includes(`${tools} Not signed for this product, so payments to it are not counted here.`));
  assert.doesNotMatch(page, BANNED);
});

test("the routes serve HTML and JSON with caching headers, the ledger export with an ETag, and plain 404s", async () => {
  const app = new Hono();
  mountRecord(app, { site: build(), record });
  const index = await app.request("/agents");
  assert.equal(index.status, 200);
  assert.match(index.headers.get("cache-control")!, /^public, max-age=60/);
  assert.equal((await app.request("/agents?provider=nobody")).status, 404);
  const json = (await (await app.request("/agents.json?provider=shipped")).json()) as { total: number };
  assert.equal(json.total, 3);

  const missing = await app.request("/agents/99");
  assert.equal(missing.status, 404);
  assert.match(await missing.text(), /No agent 99 is on the record: no desk on this Engagement Registry runs it\.[\s\S]*href="\/agents"/);
  const data = await app.request("/agents/99/data.json");
  assert.equal(data.status, 404);
  assert.equal(((await data.json()) as { detail: string }).detail, "No agent 99 is on the record: no desk on this Engagement Registry runs it. Every agent is listed at /agents.json.");

  const exported = await app.request("/agents/1/ledger.jsonl");
  assert.equal(exported.status, 200);
  const lines = (await exported.text()).trim().split("\n");
  assert.equal(lines.length, 11);
  assert.ok(lines.every((line) => canonical(JSON.parse(line)) === line));
  const etag = exported.headers.get("etag")!;
  assert.equal((await app.request("/agents/1/ledger.jsonl", { headers: { "if-none-match": etag } })).status, 304);
  assert.equal((await app.request("/agents/4/ledger.jsonl")).status, 404, "another provider's agent has no ledger here");
  assert.equal((await app.request("/agents/77/ledger.jsonl")).status, 404);
  assert.ok(!existsSync(join(dir, "ledgers", "77.jsonl")), "an unknown id opens no ledger");

  await record.checkpoint("1", "schedule");
  const checkpoints = (await (await app.request("/agents/1/checkpoints.json")).json()) as { checkpoints: unknown[]; latest: { count: number; attestation: { type: string } } };
  assert.equal(checkpoints.checkpoints.length, 1);
  assert.equal(checkpoints.latest.count, 11);
  assert.equal(checkpoints.latest.attestation.type, "dev");
  assert.equal((await app.request("/agents/1/checkpoints/0.json")).status, 200);
  assert.equal((await app.request("/agents/1/checkpoints/7.json")).status, 404);
  assert.ok(text(await (await app.request("/agents/1")).text()).includes("comes from a development runtime, so it is not attested"));

  assert.equal((await app.request("/products/shop")).status, 200);
  assert.equal(((await (await app.request("/products/shop/data.json")).json()) as { id: string }).id, "shop");
  assert.equal((await app.request("/products/nope")).status, 404);
});

test("the public Priors check is opt-in and separate from the work record", async () => {
  const calls: string[] = [];
  const snapshot = { query: { agent: 2 }, block: 142120902, timestamp: 1797708912, attestations: { chain: "eip155:4663" } };
  const entry = { agentId: 2, record: { loansRepaid: 3, activeLoans: 1, defaulted: false, frozen: true, ownerDefaulted: true } };
  const answers = [
    { ...snapshot, verdict: "repaid", agents: [entry] },
    { ...snapshot, verdict: "no record", agents: [] },
    { ...snapshot, verdict: "untrusted", agents: [] },
  ];
  const fetchPriors: typeof fetch = async (url) => {
    calls.push(String(url));
    return Response.json(answers.shift());
  };
  const app = new Hono();
  const site = build({ config: configWith(config, { dev: false, chainId: 4663 }), fetchPriors });
  mountRecord(app, { site, record });
  const path = "/agents/2/priors";
  const page = await (await app.request("/agents/2")).text();
  assert.ok(page.includes(`href="${path}" rel="nofollow"`));
  assert.doesNotMatch(await (await app.request("/agents/2/data.json")).text(), /priors/i);
  assert.equal((await app.request("/agents/99/priors")).status, 404);
  assert.equal((await app.request("/agents/02/priors")).status, 404);
  assert.equal((await app.request(path, { method: "HEAD" })).status, 204);
  assert.equal((await app.request(path, { headers: { "sec-purpose": "prefetch" } })).status, 204);
  assert.equal(calls.length, 0);

  const check = await app.request(path);
  assert.equal(check.status, 200);
  assert.match(check.headers.get("cache-control")!, /^public, max-age=30/);
  assert.equal(check.headers.get("referrer-policy"), "no-referrer");
  const body = await check.text();
  assert.ok(body.includes('href="/agents/2"') && body.includes('href="https://priors.trade/agent?id=2"'));
  assert.doesNotMatch(body, /priors.trade\/invite|#bond/);
  const summary = text(body);
  for (const line of ["Loans repaid 3", "Open loans 1", "frozen", "default by the current owner", "block 142120902"]) assert.ok(summary.includes(line));
  assert.deepEqual(calls, ["https://priors.trade/api/check?agent=2"]);

  const none = await app.request(path);
  assert.equal(none.status, 200);
  assert.match(await none.text(), /no loan record/);
  const failed = await app.request(path);
  assert.equal(failed.status, 502);
  assert.equal(failed.headers.get("cache-control"), "no-store");
  const message = await failed.text();
  assert.match(message, /could not read the Priors record/);
  assert.doesNotMatch(message, /untrusted|no loan record/);
});

test("development desks and other chains never ask Priors about an agent", async () => {
  let calls = 0;
  for (const settings of [{ dev: true, chainId: 4663 }, { dev: false, chainId: 31337 }]) {
    const site = build({ config: configWith(config, settings), fetchPriors: async () => { calls++; return Response.error(); } });
    const app = new Hono();
    mountRecord(app, { site, record });
    assert.doesNotMatch(await (await app.request("/agents/2")).text(), /priors/i);
    assert.equal((await app.request("/agents/2/priors")).status, 404);
  }
  assert.equal(calls, 0);
});

test("a blocked payee named in the config never appears on a page, in a JSON twin or in an export", async () => {
  const views = build();
  const app = new Hono();
  mountRecord(app, { site: views, record });
  const outputs: string[] = [await views.agentsIndex(), JSON.stringify(views.agentsData({}))];
  for (const id of Object.values(ids)) outputs.push((await views.agentPage(id)) ?? "", JSON.stringify(await views.agentData(id)));
  for (const id of ["shop", "tools", "nope"]) outputs.push(views.productPage(id) ?? "", JSON.stringify(views.productData(id)));
  for (const path of ["/agents", "/agents.json", "/agents/1", "/agents/1/data.json", "/agents/1/ledger.jsonl", "/agents/1/checkpoints.json", "/products/shop/data.json", "/products/tools"]) outputs.push(await (await app.request(path)).text());
  const hits = outputs.filter((o) => o.toLowerCase().includes(blocked.slice(2).toLowerCase()));
  assert.deepEqual(hits, []);
  assert.ok(outputs.every((o) => !/blocked/i.test(o.replace(/<style>[\s\S]*?<\/style>/, ""))), "no output says a payee was blocked");
});

test("the page stays up with a plain notice when the chain cannot be read", async () => {
  const down = new Proxy(w.reads, {
    get(target, prop, receiver) {
      if (prop === "readContract") return async () => Promise.reject(new Error("HTTP request failed."));
      return Reflect.get(target, prop, receiver);
    },
  });
  const views = build({ reads: down });
  const page = text((await views.agentPage(ids.dev))!);
  assert.ok(page.includes("Robinhood Chain could not be read just now."));
  assert.ok(page.includes("Who hired it") && page.includes("Earned"));
  assert.ok(text(await views.agentsIndex()).includes("4 agents"));
});

test("a transfer is shown as one: hires end at it, the provider lapses and the evidence stops applying", async () => {
  const events = identityEvents(w);
  await events.transfer(1n, w.accounts.agent.address, w.accounts.clientB.address);
  await index.sync();
  const page = text((await build().agentPage(ids.dev))!);
  assert.ok(page.includes("This agent was transferred on"), page.slice(0, 600));
  assert.ok(page.includes("ended at the transfer on"));
  assert.ok(!page.includes(" Active "));
  assert.ok(page.includes("No provider is named for this agent right now."));
  assert.ok(page.includes("No current evidence."));
  assert.ok(page.includes(`transferred from ${w.accounts.agent.address.slice(0, 6)}`) && page.includes("agent wallet cleared"));
});

/** An agent another provider (client A) runs, with whatever evidence and terms URIs it chooses to write. */
async function providedBy(evidenceURI: string, terms: string[]) {
  const { clientA, wallet } = w.accounts;
  const agentId = await addAgentWith(w, wallet, clientA);
  const { writeRegistry, sender } = await import("../src/registry.ts");
  const { createWalletClient, http, keccak256, stringToBytes } = await import("viem");
  const { chainOf } = await import("../src/chain.ts");
  const writes = writeRegistry(sender(w.reads, createWalletClient({ account: clientA, chain: chainOf(31337, [w.url]), transport: http(w.url) }), clientA), w.registry);
  await writes.setRuntime(agentId, "dev", `0x${"11".repeat(32)}`, evidenceURI, `0x${"22".repeat(32)}`);
  const at = (await w.reads.getBlock()).timestamp;
  for (const [i, termsURI] of terms.entries()) await writes.openEngagement({ agentId, client: clientA.address, provider: clientA.address, start: 0n, end: 0n, termsHash: keccak256(stringToBytes(termsURI)), nonce: BigInt(i + 1) * 1_000n + agentId, deadline: at + 3_600n }, termsURI, "0x");
  await index.sync();
  return agentId;
}

test("an evidence URI that is not a URL does not take its agent's page down", async () => {
  const broken = await providedBy("not a url", []);
  const app = new Hono();
  mountRecord(app, { site: build(), record });
  const response = await app.request(`/agents/${broken}`);
  assert.equal(response.status, 200);
  const page = text(await response.text());
  assert.ok(page.includes("The runtime record points to an address that is not a web address") && page.includes("Document At an address that is not a web address"));
});

test("a provider's terms URIs are links only when they are web addresses, and every record page carries a policy that runs no script", async () => {
  const unsafeLinks = await providedBy("https://hostile.example/evidence.json", ["javascript:alert(document.domain)", "data:text/html,<script>alert(1)</script>", "https://terms.example/hostile"]);
  const app = new Hono();
  mountRecord(app, { site: build(), record });
  const html = await (await app.request(`/agents/${unsafeLinks}`)).text();
  assert.doesNotMatch(html, /javascript:|data:text/);
  assert.ok(html.includes('href="https://terms.example/hostile"') && html.includes('href="https://hostile.example/evidence.json"'));
  assert.equal(text(html).match(/Terms at an address that is not a web address/g)?.length, 2);

  const style = html.match(/<style>([\s\S]*?)<\/style>/)![1]!;
  const hash = `'sha256-${createHash("sha256").update(style).digest("base64")}'`;
  for (const path of [`/agents/${unsafeLinks}`, "/agents", "/agents/1", "/products/shop", "/agents/99"]) {
    const r = await app.request(path);
    const policy = r.headers.get("content-security-policy") ?? "";
    assert.deepEqual(policy.split("; ").sort(), ["base-uri 'none'", "default-src 'none'", "font-src 'self'", "form-action 'none'", "frame-ancestors 'none'", `style-src ${hash}`].sort(), path);
    assert.equal(r.headers.get("x-frame-options"), "DENY", path);
    assert.equal(r.headers.get("referrer-policy"), "no-referrer", path);
    assert.ok((await r.text()).includes(style), `${path} styles itself with the stylesheet the policy names`);
  }
});

test("an agent's page shows no picture beside its hires, and its data names none, even for a hire whose terms carry a figure", async () => {
  const [first] = index.engagements(ids.dev);
  store.quotes.add({ id: "fig-q1", product: "job", agent_id: ids.dev, client: first!.client, caller: null, terms: JSON.stringify({ figure: { seed: "5b0e7c2a-1d3f-4a6b-8c9d-0e1f2a3b4c5d", version: 31 }, skills: [] }), terms_hash: first!.termsHash, message: "{}", price: "1", expires_at: 0 });
  const site = build();
  assert.doesNotMatch((await site.agentPage(ids.dev))!, /agent-figure|agent-core|<canvas|\/web\/kit\//);
  for (const e of (await site.agentData(ids.dev))!.hirers.flatMap((h) => h.engagements)) assert.ok(!("figure" in e));
});

test("a payment the chain shows used is shown paid, as a settled one is, and an open one pending", () => {
  assert.deepEqual((["settled", "used", "sent", "pending"] as const).map(shownStatus), ["paid", "paid", "pending", "pending"]);
});

test("every record page carries the web app's links, so a reader can hire or connect a wallet from it", () => {
  const html = layout("Agents · Shipped Agents", "<h1>Agents</h1>");
  for (const l of [...PRODUCT_NAV, ...RECORD_NAV, WORK_LINK]) assert.ok(html.includes(`<a href="${l.href}">${l.label}</a>`), l.label);
  assert.ok(html.includes(`<a class="connect" href="/work#connect">Connect wallet</a>`), "the wallet link opens the app's picker");
  assert.equal(CONNECT_LINK.href, "/work#connect");
});
