// What the model's use costs, at Anthropic's prices: one place, so a run's turns and a brief's review are metered alike.
import type { BetaMessage } from "@anthropic-ai/sdk/resources/beta/messages/messages";

/**
 * Prices in dollars per million tokens, from Anthropic's model table (2026-11-03). A model missing here, such as a
 * fallback that is not listed, is priced as the model the run asked for. Cache reads and writes follow the model's own
 * multipliers where the table states them.
 */
const PRICES: Record<string, { input: number; output: number; cacheRead: number; write5m: number; write1h: number }> = {
  "claude-opus-5-5": { input: 4, output: 20, cacheRead: 0.2, write5m: 5, write1h: 8 },
  "claude-opus-5": { input: 5, output: 25, cacheRead: 0.5, write5m: 6.25, write1h: 10 },
  "claude-opus-4-8": { input: 5, output: 25, cacheRead: 0.5, write5m: 6.25, write1h: 10 },
  "claude-sonnet-5-5": { input: 2, output: 10, cacheRead: 0.1, write5m: 2.5, write1h: 4 },
  "claude-fable-5-2": { input: 8, output: 40, cacheRead: 0.2, write5m: 10, write1h: 16 },
};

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

/** What one response used, priced per iteration when the response says which model ran each part. */
export function usageOf(message: BetaMessage, requested: string): TurnUsage {
  const u = message.usage;
  const parts = u.iterations?.length
    ? u.iterations.map((it) => ({ model: ("model" in it && it.model) || message.model || requested, input: it.input_tokens, output: it.output_tokens, cacheRead: it.cache_read_input_tokens, write5m: it.cache_creation?.ephemeral_5m_input_tokens ?? it.cache_creation_input_tokens, write1h: it.cache_creation?.ephemeral_1h_input_tokens ?? 0 }))
    : [{ model: message.model || requested, input: u.input_tokens, output: u.output_tokens, cacheRead: u.cache_read_input_tokens ?? 0, write5m: u.cache_creation?.ephemeral_5m_input_tokens ?? u.cache_creation_input_tokens ?? 0, write1h: u.cache_creation?.ephemeral_1h_input_tokens ?? 0 }];
  let costNanos = 0;
  for (const p of parts) {
    const price = PRICES[p.model] ?? PRICES[requested] ?? PRICES["claude-opus-5-5"]!;
    costNanos += Math.round((p.input * price.input + p.output * price.output + p.cacheRead * price.cacheRead + p.write5m * price.write5m + p.write1h * price.write1h) * 1000);
  }
  const sum = (key: "input" | "output" | "cacheRead" | "write5m" | "write1h") => parts.reduce((total, p) => total + p[key], 0);
  return {
    model: message.model || requested,
    input: sum("input"),
    output: sum("output"),
    cacheRead: sum("cacheRead"),
    write5m: sum("write5m"),
    write1h: sum("write1h"),
    webSearches: u.server_tool_use?.web_search_requests ?? 0,
    webFetches: u.server_tool_use?.web_fetch_requests ?? 0,
    costNanos,
  };
}
