import { test } from "node:test";
import assert from "node:assert/strict";
import fs, { mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, statSync, symlinkSync, writeFileSync, type StatSyncOptions } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { keystore } from "../src/keystore.ts";
import { backup, EpochMismatch, header, reseal, restore, sealedFiles, sealer, shred, writeAtomic, type Epochs } from "../src/seal.ts";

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

  const forged = Buffer.from(sealed);
  forged.writeUInt32BE(9, 1);
  assert.throws(() => sealer(root(1), { root: 9, app: 3 }).open(forged, "note:x"), /does not open/, "the epochs are authenticated");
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

test("sealed keys open only under their own name and key, and retired keys stay readable", () => {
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
});

test("a backup restores into another data directory of the same app, also after a key rotation", async () => {
  const dir = temp();
  const old = sealer(root(1));
  const keys = keystore(dir, old);
  const address = keys.create("agent-b").address;
  writeFileSync(join(dir, "store.sqlite"), "rows");
  writeFileSync(join(dir, "store.sqlite-wal"), "in flight");
  const archive = backup(dir, old, 1_700_000_000);
  assert.ok(!archive.toString("latin1").includes("rows"), "the store is encrypted in the archive");

  const same = join(temp(), "data");
  assert.deepEqual(await restore(archive, same, old), { at: 1_700_000_000, files: ["keys/agent-b.sealed", "store.sqlite"] });
  assert.equal(keystore(same, old).load("agent-b").address, address);
  assert.equal(readFileSync(join(same, "store.sqlite"), "utf8"), "rows");

  const rotated = sealer(root(2), { root: 1, app: 0 });
  await assert.rejects(restore(archive, join(temp(), "data"), rotated), EpochMismatch);
  const later = join(temp(), "data");
  await restore(archive, later, rotated, async (epochs) => sealer(root(1), epochs));
  assert.equal(keystore(later, rotated).load("agent-b").address, address);
  await assert.rejects(restore(archive, later, old), /not empty/);
  await assert.rejects(restore(archive, join(temp(), "data"), sealer(root(3))), /does not open/);
});
