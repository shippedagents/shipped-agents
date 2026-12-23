import type { Address, Hex } from "viem";
import type { QuoteView } from "../src/client.ts";
import type { Check, HirePart, ClientModel, InputFile, RunnerHire, SeatCaps } from "../src/quote.ts";

/** A quote's terms, as the desk serves them at their hash. */
export type Terms = QuoteView["terms"];

/**
 * Terms as a page shows them: with the client's own title, brief, docs address, skills, a seat's caps, a runner hire's test
 * machine (`machine`, beside the terms' own `runner: true`) and whose model key it runs on where this browser has them
 * (v1 terms hold them; for v2 terms, the private part of a hire it saved or of a public hire), and the product's own
 * title with no brief where it does not.
 */
export type Shown = (Terms extends infer T ? (T extends unknown ? Omit<T, "title"> : never) : never) & { title: string; brief?: string; specialistBrief?: string; docsUrl?: string | null; uploads?: { name: string; hash: string }[]; inputs?: InputFile[]; checks?: Check[]; machine?: RunnerHire; caps?: SeatCaps; parts?: HirePart[]; model?: ClientModel };

export function shown(terms: Terms, part: QuoteView["private"] | null | undefined): Shown {
  if (terms.format === "shipped-agents/terms/v1" || !part) return terms;
  return { ...terms, title: part.title, brief: part.brief, ...(part.specialistBrief ? { specialistBrief: part.specialistBrief } : {}), docsUrl: part.docsUrl, uploads: part.uploads, ...(part.inputs ? { inputs: part.inputs } : {}), ...(part.checks ? { checks: part.checks } : {}), ...(part.runner ? { machine: part.runner } : {}), ...(part.caps ? { caps: part.caps } : {}), ...(part.parts ? { parts: part.parts } : {}), ...(part.model ? { model: part.model } : {}) };
}

/** A listed product, as `GET /v1/catalog` serves it. */
export interface Listing {
  id: string;
  name: string;
  description: string;
  site: string;
  owner: Address;
  payees: Address[];
  /** The payees whose payments count toward the product: the owner's own wallet, and each wallet that signed for it. */
  provenPayees: Address[];
  version: number;
  skill: { name: string; version: string; hash: Hex; hosts: string[] };
  listedAt: number;
  updatedAt: number;
}

/** A catalog submission's review, as `GET /v1/catalog/submissions/{id}` serves it. */
export interface SubmissionView {
  id: string;
  product: string;
  state: "pending" | "approved" | "rejected" | "cancelled";
  version: number | null;
  reason: string | null;
  submittedAt: number;
  reviewedAt: number | null;
}
