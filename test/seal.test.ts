import { test } from "node:test";
import assert from "node:assert/strict";
import fs, { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, statSync, symlinkSync, writeFileSync, type StatSyncOptions } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { restoreBackup } from "../src/backup.ts";
import { createMail, emailSettings } from "../src/email.ts";
import { createNotices } from "../src/notices.ts";
import { openInvites } from "../src/invites.ts";
import { keystore } from "../src/keystore.ts";
import { logger } from "../src/log.ts";
import { modelKeys } from "../src/modelkeys.ts";
import { backupBlobs, backupFrames, BackupError, EpochMismatch, header, isEnd, RESTORING, reseal, restore, sealedFiles, sealer, settleRestore, shred, writeAtomic, type BackupFile, type Epochs, type Sealer } from "../src/seal.ts";

const root = (byte: number) => new Uint8Array(32).fill(byte);
const temp = () => mkdtempSync(join(tmpdir(), "sa-seal-"));

test("a sealed blob opens only under its label, key and epochs", () => {
  const a = sealer(root(1), { root: 2, app: 3 });
  const sealed = a.seal(Buffer.from("secret"), "note:x");
  assert.equal(a.open(sealed, "note:x").toString(), "secret");
  assert.deepEqual(header(sealed).epochs, { root: 2, app: 3 });
  assert.throws(() => a.open(sealed, "note:y"), /cannot be opened as note:y/);
  assert.throws(() => sealer(root(2), { root: 2, app: 3 }).open(sealed, "note:x"), /does not open/);
  assert.throws(() => sealer(root(1), { root: 3, app: 3 }).open(sealed, "note:x"), EpochMismatch);

  const relabelled = Buffer.from(sealed);
  relabelled.writeUInt32BE(9, 1);
  assert.throws(() => sealer(root(1), { root: 9, app: 3 }).open(relabelled, "note:x"), /does not open/, "the epochs are authenticated");
  assert.throws(() => a.open(sealed.subarray(0, 20), "note:x"), /truncated|format/);

  a.close();
  assert.throws(() => a.seal(Buffer.from("x"), "note:x"), /closed/);
});

test("re-sealing moves every blob to the current epochs and asks for each old key once", async () => {
  const dir = temp();
  const old = { root: 0, app: 0 };
  const before = sealer(root(1), old);
  mkdirSync(join(dir, "keys", "retired"), { recursive: true });
  mkdirSync(join(dir, "notes", "seat-1"), { recursive: true });
  const files = { "keys/a.sealed": "key:a", "keys/retired/b.sealed": "key:b", "notes/seat-1/n.sealed": "note:seat-1:n" };
  for (const [path, label] of Object.entries(files)) writeFileSync(join(dir, path), before.seal(Buffer.from(label), label));
  writeFileSync(join(dir, "store.sqlite"), "not sealed");

  const current = sealer(root(2), { root: 1, app: 0 });
  writeFileSync(join(dir, "keys", "c.sealed"), current.seal(Buffer.from("key:c"), "key:c"));
  const asked: Epochs[] = [];
  const moved = await reseal(dir, current, async (epochs) => {
    asked.push(epochs);
    return sealer(root(1), epochs);
  });
  assert.deepEqual(asked, [old]);
  assert.deepEqual(moved.map((p) => p.slice(dir.length + 1)).sort(), Object.keys(files).sort());
  for (const [path, label] of [...Object.entries(files), ["keys/c.sealed", "key:c"]]) assert.equal(current.open(readFileSync(join(dir, path!)), label!).toString(), label);
  assert.deepEqual(await reseal(dir, current, async () => assert.fail("nothing is left to move")), []);
  assert.equal(readFileSync(join(dir, "store.sqlite"), "utf8"), "not sealed");
});

test("a re-seal that cannot get an old key leaves the files as they were", async () => {
  const dir = temp();
  const path = join(dir, "x.sealed");
  const sealed = sealer(root(1)).seal(Buffer.from("x"), "x");
  writeFileSync(path, sealed);
  await assert.rejects(reseal(dir, sealer(root(2), { root: 1, app: 0 }), async () => Promise.reject(new Error("compose hash not allowed at app epoch 0"))), /not allowed/);
  assert.deepEqual(readFileSync(path), sealed);
  assert.deepEqual(sealedFiles(dir), [path]);
});

test("atomic writes leave the new file in place, private, and nothing else", () => {
  const dir = temp();
  const path = join(dir, "f.sealed");
  writeAtomic(path, Buffer.from("one"));
  writeAtomic(path, Buffer.from("two"));
  assert.equal(readFileSync(path, "utf8"), "two");
  assert.equal(statSync(path).mode & 0o777, 0o600);
  assert.deepEqual(readdirSync(dir), ["f.sealed"]);
});

test("shredding never writes through a link that took a file's place after the check", (t) => {
  const dir = temp();
  const target = join(dir, "elsewhere");
  writeFileSync(target, "keep me");
  const path = join(dir, "note.sealed");
  symlinkSync(target, path);
  const lstat = fs.lstatSync;
  // The check still sees the file that was there; the link is what the open finds.
  t.mock.method(fs, "lstatSync", (p: string, options?: StatSyncOptions) => lstat(p === path ? target : p, options));
  syncBuiltinESMExports();
  try {
    assert.throws(() => shred(path), { code: "ELOOP" });
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  }
  assert.equal(readFileSync(target, "utf8"), "keep me");
});

test("sealed keys open only under their own name and key, retired keys stay readable, and destroyed ones are gone", () => {
  const dir = temp();
  const keys = keystore(dir, sealer(root(7)));
  const a = keys.create("agent-1");
  keys.create("agent-2");
  assert.equal(keys.load("agent-1").address, a.address);
  assert.throws(() => keys.create("agent-1"), /already exists/);
  assert.ok(!readFileSync(join(dir, "keys", "agent-1.sealed")).toString("latin1").includes(a.address.slice(2)));
  assert.throws(() => keystore(dir, sealer(root(8))).load("agent-1"));
  renameSync(join(dir, "keys", "agent-2.sealed"), join(dir, "keys", "agent-3.sealed"));
  assert.throws(() => keys.load("agent-3"), /cannot be opened as key:agent-3/);
  assert.throws(() => keys.create("../escape"), /not allowed/);
  assert.equal(statSync(join(dir, "keys")).mode & 0o777, 0o700);
  assert.equal(statSync(join(dir, "keys", "agent-1.sealed")).mode & 0o777, 0o600);

  keys.retire("agent-1");
  assert.equal(keys.has("agent-1"), false);
  assert.equal(keys.loadRetired("agent-1").address, a.address);
  assert.throws(() => keys.create("agent-1"), /already exists/);
  assert.deepEqual([keys.list(), keys.retired()], [["agent-3"], ["agent-1"]]);

  keys.create("trade-1");
  keys.destroy("trade-1");
  assert.equal(existsSync(join(dir, "keys", "trade-1.sealed")), false, "a destroyed key's file is gone");
  assert.throws(() => keys.loadOrCreate("trade-1"), /already exists/, "and its name is never used again");
  assert.deepEqual([keys.list(), keys.retired()], [["agent-3"], ["agent-1"]]);
  assert.throws(() => keys.destroy("trade-1"), /does not exist/);
});

/** Every file under `dir`, as the desk's backup lists them. */
const filesOf = (dir: string): BackupFile[] =>
  readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((e) => e.isFile())
    .map((e) => {
      const path = join(e.parentPath, e.name);
      return { name: path.slice(dir.length + 1), path, size: statSync(path).size };
    })
    .sort((a, b) => a.name.localeCompare(b.name));

const collect = async <T>(source: AsyncIterable<T>) => {
  const out: T[] = [];
  for await (const item of source) out.push(item);
  return out;
};
const archiveOf = (files: BackupFile[], key: Sealer, at?: number) => collect(backupFrames(files, key, at));

test("a restore ends the backup's invite codes by the backup's own time or now, whichever is earlier, in the staged store, all of them when it names no time, so a restart right after the move finds them ended", async () => {
  const key = sealer(root(1));
  const enclave = { sealer: key, sealerAt: async () => key };
  const source = temp();
  const db = new DatabaseSync(join(source, "desk.sqlite"));
  const invites = openInvites(db, () => 1_699_000_000);
  invites.code({ uses: 1, expiresAt: 1_800_000_000, note: "open past the backup" });
  invites.code({ uses: 1, expiresAt: 1_699_500_000, note: "ended before it" });
  db.close();
  const ends = (dir: string) => {
    const copy = new DatabaseSync(join(dir, "desk.sqlite"));
    try {
      return (copy.prepare("select note, expires_at from invite_codes order by note").all() as { note: string; expires_at: number }[]).map((r) => [r.note, r.expires_at]);
    } finally {
      copy.close();
    }
  };
  const lines: { msg: string; codes?: number; backupAt?: number | null }[] = [];
  const log = logger({ write: (line) => void lines.push(JSON.parse(line)) });

  // Cut right after the move, before anything else a restore does: a backup older than now ends its codes at its own time.
  const dated = join(temp(), "data");
  assert.equal((await restoreBackup(await archiveOf(filesOf(source), key, 1_700_000_000), dated, enclave, log)).at, 1_700_000_000);
  assert.deepEqual(ends(dated), [["ended before it", 1_699_500_000], ["open past the backup", 1_700_000_000]]);
  const undated = join(temp(), "data");
  assert.equal((await restoreBackup(await archiveOf(filesOf(source), key, Number.NaN), undated, enclave, log)).at, null);
  assert.deepEqual(ends(undated), [["ended before it", 0], ["open past the backup", 0]], "a backup that names no time ends them all");
  // A backup dated after this machine's now, its clock or the backup's running ahead: the codes end now.
  const ahead = join(temp(), "data");
  assert.equal((await restoreBackup(await archiveOf(filesOf(source), key, 1_750_000_000), ahead, enclave, log, () => 1_720_000_000)).at, 1_750_000_000);
  assert.deepEqual(ends(ahead), [["ended before it", 1_699_500_000], ["open past the backup", 1_720_000_000]], "the earliest of the code's expiry, the backup's time and now");
  const said = "restore: expired the invite codes the backup held; make new ones for anyone who still needs one";
  assert.deepEqual(lines.map((l) => [l.msg, l.codes, l.backupAt]), [[said, 1, 1_700_000_000], [said, 2, null], [said, 1, 1_750_000_000]]);
});

test("a restore leaves out the clients' model keys the backup held, since a key replaced or removed after it must not come back", async () => {
  const key = sealer(root(1));
  const enclave = { sealer: key, sealerAt: async () => key };
  const source = temp();
  const held = modelKeys(source, key);
  const kept = `sk-ant-api03-${"r".repeat(90)}`;
  held.put({ kind: "seat", id: "26705" }, kept);
  held.put({ kind: "quote", id: randomUUID() }, kept);
  writeFileSync(join(source, "kept.txt"), "kept");
  const lines: { msg: string; keys?: number }[] = [];
  const data = join(temp(), "data");
  await restoreBackup(await archiveOf(filesOf(source), key, 1_700_000_000), data, enclave, logger({ write: (line) => void lines.push(JSON.parse(line)) }));
  assert.equal(existsSync(join(data, "model-keys")), false);
  assert.equal(readFileSync(join(data, "kept.txt"), "utf8"), "kept", "everything else is restored");
  assert.equal(modelKeys(data, key).reveal({ kind: "seat", id: "26705" }), null);
  assert.deepEqual(lines.filter((l) => l.msg.includes("model keys")).map((l) => l.keys), [2]);
});

test("a restore forgets every email update request the backup held, and keeps every stop", async () => {
  const key = sealer(root(1));
  const enclave = { sealer: key, sealerAt: async () => key };
  const source = temp();
  const db = new DatabaseSync(join(source, "desk.sqlite"));
  const mail = createMail({ db, sealer: key, provider: null, settings: { ...emailSettings({}), domain: "mail.agents.test" }, holder: () => null });
  const notices = createNotices({ db, sealer: key, provider: null, mail: mail.senders, perDay: 50, publicUrl: "https://desk.test", tasks: { get: () => undefined, forQuote: () => undefined, events: () => [] }, payments: () => [] });
  const quoteId = randomUUID();
  notices.ask(quoteId, "0x00000000000000000000000000000000000000c1", "ana@example.com", Math.floor(Date.now() / 1000) + 3_600);
  mail.senders.block(mail.senders.hash("bo@example.com"), "notices", "asked to stop");
  db.close();
  const lines: { msg: string; requests?: number }[] = [];
  const data = join(temp(), "data");
  await restoreBackup(await archiveOf(filesOf(source), key, 1_700_000_000), data, enclave, logger({ write: (line) => void lines.push(JSON.parse(line)) }));
  const restored = new DatabaseSync(join(data, "desk.sqlite"));
  try {
    assert.equal((restored.prepare("select count(*) as n from notice_requests").get() as { n: number }).n, 0);
    assert.deepEqual(restored.prepare("select scope, reason from mail_suppressed").all().map((r) => ({ ...r })), [{ scope: "notices", reason: "asked to stop" }]);
  } finally {
    restored.close();
  }
  assert.deepEqual(lines.filter((l) => l.msg.includes("email update")).map((l) => l.requests), [1]);
});

test("a backup restores into another data directory of the same app, also after a key rotation", async () => {
  const dir = temp();
  const old = sealer(root(1));
  const keys = keystore(dir, old);
  const address = keys.create("agent-b").address;
  // A four-byte marker can also occur by chance in the multi-megabyte archive.
  const rows = "private store fixture for the backup restore test";
  writeFileSync(join(dir, "store.sqlite"), rows);
  writeFileSync(join(dir, "big.bin"), Buffer.alloc(3 * (1 << 20) + 5, 7));
  const frames = await archiveOf(filesOf(dir), old, 1_700_000_000);
  const archive = Buffer.concat(frames);
  assert.ok(!archive.includes(Buffer.from(rows)), "the store is encrypted in the archive");
  assert.ok(frames.every((f) => f.length <= (1 << 20) + 4_096), "no frame holds more than a chunk");
  assert.ok(isEnd((await collect(backupBlobs([archive]))).at(-1)!), "the last frame is the end, readable without the key");

  const same = join(temp(), "data");
  assert.deepEqual(await restore([archive], same, old), { at: 1_700_000_000, files: ["big.bin", "keys/agent-b.sealed", "store.sqlite"] });
  assert.equal(keystore(same, old).load("agent-b").address, address);
  assert.equal(readFileSync(join(same, "store.sqlite"), "utf8"), rows);
  assert.ok(readFileSync(join(same, "big.bin")).equals(Buffer.alloc(3 * (1 << 20) + 5, 7)));
  assert.equal(existsSync(join(same, RESTORING)), false);

  const rotated = sealer(root(2), { root: 1, app: 0 });
  await assert.rejects(restore([archive], join(temp(), "data"), rotated), EpochMismatch);
  const later = join(temp(), "data");
  await restore(frames, later, rotated, async (epochs) => sealer(root(1), epochs));
  assert.equal(keystore(later, rotated).load("agent-b").address, address);
  assert.equal(header(readFileSync(join(later, "keys", "agent-b.sealed"))).epochs.root, 1, "re-sealed under the current epochs");
});

test("a wrong, partial or tampered archive is refused before anything is written, and so is a data directory in use", async () => {
  const dir = temp();
  const key = sealer(root(1));
  keystore(dir, key).create("agent-c");
  writeFileSync(join(dir, "desk.sqlite"), "rows");
  const frames = await archiveOf(filesOf(dir), key);
  const other = await archiveOf(filesOf(dir), key);
  const empty = () => join(temp(), "data");
  const refused = async (source: Buffer[], why: RegExp, into = empty(), opener = key) => {
    await assert.rejects(restore(source, into, opener), (error: Error) => error instanceof BackupError && why.test(error.message));
    assert.deepEqual(existsSync(into) ? readdirSync(into) : [], [], "nothing is left in the data directory");
  };

  await refused(frames.slice(0, -1), /cut short: it has no end/);
  await refused([Buffer.concat(frames).subarray(0, -10)], /cut short/);
  await refused([frames[0]!, frames[2]!, frames[1]!, ...frames.slice(3)], /missing or out of place/);
  await refused([frames[0]!, other[1]!, ...frames.slice(2)], /missing or out of place/);
  await refused([...frames, frames.at(-1)!], /goes on after its end/);
  await refused([Buffer.from("PK\u0003\u0004 not a backup at all")], /not a backup|cut short/);
  await refused(frames, /does not open with this key/, empty(), sealer(root(9)));
  const flipped = Buffer.from(frames[1]!);
  flipped[flipped.length - 20]! ^= 1;
  await refused([frames[0]!, flipped, ...frames.slice(2)], /does not open/);

  const used = temp();
  writeFileSync(join(used, "desk.sqlite"), "another desk");
  await assert.rejects(restore(frames, used, key), /already holds desk\.sqlite; restore into an empty data directory/);
  assert.equal(readFileSync(join(used, "desk.sqlite"), "utf8"), "another desk");
});

test("a restore cut off while moving into place finishes at the next start; one cut off while unpacking is dropped", () => {
  const dir = temp();
  mkdirSync(join(dir, RESTORING, "keys"), { recursive: true });
  writeFileSync(join(dir, RESTORING, "keys", "a.sealed"), "a");
  writeFileSync(join(dir, RESTORING, "desk.sqlite"), "rows");
  assert.equal(settleRestore(dir), false, "no mark: the unpack never finished");
  assert.deepEqual(readdirSync(dir), []);

  mkdirSync(join(dir, RESTORING, "keys"), { recursive: true });
  writeFileSync(join(dir, RESTORING, "keys", "a.sealed"), "a");
  writeFileSync(join(dir, RESTORING, ".complete"), "");
  // The store was moved into place before the stop; the keys were not.
  writeFileSync(join(dir, "desk.sqlite"), "rows");
  assert.equal(settleRestore(dir), true);
  assert.deepEqual(readdirSync(dir).sort(), ["desk.sqlite", "keys"]);
  assert.equal(readFileSync(join(dir, "keys", "a.sealed"), "utf8"), "a");
});
