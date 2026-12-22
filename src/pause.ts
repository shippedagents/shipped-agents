import type { DatabaseSync } from "node:sqlite";
import { DeskError } from "./errors.ts";

/**
 * The operator's pause. While it is on, the desk takes no new work: no quote, no job's accept and no paid run or new
 * seat. Everything already accepted runs to its end as before, and the holder of a seat keeps it: its messages, its
 * top-ups and its renewal are taken. The one exception is a Grok QA launch, which spends on the client's own Grok
 * account: none is taken or sent while paused. The pause is kept in the store, so a restart keeps it, and `SA_PAUSED=1` sets it at
 * boot. The operator's reason is for the log, the alert and `ops status`; a client never sees it.
 */
export interface Paused {
  since: number;
  reason: string;
}

/** What a client is told while the desk is paused, the same on every route. */
export const PAUSED_DETAIL = "This desk is not taking new work at the moment. Nothing was recorded or charged. Try again later: /v1/config shows paused false once it takes work again.";
/** How long a client is told to wait before it asks again, in seconds. */
export const PAUSED_RETRY = 900;

export interface Pause {
  /** The pause in force, or null. */
  state(): Paused | null;
  /** Pauses the desk. Already paused, it keeps the time it began and takes the new reason. */
  pause(reason: string): Paused;
  /** Lifts the pause; returns the one it lifted, or null when the desk was not paused. */
  resume(): Paused | null;
  /** Throws the one refusal every new-work route answers with while the desk is paused. */
  refuse(): void;
}

export function openPause(db: DatabaseSync, now: () => number = () => Math.floor(Date.now() / 1000)): Pause {
  db.exec("create table if not exists desk_pause (id integer primary key check (id = 1), reason text not null, since integer not null)");
  const state = (): Paused | null => {
    const row = db.prepare("select reason, since from desk_pause where id = 1").get() as Paused | undefined;
    return row ? { since: row.since, reason: row.reason } : null;
  };
  return {
    state,
    pause(reason) {
      db.prepare("insert into desk_pause (id, reason, since) values (1, ?, ?) on conflict (id) do update set reason = excluded.reason").run(reason, now());
      return state()!;
    },
    resume() {
      const was = state();
      db.prepare("delete from desk_pause where id = 1").run();
      return was;
    },
    refuse() {
      if (state()) throw new DeskError(503, "paused", PAUSED_DETAIL, PAUSED_RETRY);
    },
  };
}
