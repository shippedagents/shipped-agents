import { after, test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { bytesToHex, ContractFunctionExecutionError, ContractFunctionRevertedError, encodeAbiParameters, encodeEventTopics, getAddress, hexToBytes, HttpRequestError, keccak256, parseAbiItem, stringToBytes, TransactionReceiptNotFoundError, zeroHash, type Address, type Hash, type Hex, type PublicClient } from "viem";
import { canonical } from "@shippedcalls/sdk";
import { submitHash, withdrawHash } from "../src/catalog.ts";
import { contentHash } from "../src/client/messages.ts";
import { chainChecks, deliverableReportData, enclaveChecks, offlineChecks, parseReport, quoteFields, verdictOf, type Report } from "../src/client/report.ts";
import { openEnclave } from "../src/enclave.ts";
import { checkReport, envelopeOf } from "../src/envelope.ts";
import { parseQuote, reportDataOf } from "../src/evidence.ts";
import { catalogMessage, seatMessage } from "../src/signing.ts";
import { catalogMessage as deskCatalogMessage, seatMessage as deskSeatMessage } from "../src/skills/signed.ts";
import { transcript, type Line } from "../src/transcript.ts";
import { ENCLAVE_COVERS, TRUST } from "../src/runner/wording.ts";

const dir = mkdtempSync(join(tmpdir(), "sa-iface-report-"));
after(() => rmSync(dir, { recursive: true, force: true }));

const task = { id: "6f1c0b8e-1111-4111-8111-111111111111", product: "job" as const, agentId: "12", client: "0x00000000000000000000000000000000000000C1", jobId: "77", engagementId: "5" };

/** A report built the way the worker builds one. */
async function made(attest?: (data: Hash) => Promise<{ type: string; quote: Hex | null; attestation: Hex | null }>) {
  const enclave = await openEnclave({ dataDir: dir, dev: true });
  const tx = transcript(join(dir, `${crypto.randomUUID()}.jsonl`));
  tx.add({ type: "brief", text: "Find the five largest x402 sellers on Base." });
  tx.add({ type: "tool_call", id: "c1", name: "http_request", input: { url: "https://api.example.com" } });
  tx.add({ type: "tool_result", id: "c1", name: "http_request", ok: true, output: { status: 200 } });
  const deliverable = { format: "shipped-agents/deliverable/v1", heading: "Market scan", taskId: task.id, product: task.product, agentId: task.agentId, agentWallet: "0x00000000000000000000000000000000000000a1", client: task.client, engagementId: task.engagementId, jobId: task.jobId, termsHash: `0x${"aa".repeat(32)}`, summary: "Five sellers, with sources.", body: "# The confidential body", stuck: [], payments: [], transcriptHead: tx.head(), ledgerHead: zeroHash, deliveredAt: 1_800_000_000 };
  const deliverableHash = keccak256(stringToBytes(canonical(deliverable)));
  tx.add({ type: "deliver", deliverable: deliverableHash });
  const reportData = keccak256(stringToBytes(canonical({ deliverableHash, transcriptHead: tx.head() })));
  const attestation = await (attest ?? enclave.attest)(reportData);
  const report = canonical({ format: "shipped-agents/report/v1", deliverable, deliverableHash, transcript: tx.lines(), attestation: { ...attestation, reportData } });
  return { report, envelope: envelopeOf(report) };
}

const failed = (checks: { name: string; ok: boolean }[]) => checks.filter((c) => !c.ok).map((c) => c.name);
const transferEvent = parseAbiItem("event Transfer(address indexed from, address indexed to, uint256 value)");

test("a report as delivered passes every offline check, and matches the desk's own envelope check", async () => {
  const { report, envelope } = await made();
  const { checks } = offlineChecks(report, envelope, { task, termsHash: `0x${"aa".repeat(32)}` });
  assert.deepEqual(failed(checks), []);
  assert.deepEqual(checks.map((c) => c.name), ["envelope", "deliverable", "transcript", "attestation", "task", "terms"]);
  assert.deepEqual(checkReport(report, envelope), []);
});

test("each kind of tampering fails the check that names it, as the desk's checker agrees", async () => {
  const { report, envelope } = await made();
  const parsed = JSON.parse(report) as { deliverable: Record<string, unknown>; deliverableHash: Hash; transcript: Line[]; attestation: Record<string, unknown> };
  const rewrite = (change: (r: typeof parsed) => void) => {
    const copy = structuredClone(parsed);
    change(copy);
    return canonical(copy);
  };
  const cases: [string, string, string[]][] = [
    ["an edited body", report.replace("confidential", "edited"), ["envelope", "deliverable"]],
    ["a dropped transcript line", rewrite((r) => r.transcript.splice(1, 1)), ["envelope", "transcript"]],
    ["an edited tool result", rewrite((r) => ((r.transcript[2] as { output: unknown }).output = { status: 500 })), ["envelope", "transcript"]],
    ["another attestation", rewrite((r) => (r.attestation.reportData = `0x${"01".repeat(32)}`)), ["envelope", "attestation"]],
    ["a deliverable rehashed after an edit", rewrite((r) => {
      r.deliverable.summary = "Seven sellers.";
      r.deliverableHash = keccak256(stringToBytes(canonical(r.deliverable)));
    }), ["envelope", "transcript", "attestation"]],
  ];
  for (const [what, tampered, names] of cases) {
    const { checks } = offlineChecks(tampered, envelope, { task });
    assert.deepEqual(failed(checks), names, what);
    assert.ok(checkReport(tampered, envelope).length > 0, `the desk's checker also refuses ${what}`);
  }
  assert.deepEqual(failed(offlineChecks(report, envelope, { task: { ...task, id: "6f1c0b8e-2222-4222-8222-222222222222" } }).checks), ["task"], "another task's report");
  assert.deepEqual(failed(offlineChecks(report, envelope, { task, termsHash: `0x${"bb".repeat(32)}` }).checks), ["terms"], "other terms");
  assert.deepEqual(failed(offlineChecks("not json", envelope, { task }).checks), ["envelope"]);
});

test("signed messages and content hashes are byte for byte the ones the seat-skill, secret and catalog routes check", () => {
  assert.equal(seatMessage("12", "https://desk.test", 5, "0xab"), deskSeatMessage("12", "https://desk.test", 5, "0xab"));
  assert.equal(catalogMessage("gas", "https://desk.test", 5, "0xab"), deskCatalogMessage("gas", "https://desk.test", 5, "0xab"));
  const text = "Draft the weekly note. Ünïcode and emoji 📈 included.";
  assert.equal(contentHash.message(text), `0x${createHash("sha256").update(text).digest("hex")}`);
  const product = { id: "gas", name: "Gas", description: "Gas data.", site: "https://gas.example", owner: "0x00000000000000000000000000000000000000C1", payees: [] };
  const bundle = { files: [{ path: "SKILL.md", content: "LS0t" }] };
  assert.equal(contentHash.submitProduct(product, bundle), submitHash(product, bundle as never));
  assert.equal(contentHash.withdrawProduct("gas"), withdrawHash("gas"));
});

const fixture = JSON.parse(readFileSync(join(import.meta.dirname, "fixtures", "dstack", "evidence-v1.json"), "utf8")) as { quote: Hex };

test("the quote reader agrees with the desk's quote parser, and report data carries the deliverable tag", () => {
  const ours = quoteFields(fixture.quote);
  const theirs = parseQuote(fixture.quote);
  assert.deepEqual(ours.reportData, theirs.reportData);
  assert.deepEqual(ours.mrTd, theirs.mrTd);
  assert.deepEqual(ours.rtmrs, theirs.rtmrs);
  const data = `0x${"5a".repeat(32)}` as Hash;
  assert.deepEqual(deliverableReportData(data), reportDataOf(data, "deliverable"));
  assert.throws(() => quoteFields("0x0400"), /too short/);
});

test("a development attestation fails unless unattested reports are allowed, and then it is a warning", async () => {
  const { report } = await made();
  const strict = await enclaveChecks(parseReport(report), { evidence: null, allowUnattested: false });
  assert.deepEqual(failed(strict.checks), ["enclave"]);
  assert.equal(verdictOf(strict.checks, strict.notChecked, strict.warnings, strict.excused).ok, false);
  const allowed = await enclaveChecks(parseReport(report), { evidence: null, allowUnattested: true });
  const verdict = verdictOf(allowed.checks, allowed.notChecked, allowed.warnings, allowed.excused);
  assert.equal(verdict.ok, true);
  assert.match(verdict.warnings[0]!, /development runtime/);
});

test("a TDX attestation is held to its report data, the agent's recorded runtime and Intel's verdict", async () => {
  const quoteFor = (data: Hash) => {
    const bytes = hexToBytes(fixture.quote);
    bytes.set(deliverableReportData(data), 48 + 520);
    return bytesToHex(bytes);
  };
  const { report } = await made(async (data) => ({ type: "tdx", quote: quoteFor(data), attestation: null }));
  const parsed = parseReport(report);
  const served = readFileSync(join(import.meta.dirname, "fixtures", "dstack", "evidence-v1.json"), "utf8");
  const evidence = { served, recordedHash: keccak256(stringToBytes(served)) };

  const unverified = await enclaveChecks(parsed, { evidence, allowUnattested: false });
  assert.deepEqual(unverified.checks.map((c) => [c.name, c.ok]), [["enclave", true], ["runtime", true]]);
  assert.deepEqual(unverified.notChecked.map((c) => c.name), ["release", "intel"], "Intel's collateral and the release's approval are not checked without a verifier and Base, and are not passed either");
  assert.match(unverified.notChecked[0]!.detail, /^No Base RPC was given, so whether the app's contract 0x[0-9a-fA-F]{40} on Base approved release 0x[0-9a-f]{64} when the report was delivered was not read\./);

  const verified = await enclaveChecks(parsed, { evidence, allowUnattested: false, verifyQuote: async () => ({ ok: true, status: "UpToDate", advisories: [] }) });
  assert.deepEqual(failed(verified.checks), []);
  assert.deepEqual(verified.notChecked.map((c) => c.name), ["release"]);
  const refused = await enclaveChecks(parsed, { evidence, allowUnattested: false, verifyQuote: async () => ({ ok: false, status: "OutOfDate", advisories: ["INTEL-SA-00837"] }) });
  assert.deepEqual(failed(refused.checks), ["intel"]);

  const swapped = await enclaveChecks(parsed, { evidence: { served, recordedHash: zeroHash }, allowUnattested: false });
  assert.deepEqual(failed(swapped.checks), ["runtime"], "evidence the registry does not record");

  const elsewhere = JSON.parse(served) as { quote: Hex };
  const other = hexToBytes(elsewhere.quote);
  other[48 + 136] = other[48 + 136]! ^ 0xff;
  const moved = canonical({ ...elsewhere, quote: bytesToHex(other) });
  const measured = await enclaveChecks(parsed, { evidence: { served: moved, recordedHash: keccak256(stringToBytes(moved)) }, allowUnattested: false });
  assert.deepEqual(failed(measured.checks), ["runtime"], "a quote measured differently from the agent's runtime");

  // On a runner report the line says what the attestation covers, and no more.
  assert.equal(unverified.checks[0]!.detail, "The TDX quote carries this report's data under the deliverable tag.");
  const machine = await enclaveChecks({ ...parsed, deliverable: { ...parsed.deliverable, runner: { trust: TRUST } as Report["deliverable"]["runner"] } }, { evidence, allowUnattested: false });
  assert.deepEqual(machine.checks[0], { name: "enclave", ok: true, detail: ENCLAVE_COVERS });
  assert.equal(ENCLAVE_COVERS, "The TDX quote carries this report's data under the deliverable tag, for the agent's work in the enclave and the report as signed. The test machine's work is listed under not checked.");

  const { report: misbound } = await made(async () => ({ type: "tdx", quote: quoteFor(`0x${"77".repeat(32)}`), attestation: null }));
  assert.deepEqual(failed((await enclaveChecks(parseReport(misbound), { evidence, allowUnattested: false })).checks), ["enclave"], "a quote over other report data");
});

test("payments are read on their own chain and from the wallet that paid; a read that fails is not checked, not failed", async () => {
  const agentWallet = getAddress("0x00000000000000000000000000000000000000a1");
  const card = getAddress("0x00000000000000000000000000000000000000ca");
  const shop = getAddress("0x00000000000000000000000000000000000000b1");
  const usdg = getAddress("0x00000000000000000000000000000000000000d6");
  const tx = (n: number) => `0x${n.toString(16).padStart(64, "0")}` as Hash;
  const transferLog = (from: Address, to: Address, value: bigint, logIndex: number) => ({ address: usdg, logIndex, topics: encodeEventTopics({ abi: [transferEvent], eventName: "Transfer", args: { from, to } }), data: encodeAbiParameters([{ type: "uint256" }], [value]) });
  const receipts = new Map<Hash, { status: "success"; logs: ReturnType<typeof transferLog>[] }>([
    [tx(1), { status: "success", logs: [transferLog(agentWallet, shop, 2_000_000n, 0)] }],
    [tx(2), { status: "success", logs: [transferLog(card, shop, 5_000_000n, 3)] }],
  ]);
  let down = false;
  const reads = {
    getTransactionReceipt: async ({ hash }: { hash: Hash }) => {
      if (down) throw new HttpRequestError({ url: "https://rpc.example", status: 503 });
      const receipt = receipts.get(hash);
      if (!receipt) throw new TransactionReceiptNotFoundError({ hash });
      return receipt;
    },
    readContract: async () => {
      if (down) throw new HttpRequestError({ url: "https://rpc.example", status: 429 });
      throw new ContractFunctionExecutionError(new ContractFunctionRevertedError({ abi: [], functionName: "getEngagement", message: "execution reverted" }), { abi: [], functionName: "getEngagement" });
    },
  } as unknown as PublicClient;
  const payment = (p: Partial<Report["deliverable"]["payments"][number]>) => ({ mark: "earned", product: "shop", chainId: 4663, amount: "2000000", asset: usdg, to: shop, via: null, purpose: "data", tx: tx(1), status: "settled", ...p });
  const report = (payments: ReturnType<typeof payment>[], engagementId: string | null = null) => ({ deliverable: { agentId: "12", agentWallet, client: task.client, engagementId, jobId: null, termsHash: `0x${"aa".repeat(32)}`, payments } }) as unknown as Report;
  const check = (r: Report) => chainChecks("", "", r, "public", { reads, chainId: 4663, registry: getAddress("0x00000000000000000000000000000000000000e9") });

  const mixed = await check(report([payment({}), payment({ chainId: 8453, tx: tx(9), asset: getAddress("0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913") }), payment({ amount: "5000000", via: card, tx: tx(2) })]));
  assert.deepEqual(mixed.checks.map((c) => [c.name, c.ok]), [["payments", true]], mixed.checks[0]?.detail);
  assert.deepEqual(mixed.notChecked.map((c) => c.name), ["other_chains"]);
  assert.match(mixed.notChecked[0]!.detail, /^1 settled payment is on chain 8453, which this check does not read\./);
  assert.ok(mixed.warnings.some((w) => w.includes("card wallet")));
  assert.equal(verdictOf(mixed.checks, mixed.notChecked, mixed.warnings).ok, true, "a report paid on Base and by card is not a failed report");

  const notFromCard = await check(report([payment({ amount: "5000000", tx: tx(2) })]));
  assert.match(notFromCard.checks[0]!.detail, /holds no transfer of 5000000 from the agent/);
  assert.deepEqual(failed((await check(report([payment({}), payment({})]))).checks), ["payments"], "one transfer backs one payment");
  assert.deepEqual(failed((await check(report([payment({ tx: tx(7) })]))).checks), ["payments"], "a transaction the chain does not have");
  assert.deepEqual(failed((await check(report([], "5"))).checks), ["engagement"], "an engagement the registry refuses");

  down = true;
  const unread = await check(report([payment({})], "5"));
  assert.deepEqual(unread.checks, []);
  assert.deepEqual(unread.notChecked.map((c) => c.name), ["engagement", "payments"]);
  assert.equal(verdictOf(unread.checks, unread.notChecked, unread.warnings).ok, true, "an RPC that is down fails nothing");
});

test("the client core imports nothing that needs Node, so it runs in a browser", () => {
  const root = resolve(import.meta.dirname, "..", "src");
  const allowed = new Set(["viem", "viem/accounts", "viem/actions", "zod", "@shippedcalls/sdk", "@x402/core/client", "@x402/core/http", "@x402/evm", "@x402/evm/exact/client"]);
  const seen = new Set<string>();
  const bare = new Set<string>();
  const visit = (file: string) => {
    if (seen.has(file)) return;
    seen.add(file);
    const source = readFileSync(file, "utf8");
    for (const match of source.matchAll(/^(?:import|export)\s+(?!type\b)([^;]*?)\s+from\s+"([^"]+)";/gms)) {
      const [, names, spec] = match as unknown as [string, string, string];
      if (/^\{[^}]*\}$/s.test(names.trim()) && names.replace(/[{}\s]/g, "").split(",").filter(Boolean).every((n) => n.startsWith("type"))) continue;
      if (spec.startsWith(".")) visit(resolve(dirname(file), spec));
      else bare.add(spec);
    }
    for (const match of source.matchAll(/\bimport\(\s*"([^"]+)"\s*\)/g)) bare.add(`dynamic:${match[1]}`);
  };
  visit(join(root, "client.ts"));
  assert.ok(seen.size > 5, "the walk found the client's modules");
  assert.deepEqual([...bare].filter((spec) => !allowed.has(spec)), [], "imports the browser cannot load");
});

test("a payment still open when the report was made is said as it stood: collected, handed to the seller, or not yet signed", async () => {
  const payment = (status: string) => ({ mark: "earned", product: null, chainId: 4663, amount: "1000", asset: "0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168", to: "0x00000000000000000000000000000000000000b1", via: null, purpose: "x", tx: null, status });
  const report = { deliverable: { payments: [payment("used"), payment("sent"), payment("pending"), payment("settled")], engagementId: null, jobId: null, agentId: "1" } } as unknown as Report;
  const { warnings } = await chainChecks("", "", report, "public", { reads: {} as never, chainId: 4663, registry: "0x0000000000000000000000000000000000000000" });
  assert.deepEqual(warnings, [
    "A payment of 1000 to 0x00000000000000000000000000000000000000b1 was collected: the chain showed its authorization used, and no transaction that used it was found when the report was made.",
    "A payment of 1000 to 0x00000000000000000000000000000000000000b1 was signed and handed to the seller, and not shown used when the report was made.",
    "A payment of 1000 to 0x00000000000000000000000000000000000000b1 was authorized and not yet signed when the report was made.",
  ]);
});

test("a job's evidence is looked for from its delivery to the latest posting, even when an older hash matches", async () => {
  const agentWallet = getAddress("0x00000000000000000000000000000000000000a1");
  const deeds = getAddress("0x00000000000000000000000000000000000000de");
  const raw = '{"report":"as served"}';
  const expected = keccak256(stringToBytes(raw));
  const START = 1_799_000_000;
  const deliveredBlock = 500_000n;
  const scan = (head: bigint, postings: [bigint, Hash][]) => {
    const asked: [bigint, bigint][] = [];
    const reads = {
      getBlockNumber: async () => head,
      getBlock: async ({ blockNumber }: { blockNumber: bigint }) => ({ timestamp: BigInt(START) + blockNumber * 2n }),
      getLogs: async ({ fromBlock, toBlock }: { fromBlock: bigint; toBlock: bigint }) => {
        asked.push([fromBlock, toBlock]);
        return postings.filter(([at]) => at >= fromBlock && at <= toBlock).map(([, contentHash]) => ({ args: { deedId: 77n, by: agentWallet, uri: "x", contentHash } }));
      },
    } as unknown as PublicClient;
    const report = { deliverable: { agentId: "12", agentWallet, client: task.client, engagementId: null, jobId: "77", termsHash: `0x${"aa".repeat(32)}`, payments: [], deliveredAt: START + Number(deliveredBlock) * 2 } } as unknown as Report;
    return { asked, run: () => chainChecks(raw, "", report, "public", { reads, chainId: 4663, registry: getAddress("0x00000000000000000000000000000000000000e9"), deeds }) };
  };

  const old = scan(deliveredBlock + 20_000n, [[deliveredBlock - 100n, `0x${"11".repeat(32)}`], [deliveredBlock + 40n, expected]]);
  const fresh = await old.run();
  assert.deepEqual(fresh.checks.map((c) => [c.name, c.ok]), [["evidence", true]], "interim evidence posted before the delivery does not count against it");
  const replaced = scan(deliveredBlock + 20_000n, [[deliveredBlock + 40n, expected], [deliveredBlock + 15_000n, `0x${"33".repeat(32)}`]]);
  assert.equal((await replaced.run()).checks.find((c) => c.name === "evidence")?.ok, false, "an older delivery cannot stand for a later one");
  assert.equal(old.asked[0]![0], deliveredBlock - 300n, "from ten minutes before the delivery");

  const other = scan(deliveredBlock + 20_000n, [[deliveredBlock + 40n, `0x${"22".repeat(32)}`]]);
  assert.deepEqual((await other.run()).checks.map((c) => [c.name, c.ok, c.detail]), [["evidence", false, "The evidence the agent posted on job 77 is not this report's hash."]]);
  const none = scan(deliveredBlock + 20_000n, []);
  assert.deepEqual((await none.run()).checks.map((c) => [c.name, c.ok, c.detail]), [["evidence", false, "The agent posted no evidence on job 77 since the delivery."]]);
});
