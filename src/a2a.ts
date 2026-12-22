import { randomUUID } from "node:crypto";
import type { Context, Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { formatUnits } from "viem";
import { decodePaymentRequiredHeader, encodePaymentSignatureHeader } from "@x402/core/http";
import { endingLine } from "./client/endings.ts";
import { DeskError } from "./desk.ts";
import { remoteHiring, type Hiring, type QuoteView, type TaskView } from "./hiring.ts";
import { inProcess } from "./mcp.ts";

export const A2A_PATH = "/a2a";

type Dialect = "1.0" | "0.3";
type Part = { text: string } | { data: unknown };
type Method = "send" | "get" | "cancel";

// A2A 1.0 renamed the methods and dropped the `kind` discriminator; 0.3 clients are still common, so both are served.
const METHODS = new Map<string, [Method, Dialect]>([
  ["SendMessage", ["send", "1.0"]],
  ["message/send", ["send", "0.3"]],
  ["GetTask", ["get", "1.0"]],
  ["tasks/get", ["get", "0.3"]],
  ["CancelTask", ["cancel", "1.0"]],
  ["tasks/cancel", ["cancel", "0.3"]],
]);

const TASK_NOT_FOUND = -32001;
const NOT_CANCELABLE = -32002;

type State = "submitted" | "working" | "input-required" | "completed" | "failed" | "canceled" | "rejected";
const STATE_1_0: Record<State, string> = { submitted: "TASK_STATE_SUBMITTED", working: "TASK_STATE_WORKING", "input-required": "TASK_STATE_INPUT_REQUIRED", completed: "TASK_STATE_COMPLETED", failed: "TASK_STATE_FAILED", canceled: "TASK_STATE_CANCELED", rejected: "TASK_STATE_REJECTED" };

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const idOf = (body: unknown) => (isObject(body) && (typeof body.id === "string" || typeof body.id === "number") ? body.id : null);
const failure = (id: string | number | null, code: number, message: string) => ({ jsonrpc: "2.0", id, error: { code, message } });
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function encode(dialect: Dialect, part: Part) {
  if (dialect === "0.3") return "text" in part ? { kind: "text", text: part.text } : { kind: "data", data: part.data };
  return "text" in part ? part : { data: part.data, mediaType: "application/json" };
}

function message(dialect: Dialect, parts: Part[], contextId: string, taskId?: string) {
  const m = { messageId: randomUUID(), contextId, ...(taskId ? { taskId } : {}), role: dialect === "1.0" ? "ROLE_AGENT" : "agent", parts: parts.map((p) => encode(dialect, p)) };
  return dialect === "1.0" ? m : { kind: "message", ...m };
}

interface Artifact {
  artifactId: string;
  name: string;
  description: string;
  parts: Part[];
}

/** A hire as an A2A task. Its id is the quote's: one quote, one hire. The desk's own task id is in the metadata. */
interface Hire {
  id: string;
  contextId: string;
  state: State;
  say: string;
  artifacts: Artifact[];
  metadata: Record<string, unknown>;
}

function task(dialect: Dialect, h: Hire) {
  const status = { state: dialect === "1.0" ? STATE_1_0[h.state] : h.state, message: message(dialect, [{ text: h.say }], h.contextId, h.id), timestamp: new Date().toISOString() };
  const artifacts = h.artifacts.map((a) => ({ ...a, parts: a.parts.map((p) => encode(dialect, p)) }));
  const t = { id: h.id, contextId: h.contextId, status, artifacts, metadata: h.metadata };
  return dialect === "1.0" ? t : { kind: "task", ...t };
}

const usdg = (units: string) => formatUnits(BigInt(units), 6);

function signStep(quote: QuoteView) {
  const how = `Sign typedData with the client wallet (EIP-712), then send a message on this task with a data part { "signature": "0x…" }.`;
  if ("pay" in quote.next) return `${how} Its answer holds the x402 payment requirement for ${usdg(quote.terms.price.amount)} USDG on Robinhood Chain; send the signed payment back as { "signature", "payment": <x402 PaymentPayload> }, or POST it to ${quote.next.pay}. The quote is open until ${new Date(quote.terms.validUntil * 1000).toISOString()}.`;
  return `${how} The agent then opens the Shipped job, and you check it against the agreement and fund its price, as the funding artifact's how says. ${bondLine(quote.terms.review?.workerBond)} The quote is open until ${new Date(quote.terms.validUntil * 1000).toISOString()}.`;
}

/** What happens once the client's payment lands: the agent posts its bond, or, on a job with none, takes the job. */
const bondLine = (bond?: string) => (bond === "0" ? "The agent takes the job once your payment lands; it posts no bond." : "The agent posts its bond once your payment lands.");

/** A desk task as the A2A state a client acts on. A job's delivery waits for its reviewer, so it is not complete yet. */
function stateOf(t: TaskView): { state: State; say: string } {
  const ending = endingLine(t, t.review);
  switch (t.state) {
    case "paying":
      return { state: "working", say: "The payment is settling. The engagement opens once it lands." };
    case "opening":
      return { state: "working", say: t.product === "job" ? "The engagement is recorded and the agent is opening the Shipped job." : "The payment settled and the engagement is being recorded." };
    case "awaiting_funds":
      return { state: "input-required", say: `Job ${t.jobId} is open. Check it against the agreement and fund its price, as the funding artifact's how says. ${bondLine(t.review?.workerBond ?? t.fund?.agreement.minWorkerBond)}` };
    case "working":
      return { state: "working", say: t.product === "seat" ? "The seat is active. Instruct it over the seat API." : "The agent is working." };
    case "delivered":
      return t.product === "job" ? { state: "input-required", say: ending ?? "The report is delivered. The reviewer accepts or rejects it on Shipped." } : { state: "completed", say: "The report is delivered." };
    case "paid":
      return { state: "completed", say: ending ?? "The reviewer accepted the work and the agent was paid." };
    case "refunded":
      return { state: "failed", say: ending ?? "The job's money went back to the client." };
    case "ended":
      return { state: "completed", say: "The seat ended." };
    default:
      return { state: "failed", say: t.error ?? "The task stopped." };
  }
}

const NO_KEYS = "A message takes no model key: it would pass through the context of the agent that sends it. To run a hire on your own Anthropic API key, or renew a seat on it, ask for its quote from the web app, the CLI or the client library. A seat renewal may set modelKey to null to run the next month on the desk's key.";

/**
 * A2A JSON-RPC. A quote request in a data part starts a task whose first artifact is the quote; a message on that
 * task with the client's signature accepts it (a job) or pays it (a run or seat, with an x402 payment in the same data
 * part); GetTask follows it to delivery, when the report's public envelope is an artifact. Quotes and payments reach
 * the desk's routes in process, as the request that asked, so the desk's limits count that caller.
 */
export function mountA2a(app: Hono, { hiring, publicUrl }: { hiring: Omit<Hiring, "quote">; publicUrl: string }) {
  const howTo = `To get a quote, send a data part with a quote request. Hire an agent: {"product":"job","client":"0x…","title":"…","brief":"…","amount":"<USDG>","deadline":<unix seconds>,"reviewer":"0x…"}, with the amount as a decimal string within the job range at ${publicUrl}/v1/config and at least its hire.min where it publishes one, optionally split into "parts":[{"amount":"…","title":"…","brief":"…"}] whose amounts add up to it, and as reviewer a second wallet of yours, or "council" for Shipped's council where /v1/config shows council true. Commission a run: {"product":"run","client":"0x…","docsUrl":"https://…","brief":"…"}. Take a monthly seat: {"product":"seat","client":"0x…","brief":"…"}. The answer is a task holding the terms and the EIP-712 typed data your client wallet signs. Every step: ${publicUrl}/llms.txt`;
  // Quotes this process issued, and the desk task each became, by quote id: enough to answer GetTask by quote id.
  // After a restart a task is still read by its desk task id, which every answer carries as metadata.shippedTaskId.
  const quotes = new Map<string, { quote: QuoteView; contextId: string }>();
  const hires = new Map<string, { contextId: string; deskTask: string }>();
  const bounded = <V>(map: Map<string, V>, key: string, value: V) => {
    map.set(key, value);
    if (map.size > 10_000) map.delete(map.keys().next().value!);
  };

  const dataOf = (parts: unknown[]) => parts.map((part) => (isObject(part) && isObject(part.data) ? part.data : null)).find((data) => data !== null) ?? null;
  const quoteArtifact = (quote: QuoteView): Artifact => ({ artifactId: "quote", name: "Quote", description: "The terms, their hash and the EIP-712 typed data the client wallet signs.", parts: [{ data: quote }] });

  async function fromDesk(id: string, contextId: string, deskTask: TaskView, fetcher: typeof fetch, extra: Artifact[] = []): Promise<Hire> {
    const { state, say } = stateOf(deskTask);
    const artifacts = [...extra];
    if (deskTask.fund) artifacts.push({ artifactId: "funding", name: "Funding", description: "The Shipped job to fund and the agreement to check it against.", parts: [{ data: deskTask.fund }] });
    if (deskTask.envelope) {
      const response = await fetcher(deskTask.envelope);
      if (response.ok) artifacts.push({ artifactId: "envelope", name: "Report envelope", description: "Every hash the attestation covers and the summary, without the body. Anyone can read it.", parts: [{ data: JSON.parse(await response.text()) }, { text: deskTask.sealed ?? `The full report: ${deskTask.report}${deskTask.visibility === "parties" ? " (for the client and reviewer, on a wallet signature)" : ""}` }] });
    }
    return { id, contextId, state, say, artifacts, metadata: { shippedTaskId: deskTask.id, status: deskTask.status } };
  }

  async function start(request: Record<string, unknown>, contextId: string, fetcher: typeof fetch): Promise<Hire | Part[]> {
    try {
      // As on the MCP servers: a key in a message passes through the calling agent's context, and stays in its history.
      if (request.modelKey !== undefined && request.modelKey !== null) throw new DeskError(400, "model_key_refused", NO_KEYS);
      const quote = await remoteHiring(publicUrl, fetcher).quote(request);
      // Later reads of the task by its id return the terms alone: what the client wrote is for the answer to the asker.
      bounded(quotes, quote.quoteId, { quote: { ...quote, private: null }, contextId });
      return { id: quote.quoteId, contextId, state: "input-required", say: signStep(quote), artifacts: [quoteArtifact(quote)], metadata: { product: quote.terms.product } };
    } catch (error) {
      if (!(error instanceof DeskError)) throw error;
      return [{ text: error.status === 400 ? `${error.message}\n\n${howTo}` : error.message }];
    }
  }

  /** The client's signature, and for a run or seat its x402 payment, continuing the task with this id. */
  async function proceed(id: string, contextId: string, data: Record<string, unknown>, fetcher: typeof fetch): Promise<Hire | null> {
    const known = quotes.get(id);
    const signature = typeof data.signature === "string" ? data.signature : null;
    const still = (say: string): Hire => ({ id, contextId, state: "input-required", say, artifacts: known ? [quoteArtifact(known.quote)] : [], metadata: {} });
    if (!signature) return still(`Send a data part { "signature": "0x…" }: the client wallet's EIP-712 signature over the quote's typedData.`);
    const product = known?.quote.terms.product ?? null;
    try {
      if (product === "job" || (product === null && !data.payment)) {
        const accepted = await hiring.acceptJob(id, signature as `0x${string}`).catch((error: unknown) => {
          if (product === null && error instanceof DeskError && error.code === "wrong_route") return null;
          throw error;
        });
        if (accepted) {
          bounded(hires, id, { contextId, deskTask: accepted.task.id });
          return fromDesk(id, contextId, accepted.task, fetcher);
        }
      }
      const headers: Record<string, string> = { "content-type": "application/json" };
      if (isObject(data.payment)) headers["payment-signature"] = encodePaymentSignatureHeader(data.payment as never);
      const response = await fetcher(`${publicUrl}/v1/quotes/${id}/pay`, { method: "POST", headers, body: JSON.stringify({ signature }) });
      if (response.status === 402) {
        const header = response.headers.get("payment-required");
        const required = header ? decodePaymentRequiredHeader(header) : null;
        // The x402 middleware names an error on every 402, including the first, when nothing was sent yet.
        const reason = isObject(data.payment) && required?.error ? `The payment was not taken: ${required.error}. ` : "";
        return { ...still(`${reason}Pay over x402: sign the requirement in the payment artifact with the client wallet, then send { "signature", "payment": <x402 PaymentPayload> } on this task.`), artifacts: [...(known ? [quoteArtifact(known.quote)] : []), { artifactId: "payment", name: "Payment required", description: "The x402 payment requirement: an exact USDG authorization to the desk's till.", parts: [{ data: required }] }] };
      }
      const answer = (await response.json()) as { task?: TaskView; error?: string; detail?: string };
      if (!response.ok || !answer.task) throw new DeskError(response.status, answer.error ?? "refused", answer.detail ?? "The desk refused the payment.");
      bounded(hires, id, { contextId, deskTask: answer.task.id });
      return fromDesk(id, contextId, answer.task, fetcher);
    } catch (error) {
      if (!(error instanceof DeskError)) throw error;
      if (error.code === "unknown_quote") return null;
      if (error.status === 409 || error.status === 410) return { id, contextId, state: "rejected", say: error.message, artifacts: [], metadata: {} };
      return still(error.message);
    }
  }

  async function read(id: string, fetcher: typeof fetch): Promise<Hire | null> {
    const hired = hires.get(id);
    if (hired) return fromDesk(id, hired.contextId, await hiring.task(hired.deskTask), fetcher);
    const known = quotes.get(id);
    if (known) {
      const open = known.quote.terms.validUntil > Math.floor(Date.now() / 1000);
      return { id, contextId: known.contextId, state: open ? "input-required" : "canceled", say: open ? signStep(known.quote) : "The quote expired before it was signed. Ask for a new one.", artifacts: [quoteArtifact(known.quote)], metadata: {} };
    }
    const deskTask = await hiring.task(id).catch((error: unknown) => {
      if (error instanceof DeskError && error.status === 404) return null;
      throw error;
    });
    return deskTask ? fromDesk(id, randomUUID(), deskTask, fetcher) : null;
  }

  app.post(A2A_PATH, bodyLimit({ maxSize: 64 * 1024, onError: (c) => c.json(failure(null, -32600, "Requests are at most 64 KB."), 413) }), async (c: Context) => {
    const body: unknown = await c.req.json().catch(() => undefined);
    if (body === undefined) return c.json(failure(null, -32700, "The body is not valid JSON."));
    const rpcId = idOf(body);
    if (!isObject(body) || body.jsonrpc !== "2.0" || typeof body.method !== "string") return c.json(failure(rpcId, -32600, "Send a JSON-RPC 2.0 request."));
    const route = METHODS.get(body.method);
    if (!route) return c.json(failure(rpcId, -32601, "This endpoint serves SendMessage, GetTask and CancelTask (A2A 1.0), and message/send, tasks/get and tasks/cancel (A2A 0.3)."));
    const [method, dialect] = route;
    const params = isObject(body.params) ? body.params : {};
    const fetcher = inProcess(app, c);
    const ok = (result: unknown) => c.json({ jsonrpc: "2.0", id: rpcId, result });
    try {
      if (method === "get" || method === "cancel") {
        const id = typeof params.id === "string" ? params.id : "";
        const hire = UUID.test(id) ? await read(id, fetcher) : null;
        if (!hire) return c.json(failure(rpcId, TASK_NOT_FOUND, "No task has that id."));
        if (method === "cancel") return c.json(failure(rpcId, NOT_CANCELABLE, "Hires cannot be cancelled. An unsigned quote lapses, and a paid run or seat that fails is refunded on its own."));
        return ok(dialect === "1.0" ? { task: task(dialect, hire) } : task(dialect, hire));
      }
      const m = params.message;
      if (!isObject(m) || !Array.isArray(m.parts)) return c.json(failure(rpcId, -32602, "params.message needs a parts array."));
      const contextId = typeof m.contextId === "string" ? m.contextId : randomUUID();
      const data = dataOf(m.parts);
      const taskId = typeof m.taskId === "string" ? m.taskId : null;
      if (taskId) {
        const hire = UUID.test(taskId) ? await proceed(taskId, contextId, data ?? {}, fetcher) : null;
        if (!hire) return c.json(failure(rpcId, TASK_NOT_FOUND, "No task has that id. Start with a quote request."));
        return ok(dialect === "1.0" ? { task: task(dialect, hire) } : task(dialect, hire));
      }
      if (!data || !("product" in data)) return ok(dialect === "1.0" ? { message: message(dialect, [{ text: howTo }], contextId) } : message(dialect, [{ text: howTo }], contextId));
      const started = await start(data, contextId, fetcher);
      if (Array.isArray(started)) return ok(dialect === "1.0" ? { message: message(dialect, started, contextId) } : message(dialect, started, contextId));
      return ok(dialect === "1.0" ? { task: task(dialect, started) } : task(dialect, started));
    } catch (error) {
      console.error(error);
      return c.json(failure(rpcId, -32603, "Something went wrong on our side."));
    }
  });
}
