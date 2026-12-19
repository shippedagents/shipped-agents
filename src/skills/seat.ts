import type { DatabaseSync } from "node:sqlite";
import type { Context, Hono } from "hono";
import type { Address, Hex } from "viem";
import { z } from "zod";
import { canonical, hashJson } from "@shippedcalls/sdk";
import { blocks, type Policy } from "../policy.ts";
import type { Sealer } from "../seal.ts";
import type { Vault } from "../secrets.ts";
import type { TaskRow } from "../store.ts";
import { TERMS_V2, type CatalogPin, type Terms } from "../quote.ts";
import { SESSION_HEADER } from "../sessions.ts";
import { EMPTY_SKILLS, skillLine, type SkillLoad } from "./chain.ts";
import { checkSkill, fromBundle, type Entry, type Problem } from "./check.ts";
import { ATTACHED, BUILTIN_DIR, installed, installSkill, loadSkills, removeSkill, uploads, wipeUploads, type CatalogSkill, type Library, type Loaded, type Source } from "./load.ts";
import { answer, bodyOf, HttpError, seatMessage, signatures, signedBody, type Verify } from "./signed.ts";
import { existsSync, readdirSync } from "node:fs";

const SCHEMA = `
create table if not exists seat_catalog (
  agent_id text not null, product text not null, version integer not null, selected_at integer not null,
  primary key (agent_id, product)
);
create table if not exists seat_adopted (agent_id text primary key, at integer not null);
create table if not exists skill_record (
  id integer primary key autoincrement, agent_id text not null, at integer not null, action text not null,
  source text not null, name text not null, version text not null, hash text not null, product_version integer
);
create index if not exists skill_record_agent on skill_record(agent_id, id);
create table if not exists skill_chain (
  agent_id text not null, n integer not null, engagement text not null, kind text not null, name text not null,
  skill_hash text not null, line text not null, hash text not null,
  primary key (agent_id, n), unique (agent_id, engagement, kind, name, skill_hash)
);
`;

/** What happened to a skill on an agent: put there by the client, picked from the catalog, or read from it on a job. */
export type RecordAction = "installed" | "updated" | "selected" | "loaded" | "used" | "removed" | "released";

export interface RecordEntry {
  at: number;
  action: RecordAction;
  source: Source;
  name: string;
  version: string;
  hash: Hex;
  /** The catalog version, for catalog skills. */
  productVersion: number | null;
}

export interface SkillRecord {
  /** The skills the agent loads now, each with its hash. */
  current: Omit<RecordEntry, "action">[];
  /** Every change, newest first. */
  history: RecordEntry[];
}

/** The parts of the catalog the seat needs. `openCatalog` provides them. */
export interface CatalogSource {
  live(): CatalogSkill[];
  skillAt(id: string, version: number, agreed?: boolean): CatalogSkill | null;
}

export interface SeatSkillsOptions {
  db: DatabaseSync;
  dataDir: string;
  catalog: CatalogSource;
  /** For the names of a seat's stored secrets, shown to the model per skill. */
  vault?: Vault;
  /** Seals the seat's uploads at rest and opens them to load. */
  sealer: Sealer;
  policy?: Policy;
  builtinDir?: string;
  now?: () => number;
}

interface RecordRow {
  at: number;
  action: RecordAction;
  source: Source;
  name: string;
  version: string;
  hash: Hex;
  product_version: number | null;
}

export class SeatSkillError extends Error {
  readonly status: number;
  readonly code: string;
  readonly problems: Problem[];
  constructor(status: number, code: string, message: string, problems: Problem[] = []) {
    super(message);
    this.status = status;
    this.code = code;
    this.problems = problems;
  }
}

type TaskLike = Pick<TaskRow, "product" | "agent_id" | "engagement_id">;

/**
 * A seat's skills: its client's uploads, the catalog skills its client picked (pinned to the version picked until the
 * client moves it on), and the built-ins. Jobs and runs in the shared pool load the built-ins whole and offer every
 * listed catalog skill by name and description, with the body behind `skill_read`.
 *
 * Every change is recorded with the skill's hash and version, for the agent's public record.
 */
export function seatSkills({ db, dataDir, catalog, vault, sealer, policy, builtinDir = BUILTIN_DIR, now = () => Math.floor(Date.now() / 1000) }: SeatSkillsOptions) {
  db.exec(SCHEMA);
  const one = <T>(sql: string, ...args: (string | number | null)[]) => db.prepare(sql).get(...args) as T | undefined;
  const all = <T>(sql: string, ...args: (string | number | null)[]) => db.prepare(sql).all(...args) as T[];
  const run = (sql: string, ...args: (string | number | null)[]) => db.prepare(sql).run(...args);

  const note = (agentId: string, action: RecordAction, source: Source, name: string, version: string, hash: string, productVersion: number | null = null) =>
    run("insert into skill_record (agent_id, at, action, source, name, version, hash, product_version) values (?, ?, ?, ?, ?, ?, ?, ?)", agentId, now(), action, source, name, version, hash, productVersion);
  const last = (agentId: string, source: Source, name: string) => one<RecordRow>("select * from skill_record where agent_id = ? and source = ? and name = ? and action != 'used' order by id desc limit 1", agentId, source, name);

  const selections = (agentId: string) => all<{ product: string; version: number; selected_at: number }>("select product, version, selected_at from seat_catalog where agent_id = ? order by product", agentId);
  const builtinNames = () => (existsSync(builtinDir) ? readdirSync(builtinDir).filter((n) => !n.startsWith(".") && !ATTACHED.includes(n)) : []);

  const liveOf = (product: string) => catalog.live().find((c) => c.product.id === product) ?? null;

  /** Runs `work` in one transaction, or in a savepoint of the one already open. */
  function atomic(work: () => void) {
    const nested = db.isTransaction;
    db.exec(nested ? "savepoint chain" : "begin");
    try {
      work();
      db.exec(nested ? "release chain" : "commit");
    } catch (error) {
      db.exec(nested ? "rollback to chain; release chain" : "rollback");
      throw error;
    }
  }

  const chainHead = (agentId: string) => {
    const tip = one<{ n: number; hash: Hex }>("select n, hash from skill_chain where agent_id = ? order by n desc limit 1", agentId);
    return tip ? { count: tip.n + 1, head: tip.hash } : EMPTY_SKILLS;
  };

  /**
   * Of the skills `named` by a hire's terms, appends to the skill chain each this load took at the hash the terms give,
   * once per hire. `record` writes the agent's record of the same load; both go in one transaction, so neither is
   * written without the other.
   */
  function chainLoads(agentId: string, engagement: string | null, named: (Omit<SkillLoad, "engagement"> & { recorded: string })[], loaded: Loaded, record: (skill: Loaded["active"][number]) => void = () => {}) {
    if (engagement === null) return;
    for (const want of named) {
      const skill = loaded.active.find((s) => s.source === want.kind && s.name === want.name && s.hash.toLowerCase() === want.skillHash.toLowerCase());
      if (!skill || one("select 1 from skill_chain where agent_id = ? and engagement = ? and kind = ? and name = ? and skill_hash = ?", agentId, engagement, want.kind, want.recorded, want.skillHash.toLowerCase())) continue;
      atomic(() => {
        record(skill);
        const { count, head } = chainHead(agentId);
        const line = skillLine(agentId, count, head, { kind: want.kind, name: want.recorded, skillHash: want.skillHash, catalogVersion: want.catalogVersion, version: want.version, engagement });
        run("insert into skill_chain (agent_id, n, engagement, kind, name, skill_hash, line, hash) values (?, ?, ?, ?, ?, ?, ?, ?)", agentId, line.n, engagement, line.kind, line.name, line.skillHash, canonical(line), line.hash);
      });
    }
  }

  /**
   * What a hire's terms name: a job's or a seat's catalog pins, and a seat's own skills by name and hash. `recorded` is
   * the name the public skill chain carries: a seat's own skill is recorded by its hash when the terms keep its name
   * private (v2).
   */
  const namedBy = (terms: Pick<Terms, "catalog" | "uploads"> & { format?: Terms["format"] } | undefined): (Omit<SkillLoad, "engagement"> & { recorded: string })[] => [
    ...(terms?.catalog ?? []).map((pin) => ({ kind: "catalog" as const, name: pin.id, recorded: pin.id, skillHash: pin.hash as Hex, catalogVersion: pin.version, version: pin.skillVersion })),
    ...(terms?.uploads ?? []).map((u) => ({ kind: "upload" as const, name: u.name, recorded: terms?.format === TERMS_V2 ? u.hash.toLowerCase() : u.name, skillHash: u.hash as Hex, catalogVersion: null, version: null })),
  ];

  /** Records the built-ins the agent loads whenever their hash changes, so a runtime upgrade shows on the record. */
  function noteBuiltins(agentId: string, loaded: Loaded) {
    for (const skill of loaded.active) {
      if (skill.source !== "built-in") continue;
      const prev = last(agentId, "built-in", skill.name);
      if (!prev || prev.hash !== skill.hash) note(agentId, "loaded", "built-in", skill.name, skill.version, skill.hash);
    }
  }

  /** The version a quote pinned, when it still loads with the hash the quote named; else none. */
  const pinned = (pin: CatalogPin, agreed = false) => {
    const at = catalog.skillAt(pin.id, pin.version, agreed);
    return at && at.hash.toLowerCase() === pin.hash.toLowerCase() ? at : null;
  };

  /**
   * A seat bought with catalog skills in its quote starts with them selected, once: at the version each was quoted at
   * (`CatalogPin`), or the version listed now for quotes that named a skill by id alone.
   */
  function adopt(agentId: string, skills: readonly (string | CatalogPin)[]) {
    if (one("select 1 from seat_adopted where agent_id = ?", agentId)) return;
    run("insert into seat_adopted (agent_id, at) values (?, ?)", agentId, now());
    const own = new Set(uploads(dataDir, agentId));
    for (const skill of skills) {
      // A pick withdrawn since the seat was paid is still recorded, then stops loading as every withdrawn pick does.
      const at = typeof skill === "string" ? liveOf(skill) : pinned(skill, true);
      if (!at || own.has(at.product.id)) continue;
      run("insert or ignore into seat_catalog (agent_id, product, version, selected_at) values (?, ?, ?, ?)", agentId, at.product.id, at.product.version, now());
      note(agentId, "selected", "catalog", at.product.id, at.skillVersion, at.hash, at.product.version);
    }
  }


  /** Counts each catalog skill an agent reads in the shared pool once per version, as used. */
  function tracked(agentId: string, library: Library, loaded: Loaded): Library {
    return {
      ...library,
      read(name, path, offset) {
        const result = library.read(name, path, offset);
        const skill = loaded.active.find((s) => s.name === name);
        if (skill?.source === "catalog" && skill.mode === "index" && !one("select 1 from skill_record where agent_id = ? and action = 'used' and name = ? and hash = ?", agentId, name, skill.hash)) {
          note(agentId, "used", "catalog", name, skill.version, skill.hash, skill.product!.version);
        }
        return result;
      },
    };
  }

  const jobSet = (pins: readonly CatalogPin[]) => loadSkills({ dataDir, builtinDir, catalog: pins.flatMap((pin) => pinned(pin, true) ?? []), policy });

  const api = {
    adopt,
    chainHead,

    /** Whether a job with these catalog skills loads the skill with this hash in full: a built-in, or one it names. */
    jobSkill: (pins: readonly CatalogPin[], hash: Hex) => jobSet(pins).active.some((skill) => skill.mode === "full" && skill.hash.toLowerCase() === hash.toLowerCase()),

    /** The agent's skill chain, one canonical JSON line each. */
    chainExport: (agentId: string) => all<{ line: string }>("select line from skill_chain where agent_id = ? order by n", agentId).map((r) => `${r.line}\n`).join(""),

    /**
     * The skill set for one task, in the shape the worker's `SkillSource` returns, plus MCP servers and the library. A
     * seat's picks from its quote were adopted when it opened, so a client who removed them, or deleted the seat's data,
     * does not get them back here.
     */
    load(task: TaskLike, terms?: Pick<Terms, "catalog" | "uploads"> & { format?: Terms["format"] }): Loaded {
      const agentId = task.agent_id;
      let loaded: Loaded;
      if (task.product === "job" && terms?.catalog) {
        // A job loads the catalog skills its terms name, each at its pinned version, and no others. It runs only once
        // its agent posted its bond (`gone` gives it up before then), so a later withdrawal leaves it the version agreed.
        // Terms from before jobs named skills carry no list, and their jobs read the catalog's index as runs do.
        const picked = terms.catalog.map((pin) => ({ pin, at: pinned(pin, true) }));
        loaded = loadSkills({ dataDir, builtinDir, catalog: picked.flatMap((p) => (p.at ? [p.at] : [])), policy });
        for (const { pin } of picked.filter((p) => !p.at)) loaded.skipped.push({ name: pin.id, reason: `The catalog no longer offers it at version ${pin.version}, the version this job's terms name.` });
        const used = (skill: Loaded["active"][number]) => {
          if (!one("select 1 from skill_record where agent_id = ? and action = 'used' and name = ? and hash = ?", agentId, skill.name, skill.hash)) note(agentId, "used", "catalog", skill.name, skill.version, skill.hash, skill.product!.version);
        };
        chainLoads(agentId, task.engagement_id, namedBy(terms), loaded, used);
      } else if (task.product === "seat") {
        const picked: CatalogSkill[] = [];
        for (const s of selections(agentId)) {
          const at = catalog.skillAt(s.product, s.version);
          if (at) picked.push(at);
        }
        const secrets = vault ? vault.list(agentId).filter((s) => !s.unreadable).map(({ skill, name }) => ({ skill, name })) : [];
        loaded = loadSkills({ dataDir, agentId, sealer, builtinDir, catalog: picked, secrets, policy });
        const missing = selections(agentId).filter((s) => !picked.some((p) => p.product.id === s.product));
        for (const s of missing) loaded.skipped.push({ name: s.product, reason: "Its publisher withdrew it from the catalog, so it no longer loads." });
        chainLoads(agentId, task.engagement_id, namedBy(terms), loaded);
      } else {
        loaded = loadSkills({ dataDir, builtinDir, index: catalog.live(), policy });
      }
      noteBuiltins(agentId, loaded);
      return { ...loaded, library: tracked(agentId, loaded.library, loaded) };
    },

    /**
     * The system-prompt text of the skills a job or a run with `terms` loads, as `load` would give it, without recording
     * anything: what sizes its first request at the quote.
     */
    preview(terms: Pick<Terms, "product" | "catalog">): string {
      if (terms.product === "job" && terms.catalog) return jobSet(terms.catalog).prompt;
      return loadSkills({ dataDir, builtinDir, index: catalog.live(), policy }).prompt;
    },

    /**
     * Why a job cannot start with the catalog skills its terms name, in words for its client, or null when every one
     * still loads at its version.
     */
    gone(terms: Pick<Terms, "catalog">): string | null {
      const pin = (terms.catalog ?? []).find((p) => !pinned(p));
      if (!pin) return null;
      const now = liveOf(pin.id);
      const listed = now ? ` Version ${now.product.version} is listed now: read it in the catalog, then ask for a new quote.` : " It was withdrawn from the catalog.";
      return `This job names the catalog skill ${pin.id} at version ${pin.version}, which is no longer offered, so the agent posted no bond and gave the job up. Shipped's registry credited your whole payment back to you, to withdraw from there.${listed}`;
    },

    /** For `createWorker({ skills })`. */
    source() {
      return (task: TaskLike, terms: Pick<Terms, "catalog" | "uploads"> & { format?: Terms["format"] }) => api.load(task, terms);
    },

    list(agentId: string) {
      const own = installed(dataDir, agentId, sealer).map(({ name, checked }) => ({ name, version: checked.manifest?.version ?? null, hash: checked.hash, loads: checked.ok, problems: checked.ok ? [] : checked.problems }));
      const picked = selections(agentId).map((s) => {
        const at = catalog.skillAt(s.product, s.version);
        const live = liveOf(s.product);
        return { name: s.product, version: s.version, hash: at?.hash ?? null, selectedAt: s.selected_at, latest: live?.product.version ?? null, loads: Boolean(at) };
      });
      return { builtIn: builtinNames().sort(), uploads: own, catalog: picked };
    },

    /** Installs or replaces one of the seat's own skills and records its new hash. */
    install(agentId: string, entries: Entry[]) {
      const checked = checkSkill(entries);
      const name = checked.manifest?.name;
      if (name && one("select 1 from seat_catalog where agent_id = ? and product = ?", agentId, name)) {
        throw new SeatSkillError(409, "name_taken", `This seat uses the catalog skill ${name}. Remove it first, or give your skill another name.`);
      }
      if (checked.ok && policy && checked.manifest!.payees.some((payee) => blocks(policy, payee))) {
        throw new SeatSkillError(422, "skill_refused", "The skill was not installed: 1 problem.", [{ path: "shipped.json", message: "A payee is not allowed." }]);
      }
      const before = name ? last(agentId, "upload", name) : undefined;
      const result = installSkill(dataDir, agentId, entries, sealer, builtinDir);
      if (!result.ok) throw new SeatSkillError(422, "skill_refused", `The skill was not installed: ${result.problems.length} ${result.problems.length === 1 ? "problem" : "problems"}.`, result.problems);
      note(agentId, before && before.action !== "removed" ? "updated" : "installed", "upload", result.manifest!.name, result.manifest!.version, result.hash!);
      return result;
    },

    /** Picks a listed catalog skill, or moves a picked one to the version listed now, or to the version `pin` names. */
    select(agentId: string, product: string, pin?: CatalogPin) {
      const live = pin ? pinned(pin) : liveOf(product);
      if (!live && !pin) throw new SeatSkillError(404, "not_listed", `Nothing is listed in the catalog as ${product}.`);
      if (!live) throw new SeatSkillError(404, "not_listed", `The catalog no longer offers ${product} at version ${pin!.version}.`);
      if (uploads(dataDir, agentId).includes(product)) throw new SeatSkillError(409, "name_taken", `This seat has its own skill named ${product}. Remove it first.`);
      if (builtinNames().includes(product)) throw new SeatSkillError(409, "name_taken", `${product} is a built-in skill.`);
      const prev = one<{ version: number }>("select version from seat_catalog where agent_id = ? and product = ?", agentId, product);
      if (prev?.version === live.product.version) return { name: product, version: live.product.version, hash: live.hash, changed: false };
      run("insert into seat_catalog (agent_id, product, version, selected_at) values (?, ?, ?, ?) on conflict (agent_id, product) do update set version = excluded.version, selected_at = excluded.selected_at", agentId, product, live.product.version, now());
      note(agentId, prev ? "updated" : "selected", "catalog", product, live.skillVersion, live.hash, live.product.version);
      return { name: product, version: live.product.version, hash: live.hash, changed: true };
    },

    /** Removes one of the seat's own skills or a picked catalog skill. */
    remove(agentId: string, name: string) {
      const picked = one<{ version: number }>("select version from seat_catalog where agent_id = ? and product = ?", agentId, name);
      if (picked) {
        const at = catalog.skillAt(name, picked.version);
        run("delete from seat_catalog where agent_id = ? and product = ?", agentId, name);
        const prev = last(agentId, "catalog", name);
        note(agentId, "removed", "catalog", name, prev?.version ?? "", at?.hash ?? prev?.hash ?? "", picked.version);
        return { removed: name };
      }
      const prev = last(agentId, "upload", name);
      if (!removeSkill(dataDir, agentId, name)) throw new SeatSkillError(404, "not_found", `This seat has no skill named ${name}.`);
      note(agentId, "removed", "upload", name, prev?.version ?? "", prev?.hash ?? "");
      return { removed: name };
    },

    /** Clears a released seat's uploads, picks and secrets before the agent is offered again. The record keeps its history. */
    release(agentId: string) {
      for (const name of uploads(dataDir, agentId)) api.remove(agentId, name);
      wipeUploads(dataDir, agentId);
      for (const s of selections(agentId)) api.remove(agentId, s.product);
      run("delete from seat_adopted where agent_id = ?", agentId);
      const secrets = vault?.wipeSeat(agentId) ?? 0;
      note(agentId, "released", "upload", "", "", "");
      return { secrets };
    },

    /** The agent's skills for its public record: what loads now, and every change with its time and hash. */
    /**
     * The agent's skill record. A seat's own skills carry names and versions its client chose, so the public record
     * (`named` false) shows each by its hash alone; the seat's holder reads them named.
     */
    record(agentId: string, { named = false }: { named?: boolean } = {}): SkillRecord {
      const own = (r: Pick<RecordRow, "source" | "name" | "version" | "hash">) => r.source === "upload" && !named;
      const view = (r: RecordRow): RecordEntry => ({ at: r.at, action: r.action, source: r.source, name: own(r) ? (r.hash ?? "") : r.name, version: own(r) ? "" : r.version, hash: r.hash, productVersion: r.product_version });
      const history = all<RecordRow>("select * from skill_record where agent_id = ? order by id desc limit 500", agentId).map(view);
      const release = one<{ id: number }>("select max(id) as id from skill_record where agent_id = ? and action = 'released'", agentId)?.id ?? 0;
      // Built-ins outlast a release; a seat's uploads and picks from before it do not.
      const latest = all<RecordRow & { id: number }>(
        "select * from skill_record where id in (select max(id) from skill_record where agent_id = ? and action not in ('used', 'released') group by source, name) order by source, name",
        agentId,
      );
      // A pick whose publisher withdrew it stays in the history and leaves what loads now.
      const loads = new Set(selections(agentId).filter((s) => catalog.skillAt(s.product, s.version)).map((s) => s.product));
      const current = latest
        .filter((r) => r.action !== "removed" && (r.source === "built-in" || r.id > release) && (r.source !== "catalog" || loads.has(r.name)))
        .map((r) => ({ at: r.at, source: r.source, name: own(r) ? r.hash : r.name, version: own(r) ? "" : r.version, hash: r.hash, productVersion: r.product_version }));
      return { current, history };
    },
  };
  return api;
}

export type SeatSkills = ReturnType<typeof seatSkills>;

/** The skill record lookup the public pages take: `skillRecord(seatSkills)(agentId)`. */
export const skillRecord = (skills: SeatSkills) => (agentId: string) => skills.record(agentId);

export interface SeatSkillRoutes {
  skills: SeatSkills;
  db: DatabaseSync;
  /** The desk's public address, which every action names. */
  desk: string;
  /** The wallet that holds the seat now. Throw an error with status and code when nobody does. */
  seatClient: (agentId: string) => Promise<Address>;
  verify?: Verify;
  now?: () => number;
  /** Lets the seat's holder through on a read proof or a read session; throws for anyone else. */
  reader?: (c: Context, agentId: string, options: { session: boolean }) => Promise<unknown>;
}

/**
 * Signed by the seat's client (EIP-191, the seat message scheme):
 * - `POST /v1/seats/:agentId/skills` `{ bundle, at, signature }` over `hashJson(bundle)`: install or replace an upload
 * - `POST /v1/seats/:agentId/skills/catalog` `{ product, at, signature }` over `hashJson({ action: "skill.select", product })`
 * - `POST /v1/seats/:agentId/skills/:name/remove` `{ at, signature }` over `hashJson({ action: "skill.remove", name })`
 * Public: `GET /v1/seats/:agentId/skills` (what the seat loads) and `GET /v1/agents/:agentId/skills` (the record), each
 * with a seat's own skills by hash alone. The seat's holder, on a read proof or a read session, reads the first with
 * their names and versions.
 */
export function mountSeatSkills(app: Hono, { skills, db, desk, seatClient, verify, now, reader }: SeatSkillRoutes) {
  const signed = signatures(db, { verify, now });
  const authorize = async (agentId: string, at: number, signature: string, contentHash: string) => {
    if (!/^\d+$/.test(agentId)) throw new HttpError(404, "no_seat", "No seat has that id.");
    await signed.check(await seatClient(agentId), seatMessage(agentId, desk, at, contentHash), at, signature);
  };
  const fail = (c: Parameters<typeof answer>[0], error: unknown) => {
    if (error instanceof SeatSkillError) return c.json({ error: error.code, detail: error.message, ...(error.problems.length ? { problems: error.problems } : {}) }, error.status as 400);
    return answer(c, error);
  };

  app.get("/v1/agents/:agentId/skills", (c) => c.json(skills.record(c.req.param("agentId"))));
  app.get("/v1/seats/:agentId/skills", async (c) => {
    const agentId = c.req.param("agentId");
    const holder = Boolean(reader && (c.req.header("x-wallet") || c.req.header(SESSION_HEADER)));
    if (holder) await reader!(c, agentId, { session: true });
    return c.json({ skills: skills.record(agentId, { named: holder }).current }, 200, holder ? { "cache-control": "private, no-store", vary: `x-wallet, x-wallet-at, x-wallet-signature, ${SESSION_HEADER}` } : {});
  });

  app.post("/v1/seats/:agentId/skills", async (c) => {
    try {
      const agentId = c.req.param("agentId");
      const body = signedBody.extend({ bundle: z.unknown() }).safeParse(await bodyOf(c));
      if (!body.success) throw new HttpError(400, "bad_request", "Send { bundle: { files: [{ path, content }] }, at, signature }. skills pack writes the bundle.");
      await authorize(agentId, body.data.at, body.data.signature, hashJson(body.data.bundle));
      let entries;
      try {
        entries = fromBundle(body.data.bundle);
      } catch {
        throw new HttpError(400, "bad_bundle", "The bundle is { files: [{ path, content }] } with each file's content in base64.");
      }
      const result = skills.install(agentId, entries);
      return c.json({ name: result.manifest!.name, version: result.manifest!.version, hash: result.hash, warnings: result.warnings, files: result.files }, 201);
    } catch (error) {
      return fail(c, error);
    }
  });

  app.post("/v1/seats/:agentId/skills/catalog", async (c) => {
    try {
      const agentId = c.req.param("agentId");
      const body = signedBody.extend({ product: z.string().min(1).max(64) }).safeParse(await bodyOf(c));
      if (!body.success) throw new HttpError(400, "bad_request", "Send { product, at, signature }.");
      await authorize(agentId, body.data.at, body.data.signature, hashJson({ action: "skill.select", product: body.data.product }));
      return c.json(skills.select(agentId, body.data.product));
    } catch (error) {
      return fail(c, error);
    }
  });

  app.post("/v1/seats/:agentId/skills/:name/remove", async (c) => {
    try {
      const { agentId, name } = c.req.param();
      const body = signedBody.safeParse(await bodyOf(c));
      if (!body.success) throw new HttpError(400, "bad_request", "Send { at, signature }.");
      await authorize(agentId, body.data.at, body.data.signature, hashJson({ action: "skill.remove", name }));
      return c.json(skills.remove(agentId, name));
    } catch (error) {
      return fail(c, error);
    }
  });
}

