import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { access, chmod, constants, open, stat } from "node:fs/promises";
import { chmodSync, closeSync, mkdirSync, openSync, readFileSync, rmSync } from "node:fs";
import { createServer, type Server, type Socket } from "node:net";
import { join } from "node:path";
import { promisify } from "node:util";
import { socketsOf } from "./home.ts";
import { stopProcess, type ProcessStart } from "./state.ts";

/** One workroom's VM as the runner asks for it. */
export interface VmJob {
  instance: string;
  /** Its job folder, made fresh by the launcher and deleted by `destroy`. */
  dir: string;
  /** Serves each connection the guest makes on its egress port. */
  egress: (socket: Socket) => void;
}

export interface Vm {
  readonly pid: number;
  /** The process's start time, which with the pid names it for good (state.json). */
  readonly started: string;
  /** The guest's first connection on its control port: the setup exchange, then the workroom's stream. */
  readonly control: Promise<Socket>;
  /** Settles when the VM's process has exited, whoever ended it. */
  readonly exited: Promise<void>;
  /** The file the VM's console goes to, which grows for as long as the guest prints. */
  readonly console: string;
  /** The launcher's last word on the VM, such as why vfkit stopped, or null. */
  said(): string | null;
  /** Stops the VM, SIGTERM and then SIGKILL, and deletes its folder. */
  destroy(): Promise<void>;
}

/** Starts VMs. The runner's one implementation is vfkit; the tests have a scripted one. */
export interface VmLauncher {
  /** Why no VM can start on this machine, or null. */
  refusal(): Promise<string | null>;
  start(job: VmJob): Promise<Vm>;
}

const listen = (server: Server, path: string) =>
  new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(path, () => {
      server.off("error", reject);
      chmodSync(path, 0o600);
      resolve();
    });
  });

/**
 * Makes the job folder fresh and listens on its two sockets, before anything can connect to them: vfkit dials a socket
 * when the guest connects to its vsock port, and finds nobody if the runner is not there first. The control socket
 * takes one connection, the guest's first; the egress socket serves each one with `egress`.
 */
export async function jobSockets(dir: string, egress: (socket: Socket) => void): Promise<{ control: Promise<Socket>; close(): void }> {
  const paths = socketsOf(dir);
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  let take!: (socket: Socket) => void;
  const control = new Promise<Socket>((resolve) => (take = resolve));
  let taken = false;
  const controlServer = createServer({ allowHalfOpen: true }, (socket) => {
    if (taken) return void socket.destroy();
    taken = true;
    take(socket);
  });
  const egressServer = createServer({ allowHalfOpen: true }, egress);
  await listen(controlServer, paths.control);
  await listen(egressServer, paths.egress);
  return {
    control,
    close() {
      controlServer.close();
      egressServer.close();
    },
  };
}

/**
 * The guest's kernel command line. Apple's framework gives a Linux guest no console but the virtio one, whose driver
 * loads only from the initrd: with hvc0 alone named, the kernel finds no console at all and the boot stalls before the
 * initrd runs. tty0 is built in, so the boot goes on, and hvc0 takes over the console once its driver loads.
 */
export const CMDLINE = "console=tty0 console=hvc0 root=/dev/vda rw quiet";
export const consoleOf = (dir: string) => join(dir, "console.log");

/** The last line vfkit wrote to its log in the job folder, cut to 200 characters, or null. */
export function vfkitSaid(dir: string): string | null {
  try {
    // The last line with words in it: an error vfkit prints over several lines ends in a lone brace.
    const last = readFileSync(join(dir, "vfkit.log"), "utf8").split("\n").map((line) => line.trim()).findLast((line) => /[a-z]/i.test(line));
    return last ? last.slice(0, 200) : null;
  } catch {
    return null;
  }
}
const MIB = 1 << 20;

/**
 * vfkit's command line for one VM: two vCPUs and 3 GiB by default, the image's kernel booted directly, the root clone
 * and the work disk as block devices, the control and egress vsock ports bridged to the job folder's sockets, the
 * console to a file, and a random number source. No network device, no shared folder, no REST server (vfkit's default
 * is none). `listen` (vfkit's default, written out) means vfkit dials the socket when the guest connects to the port.
 *
 * Flags as documented for vfkit v0.6.4, https://github.com/crc-org/vfkit/blob/v0.6.4/doc/usage.md (the vsock modes in
 * pkg/vf/vsock.go at the same tag), and checked against `vfkit --help` and its option parser on this Mac: every device
 * below parses, and vfkit stops at the kernel when it is missing.
 */
export function vfkitArgs({ cpus, memoryMiB, dir, image }: { cpus: number; memoryMiB: number; dir: string; image: string }): string[] {
  for (const path of [dir, image]) if (/[,"]/.test(path)) throw new Error(`vfkit cannot take a path with a comma or a quote in it: ${path}`);
  const { control, egress } = socketsOf(dir);
  return [
    "--cpus",
    String(cpus),
    "--memory",
    String(memoryMiB),
    "--bootloader",
    `linux,kernel=${join(image, "vmlinux")},initrd=${join(image, "initrd.img")},cmdline="${CMDLINE}"`,
    "--device",
    `virtio-blk,path=${join(dir, "root.img")}`,
    "--device",
    `virtio-blk,path=${join(dir, "work.img")}`,
    "--device",
    `virtio-vsock,port=1024,socketURL=${control},listen`,
    "--device",
    `virtio-vsock,port=1025,socketURL=${egress},listen`,
    "--device",
    `virtio-serial,logFilePath=${consoleOf(dir)}`,
    "--device",
    "virtio-rng",
  ];
}

export interface VfkitOptions {
  vfkit: string;
  /** The installed image's folder. */
  image: string;
  cpus: number;
  memoryMiB: number;
  workDiskMiB: number;
  rootDiskMiB: number;
  processStart: ProcessStart;
  termMs?: number;
}

/**
 * The vfkit launcher. Each VM's root disk is an APFS clone of the image's rootfs.img (`cp -c`: no copy, its own blocks
 * only once written), grown to `rootDiskMiB`; its work disk is a new sparse file the guest formats at boot.
 */
export function vfkitLauncher(options: VfkitOptions): VmLauncher {
  return {
    async refusal() {
      try {
        await access(options.vfkit, constants.X_OK);
        return null;
      } catch {
        return `vfkit is not installed at ${options.vfkit}.`;
      }
    },
    async start(job) {
      const sockets = await jobSockets(job.dir, job.egress);
      try {
        const root = join(job.dir, "root.img");
        await promisify(execFile)("/bin/cp", ["-c", join(options.image, "rootfs.img"), root], { timeout: 60_000 });
        // The clone keeps the installed image's read-only mode; the VM writes to its own copy.
        await chmod(root, 0o600);
        const rootBytes = options.rootDiskMiB * MIB;
        if ((await stat(root)).size > rootBytes) throw new Error(`The image's root file system is larger than rootDiskMiB (${options.rootDiskMiB}).`);
        for (const [name, bytes, mode] of [["root.img", rootBytes, "r+"], ["work.img", options.workDiskMiB * MIB, "wx"]] as const) {
          const file = await open(join(job.dir, name), mode, 0o600);
          await file.truncate(bytes);
          await file.close();
        }
        // vfkit's own messages stay in the job folder, beside the console log, and go with it.
        const output = openSync(join(job.dir, "vfkit.log"), "w", 0o600);
        const child = spawn(options.vfkit, vfkitArgs({ cpus: options.cpus, memoryMiB: options.memoryMiB, dir: job.dir, image: options.image }), { stdio: ["ignore", output, output] });
        closeSync(output);
        const spawned = await Promise.race([once(child, "spawn").then(() => null), once(child, "error").then(([error]) => error as Error)]);
        if (spawned) throw new Error(`vfkit did not start: ${spawned.message}`);
        child.on("error", () => {});
        const pid = child.pid!;
        const exited = once(child, "exit").then(() => {});
        const started = await options.processStart(pid);
        if (!started) {
          // Its log is complete once it has exited, which it has or is about to.
          await Promise.race([exited, new Promise((resolve) => setTimeout(resolve, 2_000).unref())]);
          const said = vfkitSaid(job.dir);
          throw new Error(`vfkit exited as soon as it started${said ? `: ${said}` : "."}`);
        }
        return {
          pid,
          started,
          control: sockets.control,
          exited,
          console: consoleOf(job.dir),
          said: () => vfkitSaid(job.dir),
          async destroy() {
            const stopped = await stopProcess({ pid, started }, options.processStart, options.termMs === undefined ? {} : { termMs: options.termMs });
            sockets.close();
            if (!stopped) throw new Error(`The VM of workroom ${job.instance} (vfkit, pid ${pid}) did not stop.`);
            rmSync(job.dir, { recursive: true, force: true });
          },
        };
      } catch (error) {
        sockets.close();
        rmSync(job.dir, { recursive: true, force: true });
        throw error;
      }
    },
  };
}
