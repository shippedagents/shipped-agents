import { createHash } from "node:crypto";
import { once } from "node:events";
import { closeSync, createWriteStream, existsSync, fsyncSync, linkSync, lstatSync, mkdirSync, mkdtempSync, openSync, readdirSync, renameSync, rmSync, statSync } from "node:fs";
import type { Server } from "node:http";
import { dirname, join, resolve } from "node:path";
import { finished } from "node:stream/promises";
import { backup as copyStore, DatabaseSync } from "node:sqlite";
import { createAdaptorServer } from "@hono/node-server";
import { Hono } from "hono";
import type { PublicClient } from "viem";
import { operatorAuth } from "./access.ts";
import { dropWaitingEvents } from "./alerts.ts";
import type { Config } from "./config.ts";
import type { Enclave } from "./enclave.ts";
import { DeskError } from "./errors.ts";
import { GROK_SCOPE } from "./grok/command.ts";
import { expireCodes } from "./invites.ts";
import { forgetNotices } from "./notices.ts";
import { acceptProxied, proxyList } from "./limits.ts";
import type { Logger } from "./log.ts";
import { BackupError, backupBlobs, backupFrames, EpochMismatch, filesUnder, isEnd, occupied, RESTORING, restore, settleRestore, shred, type BackupFile, type Sealer } from "./seal.ts";

const STAGING = ".backup-";
/** Where clients' sealed model keys are kept (src/modelkeys.ts). */
const MODEL_KEYS = "model-keys";

const STORE = "desk.sqlite";
// Files the desk holds only while it runs, or rewrites: write-ahead logs, locks, half-written temporaries.
const TRANSIENT = /(\.tmp|\.lock|-wal|-shm|-journal)$/;

/**
 * Links every file under `dataDir` into `staging`, with its length now. A link shares the file: nothing is copied.
 * `exclude`, the folder scheduled backups are kept in, is left out, so a backup never holds the ones before it.
 */
function linkAll(dataDir: string, staging: string, exclude: string | null): BackupFile[] {
  const files: BackupFile[] = [];
  const kept = exclude && resolve(exclude);
  const walk = (at: string) => {
    for (const entry of readdirSync(join(dataDir, at), { withFileTypes: true })) {
      const name = at ? `${at}/${entry.name}` : entry.name;
      if (TRANSIENT.test(entry.name)) continue;
      // Clients can replace or revoke externally billed credentials after a snapshot.
      if (!at && entry.name === MODEL_KEYS) continue;
      if (entry.name === GROK_SCOPE && /^secrets\/\d+$/.test(at)) continue;
      if (!at && (entry.name === STORE || entry.name === "dev-seal.key" || entry.name === RESTORING || entry.name.startsWith(STAGING))) continue;
      if (entry.isDirectory() && resolve(dataDir, name) === kept) continue;
      const to = join(staging, name);
      if (entry.isDirectory()) {
        mkdirSync(to, { mode: 0o700 });
        walk(name);
      } else if (entry.isFile()) {
        linkSync(join(dataDir, name), to);
        files.push({ name, path: to, size: statSync(to).size });
      }
    }
  };
  walk("");
  return files;
}

/**
 * A sealed backup of the data directory, streamed as it is sealed. The store and the files are taken at one moment:
 * sqlite's read snapshot opens and every file is linked into a staging folder on the data volume with its length, in
 * one synchronous step. Ledger appends and store writes run on this same thread, so none lands between the two, and a
 * restored desk's public record follows from its ledgers. The store is then copied from the snapshot in steps, so the
 * desk keeps serving while it is.
 */
export async function archive({ dataDir, sealer, log, exclude = null }: { dataDir: string; sealer: Sealer; log: Logger; exclude?: string | null }): Promise<ReadableStream<Uint8Array>> {
  const staging = mkdtempSync(join(dataDir, STAGING));
  // The staging folder links to the live files, so it is removed, never shredded: shredding would overwrite them.
  const remove = () => rmSync(staging, { recursive: true, force: true });
  const snapshot = new DatabaseSync(join(dataDir, STORE), { readOnly: true });
  let files: BackupFile[];
  try {
    snapshot.exec("begin");
    snapshot.prepare("select count(*) from sqlite_master").get();
    files = linkAll(dataDir, staging, exclude);
    const store = join(staging, STORE);
    await copyStore(snapshot, store);
    files.push({ name: STORE, path: store, size: statSync(store).size });
  } catch (error) {
    remove();
    throw error;
  } finally {
    snapshot.close();
  }

  const frames = backupFrames(files, sealer);
  let bytes = 0;
  let ended = false;
  const end = (error?: unknown) => {
    if (ended) return;
    ended = true;
    remove();
    if (error) log.error("ops: backup failed", { bytes, error });
    else log.info("ops: backup taken", { bytes, files: files.length });
  };
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const next = await frames.next();
        if (next.done) {
          end();
          controller.close();
          return;
        }
        bytes += next.value.length;
        controller.enqueue(next.value);
      } catch (error) {
        end(error);
        controller.error(error);
      }
    },
    async cancel() {
      end(new Error("The download stopped before the whole archive was sent."));
      await frames.return(undefined);
    },
  });
}

/**
 * Writes a backup as it arrives to `file`.part, and names it `file` only once its last frame is the archive's end and
 * it is on disk. Returns its size in bytes.
 */
export async function saveBackup(body: ReadableStream<Uint8Array>, file: string): Promise<number> {
  const part = `${file}.part`;
  const sink = createWriteStream(part, { mode: 0o600 });
  let bytes = 0;
  let last: Buffer | null = null;
  async function* written() {
    for await (const chunk of body) {
      if (!sink.write(chunk)) await once(sink, "drain");
      bytes += chunk.length;
      yield chunk;
    }
  }
  try {
    for await (const blob of backupBlobs(written())) last = blob;
    if (!last || !isEnd(last)) throw new Error("The archive is cut short: it has no end.");
    sink.end();
    await finished(sink);
    syncPath(part);
  } catch (error) {
    sink.destroy();
    rmSync(part, { force: true });
    throw error;
  }
  renameSync(part, file);
  syncPath(dirname(file));
  return bytes;
}

const syncPath = (path: string) => {
  const fd = openSync(path, "r");
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
};

/** Scheduled backups kept at once; an older one is removed when a new one is kept. */
export const BACKUPS_KEPT = 3;
const BACKUP_NAME = /^desk-\d{8}T\d{6}Z\.backup$/;

/**
 * Backups on a schedule: every `every` seconds, a sealed archive of the data directory into `dir`, as `ops backup`
 * takes one, written whole before it counts. The newest BACKUPS_KEPT are kept. The schedule follows the newest backup
 * in `dir`, so a restart neither repeats nor skips one. With `every` 0 nothing is scheduled.
 */
export function backupSchedule({ dataDir, dir, every, sealer, log, now = () => Math.floor(Date.now() / 1000) }: { dataDir: string; dir: string; every: number; sealer: Sealer; log: Logger; now?: () => number }) {
  const kept = () => (existsSync(dir) ? readdirSync(dir).filter((name) => BACKUP_NAME.test(name)).sort() : []);
  /** When the newest backup in `dir` was written, in seconds, or null when there is none. */
  const newest = () => {
    const name = kept().at(-1);
    return name ? Math.floor(statSync(join(dir, name)).mtimeMs / 1000) : null;
  };
  let running: Promise<string | null> | null = null;

  async function take(): Promise<string> {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    for (const name of readdirSync(dir)) if (name.endsWith(".backup.part")) rmSync(join(dir, name), { force: true });
    const file = join(dir, `desk-${new Date(now() * 1000).toISOString().replace(/[-:]|\.\d+/g, "")}.backup`);
    const bytes = await saveBackup(await archive({ dataDir, sealer, log, exclude: dir }), file);
    for (const name of kept().slice(0, -BACKUPS_KEPT)) rmSync(join(dir, name), { force: true });
    log.info("backup: scheduled backup kept", { file, bytes });
    return file;
  }

  /** Takes a backup when the newest is `every` seconds old or there is none; at most one at a time. */
  function due(): Promise<string | null> {
    if (running) return running;
    const last = newest();
    if (last !== null && now() - last < every) return Promise.resolve(null);
    running = take()
      .catch((error: Error) => {
        log.error("backup: scheduled backup failed", { dir, error });
        return null;
      })
      .finally(() => (running = null));
    return running;
  }

  return {
    every,
    dir,
    newest,
    due,
    /** Checks once a minute whether a backup is due. Nothing runs with `every` 0. */
    start() {
      if (!every) return { stop: () => {} };
      const timer = setInterval(() => void due(), 60_000);
      timer.unref?.();
      void due();
      return { stop: () => clearInterval(timer) };
    },
  };
}

export type BackupSchedule = ReturnType<typeof backupSchedule>;

/** The temporary copy a sealed write makes next to its file (src/seal.ts writeAtomic), and a secret's spare name. */
const LEFT_BY_A_CRASH = /^(?:.+\.sealed|dev-seal\.key)\.[0-9a-f]{12}\.tmp$/;

/**
 * Removes the staging folders an interrupted backup left in the data directory, and the temporary files of sealed
 * writes a crash cut short. A restore that unpacked completely is moved into place; one that did not is dropped. Runs
 * before anything opens the data directory.
 */
export function tidy(dataDir: string, log: Logger) {
  if (!existsSync(dataDir)) return;
  for (const name of readdirSync(dataDir)) if (name.startsWith(STAGING)) rmSync(join(dataDir, name), { recursive: true, force: true });
  if (settleRestore(dataDir)) {
    log.info("restore: finished moving the restored backup into place");
    dropRestoredAlerts(dataDir, log);
  }
  const left = leftByACrash(dataDir);
  // The only name of its bytes, such as a secret's old value, is shredded as the vault does; a spare name that still
  // links to the live file is only unlinked, since shredding it would destroy the live file.
  for (const path of left) (lstatSync(path).nlink === 1 ? shred : rmSync)(path);
  if (left.length) log.info("tidy: removed temporary files a crash left", { files: left.length });
}

/** The data folder's crash-left temporary files, in folders only: a link to a folder outside it is never followed. */
function leftByACrash(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return leftByACrash(path);
    return entry.isFile() && LEFT_BY_A_CRASH.test(entry.name) ? [path] : [];
  });
}

/** A restored store's alert events wait for a webhook on behalf of a desk that no longer exists, so they are dropped. */
function dropRestoredAlerts(dataDir: string, log: Logger) {
  if (!existsSync(join(dataDir, STORE))) return;
  const db = new DatabaseSync(join(dataDir, STORE));
  try {
    log.info("restore: dropped the alert events the backup held", { events: dropWaitingEvents(db) });
  } finally {
    db.close();
  }
}

/**
 * Restores a backup into the data directory. The backup cannot say which invite codes were spent after it was taken,
 * so every code it held expires: at the earliest of its own expiry, the backup's time and now, since either clock may
 * run ahead of the other, and all of them when the backup names no time. Nor can it say which clients' model keys were
 * replaced or removed since, so none of them is restored: each client stores its key again. Nor which email updates were
 * stopped or sent since, so every pending request is forgotten; the stops it held stay. All of it happens in the staged
 * copy before it is marked complete, so a restart at any point after boots a desk with none of it.
 */
export function restoreBackup(source: AsyncIterable<Uint8Array> | Iterable<Uint8Array>, dataDir: string, enclave: Pick<Enclave, "sealer" | "sealerAt">, log: Logger, now: () => number = () => Math.floor(Date.now() / 1000), limit?: { bytes: number; files: number }) {
  return restore(source, dataDir, enclave.sealer, enclave.sealerAt, (staging, at) => {
    const keys = filesUnder(join(staging, MODEL_KEYS)).length;
    if (keys) log.info("restore: left out the clients' model keys the backup held; each client stores its key again", { keys });
    shred(join(staging, MODEL_KEYS));
    const secrets = join(staging, "secrets");
    if (existsSync(secrets)) {
      for (const seat of readdirSync(secrets, { withFileTypes: true })) {
        if (seat.isDirectory() && /^\d+$/.test(seat.name)) shred(join(secrets, seat.name, GROK_SCOPE));
      }
    }
    if (!existsSync(join(staging, STORE))) return;
    const db = new DatabaseSync(join(staging, STORE));
    try {
      log.info("restore: expired the invite codes the backup held; make new ones for anyone who still needs one", { codes: expireCodes(db, Math.min(at ?? 0, now())), backupAt: at });
      // Nor which email updates were stopped, confirmed or sent since: every pending one is forgotten. Stops stay.
      const requests = forgetNotices(db);
      if (requests) log.info("restore: forgot the email update requests the backup held; their clients ask again on their next hire", { requests });
      // The original desk may have sent a queued launch after taking this snapshot.
      if (db.prepare("select 1 from pragma_table_info('tasks') where name = 'grok_launch'").get()) {
        db.exec("update tasks set grok_launch = null where grok_launch is not null");
      }
    } finally {
      db.close();
    }
  }, limit);
}

/** The request body, failing at its end unless it hashes to the digest the operator signed. */
async function* signedBody(body: ReadableStream<Uint8Array>, digest: string) {
  const hash = createHash("sha256");
  for await (const chunk of body) {
    hash.update(chunk);
    yield chunk;
  }
  if (hash.digest("hex") !== digest) throw new BackupError("The archive is not the one the operator signed.");
}

/**
 * Before the desk makes any key, with SA_RESTORE set and nothing in the data directory: wait for an operator to send
 * a backup (`ops restore`), restore it, and return so the desk boots from it. Until then the desk's port answers
 * /health, /ready, `GET /v1/config` (its public URL, which `ops restore` signs for) and `POST /v1/ops/restore` only.
 * A data directory that holds a desk boots as it is.
 */
export async function awaitRestore({ config, enclave, reads, log }: { config: Config; enclave: Pick<Enclave, "sealer" | "sealerAt">; reads: Pick<PublicClient, "verifyMessage" | "getCode">; log: Logger }) {
  const holding = occupied(config.dataDir);
  if (holding.length) {
    log.info("restore: the data directory holds a desk, which starts as it is");
    return;
  }
  if (!config.operators.length) throw new Error("SA_RESTORE is set and SA_OPERATORS is empty, so no operator could send the backup.");
  const auth = operatorAuth({ db: new DatabaseSync(":memory:"), reads, operators: config.operators, desk: config.publicUrl });
  let done!: () => void;
  const restored = new Promise<void>((resolve) => (done = resolve));
  let busy = false;

  const app = new Hono();
  app.onError((error, c) => {
    if (error instanceof DeskError) return c.json({ error: error.code, detail: error.message }, error.status as 400);
    log.error("restore: request failed", { error });
    return c.json({ error: "internal", detail: "Something went wrong on our side. Try again in a minute." }, 500);
  });
  app.get("/health", (c) => c.json({ ok: true as const }));
  app.get("/ready", (c) => c.json({ ok: false, checks: { restore: { ok: false, detail: "Waiting for a backup: send one with ops restore." } } }, 503));
  app.get("/v1/config", (c) => c.json({ publicUrl: config.publicUrl }));
  app.post("/v1/ops/restore", async (c) => {
    const digest = c.req.header("x-body-sha256") ?? "";
    if (!/^[0-9a-f]{64}$/.test(digest)) throw new DeskError(400, "bad_request", "Send the archive's sha256 in X-Body-Sha256, as ops restore does.");
    const operator = await auth.check({ method: "POST", path: "/v1/ops/restore", digest, headers: c.req.raw.headers });
    const body = c.req.raw.body;
    if (!body) throw new DeskError(400, "bad_request", "Send the archive as the request body.");
    if (busy) throw new DeskError(409, "busy", "A backup is being restored now. Wait for it to finish before sending another.");
    busy = true;
    try {
      const { at, files } = await restoreBackup(signedBody(body, digest), config.dataDir, enclave, log);
      log.info("restore: backup restored", { operator, at, files: files.length });
      dropRestoredAlerts(config.dataDir, log);
      done();
      c.header("connection", "close");
      return c.json({ restored: { at, files: files.length } });
    } catch (error) {
      log.warn("restore: backup refused", { operator, error });
      if (error instanceof BackupError || error instanceof EpochMismatch) throw new DeskError(400, "bad_backup", error.message);
      throw error;
    } finally {
      busy = false;
    }
  });
  app.notFound((c) => c.json({ error: "restoring", detail: "This desk is waiting for a backup and serves nothing else yet." }, 503));

  const server = createAdaptorServer({ fetch: app.fetch }) as Server;
  // A backup can take a while to upload; Node's five-minute default would cut it off.
  server.requestTimeout = 3_600_000;
  if (config.proxyProtocol) acceptProxied(server, proxyList(config.trustedProxies));
  await new Promise<void>((resolve) => server.listen(config.port, config.host, resolve));
  log.warn("restore: waiting for a backup", { port: config.port });
  await restored;
  await new Promise<void>((resolve) => {
    server.close(() => resolve());
    server.closeIdleConnections();
  });
}
