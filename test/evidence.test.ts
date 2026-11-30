import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bytesToHex, hexToBytes, type Address, type Hash, type Hex } from "viem";
import { Quote } from "@phala/dcap-qvl";
import {
  ACCEPTED_TCB,
  CollateralError,
  checkEvidence,
  composeImages,
  decodeAttestation,
  eventDigest,
  evidenceHashOf,
  measuredEnvironment,
  parseQuote,
  replayRtmrs,
  reportDataOf,
  serialize,
  sha256Hex,
  verifyQuote,
  type EvidenceDocument,
  type Pins,
} from "../src/evidence.ts";
import { openEnclave } from "../src/enclave.ts";
import { bindingOf } from "../src/registry.ts";

const fixture = (name: string) => readFileSync(join(import.meta.dirname, "fixtures", "dstack", name), "utf8");
const identity: Address = "0x8004A169FB4a3325136EB29fA0ceB6D2e539a432";
const wallet: Address = "0x00000000000000000000000000000000000000a1";
const binding = bindingOf(4663, identity, 9n, wallet);
const served = { v1: fixture("evidence-v1.json"), v2: fixture("evidence-v2.json") };

const expectedFor = (text: string, pins?: Pins) => {
  const doc = JSON.parse(text) as EvidenceDocument;
  return { chainId: 4663, identityRegistry: identity, agentId: 9n, agentWallet: wallet, binding, measurement: doc.composeHash, evidenceHash: evidenceHashOf(text), pins };
};
const failed = (text: string, pins?: Pins) => checkEvidence(text, expectedFor(text, pins)).checks.filter((c) => !c.ok).map((c) => c.name);
/** A document changed and served again: its hash on chain follows it, so only the content checks can catch it. */
const edit = (text: string, change: (doc: EvidenceDocument) => void) => {
  const doc = JSON.parse(text) as EvidenceDocument;
  change(doc);
  return serialize(doc);
};
const pinsOf = (text: string): Pins => {
  const doc = JSON.parse(text) as EvidenceDocument;
  const quote = parseQuote(doc.quote!);
  const kms = doc.eventLog.find((e) => e.event === "key-provider")!;
  const id = (JSON.parse(Buffer.from(kms.event_payload, "hex").toString("utf8")) as { id: string }).id;
  const hex = (b: Uint8Array) => bytesToHex(b);
  return { composeHashes: [doc.composeHash], appIds: [doc.appId!], kmsIds: [`0x${id}`], osImages: [doc.osImageHash as Hash], boot: [{ mrtd: hex(quote.mrTd), rtmr0: hex(quote.rtmrs[0]!), rtmr1: hex(quote.rtmrs[1]!), rtmr2: hex(quote.rtmrs[2]!) }] };
};

test("evidence the simulator produced passes every offline check, for event log v1 and v2", () => {
  for (const text of [served.v1, served.v2]) {
    const { checks, open } = checkEvidence(text, expectedFor(text));
    assert.deepEqual(checks.filter((c) => !c.ok), []);
    assert.deepEqual(open.map((c) => c.name).sort(), ["allowed", "app_pinned", "boot_pinned", "envs", "kms_pinned", "os_pinned"]);
    assert.ok(open.every((c) => !c.ok), "an open item never reads as passed");
  }
  const doc = JSON.parse(served.v2) as EvidenceDocument;
  assert.ok(doc.eventLog.filter((e) => e.imr === 3).every((e) => e.version === 2 && e.preimage), "dstack wrote v2 events with preimages");
});

test("pins turn the open items into checks that pass for the deployment and fail for another", () => {
  const pins = pinsOf(served.v1);
  const { checks, open } = checkEvidence(served.v1, expectedFor(served.v1, pins));
  assert.deepEqual(checks.filter((c) => !c.ok), []);
  assert.deepEqual(open.map((c) => c.name), ["envs"]);
  const other: Pins = { composeHashes: [sha256Hex("other")], appIds: ["0x" + "11".repeat(20) as Hex], kmsIds: ["0x" + "22".repeat(91) as Hex], osImages: [sha256Hex("os")], boot: [{ ...pins.boot![0]!, rtmr1: "0x" + "33".repeat(48) as Hex }] };
  assert.deepEqual(failed(served.v1, other), ["allowed", "app_pinned", "kms_pinned", "os_pinned", "boot_pinned"]);
});

test("a changed event, compose, binding or attribute is caught", () => {
  const payload = edit(served.v1, (doc) => {
    const event = doc.eventLog.find((e) => e.event === "instance-id")!;
    event.event_payload = "00".repeat(20);
  });
  assert.ok(failed(payload).includes("event_log") && failed(payload).includes("attestation"));

  const recomputed = edit(served.v1, (doc) => {
    const event = doc.eventLog.find((e) => e.event === "compose-hash")!;
    event.event_payload = sha256Hex("services: { evil: {} }").slice(2);
    event.digest = bytesToHex(eventDigest(event)).slice(2);
  });
  assert.ok(failed(recomputed).includes("rtmr3") && failed(recomputed).includes("compose_event"));

  const compose = edit(served.v1, (doc) => {
    doc.appCompose = doc.appCompose.replace("restart: unless-stopped", "restart: always");
  });
  assert.ok(failed(compose).includes("compose"));

  const otherWallet = checkEvidence(served.v1, { ...expectedFor(served.v1), binding: bindingOf(4663, identity, 9n, "0x00000000000000000000000000000000000000b2") }).checks.filter((c) => !c.ok).map((c) => c.name);
  assert.deepEqual(otherWallet, ["binding", "report_data", "attestation"]);

  const debug = edit(served.v1, (doc) => {
    const bytes = hexToBytes(doc.quote!);
    bytes[48 + 120]! |= 1;
    doc.quote = bytesToHex(bytes);
  });
  assert.ok(failed(debug).includes("td_attributes") && failed(debug).includes("attestation"));

  const bare = edit(served.v1, (doc) => {
    doc.attestation = null;
  });
  assert.deepEqual(failed(bare), ["attestation"]);

  const vm = edit(served.v1, (doc) => {
    doc.vmConfig = doc.vmConfig!.replace(/"cpu_count":\s*\d+/, '"cpu_count":64');
  });
  assert.notEqual(vm, served.v1);
  assert.deepEqual(failed(vm), ["attestation"], "the VM configuration RTMR0 is computed from is the one dstack attested");
});

test("v2 events need their canonical preimage and v1 names may not hide a colon", () => {
  const noPreimage = edit(served.v2, (doc) => {
    delete doc.eventLog.find((e) => e.event === "app-id")!.preimage;
  });
  assert.ok(failed(noPreimage).includes("event_log"));

  const shifted = edit(served.v1, (doc) => {
    const event = doc.eventLog.find((e) => e.event === "key-provider")!;
    const payload = Buffer.from(event.event_payload, "hex").toString("utf8");
    const cut = payload.indexOf(":");
    event.event = `key-provider:${payload.slice(0, cut)}`;
    event.event_payload = Buffer.from(payload.slice(cut + 1)).toString("hex");
  });
  const shiftedEvent = (JSON.parse(shifted) as EvidenceDocument).eventLog.find((e) => e.event.startsWith("key-provider:"))!;
  assert.equal(bytesToHex(eventDigest(shiftedEvent)).slice(2), shiftedEvent.digest, "the shifted event hashes like the real one");
  assert.deepEqual(failed(shifted), ["attestation", "event_log", "runtime_events", "key_provider"]);
});

test("a second compose-hash event, an unpinned image or a setting from env fails", () => {
  const twice = edit(served.v1, (doc) => {
    doc.eventLog.push({ ...doc.eventLog.find((e) => e.event === "compose-hash")! });
  });
  assert.ok(failed(twice).includes("runtime_events") && failed(twice).includes("compose_event"));

  const reserve = (change: (file: string) => string) =>
    edit(served.v1, (doc) => {
      const compose = JSON.parse(doc.appCompose) as { docker_compose_file: string };
      compose.docker_compose_file = change(compose.docker_compose_file);
      doc.appCompose = JSON.stringify(compose);
      doc.composeHash = sha256Hex(doc.appCompose);
    });
  const tag = reserve((file) => file.replace(/image: shipped-agents\.test\/shipped-agents:simulator@sha256:[0-9a-f]+/, "image: shipped-agents.test/shipped-agents:latest"));
  assert.ok(failed(tag).includes("images_pinned"));
  const fromEnv = reserve((file) => file.replace(/SA_REVENUE_WALLET: "0x[0-9a-fA-F]+"/, "SA_REVENUE_WALLET: ${SA_REVENUE_WALLET}"));
  assert.ok(failed(fromEnv).includes("settings_measured"));
});

test("settings_measured fails when an encrypted variable can reach anything but the setting of its name", () => {
  const measured = (change: (compose: { docker_compose_file: string; allowed_envs: string[] }) => void) => {
    const text = edit(served.v1, (doc) => {
      const compose = JSON.parse(doc.appCompose) as { docker_compose_file: string; allowed_envs: string[] };
      change(compose);
      doc.appCompose = JSON.stringify(compose);
      doc.composeHash = sha256Hex(doc.appCompose);
    });
    return checkEvidence(text, expectedFor(text)).checks.find((c) => c.name === "settings_measured")!;
  };
  const desk = (lines: string) => (compose: { docker_compose_file: string }) => void (compose.docker_compose_file = compose.docker_compose_file.replace("    restart: unless-stopped\n", `    restart: unless-stopped\n${lines}`));
  const cases: [string, (compose: { docker_compose_file: string; allowed_envs: string[] }) => void, RegExp][] = [
    ["NODE_OPTIONS", (compose) => {
      compose.docker_compose_file = compose.docker_compose_file.replace("      SA_RPC_URL: ${SA_RPC_URL}\n", "      SA_RPC_URL: ${SA_RPC_URL}\n      NODE_OPTIONS: ${NODE_OPTIONS}\n");
      compose.allowed_envs.push("NODE_OPTIONS");
    }, /allowed_envs admits NODE_OPTIONS.*environment\.NODE_OPTIONS is taken from the environment/],
    ["env_file", desk("    env_file: .env\n"), /services\.shipped-agents\.env_file takes settings or code from outside the measured compose/],
    ["entrypoint", desk('    entrypoint: ["/nodejs/bin/node", "${ENTRY}"]\n'), /services\.shipped-agents\.entrypoint is taken from the environment/],
  ];
  for (const [label, change, detail] of cases) {
    const check = measured(change);
    assert.equal(check.ok, false, label);
    assert.match(check.detail, detail, label);
  }
  assert.deepEqual(measured(() => {}), { name: "settings_measured", ok: true, detail: "Every setting but the secrets is written into the measured compose, and each secret reaches only the setting of its own name." });
});

test("dstack's own attestation decodes, replays to its quote and parses like dcap-qvl", () => {
  const attestation = decodeAttestation(hexToBytes(`0x${fixture("stock-attestation.hex").trim()}`));
  const quote = parseQuote(bytesToHex(attestation.quote));
  const mrs = replayRtmrs(attestation.eventLog);
  for (let i = 0; i < 4; i++) assert.deepEqual(mrs[i], quote.rtmrs[i], `RTMR${i}`);
  assert.equal(attestation.eventLog.length, 33);
  assert.deepEqual(attestation.eventLog.filter((e) => e.imr === 3).map((e) => e.event), ["system-preparing", "app-id", "compose-hash", "instance-id", "boot-mr-done", "os-image-hash", "key-provider", "storage-fs", "system-ready"]);
  assert.match(attestation.config, /"os_image_hash":"[0-9a-f]{64}"/);

  const td = Quote.parse(Buffer.from(attestation.quote)).report.asTd10()!;
  assert.deepEqual([quote.mrTd, quote.rtmrs[3], quote.reportData, quote.tdAttributes], [td.mrTd, td.rtMr3, td.reportData, td.tdAttributes].map((b) => new Uint8Array(b)));

  const bytes = hexToBytes(`0x${fixture("stock-attestation.hex").trim()}`);
  assert.throws(() => decodeAttestation(bytes.subarray(0, bytes.length - 1)), /ends early/);
  assert.throws(() => decodeAttestation(Buffer.concat([bytes, Buffer.from([0])])), /after its end/);
  assert.throws(() => decodeAttestation(Buffer.from([0x00, 0x00])), /v1 MessagePack/);
});

test("a v5 quote with a TD 1.0 body reads the same fields as the v4 quote it wraps", () => {
  const v4 = hexToBytes(`0x${fixture("stock-quote.hex").trim()}`);
  const v5 = new Uint8Array(v4.length + 6);
  v5.set(v4.subarray(0, 48));
  v5.set(v4.subarray(48), 54);
  const view = new DataView(v5.buffer);
  view.setUint16(0, 5, true);
  view.setUint16(48, 2, true);
  view.setUint32(50, 584, true);
  const [a, b] = [parseQuote(bytesToHex(v4)), parseQuote(bytesToHex(v5))];
  assert.equal(b.version, 5);
  assert.deepEqual([b.mrTd, b.rtmrs, b.reportData], [a.mrTd, a.rtmrs, a.reportData]);
  view.setUint32(50, 600, true);
  assert.throws(() => parseQuote(bytesToHex(v5)), /body size/);
});

test("report data carries the 32 bytes and a purpose tag", () => {
  const data = ("0x" + "ab".repeat(32)) as Hash;
  assert.equal(Buffer.from(reportDataOf(data)).toString("hex"), "ab".repeat(32) + Buffer.from("shipped-agents/binding").toString("hex").padEnd(64, "0"));
  assert.notDeepEqual(reportDataOf(data, "deliverable"), reportDataOf(data, "binding"));
});

test("the compose reader finds a service's environment and its images", () => {
  const file = 'services:\n  app:\n    image: a/b@sha256:' + "0".repeat(64) + '\n    environment:\n      A: "1"\n      B: ${B}\n  other:\n    image: "c/d:latest"\n    environment:\n      - C=2\n';
  assert.deepEqual([...measuredEnvironment(file, "app")!], [["A", "1"], ["B", "${B}"]]);
  assert.deepEqual([...measuredEnvironment(file, "other")!], [["C", "2"]]);
  assert.equal(measuredEnvironment(file, "missing"), null);
  assert.deepEqual(composeImages(file), ["a/b@sha256:" + "0".repeat(64), "c/d:latest"]);
});

test("dev evidence says it is not attested", async () => {
  const enclave = await openEnclave({ dataDir: mkdtempSync(join(tmpdir(), "sa-")), dev: true });
  const text = await enclave.evidence({ chainId: 4663, identityRegistry: identity, agentId: 9n, agentWallet: wallet, binding });
  assert.deepEqual(failed(text), ["attested"]);
});

const intel = JSON.parse(fixture("intel-collateral.json")) as Record<string, { capturedAt: number; collateral: unknown }>;
const phalaQuote = `0x${fixture("phala-quote.hex").trim()}` as Hex;
const stockQuote = `0x${fixture("stock-quote.hex").trim()}` as Hex;

test("real TDX quotes verify against Intel's collateral from Phala's PCCS and Intel's PCS", async () => {
  for (const [quote, key] of [[phalaQuote, "phala-phala-pccs"], [phalaQuote, "phala-intel-pcs"], [stockQuote, "stock-phala-pccs"]] as const) {
    const { capturedAt, collateral } = intel[key]!;
    const verdict = await verifyQuote(quote, { collateral, now: capturedAt });
    assert.equal(verdict.ok, true, key);
    assert.equal(verdict.status, "UpToDate");
  }
});

test("a quote whose report data was patched fails its signature, and stale collateral decides nothing", async () => {
  const { capturedAt, collateral } = intel["stock-phala-pccs"]!;
  const patched = bytesToHex(decodeAttestation(hexToBytes(`0x${fixture("stock-attestation.hex").trim()}`)).quote);
  const verdict = await verifyQuote(patched, { collateral, now: capturedAt });
  assert.equal(verdict.ok, false);
  assert.match(verdict.reason!, /signature/);
  await assert.rejects(verifyQuote(stockQuote, { collateral, now: capturedAt + 400 * 86_400 }), CollateralError);
  const strict = await verifyQuote(stockQuote, { collateral, now: capturedAt, accept: [] });
  assert.equal(strict.ok, false);
  assert.match(strict.reason!, /not accepted/);
  assert.deepEqual(ACCEPTED_TCB, ["UpToDate", "SWHardeningNeeded"]);
});

test("the simulator's signed quote verifies only against dstack's mock PKI", async () => {
  const mock = JSON.parse(fixture("mock-collateral.json")) as { capturedAt: number; v1: unknown };
  const rootCa = Buffer.from(fixture("mock-tdx-root-ca.pem").replace(/-----[^-]+-----|\s/g, ""), "base64");
  const quote = (JSON.parse(served.v1) as EvidenceDocument).quote!;
  assert.equal((await verifyQuote(quote, { collateral: mock.v1, now: mock.capturedAt, rootCa })).ok, true);
  const real = await verifyQuote(quote, { collateral: mock.v1, now: mock.capturedAt });
  assert.equal(real.ok, false);
});

test("an unreachable collateral service is reported as such, within the deadline", async () => {
  const started = Date.now();
  await assert.rejects(verifyQuote(phalaQuote, { pccsUrl: "http://127.0.0.1:9", timeoutMs: 2_000 }), (error: Error) => error instanceof CollateralError && /127\.0\.0\.1:9/.test(error.message));
  assert.ok(Date.now() - started < 5_000);
});

test("the shared TDX fixture moves the simulator's evidence to any subject", async () => {
  const { tdxEvidence } = await import("./fixtures/tdx.ts");
  const other = { chainId: 31337, identityRegistry: "0x00000000000000000000000000000000000000c1" as Address, agentId: 2n, agentWallet: "0x00000000000000000000000000000000000000c2" as Address };
  const subject = { ...other, binding: bindingOf(other.chainId, other.identityRegistry, other.agentId, other.agentWallet) };
  const text = tdxEvidence(subject);
  const doc = JSON.parse(text) as EvidenceDocument;
  assert.deepEqual(checkEvidence(text, { ...subject, measurement: doc.composeHash, evidenceHash: evidenceHashOf(text) }).checks.filter((c) => !c.ok), []);
});
