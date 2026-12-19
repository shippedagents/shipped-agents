import { after, test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:https";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadRunnerKeys, newRunnerKeys, NO_EGRESS, parseRunnerKeys, PROOF_PATH, sealSecrets, type Open } from "../src/runner/wire.ts";
import { connect } from "../src/workroom/protocol.ts";
import { wallClock } from "../runner/clock.ts";
import { configSchema, type Config } from "../runner/config.ts";
import { deskClient } from "../runner/desk.ts";
import type { Policy } from "../runner/egress.ts";
import { homeOf, jobDir } from "../runner/home.ts";
import { memoryLog } from "../runner/log.ts";
import { processStart, type Machine } from "../runner/machine.ts";
import type { RoomTimes } from "../runner/room.ts";
import { runnerService } from "../runner/service.ts";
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

async function harness({ behaviour = "supervisor", config = {}, times = {}, policy, clock, wallet = null, setupFails = null }: { behaviour?: Behaviour; config?: Partial<Config>; times?: Partial<RoomTimes>; policy?: Policy; clock?: ReturnType<typeof fakeClock>; wallet?: string | null; setupFails?: string | null } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "sar-"));
  const home = homeOf({ SHIPPED_RUNNER_HOME: dir, SHIPPED_RUNNER_LOGS: join(dir, "logs") });
  const { signPem, sealPem } = newRunnerKeys();
  const keys = loadRunnerKeys(signPem, sealPem);
  const secret = randomBytes(32);
  const image = "ab".repeat(32);
  const desk = await scriptedDesk({ pinned: keys.pinned, secret, image });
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
    policy: policy ?? { resolve: async () => [], allow: () => false, map: new Map() },
    machine,
    awake,
    clock: clock ?? wallClock,
    log,
    self: { pid: process.pid, started: "now" },
    imageRefusal: async () => null,
    beatMs: 100,
    tickMs: 50,
    times: { retryMaxMs: 200, ...times },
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
  const first = await h.desk.waitBeat(() => true);
  assert.deepEqual(first, { version: "0.1.0", image: h.image, slots: 1, free: 1, accepting: true, why: null, rooms: [] });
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
  h.machine.level = 2;
  h.vms.refuse("vfkit is not installed at /opt/homebrew/bin/vfkit.");
  const room = connect(h.desk.stream(first.instance), first.instance);
  await room.hello({ commands: 200 }, 1);
  await room.close();
  await h.desk.waitClosed(first.instance);
  const held = await h.desk.waitBeat((b) => b.rooms.length === 0);
  assert.deepEqual([held.accepting, held.why, held.free], [false, "vfkit is not installed at /opt/homebrew/bin/vfkit.", 1]);
  h.vms.refuse(null);
  assert.equal((await h.desk.waitBeat(() => true)).why, "The kernel reports memory pressure (level 2).");
  h.machine.level = 1;
  h.machine.swap = 9 * 2 ** 30;
  assert.equal((await h.desk.waitBeat((b) => b.why !== "The kernel reports memory pressure (level 2).")).why, "Swap in use is 9 GiB, at or over 8 GiB.");
  h.machine.swap = 0;
  h.machine.free = 12 * 2 ** 30;
  assert.equal((await h.desk.waitBeat((b) => !b.why?.startsWith("Swap"))).why, "Only 12 GiB of disk is free, under the 20 GiB floor.");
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

test("a site whose proof file does not name the client is refused before any VM starts; a proven one opens", BOUNDED, async () => {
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
  const h = await harness({ policy: { resolve: async () => [], allow: () => false, map, ca: cert } });

  const refused = openOf({ network: { sites: ["other.example.com"], hosts: [] } });
  h.desk.offer(refused);
  const closed = await h.desk.waitClosed(refused.instance);
  assert.equal(closed.why, "refused");
  assert.equal(closed.detail, "The proof file at https://other.example.com/.well-known/shipped-agents.txt does not name the client's wallet.");
  assert.deepEqual(closed.egress.refused, [{ host: "other.example.com", port: 443, reason: "proof", count: 1 }]);
  assert.equal(h.vms.setups.length, 0, "no VM started");

  const proven = openOf({ network: { sites: ["app.example.com"], hosts: ["api.example.com"] } });
  h.desk.offer(proven);
  await h.desk.waitOpened(proven.instance);
  assert.deepEqual([h.vms.setups[0]!.network, h.vms.setups[0]!.sites], [true, ["app.example.com"]]);
  await h.close();
});
