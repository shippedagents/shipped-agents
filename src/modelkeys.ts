import { lstatSync, mkdirSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import Anthropic from "@anthropic-ai/sdk";
import { z } from "zod";
import type { Limits } from "./config.ts";
import { creditWhy } from "./deskkey.ts";
import { DeskError } from "./errors.ts";
import { seconds, type Limiter } from "./limits.ts";
import { redactor } from "./secrets.ts";
import { shred, writeAtomic, type Sealer } from "./seal.ts";

/**
 * A client's own Anthropic API key, for the hires it runs: sealed in the enclave like a seat's secrets, read for each
 * model request and sent only to Anthropic's API. Nothing the desk records, logs or serves holds it.
 *
 * Anthropic API keys only. A sign-in or session token from a Claude subscription is refused, as Anthropic's usage
 * policy keeps subscriptions to their own apps, and so is an Admin API key, which manages an organization.
 */
export const MODEL_PROVIDER = "anthropic";
/** Where a client's key goes, whatever ANTHROPIC_BASE_URL the desk's process has: Anthropic's API and nowhere else. */
export const ANTHROPIC_API = "https://api.anthropic.com";

/** An Anthropic API key: `sk-ant-api` and two digits, or `sk-ant-usr`. Subscription, session and Admin forms are refused. */
const API_KEY = /^sk-ant-(?:api\d{2}|usr)-[A-Za-z0-9_-]{32,400}$/;
const KEY_MAX = 512;

/** Why a string is not a key the desk takes, or null when it is one. The answer never repeats the string. */
export function keyProblem(key: string): string | null {
  if (key.length > KEY_MAX) return "This is longer than any Anthropic API key. Paste the key alone.";
  if (/^\s|\s$/.test(key)) return "The key has spaces or a line break at one end. Paste the key alone.";
  if (/^sk-ant-(oat|ort)\d{2}-/.test(key)) return "This is a sign-in token from a Claude subscription, and the desk takes Anthropic API keys only. Create an API key in the Claude Console, under API keys.";
  if (/^sk-ant-sid\d{2}-/.test(key)) return "This is a claude.ai session key, and the desk takes Anthropic API keys only. Create an API key in the Claude Console, under API keys.";
  if (/^sk-ant-admin\d{2}-/.test(key)) return "This is an Admin API key, which manages an organization. Give the desk an ordinary API key from the Claude Console instead.";
  if (!API_KEY.test(key)) return "This is not an Anthropic API key. An API key starts with sk-ant-api or sk-ant-usr and comes from the Claude Console, under API keys.";
  return null;
}

const at = z.number().int("Give at as whole unix seconds.").describe("The signed time, in unix seconds, within ten minutes of the desk's clock.");
const signature = z.string().regex(/^0x[0-9a-fA-F]{130,}$/, "Expected a hex signature.");
/** A new key, signed for by the hire's client: the signature covers the key's content hash. */
export const modelKeyBody = z.strictObject({ key: z.string().max(KEY_MAX, "Paste the API key alone.").describe("Your Anthropic API key, from the Claude Console. It is checked with Anthropic before it replaces the hire's key, and never shown again."), at, signature });
export const keyRemovalBody = z.strictObject({ at, signature });

/** What a hire's model key is kept under: the quote it was sent with, or the seat it runs once the seat is recorded. */
export type KeyScope = { kind: "quote"; id: string } | { kind: "seat"; id: string };

export interface KeyInfo {
  provider: typeof MODEL_PROVIDER;
  /** When the key was stored, and when Anthropic last accepted it. */
  storedAt: number;
  checkedAt: number;
}

interface Stored extends KeyInfo {
  key: string;
}

const IDS = { quote: /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/, seat: /^\d{1,20}$/ };

/**
 * Sealed keys: `<dataDir>/model-keys/<kind>/<id>.sealed`, each sealed under the enclave key with its scope bound in, so
 * a file copied to another scope does not open. A key file that does not open is treated as no key: nothing can send
 * it, and the client stores the key again.
 */
export function modelKeys(dataDir: string, sealer: Sealer, { now = () => Math.floor(Date.now() / 1000) }: { now?: () => number } = {}) {
  const root = join(dataDir, "model-keys");
  const label = (scope: KeyScope) => `model-key:${scope.kind}:${scope.id}`;
  const pathOf = (scope: KeyScope, create = false) => {
    if (!IDS[scope.kind].test(scope.id)) throw new Error(`${JSON.stringify(scope.id)} is not a ${scope.kind} id.`);
    const dir = join(root, scope.kind);
    if (create) mkdirSync(dir, { recursive: true, mode: 0o700 });
    const path = join(dir, `${scope.id}.sealed`);
    const stat = lstatSync(path, { throwIfNoEntry: false });
    if (stat && !stat.isFile()) throw new Error(`The key file for ${scope.kind} ${scope.id} is a link or a folder.`);
    return { path, exists: Boolean(stat) };
  };
  const open = (scope: KeyScope): Stored | null => {
    const { path, exists } = pathOf(scope);
    if (!exists) return null;
    try {
      return JSON.parse(sealer.open(readFileSync(path), label(scope)).toString("utf8")) as Stored;
    } catch {
      return null;
    }
  };
  /** Beside a key that is gone: `removed` when its client removed it, `missing` since when the desk found it lost. */
  const noteOf = (scope: KeyScope, note: "removed" | "missing" | "stopped") => pathOf(scope, true).path.replace(/sealed$/, note);
  const missedAt = (scope: KeyScope): number | null => {
    try {
      const at = Number(readFileSync(noteOf(scope, "missing"), "utf8"));
      return Number.isSafeInteger(at) && at > 0 ? at : null;
    } catch {
      return null;
    }
  };
  /** Forgets what was noted of a scope's key; why a run stopped for it is kept unless `all`, for its client to read. */
  const clear = (scope: KeyScope, all = false) => {
    for (const note of all ? (["removed", "missing", "stopped"] as const) : (["removed", "missing"] as const)) rmSync(noteOf(scope, note), { force: true });
  };
  const write = (scope: KeyScope, stored: Stored) => {
    writeAtomic(pathOf(scope, true).path, sealer.seal(Buffer.from(JSON.stringify(stored)), label(scope)));
    clear(scope, true);
  };
  const ids = (kind: KeyScope["kind"], file: RegExp) => {
    const dir = join(root, kind);
    if (!lstatSync(dir, { throwIfNoEntry: false })?.isDirectory()) return [];
    return [...new Set(readdirSync(dir).filter((f) => file.test(f)).map((f) => f.replace(file, "")))].filter((id) => IDS[kind].test(id)).sort();
  };
  const infoOf = (stored: Stored): KeyInfo => ({ provider: stored.provider, storedAt: stored.storedAt, checkedAt: stored.checkedAt });

  return {
    /** Stores a key the caller has checked, replacing the scope's key in one rename. */
    put(scope: KeyScope, key: string): KeyInfo {
      const problem = keyProblem(key);
      if (problem) throw new Error(problem);
      const at = now();
      const stored: Stored = { provider: MODEL_PROVIDER, key, storedAt: at, checkedAt: at };
      write(scope, stored);
      return infoOf(stored);
    },

    /** The key, for the model client alone. Never give it to the model, a log, a record or a response. */
    reveal: (scope: KeyScope): string | null => open(scope)?.key ?? null,

    info(scope: KeyScope): KeyInfo | null {
      const stored = open(scope);
      return stored ? infoOf(stored) : null;
    },

    /** The key was checked again and Anthropic accepted it. */
    checked(scope: KeyScope) {
      const stored = open(scope);
      if (stored) write(scope, { ...stored, checkedAt: now() });
    },

    /** Overwrites and deletes the key as its client asks, and keeps that it was the client's doing. True when there was one, or the desk had lost it. */
    remove(scope: KeyScope): boolean {
      const { path, exists } = pathOf(scope);
      if (!exists && missedAt(scope) === null) return false;
      writeAtomic(noteOf(scope, "removed"), Buffer.alloc(0));
      shred(path);
      return true;
    },

    /**
     * Overwrites and deletes a key no hire can use any more, with what was noted of it. Why its run stopped stays for the
     * client to read, unless `all`, as when the seat it belonged to is wiped.
     */
    drop(scope: KeyScope, all = false) {
      shred(pathOf(scope).path);
      clear(scope, all);
    },

    /** Notes why a run stopped for the scope's key, for its client alone: no public record says it. */
    stopped: (scope: KeyScope, why: ClientKeyError["why"]) => writeAtomic(noteOf(scope, "stopped"), Buffer.from(why)),

    /** Why the last run on the scope's key stopped for it, or null. */
    stopOf(scope: KeyScope): ClientKeyError["why"] | null {
      try {
        const why = readFileSync(noteOf(scope, "stopped"), "utf8");
        return (["removed", "refused", "limited", "missing"] as const).find((w) => w === why) ?? null;
      } catch {
        return null;
      }
    },

    /**
     * Why the scope holds no key: its client removed it, or the desk lost it, as a restore from a backup does, and since
     * when that is known. Null when it holds one.
     */
    gone(scope: KeyScope): "removed" | { since: number } | null {
      if (open(scope)) return null;
      if (lstatSync(noteOf(scope, "removed"), { throwIfNoEntry: false })) return "removed";
      const known = missedAt(scope);
      if (known !== null) return { since: known };
      const since = now();
      writeAtomic(noteOf(scope, "missing"), Buffer.from(String(since)));
      return { since };
    },

    /**
     * A seat month quoted with a key is recorded: the key becomes the seat's, replacing any it had, and the quote's
     * copy is shredded. False when the quote brought none.
     */
    adopt(agentId: string, quoteId: string): boolean {
      const stored = open({ kind: "quote", id: quoteId });
      if (!stored) return false;
      write({ kind: "seat", id: agentId }, stored);
      shred(pathOf({ kind: "quote", id: quoteId }).path);
      clear({ kind: "quote", id: quoteId }, true);
      return true;
    },

    /** The ids that hold a key, by kind, for the release's check. */
    held: (kind: KeyScope["kind"]): string[] => ids(kind, /\.sealed$/),
    /** The ids that hold a key or a note of one, by kind, for the sweep. */
    known: (kind: KeyScope["kind"]): string[] => ids(kind, /\.(sealed|removed|missing)$/),
  };
}

export type ModelKeys = ReturnType<typeof modelKeys>;

/** How long a hire waits for a new key once the desk finds it lost the one its client gave, as after a restore. */
export const KEY_WAIT = 86_400;
/** What that wait leaves before a job's work has to end, so the job can still be delivered as stopped. */
export const STOP_LEAD = 600;

/**
 * Until when a hire waits for its client to give the desk a new key, because the desk lost the one it had: a day from
 * when that was found, and for a job no later than its work can wait, `latest`. Null when there is nothing to wait for:
 * the desk holds a key, the client removed it, or the time is up.
 */
export function keyWait(gone: ReturnType<ModelKeys["gone"]>, latest: number, now: number): number | null {
  if (gone === null || gone === "removed") return null;
  const until = Math.min(gone.since + KEY_WAIT, latest);
  return now < until ? until : null;
}

/** Whether a job or a run can still make model calls, so its key is kept: a run until it ends, a job until it is ruled on. */
export const keyInUse = (task: { state: string; product: string }) => ["paying", "opening", "awaiting_funds", "working"].includes(task.state) || (task.product === "job" && task.state === "delivered");

/**
 * Anthropic's answer on a key: accepted, refused for a reason the client can fix, or not reached, when nothing can be
 * said of the key yet. A refusal's words never repeat the key.
 */
export type KeyVerdict = { ok: true } | { ok: false; code: "model_key_refused" | "model_key_unchecked"; detail: string; retryAfter?: number };

export type KeyCheck = (key: string, model: string) => Promise<KeyVerdict>;

/**
 * Checks a key at no cost to the client: Anthropic's models endpoint says the key opens the API and its organization
 * may use the model the desk runs, then a token count of a request shaped as the desk's agents send theirs, with their
 * tools, server tools, thinking and betas, says the organization may use each of them. Neither generates anything.
 * Requests go out as the SDK makes them, with its own user agent.
 */
export function anthropicKeyCheck(preflight: (model: string) => object, make: (key: string) => Pick<Anthropic, "models" | "beta"> = (apiKey) => new Anthropic({ apiKey, baseURL: ANTHROPIC_API, maxRetries: 1, timeout: 15_000 })): KeyCheck {
  return async (key, model) => {
    try {
      const client = make(key);
      await client.models.retrieve(model);
      await client.beta.messages.countTokens(preflight(model) as never);
      return { ok: true };
    } catch (error) {
      return verdictOf(error, model);
    }
  };
}


/** A development desk's check: the key's form alone, and nothing sent to Anthropic. */
export const formOnlyCheck: KeyCheck = async () => ({ ok: true });

const refused = (detail: string): KeyVerdict => ({ ok: false, code: "model_key_refused", detail });

function verdictOf(error: unknown, model: string): KeyVerdict {
  if (error instanceof Anthropic.APIError && creditWhy(error.status, error.error)) return refused("Anthropic refused the key over its organization's billing. Add credit or fix billing in the Claude Console, then try again.");
  if (error instanceof Anthropic.BadRequestError) return refused("This key's organization cannot use what the desk's agents send with each request: their tools, thinking or the features they use. Check the organization's access in the Claude Console.");
  if (error instanceof Anthropic.AuthenticationError) return refused("Anthropic did not accept this key. Check that it is an active API key, or create a new one in the Claude Console.");
  if (error instanceof Anthropic.PermissionDeniedError) return refused("Anthropic accepted the key but does not let it use the API. Check the key's organization and workspace in the Claude Console.");
  if (error instanceof Anthropic.NotFoundError) return refused(`This key's organization cannot use ${model}, the model this desk runs. Use a key whose organization has it.`);
  if (error instanceof Anthropic.RateLimitError) return { ok: false, code: "model_key_unchecked", detail: "Anthropic is limiting this key's requests right now, so the desk could not check it. Try again in a minute.", retryAfter: 60 };
  return { ok: false, code: "model_key_unchecked", detail: "The desk could not reach Anthropic to check the key. Try again in a minute.", retryAfter: 60 };
}

/**
 * A model request on the client's key failed for a reason that is the client's to fix, or the client removed the key, or
 * the desk lost it and no other came: the run stops where it is instead of trying again on the same key.
 */
export class ClientKeyError extends Error {
  readonly why: "removed" | "refused" | "limited" | "missing";
  constructor(why: ClientKeyError["why"]) {
    super(KEY_STOPPED);
    this.name = "ClientKeyError";
    this.why = why;
  }
}

/** Anthropic refused a request on the client's key for load: the run waits this many seconds, off its worker. */
export class ClientKeyWait extends Error {
  readonly seconds: number;
  constructor(seconds: number) {
    super("The run waits for the model service.");
    this.name = "ClientKeyWait";
    this.seconds = seconds;
  }
}

/**
 * Takes one check of a client's key with Anthropic from the limits: a signed request's from its wallet's, an unsigned
 * one's from its network address's alone. A wallet an unsigned request only names is never charged for it, so nobody can
 * use up another wallet's checks. A key check answers whether a key works, so it is limited more tightly than quotes.
 */
export function takeKeyCheck(limits: Limiter, buckets: Pick<Limits, "keyIp" | "keyClient">, by: { wallet: string } | { address: string }, after: string) {
  const take = "wallet" in by ? limits.take(`key-client:${by.wallet.toLowerCase()}`, buckets.keyClient) : limits.take(`key-ip:${by.address}`, buckets.keyIp);
  if (!take.ok) throw new DeskError(429, "too_many_key_checks", `The desk checked model keys for this ${"wallet" in by ? "wallet" : "address"} too often in a short time. ${after} Try again in ${seconds(take.retryAfter)}.`, take.retryAfter);
}

/**
 * What a task says when its run stopped for the client's key: what any stopped run says. A task's end can be read by
 * anyone and written on a public registry, so it never says that the hire ran on the client's key, or why the key
 * could not be used; the client reads that with its own signed reads (`stopOf`).
 */
export const KEY_STOPPED = "The agent stopped before the work was finished.";

const LIMITED = Symbol("refused for load on the client's key");

/** A request on the client's key that Anthropic refused for load (429 or 529): the run waits and tries it again. */
export const limitedOnClientKey = (error: unknown): boolean => typeof error === "object" && error !== null && LIMITED in error;

/**
 * A failed request on the client's key as the run sees it. A ClientKeyError when trying again on the key cannot help:
 * Anthropic does not take it (401), does not let it do this (403, 404), or will not bill it, by the same rule as for the
 * desk's own keys (`creditWhy`). A refusal for load comes back marked, so the run waits and tries again. Anything else is
 * the error itself. None of them holds any form of the key, in its message, stack or causes.
 */
export function keyFailure(error: unknown, key: string): unknown {
  const scrub = redactor([{ name: "MODEL_KEY", value: key }]);
  for (let e = error, depth = 0; e instanceof Error && depth < 4; e = e.cause, depth++) {
    e.message = scrub(e.message) as string;
    if (e.stack) e.stack = scrub(e.stack) as string;
  }
  if (!(error instanceof Anthropic.APIError)) return error;
  if ((error.status !== undefined && [401, 403, 404].includes(error.status)) || creditWhy(error.status, error.error)) return new ClientKeyError("refused");
  if (error.status === 429 || error.status === 529) Object.defineProperty(error, LIMITED, { value: true });
  return error;
}
