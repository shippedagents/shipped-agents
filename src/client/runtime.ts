import { getAddress, hexToBytes, parseAbi, ContractFunctionRevertedError, BaseError, type Address, type Hash, type PublicClient } from "viem";

/**
 * Which runtime made a report, and whether its release was approved when the report was delivered. Runs in a browser:
 * hashing goes through Web Crypto, and every read through the client the caller hands in.
 */

/** dstack's event type for runtime events, the ones extended into RTMR3. */
export const DSTACK_RUNTIME_EVENT = 0x08000001;

/** One entry of dstack's event log, in the JSON form an agent's runtime evidence carries it. */
export interface EventEntry {
  imr: number;
  event_type: number;
  digest: string;
  event: string;
  event_payload: string;
  /** 2 for events hashed as canonical JSON. Absent means 1. */
  version?: 1 | 2;
}

const plain = (value: string | null | undefined) => (value ?? "").replace(/^0x/i, "").toLowerCase();
const bytesOf = (value: string) => {
  const hex = plain(value);
  if (hex.length % 2 || !/^[0-9a-f]*$/.test(hex)) throw new Error(`${value.slice(0, 16)} is not hex.`);
  return hexToBytes(`0x${hex}`);
};
const join = (parts: Uint8Array[]) => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
};
const sha384 = async (...parts: Uint8Array[]) => new Uint8Array(await crypto.subtle.digest("SHA-384", join(parts)));

/** The exact bytes dstack hashes for a runtime event. */
export function eventPreimage(entry: Pick<EventEntry, "event" | "event_payload" | "version">): Uint8Array {
  if (entry.version === 2) {
    // RFC 8785 for these three fields is sorted keys, no whitespace and JSON.stringify's string escaping.
    return new TextEncoder().encode(`{"name":${JSON.stringify(entry.event)},"payload":"${plain(entry.event_payload)}","type":${DSTACK_RUNTIME_EVENT}}`);
  }
  const type = new Uint8Array(4);
  new DataView(type.buffer).setUint32(0, DSTACK_RUNTIME_EVENT, true);
  const colon = new TextEncoder().encode(":");
  return join([type, colon, new TextEncoder().encode(entry.event), colon, bytesOf(entry.event_payload)]);
}

/** What RTMR3 says of a runtime: the register replayed from its events, and the compose hash and app id it measured. */
export interface MeasuredRuntime {
  rtmr3: Uint8Array;
  /** Null unless RTMR3 measured exactly one. */
  composeHash: Hash | null;
  appId: Address | null;
}

/**
 * Replays RTMR3 from an event log: each runtime event's digest is recomputed from its name and payload, so the names
 * and payloads read here are the ones the register holds once the replay equals the quote's.
 */
export async function measuredRuntime(log: readonly EventEntry[]): Promise<MeasuredRuntime> {
  let rtmr3 = new Uint8Array(48);
  const runtime: EventEntry[] = [];
  for (const entry of log) {
    if (entry.imr !== 3) continue;
    const digest = entry.event_type === DSTACK_RUNTIME_EVENT ? await sha384(eventPreimage(entry)) : bytesOf(entry.digest);
    rtmr3 = await sha384(rtmr3, digest);
    if (entry.event_type === DSTACK_RUNTIME_EVENT) runtime.push(entry);
  }
  const once = (name: string, size: number) => {
    const found = runtime.filter((e) => e.event === name).map((e) => plain(e.event_payload));
    return found.length === 1 && found[0]!.length === size * 2 ? `0x${found[0]}` : null;
  };
  const app = once("app-id", 20);
  return { rtmr3, composeHash: once("compose-hash", 32) as Hash | null, appId: app ? getAddress(app) : null };
}

/** Whether an app's contract allowed a compose hash at a time, and whether it does now. */
export interface Approval {
  /** The last Base block at or before the time asked about, and its timestamp. */
  block: bigint;
  at: number;
  /** False when no contract was at the app's address then. */
  contract: boolean;
  /** The app's key epoch then, or null for an app contract that has none. */
  epoch: bigint | null;
  allowed: boolean;
  now: { block: bigint; epoch: bigint | null; allowed: boolean };
}

/** Reads what an app's contract allowed at a time. */
export type ApprovalReader = (app: Address, composeHash: Hash, at: number) => Promise<Approval>;

const APP_ABI = parseAbi(["function currentAppEpoch() view returns (uint256)", "function allowedComposeHashesAtEpoch(uint256 epoch, bytes32 composeHash) view returns (bool)", "function allowedComposeHashes(bytes32 composeHash) view returns (bool)"]);

const reverted = (error: unknown) => error instanceof BaseError && Boolean(error.walk((e) => e instanceof ContractFunctionRevertedError));

/**
 * The last block whose timestamp is at or before `at`, or null when the chain starts after it. Interpolation and halving
 * take turns, so blocks evenly spaced in time are found in a few reads, and any spacing in about twice log2 of the
 * chain's length.
 */
export async function blockAtOrBefore(reads: PublicClient, at: number, latest?: { number: bigint; timestamp: bigint }): Promise<{ number: bigint; timestamp: number } | null> {
  const head = latest ?? await reads.getBlock();
  if (Number(head.timestamp) <= at) return { number: head.number, timestamp: Number(head.timestamp) };
  const first = await reads.getBlock({ blockNumber: 0n });
  if (Number(first.timestamp) > at) return null;
  let lo = { number: 0n, timestamp: Number(first.timestamp) };
  let hi = { number: head.number, timestamp: Number(head.timestamp) };
  for (let turn = 0; hi.number - lo.number > 1n; turn++) {
    const span = hi.number - lo.number;
    const guess = turn % 2 === 0 && hi.timestamp > lo.timestamp ? lo.number + (span * BigInt(at - lo.timestamp)) / BigInt(hi.timestamp - lo.timestamp) : lo.number + span / 2n;
    const n = guess <= lo.number ? lo.number + 1n : guess >= hi.number ? hi.number - 1n : guess;
    const block = await reads.getBlock({ blockNumber: n });
    if (Number(block.timestamp) <= at) lo = { number: n, timestamp: Number(block.timestamp) };
    else hi = { number: n, timestamp: Number(block.timestamp) };
  }
  return lo;
}

/**
 * Approvals as the app's contract on Base records them: dstack's `DstackApp`, whose address is the app id. A compose
 * hash is approved at a block when the contract allows it at the app's key epoch current then, as the key service
 * decides a boot (`allowedComposeHashesAtEpoch`); an app contract with no epochs answers `allowedComposeHashes`.
 */
export function appApprovals(reads: PublicClient): ApprovalReader {
  const allowedAt = async (app: Address, composeHash: Hash, blockNumber: bigint) => {
    let epoch: bigint | null;
    try {
      epoch = await reads.readContract({ address: app, abi: APP_ABI, functionName: "currentAppEpoch", blockNumber });
    } catch (error) {
      if (!reverted(error)) throw error;
      epoch = null;
    }
    const allowed = epoch === null ? await reads.readContract({ address: app, abi: APP_ABI, functionName: "allowedComposeHashes", args: [composeHash], blockNumber }) : await reads.readContract({ address: app, abi: APP_ABI, functionName: "allowedComposeHashesAtEpoch", args: [epoch, composeHash], blockNumber });
    return { epoch, allowed };
  };
  return async (app, composeHash, at) => {
    const latest = await reads.getBlock();
    if (Number(latest.timestamp) < at) throw new Error("The latest Base block predates delivery. Try again once Base has caught up.");
    const head = latest.number;
    const then = await blockAtOrBefore(reads, at, latest);
    const now = await allowedAt(app, composeHash, head);
    if (!then) return { block: 0n, at, contract: false, epoch: null, allowed: false, now: { block: head, ...now } };
    const code = await reads.getCode({ address: app, blockNumber: then.number });
    if (!code || code === "0x") return { block: then.number, at: then.timestamp, contract: false, epoch: null, allowed: false, now: { block: head, ...now } };
    return { block: then.number, at: then.timestamp, contract: true, ...(await allowedAt(app, composeHash, then.number)), now: { block: head, ...now } };
  };
}
