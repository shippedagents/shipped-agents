import { lookup as dnsLookup } from "node:dns/promises";
import { request as httpsRequest } from "node:https";
import type { IncomingMessage } from "node:http";
import { BlockList, isIP, type LookupFunction } from "node:net";
import { createBrotliDecompress, createGunzip, createInflate } from "node:zlib";
import type { Transform } from "node:stream";

/**
 * Every outbound request a tool makes goes through one guard per task. It resolves the host itself, refuses any
 * address that is not on the public internet, and connects to exactly the address it checked, so a DNS answer that
 * changes between the check and the connection (rebinding) cannot point the request inside. Bodies are capped while
 * they stream in, and redirects are never followed.
 */

export interface NetLimits {
  /** The most of a response body that is read; the rest is cut off. */
  maxBytes: number;
  /** From the start of the lookup to the last byte of the body. */
  timeoutMs: number;
  /** The longest the socket may sit silent. */
  idleMs: number;
  /** Requests one task may make, x402 retries included. */
  requests: number;
}

/** Env: `SA_NET_MAX_BYTES` (2 MB), `SA_NET_TIMEOUT_MS` (30 s), `SA_NET_IDLE_MS` (15 s), `SA_NET_REQUESTS` (300). */
export function netLimits(env: NodeJS.ProcessEnv = process.env): NetLimits {
  const int = (key: string, fallback: number) => {
    const value = Number(env[key] ?? fallback);
    if (!Number.isInteger(value) || value <= 0) throw new Error(`${key} is a positive whole number.`);
    return value;
  };
  return { maxBytes: int("SA_NET_MAX_BYTES", 2_000_000), timeoutMs: int("SA_NET_TIMEOUT_MS", 30_000), idleMs: int("SA_NET_IDLE_MS", 15_000), requests: int("SA_NET_REQUESTS", 300) };
}

export type NetCode = "bad_url" | "blocked_host" | "blocked_address" | "dns_failed" | "budget" | "timeout" | "connect_failed" | "bad_response";

export class NetError extends Error {
  readonly code: NetCode;
  constructor(code: NetCode, message: string) {
    super(message);
    this.code = code;
  }
}

const v4 = new BlockList();
for (const [network, prefix] of [
  ["0.0.0.0", 8], // this network, unspecified
  ["10.0.0.0", 8],
  ["100.64.0.0", 10], // carrier-grade NAT; Alibaba's metadata service sits here
  ["127.0.0.0", 8],
  ["169.254.0.0", 16], // link-local, and the cloud metadata services at 169.254.169.254 and 169.254.170.2
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.0.2.0", 24],
  ["192.88.99.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["198.51.100.0", 24],
  ["203.0.113.0", 24],
  ["224.0.0.0", 4],
  ["240.0.0.0", 4], // reserved, and broadcast
] as const) v4.addSubnet(network, prefix, "ipv4");

// Kept apart from the IPv4 list: a BlockList holding ::ffff:0:0/96 also matches every plain IPv4 address.
const v6 = new BlockList();
for (const [network, prefix] of [
  ["::ffff:0:0:0", 96], // IPv4-translated (SIIT), which embeds an IPv4 address
  ["64:ff9b::", 96], // NAT64, which embeds an IPv4 address
  ["64:ff9b:1::", 48],
  ["100::", 64],
  ["2001::", 23], // Teredo and other IETF special purpose blocks
  ["2001:db8::", 32],
  ["2002::", 16], // 6to4, which embeds an IPv4 address
  ["fc00::", 7], // unique local, including AWS's IPv6 metadata service at fd00:ec2::254
  ["fe80::", 10],
  ["fec0::", 10],
  ["ff00::", 8],
] as const) v6.addSubnet(network, prefix, "ipv6");

/** The eight 16-bit groups of an IPv6 address, with a trailing dotted IPv4 part folded in. */
function groups(address: string): number[] {
  let text = address.toLowerCase().split("%")[0]!;
  const tail: number[] = [];
  const dotted = /(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(text);
  if (dotted) {
    const [a, b, c, d] = dotted.slice(1).map(Number) as [number, number, number, number];
    tail.push((a << 8) | b, (c << 8) | d);
    text = text.slice(0, dotted.index);
    if (text.endsWith(":") && !text.endsWith("::")) text = text.slice(0, -1);
  }
  const hex = (part: string) => (part ? part.split(":").map((g) => parseInt(g, 16)) : []);
  const [head = "", rest] = text.split("::");
  const front = hex(head);
  const back = [...hex(rest ?? ""), ...tail];
  if (rest === undefined) return [...front, ...tail];
  return [...front, ...Array<number>(8 - front.length - back.length).fill(0), ...back];
}

/** Why an address may not be connected to, or null when it is public. */
export function refusal(address: string): string | null {
  const family = isIP(address);
  if (family === 0) return "it is not an IP address";
  if (family === 4) return v4.check(address, "ipv4") ? "it is not a public internet address" : null;
  const g = groups(address);
  // Unspecified, loopback, IPv4-compatible and IPv4-mapped: the IPv4 inside is not checked again, so all are refused.
  if (g.slice(0, 5).every((x) => x === 0) && (g[5] === 0 || g[5] === 0xffff)) return "it is not a public internet address";
  return v6.check(address, "ipv6") ? "it is not a public internet address" : null;
}

const INTERNAL = /(^|\.)(localhost|local|internal|intranet|lan|home\.arpa|corp)$/;

export type Resolve = (host: string) => Promise<{ address: string; family: number }[]>;

const systemResolve: Resolve = (host) => dnsLookup(host, { all: true, verbatim: true });

export interface GuardOptions {
  limits?: Partial<NetLimits>;
  /** Where the limits `limits` leaves out are read: a desk's own settings, or the process's. */
  env?: NodeJS.ProcessEnv;
  resolve?: Resolve;
  /** Addresses let through despite the block list. Tests only: their servers listen on loopback. */
  allow?: (address: string) => boolean;
  /** Extra trusted certificate authorities. Tests only. */
  ca?: string | Buffer;
  /** Replaces the socket with a function, after every check has run. Tests only. */
  transport?: (request: Request, address: string) => Promise<Response>;
}

export interface Net {
  /** A `fetch` that runs every check above. Wrap it (x402 does) and the wrapper's requests are checked too. */
  fetch: typeof fetch;
  /** Whether the guard cut this response's body off at the size limit. */
  truncated: (response: Response) => boolean;
  /** Requests made so far. */
  used: () => number;
  limits: NetLimits;
}

export function guard({ limits: overrides = {}, env, resolve = systemResolve, allow = () => false, ca, transport }: GuardOptions = {}): Net {
  const limits = { ...netLimits(env), ...overrides };
  const cut = new WeakSet<Response>();
  let used = 0;

  async function target(url: URL): Promise<{ address: string; family: number }> {
    if (url.protocol !== "https:") throw new NetError("bad_url", "Only https URLs are allowed.");
    const host = url.hostname.replace(/^\[|\]$/g, "").replace(/\.$/, "").toLowerCase();
    if (isIP(host)) return check(host, host, isIP(host));
    if (!host.includes(".") || INTERNAL.test(host)) throw new NetError("blocked_host", `${host} is not a public internet host.`);
    let answers: { address: string; family: number }[];
    try {
      answers = await resolve(host);
    } catch (error) {
      throw new NetError("dns_failed", `${host} could not be resolved (${(error as NodeJS.ErrnoException).code ?? "no answer"}).`);
    }
    if (answers.length === 0) throw new NetError("dns_failed", `${host} has no address.`);
    // Every answer has to be public, though only the first is used: a host with any private address is not a public
    // host.
    for (const answer of answers) check(host, answer.address, answer.family);
    return answers[0]!;
  }

  function check(host: string, address: string, family: number) {
    const why = allow(address) ? null : refusal(address);
    if (why) throw new NetError("blocked_address", `${host} resolves to ${address}, and ${why}.`);
    return { address, family };
  }

  async function guarded(input: string | URL | Request, init?: RequestInit): Promise<Response> {
    let url: URL;
    try {
      url = new URL(input instanceof Request ? input.url : input);
    } catch {
      throw new NetError("bad_url", "That is not a URL.");
    }
    if (url.username || url.password) throw new NetError("bad_url", "URLs with credentials in them are not allowed.");
    const request = new Request(input, init);
    if (used >= limits.requests) throw new NetError("budget", `This task has made ${used} outbound requests, the most it may.`);
    used++;
    const deadline = AbortSignal.timeout(limits.timeoutMs);
    const signal = request.signal ? AbortSignal.any([request.signal, deadline]) : deadline;
    const pinned = await within(target(url), signal, limits.timeoutMs);
    const response = transport ? await within(transport(request, pinned.address), signal, limits.timeoutMs) : await connect(request, url, pinned, signal);
    const { body, truncated } = await read(response, signal);
    const result = new Response([204, 205, 304].includes(response.status) ? null : body, { status: response.status, statusText: response.statusText, headers: response.headers });
    if (truncated) cut.add(result);
    return result;
  }

  async function connect(request: Request, url: URL, pinned: { address: string; family: number }, signal: AbortSignal): Promise<Response> {
    const payload = request.body ? Buffer.from(await request.arrayBuffer()) : null;
    const headers: Record<string, string> = {};
    request.headers.forEach((value, key) => {
      headers[key] = value;
    });
    headers["accept-encoding"] = "gzip, deflate, br";
    if (payload) headers["content-length"] = String(payload.length);
    const lookup: LookupFunction = (_host, options, callback) => {
      if ((options as { all?: boolean }).all) (callback as (e: null, a: { address: string; family: number }[]) => void)(null, [pinned]);
      else callback(null, pinned.address, pinned.family);
    };
    const host = url.hostname.replace(/^\[|\]$/g, "");
    const message = await new Promise<IncomingMessage>((resolve, reject) => {
      const req = httpsRequest({
        host,
        port: url.port || 443,
        path: `${url.pathname}${url.search}`,
        method: request.method,
        headers,
        lookup,
        // Never reuse a socket: a pooled one may have been opened to an address checked for another request.
        agent: false,
        servername: isIP(host) ? undefined : host,
        ca,
        signal,
      });
      req.setTimeout(limits.idleMs, () => req.destroy(new NetError("timeout", `${url.host} went silent for ${limits.idleMs / 1000} s.`)));
      req.once("response", resolve);
      req.once("error", (error) => reject(asNetError(error, url, signal)));
      req.end(payload ?? undefined);
    });
    if (message.statusCode === undefined || message.statusCode < 200 || message.statusCode > 599) {
      message.destroy();
      throw new NetError("bad_response", `${url.host} answered with status ${message.statusCode}.`);
    }
    message.setTimeout(limits.idleMs, () => message.destroy(new NetError("timeout", `${url.host} went silent for ${limits.idleMs / 1000} s.`)));
    const responseHeaders = new Headers();
    for (const [key, value] of Object.entries(message.headers)) {
      if (value === undefined) continue;
      for (const item of Array.isArray(value) ? value : [value]) responseHeaders.append(key, item);
    }
    const encoding = (message.headers["content-encoding"] ?? "").toLowerCase();
    const decoder: Transform | null = encoding === "gzip" || encoding === "x-gzip" ? createGunzip() : encoding === "deflate" ? createInflate() : encoding === "br" ? createBrotliDecompress() : null;
    if (decoder) {
      responseHeaders.delete("content-encoding");
      responseHeaders.delete("content-length");
    }
    const stream = decoder ? message.pipe(decoder) : message;
    message.once("error", (error) => decoder?.destroy(error));
    const close = () => {
      message.destroy();
      decoder?.destroy();
    };
    return new Response(toWeb(stream, close, url, signal), { status: message.statusCode, statusText: message.statusMessage, headers: responseHeaders });
  }

  async function read(response: Response, signal: AbortSignal): Promise<{ body: Uint8Array; truncated: boolean }> {
    if (!response.body) return { body: new Uint8Array(), truncated: false };
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let size = 0;
    let truncated = false;
    const stop = () => void reader.cancel().catch(() => {});
    signal.addEventListener("abort", stop, { once: true });
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        const room = limits.maxBytes - size;
        if (value.length > room) {
          chunks.push(value.subarray(0, room));
          size += room;
          truncated = true;
          await reader.cancel();
          break;
        }
        chunks.push(value);
        size += value.length;
      }
    } catch (error) {
      if (signal.aborted) throw new NetError("timeout", `The request took longer than ${limits.timeoutMs / 1000} s.`);
      if (error instanceof NetError) throw error;
      throw new NetError("bad_response", `The response broke off: ${(error as Error).message}`);
    } finally {
      signal.removeEventListener("abort", stop);
    }
    if (signal.aborted) throw new NetError("timeout", `The request took longer than ${limits.timeoutMs / 1000} s.`);
    return { body: Buffer.concat(chunks), truncated };
  }

  return { fetch: guarded as typeof fetch, truncated: (response) => cut.has(response), used: () => used, limits };
}

/** The limits on a document someone else chose: one request, 4 MB, 15 s in all. */
export const DOCUMENT_LIMITS: NetLimits = { maxBytes: 4_000_000, timeoutMs: 15_000, idleMs: 10_000, requests: 1 };

/**
 * Reads a document at a URL someone else chose, such as the evidence URI any provider can write to the open
 * registry: through the guard, so only https hosts on the public internet are reached, with one deadline for the
 * whole request, and a body over `maxBytes` refused rather than read to the end or cut short.
 */
export async function fetchDocument(url: string, { limits, ...options }: GuardOptions = {}): Promise<string> {
  const net = guard({ ...options, limits: { ...DOCUMENT_LIMITS, ...limits } });
  const response = await net.fetch(url, { headers: { accept: "application/json" } });
  if (!response.ok) throw new NetError("bad_response", `The server answered ${response.status}.`);
  if (net.truncated(response)) throw new NetError("bad_response", `The document is larger than ${net.limits.maxBytes.toLocaleString("en")} bytes.`);
  return response.text();
}

function asNetError(error: unknown, url: URL, signal: AbortSignal): NetError {
  if (error instanceof NetError) return error;
  if (signal.aborted) return new NetError("timeout", `${url.host} did not answer in time.`);
  const code = (error as NodeJS.ErrnoException).code ?? "";
  return new NetError("connect_failed", `Could not reach ${url.host}${code ? ` (${code})` : ""}: ${(error as Error).message.slice(0, 160)}`);
}

/** A web stream over a Node one that pauses the socket while nothing reads, so a fast server cannot fill memory. */
function toWeb(stream: NodeJS.ReadableStream & { destroyed?: boolean }, close: () => void, url: URL, signal: AbortSignal): ReadableStream<Uint8Array> {
  let finished = false;
  return new ReadableStream<Uint8Array>(
    {
      start(controller) {
        stream.on("data", (chunk: Buffer) => {
          controller.enqueue(new Uint8Array(chunk));
          if ((controller.desiredSize ?? 1) <= 0) stream.pause();
        });
        stream.once("end", () => {
          finished = true;
          controller.close();
        });
        stream.once("error", (error: Error) => {
          finished = true;
          controller.error(asNetError(error, url, signal));
        });
        stream.once("close", () => {
          if (finished) return;
          finished = true;
          controller.error(new NetError("bad_response", `${url.host} closed the connection before the body ended.`));
        });
      },
      pull() {
        stream.resume();
      },
      cancel() {
        finished = true;
        close();
      },
    },
    new CountQueuingStrategy({ highWaterMark: 16 }),
  );
}

async function within<T>(work: Promise<T>, signal: AbortSignal, ms: number): Promise<T> {
  if (signal.aborted) throw new NetError("timeout", `The request took longer than ${ms / 1000} s.`);
  let onAbort: () => void = () => {};
  const aborted = new Promise<never>((_, reject) => {
    onAbort = () => reject(new NetError("timeout", `The request took longer than ${ms / 1000} s.`));
    signal.addEventListener("abort", onAbort, { once: true });
  });
  try {
    return await Promise.race([work, aborted]);
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
}
