import { createHash, randomBytes } from "node:crypto";
import type { Hono } from "hono";
import { authorize, checkMac, CLOCK_SKEW_SECONDS, END_HEADER, loadRunnerKeys, MAC_HEADER, OFFSET_HEADER, newRunnerKeys, NO_EGRESS, openSecrets, parseRunnerKeys, type Beat, type Closed, type Open, type Work } from "../src/runner/wire.ts";
import type { BrowserResult } from "../src/runner/browser.ts";
import { frame } from "../src/workroom/protocol.ts";
import { pipe } from "./workroom-fake.ts";

export const IMAGE = "ab".repeat(32);
const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

/** A runner's keys and the settings a desk pins it with. */
export function runnerKeys() {
  const { signPem, sealPem } = newRunnerKeys();
  const own = loadRunnerKeys(signPem, sealPem);
  const secret = randomBytes(32);
  return { own, secret, settings: { keys: parseRunnerKeys(own.pinned), image: IMAGE, secret, waitSeconds: 5 } };
}

export interface Answer {
  status: number;
  headers: Headers;
  bytes: Buffer;
  json: () => Record<string, unknown>;
}

/**
 * The runner as the desk sees it: signed requests to the desk's routes in process, each answer's MAC checked before
 * anything is read of it. `sign` lets a test send a request the desk must refuse.
 */
export function fakeRunner(app: Hono, keys: ReturnType<typeof runnerKeys>, { now = () => Math.floor(Date.now() / 1000) }: { now?: () => number } = {}) {
  const { own, secret } = keys;
  async function send(method: string, path: string, { body, headers = {}, key = own.sign, id = own.id, nonce, at = now(), checked = true }: { body?: Uint8Array; headers?: Record<string, string>; key?: typeof own.sign; id?: string; nonce?: string; at?: number; checked?: boolean } = {}): Promise<Answer> {
    const bytes = body ?? new Uint8Array();
    const auth = authorize({ key, id, method, path, body: bytes, end: headers[END_HEADER] ?? null, now: at, ...(nonce ? { nonce } : {}) });
    const response = await app.request(`http://desk.test${path}`, { method, headers: { "x-runner-auth": auth.header, ...headers }, ...(method === "GET" ? {} : { body: bytes as Uint8Array<ArrayBuffer> }) });
    const got = Buffer.from(await response.arrayBuffer());
    if (checked) checkMac(response.headers.get(MAC_HEADER), { secret, status: response.status, nonce: auth.nonce, body: got, stream: { offset: response.headers.get(OFFSET_HEADER), end: response.headers.get(END_HEADER) }, now: now() });
    return { status: response.status, headers: response.headers, bytes: got, json: () => JSON.parse(got.toString("utf8")) as Record<string, unknown> };
  }
  const json = (value: unknown) => Buffer.from(JSON.stringify(value), "utf8");
  return {
    send,
    beat: (beat: Partial<Beat> = {}) => send("POST", "/v1/runner/beat", { body: json({ version: "test", image: IMAGE, slots: 1, free: 1, accepting: true, why: null, rooms: [], ...beat }) }),
    work: async (wait = 0) => {
      const answer = await send("GET", `/v1/runner/work?wait=${wait}`);
      return answer.json() as unknown as Work;
    },
    opened: (instance: string, { image = IMAGE, wallet = null as string | null } = {}) => send("POST", `/v1/runner/rooms/${instance}/opened`, { body: json({ image, bootMs: 1200, wallet }) }),
    down: (instance: string, offset: number, wait = 0) => send("GET", `/v1/runner/rooms/${instance}/down?offset=${offset}&wait=${wait}`),
    up: (instance: string, offset: number, bytes: Uint8Array, end?: number) => send("POST", `/v1/runner/rooms/${instance}/up?offset=${offset}`, { body: bytes, headers: end === undefined ? {} : { [END_HEADER]: String(end) } }),
    closed: (instance: string, closed: Partial<Closed> = {}) => send("POST", `/v1/runner/rooms/${instance}/closed`, { body: json({ why: "ended", detail: "", egress: NO_EGRESS, ...closed }) }),
    /** The secrets an open carried, as the runner opens them with its own key. */
    secretsOf: (open: Open) => (open.secrets ? openSecrets(own.seal, open.instance, open.secrets) : {}),
    skewed: () => now() + CLOCK_SKEW_SECONDS + 5,
  };
}

export type FakeRunner = ReturnType<typeof fakeRunner>;

/**
 * Relays one workroom's stream between the desk and a guest in the test's hands, as the runner does: it reads down
 * from its offset and writes what came to the guest, and posts what the guest sends up from its own. Stops once the
 * desk ends its side, a request is refused, or `stop` is called.
 */
export function relay(runner: FakeRunner, instance: string, guest: { input: NodeJS.WritableStream; output: NodeJS.ReadableStream }) {
  let stopped = false;
  let downAt = 0;
  let upAt = 0;
  const ended = (async () => {
    while (!stopped) {
      const answer = await runner.down(instance, downAt, 1);
      if (answer.status !== 200 && answer.status !== 204) return answer.status;
      if (answer.bytes.length) {
        guest.input.write(answer.bytes);
        downAt += answer.bytes.length;
      }
      if (answer.headers.get(END_HEADER) !== null && downAt === Number(answer.headers.get(END_HEADER))) return 0;
    }
    return 0;
  })();
  const pushing = (async () => {
    for await (const chunk of guest.output as AsyncIterable<Buffer>) {
      if (stopped) return;
      const answer = await runner.up(instance, upAt, chunk);
      if (answer.status !== 200) return;
      upAt = Number(answer.json().received);
    }
  })();
  return {
    ended,
    pushing,
    stop: () => void (stopped = true),
  };
}

/** A ustar archive as the supervisor writes one: regular files sorted by name, owner and time 0. */
export function tarOf(files: { name: string; bytes: Buffer }[]): Buffer {
  const pad = (n: number) => Buffer.alloc((512 - (n % 512)) % 512);
  const header = (name: string, size: number) => {
    const h = Buffer.alloc(512);
    h.write(name, 0, "utf8");
    const octal = (value: number, at: number, width: number) => h.write(`${value.toString(8).padStart(width - 1, "0")}\0`, at, "latin1");
    octal(0o644, 100, 8);
    octal(0, 108, 8);
    octal(0, 116, 8);
    octal(size, 124, 12);
    octal(0, 136, 12);
    h.write("        ", 148, "latin1");
    h.write("0", 156, "latin1");
    h.write("ustar\0", 257, "latin1");
    h.write("00", 263, "latin1");
    let sum = 0;
    for (const b of h) sum += b;
    h.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148, "latin1");
    return h;
  };
  const parts = [...files].sort((a, b) => a.name.localeCompare(b.name)).flatMap((f) => [header(f.name, f.bytes.length), f.bytes, pad(f.bytes.length)]);
  return Buffer.concat([...parts, Buffer.alloc(1024)]);
}

/** A browser's evidence as the browser service leaves it: two screenshots, a log and its manifest. */
export function evidenceTar(wallet: string | null = null) {
  const shots = [Buffer.from("png one"), Buffer.from("png two, larger")];
  const log = Buffer.from('{"action":"open"}\n');
  const files = [
    { name: "home-1.png", bytes: shots[0]! },
    { name: "home-2.png", bytes: shots[1]! },
    { name: "browser.jsonl", bytes: log },
  ];
  const manifest = {
    wallet,
    files: [
      { name: "home-1.png", bytes: shots[0]!.length, sha256: sha256(shots[0]!), kind: "screenshot", session: "home", step: 1 },
      { name: "home-2.png", bytes: shots[1]!.length, sha256: sha256(shots[1]!), kind: "screenshot", session: "home", step: 2 },
      { name: "browser.jsonl", bytes: log.length, sha256: sha256(log), kind: "log", session: null, step: null },
    ],
    dropped: { screenshots: 1, videos: 0 },
  };
  const tar = tarOf([...files, { name: "manifest.json", bytes: Buffer.from(JSON.stringify(manifest)) }]);
  return { tar, files, manifest };
}

/** A browser step's result as the service gives it: valid, with a screenshot named for its session and step. */
export function browsed(step: number, action: Record<string, unknown>, extra: Partial<BrowserResult> = {}): BrowserResult {
  const session = typeof action.session === "string" ? action.session : null;
  const shot = Buffer.from(`png ${step}`);
  return {
    step,
    session,
    url: typeof action.url === "string" ? action.url : "https://app.example.com/",
    title: "Example app",
    status: 200,
    snapshot: `- heading "Welcome" [level=1]\n- button "Sign in"\n${"- text filler\n".repeat(40)}`,
    checks: { overflowX: false, brokenImages: 0, smallTargets: null, captcha: false },
    console: [{ level: "error", text: "Failed to load resource: 404" }],
    failed: [],
    blocked: [],
    wallet: [],
    screenshot: session ? { name: `${session}-${step}.png`, bytes: shot.length, sha256: sha256(shot) } : null,
    video: null,
    address: null,
    error: null,
    ...extra,
  };
}

export interface GuestScript {
  run?: (command: string) => { stdout?: string; stderr?: string; exit?: number };
  browse?: (action: Record<string, unknown>, step: number) => Record<string, unknown>;
  evidence?: Buffer;
  out?: { bytes: Buffer; withheld?: number };
}

/**
 * A guest that speaks the workroom protocol at version 2 correctly, scripted by the test: commands, background
 * commands, browser actions, and the two archives. Each request it took is kept in `seen`.
 */
export function scriptedGuest(instance: string, script: GuestScript = {}) {
  const p = pipe();
  const seen = { hellos: [] as number[], commands: [] as string[], spawned: [] as string[], browsed: [] as Record<string, unknown>[], archives: [] as string[], puts: [] as string[], closes: 0 };
  let steps = 0;
  let spawns = 0;
  void (async () => {
    for (;;) {
      const sent = await p.next();
      const body = sent.body;
      if (!body) continue;
      const id = body.id as number;
      if (body.type === "hello") {
        seen.hellos.push(body.protocol as number);
        p.answer({ type: "ready", id, instance, protocol: body.protocol });
      } else if (body.type === "exec") {
        seen.commands.push(String(body.command));
        const result = script.run?.(String(body.command)) ?? {};
        const out = Buffer.from(result.stdout ?? "");
        const err = Buffer.from(result.stderr ?? "");
        if (out.length) p.send(frame("O", out));
        if (err.length) p.send(frame("E", err));
        p.answer({ type: "exited", id, instance, exit: result.exit ?? 0, signal: null, timedOut: false, killedFor: null, ms: 7, bytes: { stdout: out.length, stderr: err.length } });
      } else if (body.type === "spawn") {
        seen.spawned.push(String(body.command));
        p.answer({ type: "spawned", id, instance, n: ++spawns, pid: 4000 + spawns });
      } else if (body.type === "browse") {
        const action = body.action as Record<string, unknown>;
        seen.browsed.push(action);
        const result = action.action === "finish" ? browsed(steps, action) : (script.browse?.(action, steps + 1) ?? browsed(steps + 1, action));
        if (action.action !== "finish") steps++;
        p.answer({ type: "browsed", id, instance, result });
      } else if (body.type === "put") {
        seen.puts.push(String(body.name));
        let got = 0;
        while (got < (body.size as number)) got += (await p.next()).bytes.length;
        p.answer({ type: "stored", id, instance, name: body.name, size: body.size, sha256: body.sha256 });
      } else if (body.type === "archive") {
        const dir = (body.dir as string | undefined) ?? "out";
        seen.archives.push(dir);
        const bytes = dir === "evidence" ? (script.evidence ?? Buffer.alloc(0)) : (script.out?.bytes ?? Buffer.alloc(0));
        const sent = bytes.length > 0 && bytes.length <= (body.max as number);
        p.answer({ type: "archive", id, instance, size: bytes.length, sha256: sha256(sent ? bytes : Buffer.alloc(0)), entries: bytes.length ? 1 : 0, skipped: 0, ...(dir === "out" && script.out?.withheld !== undefined ? { withheld: script.out.withheld } : {}) });
        if (sent) for (let at = 0; at < bytes.length; at += 64 << 10) p.send(frame("D", bytes.subarray(at, at + (64 << 10))));
      } else if (body.type === "close") {
        seen.closes++;
        p.answer({ type: "closed", id, instance });
        p.end();
        return;
      }
    }
  })();
  return { ...p, seen, guest: { input: p.stream.input, output: p.stream.output } };
}
