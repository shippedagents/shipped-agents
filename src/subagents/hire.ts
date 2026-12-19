import type { Address, Hash, Hex, PrivateKeyAccount } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { partRecordOf } from "../delivery.ts";
import { canonical } from "@shippedcalls/sdk";
import { keysOut } from "../deskkey.ts";
import { PLAIN_NOW, PLAIN_WAYS, type PlainWay } from "./contain.ts";
import type { Line, Step } from "../lines.ts";
import type { Note } from "../log.ts";
import { refundOn, type Refund, type RefundJob } from "../refund.ts";
import type { Runs } from "../runs.ts";
import { assemble, certificateData, layout, outputHash, partData, signManifest, SUBAGENTS_FORMAT, type Manifest, type PartEntry, type PartOutput, type PartRecord, type Work } from "./manifest.ts";
import { partKey, type PartRow, type Parts } from "./table.ts";
import type { Turns } from "./turns.ts";

/** One try at one part: what its run is kept under, and which part it is. */
export interface PartWork {
  part: number;
  tried: number;
  key: string;
}

/** A part that stops without a delivery is taken over once by another subagent. */
export const PART_TRIES = 2;
const RETRY_BASE = 5_000;

export interface HireWork {
  task: { id: string; jobId: string; agentId: string };
  /** The hire's one agent: its wallet certifies each subagent and signs the manifest. */
  agent: Pick<PrivateKeyAccount, "address" | "signTypedData">;
  termsHash: Hash;
  titles: readonly string[];
  deadline: number;
  /** Where the hire's terms bring back the shares of failed parts: what that is worked out from. */
  refund?: RefundJob | null;
}

export interface HireDeps {
  parts: Parts;
  runs: Runs;
  turns: Turns;
  /** Runs one try at a part until it delivers or stops, and returns why it stopped; "aborted" when it can go on later. */
  run: (work: PartWork, signal: AbortSignal) => Promise<string>;
  /** A part's own transcript. */
  transcript: (work: PartWork) => { lines: () => readonly Line[] };
  /** Why a part that stopped cannot be tried again, such as a budget it has used; null when it can. */
  spent: (work: PartWork) => string | null;
  /** When the hire's work ends, in unix seconds: no part waits or works past it. */
  cutoff: number;
  /** The least time a part takes to work and deliver, in seconds: one not begun is not started with less. */
  least: number;
  /** The hire's own record: a line as each part ends. */
  record: { lines: () => readonly Line[]; add: (step: Step) => unknown };
  /** Aborts when the desk stops or the task is no longer at work. */
  signal: AbortSignal;
  /** How often a run that fails on an error is resumed from its checkpoint before that counts as stopping. */
  attempts: number;
  log: Note;
  now: () => number;
  wait?: (ms: number, signal: AbortSignal) => Promise<void>;
}

/** Why a part is not delivered, in its client's words: each completes "This part was not delivered." */
export const PART_WHY = {
  late: "There was too little time left to start it.",
  deadline: "Time ran out before it was finished.",
  spent: "It needed more work than its share of the price covers.",
  paid: "It stopped after it had paid for something, and starting it again could pay twice.",
  failed: "It stopped on an error each time it was tried.",
  stopped: "The subagent stopped before it was finished.",
  declined: "The model declined its brief.",
  unmeasured: "The desk could not measure the work on it, so it was stopped.",
  skill: "A catalog skill it needs did not load.",
} as const;

const pause = (ms: number, signal: AbortSignal) => new Promise<void>((resolve) => {
  if (signal.aborted) return resolve();
  const done = () => {
    clearTimeout(timer);
    signal.removeEventListener("abort", done);
    resolve();
  };
  const timer = setTimeout(done, ms);
  signal.addEventListener("abort", done, { once: true });
});

const workOf = (hire: HireWork): Work => ({ jobId: hire.task.jobId, termsHash: hire.termsHash, parts: hire.titles.length });
export const tryOf = (taskId: string, row: Pick<PartRow, "part" | "try">): PartWork => ({ part: row.part, tried: row.try, key: partKey(taskId, row.part, row.try) });

/**
 * Works every part of a hire at the same time, as far as the desk's turns go, and returns once each has delivered or
 * ended without a delivery, or the signal aborts. No part waits or works past the cutoff, so what was delivered by then
 * is never lost to what was not. Everything is recorded as it happens: a part that delivered is never run again, and one
 * cut short by a restart goes on from its own checkpoint. When one part's record cannot be kept, the others are stopped
 * and waited for before that is thrown, so no part is ever worked twice at once. False when the signal cut it short.
 */
export async function workParts(hire: HireWork, deps: HireDeps): Promise<boolean> {
  const { parts } = deps;
  const { id } = hire.task;
  parts.open(id, hire.titles.length);
  const halt = new AbortController();
  const signal = AbortSignal.any([deps.signal, halt.signal]);
  // A failure the desk cannot work past stops every part. An outage of the desk's model keys stops none: each part goes on
  // until it meets the outage itself, so none is cut off mid-work, and each keeps its try and the time it waits.
  const ended = await Promise.allSettled(parts.rows(id).map((row) => workPart(hire, row.part, { ...deps, signal }).catch((error: unknown) => {
    if (!keysOut(error)) halt.abort();
    throw error;
  })));
  const failed = ended.flatMap((e) => (e.status === "rejected" ? [e.reason as unknown] : []));
  const broken = failed.find((reason) => !keysOut(reason)) ?? failed[0];
  if (broken !== undefined) throw broken;
  for (const row of parts.rows(id)) if (row.state === "working") parts.waiting(id, row.part);
  return !deps.signal.aborted;
}

async function workPart(hire: HireWork, part: number, deps: HireDeps): Promise<void> {
  const { parts, runs, turns, signal, log, now, cutoff, wait = pause } = deps;
  const { id } = hire.task;
  const late = () => cutoff - now() < deps.least;
  let errors = 0;
  while (!signal.aborted) {
    const row = parts.row(id, part);
    if (row.state === "delivered" || row.state === "not_delivered") return note(entryOf(row, null), deps);
    const work = tryOf(id, row);
    if (runs.delivery(work.key)) {
      await sign(hire, work, deps);
      continue;
    }
    const begun = runs.load(work.key) !== null;
    const over = AbortSignal.timeout(Math.max(0, cutoff - (begun ? 0 : deps.least) - now()) * 1_000);
    const release = await turns.take(id, hire.deadline, AbortSignal.any([signal, over]));
    if (!release) {
      if (!signal.aborted) parts.notDelivered(id, part, begun ? PART_WHY.deadline : PART_WHY.late, now());
      continue;
    }
    let why: string;
    try {
      if (!begun && late()) {
        parts.notDelivered(id, part, PART_WHY.late, now());
        continue;
      }
      await parts.subagent(id, part, (subagent) => certify(hire, part, subagent));
      parts.working(id, part, now());
      why = await deps.run(work, signal);
      if (why === "aborted") return;
      if (runs.delivery(work.key)) continue;
      errors = 0;
    } catch (error) {
      // No model key of the desk's can be used: the part waits with the whole hire, losing neither a try nor its time.
      if (keysOut(error)) {
        const saved = runs.load(work.key);
        if (saved && saved.heldAt === undefined) runs.save(work.key, { ...saved, heldAt: now() });
        throw error;
      }
      log(`task ${id}: part ${part}: ${(error as Error).message.slice(0, 300)}`, "warn");
      why = PART_WHY.failed;
      errors++;
    } finally {
      release();
    }
    if (errors > 0 && errors < deps.attempts) {
      await wait(RETRY_BASE * 2 ** (errors - 1), signal);
      continue;
    }
    errors = 0;
    if (work.tried < PART_TRIES && !late() && deps.spent(work) === null) {
      log(`task ${id}: part ${part} stopped, and another subagent takes it over: ${why}`, "warn");
      parts.again(id, part);
    } else {
      log(`task ${id}: part ${part} was not delivered: ${why}`, "warn");
      parts.notDelivered(id, part, why, now());
    }
  }
}

const certify = (hire: HireWork, part: number, subagent: Address): Promise<Hex> => hire.agent.signTypedData(certificateData(workOf(hire), part, subagent));

/** The part's subagent signs what it delivered and the head of its transcript. */
async function sign(hire: HireWork, work: PartWork, { parts, runs, transcript, now }: HireDeps) {
  const { id } = hire.task;
  const account = await parts.subagent(id, work.part, (subagent) => certify(hire, work.part, subagent));
  const record = partRecordOf(transcript(work).lines());
  const output = outputHash(runs.delivery(work.key)!.delivery);
  parts.delivered(id, work.part, { output, signature: await account.signTypedData(partData(workOf(hire), work.part, output, record.transcript)), record }, now());
}

/** A part worked again on a revision note, as the new manifest lists it: certified and signed with a key made for this delivery. */
export async function revised(hire: HireWork, work: PartWork, output: PartOutput, lines: readonly Line[], ways: readonly PlainWay[] = PLAIN_WAYS): Promise<PartEntry> {
  const account = privateKeyToAccount(generatePrivateKey());
  const record = partRecordOf(lines);
  const hash = outputHash(output);
  return {
    part: work.part,
    tries: work.tried,
    state: "delivered",
    subagent: account.address,
    certificate: await certify(hire, work.part, account.address),
    output: hash,
    signature: await account.signTypedData(partData(workOf(hire), work.part, hash, record.transcript)),
    record,
    stuck: output.stuck.length,
    plain: plainOf(output, ways),
  };
}

/** A part that ended, as the manifest lists it, with what it delivered for one that did. */
export const entryOf = (row: PartRow, output: PartOutput | null): PartEntry =>
  row.state === "delivered"
    ? { part: row.part, tries: row.try, state: "delivered", subagent: row.subagent as Address, certificate: row.certificate as Hex, output: row.output as Hash, signature: row.signature as Hex, record: JSON.parse(row.record!) as PartRecord, stuck: output?.stuck.length ?? 0, plain: output ? plainOf(output) : PLAIN_NOW.name }
    : { part: row.part, tries: row.try, state: "not_delivered", why: row.why ?? "" };

/** The hire's own record gets one line for each part as it ends, whatever restarts came between. */
export function note(entry: PartEntry, { record }: Pick<HireDeps, "record">) {
  const transcript = entry.state === "delivered" ? entry.record.transcript : undefined;
  if (record.lines().some((l) => l.type === "part" && l.part === entry.part && l.transcript === transcript)) return;
  record.add({ type: "part", part: entry.part, state: entry.state, tries: entry.tries, ...(entry.state === "delivered" ? { subagent: entry.subagent, transcript, lines: entry.record.lines } : { why: entry.why }) });
}

/**
 * The way a part's text was made plain: the newest that leaves it as it is. A desk that changed its way since names the
 * one the part was made under, or a later one it meets as well.
 */
export function plainOf(output: PartOutput, ways: readonly PlainWay[] = PLAIN_WAYS): string {
  return ways.findLast((w) => canonical(w.plain(output)) === canonical(output))?.name ?? PLAIN_NOW.name;
}

/**
 * The hire's one report, from what each part delivered: the sections in order, where each stands, and the manifest the
 * agent signs over them. Where its terms bring back the shares of failed parts, it also says what comes back on an
 * acceptance of this delivery, with the agent's signed order for it.
 */
export async function reportOf(hire: HireWork, entries: readonly PartEntry[], outputs: readonly (PartOutput | null)[], delivery = 1): Promise<{ summary: string; body: string; stuck: string[]; parts: ReturnType<typeof layout>; subagents: Manifest; refund?: Refund | null }> {
  const { refund } = hire;
  const list = entries.map((e, i) => ({ title: hire.titles[i]!, output: outputs[i] ?? null, ...(refund ? { amount: refund.shares[i]! } : {}), ...(e.state === "delivered" ? { subagent: e.subagent } : { why: e.why }) }));
  const manifest = await signManifest(hire.agent, { format: SUBAGENTS_FORMAT, jobId: hire.task.jobId, agentId: hire.task.agentId, agentWallet: hire.agent.address, termsHash: hire.termsHash, parts: [...entries] });
  const failed = entries.flatMap((e) => (e.state === "not_delivered" ? [e.part] : []));
  return { ...assemble(list), parts: layout(list), subagents: manifest, ...(refund ? { refund: await refundOn(hire.agent, refund, failed, delivery) } : {}) };
}
