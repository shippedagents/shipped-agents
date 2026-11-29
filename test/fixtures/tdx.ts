import { readFileSync } from "node:fs";
import { join } from "node:path";
import { bytesToHex, hexToBytes, type Address, type Hash } from "viem";
import { reportDataOf, serialize, type EvidenceDocument } from "../../src/evidence.ts";
import { decode, encode } from "../simulator/attestation.ts";

const base = JSON.parse(readFileSync(join(import.meta.dirname, "dstack", "evidence-v1.json"), "utf8")) as EvidenceDocument;

/**
 * TDX evidence the dstack simulator produced, moved to another subject: the binding is written into the quote and the
 * attestation's report data. Every offline check passes; the quote's signature does not, so tests stub `verifyQuote`.
 */
export function tdxEvidence(subject: { chainId: number; identityRegistry: Address; agentId: bigint; agentWallet: Address; binding: Hash }): string {
  const reportData = reportDataOf(subject.binding);
  const quote = hexToBytes(base.quote!);
  quote.set(reportData, 48 + 520);
  const attestation = decode(hexToBytes(base.attestation!)) as Map<string, Map<string, Map<string, number[]>>>;
  const tdx = attestation.get("platform")!.get("data")!;
  tdx.set("quote", Array.from(quote));
  attestation.get("stack")!.get("data")!.set("report_data", Array.from(reportData));
  return serialize({
    ...base,
    chainId: subject.chainId,
    identityRegistry: subject.identityRegistry,
    agentId: subject.agentId.toString(),
    agentWallet: subject.agentWallet,
    binding: subject.binding,
    quote: bytesToHex(quote),
    attestation: bytesToHex(encode(attestation as never)),
  });
}
