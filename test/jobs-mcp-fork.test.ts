import { after, before, test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { createServer } from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";
import { createPublicClient, createTestClient, createWalletClient, defineChain, erc20Abi, http, parseEther, parseUnits, type Address, type Hex, type PrivateKeyAccount } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { DEEDS, USDG } from "../src/chain.ts";
import { formatUsdg } from "../src/client/checks.ts";
import { registryAbi } from "../src/jobs-mcp.ts";

/**
 * The jobs MCP server's own tools, driven over stdio by a worker, a client and a reviewer, each its own server with its
 * own fresh key and Shipped's SDK sending for it, on an anvil fork of Robinhood Chain with Shipped's live job registry and USDG: a job opened, checked,
 * funded, bonded, evidenced, accepted and withdrawn; one rejected after its deadline; one given up. Off unless
 * SA_FORK_TEST=1, which also needs FORK_RPC_URL (a Robinhood Chain mainnet endpoint, never printed).
 */
const enabled = process.env.SA_FORK_TEST === "1";
const skip = !enabled && "set SA_FORK_TEST=1 and FORK_RPC_URL to run on a fork of Robinhood Chain";
const WHALE: Address = "0x8366a39cc670b4001a1121b8f6a443a643e40951";
const BIN = join(import.meta.dirname, "..", "src", "bin", "jobs-mcp.ts");

let anvil: ChildProcess | null = null;
let local = "";
const servers: Client[] = [];

/** The first port from 9051 up that nothing listens on. */
async function portFrom(first: number): Promise<number> {
  for (let port = first; port < first + 100; port++) {
    const free = await new Promise<boolean>((resolve) => {
      const probe = createServer();
      probe.once("error", () => resolve(false));
      probe.listen(port, "127.0.0.1", () => probe.close(() => resolve(true)));
    });
    if (free) return port;
  }
  throw new Error(`No free port from ${first}.`);
}

const chain = () => defineChain({ id: 4663, name: "fork", nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 }, rpcUrls: { default: { http: [local] } } });
const pub = () => createPublicClient({ chain: chain(), transport: http(local, { timeout: 120_000 }), pollingInterval: 250 });
const anvilTest = () => createTestClient({ chain: chain(), mode: "anvil", transport: http(local, { timeout: 120_000 }) });

async function give(to: Address, usdg: string) {
  await anvilTest().setBalance({ address: to, value: parseEther("1") });
  if (usdg === "0") return;
  await anvilTest().setBalance({ address: WHALE, value: parseEther("1") });
  const hash = await createWalletClient({ account: WHALE, chain: chain(), transport: http(local) }).writeContract({ address: USDG, abi: erc20Abi, functionName: "transfer", args: [to, parseUnits(usdg, 6)] });
  await pub().waitForTransactionReceipt({ hash });
}

const usdgOf = async (who: Address) => (await pub().readContract({ address: USDG, abi: erc20Abi, functionName: "balanceOf", args: [who] })) + (await pub().readContract({ address: DEEDS, abi: registryAbi, functionName: "owed", args: [who, USDG] }));

async function serve(account: Party, limit: string): Promise<Client> {
  const mcp = new Client({ name: "fork", version: "1" });
  const env = { PATH: process.env.PATH ?? "", SHIPPED_AGENTS_KEY: account.key, SHIPPED_AGENTS_MAX_SPEND: limit, SHIPPED_AGENTS_RPC: local, SHIPPED_AGENTS_BONDS_API: "http://127.0.0.1:9" };
  await mcp.connect(new StdioClientTransport({ command: process.execPath, args: ["--disable-warning=ExperimentalWarning", BIN], env, stderr: "pipe" }));
  servers.push(mcp);
  return mcp;
}

type Result = { content: { type: string; text: string }[]; isError?: boolean };
async function call(mcp: Client, name: string, args: Record<string, unknown>) {
  const result = (await mcp.callTool({ name, arguments: args })) as Result;
  const text = result.content[0]!.text;
  if (result.isError) throw new Error(`${name}: ${text}`);
  return JSON.parse(text);
}

/** A write as an agent makes it: the dry run, then the same call with the confirm sentence the dry run gave. */
async function write(mcp: Client, name: string, args: Record<string, unknown>) {
  const dry = await call(mcp, name, args);
  assert.equal(dry.sent, false, `${name}: the first call is a dry run`);
  assert.equal(dry.source.read_from, "chain");
  const sent = await call(mcp, name, { ...args, confirm: dry.confirm });
  assert.equal(sent.sent, true, name);
  return sent;
}

type Party = PrivateKeyAccount & { key: Hex };
function fresh(): Party {
  const key = generatePrivateKey();
  return Object.assign(privateKeyToAccount(key), { key });
}

const chainNow = async () => Number((await pub().getBlock()).timestamp);
const pass = async (seconds: number) => {
  await anvilTest().increaseTime({ seconds });
  await anvilTest().mine({ blocks: 1 });
};
const moved = (before: bigint, after: bigint) => `${after < before ? "-" : "+"}${formatUsdg(after < before ? before - after : after - before)}`;

before(async () => {
  if (!enabled) return;
  const upstream = process.env.FORK_RPC_URL;
  if (!upstream) throw new Error("SA_FORK_TEST=1 needs FORK_RPC_URL, a Robinhood Chain mainnet RPC endpoint.");
  const port = await portFrom(9051);
  local = `http://127.0.0.1:${port}`;
  anvil = spawn(process.env.ANVIL_BIN ?? join(homedir(), ".foundry/versions/stable/anvil"), ["--fork-url", upstream, "--port", String(port), "--chain-id", "4663", "--retries", "20", "--timeout", "60000", "--auto-impersonate", "--no-storage-caching", "--silent"], { stdio: "ignore" });
  for (let i = 0; ; i++) {
    try {
      await pub().getChainId();
      break;
    } catch {
      if (i > 240) throw new Error("anvil did not start");
      await new Promise((r) => setTimeout(r, 500));
    }
  }
});

after(async () => {
  for (const mcp of servers) await mcp.close().catch(() => {});
  anvil?.kill("SIGTERM");
});

async function parties(t: TestContext) {
  const [worker, client, reviewer] = [fresh(), fresh(), fresh()];
  await give(worker.address, "5");
  await give(client.address, "20");
  await give(reviewer.address, "0");
  const [w, c, r] = await Promise.all([serve(worker, "5"), serve(client, "15"), serve(reviewer, "0")]);
  t.diagnostic(`worker ${worker.address}, client ${client.address}, reviewer ${reviewer.address}`);
  return { worker, client, reviewer, w, c, r };
}

test("a job opened, checked, funded, bonded, evidenced, accepted and withdrawn, through the server's own tools", { skip }, async (t) => {
  const { worker, client, reviewer, w, c, r } = await parties(t);
  const start = { worker: await usdgOf(worker.address), client: await usdgOf(client.address) };
  const terms = { title: "Weekly gas report", brief: "A one-page report on median gas on Robinhood Chain for the past week, at a public link.", client: client.address, amount_usdg: "10", deadline: (await chainNow()) + 3_600, reviewer: reviewer.address, review_window_hours: 1, worker_bond_usdg: "1", bond_after_funding: true, silence_returns_bond: true };

  const dry = await call(w, "open_job", terms);
  assert.equal(dry.confirm, "open a job for 10 USDG and lock 0 USDG now");
  assert.equal(dry.cost.usdg_from_wallet, "0");
  const opened = await call(w, "open_job", { ...terms, confirm: dry.confirm });
  const id = opened.job.job_id as string;
  assert.equal(opened.job.state, "awaiting_funds");
  assert.equal(opened.job.escrow_usdg, "0", "nothing is locked at opening");
  assert.equal(opened.job.if_nobody_rules.worker_share_bps, 909);

  const agreement = { job_id: id, amount_usdg: "10", reviewers: [reviewer.address], worker: worker.address, min_worker_bond_usdg: "1", max_reviewer_fee_usdg: "0", bond_after_funding: true, silence_returns_bond: true };
  const checked = await call(c, "check_job", agreement);
  assert.deepEqual([checked.ok, checked.problems], [true, []]);
  assert.deepEqual(checked.funding.would_sign.map((s: { call: string }) => s.call), ["approve", "fund"]);
  const refused = (await c.callTool({ name: "fund_job", arguments: { ...agreement, amount_usdg: "9", confirm: `fund job ${id} with 9 USDG` } })) as Result;
  assert.equal(refused.isError, true);
  assert.match(refused.content[0]!.text, /^job_mismatch: Job \d+ does not match the terms given: The job asks for 10 USDG, not the 9 USDG you agreed\./);

  const funded = await write(c, "fund_job", agreement);
  assert.deepEqual([funded.transaction.call, funded.approval], ["fund", "An approval of exactly 10 USDG to the registry went first."]);
  assert.equal(funded.job.state, "awaiting_bond");
  assert.equal(await pub().readContract({ address: USDG, abi: erc20Abi, functionName: "allowance", args: [client.address, DEEDS] }), 0n, "the approval was exactly the price");
  assert.match(funded.spending, /5 of 15 USDG left/);

  const bonded = await write(w, "post_job_bond", { job_id: id });
  assert.equal(bonded.job.state, "in_progress");
  assert.equal(bonded.job.escrow_usdg, "11");
  await write(w, "post_job_evidence", { job_id: id, uri: "https://example.com/gas-report" });
  const accepted = await write(r, "rule_on_job", { job_id: id, decision: "accept", reason: "The report is at the link and covers the week." });
  assert.deepEqual([accepted.job.state, accepted.job.outcome], ["paid", "accepted"]);
  assert.deepEqual(accepted.job.evidence.map((e: { uri: string }) => e.uri), ["https://example.com/gas-report"]);
  assert.deepEqual(accepted.job.history.map((e: { event: string }) => e.event), ["opened", "funded", "funded", "evidence", "ruled", "settled"]);

  const collected = await write(w, "collect_job_money", {});
  assert.equal(collected.transaction.call, "withdrawFor");
  const read = await call(w, "get_job", { job_id: id });
  assert.equal(read.source.read_from, "chain");
  assert.equal((await call(w, "get_owed", {})).owed.USDG, "0");

  const end = { worker: await usdgOf(worker.address), client: await usdgOf(client.address) };
  assert.equal(end.client - start.client, -10_000_000n, "the client paid the price");
  assert.equal(end.worker - start.worker, 9_890_000n, "the worker got the price and its bond back, less Shipped's 1% on the 11 USDG");
  t.diagnostic(`accepted: job ${id}; client ${moved(start.client, end.client)} USDG, worker ${moved(start.worker, end.worker)} USDG (bond 1 in, 10.89 out)`);
});

test("a job rejected after its deadline returns everything it holds to the client, the worker's bond included", { skip }, async (t) => {
  const { worker, client, reviewer, w, c, r } = await parties(t);
  const start = { worker: await usdgOf(worker.address), client: await usdgOf(client.address) };
  const opened = await write(w, "open_job", { title: "Price feed audit", brief: "A list of every stale price on the feed for the past day, with the block of each.", client: client.address, amount_usdg: "10", deadline: (await chainNow()) + 1_800, reviewer: reviewer.address, review_window_hours: 2, worker_bond_usdg: "1" });
  const id = opened.job.job_id as string;
  assert.equal(opened.job.escrow_usdg, "1", "the bond is locked at opening");
  assert.equal(opened.approval, "An approval of exactly 1 USDG to the registry went first.");

  await write(c, "fund_job", { job_id: id, amount_usdg: "10", reviewers: [reviewer.address], worker: worker.address, min_worker_bond_usdg: "1" });
  const early = (await r.callTool({ name: "rule_on_job", arguments: { job_id: id, decision: "reject", reason: "Nothing delivered." } })) as Result;
  assert.equal(early.isError, true);
  assert.equal(early.content[0]!.text, "TooEarly: Before the deadline the reviewer can only accept.");

  await pass(1_900);
  const rejected = await write(r, "rule_on_job", { job_id: id, decision: "reject", reason: "Nothing was delivered by the deadline." });
  assert.deepEqual([rejected.job.state, rejected.job.outcome], ["refunded", "rejected"]);
  await write(c, "collect_job_money", {});

  const end = { worker: await usdgOf(worker.address), client: await usdgOf(client.address) };
  assert.equal(end.client - start.client, 1_000_000n, "the client got its price and the worker's bond");
  assert.equal(end.worker - start.worker, -1_000_000n, "the worker lost its bond");
  t.diagnostic(`rejected: job ${id}; client ${moved(start.client, end.client)} USDG, worker ${moved(start.worker, end.worker)} USDG`);
});

test("a job its worker gives up returns the client's price at once", { skip }, async (t) => {
  const { worker, client, reviewer, w, c } = await parties(t);
  const start = { worker: await usdgOf(worker.address), client: await usdgOf(client.address) };
  const opened = await write(w, "open_job", { title: "Bridge fee table", brief: "A table of the fee every bridge to Robinhood Chain charged last week, with sources.", client: client.address, amount_usdg: "10", deadline: (await chainNow()) + 3_600, reviewer: "council", worker_bond_usdg: "1", bond_after_funding: true, silence_returns_bond: true });
  const id = opened.job.job_id as string;
  assert.equal(opened.job.reviewer_is_council, true);
  await write(c, "fund_job", { job_id: id, amount_usdg: "10", reviewers: ["council"], worker: worker.address, min_worker_bond_usdg: "1", bond_after_funding: true, silence_returns_bond: true });

  const stranger = (await c.callTool({ name: "give_up_job", arguments: { job_id: id, reason: "Not mine to give up." } })) as Result;
  assert.equal(stranger.content[0]!.text, "NotCreator: Only the worker who opened the job can give it up.");
  const given = await write(w, "give_up_job", { job_id: id, reason: "The sources needed are not public." });
  assert.deepEqual([given.job.state, given.job.outcome], ["refunded", "given_up"]);
  await write(c, "collect_job_money", {});

  const end = { worker: await usdgOf(worker.address), client: await usdgOf(client.address) };
  assert.equal(end.client - start.client, 0n, "the client has its price back");
  assert.equal(end.worker - start.worker, 0n, "the worker never posted its bond");
  t.diagnostic(`given up: job ${id}; client ${moved(start.client, end.client)} USDG, worker ${moved(start.worker, end.worker)} USDG; reviewer ${reviewer.address} untouched`);
});
