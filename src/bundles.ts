import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { quoteRequest } from "./quote.ts";
import { BUNDLE_MAX, SEAT_BY_SEAT_MAX } from "./terms-shape.ts";

export { BUNDLE_MAX, SEAT_BY_SEAT_MAX };
export const bundleLimit = (maxSeats: number | null) => Math.min(maxSeats ?? BUNDLE_MAX, BUNDLE_MAX);

/**
 * A bundle of new seats for one client: one ordinary seat quote for each seat, with its own agent and terms, paid for
 * with one x402 payment of their total. The client signs once for the whole bundle: the registry then records one
 * engagement for the team, whose terms name every seat by its agent and its own terms' hash (src/team.ts). A client may
 * instead sign each seat's own engagement, as bundles were signed before, and then each is recorded on its own. The desk
 * pays the gas of every one of those, so a bundle signed that way is at most SEAT_BY_SEAT_MAX seats.
 */
export const bundleRequest = z.strictObject({
  seats: z.number().int().min(2, "A bundle is 2 seats or more; take one seat with a quote of its own.").max(BUNDLE_MAX, `A bundle is at most ${BUNDLE_MAX} seats.`),
  request: z.unknown(),
});

/**
 * What a bundle spends of the asking address's quote limit: one for every ten seats. Its quotes are made, paid and
 * refunded as one, so a client whose wallet declines the first try can ask again.
 */
export const bundleCost = (seats: number) => Math.ceil(seats / 10);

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
  /** The team's terms and the engagement over them, for one signature. Null for a bundle quoted before teams had them. */
  terms: string | null;
  terms_hash: string | null;
  message: string | null;
  /** The client's signature over the team's engagement; null until it is paid, and for one signed seat by seat. */
  signature: string | null;
  engagement_id: string | null;
}

export function openBundles(db: DatabaseSync, now = () => Math.floor(Date.now() / 1000)) {
  db.exec(`
    create table if not exists seat_bundles (
      id text primary key, client text not null, quotes text not null, total text not null, expires_at integer not null,
      payment text, created_at integer not null
    );
  `);
  const have = new Set((db.prepare("pragma table_info(seat_bundles)").all() as { name: string }[]).map((c) => c.name));
  for (const column of ["terms", "terms_hash", "message", "signature", "engagement_id"]) if (!have.has(column)) db.exec(`alter table seat_bundles add column ${column} text`);
  db.exec("create index if not exists seat_bundles_terms on seat_bundles(terms_hash)");
  db.exec("create index if not exists seat_bundles_engagement on seat_bundles(engagement_id)");
  // Which bundle a seat's quote is in, by the quote. Bundles written by a release without this table are added on open.
  db.exec(`
    create table if not exists seat_bundle_quotes (quote_id text primary key, bundle_id text not null) without rowid;
    create index if not exists seat_bundle_quotes_bundle on seat_bundle_quotes(bundle_id);
    insert or ignore into seat_bundle_quotes (quote_id, bundle_id)
      select j.value, b.id from seat_bundles b join json_each(b.quotes) j where b.id not in (select bundle_id from seat_bundle_quotes);
  `);
  const get = (id: string) => db.prepare("select * from seat_bundles where id = ?").get(id) as BundleRow | undefined;
  return {
    get,
    quotesOf: (row: BundleRow) => JSON.parse(row.quotes) as string[],
    add(row: Pick<BundleRow, "id" | "client" | "quotes" | "total" | "expires_at" | "terms" | "terms_hash" | "message">) {
      db.prepare("insert into seat_bundles (id, client, quotes, total, expires_at, payment, created_at, terms, terms_hash, message) values (?, ?, ?, ?, ?, null, ?, ?, ?, ?)").run(row.id, row.client, row.quotes, row.total, row.expires_at, now(), row.terms, row.terms_hash, row.message);
      db.prepare("insert into seat_bundle_quotes (quote_id, bundle_id) select value, ? from json_each(?)").run(row.id, row.quotes);
      return get(row.id)!;
    },
    byTermsHash: (hash: string) => db.prepare("select * from seat_bundles where terms_hash = ?").get(hash.toLowerCase()) as BundleRow | undefined,
    byEngagement: (id: string) => db.prepare("select * from seat_bundles where engagement_id = ?").get(id) as BundleRow | undefined,
    /** The bundle a seat's quote was paid in under one signature, or undefined when the seat has a signature of its own. */
    signedWith: (quoteId: string) => db.prepare("select b.* from seat_bundle_quotes q join seat_bundles b on b.id = q.bundle_id where q.quote_id = ? and b.signature is not null").get(quoteId) as BundleRow | undefined,
    /**
     * The teams an agent was hired in with one signature: their engagement on the registry, which names the first seat's
     * agent, how many seats it covers, when this agent's seat was ended before its month ran out, and whether the seat
     * failed: it never started and was refunded, so the agent was not hired in that team.
     */
    hiresOf: (agentId: string) =>
      (
        db
          .prepare("select b.engagement_id as engagementId, json_array_length(b.quotes) as seats, p.ended_at as endedAt, t.state = 'failed' as failed from tasks t join seat_bundle_quotes q on q.quote_id = t.quote_id join seat_bundles b on b.id = q.bundle_id left join seat_periods p on p.task_id = t.id where t.agent_id = ? and b.engagement_id is not null")
          .all(agentId) as { engagementId: string; seats: number; endedAt: number | null; failed: number }[]
      ).map((r) => ({ ...r, failed: r.failed === 1 })),
    sign: (id: string, signature: string) => void db.prepare("update seat_bundles set signature = ? where id = ?").run(signature, id),
    /** The team's engagement is on chain: every seat of the bundle is hired under it. */
    opened(id: string, engagementId: string) {
      db.prepare("update seat_bundles set engagement_id = ? where id = ?").run(engagementId, id);
      db.prepare("update tasks set engagement_id = ? where engagement_id is null and quote_id in (select quote_id from seat_bundle_quotes where bundle_id = ?)").run(engagementId, id);
    },
    /** A client's open quotes, as one caller asked for them, that belong to bundles, and how many bundles they make. */
    open(client: string, caller: string, at: number) {
      const row = db
        .prepare("select count(*) as quotes, count(distinct j.bundle_id) as bundles from quotes q join seat_bundle_quotes j on j.quote_id = q.id where lower(q.client) = lower(?) and q.caller = ? and q.status = 'open' and q.expires_at >= ?")
        .get(client, caller, at) as { quotes: number; bundles: number };
      return { quotes: Number(row.quotes), bundles: Number(row.bundles) };
    },
    /** Removes bundles that were never paid and whose quotes ran out more than `age` seconds ago. Returns how many. */
    prune(age: number) {
      const gone = Number(db.prepare("delete from seat_bundles where payment is null and expires_at < ?").run(now() - age).changes);
      if (gone) db.exec("delete from seat_bundle_quotes where bundle_id not in (select id from seat_bundles)");
      return gone;
    },
    /** The payment that took the bundle; false when another payment took it first. */
    paid: (id: string, payment: string) => Number(db.prepare("update seat_bundles set payment = ? where id = ? and payment is null").run(payment, id).changes) === 1,
  };
}

export type Bundles = ReturnType<typeof openBundles>;
