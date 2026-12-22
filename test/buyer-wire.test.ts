import assert from "node:assert/strict";
import { createCipheriv, createHash, randomBytes } from "node:crypto";
import { test } from "node:test";
import { secp256k1 } from "@noble/curves/secp256k1";
import { decodeFunctionData, encodeFunctionResult, hashStruct, keccak256, zeroAddress, zeroHash, type Address, type Hash, type PrivateKeyAccount } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { USDG } from "../src/chain.ts";
import { alreadyListed, createWant, fillAbi, publishWant, readOffer, reportFill, verifySimulation, type BuyerWant } from "../src/board/buyer-wire.ts";
import { zeniJob as reader } from "../src/board/contract.ts";
import { domain, envelopes, orders, seaportDomain, wants, wantSchema } from "../src/board/otc-wire.ts";
import { stockTokens } from "../src/board/stock-chain.ts";

/** The order book, as SA_OTC_URL names it inside SA_PINNED, and the settlement record beside it. */
const BOOK = "https://otc.example.test/otc/v0/wants";
const SETTLED = "https://otc.example.test/otc/v0/settled";
const seller = privateKeyToAccount(generatePrivateKey());
const other = privateKeyToAccount(generatePrivateKey());
const now = 1_800_000_000;
const max = 270_000n;
const lot = 10n ** 15n;
const state = createWant(max, now);
const leg = (token: Address, value: bigint) =>
  ({ itemType: 1, token, identifierOrCriteria: 0n, startAmount: value, endAmount: value });
const params = {
  offerer: seller.address, zone: zeroAddress as Address, orderType: 1, startTime: 0n, endTime: BigInt(now + 1750), salt: 303n,
  zoneHash: zeroHash as Hash, conduitKey: zeroHash as Hash, offer: [leg(stockTokens.AMZN, lot)],
  consideration: [{ ...leg(USDG, max), recipient: seller.address }],
};
const parts = { ...params, counter: 7n };
const orderHash = hashStruct({ types: orders, primaryType: "OrderComponents", data: parts });

async function seal(buyer: BuyerWant, {
  terms = params, signer = seller, author = seller, expiry = now + 1800, counter = 7n, count = 1n,
} = {}) {
  const sig = await signer.signTypedData({ domain: seaportDomain, types: orders, primaryType: "OrderComponents", message: { ...terms, counter: 7n } });
  const order = { parameters: { ...terms, totalOriginalConsiderationItems: count }, signature: sig };
  const msg = JSON.stringify({ order, counter }, (_, v) => typeof v === "bigint" ? { $b: String(v) } : v);
  const eph = secp256k1.utils.randomPrivateKey();
  const pub = secp256k1.getPublicKey(eph, true);
  const shared = secp256k1.getSharedSecret(eph, Buffer.from(buyer.want.encPubKey, "hex"), false);
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", createHash("sha256").update(shared).digest(), iv);
  const ct = Buffer.concat([cipher.update(msg), cipher.final()]);
  const tag = cipher.getAuthTag();
  const ctHash = keccak256(Buffer.concat([pub, iv, ct, tag]));
  const signature = await author.signTypedData({ domain, types: envelopes, primaryType: "Envelope",
    message: { wantId: buyer.wantId, seller: seller.address, ctHash, expiry: BigInt(expiry) } });
  return { seller: seller.address, expiry, signature, ephPub: Buffer.from(pub).toString("hex"),
    ct: ct.toString("hex"), tag: tag.toString("hex"), iv: iv.toString("hex") };
}

test("a fresh encrypted request always buys one raw AMZN lot with a whole-lot cap", () => {
  const again = createWant(max, now);
  assert.equal(state.want.nonce, String(now));
  assert.notEqual(state.want.encPubKey, again.want.encPubKey);
  assert.notEqual(state.wantId, again.wantId);
  assert.deepEqual(JSON.parse(JSON.stringify(state)), state);
  const { want } = state;
  assert.equal(want.maker, reader.wallet);
  assert.equal(want.token, stockTokens.AMZN);
  assert.equal(want.payToken, USDG);
  assert.equal(want.qtyWei, "1000000000000000");
  assert.equal(want.maxPayPerWholeWei, "270000000");
  assert.equal(want.expiry, now + 1800);
  assert.equal(state.wantId, hashStruct({ types: wants, primaryType: "Want", data: wantSchema.parse(want) }));
  for (const bad of [0n, -1n, 1_000_001n]) assert.throws(() => createWant(bad, now));
  for (const bad of [0, 1.5, Number.MAX_SAFE_INTEGER]) assert.throws(() => createWant(max, bad));
});

test("restoring a buyer request requires one matching, active and authenticated listing", async t => {
  // Scope the synthetic public identity to this test. The verification path still checks real EIP-712 signatures.
  const signer = privateKeyToAccount(generatePrivateKey());
  const wallet = reader.wallet;
  t.after(() => { Object.assign(reader, { wallet }); });
  Object.assign(reader, { wallet: signer.address });
  const expected = createWant(max, now);
  async function listing(want: BuyerWant["want"], account = signer) {
    const message = wantSchema.parse(want);
    const id = hashStruct({ types: wants, primaryType: "Want", data: message });
    const signature = await account.signTypedData({ domain, types: wants, primaryType: "Want", message });
    return { id, want, signature };
  }
  const exact = await listing(expected.want);
  const stale = await listing(createWant(max, now - 1800).want);
  const unrelated = await listing({ ...expected.want, token: reader.token });
  const foreign = await listing({ ...expected.want, maker: other.address }, other);
  const check = (rows: unknown[]) => alreadyListed(expected, now, async (url, init) => {
    assert.equal(url, BOOK);
    assert.equal(init?.method, "GET");
    assert.equal(init.body, undefined);
    assert.equal(init.credentials, "omit");
    assert.equal(init.redirect, "error");
    return Response.json(rows);
  }, BOOK);
  assert.equal(await check([]), false);
  assert.equal(await check([stale, unrelated, foreign]), false);
  assert.equal(await check([stale, exact, unrelated, foreign]), true);
  const different = await listing(createWant(max, now).want);
  for (const rows of [[exact, exact], [different], [exact, different], [different, exact], [null],
    [{ ...foreign, id: exact.id }], [{ ...exact, id: zeroHash }], [await listing(expected.want, other)],
    [{ ...exact, want: { ...expected.want, qtyWei: "1" } }], [{ ...exact, want: { maker: signer.address } }],
    [exact, { ...unrelated, signature: undefined }], [{ ...exact, signature: "0x" + "00".repeat(65) }]]) {
    await assert.rejects(check(rows));
  }
});

test("invalid recovery state and malformed book responses never count as absence", async () => {
  let queried = false;
  const empty = async () => { queried = true; return Response.json([]); };
  await assert.rejects(alreadyListed({ ...state, wantId: zeroHash }, now, empty, BOOK));
  await assert.rejects(alreadyListed({ ...state, secret: generatePrivateKey() }, now, empty, BOOK));
  await assert.rejects(alreadyListed(state, now - 1, empty, BOOK));
  await assert.rejects(alreadyListed(state, state.want.expiry, empty, BOOK));
  assert.equal(queried, false);
  await assert.rejects(alreadyListed(state, now, async () => Response.json({}), BOOK));
  await assert.rejects(alreadyListed(state, now, async () => Response.json([], { status: 500 }), BOOK));
});

test("publish and settlement requests include no decryption secret or remote instructions", async () => {
  const posts: { url: string; body: unknown }[] = [];
  const stub: typeof fetch = async (url, init) => {
    assert.equal(init?.method, "POST");
    assert.equal(init.credentials, "omit");
    assert.equal(init.redirect, "error");
    const text = String(init.body);
    assert.ok(!text.includes(state.secret.slice(2)));
    posts.push({ url: String(url), body: JSON.parse(text) });
    return Response.json({ ok: true, wantId: state.wantId });
  };
  const signature = await seller.signTypedData({ domain, types: wants, primaryType: "Want", message: wantSchema.parse(state.want) });
  const account = { address: reader.wallet, signTypedData: async (args: object) => {
    assert.deepEqual(args, { domain, types: wants, primaryType: "Want", message: wantSchema.parse(state.want) });
    return signature;
  } } as PrivateKeyAccount;
  await assert.rejects(publishWant(state, seller, stub, BOOK));
  await assert.rejects(publishWant({ ...state, wantId: zeroHash }, account, stub, BOOK));
  await assert.rejects(reportFill(state.wantId, zeroHash, stub, BOOK));
  assert.equal(posts.length, 0);
  await publishWant(state, account, stub, BOOK);
  await reportFill(state.wantId, orderHash, stub, BOOK);
  assert.deepEqual(posts, [
    { url: BOOK, body: { want: state.want, signature } },
    { url: SETTLED, body: { wantId: state.wantId, txHash: orderHash } },
  ]);
  const listed = { id: state.wantId, want: state.want, signature };
  const lookup = (rows: unknown[]) => publishWant(state, account, async (url, init) => {
    assert.equal(url, BOOK);
    return Response.json(init?.method === "POST" ? { ok: true } : rows);
  }, BOOK);
  await lookup([listed]);
  for (const rows of [[], [listed, listed], [{ ...listed, signature: zeroHash }],
    [{ ...listed, want: { ...state.want, qtyWei: "1" } }]]) await assert.rejects(lookup(rows), /listing/);
  await assert.rejects(publishWant(state, account, async () => Response.json({ ok: true, id: zeroHash }), BOOK));
  await assert.rejects(reportFill(state.wantId, orderHash, async () => Response.json({ ok: true, txHash: zeroHash }), BOOK));
});

test("only sealed local state selects the seller, token, ceiling and offer URL", async () => {
  let calls = 0;
  const request = async () => { calls++; return Response.json([]); };
  for (const change of [{ wantId: zeroHash }, { secret: zeroHash }, { secret: generatePrivateKey() }]) {
    await assert.rejects(readOffer({ ...state, ...change }, seller.address, now, request, BOOK));
  }
  for (const override of [{ qtyWei: "1" }, { token: reader.token }, { payToken: stockTokens.AMZN }, { maker: other.address },
    { nonce: String(now - 1) }, { expiry: now + 1900 }, { maxPayPerWholeWei: "1000000001" }, { maxPayPerWholeWei: "0" }, { maxPayPerWholeWei: "248001" }]) {
    const want = { ...state.want, ...override };
    const wantId = hashStruct({ types: wants, primaryType: "Want", data: wantSchema.parse(want) });
    await assert.rejects(readOffer({ ...state, wantId, want } as BuyerWant, seller.address, now, request, BOOK));
  }
  await assert.rejects(readOffer(state, seller.address, now + 1741, request, BOOK));
  await assert.rejects(readOffer(state, reader.wallet, now, request, BOOK));
  await assert.rejects(readOffer(state, zeroAddress, now, request, BOOK));
  assert.equal(calls, 0);
});

test("the verified single fill binds the seller, full quantity, counter and Reader recipient", async () => {
  const box = await seal(state);
  const plan = await readOffer(state, seller.address, now, async (url, init) => {
    assert.equal(url, BOOK + "/" + state.wantId + "/offers");
    assert.equal(init?.method, "GET");
    assert.equal(init?.body, undefined);
    return Response.json([{ ...box, seller: other.address }, box]);
  }, BOOK);
  assert.equal(plan.priceMicro, max);
  assert.equal(plan.counter, 7n);
  assert.equal(plan.expiry, now + 1750);
  assert.equal(plan.orderHash, orderHash);
  assert.equal(plan.data.slice(0, 10), "0x87201b41");
  const { args: [orders, criteria, offers, payments, conduit, recipient, maximum] } = decodeFunctionData({ abi: fillAbi, data: plan.data });
  assert.equal(orders.length, 1);
  assert.equal(maximum, 1n);
  assert.deepEqual(offers, [[{ orderIndex: 0n, itemIndex: 0n }]]);
  assert.deepEqual(payments, offers);
  const [order] = orders;
  assert.ok(order);
  assert.deepEqual(order.parameters, { ...params, totalOriginalConsiderationItems: 1n });
  assert.equal(order.numerator, 1n);
  assert.equal(order.denominator, 1n);
  assert.equal(order.extraData, "0x");
  assert.deepEqual(criteria, []);
  assert.equal(conduit, zeroHash);
  assert.equal(recipient, reader.wallet);
  const short = await seal(state, { expiry: now + 60 });
  assert.equal((await readOffer(state, seller.address, now, async () => Response.json([short]), BOOK)).expiry, now + 60);
});

test("a simulation must fill exactly the selected order with just the two agreed transfers", () => {
  const stock = { offerer: seller.address, conduitKey: zeroHash as Hash,
    item: { itemType: 1, token: stockTokens.AMZN, identifier: 0n, amount: lot, recipient: reader.wallet } };
  const payment = { offerer: reader.wallet, conduitKey: zeroHash,
    item: { itemType: 1, token: USDG, identifier: 0n, amount: max, recipient: seller.address } };
  const result = (executions: (typeof stock)[], available = [true]) => encodeFunctionResult({
    abi: fillAbi, functionName: "fulfillAvailableAdvancedOrders", result: [available, executions],
  });
  const correct = result([stock, payment]);
  assert.ok(verifySimulation(correct, seller.address, max));
  assert.ok(verifySimulation(result([payment, stock]), seller.address, max));
  assert.equal(verifySimulation(correct, other.address, max), false);
  assert.equal(verifySimulation(correct, seller.address, max - 1n), false);
  for (const data of [undefined, "0x" as const, zeroHash, `${correct}00` as const, result([]), result([stock, payment], [false]),
    result([stock, payment], [true, false]), result([stock, payment, stock]), result([payment]),
    result([{ ...stock, offerer: other.address }, payment]), result([{ ...stock, conduitKey: orderHash }, payment]),
    result([{ ...stock, item: { ...stock.item, amount: lot - 1n } }, payment]),
    result([stock, { ...payment, item: { ...payment.item, recipient: other.address } }])]) {
    assert.equal(verifySimulation(data, seller.address, max), false);
  }
});

test("damaged, ambiguous, stale or cross-request envelopes never produce fill data", async () => {
  const box = await seal(state);
  const altered = { ...box, tag: (box.tag.startsWith("0") ? "1" : "0") + box.tag.slice(1) };
  const foreignKey = await seal({ ...createWant(max, now), wantId: state.wantId });
  for (const rows of [[], [box, box], [foreignKey], [altered], [{ ...box, wantId: zeroHash }], [{ ...box, signature: zeroHash }], [await seal(createWant(max, now))],
    ...await Promise.all([{ author: other }, { signer: other }, { expiry: now + 59 }, { expiry: now + 1801 },
      { counter: 8n }, { count: 2n }].map(async change => [await seal(state, change)]))]) {
    await assert.rejects(readOffer(state, seller.address, now, async () => Response.json(rows), BOOK));
  }
});

test("validly signed orders cannot redirect funds, charge above the cap or alter the lot", async () => {
  const [stock] = params.offer;
  const [pay] = params.consideration;
  assert.ok(stock && pay);
  for (const change of [{ offerer: other.address }, { zone: other.address }, { zoneHash: orderHash }, { orderType: 0 },
    { startTime: 1n }, { endTime: BigInt(now + 59) }, { endTime: BigInt(now + 1801) }, { conduitKey: orderHash },
    { offer: [stock, stock] }, { consideration: [pay, pay] },
    ...[{ token: reader.token }, { endAmount: lot - 1n }, { itemType: 2 }, { identifierOrCriteria: 1n },
      { startAmount: lot * 2n, endAmount: lot * 2n }].map(v => ({ offer: [{ ...stock, ...v }] })),
    ...[{ recipient: other.address }, { token: stockTokens.AMZN }, { endAmount: max - 1n }, { itemType: 0 },
      { startAmount: 0n, endAmount: 0n }, { startAmount: max + 1n, endAmount: max + 1n }, { identifierOrCriteria: 1n }]
      .map(v => ({ consideration: [{ ...pay, ...v }] }))]) {
    const box = await seal(state, { terms: { ...params, ...change } });
    await assert.rejects(readOffer(state, seller.address, now, async () => Response.json([box]), BOOK));
  }
});
