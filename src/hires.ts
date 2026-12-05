import type { DatabaseSync } from "node:sqlite";
import type { Hono } from "hono";
import type { Address, Hex, PublicClient } from "viem";
import { z } from "zod";
import { proofOf, signedBy } from "./access.ts";
import { DeskError } from "./errors.ts";
import { termsOf } from "./quote.ts";
import { TASK_STATES } from "./shapes.ts";
import { hiresMessage } from "./signing.ts";
import type { HoldingRow, PeriodRow, Store, TaskRow } from "./store.ts";

/** How far the signed time may be from the desk's clock, either way. Each nonce is taken once inside it. */
export const HIRES_WINDOW = 120;
const PAGE = 100;

const links = (base: string, api: string, page: string) => ({ api: `${base}${api}`, page: `${base}${page}` });
const link = z.strictObject({ api: z.string().describe("The resource in the API."), page: z.string().describe("Its page in the desk's web app.") });

export const hireSchema = z.strictObject({
  taskId: z.uuid(),
  product: z.enum(["job", "run", "seat"]),
  title: z.string(),
  state: z.enum(TASK_STATES),
  agentId: z.string(),
  quoteId: z.uuid(),
  createdAt: z.number().int(),
  updatedAt: z.number().int(),
  links: link,
});

export const heldSeatSchema = z.strictObject({
  agentId: z.string(),
  state: z.enum(["active", "grace", "releasing", "released"]),
  openedAt: z.number().int(),
  endsAt: z.number().int().describe("The end of the last month paid for."),
  graceUntil: z.number().int().nullable(),
  releasedAt: z.number().int().nullable(),
  months: z.array(z.strictObject({ taskId: z.uuid(), startAt: z.number().int(), endAt: z.number().int(), endedAt: z.number().int().nullable() })),
  links: link,
});

export const hiresSchema = z.strictObject({
  wallet: z.string(),
  hires: z.array(hireSchema).describe("Jobs, commissioned runs and seat months, newest first. A seat's messages are on the seat."),
  seats: z.array(heldSeatSchema).describe("Every seat this wallet holds or held on this desk, newest first."),
  next: z.string().nullable().describe("Pass as `before` for the next page of hires, or null when there is none."),
});

export const hiresQuery = z.strictObject({ before: z.string().regex(/^\d{1,12}\.[0-9a-f-]{36}$/, "Pass back the `next` of the page before.").optional() });

export type Hires = z.infer<typeof hiresSchema>;

/**
 * GET /v1/hires: the jobs, runs and seats one wallet holds on this desk, to that wallet alone. The request carries its
 * signature over `hiresMessage` in the X-Wallet headers, as seat reads do, with a nonce as operator requests have; the
 * signed time must be within two minutes of the desk's clock, and each nonce is taken once.
 */
export function mountHires(app: Hono, { store, db, reads, publicUrl, now = () => Math.floor(Date.now() / 1000) }: { store: Store; db: DatabaseSync; reads: Pick<PublicClient, "verifyMessage" | "getCode">; publicUrl: string; now?: () => number }) {
  db.exec("create table if not exists hire_reads (wallet text not null, nonce text not null, at integer not null, primary key (wallet, nonce))");
  const use = db.prepare("insert or ignore into hire_reads (wallet, nonce, at) values (?, ?, ?)");
  const prune = db.prepare("delete from hire_reads where at < ?");
  const page = db.prepare(`select t.*, q.terms, q.private from tasks t join quotes q on q.id = t.quote_id
    where lower(t.client) = lower(:wallet) and t.parent is null and (:at is null or t.created_at < :at or (t.created_at = :at and t.id > :id))
    order by t.created_at desc, t.id limit :limit`);
  const holdings = db.prepare("select * from seat_holdings where client = lower(?) order by opened_at desc, id");

  async function signer(headers: Headers): Promise<Address> {
    const proof = proofOf(headers);
    const how = (wallet = "<wallet>") => `Sign the five lines "Shipped Agents", "Read the hires of ${wallet}", "Desk ${publicUrl}", "At <unix seconds>" and "Nonce <16 to 64 letters, digits, - or _>" with that wallet (personal_sign), then send X-Wallet, X-Wallet-At, X-Wallet-Nonce and X-Wallet-Signature. Each nonce is taken once.`;
    if (!proof?.nonce) throw new DeskError(401, "signature_required", `Only the wallet itself can list its hires. ${how(proof?.address)}`);
    const t = now();
    if (Math.abs(t - proof.at) > HIRES_WINDOW) throw new DeskError(401, "stale", `The signed time is more than two minutes off. ${how(proof.address)}`);
    if (!(await signedBy(reads, proof.address, hiresMessage(proof.address, publicUrl, proof.at, proof.nonce), proof.signature as Hex))) throw new DeskError(401, "bad_signature", `The signature is not X-Wallet's over this list. ${how(proof.address)}`);
    prune.run(t - 2 * HIRES_WINDOW);
    if (Number(use.run(proof.address.toLowerCase(), proof.nonce, proof.at).changes) !== 1) throw new DeskError(401, "replayed", `That nonce was already used. ${how(proof.address)}`);
    return proof.address;
  }

  app.get("/v1/hires", async (c) => {
    const query = hiresQuery.safeParse(c.req.query());
    if (!query.success) throw new DeskError(400, "bad_request", query.error.issues.map((i) => `${i.path.join(".") || "query"}: ${i.message}`).join("; "));
    const wallet = await signer(c.req.raw.headers);
    const [at, id] = query.data.before ? [Number(query.data.before.split(".")[0]), query.data.before.slice(query.data.before.indexOf(".") + 1)] : [null, null];
    const rows = page.all({ wallet, at, id, limit: PAGE + 1 }) as unknown as (TaskRow & { terms: string; private: string | null })[];
    const shown = rows.slice(0, PAGE);
    const last = shown.at(-1);
    const seats = query.data.before ? [] : (holdings.all(wallet) as unknown as HoldingRow[]);
    const body: Hires = {
      wallet,
      hires: shown.map((t) => ({ taskId: t.id, product: t.product, title: termsOf(t).title, state: t.state, agentId: t.agent_id, quoteId: t.quote_id, createdAt: t.created_at, updatedAt: t.updated_at, links: links(publicUrl, `/v1/tasks/${t.id}`, `/tasks/${t.id}`) })),
      seats: seats.map((h) => ({
        agentId: h.agent_id,
        state: h.state,
        openedAt: h.opened_at,
        endsAt: h.ends_at,
        graceUntil: h.grace_until,
        releasedAt: h.released_at,
        months: store.seats.periods(h.id).map((p: PeriodRow) => ({ taskId: p.task_id, startAt: p.start_at, endAt: p.end_at, endedAt: p.ended_at })),
        links: links(publicUrl, `/v1/seats/${h.agent_id}`, `/seats/${h.agent_id}`),
      })),
      next: rows.length > PAGE && last ? `${last.created_at}.${last.id}` : null,
    };
    return c.json(body, 200, { "cache-control": "private, no-store", vary: "x-wallet, x-wallet-at, x-wallet-signature" });
  });
}
