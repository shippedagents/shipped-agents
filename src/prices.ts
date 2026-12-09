// What the model's use costs, at Anthropic's prices: one place, so a run's turns and a brief's review are metered alike.
import type { BetaMessage } from "@anthropic-ai/sdk/resources/beta/messages/messages";
import type { Note } from "./log.ts";

type Prices = { input: number; output: number; cacheRead: number; write5m: number; write1h: number };

/**
 * Prices in dollars per million tokens, from Anthropic's model table (2026-11-03). A model missing here, such as a
 * fallback that is not listed, is charged the table's highest price for each kind of token, and the log names it once.
 * Cache reads and writes follow the model's own multipliers where the table states them.
 */
const PRICES: Record<string, Prices> = {
  "claude-opus-5-5": { input: 4, output: 20, cacheRead: 0.2, write5m: 5, write1h: 8 },
  "claude-opus-5": { input: 5, output: 25, cacheRead: 0.5, write5m: 6.25, write1h: 10 },
  "claude-opus-4-8": { input: 5, output: 25, cacheRead: 0.5, write5m: 6.25, write1h: 10 },
  "claude-sonnet-5-5": { input: 2, output: 10, cacheRead: 0.1, write5m: 2.5, write1h: 4 },
  "claude-fable-5-2": { input: 8, output: 40, cacheRead: 0.2, write5m: 10, write1h: 16 },
};

const KINDS = ["input", "output", "cacheRead", "write5m", "write1h"] as const;
const HIGHEST = Object.fromEntries(KINDS.map((kind) => [kind, Math.max(...Object.values(PRICES).map((p) => p[kind]))])) as Prices;

/** A model's prices, or null when the table does not list it. */
export const priceOf = (model: string) => PRICES[model] ?? null;

export interface TurnUsage {
  model: string;
  input: number;
  output: number;
  cacheRead: number;
  write5m: number;
  write1h: number;
  webSearches: number;
  webFetches: number;
  /** Nanodollars, so sums stay exact integers. */
  costNanos: number;
}

/** A response whose usage cannot be metered: it gives a count that is not a whole number of zero or more. */
export class Unmetered extends Error {}

/**
 * Whether `used` has gone past `limit`, or reached it when `reaching` is set. Only two finite numbers can be within a
 * limit, so a count or a limit that is not one is past it, and a meter that went wrong stops what it meters.
 */
export const past = (used: number, limit: number, reaching = false) => !(Number.isFinite(used) && Number.isFinite(limit) && (reaching ? used < limit : used <= limit));

const named = new Set<string>();

/** A count from the response: 0 when it is absent, refused unless it is a whole number of zero or more. */
function counted(value: unknown, field: string): number {
  const n = value ?? 0;
  if (typeof n === "number" && Number.isSafeInteger(n) && n >= 0) return n;
  throw new Unmetered(`The model's response gives ${field} as ${typeof n === "number" ? String(n) : JSON.stringify(n)}, which is not a whole number of zero or more, so its use cannot be metered.`);
}

const costOf = (price: Prices, p: Pick<TurnUsage, (typeof KINDS)[number]>) => Math.round((p.input * price.input + p.output * price.output + p.cacheRead * price.cacheRead + p.write5m * price.write5m + p.write1h * price.write1h) * 1000);

/**
 * What one response used, priced per iteration when the response says which model ran each part. A count it leaves
 * out is 0, as in an iteration that lists its input and output alone; any other count that is not a whole number of
 * zero or more throws `Unmetered`, and nothing of the response is counted.
 */
export function usageOf(message: BetaMessage, requested: string, note?: Note): TurnUsage {
  const u = message.usage;
  const iterations = u.iterations?.length ? u.iterations : null;
  const parts = (iterations ?? [u]).map((it, i) => {
    const at = iterations ? `usage.iterations[${i}].` : "usage.";
    return {
      model: ("model" in it && it.model) || message.model || requested,
      input: counted(it.input_tokens, `${at}input_tokens`),
      output: counted(it.output_tokens, `${at}output_tokens`),
      cacheRead: counted(it.cache_read_input_tokens, `${at}cache_read_input_tokens`),
      write5m: counted(it.cache_creation?.ephemeral_5m_input_tokens ?? it.cache_creation_input_tokens, it.cache_creation?.ephemeral_5m_input_tokens != null ? `${at}cache_creation.ephemeral_5m_input_tokens` : `${at}cache_creation_input_tokens`),
      write1h: counted(it.cache_creation?.ephemeral_1h_input_tokens, `${at}cache_creation.ephemeral_1h_input_tokens`),
    };
  });
  const sum = (key: (typeof KINDS)[number]) => parts.reduce((total, p) => total + p[key], 0);
  const used: TurnUsage = {
    model: message.model || requested,
    input: sum("input"),
    output: sum("output"),
    cacheRead: sum("cacheRead"),
    write5m: sum("write5m"),
    write1h: sum("write1h"),
    webSearches: counted(u.server_tool_use?.web_search_requests, "usage.server_tool_use.web_search_requests"),
    webFetches: counted(u.server_tool_use?.web_fetch_requests, "usage.server_tool_use.web_fetch_requests"),
    costNanos: 0,
  };
  for (const p of parts) {
    const listed = PRICES[p.model];
    if (!listed && note && KINDS.some((kind) => p[kind] > 0) && !named.has(p.model)) {
      named.add(p.model);
      note(`prices: ${p.model} is not in the price table, so its use is charged at the table's highest price for each kind of token`, "warn");
    }
    used.costNanos += costOf(listed ?? HIGHEST, p);
  }
  for (const key of [...KINDS, "costNanos"] as const) {
    if (!Number.isSafeInteger(used[key])) throw new Unmetered(`The model's response adds up to ${used[key]} for ${key}, more than can be counted exactly, so its use cannot be metered.`);
  }
  return used;
}

/**
 * What a response is charged when its own counts cannot be read: for each sampling iteration it lists, or one when it
 * lists none, `input` tokens at the table's highest input-side price and `output` tokens at its highest output price,
 * with `searches` and `fetches` server tool requests. Callers pass a high estimate of what their request could read and
 * write.
 */
export function worstUsage(message: BetaMessage, requested: string, { input, output, searches = 0, fetches = 0 }: { input: number; output: number; searches?: number; fetches?: number }): TurnUsage {
  const iterations = Array.isArray(message.usage?.iterations) ? Math.max(1, message.usage.iterations.length) : 1;
  const inputPrice = Math.max(HIGHEST.input, HIGHEST.write5m, HIGHEST.write1h);
  return {
    model: message.model || requested,
    input: iterations * input,
    output: iterations * output,
    cacheRead: 0,
    write5m: 0,
    write1h: 0,
    webSearches: searches,
    webFetches: fetches,
    costNanos: Math.round(iterations * (input * inputPrice + output * HIGHEST.output) * 1000),
  };
}
