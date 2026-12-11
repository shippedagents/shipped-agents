import { createHash, randomBytes } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { DeskError } from "./errors.ts";
import { SESSION_HOURS } from "./signing.ts";
import type { HoldingRow } from "./store.ts";

export { SESSION_HOURS };
/** Sessions one holding keeps open at once; opening another ends the oldest. */
export const MAX_SESSIONS = 10;
/** The key every message a session sends starts with, then the session's hash: never "msg:", which a signed message's is. */
export const SESSION_KEY = "session:";
/** The hash of the session a seat message was sent on, or null for one signed, scheduled or woken by mail. */
export const sessionOf = (task: { quote_id: string }) => (task.quote_id.startsWith(SESSION_KEY) ? task.quote_id.slice(SESSION_KEY.length).split(":")[0]! : null);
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

export const CLIENT_SESSION_HEADER = "x-client-session";

/**
 * Sessions over every seat one wallet holds, opened with one signature for 1 to SESSION_HOURS hours. The desk keeps
 * only a hash of each token, with the wallet it was opened for. A session reads the lists of each seat that wallet
 * holds when it is used, and sends messages to them; it holds no seat itself, so a seat that changes hands drops out
 * of it at once. It never pays, renews, schedules, adds contacts or skills, reads a note's text or a secret, or
 * deletes anything: each of those keeps its own signature. Opening an eleventh for a wallet ends the oldest.
 */
export function clientSessions(db: DatabaseSync, now: () => number) {
  db.exec(`
    create table if not exists client_sessions (
      hash text primary key, wallet text not null, hours integer not null, created_at integer not null,
      expires_at integer not null, ended_at integer, spend text not null default '0', swept integer not null default 0
    );
    create index if not exists client_sessions_wallet on client_sessions(wallet, created_at);
  `);
  type Row = { hash: string; wallet: string; expires_at: number; ended_at: number | null; spend: string };
  const live = db.prepare("select hash from client_sessions where wallet = ? and ended_at is null and expires_at > ? order by created_at desc, rowid desc");
  const end = db.prepare("update client_sessions set ended_at = ? where hash = ? and ended_at is null");

  return {
    /**
     * `signedAt` is the time the wallet signed: the session lasts `hours` from then, never from when it opens. `spend`
     * is what the messages it sends may pay in all, in USDG units.
     */
    open(wallet: string, hours: number, spend: bigint, signedAt: number): { token: string; expiresAt: number } {
      const at = now();
      db.prepare("delete from client_sessions where swept = 1 and (expires_at < ? or ended_at < ?)").run(at - 86_400, at - 86_400);
      const token = `cs_${randomBytes(32).toString("base64url")}`;
      const expiresAt = Math.min(signedAt, at) + hours * 3600;
      db.prepare("insert into client_sessions (hash, wallet, hours, created_at, expires_at, ended_at, spend) values (?, ?, ?, ?, ?, null, ?)").run(digest(token), wallet.toLowerCase(), hours, at, expiresAt, spend.toString());
      for (const old of (live.all(wallet.toLowerCase(), at) as { hash: string }[]).slice(MAX_SESSIONS)) end.run(at, old.hash);
      return { token, expiresAt };
    },

    /** The session a token is: its wallet in lowercase, its hash, when it ends and what its messages may pay; or why not. */
    check(token: string): { wallet: string; hash: string; expiresAt: number; spend: bigint } {
      const row = db.prepare("select * from client_sessions where hash = ?").get(digest(token)) as Row | undefined;
      if (!row) throw new DeskError(401, "session_unknown", "This desk opened no session with that token. Open a new one with one signature.");
      if (row.ended_at !== null) throw new DeskError(401, "session_ended", "This session was ended. Open a new one with one signature.");
      if (row.expires_at <= now()) throw new DeskError(401, "session_expired", "This session has run its hours. Open a new one with one signature.");
      return { wallet: row.wallet, hash: row.hash, expiresAt: row.expires_at, spend: BigInt(row.spend) };
    },

    /** A session by its hash, live or not, for the messages it sent. */
    byHash: (hash: string) => db.prepare("select * from client_sessions where hash = ?").get(hash) as Row | undefined,

    /** Whether a session is open now: not ended and not past its hours. */
    live(hash: string): boolean {
      const row = db.prepare("select ended_at, expires_at from client_sessions where hash = ?").get(hash) as Pick<Row, "ended_at" | "expires_at"> | undefined;
      return Boolean(row && row.ended_at === null && row.expires_at > now());
    },

    end: (token: string) => Number(end.run(now(), digest(token)).changes) === 1,

    /** Ends every open session of a wallet, and returns their hashes, so what they sent and has not started can be stopped. */
    endAll(wallet: string): string[] {
      const open = db.prepare("select hash from client_sessions where wallet = ? and ended_at is null").all(wallet.toLowerCase()) as { hash: string }[];
      for (const { hash } of open) end.run(now(), hash);
      return open.map((r) => r.hash);
    },

    /** Sessions that ended or ran their hours and whose queued messages have not been stopped yet; marked as they are taken. */
    over(): string[] {
      const at = now();
      const rows = db.prepare("select hash from client_sessions where swept = 0 and (ended_at is not null or expires_at <= ?)").all(at) as { hash: string }[];
      for (const r of rows) db.prepare("update client_sessions set swept = 1 where hash = ?").run(r.hash);
      return rows.map((r) => r.hash);
    },
  };
}

/** The hash of a session's token, as messages sent on it carry it in their key. */
export const sessionHash = digest;

export type ClientSessions = ReturnType<typeof clientSessions>;
