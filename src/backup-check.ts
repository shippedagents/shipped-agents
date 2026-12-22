import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, mkdtempSync, openSync, readdirSync, readSync, rmSync, statfsSync, unlinkSync } from "node:fs";
import { open, type FileHandle } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { isDeepStrictEqual } from "node:util";
import { canonical } from "@shippedcalls/sdk";
import { bytesToHex, hexToBytes, type Hex } from "viem";
import { z } from "zod";
import type { OperatorAuth } from "./access.ts";
import { restoreBackup } from "./backup.ts";
import { readActivation } from "./board/buyer-activation.ts";
import { readBuyerJournal } from "./board/buyer-journal.ts";
import { readBoardState } from "./board/file.ts";
import { readStockJournal } from "./board/stock-journal.ts";
import { CHAIN_ID } from "./chain.ts";
import type { Enclave } from "./enclave.ts";
import { DeskError } from "./errors.ts";
import { attributeFault, decodeAttestation, DSTACK_RUNTIME_EVENT, eventFault, parseQuote, replayRtmrs, reportDataOf, RUNTIME_ONCE, sha256Hex, verifyQuote, type Pins } from "./evidence.ts";
import { keystore } from "./keystore.ts";
import { silent, type Logger } from "./log.ts";
import { readHandback } from "./release-gas.ts";
import { backupBlobs, header } from "./seal.ts";

const MiB = 1024 * 1024;
export const BACKUP_CHECK_MIB = 512;
export const BACKUP_UPLOAD_SECONDS = 240;
const limit = { bytes: BACKUP_CHECK_MIB * MiB, files: 8_192 };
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

const tooLarge = () => new DeskError(413, "too_large", `A restore check takes up to ${BACKUP_CHECK_MIB} MiB.`);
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
  function* chunks() {
    for (let at = 0; at < sealed.length; at += MiB) yield sealed.subarray(at, at + MiB);
  }
  for await (const blob of backupBlobs(chunks())) {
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

/** What the restore check keeps free in memory beside what it writes to /tmp. */
const MEMORY_SPARE = 64 * MiB;

// The sealed upload, restored files and a journal or reseal copy, with room for file rounding. tmpfs keeps what is
// written to it in memory, so a /tmp larger than the memory left would fail partway through the check.
export function backupScratch(bytes: number, stored = 0, fs = statfsSync("/tmp"), memory = process.availableMemory()) {
  const rounding = 2 * limit.files * fs.bsize;
  const writes = 3 * bytes + rounding + 8 * MiB - stored;
  if (fs.type !== 0x01021994 || fs.ffree < 2 * limit.files + 8 || fs.bavail * fs.bsize < writes) {
    throw new DeskError(503, "unavailable", "The restore check needs free tmpfs space and inodes in /tmp for three copies of the archive, file rounding and 8 MiB of working space.");
  }
  if (memory < writes + MEMORY_SPARE) {
    throw new DeskError(503, "unavailable", "The restore check needs free memory for what it writes to /tmp, which tmpfs holds in memory, and 64 MiB to spare.");
  }
  return "/tmp";
}

async function upload(body: ReadableStream<Uint8Array>, digest: string, file: FileHandle, temporary: typeof backupScratch, expected: number | null) {
  const reader = body.getReader();
  const hash = createHash("sha256");
  let length = 0;
  let expired = false;
  const timer = setTimeout(() => {
    expired = true;
    void reader.cancel();
  }, BACKUP_UPLOAD_SECONDS * 1000);
  try {
    for (;;) {
      const chunk = await reader.read();
      if (expired) throw new DeskError(408, "timeout", `The backup did not arrive within ${BACKUP_UPLOAD_SECONDS} seconds.`);
      if (chunk.done) break;
      const next = length + chunk.value.byteLength;
      if (next > limit.bytes) throw tooLarge();
      if (expected !== null && next > expected) throw invalid();
      temporary(next, length);
      hash.update(chunk.value);
      await file.writeFile(chunk.value);
      length = next;
    }
  } finally {
    clearTimeout(timer);
    reader.releaseLock();
  }
  if (!length || (expected !== null && length !== expected) || hash.digest("hex") !== digest) throw invalid();
  temporary(length, length);
}

function boardFiles(dir: string) {
  try {
    if (!lstatSync(dir).isDirectory()) throw invalid();
    const names = readdirSync(dir).filter(name => /^board(?:-(?:identity|names|[1-9]\d{0,15}))?\.sealed$/.test(name));
    return names.sort().map(name => {
      const sealed = readBoardState(join(dir, name));
      if (!sealed) throw invalid();
      return [name, sha256Hex(sealed)];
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

function hasTable(db: DatabaseSync, name: string) {
  const entry = db.prepare("select type from sqlite_master where name = ? collate nocase").get(name);
  if (entry && entry.type !== "table") throw invalid();
  return !!entry;
}

/** Every renewal window and every proof version with its state: a restore must carry them all, settled or open. */
function renewalDigest(db: DatabaseSync) {
  if (!hasTable(db, "renewal_window") || !hasTable(db, "renewal_sends")) return null;
  const digest = createHash("sha256");
  const windows = db.prepare("select measurement, first_nonce, opened_at, handed_back from renewal_window order by measurement");
  for (const row of windows.iterate()) digest.update(JSON.stringify(row)).update("\n");
  const sends = db.prepare("select hash, measurement, agent_id, nonce, call, evidence, kind, gas, wei, state, spent, block, at from renewal_sends order by nonce, hash");
  sends.setReadBigInts(true);
  for (const row of sends.iterate()) digest.update(JSON.stringify(row, (_, v) => (typeof v === "bigint" ? v.toString() : v))).update("\n");
  return digest.digest("hex");
}

function releaseDigest(db: DatabaseSync, desk: string) {
  const renewal = renewalDigest(db);
  const legacy = legacyDigest(db, desk);
  return renewal === null && legacy === null ? null : { renewal, legacy };
}

function legacyDigest(db: DatabaseSync, desk: string) {
  if (!hasTable(db, "release_gas")) return null;
  const reservations = db.prepare("select agent_id, nonce, call, evidence, kind, gas, wei from release_gas order by nonce");
  // The new desk creates its nonce window at boot, before it verifies the previous release's backup.
  if (!db.prepare("select 1 from release_gas limit 1").get()) return null;
  if (!hasTable(db, "release_window") || !hasTable(db, "gas")) throw invalid();
  const window = db.prepare("select slot, measurement, first_nonce from release_window limit 2").all();
  if (window.length !== 1 || window[0]?.slot !== 1) throw invalid();
  const digest = createHash("sha256").update(JSON.stringify(window[0])).update("\n");
  // Read one proof at a time. Recovery needs all signed versions, including replacements without a receipt.
  for (const row of reservations.iterate()) digest.update(JSON.stringify(row)).update("\n");
  const signed = db.prepare(`select r.nonce, g.tx from release_gas r left join gas g
    on g.chain_id = ? and g.wallet = ? and g.nonce = r.nonce order by r.nonce, g.tx`);
  for (const row of signed.iterate(CHAIN_ID, desk.toLowerCase())) {
    if (typeof row.tx !== "string" || !/^0x[0-9a-f]{64}$/.test(row.tx)) throw invalid();
    digest.update(JSON.stringify(row)).update("\n");
  }
  return digest.digest("hex");
}

function journals(db: DatabaseSync, enclave: Enclave, desk: string) {
  try {
    const offers = hasTable(db, "board_offers") ? db.prepare("select job, sealed from board_offers order by job").all() : [];
    const stock = readStockJournal(db, enclave.sealer).sealed;
    const buyer = readBuyerJournal(db, enclave.sealer).sealed;
    const activation = readActivation(db, enclave.sealer).sealed;
    const handback = readHandback(db, enclave.composeHash);
    return { offers, stock, buyer, activation, handback, release: releaseDigest(db, desk) };
  } catch {
    throw invalid();
  }
}

function inspect(dir: string, enclave: Enclave, wallets: Wallets) {
  const db = new DatabaseSync(join(dir, "desk.sqlite"), { readOnly: true });
  try {
    db.exec("pragma trusted_schema=off; pragma temp_store=memory");
    if (db.prepare("pragma integrity_check").get()?.integrity_check !== "ok" || db.prepare("pragma foreign_key_check").get()) throw invalid();
    const rows = roster(db);
    if (canonical(rows) !== canonical(roster(wallets.db))) throw invalid();
    const records = journals(db, enclave, wallets.desk);
    if (!isDeepStrictEqual(records, journals(wallets.db, enclave, wallets.desk))) throw invalid();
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
    return { wallets: 2 + rows.length + Number(!!wallets.cards), records };
  } finally {
    db.close();
  }
}

/** The live desk is read only. Starting a paused desk here would still run settlement and registration. */
export function backupCheck(auth: OperatorAuth, enclave: Enclave, wallets: Wallets, log: Logger, temporary = backupScratch) {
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
    const declared = headers.get("content-length");
    if (declared !== null && !/^\d+$/.test(declared)) throw invalid();
    const size = declared === null ? null : Number(declared);
    if (size !== null && size > limit.bytes) throw tooLarge();
    if (busy) throw new DeskError(409, "busy", "Another restore check is in progress.");
    busy = true;
    try {
      const dir = mkdtempSync(join(temporary(size ?? 0), "restore-check-"));
      let receipt, board, inspected;
      try {
        // Keep only the open descriptor, so the signed bytes cannot be replaced before restore.
        const path = join(dir, "upload");
        await using file = await open(path, "wx+", 0o600);
        unlinkSync(path);
        await upload(body, digest, file, temporary, size);
        const source = file.createReadStream({ start: 0, highWaterMark: MiB, autoClose: false });
        const { at, files } = await restoreBackup(source, dir, enclave, silent, undefined, limit);
        board = boardFiles(dir);
        if (!isDeepStrictEqual(board, boardFiles(wallets.dataDir))) throw invalid();
        inspected = inspect(dir, enclave, wallets);
        receipt = statement.parse({ format: "shipped-agents/backup-check/v1", sha256: digest, nonce: headers.get("x-wallet-nonce"), backupAt: at, files: files.length, wallets: inspected.wallets });
      } catch (error) {
        if (error instanceof DeskError) throw error;
        throw invalid();
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
      const proof = await enclave.attest(sha256Hex(canonical(receipt)), "backup");
      // An enrollment or job can advance while the quote is being issued.
      if (!isDeepStrictEqual(board, boardFiles(wallets.dataDir)) ||
          !isDeepStrictEqual(inspected.records, journals(wallets.db, enclave, wallets.desk))) throw invalid();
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
