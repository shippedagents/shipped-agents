import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { authenticate, authorize, AuthError, checkMac, CODE_HOSTS, hostRefusal, loadRunnerKeys, mac, newRunnerKeys, NonceCache, openSecrets, parseRunnerKeys, parseRunnerSecret, proofNames, reachable, sealSecrets } from "../src/runner/wire.ts";

const runner = () => {
  const { signPem, sealPem } = newRunnerKeys();
  return loadRunnerKeys(signPem, sealPem);
};

test("a runner's request verifies only under its pinned key, once, and within the clock's window", () => {
  const me = runner();
  const other = runner();
  const keys = parseRunnerKeys(`${me.pinned},${other.pinned}`);
  const body = Buffer.from('{"version":"1"}');
  const now = 1_800_000_000;
  const { header, nonce } = authorize({ key: me.sign, id: me.id, method: "post", path: "/v1/runner/beat", body, now });
  const seen = new NonceCache();
  const ok = authenticate(header, { keys, method: "POST", path: "/v1/runner/beat", body, now: now + 30, seen });
  assert.equal(ok.runner.id, me.id);
  assert.equal(ok.nonce, nonce);
  assert.throws(() => authenticate(header, { keys, method: "POST", path: "/v1/runner/beat", body, now, seen }), /already used/);
  assert.throws(() => authenticate(header, { keys, method: "POST", path: "/v1/runner/beat", body, now: now + 61, seen: new NonceCache() }), /too far/);
  assert.throws(() => authenticate(header, { keys, method: "POST", path: "/v1/runner/beat?x=1", body, now, seen: new NonceCache() }), /does not verify/);
  assert.throws(() => authenticate(header, { keys, method: "POST", path: "/v1/runner/beat", body: Buffer.from("{}"), now, seen: new NonceCache() }), /does not verify/);
  assert.throws(() => authenticate(header, { keys: parseRunnerKeys(other.pinned), method: "POST", path: "/v1/runner/beat", body, now, seen: new NonceCache() }), /does not pin/);
  assert.throws(() => authenticate(undefined, { keys, method: "GET", path: "/", now, seen }), AuthError);
});

test("the desk's MAC binds the status, the request's nonce and the body", () => {
  const secret = parseRunnerSecret(randomBytes(32).toString("hex"));
  const body = Buffer.from('{"opens":[],"destroys":[]}');
  const header = mac({ secret, status: 200, nonce: "a".repeat(32), body, now: 100 });
  checkMac(header, { secret, status: 200, nonce: "a".repeat(32), body, now: 120 });
  assert.throws(() => checkMac(header, { secret, status: 204, nonce: "a".repeat(32), body, now: 120 }), /not the desk's/);
  assert.throws(() => checkMac(header, { secret, status: 200, nonce: "b".repeat(32), body, now: 120 }), /not the desk's/);
  assert.throws(() => checkMac(header, { secret, status: 200, nonce: "a".repeat(32), body: Buffer.from("{}"), now: 120 }), /not the desk's/);
  assert.throws(() => checkMac(header, { secret: randomBytes(32), status: 200, nonce: "a".repeat(32), body, now: 120 }), /not the desk's/);
  assert.throws(() => checkMac(null, { secret, status: 200, nonce: "a".repeat(32), body, now: 120 }), /without/);
  assert.throws(() => parseRunnerSecret("00"), /32 bytes/);
});

test("the MAC and the runner's signature cover a stream's offset and end", () => {
  const secret = randomBytes(32);
  const nonce = "e".repeat(32);
  const body = Buffer.from("frames");
  const header = mac({ secret, status: 200, nonce, body, stream: { offset: "10", end: "16" }, now: 100 });
  checkMac(header, { secret, status: 200, nonce, body, stream: { offset: "10", end: "16" }, now: 100 });
  assert.throws(() => checkMac(header, { secret, status: 200, nonce, body, stream: { offset: "10" }, now: 100 }), /not the desk's/);
  assert.throws(() => checkMac(header, { secret, status: 200, nonce, body, stream: { offset: "0", end: "16" }, now: 100 }), /not the desk's/);
  const me = runner();
  const keys = parseRunnerKeys(me.pinned);
  const path = "/v1/runner/rooms/" + "c".repeat(32) + "/up?offset=10";
  const { header: auth } = authorize({ key: me.sign, id: me.id, method: "POST", path, body, end: "16", now: 100 });
  authenticate(auth, { keys, method: "POST", path, body, end: "16", now: 100, seen: new NonceCache() });
  assert.throws(() => authenticate(auth, { keys, method: "POST", path, body, now: 100, seen: new NonceCache() }), /does not verify/);
});

test("secrets sealed for one workroom open only with the runner's key and that workroom's id", () => {
  const me = runner();
  const [pinned] = parseRunnerKeys(me.pinned);
  const room = "c".repeat(32);
  const sealed = sealSecrets(pinned!.seal, room, { DEPLOYER_KEY: "0x" + "11".repeat(32) });
  assert.deepEqual(openSecrets(me.seal, room, sealed), { DEPLOYER_KEY: "0x" + "11".repeat(32) });
  assert.throws(() => openSecrets(me.seal, "d".repeat(32), sealed));
  assert.throws(() => openSecrets(runner().seal, room, sealed));
});

test("a hire's hosts are public names, and the code hosts always come with them", () => {
  assert.equal(hostRefusal("app.example.com"), null);
  for (const bad of ["127.0.0.1", "localhost", "printer.local", "x.internal", "App.Example.com", "nodot", "a..b.com", "site.test", "[::1]"]) assert.notEqual(hostRefusal(bad), null, bad);
  const all = reachable({ sites: ["app.example.com"], hosts: ["github.com", "rpc.example.org"] });
  assert.equal(all.filter((h) => h === "github.com").length, 1);
  for (const h of CODE_HOSTS) assert.ok(all.includes(h));
  assert.equal(proofNames("# owners\n 0xABCDEF0123456789abcdef0123456789ABCDEF01 \n", "0xabcdef0123456789abcdef0123456789abcdef01"), true);
  assert.equal(proofNames("0xabcdef0123456789abcdef0123456789abcdef0", "0xabcdef0123456789abcdef0123456789abcdef01"), false);
});

test("SA_RUNNER_KEYS refuses a malformed or repeated entry", () => {
  const me = runner();
  assert.throws(() => parseRunnerKeys(""), /No runner is pinned/);
  assert.throws(() => parseRunnerKeys("abc"), /entries/);
  assert.throws(() => parseRunnerKeys(`${me.pinned},${me.pinned}`), /twice/);
});
