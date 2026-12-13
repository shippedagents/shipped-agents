import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { bytesToHex, type Address, type Hash, type Hex } from "viem";
import { checkEvidence, decodeAttestation, evidenceHashOf, measuredEnvironment, reportDataOf, isSecretSetting, secretReference, serialize, SERVICE, sha256Hex, unmeasuredInputs, EVIDENCE_FORMAT, type EvidenceDocument, type Purpose } from "./evidence.ts";
import { reseal, sealer, writeAtomic, type Epochs, type Sealer } from "./seal.ts";

export const SEAL_DOMAIN = "shipped-agents/seal/v1";
/** The guest agent socket in a dstack CVM. The simulator's endpoint is only ever passed explicitly. */
export const DSTACK_SOCKET = "/var/run/dstack.sock";

export interface Subject {
  chainId: number;
  identityRegistry: Address;
  agentId: bigint;
  agentWallet: Address;
  binding: Hash;
}

export interface Enclave {
  mode: "tdx" | "dev";
  sealer: Sealer;
  composeHash: Hash;
  /** What the runtime says about itself, for health checks and operators. Not evidence: the quote is. */
  identity: { appId: Hex | null; instanceId: Hex | null; osImageHash: Hex | null; agent: string; epochs: Epochs };
  /** The runtime evidence for one agent, serialized once: these exact bytes are what gets hashed and served. */
  evidence: (subject: Subject) => Promise<string>;
  /** A quote over any 32 bytes, used to attest a deliverable with its transcript. */
  attest: (data: Hash, purpose?: "deliverable" | "backup") => Promise<{ type: "tdx" | "dev"; quote: Hex | null; attestation: Hex | null }>;
  /** A sealer at older key epochs, which the KMS gives while this compose hash is allowed at them. Only in a CVM. */
  sealerAt?: (epochs: Epochs) => Promise<Sealer>;
}

/**
 * Refuses a runtime whose configuration does not come from the measured compose. Every `SA_` setting but the secrets
 * has to be written literally in the app compose dstack measured, and arrive with exactly that value, so the compose
 * hash on chain fixes where money goes and which chain and registry the desk trusts. Secrets have to come from
 * encrypted environment variables and nowhere else, and no encrypted variable may reach anything but the setting of
 * its own name (`unmeasuredInputs`).
 */
export function assertMeasured(appCompose: string, env: NodeJS.ProcessEnv) {
  let compose: { docker_compose_file?: unknown; allowed_envs?: unknown };
  try {
    compose = JSON.parse(appCompose) as typeof compose;
  } catch {
    throw new Error("The measured app compose is not JSON.");
  }
  const file = compose?.docker_compose_file;
  if (typeof file !== "string") throw new Error("The measured app compose has no docker compose file.");
  const measured = measuredEnvironment(file, SERVICE);
  if (!measured) throw new Error(`The measured compose has no environment block for service ${SERVICE}.`);
  const faults = unmeasuredInputs(compose);
  for (const [name, value] of measured) {
    if (!name.startsWith("SA_")) continue;
    const secret = isSecretSetting(name);
    if (secret && !secretReference(name, value)) faults.push(`${name} must come from an encrypted variable`);
    if (!secret && env[name] !== value) faults.push(`${name} differs from the measured value`);
  }
  for (const name of Object.keys(env)) {
    if (name.startsWith("SA_") && !measured.has(name)) faults.push(`${name} is set but not in the measured compose`);
  }
  if (env.DSTACK_SIMULATOR_ENDPOINT) faults.push("DSTACK_SIMULATOR_ENDPOINT is set");
  if (faults.length) throw new Error(`The runtime configuration is not the measured one: ${faults.join("; ")}.`);
}

/**
 * Inside a Phala CVM the sealing key is derived by dstack's KMS from the app id and the KMS key epochs, so only CVMs
 * of this app that the KMS lets run can open what it sealed. Outside a TEE a local key stands in, and everything it
 * produces says "dev".
 */
export async function openEnclave({ dataDir, dev, endpoint, env = process.env, timeoutMs = 30_000 }: { dataDir: string; dev: boolean; endpoint?: string; env?: NodeJS.ProcessEnv; timeoutMs?: number }): Promise<Enclave> {
  if (dev) return devEnclave(dataDir);

  const { DstackClient } = await import("@phala/dstack-sdk");
  const socket = endpoint ?? DSTACK_SOCKET;
  // The client checks the socket as it is made, so a missing one fails here, before any call.
  const { client, version } = await (async () => {
    const client = new DstackClient(socket, { timeoutMs });
    return { client, version: await client.version() };
  })().catch((error: Error) => {
    throw new Error(`No dstack guest agent with the v1 API answers at ${socket}. In a CVM the desk needs a dstack 0.6 OS image; outside one, development runs with SA_DEV=1. ${error.message}`);
  });
  const info = await client.info();
  const composeHash = bytesToHex(info.compose_hash) as Hash;
  if (sha256Hex(info.app_compose) !== composeHash) throw new Error("dstack's compose hash is not sha256 of the app compose it serves.");
  assertMeasured(info.app_compose, env);

  const derive = async (epochs?: Epochs) => {
    const key = epochs ? await client.getKey(SEAL_DOMAIN, "secp256k1", epochs.root, epochs.app) : await client.getKey(SEAL_DOMAIN, "secp256k1");
    try {
      return sealer(key.key, { root: key.root_epoch, app: key.app_epoch });
    } finally {
      key.key.fill(0);
    }
  };
  const current = await derive();
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  await reseal(dataDir, current, derive);

  const quoteFor = async (data: Hash, purpose: Purpose) => {
    const reportData = reportDataOf(data, purpose);
    const { attestation } = await client.attest(reportData);
    const decoded = decodeAttestation(attestation);
    if (!Buffer.from(decoded.reportData).equals(Buffer.from(reportData))) throw new Error("dstack attested other report data than asked for.");
    return { attestation, decoded };
  };
  const hex = (bytes: Uint8Array) => (bytes.length ? bytesToHex(bytes) : null);

  return {
    mode: "tdx",
    sealer: current,
    sealerAt: derive,
    composeHash,
    identity: { appId: hex(info.app_id), instanceId: hex(info.instance_id), osImageHash: hex(info.os_image_hash), agent: version.version, epochs: current.epochs },
    async evidence(subject) {
      const { attestation, decoded } = await quoteFor(subject.binding, "binding");
      const doc: EvidenceDocument = {
        format: EVIDENCE_FORMAT,
        type: "tdx",
        chainId: subject.chainId,
        identityRegistry: subject.identityRegistry,
        agentId: subject.agentId.toString(),
        agentWallet: subject.agentWallet,
        binding: subject.binding,
        composeHash,
        appId: hex(info.app_id),
        instanceId: hex(info.instance_id),
        osImageHash: hex(info.os_image_hash),
        appCompose: info.app_compose,
        vmConfig: decoded.config,
        quote: bytesToHex(decoded.quote),
        eventLog: decoded.eventLog,
        attestation: bytesToHex(attestation),
        createdAt: Math.floor(Date.now() / 1000),
      };
      const served = serialize(doc);
      // Evidence goes on chain and costs gas to replace, so a document that fails its own offline checks is never published.
      const { checks } = checkEvidence(served, { ...subject, measurement: composeHash, evidenceHash: evidenceHashOf(served) });
      const failed = checks.filter((c) => !c.ok);
      if (failed.length) throw new Error(`The runtime produced evidence that fails its own checks: ${failed.map((c) => `${c.name} (${c.detail})`).join("; ")}`);
      return served;
    },
    async attest(data, purpose = "deliverable") {
      const { attestation, decoded } = await quoteFor(data, purpose);
      return { type: "tdx", quote: bytesToHex(decoded.quote), attestation: bytesToHex(attestation) };
    },
  };
}

function devEnclave(dataDir: string): Enclave {
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const path = join(dataDir, "dev-seal.key");
  if (!existsSync(path)) writeAtomic(path, randomBytes(32));
  const root = readFileSync(path);
  const seal = sealer(root);
  root.fill(0);
  const appCompose = JSON.stringify({ runner: "dev", note: "not a trusted execution environment" });
  const composeHash = sha256Hex(appCompose);
  return {
    mode: "dev",
    sealer: seal,
    composeHash,
    identity: { appId: null, instanceId: null, osImageHash: null, agent: "dev", epochs: seal.epochs },
    async evidence(subject) {
      const doc: EvidenceDocument = {
        format: EVIDENCE_FORMAT,
        type: "dev",
        chainId: subject.chainId,
        identityRegistry: subject.identityRegistry,
        agentId: subject.agentId.toString(),
        agentWallet: subject.agentWallet,
        binding: subject.binding,
        composeHash,
        appId: null,
        instanceId: null,
        osImageHash: null,
        appCompose,
        vmConfig: null,
        quote: null,
        eventLog: [],
        attestation: null,
        createdAt: Math.floor(Date.now() / 1000),
      };
      return serialize(doc);
    },
    attest: async () => ({ type: "dev", quote: null, attestation: null }),
  };
}
