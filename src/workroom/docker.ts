import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Opened } from "./launcher.ts";

/**
 * The `docker` launcher: each workroom a container of the pinned workroom image, started with `docker run -i` on the
 * host the desk runs on, its stdin and stdout the workroom's stream. Development and CI only: boot refuses the shell
 * wherever the desk could share a kernel with a client's commands.
 */

export const DESK_LABEL = "agents.shipped.workroom.desk";
export const INSTANCE_LABEL = "agents.shipped.workroom.instance";
/** 2 GiB for the job's processes, plus /work's 2 GiB and /in's 256 MiB of tmpfs, which count against the same limit. */
export const MEMORY = "4352m";
/** The most of a workroom's stderr (its supervisor's log, and docker's own errors) kept for the operator. */
const LOG_KEPT = 64 << 10;
/** An image as the desk may run it: by image id, or by name and the digest it was pulled by. */
const PINNED = /^(?:[a-z0-9][a-z0-9._/:-]*@)?sha256:[0-9a-f]{64}$/;

export type Kind = "build" | "acceptance";

/**
 * Env, with `SA_SHELL_LAUNCHER` docker, the default: `SA_SHELL_IMAGE`, required with the shell on, is the
 * workroom image pinned by digest, which the desk never pulls; `SA_SHELL_SLOTS` (2) is how many run at once;
 * `SA_SHELL_UID_BASE` (20000) is the first uid of the 200 the desk's workrooms run as.
 */
export function dockerSettings(env: NodeJS.ProcessEnv = process.env) {
  const launcher = env.SA_SHELL_LAUNCHER ?? "docker";
  if (launcher === "runner") throw new Error("The docker launcher's settings are read only with SA_SHELL_LAUNCHER=docker.");
  if (launcher !== "docker") throw new Error("SA_SHELL_LAUNCHER is docker or runner.");
  const image = env.SA_SHELL_IMAGE?.trim() || null;
  if (image && !PINNED.test(image)) throw new Error("SA_SHELL_IMAGE is pinned by digest: sha256:<image id>, or name@sha256:<digest>.");
  const int = (key: string, fallback: number, min: number, max: number) => {
    const n = Number(env[key] ?? fallback);
    if (!Number.isInteger(n) || n < min || n > max) throw new Error(`${key} is a whole number from ${min} to ${max}.`);
    return n;
  };
  const uidBase = int("SA_SHELL_UID_BASE", 20_000, 1_000, 2 ** 31 - 201);
  // The kill helper runs with nobody's uid as its own: no workroom may run as it.
  if (uidBase <= 65_534 && 65_534 < uidBase + 200) throw new Error("SA_SHELL_UID_BASE leaves out 65534: the 200 uids from it may not take it in.");
  return { launcher, image, slots: int("SA_SHELL_SLOTS", 2, 1, 64), uidBase };
}

/** The uids a slot's workroom runs as: its commands as `job`, its acceptance unpack as `unpack`. */
export const uidsOf = (uidBase: number, slot: number) => ({ job: uidBase + slot, unpack: uidBase + 100 + slot });

/** One workroom's container settings, as `docker run` arguments. */
export function runArgs({ image, desk, instance, slot, uidBase, kind }: { image: string; desk: string; instance: string; slot: number; uidBase: number; kind: Kind }): string[] {
  const { job, unpack } = uidsOf(uidBase, slot);
  // A build workroom's /work is the job's alone. An acceptance workroom's is root's and sticky, so the checks can write
  // there but cannot change or rename /work/out, which the unpack uid owns.
  const work = kind === "build" ? `/work:rw,exec,nosuid,nodev,size=2g,mode=0700,uid=${job},gid=${job}` : "/work:rw,exec,nosuid,nodev,size=2g,mode=1777";
  return [
    "run",
    "--interactive",
    "--pull=never",
    `--name=sa-workroom-${instance}`,
    `--label=${DESK_LABEL}=${desk}`,
    `--label=${INSTANCE_LABEL}=${instance}`,
    "--network=none",
    "--ipc=none",
    "--read-only",
    `--tmpfs=${work}`,
    "--tmpfs=/in:rw,noexec,nosuid,nodev,size=256m,mode=0755",
    "--cap-drop=ALL",
    "--cap-add=SETUID",
    "--cap-add=SETGID",
    // So the supervisor's out-of-memory score of 1000 for the job is a floor the job cannot lower: the kernel keeps a
    // value written with this capability as the least the process and its children may set.
    "--cap-add=SYS_RESOURCE",
    "--security-opt=no-new-privileges",
    "--pids-limit=256",
    `--memory=${MEMORY}`,
    `--memory-swap=${MEMORY}`,
    "--cpus=2",
    "--log-driver=none",
    image,
    "serve",
    "--instance",
    instance,
    "--job-uid",
    String(job),
    "--unpack-uid",
    String(unpack),
    "--kind",
    kind,
  ];
}

/** This desk's workroom id: made at the first boot with the shell on, and kept in the data folder from then on. */
export function deskId(dataDir: string): string {
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const path = join(dataDir, "workroom-desk.id");
  try {
    writeFileSync(path, `${randomBytes(16).toString("hex")}\n`, { mode: 0o600, flag: "wx" });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
  const id = readFileSync(path, "utf8").trim();
  if (!/^[0-9a-f]{32}$/.test(id)) throw new Error(`${path} does not hold a workroom desk id.`);
  return id;
}

export interface DockerOptions {
  image: string;
  slots: number;
  uidBase: number;
  /** This desk's id, on every container it starts, so its cleanup touches only its own. */
  desk: string;
  /** The docker command line. */
  docker?: string;
  log?: (text: string, level?: "info" | "warn" | "error") => void;
}

export interface DockerOpened extends Opened {
  slot: number;
  /** The image as the launcher found it on this machine: its id. */
  image: string;
}

export function dockerLauncher({ image, slots, uidBase, desk, docker = "docker", log = () => {} }: DockerOptions) {
  const taken = new Set<number>();
  let found: string | null = null;

  /** One docker command, to its end: its exit code and the first of what it printed. Killed once `signal` aborts. */
  async function cli(args: string[], signal?: AbortSignal) {
    const child = spawn(docker, args, { stdio: ["ignore", "pipe", "pipe"], ...(signal ? { signal } : {}), killSignal: "SIGKILL" });
    let out = "";
    let err = "";
    child.stdout.on("data", (chunk: Buffer) => void (out.length < LOG_KEPT && (out += chunk.toString("utf8"))));
    child.stderr.on("data", (chunk: Buffer) => void (err.length < LOG_KEPT && (err += chunk.toString("utf8"))));
    const [code] = (await once(child, "close")) as [number | null];
    return { code, out, err: err.trim() };
  }

  /** Removes a container by name; one docker no longer knows is gone already. */
  async function remove(name: string, signal?: AbortSignal) {
    const { code, err } = await cli(["rm", "--force", name], signal);
    if (code !== 0 && !/no such container/i.test(err)) throw new Error(err.split("\n").at(-1) || `docker rm ended with ${code}`);
  }

  /**
   * After an open that failed, removes whatever it may have started, and frees the slot once that works. A few tries;
   * after them the slot stays out of use until the desk restarts and boot cleanup removes the container.
   */
  async function reclaim(name: string, slot: number) {
    let last: Error | null = null;
    for (const wait of [0, 1_000, 5_000, 30_000]) {
      await new Promise((resolve) => setTimeout(resolve, wait).unref());
      try {
        await remove(name, AbortSignal.timeout(20_000));
        taken.delete(slot);
        return;
      } catch (error) {
        last = error as Error;
      }
    }
    log(`workroom ${name}: not removed after its open failed (${last?.message}); its slot stays out of use until the desk restarts`, "error");
  }

  const launcher = {
    /** How many more workrooms could start now: slots not taken by a live workroom or one not yet destroyed. */
    free: () => slots - taken.size,

    /**
     * The image's id, read from this machine; throws when the image is not here. The desk never pulls it, so boot
     * calls this first and refuses the shell without it.
     */
    async image(): Promise<string> {
      const { code, out, err } = await cli(["image", "inspect", "--format={{.Id}}", image]);
      if (code !== 0) throw new Error(`The workroom image ${image} is not on this machine (${err.split("\n").at(-1) ?? "docker image inspect failed"}), and the desk never pulls one. Load it, then start the desk again.`);
      found = out.trim();
      return found;
    },

    /** Removes every container this desk started, running or not, and none of another desk's. */
    async cleanup(): Promise<number> {
      const listed = await cli(["ps", "--all", "--quiet", "--no-trunc", `--filter=label=${DESK_LABEL}=${desk}`]);
      if (listed.code !== 0) throw new Error(`This desk's workrooms could not be listed: ${listed.err}`);
      const ids = listed.out.split("\n").filter(Boolean);
      if (!ids.length) return 0;
      const removed = await cli(["rm", "--force", ...ids]);
      if (removed.code !== 0) throw new Error(`This desk's workrooms could not all be removed: ${removed.err}`);
      return ids.length;
    },

    /** Starts a workroom in a free slot. A build workroom runs the agent's commands; an acceptance one, the checks. */
    async open(task: string, signal?: AbortSignal, { kind = "build" }: { kind?: Kind } = {}): Promise<DockerOpened> {
      signal?.throwIfAborted();
      const slot = Array.from({ length: slots }, (_, n) => n).find((n) => !taken.has(n));
      if (slot === undefined) throw new Error(`All ${slots} workroom slots are in use.`);
      taken.add(slot);
      const instance = randomBytes(16).toString("hex");
      const name = `sa-workroom-${instance}`;
      const child = spawn(docker, runArgs({ image, desk, instance, slot, uidBase, kind }), { stdio: ["pipe", "pipe", "pipe"], ...(signal ? { signal } : {}), killSignal: "SIGKILL" });
      let kept = "";
      child.stderr.on("data", (chunk: Buffer) => void (kept.length < LOG_KEPT && (kept += chunk.toString("utf8").slice(0, LOG_KEPT - kept.length))));
      child.on("close", (code) => {
        if (kept.trim()) log(`workroom ${instance} of task ${task}: ${kept.trim()}`, code === 0 ? "info" : "warn");
      });
      child.on("error", (error) => log(`workroom ${instance} of task ${task}: ${error.message}`, "warn"));
      // A container that ends closes its stdin under the desk's writes; the protocol learns of it from stdout's end.
      child.stdin.on("error", () => {});
      try {
        await once(child, "spawn");
      } catch (error) {
        // Docker may have started the container before the open gave up: the slot is its until it is removed.
        void reclaim(name, slot);
        throw error;
      }
      let gone = false;
      let destroying: Promise<void> | null = null;
      return {
        instance,
        slot,
        image: found ?? image,
        input: child.stdin,
        output: child.stdout,
        destroy(signal?: AbortSignal) {
          if (gone) return Promise.resolve();
          // One removal at a time: a second call while one runs waits on it.
          destroying ??= remove(name, signal)
            .then(() => {
              gone = true;
              child.kill("SIGKILL");
              // The slot's uids are free again only once no process of theirs is left, and with the container gone none is.
              taken.delete(slot);
            })
            .finally(() => (destroying = null));
          return destroying;
        },
      };
    },
  };
  return launcher;
}

export type DockerLauncher = ReturnType<typeof dockerLauncher>;
