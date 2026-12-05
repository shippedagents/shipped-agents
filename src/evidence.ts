import { createHash } from "node:crypto";
import { bytesToHex, hexToBytes, keccak256, stringToBytes, type Address, type Hash, type Hex } from "viem";
import { canonical } from "@shippedcalls/sdk";

/** dstack's event type for runtime events, the ones extended into RTMR3. */
export const DSTACK_RUNTIME_EVENT = 0x08000001;
export const EVIDENCE_FORMAT = "shipped-agents/runtime-evidence/v1";

/** One entry of dstack's TDX event log, in the JSON form dstack serves: hex without `0x`, `imr` counted from 0. */
export interface EventLogEntry {
  imr: number;
  event_type: number;
  digest: string;
  event: string;
  event_payload: string;
  /** 2 for events hashed as canonical JSON. Absent means 1. */
  version?: 1 | 2;
  /** For version 2: the hex of the exact bytes hashed into `digest`. */
  preimage?: string;
}

/**
 * What an agent publishes about its runtime. `evidenceHash` on chain is the keccak256 of this document's bytes exactly
 * as served, so it is stored and served as one string, never re-serialized.
 */
export interface EvidenceDocument {
  format: typeof EVIDENCE_FORMAT;
  type: "tdx" | "dev";
  chainId: number;
  identityRegistry: Address;
  agentId: string;
  agentWallet: Address;
  binding: Hash;
  /** The value recorded as `measurement`: sha256 of `appCompose`, which dstack extends into RTMR3. */
  composeHash: Hash;
  appId: Hex | null;
  instanceId: Hex | null;
  osImageHash: Hex | null;
  /** dstack's app-compose.json exactly as measured. It names the image and everything the runtime was started with. */
  appCompose: string;
  /** The VM configuration dstack booted with (CPU count, memory, OS image), needed to recompute RTMR0. */
  vmConfig?: string | null;
  /** The raw TDX quote, with the binding in the first 32 bytes of its report data. */
  quote: Hex | null;
  /** The full event log: boot events for RTMR0-2 and dstack's runtime events for RTMR3. */
  eventLog: EventLogEntry[];
  /** dstack's v1 attestation (MessagePack) that `quote` and `eventLog` were taken from. */
  attestation: Hex | null;
  createdAt: number;
}

export const serialize = (doc: EvidenceDocument) => canonical(doc);
export const evidenceHashOf = (served: string): Hash => keccak256(stringToBytes(served));
export const sha256Hex = (data: Uint8Array | string): Hash => `0x${createHash("sha256").update(data).digest("hex")}`;

const sha384 = (...parts: Uint8Array[]) => {
  const hash = createHash("sha384");
  for (const part of parts) hash.update(part);
  return new Uint8Array(hash.digest());
};

const fromHex = (value: string) => {
  const hex = value.replace(/^0x/i, "");
  if (hex.length % 2 || !/^[0-9a-f]*$/i.test(hex)) throw new Error(`${value.slice(0, 16)} is not hex.`);
  return hexToBytes(`0x${hex}`);
};
const plain = (bytes: Uint8Array) => Buffer.from(bytes).toString("hex");
const same = (a: Uint8Array, b: Uint8Array) => a.length === b.length && Buffer.from(a).equals(b);
const lower = (value: string | null | undefined) => (value ?? "").replace(/^0x/i, "").toLowerCase();

/** The exact bytes dstack hashes for a runtime event. */
export function eventPreimage(entry: Pick<EventLogEntry, "event" | "event_payload" | "version">): Uint8Array {
  if (entry.version === 2) {
    // RFC 8785 for these three fields is sorted keys, no whitespace and JSON.stringify's string escaping.
    return stringToBytes(`{"name":${JSON.stringify(entry.event)},"payload":"${lower(entry.event_payload)}","type":${DSTACK_RUNTIME_EVENT}}`);
  }
  const type = new Uint8Array(4);
  new DataView(type.buffer).setUint32(0, DSTACK_RUNTIME_EVENT, true);
  return Buffer.concat([type, Buffer.from(":"), Buffer.from(entry.event, "utf8"), Buffer.from(":"), fromHex(entry.event_payload)]);
}

/** The digest an event contributes: recomputed for dstack's runtime events, as stated for firmware and kernel events. */
export function eventDigest(entry: EventLogEntry): Uint8Array {
  return entry.event_type === DSTACK_RUNTIME_EVENT ? sha384(eventPreimage(entry)) : fromHex(entry.digest);
}

/** RTMR0 to RTMR3 rebuilt from the log: each starts at 48 zero bytes and is extended with its events in order. */
export function replayRtmrs(log: readonly EventLogEntry[]): Uint8Array[] {
  const mrs = [0, 1, 2, 3].map(() => new Uint8Array(48));
  for (const entry of log) {
    if (!Number.isInteger(entry.imr) || entry.imr < 0 || entry.imr > 3) throw new Error(`Event log register ${entry.imr} does not exist.`);
    mrs[entry.imr] = sha384(mrs[entry.imr]!, eventDigest(entry));
  }
  return mrs;
}

export const replayRtmr3 = (log: readonly EventLogEntry[]) => replayRtmrs(log)[3]!;

/** Why a runtime event's digest is wrong, or null when it follows from the event's name and payload. */
function eventFault(entry: EventLogEntry): string | null {
  if (entry.event_type !== DSTACK_RUNTIME_EVENT) return entry.imr === 3 ? `RTMR3 holds a non-runtime event of type ${entry.event_type}.` : null;
  if (entry.imr !== 3) return `Runtime event ${entry.event} is logged for RTMR${entry.imr}.`;
  if (entry.version !== undefined && entry.version !== 1 && entry.version !== 2) return `Event ${entry.event} has log version ${String(entry.version)}.`;
  // A version 1 preimage is type:name:payload, so a colon in the name would let a payload byte pass as part of it.
  if (entry.version !== 2 && entry.event.includes(":")) return `Version 1 event name ${JSON.stringify(entry.event)} contains a colon.`;
  let preimage: Uint8Array;
  try {
    preimage = eventPreimage(entry);
  } catch {
    return `Event ${entry.event} has a payload that is not hex.`;
  }
  if (lower(entry.digest) !== plain(sha384(preimage))) return `Event ${entry.event}'s digest does not follow from its name and payload.`;
  if (entry.version === 2 && lower(entry.preimage) !== plain(preimage)) return `Version 2 event ${entry.event} does not carry its canonical preimage.`;
  return null;
}

export type TdReportKind = "td10" | "td15" | "td15ex";

export interface TdxQuote {
  version: 4 | 5;
  report: TdReportKind;
  teeTcbSvn: Uint8Array;
  mrSeam: Uint8Array;
  tdAttributes: Uint8Array;
  xfam: Uint8Array;
  mrTd: Uint8Array;
  mrConfigId: Uint8Array;
  mrOwner: Uint8Array;
  mrOwnerConfig: Uint8Array;
  rtmrs: Uint8Array[];
  reportData: Uint8Array;
  /** TDX 1.5 only: the service TDs bound to this TD, all zero when none. */
  mrServiceTd: Uint8Array | null;
}

const QUOTE_HEADER = 48;
const TD_REPORT_10 = 584;
const BODY_TYPES: Record<number, { kind: TdReportKind; size: number }> = { 2: { kind: "td10", size: 584 }, 3: { kind: "td15", size: 648 }, 4: { kind: "td15ex", size: 885 } };

/**
 * The header and TD report of a TDX quote (v4, or v5 with a TD 1.0, 1.5 or 1.5ex body). This reads the signed fields
 * only; whether Intel's keys signed them is `verifyQuote`'s question.
 */
export function parseQuote(quote: Hex): TdxQuote {
  const bytes = fromHex(quote);
  if (bytes.length < QUOTE_HEADER + 6) throw new Error("The quote is too short to be a TDX quote.");
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const version = view.getUint16(0, true);
  if (version !== 4 && version !== 5) throw new Error(`Quote version ${version} is not a TDX quote version.`);
  if (view.getUint16(2, true) !== 2) throw new Error("The quote is not signed with ECDSA P-256.");
  if (view.getUint32(4, true) !== 0x81) throw new Error("The quote is not from a TDX trust domain.");

  let start = QUOTE_HEADER;
  let report: TdReportKind = "td10";
  if (version === 5) {
    const body = BODY_TYPES[view.getUint16(QUOTE_HEADER, true)];
    if (!body) throw new Error(`Quote body type ${view.getUint16(QUOTE_HEADER, true)} is not a TD report.`);
    if (view.getUint32(QUOTE_HEADER + 2, true) !== body.size) throw new Error("The quote's body size does not match its type.");
    report = body.kind;
    start += 6;
  }
  const end = start + (report === "td10" ? TD_REPORT_10 : 648);
  if (bytes.length < end) throw new Error("The quote ends inside its TD report.");
  const at = (offset: number, length: number) => bytes.slice(start + offset, start + offset + length);
  return {
    version,
    report,
    teeTcbSvn: at(0, 16),
    mrSeam: at(16, 48),
    tdAttributes: at(120, 8),
    xfam: at(128, 8),
    mrTd: at(136, 48),
    mrConfigId: at(184, 48),
    mrOwner: at(232, 48),
    mrOwnerConfig: at(280, 48),
    rtmrs: [at(328, 48), at(376, 48), at(424, 48), at(472, 48)],
    reportData: at(520, 64),
    mrServiceTd: report === "td10" ? null : at(600, 48),
  };
}

/** What a quote's 32 bytes of data are: an agent's binding, or a deliverable with its transcript. */
export type Purpose = "binding" | "deliverable";

/**
 * Report data: the 32 bytes, then `shipped-agents/<purpose>` in ASCII, zero-padded to 64 bytes. The tag keeps a quote
 * made for one purpose from being read as the other.
 */
export const reportDataOf = (data: Hash, purpose: Purpose = "binding") => {
  const out = new Uint8Array(64);
  out.set(hexToBytes(data));
  out.set(stringToBytes(`shipped-agents/${purpose}`), 32);
  return out;
};

/** The compose service that runs the desk, and the settings it may take from encrypted environment variables. */
export const SERVICE = "shipped-agents";
export const SECRET_SETTINGS: readonly string[] = ["SA_ANTHROPIC_API_KEY", "SA_RPC_URL", "SA_EMAIL_API_KEY", "SA_EMAIL_WEBHOOK_SECRET", "SA_ALERT_WEBHOOK_SECRET", "SA_BLOCKED_PAYEES", "BLOCKED_PAYEES", "SA_BLOCKED_WALLETS"];

/** A setting that only ever arrives as an encrypted variable: one of SECRET_SETTINGS, or an RPC URL per chain (SA_RPC_URL_<id>). */
export const isSecretSetting = (name: string) => SECRET_SETTINGS.includes(name) || /^SA_RPC_URL_\d+$/.test(name);

/**
 * The `environment:` of one service in a compose file, as written: mapping (`KEY: value`) or list (`- KEY=value`) form.
 * A line reader for the files `ops/release-compose.ts` writes, not a YAML parser; null when the block is not there.
 */
export function measuredEnvironment(composeFile: string, service: string): Map<string, string> | null {
  const lines = composeFile.split(/\r?\n/);
  const indent = (line: string) => line.length - line.trimStart().length;
  const unquote = (value: string) => value.trim().replace(/^(["'])(.*)\1$/, "$2");
  const start = lines.findIndex((line) => line.trim() === `${service}:` && indent(line) > 0);
  if (start < 0) return null;
  const depth = indent(lines[start]!);
  let block = -1;
  for (let i = start + 1; i < lines.length && (indent(lines[i]!) > depth || !lines[i]!.trim()); i++) {
    if (lines[i]!.trim() === "environment:") {
      block = i;
      break;
    }
  }
  if (block < 0) return null;
  const out = new Map<string, string>();
  const inner = indent(lines[block]!);
  for (let i = block + 1; i < lines.length; i++) {
    const line = lines[i]!;
    if (!line.trim() || line.trim().startsWith("#")) continue;
    if (indent(line) <= inner) break;
    const entry = line.trim().startsWith("- ") ? /^-\s+([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(line.trim()) : /^([A-Za-z_][A-Za-z0-9_]*):\s*(.*)$/.exec(line.trim());
    if (!entry) return null;
    out.set(entry[1]!, unquote(entry[2]!));
  }
  return out;
}

/**
 * The services that may take encrypted variables, and which. Every one is a secret, and none is a name Node, the
 * dynamic loader, docker compose or dstack's runner reads.
 */
const TAKES = new Map<string, (name: string) => boolean>([[SERVICE, isSecretSetting], ["dstack-ingress", (name) => name === "CLOUDFLARE_API_TOKEN"]]);
/** Compose keys that take settings or code from files or builds the measurement does not fix. */
const OUTSIDE = new Set(["env_file", "extends", "include", "build"]);

/** A measured reference to an encrypted variable: `${NAME}`, or `${NAME?message}`, which stops compose when it is unset. */
export function secretReference(name: string, value: string) {
  if (!value.startsWith(`\${${name}`) || !value.endsWith("}")) return false;
  const rest = value.slice(name.length + 2, -1);
  return rest === "" || (rest.startsWith("?") && !/[${}]/.test(rest));
}

/**
 * A line without its comment, or null when it uses YAML whose structure does not follow from indentation alone:
 * escapes, tags, anchors, aliases, block scalars, a quote or bracket left open, or anything but printable ASCII.
 */
function yamlLine(line: string): string | null {
  if (/[^\t\x20-\x7e]/.test(line)) return null;
  let quote = "";
  let depth = 0;
  for (let i = 0; i < line.length; i++) {
    const c = line[i]!;
    if (c === "\\") return null;
    if (quote) {
      if (c === quote) quote = "";
    } else if (c === "#" && (i === 0 || line[i - 1] === " " || line[i - 1] === "\t")) {
      return depth ? null : line.slice(0, i);
    } else if (c === '"' || c === "'") {
      quote = c;
    } else if (c === "[" || c === "{") {
      depth++;
    } else if (c === "]" || c === "}") {
      depth--;
    } else if ("&*!|>".includes(c)) {
      return null;
    }
  }
  return quote || depth ? null : line;
}

/**
 * Why encrypted variables, which dstack does not measure, could change what a measured app compose runs; empty when
 * they cannot. dstack keeps only the variables `allowed_envs` names and puts them in the environment of its runner, of
 * docker compose and of the pre-launch script, so each has to be a secret some service takes. In the compose file a
 * secret may only be the whole value of the variable of its own name in that service's `environment`, and the file has
 * to be YAML whose structure a line reader follows exactly.
 */
export function unmeasuredInputs(compose: { docker_compose_file?: unknown; allowed_envs?: unknown }): string[] {
  if (typeof compose.docker_compose_file !== "string") return ["the app compose has no docker compose file"];
  const allowed = Array.isArray(compose.allowed_envs) ? compose.allowed_envs.map(String) : [];
  const faults = allowed.filter((name) => ![...TAKES.values()].some((takes) => takes(name))).map((name) => `allowed_envs admits ${name}, which is not a secret any service takes`);
  const names = new Set(allowed);
  const path: { indent: number; key: string }[] = [];
  compose.docker_compose_file.split(/\r?\n/).forEach((raw, i) => {
    const line = yamlLine(raw);
    if (line === null) return void faults.push(`line ${i + 1} is not plain YAML`);
    const text = line.trim();
    if (!text) return;
    const indent = line.length - line.trimStart().length;
    while (path.length && path.at(-1)!.indent >= indent) path.pop();
    const key = /^(?:-\s+)?([A-Za-z0-9_.-]+):(?:\s|$)/.exec(text)?.[1];
    const item = text === "-" || text.startsWith("- ");
    if (!key && !item) return void faults.push(`line ${i + 1} is not a key or a list item`);
    const parent = path.map((p) => p.key);
    path.push({ indent, key: item ? "[]" : key! });
    const where = [...parent, item ? "[]" : key].join(".");
    if (key && OUTSIDE.has(key)) faults.push(`${where} takes settings or code from outside the measured compose`);
    if (!text.includes("$") && !text.match(/[A-Za-z0-9_]+/g)?.some((word) => names.has(word))) return;
    const service = parent.length === 3 && parent[0] === "services" && parent[2] === "environment" ? parent[1]! : null;
    const value = text.slice(`${key}:`.length).trim();
    if (item || !service || !TAKES.get(service)?.(key!) || !secretReference(key!, value)) faults.push(`${where} is taken from the environment`);
  });
  return faults;
}

/** Why a TD's attributes make its memory or state reachable from outside, or null when they do not. */
function attributeFault(attributes: Uint8Array): string | null {
  const bits = new DataView(attributes.buffer, attributes.byteOffset, 8).getBigUint64(0, true);
  const set = (bit: number) => (bits >> BigInt(bit)) & 1n;
  if (set(0)) return "The TD runs in debug mode, so the host can read its memory.";
  if (attributes[0]! & 0x70) return "The TD has profiling enabled.";
  if (set(29)) return "The TD is migratable.";
  if (set(17)) return "The TD accepts service TDs (SERVTD_EXT).";
  if (!set(28)) return "The TD runs without SEPT_VE_DISABLE.";
  return null;
}

type Msgpack = null | boolean | number | string | Uint8Array | Msgpack[] | { [key: string]: Msgpack };

/** A MessagePack reader for the subset dstack's attestation uses, with every length checked against the input. */
function decodeMsgpack(bytes: Uint8Array): Msgpack {
  let offset = 0;
  const take = (n: number) => {
    if (n > bytes.length - offset) throw new Error("The attestation ends early.");
    const out = bytes.subarray(offset, offset + n);
    offset += n;
    return out;
  };
  const uint = (n: number) => {
    let value = 0n;
    for (const byte of take(n)) value = (value << 8n) | BigInt(byte);
    if (value > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error("The attestation holds an integer too large to read exactly.");
    return Number(value);
  };
  const text = new TextDecoder("utf-8", { fatal: true });
  const read = (depth: number): Msgpack => {
    if (depth > 16) throw new Error("The attestation nests too deeply.");
    const tag = take(1)[0]!;
    if (tag <= 0x7f) return tag;
    if (tag >= 0xe0) return tag - 0x100;
    if (tag >= 0x80 && tag <= 0x8f) return map(tag & 0x0f, depth);
    if (tag >= 0x90 && tag <= 0x9f) return list(tag & 0x0f, depth);
    if (tag >= 0xa0 && tag <= 0xbf) return text.decode(take(tag & 0x1f));
    switch (tag) {
      case 0xc0: return null;
      case 0xc2: return false;
      case 0xc3: return true;
      case 0xc4: return take(uint(1)).slice();
      case 0xc5: return take(uint(2)).slice();
      case 0xc6: return take(uint(4)).slice();
      case 0xcc: return uint(1);
      case 0xcd: return uint(2);
      case 0xce: return uint(4);
      case 0xcf: return uint(8);
      case 0xd0: return new DataView(take(1).slice().buffer).getInt8(0);
      case 0xd1: return new DataView(take(2).slice().buffer).getInt16(0);
      case 0xd2: return new DataView(take(4).slice().buffer).getInt32(0);
      case 0xd9: return text.decode(take(uint(1)));
      case 0xda: return text.decode(take(uint(2)));
      case 0xdb: return text.decode(take(uint(4)));
      case 0xdc: return list(uint(2), depth);
      case 0xdd: return list(uint(4), depth);
      case 0xde: return map(uint(2), depth);
      case 0xdf: return map(uint(4), depth);
    }
    throw new Error(`The attestation uses MessagePack type 0x${tag.toString(16)}, which dstack does not write.`);
  };
  const list = (n: number, depth: number) => {
    if (n > bytes.length - offset) throw new Error("The attestation ends early.");
    return Array.from({ length: n }, () => read(depth + 1));
  };
  const map = (n: number, depth: number) => {
    const out: { [key: string]: Msgpack } = Object.create(null);
    for (let i = 0; i < n; i++) {
      const key = read(depth + 1);
      if (typeof key !== "string") throw new Error("The attestation has a map key that is not a string.");
      out[key] = read(depth + 1);
    }
    return out;
  };
  const value = read(0);
  if (offset !== bytes.length) throw new Error("The attestation has bytes after its end.");
  return value;
}

const field = (value: Msgpack | undefined, name: string): { [key: string]: Msgpack } => {
  if (!value || typeof value !== "object" || Array.isArray(value) || value instanceof Uint8Array) throw new Error(`The attestation's ${name} is not a map.`);
  return value;
};
// serde writes a plain Vec<u8> as a list of numbers and serde_bytes fields as binary, so both forms are accepted.
const bytesOf = (value: Msgpack | undefined, name: string): Uint8Array => {
  if (value instanceof Uint8Array) return value;
  if (Array.isArray(value) && value.every((b) => typeof b === "number" && Number.isInteger(b) && b >= 0 && b <= 255)) return Uint8Array.from(value as number[]);
  throw new Error(`The attestation's ${name} is not bytes.`);
};
const numberOf = (value: Msgpack | undefined, name: string) => {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0) throw new Error(`The attestation's ${name} is not a count.`);
  return value;
};
const stringOf = (value: Msgpack | undefined, name: string) => {
  if (typeof value !== "string") throw new Error(`The attestation's ${name} is not text.`);
  return value;
};

export interface DstackAttestation {
  quote: Uint8Array;
  eventLog: EventLogEntry[];
  /** The 64 bytes the caller asked dstack to attest. */
  reportData: Uint8Array;
  /** The VM configuration JSON dstack booted with. */
  config: string;
}

/** dstack's v1 attestation for a TDX CVM: `{ version: 1, platform: { kind: "tdx", data }, stack: { kind: "dstack", data } }`. */
export function decodeAttestation(bytes: Uint8Array): DstackAttestation {
  if (!bytes.length || (bytes[0]! & 0xf0) !== 0x80) throw new Error("The attestation is not dstack's v1 MessagePack form.");
  const root = field(decodeMsgpack(bytes), "root");
  if (root.version !== 1) throw new Error(`Attestation version ${String(root.version)} is not supported.`);
  const platform = field(root.platform, "platform");
  const stack = field(root.stack, "stack");
  if (platform.kind !== "tdx") throw new Error(`The attestation is for platform ${String(platform.kind)}, not Intel TDX.`);
  if (stack.kind !== "dstack") throw new Error(`The attestation's stack is ${String(stack.kind)}, not dstack.`);
  const tdx = field(platform.data, "platform data");
  const dstack = field(stack.data, "stack data");
  const events = tdx.event_log;
  if (!Array.isArray(events)) throw new Error("The attestation's event log is not a list.");
  const eventLog = events.map((raw, i) => {
    const event = field(raw, `event ${i}`);
    const entry: EventLogEntry = {
      imr: numberOf(event.imr, `event ${i} imr`),
      event_type: numberOf(event.event_type, `event ${i} type`),
      digest: plain(bytesOf(event.digest ?? [], `event ${i} digest`)),
      event: stringOf(event.event, `event ${i} name`),
      event_payload: plain(bytesOf(event.event_payload, `event ${i} payload`)),
    };
    if (event.version !== undefined) {
      if (event.version !== 1 && event.version !== 2) throw new Error(`Event ${i} has log version ${String(event.version)}.`);
      if (event.version === 2) entry.version = 2;
    }
    if (event.preimage !== undefined && event.preimage !== null) entry.preimage = stringOf(event.preimage, `event ${i} preimage`);
    return entry;
  });
  const reportData = bytesOf(dstack.report_data, "report data");
  if (reportData.length !== 64) throw new Error("The attestation's report data is not 64 bytes.");
  return { quote: bytesOf(tdx.quote, "quote"), eventLog, reportData, config: stringOf(dstack.config, "config") };
}

/** Values a reader trusts, from a source other than the document: a release note, the app's KMS contract, a pinned file. */
export interface Pins {
  /** Compose hashes the reader accepts. */
  composeHashes?: readonly Hash[];
  /** dstack app ids (20 bytes) of the deployment the reader trusts. */
  appIds?: readonly Hex[];
  /** Key provider ids the reader trusts: for a KMS, the hex of its root CA public key as RTMR3's key-provider event names it. */
  kmsIds?: readonly Hex[];
  /** dstack OS image hashes the reader accepts. */
  osImages?: readonly Hash[];
  /** MRTD and RTMR0-2 of known dstack OS images on known VM sizes, as `dstack-mr` or Phala's trust center reports them. */
  boot?: readonly { mrtd: Hex; rtmr0: Hex; rtmr1: Hex; rtmr2: Hex }[];
}

export interface Expected {
  chainId: number;
  identityRegistry: Address;
  agentId: bigint;
  agentWallet: Address;
  /** `bindingOf(agentId)` and the runtime record as the chain reports them now. */
  binding: Hash;
  measurement: Hash;
  evidenceHash: Hash;
  pins?: Pins;
}

export interface Check {
  name: string;
  ok: boolean;
  detail: string;
}

export interface EvidenceResult {
  doc: EvidenceDocument | null;
  /** Checks that passed or failed. */
  checks: Check[];
  /**
   * What the document cannot settle by itself and the reader did not pin. None of these passed; each says what it
   * would take to check it.
   */
  open: Check[];
}

const RUNTIME_ONCE = ["app-id", "compose-hash", "instance-id", "os-image-hash", "key-provider", "boot-mr-done", "system-ready"];

/** The `image:` values in a compose file. A scan rather than a YAML parser: anything it cannot read fails the pin check. */
export function composeImages(composeFile: string): string[] {
  return [...composeFile.matchAll(/^\s*(?:-\s*)?image:\s*(.*?)\s*$/gm)].map((m) => m[1]!.replace(/^(["'])(.*)\1$/, "$2"));
}
const pinned = (image: string) => /^[a-z0-9][a-z0-9._\/:-]*@sha256:[0-9a-f]{64}$/.test(image);

/**
 * Everything that can be checked from the document, the chain and the reader's pins. The quote's signature and TCB
 * level are checked against Intel's collateral separately (`verifyQuote`), since that needs the network.
 */
export function checkEvidence(served: string, expected: Expected): EvidenceResult {
  const checks: Check[] = [];
  const open: Check[] = [];
  const add = (name: string, ok: boolean, detail: string) => checks.push({ name, ok, detail });
  const unsettled = (name: string, detail: string) => open.push({ name, ok: false, detail });
  const pins = expected.pins ?? {};

  add("hash", evidenceHashOf(served) === expected.evidenceHash, "The document hashes to the evidenceHash on chain.");
  let doc: EvidenceDocument;
  try {
    doc = JSON.parse(served) as EvidenceDocument;
    if (!doc || typeof doc !== "object" || typeof doc.appCompose !== "string" || !Array.isArray(doc.eventLog)) throw new Error("not a document");
  } catch {
    add("format", false, "The document is not a runtime evidence document.");
    return { doc: null, checks, open };
  }
  add("format", doc.format === EVIDENCE_FORMAT, `Format ${String(doc.format)}.`);
  add(
    "subject",
    doc.chainId === expected.chainId && lower(doc.identityRegistry) === lower(expected.identityRegistry) && doc.agentId === expected.agentId.toString() && lower(doc.agentWallet) === lower(expected.agentWallet),
    `Agent ${doc.agentId} on chain ${doc.chainId}, wallet ${doc.agentWallet}.`,
  );
  add("binding", doc.binding === expected.binding, "The document carries the binding the registry computes for this agent and wallet now.");
  add("compose", sha256Hex(doc.appCompose) === doc.composeHash && doc.composeHash === expected.measurement, "sha256 of the app compose is the measurement on chain.");
  if (pins.composeHashes?.length) add("allowed", pins.composeHashes.some((h) => lower(h) === lower(doc.composeHash)), "The measured compose is on the reader's list of released compose hashes.");
  else unsettled("allowed", "No list of released compose hashes was given, so any measured compose is accepted. Pass the hashes published with each release.");

  if (doc.type !== "tdx" || !doc.quote) {
    add("attested", false, "This evidence comes from a development runtime and is not attested.");
    return { doc, checks, open };
  }

  let quote: TdxQuote;
  try {
    quote = parseQuote(doc.quote);
    add("quote", true, `A TDX v${quote.version} quote with a ${quote.report} report.`);
  } catch (error) {
    add("quote", false, (error as Error).message);
    return { doc, checks, open };
  }
  add("report_data", same(quote.reportData, reportDataOf(expected.binding)), "The quote's report data is the binding.");
  const attributes = attributeFault(quote.tdAttributes) ?? (quote.mrServiceTd && quote.mrServiceTd.some((b) => b) ? "The TD is bound to service TDs." : null);
  add("td_attributes", attributes === null, attributes ?? "The TD runs without debug, profiling, migration or service TDs.");

  let attested: DstackAttestation | null = null;
  try {
    if (!doc.attestation) throw new Error("The document has no dstack attestation.");
    attested = decodeAttestation(fromHex(doc.attestation));
    const consistent = same(attested.quote, fromHex(doc.quote)) && canonical(attested.eventLog) === canonical(doc.eventLog) && same(attested.reportData, reportDataOf(expected.binding)) && (doc.vmConfig == null || doc.vmConfig === attested.config);
    add("attestation", consistent, consistent ? "The quote, event log, report data and VM configuration are the ones in dstack's attestation." : "The quote, event log, report data or VM configuration differ from dstack's attestation.");
  } catch (error) {
    add("attestation", false, (error as Error).message);
  }

  const faults = doc.eventLog.map(eventFault).filter((f) => f !== null);
  add("event_log", faults.length === 0, faults[0] ?? "Every runtime event's digest follows from its name and payload.");
  let mrs: Uint8Array[];
  try {
    mrs = replayRtmrs(doc.eventLog);
  } catch (error) {
    add("rtmr3", false, (error as Error).message);
    return { doc, checks, open };
  }
  add("boot_log", [0, 1, 2].every((i) => same(mrs[i]!, quote.rtmrs[i]!)), "Replaying the boot events gives the quote's RTMR0, RTMR1 and RTMR2.");
  add("rtmr3", same(mrs[3]!, quote.rtmrs[3]!), "Replaying the runtime events gives the quote's RTMR3.");

  const runtime = doc.eventLog.filter((e) => e.imr === 3 && e.event_type === DSTACK_RUNTIME_EVENT);
  const payloads = (name: string) => runtime.filter((e) => e.event === name).map((e) => lower(e.event_payload));
  const once = (name: string) => {
    const found = payloads(name);
    return found.length === 1 ? found[0]! : null;
  };
  const missing = RUNTIME_ONCE.filter((name) => payloads(name).length !== 1);
  add("runtime_events", missing.length === 0, missing.length ? `RTMR3 does not log exactly one of: ${missing.join(", ")}.` : "RTMR3 logs dstack's boot sequence, each step once.");
  add("compose_event", once("compose-hash") === lower(doc.composeHash), "RTMR3 measured exactly one compose hash, and it is this one.");
  const appId = once("app-id");
  add("app_id", appId !== null && appId === lower(doc.appId), `RTMR3 names app ${appId ?? "none"}${appId === lower(doc.appId) ? "" : `, the document ${doc.appId ?? "none"}`}.`);
  const instanceId = once("instance-id");
  add("instance_id", instanceId !== null && instanceId === lower(doc.instanceId), `RTMR3 names instance ${instanceId ?? "none"}.`);
  const osImage = once("os-image-hash");
  add("os_image", osImage !== null && osImage === lower(doc.osImageHash), `RTMR3 names OS image ${osImage ?? "none"}.`);

  let provider: { name?: unknown; id?: unknown } | null = null;
  try {
    provider = JSON.parse(Buffer.from(fromHex(once("key-provider") ?? "")).toString("utf8"));
  } catch {
    provider = null;
  }
  let compose: { kms_enabled?: unknown; docker_compose_file?: unknown; pre_launch_script?: unknown; init_script?: unknown; allowed_envs?: unknown; key_provider?: unknown } = {};
  try {
    compose = JSON.parse(doc.appCompose);
  } catch {
    compose = {};
  }
  const kmsId = provider && provider.name === "kms" && typeof provider.id === "string" ? lower(provider.id) : null;
  add("key_provider", kmsId !== null && compose.kms_enabled === true, kmsId ? `Keys come from the KMS with root key ${kmsId.slice(0, 24)}….` : "RTMR3 names no KMS as the key provider, or the compose does not enable it.");

  const images = typeof compose.docker_compose_file === "string" ? composeImages(compose.docker_compose_file) : [];
  const loose = images.filter((image) => !pinned(image));
  add("images_pinned", images.length > 0 && loose.length === 0, loose.length ? `Not pinned by digest: ${loose.join(", ")}.` : images.length ? `Every image is pinned by digest (${images.length}).` : "The compose names no image.");
  const environment = typeof compose.docker_compose_file === "string" ? measuredEnvironment(compose.docker_compose_file, SERVICE) : null;
  const unmeasured = unmeasuredInputs(compose);
  const dev = environment?.get("SA_DEV");
  add(
    "settings_measured",
    environment !== null && unmeasured.length === 0 && (dev === undefined || dev === "0"),
    !environment ? `The compose has no environment block for ${SERVICE}.` : unmeasured.length ? `Not fixed by the measurement: ${unmeasured.join("; ")}.` : dev && dev !== "0" ? "The compose runs the desk in development mode." : "Every setting but the secrets is written into the measured compose, and each secret reaches only the setting of its own name.",
  );
  const scripts = [compose.pre_launch_script, ...(Array.isArray(compose.init_script) ? compose.init_script : [compose.init_script])].filter((s) => typeof s === "string" && s.trim());
  if (scripts.length) unsettled("scripts", `The compose runs ${scripts.length} pre-launch or init script(s) before the app. They are measured, but what they fetch is not: read them in appCompose.`);
  if (Array.isArray(compose.allowed_envs) && compose.allowed_envs.length) {
    unsettled("envs", `Encrypted environment variables are not measured: ${compose.allowed_envs.join(", ")}. The code fixes what they can change.`);
  }

  if (pins.appIds?.length) add("app_pinned", appId !== null && pins.appIds.some((id) => lower(id) === appId), "The app id is the deployment the reader trusts.");
  else unsettled("app_pinned", `The app id ${appId ?? "(none)"} is not compared with a known deployment. Pass the app id the desk's domain publishes in its _dstack-app-address record.`);
  if (pins.kmsIds?.length) add("kms_pinned", kmsId !== null && pins.kmsIds.some((id) => lower(id) === kmsId), "The key provider is the KMS the reader trusts.");
  else unsettled("kms_pinned", "The KMS root key is not compared with a known KMS. Pass the KMS id from the app's KMS contract or Phala's KMS info.");
  if (pins.osImages?.length) add("os_pinned", osImage !== null && pins.osImages.some((h) => lower(h) === osImage), "The OS image is one the reader accepts.");
  else unsettled("os_pinned", `OS image ${osImage ?? "(none)"} is not compared with a list of dstack releases.`);
  if (pins.boot?.length) {
    const match = pins.boot.some((b) => lower(b.mrtd) === plain(quote.mrTd) && lower(b.rtmr0) === plain(quote.rtmrs[0]!) && lower(b.rtmr1) === plain(quote.rtmrs[1]!) && lower(b.rtmr2) === plain(quote.rtmrs[2]!));
    add("boot_pinned", match, "MRTD and RTMR0-2 are those of a known dstack OS image on this VM size.");
  } else {
    unsettled("boot_pinned", "MRTD and RTMR0-2 are not compared with a known dstack OS image. Compute them with dstack-mr for this image and VM size, or read them from Phala's trust center.");
  }
  return { doc, checks, open };
}

/** Intel's TCB statuses, as dcap-qvl reports them. */
export type TcbStatus =
  | "UpToDate"
  | "SWHardeningNeeded"
  | "ConfigurationNeeded"
  | "ConfigurationAndSWHardeningNeeded"
  | "OutOfDate"
  | "OutOfDateConfigurationNeeded"
  | "TDRelaunchAdvised"
  | "TDRelaunchAdvisedConfigurationNeeded";

/**
 * Accepted unless the reader says otherwise: the platform has every TCB update Intel has released. SWHardeningNeeded
 * means the remaining advisories are mitigated in software, which dstack's kernel does; the advisories are reported.
 */
export const ACCEPTED_TCB: readonly TcbStatus[] = ["UpToDate", "SWHardeningNeeded"];

export interface QuoteVerdict {
  ok: boolean;
  status: string;
  advisories: string[];
  /** Where the collateral came from. */
  source?: string;
  /** Why the quote was refused, when it was. */
  reason?: string;
}

export interface QuoteOptions {
  /** A PCCS to fetch collateral from. Phala's (`https://pccs.phala.network`) when unset. */
  pccsUrl?: string;
  /** Fetch collateral from Intel's own PCS instead of a PCCS. */
  intel?: boolean;
  /** A deadline for the whole collateral fetch. */
  timeoutMs?: number;
  /** TCB statuses to accept. `ACCEPTED_TCB` when unset. */
  accept?: readonly TcbStatus[];
  /** Collateral fetched earlier, to verify without the network. It is valid until its TCB info's `nextUpdate`. */
  collateral?: unknown;
  /** Seconds since the epoch to verify at. Now when unset. */
  now?: number;
  /** A different root of trust, for tests against dstack's mock PKI. Never set it for a real quote. */
  rootCa?: Uint8Array;
}

/** The collateral could not be fetched, or is not valid at the time asked: the quote was not judged either way. */
export class CollateralError extends Error {}

// dcap-qvl throws these when the collateral, not the quote, is out of date; anything else it throws judges the quote.
const STALE = /^(TCBInfo expired|TCBInfo issue date is in the future|QE Identity expired|QE Identity issue date is in the future|CRL is expired|CRL is not yet valid)/;

const sourceOf = (options: QuoteOptions) => (options.collateral ? "collateral given" : options.intel ? "https://api.trustedservices.intel.com" : (options.pccsUrl?.trim() || "https://pccs.phala.network"));

/** Intel's collateral for a quote, kept to verify the quote again later without the network. */
export async function fetchCollateral(quote: Hex, options: QuoteOptions = {}): Promise<unknown> {
  const { getCollateral, INTEL_PCS_URL, PHALA_PCCS_URL } = await import("@phala/dcap-qvl");
  const url = options.intel ? INTEL_PCS_URL : options.pccsUrl?.trim() || PHALA_PCCS_URL;
  try {
    return await getCollateral(url, Buffer.from(fromHex(quote)), { timeoutMs: options.timeoutMs ?? 20_000 });
  } catch (error) {
    throw new CollateralError(`Intel's collateral could not be fetched from ${new URL(url).host}: ${(error as Error).message}`, { cause: error });
  }
}

/**
 * Checks the quote's signature chain to Intel's root, the QE identity and the TCB level, with debug TDs and TDs bound
 * to service TDs refused. Throws `CollateralError` when it cannot decide; returns `ok: false` when the quote fails.
 */
export async function verifyQuote(quote: Hex, options: QuoteOptions | string = {}): Promise<QuoteVerdict> {
  const opts = typeof options === "string" ? { pccsUrl: options } : options;
  const { QuoteVerifier } = await import("@phala/dcap-qvl");
  const collateral = opts.collateral ?? (await fetchCollateral(quote, opts));
  const verifier = (opts.rootCa ? QuoteVerifier.newWithRootCa(Buffer.from(opts.rootCa)) : QuoteVerifier.newProd()).allowDebug(false).allowServiceTd(false);
  const source = sourceOf(opts);
  let report: { status: string; advisory_ids: string[] };
  try {
    report = verifier.verify(Buffer.from(fromHex(quote)), collateral as never, opts.now ?? Math.floor(Date.now() / 1000));
  } catch (error) {
    const message = (error as Error).message;
    if (STALE.test(message)) throw new CollateralError(`Intel's collateral from ${source} is not valid now: ${message}.`, { cause: error });
    return { ok: false, status: "Invalid", advisories: [], source, reason: message };
  }
  const accept = opts.accept ?? ACCEPTED_TCB;
  const ok = accept.includes(report.status as TcbStatus);
  return { ok, status: report.status, advisories: report.advisory_ids, source, ...(ok ? {} : { reason: `TCB status ${report.status} is not accepted (accepted: ${accept.join(", ")}).` }) };
}
