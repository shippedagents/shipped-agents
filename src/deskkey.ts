import Anthropic, { type APIRequest, type Middleware, type MiddlewareNext } from "@anthropic-ai/sdk";
import { formatTime } from "./client/checks.ts";

/**
 * The desk's own Anthropic API keys: `SA_ANTHROPIC_API_KEY`, and `SA_ANTHROPIC_API_KEY_BACKUP` for when its credit runs
 * out. Every model call the desk pays for goes out on the key in use. When Anthropic refuses one for credit or billing,
 * that key is out: the desk moves to the other and sends the same call once more on it, so the call is answered, and
 * metered, once. It stays there until a restart or `ops model-key`. With no key left, the desk takes no new work and
 * its model work waits instead of failing.
 */
export type KeyName = "primary" | "backup";

export interface Spent {
  /** When Anthropic refused the key, and what it said, in the desk's words. */
  at: number;
  why: string;
}

export interface DeskKeyView {
  /** The key the desk's model calls go out on. */
  using: KeyName;
  /** Whether a backup key is set. */
  backup: boolean;
  /** Keys Anthropic refused for credit or billing since the start or the operator's last `ops model-key`. */
  spent: Record<KeyName, Spent | null>;
  /** No key is left: the desk takes no new work, and work under way waits for a key. */
  out: boolean;
}

/**
 * A desk model call that was not sent, or refused unanswered, because every key the desk has is out of credit: nothing
 * was charged. An AnthropicError, so the SDK's stream helpers pass it on as it is.
 */
export class ModelKeysOut extends Anthropic.AnthropicError {
  constructor() {
    super("The desk's Anthropic API keys are out of credit, so the model call was not made. The work waits until an operator restores a key.");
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
 * Why Anthropic refused a request over the key's credit or billing, or null for any other answer. Only what Anthropic
 * alone writes counts: a 402, an error of type `billing_error`, a spend-limit error code, or its low-credit message
 * whole. Free text is never searched, since an error can quote what a request carried. A rate limit, an overload or a
 * bad request is not one: another key would not change it.
 */
export async function creditRefusal(response: Response): Promise<string | null> {
  if (![400, 402, 403, 429].includes(response.status)) return null;
  const body = (await response.clone().json().catch(() => null)) as { error?: { type?: unknown; message?: unknown; details?: { error_code?: unknown } | null } } | null;
  const error = body?.error ?? {};
  if (response.status === 402 || error.type === "billing_error") return "Anthropic refused it over billing";
  const code = error.details?.error_code;
  if (typeof code === "string" && SPEND_LIMITS.has(code)) return "its organization reached its spend limit";
  if (response.status === 400 && error.type === "invalid_request_error" && error.message === LOW_CREDIT) return "its credit balance is too low";
  return null;
}

export function deskKeys({ primary, backup = null, model, fetch, now = () => Math.floor(Date.now() / 1000), log = () => {}, onOut = () => {} }: {
  primary: string;
  backup?: string | null;
  /** The model of the one-token call that confirms a refusal. */
  model: string;
  /** What the clients send requests with: the platform's fetch, unless a test gives one. */
  fetch?: typeof globalThis.fetch;
  now?: () => number;
  log?: (message: string, level: "info" | "warn" | "error") => void;
  /** Every key is out: called once each time that becomes true, so the desk can stop taking work. */
  onOut?: () => void;
}) {
  const values: Record<KeyName, string | null> = { primary, backup: backup && backup !== primary ? backup : null };
  if (backup && backup === primary) log("SA_ANTHROPIC_API_KEY_BACKUP is the same key as SA_ANTHROPIC_API_KEY, so the desk has no backup key.", "warn");
  let using: KeyName = "primary";
  const spent: Record<KeyName, Spent | null> = { primary: null, backup: null };
  const other = (name: KeyName): KeyName => (name === "primary" ? "backup" : "primary");
  const usable = (name: KeyName) => values[name] !== null && spent[name] === null;
  const out = () => !usable("primary") && !usable("backup");

  /** The key in use if it can take the call, the other one otherwise; none this call has already tried. */
  const pick = (tried: ReadonlySet<KeyName>): KeyName | null => [using, other(using)].find((name) => usable(name) && !tried.has(name)) ?? null;

  function spend(name: KeyName, why: string) {
    if (spent[name]) return;
    spent[name] = { at: now(), why };
    if (using === name && usable(other(name))) {
      using = other(name);
      log(`model: the desk's ${name} Anthropic API key was refused (${why}), so its model calls now go out on the ${using} key until ops model-key or a restart.`, "warn");
      return;
    }
    log(`model: the desk's ${name} Anthropic API key was refused (${why}), and no other key of the desk has credit: the desk takes no new work, and work under way waits for a key.`, "error");
    if (out()) onOut();
  }

  /**
   * The smallest call there is, once, on the key just refused: only a second refusal for credit or billing marks it
   * spent, so no one request can move the desk off a key that works. The SDK's own headers go with it unchanged.
   */
  async function confirmed(name: KeyName, request: APIRequest, next: MiddlewareNext): Promise<string | null> {
    const headers = new Headers(request.headers);
    for (const header of ["x-api-key", "anthropic-beta", "content-length", "idempotency-key"]) headers.delete(header);
    headers.set("authorization", `Bearer ${values[name]}`);
    headers.set("content-type", "application/json");
    headers.set("accept", "application/json");
    const body = JSON.stringify({ model, max_tokens: 1, messages: [{ role: "user", content: "." }] });
    const probe = await next({ url: new URL("/v1/messages", request.url).toString(), method: "POST", headers, body, ...(request.signal ? { signal: request.signal } : {}) }).catch(() => null);
    if (!probe) return null;
    const why = await creditRefusal(probe);
    await probe.body?.cancel().catch(() => {});
    return why;
  }

  /**
   * Sends each call on the key in use. A call refused for credit goes once more on the other key, if it has any left,
   * and the caller sees that answer alone; with no key left it ends in ModelKeysOut, before or after sending.
   */
  const middleware: Middleware = async (request, next) => {
    // The SDK sends a JSON body as a string, which can go again; any other body goes once.
    const again = request.body == null || typeof request.body === "string";
    const tried = new Set<KeyName>();
    for (;;) {
      const name = pick(tried);
      if (!name) throw new ModelKeysOut();
      tried.add(name);
      const headers = new Headers(request.headers);
      headers.delete("x-api-key");
      headers.set("authorization", `Bearer ${values[name]}`);
      const response = await next({ ...request, headers });
      if (!(await creditRefusal(response))) return response;
      const why = await confirmed(name, request, next);
      if (!why) return response;
      spend(name, why);
      if (!again && !out()) return response;
      await response.body?.cancel().catch(() => {});
    }
  };

  const view = (): DeskKeyView => ({ using, backup: values.backup !== null, spent: { ...spent }, out: out() });

  return {
    view,
    out,
    middleware,
    /** The desk's Anthropic client: every request it makes goes through the keys. */
    client: (maxRetries: number) => new Anthropic({ apiKey: primary, maxRetries, middleware: [middleware], ...(fetch ? { fetch } : {}) }),

    /** The operator says a key has credit again: the desk's calls go out on it from now on. */
    use(name: KeyName): DeskKeyView {
      if (values[name] === null) throw new Error("The desk has no backup key: set SA_ANTHROPIC_API_KEY_BACKUP in the release's encrypted variables.");
      const was = { using, spent: spent[name] };
      spent[name] = null;
      using = name;
      log(`model: an operator put the desk's model calls on its ${name} Anthropic API key${was.spent ? `, which was refused at ${formatTime(was.spent.at)}` : ""}.`, "info");
      return view();
    },

    /** What needs an operator: the desk on its backup key, or out of keys. Never a key. */
    alerts(): { kind: "model_key_backup" | "model_keys_out"; key: string; detail: string; since: number }[] {
      const refused = (name: KeyName) => `its ${name} key was refused at ${formatTime(spent[name]!.at)} (${spent[name]!.why})`;
      if (out()) {
        const said = (["primary", "backup"] as const).filter((name) => spent[name]).map(refused).join(", and ");
        const since = Math.max(...(["primary", "backup"] as const).map((name) => spent[name]?.at ?? 0));
        const restore = values.backup ? "ops model-key primary or ops model-key backup" : "ops model-key primary";
        return [{ kind: "model_keys_out", key: "model-keys", detail: `The desk has no Anthropic API key with credit: ${said}${values.backup ? "" : ", and no backup key is set"}. It paused itself and takes no new work; work under way waits for a key without failing. Add credit, run ${restore}, then ops resume.`, since }];
      }
      if (using === "backup" && spent.primary) {
        return [{ kind: "model_key_backup", key: "model-keys", detail: `The desk's model calls go out on its backup Anthropic API key: ${refused("primary")}. Add credit to the primary key's organization, then run ops model-key primary, or leave the desk on the backup.`, since: spent.primary.at }];
      }
      return [];
    },
  };
}

export type DeskKeys = ReturnType<typeof deskKeys>;

/** The reason of the pause the desk sets itself when no key has credit: for operators alone, as every pause reason is. */
export const KEYS_OUT = "No Anthropic API key has credit. Add credit, run ops model-key primary or backup, then ops resume.";

/** Alerts about the desk's credit: operators see them, the public readiness check never names them. */
export const CREDIT_ALERTS: ReadonlySet<string> = new Set(["model_key_backup", "model_keys_out"]);
