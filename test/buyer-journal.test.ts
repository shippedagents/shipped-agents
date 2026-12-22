import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { zeroHash } from "viem";
import { buyerLabel, readBuyerJournal } from "../src/board/buyer-journal.ts";
import { createWant } from "../src/board/buyer-wire.ts";
import { zeniJob as reader } from "../src/board/contract.ts";
import { sha256Hex } from "../src/evidence.ts";
import { sealer } from "../src/seal.ts";

const state = createWant(250_000n, 123);
const pending = {
  state, seller: "0x0000000000000000000000000000000000000001", confirmation: sha256Hex("confirmed"),
  gasWei: "50000000000000", posted: false, transactions: [],
};
const order = { hash: sha256Hex("order"), price: "250000", usdg: "500000", amzn: "0" };
const approve = { action: "approve", hash: sha256Hex("approve"), nonce: 0, gasWei: "10000000000000" };
const fill = { ...approve, action: "fill", hash: sha256Hex("fill"), nonce: 1, gasWei: "30000000000000" };
const revoke = { ...approve, action: "revoke", hash: sha256Hex("revoke"), nonce: 2 };
const submitted = { ...pending, posted: true, order, transactions: [approve, fill] };
const verified = { ...submitted, verified: fill.hash };

function fixture(t: TestContext) {
  const db = new DatabaseSync(":memory:");
  const keys = sealer(Buffer.alloc(32));
  t.after(() => {
    keys.close();
    db.close();
  });
  const read = () => readBuyerJournal(db, keys);
  const write = (value: object) => {
    const sealed = keys.seal(Buffer.from(JSON.stringify(value)), buyerLabel);
    db.prepare("insert or replace into board_buyer values (?, ?)").run(reader.agentId, sealed);
    return sealed;
  };
  return { db, keys, read, write };
}

test("the buyer accepts only one Reader row sealed for the AMZN journal", t => {
  const { db, keys, read, write } = fixture(t);
  const empty = { journal: undefined, sealed: null };
  assert.deepEqual(read(), empty);
  db.exec("create view board_buyer as select 1 as agent, null as sealed");
  assert.throws(read);
  db.exec("drop view board_buyer; create table board_buyer (agent integer primary key, sealed blob not null)");
  assert.deepEqual(read(), empty);
  const valid = write(pending);
  assert.deepEqual(read().sealed, new Uint8Array(valid));
  db.prepare("insert into board_buyer values (14, ?)").run(valid);
  assert.throws(read);
  db.prepare("delete from board_buyer where agent = ?").run(reader.agentId);
  assert.throws(read);
  db.exec("delete from board_buyer");
  const plain = Buffer.from(JSON.stringify(pending));
  for (const data of ["invalid", valid.subarray(0, -1), keys.seal(plain, "board/other"), keys.seal(Buffer.from([0xff]), buyerLabel)]) {
    db.prepare("insert or replace into board_buyer values (?, ?)").run(reader.agentId, data);
    assert.throws(read);
  }
  db.exec("delete from board_buyer; alter table board_buyer rename column sealed to obsolete");
  assert.throws(read);
});

test("buyer recovery preserves uncertain publication, rejected sends, failed fills and report previews", t => {
  const { db, read, write } = fixture(t);
  db.exec("create table board_buyer (agent integer primary key, sealed blob not null)");
  const refused = { ...fill, refused: true };
  for (const value of [
    pending, { ...pending, posted: true }, { ...submitted, transactions: [{ ...approve, refused: true }] },
    { ...submitted, transactions: [approve] }, { ...submitted, transactions: [approve, refused, fill] },
    { ...submitted, transactions: [approve, refused, { ...revoke, nonce: 1 }] },
    { ...submitted, transactions: [approve, { ...fill, reverted: true }, revoke] },
    { ...submitted, transactions: [approve, { ...revoke, nonce: 1, reverted: true }, { ...revoke, hash: sha256Hex("retry") }] },
    submitted, verified, { ...verified, report: "pending" }, { ...verified, report: "sent" },
  ]) {
    write(value);
    assert.deepEqual(read().journal, value);
  }
});

test("buyer recovery rejects mismatched terms, overspending and inconsistent receipts", t => {
  const { db, read, write } = fixture(t);
  db.exec("create table board_buyer (agent integer primary key, sealed blob not null)");
  const altered = { ...state.want, expiry: state.want.expiry + 1 };
  for (const change of [
    { seller: reader.wallet }, { confirmation: zeroHash }, { unknown: true },
    { state: { ...state, want: altered } }, { state: { ...state, wantId: sha256Hex("different") } },
    { state: { ...state, secret: createWant(250_000n, 123).secret } }, { state: { ...state, secret: zeroHash } },
    { order: undefined }, { order: { ...order, price: "250001" } }, { order: { ...order, usdg: "0" } },
    { gasWei: "50000000000001" }, { gasWei: "39999999999999" }, { transactions: [fill] },
    { transactions: [approve, { ...fill, nonce: 0 }] }, { transactions: [approve, { ...fill, nonce: 2 }] },
    { transactions: [approve, { ...fill, hash: approve.hash }] },
    { transactions: [approve, { ...approve, nonce: 1 }] }, { transactions: [{ ...approve, refused: true }, fill] },
    { transactions: [approve, fill, { ...revoke, gasWei: "10000000000001" }] },
    { transactions: [approve, fill, revoke] }, { transactions: [approve, { ...fill, reverted: true }], verified: fill.hash },
    { transactions: [approve, { ...revoke, refused: true, reverted: true }] },
    { verified: approve.hash }, { transactions: [approve, { ...fill, refused: true }], verified: fill.hash },
    { report: "pending" }, { report: "sent" }, { transactions: [approve, fill, revoke], verified: fill.hash },
  ]) {
    write({ ...submitted, ...change });
    assert.throws(read);
  }
});

test("a partial AMZN fill keeps the exact paid fraction and permits bounded allowance cleanup", t => {
  const { db, read, write } = fixture(t);
  db.exec("create table board_buyer (agent integer primary key, sealed blob not null)");
  const partial = { hash: fill.hash, paid: "125000", received: "500000000000000" };
  const failed = { ...revoke, gasWei: "5000000000000", reverted: true };
  const retry = { ...revoke, nonce: 3, hash: sha256Hex("retry"), gasWei: "5000000000000" };
  for (const cleanup of [[], [revoke], [failed], [failed, retry], [{ ...revoke, refused: true }, revoke]]) {
    const record = { ...submitted, partial, transactions: [approve, fill, ...cleanup] };
    write(record);
    assert.deepEqual(read().journal, record);
  }
  for (const change of [
    { verified: fill.hash }, { report: "pending" }, { report: "sent", verified: fill.hash },
    { order: undefined, transactions: [] }, { transactions: [approve] },
    { transactions: [approve, { ...fill, refused: true }] },
    { transactions: [approve, { ...fill, reverted: true }, revoke] },
    { transactions: [approve, fill, { ...fill, nonce: 2, gasWei: "1" }] },
    { transactions: [approve, fill, revoke, retry] },
    { transactions: [approve, fill, failed, { ...retry, gasWei: "5000000000001" }] },
    { transactions: [approve, fill, failed, { ...retry, nonce: 2 }] },
  ]) {
    write({ ...submitted, partial, ...change });
    assert.throws(read);
  }
});

test("recovered fill quantities must be positive, strictly partial and exactly proportional in raw units", t => {
  const { db, read, write } = fixture(t);
  db.exec("create table board_buyer (agent integer primary key, sealed blob not null)");
  const partial = { hash: fill.hash, paid: "1", received: "4000000000" };
  write({ ...submitted, partial });
  assert.deepEqual(read().journal?.partial, partial);
  for (const change of [
    { hash: approve.hash }, { hash: zeroHash }, { paid: "0", received: "0" }, { paid: "01" }, { paid: 1 },
    { paid: "250000", received: state.want.qtyWei }, { paid: "500000", received: "2000000000000000" },
    { received: "3999999999" }, { received: "4000000001" }, { received: "-1" }, { paid: "2" }, { extra: true },
  ]) {
    write({ ...submitted, partial: { ...partial, ...change } });
    assert.throws(read);
  }
});

test("a dropped transaction frees its nonce, keeps its gas counted and never counts as the approval or the purchase", t => {
  const { db, read, write } = fixture(t);
  db.exec("create table board_buyer (agent integer primary key, sealed blob not null)");
  const lost = { ...approve, hash: sha256Hex("lost"), at: 1_800_000_000, dropped: true };
  const cheap = { ...fill, hash: sha256Hex("lost fill"), gasWei: "5000000000000", dropped: true };
  for (const transactions of [
    [lost], [lost, approve], [lost, approve, fill], [{ ...approve, at: 1_800_000_000 }, fill],
    [approve, { ...fill, dropped: true }], [approve, cheap, fill], [approve, { ...fill, dropped: true }, { ...revoke, nonce: 1 }],
    [approve, { ...revoke, nonce: 1, dropped: true }, { ...revoke, nonce: 1 }],
    [approve, { ...fill, gasWei: "5000000000000", reverted: true }, { ...revoke, dropped: true }, { ...revoke, hash: sha256Hex("retry") }],
  ]) {
    const value = { ...submitted, transactions };
    write(value);
    assert.deepEqual(read().journal, value);
  }
  write({ ...submitted, transactions: [approve, { ...fill, refused: true }, { ...fill, dropped: true }, { ...revoke, nonce: 1 }] });
  assert.equal(read().journal?.transactions.length, 4);
  for (const change of [
    { transactions: [{ ...approve, dropped: true, refused: true }] },
    { transactions: [approve, { ...fill, dropped: true, reverted: true }] },
    { transactions: [approve, { ...fill, dropped: true, refused: true }] },
    { transactions: [{ ...approve, dropped: false }] }, { transactions: [{ ...approve, at: 0 }] },
    { transactions: [{ ...approve, at: 1.5 }] }, { transactions: [{ ...approve, at: "1800000000" }] },
    { transactions: [lost, fill] }, { transactions: [lost, { ...revoke, nonce: 0 }] },
    { transactions: [approve, { ...fill, dropped: true }, fill] },
    { transactions: [approve, { ...cheap, gasWei: "10000000000001" }, fill] },
    { transactions: [approve, { ...fill, dropped: true }], verified: fill.hash },
    { transactions: [approve, { ...fill, dropped: true }], partial: { hash: fill.hash, paid: "125000", received: "500000000000000" } },
    { transactions: [approve, { ...fill, dropped: true, nonce: 2 }, { ...revoke, nonce: 1 }] },
    { transactions: [approve, { ...fill, gasWei: "5000000000000", reverted: true }, revoke, { ...revoke, hash: sha256Hex("late"), nonce: 3, dropped: true }] },
  ]) {
    write({ ...submitted, ...change });
    assert.throws(read);
  }
});
