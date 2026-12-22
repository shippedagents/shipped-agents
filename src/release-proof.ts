import { encodeFunctionData, isAddressEqual, keccak256, TransactionNotFoundError, TransactionReceiptNotFoundError, type Address, type Hash, type PublicClient } from "viem";
import { readersOf } from "./board/witness.ts";
import { CHAIN_ID } from "./chain.ts";
import { evidenceHashOf } from "./evidence.ts";
import { DeskError } from "./errors.ts";
import { agreed as agreedOn } from "./pinned/holdings.ts";
import { engagementRegistryAbi } from "./registry.ts";
import type { Landed } from "./release-gas.ts";

interface Runtime {
  agentId: bigint;
  binding: Hash;
  desk: Address;
  registry: Address;
  measurement: Hash;
  uri: string;
}

/**
 * Where a nonce of the desk stands, as two readers on different hosts see it. `landed`: one of the versions passed in was
 * mined before the block they agree on. `passed`: the nonce is used and none of them was. `landing`: a reader shows one
 * of them mined after that block, so it is read again shortly. `held`: a reader holds one of them, or some transaction at
 * the nonce, unmined. `unseen`: no reader knows any of them and the nonce is unused.
 */
export type Standing =
  | { state: "landed"; latest: number; landed: Landed }
  | { state: "passed"; latest: number }
  | { state: "landing"; latest: number; pending: number[] }
  | { state: "held"; latest: number; pending: number[] }
  | { state: "unseen"; latest: number; pending: number[] };

/** Two readers on different hosts at one block, said in the renewal's own words when they cannot be had. */
async function agreed<T>(...args: Parameters<typeof agreedOn<T>>) {
  try {
    return await agreedOn(...args);
  } catch (error) {
    if (error instanceof DeskError && error.code === "two_readers") {
      throw new DeskError(409, "two_readers", "The renewal reads the chain on two current readers on different hosts, and fewer answered. Nothing was changed. Try again shortly.");
    }
    if (error instanceof DeskError && error.code === "readers_disagree") {
      throw new DeskError(409, "readers_disagree", "The chain readers do not agree on the renewal's nonce, receipts or registry. Nothing was changed. Try again shortly.");
    }
    throw error;
  }
}

const missing = (error: unknown) => error instanceof TransactionReceiptNotFoundError || error instanceof TransactionNotFoundError;
const seconds = () => Math.floor(Date.now() / 1000);

/**
 * Reads every version the desk signed at `nonce` on two readers. A receipt counts only up to the block both readers hold,
 * checked against its block and its transaction: the desk's nonce, its registry call and no value.
 */
export async function readSend(readers: readonly PublicClient[], desk: Address, nonce: number, hashes: readonly Hash[],
  { registry, now = seconds() }: { registry?: Address; now?: number } = {}): Promise<Standing> {
  const { value } = await agreed(readers, CHAIN_ID, now, async (reads, blockNumber) => {
    if (await reads.getChainId() !== CHAIN_ID) throw new Error("Wrong runtime chain.");
    const latest = await reads.getTransactionCount({ address: desk, blockNumber });
    for (const hash of hashes) {
      const receipt = await reads.getTransactionReceipt({ hash }).catch((error: unknown) => (missing(error) ? null : Promise.reject(error)));
      // The nonce count at the agreed block includes what that block mined, so its receipts count too.
      if (!receipt || receipt.blockNumber > blockNumber) continue;
      const [tx, block] = await Promise.all([reads.getTransaction({ hash }), reads.getBlock({ blockNumber: receipt.blockNumber })]);
      if (receipt.transactionHash !== hash || block.hash !== receipt.blockHash || block.transactions[receipt.transactionIndex] !== hash
        || tx.hash !== hash || tx.blockHash !== block.hash || tx.chainId !== CHAIN_ID || tx.nonce !== nonce || tx.value
        || !isAddressEqual(tx.from, desk) || !tx.to || (registry && !isAddressEqual(tx.to, registry))) throw new Error("Runtime receipt mismatch.");
      const l1 = (receipt as { l1Fee?: bigint | string | null }).l1Fee;
      const spent = receipt.gasUsed * receipt.effectiveGasPrice + (l1 === undefined || l1 === null ? 0n : BigInt(l1));
      return { latest, landed: { hash, status: receipt.status, spent, blockNumber: receipt.blockNumber, blockHash: block.hash } as Landed };
    }
    return { latest, landed: null };
  });
  if (value.landed) return { state: "landed", latest: value.latest, landed: value.landed };
  if (value.latest > nonce) return { state: "passed", latest: value.latest };
  // The pending pool is no block's: each reader answers for its own, and both must show nothing at the nonce.
  const views = (await Promise.allSettled(readers.map(async (reads) => {
    const [pending, found] = await Promise.all([
      reads.getTransactionCount({ address: desk, blockTag: "pending" }),
      Promise.all(hashes.map((hash) => reads.getTransaction({ hash }).then((tx) => (tx.blockNumber === null ? "held" : "mined"), (error: unknown) => (missing(error) ? null : Promise.reject(error))))),
    ]);
    return { pending, mined: found.includes("mined"), known: found.some((f) => f !== null) };
  }))).flatMap((r) => (r.status === "fulfilled" ? [r.value] : []));
  if (views.length < 2) throw new Error("Two chain readers are needed to read the desk's pending nonce, and fewer answered.");
  const pending = views.map((v) => v.pending);
  // A reader that shows one mined after the agreed block is ahead of it: the receipt is read again, never replaced.
  if (views.some((v) => v.mined)) return { state: "landing", latest: value.latest, pending };
  if (views.some((v) => v.known || v.pending > nonce)) return { state: "held", latest: value.latest, pending };
  return { state: "unseen", latest: value.latest, pending };
}

/** The desk's mined nonce at a block two readers agree on, and each reader's pending nonce. */
export async function deskNonces(readers: readonly PublicClient[], desk: Address, now = seconds()) {
  const { value: latest } = await agreed(readers, CHAIN_ID, now, async (reads, blockNumber) => {
    if (await reads.getChainId() !== CHAIN_ID) throw new Error("Wrong runtime chain.");
    return reads.getTransactionCount({ address: desk, blockNumber });
  });
  const pending = (await Promise.allSettled(readers.map((reads) => reads.getTransactionCount({ address: desk, blockTag: "pending" }))))
    .flatMap((r) => (r.status === "fulfilled" ? [r.value] : []));
  if (pending.length < 2) throw new Error("Two chain readers are needed to read the desk's pending nonce, and fewer answered.");
  return { latest, pending };
}

/** The registry's runtime record for an agent, as two readers agree on it, or null where it has none. */
export async function readRuntime(readers: readonly PublicClient[], registry: Address, agentId: bigint, now = seconds()) {
  const { value } = await agreed(readers, CHAIN_ID, now, async (reads, blockNumber) => {
    if (await reads.getChainId() !== CHAIN_ID) throw new Error("Wrong runtime chain.");
    const [mode, measurement, evidenceHash, binding, at] = await reads.readContract({
      address: registry, abi: engagementRegistryAbi, functionName: "runtimeOf", args: [agentId], blockNumber,
    });
    return at ? { mode, measurement: measurement.toLowerCase() as Hash, evidenceHash: evidenceHash.toLowerCase() as Hash, binding: binding.toLowerCase() as Hash } : null;
  });
  return value;
}

/** Whether `evidence` is the proof the registry holds for the agent now, on two readers: what a landed version must show. */
export async function confirmRuntime(readers: readonly PublicClient[], evidence: string, { agentId, binding, registry, measurement }: Runtime, now = seconds()) {
  const held = await readRuntime(readers, registry, agentId, now);
  return !!held && held.mode === "tdx" && held.measurement === measurement.toLowerCase()
    && held.evidenceHash === evidenceHashOf(evidence).toLowerCase() && held.binding === binding.toLowerCase();
}

/** The exact call a reserved proof was signed for: a version that does not match it is not this proof. */
export const runtimeCall = (evidence: string, { agentId, measurement, uri }: Pick<Runtime, "agentId" | "measurement" | "uri">) =>
  keccak256(encodeFunctionData({ abi: engagementRegistryAbi, functionName: "setRuntime", args: [agentId, "tdx", measurement, uri, evidenceHashOf(evidence)] }));

export { readersOf };
