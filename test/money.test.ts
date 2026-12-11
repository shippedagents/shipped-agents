import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ledger } from "../src/ledger.ts";
import { markOf, type Product } from "../src/marks.ts";
import { NATIVE, PolicyError, format, policyOf } from "../src/policy.ts";
import { transcript } from "../src/transcript.ts";
import type { Address } from "viem";

const USDG: Address = "0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168";
const self: Address = "0x00000000000000000000000000000000000000a1";
const shop: Address = "0x00000000000000000000000000000000000000b1";
const hirer: Address = "0x00000000000000000000000000000000000000c1";
const hirerProductPayee: Address = "0x00000000000000000000000000000000000000c2";
const other: Address = "0x00000000000000000000000000000000000000d1";
const blocked: Address = "0x00000000000000000000000000000000000000e1";

const policy = policyOf([{ chainId: 4663, asset: USDG, symbol: "USDG", decimals: 6, perPayment: 5_000_000n, perJob: 8_000_000n, perDay: 10_000_000n }], [blocked]);
const dir = () => mkdtempSync(join(tmpdir(), "sa-"));
const pay = (amount: bigint, scope = "job:1", to: Address = shop) => ({ kind: "payment" as const, agentId: "7", scope, client: hirer, mark: "earned" as const, product: null, skill: "pay", purpose: "data", chainId: 4663, asset: USDG, amount, to });

test("a payment of zero is booked only as a 402's call at no charge, to an allowed payee, and the ledger keeps its amount alone", () => {
  const book = ledger(join(dir(), "ledger.jsonl"));
  assert.throws(() => book.authorize(policy, self, pay(0n)), { code: "bad_amount" });
  assert.throws(() => book.authorize(policy, self, { ...pay(0n, "job:1", blocked), zero: true }), { code: "payee_not_allowed" });
  assert.throws(() => book.authorize(policy, self, { ...pay(-1n), zero: true }), { code: "bad_amount" });
  const entry = book.authorize(policy, self, { ...pay(0n), zero: true });
  assert.equal(String(entry.amount), "0");
  assert.ok(!("zero" in entry));
});

test("caps hold per payment, per job and per day", () => {
  let clock = 1_000_000;
  const book = ledger(join(dir(), "ledger.jsonl"), { now: () => clock });
  assert.throws(() => book.authorize(policy, self, pay(6_000_000n)), { code: "over_payment_cap" });
  book.authorize(policy, self, pay(5_000_000n));
  assert.throws(() => book.authorize(policy, self, pay(4_000_000n)), { code: "over_job_cap" });
  book.authorize(policy, self, pay(3_000_000n));
  book.authorize(policy, self, pay(2_000_000n, "job:2"));
  assert.throws(() => book.authorize(policy, self, pay(1_000_000n, "job:3")), { code: "over_day_cap" });
  clock += 86_401;
  book.authorize(policy, self, pay(1_000_000n, "job:3"));
});

test("a failed payment frees its headroom", () => {
  const book = ledger(join(dir(), "ledger.jsonl"));
  const entry = book.authorize(policy, self, pay(5_000_000n));
  assert.throws(() => book.authorize(policy, self, pay(5_000_000n)), PolicyError);
  book.fail(entry.seq, "reverted");
  book.authorize(policy, self, pay(5_000_000n));
  assert.deepEqual(book.payments().map((p) => p.status), ["failed", "pending"]);
});

test("assets and payees are enforced, and a blocked payee is refused without being named", () => {
  const book = ledger(join(dir(), "ledger.jsonl"));
  assert.throws(() => book.authorize(policy, self, { ...pay(1n), asset: NATIVE }), { code: "asset_not_allowed" });
  assert.throws(() => book.authorize(policy, self, { ...pay(1n), chainId: 8453 }), { code: "asset_not_allowed" });
  assert.throws(() => book.authorize(policy, self, pay(1n, "job:1", self)), { code: "bad_payee" });
  assert.throws(() => book.authorize(policy, self, pay(1n, "job:1", blocked)), { code: "payee_not_allowed", message: "This payee is not allowed." });
  assert.throws(() => book.preview(policy, self, pay(1n, "job:1", blocked.toLowerCase() as Address)), { code: "payee_not_allowed", message: "This payee is not allowed." });
  assert.throws(() => book.authorize(policy, self, { ...pay(1n, "job:1", blocked), via: shop, card: { id: "card_1", seller: "laso", merchant: "Shop", host: "shop.example.com", decimals: 6 } }, { perCard: 10n ** 20n, perJob: 10n ** 20n, perDay: 10n ** 20n }), { code: "payee_not_allowed" });
  assert.throws(() => book.authorize(policy, self, pay(0n)), { code: "bad_amount" });
  assert.equal(book.entries().length, 0, "nothing refused is recorded");
});

test("a seat's allowance holds across payments and cards in one ledger step, from the entry it starts at", () => {
  const book = ledger(join(dir(), "ledger.jsonl"));
  book.authorize(policy, self, pay(4_000_000n, "seat:earlier"));
  const seat = { ...policy, allowance: { left: 3n * 10n ** 18n, from: book.entries().length } };
  assert.equal(book.allowanceLeft(seat, "7"), 3n * 10n ** 18n, "what was paid before the run started is already in the allowance");
  book.authorize(seat, self, pay(2_000_000n, "task:9"));
  assert.throws(() => book.authorize(seat, self, pay(1_500_000n, "task:9")), { code: "over_seat_allowance", message: /^This seat has \$1 left of its spending allowance this month\./ });
  assert.throws(() => book.preview(seat, self, pay(1_500_000n, "task:9")), { code: "over_seat_allowance" });
  const card = { ...pay(900_000n, "task:9"), via: shop, card: { id: "card_1", seller: "laso", merchant: "Shop", host: "shop.example.com", decimals: 6 } };
  const limits = { perCard: 10n ** 20n, perJob: 10n ** 20n, perDay: 10n ** 20n };
  const paid = book.authorize(seat, self, card, limits);
  assert.equal(book.allowanceLeft(seat, "7"), 10n ** 17n, "a card counts");
  assert.throws(() => book.authorize(seat, self, { ...card, card: { ...card.card, id: "card_2" } }, limits), { code: "over_seat_allowance" });
  book.fail(paid.seq, "the seller issued no card");
  assert.equal(book.allowanceLeft(seat, "7"), 10n ** 18n, "a failed payment gives its share back");
  assert.equal(book.allowanceLeft(policy, "7"), null, "a policy without an allowance sets no allowance limit on a run");
  book.authorize(policy, self, pay(1_500_000n, "job:2"));
});

test("the policy cannot be changed after boot", () => {
  assert.throws(() => { (policy.rules[0] as { perPayment: bigint }).perPayment = 10n ** 30n; }, TypeError);
  assert.throws(() => { (policy.rules as unknown[]).push({}); }, TypeError);
});

test("a ledger that was edited on disk refuses to load", () => {
  const path = join(dir(), "ledger.jsonl");
  const book = ledger(path);
  const entry = book.authorize(policy, self, pay(1_000_000n));
  book.settle(entry.seq, "0x" + "ab".repeat(32) as `0x${string}`);
  book.close();
  const again = ledger(path);
  assert.equal(again.entries().length, 2);
  again.close();
  writeFileSync(path, readFileSync(path, "utf8").replace('"1000000"', '"100"'));
  assert.throws(() => ledger(path), /breaks at entry 0/);
});

test("marks follow the two labels", () => {
  const products: Product[] = [
    { id: "hirer-app", name: "Hirer app", owner: hirer, payees: [hirerProductPayee] },
    { id: "other", name: "Other", owner: "0x00000000000000000000000000000000000000d0", payees: [other] },
    { id: "shop", name: "Shop", owner: "0x00000000000000000000000000000000000000b0", payees: [shop] },
  ];
  const engaged = { client: hirer, own: [] as Address[] };
  assert.equal(markOf(shop, engaged, products).mark, "earned");
  assert.equal(markOf(hirerProductPayee, engaged, products).mark, "commissioned");
  assert.equal(markOf(hirer, engaged, products).mark, "commissioned");
  assert.equal(markOf(other, engaged, products).mark, "earned");
  assert.equal(markOf(shop, { client: hirer, own: [shop] }, products).mark, "commissioned");
  assert.equal(markOf(other, { client: "0x00000000000000000000000000000000000000d0", own: [] }, products).mark, "commissioned", "a product's owner hiring and paying it is its own team paying");
  assert.equal(markOf("0x00000000000000000000000000000000000000f1", engaged, products).mark, "earned", "a payee no product lists is earned");
});

test("transcripts chain and redact secrets", () => {
  const path = join(dir(), "t.jsonl");
  const t = transcript(path);
  t.add({ type: "brief", text: "buy one thing" });
  t.add({ type: "tool_result", id: "1", name: "buy", ok: true, output: { card: { number: "4111111111111111", cvv: "123" }, last4: "1111" } });
  const text = readFileSync(path, "utf8");
  assert.ok(!text.includes("4111111111111111") && !text.includes('"123"'));
  assert.ok(text.includes("1111"));
  assert.equal(transcript(path).head(), t.head());
  writeFileSync(path, text.replace("buy one thing", "buy two things"));
  assert.throws(() => transcript(path));
});

test("amounts format without float error", () => {
  assert.equal(format(1_230_000n, { decimals: 6, symbol: "USDG" }), "1.23 USDG");
  assert.equal(format(5n, { decimals: 6, symbol: "USDG" }), "0.000005 USDG");
  assert.equal(format(25_000_000n, { decimals: 6, symbol: "USDG" }), "25 USDG");
});
