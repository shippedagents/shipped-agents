import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, readdirSync, rmSync, statfsSync, symlinkSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { bytesToHex, hexToBytes } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { operatorAuth, signOperator } from "../src/access.ts";
import { archive, restoreBackup, saveBackup } from "../src/backup.ts";
import { backupCheck, backupScratch, readBackup, verifyBackupReceipt } from "../src/backup-check.ts";
import { openEnclave, type Enclave } from "../src/enclave.ts";
import { sha256Hex } from "../src/evidence.ts";
import { keystore } from "../src/keystore.ts";
import { silent } from "../src/log.ts";
import { modelKeys } from "../src/modelkeys.ts";
import { opsMain } from "../src/operator.ts";
import { restore } from "../src/seal.ts";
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
  return { check, request, snapshot, store, dataDir, scratch, accounts, enclave, key };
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
  assert.equal(backupScratch(17 * MiB, 0, fs), "/tmp");
  assert.throws(() => backupScratch(20 * MiB, 0, fs), { code: "unavailable" });
  assert.throws(() => backupScratch(1, 0, { ...fs, type: 0 }), { code: "unavailable" });
  assert.throws(() => backupScratch(1, 0, { ...fs, ffree: 100 }), { code: "unavailable" });
  const size = 512 * MiB;
  const free = { ...fs, bavail: 1_608 * MiB / fs.bsize };
  assert.equal(backupScratch(size, 0, free), "/tmp");
  assert.throws(() => backupScratch(size, 0, { ...free, bavail: free.bavail - 1 }), { code: "unavailable" });
  free.bavail -= size / fs.bsize;
  assert.equal(backupScratch(size, size, free), "/tmp");
  assert.throws(() => backupScratch(size, size, { ...free, bavail: free.bavail - 1 }), { code: "unavailable" });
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
