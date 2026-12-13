import { DeskRefusal, QuoteExpired, RateLimited, ShippedError, Unreachable } from "./errors.ts";

export interface HttpOptions {
  base: string;
  fetch: typeof fetch;
  /** Attempts per request, the first included. */
  attempts: number;
  /** The longest the client waits on its own before a retry; a longer Retry-After is handed back to the caller. */
  maxWait: number;
  /** Per attempt, milliseconds. */
  timeout: number;
  onRetry?: (retry: { path: string; attempt: number; waitMs: number; reason: string }) => void;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
}

export interface Call {
  body?: unknown;
  /** Raw bytes to send in place of a JSON body. */
  bytes?: Uint8Array<ArrayBuffer> | Blob;
  headers?: Record<string, string>;
  /** Statuses answered as they are instead of thrown. */
  accept?: readonly number[];
  signal?: AbortSignal;
  /** How long this request may take, in place of the client's timeout: a large upload takes longer. */
  timeout?: number;
  /** Keep a successful answer's body as bytes, such as a file, instead of reading it as text. */
  raw?: true;
  cache?: "no-cache";
}

export interface Answer {
  status: number;
  headers: Headers;
  text: string;
  /** The body of a successful answer to a call made with `raw`. */
  bytes?: Uint8Array<ArrayBuffer>;
}

export const sleep = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason);
    const timer = setTimeout(done, ms);
    function done() {
      signal?.removeEventListener("abort", stop);
      resolve();
    }
    function stop() {
      clearTimeout(timer);
      reject(signal!.reason);
    }
    signal?.addEventListener("abort", stop, { once: true });
  });

const retryAfterOf = (headers: Headers): number | null => {
  const value = headers.get("retry-after");
  if (!value) return null;
  if (/^\d+$/.test(value.trim())) return Number(value);
  const at = Date.parse(value);
  return Number.isNaN(at) ? null : Math.max(0, Math.ceil((at - Date.now()) / 1000));
};

/** The error for a desk's non-2xx answer: its own code and detail when the body has them. */
export function refusal(status: number, text: string, headers: Headers, base: string): DeskRefusal | ShippedError {
  let body: { error?: unknown; detail?: unknown } | null;
  try {
    body = JSON.parse(text) as { error?: unknown; detail?: unknown } | null;
  } catch {
    body = null;
  }
  const code = typeof body?.error === "string" ? body.error : `http_${status}`;
  const detail = typeof body?.detail === "string" ? body.detail : `${base} answered ${status} without a desk's explanation. Check that it is the address of a Shipped Agents desk.`;
  if (code === "quote_expired") return new QuoteExpired(code, detail);
  const retryAfter = retryAfterOf(headers);
  if (status === 429) return new RateLimited(status, code, detail, retryAfter);
  const facts = Object.fromEntries(Object.entries(body ?? {}).filter((e): e is [string, number | string] => e[0] !== "error" && e[0] !== "detail" && (typeof e[1] === "number" || typeof e[1] === "string")));
  return new DeskRefusal(status, code, detail, retryAfter, facts);
}

/**
 * A restart or a failing gateway is worth a retry. A 503 with a reason of its own, such as no free agent, goes back to
 * the caller.
 */
const transient = (status: number, text: string) => status === 502 || status === 504 || (status === 503 && (!text.trim().startsWith("{") || /"shutting_down"/.test(text)));

/** The system's code for a failed connection, such as ENOTFOUND, from wherever the fetch implementation keeps it. */
function netCode(error: unknown): string | null {
  for (let e = error as { code?: unknown; cause?: unknown } | undefined, depth = 0; e && depth < 6; e = e.cause as typeof e, depth++) {
    if (typeof e.code === "string" && /^E[A-Z]+$/.test(e.code)) return e.code;
  }
  return null;
}

export function http(options: HttpOptions) {
  const base = options.base.replace(/\/+$/, "");
  const wait = options.sleep ?? sleep;

  // Every request is safe to repeat: the desk answers a repeated payment, acceptance or seat message with the same task.
  async function send(method: "GET" | "POST" | "PUT", path: string, call: Call = {}): Promise<Answer> {
    const attempts = options.attempts;
    let last: ShippedError | null = null;
    for (let attempt = 1; attempt <= attempts; attempt++) {
      const headers: Record<string, string> = { accept: "application/json", ...call.headers };
      if (call.body !== undefined) headers["content-type"] = "application/json";
      if (call.bytes !== undefined) headers["content-type"] = "application/octet-stream";
      const timeout = call.timeout ?? options.timeout;
      const signal = call.signal ? AbortSignal.any([call.signal, AbortSignal.timeout(timeout)]) : AbortSignal.timeout(timeout);
      let response: Response;
      try {
        response = await options.fetch(`${base}${path}`, { method, headers, body: call.bytes ?? (call.body === undefined ? undefined : JSON.stringify(call.body)), signal, ...(call.cache ? { cache: call.cache } : {}) });
      } catch (error) {
        if (call.signal?.aborted) throw call.signal.reason;
        const timedOut = (error as Error).name === "TimeoutError";
        const net = netCode(error);
        // A name that does not resolve, or a port nothing listens on, is an address to fix, not a connection to wait for.
        const wrong = net === "ENOTFOUND" || net === "ECONNREFUSED";
        const why = timedOut ? `did not answer within ${timeout / 1000} seconds` : net === "ENOTFOUND" ? `could not be reached: no host is named ${new URL(base).hostname}` : net === "ECONNREFUSED" ? `could not be reached: nothing answers at ${new URL(base).host}` : "could not be reached";
        last = Object.assign(new Unreachable("unreachable", `The desk at ${base} ${why}. ${wrong ? "Check the desk's address." : "Try again; a repeated request is safe."}`, { cause: error }), { desk: base, why });
        if (wrong) break;
        if (attempt < attempts) await pause(path, attempt, null, timedOut ? "no answer" : "unreachable", call.signal);
        continue;
      }
      if (call.raw && response.ok) return { status: response.status, headers: response.headers, text: "", bytes: new Uint8Array(await response.arrayBuffer()) };
      const text = await response.text();
      if (response.ok || call.accept?.includes(response.status)) return { status: response.status, headers: response.headers, text };
      const error = refusal(response.status, text, response.headers, base);
      const after = retryAfterOf(response.headers);
      const again = response.status === 429 || transient(response.status, text);
      if (!again || attempt === attempts || (after !== null && after > options.maxWait)) {
        if (transient(response.status, text)) throw new Unreachable("unavailable", `The desk at ${base} is restarting or behind a failing gateway (${response.status}). Try again in a minute; a repeated request is safe.`, { cause: error });
        throw error;
      }
      last = error;
      await pause(path, attempt, after, response.status === 429 ? "rate limited" : "restarting", call.signal);
    }
    throw last!;
  }

  async function pause(path: string, attempt: number, after: number | null, reason: string, signal?: AbortSignal) {
    const backoff = Math.min(options.maxWait * 1000, 500 * 2 ** (attempt - 1));
    const waitMs = after !== null ? after * 1000 : Math.round(backoff * (0.75 + Math.random() * 0.5));
    options.onRetry?.({ path, attempt, waitMs, reason });
    await wait(waitMs, signal);
  }

  const parse = <T>(answer: Answer, path: string): T => {
    try {
      return JSON.parse(answer.text) as T;
    } catch {
      throw new ShippedError("bad_answer", `The desk's answer to ${path} is not JSON. Check that ${base} is a Shipped Agents desk.`);
    }
  };

  return {
    base,
    send,
    parse,
    get: async <T>(path: string, call?: Call) => parse<T>(await send("GET", path, call), path),
    post: async <T>(path: string, body: unknown, call?: Call) => parse<T>(await send("POST", path, { ...call, body }), path),
  };
}

export type Http = ReturnType<typeof http>;
