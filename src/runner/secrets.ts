import type { DatabaseSync } from "node:sqlite";
import type { Context, Hono } from "hono";
import { DeskError } from "../errors.ts";
import { termsOf } from "../quote.ts";
import type { Sealer } from "../seal.ts";
import type { QuoteRow, Store, TaskState } from "../store.ts";
import { SIGNATURE_HEADER } from "../workroom/wording.ts";
import { openSchema, SECRET_BYTES_MAX } from "./wire.ts";

/** States after which a task's work is over, and its test secrets are not needed again. */
const OVER: readonly TaskState[] = ["delivered", "paid", "refunded", "ended", "failed"];
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** The most one workroom's secrets may be once sealed to the runner, as its open takes them. */
const SEALED_MAX = openSchema.shape.secrets.unwrap().maxLength ?? 0;

/** How long `sealSecrets` makes these secrets: its key, nonce and tag around their JSON, in unpadded base64url. */
export const sealedLength = (secrets: Record<string, string>) => Math.ceil(((32 + 12 + 16) + Buffer.byteLength(JSON.stringify(secrets), "utf8")) * 4 / 3);

const listOf = (names: string[]) => (names.length === 1 ? names[0]! : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`);

/**
 * A runner hire's test secrets, sealed under the desk's key in the store, one row per quote and name. The client sends
 * each after signing, with its signature over the quote; the terms name them, never their values. They go to the
 * runner only inside a workroom's open, sealed again to the runner's own key, and are deleted once the hire's workroom
 * closes, when the quote lapses unaccepted, and when the work fails. No value is logged or answered, ever.
 */
export function testSecrets({ db, sealer, store, now = () => Math.floor(Date.now() / 1000) }: { db: DatabaseSync; sealer: Sealer; store: Store; now?: () => number }) {
  db.exec("create table if not exists runner_secrets (quote_id text not null, name text not null, sealed blob not null, at integer not null, primary key (quote_id, name))");
  const label = (quote: string, name: string) => `runner-secret ${quote} ${name}`;
  const named = (row: QuoteRow) => termsOf(row).runner?.secrets ?? [];
  const stored = (quote: string) => new Set((db.prepare("select name from runner_secrets where quote_id = ?").all(quote) as { name: string }[]).map((r) => r.name));
  /** Whether a quote's secrets are no longer wanted: it lapsed unaccepted, or its task's work is over. */
  const lapsed = (quote: string) => {
    const row = store.quotes.get(quote);
    if (!row) return true;
    const task = store.tasks.forQuote(quote);
    return task ? OVER.includes(task.state) : row.status !== "open" || row.expires_at < now();
  };

  return {
    /** Each secret a quote's terms name, and whether the desk holds it. */
    held(quote: string): { name: string; received: boolean }[] {
      const row = store.quotes.get(quote);
      if (!row) return [];
      const have = stored(quote);
      return named(row).map((name) => ({ name, received: have.has(name) }));
    },

    /** The refusal for accepting or paying a quote whose secrets are not all in; null when they are. */
    unsent(quote: string, route: "accept" | "pay"): string | null {
      const names = this.held(quote).filter((s) => !s.received).map((s) => s.name);
      if (!names.length) return null;
      const one = names.length === 1;
      return `The desk has not received your test ${one ? "secret" : "secrets"} ${listOf(names)}, which this hire's terms name. Nothing was ${route === "pay" ? "charged" : "signed or recorded"}. Send ${one ? "it" : "each"} to PUT /v1/quotes/${quote}/secrets/{name} with the signature you made over the quote in ${SIGNATURE_HEADER}, then ${route} again.`;
    },

    /** Takes one secret a quote's terms name, sealed; a second send before the hire is accepted replaces the first. */
    put(quote: string, name: string, value: Uint8Array) {
      const row = store.quotes.get(quote);
      if (!row) throw new DeskError(404, "unknown_quote", "No quote has that id. Ask for a quote first.");
      const names = named(row);
      if (!names.length) throw new DeskError(400, "no_secrets", "This quote's terms name no test secrets. Secrets go with a runner hire that names them.");
      if (store.tasks.forQuote(quote)) throw new DeskError(409, "quote_used", "This hire is accepted, so its secrets can no longer be changed.");
      if (row.status !== "open" || row.expires_at < now()) throw new DeskError(410, "quote_expired", "This quote has expired, so it takes no secrets. Ask for a new one.");
      if (!names.includes(name)) throw new DeskError(404, "not_in_terms", `This quote's terms name no secret called ${JSON.stringify(name.slice(0, 64))}. Send each under the name you gave it in the quote request.`);
      if (!value.length) throw new DeskError(422, "empty_secret", `${name} arrived empty. Send its value as the request's body.`);
      if (value.length > SECRET_BYTES_MAX) throw new DeskError(413, "secret_too_large", `A test secret is at most ${SECRET_BYTES_MAX} bytes. Nothing was kept.`);
      let text: string;
      try {
        text = new TextDecoder("utf-8", { fatal: true }).decode(value);
      } catch {
        throw new DeskError(422, "bad_secret", `${name} is not UTF-8 text. Nothing was kept.`);
      }
      // Each value may be at most SECRET_BYTES_MAX, and together, sealed, they still have to fit the runner's open.
      if (sealedLength({ ...this.reveal(quote), [name]: text }) > SEALED_MAX) throw new DeskError(413, "secrets_too_large", `With ${name}, this hire's test secrets come to more than the test machine takes for one workroom. Nothing was kept. Send shorter values.`);
      db.prepare("insert into runner_secrets (quote_id, name, sealed, at) values (?, ?, ?, ?) on conflict (quote_id, name) do update set sealed = excluded.sealed, at = excluded.at").run(quote, name, sealer.seal(Buffer.from(text, "utf8"), label(quote, name)), now());
      return { name, stored: true as const };
    },

    /** The plain values of a quote's secrets, for a workroom's open; only those its terms name. */
    reveal(quote: string): Record<string, string> {
      const row = store.quotes.get(quote);
      const names = new Set(row ? named(row) : []);
      const out: Record<string, string> = {};
      for (const r of db.prepare("select name, sealed from runner_secrets where quote_id = ?").all(quote) as { name: string; sealed: Uint8Array }[]) {
        if (names.has(r.name)) out[r.name] = sealer.open(r.sealed, label(quote, r.name)).toString("utf8");
      }
      return out;
    },

    drop: (quote: string) => void db.prepare("delete from runner_secrets where quote_id = ?").run(quote),

    /** Drops the secrets of quotes that lapsed unaccepted or whose task's work is over. */
    sweep(): number {
      let dropped = 0;
      for (const { quote_id: quote } of db.prepare("select distinct quote_id from runner_secrets").all() as { quote_id: string }[]) {
        if (!lapsed(quote)) continue;
        this.drop(quote);
        dropped++;
      }
      return dropped;
    },
  };
}

export type TestSecrets = ReturnType<typeof testSecrets>;

/**
 * The client's own routes for a runner quote's test secrets: `PUT /v1/quotes/:id/secrets/:name` takes one value as the
 * request's body; `GET /v1/quotes/:id/secrets` says which the desk holds, by name. Each request carries the client's
 * signature over the quote, checked first: without it every request gets the same 404, as for workroom files.
 */
export function mountSecrets(app: Hono, secrets: TestSecrets, signedBy: (quote: string, signature: string) => Promise<boolean>) {
  const client = async (c: Context) => {
    const quote = c.req.param("id") ?? "";
    const signature = c.req.header(SIGNATURE_HEADER) ?? "";
    if (!UUID.test(quote) || !/^0x[0-9a-fA-F]{2,}$/.test(signature) || !(await signedBy(quote, signature).catch(() => false))) {
      throw new DeskError(404, "not_found", `Nothing here for this request. A runner quote's client sends its test secrets with the signature it made over the quote, in the ${SIGNATURE_HEADER} header.`);
    }
    return { quote, secrets };
  };
  app.put("/v1/quotes/:id/secrets/:name", async (c) => {
    const { quote, secrets: held } = await client(c);
    held.sweep();
    const declared = Number(c.req.header("content-length") ?? 0);
    if (declared > SECRET_BYTES_MAX) throw new DeskError(413, "secret_too_large", `A test secret is at most ${SECRET_BYTES_MAX} bytes. Nothing was kept.`);
    const value = new Uint8Array(await c.req.arrayBuffer());
    try {
      return c.json(held.put(quote, c.req.param("name"), value), 201, { "cache-control": "no-store" });
    } finally {
      value.fill(0);
    }
  });
  app.get("/v1/quotes/:id/secrets", async (c) => {
    const { quote, secrets: held } = await client(c);
    return c.json({ secrets: held.held(quote) }, 200, { "cache-control": "private, no-store" });
  });
}
