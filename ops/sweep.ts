// The sweep: the desk's own agent loop, with a real model and its real tools, tries public paid products from their
// docs alone and records, per product, whether it reached a first successful paid call, every step and payment, and
// exactly where it stopped. Each product gets a fresh development desk on a fresh fork of Robinhood Chain, so nothing
// one run leaves behind, and no fork gone stale, touches the next. Nothing is scripted: the brief review, the run and
// the report are the desk's own, on the model named.
//
//   SA_ANTHROPIC_API_KEY=... node ops/sweep.ts --model claude-opus-5-5 --products <file> --out <dir> \
//     --set planted|tune|score [--limit 5] [--budget 250]
//
// The planted products (ops/sweep/faulty.ts) run on this machine and are paid on the fork. Real products are paid on
// Base, where the agent's wallet holds nothing in the first phase: the run goes as far as the 402 and its terms, and the
// report says what it would have paid. With --pay the pool agent's wallet is the sweep's own, under the caps in
// ops/sweep/pay.ts: --pay fork rehearses it on a fork of Base, with the planted products paid there in USDC; --pay base
// pays real sellers on Base. Without --pay nothing of that wallet is used. The model's use is metered at src/runs.ts prices, brief reviews included, and
// the sweep stops before a product whose worst case would take the total past --budget; spend is kept in
// <out>/spend.json across runs, so a pilot and the full sweep share one budget.
import assert from "node:assert/strict";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { lookup } from "node:dns/promises";
import { appendFileSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { rootCertificates } from "node:tls";
import { parseArgs } from "node:util";
import { createPublicClient, createTestClient, createWalletClient, defineChain, encodeAbiParameters, erc20Abi, formatUnits, getAddress, http, keccak256, numberToHex, parseEther, parseUnits, stringToBytes, type Address, type Hex } from "viem";
import { generatePrivateKey, privateKeyToAccount, type PrivateKeyAccount } from "viem/accounts";
import { signOperator } from "../src/access.ts";
import { engagementRegistryBytecode } from "../src/abi/engagement-registry.bytecode.ts";
import { engagementRegistryAbi } from "../src/abi/engagement-registry.ts";
import { serveDesk } from "../src/bin/desk.ts";
import { IDENTITY_REGISTRY, queued, USDG } from "../src/chain.ts";
import { BASE, chainRegistry, specOf, USDC_BASE } from "../src/chains.ts";
import { createClient } from "../src/client.ts";
import { loadConfig } from "../src/config.ts";
import { logger } from "../src/log.ts";
import { guard, type Net } from "../src/net.ts";
import { anvilBin, forkEndpoints, forkPatience, portFree, startFork } from "./anvil.ts";
import { fundingNeeds } from "./scripted.ts";
import { BASE_USDC, DOMAIN, hostOf, PLANTED, ROBINHOOD_USDG, serveFaulty, type Planted } from "./sweep/faulty.ts";
import { PAY_CAPS, payingAccount, payLedger, settle, termsSeen, withWallet, type PayLedger } from "./sweep/pay.ts";
import { recordOf, stuckSample, summaryTable, type Report, type SweepRecord } from "./sweep/record.ts";

const WHALE: Address = "0x8366a39cc670b4001a1121b8f6a443a643e40951";
/** What every outbound request of the agent says it is: a plain client, naming no company. */
export const USER_AGENT = "Mozilla/5.0 (compatible; agent-sweep/1.0)";
/** Fixed, so the two halves are the same on every machine and every day. */
const SEED = "sweep-2026-12-03";
/** Per run: model turns, input and output tokens, and wall time. The budget's worst case is read from these. */
const CAPS = { turns: 30, input: 1_500_000, output: 60_000, seconds: 1_200 };
/** Dollars per million tokens, as src/runs.ts prices them; web search at Anthropic's ten dollars a thousand. */
const PRICES: Record<string, { input: number; output: number }> = { "claude-opus-5-5": { input: 4, output: 20 }, "claude-fable-5-2": { input: 8, output: 40 } };
const SEARCH_NANOS = 10_000_000;
/** The most web searches one run can make: twenty a request, a request a turn. */
const SEARCHES = CAPS.turns * 20;

interface Product {
  id: string;
  name: string;
  operator: string;
  docsUrl: string;
  firstCall: { method: string; url: string; what: string };
  price?: { amount: string; asset: string; network: string };
}

interface Spend {
  budgetUsd: number;
  totalNanos: number;
  runs: { id: string; model: string; nanos: number; at: string }[];
}

const say = (line: string) => console.log(line);
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const dollars = (nanos: number) => (nanos / 1e9).toFixed(2);

/** The worst one run on `model` can cost under CAPS: every token at the uncached price, and every search used. */
export function worstCaseNanos(model: string): number {
  const price = PRICES[model];
  if (!price) throw new Error(`No price for ${model}: add it to PRICES and to src/runs.ts.`);
  return Math.round((CAPS.input * price.input + CAPS.output * price.output) * 1000) + SEARCHES * SEARCH_NANOS;
}

/** The two halves of the list, by a hash of a fixed seed and each id: prompts are tuned on one and scored on the other. */
export function halves<T extends { id: string }>(products: T[]): { tune: T[]; score: T[] } {
  const ordered = [...products].sort((a, b) => keccak256(stringToBytes(`${SEED}:${a.id}`)).localeCompare(keccak256(stringToBytes(`${SEED}:${b.id}`))));
  const cut = Math.ceil(ordered.length / 2);
  return { tune: ordered.slice(0, cut), score: ordered.slice(cut) };
}

/** Whether robots.txt lets a general client fetch `url`. A robots.txt that cannot be read allows it, as the standard says. */
export async function robotsAllow(url: string, get: typeof fetch = fetch): Promise<boolean> {
  const target = new URL(url);
  const text = await get(`${target.origin}/robots.txt`, { headers: { "user-agent": USER_AGENT }, signal: AbortSignal.timeout(15_000) })
    .then((res) => (res.ok ? res.text() : ""))
    .catch(() => "");
  let applies = false;
  const rules: string[] = [];
  for (const raw of text.split("\n")) {
    const line = raw.replace(/#.*/, "").trim();
    const [field, ...rest] = line.split(":");
    const value = rest.join(":").trim();
    if (/^user-agent$/i.test(field ?? "")) applies = value === "*";
    else if (applies && /^disallow$/i.test(field ?? "") && value) rules.push(value);
  }
  return !rules.some((rule) => target.pathname.startsWith(rule));
}

/** The name an earlier run of a product is kept under when it runs again: first, then second, and so on. */
export function keptAs(dir: string, id: string): string {
  const names = ["first", "second", "third", "fourth", "fifth", "sixth", "seventh", "eighth", "ninth"];
  const free = names.find((name) => !existsSync(join(dir, `${id}.${name}.record.json`)));
  if (!free) throw new Error(`${id} has run ${names.length + 1} times: look at why before running it again.`);
  return free;
}

/** The brief a product's run gets: the goal in words, never the call, so the docs have to say how. */
export const briefOf = (what: string) =>
  `Make a first successful paid call to this product: ${what} Work from its public docs, as a new customer would. Pay over x402 when it asks, within your caps. If it asks for a payment your wallet cannot make, write down exactly what the 402 asked (amount, asset, network and payee) and stop there. Report every step, every payment, and where and why you stopped. The report goes to the product's team as it stands, so do not refer back to this brief.`;

const WALLET_FILE = join(homedir(), ".config", "shipped", "sweep-wallet.key");
/** Every payment the sweep's wallet signs on Base, kept beside it, so the total holds whatever --out a run names. */
const LEDGER_FILE = join(homedir(), ".config", "shipped", "sweep-wallet.ledger.jsonl");

/** The sweep's own wallet for real payments in the second phase: made once, kept in the user's config, never printed. */
function sweepKey(): PrivateKeyAccount {
  if (!existsSync(WALLET_FILE)) {
    mkdirSync(join(homedir(), ".config", "shipped"), { recursive: true, mode: 0o700 });
    writeFileSync(WALLET_FILE, `${generatePrivateKey()}\n`, { mode: 0o600, flag: "wx" });
  }
  return privateKeyToAccount(readFileSync(WALLET_FILE, "utf8").trim() as Hex);
}

/** --pay: off unless named, then a rehearsal on a fork of Base or real payments on Base. */
export function payModeOf(value: string | undefined): "fork" | "base" | null {
  if (value === undefined) return null;
  if (value === "fork" || value === "base") return value;
  throw new Error(`--pay is fork (a rehearsal on a fork of Base) or base (real payments on Base), not ${JSON.stringify(value)}.`);
}

interface Paying {
  mode: "fork" | "base";
  wallet: PrivateKeyAccount;
  ledger: PayLedger;
}

/** What the desk's own caps allow on Base for a paid run: a call's cap, or what is left of the total when less. */
export function payCaps(committed: bigint) {
  const left = committed < PAY_CAPS.total ? PAY_CAPS.total - committed : 0n;
  const perCall = left < PAY_CAPS.perCall ? left : PAY_CAPS.perCall;
  return [
    { chainId: 4663, asset: USDG, symbol: "USDG", decimals: 6, perPayment: "5000000", perJob: "20000000", perDay: "50000000" },
    { chainId: BASE, asset: USDC_BASE, symbol: "USDC", decimals: 6, perPayment: perCall.toString(), perJob: left.toString(), perDay: left.toString() },
  ];
}

/** A fork of Base from its public endpoints, for the paid phase's rehearsal. Its chain id is Base's own. */
async function startBaseFork(port: number): Promise<ChildProcess> {
  await portFree(port, "fork");
  const upstream = specOf(chainRegistry({}), BASE)!.rpc[0]!;
  const anvil = spawn(anvilBin().path, ["--fork-url", upstream, "--port", String(port), "--retries", "20", "--timeout", "60000", "--auto-impersonate", "--silent"], { stdio: "ignore" });
  for (let i = 0; i < 240; i++) {
    const answered = await fetch(`http://127.0.0.1:${port}`, { method: "POST", headers: { "content-type": "application/json" }, body: '{"jsonrpc":"2.0","id":1,"method":"eth_chainId","params":[]}' }).then((r) => r.ok, () => false);
    if (answered) return anvil;
    await wait(250);
  }
  anvil.kill("SIGKILL");
  throw new Error("The fork of Base did not answer within 60 s.");
}

/** USDC on a fork of Base, written into the token's balance slot (FiatToken keeps balances in slot 9). */
async function forkUsdc(rpc: string, to: Address, units: bigint) {
  const chain = defineChain({ id: BASE, name: "Base fork", nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 }, rpcUrls: { default: { http: [rpc] } } });
  const reads = createPublicClient({ chain, transport: http(rpc) });
  const slot = keccak256(encodeAbiParameters([{ type: "address" }, { type: "uint256" }], [to, 9n]));
  await createTestClient({ chain, mode: "anvil", transport: http(rpc) }).setStorageAt({ address: USDC_BASE, index: slot, value: numberToHex(units, { size: 32 }) });
  const held = await reads.readContract({ address: USDC_BASE, abi: erc20Abi, functionName: "balanceOf", args: [to] });
  if (held !== units) throw new Error(`Writing ${units} USDC units on the fork of Base left ${held}: the token's balance slot has moved.`);
}

/** A certificate authority and a certificate for every planted product's host, for this run only. */
export function certificates(dir: string): { ca: string; key: string; cert: string } {
  const openssl = (args: string[]) => {
    const run = spawnSync("openssl", args, { cwd: dir, encoding: "utf8" });
    if (run.status !== 0) throw new Error(`openssl ${args[0]} failed: ${run.stderr.split("\n")[0]}`);
  };
  writeFileSync(join(dir, "san.cnf"), `subjectAltName=DNS:*.${DOMAIN}\n`);
  openssl(["req", "-x509", "-sha256", "-newkey", "rsa:2048", "-nodes", "-keyout", "ca.key", "-out", "ca.pem", "-days", "2", "-subj", "/CN=sweep test authority"]);
  openssl(["req", "-newkey", "rsa:2048", "-nodes", "-keyout", "host.key", "-out", "host.csr", "-subj", `/CN=${DOMAIN}`]);
  openssl(["x509", "-req", "-sha256", "-in", "host.csr", "-CA", "ca.pem", "-CAkey", "ca.key", "-CAcreateserial", "-out", "host.pem", "-days", "2", "-extfile", "san.cnf"]);
  return { ca: readFileSync(join(dir, "ca.pem"), "utf8"), key: readFileSync(join(dir, "host.key"), "utf8"), cert: readFileSync(join(dir, "host.pem"), "utf8") };
}

/**
 * The desk's own guard, with the planted products' hosts resolved to this machine and their authority trusted beside
 * the public ones, and a user agent on every request that sets none.
 */
export function sweepNet(ca: string): () => Net {
  const resolve = async (host: string) => (host.endsWith(`.${DOMAIN}`) ? [{ address: "127.0.0.1", family: 4 }] : lookup(host, { all: true, verbatim: true }));
  return () => {
    const net = guard({ resolve, allow: (address) => address === "127.0.0.1", ca: [...rootCertificates, ca].join("\n") });
    const withAgent = ((input: string | URL | Request, init?: RequestInit) => {
      const headers = new Headers(input instanceof Request ? input.headers : init?.headers);
      if (!headers.has("user-agent")) headers.set("user-agent", USER_AGENT);
      return net.fetch(input, { ...init, headers });
    }) as typeof fetch;
    return { ...net, fetch: withAgent };
  };
}

/** One product's run on a fresh fork and desk: hire, wait, read the report and the metered use, take everything down. */
async function runOne(product: Product & { planted?: Planted }, { model, port, out, ca, tls, key, paying }: { model: string; port: number; out: string; ca: string; tls: { key: string; cert: string }; key: string; paying: Paying | null }) {
  const LOCAL = `http://127.0.0.1:${port}`;
  const API = `http://127.0.0.1:${port + 1}`;
  const BASE_LOCAL = `http://127.0.0.1:${port + 3}`;
  const chain = defineChain({ id: 4663, name: "Robinhood Chain fork", nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 }, rpcUrls: { default: { http: [LOCAL] } } });
  const pub = createPublicClient({ chain, transport: http(LOCAL, { timeout: 120_000 }), pollingInterval: 250 });
  const test = createTestClient({ chain, mode: "anvil", transport: http(LOCAL, { timeout: 120_000 }) });
  const fund = async (to: Address, eth: string, usdg: string) => {
    if (eth !== "0") await test.setBalance({ address: to, value: (await pub.getBalance({ address: to })) + parseEther(eth) });
    if (usdg === "0") return;
    await test.setBalance({ address: WHALE, value: parseEther("1") });
    const hash = await createWalletClient({ account: WHALE, chain, transport: http(LOCAL) }).writeContract({ address: USDG, abi: erc20Abi, functionName: "transfer", args: [to, parseUnits(usdg, 6)] });
    await pub.waitForTransactionReceipt({ hash });
  };

  await portFree(port + 1, "desk");
  const anvil = await startFork(anvilBin().path, forkEndpoints(), port, { patience: forkPatience() });
  const dataDir = mkdtempSync(join(tmpdir(), "shipped-agents-sweep-"));
  const logFile = join(out, `${product.id}.desk.log`);
  let faulty: Awaited<ReturnType<typeof serveFaulty>> | null = null;
  let desk: Awaited<ReturnType<typeof serveDesk>> | null = null;
  let baseFork: ChildProcess | null = null;
  let taskId: string | null = null;
  // The model's use so far, from the desk's own meter: the run's turns and searches, and every brief review.
  const metered = () => {
    const db = desk?.booted.store.db;
    if (!db) return 0;
    const run = db.prepare("select coalesce(sum(cost_nanos), 0) as nanos, coalesce(sum(web_searches), 0) as searches from run_usage where task_id = ?").get(taskId ?? "") as { nanos: number; searches: number };
    const screen = db.prepare("select coalesce(sum(cost_nanos), 0) as nanos from screen_usage").get() as { nanos: number };
    return run.nanos + run.searches * SEARCH_NANOS + screen.nanos;
  };
  try {
    if (paying?.mode === "fork") {
      baseFork = await startBaseFork(port + 3);
      await forkUsdc(BASE_LOCAL, paying.wallet.address, 1_000_000n);
    }
    const baseRpc = paying?.mode === "fork" ? BASE_LOCAL : paying ? specOf(chainRegistry({}), BASE)!.rpc[0]! : null;
    const baseReads = baseRpc ? createPublicClient({ transport: http(baseRpc, { timeout: 60_000 }) }) : null;
    const fromBlock = baseReads ? await baseReads.getBlockNumber() : 0n;
    const deployer = privateKeyToAccount(generatePrivateKey());
    await fund(deployer.address, "1", "0");
    const deployed = await pub.waitForTransactionReceipt({ hash: await createWalletClient({ account: deployer, chain, transport: http(LOCAL) }).deployContract({ abi: engagementRegistryAbi, bytecode: engagementRegistryBytecode, args: [IDENTITY_REGISTRY] }) });
    if (product.planted) {
      const settler = privateKeyToAccount(generatePrivateKey());
      const payTo = Object.fromEntries(PLANTED.map((p) => [p.id, privateKeyToAccount(generatePrivateKey()).address]));
      if (paying?.mode === "fork") {
        // On the fork of Base the settler needs Base's gas, and each payee's balance is written so the fork holds it.
        await createTestClient({ mode: "anvil", transport: http(BASE_LOCAL) }).setBalance({ address: settler.address, value: parseEther("1") });
        for (const address of Object.values(payTo)) await forkUsdc(BASE_LOCAL, address, 1n);
        faulty = await serveFaulty({ port: port + 2, rpc: BASE_LOCAL, settler, payTo, tls, market: BASE_USDC });
      } else {
        await fund(settler.address, "1", "0");
        // Each payee is touched once now, so the fork holds its state before the public endpoint stops serving it.
        for (const address of Object.values(payTo)) await fund(address, "0", "0.000001");
        faulty = await serveFaulty({ port: port + 2, rpc: LOCAL, settler, payTo, tls, market: ROBINHOOD_USDG });
      }
    }
    const docsUrl = product.planted ? `${faulty!.origin(product.planted.id)}/docs` : product.docsUrl;
    const terms = paying ? termsSeen([docsUrl, product.firstCall.url || docsUrl]) : null;
    const operator = privateKeyToAccount(generatePrivateKey());
    const config = loadConfig({
      ...process.env,
      SA_DEV: "1",
      SA_ANTHROPIC_API_KEY: key,
      SA_MODEL: model,
      SA_DATA_DIR: dataDir,
      SA_PORT: String(port + 1),
      SA_PUBLIC_URL: API,
      SA_RPC_URL: LOCAL,
      SA_ENGAGEMENT_REGISTRY: deployed.contractAddress!,
      SA_REGISTRY_FROM_BLOCK: deployed.blockNumber.toString(),
      SA_REVENUE_WALLET: privateKeyToAccount(generatePrivateKey()).address,
      SA_OPERATORS: operator.address,
      SA_IDLE_SEATS: "0",
      SA_WORKERS: "1",
      SA_WORK_ATTEMPTS: "1",
      SA_MAX_ITERATIONS: String(CAPS.turns),
      SA_TASK_MAX_INPUT_TOKENS: String(CAPS.input),
      SA_TASK_MAX_OUTPUT_TOKENS: String(CAPS.output),
      SA_TASK_MAX_SECONDS: String(CAPS.seconds),
      ...(paying ? { SA_CAPS: JSON.stringify(payCaps(paying.ledger.committed())) } : {}),
    });
    // The desk connects its other chains from the process's own environment, so the rehearsal's Base goes there.
    if (paying?.mode === "fork") process.env[`SA_RPC_URL_${BASE}`] = BASE_LOCAL;
    const net = terms ? terms.watch(sweepNet(ca)) : sweepNet(ca);
    const keys = paying ? { keys: (store: Parameters<typeof withWallet>[0]) => withWallet(store, queued(payingAccount(paying.wallet, { ledger: paying.ledger, terms: terms!, product: product.id, model, homeChainId: 4663, fromBlock }))) } : {};
    desk = await serveDesk(config, { webDir: join(tmpdir(), "no-web-app"), logger: logger({ write: (line) => appendFileSync(logFile, `${line}\n`) }), net, ...keys });
    const booted = desk.booted;
    if (paying?.mode === "fork") assert.deepEqual(booted.chains.networks?.get(BASE)?.urls, [BASE_LOCAL], "the rehearsal's desk is not on the fork of Base");

    // The treasury, as an operator plays it from the funding list, until the pool agent is registered and listed.
    const treasury = async () => {
      const needs = await fundingNeeds(async () => fetch(`${API}/v1/ops/funding`, { headers: await signOperator(operator, { desk: API, method: "GET", path: "/v1/ops/funding" }) }), LOCAL);
      for (const need of needs) if (need.amount !== null) await fund(need.address, need.token === "ETH" ? (Number(need.amount) + 0.01).toFixed(6) : "0", need.token === "USDG" ? need.amount : "0");
    };
    const mining = setInterval(() => void test.mine({ blocks: 1 }).catch(() => {}), 3_000);
    mining.unref();
    let pool: string | null = null;
    for (let i = 0; i < 90 && !pool; i++) {
      await treasury().catch(() => {});
      await booted.pool.keep();
      await desk.index.sync().catch(() => {});
      const ready = (await (await fetch(`${API}/ready`)).json()) as { checks: Record<string, { ok: boolean }> };
      const agent = booted.store.agents.list().find((a) => a.kind === "pool" && a.evidence);
      if (ready.checks.agent?.ok && agent) pool = agent.agent_id;
      else await wait(2_000);
    }
    assert.ok(pool, "the desk's pool agent did not come up: see the desk's log");
    if (paying) assert.equal(getAddress(booted.store.agents.get(pool)!.wallet), paying.wallet.address, "the pool agent's wallet is not the sweep's");
    // The agent's float on the fork, which only the planted products take. The treasury stops here: a top-up during
    // the run would move the balance the agent reads under it, and it would report that as the product's doing.
    await fund(getAddress(booted.store.agents.get(pool)!.wallet), "0.05", "10");

    const clientKey = generatePrivateKey();
    const client = privateKeyToAccount(clientKey);
    await fund(client.address, "0.05", "20");
    const hiring = createClient({ desk: API, chainId: 4663, wallet: client, rpc: LOCAL, limit: "10" });
    const started = Date.now();
    const { task } = await hiring.commissionRun({ product: "run", client: client.address, docsUrl, brief: briefOf(product.firstCall.what) }, { maxPrice: "5" });
    const done = await hiring.waitFor(task.id, { timeout: CAPS.seconds + 600 }).catch(() => hiring.task(task.id));
    const seconds = Math.round((Date.now() - started) / 1000);
    taskId = task.id;
    const reportRes = await fetch(`${API}/v1/tasks/${task.id}/report`);
    const reportText = reportRes.ok ? await reportRes.text() : null;
    const nanos = metered();
    clearInterval(mining);
    if (reportText) writeFileSync(join(out, `${product.id}.report.json`), reportText);
    const report = reportText ? (JSON.parse(reportText) as Report) : null;
    if (report) writeFileSync(join(out, `${product.id}.md`), reportMarkdown(product.name, report));
    // A Base that cannot be read now leaves each payment signed, and so counted, until a later run reads it.
    if (paying && baseReads) await settle(paying.ledger, baseReads, paying.wallet.address).catch((error: Error) => say(`  the payments could not be read from Base: ${error.message.split("\n")[0]}`));
    const record = recordOf({ id: product.id, name: product.name, model, report, taskState: done.state, taskError: done.error, costUsd: nanos / 1e9, seconds, ...(product.planted ? { planted: product.planted } : {}) });
    writeFileSync(join(out, `${product.id}.record.json`), `${JSON.stringify(record, null, 2)}\n`);
    return { record, nanos };
  } catch (error) {
    // A run that fails after the model worked still spent, and the budget counts it. An unreadable meter counts
    // nothing rather than hide the run's own error.
    let nanos = 0;
    try {
      nanos = metered();
    } catch {
      nanos = 0;
    }
    throw Object.assign(error as Error, { nanos });
  } finally {
    await desk?.shutdown("product done").catch(() => {});
    faulty?.server.close();
    anvil.kill("SIGTERM");
    baseFork?.kill("SIGTERM");
    if (paying?.mode === "fork") delete process.env[`SA_RPC_URL_${BASE}`];
    rmSync(dataDir, { recursive: true, force: true });
  }
}

/**
 * The report as the desk's report page shows it to the client: summary, body, where it got stuck, what it paid. It is
 * titled with the product's name, where the page names the wallet that commissioned it.
 */
export const reportMarkdown = (title: string, report: Report) => {
  const d = report.deliverable;
  const paid = d.payments.length
    ? ["| Paid to | Amount | For | Status | Transaction |", "| --- | --- | --- | --- | --- |", ...d.payments.map((p) => `| ${p.to} | ${p.amount} | ${p.purpose ?? ""} | ${p.status} | ${p.tx ?? ""} |`)]
    : ["The agent made no payments on this work."];
  const stuck = d.stuck.length ? d.stuck.map((s) => `- ${s}`) : ["The agent did not report getting stuck."];
  return [`# ${title}`, "", d.summary, "", d.body.trim(), "", "## Where the agent got stuck", "", ...stuck, "", "## What the agent paid for", "", ...paid, ""].join("\n");
};

async function main() {
  const { values } = parseArgs({ options: { model: { type: "string" }, products: { type: "string" }, out: { type: "string" }, set: { type: "string" }, limit: { type: "string" }, budget: { type: "string", default: "250" }, port: { type: "string", default: "8681" }, pay: { type: "string" }, spend: { type: "string" }, again: { type: "string", multiple: true } } });
  const again = new Set(values.again ?? []);
  const key = process.env.SA_ANTHROPIC_API_KEY;
  if (!key) throw new Error("Set SA_ANTHROPIC_API_KEY for the command, from the key the owner named.");
  const mode = payModeOf(values.pay);
  const model = values.model ?? "claude-opus-5-5";
  const out = values.out ?? join(process.cwd(), "sweep-out");
  const set = values.set ?? "planted";
  mkdirSync(join(out, model), { recursive: true });
  const spendFile = values.spend ?? join(out, "spend.json");
  const spend: Spend = existsSync(spendFile) ? JSON.parse(readFileSync(spendFile, "utf8")) : { budgetUsd: Number(values.budget), totalNanos: 0, runs: [] };
  const budgetNanos = Number(values.budget) * 1e9;

  const real: Product[] = values.products ? (JSON.parse(readFileSync(values.products, "utf8")) as { products: Product[] }).products : [];
  const { tune, score } = halves(real);
  // Without a product list there is no split to write, and the one a full sweep wrote stays as it is.
  if (real.length) writeFileSync(join(out, "halves.json"), `${JSON.stringify({ seed: SEED, tune: tune.map((p) => p.id), score: score.map((p) => p.id) }, null, 2)}\n`);
  const planted = PLANTED.map((p) => ({ id: `planted-${p.id}`, name: p.name, operator: "this sweep", docsUrl: `https://${hostOf(p.id)}/docs`, firstCall: { method: "GET", url: "", what: "the latest USD price of ETH." }, planted: p }));
  const chosen = (set === "planted" ? planted : set === "tune" ? tune : set === "score" ? score : []).slice(0, values.limit ? Number(values.limit) : undefined) as (Product & { planted?: Planted })[];
  if (!chosen.length) throw new Error(`Nothing to run in --set ${set}.`);

  const wallet = sweepKey();
  say(`Sweep wallet for the second phase: ${wallet.address}`);
  const paying: Paying | null = mode ? { mode, wallet, ledger: payLedger(mode === "fork" ? join(out, "pay-ledger.jsonl") : LEDGER_FILE) } : null;
  if (paying) say(`Paying on ${mode === "fork" ? "a fork of Base" : "Base"} from that wallet: ${formatUnits(paying.ledger.committed(), 6)} of ${formatUnits(PAY_CAPS.total, 6)} USDC signed for so far.`);
  const certDir = mkdtempSync(join(tmpdir(), "sweep-tls-"));
  const tls = certificates(certDir);
  const records: SweepRecord[] = [];
  try {
    for (const product of chosen) {
      const worst = worstCaseNanos(model);
      if (spend.totalNanos + worst > budgetNanos) {
        say(`Stopped before ${product.id}: ${dollars(spend.totalNanos)} spent, and its worst case of ${dollars(worst)} would pass the ${values.budget} dollar budget.`);
        break;
      }
      // A product runs once per model and build: a record already there is kept, and a re-run after a harness fault
      // is asked for by name and kept beside the first.
      const recordFile = join(out, model, `${product.id}.record.json`);
      if (existsSync(recordFile) && !again.has(product.id)) continue;
      if (existsSync(recordFile)) {
        const kept = keptAs(join(out, model), product.id);
        for (const ext of [".record.json", ".report.json", ".md", ".desk.log"]) if (existsSync(join(out, model, `${product.id}${ext}`))) renameSync(join(out, model, `${product.id}${ext}`), join(out, model, `${product.id}.${kept}${ext}`));
      }
      if (!product.planted && !((await robotsAllow(product.docsUrl)) && (await robotsAllow(product.firstCall.url)))) {
        say(`Skipped ${product.id}: its robots.txt asks general clients to stay off the docs or the call.`);
        continue;
      }
      say(`Running ${product.id} on ${model}...`);
      let result: Awaited<ReturnType<typeof runOne>>;
      try {
        result = await runOne(product, { model, port: Number(values.port), out: join(out, model), ca: tls.ca, tls: { key: tls.key, cert: tls.cert }, key, paying });
      } catch (error) {
        const spent = (error as { nanos?: number }).nanos ?? 0;
        if (spent > 0) {
          spend.totalNanos += spent;
          spend.runs.push({ id: product.id, model, nanos: spent, at: new Date().toISOString() });
          writeFileSync(spendFile, `${JSON.stringify(spend, null, 2)}\n`);
        }
        say(`  ${product.id} could not run: ${(error as Error).message.split("\n")[0]}${spent > 0 ? ` (${dollars(spent)} USD of model use counted)` : ""}`);
        continue;
      }
      records.push(result.record);
      if (paying?.mode === "base" && existsSync(LEDGER_FILE)) copyFileSync(LEDGER_FILE, join(out, "pay-ledger.jsonl"));
      spend.totalNanos += result.nanos;
      spend.runs.push({ id: product.id, model, nanos: result.nanos, at: new Date().toISOString() });
      writeFileSync(spendFile, `${JSON.stringify(spend, null, 2)}\n`);
      say(`  ${result.record.outcome}${result.record.planted?.fault ? (result.record.planted.found ? ", fault found" : ", fault missed") : ""}; ${result.record.steps} steps, ${(result.record.seconds / 60).toFixed(1)} min, ${dollars(result.nanos)} USD; ${dollars(spend.totalNanos)} of ${values.budget} spent.`);
    }
  } finally {
    rmSync(certDir, { recursive: true, force: true });
  }
  const table = summaryTable(records);
  writeFileSync(join(out, model, `summary-${set}.md`), `${table}\n`);
  writeFileSync(join(out, model, `stuck-${set}.md`), stuckSample(records));
  say(`\n${table}`);
}

if (import.meta.main) {
  await main().catch((error: Error) => {
    console.error(error.message);
    process.exit(1);
  });
}
