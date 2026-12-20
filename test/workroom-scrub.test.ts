import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { Finder, patternsOf, Scrubber, scrubJson, scrubText } from "../workroom/scrub.ts";

/** A runner workroom's secrets kept out of its output, whichever way the output is cut into chunks. */
const KEY = "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80";
const PASSWORD = "correct horse battery";
const secrets = { DEPLOYER_KEY: KEY, STAGING_PASSWORD: PASSWORD };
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
  // Every value's bytes in hex, either case: `printf %s "$PASSWORD" | xxd -p`, and the key's own spelling the same way.
  const hex = Buffer.from(PASSWORD).toString("hex");
  for (const form of [hex, hex.toUpperCase()]) assert.equal(scrubText(`hex ${form}\n`, patterns), "hex [secret:STAGING_PASSWORD]\n", form);
  for (const form of [Buffer.from(KEY).toString("hex"), Buffer.from(digits).toString("hex").toUpperCase()]) assert.equal(scrubText(`hex ${form}\n`, patterns), "hex [secret:DEPLOYER_KEY]\n", form);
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

test("an HTTP Basic header hides the password inside it, on its own and in curl -v's output", () => {
  // The header is the base64 of `tester:` and the password, so the password starts a byte into a three-byte group.
  const header = `Authorization: Basic ${Buffer.from(`tester:${PASSWORD}`).toString("base64")}`;
  assert.equal(scrubText(header, patterns), "Authorization: Basic dGVzdGVyOm[secret:STAGING_PASSWORD]Q==");
  const verbose = Buffer.from(["* Server auth using Basic with user 'tester'", "> GET / HTTP/1.1", "> Host: app.example.com", `> ${header}`, "> User-Agent: curl/8.5.0", ">", ""].join("\r\n"));
  const want = verbose.toString().replace(header, "Authorization: Basic dGVzdGVyOm[secret:STAGING_PASSWORD]Q==");
  for (const size of [1, 7, 64, verbose.length]) assert.equal(streamed(verbose, size), want, `in pieces of ${size}`);
});

test("base64 hides a value wherever it starts in a three-byte group, leaving at most a character it shares", () => {
  for (const value of ["s3cr", "s3cr3", PASSWORD, `${PASSWORD}!`, `${PASSWORD}!?`]) {
    const p = patternsOf({ VALUE: value });
    for (const before of ["", "u", "us", "use", "user", "user:"]) {
      for (const after of ["", "\n", "\r\n"]) {
        const encoded = Buffer.from(before + value + after).toString("base64");
        const [left, right, ...more] = scrubText(encoded, p).split("[secret:VALUE]");
        const where = `${JSON.stringify(before)} + ${value} + ${JSON.stringify(after)}`;
        assert.equal(more.length, 0, where);
        assert.ok(right !== undefined, `${where}: ${encoded} was not scrubbed`);
        // What is left either side is the encoding of the bytes around the value, and one character it shares with them.
        assert.ok(left!.length <= Math.ceil((before.length * 4) / 3), `${where}: ${left} before the marker`);
        assert.ok(right.replace(/=+$/, "").length <= Math.ceil((after.length * 4) / 3) + 1, `${where}: ${right} after the marker`);
      }
    }
  }
});

test("base64 and hex wrapped at any width, with either line ending, are replaced whole, line breaks and all", () => {
  const wrap = (text: string, width: number, eol: string) => `${text.match(new RegExp(`.{1,${width}}`, "g"))!.join(eol)}${eol}`;
  // `printf %s "$DEPLOYER_KEY" | base64` encodes the 66 characters of the key as 88, each fixed by the key.
  const forms = [Buffer.from(KEY).toString("base64"), Buffer.from(KEY).toString("hex"), Buffer.from(KEY.slice(2)).toString("hex").toUpperCase()];
  for (const form of forms) {
    for (const width of [76, 64, 60, 33]) {
      for (const eol of ["\n", "\r\n"]) {
        const wrapped = Buffer.from(`before\n${wrap(form, width, eol)}after\n`);
        for (const size of [1, 7, 64, wrapped.length]) assert.equal(streamed(wrapped, size), `before\n[secret:DEPLOYER_KEY]${eol}after\n`, `${form.slice(0, 8)} at ${width}, ${JSON.stringify(eol)}, in pieces of ${size}`);
      }
    }
  }
  // A password's hex as `xxd -p` writes it, and wrapped at an odd width.
  const hex = Buffer.from(PASSWORD).toString("hex");
  for (const width of [60, 13]) assert.equal(streamed(Buffer.from(wrap(hex, width, "\n")), 7), "[secret:STAGING_PASSWORD]\n", `at ${width}`);
});

test("a value cut across chunks is found whole, wherever the cut falls and however small the pieces", () => {
  const text = Buffer.from(`before ${KEY} middle correct horse battery after ${KEY.toUpperCase().replace("0X", "0x")}`);
  const want = "before [secret:DEPLOYER_KEY] middle [secret:STAGING_PASSWORD] after [secret:DEPLOYER_KEY]";
  for (const size of [1, 2, 3, 7, 13, 31, 64, 65, 66, 1000]) assert.equal(streamed(text, size), want, `pieces of ${size}`);
});

test("output that holds no secret comes out byte for byte as it went in, held back only until the stream ends", () => {
  const binary = randomBytes(256 << 10);
  for (const size of [1, 97, 4096, 65_536]) assert.ok(scrubbed(binary, size).equals(binary), `pieces of ${size}`);
  // Text broken into lines every way, base64 that is not a secret's among it: nothing joined, nothing dropped.
  const eols = ["\n", "\r\n", "\r", "\r\r\n", "\n\n\n\n\n", ""];
  const lines = Array.from({ length: 400 }, (_, i) => `${randomBytes(1 + (i % 61)).toString(i % 2 ? "base64" : "hex")}${eols[i % eols.length]}`);
  const text = Buffer.from(lines.join(""));
  for (const size of [1, 7, 64, 4096]) assert.ok(scrubbed(text, size).equals(text), `text in pieces of ${size}`);
  const hold = Math.max(...patterns.map((p) => p.bytes.length)) - 1;
  const scrubber = new Scrubber(patterns);
  assert.equal(scrubber.push(Buffer.from("x".repeat(200))).length, 200 - hold, "the tail that could start a value waits for more");
  assert.equal(scrubber.end().length, hold);
});

test("what a scrubber holds back stays bounded, however the output is broken into lines or repeats a value", () => {
  const hold = Math.max(...patterns.map((p) => p.bytes.length)) - 1;
  for (const bytes of [Buffer.alloc(1 << 20, "\n"), Buffer.from("a\r\n".repeat(1 << 18)), Buffer.from("x\n\n\n\n".repeat(1 << 18))]) {
    const scrubber = new Scrubber(patterns);
    let held = 0;
    for (let at = 0; at < bytes.length; at += 65_536) {
      const chunk = bytes.subarray(at, at + 65_536);
      held += chunk.length - scrubber.push(chunk).length;
      assert.ok(held <= 4 * hold + 3, `${held} bytes held back after ${at + chunk.length}`);
    }
  }
  // A value printed over and over, each copy overlapping the next, is replaced as it goes rather than held to the end.
  const p = patternsOf({ REPEATED: "abcabcab" });
  const scrubber = new Scrubber(p);
  const out = [scrubber.push(Buffer.from("abc".repeat(100_000))), scrubber.end()];
  assert.ok(out[0]!.length > 0, "replaced while the stream ran");
  assert.match(Buffer.concat(out).toString(), /^(?:\[secret:REPEATED\])+[abc]{0,2}$/);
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
  const basic = Buffer.from(`tester:${PASSWORD}`).toString("base64");
  const page = scrubJson({ snapshot: `- code: ${Buffer.from(KEY).toString("base64").replace(/.{60}/, "$&\r\n")}`, failed: [{ url: `https://tester:x@app.example.com/?auth=${basic}`, reason: "HTTP 401" }] }, patterns) as { snapshot: string; failed: { url: string }[] };
  assert.equal(page.snapshot, "- code: [secret:DEPLOYER_KEY]");
  assert.equal(page.failed[0]!.url, "https://tester:x@app.example.com/?auth=dGVzdGVyOm[secret:STAGING_PASSWORD]Q==".slice(0, page.failed[0]!.url.length));
  assert.ok(!page.failed[0]!.url.includes(basic.slice(12, 30)));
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

test("the finder finds a value in a Basic header, in wrapped base64 and in hex, whatever the chunks", () => {
  const files = [
    `GET / HTTP/1.1\r\nAuthorization: Basic ${Buffer.from(`tester:${PASSWORD}`).toString("base64")}\r\n\r\n`,
    `${Buffer.from(KEY).toString("base64").match(/.{1,64}/g)!.join("\n")}\n`,
    `${Buffer.from(PASSWORD).toString("hex").toUpperCase().match(/.{1,13}/g)!.join("\r\n")}\r\n`,
  ];
  for (const file of files) {
    for (const size of [1, 7, 64]) {
      const finder = new Finder(patterns);
      const bytes = Buffer.concat([randomBytes(300).map((b) => (b % 2 ? 0x61 : 0x0a)), Buffer.from(file)]);
      for (let at = 0; at < bytes.length; at += size) finder.push(bytes.subarray(at, at + size));
      assert.equal(finder.found, true, `${file.slice(0, 30)} in pieces of ${size}`);
    }
  }
});
