/**
 * The workroom's supervisor. In the workroom image it runs under tini as root with only CAP_SETUID, CAP_SETGID and
 * CAP_SYS_RESOURCE, speaks the desk's protocol on its stdin and stdout (src/workroom/protocol.ts is the desk's side),
 * runs each command as the slot's job uid, and kills every process of that uid before it answers. It has no
 * dependencies: the image copies this one file.
 *
 *   supervisor.ts serve --instance ID --job-uid N --unpack-uid M --kind build|acceptance
 *   supervisor.ts serve --instance ID --kind build|acceptance --plain DIR
 *
 * With `--plain` it runs on an ordinary machine as the user who starts it, with DIR/work and DIR/in for /work and /in,
 * and kills a command by its process group: the protocol's tests run it so, without a container. It refuses to run so
 * as root. Its own children, started as the job or unpack uid:
 *
 *   supervisor.ts archive OUT MAX measure|send   a deterministic tar of OUT on stdout, or its size alone
 *   supervisor.ts unpack OUT MAX                 a tar from stdin into OUT, refused past MAX bytes
 */
import { spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { chmodSync, closeSync, constants, fstatSync, lstatSync, mkdirSync, mkdtempSync, openSync, readdirSync, readSync, rmSync, unlinkSync, writeSync, type Stats } from "node:fs";
import { Socket } from "node:net";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

export const PROTOCOL = 1;
export const FRAME_MAX = 1 << 20;
export const OUTPUT_MAX = 64 << 20;
const TIMEOUT_MAX = 600_000;
const INPUTS_MAX = 256 << 20;
/** An input's name as the terms give it, or one of the acceptance checks' places. */
const INPUT_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;
const CHECK_NAME = /^checks\/[1-5]$/;
const JOB_NPROC = 128;
/** The uid the kill helper keeps as its real and saved uid, so the job it kills can neither signal nor trace it. */
const NOBODY = 65534;
const EMPTY_SHA256 = createHash("sha256").digest("hex");
const SELF = fileURLToPath(import.meta.url);
const NODE = [process.execPath, "--disable-warning=ExperimentalWarning", SELF];
/** How the archive and unpack children end, and which refusal each means. */
const EXIT = { ok: 0, size: 3, malformed: 4, busy: 5 } as const;

/**
 * Starts a program as `uid`, the way every job process starts: out-of-memory score 1000, written while still root
 * with CAP_SYS_RESOURCE, so the kernel keeps 1000 as the least the program and every child of it may set, and the
 * out-of-memory killer takes a job process before the supervisor; the capability goes with the uid change, and
 * no-new-privileges keeps it gone. At most 128 processes for the uid; no supplementary groups; working directory
 * /work; and the four variables of the job's environment. `role` is `job`, `check` or `step` (the archive and unpack
 * children, which leave /work/.tmp to the job). A check shares /work with the checks before it, and nothing else they
 * could leave behind: its HOME is the image's empty, read-only /home/check, Python reads no user site, and its TMPDIR
 * is a folder made for it alone.
 */
const BECOME = `
import os, resource, sys
uid, role, argv = int(sys.argv[1]), sys.argv[2], sys.argv[3:]
with open("/proc/self/oom_score_adj", "w") as f:
    f.write("1000")
resource.setrlimit(resource.RLIMIT_NPROC, (${JOB_NPROC}, ${JOB_NPROC}))
os.setgroups([])
os.setresgid(uid, uid, uid)
os.setresuid(uid, uid, uid)
os.chdir("/work")
env = {"PATH": "/usr/local/bin:/usr/bin:/bin", "HOME": "/work", "TMPDIR": "/work/.tmp", "LANG": "C.UTF-8"}
if role == "job":
    try:
        os.mkdir("/work/.tmp", 0o700)
    except OSError:
        pass
if role == "check":
    import tempfile
    env.update({"HOME": "/home/check", "TMPDIR": tempfile.mkdtemp(prefix=".tmp-", dir="/work"), "PYTHONSAFEPATH": "1", "PYTHONNOUSERSITE": "1"})
os.execve(argv[0], argv, env)
`;

/**
 * Kills every process of `uid` in this PID namespace with kill(-1, SIGKILL), again until /proc shows none. It acts as
 * the uid (its effective uid) with nobody as its real and saved uid, so the job's processes cannot signal or trace it
 * while it works, and it has the supervisor's unlimited process count, so it starts when the job is at its limit.
 */
const KILL = `
import os, sys, time
uid = int(sys.argv[1])
os.setgroups([])
os.setresgid(${NOBODY}, ${NOBODY}, ${NOBODY})
os.setresuid(${NOBODY}, uid, ${NOBODY})
me = os.getpid()
for _ in range(2000):
    try:
        os.kill(-1, 9)
    except ProcessLookupError:
        pass
    left = False
    for name in os.listdir("/proc"):
        if not name.isdigit() or int(name) == me:
            continue
        try:
            with open("/proc/" + name + "/status") as f:
                for line in f:
                    if line.startswith("Uid:"):
                        left = int(line.split()[1]) == uid
                        break
        except OSError:
            continue
        if left:
            break
    if not left:
        sys.exit(0)
    time.sleep(0.005)
sys.exit(1)
`;

const log = (text: string) => void process.stderr.write(`workroom: ${text}\n`);

class Fault extends Error {}

// The protocol's frames, read from the desk.

interface Frame {
  kind: "J" | "D";
  payload: Buffer;
}

/** The desk's frames, queued as they arrive; reading pauses while more than a few are waiting. */
class Frames {
  #queue: Frame[] = [];
  #held: Buffer[] = [];
  #heldBytes = 0;
  #ended = false;
  #error: Fault | null = null;
  #waiting: (() => void)[] = [];
  readonly #input: Socket;

  constructor(input: Socket) {
    this.#input = input;
    input.on("data", (chunk: Buffer) => this.#take(chunk));
    input.on("end", () => this.#stop(null));
    input.on("error", () => this.#stop(null));
    input.on("close", () => this.#stop(null));
  }

  #stop(error: Fault | null) {
    if (this.#ended) return;
    this.#ended = true;
    this.#error = error;
    this.#signal();
  }

  #signal() {
    for (const wake of this.#waiting.splice(0)) wake();
  }

  /** Parses whole frames out of what has arrived, joining the pieces only once a frame is complete. */
  #take(chunk: Buffer) {
    if (this.#ended) return;
    this.#held.push(chunk);
    this.#heldBytes += chunk.length;
    while (this.#heldBytes >= 5) {
      const head = this.#held[0]!.length >= 5 ? this.#held[0]! : Buffer.concat(this.#held);
      const kind = String.fromCharCode(head[0]!);
      const length = head.readUInt32BE(1);
      if (kind !== "J" && kind !== "D") return this.#stop(new Fault(`a frame of kind ${head[0]} from the desk`));
      if (length > FRAME_MAX) return this.#stop(new Fault(`a ${kind} frame of ${length} bytes`));
      if (this.#heldBytes < 5 + length) break;
      const all = this.#held.length === 1 ? this.#held[0]! : Buffer.concat(this.#held);
      this.#queue.push({ kind, payload: Buffer.from(all.subarray(5, 5 + length)) });
      const rest = all.subarray(5 + length);
      this.#held = rest.length ? [rest] : [];
      this.#heldBytes = rest.length;
    }
    if (this.#queue.length > 8) this.#input.pause();
    this.#signal();
  }

  /** Resolves once a frame is waiting or the stream has ended, without taking anything. */
  async ready(): Promise<void> {
    while (!this.#queue.length && !this.#ended) await new Promise<void>((resolve) => this.#waiting.push(resolve));
  }

  /** The next frame; null when the desk's stream ended between frames. */
  async next(): Promise<Frame | null> {
    await this.ready();
    const frame = this.#queue.shift();
    if (this.#queue.length <= 2) this.#input.resume();
    if (frame) return frame;
    if (this.#error) throw this.#error;
    if (this.#heldBytes > 0) throw new Fault("the desk's stream ended inside a frame");
    return null;
  }
}

function frame(kind: "J" | "O" | "E" | "D", payload: Uint8Array): Buffer {
  const header = Buffer.alloc(5);
  header.write(kind, 0, "latin1");
  header.writeUInt32BE(payload.length, 1);
  return Buffer.concat([header, payload]);
}

// The supervisor.

interface Options {
  instance: string;
  kind: "build" | "acceptance";
  /** The job's uid and the unpack step's; null on a plain machine. */
  uids: { job: number; unpack: number } | null;
  work: string;
  input: string;
}

function optionsOf(args: string[]): Options {
  const value = (name: string) => {
    const at = args.indexOf(name);
    return at >= 0 ? args[at + 1] : undefined;
  };
  const instance = value("--instance");
  const kind = value("--kind") ?? "build";
  const plain = value("--plain");
  if (!instance || !/^[0-9a-f]{32}$/.test(instance)) throw new Error("--instance is 32 hex characters.");
  if (kind !== "build" && kind !== "acceptance") throw new Error("--kind is build or acceptance.");
  if (plain !== undefined) {
    if (process.getuid?.() === 0) throw new Error("--plain never runs as root.");
    return { instance, kind, uids: null, work: `${plain}/work`, input: `${plain}/in` };
  }
  const uid = (name: string) => {
    const n = Number(value(name));
    if (!Number.isInteger(n) || n < 1_000 || n === NOBODY || n > 2 ** 31 - 1) throw new Error(`${name} is a uid of 1000 or more, other than ${NOBODY}.`);
    return n;
  };
  return { instance, kind, uids: { job: uid("--job-uid"), unpack: uid("--unpack-uid") }, work: "/work", input: "/in" };
}

async function serve(options: Options) {
  if (!options.uids) for (const dir of [options.work, options.input]) mkdirSync(dir, { recursive: true });
  const output = new Socket({ fd: 1, readable: false, writable: true });
  const input = new Socket({ fd: 0, readable: true, writable: false });
  const frames = new Frames(input);
  const { instance } = options;
  /** The plain runner's current command, killed by its process group. */
  let group: number | null = null;

  async function write(bytes: Buffer) {
    if (!output.write(bytes)) await once(output, "drain");
  }
  const answer = (body: Record<string, unknown>) => write(frame("J", Buffer.from(JSON.stringify({ ...body, instance }), "utf8")));

  /** The job's environment on a plain machine, where it runs as this user; a check's as in a workroom, as near as this user can make it. */
  function plainEnv() {
    if (options.kind === "acceptance") {
      const home = join(options.work, ".home");
      mkdirSync(home, { recursive: true });
      chmodSync(home, 0o555);
      return { PATH: "/usr/local/bin:/usr/bin:/bin", HOME: home, TMPDIR: mkdtempSync(join(options.work, ".tmp-")), LANG: "C.UTF-8", PYTHONSAFEPATH: "1", PYTHONNOUSERSITE: "1" };
    }
    const env = { PATH: "/usr/local/bin:/usr/bin:/bin", HOME: options.work, TMPDIR: `${options.work}/.tmp`, LANG: "C.UTF-8" };
    mkdirSync(env.TMPDIR, { recursive: true, mode: 0o700 });
    return env;
  }

  /** A command, as `bash -c` under the slot's job uid the way every job process starts; on a plain machine, as this user. */
  function shell(command: string): ChildProcess {
    const stdio: ["ignore", "pipe", "pipe"] = ["ignore", "pipe", "pipe"];
    if (!options.uids) {
      const child = spawn("/bin/bash", ["-c", command], { cwd: options.work, env: plainEnv(), detached: true, stdio });
      group = child.pid ?? null;
      return child;
    }
    const role = options.kind === "acceptance" ? "check" : "job";
    return spawn("/usr/bin/python3", ["-I", "-S", "-c", BECOME, String(options.uids.job), role, "/bin/bash", "-c", command], { cwd: "/", env: {}, detached: true, stdio });
  }

  /** This file again, as one of its own steps (archive, unpack, clear), under `uid`; on a plain machine, as this user. */
  function step(uid: number, args: string[], stdin: "ignore" | "pipe"): ChildProcess {
    const stdio: ["ignore" | "pipe", "pipe", "pipe"] = [stdin, "pipe", "pipe"];
    if (!options.uids) {
      const child = spawn(process.execPath, [...NODE.slice(1), ...args], { cwd: options.work, env: plainEnv(), detached: true, stdio });
      group = child.pid ?? null;
      return child;
    }
    return spawn("/usr/bin/python3", ["-I", "-S", "-c", BECOME, String(uid), "step", ...NODE, ...args], { cwd: "/", env: {}, detached: true, stdio });
  }

  /** Kills every process of `uid`, and returns once none is left; a uid it cannot clear ends the workroom. */
  async function killAll(uid: number) {
    if (!options.uids) {
      if (group !== null) {
        try {
          process.kill(-group, "SIGKILL");
        } catch {}
      }
      return;
    }
    const helper = spawn("/usr/bin/python3", ["-I", "-S", "-c", KILL, String(uid)], { cwd: "/", env: {}, stdio: ["ignore", "ignore", "pipe"] });
    helper.stderr!.resume();
    const timer = setTimeout(() => helper.kill("SIGKILL"), 30_000);
    const [code] = (await once(helper, "exit")) as [number | null];
    clearTimeout(timer);
    if (code !== 0) throw new Fault(`processes of uid ${uid} outlived the kill helper (it ended with ${code})`);
  }

  const jobUid = () => options.uids?.job ?? 0;
  const unpackUid = () => options.uids?.unpack ?? 0;

  async function exec(id: number, body: Record<string, unknown>) {
    const { command, timeoutMs } = body;
    if (typeof command !== "string" || !command.length || command.length > FRAME_MAX) throw new Fault("an exec without a command");
    if (!Number.isInteger(timeoutMs) || (timeoutMs as number) < 1) throw new Fault("an exec without a timeout");
    const counts = { O: 0, E: 0 };
    let killedFor: "timeout" | "output" | null = null;
    let timedOut = false;
    const began = performance.now();
    let child: ChildProcess;
    try {
      if (command.includes("\0")) throw new Error("the command holds a NUL byte, which bash cannot take");
      child = shell(command);
    } catch (error) {
      const text = Buffer.from(`The command could not start: ${(error as Error).message}\n`, "utf8");
      await write(frame("E", text));
      return answer({ type: "exited", id, exit: 126, signal: null, timedOut: false, killedFor: null, ms: 0, bytes: { stdout: 0, stderr: text.length } });
    }
    let killing: Promise<void> | null = null;
    const kill = () => (killing ??= killAll(jobUid()));
    const streams = [
      ["O", child.stdout!],
      ["E", child.stderr!],
    ] as const;
    let paused = false;
    const pause = () => {
      if (paused) return;
      paused = true;
      for (const [, s] of streams) s.pause();
      output.once("drain", () => {
        paused = false;
        for (const [, s] of streams) s.resume();
      });
    };
    const closed = streams.map(([kind, stream]) => {
      stream.on("data", (chunk: Buffer) => {
        const room = OUTPUT_MAX - counts[kind];
        if (room <= 0) return;
        const take = chunk.length > room ? chunk.subarray(0, room) : chunk;
        counts[kind] += take.length;
        for (let at = 0; at < take.length; at += FRAME_MAX) if (!output.write(frame(kind, take.subarray(at, at + FRAME_MAX)))) pause();
        if (counts[kind] >= OUTPUT_MAX && !killedFor) {
          killedFor = "output";
          void kill().catch(() => {});
        }
      });
      return once(stream, "close");
    });
    const timer = setTimeout(() => {
      if (killedFor) return;
      timedOut = true;
      killedFor = "timeout";
      void kill().catch(() => {});
    }, Math.min(timeoutMs as number, TIMEOUT_MAX));
    // Turn-taking: the desk sends nothing while a command runs, and a desk that is gone takes its workroom with it.
    const exited = once(child, "exit") as Promise<[number | null, NodeJS.Signals | null]>;
    const interrupted = frames.ready().then(() => "desk" as const);
    const first = await Promise.race([exited, interrupted]);
    if (first === "desk") {
      await kill().catch(() => {});
      throw new Fault("the desk sent a frame or went away while a command ran");
    }
    const [code, signal] = first;
    const ms = Math.round(performance.now() - began);
    clearTimeout(timer);
    // Whatever the command left behind dies now, so its pipes close and nothing outlives the call.
    await kill();
    const quiet = setTimeout(() => {
      for (const [, s] of streams) s.destroy();
    }, 5_000);
    await Promise.all(closed);
    clearTimeout(quiet);
    if (paused) await once(output, "drain");
    await answer({ type: "exited", id, exit: code, signal, timedOut, killedFor, ms, bytes: { stdout: counts.O, stderr: counts.E } });
  }

  async function put(id: number, body: Record<string, unknown>) {
    const { name, size, sha256 } = body;
    if (typeof name !== "string" || !Number.isInteger(size) || (size as number) < 0 || typeof sha256 !== "string") throw new Fault("a put without its name, size or hash");
    let refused: "name" | "hash" | "size" | null = (INPUT_NAME.test(name) && !name.includes("..") && name !== "checks") || CHECK_NAME.test(name) ? null : "name";
    if (!refused && (size as number) > INPUTS_MAX) refused = "size";
    const path = `${options.input}/${name}`;
    const hash = createHash("sha256");
    let fd: number | null = null;
    if (!refused) {
      try {
        if (CHECK_NAME.test(name)) mkdirSync(`${options.input}/checks`, { recursive: true, mode: 0o755 });
        fd = openSync(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o644);
      } catch (error) {
        refused = (error as NodeJS.ErrnoException).code === "ENOSPC" ? "size" : "name";
      }
    }
    const drop = () => {
      if (fd === null) return;
      closeSync(fd);
      fd = null;
      unlinkSync(path);
    };
    // The bytes are taken whatever the answer, so the desk's next request never lands among them.
    for (let received = 0; received < (size as number); ) {
      const f = await frames.next();
      if (!f) throw new Fault("the desk's stream ended inside a put");
      if (f.kind !== "D") throw new Fault("a put's bytes were not D frames");
      received += f.payload.length;
      if (received > (size as number)) throw new Fault("a put sent more bytes than it declared");
      if (fd === null) continue;
      try {
        for (let at = 0; at < f.payload.length; ) at += writeSync(fd, f.payload, at);
        hash.update(f.payload);
      } catch {
        drop();
        refused = "size";
      }
    }
    if (fd !== null) {
      closeSync(fd);
      fd = null;
      if (hash.digest("hex") !== sha256) {
        unlinkSync(path);
        refused = "hash";
      }
    }
    if (refused) return answer({ type: "refused", id, code: refused });
    return answer({ type: "stored", id, name, size, sha256 });
  }

  /** Runs one of this file's own children as `uid` and gives back how it ended; its stdout goes to `onData`. */
  async function child(uid: number, args: string[], onData: (chunk: Buffer) => void | Promise<void>, feed?: (stdin: NodeJS.WritableStream) => Promise<void>) {
    const c = step(uid, args, feed ? "pipe" : "ignore");
    let failure = "";
    c.stderr!.on("data", (chunk: Buffer) => void (failure = (failure + chunk.toString("utf8")).slice(-2_000)));
    c.stdin?.on("error", () => {});
    const ended = once(c, "exit") as Promise<[number | null, NodeJS.Signals | null]>;
    // A feed that fails (the desk went away mid-transfer) stops the child, so its output ends and the fault surfaces.
    const fed = (feed ? feed(c.stdin!) : Promise.resolve()).catch(async (error: unknown) => {
      await killAll(uid).catch(() => {});
      throw error;
    });
    fed.catch(() => {});
    for await (const chunk of c.stdout! as AsyncIterable<Buffer>) await onData(chunk);
    await fed;
    const [code] = await ended;
    await killAll(uid);
    if (code !== EXIT.ok && failure) log(`${args[0]} ended with ${code}: ${failure.trim().split("\n").at(-1)}`);
    return code;
  }

  async function archive(id: number, body: Record<string, unknown>) {
    const { max } = body;
    if (!Number.isInteger(max) || (max as number) < 0) throw new Fault("an archive without its max");
    const out = `${options.work}/out`;
    let measured = "";
    const code = await child(jobUid(), ["archive", out, String(max), "measure"], (chunk) => void (measured += chunk.toString("utf8")));
    if (code !== EXIT.ok) throw new Fault(`the archive could not be measured (${code})`);
    const plan = JSON.parse(measured) as { size: number; entries: number; skipped: number };
    if (plan.size === 0 || plan.size > (max as number)) return answer({ type: "archive", id, size: plan.size, sha256: EMPTY_SHA256, entries: plan.entries, skipped: plan.skipped });
    // The answer carries the hash before the bytes, so the tar is made twice: once to hash, once to send. Nothing in
    // the workroom runs between the two, and the desk checks the bytes it gets against the hash all the same.
    const hash = createHash("sha256");
    let size = 0;
    if ((await child(jobUid(), ["archive", out, String(max), "send"], (chunk) => void (hash.update(chunk), (size += chunk.length)))) !== EXIT.ok || size !== plan.size) throw new Fault("the archive came out other than measured");
    await answer({ type: "archive", id, size, sha256: hash.digest("hex"), entries: plan.entries, skipped: plan.skipped });
    let sent = 0;
    const code2 = await child(jobUid(), ["archive", out, String(max), "send"], async (chunk) => {
      sent += chunk.length;
      for (let at = 0; at < chunk.length; at += FRAME_MAX) await write(frame("D", chunk.subarray(at, at + FRAME_MAX)));
    });
    if (code2 !== EXIT.ok || sent !== size) throw new Fault("the archive came out other than measured");
  }

  async function unpack(id: number, body: Record<string, unknown>) {
    const { size, sha256, max } = body;
    if (!Number.isInteger(size) || (size as number) < 0 || typeof sha256 !== "string" || !Number.isInteger(max) || (max as number) < 0) throw new Fault("an unpack without its size, hash or max");
    if (options.kind !== "acceptance") throw new Fault("an unpack in a build workroom");
    const hash = createHash("sha256");
    let reply = "";
    const code = await child(
      unpackUid(),
      ["unpack", `${options.work}/out`, String(max)],
      (chunk) => void (reply += chunk.toString("utf8")),
      async (stdin) => {
        let open = true;
        stdin.on("error", () => (open = false));
        for (let received = 0; received < (size as number); ) {
          const f = await frames.next();
          if (!f) throw new Fault("the desk's stream ended inside an unpack");
          if (f.kind !== "D") throw new Fault("an unpack's bytes were not D frames");
          received += f.payload.length;
          if (received > (size as number)) throw new Fault("an unpack sent more bytes than it declared");
          hash.update(f.payload);
          if (open && !stdin.write(f.payload)) await Promise.race([once(stdin, "drain"), once(stdin, "close")]).catch(() => {});
        }
        stdin.end();
      },
    );
    // A folder already there is the earlier unpack's: this one wrote nothing.
    if (code === EXIT.busy) return answer({ type: "refused", id, code: "busy" });
    const refused = hash.digest("hex") !== sha256 ? "hash" : code === EXIT.size || code === EXIT.malformed ? "size" : null;
    if (refused) {
      // What it unpacked before the refusal is taken out again by the uid that wrote it, so a refusal leaves nothing.
      await child(unpackUid(), ["clear", `${options.work}/out`], () => {});
      return answer({ type: "refused", id, code: refused });
    }
    if (code !== EXIT.ok) throw new Fault(`the unpack failed (${code})`);
    const { entries, skipped } = JSON.parse(reply) as { entries: number; skipped: number };
    return answer({ type: "unpacked", id, entries, skipped });
  }

  async function finish(code: number) {
    await killAll(jobUid()).catch((error: Error) => log(error.message));
    if (options.uids) await killAll(unpackUid()).catch((error: Error) => log(error.message));
    output.end(() => process.exit(code));
    setTimeout(() => process.exit(code), 2_000).unref();
  }

  try {
    const hello = await frames.next();
    if (!hello) return finish(0);
    const first = parse(hello);
    if (first.type !== "hello" || first.protocol !== PROTOCOL) throw new Fault("the first request was not a hello for protocol 1");
    if (first.instance !== instance) throw new Fault("a hello for another workroom");
    await answer({ type: "ready", id: first.id, protocol: PROTOCOL });
    for (;;) {
      const next = await frames.next();
      if (!next) return finish(0);
      const body = parse(next);
      const id = body.id as number;
      if (body.type === "exec") await exec(id, body);
      else if (body.type === "put") await put(id, body);
      else if (body.type === "archive") await archive(id, body);
      else if (body.type === "unpack") await unpack(id, body);
      else if (body.type === "close") {
        await killAll(jobUid());
        await answer({ type: "closed", id });
        return finish(0);
      } else throw new Fault(`a request of type ${String(body.type).slice(0, 20)}`);
    }
  } catch (error) {
    log(error instanceof Fault ? `protocol fault: ${error.message}` : `failed: ${(error as Error).message}`);
    return finish(2);
  }
}

function parse(f: Frame): Record<string, unknown> & { type: unknown; id: unknown } {
  if (f.kind !== "J") throw new Fault("a D frame with no transfer open");
  let body: unknown;
  try {
    body = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(f.payload));
  } catch {
    throw new Fault("a J frame that was not UTF-8 JSON");
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) throw new Fault("a J frame that was not an object");
  const message = body as Record<string, unknown> & { type: unknown; id: unknown };
  if (!Number.isInteger(message.id) || (message.id as number) < 0) throw new Fault("a request without an id");
  return message;
}

// The archive: a deterministic tar of /work/out, made by a child running as the job uid.

interface Entry {
  name: Buffer;
  dir: boolean;
  size: number;
  mode: number;
  path: Buffer;
}

const pad = (n: number) => (512 - (n % 512)) % 512;
const SLASH = Buffer.from("/");

/** The pax record that carries a name the ustar header cannot: any past 100 bytes, or with a byte outside printable ASCII. */
function paxRecord(name: Buffer): Buffer | null {
  if (name.length <= 100 && name.every((b) => b >= 0x20 && b < 0x7f)) return null;
  const body = Buffer.concat([Buffer.from(" path="), name, Buffer.from("\n")]);
  let length = body.length + 1;
  while (String(length).length + body.length !== length) length = String(length).length + body.length;
  return Buffer.concat([Buffer.from(String(length)), body]);
}

function header(name: Buffer, { mode, size, type }: { mode: number; size: number; type: "0" | "5" | "x" }): Buffer {
  const h = Buffer.alloc(512);
  name.copy(h, 0, 0, Math.min(100, name.length));
  const octal = (value: number, at: number, width: number) => h.write(`${value.toString(8).padStart(width - 1, "0")}\0`, at, "latin1");
  octal(mode, 100, 8);
  octal(0, 108, 8);
  octal(0, 116, 8);
  octal(size, 124, 12);
  octal(0, 136, 12);
  h.write("        ", 148, "latin1");
  h.write(type, 156, "latin1");
  h.write("ustar\0", 257, "latin1");
  h.write("00", 263, "latin1");
  let sum = 0;
  for (const b of h) sum += b;
  h.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148, "latin1");
  return h;
}

/**
 * Every regular file and directory under `out`, sorted by name; links, pipes, devices, unreadable folders and files
 * their owner cannot read skipped. The archive's child runs as the job uid, which owns every file here, so a file
 * without its owner's read bit would fail to open half way through the archive.
 */
function walk(out: string): { entries: Entry[]; skipped: number } | null {
  let root: Stats;
  try {
    root = lstatSync(out);
  } catch {
    return null;
  }
  if (!root.isDirectory()) return { entries: [], skipped: 1 };
  const entries: Entry[] = [];
  let skipped = 0;
  const base = Buffer.from(out);
  const stack: Buffer[] = [Buffer.alloc(0)];
  while (stack.length) {
    const rel = stack.pop()!;
    const dir = rel.length ? Buffer.concat([base, SLASH, rel]) : base;
    let names: Buffer[];
    try {
      names = readdirSync(dir, { encoding: "buffer" });
    } catch {
      skipped++;
      continue;
    }
    for (const name of names) {
      const relName = rel.length ? Buffer.concat([rel, SLASH, name]) : name;
      const path = Buffer.concat([base, SLASH, relName]);
      let st: Stats;
      try {
        st = lstatSync(path);
      } catch {
        skipped++;
        continue;
      }
      // A hard link is a second name for the same file: neither name goes in, so the archive holds no shared data.
      if (st.isFile() && st.nlink === 1 && st.mode & 0o400) entries.push({ name: relName, dir: false, size: st.size, mode: st.mode & 0o111 ? 0o755 : 0o644, path });
      else if (st.isDirectory()) {
        entries.push({ name: Buffer.concat([relName, SLASH]), dir: true, size: 0, mode: 0o755, path });
        stack.push(relName);
      } else skipped++;
    }
  }
  entries.sort((a, b) => Buffer.compare(a.name, b.name));
  return { entries, skipped };
}

function archiveChild(out: string, max: number, mode: string) {
  const found = walk(out);
  if (!found) return void writeSync(1, JSON.stringify({ size: 0, entries: 0, skipped: 0 }));
  const { entries, skipped } = found;
  let size = 1024;
  for (const e of entries) {
    const pax = paxRecord(e.name);
    size += (pax ? 512 + pax.length + pad(pax.length) : 0) + 512 + e.size + pad(e.size);
  }
  if (mode === "measure") return void writeSync(1, JSON.stringify({ size, entries: entries.length, skipped }));
  if (size > max) process.exit(EXIT.size);
  const put = (bytes: Buffer) => {
    for (let at = 0; at < bytes.length; ) at += writeSync(1, bytes, at);
  };
  const buffer = Buffer.alloc(1 << 20);
  for (const e of entries) {
    const pax = paxRecord(e.name);
    if (pax) put(Buffer.concat([header(Buffer.from("pax"), { mode: 0o644, size: pax.length, type: "x" }), pax, Buffer.alloc(pad(pax.length))]));
    put(header(e.name, { mode: e.mode, size: e.size, type: e.dir ? "5" : "0" }));
    if (e.dir) continue;
    const fd = openSync(e.path, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      if (fstatSync(fd).size !== e.size) process.exit(EXIT.malformed);
      for (let left = e.size; left > 0; ) {
        const n = readSync(fd, buffer, 0, Math.min(buffer.length, left), null);
        if (n === 0) process.exit(EXIT.malformed);
        put(buffer.subarray(0, n));
        left -= n;
      }
    } finally {
      closeSync(fd);
    }
    put(Buffer.alloc(pad(e.size)));
  }
  put(Buffer.alloc(1024));
}

// The unpack: a tar from the desk into /work/out, by a child running as the unpack uid.

/** Reads stdin exactly, blocking; null at a clean end before any byte of what was asked. */
class Input {
  #buffer = Buffer.alloc(0);
  #ended = false;

  read(n: number): Buffer | null {
    while (this.#buffer.length < n && !this.#ended) {
      const chunk = Buffer.alloc(1 << 16);
      let got = 0;
      try {
        got = readSync(0, chunk, 0, chunk.length, null);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EAGAIN") throw error;
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);
        continue;
      }
      if (got === 0) this.#ended = true;
      else this.#buffer = Buffer.concat([this.#buffer, chunk.subarray(0, got)]);
    }
    if (this.#buffer.length === 0 && this.#ended) return null;
    if (this.#buffer.length < n) process.exit(EXIT.size);
    const out = this.#buffer.subarray(0, n);
    this.#buffer = this.#buffer.subarray(n);
    return out;
  }

  /** Hands `n` bytes to `sink` in pieces, then skips the padding after them. */
  copy(n: number, sink: (chunk: Buffer) => void) {
    for (let left = n; left > 0; ) {
      const chunk = this.read(Math.min(left, 1 << 16));
      if (!chunk) process.exit(EXIT.size);
      sink(chunk);
      left -= chunk.length;
    }
    if (pad(n) && !this.read(pad(n))) process.exit(EXIT.size);
  }

  /** Reads to the end, whatever is left: what follows the end blocks is not looked at. */
  drain() {
    while (!this.#ended || this.#buffer.length) {
      this.#buffer = Buffer.alloc(0);
      if (!this.#ended) this.read(1);
    }
  }
}

const octalAt = (h: Buffer, at: number, width: number) => {
  const text = h.subarray(at, at + width).toString("latin1").replace(/[\0 ]+$/, "").trim();
  if (!/^[0-7]{1,12}$/.test(text)) process.exit(EXIT.malformed);
  return parseInt(text, 8);
};

/** A name inside `out` that names nothing outside it: relative, with no empty, `.` or `..` part. */
function safeName(name: Buffer): Buffer[] | null {
  const parts: Buffer[] = [];
  let start = 0;
  const end = name.length && name[name.length - 1] === 0x2f ? name.length - 1 : name.length;
  if (!end || name[0] === 0x2f || name.includes(0)) return null;
  for (let i = 0; i <= end; i++) {
    if (i < end && name[i] !== 0x2f) continue;
    const part = name.subarray(start, i);
    if (!part.length || part.equals(Buffer.from(".")) || part.equals(Buffer.from(".."))) return null;
    parts.push(part);
    start = i + 1;
  }
  return parts;
}

function unpackChild(out: string, max: number) {
  try {
    mkdirSync(out, { mode: 0o755 });
  } catch {
    process.exit(EXIT.busy);
  }
  const input = new Input();
  const base = Buffer.from(out);
  let total = 0;
  let entries = 0;
  let skipped = 0;
  let longName: Buffer | null = null;
  for (;;) {
    const h = input.read(512);
    if (!h || h.every((b) => b === 0)) break;
    let sum = 0;
    for (let i = 0; i < 512; i++) sum += i >= 148 && i < 156 ? 32 : h[i]!;
    if (sum !== octalAt(h, 148, 8)) process.exit(EXIT.malformed);
    const type = String.fromCharCode(h[156]!);
    const size = octalAt(h, 124, 12);
    if (type === "x") {
      if (size > 1 << 20) process.exit(EXIT.malformed);
      const records: Buffer[] = [];
      input.copy(size, (chunk) => void records.push(chunk));
      const pax = Buffer.concat(records);
      for (let at = 0; at < pax.length; ) {
        const space = pax.indexOf(0x20, at);
        const length = Number(pax.subarray(at, space).toString("latin1"));
        if (space < 0 || !Number.isInteger(length) || length <= 0 || at + length > pax.length) process.exit(EXIT.malformed);
        const record = pax.subarray(space + 1, at + length - 1);
        if (record.subarray(0, 5).toString("latin1") === "path=") longName = Buffer.from(record.subarray(5));
        at += length;
      }
      continue;
    }
    const ustar = h.subarray(0, 100);
    const prefix = h.subarray(345, 500);
    const short = Buffer.from(ustar.subarray(0, ustar.indexOf(0) < 0 ? 100 : ustar.indexOf(0)));
    const before = prefix.subarray(0, prefix.indexOf(0) < 0 ? 155 : prefix.indexOf(0));
    const name = longName ?? (before.length ? Buffer.concat([before, SLASH, short]) : short);
    longName = null;
    const parts = type === "0" || type === "\0" || type === "5" ? safeName(name) : null;
    if (!parts) {
      skipped++;
      input.copy(size, () => {});
      continue;
    }
    if (type !== "5" && size > max - total) process.exit(EXIT.size);
    let dir = base;
    let usable = true;
    for (const part of type === "5" ? parts : parts.slice(0, -1)) {
      dir = Buffer.concat([dir, SLASH, part]);
      try {
        mkdirSync(dir, { mode: 0o755 });
      } catch {
        if (!lstatSync(dir, { throwIfNoEntry: false })?.isDirectory()) usable = false;
      }
    }
    if (type === "5" || !usable) {
      if (usable) entries++;
      else skipped++;
      input.copy(size, () => {});
      continue;
    }
    const mode = octalAt(h, 100, 8) & 0o111 ? 0o755 : 0o644;
    let fd: number;
    try {
      fd = openSync(Buffer.concat([dir, SLASH, parts.at(-1)!]), constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, mode);
    } catch {
      skipped++;
      input.copy(size, () => {});
      continue;
    }
    input.copy(size, (chunk) => {
      for (let at = 0; at < chunk.length; ) at += writeSync(fd, chunk, at);
    });
    closeSync(fd);
    total += size;
    entries++;
  }
  input.drain();
  writeSync(1, JSON.stringify({ entries, skipped }));
}


if (import.meta.main) {
  const [mode, ...args] = process.argv.slice(2);
  if (mode === "serve") {
    let options: Options;
    try {
      options = optionsOf(args);
    } catch (error) {
      log((error as Error).message);
      process.exit(64);
    }
    await serve(options);
  } else if (mode === "archive") archiveChild(args[0]!, Number(args[1]), args[2]!);
  else if (mode === "unpack") unpackChild(args[0]!, Number(args[1]));
  // Takes unpacked files out again, as the uid that wrote them.
  else if (mode === "clear") rmSync(args[0]!, { recursive: true, force: true });
  else {
    log("usage: supervisor.ts serve|archive|unpack|clear");
    process.exit(64);
  }
}
