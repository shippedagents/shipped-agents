/**
 * The runner's VM image booted the way the runner boots it, under QEMU in the boot stage's container
 * (deploy/runner/boot-check): the kernel and initrd given directly, a blank work disk, vsock for the stream and no
 * network device. Its supervisor is spoken to over vsock as the runner speaks to it. The runner CI job runs this after
 * building the image, with Docker, /dev/vhost-vsock and the image's files in RUNNER_IMAGE_DIR.
 *
 *   RUNNER_IMAGE_DIR=OUT node --test test/runner-boot.ts
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Readable } from "node:stream";
import { browserResultSchema } from "../src/runner/browser.ts";
import { guestHelloSchema, setupAnswerSchema } from "../src/runner/wire.ts";
import { connect } from "../src/workroom/protocol.ts";

const IMAGE = process.env.RUNNER_IMAGE_DIR;
if (!IMAGE) throw new Error("RUNNER_IMAGE_DIR names the folder deploy/runner/build.sh wrote the image to.");

async function lineFrom(stream: Readable): Promise<string> {
  let held = Buffer.alloc(0);
  for (;;) {
    const chunk = stream.read() as Buffer | null;
    if (chunk === null) {
      if (stream.readableEnded) throw new Error(`the stream ended before a line: ${held.toString()}`);
      await Promise.race([once(stream, "readable"), once(stream, "end")]);
      continue;
    }
    const at = chunk.indexOf(0x0a);
    if (at < 0) {
      held = Buffer.concat([held, chunk]);
      continue;
    }
    if (at + 1 < chunk.length) stream.unshift(chunk.subarray(at + 1));
    return Buffer.concat([held, chunk.subarray(0, at)]).toString("utf8");
  }
}

/** `work`, or a failure saying what did not happen within `ms`. */
async function within<T>(ms: number, what: string, work: Promise<T>): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<never>((_, reject) => (timer = setTimeout(() => reject(new Error(`${what} did not happen within ${ms / 1000} s`)), ms)));
  try {
    return await Promise.race([work, late]);
  } finally {
    clearTimeout(timer);
  }
}

const KVM = existsSync("/dev/kvm");
const KEY = "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d";

test("the image boots with no network device, formats its work disk, starts its browser and serves protocol 2 over vsock", { timeout: 900_000 }, async (t) => {
  assert.match(JSON.parse(readFileSync(join(IMAGE, "image.json"), "utf8")).cmdline, / quiet$/, "the runner boots the kernel quiet");
  const logs = mkdtempSync(join(tmpdir(), "sa-boot-"));
  const kvm = KVM ? ["--device", "/dev/kvm"] : [];
  const vm = spawn("docker", ["run", "-i", "--rm", "--init", "--security-opt", "seccomp=unconfined", "--device", "/dev/vhost-vsock", ...kvm, "-v", `${IMAGE}:/image:ro`, "-v", `${logs}:/logs`, "shipped-agents-runner-boot"], { stdio: ["pipe", "pipe", "inherit"] });
  const exited = once(vm, "exit");
  t.after(() => {
    vm.kill("SIGKILL");
    for (const log of ["qemu.log", "serial.log", "console.log"]) if (existsSync(join(logs, log))) process.stderr.write(`--- ${log} ---\n${readFileSync(join(logs, log), "utf8").slice(-20_000)}\n`);
  });
  const began = Date.now();
  const hello = guestHelloSchema.parse(JSON.parse(await within(240_000, "the guest's hello", lineFrom(vm.stdout!))));
  t.diagnostic(`booted in ${Date.now() - began} ms (the guest counts ${hello.bootMs} ms since its kernel started), ${KVM ? "on KVM" : "emulated"}`);
  const instance = randomBytes(16).toString("hex");
  vm.stdin!.write(`${JSON.stringify({ type: "setup", instance, kind: "build", until: Math.floor(Date.now() / 1000) + 3600, browser: true, network: false, sites: ["app.example.com"], secrets: { DEPLOYER_KEY: KEY } })}\n`);
  const setup = setupAnswerSchema.parse(JSON.parse(await within(180_000, "the setup's answer", lineFrom(vm.stdout!))));
  assert.equal(setup.type, "setup-ok", JSON.stringify(setup));
  assert.match((setup as { wallet: string }).wallet, /^0x[0-9a-fA-F]{40}$/, "Chromium started in the VM");
  const room = connect({ input: vm.stdin!, output: vm.stdout! }, instance, { answerMs: 120_000 });
  await room.hello({ commands: 200 }, 2);
  const run = async (command: string) => (await room.exec(command, 120_000)).stdout.head.toString("utf8").trim();
  assert.match(await run("cat /proc/cmdline"), / root=\/dev\/vda rw$/);
  assert.equal(await run("ls /sys/class/net"), "lo", "no network device");
  assert.equal(await run("id -u; id -g; stat -c '%u:%g %a' /work"), "20000\n20000\n20000:20000 2770");
  assert.match(await run("findmnt -no SOURCE,FSTYPE,OPTIONS /work"), /^\/dev\/vdb ext4 .*nosuid.*nodev/);
  assert.match(await run("findmnt -no FSTYPE,OPTIONS /in"), /^tmpfs .*noexec/);
  assert.equal(await run("echo $DEPLOYER_KEY"), "[secret:DEPLOYER_KEY]");
  assert.equal(await run("ls /work/.svm"), "0.8.36");
  assert.equal(await run("node --version | cut -c1-3; bun --version | cut -c1-2; forge --version | head -1 | cut -d' ' -f1-3"), "v24\n1.\nforge Version: 1.8.1");
  assert.equal(await run("touch /evidence/x 2>/dev/null; echo $?"), "1", "the job cannot write the evidence");
  assert.match(await run("ps -o uid=,args= -u 20300"), /20300 socat -ly TCP-LISTEN:3128/, "the egress forwarder runs as its own uid, logging to the journal");
  assert.match(await run("ps -o uid=,args= -u 20200 | head -3"), /20200 .*node/, "the browser service runs as its own uid");
  // No user namespaces: the job cannot make one, and Chromium, whose own sandbox needs them, works without it.
  assert.equal(await run("cat /proc/sys/kernel/unprivileged_userns_clone /proc/sys/user/max_user_namespaces"), "0\n0");
  const unshared = await room.exec("unshare -U true", 60_000);
  assert.notEqual(unshared.exit, 0, `the job made a user namespace: ${unshared.stderr.head.toString("utf8")}`);
  const looked = browserResultSchema.parse(await room.browse({ action: "open", session: "home", viewport: "desktop", url: "https://app.example.com/" }, 60_000));
  assert.equal(looked.error?.code, "navigation", "with no network the page fails to load, and fast");
  const closed = browserResultSchema.parse(await room.browse({ action: "close", session: "home" }, 120_000));
  // Emulated, a screenshot outlasts the browser's evidence budget; on KVM, as on the Mac's own hypervisor, it does not.
  // The rehearsal on the Mac checks both on every run.
  if (KVM) {
    assert.ok((looked.screenshot?.bytes ?? 0) > 0, "Chromium drew its error page");
    assert.ok((closed.video?.bytes ?? 0) > 0, "ffmpeg recorded the session");
  }
  const spawned = await room.spawn("exec sleep 600");
  assert.equal(await run(`ps -o uid=,gid= -p ${spawned.pid} | tr -s ' '`), "20001 20000");
  // Nothing the job prints, logs or provokes reaches the console the runner keeps: not its output, a background
  // command's log, the journal, the console devices, or the egress forwarder's line for each connection turned away.
  const canary = `sa-canary-${randomBytes(6).toString("hex")}`;
  await room.spawn(`echo ${canary}`);
  const loud = await run(`echo ${canary}; echo ${canary} >&2; logger -p user.emerg ${canary}; for d in /dev/hvc0 /dev/console /dev/kmsg /dev/tty0; do (echo ${canary} > $d) 2>/dev/null && echo "$d took it"; done; for i in 1 2 3 4 5; do curl -s -m 5 -x http://127.0.0.1:3128 http://app.example.com/ > /dev/null; done; true`);
  assert.equal(loud, canary);
  await room.close();
  const [code] = await exited;
  assert.equal(code, 0, "the VM powered off when the workroom closed");
  const hvc0 = readFileSync(join(logs, "console.log"), "utf8");
  assert.ok(!hvc0.includes(canary), "the job's output reached the console");
  assert.ok(!hvc0.includes(KEY.slice(2)), "a secret reached the console");
  assert.doesNotMatch(hvc0, /socat\[\d+\]/, "the egress forwarder wrote to the console");
});
