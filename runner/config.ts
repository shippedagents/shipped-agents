import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { z } from "zod";

export const DEFAULT_DESK = "https://desk.shippedagents.com";
export const DEFAULT_VFKIT = "/opt/homebrew/bin/vfkit";
/** One VM at a time: the Mac is also someone's computer. */
export const SLOTS_MAX = 1;
const MIB = 1 << 20;

export const configSchema = z.strictObject({
  /** The desk, by its origin: every request goes there and nowhere else. */
  desk: z.string().default(DEFAULT_DESK),
  /** The VM image every workroom boots, by id: the SHA-256 of its SHA256SUMS. Set by `shipped-runner image add`. */
  image: z
    .string()
    .regex(/^[0-9a-f]{64}$/)
    .nullable()
    .default(null),
  slots: z.number().int().min(1).max(SLOTS_MAX).default(1),
  cpus: z.number().int().min(1).max(64).default(2),
  memoryMiB: z.number().int().min(1_024).max(1 << 20).default(3_072),
  workDiskMiB: z.number().int().min(1_024).max(1 << 18).default(6_144),
  rootDiskMiB: z.number().int().min(1_024).max(1 << 18).default(4_096),
  /** Below this much free disk the runner takes no work. At least what its VMs' disks can grow to, and `hardFloorGiB`. */
  diskFloorGiB: z.number().int().min(10).max(10_000).default(20),
  /** Below this much free disk the runner destroys its live VMs. */
  hardFloorGiB: z.number().int().min(6).max(10_000).default(6),
  /**
   * The kernel's memory pressure level at which the runner takes no work: 4, critical, the default, or 2, warning, for
   * a Mac that should give its memory to other work first.
   */
  pressureLevel: z.union([z.literal(2), z.literal(4)]).default(4),
  vfkit: z.string().regex(/^\/\S+$/, "vfkit is an absolute path.").default(DEFAULT_VFKIT),
});
export type Config = z.infer<typeof configSchema>;

const LOOPBACK = new Set(["127.0.0.1", "localhost", "[::1]"]);

/** The hidden macOS user deploy/runner/macos/install-user.sh makes, the only one that serves a desk off this Mac. */
export const RUNNER_USER = "_shippedrunner";

/** Whether the desk is a plain http desk on this machine: the tests' and the rehearsal's scripted desk. */
export function loopbackDesk(desk: string): boolean {
  try {
    const url = new URL(desk);
    return url.protocol === "http:" && LOOPBACK.has(url.hostname);
  } catch {
    return false;
  }
}

/**
 * Why `user` may not serve `desk`, or null. A real desk is served only as the runner's own user, never under a person's
 * login, where a workroom's runner would share that person's files and processes; any login serves a scripted desk on
 * this Mac, for tests.
 */
export function serveRefusal(desk: string, user: string): string | null {
  if (user === RUNNER_USER || loopbackDesk(desk)) return null;
  return `The runner serves ${desk} only as ${RUNNER_USER}, the hidden user deploy/runner/macos/install-user.sh makes, not as ${user}. Under any other login it serves only a test desk on this Mac.`;
}

/**
 * Why the desk URL may not be used, or null: an https origin, with no path, query or credentials. `testDesk` lets a
 * plain http desk on this machine through, for the tests and the rehearsal's scripted desk.
 */
export function deskRefusal(desk: string, testDesk = false): string | null {
  let url: URL;
  try {
    url = new URL(desk);
  } catch {
    return `The desk ${JSON.stringify(desk.slice(0, 80))} is not a URL.`;
  }
  if (url.username || url.password || url.search || url.hash || url.pathname !== "/") return "The desk is an origin alone, such as https://desk.shippedagents.com, with no path, query or credentials.";
  if (url.protocol === "https:") return null;
  if (testDesk && loopbackDesk(desk)) return null;
  return "The desk is reached over https only.";
}

/** Why the settings do not fit this Mac, or null: no VM may take more than half its cores or a quarter of its memory. */
export function machineRefusal(config: Config, { cores, memory }: { cores: number; memory: number }): string | null {
  if (config.cpus > Math.floor(cores / 2)) return `cpus is ${config.cpus}; this Mac has ${cores} cores, and a VM may take at most ${Math.floor(cores / 2)}.`;
  const most = Math.floor(memory / 4 / MIB);
  if (config.memoryMiB > most) return `memoryMiB is ${config.memoryMiB}; a VM may take at most a quarter of this Mac's memory, ${most} MiB.`;
  return null;
}

/**
 * Why the disk floors do not hold, or null: taking work needs room for every slot's two disks to fill up, and the hard
 * floor still free after that, or a VM that fills its disks would be destroyed for it.
 */
export function diskRefusal(config: Config): string | null {
  const disks = Math.ceil((config.slots * (config.workDiskMiB + config.rootDiskMiB)) / 1024);
  const least = disks + config.hardFloorGiB;
  if (config.diskFloorGiB < least) return `diskFloorGiB is ${config.diskFloorGiB}; it has to be at least ${least}: ${disks} GiB for ${config.slots === 1 ? "the VM's disks" : `${config.slots} VMs' disks`} and the ${config.hardFloorGiB} GiB hard floor.`;
  return null;
}

/** The settings in `path`, checked; the defaults when there is no file. Throws with what to fix. */
export function loadConfig(path: string, machine: { cores: number; memory: number }, { testDesk = false }: { testDesk?: boolean } = {}): Config {
  let raw: unknown = {};
  try {
    raw = JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw new Error(`${path} is not valid JSON: ${(error as Error).message.slice(0, 120)}`);
  }
  const parsed = configSchema.safeParse(raw);
  if (!parsed.success) {
    const issue = parsed.error.issues[0]!;
    throw new Error(`${path}: ${issue.path.join(".") || "the file"}: ${issue.message}`);
  }
  const why = deskRefusal(parsed.data.desk, testDesk) ?? machineRefusal(parsed.data, machine) ?? diskRefusal(parsed.data);
  if (why) throw new Error(`${path}: ${why}`);
  return parsed.data;
}

export function saveConfig(path: string, config: Config) {
  const temp = `${path}.${process.pid}.tmp`;
  writeFileSync(temp, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 });
  renameSync(temp, path);
}
