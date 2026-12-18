import { createHmac, randomBytes, randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { htmlOf, mailable, ProviderError, type Mail, type MailProvider, type OutgoingMail } from "./email.ts";
import { DeskError } from "./errors.ts";
import type { Note } from "./log.ts";
import { escape, layout, RECORD_HEADERS } from "./pages.ts";
import type { Sealer } from "./seal.ts";
import type { TaskRow } from "./store.ts";

/**
 * Email updates for a client who asks for them on a job or a run (`notifyEmail` on the quote request, where the desk's
 * config shows `notices: true`). Opt-in twice over: the address comes with the hire, and nothing but a link to confirm
 * it is sent until that link is used. Then one email when the hire is done: its report is ready, or it stopped before
 * delivering and the client's payment is coming back. Nothing else is ever sent, and nothing private is in any of them.
 *
 * The link to confirm goes only once a job is funded or a run's payment settled, so nobody is written to for a quote
 * alone. The address is sealed by the quote's id, never in the terms, the report, the evidence or any answer, and
 * deleted once the one email is sent, or soon after the hire ends. Asking for updates answers the same whatever the
 * address: whether it was ever seen, stopped, or limited is never told. Mail goes through seat mail's provider and
 * domain (src/email.ts), from a no-reply address, under a daily allowance of its own and the domain's list of people
 * never to mail. Off (SA_CLIENT_NOTICES unset), none of this exists: no table, no page, no field in /v1/config.
 */

/** How long a request is kept after its hire ends, so a late confirmation still gets its one email. */
export const NOTICE_WINDOW = 3 * 86_400;
/** How long a confirmed request whose email is due waits past its hire's end for room to send it, at most. */
export const NOTICE_LIMIT = 14 * 86_400;
/** The part of a day's allowance links to confirm may not use: kept for the emails that say a hire is done. */
export const UPDATE_SHARE = 0.25;
/** Between two sends in one pass, so a pass never bursts at the provider. */
const PACE_MS = 500;
/** How long to hold off after a provider's 429 that names no wait. */
const LATER = 60;
/** Links to confirm one address, in a day, whoever asks: past this, the address is not written to, and nobody is told. */
export const CONFIRMS_PER_ADDRESS = 3;
/** Hires with updates one wallet pays for in a day, counted as each is paid, whatever its address. */
export const PAID_PER_WALLET = 10;
/** Updates one address gets in a day. More wait for the next day. */
export const NOTICES_PER_ADDRESS = 20;
const DAY = 86_400;
/** A quote's request waits this long past the quote's end for the hire it was asked with. */
const QUOTE_GRACE = 3_600;
/** Sends a request may fail before it is given up. */
const TRIES = 5;
/** What a stop is kept under in the domain's list of people never to mail: seat mail keeps its own. */
const SCOPE = "notices";
const FROM_NAME = "Shipped Agents";

/** Said with every quote that asks for updates, whatever the address: it tells nothing about it. */
export const NOTICE_ASKED = "A link to confirm the email address you gave goes there once the hire's money is in: a job funded, or a run's payment settled. After it is confirmed, the address gets one email when the hire is done, and nothing else.";
/** Why a quote that asks for updates is refused by a desk that sends none: a field it does not take. */
export const NOTICES_OFF = "notifyEmail: This desk sends no email updates. Ask again without notifyEmail.";

type State = "quoted" | "confirming" | "confirmed" | "done" | "dropped";
type Kind = "confirm" | "ready" | "stopped";
/** What the log counts: an email of each kind, and a hire with updates paid for. */
type Logged = Kind | "paid";

interface Row {
  id: string;
  quote_id: string;
  wallet: string;
  peer_hash: string;
  sealed: Uint8Array | null;
  state: State;
  task_id: string | null;
  paid_at: number | null;
  quote_ends: number;
  asked_at: number | null;
  confirmed_at: number | null;
  sent: Kind | null;
  tries: number;
  ends_at: number | null;
  created_at: number;
}

const DB = `
create table if not exists notice_keys (id integer primary key check (id = 1), sealed blob not null);
create table if not exists notice_requests (
  id text primary key, quote_id text not null unique, wallet text not null, peer_hash text not null, sealed blob,
  state text not null, task_id text, paid_at integer, quote_ends integer not null, asked_at integer, confirmed_at integer, sent text,
  tries integer not null default 0, ends_at integer, created_at integer not null
);
create index if not exists notice_requests_state on notice_requests(state);
create table if not exists notice_log (kind text not null, wallet text not null, peer_hash text not null, at integer not null);
create index if not exists notice_log_at on notice_log(at);
`;

/** The payments of a hire, as the till keeps them (src/settlement.ts). */
export type Payments = (taskId: string) => { state: string; want: string | null; refunded: string }[];

export interface NoticeOptions {
  db: DatabaseSync;
  sealer: Sealer;
  provider: MailProvider | null;
  /** Seat mail, whose domain and list of people never to mail these share. */
  mail: Mail["senders"];
  /** Emails the desk sends in a day, links to confirm included (SA_CLIENT_NOTICES_PER_DAY): an allowance of their own. */
  perDay: number;
  publicUrl: string;
  tasks: { get(id: string): TaskRow | undefined; forQuote(quoteId: string): TaskRow | undefined; events(id: string): { to_state: string }[] };
  payments: Payments;
  log?: Note;
  now?: () => number;
  /** Waits between two sends in one pass; tests pass one that does not wait. */
  pace?: (ms: number) => Promise<void>;
}

/** What one email says: its subject and its text. Every line is short, and nothing in it is private to the hire. */
export function noticeText(kind: Kind, task: Pick<TaskRow, "id" | "product">, links: { publicUrl: string; confirm?: string; stop: string }): { subject: string; text: string } {
  const page = `${links.publicUrl}/tasks/${task.id}`;
  const footer = `You asked for this email when you hired. It is the only one for this hire.\n\nTo stop all email updates to this address: ${links.stop}`;
  if (kind === "confirm")
    return {
      subject: "Confirm email updates for your hire",
      text: `Someone asked Shipped Agents to email this address when their hire is done. If that was you, confirm here:\n${links.confirm}\n\nIf it was not you, ignore this email. Nothing more comes for this hire unless the link is used.\n\nTo never get these emails: ${links.stop}`,
    };
  if (kind === "ready")
    return task.product === "run"
      ? { subject: "Your report is ready", text: `The run you commissioned is done, and its report is ready to read:\n${page}/report\n\n${footer}` }
      : { subject: "Your job is delivered", text: `The agent delivered your job. See what it delivered:\n${page}\n\n${footer}` };
  const money = task.product === "run" ? "Your payment goes back to the wallet that paid." : "Shipped's job registry credits your payment back to your wallet there, and your task page shows how to withdraw it.";
  return { subject: "Your hire stopped, and your payment is coming back", text: `The agent stopped before it delivered. ${money}\n\nDetails are on your task page:\n${page}\n\n${footer}` };
}

/**
 * Forgets every request a store holds, with what was counted for its limits. Stops are seat mail's and stay. For a desk
 * restored from a backup, which cannot tell which requests were stopped or done since, and for one that turned updates
 * off. Returns how many requests there were.
 */
export function forgetNotices(db: DatabaseSync): number {
  if (!db.prepare("select 1 from sqlite_master where type = 'table' and name = 'notice_requests'").get()) return 0;
  const n = Number((db.prepare("select count(*) as n from notice_requests").get() as { n: number }).n);
  db.exec("delete from notice_requests; delete from notice_log;");
  return n;
}

export function createNotices({ db, sealer, provider, mail, perDay, publicUrl, tasks, payments, log = () => {}, now = () => Math.floor(Date.now() / 1000), pace = (ms) => new Promise((resolve) => setTimeout(resolve, ms)) }: NoticeOptions) {
  db.exec(DB);
  const enabled = provider !== null && mail.domain !== "";
  const one = <T>(sql: string, ...args: (string | number | null)[]) => db.prepare(sql).get(...args) as T | undefined;
  const all = <T>(sql: string, ...args: (string | number | null)[]) => db.prepare(sql).all(...args) as T[];
  const run = (sql: string, ...args: (string | number | null | Uint8Array)[]) => db.prepare(sql).run(...args);
  const count = (sql: string, ...args: (string | number)[]) => Number(one<{ n: number }>(sql, ...args)!.n);
  const key = (() => {
    const row = one<{ sealed: Uint8Array }>("select sealed from notice_keys where id = 1");
    if (row) return sealer.open(row.sealed, "notices:key");
    const fresh = randomBytes(32);
    run("insert into notice_keys (id, sealed) values (1, ?)", sealer.seal(fresh, "notices:key"));
    return fresh;
  })();
  const label = (id: string) => `notice:${id}`;
  const addressOf = (row: Row) => (row.sealed ? sealer.open(row.sealed, label(row.id)).toString("utf8") : null);
  const forget = (id: string, state: State) => run("update notice_requests set sealed = null, state = ? where id = ?", state, id);
  const logged = (kind: Logged, wallet: string, hash: string) => run("insert into notice_log (kind, wallet, peer_hash, at) values (?, ?, ?, ?)", kind, wallet, hash, now());
  const today = (kinds: Logged[], column?: "wallet" | "peer_hash", value?: string) =>
    count(`select count(*) as n from notice_log where kind in (${kinds.map(() => "?").join(",")}) and at >= ?${column ? ` and ${column} = ?` : ""}`, ...kinds, now() - DAY, ...(value !== undefined ? [value] : []));
  const EMAILS: Logged[] = ["confirm", "ready", "stopped"];

  /** A link that does one thing, sealed so it can be neither read nor made by anyone else. */
  const token = (body: { do: "confirm" | "stop"; peer: string; id?: string }) => Buffer.from(sealer.seal(Buffer.from(JSON.stringify(body)), "notices:link")).toString("base64url");
  const opened = (value: string): { do: "confirm" | "stop"; peer: string; id?: string } | null => {
    try {
      if (!/^[A-Za-z0-9_-]{16,2048}$/.test(value)) return null;
      return JSON.parse(sealer.open(Buffer.from(value, "base64url"), "notices:link").toString("utf8")) as { do: "confirm" | "stop"; peer: string; id?: string };
    } catch {
      return null;
    }
  };
  const stopLink = (hash: string) => `${publicUrl}/notices/stop/${token({ do: "stop", peer: hash })}`;

  /** Until when the provider asked to wait (its 429): nothing is sent before then. */
  let quietUntil = 0;
  /** Whether this pass has called the provider already: the next send waits its turn. */
  let paced = false;

  /**
   * One email. A provider's 429 holds every send for as long as it asks and counts against no try. Its refusal (any other
   * 4xx) is final and is never tried again. A failure that may have sent the email is tried again only at a provider
   * that drops a repeat by its idempotency key; at one that does not, the email counts as sent, since a second copy is
   * worse than none.
   */
  async function send(row: Row, kind: Kind, task: TaskRow): Promise<"sent" | "failed" | "later"> {
    const to = addressOf(row)!;
    const stop = stopLink(row.peer_hash);
    const confirm = kind === "confirm" ? `${publicUrl}/notices/confirm/${token({ do: "confirm", peer: row.peer_hash, id: row.id })}` : undefined;
    const { subject, text } = noticeText(kind, task, { publicUrl, stop, ...(confirm ? { confirm } : {}) });
    const outgoing: OutgoingMail = {
      from: `no-reply@${mail.domain}`,
      fromName: FROM_NAME,
      to: [to],
      cc: [],
      subject,
      text,
      html: htmlOf(text),
      messageId: `<${randomUUID()}@${mail.domain}>`,
      inReplyTo: null,
      references: [],
      listUnsubscribe: `<${stop}>`,
      oneClick: true,
      idempotencyKey: createHmac("sha256", key).update(`send\n${row.id}\n${kind}`).digest("hex").slice(0, 48),
    };
    if (paced) await pace(PACE_MS);
    paced = true;
    try {
      await provider!.send(outgoing);
    } catch (error) {
      if (error instanceof ProviderError && error.status === 429) {
        quietUntil = now() + (error.retryAfter ?? LATER);
        log(`notices: the mail provider asked to wait; nothing more goes out for ${quietUntil - now()} s`, "warn");
        return "later";
      }
      const refused = error instanceof ProviderError && error.certain;
      const tries = row.tries + 1;
      const last = refused || tries >= TRIES;
      if (!refused && !provider!.dedupes) {
        log(`notices: an email for task ${task.id} may have gone out (${(error as Error).message.slice(0, 160)}); it is not sent again`, "warn");
        logged(kind, row.wallet, row.peer_hash);
        return "sent";
      }
      run("update notice_requests set tries = ? where id = ?", tries, row.id);
      log(`notices: an email for task ${task.id} was not sent (${(error as Error).message.slice(0, 160)})${last ? "; given up" : ""}`, "warn");
      if (last) forget(row.id, "dropped");
      return "failed";
    }
    logged(kind, row.wallet, row.peer_hash);
    return "sent";
  }

  /**
   * Whether the desk may send one more email today, within the allowance updates have of their own. Links to confirm
   * leave a share of it to the emails that say a hire is done, so no number of new hires can hold one of those back.
   */
  const room = (kind: Kind) => today(EMAILS) < perDay && (kind !== "confirm" || today(["confirm"]) < perDay - Math.max(1, Math.floor(perDay * UPDATE_SHARE)));

  /**
   * Whether the hire's money is in: a job funded, or a run's payment settled. Until then nothing is written to the
   * address, so a quote alone mails no one.
   */
  const paid = (task: TaskRow) => (task.product === "job" ? task.funded_at !== null : payments(task.id).some((p) => p.state !== "pending" && p.state !== "void"));

  /**
   * What a hire's one email says, once it is known: `ready` once it delivered, `stopped` once it ended before that with
   * money on its way back to the client, `none` once it ended with nothing to say. Null while it is not known yet.
   */
  function outcomeOf(task: TaskRow): "ready" | "stopped" | "none" | null {
    if (task.state === "delivered" || tasks.events(task.id).some((e) => e.to_state === "delivered")) return "ready";
    if (task.product === "job") {
      if (task.state !== "failed" && task.state !== "refunded") return task.state === "paid" || task.state === "ended" ? "none" : null;
      // The registry credits a job's money back on a concede, or before the work; a job nobody funded had none to give.
      if (task.outcome === null && task.state === "failed") return null;
      return task.funded_at !== null && task.outcome !== "unfunded" ? "stopped" : "none";
    }
    if (task.state !== "failed") return task.state === "paid" || task.state === "refunded" || task.state === "ended" ? "none" : null;
    const kept = payments(task.id);
    // A payment still settling may yet land, and then goes back: wait until the till knows.
    if (kept.some((p) => p.state === "pending" && p.want !== "refund")) return null;
    return kept.some((p) => p.want === "refund" || p.state === "refunded" || BigInt(p.refunded || "0") > 0n) ? "stopped" : "none";
  }

  const final = (task: TaskRow, outcome: ReturnType<typeof outcomeOf>) => outcome === "stopped" || outcome === "none" || (outcome === "ready" && ["paid", "refunded", "ended", "failed"].includes(task.state));

  async function pass(row: Row) {
    const task = row.task_id ? (tasks.get(row.task_id) ?? null) : (tasks.forQuote(row.quote_id) ?? null);
    if (!task) return;
    if (!row.task_id) run("update notice_requests set task_id = ? where id = ?", task.id, row.id);
    const outcome = outcomeOf(task);
    if (row.ends_at === null && final(task, outcome)) run("update notice_requests set ends_at = ? where id = ?", now() + NOTICE_WINDOW, row.id);
    // Counted as the hire is paid, whatever becomes of its address, stopped or not: the wallet's limit says nothing of it.
    let over = false;
    if (row.paid_at === null && paid(task)) {
      over = today(["paid"], "wallet", row.wallet) >= PAID_PER_WALLET;
      logged("paid", row.wallet, row.peer_hash);
      run("update notice_requests set paid_at = ? where id = ?", now(), row.id);
      row.paid_at = now();
    }
    if (row.state === "done" || row.state === "dropped") return;
    if (mail.blocked(row.peer_hash, SCOPE) || over) return forget(row.id, "dropped");
    if (row.state === "quoted") {
      if (outcome === "none") return forget(row.id, "done");
      if (row.paid_at === null) return;
      // Past this the address is not written to, and nobody is told: asking says the same whatever happens here.
      if (today(["confirm"], "peer_hash", row.peer_hash) >= CONFIRMS_PER_ADDRESS) return forget(row.id, "dropped");
      if (!room("confirm") || now() < quietUntil) return;
      if ((await send(row, "confirm", task)) === "sent") run("update notice_requests set state = 'confirming', asked_at = ?, tries = 0 where id = ?", now(), row.id);
      return;
    }
    if (row.state !== "confirmed" || outcome === null) return;
    if (outcome === "none") return forget(row.id, "done");
    if (today(["ready", "stopped"], "peer_hash", row.peer_hash) >= NOTICES_PER_ADDRESS || !room(outcome) || now() < quietUntil) return;
    if ((await send(row, outcome, task)) === "sent") {
      run("update notice_requests set sent = ?, sealed = null, state = 'done' where id = ?", outcome, row.id);
      log(`notices: the ${outcome} email for task ${task.id} went out`);
    }
  }

  return {
    enabled,

    /**
     * Before a quote that asks for updates: the address as the desk would mail it, or a refusal. Each refusal is about
     * the request or the wallet, never about the address: one is answered the same whether or not it was ever seen.
     */
    check(address: string, wallet: string): string {
      const bare = mailable(address);
      if (!bare) throw new DeskError(400, "bad_request", "notifyEmail: Give one email address, such as you@example.com.");
      if (bare.endsWith(`@${mail.domain}`)) throw new DeskError(400, "bad_request", "notifyEmail: Give an address outside this desk's own mail domain.");
      if (today(["paid"], "wallet", wallet.toLowerCase()) >= PAID_PER_WALLET) throw new DeskError(429, "notice_limit", `This wallet has paid for ${PAID_PER_WALLET} hires with email updates today, the most a day. Ask again without notifyEmail, or tomorrow.`, 3_600);
      return bare;
    },

    /** Keeps a checked address, sealed by the quote's id, for the hire the quote becomes, or until the quote is long over. */
    ask(quoteId: string, wallet: string, address: string, quoteEnds: number) {
      const id = randomUUID();
      run(
        "insert into notice_requests (id, quote_id, wallet, peer_hash, sealed, state, quote_ends, created_at) values (?, ?, ?, ?, ?, 'quoted', ?, ?)",
        id,
        quoteId,
        wallet.toLowerCase(),
        mail.hash(address),
        sealer.seal(Buffer.from(address), label(id)),
        quoteEnds,
        now(),
      );
    },

    /** One pass: links to confirm for hires just paid, the one email for hires just done, and the deletes that are due. */
    async tick() {
      // What is due is deleted whether or not mail can go out: an ended hire's window, and a quote nobody paid. A
      // confirmed request whose email is still to go waits for room, up to NOTICE_LIMIT past its hire's end.
      run("delete from notice_requests where ends_at is not null and ends_at < ? and (state != 'confirmed' or ends_at < ?)", now(), now() - (NOTICE_LIMIT - NOTICE_WINDOW));
      for (const row of all<Pick<Row, "id" | "quote_id">>("select id, quote_id from notice_requests where task_id is null and quote_ends < ?", now() - QUOTE_GRACE)) {
        if (!tasks.forQuote(row.quote_id)) run("delete from notice_requests where id = ?", row.id);
      }
      run("delete from notice_log where at < ?", now() - 2 * DAY);
      if (provider === null) return;
      // A request that is done is still looked at until its hire ends, which starts the window it is deleted after.
      const rows = all<Row>("select * from notice_requests where state in ('quoted', 'confirming', 'confirmed') or ends_at is null order by created_at");
      paced = false;
      for (const row of rows) {
        try {
          await pass(row);
        } catch (error) {
          log(`notices: a request could not be handled (${(error as Error).message.slice(0, 160)})`, "warn");
        }
      }
    },

    /** The confirming link: true once the request it names is confirmed, false for any link that does not hold now. */
    confirm(value: string): boolean {
      const link = opened(value);
      if (!link || link.do !== "confirm" || !link.id) return false;
      const row = one<Row>("select * from notice_requests where id = ?", link.id);
      if (!row) return false;
      if (row.state === "confirming") run("update notice_requests set state = 'confirmed', confirmed_at = ? where id = ?", now(), row.id);
      return row.state === "confirming" || row.state === "confirmed";
    },

    /** The stopping link, in an email's body or its List-Unsubscribe header: the address gets no more updates, for any hire. */
    stop(value: string): boolean {
      const link = opened(value);
      if (!link) return false;
      mail.block(link.peer, SCOPE, "asked to stop");
      for (const row of all<{ id: string }>("select id from notice_requests where peer_hash = ? and sealed is not null", link.peer)) forget(row.id, "dropped");
      return true;
    },

    /** What is kept for a quote's request, for tests and checks: never the address itself. */
    held(quoteId: string) {
      const row = one<Row>("select * from notice_requests where quote_id = ?", quoteId);
      return row ? { state: row.state, sealed: row.sealed !== null, sent: row.sent, taskId: row.task_id, endsAt: row.ends_at } : null;
    },
  };
}

export type Notices = ReturnType<typeof createNotices>;

/** A page the desk renders for a link in one of these emails. Its one form posts back to the same address. */
const HEADERS: Readonly<Record<string, string>> = {
  ...RECORD_HEADERS,
  "content-security-policy": RECORD_HEADERS["content-security-policy"]!.replace("form-action 'none'", "form-action 'self'"),
  "cache-control": "no-store",
};

export function noticePage(kind: "confirm" | "confirmed" | "stop" | "stopped" | "gone"): { html: string; headers: Readonly<Record<string, string>>; status: 200 | 404 } {
  const form = (label: string) => `<form method="post"><button type="submit" class="button">${escape(label)}</button></form>`;
  const body = {
    confirm: `<h1>Confirm email updates</h1><p class="lede">This address gets one email when your hire is done, and nothing else.</p>${form("Confirm")}`,
    confirmed: `<h1>Confirmed</h1><p class="lede">This address gets one email when your hire is done.</p>`,
    stop: `<h1>Stop email updates</h1><p class="lede">This address will get no more email updates from Shipped Agents, for any hire.</p>${form("Stop email updates")}`,
    stopped: `<h1>Stopped</h1><p class="lede">This address gets no more email updates from Shipped Agents.</p>`,
    gone: `<h1>This link no longer works</h1><p class="lede">It may have ended with its hire, or been copied only in part. Nothing was changed.</p>`,
  }[kind];
  const title = { confirm: "Confirm email updates", confirmed: "Confirmed", stop: "Stop email updates", stopped: "Stopped", gone: "Link no longer works" }[kind];
  return { html: layout(`${title} · Shipped Agents`, body), headers: HEADERS, status: kind === "gone" ? 404 : 200 };
}
