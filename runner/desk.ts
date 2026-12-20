import type { KeyObject } from "node:crypto";
import { z } from "zod";
import { AUTH_HEADER, authorize, beatAnswerSchema, CHUNK_MAX, checkMac, END_HEADER, MAC_HEADER, OFFSET_HEADER, openSchema, workSchema, type Beat, type BeatAnswer, type Closed, type Opened, type Work } from "../src/runner/wire.ts";

/**
 * The runner's side of the channel (src/runner/wire.ts). Every request is signed with the runner's key, and every
 * answer, whatever its status, has to carry the desk's MAC over that request's nonce before a byte of it is read as
 * anything. Requests go to the configured origin alone: redirects are never followed.
 */

export class DeskError extends Error {
  readonly kind: "network" | "mac" | "status" | "shape";
  readonly status: number | null;
  constructor(kind: DeskError["kind"], status: number | null, message: string) {
    super(message);
    this.kind = kind;
    this.status = status;
  }
}

/** The desk no longer knows the workroom: it answered 404 or 410 on one of the workroom's paths. */
export class RoomGone extends Error {}

/**
 * A work answer as the runner reads it: the lists checked as a whole, each item on its own, so one open the runner
 * cannot read is set aside and the rest still run.
 */
const workListsSchema = workSchema.extend({ opens: z.array(z.unknown()).max(4), destroys: z.array(z.unknown()).max(8) });
const instanceSchema = workSchema.shape.destroys.element;

/** An item of a work answer that is not the shape the runner takes, with its instance when that much is readable. */
export interface BadItem {
  what: "open" | "destroy";
  instance: string | null;
}
export type WorkAnswer = Work & { bad: BadItem[] };

/** The desk's answer to an up request; not among the shared shapes yet. */
const receivedSchema = z.object({ received: z.number().int().nonnegative() });
const ANSWER_BYTES_MAX = CHUNK_MAX + (64 << 10);
const REQUEST_MS = 15_000;
const HELD_EXTRA_MS = 15_000;
const MIB = 1 << 20;

interface Answer {
  status: number;
  body: Buffer;
  /** The sender's length in bytes from `x-end`, once its side of the stream has ended. */
  end: number | null;
  offset: number | null;
}

export interface DeskOptions {
  url: string;
  key: KeyObject;
  id: string;
  secret: Buffer;
  fetch?: typeof fetch;
}

export type Desk = ReturnType<typeof deskClient>;

async function readCapped(response: Response): Promise<Buffer> {
  if (!response.body) return Buffer.alloc(0);
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
    size += chunk.length;
    if (size > ANSWER_BYTES_MAX) throw new DeskError("shape", response.status, `The desk sent an answer of more than ${ANSWER_BYTES_MAX} bytes.`);
    chunks.push(Buffer.from(chunk));
  }
  return Buffer.concat(chunks);
}

export function deskClient({ url, key, id, secret, fetch: send = fetch }: DeskOptions) {
  const origin = new URL(url).origin;

  async function call(method: "GET" | "POST", path: string, { body, headers = {}, ms = REQUEST_MS, signal }: { body?: Uint8Array; headers?: Record<string, string>; ms?: number; signal?: AbortSignal | undefined }): Promise<Answer> {
    const { header, nonce } = authorize({ key, id, method, path, body: body ?? new Uint8Array(), end: headers[END_HEADER] ?? null });
    const timeout = AbortSignal.timeout(ms);
    let response: Response;
    let bytes: Buffer;
    try {
      response = await send(origin + path, { method, headers: { [AUTH_HEADER]: header, ...headers }, body: method === "POST" ? (body ?? new Uint8Array()) : null, redirect: "manual", signal: signal ? AbortSignal.any([signal, timeout]) : timeout });
      bytes = await readCapped(response);
    } catch (error) {
      if (error instanceof DeskError) throw error;
      throw new DeskError("network", null, `The desk could not be reached: ${(error as Error).message.slice(0, 120)}`);
    }
    try {
      checkMac(response.headers.get(MAC_HEADER), { secret, status: response.status, nonce, body: bytes, stream: { offset: response.headers.get(OFFSET_HEADER), end: response.headers.get(END_HEADER) } });
    } catch (error) {
      throw new DeskError("mac", response.status, `The runner refused a ${response.status} answer to ${method} ${path.split("?")[0]}: ${(error as Error).message}.`);
    }
    const offset = response.headers.get(OFFSET_HEADER);
    const end = response.headers.get(END_HEADER);
    return { status: response.status, body: bytes, end: end === null ? null : Number(end), offset: offset === null ? null : Number(offset) };
  }

  const json = (value: unknown) => ({ body: Buffer.from(JSON.stringify(value), "utf8"), headers: { "content-type": "application/json" } });
  function expect(answer: Answer, statuses: number[], what: string) {
    if (!statuses.includes(answer.status)) throw new DeskError("status", answer.status, `The desk answered ${what} with ${answer.status}.`);
  }
  function parse<T>(schema: z.ZodType<T>, answer: Answer, what: string): T {
    let value: unknown;
    try {
      value = JSON.parse(answer.body.toString("utf8"));
    } catch {
      throw new DeskError("shape", answer.status, `The desk's answer to ${what} is not JSON.`);
    }
    const parsed = schema.safeParse(value);
    if (!parsed.success) throw new DeskError("shape", answer.status, `The desk's answer to ${what} is not the shape the runner takes.`);
    return parsed.data;
  }
  function gone(answer: Answer, instance: string) {
    if (answer.status === 404 || answer.status === 410) throw new RoomGone(`The desk no longer knows workroom ${instance}.`);
  }
  const room = (instance: string) => `/v1/runner/rooms/${instance}`;

  return {
    async beat(beat: Beat, signal?: AbortSignal): Promise<BeatAnswer> {
      const answer = await call("POST", "/v1/runner/beat", { ...json(beat), signal });
      expect(answer, [200], "a beat");
      return parse(beatAnswerSchema, answer, "a beat");
    },
    /** Opens and destroys, held by the desk up to `wait` seconds while there are none, and any item set aside. */
    async work(wait: number, signal?: AbortSignal): Promise<WorkAnswer> {
      const answer = await call("GET", `/v1/runner/work?wait=${wait}`, { ms: wait * 1000 + HELD_EXTRA_MS, signal });
      if (answer.status === 204) return { opens: [], destroys: [], bad: [] };
      expect(answer, [200], "a work request");
      const lists = parse(workListsSchema, answer, "a work request");
      const work: WorkAnswer = { opens: [], destroys: [], bad: [] };
      for (const item of lists.opens) {
        const open = openSchema.safeParse(item);
        if (open.success) work.opens.push(open.data);
        else work.bad.push({ what: "open", instance: instanceSchema.safeParse((item as { instance?: unknown } | null)?.instance).data ?? null });
      }
      for (const item of lists.destroys) {
        const instance = instanceSchema.safeParse(item);
        if (instance.success) work.destroys.push(instance.data);
        else work.bad.push({ what: "destroy", instance: null });
      }
      return work;
    },
    async opened(instance: string, opened: Opened, signal?: AbortSignal) {
      const answer = await call("POST", `${room(instance)}/opened`, { ...json(opened), signal });
      gone(answer, instance);
      expect(answer, [200], "an opened report");
    },
    /** The desk's bytes for the workroom from `offset`, and whether its side of the stream ended after them. */
    async down(instance: string, offset: number, wait: number, signal?: AbortSignal): Promise<{ bytes: Buffer; end: boolean }> {
      const answer = await call("GET", `${room(instance)}/down?offset=${offset}&wait=${wait}`, { ms: wait * 1000 + HELD_EXTRA_MS, signal });
      gone(answer, instance);
      // The desk's side has ended once its length is where these bytes stop.
      if (answer.status === 204) return { bytes: Buffer.alloc(0), end: answer.end === offset };
      expect(answer, [200], "a down request");
      if (answer.offset !== null && answer.offset !== offset) throw new DeskError("shape", 200, `The desk sent bytes from offset ${answer.offset} to a request for ${offset}.`);
      return { bytes: answer.body, end: answer.end === offset + answer.body.length };
    },
    /** Sends the workroom's bytes from `offset`; answers how many the desk holds, and 409 when `offset` is past them. */
    async up(instance: string, offset: number, bytes: Buffer, end: boolean, signal?: AbortSignal): Promise<{ status: 200 | 409; received: number }> {
      const headers: Record<string, string> = { "content-type": "application/octet-stream", ...(end ? { [END_HEADER]: String(offset + bytes.length) } : {}) };
      const answer = await call("POST", `${room(instance)}/up?offset=${offset}`, { body: bytes, headers, ms: REQUEST_MS + Math.ceil(bytes.length / MIB) * 1_000, signal });
      gone(answer, instance);
      expect(answer, [200, 409], "an up request");
      return { status: answer.status as 200 | 409, received: parse(receivedSchema, answer, "an up request").received };
    },
    /** Reports how the workroom ended; a desk that no longer knows it has nothing to hear. */
    async closed(instance: string, closed: Closed, signal?: AbortSignal) {
      const answer = await call("POST", `${room(instance)}/closed`, { ...json(closed), signal });
      if (answer.status === 404 || answer.status === 410) return;
      expect(answer, [200], "a closed report");
    },
  };
}
