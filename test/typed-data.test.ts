import { after, test } from "node:test";
import assert from "node:assert/strict";
import { concat, encodeAbiParameters, hashTypedData, keccak256, parseAbiParameters, recoverAddress, recoverTypedDataAddress, toHex, type Address, type Hex } from "viem";
import { generatePrivateKey, privateKeyToAccount, type PrivateKeyAccount } from "viem/accounts";
import { DEV_PRICES, loadConfig } from "../src/config.ts";
import { toolsFor } from "../src/model.ts";
import { verifyLines } from "../src/transcript.ts";
import type { ActiveSkill } from "../src/tools.ts";
import { cleanup, context, dataSkill, output } from "./tool-world.ts";

after(cleanup);

// A synthetic record: its own name, version and salt, bound to no chain and no contract.
const SALT = keccak256(toHex("sample forecast record"));
const DOMAIN = { name: "Sample Forecast Record", version: "1", salt: SALT };
const TOKEN: Address = "0x00000000000000000000000000000000000000d1";

const ENTRY = [
  { name: "outcome", type: "uint32" },
  { name: "market", type: "string" },
  { name: "side", type: "string" },
  { name: "probabilityBps", type: "uint16" },
];
const FORECAST = { Forecast: [{ name: "forecaster", type: "address" }, ...ENTRY, { name: "time", type: "uint64" }, { name: "nonce", type: "uint64" }] };
const BATCH = {
  ForecastBatch: [
    { name: "forecaster", type: "address" },
    { name: "forecasts", type: "ForecastEntry[]" },
    { name: "time", type: "uint64" },
    { name: "nonce", type: "uint64" },
  ],
  ForecastEntry: ENTRY,
};
const MAX_UINT64 = "18446744073709551615";
// The message types the desk pins for the record, each by its EIP-712 type string.
const TYPE_STRINGS = {
  Forecast: "Forecast(address forecaster,uint32 outcome,string market,string side,uint16 probabilityBps,uint64 time,uint64 nonce)",
  ForecastBatch: "ForecastBatch(address forecaster,ForecastEntry[] forecasts,uint64 time,uint64 nonce)ForecastEntry(uint32 outcome,string market,string side,uint16 probabilityBps)",
  Flags: "Flags(bool on,bytes32 tag,bytes blob,uint8[2] pair)",
  Node: "Node(Node[] next)",
};
const listed = (domain: typeof DOMAIN, types: Record<string, string> = TYPE_STRINGS) => ({ ...domain, types });
/** A skill whose steps sign under `sign`, as its manifest declares them. */
const recordSkill = (sign: (typeof DOMAIN)[]): ActiveSkill => ({ name: "sample-record", builtIn: false, hosts: ["mcp.record.test"], payees: [], spend: [], sign });

/** The agent's wallet, with every way it can sign counted. */
function spied() {
  const base = privateKeyToAccount(generatePrivateKey());
  const signed: string[] = [];
  const account = {
    ...base,
    sign: (...args: Parameters<PrivateKeyAccount["sign"]>) => (signed.push("sign"), base.sign(...args)),
    signMessage: (...args: Parameters<PrivateKeyAccount["signMessage"]>) => (signed.push("signMessage"), base.signMessage(...args)),
    signTransaction: ((...args: Parameters<PrivateKeyAccount["signTransaction"]>) => (signed.push("signTransaction"), base.signTransaction(...args))) as PrivateKeyAccount["signTransaction"],
    signTypedData: ((...args: Parameters<PrivateKeyAccount["signTypedData"]>) => (signed.push("signTypedData"), base.signTypedData(...args))) as PrivateKeyAccount["signTypedData"],
  } as PrivateKeyAccount;
  return { account, signed };
}

const deskWith = (domains: unknown[]) => loadConfig({ ...DEV_PRICES, SA_SIGN_DOMAINS: JSON.stringify(domains) });

/** A task whose desk lists `desk` and whose active skill declares `declared`. */
function signer({ desk = [listed(DOMAIN)], declared = [DOMAIN] }: { desk?: unknown[]; declared?: (typeof DOMAIN)[] } = {}) {
  const { account, signed } = spied();
  const world = context({ config: deskWith(desk), account, skills: [dataSkill, recordSkill(declared)] });
  return { ...world, account, signed };
}

const forecast = (forecaster: Address) => ({ forecaster, outcome: 7, market: "rain-tomorrow", side: "yes", probabilityBps: 6250, time: "1765800000", nonce: MAX_UINT64 });
const batch = (forecaster: Address) => ({
  forecaster,
  forecasts: [
    { outcome: 7, market: "rain-tomorrow", side: "yes", probabilityBps: 6250 },
    { outcome: 12, market: "snow-by-friday", side: "no", probabilityBps: 1500 },
  ],
  time: "1765800000",
  nonce: "42",
});

// The digest as a verifier computes it from the type strings, by EIP-712's own rules and not viem's typed-data code.
const typeHash = (type: string) => keccak256(toHex(type));
const text = (value: string) => keccak256(toHex(value));
const separator = (d: { name: string; version: string; salt: Hex }) => keccak256(encodeAbiParameters(parseAbiParameters("bytes32, bytes32, bytes32, bytes32"), [typeHash("EIP712Domain(string name,string version,bytes32 salt)"), text(d.name), text(d.version), d.salt]));
const ENTRY_TYPE = "ForecastEntry(uint32 outcome,string market,string side,uint16 probabilityBps)";
type Entry = { outcome: number; market: string; side: string; probabilityBps: number };
const entryHash = (e: Entry) => keccak256(encodeAbiParameters(parseAbiParameters("bytes32, uint32, bytes32, bytes32, uint16"), [typeHash(ENTRY_TYPE), e.outcome, text(e.market), text(e.side), e.probabilityBps]));
const digestOf = (structHash: Hex) => keccak256(concat(["0x1901", separator(DOMAIN), structHash]));
const forecastDigest = (m: ReturnType<typeof forecast>) =>
  digestOf(keccak256(encodeAbiParameters(parseAbiParameters("bytes32, address, uint32, bytes32, bytes32, uint16, uint64, uint64"), [typeHash("Forecast(address forecaster,uint32 outcome,string market,string side,uint16 probabilityBps,uint64 time,uint64 nonce)"), m.forecaster, m.outcome, text(m.market), text(m.side), m.probabilityBps, BigInt(m.time), BigInt(m.nonce)])));
const batchDigest = (m: ReturnType<typeof batch>) =>
  digestOf(keccak256(encodeAbiParameters(parseAbiParameters("bytes32, address, bytes32, uint64, uint64"), [typeHash(`ForecastBatch(address forecaster,ForecastEntry[] forecasts,uint64 time,uint64 nonce)${ENTRY_TYPE}`), m.forecaster, keccak256(concat(m.forecasts.map(entryHash))), BigInt(m.time), BigInt(m.nonce)])));

interface Out {
  signature: Hex;
  signer: Address;
  digest: Hex;
  domain: typeof DOMAIN;
  primaryType: string;
}

test("a parallel desk signs only for the full catalog version pinned by the job", () => {
  const pin = { id: "sample-record", version: 3, hash: SALT };
  const skill: ActiveSkill = { ...recordSkill([DOMAIN]), mode: "full", source: "catalog", hash: SALT,
    product: { id: pin.id, version: 3, owner: privateKeyToAccount(generatePrivateKey()).address } };
  const available = (change: Partial<ActiveSkill>) => context({
    config: deskWith([listed(DOMAIN)]), skills: [{ ...skill, ...change }], signingPins: [pin],
  }).tools.some((tool) => tool.name === "sign_typed_data");
  assert.ok(available({}));
  assert.ok(!available({ mode: "index" }));
  assert.ok(!available({ source: "upload" }));
  assert.ok(!available({ hash: "different" }));
  assert.ok(!available({ product: { ...skill.product!, version: 4 } }));
  assert.ok(!available({ product: null }));
});

test("sign_typed_data is offered only on a task whose active skill declares a domain the desk lists, and names those domains alone", () => {
  const other = { name: "Other Record", version: "1", salt: keccak256(toHex("other record")) };
  const absent: [string, Parameters<typeof context>[0]][] = [
    ["an index entry", { config: deskWith([listed(DOMAIN)]), skills: [{ ...recordSkill([DOMAIN]), mode: "index" }] }],
    ["an unpinned task", { config: deskWith([listed(DOMAIN)]), skills: [recordSkill([DOMAIN])], signingPins: [] }],
    ["a desk with no domains", { skills: [dataSkill, recordSkill([DOMAIN])] }],
    ["an empty setting", { config: loadConfig({ ...DEV_PRICES, SA_SIGN_DOMAINS: "" }), skills: [dataSkill, recordSkill([DOMAIN])] }],
    ["an empty list", { config: deskWith([]), skills: [dataSkill, recordSkill([DOMAIN])] }],
    ["a task with no skill that signs", { config: deskWith([listed(DOMAIN)]) }],
    ["a skill that declares a domain the desk does not list", { config: deskWith([listed(DOMAIN)]), skills: [dataSkill, recordSkill([other])] }],
  ];
  for (const [what, overrides] of absent) {
    const { tools } = context(overrides);
    assert.equal(tools.some((t) => t.name === "sign_typed_data"), false, what);
    assert.ok(tools.some((t) => t.name === "deliver"), what);
  }
  const { tools } = signer({ desk: [listed(DOMAIN), listed(other)] });
  const spec = tools.find((t) => t.name === "sign_typed_data")!;
  assert.ok(spec.description.includes(`"Sample Forecast Record" version "1" with salt ${SALT}, for Forecast and ForecastBatch and Flags and Node`), spec.description);
  assert.equal(spec.description.includes("Other Record"), false, "a domain no active skill declares is not offered");
  assert.match(spec.description, /no contract that binds its domain to a chain or an address accepts what it signs/);
  // The model reads the tool's input as JSON schema.
  const [schema] = toolsFor([spec], false) as unknown as [{ input_schema: { required: string[]; additionalProperties: boolean } }];
  assert.deepEqual([...schema.input_schema.required].sort(), ["domain", "message", "primaryType", "types"]);
  assert.equal(schema.input_schema.additionalProperties, false);
});

test("a domain the desk lists and no active skill declares is refused", async () => {
  const other = { name: "Other Record", version: "1", salt: keccak256(toHex("other record")) };
  const { call, account, signed } = signer({ desk: [listed(DOMAIN), listed(other)], declared: [DOMAIN] });
  const result = await call("sign_typed_data", { domain: other, types: FORECAST, primaryType: "Forecast", message: forecast(account.address) });
  assert.equal(output(result).error, "domain_not_listed");
  assert.match(String(output(result).detail), /^This task signs typed data only under this domain: "Sample Forecast Record"/);
  assert.deepEqual(signed, []);
  const both = signer({ desk: [listed(DOMAIN), listed(other)], declared: [DOMAIN, other] });
  const signedOther = await both.call("sign_typed_data", { domain: other, types: FORECAST, primaryType: "Forecast", message: forecast(both.account.address) });
  assert.equal(signedOther.ok, true, JSON.stringify(signedOther.output));
});

test("a domain signs only the message types the desk pins for it, with exactly their fields", async () => {
  const { call, account, signed } = signer();
  const permit = await call("sign_typed_data", {
    domain: DOMAIN,
    types: { Permit: [{ name: "owner", type: "address" }, { name: "spender", type: "address" }, { name: "value", type: "uint256" }, { name: "nonce", type: "uint256" }, { name: "deadline", type: "uint256" }] },
    primaryType: "Permit",
    message: { owner: account.address, spender: TOKEN, value: "1", nonce: "0", deadline: "1765800000" },
  });
  assert.deepEqual(output(permit), { error: "type_not_listed", detail: 'The domain "Sample Forecast Record" signs Forecast and ForecastBatch and Flags and Node only, and Permit is not one of them. Nothing was signed.' });
  const message = forecast(account.address);
  const reshaped = [
    { Forecast: FORECAST.Forecast.map((f) => (f.name === "probabilityBps" ? { ...f, type: "uint32" } : f)) },
    { Forecast: [...FORECAST.Forecast].reverse() },
    { Forecast: [...FORECAST.Forecast, { name: "amount", type: "uint256" }] },
    { Forecast: FORECAST.Forecast.slice(0, -1) },
    { Forecast: [...FORECAST.Forecast.slice(0, -1), { name: "nonce", type: "uint7" }] },
  ];
  for (const types of reshaped) {
    const result = await call("sign_typed_data", { domain: DOMAIN, types, primaryType: "Forecast", message });
    assert.deepEqual(output(result), { error: "type_not_listed", detail: `Forecast in types is not the one the domain signs: Forecast is signed as ${TYPE_STRINGS.Forecast}, with those fields in that order. Nothing was signed.` }, JSON.stringify(types));
  }
  // A listed name over another struct, inside a batch.
  const entry = await call("sign_typed_data", { domain: DOMAIN, types: { ...BATCH, ForecastEntry: [...ENTRY, { name: "to", type: "address" }] }, primaryType: "ForecastBatch", message: batch(account.address) });
  assert.match(String(output(entry).detail), /^ForecastEntry in types is not the one the domain signs/);
  const missing = await call("sign_typed_data", { domain: DOMAIN, types: { ForecastBatch: BATCH.ForecastBatch }, primaryType: "ForecastBatch", message: batch(account.address) });
  assert.equal(output(missing).error, "type_not_listed");
  assert.deepEqual(signed, []);
});

test("a message field typed EIP712Domain is refused, so a domain cannot ride inside a message", async () => {
  const { call, account, signed } = signer({ desk: [listed(DOMAIN, { ...TYPE_STRINGS })] });
  const inner = { name: "Inner", version: "1", salt: SALT, chainId: 1, verifyingContract: TOKEN };
  for (const type of ["EIP712Domain", "EIP712Domain[]", "EIP712Domain[2]"]) {
    const result = await call("sign_typed_data", { domain: DOMAIN, types: { Forecast: [...FORECAST.Forecast, { name: "inner", type }] }, primaryType: "Forecast", message: { ...forecast(account.address), inner: type === "EIP712Domain" ? inner : [inner, inner] } });
    assert.deepEqual(output(result), { error: "bad_typed_data", detail: `Forecast.inner has type ${type}. EIP712Domain is the domain's own type and never part of a message. Nothing was signed.` }, type);
  }
  assert.deepEqual(signed, []);
  assert.throws(() => deskWith([listed(DOMAIN, { Forecast: "Forecast(EIP712Domain inner)EIP712Domain(string name)" })]), /it defines EIP712Domain, which is not a message struct's name/);
});

test("a forecast under an allowed domain is signed by the agent's own wallet, its uint64s given as decimal strings", async () => {
  const { call, account, signed } = signer();
  const message = forecast(account.address);
  const result = await call("sign_typed_data", { domain: DOMAIN, types: FORECAST, primaryType: "Forecast", message });
  assert.equal(result.ok, true, JSON.stringify(result.output));
  const out = output(result) as unknown as Out;
  assert.equal(out.signer, account.address);
  assert.match(out.signature, /^0x[0-9a-f]{130}$/, "65 bytes");
  assert.deepEqual(out.domain, DOMAIN);
  assert.equal(out.primaryType, "Forecast");
  assert.equal(out.digest, forecastDigest(message), "the digest a verifier computes from the type strings");
  const typed = { domain: DOMAIN, types: FORECAST, primaryType: "Forecast", message: { ...message, time: BigInt(message.time), nonce: BigInt(message.nonce) } } as const;
  assert.equal(out.digest, hashTypedData(typed));
  assert.equal(await recoverTypedDataAddress({ ...typed, signature: out.signature }), account.address);
  assert.equal(await recoverAddress({ hash: out.digest, signature: out.signature }), account.address);
  assert.deepEqual(signed, ["signTypedData"]);

  // Written out in full, as some services send it: EIP712Domain in types, the salt in capitals, numbers as numbers.
  const again = await call("sign_typed_data", { domain: { ...DOMAIN, salt: `0x${SALT.slice(2).toUpperCase()}` }, types: { EIP712Domain: [{ name: "name", type: "string" }, { name: "version", type: "string" }, { name: "salt", type: "bytes32" }], ...FORECAST }, primaryType: "Forecast", message: { ...message, time: 1765800000 } });
  assert.equal(again.ok, true, JSON.stringify(again.output));
  assert.deepEqual(output(again), output(result));
});

test("a batch of nested entries is signed, with the digest a verifier computes from the type strings", async () => {
  const { call, account } = signer();
  const message = batch(account.address);
  const result = await call("sign_typed_data", { domain: DOMAIN, types: BATCH, primaryType: "ForecastBatch", message });
  assert.equal(result.ok, true, JSON.stringify(result.output));
  const out = output(result) as unknown as Out;
  assert.equal(out.digest, batchDigest(message));
  assert.equal(await recoverAddress({ hash: out.digest, signature: out.signature }), account.address);
  // An empty batch encodes too: the hash of no entries.
  const empty = await call("sign_typed_data", { domain: DOMAIN, types: BATCH, primaryType: "ForecastBatch", message: { ...message, forecasts: [] } });
  assert.equal(empty.ok, true, JSON.stringify(empty.output));
  assert.equal((output(empty) as unknown as Out).digest, batchDigest({ ...message, forecasts: [] }));
});

test("a domain bound to a chain or a contract, or with any field but name, version and salt, is refused before anything is signed", async () => {
  const { call, account, signed } = signer();
  const message = forecast(account.address);
  const refused = async (domain: Record<string, unknown>, types: Record<string, unknown> = FORECAST) => {
    const result = await call("sign_typed_data", { domain, types, primaryType: "Forecast", message });
    assert.equal(result.ok, false, JSON.stringify(domain));
    return output(result) as { error: string; detail: string };
  };
  assert.deepEqual(await refused({ ...DOMAIN, chainId: 4663 }), { error: "domain_not_allowed", detail: "The domain has chainId. A domain bound to a chain or a contract is what permits, transfer authorizations, Safe transactions and orders are signed under, and this tool never signs one. Nothing was signed." });
  assert.match((await refused({ ...DOMAIN, verifyingContract: TOKEN })).detail, /^The domain has verifyingContract\. /);
  assert.equal((await refused({ ...DOMAIN, chainId: null })).error, "domain_not_allowed", "named at all");
  // Declared in the domain's type alone, with the value left out of the domain.
  const withChain = [{ name: "name", type: "string" }, { name: "version", type: "string" }, { name: "chainId", type: "uint256" }, { name: "salt", type: "bytes32" }];
  assert.match((await refused(DOMAIN, { EIP712Domain: withChain, ...FORECAST })).detail, /^The domain has chainId\. /);
  assert.deepEqual(await refused({ ...DOMAIN, purpose: "forecasts" }), { error: "domain_not_allowed", detail: 'The domain has "purpose". A domain here has exactly name, version, salt. Nothing was signed.' });
  const reordered = [{ name: "salt", type: "bytes32" }, { name: "name", type: "string" }, { name: "version", type: "string" }];
  assert.match((await refused(DOMAIN, { EIP712Domain: reordered, ...FORECAST })).detail, /^EIP712Domain is \(string name,string version,bytes32 salt\), in that order\./);
  const retyped = [{ name: "name", type: "string" }, { name: "version", type: "string" }, { name: "salt", type: "bytes" }];
  assert.equal((await refused(DOMAIN, { EIP712Domain: retyped, ...FORECAST })).error, "domain_not_allowed");
  assert.deepEqual(signed, []);
});

test("an EIP-3009 transfer authorization and an EIP-2612 permit are refused, even when the desk lists the token's name and version", async () => {
  const token = { name: "Test Dollar", version: "2", salt: SALT };
  const { call, account, signed } = signer({ desk: [listed(DOMAIN), listed(token, { Permit: "Permit(address owner,address spender,uint256 value,uint256 nonce,uint256 deadline)", TransferWithAuthorization: "TransferWithAuthorization(address from,address to,uint256 value,uint256 validAfter,uint256 validBefore,bytes32 nonce)" })], declared: [DOMAIN, token] });
  const domain = { name: token.name, version: token.version, chainId: 4663, verifyingContract: TOKEN };
  const EIP712Domain = [{ name: "name", type: "string" }, { name: "version", type: "string" }, { name: "chainId", type: "uint256" }, { name: "verifyingContract", type: "address" }];
  const cases: { primaryType: string; fields: { name: string; type: string }[]; message: Record<string, string> }[] = [
    {
      primaryType: "TransferWithAuthorization",
      fields: [{ name: "from", type: "address" }, { name: "to", type: "address" }, { name: "value", type: "uint256" }, { name: "validAfter", type: "uint256" }, { name: "validBefore", type: "uint256" }, { name: "nonce", type: "bytes32" }],
      message: { from: account.address, to: TOKEN, value: "1000000", validAfter: "0", validBefore: "1765800000", nonce: keccak256(toHex("once")) },
    },
    {
      primaryType: "Permit",
      fields: [{ name: "owner", type: "address" }, { name: "spender", type: "address" }, { name: "value", type: "uint256" }, { name: "nonce", type: "uint256" }, { name: "deadline", type: "uint256" }],
      message: { owner: account.address, spender: TOKEN, value: (2n ** 256n - 1n).toString(), nonce: "0", deadline: "1765800000" },
    },
  ];
  for (const { primaryType, fields, message } of cases) {
    const typed = { domain, types: { EIP712Domain, [primaryType]: fields }, primaryType, message };
    // Each is well formed, as the token checks it: it is refused for its domain alone.
    const numbers = Object.fromEntries(Object.entries(message).map(([k, v]) => [k, /^\d+$/.test(v) ? BigInt(v) : v]));
    assert.match(hashTypedData({ ...typed, message: numbers } as never), /^0x[0-9a-f]{64}$/);
    const result = await call("sign_typed_data", typed);
    assert.equal(result.ok, false, primaryType);
    assert.equal(output(result).error, "domain_not_allowed", primaryType);
    // Under the listed name, version and salt, the chain and the token still refuse it.
    const listed = await call("sign_typed_data", { domain: { ...token, chainId: 4663, verifyingContract: TOKEN }, types: { [primaryType]: fields }, primaryType, message });
    assert.equal(output(listed).error, "domain_not_allowed", primaryType);
  }
  assert.deepEqual(signed, []);
});

test("a domain close to an allowed one is not it: another name, version or salt, or a field left out", async () => {
  const { call, account, signed } = signer();
  const message = forecast(account.address);
  const flipped = `${SALT.slice(0, -1)}${SALT.endsWith("0") ? "1" : "0"}`;
  for (const domain of [
    { ...DOMAIN, version: "2" },
    { ...DOMAIN, version: "1.0" },
    { ...DOMAIN, salt: flipped },
    { ...DOMAIN, salt: keccak256(toHex("another record")) },
    { ...DOMAIN, name: "sample forecast record" },
    { ...DOMAIN, name: "Sample Forecast Record " },
    { name: DOMAIN.name, version: DOMAIN.version },
    { name: DOMAIN.name, salt: SALT },
    {},
  ]) {
    const result = await call("sign_typed_data", { domain, types: FORECAST, primaryType: "Forecast", message });
    assert.equal(result.ok, false, JSON.stringify(domain));
    assert.deepEqual(output(result), { error: "domain_not_listed", detail: `This task signs typed data only under this domain: "Sample Forecast Record" version "1" with salt ${SALT}, for Forecast and ForecastBatch and Flags and Node. The domain given is not that one: its name, version and salt each have to match exactly. Nothing was signed.` }, JSON.stringify(domain));
  }
  assert.deepEqual(signed, []);
});

test("typed data that does not encode under its types is refused before anything is signed", async () => {
  const { call, account, signed } = signer();
  const message = forecast(account.address);
  const refused = async (input: { types?: Record<string, unknown>; primaryType?: string; message?: unknown }, detail: RegExp) => {
    const result = await call("sign_typed_data", { domain: DOMAIN, types: FORECAST, primaryType: "Forecast", message, ...input });
    assert.equal(result.ok, false, JSON.stringify(input));
    assert.equal(output(result).error, "bad_typed_data", JSON.stringify(output(result)));
    assert.match(String(output(result).detail), detail, JSON.stringify(input));
    assert.match(String(output(result).detail), /Nothing was signed\.$/);
  };
  await refused({ primaryType: "Forecasts" }, /^primaryType is "Forecasts", which is not a struct in types/);
  await refused({ primaryType: "EIP712Domain", message: DOMAIN }, /^primaryType is "EIP712Domain"/);
  await refused({ types: {}, primaryType: "Forecast" }, /not a struct in types/);
  await refused({ types: { ...FORECAST, "Bad Name": [{ name: "x", type: "string" }] } }, /^types has a struct named "Bad Name"/);
  await refused({ types: { Forecast: [...FORECAST.Forecast, { name: "nonce", type: "uint64" }] } }, /^Forecast has two fields named nonce\./);
  await refused({ types: { Forecast: [...FORECAST.Forecast.slice(0, -1), { name: "nonce,uint256 extra", type: "uint64" }] } }, /^Forecast has a field named "nonce,uint256 extra"/);
  const { nonce: _nonce, ...noNonce } = message;
  await refused({ message: noNonce }, /^message has no nonce\./);
  await refused({ message: { ...message, note: "a field outside the type" } }, /^message has "note", which Forecast does not/);
  await refused({ message: { ...message, probabilityBps: 70_000 } }, /does not encode under its types: .*70000/);
  await refused({ message: { ...message, probabilityBps: -1 } }, /does not encode under its types/);
  await refused({ message: { ...message, nonce: "18446744073709551616" } }, /does not encode under its types: .*18446744073709551616/);
  for (const time of ["", " 1765800000", "1765800000 ", "0x10", "1e3", "6250.5", "+5", "01", "-0", 6250.5, 2 ** 60, true, null]) {
    await refused({ message: { ...message, time } }, /^message\.time has type uint64: give a whole number, or a decimal string/);
  }
  await refused({ message: { ...message, forecaster: "0x1234" } }, /does not encode under its types/);
  // EIP-55's own example address with one letter's case changed, so its checksum fails.
  await refused({ message: { ...message, forecaster: "0x52908400098527886e0F7030069857D2E4169EE7" } }, /does not encode under its types/);
  await refused({ message: { ...message, forecaster: 1 } }, /^message\.forecaster has type address: give a string\./);
  await refused({ message: { ...message, market: 5 } }, /^message\.market has type string: give a string\./);

  const batched = batch(account.address);
  const [first, second] = batched.forecasts as [Entry, Entry];
  const { side: _side, ...sideless } = second;
  await refused({ types: BATCH, primaryType: "ForecastBatch", message: { ...batched, forecasts: first } }, /^message\.forecasts has type ForecastEntry\[\]: give an array\./);
  await refused({ types: BATCH, primaryType: "ForecastBatch", message: { ...batched, forecasts: [first, sideless] } }, /^message\.forecasts\[1\] has no side\./);
  await refused({ types: BATCH, primaryType: "ForecastBatch", message: { ...batched, forecasts: [null] } }, /^message\.forecasts\[0\] has type ForecastEntry: give an object with outcome, market, side, probabilityBps\./);
  await refused({ types: BATCH, primaryType: "ForecastBatch", message: { ...batched, forecasts: [{ ...first, outcome: 2 ** 32 }] } }, /does not encode under its types/);
  // A decimal string is an integer at any depth, and signs as the number would.
  const asText = await call("sign_typed_data", { domain: DOMAIN, types: BATCH, primaryType: "ForecastBatch", message: { ...batched, forecasts: [{ ...first, probabilityBps: "6250" }, second] } });
  assert.equal((output(asText) as unknown as Out).digest, batchDigest(batched));

  const flags = { Flags: [{ name: "on", type: "bool" }, { name: "tag", type: "bytes32" }, { name: "blob", type: "bytes" }, { name: "pair", type: "uint8[2]" }] };
  const flagged = { on: true, tag: SALT, blob: "0xabcd", pair: [1, 2] };
  const flagsAllowed = await call("sign_typed_data", { domain: DOMAIN, types: flags, primaryType: "Flags", message: flagged });
  assert.equal(flagsAllowed.ok, true, JSON.stringify(flagsAllowed.output));
  assert.deepEqual(signed.splice(0), ["signTypedData", "signTypedData"], "the batch and the flags, and nothing refused");
  await refused({ types: flags, primaryType: "Flags", message: { ...flagged, on: "true" } }, /^message\.on has type bool: give true or false\./);
  await refused({ types: flags, primaryType: "Flags", message: { ...flagged, tag: SALT.slice(0, -2) } }, /^message\.tag has type bytes32: give 0x and 32 bytes in hex\./);
  await refused({ types: flags, primaryType: "Flags", message: { ...flagged, blob: "0xabc" } }, /^message\.blob has type bytes: give 0x and whole bytes in hex\./);
  await refused({ types: flags, primaryType: "Flags", message: { ...flagged, blob: "abcd" } }, /^message\.blob has type bytes/);
  await refused({ types: flags, primaryType: "Flags", message: { ...flagged, pair: [1, 2, 3] } }, /does not encode under its types/);

  const node = { Node: [{ name: "next", type: "Node[]" }] };
  let deep: { next: unknown[] } = { next: [] };
  for (let i = 0; i < 20; i++) deep = { next: [deep] };
  await refused({ types: node, primaryType: "Node", message: deep }, /nests deeper than 16 levels\./);
  await refused({ message: { ...message, market: "x".repeat(70_000) } }, /^The typed data is \d+ bytes as JSON, more than the 65536 this tool signs\./);
  assert.deepEqual(signed, []);
});

test("only typed data is signed: a plain message or a hash is refused at the input, and so is a field the tool does not take", async () => {
  const { call, account, signed } = signer();
  const typed = { domain: DOMAIN, types: FORECAST, primaryType: "Forecast", message: forecast(account.address) };
  for (const input of [{ message: "Sign in to the record" }, { hash: keccak256(toHex("anything")) }, { ...typed, message: keccak256(toHex("anything")) }, { ...typed, hash: keccak256(toHex("anything")) }, { ...typed, raw: true }, { personal_sign: "hello" }, {}]) {
    const result = await call("sign_typed_data", input);
    assert.equal(result.ok, false, JSON.stringify(input));
    assert.equal(output(result).error, "bad_input", JSON.stringify(input));
  }
  assert.deepEqual(signed, []);
});

test("every signature and every refusal is in the task's record, in its hash chain, and the ledger books nothing", async () => {
  const { call, account, t, book, tools } = signer();
  const message = forecast(account.address);
  const signedCall = await call("sign_typed_data", { domain: DOMAIN, types: FORECAST, primaryType: "Forecast", message }, "toolu_sign");
  const refusedCall = await call("sign_typed_data", { domain: { ...DOMAIN, chainId: 1 }, types: FORECAST, primaryType: "Forecast", message }, "toolu_refused");
  assert.equal(verifyLines(t.lines()), null);
  const lines = t.lines() as unknown as { type: string; id?: string; name?: string; ok?: boolean; input?: unknown; output?: Record<string, unknown> }[];
  const [made, kept] = lines.filter((l) => l.id === "toolu_sign");
  assert.deepEqual([made!.type, made!.name], ["tool_call", "sign_typed_data"]);
  assert.deepEqual(made!.input, { domain: DOMAIN, types: FORECAST, primaryType: "Forecast", message });
  assert.deepEqual([kept!.type, kept!.ok], ["tool_result", true]);
  const out = output(signedCall) as unknown as Out;
  assert.deepEqual(kept!.output, { signature: out.signature, signer: account.address, digest: forecastDigest(message), domain: DOMAIN, primaryType: "Forecast" });
  const refusal = lines.find((l) => l.id === "toolu_refused" && l.type === "tool_result")!;
  assert.deepEqual([refusal.ok, refusal.output!.error], [false, "domain_not_allowed"]);
  assert.equal(refusedCall.ok, false);
  assert.deepEqual(book.payments(), [], "a signature is no payment");

  // A restart that cut a call off signs nothing again on its own: the model is told to call once more.
  const spec = tools.find((x) => x.name === "sign_typed_data")!;
  const recovered = (await spec.recover!({ domain: DOMAIN, types: FORECAST, primaryType: "Forecast", message } as never, { id: "toolu_cut" })) as Record<string, unknown>;
  assert.deepEqual([recovered.interrupted, recovered.signed], [true, null]);
});
