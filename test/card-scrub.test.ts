import { test } from "node:test";
import assert from "node:assert/strict";
import { cardScrubber, NUMBER_GLUE, type KnownCard } from "../src/card-scrub.ts";

// Ids with no digit in them, so a leak check can read every digit left in the text as the card's.
const card: KnownCard = {
  id: "card_abcdefabcdefabcd",
  secret: { number: "4111111111111111", expMonth: "12", expYear: "2027", cvv: "737", billing: { name: "Jane Q Doe", line_1: "440 N Barranca Avenue", line_2: "#4496", city: "Covina", state: "California", zip: "91723", country: "United States" } },
};
const amex: KnownCard = { id: "card_fedcbafedcbafedc", secret: { number: "378282246310005", expMonth: "03", expYear: "2029", cvv: "4410", billing: null } };
const scrub = cardScrubber([card, amex]) as (value: unknown) => string;
const digitsOf = (text: string) => text.replace(/[^0-9]/g, "");

/** How a server may send text back. Each has the decoder that reads the scrubbed text back for the check. */
const html = (text: string) => text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
const entities = (text: string) => [...text].map((ch) => (/[A-Za-z0-9]/.test(ch) ? ch : `&#${ch.codePointAt(0)};`)).join("");
const unhtml = (text: string) => text.replace(/&#(\d+);/g, (_, d: string) => String.fromCodePoint(Number(d))).replace(/&#x([0-9a-f]+);/gi, (_, h: string) => String.fromCodePoint(Number.parseInt(h, 16))).replace(/&nbsp;/g, " ").replace(/&quot;/g, '"').replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
const ENCODINGS: [string, (text: string) => string, (text: string) => string][] = [
  ["as sent", (t) => t, (t) => t],
  ["URL-encoded", encodeURIComponent, decodeURIComponent],
  ["form-encoded", (t) => encodeURIComponent(t).replace(/%20/g, "+"), (t) => decodeURIComponent(t.replace(/\+/g, " "))],
  ["JSON-escaped", (t) => JSON.stringify(t), (t) => JSON.parse(t) as string],
  ["JSON inside JSON", (t) => JSON.stringify({ body: JSON.stringify({ text: t }) }), (t) => (JSON.parse((JSON.parse(t) as { body: string }).body) as { text: string }).text],
  ["HTML-escaped", html, unhtml],
  ["HTML entities", entities, unhtml],
  ["non-breaking spaces", (t) => t.replace(/ /g, "&nbsp;"), unhtml],
  ["base64", (t) => Buffer.from(t).toString("base64"), (t) => t],
];

/** Each detail in the spellings a merchant uses, and what must not be left of it. */
const CASES: [string, string, (left: string) => boolean][] = [
  ...["4111111111111111", "4111 1111 1111 1111", "4111-1111-1111-1111", "4111 111111 111111", "41 11 11 11 11 11 11 11", "4111.1111.1111.1111", "4111/1111/1111/1111", "4111_1111_1111_1111", "<b>4111</b> <b>1111</b> <b>1111</b> <b>1111</b>", "4<span>1</span>1<span>1</span>111111111111", "4111\u00a01111\u00a01111\u00a01111", "4111\u20091111\u20091111\u20091111", "Card number: 4111-1111-1111-1111."].map(
    (text) => ["number", text, (left: string) => digitsOf(left).includes("4111111111111111")] as [string, string, (left: string) => boolean],
  ),
  ["number, 4-6-5", "3782 822463 10005", (left) => digitsOf(left).includes("378282246310005")],
  ...["12/27", "12/2027", "12-27", "12-2027", "2027-12", "2027/12", "December 2027", "Dec 2027", "dec. 2027", "Dec '27", "Dec/2027", "exp 1227", "Expires: 12 27", "valid thru 12/27", '{"exp_month":"12","exp_year":"2027"}', '{"exp_year":2027,"exp_month":12}', "exp_month=12&exp_year=2027", '<input name="cc-exp-month" value="12"><input name="cc-exp-year" value="2027">'].map(
    (text) => ["expiry", text, (left: string) => /12|27|dec/i.test(left)] as [string, string, (left: string) => boolean],
  ),
  ...["cvv: 737", "CVC=737", "cvv2 737", '"security_code":"737"', "Security Code 737", "card verification value: 737", "CID 737", "<label>CVV</label>\n  <input type=\"text\" maxlength=\"4\" name=\"cvc\" value=\"737\">", "4111 1111 1111 1111 12/27 737", "737 for 4111111111111111"].map(
    (text) => ["code", text, (left: string) => /737|4111/.test(left)] as [string, string, (left: string) => boolean],
  ),
  ["code, four digits", "CID: 4410", (left) => left.includes("4410")],
  ...Object.values(card.secret.billing!).map((value) => [`billing ${value}`, `Billed to ${value.toUpperCase()}.`, (left: string) => left.toLowerCase().includes(value.toLowerCase())] as [string, string, (left: string) => boolean]),
];

test("each detail of a card, in each of its spellings and each encoding, is replaced with the card's marker", () => {
  const missed: string[] = [];
  for (const [what, text, leaks] of CASES) {
    for (const [encoding, encode, decode] of ENCODINGS) {
      const out = scrub(encode(text));
      let left: string;
      try {
        left = decode(out);
      } catch (error) {
        missed.push(`${what} ${JSON.stringify(text)} ${encoding}, no longer decodes (${(error as Error).message}): ${JSON.stringify(out)}`);
        continue;
      }
      if (!/\[card:card_(abcdefabcdefabcd|fedcbafedcbafedc):[a-z_0-9]+\]/.test(out) || leaks(left)) missed.push(`${what} ${JSON.stringify(text)} ${encoding}: ${JSON.stringify(out)}`);
    }
  }
  assert.deepEqual(missed, []);
});

test("a scrubbed JSON answer still parses, raw or inside a tool result, a detail in a bare number turning into a quoted marker", () => {
  const answer = JSON.stringify({ charged: true, card: { number: "4111 1111 1111 1111", exp_month: 12, exp_year: 2027, cvv: 737 }, billing: { name: "Jane Q Doe", zip: 91723 }, id: 1764000000, amount: 41.11 });
  const once = JSON.parse(scrub(answer)) as Record<string, Record<string, unknown>>;
  assert.deepEqual(once.card, { number: "[card:card_abcdefabcdefabcd:number]", exp_month: "[card:card_abcdefabcdefabcd:exp_month]", exp_year: "[card:card_abcdefabcdefabcd:exp_year]", cvv: "[card:card_abcdefabcdefabcd:cvv]" });
  assert.deepEqual(once.billing, { name: "[card:card_abcdefabcdefabcd:billing_name]", zip: "[card:card_abcdefabcdefabcd:billing_zip]" });
  assert.deepEqual([once.id, once.amount, once.charged], [1764000000, 41.11, true], "the rest untouched");
  // As the model reads it: the tool result serialized, the answer a string inside it.
  const result = JSON.parse(scrub(JSON.stringify({ status: 200, body: answer }))) as { body: string };
  assert.deepEqual(JSON.parse(result.body), once);
  assert.deepEqual(scrub({ status: 200, body: answer, headers: { "x-card": "4111111111111111" } }), { status: 200, body: JSON.stringify(once), headers: { "x-card": "[card:card_abcdefabcdefabcd:number]" } }, "strings inside objects, keys and values");
});

test("ordinary numbers, dates, ids, amounts and the last four digits are left as they are", () => {
  const kept = [
    "Order 1764000000123456 placed",
    "id 41111111111111112",
    "ref 341111111111111111",
    "4111 1111 1111 11112",
    "Total $4,111.11, or 4111.11 USD",
    "created 2027-12-31T23:59:59Z, due 2027/12/05",
    "Due 12/27/2026; sent 05/12/27",
    "Version 12.27, $12.27",
    "pages 1227 to 1300, 12 items in 2027",
    "export 1227 rows",
    "Card ending in 1111, **** **** **** 1111, •••• 1111",
    "Call 737 4111, room 737",
    "timestamps 1764000000, 1764000737, 1700000000000",
    "Authorization transactions_list_identifier",
    JSON.stringify(Array.from({ length: 50 }, (_, i) => ({ id: 1000 + i, ts: 1764000000 + i, cents: 4111 + i }))),
    "Covinas, Covinaville and Jane Q Doerr",
  ];
  for (const text of kept) assert.equal(scrub(text), text, text);
  assert.equal(scrub("A cvv field is somewhere, and far from it, after a long stretch of text with nothing in it at all, the code 737."), "A cvv field is somewhere, and far from it, after a long stretch of text with nothing in it at all, the code 737.", "a code far from its label is not taken for one");
  assert.equal(scrub("cvv 1234 737"), "cvv 1234 737", "nor one with another number between");
});

test("between two digits of the number, at most four separators", () => {
  const glue = (n: number) => [..."4111111111111111"].join(" ".repeat(n));
  assert.equal(NUMBER_GLUE, 4);
  assert.match(scrub(glue(NUMBER_GLUE)), /^\[card:card_abcdefabcdefabcd:number\]$/);
  assert.equal(scrub(glue(NUMBER_GLUE + 1)), glue(NUMBER_GLUE + 1));
  assert.equal(scrub("4111 1111 1111 111x1"), "4111 1111 1111 111x1", "a letter is no separator");
});

test("a code beside the number or the expiry needs no label, and base64 is read at any offset", () => {
  assert.equal(scrub("4111111111111111 737"), "[card:card_abcdefabcdefabcd:number] [card:card_abcdefabcdefabcd:cvv]");
  assert.equal(scrub("737 | 12/27"), "[card:card_abcdefabcdefabcd:cvv] | [card:card_abcdefabcdefabcd:expiry]");
  for (const prefix of ["", "a", "ab", "abc"]) {
    const blob = Buffer.from(`${prefix}{"pan":"4111 1111 1111 1111"}`).toString("base64");
    assert.equal(scrub(`token=${blob}&x=1`), "token=[card:card_abcdefabcdefabcd:number]&x=1", prefix);
  }
  const url = Buffer.from("Jane Q Doe, Covina").toString("base64url");
  assert.match(scrub(`https://shop.test/r/${url}`), /^https:\/\/shop\.test\/r\/\[card:card_abcdefabcdefabcd:billing_name\]$/);
});

test("every card known is scrubbed, each with its own marker; a billing value that is the seller's own name is not", () => {
  const seller = cardScrubber([{ id: "card_aaaaaaaaaaaaaaaa", secret: { ...card.secret, billing: { name: "Laso Finance", city: "Covina" } } }], { skip: ["Laso Finance"] }) as (value: unknown) => string;
  assert.equal(seller("Laso Finance, Covina"), "Laso Finance, [card:card_aaaaaaaaaaaaaaaa:billing_city]");
  assert.equal(scrub("4111111111111111 and 378282246310005"), "[card:card_abcdefabcdefabcd:number] and [card:card_fedcbafedcbafedc:number]");
  assert.equal(cardScrubber([])("4111111111111111"), "4111111111111111");
});

test("a 100,000-character answer is scrubbed of five cards in well under a second", () => {
  const five = [1, 2, 3, 4, 5].map((i) => ({ id: `card_${"abcdef"[i]!.repeat(16)}`, secret: { number: `4${String(i).repeat(15)}`, expMonth: String(i).padStart(2, "0"), expYear: `20${30 + i}`, cvv: `${600 + i}`, billing: { name: `Jane Doe the ${"First Second Third Fourth Fifth".split(" ")[i - 1]}`, line_1: `${400 + i} N Barranca Avenue`, city: "Covina", zip: `9172${i}` } } }));
  const many = cardScrubber(five) as (value: unknown) => string;
  const prose = "The quick brown fox jumps over 12 lazy dogs on 2026-12-05 at 17:00, order 98765432101234, total 41.11 USD. ".repeat(1000).slice(0, 99_900);
  const json = JSON.stringify(Array.from({ length: 1200 }, (_, i) => ({ id: i, ts: 1764000000 + i, amount: 4111.11 + i, sku: `SKU-${i}-AB`, note: "Product name here" }))).slice(0, 100_000);
  const tags = "<div class=\"row\"><span>Item</span><span>12</span><span>2027</span></div>".repeat(1500).slice(0, 100_000);
  const encoded = Buffer.from(prose).toString("base64").slice(0, 100_000);
  for (const text of [prose, json, tags, encoded]) {
    const started = performance.now();
    assert.ok(many(text) === text, "nothing to scrub");
    assert.ok(performance.now() - started < 1_000, `${Math.round(performance.now() - started)} ms`);
  }
  const leaky = `${prose} 4222222222222222, cvv 602, Feb 2032, Jane Doe the Second`;
  assert.equal(many(leaky).slice(prose.length), " [card:card_cccccccccccccccc:number], cvv [card:card_cccccccccccccccc:cvv], [card:card_cccccccccccccccc:expiry], [card:card_cccccccccccccccc:billing_name]");
});
