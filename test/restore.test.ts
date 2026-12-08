import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createTestClient, createWalletClient, getAddress, http, keccak256, stringToBytes, toHex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { canonical } from "@shippedcalls/sdk";
import { openDesk } from "../src/bin/desk.ts";
import { chainOf, USDG } from "../src/chain.ts";
import { DEV_PRICES, loadConfig } from "../src/config.ts";
import { logger } from "../src/log.ts";
import { notebook } from "../src/notes.ts";
import { opsMain } from "../src/operator.ts";
import { policyOf } from "../src/policy.ts";
import { EMPTY_SKILLS, skillLine } from "../src/skills/chain.ts";
import { verifyLedger } from "../src/verify.ts";
import { world, type World } from "./anvil.ts";
import { until } from "./desk-world.ts";
import { usdg3009Abi, usdg3009Runtime } from "./fixtures/usdg3009.ts";

// The local chain is the only one these desks reach.
process.env.SA_PAY_CHAINS = "";

const DESK = "http://desk.test";
const shop = getAddress("0x00000000000000000000000000000000000000b1");
const policy = policyOf([{ chainId: 31337, asset: USDG, symbol: "USDG", decimals: 6, perPayment: 5_000_000n, perJob: 20_000_000n, perDay: 50_000_000n }]);
const operatorKey = generatePrivateKey();
const operator = privateKeyToAccount(operatorKey);
const quiet = logger({ write: () => {} });

let w: World;
let dir: string;
const desks: Awaited<ReturnType<typeof openDesk>>[] = [];

const freePort = () =>
  new Promise<number>((resolve) => {
    const server = createServer().listen(0, "127.0.0.1", () => {
      const { port } = server.address() as { port: number };
      server.close(() => resolve(port));
    });
  });

const configOf = (data: string, env: Record<string, string> = {}) =>
  loadConfig({ ...DEV_PRICES, SA_DEV: "1", SA_DATA_DIR: data, SA_CHAIN_ID: "31337", SA_RPC_URL: w.url, SA_ENGAGEMENT_REGISTRY: w.registry, SA_PUBLIC_URL: DESK, SA_OPERATORS: operator.address, ...env });

/** A fetch that reaches `desk` in process for the desk's own URLs, as the network would. */
const reach = (desk: (typeof desks)[number]) =>
  (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : input);
    return url.origin === DESK ? desk.booted.app.request(`${url.pathname}${url.search}`, init) : fetch(input, init);
  }) as typeof fetch;

before(async () => {
  w = await world();
  const node = createTestClient({ mode: "anvil", chain: chainOf(31337, [w.url]), transport: http(w.url) });
  await node.setCode({ address: USDG, bytecode: usdg3009Runtime });
  dir = mkdtempSync(join(tmpdir(), "sa-restore-"));
});

after(() => {
  for (const desk of desks) desk.booted.store.close();
  w?.stop();
  rmSync(dir, { recursive: true, force: true });
});

test("a desk restored from its backup into an empty data directory serves the same record, and it verifies", async () => {
  const first = await openDesk(configOf(join(dir, "first")), { logger: quiet });
  desks.push(first);
  const { booted } = first;
  const node = createTestClient({ mode: "anvil", chain: chainOf(31337, [w.url]), transport: http(w.url) });
  const writer = createWalletClient({ account: w.accounts.desk, chain: chainOf(31337, [w.url]), transport: http(w.url) });

  // An agent with a wallet the enclave made, registered, attested and with a settled payment on its ledger.
  const wallet = booted.keys.create("agent-pool");
  await node.setBalance({ address: wallet.address, value: 10n ** 18n });
  const agentId = await w.addAgent(wallet);
  const evidence = await w.attest(agentId, wallet.address, `${DESK}/agents/${agentId}/evidence.json`);
  booted.store.agents.add({ agent_id: agentId.toString(), wallet: wallet.address, key_name: "agent-pool", kind: "pool", status: "idle" });
  booted.store.agents.setEvidence(agentId.toString(), evidence);
  await w.reads.waitForTransactionReceipt({ hash: await writer.writeContract({ address: USDG, abi: usdg3009Abi, functionName: "mint", args: [wallet.address, 10_000_000n] }) });
  const book = booted.books(agentId);
  const paid = book.authorize(policy, wallet.address, { kind: "payment", agentId: agentId.toString(), scope: "task:one", client: w.accounts.clientA.address, mark: "earned", product: "shop", skill: "pay", purpose: "a dataset", chainId: 31337, asset: USDG, amount: 1_000_000n, to: shop });
  const transfer = await createWalletClient({ account: wallet, chain: chainOf(31337, [w.url]), transport: http(w.url) }).writeContract({ address: USDG, abi: usdg3009Abi, functionName: "transfer", args: [shop, 1_000_000n] });
  await w.reads.waitForTransactionReceipt({ hash: transfer });
  book.settle(paid.seq, transfer);
  // A job hire whose terms name a catalog skill, and its load on the skill chain, as the desk writes them, so the
  // checkpoint covers the chain as well as the ledger.
  const skillHash = `0x${"ab".repeat(32)}` as const;
  const terms = JSON.stringify({ format: "shipped-agents/terms/v1", product: "job", catalog: [{ id: "price-history", version: 1, skillVersion: "1.0.0", hash: skillHash }] });
  booted.store.quotes.add({ id: crypto.randomUUID(), product: "job", agent_id: agentId.toString(), client: w.accounts.clientA.address, caller: null, terms, terms_hash: keccak256(stringToBytes(terms)), message: "", price: "0", expires_at: Math.floor(Date.now() / 1000) + 3_600 });
  const engagement = await w.hire(agentId, w.accounts.clientA, 0n, terms);
  const load = skillLine(agentId.toString(), 0, EMPTY_SKILLS.head, { engagement: engagement.toString(), kind: "catalog", name: "price-history", skillHash, catalogVersion: 1, version: "1.0.0" });
  booted.store.db.prepare("insert into skill_chain (agent_id, n, engagement, kind, name, skill_hash, line, hash) values (?, ?, ?, ?, ?, ?, ?, ?)").run(load.agentId, load.n, load.engagement, load.kind, load.name, load.skillHash, canonical(load), load.hash);
  await first.record.checkpoint(agentId.toString(), "schedule");

  // A seat with a holder, a secret and a note, and a payment in the till.
  const seat = booted.keys.create("agent-seat");
  booted.store.agents.add({ agent_id: "900", wallet: seat.address, key_name: "agent-seat", kind: "seat", status: "active" });
  const now = Math.floor(Date.now() / 1000);
  booted.store.seats.add({ id: "holding-1", agent_id: "900", client: w.accounts.clientB.address, opened_at: now, ends_at: now + 30 * 86_400, billed_through: now });
  booted.vault.put("900", "partner-api", "API_KEY", "sk-test-restore");
  notebook(booted.config.dataDir, "seat-900", booted.enclave.sealer).write("acme", "Acme prefers mail before noon.");
  const block = await w.reads.getBlockNumber();
  booted.till.hold({ taskId: crypto.randomUUID(), quoteId: crypto.randomUUID(), block, payload: { signature: toHex(new Uint8Array(65)), authorization: { from: w.accounts.clientB.address, to: booted.till.address, value: "3000000", validAfter: "0", validBefore: String(now + 200), nonce: toHex(crypto.getRandomValues(new Uint8Array(32))) } } });

  // The invite list: a wallet an operator added, and a code not yet redeemed.
  booted.invites.add(w.accounts.clientA.address, "Acme, by email");
  const { code } = booted.invites.code({ uses: 1, expiresAt: now + 86_400, note: "Beta list" });

  // Two alert events still waiting for a webhook when the backup is taken.
  for (const event of ["raised", "cleared"]) booted.store.db.prepare("insert into alert_events (body) values (?)").run(JSON.stringify({ event, alert: { kind: "funding", key: "funding:desk" } }));

  const ledger = await (await booted.app.request(`/agents/${agentId}/ledger.jsonl`)).text();
  const skills = await (await booted.app.request(`/agents/${agentId}/skills.jsonl`)).text();
  assert.equal(skills, `${canonical(load)}\n`);
  assert.deepEqual((JSON.parse(await (await booted.app.request(`/agents/${agentId}/checkpoints.json`)).text()) as { latest: { skills: unknown } }).latest.skills, { count: 1, head: load.hash }, "the checkpoint covers the chain");
  const checkpoints = await (await booted.app.request(`/agents/${agentId}/checkpoints.json`)).text();
  assert.equal(ledger.trim().split("\n").length, 2);
  const env = { SA_OPERATOR_KEY: operatorKey, SHIPPED_AGENTS_URL: DESK };
  const printed: string[] = [];
  const out = (line: string) => void printed.push(line);
  const archive = join(dir, "desk.sealed");
  assert.equal(await opsMain(["backup", "--out", archive], { env, fetcher: reach(first), out, err: out }), 0, printed.join("\n"));
  const rows = (desk: typeof first, sql: string) => JSON.stringify(desk.booted.store.db.prepare(sql).all());
  const kept = ["select * from agents order by agent_id", "select * from seat_holdings", "select * from till_payments", "select * from record_checkpoints", "select * from invites"];
  const before = kept.map((sql) => rows(first, sql));

  // A new data directory on the same app: in development the sealing key is the one file carried over.
  const second = join(dir, "second");
  mkdirSync(second, { mode: 0o700 });
  copyFileSync(join(booted.config.dataDir, "dev-seal.key"), join(second, "dev-seal.key"));
  const port = await freePort();
  const lines: { msg: string; events?: number }[] = [];
  const opening = openDesk(configOf(second, { SA_RESTORE: "1", SA_PORT: String(port) }), { logger: logger({ write: (line) => void lines.push(JSON.parse(line)) }) });
  const local = `http://127.0.0.1:${port}`;
  await until(async () => (await fetch(`${local}/health`).catch(() => null))?.ok === true, "the desk to wait for a backup");
  assert.equal((await fetch(`${local}/ready`)).status, 503);
  assert.equal((await fetch(`${local}/v1/ops/restore`, { method: "POST", headers: { "x-body-sha256": "0".repeat(64) }, body: "x" })).status, 401, "only an operator sends a backup");

  const cut = join(dir, "cut.sealed");
  writeFileSync(cut, readFileSync(archive).subarray(0, -64));
  // The replacement is reached at a local address and names itself by the desk's public one.
  assert.equal(await opsMain(["restore", archive], { env: { ...env, SHIPPED_AGENTS_URL: local }, out, err: out }), 1);
  assert.equal(printed.at(-1), `The desk at ${local} names itself ${DESK}, so ops signs nothing for it. Nothing was signed. If you reach this desk through your own gateway, set SHIPPED_AGENTS_PUBLIC_URL to the address it names; otherwise check the address you were given.`);
  const reached = { ...env, SHIPPED_AGENTS_URL: local, SHIPPED_AGENTS_PUBLIC_URL: DESK };
  assert.equal(await opsMain(["restore", cut], { env: reached, out, err: out }), 1);
  assert.equal(printed.at(-1), "The archive is cut short. (bad_backup)");
  assert.deepEqual(readdirSync(second), ["dev-seal.key"], "a partial archive writes nothing");

  assert.equal(await opsMain(["restore", archive], { env: reached, out, err: out }), 0, printed.join("\n"));
  assert.match(printed.at(-1)!, /"restored"/);
  const restored = await opening;
  desks.push(restored);

  assert.deepEqual(kept.map((sql) => rows(restored, sql)), before);
  assert.equal(restored.booted.invites.invited(w.accounts.clientA.address), true, "the invite list came back");
  // The backup cannot say which codes were spent after it was taken, so every code it held is expired.
  assert.throws(() => restored.booted.invites.redeem(code, w.accounts.clientB.address), { code: "invite_refused" });
  const backupAt = (JSON.parse(printed.at(-1)!) as { restored: { at: number } }).restored.at;
  assert.deepEqual(restored.booted.invites.codes().map((c) => [c.note, c.expiresAt]), [["Beta list", backupAt]], "ended as of the backup's own time");
  assert.deepEqual(lines.filter((l) => l.msg.startsWith("restore: expired")).map((l) => [l.msg, (l as { codes?: number }).codes, (l as { backupAt?: number }).backupAt]), [["restore: expired the invite codes the backup held; make new ones for anyone who still needs one", 1, backupAt]]);
  assert.equal(restored.booted.keys.load("agent-pool").address, wallet.address, "the agent's key came back");
  assert.equal(restored.booted.deskAccount.address, booted.deskAccount.address);
  assert.equal(restored.booted.till.address, booted.till.address);
  assert.equal(restored.booted.vault.reveal("900", "partner-api", "API_KEY"), "sk-test-restore");
  assert.equal((restored.booted.store.db.prepare("select count(*) as n from alert_events").get() as { n: number }).n, 0, "the backup's waiting alerts describe the desk it was taken from");
  assert.deepEqual(lines.filter((l) => l.msg.startsWith("restore: dropped")).map((l) => [l.msg, l.events]), [["restore: dropped the alert events the backup held", 2]]);
  assert.equal(notebook(second, "seat-900", restored.booted.enclave.sealer).read("acme"), "Acme prefers mail before noon.");
  assert.equal(await (await restored.booted.app.request(`/agents/${agentId}/ledger.jsonl`)).text(), ledger);
  assert.equal(await (await restored.booted.app.request(`/agents/${agentId}/checkpoints.json`)).text(), checkpoints);
  assert.equal(await (await restored.booted.app.request(`/agents/${agentId}/skills.jsonl`)).text(), skills, "the skill chain came back as it was");

  const verified = await verifyLedger({ agentId: agentId.toString(), registry: w.registry, reads: w.reads, desk: DESK, allowUnattested: true, fetch: reach(restored), fetchEvidence: async (url) => (await reach(restored)(url)).text() });
  assert.equal(verified.ok, true, verified.report);
  assert.deepEqual(verified.payments.map((p) => p.ok), [true]);
  assert.deepEqual(verified.skills.map((k) => [k.name, k.status]), [["price-history", "checked"]], "the restored chain and its checkpoint check the hire's skill");
  assert.equal(verified.checks.find((c) => c.name === "skills_chain")!.detail, "The chain's one skill line recomputes to the hash it states.");

  // The restored ledger carries on from where the store's record stopped.
  restored.booted.books(agentId).authorize(policy, wallet.address, { kind: "float", agentId: agentId.toString(), scope: "treasury", client: null, mark: null, product: null, skill: null, purpose: "float", chainId: 31337, asset: USDG, amount: 1n, to: wallet.address });
  assert.equal(restored.record.sync(agentId.toString()), 1);
});
