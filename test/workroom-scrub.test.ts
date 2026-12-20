import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { Finder, patternsOf, Scrubber, scrubJson, scrubText } from "../workroom/scrub.ts";

/** A runner workroom's secrets kept out of its output, whichever way the output is cut into chunks. */
const KEY = "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80";
const secrets = { DEPLOYER_KEY: KEY, STAGING_PASSWORD: "correct horse battery" };
const patterns = patternsOf(secrets);

/** `input` through a scrubber in pieces of `size` bytes, joined again. */
function scrubbed(input: Buffer, size: number, p = patterns) {
  const scrubber = new Scrubber(p);
  const out: Buffer[] = [];
  for (let at = 0; at < input.length; at += size) out.push(scrubber.push(input.subarray(at, at + size)));
  out.push(scrubber.end());
  return Buffer.concat(out);
}
const streamed = (input: Buffer, size: number, p = patterns) => scrubbed(input, size, p).toString("utf8");

test("a value is replaced by its name, as it is and in its hex spellings and base64", () => {
  const digits = KEY.slice(2);
  for (const form of [KEY, digits, digits.toUpperCase(), `0x${digits.toUpperCase()}`, `0X${digits}`]) assert.equal(scrubText(`key=${form};`, patterns), "key=[secret:DEPLOYER_KEY];", form);
  assert.equal(scrubText("pw: correct horse battery\n", patterns), "pw: [secret:STAGING_PASSWORD]\n");
  // An encoding whose length is not a multiple of 3 keeps its last character, which also depends on what follows.
  assert.equal(scrubText(Buffer.from("correct horse battery").toString("base64"), patterns), "[secret:STAGING_PASSWORD]");
  for (const form of [Buffer.from(digits, "hex").toString("base64"), Buffer.from(digits, "hex").toString("base64url"), Buffer.from(KEY).toString("base64")]) {
    assert.match(scrubText(`key=${form};`, patterns), /^key=\[secret:DEPLOYER_KEY\][A-Za-z0-9_+/-]?=*;$/, form);
  }
});

test("base64 that goes on past a value still hides it, short of its last character", () => {
  // `echo "$PASSWORD" | base64` encodes a newline after the value, which changes the encoding's last characters.
  const encoded = Buffer.from("correct horse battery\n").toString("base64");
  const scrubbed = scrubText(encoded, patterns);
  assert.match(scrubbed, /^\[secret:STAGING_PASSWORD\]/);
  assert.ok(scrubbed.length - "[secret:STAGING_PASSWORD]".length <= 4, scrubbed);
});

test("base64 wrapped the way base64 and openssl write it hides the value too, cut across chunks or not", () => {
  // `printf %s "$DEPLOYER_KEY" | base64` encodes the 66 characters of the key as 88, wrapped at 76.
  const encoded = Buffer.from(KEY).toString("base64");
  for (const width of [76, 64]) {
    const wrapped = `${encoded.match(new RegExp(`.{1,${width}}`, "g"))!.join("\n")}\n`;
    assert.match(scrubText(wrapped, patterns), /^\[secret:DEPLOYER_KEY\][A-Za-z0-9+/]?=*\n$/, `wrapped at ${width}`);
    for (const size of [1, 7, 64]) assert.doesNotMatch(streamed(Buffer.from(wrapped), size), new RegExp(encoded.slice(8, 40).replace(/[+/]/g, "\\$&")), `wrapped at ${width}, in pieces of ${size}`);
  }
});

test("a value cut across chunks is found whole, wherever the cut falls and however small the pieces", () => {
  const text = Buffer.from(`before ${KEY} middle correct horse battery after ${KEY.toUpperCase().replace("0X", "0x")}`);
  const want = "before [secret:DEPLOYER_KEY] middle [secret:STAGING_PASSWORD] after [secret:DEPLOYER_KEY]";
  for (const size of [1, 2, 3, 7, 13, 31, 64, 65, 66, 1000]) assert.equal(streamed(text, size), want, `pieces of ${size}`);
});

test("output that holds no secret comes out byte for byte as it went in, held back only until the stream ends", () => {
  const binary = randomBytes(256 << 10);
  for (const size of [1, 97, 4096, 65_536]) assert.ok(scrubbed(binary, size).equals(binary), `pieces of ${size}`);
  const hold = Math.max(...patterns.map((p) => p.bytes.length)) - 1;
  const scrubber = new Scrubber(patterns);
  assert.equal(scrubber.push(Buffer.from("x".repeat(200))).length, 200 - hold, "the tail that could start a value waits for more");
  assert.equal(scrubber.end().length, hold);
});

test("values that overlap are hidden together, so no part of either shows", () => {
  const p = patternsOf({ FIRST: "abcdef", SECOND: "defghi" });
  assert.equal(scrubText("xxabcdefghixx", p), "xx[secret:FIRST]xx");
  assert.equal(streamed(Buffer.from("xxabcdefghixx"), 1, p), "xx[secret:FIRST]xx");
});

test("no secrets, no patterns: everything passes untouched, and an empty value is no pattern", () => {
  assert.deepEqual(patternsOf({}), []);
  assert.deepEqual(patternsOf({ EMPTY: "" }), []);
  assert.equal(new Scrubber([]).push(Buffer.from("abc")).toString(), "abc");
  assert.equal(scrubText("abc", []), "abc");
  // Values under 3 bytes have no base64 form: it would be a character or two, found everywhere.
  assert.ok(patternsOf({ PIN: "zz" }).every((p) => p.bytes.toString() === "zz"));
});

test("a browser result's strings are scrubbed, each kept within its own length", () => {
  const result = { snapshot: `- textbox "Key": ${KEY}`, console: [{ level: "error", text: `bad key ${KEY}` }], step: 3, error: null };
  const clean = scrubJson(result, patterns) as typeof result;
  assert.equal(clean.snapshot, '- textbox "Key": [secret:DEPLOYER_KEY]');
  assert.equal(clean.console[0]!.text, "bad key [secret:DEPLOYER_KEY]");
  assert.equal(clean.step, 3);
  const short = scrubJson({ text: "pw correct horse battery" }, patternsOf({ P: "o" })) as { text: string };
  assert.ok(short.text.length <= "pw correct horse battery".length);
  assert.ok(!short.text.includes("o"));
});

test("the finder tells a file holding a secret from one that does not, across its chunks", () => {
  const finder = new Finder(patterns);
  for (const piece of ["a".repeat(100), KEY.slice(0, 30), KEY.slice(30), "tail"]) finder.push(Buffer.from(piece));
  assert.equal(finder.found, true);
  const clean = new Finder(patterns);
  clean.push(randomBytes(1 << 16));
  assert.equal(clean.found, false);
});
