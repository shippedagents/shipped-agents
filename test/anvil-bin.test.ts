import { after, test } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RPC_URLS } from "@shippedcalls/sdk";
import { createPublicClient, createTestClient, http } from "viem";
import { USDG } from "../src/chain.ts";
import { anvilBin, forkEndpoints, forkPatience, startFork, usdgFromWhale } from "../ops/anvil.ts";
import { freeForkPort, freePort, inStep, tool } from "./anvil.ts";

const dir = mkdtempSync(join(tmpdir(), "sa-anvil-"));
after(() => rmSync(dir, { recursive: true, force: true }));

const fake = (path: string, version: string) => {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, `#!/bin/sh\necho "anvil Version: ${version}"\necho "Commit SHA: 0000"\n`);
  chmodSync(path, 0o755);
  return path;
};

test("the fork scripts say which anvil they start, and where its path came from", () => {
  const named = fake(join(dir, "bin", "anvil"), "1.8.1-stable");
  assert.deepEqual(anvilBin({ ANVIL_BIN: named }, dir), { path: named, line: `anvil 1.8.1-stable at ${named} (from ANVIL_BIN)` });
  const stable = fake(join(dir, ".foundry", "versions", "stable", "anvil"), "1.5.1-stable");
  assert.deepEqual(anvilBin({}, dir), { path: stable, line: `anvil 1.5.1-stable at ${stable} (the default while ANVIL_BIN is not set)` });
  assert.throws(() => anvilBin({ ANVIL_BIN: join(dir, "missing") }, dir), { message: `No anvil runs at ${join(dir, "missing")} (from ANVIL_BIN). Set ANVIL_BIN to an anvil binary; 1.5.1 is the version tested, and the development desk tutorial downloads it.` });
});

const CHALLENGE = '<!DOCTYPE html><html lang="en-US"><head><title>Just a moment...</title></head><body><div id="challenge-error-text">Enable JavaScript and cookies to continue</div></body></html>';
const REFUSED = "The fork's RPC refused a request with HTTP 403 instead of a JSON-RPC answer. Try again, or set FORK_RPC_URL to another Robinhood Chain mainnet RPC endpoint.";

/** An RPC behind a challenge page, as the public endpoint sometimes is, or one that takes requests and never answers. */
async function upstream(answer: boolean) {
  const server: Server = createServer((_req, res) => void (answer && res.writeHead(403, { "content-type": "text/html; charset=UTF-8" }).end(CHALLENGE)));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const close = () => {
    server.closeAllConnections();
    server.close();
  };
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1/secret-key`, close };
}

const answers = (port: number) => fetch(`http://127.0.0.1:${port}`, { method: "POST", headers: { "content-type": "application/json" }, body: '{"jsonrpc":"2.0","id":1,"method":"eth_chainId","params":[]}' }).then(() => true, () => false);

test("the ANVIL_BIN setting names every script that starts its anvil", () => {
  const example = readFileSync(join(import.meta.dirname, "..", ".env.example"), "utf8");
  const described = /((?:^# (?![A-Z0-9_]+=).*\n)+)# ANVIL_BIN=/m.exec(example)![1]!.replace(/^# /gm, "").replace(/\s+/g, " ");
  for (const script of ["npm run rehearse:fork", "npm run desk:scripted", "ops/smoke-desk.ts"]) assert.ok(described.includes(script), script);
});

test("a fork whose RPC refuses, cannot be reached or does not answer stops with one line, and no anvil is left", async (t) => {
  const refusing = await upstream(true);
  const silent = await upstream(false);
  t.after(() => [refusing, silent].forEach((s) => s.close()));
  const port = await freePort();

  await assert.rejects(startFork(tool("anvil"), refusing.url, port), { message: REFUSED });
  await assert.rejects(startFork(tool("anvil"), "http://127.0.0.1:1/v1/secret-key", port), { message: "The fork's RPC could not be reached. Try again, or set FORK_RPC_URL to another Robinhood Chain mainnet RPC endpoint." }, "anvil quotes the URL here, and the line leaves it out");
  const at = Date.now();
  await assert.rejects(startFork(tool("anvil"), silent.url, port, { seconds: 2 }), { message: "The fork's RPC did not answer within 2 s. Try again, or set FORK_RPC_URL to another Robinhood Chain mainnet RPC endpoint." });
  assert.ok(Date.now() - at < 5_000, `stopped after ${Date.now() - at} ms`);
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.equal(await answers(port), false, "the anvil it started is gone");
});

test("a fork turned away by one endpoint starts from the next", async (t) => {
  const refusing = await upstream(true);
  const upstreamPort = await freePort();
  const upstreamNode = spawn(tool("anvil"), ["--port", String(upstreamPort), "--silent"], { stdio: "ignore" });
  t.after(() => {
    refusing.close();
    upstreamNode.kill("SIGKILL");
  });
  for (let i = 0; !(await answers(upstreamPort)); i++) {
    assert.ok(i < 100, "the upstream anvil started");
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  const port = await freePort();
  const said: string[] = [];
  const fork = await startFork(tool("anvil"), [refusing.url, `http://127.0.0.1:${upstreamPort}`], port, { say: (line) => said.push(line) });
  t.after(() => fork.kill("SIGKILL"));
  assert.equal(await answers(port), true);
  assert.deepEqual(said, [], "no wait while another endpoint serves");
});

test("when every endpoint turns it away, the fork waits longer each time, then stops with one line naming each", async (t) => {
  const refusing = await upstream(true);
  t.after(() => refusing.close());
  const port = await freePort();
  const said: string[] = [];
  const at = Date.now();
  await assert.rejects(startFork(tool("anvil"), [refusing.url, "http://127.0.0.1:1/v1/secret-key"], port, { patience: 2, firstWait: 1, say: (line) => said.push(line) }), {
    message: "Every Robinhood Chain RPC endpoint tried turned this machine away (endpoint 1: HTTP 403; endpoint 2: no connection), so the fork did not start and nothing else ran. Try again later, or set FORK_RPC_URL to an endpoint that serves this machine.",
  });
  assert.deepEqual(said, ["- every RPC endpoint turned the fork away (endpoint 1: HTTP 403; endpoint 2: no connection); trying again in 1 s"], "one wait of 1 s fits in 2 s of patience, the next of 2 s does not");
  assert.ok(Date.now() - at < 10_000);
  assert.equal(await answers(port), false, "no anvil is left");
  assert.deepEqual(forkEndpoints({}), [...RPC_URLS], "with FORK_RPC_URL unset, the SDK's public endpoints");
  assert.deepEqual(forkEndpoints({ FORK_RPC_URL: " https://a.example/key , https://b.example " }), ["https://a.example/key", "https://b.example"]);
  assert.deepEqual([forkPatience({}), forkPatience({ FORK_RETRY_SECONDS: "0" })], [480, 0]);
  assert.throws(() => forkPatience({ FORK_RETRY_SECONDS: "soon" }), { message: "FORK_RETRY_SECONDS is a whole number of seconds, 0 to try each endpoint once." });
});

test("desk:scripted, the smoke desk and the rehearsal print that one line, never the page, and exit 1", async (t) => {
  const refusing = await upstream(true);
  t.after(() => refusing.close());
  for (const script of ["scripted-desk.ts", "smoke-desk.ts", "rehearse-fork.ts"]) {
    // FORK_PORT and the ports after it: each script checks the desk's port, the next one, before it starts anything.
    const port = await freeForkPort();
    const child = spawn(process.execPath, ["--disable-warning=ExperimentalWarning", join(import.meta.dirname, "..", "ops", script)], { env: { PATH: process.env.PATH, HOME: dir, FORK_RPC_URL: refusing.url, FORK_PORT: String(port), FORK_RETRY_SECONDS: "0", ANVIL_BIN: tool("anvil") }, stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    let err = "";
    child.stdout.on("data", (chunk) => (out += chunk));
    child.stderr.on("data", (chunk) => (err += chunk));
    const code = await new Promise<number | null>((resolve) => child.once("exit", resolve));
    assert.equal(code, 1, `${script}:\n${out}${err}`);
    assert.equal(err, `${REFUSED}\n`, script);
    assert.match(out, /^- anvil \S+ at .* \(from ANVIL_BIN\)\n$/, script);
    assert.doesNotMatch(out + err, /<|secret-key/, script);
  }
});

test("npm run rehearse:fork and the CI retry run a fork the endpoints refuse once more, then stop and say why", async (t) => {
  const refusing = await upstream(true);
  t.after(() => refusing.close());
  const run = async (args: string[]) => {
    const env = { PATH: process.env.PATH, HOME: dir, FORK_RPC_URL: refusing.url, FORK_PORT: String(await freeForkPort()), FORK_RETRY_SECONDS: "0", ANVIL_BIN: tool("anvil") };
    const child = spawn(process.execPath, ["--disable-warning=ExperimentalWarning", ...args], { cwd: join(import.meta.dirname, ".."), env, stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    let err = "";
    child.stdout.on("data", (chunk) => (out += chunk));
    child.stderr.on("data", (chunk) => (err += chunk));
    const code = await new Promise<number | null>((resolve) => child.once("exit", resolve));
    return { code, out, err };
  };
  const results = join(dir, "groups.json");
  const groups = await run(["ops/rehearse-groups.ts", "--out", results]);
  assert.equal(groups.code, 1, groups.out + groups.err);
  assert.equal(groups.err, `${REFUSED}\n${REFUSED}\n`, "the first group ran twice, each time on a fork of its own");
  assert.ok(groups.out.includes(`# Group 1 failed on fork trouble, so it runs once more on a fresh fork: ${REFUSED}`), groups.out);
  assert.ok(groups.out.includes("the run stopped at group 1."), groups.out);
  assert.ok(groups.out.includes(`Retried: group 1 (crash-mid-payment, rotation-on-base, invite-only) ran twice: ${REFUSED}`), groups.out);
  assert.doesNotMatch(groups.out, /# Group 2 /, "no group runs after one that failed twice");
  const written = JSON.parse(readFileSync(results, "utf8")) as { groups: { runs: number; retried: string }[]; results: unknown[] };
  assert.deepEqual([written.groups.map((g) => [g.runs, g.retried]), written.results], [[[2, REFUSED]], []]);

  const smoke = await run(["ops/fork-retry.ts", process.execPath, "--disable-warning=ExperimentalWarning", "ops/smoke-desk.ts"]);
  assert.equal(smoke.code, 1, smoke.out + smoke.err);
  assert.equal(smoke.err, `${REFUSED}\n${REFUSED}\n`, "the smoke desk ran twice");
  assert.ok(smoke.out.includes(`failed on fork trouble, so it runs once more on a fresh fork: ${REFUSED}`), smoke.out);

  const broken = await run(["ops/fork-retry.ts", process.execPath, "-e", "console.error('AssertionError [ERR_ASSERTION]: the till held the price'); process.exit(1)"]);
  assert.deepEqual([broken.code, broken.err, broken.out], [1, "AssertionError [ERR_ASSERTION]: the till held the price\n", ""], "any other failure is not run again");
});

/** Two free ports in a row, the second held by an HTTP server that answers 404 to everything, as another app would. */
async function heldDeskPort() {
  for (;;) {
    const port = await freePort();
    const holder: Server = createServer((_req, res) => void res.writeHead(404).end());
    const held = await new Promise<boolean>((resolve) => {
      holder.once("error", () => resolve(false));
      holder.listen(port + 1, "127.0.0.1", () => resolve(true));
    });
    if (held) return { port, close: () => holder.close() };
  }
}

test("a port another program holds stops each fork script at once, naming FORK_PORT, with nothing started", async (t) => {
  const { port, close } = await heldDeskPort();
  t.after(close);
  await assert.rejects(startFork(tool("anvil"), "http://127.0.0.1:1", port + 1), { message: `Port ${port + 1} is in use by another program, so the fork cannot start on it. Set FORK_PORT to a free port: the fork takes that port and the desk the next one.` });
  for (const script of ["smoke-desk.ts", "scripted-desk.ts", "rehearse-fork.ts"]) {
    const child = spawn(process.execPath, ["--disable-warning=ExperimentalWarning", join(import.meta.dirname, "..", "ops", script)], { env: { PATH: process.env.PATH, HOME: dir, FORK_RPC_URL: "http://127.0.0.1:1", FORK_PORT: String(port), FORK_RETRY_SECONDS: "0", ANVIL_BIN: tool("anvil") }, stdio: ["ignore", "pipe", "pipe"] });
    let err = "";
    child.stderr.on("data", (chunk) => (err += chunk));
    const code = await new Promise<number | null>((resolve) => child.once("exit", resolve));
    assert.equal(code, 1, `${script}:\n${err}`);
    assert.equal(err, `Port ${port + 1} is in use by another program, so the desk cannot start on it. Set FORK_PORT to a free port: the fork takes that port and the desk the next one.\n`, script);
    assert.equal(await answers(port), false, `${script} started no fork`);
  }
});

test("killing the process that started the smoke desk, as killing npm does, stops its fork and the script", async (t) => {
  const upstreamPort = await freePort();
  const upstream = spawn(tool("anvil"), ["--port", String(upstreamPort), "--silent"], { stdio: "ignore" });
  t.after(() => upstream.kill("SIGKILL"));
  for (let i = 0; !(await answers(upstreamPort)); i++) {
    assert.ok(i < 100, "the upstream anvil started");
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  const port = await freeForkPort();
  const script = join(import.meta.dirname, "..", "ops", "smoke-desk.ts");
  const parent = spawn("/bin/sh", ["-c", `"${process.execPath}" --disable-warning=ExperimentalWarning "${script}" & echo $! ; wait`], { env: { PATH: process.env.PATH, HOME: dir, FORK_RPC_URL: `http://127.0.0.1:${upstreamPort}`, FORK_PORT: String(port), FORK_RETRY_SECONDS: "0", ANVIL_BIN: tool("anvil") }, stdio: ["ignore", "pipe", "ignore"] });
  const pid = Number(await new Promise<string>((resolve) => parent.stdout.once("data", (chunk) => resolve(String(chunk)))));
  const alive = (id: number) => {
    try {
      process.kill(id, 0);
      return true;
    } catch {
      return false;
    }
  };
  t.after(() => alive(pid) && process.kill(pid, "SIGKILL"));
  for (let i = 0; !(await answers(port)); i++) {
    assert.ok(i < 200, "the smoke desk's fork started");
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  parent.kill("SIGKILL");
  for (let i = 0; alive(pid) || (await answers(port)); i++) {
    assert.ok(i < 50, "the script and its fork stopped within five seconds of its parent");
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
});

test("a fork script with no anvil at ANVIL_BIN stops with that one line, not a stack", () => {
  const missing = join(tmpdir(), "no-anvil-here", "anvil");
  for (const script of ["ops/smoke-desk.ts", "ops/scripted-desk.ts", "ops/rehearse-fork.ts"]) {
    const run = spawnSync(process.execPath, ["--disable-warning=ExperimentalWarning", script], { cwd: join(import.meta.dirname, ".."), env: { ...process.env, ANVIL_BIN: missing, FORK_PORT: "8991" }, encoding: "utf8", timeout: 60_000 });
    assert.equal(run.status, 1, script);
    assert.equal(run.stderr.trim(), `No anvil runs at ${missing} (from ANVIL_BIN). Set ANVIL_BIN to an anvil binary; 1.5.1 is the version tested, and the development desk tutorial downloads it.`, script);
  }
});

test("a second stop signal ends a fork script with its exit handlers run, so no fork or data folder is left behind", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sa-signal-"));
  const marker = join(dir, "cleaned");
  const script = join(dir, "script.ts");
  writeFileSync(
    script,
    `import { writeFileSync } from "node:fs";
import { exitOnSecondSignal } from ${JSON.stringify(join(import.meta.dirname, "..", "ops", "anvil.ts"))};
exitOnSecondSignal();
process.on("exit", () => writeFileSync(${JSON.stringify(marker)}, "cleaned"));
// The desk's own handler: a shutdown that takes its time.
process.once("SIGTERM", () => setTimeout(() => process.exit(0), 30_000));
console.log("ready");
setInterval(() => {}, 1_000);
`,
  );
  try {
    const child = spawn(process.execPath, ["--disable-warning=ExperimentalWarning", script], { stdio: ["ignore", "pipe", "ignore"] });
    await new Promise((resolve) => child.stdout!.once("data", resolve));
    const exited = new Promise((resolve) => child.once("exit", resolve));
    child.kill("SIGTERM");
    await new Promise((resolve) => setTimeout(resolve, 300));
    child.kill("SIGTERM");
    await exited;
    assert.equal(readFileSync(marker, "utf8"), "cleaned", "the exit handlers ran");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the fork scripts send the whale's USDG with the gas estimated first, so a transfer that cannot go through says why", async (t) => {
  // A plain anvil with Robinhood Chain's block gas limit, and at USDG's address code that reverts every call, then code
  // that answers every call with true.
  const port = await freePort();
  const node = spawn(tool("anvil"), ["--port", String(port), "--gas-limit", String(2n ** 50n), "--auto-impersonate", "--silent"], { stdio: "ignore" });
  t.after(() => node.kill("SIGTERM"));
  const url = `http://127.0.0.1:${port}`;
  const reads = createPublicClient({ transport: http(url) });
  for (let i = 0; !(await reads.getChainId().then(() => true, () => false)); i++) {
    if (i > 100) assert.fail("anvil did not start");
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  const anvil = createTestClient({ mode: "anvil", transport: http(url) });
  const to = "0x00000000000000000000000000000000000000a1";

  await anvil.setCode({ address: USDG, bytecode: "0x60006000fd" });
  await assert.rejects(usdgFromWhale(url, to, 1_000_000n), (error: Error) => {
    assert.match(error.message, /reverted/);
    assert.doesNotMatch(error.message, /exceeds the balance/, "not anvil's insufficient funds at the block's gas limit");
    return true;
  });

  await anvil.setCode({ address: USDG, bytecode: "0x600160005260206000f3" });
  await usdgFromWhale(url, to, 1_000_000n);
  const [sent] = (await reads.getBlock({ includeTransactions: true })).transactions;
  assert.ok(sent && sent.gas < 100_000n, "sent with its estimate, not the block's gas limit");
});

test("a test world's chain keeps this machine's clock when anvil starts a second behind it", async (t) => {
  // A genesis time a second back leaves anvil where a second turning while it starts does: its offset from the wall
  // clock is -1, and every block runs a second behind.
  const port = await freePort();
  const node = spawn(tool("anvil"), ["--port", String(port), "--timestamp", String(Math.floor(Date.now() / 1000) - 1), "--silent"], { stdio: "ignore" });
  t.after(() => node.kill("SIGTERM"));
  const url = `http://127.0.0.1:${port}`;
  const reads = createPublicClient({ transport: http(url) });
  for (let i = 0; !(await reads.getChainId().then(() => true, () => false)); i++) {
    if (i > 100) assert.fail("anvil did not start");
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  const anvil = createTestClient({ mode: "anvil", transport: http(url) });
  const offset = () => anvil.increaseTime({ seconds: 0 }).then(Number);
  assert.ok((await offset()) < 0, "the chain starts behind");

  await inStep(url);
  assert.equal(await offset(), 0);
  const at = Math.floor(Date.now() / 1000);
  await anvil.mine({ blocks: 1 });
  assert.ok(Number((await reads.getBlock()).timestamp) >= at, "the next block is on this machine's clock");
});
