import { getAddress, type Address } from "viem";

/**
 * The reason a payment was made:
 * - earned: bought on a paid job for another client;
 * - commissioned: paid for by the product's own team.
 */
export type Mark = "earned" | "commissioned";

export const MARKS: readonly Mark[] = ["earned", "commissioned"];

export const LEGEND: Record<Mark, string> = {
  earned: "Earned: bought on a paid job for another client.",
  commissioned: "Commissioned: paid for by the product's own team.",
};

export interface Product {
  id: string;
  name: string;
  /** The wallet that publishes the product's skill and speaks for its team. */
  owner: Address;
  payees: readonly Address[];
}

export interface Hirer {
  client: Address;
  /** Payees the client declared as its own in the signed terms, and any wallets it declared as the same owner. */
  own: readonly Address[];
}

export interface Marked {
  mark: Mark;
  product: Product | null;
}

/** A payment to the hirer, to a payee it declared as its own, or to a product it owns is commissioned; any other is earned. */
export function markOf(payee: Address, hirer: Hirer | null, products: readonly Product[]): Marked {
  const to = getAddress(payee);
  const product = products.find((p) => p.payees.some((address) => getAddress(address) === to)) ?? null;
  if (hirer) {
    const own = new Set([hirer.client, ...hirer.own].map((address) => getAddress(address)));
    if (own.has(to) || (product && own.has(getAddress(product.owner)))) return { mark: "commissioned", product };
  }
  return { mark: "earned", product };
}
