import { after, test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { zstdCompressSync } from "node:zlib";
import { parseRunnerKeys } from "../src/runner/wire.ts";
import { main, parseMaps } from "../runner/cli.ts";
import { configSchema, deskRefusal, diskRefusal, loadConfig, machineRefusal, RUNNER_USER } from "../runner/config.ts";
import { homeOf, jobDir, socketsOf } from "../runner/home.ts";
import { addImage, imageCheck, imageIdOf, removeImage, verifyImage } from "../runner/images.ts";
import { loadKeys } from "../runner/keys.ts";
import { CMDLINE, vfkitArgs, vfkitLauncher } from "../runner/launcher.ts";
import { logger, memoryLog } from "../runner/log.ts";
import { caffeinate, parseSwapUsed, processStart } from "../runner/machine.ts";
import { installPlan, plistArguments, plistText, uninstallPlan } from "../runner/plist.ts";
import { clearLeftovers, readState } from "../runner/state.ts";

const BOUNDED = { timeout: 30_000 };
const dirs: string[] = [];
const children: ReturnType<typeof spawn>[] = [];
after(() => {
  for (const child of children) child.kill("SIGKILL");
  for (const dir of dirs) {
    for (const images of [join(dir, "images"), join(dir, "h", "images")]) if (existsSync(images)) for (const id of readdirSync(images)) removeImage(join(images, id));
    rmSync(dir, { recursive: true, force: true });
  }
});
const scratch = () => {
  const dir = mkdtempSync(join(tmpdir(), "sar-h-"));
  dirs.push(dir);
  return dir;
};
const sha = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const MAC = { cores: 12, memory: 24 * 2 ** 30 };

test("the settings take an https desk origin, one slot, and no VM bigger than half the cores or a quarter of the memory", () => {
  const dir = scratch();
  const path = join(dir, "config.json");
  assert.deepEqual(loadConfig(path, MAC), { desk: "https://desk.shippedagents.com", image: null, slots: 1, cpus: 2, memoryMiB: 3072, workDiskMiB: 6144, rootDiskMiB: 4096, diskFloorGiB: 20, hardFloorGiB: 6, pressureLevel: 4, vfkit: "/opt/homebrew/bin/vfkit" });
  const refused = (value: unknown, pattern: RegExp, options = {}) => {
    writeFileSync(path, JSON.stringify(value));
    assert.throws(() => loadConfig(path, MAC, options), pattern);
  };
  refused({ desk: "http://desk.shippedagents.com" }, /https only/);
  refused({ desk: "https://desk.shippedagents.com/v1" }, /origin alone/);
  refused({ desk: "https://user:pw@desk.shippedagents.com" }, /origin alone/);
  refused({ desk: "http://10.0.0.2:8080" }, /https only/, { testDesk: true });
  refused({ slots: 2 }, /slots/);
  refused({ cpus: 7 }, /cpus is 7; this Mac has 12 cores, and a VM may take at most 6/);
  refused({ memoryMiB: 8192 }, /at most a quarter of this Mac's memory, 6144 MiB/);
  refused({ vfkit: "vfkit" }, /absolute path/);
  refused({ sloots: 1 }, /sloots|Unrecognized/);
  writeFileSync(path, "{ not json");
  assert.throws(() => loadConfig(path, MAC), /not valid JSON/);
  assert.equal(deskRefusal("http://127.0.0.1:4100", true), null);
  assert.equal(machineRefusal(configSchema.parse({ cpus: 6, memoryMiB: 6144 }), MAC), null);
});

test("the take-work disk floor has to leave room for the VM's disks to fill and the hard floor after them", () => {
  const dir = scratch();
  const path = join(dir, "config.json");
  const refused = (value: unknown, pattern: RegExp) => {
    writeFileSync(path, JSON.stringify(value));
    assert.throws(() => loadConfig(path, MAC), pattern);
  };
  refused({ diskFloorGiB: 15 }, /diskFloorGiB is 15; it has to be at least 16: 10 GiB for the VM's disks and the 6 GiB hard floor\./);
  refused({ diskFloorGiB: 20, workDiskMiB: 12_288 }, /at least 22/);
  refused({ hardFloorGiB: 5 }, /hardFloorGiB/);
  refused({ diskFloorGiB: 20, hardFloorGiB: 11 }, /at least 21: 10 GiB for the VM's disks and the 11 GiB hard floor/);
  writeFileSync(path, JSON.stringify({ diskFloorGiB: 16 }));
  assert.equal(loadConfig(path, MAC).diskFloorGiB, 16);
  assert.equal(diskRefusal(configSchema.parse({})), null);
});

test("keys are made once, readable by this user only, and the desk secret is printed only when asked for, to stdout", async () => {
  const dir = scratch();
  const env = { SHIPPED_RUNNER_HOME: join(dir, "h"), SHIPPED_RUNNER_LOGS: join(dir, "logs") };
  const run = async (...args: string[]) => {
    const io = { out: [] as string[], err: [] as string[] };
    const code = await main(args, { out: (l) => io.out.push(l), err: (l) => io.err.push(l) }, env);
    return { code, ...io };
  };
  const first = await run("keys");
  assert.equal(first.code, 0);
  assert.equal(first.out.length, 1);
  const pinned = /^SA_RUNNER_KEYS=(\S+)$/.exec(first.out[0]!)![1]!;
  assert.equal(parseRunnerKeys(pinned).length, 1);
  const keys = join(dir, "h", "keys");
  const secret = readFileSync(join(keys, "desk.secret"), "utf8").trim();
  assert.equal(statSync(keys).mode & 0o777, 0o700);
  for (const name of ["sign.pem", "seal.pem", "desk.secret"]) assert.equal(statSync(join(keys, name)).mode & 0o777, 0o600, name);
  assert.equal([...first.out, ...first.err].join("\n").includes(secret), false, "the secret is not printed unasked");
  const again = await run("keys");
  assert.deepEqual(again.out, first.out, "a second run changes nothing");
  const shown = await run("keys", "--show-secret");
  assert.deepEqual(shown.out, [first.out[0], `SA_RUNNER_SECRET=${secret}`]);
  assert.equal(shown.err.join("\n").includes(secret), false);
  chmodSync(join(keys, "sign.pem"), 0o644);
  assert.throws(() => loadKeys(keys), /sign\.pem can be read by other users\. Run chmod 600 on it\./);
  chmodSync(join(keys, "sign.pem"), 0o600);
  chmodSync(keys, 0o750);
  assert.throws(() => loadKeys(keys), /keys can be opened by other users\. Run chmod 700 on it\./);
  chmodSync(keys, 0o700);
  assert.equal(loadKeys(keys).pinned, pinned);
});

/** A VM image as CI ships it: its four files and SHA256SUMS, the root file system compressed when asked. */
function imageDir(dir: string, { zstd = false, rootfs = randomBytes(1 << 20) } = {}) {
  mkdirSync(dir, { recursive: true });
  const files: Record<string, Buffer> = { "rootfs.img": rootfs, vmlinux: randomBytes(4096), "initrd.img": randomBytes(2048), "image.json": Buffer.from('{"debian":"bookworm"}') };
  for (const [name, bytes] of Object.entries(files)) if (!(zstd && name === "rootfs.img")) writeFileSync(join(dir, name), bytes);
  const sums = Object.entries(files).map(([name, bytes]) => `${sha(bytes)}  ${name}\n`);
  if (zstd) {
    const packed = zstdCompressSync(files["rootfs.img"]!);
    writeFileSync(join(dir, "rootfs.img.zst"), packed);
    sums.push(`${sha(packed)}  rootfs.img.zst\n`);
  }
  const text = Buffer.from(sums.join(""));
  writeFileSync(join(dir, "SHA256SUMS"), text);
  return { id: imageIdOf(text), files };
}

test("an image is installed read-only under the SHA-256 of its SHA256SUMS, and one that does not match is refused", async () => {
  const dir = scratch();
  const images = join(dir, "images");
  const { id, files } = imageDir(join(dir, "ci"));
  assert.deepEqual(await addImage(join(dir, "ci"), images), { id, added: true });
  const installed = join(images, id);
  assert.equal(statSync(installed).mode & 0o777, 0o555);
  assert.equal(statSync(join(installed, "rootfs.img")).mode & 0o777, 0o444);
  assert.ok(readFileSync(join(installed, "rootfs.img")).equals(files["rootfs.img"]!));
  assert.equal(await verifyImage(installed, id), null);
  assert.deepEqual(await addImage(join(dir, "ci"), images), { id, added: false });

  const bad = imageDir(join(dir, "bad"));
  writeFileSync(join(dir, "bad", "vmlinux"), "not the kernel the sums name");
  await assert.rejects(addImage(join(dir, "bad"), images), /vmlinux does not match SHA256SUMS/);
  assert.equal(existsSync(join(images, bad.id)), false);
  assert.deepEqual(readdirSync(images), [id], "a refused image leaves nothing behind");

  chmodSync(installed, 0o755);
  chmodSync(join(installed, "initrd.img"), 0o644);
  writeFileSync(join(installed, "initrd.img"), "changed");
  assert.equal(await verifyImage(installed, id), "initrd.img does not match SHA256SUMS.");
  assert.match((await verifyImage(join(images, "f".repeat(64)), "f".repeat(64)))!, /is not installed/);
});

test("an image whose root file system ships as rootfs.img.zst is unpacked and checked against the uncompressed hash", async () => {
  const dir = scratch();
  const { id, files } = imageDir(join(dir, "ci"), { zstd: true });
  const { added } = await addImage(join(dir, "ci"), join(dir, "images"));
  assert.equal(added, true);
  assert.ok(readFileSync(join(dir, "images", id, "rootfs.img")).equals(files["rootfs.img"]!));
});

test("unpacking stops and leaves nothing behind once a packed file runs past its size, and a plain file over it is refused", async () => {
  const dir = scratch();
  const images = join(dir, "images");
  const src = join(dir, "ci");
  imageDir(src, { zstd: true, rootfs: Buffer.alloc(4 << 20) });
  assert.ok(statSync(join(src, "rootfs.img.zst")).size < 4096, "four MiB of zeros pack into a few hundred bytes");
  const caps = { "rootfs.img": 256 << 10, vmlinux: 1 << 20, "initrd.img": 1 << 20, "image.json": 1 << 10 };
  await assert.rejects(addImage(src, images, { caps }), /^Error: rootfs\.img\.zst unpacks to more than 256 KiB, the most an image's rootfs\.img may be\.$/);
  assert.deepEqual(readdirSync(images), [], "the half-unpacked file went with its folder");
  await assert.rejects(addImage(src, images, { caps: { ...caps, "rootfs.img": 4 << 20, vmlinux: 1024 } }), /^Error: vmlinux is larger than 1 KiB/);
  assert.deepEqual(readdirSync(images), []);
  assert.equal((await addImage(src, images, { caps: { ...caps, "rootfs.img": 4 << 20 } })).added, true, "a file at its cap is taken");
});

test("serve takes --map only with a scripted desk on this machine and SHIPPED_RUNNER_TEST_DESK=1", async () => {
  const dir = scratch();
  const root = join(dir, "h");
  mkdirSync(root, { recursive: true });
  const run = async (desk: string, extra: Record<string, string>) => {
    writeFileSync(join(root, "config.json"), JSON.stringify({ desk, cpus: 1, memoryMiB: 1024 }));
    const err: string[] = [];
    const code = await main(["serve", "--map", "app.example.com=127.0.0.1:8443"], { out: () => {}, err: (line) => err.push(line) }, { SHIPPED_RUNNER_HOME: root, SHIPPED_RUNNER_LOGS: join(dir, "logs"), ...extra });
    return { code, err: err.join("\n") };
  };
  const refusal = /^--map is for a rehearsal against a scripted desk on this machine: it needs SHIPPED_RUNNER_TEST_DESK=1 and a desk at http:\/\/127\.0\.0\.1\. A runner with any other desk refuses it\.$/;
  for (const [desk, env] of [["https://desk.shippedagents.com", {}], ["https://desk.shippedagents.com", { SHIPPED_RUNNER_TEST_DESK: "1" }], ["https://127.0.0.1", { SHIPPED_RUNNER_TEST_DESK: "1" }]] as const) {
    const { code, err } = await run(desk, env);
    assert.equal(code, 1);
    assert.match(err, refusal, `${desk} ${JSON.stringify(env)}`);
  }
  assert.match((await run("http://127.0.0.1:4100", {})).err, /https only/, "a plain http desk needs the test switch before anything else");
  const passed = await run("http://127.0.0.1:4100", { SHIPPED_RUNNER_TEST_DESK: "1" });
  assert.match(passed.err, /keys.sign\.pem is missing/, "the map is let through, and serve goes on to the keys");
});

test("a real desk is served only as the runner's own user; any other login serves only a test desk on this Mac", async () => {
  const dir = scratch();
  const root = join(dir, "h");
  mkdirSync(root, { recursive: true });
  const run = async (argv: string[], desk: string, user: string, extra: Record<string, string> = {}) => {
    writeFileSync(join(root, "config.json"), JSON.stringify({ desk, cpus: 1, memoryMiB: 1024 }));
    const err: string[] = [];
    const code = await main(argv, { out: () => {}, err: (line) => err.push(line) }, { SHIPPED_RUNNER_HOME: root, SHIPPED_RUNNER_LOGS: join(dir, "logs"), ...extra }, user);
    return { code, err: err.join("\n") };
  };
  const refused = await run(["serve"], "https://desk.shippedagents.com", "someone");
  assert.equal(refused.code, 1);
  assert.equal(refused.err, "The runner serves https://desk.shippedagents.com only as _shippedrunner, the hidden user deploy/runner/macos/install-user.sh makes, not as someone. Under any other login it serves only a test desk on this Mac.");
  assert.match((await run(["serve"], "https://desk.shippedagents.com", RUNNER_USER)).err, /keys.sign\.pem is missing/, "as the runner's user, serve goes on to the keys");
  assert.match((await run(["serve"], "http://127.0.0.1:4100", "someone", { SHIPPED_RUNNER_TEST_DESK: "1" })).err, /keys.sign\.pem is missing/, "a test desk on this Mac, under any login");
  assert.equal((await run(["boot"], "https://desk.shippedagents.com", RUNNER_USER)).err, "No VM image is installed. Add one with: shipped-runner image add <dir>");
  const bundle = join(dir, "shipped-runner.mjs");
  writeFileSync(bundle, "");
  const agent = await run(["install", "--bundle", bundle], "https://desk.shippedagents.com", "someone");
  assert.equal(agent.code, 1);
  assert.match(agent.err, /^The launchd agent runs the runner under this login, for a test desk on this Mac\. For https:\/\/desk\.shippedagents\.com, move the runner to its own user: sudo deploy\/runner\/macos\/install-user\.sh/);
});

test("the image check hashes once, then notices a file that changed", BOUNDED, async () => {
  const dir = scratch();
  const { id } = imageDir(join(dir, "ci"));
  await addImage(join(dir, "ci"), join(dir, "images"));
  const installed = join(dir, "images", id);
  const check = imageCheck(installed, id);
  assert.equal(await check(), "The VM image is still being checked.");
  for (let i = 0; i < 100 && (await check()) !== null; i++) await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(await check(), null);
  chmodSync(installed, 0o755);
  chmodSync(join(installed, "image.json"), 0o644);
  writeFileSync(join(installed, "image.json"), '{"debian":"trixie"}');
  assert.match((await check())!, /changed after they were checked/);
});

test("leftovers: only a process whose pid and start time both match is stopped, and every job folder is deleted", BOUNDED, async () => {
  const dir = scratch();
  const spawnSleep = async () => {
    const child = spawn("sleep", ["30"], { stdio: "ignore" });
    children.push(child);
    await once(child, "spawn");
    return { child, pid: child.pid!, started: (await processStart(child.pid!))! };
  };
  const ours = await spawnSleep();
  const reused = await spawnSleep();
  mkdirSync(join(dir, "jobs", "aaaaaaaaaaaa"), { recursive: true });
  writeFileSync(join(dir, "jobs", "aaaaaaaaaaaa", "root.img"), "x");
  const instance = (c: string) => c.repeat(32);
  const state = {
    runner: null,
    vms: [
      { instance: instance("a"), pid: ours.pid, started: ours.started, dir: join(dir, "jobs", "aaaaaaaaaaaa") },
      { instance: instance("b"), pid: reused.pid, started: "Thu Jan  1 00:00:00 1970", dir: "" },
      { instance: instance("c"), pid: 2 ** 22 + 17, started: "Thu Jan  1 00:00:00 1970", dir: "" },
    ],
  };
  const log = memoryLog();
  const exited = once(ours.child, "exit");
  assert.deepEqual(await clearLeftovers({ state, jobs: join(dir, "jobs"), processStart, log, termMs: 2_000 }), { stopped: 1, folders: 1 });
  await exited;
  assert.equal(await processStart(ours.pid), null);
  assert.equal(await processStart(reused.pid), reused.started, "a pid with another start time is another process, left alone");
  assert.deepEqual(readdirSync(join(dir, "jobs")), []);
  assert.deepEqual(readState(join(dir, "missing.json")), { runner: null, vms: [] });
});

test("the launchd agent runs the installed bundle in its sandbox with a cleared environment, at login, again after a failure, never after a clean exit, and never with --map", () => {
  const home = homeOf({ SHIPPED_RUNNER_HOME: "/Users/someone/.shipped-runner", SHIPPED_RUNNER_LOGS: "/Users/someone/Library/Logs/shipped-runner" }, "/Users/someone");
  const launch = { node: "/opt/homebrew/bin/node", bundle: "/Users/someone/.shipped-runner/app/shipped-runner.mjs", profile: "/Users/someone/.shipped-runner/sandbox.sb", home, user: "/Users/someone" };
  const text = plistText(launch);
  const args = [
    "/usr/bin/env",
    "-i",
    "HOME=/Users/someone",
    "PATH=/usr/bin:/bin:/usr/sbin:/sbin",
    "LANG=en_US.UTF-8",
    "TMPDIR=/Users/someone/.shipped-runner/tmp",
    "/usr/bin/sandbox-exec",
    "-f",
    "/Users/someone/.shipped-runner/sandbox.sb",
    "/opt/homebrew/bin/node",
    "/Users/someone/.shipped-runner/app/shipped-runner.mjs",
    "serve",
  ];
  assert.deepEqual(plistArguments(text), args);
  for (const want of [
    "<key>Label</key><string>com.shippedagents.runner</string>",
    `<array>\n${args.map((arg) => `    <string>${arg}</string>\n`).join("")}  </array>`,
    "<key>RunAtLoad</key><true/>",
    "<key>KeepAlive</key>\n  <dict>\n    <key>SuccessfulExit</key><false/>\n  </dict>",
    "<key>ProcessType</key><string>Standard</string>",
    "<key>StandardErrorPath</key><string>/Users/someone/Library/Logs/shipped-runner/launchd.log</string>",
  ])
    assert.ok(text.includes(want), want);
  for (const absent of ["--map", "EnvironmentVariables", "UserName", "SSH_AUTH_SOCK", "SHIPPED_RUNNER_TEST_DESK"]) assert.equal(text.includes(absent), false, absent);
  const moved = homeOf({ SHIPPED_RUNNER_HOME: "/srv/runner" }, "/Users/someone");
  assert.deepEqual(plistArguments(plistText({ ...launch, home: moved })).slice(5, 7), ["TMPDIR=/srv/runner/tmp", "SHIPPED_RUNNER_HOME=/srv/runner"], "a home off the default is named inside env -i");
  assert.ok(plistText({ ...launch, node: "/a&b" }).includes("<string>/a&amp;b</string>"));

  const plist = "/Users/someone/Library/LaunchAgents/com.shippedagents.runner.plist";
  assert.deepEqual(installPlan({ bundle: "/build/shipped-runner.mjs", node: "/opt/homebrew/bin/node", home, uid: 501, user: "/Users/someone", profile: "(version 1)", plist }), [
    { mkdir: "/Users/someone/.shipped-runner/jobs" },
    { mkdir: "/Users/someone/.shipped-runner/images" },
    { mkdir: "/Users/someone/.shipped-runner/tmp" },
    { mkdir: "/Users/someone/Library/Logs/shipped-runner" },
    { copy: ["/build/shipped-runner.mjs", "/Users/someone/.shipped-runner/app/shipped-runner.mjs"] },
    { write: ["/Users/someone/.shipped-runner/sandbox.sb", "(version 1)"], mode: 0o444 },
    { write: [plist, text] },
    { run: ["/bin/launchctl", "bootout", "gui/501/com.shippedagents.runner"], mayFail: true },
    { run: ["/bin/launchctl", "bootstrap", "gui/501", plist] },
  ]);
  assert.deepEqual(uninstallPlan({ home, uid: 501, plist }), [
    { run: ["/bin/launchctl", "bootout", "gui/501/com.shippedagents.runner"], mayFail: true },
    { remove: plist },
    { remove: "/Users/someone/.shipped-runner/app/shipped-runner.mjs" },
    { remove: "/Users/someone/.shipped-runner/sandbox.sb" },
  ]);
});

test("the LaunchDaemon runs as the runner's own user and group, from its root-owned files, with the same wrapping", () => {
  const user = "/private/var/_shippedrunner";
  const prefix = "/usr/local/libexec/shipped-runner";
  const home = homeOf({}, user);
  const text = plistText({ node: `${prefix}/node`, bundle: `${prefix}/shipped-runner.mjs`, profile: `${prefix}/sandbox.sb`, home, user, daemon: "_shippedrunner" });
  assert.ok(text.includes("  <key>Label</key><string>com.shippedagents.runner</string>\n  <key>UserName</key><string>_shippedrunner</string>\n  <key>GroupName</key><string>_shippedrunner</string>\n"));
  assert.deepEqual(plistArguments(text), [
    "/usr/bin/env",
    "-i",
    `HOME=${user}`,
    "PATH=/usr/bin:/bin:/usr/sbin:/sbin",
    "LANG=en_US.UTF-8",
    `TMPDIR=${user}/.shipped-runner/tmp`,
    "/usr/bin/sandbox-exec",
    "-f",
    `${prefix}/sandbox.sb`,
    `${prefix}/node`,
    `${prefix}/shipped-runner.mjs`,
    "serve",
  ]);
  assert.ok(text.includes(`<key>WorkingDirectory</key><string>${user}/.shipped-runner</string>`));
  assert.ok(text.includes(`<key>StandardOutPath</key><string>${user}/Library/Logs/shipped-runner/launchd.log</string>`));
  assert.ok(plistArguments(plistText({ node: "/n", bundle: "/b", profile: "/p", home, user, daemon: "_shippedrunner", testDesk: true })).includes("SHIPPED_RUNNER_TEST_DESK=1"), "CI's scripted desk needs the switch inside env -i");
});

test("vfkit gets block devices, two vsock bridges, a console file and a random source, and no network device or shared folder", () => {
  const dir = "/Users/someone/.shipped-runner/jobs/0123456789ab";
  const args = vfkitArgs({ cpus: 2, memoryMiB: 3072, dir, image: "/Users/someone/.shipped-runner/images/ff" });
  assert.deepEqual(args, [
    "--cpus",
    "2",
    "--memory",
    "3072",
    "--bootloader",
    `linux,kernel=/Users/someone/.shipped-runner/images/ff/vmlinux,initrd=/Users/someone/.shipped-runner/images/ff/initrd.img,cmdline="${CMDLINE}"`,
    "--device",
    `virtio-blk,path=${dir}/root.img`,
    "--device",
    `virtio-blk,path=${dir}/work.img`,
    "--device",
    `virtio-vsock,port=1024,socketURL=${dir}/c.sock,listen`,
    "--device",
    `virtio-vsock,port=1025,socketURL=${dir}/n.sock,listen`,
    "--device",
    `virtio-serial,logFilePath=${dir}/console.log`,
    "--device",
    "virtio-rng",
  ]);
  assert.equal(args.some((a) => /virtio-net|virtio-fs|rosetta|restful|gui/.test(a)), false);
  assert.throws(() => vfkitArgs({ cpus: 2, memoryMiB: 3072, dir: "/a,b", image: "/i" }), /comma or a quote/);
  assert.throws(() => socketsOf(`/${"x".repeat(100)}`), /too deep for a unix socket/);
  assert.equal(jobDir({ jobs: "/j" }, "0123456789abcdef".repeat(2)), "/j/0123456789ab");
});

test("the vfkit launcher clones the root disk, makes a sparse work disk, listens before vfkit starts, and stops it", { ...BOUNDED, skip: process.platform !== "darwin" && "cp -c clones on APFS only" }, async () => {
  const dir = scratch();
  const image = join(dir, "image");
  const { files } = imageDir(image);
  const instance = "0123456789abcdef".repeat(2);
  const job = jobDir({ jobs: join(dir, "jobs") }, instance);
  const fake = join(dir, "vfkit");
  writeFileSync(fake, `#!/bin/sh\nprintf '%s\\n' "$@" > '${dir}/args'\n[ -S '${job}/c.sock' ] && [ -S '${job}/n.sock' ] && echo listening > '${dir}/saw'\nexec sleep 30\n`, { mode: 0o755 });
  const options = { vfkit: fake, image, cpus: 2, memoryMiB: 3072, workDiskMiB: 1024, rootDiskMiB: 1024, processStart, termMs: 2_000 };
  assert.equal(await vfkitLauncher({ ...options, vfkit: join(dir, "missing") }).refusal(), `vfkit is not installed at ${join(dir, "missing")}.`);
  const launcher = vfkitLauncher(options);
  assert.equal(await launcher.refusal(), null);
  const vm = await launcher.start({ instance, dir: job, egress: (socket) => socket.destroy() });
  for (let i = 0; i < 100 && !existsSync(join(dir, "saw")); i++) await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(readFileSync(join(dir, "saw"), "utf8"), "listening\n");
  assert.deepEqual(readFileSync(join(dir, "args"), "utf8").trimEnd().split("\n"), vfkitArgs({ cpus: 2, memoryMiB: 3072, dir: job, image }));
  const root = statSync(join(job, "root.img"));
  assert.equal(root.size, 1024 * 2 ** 20);
  assert.ok(readFileSync(join(job, "root.img")).subarray(0, 1 << 20).equals(files["rootfs.img"]!));
  const work = statSync(join(job, "work.img"));
  assert.equal(work.size, 1024 * 2 ** 20);
  assert.ok(work.blocks * 512 < 1 << 20, "the work disk is sparse");
  assert.equal(await processStart(vm.pid), vm.started);
  await vm.destroy();
  await vm.exited;
  assert.equal(await processStart(vm.pid), null);
  assert.equal(existsSync(job), false);
});

test("the log is JSON lines, moved aside at its size limit with three old files kept", () => {
  const dir = scratch();
  const log = logger(dir, { maxBytes: 400 });
  for (let i = 0; i < 40; i++) log("info", "beat", { n: i, why: null });
  assert.deepEqual(readdirSync(dir).sort(), ["runner.log", "runner.log.1", "runner.log.2", "runner.log.3"]);
  const last = readFileSync(join(dir, "runner.log"), "utf8").trim().split("\n").map((line) => JSON.parse(line) as { level: string; event: string; n: number });
  assert.deepEqual([last.at(-1)!.level, last.at(-1)!.event, last.at(-1)!.n], ["info", "beat", 39]);
  assert.ok(statSync(join(dir, "runner.log.1")).size <= 400);
});

test("one caffeinate holds the Mac awake while any VM runs, and goes with the last", async () => {
  const started: ReturnType<typeof spawn>[] = [];
  const awake = caffeinate(() => {
    const child = spawn("sleep", ["30"], { stdio: "ignore" });
    children.push(child);
    started.push(child);
    return child;
  });
  awake.hold();
  awake.hold();
  awake.release();
  assert.equal(started.length, 1);
  assert.equal(started[0]!.killed, false);
  const gone = once(started[0]!, "exit");
  awake.release();
  await gone;
  awake.release();
  assert.equal(started.length, 1);
});

test("swap use and rehearsal maps are read as the Mac and the operator write them", () => {
  assert.equal(parseSwapUsed("total = 6144.00M  used = 4809.19M  free = 1334.81M  (encrypted)"), 4809.19 * 2 ** 20);
  assert.equal(parseSwapUsed("total = 0.00M  used = 0.00M  free = 0.00M"), 0);
  assert.throws(() => parseSwapUsed("nothing"), /names no swap/);
  assert.deepEqual([...parseMaps(["app.example.com=127.0.0.1:8443"])], [["app.example.com", { address: "127.0.0.1", port: 8443 }]]);
  assert.throws(() => parseMaps(["app.example.com=localhost:8443"]), /host=address:port/);
  assert.throws(() => parseMaps(["printer.local=127.0.0.1:80"]), /not a public internet host/);
});
