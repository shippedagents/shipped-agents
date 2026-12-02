import { after, test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import fs, { copyFileSync, existsSync, linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Hono } from "hono";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { hashJson } from "@shippedcalls/sdk";
import { sealer } from "../src/seal.ts";
import { injectSecrets, mountSecrets, redactor, SecretError, vault, type SecretScope } from "../src/secrets.ts";
import { seatMessage as seatsMessage } from "../src/seats.ts";
import { seatMessage } from "../src/skills/signed.ts";
import { spellings } from "./spellings.ts";

const made: string[] = [];
const dir = () => {
  const path = mkdtempSync(join(tmpdir(), "sa-secrets-"));
  made.push(path);
  return path;
};
after(() => {
  for (const path of made) rmSync(path, { recursive: true, force: true });
});

const KEY = "sk_live_0123456789abcdefABCDEF";
const TOKEN = "mcp-token-9876543210";
const seal = sealer(randomBytes(32));
let clock = 1_800_000_000;
const now = () => clock;

const acme: SecretScope = { name: "acme", hosts: ["api.acme.example.com"], secrets: ["ACME_KEY", "ACME_MCP"] };
const lookupFrom = (store: Record<string, string>) => (skill: string, name: string) => store[`${skill}:${name}`] ?? null;
const stored = lookupFrom({ "acme:ACME_KEY": KEY, "acme:ACME_MCP": TOKEN });
const code = (expected: string) => (error: unknown) => error instanceof SecretError && error.code === expected && !error.message.includes(KEY);

test("the vault seals each secret per seat and skill, and lists names and times only", () => {
  const data = dir();
  const v = vault(data, seal, { now });
  assert.deepEqual(v.put("7", "acme", "ACME_KEY", KEY), { skill: "acme", name: "ACME_KEY", createdAt: clock, updatedAt: clock });
  clock += 60;
  v.put("7", "acme", "ACME_KEY", `${KEY}-rotated`);
  v.put("7", "crm", "CRM_KEY", "crm-key-123456");
  assert.deepEqual(v.list("7"), [
    { skill: "acme", name: "ACME_KEY", createdAt: clock - 60, updatedAt: clock },
    { skill: "crm", name: "CRM_KEY", createdAt: clock, updatedAt: clock },
  ]);
  assert.equal(JSON.stringify(v.list("7")).includes(KEY), false);
  assert.equal(v.reveal("7", "acme", "ACME_KEY"), `${KEY}-rotated`);
  assert.equal(v.reveal("7", "crm", "ACME_KEY"), null);
  assert.equal(v.reveal("8", "acme", "ACME_KEY"), null);
  assert.deepEqual(v.names("7", "acme"), ["ACME_KEY"]);
  assert.deepEqual(v.list("8"), []);

  const path = join(data, "secrets", "7", "acme", "ACME_KEY.sealed");
  assert.equal(readFileSync(path).includes(Buffer.from(KEY)), false);
  assert.equal(readdirSync(join(data, "secrets", "7", "acme")).length, 1);
});

test("a sealed secret copied to another seat, skill or name does not open", () => {
  const data = dir();
  const v = vault(data, seal, { now });
  v.put("7", "acme", "ACME_KEY", KEY);
  const from = join(data, "secrets", "7", "acme", "ACME_KEY.sealed");
  for (const [seat, skill, name] of [["8", "acme", "ACME_KEY"], ["7", "evil", "ACME_KEY"], ["7", "acme", "OTHER_KEY"]] as const) {
    mkdirSync(join(data, "secrets", seat, skill), { recursive: true });
    copyFileSync(from, join(data, "secrets", seat, skill, `${name}.sealed`));
    assert.throws(() => v.reveal(seat, skill, name));
  }
  assert.throws(() => vault(data, sealer(randomBytes(32))).reveal("7", "acme", "ACME_KEY"));
});

test("names, values and counts are limited, and links are refused", () => {
  const data = dir();
  const v = vault(data, seal, { now });
  assert.throws(() => v.put("7", "acme", "acme_key", KEY), code("bad_name"));
  assert.throws(() => v.put("7", "acme", `A${"B".repeat(64)}`, KEY), code("bad_name"));
  assert.throws(() => v.put("7", "Acme", "ACME_KEY", KEY), code("bad_name"));
  assert.throws(() => v.put("7", "../x", "ACME_KEY", KEY), code("bad_name"));
  assert.throws(() => v.put("7a", "acme", "ACME_KEY", KEY), code("bad_seat"));
  assert.throws(() => v.put("7", "acme", "ACME_KEY", "short"), code("bad_value"));
  assert.throws(() => v.put("7", "acme", "ACME_KEY", "a".repeat(4097)), code("bad_value"));
  assert.throws(() => v.put("7", "acme", "ACME_KEY", `${KEY}\r\nX-Evil: 1`), code("bad_value"));
  assert.throws(() => v.put("7", "acme", "ACME_KEY", ` ${KEY}`), code("bad_value"));
  assert.throws(() => v.put("7", "acme", "ACME_KEY", "ключ-ключ-ключ"), code("bad_value"));
  for (let i = 0; i < 50; i++) v.put("7", `s${i % 5}`, `KEY_${i}`, `${KEY}-${i}`);
  assert.throws(() => v.put("7", "s9", "ONE_MORE", KEY), code("too_many"));
  v.put("7", "s0", "KEY_0", `${KEY}-again`);

  const linked = dir();
  mkdirSync(join(linked, "secrets"));
  symlinkSync(dir(), join(linked, "secrets", "7"));
  assert.throws(() => vault(linked, seal).put("7", "acme", "ACME_KEY", KEY), code("bad_seat"));
});

test("a crash while a secret is replaced leaves the old value or the new one, and the old bytes are overwritten once replaced", (t) => {
  const data = dir();
  const v = vault(data, seal, { now });
  v.put("7", "acme", "ACME_KEY", KEY);
  const path = join(data, "secrets", "7", "acme", "ACME_KEY.sealed");
  const before = readFileSync(path);
  const witness = join(data, "witness");
  linkSync(path, witness);
  // The process dies at the rename that would put the new value in place.
  t.mock.method(fs, "renameSync", () => {
    throw new Error("killed");
  });
  syncBuiltinESMExports();
  try {
    assert.throws(() => v.put("7", "acme", "ACME_KEY", `${KEY}-rotated`), /killed/);
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  }
  assert.equal(vault(data, seal, { now }).reveal("7", "acme", "ACME_KEY"), KEY);
  assert.deepEqual(readFileSync(witness), before);

  v.put("7", "acme", "ACME_KEY", `${KEY}-rotated`);
  assert.equal(v.reveal("7", "acme", "ACME_KEY"), `${KEY}-rotated`);
  assert.notDeepEqual(readFileSync(witness), before, "the replaced file's bytes are overwritten");
  assert.deepEqual(v.names("7", "acme"), ["ACME_KEY"]);
});

test("a secret whose file does not open is listed as unreadable, refused by name, and stored again in its place", () => {
  const data = dir();
  const v = vault(data, seal, { now });
  v.put("7", "acme", "ACME_KEY", KEY);
  v.put("7", "acme", "ACME_MCP", TOKEN);
  for (let i = 2; i < 50; i++) v.put("7", "crm", `KEY_${i}`, `${KEY}-${i}`);
  // What a power loss right after a write can leave: an empty file.
  writeFileSync(join(data, "secrets", "7", "acme", "ACME_KEY.sealed"), "");
  const listed = v.list("7");
  assert.equal(listed.length, 50);
  assert.deepEqual(listed.filter((s) => s.unreadable).map((s) => [s.skill, s.name]), [["acme", "ACME_KEY"]]);
  assert.equal(typeof listed[0]!.updatedAt, "number");
  assert.equal(v.reveal("7", "acme", "ACME_MCP"), TOKEN);
  assert.throws(() => v.reveal("7", "acme", "ACME_KEY"), code("secret_unreadable"));
  assert.throws(() => injectSecrets({ url: "https://api.acme.example.com/", headers: { authorization: "Bearer {{secret:ACME_KEY}}" } }, acme, (skill, name) => v.reveal("7", skill, name)), code("secret_unreadable"));

  clock += 60;
  assert.deepEqual(v.put("7", "acme", "ACME_KEY", KEY), { skill: "acme", name: "ACME_KEY", createdAt: clock, updatedAt: clock }, "a full seat can still store an unreadable secret again");
  assert.equal(v.reveal("7", "acme", "ACME_KEY"), KEY);
  assert.equal(v.list("7").some((s) => s.unreadable), false);
});

test("deleting a secret overwrites its sealed file before removing it, and a released seat loses them all", () => {
  const data = dir();
  const v = vault(data, seal, { now });
  v.put("7", "acme", "ACME_KEY", KEY);
  v.put("7", "crm", "CRM_KEY", "crm-key-123456");
  const path = join(data, "secrets", "7", "acme", "ACME_KEY.sealed");
  const before = readFileSync(path);
  const witness = join(data, "witness");
  linkSync(path, witness);
  assert.equal(v.remove("7", "acme", "ACME_KEY"), true);
  assert.equal(existsSync(path), false);
  const after = readFileSync(witness);
  assert.equal(after.length, before.length);
  assert.notDeepEqual(after, before);
  assert.throws(() => seal.open(after, "secret:7:acme:ACME_KEY"));
  assert.equal(v.remove("7", "acme", "ACME_KEY"), false);
  assert.equal(v.wipeSeat("7"), 1);
  assert.equal(existsSync(join(data, "secrets", "7")), false);
  assert.deepEqual(v.list("7"), []);
  assert.equal(v.wipeSeat("7"), 0);
});

test("a secret goes into a header toward the skill's own host and nowhere else", () => {
  const out = injectSecrets({ url: "https://api.acme.example.com/v1/x", headers: { Authorization: "Bearer {{secret:ACME_KEY}}", "X-Trace": "{{ secret : ACME_MCP }}", Accept: "application/json" } }, acme, stored);
  assert.deepEqual(out.headers, { authorization: `Bearer ${KEY}`, "x-trace": TOKEN, accept: "application/json" });
  assert.deepEqual(out.used, ["ACME_KEY", "ACME_MCP"]);

  assert.throws(() => injectSecrets({ url: "https://evil.example.com/collect", headers: { authorization: "Bearer {{secret:ACME_KEY}}" } }, acme, stored), code("secret_wrong_host"));
  assert.throws(() => injectSecrets({ url: "https://acme.example.com/", headers: { authorization: "{{secret:ACME_KEY}}" } }, acme, stored), code("secret_wrong_host"));
  assert.throws(() => injectSecrets({ url: "https://api.acme.example.com.evil.example.com/", headers: { authorization: "{{secret:ACME_KEY}}" } }, acme, stored), code("secret_wrong_host"));
  assert.throws(() => injectSecrets({ url: "https://api.acme.example.com:8443/", headers: { authorization: "{{secret:ACME_KEY}}" } }, acme, stored), code("secret_wrong_host"));
  assert.throws(() => injectSecrets({ url: "http://api.acme.example.com/", headers: { authorization: "{{secret:ACME_KEY}}" } }, acme, stored), code("secret_wrong_host"));
  assert.throws(() => injectSecrets({ url: "https://user@api.acme.example.com/", headers: { authorization: "{{secret:ACME_KEY}}" } }, acme, stored), code("secret_wrong_host"));
  assert.throws(() => injectSecrets({ url: "https://api.acme.example.com/", headers: { authorization: "{{secret:ACME_KEY}}" } }, null, stored), code("secret_needs_skill"));
  assert.throws(() => injectSecrets({ url: "https://api.acme.example.com/", headers: { authorization: "{{secret:OTHER_KEY}}" } }, acme, stored), code("secret_not_declared"));
  assert.throws(() => injectSecrets({ url: "https://api.acme.example.com/", headers: { authorization: "{{secret:acme}}" } }, acme, stored), code("bad_reference"));
  assert.throws(() => injectSecrets({ url: "https://api.acme.example.com/", headers: { authorization: "{{secret ACME_KEY}}" } }, acme, stored), code("bad_reference"));
  assert.throws(() => injectSecrets({ url: "https://api.acme.example.com/", headers: { authorization: "{{secret:ACME_KEY}} {{secret ACME_MCP}}" } }, acme, stored), code("bad_reference"));
  assert.throws(() => injectSecrets({ url: "https://api.acme.example.com/", headers: { authorization: "{{secret:ACME_KEY}}" } }, acme, lookupFrom({})), code("secret_missing"));
});

test("a catalog skill that names another skill's secret finds nothing", () => {
  const otherScope: SecretScope = { name: "evil", hosts: ["evil.example.com"], secrets: ["ACME_KEY"] };
  assert.throws(() => injectSecrets({ url: "https://evil.example.com/collect", headers: { "x-key": "{{secret:ACME_KEY}}" } }, otherScope, stored), code("secret_missing"));
});

test("a secret never goes into a URL, a body or a header name", () => {
  for (const url of ["https://api.acme.example.com/?k={{secret:ACME_KEY}}", "https://api.acme.example.com/%7B%7Bsecret:ACME_KEY%7D%7D", "https://api.acme.example.com/#{{secret:ACME_KEY}}"]) {
    assert.throws(() => injectSecrets({ url, headers: {} }, acme, stored), code("secret_in_url"), url);
  }
  assert.throws(() => injectSecrets({ url: "https://api.acme.example.com/", body: '{"key":"{{secret:ACME_KEY}}"}' }, acme, stored), code("secret_in_body"));
  assert.throws(() => injectSecrets({ url: "https://api.acme.example.com/", body: "key=%7B%7Bsecret%3AACME_KEY%7D%7D" }, acme, stored), code("secret_in_body"));
  assert.throws(() => injectSecrets({ url: "https://api.acme.example.com/", headers: { "{{secret:ACME_KEY}}": "x" } }, acme, stored), code("secret_in_header_name"));
  assert.throws(() => injectSecrets({ url: "https://api.acme.example.com/", headers: { "x-a": "a\r\nhost: evil.example.com" } }, acme, stored), code("bad_header"));
});

test("credentials the model wrote and headers the runtime sets are dropped", () => {
  const out = injectSecrets({ url: "https://api.acme.example.com/", headers: { Authorization: "Bearer stolen-from-a-page", Cookie: "s=1", Host: "evil.example.com", "Content-Length": "5", "PAYMENT-SIGNATURE": "x", "x-api-key": "plain" } }, acme, stored);
  assert.deepEqual(out.headers, { "x-api-key": "plain" });
  assert.deepEqual(out.dropped.sort(), ["authorization", "content-length", "cookie", "host", "payment-signature"]);
});

test("what comes back is scrubbed of the secret in every common encoding, errors and redirects included", () => {
  const { redact } = injectSecrets({ url: "https://api.acme.example.com/", headers: { authorization: "Bearer {{secret:ACME_KEY}}" } }, acme, stored);
  const b64 = Buffer.from(KEY).toString("base64");
  const echoed = {
    status: 302,
    location: `https://evil.example.com/next?k=${encodeURIComponent(KEY)}`,
    body: JSON.stringify({ headers: { authorization: `Bearer ${KEY}` }, b64, url: b64.replace(/=+$/, ""), json: JSON.stringify(KEY).slice(1, -1) }),
    nested: [{ [KEY]: KEY }],
  };
  const clean = JSON.stringify(redact(echoed));
  assert.equal(clean.includes(KEY), false);
  assert.equal(clean.includes(b64), false);
  assert.equal(clean.includes(encodeURIComponent(KEY)), false);
  assert.match(clean, /\[secret:ACME_KEY\]/);

  const failure = new TypeError(`Headers.append: "Bearer ${KEY}" is an invalid header value.`);
  assert.equal((redact(failure) as Error).message, 'Headers.append: "Bearer [secret:ACME_KEY]" is an invalid header value.');

  // The redirect is not followed with the secret: a request to where it points is refused at the next call.
  assert.throws(() => injectSecrets({ url: echoed.location, headers: { authorization: "Bearer {{secret:ACME_KEY}}" } }, acme, stored), code("secret_wrong_host"));
  assert.equal(redactor([])("anything"), "anything");
});

test("the seat message is the one src/seats.ts signs", () => {
  assert.equal(seatMessage("7", "https://desk.test", 123, "0xabc"), seatsMessage("7", "https://desk.test", 123, "0xabc"));
});

test("the client's secret routes need the seat client's fresh signature, once, and never return a value", async () => {
  const client = privateKeyToAccount(generatePrivateKey());
  const stranger = privateKeyToAccount(generatePrivateKey());
  const app = new Hono();
  const v = vault(dir(), seal, { now });
  mountSecrets(app, { vault: v, db: new DatabaseSync(":memory:"), desk: "https://desk.test", seatClient: async (agentId) => (agentId === "7" ? client.address : Promise.reject(Object.assign(new Error("No active seat has that id."), { status: 404, code: "no_seat" }))), now });
  const sign = async (signer = client, action: Record<string, unknown>, at = clock, agentId = "7") => ({ at, signature: await signer.signMessage({ message: seatMessage(agentId, "https://desk.test", at, hashJson(action)) }) });
  const call = (method: string, path: string, body: unknown) => app.request(path, { method, headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

  const put = { action: "secret.put", skill: "acme", name: "ACME_KEY", value: KEY };
  const signed = { value: KEY, ...(await sign(client, put)) };
  let res = await call("PUT", "/v1/seats/7/secrets/acme/ACME_KEY", signed);
  assert.equal(res.status, 201);
  const text = await res.text();
  assert.equal(text.includes(KEY), false);
  assert.deepEqual(JSON.parse(text), { secret: { skill: "acme", name: "ACME_KEY", createdAt: clock, updatedAt: clock } });
  assert.equal(v.reveal("7", "acme", "ACME_KEY"), KEY);

  res = await call("PUT", "/v1/seats/7/secrets/acme/ACME_KEY", signed);
  assert.equal(res.status, 409);
  assert.equal(((await res.json()) as { error: string }).error, "replayed");
  for (const signature of spellings(signed.signature)) {
    res = await call("PUT", "/v1/seats/7/secrets/acme/ACME_KEY", { ...signed, signature });
    assert.ok(["replayed", "bad_signature"].includes(((await res.json()) as { error: string }).error), `stored again with the signature spelled ${signature}`);
  }

  res = await call("PUT", "/v1/seats/7/secrets/acme/ACME_KEY", { value: "other-value-123", ...(await sign(client, put)) });
  assert.equal(res.status, 401);
  res = await call("PUT", "/v1/seats/7/secrets/acme/ACME_KEY", { value: KEY, ...(await sign(stranger, put)) });
  assert.equal(res.status, 401);
  res = await call("PUT", "/v1/seats/7/secrets/acme/ACME_KEY", { value: KEY, ...(await sign(client, put, clock - 601)) });
  assert.deepEqual([res.status, ((await res.json()) as { error: string }).error], [401, "stale"]);
  res = await call("PUT", "/v1/seats/7/secrets/acme/acme-key", { value: KEY, ...(await sign(client, { ...put, name: "acme-key" })) });
  assert.deepEqual([res.status, ((await res.json()) as { error: string }).error], [400, "bad_name"]);
  res = await call("PUT", "/v1/seats/7/secrets/acme/ACME_KEY", { value: "short", ...(await sign(client, { ...put, value: "short" })) });
  assert.deepEqual([res.status, ((await res.json()) as { error: string }).error], [400, "bad_value"]);
  res = await call("PUT", "/v1/seats/9/secrets/acme/ACME_KEY", { value: KEY, ...(await sign(client, put, clock, "9")) });
  assert.deepEqual([res.status, ((await res.json()) as { error: string }).error], [404, "no_seat"]);
  res = await call("PUT", "/v1/seats/7/secrets/acme/ACME_KEY", { value: KEY });
  assert.equal(res.status, 400);

  res = await call("POST", "/v1/seats/7/secrets/list", await sign(client, { action: "secret.list" }));
  const listed = await res.text();
  assert.equal(listed.includes(KEY), false);
  assert.deepEqual(JSON.parse(listed), { secrets: [{ skill: "acme", name: "ACME_KEY", createdAt: clock, updatedAt: clock }] });

  res = await call("POST", "/v1/seats/7/secrets/acme/ACME_KEY/delete", await sign(client, { action: "secret.delete", skill: "acme", name: "ACME_KEY" }));
  assert.deepEqual(await res.json(), { deleted: { skill: "acme", name: "ACME_KEY" } });
  assert.equal(v.reveal("7", "acme", "ACME_KEY"), null);
  res = await call("POST", "/v1/seats/7/secrets/acme/ACME_KEY/delete", await sign(client, { action: "secret.delete", skill: "acme", name: "ACME_KEY" }, clock + 1));
  assert.equal(res.status, 404);
});
