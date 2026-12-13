import { closeSync, constants, fstatSync, lstatSync, mkdtempSync, openSync, readSync, rmSync, statfsSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { isDeepStrictEqual } from "node:util";
import { canonical } from "@shippedcalls/sdk";
import { bytesToHex, hexToBytes, type Hex } from "viem";
import { z } from "zod";
import type { OperatorAuth } from "./access.ts";
import { restoreBackup } from "./backup.ts";
import type { Enclave } from "./enclave.ts";
import { DeskError } from "./errors.ts";
import { attributeFault, decodeAttestation, DSTACK_RUNTIME_EVENT, eventFault, parseQuote, replayRtmrs, reportDataOf, RUNTIME_ONCE, sha256Hex, verifyQuote, type Pins } from "./evidence.ts";
import { keystore } from "./keystore.ts";
import { silent, type Logger } from "./log.ts";
import { backupBlobs, header } from "./seal.ts";

const limit = { bytes: 16 * 1024 * 1024, files: 1024 };
const hex = z.string().regex(/^0x([0-9a-f]{2})+$/);
const statement = z.strictObject({
  format: z.literal("shipped-agents/backup-check/v1"),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
  nonce: z.string().regex(/^[A-Za-z0-9_-]{16,64}$/),
  backupAt: z.number().int().positive(),
  files: z.number().int().min(1).max(limit.files),
  wallets: z.number().int().min(2).max(limit.files),
});
export const backupReceipt = z.strictObject({
  statement,
  proof: z.strictObject({ type: z.literal("tdx"), quote: hex, attestation: hex }),
});

const tooLarge = () => new DeskError(413, "too_large", "A restore check takes up to 16 MiB.");
const invalid = () => new DeskError(400, "bad_backup", "The archive, store or wallet checks failed. Take a fresh backup and check again.");

function readBounded(path: string, maxBytes: number) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > maxBytes) throw tooLarge();
    const bytes = Buffer.alloc(stat.size + 1);
    let at = 0;
    while (at < bytes.length) {
      const n = readSync(fd, bytes, at, bytes.length - at, null);
      if (!n) break;
      at += n;
    }
    if (!at || at !== stat.size) throw invalid();
    return bytes.subarray(0, at);
  } finally {
    closeSync(fd);
  }
}

/** Check framing locally before signing or sending a file. The enclave authenticates its contents. */
export async function readBackup(path: string) {
  const sealed = readBounded(path, limit.bytes);
  let prefix = "";
  let i = 0;
  let ended = false;
  for await (const blob of backupBlobs([sealed])) {
    const { label } = header(blob);
    if (!i) prefix = /^(shipped-agents\/backup\/v2 [a-f0-9]{32}) 0 start$/.exec(label)?.[1] ?? "";
    if (ended || !prefix) throw invalid();
    ended = label === `${prefix} ${i} end`;
    if (!ended && label !== `${prefix} ${i} ${i ? "file" : "start"}`) throw invalid();
    i++;
  }
  if (!ended || i < 3) throw invalid();
  return sealed;
}

async function upload(body: ReadableStream<Uint8Array>, digest: string) {
  const reader = body.getReader();
  const buffer = Buffer.alloc(limit.bytes);
  let length = 0;
  let expired = false;
  const timer = setTimeout(() => {
    expired = true;
    void reader.cancel();
  }, 90_000);
  try {
    for (;;) {
      const chunk = await reader.read();
      if (expired) throw new DeskError(408, "timeout", "The backup did not arrive within 90 seconds.");
      if (chunk.done) break;
      if (length + chunk.value.length > limit.bytes) throw tooLarge();
      buffer.set(chunk.value, length);
      length += chunk.value.length;
    }
  } finally {
    clearTimeout(timer);
    reader.releaseLock();
  }
  const bytes = buffer.subarray(0, length);
  if (sha256Hex(bytes).slice(2) !== digest) throw invalid();
  return bytes;
}

function scratch() {
  const fs = statfsSync("/tmp");
  if (fs.type !== 0x01021994 || fs.bavail * fs.bsize < 3 * limit.bytes) throw new DeskError(503, "unavailable", "The restore check needs 48 MiB free in /tmp on tmpfs.");
  return "/tmp";
}

function boardFiles(dir: string) {
  try {
    if (!lstatSync(dir).isDirectory()) throw invalid();
    return ["board-identity.sealed", "board.sealed"].map((name) => {
      const path = join(dir, name);
      const stat = lstatSync(path, { throwIfNoEntry: false });
      if (!stat) return null;
      if (!stat.isFile()) throw invalid();
      return readBounded(path, 1024 * 1024);
    });
  } catch {
    throw invalid();
  }
}

interface Wallets {
  dataDir: string;
  desk: string;
  till: string;
  cards?: string;
  db: DatabaseSync;
}

function roster(db: DatabaseSync) {
  if (db.prepare("select 1 from sqlite_master where type='table' and name='wallet_rotations'").get() &&
      db.prepare("select 1 from wallet_rotations").get()) throw invalid();
  // A pending wallet and its registered successor can have identical keys and different recovery paths.
  return db.prepare(`select key_name, wallet, kind, agent_id, status = 'retired' retired, null block from agents
    union all select key_name, wallet, kind, null, 0, block from pending order by key_name`).all();
}

function inspect(dir: string, enclave: Enclave, wallets: Wallets) {
  const db = new DatabaseSync(join(dir, "desk.sqlite"), { readOnly: true });
  try {
    db.exec("pragma trusted_schema=off; pragma temp_store=memory");
    if (db.prepare("pragma integrity_check").get()?.integrity_check !== "ok" || db.prepare("pragma foreign_key_check").get()) throw invalid();
    const rows = roster(db);
    if (canonical(rows) !== canonical(roster(wallets.db))) throw invalid();
    const keys = keystore(dir, enclave.sealer);
    const check = (name: string, wallet: string) => {
      if (keys.load(name).address.toLowerCase() !== wallet.toLowerCase()) throw invalid();
    };
    check("desk", wallets.desk);
    check("till", wallets.till);
    if (wallets.cards) check("cards", wallets.cards);
    for (const row of rows) {
      if (typeof row.key_name !== "string" || typeof row.wallet !== "string") throw invalid();
      check(row.key_name, row.wallet);
    }
    return 2 + rows.length + Number(!!wallets.cards);
  } finally {
    db.close();
  }
}

/** The live desk is read only. Starting a paused desk here would still run settlement and registration. */
export function backupCheck(auth: OperatorAuth, enclave: Enclave, wallets: Wallets, log: Logger, temporary = scratch) {
  let busy = false;
  return async (request: Request) => {
    const { headers, method, body } = request;
    const digest = headers.get("x-body-sha256") ?? "";
    if (!/^[0-9a-f]{64}$/.test(digest) || !body || headers.get("content-type") !== "application/octet-stream" || headers.has("content-encoding")) {
      throw new DeskError(400, "bad_request", "Send the sealed archive unchanged with its X-Body-Sha256 digest.");
    }
    const url = new URL(request.url);
    const operator = await auth.check({ method, path: url.pathname + url.search, headers, digest, localOnly: true });
    log.info("ops: request", { operator, method, path: url.pathname });
    if (enclave.mode !== "tdx") throw new DeskError(503, "unavailable", "Only an attested desk can verify a backup.");
    if (Number(headers.get("content-length")) > limit.bytes) throw tooLarge();
    if (busy) throw new DeskError(409, "busy", "Another restore check is in progress.");
    busy = true;
    try {
      const bytes = await upload(body, digest);
      const dir = mkdtempSync(join(temporary(), "restore-check-"));
      let receipt, board;
      try {
        const { at, files } = await restoreBackup([bytes], dir, enclave, silent, undefined, limit);
        board = boardFiles(dir);
        if (!isDeepStrictEqual(board, boardFiles(wallets.dataDir))) throw invalid();
        receipt = statement.parse({ format: "shipped-agents/backup-check/v1", sha256: digest, nonce: headers.get("x-wallet-nonce"), backupAt: at, files: files.length, wallets: inspect(dir, enclave, wallets) });
      } catch {
        throw invalid();
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
      const proof = await enclave.attest(sha256Hex(canonical(receipt)), "backup");
      // An enrollment or job can advance while the quote is being issued.
      if (!isDeepStrictEqual(board, boardFiles(wallets.dataDir))) throw invalid();
      return backupReceipt.parse({ statement: receipt, proof });
    } catch (error) {
      if (error instanceof DeskError) throw error;
      throw new DeskError(503, "unavailable", "The isolated restore or its attestation could not finish.");
    } finally {
      busy = false;
    }
  };
}

export async function verifyBackupReceipt(raw: unknown, digest: string, nonce: string, pins: Pins, verify = verifyQuote) {
  const { statement: receipt, proof } = backupReceipt.parse(raw);
  if (receipt.sha256 !== digest || receipt.nonce !== nonce) throw new Error("The receipt is for a different archive or request.");
  const quote = parseQuote(proof.quote as Hex);
  const stack = decodeAttestation(hexToBytes(proof.attestation as Hex));
  const data = reportDataOf(sha256Hex(canonical(receipt)), "backup");
  if (bytesToHex(stack.quote) !== proof.quote || !Buffer.from(data).equals(stack.reportData) || !Buffer.from(data).equals(quote.reportData)) throw new Error("The quote does not cover this receipt.");
  if (attributeFault(quote.tdAttributes) || quote.mrServiceTd?.some(Boolean)) throw new Error("The TDX attributes are unsafe.");
  if (stack.eventLog.some(eventFault) || !replayRtmrs(stack.eventLog).every((mr, i) => Buffer.from(mr).equals(quote.rtmrs[i]!))) throw new Error("The event log differs from the quote.");
  const event = (name: string) => {
    const rows = stack.eventLog.filter((e) => e.imr === 3 && e.event_type === DSTACK_RUNTIME_EVENT && e.event === name);
    if (rows.length !== 1) throw new Error("Missing or repeated runtime measurement.");
    return rows[0]!.event_payload;
  };
  for (const name of RUNTIME_ONCE) event(name);
  const kms = JSON.parse(Buffer.from(event("key-provider"), "hex").toString("utf8"));
  const matches = (list: readonly string[] | undefined, value: string) => list?.some((h) => h.toLowerCase() === value);
  const boot = [quote.mrTd, ...quote.rtmrs.slice(0, 3)].map((mr) => bytesToHex(mr));
  if (!pins.boot?.some((p) => [p.mrtd, p.rtmr0, p.rtmr1, p.rtmr2].every((v, i) => v.toLowerCase() === boot[i])) ||
      !matches(pins.appIds, "0x" + event("app-id")) || !matches(pins.composeHashes, "0x" + event("compose-hash")) ||
      !matches(pins.osImages, "0x" + event("os-image-hash")) || kms.name !== "kms" || !matches(pins.kmsIds, "0x" + kms.id.toLowerCase().replace(/^0x/, ""))) {
    throw new Error("The restore runtime does not match the release pins.");
  }
  if (!(await verify(proof.quote as Hex)).ok) throw new Error("The restore quote failed Intel verification.");
}
