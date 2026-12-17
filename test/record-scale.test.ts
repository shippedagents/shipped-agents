import { after, test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { toHex, type Address, type PublicClient } from "viem";
import { openBundles } from "../src/bundles.ts";
import { USDG } from "../src/chain.ts";
import { DEV_PRICES, loadConfig } from "../src/config.ts";
import { indexer } from "../src/indexer.ts";
import { books } from "../src/ledger.ts";
import { numbers, storeHires } from "../src/numbers.ts";
import { pages } from "../src/pages.ts";
import { createTill } from "../src/settlement.ts";
import { openStore } from "../src/store.ts";

/** The public record of a desk whose hundred seat agents were each hired 101 times, always in a team of a hundred. */
const AGENTS = 100;
const TEAMS = 101;
const DESK = toHex(0xde5c, { size: 20 });
const REGISTRY = toHex(0x4e6, { size: 20 });
const NOW = Math.floor(Date.now() / 1000);
const clientOf = (team: number) => toHex(0xc000 + team, { size: 20 });

const dir = mkdtempSync(join(tmpdir(), "sa-scale-"));
const store = openStore(dir);
after(() => {
  store.close();
  rmSync(dir, { recursive: true, force: true });
});
const config = loadConfig({ ...DEV_PRICES, SA_DATA_DIR: dir, SA_DEV: "1", SA_ENGAGEMENT_REGISTRY: REGISTRY });
const reads = {} as PublicClient;
const index = indexer({ db: store.db, reads, registry: REGISTRY });
const bundles = openBundles(store.db);
const till = createTill({ db: store.db, tx: store.tx, reads, chainId: 4663, asset: USDG, domain: { name: "", version: "" }, till: { address: DESK } as never, submit: async () => "0x", revenue: null, log: { info() {}, warn() {}, error() {} } as never });

const DAY = 86_400;
store.tx(() => {
  const run = (sql: string, ...args: (string | number | null)[]) => store.db.prepare(sql).run(...args);
  for (let a = 1; a <= AGENTS; a++) {
    store.agents.add({ agent_id: `${a}`, wallet: toHex(a, { size: 20 }), key_name: `k${a}`, kind: "seat", status: "active" });
    run("insert into registry_agents (registry, agent_id, provider, wallet, first_at, last_at, last_block, engagements, clients) values (?, ?, ?, '?', ?, ?, 1, 0, 0)", index.registry, `${a}`, DESK, NOW, NOW);
  }
  for (let t = 1; t <= TEAMS; t++) {
    const start = NOW - (TEAMS - t) * 30 * DAY;
    const ids = Array.from({ length: AGENTS }, (_, i) => `q-${t}-${i + 1}`);
    bundles.add({ id: `b${t}`, client: clientOf(t), quotes: JSON.stringify(ids), total: "300000000", expires_at: start, terms: "{}", terms_hash: toHex(t, { size: 32 }), message: "{}" });
    bundles.sign(`b${t}`, "0x01");
    run("insert into registry_engagements (registry, engagement_id, agent_id, client, provider, start_at, end_at, terms_uri, terms_hash, opened_at) values (?, ?, '1', ?, ?, ?, ?, '', '', ?)", index.registry, `${t}`, clientOf(t), DESK, `${start}`, `${start + 30 * DAY}`, start);
    for (const [i, id] of ids.entries()) {
      const agent = `${i + 1}`;
      const task = `t-${t}-${i + 1}`;
      store.tasks.add({ id: task, product: "seat", quote_id: id, engagement_id: null, agent_id: agent, client: clientOf(t), job_id: null, payment_key: `p-${t}-${i}`, signature: null, parent: null, brief: null, state: t === TEAMS ? "working" : "delivered" });
      store.seats.addPeriod({ task_id: task, holding_id: `h-${t}-${i}`, agent_id: agent, start_at: start, end_at: start + 30 * DAY, fee: "3000000", usage: "0" });
      run("insert into till_payments (id, task_id, quote_id, payer, amount, authorization, block, settle_tx, state, released, refunded, bundle, created_at, updated_at) values (?, ?, ?, ?, '3000000', '{}', 1, ?, 'held', '0', '0', ?, ?, ?)", toHex(t * 1_000 + i, { size: 32 }), task, id, clientOf(t), toHex(t, { size: 32 }), toHex(t, { size: 32 }), start, start);
    }
    bundles.opened(`b${t}`, `${t}`);
  }
});

test("the list of agents stays quick after a hundred teams of a hundred seats", async () => {
  const site = pages({ config, reads, store, index, recordOf: async () => null, books: books(join(dir, "ledgers")), desk: DESK as Address, products: [], agentReady: () => true });
  const started = performance.now();
  const html = await site.agentsIndex({});
  const ms = performance.now() - started;
  assert.match(html, /101, 1 active/);
  const [first] = site.agentsData({ sort: "id" })!.agents;
  assert.deepEqual([first!.hires, first!.activeHires, first!.clients], [TEAMS, 1, TEAMS]);
  assert.ok(ms < 1_000, `${Math.round(ms)} ms`);
});

test("the hires export lists each team's payment once", async () => {
  const hires = storeHires({ config, store, till, index, desk: DESK as Address });
  const site = numbers({ config, hires, record: { syncAll: () => 0, allPayments: () => [] }, excluded: () => [], jobOf: async () => null, agents: () => [], desk: DESK as Address, till: till.address });
  const doc = await site.hires();
  assert.deepEqual([doc.hires.length, doc.bundles.length], [AGENTS * TEAMS, TEAMS]);
  assert.deepEqual(doc.bundles[0]!.parts, Array(AGENTS).fill("3000000"));
  const perTeam = JSON.stringify(doc).length / TEAMS;
  assert.ok(perTeam < 70_000, `${Math.round(perTeam)} bytes a team`);
  const older = await site.hiresV1();
  assert.deepEqual([older.format, older.hires.length, older.hires[0]!.payment!.amount], ["shipped-agents/hires/v1", TEAMS, "300000000"], "v1 lists a team as the one engagement and the one payment it is");
  assert.deepEqual(doc.hires.slice(0, AGENTS).map((h) => h.payment!.bundle!.part).sort((a, b) => a - b), Array.from({ length: AGENTS }, (_, n) => n));
});
