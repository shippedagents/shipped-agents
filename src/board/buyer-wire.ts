import { createDecipheriv, createHash } from "node:crypto";
import { secp256k1 } from "@noble/curves/secp256k1";
import { bytesToHex, encodeFunctionData, encodeFunctionResult, hashStruct, hexToBytes, isAddressEqual, keccak256, parseAbi, verifyTypedData,
  zeroAddress, zeroHash, type Address, type Hash, type Hex, type PrivateKeyAccount } from "viem";
import { z } from "zod";
import { USDG } from "../chain.ts";
import { DeskError } from "../errors.ts";
import { requireBoard, zeniJob as reader } from "./contract.ts";
import { addresses, domain, envelopes, exchange, orders, seaportDomain, uint, wants, wantSchema } from "./otc-wire.ts";
import { stockTokens } from "./stock-chain.ts";

const lot = 10n ** 15n;
const token = stockTokens.AMZN;
const signature = z.string().regex(/^0x[0-9a-fA-F]{130}$/).transform(s => s as Hex);
const envelope = z.object({
  seller: addresses, expiry: z.int().positive(), signature, wantId: z.string().optional(),
  ephPub: z.string().regex(/^0[23][a-fA-F0-9]{64}$/), iv: z.string().regex(/^[a-fA-F0-9]{24}$/),
  ct: z.string().regex(/^(?:[a-fA-F0-9]{2}){1,8192}$/), tag: z.string().regex(/^[a-fA-F0-9]{32}$/),
});
const amount = z.union([z.strictObject({ $b: z.string() }).transform(v => v.$b), z.string(), z.int()]).pipe(uint);
const item = z.strictObject({
  itemType: z.literal(1), token: addresses, identifierOrCriteria: amount, startAmount: amount, endAmount: amount,
});
const parameters = z.strictObject({
  offerer: addresses, zone: z.literal(zeroAddress), offer: z.tuple([item]),
  consideration: z.tuple([item.extend({ recipient: addresses })]), orderType: z.literal(1),
  startTime: amount, endTime: amount, zoneHash: z.literal(zeroHash), salt: amount, conduitKey: z.literal(zeroHash),
  totalOriginalConsiderationItems: amount,
});
const payload = z.strictObject({ order: z.strictObject({ parameters, signature }), counter: amount });

export const fillAbi = parseAbi([
  "struct OfferItem { uint8 itemType; address token; uint256 identifierOrCriteria; uint256 startAmount; uint256 endAmount; }",
  "struct ConsiderationItem { uint8 itemType; address token; uint256 identifierOrCriteria; uint256 startAmount; uint256 endAmount; address recipient; }",
  "struct OrderParameters { address offerer; address zone; OfferItem[] offer; ConsiderationItem[] consideration; uint8 orderType; uint256 startTime; uint256 endTime; bytes32 zoneHash; uint256 salt; bytes32 conduitKey; uint256 totalOriginalConsiderationItems; }",
  "struct AdvancedOrder { OrderParameters parameters; uint120 numerator; uint120 denominator; bytes signature; bytes extraData; }",
  "struct CriteriaResolver { uint256 orderIndex; uint8 side; uint256 index; uint256 identifier; bytes32[] criteriaProof; }",
  "struct FulfillmentComponent { uint256 orderIndex; uint256 itemIndex; }",
  "struct ReceivedItem { uint8 itemType; address token; uint256 identifier; uint256 amount; address recipient; }",
  "struct Execution { ReceivedItem item; address offerer; bytes32 conduitKey; }",
  "function fulfillAvailableAdvancedOrders(AdvancedOrder[] advancedOrders, CriteriaResolver[] criteriaResolvers, FulfillmentComponent[][] offerFulfillments, FulfillmentComponent[][] considerationFulfillments, bytes32 fulfillerConduitKey, address recipient, uint256 maximumFulfilled) payable returns (bool[] availableOrders, Execution[] executions)",
]);

function publicKey(secret: Hex) {
  return Buffer.from(secp256k1.getPublicKey(hexToBytes(secret), true)).toString("hex");
}

export function createWant(maxMicro: bigint, now: number) {
  requireBoard(typeof maxMicro === "bigint" && maxMicro > 0n && maxMicro <= 1_000_000n
    && Number.isSafeInteger(now) && now > 0 && now < 10_000_000_000, "Check the AMZN lot ceiling and time.");
  const secret = bytesToHex(secp256k1.utils.randomPrivateKey());
  const want = {
    maker: reader.wallet, token, payToken: USDG, qtyWei: String(lot), maxPayPerWholeWei: String(maxMicro * 1000n),
    nonce: String(now), expiry: now + 1800, encPubKey: publicKey(secret),
  };
  const wantId = hashStruct({ types: wants, primaryType: "Want", data: wantSchema.parse(want) });
  return { wantId, secret, want };
}
export type BuyerWant = ReturnType<typeof createWant>;

export function verifyWant({ want, secret, wantId }: BuyerWant) {
  const parsed = wantSchema.safeParse(want);
  requireBoard(parsed.success && /^0x[0-9a-f]{64}$/.test(secret) && secp256k1.utils.isValidPrivateKey(hexToBytes(secret)),
    "Check the sealed buyer request.");
  const data = parsed.data;
  requireBoard(data.maker === reader.wallet && data.token === token && data.payToken === USDG && data.qtyWei === lot
    && data.nonce > 0n && data.expiry === data.nonce + 1800n
    && data.maxPayPerWholeWei > 0n && data.maxPayPerWholeWei <= 1_000_000_000n && data.maxPayPerWholeWei % 1000n === 0n
    && data.encPubKey === publicKey(secret) && hashStruct({ types: wants, primaryType: "Want", data }) === wantId,
    "The sealed AMZN request changed.");
  return data;
}

export async function alreadyListed(state: BuyerWant, now: number, request: typeof fetch, book: string): Promise<boolean> {
  const local = verifyWant(state);
  const { wantId } = state;
  requireBoard(Number.isSafeInteger(now) && now > 0 && local.nonce <= BigInt(now) && local.expiry > BigInt(now),
    "Check the AMZN request time before publication.");
  const rows = await exchange(request, book);
  requireBoard(Array.isArray(rows), "Invalid OTC order book.");
  let found = false;
  for (const row of rows) {
    const maker = addresses.safeParse(row?.want?.maker);
    requireBoard(maker.success, "Unknown OTC request maker.");
    if (maker.data !== reader.wallet) {
      requireBoard(typeof row.id === "string" && row.id.toLowerCase() !== wantId, "Conflicting OTC request identifier.");
      continue;
    }
    const message = wantSchema.safeParse(row.want);
    const signed = signature.safeParse(row.signature);
    requireBoard(message.success && signed.success
      && hashStruct({ types: wants, primaryType: "Want", data: message.data }) === row.id
      && await verifyTypedData({ address: reader.wallet, domain, types: wants, primaryType: "Want",
        message: message.data, signature: signed.data }).catch(() => false),
      "Could not verify the Reader's signed OTC request.");
    if (message.data.token !== token || message.data.expiry <= BigInt(now)) continue;
    requireBoard(!found && row.id === wantId, "Another active or duplicate Reader AMZN request needs reconciliation.");
    found = true;
  }
  return found;
}

export async function publishWant(state: BuyerWant, account: PrivateKeyAccount, request: typeof fetch, book: string) {
  const message = verifyWant(state);
  requireBoard(isAddressEqual(account.address, reader.wallet), "Only the Reader can publish this request.");
  const { wantId } = state;
  const want = { ...state.want };
  const signed = await account.signTypedData({ domain, types: wants, primaryType: "Want", message });
  requireBoard(signature.safeParse(signed).success, "Invalid AMZN request signature.");
  const result = await exchange(request, book, { want, signature: signed });
  const reply = z.object({ ok: z.literal(true), id: z.literal(wantId).optional(), wantId: z.literal(wantId).optional(),
    error: z.never().optional() }).safeParse(result);
  requireBoard(reply.success, "AMZN request unconfirmed. Check the desk before retrying.");
  if (reply.data.wantId) return;
  const rows = await exchange(request, book);
  requireBoard(Array.isArray(rows), "Invalid OTC order book.");
  const found = rows.filter(row => row?.id === wantId);
  const listed = wantSchema.safeParse(found[0]?.want);
  requireBoard(found.length === 1 && listed.success && found[0].signature === signed
    && hashStruct({ types: wants, primaryType: "Want", data: listed.data }) === wantId,
    "The OTC listing does not match the signed AMZN request.");
}

function unseal(secret: Hex, boxed: z.infer<typeof envelope>) {
  try {
    const shared = secp256k1.getSharedSecret(hexToBytes(secret), Buffer.from(boxed.ephPub, "hex"), false);
    const key = createHash("sha256").update(shared).digest();
    const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(boxed.iv, "hex"));
    decipher.setAuthTag(Buffer.from(boxed.tag, "hex"));
    const bytes = Buffer.concat([decipher.update(Buffer.from(boxed.ct, "hex")), decipher.final()]);
    return payload.parse(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)));
  } catch {
    // Decryption and validation errors can include the seller's private terms.
    throw new DeskError(409, "board_hold", "Could not verify the sealed AMZN order.");
  }
}

export async function readOffer(state: BuyerWant, seller: Address, now: number, request: typeof fetch, book: string) {
  const want = verifyWant(state);
  const { wantId, secret } = state;
  requireBoard(addresses.safeParse(seller).success && !isAddressEqual(seller, reader.wallet)
    && Number.isSafeInteger(now) && now > 0 && want.expiry >= BigInt(now + 60) && want.expiry <= BigInt(now + 1800),
    "Check the AMZN seller and request expiry.");
  const replies = await exchange(request, book + "/" + wantId + "/offers");
  requireBoard(Array.isArray(replies), "Invalid OTC offer list.");
  const matches = replies.filter(r => typeof r?.seller === "string" && r.seller.toLowerCase() === seller.toLowerCase());
  const parsed = envelope.safeParse(matches[0]);
  requireBoard(matches.length === 1 && parsed.success, "Expected exactly one sealed offer from the selected seller.");
  const box = parsed.data;
  const ctHash = keccak256(Buffer.concat([box.ephPub, box.iv, box.ct, box.tag].map(s => Buffer.from(s, "hex"))));
  const message = { wantId, seller, ctHash, expiry: BigInt(box.expiry) };
  requireBoard((box.wantId === undefined || box.wantId === wantId) && box.expiry >= now + 60 && message.expiry <= want.expiry &&
    await verifyTypedData({ address: seller, domain, types: envelopes, primaryType: "Envelope", message, signature: box.signature }),
    "The seller's envelope signature or expiry does not match.");
  const { order, counter } = unseal(secret, box);
  const { totalOriginalConsiderationItems, ...terms } = order.parameters;
  const [stock] = terms.offer;
  const [payment] = terms.consideration;
  const priceMicro = payment.startAmount;
  requireBoard(isAddressEqual(terms.offerer, seller) && isAddressEqual(payment.recipient, seller)
    && totalOriginalConsiderationItems === 1n && terms.startTime === 0n && terms.endTime >= BigInt(now + 60)
    && terms.endTime <= want.expiry && stock.identifierOrCriteria === 0n && payment.identifierOrCriteria === 0n
    && stock.token === token && stock.startAmount === lot && stock.endAmount === lot && payment.token === USDG
    && priceMicro > 0n && priceMicro === payment.endAmount && priceMicro * 1000n <= want.maxPayPerWholeWei,
    "The sealed order differs from the one AMZN lot requested.");
  const components = { ...terms, counter };
  requireBoard(await verifyTypedData({ address: seller, domain: seaportDomain, types: orders, primaryType: "OrderComponents",
    message: components, signature: order.signature }), "Invalid Seaport seller signature.");
  const orderHash = hashStruct({ types: orders, primaryType: "OrderComponents", data: components });
  const fulfillment = [[{ orderIndex: 0n, itemIndex: 0n }]];
  const data = encodeFunctionData({ abi: fillAbi, functionName: "fulfillAvailableAdvancedOrders",
    args: [[{ ...order, numerator: 1n, denominator: 1n, extraData: "0x" }], [], fulfillment, fulfillment, zeroHash, reader.wallet, 1n] });
  return { orderHash, priceMicro, expiry: Math.min(box.expiry, Number(terms.endTime)), data, counter };
}

export function verifySimulation(data: Hex | undefined, seller: Address, priceMicro: bigint): boolean {
  if (!data || !addresses.safeParse(seller).success || isAddressEqual(seller, reader.wallet)
    || priceMicro <= 0n || priceMicro > 1_000_000n) return false;
  const stock = { offerer: seller, conduitKey: zeroHash,
    item: { itemType: 1, token, identifier: 0n, amount: lot, recipient: reader.wallet } };
  const payment = { offerer: reader.wallet, conduitKey: zeroHash,
    item: { itemType: 1, token: USDG, identifier: 0n, amount: priceMicro, recipient: seller } };
  // The order must fill in full with exactly these two transfers, in either execution order.
  return [[stock, payment], [payment, stock]].some(executions =>
    encodeFunctionResult({ abi: fillAbi, functionName: "fulfillAvailableAdvancedOrders", result: [[true], executions] }) === data.toLowerCase());
}

/** The settlement record sits beside the order book: SA_OTC_URL with its last path segment replaced by `settled`. */
export async function reportFill(wantId: Hash, hash: Hash, request: typeof fetch, book: string) {
  requireBoard([wantId, hash].every(h => /^0x[0-9a-f]{64}$/.test(h) && h !== zeroHash), "Check the AMZN settlement references.");
  const result = await exchange(request, new URL("settled", book).href, { wantId, txHash: hash });
  const reply = z.object({ ok: z.literal(true), wantId: z.literal(wantId).optional(), txHash: z.literal(hash).optional(),
    error: z.never().optional() }).safeParse(result);
  requireBoard(reply.success, "Check Tokyo's AMZN settlement record.");
}
