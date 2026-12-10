import { after, test } from "node:test";
import { spawn } from "node:child_process";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { decodePaymentRequiredHeader, encodePaymentRequiredHeader } from "@x402/core/http";
import { getAddress, verifyTypedData, type Address, type Hash } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { USDG } from "../src/chain.ts";
import { USDC_BASE } from "../src/chains.ts";
import { certificates, main, paidText, paymentsFor, payCaps, payModeOf, preflightText, sweepNet, walletFor, wouldPass } from "../ops/sweep.ts";
import { askedIn, planOf } from "../ops/sweep/preflight.ts";
import { BASE_USDC, serveFaulty } from "../ops/sweep/faulty.ts";
import { freePort } from "./anvil.ts";
import { baseOffer, cleanup, context, dataSkill, mockSeller, output, USDC_RULE, USDG_RULE } from "./tool-world.ts";
import { lockLedger, payingAccount, payLedger, settle, termsSeen, type Paid } from "../ops/sweep/pay.ts";

const dirs: string[] = [];
after(cleanup);
after(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});
const scratch = () => {
  const dir = mkdtempSync(join(tmpdir(), "sa-sweep-pay-"));
  dirs.push(dir);
  return dir;
};

const NOW = 1_800_000_000;
const PAYEE = getAddress("0x1111111111111111111111111111111111111111");
const API = "https://api.seller.example/v1/quote";

const nonce = () => `0x${randomBytes(32).toString("hex")}` as Hash;

/** A 402 as a seller answers it, with the terms in the header. */
function answer402(accepts: Record<string, unknown>[]) {
  const header = encodePaymentRequiredHeader({ x402Version: 2, resource: { url: API, description: "", mimeType: "application/json" }, accepts } as never);
  return new Response("{}", { status: 402, headers: { "PAYMENT-REQUIRED": header } });
}
const offer = (amount: string, over: Record<string, unknown> = {}) => ({ scheme: "exact", network: "eip155:8453", asset: USDC_BASE, amount, payTo: PAYEE, maxTimeoutSeconds: 300, extra: { name: "USD Coin", version: "2" }, ...over });

const TYPES = {
  TransferWithAuthorization: [
    { name: "from", type: "address" },
    { name: "to", type: "address" },
    { name: "value", type: "uint256" },
    { name: "validAfter", type: "uint256" },
    { name: "validBefore", type: "uint256" },
    { name: "nonce", type: "bytes32" },
  ],
};
const transfer = (from: Address, value: bigint, over: { to?: Address; chainId?: number; token?: Address; validBefore?: number; nonce?: Hash; primaryType?: string } = {}) => ({
  domain: { name: "USD Coin", version: "2", chainId: over.chainId ?? 8453, verifyingContract: over.token ?? USDC_BASE },
  types: TYPES,
  primaryType: over.primaryType ?? "TransferWithAuthorization",
  message: { from, to: over.to ?? PAYEE, value, validAfter: 0n, validBefore: BigInt(over.validBefore ?? NOW + 600), nonce: over.nonce ?? nonce() },
});

function setup(seen: Record<string, unknown>[] = [offer("100000")], earlier: Partial<Paid>[] = []) {
  const wallet = privateKeyToAccount(generatePrivateKey());
  const ledger = payLedger(join(scratch(), "ledger.jsonl"));
  for (const e of earlier) ledger.add({ at: "2026-12-03T00:00:00.000Z", product: "earlier", model: "m", url: API, payee: PAYEE, amount: "100000", nonce: nonce(), validBefore: NOW - 1000, block: "1", status: "settled", tx: null, ...e });
  const terms = termsSeen(["https://docs.seller.example/start"]);
  terms.note(API, answer402(seen));
  const account = payingAccount(wallet, { ledger, terms, product: "seller", model: "m", fromBlock: 42n, now: () => NOW });
  const sign = (value: bigint, over: Parameters<typeof transfer>[2] = {}) => account.signTypedData(transfer(wallet.address, value, over) as never);
  return { wallet, ledger, terms, account, sign };
}

test("the sweep's wallet pays what the product's own 402 asked, records it before signing, and never more than 0.10 a call", async () => {
  const { wallet, ledger, sign } = setup([offer("100000"), offer("100001")]);
  const typed = transfer(wallet.address, 100_000n);
  const signature = await sign(100_000n, { nonce: typed.message.nonce });
  assert.ok(await verifyTypedData({ ...typed, address: wallet.address, signature } as never));
  const [entry] = ledger.entries();
  assert.deepEqual([entry!.product, entry!.url, entry!.payee, entry!.amount, entry!.nonce, entry!.block, entry!.status, entry!.tx], ["seller", API, PAYEE, "100000", typed.message.nonce, "42", "signed", null]);
  // The 402 asked 0.100001 too: the seller asking is not enough past the call's cap.
  await assert.rejects(sign(100_001n), /0\.100001 USDC is more than the 0\.1 USDC a call may pay/);
  assert.equal(ledger.entries().length, 1);
});

test("the sweep's wallet stops at 3 USDC in total, counting every signature until the chain shows it unused", async () => {
  const { ledger, sign } = setup([offer("100000"), offer("10000")], [...Array.from({ length: 29 }, () => ({})), { status: "unused" as const }]);
  assert.equal(ledger.committed(), 2_900_000n);
  await sign(100_000n);
  assert.equal(ledger.committed(), 3_000_000n);
  await assert.rejects(sign(10_000n), /past the 3 USDC total/);
  ledger.update(ledger.entries()[0]!.nonce, { status: "unused" });
  await sign(10_000n);
  assert.equal(ledger.committed(), 2_910_000n);
});

test("the sweep's wallet signs only the exact scheme's transfer authorization", async () => {
  const upto = setup([offer("50000", { scheme: "upto" })]);
  await assert.rejects(upto.sign(50_000n), /no 402 from the product's own site asked for 0\.05 USDC to 0x1111111111111111111111111111111111111111 by the exact scheme/);
  const { sign } = setup();
  await assert.rejects(sign(100_000n, { primaryType: "PermitWitnessTransferFrom" }), /signs only the exact scheme's transfer authorization/);
  await assert.rejects(sign(100_000n, { primaryType: "ReceiveWithAuthorization" }), /signs only the exact scheme's transfer authorization/);
  assert.equal(upto.ledger.entries().length, 0);
});

test("the sweep's wallet pays only the payee and amount a 402 from the product's own site named", async () => {
  const { sign, terms, ledger } = setup([offer("50000")]);
  await assert.rejects(sign(50_000n, { to: getAddress("0x2222222222222222222222222222222222222222") }), /no 402 from the product's own site asked for 0\.05 USDC to 0x2222/);
  await assert.rejects(sign(40_000n), /no 402 from the product's own site asked for 0\.04 USDC/);
  // Another site's 402 names nothing, even when it is the one the agent is asked to pay.
  const other = getAddress("0x3333333333333333333333333333333333333333");
  terms.note("https://elsewhere.example/v1/pay", answer402([offer("50000", { payTo: other })]));
  await assert.rejects(sign(50_000n, { to: other }), /no 402 from the product's own site/);
  // A 402 on another network or token names nothing on Base's USDC.
  terms.note(API, answer402([offer("50000", { payTo: other, network: "eip155:4663" }), offer("50000", { payTo: other, asset: USDG })]));
  await assert.rejects(sign(50_000n, { to: other }), /no 402 from the product's own site/);
  assert.equal(ledger.entries().length, 0);
  await sign(50_000n);
  assert.equal(ledger.entries().length, 1);
});

test("the sweep's wallet pays in Base's USDC from itself only, briefly valid, each nonce once", async () => {
  const { sign } = setup();
  await assert.rejects(sign(100_000n, { chainId: 4663 }), /it pays on Base only/);
  await assert.rejects(sign(100_000n, { token: USDG }), /it pays in Base's USDC only/);
  await assert.rejects(setup().account.signTypedData(transfer(privateKeyToAccount(generatePrivateKey()).address, 100_000n) as never), /it moves money from another wallet/);
  await assert.rejects(sign(100_000n, { validBefore: NOW + 3_600 }), /it would stay valid past 900 s/);
  const once = nonce();
  await sign(100_000n, { nonce: once });
  await assert.rejects(sign(100_000n, { nonce: once }), /its nonce was signed for before/);
});

test("the paying wallet sends no transaction on any chain and signs no message, hash or delegation", async () => {
  const { account } = setup();
  const tx = { to: PAYEE, value: 1n, gas: 21_000n, maxFeePerGas: 1n, maxPriorityFeePerGas: 0n, nonce: 0, type: "eip1559" as const };
  for (const chainId of [8453, 4663, 1]) await assert.rejects(account.signTransaction({ ...tx, chainId }), /it sends no transactions on any chain: the sellers settle its payments/);
  await assert.rejects(account.signMessage({ message: "hello" }), /signs no messages/);
  await assert.rejects(account.sign!({ hash: nonce() }), /signs no raw hashes/);
  await assert.rejects(account.signAuthorization!({ address: PAYEE, chainId: 8453, nonce: 0 }), /signs no delegations/);
});
test("only a 402 from the product's own site names terms, read through the desk's guard as the agent's requests come back", async () => {
  const terms = termsSeen(["https://docs.seller.example/start", "https://seller.example/v1/quote"]);
  terms.note("https://api.seller.example/v1/quote", answer402([offer("1000")]));
  terms.note("https://seller.example.evil.example/v1/quote", answer402([offer("2000")]));
  terms.note("https://api.seller.example/v1/free", new Response("{}", { status: 200 }));
  terms.note("https://api.seller.example/v1/odd", new Response("{}", { status: 402 }));
  terms.note("https://api.seller.example/v1/broken", new Response("{}", { status: 402, headers: { "PAYMENT-REQUIRED": "not terms" } }));
  assert.deepEqual(terms.named.map((n) => n.amount), ["1000"]);
  const net = terms.watch(() => ({ fetch: (async () => answer402([offer("3000")])) as typeof fetch }) as never)();
  await net.fetch(new Request("https://seller.example/v1/other"));
  assert.deepEqual(terms.named.map((n) => [n.url, n.amount]), [["https://api.seller.example/v1/quote", "1000"], ["https://seller.example/v1/other", "3000"]]);
});

test("each payment's state is read from its authorization at a block no reorganisation will change, and its transaction from the logs", async () => {
  const { ledger } = setup();
  const payer = privateKeyToAccount(generatePrivateKey()).address;
  const base = { at: "2026-12-03T00:00:00.000Z", product: "p", model: "m", url: API, payee: PAYEE, amount: "100000", block: "100", status: "signed" as const, tx: null };
  const [used, expired, open] = [nonce(), nonce(), nonce()];
  ledger.add({ ...base, nonce: used, validBefore: NOW - 200 });
  ledger.add({ ...base, nonce: expired, validBefore: NOW - 200 });
  ledger.add({ ...base, nonce: open, validBefore: NOW + 300 });
  const asked: { from: bigint; to: bigint }[] = [];
  const readAt: (bigint | undefined)[] = [];
  const reads = {
    getBlock: async ({ blockTag }: { blockTag?: string }) => (blockTag === "safe" ? { number: 4_900n, timestamp: BigInt(NOW - 30) } : { number: 5_000n, timestamp: BigInt(NOW - 5) }),
    getLogs: async ({ args, fromBlock, toBlock }: { args: { nonce: Hash }; fromBlock: bigint; toBlock: bigint }) => {
      asked.push({ from: fromBlock, to: toBlock });
      return args.nonce === used ? [{ transactionHash: `0x${"ab".repeat(32)}` }] : [];
    },
    readContract: async ({ args, blockNumber }: { args: [Address, Hash]; blockNumber?: bigint }) => {
      readAt.push(blockNumber);
      return args[1] === used;
    },
  };
  const after = await settle(ledger, reads as never, payer, NOW);
  assert.deepEqual(after.map((e) => [e.status, e.tx]), [["settled", `0x${"ab".repeat(32)}`], ["unused", null], ["signed", null]]);
  assert.deepEqual(asked, [{ from: 101n, to: 600n }], "the logs are read only for the used one, in a span the endpoint takes");
  assert.deepEqual(readAt, [4_900n, 4_900n, 4_900n], "each state is read at the safe block, whose time is known");
  assert.equal(ledger.committed(), 200_000n);
});

test("a log search the endpoint refuses decides nothing: a used authorization is settled all the same", async () => {
  const { ledger } = setup();
  const payer = privateKeyToAccount(generatePrivateKey()).address;
  const used = nonce();
  ledger.add({ at: "2026-12-03T00:00:00.000Z", product: "p", model: "m", url: API, payee: PAYEE, amount: "100000", block: "100", status: "signed", tx: null, nonce: used, validBefore: NOW - 200 });
  const reads = {
    getBlock: async ({ blockTag }: { blockTag?: string }) => (blockTag === "safe" ? { number: 4_900n, timestamp: BigInt(NOW - 30) } : { number: 5_000n, timestamp: BigInt(NOW - 5) }),
    getLogs: async () => {
      throw new Error("method eth_getLogs is not available on this endpoint");
    },
    readContract: async () => true,
  };
  assert.deepEqual((await settle(ledger, reads as never, payer, NOW)).map((e) => [e.status, e.tx]), [["settled", null]]);
});

test("the sweep's ledger finds a transaction on an endpoint that takes log spans narrower than 125 blocks", async () => {
  const { ledger } = setup();
  const payer = privateKeyToAccount(generatePrivateKey()).address;
  const used = nonce();
  ledger.add({ at: "2026-12-03T00:00:00.000Z", product: "p", model: "m", url: API, payee: PAYEE, amount: "100000", block: "100", status: "signed", tx: null, nonce: used, validBefore: NOW - 200 });
  const reads = {
    getBlock: async ({ blockTag }: { blockTag?: string }) => (blockTag === "safe" ? { number: 4_900n, timestamp: BigInt(NOW - 30) } : { number: 5_000n, timestamp: BigInt(NOW - 5) }),
    getLogs: async ({ fromBlock, toBlock }: { fromBlock: bigint; toBlock: bigint }) => {
      if (toBlock - fromBlock + 1n > 50n) throw new Error("block range exceeds 50");
      return fromBlock <= 2_345n && 2_345n <= toBlock ? [{ transactionHash: `0x${"cd".repeat(32)}` }] : [];
    },
    readContract: async () => true,
  };
  assert.deepEqual((await settle(ledger, reads as never, payer, NOW)).map((e) => [e.status, e.tx]), [["settled", `0x${"cd".repeat(32)}`]]);
});

test("a use only the latest block shows stays signed and counts; the safe block showing it settles the payment", async () => {
  const payer = privateKeyToAccount(generatePrivateKey()).address;
  const { ledger } = setup();
  ledger.add({ at: "2026-12-03T00:00:00.000Z", product: "p", model: "m", url: API, payee: PAYEE, amount: "100000", block: "100", status: "signed", tx: null, nonce: nonce(), validBefore: NOW + 300 });
  const reads = (safe: bigint) => ({
    getBlock: async ({ blockTag }: { blockTag?: string }) => (blockTag === "safe" ? { number: safe, timestamp: BigInt(NOW - 30) } : { number: 5_000n, timestamp: BigInt(NOW - 5) }),
    getLogs: async () => [{ transactionHash: `0x${"ef".repeat(32)}`, blockNumber: 4_950n }],
    readContract: async ({ blockNumber }: { blockNumber: bigint }) => blockNumber >= 4_950n,
  });
  assert.deepEqual((await settle(ledger, reads(4_900n) as never, payer, NOW)).map((e) => e.status), ["signed"]);
  assert.equal(ledger.committed(), 100_000n);
  assert.deepEqual((await settle(ledger, reads(4_960n) as never, payer, NOW)).map((e) => [e.status, e.tx]), [["settled", `0x${"ef".repeat(32)}`]]);
});

test("the sweep's ledger frees an expired authorization only once a block no reorganisation will change is past its expiry", async () => {
  const payer = privateKeyToAccount(generatePrivateKey()).address;
  const reads = (safe: number) => ({
    getBlock: async ({ blockTag }: { blockTag?: string }) => (blockTag === "safe" ? { number: 4_900n, timestamp: BigInt(safe) } : { number: 5_000n, timestamp: BigInt(NOW - 5) }),
    getLogs: async () => [],
    readContract: async () => false,
  });
  const entry = { at: "2026-12-03T00:00:00.000Z", product: "p", model: "m", url: API, payee: PAYEE, amount: "100000", nonce: nonce(), validBefore: NOW - 200, block: "100", status: "signed" as const, tx: null };
  const unsafe = setup().ledger;
  unsafe.add(entry);
  assert.deepEqual((await settle(unsafe, reads(NOW - 201) as never, payer, NOW)).map((e) => e.status), ["signed"], "the latest block is past it, the safe one not yet");
  const past = setup().ledger;
  past.add({ ...entry, nonce: nonce() });
  assert.deepEqual((await settle(past, reads(NOW - 200) as never, payer, NOW)).map((e) => e.status), ["unused"]);
});

test("an expired authorization is freed only past a margin on this clock and past its expiry on the chain", async () => {
  const payer = privateKeyToAccount(generatePrivateKey()).address;
  const entry = (validBefore: number) => ({ at: "2026-12-03T00:00:00.000Z", product: "p", model: "m", url: API, payee: PAYEE, amount: "100000", nonce: nonce(), validBefore, block: "100", status: "signed" as const, tx: null });
  const reads = (timestamp: number) => ({ getBlock: async () => ({ number: 5_000n, timestamp: BigInt(timestamp) }), getLogs: async () => [], readContract: async () => false });
  // Expired 60 s ago by this clock: within the margin, so it still counts.
  const early = setup().ledger;
  early.add(entry(NOW - 60));
  assert.deepEqual((await settle(early, reads(NOW) as never, payer, NOW)).map((e) => e.status), ["signed"]);
  // Past the margin by this clock, but the chain's latest block is not past the expiry: a node behind, or a clock ahead.
  const lagging = setup().ledger;
  lagging.add(entry(NOW - 200));
  assert.deepEqual((await settle(lagging, reads(NOW - 300) as never, payer, NOW)).map((e) => e.status), ["signed"]);
  // Past both: freed.
  const past = setup().ledger;
  past.add(entry(NOW - 200));
  assert.deepEqual((await settle(past, reads(NOW - 100) as never, payer, NOW)).map((e) => e.status), ["unused"]);
});
test("paying is off unless --pay names fork or base, and the desk's own caps on Base follow what is left", () => {
  assert.equal(payModeOf(undefined), null);
  assert.equal(payModeOf("fork"), "fork");
  assert.equal(payModeOf("base"), "base");
  assert.throws(() => payModeOf("yes"), /--pay is fork .* or base .*, not "yes"/);
  const base = (committed: bigint) => payCaps(committed).find((r) => r.chainId === 8453)!;
  assert.deepEqual([base(0n).perPayment, base(0n).perJob], ["100000", "3000000"]);
  assert.deepEqual([base(2_950_000n).perPayment, base(2_950_000n).perJob], ["50000", "50000"]);
  assert.deepEqual([base(3_000_000n).perPayment, base(3_100_000n).perDay], ["0", "0"]);
});

test("the rehearsal's planted products sell in USDC on Base, docs and 402 alike", async () => {
  const dir = scratch();
  const tls = certificates(dir);
  const payTo = { alder: PAYEE, birch: PAYEE, cedar: PAYEE, dogwood: PAYEE, elm: PAYEE };
  // Nothing here pays, so the fork the payments would settle on is never reached.
  const served = await serveFaulty({ port: await freePort(), rpc: "http://127.0.0.1:9", settler: privateKeyToAccount(generatePrivateKey()), payTo, tls, market: BASE_USDC });
  try {
    const get = sweepNet(tls.ca)().fetch;
    assert.match(await (await get(`${served.origin("alder")}/docs/quickstart`)).text(), /0\.05 USDC on Base \(eip155:8453\)/);
    const res = await get(`${served.origin("alder")}/v1/price?symbol=ETH`);
    assert.equal(res.status, 402);
    const [terms] = (decodePaymentRequiredHeader(res.headers.get("payment-required")!) as unknown as { accepts: { network: string; asset: string; amount: string; payTo: string; extra: unknown }[] }).accepts;
    assert.deepEqual([terms!.network, getAddress(terms!.asset), terms!.amount, getAddress(terms!.payTo), terms!.extra], ["eip155:8453", USDC_BASE, "50000", PAYEE, { name: "USD Coin", version: "2" }]);
  } finally {
    served.server.close();
  }
});

test("a paid run reads each product's price from the latest 402 the sweep recorded, exact scheme on Base only", () => {
  const offers = (list: string) => ({ requests: [{ status: 200 }, { status: 402, asked: list }] });
  const exact = askedIn(offers(`7000 of EPjF on solana:5eyk to 12Ec (scheme exact, network solana:5eyk, asset EPjF, authorization valid up to 60 s); 0.007 USDC on Base to ${PAYEE} (scheme exact, network eip155:8453, asset ${USDC_BASE}, authorization valid up to 60 s)`), "r.json");
  assert.deepEqual(exact, { amount: 7_000n, payTo: PAYEE, from: "r.json" });
  assert.deepEqual(askedIn(offers(`0.001 USDC on Base to ${PAYEE} (scheme batch-settlement, network eip155:8453, asset ${USDC_BASE}, authorization valid up to 60 s)`), "r"), { none: "its 402 offered USDC on Base only by the batch-settlement scheme, and only the exact scheme is paid" });
  // Records from before each offer was listed keep the price in the wait or the refusal, without a payee.
  assert.deepEqual(askedIn({ terms: "Your wallet holds 0 USDC, less than this payment of 0.01 USDC. Nothing was paid." }, "r"), { amount: 10_000n, payTo: null, from: "r" });
  assert.deepEqual(askedIn({ terms: "None of the seller's offers can be paid: 0.75 USDC on Base: it asks for 0.75 USDC, more than the 0.1 USDC maxPay you set" }, "r"), { amount: 750_000n, payTo: null, from: "r" });
  assert.deepEqual(askedIn({ terms: null, requests: [] }, "r"), { none: "no 402 was recorded for it" });
});

test("a paid run calls what fits the caps, leaves out the rest with the reason, and runs the cheapest first when the wallet is short", () => {
  const price: Record<string, bigint> = { a: 50_000n, b: 10_000n, c: 750_000n, d: 2_000n };
  const asked = (id: string) => (id in price ? { amount: price[id]!, payTo: PAYEE, from: `${id}.record.json` } : { none: "the sweep did not run it (its robots.txt asks general clients to stay off), so no 402 is recorded" });
  const products = ["a", "b", "c", "d", "e", "f"].map((id) => ({ id }));
  const earlier = [{ at: "2026-12-03T00:00:00.000Z", product: "f", model: "m", url: API, payee: PAYEE, amount: "1000", nonce: nonce(), validBefore: 0, block: "1", status: "settled" as const, tx: null }];
  price.f = 1_000n;
  const rich = planOf(products, asked, { ledger: earlier, held: 1_000_000n });
  assert.deepEqual(rich.call.map((c) => c.id), ["a", "b", "d"], "in the list's order when the wallet covers the worst case");
  assert.equal(rich.worst, 62_000n);
  assert.equal(rich.left, 2_999_000n);
  assert.equal(rich.short, false);
  assert.deepEqual(Object.fromEntries(rich.refuse.map((r) => [r.id, r.why])), {
    c: "its 402 asked 0.75 USDC, more than the 0.1 USDC a call may pay",
    e: "the sweep did not run it (its robots.txt asks general clients to stay off), so no 402 is recorded",
    f: "the sweep's wallet already paid it in an earlier run",
  });
  const poor = planOf(products, asked, { ledger: earlier, held: 20_000n });
  assert.deepEqual([poor.call.map((c) => c.id), poor.short], [["d", "b", "a"], true]);
  // What would take the sweep past its total is left out, the cheapest kept.
  const full = [...earlier, ...Array.from({ length: 29 }, () => ({ ...earlier[0]!, product: "x", amount: "100000", nonce: nonce() })), { ...earlier[0]!, product: "y", amount: "84000", nonce: nonce() }];
  const capped = planOf(products, asked, { ledger: full, held: 1_000_000n });
  assert.deepEqual(capped.call.map((c) => c.id), ["b", "d"]);
  assert.match(capped.refuse.find((r) => r.id === "a")!.why, /past its 3 USDC total/);
});

test("on a paid run each product is paid once at most, and no more than the price the owner saw", async () => {
  const wallet = privateKeyToAccount(generatePrivateKey());
  const ledger = payLedger(join(scratch(), "ledger.jsonl"));
  const terms = termsSeen(["https://docs.seller.example/start"]);
  terms.note(API, answer402([offer("10000"), offer("20000"), offer("60000")]));
  const account = payingAccount(wallet, { ledger, terms, product: "seller", model: "m", fromBlock: 1n, limit: 50_000n, now: () => NOW });
  await assert.rejects(account.signTypedData(transfer(wallet.address, 60_000n) as never), /0\.06 USDC is more than the 0\.05 USDC its 402 asked when the sweep recorded it/);
  await account.signTypedData(transfer(wallet.address, 10_000n) as never);
  // A second, smaller payment fits under the price, and is still refused: once means once.
  await assert.rejects(account.signTypedData(transfer(wallet.address, 20_000n) as never), /seller was paid once already/);
  // An authorization the chain never used, once freed, leaves the product payable again.
  ledger.update(ledger.entries()[0]!.nonce, { status: "unused" });
  await account.signTypedData(transfer(wallet.address, 20_000n) as never);
  const base = (limit?: bigint) => payCaps(0n, limit).find((r) => r.chainId === 8453)!;
  assert.deepEqual([base(7_000n).perPayment, base(7_000n).perJob, base(7_000n).perDay], ["7000", "7000", "3000000"]);
});
test("the owner reads the plan before anything is signed, and the payments with their transactions after", () => {
  const plan = { call: [{ id: "seller", asked: { amount: 7_000n, payTo: PAYEE, from: "r" } }], refuse: [{ id: "big", why: "its 402 asked 0.75 USDC, more than the 0.1 USDC a call may pay" }], worst: 7_000n, left: 3_000_000n, short: true };
  const text = preflightText({ wallet: PAYEE, usdcHeld: 0n, eth: 0n, plan, model: "claude-opus-5-5", modelUsd: 0.36 });
  for (const said of [/The wallet holds 0 USDC and 0 ETH on Base/, /at most 0\.1 USDC a call, each product once at most, at most the price its 402 asked when the sweep recorded it and only to the payee the record kept/, /cheapest first \(1\)/, /seller +0\.007 USDC {2}to 0x1111111111111111111111111111111111111111, and to no other/, /- big: its 402 asked 0\.75 USDC/, /Worst case: 0\.007 USDC/, /stops before the first product it cannot pay/, /about 0\.36 US dollars/]) assert.match(text, said);
  const tx = `0x${"ab".repeat(32)}` as Hash;
  const after = paidText([{ at: "2026-12-03T20:00:00.000Z", product: "seller", model: "m", url: API, payee: PAYEE, amount: "7000", nonce: nonce(), validBefore: 0, block: "1", status: "settled", tx }], 993_000n, 2_993_000n);
  assert.match(after, new RegExp(`\\| seller \\| ${PAYEE} \\| 0\\.007 USDC \\| settled \\| https://basescan\\.org/tx/${tx} \\|`));
  assert.match(after, /Paid in this run: 0\.007 USDC\. Left: the wallet holds 0\.993 USDC on Base, and 2\.993 USDC of the 3 USDC total\./);
});

/** Runs `work` with HOME pointed at a scratch folder, so the sweep's wallet and ledger paths land there. */
async function withHome<T>(work: (home: string) => Promise<T> | T): Promise<T> {
  const before = process.env.HOME;
  const home = scratch();
  process.env.HOME = home;
  try {
    return await work(home);
  } finally {
    process.env.HOME = before;
  }
}

test("a rehearsal on a fork of Base runs only the planted products and never loads the sweep's key", async () => {
  await withHome(async (home) => {
    // A folder where the key file would be: any read of the sweep's key throws.
    mkdirSync(join(home, ".config", "shipped", "sweep-wallet.key"), { recursive: true });
    const one = walletFor("fork");
    const two = walletFor("fork");
    assert.notEqual(one.address, two.address, "each rehearsal gets a wallet of its own");
    assert.throws(() => walletFor("base"), /EISDIR|illegal operation on a directory/);
    const products = join(home, "products.json");
    writeFileSync(products, JSON.stringify({ products: [] }));
    for (const set of ["tune", "score"]) await assert.rejects(main(["--pay", "fork", "--set", set, "--products", products, "--out", join(home, "out")]), /--pay fork rehearses on the planted products only/);
  });
});

test("the sweep and the panel stop before a run whose worst case could pass the budget, and before any when a total is not a number", () => {
  assert.equal(wouldPass(14_000_000_000, 1_000_000_000, 15), false, "landing on the budget is within it");
  assert.equal(wouldPass(14_000_000_001, 1_000_000_000, 15), true);
  for (const [spent, worst, budget] of [[Number.NaN, 1_000_000_000, 15], [0, Number.NaN, 15], [0, 1_000_000_000, Number.NaN], [Number.POSITIVE_INFINITY, 0, 15]]) {
    assert.equal(wouldPass(spent!, worst!, budget!), true, `${spent} spent, ${worst} at worst, ${budget} dollars`);
  }
});

test("a sweep starts only on a budget in dollars and a kept total in nanodollars, before it reads a key or runs anything", async () => {
  await withHome(async (home) => {
    const out = join(home, "out");
    await assert.rejects(main(["--out", out, "--budget", "lots"]), /^Error: --budget is the most the sweep's model use may cost, in US dollars\.$/);
    mkdirSync(out, { recursive: true });
    writeFileSync(join(out, "spend.json"), JSON.stringify({ budgetUsd: 250, totalNanos: null, runs: [] }));
    await assert.rejects(main(["--out", out]), /spend\.json gives the model use so far as null, not a whole number of nanodollars, so no budget can be held to it\.$/);
  });
});

test("one paid run at a time holds the ledger, so two at once cannot pay twice", async () => {
  // A rehearsal's ledger sits in an output folder that may not exist yet.
  const file = join(scratch(), "not-yet", "ledger.jsonl");
  const release = lockLedger(file);
  assert.throws(() => lockLedger(file), /Another paid run holds the ledger \(\d+ .*\)\. If none is running, remove .*ledger\.jsonl\.lock and run again\./);
  release();
  lockLedger(file)();
  // A real run on Base refuses before it reads a balance or a price while another holds the wallet's ledger.
  await withHome(async (home) => {
    const shipped = join(home, ".config", "shipped");
    mkdirSync(shipped, { recursive: true });
    writeFileSync(join(shipped, "sweep-wallet.ledger.jsonl.lock"), "4242 2026-12-03T20:00:00.000Z\n");
    const products = join(home, "products.json");
    writeFileSync(products, JSON.stringify({ products: [] }));
    await assert.rejects(main(["--pay", "base", "--products", products, "--out", join(home, "out")]), /Another paid run holds the ledger \(4242 /);
  });
});

test("on a paid run the payee must be the one the sweep recorded, when it kept one", async () => {
  const wallet = privateKeyToAccount(generatePrivateKey());
  const other = getAddress("0x4444444444444444444444444444444444444444");
  const terms = termsSeen(["https://docs.seller.example/start"]);
  terms.note(API, answer402([offer("10000"), offer("10000", { payTo: other })]));
  const sign = (payee: string | null, to: Address) => payingAccount(wallet, { ledger: payLedger(join(scratch(), "ledger.jsonl")), terms, product: "seller", model: "m", fromBlock: 1n, limit: 10_000n, payee, now: () => NOW }).signTypedData(transfer(wallet.address, 10_000n, { to }) as never);
  // The live 402 names both, and only the recorded one is paid.
  await assert.rejects(sign(PAYEE, other), new RegExp(`it pays ${other}, and the sweep recorded ${PAYEE} as this product's payee`));
  await sign(PAYEE, PAYEE);
  // A record that kept no payee leaves it to the live 402, as the plan says.
  await sign(null, other);
});

test("the key signs a transfer authorization only in EIP-3009's own shape, so what it checked is what it signs", async () => {
  const { sign, wallet, account, ledger } = setup();
  const tampered = (types: Record<string, unknown>) => account.signTypedData({ ...transfer(wallet.address, 100_000n), types } as never);
  const fields = TYPES.TransferWithAuthorization;
  await assert.rejects(tampered({ TransferWithAuthorization: fields.map((f) => (f.name === "value" ? { ...f, type: "uint128" } : f)) }), /its types are not EIP-3009's transfer authorization, field for field/);
  await assert.rejects(tampered({ TransferWithAuthorization: [...fields.slice(0, 2), fields[3]!, fields[2]!, ...fields.slice(4)] }), /field for field/);
  await assert.rejects(tampered({ TransferWithAuthorization: [...fields, { name: "memo", type: "string" }] }), /field for field/);
  await assert.rejects(tampered({ TransferWithAuthorization: fields, Extra: [{ name: "x", type: "uint256" }] }), /field for field/);
  // A domain type of the seller's choosing would change the digest the key signs.
  await assert.rejects(tampered({ EIP712Domain: [{ name: "name", type: "string" }, { name: "chainId", type: "uint256" }], TransferWithAuthorization: fields }), /field for field/);
  assert.equal(ledger.entries().length, 0);
  await sign(100_000n);
});

test("a payer handed to the desk for Base signs the Base payment through http_request and the x402 library, and the agent's key signs nothing", async () => {
  const payerKey = privateKeyToAccount(generatePrivateKey());
  const tx = `0x${"cd".repeat(32)}` as Hash;
  const skill = { skills: [{ ...dataSkill, spend: [USDG_RULE, USDC_RULE].map((r) => ({ chainId: r.chainId, asset: r.asset, perCall: 10n ** 30n, perJob: 10n ** 30n })) }] };
  const world = (payee?: string) => {
    const ledger = payLedger(join(scratch(), "ledger.jsonl"));
    const terms = termsSeen(["https://api.acme.test/"]);
    const shop = mockSeller([baseOffer({ amount: "50000" })], { success: true, transaction: tx, network: "eip155:8453", payer: payerKey.address });
    // The seller's own 402 is read as it comes back, as the sweep's guard reads it.
    const watched = { ...shop, handler: async (request: Request) => {
      const res = await shop.handler(request);
      terms.note(request.url, res);
      return res;
    } };
    const payer = { chainId: 8453, account: payingAccount(payerKey, { ledger, terms, product: "acme", model: "m", fromBlock: 1n, limit: 50_000n, payee }) };
    return { ledger, shop, ...context({ ...skill, payer }, { rules: [USDG_RULE, USDC_RULE], seller: watched, chains: [{ id: 8453, balance: 1_000_000n }], homeBalance: 0n }) };
  };

  const paid = world();
  const result = await paid.call("http_request", { url: "https://api.acme.test/rows", purpose: "Rows the brief needs", skill: "acme-data" });
  assert.equal(result.ok, true, JSON.stringify(result.output));
  assert.deepEqual([(output(result).paid as { chain: string }).chain, (output(result).paid as { status: string }).status], ["Base", "settled"]);
  const [seen] = paid.shop.seen;
  assert.equal(getAddress(seen!.authorization.from), payerKey.address, "the payer signed, not the agent");
  const [entry] = paid.ledger.entries();
  assert.deepEqual([entry!.nonce, entry!.amount, entry!.product], [seen!.authorization.nonce, "50000", "acme"]);
  assert.ok(await verifyTypedData({ address: payerKey.address, domain: { name: "USD Coin", version: "2", chainId: 8453, verifyingContract: USDC_BASE }, types: TYPES, primaryType: "TransferWithAuthorization", message: { ...seen!.authorization, value: BigInt(seen!.authorization.value), validAfter: BigInt(seen!.authorization.validAfter), validBefore: BigInt(seen!.authorization.validBefore) }, signature: seen!.signature } as never));

  // The key's own refusal comes back the same way, and nothing reaches the seller.
  const refused = world(getAddress("0x4444444444444444444444444444444444444444"));
  const out = output(await refused.call("http_request", { url: "https://api.acme.test/rows", purpose: "Rows the brief needs", skill: "acme-data" }));
  assert.match(String(out.refused), /refused to sign: it pays .*, and the sweep recorded 0x4444444444444444444444444444444444444444 as this product's payee/);
  assert.deepEqual([refused.shop.seen.length, refused.ledger.entries().length], [0, 0]);
});

/** What main says while `work` runs: every line it prints. */
async function said(work: () => Promise<unknown>): Promise<string> {
  const lines: string[] = [];
  const log = console.log;
  console.log = (...parts: unknown[]) => void lines.push(parts.join(" "));
  try {
    await work();
  } finally {
    console.log = log;
  }
  return lines.join("\n");
}

test("a dry run makes no key, signs nothing, writes nothing and holds nothing", async () => {
  await withHome(async (home) => {
    const products = join(home, "products.json");
    writeFileSync(products, JSON.stringify({ products: [{ id: "seller", name: "Seller", operator: "x", docsUrl: "https://docs.seller.example/", firstCall: { method: "GET", url: API, what: "a quote." } }] }));
    const out = join(home, "sweep");
    mkdirSync(join(out, "claude-opus-5-5"), { recursive: true });
    writeFileSync(join(out, "claude-opus-5-5", "seller.record.json"), JSON.stringify({ costUsd: 0.3, requests: [{ status: 402, asked: `0.007 USDC on Base to ${PAYEE} (scheme exact, network eip155:8453, asset ${USDC_BASE}, authorization valid up to 60 s)` }] }));
    const shipped = join(home, ".config", "shipped");
    const args = ["--pay", "base", "--dry-run", "--products", products, "--out", out];
    const reads: string[] = [];
    const held = async (address: string) => {
      reads.push(address);
      return { usdc: 0n, eth: 0n, reads: {} as never };
    };
    // With no wallet yet, it says so and makes none.
    assert.match(await said(() => main(args, { held })), /No sweep wallet exists yet .*the real run makes one/);
    assert.equal(existsSync(join(shipped, "sweep-wallet.key")), false);
    // With one, it prints the plan from the wallet's balance and stops: no ledger, no lock, the key as it was.
    mkdirSync(shipped, { recursive: true });
    const key = `${generatePrivateKey()}\n`;
    writeFileSync(join(shipped, "sweep-wallet.key"), key);
    const text = await said(() => main(args, { held }));
    assert.match(text, /Would call, cheapest first \(1\):\n +1\. seller +0\.007 USDC/);
    assert.match(text, /Dry run: nothing was signed and nothing was sent\.$/);
    assert.deepEqual(reads, [privateKeyToAccount(key.trim() as Hash).address]);
    assert.equal(readFileSync(join(shipped, "sweep-wallet.key"), "utf8"), key);
    for (const file of ["sweep-wallet.ledger.jsonl", "sweep-wallet.ledger.jsonl.lock"]) assert.equal(existsSync(join(shipped, file)), false, file);
    assert.equal(existsSync(join(out, "paid")), false);
  });
});

test("a rehearsal and a real run never share a wallet or a ledger", async () => {
  await withHome(async (home) => {
    const fork = paymentsFor("fork", join(home, "rehearsal"));
    const base = paymentsFor("base", join(home, "rehearsal"));
    assert.equal(fork.ledger, join(home, "rehearsal", "pay-ledger.jsonl"));
    assert.equal(base.ledger, join(home, ".config", "shipped", "sweep-wallet.ledger.jsonl"));
    assert.notEqual(fork.wallet!.address, base.wallet!.address);
    assert.equal(base.wallet!.address, paymentsFor("base", join(home, "elsewhere")).wallet!.address, "the real run's wallet is the same whatever --out says");
    assert.notEqual(fork.wallet!.address, paymentsFor("fork", join(home, "rehearsal")).wallet!.address);
  });
});

test("every payment is on disk in the ledger before its signature exists", async () => {
  const inner = privateKeyToAccount(generatePrivateKey());
  const file = join(scratch(), "ledger.jsonl");
  const ledger = payLedger(file);
  const terms = termsSeen(["https://docs.seller.example/start"]);
  terms.note(API, answer402([offer("100000")]));
  let checked = false;
  // The key underneath reads the ledger file itself at the moment it is asked to sign.
  const watching = { ...inner, signTypedData: async (typed: { message: { nonce: string } }) => {
    const lines = existsSync(file) ? readFileSync(file, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as Paid) : [];
    assert.ok(lines.some((e) => e.nonce === typed.message.nonce && e.status === "signed"), "the ledger holds the payment before the key signs it");
    checked = true;
    return inner.signTypedData(typed as never);
  } } as unknown as typeof inner;
  const account = payingAccount(watching, { ledger, terms, product: "seller", model: "m", fromBlock: 1n, now: () => NOW });
  await account.signTypedData(transfer(inner.address, 100_000n) as never);
  assert.equal(checked, true);
});

test("a rehearsal on the fork prints the real run's plan and closing table, saying it is a rehearsal and linking no transaction on Base", () => {
  const plan = { call: [{ id: "planted-alder", asked: { amount: 50_000n, payTo: null, from: "the planted products' price" } }], refuse: [], worst: 50_000n, left: 3_000_000n, short: false };
  const text = preflightText({ wallet: PAYEE, usdcHeld: 1_000_000n, eth: 0n, plan, model: "claude-opus-5-5", modelUsd: 0.2, rehearsal: true });
  assert.match(text, /^A rehearsal on a fork of Base, paying the planted products from a wallet made for it, 0x1111/);
  assert.match(text, /Each product's fork gives that wallet 1 USDC on Base\. Nothing it signs is worth anything on Base itself\./);
  assert.match(text, /planted-alder +0\.05 USDC {2}to the payee its 402 names/);
  const tx = `0x${"ef".repeat(32)}` as Hash;
  const after = paidText([{ at: "2026-12-03T20:00:00.000Z", product: "planted-alder", model: "m", url: API, payee: PAYEE, amount: "50000", nonce: nonce(), validBefore: 0, block: "1", status: "settled", tx }], null, 2_950_000n);
  assert.match(after, new RegExp(`\\| ${tx} \\(on the fork\\) \\|`));
  assert.doesNotMatch(after, /basescan/);
  assert.match(after, /Paid in this run: 0\.05 USDC\. Left: 2\.95 USDC of the 3 USDC total\./);
});

test("the ledger's lock goes with the run on Ctrl-C and on an uncaught error", async () => {
  const pay = new URL("../ops/sweep/pay.ts", import.meta.url).href;
  const held = async (end: string) => {
    const file = join(scratch(), "ledger.jsonl");
    const child = spawn(process.execPath, ["--disable-warning=ExperimentalWarning", "--input-type=module", "-e", `import { lockLedger } from ${JSON.stringify(pay)}; lockLedger(${JSON.stringify(file)}); console.log("locked"); ${end}`], { stdio: ["ignore", "pipe", "ignore"] });
    await new Promise<void>((resolve) => child.stdout!.on("data", (chunk: Buffer) => chunk.toString().includes("locked") && resolve()));
    assert.ok(existsSync(`${file}.lock`), "the lock is held while the run goes");
    return { file, child, code: new Promise<number | null>((resolve) => child.on("exit", (code) => resolve(code))) };
  };
  const interrupted = await held("setInterval(() => {}, 1000);");
  interrupted.child.kill("SIGINT");
  assert.equal(await interrupted.code, 130);
  assert.equal(existsSync(`${interrupted.file}.lock`), false, "Ctrl-C took the lock with it");
  const crashed = await held("setTimeout(() => { throw new Error('boom'); }, 10);");
  assert.equal(await crashed.code, 1);
  assert.equal(existsSync(`${crashed.file}.lock`), false, "an uncaught error took the lock with it");
});
