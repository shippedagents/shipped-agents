import { createHash, randomBytes } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { DeskError } from "./errors.ts";
import { SESSION_HOURS } from "./signing.ts";
import type { HoldingRow } from "./store.ts";

export { SESSION_HOURS };
/** Sessions one holding keeps open at once; opening another ends the oldest. */
export const MAX_SESSIONS = 10;
export const SESSION_HEADER = "x-seat-session";

const digest = (token: string) => createHash("sha256").update(token).digest("hex");

/**
 * Read sessions on seats. The desk keeps only a hash of each token, with the seat, the holding and the wallet it was
 * opened for. A session reads the seat's lists while that wallet holds the seat in that holding, until it expires or
 * is ended; it never acts and never reads a note's text or a secret.
 */
export function seatSessions(db: DatabaseSync, now: () => number) {
  db.exec(`
    create table if not exists seat_sessions (
      hash text primary key, agent_id text not null, holding_id text not null, wallet text not null,
      created_at integer not null, expires_at integer not null, ended_at integer
    );
    create index if not exists seat_sessions_holding on seat_sessions(holding_id, created_at);
  `);
  type Row = { hash: string; agent_id: string; holding_id: string; wallet: string; expires_at: number; ended_at: number | null };
  const live = db.prepare("select hash from seat_sessions where holding_id = ? and ended_at is null and expires_at > ? order by created_at desc, rowid desc");
  const end = db.prepare("update seat_sessions set ended_at = ? where hash = ? and ended_at is null");

  return {
    /** `signedAt` is the time the wallet signed: the session lasts SESSION_HOURS from then, never from when it opens. */
    open(h: HoldingRow, signedAt: number): { token: string; expiresAt: number } {
      const at = now();
      db.prepare("delete from seat_sessions where expires_at < ? or ended_at < ?").run(at - 86_400, at - 86_400);
      const token = `ss_${randomBytes(32).toString("base64url")}`;
      const expiresAt = Math.min(signedAt, at) + SESSION_HOURS * 3600;
      db.prepare("insert into seat_sessions (hash, agent_id, holding_id, wallet, created_at, expires_at, ended_at) values (?, ?, ?, ?, ?, ?, null)").run(digest(token), h.agent_id, h.id, h.client.toLowerCase(), at, expiresAt);
      const open = live.all(h.id, at) as { hash: string }[];
      for (const old of open.slice(MAX_SESSIONS)) end.run(at, old.hash);
      return { token, expiresAt };
    },

    /** The wallet a session reads for, or a refusal that says why it does not. */
    check(token: string, h: HoldingRow): string {
      const row = db.prepare("select * from seat_sessions where hash = ?").get(digest(token)) as Row | undefined;
      if (!row || row.agent_id !== h.agent_id) throw new DeskError(401, "session_unknown", "This desk opened no read session with that token for this seat. Sign the read, or open a new session.");
      if (row.ended_at !== null) throw new DeskError(401, "session_ended", "This read session was ended. Open a new one with one signature.");
      if (row.expires_at <= now()) throw new DeskError(401, "session_expired", `Read sessions last ${SESSION_HOURS} hours, and this one has ended. Open a new one with one signature.`);
      if (row.holding_id !== h.id || row.wallet !== h.client.toLowerCase()) throw new DeskError(401, "session_ended", "The seat changed hands since this read session opened, so it reads nothing.");
      return row.wallet;
    },

    end: (token: string, agentId: string) => {
      const row = db.prepare("select agent_id from seat_sessions where hash = ?").get(digest(token)) as { agent_id: string } | undefined;
      return row?.agent_id === agentId && Number(end.run(now(), digest(token)).changes) === 1;
    },

    endAll: (h: HoldingRow) => Number(db.prepare("update seat_sessions set ended_at = ? where holding_id = ? and ended_at is null").run(now(), h.id).changes),
  };
}

export type SeatSessions = ReturnType<typeof seatSessions>;
