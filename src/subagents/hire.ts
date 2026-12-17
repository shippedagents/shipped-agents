import type { Address, Hash, Hex, PrivateKeyAccount } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { partRecordOf } from "../delivery.ts";
import type { Line, Step } from "../lines.ts";
import type { Note } from "../log.ts";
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
}

export interface HireDeps {
  parts: Parts;
  runs: Runs;
  turns: Turns;
  /** Runs one try at a part until it delivers or stops, and returns why it stopped; "aborted" when it can go on later. */
  run: (work: PartWork) => Promise<string>;
  /** A part's own transcript. */
  transcript: (work: PartWork) => { lines: () => readonly Line[] };
  /** Why a part that stopped cannot be tried again, such as a budget it has used; null when it can. */
  spent: (work: PartWork) => string | null;
  /** Why a part cannot start now, such as too little time before the deadline; null when it can. */
  late: () => string | null;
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
 * ended without a delivery, or the signal aborts. Everything is recorded as it happens: a part that delivered is never
 * run again, and one cut short by a restart goes on from its own checkpoint. False when the signal cut it short.
 */
export async function workParts(hire: HireWork, deps: HireDeps): Promise<boolean> {
  const { parts, signal } = deps;
  const { id } = hire.task;
  parts.open(id, hire.titles.length);
  await Promise.all(parts.rows(id).map((row) => workPart(hire, row.part, deps)));
  for (const row of parts.rows(id)) if (row.state === "working") parts.waiting(id, row.part);
  return !signal.aborted;
}

async function workPart(hire: HireWork, part: number, deps: HireDeps): Promise<void> {
  const { parts, runs, turns, signal, log, now, wait = pause } = deps;
  const { id } = hire.task;
  let errors = 0;
  while (!signal.aborted) {
    const row = parts.row(id, part);
    if (row.state === "delivered" || row.state === "not_delivered") return note(entryOf(row, 0), deps);
    const work = tryOf(id, row);
    const release = await turns.take(id, hire.deadline, signal);
    if (!release) return;
    let why: string | null = null;
    let failed: string | null = null;
    try {
      if (!runs.delivery(work.key)) {
        why = runs.load(work.key) ? null : deps.late();
        if (why) {
          parts.notDelivered(id, part, why, now());
          continue;
        }
        await parts.subagent(id, part, (subagent) => certify(hire, part, subagent));
        parts.working(id, part, now());
        why = await deps.run(work);
        if (why === "aborted") return;
      }
      if (runs.delivery(work.key)) {
        await sign(hire, work, deps);
        continue;
      }
    } catch (error) {
      failed = (error as Error).message.slice(0, 300);
      log(`task ${id}: part ${part}: ${failed}`, "warn");
    } finally {
      release();
    }
    if (failed !== null) {
      if (++errors < deps.attempts) {
        await wait(RETRY_BASE * 2 ** (errors - 1), signal);
        continue;
      }
      why = `The run failed ${errors} times.`;
    }
    errors = 0;
    const spent = deps.spent(work);
    if (work.tried < PART_TRIES && spent === null && deps.late() === null) {
      log(`task ${id}: part ${part} stopped, and another subagent takes it over: ${why}`, "warn");
      parts.again(id, part);
    } else {
      log(`task ${id}: part ${part} was not delivered: ${why}`, "warn");
      parts.notDelivered(id, part, why!, now());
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
export async function revised(hire: HireWork, work: PartWork, output: PartOutput, lines: readonly Line[]): Promise<PartEntry> {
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
  };
}

/** A part that ended, as the manifest lists it. */
export const entryOf = (row: PartRow, stuck: number): PartEntry =>
  row.state === "delivered"
    ? { part: row.part, tries: row.try, state: "delivered", subagent: row.subagent as Address, certificate: row.certificate as Hex, output: row.output as Hash, signature: row.signature as Hex, record: JSON.parse(row.record!) as PartRecord, stuck }
    : { part: row.part, tries: row.try, state: "not_delivered", why: row.why ?? "" };

/** The hire's own record gets one line for each part as it ends, whatever restarts came between. */
export function note(entry: PartEntry, { record }: Pick<HireDeps, "record">) {
  const transcript = entry.state === "delivered" ? entry.record.transcript : undefined;
  if (record.lines().some((l) => l.type === "part" && l.part === entry.part && l.transcript === transcript)) return;
  record.add({ type: "part", part: entry.part, state: entry.state, tries: entry.tries, ...(entry.state === "delivered" ? { subagent: entry.subagent, transcript, lines: entry.record.lines } : { why: entry.why }) });
}

/**
 * The hire's one report, from what each part delivered: the sections in order, where each stands, and the manifest the
 * agent signs over them.
 */
export async function reportOf(hire: HireWork, entries: readonly PartEntry[], outputs: readonly (PartOutput | null)[]): Promise<{ summary: string; body: string; stuck: string[]; parts: ReturnType<typeof layout>; subagents: Manifest }> {
  const list = entries.map((e, i) => ({ title: hire.titles[i]!, output: outputs[i] ?? null, ...(e.state === "not_delivered" ? { why: e.why } : {}) }));
  const manifest = await signManifest(hire.agent, { format: SUBAGENTS_FORMAT, jobId: hire.task.jobId, agentId: hire.task.agentId, agentWallet: hire.agent.address, termsHash: hire.termsHash, parts: [...entries] });
  return { ...assemble(list), parts: layout(list), subagents: manifest };
}
