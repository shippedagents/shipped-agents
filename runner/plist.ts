import { execFileSync } from "node:child_process";
import { chmodSync, copyFileSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { BUNDLE_NAME, homeOf, LABEL, type Home } from "./home.ts";

export const plistPath = (user = homedir()) => join(user, "Library", "LaunchAgents", `${LABEL}.plist`);
/** Where a LaunchDaemon for the runner's own user lives (deploy/runner/macos/install-user.sh puts it there). */
export const DAEMON_PLIST = `/Library/LaunchDaemons/${LABEL}.plist`;
const LAUNCHCTL = "/bin/launchctl";
/** launchd waits this long before starting the runner again after it failed, so a bad setting does not spin. */
const THROTTLE_SECONDS = 30;
/** The whole environment the runner gets: nothing the user's session carries, such as SSH_AUTH_SOCK, reaches it. */
export const RUNNER_PATH = "/usr/bin:/bin:/usr/sbin:/sbin";
const LANG = "en_US.UTF-8";

const escape = (text: string) => text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

export interface Launch {
  node: string;
  bundle: string;
  /** The sandbox profile it serves under (sandbox.ts). */
  profile: string;
  home: Home;
  /** The home folder of the user it runs as. */
  user: string;
  /** A LaunchDaemon's user, by name; none for the launchd agent, which runs as whoever installed it. */
  daemon?: string;
  /** CI only: the runner takes a plain http desk on this machine (SHIPPED_RUNNER_TEST_DESK=1). */
  testDesk?: boolean;
}

/**
 * What launchd runs: `env -i` with only HOME, PATH, LANG and TMPDIR (and the runner's folders when they are not the
 * defaults), so no agent socket or other variable of the session gets in, then `sandbox-exec` with the profile, then
 * `node <bundle> serve`.
 */
export function programArguments({ node, bundle, profile, home, user, testDesk = false }: Launch): string[] {
  const defaults = homeOf({}, user);
  const env = [`HOME=${user}`, `PATH=${RUNNER_PATH}`, `LANG=${LANG}`, `TMPDIR=${home.tmp}`];
  if (home.root !== defaults.root) env.push(`SHIPPED_RUNNER_HOME=${home.root}`);
  if (home.logs !== defaults.logs) env.push(`SHIPPED_RUNNER_LOGS=${home.logs}`);
  if (testDesk) env.push("SHIPPED_RUNNER_TEST_DESK=1");
  return ["/usr/bin/env", "-i", ...env, "/usr/bin/sandbox-exec", "-f", profile, node, bundle, "serve"];
}

/**
 * The launchd job: the runner serving in its sandbox, started at load and again after a failure, never after it exits
 * 0 (a drain or a stop). As the agent it runs as the user who installed it, from login; as a daemon, as its own user
 * from boot.
 */
export function plistText(launch: Launch): string {
  const { home, daemon } = launch;
  const string = (value: string) => `<string>${escape(value)}</string>`;
  const lines = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    "<dict>",
    `  <key>Label</key>${string(LABEL)}`,
    ...(daemon ? [`  <key>UserName</key>${string(daemon)}`, `  <key>GroupName</key>${string(daemon)}`] : []),
    "  <key>ProgramArguments</key>",
    "  <array>",
    ...programArguments(launch).map((arg) => `    ${string(arg)}`),
    "  </array>",
    `  <key>WorkingDirectory</key>${string(home.root)}`,
    "  <key>RunAtLoad</key><true/>",
    "  <key>KeepAlive</key>",
    "  <dict>",
    "    <key>SuccessfulExit</key><false/>",
    "  </dict>",
    `  <key>ThrottleInterval</key><integer>${THROTTLE_SECONDS}</integer>`,
    "  <key>ProcessType</key><string>Standard</string>",
    "  <key>Umask</key><integer>63</integer>",
    `  <key>StandardOutPath</key>${string(join(home.logs, "launchd.log"))}`,
    `  <key>StandardErrorPath</key>${string(join(home.logs, "launchd.log"))}`,
    "</dict>",
    "</plist>",
    "",
  ];
  return lines.join("\n");
}

/** The arguments of an installed plist's ProgramArguments, in order. */
export function plistArguments(text: string): string[] {
  const array = /<key>ProgramArguments<\/key>\s*<array>([\s\S]*?)<\/array>/.exec(text)?.[1] ?? "";
  const unescape = (value: string) => value.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&amp;/g, "&");
  return [...array.matchAll(/<string>([^<]*)<\/string>/g)].map((m) => unescape(m[1]!));
}

export type Step = { mkdir: string } | { copy: [from: string, to: string] } | { write: [path: string, text: string]; mode?: number } | { run: string[]; mayFail?: boolean } | { remove: string };

/**
 * What `install` does, in order: the folders the sandboxed runner writes in (it may not make them itself), the bundle
 * into app/, the sandbox profile, the plist into ~/Library/LaunchAgents, and launchd told.
 */
export function installPlan({ bundle, node, home, uid, user = homedir(), profile, plist = plistPath(user) }: { bundle: string; node: string; home: Home; uid: number; user?: string; profile: string; plist?: string }): Step[] {
  return [
    ...[home.jobs, home.images, home.tmp, home.logs].map((dir): Step => ({ mkdir: dir })),
    { copy: [bundle, join(home.app, BUNDLE_NAME)] },
    { write: [home.profile, profile], mode: 0o444 },
    { write: [plist, plistText({ node, bundle: join(home.app, BUNDLE_NAME), profile: home.profile, home, user })] },
    { run: [LAUNCHCTL, "bootout", `gui/${uid}/${LABEL}`], mayFail: true },
    { run: [LAUNCHCTL, "bootstrap", `gui/${uid}`, plist] },
  ];
}

/** What `uninstall` does: launchd told to stop the runner, then the plist, the app and the profile removed. Keys and images stay. */
export function uninstallPlan({ home, uid, plist = plistPath() }: { home: Home; uid: number; plist?: string }): Step[] {
  return [{ run: [LAUNCHCTL, "bootout", `gui/${uid}/${LABEL}`], mayFail: true }, { remove: plist }, { remove: join(home.app, BUNDLE_NAME) }, { remove: home.profile }];
}

export function describe(step: Step): string {
  if ("mkdir" in step) return `make ${step.mkdir}`;
  if ("copy" in step) return `copy ${step.copy[0]} to ${step.copy[1]}`;
  if ("write" in step) return `write ${step.write[0]}`;
  if ("remove" in step) return `remove ${step.remove}`;
  return step.run.join(" ");
}

export function runPlan(steps: Step[]) {
  for (const step of steps) {
    if ("mkdir" in step) mkdirSync(step.mkdir, { recursive: true, mode: 0o700 });
    else if ("copy" in step) {
      mkdirSync(dirname(step.copy[1]), { recursive: true, mode: 0o700 });
      rmSync(step.copy[1], { force: true });
      copyFileSync(step.copy[0], step.copy[1]);
      chmodSync(step.copy[1], 0o500);
    } else if ("write" in step) {
      mkdirSync(dirname(step.write[0]), { recursive: true });
      rmSync(step.write[0], { force: true });
      writeFileSync(step.write[0], step.write[1], { mode: step.mode ?? 0o644 });
    } else if ("remove" in step) rmSync(step.remove, { force: true });
    else {
      try {
        execFileSync(step.run[0]!, step.run.slice(1), { stdio: "ignore", timeout: 30_000 });
      } catch (error) {
        if (!step.mayFail) throw new Error(`${describe(step)} failed: ${(error as Error).message.slice(0, 160)}`);
      }
    }
  }
}
