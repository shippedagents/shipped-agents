import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { bytesToHex, createTestClient, createWalletClient, hexToBytes, http, parseAbi, zeroHash, type Address, type Hash, type PublicClient } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { createClient, type Check, type Verdict } from "../src/client.ts";
import { deliverableReportData } from "../src/client/report.ts";
import { appApprovals, blockAtOrBefore, measuredRuntime } from "../src/client/runtime.ts";
import { decodeAttestation, evidenceHashOf, replayRtmr3, serialize, sha256Hex, type EvidenceDocument } from "../src/evidence.ts";
import { dstackAppRuntime } from "./fixtures/dstack-app.ts";
import { measure } from "./simulator/attestation.ts";
import { hireWorld, type HireWorld } from "./hire-world.ts";

const stock = JSON.parse(readFileSync(join(import.meta.dirname, "fixtures", "dstack", "evidence-v1.json"), "utf8")) as EvidenceDocument;

/** A release of the app: the simulator's attestation measured over a compose of its own, so its RTMR3 is its own. */
function release(name: string) {
  const appCompose = JSON.stringify({ ...JSON.parse(stock.appCompose), name });
  const attestation = measure(hexToBytes(stock.attestation!), new TextEncoder().encode(appCompose), 1);
  return { name, appCompose, composeHash: sha256Hex(appCompose), attestation, decoded: decodeAttestation(attestation) };
}
type Release = ReturnType<typeof release>;

const r1 = release("shipped-agents-r1");
const r2 = release("shipped-agents-r2");
const r3 = release("shipped-agents-r3");
const shop = privateKeyToAccount(generatePrivateKey()).address;
const appAbi = parseAbi([
  "function initialize(address initialOwner, bool disableUpgrades, bool requireTcbUpToDate, bool allowAnyDevice, bytes32 initialDeviceId, bytes32 initialComposeHash)",
  "function addComposeHashAtEpoch(uint256 epoch, bytes32 composeHash)",
  "function removeComposeHashAtEpoch(uint256 epoch, bytes32 composeHash)",
  "function advanceAppEpoch(uint256 expectedCurrentEpoch)",
]);

let h: HireWorld;
let app: Address;
let appWrite: (functionName: "initialize" | "addComposeHashAtEpoch" | "removeComposeHashAtEpoch" | "advanceAppEpoch", args: readonly unknown[]) => Promise<void>;
const recordedTx = new Map<string, Hash>();

before(async () => {
  h = await hireWorld();
  app = (await measuredRuntime(r1.decoded.eventLog)).appId!;
  const chain = h.chains.chain;
  await createTestClient({ mode: "anvil", chain, transport: http(h.w.url) }).setCode({ address: app, bytecode: dstackAppRuntime as `0x${string}` });
  const owner = h.w.accounts.owner;
  const wallet = createWalletClient({ account: owner, chain, transport: http(h.w.url) });
  appWrite = async (functionName, args) => {
    const hash = await wallet.writeContract({ address: app, abi: appAbi, functionName, args: args as never, account: owner, chain });
    const receipt = await h.w.reads.waitForTransactionReceipt({ hash });
    assert.equal(receipt.status, "success", functionName);
  };
  await appWrite("initialize", [owner.address, false, false, true, zeroHash, r1.composeHash]);
  await record(r1);
});
after(() => h.stop());

/** The agent's runtime evidence for a release, as the desk would serve it. */
const evidenceOf = (r: Release) => serialize({ ...stock, agentId: h.agentId, agentWallet: h.agent.address, composeHash: r.composeHash, appCompose: r.appCompose, quote: bytesToHex(r.decoded.quote), eventLog: r.decoded.eventLog, attestation: bytesToHex(r.attestation), createdAt: 1_800_000_000 });

/** The desk records the release as the agent's runtime, as the agent pool does at a release. */
async function record(r: Release) {
  const served = evidenceOf(r);
  const receipt = await h.w.deskWrites.setRuntime(BigInt(h.agentId), "tdx", r.composeHash, `http://desk.test/agents/${h.agentId}/evidence.json`, evidenceHashOf(served));
  h.store.agents.setEvidence(h.agentId, served);
  h.store.agents.recordRuntime({ agent_id: h.agentId, evidence_hash: evidenceHashOf(served), measurement: r.composeHash, evidence: served, tx: receipt.transactionHash, block: Number(receipt.blockNumber) });
  recordedTx.set(r.name, receipt.transactionHash);
}

/** A public run whose report the release made: its quote carries the report's data, measured as that release. */
async function runBy(r: Release) {
  const buyer = await h.client(10_000_000n);
  const client = createClient({ desk: "http://desk.test", chainId: 31337, rpc: h.w.url, wallet: buyer, fetch: h.fetcher(), maxWait: 1 });
  const { task } = await client.commissionRun({ product: "run", client: buyer.address, docsUrl: "https://docs.example.com/start", brief: "Sign up and make a first paid call using only the public docs.", visibility: "public" }, { maxPrice: "2" });
  await client.waitFor(task.id, { until: (t) => t.state === "working", interval: 20 });
  await h.deliver(task.id, {
    payments: [await h.pay(shop, 100_000n)],
    attest: async (reportData) => {
      const quote = new Uint8Array(r.decoded.quote);
      quote.set(deliverableReportData(reportData), 48 + 520);
      return { type: "tdx", quote: bytesToHex(quote), attestation: bytesToHex(r.attestation) };
    },
  });
  await h.desk.hooks.delivered(h.store.tasks.get(task.id)!);
  // Anvil mines on demand. Make sure the last block covers delivery even if the second changed after the payment.
  await h.later(0);
  return task.id;
}

/** Reads a report as anyone would from a checkout: Intel's verdict stood in for, the chain and Base read for real. */
async function read(taskId: string, { base = true } = {}) {
  const reader = createClient({ desk: "http://desk.test", chainId: 31337, rpc: h.w.url, fetch: h.fetcher(), verifyQuote: async () => ({ ok: true, status: "UpToDate", advisories: [] }), ...(base ? { base: { transport: http(h.w.url), chainId: 31337 } } : {}) });
  return (await reader.report(taskId)).verdict;
}
const named = (verdict: Verdict, name: string): (Check & { made: boolean }) | null => {
  const made = verdict.checks.find((c) => c.name === name);
  if (made) return { ...made, made: true };
  const not = verdict.notChecked.find((c) => c.name === name);
  return not ? { ...not, ok: false, made: false } : null;
};
const later = () => new Promise((resolve) => setTimeout(resolve, 1_100));

test("a report from the current release passes runtime and release, and nothing is left unchecked", async () => {
  const verdict = await read(await runBy(r1));
  assert.deepEqual(verdict.failures, [], JSON.stringify(verdict.checks));
  assert.deepEqual(verdict.notChecked, []);
  assert.equal(named(verdict, "runtime")?.detail, "The quote's MRTD and RTMR0-3 equal those of the agent's recorded runtime: the same image, configuration and app.");
  assert.match(named(verdict, "release")!.detail, new RegExp(`^The app's contract ${app} on Base approved release ${r1.composeHash} when the report was delivered, .+Z \\(Base block \\d+, app key epoch 0\\), and still does\\.$`));
});

let fromR1: string;
test("a report from an earlier approved release still verifies after the next release, and says so once its approval is removed", async () => {
  fromR1 = await runBy(r1);
  await appWrite("addComposeHashAtEpoch", [0n, r2.composeHash]);
  await record(r2);

  const afterRelease = await read(fromR1);
  assert.deepEqual(afterRelease.failures, [], JSON.stringify(afterRelease.checks));
  assert.deepEqual(afterRelease.notChecked, []);
  assert.match(named(afterRelease, "runtime")!.detail, new RegExp(`^The quote's MRTD and RTMR0-3 equal those of a runtime the agent recorded on the Engagement Registry on .+Z, before its current one \\(transaction ${recordedTx.get(r1.name)}\\): the same image, configuration and app\\.$`));
  assert.match(named(afterRelease, "release")!.detail, /, and still does\.$/);

  await later();
  await appWrite("removeComposeHashAtEpoch", [0n, r1.composeHash]);
  const afterRemoval = await read(fromR1);
  assert.deepEqual(afterRemoval.failures, [], "a report delivered while its release was approved still verifies");
  assert.deepEqual(afterRemoval.notChecked, []);
  assert.match(named(afterRemoval, "release")!.detail, new RegExp(`approved release ${r1.composeHash} when the report was delivered, .+\\. Its approval was removed later, so that release may no longer receive the app's keys; the report was delivered while it was approved\\.$`));
  assert.ok(afterRemoval.warnings.includes(`The release that made this report, ${r1.composeHash}, is no longer approved by the app's contract. It was approved when the report was delivered.`));
});

test("a report delivered after its release's approval was removed fails release", async () => {
  await later();
  const verdict = await read(await runBy(r1));
  assert.deepEqual(verdict.failures, ["release"]);
  assert.equal(named(verdict, "runtime")?.ok, true, "the runtime is still one the agent recorded");
  assert.match(named(verdict, "release")!.detail, new RegExp(`^The app's contract ${app} on Base did not approve release ${r1.composeHash} when the report was delivered, .+\\. It does not approve it now either\\.$`));
});

test("a report from a release the app never approved fails release, even though the agent recorded its runtime", async () => {
  await record(r3);
  const verdict = await read(await runBy(r3));
  assert.deepEqual(verdict.failures, ["release"]);
  assert.match(named(verdict, "release")!.detail, new RegExp(`did not approve release ${r3.composeHash} when the report was delivered, .+\\. It does not approve it now either\\.$`));
});

test("approvals are read at the app key epoch current at delivery", async () => {
  await record(r2);
  await appWrite("addComposeHashAtEpoch", [0n, r3.composeHash]);
  await appWrite("addComposeHashAtEpoch", [1n, r2.composeHash]);
  await appWrite("advanceAppEpoch", [0n]);
  const verdict = await read(await runBy(r2));
  assert.deepEqual(verdict.failures, [], JSON.stringify(verdict.checks));
  assert.match(named(verdict, "release")!.detail, /app key epoch 1\), and still does\.$/);
  const only0 = await runBy(r3);
  assert.match(named(await read(only0), "release")!.detail, /^The app's contract .+ did not approve release .+ \(Base block \d+, app key epoch 1\)\. /, "approved at epoch 0 only, so not by the epoch in force");
});

test("a runtime the desk serves that the agent never recorded fails runtime, and without Base the release is not checked", async () => {
  const fromR2 = await runBy(r2);
  const withoutBase = await read(fromR2, { base: false });
  assert.deepEqual(withoutBase.failures, []);
  assert.match(named(withoutBase, "release")!.detail, /^No Base RPC was given, so whether the app's contract .+ approved release .+ when the report was delivered was not read\./);

  // The desk claims r1's evidence, altered, was recorded by r1's transaction.
  const forged = evidenceOf(r1).replace('"createdAt":1800000000', '"createdAt":1800000001');
  h.store.db.prepare("update agent_runtimes set evidence = ? where agent_id = ? and tx = ?").run(forged, h.agentId, recordedTx.get(r1.name)!);
  const verdict = await read(fromR1);
  assert.deepEqual(verdict.failures, ["runtime"]);
  assert.match(named(verdict, "runtime")!.detail, /did not record the runtime evidence that matches the report for agent \d+ on the Engagement Registry: the desk serves a runtime the agent never recorded\.$/);
  assert.equal(named(verdict, "release")?.made, false);
});

test("RTMR3 replayed in the reader agrees with the desk's own replay and the quote, and names the compose hash and app", async () => {
  for (const r of [r1, r2]) {
    const measured = await measuredRuntime(r.decoded.eventLog);
    assert.deepEqual(measured.rtmr3, new Uint8Array(replayRtmr3(r.decoded.eventLog)));
    assert.deepEqual(measured.rtmr3, new Uint8Array(r.decoded.quote.slice(48 + 472, 48 + 520)));
    assert.equal(measured.composeHash, r.composeHash);
    assert.equal(measured.appId, app);
  }
});

test("the latest approval cannot stand in for delivery while Base is behind", async () => {
  const approvals = appApprovals({
    getBlock: async () => ({ number: 10n, timestamp: 1_000n }),
    getCode: async () => "0x01",
    readContract: async ({ functionName }: { functionName: string }) => functionName === "currentAppEpoch" ? 0n : true,
  } as unknown as PublicClient);
  await assert.rejects(approvals(app, r1.composeHash, 1_001), /latest Base block predates delivery/);
  const approval = await approvals(app, r1.composeHash, 1_000);
  assert.deepEqual([approval.block, approval.allowed], [10n, true]);
});

test("the block at a time is found by its timestamp, however the chain spaces its blocks", async () => {
  const chainOf = (stamps: number[]) => {
    let reads = 0;
    const client = {
      getBlock: async ({ blockNumber }: { blockNumber?: bigint } = {}) => {
        reads++;
        const n = blockNumber ?? BigInt(stamps.length - 1);
        return { number: n, timestamp: BigInt(stamps[Number(n)]!) };
      },
    } as unknown as PublicClient;
    return { client, reads: () => reads };
  };
  const even = chainOf(Array.from({ length: 1_000_000 }, (_, i) => 1_700_000_000 + 2 * i));
  assert.deepEqual(await blockAtOrBefore(even.client, 1_700_000_000 + 2 * 123_456 + 1), { number: 123_456n, timestamp: 1_700_000_000 + 2 * 123_456 });
  assert.ok(even.reads() < 12, `${even.reads()} reads for evenly spaced blocks`);
  const uneven = chainOf(Array.from({ length: 100_000 }, (_, i) => 1_700_000_000 + (i < 99_000 ? i : 99_000 + (i - 99_000) * 5_000)));
  const at = 1_700_000_000 + 50_000;
  assert.deepEqual(await blockAtOrBefore(uneven.client, at), { number: 50_000n, timestamp: at });
  assert.ok(uneven.reads() < 80, `${uneven.reads()} reads for unevenly spaced blocks`);
  assert.equal(await blockAtOrBefore(even.client, 1_600_000_000), null, "before the chain began");
  assert.deepEqual(await blockAtOrBefore(even.client, 1_900_000_000), { number: 999_999n, timestamp: 1_700_000_000 + 2 * 999_999 }, "after the head");
});
