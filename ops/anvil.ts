import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { connect } from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";
import { scrub } from "../src/log.ts";

/**
 * The anvil the fork scripts start: ANVIL_BIN, or the stable one foundryup installs. The scripts print `line`, since
 * forks of Robinhood Chain are tested on anvil 1.5.1 and the default is easy to miss.
 */
export function anvilBin(env: NodeJS.ProcessEnv = process.env, home = homedir()): { path: string; line: string } {
  const path = env.ANVIL_BIN || join(home, ".foundry/versions/stable/anvil");
  const source = env.ANVIL_BIN ? "from ANVIL_BIN" : "the default while ANVIL_BIN is not set";
  const run = spawnSync(path, ["--version"], { encoding: "utf8" });
  if (run.error || run.status !== 0) throw new Error(`No anvil runs at ${path} (${source}). Set ANVIL_BIN to an anvil binary; 1.5.1 is the version tested.`);
  const version = /Version:\s*(\S+)/.exec(run.stdout)?.[1] ?? run.stdout.split("\n")[0]!.trim();
  return { path, line: `anvil ${version} at ${path} (${source})` };
}

/** How long the fork has to start before a script gives up on the RPC it forks. */
const FORK_START_SECONDS = 60;

const AGAIN = "Try again, or set FORK_RPC_URL to another Robinhood Chain mainnet RPC endpoint.";

/** What anvil passes on when its RPC no longer serves the state of the block the fork started from. */
const STALE = /historical state \S* ?is not available|missing trie node/i;

/** The fork did not start: the message is the one line a script prints. */
class ForkError extends Error {}

/**
 * One line for what anvil passes on when the fork's RPC is the trouble, as it writes it on exit or in a read's error:
 * a refusal (a challenge page or any other answer that is not JSON-RPC), no connection, or state the RPC no longer
 * serves. Never the body of the answer, nor the URL anvil quotes with it: that can carry a key. Null for anything else.
 */
export function forkTrouble(text: string): string | null {
  if (STALE.test(text)) return "The fork has gone stale: its RPC no longer serves the state of the block it was forked from, so the fork cannot read anything it has not read already, and new jobs fail to open. Start it again to fork from the latest block, or set FORK_RPC_URL to an archive endpoint.";
  const status = /HTTP error (\d{3}) with body/.exec(text)?.[1];
  if (status) return `The fork's RPC refused a request with HTTP ${status} instead of a JSON-RPC answer. ${AGAIN}`;
  if (/error sending request/.test(text)) return `The fork's RPC could not be reached. ${AGAIN}`;
  return null;
}

/** Whether something already takes connections on 127.0.0.1 at `port`, where the scripts' requests would reach it. */
function taken(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect(port, "127.0.0.1");
    socket.once("connect", () => {
      socket.destroy();
      resolve(true);
    });
    socket.once("error", () => resolve(false));
  });
}

/** Stops a fork script before it starts anything on a port another program holds. */
export async function portFree(port: number, what: "fork" | "desk"): Promise<void> {
  if (await taken(port)) throw new ForkError(`Port ${port} is in use by another program, so the ${what} cannot start on it. Set FORK_PORT to a free port: the fork takes that port and the desk the next one.`);
}

/**
 * Ends this script through its exit handlers, which stop the fork and the desk, when the terminal closes or the
 * process that started it goes away, as `npm run` does when it is killed.
 */
export function exitWithParent(every = 1_000) {
  const parent = process.ppid;
  process.once("SIGHUP", () => process.exit(129));
  setInterval(() => {
    if (process.ppid !== parent) process.exit(129);
  }, every).unref();
}

/**
 * Starts anvil on a fork of `upstream` and resolves once it serves on `port`. When the port is taken, or the RPC refuses
 * or does not answer, it rejects with one line, within `seconds` for the RPC, and leaves no anvil running.
 */
export async function startFork(bin: string, upstream: string, port: number, { seconds = FORK_START_SECONDS } = {}): Promise<ChildProcess> {
  await portFree(port, "fork");
  const anvil = spawn(bin, ["--fork-url", upstream, "--port", String(port), "--chain-id", "4663", "--retries", "20", "--timeout", "60000", "--auto-impersonate", "--silent"], { stdio: ["ignore", "pipe", "pipe"] });
  let output = "";
  let closed = false;
  for (const stream of [anvil.stdout, anvil.stderr]) stream.on("data", (chunk) => (output += chunk));
  anvil.once("close", () => (closed = true));
  const end = Date.now() + seconds * 1000;
  for (;;) {
    if (closed) {
      const said = output.split("\n").map((line) => line.trim().replace(/^- (Error #\d+: )?/, "")).filter((line) => line && line !== "Context:").join("; ");
      throw new ForkError(forkTrouble(output) ?? `anvil stopped before the fork started: ${scrub(said).slice(0, 300)}`);
    }
    const serving = await fetch(`http://127.0.0.1:${port}`, { method: "POST", headers: { "content-type": "application/json" }, body: '{"jsonrpc":"2.0","id":1,"method":"eth_chainId","params":[]}', signal: AbortSignal.timeout(2_000) }).then((res) => res.ok, () => false);
    if (serving && !closed) return anvil;
    if (Date.now() > end) {
      anvil.kill("SIGKILL");
      throw new ForkError(`The fork's RPC did not answer within ${seconds} s. ${AGAIN}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
}

/**
 * Asks the fork every `seconds` for the balance of an address nobody has used, which it has to read from its RPC, and
 * calls `stale` with the answer, once, when the RPC no longer serves the fork's block. A public endpoint keeps a
 * block's state for a few thousand blocks, about ten minutes on Robinhood Chain, so this says so before a hire fails on it.
 */
export function watchFork(port: number, stale: (answer: string) => void, { seconds = 30 } = {}): () => void {
  const timer = setInterval(async () => {
    const address = `0x${randomBytes(20).toString("hex")}`;
    const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_getBalance", params: [address, "latest"] });
    const answer = await fetch(`http://127.0.0.1:${port}`, { method: "POST", headers: { "content-type": "application/json" }, body, signal: AbortSignal.timeout(20_000) }).then((res) => res.text(), () => "");
    if (!STALE.test(answer)) return;
    clearInterval(timer);
    stale(answer);
  }, seconds * 1000);
  timer.unref();
  return () => clearInterval(timer);
}

/** A fork script's uncaughtException handler: one line when the fork or its RPC is the trouble, the error otherwise. */
export function forkFailed(error: Error): never {
  console.error(error instanceof ForkError ? error.message : (forkTrouble(String(error)) ?? error));
  process.exit(1);
}
