import { execFileSync } from "node:child_process";
import { chmodSync, copyFileSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { BUNDLE_NAME, homeOf, LABEL, type Home } from "./home.ts";

export const plistPath = (user = homedir()) => join(user, "Library", "LaunchAgents", `${LABEL}.plist`);
const LAUNCHCTL = "/bin/launchctl";
/** launchd waits this long before starting the runner again after it failed, so a bad setting does not spin. */
const THROTTLE_SECONDS = 30;

const escape = (text: string) => text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

/**
 * The launchd agent: `node <home>/app/shipped-runner.mjs serve` as this user, started at login and again after a
 * failure, never after it exits 0 (a drain or a stop). The home and log folders are named only when they are not the
 * defaults.
 */
export function plistText({ node, home }: { node: string; home: Home }): string {
  const defaults = homeOf({});
  const env = [...(home.root !== defaults.root ? [["SHIPPED_RUNNER_HOME", home.root]] : []), ...(home.logs !== defaults.logs ? [["SHIPPED_RUNNER_LOGS", home.logs]] : [])];
  const string = (value: string) => `<string>${escape(value)}</string>`;
  const lines = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    "<dict>",
    `  <key>Label</key>${string(LABEL)}`,
    "  <key>ProgramArguments</key>",
    "  <array>",
    ...[node, join(home.app, BUNDLE_NAME), "serve"].map((arg) => `    ${string(arg)}`),
    "  </array>",
    ...(env.length ? ["  <key>EnvironmentVariables</key>", "  <dict>", ...env.map(([key, value]) => `    <key>${key}</key>${string(value!)}`), "  </dict>"] : []),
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

export type Step = { copy: [from: string, to: string] } | { write: [path: string, text: string] } | { run: string[]; mayFail?: boolean } | { remove: string };

/** What `install` does, in order: the bundle into app/, the plist into ~/Library/LaunchAgents, and launchd told. */
export function installPlan({ bundle, node, home, uid, plist = plistPath() }: { bundle: string; node: string; home: Home; uid: number; plist?: string }): Step[] {
  return [
    { copy: [bundle, join(home.app, BUNDLE_NAME)] },
    { write: [plist, plistText({ node, home })] },
    { run: [LAUNCHCTL, "bootout", `gui/${uid}/${LABEL}`], mayFail: true },
    { run: [LAUNCHCTL, "bootstrap", `gui/${uid}`, plist] },
  ];
}

/** What `uninstall` does: launchd told to stop the runner, then the plist and the app removed. Keys and images stay. */
export function uninstallPlan({ home, uid, plist = plistPath() }: { home: Home; uid: number; plist?: string }): Step[] {
  return [{ run: [LAUNCHCTL, "bootout", `gui/${uid}/${LABEL}`], mayFail: true }, { remove: plist }, { remove: join(home.app, BUNDLE_NAME) }];
}

export function describe(step: Step): string {
  if ("copy" in step) return `copy ${step.copy[0]} to ${step.copy[1]}`;
  if ("write" in step) return `write ${step.write[0]}`;
  if ("remove" in step) return `remove ${step.remove}`;
  return step.run.join(" ");
}

export function runPlan(steps: Step[]) {
  for (const step of steps) {
    if ("copy" in step) {
      mkdirSync(dirname(step.copy[1]), { recursive: true, mode: 0o700 });
      rmSync(step.copy[1], { force: true });
      copyFileSync(step.copy[0], step.copy[1]);
      chmodSync(step.copy[1], 0o500);
    } else if ("write" in step) {
      mkdirSync(dirname(step.write[0]), { recursive: true });
      writeFileSync(step.write[0], step.write[1], { mode: 0o644 });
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
