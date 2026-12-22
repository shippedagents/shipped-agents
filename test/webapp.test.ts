import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { brotliDecompressSync, gunzipSync } from "node:zlib";
import { Hono } from "hono";
import { buildWeb, type Built } from "../ops/build-web.ts";
import { withDevWallet } from "../ops/dev-wallet.ts";
import { catalogPage } from "../src/catalog.ts";
import { notFoundPage } from "../src/pages.ts";
import { statementPage } from "../src/usage.ts";
import { contentSecurityPolicy, mountWebapp, webTree } from "../src/webapp.ts";
import { CHROME_CSS } from "../web/chrome.ts";

const root = mkdtempSync(join(tmpdir(), "sa-webapp-"));
let first: Built;
let second: Built;
const TURN = {
  mp4: "d30cb258daf1a49cff4d633a2316311c756611b02a4bae6638d5583d24acc11d",
  webp: "b8219dd5079d26220238370916c63776c102fc1ff22bfecb94bc7c49963aaa6e",
};
const RPC = ["https://rpc.mainnet.chain.robinhood.com", "https://robinhood.drpc.org/path"];

before(async () => {
  first = await buildWeb({ out: join(root, "a") });
  second = await buildWeb({ out: join(root, "b") });
});
after(() => rmSync(root, { recursive: true, force: true }));

const walk = (dir: string): string[] => readdirSync(dir).flatMap((name) => (statSync(join(dir, name)).isDirectory() ? walk(join(dir, name)) : [join(dir, name)]));

test("the build is byte for byte reproducible, with nothing from the machine that built it", () => {
  assert.equal(first.tree, second.tree);
  const a = walk(first.out).map((f) => relative(first.out, f)).sort();
  assert.deepEqual(a, walk(second.out).map((f) => relative(second.out, f)).sort());
  for (const file of a) assert.ok(readFileSync(join(first.out, file)).equals(readFileSync(join(second.out, file))), `${file} differs between two builds`);
  for (const file of a) {
    const text = readFileSync(join(first.out, file)).toString("latin1");
    assert.doesNotMatch(text, /\/Users\/|\/home\/|sourceMappingURL|node_modules\//, file);
  }
  const manifest = JSON.parse(readFileSync(join(first.out, "manifest.json"), "utf8")) as { tree: string; files: { path: string; sha256: string }[] };
  for (const f of manifest.files) assert.equal(createHash("sha256").update(readFileSync(join(first.out, f.path))).digest("hex"), f.sha256, f.path);
  assert.equal(webTree(first.out), first.tree);
  for (const file of a.filter((f) => f.endsWith(".gz"))) {
    const gz = readFileSync(join(first.out, file));
    assert.equal(gz[9], 255, `${file} names the OS it was built on, so the tree would differ between a Mac and Linux`);
    assert.ok(gunzipSync(gz).equals(readFileSync(join(first.out, file.slice(0, -3)))), file);
  }
});

test("index.html runs no inline code and loads only its own hashed files, each pinned by integrity", () => {
  const html = readFileSync(join(first.out, "index.html"), "utf8");
  const scripts = [...html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script\b[^>]*>/gi)];
  assert.equal(scripts.length, 1);
  assert.equal(scripts[0]![2], "", "no inline script");
  assert.doesNotMatch(html, /\son[a-z]+=|style=|javascript:/i, "no inline handlers or styles");
  for (const [, url] of html.matchAll(/(?:src|href)="([^"]+)"/g)) assert.match(url!, /^\/web\/[\w./-]+$/, `${url} is the desk's own`);
  for (const [, path, sri] of html.matchAll(/(?:src|href)="\/web\/([^"]+)" integrity="(sha384-[^"]+)"/g)) {
    assert.equal(`sha384-${createHash("sha384").update(readFileSync(join(first.out, path!))).digest("base64")}`, sri);
  }
});

/**
 * The first load: the app's script and its stylesheet as a browser takes them, raw and with brotli. A change that grows
 * them past these numbers fails the build; anything that can wait loads later, as the turning figure does once the page
 * is idle, the workroom's parts do once a page shows one (the test machine's fields, its secrets entered again and its
 * report section among them), the skill checker does once a page checks a skill, and the run check does once a page
 * reads a run's findings report (docs/web.md). The test machine's checks on the build, its terms rows and the step that
 * sends its secrets stay in the first load, as the workroom's own do.
 */
const FIRST_LOAD = { raw: 1_254_400, brotli: 304_128 };

test("the first load stays within its budget, carries English alone of zod's error messages, and leaves the figure and its footage for later", () => {
  const size = (path: string) => statSync(join(first.out, path)).size;
  const raw = size(first.entry.js) + size(first.entry.css);
  const brotli = size(`${first.entry.js}.br`) + size(`${first.entry.css}.br`);
  assert.ok(raw <= FIRST_LOAD.raw, `the first load is ${raw} bytes, over its budget of ${FIRST_LOAD.raw}`);
  assert.ok(brotli <= FIRST_LOAD.brotli, `the first load is ${brotli} bytes with brotli, over its budget of ${FIRST_LOAD.brotli}`);
  const app = readFileSync(join(first.out, first.entry.js), "utf8");
  // zod's German messages: in the bundle only if every language's are.
  assert.doesNotMatch(app, /Ungültige Eingabe/);
  // zod's schema compiler and its JSON Schema reader, which the page never runs.
  assert.doesNotMatch(app, /does not support async refinements/);
  assert.doesNotMatch(app, /Circular reference not resolved/);
  const figure = first.files.find((f) => /^figure3d\.[A-Z0-9]+\.js$/.test(f.path))!;
  assert.ok(figure, "the figure is a file of its own");
  const player = readFileSync(join(first.out, figure.path), "utf8");
  assert.doesNotMatch(player, /__THREE__|MECH_CLIP|MECH_STILL|https?:\/\//);
  for (const [ext, sha256] of Object.entries(TURN)) {
    const path = `turn.${sha256.slice(0, 8)}.${ext}`;
    assert.equal(first.files.find((f) => f.path === path)?.sha256, sha256, path);
    assert.ok(player.includes(`/web/${path}`), path);
    assert.ok(!app.includes(path), path);
  }
  assert.ok(app.includes(`/web/${figure.path}`) && app.includes(`sha384-${createHash("sha384").update(readFileSync(join(first.out, figure.path))).digest("base64")}`), "the app knows the figure by name and hash");
  assert.doesNotMatch(readFileSync(join(first.out, "index.html"), "utf8"), /figure3d|turn\.[a-f0-9]{8}\./, "the page does not ask for it");
});

test("the workroom's parts are a module of their own that imports nothing, which the app knows by name and hash and the page does not ask for", () => {
  const room = first.files.find((f) => /^workroom\.[A-Z0-9]+\.js$/.test(f.path))!;
  assert.ok(room, "the workroom module is a file of its own");
  const text = readFileSync(join(first.out, room.path), "utf8");
  const app = readFileSync(join(first.out, first.entry.js), "utf8");
  for (const words of ["Add an acceptance check", "Choose the files", "Download the files", "Commands the agent ran", "The workroom stopped while this check ran.", "Run the workroom on Shipped's test machine", "Download the evidence", "Use these values", "Connections it refused"]) {
    assert.ok(text.includes(words), `${words} is in the workroom module`);
    assert.ok(!app.includes(words), `${words} is not in the first load`);
  }
  assert.ok(app.includes("Have the agent work in a workroom"), "the choice itself stays in the app");
  // It takes preact, the app's context and its helpers from the app when it loads, so it carries no copy of them.
  assert.doesNotMatch(text, /\bimport\s*[({"'*]|\bfrom\s*["']/, "it imports nothing");
  assert.match(app, /\.__[kH]\b/);
  assert.doesNotMatch(text, /\.__[kH]\b/, "it holds no preact of its own");
  assert.match(text, /\bbindHost\b/);
  assert.ok(app.includes(`/web/${room.path}`) && app.includes(`sha384-${createHash("sha384").update(readFileSync(join(first.out, room.path))).digest("base64")}`), "the app knows the module by name and hash");
  assert.doesNotMatch(readFileSync(join(first.out, "index.html"), "utf8"), /workroom/, "the page does not ask for it");
});

test("the dashboard and team checkout load together by name and hash when the seats page opens", () => {
  const team = first.files.find((f) => /^team\.[A-Z0-9]+\.js$/.test(f.path))!;
  const text = readFileSync(join(first.out, team.path), "utf8");
  const app = readFileSync(join(first.out, first.entry.js), "utf8");
  for (const words of ["Choose team skills", "Open a team session"]) {
    assert.ok(text.includes(words));
    assert.ok(!app.includes(words));
  }
  assert.doesNotMatch(text, /\bimport\s*[({"'*]|\bfrom\s*["']/);
  assert.ok(app.includes(`/web/${team.path}`) && app.includes(`sha384-${createHash("sha384").update(readFileSync(join(first.out, team.path))).digest("base64")}`));
  assert.ok(!readFileSync(join(first.out, "index.html"), "utf8").includes(team.path));
});

test("seat tools and the schedule review load together, sharing the app's Preact runtime", () => {
  const seat = first.files.find((f) => /^seat\.[A-Z0-9]+\.js$/.test(f.path))!;
  const text = readFileSync(join(first.out, seat.path), "utf8");
  const app = readFileSync(join(first.out, first.entry.js), "utf8");
  for (const words of ["Review recurring work", "Discard draft", "Times in a schedule are at least", "Sign and show the names"]) {
    assert.ok(text.includes(words), words);
    assert.ok(!app.includes(words), words);
  }
  assert.doesNotMatch(text, /\bimport\s*[({"'*]|\bfrom\s*["']|\.__[kH]\b/);
  assert.match(text, /\bbindHost\b/);
  assert.ok(app.includes(`/web/${seat.path}`) && app.includes(`sha384-${createHash("sha384").update(readFileSync(join(first.out, seat.path))).digest("base64")}`));
  assert.ok(!readFileSync(join(first.out, "index.html"), "utf8").includes(seat.path));
});

test("the skill checker is a module of its own that imports nothing, which the app knows by name and hash and the page does not ask for", () => {
  const checker = first.files.find((f) => /^checker\.[A-Z0-9]+\.js$/.test(f.path))!;
  assert.ok(checker, "the checker module is a file of its own");
  const text = readFileSync(join(first.out, checker.path), "utf8");
  const app = readFileSync(join(first.out, first.entry.js), "utf8");
  for (const words of ["runs no code from skills", "ignores the front matter field"]) {
    assert.ok(text.includes(words), `${words} is in the checker module`);
    assert.ok(!app.includes(words), `${words} is not in the first load`);
  }
  // It takes zod, the shims and the manifest's parser from the app as it loads, so it carries no copy of them.
  assert.doesNotMatch(text, /\bimport\s*[({"'*]|\bfrom\s*["']/, "it imports nothing");
  assert.ok(text.includes('Symbol.for("shipped-agents.skill-checker-host")'), "it reads the app's modules where the app puts them");
  assert.ok(app.includes(`/web/${checker.path}`) && app.includes(`sha384-${createHash("sha384").update(readFileSync(join(first.out, checker.path))).digest("base64")}`), "the app knows the module by name and hash");
  assert.doesNotMatch(readFileSync(join(first.out, "index.html"), "utf8"), /checker/, "the page does not ask for it");
});

test("the run check is a module of its own that imports nothing, which the app knows by name and hash and the page does not ask for", () => {
  const check = first.files.find((f) => /^run-check\.[A-Z0-9]+\.js$/.test(f.path))!;
  assert.ok(check, "the run check is a file of its own");
  const text = readFileSync(join(first.out, check.path), "utf8");
  const app = readFileSync(join(first.out, first.entry.js), "utf8");
  for (const words of ["Its body is not the one the desk renders from the record.", "## Requests, in order", "Payments outside these requests"]) {
    assert.ok(text.includes(words), `${words} is in the run check`);
    assert.ok(!app.includes(words), `${words} is not in the first load`);
  }
  // The report page's own words for a run's report stay in the app: only the check waits.
  assert.ok(app.includes("How the desk checked this report"));
  assert.doesNotMatch(text, /\bimport\s*[({"'*]|\bfrom\s*["']/, "it imports nothing");
  assert.ok(app.includes(`/web/${check.path}`) && app.includes(`sha384-${createHash("sha384").update(readFileSync(join(first.out, check.path))).digest("base64")}`), "the app knows the module by name and hash");
  assert.doesNotMatch(readFileSync(join(first.out, "index.html"), "utf8"), /run-check/, "the page does not ask for it");
});

test("hire options, terms, task controls and listing forms load on demand with the shared Preact runtime", () => {
  const app = readFileSync(join(first.out, first.entry.js), "utf8");
  const html = readFileSync(join(first.out, "index.html"), "utf8");
  for (const [prefix, words] of [["start.", "Write a one-off task"], ["list.", "Sign and submit for review"], ["terms.", "Allow the lead to hire one specialist"], ["task.", "Withdrawing sends all of it"]] as const) {
    const file = first.files.find((f) => f.path.startsWith(prefix) && f.path.endsWith(".js"))!;
    const text = readFileSync(join(first.out, file.path), "utf8");
    assert.ok(text.includes(words) && !app.includes(words));
    assert.doesNotMatch(text, /\bimport\s*[({"'*]|\bfrom\s*["']|\.__[kH]\b/);
    assert.match(text, /\bbindHost\b/);
    const integrity = "sha384-" + createHash("sha384").update(text).digest("base64");
    assert.ok(app.includes("/web/" + file.path) && app.includes(integrity));
    assert.ok(!html.includes(file.path));
  }
});

test("deferred modules call nothing the page's policy refuses", () => {
  for (const name of [/^figure3d\.[A-Z0-9]+\.js$/, /^start\.[A-Z0-9]+\.js$/, /^list\.[A-Z0-9]+\.js$/, /^terms\.[A-Z0-9]+\.js$/, /^task\.[A-Z0-9]+\.js$/, /^team\.[A-Z0-9]+\.js$/, /^seat\.[A-Z0-9]+\.js$/, /^workroom\.[A-Z0-9]+\.js$/, /^checker\.[A-Z0-9]+\.js$/, /^run-check\.[A-Z0-9]+\.js$/]) {
    const file = first.files.find((f) => name.test(f.path))!;
    const text = readFileSync(join(first.out, file.path), "utf8");
    for (const call of ["eval(", "new Function", "innerHTML", "outerHTML", "insertAdjacentHTML", "document.write", "importScripts", "new Worker", "createObjectURL", "fetch(", "XMLHttpRequest", "WebSocket", "sendBeacon"]) assert.ok(!text.includes(call), `${file.path}: ${call}`);
  }
});

test("the policy forbids inline script, eval and every foreign origin but the RPC endpoints", () => {
  const csp = contentSecurityPolicy({ rpc: RPC, publicUrl: "https://desk.shippedagents.com" });
  const directives = new Map(csp.split("; ").map((d) => [d.split(" ")[0]!, d.split(" ").slice(1)]));
  assert.deepEqual(directives.get("default-src"), ["'none'"]);
  assert.deepEqual(directives.get("script-src"), ["'self'"]);
  assert.deepEqual(directives.get("style-src"), ["'self'"]);
  assert.deepEqual(directives.get("connect-src"), ["'self'", "https://robinhood.drpc.org", "https://rpc.mainnet.chain.robinhood.com"]);
  assert.deepEqual(directives.get("frame-ancestors"), ["'none'"]);
  assert.deepEqual(directives.get("img-src"), ["'self'", "data:"]);
  assert.deepEqual(directives.get("media-src"), ["'self'"]);
  assert.ok(directives.has("upgrade-insecure-requests"));
  assert.doesNotMatch(csp, /unsafe-inline|unsafe-eval|\*|https:(?!\/\/)/);
  assert.doesNotMatch(contentSecurityPolicy({ rpc: [], publicUrl: "http://localhost:8080" }), /upgrade-insecure-requests/);
  assert.throws(() => contentSecurityPolicy({ rpc: ["wss://x.example"], publicUrl: "https://d.example" }), /http\(s\) URL/);
});

function desk(dir: string, publicUrl = "https://desk.shippedagents.com") {
  const app = new Hono();
  app.get("/seats/:agentId/usage", (c) => c.text("statement"));
  app.get("/v1/config", (c) => c.json({ chainId: 4663 }));
  app.notFound((c) => c.json({ error: "not_found" }, 404));
  const mounted = mountWebapp(app, { dir, rpc: RPC, publicUrl });
  return { app, mounted, get: (path: string, headers: Record<string, string> = {}) => app.request(path, { headers }) };
}

test("the desk serves the app's pages with the policy and headers, and leaves its own paths alone", async () => {
  const { get, mounted } = desk(first.out);
  assert.equal(mounted, true);
  for (const path of ["/", "/hire/run", "/quotes/6f1c0b8e-2d4a-4c3b-9e1f-0a2b3c4d5e6f", "/tasks/6f1c0b8e-2d4a-4c3b-9e1f-0a2b3c4d5e6f/report", "/seats/12", "/seats/12/billing", "/list", "/work"]) {
    const res = await get(path);
    assert.equal(res.status, 200, path);
    assert.match(res.headers.get("content-type")!, /^text\/html/);
    assert.match(res.headers.get("content-security-policy")!, /script-src 'self'/);
    assert.equal(res.headers.get("x-frame-options"), "DENY");
    assert.equal(res.headers.get("referrer-policy"), "no-referrer");
    assert.equal(res.headers.get("x-content-type-options"), "nosniff");
    assert.equal(res.headers.get("cache-control"), "no-cache");
    assert.match(res.headers.get("strict-transport-security")!, /max-age=63072000/);
    assert.match(await res.text(), /<div id="app">/);
  }
  assert.equal(await (await get("/seats/12/usage")).text(), "statement");
  for (const path of ["/seats/12/usage2", "/hire/other", "/tasks/not-a-task", "/v1/nothing", "/index.html"]) assert.equal((await get(path)).status, 404, path);
  assert.equal((await get("/v1/config")).status, 200);
});

test("only a scripted desk's own pages carry the development wallet: not the product's build, and not another desk", async () => {
  const TRACE = /dev-wallet|devwallet|Development wallet/i;
  for (const file of walk(first.out).filter((f) => !/\.(br|gz|ttf|webp)$/.test(f))) assert.doesNotMatch(readFileSync(file, "utf8"), TRACE, relative(first.out, file));
  const sources = ["src", "web"].flatMap((dir) => walk(join(import.meta.dirname, "..", dir))).filter((f) => /\.(ts|tsx|js|css)$/.test(f) && !f.includes(`${join("web", "dist")}`));
  for (const file of sources) assert.doesNotMatch(readFileSync(file, "utf8"), /dev-wallet/, `${relative(join(import.meta.dirname, ".."), file)} reaches the development wallet`);

  const dev = await withDevWallet(first.out, join(root, "dev"), { key: `0x${"11".repeat(32)}`, chainId: 4663, rpc: "http://127.0.0.1:8641", desk: "http://127.0.0.1:8642" });
  const html = readFileSync(join(dev, "index.html"), "utf8");
  const [, name, sri] = html.match(/<script src="\/web\/(dev-wallet\.[0-9a-f]{8}\.js)" integrity="(sha384-[^"]+)"><\/script>\n<script type="module"/) ?? [];
  assert.ok(name, "the wallet's script comes before the app's");
  const script = readFileSync(join(dev, name));
  assert.equal(`sha384-${createHash("sha384").update(script).digest("base64")}`, sri);
  assert.match(script.toString("utf8"), /Development wallet \(fork only\)/);
  assert.equal(webTree(dev), (JSON.parse(readFileSync(join(dev, "manifest.json"), "utf8")) as { tree: string }).tree);

  const scripted = desk(dev, "http://127.0.0.1:8642");
  const plain = desk(first.out, "http://127.0.0.1:8642");
  for (const path of ["/", "/hire"]) {
    const [ours, theirs] = [await scripted.get(path, { "accept-encoding": "br, gzip" }), await plain.get(path, { "accept-encoding": "br, gzip" })];
    assert.equal(ours.headers.get("content-security-policy"), theirs.headers.get("content-security-policy"), "the scripted desk's policy is the product's");
    assert.ok((await ours.text()).includes(`/web/${name}`), `${path} on the scripted desk`);
    assert.doesNotMatch(await theirs.text(), TRACE, `${path} on another desk`);
  }
  const served = await scripted.get(`/web/${name}`);
  assert.equal(served.status, 200);
  assert.match(served.headers.get("content-type")!, /^text\/javascript/);
  assert.equal((await plain.get(`/web/${name}`)).status, 404);
});

test("assets are content-hashed, cached for a year, and served compressed when the browser asks", async () => {
  const { get } = desk(first.out);
  const js = `/web/${first.entry.js}`;
  const plain = await get(js);
  assert.equal(plain.headers.get("content-encoding"), null);
  assert.equal(plain.headers.get("cache-control"), "public, max-age=31536000, immutable");
  assert.match(plain.headers.get("content-type")!, /^text\/javascript/);
  const bytes = Buffer.from(await plain.arrayBuffer());
  assert.ok(bytes.equals(readFileSync(join(first.out, first.entry.js))));
  const br = await get(js, { "accept-encoding": "gzip, deflate, br" });
  assert.equal(br.headers.get("content-encoding"), "br");
  assert.equal(br.headers.get("vary"), "accept-encoding");
  assert.ok(brotliDecompressSync(Buffer.from(await br.arrayBuffer())).equals(bytes));
  assert.equal((await get(js, { "accept-encoding": "gzip" })).headers.get("content-encoding"), "gzip");
  assert.deepEqual(await (await get("/web/settings.json")).json(), { rpc: RPC });
  assert.equal((await get("/web/index.html")).status, 404, "the page itself is only served at the app's paths");
  assert.equal((await get("/web/nothing.js")).status, 404);
});

test("the desk serves the site's still and video unchanged and supports single byte ranges for playback", async () => {
  const { get, app } = desk(first.out);
  const clip = `/web/turn.${TURN.mp4.slice(0, 8)}.mp4`;
  const still = `/web/turn.${TURN.webp.slice(0, 8)}.webp`;
  const video = await get(clip, { "accept-encoding": "br, gzip" });
  const image = await get(still, { range: "bytes=0-1" });
  assert.equal(image.headers.get("content-type"), "image/webp");
  assert.equal(video.headers.get("content-type"), "video/mp4");
  assert.equal(video.headers.get("accept-ranges"), "bytes");
  for (const response of [video, image]) {
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("content-encoding"), null);
    assert.equal(response.headers.get("cache-control"), "public, max-age=31536000, immutable");
    assert.equal(response.headers.get("cross-origin-resource-policy"), "same-origin");
  }
  assert.equal(createHash("sha256").update(Buffer.from(await image.arrayBuffer())).digest("hex"), TURN.webp);
  const bytes = Buffer.from(await video.arrayBuffer());
  assert.equal(createHash("sha256").update(bytes).digest("hex"), TURN.mp4);
  const n = bytes.length;
  for (const [range, start, end] of [["0-1", 0, 1], ["42-99", 42, 99], ["-7", n - 7, n - 1], [`${n - 3}-`, n - 3, n - 1], [`${n - 1}-${n}`, n - 1, n - 1]] as const) {
    const part = await get(clip, { range: `bytes=${range}` });
    assert.equal(part.status, 206, range);
    assert.equal(part.headers.get("content-type"), "video/mp4");
    assert.equal(part.headers.get("accept-ranges"), "bytes");
    assert.equal(part.headers.get("content-range"), `bytes ${start}-${end}/${n}`);
    assert.equal(part.headers.get("content-length"), String(end - start + 1));
    assert.equal(part.headers.get("cross-origin-resource-policy"), "same-origin");
    assert.deepEqual(Buffer.from(await part.arrayBuffer()), bytes.subarray(start, end + 1));
  }
  for (const range of [`bytes=${n}-`, "bytes=8-5", "bytes=-0"]) {
    const bad = await get(clip, { range });
    assert.equal(bad.status, 416);
    assert.equal(bad.headers.get("cache-control"), "no-store");
    assert.equal(bad.headers.get("content-range"), `bytes */${n}`);
    assert.equal((await bad.arrayBuffer()).byteLength, 0);
  }
  for (const range of ["bytes=0-1,4-6", "items=0-1", "bytes=nonsense"]) assert.equal((await get(clip, { range })).status, 200);
  const stale = await get(clip, { range: "bytes=0-1", "if-range": '"earlier"' });
  assert.equal(stale.status, 200);
  assert.equal(stale.headers.get("content-length"), String(n));
  const head = await app.request(clip, { method: "HEAD", headers: { range: "bytes=0-1" } });
  assert.equal(head.status, 200);
  assert.equal(head.headers.get("content-length"), String(n));
  assert.equal((await head.arrayBuffer()).byteLength, 0);
});

test("each font is also served under its name without the hash, for the record pages' stylesheet", async () => {
  const { get } = desk(first.out);
  const hashed = first.files.map((f) => f.path).filter((p) => /^fonts\/[\w-]+\.[A-Z0-9]{8}\.ttf$/.test(p));
  assert.equal(hashed.length, 5);
  for (const path of hashed) {
    const alias = await get(`/web/${path.replace(/\.[A-Z0-9]{8}\.ttf$/, ".ttf")}`);
    assert.equal(alias.status, 200, path);
    assert.equal(alias.headers.get("content-type"), "font/ttf");
    assert.equal(alias.headers.get("cache-control"), "public, max-age=86400");
    assert.ok(Buffer.from(await alias.arrayBuffer()).equals(readFileSync(join(first.out, path))), path);
  }
  for (const [, url] of notFoundPage("x").matchAll(/url\(([^)]+)\)/g)) assert.equal((await get(url!)).status, 200, url);
});

const luminance = (hex: string) => {
  const h = hex.length === 4 ? [...hex.slice(1)].map((c) => c + c).join("") : hex.slice(1, 7);
  const [r, g, b] = [0, 2, 4].map((i) => Number.parseInt(h.slice(i, i + 2), 16) / 255).map((c) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4)) as [number, number, number];
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
};

/** A stylesheet drawn on black: dark only, its surfaces dark, and none of the light theme's paper colours left. */
function assertBlack(name: string, css: string) {
  const schemes = [...css.matchAll(/color-scheme\s*:\s*([^;}]+)/g)].map((m) => m[1]!.trim());
  assert.ok(schemes.length > 0 && schemes.every((s) => s === "dark"), `${name} declares color-scheme: dark and nothing else (${schemes.join(", ")})`);
  assert.doesNotMatch(css, /#(f7f6f2|e4e1da|efe2cf|faf9f6|fff7e6|eef8f1|fdf0ee|fff6e5|f4efe6|fff|ffffff)\b/i, `${name} holds a colour of the light theme`);
  const surfaces = [...css.matchAll(/--(paper|paper-2|paper-3|stock)\s*:\s*(#[0-9a-f]{3,6})\b/gi)];
  assert.ok(surfaces.length > 0, `${name} names its surfaces`);
  for (const [, token, hex] of surfaces) assert.ok(luminance(hex!) < 0.02, `${name}: --${token} ${hex} is not dark`);
  for (const [decl, value] of css.matchAll(/background(?:-color)?\s*:\s*([^;}]+)/g)) {
    for (const [hex] of value!.matchAll(/#[0-9a-f]{3,6}\b/gi)) assert.ok(luminance(hex) < 0.02, `${name}: ${decl}`);
  }
  const body = css.match(/(?:^|[}\s])body\s*\{[^}]*?background(?:-color)?\s*:\s*([^;}]+)/)?.[1]?.trim();
  assert.equal(body, "var(--paper)", `${name} sets the page on --paper`);
}

const styleOf = (html: string) => [...html.matchAll(/<style>([\s\S]*?)<\/style>/g)].map((m) => m[1]!).join("\n");

test("every page and stylesheet the desk serves is drawn on black", () => {
  assertBlack("the web app's stylesheet", readFileSync(join(first.out, first.entry.css), "utf8"));
  const html = readFileSync(join(first.out, "index.html"), "utf8");
  assert.match(html, /<meta name="color-scheme" content="dark">/);
  const theme = html.match(/<meta name="theme-color" content="(#[0-9a-f]{6})">/)![1]!;
  assert.ok(luminance(theme) < 0.02, `theme-color ${theme}`);
  const icon = readFileSync(join(first.out, first.files.find((f) => /^icon\.\w+\.svg$/.test(f.path))!.path), "utf8");
  assert.ok(luminance(icon.match(/<rect [^>]*fill="(#[0-9a-f]{6})"/)![1]!) < 0.02, "the icon sits on a black tile");

  const statement = statementPage(
    { agentId: "12", client: "0x00000000000000000000000000000000000000C1", asOf: 1_800_000_000, markupBps: 0, months: [], bills: [], unbilled: { from: 1_800_000_000, to: 1_800_000_000, charge: "0" }, credit: "0", allSeats: null, topups: [], notices: [] },
    "https://desk.shippedagents.com",
  );
  for (const [name, page] of [["a record page", notFoundPage("Nothing here.")], ["the catalog", catalogPage([])], ["the usage statement", statement]] as const) {
    assert.doesNotMatch(page, /\sstyle="/, `${name} has no inline style attribute`);
    assertBlack(name, styleOf(page));
  }
  assert.doesNotMatch(CHROME_CSS, /background:\s*#(?!0)/, "the shared header and footer sit on black");
});

test("without a build the desk mounts nothing, and a build that claims a desk path is refused", () => {
  const empty = mkdtempSync(join(root, "empty-"));
  assert.equal(desk(empty).mounted, false);
  const claim = mkdtempSync(join(root, "claim-"));
  const manifest = JSON.parse(readFileSync(join(first.out, "manifest.json"), "utf8")) as { routes: string[] };
  for (const f of walk(first.out)) writeFileSync(join(claim, relative(first.out, f).replaceAll("/", "_")), "");
  writeFileSync(join(claim, "index.html"), "<!doctype html>");
  writeFileSync(join(claim, "manifest.json"), JSON.stringify({ ...manifest, routes: [...manifest.routes, "/v1/quotes"], files: [{ path: "index.html", bytes: 15, sha256: "" }] }));
  assert.throws(() => desk(claim), /belongs to the desk/);
});
