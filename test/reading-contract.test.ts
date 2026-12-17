// The reading's request against what the model vendor documents for each model a desk may read with. Every model in
// the price table needs its entry here, so a model added there without one fails the build before a desk sends it a
// request the vendor refuses. The canned models in the other tests take any request; this one is held to the rules.
import { test } from "node:test";
import assert from "node:assert/strict";
import type { BetaMessage } from "@anthropic-ai/sdk/resources/beta/messages/messages";
import { PRICED_MODELS, usageOf } from "../src/prices.ts";
import { FORMAT, READING_INPUT, READING_OUTPUT, readerRequest, readingBound, tokensOf } from "../src/reportread.ts";
import type { RunDelivery } from "../src/runpart.ts";
import { record, request } from "./runreport.fixture.ts";

type Effort = "low" | "medium" | "high" | "xhigh" | "max";
const EVERY: Effort[] = ["low", "medium", "high", "xhigh", "max"];

/**
 * What the vendor documents for each model, as far as the reading's request goes: whether it takes a forced tool
 * choice, whether it takes adaptive thinking, its most output tokens, whether it takes JSON outputs, and its effort
 * levels.
 */
const DOCUMENTED: Record<string, { forcedToolChoice: boolean; adaptiveThinking: boolean; maxOutput: number; jsonOutputs: boolean; efforts: Effort[] }> = {
  "claude-opus-5-5": { forcedToolChoice: false, adaptiveThinking: true, maxOutput: 128_000, jsonOutputs: true, efforts: EVERY },
  "claude-opus-5": { forcedToolChoice: true, adaptiveThinking: true, maxOutput: 128_000, jsonOutputs: true, efforts: EVERY },
  "claude-opus-4-8": { forcedToolChoice: true, adaptiveThinking: true, maxOutput: 128_000, jsonOutputs: true, efforts: EVERY },
  "claude-sonnet-5-5": { forcedToolChoice: false, adaptiveThinking: true, maxOutput: 128_000, jsonOutputs: true, efforts: EVERY },
  "claude-fable-5-2": { forcedToolChoice: false, adaptiveThinking: true, maxOutput: 128_000, jsonOutputs: true, efforts: EVERY },
  "claude-haiku-5-5": { forcedToolChoice: true, adaptiveThinking: true, maxOutput: 128_000, jsonOutputs: true, efforts: EVERY },
};

const delivery = (findings = 1, text = "The Overview page gives the base URL https://api.acme.example."): { summary: string; run: RunDelivery } => ({
  summary: "The block endpoint answered once paid.",
  run: { result: { reached: "partly", requests: [5] }, stops: [{ request: 6 }], findings: Array.from({ length: findings }, () => ({ title: "The Overview page names the base URL", text, requests: [1], support: [], detour: false, guess: false })) },
});

test("every model the price table lists has the vendor's documented rules here", () => {
  assert.deepEqual([...PRICED_MODELS].sort(), Object.keys(DOCUMENTED).sort());
});

for (const model of PRICED_MODELS) {
  test(`the reading's request is one ${model} takes`, () => {
    const rules = DOCUMENTED[model];
    assert.ok(rules, `${model} is in the price table with no documented rules for the reading's request`);
    const sent = readerRequest({ model, brief: "Make a first paid call.", lines: record, delivery: delivery(), inputCap: READING_INPUT }) as Record<string, unknown> & ReturnType<typeof readerRequest>;
    const choice = sent.tool_choice as { type: string } | undefined;
    assert.ok(choice === undefined || choice.type === "auto" || choice.type === "none" || rules.forcedToolChoice, "no forced tool choice where it is refused");
    assert.deepEqual(sent.thinking, { type: "adaptive" }, "thinking is set, not left to the model's default");
    assert.ok(rules.adaptiveThinking);
    assert.ok(rules.efforts.includes(sent.output_config.effort), `effort ${sent.output_config.effort}`);
    assert.ok(sent.max_tokens <= rules.maxOutput, `max_tokens ${sent.max_tokens} within ${rules.maxOutput}`);
    assert.equal(sent.max_tokens, READING_OUTPUT);
    assert.equal(sent.output_config.format.type, "json_schema");
    assert.ok(rules.jsonOutputs);
    for (const sampling of ["temperature", "top_p", "top_k"]) assert.ok(!(sampling in sent), `${sampling} is never set`);
    assert.equal(sent.messages.at(-1)!.role, "user", "no prefilled answer");
    assert.deepEqual(sent.messages[0]!.content[1]!.cache_control, { type: "ephemeral" }, "the record is written to the five-minute cache, the price the bound counts");
  });
}

/** Every schema object in `schema`, with the path it sits at. */
function* objects(schema: unknown, at = "$"): Generator<[string, Record<string, unknown>]> {
  if (Array.isArray(schema)) for (const [i, item] of schema.entries()) yield* objects(item, `${at}[${i}]`);
  else if (schema && typeof schema === "object") {
    yield [at, schema as Record<string, unknown>];
    for (const [key, value] of Object.entries(schema)) if (key !== "enum" && key !== "const" && key !== "default") yield* objects(value, `${at}.${key}`);
  }
}

test("the answer's schema keeps to the documented limits of JSON outputs", () => {
  const nodes = [...objects(FORMAT.schema)];
  const unsupported = ["oneOf", "not", "minimum", "maximum", "exclusiveMinimum", "exclusiveMaximum", "multipleOf", "minLength", "maxLength", "maxItems", "uniqueItems", "contains", "minContains", "maxContains", "prefixItems", "patternProperties", "if", "then", "else", "dependentSchemas", "propertyNames", "$ref", "$defs", "definitions", "$schema"];
  for (const [at, node] of nodes) {
    for (const keyword of unsupported) assert.ok(!(keyword in node), `${at} uses ${keyword}`);
    if ("minItems" in node) assert.ok(node.minItems === 0 || node.minItems === 1, `${at} minItems`);
    if (node.type === "object") {
      assert.equal(node.additionalProperties, false, `${at} is closed`);
      assert.deepEqual([...((node.required as string[]) ?? [])].sort(), Object.keys((node.properties as object) ?? {}).sort(), `${at} leaves nothing optional`);
    }
    if ("anyOf" in node) assert.ok(!("type" in node) && !("properties" in node), `${at} puts anyOf beside type or properties`);
    if (Array.isArray(node.enum)) {
      const folded = (node.enum as unknown[]).map((v) => String(v).toLowerCase());
      assert.equal(new Set(folded).size, folded.length, `${at} has enum values that differ only in case`);
    }
  }
  const properties = nodes.flatMap(([, node]) => (node.type === "object" ? Object.values(node.properties as Record<string, Record<string, unknown>>) : []));
  const unions = properties.filter((p) => "anyOf" in p || Array.isArray(p.type));
  const optional = nodes.reduce((n, [, node]) => n + (node.type === "object" ? Object.keys(node.properties as object).length - ((node.required as string[]) ?? []).length : 0), 0);
  assert.ok(unions.length <= 16, `${unions.length} parameters with union types`);
  const said = (FORMAT.schema as { properties: { statements: { items: { properties: Record<string, { type?: unknown; anyOf?: { type: string }[] }> } } } }).properties.statements.items.properties;
  assert.deepEqual(said.passage!.type, ["string", "null"], "a found may come with no passage, as an absence does");
  assert.ok(said.request!.anyOf!.some((t) => t.type === "integer"), "and names its request by number");
  assert.ok(optional <= 24, `${optional} optional parameters`);
});

test("a failed call of the largest request the builder can make is metered at the bound, and a whole call within its caps never above it", () => {
  const big = "Calls cost one cent and the page lists every plan. ".repeat(40_000);
  const lines = [...record, ...Array.from({ length: 8 }, (_, i) => request(`https://docs.acme.example/big/${i}`, true, { request: 13 + i, status: 200, contentType: "text/plain", body: big, truncated: false })).flat()];
  for (const model of PRICED_MODELS) {
    for (const inputCap of [20_000, READING_INPUT]) {
      const sent = readerRequest({ model, brief: big.slice(0, 200_000), lines, delivery: delivery(12, big.slice(0, 900)), inputCap });
      const counted = tokensOf(sent.system) + tokensOf(JSON.stringify(sent.output_config.format)) + sent.messages[0]!.content.reduce((n, b) => n + tokensOf(b.text), 0);
      assert.ok(counted <= inputCap, `${model}: the request counts ${counted} against its cap of ${inputCap}`);
      const bound = readingBound(model, inputCap);
      assert.ok(bound.input >= counted && bound.output === sent.max_tokens && bound.estimated, "a failed call is metered at the bound, which counts the whole request");
      const written = 2_000;
      const full = { id: "m", type: "message", role: "assistant", model, stop_reason: "end_turn", stop_sequence: null, content: [], usage: { input_tokens: inputCap - written, output_tokens: READING_OUTPUT, cache_creation_input_tokens: written, cache_read_input_tokens: 0, cache_creation: { ephemeral_5m_input_tokens: written, ephemeral_1h_input_tokens: 0 }, server_tool_use: null, iterations: null } } as unknown as BetaMessage;
      assert.ok(usageOf(full, model).costNanos <= bound.costNanos, `${model}: a call that reads its cap and writes its whole output is metered within the bound`);
    }
  }
});

test("the live check's made-up record and report make a request in the reading's shape, under its cap", async () => {
  const { CHECK_DELIVERY, CHECK_RECORD } = await import("../ops/reading-check.ts");
  const sent = readerRequest({ model: "claude-sonnet-5-5", brief: "Make a first successful paid call to this product.", lines: CHECK_RECORD, delivery: CHECK_DELIVERY, inputCap: READING_INPUT });
  assert.match(sent.messages[0]!.content[1]!.text, /\[request 2, [^\]]+\] GET https:\/\/api\.acme\.example\/v1\/quote\?symbol=ACME -> 200/);
  assert.match(sent.messages[0]!.content[2]!.text, /finding 2 \(rests on requests 2\): The quote names its exchange/);
  assert.ok(sent.messages[0]!.content.reduce((n, b) => n + tokensOf(b.text), 0) < 5_000, "it costs cents");
});
