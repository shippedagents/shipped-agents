import { after, test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs, { appendFileSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Address, Hash } from "viem";
import { hashJson } from "@shippedcalls/sdk";
import { DEEDS } from "../src/chain.ts";
import { books, DAY, ledger, LedgerError } from "../src/ledger.ts";
import { bondRule, policyOf } from "../src/policy.ts";

const USDG: Address = "0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168";
const self: Address = "0x00000000000000000000000000000000000000a1";
const shop: Address = "0x00000000000000000000000000000000000000b1";
const policy = policyOf([{ chainId: 4663, asset: USDG, symbol: "USDG", decimals: 6, perPayment: 5_000_000n, perJob: 8_000_000n, perDay: 10_000_000n }]);
const rule = policy.rules[0]!;
const tx = (n: number) => `0x${n.toString(16).padStart(64, "0")}` as Hash;
const pay = (amount: bigint, scope = "task:1", call?: string) => ({ kind: "payment" as const, agentId: "7", scope, client: null, mark: "earned" as const, product: null, skill: null, purpose: "data", chainId: 4663, asset: USDG, amount, to: shop, call });
const dirs: string[] = [];
after(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));
const temp = (prefix: string) => {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
};
const fresh = () => join(temp("sa-ledger-"), "ledger.jsonl");

test("a final line cut short by a crash is dropped and the ledger opens", () => {
  const path = fresh();
  const book = ledger(path);
  book.settle(book.authorize(policy, self, pay(1_000_000n)).seq, tx(1));
  book.close();
  appendFileSync(path, '{"agentId":"7","amount":"2000');
  const messages: string[] = [];
  const reopened = ledger(path, { onRecover: (m) => messages.push(m) });
  assert.equal(reopened.entries().length, 2);
  assert.match(messages[0]!, /dropped a torn final entry/);
  assert.ok(readFileSync(path, "utf8").endsWith("}\n"));
  reopened.authorize(policy, self, pay(1_000_000n));
  reopened.close();
  assert.equal(ledger(path).entries().length, 3);
});

test("a write the disk cuts short is finished or undone, so no later entry lands behind a partial one", (t) => {
  const path = fresh();
  const book = ledger(path);
  book.authorize(policy, self, pay(1_000_000n));
  const write = fs.writeSync;
  // The next write stops after ten bytes; then the disk is full, or has room again.
  const short = (then: "full" | "room") => {
    let calls = 0;
    t.mock.method(fs, "writeSync", (fd: number, data: string | Uint8Array, offset = 0) => {
      const bytes = typeof data === "string" ? Buffer.from(data) : data;
      if (++calls === 1) return write(fd, bytes, offset, 10);
      if (then === "full") throw Object.assign(new Error("ENOSPC: no space left on device, write"), { code: "ENOSPC" });
      return write(fd, bytes, offset);
    });
    syncBuiltinESMExports();
  };
  const restore = () => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  };
  try {
    short("room");
    book.authorize(policy, self, pay(1_000_000n));
    restore();
    short("full");
    assert.throws(() => book.authorize(policy, self, pay(1_000_000n)), /ENOSPC/);
  } finally {
    restore();
  }
  assert.equal(book.entries().length, 2, "the entry the disk refused is not counted");
  book.authorize(policy, self, pay(1_000_000n));
  book.close();
  assert.deepEqual(ledger(path).entries().map((e) => e.seq), [0, 1, 2]);
});

test("a complete final entry missing only its newline is kept", () => {
  const path = fresh();
  const book = ledger(path);
  book.authorize(policy, self, pay(1_000_000n));
  book.close();
  writeFileSync(path, readFileSync(path, "utf8").replace(/\n$/, ""));
  const reopened = ledger(path);
  assert.equal(reopened.entries().length, 1);
  reopened.authorize(policy, self, pay(1_000_000n));
  reopened.close();
  assert.equal(ledger(path).entries().length, 2);
});

test("a ledger with an entry edited, removed or garbled, or a line inserted, refuses to open", () => {
  const path = fresh();
  const book = ledger(path);
  for (let i = 0; i < 3; i++) book.authorize(policy, self, pay(1_000_000n));
  book.close();
  const lines = readFileSync(path, "utf8").trimEnd().split("\n");
  const variants = [
    [lines[0], lines[2]].join("\n"),
    [lines[0], "not json", lines[2]].join("\n"),
    [lines[0], lines[1]!.replace('"1000000"', '"1"'), lines[2]].join("\n"),
    [lines[0], lines[1], lines[2]!.replace('"1000000"', '"9"')].join("\n"),
    [lines[0], "", lines[1], lines[2]].join("\n"),
  ];
  for (const text of variants) {
    writeFileSync(path, `${text}\n`);
    assert.throws(() => ledger(path), LedgerError);
  }
});

test("a dangling or ill-typed settlement reference fails verification and releases the writer lock", () => {
  const path = fresh();
  const book = ledger(path);
  const entry = book.authorize(policy, self, pay(1n));
  const sent = book.sent(entry.seq, { tx: tx(1) });
  book.close();
  const valid = readFileSync(path, "utf8");
  for (const ref of [99, -1, "0", sent.seq]) {
    const row = { seq: 2, at: sent.at, type: "settled", prev: sent.hash, tx: tx(1), ref };
    writeFileSync(path, valid + JSON.stringify({ ...row, hash: hashJson(row) }) + "\n");
    assert.throws(() => ledger(path), /breaks at entry 2/);
    assert.equal(existsSync(path + ".lock"), false);
  }
  writeFileSync(path, valid);
  ledger(path).close();
});

test("outcomes follow the payment: sent, then settled or failed, once", () => {
  const book = ledger(fresh());
  const entry = book.authorize(policy, self, pay(1_000_000n, "task:1", "toolu_a"));
  assert.equal(book.status(entry.seq).status, "pending");
  book.sent(entry.seq, { tx: tx(5), nonce: 3 });
  book.sent(entry.seq, { tx: tx(5), nonce: 3 });
  assert.equal(book.entries().length, 2, "a repeated sent is not written twice");
  book.sent(entry.seq, { tx: tx(6), nonce: 3 });
  assert.deepEqual([book.status(entry.seq).status, book.status(entry.seq).tx], ["sent", tx(6)]);
  book.settle(entry.seq, tx(6));
  assert.throws(() => book.settle(entry.seq, tx(6)), /already settled/);
  assert.throws(() => book.fail(entry.seq, "late"), /already settled/);
  assert.throws(() => book.settle(99, tx(1)), /not a payment/);
  assert.equal(book.byCall("toolu_a", "task:1")?.seq, entry.seq);
  assert.equal(book.byCall("toolu_a", "task:2"), null);
});

test("a sent payment keeps counting against the caps until it is failed", () => {
  const book = ledger(fresh());
  const entry = book.authorize(policy, self, pay(5_000_000n));
  book.sent(entry.seq, { authorization: { nonce: tx(9), validBefore: 100 } });
  assert.throws(() => book.authorize(policy, self, pay(4_000_000n)), { code: "over_job_cap" });
  book.fail(entry.seq, "expired unused");
  book.authorize(policy, self, pay(4_000_000n));
});

test("the day is a rolling 24 hours, and headroom says when it frees up", () => {
  let clock = 2_000_000;
  const book = ledger(fresh(), { now: () => clock });
  book.authorize(policy, self, pay(5_000_000n, "task:1"));
  clock += 3_600;
  book.authorize(policy, self, pay(5_000_000n, "task:2"));
  assert.throws(() => book.authorize(policy, self, pay(1n, "task:3")), { code: "over_day_cap" });
  const room = book.headroom(rule, { scope: "task:3", agentId: "7" });
  assert.deepEqual([room.day, room.job, room.dayFreesAt], [0n, 8_000_000n, 2_000_000 + DAY]);
  clock = 2_000_000 + DAY + 1;
  book.authorize(policy, self, pay(5_000_000n, "task:3"));
  assert.throws(() => book.authorize(policy, self, pay(1n, "task:4")), { code: "over_day_cap" });
});

test("a ledger has one writer: a second open in this process or another one is refused", async () => {
  const path = fresh();
  const book = ledger(path);
  assert.throws(() => ledger(path), /already open in this process/);
  const child = spawn(process.execPath, ["--disable-warning=ExperimentalWarning", "--input-type=module", "-e", `import { ledger } from ${JSON.stringify(new URL("../src/ledger.ts", import.meta.url).href)}; try { ledger(${JSON.stringify(path)}); console.log("opened"); } catch (e) { console.log(e.message); }`], { stdio: ["ignore", "pipe", "inherit"] });
  let out = "";
  child.stdout.on("data", (chunk) => (out += chunk));
  await new Promise((resolve) => child.on("exit", resolve));
  assert.match(out, new RegExp(`held by process ${process.pid}`));
  book.close();
  assert.equal(existsSync(`${path}.lock`), false);
});

test("a lock left by a process that is gone is taken over", () => {
  const path = fresh();
  writeFileSync(`${path}.lock`, "999999");
  const book = ledger(path);
  book.authorize(policy, self, pay(1n));
  assert.equal(readFileSync(`${path}.lock`, "utf8"), String(process.pid));
  book.close();
});

test("books shares one ledger per agent and closes them all", () => {
  const dir = temp("sa-books-");
  const open = books(dir);
  assert.equal(open("7"), open(7n));
  open("7").authorize(policy, self, pay(1n));
  open.close();
  assert.equal(books(dir)("7").entries().length, 1);
});

test("amounts that are not whole numbers, and marks on non-payments, are refused", () => {
  const book = ledger(fresh());
  assert.throws(() => book.authorize(policy, self, { ...pay(1n), kind: "sweep", mark: "earned" }), /carries no mark/);
  assert.throws(() => book.authorize(policy, self, { ...pay(0n), kind: "float", mark: null }), /more than zero/);
  assert.throws(() => book.authorize(policy, self, { ...pay(1n), amount: 1.5 as never }), { code: "bad_amount" });
});

test("a job's bond is held to the bond rule, not the purchase caps: 150 USDG on a desk that quotes jobs up to 1,500 USDG", () => {
  const desk = policyOf(policy.rules.map((r) => ({ ...r })), [], { bond: bondRule({ chainId: 4663, prices: { jobMax: 1_500_000_000n }, workerBondBps: 1_000 }) });
  const bond = (amount: bigint, to: Address = DEEDS) => ({ ...pay(amount, "task:big"), kind: "bond" as const, mark: null, purpose: "Worker bond on the job", to });
  const book = ledger(fresh());
  book.settle(book.authorize(desk, self, bond(150_000_000n)).seq, tx(1));
  assert.deepEqual(book.headroom(rule, { scope: "task:big", agentId: "7" }), { perPayment: 5_000_000n, job: 8_000_000n, day: 10_000_000n, dayFreesAt: null }, "the bond counts against no cap");
  book.authorize(desk, self, pay(5_000_000n, "task:big"));
  assert.throws(() => book.authorize(desk, self, pay(5_000_000n, "task:big")), { code: "over_job_cap" }, "the job's purchases keep the cap a 10 USDG job has");

  const before = book.entries().length;
  assert.throws(() => book.authorize(desk, self, bond(150_000_001n)), { code: "over_bond_cap", message: "A bond of 150.000001 USDG is over the 150 USDG bond on the largest job this desk quotes." });
  assert.throws(() => book.authorize(desk, self, bond(1_000_000n, shop)), { code: "bad_payee", message: "A bond goes only to Shipped's job registry." });
  assert.throws(() => book.authorize(desk, self, { ...bond(1_000_000n), chainId: 8453 }), { code: "asset_not_allowed" });
  assert.throws(() => book.authorize(policy, self, bond(1_000_000n)), { code: "no_bonds" }, "a policy without a bond rule posts no bond");
  assert.equal(book.entries().length, before, "nothing refused is recorded, so nothing is signed");
});

test("a day of bonds is bounded by the day cap, or one largest bond when that is more, with promised bonds counted and no return inferred from a posting", () => {
  const bond = (amount: bigint, scope: string) => ({ ...pay(amount, scope), kind: "bond" as const, mark: null, purpose: "Worker bond on the job", to: DEEDS });
  let clock = 3_000_000;
  // Jobs up to 1,500 USDG: one 150 USDG bond is more than the 10 USDG day cap, so it is the day's room.
  const big = policyOf(policy.rules.map((r) => ({ ...r })), [], { bond: bondRule({ chainId: 4663, prices: { jobMax: 1_500_000_000n }, workerBondBps: 1_000 }) });
  const book = ledger(fresh(), { now: () => clock });
  const first = book.authorize(big, self, bond(150_000_000n, "task:a"));
  book.settle(first.seq, tx(1));
  const before = book.entries().length;
  const full = { code: "over_bond_day_cap", message: "The agent has taken on all the bonds it may lock in a day: 150 USDG of 150 USDG, and this job's bond is 1 USDG.", at: 3_000_000 + DAY };
  assert.throws(() => book.authorize(big, self, bond(1_000_000n, "task:b")), full);
  assert.equal(book.entries().length, before, "nothing refused is recorded, so nothing is signed");
  book.authorize(big, self, pay(5_000_000n, "task:b"));
  clock += 3_600;
  assert.throws(() => book.authorize(big, self, bond(1_000_000n, "task:b")), full, "settlement of the posting alone does not prove a return");
  clock = 3_000_000 + DAY + 1;
  book.authorize(big, self, bond(150_000_000n, "task:b"));

  // Jobs up to 10 USDG: the 10 USDG day cap holds ten 1 USDG bonds, as the caps did before bonds had their own rule.
  const small = policyOf(policy.rules.map((r) => ({ ...r })), [], { bond: bondRule({ chainId: 4663, prices: { jobMax: 10_000_000n }, workerBondBps: 1_000 }) });
  const smallBook = ledger(fresh(), { now: () => clock });
  const bonds = Array.from({ length: 9 }, (_, i) => smallBook.authorize(small, self, bond(1_000_000n, `task:${i}`)));
  assert.doesNotThrow(() => smallBook.previewBond(small, self, bond(1_000_000n, "task:9"), 0n));
  assert.throws(() => smallBook.previewBond(small, self, bond(1_000_000n, "task:9"), 1_000_000n), { code: "over_bond_day_cap", message: /: 10 USDG of 10 USDG, and this job's bond is 1 USDG\.$/, at: clock + DAY }, "a bond promised to an accepted job counts");
  assert.throws(() => ledger(fresh(), { now: () => clock }).previewBond(small, self, bond(1_000_000n, "task:9"), 10_000_000n), { code: "over_bond_day_cap", at: null }, "promised bonds alone free no room with time");
  smallBook.authorize(small, self, bond(1_000_000n, "task:9"));
  assert.throws(() => smallBook.authorize(small, self, bond(1_000_000n, "task:10")), { code: "over_bond_day_cap", at: clock + DAY });
  smallBook.fail(bonds[0]!.seq, "The bond did not land.");
  smallBook.authorize(small, self, bond(1_000_000n, "task:10"));
});

test("a failed return lookup keeps the posting charged and leaves other agents free", () => {
  const bond = { ...pay(1_000_000n), kind: "bond" as const, to: DEEDS, mark: null };
  const desk = policyOf([], [], { bond: bondRule({ chainId: 4663, prices: { jobMax: 10_000_000n }, workerBondBps: 1_000 }) });
  const failed: number[] = [];
  const book = ledger(fresh(), { bondReturned: () => { throw new Error("read failed"); }, onBondError: (_, seq) => failed.push(seq) });
  const entry = book.authorize(desk, self, bond);
  book.settle(entry.seq, tx(1));
  assert.throws(() => book.previewBond(desk, self, bond, 0n), { code: "over_bond_day_cap" });
  assert.deepEqual(failed, [entry.seq]);
  book.previewBond(desk, self, { ...bond, agentId: "8" }, 0n);
  book.close();
});

test("a return cannot release an unsettled posting or two postings under the same scope", () => {
  const bond = (scope: string) => ({ ...pay(500_000n, scope), kind: "bond" as const, to: DEEDS, mark: null });
  const desk = policyOf([], [], { bond: bondRule({ chainId: 4663, prices: { jobMax: 10_000_000n }, workerBondBps: 1_000 }) });
  const book = ledger(fresh(), { bondReturned: () => true });
  const a = book.authorize(desk, self, bond("task:a"));
  book.sent(a.seq, { tx: tx(1) });
  const b = book.authorize(desk, self, bond("task:a"));
  const blocked = () => assert.throws(() => book.previewBond(desk, self, bond("task:b"), 0n), { code: "over_bond_day_cap" });
  blocked();
  book.settle(a.seq, tx(1));
  book.settle(b.seq, tx(2));
  blocked();
  book.close();
});

test("SA_BOND_DAY sets a day of bonds apart from the purchase caps: two 150 USDG bonds a day while the agent buys no more than before", () => {
  const bond = (amount: bigint, scope: string) => ({ ...pay(amount, scope), kind: "bond" as const, mark: null, purpose: "Worker bond on the job", to: DEEDS });
  const set = policyOf(policy.rules.map((r) => ({ ...r })), [], { bond: bondRule({ chainId: 4663, prices: { jobMax: 1_500_000_000n }, workerBondBps: 1_000, bondDay: 300_000_000n }) });
  const book = ledger(fresh());
  book.authorize(set, self, bond(150_000_000n, "task:a"));
  book.authorize(set, self, bond(150_000_000n, "task:b"));
  assert.throws(() => book.authorize(set, self, bond(1_000_000n, "task:c")), { code: "over_bond_day_cap", message: "The agent has taken on all the bonds it may lock in a day: 300 USDG of 300 USDG, and this job's bond is 1 USDG." });
  book.authorize(set, self, pay(5_000_000n, "task:c"));
  book.authorize(set, self, pay(3_000_000n, "task:c"));
  assert.throws(() => book.authorize(set, self, pay(5_000_000n, "task:d")), { code: "over_day_cap" }, "the purchase day cap is still 10 USDG");
});

test("caps that could never pass stop the boot", () => {
  const base = { chainId: 4663, asset: USDG, symbol: "USDG", decimals: 6, perPayment: 5n, perJob: 8n, perDay: 10n };
  assert.throws(() => policyOf([base, base]), /Two spending rules/);
  assert.throws(() => policyOf([{ ...base, perPayment: 9n }]), /grow from a payment/);
  assert.throws(() => policyOf([{ ...base, perDay: 0n }]), /above zero/);
  assert.throws(() => policyOf([{ ...base, decimals: 1.5 }]), /decimals/);
});
