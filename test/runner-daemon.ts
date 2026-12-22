/**
 * The runner moved onto a hidden user of its own for real, on a throwaway CI Mac with passwordless sudo: the install
 * script runs, the LaunchDaemon serves a scripted desk as that user in its sandbox, that user cannot read this user's
 * files, a second run changes nothing, the undo refuses a folder the runner planted a hard link in, and otherwise
 * copies the keys, settings and images back and removes the rest. No VM boots: hosted Apple Silicon
 * runners have no nested virtualization. CI's macOS job runs it; never run it on a Mac someone uses.
 *
 *   RUNNER_DAEMON=1 node --test test/runner-daemon.ts
 */
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { bundleRunner } from "../ops/runner-bundle.ts";
import { homeOf } from "../runner/home.ts";
import { loadKeys, makeKeys } from "../runner/keys.ts";
import { DAEMON_PLIST, plistPath } from "../runner/plist.ts";
import { scriptedDesk } from "./runner-desk.ts";

if (process.env.RUNNER_DAEMON !== "1") throw new Error("This makes and deletes a macOS user with sudo. CI's macOS job runs it with RUNNER_DAEMON=1.");

const SCRIPTS = join(import.meta.dirname, "..", "deploy", "runner", "macos");
const USER = "_shippedrunner";
const RUNNER_HOME = `/private/var/${USER}`;
const PREFIX = "/usr/local/libexec/shipped-runner";
const LABEL = "com.shippedagents.runner";
const SECRET = join(homedir(), "daemon-secret.txt");
const SHARED = "/Users/Shared/daemon-shared.txt";
const sudo = (...args: string[]) => execFileSync("/usr/bin/sudo", args, { encoding: "utf8", timeout: 120_000 });
const as = (...args: string[]) => spawnSync("/usr/bin/sudo", ["-u", USER, ...args], { encoding: "utf8", cwd: "/", timeout: 30_000 });
const daemonPid = () => /\n\s*pid = (\d+)\n/.exec(sudo("/bin/launchctl", "print", `system/${LABEL}`))?.[1] ?? null;
const cleanups: (() => void)[] = [];
after(() => {
  for (const cleanup of cleanups.reverse()) cleanup();
});

test("the runner moves to its own user, serves as it in its sandbox, cannot read another user's files, and comes back", { timeout: 600_000 }, async () => {
  const bundle = await bundleRunner();
  const libexec = existsSync("/usr/local/libexec");
  const home = homeOf({});
  assert.equal(existsSync(home.root), false, "a fresh Mac");
  makeKeys(home.keys);
  const keys = loadKeys(home.keys);
  const desk = await scriptedDesk({ pinned: keys.pinned, secret: keys.secret, image: "ab".repeat(32) });
  cleanups.push(() => void desk.close());
  writeFileSync(home.config, `${JSON.stringify({ desk: desk.url, cpus: 1, memoryMiB: 1024 })}\n`, { mode: 0o600 });
  writeFileSync(SECRET, "this user's own file\n", { mode: 0o644 });
  sudo("/bin/sh", "-c", `printf 'readable by everyone\\n' > ${SHARED} && chmod 644 ${SHARED}`);
  cleanups.push(() => void spawnSync("/usr/bin/sudo", ["rm", "-f", SHARED]));

  const installed = sudo(join(SCRIPTS, "install-user.sh"), "--bundle", bundle, "--node", process.execPath, "--test-desk");
  process.stdout.write(installed);
  const beat = await desk.waitBeat(() => true, 90_000);
  assert.equal(beat.why, "No VM image is installed.");
  const pid = daemonPid();
  assert.ok(pid, "the daemon runs");
  assert.equal(execFileSync("/bin/ps", ["-o", "user=", "-p", pid], { encoding: "utf8" }).trim(), USER);
  const environment = sudo("/bin/ps", "-Eww", "-o", "command=", "-p", pid);
  for (const variable of [`HOME=${RUNNER_HOME}`, "PATH=/usr/bin:/bin:/usr/sbin:/sbin", "LANG=en_US.UTF-8", `TMPDIR=${RUNNER_HOME}/.shipped-runner/tmp`, "SHIPPED_RUNNER_TEST_DESK=1"]) assert.ok(environment.includes(` ${variable}`), variable);
  assert.equal(/SSH_AUTH_SOCK|SUDO_|LOGNAME|USER=/.test(environment), false, "nothing else of any session reaches the runner");

  assert.equal(existsSync(home.root), false, "the folder left this user's home");
  for (const [key, want] of [["UserShell", "/usr/bin/false"], ["IsHidden", "1"], ["NFSHomeDirectory", RUNNER_HOME]] as const) assert.match(sudo("/usr/bin/dscl", ".", "-read", `/Users/${USER}`, key), new RegExp(`${key}: ${want}`));
  assert.match(execFileSync("/usr/bin/dsmemberutil", ["checkmembership", "-U", USER, "-G", "admin"], { encoding: "utf8" }), /not a member/);
  assert.match(execFileSync("/usr/bin/dsmemberutil", ["checkmembership", "-U", USER, "-G", "staff"], { encoding: "utf8" }), /not a member/, "so the group bits on another user's home give it nothing");
  assert.equal(sudo("/usr/bin/stat", "-f", "%Su %Lp", RUNNER_HOME, `${RUNNER_HOME}/.shipped-runner`, `${RUNNER_HOME}/.shipped-runner/keys`, `${RUNNER_HOME}/.shipped-runner/keys/sign.pem`), `${USER} 700\n${USER} 700\n${USER} 700\n${USER} 600\n`);
  assert.equal(sudo("/usr/bin/stat", "-f", "%Su:%Sg %Lp", PREFIX, `${PREFIX}/node`, `${PREFIX}/vfkit`, `${PREFIX}/sandbox.sb`), "root:wheel 755\nroot:wheel 755\nroot:wheel 755\nroot:wheel 644\n");
  assert.match(sudo("/usr/bin/codesign", "-d", "--entitlements", "-", `${PREFIX}/vfkit`), /com\.apple\.security\.virtualization/);

  // macOS makes a home 750 for its owner and staff; the runner's user is in neither.
  if ((statSync(homedir()).mode & 0o005) === 0) assert.match(as("/bin/cat", SECRET).stderr, /Permission denied/, "the runner's user cannot read a file in this user's home");
  const sandboxed = (path: string) => as("/usr/bin/sandbox-exec", "-f", `${PREFIX}/sandbox.sb`, "/bin/cat", path);
  // Which refuses first, the home's mode or the sandbox, depends on the mode; the shared file below shows the sandbox alone.
  assert.match(sandboxed(SECRET).stderr, /Operation not permitted|Permission denied/, "nor can its sandbox");
  assert.equal(as("/bin/cat", SHARED).status, 0, "a file every user may read, outside the sandbox");
  assert.match(sandboxed(SHARED).stderr, /Operation not permitted/, "and not even that one inside it");

  const again = sudo(join(SCRIPTS, "install-user.sh"), "--bundle", bundle, "--node", process.execPath, "--test-desk");
  assert.match(again, /the daemon is loaded and nothing changed/);
  assert.equal(again.split("\n").some((line) => line.startsWith("+ ")), false, "a second run changes nothing");
  assert.equal(daemonPid(), pid, "and leaves the runner serving");

  // A runner that was taken over plants a hard link to a root-owned file where the undo copies from.
  const planted = `${RUNNER_HOME}/.shipped-runner/keys/sign.pem`;
  assert.equal(as("/bin/mv", planted, `${planted}.kept`).status, 0);
  assert.equal(as("/bin/ln", "/etc/hosts", planted).status, 0, "macOS lets a user hard-link a file it cannot write");
  const refused = spawnSync("/usr/bin/sudo", [join(SCRIPTS, "uninstall-user.sh"), "--node", process.execPath], { encoding: "utf8", timeout: 120_000 });
  process.stdout.write(refused.stdout);
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /keys\/sign\.pem has another hard link; nothing was copied\.\n$/);
  assert.equal(existsSync(home.root), false, "nothing came back");
  assert.deepEqual([statSync("/etc/hosts").uid, statSync("/etc/hosts").nlink], [0, 2], "and /etc/hosts is still root's, linked as the runner left it");
  assert.equal(as("/bin/rm", planted).status, 0);
  assert.equal(as("/bin/mv", `${planted}.kept`, planted).status, 0);

  const undone = sudo(join(SCRIPTS, "uninstall-user.sh"), "--node", process.execPath);
  process.stdout.write(undone);
  assert.match(undone, /The runner is stopped, its keys, settings and images in /);
  assert.notEqual(spawnSync("/usr/bin/id", [USER]).status, 0, "the user is gone");
  for (const gone of [DAEMON_PLIST, PREFIX, RUNNER_HOME]) assert.equal(existsSync(gone), false, gone);
  assert.equal(statSync(home.root).uid, process.getuid!(), "the folder is back, this user's again");
  assert.deepEqual(readdirSync(home.root).sort(), ["config.json", "images", "keys"], "state, jobs and tmp stayed behind");
  assert.equal(loadKeys(home.keys).pinned, keys.pinned, "with the same keys");
  assert.equal((JSON.parse(readFileSync(home.config, "utf8")) as { vfkit?: string }).vfkit, undefined, "and vfkit back to its default");
  assert.equal(existsSync(plistPath()), false, "no launchd agent: the runner serves again only as its own user");
  assert.equal(existsSync("/usr/local/libexec"), libexec, "/usr/local/libexec as it was before the install");
  const quiet = sudo(join(SCRIPTS, "uninstall-user.sh"), "--node", process.execPath);
  assert.equal(quiet, "The runner's own user is not installed: nothing to undo.\n");
});
