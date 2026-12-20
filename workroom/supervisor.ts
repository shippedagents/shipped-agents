/**
 * The workroom's supervisor. In the workroom image it runs under tini as root with only CAP_SETUID, CAP_SETGID and
 * CAP_SYS_RESOURCE, speaks the desk's protocol on its stdin and stdout (src/workroom/protocol.ts is the desk's side),
 * runs each command as the slot's job uid, and kills every process of that uid before it answers. It needs nothing but
 * Node: the image copies this file and scrub.ts.
 *
 *   supervisor.ts serve --instance ID --job-uid N --unpack-uid M --kind build|acceptance
 *   supervisor.ts serve --instance ID --kind build|acceptance --plain DIR
 *   supervisor.ts serve --vm [--browser FILE]
 *   supervisor.ts serve --plain DIR --setup [--browser FILE]
 *
 * With `--plain` it runs on an ordinary machine as the user who starts it, with DIR/work and DIR/in for /work and /in,
 * and kills a command by its process group: the protocol's tests run it so, without a container. It refuses to run so
 * as root.
 *
 * With `--vm` it runs in a runner's VM (deploy/runner/) as real root, with the VM's own uids: the job 20000, its
 * background commands 20001 (in the job's group, so they share /work), the acceptance unpack 20100 and the browser
 * service 20200. Before any frame it says hello to the runner and reads the workroom's setup, one JSON line each way
 * (src/runner/wire.ts): which workroom it is, whether it has network and a browser, and the hire's test secrets, which
 * it keeps in memory alone. Then it speaks protocol 2 as well as 1. `--setup` does the same on a plain machine, with
 * DIR/evidence for /evidence, for the tests. FILE is the browser service (workroom/browser/main.ts by default).
 *
 * Its own children, started as the job, unpack or browser uid:
 *
 *   supervisor.ts archive DIR MAX measure|send [scan]   a deterministic tar of DIR on stdout, or its size alone; with
 *                                                        scan, the files holding a secret given on stdin left out
 *   supervisor.ts unpack OUT MAX                         a tar from stdin into OUT, refused past MAX bytes
 */
import { spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { accessSync, chmodSync, chownSync, closeSync, constants, fstatSync, lstatSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, readSync, rmSync, unlinkSync, writeSync, type Stats } from "node:fs";
import { Socket } from "node:net";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { Writable } from "node:stream";
import { fileURLToPath } from "node:url";
import { Finder, patternsOf, Scrubber, scrubJson, scrubText, type Pattern } from "./scrub.ts";

export const PROTOCOL = 1;
/** A runner workroom's protocol: version 1, and background commands, browser actions and the evidence archive. */
export const RUNNER_PROTOCOL = 2;
export const FRAME_MAX = 1 << 20;
export const OUTPUT_MAX = 64 << 20;
/** The most a browser result may be, as its JSON. */
export const BROWSED_MAX = 256 << 10;
/** The runner's setup, as src/runner/wire.ts gives it; the tests hold these to that file. */
export const GUEST_LINE_MAX = 1 << 16;
export const SITES_MAX = 5;
export const SECRET_BYTES_MAX = 4096;
export const SECRET_NAME = /^[A-Z][A-Z0-9_]{0,63}$/;
export const RESERVED_NAMES: ReadonlySet<string> = new Set(["PATH", "HOME", "TMPDIR", "LANG", "HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY", "NODE_USE_ENV_PROXY", "PYTHONSAFEPATH", "PYTHONNOUSERSITE"]);
/** Background commands alive at once. */
export const SPAWNED_MAX = 4;
/** A runner VM's uids, as deploy/runner/Dockerfile makes them. Background commands take the job's group. */
export const VM_UIDS = { job: 20_000, background: 20_001, unpack: 20_100, browser: 20_200 } as const;
const VM_GROUP = VM_UIDS.job;
const TIMEOUT_MAX = 600_000;
const INPUTS_MAX = 256 << 20;
/** An input's name as the terms give it, or one of the acceptance checks' places. */
const INPUT_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;
const CHECK_NAME = /^checks\/[1-5]$/;
const JOB_NPROC = 128;
/** Chromium runs a few hundred threads, and the kernel counts each against the uid's processes. */
const BROWSER_NPROC = 4_096;
/** Long enough for Chromium's first start in a fresh VM, fonts and all. */
const BROWSER_START_MS = 90_000;
/** How much longer than an action's own timeout the browser service gets to answer, inside the desk's grace. */
const BROWSE_GRACE_MS = 5_000;
const BROWSER_LINE_MAX = 4 << 20;
/** How long the evidence archive waits for an action the browser is still finishing. */
const BROWSER_IDLE_MS = 60_000;
const BROWSER_HOME = "/var/lib/sa-browser";
/** The uid the kill helper keeps as its real and saved uid, so the job it kills can neither signal nor trace it. */
const NOBODY = 65534;
const EMPTY_SHA256 = createHash("sha256").digest("hex");
const SELF = fileURLToPath(import.meta.url);
const NODE = [process.execPath, "--disable-warning=ExperimentalWarning", SELF];
/** How the archive and unpack children end, and which refusal each means. */
const EXIT = { ok: 0, size: 3, malformed: 4, busy: 5 } as const;
const BASE_ENV = { PATH: "/usr/local/bin:/usr/bin:/bin", HOME: "/work", TMPDIR: "/work/.tmp", LANG: "C.UTF-8" };
/**
 * A runner VM's way out: a forwarder on this port to the runner's allow-list proxy. curl reads only the lowercase
 * `http_proxy`, so each variable is there in both cases.
 */
const PROXY = "http://127.0.0.1:3128";
const PROXY_ENV = { HTTPS_PROXY: PROXY, HTTP_PROXY: PROXY, NO_PROXY: "localhost,127.0.0.1", https_proxy: PROXY, http_proxy: PROXY, no_proxy: "localhost,127.0.0.1", NODE_USE_ENV_PROXY: "1" };

/**
 * Starts a program as another uid, the way every workroom process starts: out-of-memory score 1000, written while still
 * root with CAP_SYS_RESOURCE, so the kernel keeps 1000 as the least the program and every child of it may set, and the
 * out-of-memory killer takes a job process before the supervisor; the capability goes with the uid change, and
 * no-new-privileges keeps it gone (docker sets it for a container; `nnp` sets it in a VM). A cap on the uid's
 * processes, no supplementary groups, and the working directory and environment its spec names.
 *
 * The spec is the first argument. Variables that may not show in a command line, the hire's secrets, come on fd 3. With
 * `tmp: "job"` the environment's TMPDIR is made if missing. With `tmp: "check"` an acceptance check gets a TMPDIR made
 * for it alone: it shares /work with the checks before it, and nothing else they could leave behind, since its HOME is
 * the image's empty, read-only /home/check and Python reads no user site. With `log`, the program's output goes to that
 * file, made by the uid itself.
 */
const BECOME = `
import json, os, resource, sys
spec, argv = json.loads(sys.argv[1]), sys.argv[2:]
env = spec["env"]
if spec.get("private"):
    with os.fdopen(3, "rb") as f:
        env.update(json.loads(f.read()))
with open("/proc/self/oom_score_adj", "w") as f:
    f.write("1000")
resource.setrlimit(resource.RLIMIT_NPROC, (spec["nproc"], spec["nproc"]))
if spec.get("nnp"):
    import ctypes
    if ctypes.CDLL(None, use_errno=True).prctl(38, 1, 0, 0, 0) != 0:
        sys.exit("no_new_privs could not be set")
os.setgroups([])
os.setresgid(spec["gid"], spec["gid"], spec["gid"])
os.setresuid(spec["uid"], spec["uid"], spec["uid"])
if "umask" in spec:
    os.umask(spec["umask"])
os.chdir(spec["cwd"])
if spec.get("tmp") == "job":
    try:
        os.mkdir(env["TMPDIR"], 0o700)
    except OSError:
        pass
if spec.get("tmp") == "check":
    import tempfile
    env["TMPDIR"] = tempfile.mkdtemp(prefix=".tmp-", dir="/work")
if "log" in spec:
    os.makedirs(os.path.dirname(spec["log"]), 0o2775, exist_ok=True)
    fd = os.open(spec["log"], os.O_WRONLY | os.O_CREAT | os.O_APPEND | os.O_NOFOLLOW, 0o664)
    os.dup2(fd, 1)
    os.dup2(fd, 2)
    os.close(fd)
os.execve(argv[0], argv, env)
`;

interface Become {
  uid: number;
  gid: number;
  nproc: number;
  cwd: string;
  env: Record<string, string>;
  umask?: number;
  nnp?: boolean;
  tmp?: "job" | "check";
  log?: string;
}

/**
 * Kills every process of `uid` in this PID namespace with kill(-1, SIGKILL), again until /proc shows none; with `stop`
 * or `cont`, stops or continues them once. It acts as the uid (its effective uid) with nobody as its real and saved
 * uid, so the job's processes cannot signal or trace it while it works, and it has the supervisor's unlimited process
 * count, so it starts when the job is at its limit.
 */
const KILL = `
import os, sys, time
uid = int(sys.argv[1])
how = sys.argv[2]
os.setgroups([])
os.setresgid(${NOBODY}, ${NOBODY}, ${NOBODY})
os.setresuid(${NOBODY}, uid, ${NOBODY})
if how != "kill":
    try:
        os.kill(-1, 19 if how == "stop" else 18)
    except ProcessLookupError:
        pass
    sys.exit(0)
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

/** `argv` started through BECOME. `secrets`, when there are any, reach it on fd 3 and never its command line. */
function become(spec: Become, argv: string[], { stdin = "ignore", stdout = "pipe", secrets = {} }: { stdin?: "ignore" | "pipe"; stdout?: "ignore" | "pipe"; secrets?: Record<string, string> } = {}): ChildProcess {
  const sealed = Object.keys(secrets).length > 0;
  const child = spawn("/usr/bin/python3", ["-I", "-S", "-c", BECOME, JSON.stringify({ ...spec, private: sealed }), ...argv], { cwd: "/", env: {}, detached: true, stdio: [stdin, stdout, "pipe", ...(sealed ? (["pipe"] as const) : [])] });
  if (sealed) {
    const fd3 = child.stdio[3] as Writable;
    // A child that dies before reading its secrets closes the pipe; its exit is what the caller hears about.
    fd3.on("error", () => {});
    fd3.end(JSON.stringify(secrets));
  }
  return child;
}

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
  }

  /** Starts reading the desk's stream, `first` being what came after the runner's setup line. */
  start(first: Buffer = Buffer.alloc(0)) {
    const input = this.#input;
    input.on("data", (chunk: Buffer) => this.#take(chunk));
    input.on("end", () => this.#stop(null));
    input.on("error", () => this.#stop(null));
    input.on("close", () => this.#stop(null));
    if (first.length) this.#take(first);
    input.resume();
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

// The runner's setup, before the frames.

export interface Setup {
  instance: string;
  kind: "build" | "acceptance";
  until: number;
  browser: boolean;
  network: boolean;
  sites: string[];
  secrets: Record<string, string>;
}

const SETUP_KEYS = ["type", "instance", "kind", "until", "browser", "network", "sites", "secrets"];

/** The runner's setup line, checked as src/runner/wire.ts's setupSchema checks it, or why it is not one. */
export function setupOf(line: string): Setup | string {
  let body: unknown;
  try {
    body = JSON.parse(line);
  } catch {
    return "The setup line is not JSON.";
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) return "The setup line is not a JSON object.";
  const s = body as Record<string, unknown>;
  const unknown = Object.keys(s).find((key) => !SETUP_KEYS.includes(key));
  if (unknown !== undefined) return `The setup names ${JSON.stringify(unknown.slice(0, 40))}, which a setup does not take.`;
  if (s.type !== "setup") return "The line is not a setup.";
  if (typeof s.instance !== "string" || !/^[0-9a-f]{32}$/.test(s.instance)) return "The setup's instance is not 32 lowercase hex characters.";
  if (s.kind !== "build" && s.kind !== "acceptance") return "The setup's kind is not build or acceptance.";
  if (!Number.isInteger(s.until) || (s.until as number) < 0) return "The setup's until is not a time in unix seconds.";
  if (typeof s.browser !== "boolean" || typeof s.network !== "boolean") return "The setup's browser and network are not both true or false.";
  if (!Array.isArray(s.sites) || s.sites.length > SITES_MAX || !s.sites.every((site) => typeof site === "string")) return `The setup's sites are not a list of up to ${SITES_MAX} host names.`;
  if (!s.secrets || typeof s.secrets !== "object" || Array.isArray(s.secrets)) return "The setup's secrets are not an object of names and values.";
  for (const [name, value] of Object.entries(s.secrets)) {
    if (!SECRET_NAME.test(name) || RESERVED_NAMES.has(name)) return `The setup names a secret ${JSON.stringify(name.slice(0, 70))}, which is not a name a secret may take.`;
    if (typeof value !== "string" || value.length > SECRET_BYTES_MAX) return `The secret ${name} is not a text of up to ${SECRET_BYTES_MAX} characters.`;
  }
  return { instance: s.instance, kind: s.kind, until: s.until as number, browser: s.browser, network: s.network, sites: s.sites as string[], secrets: s.secrets as Record<string, string> };
}

/** The first line on `input` and what came after it; `long` past `max` bytes, null when the stream ends first. */
function lineOf(input: Socket, max: number): Promise<{ line: string; rest: Buffer } | "long" | null> {
  return new Promise((resolve) => {
    const held: Buffer[] = [];
    let size = 0;
    const done = (value: { line: string; rest: Buffer } | "long" | null) => {
      input.off("data", take);
      input.off("end", ended);
      input.off("close", ended);
      input.pause();
      resolve(value);
    };
    const ended = () => done(null);
    const take = (chunk: Buffer) => {
      const at = chunk.indexOf(0x0a);
      if (at < 0) {
        held.push(chunk);
        size += chunk.length;
        if (size > max) done("long");
        return;
      }
      if (size + at > max) return done("long");
      done({ line: Buffer.concat([...held, chunk.subarray(0, at)]).toString("utf8"), rest: Buffer.from(chunk.subarray(at + 1)) });
    };
    input.on("data", take);
    input.once("end", ended);
    input.once("close", ended);
  });
}

// The browser service.

/** A browser result for an action the service did not answer, shaped as src/runner/browser.ts's browserResultSchema. */
export function failedResult(action: Record<string, unknown>, code: "timeout" | "browser_failed", message: string): Record<string, unknown> {
  return {
    step: 0,
    session: typeof action.session === "string" ? action.session.slice(0, 32) : null,
    url: null,
    title: null,
    status: null,
    snapshot: "",
    checks: { overflowX: false, brokenImages: 0, smallTargets: null, captcha: false },
    console: [],
    failed: [],
    blocked: [],
    wallet: [],
    screenshot: null,
    video: null,
    address: null,
    error: { code, message },
  };
}

/** A result brought under `BROWSED_MAX`: its snapshot cut first, then its lists emptied. */
export function fitted(result: Record<string, unknown>): Record<string, unknown> {
  let fit = result;
  for (let tries = 0; tries < 8 && JSON.stringify(fit).length > BROWSED_MAX; tries++) {
    const snapshot = typeof fit.snapshot === "string" ? fit.snapshot : "";
    fit = { ...fit, snapshot: snapshot.slice(0, Math.floor(snapshot.length / 2)) };
  }
  if (JSON.stringify(fit).length <= BROWSED_MAX) return fit;
  return { ...fit, snapshot: "", console: [], failed: [], blocked: [], wallet: [] };
}

/**
 * The browser service (workroom/browser/), a child taking one JSON line per action on its stdin and answering one per
 * result on its stdout. Its first line gives it the sites, the network and the secrets; it answers with its test
 * wallet's address once Chromium is up. Nothing else can reach it: it has no socket.
 */
class Browser {
  readonly #child: ChildProcess;
  readonly #waiting = new Map<number, (line: Record<string, unknown>) => void>();
  /** Actions sent and not answered yet, those the supervisor stopped waiting for included. */
  readonly #busy = new Set<number>();
  #next = 1;
  #gone: string | null = null;
  #stderr = "";

  private constructor(child: ChildProcess) {
    this.#child = child;
    let held = "";
    child.stdout!.setEncoding("utf8");
    child.stdout!.on("data", (chunk: string) => {
      held += chunk;
      for (let at = held.indexOf("\n"); at >= 0; at = held.indexOf("\n")) {
        const line = held.slice(0, at);
        held = held.slice(at + 1);
        this.#hear(line);
      }
      if (held.length > BROWSER_LINE_MAX) this.#end(`it sent a line over ${BROWSER_LINE_MAX} bytes`);
    });
    child.stderr!.on("data", (chunk: Buffer) => void (this.#stderr = (this.#stderr + chunk.toString("utf8")).slice(-2_000)));
    child.stdin!.on("error", () => this.#end("its input closed"));
    child.once("error", (error) => this.#end(`it could not start: ${error.message}`));
    child.once("exit", (code, signal) => this.#end(`it ended with ${signal ?? code}${this.#stderr.trim() ? `: ${this.#stderr.trim().split("\n").at(-1)!.slice(0, 200)}` : ""}`));
  }

  static async start(child: ChildProcess, first: Record<string, unknown>): Promise<{ browser: Browser; wallet: string | null } | string> {
    const browser = new Browser(child);
    const ready = browser.#wait(0, BROWSER_START_MS);
    child.stdin!.write(`${JSON.stringify(first)}\n`);
    const line = await ready;
    if (line.ready === true && (line.wallet === null || typeof line.wallet === "string")) return { browser, wallet: line.wallet };
    await browser.stop();
    if (typeof line.why === "string") return line.why;
    return line.timeout ? `it was not ready within ${BROWSER_START_MS / 1000} s` : (browser.#gone ?? "it did not say it was ready");
  }

  #hear(text: string) {
    let line: unknown;
    try {
      line = JSON.parse(text);
    } catch {
      return this.#end("it sent a line that was not JSON");
    }
    const id = (line as { id?: unknown } | null)?.id;
    if (typeof id !== "number") return;
    this.#busy.delete(id);
    this.#waiting.get(id)?.(line as Record<string, unknown>);
  }

  #end(why: string) {
    if (this.#gone) return;
    this.#gone = why;
    if (this.#child.exitCode === null && this.#child.signalCode === null) this.#child.kill("SIGKILL");
    for (const wake of [...this.#waiting.values()]) wake({ gone: why });
  }

  #wait(id: number, ms: number): Promise<Record<string, unknown>> {
    if (this.#gone) return Promise.resolve({ gone: this.#gone });
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.#waiting.delete(id);
        resolve({ timeout: true });
      }, ms);
      this.#waiting.set(id, (line) => {
        clearTimeout(timer);
        this.#waiting.delete(id);
        resolve(line);
      });
    });
  }

  async request(action: Record<string, unknown>, timeoutMs: number): Promise<Record<string, unknown>> {
    const id = this.#next++;
    const answered = this.#wait(id, timeoutMs + BROWSE_GRACE_MS);
    if (!this.#gone) {
      this.#busy.add(id);
      this.#child.stdin!.write(`${JSON.stringify({ id, action, timeoutMs })}\n`);
    }
    const line = await answered;
    const result = line.result;
    if (result && typeof result === "object" && !Array.isArray(result)) return result as Record<string, unknown>;
    if (line.timeout) return failedResult(action, "timeout", `The browser did not answer within ${Math.round(timeoutMs / 1000)} s.`);
    if (!line.gone) return failedResult(action, "browser_failed", "The browser failed on that action.");
    log(`the browser service stopped: ${String(line.gone).slice(0, 300)}`);
    return failedResult(action, "browser_failed", "The browser stopped working. Its earlier screenshots and recordings are kept.");
  }

  /**
   * Resolves once the service has answered every action it was sent, or after `ms`: an action the supervisor gave up
   * waiting for may still be writing evidence, and the evidence archive must not be made while it does.
   */
  async idle(ms: number) {
    for (const until = Date.now() + ms; this.#busy.size && !this.#gone && Date.now() < until; ) await new Promise((resolve) => setTimeout(resolve, 100));
  }

  /** Ends the service: its input closed, so it closes every session and Chromium, and killed if it takes too long. */
  async stop() {
    if (this.#child.exitCode !== null || this.#child.signalCode !== null) return;
    const exited = once(this.#child, "exit");
    this.#child.stdin!.end();
    const timer = setTimeout(() => this.#child.kill("SIGKILL"), 15_000);
    await exited;
    clearTimeout(timer);
  }
}

// The supervisor.

interface Options {
  /** From the command line, or null when the runner's setup gives it. */
  instance: string | null;
  kind: "build" | "acceptance";
  /** The job's uid and the unpack step's; null on a plain machine. */
  uids: { job: number; unpack: number } | null;
  /** In a runner's VM, with its fixed uids. */
  vm: boolean;
  /** Reads the runner's setup before the frames. */
  setup: boolean;
  work: string;
  input: string;
  evidence: string;
  /** The browser service's entry file. */
  browser: string;
}

function optionsOf(args: string[]): Options {
  const value = (name: string) => {
    const at = args.indexOf(name);
    return at >= 0 ? args[at + 1] : undefined;
  };
  const plain = value("--plain");
  const vm = args.includes("--vm");
  const setup = vm || args.includes("--setup");
  const browser = value("--browser") ?? join(dirname(SELF), "browser", "main.ts");
  if (vm) {
    if (plain !== undefined) throw new Error("--vm and --plain do not go together.");
    if (process.getuid?.() !== 0) throw new Error("--vm runs as root, in a runner's VM.");
    return { instance: null, kind: "build", uids: { job: VM_UIDS.job, unpack: VM_UIDS.unpack }, vm, setup, work: "/work", input: "/in", evidence: "/evidence", browser };
  }
  if (setup) {
    if (plain === undefined) throw new Error("--setup goes with --plain DIR; in a runner's VM, use --vm.");
    if (process.getuid?.() === 0) throw new Error("--plain never runs as root.");
    return { instance: null, kind: "build", uids: null, vm, setup, work: `${plain}/work`, input: `${plain}/in`, evidence: `${plain}/evidence`, browser };
  }
  const instance = value("--instance");
  const kind = value("--kind") ?? "build";
  if (!instance || !/^[0-9a-f]{32}$/.test(instance)) throw new Error("--instance is 32 hex characters.");
  if (kind !== "build" && kind !== "acceptance") throw new Error("--kind is build or acceptance.");
  if (plain !== undefined) {
    if (process.getuid?.() === 0) throw new Error("--plain never runs as root.");
    return { instance, kind, uids: null, vm, setup, work: `${plain}/work`, input: `${plain}/in`, evidence: `${plain}/evidence`, browser };
  }
  const uid = (name: string) => {
    const n = Number(value(name));
    if (!Number.isInteger(n) || n < 1_000 || n === NOBODY || n > 2 ** 31 - 1) throw new Error(`${name} is a uid of 1000 or more, other than ${NOBODY}.`);
    return n;
  };
  return { instance, kind, uids: { job: uid("--job-uid"), unpack: uid("--unpack-uid") }, vm, setup, work: "/work", input: "/in", evidence: "/evidence", browser };
}

async function serve(options: Options) {
  if (!options.uids) for (const dir of [options.work, options.input]) mkdirSync(dir, { recursive: true });
  if (options.setup && !options.vm) mkdirSync(options.evidence, { recursive: true });
  const output = new Socket({ fd: 1, readable: false, writable: true });
  const input = new Socket({ fd: 0, readable: true, writable: false });
  const frames = new Frames(input);
  let instance = options.instance ?? "";
  let kind = options.kind;
  /** The runner's setup, in a runner workroom. */
  let runner: Setup | null = null;
  let patterns: Pattern[] = [];
  let version: 1 | 2 = PROTOCOL;
  let browser: Browser | null = null;
  /** The plain runner's current command, killed by its process group. */
  let group: number | null = null;
  /** Background commands alive now, and the process group of every one started, to kill on a plain machine. */
  const alive = new Set<ChildProcess>();
  const groups: number[] = [];

  async function write(bytes: Buffer) {
    if (!output.write(bytes)) await once(output, "drain");
  }
  const answer = (body: Record<string, unknown>) => write(frame("J", Buffer.from(JSON.stringify({ ...body, instance }), "utf8")));
  const line = (body: Record<string, unknown>) => write(Buffer.from(`${JSON.stringify(body)}\n`, "utf8"));

  /** What a runner workroom adds to its commands' environment: the proxy when it has network. */
  const networkEnv = (): Record<string, string> => (runner?.network ? PROXY_ENV : {});
  const secrets = () => runner?.secrets ?? {};

  /** The job's environment on a plain machine, where it runs as this user; a check's as in a workroom, as near as this user can make it. */
  function plainEnv(): Record<string, string> {
    if (kind === "acceptance") {
      const home = join(options.work, ".home");
      mkdirSync(home, { recursive: true });
      chmodSync(home, 0o555);
      return { PATH: "/usr/local/bin:/usr/bin:/bin", HOME: home, TMPDIR: mkdtempSync(join(options.work, ".tmp-")), LANG: "C.UTF-8", PYTHONSAFEPATH: "1", PYTHONNOUSERSITE: "1", ...networkEnv(), ...secrets() };
    }
    const env = { PATH: "/usr/local/bin:/usr/bin:/bin", HOME: options.work, TMPDIR: `${options.work}/.tmp`, LANG: "C.UTF-8" };
    mkdirSync(env.TMPDIR, { recursive: true, mode: 0o700 });
    return { ...env, ...networkEnv(), ...secrets() };
  }

  /**
   * How the job's commands start: as the job uid, an acceptance check with a HOME and TMPDIR of its own. In a VM, in
   * the job's group with umask 0002, so the files of its background commands and its own are open to both.
   */
  function jobSpec(): Become {
    const { job } = options.uids!;
    const base = { uid: job, gid: options.vm ? VM_GROUP : job, nproc: JOB_NPROC, cwd: "/work", ...(options.vm ? { umask: 0o002, nnp: true } : {}) };
    if (kind === "acceptance") return { ...base, env: { ...BASE_ENV, HOME: "/home/check", PYTHONSAFEPATH: "1", PYTHONNOUSERSITE: "1", ...networkEnv() }, tmp: "check" };
    return { ...base, env: { ...BASE_ENV, ...networkEnv() }, tmp: "job" };
  }

  /** A command, as `bash -c` under the slot's job uid the way every job process starts; on a plain machine, as this user. */
  function shell(command: string): ChildProcess {
    const stdio: ["ignore", "pipe", "pipe"] = ["ignore", "pipe", "pipe"];
    if (!options.uids) {
      const child = spawn("/bin/bash", ["-c", command], { cwd: options.work, env: plainEnv(), detached: true, stdio });
      group = child.pid ?? null;
      return child;
    }
    return become(jobSpec(), ["/bin/bash", "-c", command], { secrets: secrets() });
  }

  /** This file again, as one of its own steps (archive, unpack, clear), under `uid`; on a plain machine, as this user. */
  function step(uid: number, args: string[], stdin: "ignore" | "pipe"): ChildProcess {
    const stdio: ["ignore" | "pipe", "pipe", "pipe"] = [stdin, "pipe", "pipe"];
    if (!options.uids) {
      const child = spawn(process.execPath, [...NODE.slice(1), ...args], { cwd: options.work, env: plainEnv(), detached: true, stdio });
      group = child.pid ?? null;
      return child;
    }
    const browsing = options.vm && uid === VM_UIDS.browser;
    const spec: Become = { uid, gid: options.vm && uid === VM_UIDS.job ? VM_GROUP : uid, nproc: browsing ? BROWSER_NPROC : JOB_NPROC, cwd: browsing ? "/" : "/work", env: BASE_ENV, ...(options.vm ? { nnp: true } : {}) };
    return become(spec, [...NODE, ...args], { stdin });
  }

  /**
   * Kills every process of `uid`, and returns once none is left; a uid it cannot clear ends the workroom. With `stop`
   * or `cont`, stops or continues them instead.
   */
  async function killAll(uid: number, how: "kill" | "stop" | "cont" = "kill") {
    if (!options.uids) {
      if (group !== null && how === "kill") {
        try {
          process.kill(-group, "SIGKILL");
        } catch {}
      }
      return;
    }
    const helper = spawn("/usr/bin/python3", ["-I", "-S", "-c", KILL, String(uid), how], { cwd: "/", env: {}, stdio: ["ignore", "ignore", "pipe"] });
    helper.stderr!.resume();
    const timer = setTimeout(() => helper.kill("SIGKILL"), 30_000);
    const [code] = (await once(helper, "exit")) as [number | null];
    clearTimeout(timer);
    if (code !== 0) throw new Fault(`processes of uid ${uid} outlived the kill helper (it ended with ${code})`);
  }

  const jobUid = () => options.uids?.job ?? 0;
  const unpackUid = () => options.uids?.unpack ?? 0;

  /** Signals every background command: in a VM, every process of the background uid; on a plain machine, their groups. */
  async function background(how: "kill" | "stop" | "cont") {
    if (options.vm) return killAll(VM_UIDS.background, how);
    const signal = how === "kill" ? "SIGKILL" : how === "stop" ? "SIGSTOP" : "SIGCONT";
    for (const pgid of groups) {
      try {
        process.kill(-pgid, signal);
      } catch {}
    }
  }

  /** The runner's setup: hello, the setup line, the browser if it asks for one, and the answer. */
  async function setUp(): Promise<Buffer | "gone" | "failed"> {
    const bootMs = options.vm ? Math.round(Number(readFileSync("/proc/uptime", "utf8").split(" ")[0]) * 1000) : Math.round(process.uptime() * 1000);
    await line({ type: "guest", protocol: RUNNER_PROTOCOL, bootMs });
    const read = await lineOf(input, GUEST_LINE_MAX);
    if (read === null) return "gone";
    const fail = async (why: string) => {
      log(`setup failed: ${why}`);
      await line({ type: "setup-failed", why: why.slice(0, 300) });
      return "failed" as const;
    };
    if (read === "long") return fail(`The setup line is longer than ${GUEST_LINE_MAX} bytes.`);
    const setup = setupOf(read.line);
    if (typeof setup === "string") return fail(setup);
    runner = setup;
    instance = setup.instance;
    kind = setup.kind;
    patterns = patternsOf(setup.secrets);
    // An acceptance workroom's /work is root's and sticky, as the docker launcher makes it: the checks can write there
    // but cannot change or rename /work/out, which the unpack uid owns.
    if (options.vm && kind === "acceptance") {
      chownSync(options.work, 0, 0);
      chmodSync(options.work, 0o1777);
    }
    let wallet: string | null = null;
    if (setup.browser) {
      const started = await Browser.start(browserChild(), { sites: setup.sites, proxy: setup.network ? PROXY : null, secrets: setup.secrets, evidence: options.evidence, sandbox: options.vm });
      if (typeof started === "string") return fail(`The browser could not start: ${scrubText(started, patterns)}`);
      browser = started.browser;
      wallet = started.wallet;
    }
    await line({ type: "setup-ok", wallet });
    return read.rest;
  }

  /** The browser service, as the browser uid in a VM, with Chromium sandboxed; on a plain machine, as this user. */
  function browserChild(): ChildProcess {
    const argv = [process.execPath, "--disable-warning=ExperimentalWarning", options.browser];
    if (!options.vm) {
      const env = { PATH: process.env.PATH ?? BASE_ENV.PATH, HOME: homedir(), TMPDIR: tmpdir(), LANG: "C.UTF-8", ...(process.env.PLAYWRIGHT_BROWSERS_PATH ? { PLAYWRIGHT_BROWSERS_PATH: process.env.PLAYWRIGHT_BROWSERS_PATH } : {}) };
      return spawn(argv[0]!, argv.slice(1), { cwd: options.evidence, env, detached: true, stdio: ["pipe", "pipe", "pipe"] });
    }
    const env = { PATH: BASE_ENV.PATH, HOME: BROWSER_HOME, TMPDIR: `${BROWSER_HOME}/tmp`, LANG: "C.UTF-8", PLAYWRIGHT_BROWSERS_PATH: "/opt/ms-playwright" };
    return become({ uid: VM_UIDS.browser, gid: VM_UIDS.browser, nproc: BROWSER_NPROC, cwd: BROWSER_HOME, env, tmp: "job", nnp: true }, argv, { stdin: "pipe" });
  }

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
    // With secrets set, each stream is scrubbed before it is counted, so the counts the desk checks are of what it got.
    const scrubbers = patterns.length ? { O: new Scrubber(patterns), E: new Scrubber(patterns) } : null;
    const emit = (kind: "O" | "E", bytes: Buffer) => {
      const room = OUTPUT_MAX - counts[kind];
      if (room <= 0 || !bytes.length) return;
      const take = bytes.length > room ? bytes.subarray(0, room) : bytes;
      counts[kind] += take.length;
      for (let at = 0; at < take.length; at += FRAME_MAX) if (!output.write(frame(kind, take.subarray(at, at + FRAME_MAX)))) pause();
      if (counts[kind] >= OUTPUT_MAX && !killedFor) {
        killedFor = "output";
        void kill().catch(() => {});
      }
    };
    const closed = streams.map(([kind, stream]) => {
      stream.on("data", (chunk: Buffer) => emit(kind, scrubbers ? scrubbers[kind].push(chunk) : chunk));
      return once(stream, "close").then(() => {
        if (scrubbers) emit(kind, scrubbers[kind].end());
      });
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

  /** Protocol 2: a command left running in the background, its output in /work/.bg/<n>.log, until the workroom closes. */
  async function spawnBackground(id: number, body: Record<string, unknown>) {
    if (version < RUNNER_PROTOCOL) return answer({ type: "refused", id, code: "unsupported" });
    const { command } = body;
    if (typeof command !== "string" || !command.length || command.length > FRAME_MAX) throw new Fault("a spawn without a command");
    if (alive.size >= SPAWNED_MAX) return answer({ type: "refused", id, code: "limit" });
    const n = groups.length + 1;
    const file = `${options.work}/.bg/${n}.log`;
    // bash cannot take a NUL byte, so a command that says why takes its place, and the log tells the agent.
    const script = command.includes("\0") ? "echo 'The command holds a NUL byte, which bash cannot take.' >&2; exit 126" : command;
    let child: ChildProcess;
    if (!options.uids) {
      mkdirSync(dirname(file), { recursive: true });
      const fd = openSync(file, "a", 0o664);
      try {
        child = spawn("/bin/bash", ["-c", script], { cwd: options.work, env: plainEnv(), detached: true, stdio: ["ignore", fd, fd] });
      } finally {
        closeSync(fd);
      }
    } else {
      const spec: Become = { uid: VM_UIDS.background, gid: VM_GROUP, nproc: JOB_NPROC, cwd: "/work", env: { ...BASE_ENV, ...networkEnv() }, umask: 0o002, nnp: true, log: file };
      child = become(spec, ["/bin/bash", "-c", script], { stdout: "ignore", secrets: secrets() });
      // Only the start can write here: from the exec on, the command's stderr is its log.
      child.stderr!.on("data", (chunk: Buffer) => log(`background command ${n}: ${chunk.toString("utf8").trim().slice(0, 300)}`));
    }
    child.once("error", (error) => log(`background command ${n} could not start: ${error.message}`));
    if (!child.pid) throw new Fault("a background command could not start");
    groups.push(child.pid);
    alive.add(child);
    child.once("exit", () => alive.delete(child));
    return answer({ type: "spawned", id, n, pid: child.pid });
  }

  /** Protocol 2: one browser action, handed to the browser service, its result scrubbed. */
  async function browse(id: number, body: Record<string, unknown>) {
    if (version < RUNNER_PROTOCOL || !browser) return answer({ type: "refused", id, code: "unsupported" });
    const { action, timeoutMs } = body;
    if (!action || typeof action !== "object" || Array.isArray(action)) throw new Fault("a browse without an action");
    if (!Number.isInteger(timeoutMs) || (timeoutMs as number) < 1) throw new Fault("a browse without a timeout");
    const result = await browser.request(action as Record<string, unknown>, Math.min(timeoutMs as number, TIMEOUT_MAX));
    return answer({ type: "browsed", id, result: fitted(scrubJson(result, patterns) as Record<string, unknown>) });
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

  /**
   * Runs one of this file's own children as `uid` and gives back how it ended; its stdout goes to `onData`. Every
   * process of the uid is killed after it, unless `keep`: the evidence archive runs as the browser uid, and the browser
   * service lives on.
   */
  async function child(uid: number, args: string[], onData: (chunk: Buffer) => void | Promise<void>, { feed, keep = false }: { feed?: (stdin: NodeJS.WritableStream) => Promise<void>; keep?: boolean } = {}) {
    const c = step(uid, args, feed ? "pipe" : "ignore");
    let failure = "";
    c.stderr!.on("data", (chunk: Buffer) => void (failure = (failure + chunk.toString("utf8")).slice(-2_000)));
    c.stdin?.on("error", () => {});
    const ended = once(c, "exit") as Promise<[number | null, NodeJS.Signals | null]>;
    // A feed that fails (the desk went away mid-transfer) stops the child, so its output ends and the fault surfaces.
    const fed = (feed ? feed(c.stdin!) : Promise.resolve()).catch(async (error: unknown) => {
      if (keep) c.kill("SIGKILL");
      else await killAll(uid).catch(() => {});
      throw error;
    });
    fed.catch(() => {});
    for await (const chunk of c.stdout! as AsyncIterable<Buffer>) await onData(chunk);
    await fed;
    const [code] = await ended;
    if (!keep) await killAll(uid);
    if (code !== EXIT.ok && failure) log(`${args[0]} ended with ${code}: ${failure.trim().split("\n").at(-1)}`);
    return code;
  }

  /**
   * A deterministic tar of /work/out, or on a runner workroom of the browser's /evidence. With secrets set, a file that
   * holds one, in its bytes or its name, is left out and counted as withheld. Background commands are stopped while the
   * archive is made and sent, so the bytes measured are the bytes sent.
   */
  async function archive(id: number, body: Record<string, unknown>) {
    const { max, dir = "out" } = body;
    if (!Number.isInteger(max) || (max as number) < 0) throw new Fault("an archive without its max");
    if (dir !== "out" && dir !== "evidence") throw new Fault("an archive of a folder other than out or evidence");
    if (dir === "evidence" && (version < RUNNER_PROTOCOL || !options.setup)) return answer({ type: "refused", id, code: "unsupported" });
    const evidence = dir === "evidence";
    if (evidence) await browser?.idle(BROWSER_IDLE_MS);
    const root = evidence ? options.evidence : `${options.work}/out`;
    const uid = evidence ? (options.vm ? VM_UIDS.browser : 0) : jobUid();
    const args = (mode: "measure" | "send") => ["archive", root, String(max), mode, ...(patterns.length ? ["scan"] : [])];
    const scanned = patterns.map((p) => ({ name: p.name, bytes: p.bytes.toString("base64"), folded: p.folded }));
    const run = (mode: "measure" | "send", onData: (chunk: Buffer) => void | Promise<void>) => child(uid, args(mode), onData, { keep: evidence, ...(patterns.length ? { feed: async (stdin: NodeJS.WritableStream) => void stdin.end(JSON.stringify(scanned)) } : {}) });
    const frozen = !evidence && groups.length > 0;
    if (frozen) await background("stop");
    try {
      let measured = "";
      const code = await run("measure", (chunk) => void (measured += chunk.toString("utf8")));
      if (code !== EXIT.ok) throw new Fault(`the archive could not be measured (${code})`);
      const plan = JSON.parse(measured) as { size: number; entries: number; skipped: number; withheld: number };
      // A version 1 desk has no word for withheld files: to it they are skipped.
      const counted = version === RUNNER_PROTOCOL ? { skipped: plan.skipped, withheld: plan.withheld } : { skipped: plan.skipped + plan.withheld };
      if (plan.size === 0 || plan.size > (max as number)) return await answer({ type: "archive", id, size: plan.size, sha256: EMPTY_SHA256, entries: plan.entries, ...counted });
      // The answer carries the hash before the bytes, so the tar is made twice: once to hash, once to send. Nothing in
      // the workroom runs between the two, and the desk checks the bytes it gets against the hash all the same.
      const hash = createHash("sha256");
      let size = 0;
      if ((await run("send", (chunk) => void (hash.update(chunk), (size += chunk.length)))) !== EXIT.ok || size !== plan.size) throw new Fault("the archive came out other than measured");
      await answer({ type: "archive", id, size, sha256: hash.digest("hex"), entries: plan.entries, ...counted });
      let sent = 0;
      const code2 = await run("send", async (chunk) => {
        sent += chunk.length;
        for (let at = 0; at < chunk.length; at += FRAME_MAX) await write(frame("D", chunk.subarray(at, at + FRAME_MAX)));
      });
      if (code2 !== EXIT.ok || sent !== size) throw new Fault("the archive came out other than measured");
    } finally {
      if (frozen) await background("cont");
    }
  }

  async function unpack(id: number, body: Record<string, unknown>) {
    const { size, sha256, max } = body;
    if (!Number.isInteger(size) || (size as number) < 0 || typeof sha256 !== "string" || !Number.isInteger(max) || (max as number) < 0) throw new Fault("an unpack without its size, hash or max");
    if (kind !== "acceptance") throw new Fault("an unpack in a build workroom");
    const hash = createHash("sha256");
    let reply = "";
    const code = await child(unpackUid(), ["unpack", `${options.work}/out`, String(max)], (chunk) => void (reply += chunk.toString("utf8")), {
      feed: async (stdin) => {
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
    });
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
    await browser?.stop();
    if (options.vm) await killAll(VM_UIDS.browser).catch((error: Error) => log(error.message));
    await background("kill").catch((error: Error) => log(error.message));
    await killAll(jobUid()).catch((error: Error) => log(error.message));
    if (options.uids) await killAll(unpackUid()).catch((error: Error) => log(error.message));
    output.end(() => process.exit(code));
    setTimeout(() => process.exit(code), 2_000).unref();
  }

  try {
    let first: Buffer = Buffer.alloc(0);
    if (options.setup) {
      const set = await setUp();
      if (set === "gone") return finish(0);
      if (set === "failed") return finish(2);
      first = set;
    }
    frames.start(first);
    const hello = await frames.next();
    if (!hello) return finish(0);
    const opening = parse(hello);
    if (opening.type !== "hello" || (opening.protocol !== PROTOCOL && opening.protocol !== RUNNER_PROTOCOL)) throw new Fault("the first request was not a hello for protocol 1 or 2");
    if (opening.instance !== instance) throw new Fault("a hello for another workroom");
    // Version 2 needs the runner's setup. Without one the answer is 1, and a desk that asked for 2 knows it is lost.
    version = opening.protocol === RUNNER_PROTOCOL && runner ? RUNNER_PROTOCOL : PROTOCOL;
    await answer({ type: "ready", id: opening.id, protocol: version });
    for (;;) {
      const next = await frames.next();
      if (!next) return finish(0);
      const body = parse(next);
      const id = body.id as number;
      if (body.type === "exec") await exec(id, body);
      else if (body.type === "put") await put(id, body);
      else if (body.type === "archive") await archive(id, body);
      else if (body.type === "unpack") await unpack(id, body);
      else if (body.type === "spawn") await spawnBackground(id, body);
      else if (body.type === "browse") await browse(id, body);
      else if (body.type === "close") {
        await killAll(jobUid());
        await background("kill");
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

// The archive: a deterministic tar of /work/out or /evidence, made by a child running as the uid that wrote it.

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
 * the archive's child cannot read skipped. It runs as the job uid, which owns every file here but a background
 * command's, so a file it could not read would fail to open half way through the archive.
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
      if (st.isFile() && st.nlink === 1 && readable(path)) entries.push({ name: relName, dir: false, size: st.size, mode: st.mode & 0o111 ? 0o755 : 0o644, path });
      else if (st.isDirectory()) {
        entries.push({ name: Buffer.concat([relName, SLASH]), dir: true, size: 0, mode: 0o755, path });
        stack.push(relName);
      } else skipped++;
    }
  }
  entries.sort((a, b) => Buffer.compare(a.name, b.name));
  return { entries, skipped };
}

function readable(path: Buffer) {
  try {
    accessSync(path, constants.R_OK);
    return true;
  } catch {
    return false;
  }
}

/** Whether an entry's name or a file's bytes hold any form of a secret. A folder so named goes with all it holds. */
function holdsSecret(entry: Entry, patterns: Pattern[]): boolean {
  const named = new Finder(patterns);
  named.push(entry.name);
  if (named.found) return true;
  if (entry.dir) return false;
  const finder = new Finder(patterns);
  const fd = openSync(entry.path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const buffer = Buffer.alloc(1 << 20);
    for (let n = readSync(fd, buffer); n > 0 && !finder.found; n = readSync(fd, buffer)) finder.push(buffer.subarray(0, n));
  } finally {
    closeSync(fd);
  }
  return finder.found;
}

/** The archive of `out`. With `scan`, the secrets' forms come on stdin, and a file holding one is left out. */
function archiveChild(out: string, max: number, mode: string, scan: boolean) {
  const patterns = scan ? (JSON.parse(readFileSync(0, "utf8")) as { name: string; bytes: string; folded: boolean }[]).map((p) => ({ name: p.name, bytes: Buffer.from(p.bytes, "base64"), folded: p.folded })) : [];
  const found = walk(out);
  if (!found) return void writeSync(1, JSON.stringify({ size: 0, entries: 0, skipped: 0, withheld: 0 }));
  const { skipped } = found;
  const entries = patterns.length ? found.entries.filter((e) => !holdsSecret(e, patterns)) : found.entries;
  const files = (list: Entry[]) => list.filter((e) => !e.dir).length;
  const withheld = files(found.entries) - files(entries);
  let size = 1024;
  for (const e of entries) {
    const pax = paxRecord(e.name);
    size += (pax ? 512 + pax.length + pad(pax.length) : 0) + 512 + e.size + pad(e.size);
  }
  if (mode === "measure") return void writeSync(1, JSON.stringify({ size, entries: entries.length, skipped, withheld }));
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
  } else if (mode === "archive") archiveChild(args[0]!, Number(args[1]), args[2]!, args[3] === "scan");
  else if (mode === "unpack") unpackChild(args[0]!, Number(args[1]));
  // Takes unpacked files out again, as the uid that wrote them.
  else if (mode === "clear") rmSync(args[0]!, { recursive: true, force: true });
  else {
    log("usage: supervisor.ts serve|archive|unpack|clear");
    process.exit(64);
  }
}
