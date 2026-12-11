import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { quoteRequest } from "./quote.ts";
import { BUNDLE_MAX } from "./terms-shape.ts";

export { BUNDLE_MAX };
export const bundleLimit = (maxSeats: number | null) => Math.min(maxSeats ?? BUNDLE_MAX, BUNDLE_MAX);

/**
 * A bundle of new seats for one client: one ordinary seat quote for each seat, with its own agent, terms and engagement
 * for the client to sign, paid for with one x402 payment of their total. Every seat keeps its own engagement on the
 * registry, under the client's own signature over it; the bundle only groups the quotes and their one payment.
 */
export const bundleRequest = z.strictObject({
  seats: z.number().int().min(2, "A bundle is 2 seats or more; take one seat with a quote of its own.").max(BUNDLE_MAX, `A bundle is at most ${BUNDLE_MAX} seats.`),
  request: z.unknown(),
});

/** The seat request every seat of a bundle is quoted for: a new seat, so no renewal and no agent of its own choosing. */
export function bundleSeat(raw: unknown) {
  const parsed = quoteRequest.safeParse(raw);
  if (!parsed.success) return { error: parsed.error.issues.map((i) => `request.${i.path.join(".") || "request"}: ${i.message}`).join("; ") } as const;
  const request = parsed.data;
  if (request.product !== "seat") return { error: "request.product: A bundle is of seats." } as const;
  if (request.agentId || request.agent) return { error: "request: A bundle takes new seats, each with an agent the desk picks: renew a seat, or choose its agent, with a quote of its own." } as const;
  if (request.trading) return { error: "request.trading: A bundle takes seats that do not trade. Ask for a seat that trades with a quote of its own." } as const;
  return { request } as const;
}

export interface BundleRow {
  id: string;
  client: string;
  /** The seats' quote ids, in the order their engagements are signed and their parts of the payment are recorded. */
  quotes: string;
  total: string;
  expires_at: number;
  /** The id of the authorization that paid it, once a payment is taken. */
  payment: string | null;
  created_at: number;
}

export function openBundles(db: DatabaseSync, now = () => Math.floor(Date.now() / 1000)) {
  db.exec(`
    create table if not exists seat_bundles (
      id text primary key, client text not null, quotes text not null, total text not null, expires_at integer not null,
      payment text, created_at integer not null
    );
  `);
  const get = (id: string) => db.prepare("select * from seat_bundles where id = ?").get(id) as BundleRow | undefined;
  return {
    get,
    quotesOf: (row: BundleRow) => JSON.parse(row.quotes) as string[],
    add(row: Omit<BundleRow, "payment" | "created_at">) {
      db.prepare("insert into seat_bundles (id, client, quotes, total, expires_at, payment, created_at) values (?, ?, ?, ?, ?, null, ?)").run(row.id, row.client, row.quotes, row.total, row.expires_at, now());
      return get(row.id)!;
    },
    /** A client's open quotes, as one caller asked for them, that belong to bundles, and how many bundles they make. */
    open(client: string, caller: string, at: number) {
      const row = db
        .prepare("select count(*) as quotes, count(distinct b.id) as bundles from seat_bundles b join json_each(b.quotes) j join quotes q on q.id = j.value where lower(q.client) = lower(?) and q.caller = ? and q.status = 'open' and q.expires_at >= ?")
        .get(client, caller, at) as { quotes: number; bundles: number };
      return { quotes: Number(row.quotes), bundles: Number(row.bundles) };
    },
    /** Removes bundles that were never paid and whose quotes ran out more than `age` seconds ago. Returns how many. */
    prune: (age: number) => Number(db.prepare("delete from seat_bundles where payment is null and expires_at < ?").run(now() - age).changes),
    /** The payment that took the bundle; false when another payment took it first. */
    paid: (id: string, payment: string) => Number(db.prepare("update seat_bundles set payment = ? where id = ? and payment is null").run(payment, id).changes) === 1,
  };
}

export type Bundles = ReturnType<typeof openBundles>;
