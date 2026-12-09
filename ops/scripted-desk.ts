// A development desk anyone can start: the real entry point (`serveDesk` in src/bin/desk.ts) on an anvil fork of
// Robinhood Chain mainnet, with a script in place of the model and a brief review that applies the rules only
// (ops/scripted.ts). Everything else is the desk's own code: quotes, the till, Shipped's live job registry, seats, the
// public record, the numbers, MCP, A2A and the web app. The startup line, /ready, /v1/config, the web app and the
// record's pages say the desk is scripted.
//
//   npm run desk:scripted [-- --check]
//
// It deploys the Engagement Registry on the fork, plays treasury (sends the desk and its agents what /v1/ops/funding
// lists), funds a client and a reviewer wallet with fresh keys, and writes them with the desk's address and the
// stand-in shop's to ops/out/scripted-desk.env. The desk's own pages also carry the client as a browser wallet,
// "Development wallet (fork only)", which signs for the fork alone (ops/dev-wallet.ts), so the web app takes a hire to
// the end here. `--check` then takes the tour a reader would with the CLI, and exits.
// FORK_RPC_URL names the Robinhood Chain mainnet endpoints to fork, comma-separated; the SDK's public ones when it is
// not set. ANVIL_BIN names the anvil to start (1.5.1 is the version tested on a Robinhood Chain fork); FORK_PORT (8641)
// is the fork's port and the desk's is the next one. When every endpoint refuses or does not answer, it tries them
// again with growing waits for up to FORK_RETRY_SECONDS, then stops with one line that says so; the desk's log says
// when the fork has gone stale.
//
// With SA_RPC_URL set it starts no fork and reads every setting from the environment, as src/bin/desk.ts does: that is
// how ops/smoke-desk.ts --scripted and the rehearsal's crash scenario start it. SCRIPTED_SHOP then names the wallet the
// canned work pays.
import { spawn } from "node:child_process";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { createPublicClient, createTestClient, createWalletClient, defineChain, erc20Abi, formatUnits, getAddress, http, parseEther, parseUnits, type Address, type Hex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { signOperator } from "../src/access.ts";
import { engagementRegistryBytecode } from "../src/abi/engagement-registry.bytecode.ts";
import { engagementRegistryAbi } from "../src/abi/engagement-registry.ts";
import { serveDesk } from "../src/bin/desk.ts";
import { IDENTITY_REGISTRY, USDG } from "../src/chain.ts";
import { loadConfig } from "../src/config.ts";
import { withDevWallet } from "./dev-wallet.ts";
import { anvilBin, exitOnSecondSignal, exitWithParent, forkEndpoints, forkFailed, forkPatience, forkTrouble, portFree, startFork, watchFork } from "./anvil.ts";
import { deskLog, firstCheckpoints, fundingNeeds, scriptedWork } from "./scripted.ts";

/** What a hire still being recorded says once the fork is stale: the client following it may be in another terminal. */
const STALE_NOTICE = "This development desk's fork of Robinhood Chain has gone stale, so new hires cannot be recorded on it. Stop the desk, start it again, and ask for a new quote.";

const ROOT = join(import.meta.dirname, "..");
const OUT = join(import.meta.dirname, "out");
const WHALE: Address = "0x8366a39cc670b4001a1121b8f6a443a643e40951";
const CHECK = process.argv.includes("--check");
const step = (message: string) => console.log(`- ${message}`);
const bigMax = (a: bigint, b: bigint) => (a > b ? a : b);
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

if (process.env.SA_DEV !== undefined && process.env.SA_DEV !== "1") {
  console.error("A scripted desk runs only in development mode: its work is canned. Leave SA_DEV unset, or set it to 1.");
  process.exit(2);
}

// Agents pay on the home chain only: nothing here reads or writes Base.
process.env.SA_PAY_CHAINS ??= "";

if (process.env.SA_RPC_URL) {
  const config = loadConfig({ ...process.env, SA_DEV: "1" });
  const shop = process.env.SCRIPTED_SHOP ? getAddress(process.env.SCRIPTED_SHOP) : privateKeyToAccount(generatePrivateKey()).address;
  await serveDesk(config, { webDir: process.env.SA_WEB_DIR ?? join(ROOT, "web/dist"), logger: deskLog(), scripted: scriptedWork(shop) });
} else {
  process.on("uncaughtException", forkFailed);
  await ownFork();
}

async function ownFork() {
  const port = Number(process.env.FORK_PORT ?? 8641);
  const LOCAL = `http://127.0.0.1:${port}`;
  const API = `http://127.0.0.1:${port + 1}`;
  const chain = defineChain({ id: 4663, name: "Robinhood Chain fork", nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 }, rpcUrls: { default: { http: [LOCAL] } } });
  const pub = createPublicClient({ chain, transport: http(LOCAL, { timeout: 120_000 }), pollingInterval: 250 });
  const test = createTestClient({ chain, mode: "anvil", transport: http(LOCAL, { timeout: 120_000 }) });

  const bin = anvilBin();
  step(bin.line);
  exitWithParent();
  exitOnSecondSignal();
  await portFree(port + 1, "desk");
  const anvil = await startFork(bin.path, forkEndpoints(), port, { patience: forkPatience() });
  const dataDir = mkdtempSync(join(tmpdir(), "shipped-agents-scripted-"));
  process.on("exit", () => {
    anvil.kill("SIGTERM");
    rmSync(dataDir, { recursive: true, force: true });
  });

  const fund = async (to: Address, eth: string, usdg: string) => {
    if (eth !== "0") await test.setBalance({ address: to, value: (await pub.getBalance({ address: to })) + parseEther(eth) });
    if (usdg === "0") return;
    await test.setBalance({ address: WHALE, value: parseEther("1") });
    const hash = await createWalletClient({ account: WHALE, chain, transport: http(LOCAL) }).writeContract({ address: USDG, abi: erc20Abi, functionName: "transfer", args: [to, parseUnits(usdg, 6)] });
    await pub.waitForTransactionReceipt({ hash });
  };

  const deployer = privateKeyToAccount(generatePrivateKey());
  await fund(deployer.address, "1", "0");
  const deployed = await pub.waitForTransactionReceipt({ hash: await createWalletClient({ account: deployer, chain, transport: http(LOCAL) }).deployContract({ abi: engagementRegistryAbi, bytecode: engagementRegistryBytecode, args: [IDENTITY_REGISTRY] }) });
  const registry = deployed.contractAddress!;
  step(`fork of Robinhood Chain at block ${deployed.blockNumber}, Engagement Registry ${registry}`);

  const operatorKey = generatePrivateKey();
  const operator = privateKeyToAccount(operatorKey);
  // The client: the CLI's wallet through the env file, and the web app's development wallet on the desk's own pages.
  const client = generatePrivateKey();
  const shop = privateKeyToAccount(generatePrivateKey()).address;
  const config = loadConfig({
    ...process.env,
    SA_DEV: "1",
    SA_DATA_DIR: dataDir,
    SA_PORT: String(port + 1),
    SA_PUBLIC_URL: API,
    SA_RPC_URL: LOCAL,
    SA_ENGAGEMENT_REGISTRY: registry,
    SA_REGISTRY_FROM_BLOCK: deployed.blockNumber.toString(),
    SA_REVENUE_WALLET: privateKeyToAccount(generatePrivateKey()).address,
    SA_OPERATORS: operator.address,
    SA_IDLE_SEATS: process.env.SA_IDLE_SEATS ?? "1",
  });
  const log = deskLog();
  const built = process.env.SA_WEB_DIR ?? join(ROOT, "web/dist");
  const webDir = existsSync(join(built, "manifest.json")) ? await withDevWallet(built, join(dataDir, "web"), { key: client, chainId: chain.id, rpc: LOCAL, desk: API }) : built;
  const desk = await serveDesk(config, { webDir, logger: log, scripted: scriptedWork(shop) });
  // Through the desk's log, which says once, in a plain line, that the fork went stale, whoever notices it first. A
  // hire still being recorded says it too, so the terminal that hired hears it; and this one repeats the line each
  // minute, so it stays at the bottom where the eye lands.
  watchFork(port, (answer) => {
    log.warn("fork: an unused address cannot be read", { error: answer });
    desk.booted.chainState.notice = STALE_NOTICE;
    setInterval(() => console.log(forkTrouble(answer)), 60_000).unref();
  });

  // The treasury: whatever the desk lists as needed is sent, as an operator would from the funding list. A seat agent
  // is listed only once a client holds it, so each one also gets a float when it appears: a reader's first message
  // would otherwise pay before the next pass.
  const floated = new Set<string>();
  const treasury = async () => {
    const needs = await fundingNeeds(async () => fetch(`${API}/v1/ops/funding`, { headers: await signOperator(operator, { desk: API, method: "GET", path: "/v1/ops/funding" }) }), LOCAL);
    for (const need of needs) {
      if (need.amount === null) continue;
      await fund(need.address, need.token === "ETH" ? (Number(need.amount) + 0.01).toFixed(6) : "0", need.token === "USDG" ? need.amount : "0");
    }
    for (const seat of desk.booted.store.agents.list().filter((a) => a.kind === "seat" && !floated.has(a.agent_id))) {
      floated.add(seat.agent_id);
      await fund(getAddress(seat.wallet), "0", "5");
    }
  };
  let funding = Promise.resolve();
  const keepFunded = () => (funding = funding.then(treasury).catch((error: Error) => log.warn("treasury pass failed", { error })));
  const fundingTimer = setInterval(() => void keepFunded(), 5_000);
  // The indexer reads 20 blocks behind the head, and a fork only mines when something is sent.
  const miningTimer = setInterval(() => void test.mine({ blocks: 1 }).catch(() => {}), 3_000);
  for (const timer of [fundingTimer, miningTimer]) timer.unref();

  const agents = async () => {
    const ready = (await (await fetch(`${API}/ready`)).json()) as { checks: Record<string, { ok: boolean; detail: string }> };
    const pool = desk.booted.store.agents.list().find((a) => a.kind === "pool" && a.evidence);
    const seat = desk.booted.store.agents.idle("seat").find((a) => a.evidence);
    const listed = pool ? (await (await fetch(`${API}/agents`)).text()).includes(`/agents/${pool.agent_id}"`) : false;
    return ready.checks.agent?.ok && pool && (seat || config.idleSeats === 0) && listed ? { pool: pool.agent_id, seat: seat?.agent_id ?? null } : null;
  };
  let ready: Awaited<ReturnType<typeof agents>> = null;
  for (let i = 0; i < 90 && !ready; i++) {
    await keepFunded();
    await desk.booted.pool.keep();
    await desk.index.sync().catch(() => {});
    ready = await agents();
    if (!ready) await wait(2_000);
  }
  assert.ok(ready, "the desk's agents did not come up: see the log lines above");

  const reviewer = generatePrivateKey();
  // Enough for two jobs at the desk's top price, a run and a seat, so a desk started with real prices takes a hire too.
  const prices = config.prices;
  const clientUsdg = formatUnits(bigMax(100_000_000n, 2n * prices.jobMax + prices.run + prices.seat), 6);
  await fund(privateKeyToAccount(client).address, "0.05", clientUsdg);
  await fund(privateKeyToAccount(reviewer).address, "0.05", "0");
  mkdirSync(OUT, { recursive: true });
  const envFile = join(OUT, "scripted-desk.env");
  const vars = { SHIPPED_AGENTS_URL: API, SHIPPED_AGENTS_RPC: LOCAL, SHIPPED_AGENTS_REGISTRY: registry, SHIPPED_AGENTS_KEY: client, CLIENT: privateKeyToAccount(client).address, REVIEWER_KEY: reviewer, REVIEWER: privateKeyToAccount(reviewer).address, SHOP: shop, SA_OPERATOR_KEY: operatorKey, AGENT: ready.pool };
  writeFileSync(envFile, `${Object.entries(vars).map(([k, v]) => `export ${k}=${v}`).join("\n")}\n`, { mode: 0o600 });

  console.log(`
Scripted development desk: a script plays the model, so the work in every report is canned.
  desk      ${API}${desk.web ? "  (web app, API and public record)" : "  (API and public record; npm run build:web adds the web app)"}
  fork      ${LOCAL}  (Robinhood Chain mainnet, forked at block ${deployed.blockNumber})
  registry  ${registry}
  agents    pool agent ${ready.pool}${ready.seat ? `, seat agent ${ready.seat}` : ""}
  client    ${vars.CLIENT}  ${clientUsdg} USDG and gas on the fork${desk.web ? `; in the web app, "Development wallet (fork only)"` : ""}
  reviewer  ${vars.REVIEWER}  gas on the fork
  shop      ${shop}  the stand-in shop every canned task pays
  data      ${dataDir}  (dev-seal.key here is what a restore of this desk needs; Ctrl-C removes the folder)
Load the desk's address, the pool agent's id, both wallets and the shop's address into a shell with:  . ${relative(process.cwd(), envFile) || envFile}
Ctrl-C stops the desk and the fork.
`);

  if (!CHECK) return;
  const code = await tour({ vars, pool: ready.pool, dataDir, prices });
  desk.shutdown("tour finished").finally(() => process.exit(code));
}

/** The tour a reader takes with the CLI, each command's exit code checked. Prints what each command printed. */
async function tour({ vars, pool, dataDir, prices }: { vars: Record<string, string>; pool: string; dataDir: string; prices: { jobMin: bigint; jobMax: bigint; run: bigint; seat: bigint } }) {
  const usdg = (units: bigint) => formatUnits(units, 6);
  // Asynchronous: the desk answers from this same process.
  // The hires it saves exist only on this fork, so they stay in the desk's data folder, out of the reader's own.
  const home = { SHIPPED_AGENTS_HOME: join(dataDir, "cli") };
  const cli = async (args: string[], extra: Record<string, string> = {}) => {
    const child = spawn(process.execPath, ["--disable-warning=ExperimentalWarning", "src/bin/cli.ts", ...args], { cwd: ROOT, env: { PATH: process.env.PATH, HOME: process.env.HOME, ...home, ...vars, ...extra }, stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    child.stdout.on("data", (chunk) => (out += chunk));
    child.stderr.on("data", (chunk) => (out += chunk));
    const status = await new Promise<number | null>((resolve) => child.once("exit", resolve));
    console.log(`\n$ npm run -s cli -- ${args.map((a) => (/\s/.test(a) ? JSON.stringify(a) : a)).join(" ")}${extra.SHIPPED_AGENTS_KEY ? "   # as the reviewer" : ""}\n${out.trim()}\n(exit ${status})`);
    return { status, out };
  };
  const expect = (run: { status: number | null; out: string }, codes: number[], what: string) => assert.ok(codes.includes(run.status ?? -1), `${what}: exit ${run.status}`);
  const row = (out: string, name: string, what: string) => {
    // The table row, not a progress line such as "Task <id>: The payment is being settled."
    const value = out.match(new RegExp(`^${name}\\s+([^\\s:]+)(?=\\s|$)`, "m"))?.[1];
    assert.ok(value, `${what}: no ${name} row in the output`);
    return value;
  };
  try {
    // The first job at the desk's top price: with SA_PRICE_JOB_MAX=1500, a four-figure job and its 150 USDG bond.
    const job = await cli(["hire", "job", "--title", "Five x402 sellers", "--brief", "List the five largest x402 sellers on Base with what each one sells and a source for each.", "--amount", usdg(prices.jobMax), "--deadline", "2d", "--reviewer", vars.REVIEWER!, "--yes"]);
    expect(job, [0], "hire job");
    const jobTask = row(job.out, "Task", "hire job");
    expect(await cli(["status", jobTask, "--wait", "--timeout", "300"]), [0], "status --wait");
    // The job is delivered in two steps: the reviewer reads step one while the report is sealed (exit 5), accepts, and
    // the desk releases the report once its worker reads the acceptance on chain.
    const stepOne = await cli(["report", jobTask, "--allow-unattested"], { SHIPPED_AGENTS_KEY: vars.REVIEWER_KEY! });
    expect(stepOne, [5], "report while the report is sealed");
    assert.match(stepOne.out, /^SEALED: /m, "report: step one, and why the report is sealed");
    expect(await cli(["accept", jobTask, "--reason", "Canned, as the scripted desk says.", "--allow-unattested", "--yes"], { SHIPPED_AGENTS_KEY: vars.REVIEWER_KEY! }), [0], "accept");
    // The desk releases the report once the acceptance is 20 blocks deep, about two seconds of Robinhood Chain's blocks.
    // A fork mines a block only for a transaction, so the tour mines them, on the same clock.
    const mine = () => fetch(vars.SHIPPED_AGENTS_RPC!, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "anvil_mine", params: ["0x14", "0x0"] }) });
    let released = await cli(["report", jobTask, "--allow-unattested"]);
    for (let i = 0; i < 60 && released.status === 5; i++) {
      await mine();
      await new Promise((resolve) => setTimeout(resolve, 2_000));
      released = await cli(["report", jobTask, "--allow-unattested"]);
    }
    expect(released, [0], "report once the acceptance released it");
    assert.equal(vars.CLIENT, privateKeyToAccount(vars.SHIPPED_AGENTS_KEY as Hex).address, "CLIENT is the client wallet's address");
    // A catalog skill, listed by the client and approved by the operator, loaded by a job that names it: the job's load
    // goes on the skill chain, and verify ledger checks it against the job's terms.
    const folder = join(mkdtempSync(join(tmpdir(), "shipped-agents-tour-")), "tour-notes");
    try {
      expect(await cli(["skills", "init", folder]), [0], "skills init");
      writeFileSync(join(folder, "SKILL.md"), readFileSync(join(folder, "SKILL.md"), "utf8").replace(/description: >-\n(  .*\n)+/, "description: Keeps a short note of each source the brief cites. Use it when a brief asks for sources.\n"));
      writeFileSync(join(folder, "shipped.json"), readFileSync(join(folder, "shipped.json"), "utf8").replace('"hosts": []', '"hosts": ["notes.example.com"]'));
      const listing = await cli(["catalog", "submit", folder, "--id", "tour-notes", "--name", "Tour Notes", "--description", "Keeps a short note of each source a brief cites.", "--site", "https://notes.example.com", "--yes"]);
      expect(listing, [0], "catalog submit");
      expect(await cli(["ops", "approve", row(listing.out, "id", "catalog submit")]), [0], "ops approve");
    } finally {
      rmSync(join(folder, ".."), { recursive: true, force: true });
    }
    const skilled = await cli(["hire", "job", "--title", "Sources for x402 sellers", "--brief", "List the sources that name the five largest x402 sellers on Base, with a note on each.", "--amount", usdg(prices.jobMin), "--deadline", "2d", "--reviewer", vars.REVIEWER!, "--skill", "tour-notes", "--yes"]);
    expect(skilled, [0], "hire job --skill");
    expect(await cli(["status", row(skilled.out, "Task", "hire job --skill"), "--wait", "--timeout", "300"]), [0], "status --wait on the job with a skill");
    // The stand-in shop is the reader's own product here, so the run's canned payment to it is Commissioned.
    const run = await cli(["hire", "run", "--docs", "https://docs.example.com/start", "--brief", "Sign up from the public docs, make a first paid call and note where a new customer gets stuck.", "--payee", vars.SHOP!, "--max", usdg(prices.run), "--yes", "--wait"]);
    expect(run, [0], "hire run");
    const runReport = await cli(["report", row(run.out, "Task", "hire run"), "--allow-unattested"]);
    expect(runReport, [0], "report on the run");
    assert.match(runReport.out, new RegExp(`0\\.25 USDG to ${vars.SHOP}  commissioned`, "i"), "the run's payment to the shop is Commissioned");
    const seat = await cli(["hire", "seat", "--brief", "Keep notes on new x402 sellers on Base and what each one charges.", "--max", usdg(prices.seat), "--yes", "--wait"]);
    expect(seat, [0], "hire seat");
    const seatId = row(seat.out, "Agent", "hire seat");
    expect(await cli(["seat", "message", seatId, "Note the three newest x402 sellers on Base.", "--yes"]), [0], "seat message");
    let results = { status: null as number | null, out: "" };
    for (let i = 0; i < 60; i++) {
      results = await cli(["seat", "results", seatId]);
      if (/delivered|Canned/i.test(results.out)) break;
      await wait(3_000);
    }
    expect(results, [0], "seat results");
    assert.match(results.out, /"status": "settled"/, "the seat's canned payment settled");
    // Exit 3 is "no check failed, and something was left unchecked": a development runtime is not attested.
    expect(await cli(["verify", "agent", pool, "--allow-unattested"]), [0, 3], "verify agent");
    const ledger = await cli(["verify", "ledger", pool, "--allow-unattested", "--json"]);
    expect(ledger, [0, 3], "verify ledger");
    const checked = (JSON.parse(ledger.out) as { skills: { name: string; status: string }[] }).skills.filter((s) => s.name === "tour-notes");
    assert.deepEqual(checked.map((s) => s.status), ["checked"], "the job's catalog skill is on the skill chain, covered by a checkpoint, at the hash its terms name");
    // The seat's hire makes the desk provision another idle seat agent; its first checkpoint is not yet made.
    await firstCheckpoints(vars.SHIPPED_AGENTS_URL!);
    expect(await cli(["verify", "numbers", "--allow-unattested"]), [0, 3], "verify numbers");
    const entries = (await (await fetch(`${vars.SHIPPED_AGENTS_URL}/agents/${pool}/ledger.jsonl`)).text()).trim().split("\n").length;
    assert.ok(entries > 4, `the pool agent's public ledger has ${entries} entries`);
    assert.ok(readdirSync(join(home.SHIPPED_AGENTS_HOME, "hires")).length > 0, "the tour's hires are saved in the desk's data folder, not the reader's own");
    console.log(`\nPASS: every command of the tour ran; agent ${pool}'s public ledger holds ${entries} entries.`);
    return 0;
  } catch (error) {
    console.error(`\nFAIL: ${(error as Error).message}`);
    return 1;
  }
}
