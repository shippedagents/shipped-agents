import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import type { ChildProcess } from "node:child_process";
import { homedir } from "node:os";
import { join } from "node:path";
import { createPublicClient, createTestClient, createWalletClient, defineChain, erc20Abi, getAddress, http, keccak256, parseEther, parseEventLogs, parseUnits, toHex, type Address, type PrivateKeyAccount } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { createClient as createShipped, DEEDS, deedsAbi } from "@shippedcalls/sdk";
import { forkEndpoints, forkPatience, startFork, usdgFromWhale } from "../ops/anvil.ts";
import { USDG } from "../src/chain.ts";
import { createClient } from "../src/client.ts";
import { PART_REFUND, payArgs, REFUND_ABI, REFUND_AFTER, refundOn, spentIn, usableNow, voidArgs, type RefundJob } from "../src/refund.ts";

/**
 * The refund for a hire's failed parts on an anvil fork of Robinhood Chain, against Shipped's live job registry and the
 * live USDG: a client collects it from an accepted job with no desk running, and USDG takes each number once. Off unless
 * SA_FORK_TEST=1. Every key is fresh.
 */
const enabled = process.env.SA_FORK_TEST === "1";
const skip = !enabled && "set SA_FORK_TEST=1 to run on a fork of Robinhood Chain";
const PORT = 8717;
const LOCAL = `http://127.0.0.1:${PORT}`;
const chain = defineChain({ id: 4663, name: "fork", nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 }, rpcUrls: { default: { http: [LOCAL] } } });
const pub = createPublicClient({ chain, transport: http(LOCAL, { timeout: 120_000 }), pollingInterval: 250 });
const fork = createTestClient({ chain, mode: "anvil", transport: http(LOCAL, { timeout: 120_000 }) });
const fresh = () => privateKeyToAccount(generatePrivateKey());
const balance = (who: Address) => pub.readContract({ address: USDG, abi: erc20Abi, functionName: "balanceOf", args: [who] });
const WINDOW = 3_600;

let anvil: ChildProcess | null = null;
before(async () => {
  if (enabled) anvil = await startFork(process.env.ANVIL_BIN || join(homedir(), ".foundry/versions/stable/anvil"), forkEndpoints(), PORT, { patience: forkPatience(), args: ["--no-storage-caching"] });
});
after(() => void anvil?.kill());

/** A 100 USDG job on the live registry with a 10 USDG bond, whose two parts of five failed, and the order for them. */
async function job() {
  const [agent, client, reviewer] = [fresh(), fresh(), fresh()];
  for (const [who, usdg] of [[agent, 10], [client, 100], [reviewer, 0]] as const) {
    await fork.setBalance({ address: who.address, value: parseEther("1") });
    if (usdg) await usdgFromWhale(LOCAL, who.address, parseUnits(String(usdg), 6));
  }
  const shipped = (account: PrivateKeyAccount) => createShipped({ account, chainId: 4663, rpc: [LOCAL] }).jobs;
  const deadline = Number((await pub.getBlock()).timestamp) + 7_200;
  const { id } = await shipped(agent).open({ title: "Parts that failed", brief: "A job opened to read what comes back for its failed parts.", client: client.address, amount: 100_000_000n, deadline, reviewer: reviewer.address, reviewWindow: WINDOW, workerBond: 10_000_000n, bondAfterFunding: true, silenceReturnsBond: true });
  await shipped(client).fund(id, { amount: 100_000_000n, reviewers: [reviewer.address], worker: agent.address, client: client.address, maxReviewerFee: 0n, minWorkerBond: 10_000_000n, bondAfterFunding: true, silenceReturnsBond: true }, { maxFund: 100_000_000n });
  await shipped(agent).postBond(id);
  const { feeBps } = (await pub.readContract({ address: DEEDS, abi: deedsAbi, functionName: "getDeed", args: [BigInt(id)] })) as { feeBps: number };
  const about: RefundJob = { chainId: 4663, jobId: id, client: client.address, agentWallet: agent.address, rule: { rule: PART_REFUND, from: deadline + WINDOW + REFUND_AFTER, feeFrom: "shipped" }, price: 100_000_000n, bond: 10_000_000n, feeBps, shares: Array(5).fill("20000000") };
  const refund = (await refundOn(agent, about, [2, 5], 1))!;
  const stepOne = JSON.stringify({ jobId: id, refund });
  await shipped(agent).evidence(id, "https://desk.test/v1/tasks/1/deliveries/1", keccak256(toHex(stepOne)));
  return { agent, client, reviewer, id, refund, stepOne, shipped };
}
const alone = (wallet: PrivateKeyAccount) => createClient({ desk: "https://desk.gone", chainId: 4663, rpc: LOCAL, wallet, fetch: async () => { throw new Error("the desk is gone"); } });
const call = async (by: PrivateKeyAccount, functionName: "transferWithAuthorization" | "cancelAuthorization", args: readonly unknown[]) => {
  const hash = await createWalletClient({ account: by, chain, transport: http(LOCAL) }).writeContract({ address: USDG, abi: REFUND_ABI, functionName, args } as never);
  return pub.waitForTransactionReceipt({ hash });
};

test("with no desk, a client collects the refund of an accepted job from the live registry and USDG, and only once", { skip, timeout: 300_000 }, async () => {
  const { agent, client, reviewer, id, refund, stepOne, shipped } = await job();
  assert.equal(refund.amount, "40000000");
  await assert.rejects(alone(client).collectRefund("1", { stepOne }), /is not accepted on chain/);
  await shipped(reviewer).accept(id, "Three of five parts, as listed.");
  assert.equal(await balance(agent.address), 0n, "the agent's pay waits on the registry");
  await assert.rejects(alone(client).collectRefund("1", { stepOne }), /can be sent by anyone from/);

  await fork.setNextBlockTimestamp({ timestamp: BigInt(refund.order.validAfter) + 1n });
  await fork.mine({ blocks: 1 });
  const before = await balance(client.address);
  const sent = await alone(client).collectRefund("1", { stepOne });
  assert.ok(sent.tx);
  assert.equal((await balance(client.address)) - before, 40_000_000n);
  // Price and bond less the registry's 1%, less the refund: the bond is whole, and the pay bore the fee and the refund.
  assert.equal(await balance(agent.address), 110_000_000n - 1_100_000n - 40_000_000n);
  assert.deepEqual(await alone(client).collectRefund("1", { stepOne }), { ...sent, state: "paid" }, "asked again, it names the payment and sends nothing");

  // A spent number is taken by the live token without an error, and moves nothing: a receipt alone proves no payment.
  const again = await call(client, "transferWithAuthorization", payArgs(refund.order)).catch(() => null);
  if (again) assert.deepEqual(parseEventLogs({ abi: REFUND_ABI, logs: again.logs, eventName: "Transfer" }), []);
  assert.equal((await balance(client.address)) - before, 40_000_000n);
});

test("the desk's prompt payment spends the order's number on the live USDG, and a cancelled number pays nothing", { skip, timeout: 300_000 }, async () => {
  const { agent, client, reviewer, id, refund, shipped } = await job();
  await shipped(reviewer).accept(id, "Three of five parts, as listed.");
  await shipped(agent).collect();
  const before = await balance(client.address);
  const soon = Number((await pub.getBlock()).timestamp) + 600;
  const paid = await call(agent, "transferWithAuthorization", payArgs(await usableNow(agent, 4663, refund.order, soon)));
  assert.equal((await balance(client.address)) - before, 40_000_000n);
  assert.deepEqual(spentIn(paid, refund.order), { how: "paid", tx: paid.transactionHash }, "the live token logs the number's use and the transfer to the client");

  const other = await job();
  const cancelled = await call(other.agent, "cancelAuthorization", await voidArgs(other.agent, 4663, other.refund.order));
  assert.equal(await pub.readContract({ address: USDG, abi: REFUND_ABI, functionName: "authorizationState", args: [other.agent.address, other.refund.order.nonce] }), true);
  assert.deepEqual(spentIn(cancelled, other.refund.order), { how: "cancelled", tx: cancelled.transactionHash }, "and the cancellation of its number");
  await other.shipped(other.reviewer).accept(other.id, "Three of five parts, as listed.");
  assert.deepEqual(await alone(other.client).collectRefund("1", { stepOne: other.stepOne }), { amount: 40_000_000n, to: getAddress(other.client.address), state: "cancelled", tx: cancelled.transactionHash, instead: null }, "the client is told it was cancelled, and in which transaction");
  await usdgFromWhale(LOCAL, other.agent.address, 40_000_000n);
  const held = await balance(other.client.address);
  await fork.setNextBlockTimestamp({ timestamp: BigInt(Math.max(refund.order.validAfter, other.refund.order.validAfter)) + 1n });
  await fork.mine({ blocks: 1 });
  for (const order of [refund.order, other.refund.order]) await call(client, "transferWithAuthorization", payArgs(order)).catch(() => null);
  assert.equal((await balance(client.address)) - before, 40_000_000n, "the dated order adds nothing to what the desk paid");
  assert.equal(await balance(other.client.address), held, "and a cancelled one pays nothing");
});
