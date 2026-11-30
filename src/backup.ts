import { createHash } from "node:crypto";
import { existsSync, linkSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync } from "node:fs";
import type { Server } from "node:http";
import { join } from "node:path";
import { backup as copyStore, DatabaseSync } from "node:sqlite";
import { createAdaptorServer } from "@hono/node-server";
import { Hono } from "hono";
import type { PublicClient } from "viem";
import { operatorAuth } from "./access.ts";
import type { Config } from "./config.ts";
import type { Enclave } from "./enclave.ts";
import { DeskError } from "./errors.ts";
import { acceptProxied, proxyList } from "./limits.ts";
import type { Logger } from "./log.ts";
import { BackupError, backupFrames, EpochMismatch, occupied, RESTORING, restore, settleRestore, type BackupFile, type Sealer } from "./seal.ts";

const STAGING = ".backup-";
const STORE = "desk.sqlite";
// Files the desk holds only while it runs, or rewrites: write-ahead logs, locks, half-written temporaries.
const TRANSIENT = /(\.tmp|\.lock|-wal|-shm|-journal)$/;

/** Links every file under `dataDir` into `staging`, with its length now. A link shares the file: nothing is copied. */
function linkAll(dataDir: string, staging: string): BackupFile[] {
  const files: BackupFile[] = [];
  const walk = (at: string) => {
    for (const entry of readdirSync(join(dataDir, at), { withFileTypes: true })) {
      const name = at ? `${at}/${entry.name}` : entry.name;
      if (TRANSIENT.test(entry.name)) continue;
      if (!at && (entry.name === STORE || entry.name === "dev-seal.key" || entry.name === RESTORING || entry.name.startsWith(STAGING))) continue;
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
export async function archive({ dataDir, sealer, log }: { dataDir: string; sealer: Sealer; log: Logger }): Promise<ReadableStream<Uint8Array>> {
  const staging = mkdtempSync(join(dataDir, STAGING));
  // The staging folder links to the live files, so it is removed, never shredded: shredding would overwrite them.
  const remove = () => rmSync(staging, { recursive: true, force: true });
  const snapshot = new DatabaseSync(join(dataDir, STORE), { readOnly: true });
  let files: BackupFile[];
  try {
    snapshot.exec("begin");
    snapshot.prepare("select count(*) from sqlite_master").get();
    files = linkAll(dataDir, staging);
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
 * Removes the staging folders an interrupted backup left in the data directory. A restore that unpacked completely is
 * moved into place; one that did not is dropped. Runs before anything opens the data directory.
 */
export function tidy(dataDir: string, log: Logger) {
  if (!existsSync(dataDir)) return;
  for (const name of readdirSync(dataDir)) if (name.startsWith(STAGING)) rmSync(join(dataDir, name), { recursive: true, force: true });
  if (settleRestore(dataDir)) log.info("restore: finished moving the restored backup into place");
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
      const { at, files } = await restore(signedBody(body, digest), config.dataDir, enclave.sealer, enclave.sealerAt);
      log.info("restore: backup restored", { operator, at, files: files.length });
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
