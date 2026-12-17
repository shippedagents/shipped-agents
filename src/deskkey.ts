import Anthropic, { type Middleware } from "@anthropic-ai/sdk";
import { formatTime } from "./client/checks.ts";
import { plural } from "./plural.ts";

/**
 * The desk's own Anthropic API keys, in order: `SA_ANTHROPIC_API_KEY`, then those of `SA_ANTHROPIC_API_KEY_BACKUP`. Every
 * model call the desk pays for goes out on the earliest one that can be used. When Anthropic refuses that key, for
 * credit or because it no longer takes it, the call goes once more on the next, so it is answered, and metered, once.
 * A key out of credit is tried again once a day, since credit that comes by the month comes back, and new calls return to
 * it once it answers. With no key left, the desk takes no new work and its model work waits instead of failing.
 *
 * A key is named by its position alone, from 1: never by any part of it.
 */
export interface Refusal {
  /** Out of credit or over a billing limit, or a key Anthropic does not take. */
  kind: "credit" | "access";
  /** When Anthropic refused the key, and what it said, in the desk's words. */
  at: number;
  why: string;
}

export interface DeskKeyView {
  /** The position of the key new model calls go out on; null when none can be used. */
  using: number | null;
  /** Every key the desk holds, by position, with its refusal while it has one. */
  keys: { position: number; refused: Refusal | null }[];
  /** No key is left: the desk takes no new work, and work under way waits for a key. */
  out: boolean;
}

export interface KeyAlert {
  kind: "model_key_moved" | "model_key_last" | "model_keys_out" | "model_key_refused";
  key: string;
  detail: string;
  since: number;
}

/** How many keys `SA_ANTHROPIC_API_KEY_BACKUP` may hold. */
export const MAX_BACKUPS = 4;
/** How long work held for the desk's keys waits before it is tried again, in seconds. */
export const KEYS_RETRY = 30;
/** How often every key is checked against Anthropic's models endpoint, which is free, in seconds. */
const CHECK_EVERY = 600;
/** How often a key out of credit is tried again with a one-token call, in seconds. */
const RETRY_EVERY = 86_400;

/**
 * A desk model call that got no answer because of the desk's own keys: none can be used, or the one in use was refused
 * and Anthropic did not say whether it still has credit. Nothing was charged, and the work waits. An AnthropicError, so
 * the SDK's stream helpers pass it on as it is. Its message is for the operator's log alone.
 */
export class ModelKeysOut extends Anthropic.AnthropicError {
  constructor(message = "No Anthropic API key of the desk can be used, so the model call was not made. The work waits until one can.") {
    super(message);
    this.name = "ModelKeysOut";
  }
}

/** Whether an error, or one it wraps, is ModelKeysOut. */
export const keysOut = (error: unknown): boolean => {
  for (let e = error, depth = 0; e instanceof Error && depth < 4; e = e.cause, depth++) if (e instanceof ModelKeysOut) return true;
  return false;
};

const SPEND_LIMITS = new Set(["enforced_spend_limit_reached", "contract_spend_limit_reached"]);
/** Anthropic's answer to a call on an organization with no credit left, word for word. */
const LOW_CREDIT = "Your credit balance is too low to access the Anthropic API. Please go to Plans & Billing to upgrade or purchase credits.";

/**
 * Why Anthropic refused a request over the key's credit or billing, from its status and body, or null for any other
 * answer. Only what Anthropic alone writes counts: a 402, an error of type `billing_error`, a spend-limit error code, or
 * its low-credit message whole. Free text is never searched, since an error can quote what a request carried. A rate
 * limit, an overload or a bad request is not one: another key would not change it.
 */
export function creditWhy(status: number | undefined, body: unknown): string | null {
  const error = (body as { error?: { type?: unknown; message?: unknown; details?: { error_code?: unknown } | null } } | null | undefined)?.error ?? {};
  if (status === 402 || error.type === "billing_error") return "Anthropic refused it over billing";
  const code = error.details?.error_code;
  if (typeof code === "string" && SPEND_LIMITS.has(code)) return "its organization reached its spend limit";
  if (status === 400 && error.type === "invalid_request_error" && error.message === LOW_CREDIT) return "its credit balance is too low";
  return null;
}

/** `creditWhy` of a response, which it leaves whole. */
export async function creditRefusal(response: Response): Promise<string | null> {
  if (![400, 402, 403, 429].includes(response.status)) return null;
  return creditWhy(response.status, await response.clone().json().catch(() => null));
}

/** What a check of a key found: that it can be used, why not, or null when Anthropic gave no answer either way. */
type Verdict = true | Omit<Refusal, "at"> | null;

const verdictOf = (error: unknown, model: string): Verdict => {
  if (!(error instanceof Anthropic.APIError)) return null;
  const credit = creditWhy(error.status, error.error);
  if (credit) return { kind: "credit", why: credit };
  if (error.status === 401) return { kind: "access", why: "Anthropic does not accept it" };
  if (error.status === 403 || error.status === 404) return { kind: "access", why: `its organization may not use ${model}` };
  return null;
};

export function deskKeys({ primary, backups = [], model, fetch, now = () => Math.floor(Date.now() / 1000), log = () => {}, onOut = () => {} }: {
  primary: string;
  /** The keys after the primary, in the order they are used. */
  backups?: readonly string[];
  /** The desk's model: what a key is checked against, and the model of the one-token call. */
  model: string;
  /** What the clients send requests with: the platform's fetch, unless a test gives one. */
  fetch?: typeof globalThis.fetch;
  now?: () => number;
  log?: (message: string, level: "info" | "warn" | "error") => void;
  /** Every key is out: called once each time that becomes true, so the desk can stop taking work. */
  onOut?: () => void;
}) {
  const all = [primary, ...backups];
  const distinct = [...new Set(all)];
  if (distinct.length < all.length) log("SA_ANTHROPIC_API_KEY_BACKUP repeats a key the desk already has. Each key counts once.", "warn");
  if (distinct.length > MAX_BACKUPS + 1) log(`SA_ANTHROPIC_API_KEY_BACKUP holds more than ${MAX_BACKUPS} keys. The desk uses the first ${MAX_BACKUPS}.`, "warn");
  const own = <T extends object>(options: T) => ({ ...options, ...(fetch ? { fetch } : {}) });
  const keys = distinct.slice(0, MAX_BACKUPS + 1).map((value, i) => ({
    position: i + 1,
    value,
    refused: null as Refusal | null,
    /** When a key out of credit was last tried. */
    triedAt: 0,
    /** The key's own client, for the checks alone: no work of the desk goes out on it. */
    client: new Anthropic(own({ apiKey: value, maxRetries: 1, timeout: 15_000 })),
  }));
  type Key = (typeof keys)[number];
  /** A refusal of the key in use that Anthropic has neither confirmed nor taken back, while the calls wait on it. */
  let unsure: { position: number; at: number } | null = null;
  let checkedAt: number | null = null;
  const current = () => keys.find((k) => !k.refused) ?? null;
  const usable = () => keys.filter((k) => !k.refused);
  const out = () => current() === null;
  const of = keys.length === 1 ? "" : ` of ${keys.length}`;

  function refuse(key: Key, { kind, why }: Omit<Refusal, "at">) {
    if (key.refused) return;
    const was = current();
    key.refused = { kind, why, at: now() };
    key.triedAt = now();
    if (unsure?.position === key.position) unsure = null;
    const said = `model: the desk's Anthropic API key ${key.position}${of} was refused (${why})`;
    const next = current();
    if (!next) {
      log(`${said}, and no other key of the desk can be used: the desk takes no new work, and work under way waits for a key.`, "error");
      return onOut();
    }
    log(was === key ? `${said}, so its model calls now go out on key ${next.position}.` : `${said}. Its model calls go out on key ${next.position} as before.`, "warn");
  }

  function restore(key: Key) {
    if (!key.refused) return;
    key.refused = null;
    log(`model: Anthropic takes the desk's API key ${key.position}${of} again, so new model calls go out on key ${current()!.position}.`, "info");
  }

  /** Whether Anthropic still takes a key and lets it use the model. Free, and says nothing of the key's credit. */
  const taken = (key: Key): Promise<Verdict> => key.client.models.retrieve(model).then(() => true as const, (error: unknown) => verdictOf(error, model));

  /** The smallest call there is, on one key: whether it can pay for a call. */
  const pays = (key: Key, signal?: AbortSignal): Promise<Verdict> =>
    key.client.messages.create({ model, max_tokens: 1, messages: [{ role: "user", content: "." }] }, signal ? { signal } : {}).then(() => true as const, (error: unknown) => verdictOf(error, model));

  /**
   * Sends each call on the earliest key that can be used, and the caller sees the one answer that counts. A key Anthropic
   * refuses, once a call on that key alone confirms it, is marked, and the call goes once more on the next key. A refusal
   * the check takes back sends the call once more on the same key. With no key left, or no word on the one in use, the
   * call ends in ModelKeysOut, unanswered and uncharged, so the work waits. A call never moves back to a key that came
   * back while it was out.
   */
  const middleware: Middleware = async (request, next) => {
    // The SDK sends a JSON body as a string, which can go again; any other body goes once.
    const again = request.body == null || typeof request.body === "string";
    let key = current();
    let resent = false;
    for (;;) {
      if (!key) throw new ModelKeysOut();
      const on: Key = key;
      const headers = new Headers(request.headers);
      headers.delete("x-api-key");
      headers.set("authorization", `Bearer ${on.value}`);
      const response = await next({ ...request, headers });
      const credit = await creditRefusal(response);
      if (!credit && ![401, 403, 404].includes(response.status)) {
        if (response.ok && unsure?.position === on.position) unsure = null;
        return response;
      }
      // Another call may have settled it while this one was out: a key is asked about once.
      // A call sent again after a check that went through is not checked a second time.
      const verdict: Verdict = on.refused ?? (credit && resent ? true : credit ? await pays(on, request.signal ?? undefined) : await taken(on));
      // The key is fine and the request is not, such as one that names a model or a feature it may not use.
      if (verdict === true && !credit && response.status !== 401) return response;
      // A key that pays for one token and still refuses the same call for credit twice cannot pay for the desk's work:
      // it is marked, and the call goes on to the next key.
      const stubborn = verdict === true && credit !== null && resent;
      if (verdict === null || (verdict === true && !stubborn && (resent || !again))) {
        unsure ??= { position: on.position, at: now() };
        await response.body?.cancel().catch(() => {});
        throw new ModelKeysOut(`Anthropic refused the desk's API key ${on.position} and did not confirm it, so the model call was not answered. The work waits and is tried again.`);
      }
      if (verdict === true && !stubborn) resent = true;
      else {
        refuse(on, stubborn ? { kind: "credit", why: "it refused the call for credit twice, though a one-token call went through" } : (verdict as Omit<Refusal, "at">));
        if (!again && !out()) return response;
        resent = false;
        key = usable().find((k) => k.position > on.position) ?? null;
      }
      await response.body?.cancel().catch(() => {});
    }
  };

  /** Asks Anthropic about one key: for free, or with a one-token call when it ran out of credit and is due a try. */
  async function look(key: Key, due: boolean) {
    const spent = key.refused?.kind === "credit";
    if (spent && !due) return;
    const verdict = await (spent ? pays(key) : taken(key));
    if (verdict === true) restore(key);
    else if (verdict === null) {
      // No answer either way: asked again at the next check rather than a day later.
      if (spent) key.triedAt = now() - RETRY_EVERY + CHECK_EVERY;
    } else if (key.refused) {
      key.refused = { ...verdict, at: key.refused.at };
      key.triedAt = now();
    } else refuse(key, verdict);
  }

  const view = (): DeskKeyView => ({ using: current()?.position ?? null, keys: keys.map(({ position, refused }) => ({ position, refused: refused && { ...refused } })), out: out() });

  return {
    view,
    out,
    middleware,
    /**
     * Checks every key, each apart from the others: whether Anthropic takes it, at the first pass after a start and every
     * ten minutes, and whether one out of credit has some again, once a day.
     */
    async tick() {
      if (checkedAt !== null && now() - checkedAt < CHECK_EVERY) return;
      checkedAt = now();
      await Promise.all(keys.map((key) => look(key, now() - key.triedAt >= RETRY_EVERY)));
    },
    /** The desk's Anthropic client: every request it makes goes through the keys. */
    client: (maxRetries: number) => new Anthropic(own({ apiKey: primary, maxRetries, middleware: [middleware] })),

    /** Tries one key again now, as the operator asks: new calls go back to the earliest key that answers. */
    async retry(position: number): Promise<DeskKeyView> {
      const key = keys.find((k) => k.position === position);
      if (!key) throw new Error(`The desk has ${plural(keys.length, "model key")}.`);
      await look(key, true);
      return view();
    },

    /** What needs an operator: no key left, one left, calls on a later key, or a refused key. Never a key. */
    alerts(): KeyAlert[] {
      const refused = keys.filter((k): k is Key & { refused: Refusal } => k.refused !== null);
      const said = (list: typeof refused) => list.map((k) => `key ${k.position} was refused at ${formatTime(k.refused.at)} (${k.refused.why})`).join("; ");
      const since = (list: typeof refused) => Math.max(...list.map((k) => k.refused.at));
      const next = "A key out of credit is tried again once a day; ops model-key <position> tries one now.";
      const key = current();
      if (!key) return [{ kind: "model_keys_out", key: "model-keys", detail: `The desk has no Anthropic API key it can use: ${said(refused)}. It paused itself and takes no new work; work under way waits for a key without failing. Restore a key, run ops model-key with its position, then ops resume.`, since: since(refused) }];
      const alerts: KeyAlert[] = [];
      const earlier = refused.filter((k) => k.position < key.position);
      const later = refused.filter((k) => k.position > key.position);
      if (refused.length && usable().length === 1) alerts.push({ kind: "model_key_last", key: `model-key-last:${key.position}`, detail: `Only key ${key.position} of the desk's ${keys.length} Anthropic API keys can be used: ${said(refused)}. With none left the desk pauses itself. ${next}`, since: since(refused) });
      else {
        if (earlier.length) alerts.push({ kind: "model_key_moved", key: `model-key:${key.position}`, detail: `The desk's model calls go out on its Anthropic API key ${key.position}${of}: ${said(earlier)}. ${next}`, since: since(earlier) });
        for (const k of later) alerts.push({ kind: "model_key_refused", key: `model-key-refused:${k.position}`, detail: `The desk cannot move to its Anthropic API key ${k.position}${of}: ${said([k])}. Its other keys are not affected.`, since: k.refused.at });
      }
      if (unsure) alerts.push({ kind: "model_key_refused", key: "model-key-unsure", detail: `Anthropic refused a call on the desk's API key ${unsure.position}${of} at ${formatTime(unsure.at)} and has not confirmed whether the key can still be used. The work waits and is tried again every ${KEYS_RETRY} seconds. Check the key's credit in the Anthropic Console.`, since: unsure.at });
      return alerts;
    },
  };
}

export type DeskKeys = ReturnType<typeof deskKeys>;

/** The reason of the pause the desk sets itself when no key can be used: for operators alone, as every pause reason is. */
export const KEYS_OUT = "No Anthropic API key can be used. Restore one, run ops model-key with its position, then ops resume.";

/** Alerts about the desk's own keys: operators see them, the public readiness check never names them. */
export const CREDIT_ALERTS: ReadonlySet<string> = new Set<KeyAlert["kind"]>(["model_key_moved", "model_key_last", "model_keys_out", "model_key_refused"]);
