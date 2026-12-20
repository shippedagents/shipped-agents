import { randomUUID } from "node:crypto";
import { Hono, type Context } from "hono";
import { getAddress, keccak256, stringToBytes, type Address, type PublicClient } from "viem";
import { z } from "zod";
import { hashJson, usdgToUnits } from "@shippedcalls/sdk";
import { holderOf, READ_WINDOW, verifier } from "./access.ts";
import type { Config } from "./config.ts";
import { wakeBrief, type Mail, type Wake } from "./email.ts";
import { DeskError } from "./errors.ts";
import { grokCommand, isGrok } from "./grok/command.ts";
import { ownKeyMonth, type Holdings, type Wiper } from "./lifecycle.ts";
import { silent, type Logger } from "./log.ts";
import type { Limiter } from "./limits.ts";
import { keyProblem, modelKeyBody, takeKeyCheck, type KeyCheck, type ModelKeys } from "./modelkeys.ts";
import type { Notebook } from "./notes.ts";
import { plural } from "./plural.ts";
import { usdgText } from "./client/checks.ts";
import { contentHash } from "./client/messages.ts";
import { privateHire, seatBill, termsOf as termsOfRow } from "./quote.ts";
import { runBegun, type Holding } from "./runs.ts";
import { HttpError, signatures, signedKey } from "./skills/signed.ts";
import { CLIENT_SESSION_HEADER, clientSessions, seatSessions, SESSION_HEADER, SESSION_HOURS, SESSION_KEY, sessionHash, sessionOf } from "./sessions.ts";
import { clientSessionMessage, endClientSessionsMessage, seatMessage, sessionMessage } from "./signing.ts";
import type { HoldingRow, PeriodRow, Store, TaskRow } from "./store.ts";
import { DOLLAR_DECIMALS } from "./policy.ts";
import type { SeatStart, SeatUsage } from "./usage.ts";
import type { SeatStart as RunStart } from "./worker.ts";
import type { Trading } from "./trading/seat.ts";
import { RESUME_TRADING, STOP_TRADING } from "./trading/mandate.ts";

const FRESH = 600;
export { SESSION_KEY, sessionOf };

/** A seat gate's answer as the worker takes it: a grant counts in dollars at 18 decimals there, not USDG units. */
export const forWorker = (start: SeatStart): RunStart => ("spend" in start ? { left: () => start.spend() * 10n ** BigInt(DOLLAR_DECIMALS - 6), model: start.model, why: () => start.why?.() ?? null, stop: start.stop, release: start.release } : start);
/**
 * Messages sent on sessions that may wait to start on one seat: enough for a batch a person sends in one sitting, and
 * all a stolen token could line up on a seat before its holder ends the session, which stops every one of them.
 */
export const SESSION_QUEUE = 5;
/** Why a message a session sent did not run. */
export const SESSION_STOPPED = "The session this message was sent on ended before it started, so it did not run. Nothing was charged for it. Send it again on a new session, or signed.";
/** The latest messages of each seat a session lists. */
const RECENT = 3;

export { seatMessage };

export const messageHash = contentHash.message;

const signature = z.string().regex(/^0x[0-9a-fA-F]{130,}$/, "Expected a hex signature.");
const at = z.number().int("Give at as whole unix seconds.");
const unitsField = z.string().regex(/^\d{1,18}$/, "Give an amount in USDG units, as a string of digits: 1 USDG is \"1000000\".");
export const seatMessageBody = z.strictObject({ text: z.string().min(1).max(10_000, "A message is at most 10,000 characters."), at, signature });
export const signedOnly = z.strictObject({ at, signature });
/** Opening a read session: the signed time, a nonce of 16 to 64 letters, digits, - or _, and the signature over both. */
const nonce = z.string().regex(/^[A-Za-z0-9_-]{16,64}$/, "Send a nonce of 16 to 64 letters, digits, - or _.");
export const sessionBody = z.strictObject({ at, nonce, signature });
const wallet = z.string().regex(/^0x[0-9a-fA-F]{40}$/, "Give the wallet as 0x and 40 hex characters.");
/** Opening a session over a wallet's seats: the wallet, the hours it asks for, the signed time, a nonce and the signature over them. */
export const clientSessionBody = z.strictObject({
  wallet,
  hours: z.number().int().min(1, `A session lasts 1 to ${SESSION_HOURS} hours.`).max(SESSION_HOURS, `A session lasts 1 to ${SESSION_HOURS} hours.`),
  spend: z.string().regex(/^\d{1,12}(\.\d{1,6})?$/, 'Give what its messages may pay in all in USDG, such as "0" or "5".').default("0").describe("What the messages the session sends may pay in all, across its seats, in USDG. 0, the default, lets them pay nothing."),
  at,
  nonce,
  signature,
});
export const endSessionsBody = z.strictObject({ wallet, at, signature });
/** A message sent on a session: the text, and a key of your own that makes a retried send the same message. */
export const sessionMessageBody = z.strictObject({ text: seatMessageBody.shape.text, key: z.string().regex(/^[A-Za-z0-9_-]{8,64}$/, "Give the key as 8 to 64 letters, digits, - or _.").optional() });
export const contactsBody = z.strictObject({
  addresses: z.array(z.string().max(254).regex(/^[^\s@<>]+@[a-z0-9.-]+\.[a-z]{2,}$/i, "Give each as an email address.")).min(1).max(50, "Add at most 50 contacts at a time."),
  at,
  signature,
});
export const DAYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"] as const;
export const scheduleBody = z.strictObject({
  text: z.string().min(20, "Write the instruction in 20 to 2,000 characters.").max(2_000, "Write the instruction in 20 to 2,000 characters."),
  days: z.array(z.enum(DAYS)).min(1).max(7).default([...DAYS]),
  times: z.array(z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'Give times as "HH:MM", such as "08:30".')).min(1).max(4, "A schedule runs at most four times a day."),
  timeZone: z.string().min(1).max(64).default("UTC"),
  at,
  signature,
});
export const topupBody = z.strictObject({ model: unitsField.default("0"), spend: unitsField.default("0"), at, signature });
/** Caps to lower mid-month, any of the three, in USDG units: a seat's model use and spending, and the wallet's across its seats. */
export const lowerCapsBody = z.strictObject({ model: unitsField.optional(), spend: unitsField.optional(), allSeats: unitsField.optional(), at, signature });
/** What a signature that lowers caps covers: the three, null where one is left as it is. */
export const lowerCapsHash = (caps: { model?: string; spend?: string; allSeats?: string }) => hashJson({ action: "caps.lower", model: caps.model ?? null, spend: caps.spend ?? null, allSeats: caps.allSeats ?? null });
export const pageQuery = z.strictObject({ before: z.string().max(200).optional(), limit: z.coerce.number().int().min(1).max(100).optional(), wallet: z.string().optional(), at: z.string().optional(), signature: z.string().optional() });


/**
 * A seat's inbox address belongs to one client's holding of the seat, not to the agent: when the seat passes to a new
 * client, the address changes, and mail to the old one is dropped. A renewal by the same client keeps it.
 */
export const inboxTag = (agentId: string, client: string) => keccak256(stringToBytes(`shipped-agents/inbox/v1:${agentId}:${client.toLowerCase()}`)).slice(2, 12);
export const inboxAddress = (domain: string, agentId: string, client: string) => `seat-${agentId}-${inboxTag(agentId, client)}@${domain.toLowerCase()}`;

interface ScheduleRow {
  id: string;
  holding_id: string;
  agent_id: string;
  text: string;
  days: string;
  times: string;
  time_zone: string;
  created_at: number;
  next_at: number;
  last_task: string | null;
  fired: number;
  missed: number;
}

interface FiringRow {
  schedule_id: string;
  due_at: number;
  at: number;
  outcome: "fired" | "missed" | "busy" | "cap" | "paused";
  task_id: string | null;
}

const issues = (error: z.ZodError) => error.issues.map((i) => `${i.path.join(".") || "request"}: ${i.message}`).join("; ");
const dateOf = (unix: number) => new Date(unix * 1000).toISOString().slice(0, 16).replace("T", " ");

const cursor = {
  of: (at: number, id: string) => Buffer.from(`${at}:${id}`).toString("base64url"),
  parse(value: string | undefined) {
    if (!value) return undefined;
    const [a, id] = Buffer.from(value, "base64url").toString("utf8").split(":");
    if (!a || !id || !/^\d+$/.test(a)) throw new DeskError(400, "bad_cursor", "That page cursor is not one this desk gave out. Start from the first page.");
    return { at: Number(a), id };
  },
};

/** Where an instruction came from, from the key it was stored under. */
export const sourceOf = (task: Pick<TaskRow, "quote_id">) => (task.quote_id.startsWith("sched:") ? "schedule" : task.quote_id.startsWith("mail:") ? "mail" : sessionOf(task) ? "session" : "client");

/** The UTC offset of `timeZone` at `at` (unix ms), in ms: local time minus UTC. */
function offsetOf(timeZone: string, at: number) {
  const parts = Object.fromEntries(new Intl.DateTimeFormat("en-US", { timeZone, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit" }).formatToParts(new Date(at)).map((p) => [p.type, p.value]));
  return Date.UTC(Number(parts.year), Number(parts.month) - 1, Number(parts.day), Number(parts.hour), Number(parts.minute), Number(parts.second)) - Math.floor(at / 1000) * 1000;
}

/** The unix time of a wall-clock time in `timeZone`. A time a clock change skips runs an hour later. */
function zoned(year: number, month: number, day: number, hour: number, minute: number, timeZone: string) {
  const guess = Date.UTC(year, month, day, hour, minute);
  const first = guess - offsetOf(timeZone, guess);
  const second = guess - offsetOf(timeZone, first);
  return Math.floor((first === second ? first : Math.max(first, second)) / 1000);
}

/** The first time after `after` (unix seconds) the schedule is due. */
export function nextDue(schedule: { days: readonly string[]; times: readonly string[]; timeZone: string }, after: number): number {
  const local = new Date(after * 1000 + offsetOf(schedule.timeZone, after * 1000));
  let best = Infinity;
  for (let i = -1; i <= 8; i++) {
    const date = new Date(Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate() + i));
    if (!schedule.days.includes(DAYS[date.getUTCDay()]!)) continue;
    for (const time of schedule.times) {
      const [h, m] = time.split(":").map(Number) as [number, number];
      const due = zoned(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate(), h, m, schedule.timeZone);
      if (due > after && due < best) best = due;
    }
  }
  return best;
}

export interface SeatsDeps {
  config: Config;
  store: Store;
  reads: Pick<PublicClient, "verifyMessage" | "getCode">;
  holdings: Holdings;
  usage: SeatUsage;
  /** The seat's sealed notebook, for export. */
  notebook: (agentId: string) => Notebook;
  /** The seats' mail: addresses, contacts, and the mail that wakes a seat. */
  mail?: Pick<Mail, "enabled" | "address" | "allow" | "contacts"> | null;
  /** Seat trading (src/trading/seat.ts): the record its holder reads, and Stop trading. */
  trading?: Pick<Trading, "record" | "guard" | "lastOf" | "trades"> | null;
  /** Clients' own model keys, for the seats whose months run on one, and the check Anthropic answers on a key. */
  modelKeys?: { keys: ModelKeys; check: KeyCheck } | null;
  /** Limits each check of a client's key with Anthropic (src/limits.ts). */
  limits?: Limiter | null;
  log?: Logger;
  now?: () => number;
}

export function createSeats({ config, store, reads, holdings, usage, notebook, mail = null, trading = null, modelKeys = null, limits = null, log = silent, now = () => Math.floor(Date.now() / 1000) }: SeatsDeps) {
  const { db } = store;
  db.exec(`
    create table if not exists seat_schedules (
      id text primary key, holding_id text not null, agent_id text not null, text text not null, days text not null,
      times text not null, time_zone text not null, created_at integer not null, next_at integer not null,
      last_task text, fired integer not null default 0, missed integer not null default 0
    );
    create index if not exists seat_schedules_holding on seat_schedules(holding_id);
    create table if not exists seat_firings (
      schedule_id text not null, due_at integer not null, at integer not null, outcome text not null, task_id text,
      primary key (schedule_id, due_at)
    );
  `);
  const all = <T>(sql: string, ...args: (string | number)[]) => db.prepare(sql).all(...args) as T[];
  const run = (sql: string, ...args: (string | number | null)[]) => db.prepare(sql).run(...args);
  const signed = signatures(db, { verify: verifier(reads), now });
  const sessions = seatSessions(db, now);
  const clients = clientSessions(db, now);
  const SCHEDULES = config.seats.schedules;
  /** The least gap between a schedule's times, in words. Times are whole minutes, so the setting rounds up to one. */
  const apart = () => {
    const minutes = Math.ceil(SCHEDULES.gap / 60);
    return minutes === 60 ? "an hour" : minutes % 60 === 0 ? plural(minutes / 60, "hour") : plural(minutes, "minute");
  };

  /** The client who may act on the seat: its holder, while it is active or in grace. */
  function holding(agentId: string): HoldingRow {
    if (!/^\d{1,20}$/.test(agentId)) throw new DeskError(404, "no_seat", "No seat has that id.");
    const h = holdings.live(agentId);
    if (!h || h.state === "releasing" || h.state === "released") throw new DeskError(404, "no_seat", "No client holds that seat.");
    return h;
  }

  /** The holding and month new work goes to: the seat has to be active now. */
  function current(agentId: string) {
    if (!/^\d{1,20}$/.test(agentId)) throw new DeskError(404, "no_seat", "No seat has that id.");
    return holdings.current(agentId);
  }

  async function act(agentId: string, h: HoldingRow, body: { at: number; signature: string }, contentHash: string) {
    try {
      await signed.check(getAddress(h.client as Address), seatMessage(agentId, config.publicUrl, body.at, contentHash), body.at, body.signature);
    } catch (error) {
      if (error instanceof HttpError) throw new DeskError(error.status, error.code, error.message);
      throw error;
    }
  }

  /** A month on the client's own key with no key stored: nothing can run until the client stores one. */
  const keyMissing = (h: HoldingRow, period: PeriodRow) => ownKeyMonth(store, period) && !modelKeys?.keys.reveal({ kind: "seat", id: h.agent_id });
  const KEY_MISSING = (agentId: string) => `Seat ${agentId} runs on your own model key this month, and it holds none now. Store a key with PUT ${config.publicUrl}/v1/seats/${agentId}/model-key, then send the message again.`;

  const monthTerms = (p: PeriodRow) => termsOfRow(store.quotes.get(store.tasks.get(p.task_id)!.quote_id)!);

  /** The month, current or paid ahead, that runs on the client's own key, and its model; refused when there is none. */
  function keyedMonth(h: HoldingRow): { model: string } {
    if (!modelKeys) throw new DeskError(409, "not_on_own_key", "This desk does not run hires on clients' own model keys.");
    const at = now();
    const months = store.seats.periods(h.id).filter((p) => p.end_at > at && p.ended_at === null);
    for (const p of months) {
      const model = monthTerms(p).model;
      if (model) return { model: model.name };
    }
    throw new DeskError(409, "not_on_own_key", `Seat ${h.agent_id} runs on the desk's key. A seat moves to your own key with a renewal that sends modelKey.`);
  }

  /** Refuses new work at a usage cap, with what to do about it; otherwise returns the warnings to pass on. */
  function admit(h: HoldingRow, period: PeriodRow): string[] {
    if (keyMissing(h, period)) throw new DeskError(409, "model_key_missing", KEY_MISSING(h.agent_id));
    const caps = usage.caps(h, period, undefined, { queue: true });
    if (caps.reached) throw new DeskError(409, "usage_cap", `${caps.refusal ?? "This seat reached its allowance for the month."} Top up with POST ${config.publicUrl}/v1/seats/${h.agent_id}/topups.`);
    return caps.warnings;
  }

  /** Queues an instruction for the seat as a task the worker runs. `key` makes it idempotent. */
  function enqueue(h: HoldingRow, period: PeriodRow, key: string, text: string): { taskId: string; created: boolean } {
    const prior = store.tasks.forQuote(key);
    if (prior) return { taskId: prior.id, created: false };
    const id = randomUUID();
    try {
      store.tasks.add({ id, product: "seat", quote_id: key, engagement_id: store.tasks.get(period.task_id)!.engagement_id, agent_id: h.agent_id, client: getAddress(h.client as Address), job_id: null, payment_key: null, signature: null, parent: period.task_id, brief: text, state: "working" });
    } catch (error) {
      if (/UNIQUE/.test((error as Error).message)) return { taskId: store.tasks.forQuote(key)!.id, created: false };
      throw error;
    }
    return { taskId: id, created: true };
  }

  const schedules = (holdingId: string) => all<ScheduleRow>("select * from seat_schedules where holding_id = ? order by created_at, id", holdingId);
  const scheduleView = (s: ScheduleRow) => ({
    id: s.id,
    text: s.text,
    days: JSON.parse(s.days) as string[],
    times: JSON.parse(s.times) as string[],
    timeZone: s.time_zone,
    nextAt: Number.isFinite(s.next_at) ? s.next_at : null,
    fired: s.fired,
    missed: s.missed,
    recent: all<FiringRow>("select * from seat_firings where schedule_id = ? order by due_at desc limit 10", s.id).map((f) => ({ dueAt: f.due_at, at: f.at, outcome: f.outcome, taskId: f.task_id })),
  });

  function messageView(task: TaskRow) {
    const deliverable = task.deliverable ? (JSON.parse(task.deliverable) as { summary: string; body: string; stuck: string[]; payments: unknown[] }) : null;
    return {
      id: task.id,
      state: task.state,
      source: sourceOf(task),
      text: task.brief,
      createdAt: task.created_at,
      updatedAt: task.updated_at,
      error: task.error,
      notice: task.notice ?? null,
      result: deliverable ? { summary: deliverable.summary, body: deliverable.body, stuck: deliverable.stuck, payments: deliverable.payments } : null,
      report: task.report ? `${config.publicUrl}/v1/tasks/${task.id}/report` : null,
    };
  }

  const parentsOf = (h: HoldingRow) => store.seats.periods(h.id).map((p) => p.task_id);

  /** Each due schedule runs once; one missed by downtime is skipped, and the next one is due as usual. */
  function fire() {
    const at = now();
    for (const hash of clients.over()) stopQueued(hash);
    for (const h of store.seats.inState("active")) {
      for (const s of schedules(h.id).filter((s) => s.next_at <= at)) {
        const plan = { days: JSON.parse(s.days) as string[], times: JSON.parse(s.times) as string[], timeZone: s.time_zone };
        const due = s.next_at;
        const record = (outcome: FiringRow["outcome"], taskId: string | null = null) => run("insert or ignore into seat_firings (schedule_id, due_at, at, outcome, task_id) values (?, ?, ?, ?, ?)", s.id, due, at, outcome, taskId);
        if (at - due > SCHEDULES.late) {
          store.tx(() => {
            record("missed");
            run("update seat_schedules set next_at = ?, missed = missed + 1 where id = ?", nextDue(plan, at), s.id);
          });
          continue;
        }
        const period = holdings.covering(h, at);
        const previous = s.last_task ? store.tasks.get(s.last_task) : undefined;
        let outcome: FiringRow["outcome"] = "fired";
        let taskId: string | null = null;
        if (!period) outcome = "paused";
        else if (previous?.state === "working") outcome = "busy";
        else if (usage.caps(h, period, at, { queue: true }).reached) outcome = "cap";
        else taskId = enqueue(h, period, `sched:${s.id}:${due}`, `Scheduled instruction, due ${dateOf(due)} UTC:\n\n${s.text}`).taskId;
        store.tx(() => {
          record(outcome, taskId);
          run("update seat_schedules set next_at = ?, last_task = coalesce(?, last_task), fired = fired + ? where id = ?", nextDue(plan, Math.max(due, at)), taskId, taskId ? 1 : 0, s.id);
        });
        if (outcome !== "fired") log.info("seats: a scheduled instruction did not run", { seat: h.agent_id, schedule: s.id, outcome });
      }
    }
  }

  /** Whether a new schedule fits the limits beside the seat's others. */
  function fits(h: HoldingRow, plan: { days: readonly string[]; times: readonly string[]; timeZone: string }) {
    try {
      new Intl.DateTimeFormat("en-US", { timeZone: plan.timeZone });
    } catch {
      throw new DeskError(400, "bad_time_zone", `${plan.timeZone} is not a time zone. Use an IANA name such as Europe/Berlin or America/New_York.`);
    }
    const minutes = [...new Set(plan.times)].map((t) => Number(t.slice(0, 2)) * 60 + Number(t.slice(3))).sort((a, b) => a - b);
    if (minutes.length !== plan.times.length) throw new DeskError(400, "bad_schedule", "List each time once.");
    for (let i = 0; i < minutes.length; i++) {
      const gap = i === 0 ? minutes[0]! + 1_440 - minutes.at(-1)! : minutes[i]! - minutes[i - 1]!;
      if (minutes.length > 1 && gap * 60 < SCHEDULES.gap) throw new DeskError(400, "too_often", `Times in a schedule are at least ${apart()} apart.`);
    }
    const existing = schedules(h.id);
    if (existing.length >= SCHEDULES.max) throw new DeskError(409, "too_many_schedules", `A seat keeps at most ${SCHEDULES.max} schedules. Delete one first.`);
    for (const d of plan.days) {
      const that = existing.filter((s) => (JSON.parse(s.days) as string[]).includes(d)).reduce((n, s) => n + (JSON.parse(s.times) as string[]).length, 0);
      if (that + plan.times.length > SCHEDULES.perDay) throw new DeskError(409, "too_often", `A seat runs at most ${SCHEDULES.perDay} scheduled instructions a day, and this would make ${that + plan.times.length} on ${d}.`);
    }
  }

  const wiper: Wiper = {
    name: "schedules",
    wipe: ({ holding: h }) =>
      store.tx(() => {
        run("delete from seat_firings where schedule_id in (select id from seat_schedules where holding_id = ?)", h.id);
        run("delete from seat_schedules where holding_id = ?", h.id);
      }),
    left: ({ holding: h }) => {
      const n = schedules(h.id).length;
      return n ? [`${n} schedules`] : [];
    },
  };

  /** The holder's read proof, from headers or from the query of a page opened in a browser. */
  /** The holding a read is for, on the holder's read proof, or on a read session where `session` allows one. */
  const reader = async (c: Context, agentId: string, { session = false } = {}) => {
    const h = holding(agentId);
    const over = c.req.header(CLIENT_SESSION_HEADER);
    if (over) {
      if (!session) throw new DeskError(401, "signature_required", "A session reads the seat's lists. A note's text and the notebook export each take a read proof signed for them.");
      held(clients.check(over).wallet, h);
      return h;
    }
    const token = c.req.header(SESSION_HEADER);
    if (token) {
      if (!session) throw new DeskError(401, "signature_required", "A read session reads the seat's lists. A note's text and the notebook export each take a read proof signed for them.");
      sessions.check(token, h);
      return h;
    }
    await holderOf(reads, { agentId, desk: config.publicUrl, holder: getAddress(h.client as Address), headers: c.req.raw.headers, query: c.req.query(), now: now() });
    return h;
  };
  /** A session's wallet acts on a seat only while it holds it. */
  const held = (wallet: string, h: HoldingRow) => {
    if (wallet !== h.client) throw new DeskError(403, "not_the_holder", "This session's wallet does not hold this seat.");
  };
  const parse = <T>(schema: z.ZodType<T>, value: unknown, shape: string): T => {
    const parsed = schema.safeParse(value);
    if (!parsed.success) throw new DeskError(400, "bad_request", `Send ${shape}. ${issues(parsed.error)}`);
    return parsed.data;
  };
  const bodyOf = (c: Context) => c.req.json().catch(() => null);
  const holdingOf = (h: HoldingRow): Holding => ({ agentId: h.agent_id, client: h.client });
  const inboxOf = (h: HoldingRow) => (mail?.enabled ? mail.address(holdingOf(h)) : null);

  /** Every route of a seat's client surface. Reads take the holder's read proof; actions are signed over their content. */
  function routes() {
    const app = new Hono();

    // One signature opens a read session on the seat for the wallet that holds it; see src/sessions.ts.
    app.post("/:agentId/sessions", async (c) => {
      const agentId = c.req.param("agentId");
      const body = parse(sessionBody, await bodyOf(c), "{ at, nonce, signature }");
      const h = holding(agentId);
      try {
        await signed.check(getAddress(h.client as Address), sessionMessage(agentId, config.publicUrl, SESSION_HOURS, body.at, body.nonce), body.at, body.signature);
      } catch (error) {
        if (error instanceof HttpError) throw new DeskError(error.status, error.code, error.message);
        throw error;
      }
      const opened = sessions.open(h, body.at);
      return c.json({ ...opened, agentId, wallet: getAddress(h.client as Address), hours: SESSION_HOURS }, 201);
    });

    app.post("/:agentId/sessions/end", async (c) => {
      const agentId = c.req.param("agentId");
      const token = c.req.header(SESSION_HEADER);
      if (!token) throw new DeskError(400, "bad_request", `Send the session to end in the ${SESSION_HEADER} header.`);
      return c.json({ ended: sessions.end(token, agentId) });
    });

    app.post("/:agentId/sessions/end-all", async (c) => {
      const agentId = c.req.param("agentId");
      const body = parse(signedOnly, await bodyOf(c), "{ at, signature }");
      const h = holding(agentId);
      await act(agentId, h, body, hashJson({ action: "sessions.end" }));
      return c.json({ ended: sessions.endAll(h) });
    });

    // Every seat a session's wallet holds, active or in grace, each with its month, use and latest messages.
    app.get("/", (c) => {
      const over = c.req.header(CLIENT_SESSION_HEADER);
      if (!over) throw new DeskError(401, "signature_required", `List your seats on a session: open one with POST ${config.publicUrl}/v1/sessions, then send it in X-Client-Session.`);
      const { wallet, expiresAt } = clients.check(over);
      const mine = store.seats.inState("active", "grace").filter((h) => h.client === wallet);
      const seats = mine.map((h) => ({ seat: holdings.view(h, inboxOf(h)), messages: store.tasks.page({ parents: parentsOf(h), limit: RECENT }).map(messageView) }));
      return c.json({ wallet: getAddress(wallet as Address), expiresAt, seats }, 200, { "cache-control": "private, no-store" });
    });

    app.get("/:agentId", async (c) => {
      const h = await reader(c, c.req.param("agentId"), { session: true });
      return c.json(holdings.view(h, inboxOf(h)));
    });

    app.post("/:agentId/messages", async (c) => {
      const agentId = c.req.param("agentId");
      const over = c.req.header(CLIENT_SESSION_HEADER);
      if (over) {
        const body = parse(sessionMessageBody, await bodyOf(c), "{ text } and an optional key, with the session in X-Client-Session");
        const { wallet, hash } = clients.check(over);
        // Another wallet's seat refuses the session before saying anything of its month.
        held(wallet, holding(agentId));
        const { holding: h, period } = current(agentId);
        if (isGrok(body.text)) throw new DeskError(401, "signature_required", "Sign each Grok request separately with the wallet that holds this seat.");
        // A key of the client's own makes a retried send the same message; without one, each send is a message of its own.
        // The key names the session, never "msg:": a message on a session is not a signed one, so it adds no mail contact.
        const key = `${SESSION_KEY}${hash}:${agentId}:${body.key ?? randomUUID()}`;
        const sent = store.tasks.forQuote(key);
        if (sent) return c.json({ error: "replayed", detail: `A message with that key was already sent. Follow it at ${config.publicUrl}/v1/seats/${agentId}/messages/${sent.id}.`, taskId: sent.id }, 409);
        const waiting = queued(`${SESSION_KEY}%`, h).length;
        if (waiting >= SESSION_QUEUE) throw new DeskError(429, "too_many_queued", `${SESSION_QUEUE} messages sent on sessions wait to start on this seat. Send more once one has started, or send this one signed.`, 60);
        const warnings = admit(h, period);
        const { taskId } = enqueue(h, period, key, body.text);
        return c.json({ taskId, status: `${config.publicUrl}/v1/seats/${agentId}/messages/${taskId}`, warnings }, 202);
      }
      const body = parse(seatMessageBody, await bodyOf(c), "{ text, at, signature }");
      const { holding: h, period } = current(agentId);
      if (Math.abs(now() - body.at) > FRESH) throw new DeskError(401, "stale", "The signed time is more than ten minutes off. Sign again with the current time.");
      const holder = getAddress(h.client as Address);
      const grok = isGrok(body.text);
      const hash = grok ? contentHash.grok(body.text) : messageHash(body.text);
      const message = seatMessage(agentId, config.publicUrl, body.at, hash);
      if (!(await verifier(reads)({ address: holder, message, signature: body.signature as `0x${string}` }))) {
        if (grok) throw new DeskError(401, "bad_signature", "Sign the full Grok request with the grok.qa action and externalCharges set to true. Use a client that supports Grok QA.");
        throw new DeskError(401, "bad_signature", `The signature is not the seat client's over this message, desk and time. The signed message names this desk on its second line, "Desk ${config.publicUrl}". If your client signs without it, update it.`);
      }
      if (grok && !grokCommand(body.text)) throw new DeskError(400, "bad_request", "Give a valid /grok prove, bot, build, status or cancel command.");
      if (grok && !privateHire(monthTerms(period))) throw new DeskError(400, "bad_request", "Grok QA needs a private seat.");
      // Only a signature covering external charges can authorize the worker to dispatch Grok.
      const key = `${grok ? "msg:grok:" : "msg:"}${signedKey(holder, message)}`;
      const sent = store.tasks.forQuote(key);
      if (sent) return c.json({ error: "replayed", detail: `That message was already sent. Follow it at ${config.publicUrl}/v1/seats/${agentId}/messages/${sent.id}.`, taskId: sent.id }, 409);
      const warnings = admit(h, period);
      const { taskId } = enqueue(h, period, key, body.text);
      return c.json({ taskId, status: `${config.publicUrl}/v1/seats/${agentId}/messages/${taskId}`, warnings }, 202);
    });

    app.get("/:agentId/messages", async (c) => {
      const agentId = c.req.param("agentId");
      const q = parse(pageQuery, c.req.query(), "?before and ?limit");
      const h = await reader(c, agentId, { session: true });
      const limit = q.limit ?? 20;
      const rows = store.tasks.page({ parents: parentsOf(h), before: cursor.parse(q.before), limit });
      return c.json({ messages: rows.map(messageView), next: rows.length === limit ? cursor.of(rows.at(-1)!.created_at, rows.at(-1)!.id) : null });
    });

    app.get("/:agentId/messages/:taskId", async (c) => {
      const agentId = c.req.param("agentId");
      const h = await reader(c, agentId, { session: true });
      const task = store.tasks.get(c.req.param("taskId"));
      if (!task || !task.parent || !parentsOf(h).includes(task.parent)) throw new DeskError(404, "not_found", "This seat has no message with that id.");
      return c.json(messageView(task));
    });

    app.get("/:agentId/contacts", async (c) => {
      const h = await reader(c, c.req.param("agentId"), { session: true });
      return c.json({ contacts: mail ? mail.contacts(holdingOf(h)) : [] });
    });

    app.post("/:agentId/contacts", async (c) => {
      const agentId = c.req.param("agentId");
      const body = parse(contactsBody, await bodyOf(c), "{ addresses, at, signature }");
      const h = current(agentId).holding;
      if (!mail?.enabled) throw new DeskError(503, "mail_off", "This desk does not send or receive mail, so a seat keeps no contacts.");
      await act(agentId, h, body, hashJson({ action: "contacts.allow", addresses: body.addresses }));
      const added = mail.allow(holdingOf(h), body.addresses);
      return c.json({ added, contacts: mail.contacts(holdingOf(h)) });
    });

    app.get("/:agentId/schedules", async (c) => {
      const h = await reader(c, c.req.param("agentId"), { session: true });
      return c.json({ schedules: schedules(h.id).map(scheduleView), limits: SCHEDULES });
    });

    app.post("/:agentId/schedules", async (c) => {
      const agentId = c.req.param("agentId");
      const body = parse(scheduleBody, await bodyOf(c), "{ text, days, times, timeZone, at, signature }");
      const h = current(agentId).holding;
      const plan = { days: [...new Set(body.days)], times: [...body.times].sort(), timeZone: body.timeZone };
      fits(h, plan);
      await act(agentId, h, body, hashJson({ action: "schedule.add", text: body.text, days: body.days, times: body.times, timeZone: body.timeZone }));
      const id = randomUUID();
      run("insert into seat_schedules (id, holding_id, agent_id, text, days, times, time_zone, created_at, next_at) values (?, ?, ?, ?, ?, ?, ?, ?, ?)", id, h.id, agentId, body.text, JSON.stringify(plan.days), JSON.stringify(plan.times), plan.timeZone, now(), nextDue(plan, now()));
      return c.json({ schedule: scheduleView(schedules(h.id).find((s) => s.id === id)!) }, 201);
    });

    app.post("/:agentId/schedules/:id/delete", async (c) => {
      const agentId = c.req.param("agentId");
      const id = c.req.param("id");
      const body = parse(signedOnly, await bodyOf(c), "{ at, signature }");
      const h = holding(agentId);
      if (!schedules(h.id).some((s) => s.id === id)) throw new DeskError(404, "not_found", "This seat has no schedule with that id.");
      await act(agentId, h, body, hashJson({ action: "schedule.delete", id }));
      store.tx(() => {
        run("delete from seat_firings where schedule_id = ?", id);
        run("delete from seat_schedules where id = ?", id);
      });
      return c.json({ deleted: id });
    });

    app.get("/:agentId/usage", async (c) => {
      const h = await reader(c, c.req.param("agentId"), { session: true });
      return c.json(await statementWithTrading(h));
    });

    app.get("/:agentId/trading", async (c) => {
      const h = await reader(c, c.req.param("agentId"), { session: true });
      if (!trading) throw new DeskError(404, "trading_off", "This desk does not take trading mandates.");
      return c.json(await trading.record(h), 200, { "cache-control": "private, no-store" });
    });

    // Stop trading: from now until the holder resumes, the guard signs only the agent's cancels, then it cancels the
    // agent's resting orders and closes the positions in the mandate's markets. It acts on the seat's latest mandate, so
    // it works in grace and after a month without one. Signed by the holder, like every action.
    app.post("/:agentId/trading/stop", async (c) => {
      const agentId = c.req.param("agentId");
      const body = parse(signedOnly, await bodyOf(c), "{ at, signature }");
      const h = holding(agentId);
      // The holder's signature first: whether a seat trades is the holder's to know.
      await act(agentId, h, body, hashJson(STOP_TRADING));
      if (!trading || !trading.lastOf(agentId)) throw new DeskError(409, "no_mandate", "This seat has carried no trading mandate, so there is nothing to stop.");
      log.info("seats: the holder stopped trading", { seat: agentId });
      const result = await trading.guard.stop(agentId);
      return c.json({ ...result, record: await trading.record(h) });
    });

    // The one way a stop is lifted: the holder's own signature. The mandate's limits apply again from then on.
    app.post("/:agentId/trading/resume", async (c) => {
      const agentId = c.req.param("agentId");
      const body = parse(signedOnly, await bodyOf(c), "{ at, signature }");
      const h = holding(agentId);
      await act(agentId, h, body, hashJson(RESUME_TRADING));
      if (!trading || !trading.lastOf(agentId)) throw new DeskError(409, "no_mandate", "This seat has carried no trading mandate, so there is nothing to resume.");
      if (!trading.trades.stopped(h.id)) throw new DeskError(409, "not_stopped", "Trading on this seat is not stopped.");
      log.info("seats: the holder resumed trading", { seat: agentId });
      const result = trading.guard.resume(agentId);
      return c.json({ ...result, record: await trading.record(h) });
    });

    app.post("/:agentId/topups", async (c) => {
      const agentId = c.req.param("agentId");
      const body = parse(topupBody, await bodyOf(c), "{ model, spend, at, signature } with amounts in USDG units");
      const h = current(agentId).holding;
      const request = { model: BigInt(body.model), spend: BigInt(body.spend) };
      usage.check(h, request);
      await act(agentId, h, body, hashJson({ action: "usage.topup", model: body.model, spend: body.spend }));
      const order = usage.order(h, request);
      return c.json({ topup: usage.topupView(order, config.publicUrl) }, 201);
    });

    app.post("/:agentId/caps", async (c) => {
      const agentId = c.req.param("agentId");
      const body = parse(lowerCapsBody, await bodyOf(c), "{ model, spend, allSeats, at, signature }: any of the three caps, in USDG units");
      const { holding: h, period } = current(agentId);
      const units = (v?: string) => (v === undefined ? undefined : BigInt(v));
      const apply = usage.lowerCaps(h, period, Object.fromEntries(Object.entries({ model: units(body.model), spend: units(body.spend), allSeats: units(body.allSeats) }).filter(([, v]) => v !== undefined)));
      await act(agentId, h, body, lowerCapsHash(body));
      apply();
      return c.json({ seat: holdings.view(h, inboxOf(h)) });
    });

    /**
     * The client's own Anthropic API key for the seat, replaced: checked with Anthropic first, sealed, and used from the
     * agent's next model call. Taken while this month or one paid ahead runs on the client's key. The holder's signature
     * comes first, so nobody else learns whether a seat runs on its own key.
     */
    app.put("/:agentId/model-key", async (c) => {
      const agentId = c.req.param("agentId");
      const body = parse(modelKeyBody, await bodyOf(c), "{ key, at, signature }");
      const h = holding(agentId);
      await act(agentId, h, body, hashJson({ action: "model-key.put", key: body.key }));
      const month = keyedMonth(h);
      const problem = keyProblem(body.key);
      if (problem) throw new DeskError(400, "model_key_refused", `${problem} The seat's key was not changed.`);
      if (limits) takeKeyCheck(limits, config.limits, { wallet: h.client }, "The seat's key was not changed.");
      const verdict = await modelKeys!.check(body.key, month.model);
      if (!verdict.ok) throw new DeskError(verdict.code === "model_key_unchecked" ? 503 : 400, verdict.code, `${verdict.detail} The seat's key was not changed.`, verdict.retryAfter);
      const stored = modelKeys!.keys.put({ kind: "seat", id: agentId }, body.key);
      log.info("seats: a client stored its model key", { seat: agentId });
      return c.json({ modelKey: stored });
    });

    /** The client's key, removed: a run under way stops at its next model call, and nothing more runs until a key is stored. */
    app.post("/:agentId/model-key/delete", async (c) => {
      const agentId = c.req.param("agentId");
      const body = parse(signedOnly, await bodyOf(c), "{ at, signature }");
      const h = holding(agentId);
      await act(agentId, h, body, hashJson({ action: "model-key.delete" }));
      keyedMonth(h);
      if (!modelKeys!.keys.remove({ kind: "seat", id: agentId })) throw new DeskError(404, "no_model_key", `Seat ${agentId} holds no model key.`);
      log.info("seats: a client removed its model key", { seat: agentId });
      return c.json({ removed: true as const, detail: `The key is deleted. A message under way stops at the agent's next model call, and seat ${agentId} takes no message until you store a key again.` });
    });

    app.post("/:agentId/renewal/cancel", async (c) => {
      const agentId = c.req.param("agentId");
      const body = parse(signedOnly, await bodyOf(c), "{ at, signature }");
      const h = holding(agentId);
      await act(agentId, h, body, hashJson({ action: "renewal.cancel" }));
      const { holding: after, refunded } = await holdings.cancelRenewal(agentId);
      return c.json({ seat: holdings.view(after, inboxOf(after)), refunded });
    });

    app.post("/:agentId/data/delete", async (c) => {
      const agentId = c.req.param("agentId");
      const body = parse(signedOnly, await bodyOf(c), "{ at, signature }");
      const h = holding(agentId);
      holdings.wipeable(agentId);
      await act(agentId, h, body, hashJson({ action: "data.delete" }));
      const report = await holdings.wipeNow(agentId);
      if (!report.clean) log.error("seats: a client's delete left data behind", { seat: agentId, parts: report.parts.filter((p) => p.left.length).map((p) => p.name) });
      return c.json({ deleted: report.clean, parts: report.parts.map((p) => ({ name: p.name, clean: p.left.length === 0 })), at: report.at }, report.clean ? 200 : 500);
    });

    app.get("/:agentId/notes", async (c) => {
      const agentId = c.req.param("agentId");
      await reader(c, agentId, { session: true });
      const notes = readNotes(notebook(agentId)).map((n) => ({ name: n.name, bytes: n.text === null ? null : Buffer.byteLength(n.text), ...(n.text === null ? { unreadable: true as const } : {}), url: `${config.publicUrl}/v1/seats/${agentId}/notes/${n.name}` }));
      return c.json({ notes, notebook: `${config.publicUrl}/v1/seats/${agentId}/notebook` });
    });

    app.get("/:agentId/notes/:name", async (c) => {
      const agentId = c.req.param("agentId");
      await reader(c, agentId);
      const name = c.req.param("name").replace(/\.md$/, "");
      const book = notebook(agentId);
      if (!book.list().includes(name)) throw new DeskError(404, "not_found", "The notebook has no note with that name.");
      const [note] = readNotes({ list: () => [name], read: book.read });
      if (note!.text === null) throw new DeskError(409, "note_unreadable", NOTE_UNREADABLE);
      return c.body(noteMarkdown(name, note!.text), 200, { "content-type": "text/markdown; charset=utf-8", "content-disposition": `attachment; filename="${name}.md"`, "cache-control": "private, no-store" });
    });

    app.post("/:agentId/notes/:name/delete", async (c) => {
      const agentId = c.req.param("agentId");
      const name = c.req.param("name");
      const body = parse(signedOnly, await bodyOf(c), "{ at, signature }");
      const h = holding(agentId);
      await act(agentId, h, body, hashJson({ action: "note.delete", name }));
      const book = notebook(agentId);
      if (!book.list().includes(name) || !book.remove(name)) throw new DeskError(404, "not_found", "The notebook has no note with that name.");
      return c.json({ deleted: name });
    });

    app.get("/:agentId/notebook", async (c) => {
      const agentId = c.req.param("agentId");
      const h = await reader(c, agentId);
      return c.body(notebookMarkdown(agentId, getAddress(h.client as Address), readNotes(notebook(agentId)), now()), 200, { "content-type": "text/markdown; charset=utf-8", "content-disposition": `attachment; filename="seat-${agentId}-notebook.md"`, "cache-control": "private, no-store" });
    });

    return app;
  }

  /** A seat's messages of `pattern`'s key that wait to start: queued, with no run begun. */
  const queued = (pattern: string, h: HoldingRow) =>
    all<{ id: string }>(`select t.id from tasks t where t.agent_id = ? and t.state = 'working' and t.quote_id like ? and t.parent in (${parentsOf(h).map(() => "?").join(",") || "''"})`, h.agent_id, pattern, ...parentsOf(h)).filter((t) => !runBegun(db, t.id));

  /** Messages a session sent that have not started when it ends or runs its hours: none of them runs. Returns how many. */
  function stopQueued(hash: string): number {
    let n = 0;
    for (const t of store.tasks.inState("working").filter((t) => sessionOf(t) === hash)) {
      if (!runBegun(db, t.id) && store.tasks.move(t.id, "working", "failed", { error: SESSION_STOPPED })) n++;
    }
    if (n) log.info("seats: messages a session sent were stopped before they started", { messages: n });
    return n;
  }

  /** A token's hash, whether or not the session is still open. */
  const clientHash = (token: string) => ({ hash: sessionHash(token) });

  /**
   * A seat message as the worker starts or resumes its run, the one gate it passes. One a session sent that has not
   * started is refused once its session has ended or run its hours; then the seat's caps and its wallet's room across
   * seats decide, as `usage.begin` does. What the run may still pay from now is the least of the seat's own room, what
   * is left of its share across the wallet's seats and, for a session's message, what is left of what the session's
   * messages may pay in all, with the words the agent is told when the session is what stops a payment. Outside a
   * month the seat holds, it may pay nothing.
   */
  function gate(task: TaskRow, started: boolean): SeatStart {
    const h = holdings.live(task.agent_id);
    const period = h ? holdings.covering(h, now()) : null;
    if (!h || !period) return { spend: () => 0n, stop: () => null, release: () => {} };
    const hash = sessionOf(task);
    if (hash && !started && !clients.live(hash)) return { refused: SESSION_STOPPED };
    if (!started && keyMissing(h, period)) return { refused: `${KEY_MISSING(h.agent_id)} This message did not run, and nothing was charged for it.` };
    const begun = usage.begin(h, period, task.id, { started });
    if (!("spend" in begun)) return begun;
    const session = hash ? clients.byHash(hash) : undefined;
    if (!session) return begun;
    const ceiling = BigInt(session.spend);
    // Every message the session sent, by the range of keys it sent them under (`;` follows `:`), read on the index.
    const sent = () => all<TaskRow>("select * from tasks where quote_id >= ? and quote_id < ?", `${SESSION_KEY}${hash}:`, `${SESSION_KEY}${hash};`);
    const left = () => {
      const paid = sent().reduce((sum, t) => sum + usage.paidBy(t), 0n);
      return ceiling > paid ? ceiling - paid : 0n;
    };
    const what = (rest: bigint) => (ceiling === 0n ? "a session that lets its messages pay nothing" : `a session that lets its messages pay at most ${usdgText(ceiling)} USDG in all, and ${usdgText(rest)} USDG of it is left`);
    return {
      ...begun,
      spend: () => {
        const own = begun.spend();
        const rest = left();
        return rest < own ? rest : own;
      },
      why: () => {
        const rest = left();
        return rest < begun.spend() ? `This message came through ${what(rest)}. Do not pay: report the purchase as stuck and say what it costs, so the client can send this message signed, which pays from the seat's own allowance.` : null;
      },
    };
  }

  /** A session over every seat one wallet holds: opened with one signature, ended by its token or by another signature. */
  function sessionRoutes() {
    const app = new Hono();
    const check = async (address: Address, message: string, body: { at: number; signature: string }) => {
      if (Math.abs(now() - body.at) > READ_WINDOW) throw new DeskError(401, "stale", "The signed time is more than five minutes off. Sign again with the current time.");
      try {
        await signed.check(address, message, body.at, body.signature);
      } catch (error) {
        if (error instanceof HttpError) throw new DeskError(error.status, error.code, error.message);
        throw error;
      }
    };

    app.post("/", async (c) => {
      const body = parse(clientSessionBody, await bodyOf(c), "{ wallet, hours, at, nonce, signature }");
      const wallet = getAddress(body.wallet);
      const spend = usdgToUnits(body.spend, "spend");
      await check(wallet, clientSessionMessage(wallet, config.publicUrl, body.hours, spend, body.at, body.nonce), body);
      if (!store.seats.inState("active", "grace").some((h) => h.client === wallet.toLowerCase())) throw new DeskError(404, "no_seat", "This wallet holds no seat on this desk, so a session would read nothing.");
      const opened = clients.open(wallet, body.hours, spend, body.at);
      return c.json({ ...opened, wallet, hours: body.hours, spend: spend.toString() }, 201);
    });

    app.post("/end", (c) => {
      const token = c.req.header(CLIENT_SESSION_HEADER);
      if (!token) throw new DeskError(400, "bad_request", `Send the session to end in the ${CLIENT_SESSION_HEADER} header.`);
      const { hash } = clientHash(token);
      const ended = clients.end(token);
      return c.json({ ended, stopped: ended ? stopQueued(hash) : 0 });
    });

    app.post("/end-all", async (c) => {
      const body = parse(endSessionsBody, await bodyOf(c), "{ wallet, at, signature }");
      const wallet = getAddress(body.wallet);
      await check(wallet, endClientSessionsMessage(wallet, config.publicUrl, body.at), body);
      const ended = clients.endAll(wallet);
      const stopped = ended.reduce((n, hash) => n + stopQueued(hash), 0);
      const reading = store.seats.inState("active", "grace").filter((h) => h.client === wallet.toLowerCase()).reduce((n, h) => n + sessions.endAll(h), 0);
      return c.json({ ended: ended.length, readSessions: reading, stopped });
    });

    return app;
  }

  /** The seat's usage by month, its bills, what is not billed yet, and its credit. */
  function statement(h: HoldingRow) {
    const at = now();
    const periods = store.seats.periods(h.id);
    const months = periods.map((p) => {
      const to = Math.min(at + 1, p.ended_at ?? p.end_at, p.end_at);
      const used = usage.meter(h.agent_id, p.start_at, Math.max(p.start_at, to));
      const caps = usage.caps(h, p, Math.max(p.start_at, Math.min(at, p.end_at - 1)), { all: false });
      const measured = usage.charge(used.cost.model);
      const own = usage.onClientKey(h.agent_id, p.start_at, Math.max(p.start_at, to));
      return {
        taskId: p.task_id,
        start: p.start_at,
        end: p.end_at,
        endedAt: p.ended_at,
        model: {
          turns: used.model.turns,
          inputTokens: used.model.input + used.model.cacheRead + used.model.cacheWrite,
          outputTokens: used.model.output,
          cost: used.cost.model.toString(),
          charge: measured.toString(),
          cap: caps.model.cap.toString(),
          percent: usage.percent(measured + usage.charge(own.cost), caps.model.cap),
          ...(own.turns ? { ownKey: { turns: own.turns, cost: own.cost.toString() } } : {}),
        },
        spend: { items: used.spend.map((s) => ({ ...s, amount: s.amount.toString(), cost: s.cost === null ? null : s.cost.toString() })), cost: used.cost.spend.toString(), charge: caps.spend.used.toString(), cap: caps.spend.cap.toString(), percent: caps.spend.percent },
      };
    });
    const bills = periods.flatMap((p) => {
      const bill = seatBill(store.quotes.get(store.tasks.get(p.task_id)!.quote_id)!);
      return [{ taskId: p.task_id, fee: bill.fee, usage: bill.usage, total: bill.total }];
    });
    const unbilled = usage.meter(h.agent_id, h.billed_through, at + 1);
    const together = h.state === "active" ? usage.across(h.client, at) : null;
    return {
      agentId: h.agent_id,
      client: getAddress(h.client as Address),
      asOf: at,
      markupBps: config.seats.markupBps,
      months,
      bills,
      unbilled: { from: h.billed_through, to: at, cost: (unbilled.cost.model + unbilled.cost.spend).toString(), charge: usage.charge(unbilled.cost.model + unbilled.cost.spend).toString() },
      credit: usage.credit(h.id).toString(),
      allSeats: together ? { used: together.used.toString(), cap: together.cap.toString(), percent: together.percent } : null,
      topups: usage.topups(h.id).map((t) => usage.topupView(t, config.publicUrl)),
      notices: store.seats.notices(h.id).map((n) => ({ at: n.at, text: n.text })),
    };
  }

  /** The statement, with the seat's trading as its holder reads it when the desk trades. */
  async function statementWithTrading(h: HoldingRow) {
    const base = statement(h);
    if (!trading) return base;
    const record = await trading.record(h);
    return { ...base, trading: record.mandate || record.actions.length ? record : null };
  }

  return {
    routes,
    sessionRoutes,
    gate,
    statement,
    statementWithTrading,
    reader,
    fire,
    wiper,

    /**
     * Mail woke the seat: a run of it starts, once per message, while the seat is active and under its caps, for the
     * holding the mail was addressed to. Returns the task, or why it did not run.
     */
    wake(holding: Holding, wake: Wake): { taskId: string } | { refused: string } {
      let h: HoldingRow;
      let period: PeriodRow;
      try {
        ({ holding: h, period } = current(holding.agentId));
        if (h.client !== holding.client.toLowerCase()) return { refused: "The seat changed hands since the mail arrived." };
        admit(h, period);
      } catch (error) {
        if (error instanceof DeskError) {
          log.info("seats: mail did not wake the seat", { seat: holding.agentId, why: error.code });
          return { refused: error.message };
        }
        throw error;
      }
      return { taskId: enqueue(h, period, `mail:${wake.message}`, wakeBrief(wake)).taskId };
    },

    /** The wallet that holds the seat now, for the skill and secret routes: 404 when nobody does, 410 in grace. */
    async seatClient(agentId: string): Promise<Address> {
      return getAddress(current(agentId).holding.client as Address);
    },
  };
}

export type Seats = ReturnType<typeof createSeats>;

const fence = (text: string) => (text.includes("```") ? text.replace(/^```/gm, "\\`\\`\\`") : text);

export function noteMarkdown(name: string, text: string) {
  return `# ${name}\n\n${fence(text).trimEnd()}\n`;
}

export const NOTE_UNREADABLE = "This note's stored copy can no longer be opened. Remove it to clear it; the agent can write it again.";

/** Every note with its text, or text null for one whose sealed file does not open: cut short, or sealed under another key. */
export function readNotes(book: Pick<Notebook, "list" | "read">): { name: string; text: string | null }[] {
  return book.list().map((name) => {
    try {
      return { name, text: book.read(name) ?? "" };
    } catch {
      return { name, text: null };
    }
  });
}

export function notebookMarkdown(agentId: string, client: string, all: readonly { name: string; text: string | null }[], at: number) {
  const notes = all.filter((n): n is { name: string; text: string } => n.text !== null);
  const unreadable = all.filter((n) => n.text === null).map((n) => n.name);
  const left = unreadable.length ? `, and ${unreadable.length} left out because ${unreadable.length === 1 ? "its stored copy" : "their stored copies"} can no longer be opened: ${unreadable.join(", ")}` : "";
  const head = [`# Notebook of seat ${agentId}`, "", `Exported for ${client} on ${new Date(at * 1000).toISOString().slice(0, 10)}. ${plural(notes.length, "note")}${left}.`, ""];
  if (notes.length === 0) return `${(unreadable.length ? head.slice(0, -1) : [...head, "The notebook is empty."]).join("\n")}\n`;
  const contents = notes.map((n) => `- [${n.name}](#${n.name.replace(/[^a-z0-9-]/g, "-")})`);
  const bodies = notes.map((n) => `## ${n.name}\n\n${fence(n.text).trimEnd()}\n`);
  return `${[...head, ...contents, "", ...bodies].join("\n")}`;
}
