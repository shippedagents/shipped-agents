import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { zeniJob as reader } from "../src/board/contract.ts";
import { readStockJournal, stockLabel } from "../src/board/stock-journal.ts";
import { sha256Hex } from "../src/evidence.ts";
import { sealer } from "../src/seal.ts";

const application = { job: 17, quote: sha256Hex("terms"), acknowledged: false, transactions: [] };
const state = { confirmed: sha256Hex("confirmed"), joinedAt: 1, active: 17, applications: { 17: application } };
const tx = { action: "deliver", hash: sha256Hex("tx"), nonce: 0, at: 2, wei: "999999999999999" };

function fixture(t: TestContext) {
  const db = new DatabaseSync(":memory:");
  const keys = sealer(Buffer.alloc(32));
  t.after(() => {
    keys.close();
    db.close();
  });
  db.exec("create table board_stock (agent integer primary key, sealed blob not null)");
  const write = db.prepare("insert or replace into board_stock (agent, sealed) values (?, ?)");
  return (value: object) => {
    write.run(reader.agentId, keys.seal(Buffer.from(JSON.stringify(value)), stockLabel));
    return readStockJournal(db, keys).journal;
  };
}

test("stock recovery accepts pending applications and the full board gas limit", t => {
  const read = fixture(t);
  const report = { ...application, acknowledged: true, report: sha256Hex("report") };
  for (const app of [application, report, { ...report, uploaded: true, transactions: [tx] }]) {
    const saved = { ...state, applications: { 17: app } };
    assert.deepEqual(read(saved), saved);
  }
});

test("stock recovery refuses inconsistent applications and transaction records", t => {
  const read = fixture(t);
  for (const change of [{ active: 18 }, { confirmed: undefined }, { joinedAt: undefined }, { applications: {} }]) {
    assert.throws(() => read({ ...state, ...change }));
  }
  for (const change of [{ job: 18 }, { uploaded: true }, { transactions: [tx] },
    { report: sha256Hex("report"), uploaded: true, transactions: [{ ...tx, wei: "1000000000000000" }] }]) {
    assert.throws(() => read({ ...state, applications: { 17: { ...application, ...change } } }));
  }
});
