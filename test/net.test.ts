import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:https";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { fetchDocument, guard, NetError, refusal, type GuardOptions } from "../src/net.ts";

let server: Server;
let port: number;
let cert: string;
const seen: { path: string; host: string | undefined }[] = [];
const routes = new Map<string, (req: IncomingMessage, res: ServerResponse) => void>();
let written = 0;
let closedAt = 0;

before(async () => {
  const dir = mkdtempSync(join(tmpdir(), "sa-net-"));
  execFileSync("openssl", ["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes", "-keyout", join(dir, "k.pem"), "-out", join(dir, "c.pem"), "-days", "1", "-subj", "/CN=api.test", "-addext", "subjectAltName=DNS:api.test,DNS:rebind.test"], { stdio: "ignore" });
  cert = readFileSync(join(dir, "c.pem"), "utf8");
  const key = readFileSync(join(dir, "k.pem"), "utf8");
  rmSync(dir, { recursive: true, force: true });
  server = createServer({ key, cert }, (req, res) => {
    seen.push({ path: req.url ?? "", host: req.headers.host });
    const route = routes.get(new URL(req.url ?? "/", "https://x").pathname);
    if (route) return route(req, res);
    res.writeHead(200, { "content-type": "text/plain" }).end("hello");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  port = (server.address() as AddressInfo).port;

  routes.set("/redirect", (_req, res) => res.writeHead(302, { location: "https://169.254.169.254/latest/meta-data/" }).end());
  routes.set("/endless", (req, res) => {
    res.writeHead(200, { "content-type": "application/octet-stream" });
    const chunk = Buffer.alloc(16 * 1024, 7);
    const pump = () => {
      while (!res.destroyed && res.write(chunk)) written += chunk.length;
      if (!res.destroyed) res.once("drain", pump);
    };
    req.socket.once("close", () => (closedAt = Date.now()));
    pump();
  });
  routes.set("/bomb", (_req, res) => res.writeHead(200, { "content-encoding": "gzip" }).end(gzipSync(Buffer.alloc(50 * 1024 * 1024))));
  routes.set("/stall", (_req, res) => {
    res.writeHead(200);
    res.write("a");
  });
  routes.set("/drip", (_req, res) => {
    res.writeHead(200);
    const timer = setInterval(() => (res.destroyed ? clearInterval(timer) : res.write("x")), 40);
  });
  routes.set("/echo", (req, res) => {
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", () => res.writeHead(201, { "content-type": "application/json" }).end(JSON.stringify({ method: req.method, body, header: req.headers["x-test"] })));
  });
});

after(() => {
  server.closeAllConnections();
  server.close();
});

const loopback = (extra: GuardOptions = {}) => {
  const lookups: string[] = [];
  const net = guard({ resolve: async (host) => (lookups.push(host), [{ address: "127.0.0.1", family: 4 }]), allow: (a) => a === "127.0.0.1", ca: cert, ...extra });
  return { net, lookups, url: (path: string, host = "api.test") => `https://${host}:${port}${path}` };
};

const code = (expected: string) => (error: unknown) => error instanceof NetError && error.code === expected;

test("private, loopback, link-local, CGNAT, multicast, unspecified, mapped and metadata addresses are refused", () => {
  for (const address of ["127.0.0.1", "127.8.8.8", "10.1.2.3", "172.16.0.1", "172.31.255.255", "192.168.1.1", "169.254.169.254", "169.254.170.2", "100.64.0.1", "100.100.100.200", "0.0.0.0", "224.0.0.251", "239.1.1.1", "255.255.255.255", "198.18.0.1", "192.0.2.10", "::", "::1", "::ffff:127.0.0.1", "::ffff:8.8.8.8", "64:ff9b::7f00:1", "2002:7f00:1::", "2001:0:4136:e378::1", "fd00:ec2::254", "fc00::1", "fe80::1", "ff02::1", "2001:db8::1"]) {
    assert.ok(refusal(address), `${address} should be refused`);
  }
  for (const address of ["93.184.216.34", "1.1.1.1", "8.8.8.8", "172.32.0.1", "100.128.0.1", "2606:4700:4700::1111", "2a00:1450:4001::200e"]) {
    assert.equal(refusal(address), null, `${address} should be allowed`);
  }
});

test("every IPv6 form that carries an IPv4 address is refused: mapped, compatible, translated, NAT64, 6to4 and Teredo", async () => {
  const forms = ["::ffff:127.0.0.1", "::ffff:7f00:1", "::127.0.0.1", "::ffff:0:127.0.0.1", "::ffff:0:7f00:1", "0:0:0:0:ffff:0:a9fe:a9fe", "::ffff:0:8.8.8.8", "64:ff9b::a9fe:a9fe", "64:ff9b:1::a00:1", "2002:a9fe:a9fe::1", "2001:0:4136:e378:8000:63bf:3fff:fdd2"];
  for (const address of forms) assert.ok(refusal(address), `${address} should be refused`);
  assert.equal(refusal("::ffff:1:7f00:1"), null, "only the translated prefix itself is special");
  const net = guard({ resolve: async () => [{ address: "::ffff:0:a9fe:a9fe", family: 6 }] });
  await assert.rejects(net.fetch("https://rebind.example.com/"), code("blocked_address"));
  await assert.rejects(net.fetch("https://[::ffff:0:7f00:1]/"), code("blocked_address"));
});

test("internal host names and literal private addresses are refused before any lookup", async () => {
  const lookups: string[] = [];
  const net = guard({ resolve: async (host) => (lookups.push(host), [{ address: "93.184.216.34", family: 4 }]) });
  for (const url of ["https://localhost/", "https://api.localhost/", "https://metadata.google.internal/computeMetadata/v1/", "https://printer.local/", "https://intranet/", "https://router.home.arpa/"]) {
    await assert.rejects(net.fetch(url), code("blocked_host"), url);
  }
  for (const url of ["https://127.0.0.1/", "https://[::1]/", "https://2130706433/", "https://0x7f000001/", "https://[::ffff:169.254.169.254]/", "https://169.254.169.254/latest/meta-data/"]) {
    await assert.rejects(net.fetch(url), code("blocked_address"), url);
  }
  await assert.rejects(net.fetch("http://example.com/"), code("bad_url"));
  await assert.rejects(net.fetch("https://user:pass@example.com/"), code("bad_url"));
  assert.deepEqual(lookups, []);
});

test("a host with any private answer is refused, even next to a public one", async () => {
  const net = guard({ resolve: async () => [{ address: "93.184.216.34", family: 4 }, { address: "10.0.0.5", family: 4 }] });
  await assert.rejects(net.fetch("https://mixed.example.com/"), (error: unknown) => error instanceof NetError && error.code === "blocked_address" && /10\.0\.0\.5/.test(error.message));
  const none = guard({ resolve: async () => [] });
  await assert.rejects(none.fetch("https://empty.example.com/"), code("dns_failed"));
  const failing = guard({ resolve: async () => Promise.reject(Object.assign(new Error("nope"), { code: "ENOTFOUND" })) });
  await assert.rejects(failing.fetch("https://missing.example.com/"), code("dns_failed"));
});

test("the connection goes to the address that was checked, with one lookup and the host's own certificate", async () => {
  let calls = 0;
  // A rebinding resolver: public-looking first, then somewhere internal. Only the first answer may be used.
  const net = guard({ resolve: async () => (calls++ === 0 ? [{ address: "127.0.0.1", family: 4 }] : [{ address: "10.0.0.1", family: 4 }]), allow: (a) => a === "127.0.0.1", ca: cert });
  const response = await net.fetch(`https://rebind.test:${port}/hello`);
  assert.equal(response.status, 200);
  assert.equal(await response.text(), "hello");
  assert.equal(calls, 1);
  assert.equal(seen.at(-1)!.host, `rebind.test:${port}`);
  const wrongName = guard({ resolve: async () => [{ address: "127.0.0.1", family: 4 }], allow: () => true, ca: cert });
  await assert.rejects(wrongName.fetch(`https://other.test:${port}/hello`), (error: unknown) => error instanceof NetError && error.code === "connect_failed");
});

test("methods, headers and bodies pass through", async () => {
  const { net, url } = loopback();
  const response = await net.fetch(url("/echo"), { method: "POST", headers: { "x-test": "yes", "content-type": "application/json" }, body: JSON.stringify({ a: 1 }) });
  assert.equal(response.status, 201);
  assert.deepEqual(await response.json(), { method: "POST", body: '{"a":1}', header: "yes" });
});

test("redirects are returned, never followed", async () => {
  const { net, url } = loopback();
  const before = seen.length;
  const response = await net.fetch(url("/redirect"));
  assert.equal(response.status, 302);
  assert.equal(response.headers.get("location"), "https://169.254.169.254/latest/meta-data/");
  assert.equal(seen.length, before + 1);
});

test("a body is cut off at the limit while it streams, and the connection is closed", async () => {
  const { net, url } = loopback({ limits: { maxBytes: 64 * 1024 } });
  written = 0;
  closedAt = 0;
  const started = Date.now();
  const response = await net.fetch(url("/endless"));
  const body = await response.arrayBuffer();
  assert.equal(body.byteLength, 64 * 1024);
  assert.ok(net.truncated(response));
  await new Promise((r) => setTimeout(r, 100));
  assert.ok(closedAt > 0, "the server saw the connection close");
  assert.ok(written < 8 * 1024 * 1024, `only a little more than the limit was sent (${written} bytes)`);
  assert.ok(Date.now() - started < 3_000);
});

test("a compressed body is held to the limit after decoding", async () => {
  const { net, url } = loopback({ limits: { maxBytes: 1024 * 1024 } });
  const response = await net.fetch(url("/bomb"));
  assert.equal((await response.arrayBuffer()).byteLength, 1024 * 1024);
  assert.ok(net.truncated(response));
  assert.equal(response.headers.get("content-encoding"), null);
});

test("a silent server hits the idle timeout and a slow one the total timeout", async () => {
  const idle = loopback({ limits: { idleMs: 200, timeoutMs: 5_000 } });
  await assert.rejects(idle.net.fetch(idle.url("/stall")), code("timeout"));
  const slow = loopback({ limits: { idleMs: 5_000, timeoutMs: 400 } });
  const started = Date.now();
  await assert.rejects(slow.net.fetch(slow.url("/drip")), code("timeout"));
  assert.ok(Date.now() - started < 2_000);
});

test("a task's requests are counted and stop at its budget", async () => {
  const { net, url } = loopback({ limits: { requests: 2 } });
  await net.fetch(url("/hello"));
  await net.fetch(url("/hello"));
  await assert.rejects(net.fetch(url("/hello")), code("budget"));
  assert.equal(net.used(), 2);
});

test("a document someone else chose is fetched only from public https hosts", async () => {
  const lookups: string[] = [];
  const resolve = async (host: string) => (lookups.push(host), [{ address: host === "inside.example.com" ? "10.1.2.3" : "93.184.216.34", family: 4 }]);
  for (const url of ["https://127.0.0.1/evidence.json", "https://[::1]/evidence.json", "https://169.254.169.254/latest/meta-data/", "https://[fe80::1]/evidence.json", "https://10.0.0.8/evidence.json", "https://172.16.4.4/evidence.json", "https://192.168.1.1/evidence.json", "https://100.64.0.1/evidence.json", "https://inside.example.com/evidence.json"]) {
    await assert.rejects(fetchDocument(url, { resolve }), code("blocked_address"), url);
  }
  await assert.rejects(fetchDocument("http://evidence.example.com/e.json", { resolve }), code("bad_url"));
  await assert.rejects(fetchDocument("https://localhost/e.json", { resolve }), code("blocked_host"));
  await assert.rejects(fetchDocument("javascript:alert(1)", { resolve }), code("bad_url"));
  assert.deepEqual(lookups, ["inside.example.com"]);
});

test("a document over the size limit is refused and its connection closed, not read to the end", async () => {
  const { url } = loopback();
  const options = { resolve: async () => [{ address: "127.0.0.1", family: 4 }], allow: (a: string) => a === "127.0.0.1", ca: cert };
  written = 0;
  closedAt = 0;
  await assert.rejects(fetchDocument(url("/endless"), { ...options, limits: { maxBytes: 256 * 1024 } }), (error: unknown) => error instanceof NetError && /larger than 262,144 bytes/.test(error.message));
  await new Promise((r) => setTimeout(r, 100));
  assert.ok(closedAt > 0, "the server saw the connection close");
  assert.ok(written < 8 * 1024 * 1024, `only a little more than the limit was sent (${written} bytes)`);
  await assert.rejects(fetchDocument(url("/bomb"), options), (error: unknown) => error instanceof NetError && /larger than 4,000,000 bytes/.test(error.message), "the default limit holds after decoding");
  await assert.rejects(fetchDocument(url("/redirect"), options), (error: unknown) => error instanceof NetError && /answered 302/.test(error.message));
  assert.equal(await fetchDocument(url("/hello"), options), "hello");
});
