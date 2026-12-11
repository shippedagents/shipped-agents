// The sweep: the desk's own agent loop, with a real model and its real tools, tries public paid products from their
// docs alone and records, per product, whether it reached a first successful paid call, every step and payment, and
// exactly where it stopped. Each product gets a fresh development desk on a fresh fork of Robinhood Chain, so nothing
// one run leaves behind, and no fork gone stale, touches the next. Nothing is scripted: the brief review, the run and
// the report are the desk's own, on the model named.
//
//   SA_ANTHROPIC_API_KEY=... node ops/sweep.ts --model claude-opus-5-5 --products <file> --out <dir> \
//     --set planted|tune|score|listed [--limit 5] [--budget 250] [--reading] [--wider send_back|leave_out] [--only <file>]
//
// --set listed runs exactly the products in --products, in its order. --only names a JSON list of product ids: any
// other is refused before anything runs (the planted products are always allowed). --reading has each report read
// against its record before the desk takes it (SA_REPORT_READING), by the run's own model; the worst case each product
// is held to then counts the reading's six calls at their caps.
//
// The planted products (ops/sweep/faulty.ts) run on this machine and are paid on the fork. Real products are paid on
// Base, where the agent's wallet holds nothing in the first phase: the run goes as far as the 402 and its terms, and the
// report says what it would have paid. With --pay the pool agent's wallet is the sweep's own, under the caps in
// ops/sweep/pay.ts: --pay fork rehearses it on a fork of Base, with the planted products paid there in USDC; --pay base
// pays real sellers on Base. Without --pay nothing of that wallet is used. The model's use is metered at src/runs.ts prices, brief reviews included, and
// the sweep stops before a product whose worst case would take the total past --budget; spend is kept in
// <out>/spend.json across runs, so a pilot and the full sweep share one budget.
//
// With --panel, the harness runs one product's panel instead: several cold starts shared between models, one combined
// report, and step one with the sealed report for a delivery in two steps (ops/sweep/panel.ts).
import assert from "node:assert/strict";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { lookup } from "node:dns/promises";
import { appendFileSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { rootCertificates } from "node:tls";
import { parseArgs } from "node:util";
import { createPublicClient, createTestClient, createWalletClient, defineChain, encodeAbiParameters, erc20Abi, formatUnits, getAddress, http, isAddress, keccak256, numberToHex, parseEther, parseUnits, stringToBytes, type Address, type Hex } from "viem";
import { generatePrivateKey, privateKeyToAccount, type PrivateKeyAccount } from "viem/accounts";
import { signOperator } from "../src/access.ts";
import { engagementRegistryBytecode } from "../src/abi/engagement-registry.bytecode.ts";
import { engagementRegistryAbi } from "../src/abi/engagement-registry.ts";
import { serveDesk } from "../src/bin/desk.ts";
import { IDENTITY_REGISTRY, queued, USDG } from "../src/chain.ts";
import { assetOf, BASE, chainName, chainRegistry, specOf, USDC_BASE } from "../src/chains.ts";
import { createClient } from "../src/client.ts";
import { loadConfig } from "../src/config.ts";
import { logger } from "../src/log.ts";
import { past, priceOf } from "../src/prices.ts";
import { EDIT_CALLS, editBound } from "../src/reportedit.ts";
import { READING_INPUT, readingBound } from "../src/reportread.ts";
import { guard, NetError, type Net } from "../src/net.ts";
import { anvilBin, forkEndpoints, forkPatience, portFree, startFork, usdgFromWhale } from "./anvil.ts";
import { fundingNeeds } from "./scripted.ts";
import { BASE_USDC, DOMAIN, hostOf, PANEL_PLANTED, PLANTED, PLANTED_PRICE, ROBINHOOD_USDG, serveFaulty, type Planted } from "./sweep/faulty.ts";
import { lockLedger, PAY_CAPS, payingAccount, payLedger, settle, termsSeen, type Paid, type PayLedger, type Terms } from "./sweep/pay.ts";
import { lastAsked, planOf, usdc, type Plan } from "./sweep/preflight.ts";
import { recordOf, stuckSample, summaryTable, type Report, type RunUsage, type SweepRecord } from "./sweep/record.ts";

/** What every outbound request of the agent says it is: a plain client, naming no company. */
export const USER_AGENT = "Mozilla/5.0 (compatible; agent-sweep/1.0)";
/** Fixed, so the two halves are the same on every machine and every day. */
const SEED = "sweep-2026-12-03";
/** Per run: model turns, input and output tokens, and wall time. The budget's worst case is read from these. */
const CAPS: RunCaps = { turns: 30, input: 1_500_000, output: 60_000, seconds: 1_200 };

/** A run's model caps, and the most one turn may write when a panel holds it to less than the desk's own. */
export interface RunCaps {
  turns: number;
  input: number;
  output: number;
  seconds: number;
  perTurn?: number;
}
/** Web search at Anthropic's ten dollars a thousand. Token prices come from src/prices.ts, as the desk's own. */
const SEARCH_NANOS = 10_000_000;
/** The input at which the sweep's desk compacts a run's context: no one turn reads much more than this. */
const COMPACT_AT = 150_000;
/** The most one turn may write, unless the caps hold it lower: the desk's own default. */
const TURN_OUTPUT = 64_000;

export interface Product {
  id: string;
  name: string;
  operator: string;
  docsUrl: string;
  firstCall: { method: string; url: string; what: string };
  price?: { amount: string; asset: string; network: string };
}

export interface Spend {
  budgetUsd: number;
  totalNanos: number;
  runs: { id: string; model: string; nanos: number; at: string }[];
}

/** Whether running something whose worst case is `worstNanos` could take the model use spent so far past `budgetUsd`. */
export const wouldPass = (spentNanos: number, worstNanos: number, budgetUsd: number) => past(spentNanos + worstNanos, budgetUsd * 1e9);

/** The model use kept in `file` across runs, or none yet; refused when its total is not a whole number of nanodollars. */
export function readSpend(file: string, budgetUsd: number): Spend {
  if (!existsSync(file)) return { budgetUsd, totalNanos: 0, runs: [] };
  const spend = JSON.parse(readFileSync(file, "utf8")) as Spend;
  if (!(Number.isSafeInteger(spend.totalNanos) && spend.totalNanos >= 0)) throw new Error(`${file} gives the model use so far as ${JSON.stringify(spend.totalNanos)}, not a whole number of nanodollars, so no budget can be held to it.`);
  return spend;
}

const say = (line: string) => console.log(line);
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const dollars = (nanos: number) => (nanos / 1e9).toFixed(2);

/**
 * The most one run on `model` can cost under `caps`, for the sweep and the panel alike. The loop checks the caps after
 * each turn, so a run can pass them by three turns: the one that crosses a cap, then the two final turns it is given to
 * deliver in. Each of those three reads at most about the compaction trigger and writes at most one turn's output.
 * Every input token is priced at the higher of the input and cache-write prices, and every turn, the two final ones
 * included, may make `searches` web searches (twenty a request, or none for a run that has no search).
 */
export function worstCaseNanos(model: string, caps: RunCaps = CAPS, searches = 20, reading: Reading | null = null): number {
  const price = priceOf(model);
  if (!price) throw new Error(`No price for ${model} in src/prices.ts, so its use cannot be held to the budget.`);
  const input = caps.input + 3 * COMPACT_AT;
  const output = caps.output + 3 * (caps.perTurn ?? TURN_OUTPUT);
  return Math.round((input * Math.max(price.input, price.write5m) + output * price.output) * 1000) + (caps.turns + 2) * searches * SEARCH_NANOS + (reading ? readingWorstNanos(reading) + editWorstNanos(reading) : 0);
}

/**
 * Every desk setting that changes what a run's report says, from the sweep's own flags and never from the shell: the
 * findings form, the reading (its six calls are in the worst case and the budget stop), the editing pass after it (its
 * two calls too), what a reading does with a wider claim after the send-back, the model's effort and its meter line.
 */
export function reportSettings({ reading, wider }: { reading: Reading | null; wider: Wider }): Record<string, string> {
  return { SA_RUN_REPORT: "1", SA_REPORT_READING: reading ? "1" : "0", SA_REPORT_READING_MODEL: reading?.model ?? "", SA_REPORT_READING_INPUT: String(reading?.input ?? READING_INPUT), SA_REPORT_READING_WIDER: wider, SA_REPORT_EDIT: reading ? "1" : "0", SA_EFFORT: "high", SA_METER: "0" };
}
export type Wider = "send_back" | "leave_out";

/** The planted products by the ids the sweep and the panel run them under. */
export const PLANTED_IDS: readonly string[] = [...PLANTED, PANEL_PLANTED].map((p) => `planted-${p.id}`);

/**
 * The products a run may touch when `--only` names a list: any other is refused before anything runs. The planted
 * products, by their own ids, are always allowed; without a list nothing is restricted.
 */
export function onlyListed(ids: readonly string[], only: readonly string[] | null, planted: readonly string[] = PLANTED_IDS): void {
  if (!only) return;
  const outside = ids.filter((id) => !planted.includes(id) && !only.includes(id));
  if (outside.length) throw new Error(`${outside.join(", ")} ${outside.length === 1 ? "is" : "are"} not in the --only list, so nothing was run.`);
}

/** The ids an `--only` file lists: a JSON array of product ids. */
export function onlyFrom(file: string | undefined): string[] | null {
  if (!file) return null;
  const ids = JSON.parse(readFileSync(file, "utf8")) as unknown;
  if (!Array.isArray(ids) || !ids.every((id) => typeof id === "string" && id.length > 0)) throw new Error(`${file} is not a JSON list of product ids.`);
  return ids as string[];
}

/** A report's reading, when the sweep turns it on: the model that reads, and its input cap. */
export interface Reading {
  model: string;
  input?: number;
}

/**
 * The most a report's readings can cost: six calls (two readings, each one whole call and, when it is cut, refused or
 * not in the reader's shape, two halves), each at `readingBound`, the most the desk meters one reading call at.
 */
export const READING_CALLS = 6;
/** The most a report's editing pass can cost: its call and its one more try, each at the edit's bound. */
export const editWorstNanos = ({ model }: Reading): number => EDIT_CALLS * editBound(model).costNanos;

export function readingWorstNanos({ model, input = READING_INPUT }: Reading): number {
  if (!priceOf(model)) throw new Error(`No price for ${model} in src/prices.ts, so its readings cannot be held to the budget.`);
  return READING_CALLS * readingBound(model, input).costNanos;
}

/** The products a set names: the planted ones, a half of the list, or exactly the list given with --products, in its order. */
export function chooseSet<T>(set: string, { planted, tune, score, listed, products }: { planted: T[]; tune: T[]; score: T[]; listed: T[]; products?: string }): T[] {
  if (set === "listed" && !products) throw new Error("--set listed runs exactly the products in --products: name the file.");
  return set === "planted" ? planted : set === "tune" ? tune : set === "score" ? score : set === "listed" ? listed : [];
}

/** The two halves of the list, by a hash of a fixed seed and each id. */
export function halves<T extends { id: string }>(products: T[]): { tune: T[]; score: T[] } {
  const ordered = [...products].sort((a, b) => keccak256(stringToBytes(`${SEED}:${a.id}`)).localeCompare(keccak256(stringToBytes(`${SEED}:${b.id}`))));
  const cut = Math.ceil(ordered.length / 2);
  return { tune: ordered.slice(0, cut), score: ordered.slice(cut) };
}

/** The paths a robots.txt asks general clients to stay off. */
function disallowed(text: string): string[] {
  let applies = false;
  const rules: string[] = [];
  for (const raw of text.split("\n")) {
    const line = raw.replace(/#.*/, "").trim();
    const [field, ...rest] = line.split(":");
    const value = rest.join(":").trim();
    if (/^user-agent$/i.test(field ?? "")) applies = value === "*";
    else if (applies && /^disallow$/i.test(field ?? "") && value) rules.push(value);
  }
  return rules;
}

/** Whether robots.txt lets a general client fetch `url`. A robots.txt that cannot be read allows it, as the standard says. */
export async function robotsAllow(url: string, get: typeof fetch = fetch): Promise<boolean> {
  const target = new URL(url);
  const text = await get(`${target.origin}/robots.txt`, { headers: { "user-agent": USER_AGENT }, signal: AbortSignal.timeout(15_000) })
    .then((res) => (res.ok ? res.text() : ""))
    .catch(() => "");
  return !disallowed(text).some((rule) => target.pathname.startsWith(rule));
}

/** The name an earlier run of a product is kept under when it runs again: first, then second, and so on. */
export function keptAs(dir: string, id: string): string {
  const names = ["first", "second", "third", "fourth", "fifth", "sixth", "seventh", "eighth", "ninth"];
  const free = names.find((name) => !existsSync(join(dir, `${id}.${name}.record.json`)));
  if (!free) throw new Error(`${id} has run ${names.length + 1} times: look at why before running it again.`);
  return free;
}

/** The brief a product's run gets: the goal in words, never the call, so the docs have to say how. */
export const briefOf = (what: string) => `Make a first successful paid call to this product: ${what} Work from its public docs, as a new customer would. Pay over x402 when it asks, within your caps. If it asks for a payment your wallet cannot make, stop there.`;

const walletFile = () => join(homedir(), ".config", "shipped", "sweep-wallet.key");
/** Every payment the sweep's wallet signs on Base, kept beside it, so the total holds whatever --out a run names. */
const ledgerFile = () => join(homedir(), ".config", "shipped", "sweep-wallet.ledger.jsonl");

/** The sweep's own wallet for real payments on Base, if it was ever made. Read only; it is never printed. */
function existingKey(): PrivateKeyAccount | null {
  return existsSync(walletFile()) ? privateKeyToAccount(readFileSync(walletFile(), "utf8").trim() as Hex) : null;
}

/**
 * The wallet a paid mode signs with. A rehearsal on a fork of Base gets one made for it and thrown away, so nothing a
 * rehearsal signs is ever worth anything on Base; only a real run on Base reads, or first makes, the sweep's own.
 */
export function walletFor(mode: "fork" | "base"): PrivateKeyAccount {
  if (mode === "fork") return privateKeyToAccount(generatePrivateKey());
  if (!existsSync(walletFile())) {
    mkdirSync(join(homedir(), ".config", "shipped"), { recursive: true, mode: 0o700 });
    writeFileSync(walletFile(), `${generatePrivateKey()}\n`, { mode: 0o600, flag: "wx" });
  }
  return privateKeyToAccount(readFileSync(walletFile(), "utf8").trim() as Hex);
}

/** --pay: off unless named, then a rehearsal on a fork of Base or real payments on Base. */
export function payModeOf(value: string | undefined): "fork" | "base" | null {
  if (value === undefined) return null;
  if (value === "fork" || value === "base") return value;
  throw new Error(`--pay is fork (a rehearsal on a fork of Base) or base (real payments on Base), not ${JSON.stringify(value)}.`);
}

export interface Paying {
  mode: "fork" | "base";
  wallet: PrivateKeyAccount;
  ledger: PayLedger;
  /** On Base, the most each product may be paid: what the sweep recorded its 402 asking. */
  limits?: Map<string, bigint>;
  /** On Base, the payee each product's recorded 402 named, when the record kept it. */
  payees?: Map<string, string | null>;
  /** A panel's start: the key it pays through and the desk's caps for it, in place of the sweep's. */
  start?: { key: (terms: Terms, fromBlock: bigint) => PrivateKeyAccount; caps: () => ReturnType<typeof payCaps> };
}

/**
 * What the desk's own caps allow on Base for a paid run: a call's cap, or what is left of the total when less, and on
 * a product with a recorded price, no more than that price.
 */
export function payCaps(committed: bigint, limit?: bigint) {
  const least = (...xs: bigint[]) => xs.reduce((a, b) => (b < a ? b : a));
  const left = committed < PAY_CAPS.total ? PAY_CAPS.total - committed : 0n;
  const job = limit === undefined ? left : least(left, limit);
  return [
    { chainId: 4663, asset: USDG, symbol: "USDG", decimals: 6, perPayment: "5000000", perJob: "20000000", perDay: "50000000" },
    { chainId: BASE, asset: USDC_BASE, symbol: "USDC", decimals: 6, perPayment: least(job, PAY_CAPS.perCall).toString(), perJob: job.toString(), perDay: left.toString() },
  ];
}

/** What a rehearsal's wallet holds on each product's fork of Base. */
export const FORK_USDC = 1_000_000n;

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
 * the public ones, a user agent on every request that sets none, and each site's robots.txt read once and kept to on
 * every request: a path it asks general clients to stay off is refused before anything is sent.
 */
export function sweepNet(ca: string): () => Net {
  const resolve = async (host: string) => (host.endsWith(`.${DOMAIN}`) ? [{ address: "127.0.0.1", family: 4 }] : lookup(host, { all: true, verbatim: true }));
  return () => keptToRobots(guard({ resolve, allow: (address) => address === "127.0.0.1", ca: [...rootCertificates, ca].join("\n") }));
}

/**
 * A net that reads each site's robots.txt once and keeps to it on every request, with a user agent on every request
 * that sets none: a path the file asks general clients to stay off is refused before anything is sent.
 */
export function keptToRobots(net: Net): Net {
  const robots = new Map<string, Promise<string[]>>();
  const kept = async (url: URL) => {
    if (url.pathname === "/robots.txt") return true;
    let rules = robots.get(url.origin);
    if (!rules) {
      rules = net.fetch(`${url.origin}/robots.txt`, { headers: { "user-agent": USER_AGENT } }).then((res) => (res.ok ? res.text() : ""), () => "").then(disallowed);
      robots.set(url.origin, rules);
    }
    return !(await rules).some((rule) => url.pathname.startsWith(rule));
  };
  const withAgent = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (!(await kept(url))) throw new NetError("blocked_host", `${url.origin}/robots.txt asks general clients to stay off ${url.pathname}, so the request was not sent.`);
    const headers = new Headers(input instanceof Request ? input.headers : init?.headers);
    if (!headers.has("user-agent")) headers.set("user-agent", USER_AGENT);
    return net.fetch(input, { ...init, headers });
  }) as typeof fetch;
  return { ...net, fetch: withAgent };
}

/** What a panel's start sets that a sweep's run takes from the product: its files' name, brief, caps and payees. */
export interface RunShape {
  /** The stem of the run's files in `out`. */
  file?: string;
  brief?: string;
  caps?: RunCaps;
  /** The product's own addresses beyond its docs: a 402 from their sites names terms the key may pay. */
  urls?: string[];
  /** Planted products' payees by id, in place of the ones made for the run. */
  payTo?: Record<string, Address>;
  /** Where the run's desk keeps its data, left in place when the run ends so a run cut off can be read after. */
  dataDir?: string;
  /** Whether the run's report is read against its record before it is taken; its six calls are in the worst case. */
  reading?: Reading | null;
  /** What a reading does with a wider claim after the send-back (SA_REPORT_READING_WIDER). */
  wider?: Wider;
}

/** One product's run on a fresh fork and desk: hire, wait, read the report and the metered use, take everything down. */
export async function runOne(product: Product & { planted?: Planted }, { model, port, out, ca, tls, key, paying, file = product.id, brief = briefOf(product.firstCall.what), caps = CAPS, urls = [], payTo: pinned = {}, dataDir: kept, reading = null, wider = "send_back" }: { model: string; port: number; out: string; ca: string; tls: { key: string; cert: string }; key: string; paying: Paying | null } & RunShape) {
  const LOCAL = `http://127.0.0.1:${port}`;
  const API = `http://127.0.0.1:${port + 1}`;
  const BASE_LOCAL = `http://127.0.0.1:${port + 3}`;
  const chain = defineChain({ id: 4663, name: "Robinhood Chain fork", nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 }, rpcUrls: { default: { http: [LOCAL] } } });
  const pub = createPublicClient({ chain, transport: http(LOCAL, { timeout: 120_000 }), pollingInterval: 250 });
  const test = createTestClient({ chain, mode: "anvil", transport: http(LOCAL, { timeout: 120_000 }) });
  const fund = async (to: Address, eth: string, usdg: string) => {
    if (eth !== "0") await test.setBalance({ address: to, value: (await pub.getBalance({ address: to })) + parseEther(eth) });
    if (usdg === "0") return;
    await usdgFromWhale(LOCAL, to, parseUnits(usdg, 6));
  };

  await portFree(port + 1, "desk");
  const anvil = await startFork(anvilBin().path, forkEndpoints(), port, { patience: forkPatience() });
  const dataDir = kept ?? mkdtempSync(join(tmpdir(), "shipped-agents-sweep-"));
  const logFile = join(out, `${file}.desk.log`);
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
    return run.nanos + run.searches * SEARCH_NANOS + screen.nanos + readingNanos();
  };
  // What the report's readings cost, metered by the desk apart from the run's own turns.
  const readingNanos = () => {
    const row = desk?.booted.store.db.prepare("select coalesce(sum(cost_nanos), 0) as nanos from check_usage where task_id = ?").get(taskId ?? "") as { nanos: number } | undefined;
    return row ? Number(row.nanos) : 0;
  };
  const used = (): RunUsage | undefined => {
    const row = desk?.booted.store.db.prepare("select count(*) as turns, coalesce(sum(input + cache_read + cache_write_5m + cache_write_1h), 0) as input, coalesce(sum(cache_read), 0) as cacheRead, coalesce(sum(output), 0) as output from run_usage where task_id = ?").get(taskId ?? "") as RunUsage | undefined;
    return row ? { turns: Number(row.turns), input: Number(row.input), cacheRead: Number(row.cacheRead), output: Number(row.output) } : undefined;
  };
  try {
    if (paying?.mode === "fork") {
      baseFork = await startBaseFork(port + 3);
      await forkUsdc(BASE_LOCAL, paying.wallet.address, FORK_USDC);
    }
    const baseRpc = paying?.mode === "fork" ? BASE_LOCAL : paying ? specOf(chainRegistry({}), BASE)!.rpc[0]! : null;
    const baseReads = baseRpc ? createPublicClient({ transport: http(baseRpc, { timeout: 60_000 }) }) : null;
    const fromBlock = baseReads ? await baseReads.getBlockNumber() : 0n;
    const deployer = privateKeyToAccount(generatePrivateKey());
    await fund(deployer.address, "1", "0");
    const deployed = await pub.waitForTransactionReceipt({ hash: await createWalletClient({ account: deployer, chain, transport: http(LOCAL) }).deployContract({ abi: engagementRegistryAbi, bytecode: engagementRegistryBytecode, args: [IDENTITY_REGISTRY] }) });
    if (product.planted) {
      const settler = privateKeyToAccount(generatePrivateKey());
      const payTo = { ...Object.fromEntries(PLANTED.map((p) => [p.id, privateKeyToAccount(generatePrivateKey()).address])), ...pinned };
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
    const terms = paying ? termsSeen([docsUrl, product.firstCall.url || docsUrl, ...urls]) : null;
    const operator = privateKeyToAccount(generatePrivateKey());
    const config = loadConfig({
      ...process.env,
      SA_DEV: "1",
      ...reportSettings({ reading, wider }),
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
      SA_MAX_ITERATIONS: String(caps.turns),
      SA_TASK_MAX_INPUT_TOKENS: String(caps.input),
      SA_TASK_MAX_OUTPUT_TOKENS: String(caps.output),
      SA_TASK_MAX_SECONDS: String(caps.seconds),
      // The two settings the worst case is read from, set here so a change to the desk's defaults cannot outgrow it.
      SA_COMPACT_AT: String(COMPACT_AT),
      SA_MAX_TOKENS_PER_TURN: String(caps.perTurn ?? TURN_OUTPUT),
      // The rehearsal's Base, in the desk's own settings: the desk reads nothing from the process's.
      ...(paying?.mode === "fork" ? { [`SA_RPC_URL_${BASE}`]: BASE_LOCAL } : {}),
      ...(paying ? { SA_CAPS: JSON.stringify(paying.start ? paying.start.caps() : payCaps(paying.ledger.committed(), paying.limits?.get(product.id))) } : {}),
    });
    const net = terms ? terms.watch(sweepNet(ca)) : sweepNet(ca);
    // The agent keeps its own key for everything it sends; the paying wallet only signs its payments on Base.
    const payer = paying ? { payer: { chainId: BASE, account: paying.start ? paying.start.key(terms!, fromBlock) : payingAccount(paying.wallet, { ledger: paying.ledger, terms: terms!, product: product.id, model, fromBlock, limit: paying.limits?.get(product.id), payee: paying.payees?.get(product.id) }) } } : {};
    desk = await serveDesk(config, { webDir: join(tmpdir(), "no-web-app"), logger: logger({ write: (line) => appendFileSync(logFile, `${line}\n`) }), net, ...payer });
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
    // The agent's float on the fork, which only the planted products take. The treasury stops here: a top-up during
    // the run would move the balance the agent reads under it, and it would report that as the product's doing.
    await fund(getAddress(booted.store.agents.get(pool)!.wallet), "0.05", "10");

    const clientKey = generatePrivateKey();
    const client = privateKeyToAccount(clientKey);
    await fund(client.address, "0.05", "20");
    const hiring = createClient({ desk: API, chainId: 4663, wallet: client, rpc: LOCAL, limit: "10" });
    const started = Date.now();
    const { task } = await hiring.commissionRun({ product: "run", client: client.address, docsUrl, brief }, { maxPrice: "5" });
    const done = await hiring.waitFor(task.id, { timeout: caps.seconds + 600 }).catch(() => hiring.task(task.id));
    const seconds = Math.round((Date.now() - started) / 1000);
    taskId = task.id;
    // A run's report is for its parties, so it is read with the client's read signature.
    const reportText = await hiring.readRaw(task.id).then((r) => r.raw, () => null);
    const nanos = metered();
    clearInterval(mining);
    if (reportText) writeFileSync(join(out, `${file}.report.json`), reportText);
    const report = reportText ? (JSON.parse(reportText) as Report) : null;
    if (report) writeFileSync(join(out, `${file}.md`), reportMarkdown(product.name, report));
    const checks = report ? checksMarkdown(product.name, report) : null;
    if (checks) writeFileSync(join(out, `${file}.checks.md`), checks);
    // A Base that cannot be read now leaves each payment signed, and so counted, until a later run reads it.
    if (paying && baseReads) await settle(paying.ledger, baseReads, paying.wallet.address).catch((error: Error) => say(`  the payments could not be read from Base: ${error.message.split("\n")[0]}`));
    const record = recordOf({ id: file, name: product.name, model, report, taskState: done.state, taskError: done.error, costUsd: nanos / 1e9, readingCostUsd: readingNanos() / 1e9, settings: { reading: reading?.model ?? null, wider }, seconds, usage: used(), ...(product.planted ? { planted: product.planted } : {}) });
    writeFileSync(join(out, `${file}.record.json`), `${JSON.stringify(record, null, 2)}\n`);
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
    if (!kept) rmSync(dataDir, { recursive: true, force: true });
  }
}

/** A payment's amount as the report's prose and a 402's terms write it, such as "0.05 USDC on Base". */
export function amountOf(p: { amount: string; asset?: string; chainId: number }): string {
  const registry = chainRegistry({});
  const spec = p.asset && isAddress(p.asset) ? assetOf(registry, p.chainId, p.asset) : undefined;
  const on = chainName(registry, p.chainId);
  return spec ? `${formatUnits(BigInt(p.amount), spec.decimals)} ${spec.symbol} on ${on}` : `${p.amount} units of ${p.asset ?? "an unknown token"} on ${on}`;
}

/**
 * The report as a product's team gets it: the product's name, the summary, the body, then where the agent got stuck and
 * what it paid, each only when there is something to say, so no section reads the same on every report.
 */
export const reportMarkdown = (title: string, report: Report) => {
  const d = report.deliverable;
  const stuck = d.stuck.length ? ["## Where the agent got stuck", "", ...d.stuck.map((s) => `- ${s}`), ""] : [];
  const paid = d.payments.length
    ? ["## What the agent paid for", "", "| Paid to | Amount | For | Status | Transaction |", "| --- | --- | --- | --- | --- |", ...d.payments.map((p) => `| ${p.to} | ${amountOf(p)} | ${p.purpose ?? ""} | ${p.status} | ${p.tx ?? ""} |`), ""]
    : [];
  if (!d.run) return [`# ${title}`, "", d.summary, "", d.body.trim(), "", ...stuck, ...paid].join("\n");
  // The findings form: what the product's team would be sent, and nothing else. The checks go to `checksMarkdown`.
  return [`# ${title}`, "", d.summary, "", d.body.trim(), ""].join("\n");
};

/** How the desk checked a findings report and what it left out: kept beside the report, apart from the team's text. */
export const checksMarkdown = (title: string, report: Report): string | null => {
  const d = report.deliverable;
  if (!d.run) return null;
  const { check, withheld, dropped, edit } = d.run;
  const reading = check.reading;
  const checks = ["## How the desk checked it", "", `- Sent back: ${check.sentBack ? "yes, once" : "no"}. Code rules: ${check.code}. Summary: ${check.summary === "desk" ? "written by the desk" : "the agent's"}.`, `- Reading: ${reading.outcome}${reading.coverage ? `, read ${reading.coverage === "full" ? "in full" : reading.coverage === "part" ? "in part" : "not at all"}` : ""}${reading.model ? ` by ${reading.model}` : ""}${reading.why ? ` (${reading.why})` : ""}.`, ""];
  const left = withheld.length ? ["## Left out, in full", "", ...withheld.flatMap((w) => [`### ${w.finding.title}`, "", w.finding.text, "", `Why: ${w.why}${w.passage ? ` Request ${w.passage.request} says: "${w.passage.text}"` : ""}`, ""])] : [];
  const notes = dropped?.length ? ["## The desk's notes", "", ...dropped.map((n) => `- ${n}`), ""] : [];
  // The editing pass: kept or not, why not, and each part it changed, as delivered and as edited.
  const changed = edit?.after ? [...(edit.after.summary !== edit.before.summary ? [["The summary", edit.before.summary, edit.after.summary]] : []), ...edit.before.findings.flatMap((t, i) => (edit.after!.findings[i] !== t ? [[`Finding ${i + 1}`, t, edit.after!.findings[i]!]] : []))] : [];
  const edited = edit ? ["## The editing pass", "", `- ${edit.kept ? "Kept" : `Not kept: ${edit.why}`}. Calls: ${edit.tries}. Model: ${edit.model}.`, "", ...changed.flatMap(([part, before, after]) => [`### ${part}`, "", `- As delivered: ${before}`, `- As edited: ${after}`, ""])] : [];
  return [`# ${title}: the desk's checks`, "", ...checks, ...left, ...notes, ...edited].join("\n");
};

const MODELS = ["claude-opus-5-5", "claude-fable-5-2"];

/** The model key from the command's environment, or else from the owner's keys file. It is never printed. */
export function modelKey(): string | null {
  if (process.env.SA_ANTHROPIC_API_KEY) return process.env.SA_ANTHROPIC_API_KEY;
  const file = join(homedir(), ".config", "shipped", "keys.env");
  if (!existsSync(file)) return null;
  const line = readFileSync(file, "utf8").split("\n").find((l) => l.startsWith("SHIPPED_ANTHROPIC_API_KEY="));
  return line?.slice(line.indexOf("=") + 1).trim().replace(/^["']|["']$/g, "") || null;
}

/** What a wallet holds on Base, read from Base's public endpoints. */
export async function heldOnBase(address: Address) {
  const reads = createPublicClient({ transport: http(specOf(chainRegistry({}), BASE)!.rpc[0]!, { timeout: 30_000 }) });
  const [usdcHeld, eth] = await Promise.all([reads.readContract({ address: USDC_BASE, abi: erc20Abi, functionName: "balanceOf", args: [address] }), reads.getBalance({ address })]);
  return { usdc: usdcHeld, eth, reads };
}

/** What a paid run on Base would do, as the owner reads it before anything is signed. */
export function preflightText({ wallet, usdcHeld, eth, plan, model, modelUsd, rehearsal = false }: { wallet: Address; usdcHeld: bigint; eth: bigint; plan: Plan; model: string; modelUsd: number; rehearsal?: boolean }): string {
  const lines = [
    rehearsal ? `A rehearsal on a fork of Base, paying the planted products from a wallet made for it, ${wallet}.` : `Real payments on Base, from the sweep's wallet ${wallet}.`,
    rehearsal ? `Each product's fork gives that wallet ${usdc(usdcHeld)} on Base. Nothing it signs is worth anything on Base itself.` : `The wallet holds ${usdc(usdcHeld)} and ${formatUnits(eth, 18)} ETH on Base. Sellers settle the payments, so it needs no ETH.`,
    `Caps, held at the key: at most ${usdc(PAY_CAPS.perCall)} a call, each product once at most, at most the price its 402 asked when the sweep recorded it and only to the payee the record kept, and ${usdc(PAY_CAPS.total)} in total. Left of that total: ${usdc(plan.left)}.`,
    "",
    `Would call, ${plan.short ? "cheapest first" : "in the list's order"} (${plan.call.length}):`,
    ...plan.call.map((c, i) => `  ${String(i + 1).padStart(2)}. ${c.id.padEnd(32)} ${usdc(c.asked.amount).padStart(14)}  to ${c.asked.payTo ? `${c.asked.payTo}, and to no other` : "the payee its 402 names (the record kept none)"}`),
    "",
    `Would not call (${plan.refuse.length}):`,
    ...plan.refuse.map((r) => `  - ${r.id}: ${r.why}.`),
    "",
    `Worst case: ${usdc(plan.worst)}, one paid call each at the recorded price. The wallet holds ${usdc(usdcHeld)}.`,
    ...(plan.short ? ["The wallet holds less than the worst case, so the cheapest run first, and the run stops before the first product it cannot pay."] : []),
    `Model use: about ${modelUsd.toFixed(2)} US dollars on ${model}, by the sweep's own runs of these products.`,
  ];
  return lines.join("\n");
}

/** The payments a run made, with their transactions on Base, and what is left. A rehearsal's are on forks gone with it. */
export function paidText(entries: readonly Paid[], usdcHeld: bigint | null, left: bigint): string {
  const link = (tx: string) => (usdcHeld === null ? `${tx} (on the fork)` : `https://basescan.org/tx/${tx}`);
  const lines = entries.length
    ? ["| Product | Paid to | Amount | Status | Transaction |", "| --- | --- | --- | --- | --- |", ...entries.map((e) => `| ${e.product} | ${e.payee} | ${usdc(BigInt(e.amount))} | ${e.status === "signed" ? "signed, not yet seen on Base" : e.status} | ${e.tx ? link(e.tx) : ""} |`)]
    : ["Nothing was paid in this run."];
  const paid = entries.filter((e) => e.status !== "unused").reduce((sum, e) => sum + BigInt(e.amount), 0n);
  const held = usdcHeld === null ? "" : ` the wallet holds ${usdc(usdcHeld)} on Base, and`;
  return [...lines, "", `Paid in this run: ${usdc(paid)}. Left:${held} ${usdc(left)} of the ${usdc(PAY_CAPS.total)} total.`].join("\n");
}

/**
 * Where a paid mode's money comes from and where it is written down. A rehearsal's wallet and ledger are its own and
 * thrown away with it; only a real run on Base reads the sweep's wallet and its ledger, which carries the total.
 */
export function paymentsFor(mode: "fork" | "base", out: string, dryRun = false): { wallet: PrivateKeyAccount | null; ledger: string } {
  if (mode === "fork") return { wallet: walletFor("fork"), ledger: join(out, "pay-ledger.jsonl") };
  return { wallet: dryRun ? existingKey() : walletFor("base"), ledger: ledgerFile() };
}

export async function main(args: string[] = process.argv.slice(2), { held: readHeld = heldOnBase }: { held?: typeof heldOnBase } = {}) {
  if (args.includes("--panel")) return (await import("./sweep/panel.ts")).panelMain(args, { held: readHeld });
  const { values } = parseArgs({ args, options: { model: { type: "string" }, products: { type: "string" }, out: { type: "string" }, set: { type: "string" }, reading: { type: "boolean", default: false }, wider: { type: "string", default: "send_back" }, only: { type: "string" }, limit: { type: "string" }, budget: { type: "string", default: "250" }, port: { type: "string", default: "8681" }, pay: { type: "string" }, "dry-run": { type: "boolean", default: false }, spend: { type: "string" }, again: { type: "string", multiple: true } } });
  const again = new Set(values.again ?? []);
  const mode = payModeOf(values.pay);
  if (values["dry-run"] && mode !== "base") throw new Error("--dry-run goes with --pay base: it shows what a paid run on Base would do.");
  if (mode === "fork" && (values.set ?? "planted") !== "planted") throw new Error("--pay fork rehearses on the planted products only, so no real seller ever gets a payment a rehearsal signed.");
  if (mode === "base" && (!values.products || !values.out)) throw new Error("--pay base needs --products, the product list, and --out, the sweep's folder with its records.");
  const model = values.model ?? "claude-opus-5-5";
  const sweepDir = values.out ?? join(process.cwd(), "sweep-out");
  // A paid run on Base reads the sweep's records for the prices and writes its own beside them, under paid/.
  const out = mode === "base" ? join(sweepDir, "paid") : sweepDir;
  const set = mode === "base" ? "paid" : (values.set ?? "planted");
  const reading: Reading | null = values.reading ? { model, input: READING_INPUT } : null;
  if (values.wider !== "send_back" && values.wider !== "leave_out") throw new Error("--wider is send_back or leave_out.");
  const wider = values.wider as Wider;
  const spendFile = values.spend ?? join(sweepDir, "spend.json");
  if (!(Number(values.budget) > 0)) throw new Error("--budget is the most the sweep's model use may cost, in US dollars.");
  const spend = readSpend(spendFile, Number(values.budget));

  const real: Product[] = values.products ? (JSON.parse(readFileSync(values.products, "utf8")) as { products: Product[] }).products : [];
  const { tune, score } = halves(real);
  // Without a product list there is no split to write, and the one a full sweep wrote stays as it is.
  if (real.length && mode !== "base") writeFileSync(join(out, "halves.json"), `${JSON.stringify({ seed: SEED, tune: tune.map((p) => p.id), score: score.map((p) => p.id) }, null, 2)}\n`);
  const planted = PLANTED.map((p) => ({ id: `planted-${p.id}`, name: p.name, operator: "this sweep", docsUrl: `https://${hostOf(p.id)}/docs`, firstCall: { method: "GET", url: "", what: "the latest USD price of ETH." }, planted: p }));

  // A dry run makes no key: it reads the sweep's wallet if there is one, and says so if there is none.
  const money = mode ? paymentsFor(mode, out, values["dry-run"]) : null;
  const wallet = money?.wallet ?? null;
  const paying: Paying | null = mode && money?.wallet ? { mode, wallet: money.wallet, ledger: payLedger(money.ledger) } : null;
  let chosen: (Product & { planted?: Planted })[];
  let start: { usdc: bigint } | null = null;
  const startedAt = new Date().toISOString();
  if (mode === "base" && !wallet) {
    say(`No sweep wallet exists yet (${walletFile().replace(homedir(), "~")}): the real run makes one, and it holds nothing until it is funded.`);
    return;
  }
  // One paid run at a time holds the ledger, from before it reads the totals until it ends; a dry run only reads.
  const release = paying && !values["dry-run"] ? lockLedger(paying.ledger.file) : () => {};
  try {
    // A rehearsal goes the real run's whole way, plan, caps and closing table, on the planted products and a fork.
    if (mode && wallet) {
      const rehearsal = mode === "fork";
      const held = rehearsal ? { usdc: FORK_USDC, eth: 0n } : await readHeld(wallet.address);
      start = held;
      const products: (Product & { planted?: Planted })[] = rehearsal ? planted : real;
      const priceOf = (id: string) => (rehearsal ? { amount: PLANTED_PRICE, payTo: null, from: "the planted products' price" } : lastAsked(sweepDir, MODELS, id));
      const plan = planOf(products, priceOf, { ledger: paying!.ledger.entries(), held: held.usdc });
      const costs = plan.call.map((c) => {
        const file = join(sweepDir, model, `${c.id}.record.json`);
        return existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as SweepRecord).costUsd : 0.5;
      });
      say(preflightText({ wallet: wallet.address, usdcHeld: held.usdc, eth: held.eth, plan, model, modelUsd: costs.reduce((a, b) => a + b, 0), rehearsal }));
      if (values["dry-run"]) {
        say("\nDry run: nothing was signed and nothing was sent.");
        return;
      }
      if (held.usdc === 0n) {
        say("\nThe wallet holds no USDC on Base, so nothing was run.");
        process.exitCode = 1;
        return;
      }
      paying!.limits = new Map(plan.call.map((c) => [c.id, c.asked.amount]));
      paying!.payees = new Map(plan.call.map((c) => [c.id, c.asked.payTo]));
      chosen = plan.call.map((c) => products.find((p) => p.id === c.id)!).slice(0, values.limit ? Number(values.limit) : undefined);
      say("");
    } else {
      chosen = chooseSet<Product & { planted?: Planted }>(set, { planted, tune, score, listed: real, products: values.products }).slice(0, values.limit ? Number(values.limit) : undefined) as (Product & { planted?: Planted })[];
    }
    if (!chosen.length) throw new Error(`Nothing to run in --set ${set}.`);
    onlyListed(chosen.map((p) => p.id), onlyFrom(values.only));
    const key = modelKey();
    if (!key) throw new Error("No model key: set SA_ANTHROPIC_API_KEY for the command, or keep SHIPPED_ANTHROPIC_API_KEY in ~/.config/shipped/keys.env.");
    mkdirSync(join(out, model), { recursive: true });
    const certDir = mkdtempSync(join(tmpdir(), "sweep-tls-"));
    const tls = certificates(certDir);
    const records: SweepRecord[] = [];
    try {
      for (const product of chosen) {
        const worst = worstCaseNanos(model, CAPS, 20, reading);
        if (wouldPass(spend.totalNanos, worst, Number(values.budget))) {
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
        if (mode === "base") {
          const now = (await readHeld(paying!.wallet.address)).usdc;
          const price = paying!.limits!.get(product.id)!;
          if (now < price) {
            say(`Stopped before ${product.id}: the wallet holds ${usdc(now)}, less than the ${usdc(price)} it asks.`);
            break;
          }
        }
        if (!product.planted && !((await robotsAllow(product.docsUrl)) && (await robotsAllow(product.firstCall.url)))) {
          say(`Skipped ${product.id}: its robots.txt asks general clients to stay off the docs or the call.`);
          continue;
        }
        say(`Running ${product.id} on ${model}...`);
        let result: Awaited<ReturnType<typeof runOne>>;
        try {
          result = await runOne(product, { model, port: Number(values.port), out: join(out, model), ca: tls.ca, tls: { key: tls.key, cert: tls.cert }, key, paying, reading, wider });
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
        if (paying?.mode === "base" && existsSync(ledgerFile())) copyFileSync(ledgerFile(), join(out, "pay-ledger.jsonl"));
        spend.totalNanos += result.nanos;
        spend.runs.push({ id: product.id, model, nanos: result.nanos, at: new Date().toISOString() });
        writeFileSync(spendFile, `${JSON.stringify(spend, null, 2)}\n`);
        say(`  ${result.record.outcome}${result.record.planted?.fault ? (result.record.planted.found ? ", fault found" : ", fault missed") : ""}; ${result.record.steps} steps, ${(result.record.seconds / 60).toFixed(1)} min, ${dollars(result.nanos)} USD; ${dollars(spend.totalNanos)} of ${values.budget} spent.`);
      }
    } finally {
      rmSync(certDir, { recursive: true, force: true });
    }
    const table = summaryTable(records);
    writeFileSync(join(out, model, `summary-${set}.md`), `Settings: reading ${reading ? `on, by ${reading.model}` : "off"}; wider claims after the send-back: ${wider}.\n\n${table}\n`);
    writeFileSync(join(out, model, `stuck-${set}.md`), stuckSample(records));
    say(`\n${table}`);
    if (!mode || !start) return;
    // A rehearsal's forks are gone by now; each product's run already read its payments from its own.
    const held = mode === "base" ? await readHeld(paying!.wallet.address) : null;
    if (held) await settle(paying!.ledger, held.reads, paying!.wallet.address).catch((error: Error) => say(`The payments could not be read from Base just now (${error.message.split("\n")[0]}); the ledger keeps them as signed until a later run reads them.`));
    // The ledger keeps whole seconds, so a payment signed in the run's first second still counts as this run's.
    const mine = paying!.ledger.entries().filter((e) => Date.parse(e.at) >= Date.parse(startedAt) - 1_000);
    const paid = paidText(mine, held?.usdc ?? null, PAY_CAPS.total > paying!.ledger.committed() ? PAY_CAPS.total - paying!.ledger.committed() : 0n);
    if (mode === "base") copyFileSync(ledgerFile(), join(out, "pay-ledger.jsonl"));
    writeFileSync(join(out, "paid.md"), `${paid}\n`);
    say(`\n${paid}`);
  } finally {
    release();
  }
}

// Not awaited at the top level: the panel's module imports this one, and an entry still evaluating would never resolve it.
if (import.meta.main) {
  void main().catch((error: Error) => {
    console.error(error.message);
    process.exit(1);
  });
}
