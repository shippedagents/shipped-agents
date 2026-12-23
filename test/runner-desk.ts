import { randomBytes } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { PassThrough, Writable } from "node:stream";
import { authenticate, AUTH_HEADER, beatSchema, CHUNK_MAX, closedSchema, END_HEADER, mac, MAC_HEADER, OFFSET_HEADER, NonceCache, openedSchema, parseRunnerKeys, type Beat, type Closed, type Open, type Opened } from "../src/runner/wire.ts";
import type { Stream } from "../src/workroom/protocol.ts";

/**
 * The desk's side of the runner channel, in-process, for the runner's tests: every request's signature checked with
 * wire.authenticate, every answer MAC'd with wire.mac, each workroom's stream two byte logs with offsets. Opens stay
 * offered until the runner reports the workroom opened or closed, as the desk's open waits. Faults are injected per
 * route: `drop` closes the connection before the request is handled, `stored` after, `cut` sends half the answer's
 * body, and `badmac` MACs the answer with the wrong secret. Each beat answer says it came `from` one address.
 */

export type Route = "beat" | "work" | "opened" | "down" | "up" | "closed";
export type Fault = "drop" | "stored" | "cut" | "badmac";

interface Room {
  down: Buffer;
  downEnded: boolean;
  up: Buffer;
  upEnded: boolean;
  /** Every byte handed to the desk's reader, so a byte sent again can be checked against what came first. */
  fed: Buffer;
  output: PassThrough;
  mismatches: number;
  gone: boolean;
}

interface Armed {
  route: Route;
  fault: Fault;
  times: number;
  when: (request: { offset: number; size: number }) => boolean;
}

export async function scriptedDesk({ pinned, secret, image, holdMs = 1_000, from = "86.12.34.56" }: { pinned: string; secret: Buffer; image: string; holdMs?: number; from?: string | null }) {
  const keys = parseRunnerKeys(pinned);
  const seen = new NonceCache();
  let seenFrom = from;
  const rooms = new Map<string, Room>();
  const beats: Beat[] = [];
  const opened = new Map<string, Opened>();
  const closed = new Map<string, Closed>();
  /** Opens as the desk sends them; a test may offer one that is not an open's shape. */
  const offers: (Open | ({ instance?: string } & Record<string, unknown>))[] = [];
  const pending = () => offers.filter((o) => !opened.has(o.instance ?? "") && !closed.has(o.instance ?? ""));
  const destroys: string[] = [];
  const stale = new Set<string>();
  const armed: Armed[] = [];
  const fired: { route: Route; fault: Fault }[] = [];
  const authFailures: string[] = [];
  const waiters = new Set<() => void>();
  const wake = () => {
    for (const w of [...waiters]) w();
  };
  const hold = (res: ServerResponse, ms: number, ready: () => boolean) =>
    new Promise<void>((resolve) => {
      if (ready()) return resolve();
      const done = () => {
        clearTimeout(timer);
        waiters.delete(check);
        resolve();
      };
      const check = () => ready() && done();
      const timer = setTimeout(done, ms);
      waiters.add(check);
      res.once("close", done);
    });

  function room(instance: string): Room {
    let r = rooms.get(instance);
    if (!r) rooms.set(instance, (r = { down: Buffer.alloc(0), downEnded: false, up: Buffer.alloc(0), upEnded: false, fed: Buffer.alloc(0), output: new PassThrough(), mismatches: 0, gone: false }));
    return r;
  }

  function take(route: Route, request: { offset: number; size: number }): Fault | null {
    const at = armed.findIndex((a) => a.route === route && a.when(request));
    if (at < 0) return null;
    const a = armed[at]!;
    if (--a.times <= 0) armed.splice(at, 1);
    fired.push({ route, fault: a.fault });
    return a.fault;
  }

  async function handle(req: IncomingMessage, res: ServerResponse) {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const body = Buffer.concat(chunks);
    const path = req.url ?? "/";
    let nonce: string;
    try {
      nonce = authenticate(req.headers[AUTH_HEADER] as string | undefined, { keys, method: req.method ?? "GET", path, body, end: (req.headers[END_HEADER] as string | undefined) ?? null, seen }).nonce;
    } catch (error) {
      authFailures.push((error as Error).message);
      return void res.writeHead(401).end();
    }
    const url = new URL(path, "http://desk");
    const offset = Number(url.searchParams.get("offset") ?? 0);
    const m = /^\/v1\/runner\/(?:(beat|work)|rooms\/([0-9a-f]{32})\/(opened|down|up|closed))$/.exec(url.pathname);
    if (!m) return void res.writeHead(404).end();
    const route = (m[1] ?? m[3]) as Route;
    const instance = m[2] ?? "";
    // A down request's fault is chosen once the desk knows what it would answer: `size` is then the answer's.
    let fault = route === "down" ? null : take(route, { offset, size: body.length });
    if (fault === "drop") return void req.socket.destroy();
    const answer = (status: number, value: unknown = null, headers: Record<string, string> = {}) => {
      if (fault === "stored") return void req.socket.destroy();
      const bytes = value === null ? Buffer.alloc(0) : Buffer.isBuffer(value) ? value : Buffer.from(JSON.stringify(value));
      const signed = mac({ secret: fault === "badmac" ? randomBytes(32) : secret, status, nonce, body: bytes, stream: { offset: headers[OFFSET_HEADER] ?? null, end: headers[END_HEADER] ?? null } });
      res.writeHead(status, { ...headers, [MAC_HEADER]: signed, "content-length": String(bytes.length) });
      if (fault !== "cut") return void res.end(bytes);
      res.write(bytes.subarray(0, bytes.length >> 1));
      setImmediate(() => req.socket.destroy());
    };

    if (route === "beat") {
      const beat = beatSchema.parse(JSON.parse(body.toString("utf8")));
      beats.push(beat);
      return answer(200, { now: Math.floor(Date.now() / 1000), seen: seenFrom, stale: beat.rooms.filter((i) => stale.has(i)), image });
    }
    if (route === "work") {
      const ready = () => destroys.length > 0 || pending().length > 0;
      await hold(res, Math.min(holdMs, Number(url.searchParams.get("wait")) * 1000), ready);
      if (req.socket.destroyed) return;
      const opens = pending().slice(0, 4);
      const work = { opens, destroys: destroys.splice(0, 8) };
      return answer(200, work);
    }
    const r = room(instance);
    if (r.gone) return answer(404, { error: "not_found" });
    if (route === "opened") {
      opened.set(instance, openedSchema.parse(JSON.parse(body.toString("utf8"))));
      wake();
      return answer(200, { ok: true });
    }
    if (route === "closed") {
      closed.set(instance, closedSchema.parse(JSON.parse(body.toString("utf8"))));
      wake();
      return answer(200, { ok: true });
    }
    if (route === "down") {
      await hold(res, Math.min(holdMs, Number(url.searchParams.get("wait")) * 1000), () => offset < r.down.length || r.downEnded);
      if (req.socket.destroyed) return;
      if (offset > r.down.length) return answer(409, { sent: r.down.length });
      const bytes = r.down.subarray(offset, offset + CHUNK_MAX);
      fault = take(route, { offset, size: bytes.length });
      if (fault === "drop") return void req.socket.destroy();
      const end: Record<string, string> = r.downEnded && offset + bytes.length === r.down.length ? { [END_HEADER]: String(r.down.length) } : {};
      return bytes.length ? answer(200, Buffer.from(bytes), { [OFFSET_HEADER]: String(offset), ...end }) : answer(204, null, { [OFFSET_HEADER]: String(offset), ...end });
    }
    if (offset > r.up.length) return answer(409, { received: r.up.length });
    const fresh = body.subarray(r.up.length - offset);
    // Bytes the desk had already handed on must come again exactly as they came first.
    const again = fresh.subarray(0, Math.max(0, r.fed.length - r.up.length));
    if (!again.equals(r.fed.subarray(r.up.length, r.up.length + again.length))) r.mismatches++;
    r.up = Buffer.concat([r.up, fresh]);
    if (r.up.length > r.fed.length) {
      const next = r.up.subarray(r.fed.length);
      r.fed = Buffer.concat([r.fed, next]);
      r.output.write(next);
    }
    if (req.headers[END_HEADER] === String(r.up.length) && offset + body.length === r.up.length && !r.upEnded) {
      r.upEnded = true;
      r.output.end();
    }
    wake();
    return answer(200, { received: r.up.length });
  }

  const server = createServer((req, res) => void handle(req, res).catch(() => req.socket.destroy()));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  const waitFor = <T>(get: () => T | undefined | null | false, ms = 15_000, what = "the desk's condition"): Promise<T> =>
    new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        waiters.delete(check);
        reject(new Error(`Timed out waiting for ${what}.`));
      }, ms);
      const check = () => {
        const value = get();
        if (value === undefined || value === null || value === false) return;
        clearTimeout(timer);
        waiters.delete(check);
        resolve(value);
      };
      waiters.add(check);
      check();
    });
  const poll = setInterval(wake, 25);

  return {
    url,
    beats,
    opened,
    closed,
    fired,
    authFailures,
    stale,
    offer: (open: Open | Record<string, unknown>) => void (offers.push(open), wake()),
    /** The address the next beat answers say the runner is seen from, or null for none. */
    seeFrom: (address: string | null) => void (seenFrom = address),
    destroy: (instance: string) => void (destroys.push(instance), wake()),
    /** Faults the next `times` requests on `route` that `when` picks. */
    fault: (route: Route, fault: Fault, { times = 1, when = () => true }: { times?: number; when?: (request: { offset: number; size: number }) => boolean } = {}) => void armed.push({ route, fault, times, when }),
    clearFaults: () => void armed.splice(0),
    room,
    /** The desk no longer knows the workroom: its paths answer 404. */
    forget: (instance: string) => void (room(instance).gone = true),
    /** Forgets the desk's last `bytes` of the workroom's output, as a desk that lost them would. */
    rewind(instance: string, bytes: number) {
      const r = room(instance);
      r.up = r.up.subarray(0, Math.max(0, r.up.length - bytes));
    },
    /** The workroom as the desk's workroom code sees it: its stdin is the down log, its stdout the up log. */
    stream(instance: string): Stream {
      const r = room(instance);
      const input = new Writable({
        write(chunk: Buffer, _encoding, done) {
          r.down = Buffer.concat([r.down, chunk]);
          wake();
          done();
        },
        final(done) {
          r.downEnded = true;
          wake();
          done();
        },
      });
      return { input, output: r.output };
    },
    waitFor,
    waitOpened: (instance: string, ms?: number) => waitFor(() => opened.get(instance), ms, `workroom ${instance.slice(0, 8)} to open`),
    waitClosed: (instance: string, ms?: number) => waitFor(() => closed.get(instance), ms, `workroom ${instance.slice(0, 8)} to close`),
    waitBeat: (test: (beat: Beat) => boolean, ms?: number) => {
      const from = beats.length;
      return waitFor(() => beats.slice(from).find(test), ms, "a beat");
    },
    async close() {
      clearInterval(poll);
      wake();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

export type ScriptedDesk = Awaited<ReturnType<typeof scriptedDesk>>;
