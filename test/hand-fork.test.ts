import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import type { ChildProcess } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deedsAbi, hashJson } from "@shippedcalls/sdk";
import { createPublicClient, createTestClient, createWalletClient, defineChain, erc20Abi, http, keccak256, parseAbi, parseEther, parseUnits, zeroHash, type Address, type Hex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { DEEDS, USDG } from "../src/chain.ts";
import type { Line, Step } from "../src/lines.ts";
import { anvilBin, forkEndpoints, forkPatience, startFork } from "../ops/anvil.ts";
import { main as bond } from "../ops/hand/bond.ts";
import { main as concede } from "../ops/hand/concede.ts";
import { main as deliver } from "../ops/hand/deliver.ts";
import { jobFile, type HandJob } from "../ops/hand/job.ts";
import { main as open, openPlan, REVIEW_WINDOW } from "../ops/hand/open.ts";
import { main as status } from "../ops/hand/status.ts";

const enabled = process.env.SA_FORK_TEST === "1";
const skip = !enabled && "set SA_FORK_TEST=1 to run on a fork of Robinhood Chain";
const PORT = 8711;
const RPC = `http://127.0.0.1:${PORT}`;
const WHALE: Address = "0x8366a39cc670b4001a1121b8f6a443a643e40951";
const chain = defineChain({ id: 4663, name: "Robinhood Chain fork", nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 }, rpcUrls: { default: { http: [RPC] } } });
const reads = createPublicClient({ chain, transport: http(RPC), cacheTime: 0 });
const anvilTest = createTestClient({ chain, mode: "anvil", transport: http(RPC) });
let anvil: ChildProcess | undefined;
const dirs: string[] = [];
const quiet = () => {};

const scratch = () => {
  const dir = mkdtempSync(join(tmpdir(), "sa-hand-fork-"));
  dirs.push(dir);
  return dir;
};
const person = () => {
  const key = generatePrivateKey();
  const file = join(scratch(), "key");
  writeFileSync(file, `${key}\n`, { mode: 0o600 });
  return { account: privateKeyToAccount(key), file };
};
const usdgTo = async (to: Address, amount: string) => {
  await reads.waitForTransactionReceipt({ hash: await createWalletClient({ account: WHALE, chain, transport: http(RPC) }).writeContract({ address: USDG, abi: erc20Abi, functionName: "transfer", args: [to, parseUnits(amount, 6)] }) });
};

before(async () => {
  if (!enabled) return;
  anvil = await startFork(anvilBin().path, forkEndpoints(), PORT, { patience: forkPatience(), args: ["--no-storage-caching"] });
  await anvilTest.setBalance({ address: WHALE, value: parseEther("1") });
});
after(() => {
  anvil?.kill("SIGTERM");
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

/** A job opened by our wallet for a client and its reviewer, in a folder of its own. */
async function opened() {
  const [worker, client, reviewer] = [person(), person(), person()];
  for (const p of [worker, client, reviewer]) await anvilTest.setBalance({ address: p.account.address, value: parseEther("0.05") });
  const out = scratch();
  const now = Number((await reads.getBlock()).timestamp);
  const said: string[] = [];
  const job = (await open(["--key", worker.file, "--rpc", RPC, "--out", out, "--client", client.account.address, "--reviewer", reviewer.account.address, "--price", "100", "--deadline", new Date((now + 7_200) * 1000).toISOString()], (line) => said.push(line)))!;
  // The registry's fee is read from the chain as it stands, never assumed.
  const fee = Number(await reads.readContract({ address: DEEDS, abi: parseAbi(["function feeBps() view returns (uint16)"]), functionName: "feeBps" }));
  assert.match(said.join("\n"), new RegExp(`fee {6}${fee / 100} percent of what the job pays out, the registry's fee as it stands now`));
  const fund = async () => {
    await usdgTo(client.account.address, "100");
    const as = createWalletClient({ account: client.account, chain, transport: http(RPC) });
    await reads.waitForTransactionReceipt({ hash: await as.writeContract({ address: USDG, abi: erc20Abi, functionName: "approve", args: [DEEDS, BigInt(job.price)] }) });
    await reads.waitForTransactionReceipt({ hash: await as.writeContract({ address: DEEDS, abi: deedsAbi, functionName: "fund", args: [BigInt(job.jobId), BigInt(job.price)] }) });
  };
  return { worker, client, reviewer, out, job, fund };
}

test("the bond waits until the client's funding is 20 blocks deep, and never goes into a job holding more than its price", { skip }, async () => {
  const { worker, out, job, fund } = await opened();
  await usdgTo(worker.account.address, "10");
  await fund();
  await assert.rejects(bond(["--key", worker.file, "--rpc", RPC, "--out", out], quiet), /funding of job \d+ is not 20 blocks deep yet/);
  await anvilTest.mine({ blocks: 20 });
  // Someone else's funding on top of the client's: the job holds more than its price, so no bond goes in.
  const stranger = person();
  await anvilTest.setBalance({ address: stranger.account.address, value: parseEther("0.05") });
  await usdgTo(stranger.account.address, "1");
  const as = createWalletClient({ account: stranger.account, chain, transport: http(RPC) });
  await reads.waitForTransactionReceipt({ hash: await as.writeContract({ address: USDG, abi: erc20Abi, functionName: "approve", args: [DEEDS, 1_000_000n] }) });
  await reads.waitForTransactionReceipt({ hash: await as.writeContract({ address: DEEDS, abi: deedsAbi, functionName: "fund", args: [BigInt(job.jobId), 1_000_000n] }) });
  await assert.rejects(bond(["--key", worker.file, "--rpc", RPC, "--out", out], quiet), /holds 101 USDG, more than its 100 USDG price/);
});

test("a job.json that does not describe the job on chain stops every step before it signs", { skip }, async () => {
  const { worker, out, job, fund } = await opened();
  await usdgTo(worker.account.address, "10");
  await fund();
  await anvilTest.mine({ blocks: 20 });
  const edit = (over: Partial<HandJob>) => writeFileSync(jobFile(out), JSON.stringify({ ...job, ...over }));
  const before = await reads.getTransactionCount({ address: worker.account.address });
  edit({ price: "50000000", bond: "5000000" });
  await assert.rejects(bond(["--key", worker.file, "--rpc", RPC, "--out", out], quiet), /not the one job\.json describes, so nothing was signed\.[\s\S]*asks for 100 USDG, not the 50 USDG/);
  // Someone else's job, under our job.json: opened by another worker.
  const theirs = await opened();
  edit({ jobId: theirs.job.jobId });
  await assert.rejects(bond(["--key", worker.file, "--rpc", RPC, "--out", out], quiet), /not the one job\.json describes/);
  assert.equal(await reads.getTransactionCount({ address: worker.account.address }), before, "nothing was sent");
  edit({});
  await bond(["--key", worker.file, "--rpc", RPC, "--out", out], quiet);
  // With our bond in, giving the job up would hand the client the bond too: refused unless asked for, and said.
  await assert.rejects(concede(["--key", worker.file, "--rpc", RPC, "--out", out, "--reason", "test"], quiet), /our bond is in it, and giving the job up now hands the client 10 USDG of it besides its payment\. Add --give-bond/);
  const said: string[] = [];
  await concede(["--rpc", RPC, "--out", out, "--reason", "test", "--give-bond", "--dry-run"], (line) => said.push(line));
  assert.match(said.join("\n"), /The client would receive 110 USDG: its payment of 100 USDG and 10 USDG of our bond\./);
});

test("an acceptance is read 20 blocks deep before anything is handed over", { skip }, async () => {
  const { worker, reviewer, out, job, fund } = await opened();
  await usdgTo(worker.account.address, "10");
  await fund();
  await anvilTest.mine({ blocks: 20 });
  await bond(["--key", worker.file, "--rpc", RPC, "--out", out], quiet);
  panel(out);
  await deliver(["--key", worker.file, "--rpc", RPC, "--out", out], quiet);
  const as = createWalletClient({ account: reviewer.account, chain, transport: http(RPC) });
  await reads.waitForTransactionReceipt({ hash: await as.writeContract({ address: DEEDS, abi: deedsAbi, functionName: "rule", args: [BigInt(job.jobId), 10_000, ""] }) });
  assert.equal((await status(["--rpc", RPC, "--out", out], quiet)).ending, "accepting");
  await anvilTest.mine({ blocks: 19 });
  assert.equal((await status(["--rpc", RPC, "--out", out], quiet)).ending, "accepting", "19 blocks are not enough");
  await anvilTest.mine({ blocks: 1 });
  assert.equal((await status(["--rpc", RPC, "--out", out], quiet)).ending, "accepted");
});

test("an opening signed and not read back is finished from its signed bytes, never opened twice", { skip }, async () => {
  const [worker, client, reviewer] = [person(), person(), person()];
  await anvilTest.setBalance({ address: worker.account.address, value: parseEther("0.05") });
  const out = scratch();
  const now = Number((await reads.getBlock()).timestamp);
  const deadline = now + 7_200;
  const { bond: bondUnits, plan } = openPlan({ worker: worker.account.address, client: client.account.address, reviewer: reviewer.account.address, price: 100_000_000n, deadline, now });
  // What a crash between writing job.json and sending leaves: the opening signed, and not on chain.
  const fees = await reads.estimateFeesPerGas();
  const raw = await worker.account.signTransaction({ type: "eip1559", chainId: 4663, nonce: 0, gas: 1_000_000n, maxFeePerGas: fees.maxFeePerGas, maxPriorityFeePerGas: fees.maxPriorityFeePerGas, to: plan.to, data: plan.data });
  const hash = keccak256(raw);
  const pending: HandJob = { jobId: "", client: client.account.address, reviewer: reviewer.account.address, worker: worker.account.address, price: "100000000", bond: bondUnits.toString(), deadline, reviewWindow: REVIEW_WINDOW, opened: { tx: hash, block: "" }, pending: { hash, raw: raw as Hex } };
  writeFileSync(jobFile(out), JSON.stringify(pending));
  await assert.rejects(bond(["--key", worker.file, "--rpc", RPC, "--out", out], quiet), /signed and not yet read back/);
  const first = (await open(["--key", worker.file, "--rpc", RPC, "--out", out], quiet))!;
  assert.match(first.jobId, /^\d+$/);
  assert.equal(first.opened.tx, hash);
  assert.equal(await reads.getTransactionCount({ address: worker.account.address }), 1, "one opening, sent once");
  await assert.rejects(open(["--key", worker.file, "--rpc", RPC, "--out", out], quiet), /open already/);
  assert.equal(JSON.parse(readFileSync(jobFile(out), "utf8")).pending, undefined);
});

/** A finished panel's folder in `out`: its schedule, one start's record and report, and the combined report's words. */
function panel(out: string) {
  const origin = "https://fir.example.com";
  const lines: Line[] = [];
  for (const step of [{ type: "brief", text: "brief" }, { type: "tool_call", id: "t1", name: "http_request", input: { method: "GET", url: `${origin}/docs` } }, { type: "tool_result", id: "t1", name: "http_request", ok: true, output: { status: 200, contentType: "text/html", body: "<title>Docs</title>", paid: null, refused: null } }] as Step[]) {
    const draft = { ...step, seq: lines.length, at: 1, prev: lines.at(-1)?.hash ?? zeroHash };
    lines.push({ ...draft, hash: hashJson(draft) } as Line);
  }
  mkdirSync(join(out, "starts"), { recursive: true });
  writeFileSync(join(out, "schedule.json"), JSON.stringify({ id: "fir-2026-12", product: "Fir Markets", docsUrl: `${origin}/docs`, endpoints: [{ method: "GET", url: `${origin}/v1/price`, what: "a price" }], payees: ["0x1111111111111111111111111111111111111111"], networks: ["eip155:8453"] }));
  writeFileSync(join(out, "starts", "start-1.record.json"), JSON.stringify({ model: "claude-opus-5-5" }));
  writeFileSync(join(out, "starts", "start-1.report.json"), JSON.stringify({ deliverable: { summary: "s", body: "b", stuck: [], payments: [], ledgerHead: zeroHash }, transcript: lines }));
  writeFileSync(join(out, "combined.json"), JSON.stringify({ title: "Fir Markets: one cold start", summary: "One cold start.", body: "## Result", stuck: [] }));
}

