import { canonical } from "@shippedcalls/sdk";
import { keccak256, stringToBytes, type Hash } from "viem";
import type { Terms } from "./quote.ts";
import { teamTermsSchema, TEAM_TERMS, type TeamTerms } from "./terms-shape.ts";

/** A team's terms as its engagement hashes them. */
export function teamDocument(seats: readonly { terms: Pick<Terms, "quoteId" | "agentId" | "provider" | "client" | "price" | "issuedAt" | "validUntil">; termsHash: string }[], bundleId: string) {
  const first = seats[0]!.terms;
  const terms: TeamTerms = {
    format: TEAM_TERMS,
    bundleId,
    provider: first.provider,
    client: first.client,
    agentId: first.agentId,
    total: seats.reduce((sum, s) => sum + BigInt(s.terms.price.amount), 0n).toString(),
    seats: seats.map((s) => ({ quoteId: s.terms.quoteId, agentId: s.terms.agentId, termsHash: s.termsHash.toLowerCase(), price: s.terms.price.amount })),
    issuedAt: first.issuedAt,
    validUntil: Math.min(...seats.map((s) => s.terms.validUntil)),
  };
  const document = canonical(terms);
  return { terms, document, termsHash: keccak256(stringToBytes(document)) };
}

/** The team terms in `document`, or null when it is another kind of terms. The caller checks the document's hash. */
export function teamIn(document: string): TeamTerms | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(document);
  } catch {
    return null;
  }
  const team = teamTermsSchema.safeParse(parsed);
  return team.success ? team.data : null;
}

/**
 * Whether an engagement that names `agentId` with the terms in `document`, already checked against the hash on chain,
 * covers a hire of `seat`. A single hire's engagement names the seat itself; a team's names its first seat, and its
 * terms name the rest. Returns the hash of the seat's own terms, or null.
 */
export function seatTerms(engagement: { agentId: bigint | string; termsHash: string }, document: string, seat: string): Hash | null {
  const team = teamIn(document);
  if (!team) return String(engagement.agentId) === seat ? (engagement.termsHash.toLowerCase() as Hash) : null;
  if (team.agentId !== String(engagement.agentId)) return null;
  return (team.seats.find((s) => s.agentId === seat)?.termsHash.toLowerCase() as Hash | undefined) ?? null;
}
