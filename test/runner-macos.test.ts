import { after, test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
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
const VFKIT = "/opt/homebrew/bin/vfkit";
const MAC = process.platform === "darwin";
const has = (tool: string) => spawnSync("/usr/bin/which", [tool]).status === 0;
const installed = MAC && spawnSync("/usr/bin/id", ["_shippedrunner"]).status === 0;
const dirs: string[] = [];
after(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

test("both scripts parse under macOS's bash 3.2 and stop at once on an error", () => {
  for (const script of [INSTALL, UNINSTALL]) {
    assert.equal(spawnSync("/bin/bash", ["-n", script]).status, 0, script);
    assert.match(execFileSync("/usr/bin/head", ["-n", "1", script], { encoding: "utf8" }), /^#!\/bin\/bash\n/);
    assert.ok(spawnSync("/usr/bin/grep", ["-qx", "set -euo pipefail", script]).status === 0, `${script} sets -euo pipefail`);
  }
});

test("shellcheck finds nothing in either script", { skip: !has("shellcheck") && "shellcheck is not installed" }, () => {
  const run = spawnSync("shellcheck", [INSTALL, UNINSTALL], { encoding: "utf8" });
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
    `+ mv ${from} /private/var/_shippedrunner/.shipped-runner`,
    "+ chown -R _shippedrunner:_shippedrunner /private/var/_shippedrunner/.shipped-runner",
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
  assert.match(run.stdout, /\n(\+ launchctl bootout gui\/\d+\/com\.shippedagents\.runner|  no agent is loaded)\n/);
  assert.match(run.stdout, /A dry run: nothing changed\.\n$/);
  assert.ok(existsSync(join(from, "config.json")), "the folder stayed where it was");
  assert.equal(existsSync("/private/var/_shippedrunner"), false);
});

test("the undo script's dry run on a Mac without the runner's user says there is nothing to undo", { skip: (!MAC || installed) && "macOS, with no runner user" }, () => {
  const run = spawnSync("/bin/bash", [UNINSTALL, "--dry-run", "--node", process.execPath], { encoding: "utf8", env: { PATH: "/usr/bin:/bin:/usr/sbin:/sbin" } });
  assert.equal(run.status, 0, run.stderr);
  assert.equal(run.stdout, "The runner's own user is not installed: nothing to undo.\n");
});
