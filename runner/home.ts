import { homedir } from "node:os";
import { join } from "node:path";

/**
 * Where the runner keeps what it owns: one folder, `~/.shipped-runner` (`SHIPPED_RUNNER_HOME` in tests), and its log
 * folder under `~/Library/Logs` (`SHIPPED_RUNNER_LOGS`). Paths are short on purpose: macOS caps a unix socket's path at
 * 104 bytes, and each VM's two sockets live in its job folder.
 *
 * The Mac it runs on also runs a disk cleanup and a memory guard. The cleanup removes scratch checkouts under
 * ~/Projects/tmp and /private/tmp, browser profiles in the user temp folder, anvil state in ~/.foundry, idle
 * node_modules, .next and target folders in worktrees, and stops an idle Colima. The guard stops dev servers, local
 * chains (anvil, hardhat) and browsers started for automation. None of that is here: this folder sits outside every
 * place the cleanup looks, the installed app is one bundled file with no node_modules, and on the Mac the runner is a
 * `node` process running that file, one `vfkit` per VM and `caffeinate`, none of which the guard counts as a dev
 * server, a chain or a browser. Chromium and anvil run inside the VMs, where neither can see them. The guard starts the
 * cleanup under 20 GiB of free disk, which is also where the runner stops taking work.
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
  logs: string;
}

export const LABEL = "com.shippedagents.runner";
export const BUNDLE_NAME = "shipped-runner.mjs";
/** macOS refuses a unix socket path of 104 bytes or more; this leaves room for the file system's own rounding. */
export const SOCKET_PATH_MAX = 100;

export function homeOf(env: NodeJS.ProcessEnv = process.env): Home {
  const root = env.SHIPPED_RUNNER_HOME?.trim() || join(homedir(), ".shipped-runner");
  return {
    root,
    config: join(root, "config.json"),
    keys: join(root, "keys"),
    images: join(root, "images"),
    jobs: join(root, "jobs"),
    app: join(root, "app"),
    state: join(root, "state.json"),
    stop: join(root, "STOP"),
    logs: env.SHIPPED_RUNNER_LOGS?.trim() || join(homedir(), "Library", "Logs", "shipped-runner"),
  };
}

/** A workroom's job folder: the first 12 hex characters of its instance are enough to tell live ones apart. */
export const jobDir = (home: Pick<Home, "jobs">, instance: string) => join(home.jobs, instance.slice(0, 12));

/** The two sockets a VM's vsock ports are bridged to, refused when the path would be too long to bind. */
export function socketsOf(dir: string): { control: string; egress: string } {
  const sockets = { control: join(dir, "c.sock"), egress: join(dir, "n.sock") };
  if (Buffer.byteLength(sockets.control) > SOCKET_PATH_MAX) throw new Error(`The job folder ${dir} is too deep for a unix socket. Put SHIPPED_RUNNER_HOME on a shorter path.`);
  return sockets;
}
