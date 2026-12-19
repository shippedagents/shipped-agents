import { BlockList, isIP, type Server, type Socket } from "node:net";
import type { DatabaseSync } from "node:sqlite";
import type { Bucket } from "./config.ts";

export type Take = { ok: true } | { ok: false; retryAfter: number };

export const seconds = (n: number) => `${n} second${n === 1 ? "" : "s"}`;

/** The JSON-RPC error code of a request over a rate limit: outside the codes A2A (-32001 to -32009) and the MCP SDK use. */
export const RATE_LIMITED = -32029;
/** The JSON-RPC error code of a request that comes while the desk shuts down, beside RATE_LIMITED. */
export const SHUTTING_DOWN = -32030;

/**
 * Token buckets kept in sqlite, so a restart does not hand every caller a fresh allowance. Each take is one statement,
 * which sqlite runs atomically: two requests cannot both spend the last token.
 */
export function limiter(db: DatabaseSync, now = () => Date.now() / 1000) {
  db.exec("create table if not exists rate_buckets (key text primary key, tokens real not null, at real not null)");
  const take = db.prepare(`
    insert into rate_buckets (key, tokens, at) select :key, :burst - :cost, :now where :cost <= :burst
    on conflict (key) do update set tokens = min(:burst, tokens + (:now - at) * :rate) - :cost, at = :now
    where min(:burst, tokens + (:now - at) * :rate) >= :cost
    returning tokens`);
  const read = db.prepare("select tokens, at from rate_buckets where key = ?");
  const prune = db.prepare("delete from rate_buckets where at < ?");

  return {
    take(key: string, bucket: Bucket, cost = 1): Take {
      const t = now();
      const rate = bucket.perMinute / 60;
      if (take.get({ key, burst: bucket.burst, cost, now: t, rate })) return { ok: true };
      const row = read.get(key) as { tokens: number; at: number } | undefined;
      const have = row ? Math.min(bucket.burst, row.tokens + (t - row.at) * rate) : 0;
      return { ok: false, retryAfter: Math.max(1, Math.ceil((cost - have) / rate)) };
    },
    /** Buckets untouched for `idle` seconds are full again, so their rows can go. */
    prune: (idle = 86_400) => Number(prune.run(now() - idle).changes),
  };
}

export type Limiter = ReturnType<typeof limiter>;

const unmapped = (ip: string) => (ip.startsWith("::ffff:") && isIP(ip.slice(7)) === 4 ? ip.slice(7) : ip);

export function proxyList(entries: readonly string[]): BlockList {
  const list = new BlockList();
  for (const entry of entries) {
    const [ip, bits] = entry.split("/") as [string, string | undefined];
    const family = isIP(ip) === 6 ? "ipv6" : "ipv4";
    if (bits === undefined) list.addAddress(ip, family);
    else list.addSubnet(ip, Number(bits), family);
  }
  return list;
}

const trusted = (list: BlockList, ip: string) => isIP(ip) !== 0 && list.check(ip, isIP(ip) === 6 ? "ipv6" : "ipv4");

/**
 * The caller's network address. Forwarded headers are only believed when the connection comes from a trusted proxy;
 * X-Forwarded-For is then read from the right, skipping trusted hops, so a client cannot pick its own address by
 * sending the header itself. With no header (`null`), as behind a proxy that names the client in a PROXY protocol
 * header instead, the peer is the client.
 */
export function clientIp(peer: string | undefined, headers: Headers, { proxies, header }: { proxies: BlockList | null; header: string | null }): string {
  const socket = unmapped(peer ?? "");
  if (!proxies || !header || !trusted(proxies, socket)) return socket || "unknown";
  const raw = headers.get(header);
  if (!raw) return socket;
  const hops = raw.split(",").map((h) => unmapped(h.trim().replace(/^\[|\](:\d+)?$/g, "").replace(/^(\d+\.\d+\.\d+\.\d+):\d+$/, "$1")));
  for (let i = hops.length - 1; i >= 0; i--) {
    const hop = hops[i]!;
    if (isIP(hop) === 0) return socket;
    if (!trusted(proxies, hop)) return hop;
  }
  return hops[0] ?? socket;
}

const SIGNATURE = Buffer.from("\r\n\r\n\0\r\nQUIT\n", "latin1");

const ipv6 = (bytes: Buffer) =>
  bytes.subarray(0, 10).every((b) => b === 0) && bytes.readUInt16BE(10) === 0xffff
    ? [...bytes.subarray(12)].join(".")
    : Array.from({ length: 8 }, (_, i) => bytes.readUInt16BE(i * 2).toString(16)).join(":");

/**
 * The PROXY protocol v2 header at the start of `head`: its length, and the client it names, or null when the proxy
 * opened the connection for itself. "short" while bytes are still to come; "bad" when it is not such a header.
 */
export function proxyHeader(head: Buffer): { length: number; client: string | null } | "short" | "bad" {
  if (!head.subarray(0, 12).equals(SIGNATURE.subarray(0, Math.min(head.length, 12)))) return "bad";
  if (head.length < 16) return "short";
  if (head[12]! >> 4 !== 2) return "bad";
  const length = 16 + head.readUInt16BE(14);
  if (head.length < length) return "short";
  const command = head[12]! & 0x0f;
  const family = head[13]! >> 4;
  if (command === 1 && family === 1 && length >= 28) return { length, client: [...head.subarray(16, 20)].join(".") };
  if (command === 1 && family === 2 && length >= 52) return { length, client: ipv6(head.subarray(16, 32)) };
  if (command === 0 || (command === 1 && family === 0)) return { length, client: null };
  return "bad";
}

/** The clients trusted proxies named, by the connection each came on. */
const relayed = new WeakMap<object, string>();

/** Where a connection comes from: the client its trusted proxy named, or else its peer. */
export const addressOf = (socket: { remoteAddress?: string } | undefined) => (socket ? (relayed.get(socket) ?? socket.remoteAddress) : undefined);

/**
 * Makes `server` read a PROXY protocol v2 header, as haproxy's send-proxy-v2 writes it, at the start of every
 * connection a trusted proxy opens, and serve the rest as before. Such a proxy relays the client's bytes as they are,
 * so a connection from it that does not open with a valid header is closed: nothing in it can be believed.
 * Connections from anywhere else are served as they come.
 */
export function acceptProxied(server: Server, proxies: BlockList, wait = 10_000) {
  const listeners = server.listeners("connection") as ((socket: Socket) => void)[];
  server.removeAllListeners("connection");
  const serve = (socket: Socket) => {
    for (const listener of listeners) listener.call(server, socket);
  };
  server.on("connection", (socket: Socket) => {
    if (!trusted(proxies, unmapped(socket.remoteAddress ?? ""))) return serve(socket);
    let head = Buffer.alloc(0);
    const drop = () => socket.destroy();
    const timer = setTimeout(drop, wait).unref();
    const read = (chunk: Buffer) => {
      head = Buffer.concat([head, chunk]);
      const header = proxyHeader(head);
      if (header === "short") return;
      clearTimeout(timer);
      socket.pause();
      socket.off("data", read);
      socket.off("error", drop);
      if (header === "bad") return drop();
      if (header.client) relayed.set(socket, header.client);
      if (head.length > header.length) socket.unshift(head.subarray(header.length));
      serve(socket);
      socket.resume();
    };
    socket.on("error", drop);
    socket.on("data", read);
  });
}

/** The key a limit counts under: one IPv4 address, or one /64, which is what a single IPv6 user is usually given. */
/**
 * The network a key from `ipKey` belongs to, for a limit one holder of a whole network shares: an IPv4 address as it
 * is, and the IPv6 /48 around a /64, the block a site is commonly given.
 */
export function networkOf(key: string): string {
  const v6 = /^([0-9a-f]{1,4}):([0-9a-f]{1,4}):([0-9a-f]{1,4}):[0-9a-f]{1,4}::\/64$/.exec(key);
  return v6 ? `${v6[1]}:${v6[2]}:${v6[3]}::/48` : key;
}

export function ipKey(ip: string): string {
  if (isIP(ip) !== 6) return ip;
  const [head, tail = ""] = ip.split("::") as [string, string?];
  const left = head ? head.split(":") : [];
  const right = tail ? tail.split(":") : [];
  const full = [...left, ...Array(8 - left.length - right.length).fill("0"), ...right];
  return `${full.slice(0, 4).map((g) => g.toLowerCase().replace(/^0+(?=.)/, "")).join(":")}::/64`;
}
