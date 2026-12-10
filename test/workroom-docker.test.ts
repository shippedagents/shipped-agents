import { after, test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { chmodSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { workroomLauncher } from "../src/bin/desk.ts";
import { DEV_PRICES, loadConfig } from "../src/config.ts";
import { logger } from "../src/log.ts";
import { DESK_LABEL, deskId, dockerLauncher, dockerSettings, INSTANCE_LABEL, MEMORY, runArgs, uidsOf } from "../src/workroom/docker.ts";

// The launcher against a docker command line of the test's own, which records what it was asked. The containers
// themselves are tested in test/workroom-container.ts, which the workroom CI job runs against real ones.

const dir = mkdtempSync(join(tmpdir(), "sa-docker-"));
/** Each started workroom's stdin: closing it ends the fake container, so a failed test leaves nothing running. */
const started: { destroy: () => void }[] = [];
after(() => {
  for (const input of started) input.destroy();
  rmSync(dir, { recursive: true, force: true });
});
const IMAGE = `sha256:${"ab".repeat(32)}`;
const DESK = "d".repeat(32);

/** A docker command that logs each call's arguments, one per line, and then runs `body` (sh). */
function fakeDocker(body: string) {
  const path = join(dir, `docker-${Math.random().toString(16).slice(2)}`);
  const log = `${path}.log`;
  // Each call's record goes in with one write, so two workrooms' calls logged at once do not interleave.
  writeFileSync(path, `#!/bin/sh\nt=$(mktemp '${log}.XXXXXX')\nprintf '%s\\n' "$@" -- > "$t"\ncat "$t" >> '${log}'\nrm -f "$t"\n${body}\n`);
  chmodSync(path, 0o755);
  const calls = () => {
    try {
      return readFileSync(log, "utf8").split("--\n").filter(Boolean).map((call) => call.trimEnd().split("\n"));
    } catch {
      return [];
    }
  };
  /** The calls so far, once the fake has logged `count` of them: it logs after it starts, so after open returns. */
  const settled = async (count: number) => {
    for (const until = Date.now() + 10_000; calls().length < count && Date.now() < until; ) await new Promise((resolve) => setTimeout(resolve, 10));
    return calls();
  };
  return { path, calls, settled };
}

const SERVES = `case "$1" in
  image) echo ${IMAGE} ;;
  run) echo "the supervisor started" >&2; echo serving; exec cat > /dev/null ;;
esac`;

test("a workroom container runs with no network, a read-only root, no capabilities but changing uid and setting the job's out-of-memory floor, and its desk's and instance's labels", () => {
  const args = runArgs({ image: IMAGE, desk: DESK, instance: "i".repeat(32), slot: 3, uidBase: 20_000, kind: "build" });
  for (const arg of ["--network=none", "--ipc=none", "--read-only", "--pull=never", "--cap-drop=ALL", "--cap-add=SETUID", "--cap-add=SETGID", "--cap-add=SYS_RESOURCE", "--security-opt=no-new-privileges", "--pids-limit=256", `--memory=${MEMORY}`, `--memory-swap=${MEMORY}`, "--cpus=2", "--log-driver=none"]) {
    assert.ok(args.includes(arg), arg);
  }
  assert.ok(args.includes("--tmpfs=/work:rw,exec,nosuid,nodev,size=2g,mode=0700,uid=20003,gid=20003"));
  assert.ok(args.includes("--tmpfs=/in:rw,noexec,nosuid,nodev,size=256m,mode=0755"));
  assert.ok(args.includes(`--label=${DESK_LABEL}=${DESK}`) && args.includes(`--label=${INSTANCE_LABEL}=${"i".repeat(32)}`));
  assert.deepEqual(args.slice(args.indexOf(IMAGE)), [IMAGE, "serve", "--instance", "i".repeat(32), "--job-uid", "20003", "--unpack-uid", "20103", "--kind", "build"]);
  // Nothing of the host reaches in, and nothing loosens the default seccomp and AppArmor profiles.
  assert.equal(args.filter((a) => /^(-v|--volume|--mount|--device|--privileged|--cap-add=(?!SETUID|SETGID|SYS_RESOURCE)|--security-opt=(?!no-new-privileges)|--env|-e|--rm)\b/.test(a)).length, 0);
  // 2 GiB for processes plus /work's 2 GiB and /in's 256 MiB, which count against the same limit.
  assert.equal(MEMORY, `${2048 + 2048 + 256}m`);
  const acceptance = runArgs({ image: IMAGE, desk: DESK, instance: "i".repeat(32), slot: 3, uidBase: 20_000, kind: "acceptance" });
  assert.ok(acceptance.includes("--tmpfs=/work:rw,exec,nosuid,nodev,size=2g,mode=1777"));
  assert.deepEqual(uidsOf(20_000, 3), { job: 20_003, unpack: 20_103 });
});

test("the docker settings: an image pinned by digest, 1 to 64 slots, and uids that leave nobody's out", () => {
  assert.deepEqual(dockerSettings({}), { launcher: "docker", image: null, slots: 2, uidBase: 20_000 });
  assert.equal(dockerSettings({ SA_SHELL_IMAGE: IMAGE }).image, IMAGE);
  assert.equal(dockerSettings({ SA_SHELL_IMAGE: `registry.test/workroom@${IMAGE}` }).image, `registry.test/workroom@${IMAGE}`);
  assert.throws(() => dockerSettings({ SA_SHELL_IMAGE: "registry.test/workroom:latest" }), /pinned by digest/);
  assert.throws(() => dockerSettings({ SA_SHELL_LAUNCHER: "podman" }), /docker, the one launcher/);
  for (const slots of ["0", "65", "1.5"]) assert.throws(() => dockerSettings({ SA_SHELL_SLOTS: slots }), /SA_SHELL_SLOTS is a whole number from 1 to 64/);
  assert.equal(dockerSettings({ SA_SHELL_SLOTS: "64" }).slots, 64);
  assert.throws(() => dockerSettings({ SA_SHELL_UID_BASE: "999" }), /SA_SHELL_UID_BASE/);
  assert.throws(() => dockerSettings({ SA_SHELL_UID_BASE: "65400" }), /leaves out 65534/);
  assert.equal(dockerSettings({ SA_SHELL_UID_BASE: "65535" }).uidBase, 65_535);
});

test("a desk's workroom id is made once, kept in its data folder and readable only by the desk", () => {
  const data = join(dir, "data");
  const id = deskId(data);
  assert.match(id, /^[0-9a-f]{32}$/);
  assert.equal(deskId(data), id);
  assert.equal(statSync(join(data, "workroom-desk.id")).mode & 0o777, 0o600);
  assert.notEqual(deskId(join(dir, "other")), id);
  writeFileSync(join(data, "workroom-desk.id"), "not an id\n");
  assert.throws(() => deskId(data), /does not hold a workroom desk id/);
});

test("the launcher reads the image's id without pulling it, and refuses the shell when it is not on the machine", async () => {
  const here = fakeDocker(SERVES);
  assert.equal(await dockerLauncher({ image: IMAGE, slots: 1, uidBase: 20_000, desk: DESK, docker: here.path }).image(), IMAGE);
  assert.deepEqual(here.calls(), [["image", "inspect", "--format={{.Id}}", IMAGE]]);
  const missing = fakeDocker(`echo "Error: No such image: ${IMAGE}" >&2; exit 1`);
  await assert.rejects(dockerLauncher({ image: IMAGE, slots: 1, uidBase: 20_000, desk: DESK, docker: missing.path }).image(), /is not on this machine \(Error: No such image: .*\), and the desk never pulls one/);
  assert.equal(missing.calls().flat().includes("pull"), false);
});

test("cleanup lists only this desk's containers by its label and removes them", async () => {
  const docker = fakeDocker(`[ "$1" = ps ] && printf 'c1\\nc2\\n'; exit 0`);
  assert.equal(await dockerLauncher({ image: IMAGE, slots: 1, uidBase: 20_000, desk: DESK, docker: docker.path }).cleanup(), 2);
  assert.deepEqual(docker.calls(), [["ps", "--all", "--quiet", "--no-trunc", `--filter=label=${DESK_LABEL}=${DESK}`], ["rm", "--force", "c1", "c2"]]);
  const none = fakeDocker("exit 0");
  assert.equal(await dockerLauncher({ image: IMAGE, slots: 1, uidBase: 20_000, desk: DESK, docker: none.path }).cleanup(), 0);
  assert.deepEqual(none.calls().map((c) => c[0]), ["ps"], "nothing listed, nothing removed");
});

test("a workroom takes a free slot's uids, its slot is free again once it is destroyed, and a container already gone counts as destroyed", async () => {
  const docker = fakeDocker(SERVES);
  const logged = new EventEmitter();
  const launcher = dockerLauncher({ image: IMAGE, slots: 2, uidBase: 20_000, desk: DESK, docker: docker.path, log: (line, level) => void logged.emit("line", `${level} ${line}`) });
  await launcher.image();
  const a = await launcher.open("task-a");
  const b = await launcher.open("task-b", undefined, { kind: "acceptance" });
  started.push(a.input, b.input);
  assert.deepEqual([a.slot, b.slot, a.image], [0, 1, IMAGE]);
  await assert.rejects(launcher.open("task-c"), /All 2 workroom slots are in use/);
  const runs = await docker.settled(3);
  const runOf = (instance: string) => runs.find((c) => c[0] === "run" && c.includes(`--name=sa-workroom-${instance}`)) ?? [];
  assert.deepEqual(runOf(a.instance).slice(-6), ["--job-uid", "20000", "--unpack-uid", "20100", "--kind", "build"]);
  assert.deepEqual(runOf(b.instance).slice(-6), ["--job-uid", "20001", "--unpack-uid", "20101", "--kind", "acceptance"]);

  // The fake writes its line to stderr before it says it is serving, and the launcher logs what it kept once the
  // container has closed, after its removal.
  await new Promise((resolve) => a.output.once("data", resolve));
  const aLogged = new Promise<string>((resolve) => logged.on("line", (line: string) => void (line.includes(`workroom ${a.instance} `) && resolve(line))));
  await a.destroy();
  assert.deepEqual(docker.calls().at(-1), ["rm", "--force", `sa-workroom-${a.instance}`]);
  const c = await launcher.open("task-c");
  started.push(c.input);
  assert.equal(c.slot, 0);
  await a.destroy();
  assert.equal(docker.calls().filter((call) => call[0] === "rm").length, 1, "a destroyed workroom is not removed twice");
  await b.destroy();
  await c.destroy();
  assert.ok((await aLogged).endsWith(`workroom ${a.instance} of task task-a: the supervisor started`), "what the container wrote reaches the log");

  // A container docker no longer knows is gone, as a removal of it would leave it.
  const gone = fakeDocker(`case "$1" in run) exec cat > /dev/null ;; rm) echo "Error response from daemon: No such container: $3" >&2; exit 1 ;; esac`);
  const once = dockerLauncher({ image: IMAGE, slots: 1, uidBase: 20_000, desk: DESK, docker: gone.path });
  await (await once.open("task-g")).destroy();
  await (await once.open("task-h")).destroy();

  // A removal that fails keeps the slot taken: the uids are not free while the container may still run.
  const failing = fakeDocker(`case "$1" in run) exec cat > /dev/null ;; rm) echo "Error response from daemon: cannot remove" >&2; exit 1 ;; esac`);
  const stuck = dockerLauncher({ image: IMAGE, slots: 1, uidBase: 20_000, desk: DESK, docker: failing.path });
  const d = await stuck.open("task-d");
  started.push(d.input);
  await assert.rejects(d.destroy(), /cannot remove/);
  await assert.rejects(stuck.open("task-e"), /slots are in use/);
  d.input.destroy();
});

test("a container that ends under the desk's writes is a lost workroom, not a crash", async () => {
  const docker = fakeDocker(`exit 0`);
  const room = await dockerLauncher({ image: IMAGE, slots: 1, uidBase: 20_000, desk: DESK, docker: docker.path }).open("task");
  const ended = new Promise((resolve) => room.output.on("end", resolve).resume());
  await ended;
  for (let i = 0; i < 4; i++) {
    room.input.write(Buffer.alloc(1 << 16));
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
});

test("a destroy that hangs is cut off by its signal and keeps the slot taken; a second destroy while one runs waits on it", async () => {
  const docker = fakeDocker(`case "$1" in run) exec cat > /dev/null ;; rm) exec sleep 60 ;; esac`);
  const launcher = dockerLauncher({ image: IMAGE, slots: 1, uidBase: 20_000, desk: DESK, docker: docker.path });
  const room = await launcher.open("task");
  started.push(room.input);
  await docker.settled(1);
  const began = Date.now();
  const first = room.destroy(AbortSignal.timeout(300));
  const second = room.destroy();
  await assert.rejects(first, /abort/i);
  await assert.rejects(second, /abort/i);
  assert.ok(Date.now() - began < 5_000);
  assert.equal(docker.calls().filter((c) => c[0] === "rm").length, 1, "one removal ran for both calls");
  await assert.rejects(launcher.open("next"), /slots are in use/, "a timed-out destroy frees nothing");
});

test("an open that fails after taking a slot keeps it until what it may have started is removed, and frees it once that works", async () => {
  // Docker cannot be started at first, so the open fails, and the removal fails with it; a second later both work.
  const docker = fakeDocker(`case "$1" in run) exec cat > /dev/null ;; esac`);
  chmodSync(docker.path, 0o644);
  const launcher = dockerLauncher({ image: IMAGE, slots: 1, uidBase: 20_000, desk: DESK, docker: docker.path });
  await assert.rejects(launcher.open("task"), /EACCES/);
  await assert.rejects(launcher.open("task"), /slots are in use/, "a failed open frees nothing by itself");
  chmodSync(docker.path, 0o755);
  for (const until = Date.now() + 10_000; Date.now() < until; ) {
    const room = await launcher.open("task").catch(() => null);
    if (room) {
      started.push(room.input);
      const rm = docker.calls().find((c) => c[0] === "rm");
      assert.match(rm?.[2] ?? "", /^sa-workroom-[0-9a-f]{32}$/, "freed by removing the failed open's container by its name");
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.fail("the slot was not freed after its container was removed");
});

test("an open given up before it starts takes no slot; one whose container cannot be removed keeps its slot", async () => {
  const docker = fakeDocker(`case "$1" in run) exec cat > /dev/null ;; esac`);
  const launcher = dockerLauncher({ image: IMAGE, slots: 1, uidBase: 20_000, desk: DESK, docker: docker.path });
  await assert.rejects(launcher.open("task", AbortSignal.abort()), /abort/i);
  const room = await launcher.open("task");
  started.push(room.input);
  assert.equal(room.slot, 0);

  const stuck = dockerLauncher({ image: IMAGE, slots: 1, uidBase: 20_000, desk: DESK, docker: join(dir, "no-docker-here") });
  await assert.rejects(stuck.open("task"), /ENOENT/);
  await new Promise((resolve) => setTimeout(resolve, 100));
  await assert.rejects(stuck.open("task"), /slots are in use/);
});

const silent = logger({ write: () => {} });

test("boot with the shell on: the image must be on the machine, and an earlier run's workrooms of this desk are removed", async () => {
  const data = join(dir, "boot");
  const config = (env: Record<string, string>) => loadConfig({ ...DEV_PRICES, SA_DEV: "1", SA_DATA_DIR: data, SA_SHELL_DIR: join(dir, "boot-files"), ...env });
  const docker = fakeDocker(`case "$1" in image) echo ${IMAGE} ;; ps) echo left ;; esac`);
  assert.deepEqual(await workroomLauncher(config({}), { log: silent, docker: docker.path }), {}, "the shell off, no launcher");
  assert.deepEqual(docker.calls(), []);
  await assert.rejects(workroomLauncher(config({ SA_SHELL: "1" }), { log: silent, docker: docker.path }), /SA_SHELL=1 needs SA_SHELL_IMAGE/);
  const { launcher } = await workroomLauncher(config({ SA_SHELL: "1", SA_SHELL_IMAGE: IMAGE }), { log: silent, docker: docker.path });
  assert.ok(launcher);
  assert.deepEqual(docker.calls().map((c) => c[0]), ["image", "ps", "rm"]);
  assert.ok(docker.calls()[1]!.includes(`--filter=label=${DESK_LABEL}=${deskId(data)}`));
  const missing = fakeDocker(`echo "Error: No such image" >&2; exit 1`);
  await assert.rejects(workroomLauncher(config({ SA_SHELL: "1", SA_SHELL_IMAGE: IMAGE }), { log: silent, docker: missing.path }), /is not on this machine/);
  assert.deepEqual(await workroomLauncher(config({ SA_SHELL: "1", SA_SHELL_IMAGE: IMAGE, SA_DEV: "0" }), { log: silent, docker: docker.path }), {}, "boot's own refusal says why");
});
