import { existsSync, realpathSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import type { Home } from "./home.ts";

/**
 * The sandbox the runner serves in: a profile for `sandbox-exec`, which launchd runs it under. Everything is allowed
 * but files: nothing under the user's home, /Users, /Volumes or the system's temp folders may be read or written, so a
 * bug in the runner cannot read the operator's files, their other projects or another session's temp files. Then the
 * runner's own folder and the node it runs with may be read, and only the parts it writes as it serves may be written:
 * job folders, its state file, its logs and its temp folder. Its app, its keys, its settings and this profile stay
 * read-only even when the runner's folder sits outside the home.
 *
 * Rules apply in order and a later one wins, so the broad denials come first. sandbox-exec matches the path a call
 * resolves to, so every path here is a real path (/var is /private/var). The folders above each allowed path may be
 * stat'ed, as Node does when it resolves the path of the file it runs, but not listed.
 *
 * A sandboxed process may not exec a setuid program, and /bin/ps is one: the runner reads process start times with it
 * (state.ts), so ps alone is let out of the sandbox. It prints process facts and writes nothing.
 */

export interface SandboxPaths {
  /** The home folder of the user the runner runs as. */
  user: string;
  home: Home;
  /** The folder of the node binary the runner runs with. */
  node: string;
  /** Where this profile is kept. */
  profile: string;
}

/** Folders no file under which the runner may read or write, beside the user's home. */
export const DENIED = ["/Users", "/Volumes", "/private/tmp", "/private/var/folders"] as const;
const PS = "/bin/ps";

/** `path` as the kernel resolves it; for a path not made yet, its nearest existing folder resolved and the rest added. */
export function realPath(path: string): string {
  if (existsSync(path)) return realpathSync(path);
  const parent = dirname(path);
  return parent === path ? path : join(realPath(parent), basename(path));
}

/** Every path the profile names, resolved. */
export function realPaths(paths: SandboxPaths): SandboxPaths {
  const { home } = paths;
  const real = Object.fromEntries(Object.entries(home).map(([key, value]) => [key, realPath(value)])) as unknown as Home;
  return { user: realPath(paths.user), home: real, node: realPath(paths.node), profile: realPath(paths.profile) };
}

const quoted = (path: string) => `"${path.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
const regexOf = (path: string) => path.replace(/[\\^$.*+?()[\]{}|/"]/g, "\\$&");

/** The folders above `path`, from its parent up to the one under the root. */
function ancestors(path: string): string[] {
  const up: string[] = [];
  for (let at = dirname(path); at !== "/" && at !== "."; at = dirname(at)) up.push(at);
  return up;
}

/** The profile's text, from real paths (`realPaths`). */
export function sandboxProfile({ user, home, node, profile }: SandboxPaths): string {
  const readable = [home.root, node, home.logs];
  const writable = [home.jobs, home.tmp, home.logs];
  const stat = [...new Set(readable.flatMap(ancestors))].sort();
  const filters = (kind: "subpath" | "literal", paths: readonly string[]) => paths.map((path) => `\n  (${kind} ${quoted(path)})`).join("");
  return [
    "(version 1)",
    ";; The Shipped Agents runner's sandbox, written by shipped-runner. Edit the runner, not this file.",
    "(allow default)",
    `(deny file-read* file-write*${filters("subpath", [user, ...DENIED])})`,
    `(allow file-read-metadata${filters("literal", stat)})`,
    `(allow file-read*${filters("subpath", readable)})`,
    `(allow file-write*${filters("subpath", writable)}${filters("literal", [home.state])}\n  (regex #"^${regexOf(home.state)}\\.[0-9]+\\.tmp$"))`,
    `(deny file-write*${filters("subpath", [home.app, home.keys, home.images])}${filters("literal", [home.config, profile])})`,
    `(allow process-exec (literal ${quoted(PS)}) (with no-sandbox))`,
    "",
  ].join("\n");
}
