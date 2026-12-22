import type { BetaMessage, BetaMessageParam, MessageCreateParamsBase } from "@anthropic-ai/sdk/resources/beta/messages/messages";
import type { MessagesApi } from "./model.ts";

/** What the model provider lets the desk's organisation use in a minute. Tokens read from the cache count toward none of it. */
export interface RateLimits {
  requests: number;
  input: number;
  output: number;
}

/**
 * Env: `SA_MODEL_RPM` (4,000), `SA_MODEL_ITPM` (2,000,000) and `SA_MODEL_OTPM` (400,000): the provider's requests, uncached
 * input tokens and output tokens a minute for the desk's model, as its Console shows them.
 */
export function rateLimits(env: NodeJS.ProcessEnv = process.env): RateLimits {
  const int = (key: string, fallback: number, min: number) => {
    const value = Number(env[key] || fallback);
    if (!Number.isInteger(value) || value < min) throw new Error(`${key} is a whole number of at least ${min}.`);
    return value;
  };
  return { requests: int("SA_MODEL_RPM", 4_000, 1), input: int("SA_MODEL_ITPM", 2_000_000, 10_000), output: int("SA_MODEL_OTPM", 400_000, 1_000) };
}

/** The share of each limit the desk uses: its counts are estimates until a response comes back. */
const SHARE = 0.9;
/** How much of a minute's limit a burst may take at once, in seconds' worth. Limits can be enforced over less than a minute. */
const BURST = 10;
/** The longest the desk holds every request back on the provider's word. */
const MAX_PAUSE = 300;
/** How many requests that deliver go in a row while others wait. */
const DELIVERING_IN_A_ROW = 4;
/** Output tokens a request is taken to write until the desk has seen some. */
const FIRST_OUTPUT = 1_500;

export interface Use {
  input: number;
  output: number;
}

/** The request was never sent: the run it was for stopped while it waited its turn. */
export class NotSent extends Error {
  constructor() {
    super("The run stopped before its model request was sent.");
  }
}

/** Whose request waits, and whether it is the one that delivers. */
export interface Waiting {
  lane?: string;
  delivers?: boolean;
  /** A part of a hire's: it waits at the gate even on a desk that no longer works parts at once. */
  part?: boolean;
  signal?: AbortSignal;
}

/**
 * The desk's one gate to its model: each request waits until the minute's requests, input and output have room for it,
 * so many runs at once queue here instead of being refused there. The requests that deliver go first, since a run about
 * to be cut off has no later chance, except that after a few of them in a row one that does not goes, so a hundred parts
 * delivering at once hold up a seat's message for a few requests and no longer. Otherwise the lanes take turns, one
 * request each, so a hire of a hundred parts and a seat with one message wait alike. Within a lane, first come first served. What a request is taken to use is put right
 * once its response says. A refusal that names a wait holds every request back for that long, since the limit is the
 * organisation's and not one run's.
 */
export function modelGate(limits: RateLimits, { now = Date.now }: { now?: () => number } = {}) {
  const rate = { requests: (limits.requests * SHARE) / 60_000, input: (limits.input * SHARE) / 60_000, output: (limits.output * SHARE) / 60_000 };
  const kinds = ["requests", "input", "output"] as const;
  type Need = Record<(typeof kinds)[number], number>;
  const room = (kind: (typeof kinds)[number]) => Math.max(1, rate[kind] * BURST * 1_000);
  const level = { requests: room("requests"), input: room("input"), output: room("output") };
  let at = now();
  let heldUntil = 0;
  let wrote = FIRST_OUTPUT;
  let timer: NodeJS.Timeout | null = null;
  interface Entry {
    lane: string;
    delivers: boolean;
    need: Need;
    go: () => void;
  }
  const queue: Entry[] = [];
  /** When each lane with a request waiting last sent one: the longest ago goes next. */
  const served = new Map<string, number>();
  let turn = 0;
  let row = 0;

  function refill() {
    const t = now();
    for (const kind of kinds) level[kind] = Math.min(room(kind), level[kind] + Math.max(0, t - at) * rate[kind]);
    at = t;
  }

  function first(): Entry {
    const delivering = queue.some((e) => e.delivers) && (row < DELIVERING_IN_A_ROW || queue.every((e) => e.delivers));
    return queue.filter((e) => e.delivers === delivering).reduce((best, e) => ((served.get(e.lane) ?? 0) < (served.get(best.lane) ?? 0) ? e : best));
  }

  function next() {
    if (timer) clearTimeout(timer);
    timer = null;
    refill();
    while (queue.length) {
      const entry = first();
      const { need } = entry;
      // One larger than a burst goes once the bucket is full, and the ones after it wait for what it took.
      const wait = Math.max(heldUntil - now(), ...kinds.map((kind) => (Math.min(need[kind], room(kind)) - level[kind]) / rate[kind]));
      if (wait > 0) {
        timer = setTimeout(next, Math.ceil(wait));
        return;
      }
      for (const kind of kinds) level[kind] -= need[kind];
      queue.splice(queue.indexOf(entry), 1);
      served.set(entry.lane, ++turn);
      row = entry.delivers ? row + 1 : 0;
      entry.go();
    }
    served.clear();
  }

  return {
    /** Waits for room for a request that reads about `input` uncached tokens. Returns what puts its use right. */
    enter(input: number, { lane = "", delivers = false, signal }: Waiting = {}): Promise<(used: Use | null) => void> {
      return new Promise((resolve, reject) => {
        if (signal?.aborted) return reject(new NotSent());
        const need = { requests: 1, input, output: wrote };
        const entry: Entry = {
          lane,
          delivers,
          need,
          go: () => {
            signal?.removeEventListener("abort", leave);
            resolve((used) => {
              refill();
              level.input += need.input - (used?.input ?? 0);
              level.output += need.output - (used?.output ?? 0);
              if (used) wrote = Math.round(wrote * 0.9 + used.output * 0.1);
              next();
            });
          },
        };
        const leave = () => {
          queue.splice(queue.indexOf(entry), 1);
          reject(new NotSent());
          next();
        };
        signal?.addEventListener("abort", leave, { once: true });
        queue.push(entry);
        next();
      });
    },
    /** Holds every request back: the provider named a wait. */
    pause(seconds: number) {
      heldUntil = Math.max(heldUntil, now() + Math.min(seconds, MAX_PAUSE) * 1_000);
      next();
    },
    waiting: () => queue.length,
    pausedFor: () => Math.max(0, Math.ceil((heldUntil - now()) / 1_000)),
  };
}

export type ModelGate = ReturnType<typeof modelGate>;

/** `fetch` that tells the gate of each refusal that names a wait, one the SDK then retries itself included. */
export const watched = (gate: Pick<ModelGate, "pause">, send: typeof fetch = fetch): typeof fetch => async (...request) => {
  const response = await send(...request);
  const after = response.status === 429 ? Number(response.headers.get("retry-after")) : 0;
  if (after > 0) gate.pause(after);
  return response;
};

/** A token is about four bytes of the JSON a request is sent as. */
const tokensIn = (value: unknown) => Math.ceil(Buffer.byteLength(JSON.stringify(value) ?? "") / 4);

/**
 * `api` behind the gate: all its requests on a desk that works parts at once (`all`), and a part's on any desk, so a
 * hire quoted before the desk stopped splitting hires still waits its turn. What a request reads without the cache is
 * estimated from what its conversation added since its last response, as the cache holds the rest.
 */
export function gated(api: MessagesApi, gate: ModelGate, { all = true }: { all?: boolean } = {}): MessagesApi {
  const read = new WeakMap<BetaMessageParam, number>();
  const uncached = (params: MessageCreateParamsBase) => {
    const first = params.messages[0];
    const known = first === undefined ? undefined : read.get(first);
    return known === undefined ? tokensIn([params.system, params.tools, params.messages]) : tokensIn(params.messages.slice(known));
  };
  return {
    stream(params, options, wait) {
      if (!all && !wait?.part) return api.stream(params, options, wait);
      return {
        async finalMessage(): Promise<BetaMessage> {
          const enter = () => gate.enter(uncached(params), { ...wait, signal: options?.signal });
          const used = await (wait?.pauseBilling ? wait.pauseBilling(enter) : enter());
          try {
            const message = await api.stream(params, options).finalMessage();
            const u = message.usage;
            used({ input: (u?.input_tokens ?? 0) + (u?.cache_creation_input_tokens ?? 0), output: u?.output_tokens ?? 0 });
            if (params.messages[0]) read.set(params.messages[0], params.messages.length);
            return message;
          } catch (error) {
            used(null);
            throw error;
          }
        },
      };
    },
  };
}
