import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { connect } from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";
import { RPC_URLS } from "@shippedcalls/sdk";
import { createPublicClient, createTestClient, createWalletClient, erc20Abi, http, parseEther, type Address } from "viem";
import { USDG } from "../src/chain.ts";
import { scrub } from "../src/log.ts";

/**
 * The anvil the fork scripts start: ANVIL_BIN, or the stable one foundryup installs. The scripts print `line`, since
 * forks of Robinhood Chain are tested on anvil 1.5.1 and the default is easy to miss.
 */
export function anvilBin(env: NodeJS.ProcessEnv = process.env, home = homedir()): { path: string; line: string } {
  const path = env.ANVIL_BIN || join(home, ".foundry/versions/stable/anvil");
  const source = env.ANVIL_BIN ? "from ANVIL_BIN" : "the default while ANVIL_BIN is not set";
  const run = spawnSync(path, ["--version"], { encoding: "utf8" });
  if (run.error || run.status !== 0) throw new ForkError(`No anvil runs at ${path} (${source}). Set ANVIL_BIN to an anvil binary; 1.5.1 is the version tested, and the development desk tutorial downloads it.`);
  const version = /Version:\s*(\S+)/.exec(run.stdout)?.[1] ?? run.stdout.split("\n")[0]!.trim();
  return { path, line: `anvil ${version} at ${path} (${source})` };
}

/** How long the fork has to start before a script gives up on the RPC it forks. */
const FORK_START_SECONDS = 60;

const AGAIN = "Try again, or set FORK_RPC_URL to another Robinhood Chain mainnet RPC endpoint.";

/** What anvil passes on when its RPC no longer serves the state of the block the fork started from. */
const STALE = /historical state \S* ?is not available|missing trie node/i;
const LOCAL_TIMEOUT = /The request took too long to respond\.[\s\S]{0,40}URL: http:\/\/(127\.0\.0\.1|localhost)/;
/** What anvil passes on, often as a revert reason, when its RPC failed a read of state the fork had not read yet. */
const FETCH_FAILED = /failed to get (account|storage) for 0x/;
/** What Shipped's SDK says when no endpoint it was given answered; the fork scripts point it at the fork. */
const SDK_UNANSWERED = /Robinhood Chain did not answer on any RPC endpoint/;
/**
 * The lines a fork script prints when its fork is the trouble: `ForkError`'s when the fork could not start or its RPC
 * failed it, and `forkTrouble`'s own lines, which a script prints in place of what anvil said.
 */
const FORK_STOPPED = /Every Robinhood Chain RPC endpoint tried turned this machine away|anvil stopped before the fork started|The fork's RPC did not answer within|The fork has gone stale:|The fork's RPC refused a request with HTTP|The fork's RPC could not be reached\.|A request to the fork did not answer in time|The fork could not fetch state it had not read yet|The fork did not answer a read by Shipped's SDK/;

/** The fork did not start: the message is the one line a script prints. `reason` is set when the RPC turned it away. */
class ForkError extends Error {
  readonly reason: string | null;
  constructor(message: string, reason: string | null = null) {
    super(message);
    this.reason = reason;
  }
}

/**
 * The RPC endpoints a fork starts from, tried in order: FORK_RPC_URL's, comma-separated, or the SDK's public Robinhood
 * Chain endpoints when it is not set.
 */
export function forkEndpoints(env: NodeJS.ProcessEnv = process.env): string[] {
  const named = (env.FORK_RPC_URL ?? "").split(",").map((url) => url.trim()).filter(Boolean);
  return named.length ? named : [...RPC_URLS];
}

/**
 * How long, in seconds, the fork scripts keep trying when every endpoint turns them away: FORK_RETRY_SECONDS, 480 by
 * default. A public endpoint that refuses one machine, as a rate limit does, usually serves it again within minutes.
 */
export function forkPatience(env: NodeJS.ProcessEnv = process.env): number {
  const seconds = Number(env.FORK_RETRY_SECONDS ?? 480);
  if (!Number.isInteger(seconds) || seconds < 0) throw new ForkError("FORK_RETRY_SECONDS is a whole number of seconds, 0 to try each endpoint once.");
  return seconds;
}

/** An endpoint as a line may name it: a public endpoint by its host, any other by its place, since its URL can carry a key. */
const nameOf = (url: string, at: number) => ((RPC_URLS as readonly string[]).includes(url) ? new URL(url).host : `endpoint ${at + 1}`);

/**
 * One line for what anvil passes on when the fork's RPC is the trouble, as it writes it on exit or in a read's error:
 * a refusal (a challenge page or any other answer that is not JSON-RPC), no connection, or state the RPC no longer
 * serves. Never the body of the answer, nor the URL anvil quotes with it: that can carry a key. Null for anything else.
 */
export function forkTrouble(text: string): string | null {
  return troubleOf(text)?.line ?? null;
}

function troubleOf(text: string): { line: string; reason: string } | null {
  if (STALE.test(text)) return { reason: "its state was gone", line: "The fork has gone stale: its RPC no longer serves the state of the block it was forked from, so the fork cannot read anything it has not read already, and new jobs fail to open. Start it again to fork from the latest block, or set FORK_RPC_URL to an archive endpoint." };
  // A request to the fork itself that ran out of time: the fork was waiting on its RPC for state it had not read yet.
  if (LOCAL_TIMEOUT.test(text)) return { reason: "a local request timed out", line: `A request to the fork did not answer in time, while the fork waited on its RPC for state it had not read yet. ${AGAIN}` };
  const status = /HTTP error (\d{3}) with body/.exec(text)?.[1];
  if (status) return { reason: `HTTP ${status}`, line: `The fork's RPC refused a request with HTTP ${status} instead of a JSON-RPC answer. ${AGAIN}` };
  if (/error sending request/.test(text)) return { reason: "no connection", line: `The fork's RPC could not be reached. ${AGAIN}` };
  if (FETCH_FAILED.test(text)) return { reason: "a read it could not fetch", line: `The fork could not fetch state it had not read yet from its RPC. ${AGAIN}` };
  if (SDK_UNANSWERED.test(text)) return { reason: "no answer to the SDK", line: `The fork did not answer a read by Shipped's SDK, while it waited on its RPC. ${AGAIN}` };
  return null;
}

/**
 * The fork trouble in what a fork script printed, as one line: what `forkTrouble` finds, or the line a fork script
 * stopped with when its fork could not start. Null when the output shows none: the script failed for another reason.
 */
export function forkTroubleIn(output: string): string | null {
  const line = output.split("\n").find((l) => FORK_STOPPED.test(l));
  return forkTrouble(output) ?? (line ? line.slice(line.search(FORK_STOPPED)).trim() : null);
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
/**
 * Ends the script on a second stop signal, with its exit handlers run. The first signal is the desk's to shut down on;
 * a second, as when npm and the script are stopped together, would otherwise end the script with its fork running and
 * its data folder, keys included, left in the temporary directory. Before anything else listens, the first one ends it.
 */
export function exitOnSecondSignal() {
  let seen = 0;
  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    process.on(signal, () => {
      seen += 1;
      if (seen > 1 || process.listenerCount(signal) === 1) process.exit(130);
    });
  }
}

export function exitWithParent(every = 1_000) {
  const parent = process.ppid;
  process.once("SIGHUP", () => process.exit(129));
  setInterval(() => {
    if (process.ppid !== parent) process.exit(129);
  }, every).unref();
}

/**
 * Starts anvil on a fork of the first of `upstreams` that serves it, and resolves once it serves on `port`. When every
 * endpoint refuses or does not answer, it tries them all again after `firstWait` seconds, then twice that and so on,
 * saying so through `say` before each wait, until `patience` seconds have passed; each try then has at most what is
 * left, and never less than 10 s. Then, as when the port is taken, it rejects with one line, and leaves no anvil
 * running.
 */
export async function startFork(bin: string, upstreams: string | readonly string[], port: number, { seconds = FORK_START_SECONDS, patience = 0, firstWait = 30, args = [] as readonly string[], say = (line: string) => console.log(line) } = {}): Promise<ChildProcess> {
  await portFree(port, "fork");
  const endpoints = typeof upstreams === "string" ? [upstreams] : upstreams;
  const started = Date.now();
  for (let wait = firstWait; ; wait *= 2) {
    const turnedAway: string[] = [];
    for (const [at, upstream] of endpoints.entries()) {
      // Near the end of the patience a slow endpoint gets less time, so the whole wait stays bounded.
      const left = Math.ceil((started + patience * 1000 - Date.now()) / 1000);
      try {
        return await forkOnce(bin, upstream, port, patience ? Math.max(10, Math.min(seconds, left)) : seconds, args);
      } catch (error) {
        if (!(error instanceof ForkError) || error.reason === null) throw error;
        // One endpoint, tried once: its own line says what it did.
        if (endpoints.length === 1 && patience === 0) throw error;
        turnedAway.push(`${nameOf(upstream, at)}: ${error.reason}`);
      }
    }
    if (Date.now() + wait * 1000 > started + patience * 1000) {
      const minutes = Math.round((Date.now() - started) / 60_000);
      throw new ForkError(`Every Robinhood Chain RPC endpoint tried turned this machine away${minutes ? ` for ${minutes} min` : ""} (${turnedAway.join("; ")}), so the fork did not start and nothing else ran. Try again later, or set FORK_RPC_URL to an endpoint that serves this machine.`);
    }
    say(`- every RPC endpoint turned the fork away (${turnedAway.join("; ")}); trying again in ${wait} s`);
    await new Promise((resolve) => setTimeout(resolve, wait * 1000));
  }
}

/** One try at a fork of `upstream`, rejecting with a reason when the endpoint turned it away. */
async function forkOnce(bin: string, upstream: string, port: number, seconds: number, args: readonly string[]): Promise<ChildProcess> {
  const anvil = spawn(bin, ["--fork-url", upstream, "--port", String(port), "--chain-id", "4663", "--retries", "20", "--timeout", "60000", "--auto-impersonate", "--silent", ...args], { stdio: ["ignore", "pipe", "pipe"] });
  let output = "";
  let closed = false;
  for (const stream of [anvil.stdout, anvil.stderr]) stream.on("data", (chunk) => (output += chunk));
  anvil.once("close", () => (closed = true));
  const end = Date.now() + seconds * 1000;
  for (;;) {
    if (closed) {
      const said = output.split("\n").map((line) => line.trim().replace(/^- (Error #\d+: )?/, "")).filter((line) => line && line !== "Context:").join("; ");
      const trouble = troubleOf(output);
      throw trouble ? new ForkError(trouble.line, trouble.reason) : new ForkError(`anvil stopped before the fork started: ${scrub(said).slice(0, 300)}`);
    }
    const serving = await fetch(`http://127.0.0.1:${port}`, { method: "POST", headers: { "content-type": "application/json" }, body: '{"jsonrpc":"2.0","id":1,"method":"eth_chainId","params":[]}', signal: AbortSignal.timeout(2_000) }).then((res) => res.ok, () => false);
    if (serving && !closed) return anvil;
    if (Date.now() > end) {
      anvil.kill("SIGKILL");
      throw new ForkError(`The fork's RPC did not answer within ${seconds} s. ${AGAIN}`, `no answer within ${seconds} s`);
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
}

/**
 * Asks the fork every `seconds` for the balance of an address nobody has used, which it has to read from its RPC, and
 * calls `stale` with the answer, once, when the RPC no longer serves the fork's block. A public endpoint keeps recent
 * blocks' state only, about ten minutes' worth on Robinhood Chain, so this says so before a hire fails on it.
 */
export function watchFork(port: number, stale: (answer: string) => void, { seconds = 30 } = {}): () => void {
  const timer = setInterval(async () => {
    const answer = await forkStale(port);
    if (!answer) return;
    clearInterval(timer);
    stale(answer);
  }, seconds * 1000);
  timer.unref();
  return () => clearInterval(timer);
}

/**
 * Whether the fork on `port` has gone stale, asked once: the balance of an address it has never read, which it must
 * fetch from its RPC. The RPC's answer when it no longer serves the forked block's state, null otherwise.
 */
export async function forkStale(port: number): Promise<string | null> {
  const address = `0x${randomBytes(20).toString("hex")}`;
  const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_getBalance", params: [address, "latest"] });
  const answer = await fetch(`http://127.0.0.1:${port}`, { method: "POST", headers: { "content-type": "application/json" }, body, signal: AbortSignal.timeout(20_000) }).then((res) => res.text(), () => "");
  return STALE.test(answer) ? answer : null;
}

/** A fork script's uncaughtException handler: one line when the fork or its RPC is the trouble, the error otherwise. */
export function forkFailed(error: Error): never {
  console.error(error instanceof ForkError ? error.message : (forkTrouble(String(error)) ?? error));
  process.exit(1);
}

/** The account the fork scripts take USDG from: it holds plenty on Robinhood Chain, and the forks impersonate it. */
export const USDG_WHALE: Address = "0x8366a39cc670b4001a1121b8f6a443a643e40951";

/**
 * Sends `units` of USDG from the whale to `to` on the fork at `rpc`, and waits until it is mined. The gas is estimated
 * here, not by anvil: anvil sends an impersonated transaction whose estimate failed with the block's gas limit, which on
 * Robinhood Chain is 2^50 and no balance covers, so the estimate's own error, a read the fork's RPC did not answer
 * included, came back as "insufficient funds".
 */
export async function usdgFromWhale(rpc: string, to: Address, units: bigint): Promise<void> {
  const transport = http(rpc, { timeout: 120_000 });
  const reads = createPublicClient({ transport, pollingInterval: 250 });
  await createTestClient({ mode: "anvil", transport }).setBalance({ address: USDG_WHALE, value: parseEther("1") });
  const transfer = { account: USDG_WHALE, address: USDG, abi: erc20Abi, functionName: "transfer", args: [to, units] } as const;
  const gas = await reads.estimateContractGas(transfer);
  const hash = await createWalletClient({ transport }).writeContract({ ...transfer, chain: null, gas });
  const { status } = await reads.waitForTransactionReceipt({ hash });
  if (status !== "success") throw new Error(`The whale's USDG transfer to ${to} reverted in ${hash}.`);
}
