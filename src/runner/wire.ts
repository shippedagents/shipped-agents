import { createCipheriv, createDecipheriv, createHash, createHmac, createPrivateKey, createPublicKey, diffieHellman, generateKeyPairSync, hkdfSync, randomBytes, sign, timingSafeEqual, verify, type KeyObject } from "node:crypto";
import { z } from "zod";

/**
 * The channel between the desk and the runner, the machine that runs workrooms away from the desk. The runner only ever
 * makes HTTPS requests to the desk; the desk never connects to it. Both ends import this file: the shapes of every
 * request and answer, the runner's signature on its requests, the desk's MAC on its answers, and the sealing of a hire's
 * test secrets to the runner's key.
 *
 *   POST /v1/runner/beat                          Beat → BeatAnswer
 *   GET  /v1/runner/work?wait=<s>                 → Work, held up to `wait` seconds while there is none
 *   POST /v1/runner/rooms/<instance>/opened       Opened → { ok: true }
 *   GET  /v1/runner/rooms/<instance>/down?offset=<n>&wait=<s>
 *                                                 → the desk's bytes for the workroom from offset n, 204 when none came
 *   POST /v1/runner/rooms/<instance>/up?offset=<n> the workroom's bytes from offset n → { received }, 409 when n is ahead
 *   POST /v1/runner/rooms/<instance>/closed       Closed → { ok: true }
 *
 * Each direction of a workroom's stream is a byte log with offsets, so a request lost in either direction is sent
 * again from where the other end stands, and a gap shorter than `ROOM_GRACE_SECONDS` loses nothing.
 */

export const RUNNER_PROTOCOL = 2;
export const AUTH_HEADER = "x-runner-auth";
export const MAC_HEADER = "x-desk-mac";
export const OFFSET_HEADER = "x-offset";
/**
 * On a stream request or answer: the sender's side of the stream has ended, and this is its length in bytes. Sent on the
 * request or answer whose bytes reach that length, or with none once they have. The signature and the MAC cover it.
 */
export const END_HEADER = "x-end";
/** How far a request's time may be from the desk's clock, in seconds. */
export const CLOCK_SKEW_SECONDS = 60;
/** A runner is live while its last beat is younger than this, in seconds. */
export const LIVE_SECONDS = 45;
/** How long a workroom may go without the runner touching it before the desk counts it lost, in seconds. */
export const ROOM_GRACE_SECONDS = 90;
/** The most bytes one down answer or up request carries. */
export const CHUNK_MAX = 4 << 20;
/** The longest a work or down request is held, in seconds. */
export const WAIT_MAX = 25;
export const BEAT_SECONDS = 15;

const hex32 = z.string().regex(/^[0-9a-f]{64}$/);
const instance = z.string().regex(/^[0-9a-f]{32}$/);
const address = z.string().regex(/^0x[0-9a-fA-F]{40}$/);
const count = z.number().int().nonnegative();

// Hosts a hire names.

/** Public code hosts every runner workroom with network may reach, whatever the hire names. */
export const CODE_HOSTS: readonly string[] = [
  "github.com",
  "codeload.github.com",
  "objects.githubusercontent.com",
  "raw.githubusercontent.com",
  "release-assets.githubusercontent.com",
  "gitlab.com",
  "codeberg.org",
  "bitbucket.org",
  "registry.npmjs.org",
  "binaries.soliditylang.org",
];
export const SITES_MAX = 5;
export const HOSTS_MAX = 20;
export const SECRETS_MAX = 10;
export const SECRET_BYTES_MAX = 4096;
/** A secret's name, as the agent and the commands refer to it: an environment variable's name. */
export const SECRET_NAME = /^[A-Z][A-Z0-9_]{0,63}$/;
/** Names a secret may not take: the job's own environment, and the proxy's. */
export const RESERVED_NAMES: ReadonlySet<string> = new Set(["PATH", "HOME", "TMPDIR", "LANG", "HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY", "NODE_USE_ENV_PROXY", "PYTHONSAFEPATH", "PYTHONNOUSERSITE"]);
/** Where a site says which wallets may have it tested: one wallet address per line. */
export const PROOF_PATH = "/.well-known/shipped-agents.txt";

const HOST = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,61}[a-z0-9]$/;
const INTERNAL = /(^|\.)(localhost|local|internal|intranet|lan|home\.arpa|corp|test|example|invalid|onion)$/;
/** Shipped's own domain, the desk's among them, and Phala's, where the desk runs: never a hire's to reach. */
const OURS = /(^|\.)(shippedagents\.com|phala\.network|phala\.com|phala\.cloud)$/;

/** Why a name may not go on a hire's list, or null when it may: a public DNS name in lowercase, never an address. */
export function hostRefusal(name: string): string | null {
  if (!HOST.test(name)) return `${JSON.stringify(name.slice(0, 80))} is not a host name in lowercase, such as app.example.com.`;
  if (INTERNAL.test(name)) return `${name} is not a public internet host.`;
  if (OURS.test(name)) return `${name} belongs to Shipped or to the cloud the desk runs on, which no hire may reach.`;
  return null;
}

/** A host under one of the sites: the site itself, or a name ending in "." and the site. */
const underSite = (sites: readonly string[], host: string) => sites.some((site) => host === site || host.endsWith(`.${site}`));

/**
 * Whether a workroom may reach `host`: one of its proven sites or a subdomain of one, or one of the code hosts. A hire's
 * hosts add nothing beyond that: each has to be under a site already ({@link hostsOutside}), so the list never opens
 * a host no proof covers.
 */
export const allowedHost = (network: { sites: readonly string[] } | null, host: string) => network !== null && (CODE_HOSTS.includes(host) || underSite(network.sites, host));

/** A hire's hosts that are not a site or a subdomain of one: the quote refuses each. */
export const hostsOutside = (network: { sites: readonly string[]; hosts: readonly string[] }) => network.hosts.filter((host) => !underSite(network.sites, host));

/** A proof file's text names `client` when one of its lines, trimmed, is that address in any case. */
export const proofNames = (text: string, client: string) => text.split(/\r?\n/).some((line) => line.trim().toLowerCase() === client.toLowerCase());

// Requests and answers.

export const beatSchema = z.strictObject({
  version: z.string().min(1).max(40),
  /** The VM image the runner boots, by its id: the SHA-256 of its SHA256SUMS. */
  image: hex32,
  slots: z.number().int().min(1).max(4),
  free: z.number().int().min(0).max(4),
  /** False while it drains or holds work back for the machine's sake, with why. */
  accepting: z.boolean(),
  why: z.string().max(200).nullable(),
  /** Workrooms it holds a VM for. */
  rooms: z.array(instance).max(8),
});
export type Beat = z.infer<typeof beatSchema>;

export const beatAnswerSchema = z.strictObject({
  now: count,
  /**
   * The address the desk saw this beat come from: the network the runner sits behind, public side. The runner refuses
   * it, and an IPv6 one's /56, as a destination, so no workroom reaches the router or a device behind it by that
   * address; without an IPv4 one in its latest answer the runner takes no work.
   */
  seen: z.string().max(45).nullable().optional(),
  /** Workrooms the runner holds that the desk no longer knows: the runner destroys them. */
  stale: z.array(instance),
  /** The image the desk takes: a runner booting another gets no work. */
  image: hex32,
});
export type BeatAnswer = z.infer<typeof beatAnswerSchema>;

export const networkSchema = z.strictObject({
  sites: z.array(z.string()).max(SITES_MAX),
  hosts: z.array(z.string()).max(HOSTS_MAX),
});

export const openSchema = z.strictObject({
  instance,
  kind: z.enum(["build", "acceptance"]),
  /** When the workroom's life ends, in unix seconds; the runner kills its VM a minute after, whatever else happens. */
  until: count,
  protocol: z.literal(RUNNER_PROTOCOL),
  /** Null: no network at all. Otherwise its sites and hosts, and the code hosts besides. */
  network: networkSchema.nullable(),
  browser: z.boolean(),
  /** The hire's test secrets, sealed to the runner's key (`sealSecrets`), or null. */
  secrets: z.string().max(65_536).nullable(),
  /** The client's wallet, which each site's proof file must name. */
  client: address,
});
export type Open = z.infer<typeof openSchema>;

export const workSchema = z.strictObject({
  opens: z.array(openSchema).max(4),
  /** Workrooms to destroy now. */
  destroys: z.array(instance).max(8),
});
export type Work = z.infer<typeof workSchema>;

export const openedSchema = z.strictObject({
  image: hex32,
  bootMs: count,
  /** The browser's test wallet, when the workroom has a browser. */
  wallet: address.nullable(),
});
export type Opened = z.infer<typeof openedSchema>;

/**
 * `own_address`: this machine, its network or the address it is seen from. `name_mismatch`: TLS or Host named another
 * host. `no_ipv4`: the host has no IPv4 address, and workrooms reach the internet over IPv4 alone.
 */
export const REFUSED_REASONS = ["not_listed", "private_address", "own_address", "dns_failed", "port", "rate", "bytes", "connect_failed", "bad_request", "name_mismatch", "proof", "no_ipv4"] as const;

export const egressSchema = z.strictObject({
  hosts: z.array(z.strictObject({ host: z.string().max(253), port: z.number().int().min(1).max(65_535), connections: count, bytesIn: count, bytesOut: count })).max(100),
  refused: z.array(z.strictObject({ host: z.string().max(253), port: z.number().int().min(0).max(65_535), reason: z.enum(REFUSED_REASONS), count })).max(100),
  bytesIn: count,
  bytesOut: count,
});
export type Egress = z.infer<typeof egressSchema>;
export const NO_EGRESS: Egress = { hosts: [], refused: [], bytesIn: 0, bytesOut: 0 };

export const closedSchema = z.strictObject({
  /** `ended`: the workroom's stream closed and the VM stopped. `destroyed`: on the desk's word. `timeout`: its time ran out. */
  why: z.enum(["ended", "destroyed", "failed", "timeout", "refused"]),
  detail: z.string().max(300),
  egress: egressSchema,
});
export type Closed = z.infer<typeof closedSchema>;

// Between the runner and the VM, on vsock port 1024, before the workroom's stream: one JSON line each way.

export const GUEST_LINE_MAX = 1 << 16;

export const guestHelloSchema = z.strictObject({ type: z.literal("guest"), protocol: z.literal(RUNNER_PROTOCOL), bootMs: count });

export const setupSchema = z.strictObject({
  type: z.literal("setup"),
  instance,
  kind: z.enum(["build", "acceptance"]),
  until: count,
  browser: z.boolean(),
  network: z.boolean(),
  /** The sites the browser may open as pages. */
  sites: z.array(z.string()).max(SITES_MAX),
  secrets: z.record(z.string().regex(SECRET_NAME), z.string().max(SECRET_BYTES_MAX)),
});
export type Setup = z.infer<typeof setupSchema>;

export const setupAnswerSchema = z.union([
  z.strictObject({ type: z.literal("setup-ok"), wallet: address.nullable() }),
  z.strictObject({ type: z.literal("setup-failed"), why: z.string().max(300) }),
]);

// Keys.

const SPKI = { ed25519: Buffer.from("302a300506032b6570032100", "hex"), x25519: Buffer.from("302a300506032b656e032100", "hex") };
const rawOf = (key: KeyObject) => Buffer.from(key.export({ format: "der", type: "spki" })).subarray(12);
const publicOf = (kind: "ed25519" | "x25519", raw: Buffer) => createPublicKey({ key: Buffer.concat([SPKI[kind], raw]), format: "der", type: "spki" });

/** A runner as the desk pins it: its signing key, its sealing key, and the short id its requests name it by. */
export interface RunnerKey {
  id: string;
  sign: KeyObject;
  seal: Buffer;
}

/** The id a runner's requests carry: the first 16 hex characters of its signing key's SHA-256. */
export const keyId = (signRaw: Buffer) => createHash("sha256").update(signRaw).digest("hex").slice(0, 16);

/** The runners a desk pins: comma-separated `<ed25519 public hex>.<x25519 public hex>`, as `shipped-runner keys` prints them. */
export function parseRunnerKeys(value: string): RunnerKey[] {
  const keys = value
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean)
    .map((entry) => {
      const m = /^([0-9a-f]{64})\.([0-9a-f]{64})$/.exec(entry);
      if (!m) throw new Error("The pinned runners are <ed25519 public hex>.<x25519 public hex> entries, separated by commas.");
      const signRaw = Buffer.from(m[1]!, "hex");
      return { id: keyId(signRaw), sign: publicOf("ed25519", signRaw), seal: Buffer.from(m[2]!, "hex") };
    });
  if (!keys.length) throw new Error("No runner is pinned.");
  if (new Set(keys.map((k) => k.id)).size !== keys.length) throw new Error("A runner is pinned twice.");
  return keys;
}

/** A runner's own keys, as it keeps them: PKCS #8 PEM. */
export interface RunnerSecrets {
  sign: KeyObject;
  seal: KeyObject;
}

export function newRunnerKeys(): { signPem: string; sealPem: string } {
  const pem = (k: KeyObject) => k.export({ format: "pem", type: "pkcs8" }).toString();
  return { signPem: pem(generateKeyPairSync("ed25519").privateKey), sealPem: pem(generateKeyPairSync("x25519").privateKey) };
}

export function loadRunnerKeys(signPem: string, sealPem: string): RunnerSecrets & { id: string; pinned: string } {
  const sign = createPrivateKey(signPem);
  const seal = createPrivateKey(sealPem);
  if (sign.asymmetricKeyType !== "ed25519" || seal.asymmetricKeyType !== "x25519") throw new Error("The runner's keys are an Ed25519 key and an X25519 key.");
  const signRaw = rawOf(createPublicKey(sign));
  return { sign, seal, id: keyId(signRaw), pinned: `${signRaw.toString("hex")}.${rawOf(createPublicKey(seal)).toString("hex")}` };
}

// The runner's signature on each request.

const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const b64u = (bytes: Uint8Array) => Buffer.from(bytes).toString("base64url");
/** An absent stream header, as the signed and MAC'd strings write it. */
const none = (value: string | null | undefined) => value ?? "-";
const signed = (method: string, path: string, time: number, nonce: string, body: Uint8Array, end: string | null | undefined) => Buffer.from(`shipped-runner/v1\n${method.toUpperCase()}\n${path}\n${time}\n${nonce}\n${sha256(body)}\n${none(end)}`, "utf8");

/** The `x-runner-auth` value for one request. `path` is the path and query exactly as sent; `end` its `x-end`, if any. */
export function authorize({ key, id, method, path, body = new Uint8Array(), end, now = Math.floor(Date.now() / 1000), nonce = randomBytes(16).toString("hex") }: { key: KeyObject; id: string; method: string; path: string; body?: Uint8Array; end?: string | null; now?: number; nonce?: string }): { header: string; nonce: string } {
  return { header: `v1 ${id} ${now} ${nonce} ${b64u(sign(null, signed(method, path, now, nonce, body, end), key))}`, nonce };
}

export class AuthError extends Error {}

/**
 * Checks a request's `x-runner-auth`: a pinned key, a time within `CLOCK_SKEW_SECONDS`, a nonce not seen in that window
 * (`seen` keeps them), and the signature. Answers the runner and the nonce the desk's MAC binds its answer to.
 */
export function authenticate(header: string | undefined, { keys, method, path, body = new Uint8Array(), end, now = Math.floor(Date.now() / 1000), seen }: { keys: readonly RunnerKey[]; method: string; path: string; body?: Uint8Array; end?: string | null; now?: number; seen: NonceCache }): { runner: RunnerKey; nonce: string } {
  const m = /^v1 ([0-9a-f]{16}) (\d{1,12}) ([0-9a-f]{32}) ([A-Za-z0-9_-]{86})$/.exec(header ?? "");
  if (!m) throw new AuthError("no runner signature");
  const runner = keys.find((k) => k.id === m[1]);
  if (!runner) throw new AuthError("a runner this desk does not pin");
  const time = Number(m[2]);
  if (Math.abs(time - now) > CLOCK_SKEW_SECONDS) throw new AuthError("a request time too far from the desk's clock");
  if (!verify(null, signed(method, path, time, m[3]!, body, end), runner.sign, Buffer.from(m[4]!, "base64url"))) throw new AuthError("a signature that does not verify");
  if (!seen.add(`${runner.id}:${m[3]}`, now)) throw new AuthError("a nonce already used");
  return { runner, nonce: m[3]! };
}

/** The nonces of the last `CLOCK_SKEW_SECONDS` twice over, so a replay inside the accepted window is refused. */
export class NonceCache {
  readonly #seen = new Map<string, number>();
  readonly #max: number;
  constructor(max = 50_000) {
    this.#max = max;
  }
  /** False when the nonce was seen; true, and kept, when it is new. */
  add(nonce: string, now: number): boolean {
    for (const [n, at] of this.#seen) {
      if (at >= now - 2 * CLOCK_SKEW_SECONDS && this.#seen.size < this.#max) break;
      this.#seen.delete(n);
    }
    if (this.#seen.has(nonce)) return false;
    this.#seen.set(nonce, now);
    return true;
  }
}

// The desk's MAC on each answer.

/** An answer's stream headers, as the MAC covers them. */
export interface StreamHeaders {
  offset?: string | null;
  end?: string | null;
}
const macked = (status: number, nonce: string, time: number, body: Uint8Array, { offset, end }: StreamHeaders) => Buffer.from(`shipped-desk/v1\n${status}\n${nonce}\n${time}\n${sha256(body)}\n${none(offset)}\n${none(end)}`, "utf8");

/** The secret the desk MACs its answers with: 32 random bytes in hex, held by the desk as an encrypted variable and by the runner. */
export function parseRunnerSecret(value: string): Buffer {
  if (!/^[0-9a-f]{64}$/.test(value)) throw new Error("The runner secret is 32 bytes in lowercase hex.");
  return Buffer.from(value, "hex");
}

/** The `x-desk-mac` value for an answer to the request that carried `nonce`, with its `x-offset` and `x-end`, if any. */
export function mac({ secret, status, nonce, body = new Uint8Array(), stream = {}, now = Math.floor(Date.now() / 1000) }: { secret: Buffer; status: number; nonce: string; body?: Uint8Array; stream?: StreamHeaders; now?: number }): string {
  return `v1 ${now} ${b64u(createHmac("sha256", secret).update(macked(status, nonce, now, body, stream)).digest())}`;
}

/** Checks an answer's `x-desk-mac` for the request the runner sent with `nonce`; throws when it is not the desk's. */
export function checkMac(header: string | null | undefined, { secret, status, nonce, body = new Uint8Array(), stream = {}, now = Math.floor(Date.now() / 1000) }: { secret: Buffer; status: number; nonce: string; body?: Uint8Array; stream?: StreamHeaders; now?: number }) {
  const m = /^v1 (\d{1,12}) ([A-Za-z0-9_-]{43})$/.exec(header ?? "");
  if (!m) throw new AuthError("an answer without the desk's MAC");
  const time = Number(m[1]);
  if (Math.abs(time - now) > CLOCK_SKEW_SECONDS) throw new AuthError("an answer whose time is too far from this clock");
  const want = createHmac("sha256", secret).update(macked(status, nonce, time, body, stream)).digest();
  if (!timingSafeEqual(want, Buffer.from(m[2]!, "base64url"))) throw new AuthError("an answer whose MAC is not the desk's");
}

// A hire's test secrets, sealed to the runner.

const SEAL_INFO = Buffer.from("shipped-runner secrets v1", "utf8");

/**
 * Seals `secrets` for one workroom to the runner's X25519 key: an ephemeral key, X25519, HKDF-SHA256 with the instance
 * as salt, AES-256-GCM with the instance as associated data. base64url of the ephemeral key, the nonce, the ciphertext
 * and the tag.
 */
export function sealSecrets(runnerSeal: Buffer, room: string, secrets: Record<string, string>): string {
  const eph = generateKeyPairSync("x25519");
  const shared = diffieHellman({ privateKey: eph.privateKey, publicKey: publicOf("x25519", runnerSeal) });
  const key = Buffer.from(hkdfSync("sha256", shared, Buffer.from(room, "hex"), SEAL_INFO, 32));
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(Buffer.from(room, "utf8"));
  const body = Buffer.concat([cipher.update(JSON.stringify(secrets), "utf8"), cipher.final(), cipher.getAuthTag()]);
  return b64u(Buffer.concat([rawOf(eph.publicKey), iv, body]));
}

export function openSecrets(seal: KeyObject, room: string, sealed: string): Record<string, string> {
  const bytes = Buffer.from(sealed, "base64url");
  if (bytes.length < 32 + 12 + 16) throw new Error("The sealed secrets are cut short.");
  const shared = diffieHellman({ privateKey: seal, publicKey: publicOf("x25519", bytes.subarray(0, 32)) });
  const key = Buffer.from(hkdfSync("sha256", shared, Buffer.from(room, "hex"), SEAL_INFO, 32));
  const decipher = createDecipheriv("aes-256-gcm", key, bytes.subarray(32, 44));
  decipher.setAAD(Buffer.from(room, "utf8"));
  decipher.setAuthTag(bytes.subarray(bytes.length - 16));
  const plain = Buffer.concat([decipher.update(bytes.subarray(44, bytes.length - 16)), decipher.final()]).toString("utf8");
  return z.record(z.string().regex(SECRET_NAME), z.string().max(SECRET_BYTES_MAX)).parse(JSON.parse(plain));
}
