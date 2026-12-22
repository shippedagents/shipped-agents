import { lookup } from "node:dns/promises";
import { connect, type Socket } from "node:net";
import { refusal, type Resolve } from "../src/net.ts";
import { allowedHost, REFUSED_REASONS, type Egress } from "../src/runner/wire.ts";
import { ipv4Of, type OwnAddresses } from "./own.ts";
import { helloName } from "./sni.ts";

/**
 * A VM's only way to the internet: an HTTP proxy on the Mac, one per VM, reached over the VM's egress socket (vsock
 * port 1025, which the guest's forwarder bridges to 127.0.0.1:3128). Each connection carries one request: `CONNECT` to
 * port 443 or 80 (Node's fetch tunnels even plain http that way), or `GET`/`HEAD http://host/...` on port 80, as curl
 * and git send it. The host has to be one the workroom may reach (wire.allowedHost), exactly; the proxy resolves it
 * here, refuses it when any of its addresses is off the public internet or is the Mac's own (./own.ts), and connects to
 * the first IPv4 address it checked, so a DNS answer that changes in between cannot reach the Mac or its network. A host
 * with no IPv4 address is refused.
 *
 * What goes through has to be for that host too. A TLS tunnel's ClientHello has to name it (SNI), and a plain http
 * request's Host has to be it, so one allowed name cannot be used to reach another name served at the same address. A
 * plain http request is sent on alone, with `Connection: close`, and only its answer comes back.
 */

export type Reason = (typeof REFUSED_REASONS)[number];

export interface Policy {
  resolve: Resolve;
  /** Addresses let through despite `refusal`. Tests only: their servers listen on loopback. */
  allow: (address: string) => boolean;
  /** This Mac's addresses, its networks and the address it is seen from: never reached, though they may be public. */
  own: OwnAddresses;
  /** Rehearsal only (`serve --map`): a public-looking name pointed at a test server on this machine. */
  map: ReadonlyMap<string, { address: string; port: number }>;
  /** Extra trusted certificate authorities for the site proofs. Tests only. */
  ca?: string;
}

export const systemPolicy = (own: OwnAddresses, map: Policy["map"] = new Map()): Policy => ({ resolve: (host) => lookup(host, { all: true, verbatim: true }), allow: () => false, own, map });

const MIB = 1 << 20;
export const EGRESS_LIMITS = {
  /** Connections open at once. */
  connections: 32,
  /** New connections out in any minute. */
  perMinute: 300,
  bytesIn: 4096 * MIB,
  bytesOut: 256 * MIB,
  headBytes: 8 << 10,
  /** A TLS ClientHello, which post-quantum key shares make a few KiB. */
  helloBytes: 32 << 10,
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

/** A host name as a client may write it in SNI or Host: any case, a trailing dot, and for Host the default port. */
const sameHost = (written: string, host: string) => written.toLowerCase().replace(/:80$/, "").replace(/\.$/, "") === host.replace(/\.$/, "");

const headerValues = (headers: string[], name: string) => headers.filter((line) => line.toLowerCase().startsWith(`${name}:`)).map((line) => line.slice(name.length + 1).trim());

/**
 * Why a plain http request for `host` may not be sent on, or null: any Host it carries is `host`, and it has no body.
 * `needHost` for a request inside a tunnel, which has no URL to take the host from.
 */
function plainRefusal(headers: string[], host: string, needHost: boolean): Reason | null {
  const named = headerValues(headers, "host");
  if (named.length > 1 || (needHost && named.length === 0) || named.some((value) => !sameHost(value, host))) return "name_mismatch";
  // A folded line would join whatever header comes before it once the Host line is replaced.
  if (headers.some((line) => /^[ \t]/.test(line))) return "bad_request";
  if (headerValues(headers, "transfer-encoding").length || headerValues(headers, "content-length").some((value) => value !== "0")) return "bad_request";
  return null;
}

/** One request head inside a tunnel to port 80: a GET or HEAD in origin-form, as Node's fetch sends it. */
function parseInner(head: string, host: string): Request | Reason {
  const [first = "", ...headers] = head.split("\r\n");
  const m = /^(GET|HEAD) (\/\S*) HTTP\/1\.[01]$/.exec(first);
  if (!m) return "bad_request";
  return plainRefusal(headers, host, true) ?? { method: m[1]!, host, port: 80, path: m[2]!, headers };
}

/** A GET or HEAD as the origin server takes it: origin-form, its own Host, no proxy headers, and one request only. */
function originHead({ method, host, path, headers }: Request): string {
  const kept = headers.filter((line) => line && !/^(proxy-[a-z-]*|connection|keep-alive|host|upgrade)\s*:/i.test(line));
  return `${method} ${path} HTTP/1.1\r\nHost: ${host}\r\n${kept.map((line) => `${line}\r\n`).join("")}Connection: close\r\n\r\n`;
}

/**
 * Reads from `socket`, after the bytes already `held`, until `enough` says what they hold or `ms` runs out; a timeout or
 * the client's end answers null. The socket is left paused.
 */
function readUntil<T>(socket: Socket, held: Buffer, ms: number, enough: (bytes: Buffer) => T | "short"): Promise<T | null> {
  return new Promise((resolve) => {
    const done = (value: T | null) => {
      clearTimeout(timer);
      socket.off("data", onData);
      socket.off("end", onEnd);
      socket.pause();
      resolve(value);
    };
    const check = () => {
      const value = enough(held);
      if (value !== "short") done(value);
    };
    const onData = (chunk: Buffer) => {
      held = Buffer.concat([held, chunk]);
      check();
    };
    const onEnd = () => done(null);
    const timer = setTimeout(() => done(null), ms);
    socket.on("data", onData);
    socket.once("end", onEnd);
    socket.resume();
    if (held.length) check();
  });
}

/** One request head, up to `max` bytes, with whatever came after it; null when none came. */
const readHead = (socket: Socket, held: Buffer, max: number, ms: number) =>
  readUntil(socket, held, ms, (bytes): { head: string; rest: Buffer } | null | "short" => {
    const at = bytes.indexOf("\r\n\r\n");
    if (at >= 0 && at <= max) return { head: bytes.subarray(0, at).toString("latin1"), rest: bytes.subarray(at + 4) };
    return bytes.length > max ? null : "short";
  });

/** A ClientHello and the server name in it, every byte read so far kept to send on; null when none came. */
const readHello = (socket: Socket, held: Buffer, max: number, ms: number) =>
  readUntil(socket, held, ms, (bytes) => {
    const hello = helloName(bytes, max);
    return typeof hello === "string" ? (hello === "short" ? "short" : null) : { name: hello.name, bytes };
  });

const dialAddress = (address: string, port: number) => connect({ host: address, port, allowHalfOpen: true });

/** Why a name's addresses may not be reached, or null: every one has to be public and none of them the Mac's own. */
export function answersRefusal(answers: readonly { address: string }[], policy: Pick<Policy, "allow" | "own">): "private_address" | "own_address" | null {
  // A host with any such address is refused, though only the first address is used.
  if (answers.some((a) => !policy.allow(a.address) && refusal(a.address) !== null)) return "private_address";
  if (answers.some((a) => policy.own.has(a.address))) return "own_address";
  return null;
}

/**
 * Resolves `host` once, within `ms`, and answers its IPv4 addresses when every address it has may be reached, or why
 * not. Workrooms dial IPv4 alone: over IPv6 a server would learn the Mac's prefix, and from it the router's
 * internet-side address, which the runner has no way to learn and refuse.
 */
export async function resolveChecked(host: string, policy: Pick<Policy, "resolve" | "allow" | "own">, ms: number): Promise<{ address: string; family: 4 }[] | "dns_failed" | "private_address" | "own_address" | "no_ipv4"> {
  let answers: { address: string; family: number }[];
  let timer: NodeJS.Timeout | undefined;
  try {
    answers = await Promise.race([policy.resolve(host), new Promise<never>((_, reject) => (timer = setTimeout(() => reject(new Error("timeout")), ms)))]);
  } catch {
    return "dns_failed";
  } finally {
    clearTimeout(timer);
  }
  if (!answers.length) return "dns_failed";
  const refused = answersRefusal(answers, policy);
  if (refused) return refused;
  const ipv4 = answers.flatMap(({ address }) => {
    const plain = ipv4Of(address);
    return plain ? [{ address: plain, family: 4 as const }] : [];
  });
  return ipv4.length ? ipv4 : "no_ipv4";
}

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
    no_ipv4: (host) => `${host} has no IPv4 address, and workrooms reach the internet over IPv4 only.`,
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
    const answers = await resolveChecked(host, policy, limits.resolveMs);
    return typeof answers === "string" ? answers : { address: answers[0]!.address, port };
  }

  function count(host: string, port: number, sent: number) {
    const key = `${host}\n${port}`;
    let entry = hosts.get(key);
    if (!entry && hosts.size < LIST_MAX) hosts.set(key, (entry = { host, port, connections: 0, bytesIn: 0, bytesOut: 0 }));
    entry ??= { host, port, connections: 0, bytesIn: 0, bytesOut: 0 };
    entry.connections++;
    entry.bytesOut += sent;
    bytesOut += sent;
    return entry;
  }

  /**
   * Sends `first` on and relays the rest: both ways for a TLS tunnel, only the answer for a plain http request, whose
   * client may send nothing more.
   */
  function relay(socket: Socket, upstream: Socket, host: string, port: number, first: Buffer, both: boolean) {
    const entry = count(host, port, first.length);
    upstream.write(first);
    let over = false;
    const cut = () => {
      if (over) return;
      over = true;
      refuse(host, port, "bytes");
      socket.destroy();
      upstream.destroy();
    };
    upstream.on("data", (chunk: Buffer) => {
      bytesIn += chunk.length;
      entry.bytesIn += chunk.length;
      if (bytesIn > limits.bytesIn) cut();
    });
    upstream.pipe(socket);
    if (both) {
      socket.on("data", (chunk: Buffer) => {
        bytesOut += chunk.length;
        entry.bytesOut += chunk.length;
        if (bytesOut > limits.bytesOut) cut();
      });
      socket.pipe(upstream);
    } else {
      // Read and dropped, so the client's end is seen; the connection closes once the answer is through.
      socket.on("data", () => {});
      socket.once("finish", () => socket.destroy());
    }
    socket.resume();
  }

  /** Inside an established tunnel: the client's first bytes, checked against `host`, or the tunnel closed. */
  async function tunnelled(socket: Socket, upstream: Socket, host: string, port: number, held: Buffer) {
    if (port === 443) {
      const hello = await readHello(socket, held, limits.helloBytes, limits.headMs);
      if (closed || socket.destroyed) return;
      if (!hello || hello.name === null || hello.name !== host) {
        refuse(host, port, hello ? "name_mismatch" : "bad_request");
        upstream.destroy();
        return void socket.destroy();
      }
      return relay(socket, upstream, host, port, hello.bytes, true);
    }
    const read = await readHead(socket, held, limits.headBytes, limits.headMs);
    if (closed || socket.destroyed) return;
    const inner = read ? parseInner(read.head, host) : "bad_request";
    if (typeof inner === "string") {
      upstream.destroy();
      return answer(socket, inner, host, port);
    }
    relay(socket, upstream, host, port, Buffer.from(originHead(inner), "latin1"), false);
  }

  async function serve(socket: Socket) {
    const read = await readHead(socket, Buffer.alloc(0), limits.headBytes, limits.headMs);
    if (closed || socket.destroyed) return;
    if (!read) return answer(socket, "bad_request", "", 0);
    const request = parseHead(read.head);
    if ("reason" in request) return answer(socket, request.reason, request.host, request.port);
    const { host, port } = request;
    // allowedHost lets the code hosts through even with no network; a workroom without network reaches nothing.
    if (network === null || !allowedHost(network, host)) return answer(socket, "not_listed", host, port);
    const plain = request.method === "CONNECT" ? null : plainRefusal(request.headers, host, false);
    if (plain) return answer(socket, plain, host, port);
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
      if (request.method !== "CONNECT") return relay(socket, upstream, host, port, Buffer.from(originHead(request), "latin1"), false);
      socket.write("HTTP/1.1 200 Connection established\r\n\r\n");
      void tunnelled(socket, upstream, host, port, read.rest).catch(() => socket.destroy());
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
