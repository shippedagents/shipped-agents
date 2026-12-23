import { homedir } from "node:os";
import { join } from "node:path";

/**
 * Where the runner keeps what it owns: one folder, `~/.shipped-runner` (`SHIPPED_RUNNER_HOME` in tests), and its log
 * folder under `~/Library/Logs` (`SHIPPED_RUNNER_LOGS`). Paths are short on purpose: macOS caps a unix socket's path at
 * 104 bytes, and each VM's two sockets live in its job folder.
 *
 * The Mac also runs a disk cleanup (scratch checkouts in ~/Projects/tmp and /private/tmp, browser profiles in the temp
 * folder, anvil state, idle node_modules, .next and target folders) and a memory guard (it stops dev servers, local
 * chains and automation browsers). Nothing here matches either: this folder is outside every place the cleanup looks,
 * the app is one bundled file with no node_modules, and on the Mac the runner is a `node` process, a `vfkit` per VM and
 * `caffeinate`, none of them a dev server, a chain or a browser. Chromium and anvil run inside the VMs.
 */
export interface Home {
  root: string;
  config: string;
  keys: string;
  images: string;
  jobs: string;
  app: string;
  state: string;
  /** Present: the runner drains, then exits and stays stopped. */
  stop: string;
  /** The runner's TMPDIR: the system's per-user temp folders are outside its sandbox. */
  tmp: string;
  /** The sandbox profile `install` writes for the launchd agent; a LaunchDaemon's lives with its root-owned files. */
  profile: string;
  logs: string;
}

export const LABEL = "com.shippedagents.runner";
export const BUNDLE_NAME = "shipped-runner.mjs";
/** macOS refuses a unix socket path of 104 bytes or more; this leaves room for the file system's own rounding. */
export const SOCKET_PATH_MAX = 100;

/** The runner's folders for the user whose home is `user`: this process's user unless another is named. */
export function homeOf(env: NodeJS.ProcessEnv = process.env, user = homedir()): Home {
  const root = env.SHIPPED_RUNNER_HOME?.trim() || join(user, ".shipped-runner");
  return {
    root,
    config: join(root, "config.json"),
    keys: join(root, "keys"),
    images: join(root, "images"),
    jobs: join(root, "jobs"),
    app: join(root, "app"),
    state: join(root, "state.json"),
    stop: join(root, "STOP"),
    tmp: join(root, "tmp"),
    profile: join(root, "sandbox.sb"),
    logs: env.SHIPPED_RUNNER_LOGS?.trim() || join(user, "Library", "Logs", "shipped-runner"),
  };
}

/** A workroom's job folder: the first 12 hex characters of its instance are enough to tell live ones apart. */
export const jobDir = (home: Pick<Home, "jobs">, instance: string) => join(home.jobs, instance.slice(0, 12));

/** `shipped-runner boot`'s VM folder and the record of its VM, in the jobs folder, the one its sandbox lets it write. */
export const bootOf = (home: Pick<Home, "jobs">) => ({ dir: join(home.jobs, "boot-check"), record: join(home.jobs, "boot-check.json") });

/** The two sockets a VM's vsock ports are bridged to, refused when the path would be too long to bind. */
export function socketsOf(dir: string): { control: string; egress: string } {
  const sockets = { control: join(dir, "c.sock"), egress: join(dir, "n.sock") };
  if (Buffer.byteLength(sockets.control) > SOCKET_PATH_MAX) throw new Error(`The job folder ${dir} is too deep for a unix socket. Put SHIPPED_RUNNER_HOME on a shorter path.`);
  return sockets;
}
