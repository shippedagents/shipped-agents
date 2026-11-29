import { after, test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { bytesToHex, hexToBytes, keccak256, stringToBytes, zeroHash, type Hash, type Hex } from "viem";
import { canonical } from "@shippedcalls/sdk";
import { submitHash, withdrawHash } from "../src/catalog.ts";
import { contentHash } from "../src/client/messages.ts";
import { deliverableReportData, enclaveChecks, offlineChecks, parseReport, quoteFields, verdictOf } from "../src/client/report.ts";
import { openEnclave } from "../src/enclave.ts";
import { checkReport, envelopeOf } from "../src/envelope.ts";
import { parseQuote, reportDataOf } from "../src/evidence.ts";
import { catalogMessage, seatMessage } from "../src/signing.ts";
import { catalogMessage as deskCatalogMessage, seatMessage as deskSeatMessage } from "../src/skills/signed.ts";
import { transcript, type Line } from "../src/transcript.ts";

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
  assert.equal(seatMessage("12", 5, "0xab"), deskSeatMessage("12", 5, "0xab"));
  assert.equal(catalogMessage("gas", 5, "0xab"), deskCatalogMessage("gas", 5, "0xab"));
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
  assert.deepEqual(unverified.notChecked.map((c) => c.name), ["intel"], "Intel's collateral is not checked without a verifier, and is not passed either");

  const verified = await enclaveChecks(parsed, { evidence, allowUnattested: false, verifyQuote: async () => ({ ok: true, status: "UpToDate", advisories: [] }) });
  assert.deepEqual(failed(verified.checks), []);
  assert.deepEqual(verified.notChecked, []);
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

  const { report: forged } = await made(async () => ({ type: "tdx", quote: quoteFor(`0x${"77".repeat(32)}`), attestation: null }));
  assert.deepEqual(failed((await enclaveChecks(parseReport(forged), { evidence, allowUnattested: false })).checks), ["enclave"], "a quote over other report data");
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
