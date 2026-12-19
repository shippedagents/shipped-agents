import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { twoStep, type Terms } from "./quote.ts";
import { MAX_REVISIONS, NOTE_MAX } from "./signing.ts";

export { MAX_REVISIONS, NOTE_MAX, partNamed } from "./signing.ts";

/**
 * Revision requests on a job delivered in two steps. Shipped's registry lets a reviewer reject only after the deadline,
 * and lets the agent post evidence as often as it likes while the job is open. So before the deadline the client or the
 * reviewer can send the agent a note on step one; the agent works again within the same deadline and model budget, and
 * its new delivery replaces the one in force once its step one's hash is on the job. Until then the delivery before it
 * stands, and the reviewer can accept it at any time. A revision that finds no time, no budget or a job already ruled
 * on ends without a new delivery, and leaves the agent where it was.
 */

/** The least time a note leaves the agent to work before its run's cutoff: the desk takes none later. */
export const REVISION_LEAST = 600;

/** A revision note as it is sent: the note, the wallet that signed it, the signed time and the signature. */
export const revisionBody = z.strictObject({
  note: z.string().max(4 * NOTE_MAX).describe(`What the agent should change, in 1 to ${NOTE_MAX.toLocaleString("en")} characters. The agent reads it as written; so does the other party, and anyone when the job is public.`),
  wallet: z.string().regex(/^0x[0-9a-fA-F]{40}$/, "Give the wallet as 0x and 40 hex characters.").describe("The client's wallet or the job's reviewer wallet."),
  at: z.number().int().describe("The signed time, in unix seconds, within ten minutes of the desk's clock."),
  signature: z.string().regex(/^0x[0-9a-fA-F]+$/, "Give the signature as 0x hex.").describe('personal_sign by wallet over the lines "Shipped Agents", "Ask for revision <n> of task <taskId>" with n the job\'s next revision, "Desk <publicUrl>", "At <at>", a blank line, then the note exactly as sent.'),
});

export type RevisionState = "asked" | "working" | "posting" | "delivered" | "lapsed";
/** A revision still under way: asked, being worked on, or delivered and waiting for its evidence to land. */
export const OPEN_STATES: readonly RevisionState[] = ["asked", "working", "posting"];

export interface RevisionRow {
  task_id: string;
  /** Its place on the task, from 1. Delivery n + 1 is the one revision n brings. */
  n: number;
  /** The wallet that signed the note, and whose it is on the job. */
  wallet: string;
  role: "client" | "reviewer";
  note: string;
  signed_at: number;
  signature: string;
  asked_at: number;
  state: RevisionState;
  /** Tries of the worker's step on it that failed: after a few it lapses, and the delivery in force stands. */
  attempts: number;
  started_at: number | null;
  /** When the agent delivered again, as the new report says. */
  delivered_at: number | null;
  /** The new delivery, built while its evidence is posted: the deliverable, the report and its step one. */
  deliverable: string | null;
  report: string | null;
  step_one: string | null;
  /** The step one this revision's replaced once its evidence landed, kept so every evidence address still serves its bytes. */
  replaced: string | null;
  /** The signed evidence transaction, saved before broadcast and retained until its outcome is known. */
  evidence_tx: string | null;
  /** Why the revision ended without a new delivery. */
  why: string | null;
  ended_at: number | null;
}

const SCHEMA = `
create table if not exists revisions (
  task_id text not null, n integer not null, wallet text not null, role text not null, note text not null,
  signed_at integer not null, signature text not null, asked_at integer not null, state text not null,
  attempts integer not null default 0, started_at integer, delivered_at integer, deliverable text, report text,
  step_one text, replaced text, evidence_tx text, why text, ended_at integer,
  primary key (task_id, n)
);
create index if not exists revisions_state on revisions(state);
`;

type Patch = Partial<Pick<RevisionRow, "state" | "attempts" | "started_at" | "delivered_at" | "deliverable" | "report" | "step_one" | "replaced" | "evidence_tx" | "why" | "ended_at">>;

/** Whether a job's terms let it be revised: a job delivered in two steps, worked without a workroom. */
export const revisable = (terms: Pick<Terms, "format" | "product" | "workroom">) => twoStep(terms) && terms.workroom !== true;

/**
 * Whether a job's first evidence was posted at the first delivery's own address, as every job delivered since the desk
 * took notes was. One posted before names /delivery, which serves the step one in force, so a revision would leave that
 * link on chain serving other bytes than its hash covers: such a job takes no notes.
 */
export const ownAddress = (taskId: string, uri: string | null) => uri !== null && uri.endsWith(`/v1/tasks/${taskId}/deliveries/1`);

/** Why a job delivered before the desk took notes takes none. */
export const DELIVERED_BEFORE = "This job was delivered before the desk took revision notes, and its step one's evidence on chain names an address that has to keep serving that step one. Rule on step one as it stands.";

/** The last moment the desk takes a note on a job: the agent's run then still has REVISION_LEAST before its cutoff. */
export const revisableUntil = (deadline: number, margin: number) => deadline - margin - REVISION_LEAST;

export function openRevisions(db: DatabaseSync) {
  db.exec(SCHEMA);
  const now = () => Math.floor(Date.now() / 1000);
  const open = OPEN_STATES.map(() => "?").join(",");
  return {
    list: (taskId: string) => db.prepare("select * from revisions where task_id = ? order by n").all(taskId) as unknown as RevisionRow[],
    get: (taskId: string, n: number) => (db.prepare("select * from revisions where task_id = ? and n = ?").get(taskId, n) as RevisionRow | undefined) ?? null,
    /** The task's revision under way, if any: there is at most one. */
    current: (taskId: string) => (db.prepare(`select * from revisions where task_id = ? and state in (${open}) order by n desc limit 1`).get(taskId, ...OPEN_STATES) as RevisionRow | undefined) ?? null,
    /** Every revision under way on the desk, oldest note first. */
    underWay: () => db.prepare(`select * from revisions where state in (${open}) order by asked_at, task_id`).all(...OPEN_STATES) as unknown as RevisionRow[],
    /**
     * Records a note as revision `n`, only if it is the task's next and none is under way: two notes sent at once get
     * one place, and the other is refused. False when it did not take.
     */
    ask(row: Pick<RevisionRow, "task_id" | "n" | "wallet" | "role" | "note" | "signed_at" | "signature">, at = now()): boolean {
      db.exec("begin immediate");
      try {
        const taken = (db.prepare(`select count(*) as n, sum(state in (${open})) as live from revisions where task_id = ?`).get(...OPEN_STATES, row.task_id) as { n: number; live: number | null });
        if (Number(taken.n) !== row.n - 1 || Number(taken.live ?? 0) > 0 || row.n > MAX_REVISIONS) {
          db.exec("rollback");
          return false;
        }
        db.prepare("insert into revisions (task_id, n, wallet, role, note, signed_at, signature, asked_at, state) values (?, ?, ?, ?, ?, ?, ?, ?, 'asked')").run(row.task_id, row.n, row.wallet, row.role, row.note, row.signed_at, row.signature, at);
        db.exec("commit");
        return true;
      } catch (error) {
        db.exec("rollback");
        throw error;
      }
    },
    set(taskId: string, n: number, patch: Patch) {
      const keys = Object.keys(patch) as (keyof Patch)[];
      if (!keys.length) return;
      db.prepare(`update revisions set ${keys.map((k) => `${k} = ?`).join(", ")} where task_id = ? and n = ?`).run(...keys.map((k) => patch[k] ?? null), taskId, n);
    },
    /**
     * Step one of delivery `d` on the task, exactly as its evidence was posted: the first delivery's until a revision
     * replaced it, then each revision's own. `inForce` is the task's step one now. Null for a delivery that never was
     * posted, or one whose revision ended before its evidence went out.
     */
    stepOne(taskId: string, d: number, inForce: string | null): string | null {
      const rows = db.prepare("select * from revisions where task_id = ? order by n").all(taskId) as unknown as RevisionRow[];
      // The first revision delivered replaced the first delivery; until one is, the first is the one in force.
      if (d === 1) return rows.find((r) => r.state === "delivered")?.replaced ?? inForce;
      const row = rows.find((r) => r.n === d - 1);
      return row && (row.state === "posting" || row.state === "delivered") ? row.step_one : null;
    },
  };
}

export type Revisions = ReturnType<typeof openRevisions>;

/** What the parties read of one revision. */
export function revisionView(r: RevisionRow) {
  return {
    n: r.n,
    by: r.role,
    wallet: r.wallet,
    note: r.note,
    askedAt: r.asked_at,
    state: r.state === "posting" ? ("working" as const) : r.state,
    deliveredAt: r.state === "delivered" ? r.delivered_at : null,
    evidenceTx: r.state === "delivered" ? r.evidence_tx : null,
    why: r.why,
  };
}

export type RevisionView = ReturnType<typeof revisionView>;
