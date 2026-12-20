/**
 * A runner workroom's guest end to end: the supervisor speaking protocol 2 after the runner's setup, its background
 * commands, its scrubbing, and the browser service driving real headless Chromium against a local test site through a
 * stand-in for the runner's proxy (test/runner-site.ts).
 *
 * The runner CI job runs this file inside the VM image's container as root, with RUNNER_GUEST=vm, so the supervisor
 * runs as it does in the VM: the image's own copy, the VM's uids, the image's Chromium. Anywhere else it runs the
 * supervisor from this checkout as the current user, and skips the browser when Playwright's Chromium is not there.
 *
 *   node --test test/runner-guest.ts                     on a development machine
 *   RUNNER_GUEST=vm node --test test/runner-guest.ts     as root in the image, as CI does
 */
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Readable } from "node:stream";
import { chromium } from "playwright-core";
import { verifyMessage } from "viem";
import { browserResultSchema, manifestSchema, type BrowserResult } from "../src/runner/browser.ts";
import { connect, type Workroom } from "../src/workroom/protocol.ts";
import { CDN, ELSEWHERE, SITE, startSite } from "./runner-site.ts";

const VM = process.env.RUNNER_GUEST === "vm";
const BOUNDED = { timeout: 180_000 };
const SUPERVISOR = VM ? "/opt/guest/supervisor.ts" : new URL("../workroom/supervisor.ts", import.meta.url).pathname;
const BROWSER = VM ? "/opt/guest/browser.mjs" : new URL("../workroom/browser/main.ts", import.meta.url).pathname;
const KEY = "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d";
const PASSWORD = "staging-password-7781";
const SECRETS = { DEPLOYER_KEY: KEY, STAGING_PASSWORD: PASSWORD };
const NO_BROWSER = VM || existsSync(chromium.executablePath()) ? false : "Playwright's Chromium is not installed here: npx playwright-core install chromium.";

const children: ChildProcess[] = [];
const dirs: string[] = [];
let site: Awaited<ReturnType<typeof startSite>>;
before(async () => {
  site = await startSite();
});
after(async () => {
  for (const c of children) if (c.exitCode === null) c.kill("SIGKILL");
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
  await site?.close();
});

/** A line of the supervisor's stdout, taken before the protocol's frames, leaving what follows it unread. */
async function lineFrom(stream: Readable): Promise<string> {
  let held = Buffer.alloc(0);
  for (;;) {
    const chunk = stream.read() as Buffer | null;
    if (chunk === null) {
      if (stream.readableEnded) throw new Error(`the supervisor's output ended before a line: ${held.toString()}`);
      await Promise.race([once(stream, "readable"), once(stream, "end")]);
      continue;
    }
    const at = chunk.indexOf(0x0a);
    if (at < 0) {
      held = Buffer.concat([held, chunk]);
      continue;
    }
    if (at + 1 < chunk.length) stream.unshift(chunk.subarray(at + 1));
    return Buffer.concat([held, chunk.subarray(0, at)]).toString("utf8");
  }
}

/** The folders a VM's boot makes, made again for each guest as `sa-guest prepare` makes them. */
async function prepared() {
  if (!VM) {
    const dir = mkdtempSync(join(tmpdir(), "sa-guest-"));
    dirs.push(dir);
    return { dir, args: ["--plain", dir, "--setup"], work: join(dir, "work"), evidence: join(dir, "evidence") };
  }
  const prep = spawn("/opt/guest/sa-guest", ["prepare"], { stdio: "inherit" });
  assert.equal((await once(prep, "exit"))[0], 0, "sa-guest prepare");
  return { dir: "/", args: ["--vm"], work: "/work", evidence: "/evidence" };
}

/**
 * Waits for the guests before this one to end, killing any still there after 20 s. In the image every guest has the
 * same uids, and one still finishing kills every process of the browser's uid, the next guest's browser included.
 */
async function earlierEnded() {
  for (const c of children) {
    if (c.exitCode !== null || c.signalCode !== null) continue;
    const ended = once(c, "exit");
    const timer = setTimeout(() => c.kill("SIGKILL"), 20_000);
    await ended;
    clearTimeout(timer);
  }
}

/** A guest given its setup: the hello it sent, the answer to the setup, and the workroom said hello to at protocol 2. */
async function guest({ browser = false, network = true, secrets = SECRETS as Record<string, string>, kind = "build" as "build" | "acceptance" } = {}) {
  await earlierEnded();
  const where = await prepared();
  const instance = randomBytes(16).toString("hex");
  const child = spawn(process.execPath, ["--disable-warning=ExperimentalWarning", SUPERVISOR, "serve", ...where.args, "--browser", BROWSER], { stdio: ["pipe", "pipe", "pipe"] });
  children.push(child);
  let log = "";
  child.stderr!.on("data", (chunk: Buffer) => void (log += chunk.toString("utf8")));
  const exit = once(child, "exit").then(([code]) => code as number | null);
  const hello = JSON.parse(await lineFrom(child.stdout!)) as Record<string, unknown>;
  child.stdin!.write(`${JSON.stringify({ type: "setup", instance, kind, until: Math.floor(Date.now() / 1000) + 3600, browser, network, sites: [SITE], secrets })}\n`);
  const setup = JSON.parse(await lineFrom(child.stdout!)) as { type: string; wallet?: string | null; why?: string };
  assert.equal(setup.type, "setup-ok", `${setup.why ?? ""} ${log}`);
  const room = connect({ input: child.stdin!, output: child.stdout! }, instance);
  await room.hello({ commands: 200 }, 2);
  return { ...where, child, room, hello, wallet: setup.wallet ?? null, exit, log: () => log };
}

const text = (b: Buffer) => b.toString("utf8");
const run = async (room: Workroom, command: string, ms = 60_000) => {
  const ran = await room.exec(command, ms);
  return { ...ran, out: text(ran.stdout.head), err: text(ran.stderr.head) };
};

/** One browser action, its result held to the desk's schema. */
async function browse(room: Workroom, action: Record<string, unknown>, ms = 45_000): Promise<BrowserResult> {
  return browserResultSchema.parse(await room.browse(action, ms));
}

/** The entries of a ustar archive with their bodies. */
function untar(tar: Buffer) {
  const files = new Map<string, Buffer>();
  for (let at = 0; at + 512 <= tar.length; ) {
    const h = tar.subarray(at, at + 512);
    if (h.every((b) => b === 0)) break;
    const size = parseInt(h.subarray(124, 136).toString("latin1"), 8);
    const name = h.subarray(0, 100).toString("latin1").replace(/\0.*$/s, "");
    files.set(name, Buffer.from(tar.subarray(at + 512, at + 512 + size)));
    at += 512 + Math.ceil(size / 512) * 512;
  }
  return files;
}

async function archived(room: Workroom, dir: "out" | "evidence") {
  const chunks: Buffer[] = [];
  const answer = await room.archive(256 << 20, (chunk) => void chunks.push(Buffer.from(chunk)), dir);
  return { ...answer, files: untar(Buffer.concat(chunks)) };
}

test("the guest says hello at protocol 2 with its boot time, and a browser workroom's setup answers with the test wallet", { ...BOUNDED, skip: NO_BROWSER }, async () => {
  const g = await guest({ browser: true });
  assert.equal(g.hello.type, "guest");
  assert.equal(g.hello.protocol, 2);
  assert.ok(Number.isInteger(g.hello.bootMs));
  assert.match(g.wallet ?? "", /^0x[0-9a-fA-F]{40}$/);
  await g.room.close();
  assert.equal(await g.exit, 0);
});

test("commands get the proxy and the secrets, and what they print of a secret is replaced by its name", BOUNDED, async () => {
  const g = await guest();
  const env = await run(g.room, `echo "$HTTPS_PROXY $HTTP_PROXY $NO_PROXY $NODE_USE_ENV_PROXY"; printf '%s' "$DEPLOYER_KEY" | wc -c; echo "key $DEPLOYER_KEY"; printf '%s' "$STAGING_PASSWORD" | base64`);
  const lines = env.out.trim().split("\n");
  assert.equal(lines[0], "http://127.0.0.1:3128 http://127.0.0.1:3128 localhost,127.0.0.1 1");
  assert.equal(lines[1]!.trim(), String(KEY.length));
  assert.equal(lines[2], "key [secret:DEPLOYER_KEY]");
  assert.match(lines[3]!, /^\[secret:STAGING_PASSWORD\]/);
  // A value printed a byte at a time, the pieces apart in time, still arrives replaced.
  const slow = await run(g.room, `for c in $(printf '%s' "$DEPLOYER_KEY" | fold -w1); do printf '%s' "$c"; sleep 0.002; done; echo`);
  assert.equal(slow.out, "[secret:DEPLOYER_KEY]\n");
  // curl -v shows the Basic header it sends, the base64 of the user and the password; base64 and hex come wrapped.
  const basic = await run(g.room, `curl -sv -o /dev/null -u "tester:$STAGING_PASSWORD" http://${SITE}/ 2>&1 | grep -i '^> authorization'`);
  assert.match(basic.out, /^> Authorization: Basic [A-Za-z0-9+/]{1,10}\[secret:STAGING_PASSWORD\][A-Za-z0-9+/]?=*\r?\n$/, basic.out);
  const wrapped = await run(g.room, `printf '%s' "$DEPLOYER_KEY" | base64; printf '%s' "$STAGING_PASSWORD" | od -An -tx1 | tr -d ' \\n' | fold -w 17; echo`);
  assert.equal(wrapped.out, "[secret:DEPLOYER_KEY]\n[secret:STAGING_PASSWORD]\n");
  const fetched = await run(g.room, `curl -fsS http://${SITE}/app.js; echo; curl -sS -o /dev/null -w '%{http_code}\\n' http://${ELSEWHERE}/`);
  assert.equal(fetched.out, "window.fromCdn = true;\n403\n", fetched.err);
  // The image's Node, as the job runs it, takes the proxy from the environment. Its fetch() reaches even a plain http
  // host through CONNECT, which the runner's proxy takes only to port 443, so the plain http module is what is shown.
  if (VM) {
    const fromNode = await run(g.room, `node -e 'require("node:http").get("http://${CDN}/app.js", (r) => r.pipe(process.stdout))'`);
    assert.equal(fromNode.out, "window.fromCdn = true;", fromNode.err);
  }
  await g.room.close();
  const none = await guest({ network: false, secrets: {} });
  assert.equal((await run(none.room, `env | grep -ci proxy || true`)).out.trim(), "0");
  await none.room.close();
});

test("a background command outlives the commands around it, logs to /work/.bg, is capped at four, and dies with the workroom", BOUNDED, async () => {
  const g = await guest();
  const first = await g.room.spawn("echo started; echo $DEPLOYER_KEY; exec sleep 300");
  assert.equal(first.n, 1);
  // A command that leaves a child behind: the kill that ends it is the job's, and the background command is not.
  await run(g.room, "sleep 100 & sleep 0.5");
  const log = await run(g.room, "cat .bg/1.log");
  assert.equal(log.out.split("\n")[0], "started");
  assert.equal(log.out.split("\n")[1], "[secret:DEPLOYER_KEY]");
  assert.ok(process.kill(first.pid, 0), "alive after a command killed its own uid's processes");
  if (VM) {
    const who = await run(g.room, `stat -c '%u %g %a' .bg/1.log; ps -o uid=,gid= -p ${first.pid}`);
    assert.deepEqual(who.out.trim().split(/\s+/), ["20001", "20000", "664", "20001", "20000"], "the background uid, the job's group, umask 0002");
    assert.notEqual((await run(g.room, `kill ${first.pid}`)).exit, 0, "the job cannot signal a background command");
  }
  for (const n of [2, 3, 4]) assert.equal((await g.room.spawn("exec sleep 300")).n, n);
  await assert.rejects(g.room.spawn("sleep 1"), (e: { code?: string }) => e.code === "limit");
  await g.room.close();
  assert.equal(await g.exit, 0);
  assert.ok(await gone(first.pid), "killed with the workroom");
});

/** Whether a process is gone, or goes within two seconds: a killed child is reaped by whoever adopts it. */
async function gone(pid: number) {
  for (const until = Date.now() + 2_000; Date.now() < until; await new Promise((resolve) => setTimeout(resolve, 50))) {
    try {
      process.kill(pid, 0);
    } catch {
      return true;
    }
  }
  return false;
}

test("a delivered file holding a secret is withheld from the archive, and the rest is sent", BOUNDED, async () => {
  const g = await guest();
  await run(g.room, `mkdir -p out && echo "deployed with $DEPLOYER_KEY" > out/leak.txt && printf 'fine' > out/ok.txt && printf '%s' "$STAGING_PASSWORD" | base64 > out/encoded.txt`);
  const out = await archived(g.room, "out");
  assert.equal(out.withheld, 2);
  assert.deepEqual([...out.files.keys()], ["ok.txt"]);
  await g.room.close();
});

test("the browser: a first visit on desktop, the page's console and failed requests, an off-site page kept closed", { ...BOUNDED, skip: NO_BROWSER }, async () => {
  const g = await guest({ browser: true });
  const opened = await browse(g.room, { action: "open", session: "home", viewport: "desktop", url: `http://${SITE}/` });
  assert.equal(opened.error, null, opened.error?.message);
  assert.deepEqual([opened.step, opened.session, opened.status, opened.title], [1, "home", 200, "Shipped test site"]);
  assert.equal(opened.screenshot?.name, "home-001.png");
  assert.match(opened.snapshot, /heading "Shipped test site"/);
  assert.deepEqual(opened.checks, { overflowX: false, brokenImages: 1, smallTargets: null, captcha: false });
  assert.ok(opened.console.some((c) => c.level === "error" && c.text.includes("the test site's own console error")));
  assert.ok(opened.console.some((c) => c.level === "warning"));
  assert.ok(opened.failed.some((f) => f.url.endsWith("/missing.png") && f.reason === "HTTP 404"));
  assert.ok(opened.failed.some((f) => f.url.includes(ELSEWHERE) && f.reason === "HTTP 403"), "the proxy refuses a host off the list");
  assert.equal(opened.address, null);

  const clicked = await browse(g.room, { action: "click", session: "home", target: { role: "link", name: "Elsewhere" } });
  assert.equal(clicked.url, `http://${SITE}/`, "the page stays on the site");
  assert.ok(clicked.blocked.some((b) => b.url.startsWith(`http://${ELSEWHERE}`)));
  const gone = await browse(g.room, { action: "goto", session: "home", url: `http://${ELSEWHERE}/` });
  assert.equal(gone.error?.code, "blocked");
  assert.equal((await browse(g.room, { action: "goto", session: "home", url: "file:///etc/passwd" })).error?.code, "blocked");

  const popups = await browse(g.room, { action: "goto", session: "home", url: `http://${SITE}/popup` });
  assert.equal(popups.error, null);
  const away = await browse(g.room, { action: "click", session: "home", target: { text: "Open elsewhere" } });
  assert.ok(away.blocked.some((b) => b.reason.includes("popup")), JSON.stringify(away.blocked));
  assert.equal(away.url, `http://${SITE}/popup`);
  const here = await browse(g.room, { action: "click", session: "home", target: { text: "Open here" } });
  assert.equal(here.url, `http://${SITE}/storage`, "a popup on the site is where the next actions go");
  assert.equal((await browse(g.room, { action: "click", session: "home", target: { text: "Nothing like this" } }, 6_000)).error?.code, "not_found");
  assert.equal((await browse(g.room, { action: "look", session: "nobody" })).error?.code, "no_session");
  await g.room.close();
});

test("the browser on a phone: overflow, small tap targets and broken images are counted, and a returning visit keeps its storage", { ...BOUNDED, skip: NO_BROWSER }, async () => {
  const g = await guest({ browser: true });
  const phone = await browse(g.room, { action: "open", session: "phone", viewport: "phone", url: `http://${SITE}/checks` });
  assert.equal(phone.error, null, phone.error?.message);
  assert.equal(phone.checks.overflowX, true);
  assert.ok((phone.checks.smallTargets ?? 0) >= 2, `small targets: ${phone.checks.smallTargets}`);
  assert.equal(phone.checks.brokenImages, 1);
  assert.equal((await browse(g.room, { action: "open", session: "again", viewport: "phone", visit: "returning", url: `http://${SITE}/storage` })).error?.code, "refused", "no phone session has closed");

  const first = await browse(g.room, { action: "open", session: "first", viewport: "desktop", url: `http://${SITE}/storage` });
  assert.match(first.snapshot, /first visit/);
  const closed = await browse(g.room, { action: "close", session: "first" });
  assert.match(closed.video?.name ?? "", /^first\.webm$/);
  assert.ok((closed.video?.bytes ?? 0) > 0);
  const back = await browse(g.room, { action: "open", session: "back", viewport: "desktop", visit: "returning", url: `http://${SITE}/storage` });
  assert.match(back.snapshot, /returning visit/);
  const fresh = await browse(g.room, { action: "open", session: "fresh", viewport: "desktop", visit: "first", url: `http://${SITE}/storage` });
  assert.match(fresh.snapshot, /first visit/);
  await g.room.close();
});

test("the browser's conduct: no text into a password field, a secret only into one, no card fields, no clicks into a captcha", { ...BOUNDED, skip: NO_BROWSER }, async () => {
  const g = await guest({ browser: true });
  await browse(g.room, { action: "open", session: "login", viewport: "desktop", url: `http://${SITE}/login` });
  const typed = await browse(g.room, { action: "fill", session: "login", target: { label: "Password" }, text: "hunter2" });
  assert.equal(typed.error?.code, "refused");
  assert.equal((await browse(g.room, { action: "fill", session: "login", target: { label: "Email" }, secret: "STAGING_PASSWORD" })).error?.code, "refused");
  assert.equal((await browse(g.room, { action: "fill", session: "login", target: { label: "Card number" }, text: "4242424242424242" })).error?.code, "refused");
  assert.equal((await browse(g.room, { action: "fill", session: "login", target: { label: "Security code" }, text: "123" })).error?.code, "refused");
  assert.equal((await browse(g.room, { action: "fill", session: "login", target: { label: "Password" }, secret: "NOT_GIVEN" })).error?.code, "refused");
  assert.equal((await browse(g.room, { action: "fill", session: "login", target: { label: "Email" }, text: "tester@example.com" })).error, null);
  const filled = await browse(g.room, { action: "fill", session: "login", target: { label: "Password" }, secret: "STAGING_PASSWORD" });
  assert.equal(filled.error, null, filled.error?.message);
  const focused = await browse(g.room, { action: "press", session: "login", key: "a" });
  assert.equal(focused.error?.code, "refused", "a key typed into the password field");
  const signed = await browse(g.room, { action: "click", session: "login", target: { role: "button", name: "Sign in" } });
  assert.match(signed.snapshot, new RegExp(`password of ${PASSWORD.length} characters`));
  assert.ok(signed.console.some((c) => c.text === "typed [secret:STAGING_PASSWORD]"), JSON.stringify(signed.console));
  assert.ok(!JSON.stringify(signed).includes(PASSWORD));

  const captcha = await browse(g.room, { action: "goto", session: "login", url: `http://${SITE}/captcha` });
  assert.equal(captcha.checks.captcha, true);
  assert.equal((await browse(g.room, { action: "click", session: "login", target: { selector: "iframe" } })).error?.code, "refused");
  await g.room.close();
});

test("the test wallet signs a sign-in message and refuses a transaction, each request in the result and the evidence", { ...BOUNDED, skip: NO_BROWSER }, async () => {
  const g = await guest({ browser: true });
  const opened = await browse(g.room, { action: "open", session: "dapp", viewport: "desktop", wallet: true, url: `http://${SITE}/wallet` });
  assert.equal(opened.address, g.wallet);
  assert.match(opened.snapshot, /Shipped test wallet com\.shippedagents\.testwallet/);
  const signedIn = await browse(g.room, { action: "click", session: "dapp", target: { role: "button", name: "Sign in with wallet" } });
  assert.deepEqual(signedIn.wallet.map((w) => [w.method, w.decision]), [["eth_requestAccounts", "answered"], ["personal_sign", "signed"]]);
  assert.match(signedIn.wallet[1]!.detail, new RegExp(`^http://${SITE.replaceAll(".", "\\.")}: Sign in to the Shipped test site\\nNonce: 42$`));
  const signature = /0x[0-9a-f]{130}/.exec(signedIn.snapshot)?.[0];
  assert.ok(signature, signedIn.snapshot);
  assert.equal(await verifyMessage({ address: g.wallet as `0x${string}`, message: "Sign in to the Shipped test site\nNonce: 42", signature: signature as `0x${string}` }), true);
  const sent = await browse(g.room, { action: "click", session: "dapp", target: { role: "button", name: "Send a transaction" } });
  assert.deepEqual(sent.wallet.map((w) => [w.method, w.decision]), [["eth_sendTransaction", "refused"]]);
  assert.match(sent.snapshot, /refused 4001: The Shipped test wallet signs sign-in messages only\./);

  const finished = await browse(g.room, { action: "finish" });
  assert.equal(finished.error, null);
  const evidence = await archived(g.room, "evidence");
  assert.equal(evidence.withheld, 0);
  const manifest = manifestSchema.parse(JSON.parse(evidence.files.get("manifest.json")!.toString("utf8")));
  assert.equal(manifest.wallet, g.wallet);
  for (const file of manifest.files) assert.equal(createHash("sha256").update(evidence.files.get(file.name)!).digest("hex"), file.sha256, file.name);
  assert.deepEqual(manifest.files.map((f) => f.kind).sort(), ["log", "screenshot", "screenshot", "screenshot", "video"]);
  const log = evidence.files.get("browser.jsonl")!.toString("utf8").trim().split("\n").map((line) => JSON.parse(line) as Record<string, unknown>);
  assert.ok(log.some((e) => e.kind === "wallet" && e.method === "eth_sendTransaction" && e.decision === "refused" && e.origin === `http://${SITE}`));
  if (VM) assert.notEqual((await run(g.room, "touch /evidence/planted")).exit, 0, "the job cannot write the evidence");
  await g.room.close();
});

test("evidence: every screenshot named by session and step, a video per closed session, and nothing that holds a secret", { ...BOUNDED, skip: NO_BROWSER }, async () => {
  const g = await guest({ browser: true });
  await browse(g.room, { action: "open", session: "a", viewport: "desktop", url: `http://${SITE}/` });
  await browse(g.room, { action: "open", session: "b", viewport: "phone", url: `http://${SITE}/login` });
  await browse(g.room, { action: "fill", session: "b", target: { label: "Password" }, secret: "STAGING_PASSWORD" });
  await browse(g.room, { action: "close", session: "a" });
  await browse(g.room, { action: "finish" });
  const names = readdirSync(g.evidence).sort();
  assert.deepEqual(names, ["a-001.png", "a-004.png", "a.webm", "b-002.png", "b-003.png", "b.webm", "browser.jsonl", "manifest.json"]);
  assert.ok(!readFileSync(join(g.evidence, "browser.jsonl"), "utf8").includes(PASSWORD));
  await g.room.close();
});

test("Foundry with no network: the image's solc builds and tests a project, and a flow on anvil in the background prints each transaction", { ...BOUNDED, skip: VM ? false : "Foundry is checked in the image, where its arm64 build and solc are." }, async () => {
  const g = await guest({ network: false, secrets: { DEPLOYER_KEY: KEY } });
  const fixture = new URL("./fixtures/runner/foundry/", import.meta.url).pathname;
  const files = { "foundry.toml": "foundry.toml", "Counter.sol": "src/Counter.sol", "Counter.t.sol": "test/Counter.t.sol", "flow.sh": "flow.sh" };
  for (const [name, path] of Object.entries(files)) {
    const bytes = readFileSync(join(fixture, path));
    await g.room.put(name, bytes.length, createHash("sha256").update(bytes).digest("hex"), [bytes]);
  }
  const placed = await run(g.room, Object.entries(files).map(([name, path]) => `install -D -m 0644 /in/${name} foundry/${path}`).join(" && "));
  assert.equal(placed.exit, 0, placed.err);
  const built = await run(g.room, "cd foundry && forge build", 180_000);
  assert.equal(built.exit, 0, built.out + built.err);
  assert.match(built.out, /Compiler run successful/);
  const tested = await run(g.room, "cd foundry && forge test", 180_000);
  assert.equal(tested.exit, 0, tested.out + tested.err);
  assert.match(tested.out, /2 passed; 0 failed/);
  const anvil = await g.room.spawn("exec anvil --port 8545");
  const ready = await run(g.room, "for i in $(seq 100); do cast chain-id --rpc-url http://127.0.0.1:8545 2>/dev/null && exit 0; sleep 0.2; done; exit 1");
  assert.equal(ready.out.trim(), "31337", ready.err);
  const flow = await run(g.room, "cd foundry && bash flow.sh", 120_000);
  assert.equal(flow.exit, 0, flow.out + flow.err);
  const lines = flow.out.trim().split("\n");
  assert.deepEqual(lines.map((line) => line.split(" ")[0]), ["deploy", "increment", "increment", "set", "number"]);
  for (const line of lines.slice(0, 4)) assert.match(line, /^\w+ 0x[0-9a-f]{64}$/);
  assert.equal(lines[4], "number 42");
  assert.ok(!flow.out.includes(KEY.slice(2)) && !flow.err.includes(KEY.slice(2)), "the deployer's key never shows");
  const log = await run(g.room, "grep -c eth_sendRawTransaction .bg/1.log || true");
  assert.ok(Number(log.out.trim()) >= 4, `anvil logged ${log.out.trim()} transactions`);
  await g.room.close();
  assert.ok(await gone(anvil.pid), "anvil ends with the workroom");
});
