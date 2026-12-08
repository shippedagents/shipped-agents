import { after, test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { hashJson, jobMilestone, readJobTag, silenceSplit } from "@shippedcalls/sdk";
import { decodeFunctionData, getAddress, zeroHash, type Address, type Hash } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { DEEDS, USDG } from "../src/chain.ts";
import { checkDelivery } from "../src/delivery.ts";
import type { Line, Step } from "../src/lines.ts";
import { sealedFor } from "../ops/hand/deliver.ts";
import { carry, connect, describe, keyFrom, registryAbi, type HandJob } from "../ops/hand/job.ts";
import { BRIEF, openPlan, REVIEW_WINDOW, TITLE } from "../ops/hand/open.ts";
import { nextOf, type Ending } from "../ops/hand/status.ts";

const dirs: string[] = [];
after(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});
const scratch = () => {
  const dir = mkdtempSync(join(tmpdir(), "sa-hand-"));
  dirs.push(dir);
  return dir;
};

const CLIENT = getAddress("0x1111111111111111111111111111111111111111");
const REVIEWER = getAddress("0x2222222222222222222222222222222222222222");
const WORKER = getAddress("0x3333333333333333333333333333333333333333");
const NOW = 1_800_000_000;

test("the job opened by hand is the one the desk opens: a generic brief ending in the amounts tag, a 10 percent bond after funding, three days to rule", () => {
  const price = 1_000_000_000n;
  const { bond, plan } = openPlan({ worker: WORKER, client: CLIENT, reviewer: REVIEWER, price, deadline: NOW + 86_400, now: NOW });
  assert.equal(bond, 100_000_000n);
  assert.deepEqual([plan.from, plan.to], [WORKER, DEEDS]);
  const { functionName, args } = decodeFunctionData({ abi: registryAbi, data: plan.data });
  assert.equal(functionName, "create");
  const [terms, deposit] = args as [Record<string, unknown>, bigint];
  assert.equal(deposit, 0n, "the bond follows the client's funding");
  assert.equal(terms.title, TITLE);
  assert.equal(terms.milestone, jobMilestone(BRIEF, price, bond));
  assert.match(String(terms.milestone), /\n\n\[shipped-job:1 amount=1000000000 bond=100000000\]$/);
  assert.deepEqual(readJobTag(String(terms.milestone)), { brief: BRIEF, amount: price, bond });
  assert.deepEqual([terms.refundTo, terms.verifier, terms.asset, terms.verifierFee, terms.verifierGrace, terms.defaultRemainderBps, terms.deadline], [CLIENT, REVIEWER, USDG, 0n, REVIEW_WINDOW, silenceSplit(price, bond), BigInt(NOW + 86_400)]);
  assert.doesNotMatch(BRIEF, /fir|markets|https?:/i, "the public brief names no product");
  assert.throws(() => openPlan({ worker: WORKER, client: CLIENT, reviewer: CLIENT, price, deadline: NOW + 86_400, now: NOW }), /./, "the reviewer is never the client");
});

test("a key comes from a file, and neither its path nor the key is ever said", () => {
  const dir = join(scratch(), "do-not-say-this-path");
  mkdirSync(dir);
  const key = generatePrivateKey();
  writeFileSync(join(dir, "worker.key"), `${key}\n`);
  assert.equal(keyFrom(join(dir, "worker.key")).address, privateKeyToAccount(key).address);
  writeFileSync(join(dir, "bad.key"), "0x1234 not-a-key-but-secret\n");
  for (const path of [join(dir, "bad.key"), join(dir, "missing.key")]) {
    assert.throws(() => keyFrom(path), (error: Error) => !error.message.includes("do-not-say-this-path") && !error.message.includes("not-a-key-but-secret"));
  }
  assert.throws(() => keyFrom(undefined), /--key is required/);
});

/** A JSON-RPC endpoint that answers the chain's id and what software it is. */
async function rpc(chainId: number, version: string): Promise<string> {
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c)).on("end", () => {
      const { id, method } = JSON.parse(body) as { id: number; method: string };
      const result = method === "eth_chainId" ? `0x${chainId.toString(16)}` : method === "web3_clientVersion" ? version : null;
      res.setHeader("content-type", "application/json").end(JSON.stringify({ jsonrpc: "2.0", id, result }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  after(() => server.close());
  return `http://127.0.0.1:${(server.address() as { port: number }).port}`;
}

test("a live chain is used only when --chain names its id, a fork needs no flag, and no other chain is used at all", async () => {
  const live = await rpc(4663, "reth/v1.9.0");
  await assert.rejects(connect(live, undefined), /serves the live chain 4663, not a fork\. Run again with --chain 4663/);
  await assert.rejects(connect(live, "1"), /--chain 1 is not the chain the RPC serves \(4663\)/);
  assert.equal((await connect(live, "4663")).fork, false);
  assert.equal((await connect(await rpc(4663, "anvil/v1.5.1"), undefined)).fork, true);
  await assert.rejects(connect(await rpc(1, "anvil/v1.5.1"), "1"), /Shipped's job registry is on Robinhood Chain, 4663/);
});

test("every transaction is printed in full, and a dry run checks the first against the chain and signs nothing", async () => {
  const account = privateKeyToAccount(generatePrivateKey());
  const { plan } = openPlan({ worker: account.address, client: CLIENT, reviewer: REVIEWER, price: 10_000_000n, deadline: NOW + 86_400, now: NOW });
  const said: string[] = [];
  const checked: unknown[] = [];
  const reads = { call: async (request: unknown) => (checked.push(request), { data: "0x" }) };
  const sent = await carry([plan], { reads: reads as never, account, rpc: "http://127.0.0.1:1", dryRun: true, say: (line) => said.push(line) });
  assert.deepEqual(sent, []);
  const text = said.join("\n");
  assert.match(text, new RegExp(`Open the job:\\n  from ${account.address}\\n  to   ${DEEDS} \\(Shipped's job registry\\)\\n  call create\\(\\{"title":"Shipped Agents job"`));
  assert.ok(text.includes(`  data ${plan.data}`), "the exact bytes it would send");
  assert.match(text, /Dry run: nothing was signed and nothing was sent\./);
  assert.deepEqual(checked, [{ account: account.address, to: DEEDS, data: plan.data }]);
  assert.equal(describe(plan), said[0]);
  await assert.rejects(carry([plan], { reads: { call: async () => Promise.reject(new Error("execution reverted: TooEarly")) } as never, account, rpc: "http://127.0.0.1:1", dryRun: true, say: () => {} }), /The chain would refuse open the job now: execution reverted: TooEarly/);
});

function chain(steps: Step[]): Line[] {
  const lines: Line[] = [];
  for (const step of steps) {
    const draft = { ...step, seq: lines.length, at: NOW + lines.length, prev: lines.at(-1)?.hash ?? zeroHash };
    lines.push({ ...draft, hash: hashJson(draft) } as Line);
  }
  return lines;
}

/** A finished panel's folder: its schedule, one start's record and report, and the combined report's words. */
function panel(): string {
  const out = scratch();
  const origin = "https://fir.example.com";
  const schedule = { id: "fir-2026-12", product: "Fir Markets", docsUrl: `${origin}/docs`, endpoints: [{ method: "GET", url: `${origin}/v1/price`, what: "the latest USD price" }], payees: [CLIENT], networks: ["eip155:8453"] };
  const tx = `0x${"ab".repeat(32)}` as Hash;
  const transcript = chain([
    { type: "brief", text: "brief" },
    { type: "tool_call", id: "t1", name: "http_request", input: { method: "GET", url: `${origin}/v1/price?symbol=ETH` } },
    { type: "tool_result", id: "t1", name: "http_request", ok: true, output: { status: 200, contentType: "application/json", body: '{"usd":"3141.59"}', paid: { amount: "0.05 USDC", chain: "Base", to: CLIENT, status: "settled", tx }, refused: null } },
  ]);
  mkdirSync(join(out, "starts"));
  writeFileSync(join(out, "schedule.json"), JSON.stringify(schedule));
  writeFileSync(join(out, "starts", "start-1.record.json"), JSON.stringify({ model: "claude-opus-5-5" }));
  writeFileSync(join(out, "starts", "start-1.report.json"), JSON.stringify({ deliverable: { summary: "s", body: "b", stuck: [], payments: [{ mark: "commissioned", product: null, chainId: 8453, amount: "50000", asset: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", to: CLIENT, via: null, purpose: "p", tx, status: "settled" }], ledgerHead: tx }, transcript }));
  writeFileSync(join(out, "combined.json"), JSON.stringify({ title: "Fir Markets: one cold start", summary: "One cold start.", body: "## Result", stuck: [] }));
  return out;
}

test("step one is sealed once for its job and read back after, so the hash posted on chain never changes", () => {
  const out = panel();
  const job: HandJob = { jobId: "12", client: CLIENT, reviewer: REVIEWER, worker: WORKER, price: "1000000000", bond: "100000000", deadline: NOW + 86_400, reviewWindow: REVIEW_WINDOW, opened: { tx: zeroHash, block: "1" } };
  const first = sealedFor(out, job, "42", NOW);
  const again = sealedFor(out, job, "other", NOW + 600);
  assert.deepEqual([first.fresh, again.fresh], [true, false]);
  assert.equal(again.stepOneHash, first.stepOneHash);
  assert.deepEqual(checkDelivery(first.stepOne, first.sealed), []);
  const doc = JSON.parse(first.stepOne) as { jobId: string; client: Address; agentWallet: Address; agentId: string; outcome: { onTime: boolean }; counts: { requests: number; payments: number } };
  assert.deepEqual([doc.jobId, doc.client, doc.agentWallet, doc.agentId, doc.outcome.onTime, doc.counts.requests, doc.counts.payments], ["12", CLIENT, WORKER, "42", true, 1, 1]);
  rmSync(join(out, "combined.json"));
  rmSync(join(out, "delivery"), { recursive: true });
  assert.throws(() => sealedFor(out, job, "42", NOW), /No combined report/);
});

test("each ending says what to do next and what the client gets, and the report goes out only once an acceptance is 20 blocks deep", () => {
  const job: HandJob = { jobId: "12", client: CLIENT, reviewer: REVIEWER, worker: WORKER, price: "1000000000", bond: "100000000", deadline: NOW, reviewWindow: REVIEW_WINDOW, opened: { tx: zeroHash, block: "1" } };
  const say = (ending: Ending, owed = 0n, now = NOW - 86_400) => nextOf(ending, job, { refundableAt: NOW + REVIEW_WINDOW, owed, now }).join("\n");
  assert.match(say("awaiting_funds"), /Waiting for the client to fund 1000 USDG/);
  assert.match(say("awaiting_bond"), /ops\/hand\/bond\.ts/);
  // Funded too late to run the panel by the delivery date: the job is given up and the client paid back.
  assert.match(say("awaiting_bond", 0n, NOW - 1_800), /funded too late[\s\S]*ops\/hand\/concede\.ts, which returns the client's payment in full/);
  assert.match(say("awaiting_funds", 0n, NOW - 1_800), /Ask the client for a new delivery date/);
  assert.match(say("working"), /ops\/hand\/deliver\.ts/);
  assert.match(say("accepting"), /Wait until the acceptance is 20 blocks deep/);
  assert.doesNotMatch(say("accepting"), /sealed\.json/, "nothing is handed over before then");
  assert.match(say("accepted", 1_089_000_000n), /send the client and the reviewer the full report: report\.md to read and delivery\/sealed\.json[\s\S]*collect 1089 USDG/);
  for (const ending of ["rejected", "invalid", "silence"] as const) assert.match(say(ending), /the report stays sealed[\s\S]*Step one stays with the client|The report stays sealed; step one stays with the client/i);
  assert.match(say("rejected"), /credited its payment and our bond/);
  assert.match(say("silent"), /ops\/hand\/settle\.ts[\s\S]*refunded its payment in full/);
});
