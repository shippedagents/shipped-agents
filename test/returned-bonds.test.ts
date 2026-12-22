import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { keccak256, stringToBytes, type Address } from "viem";
import { gasBook } from "../src/accounts.ts";
import { gasFee } from "../src/agents.ts";
import { caip10, DEEDS, USDG } from "../src/chain.ts";
import { poolGas, promisedJobs } from "../src/funding.ts";
import { books, DAY } from "../src/ledger.ts";
import { bondRule, policyOf } from "../src/policy.ts";
import { openRefunds } from "../src/refunds.ts";
import { openStore, type Store } from "../src/store.ts";
import { deskWorld } from "./desk-world.ts";

const half = 500_000n;
const full = 10_000_000n;
const client = "0x2222222222222222222222222222222222222222";
const self = "0x4444444444444444444444444444444444444444";
const bond = (agentId: string, scope: string, amount: bigint, chainId = 4663) => ({
  kind: "bond" as const, agentId, scope, client: client as Address, mark: null, product: null, skill: null,
  purpose: "Worker bond on the job", chainId, asset: USDG, amount, to: DEEDS,
});
const paid = { taskId: "prior", jobId: "81", price: 5_000_000n, bond: half, credit: 5_500_000n, bondBack: half, revenue: 5_000_000n, reviewerFee: 0n, registryFee: 0n, bondFee: 0n };
const task = (agent: string) => ({
  id: paid.taskId, product: "job" as const, quote_id: "prior-quote", engagement_id: "1", agent_id: agent, client,
  job_id: paid.jobId, payment_key: null, signature: "0xaa", parent: null, brief: null, state: "delivered" as const,
});

function prior(store: Store, agentId: string, agentWallet: Address, chainId: number) {
  const job = task(agentId);
  const price = { asset: caip10(USDG, chainId), amount: paid.price.toString() };
  const terms = JSON.stringify({ product: "job", quoteId: job.quote_id, agentId, agentWallet, client, price, review: { workerBond: half.toString() } });
  store.quotes.add({ id: job.quote_id, product: "job", agent_id: agentId, client, caller: null, terms, terms_hash: keccak256(stringToBytes(terms)), message: "{}", price: price.amount, expires_at: 1 });
  store.quotes.accept(job.quote_id);
  store.tasks.add(job);
  openRefunds(store.db);
}

test("the wallet migration preserves legacy settlements and defers the desk query", (t) => {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  gasBook(db).settled(paid);
  db.exec("alter table job_settlements drop column wallet");
  const migrated = gasBook(db);
  assert.deepEqual(migrated.settlement(paid.taskId), { revenue: paid.revenue, bondBack: half });
  gasBook(db).settled({ ...paid, wallet: self });
  assert.equal(db.prepare("select wallet from job_settlements").get()!.wallet, null);
});

test("only the exact paid job frees a posted bond, including across restart", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "sa-bonds-"));
  let clock = 1_800_000_000;
  const now = () => clock;
  const policy = policyOf([], [], { bond: bondRule({ chainId: 4663, prices: { jobMax: 100_000_000n }, workerBondBps: 1_000, bondDay: full }) });
  const open = () => {
    const store = openStore(dir);
    const gas = gasBook(store.db, { clock: now });
    const files = books(join(dir, "ledgers"), { now, bondReturned: gas.bondReturned });
    return { store, gas, book: files("7"), close: () => { files.close(); store.close(); } };
  };
  let d = open();
  t.after(() => { d.close(); rmSync(dir, { recursive: true, force: true }); });
  const next = bond("7", "task:next", full);
  const preview = (ahead = 0n) => d.book.previewBond(policy, self, next, ahead);
  const blocked = () => assert.throws(() => preview(), { code: "over_bond_day_cap" });
  const first = d.book.authorize(policy, self, bond("7", "task:prior", half));
  d.store.agents.add({ agent_id: "7", wallet: self, key_name: "test", kind: "pool", status: "idle" });
  prior(d.store, "7", self, next.chainId);
  d.store.tasks.update("prior", { funded_at: clock });
  d.gas.settled({ ...paid, wallet: self });
  blocked();
  d.book.settle(first.seq, `0x${"11".repeat(32)}`);
  blocked();
  const restart = () => { d.close(); d = open(); };
  restart();
  blocked();
  const sweep = d.book.authorize(policy, self, { ...next, kind: "sweep", scope: "task:prior", amount: paid.revenue });
  d.book.sent(sweep.seq, { tx: `0x${"33".repeat(32)}` });
  restart();
  blocked();
  d.book.settle(sweep.seq, `0x${"33".repeat(32)}`);
  d.store.tasks.move("prior", "delivered", "paid", { outcome: "accepted", earned: 1 });
  restart();
  blocked();
  d.store.tasks.update("prior", { released_at: clock });
  preview();
  for (const change of [
    "agents set wallet = '0x5555555555555555555555555555555555555555'", "job_settlements set wallet = null",
    "job_settlements set wallet = '0x5555555555555555555555555555555555555555'", "quotes set status = 'open'",
    "quotes set terms_hash = 'bad'", "tasks set signature = null", "tasks set released_at = null",
    "tasks set agent_id = '8'", "tasks set client = 'other'", "tasks set job_id = '82'", "tasks set earned = null",
    "tasks set state = 'failed'", "tasks set outcome = 'conceded'", "tasks set bond_seq = 0",
    "job_settlements set credit = 'bad'", "job_settlements set part_refund = 'bad'", "job_settlements set revenue = 'bad'",
    "job_settlements set task_id = 'other'", "job_settlements set bond_back = '499999'",
    "job_settlements set bond = '499999', bond_back = '499999'", "job_settlements set part_refund = '5000001', revenue = '-1'",
  ]) {
    d.store.db.exec(`savepoint probe; update ${change}`);
    blocked();
    d.store.db.exec("rollback to probe; release probe");
  }
  const other = "0x5555555555555555555555555555555555555555";
  assert.throws(() => d.book.previewBond(policy, other, next, 0n), { code: "over_bond_day_cap" });
  const tampered = d.store.quotes.get("prior-quote")!.terms.replace(self, other);
  d.store.db.exec("savepoint wallet");
  d.store.db.prepare("update quotes set terms = ?, terms_hash = ?").run(tampered, keccak256(stringToBytes(tampered)));
  blocked();
  d.store.db.exec("rollback to wallet; release wallet");
  d.store.db.exec("savepoint refunds");
  const refunds = openRefunds(d.store.db);
  refunds.offer("prior", "7", { amount: "1", parts: [2], delivery: 1 } as never, clock);
  blocked();
  refunds.end("prior", 1, "taken", `0x${"77".repeat(32)}`, clock);
  blocked();
  d.store.db.exec("rollback to refunds; release refunds");
  const head = d.book.head();
  restart();
  preview();
  assert.equal(d.book.head(), head);
  assert.throws(() => preview(1n), { code: "over_bond_day_cap" });
  const seq = d.book.authorize(policy, self, next).seq;
  blocked();
  d.book.settle(seq, `0x${"22".repeat(32)}`);
  blocked();
  clock += DAY;
  preview();
});

test("a paid invite restores one public hire and concurrent accepts cannot reuse its room twice", async (t) => {
  const d = await deskWorld({ env: { SA_PRICE_JOB_MIN: "5", SA_PRICE_JOB_MAX: "500", SA_HIRE_MIN: "100", SA_HIRE_BOND_CAP: "10", SA_BOND_DAY: "10" } });
  t.after(() => d.stop());
  const id = await d.addAgent("pool");
  const wallet = d.store.agents.get(id)!.wallet as Address;
  const book = d.books(id);
  const seq = book.authorize(d.policy, wallet, bond(id, "task:prior", half, d.config.chainId)).seq;
  book.settle(seq, `0x${"33".repeat(32)}`);
  const now = Math.floor(Date.now() / 1000);
  prior(d.store, id, wallet, d.config.chainId);
  d.store.tasks.update("prior", { funded_at: now });
  await d.mint(wallet, 2n * full);
  assert.equal(await d.balance(wallet), 2n * full);
  assert.ok(await d.w.reads.getBalance({ address: wallet }) >= poolGas(2n, await gasFee(d.chains.reads)));
  await d.desk.refreshJobFunds();
  const available = () => d.desk.capacity().agents;
  assert.equal(available(), 0, "a deposit is not a bond return");
  gasBook(d.store.db).settled({ ...paid, wallet });
  d.store.tasks.move("prior", "delivered", "paid", { outcome: "accepted", earned: 1, released_at: now });
  assert.equal(available(), 1);
  d.jobs.set(id, { open: async () => ({ id: "82", tx: { hash: `0x${"44".repeat(32)}` } }) });
  const reviewer = (await d.client()).address;
  const clients = [await d.client(100_000_000n), await d.client(100_000_000n)];
  const bids = await Promise.all(clients.map(async (buyer) => {
    const q = await d.quote({ product: "job", client: buyer.address, reviewer, amount: "100", title: "Market scan", brief: "List the five largest sellers on Base with sources.", deadline: now + 7 * DAY });
    return { id: q.quoteId, signature: await d.sign(buyer, q) };
  }));
  const answers = await Promise.all(bids.map((b) => d.post(`/v1/quotes/${b.id}/accept`, { signature: b.signature })));
  assert.equal(answers.filter((a) => a.ok).length, 1);
  const refusal = answers.find((a) => !a.ok)!;
  assert.equal(refusal.status, 503);
  assert.match((await refusal.json() as { detail: string }).detail, /all the bonds it may lock in a day/);
  assert.equal(available(), 0);
  d.books.close();
  assert.equal(promisedJobs(d.store, d.books, id).length, 1);
  assert.equal(available(), 0, "the winner's promise survives reopening the ledger");
  d.store.db.exec("update job_settlements set wallet = null");
  assert.throws(() => d.books(id).authorize(d.policy, wallet, bond(id, "task:next", full, d.config.chainId)), { code: "over_bond_day_cap" });
});
