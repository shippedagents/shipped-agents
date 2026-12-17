import type { DatabaseSync } from "node:sqlite";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import type { Address, Hash, Hex, PrivateKeyAccount } from "viem";
import type { Sealer } from "../seal.ts";
import type { PartEntry, PartRecord } from "./manifest.ts";

/** A part between its hire starting and its work being done, as its client can follow it. */
export type PartState = "queued" | "working" | "delivered" | "not_delivered";

export interface PartRow {
  task_id: string;
  part: number;
  state: PartState;
  /** Which subagent works on it, from 1: a second takes over when the first stops without delivering. */
  try: number;
  subagent: string | null;
  key: Uint8Array | null;
  certificate: string | null;
  output: string | null;
  signature: string | null;
  record: string | null;
  why: string | null;
  started_at: number | null;
  ended_at: number | null;
}

/** How far a hire's parts are: how many stand where, and each one's state in order. */
export interface Progress {
  total: number;
  delivered: number;
  notDelivered: number;
  working: number;
  queued: number;
  parts: PartState[];
}

/** What a part's runs, usage and transcript are kept under: the task, the part and the try. */
export const partKey = (taskId: string, part: number, tried: number) => `${taskId}.${part}.${tried}`;
/** The task and the part a usage row is for; the part is null for a run of the task itself. */
export function ofKey(key: string): { taskId: string; part: number | null } {
  const [taskId, part] = key.split(".");
  return { taskId: taskId!, part: part === undefined ? null : Number(part) };
}

const schema = (db: DatabaseSync) =>
  db.exec(`
    create table if not exists subagents (
      task_id text not null, part integer not null, state text not null, try integer not null default 1, subagent text,
      key blob, certificate text, output text, signature text, record text, why text, started_at integer, ended_at integer,
      primary key (task_id, part)
    );
    create table if not exists subagent_revisions (task_id text not null, n integer not null, entry text not null, primary key (task_id, n));
  `);

/** A hire's parts as their client follows them, read without a sealer; null for a hire no subagent has begun. */
export function progressOf(db: DatabaseSync, taskId: string): Progress | null {
  schema(db);
  const rows = db.prepare("select state from subagents where task_id = ? order by part").all(taskId) as { state: PartState }[];
  if (!rows.length) return null;
  const count = (state: PartState) => rows.filter((r) => r.state === state).length;
  return { total: rows.length, delivered: count("delivered"), notDelivered: count("not_delivered"), working: count("working"), queued: count("queued"), parts: rows.map((r) => r.state) };
}

/** The parts at work and waiting to start, over every hire at work. */
export function partsNow(db: DatabaseSync): { working: number; queued: number } {
  schema(db);
  const count = (state: PartState) => Number((db.prepare("select count(*) as n from subagents p join tasks t on t.id = p.task_id where t.state = 'working' and p.state = ?").get(state) as { n: number }).n);
  return { working: count("working"), queued: count("queued") };
}

/** When a hire's first subagent started, or null before that. */
export function firstStart(db: DatabaseSync, taskId: string): number | null {
  schema(db);
  return (db.prepare("select min(started_at) as at from subagents where task_id = ?").get(taskId) as { at: number | null }).at;
}

/**
 * The parts of every hire worked by subagents. A subagent's key is made at random in the enclave as its part starts,
 * sealed like the agents' keys, used only to sign what that part delivers, and dropped once it has. It holds no money and
 * is on no registry.
 */
export function openParts(db: DatabaseSync, sealer: Sealer) {
  schema(db);
  const label = (taskId: string, part: number, tried: number) => `subagent:${partKey(taskId, part, tried)}`;
  const row = (taskId: string, part: number) => db.prepare("select * from subagents where task_id = ? and part = ?").get(taskId, part) as PartRow | undefined;
  const at = (taskId: string, part: number) => [taskId, part] as const;
  return {
    /** Lists the hire's parts once, each waiting its turn. */
    open(taskId: string, parts: number) {
      const add = db.prepare("insert into subagents (task_id, part, state) values (?, ?, 'queued') on conflict do nothing");
      for (let part = 1; part <= parts; part++) add.run(taskId, part);
    },
    rows: (taskId: string) => db.prepare("select * from subagents where task_id = ? order by part").all(taskId) as unknown as PartRow[],
    row: (taskId: string, part: number) => row(taskId, part)!,
    /** The key a part's subagent signs with, made on its first use and certified by `certify`. */
    async subagent(taskId: string, part: number, certify: (subagent: Address) => Promise<Hex>): Promise<PrivateKeyAccount> {
      const r = row(taskId, part)!;
      if (r.key && r.certificate) return privateKeyToAccount(sealer.open(r.key, label(taskId, part, r.try)).toString("utf8") as Hex);
      const secret = generatePrivateKey();
      const account = privateKeyToAccount(secret);
      const certificate = await certify(account.address);
      db.prepare("update subagents set subagent = ?, key = ?, certificate = ? where task_id = ? and part = ?").run(account.address, sealer.seal(Buffer.from(secret), label(taskId, part, r.try)), certificate, ...at(taskId, part));
      return account;
    },
    working: (taskId: string, part: number, now: number) => void db.prepare("update subagents set state = 'working', started_at = coalesce(started_at, ?), ended_at = null where task_id = ? and part = ? and state in ('queued', 'working')").run(now, ...at(taskId, part)),
    /** A restart or a pause leaves a part where it was: its next turn resumes it. */
    waiting: (taskId: string, part: number) => void db.prepare("update subagents set state = 'queued' where task_id = ? and part = ? and state = 'working'").run(...at(taskId, part)),
    /** The part's subagent stopped without delivering, and another takes it over, with a key of its own. */
    again: (taskId: string, part: number) => void db.prepare("update subagents set state = 'queued', try = try + 1, subagent = null, key = null, certificate = null, output = null, signature = null, record = null, why = null where task_id = ? and part = ?").run(...at(taskId, part)),
    /** What the part delivered is signed, and its key is gone. */
    delivered: (taskId: string, part: number, done: { output: Hash; signature: Hex; record: PartRecord }, now: number) =>
      void db.prepare("update subagents set state = 'delivered', output = ?, signature = ?, record = ?, why = null, key = null, ended_at = ? where task_id = ? and part = ?").run(done.output, done.signature, JSON.stringify(done.record), now, ...at(taskId, part)),
    /** The part a revision brought, as the manifest lists it: signed once, whatever restarts come before it is posted. */
    revision(taskId: string, n: number): PartEntry | null {
      const kept = db.prepare("select entry from subagent_revisions where task_id = ? and n = ?").get(taskId, n) as { entry: string } | undefined;
      return kept ? (JSON.parse(kept.entry) as PartEntry) : null;
    },
    keepRevision: (taskId: string, n: number, entry: PartEntry) => void db.prepare("insert into subagent_revisions (task_id, n, entry) values (?, ?, ?) on conflict do nothing").run(taskId, n, JSON.stringify(entry)),
    /** A revision brought the part a delivery in force: one nobody had delivered counts as delivered from then on. */
    revised: (taskId: string, part: number) => void db.prepare("update subagents set state = 'delivered', why = null where task_id = ? and part = ?").run(...at(taskId, part)),
    notDelivered: (taskId: string, part: number, why: string, now: number) => void db.prepare("update subagents set state = 'not_delivered', why = ?, key = null, ended_at = ? where task_id = ? and part = ?").run(why, now, ...at(taskId, part)),
  };
}

export type Parts = ReturnType<typeof openParts>;
