import { after, test } from "node:test";
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { serve } from "@hono/node-server";
import { Hono } from "hono";
import { configSchema } from "../runner/config.ts";
import { deskClient } from "../runner/desk.ts";
import { homeOf } from "../runner/home.ts";
import { memoryLog } from "../runner/log.ts";
import { runnerService } from "../runner/service.ts";
import { wallClock } from "../runner/clock.ts";
import { NO_OWN } from "../runner/own.ts";
import { runnerLauncher } from "../src/runner/desk.ts";
import { loadRunnerKeys, newRunnerKeys, parseRunnerKeys } from "../src/runner/wire.ts";
import { workrooms } from "../src/workroom/launcher.ts";
import { scriptedLauncher } from "./runner-vm.ts";

/**
 * The desk's runner launcher and the runner service, each built on its own, talking to each other: the desk's routes
 * served over HTTP on this machine, the runner's real desk client, relay and egress proxy, and the real supervisor at
 * the far end of the stream behind a scripted VM. What one side writes, the other must take.
 */
const BOUNDED = { timeout: 60_000 };
const CLIENT = "0x" + "c1".repeat(20);
const IMAGE = "cd".repeat(32);
const cleanups: (() => Promise<void> | void)[] = [];
after(async () => {
  for (const cleanup of cleanups.reverse()) await cleanup();
});

async function pair() {
  const { signPem, sealPem } = newRunnerKeys();
  const keys = loadRunnerKeys(signPem, sealPem);
  const secret = randomBytes(32);
  const launcher = runnerLauncher({ settings: { keys: parseRunnerKeys(keys.pinned), image: IMAGE, secret, waitSeconds: 20 } });
  const app = new Hono();
  // The router's address as the desk would see it: without one the runner takes no work.
  launcher.routes.mount(app, () => "86.12.34.56");
  const server = serve({ fetch: app.fetch, hostname: "127.0.0.1", port: 0 });
  await new Promise<void>((resolve) => server.once("listening", resolve));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  const dir = mkdtempSync(join(tmpdir(), "sax-"));
  const home = homeOf({ SHIPPED_RUNNER_HOME: dir, SHIPPED_RUNNER_LOGS: join(dir, "logs") });
  const vms = scriptedLauncher({ behaviour: "setup" });
  const awake = { holds: 0, hold: () => void awake.holds++, release: () => void awake.holds-- };
  const service = runnerService({
    home,
    config: { ...configSchema.parse({}), desk: url, image: IMAGE },
    version: "0.1.0",
    seal: keys.seal,
    desk: deskClient({ url, key: keys.sign, id: keys.id, secret }),
    launcher: vms.launcher,
    policy: { resolve: async () => [], allow: () => false, own: NO_OWN, map: new Map() },
    machine: { cores: 8, memory: 16 * 2 ** 30, diskFree: async () => 100 * 2 ** 30, swapUsed: async () => 0, pressure: async () => 1 },
    awake,
    clock: wallClock,
    log: memoryLog(),
    self: { pid: process.pid, started: "now" },
    imageRefusal: async () => null,
    beatMs: 200,
    tickMs: 50,
  });
  const exited = service.run();
  const rooms = workrooms(launcher, { openMs: 30_000 });
  cleanups.push(async () => {
    await rooms.closeAll();
    await service.stopNow("The test is over.");
    vms.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(dir, { recursive: true, force: true });
  });
  return { launcher, rooms, service, exited, vms, awake };
}

test("a workroom the desk opens runs on the runner: protocol 2, a command, a background command, the files and the end", BOUNDED, async () => {
  const p = await pair();
  for (let i = 0; i < 50 && p.launcher.free?.() === 0; i++) await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(p.launcher.free?.(), 1, "the runner beat and has a slot free");
  const task = randomBytes(8).toString("hex");
  let instance = "";
  const room = await p.rooms.open(task, {
    until: Math.floor(Date.now() / 1000) + 300,
    bind: (bound) => void (instance = bound),
    limits: { commands: 10, outputBytes: 1 << 20, keptBytes: 16 << 10, timeoutSeconds: 60 },
    runner: { network: { sites: [], hosts: [] }, browser: false, secrets: {}, client: CLIENT },
  });
  assert.equal(room.instance, instance);
  assert.equal(p.vms.setups.length, 1);
  assert.equal(p.vms.setups[0]!.network, true);

  const ran = await room.exec("mkdir -p out && printf 'made on the runner' > out/note.txt && echo ok", 30_000);
  assert.equal(ran.exit, 0);
  assert.equal(ran.stdout.head.toString(), "ok\n");

  const bg = await room.spawn("sleep 30");
  assert.ok(bg.n >= 1 && bg.pid > 0);

  const chunks: Buffer[] = [];
  const archive = await room.archive(1 << 20, (chunk) => void chunks.push(chunk));
  assert.equal(archive.sent, true);
  assert.equal(createHash("sha256").update(Buffer.concat(chunks)).digest("hex"), archive.sha256);

  const closed = await p.rooms.close(task, "delivered");
  assert.equal(closed?.destroyed, true);
  assert.deepEqual(closed?.egress, { hosts: [], refused: [], bytesIn: 0, bytesOut: 0 }, "the runner's egress record came back with the close");
  for (let i = 0; i < 50 && p.awake.holds > 0; i++) await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(p.awake.holds, 0, "the Mac may sleep again once no VM runs");
});
