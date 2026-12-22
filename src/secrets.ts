import { linkSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { createHash, randomBytes } from "node:crypto";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import type { Hono } from "hono";
import type { Address } from "viem";
import { z } from "zod";
import { hashJson } from "@shippedcalls/sdk";
import { shred, writeAtomic, type Sealer } from "./seal.ts";
import { SECRET_NAME, SKILL_NAME } from "./skills/manifest.ts";
import { answer, bodyOf, HttpError, seatMessage, signatures, signedBody, type Verify } from "./skills/signed.ts";

export const MAX_SECRET = 4096;
export const MIN_SECRET = 8;
export const MAX_SECRETS = 50;

const AGENT = /^\d+$/;
const REFERENCE = /\{\{\s*secret\s*:\s*([^}]*?)\s*\}\}/g;
const ANY_REFERENCE = /\{\{\s*secret\b/i;
/** Headers the runtime sets itself. A request's own value for them is dropped. */
const RUNTIME_HEADERS = new Set(["host", "content-length", "transfer-encoding", "connection", "keep-alive", "upgrade", "te", "trailer", "expect", "payment-signature", "x-payment", "x-payment-response", "payment-response"]);
/** Credentials go out only from a secret, never as text the model wrote. */
const CREDENTIAL_HEADERS = new Set(["authorization", "proxy-authorization", "cookie"]);
const MAX_HEADER_BYTES = 16 * 1024;

export class SecretError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

export interface SecretInfo {
  /** The skill the secret is stored for. Only a request made under that skill can send it. */
  skill: string;
  name: string;
  createdAt: number;
  updatedAt: number;
  /**
   * Its sealed file does not open, so nothing can send it until the client stores it again. Both times are the file's
   * last modification time.
   */
  unreadable?: true;
}

interface Stored {
  value: string;
  createdAt: number;
  updatedAt: number;
}

export function secretNameProblem(name: string): string | null {
  return SECRET_NAME.test(name) ? null : "A secret's name is capital letters, digits and underscores, starts with a letter and is at most 64 characters, such as ACME_API_KEY.";
}

export function secretValueProblem(value: string): string | null {
  const bytes = Buffer.byteLength(value);
  if (bytes < MIN_SECRET) return `A secret is at least ${MIN_SECRET} characters.`;
  if (bytes > MAX_SECRET) return `A secret is at most ${MAX_SECRET / 1024} KB.`;
  if (!/^[\x21-\x7e]([\x20-\x7e]*[\x21-\x7e])?$/.test(value)) return "A secret is printable ASCII on one line, with no spaces at either end, as an API key is.";
  return null;
}

const skillProblem = (skill: string) => (SKILL_NAME.test(skill) && skill.length <= 64 ? null : `${JSON.stringify(skill)} is not a skill name.`);

/**
 * Sealed secrets per seat and skill: `<dataDir>/secrets/<agentId>/<skill>/<NAME>.sealed`. Each is sealed under the
 * enclave key with its seat, skill and name bound in, so a file copied anywhere else does not open. A secret belongs
 * to one skill: a catalog skill that lists a name another skill uses still finds nothing under its own name.
 * Listing returns names and times only.
 */
export function vault(dataDir: string, sealer: Sealer, { now = () => Math.floor(Date.now() / 1000) }: { now?: () => number } = {}) {
  const dirOf = (parts: string[], create: boolean): string | null => {
    let dir = dataDir;
    for (const part of ["secrets", ...parts]) {
      dir = join(dir, part);
      const stat = lstatSync(dir, { throwIfNoEntry: false });
      if (!stat && !create) return null;
      if (!stat) mkdirSync(dir, { recursive: true, mode: 0o700 });
      else if (!stat.isDirectory()) throw new SecretError("bad_seat", `The seat's ${part} folder is a link or a file.`);
    }
    return dir;
  };
  const check = (agentId: string, skill?: string, name?: string) => {
    if (!AGENT.test(agentId)) throw new SecretError("bad_seat", `Agent id ${JSON.stringify(agentId)} is not a number.`);
    const problem = (skill !== undefined && skillProblem(skill)) || (name !== undefined && secretNameProblem(name));
    if (problem) throw new SecretError("bad_name", problem);
  };
  const label = (agentId: string, skill: string, name: string) => `secret:${agentId}:${skill}:${name}`;
  const fileOf = (dir: string, name: string) => {
    const path = join(dir, `${name}.sealed`);
    const stat = lstatSync(path, { throwIfNoEntry: false });
    if (stat && !stat.isFile()) throw new SecretError("bad_seat", `The file for ${name} is a link or a folder.`);
    return { path, stat };
  };
  const namesIn = (dir: string | null) => (dir ? readdirSync(dir).filter((f) => f.endsWith(".sealed")).map((f) => f.slice(0, -7)).filter((n) => SECRET_NAME.test(n)).sort() : []);
  const skillsIn = (dir: string | null) => (dir ? readdirSync(dir).filter((f) => !skillProblem(f) && lstatSync(join(dir, f)).isDirectory()).sort() : []);
  /** The stored secret, null when there is none, or "unreadable" when its file does not open: cut short, or sealed under another key. */
  const open = (agentId: string, skill: string, dir: string, name: string): Stored | "unreadable" | null => {
    const { path, stat } = fileOf(dir, name);
    if (!stat) return null;
    const sealed = readFileSync(path);
    try {
      return JSON.parse(sealer.open(sealed, label(agentId, skill, name)).toString("utf8")) as Stored;
    } catch {
      return "unreadable";
    }
  };
  const count = (agentId: string) => skillsIn(dirOf([agentId], false)).reduce((n, skill) => n + namesIn(dirOf([agentId, skill], false)).length, 0);

  return {
    put(agentId: string, skill: string, name: string, value: string): SecretInfo {
      check(agentId, skill, name);
      const problem = secretValueProblem(value);
      if (problem) throw new SecretError("bad_value", problem);
      const dir = dirOf([agentId, skill], true)!;
      const before = open(agentId, skill, dir, name);
      if (!before && count(agentId) >= MAX_SECRETS) throw new SecretError("too_many", `A seat keeps at most ${MAX_SECRETS} secrets. Delete one first.`);
      const at = now();
      const stored: Stored = { value, createdAt: before && before !== "unreadable" ? before.createdAt : at, updatedAt: at };
      const { path } = fileOf(dir, name);
      // The old file is replaced in one rename, so a crash leaves the old value or the new one. A second name keeps
      // the old bytes reachable until then, to be overwritten once nothing needs them.
      const old = before ? `${path}.${randomBytes(6).toString("hex")}.tmp` : null;
      if (old) linkSync(path, old);
      writeAtomic(path, sealer.seal(Buffer.from(JSON.stringify(stored)), label(agentId, skill, name)));
      if (old) shred(old);
      return { skill, name, createdAt: stored.createdAt, updatedAt: stored.updatedAt };
    },

    /** Every stored secret. One whose file does not open is listed as unreadable rather than stopping the list. */
    list(agentId: string): SecretInfo[] {
      check(agentId);
      return skillsIn(dirOf([agentId], false)).flatMap((skill) => {
        const dir = dirOf([agentId, skill], false)!;
        return namesIn(dir).flatMap((name): SecretInfo[] => {
          const stored = open(agentId, skill, dir, name);
          if (stored === "unreadable") {
            const at = Math.floor(fileOf(dir, name).stat!.mtimeMs / 1000);
            return [{ skill, name, createdAt: at, updatedAt: at, unreadable: true }];
          }
          return stored ? [{ skill, name, createdAt: stored.createdAt, updatedAt: stored.updatedAt }] : [];
        });
      });
    },

    /** Names stored for one skill. */
    names(agentId: string, skill: string): string[] {
      check(agentId, skill);
      return namesIn(dirOf([agentId, skill], false));
    },

    /** Identify a sealed write, including a replacement in the same second, without making a digest of a plaintext key. */
    revision(agentId: string, skill: string, name: string): string | null {
      check(agentId, skill, name);
      const dir = dirOf([agentId, skill], false);
      if (!dir) return null;
      const { path, stat } = fileOf(dir, name);
      return stat ? createHash("sha256").update(readFileSync(path)).digest("hex") : null;
    },

    /** The value, for the runtime's header injection and MCP tokens only. Never return it to the model or a client. */
    reveal(agentId: string, skill: string, name: string): string | null {
      if (!AGENT.test(agentId) || skillProblem(skill) || secretNameProblem(name)) return null;
      const dir = dirOf([agentId, skill], false);
      const stored = dir ? open(agentId, skill, dir, name) : null;
      if (stored === "unreadable") throw new SecretError("secret_unreadable", `The stored ${name} for ${skill} cannot be opened, so the client has to store it again. Report it as stuck.`);
      return stored?.value ?? null;
    },

    remove(agentId: string, skill: string, name: string): boolean {
      check(agentId, skill, name);
      const dir = dirOf([agentId, skill], false);
      if (!dir) return false;
      const { path, stat } = fileOf(dir, name);
      if (!stat) return false;
      shred(path);
      return true;
    },

    /** Wipes every secret of the seat, for a seat that is released. Returns how many there were. */
    wipeSeat(agentId: string): number {
      check(agentId);
      const root = dirOf([agentId], false);
      if (!root) return 0;
      let wiped = 0;
      for (const skill of readdirSync(root)) {
        const dir = join(root, skill);
        if (!lstatSync(dir).isDirectory()) continue;
        for (const file of readdirSync(dir)) {
          if (!lstatSync(join(dir, file)).isFile()) continue;
          shred(join(dir, file));
          if (file.endsWith(".sealed")) wiped++;
        }
      }
      rmSync(root, { recursive: true, force: true });
      return wiped;
    },
  };
}

export type Vault = ReturnType<typeof vault>;

/** What a secret may be used under: the skill named on the request, with the hosts and secrets its manifest declares. */
export interface SecretScope {
  name: string;
  hosts: readonly string[];
  secrets: readonly string[];
}

export interface Outbound {
  url: string | URL;
  headers?: Record<string, string>;
  body?: string | null;
}

export interface Injected {
  headers: Record<string, string>;
  /** Secret names placed in the headers. */
  used: string[];
  /** Header names dropped: the runtime sets them itself, or they carried a credential the model wrote. */
  dropped: string[];
  /** What to scrub from the response, errors and the transcript. */
  redact: (value: unknown) => unknown;
}

const hasReference = (text: string) => ANY_REFERENCE.test(text) || ANY_REFERENCE.test(safeDecode(text));
const safeDecode = (text: string) => {
  try {
    return decodeURIComponent(text);
  } catch {
    return text;
  }
};

/**
 * Fills `{{secret:NAME}}` references in an outbound request's header values. A reference anywhere else (the URL, the
 * body, a header name) is refused, as is one toward a host the skill does not declare, one the skill does not list,
 * and one made without naming a skill. Errors name secrets, never their values.
 *
 * The request must then be sent with `redirect: "manual"`: a followed redirect would carry the header to wherever the
 * server points. Everything that comes back (body, headers, the redirect location, error messages) goes through
 * `redact` before the model or the transcript sees it.
 */
export function injectSecrets(request: Outbound, skill: SecretScope | null, lookup: (skill: string, name: string) => string | null): Injected {
  const url = typeof request.url === "string" ? request.url : request.url.href;
  if (hasReference(url)) throw new SecretError("secret_in_url", "A secret never goes in a URL. Put {{secret:NAME}} in a header value, such as authorization.");
  if (request.body && hasReference(request.body)) throw new SecretError("secret_in_body", "A secret never goes in a request body. Put {{secret:NAME}} in a header value, such as authorization.");

  const headers: Record<string, string> = {};
  const used: string[] = [];
  const dropped: string[] = [];
  const values: { name: string; value: string }[] = [];
  let bytes = 0;
  for (const [rawName, rawValue] of Object.entries(request.headers ?? {})) {
    const name = rawName.toLowerCase();
    if (hasReference(rawName)) throw new SecretError("secret_in_header_name", "A secret goes in a header's value, not its name.");
    if (/[\r\n\0]/.test(rawName) || /[\r\n\0]/.test(rawValue)) throw new SecretError("bad_header", `The ${rawName} header has a line break in it.`);
    if (RUNTIME_HEADERS.has(name)) {
      dropped.push(name);
      continue;
    }
    const refs = [...rawValue.matchAll(REFERENCE)].map((m) => m[1]!);
    if (refs.length === 0) {
      if (ANY_REFERENCE.test(rawValue)) throw new SecretError("bad_reference", `The ${rawName} header has a secret reference that is not written {{secret:NAME}}.`);
      if (CREDENTIAL_HEADERS.has(name)) {
        dropped.push(name);
        continue;
      }
      headers[name] = rawValue;
      bytes += name.length + rawValue.length;
      continue;
    }
    if (ANY_REFERENCE.test(rawValue.replace(REFERENCE, ""))) throw new SecretError("bad_reference", `The ${rawName} header has a secret reference that is not written {{secret:NAME}}.`);
    if (!skill) throw new SecretError("secret_needs_skill", `Set skill to the skill that lists ${refs[0]}, so the runtime knows where the secret may go.`);
    const target = new URL(url);
    if (target.protocol !== "https:" || target.port !== "" || target.username || target.password) throw new SecretError("secret_wrong_host", "Secrets go only over https, to a skill's host on the standard port.");
    if (!skill.hosts.includes(target.hostname.toLowerCase())) {
      throw new SecretError("secret_wrong_host", `Secrets of ${skill.name} go only to its hosts (${skill.hosts.join(", ") || "none"}), and this request is for ${target.hostname}.`);
    }
    let value = rawValue;
    for (const ref of new Set(refs)) {
      if (!SECRET_NAME.test(ref)) throw new SecretError("bad_reference", `${JSON.stringify(ref)} is not a secret name.`);
      if (!skill.secrets.includes(ref)) throw new SecretError("secret_not_declared", `${skill.name} does not list ${ref} under secrets, so it cannot send it.`);
      const secret = lookup(skill.name, ref);
      if (secret === null) throw new SecretError("secret_missing", `The client has not stored ${ref} for ${skill.name} yet. Report it as stuck.`);
      value = value.replace(new RegExp(`\\{\\{\\s*secret\\s*:\\s*${ref}\\s*\\}\\}`, "g"), () => secret);
      used.push(ref);
      values.push({ name: ref, value: secret });
    }
    headers[name] = value;
    bytes += name.length + value.length;
  }
  if (bytes > MAX_HEADER_BYTES) throw new SecretError("headers_too_large", `Headers are at most ${MAX_HEADER_BYTES / 1024} KB in all.`);
  return { headers, used: [...new Set(used)], dropped, redact: redactor(values) };
}

const escapeRegExp = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** The forms a value takes when a server echoes it back: as sent, URL-encoded, JSON-escaped and base64. */
function forms(value: string): string[] {
  const b64 = Buffer.from(value).toString("base64");
  return [...new Set([value, encodeURIComponent(value), JSON.stringify(value).slice(1, -1), b64, b64.replace(/=+$/, ""), Buffer.from(value).toString("base64url")])].filter((f) => f.length >= MIN_SECRET);
}

/**
 * Replaces every known secret value, in each of its common encodings, with `[secret:NAME]`, in strings and in any
 * strings inside arrays and objects. Longer values are replaced first, so one secret inside another is still caught.
 */
export function redactor(secrets: Iterable<{ name: string; value: string }>): (value: unknown) => unknown {
  const pairs = [...secrets].flatMap(({ name, value }) => forms(value).map((form) => ({ name, form })));
  if (pairs.length === 0) return (value) => value;
  pairs.sort((a, b) => b.form.length - a.form.length);
  const pattern = new RegExp(pairs.map((p) => escapeRegExp(p.form)).join("|"), "g");
  const lookup = new Map(pairs.map((p) => [p.form, p.name]));
  const scrub = (text: string) => text.replace(pattern, (match) => `[secret:${lookup.get(match)}]`);
  const walk = (value: unknown): unknown => {
    if (typeof value === "string") return scrub(value);
    if (Array.isArray(value)) return value.map(walk);
    if (value instanceof Error) return new Error(scrub(value.message));
    if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([k, v]) => [scrub(k), walk(v)]));
    return value;
  };
  return walk;
}

export interface SecretsRoutes {
  vault: Vault;
  db: DatabaseSync;
  /** The desk's public address, which every action names. */
  desk: string;
  /** The wallet that holds the seat now. Throw an error with status and code when nobody does. */
  seatClient: (agentId: string) => Promise<Address>;
  verify?: Verify;
  now?: () => number;
}

/**
 * The client's routes, each signed by the seat's client (EIP-191, the seat message scheme):
 * - `PUT /v1/seats/:agentId/secrets/:skill/:name` `{ value, at, signature }`, signed over
 *   `hashJson({ action: "secret.put", skill, name, value })`
 * - `POST /v1/seats/:agentId/secrets/:skill/:name/delete` `{ at, signature }` over `hashJson({ action: "secret.delete", skill, name })`
 * - `POST /v1/seats/:agentId/secrets/list` `{ at, signature }` over `hashJson({ action: "secret.list" })`
 */
export function mountSecrets(app: Hono, { vault: store, db, desk, seatClient, verify, now }: SecretsRoutes) {
  const signed = signatures(db, { verify, now });
  const authorize = async (agentId: string, body: unknown, action: Record<string, unknown>, extra: z.ZodRawShape = {}) => {
    const parsed = signedBody.extend(extra).safeParse(body);
    if (!parsed.success) throw new HttpError(400, "bad_request", `Send { ${[...Object.keys(extra), "at", "signature"].join(", ")} }.`);
    if (!AGENT.test(agentId)) throw new HttpError(404, "no_seat", "No seat has that id.");
    const client = await seatClient(agentId);
    const data = parsed.data as Record<string, unknown> & { at: number; signature: string };
    await signed.check(client, seatMessage(agentId, desk, data.at, hashJson({ ...action, ...Object.fromEntries(Object.keys(extra).map((k) => [k, data[k]])) })), data.at, data.signature);
    return data;
  };
  const named = (skill: string, name: string) => {
    const problem = skillProblem(skill) ?? secretNameProblem(name);
    if (problem) throw new HttpError(400, "bad_name", problem);
  };
  const guard = (error: unknown) => (error instanceof SecretError ? new HttpError(error.code === "too_many" ? 409 : 400, error.code, error.message) : error);

  app.put("/v1/seats/:agentId/secrets/:skill/:name", async (c) => {
    try {
      const { agentId, skill, name } = c.req.param();
      named(skill, name);
      const body = await authorize(agentId, await bodyOf(c), { action: "secret.put", skill, name }, { value: z.string().max(MAX_SECRET * 2) });
      return c.json({ secret: store.put(agentId, skill, name, body.value as string) }, 201);
    } catch (error) {
      return answer(c, guard(error));
    }
  });

  app.post("/v1/seats/:agentId/secrets/list", async (c) => {
    try {
      const { agentId } = c.req.param();
      await authorize(agentId, await bodyOf(c), { action: "secret.list" });
      return c.json({ secrets: store.list(agentId) });
    } catch (error) {
      return answer(c, guard(error));
    }
  });

  app.post("/v1/seats/:agentId/secrets/:skill/:name/delete", async (c) => {
    try {
      const { agentId, skill, name } = c.req.param();
      named(skill, name);
      await authorize(agentId, await bodyOf(c), { action: "secret.delete", skill, name });
      if (!store.remove(agentId, skill, name)) throw new HttpError(404, "not_found", `This seat has no secret ${name} for ${skill}.`);
      return c.json({ deleted: { skill, name } });
    } catch (error) {
      return answer(c, guard(error));
    }
  });
}
