import { createHash, randomUUID } from "node:crypto";
import Anthropic, { type Middleware } from "@anthropic-ai/sdk";
import type { BetaContentBlock, BetaMessage, BetaMessageParam, BetaToolResultBlockParam, BetaToolUnion, MessageCreateParamsBase } from "@anthropic-ai/sdk/resources/beta/messages/messages";
import { z } from "zod";
import { DEFAULT_MODEL, type Config } from "./config.ts";
import { keysOut } from "./deskkey.ts";
import { ANTHROPIC_API, ClientKeyError, ClientKeyWait, keyFailure, limitedOnClientKey } from "./modelkeys.ts";
import { plural } from "./plural.ts";
import type { FrozenRequest, RunState } from "./runs.ts";
import type { Note } from "./log.ts";
import { boundedUsageOf, contextOf, deliveryNanos, FRAMING, loopedPast, MIN_OUTPUT, nextInput, NOTES, Overrun, past, priceOf, promptBytes, requestBound, RESULTS_FLOOR, SEARCH_NANOS, STANDARD_REQUEST, textBytes, Unmetered, usageOf, workingNanos, worstUsage, type TurnUsage } from "./prices.ts";
import { gated, modelGate, NotSent, rateLimits, watched, type ModelGate } from "./model-gate.ts";
import { modelSettings } from "./model-settings.ts";
import { mcpRequest, type Connector } from "./skills/connectors.ts";
import type { ToolSpec } from "./tools.ts";
import type { Transcript } from "./transcript.ts";

/** The limits a run works under, times in unix seconds. */
export interface RunLimits {
  turns: number;
  inputTokens: number;
  outputTokens: number;
  startedAt: number;
  /** When the run is stopped, delivered or not. */
  cutoff: number;
  /** When the model is told to wrap up: 80% of the way from the start to the cutoff, earlier by any checks' reserve. */
  wrapUpAt: number;
  /** When the model is told to deliver now: two minutes before the cutoff, or earlier for a report its checks can send back. */
  finalAt?: number;
  deadline: number | null;
  /** Asked after every turn: a reason the run must deliver now, such as a seat's allowance used up, or null. */
  stop?: () => string | null;
  budget?: ModelBudget;
}

export interface ModelBudget {
  /** Nanodollars left after measured use and all outstanding requests. */
  remaining: () => number;
  /**
   * Holds one request before it starts; only a recorded response settles it. `release` frees the hold of a request the
   * service refused before it started, which it never charges.
   */
  reserve: (costNanos: number) => (((turn: number, used: TurnUsage) => void) & { release?: () => void }) | null;
  /**
   * The task's whole model budget in nanodollars. With it each request leaves room for the run's delivery, the run is
   * told to deliver while two requests of its next one's size still fit, and it is warned once four fifths of the room
   * above those two is used. Left out where the room is shared, as on a seat.
   */
  total?: number;
}

/** The longest wait between tries of a refused request, in seconds, and the longest `retry-after` the desk honours. */
const MAX_BACKOFF = 60;
/** The most one run waits in all for a client's key that Anthropic limits, in seconds. */
const CLIENT_WAIT = 1_800;
const MAX_RETRY_AFTER = 300;

/**
 * Seconds to wait before trying a request again that the service refused for load (429 or 529), or null for any other
 * failure. Those statuses come back before the request starts, so nothing was charged. A spent monthly limit is not
 * load: retrying cannot help until it resets.
 */
export function busyWait(error: unknown, tries: number, random = Math.random): number | null {
  if (!(error instanceof Anthropic.APIError) || (error.status !== 429 && error.status !== 529)) return null;
  const details = (error.error as { error?: { details?: { error_code?: string } } } | undefined)?.error?.details;
  if (details?.error_code === "enforced_spend_limit_reached") return null;
  const after = Number(error.headers?.get("retry-after"));
  if (Number.isFinite(after) && after > 0) return Math.min(after, MAX_RETRY_AFTER);
  const ceiling = Math.min(MAX_BACKOFF, 2 ** tries);
  return ceiling / 2 + random() * (ceiling / 2);
}

const pauseFor = (seconds: number, signal?: AbortSignal) => new Promise<void>((resolve) => {
  if (signal?.aborted) return resolve();
  const timer = setTimeout(done, seconds * 1000);
  signal?.addEventListener("abort", done, { once: true });
  function done() {
    clearTimeout(timer);
    signal?.removeEventListener("abort", done);
    resolve();
  }
});

export interface Checkpoint {
  load: () => RunState | null;
  save: (state: RunState) => void;
}

/** MCP servers the run's skills declare, and where their tokens come from. */
export interface McpSetup {
  connectors: readonly Connector[];
  /** A stored secret's value, for a server's authorization token. Read for every request, so a rotated token is used at once. */
  resolve: (skill: string, secret: string) => string | null;
}

export interface Run {
  system: string;
  prompt: string;
  tools: ToolSpec[];
  transcript: Transcript;
  /** Whether Anthropic's web search and fetch are available on this task. */
  research: boolean;
  mcp?: McpSetup;
  /**
   * Replaces stored secret values in everything the run keeps: tool results before the model reads them, named by the
   * tool that gave them, and the model's replies before they are checkpointed. The transcript is given its own.
   */
  redact?: (value: unknown, tool?: string) => unknown;
  /** Where the conversation is saved after every turn; a run with a saved state resumes from it. */
  checkpoint?: Checkpoint;
  limits?: RunLimits;
  /** Aborting stops the run at the next safe point: a model call is cut, a tool call is let finish. */
  signal?: AbortSignal;
  /** Called with every model response and what it is charged, for usage metering. */
  onTurn?: (turn: number, message: BetaMessage, used: TurnUsage) => void;
  /** The run's lines for the operator's log, such as a model the price table does not list. */
  log?: Note;
  /** Called after every checkpoint, so the tools' view of the budget stays current. */
  onState?: (state: RunState) => void;
  delivered?: () => boolean;
  now?: () => number;
  /** Keep provider queueing and retry delays out of a client's metered minutes. */
  pauseBilling?: <T>(work: () => Promise<T>) => Promise<T>;
  /** Waits between tries of a request the service refused for load. */
  wait?: (seconds: number, signal?: AbortSignal) => Promise<void>;
  /** What the runtime asks for when it asks the model to deliver, in the hire's own terms. */
  asks?: { nudge: string; final: string };
  /** The model this run asks and how much, in place of the desk's settings: a hire's part keeps what it was sized with. */
  model?: Pick<ModelSettings, "model" | "effort" | "maxTokens" | "compactAt">;
  /** Whose requests these are where the desk's runs wait for the model together: one hire's parts, or one seat's runs. */
  lane?: string;
  /** A part of a hire's, whose requests wait at the desk's gate however the desk is set now. */
  part?: boolean;
}

/**
 * How a run ended. `delivered`: the model called deliver. `end_turn`: it stopped without delivering. `budget`: it ran
 * out of turns or tokens and did not deliver when asked. `deadline`: the cutoff came first. `aborted`: the runtime is
 * shutting down; the run resumes from its checkpoint. `refusal`: the model declined. `unmetered`: a response's usage
 * could not be metered; its turn is charged a bound on what it could have used. `overrun`: a response's usage was
 * measured and went past what its request was held at, or past the steps the desk allows a request; its turn is
 * charged what it reports. Either turn is kept out of a seat's bill. `unreadable`: the run's own saved counts are not
 * whole numbers, so it stops before the model is asked again.
 */
export interface Outcome {
  text: string;
  stop: "delivered" | "end_turn" | "budget" | "allowance" | "deadline" | "aborted" | "refusal" | "unmetered" | "overrun" | "unreadable";
  refusal: string | null;
}

export interface Driver {
  run: (run: Run) => Promise<Outcome>;
  /** One short model call with no tools, for summaries the runtime keeps (a seat's memory). */
  summarize?: (instructions: string, text: string) => Promise<string>;
}

/** The part of the SDK the loop uses, so tests and the scripted driver can stand in for the API. */
export interface MessagesApi {
  /** `wait` says whose request it is and whether it delivers, for a desk whose runs wait for the model together. */
  stream: (params: MessageCreateParamsBase, options?: { signal?: AbortSignal; maxRetries?: number }, wait?: { lane?: string; delivers?: boolean; part?: boolean; pauseBilling?: Run["pauseBilling"] }) => { finalMessage: () => Promise<BetaMessage> };
  /** Why no request can go out now, such as a client's key that was removed. Asked before each turn is reserved or sent. */
  blocked?: () => Error | null;
}

export interface ModelSettings {
  model: string;
  effort: Config["model"]["effort"];
  maxTokens: number;
  /** Input tokens at which the API compacts the conversation server-side. */
  compactAt: number;
  /** Show the model its meter after each round of tool results. */
  meter?: boolean;
}

export { modelSettings };

const COMPACTION = `Summarise the work so far so it can continue without the earlier turns. Keep, exactly: the brief and the client's requirements; every payment made, its amount, payee, purpose and outcome (paid, failed or still open, with transaction hashes); every tool call whose outcome was unclear; every email sent, with its recipient and subject; the names of notes written; interim evidence posted; findings and results gathered so far, from web pages, MCP tools and mail, with their sources; what is left to do; and every place the work got stuck. Write the summary itself; do not call any tool.`;

/**
 * `thinking-binding-controls` lets the request say what happens to a thinking block whose conversation changed. The
 * loop only appends, so a change means one of its two deliberate edits (a dropped MCP server, a scrubbed secret):
 * those drop the affected blocks and go on rather than failing the run.
 */
export const BETAS = ["server-side-fallback-2026-07-01", "compact-2026-01-12", "thinking-binding-controls-2026-08-01"];
/** The betas of a request under a model allowance, which uses no server-side feature. */
const BOUNDED_BETAS = ["thinking-binding-controls-2026-08-01"];

/** Turns the model gets to deliver after it is told to. */
const FINAL_TURNS = 2;
/** Re-issues of a turn whose streamed tool input could not be parsed. */
const PARSE_RETRIES = 2;
/** An MCP result longer than this is kept in the transcript as its start and its hash. */
const MCP_KEPT = 16_000;
/** An MCP result longer than this costs every later turn, so the model is asked for narrower ones. */
const MCP_LARGE = 100_000;
/**
 * The most of one tool result the model reads, in characters as sent: http_request's 100,000-character body with room
 * for JSON escaping and the fields around it. Past this a result is cut in the middle, so its end (where a payment's
 * outcome is) stays.
 */
const RESULT_MAX = 120_000;
const RESULT_END = 2_000;
const ONLY_DELIVER = "This task is out of budget, so only deliver is accepted now. Call deliver with what you have.";

/** What the system prompt says of the meter, when a run shows it. */
export const METER_NOTE = "After each round of tool results the runtime appends one line starting [meter]: the desk's own count of this run's turns, context, tokens, cost and minutes, each against its limit where it has one, so you can budget the rest of the work.";

/** A final reply cut off at its output limit before it called deliver: what the model is told on its last turn. */
const CUT_FINAL = "Your reply reached its output limit before it called deliver. Call deliver now, short enough to fit.";

/** A tool result within `RESULT_MAX`, never split inside a character. */
function bounded(text: string): string {
  if (text.length <= RESULT_MAX) return text;
  const head = text.slice(0, RESULT_MAX - RESULT_END).replace(/[\ud800-\udbff]$/, "");
  const end = text.slice(-RESULT_END).replace(/^[\udc00-\udfff]/, "");
  return `${head}\n[The runtime cut ${(text.length - head.length - end.length).toLocaleString("en")} characters out of this result here: the model reads at most ${RESULT_MAX.toLocaleString("en")} characters of one result. Ask for less at a time, such as a page or fewer fields.]\n${end}`;
}

/**
 * A tool result cut in the middle to `room` prompt bytes, so the task's delivery keeps its room in the model budget, and
 * never split inside a character. One that fits nothing of its own is the note alone.
 */
function within(text: string, room: number): string {
  if (textBytes(text) <= room) return text;
  const made = (kept: number) => {
    const tail = Math.min(RESULT_END, Math.floor(kept / 10));
    const head = text.slice(0, kept - tail).replace(/[\ud800-\udbff]$/, "");
    const end = tail ? text.slice(-tail).replace(/^[\udc00-\udfff]/, "") : "";
    return `${head}\n[The runtime cut ${(text.length - head.length - end.length).toLocaleString("en")} characters out of this result here to keep the task within its model budget. Ask for less at a time, such as a page or fewer fields.]\n${end}`;
  };
  let [lo, hi] = [0, text.length];
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (textBytes(made(mid)) <= room) lo = mid;
    else hi = mid - 1;
  }
  return made(lo);
}

const ENDINGS: Record<Outcome["stop"], string> = {
  delivered: "The agent delivered the result.",
  end_turn: "The model stopped without delivering, after it was asked to deliver.",
  budget: "The task used its model budget, and the model did not deliver when asked.",
  allowance: "The next model request could not fit safely within the remaining allowance. Some allowance may remain; no further model request was made.",
  deadline: "The run reached its cutoff before a delivery.",
  aborted: "The runtime stopped. The run resumes from its checkpoint.",
  refusal: "The model declined to continue.",
  unmetered: "The run stopped because the model service reported usage the desk could not measure.",
  overrun: "The run stopped because a model request used more than the desk had allowed for it.",
  unreadable: "The run stopped because the desk could not read its own record of what the run had used.",
};

/** What the record says where the desk held a run, whatever it waited for: the reason is the operator's. */
const PAUSED = "The desk paused this run here.";

let calls = 0;

/**
 * Every tool call and result is written to the transcript before the model sees the result. A refused call comes back
 * as an error the model can read; the refusal itself is the policy working, so it is not retried. A call that needs one
 * of the desk's own model calls while no key can pay for it has no result yet: it goes up, and is made again, under the
 * same entry in the record, when the run goes on.
 */
export async function invoke(spec: ToolSpec, input: unknown, transcript: Transcript, id = `call-${++calls}`, deliveryReserve?: number): Promise<{ ok: boolean; output: unknown }> {
  const entry = transcript.lines().findLast((l) => (l.type === "tool_call" || l.type === "tool_result") && l.id === id);
  if (entry?.type !== "tool_call") transcript.add({ type: "tool_call", id, name: spec.name, input });
  const parsed = spec.input.safeParse(input);
  let result: { ok: boolean; output: unknown };
  if (!parsed.success) result = { ok: false, output: { error: "bad_input", detail: `${parsed.error.issues.map((i) => `${i.path.join(".") || "input"}: ${i.message}`).join("; ")}. Fix the input and call again.` } };
  else {
    try {
      result = { ok: true, output: await spec.run(parsed.data as never, { id, deliveryReserve }) };
    } catch (error) {
      if (keysOut(error)) throw error;
      const code = typeof (error as { code?: unknown }).code === "string" ? (error as { code: string }).code : "failed";
      const data = (error as { data?: unknown }).data;
      result = { ok: false, output: { error: code, detail: (error as Error).message.slice(0, 600), ...(data && typeof data === "object" ? data : {}) } };
    }
  }
  transcript.add({ type: "tool_result", id, name: spec.name, ok: result.ok, output: result.output });
  return spec.view ? { ok: result.ok, output: spec.view(result.output) } : result;
}

export const toolsFor = (specs: ToolSpec[], research: boolean): BetaToolUnion[] => [
  ...specs.map((spec) => ({ name: spec.name, description: spec.description, input_schema: z.toJSONSchema(spec.input, { io: "input" }) as { type: "object" }, eager_input_streaming: true })),
  ...(research
    ? [
        { type: "web_search_20260209" as const, name: "web_search" as const, max_uses: 20 },
        { type: "web_fetch_20260209" as const, name: "web_fetch" as const, max_uses: 20 },
      ]
    : []),
];

/**
 * The request a run keeps for its whole life. Only servers that can connect now are kept: one whose secret is not
 * stored stays out, as the skill's text tells the model, rather than joining halfway and changing the tool set.
 */
function freeze(run: Run, meter: boolean): FrozenRequest {
  const resolve = run.mcp?.resolve ?? (() => null);
  const bounded = run.limits?.budget !== undefined;
  const mcp = bounded ? [] : (run.mcp?.connectors ?? []).filter((c) => c.ready && (c.secret === null || resolve(c.skill, c.secret) !== null));
  const tools = toolsFor(run.tools, run.research && !bounded);
  const system = `${run.system}${bounded ? "\n\nThis task uses the desk's local tools only. Server web search, server fetch and remote MCP are unavailable under its allowance. Use only the tools listed here, within their stated scope. Report what you could not verify." : ""}`;
  return meter ? { system: `${system}\n\n${METER_NOTE}`, tools, mcp: mcp.map((c) => ({ ...c })), meter } : { system, tools, mcp: mcp.map((c) => ({ ...c })) };
}

/** The most output a run's next request asks for: the turn's limit, within what is left of the run's output tokens. */
const outputOf = (state: RunState, settings: ModelSettings, outputTokens?: number) => (outputTokens === undefined ? settings.maxTokens : Math.max(4_096, Math.min(settings.maxTokens, outputTokens - state.output)));

/** The request a run sends under a model budget: its frozen system prompt and tools, at the standard tier, no server work. */
function boundedRequest(frozen: FrozenRequest, messages: BetaMessageParam[], settings: ModelSettings, max_tokens: number): MessageCreateParamsBase {
  return {
    model: settings.model,
    max_tokens,
    system: [{ type: "text", text: frozen.system, cache_control: { type: "ephemeral" } }],
    messages,
    tools: [...frozen.tools],
    thinking: { type: "adaptive", block_binding: { prefix_mismatch_behavior: "drop_block" } },
    output_config: { effort: settings.effort },
    cache_control: { type: "ephemeral" },
    ...STANDARD_REQUEST,
    betas: BOUNDED_BETAS,
  };
}

const unthought = (messages: BetaMessageParam[]) => messages.map((m) => (Array.isArray(m.content) ? { ...m, content: m.content.filter((b) => b.type !== "thinking" && b.type !== "redacted_thinking") } : m));

/** What messages add to a request at a token a byte (`promptBytes`), with a tool result's text counted as it is read. */
function messageBytes(messages: BetaMessageParam[]): number {
  let n = 0;
  for (const m of messages) {
    if (!Array.isArray(m.content)) {
      n += promptBytes(m);
      continue;
    }
    n += promptBytes({ ...m, content: [] });
    for (const b of m.content) n += b.type === "tool_result" && typeof b.content === "string" ? promptBytes({ ...b, content: "" }) + textBytes(b.content) : promptBytes(b);
  }
  return n;
}

/**
 * An upper bound on the tokens a run's next request reads. After a metered reply: what that request read and the reply
 * wrote, as the service counted them, since a reply is read again in the tokens it was written in (one the scrubber
 * changed is counted again as it now reads), and everything added since at a token a byte (`messageBytes`). Before
 * one: the whole request at a token a byte, and every token the run has written, which bounds the thinking its signed
 * blocks carry. Either way with the API's framing on top.
 */
export function inputBound(state: RunState, params: MessageCreateParamsBase): number {
  const sized = state.sized;
  if (sized && Number.isSafeInteger(sized.tokens) && sized.tokens >= 0 && Number.isSafeInteger(sized.messages) && sized.messages >= 0 && sized.messages <= state.messages.length) {
    return sized.tokens + messageBytes(state.messages.slice(sized.messages)) + FRAMING;
  }
  return promptBytes(params) + state.output + FRAMING;
}

/** A saved run's next request under a model budget at its full output, and what it reads. */
function nextOf(state: RunState, settings: ModelSettings, outputTokens?: number) {
  const output = Math.min(128_000, outputOf(state, settings, outputTokens));
  const params = boundedRequest(state.request ?? { system: "", tools: [], mcp: [] }, state.messages, settings, output);
  return { params, output, input: inputBound(state, params) };
}

/**
 * The least room a saved run needs under a model budget to work one more request: that request at `MIN_OUTPUT`, and the
 * two of its delivery after it at full output. The run is told to deliver once less is left, and a revision starts
 * only with this much.
 */
export function workNanos(state: RunState, settings: ModelSettings, outputTokens?: number): number {
  const { params, output, input } = nextOf(state, settings, outputTokens);
  return workingNanos(settings.model, params, input, MIN_OUTPUT, output);
}

/** What a run's first request reads under a model budget, as `inputBound` bounds it: for the check before a task starts. */
export function startInput(run: Pick<Run, "system" | "prompt" | "tools" | "research" | "mcp" | "limits">, settings: ModelSettings): number {
  const state = fresh(run as Run, 0, settings.meter === true);
  return nextOf(state, settings).input;
}

/**
 * A turn that stopped its run unmetered or past its hold: charged `bound`, or what the response reports when its counts
 * can be read and come to more. Either way it is kept out of a seat's bill, and it counts toward every cap.
 */
function charged(bound: TurnUsage, message: BetaMessage, requested: string): TurnUsage {
  const { model, input, output, cacheRead, write5m, write1h, webSearches, webFetches, costNanos } = bound;
  const held: TurnUsage = { model, input, output, cacheRead, write5m, write1h, webSearches, webFetches, costNanos };
  let reported: TurnUsage;
  try {
    reported = usageOf(message, requested);
  } catch {
    return { ...held, estimated: true };
  }
  const consumed = (u: TurnUsage) => u.costNanos + u.webSearches * SEARCH_NANOS;
  return { ...(consumed(reported) > consumed(held) ? reported : held), estimated: true };
}

const fresh = (run: Run, now: number, meter: boolean): RunState => ({ version: 1, messages: [{ role: "user", content: run.prompt }], started: [], results: {}, turns: 0, input: 0, output: 0, notices: [], finalTurns: 0, startedAt: now, request: freeze(run, meter), dropped: [] });

const count = (n: number) => n.toLocaleString("en");

/** An assistant turn the server paused in the middle of its own tool use; sending it back resumes it. */
const pausedOn = (message: BetaMessageParam) => Array.isArray(message.content) && ["server_tool_use", "mcp_tool_use"].includes((message.content.at(-1) as { type?: string } | undefined)?.type ?? "");

const toolUses = (content: unknown) => (Array.isArray(content) ? (content as BetaContentBlock[]).filter((b): b is Extract<BetaContentBlock, { type: "tool_use" }> => b.type === "tool_use") : []);

const textOf = (content: string | readonly { text: string }[]) => (typeof content === "string" ? content : content.map((b) => b.text).join("\n"));

/**
 * The agent loop. Written by hand rather than with the SDK's tool runner because a run has to survive a restart at
 * any point: the conversation is checkpointed after the model's reply and again after each tool's result, so a call
 * that started and never finished can be told apart from one that never started, and is reported, never repeated.
 * The runtime's own notices (time, budget) go in as mid-conversation system messages, and the cutoff can stop a model
 * call between tools; the runner exposes neither point.
 *
 * The request is frozen at the first turn and replayed from the checkpoint, so nothing outside the conversation can
 * change it mid-run. MCP servers are the exception: one that fails or loses its token is dropped, once, and the model
 * is told.
 */
export function loopDriver(api: MessagesApi, settings: ModelSettings): Driver {
  return {
    async run(run) {
      if (run.model) return loopDriver(api, { ...settings, ...run.model }).run({ ...run, model: undefined });
      try {
        const outcome = await loop(run);
        run.transcript.add({ type: "end", stop: outcome.stop, detail: outcome.refusal ? `${ENDINGS.refusal} Category: ${outcome.refusal}.` : ENDINGS[outcome.stop] });
        return outcome;
      } catch (error) {
        // The record is the client's and can be public, so a wait for the desk's own model key is said as a pause, once.
        if (keysOut(error) || error instanceof ClientKeyWait) {
          const last = run.transcript.lines().at(-1);
          if (last?.type !== "end" || last.stop !== "paused") run.transcript.add({ type: "end", stop: "paused", detail: PAUSED });
          throw error;
        }
        run.transcript.add({ type: "end", stop: "error", detail: `The run stopped on an error: ${(error as Error).message.slice(0, 300)}` });
        throw error;
      }
    },

    async summarize(instructions, text) {
      const ask = async (tries = 0): Promise<BetaMessage> => {
        try {
          return await api
            .stream({
              model: settings.model,
              max_tokens: 8_000,
              system: instructions,
              messages: [{ role: "user", content: text }],
              thinking: { type: "adaptive" },
              output_config: { effort: "low" },
              betas: ["server-side-fallback-2026-07-01"],
              fallbacks: "default",
            })
            .finalMessage();
        } catch (error) {
          // A seat's notes are folded as its run ends, so a busy key gets one short wait, never a worker's time.
          const wait = limitedOnClientKey(error) && tries === 0 ? busyWait(error, tries) : null;
          if (wait === null || wait > 10) throw error;
          await pauseFor(wait);
          return ask(tries + 1);
        }
      };
      const message = await ask();
      if (message.stop_reason === "refusal") throw new Error("The model declined to summarise.");
      return message.content.flatMap((b) => (b.type === "text" ? [b.text] : [])).join("\n").trim();
    },
  };

  async function loop(run: Run): Promise<Outcome> {
    const now = run.now ?? (() => Math.floor(Date.now() / 1000));
    const scrub = run.redact ?? ((value: unknown) => value);
    // Cut after scrubbing, so a secret is never split where the scrubber cannot recognise it.
    const reply = (output: unknown, isError: boolean, tool: string, room = Infinity) => ({ content: within(bounded(scrub(JSON.stringify(output), tool) as string), room), isError });
    const specs = new Map(run.tools.map((spec) => [spec.name, spec]));
    const limits = run.limits;
    const budget = limits?.budget;
    const state = run.checkpoint?.load() ?? fresh(run, now(), settings.meter === true);
    // A saved count that is not a whole number, such as the null JSON keeps for a NaN, stops the run before the model is
    // asked again: counting on from 0 would let it run past its limits. Counts an older checkpoint lacks start at 0.
    for (const key of ["input", "output", "cacheRead", "costNanos"] as const) {
      const n = state[key];
      if ((n === undefined && (key === "cacheRead" || key === "costNanos")) || (Number.isSafeInteger(n) && n! >= 0)) continue;
      run.log?.(`the run's saved ${key} is ${JSON.stringify(n)}, not a count, so the run stopped`, "error");
      return { text: "", stop: "unreadable", refusal: null };
    }
    // A checkpoint written before requests were frozen: freeze what this process would send.
    state.request ??= freeze(run, settings.meter === true);
    state.dropped ??= [];
    const frozen = state.request;
    if (budget && (frozen.mcp.length > 0 || frozen.tools.some((tool) => "type" in tool && tool.type !== "custom"))) {
      run.log?.("the saved request uses server tools and cannot resume under a bounded model allowance", "error");
      return { text: "", stop: "allowance", refusal: null };
    }
    const save = () => {
      run.checkpoint?.save(state);
      run.onState?.(state);
    };
    const delivered = () => run.delivered?.() ?? false;
    const waiting: { key: string; text: string }[] = [];
    const notify = (key: string, text: string) => {
      if (state.notices.includes(key)) return;
      state.notices.push(key);
      // Two system messages in a row are not allowed; one that has not been answered yet is extended instead.
      const last = state.messages.at(-1);
      if (last?.role === "system" && typeof last.content === "string") last.content = `${last.content}\n\n${text}`;
      else state.messages.push({ role: "system", content: text });
    };
    // A notice found while reading a reply waits until the conversation is at a point a system message may follow.
    const later = (key: string, text: string) => {
      if (!state.notices.includes(key) && !waiting.some((w) => w.key === key)) waiting.push({ key, text });
    };
    const flush = () => {
      const last = state.messages.at(-1);
      if (!last || last.role === "assistant") return;
      for (const { key, text } of waiting.splice(0)) notify(key, text);
    };
    const final = () => state.notices.includes("final");
    const isDropped = (server: string) => state.dropped!.some((d) => d.server === server);
    const live = () => frozen.mcp.filter((c) => !isDropped(c.server));
    let parseFailures = 0;

    save();
    if (await finishRound()) return { text: "", stop: "delivered", refusal: null };
    const tail = state.messages.at(-1);
    // A restart right after a reply with no tool calls: the API takes no assistant turn last, so it is answered first.
    if (tail?.role === "assistant" && !pausedOn(tail)) {
      const ended = idle("", state.truncated ? "max_tokens" : null);
      if (ended) return ended;
    }

    for (;;) {
      if (delivered()) return { text: "", stop: "delivered", refusal: null };
      if (run.signal?.aborted) return { text: "", stop: "aborted", refusal: null };
      const at = now();
      if (limits && at >= limits.cutoff) return { text: "", stop: "deadline", refusal: null };
      flush();
      if (limits) budgetNotices(at);
      if (final() && state.finalTurns >= FINAL_TURNS) return { text: "", stop: "budget", refusal: null };
      if (final()) state.finalTurns++;

      const blocked = api.blocked?.();
      if (blocked) throw blocked;
      const params = request();
      let settle: ReturnType<ModelBudget["reserve"]> = null;
      let bound: (TurnUsage & { holdNanos: number }) | null = null;
      if (budget) {
        const room = budget.remaining();
        if (!priceOf(settings.model) || !Number.isSafeInteger(room)) return { text: "", stop: "allowance", refusal: null };
        // Held at its real size: what it reads, bounded before it is sent, and its output at most.
        params.max_tokens = Math.min(params.max_tokens, 128_000);
        const full = params.max_tokens;
        const input = inputBound(state, params);
        const at = (reads: number, output: number) => requestBound(settings.model, { ...params, max_tokens: output }, reads).holdNanos;
        // The most output, from MIN_OUTPUT to the full output, at which what the request needs still fits; null if none.
        const most = (needs: (output: number) => number) => {
          let [lo, hi] = [Math.min(MIN_OUTPUT, full), full];
          if (needs(lo) > room) return null;
          while (lo < hi) {
            const mid = Math.ceil((lo + hi) / 2);
            if (needs(mid) <= room) lo = mid;
            else hi = mid - 1;
          }
          return lo;
        };
        let output: number | null;
        if (budget.total === undefined) output = most((o) => at(input, o));
        else if (!final()) {
          // A working request leaves its delivery the room it needs after it: two requests at full output, reading
          // what this one may add. One that cannot work at the least output beside them is not sent: the run delivers.
          output = most((o) => workingNanos(settings.model, params, input, o, full));
          if (output === null) {
            goFinal("This task has almost used its model budget.");
            save();
            continue;
          }
        } else {
          // The first final request leaves the last one its room; one that cannot is the last itself.
          output = state.finalTurns < FINAL_TURNS ? most((o) => at(input, o) + at(nextInput(input, o), full)) : null;
          if (output === null) {
            state.finalTurns = FINAL_TURNS;
            output = most((o) => at(input, o));
          }
        }
        if (output === null) return { text: "", stop: "allowance", refusal: null };
        params.max_tokens = output;
        bound = requestBound(settings.model, params, input);
        settle = budget.reserve(bound.holdNanos);
        if (!settle) return { text: "", stop: "allowance", refusal: null };
      }
      const signals = [run.signal, limits ? AbortSignal.timeout(Math.max(1, limits.cutoff - at) * 1000) : undefined].filter((s): s is AbortSignal => s !== undefined);
      const signal = signals.length ? AbortSignal.any(signals) : undefined;
      // Under an allowance the SDK does not retry, so every try is held and metered here: a request the service refused
      // for load is released, waited out and held again, until the run's cutoff. One on a client's key is waited out off
      // the worker (`waitOnKey`), so a client's limits never keep the desk's other work from starting.
      const queue = { lane: run.lane, delivers: final(), part: run.part, ...(run.pauseBilling ? { pauseBilling: run.pauseBilling } : {}) };
      const send = async (): Promise<BetaMessage | "allowance"> => {
        for (let tries = 0; ; tries++) {
          try {
            return await api.stream(params, { signal, ...(budget || run.pauseBilling ? { maxRetries: 0 } : {}) }, queue).finalMessage();
          } catch (error) {
            const retryable = budget ? settle?.release : run.pauseBilling;
            const wait = retryable && !limitedOnClientKey(error) ? busyWait(error, tries) : null;
            if (wait === null || run.signal?.aborted || (limits && now() + wait >= limits.cutoff)) throw error;
            settle?.release?.();
            settle = null;
            run.log?.(`The model service is busy (${(error as InstanceType<typeof Anthropic.APIError>).status}). Trying again in ${Math.ceil(wait)} s.`, "warn");
            const delay = () => (run.wait ?? pauseFor)(wait, signal);
            await (run.pauseBilling ? run.pauseBilling(delay) : delay());
            if (signal?.aborted) throw error;
            if (!budget) continue;
            settle = budget.reserve(bound!.holdNanos);
            if (!settle) return "allowance";
          }
        }
      };
      let message: BetaMessage;
      try {
        const sent = await send();
        if (sent === "allowance") return { text: "", stop: "allowance", refusal: null };
        message = sent;
        parseFailures = 0;
        if (state.limited) state.limited.tries = 0;
      } catch (error) {
        // A request that stopped waiting its turn at the gate was never sent, so nothing is held for it.
        if (error instanceof NotSent) settle?.release?.();
        heldForKeys(error, settle);
        if (run.signal?.aborted) return { text: "", stop: "aborted", refusal: null };
        if (limitedOnClientKey(error)) {
          settle?.release?.();
          throw waitOnKey(error);
        }
        if (limits && now() >= limits.cutoff) return { text: "", stop: "deadline", refusal: null };
        // The client's key is gone or refused: the request was never answered, and trying again on it cannot help.
        if (error instanceof ClientKeyError) {
          settle?.release?.();
          throw error;
        }
        if ((budget ? settle?.release : run.pauseBilling) && busyWait(error, 0) !== null) {
          // Refused for load until too little time was left for another try: the request never started.
          settle?.release?.();
          return { text: "", stop: "deadline", refusal: null };
        }
        if (budget) {
          run.log?.("The model request ended without a usable response. Its allowance remains reserved.", "error");
          return { text: "", stop: "unmetered", refusal: null };
        }
        const server = failedServer(error);
        if (server) {
          drop(server, "the connection to it failed");
          continue;
        }
        // A tool input streamed eagerly that the SDK could not parse: re-issue the turn. API errors go up.
        if (error instanceof Anthropic.APIError || error instanceof Anthropic.APIUserAbortError || ++parseFailures > PARSE_RETRIES) throw error;
        continue;
      }

      state.turns++;
      let used: TurnUsage;
      let unmetered: Unmetered | null = null;
      try {
        used = bound ? boundedUsageOf(message, settings.model, params.max_tokens, run.log, bound) : usageOf(message, settings.model, run.log);
        if (!bound && loopedPast(message, params)) throw new Overrun("The model service took more steps in one request than the desk allows.");
        state.context = contextOf(message);
      } catch (error) {
        if (!(error instanceof Unmetered)) throw error;
        // Charged a bound on what the request could use before the run stops, so every total that reads it stays one; a
        // response that reports more is charged what it reports. Neither is billed to a seat.
        unmetered = error;
        used = charged(bound ?? worstUsage(message, settings.model, params, settings.compactAt), message, settings.model);
      }
      state.input += used.input + used.cacheRead + used.write5m + used.write1h;
      state.output += used.output;
      state.cacheRead = (state.cacheRead ?? 0) + used.cacheRead;
      state.costNanos = (state.costNanos ?? 0) + used.costNanos;
      // Thinking blocks are signed and go back byte for byte; everything else loses any secret value it carries.
      const content = message.content.map((b) => (b.type === "thinking" || b.type === "redacted_thinking" ? b : (scrub(b) as BetaContentBlock)));
      // A resumed run executes pending tools from the checkpoint. An unmetered response must never queue one.
      if (!unmetered) state.messages.push({ role: "assistant", content: content as BetaMessageParam["content"] } as BetaMessageParam);
      // What the next request reads is sized from this one's counts: the reply is read again in the tokens it was
      // written in, and one the scrubber changed is counted again as it now reads.
      if (!unmetered && bound) {
        const changed = JSON.stringify(content) !== JSON.stringify(message.content);
        state.sized = { tokens: state.context! + used.output + (changed ? promptBytes(unthought([state.messages.at(-1)!])) : 0), messages: state.messages.length };
      }
      state.truncated = message.stop_reason === "max_tokens";
      save();
      settle?.(state.turns, used);
      run.onTurn?.(state.turns, message, used);
      logBlocks(message, content);
      if (unmetered) {
        run.log?.(unmetered.message, "error");
        return { text: "", stop: unmetered instanceof Overrun ? "overrun" : "unmetered", refusal: null };
      }

      const text = content.flatMap((b) => (b.type === "text" ? [b.text] : [])).join("\n").trim();
      if (message.stop_reason === "refusal") return { text, stop: "refusal", refusal: message.stop_details?.category ?? "unspecified" };
      if (message.stop_reason === "pause_turn") continue;

      if (toolUses(content).length === 0) {
        const ended = idle(text, message.stop_reason);
        if (ended) return ended;
        continue;
      }
      if (await finishRound()) return { text, stop: "delivered", refusal: null };
    }

    /**
     * A reply with no tool calls: the model is asked once to deliver, and the run ends if it still does not. A final
     * reply cut off at its output limit is given the last final turn, if it has not had it.
     */
    function idle(text: string, stop: string | null): Outcome | null {
      const overflow = stop === "model_context_window_exceeded";
      const cut = final() && stop === "max_tokens" && state.finalTurns < FINAL_TURNS;
      if (!overflow && !cut && (final() || state.notices.includes("nudge"))) return { text, stop: "end_turn", refusal: null };
      state.messages.push({ role: "user", content: cut ? CUT_FINAL : "Continue the task." });
      if (overflow) goFinal("The conversation has reached the model's context limit.");
      else if (!cut) notify("nudge", `Your turn ended without a delivery, and the task stays open until deliver is called. ${run.asks?.nudge ?? "If the work is done, call deliver with the full result. If you are blocked, call deliver with what you have and list in stuck what is missing."}`);
      save();
      return null;
    }

    function budgetNotices(at: number) {
      const l = limits!;
      if (final()) return;
      const stop = l.stop?.();
      if (stop) return goFinal(stop);
      const money = l.budget ? moneyLeft(l.budget) : null;
      if (past(state.turns, l.turns, true) || past(state.input, l.inputTokens, true) || past(state.output, l.outputTokens, true)) {
        const which = past(state.turns, l.turns, true) ? `its ${plural(l.turns, "model turn")}` : past(state.input, l.inputTokens, true) ? `its ${l.inputTokens.toLocaleString("en")} input tokens` : `its ${l.outputTokens.toLocaleString("en")} output tokens`;
        goFinal(`This task has used ${which}.`);
      } else if (money === "final") {
        goFinal("This task has almost used its model budget.");
      } else if (at >= (l.finalAt ?? l.cutoff - 120)) {
        goFinal("This task is about to reach its cutoff.");
      } else if (at >= l.wrapUpAt) {
        const minutes = Math.max(1, Math.round((l.cutoff - at) / 60));
        notify("wrap_up", `Most of the time for this task is gone: about ${minutes} minutes are left before the run is cut off at ${new Date(l.cutoff * 1000).toISOString()}${l.deadline ? ` (the client's deadline is ${new Date(l.deadline * 1000).toISOString()})` : ""}. Wrap up: finish the step you are on, then call deliver. Whatever is not delivered by the cutoff is lost.`);
      } else if (money === "low" || past(state.input, l.inputTokens * 0.8, true) || past(state.output, l.outputTokens * 0.8, true) || past(state.turns, l.turns * 0.8, true)) {
        notify("budget_80", "Four fifths of this task's model budget is used. Plan to deliver within the next few turns; time_left shows what remains.");
      }
    }

    /** The meter's line, from the desk's own counts of this run. */
    function meter(): string {
      const of = (limit: number | undefined) => (limit === undefined ? "" : ` of ${count(limit)}`);
      const minutes = limits ? `; ${Math.floor((now() - limits.startedAt) / 60)} of ${Math.round((limits.cutoff - limits.startedAt) / 60)} minutes` : "";
      return `[meter] turn ${state.turns}${of(limits?.turns)}; context ${count(state.context ?? 0)} tokens; input ${count(state.input)}${of(limits?.inputTokens)} tokens, ${count(state.cacheRead ?? 0)} of them read from cache; output ${count(state.output)}${of(limits?.outputTokens)} tokens; cost $${((state.costNanos ?? 0) / 1e9).toFixed(2)} at the desk's prices${minutes}`;
    }

    /**
     * Where a model budget stands. The run goes final once the room no longer holds one more request of work with its
     * delivery after it (`workNanos`), and is warned once four fifths of the room above that is used.
     */
    function moneyLeft(budget: ModelBudget): "final" | "low" | null {
      if (budget.total === undefined || !priceOf(settings.model)) return null;
      const need = workNanos(state, settings, limits?.outputTokens);
      const room = budget.remaining();
      if (!Number.isSafeInteger(room) || room < need) return "final";
      if (budget.total > need && room <= need + (budget.total - need) / 5) return "low";
      return null;
    }

    /**
     * The prompt bytes a round's tool results may take, under a model budget with a total: as much as keeps the rest of
     * the delivery its room after them, the next two requests at full output while the run works and the last one on
     * its first final turn. No limit without a total, on the last final turn, or once delivered: no request follows
     * that needs the room.
     */
    function resultsRoom(uses: { id: string; name: string }[]) {
      const unlimited = { bytes: Infinity, deliveryReserve: 0 };
      if (!budget || budget.total === undefined || delivered() || (final() && state.finalTurns >= FINAL_TURNS)) return unlimited;
      const room = budget.remaining();
      if (!priceOf(settings.model) || !Number.isSafeInteger(room)) return unlimited;
      const { params, output, input } = nextOf(state, settings, limits?.outputTokens);
      const blocks = messageBytes([{ role: "user", content: uses.map((use) => ({ type: "tool_result", tool_use_id: use.id, content: "", is_error: false })) }]);
      const cost = (bytes: number) => {
        const reads = input + blocks + NOTES + bytes;
        return final() ? requestBound(settings.model, params, reads).holdNanos : deliveryNanos(settings.model, params, reads, output);
      };
      if (cost(0) > room) return { bytes: 0, deliveryReserve: room };
      // Size this round before lending any allowance. The specialist can use only what remains
      // after the full round of results and the lead's final requests have been priced.
      const hiring = uses.some((use) => use.name === "hire_agent");
      let [lo, hi] = [0, hiring ? RESULTS_FLOOR : 4_000_000];
      while (lo < hi) {
        const mid = Math.ceil((lo + hi) / 2);
        if (cost(mid) <= room) lo = mid;
        else hi = mid - 1;
      }
      return { bytes: lo, deliveryReserve: hiring ? cost(lo) : 0 };
    }

    function goFinal(why: string) {
      notify("final", `${why} ${run.asks?.final ?? "Call deliver now with what you have: the full result so far in body and, in stuck, everything that is unfinished."} Only deliver is accepted from here on; other calls are refused.`);
    }

    /**
     * Takes an MCP server out of the request for the rest of the run. The tool set changes, so thinking blocks before
     * this point are dropped by the API (the binding setting); the alternative is a run that cannot go on.
     */
    function drop(server: Connector, reason: string) {
      state.dropped!.push({ server: server.server, reason });
      run.transcript.add({ type: "server_tool", name: "mcp_unavailable", input: { server: server.server, url: server.url }, output: { reason } });
      later(`mcp_down:${server.server}`, `The ${server.name} connector of the ${server.skill} skill is not available any more: ${reason}. Its tools are gone for the rest of this task. Do the work another way, or list it under stuck.`);
      flush();
      save();
    }

    /** The live MCP server a 400 names: the API answers that way when it cannot reach a server or list its tools. */
    function failedServer(error: unknown): Connector | null {
      if (!(error instanceof Anthropic.BadRequestError) || !/mcp/i.test(error.message)) return null;
      return live().find((c) => error.message.includes(c.server)) ?? null;
    }

    function request(): MessageCreateParamsBase {
      let mcp = mcpRequest(live(), run.mcp?.resolve ?? (() => null));
      for (const skipped of mcp.skipped) {
        const server = live().find((c) => c.server === skipped.server);
        if (server) drop(server, `its secret is no longer stored (${skipped.reason})`);
      }
      if (mcp.skipped.length > 0) mcp = mcpRequest(live(), run.mcp?.resolve ?? (() => null));
      const room = outputOf(state, settings, limits?.outputTokens);
      if (budget) return boundedRequest(frozen, state.messages, settings, room);
      return {
        model: settings.model,
        max_tokens: room,
        system: [{ type: "text", text: frozen.system, cache_control: { type: "ephemeral" } }],
        messages: state.messages,
        tools: [...frozen.tools, ...mcp.tools],
        ...(mcp.mcp_servers.length > 0 ? { mcp_servers: mcp.mcp_servers } : {}),
        thinking: { type: "adaptive", block_binding: { prefix_mismatch_behavior: "drop_block" } },
        output_config: { effort: settings.effort },
        cache_control: { type: "ephemeral" },
        context_management: { edits: [{ type: "compact_20260112" as const, trigger: { type: "input_tokens" as const, value: settings.compactAt }, instructions: COMPACTION }] },
        betas: [...BETAS, ...mcp.betas],
        fallbacks: "default" as const,
      };
    }

    /**
     * Runs, or after a restart finishes, the tool calls of the last assistant turn, then appends their results.
     * True when the task was delivered in this round.
     */
    /**
     * A refusal for load on the client's key: how long the run waits for it, off its worker, kept on the last checkpoint
     * so the turn starts again as it was. Once the waits come to CLIENT_WAIT in all, or would pass the cutoff, it stops.
     */
    function waitOnKey(error: unknown): ClientKeyWait | ClientKeyError {
      const { tries, waited } = state.limited ?? { tries: 0, waited: 0 };
      const wait = busyWait(error, tries);
      if (wait === null || waited + wait > CLIENT_WAIT || (limits && now() + wait >= limits.cutoff)) return new ClientKeyError("limited");
      const saved = run.checkpoint?.load();
      if (saved) run.checkpoint!.save({ ...saved, limited: { tries: tries + 1, waited: waited + wait } });
      run.log?.(`Anthropic is limiting the client's model key (${(error as InstanceType<typeof Anthropic.APIError>).status}). Trying again in ${Math.ceil(wait)} s.`, "warn");
      return new ClientKeyWait(wait);
    }

    async function finishRound(): Promise<boolean> {
      const last = state.messages.at(-1);
      if (!last || last.role !== "assistant") return false;
      const uses = toolUses(last.content);
      if (uses.length === 0) return false;
      // Under a model budget the round's results share the room its delivery leaves: each call gets an even part of what
      // is left when it returns, and is cut to it.
      const { bytes, deliveryReserve } = resultsRoom(uses);
      let left = bytes;
      for (const [n, use] of uses.entries()) {
        const room = left / (uses.length - n);
        if (!state.results[use.id] && state.started.includes(use.id)) {
          state.results[use.id] = await recovered(use, room);
          save();
        } else if (!state.results[use.id]) {
          state.started.push(use.id);
          save();
          try {
            state.results[use.id] = await execute(use, room, deliveryReserve);
          } catch (error) {
            // Held for a desk key: not done and not lost, so the run starts with this call when it goes on.
            if (keysOut(error)) {
              state.started = state.started.filter((id) => id !== use.id);
              save();
            }
            throw error;
          }
          save();
        }
        left -= textBytes(state.results[use.id]!.content);
      }
      const content: BetaToolResultBlockParam[] = uses.map((use) => ({ type: "tool_result", tool_use_id: use.id, content: state.results[use.id]!.content, is_error: state.results[use.id]!.isError }));
      // The meter goes on the round's last result, so the history is only appended to and the cache holds. A delivered
      // run is not asked again, so its last round has none: the record shows only lines the model read.
      if (frozen.meter && !delivered()) {
        const line = meter();
        content.at(-1)!.content = `${content.at(-1)!.content as string}\n\n${line}`;
        run.transcript.add({ type: "meter", text: line });
      }
      state.messages.push({ role: "user", content });
      state.started = [];
      state.results = {};
      save();
      return delivered();
    }

    async function execute(use: { id: string; name: string; input: unknown }, room: number, deliveryReserve: number) {
      const spec = specs.get(use.name);
      const refuse = (error: string, detail: string) => {
        run.transcript.add({ type: "tool_result", id: use.id, name: use.name, ok: false, output: { error, detail } });
        return reply({ error, detail }, true, use.name, room);
      };
      if (state.truncated) return refuse("cut_off", "Your reply hit the output limit, so this call's input was cut off and it was not run. Make the call smaller (split long bodies across notes, for example) and call again.");
      if (!spec) return refuse("unknown_tool", `There is no tool called ${use.name} in this task. Use one of the tools you were given.`);
      if (delivered() && use.name !== "deliver") return refuse("delivered", "This task is delivered. Stop now.");
      if (final() && use.name !== "deliver") return refuse("budget_exhausted", ONLY_DELIVER);
      const { ok, output } = await invoke(spec, use.input, run.transcript, use.id, deliveryReserve);
      return reply(output, !ok, use.name, room);
    }

    /** A call the last process started and never saw finish: what the transcript or the tool can tell, never a rerun. */
    async function recovered(use: { id: string; name: string; input: unknown }, room: number) {
      const logged = run.transcript.lines().findLast((l) => l.type === "tool_result" && l.id === use.id);
      const spec = specs.get(use.name);
      if (logged && logged.type === "tool_result") return reply(spec?.view ? spec.view(logged.output) : logged.output, !logged.ok, use.name, room);
      const parsed = spec?.input.safeParse(use.input);
      let output: unknown = { interrupted: true, note: "This call was cut off by a restart and was not repeated. It may or may not have taken effect: check before doing it again." };
      if (spec?.recover && parsed?.success) {
        try {
          output = await spec.recover(parsed.data as never, { id: use.id });
        } catch (error) {
          output = { interrupted: true, note: `This call was cut off by a restart and was not repeated. Its outcome could not be checked (${(error as Error).message.slice(0, 160)}): check before doing it again.` };
        }
      }
      run.transcript.add({ type: "tool_result", id: use.id, name: use.name, ok: true, output });
      return reply(output, false, use.name, room);
    }

    /** Which server an MCP result came from: its call is in the same reply, or in a paused one before it. */
    function serverOf(id: string, content: readonly BetaContentBlock[]): string {
      const here = content.find((b) => b.type === "mcp_tool_use" && b.id === id);
      if (here?.type === "mcp_tool_use") return here.server_name;
      for (const m of [...state.messages].reverse()) {
        if (!Array.isArray(m.content)) continue;
        const use = (m.content as { type: string; id?: string; server_name?: string }[]).find((b) => b.type === "mcp_tool_use" && b.id === id);
        if (use?.server_name) return use.server_name;
      }
      return "unknown";
    }

    function logBlocks(message: BetaMessage, content: readonly BetaContentBlock[]) {
      for (const block of content) {
        if (block.type === "text" && block.text.trim()) {
          const cited = citationsOf(block.citations);
          run.transcript.add({ type: "model", text: block.text, stop: message.stop_reason ?? "", ...(cited.length ? { citations: cited } : {}) });
        }
        if (block.type === "server_tool_use") run.transcript.add({ type: "server_tool", name: block.name, input: block.input, output: null });
        if (READ_RESULTS.has(block.type)) run.transcript.add({ type: "server_tool", name: block.type, input: null, output: serverRead(block as ServerResult) });
        if (block.type === "compaction") run.transcript.add({ type: "server_tool", name: "compaction", input: null, output: { summarized: block.content !== null } });
        if (block.type === "fallback") run.transcript.add({ type: "server_tool", name: "fallback", input: null, output: { from: block.from, to: block.to } });
        if (block.type === "mcp_tool_listing") run.transcript.add({ type: "server_tool", name: "mcp_tool_listing", input: { server: block.mcp_server_name }, output: { tools: block.tools.map((t) => t.name) } });
        if (block.type === "mcp_tool_use") run.transcript.add({ type: "mcp_call", id: block.id, server: block.server_name, name: block.name, input: block.input });
        if (block.type === "mcp_tool_result") {
          const server = serverOf(block.tool_use_id, content);
          const text = textOf(block.content);
          const output = text.length <= MCP_KEPT ? { text } : { text: text.slice(0, MCP_KEPT), truncated: true, chars: text.length, sha256: createHash("sha256").update(text).digest("hex") };
          run.transcript.add({ type: "mcp_result", id: block.tool_use_id, server, ok: !block.is_error, output });
          if (text.length > MCP_LARGE) later(`mcp_large:${server}`, `A result from the ${server} MCP server was about ${Math.round(text.length / 1000)} KB, and every later turn reads it again. Ask its tools for narrower results: a filter, a page or fewer fields.`);
        }
      }
      const dropped = (message.input_transformations ?? []).filter((t) => t.type === "thinking_dropped");
      if (dropped.length > 0) run.transcript.add({ type: "server_tool", name: "thinking_dropped", input: null, output: dropped.map((t) => ({ path: t.path, reason: t.reason })) });
    }
  }
}

/**
 * The gate the desk's requests to the model wait at, one for the desk, whichever of its keys a request goes out on:
 * every request on a desk that works a hire's parts at once, and elsewhere only those of a part, of a hire quoted before
 * the desk stopped working them so. Any other request goes straight to the model.
 */
const gates = new WeakMap<Config, ModelGate>();
export function gateOf(config: Config): ModelGate {
  const gate = gates.get(config) ?? modelGate(rateLimits(config.env));
  gates.set(config, gate);
  return gate;
}

/**
 * The desk's model keys are out of credit (src/deskkey.ts): the request was never answered or charged, so its hold is
 * freed and the run stops here, to wait for a key rather than end as failed.
 */
function heldForKeys(error: unknown, settle: ReturnType<ModelBudget["reserve"]>) {
  if (!keysOut(error)) return;
  settle?.release?.();
  throw error;
}

/** The desk's Messages API behind its gate. A client made elsewhere, such as one on the desk's keys, sends through `watched`. */
function messagesOf(config: Config, maxRetries: number, given?: Anthropic): MessagesApi {
  const gate = gateOf(config);
  const client = given ?? new Anthropic({ apiKey: config.model.apiKey ?? undefined, maxRetries, fetch: watched(gate) });
  return gated(client.beta.messages as unknown as MessagesApi, gate, { all: Boolean(config.hire?.subagents) });
}

/** The desk's own Messages API, for a call that is not a run's turn: the reading of a report. */
export const claudeMessages = (config: Config, client?: Anthropic) => messagesOf(config, 2, client);

export function claudeDriver(config: Config, client?: Anthropic): Driver {
  const { maxTokens, compactAt, meter } = modelSettings(config.env);
  return loopDriver(messagesOf(config, 4, client), { model: config.model.name, effort: config.model.effort, maxTokens, compactAt, ...(meter ? { meter } : {}) });
}

/**
 * Anthropic's API on a client's key. The SDK tries a dropped connection or a server error again by itself, and leaves a
 * refusal for load (429 or 529) to the caller, which waits it out once for each answer: retried in both places, one busy
 * answer would become five requests on the client's key.
 */
export const clientKeyApi = (apiKey: string, fetch?: typeof globalThis.fetch): MessagesApi =>
  new Anthropic({ apiKey, baseURL: ANTHROPIC_API, maxRetries: 4, middleware: [loadOnce], ...(fetch ? { fetch } : {}) }).beta.messages as unknown as MessagesApi;

/** Marks a refusal for load as one the SDK must not try again, whatever Anthropic's own `x-should-retry` says. */
const loadOnce: Middleware = async (request, next) => {
  const response = await next(request);
  if (response.status !== 429 && response.status !== 529) return response;
  const headers = new Headers(response.headers);
  headers.set("x-should-retry", "false");
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
};

/**
 * The Messages API on a client's own key. The key is read for every request, so a key the client replaces is used from
 * the next request and a key it removes stops the run before it. Each key gets an SDK client made as the desk's own
 * is, pinned to Anthropic's API: requests go out with the SDK's own user agent and headers, naming no other client.
 * An error that comes back holds no form of the key, and one the key's organization caused is a ClientKeyError.
 */
export function keyedMessages(key: () => string | null, make: (apiKey: string) => MessagesApi = (apiKey) => clientKeyApi(apiKey)): MessagesApi {
  let current: { key: string; api: MessagesApi } | null = null;
  const removed = () => new ClientKeyError("removed");
  return {
    blocked: () => (key() === null ? removed() : null),
    stream(params, options) {
      const value = key();
      if (value === null) throw removed();
      if (current?.key !== value) current = { key: value, api: make(value) };
      const api = current.api;
      const fail = (error: unknown): never => {
        throw keyFailure(error, value);
      };
      let stream: ReturnType<MessagesApi["stream"]>;
      try {
        stream = api.stream(params, options);
      } catch (error) {
        return fail(error);
      }
      return { finalMessage: () => stream.finalMessage().catch(fail) };
    },
  };
}

/**
 * What a client's key is checked against before a hire runs on it: a token count, which costs nothing, of an agent's
 * turn as this loop sends one. Under a task's model cap that is the desk's tools and bound thinking alone; without one
 * it has the server tools, compaction and their betas too.
 */
export const agentPreflight = (config: Pick<Config, "model" | "taskCostNanos" | "env">) => (model: string) => ({
  model,
  system: [{ type: "text", text: "." }],
  messages: [{ role: "user", content: "." }],
  tools: toolsFor([{ name: "deliver", description: "Deliver the work.", input: z.object({ summary: z.string() }), run: async () => null }], config.taskCostNanos === null),
  thinking: { type: "adaptive", block_binding: { prefix_mismatch_behavior: "drop_block" } },
  output_config: { effort: config.model.effort },
  ...(config.taskCostNanos === null
    ? { context_management: { edits: [{ type: "compact_20260112", trigger: { type: "input_tokens", value: modelSettings(config.env).compactAt }, instructions: COMPACTION }] }, betas: BETAS }
    : { betas: BOUNDED_BETAS }),
});

/** The agent loop on a client's own key, with the desk's settings and the model the hire's terms name. */
export function clientKeyDriver(config: Config, key: () => string | null, model: string, make?: (apiKey: string) => MessagesApi): Driver {
  const { maxTokens, compactAt, meter } = modelSettings(config.env);
  return loopDriver(keyedMessages(key, make), { model, effort: config.model.effort, maxTokens, compactAt, ...(meter ? { meter } : {}) });
}

/**
 * A script standing in for the model on a client's key, as a development desk runs one: the key is never sent anywhere,
 * and a removed key stops the run as it would on the model.
 */
export const keyGated = (driver: Driver, key: () => string | null): Driver => ({
  run: (run) => (key() === null ? Promise.reject(new ClientKeyError("removed")) : driver.run(run)),
  summarize: driver.summarize,
});

/** As much of what the model read as `http_request` returns of a body. Past it the record keeps the length and hash. */
export const READ_KEPT = 100_000;
const READ_RESULTS = new Set(["web_fetch_tool_result", "web_search_tool_result", "code_execution_tool_result", "bash_code_execution_tool_result", "text_editor_code_execution_tool_result"]);

const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");
const kept = (text: string) => (text.length <= READ_KEPT ? { text } : { text: text.slice(0, READ_KEPT), truncated: true, chars: text.length, sha256: sha256(text) });

interface ServerResult {
  type: string;
  tool_use_id: string;
  content: unknown;
}

/**
 * What the model read through its own server tools, as the record keeps it, so a report can be checked against it
 * like any other step: a fetched page's text (a PDF as its base64 bytes) with its address and when it was fetched; a
 * search's results by address, title and age, since the API sends their text to the model encrypted and the desk never
 * sees it; and what code the model ran printed. Each is cut where `http_request` cuts a body, and says so, with the
 * length and hash of the whole.
 */
export function serverRead(block: ServerResult): Record<string, unknown> {
  const c = (block.content ?? {}) as Record<string, unknown>;
  const at = { toolUseId: block.tool_use_id };
  if (Array.isArray(block.content)) {
    return { ...at, results: (block.content as { url?: string; title?: string; page_age?: string | null }[]).map((r) => ({ url: r.url, title: r.title, pageAge: r.page_age ?? null })), text: "not kept: the API sends search results' text encrypted" };
  }
  if (typeof c.error_code === "string") return { ...at, error: c.error_code };
  if (c.type === "web_fetch_result") {
    const doc = (c.content ?? {}) as { title?: string | null; source?: { type?: string; media_type?: string; data?: string } };
    const source = doc.source ?? {};
    return { ...at, url: c.url, retrievedAt: c.retrieved_at ?? null, title: doc.title ?? null, mediaType: source.media_type ?? null, ...(source.type === "base64" ? { encoding: "base64" } : {}), ...kept(String(source.data ?? "")) };
  }
  if (c.type === "code_execution_result" || c.type === "bash_code_execution_result") {
    const stdout = kept(String(c.stdout ?? ""));
    const stderr = kept(String(c.stderr ?? ""));
    return { ...at, returnCode: c.return_code ?? null, stdout: stdout.text, ...(stdout.truncated ? { stdoutCut: { chars: stdout.chars, sha256: stdout.sha256 } } : {}), stderr: stderr.text, ...(stderr.truncated ? { stderrCut: { chars: stderr.chars, sha256: stderr.sha256 } } : {}) };
  }
  if (c.type === "text_editor_code_execution_view_result") return { ...at, fileType: c.file_type ?? null, ...kept(String(c.content ?? "")) };
  // An encrypted code result, or a file the model wrote or edited: the record says what it was, as the API names it.
  return { ...at, result: c.type ?? null, text: "not kept: the API sends no readable content for it" };
}

/** What a model's text cites, as the API passes it: the address, the title and the passage quoted. */
function citationsOf(citations: readonly unknown[] | null | undefined): { url: string | null; title: string | null; citedText: string }[] {
  return (citations ?? []).flatMap((c) => {
    const cite = c as { url?: string; title?: string | null; document_title?: string | null; cited_text?: string };
    return typeof cite.cited_text === "string" ? [{ url: cite.url ?? null, title: cite.title ?? cite.document_title ?? null, citedText: cite.cited_text }] : [];
  });
}

export interface Step {
  tool: string;
  input: unknown;
}

/**
 * Plays a fixed list of tool calls as the model, one call a turn, through the same loop the model runs in: the same
 * gate, checkpoints, budgets and resume. It answers as `model`, the desk's, so a desk with model budgets prices and
 * holds its requests as it would the model's; a request reads and writes nothing, so it costs nothing. Used in tests and
 * rehearsals.
 */
export function scriptedDriver(script: Step[] | ((prompt: string) => Step[]), { model = DEFAULT_MODEL, maxTokens = 64_000, final = "Done." }: { model?: string; maxTokens?: number; final?: string } = {}): Driver {
  const api: MessagesApi = {
    stream(params) {
      const first = params.messages[0];
      const prompt = typeof first?.content === "string" ? first.content : "";
      const steps = typeof script === "function" ? script(prompt) : script;
      const turn = params.messages.filter((m) => m.role === "assistant").length;
      const step = steps[turn];
      const content = step ? [{ type: "tool_use", id: `toolu_scripted_${turn}_${randomUUID().slice(0, 8)}`, name: step.tool, input: step.input }] : [{ type: "text", text: final, citations: null }];
      const message = { id: `msg_scripted_${turn}`, type: "message", role: "assistant", model: params.model, content, stop_reason: step ? "tool_use" : "end_turn", stop_sequence: null, stop_details: null, container: null, context_management: null, diagnostics: null, usage: { input_tokens: 0, output_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, cache_creation: null, server_tool_use: null, iterations: null } } as unknown as BetaMessage;
      return { finalMessage: async () => message };
    },
  };
  return { run: loopDriver(api, { model, effort: "high", maxTokens, compactAt: 150_000 }).run };
}
