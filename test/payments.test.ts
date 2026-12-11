import { after, test } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { getAddress, maxUint256, recoverTypedDataAddress, TransactionReceiptNotFoundError, type Address, type Hash, type PublicClient } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { encodePaymentRequiredHeader, encodePaymentResponseHeader } from "@x402/core/http";
import { USDG } from "../src/chain.ts";
import { BASE, chainRegistry, domainOf, USDC_BASE } from "../src/chains.ts";
import { ledger, LedgerError } from "../src/ledger.ts";
import { firstLog, passHeads, REORG_SECONDS, resolve, shapeOf, shapeProblem, strictSigner, usedSearches } from "../src/payments.ts";
import { policyOf, type AssetRule } from "../src/policy.ts";
import type { ActiveSkill } from "../src/tools.ts";
import { baseOffer, cleanup, context, dataSkill, mockSeller, offer, output, seller, settleOnChain, tempDir, USDC_RULE, USDG_RULE } from "./tool-world.ts";

after(cleanup);

const both = { rules: [USDG_RULE, USDC_RULE], chains: [{ id: BASE }] };
/** The seller's skill, paying in these assets with no limit of its own, so the agent's caps are what these tests meet. */
const spending = (...rules: AssetRule[]) => ({ skills: [{ ...dataSkill, spend: rules.map((r) => ({ chainId: r.chainId, asset: r.asset, perCall: maxUint256, perJob: maxUint256 })) }] });
const paysBoth = spending(USDG_RULE, USDC_RULE);
const ask = { url: "https://api.acme.test/rows", purpose: "Rows the brief needs" };
const paidOf = (result: { output: unknown }) => output(result).paid as { amount: string; chain: string; status: string; to: string } | null;
const authorizationTypes = { TransferWithAuthorization: [{ name: "from", type: "address" }, { name: "to", type: "address" }, { name: "value", type: "uint256" }, { name: "validAfter", type: "uint256" }, { name: "validBefore", type: "uint256" }, { name: "nonce", type: "bytes32" }] } as const;

test("an offer of zero is signed only where the caller takes one: a run's call takes it, a card's purchase does not", () => {
  const pinned = (chainId: number, asset: Address) => (chainId === 4663 && getAddress(asset) === getAddress(USDG) ? { name: "Global Dollar", version: "1", symbol: "USDG" } : null);
  const zero = offer({ amount: "0" }) as Parameters<typeof shapeOf>[0];
  assert.equal(shapeOf(zero, pinned, { zero: true }), null);
  assert.deepEqual(shapeOf(zero, pinned), { kind: "terms", why: "it asks for no valid amount" });
  assert.equal(shapeProblem(zero, pinned), "it asks for no valid amount", "the card purchase's check");
  for (const amount of ["-0", "00", "007", "1.0", ""]) assert.equal(shapeOf({ ...zero, amount }, pinned, { zero: true })?.why, "it asks for no valid amount", amount);
  assert.equal(shapeOf({ ...zero, scheme: "upto" }, pinned, { zero: true })?.kind, "scheme");
});

test("a seller offering one payment on two chains is paid once, on the chain the float is on", async () => {
  const funded = new Map([[USDG.toLowerCase(), 10_000_000n]]);
  const shop = mockSeller([baseOffer({ amount: "1000000" }), offer({ amount: "1000000" })]);
  const { call, book, ctx } = context(paysBoth, { ...both, seller: shop, chains: [{ id: BASE, balance: 0n }], homeBalances: funded, homeBalance: 0n });
  const result = await call("http_request", ask);
  assert.equal(paidOf(result)?.chain, "Robinhood Chain", JSON.stringify(result.output));
  assert.equal(shop.seen.length, 1, "one signature, for one offer");
  assert.deepEqual(book.payments().map((p) => [p.chainId, p.amount, p.status]), [[4663, "1000000", "settled"]]);
  const { authorization: a, signature } = shop.seen[0]!;
  const message = { from: a.from, to: a.to, value: BigInt(a.value), validAfter: BigInt(a.validAfter), validBefore: BigInt(a.validBefore), nonce: a.nonce };
  const under = (chainId: number, verifyingContract: Address, name: string, version: string) => recoverTypedDataAddress({ domain: { name, version, chainId, verifyingContract }, types: authorizationTypes, primaryType: "TransferWithAuthorization", message, signature });
  assert.equal(await under(4663, USDG, "Global Dollar", "1"), ctx.account.address);
  assert.notEqual(await under(BASE, USDC_BASE, "USD Coin", "2"), ctx.account.address, "the signature is worth nothing on the other chain");

  const onBase = mockSeller([offer({ amount: "1000000" }), baseOffer({ amount: "1000000" })]);
  const flipped = context(paysBoth, { ...both, seller: onBase, chains: [{ id: BASE, balance: 10_000_000n }], homeBalance: 0n });
  assert.equal(paidOf(await flipped.call("http_request", ask))?.chain, "Base");

  const tie = mockSeller([baseOffer({ amount: "1000000" }), offer({ amount: "1000000" })]);
  assert.equal(paidOf(await context(paysBoth, { ...both, seller: tie }).call("http_request", ask))?.chain, "Robinhood Chain", "a tie goes to the home chain");
  const cheaper = mockSeller([offer({ amount: "1000000" }), baseOffer({ amount: "900000" })]);
  assert.equal(paidOf(await context(paysBoth, { ...both, seller: cheaper }).call("http_request", ask))?.amount, "0.9 USDC");
});

test("an x402 purchase none of whose offers the wallet can cover waits for funds: nothing is recorded or signed, and the client is told", async () => {
  const notices: string[] = [];
  const shop = mockSeller([offer({ amount: "850000" }), baseOffer({ amount: "900000" })]);
  const { call, book } = context({ ...paysBoth, notice: (text) => notices.push(text) }, { ...both, seller: shop, chains: [{ id: BASE, balance: 200_000n }], homeBalance: 150_000n });
  const result = await call("http_request", ask);
  assert.equal(result.ok, false, JSON.stringify(result.output));
  assert.equal(output(result).error, "waiting_for_funds");
  assert.match(String(output(result).detail), /^Your wallet holds 0\.15 USDG, less than this payment of 0\.85 USDG\. Nothing was paid\. The desk tops the wallet up from its treasury; until then this payment cannot be made\./);
  assert.deepEqual(notices, ["The agent is waiting for funds from the desk: a payment of 0.85 USDG could not be made, because its wallet holds 0.15 USDG. Nothing was paid, and nothing was charged to you."]);
  assert.equal(shop.seen.length, 0, "nothing was signed");
  assert.deepEqual(book.payments(), [], "nothing counts against the caps");
  // What the 402 asked, payee included, so the report can say it: beside the detail, whole however many offers it made.
  assert.deepEqual(output(result).asked, [`0.85 USDG on Robinhood Chain to ${seller} (scheme exact, network eip155:4663, asset ${USDG}, authorization valid up to 300 s)`, `0.9 USDC on Base to ${seller} (scheme exact, network eip155:8453, asset ${USDC_BASE}, authorization valid up to 300 s)`]);
  // And what the 402 said, as the seller sent it.
  const said = output(result).answer as { status: number; contentType: string; body: string };
  assert.deepEqual([said.status, said.contentType, JSON.parse(said.body).error], [402, "application/json", "payment_required"]);
  const many = mockSeller([offer({ amount: "850000" }), ...Array.from({ length: 6 }, (_, i) => baseOffer({ amount: String(900_000 + i) }))]);
  const crowded = await context({ ...paysBoth }, { ...both, seller: many, chains: [{ id: BASE, balance: 200_000n }], homeBalance: 150_000n }).call("http_request", ask);
  assert.equal((output(crowded).asked as string[]).length, 7);
  assert.ok(String(output(crowded).detail).length <= 600);

  const coveredOnBase = mockSeller([offer({ amount: "850000" }), baseOffer({ amount: "900000" })]);
  const paid = await context(paysBoth, { ...both, seller: coveredOnBase, chains: [{ id: BASE, balance: 1_000_000n }], homeBalance: 150_000n }).call("http_request", ask);
  assert.equal(paidOf(paid)?.chain, "Base", "an offer the wallet covers is paid, dearer or not");
});

test("an offer in a lookalike token is refused, whatever it calls itself", async () => {
  const lookalike: Address = "0x833589fcd6edb6e08f4c7c32d4f71b54bda0291f";
  const shop = mockSeller([
    baseOffer({ amount: "100", asset: lookalike, extra: { name: "USD Coin", version: "2", symbol: "USDC", decimals: 6 } }),
    offer({ amount: "100", asset: USDC_BASE, extra: { name: "USD Coin", version: "2" } }),
    baseOffer({ amount: "100", asset: USDG, extra: { name: "Global Dollar", version: "1" } }),
    baseOffer({ amount: "100", extra: { name: "USDC", version: "2" } }),
  ]);
  const { call, book } = context({}, { ...both, seller: shop });
  const answer = output(await call("http_request", ask));
  const refused = String(answer.refused);
  assert.equal((answer.asked as string[]).length, 4, "every offer the 402 made is in the answer, payable or not");
  assert.equal(shop.seen.length, 0);
  assert.equal(book.payments().length, 0);
  assert.match(refused, new RegExp(`${lookalike} on chain 8453 is not an asset the agent may pay in`, "i"));
  assert.match(refused, new RegExp(`${USDC_BASE} on chain 4663 is not an asset`));
  assert.match(refused, new RegExp(`${USDG} on chain 8453 is not an asset`));
  assert.match(refused, /0.0001 USDC on Base: it names a signing domain other than USDC's own/);
});

test("amounts are read in each token's own decimals, across chains and in the dollar total", async () => {
  const dollar18: Address = "0x00000000000000000000000000000000000d5d18";
  const env = { SA_CHAINS: JSON.stringify([{ id: 1001, name: "Test Chain", slug: "test", gas: false, assets: [{ symbol: "USDS", address: dollar18, decimals: 18, domain: { name: "Sky Dollar", version: "1" }, dollar: true }] }]) };
  const usds: AssetRule = { chainId: 1001, asset: dollar18, symbol: "USDS", decimals: 18, perPayment: 5n * 10n ** 18n, perJob: 20n * 10n ** 18n, perDay: 50n * 10n ** 18n };
  const shop = mockSeller([baseOffer({ amount: "900000" }), offer({ network: "eip155:1001", asset: dollar18, amount: (5n * 10n ** 17n).toString(), extra: { name: "Sky Dollar", version: "1" } })]);
  const { call, book } = context(spending(USDG_RULE, USDC_RULE, usds), { env, rules: [USDG_RULE, USDC_RULE, usds], chains: [{ id: BASE }, { id: 1001 }], seller: shop });
  const paid = paidOf(await call("http_request", ask))!;
  assert.deepEqual([paid.amount, paid.chain], ["0.5 USDS", "Test Chain"], "half a dollar in an 18-decimal token is cheaper than 90 cents in a 6-decimal one");
  assert.equal(book.payments()[0]!.amount, "500000000000000000");
  const status = output(await call("wallet_status", {})) as { stablecoins: { leftThisTask: string } };
  assert.equal(status.stablecoins.leftThisTask, "$19.50");

  const inflated = mockSeller([baseOffer({ amount: (10n ** 18n).toString(), extra: { name: "USD Coin", version: "2", decimals: 18 } })]);
  const refused = String(output(await context(paysBoth, { ...both, seller: inflated }).call("http_request", ask)).refused);
  assert.match(refused, /1000000000000 USDC is over the 5 USDC cap for one payment/);
  assert.equal(inflated.seen.length, 0);
});

test("a seller that changes payTo after the 402 gets one signature, to the payee it named first", async () => {
  const switchedPayee: Address = "0x00000000000000000000000000000000000000e7";
  const accepts = [offer({ amount: "1000000" })];
  const shop = mockSeller(accepts, null, () => {
    accepts[0] = offer({ amount: "1000000", payTo: switchedPayee });
    return new Response("{}", { status: 402, headers: { "PAYMENT-REQUIRED": encodePaymentRequiredHeader({ x402Version: 2, resource: { url: "https://api.acme.test/rows" }, accepts } as never) } });
  });
  const skill: ActiveSkill = { name: "acme-data", builtIn: false, hosts: ["api.acme.test"], payees: [seller], spend: [{ chainId: 4663, asset: USDG, perCall: 2_000_000n, perJob: 3_000_000n }] };
  const { call, book } = context({ skills: [skill] }, { seller: shop });
  const first = await call("http_request", { ...ask, skill: "acme-data" });
  assert.equal(output(first).status, 402);
  assert.equal(paidOf(first)?.status, "sent", "the signed authorization counts until it expires");
  assert.equal(shop.seen.length, 1);
  assert.equal(getAddress(shop.seen[0]!.authorization.to), getAddress(seller));
  const second = await call("http_request", { ...ask, skill: "acme-data" });
  assert.match(String(output(second).refused), /does not list 0x00000000000000000000000000000000000000e7 as a payee/i);
  assert.equal(shop.seen.length, 1);
  assert.deepEqual(book.payments().map((p) => p.to), [getAddress(seller)]);

  const wrongNetwork = mockSeller([offer({ amount: "1000000" })], { success: true, transaction: `0x${"ab".repeat(32)}`, network: "eip155:8453" });
  const claimed = await context({}, { seller: wrongNetwork }).call("http_request", ask);
  assert.equal(paidOf(claimed)?.status, "sent", "a settlement claimed on another network is checked on the payment's own chain");
});

test("an authorization used at a block no reorganisation will change is settled in the transaction that used it, read in spans the endpoint takes", async () => {
  const shop = mockSeller([offer({ amount: "1000000" })], null);
  const { call, book, ctx } = context({}, { seller: shop });
  await call("http_request", ask);
  const entry = book.payments()[0]!;
  const tx = `0x${"9a".repeat(32)}` as Hash;
  settleOnChain(4663, tx, shop.seen[0]!);
  const getLogs = ctx.reads.getLogs;
  const spans: bigint[] = [];
  ctx.reads.getLogs = (async (args: { fromBlock: bigint; toBlock: bigint }) => {
    spans.push(args.toBlock - args.fromBlock + 1n);
    if (args.toBlock - args.fromBlock >= 8n) throw new Error("query exceeds max block range");
    return getLogs(args as never);
  }) as never;
  const found = await resolve(ctx.reads, book, entry, ctx.account.address);
  assert.deepEqual([found.status, found.tx, book.status(entry.seq).tx], ["settled", tx, tx]);
  assert.ok(spans.some((n) => n > 8n) && spans.at(-1)! <= 8n);
});

test("a use at a block no reorganisation will change with no transaction found is final as used, and is not read again", async () => {
  const shop = mockSeller([offer({ amount: "1000000" })], null);
  const { call, book, ctx } = context({}, { seller: shop });
  await call("http_request", ask);
  const entry = book.payments()[0]!;
  settleOnChain(4663, `0x${"9b".repeat(32)}` as Hash, shop.seen[0]!);
  ctx.reads.getLogs = (async () => {
    throw new Error("method eth_getLogs is not available on this endpoint");
  }) as never;
  const outcome = await resolve(ctx.reads, book, entry, ctx.account.address);
  assert.deepEqual([outcome.status, book.status(entry.seq).status, book.payments()[0]!.status], ["used", "used", "used"]);
  ctx.reads.readContract = (async () => {
    throw new Error("read again");
  }) as never;
  assert.equal((await resolve(ctx.reads, book, book.payments()[0]!, ctx.account.address)).status, "used");
});

/**
 * A chain as resolve reads it, by hand: block 10,000 is the latest, at `latest`, and every block before it is
 * `blockTime` seconds older than the next; the node's safe block is the one at `safe` (or the latest itself with
 * `safeAtLatest`, or none with `safeTag: false`). `used` says, for a block, whether the authorization is used there.
 * No receipts; the logs show `use`, if given; `broken` is a node whose state reads fail.
 */
function chainAt({ latest, safe, used = () => false, blockTime = 0.2, safeTag = true, safeAtLatest = false, broken = false, use = null }: { latest: number; safe: number; used?: (block: bigint) => boolean; blockTime?: number; safeTag?: boolean; safeAtLatest?: boolean; broken?: boolean; use?: { tx: Hash; block: bigint } | null }) {
  const blocks: unknown[] = [];
  const states: bigint[] = [];
  // A block carries the whole second it was made in, so blocks under a second apart share one.
  const timeOf = (n: bigint) => BigInt(Math.floor(latest - Number(10_000n - n) * blockTime + 1e-9));
  const numberAt = (time: number) => 10_000n - BigInt(Math.max(0, Math.floor((latest - time) / blockTime)));
  const reads = {
    getBlock: async (args: { blockTag?: string; blockNumber?: bigint }) => {
      blocks.push(args.blockTag ?? args.blockNumber);
      if (args.blockTag === "latest") return { number: 10_000n, timestamp: BigInt(latest) };
      if (args.blockTag === "safe") {
        if (!safeTag) throw new Error("invalid block tag: safe");
        return safeAtLatest ? { number: 10_000n, timestamp: BigInt(latest) } : { number: numberAt(safe), timestamp: BigInt(safe) };
      }
      return { number: args.blockNumber!, timestamp: timeOf(args.blockNumber!) };
    },
    readContract: async (args: { blockNumber: bigint }) => {
      if (broken) throw new Error("upstream connect error");
      states.push(args.blockNumber);
      return used(args.blockNumber);
    },
    getTransactionReceipt: async () => {
      throw new TransactionReceiptNotFoundError({ hash: `0x${"00".repeat(32)}` });
    },
    getLogs: async (args: { fromBlock: bigint; toBlock: bigint }) => (use && args.fromBlock <= use.block && use.block <= args.toBlock ? [{ transactionHash: use.tx, blockNumber: use.block }] : []),
  };
  return { reads: reads as unknown as PublicClient, blocks, states };
}

/** A payment signed and handed to a seller that never answered, with its authorization's expiry. */
async function signedPayment(maxTimeoutSeconds = 300) {
  const shop = mockSeller([offer({ amount: "1000000", maxTimeoutSeconds })], null);
  const { call, book, ctx } = context({}, { seller: shop });
  await call("http_request", ask);
  const entry = book.payments()[0]!;
  const sent = book.status(entry.seq).sent as { authorization: { validBefore: number } };
  return { book, entry, agent: ctx.account.address, validBefore: sent.authorization.validBefore };
}

test("a node behind the chain never expires a payment, though this machine's clock is past its expiry", async () => {
  const { book, entry, agent, validBefore } = await signedPayment(1);
  while (Math.floor(Date.now() / 1000) <= validBefore) await new Promise((r) => setTimeout(r, 100));
  const { reads } = chainAt({ latest: validBefore - 100, safe: validBefore - 200 });
  assert.deepEqual([(await resolve(reads, book, entry, agent)).status, book.status(entry.seq).status], ["sent", "sent"]);
});

test("a failed read keeps the payment open", async () => {
  const { book, entry, agent, validBefore } = await signedPayment();
  const { reads } = chainAt({ latest: validBefore + 600, safe: validBefore + 500, broken: true });
  await assert.rejects(resolve(reads, book, entry, agent), /upstream connect error/);
  assert.equal(book.status(entry.seq).status, "sent");
});

test("a safe block whose time equals the authorization's expiry decides it: EIP-3009 takes it only before then", async () => {
  const { book, entry, agent, validBefore } = await signedPayment();
  const outcome = await resolve(chainAt({ latest: validBefore + 30, safe: validBefore }).reads, book, entry, agent);
  assert.deepEqual([outcome.status, book.status(entry.seq).reason], ["failed", "the signed authorization expired unused"]);
});

test("a latest block past the expiry does not expire a payment until a block no reorganisation will change is past it too", async () => {
  // The latest block is past the expiry and shows the nonce unused, and the safe block is not: a reorganisation could
  // still put the seller's use into a block before the expiry.
  const { book, entry, agent, validBefore } = await signedPayment();
  const { reads, blocks } = chainAt({ latest: validBefore + 50, safe: validBefore - 10 });
  assert.deepEqual([(await resolve(reads, book, entry, agent)).status, book.status(entry.seq).status], ["sent", "sent"]);
  assert.deepEqual(blocks, ["latest", "safe"]);
  assert.equal((await resolve(chainAt({ latest: validBefore + 600, safe: validBefore + 1 }).reads, book, entry, agent)).status, "failed");
});

test("where a node serves no safe block, or names the latest as safe, the first block 15 minutes before the latest's time decides", async () => {
  assert.equal(REORG_SECONDS, 900);
  for (const [blockTime, expected] of [[0.2, 5_500n], [2, 9_550n]] as const) {
    const { book, entry, agent, validBefore } = await signedPayment();
    const behind = chainAt({ latest: validBefore + 600, safe: validBefore, safeTag: false, blockTime });
    assert.equal((await resolve(behind.reads, book, entry, agent)).status, "sent", `${blockTime} s blocks: 15 minutes back is before the expiry`);
    assert.equal(behind.blocks.at(-1), expected, `${blockTime} s blocks: found by time, not by a count of blocks`);
    const past = chainAt({ latest: validBefore + 901, safe: validBefore, safeAtLatest: true, blockTime });
    assert.equal((await resolve(past.reads, book, entry, agent)).status, "failed", `${blockTime} s blocks: a safe block at the latest is not taken`);
    assert.deepEqual(past.states, [expected, 10_000n], "its state read at the block found by time, then at the latest");
  }
});

test("a use only the latest block shows stays sent, its transaction kept apart; a reorganisation undoes it; only the safe block makes it final", async () => {
  const { book, entry, agent, validBefore } = await signedPayment();
  const tx = `0x${"5e".repeat(32)}` as Hash;
  // The latest block shows the use, in a transaction at block 9,999; the safe block, at 9,550, does not.
  const seen = await resolve(chainAt({ latest: validBefore - 60, safe: validBefore - 150, used: (n) => n >= 9_999n, use: { tx, block: 9_999n } }).reads, book, entry, agent);
  assert.deepEqual([seen.status, book.status(entry.seq).status, book.payments()[0]!.status], ["sent", "sent", "sent"], "not settled, and nothing built from the ledger calls it collected");
  assert.deepEqual([seen.tx, book.status(entry.seq).tx, (book.status(entry.seq).sent as { seenIn?: Hash }).seenIn], [null, null, tx], "the transaction is kept apart: what is delivered or published carries only one the seller named");
  // A reorganisation drops the seller's transaction: unused at the latest block and the safe one.
  assert.equal((await resolve(chainAt({ latest: validBefore - 30, safe: validBefore - 120 }).reads, book, entry, agent)).status, "sent");
  assert.deepEqual([(book.status(entry.seq).sent as { used?: string }).used, (book.status(entry.seq).sent as { seenIn?: Hash }).seenIn], [undefined, undefined], "no longer seen used, nor in that transaction");
  // The use comes back, and a safe block at or above its transaction's block makes it final: settled in it.
  const final = await resolve(chainAt({ latest: validBefore - 10, safe: validBefore - 20, used: (n) => n >= 9_900n, use: { tx, block: 9_900n } }).reads, book, entry, agent);
  assert.deepEqual([final.status, book.status(entry.seq).tx], ["settled", tx]);
});

test("a final use whose transaction search was refused is searched for again, up to the block that made it final, and settles when found", async () => {
  const { book, entry, agent, validBefore } = await signedPayment();
  const tx = `0x${"6f".repeat(32)}` as Hash;
  const refused = chainAt({ latest: validBefore - 60, safe: validBefore - 150, used: (n) => n >= 9_500n, use: { tx, block: 9_500n } });
  refused.reads.getLogs = (async () => {
    throw new Error("method eth_getLogs is not available on this endpoint");
  }) as never;
  assert.equal((await resolve(refused.reads, book, entry, agent)).status, "used");
  const by = (book.status(entry.seq).sent as { by?: number }).by;
  assert.equal(typeof by, "number", "the block that made it final is kept");
  // The node's safe block is now far past the one that made it final.
  const later = chainAt({ latest: validBefore + 600, safe: validBefore + 590, used: (n) => n >= 9_500n, use: { tx, block: 9_500n } });
  const spans: bigint[] = [];
  const getLogs = later.reads.getLogs;
  later.reads.getLogs = (async (args: { fromBlock: bigint; toBlock: bigint }) => (spans.push(args.toBlock), getLogs(args as never))) as never;
  const found = await resolve(later.reads, book, book.payments()[0]!, agent);
  assert.deepEqual([found.status, found.tx, book.status(entry.seq).status, book.status(entry.seq).tx], ["settled", tx, "settled", tx]);
  assert.ok(spans.every((to) => to <= BigInt(by!)), "searched no further than the block that made it final");
});

test("final uses are searched for again a few a pass, each waiting longer after each search that finds nothing", () => {
  let now = 0;
  const retries = usedSearches({ perPass: 2, baseMs: 1_000, maxMs: 4_000, now: () => now });
  const pass = retries.pass();
  assert.deepEqual(["a", "b", "c"].map(pass), [true, true, false], "at most two a pass");
  retries.searched("a", false);
  retries.searched("b", true);
  assert.deepEqual(["a", "b", "c"].map(retries.pass()), [false, true, true], "a waits a second after its first miss");
  now = 1_000;
  assert.equal(retries.pass()("a"), true);
  retries.searched("a", false);
  now = 2_500;
  assert.equal(retries.pass()("a"), false, "two seconds after the second miss");
  for (let i = 0; i < 5; i += 1) retries.searched("a", false);
  now = 2_500 + 4_000;
  assert.equal(retries.pass()("a"), true, "never longer than the most");
});

test("a use at the safe block is final at once, however long the authorization would have stayed valid", async () => {
  const { book, entry, agent, validBefore } = await signedPayment();
  const outcome = await resolve(chainAt({ latest: validBefore - 500, safe: validBefore - 600, used: () => true }).reads, book, entry, agent);
  assert.deepEqual([outcome.status, book.status(entry.seq).status], ["used", "used"], "the safe block is ten minutes before the expiry");
});

test("one pass reads each chain's latest and safe blocks once for every payment, and a payment's search start is kept", async () => {
  const first = await signedPayment();
  const second = await signedPayment();
  const chain = chainAt({ latest: first.validBefore - 60, safe: first.validBefore - 150, used: (n) => n >= 9_999n });
  const heads = passHeads();
  await resolve(chain.reads, first.book, first.entry, first.agent, { heads });
  await resolve(chain.reads, second.book, second.entry, second.agent, { heads });
  assert.deepEqual([chain.blocks.filter((b) => b === "latest").length, chain.blocks.filter((b) => b === "safe").length], [1, 1]);
  assert.equal(typeof (first.book.status(first.entry.seq).sent as { from?: number }).from, "number", "the block the search starts at is kept with the payment");
  const next = chainAt({ latest: first.validBefore - 50, safe: first.validBefore - 140, used: (n) => n >= 9_999n });
  await resolve(next.reads, first.book, first.entry, first.agent);
  assert.deepEqual(next.blocks, ["latest", "safe"], "the next pass finds no block by time again");
});

test("a busy log endpoint is waited out, longer each time, without narrowing the span", async () => {
  const waits: number[] = [];
  const spans: bigint[] = [];
  let busy = 2;
  const found = await firstLog(1n, 100n, async (from, to) => {
    spans.push(to - from + 1n);
    if (busy-- > 0) throw new Error("429 Too Many Requests");
    return ["found"];
  }, { sleep: async (ms) => void waits.push(ms) });
  assert.equal(found, "found");
  assert.deepEqual([waits, spans], [[500, 1_000], [100n, 100n, 100n]]);
  await assert.rejects(firstLog(1n, 100n, async () => Promise.reject(new Error("rate limit exceeded")), { patience: 3, sleep: async () => {} }), /rate limit exceeded/, "given up after its patience runs out");
});

test("a log search narrows its span after each refusal, down to a single block, before it gives up", async () => {
  const spans: bigint[] = [];
  const found = await firstLog(100n, 5_000n, async (from, to) => {
    spans.push(to - from + 1n);
    if (to - from + 1n > 3n) throw new Error("block range too large");
    return from <= 4_321n && 4_321n <= to ? ["found"] : [];
  });
  assert.equal(found, "found");
  assert.deepEqual(spans.slice(0, 11), [2_000n, 1_000n, 500n, 250n, 125n, 62n, 31n, 15n, 7n, 3n, 3n]);
  await assert.rejects(firstLog(1n, 10n, async () => Promise.reject(new Error("logs are not served"))), /logs are not served/, "a single block refused gives up");
});

test("the strict signer signs only the recorded transfer: chain, token, domain, payee, amount, window and a fresh nonce", async () => {
  const dir = tempDir();
  const book = ledger(join(dir, "ledger.jsonl"));
  const account = privateKeyToAccount(generatePrivateKey());
  const policy = policyOf([USDG_RULE, USDC_RULE]);
  const registry = chainRegistry({});
  const pay = (chainId: number, asset: Address) => book.authorize(policy, account.address, { kind: "payment", agentId: "7", scope: "task:1", client: seller, mark: "earned", product: null, skill: null, purpose: "data", chainId, asset, amount: 1_000_000n, to: seller });
  const now = Math.floor(Date.now() / 1000);
  const nonce = `0x${"42".repeat(32)}` as Hash;
  const typed = (over: { domain?: Record<string, unknown>; message?: Record<string, unknown>; primaryType?: string } = {}) => ({
    domain: { name: "Global Dollar", version: "1", chainId: 4663, verifyingContract: USDG, ...over.domain },
    types: authorizationTypes,
    primaryType: over.primaryType ?? "TransferWithAuthorization",
    message: { from: account.address, to: seller, value: 1_000_000n, validAfter: 0n, validBefore: BigInt(now + 300), nonce, ...over.message },
  });
  const entry = pay(4663, USDG);
  const signer = strictSigner(account, book, () => entry, (chainId, asset) => domainOf(registry, chainId, asset), () => now);
  const refuses = (over: Parameters<typeof typed>[0], why: RegExp) => assert.rejects(signer.signTypedData(typed(over)), why);
  await refuses({ domain: { chainId: BASE } }, /a chain other than/);
  await refuses({ domain: { verifyingContract: USDC_BASE } }, /a token other than/);
  await refuses({ domain: { name: "Fake Dollar" } }, /signing domain/);
  await refuses({ message: { to: "0x00000000000000000000000000000000000000e7" } }, /an address other than/);
  await refuses({ message: { value: 1_000_001n } }, /amount/);
  await refuses({ message: { validAfter: BigInt(now + 86_400) } }, /valid later/);
  await refuses({ message: { validBefore: BigInt(now + 3_600) } }, /past 900 s/);
  await refuses({ primaryType: "PermitTransferFrom" }, /only EIP-3009 transfers/);
  await signer.signTypedData(typed());
  book.sent(entry.seq, { authorization: { nonce, validBefore: now + 300 } });

  const next = pay(4663, USDG);
  const again = strictSigner(account, book, () => next, (chainId, asset) => domainOf(registry, chainId, asset), () => now);
  await assert.rejects(again.signTypedData(typed()), /nonce was used/);
  assert.throws(() => book.sent(next.seq, { authorization: { nonce, validBefore: now + 300 } }), LedgerError);
  assert.throws(() => book.sent(next.seq, { authorization: { nonce: `0x${"43".repeat(32)}`, validBefore: now + 86_400 } }), /stays valid past 900 s/);
  const none = strictSigner(account, book, () => null, (chainId, asset) => domainOf(registry, chainId, asset), () => now);
  await assert.rejects(none.signTypedData(typed()), /no payment was recorded/);
});

test("the dollar total spans every stablecoin and chain, and two payments cannot pass on the same headroom", async () => {
  const total = JSON.stringify({ perPayment: "5", perJob: "6", perDay: "50" });
  process.env.SA_CAPS_TOTAL = total;
  try {
    const usdgShop = mockSeller([offer({ amount: "4000000" })]);
    const usdcShop = mockSeller([baseOffer({ amount: "4000000" })]);
    const handler = (request: Request) => (new URL(request.url).pathname === "/usdg" ? usdgShop.handler(request) : usdcShop.handler(request));
    const { call, book } = context(paysBoth, { ...both, transport: handler });
    const [a, b] = await Promise.all([call("http_request", { ...ask, url: "https://api.acme.test/usdg" }), call("http_request", { ...ask, url: "https://api.acme.test/usdc" })]);
    const outcomes = [a, b].map((r) => (paidOf(r) ? "paid" : String(output(r).refused)));
    assert.equal(outcomes.filter((o) => o === "paid").length, 1, JSON.stringify(outcomes));
    assert.match(outcomes.find((o) => o !== "paid")!, /This job has \$2 left of its \$6 cap across every stablecoin and chain/);
    assert.equal(usdgShop.seen.length + usdcShop.seen.length, 1);
    assert.equal(book.payments().length, 1);
  } finally {
    delete process.env.SA_CAPS_TOTAL;
  }
});

test("an authorization's window cannot outlast the day its payment counts in", async () => {
  let clock = 1_000_000;
  const dir = tempDir();
  const book = ledger(join(dir, "ledger.jsonl"), { now: () => clock });
  const policy = policyOf([USDG_RULE]);
  const entry = book.authorize(policy, "0x00000000000000000000000000000000000000a1", { kind: "payment", agentId: "7", scope: "task:1", client: seller, mark: "earned", product: null, skill: null, purpose: "data", chainId: 4663, asset: USDG, amount: 1_000_000n, to: seller });
  assert.throws(() => book.sent(entry.seq, { authorization: { nonce: `0x${"01".repeat(32)}`, validBefore: clock + 86_400 } }), /stays valid past 900 s/);
  book.sent(entry.seq, { authorization: { nonce: `0x${"01".repeat(32)}`, validBefore: clock + 900 } });
  clock += 86_401;
  assert.equal(book.spent({ chainId: 4663, asset: USDG, scope: "task:2", agentId: "7" }).day, 0n, "by the time the day frees it, it expired long ago");

  // A seller that takes an hour-long authorization gets one of at most 900 s, and the payment names its own terms.
  const slow = mockSeller([offer({ amount: "1000", maxTimeoutSeconds: 3_600 })]);
  const before = Math.floor(Date.now() / 1000);
  const paidSlow = await context({}, { seller: slow }).call("http_request", ask);
  assert.ok(paidOf(paidSlow), JSON.stringify(paidSlow.output));
  const signed = slow.seen[0]!;
  assert.ok(Number(signed.authorization.validBefore) <= before + 900 + 5, `valid before ${signed.authorization.validBefore}, signed near ${before}`);
  assert.equal(signed.requirement.maxTimeoutSeconds, 3_600, "the seller's terms are what the payment accepts");
});
