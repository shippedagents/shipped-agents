import type { DatabaseSync } from "node:sqlite";
import { domainSeparator, getAddress, hashTypedData, hexToBytes, keccak256, stringToBytes, isAddress, isAddressEqual, parseSignature, recoverAddress, signatureToCompactSignature, type Address, type Hex, type PrivateKeyAccount, type TypedDataDefinition } from "viem";
import { z } from "zod";
import type { Note } from "../log.ts";
import { PolicyError } from "../policy.ts";
import { privateHire, type Terms } from "../quote.ts";
import type { TaskRow } from "../store.ts";
import { ToolError, type ToolSpec } from "../tools.ts";
import { describePinned, integerBounds, type FieldRule, type SigningPin } from "./settings.ts";

/**
 * The pinned message an agent signs in a private job one of its named payers commissioned. The model gives the message
 * alone; the desk checks every field against the setting's rules, records the digest, and hands back a placeholder.
 * The signature is made only as a request carrying that placeholder leaves for a host the setting names, and it is
 * taken out of anything that comes back, so neither the model, the record nor a report ever holds it. Signing is
 * deterministic (RFC 6979), so the digest recorded is all the desk keeps: the same digest signs to the same signature.
 */

const SCHEMA = `
create table if not exists pinned_signed (
  agent_id text not null, digest text not null, task_id text not null, week text not null,
  primary_type text not null, fresh text not null, at integer not null,
  primary key (agent_id, digest)
);
create index if not exists pinned_signed_week on pinned_signed(agent_id, week);
`;

export interface SignedRow {
  agent_id: string;
  digest: Hex;
  task_id: string;
  week: string;
  primary_type: string;
  fresh: string;
  at: number;
}

const PLACEHOLDER = /\{\{signature:(0x[0-9a-fA-F]{64})\}\}/g;
export const placeholder = (digest: Hex) => `{{signature:${digest}}}`;

/** The Monday 00:00 UTC that starts the week of `seconds`, as YYYY-MM-DD. */
export function utcWeek(seconds: number): string {
  const day = new Date(seconds * 1000);
  day.setUTCDate(day.getUTCDate() - ((day.getUTCDay() + 6) % 7));
  return day.toISOString().slice(0, 10);
}

/**
 * The pinned message for this run's task, or null: a private job, not a part, hired and funded by a named payer, worked
 * by the pinned wallet, whose signed terms name that wallet as the signer of exactly this message.
 */
export function pinnedFor(pins: readonly SigningPin[], { task, terms, agentId, wallet, part }: { task: Pick<TaskRow, "product" | "client" | "funded_at" | "agent_id">; terms: Terms; agentId: string; wallet: Address; part: boolean }): SigningPin | null {
  const pin = pins.find((p) => p.agentId === agentId);
  if (!pin || part || !isAddressEqual(pin.wallet, wallet)) return null;
  if (task.product !== "job" || terms.product !== "job" || !privateHire(terms) || terms.parts?.length || terms.subagents || task.funded_at === null) return null;
  if (task.agent_id !== agentId || terms.agentId !== agentId || !isAddressEqual(terms.agentWallet, wallet)) return null;
  if (!isAddressEqual(task.client as Address, terms.client)) return null;
  // The client signed for exactly this: the terms name the wallet, the domain, the type, the weekly limit and the skill
  // that sends the signature, or no skill where the pin names none.
  const signs = terms.signs;
  if (!signs || !isAddressEqual(signs.signer, wallet) || signs.perWeek !== pin.perWeek || signs.domain.toLowerCase() !== domainSeparator({ domain: pin.domain }).toLowerCase() || signs.type.toLowerCase() !== keccak256(stringToBytes(pin.encodeType)).toLowerCase()) return null;
  if (signs.skillHash?.toLowerCase() !== pin.skill?.hash) return null;
  return pin.payers.some((p) => isAddressEqual(p, terms.client)) ? pin : null;
}

/**
 * The hosts each skill may reach in this task. A skill a pinned message names by its hash reaches the hosts the setting
 * declares for it in a job that carries that message, and none anywhere else.
 */
/**
 * The MCP servers a task may use. Their answers reach the model before the desk reads them, so nothing in them can be
 * taken out: a task that signs a pinned message uses none, and no task uses those of a skill a pinned message names.
 */
export function openServers<C extends { skill: string }>(servers: readonly C[], skills: readonly { name: string; hash?: string }[], pins: readonly SigningPin[], pinned: SigningPin | null): C[] {
  if (pinned) return [];
  const closed = closedSkills(skills, pins, null);
  return servers.filter((c) => !closed.has(c.skill));
}

/** The skills, by name, a pinned message names that this task may not reach out with: its MCP servers stay closed. */
export function closedSkills(skills: readonly { name: string; hash?: string }[], pins: readonly SigningPin[], pinned: SigningPin | null): Set<string> {
  const owned = (hash?: string) => pins.some((p) => p.skill && hash?.toLowerCase() === p.skill.hash);
  const granted = (hash?: string) => pinned?.skill !== undefined && hash?.toLowerCase() === pinned.skill.hash;
  return new Set(skills.filter((s) => owned(s.hash) && !granted(s.hash)).map((s) => s.name));
}

export function pinnedHosts<S extends { hash?: string; hosts: readonly string[] }>(skills: readonly S[], pins: readonly SigningPin[], pinned: SigningPin | null): S[] {
  return skills.map((skill) => {
    const owned = pins.some((p) => p.skill && skill.hash?.toLowerCase() === p.skill.hash);
    if (!owned) return skill;
    return { ...skill, hosts: pinned?.skill && skill.hash?.toLowerCase() === pinned.skill.hash ? pinned.skill.hosts : [] };
  });
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const bad = (message: string): never => {
  throw new ToolError("bad_message", `${message} Nothing was signed.`);
};

function integer(type: string, value: unknown, shown: string): bigint {
  let n: bigint;
  if (typeof value === "number" && Number.isSafeInteger(value)) n = BigInt(value);
  else if (typeof value === "string" && /^(0|-?[1-9][0-9]*)$/.test(value)) n = BigInt(value);
  else return bad(`${shown} is a whole number, or a decimal string for one past 2^53.`);
  const [least, most] = integerBounds(type);
  if (n < least || n > most) bad(`${shown} is outside ${type}.`);
  return n;
}

/**
 * The message as it is hashed, after every field is checked against its type and rule, with what its fresh fields hold.
 * Any field missing, added, of the wrong type or outside its rule refuses the whole message. Without `clock`, the fields
 * held to the desk's clock are checked for their type alone: a message already recorded is found again after its time.
 */
export function checkMessage(pin: SigningPin, message: unknown, now: number, { clock = true } = {}): { message: Record<string, unknown>; fresh: Record<string, string> } {
  const rules = new Map(pin.fields.map((f) => [f.path, f.rule]));
  const fresh: Record<string, string> = {};
  const seen = new Map<string, Set<string>>();
  const distinct = (path: string, shown: string, key: string) => {
    const set = seen.get(path) ?? new Set<string>();
    if (set.has(key)) bad(`${shown} repeats a value another item has. Each item's ${path.split(".").at(-1)} is different.`);
    set.add(key);
    seen.set(path, set);
  };

  const leaf = (type: string, value: unknown, path: string, shown: string): unknown => {
    const rule = rules.get(path)!;
    switch (rule.kind) {
      case "signer":
      case "oneOf": {
        if (typeof value !== "string" || !isAddress(value, { strict: false })) return bad(`${shown} is an address, 0x and 40 hex characters.`);
        const allowed = rule.kind === "signer" ? [pin.wallet] : rule.addresses;
        if (!allowed.some((a) => isAddressEqual(a, getAddress(value)))) bad(`${shown} is ${rule.kind === "signer" ? `your own wallet, ${pin.wallet}` : `one of ${allowed.join(", ")}`}.`);
        return value.toLowerCase();
      }
      case "bool":
        return typeof value === "boolean" ? value : bad(`${shown} is true or false.`);
      case "length": {
        if (typeof value !== "string" || !value.isWellFormed()) return bad(`${shown} is text.`);
        const chars = [...value].length;
        if (chars < rule.min || chars > rule.max) bad(`${shown} is ${rule.min} to ${rule.max} characters, and this is ${chars}.`);
        if (rule.distinct) distinct(path, shown, value);
        return value;
      }
      case "utcWeek":
        if (typeof value !== "string") return bad(`${shown} is text.`);
        return value === utcWeek(now) || !clock ? value : bad(`${shown} is ${utcWeek(now)}, the Monday that starts this UTC week.`);
      case "range": {
        const n = integer(type, value, shown);
        if (n < rule.min || n > rule.max) bad(`${shown} is from ${rule.min} to ${rule.max}.`);
        if (rule.distinct) distinct(path, shown, n.toString());
        return n;
      }
      case "now": {
        const n = integer(type, value, shown);
        if (clock && (n < BigInt(now - rule.within) || n > BigInt(now + rule.within))) bad(`${shown} is the current unix time, ${now}, within ${rule.within} seconds.`);
        return n;
      }
      case "fresh": {
        const n = integer(type, value, shown);
        fresh[path] = n.toString();
        return n;
      }
      default:
        return bad(`${shown} has no rule.`);
    }
  };

  const field = (type: string, value: unknown, path: string, shown: string): unknown => {
    if (type.endsWith("[]")) {
      const rule = rules.get(path) as Extract<FieldRule, { kind: "items" }>;
      if (!Array.isArray(value)) return bad(`${shown} is a list.`);
      if (value.length < rule.min || value.length > rule.max) bad(`${shown} has ${rule.min} to ${rule.max} items, and this has ${value.length}.`);
      const item = type.slice(0, -2);
      return value.map((x, i) => field(item, x, `${path}[]`, `${shown}[${i}]`));
    }
    if (Object.hasOwn(pin.structs, type)) return struct(type, value, path, shown);
    return leaf(type, value, path, shown);
  };

  const struct = (name: string, value: unknown, path: string, shown: string): Record<string, unknown> => {
    const fields = pin.structs[name]!;
    if (!isRecord(value)) return bad(`${shown || "message"} is an object with ${fields.map((f) => f.name).join(", ")}.`);
    const extra = Object.keys(value).find((k) => !fields.some((f) => f.name === k));
    if (extra !== undefined) bad(`${shown || "message"} has ${JSON.stringify(extra)}, which ${name} does not.`);
    return Object.fromEntries(fields.map((f) => {
      const inner = path ? `${path}.${f.name}` : f.name;
      const named = shown ? `${shown}.${f.name}` : f.name;
      if (!Object.hasOwn(value, f.name)) bad(`${named} is missing.`);
      return [f.name, field(f.type, value[f.name], inner, named)];
    }));
  };

  return { message: struct(pin.primaryType, message, "", ""), fresh };
}

/** The EIP-712 digest the wallet signs for a checked message. */
export const digestOf = (pin: SigningPin, message: Record<string, unknown>): Hex =>
  hashTypedData({ domain: pin.domain, types: pin.structs, primaryType: pin.primaryType, message } as unknown as TypedDataDefinition);

/** The record of what each pinned wallet signed: digests only. */
export function signedJournal(db: DatabaseSync) {
  db.exec(SCHEMA);
  return {
    get: (agentId: string, digest: Hex) => db.prepare("select * from pinned_signed where agent_id = ? and digest = ?").get(agentId, digest.toLowerCase()) as SignedRow | undefined,
    list: (agentId?: string) => (agentId ? db.prepare("select * from pinned_signed where agent_id = ? order by at").all(agentId) : db.prepare("select * from pinned_signed order by at").all()) as unknown as SignedRow[],
    week: (agentId: string, week: string) => db.prepare("select * from pinned_signed where agent_id = ? and week = ? order by at").all(agentId, week) as unknown as SignedRow[],
    add: (row: SignedRow) => void db.prepare("insert into pinned_signed (agent_id, digest, task_id, week, primary_type, fresh, at) values (?, ?, ?, ?, ?, ?, ?)").run(row.agent_id, row.digest.toLowerCase(), row.task_id, row.week, row.primary_type, row.fresh, row.at),
  };
}

export type SignedJournal = ReturnType<typeof signedJournal>;

/** Whether a table of signed digests exists, so a desk without the setting reads nothing and makes nothing. */
export const hasJournal = (db: DatabaseSync) => db.prepare("select 1 from sqlite_master where type = 'table' and name = 'pinned_signed'").get() !== undefined;

export interface PinnedSigning {
  tool: ToolSpec;
  /** The one skill that may send the signature, and the hosts both it and the message allow; absent where the pin names none. */
  skill?: { hash: Hex; hosts: string[] };
  /**
   * A request's body with each placeholder for a digest this task signed filled in, and what takes every signature of
   * the task back out of its answer. `skillHash` is the hash of the skill the request goes out under.
   */
  fill: (host: string, headers: Record<string, string>, body: string | null, skillHash?: string) => Promise<{ body: string | null; redact: (value: unknown) => unknown }>;
}

/** The pinned signing tool and its placeholders for one run of one task. `tx` runs its work in one store transaction. */
export function pinnedSigner({ pin, db, tx, account, taskId, log = () => {}, now = () => Math.floor(Date.now() / 1000) }: { pin: SigningPin; db: DatabaseSync; tx: <T>(work: () => T) => T; account: PrivateKeyAccount; taskId: string; log?: Note; now?: () => number }): PinnedSigning {
  if (!isAddressEqual(account.address, pin.wallet)) throw new Error(`Agent ${pin.agentId}'s wallet is not the one SA_PINNED_SIGNING names.`);
  const journal = signedJournal(db);

  function authorize(input: unknown) {
    const at = now();
    const digest = digestOf(pin, checkMessage(pin, input, at, { clock: false }).message);
    const week = utcWeek(at);
    const row = tx(() => {
      const known = journal.get(pin.agentId, digest);
      if (known) {
        if (known.task_id !== taskId) throw new ToolError("signed_elsewhere", `Your wallet signed this exact message for another task, ${known.task_id}. Nothing was signed.`);
        return known;
      }
      const { fresh } = checkMessage(pin, input, at);
      const signed = journal.week(pin.agentId, week);
      if (signed.length >= pin.perWeek) throw new ToolError("weekly_limit", `Your wallet has signed ${signed.length === 1 ? "its message" : `its ${signed.length} messages`} for the UTC week of ${week} already: ${signed.map((s) => s.digest).join(", ")}. It signs no other until the week ends. Report the digest you signed, and never sign a replacement.`);
      const used = journal.list(pin.agentId).map((r) => JSON.parse(r.fresh) as Record<string, string>);
      const repeat = Object.entries(fresh).find(([path, value]) => used.some((u) => u[path] === value));
      if (repeat) throw new ToolError("not_fresh", `${repeat[0]} is ${repeat[1]}, which your wallet signed before. Choose a value it has never signed. Nothing was signed.`);
      const added: SignedRow = { agent_id: pin.agentId, digest, task_id: taskId, week, primary_type: pin.primaryType, fresh: JSON.stringify(fresh), at };
      journal.add(added);
      return added;
    });
    log(`pinned: agent ${pin.agentId} signs ${pin.primaryType} digest ${digest} for task ${taskId}, week ${row.week}`);
    return { signer: pin.wallet, primaryType: pin.primaryType, digest, week: row.week, signature: placeholder(digest), sendTo: pin.hosts, next: `Put ${placeholder(digest)} where the signature goes in the body of your http_request to ${pin.hosts.join(" or ")}. Send the same message each time you send it.` };
  }

  const tool: ToolSpec = {
    name: "sign_pinned_message",
    description: describePinned(pin),
    input: z.strictObject({ message: z.record(z.string(), z.unknown()).describe(`The ${pin.primaryType} message's fields, and nothing else`) }),
    run: (async ({ message }: { message: unknown }) => authorize(message)) as ToolSpec["run"],
    recover: (async () => {
      const mine = journal.list(pin.agentId).filter((r) => r.task_id === taskId);
      return { interrupted: true, signed: mine.map((r) => ({ digest: r.digest, week: r.week, signature: placeholder(r.digest) })), note: mine.length ? "A restart cut this call off. The message above was recorded: use its placeholder, and never sign a replacement." : "A restart cut this call off before anything was recorded. Call sign_pinned_message again with the same message." };
    }) as ToolSpec["recover"],
  };

  const signatures = new Map<Hex, Hex>();
  /** The wallet's signature of a digest this task recorded, made once and checked to recover to the pinned wallet. */
  async function signatureOf(digest: Hex) {
    const known = signatures.get(digest);
    if (known) return known;
    const signature = await account.sign({ hash: digest });
    if (!isAddressEqual(await recoverAddress({ hash: digest, signature }), pin.wallet)) throw new PolicyError("signature_unknown", "The signature did not recover to your wallet. Nothing was sent.");
    signatures.set(digest, signature);
    return signature;
  }

  /**
   * Takes every signature of this task's digests out of whatever reaches the model, in every form a service may give
   * it back in: whole, as its r, s or compact halves in hex, in base64, or r and s as decimal numbers.
   */
  async function scrubber() {
    // Hex is matched in either case; base64 and decimal exactly, as written.
    const pairs: [RegExp | string, string][] = [];
    for (const row of journal.list(pin.agentId).filter((r) => r.task_id === taskId)) {
      const signature = await signatureOf(row.digest);
      const parts = parseSignature(signature);
      const { r, yParityAndS } = signatureToCompactSignature(parts);
      const bytes = hexToBytes(signature);
      const hex = [signature, r, parts.s, yParityAndS].map((text) => new RegExp(text.slice(2), "gi"));
      // Whole, the 64 bytes of r and s, and r and s alone, in base64 of both alphabets, padded or not.
      const base64 = [bytes, bytes.subarray(0, 64), bytes.subarray(0, 32), bytes.subarray(32, 64)].flatMap((b) => [Buffer.from(b).toString("base64"), Buffer.from(b).toString("base64").replace(/=+$/, ""), Buffer.from(b).toString("base64url").replace(/=+$/, "")]);
      const decimal = [BigInt(r).toString(), BigInt(parts.s).toString()];
      for (const form of [...hex, ...base64, ...decimal]) pairs.push([form, placeholder(row.digest)]);
    }
    const redact = (value: unknown): unknown => {
      if (typeof value === "string") return pairs.reduce((text, [form, mark]) => text.replaceAll(form, mark), value);
      if (Array.isArray(value)) return value.map(redact);
      if (isRecord(value)) return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, redact(v)]));
      return value;
    };
    return redact;
  }

  const skill = pin.skill && { hash: pin.skill.hash, hosts: pin.skill.hosts.filter((h) => pin.hosts.includes(h)) };

  async function fill(host: string, headers: Record<string, string>, body: string | null, skillHash?: string) {
    if (Object.values(headers).some((v) => new RegExp(PLACEHOLDER.source).test(v))) throw new PolicyError("signature_in_header", "Put the signature's placeholder in the request's body. Nothing was sent.");
    const digests = [...new Set([...(body ?? "").matchAll(PLACEHOLDER)].map((m) => m[1]!.toLowerCase() as Hex))];
    if (digests.length && !pin.hosts.includes(host)) throw new PolicyError("signature_host", `A signature goes only to ${pin.hosts.join(" or ")}. Nothing was sent.`);
    // Another skill may declare the same host; only the pinned one sends the signature.
    if (digests.length && skill && (skillHash?.toLowerCase() !== skill.hash || !skill.hosts.includes(host))) throw new PolicyError("signature_skill", "Only the skill this job's message names sends its signature, to a host both allow. Nothing was sent.");
    for (const digest of digests) {
      const row = journal.get(pin.agentId, digest);
      if (!row || row.task_id !== taskId) throw new PolicyError("signature_unknown", `No message with digest ${digest} was signed in this task. Sign it with sign_pinned_message first. Nothing was sent.`);
      await signatureOf(digest);
    }
    if (digests.length) log(`pinned: agent ${pin.agentId} sends the signature of ${digests.join(", ")} to ${host} for task ${taskId}`);
    const filled = digests.length ? body!.replace(PLACEHOLDER, (_, digest: string) => signatures.get(digest.toLowerCase() as Hex)!) : body;
    return { body: filled, redact: await scrubber() };
  }

  return { tool, fill, ...(skill ? { skill } : {}) };
}
