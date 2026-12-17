import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Hono } from "hono";
import { createTestClient, createWalletClient, getAddress, http, HttpRequestError, keccak256, stringToBytes, zeroHash, type Address, type Hash, type PrivateKeyAccount } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { canonical, hashJson } from "@shippedcalls/sdk";
import { engagementRegistryAbi } from "../src/abi/engagement-registry.ts";
import { openRecord, type PublicEntry, type PublicRecord } from "../src/checkpoints.ts";
import { chainOf, USDG } from "../src/chain.ts";
import { nodeChecks } from "../src/client/node.ts";
import { configWith, DEV_PRICES, loadConfig, type Config } from "../src/config.ts";
import { CollateralError, type Pins, type QuoteVerdict } from "../src/evidence.ts";
import { indexer, reasonOf, shippedRecords, type Indexer } from "../src/indexer.ts";
import { books as openBooks, type Books } from "../src/ledger.ts";
import { deskVerifier } from "../src/mcp.ts";
import { mountNumbers, numbers, shippedWallets, type BundlePayment, type Hire, type JobFacts, type NumbersDocument } from "../src/numbers.ts";
import { mountRecord, pages } from "../src/pages.ts";
import { policyOf } from "../src/policy.ts";
import { EMPTY_SKILLS, skillLine, type SkillLine } from "../src/skills/chain.ts";
import { openStore, type Store } from "../src/store.ts";
import { EXIT, ledgerReport, main, verifyAgent, verifyLedger, verifyNumbers, type Verification } from "../src/verify.ts";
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
const bundles: BundlePayment[] = [];
let pins: Pins;
const served = new Map<string, string>();
/** The terms the desk serves, by the hash an engagement holds. */
const termsDocs = new Map<string, string>();
/** Serves a terms document as the desk's `/v1/terms/<hash>` does, and returns it for a hire to sign. */
const serveTerms = (doc: string) => (termsDocs.set(keccak256(stringToBytes(doc)), doc), doc);
const terms = (fields: Record<string, unknown>) => JSON.stringify({ format: "shipped-agents/terms/v1", ...fields });
/** How many terms requests the desk refuses with 429 next, and the Retry-After it sends. */
const termsLimit = { refuse: 0, after: "1" };
/** Each agent's skill chain, as the desk's record keeps it. */
const skillLines = new Map<string, SkillLine[]>();
const chainOfAgent = (agentId: string) => skillLines.get(agentId) ?? [];
const requested: string[] = [];
const ids: Record<"dev" | "split" | "bare" | "tampered" | "tdx" | "inside" | "large" | "foreign", bigint> = { dev: 0n, split: 0n, bare: 0n, tampered: 0n, tdx: 0n, inside: 0n, large: 0n, foreign: 0n };
/** Whether the record's enclave answers with TDX quotes or as a development runtime. */
let tdx = false;
let quoteAnswer: () => Promise<QuoteVerdict> = async () => ({ ok: true, status: "UpToDate", advisories: [] });
const verifyQuote = () => quoteAnswer();
const jobs = new Map<string, JobFacts>();
const jobOf = async (id: string) => jobs.get(id) ?? null;

let app: Hono;
const deskFetch = (async (url: string | URL | Request, init?: RequestInit) => {
  const target = new URL(String(url));
  return target.origin === DESK ? app.request(`${target.pathname}${target.search}`, init) : fetch(url, init);
}) as typeof fetch;
/** The evidence server below listens on loopback, which the network guard refuses, so most tests read it directly. */
const plainFetch = async (url: string) => {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`The server answered ${response.status}.`);
  return response.text();
};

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
    requested.push(req.url ?? "");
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
  await w.hire(ids.tdx, clientB, 0n, serveTerms(terms({ product: "run" })));

  ids.inside = await w.addAgent(clientA);
  served.set(`/agents/${ids.inside}/evidence.json`, await w.attest(ids.inside, clientA.address, `https://127.0.0.1:${(server.address() as AddressInfo).port}/agents/${ids.inside}/evidence.json`));
  ids.large = await w.addAgent(clientB);
  await publish(ids.large, clientB.address);
  ids.foreign = await w.mint(clientA);
  served.set(`/agents/${ids.large}/evidence.json`, " ".repeat(4_000_001));

  dir = mkdtempSync(join(tmpdir(), "sa-record-verify-"));
  config = configWith(loadConfig({ ...DEV_PRICES, SA_DATA_DIR: dir, SA_CHAIN_ID: "31337", SA_ENGAGEMENT_REGISTRY: w.registry, SA_REVENUE_WALLET: revenue }), { caps: [rule] });
  store = openStore(dir);
  store.agents.add({ agent_id: ids.dev.toString(), wallet: agent.address, key_name: "agent-dev", kind: "pool", status: "active" });
  store.agents.add({ agent_id: ids.tdx.toString(), wallet: owner.address, key_name: "agent-tdx", kind: "pool", status: "active" });
  ledgers = openBooks(join(dir, "ledgers"));
  await pay(ids.dev, agent, 2_000_000n, "earned", clientB.address);
  await pay(ids.dev, agent, 3_000_000n, "commissioned", clientA.address);
  await pay(ids.tdx, owner, 1_000_000n, "earned", clientB.address);

  index = indexer({ db: store.db, reads: w.reads, registry: w.registry, confirmations: 0n });
  await index.sync();
  const skills = {
    head: (agentId: string) => (chainOfAgent(agentId).length ? { count: chainOfAgent(agentId).length, head: chainOfAgent(agentId).at(-1)!.hash } : EMPTY_SKILLS),
    export: (agentId: string) => chainOfAgent(agentId).map((l) => `${canonical(l)}\n`).join(""),
  };
  record = openRecord({ db: store.db, books: ledgers, key: new Uint8Array(32).fill(5), agents: () => store.agents.list().map((a) => a.agent_id), enclave: { attest: async (data) => (tdx ? tdxAttest(data) : { type: "dev", quote: null, attestation: null }) }, chainId: 31337, identity: () => index.identity(), skills });
  await record.checkpoint(ids.dev.toString(), "schedule");
  await record.checkpoint(ids.tdx.toString(), "schedule");

  const site = pages({ config, agentReady: () => false, reads: w.reads, store, index, recordOf: shippedRecords({ fetch: (async () => Promise.reject(new Error("off"))) as unknown as typeof fetch }), books: ledgers, record, products: [], desk: w.accounts.desk.address, verifyQuote: async () => ({ ok: true, status: "UpToDate", advisories: [] }) });
  app = new Hono();
  app.get("/v1/terms/:hash", (c) => {
    if (termsLimit.refuse > 0) {
      termsLimit.refuse--;
      return c.json({ error: "rate_limited", detail: "Too many requests from this address." }, 429, { "retry-after": termsLimit.after });
    }
    const doc = termsDocs.get(c.req.param("hash"));
    return doc ? c.body(doc, 200, { "content-type": "application/json; charset=utf-8" }) : c.json({ error: "not_found", detail: "No terms have that hash." }, 404);
  });
  mountRecord(app, { site, record });
  mountNumbers(app, numbers({ config, hires: () => ({ bundles, hires }), record, excluded: shippedWallets({ config, store, index, desk: w.accounts.desk.address, till: till.address }), jobOf, agents: () => store.agents.list().map((a) => a.agent_id), desk: w.accounts.desk.address, till: till.address, ttl: 0 }));
});

after(() => {
  ledgers?.close();
  store?.close();
  server?.close();
  w?.stop();
  if (dir) rmSync(dir, { recursive: true, force: true });
});

const verify = (agentId: bigint, options: { allowUnattested?: boolean; maxAgeDays?: number; pins?: Pins } = {}) => verifyAgent({ agentId, registry: w.registry, rpc: w.url, verifyQuote, fetchEvidence: plainFetch, ...options });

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
  assert.match(pinned.report, /^Runtime +\w+, recorded \d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}Z$/m, "times read as everywhere else in the client's lines");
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

test("verify and the record say plainly when no desk on this registry runs an agent", async () => {
  const foreign = await verify(ids.foreign, { allowUnattested: true });
  assert.deepEqual(foreign.failures, ["provider"], "one failure, not a provider, a wallet and a runtime");
  assert.equal(foreign.checks.find((c) => c.name === "provider")!.detail, `Agent ${ids.foreign} is on the Identity Registry but not on this Engagement Registry, so no desk that uses this registry runs it. Check the agent id, or the desk you verify against.`);
  const ledger = await verifyLedger({ agentId: ids.bare.toString(), registry: w.registry, reads: w.reads, desk: DESK, allowUnattested: true, fetch: deskFetch, fetchEvidence: plainFetch, verifyQuote });
  assert.equal(ledger.checks.find((c) => c.name === "export")!.detail, `The desk at ${DESK} does not run agent ${ids.bare}, so it publishes no ledger for it.`);
  const missing = await app.request(`/agents/${ids.bare}/ledger.jsonl`);
  assert.equal(missing.status, 404);
  assert.deepEqual(await missing.json(), { error: "not_found", detail: `This desk does not run agent ${ids.bare}, so it publishes no ledger for it. Every agent is listed at /agents.json.` });
});

test("missing evidence, unknown agents and tampered documents fail", async () => {
  assert.ok((await verify(ids.bare, { allowUnattested: true })).failures.includes("runtime"));
  assert.deepEqual((await verify(999n, { allowUnattested: true })).failures, ["agent"]);
  assert.ok((await verify(ids.tampered, { allowUnattested: true })).failures.includes("hash"));
});

test("evidence is fetched through the network guard, by the CLI and by the desk's verify_agent, so no provider's URI reaches a private address", async (t) => {
  const before = requested.length;
  const inside = await verifyAgent({ agentId: ids.inside, registry: w.registry, rpc: w.url, verifyQuote });
  assert.deepEqual(inside.failures, ["fetch"]);
  assert.match(inside.checks.find((c) => c.name === "fetch")!.detail, /127\.0\.0\.1 resolves to 127\.0\.0\.1, and it is not a public internet address\.$/);
  const desk = (await deskVerifier(configWith(config, { rpc: w.url }))(ids.dev.toString(), { allowUnattested: true })) as Verification;
  assert.deepEqual(desk.failures, ["fetch"]);
  assert.match(desk.checks.find((c) => c.name === "fetch")!.detail, /Only https URLs are allowed\.$/);
  t.mock.method(console, "log", () => {});
  assert.equal(await main(["agent", ids.dev.toString(), "--registry", w.registry, "--rpc", w.url, "--allow-unattested"], { verifyQuote, env: {} }), EXIT.failed);
  assert.equal(requested.length, before, "no request reached the loopback server");

  // The desk the reader names is the one exception: its exports are read from it already, so its evidence is too.
  const named = (agentId: bigint) => main(["agent", agentId.toString(), "--registry", w.registry, "--rpc", w.url, "--desk", base, "--allow-unattested"], { verifyQuote, env: {} });
  assert.equal(await named(ids.dev), EXIT.unchecked);
  assert.deepEqual(requested.slice(before), [`/agents/${ids.dev}/evidence.json`]);
  const out: string[] = [];
  t.mock.method(console, "log", (line: string) => out.push(line));
  assert.equal(await named(ids.large), EXIT.failed);
  assert.match(out.join("\n"), /FAIL {2}fetch .*: The document is larger than 4,000,000 bytes\./);
});

test("an RPC that fails is a check that could not run, never a missing agent", async (t) => {
  const down = new Proxy(w.reads, {
    get(target, prop, receiver) {
      if (prop === "readContract") return async (args: { functionName: string }) => (args.functionName === "ownerOf" ? Promise.reject(new Error("HTTP request failed. Status: 503")) : target.readContract(args as never));
      return Reflect.get(target, prop, receiver);
    },
  });
  await assert.rejects(verifyAgent({ agentId: ids.dev, registry: w.registry, reads: down, verifyQuote, fetchEvidence: plainFetch }), /Status: 503/);

  // The same through the CLI, with an RPC that answers every call but ownerOf with a 503.
  const rpc = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    const calls = [JSON.parse(body) as { method: string; params?: { data?: string }[] }].flat();
    if (calls.some((c) => c.method === "eth_call" && c.params?.[0]?.data?.startsWith("0x6352211e"))) return void res.writeHead(503).end("busy");
    const upstream = await fetch(w.url, { method: "POST", headers: { "content-type": "application/json" }, body });
    res.writeHead(upstream.status, { "content-type": "application/json" }).end(await upstream.text());
  });
  await new Promise<void>((resolve) => rpc.listen(0, "127.0.0.1", resolve));
  t.after(() => rpc.close());
  const out: string[] = [];
  t.mock.method(console, "log", (line: string) => out.push(line));
  t.mock.method(console, "error", (line: string) => out.push(line));
  const origin = `http://127.0.0.1:${(rpc.address() as AddressInfo).port}`;
  const run = (agentId: bigint) => main(["agent", agentId.toString(), "--registry", w.registry, "--rpc", `${origin}/v1/secret-key`], { verifyQuote, fetchEvidence: plainFetch, env: {} });
  assert.equal(await run(ids.dev), EXIT.unavailable);
  assert.equal(out.at(-1), `Verification could not run: The RPC at ${origin} (from --rpc) answered HTTP 503. Name the RPC with --rpc <url> or SHIPPED_AGENTS_RPC.`);
  assert.doesNotMatch(out.join("\n"), /has no agent|secret-key/);
  assert.equal(await main(["agent", "999", "--registry", w.registry, "--rpc", w.url], { verifyQuote, fetchEvidence: plainFetch, env: {} }), EXIT.failed, "an agent the registry refuses is missing");
});

test("an RPC that fails while a ledger's transactions are read stops the check, naming the RPC, and never fails the ledger", async (t) => {
  // Answers every call but transaction receipts, which it refuses with a 503.
  const rpc = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    if ([JSON.parse(body) as { method: string }].flat().some((c) => c.method === "eth_getTransactionReceipt")) return void res.writeHead(503).end("busy");
    const upstream = await fetch(w.url, { method: "POST", headers: { "content-type": "application/json" }, body });
    res.writeHead(upstream.status, { "content-type": "application/json" }).end(await upstream.text());
  });
  await new Promise<void>((resolve) => rpc.listen(0, "127.0.0.1", resolve));
  t.after(() => rpc.close());
  const origin = `http://127.0.0.1:${(rpc.address() as AddressInfo).port}`;
  const agentId = ids.dev.toString();
  const ledger = (options: { rpc?: string; chainRpcs?: Record<number, string>; fetch?: typeof fetch }) => verifyLedger({ agentId, registry: w.registry, desk: DESK, allowUnattested: true, fetch: deskFetch, fetchEvidence: plainFetch, verifyQuote, ...options });
  await assert.rejects(ledger({ rpc: origin }), (error: Error) => error instanceof HttpRequestError && error.status === 503);

  const out: string[] = [];
  t.mock.method(console, "log", (line: string) => out.push(line));
  t.mock.method(console, "error", (line: string) => out.push(line));
  const code = await main(["ledger", agentId, "--registry", w.registry, "--rpc", `${origin}/v1/secret-key`, "--desk", DESK, "--allow-unattested"], { fetch: deskFetch, fetchEvidence: plainFetch, verifyQuote, env: {} });
  assert.equal(code, EXIT.unavailable);
  assert.equal(out.at(-1), `Verification could not run: The RPC at ${origin} (from --rpc) answered HTTP 503. Name the RPC with --rpc <url> or SHIPPED_AGENTS_RPC.`);
  assert.doesNotMatch(out.join("\n"), /FAILED|transactions|secret-key/);

  // The same for an entry on another chain, read through the endpoint --chain-rpc gave for it.
  let prev = "";
  const exported = (await (await app.request(`/agents/${agentId}/ledger.jsonl`)).text()).trim().split("\n").map((l) => JSON.parse(l) as PublicEntry);
  const moved = exported.map((e, i) => {
    const { hash: _old, ...rest } = e;
    const draft = { ...rest, ...(e.type === "authorized" ? { chainId: 8453 } : {}), prev: i === 0 ? e.prev : prev };
    prev = hashJson(draft);
    return { ...draft, hash: prev };
  });
  const elsewhere = (async (url: string | URL | Request, init?: RequestInit) =>
    String(url).endsWith(`/agents/${agentId}/ledger.jsonl`) ? new Response(moved.map((e) => `${canonical(e)}\n`).join("")) : deskFetch(url, init)) as typeof fetch;
  await assert.rejects(ledger({ rpc: w.url, chainRpcs: { 8453: `${origin}/base-key` }, fetch: elsewhere }), (error: Error) => {
    assert.match(error.message, new RegExp(`^The RPC for chain 8453 at ${origin} \\(from --chain-rpc\\) answered HTTP 503 while transaction 0x[0-9a-f]{64} was read\\. Name another with --chain-rpc 8453=<url>\\.$`));
    assert.doesNotMatch(error.message, /base-key/);
    return true;
  });
});

test("a desk that cannot be reached is named, with where its address came from and how to set it", async (t) => {
  const out: string[] = [];
  t.mock.method(console, "error", (line: string) => out.push(line));
  const down = (async () => Promise.reject(new TypeError("fetch failed"))) as typeof fetch;
  const tail = "could not be reached. Name the desk with --desk <url> or SHIPPED_AGENTS_URL.";
  assert.equal(await main(["agent", ids.dev.toString(), "--rpc", w.url], { fetch: down, verifyQuote, env: {} }), EXIT.unavailable);
  assert.equal(out.at(-1), `Verification could not run: The desk at https://desk.shippedagents.com (the default) ${tail}`);
  assert.equal(await main(["agent", ids.dev.toString(), "--rpc", w.url], { fetch: down, verifyQuote, env: { SHIPPED_AGENTS_URL: "http://127.0.0.1:9/" } }), EXIT.unavailable);
  assert.equal(out.at(-1), `Verification could not run: The desk at http://127.0.0.1:9 (from SHIPPED_AGENTS_URL) ${tail}`);
  assert.equal(await main(["ledger", ids.dev.toString(), "--registry", w.registry, "--rpc", w.url, "--desk", "http://127.0.0.1:9", "--allow-unattested"], { fetch: down, fetchEvidence: plainFetch, verifyQuote, env: {} }), EXIT.unavailable, "an unreachable desk is a check that could not run, never a failed one");
  assert.equal(out.at(-1), `Verification could not run: The desk at http://127.0.0.1:9 (from --desk) ${tail}`);
  assert.equal(await main(["numbers", "--rpc", w.url, "--desk", "desk.example"], { fetch: down, verifyQuote, env: {} }), EXIT.usage);
  assert.equal(out.at(-1), "--desk is the desk's address, such as https://desk.shippedagents.com.");
});

test("a registry with no code on the chain read says to name the desk's chain, not what the library answered", async (t) => {
  const out: string[] = [];
  t.mock.method(console, "error", (line: string) => out.push(line));
  const nowhere = "0x000000000000000000000000000000000000dEaD";
  assert.equal(await main(["agent", ids.dev.toString(), "--rpc", w.url, "--registry", nowhere], { fetch: deskFetch, verifyQuote, env: {} }), EXIT.unavailable);
  assert.equal(out.at(-1), `Verification could not run: The Engagement Registry ${nowhere} has no code on the chain read at ${new URL(w.url).origin} (from --rpc). Name the RPC of the chain the desk runs on with --rpc <url> or SHIPPED_AGENTS_RPC.`);
});

test("a reason that carries viem's details reads as one sentence, without the RPC URL", () => {
  assert.equal(reasonOf(new HttpRequestError({ url: `${w.url}/secret`, details: "fetch failed" })), "HTTP request failed: fetch failed");
});

test("verify reads the command line's environment names first, and falls back to the desk's", async (t) => {
  t.mock.method(console, "log", () => {});
  const errors: string[] = [];
  t.mock.method(console, "error", (line: string) => errors.push(line));
  const down = (async () => Promise.reject(new TypeError("fetch failed"))) as typeof fetch;
  assert.equal(await main(["agent", ids.dev.toString(), "--rpc", w.url], { fetch: down, verifyQuote, env: { SHIPPED_AGENTS_REGISTRY: "0xnope" } }), EXIT.usage, "a registry setting that is not an address stops the command");
  assert.equal(errors.at(-1), "SHIPPED_AGENTS_REGISTRY is not an address. Set it to the Engagement Registry's address, or unset it to read the registry from the desk.");
  assert.equal(await main(["agent", ids.dev.toString(), "--rpc", w.url, "--registry", w.registry, "--allow-unattested"], { fetchEvidence: plainFetch, verifyQuote, env: { SA_ENGAGEMENT_REGISTRY: "0xnope" } }), EXIT.unchecked, "--registry comes first");
  const run = (env: NodeJS.ProcessEnv) => main(["agent", ids.dev.toString(), "--allow-unattested"], { verifyQuote, fetchEvidence: plainFetch, env });
  assert.equal(await run({ SHIPPED_AGENTS_RPC: w.url, SHIPPED_AGENTS_REGISTRY: w.registry, SA_RPC_URL: "http://127.0.0.1:1" }), EXIT.unchecked);
  assert.equal(await run({ SA_RPC_URL: w.url, SA_ENGAGEMENT_REGISTRY: w.registry }), EXIT.unchecked);
});

test("the CLI separates exit codes, reads pins files, prints JSON and never prints the RPC URL", async (t) => {
  const out: string[] = [];
  t.mock.method(console, "log", (line: string) => out.push(line));
  t.mock.method(console, "error", (line: string) => out.push(line));
  const args = ["--registry", w.registry, "--rpc", w.url];
  const run = (argv: string[]) => main(argv, { verifyQuote, fetchEvidence: plainFetch, env: {} });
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
  assert.equal(await run(["agent", ids.dev.toString(), "--registry", w.registry, "--rpc", "http://reader:pass@127.0.0.1:1/v1/secret-key"]), EXIT.unavailable);
  assert.deepEqual(out, ["Verification could not run: The RPC at http://127.0.0.1:1 (from --rpc) could not be reached. Name the RPC with --rpc <url> or SHIPPED_AGENTS_RPC."], "the RPC by its origin only: a key can sit in the path or before the host");
});

test("the library's Node checks read a development desk's evidence from it only when given that desk", async () => {
  const check = (desk?: string) => nodeChecks({ rpc: w.url, ...(desk ? { desk } : {}) }).verifyAgent!(ids.dev.toString(), { allowUnattested: true, registry: w.registry, chainId: 31337 }) as unknown as Promise<Verification>;
  const guarded = await check();
  assert.deepEqual(guarded.failures, ["fetch"]);
  assert.match(guarded.checks.find((c) => c.name === "fetch")!.detail, /Only https URLs are allowed/);
  const named = await check(base);
  assert.equal(named.ok, true, named.report);
  assert.deepEqual(named.unchecked.map((c) => c.name), ["allowed", "attested"], "what the CLI leaves unchecked for the same agent");
});

test("an RPC that cannot be reached is named by its origin and the setting it came from", async (t) => {
  const out: string[] = [];
  t.mock.method(console, "error", (line: string) => out.push(line));
  const run = (env: NodeJS.ProcessEnv) => main(["agent", ids.dev.toString(), "--registry", w.registry], { verifyQuote, fetchEvidence: plainFetch, env });
  const tail = "could not be reached. Name the RPC with --rpc <url> or SHIPPED_AGENTS_RPC.";
  assert.equal(await run({ SHIPPED_AGENTS_RPC: "http://127.0.0.1:9/key", SA_RPC_URL: w.url }), EXIT.unavailable);
  assert.equal(out.at(-1), `Verification could not run: The RPC at http://127.0.0.1:9 (from SHIPPED_AGENTS_RPC) ${tail}`);
  assert.equal(await run({ SA_RPC_URL: "http://127.0.0.1:9/key" }), EXIT.unavailable);
  assert.equal(out.at(-1), `Verification could not run: The RPC at http://127.0.0.1:9 (from SA_RPC_URL) ${tail}`);
  assert.ok(out.every((line) => !line.includes("key")));
});

test("verify ledger recomputes the chain, checks it against an attested checkpoint and finds every payment on chain", async () => {
  tdx = true;
  await record.checkpoint(ids.tdx.toString(), "delivery");
  tdx = false;
  const v = await verifyLedger({ agentId: ids.tdx.toString(), registry: w.registry, reads: w.reads, desk: DESK, pins, fetch: deskFetch, fetchEvidence: plainFetch, verifyQuote });
  assert.equal(v.verified, true, v.report);
  assert.equal(v.entries, 2);
  assert.equal(v.checkpoint?.type, "tdx");
  assert.deepEqual(v.payments.map((p) => p.ok), [true]);
  assert.deepEqual(v.totals.earned.map((t) => t.amount), ["1000000"]);
  assert.match(v.report, /VERIFIED/);

  const { osImages: _osImages, ...fewer } = pins;
  const partly = await verifyLedger({ agentId: ids.tdx.toString(), registry: w.registry, reads: w.reads, desk: DESK, pins: fewer, fetch: deskFetch, fetchEvidence: plainFetch, verifyQuote });
  assert.equal(partly.checks.find((c) => c.name === "agent_runtime")?.detail, "The agent's runtime evidence passed, with 1 item not checked.");
  assert.match(partly.report, /^Agent +runtime evidence passed, 1 item not checked$/m);
  assert.match(ledgerReport({ ...partly, checkpoint: { ...partly.checkpoint!, count: 1 } }), /^Checkpoint +1 entry, attested, made \d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}Z$/m);

  const devLedger = await verifyLedger({ agentId: ids.dev.toString(), registry: w.registry, reads: w.reads, desk: DESK, fetch: deskFetch, fetchEvidence: plainFetch, verifyQuote });
  assert.ok(devLedger.failures.includes("checkpoint_attested") && devLedger.failures.includes("agent_runtime"));
  const lenient = await verifyLedger({ agentId: ids.dev.toString(), registry: w.registry, reads: w.reads, desk: DESK, allowUnattested: true, fetch: deskFetch, fetchEvidence: plainFetch, verifyQuote });
  assert.equal(lenient.ok, true, lenient.report);
  assert.ok(lenient.unchecked.some((c) => c.name === "checkpoint_attested"));
  assert.deepEqual(lenient.totals.commissioned.map((t) => t.amount), ["3000000"]);
});

test("--max-age applies to the agent behind a ledger and to every agent behind the numbers", async (t) => {
  t.mock.method(console, "log", () => {});
  const ledger = (extra: string[]) => main(["ledger", ids.tdx.toString(), "--registry", w.registry, "--rpc", w.url, "--desk", DESK, ...extra], { fetch: deskFetch, fetchEvidence: plainFetch, verifyQuote, env: {} });
  await w.reads.request({ method: "evm_increaseTime", params: [60] } as never);
  await w.reads.request({ method: "evm_mine", params: [] } as never);
  assert.equal(await ledger([]), EXIT.unchecked);
  assert.equal(await ledger(["--max-age", "0.0001"]), EXIT.failed, "evidence a minute old is older than 8.64 seconds");
  const numbers = await verifyNumbers({ registry: w.registry, reads: w.reads, desk: DESK, allowUnattested: true, maxAgeDays: 0.0001, fetch: deskFetch, fetchEvidence: plainFetch, verifyQuote, jobOf });
  assert.ok(numbers.ledgers.every((l) => l.failures.includes("agent_runtime")), numbers.report);
});

test("an empty ledger says it has no entries", async () => {
  const empty = (async (url: string | URL | Request, init?: RequestInit) => (String(url).endsWith("/ledger.jsonl") ? new Response("") : deskFetch(url, init))) as typeof fetch;
  const v = await verifyLedger({ agentId: ids.tdx.toString(), registry: w.registry, reads: w.reads, desk: DESK, pins, fetch: empty, fetchEvidence: plainFetch, verifyQuote });
  assert.equal(v.checks.find((c) => c.name === "chain")!.detail, "The ledger has no entries yet.");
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
  jobs.set("41", { worker: w.accounts.owner.address, client: third!.client, amount: 10_000_000n, remainderBps: 10_000, ruling: 1, ruledBy: clientA.address, settled: true, funded: true, balance: 11_000_000n, bond: 1_000_000n });

  const run = () => verifyNumbers({ registry: w.registry, reads: w.reads, desk: DESK, allowUnattested: true, fetch: deskFetch, fetchEvidence: plainFetch, verifyQuote, jobOf });
  const v = await run();
  assert.equal(v.ok, true, v.report);
  assert.equal(v.verified, false, "the development ledger leaves items unchecked");
  assert.deepEqual(v.figures.map((f) => [f.id, f.ok]), [["paying_hirers", true], ["repeat_rate", true], ["accepted_jobs", true], ["fees", true], ["payments_by_label", true]]);
  const published = (id: string) => v.figures.find((f) => f.id === id)!.recomputed;
  assert.equal(published("paying_hirers"), 2);
  assert.deepEqual(published("fees"), [{ chainId: 31337, asset: USDG, amount: String(40_000_000 + 32_000_000 + 10_000_000) }]);
  assert.match(v.report, /figure_fees/);
  const rows = v.report.split("\nLedgers (")[0]!.split("\n").filter((line) => /^ {2}(ok {2}|FAIL|-- {2}) {2}\S/.test(line));
  const width = Math.max(...rows.map((line) => line.slice(8).indexOf(" ")));
  assert.ok(width > 22 && rows.every((line) => line[8 + width] === " " && line[9 + width] !== " "), "every detail starts in one column, after the longest check name");

  const whole = hires[2]!;
  const back = (tx: Hash | null, amount = "4000000"): Hire => ({ ...whole, job: { ...whole.job!, refund: { amount, tx } } });
  const fees = (r: Awaited<ReturnType<typeof run>>) => r.figures.find((f) => f.id === "fees")!.recomputed;
  const returned = await usdg(w.accounts.owner, third!.client, 4_000_000n);
  hires[2] = back(returned);
  const less = await run();
  assert.equal(less.ok, true, less.report);
  assert.deepEqual(fees(less), [{ chainId: 31337, asset: USDG, amount: String(40_000_000 + 32_000_000 + 6_000_000) }], "what came back for failed parts is in no fee");
  hires[2] = back(returned, "5000000");
  assert.match((await run()).checks.find((c) => c.name === "jobs")!.detail, /does not move the 5000000 it paid back for failed parts/);
  hires[2] = back(a);
  assert.ok((await run()).failures.includes("jobs"), "another payment is no refund");
  hires[2] = back(null);
  assert.match((await run()).report, /lists 4000000 paid back for failed parts with no transaction/);
  hires[2] = whole;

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
  jobs.set("41", { ...jobs.get("41")!, client: third!.client, worker: clientB.address });
  const stranger = await run();
  assert.match(stranger.checks.find((c) => c.name === "jobs")!.detail, new RegExp(`its creator is ${clientB.address}, which was never agent \\d+'s wallet`), "a job someone else opened is not the agent's");
  jobs.set("41", { ...jobs.get("41")!, worker: w.accounts.owner.address });
});

/** The numbers export with `change` made to it, as a desk could publish it. */
const rewrite = (change: (doc: NumbersDocument) => void) =>
  (async (url: string | URL | Request, init?: RequestInit) => {
    const response = await deskFetch(url, init);
    if (!String(url).endsWith("/numbers.json")) return response;
    const doc = (await response.json()) as NumbersDocument;
    change(doc);
    return Response.json(doc);
  }) as typeof fetch;
const numbersRun = (get: typeof fetch = deskFetch) => verifyNumbers({ registry: w.registry, reads: w.reads, desk: DESK, allowUnattested: true, fetch: get, fetchEvidence: plainFetch, verifyQuote, jobOf });

test("verify numbers lets one transfer back one hire only", async () => {
  const [, second, third] = index.allEngagements(w.accounts.desk.address);
  jobs.set("41", { ...jobs.get("41")!, client: third!.client });
  assert.equal((await numbersRun()).ok, true);
  const original = [...hires];
  hires[1] = { ...original[1]!, payment: { ...original[0]!.payment! }, moves: [] };
  const twice = await numbersRun();
  hires.splice(0, hires.length, ...original);
  assert.ok(twice.failures.includes("payments"), twice.report);
  assert.match(twice.checks.find((c) => c.name === "payments")!.detail, new RegExp(`hire ${second!.id} \\(.* already backs another hire`));
});

test("verify numbers lets a bundle's one payment back every seat of it, each claiming its own part once, for one client", async () => {
  const original = [...hires];
  const seats = original.map((h, n) => ({ h, n })).filter(({ h }) => h.payment).slice(0, 2);
  assert.equal(seats.length, 2);
  // Only the payments check is read here, so the two hires are made one client's seats of one bundle, whose parts are
  // told apart: 1 unit and the rest of one transfer.
  const client = seats[0]!.h.client;
  const total = seats.reduce((sum, { h }) => sum + BigInt(h.payment!.amount), 0n);
  const parts = ["1", (total - 1n).toString()];
  const tx = await usdg(w.accounts.clientA, till.address, total);
  type Claim = { amount: string; part: number };
  const as = (claims: Claim[], listed = parts, clients = [client, client]) => {
    hires.splice(0, hires.length, ...original);
    for (const [i, { h, n }] of seats.entries()) hires[n] = { ...h, client: clients[i]!, payment: { payer: w.accounts.clientA.address, amount: claims[i]!.amount, tx, bundle: { id: "bundle-1", part: claims[i]!.part } }, moves: [] };
    bundles.splice(0, bundles.length, { id: "bundle-1", amount: listed.reduce((sum, p) => sum + BigInt(p), 0n).toString(), parts: listed });
  };
  const payments = async () => (await numbersRun()).checks.find((c) => c.name === "payments")!;
  const own = parts.map((amount, part) => ({ amount, part }));
  try {
    as(own);
    assert.equal((await payments()).ok, true, "each seat its own part");
    // The probe: two seats both claiming the larger part of one transfer.
    as([own[1]!, own[1]!]);
    assert.match((await payments()).detail, /part 1 of bundle bundle-1 is claimed by another hire too/);
    as([{ amount: parts[1]!, part: 0 }, own[1]!]);
    assert.match((await payments()).detail, /claims \d+ as part 0 of bundle bundle-1, which is 1/, "nor at another part's amount");
    as(own, parts, [client, w.accounts.clientB.address]);
    assert.match((await payments()).detail, /is listed differently by another hire, or for another client/, "every seat one client's");
    as([own[0]!, { amount: parts[1]!, part: 2 }]);
    assert.match((await payments()).detail, /its part 2 is not one of bundle bundle-1's 2/, "a part the bundle does not list");
    as(own);
    bundles[0]!.amount = (total + 1n).toString();
    assert.match((await payments()).detail, /its bundle bundle-1's parts come to \d+, not the \d+ it was paid/);
    bundles.length = 0;
    assert.match((await payments()).detail, /the export lists no payment for its bundle bundle-1/);
    // A desk from before v2 answers v1, where each seat carries the bundle's payment.
    as(own);
    const whole = bundles.splice(0)[0]!;
    for (const { n } of seats) hires[n] = { ...hires[n]!, payment: { ...hires[n]!.payment!, bundle: { ...hires[n]!.payment!.bundle!, amount: whole.amount, parts: whole.parts } as never } };
    assert.equal((await payments()).ok, true, "a v1 export from an older desk still checks");
  } finally {
    bundles.length = 0;
    hires.splice(0, hires.length, ...original);
  }
});

test("verify numbers reads hires from engagement 1 on, whatever block the desk says it reads from", async () => {
  const [first, second] = index.allEngagements(w.accounts.desk.address);
  const opened = await w.reads.getContractEvents({ address: w.registry, abi: engagementRegistryAbi, eventName: "EngagementOpened", fromBlock: 0n });
  const late = opened.find((e) => e.args.engagementId === second!.id)!.blockNumber;
  const dropped = hires.shift()!;
  const skipped = await numbersRun(rewrite((doc) => (doc.fromBlock = late.toString())));
  hires.unshift(dropped);
  assert.ok(skipped.failures.includes("hires_complete"), skipped.report);
  assert.match(skipped.checks.find((c) => c.name === "hires_complete")!.detail, new RegExp(`Engagement ${first!.id} is on chain and not in the hires export`));
});

test("verify numbers lists a published figure it does not compute, and compares every copy of one it does", async () => {
  const extra = await numbersRun(rewrite((doc) => doc.figures.push({ id: "revenue" as never, title: "Revenue", value: 1_000_000, display: "1,000,000 USDG", method: "Everything." })));
  assert.equal(extra.ok, true, extra.report);
  assert.equal(extra.verified, false);
  assert.match(extra.unchecked.find((c) => c.name === "figure_revenue")?.detail ?? "", /^Revenue: the desk publishes 1000000, and this verifier does not compute that figure\.$/);
  const doubled = await numbersRun(rewrite((doc) => doc.figures.push({ ...doc.figures.find((f) => f.id === "fees")!, value: [] })));
  assert.ok(doubled.failures.includes("figure_fees"), "a second, different figure under a known id is compared too");
});

test("verify numbers compares the display text numbers.json gives for each figure with the text its value reads as", async () => {
  const inflated = await numbersRun(rewrite((doc) => (doc.figures.find((f) => f.id === "fees")!.display = "82,000,000 USDG")));
  assert.ok(inflated.failures.includes("figure_fees"), inflated.report);
  assert.match(inflated.checks.find((c) => c.name === "figure_fees")!.detail, /^Fees from wallets Shipped Agents does not run: numbers.json gives the text "82,000,000 USDG", and the published value reads "(82 USDG|None yet)"\.$/);
  const count = await numbersRun(rewrite((doc) => (doc.figures.find((f) => f.id === "paying_hirers")!.display = "200")));
  assert.ok(count.failures.includes("figure_paying_hirers"), count.report);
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
  const relabelled = (async (url: string | URL | Request, init?: RequestInit) =>
    String(url).endsWith(`/agents/${agentId}/ledger.jsonl`) ? new Response(rewritten.map((e) => `${canonical(e)}\n`).join("")) : deskFetch(url, init)) as typeof fetch;
  const v = await verifyLedger({ agentId, registry: w.registry, reads: w.reads, desk: DESK, pins, fetch: relabelled, fetchEvidence: plainFetch, verifyQuote });
  assert.ok(v.checks.find((c) => c.name === "chain")?.ok, "the rebuilt chain holds by itself");
  assert.ok(v.failures.includes("checkpoint_head") && v.failures.includes("checkpoint_history"), v.report);

  const mintTx = await w.reads.waitForTransactionReceipt({ hash: await writer(w.accounts.desk).writeContract({ address: USDG, abi: usdg3009Abi, functionName: "mint", args: [shop, 4_000_000n] }) });
  await pay(ids.tdx, w.accounts.owner, 4_000_000n, "earned", w.accounts.clientB.address, mintTx.transactionHash);
  const other = await usdg(w.accounts.clientB, shop, 5_000_000n);
  await pay(ids.tdx, w.accounts.owner, 5_000_000n, "earned", w.accounts.clientB.address, other);
  const after = await verifyLedger({ agentId, registry: w.registry, reads: w.reads, desk: DESK, pins, fetch: deskFetch, fetchEvidence: plainFetch, verifyQuote });
  assert.ok(after.failures.includes("transactions"));
  assert.deepEqual(after.payments.map((p) => p.ok), [true, false, false]);
  assert.match(after.payments[2]!.detail, /not the agent's wallet/);
  assert.ok(after.unchecked.some((c) => c.name === "unattested_tail"), "entries after the checkpoint are not attested yet");
});

test("--evidence checks an agent against a copy the verifier holds, with the desk and the record's host both down, and refuses a copy that does not hash to the record before reading it", async (t) => {
  const path = `/agents/${ids.dev}/evidence.json`;
  const file = join(dir, "held-evidence.json");
  writeFileSync(file, served.get(path)!);
  const down = async () => Promise.reject(new Error("The server answered 503."));
  const held = (evidence: string, fetchEvidence: (url: string) => Promise<string> = down) => verifyAgent({ agentId: ids.dev, registry: w.registry, rpc: w.url, verifyQuote, fetchEvidence, evidence, allowUnattested: true });

  const fromCopy = await held(file);
  const fromRecord = await verify(ids.dev, { allowUnattested: true });
  assert.deepEqual(fromCopy.checks.map((c) => [c.name, c.ok]), fromRecord.checks.map((c) => [c.name, c.ok]), "the same checks, with the same results");
  assert.deepEqual(fromCopy.unchecked.map((c) => c.name), fromRecord.unchecked.map((c) => c.name));
  assert.equal(fromCopy.checks.find((c) => c.name === "fetch")!.detail, `Read the evidence from ${file}, given with --evidence, in place of ${base}${path}.`);
  assert.equal(fromCopy.evidenceSource, file);
  assert.ok(fromCopy.report.split("\n").some((line) => line.startsWith("Read from") && line.endsWith(file)), "the report names where it was read");
  assert.equal(fromRecord.evidenceSource, `${base}${path}`);

  const fromUrl = await held(`${base}${path}`, plainFetch);
  assert.equal(fromUrl.ok, true, "a URL is read as the record's own address would be");
  assert.equal(fromUrl.evidenceSource, `${base}${path}`);

  writeFileSync(file, served.get(path)!.replace('"type":"dev"', '"type":"tdx"'));
  const altered = await held(file);
  assert.deepEqual(altered.failures, ["hash"]);
  assert.equal(altered.checks.at(-1)!.name, "hash", "nothing in the copy was checked after its hash");
  assert.match(altered.checks.at(-1)!.detail, /^The document in .+ hashes to 0x[0-9a-f]{64}, not to 0x[0-9a-f]{64}, the evidenceHash on chain, so nothing else in it was read\.$/);

  const missing = await held(join(dir, "none.json"));
  assert.equal(missing.checks.find((c) => c.name === "fetch")!.detail, `Could not read the evidence from ${join(dir, "none.json")}: No file can be read at ${join(dir, "none.json")}.`);

  writeFileSync(file, served.get(path)!);
  const out: string[] = [];
  t.mock.method(console, "log", (line: string) => out.push(line));
  t.mock.method(console, "error", (line: string) => out.push(line));
  const deskDown = (async () => Promise.reject(new TypeError("fetch failed"))) as typeof fetch;
  assert.equal(await main(["agent", ids.dev.toString(), "--registry", w.registry, "--rpc", w.url, "--evidence", file, "--allow-unattested"], { fetch: deskDown, fetchEvidence: down, verifyQuote, env: {} }), EXIT.unchecked, "the check runs with the desk down");
  assert.ok(out.some((line) => line.includes(`Read the evidence from ${file}, given with --evidence`)));
  assert.equal(await main(["numbers", "--rpc", w.url, "--evidence", file], { fetch: deskDown, verifyQuote, env: {} }), EXIT.usage);
  assert.equal(out.at(-1), "--evidence is one agent's evidence: use it with verify agent or verify ledger.");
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

test("verify names a command it does not have, and an agent id that is not a number", async (t) => {
  const said: string[] = [];
  t.mock.method(console, "error", (line: string) => void said.push(line));
  assert.equal(await main(["agnet", "12"], { env: {} }), EXIT.usage);
  assert.equal(await main(["ledger", "abc"], { env: {} }), EXIT.usage);
  assert.deepEqual(said, ["There is no verify command agnet. Run npm run cli -- verify --help.", "An agent id is a number, and abc is not one. Run npm run cli -- verify ledger <agentId>."]);
});

test("verify reads a single document up to 4,000,000 bytes, and an export line by line, each line up to 65,536 bytes", async () => {
  const flood = (path: string, chunk: Uint8Array) =>
    (async (url: string | URL | Request, init?: RequestInit) => {
      if (!new URL(String(url)).pathname.endsWith(path)) return deskFetch(url, init);
      let sent = 0;
      return new Response(new ReadableStream({ pull: (c) => (sent++ < 5 ? c.enqueue(chunk) : c.close()) }));
    }) as typeof fetch;
  const long = await verifyLedger({ agentId: ids.dev.toString(), registry: w.registry, reads: w.reads, desk: DESK, fetch: flood("/ledger.jsonl", new Uint8Array(1_000_000).fill(97)), fetchEvidence: plainFetch, verifyQuote, allowUnattested: true });
  assert.match(long.checks.find((c) => c.name === "export")!.detail, /^The ledger or its checkpoints could not be downloaded: Line 1 of the ledger export at \S+ is longer than 65,536 bytes\.$/);
  const numbers = await numbersRun(flood("/numbers.json", new Uint8Array(1_000_000).fill(32)));
  assert.match(numbers.checks.find((c) => c.name === "exports")!.detail, /^The numbers or the hires export could not be downloaded: The numbers at \S+ is larger than 4,000,000 bytes\.$/);
});

test("verify ledger reads an export larger than a single document may be, and it verifies", async () => {
  const book = ledgers(ids.dev);
  // Long product names stand in for the thousands of payments that make a busy agent's ledger this large.
  const product = "p".repeat(30_000);
  for (let i = 0; i < 150; i++) {
    const entry = book.authorize(policy, w.accounts.agent.address, { kind: "payment", agentId: ids.dev.toString(), scope: "task:large", client: null, mark: "earned", product, skill: "pay", purpose: `row ${i}`, chainId: 31337, asset: USDG, amount: 1n, to: shop });
    book.fail(entry.seq, "not sent");
  }
  await record.checkpoint(ids.dev.toString(), "schedule");
  const size = (await (await deskFetch(`${DESK}/agents/${ids.dev}/ledger.jsonl`)).arrayBuffer()).byteLength;
  assert.ok(size > 4_000_000, `the export is ${size} bytes`);
  const v = await verifyLedger({ agentId: ids.dev.toString(), registry: w.registry, reads: w.reads, desk: DESK, fetch: deskFetch, fetchEvidence: plainFetch, verifyQuote, allowUnattested: true });
  // The tests before this one change the agent's evidence and its earlier payments; what reads the export is what counts.
  for (const name of ["export", "chain", "checkpoint_history", "checkpoint_data", "checkpoint_head"]) assert.equal(v.checks.find((c) => c.name === name)?.ok, true, `${name}: ${v.report}`);
  assert.match(v.checks.find((c) => c.name === "export")!.detail, /^Downloaded \d+ entries, each in canonical form\.$/);
});

// Last: its hires and its checkpoint over a skill chain would change what the tests above count.
test("verify ledger compares each hire's skills with the skill chain: checked, mismatched, or unchecked with the reason", async () => {
  const { clientA, clientB } = w.accounts;
  const agentId = ids.tdx.toString();
  const hash = (n: number) => `0x${n.toString(16).padStart(64, "0")}` as Hash;
  const pin = (id: string, h: Hash) => ({ id, version: 1, skillVersion: "1.0.0", hash: h });
  const job = await w.hire(ids.tdx, clientA, 0n, serveTerms(terms({ product: "job", catalog: [pin("acme", hash(1))], nonce: 1 })));
  const seat = await w.hire(ids.tdx, clientA, 0n, serveTerms(terms({ product: "seat", catalog: [], uploads: [{ name: "notes", hash: hash(2) }], nonce: 2 })));
  const waiting = await w.hire(ids.tdx, clientB, 0n, serveTerms(terms({ product: "job", catalog: [pin("zeta", hash(3))], nonce: 3 })));
  const append = (load: Omit<Parameters<typeof skillLine>[3], "engagement"> & { engagement: bigint }) => {
    const chain = skillLines.get(agentId) ?? [];
    chain.push(skillLine(agentId, chain.length, chain.at(-1)?.hash ?? EMPTY_SKILLS.head, { ...load, engagement: load.engagement.toString() }));
    skillLines.set(agentId, chain);
  };
  append({ engagement: job, kind: "catalog", name: "acme", skillHash: hash(1), catalogVersion: 1, version: "1.0.0" });
  append({ engagement: seat, kind: "upload", name: "notes", skillHash: hash(9), catalogVersion: null, version: null });
  tdx = true;
  await record.checkpoint(agentId, "delivery");
  tdx = false;
  const run = () => verifyLedger({ agentId, registry: w.registry, reads: w.reads, desk: DESK, pins, fetch: deskFetch, fetchEvidence: plainFetch, verifyQuote });

  const v = await run();
  const status = (name: string) => v.skills.find((s) => s.name === name)!;
  assert.deepEqual(v.skills.map((s) => [s.engagement, s.kind, s.name, s.status]), [[job.toString(), "catalog", "acme", "checked"], [seat.toString(), "upload", "notes", "mismatched"], [waiting.toString(), "catalog", "zeta", "unchecked"]]);
  assert.equal(status("notes").detail, `Line 1 records it at ${hash(9)}, and the terms name ${hash(2)}.`);
  assert.equal(status("zeta").detail, "No line records it yet: the job has not started its work.");
  for (const name of ["skills_chain", "skills_head", "skills_terms"]) assert.ok(v.checks.find((c) => c.name === name)?.ok, name);
  assert.equal(v.checks.find((c) => c.name === "skills_terms")!.detail, "The terms read for each hire hash to the termsHash its engagement holds on chain.");
  assert.deepEqual(v.failures.filter((f) => f.startsWith("skills")), ["skills_loaded"]);
  assert.ok(v.unchecked.some((c) => c.name === "skills_unchecked"));
  assert.match(v.report, /^Skills the hires' terms name \(3\)$/m);
  assert.match(v.report, new RegExp(`^  mismatched +#${seat} +upload +notes  ${hash(2)}\n +Line 1 records it at ${hash(9)}`, "m"), "the hash its terms name, then what the chain records");

  // Hires that ended without loading: a job did no work, and a seat month ran no task or its client changed the skill.
  const idleJob = await w.hire(ids.tdx, clientB, 3_600n, serveTerms(terms({ product: "job", catalog: [pin("ledger-notes", hash(4))], nonce: 5 })));
  const idleSeat = await w.hire(ids.tdx, clientB, 3_600n, serveTerms(terms({ product: "seat", catalog: [], uploads: [{ name: "inbox", hash: hash(5) }], nonce: 6 })));
  await w.reads.request({ method: "evm_increaseTime", params: [7_200] } as never);
  await w.reads.request({ method: "evm_mine", params: [] } as never);
  const ended = await run();
  const of = (engagement: bigint) => ended.skills.find((s) => s.engagement === engagement.toString())!;
  assert.deepEqual([of(idleJob).status, of(idleJob).detail], ["not run", "The job ended without loading the skills its terms name, so it did no work: a job works only with every skill its terms name."]);
  assert.deepEqual([of(idleSeat).status, of(idleSeat).detail], ["not loaded", "The month ended without loading it at the hash its terms name: no task ran in it, or its client changed or removed it first."]);
  assert.match(ended.unchecked.find((c) => c.name === "skills_unchecked")!.detail, /^1 skill the hires' terms name is not checked/, "only the job still waiting counts as unchecked");
  assert.match(ended.report, new RegExp(`^  not run +#${idleJob} +catalog +ledger-notes`, "m"));

  // When the desk began recording skill loads is read from a checkpoint over an empty chain, once that verifies.
  const later = 10_000_000;
  // The desk's first checkpoint over the empty chain was made before any test switched TDX on, so it is a development one.
  const zeta = async () => (await verifyLedger({ agentId, registry: w.registry, reads: w.reads, desk: DESK, pins, allowUnattested: true, fetch: deskFetch, fetchEvidence: plainFetch, verifyQuote })).skills.find((s) => s.name === "zeta")!.detail;
  store.db.prepare("update record_checkpoints set at = at + ? where agent_id = ? and skill_head is not null").run(later, agentId);
  assert.equal(await zeta(), "No line records it yet: the job has not started its work.", "the desk's list of checkpoints dates nothing");
  store.db.prepare("update record_checkpoints set at = at - ? where agent_id = ? and skill_head is not null").run(later, agentId);
  const docOf = (n: number) => (store.db.prepare("select doc from record_checkpoints where agent_id = ? and n = ?").get(agentId, n) as { doc: string }).doc;
  const serve = (n: number, doc: Record<string, unknown>) => store.db.prepare("update record_checkpoints set doc = ? where agent_id = ? and n = ?").run(canonical(doc), agentId, n);
  const empty = (store.db.prepare("select n from record_checkpoints where agent_id = ? and skill_count = 0 order by n limit 1").get(agentId) as { n: number }).n;
  const emptyDoc = docOf(empty);
  const doc = JSON.parse(emptyDoc) as { at: number; data: string };
  serve(empty, { ...doc, at: doc.at + later });
  assert.match(await zeta(), /^The hire began before this desk recorded skill loads, from .+, so a load before then is not on the chain\.$/, "a hire before a checkpoint over the empty chain is not judged");
  serve(empty, { ...doc, at: doc.at + later, data: zeroHash });
  assert.equal(await zeta(), "No line records it yet: the job has not started its work.", "one that does not verify excuses nothing");
  serve(empty, JSON.parse(emptyDoc));

  // A desk that leaves its checkpoints over the empty chain out of its list cannot date the start from a later one.
  const last = (store.db.prepare("select n from record_checkpoints where agent_id = ? order by n desc limit 1").get(agentId) as { n: number }).n;
  const lastDoc = docOf(last);
  serve(last, { ...JSON.parse(lastDoc), at: JSON.parse(lastDoc).at + later });
  const hiding = (async (url: string | URL | Request, init?: RequestInit) => {
    const response = await deskFetch(url, init);
    if (!new URL(String(url)).pathname.endsWith("/checkpoints.json")) return response;
    const list = (await response.json()) as { checkpoints: { skills?: { count: number } | null }[] };
    return Response.json({ ...list, checkpoints: list.checkpoints.filter((c) => c.skills?.count !== 0) });
  }) as typeof fetch;
  const hidden = await verifyLedger({ agentId, registry: w.registry, reads: w.reads, desk: DESK, pins, allowUnattested: true, fetch: hiding, fetchEvidence: plainFetch, verifyQuote });
  assert.deepEqual(hidden.skills.filter((k) => k.engagement === idleJob.toString()).map((k) => k.status), ["not run"], "a job that never loaded is judged, not excused");
  serve(last, JSON.parse(lastDoc));

  // A line after the latest checkpoint is not covered by it yet.
  append({ engagement: waiting, kind: "catalog", name: "zeta", skillHash: hash(3), catalogVersion: 1, version: "1.0.0" });
  const tail = await run();
  assert.equal(tail.skills.find((s) => s.name === "zeta")!.detail, "Line 2 records it at the hash its terms name, after the latest checkpoint, so no checkpoint covers it yet.");
  assert.ok(tail.unchecked.some((c) => c.name === "skills_unattested_tail"));

  // Terms the desk serves that do not hash to the engagement's termsHash are a failure.
  const zetaTerms = [...termsDocs.entries()].find(([, doc]) => doc.includes('"zeta"'))!;
  termsDocs.set(zetaTerms[0], zetaTerms[1].replace('"nonce":3', '"nonce":4'));
  const altered = await run();
  assert.ok(altered.failures.includes("skills_terms"));
  assert.match(altered.checks.find((c) => c.name === "skills_terms")!.detail, new RegExp(`for 1 engagement \\(${waiting}\\) do not hash to the termsHash on chain`));
  termsDocs.set(zetaTerms[0], zetaTerms[1]);

  // A seat whose terms keep the client's words private names its own skills only there: the chain carries each by its
  // hash, which only the client can match.
  const sealed = await w.hire(ids.tdx, clientA, 0n, serveTerms(terms({ format: "shipped-agents/terms/v2", private: hash(7), product: "seat", catalog: [], nonce: 7 })));
  const n = skillLines.get(agentId)!.length;
  append({ engagement: sealed, kind: "upload", name: hash(6), skillHash: hash(6), catalogVersion: null, version: null });
  const own = (await run()).skills.find((s) => s.engagement === sealed.toString())!;
  assert.deepEqual([own.kind, own.status, own.detail], ["upload", "unchecked", `Line ${n} records a seat's own skill by its hash. This hire's terms keep its own skills private, so only its client can match the line to the skills it signed for.`]);
});

test("verify ledger waits out the desk's limit on terms as Retry-After says, and past its bound says which hires it left", async () => {
  const run = () => verifyLedger({ agentId: ids.tdx.toString(), registry: w.registry, reads: w.reads, desk: DESK, pins, fetch: deskFetch, fetchEvidence: plainFetch, verifyQuote });
  const before = await run();
  Object.assign(termsLimit, { refuse: 2, after: "1" });
  const started = Date.now();
  const waited = await run();
  assert.ok(Date.now() - started >= 2_000, "it waited as asked");
  assert.equal(termsLimit.refuse, 0);
  assert.deepEqual(waited.skills.map((s) => s.status), before.skills.map((s) => s.status), "every hire's terms were read");
  assert.ok(!waited.unchecked.some((c) => c.name === "skills_terms_limited"));

  Object.assign(termsLimit, { refuse: 1_000, after: "300" });
  const refused = await run();
  termsLimit.refuse = 0;
  assert.match(refused.unchecked.find((c) => c.name === "skills_terms_limited")!.detail, /^The desk kept asking to wait before serving more terms, past the 120 seconds this check waits in all, so the skills of \d+ hires? were not checked\. Run verify ledger again in a few minutes\.$/);
  assert.equal(refused.skills.filter((s) => s.status === "checked").length, 0, "no hire is called checked without its terms");
});
