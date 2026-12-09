import { createHash, randomBytes } from "node:crypto";
import { PassThrough } from "node:stream";
import { frame, message, type Stream } from "../src/workroom/protocol.ts";
import type { Launcher, Opened } from "../src/workroom/launcher.ts";

type Kind = "build" | "acceptance";

/** A frame as the desk sent it: a kind and, for J frames, the parsed message. */
export interface Sent {
  kind: string;
  body: Record<string, unknown> | null;
  bytes: Buffer;
}

/**
 * Both ends of one workroom's stream, with the supervisor's end in the test's hands: `next` reads the desk's next
 * frame, `send` writes raw bytes back. For protocol tests that need a supervisor to misbehave in exact ways.
 */
export function pipe() {
  const toSupervisor = new PassThrough();
  const fromSupervisor = new PassThrough();
  const queue: Sent[] = [];
  const waiting: ((f: Sent) => void)[] = [];
  let held = Buffer.alloc(0);
  toSupervisor.on("data", (chunk: Buffer) => {
    held = Buffer.concat([held, chunk]);
    while (held.length >= 5) {
      const length = held.readUInt32BE(1);
      if (held.length < 5 + length) break;
      const kind = String.fromCharCode(held[0]!);
      const bytes = Buffer.from(held.subarray(5, 5 + length));
      held = held.subarray(5 + length);
      const sent = { kind, body: kind === "J" ? (JSON.parse(bytes.toString("utf8")) as Record<string, unknown>) : null, bytes };
      const w = waiting.shift();
      if (w) w(sent);
      else queue.push(sent);
    }
  });
  const stream: Stream = { input: toSupervisor, output: fromSupervisor };
  return {
    stream,
    next: () => new Promise<Sent>((resolve) => (queue.length ? resolve(queue.shift()!) : waiting.push(resolve))),
    send: (bytes: Buffer) => void fromSupervisor.write(bytes),
    answer: (body: Record<string, unknown>) => void fromSupervisor.write(message(body)),
    end: () => fromSupervisor.end(),
    closed: () => toSupervisor.destroyed || fromSupervisor.destroyed,
  };
}

export interface Command {
  stdout?: Buffer | string;
  stderr?: Buffer | string;
  exit?: number;
  /** What the supervisor claims it sent, in place of the truth. */
  claim?: { stdout: number; stderr: number };
  /** Never answer: the command hangs, as a stuck supervisor would. */
  hang?: boolean;
  /** End the stream instead of answering, as a supervisor that died would. */
  die?: boolean;
  /** Killed at its time limit, as the supervisor reports a command that ran too long. */
  timedOut?: boolean;
}

/** What the agent left in /work/out, as the supervisor packs it: the tar's bytes, or a size alone for one over the limit. */
export interface Packed {
  bytes?: Buffer;
  size?: number;
  entries?: number;
  skipped?: number;
}

const sha256 = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");

/**
 * A supervisor that speaks the protocol correctly, with commands answered by `run` and /work/out packed by `pack`.
 * Each exec's output and each archive goes out in frames of at most `chunk` bytes, stdout before stderr.
 */
export function fakeSupervisor(instance: string, { run = () => ({}), pack = () => ({}), unpack = () => ({}), chunk = 64 << 10 }: { run?: (command: string) => Command | Promise<Command>; pack?: () => Packed; unpack?: () => { hang?: boolean }; chunk?: number } = {}) {
  const p = pipe();
  const seen = { hellos: 0, commands: [] as string[], puts: [] as { name: string; bytes: Buffer }[], unpacked: [] as Buffer[], closes: 0 };
  const take = async (size: number) => {
    const parts: Buffer[] = [];
    let got = 0;
    while (got < size) {
      const d = await p.next();
      parts.push(d.bytes);
      got += d.bytes.length;
    }
    return Buffer.concat(parts);
  };
  void (async () => {
    for (;;) {
      const sent = await p.next();
      const body = sent.body;
      if (!body) continue;
      const id = body.id as number;
      if (body.type === "hello") {
        seen.hellos++;
        p.answer({ type: "ready", id, instance, protocol: 1 });
      } else if (body.type === "exec") {
        const command = String(body.command);
        seen.commands.push(command);
        const result = await run(command);
        if (result.hang) continue;
        if (result.die) return p.end();
        const out = Buffer.from(result.stdout ?? "");
        const err = Buffer.from(result.stderr ?? "");
        for (let at = 0; at < out.length; at += chunk) p.send(frame("O", out.subarray(at, at + chunk)));
        for (let at = 0; at < err.length; at += chunk) p.send(frame("E", err.subarray(at, at + chunk)));
        const bytes = result.claim ?? { stdout: out.length, stderr: err.length };
        p.answer({ type: "exited", id, instance, exit: result.timedOut ? null : (result.exit ?? 0), signal: result.timedOut ? "SIGKILL" : null, timedOut: result.timedOut === true, killedFor: null, ms: result.timedOut ? (body.timeoutMs as number) : 5, bytes });
      } else if (body.type === "put") {
        const size = body.size as number;
        const bytes = await take(size);
        seen.puts.push({ name: String(body.name), bytes });
        p.answer({ type: "stored", id, instance, name: body.name, size, sha256: sha256(bytes) });
      } else if (body.type === "archive") {
        const packed = pack();
        const bytes = packed.bytes ?? Buffer.alloc(0);
        const size = packed.size ?? bytes.length;
        const sent = size > 0 && size <= (body.max as number);
        p.answer({ type: "archive", id, instance, size, sha256: sha256(sent ? bytes : Buffer.alloc(0)), entries: packed.entries ?? (size ? 1 : 0), skipped: packed.skipped ?? 0 });
        if (sent) for (let at = 0; at < bytes.length; at += chunk) p.send(frame("D", bytes.subarray(at, at + chunk)));
      } else if (body.type === "unpack") {
        const bytes = await take(body.size as number);
        seen.unpacked.push(bytes);
        if (unpack().hang) continue;
        p.answer({ type: "unpacked", id, instance, entries: 1, skipped: 0 });
      } else if (body.type === "close") {
        seen.closes++;
        p.answer({ type: "closed", id, instance });
      }
    }
  })();
  return { ...p, seen };
}

/** A launcher of fake supervisors, keeping each one it opened and each it destroyed. */
export function fakeLauncher(options: { run?: (command: string, kind: Kind) => Command | Promise<Command>; pack?: () => Packed; unpack?: () => { hang?: boolean }; fail?: () => Error | null; destroy?: () => Promise<void>; slots?: number } = {}) {
  const opened: { task: string; instance: string; kind: Kind; supervisor: ReturnType<typeof fakeSupervisor> }[] = [];
  const destroyed: string[] = [];
  const launcher: Launcher = {
    free: () => (options.slots ?? Infinity) - (opened.length - destroyed.length),
    async open(task, _signal, { kind = "build" } = {}): Promise<Opened> {
      const failed = options.fail?.();
      if (failed) throw failed;
      const instance = randomBytes(16).toString("hex");
      const run = options.run ?? (() => ({}));
      const supervisor = fakeSupervisor(instance, { run: (command) => run(command, kind), pack: options.pack, ...(options.unpack ? { unpack: options.unpack } : {}) });
      opened.push({ task, instance, kind, supervisor });
      return {
        instance,
        ...supervisor.stream,
        destroy: async () => {
          await options.destroy?.();
          destroyed.push(instance);
          supervisor.stream.input.destroy();
          supervisor.stream.output.destroy();
        },
      };
    },
  };
  return { launcher, opened, destroyed };
}
