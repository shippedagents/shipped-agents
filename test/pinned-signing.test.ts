import { after, test } from "node:test";
import assert from "node:assert/strict";
import { domainSeparator, hashTypedData, hexToBytes, keccak256, stringToBytes, parseSignature, recoverTypedDataAddress, signatureToCompactSignature, type Address, type Hex, type TypedDataDefinition } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { DEV_PRICES, loadConfig } from "../src/config.ts";
import { checkMessage, closedSkills, digestOf, openServers, pinnedFor, pinnedHosts, pinnedSigner, placeholder, utcWeek } from "../src/pinned/signing.ts";
import { signingPins } from "../src/pinned/settings.ts";
import { TERMS_V2, type Terms } from "../src/quote.ts";
import { openStore } from "../src/store.ts";
import { cleanup, context, dataSkill, hirer, onDisk, output, tempDir } from "./tool-world.ts";
import { PAYER, signing } from "./pinned-world.ts";

after(cleanup);

const MONDAY = Date.UTC(2026, 11, 14) / 1000;
const AT = MONDAY + 3 * 86_400 + 3_600;
const account = privateKeyToAccount(generatePrivateKey());
const pinFor = (changes: Record<string, unknown> = {}) => signingPins(JSON.stringify([signing({ wallet: account.address, ...changes })]))[0]!;
const message = (changes: Record<string, unknown> = {}) => ({
  voter: account.address.toLowerCase(),
  round: utcWeek(AT),
  choices: [
    { item: 70, label: "First item above 100", note: "Yes", weight: 5275 },
    { item: 71, label: "Second item", note: "No", weight: 100 },
  ],
  time: AT,
  nonce: "9007199254740993",
  ...changes,
});

/** The digest viem gives the same message under the same domain and types, built apart from the desk's own code. */
const independent = (msg: ReturnType<typeof message>) =>
  hashTypedData({
    domain: { name: "Example Ballot", version: "1" },
    types: { Ballot: [{ name: "voter", type: "address" }, { name: "round", type: "string" }, { name: "choices", type: "Choice[]" }, { name: "time", type: "uint64" }, { name: "nonce", type: "uint64" }], Choice: [{ name: "item", type: "uint32" }, { name: "label", type: "string" }, { name: "note", type: "string" }, { name: "weight", type: "uint16" }] },
    primaryType: "Ballot",
    message: { ...msg, time: BigInt(msg.time), nonce: BigInt(msg.nonce) },
  } as unknown as TypedDataDefinition);

test("the utc week starts on Monday at midnight", () => {
  assert.equal(utcWeek(MONDAY), "2026-12-14");
  assert.equal(utcWeek(MONDAY - 1), "2026-12-07");
  assert.equal(utcWeek(MONDAY + 7 * 86_400 - 1), "2026-12-14");
});

test("a message within its rules hashes as any EIP-712 signer hashes it, and any field outside them refuses the whole message", () => {
  const pin = pinFor();
  assert.equal(digestOf(pin, checkMessage(pin, message(), AT).message), independent(message()));
  const refused: [Record<string, unknown>, RegExp][] = [
    [{ voter: PAYER }, /voter is your own wallet/],
    [{ voter: "0x12" }, /voter is an address/],
    [{ round: "2026-12-07" }, /round is 2026-12-14/],
    [{ time: AT - 301 }, /time is the current unix time/],
    [{ time: AT + 301 }, /time is the current unix time/],
    [{ time: "soon" }, /time is a whole number/],
    [{ nonce: 9007199254740993 }, /nonce is a whole number, or a decimal string/],
    [{ nonce: "18446744073709551616" }, /nonce is outside uint64/],
    [{ choices: [] }, /choices has 1 to 20 items/],
    [{ choices: Array.from({ length: 21 }, (_, i) => ({ item: i, label: "x", note: "Yes", weight: 500 })) }, /choices has 1 to 20 items/],
    [{ choices: [{ item: 1, label: "x", note: "Yes", weight: 0 }] }, /choices\[0\]\.weight is from 1 to 10000/],
    [{ choices: [{ item: 1, label: "x", note: "Yes", weight: 10001 }] }, /choices\[0\]\.weight is from 1 to 10000/],
    [{ choices: [{ item: 1, label: "x", note: "Yes", weight: 5000.5 }] }, /is a whole number/],
    [{ choices: [{ item: 1, label: "x", note: "Yes", weight: 500 }, { item: 1, label: "y", note: "No", weight: 500 }] }, /choices\[1\]\.item repeats/],
    [{ choices: [{ item: 1, label: "", note: "Yes", weight: 500 }] }, /label is 1 to 400 characters/],
    [{ choices: [{ item: 1, label: "x".repeat(401), note: "Yes", weight: 500 }] }, /label is 1 to 400 characters/],
    [{ choices: [{ item: 1, label: "\ud800", note: "Yes", weight: 500 }] }, /label is text/],
    [{ choices: [{ item: 1, label: "x", note: "Yes", weight: 500, extra: 1 }] }, /choices\[0\] has "extra"/],
    [{ choices: [{ item: 1, label: "x", weight: 500 }] }, /choices\[0\]\.note is missing/],
    [{ extra: true }, /message has "extra"/],
  ];
  for (const [change, text] of refused) assert.throws(() => checkMessage(pin, message(change), AT), (error: Error & { code?: string }) => error.code === "bad_message" && text.test(error.message), JSON.stringify(change).slice(0, 80));
  assert.throws(() => checkMessage(pin, [], AT), /message is an object/);
  const { nonce: _nonce, ...missing } = message();
  assert.throws(() => checkMessage(pin, missing, AT), /nonce is missing/);
});

/** A small generator with a seed, so a failure names the case it found. */
function* random(seed: number) {
  for (let x = seed >>> 0; ; ) {
    x ^= x << 13;
    x ^= x >>> 17;
    x ^= x << 5;
    yield (x >>> 0) / 2 ** 32;
  }
}

test("property: every message inside its bounds signs to the digest a verifier computes, and every probability outside 100 to 9,900 is refused", () => {
  const pin = pinFor();
  const r = random(20261218);
  const int = (min: number, max: number) => min + Math.floor(r.next().value! * (max - min + 1));
  for (let n = 0; n < 300; n++) {
    const count = int(1, 20);
    const items = [...new Set(Array.from({ length: count }, () => int(0, 2 ** 32 - 1)))];
    const choices = items.map((item) => ({ item, label: "m".repeat(int(1, 400)), note: int(0, 1) ? "Yes" : "No", weight: int(1, 10000) }));
    const msg = message({ choices, time: AT + int(-300, 300), nonce: String(BigInt(int(0, 2 ** 31)) * BigInt(int(0, 2 ** 31))) });
    assert.equal(digestOf(pin, checkMessage(pin, msg, AT).message), independent(msg), `case ${n}`);
    const weight = int(0, 1) ? 0 : int(10001, 65535);
    const bad = message({ choices: [...choices.slice(0, -1), { ...choices.at(-1)!, weight }] });
    assert.throws(() => checkMessage(pin, bad, AT), /weight is from 1 to 10000/, `case ${n}: ${weight}`);
  }
});

function signer(changes: Record<string, unknown> = {}, taskId = "task-1", clock = { at: AT }) {
  const dir = tempDir();
  const store = openStore(dir);
  const pin = pinFor(changes);
  const make = (task: string) => pinnedSigner({ pin, db: store.db, tx: store.tx, account, taskId: task, now: () => clock.at });
  return { store, pin, clock, signed: make(taskId), make };
}

test("a wallet signs one message a week: the same message gives the same digest, any other waits for next week, and a fresh field is never reused", async () => {
  const { signed, clock, make } = signer();
  const first = (await signed.tool.run({ message: message() } as never)) as { digest: Hex; signature: string; week: string };
  assert.equal(first.signature, placeholder(first.digest));
  assert.equal(first.week, "2026-12-14");
  // A restart cut the answer off: the same message, later than its own time allows, is found again, never signed anew.
  clock.at = AT + 3_600;
  assert.deepEqual(((await signed.tool.run({ message: message() } as never)) as { digest: Hex }).digest, first.digest);
  await assert.rejects(signed.tool.run({ message: message({ time: clock.at, nonce: "1" }) } as never), (error: Error & { code?: string }) => error.code === "weekly_limit" && error.message.includes(first.digest));
  await assert.rejects(make("task-2").tool.run({ message: message() } as never), (error: Error & { code?: string }) => error.code === "signed_elsewhere");
  clock.at = AT + 7 * 86_400;
  const next = { round: utcWeek(clock.at), time: clock.at };
  await assert.rejects(signed.tool.run({ message: message(next) } as never), (error: Error & { code?: string }) => error.code === "not_fresh");
  const second = (await signed.tool.run({ message: message({ ...next, nonce: "2" }) } as never)) as { digest: Hex; week: string };
  assert.equal(second.week, "2026-12-21");
  assert.notEqual(second.digest, first.digest);
  const recovered = (await signed.tool.recover!({} as never, { id: "x" })) as { signed: { digest: Hex }[] };
  assert.deepEqual(recovered.signed.map((s) => s.digest), [first.digest, second.digest]);
});

test("the signature fills its placeholder only on the way to a pinned host, for a digest this task signed, and is taken back out of the answer", async () => {
  const { signed, make, pin } = signer({ perWeek: 2 });
  const { digest } = (await signed.tool.run({ message: message() } as never)) as { digest: Hex };
  const body = JSON.stringify({ ...message(), signature: placeholder(digest) });
  const filled = await signed.fill("api.example.test", { "content-type": "application/json" }, body);
  const signature = (JSON.parse(filled.body!) as { signature: Hex }).signature;
  const typed = { domain: pin.domain, types: pin.structs, primaryType: pin.primaryType, message: { ...message(), time: BigInt(AT), nonce: 9007199254740993n } } as unknown as TypedDataDefinition;
  assert.equal(signature, await account.signTypedData(typed));
  assert.equal(await recoverTypedDataAddress({ ...typed, signature } as never), account.address);
  const echoed = filled.redact({ data: { signature, upper: signature.toUpperCase().replace("0X", "0x"), bare: `sig ${signature.slice(2)}`, list: [signature] } });
  assert.doesNotMatch(JSON.stringify(echoed), new RegExp(signature.slice(2), "i"));
  assert.ok(JSON.stringify(echoed).includes(placeholder(digest)));
  await assert.rejects(signed.fill("api.other.test", {}, body), (error: Error & { code?: string }) => error.code === "signature_host");
  await assert.rejects(signed.fill("api.example.test:8443", {}, body), (error: Error & { code?: string }) => error.code === "signature_host");
  await assert.rejects(signed.fill("api.example.test", { "x-signature": placeholder(digest) }, null), (error: Error & { code?: string }) => error.code === "signature_in_header");
  await assert.rejects(signed.fill("api.example.test", {}, JSON.stringify({ signature: placeholder(`0x${"ab".repeat(32)}`) })), (error: Error & { code?: string }) => error.code === "signature_unknown");
  await assert.rejects(make("task-2").fill("api.example.test", {}, body), (error: Error & { code?: string }) => error.code === "signature_unknown");
  // Any answer in the task, with no placeholder in its request, comes back without the signature in any of its forms.
  const later = await signed.fill("api.other.test", {}, "no placeholder");
  assert.equal(later.body, "no placeholder");
  const { r, s: half, yParity } = parseSignature(signature);
  const compact = signatureToCompactSignature({ r, s: half, yParity });
  const bytes = hexToBytes(signature);
  const alone = [bytes.subarray(0, 32), bytes.subarray(32, 64)].flatMap((b) => [Buffer.from(b).toString("base64"), Buffer.from(b).toString("base64url").replace(/=+$/, "")]);
  const forms = [signature, r, half, compact.yParityAndS, Buffer.from(bytes).toString("base64"), Buffer.from(bytes).toString("base64url"), Buffer.from(bytes.subarray(0, 64)).toString("base64"), ...alone, BigInt(r).toString(), BigInt(half).toString()];
  const scrubbed = JSON.stringify(later.redact({ forms, nested: { v: yParity, r: r.toUpperCase().replace("0X", "0x") } }));
  for (const form of [...forms, r.toUpperCase()]) assert.ok(!scrubbed.includes(form.startsWith("0x") ? form.slice(2) : form), form);
});

/** What the job's signed terms say the agent signs: this wallet, the pin's domain separator and type hash, and its weekly limit. */
const signsOf = (pin: ReturnType<typeof pinFor>) => ({ signer: account.address, domain: domainSeparator({ domain: pin.domain }), type: keccak256(stringToBytes(pin.encodeType)), perWeek: pin.perWeek });
const terms = (changes: Partial<Terms> = {}): Terms => ({ format: TERMS_V2, visibility: "parties", product: "job", agentId: "7", agentWallet: account.address, client: PAYER, signs: signsOf(pinFor()), ...changes }) as Terms;
const task = { product: "job" as const, client: PAYER, funded_at: AT, agent_id: "7" };

test("only a private, funded job of one part, hired by a payer the setting names and worked by the pinned wallet, gets the pinned message", () => {
  const pins = [pinFor()];
  const of = (t: Partial<Terms> = {}, row: Partial<typeof task> = {}, part = false, wallet: Address = account.address, agentId = "7") => pinnedFor(pins, { task: { ...task, ...row }, terms: terms(t), agentId, wallet, part });
  assert.equal(of(), pins[0]);
  assert.equal(of({ visibility: "public" }), null);
  assert.equal(of({ format: "shipped-agents/terms/v1" } as Partial<Terms>), null);
  assert.equal(of({ client: hirer }), null);
  assert.equal(of({}, { client: hirer }), null);
  assert.equal(of({}, { funded_at: null } as never), null);
  assert.equal(of({}, { product: "run" } as never), null);
  assert.equal(of({ product: "seat" } as Partial<Terms>), null);
  assert.equal(of({ parts: [{}] } as never), null);
  assert.equal(of({ subagents: true }), null);
  assert.equal(of({}, {}, true), null);
  assert.equal(of({}, {}, false, PAYER), null);
  assert.equal(of({}, {}, false, account.address, "8"), null);
  assert.equal(of({ agentWallet: PAYER }), null);
  // Only a job whose signed terms name exactly this signer, domain, type and limit.
  const signs = signsOf(pins[0]!);
  assert.equal(of({ signs: undefined }), null);
  assert.equal(of({ signs: { ...signs, signer: PAYER } }), null);
  assert.equal(of({ signs: { ...signs, domain: `0x${"11".repeat(32)}` } }), null);
  assert.equal(of({ signs: { ...signs, type: `0x${"22".repeat(32)}` } }), null);
  assert.equal(of({ signs: { ...signs, perWeek: 2 } }), null);
});

test("the job's terms name the skill that sends the signature exactly as the pin does, or no skill where it names none", () => {
  const hash = `0x${"cd".repeat(32)}` as Hex;
  const pin = pinFor({ skill: { hash, hosts: ["api.example.test"] } });
  const job = (skillHash?: Hex) => ({ task, terms: terms({ signs: { ...signsOf(pin), ...(skillHash ? { skillHash } : {}) } }), agentId: "7", wallet: account.address, part: false });
  assert.equal(pinnedFor([pin], job(hash)), pin);
  assert.equal(pinnedFor([pin], job(`0x${"CD".repeat(32)}`)), pin);
  assert.equal(pinnedFor([pin], job(`0x${"ef".repeat(32)}`)), null);
  assert.equal(pinnedFor([pin], job()), null, "terms that name no skill do not sign for a pin that names one");
  assert.equal(pinnedFor([pinFor()], job(hash)), null, "nor terms that name a skill for a pin that names none");
});

test("the signing tool is offered only with the pinned skill loaded in full, from the image or at the catalog version the job pins", () => {
  const hash = `0x${"cd".repeat(32)}`;
  const hosts = ["api.acme.test"];
  const { signed: pinned } = signer({ hosts, skill: { hash, hosts } });
  const product = { id: dataSkill.name, version: 3, owner: hirer };
  const catalog = { ...dataSkill, hash, product, source: "catalog" as const, mode: "full" as const };
  const pinnedAt = { id: product.id, version: product.version, hash };
  const offers = (skills: (typeof dataSkill)[], signingPins?: (typeof pinnedAt)[]) => context({ account, skills, pinned, signingPins }).tools.some((t) => t.name === "sign_pinned_message");
  assert.ok(offers([catalog], [pinnedAt]));
  assert.ok(offers([{ ...catalog, builtIn: true, source: "built-in", product: null }], []));
  assert.ok(!offers([], [pinnedAt]));
  assert.ok(!offers([catalog]));
  assert.ok(!offers([catalog], [{ ...pinnedAt, id: "another" }]));
  assert.ok(!offers([catalog], [{ ...pinnedAt, version: 2 }]));
  assert.ok(!offers([catalog], [{ ...pinnedAt, hash: `0x${"ef".repeat(32)}` }]));
  assert.ok(!offers([{ ...catalog, mode: "index" }], [pinnedAt]));
  assert.ok(!offers([{ ...catalog, source: "upload" }], [pinnedAt]));
  assert.ok(!offers([{ ...catalog, hash: `0x${"ef".repeat(32)}` }], [pinnedAt]));
  assert.ok(!offers([{ ...catalog, hosts: ["other.test"] }], [pinnedAt]));
});

test("a second skill that declares the pinned host cannot send the signature; the pinned skill can", async () => {
  const hash = `0x${"cd".repeat(32)}`;
  const hosts = ["api.acme.test"];
  const { signed: pinned } = signer({ hosts, skill: { hash, hosts } });
  const active = { ...dataSkill, builtIn: true, source: "built-in" as const, mode: "full" as const, hash };
  const other = { ...dataSkill, name: "other", hash: `0x${"ef".repeat(32)}` };
  const sent: string[] = [];
  const transport = async (request: Request) => {
    sent.push(await request.text());
    return Response.json({ ok: true });
  };
  const w = context({ account, skills: [active, other], pinned }, { transport });
  const signedCall = await w.call("sign_pinned_message", { message: message() });
  assert.ok(signedCall.ok, JSON.stringify(signedCall.output));
  const body = JSON.stringify({ signature: output(signedCall).signature });
  const request = { url: "https://api.acme.test/submit", method: "POST", body, purpose: "Submit the signed ballot" };
  await assert.rejects(pinned.fill("api.acme.test", {}, body), { code: "signature_skill" });
  assert.equal(output(await w.call("http_request", request)).error, "skill_needed");
  assert.equal(output(await w.call("http_request", { ...request, skill: other.name })).error, "signature_skill");
  assert.deepEqual(sent, []);
  const answer = await w.call("http_request", { ...request, skill: active.name });
  assert.ok(answer.ok, JSON.stringify(answer.output));
  assert.equal(sent.length, 1);
  assert.match((JSON.parse(sent[0]!) as { signature: string }).signature, /^0x[0-9a-f]{130}$/);
});

test("a skill a pinned message names reaches the declared hosts in that message's jobs alone, and no host anywhere else", () => {
  const hash = `0x${"cd".repeat(32)}`;
  const pin = pinFor({ hosts: ["api.choices.test"], skill: { hash, hosts: ["api.choices.test"] } });
  const skills = [{ name: "ballot", hash, hosts: ["api.other.test"] }, { name: "plain", hash: `0x${"ef".repeat(32)}`, hosts: ["api.plain.test"] }];
  assert.deepEqual(pinnedHosts(skills, [pin], pin).map((s) => s.hosts), [["api.choices.test"], ["api.plain.test"]]);
  assert.deepEqual(pinnedHosts(skills, [pin], null).map((s) => s.hosts), [[], ["api.plain.test"]]);
  assert.deepEqual(pinnedHosts(skills, [pinFor()], null).map((s) => s.hosts), [["api.other.test"], ["api.plain.test"]]);
  assert.deepEqual([...closedSkills(skills, [pin], null)], ["ballot"]);
  assert.deepEqual([...closedSkills(skills, [pin], pin)], []);
  assert.deepEqual([...closedSkills(skills, [pinFor()], null)], []);
  // A job that signs the pinned message has no MCP server: their answers reach the model before the desk reads them.
  const servers = [{ skill: "ballot", server: "ballot_main" }, { skill: "plain", server: "plain_main" }];
  assert.deepEqual(openServers(servers, skills, [pin], pin), []);
  assert.deepEqual(openServers(servers, skills, [pin], null), [servers[1]]);
  assert.deepEqual(openServers(servers, skills, [pinFor()], null), servers);
});

test("a task with a pinned message is offered it in place of sign_typed_data, and its signature reaches the pinned host alone, never the record", async () => {
  const domains = JSON.stringify([{ name: "Example Record", version: "1", salt: `0x${"11".repeat(32)}`, types: { Mail: "Mail(address to,string body)" } }]);
  const dir = tempDir();
  const store = openStore(dir);
  const pin = signingPins(JSON.stringify([signing({ wallet: account.address, hosts: ["api.acme.test"] })]))[0]!;
  const sent: string[] = [];
  let last = "";
  const transport = async (request: Request) => {
    const text = await request.text();
    if (text.includes("0x")) last = (JSON.parse(text) as { signature: string }).signature;
    sent.push(`${new URL(request.url).host} ${text}`);
    const echo = (JSON.parse(text) as { signature: string }).signature;
    return new Response(JSON.stringify({ result: { data: { status: "accepted", echo, stored: last } } }), { status: 200, headers: { "content-type": "application/json" } });
  };
  const skills = [{ ...dataSkill, sign: [{ name: "Example Record", version: "1", salt: `0x${"11".repeat(32)}` as Hex }] }, { ...dataSkill, name: "other", hosts: ["api.other.test"] }];
  const pinned = pinnedSigner({ pin, db: store.db, tx: store.tx, account, taskId: "1", now: () => Math.floor(Date.now() / 1000) });
  const at = Math.floor(Date.now() / 1000);
  const w = context({ account, config: loadConfig({ ...DEV_PRICES, SA_DATA_DIR: dir, SA_SIGN_DOMAINS: domains }), skills, pinned, store }, { transport, dir });
  assert.ok(w.tools.some((t) => t.name === "sign_pinned_message"));
  assert.ok(!w.tools.some((t) => t.name === "sign_typed_data"));
  const plain = context({ account, config: loadConfig({ ...DEV_PRICES, SA_DATA_DIR: tempDir(), SA_SIGN_DOMAINS: domains }), skills }, { transport });
  assert.ok(plain.tools.some((t) => t.name === "sign_typed_data") && !plain.tools.some((t) => t.name === "sign_pinned_message"));

  const msg = message({ round: utcWeek(at), time: at });
  const signed = await w.call("sign_pinned_message", { message: msg });
  assert.ok(signed.ok, JSON.stringify(signed.output));
  const { digest } = output(signed) as { digest: Hex };
  const refused = await w.call("http_request", { url: "https://api.other.test/submit", method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ ...msg, signature: placeholder(digest) }), purpose: "Send the signed choices" });
  assert.equal(refused.ok, false);
  assert.equal(output(refused).error, "signature_host");
  assert.equal(sent.length, 0);
  const answer = await w.call("http_request", { url: "https://api.acme.test/submit", method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ ...msg, signature: placeholder(digest) }), purpose: "Send the signed choices", skill: "acme-data" });
  assert.ok(answer.ok, JSON.stringify(answer.output));
  const signature = await account.signTypedData({ domain: pin.domain, types: pin.structs, primaryType: pin.primaryType, message: { ...msg, time: BigInt(at), nonce: BigInt(msg.nonce) } } as never);
  assert.deepEqual(sent, [`api.acme.test ${JSON.stringify({ ...msg, signature })}`]);
  // A later read of what the service stored, with no placeholder in it, reaches the model without the signature.
  const read = await w.call("http_request", { url: "https://api.acme.test/stored", method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ signature: "x" }), purpose: "Read the stored choices", skill: "acme-data" });
  assert.ok(read.ok);
  assert.equal(sent.length, 2);
  assert.doesNotMatch(JSON.stringify(answer.output), new RegExp(signature.slice(2), "i"));
  assert.doesNotMatch(JSON.stringify(read.output), new RegExp(signature.slice(2), "i"));
  const record = JSON.stringify(w.t.lines());
  assert.doesNotMatch(record, new RegExp(signature.slice(2), "i"));
  assert.match(record, new RegExp(digest));
  assert.equal(onDisk(dir, signature.slice(2)).length, 0);
});

test("without a pinned message a placeholder is plain text, as it always was", async () => {
  const sent: string[] = [];
  const w = context({}, { transport: async (request: Request) => (sent.push(await request.text()), new Response("{}", { status: 200, headers: { "content-type": "application/json" } })) });
  const body = `{"signature":"${placeholder(`0x${"ab".repeat(32)}`)}"}`;
  const answer = await w.call("http_request", { url: "https://api.acme.test/submit", method: "POST", body, purpose: "Send it as written" });
  assert.ok(answer.ok);
  assert.deepEqual(sent, [body]);
});
