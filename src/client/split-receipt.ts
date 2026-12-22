import { USDG } from "@shippedcalls/sdk";
import { BaseError, concat, isAddress, keccak256, parseAbiItem, parseEventLogs, TransactionNotFoundError, TransactionReceiptNotFoundError, zeroAddress, zeroHash, type Address, type Hash, type PublicClient, type TransactionReceipt } from "viem";
import type { Deliverable } from "../envelope.ts";
import { matchesRunBill } from "../meter.ts";
import type { QuoteView, TaskView } from "../shapes.ts";
import { apiSpent } from "../specialist-proof.ts";
import type { Verdict } from "./report.ts";

type Terms = Pick<QuoteView["terms"], "product" | "mode" | "meter" | "price" | "client" | "agentId" | "agentWallet" | "payment">;
type Result = Pick<Verdict, "checks" | "notChecked">;
type Leg = { name: string; hash: Hash; from: Address; to: Address; units: string; paymentId?: string };

const transfer = parseAbiItem("event Transfer(address indexed from, address indexed to, uint256 value)");
const authorization = parseAbiItem("event AuthorizationUsed(address indexed authorizer, bytes32 indexed nonce)");
const address = (v: unknown): v is Address => typeof v === "string" && isAddress(v, { strict: false }) && v !== zeroAddress;
const hash = (v: unknown): v is Hash => typeof v === "string" && /^0x[0-9a-f]{64}$/i.test(v) && v !== zeroHash;
const same = (a: unknown, b: string) => typeof a === "string" && a.toLowerCase() === b.toLowerCase();

function confirms(receipt: TransactionReceipt, leg: Leg): boolean {
  if (receipt?.status !== "success" || !Array.isArray(receipt.logs) || !same(receipt.transactionHash, leg.hash)) return false;
  const logs = receipt.logs.filter((log) => !log.removed && same(log.address, USDG) && (!log.transactionHash || same(log.transactionHash, leg.hash)));
  const transfers = parseEventLogs({ abi: [transfer], logs }).filter(({ args }) =>
    same(args.from, leg.from) && same(args.to, leg.to) && args.value.toString() === leg.units);
  if (!leg.paymentId) return transfers.length > 0;
  // A different purchase for the same amount is not proof of this x402 payment.
  return parseEventLogs({ abi: [authorization], logs }).some(({ args, logIndex }) =>
    same(args.authorizer, leg.from) && same(leg.paymentId, keccak256(concat([leg.from, args.nonce]))) &&
    transfers.some((log) => log.logIndex === logIndex + 1));
}

/** The payer may differ from the client. The till must return the balance to the wallet that actually funded it. */
export async function checkSplitReceipt(reads: PublicClient | null, task: TaskView, terms: Terms, delivery: Deliverable, till: Address): Promise<Result> {
  const name = "split_receipt";
  const fail = (detail: string): Result => ({ checks: [{ name, ok: false, detail }], notChecked: [] });
  const unknown = (detail: string): Result => ({ checks: [], notChecked: [{ name, detail }] });
  const p = task.payment;
  const worker = p?.specialist;
  const reserved = terms.meter?.specialist;
  const bill = delivery.meter;
  const currency = /^eip155:([1-9]\d{0,11}):(0x[0-9a-f]{40})$/i.exec(terms.price?.asset);
  if (!p || !worker || !reserved || !bill || terms.product !== "run" || terms.mode !== "task" || terms.payment !== "x402" ||
      !currency || !same(currency[2], USDG) || terms.price.symbol !== "USDG" || terms.price.decimals !== 6 ||
      !hash(p.id) || delivery.paymentId !== p.id || !matchesRunBill(terms, bill) || p.amount !== terms.price.amount) {
    return fail("The payment, prepaid ceiling or bill does not match the two-agent quote.");
  }
  if (task.product !== "run" || delivery.product !== "run" || delivery.taskId !== task.id ||
      !address(terms.client) || !same(task.client, terms.client) || !same(delivery.client, terms.client) ||
      !address(till) || !address(terms.agentWallet) || !address(reserved.wallet) || same(terms.agentWallet, till) || same(reserved.wallet, till) ||
      same(terms.agentWallet, reserved.wallet) || terms.agentId === reserved.agentId || task.agentId !== terms.agentId || delivery.agentId !== terms.agentId ||
      !same(delivery.agentWallet, terms.agentWallet) || !same(p.agentWallet, terms.agentWallet) ||
      worker.agentId !== reserved.agentId || !same(worker.wallet, reserved.wallet) || worker.fee !== reserved.fee) {
    return fail("The payment names a different task, client, lead or specialist.");
  }

  const chainId = Number(currency[1]);
  const fee = delivery.specialist ? reserved.fee : "0";
  if (bill.specialistFee !== fee || (delivery.specialist && (delivery.specialist.agentId !== reserved.agentId || !same(delivery.specialist.wallet, reserved.wallet)))) {
    return fail("The specialist payout does not match the delivered work.");
  }
  try {
    if (apiSpent(delivery.payments, chainId).toString() !== bill.apiSpend) return fail("The reimbursement differs from the settled API expenses.");
  } catch {
    return fail("The delivery does not identify valid API expenses.");
  }
  const lead = (BigInt(bill.charge) - BigInt(fee)).toString();
  const paidLead = p.agentTx != null;
  const paidWorker = worker.tx != null;
  const paidBack = p.refunded !== "0";
  const allPaid = paidLead && (fee === "0" || paidWorker);
  // The desk records each split's order. A refund-first split returns the payer's unused funds before the payouts and
  // names that transfer; a split decided before that order, or by an earlier desk, returns them last, as its latest.
  const first = p.splitOrder === "refund_first";
  if (first ? p.refundTx === undefined : p.refundTx != null) return fail("The payment's refund transaction does not match the order of its split.");
  const refundTx = first ? p.refundTx : p.movedTx;
  if ((paidLead && !hash(p.agentTx)) || (paidWorker && (!hash(worker.tx) || !paidLead || fee === "0")) ||
      worker.paid !== (paidWorker ? fee : "0") || p.released !== (paidWorker ? bill.charge : paidLead ? lead : "0") ||
      (paidBack && (p.refunded !== bill.refund || !hash(refundTx) || (!first && !allPaid))) ||
      (first && ((p.refundTx !== null) !== paidBack || (paidLead && bill.refund !== "0" && !paidBack)))) {
    return fail("The recorded amounts or transaction references do not match the worker payouts and refund.");
  }

  const legs: Leg[] = [];
  if (p.state === "pending") {
    if (p.payer !== null || p.settledTx !== null || p.movedTx !== null || paidLead || paidBack) return fail("The pending payment already claims a transfer.");
    return unknown("The payer's x402 transfer is still pending.");
  }
  if (!address(p.payer) || same(p.payer, till) || !hash(p.settledTx)) return fail("The payment lacks a valid payer or funding transaction.");
  legs.push({ name: "funding", hash: p.settledTx, from: p.payer, to: till, units: p.amount, paymentId: p.id });
  const refund: Leg | null = paidBack && hash(refundTx) ? { name: "refund", hash: refundTx, from: till, to: p.payer, units: bill.refund } : null;
  if (first && refund) legs.push(refund);
  if (hash(p.agentTx)) legs.push({ name: "lead payout", hash: p.agentTx, from: till, to: terms.agentWallet, units: lead });
  if (hash(worker.tx)) legs.push({ name: "specialist payout", hash: worker.tx, from: till, to: reserved.wallet, units: fee });
  if (!first && refund) legs.push(refund);

  const final = allPaid && (paidBack || bill.refund === "0");
  const owed = bill.refund !== "0" && !paidBack;
  const expected = final ? (paidBack ? "split" : "released") : (first ? owed : allPaid) ? "refunding" : "releasing";
  if (p.state !== expected && !(p.state === "held" && !paidLead && !paidBack)) return fail("The payment state is inconsistent with its confirmed transfers.");
  if ((legs.length > 1 ? !same(p.movedTx, legs.at(-1)!.hash) : p.movedTx !== null) ||
      new Set(legs.map((leg) => leg.hash.toLowerCase())).size !== legs.length) return fail("The latest transfer is incorrect or a transaction was counted twice.");

  if (!reads) return unknown("No RPC was provided to verify the payment and payouts.");
  try {
    if (await reads.getChainId() !== chainId) return fail("The RPC is on a different chain than the signed USDG price.");
  } catch {
    return unknown("The RPC could not identify the settlement chain.");
  }
  const receipts = await Promise.allSettled(legs.map(({ hash }) => reads.getTransactionReceipt({ hash })));
  const missing: string[] = [];
  let previous: TransactionReceipt | undefined;
  for (const [i, leg] of legs.entries()) {
    const read = receipts[i]!;
    if (read.status === "rejected") {
      const error = read.reason;
      if (error instanceof BaseError && error.walk((e) => e instanceof TransactionNotFoundError || e instanceof TransactionReceiptNotFoundError)) {
        return fail(`The claimed ${leg.name} transaction was not found on chain.`);
      }
      missing.push(leg.name);
      continue;
    }
    const receipt = read.value;
    if (!confirms(receipt, leg)) return fail(`The ${leg.name} receipt does not show ${leg.units} USDG units from ${leg.from} to ${leg.to}.`);
    if (previous && (receipt.blockNumber < previous.blockNumber ||
        (receipt.blockNumber === previous.blockNumber && receipt.transactionIndex <= previous.transactionIndex))) {
      return fail(`The ${leg.name} transaction predates a transfer it depends on.`);
    }
    previous = receipt;
  }
  if (missing.length) return unknown(`Could not read the receipts for ${missing.join(", ")}.`);
  if (!final) return unknown("The transfers recorded so far match the bill. Settlement is still in progress.");
  return { checks: [{ name, ok: true, detail: "The USDG funding, worker payouts and any refund match the signed task and its bill." }], notChecked: [] };
}
