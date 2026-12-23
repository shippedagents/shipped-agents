import { test } from "node:test";
import assert from "node:assert/strict";
import { Hono } from "hono";
import { runnerLauncher } from "../src/runner/desk.ts";
import { EVIDENCE_RESERVE } from "../src/runner/evidence.ts";
import { AUTH_HEADER, authorize, END_HEADER, LIVE_SECONDS, loadRunnerKeys, newRunnerKeys, workSchema, type Open } from "../src/runner/wire.ts";
import { RUNNER_SETTINGS, runnerSettings } from "../src/runner/settings.ts";
import { OpenRefused, shellRefusal, shellSettings, workrooms } from "../src/workroom/launcher.ts";
import { WorkroomLost } from "../src/workroom/protocol.ts";
import { browsed, fakeRunner, IMAGE, relay, runnerKeys, scriptedGuest } from "./runner-fake.ts";
import { createHash } from "node:crypto";

const BOUNDED = { timeout: 30_000 };
const CLIENT = "0x00000000000000000000000000000000000C1E07";

function desk({ waitSeconds = 5, now, ...options }: { waitSeconds?: number; now?: () => number; openedMs?: number; destroyWaitMs?: number; graceSeconds?: number; forgetSeconds?: number } = {}) {
  const keys = runnerKeys();
  const logs: string[] = [];
  const launcher = runnerLauncher({ settings: { ...keys.settings, waitSeconds }, log: (text, level = "info") => logs.push(`${level} ${text}`), ...(now ? { now } : {}), ...options });
  const app = new Hono();
  launcher.routes.mount(app);
  const runner = fakeRunner(app, keys, now ? { now } : {});
  return { keys, launcher, app, runner, logs };
}

/** Takes the one workroom queued for the runner and says it opened. */
async function take(runner: ReturnType<typeof fakeRunner>, wallet: string | null = null): Promise<Open> {
  const work = await runner.work(5);
  assert.equal(work.opens.length, 1, JSON.stringify(work));
  const open = work.opens[0]!;
  assert.equal((await runner.opened(open.instance, { wallet })).status, 200);
  return open;
}

test("only a pinned runner's signed request is answered, once, within the clock's window, and every answer is MAC'd", BOUNDED, async () => {
  const d = desk();
  try {
    assert.equal((await d.runner.beat()).status, 200);
    const other = (() => {
      const { signPem, sealPem } = newRunnerKeys();
      return loadRunnerKeys(signPem, sealPem);
    })();
    const refused = async (options: NonNullable<Parameters<typeof d.runner.send>[2]>) => {
      const answer = await d.runner.send("POST", "/v1/runner/beat", { body: Buffer.from("{}"), ...options });
      assert.equal(answer.status, 401);
      return String(answer.json().detail);
    };
    assert.match(await refused({ key: other.sign, id: other.id }), /a runner this desk does not pin/);
    assert.match(await refused({ key: other.sign }), /a signature that does not verify/, "the pinned id with another key's signature");
    assert.match(await refused({ at: d.runner.skewed() }), /too far from the desk's clock/);
    const nonce = "a".repeat(32);
    assert.equal((await d.runner.send("GET", "/v1/runner/work?wait=0", { nonce })).status, 200);
    assert.match(await refused({ nonce }), /a nonce already used/, "a replay of the same nonce");
    // No signature at all: refused, and still MAC'd, to a nonce of zeros.
    const bare = await d.app.request("http://desk.test/v1/runner/beat", { method: "POST", body: "{}" });
    assert.equal(bare.status, 401);
    assert.ok(bare.headers.get("x-desk-mac"));
    // A signature over another path does not carry to this one.
    const auth = authorize({ key: d.keys.own.sign, id: d.keys.own.id, method: "GET", path: "/v1/runner/work?wait=1" });
    assert.equal((await d.app.request("http://desk.test/v1/runner/work?wait=0", { headers: { [AUTH_HEADER]: auth.header } })).status, 401);
    // Each refusal is counted, and none is a line in the log: anyone can send them.
    assert.equal(d.launcher.refusals(), 6);
    assert.deepEqual(d.logs.filter((line) => /refused/.test(line)), []);
  } finally {
    d.launcher.stop();
  }
});

test("a runner is live while its beats are fresh and boot the pinned image, and free counts its slots", BOUNDED, async () => {
  let at = 1_800_000_000;
  const d = desk({ now: () => at });
  try {
    assert.deepEqual([d.launcher.live(), d.launcher.offline(), d.launcher.free()], [false, true, 0]);
    const answer = (await d.runner.beat({ slots: 2, free: 2 })).json();
    assert.deepEqual(answer, { now: at, seen: null, stale: [], image: IMAGE });
    assert.deepEqual([d.launcher.live(), d.launcher.offline(), d.launcher.free()], [true, false, 2]);
    await d.runner.beat({ slots: 2, free: 2, accepting: false, why: "the disk is nearly full" });
    assert.deepEqual([d.launcher.live(), d.launcher.free()], [true, 0], "live but taking no work");
    await d.runner.beat({ image: "cd".repeat(32) });
    assert.equal(d.launcher.live(), false, "another image gets no work");
    await d.runner.beat();
    at += LIVE_SECONDS;
    assert.equal(d.launcher.live(), false, "a beat 45 s old");
    assert.match(d.launcher.alerts().map((a) => a.kind).join(), /^$/, "no alert while nothing waits on a runner");
  } finally {
    d.launcher.stop();
  }
});

test("an open waits the hire's quoted wait for a runner, and never longer than the desk now offers", BOUNDED, async () => {
  const d = desk({ waitSeconds: 2 });
  try {
    const until = Math.floor(Date.now() / 1000) + 600;
    const runner = (wait: number) => ({ network: null, browser: false, secrets: {}, client: CLIENT, wait });
    await assert.rejects(d.launcher.open("task-1", undefined, { until, runner: runner(1) }), /^Error: No runner took the workroom within 1 s\.$/, "a wait quoted when the desk offered less");
    await assert.rejects(d.launcher.open("task-2", undefined, { until, runner: runner(600) }), /^Error: No runner took the workroom within 2 s\.$/, "a wait quoted when the desk offered more");
  } finally {
    d.launcher.stop();
  }
});

test("an open waits for a runner, and with none fails cleanly, raising the operator's alert while it waits", BOUNDED, async () => {
  const d = desk({ waitSeconds: 1 });
  try {
    const opening = d.launcher.open("task-1", undefined, { kind: "build", until: Math.floor(Date.now() / 1000) + 600, runner: { network: null, browser: false, secrets: {}, client: CLIENT } });
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.deepEqual(d.launcher.alerts().map((a) => a.kind), ["runner_offline"]);
    await assert.rejects(opening, /No runner took the workroom within 1 s\./);
    assert.deepEqual(d.launcher.rooms(), [], "nothing is kept of it");
    assert.deepEqual(d.launcher.alerts(), []);
    // Never past the work's own end: a workroom whose life is over waits for nothing.
    await assert.rejects(d.launcher.open("task-2", undefined, { until: Math.floor(Date.now() / 1000) - 1 }), /No runner took the workroom/);
    const controller = new AbortController();
    const given = d.launcher.open("task-3", controller.signal, { until: Math.floor(Date.now() / 1000) + 600 });
    controller.abort();
    await assert.rejects(given, /given up/);
  } finally {
    d.launcher.stop();
  }
});

test("a runner workroom opens at protocol 2, its secrets sealed to the runner, and its stream moves both ways by offset", BOUNDED, async () => {
  const d = desk();
  try {
    await d.runner.beat();
    const rooms = workrooms(d.launcher, { retries: [] });
    const until = Math.floor(Date.now() / 1000) + 600;
    let instance = "";
    const opening = rooms.open("task-1", { until, bind: (i) => void (instance = i), limits: { commands: 5 }, runner: { network: { sites: ["app.example.com"], hosts: ["api.example.com"] }, browser: true, secrets: { DEPLOYER_KEY: "0xfeed" }, client: CLIENT } });
    const open = await take(d.runner, "0x00000000000000000000000000000000000000a1");
    assert.deepEqual([open.kind, open.protocol, open.until, open.network, open.browser, open.client], ["build", 2, until, { sites: ["app.example.com"], hosts: ["api.example.com"] }, true, CLIENT]);
    assert.deepEqual(d.runner.secretsOf(open), { DEPLOYER_KEY: "0xfeed" }, "only the runner's key opens them");
    assert.doesNotMatch(JSON.stringify(open), /0xfeed/);
    const guest = scriptedGuest(open.instance, { run: (command) => ({ stdout: `ran ${command}\n` }) });
    const moving = relay(d.runner, open.instance, guest.guest);
    const room = await opening;
    assert.equal(instance, open.instance);
    assert.deepEqual(guest.seen.hellos, [2], "the hello goes at 2");
    const { waited, ...about } = rooms.about("task-1");
    assert.deepEqual(about, { image: IMAGE, wallet: "0x00000000000000000000000000000000000000a1" });
    assert.ok(waited !== undefined && waited >= 0 && waited <= 2, "how long it waited for the runner");
    const ran = await room.exec("forge test", 30_000);
    assert.equal(ran.stdout.head.toString(), "ran forge test\n");
    assert.deepEqual(await room.spawn("anvil --port 8545"), { n: 1, pid: 4001 });

    // Offsets: ahead of what the desk holds is refused with where it stands; a repeat is taken once.
    const ahead = await d.runner.down(open.instance, 10_000_000);
    assert.equal(ahead.status, 409);
    const up = await d.runner.up(open.instance, 10_000_000, Buffer.from("x"));
    assert.equal(up.status, 409);
    assert.equal(typeof up.json().received, "number");

    // The close goes down and its answer up; the desk ends its side after it, and the runner says the VM is gone.
    const closing = rooms.close("task-1", "delivered");
    assert.equal(await moving.ended, 0, "the desk's side ended with the end header");
    assert.equal(guest.seen.closes, 1);
    await d.runner.closed(open.instance, { egress: { hosts: [{ host: "api.example.com", port: 443, connections: 3, bytesIn: 900, bytesOut: 120 }], refused: [{ host: "tracker.example.net", port: 443, reason: "not_listed", count: 2 }], bytesIn: 900, bytesOut: 120 } });
    const closed = await closing;
    assert.equal(closed?.destroyed, true);
    assert.deepEqual(closed?.egress?.refused, [{ host: "tracker.example.net", port: 443, reason: "not_listed", count: 2 }], "the runner's egress record stays with the workroom");
    assert.deepEqual(d.launcher.rooms(), []);
  } finally {
    d.launcher.stop();
  }
});

test("an open the runner could not read is never offered, so the other workrooms still reach it", BOUNDED, async () => {
  const d = desk();
  try {
    await d.runner.beat({ slots: 2, free: 2 });
    const until = Math.floor(Date.now() / 1000) + 600;
    // Each value under the per-secret limit, but escaped in JSON and sealed, far past what an open carries.
    const secrets = Object.fromEntries(Array.from({ length: 10 }, (_, n) => [`KEY_${n}`, "\u0001".repeat(4_096)]));
    await assert.rejects(d.launcher.open("task-1", undefined, { until, runner: { network: null, browser: false, secrets, client: CLIENT } }), /^Error: The workroom's open is not in the runner's format \(secrets: Too big: expected string to have <=65536 characters\), so it was not offered\.$/);
    const fine = d.launcher.open("task-2", undefined, { until, runner: { network: null, browser: false, secrets: { KEY: "value" }, client: CLIENT } });
    const work = workSchema.parse(await d.runner.work(5));
    assert.deepEqual(work.opens.map((o) => d.runner.secretsOf(o)), [{ KEY: "value" }]);
    assert.deepEqual(d.launcher.rooms().map((r) => r.task), ["task-2"]);
    await d.runner.opened(work.opens[0]!.instance);
    await fine;
  } finally {
    d.launcher.stop();
  }
});

test("the desk scrubs a runner hire's secrets from what its workroom answers, whatever the guest let through", BOUNDED, async () => {
  const d = desk();
  try {
    await d.runner.beat();
    const rooms = workrooms(d.launcher, { retries: [] });
    const key = `0x${"5e".repeat(32)}`;
    const password = "correct horse battery staple";
    const opening = rooms.open("task-1", { until: Math.floor(Date.now() / 1000) + 600, bind: () => {}, limits: { commands: 5 }, runner: { network: null, browser: true, secrets: { DEPLOYER_KEY: key, STAGING_PASSWORD: password }, client: CLIENT } });
    const open = await take(d.runner);
    // A guest that scrubs nothing: the key as it is and as base64 wrapped at 76 columns, the password on stderr, and both in a page.
    const wrapped = Buffer.from(`key=${key}\n`).toString("base64").replace(/.{1,76}/g, "$&\n");
    const guest = scriptedGuest(open.instance, {
      run: () => ({ stdout: `deploying with ${key}\n${wrapped}done\n`, stderr: `login ${password} ok\n` }),
      browse: (action, step) => browsed(step, action, { title: `Signed in with ${password}`, snapshot: `- text "${key.slice(2)}"` }),
    });
    relay(d.runner, open.instance, guest.guest);
    const room = await opening;
    const ran = await room.exec("deploy", 30_000);
    const out = ran.stdout.head.toString();
    // In base64 only the characters the key alone fixes go, line break and all, as the guest's own scrubber does.
    assert.equal(out, "deploying with [secret:DEPLOYER_KEY]\na2V5PT[secret:DEPLOYER_KEY]Qo=\ndone\n");
    assert.equal(ran.stderr.head.toString(), "login [secret:STAGING_PASSWORD] ok\n");
    // The desk's count and hash are of what it keeps, so the record checks out against itself.
    assert.deepEqual([ran.stdout.bytes, ran.stdout.sha256], [Buffer.byteLength(out), createHash("sha256").update(out).digest("hex")]);
    const page = await room.browse({ action: "look", session: "home" }, 30_000);
    assert.equal(page.title, "Signed in with [secret:STAGING_PASSWORD]");
    assert.doesNotMatch(JSON.stringify(page), new RegExp(`${key.slice(2)}|${password}`));
    await rooms.close("task-1", "delivered").catch(() => {});
  } finally {
    d.launcher.stop();
  }
});

test("an acceptance workroom has no network, browser or secrets, whatever the hire has", BOUNDED, async () => {
  const d = desk();
  try {
    await d.runner.beat();
    void d.launcher.open("task-1", undefined, { kind: "acceptance", until: Math.floor(Date.now() / 1000) + 600, runner: { network: { sites: ["app.example.com"], hosts: [] }, browser: true, secrets: { A: "b" }, client: CLIENT } }).catch(() => {});
    const open = (await d.runner.work(5)).opens[0]!;
    assert.deepEqual([open.kind, open.network, open.browser, open.secrets], ["acceptance", null, false, null]);
  } finally {
    d.launcher.stop();
  }
});

test("a workroom the runner stops touching for the grace period is lost, and the lost-workroom path destroys it", BOUNDED, async () => {
  let at = Math.floor(Date.now() / 1000);
  const d = desk({ now: () => at, graceSeconds: 90, destroyWaitMs: 50 });
  try {
    await d.runner.beat();
    const rooms = workrooms(d.launcher, { retries: [] });
    const opening = rooms.open("task-1", { until: at + 600, bind: () => {}, limits: {} });
    const open = await take(d.runner);
    const guest = scriptedGuest(open.instance);
    const moving = relay(d.runner, open.instance, guest.guest);
    const room = await opening;
    moving.stop();
    await moving.ended;
    at += 91;
    d.launcher.sweep();
    assert.ok((await room.ended) instanceof WorkroomLost);
    const closed = await rooms.close("task-1", "lost");
    assert.deepEqual([closed?.why, closed?.destroyed], ["lost", null], "not confirmed: the runner is away");
    // The runner comes back: its beat still lists the workroom, which it is told to destroy.
    at += 1;
    const beat = (await d.runner.beat({ rooms: [open.instance] })).json();
    assert.deepEqual(beat.stale, [open.instance]);
    const work = await d.runner.work(0);
    assert.deepEqual(work.destroys, [open.instance]);
    // Its next beat no longer lists it: the desk counts it destroyed and forgets it.
    await d.runner.beat({ rooms: [] });
    assert.deepEqual(d.launcher.rooms(), []);
    assert.equal((await d.runner.down(open.instance, 0)).status, 404);
  } finally {
    d.launcher.stop();
  }
});

test("a workroom the desk asked to destroy is forgotten once its runner stays away past the bound, and the offline alert clears", BOUNDED, async () => {
  let at = Math.floor(Date.now() / 1000);
  const d = desk({ now: () => at, destroyWaitMs: 50, forgetSeconds: 600 });
  try {
    await d.runner.beat();
    const opening = d.launcher.open("task-1", undefined, { until: at + 7_200 });
    const open = await take(d.runner);
    const opened = await opening;
    // The runner goes away for good; the desk asks for the workroom to go, and nobody confirms it.
    at += LIVE_SECONDS;
    await assert.rejects(opened.destroy(), /not confirmed/);
    assert.deepEqual(d.launcher.alerts().map((a) => a.kind), ["runner_offline"]);
    at += 599;
    d.launcher.sweep();
    assert.deepEqual(d.launcher.rooms().map((r) => r.state), ["destroying"], "kept within the bound");
    at += 2;
    d.launcher.sweep();
    assert.deepEqual(d.launcher.rooms(), []);
    assert.deepEqual(d.launcher.alerts(), [], "nothing waits on the runner any more");
    await opened.destroy();
    assert.match(d.logs.join("\n"), new RegExp(`runner workroom ${open.instance} of task task-1: forgotten after 601 s with its runner away`));
    // Should it come back holding the workroom, it is told to destroy it.
    assert.deepEqual((await d.runner.beat({ rooms: [open.instance] })).json().stale, [open.instance]);
  } finally {
    d.launcher.stop();
  }
});

test("a destroy is done once the runner closes the workroom; until then it fails and the tries go on", BOUNDED, async () => {
  const d = desk({ destroyWaitMs: 100 });
  try {
    await d.runner.beat();
    const opening = d.launcher.open("task-1", undefined, { until: Math.floor(Date.now() / 1000) + 600 });
    const open = await take(d.runner);
    const opened = await opening;
    await assert.rejects(opened.destroy(), /not confirmed/);
    assert.deepEqual((await d.runner.work(0)).destroys, [open.instance]);
    assert.equal((await d.runner.down(open.instance, 0)).status, 410, "the desk has given it up");
    const second = opened.destroy();
    await d.runner.closed(open.instance, { why: "destroyed" });
    await second;
    assert.equal(opened.egress?.()?.bytesIn, 0);
    // A workroom the desk does not know is stale in the next beat.
    assert.deepEqual((await d.runner.beat({ rooms: ["f".repeat(32)] })).json().stale, ["f".repeat(32)]);
  } finally {
    d.launcher.stop();
  }
});

test("a workroom taken and never opened, or opened on another image, fails its open", BOUNDED, async () => {
  const d = desk({ openedMs: 200, destroyWaitMs: 50 });
  try {
    await d.runner.beat({ slots: 2, free: 2 });
    const late = d.launcher.open("task-1", undefined, { until: Math.floor(Date.now() / 1000) + 600 });
    const work = await d.runner.work(5);
    assert.equal(work.opens.length, 1);
    assert.deepEqual((await d.runner.work(0)).opens, work.opens, "offered again until the runner says it opened, so a lost answer loses nothing");
    await assert.rejects(late, /did not open it within 0\.2 s/);
    assert.deepEqual((await d.runner.work(0)).opens, [], "and not once it is given up");
    const wrong = d.launcher.open("task-2", undefined, { until: Math.floor(Date.now() / 1000) + 600 });
    const open = (await d.runner.work(5)).opens[0]!;
    const refused = await d.runner.opened(open.instance, { image: "cd".repeat(32) });
    assert.equal(refused.status, 410, "gone, so the runner destroys it");
    await assert.rejects(wrong, /could not open the workroom/);
    // A runner that refuses a workroom says so in its close, and the open says why.
    const turned = d.launcher.open("task-3", undefined, { until: Math.floor(Date.now() / 1000) + 600 });
    const third = (await d.runner.work(5)).opens[0]!;
    await d.runner.closed(third.instance, { why: "refused", detail: "app.example.com does not name this client in its proof file" });
    await assert.rejects(turned, (e: Error) => e instanceof OpenRefused && /^The runner refused to open the workroom: app\.example\.com does not name/.test(e.message));
    // A site the test machine could not resolve fails the open as Shipped's, through the normal give-up, never the client's.
    const lost = d.launcher.open("task-4", undefined, { until: Math.floor(Date.now() / 1000) + 600 });
    const fourth = (await d.runner.work(5)).opens[0]!;
    await d.runner.closed(fourth.instance, { why: "failed", detail: "The proof file at https://app.example.com/.well-known/shipped-agents.txt could not be fetched: app.example.com could not be resolved from the test machine." });
    await assert.rejects(lost, (e: Error) => !(e instanceof OpenRefused) && /^The runner could not open the workroom \(failed.*could not be resolved from the test machine/.test(e.message));
  } finally {
    d.launcher.stop();
  }
});

test("the desk's side of a stream ends with the end header, at the offset where it ended", BOUNDED, async () => {
  const d = desk();
  try {
    await d.runner.beat();
    const opening = d.launcher.open("task-1", undefined, { until: Math.floor(Date.now() / 1000) + 600 });
    const open = await take(d.runner);
    const opened = await opening;
    opened.input.write(Buffer.from("hello"));
    opened.input.end();
    const first = await d.runner.down(open.instance, 0, 1);
    assert.deepEqual([first.status, first.bytes.toString(), first.headers.get(END_HEADER)], [200, "hello", "5"]);
    const last = await d.runner.down(open.instance, 5, 1);
    assert.deepEqual([last.status, last.headers.get(END_HEADER)], [204, "5"]);
    assert.equal((await d.runner.down(open.instance, 3)).status, 409, "bytes it confirmed reading are gone");
    // The runner's side: bytes in order, a repeat taken once, and the end header ending the protocol's stream.
    const got: Buffer[] = [];
    opened.output.on("data", (chunk: Buffer) => got.push(chunk));
    const ended = new Promise((resolve) => opened.output.once("end", resolve));
    assert.deepEqual((await d.runner.up(open.instance, 0, Buffer.from("abc"))).json(), { received: 3 });
    assert.deepEqual((await d.runner.up(open.instance, 1, Buffer.from("bcde"))).json(), { received: 5 });
    assert.deepEqual((await d.runner.up(open.instance, 5, Buffer.alloc(0), 5)).json(), { received: 5 });
    await ended;
    assert.equal(Buffer.concat(got).toString(), "abcde");
  } finally {
    d.launcher.stop();
  }
});

test("the runner's settings: off unless the shell runs on the runner, every key and the image and secret required, the rest with their defaults", () => {
  const keys = runnerKeys();
  const base = { SA_SHELL: "1", SA_SHELL_LAUNCHER: "runner", SA_RUNNER_KEYS: keys.own.pinned, SA_RUNNER_IMAGE: IMAGE, SA_RUNNER_SECRET: keys.secret.toString("hex") };
  assert.equal(runnerSettings({}), null);
  assert.equal(runnerSettings({ ...base, SA_SHELL: "0" }), null);
  assert.equal(runnerSettings({ ...base, SA_SHELL_LAUNCHER: "docker" }), null);
  const on = runnerSettings(base)!;
  assert.deepEqual({ ...on, keys: on.keys.map((k) => k.id), secret: on.secret.toString("hex") }, { keys: [keys.own.id], image: IMAGE, secret: keys.secret.toString("hex"), browser: false, network: false, secrets: false, steps: 300, perClientDay: 3, perDay: 20, waitSeconds: 600 });
  assert.throws(() => runnerSettings({ ...base, SA_RUNNER_KEYS: "" }), /needs SA_RUNNER_KEYS/);
  assert.throws(() => runnerSettings({ ...base, SA_RUNNER_IMAGE: "sha256:abc" }), /needs SA_RUNNER_IMAGE/);
  assert.throws(() => runnerSettings({ ...base, SA_RUNNER_SECRET: "" }), /needs SA_RUNNER_SECRET, an encrypted variable/);
  assert.throws(() => runnerSettings({ ...base, SA_RUNNER_SECRET: "00" }), /32 bytes/);
  assert.throws(() => runnerSettings({ ...base, SA_RUNNER_BROWSER: "yes" }), /SA_RUNNER_BROWSER is 1 or 0/);
  assert.throws(() => runnerSettings({ ...base, SA_RUNNER_STEPS: "0" }), /SA_RUNNER_STEPS is a whole number/);
  // Each site's proof file is always read: there is no setting to turn it off.
  assert.equal("proof" in runnerSettings({ ...base, SA_RUNNER_PROOF: "0" })!, false);
  assert.equal(RUNNER_SETTINGS.includes("SA_RUNNER_PROOF"), false);
  assert.throws(() => shellSettings({ SA_SHELL_LAUNCHER: "podman" }), /docker or runner/);
});

test("a workroom in a CVM, or outside development mode, is allowed only with the runner launcher, which runs nothing beside the desk", () => {
  const refusal = (env: Record<string, string>, { dev = false, cvm = true } = {}) => shellRefusal({ settings: shellSettings({ SA_SHELL: "1", SA_SHELL_DIR: "/files", ...env }), dev, cvm, launcher: true, dataDir: "/data", margin: 1_200 });
  assert.match(refusal({})!, /is refused where \/var\/run\/dstack\.sock exists/);
  assert.match(refusal({}, { cvm: false })!, /^SA_SHELL=1 runs only in development mode/);
  assert.equal(refusal({ SA_SHELL_LAUNCHER: "runner" }), null);
  assert.equal(refusal({ SA_SHELL_LAUNCHER: "runner" }, { cvm: false }), null);
  assert.match(refusal({ SA_SHELL_LAUNCHER: "runner", SA_SHELL_DIR: "/data/files" })!, /SA_SHELL_DIR is inside SA_DATA_DIR/, "the other checks hold with the runner too");
  assert.equal(refusal({ SA_SHELL_LAUNCHER: "runner", SA_SHELL_MAX_SECONDS: String(2 * EVIDENCE_RESERVE) }), `SA_SHELL_MAX_SECONDS is ${2 * EVIDENCE_RESERVE}; with the runner it must be above ${2 * EVIDENCE_RESERVE}. A workroom with a browser keeps its last ${EVIDENCE_RESERVE} seconds to hand over its evidence, and its agent needs at least as long again to work.`);
  assert.equal(refusal({ SA_SHELL_LAUNCHER: "runner", SA_SHELL_MAX_SECONDS: String(2 * EVIDENCE_RESERVE + 1) }), null);
});
