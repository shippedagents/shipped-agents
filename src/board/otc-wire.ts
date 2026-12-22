import { createCipheriv, createHash, randomBytes } from "node:crypto";
import { secp256k1 } from "@noble/curves/secp256k1";
import { getAddress, hashStruct, isAddressEqual, keccak256, parseUnits, verifyTypedData, zeroAddress, zeroHash, type Address, type Hash, type PrivateKeyAccount } from "viem";
import { z } from "zod";
import { CHAIN_ID, USDG } from "../chain.ts";
import { requireBoard, zeniJob as job } from "./contract.ts";

export const seaport = getAddress("0x0000000000000068f116a894984e2db1123eb395");
export const seaportDomain = { name: "Seaport", version: "1.6", chainId: CHAIN_ID, verifyingContract: seaport } as const;
export const domain = { name: "TokyoOTC", version: "1", chainId: CHAIN_ID } as const;
export const service = "https://206-189-237-229.sslip.io/otc/v0/wants";
export const addresses = z.string().regex(/^0x[0-9a-fA-F]{40}$/).transform((s) => getAddress(s)).refine((v) => v !== zeroAddress);
const whole = job.reward / 10n ** BigInt(job.decimals);
export const uint = z.union([z.int().nonnegative(), z.string().regex(/^(0|[1-9]\d{0,77})$/)]).transform(BigInt).refine((n) => n < 1n << 256n);
const hash = z.string().regex(/^0x[0-9a-f]{64}$/).transform((v) => v as Hash);
export const wantSchema = z.strictObject({
  maker: addresses, token: addresses, payToken: addresses, qtyWei: uint, maxPayPerWholeWei: uint,
  expiry: uint, nonce: uint, encPubKey: z.string().regex(/^0[23][a-fA-F0-9]{64}$/),
});
const send = z.literal(true).optional();

export const otcRequest = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("status") }),
  z.strictObject({ action: z.literal("revoke"), send }),
  z.strictObject({
    action: z.literal("offer"), wantId: hash, buyer: addresses, send,
    price: z.string().regex(/^(0|[1-9]\d{0,11})(\.\d{1,6})?$/).refine((p) => /[1-9]/.test(p)),
  }),
]);
export type OtcRequest = z.infer<typeof otcRequest>;
type Offer = Extract<OtcRequest, { action: "offer" }>;

export const wants = {
  Want: [
    { name: "maker", type: "address" }, { name: "token", type: "address" }, { name: "payToken", type: "address" },
    { name: "qtyWei", type: "uint256" }, { name: "maxPayPerWholeWei", type: "uint256" },
    { name: "expiry", type: "uint256" }, { name: "nonce", type: "uint256" }, { name: "encPubKey", type: "string" },
  ],
} as const;
export const envelopes = {
  Envelope: [
    { name: "wantId", type: "bytes32" }, { name: "seller", type: "address" },
    { name: "ctHash", type: "bytes32" }, { name: "expiry", type: "uint256" },
  ],
} as const;
const item = [
  { name: "itemType", type: "uint8" }, { name: "token", type: "address" }, { name: "identifierOrCriteria", type: "uint256" },
  { name: "startAmount", type: "uint256" }, { name: "endAmount", type: "uint256" },
] as const;
export const orders = {
  OfferItem: item,
  ConsiderationItem: [...item, { name: "recipient", type: "address" }],
  OrderComponents: [
    { name: "offerer", type: "address" }, { name: "zone", type: "address" },
    { name: "offer", type: "OfferItem[]" }, { name: "consideration", type: "ConsiderationItem[]" },
    { name: "orderType", type: "uint8" }, { name: "startTime", type: "uint256" }, { name: "endTime", type: "uint256" },
    { name: "zoneHash", type: "bytes32" }, { name: "salt", type: "uint256" }, { name: "conduitKey", type: "bytes32" },
    { name: "counter", type: "uint256" },
  ],
} as const;

export async function exchange(request: typeof fetch, url: string, post?: object): Promise<unknown> {
  const reply = await request(url, {
    method: post ? "POST" : "GET", signal: AbortSignal.timeout(10_000), redirect: "error", cache: "no-store", credentials: "omit",
    headers: post ? { "content-type": "application/json" } : { accept: "application/json" },
    body: post && JSON.stringify(post),
  });
  const limit = post ? 8192 : 512 * 1024;
  if (!reply.ok || reply.redirected || (reply.url && reply.url !== url) || !reply.body ||
      !/^application\/json(?:;|$)/i.test(reply.headers.get("content-type") ?? "") || Number(reply.headers.get("content-length")) > limit) {
    await reply.body?.cancel();
    throw new Error("Unconfirmed OTC response");
  }
  const bytes: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of reply.body) {
    size += chunk.length;
    if (size > limit) throw new Error("Oversized OTC response");
    bytes.push(chunk);
  }
  return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(bytes)));
}

/**
 * The operator supplies the independently confirmed buyer and request ID. The ID commits to the encryption key.
 * Verify a signature if the feed includes one, and report whether it did in the preview. `book` is SA_OTC_URL.
 */
export async function readWant(req: Offer, now: number, request: typeof fetch, book: string) {
  const listings = await exchange(request, book);
  requireBoard(Array.isArray(listings), "Invalid OTC order book.");
  const found = listings.filter((row) => row?.id === req.wantId);
  requireBoard(found.length === 1, "The buyer request is missing or listed twice.");
  const { want, signature } = found[0];
  const parsed = wantSchema.safeParse(want);
  requireBoard(parsed.success, "Invalid OTC request fields.");
  const data = parsed.data;
  requireBoard(hashStruct({ primaryType: "Want", types: wants, data }) === req.wantId && isAddressEqual(data.maker, req.buyer)
    && !isAddressEqual(req.buyer, job.wallet) && isAddressEqual(data.token, job.token) && isAddressEqual(data.payToken, USDG)
    && data.qtyWei === job.reward, "The buyer, quantity, token pair or request digest differs.");
  requireBoard(data.expiry > BigInt(now + 60) && data.expiry <= BigInt(now + 1800), "Check the buyer request expiry.");
  if (signature !== undefined) {
    requireBoard(typeof signature === "string" && /^0x[0-9a-fA-F]{130}$/.test(signature)
      && await verifyTypedData({ address: req.buyer, domain, types: wants, primaryType: "Want", message: data, signature: signature as Hash }),
      "The buyer signature does not match.");
  }
  const pub = Buffer.from(data.encPubKey, "hex");
  secp256k1.Point.fromHex(pub).assertValidity();
  const price = parseUnits(req.price, 6);
  requireBoard(price > 0n && price <= data.maxPayPerWholeWei, "The price exceeds the buyer limit.");
  // A price in the wrong unit is off by a power of ten; half the buyer's own limit is far above any such slip.
  requireBoard(price * 2n >= data.maxPayPerWholeWei, "The price is under half the buyer's limit. Check its unit: USDG per whole token.");
  return { wantId: req.wantId, buyer: req.buyer, pub, expiry: Number(data.expiry), total: price * whole, buyerSigned: signature !== undefined };
}
type Terms = Awaited<ReturnType<typeof readWant>>;

function leg(token: Address, amount: bigint) {
  return { itemType: 1, token, identifierOrCriteria: 0n, startAmount: amount, endAmount: amount };
}

// Tokyo's buyer accepts PARTIAL_OPEN only, so the order names no buyer: anyone who obtains the decrypted order can fill
// it. Every fill still owes its exact share of USDG to the Reader.
function components(terms: Terms, counter: bigint) {
  return {
    offerer: job.wallet, zone: zeroAddress, offer: [leg(job.token, job.reward)],
    consideration: [{ ...leg(USDG, terms.total), recipient: job.wallet }],
    orderType: 1, startTime: 0n, endTime: BigInt(terms.expiry), zoneHash: zeroHash,
    salt: BigInt(terms.wantId), conduitKey: zeroHash, counter,
  };
}

export const orderHash = (terms: Terms, counter: bigint) =>
  hashStruct({ types: orders, primaryType: "OrderComponents", data: components(terms, counter) });

/** No unsealed order or signature goes back through the operator API. */
export async function postOffer(terms: Terms, counter: bigint, seller: PrivateKeyAccount, request: typeof fetch, book: string) {
  requireBoard(isAddressEqual(seller.address, job.wallet), "The offer is for another worker.");
  const key = secp256k1.utils.randomPrivateKey();
  const ephPub = Buffer.from(secp256k1.getPublicKey(key, true));
  // Tokyo hashes the full uncompressed shared point, including its prefix.
  const aes = createHash("sha256").update(secp256k1.getSharedSecret(key, terms.pub, false)).digest();
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", aes, iv);
  const message = components(terms, counter);
  const sig = await seller.signTypedData({ domain: seaportDomain, types: orders, primaryType: "OrderComponents", message });
  const { counter: _, ...parameters } = message;
  const order = { parameters: { ...parameters, totalOriginalConsiderationItems: 1n }, signature: sig };
  const wire = JSON.stringify({ order, counter }, (_, value) => typeof value === "bigint" ? { $b: String(value) } : value);
  const ct = Buffer.concat([cipher.update(wire), cipher.final()]);
  const tag = cipher.getAuthTag();
  const ctHash = keccak256(Buffer.concat([ephPub, iv, ct, tag]));
  const signature = await seller.signTypedData({
    domain, types: envelopes, primaryType: "Envelope",
    message: { wantId: terms.wantId, seller: job.wallet, ctHash, expiry: BigInt(terms.expiry) },
  });
  const reply = await exchange(request, book + "/" + terms.wantId + "/offers", {
    seller: job.wallet, expiry: terms.expiry, signature, ephPub: ephPub.toString("hex"),
    iv: iv.toString("hex"), ct: ct.toString("hex"), tag: tag.toString("hex"),
  });
  const result = z.object({ ok: z.literal(true), wantId: z.literal(terms.wantId).optional(), seller: addresses.optional(), error: z.never().optional() }).safeParse(reply);
  requireBoard(result.success && (!result.data.seller || isAddressEqual(result.data.seller, job.wallet)), "OTC post unconfirmed. Check the order before retrying.");
}
