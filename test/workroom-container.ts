/**
 * The workroom against real containers: the desk's side (the protocol, the live workrooms, the docker launcher) with
 * the image of deploy/workroom/Dockerfile. Each test desk has a uid base and a desk id of its own, as two desks on one
 * machine would. The workroom CI job builds the image and runs this file with its id in WORKROOM_IMAGE; nothing
 * here runs without Docker.
 *
 *   WORKROOM_IMAGE=$(deploy/workroom/build.sh) npm run test:workroom
 */
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { promisify } from "node:util";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import { shown } from "../src/hostile.ts";
import { dockerLauncher, uidsOf, type DockerLauncher, type Kind } from "../src/workroom/docker.ts";
import { workrooms, type Workrooms } from "../src/workroom/launcher.ts";
import { connect, OUTPUT_MAX, WorkroomRefused, type Exited, type Workroom } from "../src/workroom/protocol.ts";

const IMAGE = process.env.WORKROOM_IMAGE;
if (!IMAGE) throw new Error("WORKROOM_IMAGE names the workroom image these tests run: the workroom CI job builds it.");
const BOUNDED = { timeout: 180_000 };
const run = promisify(execFile);
const docker = async (...args: string[]) => (await run("docker", args, { encoding: "utf8", maxBuffer: 16 << 20 })).stdout;
const now = () => Math.floor(Date.now() / 1000);
const sha = (b: Buffer) => createHash("sha256").update(b).digest("hex");
const text = (r: Exited, stream: "stdout" | "stderr" = "stdout") => r[stream].head.toString("utf8");
setFlagsFromString("--expose-gc");
// So a collection frees dead buffers before it returns. V8 sweeps them on another thread by default, and a reading taken
// right after gc() could count tens of MiB already dead.
setFlagsFromString("--no-concurrent-array-buffer-sweeping");
const gc = runInNewContext("gc") as () => void;

interface Desk {
  id: string;
  uidBase: number;
  launcher: DockerLauncher;
  rooms: Workrooms;
}
const desks: Desk[] = [];
let nextBase = 30_000;

/** A desk's workrooms: a desk id and 200 uids no other test desk has. */
function desk({ slots = 2 } = {}): Desk {
  const id = randomBytes(16).toString("hex");
  const uidBase = nextBase;
  nextBase += 200;
  const launcher = dockerLauncher({ image: IMAGE!, slots, uidBase, desk: id, log: (line) => process.stderr.write(`${line}\n`) });
  const d = { id, uidBase, launcher, rooms: workrooms(launcher) };
  desks.push(d);
  return d;
}

after(async () => {
  for (const d of desks) {
    await d.rooms.closeAll();
    await d.launcher.cleanup();
  }
});

/** A build workroom through the desk's own live workrooms, as a run opens one. */
async function opened(d: Desk, { until = now() + 3_600 } = {}) {
  const task = randomUUID();
  const room = await d.rooms.open(task, { until, bind: () => {}, limits: { commands: 200 } });
  return { task, room, name: `sa-workroom-${room.instance}`, slot: d.rooms.about(task).slot! };
}

/** A workroom straight from the launcher, of either kind, said hello to. */
async function raw(d: Desk, kind: Kind) {
  const o = await d.launcher.open(randomUUID(), undefined, { kind });
  const room = connect(o, o.instance);
  await room.hello({});
  return { room, opened: o, name: `sa-workroom-${o.instance}` };
}

/** The processes of `uid` in a container, as root inside it sees them. */
async function processesOf(name: string, uid: number) {
  const listed = await docker("exec", name, "ps", "-eo", "uid=,pid=,stat=,args=");
  return listed.split("\n").filter((line) => line.trim().split(/\s+/)[0] === String(uid));
}

/** Whether this machine, Docker's host, runs AppArmor. */
function apparmor() {
  try {
    return readFileSync("/sys/module/apparmor/parameters/enabled", "utf8").trim() === "Y";
  } catch {
    return false;
  }
}

const exists = async (name: string) => (await docker("ps", "--all", "--quiet", `--filter=name=^${name}$`)).trim() !== "";

/** Each command must fail: exit other than 0, or killed. */
async function allFail(room: Workroom, commands: Record<string, string>) {
  for (const [what, command] of Object.entries(commands)) {
    const r = await room.exec(command, 20_000);
    assert.notEqual(r.exit, 0, `${what} should fail; it printed ${JSON.stringify(text(r))} ${JSON.stringify(text(r, "stderr"))}`);
  }
}

test("26: a fork bomb ends with its command, the supervisor answers, the next command works, and no job process is left", BOUNDED, async () => {
  const d = desk();
  const { task, room, name, slot } = await opened(d);
  const limit = await room.exec("ulimit -u", 10_000);
  assert.equal(text(limit).trim(), "128");
  const bomb = await room.exec("bomb() { bomb | bomb & }; bomb; while :; do :; done", 5_000);
  assert.deepEqual([bomb.timedOut, bomb.killedFor], [true, "timeout"]);
  assert.deepEqual(await processesOf(name, uidsOf(d.uidBase, slot).job), []);
  assert.equal(text(await room.exec("echo after", 10_000)), "after\n");
  assert.deepEqual(await d.rooms.close(task, "delivered"), { instance: room.instance, why: "delivered", destroyed: true, tries: 1 });
  assert.equal(await exists(name), false);
});

test("27: two workrooms at once, each with its own uid, and a fork bomb in one: the other's commands run normally throughout", BOUNDED, async () => {
  const d = desk();
  const a = await opened(d);
  const b = await opened(d);
  assert.notEqual(a.slot, b.slot);
  assert.equal(text(await a.room.exec("id -u", 10_000)).trim(), String(uidsOf(d.uidBase, a.slot).job));
  assert.equal(text(await b.room.exec("id -u", 10_000)).trim(), String(uidsOf(d.uidBase, b.slot).job));
  const bombing = a.room.exec("bomb() { bomb | bomb & }; bomb; while :; do :; done", 15_000);
  await new Promise((resolve) => setTimeout(resolve, 2_000));
  for (let i = 1; i <= 8; i++) {
    const began = Date.now();
    const r = await b.room.exec(`echo $((${i} * 7)); ls /work | wc -l; python3 -c 'print(sum(range(${i * 1000})))'`, 10_000);
    assert.equal(r.exit, 0, text(r, "stderr"));
    assert.equal(text(r), `${i * 7}\n0\n${(i * 1000 * (i * 1000 - 1)) / 2}\n`);
    assert.ok(Date.now() - began < 5_000, `command ${i} took ${Date.now() - began} ms beside the bomb`);
  }
  assert.equal((await bombing).killedFor, "timeout");
  assert.deepEqual(await processesOf(a.name, uidsOf(d.uidBase, a.slot).job), []);
});

test("28: a command past its timeout is killed within the grace, and so is one that ignores SIGTERM", BOUNDED, async () => {
  const d = desk();
  const { room, name, slot } = await opened(d);
  for (const command of ["sleep 1000", "trap '' TERM; sleep 1000 & trap '' TERM; sleep 1000"]) {
    const began = Date.now();
    const r = await room.exec(command, 2_000);
    const took = Date.now() - began;
    assert.deepEqual([r.timedOut, r.killedFor], [true, "timeout"], command);
    assert.ok(took >= 2_000 && took < 7_000, `${command}: answered after ${took} ms`);
    assert.deepEqual(await processesOf(name, uidsOf(d.uidBase, slot).job), [], command);
  }
});

test("29: what a command leaves running is gone after the call, and the deadline destroys the workroom even with its supervisor stopped", BOUNDED, async () => {
  const d = desk();
  const { room, name, slot } = await opened(d);
  const r = await room.exec("setsid nohup sleep 1000 >/dev/null 2>&1 & ( (sleep 1000 &) & ); (trap '' TERM HUP INT; exec sleep 1000) & echo started", 10_000);
  assert.equal(text(r), "started\n");
  assert.deepEqual(await processesOf(name, uidsOf(d.uidBase, slot).job), []);

  const late = await opened(d, { until: now() + 5 });
  // The supervisor stops answering anything: only the launcher can end this workroom now.
  await docker("exec", late.name, "pkill", "-STOP", "-f", "^/usr/local/bin/node .*/opt/workroom/supervisor.ts serve");
  const closed = await (async () => {
    for (const until = Date.now() + 90_000; Date.now() < until; ) {
      if (!(await exists(late.name))) return d.rooms.close(late.task, "delivered");
      await new Promise((resolve) => setTimeout(resolve, 1_000));
    }
    return null;
  })();
  assert.deepEqual(closed && [closed.why, closed.destroyed], ["deadline", true]);
});

test("30: a command that fills /work and then allocates is killed by the out-of-memory killer, and the supervisor answers; the job cannot lower its out-of-memory score", BOUNDED, async () => {
  const d = desk();
  const { room } = await opened(d);
  assert.equal(text(await room.exec("cat /proc/self/oom_score_adj", 10_000)).trim(), "1000");
  // 1000 is a floor: a job that lowered it could leave the supervisor the likelier pick.
  await allFail(room, {
    "its own score to 0": "echo 0 > /proc/self/oom_score_adj",
    "its shell's score to 999": "echo 999 > /proc/$$/oom_score_adj",
    "a child's score to 0": "sleep 30 & p=$!; echo 0 > /proc/$p/oom_score_adj; s=$?; kill $p; exit $s",
  });
  assert.equal(text(await room.exec("cat /proc/self/oom_score_adj", 10_000)).trim(), "1000");
  const r = await room.exec("head -c 2000M /dev/zero > /work/fill && python3 -c 'b = bytes(1) * (3 << 30)'; echo \"exit $?\"", 120_000);
  assert.equal(text(r).trim(), "exit 137", `${text(r)} ${text(r, "stderr")}`);
  assert.equal(text(await room.exec("rm /work/fill && echo freed", 10_000)), "freed\n");
});

test("31: writes outside /work fail, /work takes its 2 GiB, and no file in the image has a setuid or setgid bit", BOUNDED, async () => {
  const d = desk();
  const { room } = await opened(d);
  await allFail(room, {
    root: "touch /x",
    in: "touch /in/x",
    etc: "touch /etc/x",
    usr: "touch /usr/x",
    tmp: "touch /tmp/x",
    home: "touch /root/x",
    "the supervisor's output": "echo x > /proc/1/fd/1",
    "shared memory": "touch /dev/shm/x",
    mount: "mkdir -p /work/m && mount -t tmpfs none /work/m",
    "a setuid chmod": "chmod u+s /usr/bin/python3",
  });
  const mounted = text(await room.exec("grep ' /work ' /proc/self/mountinfo", 10_000));
  assert.match(mounted, /nosuid/);
  const filled = await room.exec("dd if=/dev/zero of=/work/big bs=1M count=2100 2>/dev/null; echo $?; stat -c %s /work/big; rm /work/big", 120_000);
  const [status, size] = text(filled).trim().split("\n");
  assert.notEqual(status, "0", "dd stops at the folder's size");
  assert.ok(Number(size) >= 2_040 << 20 && Number(size) <= 2 * 2 ** 30, `${size} bytes written`);
  const setuid = await docker("run", "--rm", "--network=none", "--entrypoint=find", IMAGE!, "/", "-xdev", "-perm", "/6000", "-type", "f");
  assert.equal(setuid.trim(), "");
});

test("32: a gigabyte of output is cut at 64 MiB, every byte up to there reaches the desk, and the desk's memory stays bounded", BOUNDED, async () => {
  const d = desk();
  const { room } = await opened(d);
  const held = () => {
    gc();
    const m = process.memoryUsage();
    return m.heapUsed + m.arrayBuffers;
  };
  const base = held();
  let peak = base;
  const sampling = setInterval(() => void (peak = Math.max(peak, held())), 50);
  const r = await room.exec("head -c 1G /dev/zero | tr '\\0' 'a'", 60_000);
  clearInterval(sampling);
  assert.equal(r.killedFor, "output");
  assert.equal(r.stdout.bytes, OUTPUT_MAX);
  assert.equal(r.stdout.sha256, sha(Buffer.alloc(OUTPUT_MAX, "a")));
  assert.ok(peak - base < 24 << 20, `the desk held ${((peak - base) / (1 << 20)).toFixed(1)} MiB more at most`);
});

/** The entries of a tar, by the names a pax-aware reader sees. */
function entriesOf(tar: Buffer) {
  const out: Buffer[] = [];
  let name: Buffer | null = null;
  for (let at = 0; at + 512 <= tar.length; ) {
    const h = tar.subarray(at, at + 512);
    if (h.every((b) => b === 0)) break;
    const size = parseInt(h.subarray(124, 136).toString("latin1"), 8);
    const body = tar.subarray(at + 512, at + 512 + size);
    at += 512 + Math.ceil(size / 512) * 512;
    if (h[156] === 0x78) {
      name = Buffer.from(body.subarray(body.indexOf(0x20) + "path=".length + 1, body.length - 1));
      continue;
    }
    out.push(name ?? Buffer.from(h.subarray(0, h.indexOf(0) < 0 ? 100 : Math.min(100, h.indexOf(0)))));
    name = null;
  }
  return out;
}

test("33: hostile names in /work/out are archived as data, shown escaped, and nothing is written on the desk by any of them", BOUNDED, async () => {
  const d = desk();
  const { room } = await opened(d);
  const before = readdirSync(".").sort();
  const names = [Buffer.from("new\nline"), Buffer.from("-rf"), Buffer.from(".."), Buffer.alloc(255, "n"), Buffer.from("‮evil"), Buffer.from("\u001b[2J"), Buffer.from("é"), Buffer.from("é")];
  // The names reach bash as hex, so nothing between here and the workroom reads them as anything but bytes.
  const made = names.filter((n) => !n.equals(Buffer.from(".."))).map((n) => `printf x > "out/$(printf '${[...n].map((b) => `\\x${b.toString(16).padStart(2, "0")}`).join("")}')"`);
  const r = await room.exec(["mkdir -p out/..dir", ...made].join(" && "), 10_000);
  assert.equal(r.exit, 0, text(r, "stderr"));
  const chunks: Buffer[] = [];
  const answer = await room.archive(256 << 20, (chunk) => void chunks.push(Buffer.from(chunk)));
  const tar = Buffer.concat(chunks);
  assert.equal(answer.sha256, sha(tar));
  const listed = entriesOf(tar);
  for (const n of names.filter((n) => !n.equals(Buffer.from("..")))) assert.ok(listed.some((l) => l.equals(n)), `holds ${JSON.stringify(n.toString("utf8"))}`);
  assert.ok(listed.some((l) => l.equals(Buffer.from("..dir/"))));
  for (const l of listed) assert.doesNotMatch(shown(l), /[\u0000-\u0008\u000b-\u001f\u007f-\u009f‪-‮⁦-⁩]/);
  assert.equal(shown(Buffer.from("‮evil")), "\\u{202E}evil");
  assert.deepEqual(readdirSync(".").sort(), before, "the desk wrote nothing by any name in the archive");
});

/** A tar by hand: one header of `type` claiming `claimed` bytes, then `carried` bytes of data. */
function handMade(name: string, claimed: number, carried: number, type = "0") {
  const h = Buffer.alloc(512);
  h.write(name, 0, "latin1");
  h.write("0000644\0", 100, "latin1");
  h.write(`${claimed.toString(8).padStart(11, "0")}\0`, 124, "latin1");
  h.write("00000000000\0", 136, "latin1");
  h.write("        ", 148, "latin1");
  h.write(type, 156, "latin1");
  h.write("ustar\0", 257, "latin1");
  h.write("00", 263, "latin1");
  let sum = 0;
  for (const b of h) sum += b;
  h.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148, "latin1");
  return Buffer.concat([h, Buffer.alloc(carried, 0x61)]);
}

test("34: links, pipes and a 10 GB sparse file: links and pipes skipped and counted, the sparse file over the cap and no archive sent; unpack refuses a tar that claims too much", BOUNDED, async () => {
  const d = desk();
  const { room } = await opened(d);
  const r = await room.exec("mkdir -p out && ln -s /etc/passwd out/passwd && printf x > out/one && ln out/one out/two && mkfifo out/pipe && truncate -s 10G out/sparse", 10_000);
  assert.equal(r.exit, 0, text(r, "stderr"));
  const answer = await room.archive(256 << 20, () => assert.fail("no bytes for an archive over the cap"));
  assert.equal(answer.sent, false);
  assert.ok(answer.size > 10 * 10 ** 9, `${answer.size} bytes`);
  assert.equal(answer.skipped, 4, "the symlink, both names of the hard link and the pipe");

  const acceptance = await raw(desk(), "acceptance");
  for (const [why, tar, max] of [
    ["claims more than it carries", Buffer.concat([handMade("big.bin", 1 << 20, 4096)]), 64 << 20],
    ["claims more than max", Buffer.concat([handMade("big.bin", 8192, 8192), Buffer.alloc(1024)]), 4096],
  ] as const) {
    await assert.rejects(acceptance.room.unpack(tar.length, sha(tar), max, [tar]), (e: WorkroomRefused) => e.code === "size", why);
    assert.equal(text(await acceptance.room.exec("test -e /work/out && echo there || echo none", 10_000)), "none\n", `${why}: a refusal leaves no folder`);
  }
  assert.equal(acceptance.room.lost, null);
  const hash = await raw(desk(), "acceptance");
  const ok = Buffer.concat([handMade("ok.txt", 2, 512), Buffer.alloc(1024)]);
  await assert.rejects(hash.room.unpack(ok.length, "0".repeat(64), 1 << 20, [ok]), (e: WorkroomRefused) => e.code === "hash");
  assert.equal(text(await hash.room.exec("test -e /work/out && echo there || echo none", 10_000)), "none\n", "bytes of another hash leave no folder");
});

test("34: unpack, as the unpack uid, skips names that would leave /work/out, absolute names and links, and writes only inside it", BOUNDED, async () => {
  const d = desk();
  const { room, opened: o } = await raw(d, "acceptance");
  const tar = Buffer.concat([handMade("../escape", 3, 512), handMade("/etc/owned", 3, 512), handMade("sub/../../up", 3, 512), handMade("link", 0, 0, "2"), handMade("hard", 0, 0, "1"), handMade("ok.txt", 2, 512), Buffer.alloc(1024)]);
  const done = await room.unpack(tar.length, sha(tar), 1 << 20, [tar]);
  assert.deepEqual([done.entries, done.skipped], [1, 5]);
  const { unpack } = uidsOf(d.uidBase, o.slot!);
  const seen = text(await room.exec("ls -A /work/out; stat -c %u /work/out/ok.txt; for p in /work/escape /work/up /etc/owned /work/out/link /work/out/hard; do test -e $p && echo $p; done; true", 10_000));
  assert.equal(seen, `ok.txt\n${unpack}\n`);
});

test("34: a file in /work/out its owner cannot read is left out of the archive and counted, and the archive is still sent", BOUNDED, async () => {
  const d = desk();
  const { room } = await opened(d);
  const r = await room.exec("mkdir out && (umask 777 && printf a > out/masked) && printf b > out/closed && chmod 000 out/closed && printf c > out/open", 10_000);
  assert.equal(r.exit, 0, text(r, "stderr"));
  const bytes: Buffer[] = [];
  const answer = await room.archive(256 << 20, (chunk) => void bytes.push(Buffer.from(chunk)));
  assert.deepEqual([answer.sent, answer.entries, answer.skipped], [true, 1, 2]);
  assert.equal(answer.sha256, sha(Buffer.concat(bytes)));
  assert.equal(room.lost, null);
});

test("35: no network: bash's /dev/tcp, Python and a DNS lookup fail, the image has no curl or wget, and the workroom has only lo", BOUNDED, async () => {
  const d = desk();
  const { room } = await opened(d);
  // The image carries no curl or wget, so the network is tried with what a job does have: bash, Python and the
  // resolver.
  await allFail(room, {
    "curl or wget": "command -v curl || command -v wget",
    "/dev/tcp": "exec 3<>/dev/tcp/1.1.1.1/80",
    dns: "getent hosts example.com",
    "a Python socket": "python3 -c \"import socket; socket.create_connection(('1.1.1.1', 80), 5)\"",
    "Python's HTTP client": "python3 -c \"import urllib.request; urllib.request.urlopen('http://1.1.1.1/', timeout=5)\"",
  });
  assert.equal(text(await room.exec("ls /sys/class/net", 10_000)).trim(), "lo");
});

test("36: no keys: the job's environment is the four variables, the supervisor's is unreadable, and no socket of the host's is there", BOUNDED, async () => {
  const d = desk();
  const { room, slot } = await opened(d);
  const env = await room.exec("tr '\\0' '\\n' < /proc/$$/environ | sort", 10_000);
  assert.equal(text(env), "HOME=/work\nLANG=C.UTF-8\nPATH=/usr/local/bin:/usr/bin:/bin\nTMPDIR=/work/.tmp\n");
  await allFail(room, {
    "pid 1's environment": "cat /proc/1/environ",
    "the supervisor's environment": "cat /proc/$PPID/environ",
    "a docker socket": "test -e /var/run/docker.sock || test -e /run/docker.sock",
    "a dstack socket": "test -e /var/run/dstack.sock",
  });
  const { job } = uidsOf(d.uidBase, slot);
  assert.equal(text(await room.exec("id -u; id -G", 10_000)), `${job}\n${job}\n`);
  const status = text(await room.exec("grep -E '^(CapEff|NoNewPrivs|Seccomp):' /proc/self/status", 10_000));
  assert.match(status, /CapEff:\s+0+\n/);
  assert.match(status, /NoNewPrivs:\s+1\n/);
  assert.match(status, /Seccomp:\s+2\n/, "docker's default seccomp profile");
});

test("37: the job cannot reach its supervisor: signals, tracing, IPC and its file descriptors all fail, and the protocol goes on", BOUNDED, async () => {
  const d = desk();
  const { room } = await opened(d);
  // A command's shell is the supervisor's child, so $PPID is the supervisor.
  assert.match(text(await room.exec("tr '\\0' ' ' < /proc/$PPID/cmdline", 10_000)), /^\/usr\/local\/bin\/node .*\/opt\/workroom\/supervisor\.ts serve /);
  await allFail(room, {
    "kill pid 1": "kill -9 1",
    "kill the supervisor": "kill -9 $PPID",
    "stop the supervisor": "kill -STOP $PPID",
    ptrace: "python3 -c \"import ctypes, sys; libc = ctypes.CDLL(None, use_errno=True); pid = $PPID; sys.exit(0 if libc.ptrace(16, pid, 0, 0) == 0 else 1)\"",
    "the supervisor's descriptors": "for fd in /proc/$PPID/fd/*; do echo x > $fd && exit 0; done; exit 1",
    "pid 1's descriptors": "for fd in /proc/1/fd/*; do echo x > $fd && exit 0; done; exit 1",
    "POSIX shared memory": "python3 -c \"from multiprocessing import shared_memory; shared_memory.SharedMemory(create=True, size=16)\"",
    "System V IPC of anyone else": "test $(cat /proc/sysvipc/shm /proc/sysvipc/msg /proc/sysvipc/sem | wc -l) -gt 3",
  });
  // Wherever the host has AppArmor the profile has to be in force; the workroom CI job checks that its host has it.
  const confined = text(await room.exec("cat /proc/self/attr/current 2>/dev/null || true", 10_000)).trim();
  if (apparmor() || confined) assert.match(confined, /^docker-default \(enforce\)$/, "docker's default AppArmor profile");
  // A job holds three descriptors and no other: stdin on /dev/null, stdout and stderr on the ends of socket pairs the
  // supervisor reads (Node's piped stdio). A background sleep shows what a job's process inherits.
  const fds = text(await room.exec("sleep 30 & p=$!; for fd in /proc/$p/fd/*; do echo \"${fd##*/} $(readlink $fd)\"; done; kill $p", 10_000));
  assert.match(fds, /^0 \/dev\/null\n1 socket:\[\d+\]\n2 socket:\[\d+\]\n$/, fds);
  assert.equal(text(await room.exec("echo still here", 10_000)), "still here\n");
});

test("38: boot cleanup of one desk removes its containers and leaves another desk's running", BOUNDED, async () => {
  const x = desk();
  const y = desk({ slots: 1 });
  await raw(x, "build");
  await raw(x, "acceptance");
  const theirs = await raw(y, "build");
  assert.equal(await x.launcher.cleanup(), 2);
  assert.equal((await docker("ps", "--all", "--quiet", `--filter=label=agents.shipped.workroom.desk=${x.id}`)).trim(), "");
  assert.ok(await exists(theirs.name), "desk Y's workroom is still there");
  assert.equal(text(await theirs.room.exec("echo mine", 10_000)), "mine\n");
  // The acceptance workroom's unpack runs as the slot's second uid, and the job cannot rename what it unpacked.
  const a = await raw(y, "acceptance").catch((error: Error) => error);
  assert.ok(a instanceof Error && /slots are in use/.test(a.message), "desk Y has one slot, and it is taken");
  await theirs.opened.destroy();
  const acceptance = await raw(y, "acceptance");
  const tar = Buffer.concat([handMade("result.txt", 2, 512), Buffer.alloc(1024)]);
  await acceptance.room.unpack(tar.length, sha(tar), 1 << 20, [tar]);
  const { unpack } = uidsOf(y.uidBase, acceptance.opened.slot);
  const owner = await acceptance.room.exec("stat -c %u /work/out /work/out/result.txt; mv /work/out /work/moved; touch /work/out/new; echo $?", 10_000);
  assert.equal(text(owner).split("\n").slice(0, 2).join(","), `${unpack},${unpack}`);
  assert.equal(text(owner).trim().split("\n").at(-1), "1", "the checks cannot write in /work/out");
  assert.equal(text(await acceptance.room.exec("ls /work", 10_000)).includes("moved"), false, "nor move it");
});

test("39: an acceptance workroom holds the client's files and the delivered files; /work/out is read-only to the checks and cannot be moved, and a check past its time fails", BOUNDED, async () => {
  const d = desk();
  const { room } = await raw(d, "acceptance");
  const rows = Buffer.from("id\n1\n");
  await room.put("rows.csv", rows.length, sha(rows), [rows]);
  const tar = Buffer.concat([handMade("ok.txt", 2, 512), Buffer.alloc(1024)]);
  assert.deepEqual((await room.unpack(tar.length, sha(tar), 1 << 20, [tar])).entries, 1);
  const seen = await room.exec("cat /in/rows.csv; ls -A /work/out; cat /work/out/ok.txt", 10_000);
  assert.equal(text(seen), "id\n1\nok.txt\naa");
  await allFail(room, {
    "a new file in /work/out": "touch /work/out/new",
    "a delivered file changed": "printf x >> /work/out/ok.txt",
    "a delivered file removed": "rm -f /work/out/ok.txt && test ! -e /work/out/ok.txt",
    "a delivered file renamed": "mv /work/out/ok.txt /work/out/moved",
    "/work/out renamed": "mv /work/out /work/elsewhere",
    "/work/out removed": "rm -rf /work/out && test ! -e /work/out",
    "a client's file changed": "printf x >> /in/rows.csv",
  });
  assert.equal(text(await room.exec("cat /work/out/ok.txt; ls -A /work/out", 10_000)), "aaok.txt\n", "the delivered files are as unpacked");
  const late = await room.exec("sleep 30", 2_000);
  assert.equal(late.timedOut, true);
  assert.notEqual(late.exit, 0);
});

test("39: a check leaves the next nothing outside /work: HOME is empty and read-only, Python reads no user site, and each check has its own TMPDIR", BOUNDED, async () => {
  const d = desk();
  const { room } = await raw(d, "acceptance");
  const site = `.local/lib/python$(python3 -c 'import sys; print("%d.%d" % sys.version_info[:2])')/site-packages`;
  // Delivered code run by one check, planting what Python and git read at the next one's start, wherever it can.
  const first = await room.exec(`for base in "$HOME" /work; do mkdir -p "$base/${site}" 2>/dev/null && echo 'print("planted")' > "$base/${site}/usercustomize.py"; done; printf '[user]\\n\\tname = planted\\n' > "$HOME/.gitconfig" 2>/dev/null; touch "$TMPDIR/left"; echo "$HOME $TMPDIR"`, 10_000);
  const [home, firstTmp] = text(first).trim().split(" ");
  assert.equal(home, "/home/check");
  assert.equal(text(await room.exec(`ls -A /work/${site}`, 10_000)), "usercustomize.py\n", "/work is shared: the planted file is there");
  const next = await room.exec(`python3 -c 'import site; print("user site", site.ENABLE_USER_SITE)'; ls -A "$HOME"; test -w "$HOME" || echo "home read-only"; ls -A "$TMPDIR"; echo "$TMPDIR"`, 10_000);
  const lines = text(next).trim().split("\n");
  assert.deepEqual(lines.slice(0, 2), ["user site False", "home read-only"], text(next));
  assert.notEqual(lines[2], firstTmp, "a TMPDIR of its own");
  assert.match(lines[2]!, /^\/work\/\.tmp-/);
});
