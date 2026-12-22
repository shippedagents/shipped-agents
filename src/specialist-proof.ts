import { hashJson, USDG } from "@shippedcalls/sdk";
import { recoverMessageAddress, type Address, type Hash, type Hex } from "viem";
import type { Deliverable } from "./envelope.ts";
import type { QuoteView } from "./shapes.ts";

export interface SpecialistResult {
  agentId: string;
  wallet: Address;
  summary: string;
  body: string;
  transcriptHead: Hash;
  sources?: { url: string; sha256: string; truncated: boolean }[];
  signature: Hex;
}

export function specialistMessage(taskId: string, termsHash: string, work: Omit<SpecialistResult, "signature">) {
  return `Shipped Agents specialist delivery v1\n${hashJson({ taskId, termsHash, work })}`;
}

export function apiSpent(payments: Deliverable["payments"], chainId: number) {
  let total = 0n;
  for (const payment of payments) {
    if (payment.status !== "settled" || payment.amount === "0") continue;
    if (payment.chainId !== chainId || payment.asset.toLowerCase() !== USDG.toLowerCase() || payment.via ||
        !payment.tx || !/^0x[0-9a-f]{64}$/i.test(payment.tx) ||
        !/^[1-9]\d{0,77}$/.test(payment.amount)) throw new Error("Unverified API purchase.");
    total += BigInt(payment.amount);
  }
  return total;
}

export async function verifiesSpecialist(terms: Pick<QuoteView["terms"], "mode" | "meter" | "agentId" | "agentWallet">, delivery: Deliverable, chainId: number): Promise<boolean> {
  const second = terms.meter?.specialist;
  const result = delivery.specialist;
  if (!second) return result === undefined;
  if (terms.mode !== "task" || terms.meter?.payout !== "agent" || !delivery.meter ||
      second.agentId === terms.agentId || second.wallet.toLowerCase() === terms.agentWallet.toLowerCase() ||
      delivery.agentId !== terms.agentId || delivery.agentWallet !== terms.agentWallet) return false;
  try {
    if (delivery.meter.apiSpend !== apiSpent(delivery.payments, chainId).toString()) return false;
    if (!result) return delivery.meter.specialistFee === "0";
    if (delivery.meter.specialistFee !== second.fee || result.agentId !== second.agentId || result.wallet !== second.wallet ||
        !result.body.trim() || !result.summary.trim() || !/^0x[0-9a-f]{64}$/.test(result.transcriptHead)) return false;
    const { signature, ...work } = result;
    const message = specialistMessage(delivery.taskId, delivery.termsHash, work);
    return (await recoverMessageAddress({ message, signature })).toLowerCase() === second.wallet.toLowerCase();
  } catch {
    return false;
  }
}
