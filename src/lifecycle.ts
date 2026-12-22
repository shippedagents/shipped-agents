import { randomUUID } from "node:crypto";
import { lstatSync } from "node:fs";
import { join } from "node:path";
import { BaseError, ContractFunctionRevertedError, getAddress, type Address, type PublicClient } from "viem";
import type { SeatSettings } from "./config.ts";
import { DeskError } from "./errors.ts";
import { spending } from "./gas.ts";
import { silent, type Logger } from "./log.ts";
import { keyWait, type ClientKeyError, type ModelKeys } from "./modelkeys.ts";

/** Why a message last stopped for the client's key, as its holder reads it. */
const stopOf = (why: ClientKeyError["why"] | null) => (why === "missing" ? ("lost" as const) : why);
import { plural } from "./plural.ts";
import { privateHire, seatBill, termsOf as termsOfRow } from "./quote.ts";
import type { RegistryReader } from "./registry.ts";
import type { Till } from "./settlement.ts";
import { notebookRoot, type Notebook } from "./notes.ts";
import type { Runs } from "./runs.ts";
import { filesUnder, shred } from "./seal.ts";
import type { SeatSkills } from "./skills/seat.ts";
import { seatFolder, uploads } from "./skills/load.ts";
import type { HoldingRow, HoldingState, PeriodRow, Store, TaskRow } from "./store.ts";
import type { SeatUsage } from "./usage.ts";
import type { Mail } from "./email.ts";
import type { Vault } from "./secrets.ts";

/**
 * A seat's life, from the agent being offered to it being offered again. The agent's status in `agents` says only
 * whether it can be offered (idle), is held back (reserved), is working for a client (active) or is retired; the
 * holding below says where the seat is.
 *
 *   offered    agent idle, no holding. A quote names it; paying takes it (agent reserved) before the payment settles.
 *   active     the first paid month's engagement is on chain. Messages, schedules and mail wake the agent. A renewal
 *              paid before the end opens an engagement that starts at the current end, so the months join without a
 *              gap or an overlap.
 *   grace      the last paid month ended with no next one. New messages are refused and schedules pause, the data is
 *              kept and the client can still renew: a renewal paid now starts when it is recorded, and the time in
 *              between is on the record as a gap. After SA_SEAT_GRACE the seat is released.
 *   releasing  over. The notebook, thread memory, mail, skills, secrets and message contents are wiped, each wipe is
 *              checked on disk and in sqlite, open engagements are ended on chain, and only then is the agent offered
 *              again. A wipe that fails is retried and the agent is never offered meanwhile.
 *   released   the agent is idle again, or stays retired.
 *
 * An operator can end a seat early. Every month it holds is cut at that moment (a month that has not started is cut
 * at its start), its engagements end on chain, and the seat goes to grace so the client can take its data, or straight
 * to release. Money follows the months: a month's fee stays in the till and moves to revenue as the month passes, in
 * arrears every SA_SEAT_RELEASE_EVERY; past usage billed with it moves when the month opens. A month cut short
 * releases the fee for the time it ran, to the second, and the rest goes back to the payer, rounded in the payer's
 * favour.
 *
 * Every step is recorded before the next one starts and reads the chain before it writes to it, so a restart anywhere
 * picks up where it stopped.
 */

export const MOVES = {
  active: ["active", "grace", "releasing"],
  grace: ["active", "releasing"],
  releasing: ["released"],
  released: [],
} as const satisfies Record<HoldingState, readonly HoldingState[]>;

/** What a release clears, one part at a time. */
export interface Wiper {
  name: string;
  wipe: (scope: WipeScope) => void | Promise<void>;
  /** What is still there, one line per thing; empty once the part is clean. */
  left: (scope: WipeScope) => string[] | Promise<string[]>;
}

export interface WipeScope {
  agentId: string;
  holding: HoldingRow;
  /** The holding's messages, scheduled and mail-woken work included. */
  tasks: string[];
}

export interface WipeReport {
  at: number;
  parts: { name: string; left: string[] }[];
  clean: boolean;
}

/** Whether a seat month runs on its client's own model key, as its terms say. */
export function ownKeyMonth(store: Store, period: Pick<PeriodRow, "task_id">): boolean {
  const task = store.tasks.get(period.task_id);
  const row = task ? store.quotes.get(task.quote_id) : undefined;
  return row ? termsOfRow(row).model !== undefined : false;
}

const BACKOFF = [60, 300, 900, 3_600];
/** A seat an operator ended, or whose agent is retiring, takes no renewal. */
export const closed = (h: HoldingRow) => h.ended_by === "operator" || h.retire === 1;
const day = (unix: number) => new Date(unix * 1000).toISOString().slice(0, 10);
const stillRunning = (n: number) => (n === 1 ? "A message is still running" : `${n} messages are still running`);

/**
 * The parts every release wipes that live in this desk's own files and tables, each through the module that owns it.
 * Thread memory joins from the worker.
 */
export function deskWipers({ store, dataDir, skills, vault, runs, notebook, mail = null, modelKeys = null }: { store: Store; dataDir: string; skills: SeatSkills; vault: Vault; runs: Pick<Runs, "forget" | "remembered">; notebook: (agentId: string) => Notebook; mail?: Pick<Mail, "wipe" | "held"> | null; modelKeys?: Pick<ModelKeys, "drop" | "held"> | null }): Wiper[] {
  const notes = (agentId: string) => notebookRoot(dataDir, `seat-${agentId}`);
  const transcripts = (ids: readonly string[]) => ids.map((id) => join(dataDir, "transcripts", `${id}.jsonl`));
  return [
    {
      name: "notebook",
      wipe: ({ agentId }) => void notebook(agentId).wipe(),
      left: ({ agentId }) => filesUnder(notes(agentId)).map((f) => `note file ${f}`),
    },
    {
      name: "skills",
      wipe: ({ agentId }) => void skills.release(agentId),
      left: ({ agentId }) => [
        ...filesUnder(seatFolder(dataDir, agentId)).map((f) => `skill file ${f}`),
        ...uploads(dataDir, agentId).map((name) => `uploaded skill ${name}`),
        ...skills.list(agentId).catalog.map((c) => `catalog pick ${c.name}`),
      ],
    },
    {
      name: "secrets",
      wipe: ({ agentId }) => void vault.wipeSeat(agentId),
      left: ({ agentId }) => [...vault.list(agentId).map((s) => `secret ${s.skill}/${s.name}`), ...filesUnder(join(dataDir, "secrets", agentId)).map((f) => `secret file ${f}`)],
    },
    ...(modelKeys
      ? [
          {
            name: "model key",
            wipe: ({ agentId }: WipeScope) => void modelKeys.drop({ kind: "seat", id: agentId }, true),
            left: ({ agentId }: WipeScope) => (modelKeys.held("seat").includes(agentId) ? ["the client's model key"] : []),
          },
        ]
      : []),
    ...(mail
      ? [
          {
            name: "mail",
            wipe: ({ holding }: WipeScope) => void mail.wipe({ agentId: holding.agent_id, client: holding.client }),
            left: ({ holding }: WipeScope) => {
              const held = mail.held({ agentId: holding.agent_id, client: holding.client });
              return [...(held.messages ? [`${held.messages} mail messages`] : []), ...(held.contacts ? [`${held.contacts} mail contacts`] : [])];
            },
          },
        ]
      : []),
    {
      name: "messages",
      wipe: ({ tasks }) => {
        store.tasks.forget(tasks);
        runs.forget(tasks);
        for (const file of transcripts(tasks)) shred(file);
      },
      left: ({ tasks }) => {
        const remembered = store.tasks.remembered(tasks);
        const checkpoints = runs.remembered(tasks);
        return [
          ...(remembered ? [`${plural(remembered, "message")} with ${remembered === 1 ? "its" : "their"} text or results`] : []),
          ...(checkpoints ? [`${checkpoints} run checkpoints, deliveries or evidence`] : []),
          ...transcripts(tasks).filter((f) => lstatSync(f, { throwIfNoEntry: false })).map((f) => `transcript ${f}`),
        ];
      },
    },
  ];
}

const revertName = (error: unknown) => {
  const revert = error instanceof BaseError ? (error.walk((e) => e instanceof ContractFunctionRevertedError) as ContractFunctionRevertedError | null) : null;
  return revert?.data?.errorName ?? (/AlreadyEnded/.test(String((error as Error)?.message)) ? "AlreadyEnded" : null);
};

export interface HoldingsDeps {
  store: Store;
  till: Till;
  usage: SeatUsage;
  settings: SeatSettings;
  reads: Pick<PublicClient, "getBlock">;
  reader: Pick<RegistryReader, "engagement">;
  /** Ends an engagement on chain from the desk, the provider. */
  endEngagement: (id: bigint) => Promise<unknown>;
  skills?: Pick<SeatSkills, "adopt" | "select"> & { loadStaged?: (agentId: string, quoteId: string) => void };
  /** A seat month quoted with the client's model key: the seat takes the key once the month is recorded. */
  modelKeys?: Pick<ModelKeys, "adopt" | "info" | "gone" | "stopOf"> | null;
  wipers: readonly Wiper[];
  log?: Logger;
  now?: () => number;
}

export function openHoldings({ store, till, usage, settings, reads, reader, endEngagement, skills, modelKeys = null, wipers, log = silent, now = () => Math.floor(Date.now() / 1000) }: HoldingsDeps) {
  const termsOf = (task: TaskRow) => termsOfRow(store.quotes.get(task.quote_id)!);
  const busy = new Set<string>();

  /** Keeps the agent's status in line with its holding. A retired agent stays retired. */
  function status(agentId: string, to: "active" | "reserved" | "idle") {
    const row = store.agents.get(agentId);
    if (!row || row.status === "retired" || row.status === to) return;
    if (to === "idle") store.agents.swap(agentId, "reserved", "idle");
    else store.agents.setStatus(agentId, to);
  }

  function move(h: HoldingRow, to: HoldingState, patch: Parameters<Store["seats"]["set"]>[1] = {}) {
    if (!(MOVES[h.state] as readonly HoldingState[]).includes(to)) throw new Error(`Holding ${h.id} cannot move from ${h.state} to ${to}.`);
    return store.seats.set(h.id, { ...patch, state: to }, h.state);
  }

  const periodTasks = (h: HoldingRow) => store.seats.periods(h.id).map((p) => ({ period: p, task: store.tasks.get(p.task_id)! }));
  const messages = (h: HoldingRow) => store.tasks.page({ parents: store.seats.periods(h.id).map((p) => p.task_id), limit: 100_000 }).map((t) => t.id);
  const live = (h: HoldingRow) => store.tasks.page({ parents: store.seats.periods(h.id).map((p) => p.task_id), limit: 100_000 }).filter((t) => t.state === "working");

  /** The month that covers `at`, if it has not been cut. */
  const covering = (h: HoldingRow, at: number) => store.seats.periods(h.id).find((p) => p.start_at <= at && at < p.end_at && p.ended_at === null) ?? null;
  /** Paid months that start after `at` and have not been cut: the renewals a client can still take back. */
  const ahead = (h: HoldingRow, at: number) => store.seats.periods(h.id).filter((p) => p.start_at > at && p.ended_at === null);

  /**
   * A seat month's engagement is on chain: the holding starts, or a renewal joins it. Runs in one transaction with the
   * task's move to working. Returns why the month cannot join, when it cannot: the caller refunds it.
   */
  function opened(task: TaskRow, engagement: { start: bigint; end: bigint }): string | null {
    const terms = termsOf(task);
    const start = Number(engagement.start);
    const end = Number(engagement.end);
    const bill = seatBill(store.quotes.get(task.quote_id)!);
    const at = now();
    const existing = store.seats.live(task.agent_id);
    if (existing && existing.client !== task.client.toLowerCase()) return "Another client holds this seat.";
    if (existing && (existing.state === "releasing" || existing.ended_by === "operator" || existing.retire)) return "The seat ended before this month could start.";
    if (!existing && terms.renews) return "The seat this renews was released before the renewal was recorded.";
    let holding = existing;
    if (!holding) {
      const id = randomUUID();
      store.seats.add({ id, agent_id: task.agent_id, client: task.client, opened_at: start, ends_at: end, billed_through: start });
      holding = store.seats.get(id)!;
    } else {
      store.seats.set(holding.id, { ends_at: Math.max(holding.ends_at, end), ...(holding.state === "grace" && start <= at ? { state: "active", grace_until: null, ended_by: null } : {}) });
    }
    store.seats.addPeriod({ task_id: task.id, holding_id: holding.id, agent_id: task.agent_id, start_at: start, end_at: end, fee: bill.fee, usage: bill.usage?.due ?? "0" });
    usage.billed(store.seats.get(holding.id)!, bill);
    if (store.seats.get(holding.id)!.state === "active") status(task.agent_id, "active");
    if (skills && terms.skills.length) {
      // Each catalog skill loads at the version the quote named; quotes from before versions were named carry ids alone.
      const picks = terms.catalog ?? terms.skills;
      if (!existing) skills.adopt(task.agent_id, picks);
      else for (const pick of picks) {
        const name = typeof pick === "string" ? pick : pick.id;
        try {
          skills.select(task.agent_id, name, typeof pick === "string" ? undefined : pick);
        } catch (error) {
          log.warn("seats: a renewal's catalog pick was not added", { agent: task.agent_id, skill: name, error });
        }
      }
    }
    // The seat's own skills staged against this quote load now that the seat is recorded, and its model key moves in.
    skills?.loadStaged?.(task.agent_id, task.quote_id);
    modelKeys?.adopt(task.agent_id, task.quote_id);
    return null;
  }

  async function chainNow() {
    return Number((await reads.getBlock({ blockTag: "latest" })).timestamp);
  }

  /**
   * Ends the month's engagement on chain if it is still open. True once the chain shows it ended, or once this seat is
   * out of a team's engagement that its other seats still work under.
   */
  async function endOnChain(task: TaskRow): Promise<boolean> {
    if (!task.engagement_id || task.engagement_ended_at) return true;
    if (store.tasks.engagementShared(task)) {
      store.tasks.update(task.id, { engagement_ended_at: now() });
      return true;
    }
    const engagement = await reader.engagement(BigInt(task.engagement_id));
    if (engagement.end === 0n || Number(engagement.end) > (await chainNow())) {
      try {
        await spending({ purpose: "engagement", taskId: task.id, agentId: task.agent_id }, () => endEngagement(BigInt(task.engagement_id!)));
      } catch (error) {
        if (revertName(error) !== "AlreadyEnded") throw error;
      }
    }
    store.tasks.update(task.id, { engagement_ended_at: now() });
    return true;
  }

  /** Every month of the holding that has run out is delivered; its engagement ended by itself on chain. */
  function closeMonths(h: HoldingRow, at: number) {
    for (const { period, task } of periodTasks(h)) {
      if (task.state === "working" && period.end_at <= at) store.tasks.move(task.id, "working", "delivered");
    }
  }

  async function expire(h: HoldingRow, at: number) {
    closeMonths(h, at);
    if (h.state === "active" && at >= h.ends_at) {
      store.tx(() => {
        if (move(h, "grace", { grace_until: h.ends_at + settings.grace, ended_by: h.ended_by ?? "expiry" })) status(h.agent_id, "reserved");
      });
      log.info("seats: month over, in grace", { agent: h.agent_id, until: h.ends_at + settings.grace });
      return;
    }
    if (h.state === "grace" && at >= (h.grace_until ?? 0)) {
      const paying = store.tasks.forAgent(h.agent_id).some((t) => t.product === "seat" && t.parent === null && (t.state === "paying" || t.state === "opening"));
      if (paying) return;
      store.tx(() => {
        if (move(h, "releasing")) store.quotes.expireFor(h.agent_id);
      });
      log.info("seats: grace over, releasing", { agent: h.agent_id });
    }
  }

  /** Runs every wiper and checks each one. Nothing is changed on chain or in the holding's state here. */
  async function wipe(h: HoldingRow): Promise<WipeReport> {
    const scope: WipeScope = { agentId: h.agent_id, holding: h, tasks: messages(h) };
    const parts: WipeReport["parts"] = [];
    for (const wiper of wipers) {
      try {
        await wiper.wipe(scope);
        parts.push({ name: wiper.name, left: await wiper.left(scope) });
      } catch (error) {
        parts.push({ name: wiper.name, left: [`the wipe failed: ${(error as Error).message.slice(0, 200)}`] });
      }
    }
    return { at: now(), parts, clean: parts.every((p) => p.left.length === 0) };
  }

  async function release(h: HoldingRow) {
    const at = now();
    const retry = (why: string) => {
      const attempts = h.wipe_attempts + 1;
      store.seats.set(h.id, { wipe_attempts: attempts, wipe_error: why.slice(0, 500), wipe_next: at + BACKOFF[Math.min(attempts - 1, BACKOFF.length - 1)]! });
      log.warn("seats: release not done; the agent stays held back", { agent: h.agent_id, attempts, why });
    };
    const running = live(h);
    if (running.length) return retry(`${stillRunning(running.length)}.`);
    usage.close(h, at);
    const report = await wipe(h);
    if (!report.clean) return retry(report.parts.filter((p) => p.left.length).map((p) => `${p.name}: ${p.left.slice(0, 3).join(", ")}`).join("; "));
    try {
      for (const { task } of periodTasks(h)) await endOnChain(store.tasks.get(task.id)!);
    } catch (error) {
      return retry(`An engagement could not be ended on chain: ${(error as Error).message.slice(0, 200)}`);
    }
    store.tx(() => {
      for (const { task } of periodTasks(h)) if (task.state === "working") store.tasks.move(task.id, "working", "delivered");
      if (!move(h, "released", { released_at: at, wipe_error: null })) return;
      status(h.agent_id, "idle");
    });
    log.info("seats: released and wiped; the agent is offered again", { agent: h.agent_id, parts: report.parts.map((p) => p.name) });
  }

  /** Moves each month's payment one step toward what it has earned by now (`plan`). */
  function settle(at: number) {
    for (const period of store.seats.unsettled()) {
      const payment = till.forTask(period.task_id).at(-1);
      if (!payment || payment.state === "pending") continue;
      if (payment.state !== "held") {
        store.seats.settle(period.task_id);
        continue;
      }
      const { release, final } = plan(period, at);
      try {
        till.toward(period.task_id, release, final, final ? "The seat month is over." : "The seat month so far.");
      } catch (error) {
        log.warn("seats: till movement will be retried", { task: period.task_id, error });
      }
    }
  }

  /**
   * How much of a month's payment is earned at `at`: the past usage billed with it at once, and the fee for the time
   * the month has run, in steps of SA_SEAT_RELEASE_EVERY until it closes. Once it closes, the rest is refunded.
   */
  function plan(period: PeriodRow, at: number): { release: bigint; final: boolean } {
    const fee = BigInt(period.fee);
    const usage = BigInt(period.usage);
    const length = BigInt(period.end_at - period.start_at);
    const stop = Math.min(period.end_at, period.ended_at ?? Infinity);
    const final = period.ended_at !== null || at >= period.end_at;
    const ran = Math.max(0, Math.min(at, stop) - period.start_at);
    const counted = final ? ran : Math.floor(ran / settings.releaseEvery) * settings.releaseEvery;
    return { release: usage + (length > 0n ? (fee * BigInt(counted)) / length : fee), final };
  }

  /** Cuts every month of the holding still to run at `at`, as an early end or a cancelled renewal does. */
  function cut(h: HoldingRow, at: number, which: (p: PeriodRow) => boolean, why: string) {
    const cutTasks: TaskRow[] = [];
    for (const { period, task } of periodTasks(h)) {
      if (period.ended_at !== null || period.end_at <= at || !which(period)) continue;
      store.seats.cut(period.task_id, Math.max(at, period.start_at));
      if (task.state === "working") store.tasks.move(task.id, "working", "ended", { error: why });
      cutTasks.push(task);
    }
    return cutTasks;
  }

  async function endAll(tasks: TaskRow[]) {
    for (const task of tasks) await endOnChain(store.tasks.get(task.id)!).catch((error: Error) => log.warn("seats: engagement not ended yet; the release retries", { task: task.id, error }));
  }

  const holdingOf = (agentId: string) => {
    const h = store.seats.live(agentId);
    if (!h) throw new DeskError(404, "no_seat", "No client holds that seat.");
    return h;
  };

  /** Throws why the seat's data cannot be deleted right now. */
  function wipeable(agentId: string): HoldingRow {
    const h = holdingOf(agentId);
    if (h.state !== "active" && h.state !== "grace") throw new DeskError(410, "seat_released", "This seat has ended and its data is being wiped.");
    const running = live(h);
    if (running.length) throw new DeskError(409, "busy", `${stillRunning(running.length)}. Delete the data once ${running.length === 1 ? "it finishes" : "they finish"}.`, 60);
    if (busy.has(h.id)) throw new DeskError(409, "busy", "A wipe is already running. Try again in a minute.", 60);
    return h;
  }

  return {
    opened,
    plan,
    covering,
    live: (agentId: string) => store.seats.live(agentId) ?? null,

    /** The holding and month a message goes to now. Throws what the client can do when the seat is not active. */
    current(agentId: string, at = now()): { holding: HoldingRow; period: PeriodRow } {
      const h = store.seats.live(agentId);
      if (!h) throw new DeskError(404, "no_seat", "No active seat has that id.");
      if (h.state === "grace" && closed(h)) throw new DeskError(410, "seat_ended", `This seat was ended early on ${day(h.ends_at)} and cannot be renewed. Its data is kept until ${day(h.grace_until ?? h.ends_at)}, then wiped. To continue, take a new seat.`);
      if (h.state === "grace") throw new DeskError(410, "seat_ended", `This seat's month ended on ${day(h.ends_at)}, so it takes no new messages. Your data is kept until ${day(h.grace_until ?? h.ends_at)}. To continue, ask for a renewal quote with product "seat" and agentId ${agentId}.`);
      if (h.state !== "active") throw new DeskError(410, "seat_released", "This seat has ended and is being released.");
      const period = covering(h, at);
      if (!period) throw new DeskError(409, "not_started", `This seat's next month starts on ${day(store.seats.periods(h.id).find((p) => p.start_at > at)?.start_at ?? h.ends_at)}.`);
      return { holding: h, period };
    },

    /** One pass: months that ran out, grace that ended, releases due, and the till following the months. */
    async tick() {
      const at = now();
      for (const h of store.seats.inState("active", "grace")) {
        if (busy.has(h.id)) continue;
        await expire(h, at).catch((error: Error) => log.error("seats: expiry step failed", { holding: h.id, error }));
      }
      for (const h of store.seats.inState("releasing")) {
        if (busy.has(h.id) || h.wipe_next > at) continue;
        busy.add(h.id);
        try {
          await release(store.seats.get(h.id)!);
        } catch (error) {
          log.error("seats: release step failed", { holding: h.id, error });
        } finally {
          busy.delete(h.id);
        }
      }
      settle(at);
      usage.settle();
    },

    /**
     * An operator ends a seat now. Its months are cut, so the till releases the fee for the time used and refunds the
     * rest; its engagements end on chain. With `grace`, the client keeps reading its data until the grace period ends;
     * without, the release starts at once. `retire` keeps the agent from being offered again after it. A seat already
     * in grace has no month left to cut: with `grace` it keeps the day its data is wiped and takes no renewal.
     */
    async end(agentId: string, { reason, grace = true, retire = false }: { reason: string; grace?: boolean; retire?: boolean }) {
      const h = holdingOf(agentId);
      if (h.state === "releasing") throw new DeskError(409, "releasing", "This seat is already being released.");
      const at = now();
      const message = `The seat was ended early on ${day(at)}: ${reason} The unused part of its payment goes back to the wallet that paid.`;
      const cutTasks = store.tx(() => {
        const tasks = cut(h, at, () => true, message);
        // Its messages stop with it: the worker ends a run whose task is no longer working.
        for (const task of live(h)) store.tasks.move(task.id, "working", "failed", { error: message });
        const ending = { ended_by: "operator" as const, reason, retire: retire ? 1 : h.retire };
        if (grace && h.state === "grace") store.seats.set(h.id, ending, "grace");
        else move(h, grace ? "grace" : "releasing", { ends_at: Math.min(h.ends_at, at), grace_until: grace ? at + settings.grace : null, ...ending });
        store.quotes.expireFor(agentId);
        status(agentId, "reserved");
        return tasks;
      });
      await endAll(cutTasks);
      settle(at);
      log.info("seats: ended early by an operator", { agent: agentId, reason, grace });
      return store.seats.get(h.id)!;
    },

    /**
     * The client takes back a renewal it paid for a month that has not started: the month is cut at its start and its
     * fee goes back in full (the past usage it paid for stays paid), and the seat ends with the month it is in. Nothing
     * renews by itself, so without such a month there is nothing to take back.
     */
    async cancelRenewal(agentId: string) {
      const h = holdingOf(agentId);
      if (h.state !== "active" && h.state !== "grace") throw new DeskError(410, "seat_released", "This seat has ended and is being released.");
      const at = now();
      if (store.tasks.forAgent(agentId).some((t) => t.product === "seat" && t.parent === null && (t.state === "paying" || t.state === "opening"))) throw new DeskError(409, "busy", "A renewal of this seat is being recorded. Try again in a minute.", 60);
      if (!ahead(h, at).length) throw new DeskError(409, "no_renewal", "This seat has no paid renewal to take back. Nothing renews by itself: a seat continues only when you pay a renewal quote.");
      const cutTasks = store.tx(() => {
        const tasks = cut(h, at, (p) => p.start_at > at, "Renewal cancelled by the client before the month started.");
        const kept = store.seats.periods(h.id).filter((p) => p.ended_at === null).reduce((end, p) => Math.max(end, p.end_at), h.opened_at);
        store.seats.set(h.id, { ends_at: Math.min(h.ends_at, Math.max(kept, at)) });
        return tasks;
      });
      await endAll(cutTasks);
      settle(at);
      return { holding: store.seats.get(h.id)!, refunded: cutTasks.map((t) => t.id) };
    },

    wipeable,

    /** The client deletes the seat's data now. The seat keeps running, empty, until its month ends. */
    async wipeNow(agentId: string): Promise<WipeReport> {
      const h = wipeable(agentId);
      busy.add(h.id);
      try {
        return await wipe(h);
      } finally {
        busy.delete(h.id);
      }
    },

    /** Operator: try a stuck release again now. */
    async retryRelease(agentId: string) {
      const h = holdingOf(agentId);
      if (h.state !== "releasing") throw new DeskError(409, "not_releasing", `This seat is ${h.state}, not being released.`);
      store.seats.set(h.id, { wipe_next: 0 });
      busy.add(h.id);
      try {
        await release(store.seats.get(h.id)!);
      } finally {
        busy.delete(h.id);
      }
      return store.seats.get(h.id)!;
    },

    /** What the client sees about its seat. */
    view(h: HoldingRow, inbox: string | null) {
      const at = now();
      const current = covering(h, at);
      const periods = store.seats.periods(h.id).map((p) => {
        const task = store.tasks.get(p.task_id)!;
        const payment = till.forTask(p.task_id).at(-1);
        return {
          taskId: p.task_id,
          engagementId: task.engagement_id,
          start: p.start_at,
          end: p.end_at,
          endedAt: p.ended_at,
          fee: p.fee,
          usage: p.usage,
          paid: payment?.amount ?? null,
          released: payment?.released ?? "0",
          refunded: payment?.refunded ?? "0",
        };
      });
      const caps = current && h.state === "active" ? usage.caps(h, current, at) : null;
      const month = current ?? store.seats.periods(h.id).at(-1) ?? null;
      const own = month ? usage.monthCaps(month) : null;
      const wallet = usage.walletCap(h.client);
      // Shown while this month or a paid one after it runs on the client's key: when the key was stored and last checked.
      const keyed = [...(current ? [current] : []), ...ahead(h, at)].some((p) => ownKeyMonth(store, p));
      const key = keyed ? (modelKeys?.info({ kind: "seat", id: h.agent_id }) ?? null) : null;
      return {
        agentId: h.agent_id,
        client: getAddress(h.client as Address),
        state: h.state,
        since: h.opened_at,
        endsAt: h.ends_at,
        graceUntil: h.grace_until,
        renews: ahead(h, at).length > 0,
        endedBy: h.ended_by,
        inbox,
        periods,
        usage: caps ? { model: { used: caps.model.used.toString(), cap: caps.model.cap.toString(), percent: caps.model.percent }, spend: { used: caps.spend.used.toString(), cap: caps.spend.cap.toString(), percent: caps.spend.percent }, allSeats: caps.allSeats ? { used: caps.allSeats.used.toString(), cap: caps.allSeats.cap.toString(), percent: caps.allSeats.percent } : null, reached: caps.reached } : null,
        credit: usage.credit(h.id).toString(),
        caps: own ? { model: own.model.toString(), spend: own.spend.toString(), allSeats: wallet === null ? null : wallet.toString() } : null,
        ...(keyed ? { modelKey: { month: current && ownKeyMonth(store, current) ? ("own" as const) : ("desk" as const), storedAt: key?.storedAt ?? null, checkedAt: key?.checkedAt ?? null, waitsUntil: key ? null : keyWait(modelKeys?.gone({ kind: "seat", id: h.agent_id }) ?? null, Infinity, at), stopped: stopOf(modelKeys?.stopOf({ kind: "seat", id: h.agent_id }) ?? null) } } : {}),
        notices: store.seats.notices(h.id).map((n) => ({ at: n.at, text: n.text })),
        grokQa: month ? privateHire(termsOf(store.tasks.get(month.task_id)!)) : false,
        next: h.state === "grace" && closed(h) ? `This seat was ended early and cannot be renewed. Take what you need from it before ${day(h.grace_until ?? h.ends_at)}, when its data is wiped.` : h.state === "grace" ? `Renew before ${day(h.grace_until ?? h.ends_at)} to keep this seat and its data.` : h.state === "active" && h.ends_at - at <= settings.renewWindow ? `This month ends on ${day(h.ends_at)}. Ask for a renewal quote with product "seat" and agentId ${h.agent_id}.` : null,
      };
    },
  };
}

export type Holdings = ReturnType<typeof openHoldings>;
