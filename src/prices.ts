// What the model's use costs, at Anthropic's prices: one place, so a run's turns and a brief's review are metered alike.
import type { BetaMessage, MessageCreateParamsBase } from "@anthropic-ai/sdk/resources/beta/messages/messages";
import type { Note } from "./log.ts";

type Prices = { input: number; output: number; cacheRead: number; write5m: number; write1h: number };

/**
 * Prices in dollars per million tokens, from Anthropic's model table (2026-11-03). An id that is a listed name with a
 * date after it, such as claude-opus-5-5-20261103, has that name's prices. A model that matches no listed name, such as
 * a fallback that is not listed, is charged the table's highest price for each kind of token, and the log names it
 * once. Cache reads and writes follow the model's own multipliers where the table states them. Claude Haiku 5.5 costs
 * a fifth of these prices on a prompt of 100,000 tokens or fewer; one table rate covers both, so it is listed at the
 * rate for longer prompts and a short call is counted at up to five times its cost.
 */
const PRICES: Record<string, Prices> = {
  "claude-opus-5-5": { input: 4, output: 20, cacheRead: 0.2, write5m: 5, write1h: 8 },
  "claude-opus-5": { input: 5, output: 25, cacheRead: 0.5, write5m: 6.25, write1h: 10 },
  "claude-opus-4-8": { input: 5, output: 25, cacheRead: 0.5, write5m: 6.25, write1h: 10 },
  "claude-sonnet-5-5": { input: 2, output: 10, cacheRead: 0.1, write5m: 2.5, write1h: 4 },
  "claude-fable-5-2": { input: 8, output: 40, cacheRead: 0.2, write5m: 10, write1h: 16 },
  "claude-haiku-5-5": { input: 0.5, output: 2.5, cacheRead: 0.05, write5m: 0.625, write1h: 1 },
};

const KINDS = ["input", "output", "cacheRead", "write5m", "write1h"] as const;
const HIGHEST = Object.fromEntries(KINDS.map((kind) => [kind, Math.max(...Object.values(PRICES).map((p) => p[kind]))])) as Prices;

const DATED = /^(\d{8}|\d{4}-\d{2}-\d{2})$/;

/** The models the price table lists by name. */
export const PRICED_MODELS: readonly string[] = Object.keys(PRICES);

/** A model's prices, its own or those of the longest listed name it adds a date to, or null when it matches none. */
export function priceOf(model: string): Prices | null {
  if (Object.hasOwn(PRICES, model)) return PRICES[model]!;
  const name = Object.keys(PRICES).filter((listed) => model.startsWith(`${listed}-`) && DATED.test(model.slice(listed.length + 1))).sort((a, b) => b.length - a.length)[0];
  return name ? PRICES[name]! : null;
}

/** The prices a model's use is charged at: its own, or the table's highest for each kind of token when it is not listed. */
export const chargedAt = (model: string): Prices => priceOf(model) ?? HIGHEST;

/** The largest context window Anthropic documents for any model: no step of a request reads more. */
const CONTEXT_WINDOW = 1_000_000;
/** The iterations the server's tool loop runs in one request before it pauses: Anthropic's documented default. */
const SERVER_LOOP = 10;
/** The most output tokens one response holds on any model Anthropic documents. */
const MAX_OUTPUT = 128_000;
export const SEARCH_NANOS = 10_000_000;
export const MIN_OUTPUT = 4_096;
export const STANDARD_REQUEST = { service_tier: "standard_only", inference_geo: "global" } as const;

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
  /** Charged at an estimate, because the response's own counts could not be read. */
  estimated?: true;
}

/** One request on a priced model, with no server tools, fallback or compaction and only five-minute caching. */
export function boundedUsage(model: string, output: number): TurnUsage {
  const price = priceOf(model);
  if (!price) throw new Error(`No price is configured for ${model}, so its next request cannot be reserved.`);
  if (!Number.isSafeInteger(output) || output < 1 || output > MAX_OUTPUT) throw new Error("A bounded request needs from 1 to 128000 output tokens.");
  return { model, input: CONTEXT_WINDOW, output, cacheRead: 0, write5m: 0, write1h: 0, webSearches: 0, webFetches: 0, costNanos: Math.ceil((CONTEXT_WINDOW * Math.max(price.input, price.write5m) + output * price.output) * 1000), estimated: true };
}

/** A response whose usage cannot be metered: it gives a count that is not a whole number of zero or more. */
export class Unmetered extends Error {}

/**
 * Whether `used` has gone past `limit`, or reached it when `reaching` is set. Only two finite numbers can be within a
 * limit, so a count or a limit that is not one is past it, and a meter that went wrong stops what it meters.
 */
export const past = (used: number, limit: number, reaching = false) => !(Number.isFinite(used) && Number.isFinite(limit) && (reaching ? used < limit : used <= limit));

const named = new Set<string>();

/** Every count a response's usage gives, by path, so a count the desk does not price can be named. */
const PRICED = new Set([
  ...["", "iterations[]."].flatMap((at) => ["input_tokens", "output_tokens", "cache_read_input_tokens", "cache_creation_input_tokens", "cache_creation.ephemeral_5m_input_tokens", "cache_creation.ephemeral_1h_input_tokens"].map((field) => `${at}${field}`)),
  "server_tool_use.web_search_requests",
  "server_tool_use.web_fetch_requests",
  // Part of output_tokens, which is priced whole.
  "output_tokens_details.thinking_tokens",
]);

function countsIn(value: unknown, path: string, out: string[]): string[] {
  if (typeof value === "number") out.push(path);
  else if (Array.isArray(value)) for (const item of value) countsIn(item, `${path}[]`, out);
  else if (value && typeof value === "object") for (const [key, item] of Object.entries(value)) countsIn(item, path ? `${path}.${key}` : key, out);
  return out;
}

/** A count from the response: 0 when it is absent, refused unless it is a whole number of zero or more. */
export function counted(value: unknown, field: string): number {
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
  for (const path of countsIn(u, "", [])) {
    if (PRICED.has(path) || !note || named.has(`usage.${path}`)) continue;
    named.add(`usage.${path}`);
    note(`prices: the model's usage gives usage.${path}, a count the desk does not price, so it counts for nothing`, "warn");
  }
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
    const listed = priceOf(p.model);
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

/** Meter only the single configured-model call whose cost was reserved by `boundedUsage`. */
export function boundedUsageOf(message: BetaMessage, requested: string, output: number, note?: Note): TurnUsage {
  const bound = boundedUsage(requested, output);
  const usage = message.usage;
  if (!usage) throw new Unmetered("The model service returned no usage for its reserved request.");
  if (!message.model || priceOf(message.model) !== priceOf(requested)) throw new Unmetered("The response did not name the reserved model.");
  if (usage.speed === "fast" || (usage.inference_geo && usage.inference_geo !== "global") || (usage.service_tier && usage.service_tier !== "standard")) throw new Unmetered("The model service returned a different pricing tier.");
  if (usage.server_tool_use && Object.values(usage.server_tool_use).some((n) => n != null && n !== 0)) throw new Unmetered("The model service used an unreserved server tool.");
  if (usage.iterations && (!Array.isArray(usage.iterations) || usage.iterations.length > 1 || usage.iterations.some((part) => part?.type !== "message"))) throw new Unmetered("The model service reported an unreserved iteration.");
  for (const part of [usage, ...(usage.iterations ?? [])]) {
    for (const key of ["input_tokens", "output_tokens", "cache_read_input_tokens", "cache_creation_input_tokens"] as const) {
      const value = part[key];
      if (value !== usage[key]) throw new Unmetered("The model service returned inconsistent token counts.");
      if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) throw new Unmetered(`The model service omitted or misreported ${key} for its reserved request.`);
    }
    const cache = part.cache_creation;
    if (cache && (cache.ephemeral_1h_input_tokens !== 0 || cache.ephemeral_5m_input_tokens !== part.cache_creation_input_tokens)) throw new Unmetered("The model service reported cache use outside the reserved five-minute cache.");
    const model = ("model" in part && part.model) || message.model;
    if (!model || priceOf(model) !== priceOf(requested)) throw new Unmetered("The model service answered the reserved request with a different model.");
  }
  const used = usageOf(message, requested, note);
  if (used.input + used.cacheRead + used.write5m + used.write1h > bound.input || used.output > output || used.write1h > 0 || used.webSearches > 0 || used.webFetches > 0 || used.costNanos > bound.costNanos) throw new Unmetered("The model service reported usage beyond the reserved request bound.");
  return used;
}

/** The tokens the model read on the response's last step: its input, cache reads and cache writes. */
export function contextOf(message: BetaMessage): number {
  const u = message.usage.iterations?.at(-1) ?? message.usage;
  return counted(u.input_tokens, "input_tokens") + counted(u.cache_read_input_tokens, "cache_read_input_tokens") + counted(u.cache_creation_input_tokens, "cache_creation_input_tokens");
}

/**
 * What a response is charged when its own counts cannot be read: a bound on what `params` could read and write, at the
 * table's highest prices, every input token at its highest input-side price. The request runs in at most the server
 * loop's 10 steps when the server runs tools for it (search, fetch, code or MCP servers), and in one otherwise, plus
 * one when it may compact. Each step reads the request (its size in bytes, or the compaction trigger when larger) and
 * what the server adds: up to max_content_tokens for each fetch, and the whole context window for a search, code, an
 * MCP call or a fetch without that limit, as no documented limit bounds them; no step reads more than the window. Each
 * step writes max_tokens, at most the 128,000 tokens a response can hold.
 *
 * So the estimate is at most 11 steps of 1M tokens read and 128,000 written, 232.32 dollars, for a request with server
 * tools that may compact (204.16 at the desk's default max_tokens of 64,000); 42.24 dollars without server tools
 * (37.12), and 21.12 for a request that neither runs server tools nor compacts. Outside the bound: a request the API
 * ran past its documented loop limit, context window or output limit, and one with more tokens than bytes.
 */
export function worstUsage(message: BetaMessage, requested: string, params: MessageCreateParamsBase, compactAt = 0): TurnUsage {
  const tools = (params.tools ?? []) as { type?: string; max_uses?: number | null; max_content_tokens?: number | null }[];
  const of = (kind: string) => tools.filter((tool) => tool.type?.startsWith(kind));
  const allowed = (kind: string) => of(kind).reduce((n, tool) => n + (tool.max_uses ?? 0), 0);
  const fetches = allowed("web_fetch");
  const fetchBound = of("web_fetch").every((tool) => tool.max_content_tokens) ? Math.max(0, ...of("web_fetch").map((tool) => tool.max_content_tokens!)) : CONTEXT_WINDOW;
  const mcp = (params.mcp_servers?.length ?? 0) > 0;
  const open = mcp || of("web_search").length > 0 || of("code_execution").length > 0 || (fetchBound === CONTEXT_WINDOW && of("web_fetch").length > 0);
  const serverRuns = mcp || of("web_search").length + of("web_fetch").length + of("code_execution").length > 0;
  const compacts = params.context_management?.edits?.some((edit) => edit.type.startsWith("compact")) ?? false;
  const steps = (serverRuns ? SERVER_LOOP : 1) + (compacts ? 1 : 0);
  const read = Math.min(CONTEXT_WINDOW, Math.max(Buffer.byteLength(JSON.stringify(params)), compactAt) + fetches * fetchBound + (open ? CONTEXT_WINDOW : 0));
  const written = Math.min(params.max_tokens, MAX_OUTPUT);
  const inputPrice = Math.max(HIGHEST.input, HIGHEST.write5m, HIGHEST.write1h);
  return {
    model: message.model || requested,
    input: steps * read,
    output: steps * written,
    cacheRead: 0,
    write5m: 0,
    write1h: 0,
    webSearches: allowed("web_search"),
    webFetches: fetches,
    costNanos: Math.min(Number.MAX_SAFE_INTEGER, Math.round(steps * (read * inputPrice + written * HIGHEST.output) * 1000)),
    estimated: true,
  };
}
