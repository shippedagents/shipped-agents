import { DEEDS, USDG } from "@shippedcalls/sdk";
import { encodeAbiParameters, isAddress, isAddressEqual, isHash, isHex, keccak256, pad, parseAbi, parseAbiItem, parseEventLogs, parseSignature, recoverTypedDataAddress, toEventSelector, toHex, type Address, type Hash, type Hex, type PrivateKeyAccount, type PublicClient, type TransactionReceipt } from "viem";

/**
 * Money back for the parts of an accepted hire that were not delivered. Shipped's registry pays the agent the whole
 * price on an acceptance, so the failed parts' shares come back from the agent's wallet. They rest on no one's memory:
 * with step one the client holds an order the agent's wallet signed, a USDG transfer (EIP-3009) of exactly that amount
 * to the client, usable by anyone from a date after the last moment a reviewer can rule. The desk pays at once on an
 * acceptance under the order's own number, and voids the number when the job ends any other way. USDG takes a number
 * once, so the client is paid once. No Node-only import, for a browser.
 */
export const PART_REFUND = "shipped-agents/part-refund/v1";
/** What an agent's ledger says such a payment was for. */
export const PART_REFUND_PURPOSE = "Back to the client: the shares of the hire's parts that were not delivered";
/** The same for an order its holder sent on a job that owed none, before the desk had cancelled it. */
export const PART_REFUND_TAKEN = "A refund order for parts not delivered, sent by its holder on a job that owed none";
/** How long after the last moment a reviewer can rule an order's date is: the desk's time to void one that is not owed. */
export const REFUND_AFTER = 3 * 86_400;
/** How long an order stays usable from its date. */
const ORDER_LASTS = 365 * 86_400;

/**
 * Who bears Shipped's fee on what comes back, in the terms of hires quoted from now on. The registry takes its fee on
 * the whole price whatever comes back later: with "shipped" the client gets the failed parts' whole shares, with "client"
 * the shares less that fee. A hire keeps the one its client signed.
 */
export const REFUND_FEE_FROM: RefundRule["feeFrom"] = "shipped";

/** The rule a hire's terms carry, which the client signs: failed parts' shares come back, by an order usable from `from`. */
export interface RefundRule {
  rule: typeof PART_REFUND;
  from: number;
  feeFrom: "shipped" | "client";
}

export interface RefundOrder {
  from: Address;
  to: Address;
  /** USDG base units. */
  value: string;
  validAfter: number;
  validBefore: number;
  nonce: Hash;
  signature: Hex;
}

/** What comes back on an acceptance of one delivery: the parts it is for, the amount and the order for it. */
export interface Refund {
  amount: string;
  parts: number[];
  /** The delivery it is for, from 1: each has an order of its own. */
  delivery: number;
  order: RefundOrder;
}

/** The hire a refund is for, as the chain and the signed terms give it. */
export interface RefundJob {
  chainId: number;
  jobId: string;
  client: Address;
  agentWallet: Address;
  rule: RefundRule;
  /** USDG base units. */
  price: bigint;
  bond: bigint;
  /** Shipped's fee on the job, fixed on the registry when the job was opened. */
  feeBps: number;
  /** Each part's share of the price, in order. */
  shares: readonly string[];
}

const domain = (chainId: number) => ({ name: "Global Dollar", version: "1", chainId, verifyingContract: USDG }) as const;
const types = {
  TransferWithAuthorization: [
    { name: "from", type: "address" },
    { name: "to", type: "address" },
    { name: "value", type: "uint256" },
    { name: "validAfter", type: "uint256" },
    { name: "validBefore", type: "uint256" },
    { name: "nonce", type: "bytes32" },
  ],
  CancelAuthorization: [
    { name: "authorizer", type: "address" },
    { name: "nonce", type: "bytes32" },
  ],
} as const;

/**
 * What comes back for `failed`: their shares added up, less Shipped's fee on them where the terms have the client bear
 * it, and never more than the job pays the agent after that fee, which the registry takes on the price and the bond
 * together. The bond is never part of it.
 */
export function refundFor(job: Pick<RefundJob, "price" | "bond" | "feeBps" | "shares"> & { rule: Pick<RefundRule, "feeFrom"> }, failed: readonly number[]): bigint {
  const shares = failed.reduce((sum, part) => sum + BigInt(job.shares[part - 1]!), 0n);
  const owed = job.rule.feeFrom === "client" ? shares - (shares * BigInt(job.feeBps)) / 10_000n : shares;
  const pay = job.price - ((job.price + job.bond) * BigInt(job.feeBps)) / 10_000n;
  return owed < pay ? owed : pay;
}

/** The order's number: anyone works it out from the job and the delivery, and USDG takes it once. */
export const refundNonce = ({ chainId, jobId }: Pick<RefundJob, "chainId" | "jobId">, delivery: number): Hash =>
  keccak256(encodeAbiParameters([{ type: "string" }, { type: "uint256" }, { type: "address" }, { type: "uint256" }, { type: "uint256" }], [PART_REFUND, BigInt(chainId), DEEDS, BigInt(jobId), BigInt(delivery)]));

const transferData = (chainId: number, o: Omit<RefundOrder, "signature">) => ({ domain: domain(chainId), types: { TransferWithAuthorization: types.TransferWithAuthorization }, primaryType: "TransferWithAuthorization", message: { from: o.from, to: o.to, value: BigInt(o.value), validAfter: BigInt(o.validAfter), validBefore: BigInt(o.validBefore), nonce: o.nonce } }) as const;

type Signs = Pick<PrivateKeyAccount, "signTypedData">;

/** The refund a delivery carries, with its dated order; null when every part was delivered. */
export async function refundOn(account: Signs, job: RefundJob, failed: readonly number[], delivery: number): Promise<Refund | null> {
  const amount = refundFor(job, failed);
  if (amount <= 0n) return null;
  const order = { from: job.agentWallet, to: job.client, value: amount.toString(), validAfter: job.rule.from, validBefore: job.rule.from + ORDER_LASTS, nonce: refundNonce(job, delivery) };
  return { amount: order.value, parts: [...failed], delivery, order: { ...order, signature: await account.signTypedData(transferData(job.chainId, order)) } };
}

/** The same payment under the same number, usable at once and for a short time: what the desk sends on an acceptance. */
export async function usableNow(account: Signs, chainId: number, order: RefundOrder, validBefore: number): Promise<RefundOrder> {
  const { signature: _, ...dated } = order;
  const now = { ...dated, validAfter: 0, validBefore };
  return { ...now, signature: await account.signTypedData(transferData(chainId, now)) };
}

const parts = (signature: Hex) => {
  const { r, s, v, yParity } = parseSignature(signature);
  return [Number(v ?? BigInt(yParity + 27)), r, s] as const;
};

/** What an order is sent, cancelled and looked up with on USDG. */
export const REFUND_ABI = parseAbi([
  "function transferWithAuthorization(address from, address to, uint256 value, uint256 validAfter, uint256 validBefore, bytes32 nonce, uint8 v, bytes32 r, bytes32 s)",
  "function cancelAuthorization(address authorizer, bytes32 nonce, uint8 v, bytes32 r, bytes32 s)",
  "function authorizationState(address authorizer, bytes32 nonce) view returns (bool)",
  "function balanceOf(address account) view returns (uint256)",
  "event Transfer(address indexed from, address indexed to, uint256 value)",
]);

const used = parseAbiItem("event AuthorizationUsed(address indexed authorizer, bytes32 indexed nonce)");
const cancelled = parseAbiItem("event AuthorizationCanceled(address indexed authorizer, bytes32 indexed nonce)");

/**
 * The logs that spent an order's number between two blocks. USDG marks a number spent when it pays and when it is
 * cancelled, and logs either under the wallet and the number, so one query finds both.
 */
export const spendLogs = (reads: Pick<PublicClient, "request">, order: Pick<RefundOrder, "from" | "nonce">, from: bigint, to: bigint): Promise<readonly { transactionHash: Hash | null }[]> =>
  reads.request({ method: "eth_getLogs", params: [{ address: USDG, topics: [[toEventSelector(used), toEventSelector(cancelled)], pad(order.from.toLowerCase() as Hex), order.nonce], fromBlock: toHex(from), toBlock: toHex(to) }] });

/**
 * What a transaction did with an order's number: `paid` when it used the number and moved the order's amount from the
 * agent's wallet to the client, `cancelled` when it cancelled the number, `other` when it used it and paid the client
 * nothing. Null when it did none of these. The spent flag alone tells none of them apart, and a receipt's success
 * proves no payment.
 */
export function spentIn(receipt: Pick<TransactionReceipt, "status" | "logs" | "transactionHash">, order: Pick<RefundOrder, "from" | "to" | "value" | "nonce">): { how: "paid" | "cancelled" | "other"; tx: Hash } | null {
  if (receipt.status !== "success") return null;
  const logs = receipt.logs.filter((l) => isAddressEqual(l.address, USDG));
  const spent = parseEventLogs({ abi: [used, cancelled], logs, args: { authorizer: order.from, nonce: order.nonce } });
  if (!spent.length) return null;
  const tx = receipt.transactionHash;
  if (spent.some((l) => l.eventName === "AuthorizationCanceled")) return { how: "cancelled", tx };
  const moved = parseEventLogs({ abi: REFUND_ABI, logs, eventName: "Transfer" }).some((l) => isAddressEqual(l.args.from, order.from) && isAddressEqual(l.args.to, order.to) && l.args.value === BigInt(order.value));
  return { how: moved ? "paid" : "other", tx };
}

/** The arguments of USDG's `transferWithAuthorization` for an order. */
export const payArgs = (o: RefundOrder) => [o.from, o.to, BigInt(o.value), BigInt(o.validAfter), BigInt(o.validBefore), o.nonce, ...parts(o.signature)] as const;

/** The arguments of USDG's `cancelAuthorization` for an order's number, signed by the wallet it draws on. */
export async function voidArgs(account: Signs, chainId: number, order: Pick<RefundOrder, "from" | "nonce">) {
  const signature = await account.signTypedData({ domain: domain(chainId), types: { CancelAuthorization: types.CancelAuthorization }, primaryType: "CancelAuthorization", message: { authorizer: order.from, nonce: order.nonce } });
  return [order.from, order.nonce, ...parts(signature)] as const;
}

/** Whether the wallet an order draws on signed it. */
export async function signedBy(chainId: number, order: RefundOrder): Promise<boolean> {
  const signer = await recoverTypedDataAddress({ ...transferData(chainId, order), signature: order.signature }).catch(() => null);
  return signer !== null && isAddressEqual(signer, order.from);
}

/** Whether what a desk serves as a refund has a refund's shape, so nothing it holds is read as something else. */
export function wellFormed(refund: Refund): boolean {
  const { order, parts, amount, delivery } = refund;
  const units = (v: unknown) => typeof v === "string" && /^\d{1,30}$/.test(v);
  return (
    units(amount) && Array.isArray(parts) && parts.every(Number.isSafeInteger) && Number.isSafeInteger(delivery) && delivery > 0 && Boolean(order) &&
    [order.from, order.to].every((a) => isAddress(a, { strict: false })) && units(order.value) && [order.validAfter, order.validBefore].every((t) => Number.isSafeInteger(t) && t > 0) &&
    isHash(order.nonce) && isHex(order.signature)
  );
}

/**
 * Holds what a delivery says comes back to the hire's signed terms: the right parts, the right amount, and an order that
 * draws it from the agent's wallet to the client, usable from the date in the terms. Returns what does not hold.
 */
export async function checkRefund(job: RefundJob, failed: readonly number[], refund: Refund | null | undefined): Promise<string[]> {
  const amount = refundFor(job, failed);
  if (!refund) return amount > 0n ? ["Parts were not delivered, and the delivery carries no refund for them."] : [];
  if (!wellFormed(refund)) return ["The refund the delivery carries cannot be read."];
  const { order } = refund;
  const problems: string[] = [];
  if (refund.parts.length !== failed.length || refund.parts.some((part, i) => part !== failed[i])) problems.push("The refund is not for the parts that were not delivered.");
  if (BigInt(refund.amount) !== amount || order.value !== refund.amount) problems.push("The refund is not those parts' shares of the price in the signed terms.");
  if (!isAddressEqual(order.from, job.agentWallet) || !isAddressEqual(order.to, job.client)) problems.push("The refund's order does not pay the client from the agent's wallet.");
  if (order.validAfter !== job.rule.from || order.validBefore < order.validAfter + ORDER_LASTS) problems.push("The refund's order cannot be used from the date the terms give, for a year.");
  if (order.nonce !== refundNonce(job, refund.delivery)) problems.push("The refund's order does not carry the number of this job and delivery.");
  if (!(await signedBy(job.chainId, order))) problems.push("The refund's order is not signed by the agent's wallet.");
  return problems;
}
