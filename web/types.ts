import type { Address, Hex } from "viem";
import type { QuoteView } from "../src/client.ts";

/** A quote's terms, as the desk serves them at their hash. */
export type Terms = QuoteView["terms"];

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
