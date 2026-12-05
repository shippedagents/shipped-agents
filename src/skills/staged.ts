import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import type { Context, Hono } from "hono";
import { z } from "zod";
import { DeskError } from "../errors.ts";
import { termsOf as termsOfRow, type Terms } from "../quote.ts";
import { syncDir, writeAtomic, type Sealer } from "../seal.ts";
import type { HoldingRow, Store } from "../store.ts";
import { checkSkill, fromBundle, type Problem } from "./check.ts";
import { SeatSkillError, type SeatSkills } from "./seat.ts";

/**
 * A seat's own skills, checked in the client's page, staged on the desk against the quote before the seat exists. The
 * quote's terms name each by its skill hash, and the client's signature covers the terms, so only those exact files
 * are taken: sealed, kept apart for that quote and its client, never served back, loaded only onto the seat that quote
 * opens for that client, and dropped when the quote lapses unpaid or its seat never opens.
 *
 * Each skill is, in turn:
 * - `missing`: named in the terms, its files not on the desk;
 * - `staged`: on the desk, the quote not paid yet;
 * - `loading`: the quote is paid and the seat is being recorded;
 * - `loaded`: installed on the seat, as its record shows;
 * - `refused`: it could not be loaded, with the reason.
 */
export type StagedState = "missing" | "staged" | "loading" | "loaded" | "refused";

export interface SkillState {
  name: string;
  source: "upload" | "catalog";
  hash: string | null;
  state: StagedState;
  reason: string | null;
  problems: Problem[];
}

const SCHEMA = `
create table if not exists staged_skills (
  quote_id text not null, name text not null, hash text not null, client text not null, state text not null,
  staged_at integer not null, agent_id text, reason text, problems text, done_at integer,
  primary key (quote_id, name)
);
`;

type Row = { quote_id: string; name: string; hash: string; client: string; state: "staged" | "loaded" | "refused"; agent_id: string | null; reason: string | null; problems: string | null };

const NEVER_ARRIVED = "Its files never reached the desk before the seat was recorded. Upload the folder from the seat console's Skills tab.";

export function stagedSkills({ db, dataDir, sealer, store, skills, now = () => Math.floor(Date.now() / 1000) }: { db: DatabaseSync; dataDir: string; sealer: Sealer; store: Store; skills: Pick<SeatSkills, "install" | "list">; now?: () => number }) {
  db.exec(SCHEMA);
  const root = join(dataDir, "staged");
  const file = (quoteId: string, name: string) => join(root, quoteId, `${name}.sealed`);
  const label = (quoteId: string, name: string) => `staged:${quoteId}:${name}`;
  const rows = (quoteId: string) => db.prepare("select * from staged_skills where quote_id = ?").all(quoteId) as Row[];
  const finish = db.prepare("update staged_skills set state = ?, agent_id = ?, reason = ?, problems = ?, done_at = ? where quote_id = ? and name = ?");

  const termsOf = (quoteId: string) => {
    const row = store.quotes.get(quoteId);
    return row ? { row, terms: termsOfRow(row) } : null;
  };
  /** The quote lapsed unpaid, or was paid and its seat never opened: what was staged for it is no longer wanted. */
  const lapsed = (quoteId: string) => {
    const found = termsOf(quoteId);
    if (!found) return true;
    const task = store.tasks.forQuote(quoteId);
    if (task) return task.state === "failed" && !store.seats.period(task.id);
    return found.row.status === "expired" || found.row.expires_at < now();
  };
  const drop = (quoteId: string, name?: string) => {
    if (name) rmSync(file(quoteId, name), { force: true });
    else rmSync(join(root, quoteId), { recursive: true, force: true });
  };

  /** Each skill a seat quote names, and where it stands. */
  function status(quoteId: string): SkillState[] {
    const found = termsOf(quoteId);
    if (!found) throw new DeskError(404, "unknown_quote", "No quote has that id. Ask for a quote first.");
    const kept = new Map(rows(quoteId).map((r) => [r.name, r]));
    const paid = Boolean(store.tasks.forQuote(quoteId));
    return (found.terms.uploads ?? []).map((u): SkillState => {
      const r = kept.get(u.name);
      const state: StagedState = !r ? "missing" : r.state === "staged" ? (paid ? "loading" : "staged") : r.state;
      return { name: u.name, source: "upload", hash: u.hash, state, reason: r?.reason ?? null, problems: r?.problems ? (JSON.parse(r.problems) as Problem[]) : [] };
    });
  }

  return {
    status,

    /** The skills of the client's own a seat quote names whose files have not been staged. */
    unstaged(quoteId: string): string[] {
      return status(quoteId).filter((s) => s.state === "missing").map((s) => s.name);
    },

    /** Takes one skill's bundle for a seat quote that names it, checked as at any install. */
    stage(quoteId: string, bundle: unknown) {
      const found = termsOf(quoteId);
      if (!found) throw new DeskError(404, "unknown_quote", "No quote has that id. Ask for a quote first.");
      const { row, terms } = found;
      if (terms.product !== "seat") throw new DeskError(400, "wrong_product", "Only a seat takes skills of your own.");
      if (store.tasks.forQuote(quoteId)) throw new DeskError(409, "quote_paid", "This quote is paid, so nothing more is staged for it. Upload the folder from the seat console's Skills tab once the seat is recorded.");
      if (lapsed(quoteId)) throw new DeskError(410, "quote_expired", "This quote lapsed, so nothing is staged for it. Ask for a new quote.");
      let checked;
      try {
        checked = checkSkill(fromBundle(bundle));
      } catch {
        throw new DeskError(400, "bad_bundle", "Send { bundle: { files: [{ path, content }] } } with each file's content in base64, at most 200 files.");
      }
      if (!checked.ok) throw new SeatSkillError(422, "skill_refused", `The skill was not staged: ${checked.problems.length} ${checked.problems.length === 1 ? "problem" : "problems"}.`, checked.problems);
      const name = checked.manifest!.name;
      // Anyone holding the quote id can send files here, so a refusal says the same whatever the terms hold: it shows
      // neither which names they list nor at which hash.
      const listed = (terms.uploads ?? []).find((u) => u.name === name && u.hash === checked.hash);
      if (!listed) throw new DeskError(409, "not_in_terms", "The quote names no skill of your own with these files: its terms list each by its name and its files' hash. Nothing was staged. Check the folder against the one you named when you asked for the quote, or ask for a new quote that lists it.");
      if (mkdirSync(join(root, quoteId), { recursive: true, mode: 0o700 })) syncDir(root);
      writeAtomic(file(quoteId, name), sealer.seal(Buffer.from(JSON.stringify(bundle)), label(quoteId, name)));
      db.prepare("insert into staged_skills (quote_id, name, hash, client, state, staged_at) values (?, ?, ?, ?, 'staged', ?) on conflict (quote_id, name) do update set staged_at = excluded.staged_at").run(quoteId, name, listed.hash, row.client.toLowerCase(), now());
      return { name, hash: listed.hash, state: "staged" as const };
    },

    /**
     * Loads what was staged for the quote onto the seat, once it is recorded. A skill that did not arrive, or that the
     * seat refuses, is kept as refused with the reason. It runs inside the seat's opening transaction, so its sealed
     * files stay until `sweep`, after that has committed: a rollback finds them again on the next try.
     */
    load(agentId: string, quoteId: string) {
      const found = termsOf(quoteId);
      if (!found?.terms.uploads?.length) return;
      const kept = new Map(rows(quoteId).map((r) => [r.name, r]));
      for (const u of found.terms.uploads) {
        const r = kept.get(u.name);
        if (r && r.state !== "staged") continue;
        if (!r) {
          db.prepare("insert into staged_skills (quote_id, name, hash, client, state, staged_at, agent_id, reason, done_at) values (?, ?, ?, ?, 'refused', ?, ?, ?, ?)").run(quoteId, u.name, u.hash, found.row.client.toLowerCase(), now(), agentId, NEVER_ARRIVED, now());
          continue;
        }
        try {
          const bundle = JSON.parse(sealer.open(readFileSync(file(quoteId, u.name)), label(quoteId, u.name)).toString("utf8")) as unknown;
          const entries = fromBundle(bundle);
          if (checkSkill(entries).hash !== u.hash) throw new SeatSkillError(409, "hash_mismatch", "The files staged are not the ones the terms name. Nothing was installed. Send the files the terms name.");
          skills.install(agentId, entries);
          finish.run("loaded", agentId, null, null, now(), quoteId, u.name);
        } catch (error) {
          const e = error instanceof SeatSkillError ? error : null;
          finish.run("refused", agentId, e?.message ?? "Its staged files could not be opened. Upload the folder from the seat console's Skills tab.", JSON.stringify(e?.problems ?? []), now(), quoteId, u.name);
        }
      }
    },

    /** Every skill the seat has: its own and its catalog picks, each loaded or not and why, and any staged one still to come or refused. */
    forSeat(h: HoldingRow): SkillState[] {
      const listed = skills.list(h.agent_id);
      const own: SkillState[] = listed.uploads.map((u) => ({ name: u.name, source: "upload", hash: u.hash, state: u.loads ? "loaded" : "refused", reason: u.loads ? null : "Its files no longer pass the check, so it does not load.", problems: u.problems }));
      const picks: SkillState[] = listed.catalog.map((c) => ({ name: c.name, source: "catalog", hash: c.hash, state: c.loads ? "loaded" : "refused", reason: c.loads ? null : "Its publisher withdrew it from the catalog, so it no longer loads.", problems: [] }));
      const quotes = store.seats.periods(h.id).map((p) => store.tasks.get(p.task_id)?.quote_id).filter((q): q is string => Boolean(q));
      const named = new Set(own.map((s) => s.name));
      const staged = quotes.flatMap((q) => status(q)).filter((s) => !named.has(s.name) && s.state !== "loaded");
      return [...own, ...staged, ...picks];
    },

    /** Drops what was staged for quotes that lapsed, for seats that never opened, and what a seat has loaded or refused. */
    sweep() {
      const open = db.prepare("select distinct quote_id from staged_skills where state = 'staged'").all() as { quote_id: string }[];
      let dropped = 0;
      for (const { quote_id } of open) {
        if (!lapsed(quote_id)) continue;
        drop(quote_id);
        dropped += Number(db.prepare("delete from staged_skills where quote_id = ? and state = 'staged'").run(quote_id).changes);
      }
      for (const quoteId of existsSync(root) ? readdirSync(root) : []) {
        if (!db.prepare("select 1 from staged_skills where quote_id = ? and state = 'staged'").get(quoteId)) drop(quoteId);
      }
      return dropped;
    },
  };
}

export type StagedSkills = ReturnType<typeof stagedSkills>;

export const skillStateSchema = z.strictObject({
  name: z.string(),
  source: z.enum(["upload", "catalog"]),
  hash: z.string().nullable(),
  state: z.enum(["missing", "staged", "loading", "loaded", "refused"]),
  reason: z.string().nullable().describe("Why it did not load, in words the holder can act on."),
  problems: z.array(z.looseObject({ path: z.string(), message: z.string() })).describe("The checker's findings, for a skill refused by the check."),
});

const stageBody = z.object({ bundle: z.unknown() });

/**
 * - `POST /v1/quotes/:id/skills` `{ bundle }`: stages one of the seat's own skills against the unpaid quote that names
 *   it. Nothing staged is ever served back: it is read only to load it onto the seat its quote opens.
 * - `GET /v1/seats/:agentId/skills/status`: each of a seat's skills, loaded or not and why, to the wallet that holds it.
 */
export function mountStaged(app: Hono, { staged, reader }: { staged: StagedSkills; reader: (c: Context, agentId: string, options: { session: boolean }) => Promise<HoldingRow> }) {
  const failed = (c: Context, error: unknown) => {
    if (error instanceof SeatSkillError) return c.json({ error: error.code, detail: error.message, problems: error.problems }, error.status as 400);
    throw error;
  };
  app.post("/v1/quotes/:id/skills", async (c) => {
    const body = stageBody.safeParse(await c.req.json().catch(() => null));
    if (!body.success || body.data.bundle === undefined) throw new DeskError(400, "bad_request", "Send { bundle } with the skill's files.");
    try {
      staged.sweep();
      return c.json(staged.stage(c.req.param("id"), body.data.bundle), 201);
    } catch (error) {
      return failed(c, error);
    }
  });
  app.get("/v1/seats/:agentId/skills/status", async (c) => {
    const h = await reader(c, c.req.param("agentId"), { session: true });
    return c.json({ skills: staged.forSeat(h) }, 200, { "cache-control": "private, no-store" });
  });
}
