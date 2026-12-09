import { createHmac } from "node:crypto";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { concat, getAddress, hexToBytes, keccak256, stringToBytes, zeroHash, type Address, type Hash, type Hex } from "viem";
import { canonical, hashJson } from "@shippedcalls/sdk";
import { decodeAttestation, DSTACK_RUNTIME_EVENT, parseQuote, replayRtmrs, reportDataOf, type Check } from "./evidence.ts";
import type { Enclave } from "./enclave.ts";
import type { Books, Entry, Kind } from "./ledger.ts";
import type { Mark } from "./marks.ts";
import { writeAtomic, type Sealer } from "./seal.ts";
import { EMPTY_SKILLS } from "./skills/chain.ts";

export const PROJECTION_FORMAT = "shipped-agents/ledger-projection/v1";
/** A checkpoint over the public ledger alone, as desks wrote them before the skill chain. Still read and verified. */
export const CHECKPOINT_V1 = "shipped-agents/ledger-checkpoint/v1";
/** A checkpoint over the public ledger and the skill chain (src/skills/chain.ts). */
export const CHECKPOINT_FORMAT = "shipped-agents/ledger-checkpoint/v2";
/**
 * `enclave.attest` tags everything it attests besides an agent's binding as `deliverable`. A checkpoint's 32 bytes
 * are the hash of a document that starts with its own format, so they cannot be read as a delivery's.
 */
export const CHECKPOINT_PURPOSE = "deliverable";

/**
 * One line of an agent's public ledger. It is the private ledger entry with the same `seq`, with the free text taken
 * out: the purpose of a payment and the reason a payment failed become salted commitments, and the scope (the task a
 * payment was for) becomes a keyed id that is the same for every payment of one task. Everything a payment did on
 * chain stays: label, product, payee, chain, asset, amount, client, time and transaction.
 */
export type PublicEntry = { agentId: string; seq: number; at: number; prev: Hash; hash: Hash } & (
  | { type: "authorized"; kind: Kind; label: Mark | null; product: string | null; payee: Address; chainId: number; asset: Address; amount: string; client: Address | null; via: Address | null; card: boolean; purpose: Hash; scope: Hash }
  | { type: "sent"; ref: number; tx: Hash | null; used?: true }
  | { type: "settled"; ref: number; tx: Hash }
  | { type: "failed"; ref: number; reason: Hash }
);

type Body = PublicEntry extends infer E ? (E extends unknown ? Omit<E, "prev" | "hash"> : never) : never;

const COMMIT_FILE = join("record", "commit.sealed");
const COMMIT_LABEL = "record:commit";

/**
 * The key the commitments are made with, sealed like the wallet keys and created on first use. It never leaves the
 * enclave; without it a commitment cannot be tested against guesses of the text.
 */
export function commitKey(dataDir: string, sealer: Sealer): Buffer {
  const path = join(dataDir, COMMIT_FILE);
  if (existsSync(path)) return sealer.open(readFileSync(path), COMMIT_LABEL);
  mkdirSync(join(dataDir, "record"), { recursive: true, mode: 0o700 });
  const key = Buffer.from(crypto.getRandomValues(new Uint8Array(32)));
  writeAtomic(path, sealer.seal(key, COMMIT_LABEL));
  return key;
}

const mac = (key: Uint8Array, text: string): Hex => `0x${createHmac("sha256", key).update(text).digest("hex")}`;

/** keccak256(salt ‖ text), with the salt an HMAC of where the text sits. Revealing the salt lets one party check it. */
export const commitment = (key: Uint8Array, place: string, text: string): Hash => keccak256(concat([hexToBytes(mac(key, place)), stringToBytes(text)]));

/** The public body for one private entry. Deterministic in the entry, the agent and the key. */
function publicBody(agentId: string, entry: Entry, key: Uint8Array): Body {
  const base = { agentId, seq: entry.seq, at: entry.at };
  if (entry.type === "authorized") {
    return {
      ...base,
      type: "authorized",
      kind: entry.kind,
      label: entry.mark,
      product: entry.product,
      payee: getAddress(entry.to),
      chainId: entry.chainId,
      asset: getAddress(entry.asset),
      amount: entry.amount,
      client: entry.client ? getAddress(entry.client) : null,
      via: entry.via ? getAddress(entry.via) : null,
      card: Boolean(entry.card),
      purpose: commitment(key, `purpose:${agentId}:${entry.seq}`, entry.purpose),
      scope: mac(key, `scope:${agentId}:${entry.scope}`),
    };
  }
  // An authorization used at a block no reorganisation will change, its transaction not found: the money moved for good.
  // A use only the latest block shows can still be undone, so it is not published. Earlier entries carry no field.
  if (entry.type === "sent") return { ...base, type: "sent", ref: entry.ref, tx: (entry as { tx?: Hash }).tx ?? null, ...((entry as { used?: unknown }).used === "final" ? { used: true as const } : {}) };
  if (entry.type === "settled") return { ...base, type: "settled", ref: entry.ref, tx: entry.tx };
  return { ...base, type: "failed", ref: entry.ref, reason: commitment(key, `reason:${agentId}:${entry.seq}`, entry.reason) };
}

/** Projects entries onto the public chain, continuing from `prev` (the hash of the public entry before the first). */
export function project(agentId: string, entries: readonly Entry[], key: Uint8Array, prev: Hash = zeroHash): PublicEntry[] {
  const out: PublicEntry[] = [];
  for (const entry of entries) {
    const draft = { ...publicBody(agentId, entry, key), prev };
    const hash = hashJson(draft);
    out.push({ ...draft, hash } as PublicEntry);
    prev = hash;
  }
  return out;
}

const ADDRESS = /^0x[0-9a-fA-F]{40}$/;
const HASH = /^0x[0-9a-f]{64}$/;
const checksummed = (value: unknown) => typeof value === "string" && ADDRESS.test(value) && getAddress(value) === value;

/**
 * Where a public ledger stops following from itself, or null when it holds: each entry hashes to its `hash` and names
 * the one before as `prev`; `seq` counts from 0; every `sent`, `settled` and `failed` refers back to an `authorized`
 * entry that is still open; amounts are whole numbers; addresses are checksummed. Needs nothing but the lines.
 */
export function brokenAt(entries: readonly PublicEntry[], agentId: string): { at: number; reason: string } | null {
  let prev: Hash = zeroHash;
  const closed = new Set<number>();
  for (const [i, entry] of entries.entries()) {
    const fail = (reason: string) => ({ at: i, reason });
    const { hash, ...draft } = entry;
    if (entry.agentId !== agentId) return fail(`Entry ${i} belongs to agent ${entry.agentId}.`);
    if (entry.seq !== i) return fail(`Entry ${i} has seq ${entry.seq}.`);
    if (entry.prev !== prev) return fail(`Entry ${i} does not follow from the entry before it.`);
    if (hashJson(draft) !== hash) return fail(`Entry ${i} does not hash to the hash it states.`);
    if (!Number.isInteger(entry.at) || entry.at <= 0) return fail(`Entry ${i} has no time.`);
    if (entry.type === "authorized") {
      if (!/^\d+$/.test(entry.amount)) return fail(`Entry ${i} has an amount that is not a whole number.`);
      if (!checksummed(entry.payee) || !checksummed(entry.asset) || (entry.client !== null && !checksummed(entry.client)) || (entry.via !== null && !checksummed(entry.via))) return fail(`Entry ${i} has an address that is not checksummed.`);
      if (!HASH.test(entry.purpose) || !HASH.test(entry.scope)) return fail(`Entry ${i} has a malformed commitment.`);
    } else if (entry.type === "sent" || entry.type === "settled" || entry.type === "failed") {
      const target = entries[entry.ref];
      if (!Number.isInteger(entry.ref) || entry.ref >= i || target?.type !== "authorized" || closed.has(entry.ref)) return fail(`Entry ${i} refers to entry ${entry.ref}, which is not an open payment.`);
      if (entry.type !== "sent") closed.add(entry.ref);
      if (entry.type === "settled" && !HASH.test(entry.tx)) return fail(`Entry ${i} has a malformed transaction hash.`);
    } else {
      return fail(`Entry ${i} has an unknown type.`);
    }
    prev = hash;
  }
  return null;
}

/** Parses an export, or its lines: one canonical JSON entry per line. A line that is not in canonical form is refused. */
export function parseExport(text: string | readonly string[]): PublicEntry[] {
  const lines = typeof text === "string" ? text.split("\n") : [...text];
  if (lines.at(-1) === "") lines.pop();
  return lines.map((line, i) => {
    let entry: PublicEntry;
    try {
      entry = JSON.parse(line) as PublicEntry;
    } catch {
      throw new Error(`Line ${i + 1} of the ledger export is not JSON.`);
    }
    if (canonical(entry) !== line) throw new Error(`Line ${i + 1} of the ledger export is not in canonical form.`);
    return entry;
  });
}

export interface CheckpointSubject {
  chainId: number;
  identityRegistry: Address;
  agentId: string;
  count: number;
  /** The public ledger's head after `count` entries, or the zero hash for none. */
  head: Hash;
  /** The private ledger's head after the same entries, as delivery envelopes report it. */
  ledgerHead: Hash;
  /** The skill chain's length and head; a v1 checkpoint has none. */
  skills?: { count: number; head: Hash };
}

export interface Checkpoint extends CheckpointSubject {
  format: typeof CHECKPOINT_V1 | typeof CHECKPOINT_FORMAT;
  /** The 32 bytes the quote's report data starts with. */
  data: Hash;
  at: number;
  reason: "schedule" | "delivery" | "boot";
  attestation: { type: "tdx" | "dev"; quote: Hex | null; attestation: Hex | null };
}

/** The 32 bytes a checkpoint's quote carries: v2 adds the skill chain's length and head to what v1 states. */
export function checkpointData(s: CheckpointSubject, format: Checkpoint["format"] = CHECKPOINT_FORMAT): Hash {
  const base = { format, chainId: s.chainId, identityRegistry: getAddress(s.identityRegistry), agentId: s.agentId, count: s.count, head: s.head, ledgerHead: s.ledgerHead };
  return format === CHECKPOINT_V1 ? hashJson(base) : hashJson({ ...base, skillCount: s.skills!.count, skillHead: s.skills!.head });
}

const lower = (value: string | null | undefined) => (value ?? "").replace(/^0x/i, "").toLowerCase();
const same = (a: Uint8Array, b: Uint8Array) => a.length === b.length && Buffer.from(a).equals(Buffer.from(b));

/**
 * The offline checks of a checkpoint: it is well formed, its 32 bytes follow from what it states, and for TDX the quote
 * carries them, dstack's attestation agrees, the event log replays to RTMR3 and the measured compose and app are the
 * agent's (`measurement` from the agent's runtime record on chain, `appId` from its evidence). Intel's collateral is
 * checked separately, since that needs the network.
 */
export function checkCheckpoint(raw: string, expected: { chainId: number; identityRegistry: Address; agentId: string; measurement?: Hash | null; appId?: Hex | null }): { checkpoint: Checkpoint | null; checks: Check[]; open: Check[] } {
  const checks: Check[] = [];
  const open: Check[] = [];
  const add = (name: string, ok: boolean, detail: string) => checks.push({ name, ok, detail });
  let doc: Checkpoint;
  try {
    doc = JSON.parse(raw) as Checkpoint;
    const skills = doc?.format === CHECKPOINT_V1 || (Number.isInteger(doc?.skills?.count) && doc.skills!.count >= 0 && HASH.test(doc.skills!.head));
    if ((doc?.format !== CHECKPOINT_V1 && doc?.format !== CHECKPOINT_FORMAT) || !skills || !Number.isInteger(doc.count) || doc.count < 0 || !HASH.test(doc.head) || !HASH.test(doc.ledgerHead) || !doc.attestation) throw new Error();
  } catch {
    add("checkpoint_format", false, "The checkpoint is not a ledger checkpoint document.");
    return { checkpoint: null, checks, open };
  }
  add("checkpoint_format", true, doc.format === CHECKPOINT_V1 ? `A v1 checkpoint over ${doc.count} entries, from before skill loads were attested.` : `A v2 checkpoint over ${doc.count} entries and ${doc.skills!.count} skill ${doc.skills!.count === 1 ? "line" : "lines"}.`);
  add("checkpoint_subject", doc.chainId === expected.chainId && doc.agentId === expected.agentId && lower(doc.identityRegistry) === lower(expected.identityRegistry), `It is for agent ${doc.agentId} of the Identity Registry ${doc.identityRegistry} on chain ${doc.chainId}.`);
  const data = checkpointData(doc, doc.format);
  add("checkpoint_data", data === doc.data, "Its 32 bytes follow from the agent, the counts and the heads it states.");

  const { type, quote: quoteHex, attestation } = doc.attestation;
  if (type !== "tdx" || !quoteHex || !attestation) {
    add("checkpoint_attested", false, "This checkpoint comes from a development runtime and is not attested.");
    return { checkpoint: doc, checks, open };
  }
  let quote: ReturnType<typeof parseQuote>;
  try {
    quote = parseQuote(quoteHex);
  } catch (error) {
    add("checkpoint_quote", false, (error as Error).message);
    return { checkpoint: doc, checks, open };
  }
  add("checkpoint_quote", true, `A TDX v${quote.version} quote.`);
  add("checkpoint_report_data", same(quote.reportData, reportDataOf(data, CHECKPOINT_PURPOSE)), "The quote's report data is the checkpoint's 32 bytes.");
  let log;
  try {
    const decoded = decodeAttestation(hexToBytes(attestation));
    add("checkpoint_attestation", same(decoded.quote, hexToBytes(quoteHex)) && same(decoded.reportData, quote.reportData), "The quote is the one in dstack's attestation.");
    log = decoded.eventLog;
  } catch (error) {
    add("checkpoint_attestation", false, (error as Error).message);
    return { checkpoint: doc, checks, open };
  }
  let rtmr3: Uint8Array;
  try {
    rtmr3 = replayRtmrs(log)[3]!;
  } catch (error) {
    add("checkpoint_rtmr3", false, (error as Error).message);
    return { checkpoint: doc, checks, open };
  }
  add("checkpoint_rtmr3", same(rtmr3, quote.rtmrs[3]!), "The event log replays to the quote's RTMR3.");
  const runtime = (name: string) => {
    const found = log.filter((e) => e.imr === 3 && e.event_type === DSTACK_RUNTIME_EVENT && e.event === name).map((e) => lower(e.event_payload));
    return found.length === 1 ? found[0]! : null;
  };
  const compose = runtime("compose-hash");
  if (expected.measurement) add("checkpoint_compose", compose !== null && compose === lower(expected.measurement), `The quoting runtime measured compose ${compose ?? "none"}, the agent's runtime record names ${expected.measurement}.`);
  else open.push({ name: "checkpoint_compose", ok: false, detail: "The agent has no current runtime record to compare the quoting runtime's compose with." });
  const app = runtime("app-id");
  if (expected.appId) add("checkpoint_app", app !== null && app === lower(expected.appId), `The quoting runtime is app ${app ?? "none"}.`);
  else open.push({ name: "checkpoint_app", ok: false, detail: "The agent's evidence names no app id to compare the quoting runtime's app id with." });
  return { checkpoint: doc, checks, open };
}

const SCHEMA = `
create table if not exists record_entries (
  agent_id text not null, seq integer not null, at integer not null, type text not null, line text not null, hash text not null,
  primary key (agent_id, seq)
);
create table if not exists record_payments (
  agent_id text not null, seq integer not null, at integer not null, kind text not null, label text, product text,
  payee text not null, chain_id integer not null, asset text not null, amount text not null, client text, via text,
  status text not null, tx text, closed_at integer,
  primary key (agent_id, seq)
);
create index if not exists record_payments_agent on record_payments(agent_id, kind, seq);
create index if not exists record_payments_product on record_payments(product, kind, status);
create index if not exists record_payments_payee on record_payments(payee, kind, status);
create table if not exists record_checkpoints (
  agent_id text not null, n integer not null, count integer not null, head text not null, ledger_head text not null,
  at integer not null, reason text not null, type text not null, doc text not null,
  primary key (agent_id, n)
);
`;

/** Columns a database from before the skill chain gets on boot; its v1 rows keep them null. */
const ADDED = { skill_count: "integer", skill_head: "text" };

export interface SkillChain {
  head(agentId: string): { count: number; head: Hash };
  export(agentId: string): string;
}

/** For a record kept with no skill chain, as a desk's numbers page keeps one: every head is the empty chain's. */
const NO_SKILLS: SkillChain = { head: () => EMPTY_SKILLS, export: () => "" };

/** `used`: a block no reorganisation will change shows the authorization used, so the money moved, and no transaction that used it is found. */
export type PaymentStatus = "pending" | "sent" | "used" | "settled" | "failed";

export interface RecordPayment {
  agentId: string;
  seq: number;
  at: number;
  kind: Kind;
  label: Mark | null;
  product: string | null;
  payee: Address;
  chainId: number;
  asset: Address;
  amount: string;
  client: Address | null;
  via: Address | null;
  status: PaymentStatus;
  tx: Hash | null;
  closedAt: number | null;
}

export interface CheckpointRow {
  n: number;
  count: number;
  head: Hash;
  ledgerHead: Hash;
  /** The skill chain's length and head it covers; null for a v1 checkpoint. */
  skills: { count: number; head: Hash } | null;
  at: number;
  reason: Checkpoint["reason"];
  type: "tdx" | "dev";
}

/** Payments to a product: those booked with its id, and those booked with no product to one of its payees. */
export interface ProductFilter {
  id: string;
  payees: readonly Address[];
}

/**
 * The public record of every agent's ledger: the projection kept in sqlite, where pages, numbers and exports read it,
 * and the checkpoints the enclave attests over it.
 *
 * `books` has to be the process's shared instance. `agents` lists the agents whose ledgers this desk keeps.
 */
export function openRecord({ db, books, key, agents, enclave, chainId, identity, skills = NO_SKILLS, now = () => Math.floor(Date.now() / 1000), log = () => {}, outcome = () => {} }: {
  db: DatabaseSync;
  books: Books;
  key: Uint8Array;
  agents: () => readonly string[];
  enclave: Pick<Enclave, "attest">;
  chainId: number;
  identity: () => Promise<Address>;
  /** Each agent's skill chain: its head, which checkpoints attest, and its export. */
  skills?: SkillChain;
  now?: () => number;
  log?: (message: string, fields?: Record<string, unknown>) => void;
  /** Each checkpoint of an agent that was written, or failed with `error`, so failures in a row can reach a person. */
  outcome?: (agentId: string, error?: unknown) => void;
}) {
  db.exec(SCHEMA);
  const have = new Set((db.prepare("pragma table_info(record_checkpoints)").all() as { name: string }[]).map((c) => c.name));
  for (const [name, type] of Object.entries(ADDED)) if (!have.has(name)) db.exec(`alter table record_checkpoints add column ${name} ${type}`);
  const one = <T>(sql: string, ...args: (string | number | null)[]) => db.prepare(sql).get(...args) as T | undefined;
  const all = <T>(sql: string, ...args: (string | number | null)[]) => db.prepare(sql).all(...args) as T[];
  const run = (sql: string, ...args: (string | number | null)[]) => db.prepare(sql).run(...args);

  const tip = (agentId: string) => one<{ seq: number; hash: Hash }>("select seq, hash from record_entries where agent_id = ? order by seq desc limit 1", agentId);

  /** Projects the entries written since the last call. Returns how many were added. */
  function sync(agentId: string): number {
    const entries = books(agentId).entries();
    const last = tip(agentId);
    const from = last ? last.seq + 1 : 0;
    if (from >= entries.length) return 0;
    if (last) {
      // The newest public entry has to follow from the ledger as it reads now, or the two have come apart.
      const before = last.seq === 0 ? zeroHash : one<{ hash: Hash }>("select hash from record_entries where agent_id = ? and seq = ?", agentId, last.seq - 1)!.hash;
      if (project(agentId, [entries[last.seq]!], key, before)[0]!.hash !== last.hash) throw new Error(`The public ledger of agent ${agentId} no longer follows from its ledger at entry ${last.seq}.`);
    }
    const added = project(agentId, entries.slice(from), key, last?.hash ?? zeroHash);
    db.exec("begin");
    try {
      for (const e of added) {
        run("insert into record_entries (agent_id, seq, at, type, line, hash) values (?, ?, ?, ?, ?, ?)", agentId, e.seq, e.at, e.type, canonical(e), e.hash);
        if (e.type === "authorized") {
          run(
            "insert into record_payments (agent_id, seq, at, kind, label, product, payee, chain_id, asset, amount, client, via, status, tx, closed_at) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', null, null)",
            agentId, e.seq, e.at, e.kind, e.label, e.product, e.payee, e.chainId, e.asset, e.amount, e.client, e.via,
          );
        } else if (e.type === "sent") {
          run("update record_payments set status = ?, tx = coalesce(?, tx) where agent_id = ? and seq = ? and status in ('pending', 'sent', 'used')", e.used ? "used" : "sent", e.tx, agentId, e.ref);
        } else {
          run("update record_payments set status = ?, tx = coalesce(?, tx), closed_at = ? where agent_id = ? and seq = ?", e.type, e.type === "settled" ? e.tx : null, e.at, agentId, e.ref);
        }
      }
      db.exec("commit");
    } catch (error) {
      db.exec("rollback");
      throw error;
    }
    return added.length;
  }

  function syncAll(): number {
    let added = 0;
    for (const agentId of agents()) added += sync(agentId);
    return added;
  }

  const paymentOf = (r: Record<string, string | number | null>): RecordPayment => ({
    agentId: r.agent_id as string,
    seq: r.seq as number,
    at: r.at as number,
    kind: r.kind as Kind,
    label: (r.label as Mark | null) ?? null,
    product: (r.product as string | null) ?? null,
    payee: r.payee as Address,
    chainId: r.chain_id as number,
    asset: r.asset as Address,
    amount: r.amount as string,
    client: (r.client as Address | null) ?? null,
    via: (r.via as Address | null) ?? null,
    status: r.status as PaymentStatus,
    tx: (r.tx as Hash | null) ?? null,
    closedAt: (r.closed_at as number | null) ?? null,
  });

  const productWhere = (p: ProductFilter): [string, string[]] => {
    const payees = p.payees.map((a) => getAddress(a));
    return [`(product = ?${payees.length ? ` or (product is null and payee in (${payees.map(() => "?").join(", ")}))` : ""})`, [p.id, ...payees]];
  };

  const counted = "kind = 'payment' and status != 'failed'";

  const head = (agentId: string): { count: number; head: Hash } => {
    const last = tip(agentId);
    return { count: last ? last.seq + 1 : 0, head: last?.hash ?? zeroHash };
  };

  const checkpointRow = (r: Record<string, string | number | null>): CheckpointRow => ({ n: r.n as number, count: r.count as number, head: r.head as Hash, ledgerHead: r.ledger_head as Hash, skills: r.skill_head === null ? null : { count: r.skill_count as number, head: r.skill_head as Hash }, at: r.at as number, reason: r.reason as Checkpoint["reason"], type: r.type as "tdx" | "dev" });
  /** Whether the latest checkpoint covers the ledger and the skill chain as they are. */
  const covers = (latest: CheckpointRow | null, current: { count: number; head: Hash }, chain: { count: number; head: Hash }) =>
    latest !== null && latest.head === current.head && latest.count === current.count && latest.skills?.head === chain.head && latest.skills.count === chain.count;
  const latestRow = (agentId: string) => {
    const r = one<Record<string, string | number | null>>("select * from record_checkpoints where agent_id = ? order by n desc limit 1", agentId);
    return r ? checkpointRow(r) : null;
  };

  const queues = new Map<string, Promise<unknown>>();

  /**
   * Attests the public head as it is now. A checkpoint over the same head as the latest one replaces it, so the list
   * holds one checkpoint per head, each the freshest quote for it.
   */
  async function checkpointNow(agentId: string, reason: Checkpoint["reason"]): Promise<CheckpointRow> {
    sync(agentId);
    const { count, head: publicHead } = head(agentId);
    const entries = books(agentId).entries();
    const ledgerHead = count === 0 ? zeroHash : entries[count - 1]!.hash;
    const chain = skills.head(agentId);
    const subject: CheckpointSubject = { chainId, identityRegistry: getAddress(await identity()), agentId, count, head: publicHead, ledgerHead, skills: chain };
    const data = checkpointData(subject);
    const attested = await enclave.attest(data);
    const doc: Checkpoint = { format: CHECKPOINT_FORMAT, ...subject, data, at: now(), reason, attestation: { type: attested.type, quote: attested.quote, attestation: attested.attestation } };
    const latest = latestRow(agentId);
    const n = latest && covers(latest, { count, head: publicHead }, chain) ? latest.n : (latest?.n ?? -1) + 1;
    run(
      "insert into record_checkpoints (agent_id, n, count, head, ledger_head, skill_count, skill_head, at, reason, type, doc) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) on conflict (agent_id, n) do update set at = excluded.at, reason = excluded.reason, type = excluded.type, doc = excluded.doc",
      agentId, n, count, publicHead, ledgerHead, chain.count, chain.head, doc.at, reason, attested.type, canonical(doc),
    );
    return latestRow(agentId)!;
  }

  /** One checkpoint at a time per agent: a delivery during a scheduled checkpoint waits for it, then attests again. */
  function checkpoint(agentId: string, reason: Checkpoint["reason"]): Promise<CheckpointRow> {
    const next = (queues.get(agentId) ?? Promise.resolve()).catch(() => {}).then(() => checkpointNow(agentId, reason)).then((row) => (outcome(agentId), row));
    queues.set(agentId, next);
    void next.finally(() => {
      if (queues.get(agentId) === next) queues.delete(agentId);
    }).catch(() => {});
    return next;
  }

  /** Checkpoints every agent whose head moved since its latest checkpoint, or whose latest is older than `refreshAfter`. */
  async function tick(refreshAfter = 86_400, reason: Checkpoint["reason"] = "schedule") {
    const made: string[] = [];
    for (const agentId of agents()) {
      try {
        sync(agentId);
        const latest = latestRow(agentId);
        if (covers(latest, head(agentId), skills.head(agentId)) && now() - latest!.at < refreshAfter) continue;
        await checkpoint(agentId, reason);
        made.push(agentId);
      } catch (error) {
        log("record: checkpoint failed", { agentId, error });
        outcome(agentId, error);
      }
    }
    return made;
  }

  /** An agent provisioned after boot has no checkpoint; it gets its first now rather than at the next hourly pass. */
  async function firsts() {
    for (const agentId of agents()) {
      if (latestRow(agentId) || queues.has(agentId)) continue;
      await checkpoint(agentId, "schedule").catch((error: Error) => (log("record: first checkpoint failed", { agentId, error }), outcome(agentId, error)));
    }
  }

  let timer: ReturnType<typeof setInterval> | null = null;
  let newcomers: ReturnType<typeof setInterval> | null = null;

  return {
    sync,
    syncAll,
    head,
    /** The public ledger, one canonical JSON entry per line. */
    exportOf(agentId: string): string {
      sync(agentId);
      return all<{ line: string }>("select line from record_entries where agent_id = ? order by seq", agentId).map((r) => `${r.line}\n`).join("");
    },
    entries: (agentId: string) => all<{ line: string }>("select line from record_entries where agent_id = ? order by seq", agentId).map((r) => JSON.parse(r.line) as PublicEntry),
    /** An agent's purchases, newest first, failed ones left out. */
    payments(agentId: string, { limit = 50, offset = 0 }: { limit?: number; offset?: number } = {}): RecordPayment[] {
      return all<Record<string, string | number | null>>(`select * from record_payments where agent_id = ? and ${counted} order by seq desc limit ? offset ?`, agentId, limit, offset).map(paymentOf);
    },
    paymentCount: (agentId: string) => one<{ n: number }>(`select count(*) as n from record_payments where agent_id = ? and ${counted}`, agentId)!.n,
    /** Payments to one product across every agent, newest first, failed ones left out; optionally of one label. */
    productPayments(product: ProductFilter, { label, limit = 50, offset = 0 }: { label?: Mark; limit?: number; offset?: number } = {}): RecordPayment[] {
      const [where, args] = productWhere(product);
      const byLabel = label ? " and label = ?" : "";
      return all<Record<string, string | number | null>>(`select * from record_payments where ${where} and ${counted}${byLabel} order by at desc, agent_id, seq desc limit ? offset ?`, ...args, ...(label ? [label] : []), limit, offset).map(paymentOf);
    },
    productCount(product: ProductFilter, label?: Mark): number {
      const [where, args] = productWhere(product);
      return one<{ n: number }>(`select count(*) as n from record_payments where ${where} and ${counted}${label ? " and label = ?" : ""}`, ...args, ...(label ? [label] : []))!.n;
    },
    /** Every purchase, for figures that are summed: settled ones and those still open. */
    allPayments: (): RecordPayment[] => all<Record<string, string | number | null>>(`select * from record_payments where ${counted} order by at, agent_id, seq`).map(paymentOf),
    checkpoint,
    tick,
    /** The agent's skill chain, one canonical JSON line each. */
    skillExport: (agentId: string) => skills.export(agentId),
    checkpoints: (agentId: string): CheckpointRow[] => all<Record<string, string | number | null>>("select * from record_checkpoints where agent_id = ? order by n", agentId).map(checkpointRow),
    checkpointDoc: (agentId: string, n?: number): string | null =>
      (n === undefined ? one<{ doc: string }>("select doc from record_checkpoints where agent_id = ? order by n desc limit 1", agentId) : one<{ doc: string }>("select doc from record_checkpoints where agent_id = ? and n = ?", agentId, n))?.doc ?? null,
    latest: latestRow,
    /** For `hooks.delivered`: the delivery's payments are attested before the next schedule comes round. */
    afterDelivery(agentId: string) {
      return checkpoint(agentId, "delivery").catch((error: Error) => (log("record: checkpoint after a delivery failed", { agentId, error }), outcome(agentId, error)));
    },
    /**
     * Checkpoints at once (as `boot`), then every `every` milliseconds. An agent with no checkpoint yet, such as one
     * provisioned after boot, gets its first within `first` milliseconds.
     */
    start({ every = 3_600_000, refreshAfter = 86_400, first = 30_000 }: { every?: number; refreshAfter?: number; first?: number } = {}) {
      if (timer) return;
      void tick(refreshAfter, "boot");
      timer = setInterval(() => void tick(refreshAfter), every);
      timer.unref?.();
      newcomers = setInterval(() => void firsts(), first);
      newcomers.unref?.();
    },
    async stop() {
      if (timer) clearInterval(timer);
      if (newcomers) clearInterval(newcomers);
      timer = null;
      newcomers = null;
      await Promise.allSettled([...queues.values()]);
    },
  };
}

export type PublicRecord = ReturnType<typeof openRecord>;
