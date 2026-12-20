import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { keccak256, stringToBytes, zeroHash } from "viem";
import { canonical } from "@shippedcalls/sdk";
import { offlineChecks, UNATTESTED, verdictOf } from "../src/client/report.ts";
import { envelopeOf } from "../src/envelope.ts";
import type { Egress } from "../src/runner/wire.ts";
import { runnerPartOf } from "../src/runner/part.ts";
import { transcript } from "../src/transcript.ts";
import { RECORD, REPORTED } from "../src/workroom/wording.ts";
import { summarize } from "../web/verdict.ts";

/**
 * What verification says of a runner hire's report: its test machine section is checked against the record, and the
 * work on that machine, which no attestation covers, is listed as not checked, in the library and in the report panel.
 */

const BRIEF = "Clone the repository, run its test suite and report every failing test with its output.";

const WALLET = "0x00000000000000000000000000000000000fa11e";
const EGRESS: Egress = { hosts: [{ host: "app.example.com", port: 443, connections: 2, bytesIn: 4_000, bytesOut: 900 }], refused: [], bytesIn: 4_000, bytesOut: 900 };

/** A runner run's report, as its worker writes it: a workroom on the test machine, one browser step and its network. */
function runnerReport() {
  const dir = mkdtempSync(join(tmpdir(), "sa-client-runner-"));
  try {
    const id = "6d1f2c3e-4b5a-4c7d-8e9f-0a1b2c3d4e5f";
    const client = "0x0000000000000000000000000000000000000c11";
    const tx = transcript(join(dir, `${id}.jsonl`));
    tx.add({ type: "brief", text: BRIEF });
    tx.add({ type: "workroom", instance: "room-1", limits: {}, wallet: WALLET });
    tx.add({ type: "tool_call", id: "call-0", name: "browser", input: { action: "open", session: "home", viewport: "desktop" } });
    tx.add({ type: "tool_result", id: "call-0", name: "browser", ok: true, output: { step: 1 } });
    tx.add({ type: "model", text: "Tested the sign-up flow.", stop: "end_turn" });
    tx.add({ type: "archive", instance: "room-1", size: 0, sha256: null, entries: 0, skipped: 0 });
    tx.add({ type: "workroom_closed", instance: "room-1", why: "ended", destroyed: true, tries: 1, egress: EGRESS });
    const workroom = { record: RECORD, reported: REPORTED, files: null, filesNote: null };
    const deliverable = { format: "shipped-agents/deliverable/v1", heading: `Delivered for ${client}`, taskId: id, product: "run", agentId: "7", agentWallet: "0x0000000000000000000000000000000000000a11", client, engagementId: null, jobId: null, termsHash: zeroHash, summary: "The sign-up flow works.", body: "# Result\n\nIt works.", stuck: [], payments: [], transcriptHead: tx.head(), ledgerHead: zeroHash, deliveredAt: 1_800_000_000, workroom, runner: runnerPartOf(tx.lines()) };
    const deliverableHash = keccak256(stringToBytes(canonical(deliverable)));
    tx.add({ type: "deliver", deliverable: deliverableHash });
    const reportData = keccak256(stringToBytes(canonical({ deliverableHash, transcriptHead: tx.head() })));
    const raw = canonical({ format: "shipped-agents/report/v1", deliverable, deliverableHash, transcript: tx.lines(), attestation: { type: "dev", quote: null, attestation: null, reportData } });
    return { raw, envelope: envelopeOf(raw), task: { id, product: "run" as const, agentId: "7", client, jobId: null, engagementId: null } };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("a runner report's verification passes its test machine section and lists the machine's work as not checked, which the report panel labels and says apart", () => {
  const { raw, envelope, task } = runnerReport();
  const offline = offlineChecks(raw, envelope, { task });
  const runner = offline.checks.find((c) => c.name === "runner");
  assert.equal(runner?.ok, true, runner?.detail);
  assert.deepEqual(offline.notChecked, [{ ...UNATTESTED }]);
  assert.equal(UNATTESTED.detail, "The browser and shell work ran on Shipped's test machine, outside the attested enclave, so no attestation covers it. Its screenshots, recordings and command records are as that machine reported them.");

  const s = summarize(verdictOf(offline.checks, offline.notChecked, []));
  const row = (name: string) => s.rows.find((r) => r.name === name);
  assert.deepEqual([row("runner")?.label, row("runner")?.status], ["The test machine section matches the work log", "passed"]);
  assert.deepEqual([row("test_machine")?.label, row("test_machine")?.status, row("test_machine")?.detail], ["The test machine's work, outside the attestation", "not checked", UNATTESTED.detail]);
  assert.ok(s.rows.indexOf(row("runner")!) < s.rows.indexOf(row("test_machine")!), "the machine's work reads after its section");
  assert.equal(s.sub, "Every check was made, and every one passed. The browser and shell work ran on Shipped's test machine, outside the attested enclave, and no check covers it.");
  const other = summarize(verdictOf(offline.checks, [...offline.notChecked, { name: "intel", detail: "Not here." }], []));
  assert.match(other.sub, /^1 item could not be checked here\./, "the machine's work is no item this browser could not check");
});
