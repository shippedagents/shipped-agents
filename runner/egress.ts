import { lookup } from "node:dns/promises";
import { connect, type Socket } from "node:net";
import { refusal, type Resolve } from "../src/net.ts";
import { allowedHost, REFUSED_REASONS, type Egress } from "../src/runner/wire.ts";

/**
 * A VM's only way to the internet: an HTTP proxy on the Mac, one per VM, reached over the VM's egress socket (vsock
 * port 1025, which the guest's forwarder bridges to 127.0.0.1:3128). Each connection carries one request: `CONNECT` to
 * port 443 or 80 (Node's fetch tunnels even plain http that way), or `GET`/`HEAD http://host/...` on port 80, as curl
 * and git send it. The host has to be on the workroom's list, exactly; the proxy
 * resolves it here, refuses it when any of its addresses is not on the public internet, and connects to the address it
 * checked, so a DNS answer that changes in between cannot reach the Mac or its network.
 */

export type Reason = (typeof REFUSED_REASONS)[number];

export interface Policy {
  resolve: Resolve;
  /** Addresses let through despite `refusal`. Tests only: their servers listen on loopback. */
  allow: (address: string) => boolean;
  /** Rehearsal only (`serve --map`): a public-looking name pointed at a test server on this machine. */
  map: ReadonlyMap<string, { address: string; port: number }>;
  /** Extra trusted certificate authorities for the site proofs. Tests only. */
  ca?: string;
}

export const systemPolicy = (map: Policy["map"] = new Map()): Policy => ({ resolve: (host) => lookup(host, { all: true, verbatim: true }), allow: () => false, map });

const MIB = 1 << 20;
export const EGRESS_LIMITS = {
  /** Connections open at once. */
  connections: 32,
  /** New connections out in any minute. */
  perMinute: 300,
  bytesIn: 4096 * MIB,
  bytesOut: 256 * MIB,
  headBytes: 8 << 10,
  headMs: 10_000,
  resolveMs: 10_000,
  connectMs: 15_000,
  idleMs: 600_000,
};
export type EgressLimits = typeof EGRESS_LIMITS;
const LIST_MAX = 100;

export interface Proxy {
  /** Serves one connection from the guest. */
  handle(socket: Socket): void;
  /** Counts a refusal made outside the proxy: a site whose proof failed. */
  refuse(host: string, port: number, reason: Reason): void;
  summary(): Egress;
  /** Connections the guest has open through the proxy now. */
  open(): number;
  /** Cuts every connection; later ones are dropped. */
  close(): void;
}

interface Request {
  method: string;
  host: string;
  port: number;
  /** The path and query, for GET and HEAD. */
  path: string;
  headers: string[];
}

type Parsed = Request | { reason: Reason; host: string; port: number };

/** One proxy request's head, `CONNECT` to port 443 or 80 or an absolute-form GET or HEAD on port 80, or why it is refused. */
export function parseHead(head: string): Parsed {
  const [first = "", ...headers] = head.split("\r\n");
  const m = /^([A-Z]+) (\S+) HTTP\/1\.[01]$/.exec(first);
  if (!m) return { reason: "bad_request", host: "", port: 0 };
  const [, method, target] = m as unknown as [string, string, string];
  if (method === "CONNECT") {
    const t = /^([^\s:[\]/]+|\[[0-9a-fA-F:.]+\]):(\d{1,5})$/.exec(target);
    if (!t) return { reason: "bad_request", host: "", port: 0 };
    const host = t[1]!.toLowerCase();
    const port = Number(t[2]);
    return port === 443 || port === 80 ? { method, host, port, path: "", headers } : { reason: "port", host, port: Math.min(port, 65_535) };
  }
  let url: URL;
  try {
    url = new URL(target);
  } catch {
    return { reason: "bad_request", host: "", port: 0 };
  }
  if (url.protocol !== "http:" || url.username || url.password) return { reason: "bad_request", host: url.hostname.toLowerCase(), port: 0 };
  const host = url.hostname.toLowerCase();
  const port = url.port ? Number(url.port) : 80;
  if (method !== "GET" && method !== "HEAD") return { reason: "bad_request", host, port };
  if (port !== 80) return { reason: "port", host, port };
  return { method, host, port, path: `${url.pathname}${url.search}`, headers };
}

/** A GET or HEAD as the origin server takes it: origin-form, its own Host, no proxy headers, and one request only. */
function originHead({ method, host, path, headers }: Request): string {
  const kept = headers.filter((line) => line && !/^(proxy-[a-z-]*|connection|keep-alive|host)\s*:/i.test(line));
  return `${method} ${path} HTTP/1.1\r\nHost: ${host}\r\n${kept.map((line) => `${line}\r\n`).join("")}Connection: close\r\n\r\n`;
}

/** Waits for one request head, up to `max` bytes and `ms`; answers it with whatever came after it, or null. */
function readHead(socket: Socket, max: number, ms: number): Promise<{ head: string; rest: Buffer } | null> {
  return new Promise((resolve) => {
    let held = Buffer.alloc(0);
    const done = (value: { head: string; rest: Buffer } | null) => {
      clearTimeout(timer);
      socket.off("data", onData);
      socket.off("end", onEnd);
      socket.pause();
      resolve(value);
    };
    const onData = (chunk: Buffer) => {
      held = Buffer.concat([held, chunk]);
      const at = held.indexOf("\r\n\r\n");
      if (at >= 0 && at <= max) return done({ head: held.subarray(0, at).toString("latin1"), rest: held.subarray(at + 4) });
      if (held.length > max) done(null);
    };
    const onEnd = () => done(null);
    const timer = setTimeout(() => done(null), ms);
    socket.on("data", onData);
    socket.once("end", onEnd);
  });
}

const dialAddress = (address: string, port: number) => connect({ host: address, port, allowHalfOpen: true });

/** `dial` opens the connection to the checked address; tests pass their own to see where it goes. */
export function egressProxy({ network, policy, limits = EGRESS_LIMITS, now = Date.now, dial = dialAddress }: { network: { sites: readonly string[]; hosts: readonly string[] } | null; policy: Policy; limits?: EgressLimits; now?: () => number; dial?: (address: string, port: number) => Socket }): Proxy {
  const live = new Set<Socket>();
  const recent: number[] = [];
  const hosts = new Map<string, Egress["hosts"][number]>();
  const refused = new Map<string, Egress["refused"][number]>();
  let bytesIn = 0;
  let bytesOut = 0;
  let closed = false;

  const words: Record<Reason, (host: string) => string> = {
    not_listed: (host) => `${host || "That host"} is not on this workroom's list of hosts.`,
    private_address: (host) => `${host} resolves to an address outside the public internet.`,
    own_address: (host) => `${host} resolves to this machine, its network or the address it is seen from.`,
    name_mismatch: (host) => `The connection named another host than ${host}.`,
    dns_failed: (host) => `${host} could not be resolved.`,
    port: () => "The proxy opens ports 443 and 80 with CONNECT, and port 80 with GET or HEAD, and nothing else.",
    rate: () => `Too many connections: at most ${limits.connections} at once and ${limits.perMinute} a minute.`,
    bytes: () => "This workroom has used its network allowance.",
    connect_failed: (host) => `${host} did not accept the connection.`,
    bad_request: () => "The proxy takes one CONNECT, GET or HEAD request per connection.",
    proof: (host) => `${host} has no proof file naming the client.`,
  };

  function refuse(host: string, port: number, reason: Reason) {
    const key = `${host}\n${port}\n${reason}`;
    const seen = refused.get(key);
    if (seen) seen.count++;
    else if (refused.size < LIST_MAX) refused.set(key, { host: host.slice(0, 253), port, reason, count: 1 });
  }

  function answer(socket: Socket, reason: Reason, host: string, port: number) {
    refuse(host, port, reason);
    const text = `${words[reason](host)}\n`;
    socket.end(`HTTP/1.1 403 Forbidden\r\nContent-Type: text/plain; charset=utf-8\r\nContent-Length: ${Buffer.byteLength(text)}\r\nConnection: close\r\n\r\n${text}`);
  }

  /** The address to connect to, checked, or why there is none. */
  async function target(host: string, port: number): Promise<{ address: string; port: number } | Reason> {
    const mapped = policy.map.get(host);
    if (mapped) return mapped;
    let answers: { address: string }[];
    let timer: NodeJS.Timeout | undefined;
    try {
      answers = await Promise.race([policy.resolve(host), new Promise<never>((_, reject) => (timer = setTimeout(() => reject(new Error("timeout")), limits.resolveMs)))]);
    } catch {
      return "dns_failed";
    } finally {
      clearTimeout(timer);
    }
    if (!answers.length) return "dns_failed";
    // A host with any private address is not a public host, though only the first address is used.
    if (answers.some((a) => !policy.allow(a.address) && refusal(a.address) !== null)) return "private_address";
    return { address: answers[0]!.address, port };
  }

  function pipe(socket: Socket, upstream: Socket, entry: Egress["hosts"][number], host: string, port: number) {
    let over = false;
    const cut = () => {
      if (over) return;
      over = true;
      refuse(host, port, "bytes");
      socket.destroy();
      upstream.destroy();
    };
    socket.on("data", (chunk: Buffer) => {
      bytesOut += chunk.length;
      entry.bytesOut += chunk.length;
      if (bytesOut > limits.bytesOut) cut();
    });
    upstream.on("data", (chunk: Buffer) => {
      bytesIn += chunk.length;
      entry.bytesIn += chunk.length;
      if (bytesIn > limits.bytesIn) cut();
    });
    socket.pipe(upstream);
    upstream.pipe(socket);
    socket.resume();
  }

  async function serve(socket: Socket) {
    const read = await readHead(socket, limits.headBytes, limits.headMs);
    if (closed || socket.destroyed) return;
    if (!read) return answer(socket, "bad_request", "", 0);
    const request = parseHead(read.head);
    if ("reason" in request) return answer(socket, request.reason, request.host, request.port);
    const { host, port } = request;
    if (!allowedHost(network, host)) return answer(socket, "not_listed", host, port);
    if (bytesIn >= limits.bytesIn || bytesOut >= limits.bytesOut) return answer(socket, "bytes", host, port);
    while (recent.length && recent[0]! <= now() - 60_000) recent.shift();
    if (recent.length >= limits.perMinute) return answer(socket, "rate", host, port);
    recent.push(now());
    const to = await target(host, port);
    if (closed || socket.destroyed) return;
    if (typeof to === "string") return answer(socket, to, host, port);
    const upstream = dial(to.address, to.port);
    let connected = false;
    upstream.setTimeout(limits.connectMs, () => upstream.destroy(new Error("timeout")));
    upstream.on("error", () => {
      if (!connected) return answer(socket, "connect_failed", host, port);
      socket.destroy();
    });
    socket.once("close", () => upstream.destroy());
    upstream.once("connect", () => {
      connected = true;
      upstream.setTimeout(limits.idleMs, () => upstream.destroy(new Error("idle")));
      const key = `${host}\n${port}`;
      let entry = hosts.get(key);
      if (!entry && hosts.size < LIST_MAX) hosts.set(key, (entry = { host, port, connections: 0, bytesIn: 0, bytesOut: 0 }));
      entry ??= { host, port, connections: 0, bytesIn: 0, bytesOut: 0 };
      entry.connections++;
      const first = request.method === "CONNECT" ? read.rest : Buffer.concat([Buffer.from(originHead(request), "latin1"), read.rest]);
      if (request.method === "CONNECT") socket.write("HTTP/1.1 200 Connection established\r\n\r\n");
      if (first.length) {
        bytesOut += first.length;
        entry.bytesOut += first.length;
        upstream.write(first);
      }
      pipe(socket, upstream, entry, host, port);
    });
  }

  return {
    handle(socket) {
      socket.on("error", () => {});
      if (closed) return void socket.destroy();
      if (live.size >= limits.connections) return answer(socket, "rate", "", 0);
      live.add(socket);
      socket.once("close", () => live.delete(socket));
      socket.setTimeout(limits.idleMs, () => socket.destroy());
      void serve(socket).catch(() => socket.destroy());
    },
    refuse,
    open: () => live.size,
    summary: () => ({ hosts: [...hosts.values()].map((h) => ({ ...h })), refused: [...refused.values()].map((r) => ({ ...r })), bytesIn, bytesOut }),
    close() {
      closed = true;
      for (const socket of live) socket.destroy();
    },
  };
}
