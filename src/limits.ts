import { BlockList, isIP } from "node:net";
import type { DatabaseSync } from "node:sqlite";
import type { Bucket } from "./config.ts";

export type Take = { ok: true } | { ok: false; retryAfter: number };

/**
 * Token buckets kept in sqlite, so a restart does not hand every caller a fresh allowance. Each take is one statement,
 * which sqlite runs atomically: two requests cannot both spend the last token.
 */
export function limiter(db: DatabaseSync, now = () => Date.now() / 1000) {
  db.exec("create table if not exists rate_buckets (key text primary key, tokens real not null, at real not null)");
  const take = db.prepare(`
    insert into rate_buckets (key, tokens, at) values (:key, :burst - :cost, :now)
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
 * sending the header itself.
 */
export function clientIp(peer: string | undefined, headers: Headers, { proxies, header }: { proxies: BlockList | null; header: string }): string {
  const socket = unmapped(peer ?? "");
  if (!proxies || !trusted(proxies, socket)) return socket || "unknown";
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

/** The key a limit counts under: one IPv4 address, or one /64, which is what a single IPv6 user is usually given. */
export function ipKey(ip: string): string {
  if (isIP(ip) !== 6) return ip;
  const [head, tail = ""] = ip.split("::") as [string, string?];
  const left = head ? head.split(":") : [];
  const right = tail ? tail.split(":") : [];
  const full = [...left, ...Array(8 - left.length - right.length).fill("0"), ...right];
  return `${full.slice(0, 4).map((g) => g.toLowerCase().replace(/^0+(?=.)/, "")).join(":")}::/64`;
}
