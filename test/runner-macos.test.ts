import { after, test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import { bundleRunner } from "../ops/runner-bundle.ts";

/**
 * The scripts that move the runner onto a hidden user of its own (deploy/runner/macos/), up to the step that needs
 * sudo: their syntax under macOS's bash 3.2, shellcheck when it is installed, and each one's dry run, which reads the
 * directory service and changes nothing. CI's macOS job runs them for real (test/runner-daemon.ts).
 */
const BOUNDED = { timeout: 60_000 };
const SCRIPTS = join(import.meta.dirname, "..", "deploy", "runner", "macos");
const INSTALL = join(SCRIPTS, "install-user.sh");
const UNINSTALL = join(SCRIPTS, "uninstall-user.sh");
const COPY_BACK = join(SCRIPTS, "copy-back.sh");
const VFKIT = "/opt/homebrew/bin/vfkit";
const MAC = process.platform === "darwin";
const has = (tool: string) => spawnSync("/usr/bin/which", [tool]).status === 0;
const installed = MAC && spawnSync("/usr/bin/id", ["_shippedrunner"]).status === 0;
const dirs: string[] = [];
after(() => {
  for (const dir of dirs) {
    // Images are kept read-only, as the runner installs them.
    spawnSync("/bin/chmod", ["-R", "u+w", dir]);
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the scripts parse under macOS's bash 3.2 and stop at once on an error", () => {
  for (const script of [INSTALL, UNINSTALL, COPY_BACK]) {
    assert.equal(spawnSync("/bin/bash", ["-n", script]).status, 0, script);
    assert.match(execFileSync("/usr/bin/head", ["-n", "1", script], { encoding: "utf8" }), /^#!\/bin\/bash\n/);
    assert.ok(spawnSync("/usr/bin/grep", ["-qx", "set -euo pipefail", script]).status === 0, `${script} sets -euo pipefail`);
  }
});

test("shellcheck finds nothing in the scripts", { skip: !has("shellcheck") && "shellcheck is not installed" }, () => {
  const run = spawnSync("shellcheck", [INSTALL, UNINSTALL, COPY_BACK], { encoding: "utf8" });
  assert.equal(run.status, 0, run.stdout);
});

test("without sudo and without --dry-run, both scripts refuse before they look at anything", { skip: (!MAC || process.getuid?.() === 0) && "macOS, as a user" }, () => {
  for (const args of [[INSTALL, "--bundle", "/nowhere", "--node", "/nowhere"], [UNINSTALL, "--node", "/nowhere"]]) {
    const run = spawnSync("/bin/bash", args, { encoding: "utf8", env: { PATH: "/usr/bin:/bin:/usr/sbin:/sbin" } });
    assert.equal(run.status, 1);
    assert.match(run.stderr, /: Run it with sudo\.\n$/);
  }
});

test("the install script's dry run makes a hidden user with no admin, no password and no shell, moves the folder, copies what the daemon runs root-owned, and changes nothing", { ...BOUNDED, skip: (!MAC || !existsSync(VFKIT) || installed) && "macOS with vfkit, and no runner user yet" }, async () => {
  const scratch = realpathSync(mkdtempSync(join(tmpdir(), "sar-mac-")));
  dirs.push(scratch);
  const from = join(scratch, "runner");
  mkdirSync(join(from, "keys"), { recursive: true });
  writeFileSync(join(from, "config.json"), "{}\n");
  const bundle = await bundleRunner(join(scratch, "shipped-runner.mjs"));
  const run = spawnSync("/bin/bash", [INSTALL, "--dry-run", "--bundle", bundle, "--node", process.execPath, "--from", from], { encoding: "utf8", env: { PATH: "/usr/bin:/bin:/usr/sbin:/sbin" } });
  assert.equal(run.status, 0, run.stderr);
  const commands = run.stdout.split("\n").filter((line) => line.startsWith("+ "));
  const prefix = "/usr/local/libexec/shipped-runner";
  const want = [
    "+ dscl . -create /Groups/_shippedrunner",
    "+ dscl . -create /Groups/_shippedrunner Password \\*",
    "+ dscl . -create /Users/_shippedrunner",
    "+ dscl . -create /Users/_shippedrunner UserShell /usr/bin/false",
    "+ dscl . -create /Users/_shippedrunner NFSHomeDirectory /private/var/_shippedrunner",
    "+ dscl . -create /Users/_shippedrunner IsHidden 1",
    "+ dscl . -create /Users/_shippedrunner Password \\*",
    "+ chmod 700 /private/var/_shippedrunner",
    // Made the runner's while still in the operator's home: once moved, nothing in it is changed recursively.
    `+ chown -R _shippedrunner:_shippedrunner ${from}`,
    `+ mv ${from} /private/var/_shippedrunner/.shipped-runner`,
    `+ install -m 755 -o root -g wheel ${realpathSync(VFKIT)} ${prefix}/vfkit`,
    `+ install -m 755 -o root -g wheel ${realpathSync(process.execPath)} ${prefix}/node`,
    `+ install -m 644 -o root -g wheel ${bundle} ${prefix}/shipped-runner.mjs`,
    `+ write ${prefix}/sandbox.sb (root:wheel 644)`,
    `+ set vfkit to ${prefix}/vfkit in ${join(from, "config.json")}`,
    "+ write /Library/LaunchDaemons/com.shippedagents.runner.plist (root:wheel 644)",
    "+ launchctl bootstrap system /Library/LaunchDaemons/com.shippedagents.runner.plist",
  ];
  const at = want.map((line) => commands.indexOf(line));
  assert.deepEqual(
    want.filter((_, i) => at[i] === -1),
    [],
    "every step is there",
  );
  assert.deepEqual([...at].sort((a, b) => a - b), at, "in this order");
  assert.ok(commands.some((line) => /^\+ dscl \. -create \/Users\/_shippedrunner UniqueID 4\d\d$/.test(line)), "an id under 500");
  assert.equal(commands.some((line) => /admin|GroupMembership|sharing|-passwd/.test(line)), false, "no admin, no shares, no password set");
  assert.equal(commands.filter((line) => line.startsWith("+ chown -R")).length, 1, "the one recursive chown is of the operator's folder");
  assert.match(run.stdout, /\n(\+ launchctl bootout gui\/\d+\/com\.shippedagents\.runner|  no agent is loaded)\n/);
  assert.match(run.stdout, /A dry run: nothing changed\.\n$/);
  assert.ok(existsSync(join(from, "config.json")), "the folder stayed where it was");
  assert.equal(existsSync("/private/var/_shippedrunner"), false);
});

test("the install script refuses an operator's folder holding a hard-linked file or a symlink before it hands the folder over", { ...BOUNDED, skip: (!MAC || !existsSync(VFKIT) || installed) && "macOS with vfkit, with no runner user" }, async () => {
  const scratch = realpathSync(mkdtempSync(join(tmpdir(), "sar-mac-")));
  dirs.push(scratch);
  const bundle = await bundleRunner(join(scratch, "shipped-runner.mjs"));
  for (const [what, plant] of [["a hard link", (from: string) => linkSync(join(scratch, "elsewhere"), join(from, "keys", "sign.pem"))], ["a symlink", (from: string) => symlinkSync("/etc/hosts", join(from, "keys", "sign.pem"))]] as const) {
    const from = mkdtempSync(join(scratch, "runner-"));
    mkdirSync(join(from, "keys"));
    writeFileSync(join(scratch, "elsewhere"), "a file of the operator's\n");
    plant(from);
    const run = spawnSync("/bin/bash", [INSTALL, "--dry-run", "--bundle", bundle, "--node", process.execPath, "--from", from], { encoding: "utf8", env: { PATH: "/usr/bin:/bin:/usr/sbin:/sbin" } });
    assert.equal(run.status, 1, what);
    assert.match(run.stderr, /keys\/sign\.pem is a symlink or a hard-linked file, which the chown would hand to _shippedrunner\./, what);
    assert.equal(run.stdout.split("\n").some((line) => line.startsWith("+ chown -R")), false, `${what}: no chown`);
  }
});

test("the undo script's dry run on a Mac without the runner's user says there is nothing to undo", { skip: (!MAC || installed) && "macOS, with no runner user" }, () => {
  const run = spawnSync("/bin/bash", [UNINSTALL, "--dry-run", "--node", process.execPath], { encoding: "utf8", env: { PATH: "/usr/bin:/bin:/usr/sbin:/sbin" } });
  assert.equal(run.status, 0, run.stderr);
  assert.equal(run.stdout, "The runner's own user is not installed: nothing to undo.\n");
});

/** A runner's folder as a runner leaves it: its keys, settings and an image, and what it keeps for itself. */
function runnerFolder(root: string): { src: string; image: string } {
  const src = join(root, "runner");
  const image = "ab".repeat(32);
  mkdirSync(join(src, "keys"), { recursive: true });
  for (const key of ["sign.pem", "seal.pem", "desk.secret"]) writeFileSync(join(src, "keys", key), `${key}\n`, { mode: 0o600 });
  writeFileSync(join(src, "config.json"), '{"desk":"https://desk.shippedagents.com"}\n', { mode: 0o600 });
  mkdirSync(join(src, "images", image), { recursive: true });
  for (const file of ["rootfs.img", "vmlinux", "initrd.img", "image.json", "SHA256SUMS"]) writeFileSync(join(src, "images", image, file), `${file}\n`, { mode: 0o444 });
  chmodSync(join(src, "images", image), 0o555);
  mkdirSync(join(src, "images", ".adding-1234"));
  writeFileSync(join(src, "state.json"), '{"runner":null,"vms":[{"instance":"x","pid":1,"started":"now"}]}\n');
  for (const dir of ["jobs/x", "tmp", "app"]) mkdirSync(join(src, dir), { recursive: true });
  writeFileSync(join(src, "jobs", "x", "root.img"), "");
  return { src, image };
}

const copyBack = (src: string, dst: string, check = false) => spawnSync("/bin/bash", [COPY_BACK, ...(check ? ["--check"] : []), src, dst, userInfo().username, execFileSync("/usr/bin/id", ["-gn"], { encoding: "utf8" }).trim()], { encoding: "utf8" });

test("the undo copies back only the keys, the settings and the images, each a new file of the operator's, and leaves state, jobs and tmp behind", { skip: !MAC && "macOS" }, () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "sar-back-")));
  dirs.push(root);
  const { src, image } = runnerFolder(root);
  // What a runner could set on its files to keep a hold on them: an extended attribute and an ACL.
  for (const file of ["keys/sign.pem", "config.json"]) {
    execFileSync("/usr/bin/xattr", ["-w", "com.example.planted", "yes", join(src, file)]);
    execFileSync("/bin/chmod", ["+a", "everyone allow read,write", join(src, file)]);
  }
  // And a file flag: a clone keeps it, and an immutable copy would stop the chown.
  execFileSync("/usr/bin/chflags", ["uchg", join(src, "config.json")]);
  const dst = join(root, "back");
  let run: ReturnType<typeof copyBack>;
  try {
    const check = copyBack(src, dst, true);
    assert.deepEqual([check.status, check.stdout], [0, `  would copy 9 files into ${dst}\n`], check.stderr);
    assert.equal(existsSync(dst), false, "--check copies nothing");
    run = copyBack(src, dst);
  } finally {
    execFileSync("/usr/bin/chflags", ["nouchg", join(src, "config.json")]);
  }
  assert.equal(run.status, 0, run.stderr);
  assert.equal(execFileSync("/usr/bin/stat", ["-f", "%Xf", join(dst, "config.json")], { encoding: "utf8" }).trim(), "0", "the copy carries no file flag");
  assert.equal(run.stdout, `  copied 9 files into ${dst}\n`);
  assert.deepEqual(readdirSync(root).filter((name) => name.includes("copying")), [], "the temporary folder was renamed into place");
  for (const file of ["keys/sign.pem", "config.json", "keys"]) {
    // macOS keeps com.apple.provenance on what a process writes; nothing of the runner's is left.
    assert.deepEqual(execFileSync("/usr/bin/xattr", [join(dst, file)], { encoding: "utf8" }).split("\n").filter((name) => name && name !== "com.apple.provenance"), [], `${file} has no extended attributes`);
    assert.doesNotMatch(execFileSync("/bin/ls", ["-led", join(dst, file)], { encoding: "utf8" }), /\n\s*\d+: /, `${file} has no ACL`);
  }
  assert.deepEqual(readdirSync(dst).sort(), ["config.json", "images", "keys"]);
  assert.deepEqual(readdirSync(join(dst, "keys")).sort(), ["desk.secret", "seal.pem", "sign.pem"]);
  assert.deepEqual(readdirSync(join(dst, "images")), [image], "a half-added image stays behind");
  const mode = (path: string) => (statSync(path).mode & 0o777).toString(8);
  assert.deepEqual([dst, join(dst, "keys"), join(dst, "keys", "sign.pem"), join(dst, "config.json"), join(dst, "images", image), join(dst, "images", image, "rootfs.img")].map(mode), ["700", "700", "600", "600", "555", "444"]);
  for (const file of ["keys/sign.pem", `images/${image}/rootfs.img`]) {
    const [from, to] = [statSync(join(src, file)), statSync(join(dst, file))];
    assert.notEqual(to.ino, from.ino, `${file} is a new file`);
    assert.deepEqual([to.nlink, to.uid], [1, process.getuid!()]);
  }
});

test("the undo refuses a runner's folder with a symlink, a hard link or an odd name where it copies from, and copies nothing", { skip: !MAC && "macOS" }, () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "sar-back-")));
  dirs.push(root);
  const outside = join(root, "sudoers");
  writeFileSync(outside, "a file the runner could not read\n", { mode: 0o440 });
  const cases: [string, (src: string, image: string) => void, RegExp][] = [
    ["a hard link to a file outside", (src) => (unlinkSync(join(src, "keys", "sign.pem")), linkSync(outside, join(src, "keys", "sign.pem"))), /keys\/sign\.pem has another hard link; nothing was copied\.$/],
    ["a hard-linked image file", (src, image) => linkSync(join(src, "images", image, "vmlinux"), join(root, `vmlinux-${Math.random()}`)), /vmlinux has another hard link; nothing was copied\.$/],
    ["a symlinked settings file", (src) => (unlinkSync(join(src, "config.json")), symlinkSync(outside, join(src, "config.json"))), /config\.json is not a plain file; nothing was copied\.$/],
    ["a symlinked keys folder", (src) => (rmSync(join(src, "keys"), { recursive: true }), symlinkSync(root, join(src, "keys"))), /keys is not a plain folder; nothing was copied\.$/],
    ["a symlink in an image", (src, image) => (chmodSync(join(src, "images", image), 0o755), unlinkSync(join(src, "images", image, "rootfs.img")), symlinkSync(outside, join(src, "images", image, "rootfs.img"))), /rootfs\.img is not a plain file; nothing was copied\.$/],
    ["an odd name in an image", (src, image) => (chmodSync(join(src, "images", image), 0o755), writeFileSync(join(src, "images", image, "two words"), "")), /two words is not a name an image holds; nothing was copied\.$/],
  ];
  for (const [what, spoil, refusal] of cases) {
    const scratch = mkdtempSync(join(root, "case-"));
    const { src, image } = runnerFolder(scratch);
    spoil(src, image);
    const dst = join(scratch, "back");
    // The undo's dry run sees the same refusal, from the same checks.
    for (const check of [true, false]) {
      const run = copyBack(src, dst, check);
      assert.equal(run.status, 1, what);
      assert.match(run.stderr.trim(), refusal, what);
      assert.equal(existsSync(dst), false, `${what}: nothing was made`);
    }
  }
  // A copy that fails partway, past every check, leaves neither the new folder nor its temporary one.
  const partway = mkdtempSync(join(root, "case-"));
  const { src: unreadable } = runnerFolder(partway);
  chmodSync(join(unreadable, "config.json"), 0o000);
  const failed = copyBack(unreadable, join(partway, "back"));
  assert.notEqual(failed.status, 0);
  assert.deepEqual(readdirSync(partway).sort(), ["runner"], "no new folder, no temporary folder");
  // The folder itself a symlink to a real runner's folder.
  const real = runnerFolder(mkdtempSync(join(root, "case-"))).src;
  const linked = join(root, "linked");
  symlinkSync(real, linked);
  assert.equal(lstatSync(linked).isSymbolicLink(), true);
  const run = copyBack(linked, join(root, "back-linked"));
  assert.match(run.stderr.trim(), /linked is not a plain folder; nothing was copied\.$/);
  assert.equal(existsSync(join(root, "back-linked")), false);
});
