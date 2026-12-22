import { test } from "node:test";
import assert from "node:assert/strict";
import { getAddress } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { checkSkill, readDir, toBundle } from "../src/skills/check.ts";
import { conflictsOf, matches, noFilters, publishers, reachOf, readBundle, shown, type Bundled } from "../web/catalog.ts";
import { emptyBuild, linkOf, problemsOf, withLink } from "../web/console.ts";
import type { Listing } from "../web/types.ts";

const prices = await readBundle(toBundle(readDir("examples/price-history")));
const crm = await readBundle(toBundle(readDir("examples/crm-lookup")));
const shopOwner = getAddress("0x8ba1f109551bD432803012645Ac136ddd64DBA72");
const other = privateKeyToAccount(generatePrivateKey()).address;

const listing = (id: string, patch: Partial<Listing> = {}, skill: Partial<Listing["skill"]> = {}): Listing => ({
  id,
  name: id.replace(/-/g, " ").replace(/^./, (c) => c.toUpperCase()),
  description: `Everything about ${id}, for agents that need it.`,
  site: `https://${id}.example.com`,
  owner: other,
  payees: [],
  provenPayees: [],
  version: 1,
  skill: { name: id, version: "1.0.0", hash: `0x${"0".repeat(64)}`, hosts: [], ...skill },
  listedAt: 1,
  updatedAt: 1,
  ...patch,
});

const catalog: Listing[] = [
  listing("crm-lookup", {}, { hosts: ["api.crm.example.com", "mcp.crm.example.com"] }),
  listing("notes-helper"),
  listing("price-history", { owner: shopOwner, payees: [shopOwner], description: "Daily closes for tokens and stocks." }, { hosts: ["prices.example.com"] }),
];
const read = new Map<string, Bundled>([
  ["crm-lookup", crm],
  ["price-history", prices],
]);

test("catalog: a served bundle is read with the desk's own checker, so its hash is the one the CLI computes", () => {
  assert.equal(prices.hash, checkSkill(readDir("examples/price-history")).hash);
  assert.deepEqual(prices.manifest?.hosts, ["prices.example.com"]);
  assert.equal(prices.manifest?.spend[0]?.perJob, "500000");
  assert.deepEqual(crm.manifest?.secrets, ["CRM_API_KEY", "CRM_MCP_TOKEN"]);
  assert.ok(prices.page && !prices.page.startsWith("---"), "the page is SKILL.md after its front matter");
});

test("catalog: search covers name, description, publisher and hosts, and every word must match", () => {
  assert.equal(matches(catalog[2]!, "price"), true);
  assert.equal(matches(catalog[2]!, "CLOSES stocks"), true);
  assert.equal(matches(catalog[2]!, shopOwner.slice(0, 10).toLowerCase()), true);
  assert.equal(matches(catalog[0]!, "mcp.crm"), true);
  assert.equal(matches(catalog[0]!, "crm prices"), false);
});

test("catalog: filters narrow the list and never reorder it, and a skill not read yet is never hidden by the secret filter", () => {
  assert.deepEqual(shown(catalog, noFilters(), read).map((l) => l.id), ["crm-lookup", "notes-helper", "price-history"]);
  assert.deepEqual(shown(catalog, { ...noFilters(), web: true }, read).map((l) => l.id), ["crm-lookup", "price-history"]);
  assert.deepEqual(shown(catalog, { ...noFilters(), pays: true }, read).map((l) => l.id), ["price-history"]);
  assert.deepEqual(shown(catalog, { ...noFilters(), secret: true }, read).map((l) => l.id), ["crm-lookup", "notes-helper"], "notes-helper's files are not read yet");
  assert.deepEqual(shown(catalog, { ...noFilters(), publisher: shopOwner.toLowerCase() as never }, read).map((l) => l.id), ["price-history"]);
  assert.deepEqual(shown(catalog, { ...noFilters(), query: "example.com" }, read).map((l) => l.id), ["crm-lookup", "price-history"], "a host search keeps name order");
  assert.deepEqual(publishers(catalog), [other, shopOwner]);
});

test("catalog: the reach sheet is the union across the loadout, and a payee is Commissioned only when the client publishes its skill", () => {
  const both = [catalog[0]!, catalog[2]!];
  const reach = reachOf(both, read, other);
  assert.deepEqual(reach.hosts.map((h) => h.host), ["api.crm.example.com", "mcp.crm.example.com", "prices.example.com"]);
  assert.deepEqual(reach.payees.map((p) => [p.address, p.mark, p.skills]), [[shopOwner, "earned", ["price-history"]]]);
  assert.equal(reachOf(both, read, shopOwner).payees[0]!.mark, "commissioned");
  assert.deepEqual(reach.spend.map((s) => [s.skill, s.chainId, s.perCall, s.perJob, s.perDay]), [["price-history", 4663, 50_000n, 500_000n, 2_000_000n]]);
  assert.deepEqual(reach.secrets.map((s) => s.name), ["CRM_API_KEY", "CRM_MCP_TOKEN"]);
  assert.deepEqual(reach.servers.map((s) => [s.skill, s.name, s.host, s.tools]), [["crm-lookup", "crm", "mcp.crm.example.com", ["search_contacts", "get_contact"]]]);
  assert.deepEqual(reachOf([catalog[1]!], read, null).unread, ["notes-helper"]);
});

test("catalog: a chosen skill the page could not read is unread, never an empty reach, and the quote waits for it", () => {
  const nothing = reachOf([], new Map(), null, [], ["price-history", "crm-lookup"]);
  assert.deepEqual(nothing.unread, ["price-history", "crm-lookup"], "the catalog list did not arrive");
  assert.deepEqual([nothing.hosts, nothing.payees, nothing.spend, nothing.secrets, nothing.servers], [[], [], [], [], []]);
  const broken = new Map([...read, ["price-history", { ...read.get("price-history")!, manifest: null }]]);
  assert.deepEqual(reachOf([catalog[2]!], broken, null).unread, ["price-history"], "files that do not parse are unread too");
  const config = { engagementRegistry: "0x01", till: "0x02", revenueWallet: "0x03", prices: { jobMin: "1", jobMax: "2", run: "3", seat: "4" }, takesWork: true, workerBondBps: 1000, seats: { grace: 604800, renewWindow: 604800, markupBps: 0, modelCap: "50000000", spendCap: "50000000" } };
  const seat = { ...emptyBuild(), product: "seat" as const, brief: "Keep a note on every new x402 seller on Base each week.", skills: ["price-history"] };
  assert.equal(problemsOf(seat, { config, client: null, now: 0, listed: null, unread: ["price-history"] }).skills.skills, "This page has not read what price-history lets the agent do. The quote waits until every chosen skill is read.");
  assert.deepEqual(problemsOf(seat, { config, client: null, now: 0, listed: null, unread: [] }).skills, {});
});

test("catalog: conflicts are said at the skills that cause them, over the limit blocking and a shared secret name advice", () => {
  const twin = listing("crm-twin", {}, { hosts: ["api.crm.example.com"] });
  const reach = reachOf([catalog[0]!, twin], new Map([...read, ["crm-twin", crm]]), null);
  const shared = conflictsOf(["crm-lookup", "crm-twin"], reach, 20);
  assert.deepEqual(shared.map((c) => [c.kind, c.skills]), [["advice", ["crm-lookup", "crm-twin"]], ["advice", ["crm-lookup", "crm-twin"]]]);
  assert.match(shared[0]!.message, /crm-lookup and crm-twin each ask for a secret named CRM_API_KEY/);
  const many = Array.from({ length: 22 }, (_, i) => `s${i}`);
  const over = conflictsOf(many, reachOf([], read, null), 20);
  assert.deepEqual(over.map((c) => [c.kind, c.skills]), [["blocking", ["s20", "s21"]]]);
  assert.match(over[0]!.message, /at most 20 skills, and this one would have 22/);

  // A job has no vault, so a skill that asks for a secret stops its quote, at that skill's line.
  const forJob = conflictsOf(["crm-lookup", "crm-twin", "price-history"], reachOf([catalog[0]!, twin, catalog[2]!], new Map([...read, ["crm-twin", crm]]), null), 20, "job");
  assert.deepEqual(forJob.map((c) => [c.kind, c.skills]), [["blocking", ["crm-lookup"]], ["blocking", ["crm-twin"]]]);
  assert.equal(forJob[0]!.message, "crm-lookup needs a secret, such as an API key, which only a monthly seat can hold. Take a seat to use it, or pick another skill for the job.");
  assert.match(conflictsOf(many, reachOf([], read, null), 20, "job")[0]!.message, /^A job takes at most 20 skills/);
  const [task] = conflictsOf(["crm-lookup"], reachOf([catalog[0]!], read, null), 20, "task");
  assert.equal(task!.kind, "blocking");
  assert.match(task!.message, /another skill for the task/);
});

test("catalog: a chosen skill no longer listed stops the quote, and a link adds skills without replacing the loadout", () => {
  const config = { engagementRegistry: "0x01", till: "0x02", revenueWallet: "0x03", prices: { jobMin: "1", jobMax: "2", run: "3", seat: "4" }, takesWork: true, workerBondBps: 1000, seats: { grace: 604800, renewWindow: 604800, markupBps: 0, modelCap: "50000000", spendCap: "50000000" } };
  const seat = { ...emptyBuild(), product: "seat" as const, brief: "Keep a note on every new x402 seller on Base each week.", skills: ["price-history", "gone-skill"] };
  assert.match(problemsOf(seat, { config, client: null, now: 0, listed: ["price-history"] }).skills.skills!, /gone-skill is no longer in the catalog/);
  assert.deepEqual(problemsOf(seat, { config, client: null, now: 0, listed: null }).skills, {}, "before the catalog is read, nothing is assumed gone");
  assert.deepEqual(linkOf("#product=seat&skills=price-history,crm-lookup,Bad_Id,price-history"), { product: "seat", skills: ["price-history", "crm-lookup"], job: {}, run: {} });
  const linked = withLink({ ...emptyBuild(), product: "job", skills: ["crm-lookup"] }, linkOf("product=seat&skills=price-history"));
  assert.deepEqual([linked.product, linked.skills], ["seat", ["crm-lookup", "price-history"]]);
});
