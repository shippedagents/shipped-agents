import { after, test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer as createHttp, type IncomingHttpHeaders } from "node:http";
import { createServer as createHttps } from "node:https";
import { connect, createServer, type AddressInfo, type Server, type Socket } from "node:net";
import { tmpdir, type NetworkInterfaceInfo } from "node:os";
import { join } from "node:path";
import { Duplex } from "node:stream";
import { connect as tlsConnect } from "node:tls";
import { CODE_HOSTS, egressSchema, PROOF_PATH } from "../src/runner/wire.ts";
import { EGRESS_LIMITS, egressProxy, parseHead, type Policy } from "../runner/egress.ts";
import { INTERFACES_MS, NO_OWN, ownAddresses, V6_PREFIX } from "../runner/own.ts";
import { proveSite } from "../runner/room.ts";
import { helloName } from "../runner/sni.ts";

/**
 * The egress proxy each VM's traffic goes through, on a unix socket as vfkit would reach it, against servers on this
 * machine. Names resolve through a resolver the test gives, and loopback is let through only where a test says so, as
 * src/net.ts's guard is tested; nothing reaches the internet.
 */
const BOUNDED = { timeout: 30_000 };
const CLIENT = "0x" + "ab".repeat(20);
const cleanups: (() => void)[] = [];
after(() => {
  for (const cleanup of cleanups.reverse()) cleanup();
});

const listening = async (server: Server, at: string | number) => {
  await new Promise<void>((resolve) => (typeof at === "string" ? server.listen(at, resolve) : server.listen(at, "127.0.0.1", resolve)));
  cleanups.push(() => void server.close());
  return server;
};

/** A TCP server that echoes what it gets: the far end of a tunnel. */
const echo = async () => {
  const sockets = new Set<Socket>();
  const server = createServer((s) => (sockets.add(s), s.on("error", () => {}), s.pipe(s)));
  cleanups.push(() => sockets.forEach((s) => s.destroy()));
  return (await listening(server, 0)).address() as AddressInfo;
};

const until = async (done: () => boolean, what: string) => {
  for (let i = 0; i < 300 && !done(); i++) await new Promise((resolve) => setTimeout(resolve, 10));
  assert.ok(done(), what);
};

const loopback: Pick<Policy, "allow"> = { allow: (address) => address.startsWith("127.") };

async function proxyOn(options: Parameters<typeof egressProxy>[0]) {
  const dir = mkdtempSync(join(tmpdir(), "sar-e-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const proxy = egressProxy(options);
  const path = join(dir, "n.sock");
  await listening(createServer({ allowHalfOpen: true }, proxy.handle), path);
  cleanups.push(() => proxy.close());
  return { proxy, path };
}

/** Sends `text` on a new connection and answers what came back by the time it closed. */
async function ask(path: string, text: string | Buffer): Promise<string> {
  const socket = connect(path);
  socket.write(text);
  const chunks: Buffer[] = [];
  socket.on("data", (chunk: Buffer) => chunks.push(chunk));
  await once(socket, "close");
  return Buffer.concat(chunks).toString("latin1");
}

/** A ClientHello as Node's TLS client sends it, naming `servername`, or no name at all. */
function clientHello(servername?: string): Promise<Buffer> {
  return new Promise((resolve) => {
    const wire = new Duplex({ read() {}, write: (chunk: Buffer, _encoding, done) => (resolve(Buffer.from(chunk)), done()) });
    const client = tlsConnect({ socket: wire, ...(servername === undefined ? {} : { servername }) });
    client.on("error", () => {});
    setTimeout(() => client.destroy(), 100);
  });
}

/** Opens a tunnel and answers the socket once the proxy says it is established. */
async function opened(path: string, target: string): Promise<Socket> {
  const socket = connect(path);
  socket.write(`CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\n\r\n`);
  const [chunk] = (await once(socket, "data")) as [Buffer];
  assert.equal(chunk.toString("latin1"), "HTTP/1.1 200 Connection established\r\n\r\n");
  return socket;
}

/** A tunnel to port 443 of an echo server, past its ClientHello: the hello names the host, and comes back. */
async function tunnel(path: string, target: string): Promise<Socket> {
  const socket = await opened(path, target);
  const hello = await clientHello(target.split(":")[0]);
  socket.write(hello);
  let back = Buffer.alloc(0);
  while (back.length < hello.length) back = Buffer.concat([back, ((await once(socket, "data")) as [Buffer])[0]]);
  assert.ok(back.equals(hello), "the ClientHello went through as it was");
  return socket;
}

const roundTrip = async (socket: Socket, text: string) => {
  socket.write(text);
  const [chunk] = (await once(socket, "data")) as [Buffer];
  return chunk.toString("latin1");
};

const network = { sites: ["app.example.com"], hosts: ["api.app.example.com"] };
const nowhere: Policy = { resolve: async () => [], allow: () => false, own: NO_OWN, map: new Map() };
const HELLO = (await clientHello("api.app.example.com")).length;

test("a tunnel to a listed host on 443 carries bytes both ways, and the summary counts them", BOUNDED, async () => {
  const far = await echo();
  const { proxy, path } = await proxyOn({ network, policy: { ...nowhere, map: new Map([["api.app.example.com", { address: "127.0.0.1", port: far.port }]]) } });
  const socket = await tunnel(path, "api.app.example.com:443");
  assert.equal(await roundTrip(socket, "ping"), "ping");
  socket.end();
  await once(socket, "close");
  const summary = egressSchema.parse(proxy.summary());
  const bytes = HELLO + 4;
  assert.deepEqual(summary, { hosts: [{ host: "api.app.example.com", port: 443, connections: 1, bytesIn: bytes, bytesOut: bytes }], refused: [], bytesIn: bytes, bytesOut: bytes });
});

test("a host off the list is refused with a line saying so; with no network, not even a code host is reachable", BOUNDED, async () => {
  const { proxy, path } = await proxyOn({ network, policy: nowhere });
  const answer = await ask(path, "CONNECT elsewhere.example.net:443 HTTP/1.1\r\n\r\n");
  assert.match(answer, /^HTTP\/1\.1 403 Forbidden\r\n/);
  assert.ok(answer.endsWith("\r\n\r\nelsewhere.example.net is not on this workroom's list of hosts.\n"));
  assert.match(await ask(path, "CONNECT APP.EXAMPLE.COM.:443 HTTP/1.1\r\n\r\n"), /403/, "the name has to match exactly, trailing dot and all");
  assert.match(await ask(path, "CONNECT 127.0.0.1:443 HTTP/1.1\r\n\r\n"), /403/, "an address is never on the list");
  const { proxy: closed, path: closedPath } = await proxyOn({ network: null, policy: nowhere });
  assert.match(await ask(closedPath, `CONNECT ${CODE_HOSTS[0]}:443 HTTP/1.1\r\n\r\n`), /not on this workroom's list/);
  assert.deepEqual(closed.summary().refused, [{ host: "github.com", port: 443, reason: "not_listed", count: 1 }]);
  assert.deepEqual(
    proxy.summary().refused.map((r) => [r.host, r.reason]),
    [
      ["elsewhere.example.net", "not_listed"],
      ["app.example.com.", "not_listed"],
      ["127.0.0.1", "not_listed"],
    ],
  );
});

test("a name with any private address is refused, even beside a public one, and nothing is dialled", BOUNDED, async () => {
  const answers: Record<string, string[]> = {
    "app.example.com": ["93.184.216.34", "10.0.0.5"],
    "api.app.example.com": ["169.254.169.254"],
    "github.com": ["::ffff:127.0.0.1"],
    "gitlab.com": ["100.64.1.1"],
  };
  const dialled: string[] = [];
  const { proxy, path } = await proxyOn({
    network,
    policy: { ...nowhere, resolve: async (host) => (answers[host] ?? []).map((address) => ({ address, family: address.includes(":") ? 6 : 4 })) },
    dial: (address) => (dialled.push(address), connect({ port: 9, host: "127.0.0.1" })),
  });
  for (const host of Object.keys(answers)) assert.match(await ask(path, `CONNECT ${host}:443 HTTP/1.1\r\n\r\n`), new RegExp(`403 Forbidden[\\s\\S]*${host.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} resolves to an address outside the public internet`));
  assert.match(await ask(path, "CONNECT codeberg.org:443 HTTP/1.1\r\n\r\n"), /^HTTP\/1\.1 403 Forbidden[\s\S]*codeberg\.org could not be resolved/);
  assert.deepEqual(dialled, []);
  assert.deepEqual(new Set(proxy.summary().refused.map((r) => r.reason)), new Set(["private_address", "dns_failed"]));
});

test("the proxy resolves a name once and connects to the first address it checked", BOUNDED, async () => {
  const far = await echo();
  let lookups = 0;
  const dialled: [string, number][] = [];
  const { path } = await proxyOn({
    network,
    policy: { ...nowhere, ...loopback, resolve: async () => (lookups++, [{ address: "127.0.0.7", family: 4 }, { address: "127.0.0.8", family: 4 }]) },
    dial: (address, port) => (dialled.push([address, port]), connect({ host: "127.0.0.1", port: far.port, allowHalfOpen: true })),
  });
  const socket = await tunnel(path, "app.example.com:443");
  assert.equal(await roundTrip(socket, "hello"), "hello");
  socket.destroy();
  assert.equal(lookups, 1);
  assert.deepEqual(dialled, [["127.0.0.7", 443]]);
});

test("only CONNECT to 443 or 80 and GET or HEAD to 80 pass, every refusal is a 403 with its reason, and a GET reaches the origin as one plain request", BOUNDED, async () => {
  const seen: { method: string | undefined; url: string | undefined; headers: IncomingHttpHeaders }[] = [];
  const origin = createHttp((req, res) => (seen.push({ method: req.method, url: req.url, headers: req.headers }), res.end("origin says hi")));
  const port = ((await listening(origin, 0)).address() as AddressInfo).port;
  const { proxy, path } = await proxyOn({ network, policy: { ...nowhere, map: new Map([["api.app.example.com", { address: "127.0.0.1", port }]]) } });
  const refusals: [string, RegExp][] = [
    ["CONNECT api.app.example.com:22 HTTP/1.1\r\n\r\n", /403 Forbidden[\s\S]*ports 443 and 80 with CONNECT, and port 80 with GET or HEAD/],
    ["GET http://api.app.example.com:8080/ HTTP/1.1\r\n\r\n", /403 Forbidden/],
    ["POST http://api.app.example.com/ HTTP/1.1\r\nContent-Length: 0\r\n\r\n", /403 Forbidden[\s\S]*one CONNECT, GET or HEAD request/],
    ["GET https://api.app.example.com/ HTTP/1.1\r\n\r\n", /403 Forbidden/],
    ["GET / HTTP/1.1\r\nHost: api.app.example.com\r\n\r\n", /403 Forbidden/],
    ["\x16\x03\x01 not http\r\n\r\n", /403 Forbidden/],
    ["GET http://api.app.example.com/ HTTP/1.1\r\nHost: elsewhere.example.net\r\n\r\n", /403 Forbidden[\s\S]*named another host than api\.app\.example\.com/],
    ["GET http://api.app.example.com/ HTTP/1.1\r\nHost: api.app.example.com\r\nHost: elsewhere.example.net\r\n\r\n", /403 Forbidden[\s\S]*named another host/],
    ["GET http://api.app.example.com/ HTTP/1.1\r\nContent-Length: 5\r\n\r\nhello", /403 Forbidden/],
  ];
  for (const [text, want] of refusals) assert.match(await ask(path, text), want);
  assert.equal(seen.length, 0, "nothing refused reached the origin");
  const got = await ask(path, "GET http://api.app.example.com/v1/items?page=2 HTTP/1.1\r\nHost: API.App.Example.com.\r\nProxy-Authorization: Basic eDp5\r\nProxy-Connection: keep-alive\r\nAccept: text/plain\r\n\r\nGET http://api.app.example.com/second HTTP/1.1\r\n\r\n");
  assert.match(got, /^HTTP\/1\.1 200 OK[\s\S]*origin says hi$/);
  assert.equal(seen.length, 1, "a second request on the connection is dropped");
  assert.equal(seen[0]!.url, "/v1/items?page=2");
  assert.equal(seen[0]!.headers.host, "api.app.example.com");
  assert.equal(seen[0]!.headers.connection, "close");
  assert.equal(seen[0]!.headers["proxy-authorization"], undefined);
  assert.equal(seen[0]!.headers.accept, "text/plain");
  const summary = proxy.summary();
  assert.deepEqual(
    summary.refused.map((r) => [r.host, r.port, r.reason, r.count]),
    [
      ["api.app.example.com", 22, "port", 1],
      ["api.app.example.com", 8080, "port", 1],
      ["api.app.example.com", 80, "bad_request", 2],
      ["api.app.example.com", 0, "bad_request", 1],
      ["", 0, "bad_request", 2],
      ["api.app.example.com", 80, "name_mismatch", 2],
    ],
  );
  assert.deepEqual(summary.hosts.map((h) => [h.host, h.port, h.connections]), [["api.app.example.com", 80, 1]]);
});

test("a tunnel to port 80 carries one GET or HEAD whose Host is the tunnel's, sent on with Connection: close, and only its answer comes back", BOUNDED, async () => {
  const seen: { url: string | undefined; headers: IncomingHttpHeaders }[] = [];
  const origin = createHttp((req, res) => (seen.push({ url: req.url, headers: req.headers }), res.end("plain answer")));
  const port = ((await listening(origin, 0)).address() as AddressInfo).port;
  const { proxy, path } = await proxyOn({ network, policy: { ...nowhere, map: new Map([["api.app.example.com", { address: "127.0.0.1", port }]]) } });
  const inside = async (text: string) => {
    const socket = await opened(path, "api.app.example.com:80");
    const chunks: Buffer[] = [];
    socket.on("data", (chunk: Buffer) => chunks.push(chunk));
    socket.write(text);
    await once(socket, "close");
    return Buffer.concat(chunks).toString("latin1");
  };
  assert.match(await inside("GET /a?b=1 HTTP/1.1\r\nhost: api.app.example.com:80\r\nConnection: keep-alive\r\n\r\nGET /second HTTP/1.1\r\nHost: elsewhere.example.net\r\n\r\n"), /^HTTP\/1\.1 200 OK[\s\S]*plain answer$/);
  assert.deepEqual(seen.map((r) => [r.url, r.headers.host, r.headers.connection]), [["/a?b=1", "api.app.example.com", "close"]]);
  assert.match(await inside("GET / HTTP/1.1\r\nHost: elsewhere.example.net\r\n\r\n"), /^HTTP\/1\.1 403 Forbidden[\s\S]*named another host than api\.app\.example\.com/);
  assert.match(await inside("GET / HTTP/1.1\r\n\r\n"), /403 Forbidden/, "a request in a tunnel has to say its Host");
  assert.match(await inside("POST / HTTP/1.1\r\nHost: api.app.example.com\r\n\r\n"), /403 Forbidden/);
  assert.match(await inside("GET http://api.app.example.com/ HTTP/1.1\r\nHost: api.app.example.com\r\n\r\n"), /403 Forbidden/, "origin-form only inside a tunnel");
  assert.equal(seen.length, 1);
  assert.deepEqual(
    proxy.summary().refused.map((r) => [r.reason, r.count]),
    [
      ["name_mismatch", 2],
      ["bad_request", 2],
    ],
  );
});

test("once a plain http request is sent on, nothing more its client sends reaches the origin, and the answer still comes back", BOUNDED, async () => {
  const received: Buffer[] = [];
  const sockets = new Set<Socket>();
  // A raw origin that answers once the head is in and holds the connection open a while, so late bytes could arrive.
  const origin = createServer((s) => {
    sockets.add(s);
    s.on("error", () => {});
    s.on("data", (chunk: Buffer) => {
      received.push(chunk);
      if (Buffer.concat(received).includes("\r\n\r\n") && !s.writableEnded) s.write("HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok", () => setTimeout(() => s.end(), 300));
    });
  });
  cleanups.push(() => sockets.forEach((s) => s.destroy()));
  const port = ((await listening(origin, 0)).address() as AddressInfo).port;
  const { path } = await proxyOn({ network, policy: { ...nowhere, map: new Map([["api.app.example.com", { address: "127.0.0.1", port }]]) } });
  for (const tunnelled of [false, true]) {
    received.length = 0;
    const socket = tunnelled ? await opened(path, "api.app.example.com:80") : connect(path);
    const chunks: Buffer[] = [];
    socket.on("data", (chunk: Buffer) => chunks.push(chunk));
    socket.write(tunnelled ? "GET /x HTTP/1.1\r\nHost: api.app.example.com\r\n\r\n" : "GET http://api.app.example.com/x HTTP/1.1\r\n\r\n");
    await until(() => Buffer.concat(chunks).toString("latin1").endsWith("ok"), "the answer came back");
    socket.write("GET /smuggled HTTP/1.1\r\nHost: api.app.example.com\r\n\r\n");
    await once(socket, "close");
    assert.equal(Buffer.concat(received).includes("smuggled"), false, tunnelled ? "inside a tunnel" : "absolute-form");
  }
});

test("a TLS tunnel goes through only when its ClientHello names the tunnel's host, whole or in pieces; another name or none closes it", BOUNDED, async () => {
  const far = await echo();
  const dialled: string[] = [];
  const { proxy, path } = await proxyOn({ network, policy: { ...nowhere, map: new Map([["api.app.example.com", { address: "127.0.0.1", port: far.port }]]) }, dial: (address, port) => (dialled.push(address), connect({ host: address, port, allowHalfOpen: true })) });
  const closedAfter = async (hello: Buffer) => {
    const socket = await opened(path, "api.app.example.com:443");
    const chunks: Buffer[] = [];
    socket.on("data", (chunk: Buffer) => chunks.push(chunk));
    socket.write(hello);
    await once(socket, "close");
    return Buffer.concat(chunks).length;
  };
  assert.equal(await closedAfter(await clientHello("app.example.com")), 0, "a hello for another allowed name gets nothing back");
  assert.equal(await closedAfter(await clientHello()), 0, "a hello with no name gets nothing back");
  assert.equal(await closedAfter(Buffer.from("GET / HTTP/1.1\r\nHost: api.app.example.com\r\n\r\n")), 0, "plain bytes are not a ClientHello");

  const hello = await clientHello("API.APP.EXAMPLE.COM.");
  const socket = await opened(path, "api.app.example.com:443");
  const back: Buffer[] = [];
  socket.on("data", (chunk: Buffer) => back.push(chunk));
  for (const part of [hello.subarray(0, 3), hello.subarray(3, 200), hello.subarray(200)]) {
    socket.write(part);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  await until(() => Buffer.concat(back).length >= hello.length, "the hello came back through the echo");
  assert.ok(Buffer.concat(back).equals(hello), "a ClientHello in pieces goes through whole, in case and trailing dot as sent");
  socket.destroy();
  const summary = proxy.summary();
  assert.deepEqual(
    summary.refused.map((r) => [r.host, r.port, r.reason, r.count]),
    [
      ["api.app.example.com", 443, "name_mismatch", 2],
      ["api.app.example.com", 443, "bad_request", 1],
    ],
  );
  assert.deepEqual(summary.hosts.map((h) => [h.host, h.connections, h.bytesOut]), [["api.app.example.com", 1, hello.length]], "only the tunnel that went through counts");
});

test("a real TLS session reaches its site through the tunnel", BOUNDED, async () => {
  const dir = mkdtempSync(join(tmpdir(), "sar-tls-"));
  execFileSync("openssl", ["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes", "-keyout", join(dir, "k.pem"), "-out", join(dir, "c.pem"), "-days", "1", "-subj", "/CN=app.example.com", "-addext", "subjectAltName=DNS:app.example.com"], { stdio: "ignore" });
  const cert = readFileSync(join(dir, "c.pem"), "utf8");
  const site = createHttps({ key: readFileSync(join(dir, "k.pem")), cert }, (_req, res) => res.end("over tls"));
  rmSync(dir, { recursive: true, force: true });
  const port = ((await listening(site, 0)).address() as AddressInfo).port;
  const { path } = await proxyOn({ network, policy: { ...nowhere, map: new Map([["app.example.com", { address: "127.0.0.1", port }]]) } });
  const raw = await opened(path, "app.example.com:443");
  const secure = tlsConnect({ socket: raw, servername: "app.example.com", ca: cert });
  await once(secure, "secureConnect");
  secure.write("GET / HTTP/1.1\r\nHost: app.example.com\r\nConnection: close\r\n\r\n");
  const chunks: Buffer[] = [];
  secure.on("data", (chunk: Buffer) => chunks.push(chunk));
  await once(secure, "end");
  assert.match(Buffer.concat(chunks).toString("latin1"), /^HTTP\/1\.1 200 OK[\s\S]*over tls$/);
  secure.destroy();
});

test("the ClientHello reader takes a hello split across records, and refuses one that names two hosts or runs past its limit", async () => {
  const hello = await clientHello("app.example.com");
  const body = hello.subarray(5);
  const record = (part: Buffer) => Buffer.concat([Buffer.from([22, 3, 1, part.length >> 8, part.length & 0xff]), part]);
  assert.deepEqual(helloName(Buffer.concat([record(body.subarray(0, 40)), record(body.subarray(40))]), 32 << 10), { name: "app.example.com" });
  assert.equal(helloName(record(body.subarray(0, 40)), 32 << 10), "short");
  assert.equal(helloName(hello, 1_000), "bad", "past the limit");
  assert.equal(helloName(Buffer.from([23, 3, 3, 0, 1, 0]), 32 << 10), "bad", "not a handshake record");
  const at = hello.indexOf(Buffer.from("app.example.com"));
  const twice = Buffer.from(hello);
  // The SNI extension's list holds one name; claim a second by renaming the extension after it as server_name too.
  assert.equal(twice.readUInt16BE(at - 9), 0, "the server_name extension sits before the name");
  const next = at + "app.example.com".length;
  twice.writeUInt16BE(0, next);
  assert.equal(helloName(twice, 32 << 10), "bad");
});

test("past the connections allowed at once or in a minute, a connection is refused, and a minute later one passes again", BOUNDED, async () => {
  const far = await echo();
  let now = 1_000_000;
  const { proxy, path } = await proxyOn({ network, policy: { ...nowhere, map: new Map([["api.app.example.com", { address: "127.0.0.1", port: far.port }]]) }, limits: { ...EGRESS_LIMITS, connections: 2, perMinute: 3 }, now: () => now });
  const open = [await tunnel(path, "api.app.example.com:443"), await tunnel(path, "api.app.example.com:443")];
  assert.match(await ask(path, "CONNECT api.app.example.com:443 HTTP/1.1\r\n\r\n"), /403 Forbidden[\s\S]*at most 2 at once and 3 a minute/);
  for (const socket of open) socket.destroy();
  await until(() => proxy.open() === 0, "the proxy let go of both connections");
  (await tunnel(path, "api.app.example.com:443")).destroy();
  assert.match(await ask(path, "CONNECT api.app.example.com:443 HTTP/1.1\r\n\r\n"), /403 Forbidden/, "the fourth in a minute");
  // The proxy's side of the last two may still be closing, and would count against the two allowed at once.
  await until(() => proxy.open() === 0, "the proxy let go of the third and fourth");
  now += 60_000;
  (await tunnel(path, "api.app.example.com:443")).destroy();
  assert.deepEqual(proxy.summary().refused, [
    { host: "", port: 0, reason: "rate", count: 1 },
    { host: "api.app.example.com", port: 443, reason: "rate", count: 1 },
  ]);
});

test("past the byte allowance the connection is cut, and later ones are refused", BOUNDED, async () => {
  const far = await echo();
  const { proxy, path } = await proxyOn({ network, policy: { ...nowhere, map: new Map([["api.app.example.com", { address: "127.0.0.1", port: far.port }]]) }, limits: { ...EGRESS_LIMITS, bytesOut: 1_000 } });
  const socket = await tunnel(path, "api.app.example.com:443");
  socket.on("error", () => {});
  socket.write(Buffer.alloc(4_000, 1));
  await once(socket, "close");
  assert.match(await ask(path, "CONNECT api.app.example.com:443 HTTP/1.1\r\n\r\n"), /403 Forbidden[\s\S]*used its network allowance/);
  const summary = proxy.summary();
  assert.ok(summary.bytesOut > 1_000);
  assert.deepEqual(summary.refused, [{ host: "api.app.example.com", port: 443, reason: "bytes", count: 2 }]);
});

test("the proxy's limits are the design's: 32 at once, 300 a minute, 4 GiB in and 256 MiB out", () => {
  assert.deepEqual([EGRESS_LIMITS.connections, EGRESS_LIMITS.perMinute, EGRESS_LIMITS.bytesIn, EGRESS_LIMITS.bytesOut], [32, 300, 4 * 2 ** 30, 256 * 2 ** 20]);
  assert.deepEqual(parseHead("CONNECT [::1]:443 HTTP/1.1"), { method: "CONNECT", host: "[::1]", port: 443, path: "", headers: [] });
  assert.deepEqual(parseHead("CONNECT a.example.com:99999 HTTP/1.1"), { reason: "port", host: "a.example.com", port: 65_535 });
  assert.deepEqual(parseHead("CONNECT a.example.com:80 HTTP/1.1"), { method: "CONNECT", host: "a.example.com", port: 80, path: "", headers: [] }, "Node's fetch tunnels plain http");
});

test("a site is proven only by a proof file that names the client, fetched by the same rules as the workroom's traffic", BOUNDED, async () => {
  const dir = mkdtempSync(join(tmpdir(), "sar-tls-"));
  execFileSync("openssl", ["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes", "-keyout", join(dir, "k.pem"), "-out", join(dir, "c.pem"), "-days", "1", "-subj", "/CN=app.example.com", "-addext", "subjectAltName=DNS:app.example.com"], { stdio: "ignore" });
  const cert = readFileSync(join(dir, "c.pem"), "utf8");
  let body = `${CLIENT}\n`;
  let status = 200;
  const server = createHttps({ key: readFileSync(join(dir, "k.pem")), cert }, (req, res) => res.writeHead(req.url === PROOF_PATH ? status : 404).end(body));
  rmSync(dir, { recursive: true, force: true });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  cleanups.push(() => void server.close());
  const port = (server.address() as AddressInfo).port;
  const mapped: Policy = { ...nowhere, ca: cert, map: new Map([["app.example.com", { address: "127.0.0.1", port }]]) };
  assert.equal(await proveSite("app.example.com", CLIENT, mapped), null);
  body = "0x" + "ef".repeat(20);
  assert.deepEqual(await proveSite("app.example.com", CLIENT, mapped), { reason: "proof", detail: "The proof file at https://app.example.com/.well-known/shipped-agents.txt does not name the client's wallet." });
  status = 404;
  assert.deepEqual(await proveSite("app.example.com", CLIENT, mapped), { reason: "proof", detail: "The proof file at https://app.example.com/.well-known/shipped-agents.txt answered 404." });
  assert.deepEqual(await proveSite("app.example.com", CLIENT, { ...nowhere, resolve: async () => [{ address: "93.184.216.34", family: 4 }, { address: "10.1.2.3", family: 4 }] }), {
    reason: "private_address",
    detail: "The proof file at https://app.example.com/.well-known/shipped-agents.txt could not be fetched: app.example.com resolves to an address outside the public internet.",
  });
});

/**
 * A Mac on a home network as macOS reports it: loopback with ::1, link-local addresses, a LAN with a global IPv6 /64, a
 * /128 it was handed, a small public IPv4 net, and a VPN's unique-local /48 and CGNAT /32.
 */
const home = (): NodeJS.Dict<NetworkInterfaceInfo[]> => ({
  lo0: [
    { address: "127.0.0.1", netmask: "255.0.0.0", family: "IPv4", mac: "00:00:00:00:00:00", internal: true, cidr: "127.0.0.1/8" },
    { address: "::1", netmask: "ffff:ffff:ffff:ffff:ffff:ffff:ffff:ffff", family: "IPv6", mac: "00:00:00:00:00:00", internal: true, cidr: "::1/128", scopeid: 0 },
    { address: "fe80::1", netmask: "ffff:ffff:ffff:ffff::", family: "IPv6", mac: "00:00:00:00:00:00", internal: true, cidr: "fe80::1/64", scopeid: 1 },
  ],
  utun4: [
    { address: "100.118.78.31", netmask: "255.255.255.255", family: "IPv4", mac: "00:00:00:00:00:00", internal: false, cidr: "100.118.78.31/32" },
    { address: "fd7a:115c:a1e0::31", netmask: "ffff:ffff:ffff::", family: "IPv6", mac: "00:00:00:00:00:00", internal: false, cidr: "fd7a:115c:a1e0::31/48", scopeid: 0 },
    { address: "fe80::d211:e5ff:fe00:1", netmask: "ffff:ffff:ffff:ffff::", family: "IPv6", mac: "00:00:00:00:00:00", internal: false, cidr: "fe80::d211:e5ff:fe00:1/64", scopeid: 20 },
  ],
  en0: [
    { address: "192.168.1.20", netmask: "255.255.255.0", family: "IPv4", mac: "aa:bb:cc:00:00:01", internal: false, cidr: "192.168.1.20/24" },
    { address: "2a02:db0:1:2:aaaa:bbbb:cccc:dddd", netmask: "ffff:ffff:ffff:ffff::", family: "IPv6", mac: "aa:bb:cc:00:00:01", internal: false, cidr: "2a02:db0:1:2:aaaa:bbbb:cccc:dddd/64", scopeid: 0 },
    { address: "2a02:db0:9:9::7", netmask: "ffff:ffff:ffff:ffff:ffff:ffff:ffff:ffff", family: "IPv6", mac: "aa:bb:cc:00:00:01", internal: false, cidr: "2a02:db0:9:9::7/128", scopeid: 0 },
  ],
  en1: [{ address: "81.2.69.161", netmask: "255.255.255.252", family: "IPv4", mac: "aa:bb:cc:00:00:02", internal: false, cidr: "81.2.69.161/30" }],
});

test("the Mac's own networks are each interface's IPv4 subnet and IPv6 prefix, never narrower than a /56", () => {
  assert.equal(V6_PREFIX, 56);
  const own = ownAddresses({ interfaces: home });
  // The LAN's /64 and the /128 the Mac was handed each stand for their /56: the router may number other networks from it.
  for (const address of ["192.168.1.99", "2a02:db0:1:2::1", "2a02:db0:1:2:ffff:ffff:ffff:ffff", "2a02:db0:1:3::1", "2a02:db0:1:0::1", "2a02:db0:1:ff:ffff:ffff:ffff:ffff", "2a02:db0:9:9:1234::9", "2a02:db0:9:a::7", "81.2.69.163", "::ffff:81.2.69.160"]) assert.equal(own.has(address), true, address);
  for (const address of ["192.168.2.1", "2a02:db0:1:100::1", "2a02:db0:0:ffff:ffff:ffff:ffff:ffff", "2a02:db0:9:100::7", "81.2.69.164", "93.184.216.34", "not an address"]) assert.equal(own.has(address), false, address);
  // Loopback's ::1, widened to ::/56, would hold every IPv4-mapped address, and so every IPv4 address there is.
  for (const address of ["8.8.8.8", "140.82.121.4", "::ffff:8.8.8.8", "2001:4860:4860::8888"]) assert.equal(own.has(address), false, `${address} is not the Mac's`);
});

test("the address the desk sees is the Mac's own: IPv4 exactly, IPv6 by its /56, and the latest of each family", () => {
  const own = ownAddresses({ interfaces: () => ({}) });
  own.seen("86.12.34.56");
  own.seen("2a01:4f8:aa:bb::1");
  assert.deepEqual(["86.12.34.56", "86.12.34.57", "2a01:4f8:aa:bb:1234::9", "2a01:4f8:aa:bc::1", "2a01:4f8:aa:ba:ffff:ffff:ffff:ffff", "2a01:4f8:aa:1bb::1", "2a01:4f8:ab:bb::1"].map((a) => own.has(a)), [true, false, true, true, true, false, false]);
  own.seen("::ffff:86.12.34.99");
  own.seen(null);
  assert.deepEqual(["86.12.34.99", "86.12.34.56", "2a01:4f8:aa:bb::2"].map((a) => own.has(a)), [true, false, true], "a new IPv4 replaces the old one, and the IPv6 stays");
});

test("an address the Mac takes on counts as its own within two seconds", () => {
  let now = 0;
  const interfaces = home();
  const own = ownAddresses({ interfaces: () => interfaces, now: () => now });
  assert.equal(own.has("2a02:db0:5:5::1"), false);
  interfaces.en0!.push({ address: "2a02:db0:5:5::40", netmask: "ffff:ffff:ffff:ffff::", family: "IPv6", mac: "aa:bb:cc:00:00:01", internal: false, cidr: "2a02:db0:5:5::40/64", scopeid: 0 });
  now += INTERFACES_MS - 1;
  assert.equal(own.has("2a02:db0:5:5::1"), false, "the last reading still stands");
  now += 1;
  assert.equal(own.has("2a02:db0:5:5::1"), true);
});

test("a name with one of the Mac's own addresses is refused as its own, even beside a public one, and nothing is dialled", BOUNDED, async () => {
  const far = await echo();
  const own = ownAddresses({ interfaces: home });
  own.seen("86.12.34.56");
  const answers: Record<string, string[]> = {
    "app.example.com": ["93.184.216.34", "86.12.34.56"],
    "api.app.example.com": ["2a02:db0:1:2::99"],
    "github.com": ["81.2.69.162"],
    // The next /64 over is in the Mac's /56.
    "bitbucket.org": ["93.184.216.40", "2a02:db0:1:3::1"],
    // Listed first or not, the IPv6 address is never dialled.
    "gitlab.com": ["2a02:db0:1:100::1", "93.184.216.41"],
    "codeberg.org": ["2a02:db0:1:100::2"],
  };
  const dialled: string[] = [];
  const { proxy, path } = await proxyOn({
    network,
    policy: { ...nowhere, own, resolve: async (host) => (answers[host] ?? []).map((address) => ({ address, family: address.includes(":") ? 6 : 4 })) },
    dial: (address) => (dialled.push(address), connect({ host: "127.0.0.1", port: far.port, allowHalfOpen: true })),
  });
  for (const host of ["app.example.com", "api.app.example.com", "github.com", "bitbucket.org"]) assert.match(await ask(path, `CONNECT ${host}:443 HTTP/1.1\r\n\r\n`), /^HTTP\/1\.1 403 Forbidden[\s\S]*resolves to this machine, its network or the address it is seen from/, host);
  assert.match(await ask(path, "CONNECT codeberg.org:443 HTTP/1.1\r\n\r\n"), /^HTTP\/1\.1 403 Forbidden[\s\S]*codeberg\.org has no IPv4 address, and workrooms reach the internet over IPv4 only/);
  assert.deepEqual(dialled, []);
  (await opened(path, "gitlab.com:443")).destroy();
  assert.deepEqual(dialled, ["93.184.216.41"]);
  assert.deepEqual(proxy.summary().refused.map((r) => [r.host, r.reason]), [
    ["app.example.com", "own_address"],
    ["api.app.example.com", "own_address"],
    ["github.com", "own_address"],
    ["bitbucket.org", "own_address"],
    ["codeberg.org", "no_ipv4"],
  ]);
});

test("a site's proof is fetched from the addresses checked once, and a site at one of the Mac's own addresses is refused before any connection", BOUNDED, async () => {
  let lookups = 0;
  const own = ownAddresses({ interfaces: home });
  // A global address on the Mac's own LAN: public, so only the own-address rule refuses it.
  const refused = await proveSite("app.example.com", CLIENT, { ...nowhere, own, resolve: async () => (lookups++, [{ address: "2a02:db0:1:2::5", family: 6 }]) });
  assert.deepEqual(refused, { reason: "own_address", detail: "The proof file at https://app.example.com/.well-known/shipped-agents.txt could not be fetched: app.example.com resolves to this machine, its network or the address it is seen from." });
  assert.equal(lookups, 1);
  const v6only = await proveSite("app.example.com", CLIENT, { ...nowhere, own, resolve: async () => [{ address: "2a03:2880:f10c:83:face:b00c:0:25de", family: 6 }] });
  assert.deepEqual(v6only, { reason: "no_ipv4", detail: "The proof file at https://app.example.com/.well-known/shipped-agents.txt could not be fetched: app.example.com has no IPv4 address, and workrooms reach the internet over IPv4 only." });
  // Nothing listens on 443 here: the fetch fails, after one lookup, against the address checked.
  const unreachable = await proveSite("app.example.com", CLIENT, { ...nowhere, ...loopback, resolve: async () => (lookups++, [{ address: "127.0.0.1", family: 4 }]) });
  assert.deepEqual([unreachable?.reason, unreachable?.ours], ["connect_failed", true], "a fetch that does not complete is the runner's failure");
  assert.match(unreachable!.detail, /could not be fetched: Could not reach app\.example\.com/);
  assert.equal(lookups, 2, "the guard used the pinned answer and resolved nothing itself");
});
