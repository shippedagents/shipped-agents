import { after, test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:https";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadRunnerKeys, newRunnerKeys, NO_EGRESS, parseRunnerKeys, PROOF_PATH, RUNNER_PROTOCOL, sealSecrets, type Open } from "../src/runner/wire.ts";
import { connect } from "../src/workroom/protocol.ts";
import { wallClock } from "../runner/clock.ts";
import { configSchema, type Config } from "../runner/config.ts";
import { deskClient } from "../runner/desk.ts";
import type { Policy } from "../runner/egress.ts";
import { homeOf, jobDir } from "../runner/home.ts";
import { NO_OWN } from "../runner/own.ts";
import { memoryLog } from "../runner/log.ts";
import { processStart, type Machine } from "../runner/machine.ts";
import type { VmLauncher } from "../runner/launcher.ts";
import { bootCheck, type RoomTimes } from "../runner/room.ts";
import { runnerService, SEEN_MISSING } from "../runner/service.ts";
import { readState } from "../runner/state.ts";
import { scriptedDesk } from "./runner-desk.ts";
import { scriptedLauncher, type Behaviour } from "./runner-vm.ts";

/**
 * The runner service against a scripted desk and scripted VMs: the real service, desk client, relay and egress proxy,
 * the real supervisor on the far end of the stream, and nothing outside this machine.
 */
const BOUNDED = { timeout: 60_000 };
const CLIENT = "0x" + "ab".repeat(20);
const cleanups: (() => Promise<void> | void)[] = [];
after(async () => {
  for (const cleanup of cleanups.reverse()) await cleanup();
});

interface FakeMachine extends Machine {
  free: number;
  swap: number;
  level: number;
}

const fakeMachine = (): FakeMachine => ({
  cores: 8,
  memory: 16 * 2 ** 30,
  free: 100 * 2 ** 30,
  swap: 0,
  level: 1,
  async diskFree() {
    return this.free;
  },
  async swapUsed() {
    return this.swap;
  },
  async pressure() {
    return this.level;
  },
});

/** A clock the test moves by hand, for the VM's hard deadline. */
function fakeClock(start: number) {
  let now = start;
  const timers: { ms: number; fn: () => void; done: boolean }[] = [];
  const fire = () => {
    for (const t of timers) if (!t.done && t.ms <= now) (t.done = true), t.fn();
  };
  return {
    now: () => now,
    at(ms: number, fn: () => void) {
      const t = { ms, fn, done: false };
      timers.push(t);
      queueMicrotask(fire);
      return { cancel: () => void (t.done = true) };
    },
    advance(ms: number) {
      now += ms;
      fire();
    },
  };
}

async function harness({ behaviour = "supervisor", config = {}, times = {}, policy, clock, wallet = null, setupFails = null, consoleMaxBytes, from }: { behaviour?: Behaviour; config?: Partial<Config>; times?: Partial<RoomTimes>; policy?: Policy; clock?: ReturnType<typeof fakeClock>; wallet?: string | null; setupFails?: string | null; consoleMaxBytes?: number; from?: string | null } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "sar-"));
  const home = homeOf({ SHIPPED_RUNNER_HOME: dir, SHIPPED_RUNNER_LOGS: join(dir, "logs") });
  const { signPem, sealPem } = newRunnerKeys();
  const keys = loadRunnerKeys(signPem, sealPem);
  const secret = randomBytes(32);
  const image = "ab".repeat(32);
  const desk = await scriptedDesk({ pinned: keys.pinned, secret, image, ...(from === undefined ? {} : { from }) });
  const vms = scriptedLauncher({ behaviour, wallet, setupFails });
  const log = memoryLog();
  const machine = fakeMachine();
  const awake = { holds: 0, hold: () => void awake.holds++, release: () => void awake.holds-- };
  const service = runnerService({
    home,
    config: { ...configSchema.parse({}), desk: desk.url, image, ...config },
    version: "0.1.0",
    seal: keys.seal,
    desk: deskClient({ url: desk.url, key: keys.sign, id: keys.id, secret }),
    launcher: vms.launcher,
    policy: policy ?? { resolve: async () => [], allow: () => false, own: NO_OWN, map: new Map() },
    machine,
    awake,
    clock: clock ?? wallClock,
    log,
    self: { pid: process.pid, started: "now" },
    imageRefusal: async () => null,
    beatMs: 100,
    tickMs: 50,
    times: { retryMaxMs: 200, ...times },
    ...(consoleMaxBytes ? { consoleMaxBytes } : {}),
  });
  const exited = service.run();
  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    await service.stopNow("The test is over.");
    vms.close();
    await desk.close();
    rmSync(dir, { recursive: true, force: true });
  };
  cleanups.push(close);
  return { dir, home, keys, image, desk, vms, log, machine, awake, service, exited, close };
}

const openOf = (overrides: Partial<Open> = {}): Open => ({ instance: randomBytes(16).toString("hex"), kind: "build", until: Math.floor(Date.now() / 1000) + 600, protocol: 2, network: null, browser: false, secrets: null, client: CLIENT, ...overrides });

const collect = (stream: NodeJS.ReadableStream) => {
  const chunks: Buffer[] = [];
  stream.on("data", (chunk: Buffer) => chunks.push(chunk));
  return () => Buffer.concat(chunks);
};

test("the runner beats with its image, slots and rooms, and destroys a workroom the desk calls stale", BOUNDED, async () => {
  const h = await harness();
  await h.desk.waitFor(() => h.desk.beats.length >= 2);
  // The first beat goes before the desk has said where it sees the runner from; the next follows its answer at once.
  assert.deepEqual(h.desk.beats.slice(0, 2), [
    { version: "0.1.0", image: h.image, slots: 1, free: 1, accepting: false, why: SEEN_MISSING, rooms: [] },
    { version: "0.1.0", image: h.image, slots: 1, free: 1, accepting: true, why: null, rooms: [] },
  ]);
  const open = openOf();
  h.desk.offer(open);
  await h.desk.waitOpened(open.instance);
  await h.desk.waitBeat((b) => b.rooms.includes(open.instance) && b.free === 0);
  h.desk.stale.add(open.instance);
  const closed = await h.desk.waitClosed(open.instance);
  assert.equal(closed.why, "destroyed");
  assert.match(closed.detail, /no longer knows/);
  assert.equal(existsSync(jobDir(h.home, open.instance)), false);
  assert.deepEqual(h.desk.authFailures, []);
  await h.close();
});

test("a workroom opens with its sealed secrets, and the desk's commands, an archive and the close reach the supervisor and come back", BOUNDED, async () => {
  const h = await harness({ wallet: "0x" + "cd".repeat(20) });
  const instance = randomBytes(16).toString("hex");
  const key = "0x" + "11".repeat(32);
  const open = openOf({ instance, secrets: sealSecrets(parseRunnerKeys(h.keys.pinned)[0]!.seal, instance, { DEPLOYER_KEY: key }) });
  h.desk.offer(open);
  const opened = await h.desk.waitOpened(instance);
  assert.equal(opened.image, h.image);
  assert.equal(opened.wallet, "0x" + "cd".repeat(20));
  assert.ok(Number.isInteger(opened.bootMs) && opened.bootMs >= 0);
  assert.deepEqual(h.vms.setups[0], { type: "setup", instance, kind: "build", until: open.until, browser: false, network: false, sites: [], secrets: { DEPLOYER_KEY: key } });
  assert.equal(h.awake.holds, 1, "the Mac is kept awake while the VM runs");
  const record = readState(h.home.state).vms[0]!;
  assert.equal(record.instance, instance);
  assert.equal(await processStart(record.pid), record.started);

  const room = connect(h.desk.stream(instance), instance);
  await room.hello({ commands: 200 }, 1);
  const ran = await room.exec("printf 'one\\ntwo\\n'; printf 'oops' >&2; exit 3", 10_000);
  assert.deepEqual([ran.exit, ran.stdout.head.toString(), ran.stderr.head.toString()], [3, "one\ntwo\n", "oops"]);
  await room.exec("mkdir -p out && echo hello > out/a.txt && head -c 300000 /dev/urandom > out/b.bin", 10_000);
  const listed = await room.exec("ls out", 10_000);
  assert.equal(listed.stdout.head.toString(), "a.txt\nb.bin\n");
  const chunks: Buffer[] = [];
  const archive = await room.archive(64 << 20, (chunk) => void chunks.push(Buffer.from(chunk)));
  const tar = Buffer.concat(chunks);
  assert.equal(archive.sent, true);
  assert.equal(archive.entries, 2);
  assert.equal(createHash("sha256").update(tar).digest("hex"), archive.sha256);
  assert.ok(tar.includes(Buffer.from("hello\n")));
  await room.close();

  const closed = await h.desk.waitClosed(instance);
  assert.deepEqual(closed, { why: "ended", detail: "The workroom's stream ended.", egress: NO_EGRESS });
  assert.equal(existsSync(jobDir(h.home, instance)), false, "the job folder is deleted");
  assert.deepEqual(readState(h.home.state).vms, []);
  assert.equal(h.awake.holds, 0);
  const logged = JSON.stringify(h.log.lines);
  for (const leak of [key, "printf", "hello", "oops"]) assert.equal(logged.includes(leak), false, `the log holds ${leak}`);
  await h.close();
});

test("a down and an up request dropped mid-stream are sent again from where the desk stands, and nothing is lost or doubled", BOUNDED, async () => {
  const h = await harness({ behaviour: "echo" });
  const open = openOf();
  h.desk.offer(open);
  await h.desk.waitOpened(open.instance);
  const big = ({ size }: { size: number }) => size > 0;
  h.desk.fault("down", "cut", { when: big });
  h.desk.fault("up", "stored", { when: big });
  h.desk.fault("up", "drop", { when: big });
  const sent = randomBytes(9 << 20);
  const stream = h.desk.stream(open.instance);
  const received = collect(stream.output);
  stream.input.write(sent.subarray(0, 3 << 20));
  stream.input.end(sent.subarray(3 << 20));
  const closed = await h.desk.waitClosed(open.instance);
  assert.equal(closed.why, "ended");
  assert.equal(h.desk.fired.length, 3, "every fault fired");
  assert.equal(received().length, sent.length);
  assert.ok(received().equals(sent), "the echo came back byte for byte");
  assert.equal(h.desk.room(open.instance).mismatches, 0);
  await h.close();
});

test("a 409 sends the workroom's output again from the desk's count", BOUNDED, async () => {
  const h = await harness({ behaviour: "echo" });
  const open = openOf();
  h.desk.offer(open);
  await h.desk.waitOpened(open.instance);
  const sent = randomBytes(3 << 20);
  const stream = h.desk.stream(open.instance);
  const received = collect(stream.output);
  stream.input.write(sent.subarray(0, 2 << 20));
  await h.desk.waitFor(() => h.desk.room(open.instance).up.length === 2 << 20);
  h.desk.rewind(open.instance, 1 << 20);
  stream.input.end(sent.subarray(2 << 20));
  const closed = await h.desk.waitClosed(open.instance);
  assert.equal(closed.why, "ended");
  assert.ok(h.log.lines.some((l) => l.event === "up_resumed" && l.to === 1 << 20), "the runner resumed from the desk's count");
  assert.ok(received().equals(sent));
  assert.equal(h.desk.room(open.instance).mismatches, 0, "the bytes sent again are the ones sent first");
  await h.close();
});

test("an answer whose MAC is not the desk's is refused, and nothing in it is acted on", BOUNDED, async () => {
  const h = await harness();
  h.desk.fault("work", "badmac", { times: Infinity });
  const open = openOf();
  h.desk.offer(open);
  await h.desk.waitFor(() => h.log.lines.filter((l) => l.event === "work_failed" && l.kind === "mac").length >= 1);
  assert.equal(h.vms.setups.length, 0, "no VM started for an open with a bad MAC");
  assert.equal(h.desk.opened.size, 0);
  h.desk.clearFaults();
  await h.desk.waitOpened(open.instance);

  h.desk.fault("beat", "badmac", { times: Infinity });
  h.desk.stale.add(open.instance);
  await h.desk.waitFor(() => h.log.lines.filter((l) => l.event === "beat_failed" && l.kind === "mac").length >= 2);
  assert.equal(h.desk.closed.has(open.instance), false, "a stale list with a bad MAC destroys nothing");
  assert.deepEqual(h.service.rooms(), [open.instance]);
  h.desk.clearFaults();
  assert.equal((await h.desk.waitClosed(open.instance)).why, "destroyed");
  await h.close();
});

test("a destroy from the desk stops the VM at once and is reported as destroyed", BOUNDED, async () => {
  const h = await harness();
  const open = openOf();
  h.desk.offer(open);
  await h.desk.waitOpened(open.instance);
  const room = connect(h.desk.stream(open.instance), open.instance);
  await room.hello({ commands: 200 }, 1);
  h.desk.destroy(open.instance);
  const closed = await h.desk.waitClosed(open.instance);
  assert.deepEqual([closed.why, closed.detail], ["destroyed", "The desk asked for the workroom to be destroyed."]);
  assert.equal(await processStart(h.vms.pids[0]!), null, "the VM's process is gone");
  assert.equal(existsSync(jobDir(h.home, open.instance)), false);
  await h.close();
});

test("the VM is killed a minute after the workroom's end, whatever the desk says", BOUNDED, async () => {
  const clock = fakeClock(Date.now());
  const h = await harness({ clock });
  const open = openOf({ until: Math.floor(clock.now() / 1000) + 10 });
  h.desk.offer(open);
  await h.desk.waitOpened(open.instance);
  clock.advance(69_000);
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.equal(h.desk.closed.has(open.instance), false, "still alive 59 s after its end");
  clock.advance(1_000);
  const closed = await h.desk.waitClosed(open.instance);
  assert.equal(closed.why, "timeout");
  assert.equal(await processStart(h.vms.pids[0]!), null);
  await h.close();
});

test("an open waits while the runner is full or holds work back, and is taken once it can", BOUNDED, async () => {
  const h = await harness();
  const first = openOf();
  const second = openOf();
  h.desk.offer(first);
  await h.desk.waitOpened(first.instance);
  h.desk.offer(second);
  await h.desk.waitFor(() => h.log.lines.find((l) => l.event === "open_left" && l.instance === second.instance));
  h.machine.level = 4;
  h.vms.refuse("vfkit is not installed at /opt/homebrew/bin/vfkit.");
  const room = connect(h.desk.stream(first.instance), first.instance);
  await room.hello({ commands: 200 }, 1);
  await room.close();
  await h.desk.waitClosed(first.instance);
  const held = await h.desk.waitBeat((b) => b.rooms.length === 0);
  assert.deepEqual([held.accepting, held.why, held.free], [false, "vfkit is not installed at /opt/homebrew/bin/vfkit.", 1]);
  h.vms.refuse(null);
  assert.equal((await h.desk.waitBeat(() => true)).why, "The kernel reports memory pressure (level 4).");
  // By default only critical pressure holds work back: warning pressure and heavy swap do not.
  h.machine.level = 2;
  h.machine.swap = 9 * 2 ** 30;
  h.machine.free = 12 * 2 ** 30;
  assert.equal((await h.desk.waitBeat((b) => b.why !== "The kernel reports memory pressure (level 4).")).why, "Only 12 GiB of disk is free, under the 20 GiB floor.");
  assert.equal(h.desk.opened.has(second.instance), false);
  h.machine.free = 100 * 2 ** 30;
  await h.desk.waitOpened(second.instance);
  await h.close();
});

test("the STOP file drains: no new workroom, the live one finishes, then the runner exits 0", BOUNDED, async () => {
  const h = await harness();
  const live = openOf();
  h.desk.offer(live);
  await h.desk.waitOpened(live.instance);
  writeFileSync(h.home.stop, "");
  const beat = await h.desk.waitBeat((b) => !b.accepting);
  assert.equal(beat.why, "The runner is draining: its STOP file is in place.");
  const late = openOf();
  h.desk.offer(late);
  const room = connect(h.desk.stream(live.instance), live.instance);
  await room.hello({ commands: 200 }, 1);
  assert.equal((await room.exec("echo still here", 10_000)).stdout.head.toString(), "still here\n");
  await room.close();
  assert.equal((await h.desk.waitClosed(live.instance)).why, "ended");
  assert.equal(await h.exited, 0);
  assert.equal(h.desk.opened.has(late.instance), false);
  assert.equal(h.vms.setups.length, 1);
  assert.equal(readState(h.home.state).runner, null);
  await h.close();
});

test("a guest whose setup fails is reported failed, with its reason, and never reported opened", BOUNDED, async () => {
  const h = await harness({ setupFails: "Chromium did not start." });
  const open = openOf();
  h.desk.offer(open);
  const closed = await h.desk.waitClosed(open.instance);
  assert.deepEqual([closed.why, closed.detail], ["failed", "The VM's setup failed: Chromium did not start."]);
  assert.equal(h.desk.opened.has(open.instance), false);
  await h.close();
});

test("every site's proof is checked at open: one that does not name the client is refused before any VM starts, even after a proven one; one the runner cannot resolve fails as its own; a proven one opens", BOUNDED, async () => {
  const dir = mkdtempSync(join(tmpdir(), "sar-tls-"));
  execFileSync("openssl", ["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes", "-keyout", join(dir, "k.pem"), "-out", join(dir, "c.pem"), "-days", "1", "-subj", "/CN=app.example.com", "-addext", "subjectAltName=DNS:app.example.com,DNS:other.example.com"], { stdio: "ignore" });
  const cert = readFileSync(join(dir, "c.pem"), "utf8");
  const server: Server = createServer({ key: readFileSync(join(dir, "k.pem")), cert }, (req, res) => {
    const host = (req.headers.host ?? "").split(":")[0];
    if (req.url !== PROOF_PATH) return void res.writeHead(404).end();
    res.writeHead(200, { "content-type": "text/plain" }).end(host === "app.example.com" ? `# testers\n${CLIENT.toUpperCase().replace("0X", "0x")}\n` : "0x" + "ef".repeat(20));
  });
  rmSync(dir, { recursive: true, force: true });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  cleanups.push(() => void server.close());
  const port = (server.address() as AddressInfo).port;
  const map = new Map([["app.example.com", { address: "127.0.0.1", port }], ["other.example.com", { address: "127.0.0.1", port }]]);
  const h = await harness({ policy: { resolve: async () => [], allow: () => false, own: NO_OWN, map, ca: cert } });

  const refused = openOf({ network: { sites: ["other.example.com"], hosts: [] } });
  h.desk.offer(refused);
  const closed = await h.desk.waitClosed(refused.instance);
  assert.equal(closed.why, "refused");
  assert.equal(closed.detail, "The proof file at https://other.example.com/.well-known/shipped-agents.txt does not name the client's wallet.");
  assert.deepEqual(closed.egress.refused, [{ host: "other.example.com", port: 443, reason: "proof", count: 1 }]);
  assert.equal(h.vms.setups.length, 0, "no VM started");
  const second = openOf({ network: { sites: ["app.example.com", "other.example.com"], hosts: [] } });
  h.desk.offer(second);
  const after = await h.desk.waitClosed(second.instance);
  assert.deepEqual([after.why, after.detail], ["refused", "The proof file at https://other.example.com/.well-known/shipped-agents.txt does not name the client's wallet."]);
  assert.equal(h.vms.setups.length, 0, "the second site's proof is checked too");

  // A name the test machine cannot resolve is the runner's failure, not the client's: the desk proved the site at quote.
  const unresolved = openOf({ network: { sites: ["gone.example.com"], hosts: [] } });
  h.desk.offer(unresolved);
  const lost = await h.desk.waitClosed(unresolved.instance);
  assert.deepEqual([lost.why, lost.detail], ["failed", "The proof file at https://gone.example.com/.well-known/shipped-agents.txt could not be fetched: gone.example.com could not be resolved from the test machine."]);
  assert.deepEqual(lost.egress.refused, [{ host: "gone.example.com", port: 443, reason: "dns_failed", count: 1 }]);
  assert.equal(h.vms.setups.length, 0);

  const proven = openOf({ network: { sites: ["app.example.com"], hosts: ["api.app.example.com"] } });
  h.desk.offer(proven);
  await h.desk.waitOpened(proven.instance);
  assert.deepEqual([h.vms.setups[0]!.network, h.vms.setups[0]!.sites], [true, ["app.example.com"]]);
  await h.close();
});

test("a workroom is killed two hours after the runner took it, whatever later until the desk sent", BOUNDED, async () => {
  const clock = fakeClock(Date.now());
  const h = await harness({ clock });
  const open = openOf({ until: Math.floor(clock.now() / 1000) + 10 * 3600 });
  h.desk.offer(open);
  await h.desk.waitOpened(open.instance);
  assert.equal(h.vms.setups[0]!.until, Math.floor(clock.now() / 1000) + 2 * 3600, "the guest is told the two-hour end");
  clock.advance(2 * 3600_000 + 59_000);
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.equal(h.desk.closed.has(open.instance), false, "alive until a minute past the two hours");
  clock.advance(1_000);
  const closed = await h.desk.waitClosed(open.instance);
  assert.deepEqual([closed.why, closed.detail], ["timeout", "The workroom reached the runner's two-hour limit, and its VM was stopped."]);
  assert.equal(await processStart(h.vms.pids[0]!), null);
  await h.close();
});

test("under the hard disk floor every live workroom is destroyed and closed as failed, saying why", BOUNDED, async () => {
  const h = await harness();
  const open = openOf();
  h.desk.offer(open);
  await h.desk.waitOpened(open.instance);
  h.machine.free = 7 * 2 ** 30;
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.equal(h.desk.closed.has(open.instance), false, "above the 6 GiB floor it runs on");
  h.machine.free = 5.5 * 2 ** 30;
  const closed = await h.desk.waitClosed(open.instance);
  assert.deepEqual([closed.why, closed.detail], ["failed", "Only 5.5 GiB of disk was free, under the 6 GiB the runner keeps, so the workroom was stopped."]);
  assert.equal(await processStart(h.vms.pids[0]!), null, "the VM is gone");
  assert.equal(h.log.lines.filter((l) => l.event === "disk_floor").length, 1, "logged once, though the ticks go on");
  await h.close();
});

test("a VM's console log is emptied once it passes its limit, and the runner logs that it did", BOUNDED, async () => {
  const h = await harness({ consoleMaxBytes: 64 << 10 });
  const open = openOf();
  h.desk.offer(open);
  await h.desk.waitOpened(open.instance);
  const log = join(jobDir(h.home, open.instance), "console.log");
  writeFileSync(log, Buffer.alloc(32 << 10, 0x61));
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.equal(readFileSync(log).length, 32 << 10, "under the limit it is left alone");
  writeFileSync(log, Buffer.alloc(80 << 10, 0x61), { flag: "a" });
  await h.desk.waitFor(() => h.log.lines.find((l) => l.event === "console_trimmed"));
  assert.equal(readFileSync(log).length, 0);
  assert.equal(h.desk.closed.has(open.instance), false, "the workroom runs on");
  await h.close();
});

test("the address the desk sees the runner from becomes its own, and no work is taken before the desk answers a beat", BOUNDED, async () => {
  const seen: (string | null | undefined)[] = [];
  const own = { has: () => false, seen: (address: string | null | undefined) => void seen.push(address) };
  const h = await harness({ policy: { resolve: async () => [], allow: () => false, own, map: new Map() } });
  h.desk.fault("beat", "drop", { times: 3 });
  const open = openOf();
  h.desk.offer(open);
  await h.desk.waitFor(() => h.desk.fired.length === 3);
  assert.equal(h.vms.setups.length, 0, "no VM while no beat was answered");
  await h.desk.waitOpened(open.instance);
  assert.equal(seen[0], "86.12.34.56");
  await h.close();
});

test("no workroom is taken until a beat answer names the IPv4 address the desk sees the runner from, nor once one stops naming it", BOUNDED, async () => {
  const h = await harness({ from: null });
  const first = openOf();
  h.desk.offer(first);
  await h.desk.waitFor(() => h.desk.beats.length >= 3);
  // An IPv6 address alone is not enough: the router's IPv4 is what a workroom could reach. Nor is an IPv4 address off
  // the public internet, which is a proxy's or the LAN's.
  for (const seen of ["2a01:4f8:aa:bb::1", "10.1.2.3", "100.64.0.9", "127.0.0.1", "::ffff:192.168.1.1"]) {
    h.desk.seeFrom(seen);
    const count = h.desk.beats.length;
    await h.desk.waitFor(() => h.desk.beats.length >= count + 2);
  }
  assert.equal(h.vms.setups.length, 0, "no VM while no IPv4 address is seen");
  assert.ok(h.desk.beats.every((b) => !b.accepting && b.why === SEEN_MISSING));
  assert.ok(h.log.lines.some((l) => l.event === "open_left" && l.instance === first.instance && l.why === SEEN_MISSING));
  assert.equal(h.log.lines.filter((l) => l.event === "seen_missing").length, 1, "said once, not every beat");

  h.desk.seeFrom("86.12.34.56");
  await h.desk.waitOpened(first.instance);
  const room = connect(h.desk.stream(first.instance), first.instance);
  await room.hello({ commands: 200 }, 1);
  await room.close();
  await h.desk.waitClosed(first.instance);

  h.desk.seeFrom(null);
  await h.desk.waitBeat((b) => b.why === SEEN_MISSING && !b.accepting);
  const second = openOf();
  h.desk.offer(second);
  await h.desk.waitFor(() => h.log.lines.find((l) => l.event === "open_left" && l.instance === second.instance && l.why === SEEN_MISSING));
  assert.equal(h.desk.opened.has(second.instance), false);
  assert.ok(h.log.lines.some((l) => l.event === "seen_missing" && l.level === "error"), "losing it is an error");
  await h.close();
});

test("an open the runner cannot read is set aside and reported failed, and the good open beside it runs", BOUNDED, async () => {
  const h = await harness();
  const bad = { ...openOf(), protocol: 3 };
  const good = openOf();
  h.desk.offer(bad);
  h.desk.offer({ instance: "not an instance" });
  h.desk.offer(good);
  await h.desk.waitOpened(good.instance);
  const closed = await h.desk.waitClosed(bad.instance);
  assert.deepEqual([closed.why, closed.detail], ["failed", "The desk's open for this workroom is not the shape this runner takes."]);
  assert.deepEqual(
    h.log.lines.filter((l) => l.event === "work_item_refused").slice(0, 2).map((l) => [l.what, l.instance]),
    [
      ["open", bad.instance],
      ["open", null],
    ],
  );
  await h.close();
});

test("a host name the desk should have refused fails the workroom as the desk's fault, not the client's", BOUNDED, async () => {
  const h = await harness();
  const open = openOf({ network: { sites: ["desk.shippedagents.com"], hosts: [] } });
  h.desk.offer(open);
  const closed = await h.desk.waitClosed(open.instance);
  assert.deepEqual([closed.why, closed.detail], ["failed", "desk.shippedagents.com belongs to Shipped or to the cloud the desk runs on, which no hire may reach."]);
  assert.equal(h.vms.setups.length, 0);
  await h.close();
});

test("a boot check starts one VM with no network and no work, reads its guest's hello and stops it; one that never connects fails, and is stopped too", BOUNDED, async () => {
  const dir = mkdtempSync(join(tmpdir(), "sar-boot-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const vms = scriptedLauncher();
  cleanups.push(() => vms.close());
  let pid = 0;
  const booted = await bootCheck(vms.launcher, join(dir, "boot"), { started: (vm) => void (pid = vm.pid) });
  assert.equal(booted.protocol, RUNNER_PROTOCOL);
  assert.ok(pid > 1);
  assert.equal(vms.setups.length, 0, "no setup was sent: no work, no network, no secrets");
  assert.equal(existsSync(join(dir, "boot")), false, "its folder is deleted");
  assert.equal(await processStart(pid), null, "its process is gone");

  let stopped = false;
  const never: VmLauncher = {
    refusal: async () => null,
    start: async (job) => {
      mkdirSync(job.dir, { recursive: true });
      writeFileSync(join(job.dir, "console.log"), "a kernel that never got far\n");
      return { pid: 2, started: "now", control: new Promise(() => {}), exited: new Promise(() => {}), console: join(job.dir, "console.log"), said: () => "a line from the launcher", destroy: async () => void (stopped = true) };
    },
  };
  const kept = join(dir, "boot-console.log");
  await assert.rejects(bootCheck(never, join(dir, "never"), { keep: kept, times: { bootMs: 100, setupMs: 100 } }), /^Error: The VM did not connect within 0\.1 s\. vfkit said: a line from the launcher$/);
  assert.equal(stopped, true);
  assert.equal(readFileSync(kept, "utf8"), "a kernel that never got far\n", "its console log is kept to read");
});
