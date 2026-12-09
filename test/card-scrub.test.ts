import { test } from "node:test";
import assert from "node:assert/strict";
import { ADJACENT, ASIDE_MAX, cardScrubber, GROUP_GAP, LABEL_REACH, NEAR, type KnownCard } from "../src/card-scrub.ts";

// Ids with no digit in them, so a leak check can read every digit left in the text as the card's.
const card: KnownCard = {
  id: "card_abcdefabcdefabcd",
  secret: { number: "4111111111111111", expMonth: "12", expYear: "2027", cvv: "737", billing: { name: "Jane Q Doe", line_1: "440 N Barranca Avenue", line_2: "#4496", city: "Covina", state: "California", zip: "91723", country: "United States" } },
};
const amex: KnownCard = { id: "card_fedcbafedcbafedc", secret: { number: "378282246310005", expMonth: "03", expYear: "2029", cvv: "4410", billing: null } };
const scrub = cardScrubber([card, amex]) as (value: unknown) => string;
const M = (field: string, id = card.id) => `[card:${id}:${field}]`;
const digitsOf = (text: string) => text.replace(/[^0-9]/g, "");
const parses = (text: string) => {
  try {
    JSON.parse(text);
    return true;
  } catch {
    return false;
  }
};

/** How a server may send text back. Each has the decoder that reads the scrubbed text back for the check. */
const html = (text: string) => text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
const entities = (text: string) => [...text].map((ch) => (/[A-Za-z0-9]/.test(ch) ? ch : `&#${ch.codePointAt(0)};`)).join("");
const unhtml = (text: string) => text.replace(/&#(\d+);/g, (_, d: string) => String.fromCodePoint(Number(d))).replace(/&#x([0-9a-f]+);/gi, (_, h: string) => String.fromCodePoint(Number.parseInt(h, 16))).replace(/&nbsp;/g, " ").replace(/&quot;/g, '"').replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
const ENCODINGS: [string, (text: string) => string, (text: string) => string][] = [
  ["as sent", (t) => t, (t) => t],
  ["URL-encoded", encodeURIComponent, decodeURIComponent],
  ["URL-encoded twice", (t) => encodeURIComponent(encodeURIComponent(t)), (t) => decodeURIComponent(decodeURIComponent(t))],
  ["form-encoded", (t) => encodeURIComponent(t).replace(/%20/g, "+"), (t) => decodeURIComponent(t.replace(/\+/g, " "))],
  ["JSON-escaped", (t) => JSON.stringify(t), (t) => JSON.parse(t) as string],
  ["JSON inside JSON", (t) => JSON.stringify({ body: JSON.stringify({ text: t }) }), (t) => (JSON.parse((JSON.parse(t) as { body: string }).body) as { text: string }).text],
  ["HTML-escaped", html, unhtml],
  ["HTML entities", entities, unhtml],
  ["non-breaking spaces", (t) => t.replace(/ /g, "&nbsp;"), unhtml],
  ["base64", (t) => Buffer.from(t).toString("base64"), (t) => t],
  ["base64 wrapped at 76", (t) => Buffer.from(t).toString("base64").replace(/(.{76})/g, "$1\r\n"), (t) => t],
  ["base64url", (t) => Buffer.from(t).toString("base64url"), (t) => t],
  ["hex", (t) => Buffer.from(t).toString("hex"), (t) => t],
];

const NUMBER = (left: string) => digitsOf(left).includes("4111111111111111");
/** Each detail in the spellings a merchant uses, in the context that makes it the card's, and what must not be left. */
const CASES: [string, string, (left: string) => boolean][] = [
  ...[
    "4111111111111111", "4111 1111 1111 1111", "4111-1111-1111-1111", "4111 111111 111111", "41 11 11 11 11 11 11 11", "4111.1111.1111.1111", "4111/1111/1111/1111", "4111_1111_1111_1111",
    "<b>4111</b> <b>1111</b> <b>1111</b> <b>1111</b>", "4<span>1</span>1<span>1</span>111111111111", "4111 1111 1111 1111", "4111 1111 1111 1111", "Card number: 4111-1111-1111-1111.",
  ].map((text) => ["number", text, NUMBER] as [string, string, (left: string) => boolean]),
  ["number, 4-6-5", "3782 822463 10005", (left) => digitsOf(left).includes("378282246310005")],
  ...["12/27", "12/2027", "12-27", "12-2027", "2027-12", "2027/12", "December 2027", "Dec 2027", "dec. 2027", "Dec '27", "Dec/2027", "1227", "12 27"].flatMap((form) =>
    [`valid thru ${form}`, `Card 4111111111111111, ${form}`].map((text) => [`expiry ${form}`, text, (left: string) => /12|27|dec/i.test(left) || NUMBER(left)] as [string, string, (left: string) => boolean]),
  ),
  ...['{"exp_month":"12","exp_year":"2027"}', '{"exp_year":2027,"exp_month":12}', "exp_month=12&exp_year=2027", '<input name="cc-exp-month" value="12"><input name="cc-exp-year" value="2027">'].map(
    (text) => ["expiry fields", text, (left: string) => /12|27/.test(left)] as [string, string, (left: string) => boolean],
  ),
  ...["cvv: 737", "CVC=737", "cvv2 737", '"security_code":"737"', "Security Code 737", "card verification value: 737", "CID 737", '<label>CVV</label>\n  <input type="text" maxlength="4" name="cvc" value="737">', "4111 1111 1111 1111 12/27 737", "4111 1111 1111 1111 / 737"].map(
    (text) => ["code", text, (left: string) => /737|4111/.test(left)] as [string, string, (left: string) => boolean],
  ),
  ["code, four digits", "CID: 4410", (left) => left.includes("4410")],
  ...Object.values(card.secret.billing!).flatMap((value) =>
    [`Billed to ${value.toUpperCase()}.`, `4111111111111111 / ${value}`].map((text) => [`billing ${value}`, text, (left: string) => left.toLowerCase().includes(value.toLowerCase()) || NUMBER(left)] as [string, string, (left: string) => boolean]),
  ),
];

test("each detail of a card, in each of its spellings, each encoding and its context, is replaced with the card's marker", () => {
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

const PARTS = ["4111", "1111", "1111", "1111"];
/** One input of a form that splits the number in four, as a shop's checkout writes it. */
const ccPart = (n: number, value: string) => `<input type="tel" class="form-control cc-part" id="cc-num-${n}" name="card_number_part_${n}" inputmode="numeric" pattern="[0-9]*" maxlength="4" autocomplete="cc-number" value="${value}">`;

test("a number split across fields is found over the whole result: an object's fields, an array, form inputs, quotes and letters between its groups", () => {
  const split: [string, unknown, string | unknown][] = [
    ["an object's fields", { n1: "4111", n2: "1111", n3: "1111", n4: "1111" }, { n1: M("number") }],
    ["an array of strings", ["4111", "1111", "1111", "1111"], [M("number")]],
    ["an array of numbers", [4111, 1111, 1111, 1111], [M("number")]],
    ["fields of a nested object", { card: { pan: { p1: "4111", p2: "1111" }, rest: { p3: "1111", p4: "1111" } }, ok: true }, { card: { pan: { p1: M("number") } }, ok: true }],
    ["HTML inputs", '<input value="4111"><input value="1111"><input value="1111"><input value="1111">', `<input value="${M("number")}">`],
    ["HTML inputs with numbered names and lengths", '<input name="cc1" maxlength="4" value="4111"><input name="cc2" maxlength="4" value="1111"><input name="cc3" maxlength="4" value="1111"><input name="cc4" maxlength="4" value="1111">', `<input name="cc1" maxlength="4" value="${M("number")}">`],
    ["a form's inputs with all their attributes", [1, 2, 3, 4].map((n) => `<input type="tel" inputmode="numeric" name="cardnumber${n}" id="cc-${n}" maxlength="4" autocomplete="cc-number" value="${n === 1 ? 4111 : 1111}">`).join(""), `<input type="tel" inputmode="numeric" name="cardnumber1" id="cc-1" maxlength="4" autocomplete="cc-number" value="${M("number")}">`],
    ["a form's split inputs as shops write them", PARTS.map((v, i) => ccPart(i + 1, v)).join("\n  "), ccPart(1, M("number"))],
    ["a form's state, a length beside each part", { part1: "4111", len1: 4, part2: "1111", len2: 4, part3: "1111", len3: 4, part4: "1111", len4: 4 }, { part1: M("number"), len4: 4 }],
    ["the same, its parts in an array of objects", PARTS.map((part) => ({ part, len: 4 })), [{ part: M("number"), len: 4 }]],
    ["parts as values with their lengths", { parts: PARTS.map((value) => ({ value, maxLength: 4, valid: true })) }, { parts: [{ value: M("number"), maxLength: 4, valid: true }] }],
    ["a data attribute", '<div class="card" data-pan="4111111111111111">', `<div class="card" data-pan="${M("number")}">`],
    ["a title", '<span title="4111 1111 1111 1111">\u2022\u2022\u2022\u2022 1111</span>', `<span title="${M("number")}">\u2022\u2022\u2022\u2022 1111</span>`],
    ["a label for screen readers", '<button aria-label="Card 4111 1111 1111 1111">Pay</button>', `<button aria-label="Card ${M("number")}">Pay</button>`],
    ["a meta tag's content", "<meta name='card' content='4111-1111-1111-1111'>", `<meta name='card' content='${M("number")}'>`],
    ["fields named for a card", { cardNumberFirst: "4111", cardNumberSecond: "1111", cardNumberThird: "1111", cardNumberFourth: "1111" }, { cardNumberFirst: M("number") }],
    ["quotes", '4111"1111"1111"1111', M("number")],
    ["letters", "4111x1111y1111z1111", M("number")],
    ["a JSON string of the object", JSON.stringify({ n1: "4111", n2: "1111", n3: "1111", n4: "1111" }), JSON.stringify({ n1: M("number") })],
  ];
  for (const [what, value, expected] of split) assert.deepEqual(scrub(value), expected, what);
  // Digits in other attributes are no part of a number read across a form: a 4 in maxlength is never one of its digits.
  const fours = cardScrubber([{ id: "card_aaaaaaaaaaaaaaaa", secret: { ...card.secret, number: "4444444444444444" } }]) as (value: unknown) => string;
  assert.equal(fours(["4444", "4444", "4444", "4444"].map((v, i) => ccPart(i + 1, v)).join("")), ccPart(1, "[card:card_aaaaaaaaaaaaaaaa:number]"));
  // A result's fields are read together: a later field may hold the rest of the number. The result stays an object.
  assert.deepEqual(scrub({ status: 200, headers: { "x-first": "4111 1111" }, body: "and 1111 1111" }), { status: 200, headers: M("number"), body: M("number") });
});

test("the number is read past Unicode digits, soft hyphens, zero-width and direction marks, and percent-encoding twice", () => {
  const forms = [
    "４１１１ １１１１ １１１１ １１１１",
    "٤١١١ ١١١١ ١١١١ ١١١١",
    "४१११११११११११११११",
    "\u{1d7d2}\u{1d7cf}\u{1d7cf}\u{1d7cf}1111\u{1d7cf}\u{1d7cf}\u{1d7cf}\u{1d7cf}1111",
    "4111­1111­1111­1111",
    "41­11111111111111",
    "4111​1111‌1111‍1111",
    "‭4111 1111 1111 1111‬",
    "4‎1‏1⁦1⁩111111111111",
    "4111&shy;1111&#8203;1111&#x200E;1111",
    "card=4111%25201111%25201111%25201111",
    "%2534%2531%2531%2531%2531%2531%2531%2531%2531%2531%2531%2531%2531%2531%2531%2531",
  ];
  for (const text of forms) {
    const out = scrub(text);
    assert.ok(out.includes(M("number")) && !NUMBER(out), `${JSON.stringify(text)}: ${JSON.stringify(out)}`);
  }
  const wrapped = Buffer.from(`Receipt\nCard: 4111 1111 1111 1111, exp 12/27, Jane Q Doe\n${"Thanks for your order. ".repeat(8)}`).toString("base64").replace(/(.{76})/g, "$1\n");
  assert.equal(scrub(`<pre>\n${wrapped}\n</pre>`), `<pre>\n${M("number")}\n</pre>`, "line-wrapped base64");
});

test("expiry, code and billing values go in the card's context: near its number, or after a label in any of seven languages", () => {
  const near = scrub(`4111 1111 1111 1111 Jane Q Doe 12/27 737 Covina, California 91723 United States${" ".repeat(NEAR)}California 737 12/27`);
  assert.equal(near.slice(0, near.indexOf("    ")), `${M("number")} ${M("billing_name")} ${M("expiry")} ${M("cvv")} ${M("billing_city")}, ${M("billing_state")} ${M("billing_zip")} ${M("billing_country")}`);
  assert.equal(near.slice(-20), "California 737 12/27", "past NEAR they are left");
  const labelled: [string, string][] = [
    ["Expiry: Dec 2027, CVV 737", `Expiry: ${M("expiry")}, CVV ${M("cvv")}`],
    ["Ablaufdatum: Dezember 2027, Prüfnummer 737", `Ablaufdatum: ${M("expiry")}, Prüfnummer ${M("cvv")}`],
    ["Gültig bis 12/27. Kartenprüfnummer: 737", `Gültig bis ${M("expiry")}. Kartenprüfnummer: ${M("cvv")}`],
    ["Date d'expiration : déc. 2027, cryptogramme visuel 737", `Date d'expiration : ${M("expiry")}, cryptogramme visuel ${M("cvv")}`],
    ["Fecha de caducidad: diciembre de 2027; código de seguridad: 737", `Fecha de caducidad: ${M("expiry")}; código de seguridad: ${M("cvv")}`],
    ["Scadenza: dicembre 2027, codice di sicurezza 737", `Scadenza: ${M("expiry")}, codice di sicurezza ${M("cvv")}`],
    ["Validade: dezembro de 2027, código de segurança 737", `Validade: ${M("expiry")}, código de segurança ${M("cvv")}`],
    ["Vervaldatum: december 2027, beveiligingscode 737", `Vervaldatum: ${M("expiry")}, beveiligingscode ${M("cvv")}`],
    ["Rechnungsadresse: Jane Q Doe, 440 N Barranca Avenue, COVINA", `Rechnungsadresse: ${M("billing_name")}, ${M("billing_line1")}, ${M("billing_city")}`],
    ["Adresse de facturation : 440 N Barranca Avenue, Covina, California", `Adresse de facturation : ${M("billing_line1")}, ${M("billing_city")}, ${M("billing_state")}`],
    ["Dirección de facturación: Covina, California 91723", `Dirección de facturación: ${M("billing_city")}, ${M("billing_state")} ${M("billing_zip")}`],
    ["Indirizzo di fatturazione: Covina", `Indirizzo di fatturazione: ${M("billing_city")}`],
    ["Endereço de cobrança: Covina, United States", `Endereço de cobrança: ${M("billing_city")}, ${M("billing_country")}`],
    ["Factuuradres: Covina", `Factuuradres: ${M("billing_city")}`],
    ['{"billingAddress":{"city":"Covina","postalCode":"91723"}}', JSON.stringify({ billingAddress: { city: M("billing_city"), postalCode: M("billing_zip") } })],
    ["Cardholder: JANE Q DOE", `Cardholder: ${M("billing_name")}`],
  ];
  for (const [text, expected] of labelled) assert.equal(scrub(text), expected, text);
  // A billing value is matched with its diacritics folded, whichever side has them.
  const accented = cardScrubber([{ id: "card_aaaaaaaaaaaaaaaa", secret: { ...card.secret, billing: { name: "José Müller", city: "Zürich" } } }]) as (value: unknown) => string;
  assert.equal(accented("Titular: JOSE MULLER, Zurich"), "Titular: [card:card_aaaaaaaaaaaaaaaa:billing_name], [card:card_aaaaaaaaaaaaaaaa:billing_city]");
  assert.equal(accented("Billing: José Müller, ZÜRICH"), "Billing: [card:card_aaaaaaaaaaaaaaaa:billing_name], [card:card_aaaaaaaaaaaaaaaa:billing_city]");
  assert.equal(accented("Flights from Zürich, booked by José Müller."), "Flights from Zürich, booked by José Müller.", "without a label, left");
  // A marker an earlier scrub left stands where the number was.
  assert.equal(scrub(`Paid with ${M("number")}, expiring 12/27, cvv 737`), `Paid with ${M("number")}, expiring ${M("expiry")}, cvv ${M("cvv")}`);
  assert.equal(scrub(`${M("number")} 12/27 737`), `${M("number")} ${M("expiry")} ${M("cvv")}`);
});

test(`near the number, a code needs its label or to sit beside the number or expiry (${ADJACENT} characters, no letter or digit), a dotted date an expiry label, and a short billing value its own field's label`, () => {
  for (const text of ["4111 1111 1111 1111 737", "4111111111111111|12/27|737", '["4111111111111111","12/27","737"]', "<td>4111 1111 1111 1111</td><td>12/27</td><td>737</td>", "4111111111111111 1227 737"]) {
    const out = scrub(text);
    assert.ok(out.includes(M("cvv")) && !out.includes("737"), `${text}: ${out}`);
  }
  assert.equal(scrub("Card 4111 1111 1111 1111 charged $737 today"), `Card ${M("number")} charged $737 today`);
  assert.equal(scrub("4111111111111111, 12/27. Total: 737 USD"), `${M("number")}, ${M("expiry")}. Total: 737 USD`);
  assert.equal(scrub("Gift card $12.27"), "Gift card $12.27");
  assert.equal(scrub("Gift card 4111111111111111, balance $12.27"), `Gift card ${M("number")}, balance $12.27`);
  assert.equal(scrub("Card: 12/27"), "Card: 12/27", "card is no expiry label");
  assert.equal(scrub("Expiry: 12.27"), `Expiry: ${M("expiry")}`);
  assert.equal(scrub("4111111111111111 1227"), `${M("number")} ${M("expiry")}`);
  assert.equal(scrub("4111111111111111, qty 1227"), `${M("number")}, qty 1227`);
  assert.equal(scrub(JSON.stringify({ number: "4111111111111111", month: 12, year: 2027 })), JSON.stringify({ number: M("number"), month: M("exp_month"), year: M("exp_year") }));
  assert.equal(scrub(JSON.stringify({ number: "4111111111111111", items: 12, total: 2027 })), JSON.stringify({ number: M("number"), items: 12, total: 2027 }));
  const short = cardScrubber([{ id: "card_aaaaaaaaaaaaaaaa", secret: { ...card.secret, billing: { name: "Jane Q Doe", state: "CA", country: "US" } } }]) as (value: unknown) => string;
  const A = (field: string) => `[card:card_aaaaaaaaaaaaaaaa:${field}]`;
  assert.equal(short("Card 4111 1111 1111 1111 declined. Contact us, or call our CA office."), `Card ${A("number")} declined. Contact us, or call our CA office.`);
  assert.equal(short("Billing questions? Contact us, or call our CA office."), "Billing questions? Contact us, or call our CA office.");
  assert.equal(short(JSON.stringify({ number: "4111111111111111", billing: { state: "CA", country: "US" } })), JSON.stringify({ number: A("number"), billing: { state: A("billing_state"), country: A("billing_country") } }));
  assert.equal(short("Billing country: US"), `Billing country: ${A("billing_country")}`);
  assert.equal(short("Shipping country: US"), "Shipping country: US", "its field's label alone, with nothing of the card's, is not enough");
});

test("a city, a state, a country, a name, a date or a code on its own is left, wherever it is", () => {
  const kept = [
    "Shipping to Covina, California, United States on 12/27.",
    "Our office in Covina, California opens December 2027; the 737 leaves at 12:27.",
    "Weather for 91723: sunny. Jane Q Doe wrote a review.",
    "Dezember 2027, décembre 2027, diciembre de 2027, dicembre 2027, dezembro de 2027, december 2027",
    "2027-12, 12/2027, 12-27, Dec '27",
    "Order total 737.00, code 737",
    "Your card ending in 1111 was charged.",
    "California",
    "United States",
    `Billing questions? Write to us any time.${" ".repeat(LABEL_REACH.billing)}Covina`,
    `CVV is the code on the back of the card, and we never store it. ${"x".repeat(LABEL_REACH.code)} 737`,
    "cvv 1234 737",
    "Expires 1 Dec 2027 at noon",
  ];
  for (const text of kept) assert.equal(scrub(text), text, text);
  assert.deepEqual(scrub({ store: { city: "Covina", state: "California", country: "United States", opened: "2027-12" }, code: 737 }), { store: { city: "Covina", state: "California", country: "United States", opened: "2027-12" }, code: 737 });
});

test("ordinary numbers, ids, amounts, near misses and the last four digits are left as they are", () => {
  const kept = [
    "Order 1764000000123456 placed",
    "id 41111111111111112",
    "ref 341111111111111111",
    "4111 1111 1111 11112",
    "4111 1111 1111 111",
    "4111 1111 1111 1112",
    "4111 1111 7 1111 1111",
    "4111 orders, 1111 items, 1111 users and 111 days",
    "Total $4,111.11, or 4111.11 USD",
    "created 2027-12-31T23:59:59Z, due 2027/12/05",
    "Card ending in 1111, **** **** **** 1111, •••• 1111",
    "timestamps 1764000000, 1764000737, 1700000000000",
    JSON.stringify(Array.from({ length: 50 }, (_, i) => ({ id: 1000 + i, ts: 1764000000 + i, cents: 4111 + i, qty: 1 }))),
    JSON.stringify({ a: 4111, b: 1111, c: 1111, d: 1112 }),
    "Covinas, Covinaville and Jane Q Doerr",
    `sha256 ${"a".repeat(64)}`,
    Array(16).fill("4").join(" v1 v2 v3 v4 v5 "),
    JSON.stringify({ cents: 4111, qty: 1111, id: 1111, units: 1111 }),
    JSON.stringify([{ amount: 4111, count: 1 }, ...Array.from({ length: 12 }, () => ({ count: 1, size: 9 }))]),
  ];
  for (const text of kept) assert.equal(scrub(text), text, text);
});

test(`at most ${GROUP_GAP} characters and ${ASIDE_MAX} groups of digits aside between two groups of the number`, () => {
  const named = (n: number) => `4111 ${Array.from({ length: n }, (_, i) => `f${i}`).join(" ")} 1111 1111 1111`;
  assert.equal(scrub(named(ASIDE_MAX)), M("number"));
  assert.equal(scrub(named(ASIDE_MAX + 1)), named(ASIDE_MAX + 1));
  const apart = (n: number) => `4111${"-".repeat(n)}1111 1111 1111`;
  assert.equal(scrub(apart(GROUP_GAP)), M("number"));
  assert.equal(scrub(apart(GROUP_GAP + 1)), apart(GROUP_GAP + 1));
  // Tags count for nothing, nor the digits inside them but for a value; text between tags counts.
  assert.equal(scrub(`4111<span class="${"x".repeat(1_000)}" data-n="7"></span>\n<b id="p2">1111</b> 1111 1111`), M("number"));
  const text = (n: number) => `4111<b>${"-".repeat(n)}</b>1111 1111 1111`;
  assert.equal(scrub(text(GROUP_GAP)), M("number"));
  assert.equal(scrub(text(GROUP_GAP + 1)), text(GROUP_GAP + 1));
  assert.equal(scrub('<input value="4111"><input value="7"><input value="1111 1111 1111">'), '<input value="4111"><input value="7"><input value="1111 1111 1111">', "a value between breaks it");
});

test("scrubbed JSON still parses: a detail in a number's place becomes a quoted marker, and a number across values takes the smallest value around it", () => {
  assert.equal(scrub("[4111111111111111]"), `["${M("number")}"]`);
  assert.equal(scrub('{"pan": 4111111111111111, "cvc": 737}'), `{"pan": "${M("number")}", "cvc": "${M("cvv")}"}`);
  assert.equal(scrub('{"card":[4111,1111,1111,1111],"ok":true}'), `{"card":["${M("number")}"],"ok":true}`);
  // A number running from one value into another: the object that holds both goes.
  assert.equal(scrub('{"a":{"x":4111,"y":[1111],"z":"1111 1111"},"c":1}'), `{"a":"${M("number")}","c":1}`);
  assert.equal(scrub('{"k":"x","4111":"1111 1111 1111"}'), `{"k":"x","4111":"${M("number")}"}`, "never the whole text");
  assert.equal(scrub('[4111, "1111 1111", 1111, 5]'), `["${M("number")}", 5]`);
  assert.equal(scrub('[4111, "1111 1111", "1111", 5]'), `["${M("number")}", "${M("number")}", "${M("number")}", 5]`);
  const answer = JSON.stringify({ charged: true, card: { number: "4111 1111 1111 1111", exp_month: 12, exp_year: 2027, cvv: 737 }, billing: { name: "Jane Q Doe", zip: 91723 }, id: 1764000000, amount: 41.11 });
  const once = JSON.parse(scrub(answer)) as Record<string, Record<string, unknown>>;
  assert.deepEqual(once.card, { number: M("number"), exp_month: M("exp_month"), exp_year: M("exp_year"), cvv: M("cvv") });
  assert.deepEqual(once.billing, { name: M("billing_name"), zip: M("billing_zip") });
  assert.deepEqual([once.id, once.amount, once.charged], [1764000000, 41.11, true], "the rest untouched");
  // As the model reads it: the tool result serialised, the answer a string inside it.
  const result = JSON.parse(scrub(JSON.stringify({ status: 200, body: answer }))) as { body: string };
  assert.deepEqual(JSON.parse(result.body), once);
  for (const text of ['[4111, 1111, 1111, 1111, 737, "12/27"]', '{"n":[4111111111111111],"cvc":[737],"exp":[12,2027]}', '"[4111111111111111]"', '{"a":"x, 4111111111111111, y"}', JSON.stringify({ body: "[4111, 1111, 1111, 1111]" }), '[{"v":4111},{"v":1111},{"v":1111},{"v":1111}]']) {
    const out = scrub(text);
    assert.ok(parses(out) && !NUMBER(out), `${text}: ${out}`);
  }
  assert.equal(scrub(4111111111111111), M("number"), "a bare number value");
});

test("every card known is scrubbed with its own marker, and a scrubbed text scrubs to itself", () => {
  assert.equal(scrub("4111111111111111 and 378282246310005"), `${M("number")} and ${M("number", amex.id)}`);
  const once = scrub("Card 4111 1111 1111 1111, exp 12/27, cvv 737, Jane Q Doe");
  assert.equal(scrub(once), once);
  assert.equal(cardScrubber([])("4111111111111111"), "4111111111111111");
});

test("a 100,000-character answer is scrubbed of five cards in well under a second", () => {
  const five = [1, 2, 3, 4, 5].map((i) => ({ id: `card_${"abcdef"[i]!.repeat(16)}`, secret: { number: `4${String(i).repeat(15)}`, expMonth: String(i).padStart(2, "0"), expYear: `20${30 + i}`, cvv: `${600 + i}`, billing: { name: `Jane Doe the ${"First Second Third Fourth Fifth".split(" ")[i - 1]}`, line_1: `${400 + i} N Barranca Avenue`, city: "Covina", zip: `9172${i}` } } }));
  const many = cardScrubber(five) as (value: unknown) => string;
  const prose = "The quick brown fox jumps over 12 lazy dogs on 2026-12-05 at 17:00, order 98765432101234, total 41.11 USD. ".repeat(1000).slice(0, 100_000);
  const json = JSON.stringify(Array.from({ length: 1200 }, (_, i) => ({ id: i, ts: 1764000000 + i, amount: 4111.11 + i, sku: `SKU-${i}-AB`, note: "Product name here" }))).slice(0, 100_000);
  const tags = '<div class="row"><span>Item</span><span>12</span><span>2027</span></div>'.repeat(1500).slice(0, 100_000);
  const encoded = Buffer.from(prose).toString("base64").slice(0, 100_000);
  const time = (text: string) => {
    const started = performance.now();
    const out = many(text);
    return { out, ms: performance.now() - started };
  };
  // Digits in names may stand between groups: a near miss among many of them still fails fast.
  const names = ` 4 ${"x11 ".repeat(30)}`.repeat(1000).slice(0, 100_000);
  for (const text of [prose, json, tags, encoded, names]) {
    const { out, ms } = time(text);
    assert.ok(out === text, "nothing to scrub");
    assert.ok(ms < 1_000, `${Math.round(ms)} ms`);
  }
  const blocks = five.map((c, i) => ` ${c.secret.number.replace(/(\d{4})/g, "$1 ").trim()}, cvv ${600 + i + 1}, ${["Jan", "Feb", "Mar", "Apr", "May"][i]} ${c.secret.expYear}, ${c.secret.billing.name} `);
  const step = Math.floor(prose.length / 5);
  const leaky = blocks.map((b, i) => prose.slice(i * step, (i + 1) * step - b.length) + b).join("");
  assert.equal(leaky.length, 100_000);
  const { out, ms } = time(leaky);
  assert.ok(ms < 1_000, `${Math.round(ms)} ms`);
  for (const c of five) {
    for (const field of ["number", "cvv", "expiry", "billing_name"]) assert.ok(out.includes(`[card:${c.id}:${field}]`), `${c.id} ${field}`);
    assert.ok(!out.includes(c.secret.number.slice(0, 4) + " " + c.secret.number.slice(4, 8)), c.id);
  }
});
