import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { getAddress, keccak256, stringToBytes, zeroHash, type Address, type Hash } from "viem";
import { canonical, hashJson } from "@shippedcalls/sdk";
import { brokenAt, checkCheckpoint, checkpointData, commitKey, commitment, openRecord, parseExport, project, type PublicEntry } from "../src/checkpoints.ts";
import { USDG } from "../src/chain.ts";
import type { Enclave } from "../src/enclave.ts";
import { books as openBooks, type Books } from "../src/ledger.ts";
import { policyOf } from "../src/policy.ts";
import { sealer } from "../src/seal.ts";
import { tdxAttest, tdxRuntime } from "./record-world.ts";

const agent: Address = "0x70997970C51812dc3A010C7d01b50e0d17dc79C8";
const client: Address = "0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC";
const shop: Address = getAddress("0x00000000000000000000000000000000000000b1");
const identity: Address = "0x8004A169FB4a3325136EB29fA0ceB6D2e539a432";
const rule = { chainId: 4663, asset: USDG, symbol: "USDG", decimals: 6, perPayment: 5_000_000n, perJob: 20_000_000n, perDay: 50_000_000n };
const policy = policyOf([rule]);
const tx = (n: number) => `0x${n.toString(16).padStart(64, "0")}` as Hash;

let dir: string;
let ledgers: Books;
const key = new Uint8Array(32).fill(7);

const pay = (agentId: string, amount: bigint, purpose: string, mark: "earned" | "commissioned" = "earned", scope = "task:one") =>
  ledgers(agentId).authorize(policy, agent, { kind: "payment", agentId, scope, client, mark, product: "shop", skill: "pay", purpose, chainId: 4663, asset: USDG, amount, to: shop });

before(() => {
  dir = mkdtempSync(join(tmpdir(), "sa-record-checkpoints-"));
  ledgers = openBooks(join(dir, "ledgers"));
  const first = pay("1", 1_000_000n, "Bought the Acme dataset for the client's churn study");
  ledgers("1").sent(first.seq, { tx: tx(1) });
  ledgers("1").settle(first.seq, tx(1));
  const second = pay("1", 2_000_000n, "data", "commissioned", "task:two");
  ledgers("1").fail(second.seq, "The seller refused the card for client Initech");
  pay("1", 500_000n, "search", "earned", "task:two");
});

after(() => {
  ledgers?.close();
  if (dir) rmSync(dir, { recursive: true, force: true });
});

const dev: Enclave["attest"] = async () => ({ type: "dev", quote: null, attestation: null });
const record = (attest = dev, db = new DatabaseSync(":memory:"), useKey: Uint8Array = key) =>
  openRecord({ db, books: ledgers, key: useKey, agents: () => ["1", "2"], enclave: { attest }, chainId: 4663, identity: async () => identity, now: () => 1_900_000_000 });

test("the public ledger keeps what a payment did and drops the free text", () => {
  const r = record();
  r.sync("1");
  const text = r.exportOf("1");
  const lines = parseExport(text);
  assert.equal(lines.length, ledgers("1").entries().length);
  assert.ok(text.endsWith("\n") && text.split("\n").slice(0, -1).every((line) => canonical(JSON.parse(line)) === line));
  for (const secret of ["Acme", "churn", "Initech", "task:one", "data", "search"]) assert.ok(!text.includes(secret), secret);

  const payment = lines[0] as Extract<PublicEntry, { type: "authorized" }>;
  assert.deepEqual([payment.type, payment.kind, payment.label, payment.product, payment.payee, payment.amount, payment.client, payment.chainId, payment.asset], ["authorized", "payment", "earned", "shop", shop, "1000000", client, 4663, USDG]);
  assert.equal(payment.purpose, commitment(key, "purpose:1:0", "Bought the Acme dataset for the client's churn study"));
  assert.notEqual(payment.purpose, keccak256(stringToBytes("Bought the Acme dataset for the client's churn study")), "a bare hash could be guessed");
  const scopes = lines.filter((l): l is Extract<PublicEntry, { type: "authorized" }> => l.type === "authorized").map((l) => l.scope);
  assert.equal(scopes[1], scopes[2], "payments of one task share a scope id");
  assert.notEqual(scopes[0], scopes[1]);
  assert.deepEqual(lines.slice(1, 3).map((l) => l.type), ["sent", "settled"]);
  assert.equal(brokenAt(lines, "1"), null);
  assert.equal(r.head("1").head, lines.at(-1)!.hash);
});

test("the projection is deterministic and the same whether built at once or entry by entry", () => {
  const entries = ledgers("1").entries();
  const whole = project("1", entries, key);
  const parts = project("1", entries.slice(0, 2), key);
  parts.push(...project("1", entries.slice(2), key, parts.at(-1)!.hash));
  assert.deepEqual(parts, whole);
  assert.deepEqual(project("1", entries, key), whole);
  assert.notDeepEqual(project("1", entries, new Uint8Array(32).fill(8)), whole, "another key gives other commitments");
});

test("any edit, removal or reordering breaks the chain at the line it touches", () => {
  const lines = project("1", ledgers("1").entries(), key);
  const relabelled = structuredClone(lines);
  (relabelled[3] as { label: string }).label = "earned";
  assert.equal(brokenAt(relabelled, "1")?.at, 3);

  const rehashed = structuredClone(lines);
  (rehashed[3] as { label: string }).label = "earned";
  const { hash: _drop, ...draft } = rehashed[3]!;
  rehashed[3]!.hash = hashJson(draft);
  assert.equal(brokenAt(rehashed, "1")?.at, 4, "a recomputed hash still breaks the next link");

  assert.equal(brokenAt([...lines.slice(0, 1), ...lines.slice(2)], "1")?.at, 1);
  assert.equal(brokenAt([lines[1]!, lines[0]!, ...lines.slice(2)], "1")?.at, 0);
  assert.equal(brokenAt(lines, "2")?.at, 0, "a ledger presented as another agent's fails");
  const { hash, ...rest } = lines[0]!;
  assert.throws(() => parseExport(`${JSON.stringify({ hash, ...rest })}\n`), /canonical/);
});

test("a ledger that no longer follows from the stored projection is refused", () => {
  const db = new DatabaseSync(":memory:");
  record(undefined, db).sync("1");
  pay("1", 100_000n, "more");
  assert.throws(() => record(undefined, db, new Uint8Array(32).fill(9)).sync("1"), /no longer follows/);
  assert.equal(record(undefined, db).sync("1"), 1);
});

test("the commit key is sealed on disk and the same on every open", () => {
  const data = mkdtempSync(join(tmpdir(), "sa-record-key-"));
  try {
    const seal = sealer(new Uint8Array(32).fill(1));
    const a = commitKey(data, seal);
    assert.ok(existsSync(join(data, "record", "commit.sealed")));
    assert.ok(!readFileSync(join(data, "record", "commit.sealed")).includes(a));
    assert.deepEqual(commitKey(data, seal), a);
    assert.throws(() => commitKey(data, sealer(new Uint8Array(32).fill(2))));
  } finally {
    rmSync(data, { recursive: true, force: true });
  }
});

test("payments read from the projection: status from later entries, failed ones left out, paged", () => {
  const r = record();
  r.syncAll();
  const payments = r.payments("1");
  assert.deepEqual(payments.map((p) => [p.amount, p.status, p.tx]), [["100000", "pending", null], ["500000", "pending", null], ["1000000", "settled", tx(1)]]);
  assert.equal(r.paymentCount("1"), 3);
  assert.deepEqual(r.payments("1", { limit: 1, offset: 2 }).map((p) => p.amount), ["1000000"]);
  assert.equal(r.productPayments({ id: "nothing", payees: [shop] }).length, 0, "booked for shop, so never matched to another product by payee");
  assert.equal(r.productPayments({ id: "shop", payees: [] }, { label: "commissioned" }).length, 0, "the commissioned one failed");
  assert.equal(r.productCount({ id: "shop", payees: [] }, "earned"), 3);
});

test("a payment counts toward a product by its id, or by its payee only when it was booked with no product", () => {
  const where = mkdtempSync(join(tmpdir(), "sa-record-product-"));
  const books = openBooks(where);
  const book = (product: string | null) => books("5").authorize(policy, agent, { kind: "payment", agentId: "5", scope: "task:one", client, mark: "earned", product, skill: "pay", purpose: "data", chainId: 4663, asset: USDG, amount: 100_000n, to: shop });
  book("shop");
  book(null);
  book("tools");
  const r = openRecord({ db: new DatabaseSync(":memory:"), books, key, agents: () => ["5"], enclave: { attest: dev }, chainId: 4663, identity: async () => identity, now: () => 1_900_000_000 });
  r.syncAll();
  assert.equal(r.productCount({ id: "shop", payees: [shop] }), 2, "its own payment and the one booked with no product");
  assert.equal(r.productCount({ id: "tools", payees: [] }), 1);
  assert.equal(r.productCount({ id: "acme", payees: [shop] }), 1, "a payee that moved to acme brings none of another product's payments");
  books.close();
  rmSync(where, { recursive: true, force: true });
});

test("a development checkpoint says it is not attested", async () => {
  const r = record();
  const row = await r.checkpoint("1", "schedule");
  assert.equal(row.type, "dev");
  assert.equal(row.count, ledgers("1").entries().length);
  const { checkpoint, checks } = checkCheckpoint(r.checkpointDoc("1")!, { chainId: 4663, identityRegistry: identity, agentId: "1" });
  assert.equal(checkpoint?.head, r.head("1").head);
  assert.equal(checkpoint?.ledgerHead, ledgers("1").head());
  assert.deepEqual(checks.filter((c) => !c.ok).map((c) => c.name), ["checkpoint_attested"]);
});

test("a TDX checkpoint binds agent, count and heads into the quote, and the quoting runtime is the agent's", async () => {
  const seen: Hash[] = [];
  const r = record(async (data) => (seen.push(data), tdxAttest(data)));
  await r.checkpoint("1", "delivery");
  const raw = r.checkpointDoc("1")!;
  const expected = { chainId: 4663, identityRegistry: identity, agentId: "1", measurement: tdxRuntime.composeHash, appId: tdxRuntime.appId };
  const ok = checkCheckpoint(raw, expected);
  assert.deepEqual(ok.checks.filter((c) => !c.ok), []);
  assert.deepEqual(ok.open, []);
  assert.equal(seen[0], checkpointData(ok.checkpoint!));

  const doc = JSON.parse(raw);
  assert.ok(checkCheckpoint(JSON.stringify({ ...doc, count: doc.count - 1 }), expected).checks.some((c) => c.name === "checkpoint_data" && !c.ok));
  const rewritten = { ...doc, count: doc.count - 1 };
  rewritten.data = checkpointData(rewritten);
  assert.ok(checkCheckpoint(JSON.stringify(rewritten), expected).checks.some((c) => c.name === "checkpoint_report_data" && !c.ok), "a quote over other bytes does not cover a rewritten count");
  assert.ok(checkCheckpoint(raw, { ...expected, measurement: zeroHash }).checks.some((c) => c.name === "checkpoint_compose" && !c.ok));
  assert.ok(checkCheckpoint(raw, { ...expected, agentId: "2" }).checks.some((c) => c.name === "checkpoint_subject" && !c.ok));
  assert.ok(checkCheckpoint(raw, { ...expected, identityRegistry: "0x0000000000000000000000000000000000008004" }).checks.some((c) => c.name === "checkpoint_subject" && !c.ok), "another Identity Registry's agent with the same number");
  const loose = checkCheckpoint(raw, { chainId: 4663, identityRegistry: identity, agentId: "1" });
  assert.deepEqual(loose.open.map((c) => c.name), ["checkpoint_compose", "checkpoint_app"]);
});

test("an agent provisioned after boot gets its first checkpoint within moments, not at the next hourly pass", async () => {
  const agents: string[] = [];
  const r = openRecord({ db: new DatabaseSync(":memory:"), books: ledgers, key, agents: () => agents, enclave: { attest: dev }, chainId: 4663, identity: async () => identity, now: () => 1_900_000_000 });
  r.start({ first: 20 });
  await new Promise((resolve) => setTimeout(resolve, 60));
  agents.push("3");
  for (let i = 0; i < 100 && !r.latest("3"); i++) await new Promise((resolve) => setTimeout(resolve, 20));
  await r.stop();
  assert.deepEqual(r.checkpoints("3").map((c) => [c.n, c.count, c.reason]), [[0, 0, "schedule"]]);
});

test("one checkpoint per head: the same head is refreshed in place, a new head adds one, and ticks skip fresh ones", async () => {
  let clock = 1_900_000_000;
  const r = openRecord({ db: new DatabaseSync(":memory:"), books: ledgers, key, agents: () => ["1"], enclave: { attest: async () => ({ type: "dev", quote: null, attestation: null }) }, chainId: 4663, identity: async () => identity, now: () => clock });
  await r.checkpoint("1", "schedule");
  clock += 60;
  await r.checkpoint("1", "delivery");
  assert.deepEqual(r.checkpoints("1").map((c) => [c.n, c.reason, c.at]), [[0, "delivery", clock]]);
  assert.deepEqual(await r.tick(), [], "nothing moved and the checkpoint is fresh");

  pay("1", 10_000n, "another");
  await Promise.all([r.afterDelivery("1"), r.afterDelivery("1")]);
  assert.deepEqual(r.checkpoints("1").map((c) => c.n), [0, 1]);
  assert.equal(r.checkpoints("1")[1]!.count, ledgers("1").entries().length);
  clock += 86_400;
  assert.deepEqual(await r.tick(), ["1"], "a day-old checkpoint is refreshed");
  assert.deepEqual(r.checkpoints("1").map((c) => c.n), [0, 1]);
  assert.ok(r.checkpointDoc("1", 0) && r.checkpointDoc("1", 5) === null);
});

test("a v2 checkpoint attests the skill chain's length and head, the empty chain's from the start, and a new line adds a checkpoint", async () => {
  let chain = { count: 0, head: zeroHash as Hash };
  const seen: Hash[] = [];
  const r = openRecord({ db: new DatabaseSync(":memory:"), books: ledgers, key, agents: () => ["1"], enclave: { attest: async (data) => (seen.push(data), tdxAttest(data)) }, chainId: 4663, identity: async () => identity, skills: { head: () => chain, export: () => "" }, now: () => 1_900_000_000 });
  await r.checkpoint("1", "schedule");
  const expected = { chainId: 4663, identityRegistry: identity, agentId: "1", measurement: tdxRuntime.composeHash, appId: tdxRuntime.appId };
  const first = JSON.parse(r.checkpointDoc("1")!);
  assert.equal(first.format, "shipped-agents/ledger-checkpoint/v2");
  assert.deepEqual(first.skills, { count: 0, head: zeroHash }, "an agent with no skill loaded yet states the empty chain");
  assert.deepEqual(checkCheckpoint(r.checkpointDoc("1")!, expected).checks.filter((c) => !c.ok), []);
  assert.equal(seen[0], hashJson({ format: "shipped-agents/ledger-checkpoint/v2", chainId: 4663, identityRegistry: identity, agentId: "1", count: first.count, head: first.head, ledgerHead: first.ledgerHead, skillCount: 0, skillHead: zeroHash }));

  chain = { count: 1, head: tx(9) };
  assert.deepEqual(await r.tick(), ["1"], "a skill line alone moves the head a checkpoint covers");
  assert.deepEqual(r.checkpoints("1").map((c) => [c.n, c.skills]), [[0, { count: 0, head: zeroHash }], [1, { count: 1, head: tx(9) }]]);
  const doc = JSON.parse(r.checkpointDoc("1")!);
  const rewritten = { ...doc, skills: { count: 0, head: zeroHash } };
  rewritten.data = checkpointData(rewritten);
  assert.ok(checkCheckpoint(JSON.stringify(rewritten), expected).checks.some((c) => c.name === "checkpoint_report_data" && !c.ok), "the quote covers the skill head it states");
  assert.ok(checkCheckpoint(JSON.stringify({ ...doc, skills: undefined }), expected).checks.some((c) => c.name === "checkpoint_format" && !c.ok), "a v2 checkpoint names its skill chain");
});

test("a v1 checkpoint from before the skill chain still verifies, as what it is", async () => {
  const r = record(async (data) => tdxAttest(data));
  await r.checkpoint("1", "schedule");
  const doc = JSON.parse(r.checkpointDoc("1")!);
  const { skills: _, ...rest } = doc;
  const v1 = { ...rest, format: "shipped-agents/ledger-checkpoint/v1" };
  v1.data = checkpointData(v1, "shipped-agents/ledger-checkpoint/v1");
  v1.attestation = (({ type, quote, attestation }) => ({ type, quote, attestation }))(await tdxAttest(v1.data));
  const result = checkCheckpoint(JSON.stringify(v1), { chainId: 4663, identityRegistry: identity, agentId: "1", measurement: tdxRuntime.composeHash, appId: tdxRuntime.appId });
  assert.deepEqual(result.checks.filter((c) => !c.ok), []);
  assert.equal(result.checks.find((c) => c.name === "checkpoint_format")!.detail, `A v1 checkpoint over ${v1.count} entries, from before skill loads were attested.`);

  // A desk's database from before the skill chain gains its columns on boot, and its rows cover no skill line.
  const older = new DatabaseSync(":memory:");
  older.exec("create table record_checkpoints (agent_id text not null, n integer not null, count integer not null, head text not null, ledger_head text not null, at integer not null, reason text not null, type text not null, doc text not null, primary key (agent_id, n))");
  older.prepare("insert into record_checkpoints (agent_id, n, count, head, ledger_head, at, reason, type, doc) values ('2', 0, 0, ?, ?, 1, 'boot', 'dev', '{}')").run(zeroHash, zeroHash);
  assert.equal(record(dev, older).checkpoints("2")[0]!.skills, null);
});

test("a skill line moves the next hourly checkpoint, which is dated, as the privacy page says of a hire's first load", async () => {
  let chain = { count: 0, head: zeroHash as Hash };
  let clock = 1_900_000_000;
  const r = openRecord({ db: new DatabaseSync(":memory:"), books: ledgers, key, agents: () => ["1"], enclave: { attest: dev }, chainId: 4663, identity: async () => identity, skills: { head: () => chain, export: () => "" }, now: () => clock });
  await r.checkpoint("1", "schedule");
  chain = { count: 1, head: tx(7) };
  clock += 3_000;
  assert.deepEqual(await r.tick(), ["1"], "the hourly pass after a load writes a checkpoint");
  assert.equal(r.latest("1")!.at, clock, "dated when it was made");
  const page = readFileSync(join(import.meta.dirname, "..", "docs", "hire", "privacy.md"), "utf8").replace(/\s+/g, " ");
  assert.ok(page.includes("A checkpoint is written within the hour after the chain grows, and each checkpoint is dated, so your hire's first load is public to within that hour."));
});

test("a payment used at a block no reorganisation will change is used on the public record, and the projection still verifies", () => {
  const where = mkdtempSync(join(tmpdir(), "sa-record-used-"));
  const books = openBooks(where);
  const nonce = `0x${"ab".repeat(32)}` as Hash;
  const validBefore = Math.floor(Date.now() / 1000) + 60;
  const paid = books("6").authorize(policy, agent, { kind: "payment", agentId: "6", scope: "task:one", client, mark: "earned", product: "shop", skill: "pay", purpose: "data", chainId: 4663, asset: USDG, amount: 100_000n, to: shop });
  books("6").sent(paid.seq, { authorization: { nonce, validBefore } });
  const seenIn = `0x${"5e".repeat(32)}` as Hash;
  books("6").sent(paid.seq, { authorization: { nonce, validBefore }, used: "seen", seenIn });
  const r0 = openRecord({ db: new DatabaseSync(":memory:"), books, key, agents: () => ["6"], enclave: { attest: dev }, chainId: 4663, identity: async () => identity, now: () => 1_900_000_000 });
  r0.syncAll();
  assert.deepEqual(r0.payments("6").map((p) => p.status), ["sent"], "a use only the latest block shows is not published");
  books("6").sent(paid.seq, { authorization: { nonce, validBefore }, used: "final" });
  const r = openRecord({ db: new DatabaseSync(":memory:"), books, key, agents: () => ["6"], enclave: { attest: dev }, chainId: 4663, identity: async () => identity, now: () => 1_900_000_000 });
  r.syncAll();
  assert.deepEqual(r.payments("6").map((p) => p.status), ["used"]);
  const lines = project("6", books("6").entries(), key);
  assert.deepEqual([lines[1]!.type, "used" in lines[1]!, "used" in lines[2]!, (lines[3] as { used?: boolean }).used], ["sent", false, false, true], "only a final use is published, and earlier sent entries carry no new field");
  assert.deepEqual([(lines[2] as { tx: unknown }).tx, JSON.stringify(lines).includes(seenIn)], [null, false], "a transaction only the latest block showed is never published");
  assert.equal(brokenAt(lines, "6"), null);
  // A reorganisation dropped the seller's transaction: the next sent entry carries no use, and the record follows.
  books("6").sent(paid.seq, { authorization: { nonce, validBefore } });
  r.syncAll();
  assert.deepEqual(r.payments("6").map((p) => p.status), ["sent"]);
  books.close();
  rmSync(where, { recursive: true, force: true });
});
