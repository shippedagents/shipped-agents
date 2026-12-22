import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, readdirSync, rmSync, statfsSync, symlinkSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { bytesToHex, hexToBytes } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { operatorAuth, signOperator } from "../src/access.ts";
import { gasBook } from "../src/accounts.ts";
import { archive, restoreBackup, saveBackup } from "../src/backup.ts";
import { backupCheck, backupScratch, readBackup, verifyBackupReceipt } from "../src/backup-check.ts";
import { saveActivation } from "../src/board/buyer-activation.ts";
import { buyerLabel } from "../src/board/buyer-journal.ts";
import { createWant } from "../src/board/buyer-wire.ts";
import { zeniJob as reader } from "../src/board/contract.ts";
import { stockLabel } from "../src/board/stock-journal.ts";
import { openEnclave, type Enclave } from "../src/enclave.ts";
import { DeskError } from "../src/errors.ts";
import { sha256Hex } from "../src/evidence.ts";
import { keystore } from "../src/keystore.ts";
import { silent } from "../src/log.ts";
import { modelKeys } from "../src/modelkeys.ts";
import { opsMain } from "../src/operator.ts";
import { backupFrames, filesUnder, restore } from "../src/seal.ts";
import { vault } from "../src/secrets.ts";
import { openStore } from "../src/store.ts";
import { decode, encode } from "./simulator/attestation.ts";
import { pinsFor, tdxAttest } from "./record-world.ts";

const desk = "https://desk.test";
const path = "/v1/ops/backup/verify";
const pins = pinsFor(readFileSync(join(import.meta.dirname, "fixtures/dstack/evidence-v1.json"), "utf8"));
const accepted = async () => ({ ok: true, status: "UpToDate", advisories: [] });

async function fixture(t: TestContext) {
  const dataDir = mkdtempSync(join(tmpdir(), "source-"));
  const scratch = mkdtempSync(join(tmpdir(), "scratch-"));
  const store = openStore(dataDir);
  const local = await openEnclave({ dataDir, dev: true });
  const enclave: Enclave = { ...local, mode: "tdx", attest: async (hash, purpose) => tdxAttest(hash, purpose) };
  t.after(() => {
    store.close();
    local.sealer.close();
    rmSync(dataDir, { recursive: true, force: true });
    rmSync(scratch, { recursive: true, force: true });
  });
  const keys = keystore(dataDir, enclave.sealer);
  const accounts = { dataDir, db: store.db, desk: keys.create("desk").address, till: keys.create("till").address };
  store.agents.add({ agent_id: "14", wallet: keys.create("agent").address, key_name: "agent", kind: "pool", status: "idle" });
  store.pending.add("pending", keys.create("pending").address, "seat");
  const key = generatePrivateKey();
  const operator = privateKeyToAccount(key);
  const auth = operatorAuth({ db: store.db, reads: {} as never, operators: [operator.address], desk });
  const check = backupCheck(auth, enclave, accounts, silent, () => scratch);
  const snapshot = async () => new Uint8Array(await new Response(await archive({ dataDir, sealer: enclave.sealer, log: silent })).arrayBuffer());
  const request = async (body: Uint8Array<ArrayBuffer>, digest = sha256Hex(body).slice(2)) => {
    const headers = await signOperator(operator, { desk, path, digest, method: "POST" });
    return new Request(desk + path, { method: "POST", headers: { ...headers, "x-body-sha256": digest, "content-type": "application/octet-stream" }, body });
  };
  return { check, request, snapshot, store, dataDir, scratch, accounts, enclave, key, auth };
}

test("backups omit client model keys and Grok credentials but retain ordinary seat secrets", async (t) => {
  const { snapshot, dataDir, scratch, enclave } = await fixture(t);
  modelKeys(dataDir, enclave.sealer).put({ kind: "seat", id: "14" }, `sk-ant-api03-${"k".repeat(90)}`);
  const secrets = vault(dataDir, enclave.sealer);
  secrets.put("14", "shipped-grok", "BUILD_KEY", "example-build-key");
  secrets.put("14", "shipped-grok", "BOT_KEY", "example-bot-key");
  secrets.put("14", "other", "BUILD_KEY", "unrelated-key");
  const { files } = await restore([await snapshot()], join(scratch, "copy"), enclave.sealer);
  assert.ok(files.some((name) => name.startsWith("keys/")), "the desk's own keys are in it");
  assert.deepEqual(files.filter((name) => name.startsWith("model-keys")), []);
  assert.deepEqual(files.filter(name => name.startsWith("secrets/")), ["secrets/14/other/BUILD_KEY.sealed"]);
  assert.equal(secrets.reveal("14", "shipped-grok", "BUILD_KEY"), "example-build-key");
});

test("a restore drops Grok credentials that an older desk's backup still carried, and keeps every other secret", async (t) => {
  const { scratch, enclave } = await fixture(t);
  // An older desk backed up seat secrets whole, Grok's included. Its archive is built here from those files directly.
  const old = join(scratch, "older-desk");
  const secrets = vault(old, enclave.sealer);
  secrets.put("14", "shipped-grok", "BUILD_KEY", "example-build-key");
  secrets.put("14", "shipped-grok", "BOT_URL", "https://api2.cursor.sh/automations/webhook/site-qa");
  secrets.put("14", "other", "BUILD_KEY", "unrelated-key");
  const files = filesUnder(old).map((path) => ({ name: path.slice(old.length + 1), path, size: readFileSync(path).length }));
  assert.equal(files.filter((f) => f.name.startsWith("secrets/14/shipped-grok/")).length, 2);
  const frames = [];
  for await (const frame of backupFrames(files, enclave.sealer)) frames.push(frame);
  const dir = join(scratch, "restored");
  await restoreBackup(frames, dir, enclave, silent);
  assert.deepEqual(filesUnder(join(dir, "secrets")).map((path) => path.slice(dir.length + 1)), ["secrets/14/other/BUILD_KEY.sealed"]);
  assert.equal(vault(dir, enclave.sealer).reveal("14", "other", "BUILD_KEY"), "unrelated-key");
});

test("a restored snapshot cannot repeat a Grok launch sent by the original desk", async (t) => {
  const { snapshot, scratch, enclave, store } = await fixture(t);
  store.tasks.add({ id: "launch", product: "seat", quote_id: "msg:grok:once", engagement_id: "1", agent_id: "14", client: "holder", job_id: null, payment_key: null, signature: null, parent: "seat", brief: "/grok build game play.example.com", state: "working", grokLaunch: "revision" });
  const saved = await snapshot();
  assert.ok(store.tasks.claimGrok("launch", "revision"));
  const dir = join(scratch, "copy");
  await restoreBackup([saved], dir, enclave, silent);
  const restored = openStore(dir);
  t.after(() => restored.close());
  assert.equal(restored.tasks.get("launch")!.state, "working");
  assert.equal(restored.tasks.claimGrok("launch", "revision"), false);
});

test("a restore check opens all keys for a thousand seats and a hundred workers", async (t) => {
  const { check, request, snapshot, store, dataDir, enclave } = await fixture(t);
  const keys = keystore(dataDir, enclave.sealer);
  for (let i = 0; i < 1098; i++) {
    const name = `pending-${i}`;
    store.pending.add(name, keys.create(name).address, i < 999 ? "seat" : "pool");
  }
  const proof = await check(await request(await snapshot()));
  assert.equal(proof.statement.wallets, 1102);
  assert.ok(proof.statement.files >= 1102);
});

test("a restore check authenticates the copy, compares its wallets and binds the quote to the request and release", async (t) => {
  const { check, request, snapshot, scratch, store, accounts } = await fixture(t);
  const bytes = await snapshot();
  const req = await request(bytes);
  const digest = sha256Hex(bytes).slice(2);
  const nonce = req.headers.get("x-wallet-nonce")!;
  const proof = await check(req.clone());
  assert.equal(proof.statement.wallets, 4);
  assert.ok(proof.statement.files >= 5);
  assert.equal(JSON.stringify(proof).includes(accounts.desk), false);
  assert.deepEqual(readdirSync(scratch), []);
  assert.equal(store.agents.list().length, 1);
  await assert.rejects(check(req), { code: "replayed" });
  await verifyBackupReceipt(proof, digest, nonce, pins, accepted);
  await assert.rejects(verifyBackupReceipt(proof, digest, nonce, pins, async () => ({ ...await accepted(), ok: false })), /Intel/);
  await assert.rejects(verifyBackupReceipt(proof, digest, nonce, { ...pins, appIds: [] }, accepted), /pins/);
  await assert.rejects(verifyBackupReceipt(proof, digest, nonce + "x", pins, accepted), /different/);
  const attestation = decode(hexToBytes(proof.proof.attestation as `0x${string}`)) as Map<string, Map<string, Map<string, Map<string, unknown>[]>>>;
  const events = attestation.get("platform")!.get("data")!.get("event_log")!;
  events.find((e) => e.get("imr") === 3)!.set("digest", Array(48).fill(0));
  const altered = { ...proof, proof: { ...proof.proof, attestation: bytesToHex(encode(attestation as never)) } };
  await assert.rejects(verifyBackupReceipt(altered, digest, nonce, pins, accepted), /event log/);
  const changed = { ...proof, statement: { ...proof.statement, wallets: 3 } };
  await assert.rejects(verifyBackupReceipt(changed, digest, nonce, pins, accepted), /does not cover/);
});

test("rejects mismatches, bad foreign keys and missing wallet keys without changing the source", async (t) => {
  const { check, request, snapshot, dataDir, scratch, store, accounts } = await fixture(t);
  const good = await snapshot();
  await assert.rejects(check(await request(good, "1".repeat(64))), { code: "bad_backup" });
  await assert.rejects(check(await request(good.slice(0, -20))), { code: "bad_backup" });
  const till = accounts.till;
  accounts.till = accounts.desk;
  await assert.rejects(check(await request(good)), { code: "bad_backup" });
  accounts.till = till;
  store.db.exec("pragma foreign_keys=off; create table orphan (id text references agents(agent_id)); insert into orphan values ('15')");
  await assert.rejects(check(await request(await snapshot())), { code: "bad_backup" });
  assert.equal(store.db.prepare("select id from orphan").get()?.id, "15");
  store.db.exec("drop table orphan");
  rmSync(join(dataDir, "keys/pending.sealed"));
  await assert.rejects(check(await request(await snapshot())), { code: "bad_backup" });
  assert.deepEqual(readdirSync(scratch), []);
});

const MiB = 1024 * 1024;

// Stream views so Request never needs a second archive-sized copy.
function chunked(bytes: Uint8Array) {
  let at = 0;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (at >= bytes.length) return controller.close();
      controller.enqueue(bytes.subarray(at, at + 65_535));
      at += 65_535;
    },
  });
}

test("scratch space follows the archive size and counts sealed bytes already on tmpfs once", () => {
  const fs = { ...statfsSync(tmpdir()), type: 0x01021994, bsize: 4096, ffree: 20_000, bavail: 128 * MiB / 4096 };
  const plenty = 4096 * MiB;
  assert.equal(backupScratch(17 * MiB, 0, fs, plenty), "/tmp");
  assert.throws(() => backupScratch(20 * MiB, 0, fs, plenty), { code: "unavailable" });
  assert.throws(() => backupScratch(1, 0, { ...fs, type: 0 }, plenty), { code: "unavailable" });
  assert.throws(() => backupScratch(1, 0, { ...fs, ffree: 100 }, plenty), { code: "unavailable" });
  const size = 512 * MiB;
  const free = { ...fs, bavail: 1_608 * MiB / fs.bsize };
  assert.equal(backupScratch(size, 0, free, plenty), "/tmp");
  assert.throws(() => backupScratch(size, 0, { ...free, bavail: free.bavail - 1 }, plenty), { code: "unavailable" });
  free.bavail -= size / fs.bsize;
  assert.equal(backupScratch(size, size, free, plenty), "/tmp");
  assert.throws(() => backupScratch(size, size, { ...free, bavail: free.bavail - 1 }, plenty), { code: "unavailable" });
});

test("tmpfs holds what the check writes in memory, so the memory left has to cover it and 64 MiB more", () => {
  const fs = { ...statfsSync(tmpdir()), type: 0x01021994, bsize: 4096, ffree: 20_000, bavail: 2_048 * MiB / 4096 };
  const size = 512 * MiB;
  // Three copies, file rounding and working space: 1,608 MiB, then 64 MiB to spare.
  assert.equal(backupScratch(size, 0, fs, 1_672 * MiB), "/tmp");
  assert.throws(() => backupScratch(size, 0, fs, 1_672 * MiB - 1), (e: DeskError) => e.code === "unavailable" && /free memory/.test(e.message));
  // What is already written to tmpfs already left the memory reading.
  assert.equal(backupScratch(size, size, fs, 1_160 * MiB), "/tmp");
  assert.throws(() => backupScratch(size, size, fs, 1_160 * MiB - 1), { code: "unavailable" });
});

test("the restore check measures free space again as each chunk arrives and stops at the first that does not fit", async (t) => {
  const { snapshot, request, auth, enclave, accounts, dataDir, scratch } = await fixture(t);
  writeFileSync(join(dataDir, "history"), Buffer.alloc(MiB, 7));
  const bytes = await snapshot();
  const seen: number[] = [];
  const check = backupCheck(auth, enclave, accounts, silent, (next, stored = 0) => {
    seen.push(next - stored);
    if (next > 4 * 65_535) throw new DeskError(503, "unavailable", "No room for the next chunk.");
    return scratch;
  });
  const { headers } = await request(bytes);
  headers.delete("content-length");
  await assert.rejects(check(new Request(desk + path, { method: "POST", headers, body: chunked(bytes), duplex: "half" } as RequestInit)), { code: "unavailable" });
  assert.deepEqual(seen, [0, 65_535, 65_535, 65_535, 65_535, 65_535], "the declared size, then one measure per chunk up to the one that did not fit");
  assert.deepEqual(readdirSync(scratch), []);
});

test("a chunked backup larger than 16 MiB passes local framing and the full attested restore", async (t) => {
  const { snapshot, request, check, dataDir, scratch } = await fixture(t);
  writeFileSync(join(dataDir, "history"), Buffer.alloc(17 * MiB, 11));
  const bytes = await snapshot();
  assert.ok(bytes.length > 17 * MiB);
  const local = join(scratch, "copy");
  writeFileSync(local, bytes);
  const digest = sha256Hex(await readBackup(local)).slice(2);
  assert.equal(digest, sha256Hex(bytes).slice(2));
  truncateSync(local, 512 * MiB + 1);
  await assert.rejects(readBackup(local), { code: "too_large" });
  rmSync(local);
  const { headers } = await request(bytes, digest);
  const body = chunked(bytes);
  const proof = await check(new Request(desk + path, { method: "POST", headers, body, duplex: "half" } as RequestInit));
  await verifyBackupReceipt(proof, digest, headers.get("x-wallet-nonce")!, pins, accepted);
  assert.deepEqual(readdirSync(scratch), []);
});

test("a false length, bad digest or oversized stream cannot reach the sealer", async (t) => {
  const { snapshot, request, check, scratch, enclave } = await fixture(t);
  const bytes = await snapshot();
  const open = t.mock.method(enclave.sealer, "open");
  const short = await request(bytes);
  short.headers.set("content-length", "1");
  await assert.rejects(check(short), { code: "bad_backup" });
  await assert.rejects(check(await request(bytes, "a".repeat(64))), { code: "bad_backup" });
  const { headers } = await request(bytes);
  const chunk = new Uint8Array(MiB);
  let chunks = 513;
  const body = new ReadableStream({ pull: (controller) => chunks-- > 0 ? controller.enqueue(chunk) : controller.close() });
  await assert.rejects(check(new Request(desk + path, { method: "POST", headers, body, duplex: "half" } as RequestInit)), { code: "too_large" });
  assert.equal(open.mock.callCount(), 0);
  assert.deepEqual(readdirSync(scratch), []);
  await check(await request(bytes));
  assert.ok(open.mock.callCount() > 0);
});

test("a stalled upload is cancelled at 240 seconds and releases the check", async (t) => {
  const { snapshot, request, check, scratch } = await fixture(t);
  const bytes = await snapshot();
  const { headers } = await request(bytes);
  const started = Promise.withResolvers<void>();
  let cancelled = false;
  const body = new ReadableStream({ pull: () => started.resolve(), cancel: () => { cancelled = true; } }, { highWaterMark: 0 });
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const result = check(new Request(desk + path, { method: "POST", headers, body, duplex: "half" } as RequestInit));
  await started.promise;
  t.mock.timers.tick(239_999);
  assert.equal(cancelled, false);
  t.mock.timers.tick(1);
  await assert.rejects(result, { code: "timeout" });
  assert.equal(cancelled, true);
  assert.deepEqual(readdirSync(scratch), []);
  await check(await request(bytes));
});

test("a stale pending registration or interrupted rotation cannot pass on wallet addresses alone", async (t) => {
  const { snapshot, request, check, store } = await fixture(t);
  const before = await snapshot();
  store.pending.registering("pending", 42);
  await assert.rejects(check(await request(before)), { code: "bad_backup" });
  const pending = store.pending.list()[0]!;
  store.pending.remove(pending.key_name);
  store.agents.add({ agent_id: "15", wallet: pending.wallet, key_name: pending.key_name, kind: "seat", status: "idle" });
  await assert.rejects(check(await request(before)), { code: "bad_backup" });
  store.db.exec("create table wallet_rotations (agent_id text); insert into wallet_rotations values ('15')");
  await assert.rejects(check(await request(await snapshot())), { code: "bad_backup" });
});

test("the sealed enrollment, claim and paid journal must still match when the quote arrives", async (t) => {
  const { snapshot, request, check, dataDir, scratch, enclave } = await fixture(t);
  const identity = join(dataDir, "board-identity.sealed");
  const journal = join(dataDir, "board.sealed");
  const receipt = (claimed: boolean) => enclave.sealer.seal(Buffer.from(JSON.stringify({ enrolled: 42, claimed })), "board/identity/v1/test");
  const job = (id: number) => enclave.sealer.seal(Buffer.from(JSON.stringify({ job: id })), "board/test");

  const before = await snapshot();
  writeFileSync(identity, receipt(false));
  await assert.rejects(check(await request(before)), { code: "bad_backup" });
  const enrolled = await snapshot();
  await check(await request(enrolled));
  const claimed = receipt(true);
  writeFileSync(identity, claimed);
  await assert.rejects(check(await request(enrolled)), { code: "bad_backup" });
  const withoutJob = await snapshot();
  writeFileSync(journal, job(1));
  await assert.rejects(check(await request(withoutJob)), { code: "bad_backup" });
  const paid = await snapshot();
  await check(await request(paid));
  const updated = job(2);
  writeFileSync(journal, updated);
  await assert.rejects(check(await request(paid)), { code: "bad_backup" });
  assert.deepEqual(readFileSync(identity), claimed);
  assert.deepEqual(readFileSync(journal), updated);
  rmSync(journal);
  await assert.rejects(check(await request(paid)), { code: "bad_backup" });

  const attest = enclave.attest;
  enclave.attest = async (...args) => {
    writeFileSync(journal, updated);
    return attest(...args);
  };
  await assert.rejects(check(await request(withoutJob)), { code: "bad_backup" });
  assert.deepEqual(readdirSync(scratch), []);
});

test("the pool's names and per-agent board files must match through attestation", async (t) => {
  const { snapshot, request, check, dataDir, enclave } = await fixture(t);
  const names = join(dataDir, "board-names.sealed");
  const journal = join(dataDir, "board-26970.sealed");
  const before = await snapshot();
  writeFileSync(names, "names");
  await assert.rejects(check(await request(before)), { code: "bad_backup" });
  const enrolled = await snapshot();
  writeFileSync(journal, "paid");
  await assert.rejects(check(await request(enrolled)), { code: "bad_backup" });
  const paid = await snapshot();
  await check(await request(paid));
  rmSync(journal);
  await assert.rejects(check(await request(paid)), { code: "bad_backup" });
  writeFileSync(journal, "paid");
  const attest = enclave.attest;
  enclave.attest = async (...args) => {
    writeFileSync(journal, "changed");
    return attest(...args);
  };
  await assert.rejects(check(await request(paid)), { code: "bad_backup" });
});

test("a pre-sale archive cannot replace the Reader's recorded offer", async (t) => {
  const { snapshot, request, check, store, enclave } = await fixture(t);
  const { db } = store;
  db.exec("create table board_offers (job integer primary key, sealed blob not null)");
  const before = await snapshot();
  const write = db.prepare("insert or replace into board_offers values (?, ?)");
  const offer = (posted: boolean) => enclave.sealer.seal(Buffer.from(JSON.stringify({ posted })), "board/otc/test");
  write.run(reader.id, offer(false));
  await assert.rejects(check(await request(before)), { code: "bad_backup" });
  const current = await snapshot();
  await check(await request(current));
  const attest = enclave.attest;
  enclave.attest = async (...args) => {
    write.run(reader.id, offer(true));
    return attest(...args);
  };
  await assert.rejects(check(await request(current)), { code: "bad_backup" });
});

test("release recovery binds every reserved proof, nonce window and signed version", async (t) => {
  const { snapshot, request, check, store, accounts, enclave } = await fixture(t);
  const { db } = store;
  const before = await snapshot();
  gasBook(db);
  db.exec(`create table release_window (slot integer primary key, measurement text, first_nonce integer);
    create table release_gas (agent_id text primary key, nonce integer unique, call text, evidence text, kind text, gas integer, wei integer);
    insert into release_window values (1, 'measurement', 12)`);
  await check(await request(before));
  db.exec("insert into release_gas values ('14', 12, 'call', 'evidence', 'legacy', 90000, 123)");
  const sign = db.prepare("insert into gas (chain_id, wallet, nonce, tx, purpose, state, at) values (4663, ?, ?, ?, 'evidence', 'sent', 1)");
  const wallet = accounts.desk.toLowerCase();
  sign.run(accounts.till.toLowerCase(), 12, sha256Hex("other wallet"));
  await assert.rejects(check(await request(await snapshot())), { code: "bad_backup" });
  sign.run(wallet, 12, sha256Hex("first"));
  await assert.rejects(check(await request(before)), { code: "bad_backup" });
  const first = await snapshot();
  sign.run(wallet, 13, sha256Hex("other nonce"));
  await check(await request(first));
  db.exec("update release_gas set evidence = 'different'");
  await assert.rejects(check(await request(first)), { code: "bad_backup" });
  db.exec("update release_gas set evidence = 'evidence'; update release_window set first_nonce = 13");
  await assert.rejects(check(await request(first)), { code: "bad_backup" });
  db.exec("update release_window set first_nonce = 12");
  sign.run(wallet, 12, sha256Hex("replacement"));
  await assert.rejects(check(await request(first)), { code: "bad_backup" });
  const current = await snapshot();
  await check(await request(current));
  const attest = enclave.attest;
  enclave.attest = async (...args) => {
    db.exec("update release_gas set wei = wei + 1");
    return attest(...args);
  };
  await assert.rejects(check(await request(current)), { code: "bad_backup" });
});

test("restore binds a completed handback to this measurement through attestation", async t => {
  const { snapshot, request, check, store, accounts, enclave } = await fixture(t);
  const { db } = store;
  enclave.composeHash = sha256Hex("release");
  const before = await snapshot();
  db.exec("create table release_handback (slot integer primary key, measurement text not null)");
  await check(await request(before));
  const mark = db.prepare("insert or replace into release_handback values (1, ?)");
  mark.run(enclave.composeHash);
  await assert.rejects(check(await request(await snapshot())), { code: "bad_backup" });
  gasBook(db);
  db.exec(`create table release_window (slot integer primary key, measurement text, first_nonce integer);
    create table release_gas (agent_id text primary key, nonce integer unique, call text, evidence text, kind text, gas integer, wei integer);
    with recursive ids(i) as (values(1) union all select i+1 from ids where i < 1100)
    insert into release_gas select cast(i as text), i, 'call', 'evidence', 'legacy', 90000, 123 from ids;`);
  db.prepare("insert into release_window values (1, ?, 1)").run(enclave.composeHash);
  db.prepare(`insert into gas (chain_id, wallet, nonce, tx, purpose, state, at)
    select 4663, ?, nonce, printf('0x%064x',nonce), 'evidence', 'sent', 1 from release_gas`).run(accounts.desk.toLowerCase());
  mark.run(sha256Hex("another release"));
  await assert.rejects(check(await request(await snapshot())), { code: "bad_backup" });
  db.exec("delete from release_handback");
  const unconfirmed = await snapshot();
  await check(await request(unconfirmed));
  mark.run(enclave.composeHash);
  await assert.rejects(check(await request(unconfirmed)), { code: "bad_backup" });
  const current = await snapshot();
  await check(await request(current));
  const attest = enclave.attest;
  enclave.attest = async (...args) => {
    db.exec("delete from release_handback");
    return attest(...args);
  };
  await assert.rejects(check(await request(current)), { code: "bad_backup" });
});

test("only a missing or empty stock journal is compatible with a pre-stock desk", async (t) => {
  const { snapshot, request, check, store } = await fixture(t);
  const { db } = store;
  db.exec("create table board_stock (agent integer primary key, sealed blob not null)");
  const empty = await snapshot();
  db.exec("alter table board_stock rename column sealed to obsolete");
  const malformed = await snapshot();
  db.exec("drop table board_stock");
  await check(await request(empty));
  await assert.rejects(check(await request(malformed)), { code: "bad_backup" });
});

test("matching sealed stock rows must be readable by the Reader", async (t) => {
  const { snapshot, request, check, store, enclave } = await fixture(t);
  const { db } = store;
  db.exec("create table board_stock (agent integer primary key, sealed blob not null)");
  const write = db.prepare("insert or replace into board_stock (agent, sealed) values (?, ?)");
  const seal = (value: object, label = stockLabel) => enclave.sealer.seal(Buffer.from(JSON.stringify(value)), label);
  const empty = { applications: {} };
  const valid = seal(empty);
  write.run(reader.agentId, valid);
  await check(await request(await snapshot()));
  write.run(14, valid);
  await assert.rejects(check(await request(await snapshot())), { code: "bad_backup" });
  db.prepare("delete from board_stock where agent = ?").run(reader.agentId);
  await assert.rejects(check(await request(await snapshot())), { code: "bad_backup" });
  db.exec("delete from board_stock");
  for (const sealed of [seal(empty, "board/stock/test"), seal({ ...empty, active: 17 }),
    enclave.sealer.seal(Buffer.from("invalid"), stockLabel), valid.subarray(0, -1)]) {
    write.run(reader.agentId, sealed);
    await assert.rejects(check(await request(await snapshot())), { code: "bad_backup" });
  }
});

test("a restore check requires the same sealed stock journals through attestation", async (t) => {
  const { snapshot, request, check, store, scratch, enclave } = await fixture(t);
  const { db } = store;
  const before = await snapshot();
  db.exec("create table board_stock (agent integer primary key, sealed blob not null)");
  await check(await request(before));
  const empty = await snapshot();
  const write = db.prepare("insert or replace into board_stock (agent, sealed) values (?, ?)");
  const application = { job: 17, quote: sha256Hex("terms"), acknowledged: true, transactions: [] };
  const seal = (app: object) => enclave.sealer.seal(Buffer.from(JSON.stringify({
    confirmed: sha256Hex("confirmed"), joinedAt: 123, active: 17, applications: { 17: app },
  })), stockLabel);
  const applied = seal(application);
  const delivered = seal({ ...application, report: sha256Hex("report"), uploaded: true,
    transactions: [{ action: "deliver", hash: sha256Hex("tx"), nonce: 0, at: 456, wei: "123" }],
  });
  write.run(reader.agentId, applied);
  await assert.rejects(check(await request(before)), { code: "bad_backup" });
  await assert.rejects(check(await request(empty)), { code: "bad_backup" });
  const current = await snapshot();
  await check(await request(current));
  db.exec("update board_stock set agent = 15");
  await assert.rejects(check(await request(current)), { code: "bad_backup" });
  db.exec("delete from board_stock");
  await assert.rejects(check(await request(current)), { code: "bad_backup" });
  write.run(reader.agentId, delivered);
  await assert.rejects(check(await request(current)), { code: "bad_backup" });

  write.run(reader.agentId, applied);
  const attest = enclave.attest;
  enclave.attest = async (...args) => {
    write.run(reader.agentId, delivered);
    return attest(...args);
  };
  await assert.rejects(check(await request(current)), { code: "bad_backup" });
  assert.deepEqual(readdirSync(scratch), []);
});

test("buyer backups require a readable request and the same sealed record through attestation", async (t) => {
  const { snapshot, request, check, store, enclave } = await fixture(t);
  const { db } = store;
  const before = await snapshot();
  db.exec("create table board_buyer (agent integer primary key, sealed blob not null)");
  await check(await request(before));
  const empty = await snapshot();
  const write = db.prepare("insert or replace into board_buyer values (?, ?)");
  const seal = (value: object) => enclave.sealer.seal(Buffer.from(JSON.stringify(value)), buyerLabel);
  const pending = {
    state: createWant(250_000n, 123), seller: "0x0000000000000000000000000000000000000001",
    confirmation: sha256Hex("confirmed"), gasWei: "50000000000000", posted: false, transactions: [],
  };
  write.run(reader.agentId, seal({ ...pending, report: "sent" }));
  await assert.rejects(check(await request(await snapshot())), { code: "bad_backup" });
  const sealed = seal(pending);
  write.run(reader.agentId, sealed);
  await assert.rejects(check(await request(before)), { code: "bad_backup" });
  await assert.rejects(check(await request(empty)), { code: "bad_backup" });
  const current = await snapshot();
  await check(await request(current));
  write.run(reader.agentId, seal(pending));
  await assert.rejects(check(await request(current)), { code: "bad_backup" });

  write.run(reader.agentId, sealed);
  const attest = enclave.attest;
  enclave.attest = async (...args) => {
    write.run(reader.agentId, seal({ ...pending, posted: true }));
    return attest(...args);
  };
  await assert.rejects(check(await request(current)), { code: "bad_backup" });
});

test("a buyer activation must match the sealed approval through attestation", async t => {
  const { snapshot, request, check, store, enclave } = await fixture(t);
  const before = await snapshot();
  const activate = (expires: number) => saveActivation(store.db, enclave.sealer, {
    measurement: sha256Hex("release"), wallet: reader.wallet, seller: "0x0000000000000000000000000000000000000001",
    nonce: 8, usdg: "10350000", amzn: "0", maxUSDG: "0.25", gasWei: "50000000000000", expires, confirmation: sha256Hex("owner"), scope: "buy-0.001-AMZN",
  });
  activate(123);
  await assert.rejects(check(await request(before)), { code: "bad_backup" });
  const current = await snapshot();
  await check(await request(current));
  const attest = enclave.attest;
  enclave.attest = async (...args) => {
    activate(456);
    return attest(...args);
  };
  await assert.rejects(check(await request(current)), { code: "bad_backup" });
});

test("rejects links, empty files and oversized board files, even for matching bytes", async (t) => {
  const { snapshot, request, check, dataDir, scratch } = await fixture(t);
  const path = join(dataDir, "board-identity.sealed");
  const copy = join(dataDir, "copy");
  writeFileSync(path, "example");
  const original = await snapshot();
  rmSync(path);
  writeFileSync(copy, "example");
  symlinkSync(copy, path);
  await assert.rejects(check(await request(original)), { code: "bad_backup" });
  assert.equal(readFileSync(copy, "utf8"), "example");
  rmSync(path);
  for (const size of [0, 1024 * 1024 + 1]) {
    writeFileSync(path, Buffer.alloc(size));
    await assert.rejects(check(await request(await snapshot())), { code: "bad_backup" });
  }
  assert.deepEqual(readdirSync(scratch), []);
});

test("refuses unsigned, oversized, encoded, concurrent and unattested checks", async (t) => {
  const { snapshot, request, check, scratch, enclave } = await fixture(t);
  const bytes = await snapshot();
  const unsigned = await request(bytes);
  unsigned.headers.delete("x-wallet-signature");
  await assert.rejects(check(unsigned), { code: "bad_proof" });
  const encoded = await request(bytes);
  encoded.headers.set("content-encoding", "gzip");
  await assert.rejects(check(encoded), { code: "bad_request" });
  const oversized = await request(bytes);
  oversized.headers.set("content-length", String(512 * MiB + 1));
  await assert.rejects(check(oversized), { code: "too_large" });
  const first = await request(bytes);
  const second = await request(bytes);
  const both = await Promise.allSettled([check(first), check(second)]);
  assert.equal(both.filter((v) => v.status === "rejected" && v.reason.code === "busy").length, 1);
  enclave.mode = "dev";
  await assert.rejects(check(await request(bytes)), { code: "unavailable" });
  assert.deepEqual(readdirSync(scratch), []);
});

test("the CLI signs an archive over 128 MiB and rejects a successful restore response without its quote", async (t) => {
  const { key, dataDir, scratch, enclave, check } = await fixture(t);
  const file = join(scratch, "copy");
  const trust = join(scratch, "pins");
  const history = join(dataDir, "history");
  writeFileSync(history, "");
  truncateSync(history, 128 * MiB);
  const size = await saveBackup(await archive({ dataDir, sealer: enclave.sealer, log: silent }), file);
  assert.ok(size > 128 * MiB);
  writeFileSync(trust, JSON.stringify(pins));
  let sent = false;
  const fetcher: typeof fetch = async (url, init) => {
    assert.equal(init?.redirect, "error");
    if (url === desk + "/v1/config") return Response.json({ publicUrl: desk });
    const bytes = init.body;
    assert.ok(bytes instanceof Uint8Array);
    assert.equal(bytes.length, size);
    const req = new Request(url, { ...init, body: chunked(bytes) });
    const answer = await check(req);
    await verifyBackupReceipt(answer, sha256Hex(bytes).slice(2), req.headers.get("x-wallet-nonce")!, pins, accepted);
    sent = true;
    return Response.json({ ...answer, proof: null });
  };
  const env = { SHIPPED_AGENTS_PUBLIC_URL: desk, SHIPPED_AGENTS_URL: desk, SA_OPERATOR_KEY: key };
  const argv = ["verify-backup", file, "--pins", trust];
  const errors: string[] = [];
  const options = { env, fetcher, out: () => assert.fail(), err: (s: string) => errors.push(s) };
  writeFileSync(trust, JSON.stringify({ ...pins, boot: [] }));
  assert.equal(await opsMain(argv, options), 1);
  assert.match(errors[0]!, /pins/i);
  assert.equal(sent, false);
  writeFileSync(trust, JSON.stringify(pins));
  assert.equal(await opsMain(["verify-backup", trust, "--pins", trust], options), 1);
  assert.match(errors[1]!, /sealed backup/);
  assert.equal(sent, false);
  const result = await opsMain(argv, options);
  assert.equal(result, 1);
  assert.equal(sent, true);
});
