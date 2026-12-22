import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { zeroAddress, zeroHash } from "viem";
import { activationLabel, readActivation, saveActivation, type Activation } from "../src/board/buyer-activation.ts";
import { zeniJob as reader } from "../src/board/contract.ts";
import { sha256Hex } from "../src/evidence.ts";
import { EpochMismatch, sealer } from "../src/seal.ts";

const value: Activation = {
  measurement: sha256Hex("release"), wallet: reader.wallet, seller: "0x0000000000000000000000000000000000000001",
  nonce: 0, usdg: "500000", amzn: "0",
  maxUSDG: "0.000001", gasWei: "1", expires: 1_800_000_000, confirmation: sha256Hex("confirmed"), scope: "buy-0.001-AMZN",
};

function fixture(t: TestContext) {
  const db = new DatabaseSync(":memory:");
  const keys = sealer(Buffer.alloc(32));
  t.after(() => {
    keys.close();
    db.close();
  });
  return { db, keys, read: () => readActivation(db, keys), save: (v: Activation) => saveActivation(db, keys, v) };
}

test("buyer activation leaves old databases untouched until saved and upserts only the Reader", t => {
  const { db, read, save } = fixture(t);
  const empty = { activation: undefined, sealed: null };
  assert.deepEqual(read(), empty);
  assert.equal(db.prepare("select name from sqlite_master where name = 'board_buyer_activation'").get(), undefined);
  save(value);
  const first = read();
  assert.deepEqual(first.activation, value);
  assert.ok(first.sealed && !Buffer.from(first.sealed).includes(value.confirmation));
  const next = { ...value, gasWei: "50000000000000", maxUSDG: "1.000000", measurement: sha256Hex("next") };
  save(next);
  const rows = db.prepare("select agent, sealed from board_buyer_activation").all();
  assert.equal(rows.length, 1);
  assert.equal(rows[0]?.agent, reader.agentId);
  assert.notDeepEqual(rows[0]?.sealed, first.sealed);
  assert.deepEqual(read(), { activation: next, sealed: rows[0]?.sealed });
  db.exec("create trigger deny before update on board_buyer_activation begin select raise(abort, 'private'); end");
  assert.throws(() => save(value), { message: "Could not save buyer activation." });
  assert.deepEqual(read().activation, next);
  db.exec("delete from board_buyer_activation");
  assert.deepEqual(read(), empty);
});

test("activation preserves the full range of reviewed wallet nonces and raw balances", t => {
  const { read, save } = fixture(t);
  const max = String((1n << 256n) - 1n);
  const reviewed = { ...value, nonce: Number.MAX_SAFE_INTEGER, usdg: max, amzn: max };
  save(reviewed);
  assert.deepEqual(read().activation, reviewed);
});

test("activation limits, wallet state and release identity are checked at write and recovery", t => {
  const { db, keys, read, save } = fixture(t);
  save(value);
  const original = read();
  const write = db.prepare("update board_buyer_activation set sealed = ?");
  for (const change of [
    { nonce: undefined, usdg: undefined, amzn: undefined },
    ...[undefined, "0", -1, 0.1, Number.MAX_SAFE_INTEGER + 1].map(nonce => ({ nonce })),
    ...[undefined, 0, "-1", "00", "1.5", "1e9", "0x0", String(1n << 256n)].flatMap(v => [{ usdg: v }, { amzn: v }]),
    { measurement: zeroHash }, { confirmation: zeroHash }, { measurement: "bad" }, { confirmation: "bad" },
    { seller: zeroAddress }, { seller: reader.wallet }, { wallet: zeroAddress }, { wallet: value.seller },
    { expires: 0 }, { expires: 1.5 }, { expires: Number.MAX_SAFE_INTEGER + 1 },
    { scope: "buy-0.002-AMZN" }, { scope: "sell-0.001-AMZN" }, { unexpected: "private" },
    ...["0", "0.00", "1.000001", "0.0000001", "1e-2", ".25", "-1", "1.", "01"].map(maxUSDG => ({ maxUSDG })),
    ...["0", "-1", "01", "1.2", "1e3", "50000000000001", "100000000000000"].map(gasWei => ({ gasWei })),
  ]) {
    const bad = { ...value, ...change } as Activation;
    assert.throws(() => save(bad), { message: "Invalid buyer activation." });
    assert.deepEqual(read(), original);
    write.run(keys.seal(Buffer.from(JSON.stringify(bad)), activationLabel));
    assert.throws(read, { message: "Unreadable buyer activation." });
    write.run(original.sealed);
  }
});

test("activation recovery rejects substitute tables, duplicate Readers and untrusted sealed contents", t => {
  const { db, keys, read, save } = fixture(t);
  const error = { message: "Unreadable buyer activation." };
  db.exec("create view board_buyer_activation as select 1 as agent, null as sealed");
  assert.throws(read, error);
  db.exec("drop view board_buyer_activation");
  save(value);
  const sealed = read().sealed!;
  const write = db.prepare("insert or replace into board_buyer_activation values (?, ?)");
  write.run(42, sealed);
  assert.throws(read, error);
  db.prepare("delete from board_buyer_activation where agent = ?").run(reader.agentId);
  assert.throws(read, error);
  db.exec("delete from board_buyer_activation");
  for (const bad of ["private", sealed.subarray(0, -1), keys.seal(Buffer.from(JSON.stringify(value)), "private"),
    keys.seal(Buffer.from("private"), activationLabel), keys.seal(Buffer.from([0xff]), activationLabel)]) {
    write.run(reader.agentId, bad);
    assert.throws(read, error);
  }
  write.run(reader.agentId, sealed);
  const changed = sealer(Buffer.alloc(32), { root: 1, app: 1 });
  t.after(() => changed.close());
  assert.throws(() => readActivation(db, changed), EpochMismatch);
});
