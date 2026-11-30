import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bytesToHex, type Address, type Hash } from "viem";
import { assertMeasured, openEnclave, SEAL_DOMAIN } from "../src/enclave.ts";
import { checkEvidence, decodeAttestation, evidenceHashOf, parseQuote, replayRtmrs, sha256Hex, type EvidenceDocument } from "../src/evidence.ts";
import { keystore } from "../src/keystore.ts";
import { bindingOf } from "../src/registry.ts";

const fixture = (name: string) => readFileSync(join(import.meta.dirname, "fixtures", "dstack", name), "utf8");
const doc = JSON.parse(fixture("evidence-v1.json")) as EvidenceDocument;
const release = JSON.parse(fixture("release.json")) as { settings: Record<string, string> };
const secrets = { SA_ANTHROPIC_API_KEY: "sk-test", SA_RPC_URL: "http://127.0.0.1:8545", SA_EMAIL_API_KEY: "", SA_EMAIL_WEBHOOK_SECRET: "" };
const env = { ...release.settings, ...secrets, PATH: "/usr/bin" };
const identity: Address = "0x8004A169FB4a3325136EB29fA0ceB6D2e539a432";
const subject = { chainId: 4663, identityRegistry: identity, agentId: 9n, agentWallet: doc.agentWallet, binding: bindingOf(4663, identity, 9n, doc.agentWallet) };

test("the boot check accepts the measured settings and refuses anything else", () => {
  assert.doesNotThrow(() => assertMeasured(doc.appCompose, env));
  const refuse = (changed: NodeJS.ProcessEnv, pattern: RegExp) => assert.throws(() => assertMeasured(doc.appCompose, changed), pattern);
  refuse({ ...env, SA_REVENUE_WALLET: "0x00000000000000000000000000000000000000ee" }, /SA_REVENUE_WALLET differs/);
  refuse({ ...env, SA_UNMEASURED: "1" }, /SA_UNMEASURED is set but not in the measured compose/);
  refuse({ ...env, SA_DEV: "1" }, /SA_DEV is set/);
  refuse({ ...env, DSTACK_SIMULATOR_ENDPOINT: "/tmp/fake.sock" }, /DSTACK_SIMULATOR_ENDPOINT/);
  const compose = JSON.parse(doc.appCompose) as { docker_compose_file: string };
  const withFile = (file: string) => JSON.stringify({ ...compose, docker_compose_file: file });
  assert.throws(() => assertMeasured(withFile(compose.docker_compose_file.replace(/SA_TREASURY: "0x[0-9a-fA-F]+"/, "SA_TREASURY: ${SA_TREASURY}")), env), /SA_TREASURY is taken from the environment/);
  assert.throws(() => assertMeasured(withFile(compose.docker_compose_file.replace("SA_RPC_URL: ${SA_RPC_URL}", 'SA_RPC_URL: "http://rpc.example"')), env), /SA_RPC_URL must come from an encrypted variable/);
  assert.throws(() => assertMeasured(withFile("services: {}"), env), /no environment block/);
});

test("the blocked payees and each chain's RPC URL boot only from encrypted variables", () => {
  const compose = JSON.parse(doc.appCompose) as { docker_compose_file: string };
  const adding = (lines: string) => JSON.stringify({ ...compose, docker_compose_file: compose.docker_compose_file.replace("      SA_RPC_URL: ${SA_RPC_URL}\n", `      SA_RPC_URL: \${SA_RPC_URL}\n${lines}`) });
  const encrypted = adding("      SA_BLOCKED_PAYEES: ${SA_BLOCKED_PAYEES}\n      SA_RPC_URL_8453: ${SA_RPC_URL_8453}\n");
  const set = { ...env, SA_BLOCKED_PAYEES: "0x00000000000000000000000000000000000000ee", SA_RPC_URL_8453: "http://127.0.0.1:8546" };
  assert.doesNotThrow(() => assertMeasured(encrypted, set));
  assert.throws(() => assertMeasured(adding('      SA_BLOCKED_PAYEES: "0x00000000000000000000000000000000000000ee"\n'), set), /SA_BLOCKED_PAYEES must come from an encrypted variable/);
  assert.throws(() => assertMeasured(adding('      SA_RPC_URL_8453: "http://rpc.example"\n'), set), /SA_RPC_URL_8453 must come from an encrypted variable/);
});

test("the boot check refuses a compose that lets an encrypted variable reach anything but the setting of its name", () => {
  const compose = JSON.parse(doc.appCompose) as { docker_compose_file: string; allowed_envs: string[] };
  const desk = (lines: string) => compose.docker_compose_file.replace("      SA_RPC_URL: ${SA_RPC_URL}\n", `      SA_RPC_URL: \${SA_RPC_URL}\n${lines}`);
  const service = (lines: string) => compose.docker_compose_file.replace("    restart: unless-stopped\n", `    restart: unless-stopped\n${lines}`);
  const boots = (file: string, allowed = compose.allowed_envs) => () => assertMeasured(JSON.stringify({ ...compose, docker_compose_file: file, allowed_envs: allowed }), env);
  const node = [...compose.allowed_envs, "NODE_OPTIONS"];
  assert.throws(boots(desk("      NODE_OPTIONS: ${NODE_OPTIONS}\n"), node), /services\.shipped-agents\.environment\.NODE_OPTIONS is taken from the environment/);
  assert.throws(boots(desk("      NODE_OPTIONS:\n"), node), /NODE_OPTIONS is taken from the environment/, "a variable without a value passes the encrypted one through");
  assert.throws(boots(desk("      NODE_OPTIONS: ${SA_RPC_URL}\n")), /NODE_OPTIONS is taken from the environment/);
  assert.throws(boots(service('    entrypoint: ["/nodejs/bin/node", "${ENTRY}"]\n')), /services\.shipped-agents\.entrypoint is taken from the environment/);
  assert.throws(boots(service("    command: ${SA_RPC_URL}\n")), /services\.shipped-agents\.command is taken from the environment/);
  assert.throws(boots(service("    env_file: .env\n")), /services\.shipped-agents\.env_file takes settings or code from outside/);
  assert.throws(boots(compose.docker_compose_file, node), /allowed_envs admits NODE_OPTIONS/);
  assert.throws(boots(`${compose.docker_compose_file}configs:\n  code:\n    environment: SA_RPC_URL\n`), /configs\.code\.environment is taken from the environment/);
  // A block scalar would carry a line that looks like a secret setting into the command.
  assert.throws(boots(service("    command: |\n      environment:\n        SA_RPC_URL: ${SA_RPC_URL}\n")), /line \d+ is not plain YAML/);
  assert.throws(boots(service('    labels:\n      x: "\\u0024{NODE_OPTIONS}"\n')), /line \d+ is not plain YAML/);
  assert.throws(boots(desk("      SA_CHAIN_RPC: &rpc ${SA_RPC_URL}\n")), /not plain YAML/);
  assert.doesNotThrow(boots(desk("      # NODE_OPTIONS: ${NODE_OPTIONS}\n")), "a comment is not read");
  assert.doesNotThrow(boots(desk("      SA_BLOCKED_PAYEES: ${SA_BLOCKED_PAYEES?set it, or empty to block none}\n")));
  assert.throws(boots(desk("      SA_BLOCKED_PAYEES: ${SA_BLOCKED_PAYEES:-0x00000000000000000000000000000000000000ee}\n")), /SA_BLOCKED_PAYEES must come from an encrypted variable/);
});

/** dstack's v1 guest API over HTTP, answering from the simulator fixture, with key epochs that can be advanced. */
function fakeAgent() {
  const state = { epochs: { root: 0, app: 0 }, requests: [] as { root?: number; app?: number }[], v1: true };
  const keyFor = (root: number, app: number) => createHash("sha256").update(`${root}/${app}`).digest("hex");
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", () => {
      const reply = (status: number, value: unknown) => res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(value));
      if (!state.v1 && req.url?.startsWith("/v1/")) return res.writeHead(404).end("Not Found");
      const input = body ? (JSON.parse(body) as { root_epoch?: number; app_epoch?: number; report_data?: string }) : {};
      switch (req.url) {
        case "/v1/Version":
          return reply(200, { version: "0.6.6", rev: "fake" });
        case "/v1/Info":
          return reply(200, { app_id: doc.appId!.slice(2), app_name: "shipped-agents", compose_hash: doc.composeHash.slice(2), app_compose: doc.appCompose, instance_id: doc.instanceId!.slice(2), device_id: "00".repeat(32), os_image_hash: doc.osImageHash!.slice(2), mr_aggregated: "00".repeat(32), vm_config: doc.vmConfig, key_provider_info: "{}", cloud_vendor: "", cloud_product: "" });
        case "/v1/GetKey": {
          state.requests.push({ root: input.root_epoch, app: input.app_epoch });
          const root = input.root_epoch ?? state.epochs.root;
          const app = input.app_epoch ?? state.epochs.app;
          if (root > state.epochs.root || app > state.epochs.app) return reply(400, { error: `epoch ${root}/${app} is newer than the current one` });
          return reply(200, { key: keyFor(root, app), public_key: "02" + "11".repeat(32), signature_chain: ["00".repeat(65), "00".repeat(65)], root_epoch: root, app_epoch: app });
        }
        case "/v1/Attest":
          if (input.report_data !== Buffer.from(decodeAttestation(Buffer.from(doc.attestation!.slice(2), "hex")).reportData).toString("hex")) return reply(400, { error: "the fake answers only for the fixture's report data" });
          return reply(200, { attestation: doc.attestation!.slice(2) });
      }
      reply(404, { error: "not found" });
    });
  });
  return { state, server };
}

const agent = fakeAgent();
let endpoint = "";
before(async () => {
  await new Promise<void>((resolve) => agent.server.listen(0, "127.0.0.1", resolve));
  endpoint = `http://127.0.0.1:${(agent.server.address() as AddressInfo).port}`;
});
after(() => agent.server.close());

test("a TDX enclave serves evidence that passes its own checks", async () => {
  const enclave = await openEnclave({ dataDir: mkdtempSync(join(tmpdir(), "sa-enc-")), dev: false, endpoint, env });
  assert.equal(enclave.mode, "tdx");
  assert.equal(enclave.composeHash, doc.composeHash);
  assert.deepEqual(enclave.identity, { appId: doc.appId, instanceId: doc.instanceId, osImageHash: doc.osImageHash, agent: "0.6.6", epochs: { root: 0, app: 0 } });
  const served = await enclave.evidence(subject);
  const result = checkEvidence(served, { ...subject, measurement: enclave.composeHash, evidenceHash: evidenceHashOf(served) });
  assert.deepEqual(result.checks.filter((c) => !c.ok), []);
  const other = { ...subject, agentWallet: "0x00000000000000000000000000000000000000b2" as Address };
  await assert.rejects(enclave.evidence({ ...other, binding: bindingOf(4663, identity, 9n, other.agentWallet) }), /report data|fixture/);
});

test("a KMS key rotation re-seals every key under the new epochs at the next boot", async () => {
  agent.state.epochs = { root: 0, app: 0 };
  const dataDir = mkdtempSync(join(tmpdir(), "sa-enc-"));
  const first = await openEnclave({ dataDir, dev: false, endpoint, env });
  const address = keystore(dataDir, first.sealer).create("agent-r").address;

  agent.state.epochs = { root: 1, app: 2 };
  agent.state.requests = [];
  const second = await openEnclave({ dataDir, dev: false, endpoint, env });
  assert.deepEqual(second.sealer.epochs, { root: 1, app: 2 });
  assert.deepEqual(agent.state.requests, [{ root: undefined, app: undefined }, { root: 0, app: 0 }], "the old key is asked for by its epochs");
  assert.equal(keystore(dataDir, second.sealer).load("agent-r").address, address);

  agent.state.requests = [];
  await openEnclave({ dataDir, dev: false, endpoint, env });
  assert.deepEqual(agent.state.requests, [{ root: undefined, app: undefined }], "nothing is left on the old epochs");
});

test("an agent without the v1 API, a compose that does not hash, or unmeasured settings stop the boot", async () => {
  agent.state.epochs = { root: 0, app: 0 };
  agent.state.v1 = false;
  await assert.rejects(openEnclave({ dataDir: mkdtempSync(join(tmpdir(), "sa-enc-")), dev: false, endpoint, env }), /No dstack guest agent with the v1 API answers at .*dstack 0\.6 OS image/);
  agent.state.v1 = true;
  const missing = join(tmpdir(), "no-dstack-here.sock");
  await assert.rejects(openEnclave({ dataDir: mkdtempSync(join(tmpdir(), "sa-enc-")), dev: false, endpoint: missing, env }), /No dstack guest agent with the v1 API answers at .*no-dstack-here\.sock\. In a CVM the desk needs a dstack 0\.6 OS image; outside one, development runs with SA_DEV=1/);
  await assert.rejects(openEnclave({ dataDir: mkdtempSync(join(tmpdir(), "sa-enc-")), dev: false, endpoint, env: { ...env, SA_TREASURY: "0x00000000000000000000000000000000000000ee" } }), /not the measured one/);
});

const simulator = process.env.DSTACK_SIMULATOR_ENDPOINT;

test("against dstack's simulator, keys are stable, the quote carries the report data and the event log replays to its RTMRs", { skip: simulator ? false : "set DSTACK_SIMULATOR_ENDPOINT to a dstack 0.6 simulator socket (docs/enclave.md) to run this" }, async () => {
  const { DstackClient } = await import("@phala/dstack-sdk");
  const client = new DstackClient(simulator);
  const version = await client.version();
  const [major = 0, minor = 0] = version.version.split(".").map(Number);
  assert.ok(major > 0 || minor >= 6, `guest agent ${version.version} has the v1 API`);
  const [a, b] = [await client.getKey(SEAL_DOMAIN, "secp256k1"), await new DstackClient(simulator).getKey(SEAL_DOMAIN, "secp256k1")];
  assert.equal(a.key.length, 32);
  assert.deepEqual(a.key, b.key, "the derived key is stable across clients");
  assert.deepEqual(a.key, (await client.getKey(SEAL_DOMAIN, "secp256k1", a.root_epoch, a.app_epoch)).key, "explicit epochs give the same key");

  const info = await client.info();
  for (const field of ["app_id", "instance_id"] as const) assert.equal(info[field].length, 20, field);
  assert.equal(info.compose_hash.length, 32);
  assert.equal(info.os_image_hash.length, 32);
  assert.ok(typeof info.app_compose === "string" && JSON.parse(info.app_compose));

  const data = ("0x" + "5a".repeat(32)) as Hash;
  const { attestation } = await client.attest(Buffer.from(data.slice(2), "hex"));
  const decoded = decodeAttestation(attestation);
  const quote = parseQuote(bytesToHex(decoded.quote));
  assert.deepEqual(Buffer.from(quote.reportData).subarray(0, 32), Buffer.from(data.slice(2), "hex"));
  const mrs = replayRtmrs(decoded.eventLog);
  for (let i = 0; i < 4; i++) assert.deepEqual(mrs[i], quote.rtmrs[i], `RTMR${i} replays`);
  const compose = decoded.eventLog.filter((e) => e.imr === 3 && e.event === "compose-hash");
  assert.equal(compose.length, 1);
  assert.equal(`0x${compose[0]!.event_payload}`, bytesToHex(info.compose_hash), "RTMR3's compose hash is the one info() reports");

  if (sha256Hex(info.app_compose) !== bytesToHex(info.compose_hash)) {
    // dstack's stock fixture measures a compose other than the app-compose.json it serves; test/simulator/attestation.ts makes one that matches.
    return;
  }
  const enclave = await openEnclave({ dataDir: mkdtempSync(join(tmpdir(), "sa-sim-")), dev: false, endpoint: simulator, env });
  const served = await enclave.evidence(subject);
  assert.deepEqual(checkEvidence(served, { ...subject, measurement: enclave.composeHash, evidenceHash: evidenceHashOf(served) }).checks.filter((c) => !c.ok), []);
});
