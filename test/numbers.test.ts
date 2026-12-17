import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Hono } from "hono";
import { getAddress, zeroAddress, type Address, type Hash } from "viem";
import { USDG } from "../src/chain.ts";
import { USDC_BASE } from "../src/chains.ts";
import { configWith, DEV_PRICES, loadConfig } from "../src/config.ts";
import { amountText, figures, jobOutcome, keptOf, mountNumbers, numbers, share, shippedWallets, storeHires, type Hire, type JobFacts } from "../src/numbers.ts";
import { openStore, type Store } from "../src/store.ts";

const a = (n: number) => getAddress(`0x${n.toString(16).padStart(40, "0")}`);
const tx = (n: number) => `0x${n.toString(16).padStart(64, "0")}` as Hash;
const desk = a(0xde5c);
const till = a(0x7111);

const run = (id: string, client: Address, amount: bigint, refunded = 0n, payer = client): Hire => ({
  engagementId: id, agentId: "1", agentWallet: a(0xa1), client, provider: desk, product: "run", openedAt: Number(id),
  price: { chainId: 4663, asset: USDG, amount: amount.toString() },
  payment: { payer, amount: amount.toString(), tx: tx(Number(id)) },
  moves: [...(refunded ? [{ kind: "refund" as const, to: payer, amount: refunded.toString(), tx: tx(1000 + Number(id)) }] : []), { kind: "release" as const, to: a(0x8e7), amount: (amount - refunded).toString(), tx: tx(2000 + Number(id)) }],
  job: null,
});
const job = (id: string, client: Address): Hire => ({ engagementId: id, agentId: "2", agentWallet: a(0xa2), client, provider: desk, product: "job", openedAt: Number(id), price: { chainId: 4663, asset: USDG, amount: "10000000" }, payment: null, moves: [], job: { id: `j${id}`, outcome: null } });
const facts = (ruling: number, remainderBps: number, settled = true, funded = true, balance = 11_000_000n): JobFacts => ({ worker: a(0xa2), client: a(1), amount: 10_000_000n, remainderBps, ruling, ruledBy: zeroAddress, settled, funded, balance, bond: 1_000_000n });

test("each figure follows its method and leaves out wallets Shipped Agents runs", () => {
  const ours = a(0x5e1f);
  const hires = [
    run("1", a(1), 40_000_000n),
    run("2", a(1), 40_000_000n, 8_000_000n),
    run("3", a(2), 40_000_000n, 40_000_000n),
    run("4", a(3), 60_000_000n),
    run("5", ours, 40_000_000n),
    run("6", a(4), 40_000_000n, 0n, ours),
    job("7", a(9)),
    job("8", a(5)),
    job("9", a(6)),
    job("10", a(7)),
    job("11", a(8)),
    job("12", a(10)),
  ];
  const jobs = new Map<string, JobFacts | null>([["j7", facts(1, 10_000)], ["j8", facts(2, 0)], ["j9", facts(0, 0)], ["j10", facts(0, 0, false)], ["j11", facts(6, 0)], ["j12", facts(5, 0, true, false)]]);
  const payments = [
    { kind: "payment" as const, status: "settled" as const, label: "earned" as const, client: a(1), chainId: 4663, asset: USDG, amount: "2000000" },
    { kind: "payment" as const, status: "settled" as const, label: "earned" as const, client: ours, chainId: 4663, asset: USDG, amount: "7000000" },
    { kind: "payment" as const, status: "sent" as const, label: "earned" as const, client: a(1), chainId: 4663, asset: USDG, amount: "9000000" },
    { kind: "payment" as const, status: "settled" as const, label: "commissioned" as const, client: a(2), chainId: 4663, asset: USDG, amount: "3000000" },
    { kind: "sweep" as const, status: "settled" as const, label: null, client: a(1), chainId: 4663, asset: USDG, amount: "100000000" },
    // A call at no charge, in a token nothing else was paid in: it moved no money, so no line of zero appears for it.
    { kind: "payment" as const, status: "settled" as const, label: "earned" as const, client: a(1), chainId: 8453, asset: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913" as const, amount: "0" },
  ];
  const out = Object.fromEntries(figures({ hires, jobs, payments, excluded: [{ address: ours, role: "operator" }] }).map((f) => [f.id, f]));

  assert.equal(out.paying_hirers!.value, 3, "a full refund, a Shipped client and a Shipped payer do not count");
  assert.deepEqual(out.repeat_rate!.value, { repeat: 1, of: 3, percent: 33.3 });
  assert.equal(out.repeat_rate!.display, "1 of 3 paying hirers (33.3%)");
  assert.deepEqual(out.accepted_jobs!.value, { accepted: 1, of: 3, percent: 33.3 }, "accepted, rejected and silent count; unruled, open and never funded do not");
  assert.equal(out.accepted_jobs!.display, "1 of 3 ended jobs (33.3%)");
  assert.deepEqual(out.fees!.value, [{ chainId: 4663, asset: USDG, amount: String(40_000_000 + 32_000_000 + 60_000_000 + 10_000_000) }]);
  assert.equal(out.fees!.display, "142 USDG");
  const labels = out.payments_by_label!.value as Record<string, { amount: string }[]>;
  assert.deepEqual(labels.earned!.map((x) => x.amount), ["2000000"], "pending and Shipped-client payments are left out");
  assert.deepEqual(labels.commissioned!.map((x) => x.amount), ["3000000"]);
  assert.deepEqual(Object.keys(labels), ["earned", "commissioned"]);
  assert.equal(out.payments_by_label!.display, "Earned: 2 USDG. Commissioned: 3 USDG.");
  for (const f of Object.values(out)) assert.ok(f.method.length > 40 && !f.method.includes("—"), f.id);
});

test("a payment the chain shows used counts toward the payments by label, as a settled one does", () => {
  const payments = [
    { kind: "payment" as const, status: "used" as const, label: "earned" as const, client: getAddress("0x00000000000000000000000000000000000000a1"), chainId: 4663, asset: USDG, amount: "1500000" },
    { kind: "payment" as const, status: "sent" as const, label: "earned" as const, client: getAddress("0x00000000000000000000000000000000000000a1"), chainId: 4663, asset: USDG, amount: "9000000" },
  ];
  const out = Object.fromEntries(figures({ hires: [], jobs: new Map(), payments, excluded: [] }).map((f) => [f.id, f]));
  assert.deepEqual((out.payments_by_label!.value as Record<string, { amount: string }[]>).earned!.map((x) => x.amount), ["1500000"]);
});

test("shares, empty figures, a job's outcome and kept share, and amounts by chain read as the numbers page shows them", () => {
  assert.equal(share(2, 3), 66.6);
  assert.equal(share(1, 3), 33.3);
  assert.equal(share(0, 0), null);
  const none = Object.fromEntries(figures({ hires: [], jobs: new Map(), payments: [], excluded: [] }).map((f) => [f.id, f.display]));
  assert.deepEqual(none, { paying_hirers: "0", repeat_rate: "None yet: no paying hirers", accepted_jobs: "None yet: no ended jobs", fees: "None yet", payments_by_label: "Earned: None yet. Commissioned: None yet." });
  assert.equal(keptOf(job("1", a(1)), facts(1, 10_000)), 10_000_000n, "an accepted job keeps its price");
  const returned = (amount: string): Hire => ({ ...job("1", a(1)), job: { id: "j1", outcome: "accepted", refund: { amount, tx: tx(9) } } });
  assert.equal(keptOf(returned("4000000"), facts(1, 10_000)), 6_000_000n, "what came back for failed parts was not kept");
  assert.equal(keptOf(returned("10000000"), facts(1, 10_000)), 0n);
  assert.equal(keptOf(job("1", a(1)), facts(7, 5_000)), 4_500_000n, "a partial ruling keeps its share of what the job held, less the agent's own bond");
  assert.equal(keptOf(job("1", a(1)), facts(6, 909)), 0n, "silence that returns the bond keeps nothing");
  assert.equal(keptOf(job("1", a(1)), facts(6, 909, true, true, 10_000_000n)), 909_000n, "a share of a job the agent never bonded is the client's money");
  assert.equal(jobOutcome(facts(4, 909)), "refunded_unruled", "a ruling that the milestone cannot be judged is no acceptance");
  assert.equal(jobOutcome(facts(0, 0)), "refunded_unruled");
  assert.equal(amountText({ chainId: 4663, asset: USDG, amount: "1500000" }), "1.5 USDG");
  assert.equal(amountText({ chainId: 8453, asset: USDC_BASE, amount: "1250000" }), "1.25 USDC", "a built-in token reads in its units whatever caps a desk sets");
  assert.equal(amountText({ chainId: 1001, asset: "0x00000000000000000000000000000000000d5d18", amount: "7" }), "7 units of 0x00000000000000000000000000000000000d5d18 on chain 1001");
  assert.equal(jobOutcome(facts(0, 0, false)), "open");
  assert.equal(jobOutcome(facts(0, 10_000)), "accepted");
});

let dir: string;
let store: Store;

before(() => {
  dir = mkdtempSync(join(tmpdir(), "sa-record-numbers-"));
  store = openStore(dir);
});

after(() => {
  store?.close();
  if (dir) rmSync(dir, { recursive: true, force: true });
});

test("the hires export and the wallet list come from the desk's own records", async () => {
  const loaded = loadConfig({ ...DEV_PRICES, SA_DATA_DIR: dir, SA_ENGAGEMENT_REGISTRY: a(0xe9), SA_TREASURY: a(0x7e), SA_REVENUE_WALLET: a(0x8e7), SA_OPERATORS: a(0x0b), SA_BLOCKED_PAYEES: a(0xd1) });
  // Spend caps in any order: the hires are priced in USDG, the till's asset, whichever cap comes first.
  const config = configWith(loaded, { caps: [...loaded.caps].reverse() });
  assert.notEqual(config.caps[0]!.asset, USDG);
  store.agents.add({ agent_id: "1", wallet: a(0xa1), key_name: "agent-1", kind: "pool", status: "active" });
  store.pending.add("agent-9", a(0xa9), "pool");
  store.quotes.add({ id: "q1", product: "run", agent_id: "1", client: a(1), caller: null, terms: "{}", terms_hash: tx(1), message: "", price: "40000000", expires_at: 2_000_000_000 });
  store.quotes.add({ id: "q2", product: "run", agent_id: "1", client: a(2), caller: null, terms: "{}", terms_hash: tx(2), message: "", price: "40000000", expires_at: 2_000_000_000 });
  store.tasks.add({ id: "t1", product: "run", quote_id: "q1", engagement_id: "5", agent_id: "1", client: a(1), job_id: null, payment_key: "p1", signature: null, parent: null, brief: null, state: "delivered" });
  store.tasks.add({ id: "t2", product: "run", quote_id: "q2", engagement_id: null, agent_id: "1", client: a(2), job_id: null, payment_key: "p2", signature: null, parent: null, brief: null, state: "failed" });
  const fakeTill = {
    address: till,
    forTask: (id: string) => (id === "t1" ? [{ id: "pay1", payer: a(1), amount: "40000000", settle_tx: tx(77), state: "released" }] : []),
    moves: () => [{ kind: "release" as const, to_address: a(0x8e7), value: "40000000", tx: tx(78), state: "done" }, { kind: "refund" as const, to_address: a(1), value: "1", tx: null, state: "signed" }],
  };
  const index = { allEngagements: () => [{ id: 5n, provider: desk, openedAt: 1_900_000_000 }], events: () => [] } as never;
  const { hires } = storeHires({ config, store, till: fakeTill, index, desk })();
  assert.equal(hires.length, 1, "a task with no engagement is not a hire");
  assert.deepEqual(hires[0], { engagementId: "5", agentId: "1", agentWallet: a(0xa1), client: a(1), provider: desk, product: "run", openedAt: 1_900_000_000, price: { chainId: 4663, asset: USDG, amount: "40000000" }, payment: { payer: a(1), amount: "40000000", tx: tx(77) }, moves: [{ kind: "release", to: a(0x8e7), amount: "40000000", tx: tx(78) }], job: null });

  // A seat of a bundle lists its own part of the payment; the bundle's whole payment, with every part, is listed once.
  const bundled = storeHires({ config, store, till: { ...fakeTill, forTask: (id: string) => (id === "t1" ? [{ id: "part1", payer: a(1), amount: "40000000", settle_tx: tx(77), state: "held", bundle: "b1" }] : []), bundle: () => [{ id: "part0", amount: "30000000" }, { id: "part1", amount: "40000000" }] }, index, desk })();
  assert.deepEqual(bundled.hires[0]!.payment, { payer: a(1), amount: "40000000", tx: tx(77), bundle: { id: "b1", part: 1 } });
  assert.deepEqual(bundled.bundles, [{ id: "b1", amount: "70000000", parts: ["30000000", "40000000"] }]);

  const wallets = shippedWallets({ config, store, desk, till, card: a(0xca) })();
  assert.deepEqual(wallets.map((w) => `${w.role}:${w.address}`).sort(), [`agent:${a(0xa1)}`, `agent:${a(0xa9)}`, `card:${a(0xca)}`, `desk:${desk}`, `operator:${a(0x0b)}`, `revenue:${a(0x8e7)}`, `till:${till}`, `treasury:${a(0x7e)}`].sort(), "only Shipped's own wallets, never a blocked payee");

  let jobsRead = 0;
  const live = numbers({ config, hires: () => ({ bundles: [], hires }), record: { syncAll: () => 0, allPayments: () => [] }, excluded: () => wallets, jobOf: async () => (jobsRead++, null), agents: () => ["1"], desk, till });
  const app = new Hono();
  mountNumbers(app, live);
  const doc = (await (await app.request("/numbers.json")).json()) as { figures: { id: string; value: unknown }[]; excluded: unknown[]; ledgers: { export: string }[]; till: string };
  assert.equal(doc.figures.find((f) => f.id === "paying_hirers")!.value, 1);
  assert.equal(doc.excluded.length, 8);
  assert.equal(doc.ledgers[0]!.export, "/agents/1/ledger.jsonl");
  assert.equal(doc.till, till);
  const exported = (await (await app.request("/numbers/hires.json")).json()) as { hires: Hire[] };
  assert.equal(exported.hires.length, 1);
  const page = await (await app.request("/numbers")).text();
  assert.match(page, /npm run cli -- verify numbers/);
  assert.match(page, /Wallets left out of every figure/);
  assert.match(page, /never counted as demand/);
  for (const out of [page, JSON.stringify(doc), JSON.stringify(exported)]) assert.ok(!out.toLowerCase().includes(a(0xd1).slice(2).toLowerCase()), "a blocked payee is never listed");
  assert.doesNotMatch(page, /Related|ecosystem|blocked/i);
  assert.doesNotMatch(page, /independent|third-party|outside demand|growing|—|\bagents? count/i);
  assert.equal((await app.request("/numbers")).headers.get("cache-control"), "public, max-age=60, stale-while-revalidate=300");
  assert.match((await app.request("/numbers")).headers.get("content-security-policy")!, /^default-src 'none'; style-src 'sha256-[A-Za-z0-9+/]+=*'; font-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'$/);
  assert.equal(jobsRead, 0);
});
