import { after, test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { build } from "esbuild";
import { bundleRunner } from "../ops/runner-bundle.ts";
import { bootOf, BUNDLE_NAME, homeOf, jobDir, type Home } from "../runner/home.ts";
import { addImage } from "../runner/images.ts";
import { loadKeys, makeKeys } from "../runner/keys.ts";
import { vfkitArgs } from "../runner/launcher.ts";
import { programArguments } from "../runner/plist.ts";
import { DENIED, realPaths, sandboxProfile, type SandboxPaths } from "../runner/sandbox.ts";
import { scriptedDesk } from "./runner-desk.ts";
import { imageDir } from "./runner-image-dir.ts";

/**
 * The runner's sandbox (runner/sandbox.ts): the profile's text, then on macOS the profile itself under sandbox-exec,
 * with a scratch folder standing in for the user's home. A probe reads and writes where the runner may and may not,
 * the VM launcher starts a stand-in vfkit, vfkit itself parses the runner's arguments, and the bundled runner serves a
 * scripted desk, all sandboxed. vfkit never boots a VM here.
 */
const BOUNDED = { timeout: 60_000 };
const MAC = process.platform === "darwin" && existsSync("/usr/bin/sandbox-exec");
const SKIP = MAC ? false : "sandbox-exec is on macOS only";
const VFKIT = "/opt/homebrew/bin/vfkit";
const ROOT = join(import.meta.dirname, "..");
const cleanups: (() => void)[] = [];
after(() => {
  for (const cleanup of cleanups.reverse()) cleanup();
});

/**
 * A user's home in a scratch folder, its runner's folders made as `install` makes them, and the profile written. The
 * scratch folder is in /tmp, which the profile closes like the home, because the temp folder's long path leaves no room
 * for a job folder's sockets.
 */
function sandboxed() {
  const scratch = realpathSync(mkdtempSync("/tmp/sar-sb-"));
  cleanups.push(() => {
    // An installed image is read-only, as the runner keeps it.
    spawnSync("/bin/chmod", ["-R", "u+w", scratch]);
    rmSync(scratch, { recursive: true, force: true });
  });
  const user = join(scratch, "u");
  const home = homeOf({}, user);
  for (const dir of [home.jobs, home.images, home.tmp, home.logs, home.app]) mkdirSync(dir, { recursive: true, mode: 0o700 });
  const paths = realPaths({ user, home, node: dirname(realpathSync(process.execPath)), profile: home.profile });
  writeFileSync(home.profile, sandboxProfile(paths), { mode: 0o444 });
  return { scratch, user, home, paths };
}

/** Runs `args` under the profile with launchd's cleared environment, in the runner's folder. */
function inSandbox(home: Home, user: string, args: string[], env: Record<string, string> = {}) {
  return spawnSync("/usr/bin/env", ["-i", `HOME=${user}`, "PATH=/usr/bin:/bin:/usr/sbin:/sbin", `TMPDIR=${home.tmp}`, ...Object.entries(env).map(([k, v]) => `${k}=${v}`), "/usr/bin/sandbox-exec", "-f", home.profile, ...args], { cwd: home.root, encoding: "utf8", timeout: 30_000 });
}

test("the profile denies the home and the shared trees first, then lets the runner read its own folder and node, and write only where it serves", () => {
  const user = "/Users/someone";
  const home = homeOf({}, user);
  const paths: SandboxPaths = { user, home, node: "/Users/someone/.local/lib/node-v24/bin", profile: home.profile };
  const text = sandboxProfile(paths);
  const rules = text.split(/\n(?=\()/).slice(1);
  assert.equal(rules[0], "(allow default)");
  assert.equal(rules[1], `(deny file-read* file-write*\n  (subpath "/Users/someone")${DENIED.map((d) => `\n  (subpath "${d}")`).join("")})`);
  assert.equal(rules[2], ["(allow file-read-metadata", ...["/Users", "/Users/someone", "/Users/someone/.local", "/Users/someone/.local/lib", "/Users/someone/.local/lib/node-v24", "/Users/someone/Library", "/Users/someone/Library/Logs"].map((p) => `  (literal "${p}")`)].join("\n") + ")");
  assert.equal(rules[3], `(allow file-read*\n  (subpath "${home.root}")\n  (subpath "/Users/someone/.local/lib/node-v24/bin")\n  (subpath "${home.logs}"))`);
  assert.equal(rules[4], `(allow file-write*\n  (subpath "${home.jobs}")\n  (subpath "${home.tmp}")\n  (subpath "${home.logs}")\n  (literal "${home.state}")\n  (regex #"^\\/Users\\/someone\\/\\.shipped-runner\\/state\\.json\\.[0-9]+\\.tmp$"))`);
  assert.equal(rules[5], `(deny file-write*\n  (subpath "${home.app}")\n  (subpath "${home.keys}")\n  (subpath "${home.images}")\n  (literal "${home.config}")\n  (literal "${home.profile}"))`);
  assert.equal(rules[6], '(allow process-exec (literal "/bin/ps") (with no-sandbox))\n');
  assert.equal(rules.length, 7);
  assert.match(sandboxProfile({ ...paths, user: '/Users/a"b' }), /\(subpath "\/Users\/a\\"b"\)/, "a quote in a path stays inside its string");
});

test("under the profile the runner reads its folder and writes only its jobs, state, logs and temp folder; the home, the shared trees, its app, keys, images, settings and profile stay closed", { ...BOUNDED, skip: SKIP }, () => {
  const { scratch, user, home } = sandboxed();
  makeKeys(home.keys);
  writeFileSync(home.config, "{}\n");
  mkdirSync(join(scratch, "other"));
  writeFileSync(join(scratch, "other", "secret"), "another session's file\n");
  writeFileSync(join(user, "notes.txt"), "the user's own file\n");
  const probe = join(home.app, "probe.mjs");
  writeFileSync(
    probe,
    `import * as fs from "node:fs";
import { execFileSync } from "node:child_process";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
const [root, user, scratch, logs, realHome] = process.argv.slice(2);
const results = {};
const t = (name, fn) => { try { fn(); results[name] = "ok"; } catch (error) { results[name] = error.code ?? error.message; } };
t("read keys", () => fs.readFileSync(root + "/keys/sign.pem"));
t("read settings", () => fs.readFileSync(root + "/config.json"));
t("write jobs", () => fs.writeFileSync(root + "/jobs/x", "x"));
t("write state", () => { fs.writeFileSync(root + "/state.json." + process.pid + ".tmp", "{}"); fs.renameSync(root + "/state.json." + process.pid + ".tmp", root + "/state.json"); });
t("write temp", () => fs.writeFileSync(tmpdir() + "/x", "x"));
t("write logs", () => fs.appendFileSync(logs + "/runner.log", "x"));
t("write keys", () => fs.writeFileSync(root + "/keys/sign.pem", "x"));
t("write app", () => fs.writeFileSync(root + "/app/x", "x"));
t("write images", () => fs.writeFileSync(root + "/images/x", "x"));
t("write settings", () => fs.writeFileSync(root + "/config.json", "{}"));
t("write profile", () => fs.writeFileSync(root + "/sandbox.sb", "(version 1)"));
t("write stop", () => fs.writeFileSync(root + "/STOP", ""));
t("read home", () => fs.readFileSync(user + "/notes.txt"));
t("read other", () => fs.readFileSync(scratch + "/other/secret"));
t("list real home", () => fs.readdirSync(realHome));
t("list users", () => fs.readdirSync("/Users"));
t("write private tmp", () => fs.writeFileSync("/private/tmp/sar-sandbox-probe", "x"));
t("ps", () => { if (!execFileSync("/bin/ps", ["-o", "lstart=", "-p", String(process.pid)]).toString().trim()) throw new Error("empty"); });
const server = createServer();
server.on("error", (error) => { results["listen in jobs"] = error.code; done(); });
server.listen(root + "/jobs/s.sock", () => { results["listen in jobs"] = "ok"; server.close(); done(); });
function done() { process.stdout.write(JSON.stringify(results)); }
`,
  );
  rmSync("/private/tmp/sar-sandbox-probe", { force: true });
  const run = inSandbox(home, user, [process.execPath, probe, home.root, user, scratch, home.logs, homedir()]);
  assert.equal(run.status, 0, run.stderr);
  const results = JSON.parse(run.stdout) as Record<string, string>;
  const open = ["read keys", "read settings", "write jobs", "write state", "write temp", "write logs", "ps", "listen in jobs"];
  const closed = ["write keys", "write app", "write images", "write settings", "write profile", "write stop", "read home", "read other", "list real home", "list users", "write private tmp"];
  assert.deepEqual(Object.fromEntries(open.map((name) => [name, results[name]])), Object.fromEntries(open.map((name) => [name, "ok"])));
  assert.deepEqual(Object.fromEntries(closed.map((name) => [name, results[name]])), Object.fromEntries(closed.map((name) => [name, "EPERM"])));
  assert.equal(existsSync("/private/tmp/sar-sandbox-probe"), false);
});

test("under the profile the VM launcher clones the disks, listens on both sockets and starts vfkit, and vfkit parses the runner's arguments as it does outside", { ...BOUNDED, skip: SKIP }, async () => {
  const { scratch, user, home } = sandboxed();
  const image = join(home.images, "ab".repeat(32));
  mkdirSync(image);
  for (const [name, bytes] of [["rootfs.img", randomBytes(1 << 20)], ["vmlinux", Buffer.alloc(0)], ["initrd.img", Buffer.alloc(0)]] as const) writeFileSync(join(image, name), bytes);
  const job = jobDir(home, "0123456789abcdef".repeat(2));
  const stand = join(home.root, "vfkit");
  writeFileSync(stand, `#!/bin/sh\nprintf '%s\\n' "$@" > '${home.tmp}/args'\n[ -S '${job}/c.sock' ] && [ -S '${job}/n.sock' ] && echo listening > '${home.tmp}/saw'\nexec sleep 30\n`, { mode: 0o755 });
  const driver = join(home.app, "driver.mjs");
  await build({
    stdin: {
      contents: `import { vfkitLauncher } from "./runner/launcher.ts";
import { processStart } from "./runner/machine.ts";
import { existsSync, readFileSync, statSync } from "node:fs";
const [vfkit, image, job, tmp] = process.argv.slice(2);
const launcher = vfkitLauncher({ vfkit, image, cpus: 2, memoryMiB: 3072, workDiskMiB: 1024, rootDiskMiB: 1024, processStart, termMs: 2000 });
const vm = await launcher.start({ instance: "${"0123456789abcdef".repeat(2)}", dir: job, egress: (s) => s.destroy() });
const root = statSync(job + "/root.img").size, work = statSync(job + "/work.img").size;
const alive = (await processStart(vm.pid)) === vm.started;
for (let i = 0; i < 100 && !existsSync(tmp + "/saw"); i++) await new Promise((r) => setTimeout(r, 20));
await vm.destroy();
process.stdout.write(JSON.stringify({ root, work, alive, saw: existsSync(tmp + "/saw"), gone: !existsSync(job), stopped: (await processStart(vm.pid)) === null }));`,
      resolveDir: ROOT,
      loader: "ts",
    },
    bundle: true,
    platform: "node",
    format: "esm",
    target: "node24",
    outfile: driver,
    logLevel: "warning",
  });
  const run = inSandbox(home, user, [process.execPath, driver, stand, image, job, home.tmp]);
  assert.equal(run.status, 0, run.stderr);
  assert.deepEqual(JSON.parse(run.stdout), { root: 1 << 30, work: 1 << 30, alive: true, saw: true, gone: true, stopped: true });
  assert.deepEqual(readFileSync(join(home.tmp, "args"), "utf8").trimEnd().split("\n"), vfkitArgs({ cpus: 2, memoryMiB: 3072, dir: job, image }));

  if (!existsSync(VFKIT)) return;
  // vfkit opens every device and stops at the empty kernel, before any VM exists: the same answer in the sandbox and out.
  const sockets = [createServer(), createServer()];
  mkdirSync(job, { recursive: true, mode: 0o700 });
  for (const [server, name] of [[sockets[0]!, "c.sock"], [sockets[1]!, "n.sock"]] as const) await new Promise<void>((resolve) => server.listen(join(job, name), resolve));
  cleanups.push(() => sockets.forEach((s) => s.close()));
  for (const name of ["root.img", "work.img"]) writeFileSync(join(job, name), Buffer.alloc(0), { flag: "w" });
  execFileSync("/usr/bin/truncate", ["-s", "64m", join(job, "root.img"), join(job, "work.img")]);
  const args = vfkitArgs({ cpus: 1, memoryMiB: 512, dir: job, image });
  const outside = spawnSync(VFKIT, args, { encoding: "utf8", timeout: 20_000 });
  const inside = inSandbox(home, user, [VFKIT, ...args]);
  const last = (text: string) => text.trim().split("\n").at(-1);
  assert.equal(last(inside.stderr + inside.stdout), last(outside.stderr + outside.stdout));
  assert.doesNotMatch(inside.stderr + inside.stdout, /operation not permitted/i);
  const elsewhere = join(scratch, "elsewhere");
  mkdirSync(elsewhere);
  for (const name of ["root.img", "work.img"]) writeFileSync(join(elsewhere, name), Buffer.alloc(1 << 20));
  const denied = inSandbox(home, user, [VFKIT, ...vfkitArgs({ cpus: 1, memoryMiB: 512, dir: elsewhere, image })]);
  assert.match(denied.stderr + denied.stdout, /operation not permitted/i, "the check would see a disk the sandbox closes");
});

test("the bundled runner serves a scripted desk under the profile, launchd's way: cleared environment, beats, state and log", { ...BOUNDED, skip: SKIP }, async () => {
  const { user, home } = sandboxed();
  const bundle = await bundleRunner(join(home.app, BUNDLE_NAME));
  makeKeys(home.keys);
  const keys = loadKeys(home.keys);
  const desk = await scriptedDesk({ pinned: keys.pinned, secret: keys.secret, image: "cd".repeat(32) });
  cleanups.push(() => void desk.close());
  // One vCPU and 1 GiB, which fit the smallest Mac CI runs on (3 cores).
  writeFileSync(home.config, `${JSON.stringify({ desk: desk.url, diskFloorGiB: 16, cpus: 1, memoryMiB: 1024 })}\n`);
  const args = programArguments({ node: process.execPath, bundle, profile: home.profile, home, user, testDesk: true });
  const runner = spawn(args[0]!, args.slice(1), { cwd: home.root, stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, SSH_AUTH_SOCK: "/private/tmp/agent.sock", SAR_CANARY: "1" } });
  cleanups.push(() => void runner.kill("SIGKILL"));
  const stderr: Buffer[] = [];
  runner.stderr!.on("data", (chunk: Buffer) => stderr.push(chunk));
  const exited = once(runner, "exit");
  const beat = await Promise.race([desk.waitBeat(() => true, 30_000), exited.then(() => Promise.reject(new Error(`The runner exited: ${Buffer.concat(stderr).toString()}`)))]);
  assert.equal(beat.version.length > 0, true);
  assert.equal(beat.accepting, false);
  assert.equal(beat.why, "No VM image is installed.");
  const environment = execFileSync("/bin/ps", ["-Eww", "-o", "command=", "-p", String(runner.pid)], { encoding: "utf8" });
  assert.match(environment, /HOME=/);
  for (const leak of ["SSH_AUTH_SOCK", "SAR_CANARY"]) assert.equal(environment.includes(leak), false, `${leak} reached the runner`);
  assert.deepEqual(desk.authFailures, []);
  runner.kill("SIGTERM");
  const [code] = (await exited) as [number | null];
  assert.equal(code, 0, Buffer.concat(stderr).toString());
  const state = JSON.parse(readFileSync(home.state, "utf8")) as { runner: unknown };
  assert.equal(state.runner, null, "the state file was written on the way out");
  const events = readFileSync(join(home.logs, "runner.log"), "utf8").trim().split("\n").map((line) => (JSON.parse(line) as { event: string }).event);
  assert.deepEqual([events[0], events.at(-1)], ["runner_started", "runner_stopped"]);
});

test("the bundled runner's boot check runs under the profile: its folder and record in the jobs folder, through to vfkit, which stops at an empty kernel", { ...BOUNDED, skip: (SKIP || !existsSync(VFKIT)) && "macOS with vfkit" }, async () => {
  const { scratch, user, home } = sandboxed();
  const bundle = await bundleRunner(join(home.app, BUNDLE_NAME));
  // The installed image checks out; its empty kernel is where vfkit stops, before any VM exists.
  const { id } = imageDir(join(scratch, "ci"), { kernel: Buffer.alloc(0) });
  await addImage(join(scratch, "ci"), home.images);
  writeFileSync(home.config, `${JSON.stringify({ image: id, cpus: 1, memoryMiB: 1024 })}\n`);
  const run = inSandbox(home, user, [process.execPath, bundle, "boot"]);
  const said = run.stdout + run.stderr;
  assert.equal(run.status, 1, said);
  assert.match(run.stdout, new RegExp(`^Booting image ${id} as `));
  assert.doesNotMatch(said, /operation not permitted|EPERM|EACCES/i, "nothing the boot check writes is closed to it");
  assert.match(run.stderr, /^(?:vfkit exited as soon as it started: \S|The VM stopped before it connected\. vfkit said: \S)/m, "the failure is vfkit's own");
  const { dir, record } = bootOf(home);
  assert.deepEqual([existsSync(dir), existsSync(record)], [false, false], "the check leaves nothing in the jobs folder");
});
