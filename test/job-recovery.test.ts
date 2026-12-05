import { after, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createPublicClient, createWalletClient, custom, decodeFunctionData, encodeAbiParameters, encodeFunctionResult, http, keccak256, numberToHex, pad, parseAbi, toEventSelector, zeroAddress, type Address, type Hash, type Hex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { jobMilestone } from "@shippedcalls/sdk";
import type { Agent } from "../src/agents.ts";
import { chainOf, DEEDS, USDG, type Chains } from "../src/chain.ts";
import { DEV_PRICES, loadConfig } from "../src/config.ts";
import { createDesk, type Pool } from "../src/desk.ts";
import { books as openBooks } from "../src/ledger.ts";
import { limiter } from "../src/limits.ts";
import { jobSuffix } from "../src/quote.ts";
import { bondRule, policyOf } from "../src/policy.ts";
import { openStore } from "../src/store.ts";

const deedAbi = parseAbi([
  "struct Terms { string title; string milestone; address project; uint8 projectKind; address asset; uint64 deadline; address verifier; address backupVerifier; address appealPanel; address check; bytes checkData; address refundTo; uint16 defaultRemainderBps; uint16 refundCapBps; bool allowPartial; uint32 verifierGrace; uint32 backupGrace; uint32 appealWindow; uint32 panelWindow; uint128 appealBond; uint128 verifierFee; address[] refundExcluded; }",
  "struct Deed { address creator; uint8 status; uint8 ruling; uint16 remainderBps; uint16 feeBps; bool overturned; uint64 createdAt; uint64 ruledAt; uint64 appealedAt; uint64 settledAt; uint64 checkMetAt; uint64 windowEnd; address ruledBy; address appellant; uint256 balance; Terms terms; }",
  "function getDeed(uint256 deedId) view returns (Deed)",
]);
const TRANSFER = toEventSelector("Transfer(address,address,uint256)");

const dirs: string[] = [];
after(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));

/**
 * Shipped's job registry as the recovery reads it: jobs minted to the agent at a block, and the head the node is at.
 */
function deedsChain(agent: Address) {
  const state = { head: 0x10n, deeds: new Map<bigint, { milestone: string; block: bigint }>() };
  const transport = custom({
    async request({ method, params }: { method: string; params?: unknown }) {
      if (method === "eth_chainId") return "0x1237";
      if (method === "eth_blockNumber") return numberToHex(state.head);
      if (method === "eth_getBlockByNumber") return { number: numberToHex(state.head), hash: keccak256(numberToHex(state.head)), timestamp: numberToHex(Math.floor(Date.now() / 1000)), transactions: [] };
      if (method === "eth_getTransactionCount") return "0x0";
      if (method === "eth_getBalance") return numberToHex(10n ** 18n);
      if (method === "eth_getLogs") {
        const [{ fromBlock, toBlock }] = params as [{ fromBlock: Hex; toBlock: Hex }];
        return [...state.deeds]
          .filter(([, d]) => d.block >= BigInt(fromBlock) && d.block <= BigInt(toBlock))
          .map(([id, d]) => ({ address: DEEDS, topics: [TRANSFER, pad(zeroAddress), pad(agent), pad(numberToHex(id * 2n))], data: "0x", blockNumber: numberToHex(d.block), blockHash: keccak256(numberToHex(d.block)), transactionHash: keccak256(numberToHex(id)), transactionIndex: "0x0", logIndex: "0x0", removed: false }));
      }
      if (method === "eth_call") {
        const [{ to, data }] = params as [{ to: Address; data: Hex }];
        if (to.toLowerCase() === USDG.toLowerCase()) return encodeAbiParameters([{ type: "uint256" }], [10n ** 12n]);
        const { args } = decodeFunctionData({ abi: deedAbi, data });
        const milestone = state.deeds.get(args[0] as bigint)!.milestone;
        const terms = { title: "Job", milestone, project: zeroAddress, projectKind: 0, asset: USDG, deadline: 0n, verifier: zeroAddress, backupVerifier: zeroAddress, appealPanel: zeroAddress, check: zeroAddress, checkData: "0x", refundTo: zeroAddress, defaultRemainderBps: 0, refundCapBps: 0, allowPartial: false, verifierGrace: 0, backupGrace: 0, appealWindow: 0, panelWindow: 0, appealBond: 0n, verifierFee: 0n, refundExcluded: [] } as const;
        return encodeFunctionResult({ abi: deedAbi, functionName: "getDeed", result: { creator: agent, status: 1, ruling: 0, remainderBps: 0, feeBps: 100, overturned: false, createdAt: 0n, ruledAt: 0n, appealedAt: 0n, settledAt: 0n, checkMetAt: 0n, windowEnd: 0n, ruledBy: zeroAddress, appellant: zeroAddress, balance: 0n, terms } });
      }
      throw new Error(`fake chain: ${method}`);
    },
  });
  return { state, transport };
}

/**
 * A desk with one job task whose opening was cut short after it recorded its intent: the job may or may not be on
 * chain, and the next pass has to find it from the jobs minted to the agent.
 */
function cutShort() {
  const dir = mkdtempSync(join(tmpdir(), "sa-recover-"));
  dirs.push(dir);
  const account = privateKeyToAccount(generatePrivateKey());
  const chain = deedsChain(account.address);
  const config = loadConfig({ ...DEV_PRICES, SA_DATA_DIR: dir, SA_PUBLIC_URL: "https://desk.test" });
  const reads = createPublicClient({ chain: chainOf(4663, ["http://127.0.0.1:1"]), transport: chain.transport });
  const chains: Chains = { chain: chainOf(4663, ["http://127.0.0.1:1"]), urls: [], reads: reads as never, writer: (a) => createWalletClient({ account: a, chain: chainOf(4663, ["http://127.0.0.1:1"]), transport: http("http://127.0.0.1:1") }) };
  const store = openStore(dir);
  const opened: unknown[] = [];
  const agent = { id: 1n, row: { agent_id: "1", wallet: account.address, key_name: "k1", kind: "pool", status: "active", evidence: null, created_at: 0 }, account, shipped: { jobs: { open: async (input: unknown) => (opened.push(input), { id: "99", tx: { hash: `0x${"99".repeat(32)}` } }) } } } as unknown as Agent;
  const pool = { get: () => agent, pick: () => agent, registry: zeroAddress, reader: {}, deskWrites: {}, attest: async () => `0x${"00".repeat(32)}` } as unknown as Pool;
  const desk = createDesk({ config, chains, store, pool, books: openBooks(join(dir, "ledgers")), policy: policyOf(config.caps, [], { bond: bondRule(config) }), provider: zeroAddress, till: {} as never, limits: limiter(store.db), holdings: {} as never, usage: {} as never });

  const quoteId = randomUUID();
  const termsHash = keccak256(`0x${randomUUID().replace(/-/g, "")}`);
  const price = 10_000_000n;
  const bond = 1_000_000n;
  const terms = { product: "job", title: "Market scan", brief: "Find the five largest x402 sellers on Base and list them with sources.", price: { amount: price.toString() }, deadline: Math.floor(Date.now() / 1000) + 86_400, review: { reviewer: privateKeyToAccount(generatePrivateKey()).address, reviewerFee: "0", window: 3_600, workerBond: bond.toString() } };
  store.quotes.add({ id: quoteId, product: "job", agent_id: "1", client: privateKeyToAccount(generatePrivateKey()).address, caller: null, terms: JSON.stringify(terms), terms_hash: termsHash, message: "{}", price: price.toString(), expires_at: 0 });
  const id = randomUUID();
  store.tasks.add({ id, product: "job", quote_id: quoteId, engagement_id: "7", agent_id: "1", client: zeroAddress, job_id: null, payment_key: null, signature: null, parent: null, brief: null, state: "opening" });
  store.tasks.update(id, { intent_block: 0x11 });
  const uri = `${config.publicUrl}/v1/terms/${termsHash}`;
  const ours = jobMilestone(`${terms.brief}${jobSuffix("7", uri)}`, price, bond);
  return { desk, store, reads, chain, id, uri, ours, price, bond, opened };
}

test("a lost job id is recovered only from a job whose milestone is exactly what the desk wrote", async () => {
  const t = cutShort();
  // Another client's job, opened by the same agent, whose brief quotes this task's terms address.
  t.chain.state.deeds.set(41n, { milestone: jobMilestone(`See Terms: ${t.uri} for context.${jobSuffix("8", "https://desk.test/v1/terms/0xother")}`, t.price, t.bond), block: 0x12n });
  t.chain.state.deeds.set(42n, { milestone: t.ours, block: 0x13n });
  t.chain.state.head = 0x14n;
  await t.desk.advance(t.store.tasks.get(t.id)!);
  const task = t.store.tasks.get(t.id)!;
  assert.equal(task.state, "awaiting_funds");
  assert.equal(task.job_id, "42");
  assert.equal(t.opened.length, 0, "the job is not opened again");
});

test("a job that landed after the head a cached read gave is still found, never opened a second time", async () => {
  const t = cutShort();
  t.chain.state.head = 0x11n;
  assert.equal(await t.reads.getBlockNumber(), 0x11n, "another reader leaves this head in the client's cache");
  t.chain.state.deeds.set(42n, { milestone: t.ours, block: 0x12n });
  t.chain.state.head = 0x13n;
  await t.desk.advance(t.store.tasks.get(t.id)!);
  assert.equal(t.store.tasks.get(t.id)!.job_id, "42");
  assert.equal(t.opened.length, 0);
});
