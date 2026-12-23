import { after, test } from "node:test";
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Readable } from "node:stream";
import { BROWSER_ERRORS, browserResultSchema } from "../src/runner/browser.ts";
import { GUEST_LINE_MAX, guestHelloSchema, RESERVED_NAMES, SECRET_BYTES_MAX, SECRET_NAME, setupAnswerSchema, setupSchema, SITES_MAX } from "../src/runner/wire.ts";
import { BROWSED_MAX, connect, RUNNER_PROTOCOL, WorkroomLost, WorkroomRefused, type Workroom } from "../src/workroom/protocol.ts";
import * as supervisor from "../workroom/supervisor.ts";

/**
 * Protocol 2 against a plain supervisor given the runner's setup: what a runner workroom adds to version 1, without a
 * VM. The browser here is a stub (test/fixtures/runner/stub-browser.ts); test/runner-guest.ts drives real Chromium, and
 * runs as root in the VM image in the runner CI job.
 */
const BOUNDED = { timeout: 60_000 };
const SUPERVISOR = new URL("../workroom/supervisor.ts", import.meta.url).pathname;
const STUB = new URL("./fixtures/runner/stub-browser.ts", import.meta.url).pathname;
const KEY = "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80";
const PASSWORD = "staging-password-7781";
const children: ChildProcess[] = [];
const dirs: string[] = [];
after(() => {
  for (const c of children) c.kill("SIGKILL");
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});
const sha = (b: Buffer) => createHash("sha256").update(b).digest("hex");
const text = (b: Buffer) => b.toString("utf8");

async function lineFrom(stream: Readable): Promise<string> {
  let held = Buffer.alloc(0);
  for (;;) {
    const chunk = stream.read() as Buffer | null;
    if (chunk === null) {
      if (stream.readableEnded) throw new Error(`the output ended before a line: ${held.toString()}`);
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

/** A plain supervisor with `--setup`, its guest hello read, before the setup is sent. */
function unset() {
  const dir = mkdtempSync(join(tmpdir(), "sa-protocol2-"));
  dirs.push(dir);
  const child = spawn(process.execPath, ["--disable-warning=ExperimentalWarning", SUPERVISOR, "serve", "--plain", dir, "--setup", "--browser", STUB], { stdio: ["pipe", "pipe", "pipe"] });
  children.push(child);
  let log = "";
  child.stderr!.on("data", (chunk: Buffer) => void (log += chunk.toString("utf8")));
  const exit = once(child, "exit").then(([code]) => code as number | null);
  return { dir, child, exit, log: () => log };
}

const setupOf = (overrides: Record<string, unknown> = {}) => ({ type: "setup", instance: randomBytes(16).toString("hex"), kind: "build", until: 2_000_000_000, browser: false, network: false, sites: [], secrets: {}, ...overrides });

/** A supervisor set up and said hello to at `protocol`. */
async function started(overrides: Record<string, unknown> = {}, protocol: 1 | 2 = 2) {
  const s = unset();
  const hello = guestHelloSchema.parse(JSON.parse(await lineFrom(s.child.stdout!)));
  const setup = setupSchema.parse(setupOf(overrides));
  s.child.stdin!.write(`${JSON.stringify(setup)}\n`);
  const answer = setupAnswerSchema.parse(JSON.parse(await lineFrom(s.child.stdout!)));
  assert.equal(answer.type, "setup-ok", s.log());
  const losses: WorkroomLost[] = [];
  const room = connect({ input: s.child.stdin!, output: s.child.stdout! }, setup.instance, { onLost: (lost) => losses.push(lost) });
  await room.hello({ commands: 200 }, protocol);
  return { ...s, hello, answer, room, losses };
}

test("the supervisor holds the runner's limits and shapes as src/runner/wire.ts and the desk's protocol give them", () => {
  assert.equal(supervisor.RUNNER_PROTOCOL, RUNNER_PROTOCOL);
  assert.equal(supervisor.BROWSED_MAX, BROWSED_MAX);
  assert.equal(supervisor.GUEST_LINE_MAX, GUEST_LINE_MAX);
  assert.equal(supervisor.SITES_MAX, SITES_MAX);
  assert.equal(supervisor.SECRET_BYTES_MAX, SECRET_BYTES_MAX);
  assert.equal(supervisor.SECRET_NAME.source, SECRET_NAME.source);
  assert.deepEqual([...supervisor.RESERVED_NAMES].sort(), [...RESERVED_NAMES].sort());
  // A result the supervisor makes itself is one the desk takes.
  for (const code of ["timeout", "browser_failed"] as const) {
    assert.ok(BROWSER_ERRORS.includes(code));
    browserResultSchema.parse(supervisor.failedResult({ action: "look", session: "s" }, code, "words"));
  }
});

test("setup lines: what the wire's schema takes the supervisor takes, and what it refuses the supervisor refuses", () => {
  const good = [setupOf(), setupOf({ kind: "acceptance", browser: true, network: true, sites: ["app.example.com"], secrets: { DEPLOYER_KEY: KEY, A: "" } })];
  for (const s of good) {
    assert.ok(setupSchema.safeParse(s).success);
    assert.equal(typeof supervisor.setupOf(JSON.stringify(s)), "object", JSON.stringify(s));
  }
  const bad = [
    setupOf({ type: "hello" }),
    setupOf({ instance: "abc" }),
    setupOf({ kind: "deploy" }),
    setupOf({ until: -1 }),
    setupOf({ browser: "yes" }),
    setupOf({ sites: ["a", "b", "c", "d", "e", "f"] }),
    setupOf({ secrets: { lower: "x" } }),
    setupOf({ secrets: { BIG: "x".repeat(SECRET_BYTES_MAX + 1) } }),
    setupOf({ extra: true }),
  ];
  for (const s of bad) {
    assert.equal(setupSchema.safeParse(s).success, false, JSON.stringify(s).slice(0, 80));
    assert.equal(typeof supervisor.setupOf(JSON.stringify(s)), "string", JSON.stringify(s).slice(0, 80));
  }
  // The desk refuses a secret named for the job's own environment, and so does the supervisor.
  assert.match(supervisor.setupOf(JSON.stringify(setupOf({ secrets: { PATH: "/tmp" } }))) as string, /not a name a secret may take/);
  assert.equal(typeof supervisor.setupOf("not json"), "string");
});

test("a setup the supervisor cannot take is answered setup-failed with why, and the supervisor ends", BOUNDED, async () => {
  const s = unset();
  guestHelloSchema.parse(JSON.parse(await lineFrom(s.child.stdout!)));
  s.child.stdin!.write(`${JSON.stringify(setupOf({ kind: "deploy" }))}\n`);
  const answer = setupAnswerSchema.parse(JSON.parse(await lineFrom(s.child.stdout!)));
  assert.deepEqual(answer, { type: "setup-failed", why: "The setup's kind is not build or acceptance." });
  assert.equal(await s.exit, 2);

  const long = unset();
  await lineFrom(long.child.stdout!);
  long.child.stdin!.write("x".repeat(GUEST_LINE_MAX + 10));
  assert.match((setupAnswerSchema.parse(JSON.parse(await lineFrom(long.child.stdout!))) as { why: string }).why, /longer than 65536 bytes/);
  assert.equal(await long.exit, 2);

  // A browser that cannot start fails the setup, with its reason scrubbed of the secrets.
  const broken = unset();
  await lineFrom(broken.child.stdout!);
  broken.child.stdin!.write(`${JSON.stringify(setupOf({ browser: true, sites: ["broken.test"], secrets: { DEPLOYER_KEY: KEY } }))}\n`);
  const why = (setupAnswerSchema.parse(JSON.parse(await lineFrom(broken.child.stdout!))) as { why: string }).why;
  assert.equal(why, "The browser could not start: Chromium would not start, [secret:DEPLOYER_KEY] and all");
  assert.equal(await broken.exit, 2);
});

test("hello at 2 is answered at 2, with no browser the wallet is null; hello at 1 is answered at 1 and protocol 2 is refused", BOUNDED, async () => {
  const two = await started();
  assert.deepEqual(two.answer, { type: "setup-ok", wallet: null });
  assert.equal(two.hello.protocol, 2);
  // No browser in this workroom: a browse is not something it takes.
  await assert.rejects(two.room.browse({ action: "look", session: "s" }, 5_000), (e: WorkroomRefused) => e.code === "unsupported");
  await two.room.close();
  assert.equal(await two.exit, 0);

  const one = await started({}, 1);
  await assert.rejects(one.room.spawn("sleep 1"), (e: WorkroomRefused) => e.code === "unsupported");
  await assert.rejects(one.room.archive(1 << 20, () => {}, "evidence"), (e: WorkroomRefused) => e.code === "unsupported");
  assert.equal(text((await one.room.exec("echo one", 5_000)).stdout.head), "one\n");
  await one.room.close();

  // A supervisor started without the runner's setup has no version 2: the desk that asks for it loses the workroom.
  const dir = mkdtempSync(join(tmpdir(), "sa-protocol2-"));
  dirs.push(dir);
  const instance = randomBytes(16).toString("hex");
  const plain = spawn(process.execPath, ["--disable-warning=ExperimentalWarning", SUPERVISOR, "serve", "--instance", instance, "--plain", dir], { stdio: ["pipe", "pipe", "pipe"] });
  children.push(plain);
  const room = connect({ input: plain.stdin, output: plain.stdout }, instance);
  await assert.rejects(room.hello({}, 2), (e: WorkroomLost) => /answered protocol 1 to a hello at 2/.test(e.message));
});

test("commands carry the proxy only with network, and each secret by its name", BOUNDED, async () => {
  const net = await started({ network: true, secrets: { DEPLOYER_KEY: KEY } });
  const env = text((await net.room.exec(`echo "$HTTPS_PROXY|$HTTP_PROXY|$http_proxy|$NO_PROXY|$NODE_USE_ENV_PROXY"; printf '%s' "$DEPLOYER_KEY" | sha256sum 2>/dev/null || printf '%s' "$DEPLOYER_KEY" | shasum -a 256`, 5_000)).stdout.head).split("\n");
  assert.equal(env[0], "http://127.0.0.1:3128|http://127.0.0.1:3128|http://127.0.0.1:3128|localhost,127.0.0.1|1");
  assert.equal(env[1]!.split(" ")[0], sha(Buffer.from(KEY)), "the command has the value itself");
  await net.room.close();
  const off = await started({ network: false });
  assert.equal(text((await off.room.exec("env | grep -ci proxy || true", 5_000)).stdout.head).trim(), "0");
  await off.room.close();
});

test("output is scrubbed before it is counted: the desk's counts match, a value split across frames is caught, other output passes untouched", BOUNDED, async () => {
  const s = await started({ secrets: { DEPLOYER_KEY: KEY, SHORT_ONE: "hunter22" } });
  // Half the key, a pause long enough to make it a frame of its own, then the rest.
  const split = await s.room.exec(`printf '%s' "\${DEPLOYER_KEY:0:30}"; sleep 0.3; printf '%s\\n' "\${DEPLOYER_KEY:30}"; printf 'pw=%s\\n' "$SHORT_ONE" >&2`, 10_000);
  assert.equal(text(split.stdout.head), "[secret:DEPLOYER_KEY]\n");
  assert.equal(text(split.stderr.head), "pw=[secret:SHORT_ONE]\n");
  assert.equal(s.losses.length, 0, "the supervisor's counts are of what it sent");
  const upper = await s.room.exec(`printf '%s' "\${DEPLOYER_KEY#0x}" | tr a-f A-F; echo`, 5_000);
  assert.equal(text(upper.stdout.head), "[secret:DEPLOYER_KEY]\n");
  // Bytes that hold no secret, binary and long, arrive exactly as written.
  const plainBytes = await s.room.exec("head -c 300000 /dev/zero | tr '\\0' 'q'; printf 'end'", 10_000);
  assert.equal(plainBytes.stdout.bytes, 300_003);
  assert.equal(plainBytes.stdout.sha256, sha(Buffer.concat([Buffer.alloc(300_000, "q"), Buffer.from("end")])));
  await s.room.close();
});

test("output hides a password inside a Basic header's base64, and base64 and hex wrapped at any width", BOUNDED, async () => {
  const s = await started({ secrets: { DEPLOYER_KEY: KEY, STAGING_PASSWORD: PASSWORD } });
  const basic = Buffer.from(`tester:${PASSWORD}`).toString("base64");
  const header = await s.room.exec(`printf '> Authorization: Basic %s\\r\\n' "$(printf 'tester:%s' "$STAGING_PASSWORD" | base64)"`, 5_000);
  assert.match(text(header.stdout.head), /^> Authorization: Basic [A-Za-z0-9+/]{1,10}\[secret:STAGING_PASSWORD\][A-Za-z0-9+/]?=*\r\n$/);
  assert.ok(!text(header.stdout.head).includes(basic.slice(10, 36)));
  // The key in base64 folded at an odd width, and its spelling in hex as `xxd -p` writes it, 60 to a line.
  const wrapped = await s.room.exec(`printf '%s' "$DEPLOYER_KEY" | base64 | tr -d '\\n' | fold -w 33; echo; printf '%s' "$DEPLOYER_KEY" | od -An -tx1 | tr -d ' \\n' | fold -w 60; echo`, 5_000);
  assert.equal(text(wrapped.stdout.head), "[secret:DEPLOYER_KEY]\n[secret:DEPLOYER_KEY]\n");
  assert.equal(s.losses.length, 0);
  await s.room.close();
});

test("background commands: numbered, logged to /work/.bg, left alone by a command's kill, capped at four, killed at close", BOUNDED, async () => {
  const s = await started({ secrets: { DEPLOYER_KEY: KEY } });
  const first = await s.room.spawn("echo up; echo $DEPLOYER_KEY; exec sleep 60");
  assert.equal(first.n, 1);
  await s.room.exec("sleep 30 & sleep 0.2", 5_000);
  assert.doesNotThrow(() => process.kill(first.pid, 0), "alive after a command's kill");
  const log = readFileSync(join(s.dir, "work", ".bg", "1.log"), "utf8");
  assert.equal(log.split("\n")[0], "up");
  assert.equal(log.split("\n")[1], KEY, "the log is the workroom's own file: the agent reads it through a command, which is scrubbed");
  assert.equal(text((await s.room.exec("sed -n 2p .bg/1.log", 5_000)).stdout.head), "[secret:DEPLOYER_KEY]\n");
  for (const n of [2, 3, 4]) assert.equal((await s.room.spawn("exec sleep 60")).n, n);
  await assert.rejects(s.room.spawn("sleep 1"), (e: WorkroomRefused) => e.code === "limit");
  assert.equal(s.room.lost, null);
  await s.room.close();
  assert.equal(await s.exit, 0);
  let alive = true;
  for (let i = 0; i < 40 && alive; i++) {
    await new Promise((resolve) => setTimeout(resolve, 50));
    alive = (() => {
      try {
        return process.kill(first.pid, 0);
      } catch {
        return false;
      }
    })();
  }
  assert.equal(alive, false, "killed with the workroom");
});

test("a background command that finished leaves room for another, and one that cannot start says why in its log", BOUNDED, async () => {
  const s = await started();
  for (let i = 0; i < 4; i++) await s.room.spawn("true");
  await new Promise((resolve) => setTimeout(resolve, 300));
  const nul = await s.room.spawn("echo a\u0000b");
  assert.equal(nul.n, 5);
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.equal(text((await s.room.exec("cat .bg/5.log", 5_000)).stdout.head), "The command holds a NUL byte, which bash cannot take.\n");
  await s.room.close();
});

test("archives: a delivered file holding a secret is withheld and counted, and the evidence folder is archived the same way", BOUNDED, async () => {
  const s = await started({ secrets: { DEPLOYER_KEY: KEY, STAGING_PASSWORD: PASSWORD } });
  await s.room.exec(`mkdir -p out && echo "$DEPLOYER_KEY" > out/key.txt && python3 -c 'import base64, os; print(base64.b64encode(bytes.fromhex(os.environ["DEPLOYER_KEY"][2:])).decode())' > out/b64.txt && echo fine > out/ok.txt`, 5_000);
  const chunks: Buffer[] = [];
  const out = await s.room.archive(1 << 20, (chunk) => void chunks.push(Buffer.from(chunk)));
  assert.equal(out.withheld, 2);
  assert.equal(out.entries, 1);
  assert.ok(!Buffer.concat(chunks).includes(Buffer.from(KEY.slice(2))));
  // A request with a Basic header and the key's hex as `xxd -p` writes it are withheld too.
  await s.room.exec(`rm out/*; printf 'Authorization: Basic %s\\r\\n' "$(printf 'tester:%s' "$STAGING_PASSWORD" | base64)" > out/request.txt; printf '%s' "$DEPLOYER_KEY" | od -An -tx1 | tr -d ' \\n' | fold -w 60 > out/key.hex; echo fine > out/ok.txt`, 5_000);
  const encoded = await s.room.archive(1 << 20, () => {});
  assert.deepEqual([encoded.withheld, encoded.entries], [2, 1]);
  // A name is delivered too: a file or folder named for a secret is withheld with what it holds.
  await s.room.exec(`rm -r out/*; touch "out/$DEPLOYER_KEY"; mkdir "out/$(printf '%s' "$STAGING_PASSWORD" | base64)"; echo fine > "out/$(printf '%s' "$STAGING_PASSWORD" | base64)/inside.txt"; echo fine > out/ok.txt`, 5_000);
  const named: Buffer[] = [];
  const byName = await s.room.archive(1 << 20, (chunk) => void named.push(Buffer.from(chunk)));
  assert.deepEqual([byName.withheld, byName.entries], [2, 1]);
  assert.ok(!Buffer.concat(named).includes(Buffer.from(KEY.slice(2))));
  mkdirSync(join(s.dir, "evidence"), { recursive: true });
  writeFileSync(join(s.dir, "evidence", "home-001.png"), "png");
  writeFileSync(join(s.dir, "evidence", "browser.jsonl"), `{"leaked":"${KEY}"}\n`);
  const evidence: Buffer[] = [];
  const archived = await s.room.archive(1 << 20, (chunk) => void evidence.push(Buffer.from(chunk)), "evidence");
  assert.deepEqual([archived.entries, archived.withheld, archived.sent], [1, 1, true]);
  assert.ok(Buffer.concat(evidence).includes(Buffer.from("home-001.png")));
  await s.room.close();
});

test("browse: the action goes to the browser service and its result comes back scrubbed and within its limit", BOUNDED, async () => {
  const s = await started({ browser: true, sites: ["app.shipped.test"], secrets: { DEPLOYER_KEY: KEY } });
  assert.deepEqual(s.answer, { type: "setup-ok", wallet: "0x00000000000000000000000000000000000000aa" });
  const echoed = await s.room.browse({ action: "goto", session: "s", url: "http://app.shipped.test/" }, 10_000);
  assert.equal(JSON.parse(echoed.snapshot as string).url, "http://app.shipped.test/");
  const looked = await s.room.browse({ action: "look", session: "s" }, 10_000);
  assert.equal(looked.snapshot, "the page shows [secret:DEPLOYER_KEY]");
  const big = await s.room.browse({ action: "scroll", session: "s", to: "bottom" }, 10_000);
  assert.ok(JSON.stringify(big).length <= BROWSED_MAX);
  assert.deepEqual(big.console, [{ level: "error", text: "kept" }]);
  const late = browserResultSchema.parse(await s.room.browse({ action: "wait", session: "s", seconds: 1 }, 1_000));
  assert.equal(late.error?.code, "timeout");
  const fault = browserResultSchema.parse(await s.room.browse({ action: "press", session: "s", key: "a" }, 5_000));
  assert.deepEqual(fault.error, { code: "browser_failed", message: "The browser failed on that action." });
  const crash = browserResultSchema.parse(await s.room.browse({ action: "back", session: "s" }, 5_000));
  assert.equal(crash.error?.code, "browser_failed");
  const after = browserResultSchema.parse(await s.room.browse({ action: "look", session: "s" }, 5_000));
  assert.match(after.error?.message ?? "", /stopped working/);
  assert.equal(s.room.lost, null, "a browser that fails leaves the workroom");
  await s.room.close();
  assert.equal(await s.exit, 0);
});

test("browse: a password inside a Basic header's base64 is hidden in the result", BOUNDED, async () => {
  const s = await started({ browser: true, sites: ["app.shipped.test"], secrets: { STAGING_PASSWORD: PASSWORD } });
  const basic = Buffer.from(`tester:${PASSWORD}`).toString("base64");
  const echoed = await s.room.browse({ action: "goto", session: "s", url: `http://app.shipped.test/?auth=${basic}` }, 10_000);
  const url = JSON.parse(echoed.snapshot as string).url as string;
  assert.match(url, /^http:\/\/app\.shipped\.test\/\?auth=[A-Za-z0-9+/]{1,10}\[secret:STAGING_PASSWORD\][A-Za-z0-9+/]?=*$/);
  await s.room.close();
});
