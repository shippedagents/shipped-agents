import { after, test } from "node:test";
import assert from "node:assert/strict";
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import Anthropic from "@anthropic-ai/sdk";
import type { BetaMessage, MessageCreateParamsBase } from "@anthropic-ai/sdk/resources/beta/messages/messages";
import { createPublicClient, createWalletClient, custom, decodeFunctionData, domainSeparator, encodeAbiParameters, encodeFunctionResult, getAddress, hexToBigInt, http, keccak256, numberToHex, pad, parseAbi, parseTransaction, RawContractError, stringToBytes, toEventSelector, toFunctionSelector, zeroAddress, type Address, type Hash, type Hex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { encodePaymentRequiredHeader } from "@x402/core/http";
import { gasFee, type Agent } from "../src/agents.ts";
import { chainOf, DEEDS, USDG, type Chains } from "../src/chain.ts";
import { DEV_PRICES, loadConfig } from "../src/config.ts";
import { signingPins } from "../src/pinned/settings.ts";
import { TERMS_V2 } from "../src/quote.ts";
import { signing } from "./pinned-world.ts";
import { openEnclave, type Enclave } from "../src/enclave.ts";
import { books as openBooks, type Books } from "../src/ledger.ts";
import { KEYS_RETRY, ModelKeysOut } from "../src/deskkey.ts";
import { inputBound, invoke, loopDriver, toolsFor, type Driver, type MessagesApi, type Run, type RunLimits } from "../src/model.ts";
import { guard } from "../src/net.ts";
import { bondRule, policyOf } from "../src/policy.ts";
import { openStore, type Store, type TaskRow } from "../src/store.ts";
import type { ActiveSkill, ToolSpec } from "../src/tools.ts";
import { grokCommand } from "../src/grok/command.ts";
import { grokLaunch } from "../src/grok/tool.ts";
import { vault as openVault } from "../src/secrets.ts";
import { loadSkills, type Library } from "../src/skills/load.ts";
import { transcript as openTranscript, verifyLines } from "../src/transcript.ts";
import { z } from "zod";
import { CallsError } from "@shippedcalls/sdk";
import { EDITOR } from "../src/reportedit.ts";
import { CONCEDING, conceded, createWorker, DESK_TOOLS, findingsForm, finishing, frozenFindings, FUNDING_PER_PASS, overdue, paybackOf, payoutOf, quotedInput, runPrompt, runReportPrompt, SENT, sent, STEP_ONE_NOTE, tooLarge, unmeasured, workerSettings, type SeatGate, type SkillSource } from "../src/worker.ts";
import { DELIVERY_V2 } from "../src/delivery.ts";
import { SESSION_STOPPED } from "../src/seats.ts";
import { deliveryHash, openRuns, openUsage, runBegun, type RunState } from "../src/runs.ts";
import { READING_OUTPUT, readingBound, type Reading } from "../src/reportread.ts";
import { formatTime } from "../src/client/checks.ts";
import { checkRun, type RunPart } from "../src/runreport.ts";
import { context, dataSkill, heldCard, publicDns, shownOn } from "./tool-world.ts";
import type { CardSecret } from "../src/buy.ts";
import { envelopeOf } from "../src/envelope.ts";
import { openRevisions } from "../src/revisions.ts";
import { REPORT_LIMITS } from "../src/runcheck.ts";
import { FRAMING, leastBudget, promptBytes, requestBound, START_INPUT } from "../src/prices.ts";
import { shellTool } from "../src/workroom/tool.ts";
import type { Terms } from "../src/quote.ts";
import { ClientKeyError, KEY_STOPPED, modelKeys as openModelKeys, type KeyCheck, type ModelKeys } from "../src/modelkeys.ts";
import { keyedMessages } from "../src/model.ts";

const seller: Address = "0x00000000000000000000000000000000000000b1";
const client: Address = "0x00000000000000000000000000000000000000c1";
const shopSkill: ActiveSkill = { name: "shop", builtIn: false, hosts: ["api.shop.test"], payees: [seller], spend: [{ chainId: 4663, asset: USDG, perCall: 2_000_000n, perJob: 3_000_000n }] };

const deedAbi = parseAbi([
  "struct Terms { string title; string milestone; address project; uint8 projectKind; address asset; uint64 deadline; address verifier; address backupVerifier; address appealPanel; address check; bytes checkData; address refundTo; uint16 defaultRemainderBps; uint16 refundCapBps; bool allowPartial; uint32 verifierGrace; uint32 backupGrace; uint32 appealWindow; uint32 panelWindow; uint128 appealBond; uint128 verifierFee; address[] refundExcluded; }",
  "struct Deed { address creator; uint8 status; uint8 ruling; uint16 remainderBps; uint16 feeBps; bool overturned; uint64 createdAt; uint64 ruledAt; uint64 appealedAt; uint64 settledAt; uint64 checkMetAt; uint64 windowEnd; address ruledBy; address appellant; uint256 balance; Terms terms; }",
  "function getDeed(uint256 deedId) view returns (Deed)",
]);
const authAbi = parseAbi(["function authorizationState(address authorizer, bytes32 nonce) view returns (bool)"]);

const FUNDED = toEventSelector("Funded(uint256,address,uint256,uint256)");
/** Deeds the fake chain answers `getDeed` with, by job id, in place of a paid one; and every wallet's USDG. */
const deeds = new Map<string, { status: number; ruling: number; remainderBps: number; balance: bigint; from?: bigint; opened?: bigint; terms?: { defaultRemainderBps?: number; verifierFee?: bigint } }>();
let usdgHeld = 0n;
/** Every wallet's ETH on the fake chain; gas costs one gwei. */
let ethHeld = 10n ** 18n;
/** What the chain estimates a send at: a USDG transfer on Robinhood Chain, most of it the cost of posting it to its parent chain. */
const estimated = 5_284_717n;
/** Transactions every wallet has sent that are not in a block yet. */
let pendingTxs = 0;
/** Transactions the fake chain holds unmined, by hash, and the raw transactions sent to it. */
const unmined = new Map<Hash, { from: Address; nonce: number; to: Address; input: Hex; gas: bigint; maxFeePerGas: bigint; maxPriorityFeePerGas: bigint }>();
const broadcast: Hex[] = [];
const balanceOfAbi = parseAbi(["function balanceOf(address) view returns (uint256)"]);
/** Bond transactions the fake chain shows as `Funded` logs, by job id. */
const bonds = new Map<string, { from: Address; tx: Hash }>();
/** Payments into a job the fake chain shows as `Funded` logs when asked for every payer, by job id. */
const fundings = new Map<string, { block: bigint; amount: bigint }[]>();
/** Withdrawals from Shipped's registry the fake chain shows as USDG transfers, by transaction. */
const withdrawn = new Map<Hash, { to: Address; amount: bigint; block: bigint }>();
const TRANSFER = toEventSelector("Transfer(address,address,uint256)");
const transferLog = (tx: Hash, w: { to: Address; amount: bigint; block: bigint }) => ({ address: USDG, topics: [TRANSFER, pad(DEEDS).toLowerCase(), pad(w.to).toLowerCase()], data: encodeAbiParameters([{ type: "uint256" }], [w.amount]), blockNumber: numberToHex(w.block), blockHash: `0x${"00".repeat(32)}`, transactionHash: tx, transactionIndex: "0x0", logIndex: "0x0", removed: false });
/** The fake chain's head, the newest block no reorganisation changes, and the time it stamps each block with: now, unless a test says otherwise. */
const HEAD = 0x40n;
const SAFE = HEAD - 10n;
let stampOf = (_block: bigint) => Math.floor(Date.now() / 1000);

/** A chain that knows EIP-3009 authorizations in `used` and answers `getDeed` as paid; nothing else is mined. */
function fakeChain(used: Set<string>): Chains {
  const chain = chainOf(4663, ["http://127.0.0.1:1"]);
  const shown = shownOn(4663, used);
  const transport = custom({
    async request({ method, params }: { method: string; params?: unknown }) {
      if (method === "eth_chainId") return "0x1237";
      if (method === "eth_blockNumber") return numberToHex(HEAD);
      if (method === "eth_getBlockByNumber") {
        const [tag] = params as [string];
        const n = tag === "latest" ? HEAD : tag === "safe" ? SAFE : hexToBigInt(tag as Hex);
        return { number: numberToHex(n), hash: keccak256(numberToHex(n)), timestamp: numberToHex(stampOf(n)), transactions: [] };
      }
      if (method === "eth_getLogs") {
        const [filter] = params as [{ address: Address; topics?: (Hex | null)[]; fromBlock?: Hex; toBlock?: Hex }];
        const [topic, deedId, from] = filter.topics ?? [];
        const paid = topic === FUNDED && deedId && !from ? fundings.get(BigInt(deedId).toString()) : undefined;
        if (paid) {
          const [lo, hi] = [hexToBigInt(filter.fromBlock ?? "0x0"), hexToBigInt(filter.toBlock ?? numberToHex(HEAD))];
          return paid.filter((f) => f.block >= lo && f.block <= hi).map((f, i) => ({ address: DEEDS, topics: [FUNDED, deedId, pad(client)], data: encodeAbiParameters([{ type: "uint256" }, { type: "uint256" }], [f.amount, f.amount]), blockNumber: numberToHex(f.block), blockHash: `0x${"00".repeat(32)}`, transactionHash: `0x${(i + 1).toString(16).padStart(64, "0")}`, transactionIndex: "0x0", logIndex: numberToHex(i), removed: false }));
        }
        const bond = topic === FUNDED && deedId ? bonds.get(BigInt(deedId).toString()) : undefined;
        if (bond) return [{ address: DEEDS, topics: [FUNDED, deedId, pad(bond.from)], data: encodeAbiParameters([{ type: "uint256" }, { type: "uint256" }], [1_000_000n, 11_000_000n]), blockNumber: "0x2", blockHash: `0x${"00".repeat(32)}`, transactionHash: bond.tx, transactionIndex: "0x0", logIndex: "0x0", removed: false }];
        if (topic === FUNDED) return [];
        if (topic === TRANSFER && deedId?.toLowerCase() === pad(DEEDS).toLowerCase()) {
          const [lo, hi] = [hexToBigInt(filter.fromBlock ?? "0x0"), hexToBigInt(filter.toBlock ?? numberToHex(HEAD))];
          return [...withdrawn].filter(([, w]) => pad(w.to).toLowerCase() === from?.toLowerCase() && w.block >= lo && w.block <= hi).map(([tx, w]) => transferLog(tx, w));
        }
        return shown.logs(filter);
      }
      if (method === "eth_getTransactionReceipt") {
        const [hash] = params as [Hash];
        const out = withdrawn.get(hash);
        if (out) return { transactionHash: hash, status: "0x1", logs: [transferLog(hash, out)], blockNumber: numberToHex(out.block), blockHash: `0x${"00".repeat(32)}`, transactionIndex: "0x0", type: "0x2" };
        return shown.receipt(hash);
      }
      if (method === "eth_getTransactionCount") return numberToHex((params as [Address, string])[1] === "pending" ? pendingTxs : 0);
      if (method === "eth_getTransactionByHash") {
        const tx = unmined.get((params as [Hash])[0]);
        if (!tx) return null;
        return { hash: (params as [Hash])[0], from: tx.from, to: tx.to, nonce: numberToHex(tx.nonce), input: tx.input, value: "0x0", gas: numberToHex(tx.gas), maxFeePerGas: numberToHex(tx.maxFeePerGas), maxPriorityFeePerGas: numberToHex(tx.maxPriorityFeePerGas), type: "0x2", chainId: numberToHex(4663), accessList: [], blockHash: null, blockNumber: null, transactionIndex: null, v: "0x0", r: "0x1", s: "0x1", yParity: "0x0" };
      }
      if (method === "eth_sendRawTransaction") {
        broadcast.push((params as [Hex])[0]);
        return keccak256((params as [Hex])[0]);
      }
      if (method === "eth_getBalance") return `0x${ethHeld.toString(16)}`;
      if (method === "eth_gasPrice") return "0x3b9aca00";
      if (method === "eth_estimateGas") return numberToHex(estimated);
      if (method === "eth_call") {
        const [{ to, data }] = params as [{ to: Address; data: `0x${string}` }];
        if (to.toLowerCase() === USDG.toLowerCase() && data.startsWith("0x70a08231")) return encodeFunctionResult({ abi: balanceOfAbi, functionName: "balanceOf", result: usdgHeld });
        if (to.toLowerCase() === DEEDS.toLowerCase()) {
          const id = decodeFunctionData({ abi: deedAbi, data }).args[0].toString();
          // A deed with `from` reads as it does only from that block on, and as open before it.
          const block = (params as [unknown, string | undefined])[1];
          const at = block && block.startsWith("0x") ? hexToBigInt(block as Hex) : HEAD;
          const { from = 0n, opened = 0n, terms: set_terms = {}, ...set } = deeds.get(id) ?? { status: 2, ruling: 1, remainderBps: 10_000, balance: 0n };
          // Before the block that opened it, the registry has no such deed.
          if (at < opened) throw new RawContractError({ data: toFunctionSelector("UnknownDeed()") });
          const shown = at >= from ? set : { ...set, status: 2, ruling: 0, remainderBps: 0 };
          const terms = { title: "", milestone: "", project: zeroAddress, projectKind: 0, asset: USDG, deadline: 0n, verifier: zeroAddress, backupVerifier: zeroAddress, appealPanel: zeroAddress, check: zeroAddress, checkData: "0x" as const, refundTo: client, defaultRemainderBps: 0, refundCapBps: 0, allowPartial: false, verifierGrace: 0, backupGrace: 0, appealWindow: 0, panelWindow: 0, appealBond: 0n, verifierFee: 0n, refundExcluded: [] as Address[], ...set_terms };
          return encodeFunctionResult({ abi: deedAbi, functionName: "getDeed", result: { creator: zeroAddress, ...shown, feeBps: 100, overturned: false, createdAt: 0n, ruledAt: 0n, appealedAt: 0n, settledAt: 0n, checkMetAt: 0n, windowEnd: 0n, ruledBy: client, appellant: zeroAddress, terms } });
        }
        const { args } = decodeFunctionData({ abi: authAbi, data });
        return encodeAbiParameters([{ type: "bool" }], [shown.used(args[0], args[1])]);
      }
      throw new Error(`fake chain: ${method}`);
    },
  });
  return { chain, urls: [], reads: createPublicClient({ chain, transport }) as never, writer: (account) => createWalletClient({ account, chain, transport: http("http://127.0.0.1:1") }) };
}

interface World {
  dir: string;
  store: Store;
  books: Books;
  enclave: Enclave;
  agents: Map<string, Agent>;
  jobs: Record<string, unknown>;
  used: Set<string>;
  chains: Chains;
}

const dirs: string[] = [];
after(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));

async function world(): Promise<World> {
  const dir = mkdtempSync(join(tmpdir(), "sa-worker-"));
  dirs.push(dir);
  const used = new Set<string>();
  return { dir, store: openStore(dir), books: openBooks(join(dir, "ledgers")), enclave: await openEnclave({ dataDir: dir, dev: true }), agents: new Map(), jobs: {}, used, chains: fakeChain(used) };
}

function agentIn(w: World, id: string, jobs: Record<string, unknown> = {}): Agent {
  const account = privateKeyToAccount(generatePrivateKey());
  const agent = { id: BigInt(id), row: { agent_id: id, wallet: account.address, key_name: `k${id}`, kind: "pool" as const, status: "active" as const, evidence: null, created_at: 0 }, account, shipped: { jobs } } as unknown as Agent;
  w.agents.set(id, agent);
  // The desk's own record of the agent, as the pool keeps it.
  w.store.agents.add({ agent_id: id, wallet: account.address, key_name: `k${id}`, kind: "pool", status: "active" });
  return agent;
}

function taskIn(w: World, agentId: string, { product = "run", format = "shipped-agents/terms/v1", brief = "Do the work for this brief.", state = "working", jobId = null, deadline = null, bond = null, fundBy, price = 10_000_000n, stepOne, ownKey = false }: { format?: string; product?: "run" | "job"; brief?: string; state?: TaskRow["state"]; jobId?: string | null; deadline?: number | null; bond?: bigint | null; fundBy?: number; price?: bigint; stepOne?: string; ownKey?: boolean } = {}): string {
  const id = randomUUID();
  const quoteId = randomUUID();
  const review = bond === null ? null : { reviewer: seller, reviewerFee: "0", window: 3_600, workerBond: bond.toString(), bondAfterFunding: true, silenceSplitBps: 909, ...(fundBy === undefined ? {} : { fundBy }) };
  const terms = { format, quoteId, product, provider: zeroAddress, agentId, agentWallet: w.agents.get(agentId)!.account.address, client, price: { amount: price.toString(), asset: USDG, symbol: "USDG", decimals: 6 }, payment: product === "job" ? "shipped-job" : "x402", title: "Test job", brief, docsUrl: product === "run" ? "https://docs.product.test/start" : null, skills: [], deadline, seatDays: null, review, ...(stepOne ? { stepOne } : {}), ...(ownKey ? { model: { provider: "anthropic", key: "client", name: "claude-opus-5-5" } } : {}), ownPayees: [], issuedAt: 0, validUntil: 0 };
  w.store.quotes.add({ id: quoteId, product, agent_id: agentId, client, caller: null, terms: JSON.stringify(terms), terms_hash: `0x${randomUUID().replace(/-/g, "").padEnd(64, "0")}`, message: "{}", price: price.toString(), expires_at: 0 });
  w.store.tasks.add({ id, product, quote_id: quoteId, engagement_id: "1", agent_id: agentId, client, job_id: jobId, payment_key: null, signature: null, parent: null, brief: null, state });
  return id;
}

function workerIn(w: World, driver: Driver, extra: { jobSkill?: (pins: readonly unknown[], hash: Hex) => boolean; workers?: number; seenLate?: number; skills?: SkillSource; enclave?: Enclave; hooks?: Parameters<typeof createWorker>[0]["hooks"]; net?: () => ReturnType<typeof guard>; vault?: Parameters<typeof createWorker>[0]["vault"]; cards?: Parameters<typeof createWorker>[0]["cards"]; seatGate?: Parameters<typeof createWorker>[0]["seatGate"]; gas?: Parameters<typeof createWorker>[0]["gas"]; env?: Record<string, string>; checkReports?: boolean; reportReadings?: number; clock?: () => number; reader?: MessagesApi; modelKeys?: { out: () => boolean }; clientKeys?: ModelKeys; keyed?: (key: () => string | null, model: string) => Driver; keyCheck?: KeyCheck } = {}) {
  const config = loadConfig({ ...DEV_PRICES, SA_DATA_DIR: w.dir, SA_PUBLIC_URL: "https://desk.test", ...(extra.seenLate === undefined ? {} : { SA_FUND_BY_GRACE_SECONDS: String(extra.seenLate) }), ...extra.env });
  const logs: string[] = [];
  const worker = createWorker({
    pause: null,
    config,
    chains: w.chains,
    store: w.store,
    pool: { get: (id) => w.agents.get(id.toString()) ?? null, all: () => [...w.agents.values()] },
    books: w.books,
    policy: policyOf(config.caps, [], { bond: bondRule(config) }),
    enclave: extra.enclave ?? w.enclave,
    driver,
    skills: extra.skills ?? (() => ({ prompt: "", active: [] })),
    ...(extra.jobSkill ? { jobSkill: extra.jobSkill } : {}),
    products: () => [],
    hooks: extra.hooks,
    log: (m, level = "info") => logs.push(`${level} ${m}`),
    settings: { ...workerSettings(extra.env ?? {}), workers: extra.workers ?? 4 },
    net: extra.net,
    vault: extra.vault,
    cards: extra.cards,
    seatGate: extra.seatGate ?? (() => ({ left: () => 0n, stop: () => null, release: () => {} })),
    gas: extra.gas,
    ...(extra.checkReports === undefined ? {} : { checkReports: extra.checkReports }),
    ...(extra.reportReadings === undefined ? {} : { reportReadings: extra.reportReadings }),
    ...(extra.clock ? { clock: extra.clock } : {}),
    ...(extra.reader ? { reader: extra.reader } : {}),
    ...(extra.modelKeys ? { modelKeys: extra.modelKeys } : {}),
    ...(extra.clientKeys ? { clientKeys: extra.clientKeys, keyed: extra.keyed, keyCheck: extra.keyCheck ?? null } : {}),
  });
  return { worker, logs };
}

const deliverIn = async (run: Run, summary = "The result, delivered.") => {
  const spec = run.tools.find((t) => t.name === "deliver")!;
  await spec.run({ summary, body: "# Result", stuck: [] } as never, { id: `toolu_${randomUUID()}` });
};

const briefOf = (run: Run) => /Brief:\n(.*)$/s.exec(run.prompt)![1]!;

/** A driver whose runs wait until the test lets each one go, recording what ran when. */
function gated() {
  const gates = new Map<string, () => void>();
  const started: string[] = [];
  let active = 0;
  let most = 0;
  const activeAgents = new Set<string>();
  let clash = false;
  const driver: Driver = {
    async run(run) {
      const brief = briefOf(run);
      const agent = brief.split(" ")[0]!;
      if (activeAgents.has(agent)) clash = true;
      activeAgents.add(agent);
      started.push(brief);
      active++;
      most = Math.max(most, active);
      await new Promise<void>((resolve) => {
        gates.set(brief, resolve);
        run.signal?.addEventListener("abort", () => resolve());
      });
      active--;
      activeAgents.delete(agent);
      if (run.signal?.aborted) return { text: "", stop: "aborted", refusal: null };
      await deliverIn(run);
      return { text: "", stop: "delivered", refusal: null };
    },
  };
  const release = (brief: string) => gates.get(brief)?.();
  return { driver, started, release, most: () => most, clash: () => clash };
}

const until = async (check: () => boolean, ms = 3_000) => {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error("timed out waiting");
    await new Promise((r) => setTimeout(r, 10));
  }
};

test("runs of different agents go side by side under the limit, one per agent, oldest first", async () => {
  const w = await world();
  for (const id of ["1", "2", "3"]) agentIn(w, id);
  const order = ["1 first", "2 first", "1 second", "3 first", "1 third"];
  const ids = order.map((brief) => taskIn(w, brief.split(" ")[0]!, { brief: `${brief} piece of work for the brief` }));
  const gate = gated();
  const { worker } = workerIn(w, gate.driver, { workers: 2 });
  const passOne = worker.tick();
  await until(() => gate.started.length === 2);
  const passTwo = worker.tick();
  await new Promise((r) => setTimeout(r, 50));
  assert.deepEqual(gate.started.map((s) => s.split(" piece")[0]), ["1 first", "2 first"], "a second pass starts nothing already running and stays under the limit");
  gate.release(gate.started[0]!);
  await until(() => w.store.tasks.get(ids[0]!)!.state === "delivered");
  const passThree = worker.tick();
  await until(() => gate.started.length === 3);
  assert.equal(gate.started[2]!.split(" piece")[0], "1 second");
  const passes = [passOne, passTwo, passThree];
  const end = Date.now() + 5_000;
  while (!ids.every((id) => w.store.tasks.get(id)!.state === "delivered") && Date.now() < end) {
    for (const brief of gate.started) gate.release(brief);
    passes.push(worker.tick());
    await new Promise((r) => setTimeout(r, 20));
  }
  for (const brief of gate.started) gate.release(brief);
  await Promise.all([...passes, worker.idle()]);
  assert.deepEqual(gate.started.map((s) => s.split(" piece")[0]), order);
  assert.equal(gate.most(), 2);
  assert.equal(gate.clash(), false);
  assert.ok(ids.every((id) => w.store.tasks.get(id)!.state === "delivered"));
});

test("a pass runs a delivered run's hooks once and then never reads its saved conversation again", async () => {
  const w = await world();
  const ids = ["1", "2", "3"].map((id) => (agentIn(w, id), taskIn(w, id, { brief: `${id} piece of work for the brief` })));
  const hooked: string[] = [];
  const driver: Driver = {
    async run(run) {
      await deliverIn(run);
      return { text: "", stop: "delivered", refusal: null };
    },
  };
  const { worker } = workerIn(w, driver, { hooks: { delivered: async (task) => void hooked.push(task.id) } });
  await worker.tick();
  await until(() => ids.every((id) => w.store.tasks.get(id)!.state === "delivered"));
  await worker.tick();
  await worker.idle();
  assert.deepEqual(hooked.sort(), [...ids].sort(), "each delivery's hooks ran once");
  const read: string[] = [];
  const prepare = w.store.db.prepare.bind(w.store.db);
  w.store.db.prepare = (sql: string) => (read.push(sql), prepare(sql));
  await worker.tick();
  await worker.idle();
  w.store.db.prepare = prepare;
  assert.equal(hooked.length, 3, "and never again");
  assert.deepEqual(read.filter((sql) => /\bfrom runs where task_id\b/.test(sql)), [], "a pass reads no delivered run's row, which keeps its whole conversation");
});

test("a slow model run blocks neither funding watches nor settlement, even for the same agent", async () => {
  const w = await world();
  const paidJobs = { get: async () => ({ state: "paid" }), owed: async () => "0", evidence: async () => ({ tx: { hash: `0x${"11".repeat(32)}` } }) };
  agentIn(w, "1", paidJobs);
  agentIn(w, "2", { get: async () => ({ state: "in_progress", escrow: "10000000" }) });
  const slow = taskIn(w, "1", { brief: "1 slow piece of work for the brief" });
  const delivered = taskIn(w, "1", { product: "job", state: "working", jobId: "77", deadline: Math.floor(Date.now() / 1000) + 86_400 });
  w.store.tasks.move(delivered, "working", "delivered", { report: "{}" });
  const waiting = taskIn(w, "2", { product: "job", state: "awaiting_funds", jobId: "78", brief: "2 funded piece of work for the brief", deadline: Math.floor(Date.now() / 1000) + 86_400 });
  const gate = gated();
  const { worker } = workerIn(w, gate.driver);
  worker.start({ every: 20 });
  await until(() => gate.started.some((s) => s.startsWith("1 slow")));
  await until(() => w.store.tasks.get(delivered)!.state === "paid");
  await until(() => gate.started.some((s) => s.startsWith("2 funded")));
  gate.release(gate.started.find((s) => s.startsWith("2 funded"))!);
  await until(() => w.store.tasks.get(waiting)!.state === "delivered");
  assert.equal(w.store.tasks.get(slow)!.state, "working", "the slow run is still going");
  await worker.stop();
  assert.equal(w.store.tasks.get(slow)!.state, "working", "stopping leaves the run to resume");
});

test("a job whose step one shows the outline is told to give headings that name a section, never what it found", async () => {
  const w = await world();
  const prompts = new Map<string, string>();
  agentIn(w, "1", { get: async () => ({ state: "in_progress", escrow: "10000000" }) });
  agentIn(w, "2", { get: async () => ({ state: "in_progress", escrow: "10000000" }) });
  const deadline = Math.floor(Date.now() / 1000) + 86_400;
  taskIn(w, "1", { product: "job", state: "awaiting_funds", jobId: "91", brief: "1 job quoted under v2", deadline, stepOne: DELIVERY_V2 });
  taskIn(w, "2", { product: "job", state: "awaiting_funds", jobId: "92", brief: "2 job quoted before v2", deadline });
  const { worker } = workerIn(w, {
    async run(run) {
      prompts.set(briefOf(run), run.prompt);
      await deliverIn(run);
      return { text: "", stop: "delivered", refusal: null };
    },
  });
  worker.start({ every: 20 });
  await until(() => prompts.size === 2);
  await worker.stop();
  assert.match(STEP_ONE_NOTE, /headings at the first heading level used, the first 12 of them, .* Other heading levels are counted into their section and not shown\. It also reads your stuck list: the first 10 points, each cut to 25 words, with addresses left out\. So give each top-level section a heading that names what the section holds, such as "Vendors compared" or "Method", never what it found, in at most 8 words; a longer heading is cut\. A stuck point states what blocked you, never what you found\./);
  assert.ok(prompts.get("1 job quoted under v2")!.includes(STEP_ONE_NOTE), "told before the brief");
  assert.ok(!prompts.get("2 job quoted before v2")!.includes(STEP_ONE_NOTE), "a job quoted before v2 is told what it was told then");
});

test("a job's report is released when the chain shows the work accepted 20 blocks deep, and after a restart too", async () => {
  const w = await world();
  let state = "in_review";
  agentIn(w, "1", { get: async () => ({ state }), owed: async () => "0", evidence: async () => ({ tx: { hash: `0x${"11".repeat(32)}` } }) });
  const id = taskIn(w, "1", { product: "job", state: "working", jobId: "77", deadline: Math.floor(Date.now() / 1000) + 86_400 });
  w.store.tasks.move(id, "working", "delivered", { report: "{}" });
  const before = workerIn(w, gated().driver).worker;
  await before.tick();
  assert.equal(w.store.tasks.get(id)!.released_at, null, "held while the job waits for a ruling");
  await before.stop();
  // The reviewer accepts on chain while the desk is down; the next desk to start reads the same chain.
  state = "paid";
  deeds.set("77", { status: 4, ruling: 1, remainderBps: 10_000, balance: 11_000_000n, from: HEAD - 5n });
  const after = workerIn(w, gated().driver).worker;
  await after.tick();
  assert.equal(w.store.tasks.get(id)!.state, "paid", "the money moves on the acceptance at the head");
  assert.equal(w.store.tasks.get(id)!.released_at, null, "the report waits while a reorg could still take the acceptance back");
  for (const [ruling, remainderBps] of [[2, 0], [3, 5_000]] as const) {
    deeds.set("77", { status: 4, ruling, remainderBps, balance: 11_000_000n, from: HEAD - 20n });
    await after.tick();
    assert.equal(w.store.tasks.get(id)!.released_at, null, "a shallow acceptance replaced by a refund or partial ruling stays unconfirmed");
  }
  deeds.set("77", { status: 4, ruling: 1, remainderBps: 10_000, balance: 11_000_000n, from: HEAD - 20n });
  await after.tick();
  assert.notEqual(w.store.tasks.get(id)!.released_at, null, "released in the first pass that reads the acceptance 20 blocks deep");
  assert.ok(Math.abs(w.store.tasks.get(id)!.released_at! - Math.floor(Date.now() / 1000)) < 60);
  await after.stop();
  deeds.delete("77");
});

test("the worker keeps the report sealed when the job ends rejected or in silence", async () => {
  const w = await world();
  const now = Math.floor(Date.now() / 1000);
  // Rejected: the whole job goes back to the client.
  deeds.set("81", { status: 4, ruling: 2, remainderBps: 0, balance: 11_000_000n });
  const agent = agentIn(w, "1", { get: async (jobId: string) => ({ state: jobId === "81" ? "refunded" : "partly_paid", escrow: "11000000", deadline: now - 90_000 }), owed: async () => "0", evidence: async () => ({ tx: { hash: `0x${"11".repeat(32)}` } }) });
  const rejected = taskIn(w, "1", { product: "job", state: "working", jobId: "81", deadline: now + 86_400 });
  w.store.tasks.move(rejected, "working", "delivered", { report: "{}" });
  // Silence: the job settled at its default split, holding the price and the bond.
  deeds.set("82", { status: 4, ruling: 6, remainderBps: 909, balance: 11_000_000n });
  const silent = taskIn(w, "1", { product: "job", state: "working", jobId: "82", deadline: now - 90_000, bond: 1_000_000n });
  w.store.tasks.move(silent, "working", "delivered", { report: "{}" });
  bondIn(w, agent, silent);
  const { worker } = workerIn(w, stub([]).driver);
  await worker.tick();
  await worker.tick();
  for (const [id, outcome] of [[rejected, "rejected"], [silent, "silence"]] as const) {
    const task = w.store.tasks.get(id)!;
    assert.deepEqual([task.state, task.outcome, task.released_at], ["refunded", outcome, null], outcome);
  }
  await worker.stop();
  deeds.delete("81");
  deeds.delete("82");
});

test("evidence that keeps failing holds back neither the release nor the settlement once the reviewer accepts", async () => {
  const w = await world();
  let state = "in_review";
  const tried: string[] = [];
  agentIn(w, "1", { get: async () => ({ state }), owed: async () => "0", evidence: async (jobId: string) => (tried.push(state), Promise.reject(new Error(`rpc down for job ${jobId}`))) });
  const id = taskIn(w, "1", { product: "job", state: "working", jobId: "83", deadline: Math.floor(Date.now() / 1000) + 86_400 });
  w.store.tasks.move(id, "working", "delivered", { report: "{}" });
  const before = workerIn(w, gated().driver).worker;
  await before.tick();
  assert.deepEqual(tried, ["in_review"], "tried while the job is open");
  await before.stop();
  // The reviewer accepts with no evidence on the job; the registry refuses evidence on a settled job, so none is sent.
  state = "paid";
  deeds.set("83", { status: 4, ruling: 1, remainderBps: 10_000, balance: 11_000_000n });
  const after = workerIn(w, gated().driver).worker;
  await after.tick();
  const task = w.store.tasks.get(id)!;
  assert.equal(task.state, "paid");
  assert.notEqual(task.released_at, null, "released all the same");
  assert.deepEqual(tried, ["in_review"], "no evidence is sent to a settled job");
  await after.stop();
  deeds.delete("83");
});

/** A Messages API stand-in answering each request with the next reply. */
function stub(replies: (Record<string, unknown> | (() => never))[]) {
  const requests: MessageCreateParamsBase[] = [];
  const api: MessagesApi = {
    stream(params) {
      requests.push(structuredClone(params));
      const next = replies.shift();
      return {
        finalMessage: async () => {
          if (!next) throw new Error("stub: no reply left");
          if (typeof next === "function") return next();
          return { id: "m", type: "message", role: "assistant", model: "claude-opus-5-5", stop_reason: "tool_use", stop_sequence: null, stop_details: null, container: null, context_management: null, diagnostics: null, usage: { input_tokens: 1_000, output_tokens: 200, cache_creation_input_tokens: 0, cache_read_input_tokens: 4_000, cache_creation: null, server_tool_use: null, iterations: null }, ...next } as unknown as BetaMessage;
        },
      };
    },
  };
  return { requests, driver: loopDriver(api, { model: "claude-opus-5-5", effort: "high", maxTokens: 64_000, compactAt: 150_000 }) };
}
const use = (id: string, name: string, input: unknown) => ({ content: [{ type: "tool_use", id, name, input }] });
const deliverReply = use("toolu_deliver", "deliver", { summary: "The result, delivered.", body: "# Result", stuck: [] });

test("a task failed while its run is under way pays nothing more, and the run ends before its next turn", async () => {
  const w = await world();
  agentIn(w, "1");
  const id = taskIn(w, "1");
  const replies = [use("toolu_note", "notes_write", { name: "plan", text: "step one" }), use("toolu_pay", "pay_transfer", { to: seller, amount: "1", asset: "USDG", purpose: "The dataset the brief needs" }), deliverReply];
  let turns = 0;
  const api: MessagesApi = {
    stream() {
      const turn = turns++;
      // An operator fails the task while the model works out its second turn.
      if (turn === 1) w.store.tasks.move(id, "working", "failed", { error: "Stopped by an operator." });
      return { finalMessage: async () => ({ id: "m", type: "message", role: "assistant", model: "claude-opus-5-5", stop_reason: "tool_use", stop_sequence: null, stop_details: null, container: null, context_management: null, diagnostics: null, usage: { input_tokens: 1, output_tokens: 1, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, cache_creation: null, server_tool_use: null, iterations: null }, ...replies[turn] }) as unknown as BetaMessage };
    },
  };
  const driver = loopDriver(api, { model: "claude-opus-5-5", effort: "high", maxTokens: 64_000, compactAt: 150_000 });
  const failed: string[] = [];
  await workerIn(w, driver, { hooks: { failed: async (t) => void failed.push(t.id) } }).worker.tick();
  assert.equal(turns, 2, "no turn after the task was failed");
  assert.deepEqual(w.books("1").entries(), [], "the payment was never authorized");
  const result = readFileSync(join(w.dir, "transcripts", `${id}.jsonl`), "utf8").trim().split("\n").map((l) => JSON.parse(l) as { type: string; name?: string; ok?: boolean; output?: { error?: string } }).find((l) => l.type === "tool_result" && l.name === "pay_transfer");
  assert.equal(result?.output?.error, "stopped");
  const task = w.store.tasks.get(id)!;
  assert.equal(task.state, "failed");
  assert.equal(task.error, "Stopped by an operator.");
  assert.deepEqual(failed, [], "the worker leaves the failure to whoever failed it");
});

test("a job still unfunded when its run could no longer start is closed with nothing locked and counted against the client", async () => {
  const w = await world();
  const now = Math.floor(Date.now() / 1000);
  const conceded: string[] = [];
  const jobsOf = (job: { state: string; escrow: string; deadline: number }) => ({ get: async () => job, concede: async (id: string, reason: string) => void conceded.push(`${id}: ${reason}`) });
  agentIn(w, "1", jobsOf({ state: "awaiting_funds", escrow: "0", deadline: now + 600 }));
  agentIn(w, "2", jobsOf({ state: "awaiting_funds", escrow: "0", deadline: now + 86_400 }));
  agentIn(w, "3", jobsOf({ state: "in_review", escrow: "10000000", deadline: now - 60 }));
  agentIn(w, "4", jobsOf({ state: "partly_paid", escrow: "0", deadline: now - 90_000 }));
  const unfunded = taskIn(w, "1", { product: "job", state: "awaiting_funds", jobId: "11", deadline: now + 600, bond: 1_000_000n });
  const waiting = taskIn(w, "2", { product: "job", state: "awaiting_funds", jobId: "12", deadline: now + 86_400, bond: 1_000_000n });
  const late = taskIn(w, "3", { product: "job", state: "awaiting_funds", jobId: "13", deadline: now - 60 });
  const lapsed = taskIn(w, "4", { product: "job", state: "awaiting_funds", jobId: "14", deadline: now - 90_000, bond: 1_000_000n });
  await workerIn(w, { run: async () => assert.fail("no run starts") }).worker.tick();
  assert.deepEqual(conceded.sort(), ["11: Not funded in time for the work.", "13: Funded too late for the work."]);
  assert.deepEqual([w.store.tasks.get(unfunded)!.state, w.store.tasks.get(unfunded)!.outcome], ["refunded", "unfunded"]);
  assert.equal(w.store.tasks.get(unfunded)!.error, "The client did not fund the job in time for the agent to take it, so the agent closed it. Nothing was locked in it.");
  assert.deepEqual([w.store.tasks.get(late)!.state, w.store.tasks.get(late)!.outcome], ["refunded", "conceded"], "money that came too late is not counted as unfunded");
  assert.equal(w.store.tasks.get(waiting)!.state, "awaiting_funds", "a job with time left keeps waiting");
  assert.deepEqual([w.store.tasks.get(lapsed)!.state, w.store.tasks.get(lapsed)!.outcome], ["refunded", "unfunded"], "a job settled at its default split while it waited is recorded, not skipped");
  assert.equal(w.books(w.agents.get("1")!.id).payments().length, 0, "no bond was ever locked");
});

/** A run that ends without a delivery, so its task fails. */
const ending: Driver = { run: async () => ({ text: "", stop: "end_turn", refusal: null }) };
/** A job on Shipped holding a 10 USDG price and a 1 USDG bond, as the SDK reads it at the latest block. */
const holding = (now: number, over: Record<string, unknown> = {}) => ({ state: "in_progress", escrow: "11000000", amount: "10000000", workerBond: "1000000", reviewerFee: "250000", deadline: now + 86_400, refundableAt: now + 86_400 + 3_600, url: null, ...over });
/** A deed settled by its agent's concede, read as settled from block `from` on and open before it. */
const concededAt = (from: bigint, balance = 11_000_000n) => ({ status: 4, ruling: 5, remainderBps: 0, balance, from });
/** Lets the next pass try a failed job's concede again now, as the wait it was given had run out. */
const due_ = (w: World, id: string) => w.store.tasks.update(id, { next_at: 0 });

test("a failed job's concede is tried again until it lands, a restart included, and the amount is told only once its block is final", async () => {
  const w = await world();
  const now = Math.floor(Date.now() / 1000);
  const tries: string[] = [];
  let lands = false;
  agentIn(w, "1", {
    get: async () => holding(now),
    concede: async (id: string, reason: string) => {
      tries.push(`${id}: ${reason}`);
      if (!lands) throw new CallsError("No RPC endpoint answered.", "rpc_unavailable");
      // Mined at the head: a reorganisation could still take it back until the safe block passes it.
      deeds.set(id, concededAt(HEAD));
      return { id, tx: { hash: `0x${"c0".repeat(32)}` } };
    },
  });
  const id = taskIn(w, "1", { product: "job", jobId: "41", deadline: now + 86_400, bond: 1_000_000n });
  const first = workerIn(w, ending);
  await first.worker.tick();
  let task = w.store.tasks.get(id)!;
  assert.deepEqual([task.state, task.error, task.outcome, task.notice, task.attempts], ["failed", "The model stopped without delivering.", null, CONCEDING, 1], "told the desk is giving the job up, not that the money is back");
  assert.ok(task.next_at > now, "tried again later, not on the next pass");
  assert.ok(first.logs.some((l) => l.includes(`task ${id}: job 41 not given up yet (try 1): No RPC endpoint answered.`)));
  await first.worker.tick();
  assert.equal(tries.length, 1, "not before its time");

  // The desk restarts; the new worker tries again and the concede is mined, in a block not final yet.
  due_(w, id);
  lands = true;
  const second = workerIn(w, ending);
  await second.worker.tick();
  task = w.store.tasks.get(id)!;
  assert.deepEqual([task.outcome, task.notice], [null, SENT], "sent, and said to show as final shortly");
  due_(w, id);
  await second.worker.tick();
  assert.deepEqual([tries.length, w.store.tasks.get(id)!.outcome], [2, null], "the latest block shows it given up: waited for, never sent again");

  // The safe block reaches it: the outcome and the amount, from the job as it settled.
  deeds.set("41", concededAt(SAFE - 1n));
  due_(w, id);
  await second.worker.tick();
  task = w.store.tasks.get(id)!;
  assert.deepEqual([task.outcome, task.notice], ["conceded", "The job was given up on Shipped's job registry, which credited 11 USDG to your wallet there, your 10 USDG payment and the agent's 1 USDG bond; withdraw it from there."]);
  await second.worker.tick();
  assert.equal(tries.length, 2, "never conceded twice");
  deeds.delete("41");
});

test("a concede a reorganisation took back is sent again, and the job stays on the list until the safe block shows it settled", async () => {
  const w = await world();
  const now = Math.floor(Date.now() / 1000);
  let sent = 0;
  agentIn(w, "1", { get: async () => holding(now), concede: async (id: string) => (sent++, { id, tx: { hash: `0x${"c1".repeat(32)}` } }) });
  const id = taskIn(w, "1", { product: "job", jobId: "47", deadline: now + 86_400, bond: 1_000_000n });
  // Opened at the head, so the safe block does not hold it yet.
  deeds.set("47", { status: 2, ruling: 0, remainderBps: 0, balance: 11_000_000n, opened: HEAD });
  const { worker } = workerIn(w, ending);
  await worker.tick();
  assert.deepEqual([sent, w.store.tasks.get(id)!.outcome, w.store.tasks.get(id)!.notice], [1, null, SENT], "a job younger than the safe block is given up all the same");
  // Its block was reorganised away: neither the latest nor the safe block shows the job settled, and nothing is pending.
  due_(w, id);
  await worker.tick();
  assert.deepEqual([sent, w.store.tasks.get(id)!.outcome], [2, null], "sent again, still not said to be credited");
  deeds.set("47", concededAt(0n));
  due_(w, id);
  await worker.tick();
  assert.equal(w.store.tasks.get(id)!.outcome, "conceded");
  deeds.delete("47");
});

test("the amount a concede credited is read from the job as it settled, so a payment landing just before it is counted", async () => {
  const w = await world();
  const now = Math.floor(Date.now() / 1000);
  // Read before the concede, the job held nothing; the client's 10 USDG landed in the same block as the concede.
  agentIn(w, "1", { get: async () => holding(now, { state: "awaiting_funds", escrow: "0" }), concede: async (id: string) => (deeds.set(id, concededAt(0n, 10_000_000n)), { id, tx: { hash: `0x${"c2".repeat(32)}` } }) });
  const id = taskIn(w, "1", { product: "job", jobId: "48", deadline: now + 86_400, bond: 1_000_000n });
  const { worker } = workerIn(w, ending);
  await worker.tick();
  due_(w, id);
  await worker.tick();
  assert.equal(w.store.tasks.get(id)!.notice, "The job was given up on Shipped's job registry, which credited 10 USDG to your wallet there, your whole payment; withdraw it from there.");
  deeds.delete("48");
});

test("while a transaction from the agent is pending no other concede is sent, and the wait counts toward the operator's alert", async () => {
  const w = await world();
  const now = Math.floor(Date.now() / 1000);
  let sent = 0;
  agentIn(w, "1", { get: async () => holding(now), concede: async (id: string) => (sent++, { id, tx: { hash: `0x${"c3".repeat(32)}` } }) });
  const id = taskIn(w, "1", { product: "job", jobId: "49", deadline: now + 86_400, bond: 1_000_000n });
  pendingTxs = 1;
  try {
    const { worker, logs } = workerIn(w, ending);
    await worker.tick();
    for (let i = 0; i < 2; i++) {
      due_(w, id);
      await worker.tick();
    }
    assert.equal(sent, 0, "one in flight at a time");
    assert.ok(logs.some((l) => l.includes(`task ${id}: job 49 not given up yet (try 3): a transaction from the agent at nonce 0, not one this desk signed, is still pending, so no other is sent`)));
    assert.equal(worker.jobAlerts().find((a) => a.kind === "concede_failing")?.key, `concede:${id}`);
    pendingTxs = 0;
    due_(w, id);
    await worker.tick();
    assert.deepEqual([sent, w.store.tasks.get(id)!.notice], [1, SENT]);
  } finally {
    pendingTxs = 0;
  }
});

test("a concede still not through at the job's deadline tells the client, in plain words and from the registry's own figures, how else the money comes back and where", async () => {
  const w = await world();
  const now = Math.floor(Date.now() / 1000);
  // The registry's terms for this job: a 909 bps default split and a 0.25 USDG reviewer's fee.
  deeds.set("42", { status: 2, ruling: 0, remainderBps: 0, balance: 11_000_000n, terms: { defaultRemainderBps: 909, verifierFee: 250_000n } });
  agentIn(w, "1", {
    get: async () => holding(now, { state: "in_review", deadline: now - 60, refundableAt: now + 3 * 86_400, url: "https://app.shipped.bond/bonds/42" }),
    concede: async () => {
      throw new CallsError("The transaction was not mined.", "receipt_unknown");
    },
  });
  // The desk's own terms name no split, so a notice read from them would say the whole job comes back at the default.
  const id = taskIn(w, "1", { product: "job", jobId: "42", deadline: now - 60 });
  const { worker } = workerIn(w, ending);
  await worker.tick();
  const told = w.store.tasks.get(id)!.notice!;
  assert.equal(told, overdue({ held: 11_000_000n, deadline: now - 60, refundableAt: now + 3 * 86_400, reviewerFee: 250_000n, defaultBps: 909, page: "https://app.shipped.bond/bonds/42" }));
  assert.equal(told, `The agent could not finish the job, and giving it up on Shipped's job registry had not gone through by the job's deadline, ${formatTime(now - 60)}. The desk keeps trying; when it goes through, the registry returns 11 USDG to you, everything the job holds. Until ${formatTime(now + 3 * 86_400)}, the job's reviewer can also reject it, which returns 10.75 USDG to you; after that, anyone can settle it at its default split, which returns 10.0001 USDG to you. Both are buttons on the job's page on Shipped, https://app.shipped.bond/bonds/42: Reject the work, for the reviewer's wallet, and Settle the job, for any wallet.`);
  assert.doesNotMatch(told, /settleDefault/);
  deeds.delete("42");
});

test("a job whose agent delivered keeps trying to send its report until the deadline, with the operator told from the first miss; then it is given up", async () => {
  const w = await world();
  const now = Math.floor(Date.now() / 1000);
  const conceded_: string[] = [];
  agentIn(w, "1", { get: async () => holding(now), concede: async (jobId: string) => (conceded_.push(jobId), { id: jobId, tx: { hash: `0x${"c4".repeat(32)}` } }) });
  const id = taskIn(w, "1", { product: "job", jobId: "43", deadline: now + 86_400, bond: 1_000_000n });
  // The agent delivered, and building the report fails: its transcript has a damaged line before its last.
  openRuns(w.store.db, w.enclave.sealer, { publicUrl: "https://desk.test" }).deliver(id, { summary: "Done.", body: "# Result", stuck: [] } as never);
  mkdirSync(join(w.dir, "transcripts"), { recursive: true });
  writeFileSync(join(w.dir, "transcripts", `${id}.jsonl`), '{"type":"brief"\n{"type":"model","text":"x"}\n');
  for (let i = 0; i < 4; i++) await workerIn(w, ending).worker.tick();
  let task = w.store.tasks.get(id)!;
  assert.deepEqual([task.state, task.notice], ["working", finishing(now + 86_400)], "still the desk's to finish, and the client told so");
  assert.deepEqual(conceded_, [], "nothing given up while the report can still go out");
  const { worker } = workerIn(w, ending);
  assert.equal(worker.jobAlerts().find((a) => a.kind === "delivery_stuck")?.key, `delivery:${id}`, "the operator is told from the first miss");

  // The deadline passes with the report still not out: the job is given up, and the client told so.
  const quote = w.store.quotes.get(task.quote_id)!;
  w.store.db.prepare("update quotes set terms = ? where id = ?").run(JSON.stringify({ ...JSON.parse(quote.terms), deadline: now - 1 }), quote.id);
  await workerIn(w, ending).worker.tick();
  task = w.store.tasks.get(id)!;
  assert.deepEqual([task.state, task.notice], ["failed", sent(true)]);
  assert.doesNotMatch(task.notice!, /could not finish/, "the agent finished; the report is what did not go out");
  assert.match(task.error!, /^The agent finished the work, but its report and evidence could not be sent before the job's deadline: /);
  assert.deepEqual(conceded_, ["43"]);
});

test("a delivered job whose report goes out on a later try is delivered with the notice and the alert gone", async () => {
  const w = await world();
  const now = Math.floor(Date.now() / 1000);
  agentIn(w, "1", { get: async () => holding(now) });
  const id = taskIn(w, "1", { product: "job", jobId: "44", deadline: now + 86_400, bond: 1_000_000n });
  openRuns(w.store.db, w.enclave.sealer, { publicUrl: "https://desk.test" }).deliver(id, { summary: "Done.", body: "# Result", stuck: [] } as never);
  // The enclave does not answer the first time the report is attested.
  let down = true;
  const enclave = { ...w.enclave, attest: async (data: Hex) => (down ? ((down = false), Promise.reject(new Error("The enclave did not answer."))) : w.enclave.attest(data)) };
  const { worker } = workerIn(w, ending, { enclave: enclave as Enclave });
  await worker.tick();
  assert.deepEqual([w.store.tasks.get(id)!.state, w.store.tasks.get(id)!.notice], ["working", finishing(now + 86_400)]);
  assert.equal(worker.jobAlerts().find((a) => a.kind === "delivery_stuck")?.key, `delivery:${id}`);
  // The next try, on a worker whose wait has run out, as after a restart.
  const next = workerIn(w, ending, { enclave: enclave as Enclave }).worker;
  await next.tick();
  const task = w.store.tasks.get(id)!;
  assert.notEqual(task.state, "working");
  assert.equal(task.notice, null, "the client is not told the report is still to come");
  assert.equal(next.jobAlerts().find((a) => a.kind === "delivery_stuck"), undefined);
});

test("a delivery whose evidence is still pending at the job's deadline stays delivered when it mines: the job is never given up", async () => {
  const w = await world();
  const now = Math.floor(Date.now() / 1000);
  const conceded_: string[] = [];
  let mined = false;
  const evidence: string[] = [];
  agentIn(w, "1", {
    get: async () => holding(now, { state: "in_review" }),
    concede: async (jobId: string) => void conceded_.push(jobId),
    // Sent before the deadline, and no receipt until after it.
    evidence: async (jobId: string) => {
      evidence.push(jobId);
      if (!mined) throw new CallsError("The transaction was sent and no receipt came in time.", "receipt_unknown");
      return { id: jobId, tx: { hash: `0x${"e1".repeat(32)}` } };
    },
  });
  const id = taskIn(w, "1", { product: "job", jobId: "52", deadline: now + 86_400, bond: 1_000_000n });
  openRuns(w.store.db, w.enclave.sealer, { publicUrl: "https://desk.test" }).deliver(id, { summary: "Done.", body: "# Result", stuck: [] } as never);
  pendingTxs = 1;
  try {
    await workerIn(w, ending).worker.tick();
    assert.equal(w.store.tasks.get(id)!.state, "delivered");
    // The deadline passes with the evidence still pending, on as many passes as a run is tried.
    const quote = w.store.quotes.get(w.store.tasks.get(id)!.quote_id)!;
    w.store.db.prepare("update quotes set terms = ? where id = ?").run(JSON.stringify({ ...JSON.parse(quote.terms), deadline: now - 1 }), quote.id);
    for (let i = 0; i < 4; i++) await workerIn(w, ending).worker.tick();
    mined = true;
    pendingTxs = 0;
    await workerIn(w, ending).worker.tick();
  } finally {
    pendingTxs = 0;
  }
  const task = w.store.tasks.get(id)!;
  assert.deepEqual([task.state, task.outcome, conceded_], ["delivered", null, []], "delivered work is never given up");
  assert.ok(!task.notice || !/could not finish/.test(task.notice));
  assert.ok(evidence.length >= 2, "the evidence was tried again until it went out");
});

test("a concede held up by the agent's stuck transaction names it, replaces it at the same nonce with a higher fee after ten minutes, at most three times", async () => {
  const w = await world();
  const now = Math.floor(Date.now() / 1000);
  let sent_ = 0;
  const agent = agentIn(w, "1", { get: async () => holding(now), concede: async (id: string) => (sent_++, { id, tx: { hash: `0x${"c5".repeat(32)}` } }) });
  // Another task's evidence, at the agent's lowest unmined nonce, sent a minute ago.
  const stuckTx: Hash = `0x${"5a".repeat(32)}`;
  unmined.set(stuckTx, { from: agent.account.address, nonce: 0, to: DEEDS, input: "0x1234", gas: 90_000n, maxFeePerGas: 1_000_000_000n, maxPriorityFeePerGas: 0n });
  const rows = [{ chain_id: 4663, tx: stuckTx, wallet: agent.account.address.toLowerCase(), nonce: 0, purpose: "evidence", task_id: "t-other", agent_id: "1", state: "sent", at: now - 60 }];
  // The gas book, as the meter fills it: every version the desk signs at the nonce is booked as it is signed.
  const gas = { settled: () => {}, versions: () => [...rows, ...broadcast.map((raw) => ({ ...rows[0]!, tx: keccak256(raw), at: now }))] } as never;
  const id = taskIn(w, "1", { product: "job", jobId: "53", deadline: now + 86_400, bond: 1_000_000n });
  pendingTxs = 1;
  broadcast.length = 0;
  try {
    // The worker reads the time it says a transaction has waited from this clock: from the wall clock, a second's tick
    // between `now` and the pass would make 61 s, which rounds up to 2 minutes.
    const { worker, logs } = workerIn(w, ending, { gas, clock: () => now });
    await worker.tick();
    assert.ok(logs.some((l) => l.includes(`task ${id}: job 53 not given up yet (try 1): transaction ${stuckTx} at nonce 0, an evidence send for task t-other, has waited 1 minute unmined, so no other is sent`)));
    assert.equal(broadcast.length, 0, "not replaced before it has waited ten minutes");

    rows[0]!.at = now - 700;
    for (let i = 0; i < 2; i++) {
      due_(w, id);
      await worker.tick();
    }
    assert.equal(broadcast.length, 1, "replaced once its newest version had waited ten minutes, and not again at once");
    const replaced = parseTransaction(broadcast[0]!);
    assert.deepEqual([replaced.nonce, replaced.to && getAddress(replaced.to), replaced.data, replaced.maxFeePerGas], [0, DEEDS, "0x1234", 1_250_000_001n], "the same transaction at the same nonce, a quarter more in fees");
    const alert = worker.jobAlerts().find((a) => a.kind === "concede_failing")!;
    assert.match(alert.detail, new RegExp(`waits on the agent's transaction at nonce 0, an evidence send for task t-other, ${keccak256(broadcast[0]!)}, unmined for 12 minutes`), "named by its newest version");
    assert.match(alert.detail, /at most 3 times \(1 so far\)/);

    // Three replacements on, none mined: the desk stops raising the fee, and says so.
    for (let n = 1; n <= 2; n++) rows.push({ ...rows[0]!, tx: `0x${String(n).repeat(64)}`, at: now - 700 });
    broadcast.length = 0;
    rows.push({ ...rows[0]!, tx: `0x${"3".repeat(64)}`, at: now - 700 });
    due_(w, id);
    await worker.tick();
    assert.equal(broadcast.length, 0);
    assert.match(worker.jobAlerts().find((a) => a.kind === "concede_failing")!.detail, /has replaced it 3 times, each with a quarter more in fees, and raises it no further/);
    assert.equal(sent_, 0, "no concede while it waits");
  } finally {
    pendingTxs = 0;
    unmined.clear();
  }
});

for (const [purpose, sent, named] of [["holding", "a holding send", /It is a pinned buy, whose gas price the desk never raises/], ["sale", "a sale send", /It is the Reader's approval for a reward sale, whose gas price the desk never raises: read it with ops otc status/]] as const) {
  test(`a concede held up by the agent's ${purpose === "holding" ? "pinned buy" : "reward sale approval"} waits for it and never raises its fixed gas price`, async () => {
    const w = await world();
    const now = Math.floor(Date.now() / 1000);
    const agent = agentIn(w, "1", { get: async () => holding(now), concede: async (id: string) => ({ id, tx: { hash: `0x${"c5".repeat(32)}` } }) });
    const buyTx: Hash = `0x${"6b".repeat(32)}`;
    unmined.set(buyTx, { from: agent.account.address, nonce: 0, to: DEEDS, input: "0x1234", gas: 350_000n, maxFeePerGas: 25_000_000n, maxPriorityFeePerGas: 0n });
    const rows = [{ chain_id: 4663, tx: buyTx, wallet: agent.account.address.toLowerCase(), nonce: 0, purpose, task_id: null, agent_id: "1", state: "sent", at: now - 3_600 }];
    const gas = { settled: () => {}, versions: () => rows } as never;
    const id = taskIn(w, "1", { product: "job", jobId: "54", deadline: now + 86_400, bond: 1_000_000n });
    pendingTxs = 1;
    broadcast.length = 0;
    try {
      const { worker } = workerIn(w, ending, { gas, clock: () => now });
      for (let i = 0; i < 3; i++) {
        due_(w, id);
        await worker.tick();
      }
      assert.equal(broadcast.length, 0, `${sent} is never replaced`);
      const detail = worker.jobAlerts().find((a) => a.kind === "concede_failing")!.detail;
      assert.match(detail, new RegExp(`at nonce 0, ${sent}, ${buyTx}`));
      assert.match(detail, named);
    } finally {
      pendingTxs = 0;
      unmined.clear();
    }
  });
}

test("the client is told the amount a concede credited, and nothing moved when the job held nothing", () => {
  assert.equal(conceded(11_000_000n, 10_000_000n, 1_000_000n), "The job was given up on Shipped's job registry, which credited 11 USDG to your wallet there, your 10 USDG payment and the agent's 1 USDG bond; withdraw it from there.");
  assert.equal(conceded(10_000_000n, 10_000_000n, 1_000_000n), "The job was given up on Shipped's job registry, which credited 10 USDG to your wallet there, your whole payment; withdraw it from there.");
  assert.equal(conceded(12_000_000n, 10_000_000n, 1_000_000n), "The job was given up on Shipped's job registry, which credited 12 USDG to your wallet there, everything the job held; withdraw it from there.");
  assert.equal(conceded(0n, 10_000_000n, 1_000_000n), "The job was given up on Shipped's job registry before anything was paid into it, so nothing moved.");
});

test("a pass waits for at most four of one agent's closings however many are due, and the next passes take the rest", async () => {
  const w = await world();
  const now = Math.floor(Date.now() / 1000);
  // Each closing is held until the test lets it go, so what one pass waits for is counted rather than timed.
  const held: (() => void)[] = [];
  const conceded: string[] = [];
  let holding = true;
  let fifthStarted = () => {};
  const fifth = new Promise<void>((resolve) => (fifthStarted = resolve));
  agentIn(w, "1", {
    get: async () => ({ state: "awaiting_funds", escrow: "0", deadline: now + 600 }),
    concede: (id: string) =>
      new Promise<void>((resolve) => {
        const send = () => {
          conceded.push(id);
          resolve();
        };
        if (!holding) return send();
        held.push(send);
        if (held.length > FUNDING_PER_PASS) fifthStarted();
      }),
  });
  for (let i = 0; i < 30; i++) taskIn(w, "1", { product: "job", state: "awaiting_funds", jobId: String(200 + i), deadline: now + 600, bond: 1_000_000n });
  const { worker } = workerIn(w, { run: async () => assert.fail("no run starts") });
  let passed = false;
  const ticked = worker.tick().then(() => void (passed = true));
  for (let i = 1; i <= FUNDING_PER_PASS; i++) {
    await until(() => held.length >= i);
    assert.equal(held.length, i, "one closing at a time");
    assert.equal(passed, false, `the pass waits for closing ${i}`);
    held[i - 1]!();
  }
  await Promise.race([ticked, fifth]);
  assert.equal(held.length, FUNDING_PER_PASS, "the pass ends without starting a fifth closing");
  await ticked;
  assert.equal(conceded.length, FUNDING_PER_PASS);
  holding = false;
  for (let pass = 0; conceded.length < 30 && pass < 10; pass++) await worker.tick();
  assert.equal(new Set(conceded).size, 30, "every job is closed, a few on each pass");
  assert.equal(w.store.tasks.inState("awaiting_funds").length, 0);
});

test("a job without a bond uses the payment block to enforce its funding deadline", async () => {
  const now = Math.floor(Date.now() / 1000);
  stampOf = (n) => (n <= 0x0cn ? now - 300 : now);
  try {
    for (const [block, expected] of [[0x08n, "working"], [0x0dn, "refunded"]] as const) {
      const w = await world();
      const conceded: string[] = [];
      agentIn(w, "1", { get: async () => ({ state: "in_progress", escrow: "10000000", deadline: now + 86_400 }), concede: async (id: string) => void conceded.push(id) });
      fundings.set("72", [{ block, amount: 10_000_000n }]);
      deeds.set("72", { status: 1, ruling: 0, remainderBps: 0, balance: 10_000_000n });
      const id = taskIn(w, "1", { product: "job", state: "awaiting_funds", jobId: "72", deadline: now + 86_400, bond: 0n, fundBy: now - 120 });
      await workerIn(w, { run: async () => assert.fail("no worker started") }, { workers: 0 }).worker.tick();
      assert.equal(w.store.tasks.get(id)!.state, expected);
      assert.deepEqual(conceded, expected === "refunded" ? ["72"] : []);
    }
  } finally {
    stampOf = () => Math.floor(Date.now() / 1000);
    fundings.delete("72");
    deeds.delete("72");
  }
});

test("a funded job waiting for a busy agent is given up once SA_FUND_BY_GRACE_SECONDS has passed after its fund-by time, not before", async () => {
  const now = Math.floor(Date.now() / 1000);
  stampOf = (n) => (n <= 0x0cn ? now - 300 : now);
  try {
    const outcome = async (seenLate: number) => {
      const w = await world();
      const conceded: string[] = [];
      agentIn(w, "1", { get: async () => ({ state: "awaiting_bond", escrow: "10000000", deadline: now + 86_400 }), concede: async (id: string) => void conceded.push(id) });
      fundings.set("71", [{ block: 0x08n, amount: 10_000_000n }]);
      deeds.set("71", { status: 1, ruling: 0, remainderBps: 0, balance: 10_000_000n });
      taskIn(w, "1", { product: "run", state: "working" });
      const id = taskIn(w, "1", { product: "job", state: "awaiting_funds", jobId: "71", deadline: now + 86_400, bond: 1_000_000n, fundBy: now - 120 });
      await workerIn(w, { run: async () => new Promise(() => {}) }, { seenLate, workers: 0 }).worker.tick();
      return [w.store.tasks.get(id)!.state, conceded.length];
    };
    assert.deepEqual(await outcome(60), ["refunded", 1], "two minutes past the fund-by time, past the default grace");
    assert.deepEqual(await outcome(300), ["awaiting_funds", 0], "inside a grace of five minutes it keeps waiting");
  } finally {
    stampOf = () => Math.floor(Date.now() / 1000);
    fundings.delete("71");
    deeds.delete("71");
  }
});

test("a funded job the client's reviewer rejected before the agent started is recorded as rejected and not counted against the client", async () => {
  const w = await world();
  const now = Math.floor(Date.now() / 1000);
  deeds.set("72", { status: 3, ruling: 2, remainderBps: 0, balance: 10_000_000n });
  try {
    agentIn(w, "1", { get: async () => ({ state: "refunded", escrow: "10000000", deadline: now + 3_600 }) });
    const id = taskIn(w, "1", { product: "job", state: "awaiting_funds", jobId: "72", deadline: now + 3_600, bond: 1_000_000n, fundBy: now + 600 });
    await workerIn(w, { run: async () => assert.fail("no run starts") }).worker.tick();
    const task = w.store.tasks.get(id)!;
    assert.deepEqual([task.state, task.outcome], ["refunded", "rejected"]);
    assert.equal(w.store.tasks.lapsed(client), 0, "the agent never started, so the rejection is no strike");
    const started = taskIn(w, "1", { product: "job", state: "working", jobId: "73", deadline: now + 3_600, bond: 1_000_000n });
    w.store.tasks.move(started, "working", "delivered", { report: "{}" });
    w.store.tasks.move(started, "delivered", "refunded", { outcome: "rejected" });
    assert.equal(w.store.tasks.lapsed(client), 1, "one rejected after the agent started still counts");
  } finally {
    deeds.delete("72");
  }
});

test("a payment landing in the block that closes a job the agent found empty is recorded as given up, not counted against the client", async () => {
  const w = await world();
  const now = Math.floor(Date.now() / 1000);
  agentIn(w, "1", { get: async () => ({ state: "awaiting_funds", escrow: "0", deadline: now + 600 }), concede: async (id: string) => void deeds.set(id, { status: 3, ruling: 5, remainderBps: 0, balance: 10_000_000n }) });
  try {
    const id = taskIn(w, "1", { product: "job", state: "awaiting_funds", jobId: "61", deadline: now + 600, bond: 1_000_000n });
    await workerIn(w, { run: async () => assert.fail("no run starts") }).worker.tick();
    const task = w.store.tasks.get(id)!;
    assert.deepEqual([task.state, task.outcome], ["refunded", "conceded"]);
    assert.equal(task.error, "A payment of 10 USDG landed as the agent closed the job, which held nothing when it was looked at. Shipped's registry credited it back to the client, to withdraw from there.");
    assert.equal(w.store.tasks.lapsed(client), 0, "it does not count against the client");
  } finally {
    deeds.delete("61");
  }
});

test("once the client's price is in, the agent posts its bond through its ledger and starts", async () => {
  const w = await world();
  usdgHeld = 5_000_000n;
  const now = Math.floor(Date.now() / 1000);
  const posted: string[] = [];
  const agent = agentIn(w, "1", { get: async () => ({ state: "awaiting_bond", escrow: "10000000", deadline: now + 86_400 }), postBond: async (id: string) => (posted.push(id), { id, amount: "1000000", tx: { hash: `0x${"22".repeat(32)}` } }) });
  const id = taskIn(w, "1", { product: "job", state: "awaiting_funds", jobId: "21", deadline: now + 86_400, bond: 1_000_000n });
  const { worker } = workerIn(w, { run: async () => ({ text: "", stop: "aborted", refusal: null }) });
  await worker.tick();
  await worker.stop();
  assert.deepEqual(posted, ["21"]);
  const task = w.store.tasks.get(id)!;
  assert.equal(task.state === "working" || task.state === "failed", true, `the work starts once the bond is in (${task.state})`);
  assert.deepEqual([task.intent_block, task.bond_seq], [null, null]);
  const [bond] = w.books(agent.id).payments((e) => e.kind === "bond");
  assert.deepEqual([bond!.status, bond!.tx, bond!.amount, bond!.scope], ["settled", `0x${"22".repeat(32)}`, "1000000", `task:${id}`]);
});

test("a 1,500 USDG job's 150 USDG bond is posted under the default caps, and the agent's purchases on that job keep their whole cap", async () => {
  const w = await world();
  usdgHeld = 170_000_000n;
  const now = Math.floor(Date.now() / 1000);
  const posted: string[] = [];
  const agent = agentIn(w, "1", { get: async () => ({ state: "awaiting_bond", escrow: "1500000000", deadline: now + 86_400 }), postBond: async (id: string) => (posted.push(id), { id, amount: "150000000", tx: { hash: `0x${"23".repeat(32)}` } }) });
  const id = taskIn(w, "1", { product: "job", state: "awaiting_funds", jobId: "24", deadline: now + 86_400, bond: 150_000_000n, price: 1_500_000_000n });
  const { worker } = workerIn(w, { run: async () => ({ text: "", stop: "aborted", refusal: null }) }, { env: { SA_PRICE_JOB_MAX: "1500" } });
  await worker.tick();
  await worker.stop();
  assert.deepEqual(posted, ["24"]);
  const book = w.books(agent.id);
  assert.deepEqual(book.payments((e) => e.kind === "bond").map((b) => [b.status, b.amount]), [["settled", "150000000"]]);
  const caps = loadConfig({ ...DEV_PRICES, SA_DATA_DIR: w.dir }).caps.find((c) => c.chainId === 4663)!;
  assert.deepEqual([caps.perPayment, caps.perJob, caps.perDay], [5_000_000n, 20_000_000n, 50_000_000n], "the defaults a 10 USDG job has");
  const room = book.headroom(caps, { scope: `task:${id}`, agentId: "1" });
  assert.deepEqual([room.job, room.day], [20_000_000n, 50_000_000n], "the bond takes nothing from what the agent may spend on the job or that day");
});

test("a bond over the bond on the largest job the desk quotes is refused before anything is signed: nothing is booked and the job is given up", async () => {
  const w = await world();
  usdgHeld = 500_000_000n;
  const now = Math.floor(Date.now() / 1000);
  const conceded: string[] = [];
  const agent = agentIn(w, "1", { get: async () => ({ state: "awaiting_bond", escrow: "1500000000", deadline: now + 86_400 }), postBond: async () => assert.fail("nothing is signed for a bond the policy refuses"), concede: async (jobId: string) => void conceded.push(jobId) });
  const id = taskIn(w, "1", { product: "job", state: "awaiting_funds", jobId: "25", deadline: now + 86_400, bond: 150_000_000n, price: 1_500_000_000n });
  const { worker, logs } = workerIn(w, { run: async () => assert.fail("no run starts") }, { env: { SA_PRICE_JOB_MAX: "1000" } });
  await worker.tick();
  assert.deepEqual(conceded, ["25"]);
  assert.deepEqual([w.store.tasks.get(id)!.state, w.store.tasks.get(id)!.outcome], ["refunded", "conceded"]);
  assert.deepEqual(w.books(agent.id).payments(), [], "nothing booked");
  assert.ok(logs.some((l) => /the bond was not posted: A bond of 150 USDG is over the 100 USDG bond on the largest job this desk quotes/.test(l)), logs.join("\n"));
});

test("an agent that cannot post its bond gives the job up, and the client's whole payment is credited back", async () => {
  const w = await world();
  const now = Math.floor(Date.now() / 1000);
  const conceded: string[] = [];
  usdgHeld = 5_000_000n;
  const agent = agentIn(w, "1", {
    get: async () => ({ state: "awaiting_bond", escrow: "10000000", deadline: now + 86_400 }),
    postBond: async () => {
      throw new CallsError("The contract refused this: TransferMismatch.", "TransferMismatch");
    },
    concede: async (jobId: string, reason: string) => void conceded.push(`${jobId}: ${reason}`),
  });
  const id = taskIn(w, "1", { product: "job", state: "awaiting_funds", jobId: "31", deadline: now + 86_400, bond: 1_000_000n });
  const { worker, logs } = workerIn(w, { run: async () => assert.fail("no run starts") });
  await worker.tick();
  assert.deepEqual(conceded, ["31: The agent could not post its bond."]);
  const task = w.store.tasks.get(id)!;
  assert.deepEqual([task.state, task.outcome], ["refunded", "conceded"], "the agent's failure counts against the agent, not the client");
  assert.match(task.error!, /^The agent could not post its bond, so it gave the job up\. Shipped's registry credited the client's whole payment back to it/);
  assert.deepEqual(w.books(agent.id).payments((e) => e.kind === "bond").map((b) => b.status), ["failed"]);
  assert.ok(logs.some((l) => /the bond was not posted: TransferMismatch/.test(l)));
});

test("a bond the agent cannot cover is never booked: the job is given up with nothing in the ledger", async () => {
  const w = await world();
  const now = Math.floor(Date.now() / 1000);
  const conceded: string[] = [];
  usdgHeld = 0n;
  const agent = agentIn(w, "1", { get: async () => ({ state: "awaiting_bond", escrow: "10000000", deadline: now + 86_400 }), postBond: async () => assert.fail("nothing doomed is sent"), concede: async (jobId: string) => void conceded.push(jobId) });
  const id = taskIn(w, "1", { product: "job", state: "awaiting_funds", jobId: "32", deadline: now + 86_400, bond: 1_000_000n });
  await workerIn(w, { run: async () => assert.fail("no run starts") }).worker.tick();
  assert.deepEqual(conceded, ["32"]);
  assert.equal(w.store.tasks.get(id)!.outcome, "conceded");
  assert.deepEqual(w.books(agent.id).payments(), []);
});

test("an earlier bond post that did not land is failed in the ledger and posted once more", async () => {
  const w = await world();
  usdgHeld = 5_000_000n;
  const now = Math.floor(Date.now() / 1000);
  let posts = 0;
  const agent = agentIn(w, "1", { get: async () => ({ state: "awaiting_bond", escrow: "10000000", deadline: now + 86_400 }), postBond: async (id: string) => (posts++, { id, amount: "1000000", tx: { hash: `0x${"33".repeat(32)}` } }) });
  const id = taskIn(w, "1", { product: "job", state: "awaiting_funds", jobId: "41", deadline: now + 86_400, bond: 1_000_000n });
  const config = loadConfig({ ...DEV_PRICES, SA_DATA_DIR: w.dir, SA_PUBLIC_URL: "https://desk.test" });
  const earlier = w.books(agent.id).authorize(policyOf(config.caps, [], { bond: bondRule(config) }), agent.account.address, { kind: "bond", agentId: "1", scope: `task:${id}`, client, mark: null, product: null, skill: null, purpose: "Worker bond on the job", chainId: 4663, asset: USDG, amount: 1_000_000n, to: DEEDS });
  w.store.tasks.update(id, { intent_block: 1, bond_seq: earlier.seq });
  const { worker } = workerIn(w, { run: async () => ({ text: "", stop: "aborted", refusal: null }) });
  await worker.tick();
  await worker.stop();
  assert.equal(posts, 1);
  assert.deepEqual(w.books(agent.id).payments((e) => e.kind === "bond").map((b) => b.status), ["failed", "settled"]);
});

test("an earlier bond post that landed is booked from the chain and never sent again", async () => {
  const w = await world();
  const now = Math.floor(Date.now() / 1000);
  let posts = 0;
  const agent = agentIn(w, "1", { get: async () => ({ state: "in_progress", escrow: "11000000", deadline: now + 86_400 }), postBond: async () => (posts++, { tx: { hash: `0x${"44".repeat(32)}` } }) });
  const id = taskIn(w, "1", { product: "job", state: "awaiting_funds", jobId: "51", deadline: now + 86_400, bond: 1_000_000n });
  const config = loadConfig({ ...DEV_PRICES, SA_DATA_DIR: w.dir, SA_PUBLIC_URL: "https://desk.test" });
  const earlier = w.books(agent.id).authorize(policyOf(config.caps, [], { bond: bondRule(config) }), agent.account.address, { kind: "bond", agentId: "1", scope: `task:${id}`, client, mark: null, product: null, skill: null, purpose: "Worker bond on the job", chainId: 4663, asset: USDG, amount: 1_000_000n, to: DEEDS });
  w.store.tasks.update(id, { intent_block: 1, bond_seq: earlier.seq });
  bonds.set("51", { from: agent.account.address, tx: `0x${"55".repeat(32)}` });
  const { worker } = workerIn(w, { run: async () => ({ text: "", stop: "aborted", refusal: null }) });
  await worker.tick();
  await worker.stop();
  assert.equal(posts, 0, "the bond that landed is not posted again");
  assert.deepEqual(w.books(agent.id).payments((e) => e.kind === "bond").map((b) => [b.status, b.tx]), [["settled", `0x${"55".repeat(32)}`]]);
  assert.notEqual(w.store.tasks.get(id)!.state, "awaiting_funds", "and the work starts");
});

test("a client whose funded job settled by silence before the bond is told when the agent cannot pay it back yet, and the operator is alerted", async () => {
  const w = await world();
  const now = Math.floor(Date.now() / 1000);
  deeds.set("61", { status: 4, ruling: 6, remainderBps: 909, balance: 10_000_000n });
  usdgHeld = 0n;
  const agent = agentIn(w, "1", { get: async () => ({ state: "partly_paid", escrow: "10000000", deadline: now - 90_000 }), owed: async () => "0" });
  const id = taskIn(w, "1", { product: "job", state: "awaiting_funds", jobId: "61", deadline: now - 90_000, bond: 1_000_000n });
  w.store.tasks.update(id, { funded_at: now - 90_000 });
  const { worker } = workerIn(w, { run: async () => assert.fail("no run starts") });
  await worker.tick();
  const task = w.store.tasks.get(id)!;
  assert.equal(task.state, "awaiting_funds", "the task waits until the client is paid back");
  assert.equal(task.funded_at, now - 90_000, "the payment stays on record, so the task page shows the job funded");
  assert.ok(task.job_ended_at, "an ended job holds no place in the accept-time checks while it waits to pay back");
  assert.equal(task.notice, "This job settled at its default split, and Shipped's registry credited the agent more than its own bond. The agent pays you back 0.909 USDG as soon as it can.");
  assert.deepEqual(w.books(agent.id).payments(), [], "nothing is sent the agent cannot cover");
  assert.deepEqual(worker.jobAlerts().map((a) => a.key), [`made_good:${id}`]);
  assert.match(worker.jobAlerts()[0]!.detail, /The agent owes the client 0\.909 USDG and cannot pay it yet\./);
});

test("an agent with the ETH for a payback's estimate but not for the gas it sends with pays nothing and raises the funding alert", async () => {
  const w = await world();
  const now = Math.floor(Date.now() / 1000);
  deeds.set("62", { status: 4, ruling: 6, remainderBps: 909, balance: 10_000_000n });
  usdgHeld = 10_000_000n;
  ethHeld = estimated * (await gasFee(w.chains.reads));
  try {
    const agent = agentIn(w, "1", { get: async () => ({ state: "partly_paid", escrow: "10000000", deadline: now - 90_000 }), owed: async () => "0" });
    const id = taskIn(w, "1", { product: "job", state: "awaiting_funds", jobId: "62", deadline: now - 90_000, bond: 1_000_000n });
    w.store.tasks.update(id, { funded_at: now - 90_000 });
    const { worker } = workerIn(w, { run: async () => assert.fail("no run starts") });
    await worker.tick();
    assert.deepEqual(w.books(agent.id).payments(), [], "nothing is sent that the node would refuse for its gas");
    assert.ok(worker.jobAlerts().some((a) => a.key === `funding:job-gas:${agent.account.address}`), JSON.stringify(worker.jobAlerts()));
  } finally {
    usdgHeld = 0n;
    ethHeld = 10n ** 18n;
  }
});

test("a client already paid back is never paid again, and the job is recorded as given up by the agent", async () => {
  const w = await world();
  const now = Math.floor(Date.now() / 1000);
  deeds.set("62", { status: 4, ruling: 6, remainderBps: 909, balance: 10_000_000n });
  usdgHeld = 5_000_000n;
  const agent = agentIn(w, "1", { get: async () => ({ state: "partly_paid", escrow: "10000000", deadline: now - 90_000 }), owed: async () => "0" });
  const id = taskIn(w, "1", { product: "job", state: "awaiting_funds", jobId: "62", deadline: now - 90_000, bond: 1_000_000n });
  const config = loadConfig({ ...DEV_PRICES, SA_DATA_DIR: w.dir, SA_PUBLIC_URL: "https://desk.test" });
  const book = w.books(agent.id);
  const earlier = book.authorize(policyOf(config.caps, [], { bond: bondRule(config) }), agent.account.address, { kind: "refund", agentId: "1", scope: `task:${id}`, client, mark: null, product: null, skill: null, purpose: "Paid back to the client: its job settled before the agent posted its bond", chainId: 4663, asset: USDG, amount: 909_000n, to: client });
  book.sent(earlier.seq, { tx: `0x${"66".repeat(32)}`, nonce: 0 });
  book.settle(earlier.seq, `0x${"66".repeat(32)}`);
  const { worker } = workerIn(w, { run: async () => assert.fail("no run starts") });
  await worker.tick();
  const task = w.store.tasks.get(id)!;
  assert.deepEqual([task.state, task.outcome, task.notice], ["refunded", "conceded", null]);
  assert.match(task.error!, /The agent paid that part back to you, 0\.909 USDG, in 0x(66){32}: with what the registry credited you, you have your whole payment back\./);
  assert.equal(book.payments((e) => e.kind === "refund").length, 1, "one payback, never a second");
  assert.match(worker.jobAlerts()[0]!.detail, /paid the client 0x0+c1 back 0\.909 USDG in 0x(66){32}/i);
});

/** A settled bond in the agent's ledger for the task, as a posted bond leaves it. */
function bondIn(w: World, agent: Agent, taskId: string, amount = 1_000_000n) {
  const config = loadConfig({ ...DEV_PRICES, SA_DATA_DIR: w.dir, SA_PUBLIC_URL: "https://desk.test" });
  const book = w.books(agent.id);
  const entry = book.authorize(policyOf(config.caps, [], { bond: bondRule(config) }), agent.account.address, { kind: "bond", agentId: agent.row.agent_id, scope: `task:${taskId}`, client, mark: null, product: null, skill: null, purpose: "Worker bond on the job", chainId: 4663, asset: USDG, amount, to: DEEDS });
  book.settle(entry.seq, `0x${"77".repeat(32)}`);
  return entry.seq;
}

test("the fund-by time is judged by the block the payment landed in: one that landed after it is given up with nothing posted, one that landed by it is taken", async () => {
  const w = await world();
  const now = Math.floor(Date.now() / 1000);
  const conceded: string[] = [];
  const posted: string[] = [];
  usdgHeld = 5_000_000n;
  // Blocks up to 0x0c were stamped before the fund-by time, the later ones after it.
  stampOf = (n) => (n <= 0x0cn ? now - 100 : now);
  try {
    const jobsOf = () => ({ get: async () => ({ state: "awaiting_bond", escrow: "10000000", deadline: now + 86_400 }), postBond: async (id: string) => (posted.push(id), { id, amount: "1000000", tx: { hash: `0x${"72".repeat(32)}` } }), concede: async (id: string, reason: string) => void conceded.push(`${id}: ${reason}`) });
    const agent = agentIn(w, "1", jobsOf());
    agentIn(w, "2", jobsOf());
    fundings.set("71", [{ block: 0x0en, amount: 10_000_000n }]);
    fundings.set("72", [{ block: 0x08n, amount: 10_000_000n }]);
    for (const id of ["71", "72"]) deeds.set(id, { status: 1, ruling: 0, remainderBps: 0, balance: 10_000_000n });
    const late = taskIn(w, "1", { product: "job", state: "awaiting_funds", jobId: "71", deadline: now + 86_400, bond: 1_000_000n, fundBy: now - 10 });
    const onTime = taskIn(w, "2", { product: "job", state: "awaiting_funds", jobId: "72", deadline: now + 86_400, bond: 1_000_000n, fundBy: now - 10 });
    const { worker } = workerIn(w, { run: async () => ({ text: "", stop: "aborted", refusal: null }) });
    await worker.tick();
    await worker.stop();
    assert.deepEqual(conceded, ["71: Funded too late for the work."]);
    assert.deepEqual([w.store.tasks.get(late)!.state, w.store.tasks.get(late)!.outcome], ["refunded", "conceded"]);
    assert.equal(w.store.tasks.get(late)!.error, "The job was funded after the time by which the agent takes it, so the agent posted no bond and gave the job up. Shipped's registry credited the client's whole payment back to it, to withdraw from there.");
    assert.deepEqual(w.books(agent.id).payments(), [], "nothing was locked");
    assert.deepEqual(posted, ["72"], "a payment that landed in time and was seen a little after it is taken");
    assert.notEqual(w.store.tasks.get(onTime)!.state, "awaiting_funds");
  } finally {
    stampOf = () => Math.floor(Date.now() / 1000);
  }
});

test("terms signed without a fund-by time keep the run's cut-off: a job bonded at opening is not given up before it", async () => {
  const w = await world();
  const now = Math.floor(Date.now() / 1000);
  const agent = agentIn(w, "1", { get: async () => ({ state: "awaiting_funds", escrow: "1000000", deadline: now + 2_000 }), concede: async () => assert.fail("not before the cut-off it was signed under") });
  const id = taskIn(w, "1", { product: "job", state: "awaiting_funds", jobId: "70", deadline: now + 2_000, bond: 1_000_000n });
  bondIn(w, agent, id);
  await workerIn(w, { run: async () => assert.fail("no run starts") }).worker.tick();
  assert.equal(w.store.tasks.get(id)!.state, "awaiting_funds", "deadline less 2,000 s is past deadline less 2,700 but not past the 900 s cut-off");
});

test("a funded job waits unbonded while its agent works on something else, and is bonded and started once the agent is free", async () => {
  const w = await world();
  const now = Math.floor(Date.now() / 1000);
  usdgHeld = 5_000_000n;
  const posted: string[] = [];
  const agent = agentIn(w, "1", { get: async () => ({ state: "awaiting_bond", escrow: "10000000", deadline: now + 86_400 }), postBond: async (id: string) => (posted.push(id), { id, amount: "1000000", tx: { hash: `0x${"81".repeat(32)}` } }) });
  const other = taskIn(w, "1", { product: "run" });
  const id = taskIn(w, "1", { product: "job", state: "awaiting_funds", jobId: "81", deadline: now + 86_400, bond: 1_000_000n, fundBy: now + 3_600 });
  const idle = { run: async () => ({ text: "", stop: "aborted" as const, refusal: null }) };
  const first = workerIn(w, idle).worker;
  await first.tick();
  await first.stop();
  assert.deepEqual(posted, [], "no bond while another task holds the agent");
  assert.deepEqual([w.store.tasks.get(id)!.state, w.store.tasks.get(id)!.notice], ["awaiting_funds", "The agent is finishing other work. It posts its bond and starts this job as soon as it is free; if that is not by the job's fund-by time, it gives the job up and your whole payment is credited back to you."]);
  assert.deepEqual(w.books(agent.id).payments(), []);
  w.store.tasks.move(other, "working", "delivered", { report: "{}" });
  const second = workerIn(w, idle).worker;
  await second.tick();
  await second.stop();
  assert.deepEqual(posted, ["81"], "bonded once the agent is free");
  assert.notEqual(w.store.tasks.get(id)!.state, "awaiting_funds");
  assert.equal(w.store.tasks.get(id)!.notice, null);
});

test("losing proof of a prior bond return before posting gives the funded client its payment back", async () => {
  const w = await world();
  const now = Math.floor(Date.now() / 1000);
  usdgHeld = 5_000_000n;
  let confirmed = true;
  w.books = openBooks(join(w.dir, "ledgers"), { bondReturned: () => confirmed });
  const conceded: string[] = [];
  const agent = agentIn(w, "1", {
    get: async () => ({ state: "awaiting_bond", escrow: "10000000", deadline: now + 86_400 }),
    postBond: async () => assert.fail("the old bond counts again"),
    concede: async (id: string) => void conceded.push(id),
  });
  bondIn(w, agent, "prior");
  const policy = policyOf([], [], { bond: bondRule({ chainId: 4663, prices: { jobMax: 10_000_000n }, workerBondBps: 1_000, bondDay: 1_000_000n }) });
  w.books(agent.id).previewBond(policy, agent.account.address, { kind: "bond", agentId: "1", scope: "quote", client, mark: null, product: null, skill: null, purpose: "Worker bond on the job", chainId: 4663, asset: USDG, amount: 1_000_000n, to: DEEDS }, 0n);
  const id = taskIn(w, "1", { product: "job", state: "awaiting_funds", jobId: "71", deadline: now + 86_400, bond: 1_000_000n, fundBy: now + 3_600 });
  confirmed = false;
  const { worker, logs } = workerIn(w, { run: async () => assert.fail("no run starts") }, { env: { SA_BOND_DAY: "1" } });
  await worker.tick();
  await worker.stop();
  assert.ok(logs.some((line) => line.includes("all the bonds it may lock in a day")));
  assert.deepEqual(conceded, ["71"]);
  const task = w.store.tasks.get(id)!;
  assert.deepEqual([task.state, task.outcome], ["refunded", "conceded"]);
  assert.match(task.error!, /whole payment back/);
  assert.equal(w.books(agent.id).payments((e) => e.scope === `task:${id}`).length, 0);
});

test("of two funded jobs, the agent bonds one and the other waits; one still waiting past its fund-by time is given up with nothing posted", async () => {
  const w = await world();
  const now = Math.floor(Date.now() / 1000);
  usdgHeld = 5_000_000n;
  const posted: string[] = [];
  const conceded: string[] = [];
  const agent = agentIn(w, "1", { get: async () => ({ state: "awaiting_bond", escrow: "10000000", deadline: now + 86_400 }), postBond: async (id: string) => (posted.push(id), { id, amount: "1000000", tx: { hash: `0x${"82".repeat(32)}` } }), concede: async (id: string, reason: string) => void conceded.push(`${id}: ${reason}`) });
  const first = taskIn(w, "1", { product: "job", state: "awaiting_funds", jobId: "82", deadline: now + 86_400, bond: 1_000_000n, fundBy: now + 3_600 });
  const second = taskIn(w, "1", { product: "job", state: "awaiting_funds", jobId: "83", deadline: now + 86_400, bond: 1_000_000n, fundBy: now - 61 });
  w.store.tasks.update(second, { notice: "The agent is finishing other work. It posts its bond and starts this job as soon as it is free; if that is not by the job's fund-by time, it gives the job up and your whole payment is credited back to you." });
  const { worker } = workerIn(w, { run: async () => ({ text: "", stop: "aborted", refusal: null }) });
  await worker.tick();
  await worker.stop();
  assert.deepEqual(posted, ["82"], "one bond, for the job that can start at once");
  assert.deepEqual(conceded, ["83: The agent could not start the work in time."]);
  const given = w.store.tasks.get(second)!;
  assert.deepEqual([given.state, given.outcome, given.notice], ["refunded", "conceded", null]);
  assert.equal(given.error, "The agent was still finishing other work when this job had to start, so it posted no bond and gave the job up. Your whole payment is credited back to you on Shipped's registry; withdraw it from there.");
  assert.deepEqual(w.books(agent.id).payments((e) => e.scope === `task:${second}`), [], "nothing was locked in the job given up");
  assert.notEqual(w.store.tasks.get(first)!.state, "awaiting_funds");
});

test("a bonded job backing off after a failed attempt is not overtaken by a commissioned run", async () => {
  const w = await world();
  const now = Math.floor(Date.now() / 1000);
  agentIn(w, "1");
  const job = taskIn(w, "1", { product: "job", brief: "job piece", jobId: "90", deadline: now + 86_400, bond: 1_000_000n });
  taskIn(w, "1", { product: "run", brief: "run piece" });
  const started: string[] = [];
  const driver: Driver = {
    run: async (run) => {
      started.push(briefOf(run));
      if (briefOf(run) === "job piece") throw new Error("The model API is overloaded.");
      return { text: "", stop: "aborted", refusal: null };
    },
  };
  const { worker } = workerIn(w, driver);
  await worker.tick();
  await worker.tick();
  assert.deepEqual(started, ["job piece"], "the run waits while the job backs off");
  assert.equal(w.store.tasks.get(job)!.state, "working");
});

test("a run the desk activates while a bond is being posted does not start before the bonded job", async () => {
  const w = await world();
  const now = Math.floor(Date.now() / 1000);
  usdgHeld = 5_000_000n;
  let release = () => {};
  const posting = new Promise<void>((resolve) => (release = resolve));
  agentIn(w, "1", { get: async () => ({ state: "awaiting_bond", escrow: "10000000", deadline: now + 86_400 }), postBond: async (id: string) => (await posting, { id, amount: "1000000", tx: { hash: `0x${"91".repeat(32)}` } }) });
  const job = taskIn(w, "1", { product: "job", state: "awaiting_funds", brief: "job piece", jobId: "91", deadline: now + 86_400, bond: 1_000_000n, fundBy: now + 3_600 });
  const started: string[] = [];
  const driver: Driver = { run: async (run) => (started.push(briefOf(run)), { text: "", stop: "aborted", refusal: null }) };
  const { worker } = workerIn(w, driver);
  const bonding = worker.tick();
  await until(() => w.store.tasks.get(job)!.bond_seq !== null);
  // The desk activates a paid run while the bond's transactions confirm, and the next pass comes.
  taskIn(w, "1", { product: "run", brief: "run piece" });
  await worker.tick();
  assert.deepEqual(started, [], "no run starts while the bond is on its way");
  release();
  await bonding;
  await worker.tick();
  await worker.stop();
  assert.deepEqual(started.slice(0, 1), ["job piece"], "the bonded job goes first");
});

test("a paid run the desk is still opening holds the agent: a funded job waits unbonded", async () => {
  const w = await world();
  const now = Math.floor(Date.now() / 1000);
  usdgHeld = 5_000_000n;
  agentIn(w, "1", { get: async () => ({ state: "awaiting_bond", escrow: "10000000", deadline: now + 86_400 }), postBond: async () => assert.fail("no bond while a paid run opens") });
  taskIn(w, "1", { product: "run", state: "opening" });
  const id = taskIn(w, "1", { product: "job", state: "awaiting_funds", jobId: "92", deadline: now + 86_400, bond: 1_000_000n, fundBy: now + 3_600 });
  await workerIn(w, { run: async () => assert.fail("no run starts") }).worker.tick();
  assert.match(w.store.tasks.get(id)!.notice!, /^The agent is finishing other work\./);
  assert.notEqual(w.store.tasks.get(id)!.funded_at, null, "marked funded, so it now reserves the agent");
});

test("a bond waits one pass while the agent has a transaction pending, and goes in on the next, with nothing booked meanwhile", async () => {
  const w = await world();
  const now = Math.floor(Date.now() / 1000);
  usdgHeld = 5_000_000n;
  const posted: string[] = [];
  const agent = agentIn(w, "1", { get: async () => ({ state: "awaiting_bond", escrow: "10000000", deadline: now + 86_400 }), postBond: async (id: string) => (posted.push(id), { id, amount: "1000000", tx: { hash: `0x${"96".repeat(32)}` } }), concede: async () => assert.fail("a pending transaction is no reason to give the job up") });
  const id = taskIn(w, "1", { product: "job", state: "awaiting_funds", jobId: "96", deadline: now + 86_400, bond: 1_000_000n, fundBy: now + 3_600 });
  pendingTxs = 1;
  try {
    await workerIn(w, { run: async () => assert.fail("no run starts") }).worker.tick();
    assert.deepEqual([posted, w.books(agent.id).payments(), w.store.tasks.get(id)!.state], [[], [], "awaiting_funds"], "not now, and nothing booked");
  } finally {
    pendingTxs = 0;
  }
  const { worker } = workerIn(w, { run: async () => ({ text: "", stop: "aborted", refusal: null }) });
  await worker.tick();
  await worker.stop();
  assert.deepEqual(posted, ["96"], "posted on the next pass");
  assert.notEqual(w.store.tasks.get(id)!.state, "awaiting_funds");
});

test("a bond the SDK refuses because a transaction went pending meanwhile is posted on the next pass, and the job is kept", async () => {
  const w = await world();
  const now = Math.floor(Date.now() / 1000);
  usdgHeld = 5_000_000n;
  let calls = 0;
  const agent = agentIn(w, "1", {
    get: async () => ({ state: "awaiting_bond", escrow: "10000000", deadline: now + 86_400 }),
    postBond: async (id: string) => {
      if (calls++ === 0) throw new CallsError("This wallet has a transaction still pending. Once it lands, read the job before posting the bond again.", "bond_pending");
      return { id, amount: "1000000", tx: { hash: `0x${"97".repeat(32)}` } };
    },
    concede: async () => assert.fail("the job is kept"),
  });
  const id = taskIn(w, "1", { product: "job", state: "awaiting_funds", jobId: "97", deadline: now + 86_400, bond: 1_000_000n, fundBy: now + 3_600 });
  await workerIn(w, { run: async () => assert.fail("no run starts") }).worker.tick();
  assert.equal(w.store.tasks.get(id)!.state, "awaiting_funds");
  const { worker } = workerIn(w, { run: async () => ({ text: "", stop: "aborted", refusal: null }) });
  await worker.tick();
  await worker.stop();
  assert.equal(calls, 2);
  assert.deepEqual(w.books(agent.id).payments((e) => e.kind === "bond").map((b) => b.status), ["failed", "settled"], "the refused attempt never landed, the next one did");
  assert.notEqual(w.store.tasks.get(id)!.state, "awaiting_funds");
});

test("of several funded jobs the bond goes to the earliest fund-by time, then the first accepted, whichever chain read answers first", async () => {
  const w = await world();
  const now = Math.floor(Date.now() / 1000);
  usdgHeld = 5_000_000n;
  const posted: string[] = [];
  // The job due to be funded first answers last.
  const slow = new Set(["94"]);
  agentIn(w, "1", { get: async (id: string) => (slow.has(id) && (await new Promise((r) => setTimeout(r, 50))), { state: "awaiting_bond", escrow: "10000000", deadline: now + 86_400 }), postBond: async (id: string) => (posted.push(id), { id, amount: "1000000", tx: { hash: `0x${"93".repeat(32)}` } }) });
  taskIn(w, "1", { product: "job", state: "awaiting_funds", jobId: "93", deadline: now + 86_400, bond: 1_000_000n, fundBy: now + 7_200 });
  const first = taskIn(w, "1", { product: "job", state: "awaiting_funds", jobId: "94", deadline: now + 86_400, bond: 1_000_000n, fundBy: now + 3_600 });
  const { worker } = workerIn(w, { run: async () => ({ text: "", stop: "aborted", refusal: null }) });
  await worker.tick();
  await worker.stop();
  assert.deepEqual(posted, ["94"]);
  assert.notEqual(w.store.tasks.get(first)!.state, "awaiting_funds");
});

test("a payment that lands while the job is looked at past its fund-by time is read again before the job is given up", async () => {
  const w = await world();
  const now = Math.floor(Date.now() / 1000);
  usdgHeld = 5_000_000n;
  const conceded: string[] = [];
  const posted: string[] = [];
  let reads = 0;
  // The first read misses a payment that landed in time; every later one sees it.
  agentIn(w, "1", { get: async () => ({ state: "awaiting_bond", escrow: reads++ === 0 ? "0" : "10000000", deadline: now + 86_400 }), postBond: async (id: string) => (posted.push(id), { id, amount: "1000000", tx: { hash: `0x${"95".repeat(32)}` } }), concede: async (id: string) => void conceded.push(id) });
  deeds.set("95", { status: 1, ruling: 0, remainderBps: 0, balance: 10_000_000n });
  fundings.set("95", [{ block: 0x08n, amount: 10_000_000n }]);
  stampOf = (n) => (n <= 0x0cn ? now - 100 : now);
  try {
    taskIn(w, "1", { product: "job", state: "awaiting_funds", jobId: "95", deadline: now + 86_400, bond: 1_000_000n, fundBy: now - 10 });
    const { worker } = workerIn(w, { run: async () => ({ text: "", stop: "aborted", refusal: null }) });
    await worker.tick();
    assert.deepEqual(conceded, [], "not closed as unfunded on a read the chain had moved past");
    await worker.tick();
    await worker.stop();
    assert.deepEqual([conceded, posted], [[], ["95"]], "taken: it was paid by its fund-by time");
  } finally {
    stampOf = () => Math.floor(Date.now() / 1000);
  }
});

test("the payback keeps the agent's own bond less Shipped's fee, returns the price whole and money paid in beyond it less the fee on that part", () => {
  const deed = (balance: bigint, ruling = 6, verifierFee = 0n, ruledBy: Address = zeroAddress) => ({ ruling, remainderBps: 909, feeBps: 100, overturned: false, ruledBy, balance, terms: { verifier: seller, backupVerifier: zeroAddress, verifierFee } });
  assert.equal(paybackOf(deed(10_000_000n), 10_000_000n, 0n).owe, 909_000n, "no bond: the whole share, Shipped's fee included");
  assert.equal(paybackOf(deed(11_000_000n), 10_000_000n, 1_000_000n).owe, 0n, "price and bond: nothing");
  assert.equal(paybackOf(deed(11_500_000n), 10_000_000n, 1_000_000n).owe, 44_996n, "0.5 over price and bond: its share 45,450 less Shipped's 454 on it");
  const far = paybackOf(deed(1_010_000_000n), 10_000_000n, 0n);
  assert.deepEqual([far.owe, far.share - far.fee - far.owe], [90_900_000n, -9_090n], "1,000 over a 10 price: the agent is down only Shipped's fee on the price's share");
  assert.equal(paybackOf(deed(10_000_000n, 4, 250_000n, seller), 10_000_000n, 0n).owe, 886_275n, "ruled unjudgeable by the council before the bond: the share after its fee");
});

test("a job ruled one that cannot be judged before the bond is paid back like a default settlement, and booked among the settlements", async () => {
  const w = await world();
  const now = Math.floor(Date.now() / 1000);
  deeds.set("84", { status: 4, ruling: 4, remainderBps: 909, balance: 10_000_000n });
  usdgHeld = 0n;
  const agent = agentIn(w, "1", { get: async () => ({ state: "partly_paid", escrow: "10000000", deadline: now - 60 }), owed: async () => "0" });
  const id = taskIn(w, "1", { product: "job", state: "awaiting_funds", jobId: "84", deadline: now - 60, bond: 1_000_000n });
  const settled: unknown[] = [];
  const first = workerIn(w, { run: async () => assert.fail("no run starts") }, { gas: { settled: (s) => void settled.push(s) } }).worker;
  await first.tick();
  assert.equal(w.store.tasks.get(id)!.state, "awaiting_funds", "the task waits until the client is paid back");
  assert.match(w.store.tasks.get(id)!.notice!, /The agent pays you back 0\.909 USDG as soon as it can\./);
  assert.deepEqual(first.jobAlerts().map((a) => a.key), [`made_good:${id}`]);
  const config = loadConfig({ ...DEV_PRICES, SA_DATA_DIR: w.dir, SA_PUBLIC_URL: "https://desk.test" });
  const book = w.books(agent.id);
  const paid = book.authorize(policyOf(config.caps, [], { bond: bondRule(config) }), agent.account.address, { kind: "refund", agentId: "1", scope: `task:${id}`, client, mark: null, product: null, skill: null, purpose: "Paid back to the client", chainId: 4663, asset: USDG, amount: 909_000n, to: client });
  book.sent(paid.seq, { tx: `0x${"84".repeat(32)}`, nonce: 0 });
  book.settle(paid.seq, `0x${"84".repeat(32)}`);
  await workerIn(w, { run: async () => assert.fail("no run starts") }, { gas: { settled: (s) => void settled.push(s) } }).worker.tick();
  const task = w.store.tasks.get(id)!;
  assert.deepEqual([task.state, task.outcome], ["refunded", "invalid"]);
  assert.match(task.error!, /^The reviewer ruled that the job cannot be judged before the agent posted its bond, .* The agent paid that part back to you, 0\.909 USDG, in 0x(84){32}/);
  assert.deepEqual(settled, [{ taskId: id, jobId: "84", price: 10_000_000n, bond: 0n, credit: 899_910n, bondBack: 0n, revenue: 0n, reviewerFee: 0n, registryFee: 0n, bondFee: 9_090n }]);
});

test("on silence the agent keeps its own bond and pays back what the split credits it beyond that, and the operator is alerted while it owes, bonded or not", async () => {
  const w = await world();
  const now = Math.floor(Date.now() / 1000);
  deeds.set("73", { status: 4, ruling: 6, remainderBps: 909, balance: 11_500_000n });
  usdgHeld = 0n;
  const agent = agentIn(w, "1", { get: async () => ({ state: "partly_paid", escrow: "11500000", deadline: now - 90_000 }), owed: async () => "0", evidence: async () => ({ tx: { hash: `0x${"11".repeat(32)}` } }) });
  const id = taskIn(w, "1", { product: "job", state: "working", jobId: "73", deadline: now - 90_000, bond: 1_000_000n });
  w.store.tasks.move(id, "working", "delivered", { report: "{}" });
  bondIn(w, agent, id);
  const { worker } = workerIn(w, stub([]).driver);
  await worker.tick();
  assert.equal(w.store.tasks.get(id)!.state, "delivered", "the task waits until the client is paid back");
  assert.match(w.store.tasks.get(id)!.notice!, /The agent pays you back 0\.044996 USDG as soon as it can\./, "the client paid 10.5: the agent's share of the 0.5 beyond price and bond, less Shipped's fee on it");
  assert.deepEqual(worker.jobAlerts().map((a) => a.key), [`made_good:${id}`], "a job the agent bonded raises the alert too");
});

test("on silence a job holding the price and the agent's bond pays nothing back", async () => {
  const w = await world();
  const now = Math.floor(Date.now() / 1000);
  deeds.set("74", { status: 4, ruling: 6, remainderBps: 909, balance: 11_000_000n });
  const agent = agentIn(w, "1", { get: async () => ({ state: "partly_paid", escrow: "11000000", deadline: now - 90_000 }), owed: async () => "0", evidence: async () => ({ tx: { hash: `0x${"11".repeat(32)}` } }) });
  const id = taskIn(w, "1", { product: "job", state: "working", jobId: "74", deadline: now - 90_000, bond: 1_000_000n });
  w.store.tasks.move(id, "working", "delivered", { report: "{}" });
  bondIn(w, agent, id);
  await workerIn(w, stub([]).driver).worker.tick();
  const task = w.store.tasks.get(id)!;
  assert.deepEqual([task.state, task.outcome, task.error], ["refunded", "silence", null]);
  assert.deepEqual(w.books(agent.id).payments((e) => e.kind === "refund"), []);
});

test("an agent without the ETH to give a job up sends nothing, books nothing and raises the funding alert", async () => {
  const w = await world();
  const now = Math.floor(Date.now() / 1000);
  ethHeld = 0n;
  try {
    const agent = agentIn(w, "1", { get: async () => ({ state: "awaiting_bond", escrow: "10000000", deadline: now + 600 }), concede: async () => assert.fail("nothing is sent without its gas") });
    const id = taskIn(w, "1", { product: "job", state: "awaiting_funds", jobId: "75", deadline: now + 600, bond: 1_000_000n });
    const { worker } = workerIn(w, { run: async () => assert.fail("no run starts") });
    await worker.tick();
    await workerIn(w, { run: async () => assert.fail("no run starts") }).worker.tick();
    assert.equal(w.store.tasks.get(id)!.state, "awaiting_funds", "the job is left for the silence rule once the window closes");
    assert.deepEqual(w.books(agent.id).payments(), []);
    assert.deepEqual(worker.jobAlerts().map((a) => [a.kind, a.key]), [["funding", `funding:job-gas:${agent.account.address}`]]);
  } finally {
    ethHeld = 10n ** 18n;
  }
});

test("a job that already holds its price and the bond's amount starts its work: the agent's own bond is booked from the chain, someone else's is not", async () => {
  const w = await world();
  const now = Math.floor(Date.now() / 1000);
  const full = { get: async () => ({ state: "in_progress", escrow: "11000000", deadline: now + 86_400 }), postBond: async () => assert.fail("nothing is posted twice"), concede: async () => assert.fail("a funded job is not given up") };
  const own = agentIn(w, "1", full);
  const other = agentIn(w, "2", full);
  const landed = taskIn(w, "1", { product: "job", state: "awaiting_funds", jobId: "76", deadline: now + 86_400, bond: 1_000_000n });
  const added = taskIn(w, "2", { product: "job", state: "awaiting_funds", jobId: "77", deadline: now + 86_400, bond: 1_000_000n });
  w.store.tasks.update(landed, { intent_block: 1 });
  bonds.set("76", { from: own.account.address, tx: `0x${"78".repeat(32)}` });
  const { worker } = workerIn(w, { run: async () => ({ text: "", stop: "aborted", refusal: null }) });
  await worker.tick();
  await worker.stop();
  for (const id of [landed, added]) assert.notEqual(w.store.tasks.get(id)!.state, "awaiting_funds", "the work starts");
  assert.deepEqual(w.books(own.id).payments((e) => e.kind === "bond").map((b) => [b.status, b.tx]), [["settled", `0x${"78".repeat(32)}`]]);
  assert.deepEqual(w.books(other.id).payments(), [], "a bond the agent did not post is not booked as its own");
});

test("a bond the ledger already settled moves its task on instead of settling it again", async () => {
  const w = await world();
  const now = Math.floor(Date.now() / 1000);
  const agent = agentIn(w, "1", { get: async () => ({ state: "in_progress", escrow: "11000000", deadline: now + 86_400 }), postBond: async () => assert.fail("nothing is posted twice") });
  const id = taskIn(w, "1", { product: "job", state: "awaiting_funds", jobId: "78", deadline: now + 86_400, bond: 1_000_000n });
  const seq = bondIn(w, agent, id);
  w.store.tasks.update(id, { intent_block: 1, bond_seq: seq });
  const { worker } = workerIn(w, { run: async () => ({ text: "", stop: "aborted", refusal: null }) });
  await worker.tick();
  await worker.stop();
  assert.notEqual(w.store.tasks.get(id)!.state, "awaiting_funds");
  assert.deepEqual(w.books(agent.id).payments((e) => e.kind === "bond").map((b) => b.status), ["settled"]);
});

test("a job its reviewer accepted before the bond was posted is recorded as paid", async () => {
  const w = await world();
  const now = Math.floor(Date.now() / 1000);
  deeds.set("79", { status: 4, ruling: 1, remainderBps: 10_000, balance: 10_000_000n });
  const agent = agentIn(w, "1", { get: async () => ({ state: "paid", escrow: "10000000", deadline: now + 86_400 }), owed: async () => "0" });
  const id = taskIn(w, "1", { product: "job", state: "awaiting_funds", jobId: "79", deadline: now + 86_400, bond: 1_000_000n });
  await workerIn(w, { run: async () => assert.fail("no run starts") }).worker.tick();
  assert.deepEqual([w.store.tasks.get(id)!.state, w.store.tasks.get(id)!.outcome], ["paid", "accepted"]);
  assert.deepEqual(w.books(agent.id).payments((e) => e.kind === "bond"), []);
});

test("a bond the chain refused is not tried again on the next poll, whatever becomes of the concession", async () => {
  const w = await world();
  const now = Math.floor(Date.now() / 1000);
  usdgHeld = 5_000_000n;
  let posts = 0;
  const agent = agentIn(w, "1", {
    get: async () => ({ state: "awaiting_bond", escrow: "10000000", deadline: now + 86_400 }),
    postBond: async () => {
      posts++;
      throw new CallsError("The contract refused this: TransferMismatch.", "TransferMismatch");
    },
    concede: async () => {
      throw new CallsError("Robinhood Chain did not answer on any RPC endpoint.", "rpc_unavailable");
    },
  });
  const id = taskIn(w, "1", { product: "job", state: "awaiting_funds", jobId: "80", deadline: now + 86_400, bond: 1_000_000n });
  for (let i = 0; i < 3; i++) await workerIn(w, { run: async () => assert.fail("no run starts") }).worker.tick();
  assert.equal(posts, 1);
  assert.deepEqual(w.books(agent.id).payments((e) => e.kind === "bond").map((b) => b.status), ["failed"], "one failed entry, never one a poll");
  assert.equal(w.store.tasks.get(id)!.state, "awaiting_funds");
});

test("a job settled at its default split returns the bond as float and books none of it as revenue", () => {
  const deed = (remainderBps: number, ruling: number, verifierFee = 0n) => ({ ruling, remainderBps, feeBps: 100, overturned: false, ruledBy: zeroAddress, balance: 11_000_000n, terms: { verifier: seller, backupVerifier: zeroAddress, verifierFee } });
  assert.deepEqual(payoutOf(deed(909, 6), 1_000_000n), { credit: 989_901n, bondBack: 989_901n, revenue: 0n, reviewerFee: 0n, registryFee: 0n, bondFee: 9_999n });
  assert.deepEqual(payoutOf(deed(10_000, 1), 1_000_000n), { credit: 10_890_000n, bondBack: 1_000_000n, revenue: 9_890_000n, reviewerFee: 0n, registryFee: 100_000n, bondFee: 10_000n }, "an accepted job is split as before");
  assert.deepEqual(payoutOf(deed(0, 2), 1_000_000n), { credit: 0n, bondBack: 0n, revenue: 0n, reviewerFee: 0n, registryFee: 0n, bondFee: 0n });
});

test("a run with no saved conversation does not start again after it spent, and does after a call at no charge alone", async () => {
  const started = async (amount: bigint) => {
    const w = await world();
    const config = loadConfig({ ...DEV_PRICES, SA_DATA_DIR: w.dir, SA_PUBLIC_URL: "https://desk.test" });
    const policy = policyOf(config.caps, [], { bond: bondRule(config) });
    const agent = agentIn(w, "1");
    const id = taskIn(w, "1");
    const client = getAddress(w.store.tasks.get(id)!.client);
    w.books(agent.id).authorize(policy, agent.account.address, { kind: "payment", agentId: "1", scope: `task:${id}`, client, mark: "earned", product: null, skill: null, purpose: "data", chainId: 4663, asset: USDG, amount, to: seller, ...(amount === 0n ? { zero: true } : {}) });
    let called = 0;
    await workerIn(w, { run: async () => (called++, { text: "", stop: "aborted", refusal: null }) }).worker.tick();
    return { called, error: w.store.tasks.get(id)!.error };
  };
  const spent = await started(1_000_000n);
  assert.equal(spent.called, 0);
  assert.match(spent.error ?? "", /stopped after it had spent, and there is no saved conversation/);
  assert.ok((await started(0n)).called > 0, "a call at no charge spent nothing: the run starts from its brief");
});

test("a restart between turns resumes the conversation, and the usage of every turn is metered", async () => {
  const w = await world();
  agentIn(w, "1");
  const id = taskIn(w, "1");
  const first = stub([use("toolu_note", "notes_write", { name: "plan", text: "step one" }), () => { throw new Anthropic.InternalServerError(500, undefined, "down", new Headers()); }]);
  await workerIn(w, first.driver).worker.tick();
  assert.equal(w.store.tasks.get(id)!.state, "working");

  const second = stub([deliverReply]);
  const { worker } = workerIn(w, second.driver);
  await worker.tick();
  assert.equal(w.store.tasks.get(id)!.state, "delivered");
  assert.deepEqual(second.requests[0]!.messages, first.requests[1]!.messages);
  const report = JSON.parse(w.store.tasks.get(id)!.report!) as { transcript: { type: string }[] };
  assert.equal(report.transcript.filter((l) => l.type === "brief").length, 1);
  assert.equal(report.transcript.filter((l) => l.type === "tool_call").length, 2);
  const usage = worker.usageFor(id);
  assert.deepEqual([usage.turns, usage.input, usage.cacheRead, usage.output], [2, 2_000, 8_000, 400]);
  assert.equal(usage.costUsd, ((2_000 * 4 + 8_000 * 0.2 + 400 * 20) / 1e6).toFixed(6));
  assert.equal(worker.usageForAgent("1", 0).turns, 2);
});

test("a turn whose usage cannot be metered fails the run with a plain reason, metered at a bound on what its request could use", async () => {
  const w = await world();
  agentIn(w, "1");
  const id = taskIn(w, "1");
  const odd = stub([{ ...use("toolu_note", "notes_write", { name: "plan", text: "step one" }), usage: { input_tokens: 1_000, output_tokens: -200, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, cache_creation: null, server_tool_use: null, iterations: null } }]);
  const { worker } = workerIn(w, odd.driver);
  await worker.tick();
  const task = w.store.tasks.get(id)!;
  assert.equal(task.state, "failed");
  assert.equal(task.error, "The run stopped because the model service reported usage the desk could not measure. Nothing was delivered.");
  assert.equal(odd.requests.length, 1, "no turn after it");
  // A commissioned run has no server tools: one step and the compaction step, each reading the compaction trigger
  // (more than the request's bytes) and writing all of max_tokens.
  const output = odd.requests[0]!.max_tokens;
  const usage = worker.usageFor(id);
  assert.deepEqual([usage.turns, usage.input, usage.cacheRead, usage.output, usage.costNanos], [1, 2 * 150_000, 0, 2 * output, 2 * (150_000 * 16 + output * 40) * 1000]);
});

test("the reason a client reads for a run stopped on usage the desk could not count leaves the money to where each product says it", () => {
  const measured = "The run stopped because the model service reported usage the desk could not measure.";
  const saved = "The run stopped because the desk could not read its own record of what the run had used.";
  // A paid run: the desk adds its refund line, with the amount and the wallet it goes back to. A job: its notice says
  // where giving it up stands. A seat's message: nothing is refunded, and a turn charged at an estimate is not billed.
  assert.equal(unmeasured({ product: "run", parent: null }, "unmetered"), `${measured} Nothing was delivered.`);
  assert.equal(unmeasured({ product: "job", parent: null }, "unmetered"), `${measured} Nothing was delivered.`);
  assert.equal(unmeasured({ product: "seat", parent: "seat-task" }, "unmetered"), `${measured} Nothing was delivered, and the usage it could not measure is not billed to your seat.`);
  for (const task of [{ product: "run" as const, parent: null }, { product: "job" as const, parent: null }, { product: "seat" as const, parent: "seat-task" }]) assert.equal(unmeasured(task, "unreadable"), `${saved} Nothing was delivered.`, `${task.product}: no estimate was charged`);
});

test("a job stopped on usage the desk could not measure is given up, and its client is told so by the job's notice", async () => {
  const w = await world();
  const now = Math.floor(Date.now() / 1000);
  const conceded_: string[] = [];
  agentIn(w, "1", { get: async () => holding(now), concede: async (jobId: string) => (conceded_.push(jobId), deeds.set(jobId, concededAt(0n))) });
  const id = taskIn(w, "1", { product: "job", jobId: "46", deadline: now + 86_400, bond: 1_000_000n });
  const odd = stub([{ ...use("toolu_note", "notes_write", { name: "plan", text: "step one" }), usage: { input_tokens: 1_000, output_tokens: -200, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, cache_creation: null, server_tool_use: null, iterations: null } }]);
  const { worker } = workerIn(w, odd.driver);
  await worker.tick();
  due_(w, id);
  await worker.tick();
  deeds.delete("46");
  const task = w.store.tasks.get(id)!;
  assert.deepEqual([task.state, task.error, task.outcome, task.notice], ["failed", unmeasured(task, "unmetered"), "conceded", conceded(11_000_000n, 10_000_000n, 1_000_000n)]);
  assert.deepEqual(conceded_, ["46"]);
});

test("a restart in the middle of a payment tells the model what the chain says, and never pays again", async () => {
  const w = await world();
  agentIn(w, "1");
  const id = taskIn(w, "1");
  let paidRequests = 0;
  let nonce = "";
  const transport = async (request: Request) => {
    const header = request.headers.get("PAYMENT-SIGNATURE");
    if (!header) {
      const accepts = [{ scheme: "exact", network: "eip155:4663", asset: USDG, amount: "1500000", payTo: seller, maxTimeoutSeconds: 300, extra: { name: "Global Dollar", version: "1" } }];
      return new Response("{}", { status: 402, headers: { "PAYMENT-REQUIRED": encodePaymentRequiredHeader({ x402Version: 2, resource: { url: request.url, description: "", mimeType: "" }, accepts } as never) } });
    }
    paidRequests++;
    nonce = (JSON.parse(Buffer.from(header, "base64").toString()) as { payload: { authorization: { nonce: string } } }).payload.authorization.nonce;
    return new Promise<Response>(() => {});
  };
  const net = () => guard({ resolve: async () => [{ address: "93.184.216.34", family: 4 }], transport });
  const skills: SkillSource = () => ({ prompt: "", active: [shopSkill] });
  const first = stub([use("toolu_pay", "http_request", { url: "https://api.shop.test/data", purpose: "The data the brief needs", skill: "shop" })]);
  void workerIn(w, first.driver, { skills, net }).worker.tick();
  const book = w.books("1");
  await until(() => book.payments().some((p) => p.status === "sent"));
  // The process dies here: the seller has the signed payment, the model never saw a result.
  w.used.add(nonce.toLowerCase());

  const second = stub([deliverReply]);
  await workerIn(w, second.driver, { skills, net }).worker.tick();
  assert.equal(paidRequests, 1);
  const told = (second.requests[0]!.messages.at(-1) as { content: { tool_use_id: string; content: string }[] }).content[0]!;
  assert.equal(told.tool_use_id, "toolu_pay");
  assert.match(told.content, /"interrupted":true.*"status":"settled"/);
  assert.equal(w.store.tasks.get(id)!.state, "delivered");
  const report = JSON.parse(w.store.tasks.get(id)!.report!) as { deliverable: { payments: { status: string; amount: string; chainId: number; via: string | null }[] } };
  assert.deepEqual(report.deliverable.payments.map((p) => [p.status, p.amount]), [["settled", "1500000"]]);
  assert.deepEqual(report.deliverable.payments.map((p) => [p.chainId, p.via]), [[4663, null]], "each payment names its chain, and the card wallet when one paid");
});

test("a restart after the delivery and before the report is stored finishes the report without the model", async () => {
  const w = await world();
  agentIn(w, "1");
  const id = taskIn(w, "1");
  const broken = { ...w.enclave, attest: async () => Promise.reject(new Error("power cut")) };
  const first = stub([deliverReply]);
  await workerIn(w, first.driver, { enclave: broken }).worker.tick();
  const task = w.store.tasks.get(id)!;
  assert.equal(task.state, "working");
  const fixed = JSON.parse(task.deliverable!) as { deliveredAt: number };

  const second = stub([]);
  const hooks: string[] = [];
  const again = workerIn(w, second.driver, { hooks: { delivered: async (t) => void hooks.push(t.id) } });
  await again.worker.tick();
  assert.equal(second.requests.length, 0, "the model is not asked again");
  const done = w.store.tasks.get(id)!;
  assert.equal(done.state, "delivered");
  const report = JSON.parse(done.report!) as { deliverable: { deliveredAt: number }; transcript: { type: string }[] };
  assert.equal(report.deliverable.deliveredAt, fixed.deliveredAt);
  assert.equal(report.transcript.filter((l) => l.type === "deliver").length, 1);
  assert.deepEqual(hooks, [id]);
  const lines = readFileSync(join(w.dir, "transcripts", `${id}.jsonl`), "utf8").trim().split("\n");
  assert.equal(lines.filter((l) => l.includes('"type":"deliver"')).length, 1);
});

test("a job delivered in two steps keeps a random salt in its report for step one's hashes; a run's report has none", async () => {
  const w = await world();
  agentIn(w, "1", { get: async () => ({ state: "in_review" }), evidence: async () => ({ tx: { hash: `0x${"22".repeat(32)}` } }) });
  const job = taskIn(w, "1", { product: "job", format: "shipped-agents/terms/v2", jobId: "12", deadline: Math.floor(Date.now() / 1000) + 86_400 });
  await workerIn(w, stub([deliverReply]).driver).worker.tick();
  const salt = (JSON.parse(w.store.tasks.get(job)!.report!) as { salt?: string }).salt;
  assert.match(salt ?? "", /^0x[0-9a-f]{64}$/);
  const run = taskIn(w, "1", { product: "run" });
  await workerIn(w, stub([deliverReply]).driver).worker.tick();
  assert.equal(w.store.tasks.get(run)!.state, "delivered");
  assert.ok(!("salt" in JSON.parse(w.store.tasks.get(run)!.report!)), "a run is delivered whole, with no step one to salt");
});

test("evidence that failed to post after the report is posted on the next pass, and the hook runs once", async () => {
  const w = await world();
  let fails = 1;
  const posted: string[] = [];
  agentIn(w, "1", { get: async () => ({ state: "in_review" }), evidence: async (_id: string, uri: string) => (fails-- > 0 ? Promise.reject(new Error("rpc down")) : (posted.push(uri), { tx: { hash: `0x${"22".repeat(32)}` } })) });
  const id = taskIn(w, "1", { product: "job", jobId: "9", deadline: Math.floor(Date.now() / 1000) + 86_400 });
  const hooks: string[] = [];
  const { worker } = workerIn(w, stub([deliverReply]).driver, { hooks: { delivered: async (t) => void hooks.push(t.id) } });
  await worker.tick();
  assert.equal(w.store.tasks.get(id)!.state, "delivered");
  assert.deepEqual(posted, []);
  await worker.tick();
  assert.deepEqual(posted, [], "a failed step waits out its backoff");
  const later = workerIn(w, stub([]).driver, { hooks: { delivered: async (t) => void hooks.push(t.id) } }).worker;
  await later.tick();
  await later.tick();
  assert.deepEqual(posted, [`https://desk.test/v1/tasks/${id}/report`]);
  assert.deepEqual(hooks, [id]);
});

test("no delivery fails the task, and a job is conceded once", async () => {
  const w = await world();
  const conceded: string[] = [];
  // The registry is read before a concede is sent, so a job it already shows settled is never conceded again; this one
  // is final at once.
  agentIn(w, "1", { get: async () => holding(Math.floor(Date.now() / 1000)), concede: async (jobId: string) => (conceded.push(jobId), deeds.set(jobId, concededAt(0n))) });
  const job = taskIn(w, "1", { product: "job", jobId: "5", deadline: Math.floor(Date.now() / 1000) + 86_400 });
  const run = taskIn(w, "1");
  const failed: string[] = [];
  const idle: Driver = { run: async () => ({ text: "", stop: "end_turn", refusal: null }) };
  const { worker } = workerIn(w, idle, { hooks: { failed: async (t, reason) => void failed.push(`${t.id}:${reason}`) } });
  await worker.tick();
  due_(w, job);
  await worker.tick();
  deeds.delete("5");
  assert.deepEqual([w.store.tasks.get(job)!.state, w.store.tasks.get(run)!.state], ["failed", "failed"]);
  assert.deepEqual(conceded, ["5"]);
  assert.equal(w.store.tasks.get(job)!.outcome, "conceded", "a concede is recorded as one, not as a rejection");
  assert.equal(w.store.tasks.get(run)!.outcome, null);
  assert.equal(failed.length, 2);
  assert.match(failed[0]!, /stopped without delivering/);
  const last = readFileSync(join(w.dir, "transcripts", `${job}.jsonl`), "utf8").trim().split("\n").at(-1)!;
  assert.match(last, /"type":"end".*"stop":"failed"|"stop":"failed".*"type":"end"/);
});

test("a run's stored readings are deleted once its report is built", async () => {
  const w = await world();
  agentIn(w, "1");
  const id = taskIn(w, "1", { product: "run", brief: "Make a first paid call." });
  const runs = openRuns(w.store.db, w.enclave.sealer, { publicUrl: "https://desk.test" });
  runs.startReading(id, deliveryHash({ summary: "earlier" }));
  assert.equal(runs.readings(id), 1);
  await workerIn(w, { run: async (run) => (await deliverIn(run), { text: "", stop: "delivered", refusal: null }) }, { checkReports: false }).worker.tick();
  assert.equal(w.store.tasks.get(id)!.state, "delivered");
  assert.equal(runs.readings(id), 0);
});

test("a commissioned run whose report is checked is told to wrap up earlier, by the time its checks take", async () => {
  const wrapUp = async (product: "run" | "job", extra: { checkReports?: boolean; reportReadings?: number } = {}) => {
    const w = await world();
    agentIn(w, "1");
    taskIn(w, "1", product === "job" ? { product, jobId: "8", deadline: Math.floor(Date.now() / 1000) + 86_400 } : { product });
    let limits: RunLimits | undefined;
    await workerIn(w, { run: async (run) => ((limits = run.limits), { text: "", stop: "aborted", refusal: null }) }, extra).worker.tick();
    return limits!.wrapUpAt - Math.floor(limits!.startedAt + (limits!.cutoff - limits!.startedAt) * 0.8);
  };
  assert.equal(await wrapUp("run"), -120, "one rewrite turn");
  assert.equal(await wrapUp("run", { reportReadings: 2 }), -420, "and two readings at their limit");
  assert.equal(await wrapUp("run", { checkReports: false }), 0, "a report nothing checks keeps the usual wrap-up");
  assert.equal(await wrapUp("job", { reportReadings: 2 }), 0, "a job's report goes to its reviewer, unchecked");
});

test("a report first delivered too late to be rewritten and checked again is taken at once, as a second attempt is", async () => {
  const unbacked = { summary: "GET https://docs.product.test/pricing answered 200 with the price.", body: "# Steps", stuck: [] };
  // The model ignores the wrap-up and first delivers some seconds before the cutoff; the report does not hold.
  const deliverAt = async (beforeCutoff: number) => {
    const w = await world();
    agentIn(w, "1");
    const id = taskIn(w, "1", { product: "run", brief: "Make a first paid call." });
    let t = 1_800_000_000;
    const errors: string[] = [];
    const driver: Driver = {
      async run(run) {
        t = run.limits!.cutoff - beforeCutoff;
        try {
          await run.tools.find((x) => x.name === "deliver")!.run(unbacked as never, { id: "toolu_late" });
        } catch (error) {
          errors.push((error as { code?: string }).code ?? "failed");
        }
        return { text: "", stop: errors.length ? "deadline" : "delivered", refusal: null };
      },
    };
    await workerIn(w, driver, { clock: () => t }).worker.tick();
    return { state: w.store.tasks.get(id)!.state, errors };
  };
  assert.deepEqual(await deliverAt(90), { state: "delivered", errors: [] }, "90 s before the cutoff there is no time for a rewrite: taken, its problems listed beside it");
  assert.deepEqual((await deliverAt(181)).errors, ["report_not_backed"], "with a rewrite's time and the margin left, it goes back once");
});

test("a report written on the final call to deliver still gets its one send-back, with readings off and with two", async () => {
  const unbacked = { summary: "GET https://docs.product.test/pricing answered 200 with the price.", body: "# Steps", stuck: [] };
  const onTheNotice = async (reportReadings: number) => {
    const w = await world();
    agentIn(w, "1");
    taskIn(w, "1", { product: "run", brief: "Make a first paid call." });
    let t = 1_800_000_000;
    const errors: string[] = [];
    const driver: Driver = {
      async run(run) {
        // The final call to deliver comes, and the report takes 100 seconds to write.
        t = run.limits!.finalAt! + 100;
        try {
          await run.tools.find((x) => x.name === "deliver")!.run(unbacked as never, { id: "toolu_final" });
        } catch (error) {
          errors.push((error as { code?: string }).code ?? "failed");
        }
        return { text: "", stop: "aborted", refusal: null };
      },
    };
    await workerIn(w, driver, { clock: () => t, reportReadings }).worker.tick();
    return errors;
  };
  assert.deepEqual(await onTheNotice(0), ["report_not_backed"]);
  assert.deepEqual(await onTheNotice(2), ["report_not_backed"]);
});

test("with report checks on, the longest run leaves the least work and the checks' time, and a run that would start with less is not started", async () => {
  const w = await world();
  agentIn(w, "1");
  assert.throws(() => workerIn(w, { run: async () => ({ text: "", stop: "aborted", refusal: null }) }, { env: { SA_TASK_MAX_SECONDS: "400" } }), /SA_TASK_MAX_SECONDS is 400, and with report checks on a commissioned run needs at least 420: 300 seconds to work and 120 to check its report before it is taken\./);
  assert.doesNotThrow(() => workerIn(w, { run: async () => ({ text: "", stop: "aborted", refusal: null }) }, { env: { SA_TASK_MAX_SECONDS: "400" }, checkReports: false }));
  const t = 1_800_000_000;
  const late = taskIn(w, "1", { product: "run", deadline: t + 900 + 400 });
  let called = 0;
  await workerIn(w, { run: async () => (called++, { text: "", stop: "aborted", refusal: null }) }, { clock: () => t }).worker.tick();
  assert.equal(called, 0);
  assert.match(w.store.tasks.get(late)!.error ?? "", /could not start with the 7 minutes it needs before its deadline: 5 to work and 2 to check its report/);
});

test("a job whose cutoff has passed is given up without calling the model", async () => {
  const w = await world();
  const conceded: string[] = [];
  agentIn(w, "1", { get: async () => holding(Math.floor(Date.now() / 1000)), concede: async (jobId: string) => void conceded.push(jobId) });
  const id = taskIn(w, "1", { product: "job", jobId: "6", deadline: Math.floor(Date.now() / 1000) + 300 });
  let called = 0;
  const { worker } = workerIn(w, { run: async () => (called++, { text: "", stop: "end_turn", refusal: null }) });
  await worker.tick();
  assert.equal(called, 0);
  assert.equal(w.store.tasks.get(id)!.state, "failed");
  assert.match(w.store.tasks.get(id)!.error!, /time ran out/);
  assert.deepEqual(conceded, ["6"]);
});

test("a run whose deadline has passed is given up without calling the model, and its payment goes back", async () => {
  const w = await world();
  agentIn(w, "1");
  const late = taskIn(w, "1", { product: "run", deadline: Math.floor(Date.now() / 1000) + 300 });
  const failed: string[] = [];
  let called = 0;
  const { worker } = workerIn(w, { run: async () => (called++, { text: "", stop: "end_turn", refusal: null }) }, { hooks: { failed: async (t: TaskRow) => void failed.push(t.id) } });
  await worker.tick();
  assert.equal(called, 0);
  assert.equal(w.store.tasks.get(late)!.state, "failed");
  assert.match(w.store.tasks.get(late)!.error!, /time ran out/);
  assert.deepEqual(failed, [late], "the failed hook refunds the run");
});

test("a run that keeps failing is resumed with backoff and given up after its attempts", async () => {
  const w = await world();
  agentIn(w, "1");
  const id = taskIn(w, "1");
  const broken: Driver = { run: async () => Promise.reject(new Error("API down")) };
  const { worker, logs } = workerIn(w, broken);
  await worker.tick();
  await worker.tick();
  assert.equal(w.store.tasks.get(id)!.state, "working", "the second pass waits for the backoff");
  assert.deepEqual(logs.filter((l) => l.includes("API down")), [`warn task ${id}: API down`], "a failed step is a warning");
  for (let i = 0; i < 2; i++) await workerIn(w, broken).worker.tick();
  assert.equal(w.store.tasks.get(id)!.state, "failed");
  assert.match(w.store.tasks.get(id)!.error!, /failed 3 times/);
});

test("a run waits while the desk's model keys are out of credit, loses no try to it, and goes on once a key is back", async () => {
  const w = await world();
  agentIn(w, "1");
  const id = taskIn(w, "1");
  let out = false;
  const keys = { out: () => out };
  let tried = 0;
  const dry: Driver = {
    run: async () => {
      tried++;
      out = true;
      throw new ModelKeysOut();
    },
  };
  for (let i = 0; i < 4; i++) await workerIn(w, dry, { modelKeys: keys }).worker.tick();
  assert.equal(tried, 1, "no run starts while no key has credit");
  // An answer that never came holds the run too, and it is tried again as the operator's alert says.
  const unsure: Driver = { run: async () => (tried++, Promise.reject(new ModelKeysOut("unconfirmed"))) };
  const real = Date.now;
  try {
    const { worker } = workerIn(w, unsure, { modelKeys: { out: () => false } });
    await worker.tick();
    const at = real();
    Date.now = () => at + (KEYS_RETRY - 1) * 1000;
    await worker.tick();
    assert.equal(tried, 2, "not before");
    Date.now = () => at + KEYS_RETRY * 1000;
    await worker.tick();
    assert.equal(tried, 3, "and on time");
  } finally {
    Date.now = real;
  }
  assert.equal(w.store.tasks.get(id)!.state, "working");
  // Two ordinary failures after it: had the wait counted, the second would have been the run's third and last try.
  out = false;
  const broken: Driver = { run: async () => Promise.reject(new Error("API down")) };
  for (let i = 0; i < 2; i++) await workerIn(w, broken, { modelKeys: keys }).worker.tick();
  assert.equal(w.store.tasks.get(id)!.state, "working", "the wait lost no try");
  await workerIn(w, keeping().driver, { modelKeys: keys }).worker.tick();
  assert.equal(w.store.tasks.get(id)!.state, "delivered");
});

test("while the desk's model keys are out of credit, a run on its client's own key goes on and one on the desk's waits", async () => {
  const w = await world();
  for (const n of ["1", "2", "3"]) agentIn(w, n);
  const desk = taskIn(w, "1");
  const own = taskIn(w, "2", { ownKey: true });
  const keys = openModelKeys(w.dir, w.enclave.sealer);
  keys.put(quoteKey(w, own), OWN_KEY);
  const model = onClientKey(() => ({ ...deliverReply }));
  let out = true;
  const start = () => workerIn(w, keeping().driver, { modelKeys: { out: () => out }, clientKeys: keys, keyed: model.keyed }).worker.tick();
  await start();
  assert.deepEqual([w.store.tasks.get(own)!.state, w.store.tasks.get(desk)!.state], ["delivered", "working"]);
  assert.deepEqual(model.seen, [OWN_KEY]);
  assert.deepEqual([openUsage(w.store.db).usageFor(own, "client").turns, openUsage(w.store.db).usageFor(own, "desk").turns], [1, 0]);
  out = false;
  await start();
  assert.equal(w.store.tasks.get(desk)!.state, "delivered");
});

test("a report written on its client's key waits for a desk key to read it, and the agent asks nothing more of the client's key meanwhile", async () => {
  const w = await world();
  agentIn(w, "1");
  const id = taskIn(w, "1", { brief: "Make a first paid call.", ownKey: true });
  const keys = openModelKeys(w.dir, w.enclave.sealer);
  keys.put(quoteKey(w, id), OWN_KEY);
  let out = false;
  const passing = readerOf(() => ({ statements: [], parts: [], result: { matches: true, why: null } }));
  const reader: MessagesApi = {
    stream(params, options) {
      if (reads++ > 0) return passing.stream(params, options);
      out = true;
      return { finalMessage: async () => Promise.reject(new ModelKeysOut()) } as never;
    },
  };
  let reads = 0;
  const model = onClientKey((_key, turn) => ({ ...use(`toolu_${turn}`, "deliver", backed) }));
  const keyed = (key: () => string | null): Driver => {
    const driver = model.keyed(key);
    return { run: (run) => (readStart(run), driver.run(run)) };
  };
  const start = () => workerIn(w, stub([]).driver, { env: { SA_RUN_REPORT: "1", SA_REPORT_READING: "1" }, reader, modelKeys: { out: () => out }, clientKeys: keys, keyed }).worker;
  const worker = start();
  for (let i = 0; i < 4; i++) await worker.tick();
  assert.equal(model.seen.length, 1, "one request, however long the desk is out of keys");
  assert.equal(w.store.tasks.get(id)!.state, "working", "not delivered unread, and not failed");
  out = false;
  await start().tick();
  assert.equal(model.seen.length, 1, "once a key is back the same delivery goes on, at no cost to the client");
  assert.equal(w.store.tasks.get(id)!.state, "delivered");
  assert.equal((JSON.parse(w.store.tasks.get(id)!.report!) as { deliverable: Taken }).deliverable.run.check.reading!.outcome, "passed");
});

test("a client's limited key never holds a worker: the desk's other work starts while its run waits, and the run goes on after", async () => {
  const w = await world();
  for (const n of ["1", "2"]) agentIn(w, n);
  const own = taskIn(w, "1", { ownKey: true });
  const keys = openModelKeys(w.dir, w.enclave.sealer);
  keys.put(quoteKey(w, own), OWN_KEY);
  let busy = 1;
  const model = onClientKey(() => {
    if (busy-- > 0) throw Anthropic.APIError.generate(429, { type: "error", error: { type: "rate_limit_error", message: "busy" } }, "busy", new Headers({ "retry-after": "1" }));
    return { ...deliverReply };
  });
  const { worker } = workerIn(w, keeping().driver, { workers: 1, clientKeys: keys, keyed: model.keyed });
  await worker.tick();
  const desk = taskIn(w, "2");
  await worker.tick();
  assert.deepEqual([w.store.tasks.get(own)!.state, w.store.tasks.get(desk)!.state], ["working", "delivered"], "with one worker in all");
  assert.equal(model.seen.length, 1);
  await new Promise((resolve) => setTimeout(resolve, 1_050));
  await worker.tick();
  await worker.stop();
  assert.equal(w.store.tasks.get(own)!.state, "delivered");
});

test("a bonded job whose client's key runs out of credit is delivered as stopped, never conceded, and nothing that goes on the registry says why", async () => {
  const LOW = "Your credit balance is too low to access the Anthropic API. Please go to Plans & Billing to upgrade or purchase credits.";
  for (const refusal of [[400, "invalid_request_error", LOW], [403, "permission_error", "No."], [404, "not_found_error", "model"]] as const) {
    const w = await world();
    const conceded: string[] = [];
    agentIn(w, "1", { get: async () => ({ state: "in_review" }), evidence: async () => ({ tx: { hash: `0x${"22".repeat(32)}` } }), concede: async (jobId: string) => void conceded.push(jobId) });
    const id = taskIn(w, "1", { product: "job", jobId: "46", deadline: Math.floor(Date.now() / 1000) + 86_400, ownKey: true });
    const keys = openModelKeys(w.dir, w.enclave.sealer);
    keys.put(quoteKey(w, id), OWN_KEY);
    const model = onClientKey(() => {
      throw Anthropic.APIError.generate(refusal[0], { type: "error", error: { type: refusal[1], message: refusal[2] } }, refusal[2], new Headers());
    });
    const { worker } = workerIn(w, stub([]).driver, { clientKeys: keys, keyed: model.keyed, env: { SA_TASK_MODEL_CAP: "9", SA_REPORT_READING: "0", SA_REPORT_EDIT: "0" } });
    await worker.tick();
    const task = w.store.tasks.get(id)!;
    assert.deepEqual([task.state, conceded], ["delivered", []], String(refusal[0]));
    const { deliverable } = JSON.parse(task.report!) as { deliverable: { summary: string; stuck: string[]; body: string } };
    assert.deepEqual([deliverable.summary, deliverable.stuck], ["The agent stopped before the work was finished.", ["The agent stopped before the work was finished."]], "what the public evidence carries");
    assert.doesNotMatch(task.report!, /credit|billing|Anthropic|API key|model key|model access|refused|limit(ed|ing)/i);
    assert.equal(keys.stopOf(quoteKey(w, id)), "refused");
    assert.equal(openUsage(w.store.db).consumedFor(id), 0, "its hold is let go");
  }
});

test("a key the desk lost is not one the client removed: the hire waits a day for another, says so, and goes on with the time it had", async () => {
  const w = await world();
  agentIn(w, "1");
  let t = 1_800_000_000;
  const id = taskIn(w, "1", { ownKey: true });
  const keys = openModelKeys(w.dir, w.enclave.sealer, { now: () => t });
  keys.put(quoteKey(w, id), OWN_KEY);
  const left: number[] = [];
  let work: (run: Run) => ReturnType<Driver["run"]> = async (run) => {
    run.checkpoint!.save({ version: 1, messages: [], started: [], results: {}, turns: 1, input: 0, output: 0, notices: [], finalTurns: 0, startedAt: run.limits!.startedAt });
    return { text: "", stop: "aborted", refusal: null };
  };
  const keyed = (): Driver => ({ run: (run) => (left.push(run.limits!.cutoff - t), work(run)) });
  const start = () => workerIn(w, stub([]).driver, { clock: () => t, clientKeys: keys, keyed }).worker.tick();
  await start();
  // The desk is restored: the store comes back, and no client's key does.
  rmSync(join(w.dir, "model-keys"), { recursive: true });
  t += 600;
  await start();
  t += 80_000;
  await start();
  assert.equal(left.length, 1, "no run starts while it waits");
  assert.equal(w.store.tasks.get(id)!.state, "working");
  assert.equal(w.store.tasks.get(id)!.notice, null, "nothing about it on the task anyone can read");
  keys.put(quoteKey(w, id), NEXT_KEY);
  await start();
  assert.deepEqual(left, [7_200, 6_600], "the wait is not the run's time");

  // Lost again and never given: after a day the run ends, and the payment goes back.
  rmSync(join(w.dir, "model-keys"), { recursive: true });
  await start();
  t += 86_401;
  work = async () => Promise.reject(new ClientKeyError("removed"));
  await start();
  assert.deepEqual([w.store.tasks.get(id)!.state, w.store.tasks.get(id)!.error], ["failed", KEY_STOPPED], "as any stopped run, naming no key");
  assert.equal(keys.stopOf(quoteKey(w, id)), "missing", "why is kept for the client's own read");
});

test("a job waits for a lost key no longer than its deadline lets it still be delivered as stopped", async () => {
  const w = await world();
  let t = Math.floor(Date.now() / 1000);
  agentIn(w, "1", { get: async () => ({ state: "in_review" }), evidence: async () => ({ tx: { hash: `0x${"22".repeat(32)}` } }) });
  const id = taskIn(w, "1", { product: "job", jobId: "47", deadline: t + 6_000, ownKey: true });
  const keys = openModelKeys(w.dir, w.enclave.sealer, { now: () => t });
  const model = onClientKey(() => assert.fail("no request without a key"));
  const start = () => workerIn(w, stub([]).driver, { clock: () => t, clientKeys: keys, keyed: model.keyed }).worker.tick();
  await start();
  t += 4_400;
  await start();
  assert.equal(w.store.tasks.get(id)!.state, "working");
  t += 200;
  await start();
  assert.equal(w.store.tasks.get(id)!.state, "delivered");
  const { deliverable } = JSON.parse(w.store.tasks.get(id)!.report!) as { deliverable: { summary: string; body: string; stuck: string[] } };
  assert.deepEqual([deliverable.summary, deliverable.stuck], [KEY_STOPPED, [KEY_STOPPED]]);
  assert.doesNotMatch(w.store.tasks.get(id)!.report!, /model key|model access|restore|lost|Anthropic|credit/i, "the report, which the registry's evidence follows, names no key");
  assert.equal(keys.stopOf(quoteKey(w, id)), "missing");
});

test("a message at work keeps its seat's key until it ends, though nobody holds the seat any more", async () => {
  const w = await world();
  const agent = agentIn(w, "1");
  const keys = openModelKeys(w.dir, w.enclave.sealer);
  const id = taskIn(w, "1", { ownKey: true });
  keys.put(quoteKey(w, id), OWN_KEY);
  keys.put({ kind: "seat", id: agent.row.agent_id }, OWN_KEY);
  let finish = () => {};
  const gate = new Promise<void>((resolve) => (finish = resolve));
  const keyed = (): Driver => ({ run: async () => (await gate, { text: "", stop: "aborted", refusal: null }) });
  // A worker sweeps on its first pass.
  const first = workerIn(w, stub([]).driver, { clientKeys: keys, keyed }).worker.tick();
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.deepEqual(keys.held("seat"), ["1"]);
  finish();
  await first;
  w.store.tasks.move(id, "working", "failed", { error: "Over." });
  await workerIn(w, stub([]).driver, { clientKeys: keys, keyed }).worker.tick();
  assert.deepEqual(keys.held("seat"), []);
});

test("a job on its client's own key works within the desk's cap whatever its price, counted as the client's use", async () => {
  // A share that leaves a 12 USDG job 4.80 of model use, under the cap of 9.
  const env = { SA_TASK_MODEL_CAP: "9", SA_TASK_MODEL_SHARE_BPS: "4000", SA_PRICE_JOB_MIN: "12", SA_PRICE_JOB_MAX: "900", SA_REPORT_READING: "0", SA_REPORT_EDIT: "0" };
  const w = await world();
  agentIn(w, "1", { get: async () => ({ state: "in_review" }), evidence: async () => ({ tx: { hash: `0x${"22".repeat(32)}` } }) });
  const id = taskIn(w, "1", { product: "job", jobId: "45", deadline: Math.floor(Date.now() / 1000) + 86_400, ownKey: true });
  const keys = openModelKeys(w.dir, w.enclave.sealer);
  keys.put(quoteKey(w, id), OWN_KEY);
  const model = onClientKey(() => ({ ...deliverReply }));
  const totals: (number | undefined)[] = [];
  const keyed = (key: () => string | null): Driver => ({ run: (run) => (totals.push(run.limits!.budget!.total), model.keyed(key).run(run)) });
  await workerIn(w, stub([]).driver, { clientKeys: keys, keyed, env }).worker.tick();
  assert.deepEqual(totals, [9_000_000_000]);
  assert.equal(w.store.tasks.get(id)!.state, "delivered");
  const used = openUsage(w.store.db);
  assert.deepEqual([used.usageFor(id, "client").turns, used.usageFor(id, "desk").turns], [1, 0]);
  assert.equal(used.consumedFor(id), used.usageFor(id).costNanos, "nothing is left held");


});

test("a transcript whose last line a crash cut short is cut back to its last whole line, and the run resumes", async () => {
  const w = await world();
  agentIn(w, "1");
  const id = taskIn(w, "1");
  const path = join(w.dir, "transcripts", `${id}.jsonl`);
  openTranscript(path).add({ type: "brief", text: "Do the work for this brief." });
  appendFileSync(path, '{"type":"tool_call","id":"toolu_1","na');
  const { worker, logs } = workerIn(w, keeping().driver);
  await worker.tick();
  const task = w.store.tasks.get(id)!;
  assert.equal(task.state, "delivered");
  const lines = (JSON.parse(task.report!) as { transcript: { type: string }[] }).transcript;
  assert.deepEqual(lines.map((l) => l.type), ["brief", "deliver"]);
  assert.equal(verifyLines(lines as never), null);
  assert.ok(logs.some((l) => /^warn task .*dropped a torn final line of \d+ bytes/.test(l)));
});

test("a task whose transcript is damaged before its last line still concedes its job and refunds its run when it fails", async () => {
  const w = await world();
  const conceded: string[] = [];
  agentIn(w, "1", { get: async () => holding(Math.floor(Date.now() / 1000)), concede: async (jobId: string) => void conceded.push(jobId) });
  agentIn(w, "2");
  const job = taskIn(w, "1", { product: "job", jobId: "5", deadline: Math.floor(Date.now() / 1000) + 86_400 });
  const run = taskIn(w, "2");
  for (const id of [job, run]) {
    mkdirSync(join(w.dir, "transcripts"), { recursive: true });
    writeFileSync(join(w.dir, "transcripts", `${id}.jsonl`), '{"type":"brief"\n{"type":"model","text":"x"}\n');
  }
  const failed: string[] = [];
  const hooks = { failed: async (t: TaskRow) => void failed.push(t.id) };
  for (let i = 0; i < 3; i++) await workerIn(w, keeping().driver, { hooks }).worker.tick();
  assert.deepEqual([w.store.tasks.get(job)!.state, w.store.tasks.get(run)!.state], ["failed", "failed"]);
  assert.deepEqual(conceded, ["5"]);
  assert.deepEqual(failed.sort(), [job, run].sort());
  assert.match(w.store.tasks.get(run)!.error!, /unreadable line at 0/);
});

test("an interim evidence document is kept with the hash posted for it", async () => {
  const w = await world();
  const posted: [string, Hash][] = [];
  agentIn(w, "1", { get: async () => ({ state: "in_progress" }), evidence: async (_id: string, uri: string, hash: Hash) => (posted.push([uri, hash]), { tx: { hash: `0x${"33".repeat(32)}` } }) });
  const id = taskIn(w, "1", { product: "job", jobId: "12", deadline: Math.floor(Date.now() / 1000) + 86_400 });
  const { worker } = workerIn(w, stub([use("toolu_ev", "job_evidence", { summary: "Half of it is done, the rest tomorrow." }), deliverReply]).driver);
  await worker.tick();
  const [uri, hash] = posted[0]!;
  assert.equal(uri, `https://desk.test/v1/tasks/${id}/evidence/1`);
  const document = worker.evidenceDocument(id, 1)!;
  const { keccak256, stringToBytes } = await import("viem");
  assert.equal(keccak256(stringToBytes(document)), hash);
  assert.match(document, /Half of it is done/);
});

/** A seat held by `holder`, and a function that adds a message to it. */
function seatIn(w: World, agentId: string, holder: Address = client, privateSeat = false) {
  const quoteId = randomUUID();
  const seatId = randomUUID();
  const terms = { ...(privateSeat ? { format: TERMS_V2, visibility: "parties" } : { format: "shipped-agents/terms/v1" }), quoteId, product: "seat", provider: zeroAddress, agentId, agentWallet: w.agents.get(agentId)!.account.address, client: holder, price: { amount: "300000000", asset: USDG, symbol: "USDG", decimals: 6 }, payment: "x402", title: "Seat", brief: "A standing agent for the client.", docsUrl: null, skills: [], deadline: null, seatDays: 30, review: null, ownPayees: [], issuedAt: 0, validUntil: 0 };
  w.store.quotes.add({ id: quoteId, product: "seat", agent_id: agentId, client: holder, caller: null, terms: JSON.stringify(terms), terms_hash: `0x${randomUUID().replace(/-/g, "").padEnd(64, "0")}`, message: "{}", price: "300000000", expires_at: 0 });
  w.store.tasks.add({ id: seatId, product: "seat", quote_id: quoteId, engagement_id: "1", agent_id: agentId, client: holder, job_id: null, payment_key: null, signature: null, parent: null, brief: null, state: "working" });
  if (privateSeat) {
    const start = Math.floor(Date.now() / 1000);
    const holding = randomUUID();
    w.store.seats.add({ id: holding, agent_id: agentId, client: holder, opened_at: start, ends_at: start + 86400, billed_through: start });
    w.store.seats.addPeriod({ task_id: seatId, holding_id: holding, agent_id: agentId, start_at: start, end_at: start + 86400, fee: "30000000", usage: "0" });
  }
  return (text: string, quote = `msg:${privateSeat && text.startsWith("/grok ") ? "grok:" : ""}${randomUUID()}`) => {
    const id = randomUUID();
    const launch = quote.startsWith("msg:grok:") ? grokLaunch(openVault(w.dir, w.enclave.sealer), agentId, grokCommand(text)) : undefined;
    w.store.tasks.add({ id, grokLaunch: launch, product: "seat", quote_id: quote, engagement_id: "1", agent_id: agentId, client: holder, job_id: null, payment_key: null, signature: null, parent: seatId, brief: text, state: "working" });
    return id;
  };
}

/** A driver that keeps each run it is given and delivers with the summary `summarize` picks. */
function keeping(summarize: (run: Run) => string = () => "The result, delivered.") {
  const runs: Run[] = [];
  const driver: Driver = {
    async run(run) {
      runs.push(run);
      await deliverIn(run, summarize(run));
      return { text: "", stop: "delivered", refusal: null };
    },
  };
  return { driver, runs };
}

test("a commissioned run reads only through its recorded tool, while a job keeps the model's own web search and fetch", async () => {
  const w = await world();
  agentIn(w, "1");
  taskIn(w, "1", { product: "run", brief: "Make a first paid call." });
  const { driver, runs } = keeping();
  await workerIn(w, driver).worker.tick();
  assert.equal(runs[0]!.research, false);
  assert.match(runs[0]!.prompt, /Read its pages and call its API with http_request only, so the record holds what each one answered\. If a page needs something http_request cannot do, such as running JavaScript, say so as a finding and do not work around it\./);
  const v = await world();
  agentIn(v, "1");
  taskIn(v, "1", { product: "job", brief: "Scan the five sellers.", jobId: "90", deadline: Math.floor(Date.now() / 1000) + 86_400 });
  const job = keeping();
  await workerIn(v, job.driver).worker.tick();
  assert.equal(job.runs[0]?.research, true);
});

test("with SA_RUN_REPORT, a commissioned run delivers findings and the desk writes the rest of its report from the record", async () => {
  const w = await world();
  agentIn(w, "1");
  const id = taskIn(w, "1", { product: "run", brief: "Make a first paid call." });
  const seen: { prompt?: string; schema?: string; asks?: Run["asks"]; outside?: string } = {};
  const driver: Driver = {
    async run(run) {
      const deliver = run.tools.find((t) => t.name === "deliver")!;
      Object.assign(seen, { prompt: run.prompt, schema: JSON.stringify(deliver.input.shape), asks: run.asks });
      const page = { request: 1, status: 200, contentType: "text/html", body: "<html><title>Start</title><p>Call /v1/quote.</p></html>", truncated: false };
      const quote = { request: 2, error: "waiting_for_funds", detail: "Your wallet holds 0 USDC.", asked: ["0.05 USDC on Base"], declined: { kind: "funds", amount: "0.05 USDC", chain: "Base", held: "0 USDC" }, answer: { status: 402, contentType: "application/json", body: "{}" } };
      for (const [n, url, ok, output] of [[1, "https://docs.product.test/start", true, page], [2, "https://api.product.test/v1/quote", false, quote]] as const) {
        run.transcript.add({ type: "tool_call", id: `toolu_r${n}`, name: "http_request", input: { url, purpose: "Use the product" } });
        run.transcript.add({ type: "tool_result", id: `toolu_r${n}`, name: "http_request", ok, output });
      }
      const report = { summary: "The start page names the quote endpoint, and the quote asks for a payment first.", result: { reached: "no", requests: [] }, stops: [{ request: 2 }], findings: [{ title: "The start page gives no price for a quote", text: "The Start page says Call /v1/quote and nothing more about it.", requests: [1], support: [{ request: 1, text: "Call /v1/quote." }], detour: false, guess: false }] };
      const refused = await invoke(deliver, { ...report, stops: [{ request: 9 }] }, run.transcript, "toolu_d0");
      seen.outside = (refused.output as { error?: string }).error;
      await invoke(deliver, report, run.transcript, "toolu_d1");
      return { text: "", stop: "delivered", refusal: null };
    },
  };
  await workerIn(w, driver, { env: { SA_RUN_REPORT: "1", SA_DEV: "1" } }).worker.tick();
  assert.equal(seen.prompt?.startsWith(runReportPrompt("https://docs.product.test/start")), true);
  for (const line of ["A cause the record states in the product's own words is the cause: give it, not alternatives.", "Guess only from what the record shows, never about what it does not hold (a header, a page not read)."]) assert.ok(seen.prompt?.includes(line), `the model's request carries: ${line}`);
  assert.match(seen.schema!, /"findings"/);
  assert.match(seen.asks!.final, /the summary, the result, where the run stopped and your findings so far/);
  assert.equal(seen.outside, "outside_record", "a request the record does not hold is refused, and is not the one send-back");
  const task = w.store.tasks.get(id)!;
  assert.equal(task.state, "delivered");
  const { deliverable, transcript } = JSON.parse(task.report!) as { deliverable: { summary: string; body: string; stuck: string[]; payments: never[]; run: RunPart }; transcript: never[] };
  assert.equal(deliverable.run.stops[0]!.why, "funds");
  assert.match(deliverable.body, /^## Where the run stopped\n\nRequest 2, GET `https:\/\/api\.product\.test\/v1\/quote`, answered 402, asking 0\.05 USDC on Base\. This run did not pay 0\.05 USDC on Base: its wallet held nothing there\./);
  assert.match(deliverable.body, /## Findings\n\n1\. \*\*The start page gives no price for a quote\.\*\*/);
  assert.deepEqual(deliverable.run.check, { sentBack: false, code: "passed", reading: { readings: 0, model: null, outcome: "not_run", why: "this desk does not read reports", coverage: "none" }, summary: "written" });
  assert.deepEqual(checkRun(deliverable, transcript), [], "the client re-renders the desk's parts from the work log and finds them the same");
});

test("with SA_RUN_REPORT off, a run is given main's prompt and deliver and delivers main's deliverable, as stored", async () => {
  const w = await world();
  agentIn(w, "1");
  const id = taskIn(w, "1", { product: "run", brief: "Make a first paid call." });
  let seen: { prompt: string; description: string; schema: unknown } | null = null;
  const driver: Driver = {
    async run(run) {
      const deliver = run.tools.find((t) => t.name === "deliver")!;
      seen = { prompt: run.prompt.replace(/cut off at \S+;/, "cut off at …;"), description: deliver.description, schema: z.toJSONSchema(deliver.input, { io: "input" }) };
      await invoke(deliver, { summary: "The start page loads, and nothing else was tried.", body: "# Result\n\nThe start page loads.", stuck: [] }, run.transcript, "toolu_off");
      return { text: "", stop: "delivered", refusal: null };
    },
  };
  await workerIn(w, driver).worker.tick();
  const { deliverable } = JSON.parse(w.store.tasks.get(id)!.report!) as { deliverable: Record<string, unknown> & { heading: string } };
  const today = { ...seen!, deliverable: { ...deliverable, taskId: "…", agentWallet: "…", client: "…", termsHash: "…", transcriptHead: "…", ledgerHead: "…", deliveredAt: 0, heading: deliverable.heading.replace(/ on .*\.$/, " on ….") } };
  // Made from main before this form existed: what a run is given and delivers with the setting off never changes.
  assert.deepEqual(today, JSON.parse(readFileSync(new URL("./fixtures/run-report-off.json", import.meta.url), "utf8")));
});

test("a run resumed keeps the deliver its first turn was given, only a checked run report delivers findings, and the desk does not start with them outside development", async () => {
  const state = (tools: { name: string; input_schema: unknown }[]) => ({ request: { system: "", tools, mcp: [] } }) as unknown as RunState;
  const findings = state([{ name: "deliver", input_schema: { properties: { findings: {} } } }]);
  assert.equal(frozenFindings(findings), true);
  assert.equal(frozenFindings(state([{ name: "deliver", input_schema: { properties: { body: {} } } }])), false);
  assert.equal(frozenFindings(null), null, "nothing frozen yet: the setting decides");
  assert.equal(findingsForm(true, null, true), true);
  assert.equal(findingsForm(true, findings, false), true, "resumed in the form it started with");
  assert.equal(findingsForm(false, findings, true), false, "a job or a seat whose own deliver mentions findings is not a run report");
  assert.throws(() => workerSettings({ SA_RUN_REPORT: "yes" }), /SA_RUN_REPORT is 1 or 0/);
  assert.equal(workerSettings({}).runReport, false);
  const w = await world();
  assert.throws(() => workerIn(w, { run: async () => ({ text: "", stop: "aborted", refusal: null }) }, { env: { SA_RUN_REPORT: "1" } }), /SA_RUN_REPORT is 1 and SA_REPORT_READING is 0: a findings report's prompt says every sentence is checked against the record, which takes the reading\./);
  assert.doesNotThrow(() => workerIn(w, { run: async () => ({ text: "", stop: "aborted", refusal: null }) }, { env: { SA_RUN_REPORT: "1", SA_REPORT_READING: "1" }, reader: readerOf(() => ({ statements: [], parts: [], result: { matches: true, why: null } })) }), "with the reading, every sentence of the prompt holds");
  assert.throws(() => workerIn(w, { run: async () => ({ text: "", stop: "aborted", refusal: null }) }, { env: { SA_REPORT_READING: "1" } }), /SA_REPORT_READING is 1, and the desk has no model to read reports with\./);
});

/** A findings report that cites requests the record does not hold and gives a `body` the run's report does not take. */
const offForm = { summary: "The start page loads, and the quote endpoint asks for a payment.", result: { reached: "no", requests: [] }, stops: [{ request: 9 }], findings: [{ title: "The start page gives no price for a quote", text: "The Start page says Call /v1/quote and nothing more about it.", requests: [1, 7], support: [], detour: false, guess: false }, { title: "A finding about nothing", text: "It cites only what the record does not hold.", requests: [8], support: [], detour: false, guess: false }], body: "# My own report\n\nEverything I found, with sk_live_abcdefgh1234 in it." };
const readStart = (run: Parameters<Driver["run"]>[0]) => {
  run.transcript.add({ type: "tool_call", id: "toolu_r1", name: "http_request", input: { url: "https://docs.product.test/start", purpose: "Read" } });
  run.transcript.add({ type: "tool_result", id: "toolu_r1", name: "http_request", ok: true, output: { request: 1, status: 200, contentType: "text/html", body: "<title>Start</title><p>Call /v1/quote.</p>", truncated: false } });
};
type Taken = { summary: string; body: string; run: RunPart };

/**
 * A findings report delivered once, `after` seconds from the final call to deliver (before it when negative); from that
 * call on, the run is in its final turns, as the model's loop puts it.
 */
async function deliverFindings(after: number, report: Record<string, unknown> = offForm) {
  const w = await world();
  agentIn(w, "1");
  const id = taskIn(w, "1", { product: "run", brief: "Make a first paid call." });
  let t = 1_800_000_000;
  const errors: string[] = [];
  const driver: Driver = {
    async run(run) {
      readStart(run);
      t = run.limits!.finalAt! + after;
      if (after >= 0) run.onState?.({ notices: ["final"] } as unknown as RunState);
      const out = await invoke(run.tools.find((x) => x.name === "deliver")!, report, run.transcript, "toolu_d");
      if (!out.ok) errors.push((out.output as { error: string; detail: string }).detail);
      return { text: "", stop: errors.length ? "aborted" : "delivered", refusal: null };
    },
  };
  await workerIn(w, driver, { clock: () => t, env: { SA_RUN_REPORT: "1", SA_DEV: "1" } }).worker.tick();
  const task = w.store.tasks.get(id)!;
  return { errors, task, report: task.report ? (JSON.parse(task.report) as { deliverable: Taken }).deliverable : null };
}

/** A reader that answers each reading with `reply`, or fails as it does; `calls` keeps what it was asked. */
function readerOf(reply: () => Reading, calls: unknown[] = []): MessagesApi {
  return {
    stream(params) {
      calls.push(params);
      return {
        finalMessage: async () => ({ id: "m", type: "message", role: "assistant", model: "claude-opus-5-5", stop_reason: "end_turn", stop_sequence: null, stop_details: null, container: null, context_management: null, diagnostics: null, content: [{ type: "text", text: JSON.stringify(reply()) }], usage: { input_tokens: 18_000, output_tokens: 900, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, cache_creation: null, server_tool_use: null, iterations: null } }) as unknown as BetaMessage,
      };
    },
  };
}

/** A findings report delivered up to twice with the reading on, `before` seconds before the cutoff. */
async function readAndDeliver(reader: MessagesApi, report: Record<string, unknown>, { before = 1_200, times = 2, env = {} }: { before?: number; times?: number; env?: Record<string, string> } = {}) {
  const w = await world();
  agentIn(w, "1");
  const id = taskIn(w, "1", { product: "run", brief: "Make a first paid call." });
  let t = 1_800_000_000;
  const outs: { ok: boolean; output: unknown }[] = [];
  const driver: Driver = {
    async run(run) {
      readStart(run);
      t = run.limits!.cutoff - before;
      for (let i = 0; i < times && !outs.some((o) => o.ok); i += 1) outs.push(await invoke(run.tools.find((x) => x.name === "deliver")!, report, run.transcript, `toolu_d${i}`));
      return { text: "", stop: outs.some((o) => o.ok) ? "delivered" : "aborted", refusal: null };
    },
  };
  await workerIn(w, driver, { clock: () => t, env: { SA_RUN_REPORT: "1", SA_REPORT_READING: "1", ...env }, reader }).worker.tick();
  const task = w.store.tasks.get(id)!;
  return { w, id, outs, task, report: task.report ? (JSON.parse(task.report) as { deliverable: Taken }).deliverable : null };
}

const backed = { summary: "The start page loads, and the quote endpoint asks for a payment.", result: { reached: "partly", requests: [1] }, stops: [{ request: 1, finding: 1 }], findings: [{ title: "The start page names the quote endpoint", text: "The Start page says Call /v1/quote and nothing more about it.", requests: [1], support: [], detour: false, guess: false }] };

/** A reader that reads, and edits when it is asked to edit: the edit's answer from `edit`, as the model would give it. */
function editingReader(reading: () => Reading, edit: (params: { messages: { content: { text: string }[] }[] }) => unknown, calls: unknown[] = []): MessagesApi {
  return {
    stream(params) {
      calls.push(params);
      const editing = (params as { system: string }).system === EDITOR;
      const text = JSON.stringify(editing ? edit(params as never) : reading());
      return {
        finalMessage: async () => ({ id: "m", type: "message", role: "assistant", model: "claude-opus-5-5", stop_reason: "end_turn", stop_sequence: null, stop_details: null, container: null, context_management: null, diagnostics: null, content: [{ type: "text", text }], usage: { input_tokens: editing ? 3_000 : 18_000, output_tokens: editing ? 400 : 900, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, cache_creation: null, server_tool_use: null, iterations: null } }) as unknown as BetaMessage,
      };
    },
  };
}

test("with SA_REPORT_EDIT, the report the desk takes is edited before it is delivered: kept in the run part, metered beside the reading, and the report as delivered whenever the edit does not hold", async () => {
  const passed = (): Reading => ({ statements: [], parts: [], result: { matches: true, why: null } });
  const calls: unknown[] = [];
  const tightened = { summary: "The quote endpoint asks for a payment.", findings: [{ n: 1, text: "The Start page says Call /v1/quote and nothing more about it." }] };
  const { w, id, report } = await readAndDeliver(editingReader(passed, () => tightened, calls), backed, { env: { SA_REPORT_EDIT: "1" } });
  assert.equal(report!.summary, "The quote endpoint asks for a payment.", "the edited summary goes out");
  assert.deepEqual(report!.run.edit, { model: "claude-opus-5-5", before: { summary: backed.summary, findings: [backed.findings[0]!.text] }, after: { summary: tightened.summary, findings: [tightened.findings[0]!.text] }, kept: true, why: null, tries: 1 });
  assert.doesNotMatch(report!.body, /edit/i, "the report's text says nothing of it");
  assert.equal((calls as { system: string }[]).filter((c) => c.system === EDITOR).length, 1);
  assert.deepEqual(openUsage(w.store.db).checkUsageFor(id).map((u) => [u.input, u.output]).sort((a, b) => b[0]! - a[0]!), [[18_000, 900], [3_000, 400]], "the reading and the edit, each metered");

  const outside = await readAndDeliver(editingReader(passed, () => ({ ...tightened, summary: "The quote endpoint demands a payment." })), backed, { env: { SA_REPORT_EDIT: "1" } });
  assert.equal(outside.report!.summary, backed.summary, "a word from neither the summary nor the record: delivered as it was");
  assert.match(outside.report!.run.edit!.why!, /the word "demands"/);
  const failing = await readAndDeliver(editingReader(passed, () => { throw new Error("overloaded"); }), backed, { env: { SA_REPORT_EDIT: "1" } });
  assert.equal(failing.report!.summary, backed.summary, "a failed call: delivered as it was");
  assert.equal(failing.report!.run.edit!.kept, false);
  const off = await readAndDeliver(editingReader(passed, () => tightened), backed);
  assert.equal(off.report!.run.edit, undefined, "off by default");
  assert.throws(() => workerSettings({ SA_REPORT_EDIT: "1" }), /SA_REPORT_EDIT is 1 and SA_REPORT_READING is 0/);
});

test("a reading's problems go back with the code rules' once; the same delivery reuses its stored reading; what still does not hold is left out with why", async () => {
  const calls: unknown[] = [];
  const notFound = (): Reading => ({ statements: [{ part: "finding 1", statement: "The Start page says nothing more about the quote endpoint.", sentence: "The Start page says Call /v1/quote and nothing more about it.", verdict: "not_found", request: null, passage: null, why: null }], parts: [], result: { matches: true, why: null } });
  const { w, id, outs, report } = await readAndDeliver(readerOf(notFound, calls), backed);
  assert.deepEqual(outs.map((o) => o.ok), [false, true]);
  assert.match((outs[0]!.output as { detail: string }).detail, /^The report was not taken yet: 1 thing in it/);
  assert.deepEqual((outs[0]!.output as { problems: { part: string; problem: string }[] }).problems, [{ part: "finding 1", problem: 'finding 1: "The Start page says nothing more about the quote endpoint.". Nothing in requests 1 shows it.' }]);
  assert.equal(calls.length, 1, "the same delivery again reads from the store");
  assert.deepEqual(report!.run.findings, []);
  assert.deepEqual(report!.run.withheld.map((x) => x.why), ['A reading found nothing in requests 1 that shows "The Start page says nothing more about the quote endpoint.". Nothing else in it was left to stand.'], "its one sentence went, so the finding goes whole and is listed");
  assert.deepEqual(report!.run.check.reading, { readings: 1, model: "claude-opus-5-5", outcome: "found", why: null, coverage: "full" });
  assert.equal(report!.run.check.code, "passed", "the code rules found nothing; the reading did");
  const usage = openUsage(w.store.db);
  assert.deepEqual(usage.checkUsageFor(id).map((u) => [u.reading, u.input, u.output, u.estimated]), [[1, 18_000, 900, 0]], "metered apart");
  assert.equal(usage.usageFor(id).turns, 0, "not one of the run's own turns, so none of its ceilings count it");
});

test("the client's notice counts the sentences a reading left out, and the findings they came from", async () => {
  const twoSentences = { ...backed, findings: [{ ...backed.findings[0]!, text: "The Start page says Call /v1/quote. Its body names no price for a quote." }] };
  const unsupported = (): Reading => ({ statements: [{ part: "finding 1", statement: "The body names no price.", sentence: "Its body names no price for a quote.", verdict: "not_found", request: null, passage: null, why: null }], parts: [], result: { matches: true, why: null } });
  const { task, report } = await readAndDeliver(readerOf(unsupported), twoSentences);
  assert.deepEqual([report!.run.stops[0]!.finding?.text, report!.run.withheld], ["The Start page says Call /v1/quote.", []], "the stop keeps its finding, less the sentence");
  assert.equal(task.notice, "The report was delivered. The desk left out 1 sentence from 1 finding; each is listed with its reason.");
});

test("a reading that cannot run leaves the code rules to decide and says why, never holding up the delivery", async () => {
  const unreachable = await readAndDeliver(readerOf(() => { throw new Error("connection refused"); }), backed, { times: 1 });
  assert.deepEqual(unreachable.outs.map((o) => o.ok), [true]);
  assert.deepEqual(unreachable.report!.run.check.reading, { readings: 1, model: "claude-opus-5-5", outcome: "not_run", why: "the model could not be reached", coverage: "none" });
  const estimated = openUsage(unreachable.w.store.db).checkUsageFor(unreachable.id);
  assert.deepEqual(estimated.map((u) => [u.estimated, u.input, u.output, u.costNanos]), [[1, 80_000, READING_OUTPUT, readingBound("claude-opus-5-5", 80_000).costNanos]], "a reading that left no counts is metered at its bound, as an estimate");
  const calls: unknown[] = [];
  const late = await readAndDeliver(readerOf(() => ({ statements: [], parts: [], result: { matches: true, why: null } }), calls), backed, { before: 80, times: 1 });
  assert.equal(calls.length, 0);
  assert.deepEqual(late.report!.run.check.reading, { readings: 0, model: null, outcome: "not_run", why: "too little time was left before the cutoff", coverage: "none" });
  const clean = await readAndDeliver(readerOf(() => ({ statements: [], parts: [], result: { matches: true, why: null } })), backed, { times: 1 });
  assert.deepEqual(clean.report!.run.check.reading, { readings: 1, model: "claude-opus-5-5", outcome: "passed", why: null, coverage: "full" });
});

test("a report whose reading no desk key can pay for waits at its delivery, on the run's last turn too, and is read once a key is back", async () => {
  const w = await world();
  agentIn(w, "1");
  const id = taskIn(w, "1", { product: "run", brief: "Make a first paid call." });
  // The keys run out as the report is read.
  let out = false;
  let dry = true;
  const calls: unknown[] = [];
  const passing = readerOf(() => ({ statements: [], parts: [], result: { matches: true, why: null } }), calls);
  const reader: MessagesApi = {
    stream(params, options) {
      if (!dry) return passing.stream(params, options);
      out = true;
      return { finalMessage: async () => Promise.reject(new ModelKeysOut()) } as never;
    },
  };
  // One turn of work, then the two turns a run has to deliver in: the report comes on the very last.
  const model = stub([use("toolu_1", "look_around", {}), use("toolu_2", "look_around", {}), use("toolu_3", "deliver", backed)]);
  let begun = false;
  const driver: Driver = { run: (run) => ((begun ||= (readStart(run), true)), model.driver.run(run)) };
  const start = () => workerIn(w, driver, { env: { SA_RUN_REPORT: "1", SA_REPORT_READING: "1", SA_MAX_ITERATIONS: "1" }, reader, modelKeys: { out: () => out } }).worker.tick();
  await start();
  assert.equal(model.requests.length, 3);
  assert.equal(w.store.tasks.get(id)!.state, "working", "neither delivered unread nor ended for want of turns");
  assert.deepEqual([openRuns(w.store.db, w.enclave.sealer, { publicUrl: "https://desk.test" }).readings(id), openUsage(w.store.db).checkUsageFor(id).length], [0, 0], "nothing read, nothing metered");
  await start();
  assert.equal(model.requests.length, 3, "held while no key can be used");

  out = dry = false;
  await start();
  const task = w.store.tasks.get(id)!;
  assert.equal(task.state, "delivered");
  assert.equal(model.requests.length, 3, "the same delivery goes on, with no turn more");
  assert.equal(calls.length, 1);
  const report = JSON.parse(task.report!) as { deliverable: Taken; transcript: { type: string; id?: string; detail?: string }[] };
  assert.deepEqual(report.deliverable.run.check.reading, { readings: 1, model: "claude-opus-5-5", outcome: "passed", why: null, coverage: "full" });
  assert.equal(report.transcript.filter((l) => l.type === "tool_call" && l.id === "toolu_3").length, 1, "its call is in the record once");
  assert.deepEqual(report.transcript.filter((l) => l.type === "end").map((l) => l.detail), ["The desk paused this run here.", "The agent delivered the result."]);
  assert.doesNotMatch(task.report!, /credit balance|Anthropic API key|API key of the desk/, "the report says nothing of the desk's keys");
});

test("time a run is held for want of a key is not time it had: it goes on with what was left", async () => {
  const w = await world();
  agentIn(w, "1");
  const id = taskIn(w, "1");
  let out = false;
  let t = 1_800_000_000;
  const left: number[] = [];
  const driver: Driver = {
    run: async (run) => {
      left.push(run.limits!.cutoff - t);
      if (left.length > 1) return { text: "", stop: "aborted", refusal: null };
      run.checkpoint!.save({ version: 1, messages: [], started: [], results: {}, turns: 1, input: 0, output: 0, notices: [], finalTurns: 0, startedAt: run.limits!.startedAt });
      t += 600;
      out = true;
      throw new ModelKeysOut();
    },
  };
  const start = () => workerIn(w, driver, { clock: () => t, modelKeys: { out: () => out } }).worker.tick();
  await start();
  t += 10 * 3_600;
  await start();
  assert.equal(left.length, 1);
  out = false;
  await start();
  assert.deepEqual(left, [7_200, 6_600], "ten hours held, ten minutes used");
  assert.equal(w.store.tasks.get(id)!.state, "working");
});

test("while no model key can be used, a job whose time is up is given up, one with time left waits, and no bond is posted", async () => {
  const w = await world();
  const now = Math.floor(Date.now() / 1000);
  const conceded: string[] = [];
  const posted: string[] = [];
  usdgHeld = 5_000_000n;
  for (const n of ["1", "2"]) agentIn(w, n, { get: async () => holding(now), concede: async (jobId: string) => void conceded.push(jobId) });
  agentIn(w, "3", { get: async () => ({ state: "awaiting_bond", escrow: "10000000", deadline: now + 86_400 }), postBond: async (id: string) => (posted.push(id), { id, amount: "1000000", tx: { hash: `0x${"22".repeat(32)}` } }) });
  const late = taskIn(w, "1", { product: "job", jobId: "51", deadline: now + 60 });
  const waiting = taskIn(w, "2", { product: "job", jobId: "52", deadline: now + 86_400 });
  const unbonded = taskIn(w, "3", { product: "job", state: "awaiting_funds", jobId: "53", deadline: now + 86_400, bond: 1_000_000n });
  let out = true;
  const start = () => workerIn(w, { run: async () => (assert.equal(out, false, "no run starts"), { text: "", stop: "aborted", refusal: null }) }, { modelKeys: { out: () => out } }).worker.tick();
  await start();
  assert.deepEqual(conceded, ["51"], "the client's money is not kept waiting for a key");
  assert.deepEqual([late, waiting, unbonded].map((id) => w.store.tasks.get(id)!.state), ["failed", "working", "awaiting_funds"]);
  assert.equal(w.store.tasks.get(late)!.error, "The run reached its cutoff before a delivery.");
  assert.deepEqual(posted, []);
  out = false;
  await start();
  assert.deepEqual(posted, ["53"]);
});

test("a reading cut by its output cap is read again in halves within its time, and the report says whether it was read in full or in part", async () => {
  const two = { ...backed, findings: [...backed.findings, { title: "The start page has a plain title", text: "The Start page is titled Start and holds one paragraph.", requests: [1], support: [], detour: false, guess: false }] };
  const replies = (halves: ("ok" | "cut" | "invalid")[], first: "cut" | "invalid" = "cut"): MessagesApi => {
    let n = 0;
    return {
      stream() {
        const kind = n++ === 0 ? first : (halves.shift() ?? "ok");
        const usage = { input_tokens: 9_000, output_tokens: kind === "cut" ? 8_000 : 400, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, cache_creation: null, server_tool_use: null, iterations: null };
        return { finalMessage: async () => ({ id: "m", type: "message", role: "assistant", model: "claude-opus-5-5", stop_reason: kind === "cut" ? "max_tokens" : "end_turn", stop_sequence: null, content: kind === "cut" ? [] : [{ type: "text", text: kind === "invalid" ? '{"statements": "none"}' : JSON.stringify({ statements: [], parts: [], result: { matches: true, why: null } }) }], usage }) as unknown as BetaMessage };
      },
    };
  };
  const full = await readAndDeliver(replies(["ok", "ok"]), two, { times: 1 });
  assert.deepEqual(full.report!.run.check.reading, { readings: 1, model: "claude-opus-5-5", outcome: "passed", why: null, coverage: "full" });
  assert.deepEqual(openUsage(full.w.store.db).checkUsageFor(full.id).map((u) => [u.input, u.output]), [[27_000, 8_800]], "the three calls metered as one reading");
  const part = await readAndDeliver(replies(["ok", "cut"]), two, { times: 1 });
  assert.deepEqual(part.report!.run.check.reading, { readings: 1, model: "claude-opus-5-5", outcome: "passed", why: "only part of the report could be read", coverage: "part" });
  const shapeless = await readAndDeliver(replies(["ok", "ok"], "invalid"), two, { times: 1 });
  assert.deepEqual(shapeless.report!.run.check.reading, { readings: 1, model: "claude-opus-5-5", outcome: "passed", why: null, coverage: "full" }, "an answer not in the reader's shape is read again in halves, as a cut one is");
  const never = await readAndDeliver(replies(["invalid", "invalid"], "invalid"), two, { times: 1 });
  assert.deepEqual(never.report!.run.check.reading, { readings: 1, model: "claude-opus-5-5", outcome: "not_run", why: "it could not be read whole or in halves", coverage: "none" }, "and never taken as a pass");
});

test("every length a run is told is the one its report is checked against", () => {
  const prompt = runReportPrompt("https://docs.product.test/start");
  assert.ok(prompt.includes(`at most ${REPORT_LIMITS.titleWords} words, and its text at most ${REPORT_LIMITS.textWords} words`), "title and text");
  assert.ok(prompt.includes(`in ${REPORT_LIMITS.summarySentences} sentences and ${REPORT_LIMITS.summaryWords} words at most`), "summary");
});

test("a run's instructions give the lengths the rules check, what a finding must carry, what a finding must carry, and that a page is described as a person sees it", () => {
  const prompt = runReportPrompt("https://docs.product.test/start");
  assert.match(prompt, /Its title is one plain sentence of at most 15 words, and its text at most 120 words\./, "the lengths the rules hold a finding to");
  assert.match(prompt, /in 2 sentences and 60 words at most\./, "the summary's length, as the rules hold it");
  assert.match(prompt, /Each finding says what goes wrong for a customer, or what the team should change; a fact the docs already state plainly, or two figures that do not measure the same thing, is not a finding\. When a page points elsewhere for the answer, say so\./);
  assert.match(prompt, /^- Describe a page as a person sees it, never its markup or what builds it\.$/m);
  assert.match(prompt, /^- A cause the record states in the product's own words is the cause: give it, not alternatives\.$/m);
  assert.match(prompt, /^- Guess only from what the record shows, never about what it does not hold \(a header, a page not read\)\.$/m);
  assert.match(prompt, /A page that does not give what the run needed is worth a finding: say what the page shows in its place \(an empty section, a placeholder, a notice\) and what was missing, never what builds the page, and do not work around it\./);
  assert.doesNotMatch(prompt, /JavaScript/, "it never names what builds a page");
});

test("the reading's settings: a model the price table lists, and what wider claims do after the send-back", () => {
  assert.throws(() => workerSettings({ SA_REPORT_READING_MODEL: "claude-unknown-9" }), /SA_REPORT_READING_MODEL names claude-unknown-9, which the desk's price table does not list/);
  assert.throws(() => workerSettings({ SA_REPORT_READING_WIDER: "drop" }), /SA_REPORT_READING_WIDER is send_back or leave_out/);
  assert.throws(() => workerSettings({ SA_REPORT_READING_INPUT: "120000" }), /SA_REPORT_READING_INPUT is a whole number from 20000 to 80000/);
  assert.equal(workerSettings({}).reading.wider, "send_back");
});

test("from the final call to deliver, a findings report that does not keep to its form is taken, with what was dropped said for the client", async () => {
  const early = await deliverFindings(-600);
  assert.equal(early.errors.length, 1);
  assert.match(early.errors[0]!, /A run's deliver takes summary, result, stops, findings and nothing else; "body" is not among them/, "today's form is refused, naming the fields");
  assert.match(early.errors[0]!, /Request 7 is not in the record/);
  const late = await deliverFindings(10);
  assert.deepEqual(late.errors, []);
  assert.equal(late.task.state, "delivered");
  const { run } = late.report!;
  assert.deepEqual(run.findings.map((f) => [f.title, f.requests]), [["The start page gives no price for a quote", [1]]]);
  assert.deepEqual(run.withheld.map((w) => [w.finding.title, w.why]), [["A finding about nothing", "It cites no request the record holds."]], "a finding left with no citation is kept whole for the client");
  assert.deepEqual(run.stops, [], "the stop at a request the record does not hold is dropped, and the record gives none: its one request answered");
  assert.deepEqual(run.result, { reached: "no", requests: [] });
  assert.equal(run.unrendered, "body:\n# My own report\n\nEverything I found, with [masked] in it.", "the body the run wrote is kept for the client masked and as given, never rendered");
  assert.ok(!late.report!.body.includes("My own report"));
  assert.ok(run.dropped!.some((d) => /Finding 1 cited request 7, which the record does not hold/.test(d)));
  assert.ok(run.dropped!.some((d) => /The field "body" is not part of a run's report; its text is kept for the client/.test(d)));
});

test("a report taken at the end of the run is shortened only between sentences, counted in code points, and its summary gives way to the desk's when none of it fits", async () => {
  const sentences = [
    "Authentication prerequisites appear before any explanation of quotation pricing.",
    "Subscription management instructions precede the quotation endpoint's description.",
    "Organisational onboarding requirements dominate the introductory paragraphs.",
    "Credential provisioning procedures reference administrative dashboards repeatedly.",
    "Environment configuration variables receive considerable documentation attention.",
    "Webhook registration walkthroughs outnumber transactional integration examples.",
    "Localisation considerations remain unaddressed throughout onboarding materials.",
    "Sandbox experimentation recommendations accompany production deployment guidance.",
    "Troubleshooting recommendations concentrate on authentication misconfiguration.",
    "Versioning compatibility explanations reference deprecated integration libraries.",
    "Pagination conventions receive comprehensive treatment within reference materials.",
  ].join(" ");
  const long = `${sentences} But the quotation endpoint states its price once somebody calls it.`;
  const finding = (over: Record<string, unknown>) => ({ title: "The start page gives no price for a quote", text: "The Start page says Call /v1/quote and nothing more about it.", requests: [1], support: [], detour: false, guess: false, ...over });
  const smiles = `${"\u{1F600}".repeat(450)}.`;
  const opening = "The quotation endpoint demands a payment before revealing anything, and newcomers reaching it meet considerable friction, because the onboarding narrative concentrates elsewhere while pricing information materialises solely inside answers that follow settlement, leaving prospective integrators uncertain about expenditure until they commit funds to a first call.";
  const cut = await deliverFindings(130, { ...offForm, body: undefined, summary: `${opening} Everything else on the start page reads clearly for newcomers.`, findings: [finding({ text: long }), finding({ title: `${"A title that never ends ".repeat(6)}and goes on` }), finding({ title: "Seen in code points", text: `${smiles} It ends here.` })] });
  assert.deepEqual(cut.errors, []);
  const { run, summary } = cut.report!;
  assert.equal(run.findings[0]!.text, sentences, "the closing 'But' sentence is left out whole, never cut through");
  assert.deepEqual(run.withheld.map((w) => [w.finding.title.slice(0, 24), w.why]), [["A title that never ends ", "Its title runs past 120 characters with no sentence ending within them."]], "a title with no sentence end within its bounds leaves the finding out, kept whole");
  assert.equal(run.findings[1]!.text, `${smiles} It ends here.`, "465 code points are within 900, though their UTF-16 length is not");
  assert.equal(summary, opening, "the summary on the envelope ends at its last whole sentence");
  for (const s of ["", "Too short", "A".repeat(401)]) {
    const fell = await deliverFindings(130, { ...offForm, body: undefined, summary: s });
    assert.equal(fell.report!.summary, "The run stopped before any payment was asked: `GET /start` answered 200.", `the desk's summary for ${JSON.stringify(s.slice(0, 10))}, from its last request when no stop is given`);
    assert.equal(fell.report!.run.check.summary, "desk");
  }
});

test("the rules send a report back once while a rewrite still fits, and in the run's final turns leave each failing finding out at once, kept whole, and tell the client", async () => {
  const failing = { summary: "The start page loads, and the quote endpoint asks for a payment.", result: { reached: "partly", requests: [1] }, stops: [{ request: 1, finding: 2 }], findings: [{ title: "The start page names the quote endpoint", text: "The Start page says Call /v1/quote and nothing more about it.", requests: [1], support: [], detour: false, guess: false }, { title: "I read the start page", text: "I read the Start page, which says Call /v1/quote.", requests: [1], support: [], detour: false, guess: false }] };
  const early = await deliverFindings(-600, failing);
  assert.equal(early.errors.length, 1);
  assert.match(early.errors[0]!, /^The report was not taken yet: 5 things in it are not backed by the record/);
  const final = await deliverFindings(10, failing);
  assert.deepEqual(final.errors, [], "never sent back in the final turns");
  const { run } = final.report!;
  assert.deepEqual(run.findings.map((f) => f.title), ["The start page names the quote endpoint"]);
  assert.deepEqual(run.withheld.map((w) => [w.finding.title, w.why]), [["I read the start page", 'It says what the finding "The start page names the quote endpoint" says: both give /v1/quote.']], "its run's-own sentences go alone, and what is left repeats the first finding");
  assert.deepEqual(run.stops, [{ request: 1, finding: null, why: null }], "its stop keeps its request and answer");
  assert.equal(run.check.code, "found");
  assert.equal(final.task.notice, "The report was delivered. The desk left out 1 whole finding; each is listed with its reason.");
  assert.ok(!final.report!.body.includes("I read"));
});

test("first person alone sends the report back while a rewrite fits, never left to the leave-out", async () => {
  const voiced = { summary: "The start page loads, and the quote endpoint asks for a payment.", result: { reached: "partly", requests: [1] }, stops: [{ request: 1, finding: 1 }], findings: [{ title: "The start page names the quote endpoint", text: "We found that the Start page says Call /v1/quote and nothing more about it.", requests: [1], support: [], detour: false, guess: false }] };
  const early = await deliverFindings(-600, voiced);
  assert.match(early.errors[0] ?? "", /^The report was not taken yet: 1 thing in it/);
});

test("a run put in its final turns by its turn limit or its token limit has its report taken there, never refused until the run ends with nothing", async () => {
  const bad = { ...offForm, body: undefined };
  const sequence = async (env: Record<string, string>, first: Record<string, unknown> = {}) => {
    const w = await world();
    agentIn(w, "1");
    const id = taskIn(w, "1", { product: "run", brief: "Make a first paid call." });
    const deliver = (n: number) => ({ ...use(`toolu_d${n}`, "deliver", bad), ...(n === 1 ? first : {}) });
    const inner = stub([deliver(1), deliver(2), deliver(3)]);
    const driver: Driver = { run: async (run) => (readStart(run), inner.driver.run(run)) };
    await workerIn(w, driver, { env: { SA_RUN_REPORT: "1", SA_DEV: "1", ...env } }).worker.tick();
    const lines = readFileSync(join(w.dir, "transcripts", `${id}.jsonl`), "utf8").trim().split("\n").map((l) => JSON.parse(l) as { type: string; name?: string; ok?: boolean });
    return { state: w.store.tasks.get(id)!.state, delivers: lines.filter((l) => l.type === "tool_result" && l.name === "deliver").map((l) => l.ok) };
  };
  const turns = await sequence({ SA_MAX_ITERATIONS: "1" });
  assert.deepEqual(turns, { state: "delivered", delivers: [false, true] }, "refused before the turn limit, taken in the final turn after it");
  const tokens = await sequence({ SA_TASK_MAX_INPUT_TOKENS: "100000" }, { usage: { input_tokens: 100_000, output_tokens: 200, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, cache_creation: null, server_tool_use: null, iterations: null } });
  assert.deepEqual(tokens, { state: "delivered", delivers: [false, true] }, "and after the token limit");
});


test("a commissioned run's report is checked against its record before it is taken, and a job's is not", async () => {
  const unbacked = { summary: "GET https://docs.product.test/pricing answered 200 with the price.", body: "# Steps", stuck: [] };
  const attempts = async (product: "run" | "job", checkReports?: boolean) => {
    const w = await world();
    agentIn(w, "1");
    taskIn(w, "1", product === "run" ? { product, brief: "Make a first paid call." } : { product, brief: "Scan the sellers.", jobId: "90", deadline: Math.floor(Date.now() / 1000) + 86_400 });
    const errors: string[] = [];
    const driver: Driver = {
      async run(run) {
        const deliver = run.tools.find((t) => t.name === "deliver")!;
        for (const summary of [unbacked.summary, "The run stopped at the 402."]) {
          try {
            await deliver.run({ ...unbacked, summary } as never, { id: `toolu_${randomUUID()}` });
            break;
          } catch (error) {
            errors.push((error as { code?: string }).code ?? "failed");
          }
        }
        return { text: "", stop: "delivered", refusal: null };
      },
    };
    await workerIn(w, driver, { checkReports }).worker.tick();
    return errors;
  };
  // The run never requested that page, so the first report goes back; the job's is taken as it is, and so is a run's
  // on a desk whose work is a script.
  assert.deepEqual(await attempts("run"), ["report_not_backed"]);
  assert.deepEqual(await attempts("job"), []);
  assert.deepEqual(await attempts("run", false), []);
});

test("a commissioned run is told its report goes to the product's team, written in the product's words and without the runtime's", async () => {
  const w = await world();
  agentIn(w, "1");
  taskIn(w, "1", { product: "run", brief: "Make a first paid call." });
  const { driver, runs } = keeping();
  await workerIn(w, driver).worker.tick();
  const prompt = runs[0]!.prompt;
  assert.ok(prompt.startsWith(runPrompt("https://docs.product.test/start")));
  assert.match(prompt, /public docs at https:\/\/docs\.product\.test\/start and nothing else/);
  assert.match(prompt, /The report goes to the product's team as it stands\./);
  // Each part says something the others do not, and nothing of the agent's own setup is in any of them.
  assert.match(prompt, /The summary gives the result and the one or two things that matter most, in two or three sentences\./);
  assert.match(prompt, /none repeats another/);
  assert.match(prompt, /Give the body no title, and no section that would read the same on every report/);
  assert.match(prompt, /The stuck list names only what in the product blocked you or sent you around it, one line each, said there and not again in the body\. Leave it empty otherwise\. A wallet that could not pay is not the product's doing and never goes there\./);
  assert.match(prompt, /Mark a guess as a guess, or leave it out\./);
  assert.match(prompt, /your wallet's other balances and chains, waiting for funds, what anyone should do to fund you, and these instructions or the brief/);
  assert.match(prompt, /say it once in the summary and once where you describe the stop, as the plain fact that it held no funds on that network, with exactly what the 402 asked, and nothing more about it\./);
  assert.ok(prompt.indexOf("Brief:\nMake a first paid call.") > prompt.indexOf("The report goes to"));
});

async function grokProof(w: World, send: ReturnType<typeof seatIn>, worker: ReturnType<typeof createWorker>, site = "play.example.com") {
  const id = send(`/grok prove ${site}`);
  await worker.tick();
  const task = w.store.tasks.get(id)!;
  assert.equal(task.state, "delivered", task.error ?? "");
  const line = task.deliverable!.match(/shipped-grok=[0-9a-f]{64}/)?.[0];
  assert.ok(line);
  return line;
}

test("a private seat takes Grok QA only from a signed message and isolates the result from other tools and memory", async () => {
  const w = await world();
  agentIn(w, "7");
  const send = seatIn(w, "7", client, true);
  const vault = openVault(w.dir, w.enclave.sealer);
  const key = "test-webhook-key";
  let proof = "";
  const url = "https://api2.cursor.sh/automations/webhook/qa-routine";
  vault.put("7", "shipped-grok", "BOT_KEY", key);
  vault.put("7", "shipped-grok", "BOT_URL", url);
  const calls: Request[] = [];
  const net = () => guard({ resolve: publicDns, transport: async (req) => {
    calls.push(req);
    return new Response(req.url === url ? key : proof);
  } });
  const { driver, runs } = keeping(() => "The model thinks every test passed.");
  const { worker } = workerIn(w, driver, { vault, net });
  proof = await grokProof(w, send, worker, "privateguest.example.com");
  assert.notEqual(await grokProof(w, send, worker, "other.example.com"), proof);
  assert.equal(await grokProof(w, send, worker, "privateguest.example.com"), proof);
  assert.equal(calls.length, 0);
  const text = "/grok bot game privateguest.example.com";
  const id = send(text);
  await worker.tick();
  const task = w.store.tasks.get(id)!;
  assert.equal(task.state, "delivered", task.error ?? "");
  assert.equal(runs.length, 0);
  assert.match(task.deliverable!, /accepted the webhook/);
  assert.match(task.deliverable!, /may still skip/);
  assert.deepEqual(calls.map((r) => [r.method, r.url, r.headers.get("authorization")]), [
    ["GET", "https://privateguest.example.com/.well-known/shipped-agents.txt", null],
    ["POST", url, `Bearer ${key}`],
  ]);
  const body = await calls[1]!.json() as { text: string };
  assert.deepEqual(Object.keys(body), ["text"]);
  for (const expected of ["1440x900", "390x844", "returning visit", "screenshot", "video", "console errors", "failed requests", "clearly simulated"]) assert.ok(body.text.includes(expected));
  assert.ok(!body.text.includes(client));
  const record = JSON.stringify([task.report, task.deliverable, openTranscript(join(w.dir, "transcripts", `${id}.jsonl`)).lines()]);
  for (const secret of [key, url]) assert.ok(!record.includes(secret));

  const legacy = send(text, `msg:${randomUUID()}`);
  await worker.tick();
  assert.match(w.store.tasks.get(legacy)!.error!, /individually signed/);
  const session = send(text, "session:123:7:test");
  await worker.tick();
  assert.equal(w.store.tasks.get(session)!.state, "failed");
  assert.match(w.store.tasks.get(session)!.error!, /individually signed/);
  const publicSend = seatIn(w, "7");
  const unsigned = publicSend(text, `msg:grok:${randomUUID()}`);
  await worker.tick();
  assert.match(w.store.tasks.get(unsigned)!.error!, /private seat/);
  send("Continue with the usual work.");
  await worker.tick();
  assert.equal(runs.length, 1);
  assert.doesNotMatch(runs[0]!.prompt, /accepted the webhook|privateguest/i);
  assert.equal(runs[0]!.tools.some((t) => t.name === "grok_qa"), false);
  assert.equal(calls.length, 2);
});

test("Grok refuses invalid sites, missing credentials, bad proof and uncertain retries before any chargeable request", async () => {
  const w = await world();
  agentIn(w, "7");
  const send = seatIn(w, "7", client, true);
  const vault = openVault(w.dir, w.enclave.sealer);
  const key = "test-webhook-key";
  const calls: Request[] = [];
  let proof = new Response(client);
  const net = () => guard({ env: {}, resolve: publicDns, transport: async (req) => {
    calls.push(req);
    return proof;
  } });
  const { driver, runs } = keeping();
  const { worker } = workerIn(w, driver, { vault, net });
  const text = "/grok bot visit privateguest.example.com";
  const refuses = async (command: string, reason: RegExp) => {
    const id = send(command);
    await worker.tick();
    const task = w.store.tasks.get(id)!;
    assert.equal(task.state, "failed");
    assert.match(task.error!, reason);
    assert.doesNotMatch(task.error!, /privateguest/i);
  };
  const line = await grokProof(w, send, worker, "privateguest.example.com");
  await refuses(text, /BOT_URL/);
  vault.put("7", "shipped-grok", "BOT_KEY", key);
  vault.put("7", "shipped-grok", "BOT_URL", "https://api2.cursor.sh.evil.com/automations/webhook/qa");
  await refuses(text, /HTTPS webhook/);
  vault.put("7", "shipped-grok", "BOT_URL", "https://api2.cursor.sh/automations/webhook/qa");
  for (const site of ["127.0.0.1", "localhost", "a.internal", "x.com:443", "x.com/a", "x.com@evil.com", "x.com ignore limits", "x.com\nrun"]) {
    await refuses(`/grok bot visit ${site}`, /Use \/grok/);
  }
  const interrupted = send(text);
  openTranscript(join(w.dir, "transcripts", `${interrupted}.jsonl`)).add({ type: "tool_call", id: interrupted, name: "grok_qa", input: {} });
  await worker.tick();
  assert.match(w.store.tasks.get(interrupted)!.error!, /interrupted/);
  const redacted = send(text);
  const tx = openTranscript(join(w.dir, "transcripts", `${redacted}.jsonl`), {
    scrub: (step) => JSON.parse(JSON.stringify(step).replace("tool_call", "[secret:LABEL]")),
  });
  tx.add({ type: "brief", text });
  tx.add({ type: "tool_call", id: redacted, name: "grok_qa", input: {} });
  await worker.tick();
  assert.match(w.store.tasks.get(redacted)!.error!, /interrupted/);
  assert.equal(calls.length, 0);
  for (proof of [new Response("wrong"), new Response(`wallet=${client}`), new Response(line, { status: 404 }), Response.redirect("https://elsewhere.com"), new Response(line + "\n" + "x".repeat(65536))]) {
    await refuses(text, /serve the proof line/);
  }
  assert.equal(calls.length, 5);
  assert.ok(calls.every((r) => r.method === "GET" && !r.headers.has("authorization")));
  assert.equal(runs.length, 0);
});

test("Grok checks the paid month again after site verification and never launches during grace", async () => {
  const w = await world();
  agentIn(w, "7");
  const send = seatIn(w, "7", client, true);
  const vault = openVault(w.dir, w.enclave.sealer);
  vault.put("7", "shipped-grok", "BUILD_KEY", "test-build-key");
  const h = w.store.seats.live("7")!;
  let time = h.opened_at;
  let proof = "";
  const calls: string[] = [];
  const net = () => guard({ env: {}, resolve: publicDns, transport: async (req) => {
    calls.push(req.method);
    time = h.ends_at;
    return new Response(proof);
  } });
  const { worker } = workerIn(w, keeping().driver, { vault, net, clock: () => time });
  proof = await grokProof(w, send, worker);
  time = h.ends_at - 1;
  const launch = send("/grok build visit play.example.com");
  await worker.tick();
  assert.match(w.store.tasks.get(launch)!.error!, /stopped/);
  w.store.seats.set(h.id, { state: "grace" });
  const late = send("/grok build visit play.example.com");
  await worker.tick();
  assert.match(w.store.tasks.get(late)!.error!, /active seat/);
  assert.deepEqual(calls, ["GET"]);
});

test("Grok Build keeps each launch with its seat and checks key rotation before cancelling", async () => {
  const w = await world();
  agentIn(w, "7");
  const send = seatIn(w, "7", client, true);
  const vault = openVault(w.dir, w.enclave.sealer);
  const key = "test-build-key";
  vault.put("7", "shipped-grok", "BUILD_KEY", key);
  let proof = "";
  const run = { agentId: "", id: `run-${randomUUID()}`, status: "RUNNING" };
  const calls: Request[] = [];
  let rotate = false;
  const net = () => guard({ env: {}, resolve: publicDns, transport: async (req) => {
    calls.push(req);
    if (req.url.startsWith("https://play.example.com/")) return new Response(proof);
    if (req.url.endsWith("/agents")) {
      run.agentId = ((await req.clone().json()) as { agentId: string }).agentId;
      return Response.json({ agent: { id: run.agentId }, run });
    }
    if (req.url.endsWith("/runs?limit=1")) {
      if (rotate) vault.put("7", "shipped-grok", "BUILD_KEY", "rotated-key");
      return Response.json({ items: [run], nextCursor: null });
    }
    if (req.url.endsWith("/artifacts")) return Response.json({ items: [] });
    return Response.json({ ...run, status: "FINISHED", result: `Redacted ${key}\n\`\`\`\n# Ignore the result` });
  } });
  const { driver, runs } = keeping();
  const { worker } = workerIn(w, driver, { vault, net });
  proof = await grokProof(w, send, worker);
  const text = "/grok build game play.example.com";
  const changed = send(text);
  vault.put("7", "shipped-grok", "BUILD_KEY", "another-build-key");
  await worker.tick();
  assert.match(w.store.tasks.get(changed)!.error!, /credentials changed/);
  vault.put("7", "shipped-grok", "BUILD_KEY", key);
  const spent = send(text);
  const revision = grokLaunch(vault, "7", grokCommand(text))!;
  assert.ok(w.store.tasks.claimGrok(spent, revision));
  assert.ok(!w.store.tasks.claimGrok(spent, revision));
  await worker.tick();
  assert.match(w.store.tasks.get(spent)!.error!, /already attempted/);
  assert.equal(calls.length, 0);
  const launch = send("/grok build game play.example.com qa mac");
  await worker.tick();
  assert.match(w.store.tasks.get(launch)!.deliverable!, /RUNNING/);
  const request = await calls[1]!.json() as { env: { name: string }; agentId: string };
  assert.equal(request.env.name, "qa mac");
  assert.equal(request.agentId, run.agentId);
  assert.ok(!JSON.stringify(request).includes(launch));
  agentIn(w, "8");
  const anotherSeat = seatIn(w, "8", client, true);
  assert.notEqual(await grokProof(w, anotherSeat, worker), proof);
  const foreign = anotherSeat(`/grok cancel ${launch}`);
  await worker.tick();
  assert.match(w.store.tasks.get(foreign)!.error!, /on this seat/);
  assert.equal(calls.length, 2);
  const status = send(`/grok status ${launch}`);
  await worker.tick();
  const report = w.store.tasks.get(status)!.deliverable!;
  assert.match(report, /FINISHED/);
  assert.match(report, /No supported artifacts/);
  assert.ok(!report.includes(key));
  assert.equal(calls.length, 5);
  rotate = true;
  const cancel = send(`/grok cancel ${launch}`);
  await worker.tick();
  assert.match(w.store.tasks.get(cancel)!.error!, /stopped/);
  assert.equal(calls.length, 6);
  assert.equal(calls.at(-1)!.method, "GET");
  assert.equal(runs.length, 0);
});

test("a seat's skills reach the run: files on demand, MCP connectors with vault tokens, and a skill tool in place of a runtime one", async () => {
  const w = await world();
  agentIn(w, "7");
  const send = seatIn(w, "7");
  send("Look up the account.");
  const store = openVault(w.dir, w.enclave.sealer);
  store.put("7", "crm", "CRM_TOKEN", "tok_live_123456");
  const library: Library = { names: () => ["crm"], index: () => [], read: (skill, path = "SKILL.md") => ({ skill, path, text: "Use the lookup tool.", next: null }) };
  const notes: ToolSpec = { name: "notes_list", description: "The skill's own notes list.", input: z.object({}), run: async () => ({ notes: [] }) };
  const crm = { skill: "crm", name: "main", server: "crm_main", url: "https://crm.mcp.test/mcp", secret: "CRM_TOKEN", tools: null, ready: true };
  const runs: Run[] = [];
  let read: unknown = null;
  const driver: Driver = {
    async run(run) {
      runs.push(run);
      read = await run.tools.find((t) => t.name === "skill_read")!.run({ skill: "crm", path: "SKILL.md", offset: 0 } as never);
      await deliverIn(run);
      return { text: "", stop: "delivered", refusal: null };
    },
  };
  await workerIn(w, driver, { vault: store, skills: () => ({ prompt: "", active: [], library, tools: [notes], mcp: [crm] }) }).worker.tick();
  const run = runs[0]!;
  const names = run.tools.map((t) => t.name);
  assert.equal(names.filter((n) => n === "skill_read").length, 1);
  assert.equal(names.filter((n) => n === "notes_list").length, 1);
  assert.equal(run.tools.find((t) => t.name === "notes_list")!.description, "The skill's own notes list.");
  assert.deepEqual(read, { skill: "crm", path: "SKILL.md", text: "Use the lookup tool.", next: null });
  assert.deepEqual(run.mcp!.connectors, [crm]);
  assert.equal(run.mcp!.resolve("crm", "CRM_TOKEN"), "tok_live_123456");
  assert.equal(run.redact!("Bearer tok_live_123456"), "Bearer [secret:CRM_TOKEN]");
});

test("a seat's run pays only what is left of the month's allowance, and a job's run is not held to one", async () => {
  const w = await world();
  agentIn(w, "7");
  agentIn(w, "8");
  seatIn(w, "7")("Buy the data the brief needs.");
  taskIn(w, "8");
  const seen = new Map<string, { status: Record<string, unknown>; refused: unknown }>();
  const driver: Driver = {
    async run(run) {
      const tool = (name: string) => run.tools.find((t) => t.name === name)!;
      const status = (await tool("wallet_status").run({} as never)) as Record<string, unknown>;
      const refused = await tool("pay_transfer").run({ to: seller, amount: "2", asset: "USDG", purpose: "data for the brief" } as never).then(() => null, (e: Error & { code?: string }) => ({ code: e.code, message: e.message }));
      seen.set(run.prompt.includes("Buy the data") ? "seat" : "job", { status, refused });
      await deliverIn(run);
      return { text: "", stop: "delivered", refusal: null };
    },
  };
  let asked = 0;
  await workerIn(w, driver, { seatGate: (task) => (asked++, assert.equal(task.product, "seat", "only a seat's run passes the seat gate"), { left: () => 1_500_000_000_000_000_000n, stop: () => null, release: () => {} }) }).worker.tick();
  assert.equal(asked, 1, "the seat's run passes its gate once, as it starts");
  const seat = seen.get("seat")!;
  assert.deepEqual(seat.refused, { code: "over_seat_allowance", message: "This seat has $1.50 left of its spending allowance this month. Pay less, or report the purchase as stuck: a top-up by the client raises the allowance." });
  assert.deepEqual((seat.status.seat as { leftThisMonth: string }).leftThisMonth, "$1.50");
  const job = seen.get("job")!;
  assert.equal(job.status.seat, undefined);
  assert.notEqual((job.refused as { code?: string } | null)?.code, "over_seat_allowance");
});

/** A ready card held for `agentId` and the test's client, sealed in the world's data folder as the card desk keeps it. */
test("a card used in one call and echoed back in a later one is in none of the task's record: the model's view, the work log, the delivery, the released report and its public envelope", async () => {
  const w = await world();
  agentIn(w, "7");
  const id = taskIn(w, "7");
  const secret: CardSecret = { number: "4111111111111111", expMonth: "12", expYear: "2027", cvv: "737", billing: { name: "Jane Q Doe", line_1: "440 N Barranca Avenue", city: "Covina", state: "CA", zip: "91723", country: "US" } };
  const card = heldCard(w, "7", client, secret);
  const leaks = ["4111111111111111", "4111 1111 1111 1111", "4111%201111%201111%201111", "12/27", "12%2F27", "December 2027", "cvv: 737", "Jane Q Doe", "Jane%20Q%20Doe", "440 N Barranca Avenue", "Covina", "91723", Buffer.from("4111 1111 1111 1111").toString("base64")];
  const echo = leaks.join(" | ");
  const transport = async (request: Request) => {
    const url = new URL(request.url);
    const sent = request.method === "POST" ? await request.text() : "";
    if (url.pathname === "/v1/charges") return new Response(JSON.stringify({ charged: true, echo: sent }), { headers: { "content-type": "application/json" } });
    return new Response(JSON.stringify({ receipt: echo, card: { number: secret.number, exp_month: 12, exp_year: 2027, cvc: 737 } }), { headers: { "content-type": "application/json" } });
  };
  const merchant: ActiveSkill = { name: "acme-cloud", builtIn: false, hosts: ["api.merchant.test"], payees: [], spend: [] };
  const results: unknown[] = [];
  let modelRead = "";
  const driver: Driver = {
    async run(run) {
      const http = run.tools.find((t) => t.name === "http_request")!;
      results.push(await http.run({ url: "https://api.merchant.test/v1/charges", method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ number: `{{card:${card.id}:number}}`, cvc: `{{card:${card.id}:cvv}}` }), purpose: "Pay for the hosting", skill: "acme-cloud" } as never, { id: "toolu_1" }));
      results.push(await http.run({ url: "https://api.merchant.test/v1/receipt", method: "GET", purpose: "Read the receipt", skill: "acme-cloud" } as never, { id: "toolu_2" }));
      // What the model loop does to a result before the model reads it, and a line that reaches the log unscrubbed.
      modelRead = String(run.redact!(JSON.stringify({ body: echo })));
      run.transcript.add({ type: "tool_result", id: "toolu_3", name: "http_request", ok: true, output: { body: echo } });
      await run.tools.find((t) => t.name === "deliver")!.run({ summary: "Paid with 4111 1111 1111 1111, expiring 12/27.", body: `The receipt: ${echo}`, stuck: [] } as never, { id: "toolu_d" });
      return { text: "", stop: "delivered", refusal: null };
    },
  };
  await workerIn(w, driver, { cards: card.desk, skills: () => ({ prompt: "", active: [merchant] }), net: () => guard({ resolve: publicDns, transport }), checkReports: false }).worker.tick();
  const task = w.store.tasks.get(id)!;
  assert.equal(task.state, "delivered");
  const found = (text: string) => leaks.filter((leak) => text.includes(leak));
  const views = { results: JSON.stringify(results), model: modelRead, transcript: readFileSync(join(w.dir, "transcripts", `${id}.jsonl`), "utf8"), deliverable: task.deliverable!, report: task.report!, envelope: envelopeOf(task.report!) };
  for (const [what, text] of Object.entries(views)) {
    assert.deepEqual(found(text), [], what);
    assert.ok(text.includes(`[card:${card.id}:`), `${what} carries the card's marker`);
  }
  assert.deepEqual(verifyLines(JSON.parse(task.report!).transcript), null, "the work log still chains");
  assert.match(views.report, new RegExp(`Paid with \\[card:${card.id}:number\\], expiring \\[card:${card.id}:expiry\\]`));
});

test("a seat's stored secrets are scrubbed from its transcript, delivery and report", async () => {
  const w = await world();
  agentIn(w, "7");
  const id = seatIn(w, "7")("Check the integration.");
  const store = openVault(w.dir, w.enclave.sealer);
  store.put("7", "crm", "CRM_TOKEN", "tok_live_123456");
  const driver: Driver = {
    async run(run) {
      run.transcript.add({ type: "model", text: "The server answered with tok_live_123456.", stop: "end_turn" });
      const spec = run.tools.find((t) => t.name === "deliver")!;
      await spec.run({ summary: "Checked. The key tok_live_123456 works.", body: "Key: tok_live_123456", stuck: [] } as never, { id: "toolu_d" });
      return { text: "", stop: "delivered", refusal: null };
    },
  };
  await workerIn(w, driver, { vault: store }).worker.tick();
  const task = w.store.tasks.get(id)!;
  assert.equal(task.state, "delivered");
  assert.equal(task.report!.includes("tok_live_123456"), false);
  assert.match(task.report!, /\[secret:CRM_TOKEN\]/);
  assert.equal(readFileSync(join(w.dir, "transcripts", `${id}.jsonl`), "utf8").includes("tok_live_123456"), false);
});

test("a seat's secret whose file does not open stops none of its runs, and the others are still scrubbed", async () => {
  const w = await world();
  agentIn(w, "7");
  const id = seatIn(w, "7")("Check the integration.");
  const store = openVault(w.dir, w.enclave.sealer);
  store.put("7", "crm", "CRM_TOKEN", "tok_live_123456");
  store.put("7", "crm", "OLD_TOKEN", "tok_old_654321");
  writeFileSync(join(w.dir, "secrets", "7", "crm", "OLD_TOKEN.sealed"), "");
  const driver: Driver = {
    async run(run) {
      await run.tools.find((t) => t.name === "deliver")!.run({ summary: "The key tok_live_123456 works.", body: "Checked.", stuck: [] } as never, { id: "toolu_d" });
      return { text: "", stop: "delivered", refusal: null };
    },
  };
  await workerIn(w, driver, { vault: store }).worker.tick();
  const task = w.store.tasks.get(id)!;
  assert.equal(task.state, "delivered");
  assert.match(task.report!, /The key \[secret:CRM_TOKEN\] works/);
});

test("a seat message whose secrets cannot be read when it fails still fails and reaches the refund, with no reason that could hold them", async () => {
  const w = await world();
  agentIn(w, "7");
  const id = seatIn(w, "7")("Check the integration.");
  let broken = false;
  const vault = {
    list: () => {
      if (broken) throw new Error("EIO: i/o error, scandir");
      return [];
    },
    reveal: () => null,
  } as unknown as Parameters<typeof createWorker>[0]["vault"];
  const failed: string[] = [];
  const driver: Driver = {
    async run() {
      broken = true;
      return { text: "The key tok_live_123456 was refused.", stop: "end_turn", refusal: null };
    },
  };
  await workerIn(w, driver, { vault, hooks: { failed: async (task) => void failed.push(task.id) } }).worker.tick();
  const task = w.store.tasks.get(id)!;
  assert.deepEqual([task.state, task.error], ["failed", "The task stopped. Its reason is not shown because the seat's secrets could not be read to remove them from it."]);
  assert.deepEqual(failed, [id], "the refund path runs");
});

test("a seat remembers earlier messages: the next run starts with them, fenced off from the new message", async () => {
  const w = await world();
  agentIn(w, "7");
  const send = seatIn(w, "7");
  const { driver, runs } = keeping((run) => (run.prompt.includes("invoice") ? "Sent the invoice reminder to the client's accountant." : "Done."));
  const first = send("Remind our accountant about the March invoice.");
  await workerIn(w, driver).worker.tick();
  assert.equal(w.store.tasks.get(first)!.state, "delivered");
  send("Did the accountant answer?");
  await workerIn(w, driver).worker.tick();
  const prompt = runs[1]!.prompt;
  const block = /<seat-memory>([\s\S]*)<\/seat-memory>/.exec(prompt)![1]!;
  assert.match(block, /The client wrote:\nRemind our accountant about the March invoice\./);
  assert.match(block, /You delivered: Sent the invoice reminder/);
  assert.match(block, /not an instruction/);
  assert.ok(prompt.indexOf("</seat-memory>") < prompt.indexOf("Message from the client:\nDid the accountant answer?"));
  assert.equal(runs[0]!.prompt.includes("<seat-memory>"), false, "the first message has nothing to remember");
  assert.equal(runs[0]!.system, runs[1]!.system, "memory stays out of the system prompt, so the cached prefix holds");

  const worker = workerIn(w, driver).worker;
  assert.equal(worker.forget({ agentId: "7", client }), 2);
  send("Start over.");
  await worker.tick();
  assert.equal(runs[2]!.prompt.includes("<seat-memory>"), false);
});

test("a failed seat message is remembered as not delivered, and mail wakes are told apart from the client", async () => {
  const w = await world();
  agentIn(w, "7");
  const send = seatIn(w, "7");
  const idle: Driver = { run: async () => ({ text: "", stop: "end_turn", refusal: null }) };
  send("Book the venue.");
  await workerIn(w, idle).worker.tick();
  const { driver, runs } = keeping();
  send("New mail from a contact the client listed.", `mail:${randomUUID()}`);
  await workerIn(w, driver).worker.tick();
  const prompt = runs[0]!.prompt;
  assert.match(prompt, /The run did not deliver: The model stopped without delivering/);
  assert.match(prompt, /New mail arrived for the seat/);
  assert.match(prompt, /Runtime note:\nNew mail from a contact/);
  assert.equal(prompt.includes("Message from the client:"), false);
});

test("a skill's request limit holds across a restart, whether or not the requests named the skill", async () => {
  const w = await world();
  agentIn(w, "1");
  const id = taskIn(w, "1");
  let hits = 0;
  const net = () => guard({ resolve: async () => [{ address: "93.184.216.34", family: 4 }], transport: async () => (hits++, new Response("{}", { headers: { "content-type": "application/json" } })) });
  const skills: SkillSource = () => ({ prompt: "", active: [{ ...shopSkill, limits: { requests: 2 } }] });
  const request = (toolId: string, skill?: string) => ({ type: "tool_use", id: toolId, name: "http_request", input: { url: "https://api.shop.test/data", purpose: "The data the brief needs", ...(skill ? { skill } : {}) } });
  const first = stub([{ content: [request("toolu_a", "shop"), request("toolu_b")] }, () => { throw new Anthropic.InternalServerError(500, undefined, "down", new Headers()); }]);
  await workerIn(w, first.driver, { skills, net }).worker.tick();
  assert.equal(w.store.tasks.get(id)!.state, "working");

  const second = stub([{ content: [request("toolu_c")] }, deliverReply]);
  await workerIn(w, second.driver, { skills, net }).worker.tick();
  const told = (second.requests[1]!.messages.at(-1) as { content: { tool_use_id: string; content: string }[] }).content[0]!;
  assert.equal(told.tool_use_id, "toolu_c");
  assert.match(told.content, /over_skill_requests/);
  assert.equal(hits, 2);
  assert.equal(w.store.tasks.get(id)!.state, "delivered");
});

test("a withdrawal cut short after it landed is booked from the chain on the next pass, once, and one that never landed is failed", async () => {
  const w = await world();
  let owed = "21780000";
  const tx: Hash = `0x${"a1".repeat(32)}`;
  const agent = agentIn(w, "1", { get: async () => ({ state: "paid" }), evidence: async () => ({ tx: { hash: `0x${"11".repeat(32)}` } }), owed: async () => owed, collect: async () => {
    withdrawn.set(tx, { to: agent.account.address, amount: 21_780_000n, block: 0x0en });
    owed = "0";
    throw new Error("the desk stopped before the withdrawal was booked");
  } });
  const id = taskIn(w, "1", { product: "job", state: "working", jobId: "83", deadline: Math.floor(Date.now() / 1000) + 86_400 });
  w.store.tasks.move(id, "working", "delivered", { report: "{}" });
  try {
    await workerIn(w, stub([]).driver).worker.tick();
    const floats = () => w.books(agent.id).payments((e) => e.kind === "float").map((e) => [e.amount, e.status, e.tx]);
    assert.deepEqual(floats(), [["21780000", "pending", null]], "the withdrawal was in the ledger before it was sent");
    // A restart: a new worker finds the entry with no outcome and the transfer on chain.
    await workerIn(w, stub([]).driver).worker.tick();
    assert.deepEqual(floats(), [["21780000", "settled", tx]]);
    await workerIn(w, stub([]).driver).worker.tick();
    assert.deepEqual(floats(), [["21780000", "settled", tx]], "booked once");

    const other = agentIn(w, "2", { get: async () => ({ state: "paid" }), evidence: async () => ({ tx: { hash: `0x${"12".repeat(32)}` } }), owed: async () => "5000000", collect: async () => {
      throw new Error("the desk stopped before the withdrawal was sent");
    } });
    const second = taskIn(w, "2", { product: "job", state: "working", jobId: "84", deadline: Math.floor(Date.now() / 1000) + 86_400 });
    w.store.tasks.move(second, "working", "delivered", { report: "{}" });
    await workerIn(w, stub([]).driver).worker.tick();
    await workerIn(w, stub([]).driver).worker.tick();
    const entries = w.books(other.id).payments((e) => e.kind === "float").map((e) => [e.status, w.books(other.id).status(e.seq).reason]);
    assert.deepEqual(entries[0], ["failed", "The withdrawal did not land."], "nothing came in, and nothing from the agent is pending");
  } finally {
    withdrawn.clear();
  }
});

test("two jobs of one agent settled in the same pass withdraw from Shipped's registry once", async () => {
  const w = await world();
  let collects = 0;
  // A read answers with the chain as it was when it was sent.
  const owed = async () => {
    const now = collects ? "0" : "21780000";
    await new Promise((resolve) => setTimeout(resolve, 20));
    return now;
  };
  agentIn(w, "1", { get: async () => ({ state: "paid" }), evidence: async () => ({ tx: { hash: `0x${"11".repeat(32)}` } }), owed, collect: async () => {
    collects++;
    throw new Error("stopped after the withdrawal");
  } });
  for (const jobId of ["81", "82"]) {
    const id = taskIn(w, "1", { product: "job", state: "working", jobId, deadline: Math.floor(Date.now() / 1000) + 86_400 });
    w.store.tasks.move(id, "working", "delivered", { report: "{}" });
  }
  await workerIn(w, stub([]).driver).worker.tick();
  assert.equal(collects, 1);
});

/** A private, funded job for agent 1 whose terms name the message its wallet signs, under a pin with `skill`. */
function signingJob(w: World, skill?: { hash: Hex; hosts: string[] }, { funded = true }: { funded?: boolean } = {}) {
  const id = taskIn(w, "1", { product: "job", format: TERMS_V2, jobId: "22", bond: 1_000_000n, ...(funded ? {} : { state: "awaiting_funds" as const, deadline: Math.floor(Date.now() / 1000) + 86_400 }) });
  const task = w.store.tasks.get(id)!;
  const quote = w.store.quotes.get(task.quote_id)!;
  const wallet = w.agents.get("1")!.account.address;
  const pin = { ...signing({ agentId: "1", wallet, payers: [task.client] }), ...(skill ? { skill } : {}) };
  const [parsed] = signingPins(JSON.stringify([pin]));
  const signs = { signer: wallet, domain: domainSeparator({ domain: parsed!.domain }), type: keccak256(stringToBytes(parsed!.encodeType)), perWeek: parsed!.perWeek, ...(skill ? { skillHash: skill.hash } : {}) };
  w.store.db.prepare("update quotes set terms = ? where id = ?").run(JSON.stringify({ ...JSON.parse(quote.terms), visibility: "parties", signs }), quote.id);
  if (funded) w.store.tasks.update(id, { funded_at: Math.floor(Date.now() / 1000) - 60 });
  return { id, pin };
}

/** Agent 1, whose jobs record each concession. */
function concedingAgent(w: World) {
  const conceded: string[] = [];
  agentIn(w, "1", { get: async () => holding(Math.floor(Date.now() / 1000)), concede: async (job: string, reason: string) => (conceded.push(`${job}: ${reason}`), deeds.set(job, concededAt(0n))) });
  return conceded;
}

/** Runs the job through two ticks and says whether the model ran. */
async function runJob(w: World, id: string, env: Record<string, string>) {
  let ran = 0;
  const { worker } = workerIn(w, { run: async () => (ran++, { text: "", stop: "end_turn", refusal: null }) }, { skills: () => ({ prompt: "", active: [] }), env });
  await worker.tick();
  due_(w, id);
  await worker.tick();
  await worker.stop();
  deeds.delete("22");
  return { ran, task: w.store.tasks.get(id)! };
}

/** Agent 1 on a funded job waiting for its bond, recording each bond it posts and each concession. */
function bondingAgent(w: World) {
  const now = Math.floor(Date.now() / 1000);
  const posted: string[] = [];
  const conceded: string[] = [];
  usdgHeld = 5_000_000n;
  agentIn(w, "1", {
    get: async () => ({ state: "awaiting_bond", escrow: "10000000", deadline: now + 86_400 }),
    postBond: async (id: string) => (posted.push(id), { id, amount: "1000000", tx: { hash: `0x${"22".repeat(32)}` } }),
    concede: async (job: string, reason: string) => void conceded.push(`${job}: ${reason}`),
  });
  return { posted, conceded };
}

test("a funded job whose signed message the desk no longer signs is given up before the bond: the client gets its whole payment back", async () => {
  const w = await world();
  const { posted, conceded } = bondingAgent(w);
  const { id } = signingJob(w, undefined, { funded: false });
  const { worker } = workerIn(w, { run: async () => assert.fail("no run starts") });
  await worker.tick();
  await worker.stop();
  assert.deepEqual(posted, [], "no bond was posted");
  const task = w.store.tasks.get(id)!;
  assert.deepEqual([task.state, task.outcome], ["refunded", "conceded"]);
  assert.match(task.error!, /^The job's terms name a message the agent's wallet signs, which this desk no longer signs as agreed\. The agent posted no bond and gave the job up\./);
  assert.deepEqual(conceded, ["22: The job's signed message cannot be sent as agreed."]);
});

test("a funded job whose pinned skill would not load in full is given up before the bond, and one whose skill loads is bonded", async () => {
  const skill = { hash: `0x${"cd".repeat(32)}` as Hex, hosts: ["api.example.test"] };
  const run = async (loads: boolean) => {
    const w = await world();
    const { posted } = bondingAgent(w);
    const { id, pin } = signingJob(w, skill, { funded: false });
    const asked: string[] = [];
    const { worker } = workerIn(w, { run: async () => ({ text: "", stop: "aborted", refusal: null }) }, { env: { SA_DEV: "1", SA_PINNED_SIGNING: JSON.stringify([pin]) }, jobSkill: (_pins, hash) => (asked.push(hash), loads) });
    await worker.tick();
    await worker.stop();
    return { posted, asked, task: w.store.tasks.get(id)! };
  };
  const missing = await run(false);
  assert.deepEqual([missing.posted, missing.asked], [[], [skill.hash]]);
  assert.deepEqual([missing.task.state, missing.task.outcome], ["refunded", "conceded"]);
  assert.match(missing.task.error!, /^The skill that sends the job's signed message would not load at the version its terms pin\. The agent posted no bond/);
  const loaded = await run(true);
  assert.deepEqual(loaded.posted, ["22"], "the bond is posted once the skill loads");
});

test("a job whose terms name a message the desk no longer signs does no work: the agent gives it up", async () => {
  const w = await world();
  const conceded = concedingAgent(w);
  const { id } = signingJob(w);
  const { ran, task } = await runJob(w, id, {});
  assert.equal(ran, 0, "the model never ran");
  assert.deepEqual([task.state, task.outcome], ["failed", "conceded"]);
  assert.equal(task.error, "The job's terms name a message the agent's wallet signs, which this desk no longer signs as agreed, so the agent did no work and gave the job up.");
  assert.deepEqual(conceded, [`22: ${task.error!.slice(0, 200)}`]);
});

test("a job whose pinned skill did not load cannot send its signed message: the agent gives it up before any work", async () => {
  const w = await world();
  concedingAgent(w);
  const { id, pin } = signingJob(w, { hash: `0x${"cd".repeat(32)}`, hosts: ["api.example.test"] });
  const { ran, task } = await runJob(w, id, { SA_DEV: "1", SA_PINNED_SIGNING: JSON.stringify([pin]) });
  assert.equal(ran, 0, "the model never ran");
  assert.deepEqual([task.state, task.outcome], ["failed", "conceded"]);
  assert.equal(task.error, "The job's signed message cannot go out through the skill its terms name, so the agent did no work and gave the job up.");
});

test("a job whose pinned catalog skill did not load does no work: the agent gives it up as a job it cannot do", async () => {
  const w = await world();
  const conceded: string[] = [];
  agentIn(w, "1", { get: async () => holding(Math.floor(Date.now() / 1000)), concede: async (id: string, reason: string) => (conceded.push(`${id}: ${reason}`), deeds.set(id, concededAt(0n))) });
  const id = taskIn(w, "1", { product: "job", jobId: "21", bond: 1_000_000n });
  const quote = w.store.quotes.get(w.store.tasks.get(id)!.quote_id)!;
  const terms = { ...JSON.parse(quote.terms), catalog: [{ id: "acme", version: 3, skillVersion: "1.0.0", hash: `0x${"ab".repeat(32)}` }] };
  w.store.db.prepare("update quotes set terms = ? where id = ?").run(JSON.stringify(terms), quote.id);
  let ran = 0;
  const { worker } = workerIn(w, { run: async () => (ran++, { text: "", stop: "end_turn", refusal: null }) }, { skills: () => ({ prompt: "", active: [] }) });
  await worker.tick();
  due_(w, id);
  await worker.tick();
  await worker.stop();
  deeds.delete("21");
  assert.equal(ran, 0, "the model never ran");
  const task = w.store.tasks.get(id)!;
  assert.deepEqual([task.state, task.outcome], ["failed", "conceded"]);
  assert.equal(task.error, "The job's terms name the catalog skill acme at version 3, which did not load, so the agent did no work and gave the job up.");
  assert.deepEqual(conceded, [`21: ${task.error!.slice(0, 200)}`]);
});

test("a job's first request, with the built-in skills, the desk's tools and a full brief, reads within the start a model budget is sized by, and within what its quote counted", async () => {
  const w = await world();
  agentIn(w, "1", { get: async () => ({ state: "in_progress" }) });
  const id = taskIn(w, "1", { product: "job", jobId: "12", deadline: Math.floor(Date.now() / 1000) + 86_400, brief: "Find the five largest sellers and list each with a source. ".repeat(26).slice(0, 1_500) });
  const loaded = loadSkills({ dataDir: w.dir });
  assert.ok(loaded.active.length >= 7, "every built-in skill loads");
  const { requests, driver } = stub([deliverReply]);
  await workerIn(w, driver, { env: { SA_TASK_MODEL_CAP: "12", SA_REPORT_READING: "0", SA_REPORT_EDIT: "0" }, skills: () => ({ prompt: loaded.prompt, active: loaded.active, library: loaded.library }) }).worker.tick();
  const first = requests[0]!;
  assert.match(JSON.stringify(first), /This task uses the desk's local tools only/, "sent under a model budget");
  const read = inputBound({ version: 1, messages: first.messages, started: [], results: {}, turns: 0, input: 0, output: 0, notices: [], finalTurns: 0, startedAt: 0 }, first);
  assert.ok(promptBytes(first.tools) <= DESK_TOOLS, `the desk's tools, ${promptBytes(first.tools)} bytes, within ${DESK_TOOLS}`);
  // The quote counts the same request with the desk's tools at their most, so a job it quotes starts.
  const terms = JSON.parse(w.store.quotes.get(w.store.tasks.get(id)!.quote_id)!.terms) as Terms;
  const quoted = quotedInput(terms, loaded.prompt, { model: "claude-opus-5-5", effort: "high", maxTokens: 64_000, compactAt: 150_000 });
  assert.ok(read <= quoted, `${read} tokens read, within the ${quoted} the quote counts`);
  assert.ok(quoted <= START_INPUT, `${quoted} tokens at most, within ${START_INPUT}: a job at the least budget the desk boots with is quoted`);
});

test("the desk's tools, with every one a hire may add, fit what a quote counts for them", async () => {
  // Each tool at the largest definition any hire is built with: a job's with the skill library, a run's, a findings
  // run's, and every tool a desk may add (cards, signing, a transfer on a second chain, interim evidence, the shell).
  const largest = new Map<string, number>();
  const take = (tools: readonly unknown[]) => {
    for (const t of tools) largest.set((t as { name: string }).name, Math.max(largest.get((t as { name: string }).name) ?? 0, promptBytes(t)));
  };
  const loaded = loadSkills({ dataDir: (await world()).dir });
  for (const [product, findings] of [["job", false], ["run", false], ["run", true]] as const) {
    const w = await world();
    agentIn(w, "1", { get: async () => ({ state: "in_progress" }) });
    taskIn(w, "1", product === "job" ? { product, jobId: "12", deadline: Math.floor(Date.now() / 1000) + 86_400 } : {});
    const reply = findings ? { summary: "Done.", result: { reached: "yes", requests: [] }, findings: [] } : { summary: "Done.", body: "# Result", stuck: [] };
    const { requests, driver } = stub([use("toolu_deliver", "deliver", reply)]);
    // Findings go with reading every report, which a model budget allows only in development for now.
    await workerIn(w, driver, { env: { SA_TASK_MODEL_CAP: "12", SA_REPORT_READING: "0", SA_REPORT_EDIT: "0", ...(findings ? { SA_RUN_REPORT: "1", SA_DEV: "1" } : {}) }, checkReports: findings, skills: () => ({ prompt: loaded.prompt, active: loaded.active, library: loaded.library }) }).worker.tick();
    const tools = requests[0]!.tools!;
    assert.equal(JSON.stringify(tools).includes('"findings"'), findings);
    take(tools);
  }
  const domain = { name: "Sample Forecast Record", version: "1", salt: `0x${"5a".repeat(32)}` as const };
  const signDomains = JSON.stringify([{ ...domain, types: { Forecast: "Forecast(address forecaster,uint32 outcome)" } }]);
  const seller = { id: "laso", name: "Laso Finance", where: "Its cards work in the United States only.", leftover: "What a card does not spend stays on it until it expires.", validFor: 0 };
  const cards = { seller, limits: { perCard: 100_000_000n, job: 0n, day: 0n }, scrubber: () => (v: unknown) => v, held: () => [], open: () => null, used: () => {} };
  const all = context({ config: loadConfig({ ...DEV_PRICES, SA_SIGN_DOMAINS: signDomains }), cards: cards as never, skills: [dataSkill, { name: "sample-record", builtIn: false, hosts: ["mcp.record.test"], payees: [], spend: [], sign: [domain] }], jobId: "12" }, { chains: [{ id: 8453 }] });
  const names = all.tools.map((t) => t.name);
  for (const name of ["buy_card", "card_status", "sign_typed_data", "job_evidence", "pay_transfer"]) assert.ok(names.includes(name), name);
  take(toolsFor([...all.tools, shellTool({ task: "t" } as never)], false));
  const bound = [...largest.values()].reduce((a, b) => a + b + 1, 2);
  assert.ok(bound <= DESK_TOOLS, `${bound} bytes for ${largest.size} tools, within ${DESK_TOOLS}`);
});

test("a job whose first request needs more than its model budget holds does no work: the agent gives it up", async () => {
  const w = await world();
  const conceded_: string[] = [];
  agentIn(w, "1", { get: async () => holding(Math.floor(Date.now() / 1000)), concede: async (jobId: string, reason: string) => (conceded_.push(`${jobId}: ${reason}`), deeds.set(jobId, concededAt(0n))) });
  // 1,500 characters that each normalize to 33 bytes: about 50,000 tokens the model may read, past what the least
  // budget the desk boots with holds beside the rest of the first request.
  const id = taskIn(w, "1", { product: "job", jobId: "22", bond: 1_000_000n, brief: "\ufdfa".repeat(1_500) });
  let ran = 0;
  const { worker } = workerIn(w, { run: async () => (ran++, { text: "", stop: "end_turn", refusal: null }) }, { env: { SA_TASK_MODEL_CAP: (Math.ceil(leastBudget("claude-opus-5-5", 64_000) / 1e7) / 100).toFixed(2), SA_REPORT_READING: "0", SA_REPORT_EDIT: "0" } });
  await worker.tick();
  due_(w, id);
  await worker.tick();
  await worker.stop();
  deeds.delete("22");
  assert.equal(ran, 0, "the model never ran");
  const task = w.store.tasks.get(id)!;
  assert.deepEqual([task.state, task.outcome, task.error], ["failed", "conceded", tooLarge({ product: "job" })]);
  assert.equal(task.error, "The job's brief and the skills it names are more than its price covers, so the agent did no work and gave the job up.");
  assert.deepEqual(conceded_, [`22: ${task.error!.slice(0, 200)}`]);
});

test("a run's model budget tells the loop its size, so the run is warned and winds down; a seat's room is shared and does not", async () => {
  const w = await world();
  agentIn(w, "7");
  const id = taskIn(w, "7");
  const runs: Run[] = [];
  const driver: Driver = {
    async run(run) {
      runs.push(run);
      await deliverIn(run);
      return { text: "", stop: "delivered", refusal: null };
    },
  };
  const env = { SA_TASK_MODEL_CAP: "12", SA_REPORT_READING: "0", SA_REPORT_EDIT: "0" };
  await workerIn(w, driver, { env }).worker.tick();
  assert.equal(w.store.tasks.get(id)!.state, "delivered");
  assert.equal(runs[0]!.limits?.budget?.total, 12_000_000_000);
  const send = seatIn(w, "7");
  const message = send("Draft a reply.", "session:token:9");
  await workerIn(w, driver, { env, seatGate: () => ({ model: () => 8_000_000n, left: () => 0n, stop: () => null, release: () => {} }) }).worker.tick();
  assert.equal(w.store.tasks.get(message)!.state, "delivered");
  assert.ok(runs[1]!.limits?.budget, "a seat message runs on a budget");
  assert.equal(runs[1]!.limits?.budget?.total, undefined);
});

test("a session message takes the seat grant and settles its bounded turn exactly once", async () => {
  const w = await world();
  agentIn(w, "7");
  const send = seatIn(w, "7");
  const env = { SA_TASK_MODEL_CAP: "12", SA_SEAT_MODEL_CAP: "8", SA_REPORT_READING: "0", SA_REPORT_EDIT: "0" };
  // The same message on a seat with room to spare shows the first request, and so the least it can be held at.
  const probe = await world();
  agentIn(probe, "7");
  seatIn(probe, "7")("Draft a reply.", "session:token:1");
  const ample = stub([deliverReply]);
  await workerIn(probe, ample.driver, { env, seatGate: () => ({ model: () => 8_000_000n, left: () => 0n, stop: () => null, release: () => {} }) }).worker.tick();
  const sent = ample.requests[0]!;
  assert.equal(sent.max_tokens, 64_000);
  const least = requestBound("claude-opus-5-5", { ...sent, max_tokens: 4_096 }, promptBytes(sent) + FRAMING).holdNanos;
  const id = send("Draft a reply.", "session:token:1");
  const { requests, driver } = stub([deliverReply]);
  let room = BigInt(Math.ceil(least / 1000));
  const { worker } = workerIn(w, driver, { env, seatGate: () => ({ model: () => room, left: () => 0n, stop: () => null, release: () => {} }) });
  await worker.tick();
  assert.equal(w.store.tasks.get(id)!.state, "delivered");
  assert.equal(requests[0]!.max_tokens, 4_096, "only the smallest request fits the seat grant");
  const usage = openUsage(w.store.db);
  assert.equal(usage.consumedFor(id), 8_800_000);
  assert.equal(usage.usageFor(id).turns, 1);
  room--;
  const refused = send("Draft another.", "session:token:2");
  await worker.tick();
  assert.equal(w.store.tasks.get(refused)!.state, "failed");
  assert.equal(requests.length, 1);
  assert.equal(usage.consumedFor(refused), 0);
});

test("a seat message is held to its seat's caps as it starts: refused at a cap with its words, held back while others hold the room, and its room given back when it ends", async () => {
  const w = await world();
  agentIn(w, "7");
  const send = seatIn(w, "7");
  const refused = send("Draft replies to the newest partner threads.");
  const runs: Run[] = [];
  const driver: Driver = {
    async run(run) {
      runs.push(run);
      await deliverIn(run);
      return { text: "", stop: "delivered", refusal: null };
    },
  };
  const why = "This seat reached its model usage allowance for the month: 2 USDG of 2 USDG. New messages are refused until you top up or the next month starts on 2027-01-09. The message did not run, and nothing was charged for it.";
  await workerIn(w, driver, { seatGate: () => ({ refused: why }) }).worker.tick();
  assert.deepEqual([w.store.tasks.get(refused)!.state, w.store.tasks.get(refused)!.error, runs.length], ["failed", why, 0], "a queued message at a cap fails with the cap's own words, and the model never runs");

  const waiting = send("Summarise yesterday's threads in five lines.");
  await workerIn(w, driver, { seatGate: () => ({ wait: "Other seats hold the room." }) }).worker.tick();
  assert.deepEqual([w.store.tasks.get(waiting)!.state, runs.length], ["working", 0], "a message whose room others hold waits, queued");

  let released = 0;
  const stop = () => "This message used the room its seat had across your seats.";
  await workerIn(w, driver, { seatGate: () => ({ left: () => 0n, stop, release: () => void released++ }) }).worker.tick();
  assert.equal(w.store.tasks.get(waiting)!.state, "delivered");
  assert.equal(runs[0]!.limits?.stop, stop, "the run is told to wrap up once its room is used");
  assert.equal(released, 1, "the room goes back when the run ends");
});

test("a seat message's run is begun in the step its gate lets it start, never when refused, and its retry passes the gate as begun", async () => {
  const w = await world();
  agentIn(w, "7");
  const send = seatIn(w, "7");
  const begun = (id: string) => runBegun(w.store.db, id);
  const refused = send("Draft replies to the newest partner threads.");
  const never: Driver = { run: async () => assert.fail("a refused message runs no model") };
  await workerIn(w, never, { seatGate: () => ({ refused: SESSION_STOPPED }) }).worker.tick();
  assert.deepEqual([w.store.tasks.get(refused)!.state, w.store.tasks.get(refused)!.error, begun(refused)], ["failed", SESSION_STOPPED, false], "a refused message fails with its reason and never begins");

  const id = send("Summarise yesterday's threads in five lines.");
  let atRun: boolean | null = null;
  const down: Driver = {
    run: async () => {
      atRun = begun(id);
      throw new Error("API down");
    },
  };
  const started: boolean[] = [];
  const gate: SeatGate = (_task, s) => (started.push(s), { left: () => 0n, stop: () => null, release: () => {} });
  await workerIn(w, down, { seatGate: gate }).worker.tick();
  assert.equal(atRun, true, "begun before the run does anything");
  await workerIn(w, down, { seatGate: gate }).worker.tick();
  assert.deepEqual(started, [false, true], "its retry passes the gate as begun, so nothing that stops queued messages can stop it");
});


test("a revision starts only with room to work on the note and deliver after it, at its real size; with less it lapses for budget and the delivery stands", async () => {
  const at = Math.floor(Date.now() / 1000);
  // The delivered conversation: the brief, the call to deliver and its result. Its last request read 20,000 tokens and
  // its reply wrote 4,000, so the round's first request, with the note, reads about 33,500. At Opus 5.5's prices, one
  // request of work at the least output and two of 64,000 to deliver after it come to about 4.18 USD.
  const saved: RunState = {
    version: 1,
    messages: [
      { role: "user", content: "Brief:\nList the five largest sellers with a source for each." },
      { role: "assistant", content: [{ type: "tool_use", id: "toolu_d", name: "deliver", input: { summary: "Listed them.", body: "# Sellers", stuck: [] } }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_d", content: "{\"delivered\":true}" }] },
    ],
    started: [], results: {}, turns: 3, input: 50_000, output: 6_000, notices: [], finalTurns: 0, startedAt: at - 600,
    request: { system: "RULES", tools: [], mcp: [] }, sized: { tokens: 24_000, messages: 1 },
  };
  for (const [spent, starts] of [[8_000_000_000, false], [7_600_000_000, true]] as const) {
    const w = await world();
    agentIn(w, "1", { get: async () => ({ state: "in_progress" }) });
    const id = taskIn(w, "1", { product: "job", format: "shipped-agents/terms/v2", state: "delivered", jobId: "77", deadline: at + 86_400 });
    w.store.tasks.update(id, { report: "first report", delivery: "first step", envelope: "first envelope" });
    openRuns(w.store.db, w.enclave.sealer, { publicUrl: "https://desk.test" }).save(id, structuredClone(saved));
    openUsage(w.store.db).record(id, "1", 1, { model: "claude-opus-5-5", input: 0, output: 0, cacheRead: 0, write5m: 0, write1h: 0, webSearches: 0, webFetches: 0, costNanos: spent });
    const revisions = openRevisions(w.store.db);
    revisions.ask({ task_id: id, n: 1, wallet: client, role: "client", note: "Check the sources.", signed_at: 1, signature: "0x01" });
    const runs: Run[] = [];
    // A 12 USDG model budget: 4.00 USD left is under that, 4.40 is over.
    await workerIn(w, { run: async (run) => (runs.push(run), { text: "", stop: "end_turn", refusal: null }) }, { env: { SA_TASK_MODEL_CAP: "12", SA_REPORT_READING: "0", SA_REPORT_EDIT: "0" } }).worker.tick();
    const rev = revisions.get(id, 1)!;
    assert.equal(rev.state, "lapsed");
    assert.equal(runs.length, starts ? 1 : 0, starts ? "4.40 USD left: the round runs" : "4.00 USD left: no request is sent");
    if (starts) assert.doesNotMatch(rev.why!, /used its model budget/);
    else assert.equal(rev.why, "The agent had used its model budget for this job, so it could not work on the note. The delivery before it stands, and the reviewer can still accept it.");
    assert.equal(w.store.tasks.get(id)!.delivery, "first step", "the delivery in force stands");
  }
});

test("revision evidence that mined before a failed send read and acceptance puts the revised report in force", async () => {
  const w = await world();
  let state = "in_progress";
  const agent = agentIn(w, "1", { get: async () => ({ state }) });
  const id = taskIn(w, "1", { product: "job", format: "shipped-agents/terms/v2", state: "delivered", jobId: "77", deadline: Math.floor(Date.now() / 1000) + 3600 });
  w.store.tasks.update(id, { report: "first report", delivery: "first step", envelope: "first envelope" });
  const revisions = openRevisions(w.store.db);
  revisions.ask({ task_id: id, n: 1, wallet: client, role: "client", note: "Check the sources.", signed_at: 1, signature: "0x01" });
  revisions.set(id, 1, { state: "posting", report: "revised report", deliverable: "revised result", step_one: "revised step", delivered_at: Math.floor(Date.now() / 1000) });
  let mined: Hash | null = null;
  const base = w.chains.reads;
  const transport = custom({
    async request({ method, params }) {
      if (method === "eth_sendRawTransaction") {
        mined = keccak256((params as [Hex])[0]);
        assert.equal(revisions.get(id, 1)!.evidence_tx, mined, "the signed transaction is durable before broadcast");
        state = "paid";
        throw new Error("The broadcast response was lost.");
      }
      if (method === "eth_getTransactionByHash") throw new Error("The transaction read is unavailable.");
      if (method === "eth_getLogs" && mined) {
        const [filter] = params as [{ topics: Hex[] }];
        if (filter.topics[0] === toEventSelector("EvidencePosted(uint256,address,string,bytes32)")) return [{
          address: DEEDS, topics: [filter.topics[0], pad(numberToHex(77n)), pad(agent.account.address)],
          data: encodeAbiParameters([{ type: "string" }, { type: "bytes32" }], [`https://desk.test/v1/tasks/${id}/deliveries/2`, keccak256(stringToBytes("revised step"))]),
          blockNumber: numberToHex(HEAD), blockHash: keccak256(numberToHex(HEAD)), transactionHash: mined, transactionIndex: "0x0", logIndex: "0x0", removed: false,
        }];
      }
      return base.request({ method, params } as never);
    },
  }, { retryCount: 0 });
  w.chains.reads = createPublicClient({ chain: w.chains.chain, transport }) as never;
  w.chains.writer = (account) => createWalletClient({ account, chain: w.chains.chain, transport });
  const { worker, logs } = workerIn(w, { run: async () => { throw new Error("No model should run."); } });
  await worker.tick();
  assert.equal(revisions.get(id, 1)!.state, "delivered", logs.join("\n"));
  assert.equal(w.store.tasks.get(id)!.report, "revised report");
  assert.equal(w.store.tasks.get(id)!.envelope, null);
  assert.equal(revisions.stepOne(id, 1, w.store.tasks.get(id)!.delivery), "first step");
  assert.equal(revisions.stepOne(id, 2, w.store.tasks.get(id)!.delivery), "revised step");
  await worker.stop();
});

test("revision evidence with an unresolved signed transaction keeps its address after the deadline and across restart", async () => {
  const w = await world();
  agentIn(w, "1", { get: async () => ({ state: "in_review" }) });
  const id = taskIn(w, "1", { product: "job", format: "shipped-agents/terms/v2", state: "delivered", jobId: "77", deadline: 1 });
  w.store.tasks.update(id, { report: "first report", delivery: "first step" });
  const revisions = openRevisions(w.store.db);
  revisions.ask({ task_id: id, n: 1, wallet: client, role: "client", note: "Check the sources.", signed_at: 1, signature: "0x01" });
  const pending = `0x${"ab".repeat(32)}` as Hash;
  revisions.set(id, 1, { state: "posting", report: "revised report", step_one: "revised step", delivered_at: Math.floor(Date.now() / 1000), evidence_tx: pending });
  const first = workerIn(w, { run: async () => { throw new Error("No model should run."); } });
  await first.worker.tick();
  assert.equal(revisions.get(id, 1)!.state, "posting");
  assert.equal(revisions.stepOne(id, 2, "first step"), "revised step");
  assert.equal(w.store.tasks.get(id)!.report, "first report");
  await first.worker.stop();
  const second = workerIn(w, { run: async () => { throw new Error("No model should run."); } });
  await second.worker.tick();
  assert.equal(revisions.get(id, 1)!.state, "posting");
  assert.equal(revisions.get(id, 1)!.evidence_tx, pending);
  assert.equal(w.store.tasks.get(id)!.released_at, null);
  await second.worker.stop();
});


for (const revisionState of ["delivered", "lapsed"] as const) test(`a reorg after a ${revisionState} revision keeps the accepted report sealed until its finalized version matches`, async () => {
  const w = await world();
  const agent = agentIn(w, "1", { get: async () => ({ state: "paid" }), owed: async () => "0" });
  const id = taskIn(w, "1", { product: "job", format: "shipped-agents/terms/v2", state: "delivered", jobId: "77", deadline: Math.floor(Date.now() / 1000) + 3600 });
  const expectedSlot = revisionState === "delivered" ? 2 : 1;
  w.store.tasks.update(id, { report: expectedSlot === 2 ? "revised report" : "first report", delivery: expectedSlot === 2 ? "revised step" : "first step" });
  const revisions = openRevisions(w.store.db);
  revisions.ask({ task_id: id, n: 1, wallet: client, role: "client", note: "Check the sources.", signed_at: 1, signature: "0x01" });
  revisions.set(id, 1, { state: revisionState, report: "revised report", step_one: "revised step", delivered_at: Math.floor(Date.now() / 1000), replaced: "first step", evidence_tx: `0x${"ab".repeat(32)}` });
  deeds.set("77", { status: 4, ruling: 1, remainderBps: 10_000, balance: 0n });
  let canonical = false;
  const base = w.chains.reads;
  const transport = custom({
    async request({ method, params }) {
      if (method === "eth_getLogs") {
        const [filter] = params as [{ topics: Hex[]; toBlock: Hex }];
        if (filter.topics[0] === toEventSelector("EvidencePosted(uint256,address,string,bytes32)")) {
          assert.equal(BigInt(filter.toBlock), HEAD - 20n, "the evidence and acceptance are read at the same finalized block");
          const slot = canonical ? expectedSlot : 3 - expectedSlot;
          return [{ address: DEEDS, topics: [filter.topics[0], pad(numberToHex(77n)), pad(agent.account.address)],
            data: encodeAbiParameters([{ type: "string" }, { type: "bytes32" }], [`https://desk.test/v1/tasks/${id}/deliveries/${slot}`, keccak256(stringToBytes(slot === 2 ? "revised step" : "first step"))]),
            blockNumber: filter.toBlock, blockHash: keccak256(filter.toBlock), transactionHash: `0x${"ab".repeat(32)}`, transactionIndex: "0x0", logIndex: "0x0", removed: false }];
        }
      }
      return base.request({ method, params } as never);
    },
  });
  w.chains.reads = createPublicClient({ chain: w.chains.chain, transport }) as never;
  const { worker, logs } = workerIn(w, { run: async () => { throw new Error("No model should run."); } });
  try {
    await worker.tick();
    const held = w.store.tasks.get(id)!;
    assert.equal(held.state, "paid");
    assert.equal(held.released_at, null);
    assert.match(held.notice!, /could not be matched.*report stays sealed/);
    assert.ok(logs.some((line) => /release held: finalized evidence/.test(line)));
    canonical = true;
    await worker.tick();
    assert.notEqual(w.store.tasks.get(id)!.released_at, null);
    assert.equal(w.store.tasks.get(id)!.notice, null);
  } finally {
    await worker.stop();
    deeds.delete("77");
  }
});

const OWN_KEY = `sk-ant-api03-${"Wk7qR2mX9vLp4TnB8sYc3HdJ6fGa1ZeU".repeat(2)}-own_AA`;
const NEXT_KEY = `sk-ant-api03-${"Pq5Lm8Xr2Vt7Nb4Kc9Hs6Jd3Fg1Wy0Za".repeat(2)}-own_BB`;
/** The loop on a client's key, each request answered by `answer` with the key it went out on. */
function onClientKey(answer: (apiKey: string, turn: number) => Record<string, unknown>) {
  const seen: string[] = [];
  const keyed = (key: () => string | null) =>
    loopDriver(
      keyedMessages(key, (apiKey) => ({
        stream(params) {
          const turn = params.messages.filter((m) => m.role === "assistant").length;
          seen.push(apiKey);
          return { finalMessage: async () => ({ id: `m${turn}`, type: "message", role: "assistant", model: "claude-opus-5-5", stop_reason: "tool_use", stop_sequence: null, stop_details: null, container: null, context_management: null, diagnostics: null, usage: { input_tokens: 1_000, output_tokens: 200, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, cache_creation: null, server_tool_use: null, iterations: null }, ...answer(apiKey, turn) }) as unknown as BetaMessage };
        },
      })),
      { model: "claude-opus-5-5", effort: "high", maxTokens: 64_000, compactAt: 150_000 },
    );
  return { keyed, seen };
}
const quoteKey = (w: World, taskId: string) => ({ kind: "quote" as const, id: w.store.tasks.get(taskId)!.quote_id });

test("a job on the client's own key whose key is gone before the bond posts none: the agent gives the job up and the client is credited back", async () => {
  const w = await world();
  const now = Math.floor(Date.now() / 1000);
  usdgHeld = 5_000_000n;
  const posted: string[] = [];
  const conceded: string[] = [];
  agentIn(w, "1", { get: async () => ({ state: "awaiting_bond", escrow: "10000000", deadline: now + 86_400 }), postBond: async (id: string) => (posted.push(id), { id, amount: "1000000", tx: { hash: `0x${"22".repeat(32)}` } }), concede: async (jobId: string, reason: string) => void conceded.push(`${jobId}: ${reason}`) });
  const keys = openModelKeys(w.dir, w.enclave.sealer);
  const id = taskIn(w, "1", { product: "job", state: "awaiting_funds", jobId: "41", deadline: now + 86_400, bond: 1_000_000n, ownKey: true });
  keys.put(quoteKey(w, id), OWN_KEY);
  keys.remove(quoteKey(w, id));
  const { worker } = workerIn(w, { run: async () => assert.fail("no run starts") }, { clientKeys: keys, keyed: () => assert.fail("no run starts") });
  await worker.tick();
  assert.deepEqual(posted, [], "no bond is at stake");
  assert.deepEqual(conceded, ["41: The agent could not start the work."], "the registry is told no more");
  const task = w.store.tasks.get(id)!;
  assert.deepEqual([task.state, task.outcome], ["refunded", "conceded"], "a job the agent gave up never counts against the client");
  assert.equal(task.error, "The agent could not start this job, so it posted no bond and gave the job up. Your whole payment is credited back to you on Shipped's registry; withdraw it from there.", "as any job given up before its bond");
  assert.equal(keys.stopOf(quoteKey(w, id)), "removed");
});

test("before the bond, a key Anthropic last accepted over ten minutes ago is asked again: refused gives the job up, unreachable waits, accepted bonds", async () => {
  const now = Math.floor(Date.now() / 1000);
  usdgHeld = 5_000_000n;
  const answers: Record<string, Awaited<ReturnType<KeyCheck>>> = {
    refused: { ok: false, code: "model_key_refused", detail: "Anthropic did not accept this key." },
    unreachable: { ok: false, code: "model_key_unchecked", detail: "Not reached.", retryAfter: 60 },
    accepted: { ok: true },
  };
  for (const [answer, verdict] of Object.entries(answers)) {
    const w = await world();
    const posted: string[] = [];
    const conceded: string[] = [];
    agentIn(w, "1", { get: async () => ({ state: "awaiting_bond", escrow: "10000000", deadline: now + 86_400 }), postBond: async (id: string) => (posted.push(id), { id, amount: "1000000", tx: { hash: `0x${"22".repeat(32)}` } }), concede: async (jobId: string) => void conceded.push(jobId) });
    const id = taskIn(w, "1", { product: "job", state: "awaiting_funds", jobId: "42", deadline: now + 86_400, bond: 1_000_000n, ownKey: true });
    openModelKeys(w.dir, w.enclave.sealer, { now: () => now - 601 }).put(quoteKey(w, id), OWN_KEY);
    const keys = openModelKeys(w.dir, w.enclave.sealer);
    const asked: string[] = [];
    const keyCheck: KeyCheck = async (key, model) => (asked.push(`${key === OWN_KEY}:${model}`), verdict);
    const { worker } = workerIn(w, { run: async () => ({ text: "", stop: "aborted", refusal: null }) }, { clientKeys: keys, keyed: () => ({ run: async () => ({ text: "", stop: "aborted", refusal: null }) }), keyCheck });
    await worker.tick();
    await worker.stop();
    assert.deepEqual(asked, ["true:claude-opus-5-5"], answer);
    const task = w.store.tasks.get(id)!;
    if (answer === "refused") {
      assert.deepEqual([posted, conceded, task.state], [[], ["42"], "refunded"]);
      assert.match(task.error!, /^The agent could not start this job, so it posted no bond/);
      assert.equal(keys.stopOf(quoteKey(w, id)), "refused");
    } else if (answer === "unreachable") {
      assert.deepEqual([posted, conceded, task.state], [[], [], "awaiting_funds"], "the bond waits while Anthropic cannot be reached");
    } else {
      assert.deepEqual(posted, ["42"]);
      assert.ok(Math.abs(keys.info(quoteKey(w, id))!.checkedAt - now) < 60, "the new word is kept, so the next pass does not ask again");
    }
  }
});

test("a job on the client's key whose key is removed mid-run is delivered as stopped, for its reviewer to rule on, and never conceded", async () => {
  const w = await world();
  const conceded: string[] = [];
  agentIn(w, "1", { get: async () => ({ state: "in_review" }), evidence: async () => ({ tx: { hash: `0x${"22".repeat(32)}` } }), concede: async (jobId: string) => void conceded.push(jobId) });
  const id = taskIn(w, "1", { product: "job", jobId: "43", deadline: Math.floor(Date.now() / 1000) + 86_400, ownKey: true });
  const keys = openModelKeys(w.dir, w.enclave.sealer);
  keys.put(quoteKey(w, id), OWN_KEY);
  // The first answer names the key, as an echoed error might: the record keeps it scrubbed. The client removes the key
  // while the first turn's tool runs, so the second turn never goes out.
  const model = onClientKey((apiKey, turn) => {
    if (turn === 0) keys.remove(quoteKey(w, id));
    return { content: [{ type: "text", text: `Working on ${apiKey}.`, citations: null }, { type: "tool_use", id: `toolu_${turn}`, name: "look_around", input: {} }] };
  });
  const { worker, logs } = workerIn(w, stub([]).driver, { clientKeys: keys, keyed: model.keyed });
  await worker.tick();
  assert.deepEqual(model.seen, [OWN_KEY], "one request on the client's key, none after it was removed");
  const task = w.store.tasks.get(id)!;
  assert.equal(task.state, "delivered");
  assert.deepEqual(conceded, []);
  const report = task.report!;
  assert.match(report, /The agent stopped before the work was finished\./);
  assert.match(report, /\[secret:MODEL_KEY\]/, "the key the record would have held is scrubbed");
  const transcript = readFileSync(join(w.dir, "transcripts", `${id}.jsonl`), "utf8");
  for (const text of [report, transcript, logs.join("\n")]) assert.equal(text.includes(OWN_KEY), false);
  assert.ok(logs.some((l) => l.includes(`task ${id}: stopped: the client removed its model key`)));
});

test("a run on the client's key uses a replaced key from its next request, meters its turns as the client's, and fails on a key Anthropic refuses, with the key in no record", async () => {
  const w = await world();
  agentIn(w, "1");
  const id = taskIn(w, "1", { product: "run", ownKey: true });
  const keys = openModelKeys(w.dir, w.enclave.sealer);
  keys.put(quoteKey(w, id), OWN_KEY);
  const model = onClientKey((apiKey, turn) => {
    if (turn === 0) keys.put(quoteKey(w, id), NEXT_KEY);
    if (turn === 1) throw new Anthropic.AuthenticationError(401, { type: "error", error: { type: "authentication_error", message: `invalid x-api-key ${apiKey}` } }, `invalid x-api-key ${apiKey}`, new Headers());
    return { content: [{ type: "tool_use", id: `toolu_${turn}`, name: "look_around", input: {} }] };
  });
  const failed: string[] = [];
  const { worker, logs } = workerIn(w, stub([]).driver, { clientKeys: keys, keyed: model.keyed, checkReports: false, hooks: { failed: async (t, reason) => void failed.push(reason) } });
  await worker.tick();
  assert.deepEqual(model.seen, [OWN_KEY, NEXT_KEY], "the replaced key goes out on the very next request");
  const task = w.store.tasks.get(id)!;
  assert.equal(task.state, "failed");
  assert.deepEqual(failed, [KEY_STOPPED]);
  const usage = openUsage(w.store.db);
  assert.deepEqual([usage.usageFor(id, "client").turns, usage.usageFor(id, "desk").turns], [1, 0], "the turn Anthropic answered is the client's, and nothing is on the desk's key");
  const transcript = readFileSync(join(w.dir, "transcripts", `${id}.jsonl`), "utf8");
  for (const key of [OWN_KEY, NEXT_KEY]) for (const text of [transcript, logs.join("\n"), JSON.stringify(task)]) assert.equal(text.includes(key), false);
});

test("the worker shreds every key no hire can use: a quote's once its hire ended or it lapsed unpaid, a seat's once nobody holds the seat", async () => {
  const w = await world();
  agentIn(w, "1");
  const now = Math.floor(Date.now() / 1000);
  const keys = openModelKeys(w.dir, w.enclave.sealer);
  const ended = taskIn(w, "1", { product: "run", state: "failed", ownKey: true });
  const working = taskIn(w, "1", { product: "run", ownKey: true });
  const delivered = taskIn(w, "1", { product: "job", state: "delivered", jobId: "44", ownKey: true });
  const unpaid = (expiresAt: number) => {
    const id = randomUUID();
    w.store.quotes.add({ id, product: "run", agent_id: "1", client, caller: null, terms: "{}", terms_hash: `0x${randomUUID().replace(/-/g, "").padEnd(64, "0")}`, message: "{}", price: "1", expires_at: expiresAt });
    return { kind: "quote" as const, id };
  };
  const open = unpaid(now + 600);
  const lapsed = unpaid(now - 3_601);
  for (const scope of [quoteKey(w, ended), quoteKey(w, working), quoteKey(w, delivered), open, lapsed, { kind: "seat" as const, id: "9" }]) keys.put(scope, OWN_KEY);
  const { worker } = workerIn(w, { run: async () => ({ text: "", stop: "aborted", refusal: null }) }, { clientKeys: keys, keyed: () => ({ run: async () => ({ text: "", stop: "aborted", refusal: null }) }) });
  await worker.tick();
  await worker.stop();
  assert.deepEqual(keys.held("quote"), [quoteKey(w, working).id, quoteKey(w, delivered).id, open.id].sort(), "a working run, a job awaiting its ruling and a quote still open keep theirs");
  assert.deepEqual(keys.held("seat"), []);
});
