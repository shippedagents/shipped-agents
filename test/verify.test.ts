import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Hono } from "hono";
import { createTestClient, createWalletClient, getAddress, http, type Address, type Hash, type PrivateKeyAccount } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { canonical, hashJson } from "@shippedcalls/sdk";
import { openRecord, type PublicEntry, type PublicRecord } from "../src/checkpoints.ts";
import { chainOf, USDG } from "../src/chain.ts";
import { DEV_PRICES, loadConfig, type Config } from "../src/config.ts";
import { CollateralError, type Pins, type QuoteVerdict } from "../src/evidence.ts";
import { indexer, shippedRecords, type Indexer } from "../src/indexer.ts";
import { books as openBooks, type Books } from "../src/ledger.ts";
import { mountNumbers, numbers, shippedWallets, type Hire, type JobFacts } from "../src/numbers.ts";
import { mountRecord, pages } from "../src/pages.ts";
import { format, policyOf } from "../src/policy.ts";
import { openStore, type Store } from "../src/store.ts";
import { EXIT, main, verifyAgent, verifyLedger, verifyNumbers } from "../src/verify.ts";
import { world, type World } from "./anvil.ts";
import { tdxEvidence } from "./fixtures/tdx.ts";
import { usdg3009Abi, usdg3009Runtime } from "./fixtures/usdg3009.ts";
import { pinsFor, tdxAttest } from "./record-world.ts";

const DESK = "https://desk.test";
const shop = getAddress("0x00000000000000000000000000000000000000b1");
const revenue = getAddress("0x00000000000000000000000000000000000000e7");
const rule = { chainId: 31337, asset: USDG, symbol: "USDG", decimals: 6, perPayment: 5_000_000n, perJob: 20_000_000n, perDay: 50_000_000n };
const policy = policyOf([rule]);

let w: World;
let server: Server;
let base: string;
let dir: string;
let config: Config;
let store: Store;
let index: Indexer;
let ledgers: Books;
let record: PublicRecord;
let till: PrivateKeyAccount;
let hires: Hire[] = [];
let pins: Pins;
const served = new Map<string, string>();
const ids: Record<"dev" | "split" | "bare" | "tampered" | "tdx", bigint> = { dev: 0n, split: 0n, bare: 0n, tampered: 0n, tdx: 0n };
/** Whether the record's enclave answers with TDX quotes or as a development runtime. */
let tdx = false;
let quoteAnswer: () => Promise<QuoteVerdict> = async () => ({ ok: true, status: "UpToDate", advisories: [] });
const verifyQuote = () => quoteAnswer();
const jobs = new Map<string, JobFacts>();
const jobOf = async (id: string) => jobs.get(id) ?? null;

let app: Hono;
const deskFetch = (async (url: string | URL | Request, init?: RequestInit) => {
  const text = String(url);
  return text.startsWith(DESK) ? app.request(text.slice(DESK.length), init) : fetch(url, init);
}) as typeof fetch;

const chain = () => chainOf(31337, [w.url]);
const writer = (account: PrivateKeyAccount) => createWalletClient({ account, chain: chain(), transport: http(w.url) });
const usdg = async (from: PrivateKeyAccount, to: Address, units: bigint) => {
  const hash = await writer(from).writeContract({ address: USDG, abi: usdg3009Abi, functionName: "transfer", args: [to, units] });
  await w.reads.waitForTransactionReceipt({ hash });
  return hash;
};

/** Books a payment, makes it on chain from `from` and settles it with that transaction. */
async function pay(agentId: bigint, from: PrivateKeyAccount, amount: bigint, mark: "earned" | "commissioned", client: Address, tx?: Hash) {
  const book = ledgers(agentId);
  const entry = book.authorize(policy, from.address, { kind: "payment", agentId: agentId.toString(), scope: `task:${client}`, client, mark, product: "shop", skill: "pay", purpose: "a dataset", chainId: 31337, asset: USDG, amount, to: shop });
  book.settle(entry.seq, tx ?? (await usdg(from, shop, amount)));
  return entry;
}

before(async () => {
  w = await world();
  const test = createTestClient({ mode: "anvil", chain: chain(), transport: http(w.url) });
  await test.setCode({ address: USDG, bytecode: usdg3009Runtime });
  till = privateKeyToAccount(generatePrivateKey());
  await test.setBalance({ address: till.address, value: 10n ** 18n });
  const mint = async (to: Address, units: bigint) => w.reads.waitForTransactionReceipt({ hash: await writer(w.accounts.desk).writeContract({ address: USDG, abi: usdg3009Abi, functionName: "mint", args: [to, units] }) });
  for (const account of [w.accounts.agent, w.accounts.owner, w.accounts.wallet, w.accounts.clientA, w.accounts.clientB]) await mint(account.address, 1_000_000_000n);

  server = createServer((req, res) => {
    const body = served.get(req.url ?? "");
    res.writeHead(body ? 200 : 404, { "content-type": "application/json" }).end(body ?? "{}");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const publish = async (agentId: bigint, wallet: Address, doc?: string) => {
    const path = `/agents/${agentId}/evidence.json`;
    served.set(path, await w.attest(agentId, wallet, `${base}${path}`, doc));
    return path;
  };
  const { agent, owner, wallet, clientA, clientB } = w.accounts;

  ids.dev = await w.addAgent(agent);
  await publish(ids.dev, agent.address);
  await w.hire(ids.dev, clientA, 30n * 86_400n);
  await w.hire(ids.dev, clientB, 30n * 86_400n);

  ids.split = await w.addAgent(owner);
  await w.setAgentWallet(ids.split, wallet.address);
  await publish(ids.split, wallet.address);

  ids.bare = await w.addAgent(clientB);

  ids.tampered = await w.addAgent(wallet);
  const path = await publish(ids.tampered, wallet.address);
  served.set(path, served.get(path)!.replace('"type":"dev"', '"type":"tdx"'));

  ids.tdx = await w.addAgent(owner);
  const doc = tdxEvidence({ chainId: 31337, identityRegistry: w.identity, agentId: ids.tdx, agentWallet: owner.address, binding: await w.reader.bindingOf(ids.tdx) });
  await publish(ids.tdx, owner.address, doc);
  pins = pinsFor(doc);
  await w.hire(ids.tdx, clientB, 0n);

  dir = mkdtempSync(join(tmpdir(), "sa-record-verify-"));
  config = { ...loadConfig({ ...DEV_PRICES, SA_DATA_DIR: dir, SA_CHAIN_ID: "31337", SA_ENGAGEMENT_REGISTRY: w.registry, SA_REVENUE_WALLET: revenue }), caps: [rule] };
  store = openStore(dir);
  store.agents.add({ agent_id: ids.dev.toString(), wallet: agent.address, key_name: "agent-dev", kind: "pool", status: "active" });
  store.agents.add({ agent_id: ids.tdx.toString(), wallet: owner.address, key_name: "agent-tdx", kind: "pool", status: "active" });
  ledgers = openBooks(join(dir, "ledgers"));
  await pay(ids.dev, agent, 2_000_000n, "earned", clientB.address);
  await pay(ids.dev, agent, 3_000_000n, "commissioned", clientA.address);
  await pay(ids.tdx, owner, 1_000_000n, "earned", clientB.address);

  index = indexer({ db: store.db, reads: w.reads, registry: w.registry, confirmations: 0n });
  await index.sync();
  record = openRecord({ db: store.db, books: ledgers, key: new Uint8Array(32).fill(5), agents: () => store.agents.list().map((a) => a.agent_id), enclave: { attest: async (data) => (tdx ? tdxAttest(data) : { type: "dev", quote: null, attestation: null }) }, chainId: 31337, identity: () => index.identity() });
  await record.checkpoint(ids.dev.toString(), "schedule");
  await record.checkpoint(ids.tdx.toString(), "schedule");

  const site = pages({ config, reads: w.reads, store, index, recordOf: shippedRecords({ fetch: (async () => Promise.reject(new Error("off"))) as unknown as typeof fetch }), books: ledgers, record, products: [], desk: w.accounts.desk.address, verifyQuote: async () => ({ ok: true, status: "UpToDate", advisories: [] }) });
  app = new Hono();
  mountRecord(app, { site, record });
  mountNumbers(app, numbers({ config, hires: () => hires, record, excluded: shippedWallets({ config, store, index, desk: w.accounts.desk.address, till: till.address }), jobOf, agents: () => store.agents.list().map((a) => a.agent_id), desk: w.accounts.desk.address, till: till.address, display: (a) => format(BigInt(a.amount), rule), ttl: 0 }));
});

after(() => {
  ledgers?.close();
  store?.close();
  server?.close();
  w?.stop();
  if (dir) rmSync(dir, { recursive: true, force: true });
});

const verify = (agentId: bigint, options: { allowUnattested?: boolean; maxAgeDays?: number; pins?: Pins } = {}) => verifyAgent({ agentId, registry: w.registry, rpc: w.url, verifyQuote, ...options });

test("dev evidence fails, and with --allow-unattested it passes without being called verified", async () => {
  const strict = await verify(ids.dev);
  assert.equal(strict.ok, false);
  assert.deepEqual(strict.failures, ["attested"]);
  assert.equal(strict.provider, w.accounts.desk.address);
  assert.equal(strict.runtime?.evidenceURI, `${base}/agents/${ids.dev}/evidence.json`);
  assert.equal(strict.engagements.length, 2);
  for (const name of ["agent", "provider", "runtime", "event", "fetch", "hash", "binding", "compose"]) assert.ok(strict.checks.find((c) => c.name === name)?.ok, name);
  assert.deepEqual(strict.unchecked.map((c) => c.name), ["allowed"]);
  assert.match(strict.report, /Failed \(1\)[\s\S]*Not checked \(1\)[\s\S]*Passed \(\d+\)/);
  assert.match(strict.report, /FAILED: attested$/);
  assert.ok(!strict.report.includes(w.url));

  const lenient = await verify(ids.dev, { allowUnattested: true });
  assert.equal(lenient.ok, true);
  assert.equal(lenient.verified, false, "an unattested runtime is never verified");
  assert.deepEqual(lenient.unchecked.map((c) => c.name).sort(), ["allowed", "attested"]);
  assert.match(lenient.report, /NOT FULLY CHECKED: no check failed, and 2 items were not checked: allowed, attested\. Each says above what would check it\.$/);
});

test("TDX evidence is verified only with every pin given, and Intel's answer decides the rest", async () => {
  const open = await verify(ids.tdx);
  assert.equal(open.ok, true);
  assert.equal(open.verified, false);
  assert.deepEqual(open.unchecked.map((c) => c.name).sort(), ["allowed", "app_pinned", "boot_pinned", "kms_pinned", "os_pinned"]);
  assert.ok(open.checks.some((c) => c.name === "intel" && c.ok));

  const pinned = await verify(ids.tdx, { pins });
  assert.equal(pinned.verified, true, pinned.report);
  assert.match(pinned.report, /VERIFIED: every check passed, and nothing was left unchecked\.$/);
  assert.equal(pinned.runtime?.appId, pins.appIds![0]);

  const wrong = await verify(ids.tdx, { pins: { ...pins, appIds: ["0x0000000000000000000000000000000000000001"] } });
  assert.deepEqual(wrong.failures, ["app_pinned"]);

  quoteAnswer = async () => Promise.reject(new CollateralError("PCCS unreachable"));
  const offline = await verify(ids.tdx, { pins });
  assert.ok(offline.ok && !offline.verified && offline.unchecked.some((c) => c.name === "intel"), "collateral that cannot be fetched leaves the quote unchecked");
  quoteAnswer = async () => ({ ok: false, status: "OutOfDate", advisories: ["INTEL-SA-01404"], reason: "TCB status OutOfDate is not accepted" });
  assert.deepEqual((await verify(ids.tdx, { pins })).failures, ["intel"]);
  quoteAnswer = async () => ({ ok: true, status: "UpToDate", advisories: [] });
});

test("flags an ERC-8004 owner that is not the agent wallet", async () => {
  const v = await verify(ids.split, { allowUnattested: true });
  assert.equal(v.ok, true);
  assert.equal(v.owner, w.accounts.owner.address);
  assert.equal(v.wallet, w.accounts.wallet.address);
  assert.ok(v.warnings.some((line) => line.includes("is not the agent wallet")));
});

test("missing evidence, unknown agents and tampered documents fail", async () => {
  assert.ok((await verify(ids.bare, { allowUnattested: true })).failures.includes("runtime"));
  assert.deepEqual((await verify(999n, { allowUnattested: true })).failures, ["agent"]);
  assert.ok((await verify(ids.tampered, { allowUnattested: true })).failures.includes("hash"));
});

test("the CLI separates exit codes, reads pins files, prints JSON and never prints the RPC URL", async (t) => {
  const out: string[] = [];
  t.mock.method(console, "log", (line: string) => out.push(line));
  t.mock.method(console, "error", (line: string) => out.push(line));
  const args = ["--registry", w.registry, "--rpc", w.url];
  const run = (argv: string[]) => main(argv, { verifyQuote, env: {} });
  assert.equal(await run([ids.dev.toString(), ...args]), EXIT.failed, "the bare agent id still works");
  assert.equal(await run(["agent", ids.dev.toString(), ...args, "--allow-unattested"]), EXIT.unchecked);
  const file = join(dir, "pins.json");
  writeFileSync(file, JSON.stringify(pins));
  assert.equal(await run(["agent", ids.tdx.toString(), ...args, "--pins", file]), EXIT.verified);
  out.length = 0;
  assert.equal(await run(["agent", ids.tdx.toString(), ...args, "--pins", file, "--json"]), EXIT.verified);
  const json = JSON.parse(out.join("\n")) as { verified: boolean; checks: unknown[] };
  assert.equal(json.verified, true);
  writeFileSync(file, JSON.stringify({ composeHashes: ["nope"] }));
  assert.equal(await run(["agent", ids.tdx.toString(), ...args, "--pins", file]), EXIT.usage);
  assert.equal(await run([]), EXIT.usage);
  assert.equal(await run(["agent", "seven"]), EXIT.usage);
  assert.equal(await run(["numbers", "7"]), EXIT.usage);
  assert.equal(await run(["agent", "1", ...args, "--max-age", "zero"]), EXIT.usage);
  assert.equal(await run(["ledger", "1", ...args, "--chain-rpc", "base"]), EXIT.usage);
  assert.ok(out.length > 0 && out.every((line) => !line.includes(w.url)));

  out.length = 0;
  assert.equal(await run(["agent", ids.dev.toString(), "--registry", w.registry, "--rpc", "http://127.0.0.1:1"]), EXIT.unavailable);
  assert.match(out.join("\n"), /^Verification could not run/);
  assert.ok(!out.join("\n").includes("127.0.0.1"));
});

test("verify ledger recomputes the chain, checks it against an attested checkpoint and finds every payment on chain", async () => {
  tdx = true;
  await record.checkpoint(ids.tdx.toString(), "delivery");
  tdx = false;
  const v = await verifyLedger({ agentId: ids.tdx.toString(), registry: w.registry, reads: w.reads, desk: DESK, pins, fetch: deskFetch, verifyQuote });
  assert.equal(v.verified, true, v.report);
  assert.equal(v.entries, 2);
  assert.equal(v.checkpoint?.type, "tdx");
  assert.deepEqual(v.payments.map((p) => p.ok), [true]);
  assert.deepEqual(v.totals.earned.map((t) => t.amount), ["1000000"]);
  assert.match(v.report, /VERIFIED/);

  const devLedger = await verifyLedger({ agentId: ids.dev.toString(), registry: w.registry, reads: w.reads, desk: DESK, fetch: deskFetch, verifyQuote });
  assert.ok(devLedger.failures.includes("checkpoint_attested") && devLedger.failures.includes("agent_runtime"));
  const lenient = await verifyLedger({ agentId: ids.dev.toString(), registry: w.registry, reads: w.reads, desk: DESK, allowUnattested: true, fetch: deskFetch, verifyQuote });
  assert.equal(lenient.ok, true, lenient.report);
  assert.ok(lenient.unchecked.some((c) => c.name === "checkpoint_attested"));
  assert.deepEqual(lenient.totals.commissioned.map((t) => t.amount), ["3000000"]);
});

test("verify numbers recomputes every figure from the chain and the exports, and catches what the export leaves out", async () => {
  const { clientA, clientB, desk } = w.accounts;
  await index.sync();
  const all = index.allEngagements(desk.address);
  const pay402 = async (client: PrivateKeyAccount, amount: bigint) => usdg(client, till.address, amount);
  const a = await pay402(clientA, 40_000_000n);
  const b = await pay402(clientB, 40_000_000n);
  const releaseA = await usdg(till, revenue, 40_000_000n);
  const refundB = await usdg(till, clientB.address, 8_000_000n);
  const releaseB = await usdg(till, revenue, 32_000_000n);
  assert.equal(all.length, 3);
  const [first, second, third] = all;
  const hire = (e: (typeof all)[number], product: Hire["product"], payment: Hire["payment"], moves: Hire["moves"], job: Hire["job"] = null): Hire => ({
    engagementId: e.id.toString(), agentId: e.agentId.toString(), agentWallet: e.agentId === ids.dev ? w.accounts.agent.address : w.accounts.owner.address, client: e.client, provider: e.provider, product, openedAt: e.openedAt,
    price: { chainId: 31337, asset: USDG, amount: product === "job" ? "10000000" : "40000000" }, payment, moves, job,
  });
  hires = [
    hire(first!, "run", { payer: clientA.address, amount: "40000000", tx: a }, [{ kind: "release", to: revenue, amount: "40000000", tx: releaseA }]),
    hire(second!, "run", { payer: clientB.address, amount: "40000000", tx: b }, [{ kind: "refund", to: clientB.address, amount: "8000000", tx: refundB }, { kind: "release", to: revenue, amount: "32000000", tx: releaseB }]),
    hire(third!, "job", null, [], { id: "41", outcome: "accepted" }),
  ];
  jobs.set("41", { worker: w.accounts.owner.address, client: third!.client, amount: 10_000_000n, remainderBps: 10_000, ruling: 1, ruledBy: clientA.address, settled: true });

  const run = () => verifyNumbers({ registry: w.registry, reads: w.reads, desk: DESK, allowUnattested: true, fetch: deskFetch, verifyQuote, jobOf });
  const v = await run();
  assert.equal(v.ok, true, v.report);
  assert.equal(v.verified, false, "the development ledger leaves items unchecked");
  assert.deepEqual(v.figures.map((f) => [f.id, f.ok]), [["paying_hirers", true], ["repeat_rate", true], ["accepted_jobs", true], ["fees", true], ["payments_by_label", true]]);
  const published = (id: string) => v.figures.find((f) => f.id === id)!.recomputed;
  assert.equal(published("paying_hirers"), 2);
  assert.deepEqual(published("fees"), [{ chainId: 31337, asset: USDG, amount: String(40_000_000 + 32_000_000 + 10_000_000) }]);
  assert.match(v.report, /figure_fees/);

  const dropped = hires.pop()!;
  assert.ok((await run()).failures.includes("hires_complete"));
  hires.push(dropped);
  const hidden = hires[1]!;
  hires[1] = { ...hidden, moves: hidden.moves.filter((m) => m.kind !== "refund") };
  const caught = await run();
  assert.ok(caught.failures.includes("till_complete"), caught.report);
  hires[1] = hidden;
  jobs.set("41", { ...jobs.get("41")!, client: clientB.address === third!.client ? clientA.address : clientB.address });
  assert.ok((await run()).failures.includes("jobs"));
});

test("a rewritten ledger, a payment that never happened and a payment from another wallet are caught", async () => {
  const agentId = ids.tdx.toString();
  const exported = (await (await app.request(`/agents/${agentId}/ledger.jsonl`)).text()).trim().split("\n").map((l) => JSON.parse(l) as PublicEntry);
  // Relabel the payment and rebuild every hash after it, as someone editing the export would have to.
  let prev = exported[0]!.prev;
  const rewritten = exported.map((e) => {
    const { hash: _old, ...rest } = e;
    const draft = { ...rest, ...(e.type === "authorized" ? { label: "commissioned" } : {}), prev };
    const hash = hashJson(draft);
    prev = hash;
    return { ...draft, hash };
  });
  const forged = (async (url: string | URL | Request, init?: RequestInit) =>
    String(url).endsWith(`/agents/${agentId}/ledger.jsonl`) ? new Response(rewritten.map((e) => `${canonical(e)}\n`).join("")) : deskFetch(url, init)) as typeof fetch;
  const v = await verifyLedger({ agentId, registry: w.registry, reads: w.reads, desk: DESK, pins, fetch: forged, verifyQuote });
  assert.ok(v.checks.find((c) => c.name === "chain")?.ok, "the rebuilt chain holds by itself");
  assert.ok(v.failures.includes("checkpoint_head") && v.failures.includes("checkpoint_history"), v.report);

  const mintTx = await w.reads.waitForTransactionReceipt({ hash: await writer(w.accounts.desk).writeContract({ address: USDG, abi: usdg3009Abi, functionName: "mint", args: [shop, 4_000_000n] }) });
  await pay(ids.tdx, w.accounts.owner, 4_000_000n, "earned", w.accounts.clientB.address, mintTx.transactionHash);
  const other = await usdg(w.accounts.clientB, shop, 5_000_000n);
  await pay(ids.tdx, w.accounts.owner, 5_000_000n, "earned", w.accounts.clientB.address, other);
  const after = await verifyLedger({ agentId, registry: w.registry, reads: w.reads, desk: DESK, pins, fetch: deskFetch, verifyQuote });
  assert.ok(after.failures.includes("transactions"));
  assert.deepEqual(after.payments.map((p) => p.ok), [true, false, false]);
  assert.match(after.payments[2]!.detail, /not the agent's wallet/);
  assert.ok(after.unchecked.some((c) => c.name === "unattested_tail"), "entries after the checkpoint are not attested yet");
});

test("evidence older than the limit fails, and a wallet change voids it", async () => {
  assert.ok(!(await verify(ids.dev, { allowUnattested: true, maxAgeDays: 1 })).failures.includes("age"));
  await w.reads.request({ method: "evm_increaseTime", params: [2 * 86_400] } as never);
  await w.reads.request({ method: "evm_mine", params: [] } as never);
  assert.ok((await verify(ids.dev, { allowUnattested: true, maxAgeDays: 1 })).failures.includes("age"));
  await w.setAgentWallet(ids.dev, w.accounts.clientB.address);
  const v = await verify(ids.dev, { allowUnattested: true });
  assert.equal(v.runtime, null);
  assert.ok(v.failures.includes("runtime"));
});
