import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { keccak256, stringToBytes, type Address, type Hash, type Hex, type PrivateKeyAccount } from "viem";
import { signSeatRead } from "../src/access.ts";
import { createClient } from "../src/client.ts";
import { CLIENT_OUTDATED } from "../src/desk.ts";
import { chainChecks, type Report } from "../src/client/report.ts";
import { indexer, type Indexer } from "../src/indexer.ts";
import { bundleQuoteSchema, bundleViewSchema } from "../src/hiring.ts";
import { figures, hiresV1, storeHires, type Hire } from "../src/numbers.ts";
import { pages } from "../src/pages.ts";
import { seatTerms, teamIn } from "../src/team.ts";
import { verifyNumbers } from "../src/verify.ts";
import { z } from "zod";
import { deskWorld, until, type DeskWorld } from "./desk-world.ts";

/** Teams of seats hired with one signature: what the registry records, and how each seat is still found from it. */
let d: DeskWorld;
let index: Indexer;
/** How the next settlement goes wrong: its answer lost after the money landed, or its receipt not seen yet. */
const settling = { next: null as "lost" | "pending" | null };
before(async () => {
  d = await deskWorld({
    facilitator: (inner) => ({
      ...inner,
      async settle(payload, requirements) {
        const how = settling.next;
        if (!how) return inner.settle(payload, requirements);
        const result = await inner.settle(payload, requirements);
        return how === "lost" ? { success: false, errorReason: "transaction_failed", errorMessage: "The request took too long to respond.", transaction: "", network: result.network } : { success: false, errorReason: "settlement_pending", errorMessage: "No receipt yet.", transaction: result.transaction, network: result.network };
      },
    }),
  });
  index = indexer({ db: d.store.db, reads: d.w.reads, registry: d.w.registry, confirmations: 0n });
});
after(() => d.stop());

const SEAT = 3_000_000n;
const DAY = 86_400;
const now = () => Math.floor(Date.now() / 1000);
const brief = "Answer our partner inbox and keep notes on every thread.";
const seatOf = (client: Address) => ({ product: "seat" as const, client, brief });

/** The published client on this desk, counting the requests it makes and the signatures it asks for. */
function library(account: PrivateKeyAccount, limit = "1000") {
  const requests: Request[] = [];
  const signed: string[] = [];
  const wallet = { ...account, signTypedData: async (data: never) => (signed.push((data as { primaryType: string }).primaryType), account.signTypedData(data)) } as PrivateKeyAccount;
  const client = createClient({ desk: "http://desk.test", chainId: 31337, registry: d.w.registry, rpc: d.w.url, wallet, limit, fetch: d.fetcher("203.0.113.7", requests) });
  return { client, requests, signed };
}

async function quoted(client: PrivateKeyAccount, seats: number) {
  const res = await d.post("/v1/bundles", { seats, request: seatOf(client.address) });
  assert.equal(res.status, 201, await res.clone().text());
  return bundleQuoteSchema.parse(await res.json());
}
const pay = (client: PrivateKeyAccount, id: string, body: unknown) => d.payer(client)(`http://desk.test/v1/bundles/${id}/pay`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
async function hired(client: PrivateKeyAccount, seats: number) {
  while (d.store.agents.idle("seat").length < seats) await d.addAgent("seat");
  const b = await quoted(client, seats);
  const res = await pay(client, b.bundleId, { signature: await d.sign(client, b.team) });
  assert.equal(res.status, 202, await res.clone().text());
  const tasks = ((await res.json()) as { tasks: { id: string; agentId: string }[] }).tasks;
  await until(() => tasks.every((t) => d.store.tasks.get(t.id)!.state === "working"), "the team to start", 30_000);
  return { b, tasks, engagement: BigInt(d.store.tasks.get(tasks[0]!.id)!.engagement_id!) };
}

/** Runs the till and the seats until every decided movement has reached the chain. */
async function settledTill() {
  await until(async () => {
    await d.holdings.tick();
    await d.till.push();
    return d.till.list(undefined, 10_000).every((p) => p.state !== "held" || !p.want);
  }, "the till to finish what it decided", 30_000);
}

/** The public record as it stands on chain now. */
async function record() {
  await index.sync();
  return pages({ config: d.config, reads: d.w.reads, store: d.store, index, recordOf: async () => null, books: d.books, desk: d.w.accounts.desk.address, products: [], agentReady: () => true } as never);
}
/** An agent's hires on its public page, as [client, engagement, active]. */
const hiresOn = async (agentId: string) => (await (await record()).agentData(agentId))!.hirers.flatMap((h) => h.engagements.map((e) => [h.client, e.id, e.active] as const));
const listed = () => storeHires({ config: d.config, store: d.store, till: d.till as never, index, desk: d.w.accounts.desk.address })();
const exported = () => listed().hires;

/** What `verify numbers` says about a hires export against the chain. */
async function complete(list: Hire[]) {
  const doc = { format: "x", asOf: now(), chainId: 31337, registry: d.w.registry, fromBlock: "0", providers: [d.w.accounts.desk.address], till: d.tillAddress, figures: [], excluded: [], ledgers: [], hires: "/numbers/hires.json" };
  const fetcher = (async (url: string | URL | Request) => {
    const path = new URL(url instanceof Request ? url.url : url).pathname;
    if (path === "/numbers.json") return Response.json(doc);
    if (path === "/numbers/hires.json") return Response.json({ hires: list });
    return d.request(path, {}, "198.51.100.9");
  }) as typeof fetch;
  const v = await verifyNumbers({ registry: d.w.registry, reads: d.w.reads, desk: "http://desk.test", allowUnattested: true, fetch: fetcher });
  return v.checks.find((c) => c.name === "hires_complete")!;
}

test("a hundred seats take two signatures, one payment and one engagement, well inside the desk's own rate limits", { timeout: 180_000 }, async () => {
  while (d.store.agents.idle("seat").length < 100) await d.addAgent("seat");
  const account = await d.client(400_000_000n);
  const before = await d.w.reads.getTransactionCount({ address: d.w.accounts.desk.address });
  const { client, requests, signed } = library(account);
  const { bundleId, tasks } = await client.takeSeats(seatOf(account.address), 100, { maxPrice: "300" });
  assert.deepEqual(signed, ["Engagement", "TransferWithAuthorization"], "the wallet asks twice");
  assert.ok(requests.length <= 8, `${requests.length} requests for a hundred seats`);
  const opened = await client.waitForSeats(bundleId);
  assert.ok(opened.length === 100 && opened.every((t) => t.state === "working"));
  assert.equal(await d.balance(account.address), 100_000_000n, "a hundred seats at 3 USDG");
  assert.equal(new Set(tasks.map((t) => d.store.tasks.get(t.id)!.engagement_id)).size, 1);
  assert.equal((await d.w.reads.getTransactionCount({ address: d.w.accounts.desk.address })) - before, 2, "the desk settles one payment and records one engagement");
  const view = bundleViewSchema.parse(await (await d.request(`/v1/bundles/${bundleId}`)).json());
  assert.equal(view.engagementId, d.store.tasks.get(tasks[0]!.id)!.engagement_id);
  assert.equal(d.store.agents.idle("seat").length, 0, "every seat is held");
});

test("one engagement names the first seat's agent, and its terms every seat by its agent and its own terms' hash", async () => {
  const account = await d.client(20_000_000n);
  const { b, tasks, engagement } = await hired(account, 3);
  const e = await d.w.reader.engagement(engagement);
  assert.equal(e.client, account.address);
  assert.equal(e.agentId.toString(), b.quotes[0]!.terms.agentId);
  const served = await (await d.request(`/v1/terms/${e.termsHash}`)).text();
  assert.equal(keccak256(stringToBytes(served)), e.termsHash, "the terms served are the ones the chain holds the hash of");
  const team = teamIn(served)!;
  assert.deepEqual(team.seats.map((s) => [s.agentId, s.termsHash]), b.quotes.map((q) => [q.terms.agentId, q.termsHash]));
  for (const [n, t] of tasks.entries()) {
    assert.equal(seatTerms(e, served, t.agentId), b.quotes[n]!.termsHash, "each seat's own terms are found from the team's");
    assert.equal((await d.request(`/v1/terms/${b.quotes[n]!.termsHash}`)).status, 200);
  }
  assert.equal(seatTerms(e, served, "999999"), null, "an agent the team does not name is not hired under it");
  assert.equal(seatTerms({ agentId: 999_999n, termsHash: e.termsHash }, served, tasks[1]!.agentId), null, "nor under an engagement the terms were not written for");

  // A report by the second seat's agent checks against the team's engagement; one by a stranger does not.
  const deliverable = { product: "seat", agentId: tasks[1]!.agentId, agentWallet: d.store.agents.get(tasks[1]!.agentId)!.wallet, client: account.address, engagementId: engagement.toString(), jobId: null, termsHash: b.quotes[1]!.termsHash, payments: [] };
  const terms = async (hash: Hash) => (await d.request(`/v1/terms/${hash}`)).text();
  const check = async (change: object, read: typeof terms | null = terms) => (await chainChecks("", "", { deliverable: { ...deliverable, ...change } } as unknown as Report, "parties", { reads: d.w.reads, chainId: 31337, registry: d.w.registry, ...(read ? { terms: read } : {}) })).checks[0]!;
  assert.deepEqual([(await check({})).ok, (await check({})).detail], [true, `Engagement ${engagement} on the Engagement Registry is this client's, for a team of seats, and its terms name this agent and these terms.`]);
  assert.equal((await check({ agentId: "999999" })).ok, false);
  assert.equal((await check({ termsHash: b.quotes[2]!.termsHash })).ok, false, "another seat's terms");
  assert.equal((await check({ client: d.w.accounts.clientA.address })).ok, false, "another client");
  assert.equal((await check({}, async () => served.replace(b.quotes[1]!.termsHash, b.quotes[2]!.termsHash))).ok, false, "terms that do not hash to the engagement's");
  assert.equal((await check({}, null)).ok, false, "without the terms, the engagement names another agent");
});

test("a signature that is not over the team's engagement takes no seat and charges nothing", async () => {
  while (d.store.agents.idle("seat").length < 2) await d.addAgent("seat");
  const account = await d.client(20_000_000n);
  const other = await d.client();
  const b = await quoted(account, 2);
  const wrong: [string, Hex][] = [
    ["another wallet's", await d.sign(other, b.team)],
    ["over one seat's own engagement", await d.sign(account, b.quotes[0]!)],
    ["over a changed engagement", await d.sign(account, { typedData: { message: { ...b.team.typedData.message, end: String(now() + 60 * DAY) } } })],
  ];
  for (const [what, signature] of wrong) {
    const res = await pay(account, b.bundleId, { signature });
    assert.deepEqual([res.status, ((await res.json()) as { error: string }).error], [401, "bad_signature"], what);
  }
  for (const body of [{}, { signature: wrong[0]![1], signatures: [] }, { signatures: [wrong[0]![1]] }]) assert.equal((await pay(account, b.bundleId, body)).status, 400);
  const each = await Promise.all(b.quotes.map((q) => d.sign(account, q)));
  assert.equal((await pay(account, b.bundleId, { signatures: [await d.sign(account, b.team), each[1]!] })).status, 401, "the team's signature does not stand for one seat's");
  assert.equal(await d.balance(account.address), 20_000_000n);
  assert.ok(b.quotes.every((q) => d.store.agents.get(q.terms.agentId)!.status === "idle"));

  const ok = await pay(account, b.bundleId, { signatures: each });
  assert.equal(ok.status, 202, "a client may still sign seat by seat");
  const tasks = ((await ok.json()) as { tasks: { id: string }[] }).tasks;
  await until(() => tasks.every((t) => d.store.tasks.get(t.id)!.state === "working"), "both seats to start", 30_000);
  assert.equal(new Set(tasks.map((t) => d.store.tasks.get(t.id)!.engagement_id)).size, 2, "and each seat then has an engagement of its own");
});

test("an engagement that landed before the desk could record it is found by its signature, and never opened twice", async () => {
  while (d.store.agents.idle("seat").length < 2) await d.addAgent("seat");
  const account = await d.client(20_000_000n);
  const b = await quoted(account, 2);
  const signature = await d.sign(account, b.team);
  const open = d.w.deskWrites.openEngagement;
  let sent = 0;
  // The transaction lands and its answer is lost, as when the desk stops between the two.
  d.w.deskWrites.openEngagement = async (...args) => {
    sent++;
    await open(...args);
    throw new Error("the connection closed");
  };
  let reads = 0;
  const used = d.w.reader.nonceUsed;
  d.w.reader.nonceUsed = async (...args) => (sent && reads++ === 0 ? false : used(...args));
  let tasks: { id: string }[];
  try {
    const res = await pay(account, b.bundleId, { signature });
    assert.equal(res.status, 202);
    tasks = ((await res.json()) as { tasks: { id: string }[] }).tasks;
    await until(() => sent === 1 && tasks.every((t) => d.store.tasks.get(t.id)!.attempts > 0), "the opening to fail", 30_000);
  } finally {
    d.w.deskWrites.openEngagement = open;
    d.w.reader.nonceUsed = used;
  }
  assert.ok(tasks.every((t) => d.store.tasks.get(t.id)!.state === "opening"), "nothing is given up");
  await d.travel(3_600);
  await d.desk.tick();
  assert.ok(tasks.every((t) => d.store.tasks.get(t.id)!.state === "working"));
  assert.equal(sent, 1, "one transaction");
  const ids = (await d.w.reads.readContract({ address: d.w.registry, abi: [{ type: "function", name: "getClientEngagements", stateMutability: "view", inputs: [{ type: "address" }], outputs: [{ type: "uint256[]" }] }], functionName: "getClientEngagements", args: [account.address] })) as readonly bigint[];
  assert.equal(ids.length, 1);
});

test("a seat ended early leaves its team's engagement open for the others, and the last one ends it", async () => {
  const account = await d.client(20_000_000n);
  const { tasks, engagement } = await hired(account, 2);
  const end = (await d.w.reader.engagement(engagement)).end;
  await d.holdings.end(tasks[0]!.agentId, { reason: "The client asked to stop.", grace: false });
  assert.equal((await d.w.reader.engagement(engagement)).end, end, "the other seat works on under it");
  assert.ok(d.store.tasks.get(tasks[0]!.id)!.engagement_ended_at, "the ended seat is out of it");
  assert.equal(d.store.tasks.get(tasks[1]!.id)!.state, "working");
  await d.holdings.end(tasks[1]!.agentId, { reason: "The client asked to stop.", grace: false });
  assert.ok((await d.w.reader.engagement(engagement)).end < end, "and it ends on chain with the last seat");
});

test("a seat of a team renews on its own, with its caps read from the month it was hired for", async () => {
  const account = await d.client(30_000_000n);
  const { tasks, engagement } = await hired(account, 2);
  const seat = tasks[1]!.agentId;
  const h = d.store.seats.live(seat)!;
  await d.travel(h.ends_at - now() - 6 * DAY);
  const { client } = library(account);
  const { hire, task } = await client.takeSeat({ ...seatOf(account.address), agentId: seat }, { maxPrice: "10" });
  assert.equal((hire.quote.terms as { renews?: string }).renews, engagement.toString(), "it continues the team's month");
  await until(() => d.store.tasks.get(task.id)!.state === "working", "the renewal to open", 30_000);
  const own = await d.w.reader.engagement(BigInt(d.store.tasks.get(task.id)!.engagement_id!));
  assert.deepEqual([own.agentId.toString(), own.start], [seat, BigInt(h.ends_at)], "in an engagement of its own");
});

test("a client that cannot read a team's terms is told to update when it renews a team's seat, or may name the caps itself", async () => {
  const account = await d.client(30_000_000n);
  const { tasks } = await hired(account, 2);
  const [first, second] = tasks.map((t) => t.agentId);
  await d.travel(d.store.seats.live(first!)!.ends_at - now() - 6 * DAY);
  /** A renewal quote asked for as version 0.1.0 of the client does: with the holder's read proof, and no word on team terms. */
  const renewal = async (agentId: string, extra: object = {}, headers: Record<string, string> = {}) => {
    const res = await d.post("/v1/quotes", { ...seatOf(account.address), agentId, ...extra }, { ...(await signSeatRead(account, agentId, d.config.publicUrl, now())), ...headers });
    return { status: res.status, body: (await res.json()) as { error?: string; detail?: string } };
  };
  const refused = await renewal(second!);
  assert.deepEqual([refused.status, refused.body.error, refused.body.detail], [409, "client_outdated", CLIENT_OUTDATED]);
  assert.equal((await renewal(second!, { caps: { model: "20", spend: "20" } })).status, 201, "the caps it names are all it checks");
  assert.equal((await renewal(first!)).status, 201, "it reads the first seat's month right");
  assert.equal((await renewal(second!, {}, { "x-team-terms": "shipped-agents/team-terms/v1" })).status, 201, "a client that reads team terms says so");
  assert.equal((await d.post("/v1/quotes", { ...seatOf(account.address), agentId: second })).status, 201, "and a quote asked for without the holder's proof is as before");
});

test("the public record lists a team's hire on every seat's agent, and verify numbers holds the export to the team's terms", async () => {
  const account = await d.client(20_000_000n);
  const { b, tasks, engagement } = await hired(account, 3);
  await d.holdings.end(tasks[2]!.agentId, { reason: "The client asked to stop.", grace: true });
  const views = await record();
  for (const [n, t] of tasks.entries()) {
    const data = (await views.agentData(t.agentId))!;
    const hire = data.hirers.flatMap((h) => (h.client === account.address ? h.engagements : [])).find((e) => e.id === engagement.toString())!;
    assert.equal((hire as { team?: number }).team, 3, `agent ${t.agentId}`);
    assert.equal(hire.active, n !== 2, "a seat that ended is out of its team");
  }
  assert.match((await views.agentPage(tasks[1]!.agentId))!, /One of 3 seats hired together\. Their one engagement's terms name every agent\./);

  const hires = exported();
  const mine = hires.filter((h) => h.engagementId === engagement.toString());
  assert.deepEqual(mine.map((h) => h.agentId).sort(), b.quotes.map((q) => q.terms.agentId).sort(), "one hire for each seat");
  const honest = await complete(hires);
  assert.ok(honest.ok, honest.detail);
  assert.match(honest.detail, /^The \d+ hires are exactly the ones in the \d+ engagements these providers opened on chain, each seat of a team counted\.$/);
  const second = mine.find((h) => h.agentId === tasks[1]!.agentId)!;
  assert.equal((await complete(hires.filter((h) => h !== second))).detail, `Engagement ${engagement} in the hires export differs from the chain.`, "a seat left out");
  assert.equal((await complete(hires.filter((h) => !mine.includes(h) || h.agentId === tasks[0]!.agentId))).ok, false, "a team shown as one hire");
  assert.equal((await complete([...hires, { ...second, agentId: "999999" }])).ok, false, "a seat the team does not name");
});

test("a bundle quoted by an earlier release has no team terms, and says to ask again", async () => {
  while (d.store.agents.idle("seat").length < 2) await d.addAgent("seat");
  const account = await d.client(20_000_000n);
  const b = await quoted(account, 2);
  d.store.db.prepare("update seat_bundles set terms = null, message = null, terms_hash = null where id = ?").run(b.bundleId);
  const res = await pay(account, b.bundleId, { signature: await d.sign(account, b.team) });
  assert.deepEqual([res.status, ((await res.json()) as { error: string }).error], [409, "no_team_terms"]);
  assert.equal(await d.balance(account.address), 20_000_000n);
});

test("a team's engagement that fails is tried once for all its seats, which wait together, and holds up no other client", { timeout: 60_000 }, async () => {
  while (d.store.agents.idle("seat").length < 6) await d.addAgent("seat");
  const account = await d.client(20_000_000n);
  const other = await d.client(20_000_000n);
  const b = await quoted(account, 5);
  const open = d.w.deskWrites.openEngagement;
  const chain = { stuck: null as Promise<void> | null, team: 0, other: 0 };
  d.w.deskWrites.openEngagement = async (message, ...rest) => {
    if (message.client !== account.address) return chain.other++ === 0 ? Promise.reject(new Error("the connection closed")) : open(message, ...rest);
    chain.team++;
    await chain.stuck;
    throw new Error("the connection closed");
  };
  let release = () => {};
  try {
    const res = await pay(account, b.bundleId, { signature: await d.sign(account, b.team) });
    const seats = ((await res.json()) as { tasks: { id: string }[] }).tasks.map((t) => t.id);
    const rows = () => seats.map((id) => d.store.tasks.get(id)!);
    await until(() => rows().every((t) => t.attempts === 1), "the first try to fail");
    await d.desk.idle();
    assert.equal(chain.team, 1);
    assert.equal(new Set(rows().map((t) => t.next_at)).size, 1, "every seat waits for the same try");

    const q = await d.quote(seatOf(other.address));
    const paid = await d.payer(other)(`http://desk.test/v1/quotes/${q.quoteId}/pay`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ signature: await d.sign(other, q) }) });
    const single = ((await paid.json()) as { task: { id: string } }).task.id;
    await until(() => d.store.tasks.get(single)!.attempts === 1, "the other client's first try to fail");
    await d.desk.idle();

    // Both are due. The team's transaction now waits for a receipt that does not come.
    chain.stuck = new Promise((resolve) => (release = resolve));
    d.store.db.prepare("update tasks set next_at = 0 where state = 'opening'").run();
    const pass = d.desk.tick();
    await until(() => d.store.tasks.get(single)!.state === "working", "the other client's seat to open meanwhile", 5_000);
    await pass;
    await d.desk.tick();
    assert.deepEqual([chain.team, rows().every((t) => t.state === "opening" && t.attempts === 1)], [2, true], "passes end while the one try for the team goes on");
    release();
    await d.desk.idle();
    assert.ok(rows().every((t) => t.attempts === 2 && t.next_at > now()), "and its failure counts once for each seat");

    d.w.deskWrites.openEngagement = open;
    const { did } = await d.desk.retry(seats[3]!);
    assert.equal(did, "ran the opening step");
    assert.ok(rows().every((t) => t.state === "working"), "an operator's retry of one seat opens the team");
  } finally {
    release();
    d.w.deskWrites.openEngagement = open;
  }
});

test("a seat that failed and was refunded is no hire on its agent's page, though its team's engagement is open", async () => {
  while (d.store.agents.idle("seat").length < 3) await d.addAgent("seat");
  const account = await d.client(20_000_000n);
  const b = await quoted(account, 3);
  const open = d.w.deskWrites.openEngagement;
  let release = () => {};
  const stuck = new Promise<void>((resolve) => (release = resolve));
  d.w.deskWrites.openEngagement = async (...args) => {
    await stuck;
    return open(...args);
  };
  let tasks: { id: string; agentId: string }[];
  try {
    const res = await pay(account, b.bundleId, { signature: await d.sign(account, b.team) });
    tasks = ((await res.json()) as { tasks: typeof tasks }).tasks;
    await until(() => tasks.every((t) => d.store.tasks.get(t.id)!.state === "opening"), "the payment to settle");
    // The first seat names the engagement on chain; the second is named by its terms alone.
    for (const t of tasks.slice(0, 2)) await d.desk.fail(t.id, "Its agent has to be repaired.");
  } finally {
    release();
    d.w.deskWrites.openEngagement = open;
  }
  await until(() => d.store.tasks.get(tasks[2]!.id)!.state === "working", "the third seat to open");
  await d.desk.tick();
  const engagement = d.store.tasks.get(tasks[2]!.id)!.engagement_id!;
  assert.equal((await d.w.reader.engagement(BigInt(engagement))).agentId.toString(), tasks[0]!.agentId);
  assert.deepEqual((await hiresOn(tasks[0]!.agentId)).filter(([client]) => client === account.address), []);
  assert.deepEqual((await hiresOn(tasks[1]!.agentId)).filter(([client]) => client === account.address), []);
  assert.deepEqual((await hiresOn(tasks[2]!.agentId)).filter(([client]) => client === account.address), [[account.address, engagement, true]]);
  const listed = (await record()).agentsData()!.agents;
  for (const [n, t] of tasks.entries()) assert.equal(listed.find((a) => a.agentId === t.agentId)!.activeHires, n === 2 ? 1 : 0);
  const check = await complete(exported());
  assert.ok(check.ok, `the export still lists every seat the terms name, the refunded ones with their refund: ${check.detail}`);
});

test("the first agent of a team whose own seat ended early works for a new client while the team's engagement still names it", async () => {
  const account = await d.client(20_000_000n);
  const { tasks, engagement } = await hired(account, 3);
  const first = tasks[0]!.agentId;
  await d.holdings.end(first, { reason: "The client asked to stop.", grace: false });
  await until(async () => (await d.holdings.tick(), d.store.agents.get(first)!.status === "idle"), "the seat to be wiped and offered again");

  const next = await d.client(20_000_000n);
  const q = await d.quote({ ...seatOf(next.address), agent: first });
  const paid = await d.payer(next)(`http://desk.test/v1/quotes/${q.quoteId}/pay`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ signature: await d.sign(next, q) }) });
  assert.equal(paid.status, 202, await paid.clone().text());
  const task = ((await paid.json()) as { task: { id: string } }).task.id;
  await until(() => d.store.tasks.get(task)!.state === "working", "the new client's seat to open");
  const own = d.store.tasks.get(task)!.engagement_id!;
  assert.equal(d.store.seats.live(first)!.client, next.address.toLowerCase());

  const at = BigInt(now());
  assert.deepEqual([await d.w.reader.isEngaged(BigInt(first), account.address, at), await d.w.reader.isEngaged(BigInt(first), next.address, at)], [true, true], "the registry shows both, until the team's month ends");
  const shown = await hiresOn(first);
  assert.deepEqual(shown.find(([, id]) => id === engagement.toString()), [account.address, engagement.toString(), false], "its page says the team's seat ended");
  assert.deepEqual(shown.filter(([, , active]) => active), [[next.address, own, true]], "and shows the new client as its one active hire");
  assert.match((await (await record()).agentPage(first))!, /until it was ended on [^.]+\.[^]*One of 3 seats hired together\./);

  const deliverable = { product: "seat", agentId: first, agentWallet: d.store.agents.get(first)!.wallet, client: next.address, engagementId: own, jobId: null, termsHash: q.termsHash, payments: [] };
  const [check] = (await chainChecks("", "", { deliverable } as unknown as Report, "parties", { reads: d.w.reads, chainId: 31337, registry: d.w.registry, terms: async (hash: Hash) => (await d.request(`/v1/terms/${hash}`)).text() })).checks;
  assert.ok(check!.ok, check!.detail);
  const numbers = await complete(exported());
  assert.ok(numbers.ok, numbers.detail);

  await d.holdings.end(first, { reason: "The client asked to stop.", grace: false });
  assert.deepEqual([(await d.w.reader.engagement(engagement)).end > at, (await d.w.reader.engagement(BigInt(own))).end <= BigInt(now() + 1)], [true, true], "ending the new seat leaves the team's engagement alone");
  assert.equal(d.store.tasks.get(tasks[1]!.id)!.state, "working");
});

test("a payment whose money landed though its settlement was reported failed is answered as paid, and one still settling says not to pay again", async () => {
  const account = await d.client(40_000_000n);
  while (d.store.agents.idle("seat").length < 4) await d.addAgent("seat");
  const { client } = library(account);
  settling.next = "lost";
  let team;
  try {
    team = await client.takeSeats(seatOf(account.address), 2, { maxPrice: "6" });
  } finally {
    settling.next = null;
  }
  assert.equal(await d.balance(account.address), 34_000_000n, "charged once");
  assert.deepEqual((await client.waitForSeats(team.bundleId)).map((t) => t.state), ["working", "working"], "and told so: the seats it paid for are its own");

  settling.next = "pending";
  let refused: unknown;
  try {
    await client.takeSeats(seatOf(account.address), 2, { maxPrice: "6" });
  } catch (error) {
    refused = error;
  } finally {
    settling.next = null;
  }
  const { code, message } = refused as { code: string; message: string };
  assert.equal(code, "settlement_pending");
  assert.match(message, /^The payment was sent and is not confirmed yet\. It may still settle, so do not pay again: follow http:\/\/desk\.test\/v1\/bundles\/[0-9a-f-]{36} until it shows the outcome\./);
  assert.equal(await d.balance(account.address), 28_000_000n);
  d.store.db.prepare("update till_payments set created_at = created_at - 600 where state = 'pending'").run();
  await d.desk.tick();
  const id = /bundles\/([0-9a-f-]{36})/.exec(message)![1]!;
  await until(() => d.desk.bundleTasks(id).every((t) => t?.state === "working"), "the seats to open once the chain shows the payment", 30_000);
});

test("readers from before v2 get the hires as v1, a team as the one engagement and payment it is, with the same figures", async () => {
  const account = await d.client(20_000_000n);
  const { b, tasks, engagement } = await hired(account, 3);
  await d.holdings.end(tasks[2]!.agentId, { reason: "The client asked to stop.", grace: false });
  await settledTill();
  await index.sync();
  const now2 = listed();
  const older = hiresV1(now2);
  // The shape 0.1.0 of the verifier parses: a seat of a bundle carries the bundle's whole payment and its parts.
  const v1 = z.array(z.object({ engagementId: z.string(), agentId: z.string(), payment: z.object({ payer: z.string(), amount: z.string(), tx: z.string(), bundle: z.object({ id: z.string(), amount: z.string(), parts: z.array(z.string()), part: z.number().int() }).optional() }).nullable(), moves: z.array(z.object({ kind: z.string(), amount: z.string(), tx: z.string() })) }));
  assert.ok(v1.safeParse(older).success);
  const team = older.filter((h) => h.engagementId === engagement.toString());
  assert.equal(team.length, 1, "one hire for the one engagement");
  assert.deepEqual([team[0]!.agentId, team[0]!.payment!.amount, team[0]!.payment!.bundle], [b.quotes[0]!.terms.agentId, b.total, undefined], "under the agent it names, with the payment the chain shows");
  assert.deepEqual(team[0]!.moves.map((m) => m.tx).sort(), now2.hires.filter((h) => h.engagementId === engagement.toString()).flatMap((h) => h.moves.map((m) => m.tx)).sort(), "and every seat's movement");
  const values = (hires: Hire[]) => figures({ hires, jobs: new Map(), payments: [], excluded: [] }).map((f) => f.value);
  assert.deepEqual(values(older as Hire[]), values(now2.hires), "the published figures read the same from either");
  const repeat = figures({ hires: now2.hires.filter((h) => h.client === account.address), jobs: new Map(), payments: [], excluded: [] }).find((f) => f.id === "repeat_rate")!.value;
  assert.deepEqual(repeat, { repeat: 0, of: 1, percent: 0 }, "a team bought at once is one hire, so no repeat");
});
