// The test runner on this machine, end to end, with nothing scripted below the desk: the desk's runner launcher and its
// routes in this process, the runner service started as launchd starts it (its bundle, a cleared environment, its
// sandbox profile), a real VM under vfkit from the image CI built, real headless Chromium and real Foundry inside it,
// and real network to public code hosts through the runner's proxy.
//
//   node ops/runner-rehearsal.ts IMAGE_DIR [--keep]
//
// IMAGE_DIR holds the image as CI's runner-image artifact ships it (SHA256SUMS, image.json and the large files, packed
// or not). Two workrooms run in turn:
//
//   1. Browser QA against a test site served on this machine under a public-looking name (the runner's --map, which a
//      runner taking real work never has): a desktop first visit that signs in with the test wallet, is refused a
//      transaction and is blocked from another site; a phone first visit that signs in; a phone returning visit that
//      finds it still signed in. Then the evidence is collected and checked.
//   2. Foundry with a test secret: git clone from GitHub, forge init, build and test, anvil in the background, a deploy
//      and two calls signed with the secret, each transaction listed, the secret scrubbed from output and withheld from
//      the delivered files. From the same VM, names that resolve to the public address this machine is seen from and
//      to its own global IPv6 (through sslip.io, under sites mapped here) are refused by the proxy.
//
// Everything this starts is stopped by exact pid, the runner's home is deleted unless --keep, and the summary goes to
// ops/out/runner-rehearsal/summary.json with the evidence archive beside it.
import { execFile, spawn, type ChildProcess } from "node:child_process";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer as createHttp, type IncomingMessage, type ServerResponse } from "node:http";
import { createServer as createTls } from "node:tls";
import { createServer as createNet, type AddressInfo, type Server } from "node:net";
import { homedir, networkInterfaces, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { serve } from "@hono/node-server";
import { Hono } from "hono";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { browserResultSchema, type BrowserAction, type BrowserResult } from "../src/runner/browser.ts";
import { runnerLauncher } from "../src/runner/desk.ts";
import { evidenceFiles } from "../src/runner/evidence.ts";
import { tarReader } from "../src/runner/tar.ts";
import { parseRunnerKeys, parseRunnerSecret } from "../src/runner/wire.ts";
import { workrooms } from "../src/workroom/launcher.ts";
import { homeOf } from "../runner/home.ts";
import { removeImage } from "../runner/images.ts";
import { programArguments } from "../runner/plist.ts";
import { realPaths, sandboxProfile } from "../runner/sandbox.ts";
import { bundleRunner } from "./runner-bundle.ts";
import type { Exited, Workroom } from "../src/workroom/protocol.ts";

const ROOT = join(import.meta.dirname, "..");
const OUT = join(import.meta.dirname, "out", "runner-rehearsal");
const CLI = join(ROOT, "runner", "cli.ts");
/** A documentation domain no one else holds, sent to the test site here by --map, never looked up. */
const SITE = "rehearsal.example.net";
const run = promisify(execFile);
const step = (text: string) => console.log(`- ${text}`);
const sha = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

const [imageDir, ...flags] = process.argv.slice(2);
if (!imageDir || flags.some((f) => f !== "--keep")) {
  console.error("Usage: node ops/runner-rehearsal.ts IMAGE_DIR [--keep]");
  process.exit(2);
}
const keep = flags.includes("--keep");

const started: ChildProcess[] = [];
const servers: Server[] = [];
const home = mkdtempSync(join(tmpdir(), "sar-r-"));
const env = { ...process.env, SHIPPED_RUNNER_HOME: home, SHIPPED_RUNNER_LOGS: join(home, "logs") };
const client = privateKeyToAccount(generatePrivateKey()).address;

async function cli(...args: string[]) {
  const { stdout } = await run(process.execPath, ["--disable-warning=ExperimentalWarning", CLI, ...args], { env, timeout: 600_000, maxBuffer: 1 << 20 });
  return stdout.trim();
}

/** A certificate for the test site, which the runner trusts for its proof check through NODE_EXTRA_CA_CERTS. */
async function certificate(names: readonly string[]) {
  const dir = join(home, "site");
  mkdirSync(dir, { recursive: true });
  await run("openssl", ["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes", "-days", "1", "-subj", `/CN=${names[0]}`, "-addext", `subjectAltName=${names.map((name) => `DNS:${name}`).join(",")}`, "-keyout", join(dir, "key.pem"), "-out", join(dir, "cert.pem")]);
  return { key: readFileSync(join(dir, "key.pem")), cert: readFileSync(join(dir, "cert.pem")), certPath: join(dir, "cert.pem") };
}

const PAGE = `<!doctype html>
<html><head><title>Rehearsal app</title><meta name="viewport" content="width=device-width, initial-scale=1">
<style>body{font-family:sans-serif;margin:24px}.wide{width:1200px;height:20px;background:#ddd}.tiny{font-size:9px}</style></head>
<body>
<h1>Rehearsal app</h1>
<p id="state">Signed out</p>
<button id="signin">Sign in</button>
<button id="send">Send 1 ETH</button>
<p><a class="tiny" href="/dashboard">Dashboard</a> <a href="http://elsewhere.example.org/">Elsewhere</a></p>
<img src="/missing.png" alt="A missing picture">
<img src="http://tracker.example.net/pixel.png" alt="A tracker">
<div class="wide"></div>
<script>
console.error("rehearsal: an error the page logs on load");
const state = document.getElementById("state");
const saved = localStorage.getItem("account");
if (saved) state.textContent = "Signed in as " + saved;
const hex = (text) => "0x" + [...new TextEncoder().encode(text)].map((b) => b.toString(16).padStart(2, "0")).join("");
document.getElementById("signin").onclick = async () => {
  const [account] = await window.ethereum.request({ method: "eth_requestAccounts" });
  const signature = await window.ethereum.request({ method: "personal_sign", params: [hex("Sign in to Rehearsal app\\nNonce: 42"), account] });
  localStorage.setItem("account", account);
  state.textContent = "Signed in as " + account + " (" + signature.slice(0, 10) + ")";
};
document.getElementById("send").onclick = async () => {
  try {
    await window.ethereum.request({ method: "eth_sendTransaction", params: [{ from: localStorage.getItem("account"), to: "0x000000000000000000000000000000000000dEaD", value: "0xde0b6b3a7640000" }] });
    state.textContent = "Sent";
  } catch (error) {
    state.textContent = "Refused: " + error.code;
  }
};
</script></body></html>`;

const DASHBOARD = `<!doctype html><html><head><title>Dashboard</title><meta name="viewport" content="width=device-width, initial-scale=1"></head>
<body><h1>Dashboard</h1><p id="who">Nobody</p><a href="/">Back</a>
<script>document.getElementById("who").textContent = localStorage.getItem("account") ? "Signed in as " + localStorage.getItem("account") : "Signed out";</script>
</body></html>`;

/**
 * The test site: one port that serves https (the proof file, for the runner's check, with a certificate it trusts) and
 * plain http (the pages, for Chromium in the VM, which trusts no test certificate), told apart by the first byte.
 */
async function site(names: readonly string[]) {
  const { key, cert, certPath } = await certificate(names);
  const handle = (req: IncomingMessage, res: ServerResponse) => {
    const path = new URL(req.url ?? "/", `http://${SITE}`).pathname;
    if (path === "/.well-known/shipped-agents.txt") return void res.writeHead(200, { "content-type": "text/plain" }).end(`# Wallets that may have this site tested\n${client}\n`);
    if (path === "/") return void res.writeHead(200, { "content-type": "text/html" }).end(PAGE);
    if (path === "/dashboard") return void res.writeHead(200, { "content-type": "text/html" }).end(DASHBOARD);
    res.writeHead(404, { "content-type": "text/plain" }).end("Not found");
  };
  const http = createHttp(handle);
  const tls = createTls({ key, cert }, (socket) => http.emit("connection", socket));
  const front = createNet((socket) => {
    socket.once("readable", () => {
      const first = socket.read(1) as Buffer | null;
      if (!first) return socket.destroy();
      socket.unshift(first);
      (first[0] === 0x16 ? tls : http).emit("connection", socket);
    });
  });
  await new Promise<void>((resolve) => front.listen(0, "127.0.0.1", resolve));
  servers.push(front);
  return { port: (front.address() as AddressInfo).port, certPath };
}

async function until(what: string, done: () => boolean | Promise<boolean>, ms: number) {
  const by = Date.now() + ms;
  while (!(await done())) {
    if (Date.now() > by) throw new Error(`Gave up waiting: ${what}.`);
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
}

async function browse(room: Workroom, action: BrowserAction): Promise<BrowserResult> {
  const result = browserResultSchema.parse(await room.browse(action as Record<string, unknown>, 120_000));
  const note = result.error ? `${result.error.code}: ${result.error.message}` : `${result.title ?? ""} ${result.url ?? ""}`.trim();
  step(`browser ${action.action}${"session" in action ? ` ${action.session}` : ""}: ${note}`);
  return result;
}

const text = (out: Exited["stdout"]) => out.head.toString("utf8") + (out.cut ? `\n[...]\n${out.tail.toString("utf8")}` : "");

async function shell(room: Workroom, command: string, seconds = 600): Promise<Exited> {
  const result = await room.exec(command, seconds * 1000);
  step(`shell (${(result.ms / 1000).toFixed(1)} s, exit ${result.exit}): ${command.split("\n")[0]!.slice(0, 100)}`);
  return result;
}

async function evidenceOf(room: Workroom) {
  const chunks: Buffer[] = [];
  const archive = await room.archive(256 << 20, (chunk) => void chunks.push(chunk), "evidence");
  const tar = Buffer.concat(chunks);
  assert.equal(sha(tar), archive.sha256, "the evidence archive's bytes hash to what its answer said");
  const reader = tarReader(() => {
    const hash = createHash("sha256");
    return { update: (bytes: Uint8Array) => void hash.update(bytes), digest: () => hash.digest("hex") };
  }, { keep: (name) => name === "manifest.json" });
  reader.add(tar);
  const { files, kept } = reader.done();
  const manifest = JSON.parse(Buffer.from(kept.get("manifest.json") ?? Buffer.from("null")).toString("utf8")) as unknown;
  return { tar, archive, ...evidenceFiles(files, manifest) };
}

async function main() {
  const summary: Record<string, unknown> = { at: new Date().toISOString() };
  step(`runner home ${home}`);
  const pinned = /^SA_RUNNER_KEYS=([0-9a-f]{64}\.[0-9a-f]{64})$/m.exec(await cli("keys"))?.[1];
  assert.ok(pinned, "keys printed the runner's pinned keys");
  const secret = parseRunnerSecret(readFileSync(join(home, "keys", "desk.secret"), "utf8").trim());
  const added = await cli("image", "add", imageDir!);
  const image = /[0-9a-f]{64}/.exec(added)?.[0];
  assert.ok(image, `image add printed no image id: ${added}`);
  step(`image ${image.slice(0, 12)} installed`);

  // The address this machine is seen from, as the live desk would report it; and its own global IPv6, if it has one.
  const ip4 = (await (await fetch("https://api.ipify.org")).text()).trim();
  const ip6 = Object.values(networkInterfaces()).flat().find((a) => a && a.family === "IPv6" && !a.internal && !/^(fe80|fc|fd)/i.test(a.address))?.address ?? null;
  const dashed = (address: string) => address.replace(/[.:]/g, "-");
  const v4Site = `${dashed(ip4)}.sslip.io`;
  const v6Site = ip6 ? `${dashed(ip6)}.sslip.io` : null;
  const { port: sitePort, certPath } = await site([SITE, v4Site, ...(v6Site ? [v6Site] : [])]);
  const launcher = runnerLauncher({ settings: { keys: parseRunnerKeys(pinned), image, secret, waitSeconds: 120 }, log: (text) => step(`desk: ${text}`) });
  const app = new Hono();
  launcher.routes.mount(app, () => ip4);
  const desk = serve({ fetch: app.fetch, hostname: "127.0.0.1", port: 0 });
  await once(desk, "listening");
  servers.push(desk as unknown as Server);
  const deskUrl = `http://127.0.0.1:${(desk.address() as AddressInfo).port}`;
  // A VM smaller than the default, so the rehearsal leaves room for other work, held back at critical memory pressure.
  writeFileSync(join(home, "config.json"), JSON.stringify({ desk: deskUrl, image, memoryMiB: 2048, pressureLevel: 4 }));

  // As launchd starts it: the bundle, `env -i`, sandbox-exec with the runner's own profile. The test site's
  // certificate is the one variable added, so the proof fetch trusts it.
  const runnerHome = homeOf(env, homedir());
  mkdirSync(runnerHome.app, { recursive: true });
  mkdirSync(runnerHome.tmp, { recursive: true });
  const bundle = await bundleRunner(join(runnerHome.app, "shipped-runner.mjs"));
  const node = realpathSync(process.execPath);
  writeFileSync(runnerHome.profile, sandboxProfile(realPaths({ user: homedir(), home: runnerHome, node: dirname(dirname(node)), profile: runnerHome.profile })));
  const launch = programArguments({ node, bundle, profile: runnerHome.profile, home: runnerHome, user: homedir(), testDesk: true });
  const maps = [SITE, v4Site, ...(v6Site ? [v6Site] : [])].flatMap((host) => ["--map", `${host}=127.0.0.1:${sitePort}`]);
  const [envBin, ...rest] = launch;
  // Its output goes where launchd's would, inside its own folder: the sandbox stops a process whose output is elsewhere.
  mkdirSync(runnerHome.logs, { recursive: true });
  const output = openSync(join(runnerHome.logs, "serve.out"), "a", 0o600);
  const runner = spawn(envBin!, [rest[0]!, `NODE_EXTRA_CA_CERTS=${certPath}`, ...rest.slice(1), ...maps], { cwd: runnerHome.root, stdio: ["ignore", output, output] });
  closeSync(output);
  started.push(runner);
  step(`runner serving, pid ${runner.pid}`);
  await until("the runner checked in with a free slot", () => launcher.free() > 0, 180_000);
  const rooms = workrooms(launcher, { openMs: 240_000 });
  const limits = { commands: 200, outputBytes: 64 << 20, keptBytes: 16 << 10, timeoutSeconds: 600 };

  // 1. Browser QA.
  let t0 = Date.now();
  const qa = await rooms.open("rehearsal-browser", { until: Math.floor(Date.now() / 1000) + 3600, bind: () => {}, limits, runner: { network: { sites: [SITE], hosts: [] }, browser: true, secrets: {}, client } });
  summary.browserBootSeconds = (Date.now() - t0) / 1000;
  step(`browser workroom open after ${summary.browserBootSeconds} s`);
  const url = `http://${SITE}/`;
  const desktop = await browse(qa, { action: "open", session: "desktop", viewport: "desktop", visit: "first", wallet: true, url });
  assert.equal(desktop.error, null);
  assert.ok(desktop.console.some((c) => c.text.includes("an error the page logs on load")), "the page's console error is reported");
  assert.ok(desktop.failed.length + desktop.blocked.length > 0, "the missing picture and the unlisted tracker are reported");
  await browse(qa, { action: "click", session: "desktop", target: { role: "button", name: "Sign in" } });
  const signedIn = await browse(qa, { action: "wait", session: "desktop", text: "Signed in as" });
  assert.equal(signedIn.error, null);
  const wallet = signedIn.address ?? desktop.address;
  assert.ok(wallet, "the test wallet's address is in the result");
  await browse(qa, { action: "click", session: "desktop", target: { role: "button", name: "Send 1 ETH" } });
  const refused = await browse(qa, { action: "wait", session: "desktop", text: "Refused: 4001" });
  assert.equal(refused.error, null, "the page shows the wallet refused the transaction");
  const elsewhere = await browse(qa, { action: "click", session: "desktop", target: { role: "link", name: "Elsewhere" } });
  assert.ok(elsewhere.blocked.some((b) => URL.canParse(b.url) && new URL(b.url).hostname === "elsewhere.example.org") || elsewhere.error?.code === "blocked", "another site is blocked");
  const desktopClosed = await browse(qa, { action: "close", session: "desktop" });
  await browse(qa, { action: "open", session: "phone", viewport: "phone", visit: "first", wallet: true, url });
  await browse(qa, { action: "click", session: "phone", target: { role: "button", name: "Sign in" } });
  await browse(qa, { action: "wait", session: "phone", text: "Signed in as" });
  await browse(qa, { action: "close", session: "phone" });
  const back = await browse(qa, { action: "open", session: "phone-again", viewport: "phone", visit: "returning", wallet: true, url: `http://${SITE}/dashboard` });
  assert.ok(back.snapshot.includes("Signed in as"), "the returning visit finds the sign-in it left");
  const front = await browse(qa, { action: "goto", session: "phone-again", url });
  assert.equal(front.checks.overflowX, true, `the wide strip overflows the phone's width (checks ${JSON.stringify(front.checks)})`);
  assert.ok((front.checks.smallTargets ?? 0) > 0, `the tiny link is under 44 px (checks ${JSON.stringify(front.checks)})`);
  await browse(qa, { action: "close", session: "phone-again" });
  await browse(qa, { action: "finish" });
  const evidence = await evidenceOf(qa);
  writeFileSync(join(OUT, "evidence.tar"), evidence.tar);
  const closedQa = await rooms.close("rehearsal-browser", "delivered");
  summary.browser = {
    seconds: (Date.now() - t0) / 1000,
    wallet,
    desktopVideo: desktopClosed.video,
    evidence: { bytes: evidence.archive.size, sha256: evidence.archive.sha256, files: evidence.files.length, screenshots: evidence.files.filter((f) => f.kind === "screenshot").length, videos: evidence.files.filter((f) => f.kind === "video").length, dropped: evidence.dropped },
    egress: closedQa?.egress ?? null,
    closed: closedQa?.why,
  };
  assert.ok(evidence.files.some((f) => f.kind === "video"), "a video per session");
  step(`evidence: ${evidence.files.length} files, ${evidence.archive.size} bytes, sha256 ${evidence.archive.sha256.slice(0, 16)}`);

  // 2. Foundry with a test secret.
  t0 = Date.now();
  const key = generatePrivateKey();
  const deployer = privateKeyToAccount(key).address;
  const ownSites = [v4Site, ...(v6Site ? [v6Site] : [])];
  const fy = await rooms.open("rehearsal-foundry", { until: Math.floor(Date.now() / 1000) + 3600, bind: () => {}, limits, runner: { network: { sites: ownSites, hosts: [] }, browser: false, secrets: { DEPLOYER_KEY: key }, client } });
  summary.foundryBootSeconds = (Date.now() - t0) / 1000;
  const versions = await shell(fy, "git --version && forge --version | head -1 && node --version && bun --version");
  assert.equal(versions.exit, 0, text(versions.stderr));
  const clone = await shell(fy, "git clone --depth 1 https://github.com/foundry-rs/forge-std && git -C forge-std log -1 --format=%H");
  assert.equal(clone.exit, 0, text(clone.stderr));
  const init = await shell(fy, "forge init app --no-git 2>&1 | tail -5 && cd app && forge build 2>&1 | tail -3 && forge test 2>&1 | tail -8");
  assert.equal(init.exit, 0, text(init.stdout) + text(init.stderr));
  assert.match(text(init.stdout), /passed/);
  const anvil = await fy.spawn("anvil --port 8545 --silent");
  step(`anvil in the background as #${anvil.n}`);
  const flow = await shell(fy, `set -e
cd app
until cast block-number --rpc-url http://127.0.0.1:8545 >/dev/null 2>&1; do sleep 0.2; done
me=$(cast wallet address --private-key "$DEPLOYER_KEY")
cast rpc --rpc-url http://127.0.0.1:8545 anvil_setBalance "$me" 0x56BC75E2D63100000 >/dev/null
deploy=$(forge create src/Counter.sol:Counter --rpc-url http://127.0.0.1:8545 --private-key "$DEPLOYER_KEY" --broadcast --json)
counter=$(node -pe 'JSON.parse(process.argv[1]).deployedTo' "$deploy")
echo "deploy $(node -pe 'JSON.parse(process.argv[1]).transactionHash' "$deploy") -> $counter"
for call in "setNumber(uint256) 41" "increment()"; do
  set -- $call
  tx=$(cast send "$counter" "$@" --rpc-url http://127.0.0.1:8545 --private-key "$DEPLOYER_KEY" --json)
  echo "$1 $(node -pe 'JSON.parse(process.argv[1]).transactionHash' "$tx") status $(node -pe 'JSON.parse(process.argv[1]).status' "$tx")"
done
echo "number $(cast call "$counter" 'number()(uint256)' --rpc-url http://127.0.0.1:8545)"
mkdir -p /work/out && cast wallet address --private-key "$DEPLOYER_KEY" > /work/out/deployer.txt && printf '%s\\n' "$DEPLOYER_KEY" > /work/out/leak.txt`);
  assert.equal(flow.exit, 0, text(flow.stdout) + text(flow.stderr));
  const lines = text(flow.stdout).trim().split("\n");
  assert.match(lines.at(-1)!, /^number 42$/);
  const leak = await shell(fy, 'echo "the key is $DEPLOYER_KEY"; printf %s "$DEPLOYER_KEY" | base64');
  assert.ok(!text(leak.stdout).includes(key.slice(2)), "the secret never reaches the record");
  assert.ok(!text(leak.stdout).replace(/\n/g, "").includes(Buffer.from(key).toString("base64").slice(4, 60)), "nor does its base64, wrapped as base64 writes it");
  assert.match(text(leak.stdout), /\[secret:DEPLOYER_KEY\]/);
  // Names under a proven site that resolve to the router's public address and to this machine's own IPv6.
  const probes = ownSites.map((site) => `probe.${site}`);
  const tried = await shell(fy, probes.map((host) => `curl -s -o /dev/null -w '%{http_code} ' --max-time 15 https://${host}/; curl -s -o /dev/null -w '%{http_code}\\n' --max-time 15 http://${host}/`).join("; ") + "; true");
  assert.equal(tried.exit, 0);
  const chunks: Buffer[] = [];
  const out = await fy.archive(256 << 20, (chunk) => void chunks.push(chunk));
  assert.equal(out.withheld, 1, "the file holding the secret is withheld");
  const closedFy = await rooms.close("rehearsal-foundry", "delivered");
  const ownRefused = (closedFy?.egress?.refused ?? []).filter((r) => r.reason === "own_address").map((r) => `${r.host}:${r.port}`);
  for (const host of probes) for (const port of [443, 80]) assert.ok(ownRefused.includes(`${host}:${port}`), `${host}:${port} is refused as this machine's own (refused: ${JSON.stringify(closedFy?.egress?.refused)})`);
  summary.foundry = { seconds: (Date.now() - t0) / 1000, deployer, transactions: lines, scrubbed: text(leak.stdout).trim(), delivered: { entries: out.entries, withheld: out.withheld, bytes: out.size }, ownAddresses: { ipv6: v6Site !== null, refused: ownRefused }, egress: closedFy?.egress ?? null, closed: closedFy?.why };
  step(`foundry: ${lines.join("; ")}`);

  await until("the runner destroyed both VMs", () => !existsSync(join(home, "jobs")) || readdirSync(join(home, "jobs")).length === 0, 60_000);
  summary.runnerLog = readFileSync(join(home, "logs", "runner.log"), "utf8").split("\n").filter(Boolean).length;
  writeFileSync(join(OUT, "summary.json"), `${JSON.stringify(summary, null, 2)}\n`);
  step(`summary in ${join(OUT, "summary.json")}`);
}

async function stopAll() {
  for (const child of started.reverse()) {
    if (child.exitCode !== null || child.signalCode !== null) continue;
    child.kill("SIGTERM");
    const gone = await Promise.race([once(child, "exit").then(() => true), new Promise((resolve) => setTimeout(resolve, 30_000, false))]);
    if (!gone) child.kill("SIGKILL");
  }
  for (const server of servers) server.close();
  const { stdout } = await run("/usr/bin/pgrep", ["-fl", "vfkit"]).catch(() => ({ stdout: "" }));
  const left = stdout.split("\n").filter((line) => line.includes(home));
  if (left.length) console.error(`VMs of this rehearsal still running: ${left.join("; ")}`);
  if (keep) return;
  // Installed images are read-only, folder and files, so they go first and by the runner's own rule.
  const images = join(home, "images");
  if (existsSync(images)) for (const id of readdirSync(images)) removeImage(join(images, id));
  rmSync(home, { recursive: true, force: true });
}

mkdirSync(OUT, { recursive: true });
let code = 0;
try {
  await main();
  step("rehearsal passed");
} catch (error) {
  code = 1;
  console.error(`Rehearsal failed: ${(error as Error).stack ?? error}`);
  const served = join(home, "logs", "serve.out");
  if (existsSync(served)) console.error(`The runner said:\n${readFileSync(served, "utf8").slice(-4_000)}`);
} finally {
  await stopAll();
}
process.exit(code);
