import { z } from "zod";
import { createHash } from "node:crypto";
import { shown } from "../hostile.ts";
import type { Step } from "../lines.ts";
import { ToolError, type Call, type ToolSpec } from "../tools.ts";
import { OpenRefused, type Closed, type RunnerOpen, type ShellSettings, type Workrooms } from "./launcher.ts";
import type { RunnerHire } from "../quote.ts";
import { CODE_HOSTS } from "../runner/wire.ts";
import { UNPROVEN } from "../runner/wording.ts";
import { KEPT, WorkroomLost, WorkroomRefused, type Captured, type Exited, type Workroom } from "./protocol.ts";
import { LOST, NEVER_STARTED } from "./wording.ts";

export { LOST, NEVER_STARTED };

/**
 * The tools a run keeps once it has used its workroom. Every other tool, and every tool a skill adds whatever its
 * name, answers `outbound_closed` from then on, so a new tool is closed until it is added here.
 */
export const OPEN_WHEN_SEALED: readonly string[] = ["shell", "browser", "deliver", "notes_list", "notes_read", "notes_write", "time_left", "wallet_status", "job_status"];

/** The runtime's other tools, each closed once a run is sealed. A test fails on any tool in neither list. */
export const CLOSED_WHEN_SEALED: readonly string[] = ["http_request", "pay_transfer", "buy_card", "card_status", "job_evidence", "shipped_record", "skill_read", "sign_typed_data", "sign_pinned_message", "email_send", "email_reply", "email_threads", "email_read"];

export const OUTBOUND_CLOSED = "This run has used its workroom, so every tool that reaches outside the desk is closed for the rest of it. Work with shell and your notes, then deliver.";

const closed = () => Promise.reject(new ToolError("outbound_closed", OUTBOUND_CLOSED));

/** Which list a runtime tool is on. A name on neither is closed once sealed, and the tests refuse it. */
export const classify = (name: string): "open" | "closed" | null => (OPEN_WHEN_SEALED.includes(name) ? "open" : CLOSED_WHEN_SEALED.includes(name) ? "closed" : null);

/**
 * A tool as a run that may open a workroom has it. A runtime tool on the open list acts as before; `job_status`
 * answers for the task's own job alone, since the id the model picks reaches the chain endpoint; anything else, and
 * every skill's tool, refuses once the run is sealed, and so does its recovery of a call a restart cut off.
 */
export function sealing(spec: ToolSpec, { sealed, jobId, skill }: { sealed: () => boolean; jobId: string | null; skill: boolean }): ToolSpec {
  if (skill || classify(spec.name) !== "open") {
    // A call a restart cut off is recovered by asking what became of it, which reaches outside as the call would.
    const { recover } = spec;
    return { ...spec, run: (input, call) => (sealed() ? closed() : spec.run(input, call)), ...(recover ? { recover: (input: never, call: Call) => (sealed() ? closed() : recover(input, call)) } : {}) };
  }
  if (spec.name !== "job_status") return spec;
  return {
    ...spec,
    run: (input, call) => {
      const asked = (input as { jobId?: string }).jobId;
      return sealed() && asked !== undefined && asked !== jobId ? closed() : spec.run(input, call);
    },
  };
}

export interface ShellContext {
  task: string;
  settings: ShellSettings;
  rooms: Workrooms;
  /** The run's seal and its workroom's instance id, kept with the run so a restart keeps them. */
  state: { sealed: () => boolean; seal: () => void; bound: () => string | null; bind: (instance: string) => void };
  /** Commands this run has sent, its current call included, across restarts. */
  sent: () => number;
  record: (step: Step) => void;
  /** When the workroom's tools stop, in unix seconds: the run's cutoff, or sooner. */
  until: () => number;
  /**
   * When the workroom itself ends, where it outlasts its tools: a runner workroom with a browser keeps time after the
   * agent's last command to hand over its evidence. `until` otherwise.
   */
  life?: () => number;
  /** Ends the run: its workroom never started or was lost, and the task fails with `why`. */
  lose: (why: string) => void;
  /** The client's files, each by name, size and sha256, and what puts them and the checks into a new workroom. */
  inputs?: { listed: { name: string; size: number; sha256: string }[]; fill: (room: Workroom) => Promise<void> };
  /** What a runner launcher opens the workroom with, read only as it opens: the hire's secrets are in it. */
  opening?: () => RunnerOpen;
  /** A runner hire's test machine, as its terms name it: the network the agent is told of, and background commands. */
  machine?: RunnerHire;
  now?: () => number;
}

export const LIMITS = (settings: ShellSettings) => ({ commands: settings.commands, outputBytes: 64 << 20, keptBytes: KEPT, timeoutSeconds: 600 });

const sha = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");

/** A stream as the record keeps it: the desk's own count and hash of every byte, and the kept ends, raw. */
const kept = (c: Captured) => ({ bytes: c.bytes, sha256: c.sha256, cut: c.cut, head: c.head.toString("base64"), headSha256: sha(c.head), tail: c.tail.toString("base64"), tailSha256: sha(c.tail) });

/**
 * The most of one command's result the model reads, in characters of its JSON. The loop cuts any result past 120,000
 * after scrubbing it, so a result kept under this is never cut there, and the model reads all of what the result says.
 */
export const SHOWN_MAX = 100_000;
/**
 * How many bytes of each end of a stream the model may be shown, largest first. Escaping writes a control byte as
 * nine characters of JSON, so the last always fits: four ends of 2 KiB are under 74,000 characters.
 */
const ENDS = [KEPT, KEPT / 2, KEPT / 4, KEPT / 8];

/** A stream as the model reads it: the escaping of its first and last `ends` bytes, whole when it is at most twice that. */
export function streamText(c: { bytes: number; cut: boolean; head: Buffer; tail: Buffer }, ends: number = KEPT): string {
  const whole = c.cut ? null : c.head;
  if (whole && whole.length <= 2 * ends) return shown(whole);
  const first = c.head.subarray(0, ends);
  const last = whole ? whole.subarray(whole.length - ends) : c.tail.subarray(Math.max(0, c.tail.length - ends));
  return `${shown(first)}\n[${(c.bytes - first.length - last.length).toLocaleString("en")} bytes left out here, of ${c.bytes.toLocaleString("en")} in all]\n${shown(last)}`;
}

type Kept = ReturnType<typeof kept>;
type Base = Pick<Exited, "exit" | "signal" | "timedOut" | "killedFor" | "ms"> & { stdout: Kept; stderr: Kept };

/** The result as the model reads it when it is shown `ends` bytes of each end of each stream; `ends` is stated once a stream is cut. */
function view(r: Base, ends: number) {
  const text = (s: Kept) => ({ bytes: s.bytes, text: streamText({ bytes: s.bytes, cut: s.cut, head: Buffer.from(s.head, "base64"), tail: Buffer.from(s.tail, "base64") }, ends) });
  const cut = r.stdout.bytes > 2 * ends || r.stderr.bytes > 2 * ends;
  return { exit: r.exit, signal: r.signal, timedOut: r.timedOut, killedFor: r.killedFor, seconds: r.ms / 1000, ...(cut ? { ends } : {}), stdout: text(r.stdout), stderr: text(r.stderr) };
}

/** The most of each end the result can show and stay within `SHOWN_MAX`. */
const endsFor = (r: Base) => ENDS.find((ends) => JSON.stringify(view(r, ends)).length <= SHOWN_MAX) ?? KEPT / 8;

type Recorded = ReturnType<typeof recordOf>;

/** A result as the record keeps it, with how much of each end the model is shown, so anyone holding it can rebuild that text. */
export function recordOf(r: Exited) {
  const base: Base = { exit: r.exit, signal: r.signal, timedOut: r.timedOut, killedFor: r.killedFor, ms: r.ms, stdout: kept(r.stdout), stderr: kept(r.stderr) };
  return { ...base, ends: endsFor(base) };
}

/** What the model reads of a recorded result: the escaping of the ends the record says it is shown. */
export function viewOf(output: unknown): unknown {
  const r = output as Recorded;
  if (!r || typeof r !== "object" || !("stdout" in r)) return output;
  return view(r, r.ends ?? endsFor(r));
}

/**
 * The task's workroom as its tools reach it: the live one, or a new one opened on first use, once the run is sealed;
 * and how a tool ends when it is gone.
 */
export function roomOf(ctx: ShellContext) {
  const { task, rooms, state } = ctx;

  /** Records how the workroom ended, then either says its time is over or ends the run. */
  function ended(closed: Closed): never {
    ctx.record({ type: "workroom_closed", ...closed });
    if (closed.why === "deadline") throw new ToolError("workroom_ended", "The workroom's time is over, and its files went with it. Deliver what you have.");
    ctx.lose(LOST);
    throw new ToolError("workroom_lost", "The workroom stopped answering, and its files are gone. The run ends here.");
  }

  async function workroom(): Promise<Workroom> {
    const bound = state.bound();
    if (bound) {
      const room = rooms.live(task, bound);
      if (room) return room;
      ended((await rooms.close(task, "instance")) ?? { instance: bound, why: "instance", destroyed: null, tries: 0 });
    }
    const limits = LIMITS(ctx.settings);
    try {
      const room = await rooms.open(task, { until: (ctx.life ?? ctx.until)(), bind: state.bind, limits, ...(ctx.opening ? { runner: ctx.opening() } : {}) });
      const listed = ctx.inputs?.listed ?? [];
      ctx.record({ type: "workroom", instance: room.instance, ...rooms.about(task), limits, ...(listed.length ? { inputs: listed } : {}) });
      // The client's files and a job's checks go in only now, once the run is sealed.
      await ctx.inputs?.fill(room);
      return room;
    } catch (error) {
      const instance = state.bound();
      if (instance) ctx.record({ type: "workroom_closed", ...((await rooms.close(task, "lost")) ?? { instance, why: "lost", destroyed: null, tries: 0 }) });
      if (error instanceof OpenRefused) {
        ctx.lose(UNPROVEN);
        throw new ToolError("workroom_refused", `${error.message.slice(0, 300)} The run ends here.`);
      }
      ctx.lose(NEVER_STARTED);
      throw new ToolError("workroom_unavailable", `The workroom could not be started (${(error as Error).message.slice(0, 160)}). The run ends here.`);
    }
  }

  /** The tool's answer once the workroom is lost mid-call: recorded, and the run ends. */
  const lost = async (room: Workroom): Promise<never> => ended((await rooms.close(task, "lost")) ?? { instance: room.instance, why: "lost", destroyed: null, tries: 0 });

  return { workroom, ended, lost };
}

/** What a runner hire's machine reaches, as the shell tool's description says it. */
const reach = (machine: RunnerHire) => {
  const own = [...machine.sites, ...machine.hosts];
  return `a machine whose only network is a proxy to ${own.length ? `the client's hosts (${own.join(", ")}) and ` : ""}the public code hosts (${CODE_HOSTS.join(", ")}), on ports 443 and 80; every other address is refused`;
};

export function shellTool(ctx: ShellContext): ToolSpec {
  const now = ctx.now ?? (() => Math.floor(Date.now() / 1000));
  const { workroom, lost } = roomOf(ctx);
  const machine = ctx.machine;
  const secrets = machine?.secrets.length ? ` The client's test secrets are environment variables of every command: ${machine.secrets.join(", ")}. Use them by name; never print a value, which the record replaces with its name.` : "";
  const lasting = machine ? ". Set background to true to start a process that keeps running, such as anvil: it runs until the workroom closes, at most four at once, its output in /work/.bg/<n>.log. Nothing else a command starts outlives it." : ", and nothing a command starts outlives it.";
  const input = z.object({
    command: z.string().min(1).max(16_000).describe("The command, as bash -c runs it"),
    timeout_s: z.number().int().min(1).max(600).default(120).describe("Seconds before the command is killed, 1 to 600"),
    ...(machine ? { background: z.boolean().default(false).describe("Start the command in the background and answer at once with its number; its output goes to /work/.bg/<n>.log") } : {}),
  });

  return {
    name: "shell",
    description: `Run one command with bash -c in /work, inside this task's workroom: ${machine ? reach(machine) : "a machine with no network"}, where the client's files are in /in, read-only. On a job, /in/checks holds the client's acceptance checks: once you deliver, the desk runs each on the files you left in /work/out, in a fresh workroom. Files in /work/out when you deliver are archived and delivered with your report. Each call starts fresh in /work, which keeps its files between calls${lasting}${secrets} Output over 32 KiB on a stream shows its first and last 16 KiB with the byte count, and less of each end (stated as ends) when control bytes, written out escaped, would make the result too long. Your first command closes every tool that reaches outside the desk for the rest of the run.`,
    input,
    view: viewOf,
    run: async (raw) => {
      const { command, timeout_s, background } = raw as { command: string; timeout_s: number; background?: boolean };
      // Sealed before anything reaches the workroom, and kept, so no restart reopens the outbound tools.
      if (!ctx.state.sealed()) ctx.state.seal();
      if (ctx.sent() > ctx.settings.commands) throw new ToolError("commands_used", `The ${ctx.settings.commands} commands of this run are used. Deliver with what you have.`);
      const left = ctx.until() - now();
      if (left <= 0) throw new ToolError("workroom_ended", "The workroom's time is over. Deliver what you have.");
      const room = await workroom();
      try {
        if (background) {
          const { n, pid } = await room.spawn(command);
          return { background: true, n, pid, log: `/work/.bg/${n}.log` };
        }
        return recordOf(await room.exec(command, Math.min(timeout_s, left) * 1_000));
      } catch (error) {
        if (error instanceof WorkroomRefused) throw new ToolError(error.code === "limit" ? "background_full" : "workroom_busy", error.code === "limit" ? "Four background processes are running already, the most a workroom keeps. Wait for one to end, or stop one with kill." : "The workroom refused the command for now. Try again.");
        if (!(error instanceof WorkroomLost)) throw error;
        return lost(room);
      }
    },
  } as ToolSpec;
}
