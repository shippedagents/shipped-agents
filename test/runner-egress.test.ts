import { after, test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer as createHttp, type IncomingHttpHeaders } from "node:http";
import { createServer as createHttps } from "node:https";
import { connect, createServer, type AddressInfo, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CODE_HOSTS, egressSchema, PROOF_PATH } from "../src/runner/wire.ts";
import { EGRESS_LIMITS, egressProxy, parseHead, type Policy } from "../runner/egress.ts";
import { proveSite } from "../runner/room.ts";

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

/** Opens a tunnel and answers the socket once the proxy says it is established. */
async function tunnel(path: string, target: string): Promise<Socket> {
  const socket = connect(path);
  socket.write(`CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\n\r\n`);
  const [chunk] = (await once(socket, "data")) as [Buffer];
  assert.equal(chunk.toString("latin1"), "HTTP/1.1 200 Connection established\r\n\r\n");
  return socket;
}

const roundTrip = async (socket: Socket, text: string) => {
  socket.write(text);
  const [chunk] = (await once(socket, "data")) as [Buffer];
  return chunk.toString("latin1");
};

const network = { sites: ["app.example.com"], hosts: ["api.example.com"] };
const nowhere: Policy = { resolve: async () => [], allow: () => false, map: new Map() };

test("a tunnel to a listed host on 443 carries bytes both ways, and the summary counts them", BOUNDED, async () => {
  const far = await echo();
  const { proxy, path } = await proxyOn({ network, policy: { ...nowhere, map: new Map([["api.example.com", { address: "127.0.0.1", port: far.port }]]) } });
  const socket = await tunnel(path, "api.example.com:443");
  assert.equal(await roundTrip(socket, "ping"), "ping");
  socket.end();
  await once(socket, "close");
  const summary = egressSchema.parse(proxy.summary());
  assert.deepEqual(summary, { hosts: [{ host: "api.example.com", port: 443, connections: 1, bytesIn: 4, bytesOut: 4 }], refused: [], bytesIn: 4, bytesOut: 4 });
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
    "api.example.com": ["169.254.169.254"],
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

test("only CONNECT to 443 and GET or HEAD to 80 pass, every refusal is a 403 with its reason, and a GET reaches the origin as one plain request", BOUNDED, async () => {
  const seen: { method: string | undefined; url: string | undefined; headers: IncomingHttpHeaders }[] = [];
  const origin = createHttp((req, res) => (seen.push({ method: req.method, url: req.url, headers: req.headers }), res.end("origin says hi")));
  const port = ((await listening(origin, 0)).address() as AddressInfo).port;
  const { proxy, path } = await proxyOn({ network, policy: { ...nowhere, map: new Map([["api.example.com", { address: "127.0.0.1", port }]]) } });
  const refusals: [string, RegExp][] = [
    ["CONNECT api.example.com:22 HTTP/1.1\r\n\r\n", /403 Forbidden[\s\S]*ports 443 and 80 with CONNECT, and port 80 with GET or HEAD/],
    ["GET http://api.example.com:8080/ HTTP/1.1\r\n\r\n", /403 Forbidden/],
    ["POST http://api.example.com/ HTTP/1.1\r\nContent-Length: 0\r\n\r\n", /403 Forbidden[\s\S]*one CONNECT, GET or HEAD request/],
    ["GET https://api.example.com/ HTTP/1.1\r\n\r\n", /403 Forbidden/],
    ["GET / HTTP/1.1\r\nHost: api.example.com\r\n\r\n", /403 Forbidden/],
    ["\x16\x03\x01 not http\r\n\r\n", /403 Forbidden/],
  ];
  for (const [text, want] of refusals) assert.match(await ask(path, text), want);
  const got = await ask(path, "GET http://api.example.com/v1/items?page=2 HTTP/1.1\r\nHost: elsewhere.example.net\r\nProxy-Authorization: Basic eDp5\r\nProxy-Connection: keep-alive\r\nAccept: text/plain\r\n\r\n");
  assert.match(got, /^HTTP\/1\.1 200 OK[\s\S]*origin says hi$/);
  assert.equal(seen.length, 1);
  assert.equal(seen[0]!.url, "/v1/items?page=2");
  assert.equal(seen[0]!.headers.host, "api.example.com", "the Host is the URL's, whatever the request said");
  assert.equal(seen[0]!.headers.connection, "close");
  assert.equal(seen[0]!.headers["proxy-authorization"], undefined);
  assert.equal(seen[0]!.headers.accept, "text/plain");
  const summary = proxy.summary();
  assert.deepEqual(
    summary.refused.map((r) => [r.host, r.port, r.reason, r.count]),
    [
      ["api.example.com", 22, "port", 1],
      ["api.example.com", 8080, "port", 1],
      ["api.example.com", 80, "bad_request", 1],
      ["api.example.com", 0, "bad_request", 1],
      ["", 0, "bad_request", 2],
    ],
  );
  assert.deepEqual(summary.hosts.map((h) => [h.host, h.port, h.connections]), [["api.example.com", 80, 1]]);
});

test("past the connections allowed at once or in a minute, a connection is refused, and a minute later one passes again", BOUNDED, async () => {
  const far = await echo();
  let now = 1_000_000;
  const { proxy, path } = await proxyOn({ network, policy: { ...nowhere, map: new Map([["api.example.com", { address: "127.0.0.1", port: far.port }]]) }, limits: { ...EGRESS_LIMITS, connections: 2, perMinute: 3 }, now: () => now });
  const open = [await tunnel(path, "api.example.com:443"), await tunnel(path, "api.example.com:443")];
  assert.match(await ask(path, "CONNECT api.example.com:443 HTTP/1.1\r\n\r\n"), /403 Forbidden[\s\S]*at most 2 at once and 3 a minute/);
  for (const socket of open) socket.destroy();
  await until(() => proxy.open() === 0, "the proxy let go of both connections");
  (await tunnel(path, "api.example.com:443")).destroy();
  assert.match(await ask(path, "CONNECT api.example.com:443 HTTP/1.1\r\n\r\n"), /403 Forbidden/, "the fourth in a minute");
  // The proxy's side of the last two may still be closing, and would count against the two allowed at once.
  await until(() => proxy.open() === 0, "the proxy let go of the third and fourth");
  now += 60_000;
  (await tunnel(path, "api.example.com:443")).destroy();
  assert.deepEqual(proxy.summary().refused, [
    { host: "", port: 0, reason: "rate", count: 1 },
    { host: "api.example.com", port: 443, reason: "rate", count: 1 },
  ]);
});

test("past the byte allowance the connection is cut, and later ones are refused", BOUNDED, async () => {
  const far = await echo();
  const { proxy, path } = await proxyOn({ network, policy: { ...nowhere, map: new Map([["api.example.com", { address: "127.0.0.1", port: far.port }]]) }, limits: { ...EGRESS_LIMITS, bytesOut: 1_000 } });
  const socket = await tunnel(path, "api.example.com:443");
  socket.on("error", () => {});
  socket.write(Buffer.alloc(4_000, 1));
  await once(socket, "close");
  assert.match(await ask(path, "CONNECT api.example.com:443 HTTP/1.1\r\n\r\n"), /403 Forbidden[\s\S]*used its network allowance/);
  const summary = proxy.summary();
  assert.ok(summary.bytesOut > 1_000);
  assert.deepEqual(summary.refused, [{ host: "api.example.com", port: 443, reason: "bytes", count: 2 }]);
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
  assert.equal(await proveSite("app.example.com", CLIENT, mapped), "The proof file at https://app.example.com/.well-known/shipped-agents.txt does not name the client's wallet.");
  status = 404;
  assert.equal(await proveSite("app.example.com", CLIENT, mapped), "The proof file at https://app.example.com/.well-known/shipped-agents.txt answered 404.");
  const private_ = await proveSite("app.example.com", CLIENT, { ...nowhere, resolve: async () => [{ address: "10.1.2.3", family: 4 }] });
  assert.match(private_!, /could not be fetched: app\.example\.com resolves to 10\.1\.2\.3, and it is not a public internet address/);
});
