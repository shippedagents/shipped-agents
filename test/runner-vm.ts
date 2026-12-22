import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { rmSync } from "node:fs";
import { connect, type Socket } from "node:net";
import { join } from "node:path";
import { RUNNER_PROTOCOL, setupSchema, type Setup } from "../src/runner/wire.ts";
import { socketsOf } from "../runner/home.ts";
import { consoleOf, jobSockets, type VmLauncher } from "../runner/launcher.ts";
import { processStart } from "../runner/machine.ts";
import { stopProcess } from "../runner/state.ts";

/**
 * A launcher for the runner's tests, with no VM. Each "VM" is a `sleep` process standing in for vfkit, and a guest in
 * this process that connects to the job folder's control socket as the guest's vsock connection would, plays the
 * setup exchange, then does what the test asks: runs workroom/supervisor.ts in its `--plain` mode on the stream
 * (protocol 1, as the desk's docker workrooms speak it), echoes the stream back, or stays silent. With `setup`, the
 * supervisor plays the setup exchange itself (`--plain DIR --setup`), as it does in the VM, and speaks protocol 2; the
 * guest only notes the setup line on its way through. When the supervisor exits the guest powers off, as the real
 * guest does after a close, and the stand-in process ends.
 */

export type Behaviour = "supervisor" | "setup" | "echo" | "silent";
const SUPERVISOR = new URL("../workroom/supervisor.ts", import.meta.url).pathname;

async function readLine(socket: NodeJS.ReadableStream & { unshift: (chunk: Buffer) => void }): Promise<string> {
  let held = Buffer.alloc(0);
  for (;;) {
    const at = held.indexOf(0x0a);
    if (at >= 0) {
      if (at + 1 < held.length) socket.unshift(held.subarray(at + 1));
      return held.subarray(0, at).toString("utf8");
    }
    const [chunk] = (await once(socket, "data")) as [Buffer];
    held = Buffer.concat([held, chunk]);
  }
}

export function scriptedLauncher({ behaviour = "supervisor", wallet = null, setupFails = null }: { behaviour?: Behaviour; wallet?: string | null; setupFails?: string | null } = {}) {
  const setups: Setup[] = [];
  const pids: number[] = [];
  const children = new Set<ChildProcess>();
  let refusal: string | null = null;

  const track = (child: ChildProcess) => {
    children.add(child);
    child.once("exit", () => children.delete(child));
    return child;
  };

  async function guest(dir: string, poweroff: () => void, held: { supervisor: ChildProcess | null; socket: Socket | null }) {
    const socket = connect({ path: socketsOf(dir).control, allowHalfOpen: true });
    held.socket = socket;
    socket.on("error", () => {});
    await once(socket, "connect");
    if (behaviour === "setup") {
      const child = track(spawn(process.execPath, ["--disable-warning=ExperimentalWarning", SUPERVISOR, "serve", "--plain", join(dir, "plain"), "--setup"], { stdio: ["pipe", "pipe", "ignore"] }));
      held.supervisor = child;
      child.stdin!.on("error", () => {});
      socket.write(`${await readLine(child.stdout!)}\n`);
      const line = await readLine(socket);
      setups.push(setupSchema.parse(JSON.parse(line)));
      child.stdin!.write(`${line}\n`);
      socket.pipe(child.stdin!);
      child.stdout!.pipe(socket);
      child.once("exit", poweroff);
      return;
    }
    socket.write(`${JSON.stringify({ type: "guest", protocol: RUNNER_PROTOCOL, bootMs: 5 })}\n`);
    const setup = setupSchema.parse(JSON.parse(await readLine(socket)));
    setups.push(setup);
    socket.write(`${JSON.stringify(setupFails ? { type: "setup-failed", why: setupFails } : { type: "setup-ok", wallet })}\n`);
    if (setupFails) return;
    if (behaviour === "echo") {
      socket.pipe(socket);
      socket.once("finish", poweroff);
      return;
    }
    const child = track(spawn(process.execPath, ["--disable-warning=ExperimentalWarning", SUPERVISOR, "serve", "--instance", setup.instance, "--kind", setup.kind, "--plain", join(dir, "plain")], { stdio: ["pipe", "pipe", "ignore"] }));
    held.supervisor = child;
    child.stdin!.on("error", () => {});
    socket.pipe(child.stdin!);
    child.stdout!.pipe(socket);
    child.once("exit", poweroff);
  }

  const launcher: VmLauncher = {
    refusal: async () => refusal,
    async start(job) {
      const sockets = await jobSockets(job.dir, job.egress);
      const vm = track(spawn("sleep", ["600"], { stdio: "ignore" }));
      await once(vm, "spawn");
      const pid = vm.pid!;
      pids.push(pid);
      const started = (await processStart(pid))!;
      const exited = once(vm, "exit").then(() => {});
      const held: { supervisor: ChildProcess | null; socket: Socket | null } = { supervisor: null, socket: null };
      if (behaviour !== "silent") void guest(job.dir, () => vm.kill("SIGTERM"), held).catch(() => vm.kill("SIGKILL"));
      return {
        pid,
        started,
        control: sockets.control,
        exited,
        console: consoleOf(job.dir),
        said: () => null,
        async destroy() {
          await stopProcess({ pid, started }, processStart, { termMs: 2_000 });
          held.supervisor?.kill("SIGKILL");
          held.socket?.destroy();
          sockets.close();
          rmSync(job.dir, { recursive: true, force: true });
        },
      };
    },
  };

  return {
    launcher,
    setups,
    pids,
    /** What `refusal` answers from now on: vfkit missing, say. */
    refuse: (why: string | null) => void (refusal = why),
    close() {
      for (const child of children) child.kill("SIGKILL");
    },
  };
}
