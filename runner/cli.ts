import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { isIP } from "node:net";
import { homedir, userInfo } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs, type ParseArgsConfig } from "node:util";
import { hostRefusal } from "../src/runner/wire.ts";
import { pause, wallClock } from "./clock.ts";
import { loadConfig, loopbackDesk, RUNNER_USER, saveConfig, serveRefusal } from "./config.ts";
import { deskClient } from "./desk.ts";
import { systemPolicy } from "./egress.ts";
import { BUNDLE_NAME, homeOf, LABEL, type Home } from "./home.ts";
import { addImage, imageCheck, verifyImage } from "./images.ts";
import { loadKeys, makeKeys, KEY_FILES } from "./keys.ts";
import { vfkitLauncher } from "./launcher.ts";
import { logger, type Log } from "./log.ts";
import { ownAddresses } from "./own.ts";
import { caffeinate, gib, processStart, thisMac, vfkitVersion } from "./machine.ts";
import { DAEMON_PLIST, describe, installPlan, plistArguments, plistPath, plistText, runPlan, uninstallPlan } from "./plist.ts";
import { bootCheck } from "./room.ts";
import { realPath, realPaths, sandboxProfile } from "./sandbox.ts";
import { runnerService } from "./service.ts";
import { alive, clearLeftovers, readState, stopProcess, writeState } from "./state.ts";
import { VERSION } from "./version.ts";

const USAGE = `shipped-runner runs Shipped Agents workrooms in VMs on this Mac.

  shipped-runner keys [--show-secret]      make the runner's keys and print SA_RUNNER_KEYS
  shipped-runner image add <dir>           check a VM image and install it
  shipped-runner serve                     take work from the desk, as ${RUNNER_USER} (launchd runs this)
  shipped-runner doctor [--desk]           check this install; --desk also sends the desk a beat
  shipped-runner boot                      boot the installed image once, with no network and no work, then stop it
  shipped-runner status                    whether the runner serves, and its VMs
  shipped-runner stop [--now]              drain and stop; --now destroys live VMs first
  shipped-runner plist [--daemon <user>]   print the launchd agent, or the LaunchDaemon for the runner's own user
  shipped-runner sandbox                   print the sandbox profile the runner serves under
  shipped-runner install [--bundle <file>] install a launchd agent under this login, for a test desk on this Mac
  shipped-runner uninstall                 remove the launchd agent and the bundle

A real desk is served only as ${RUNNER_USER}: sudo deploy/runner/macos/install-user.sh moves the runner there.

Home: ${homeOf({}).root} (SHIPPED_RUNNER_HOME). Log: ${join(homeOf({}).logs, "runner.log")}.`;

export interface Io {
  out: (line: string) => void;
  err: (line: string) => void;
}
const stdio: Io = { out: (line) => void process.stdout.write(`${line}\n`), err: (line) => void process.stderr.write(`${line}\n`) };
/** How long `stop --now` waits for the serving runner to destroy its VMs and exit. */
const STOP_NOW_MS = 30_000;

const parse = (args: string[], options: NonNullable<ParseArgsConfig["options"]> = {}) => parseArgs({ args, options, allowPositionals: true, strict: true });

/** The bundle `install` copies: this file when it is the bundle, otherwise what `npm run runner:bundle` builds. */
function defaultBundle(): string {
  const self = fileURLToPath(import.meta.url);
  return basename(self) === BUNDLE_NAME ? self : fileURLToPath(new URL(`../ops/out/runner/${BUNDLE_NAME}`, import.meta.url));
}

/** The sandbox profile for this home and the user running this, for the node at `node`, kept at `profile`. */
const profileFor = (home: Home, node: string, profile: string) => sandboxProfile(realPaths({ user: homedir(), home, node: dirname(realPath(node)), profile }));

/** `--map host=127.0.0.1:8443`, rehearsal only: a public-looking name pointed at a test server on this machine. */
export function parseMaps(values: string[]): Map<string, { address: string; port: number }> {
  const map = new Map<string, { address: string; port: number }>();
  for (const value of values) {
    const m = /^([^=]+)=(\[[0-9a-fA-F:.]+\]|[0-9.]+):(\d{1,5})$/.exec(value);
    const address = m?.[2]?.replace(/^\[|\]$/g, "") ?? "";
    const port = Number(m?.[3]);
    if (!m || !isIP(address) || port < 1 || port > 65_535) throw new Error(`--map takes host=address:port, such as app.example.com=127.0.0.1:8443, not ${JSON.stringify(value.slice(0, 80))}.`);
    const why = hostRefusal(m[1]!);
    if (why) throw new Error(`--map ${why}`);
    map.set(m[1]!, { address, port });
  }
  return map;
}

/** Why `--map` may not be used, or null: only against a scripted desk on this machine, in a rehearsal. */
export function mapRefusal(desk: string, env: NodeJS.ProcessEnv): string | null {
  if (env.SHIPPED_RUNNER_TEST_DESK === "1" && loopbackDesk(desk)) return null;
  return "--map is for a rehearsal against a scripted desk on this machine: it needs SHIPPED_RUNNER_TEST_DESK=1 and a desk at http://127.0.0.1. A runner with any other desk refuses it.";
}

async function serve(home: Home, maps: string[], env: NodeJS.ProcessEnv, io: Io, user: string): Promise<number> {
  const config = loadConfig(home.config, thisMac, { testDesk: env.SHIPPED_RUNNER_TEST_DESK === "1" });
  const refused = (maps.length ? mapRefusal(config.desk, env) : null) ?? serveRefusal(config.desk, user);
  if (refused) throw new Error(refused);
  const map = parseMaps(maps);
  const log = logger(home.logs, { echo: Boolean(process.stderr.isTTY) });
  const keys = loadKeys(home.keys);
  for (const [host, to] of map) {
    log("warn", "rehearsal_map", { host, address: to.address, port: to.port });
    io.err(`REHEARSAL ONLY: ${host} is sent to ${to.address}:${to.port}. A runner that takes real work never runs with --map.`);
  }
  const state = readState(home.state);
  if (state.runner && (await alive(state.runner, processStart))) throw new Error(`Another runner is serving (pid ${state.runner.pid}). Stop it first: shipped-runner stop --now`);
  await clearLeftovers({ state, jobs: home.jobs, processStart, log });
  const started = await processStart(process.pid);
  if (!started) throw new Error("The runner could not read its own start time from ps.");
  const self = { pid: process.pid, started };
  writeState(home.state, { runner: self, vms: [] });
  const imageDir = config.image ? join(home.images, config.image) : "";
  const service = runnerService({
    home,
    config,
    version: VERSION,
    seal: keys.seal,
    desk: deskClient({ url: config.desk, key: keys.sign, id: keys.id, secret: keys.secret }),
    launcher: vfkitLauncher({ vfkit: config.vfkit, image: imageDir, cpus: config.cpus, memoryMiB: config.memoryMiB, workDiskMiB: config.workDiskMiB, rootDiskMiB: config.rootDiskMiB, processStart }),
    policy: systemPolicy(ownAddresses(), map),
    machine: thisMac,
    awake: caffeinate(),
    clock: wallClock,
    log,
    self,
    imageRefusal: config.image ? imageCheck(imageDir, config.image) : async () => "No VM image is installed.",
  });
  for (const name of ["SIGTERM", "SIGINT"] as const) process.once(name, () => void service.stopNow("The runner was stopped."));
  return service.run();
}

async function doctor(home: Home, withDesk: boolean, env: NodeJS.ProcessEnv, io: Io): Promise<number> {
  let failed = false;
  const line = (mark: "ok" | "fail" | "note", text: string) => {
    if (mark === "fail") failed = true;
    io.out(`${mark.padEnd(5)} ${text}`);
  };
  let config;
  try {
    config = loadConfig(home.config, thisMac, { testDesk: env.SHIPPED_RUNNER_TEST_DESK === "1" });
    line("ok", `settings: desk ${config.desk}, ${config.slots} slot${config.slots === 1 ? "" : "s"}, ${config.cpus} vCPUs and ${config.memoryMiB} MiB a VM`);
  } catch (error) {
    line("fail", (error as Error).message);
    return 1;
  }
  const version = await vfkitVersion(config.vfkit);
  line(version ? "ok" : "fail", version ? `vfkit ${version} at ${config.vfkit}` : `vfkit is not installed at ${config.vfkit}.`);
  if (!config.image) line("fail", "No VM image is installed. Add one with: shipped-runner image add <dir>");
  else {
    const why = await verifyImage(join(home.images, config.image), config.image);
    line(why ? "fail" : "ok", why ?? `image ${config.image}: every file matches its SHA256SUMS`);
  }
  let keys;
  try {
    keys = loadKeys(home.keys);
    line("ok", `keys: runner ${keys.id}, files readable by this user only`);
  } catch (error) {
    line("fail", (error as Error).message);
  }
  if (withDesk && keys) {
    const vms = readState(home.state).vms.map((vm) => vm.instance);
    try {
      const answer = await deskClient({ url: config.desk, key: keys.sign, id: keys.id, secret: keys.secret }).beat({ version: VERSION, image: config.image ?? "0".repeat(64), slots: config.slots, free: 0, accepting: false, why: "A check by the runner's operator.", rooms: vms.slice(0, 8) });
      line(answer.image === config.image ? "ok" : "fail", answer.image === config.image ? "desk: answered a beat with a valid MAC" : `desk: answered with a valid MAC, but takes image ${answer.image}, not this one`);
    } catch (error) {
      line("fail", `desk: ${(error as Error).message}`);
    }
  }
  try {
    const free = await thisMac.diskFree(home.root);
    line(free >= config.diskFloorGiB * 2 ** 30 ? "ok" : "fail", `disk: ${gib(free)} GiB free; the runner takes work above ${config.diskFloorGiB} GiB`);
    const swap = await thisMac.swapUsed();
    const pressure = await thisMac.pressure();
    line(pressure < config.pressureLevel ? "ok" : "fail", `memory: ${gib(thisMac.memory)} GiB, ${gib(swap)} GiB of swap in use, kernel pressure level ${pressure}`);
  } catch (error) {
    line("fail", `The Mac's disk or memory could not be read: ${(error as Error).message}`);
  }
  const daemon = existsSync(DAEMON_PLIST);
  const plist = daemon ? DAEMON_PLIST : plistPath();
  if (!existsSync(plist)) line("note", `The runner is not installed as a launchd job (${plist}). For a real desk: sudo deploy/runner/macos/install-user.sh; for a test desk on this Mac: shipped-runner install`);
  else {
    const text = readFileSync(plist, "utf8");
    const args = plistArguments(text);
    const at = args.indexOf("-f");
    const [profile = "", node = "", bundle = ""] = at < 0 ? [] : args.slice(at + 1, at + 4);
    const user = daemon ? /<key>UserName<\/key><string>([^<]+)<\/string>/.exec(text)?.[1] : undefined;
    const launch = { node, bundle, profile, home, user: homedir(), testDesk: args.includes("SHIPPED_RUNNER_TEST_DESK=1"), ...(user ? { daemon: user } : {}) };
    const matches = text === plistText(launch) && existsSync(node) && existsSync(bundle);
    line(matches ? "ok" : "fail", matches ? `launchd ${daemon ? `daemon ${plist} runs as ${user}` : `agent ${plist} runs`} ${bundle} with ${node}, in its sandbox` : `${plist} is not the launchd job for this install. Run: shipped-runner install`);
    if (matches) {
      const current = existsSync(profile) && readFileSync(profile, "utf8") === profileFor(home, node, profile);
      line(current ? "ok" : "fail", current ? `sandbox profile ${profile} matches this install` : `The sandbox profile ${profile} is not the one for this install. Install again to write it.`);
    }
  }
  if (existsSync(home.stop)) line("note", `${home.stop} is in place: the runner takes no work and stays stopped.`);
  return failed ? 1 : 0;
}

/**
 * Boots the installed image once, as the user and in the sandbox this runs as. The VM's pid is kept in boot.json while
 * it runs, so a check that was cut short has its VM stopped by the next one; its console log is kept in the logs.
 */
async function boot(home: Home, env: NodeJS.ProcessEnv, io: Io, user: string): Promise<number> {
  const config = loadConfig(home.config, thisMac, { testDesk: env.SHIPPED_RUNNER_TEST_DESK === "1" });
  if (!config.image) throw new Error("No VM image is installed. Add one with: shipped-runner image add <dir>");
  const image = join(home.images, config.image);
  const broken = await verifyImage(image, config.image);
  if (broken) throw new Error(broken);
  const launcher = vfkitLauncher({ vfkit: config.vfkit, image, cpus: config.cpus, memoryMiB: config.memoryMiB, workDiskMiB: config.workDiskMiB, rootDiskMiB: config.rootDiskMiB, processStart });
  const refused = await launcher.refusal();
  if (refused) throw new Error(refused);
  const record = join(home.root, "boot.json");
  const dir = join(home.root, "boot");
  if (existsSync(record)) {
    const left = JSON.parse(readFileSync(record, "utf8")) as { pid: number; started: string };
    if (!(await stopProcess(left, processStart))) throw new Error(`The VM of an earlier check (vfkit, pid ${left.pid}) did not stop.`);
    rmSync(record, { force: true });
  }
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(home.logs, { recursive: true, mode: 0o700 });
  const kept = join(home.logs, "boot-console.log");
  const stop = new AbortController();
  const quit = () => stop.abort(new Error("The check was stopped."));
  process.once("SIGINT", quit);
  process.once("SIGTERM", quit);
  io.out(`Booting image ${config.image} as ${user}, with no network and no work.`);
  try {
    const { bootMs, protocol } = await bootCheck(launcher, dir, {
      signal: stop.signal,
      keep: kept,
      started: (vm) => writeFileSync(record, `${JSON.stringify({ pid: vm.pid, started: vm.started })}\n`, { mode: 0o600 }),
    });
    io.out(`ok    the VM booted in ${(bootMs / 1000).toFixed(1)} s, its guest speaks protocol ${protocol}, and it was stopped and deleted. Its console: ${kept}`);
    return 0;
  } finally {
    process.off("SIGINT", quit);
    process.off("SIGTERM", quit);
    rmSync(record, { force: true });
  }
}

async function status(home: Home, io: Io): Promise<number> {
  const state = readState(home.state);
  const serving = state.runner !== null && (await alive(state.runner, processStart));
  let image = "unknown (the settings do not load)";
  try {
    image = loadConfig(home.config, thisMac, { testDesk: true }).image ?? "none installed";
  } catch {}
  io.out(`runner  ${serving ? `serving, pid ${state.runner!.pid}` : "not serving"}`);
  io.out(`stop    ${existsSync(home.stop) ? "STOP is in place: no new work, then it stops" : "no STOP file"}`);
  io.out(`image   ${image}`);
  io.out(`vms     ${state.vms.length ? state.vms.map((vm) => `${vm.instance} (pid ${vm.pid})`).join(", ") : "none"}`);
  return 0;
}

async function stop(home: Home, now: boolean, io: Io): Promise<number> {
  mkdirSync(home.root, { recursive: true, mode: 0o700 });
  writeFileSync(home.stop, "");
  const kick = existsSync(DAEMON_PLIST) ? `sudo rm ${home.stop} && sudo launchctl kickstart system/${LABEL}` : `rm ${home.stop} && launchctl kickstart gui/${process.getuid?.() ?? "$(id -u)"}/${LABEL}`;
  if (!now) {
    io.out(`STOP is in place. The runner takes no new workroom, lets the live ones end, then exits. To start it again: ${kick}`);
    return 0;
  }
  const state = readState(home.state);
  if (state.runner && (await alive(state.runner, processStart))) {
    process.kill(state.runner.pid, "SIGTERM");
    for (let waited = 0; waited < STOP_NOW_MS; waited += 250) {
      if (!(await alive(state.runner, processStart))) {
        io.out(`The runner destroyed its VMs and stopped. To start it again: ${kick}`);
        return 0;
      }
      await pause(250);
    }
    io.err(`The runner (pid ${state.runner.pid}) is still stopping. Check again with: shipped-runner status`);
    return 1;
  }
  const log: Log = logger(home.logs);
  const { stopped, folders } = await clearLeftovers({ state, jobs: home.jobs, processStart, log });
  writeState(home.state, { runner: null, vms: [] });
  io.out(`The runner was not serving. Stopped ${stopped} leftover VM${stopped === 1 ? "" : "s"} and deleted ${folders} job folder${folders === 1 ? "" : "s"}.`);
  return 0;
}

export async function main(argv: string[], io: Io = stdio, env: NodeJS.ProcessEnv = process.env, user = userInfo().username): Promise<number> {
  const [command, ...rest] = argv;
  const home = homeOf(env);
  try {
    if (command === "keys") {
      const { values } = parse(rest, { "show-secret": { type: "boolean" } });
      const written = makeKeys(home.keys);
      const keys = loadKeys(home.keys);
      io.out(`SA_RUNNER_KEYS=${keys.pinned}`);
      if (values["show-secret"]) io.out(`SA_RUNNER_SECRET=${keys.secret.toString("hex")}`);
      io.err(written.length ? `Made ${written.join(", ")} in ${home.keys}.` : `The keys in ${home.keys} were already there; nothing changed.`);
      if (!values["show-secret"]) io.err(`The desk also needs SA_RUNNER_SECRET, from ${join(home.keys, KEY_FILES.secret)}. Print it once, for the desk's encrypted settings, with: shipped-runner keys --show-secret`);
      return 0;
    }
    if (command === "image") {
      const { positionals } = parse(rest);
      if (positionals[0] !== "add" || positionals.length !== 2) throw new Error("Usage: shipped-runner image add <dir>");
      const { id, added } = await addImage(resolve(positionals[1]!), home.images);
      const config = loadConfig(home.config, thisMac, { testDesk: true });
      if (config.image !== id) {
        mkdirSync(home.root, { recursive: true, mode: 0o700 });
        saveConfig(home.config, { ...config, image: id });
      }
      io.out(id);
      io.err(added ? `Installed image ${id}. The runner boots it from its next start.` : `Image ${id} was already installed, and it still matches its SHA256SUMS.`);
      return 0;
    }
    if (command === "serve") return await serve(home, (parse(rest, { map: { type: "string", multiple: true } }).values.map as string[] | undefined) ?? [], env, io, user);
    if (command === "doctor") return await doctor(home, Boolean(parse(rest, { desk: { type: "boolean" } }).values.desk), env, io);
    if (command === "status") return await status(home, io);
    if (command === "boot") return await boot(home, env, io, user);
    if (command === "stop") return await stop(home, Boolean(parse(rest, { now: { type: "boolean" } }).values.now), io);
    if (command === "plist") {
      const { values } = parse(rest, { daemon: { type: "string" }, node: { type: "string" }, bundle: { type: "string" }, profile: { type: "string" }, "test-desk": { type: "boolean" } });
      const daemon = values.daemon as string | undefined;
      if (daemon !== undefined && !/^_?[a-z][a-z0-9_-]{0,31}$/.test(daemon)) throw new Error("--daemon takes a macOS short user name, such as _shippedrunner.");
      const launch = {
        node: resolve((values.node as string | undefined) ?? process.execPath),
        bundle: resolve((values.bundle as string | undefined) ?? join(home.app, BUNDLE_NAME)),
        profile: resolve((values.profile as string | undefined) ?? home.profile),
        home,
        user: homedir(),
        testDesk: Boolean(values["test-desk"]),
        ...(daemon ? { daemon } : {}),
      };
      io.out(plistText(launch).trimEnd());
      return 0;
    }
    if (command === "sandbox") {
      const { values } = parse(rest, { node: { type: "string" }, profile: { type: "string" } });
      io.out(profileFor(home, resolve((values.node as string | undefined) ?? process.execPath), resolve((values.profile as string | undefined) ?? home.profile)).trimEnd());
      return 0;
    }
    if (command === "install" || command === "uninstall") {
      const { values } = parse(rest, { bundle: { type: "string" } });
      const uid = process.getuid!();
      const bundle = resolve((values.bundle as string | undefined) ?? defaultBundle());
      if (command === "install" && !existsSync(bundle)) throw new Error(`There is no bundle at ${bundle}. Build it with: npm run runner:bundle`);
      if (command === "install") {
        const { desk } = loadConfig(home.config, thisMac, { testDesk: true });
        if (!loopbackDesk(desk)) throw new Error(`The launchd agent runs the runner under this login, for a test desk on this Mac. For ${desk}, move the runner to its own user: sudo deploy/runner/macos/install-user.sh --bundle <file> --node "$(command -v node)"`);
      }
      const steps = command === "install" ? installPlan({ bundle, node: process.execPath, home, uid, profile: profileFor(home, process.execPath, home.profile) }) : uninstallPlan({ home, uid });
      runPlan(steps);
      for (const step of steps) io.out(describe(step));
      return 0;
    }
    io.err(USAGE);
    return command === undefined || command === "help" || command === "--help" ? 0 : 64;
  } catch (error) {
    io.err((error as Error).message);
    return 1;
  }
}

if (import.meta.main) {
  const code = await main(process.argv.slice(2));
  // A runner that stopped serving exits at once, whatever timers its workrooms left.
  if (process.argv[2] === "serve") process.exit(code);
  process.exitCode = code;
}
