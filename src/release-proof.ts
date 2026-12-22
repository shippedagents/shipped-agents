import type { DatabaseSync } from "node:sqlite";
import { encodeFunctionData, isAddressEqual, keccak256, type Address, type Hash } from "viem";
import { readersOf } from "./board/witness.ts";
import { CHAIN_ID } from "./chain.ts";
import { evidenceHashOf } from "./evidence.ts";
import { agreed } from "./pinned/holdings.ts";
import { engagementRegistryAbi } from "./registry.ts";
import type { ReleaseGas } from "./release-gas.ts";

interface Runtime {
  agentId: bigint;
  binding: Hash;
  desk: Address;
  registry: Address;
  measurement: Hash;
  uri: string;
}

type Reservation = NonNullable<ReturnType<ReleaseGas["lookup"]>>;

/** A lost receipt leaves the original proof and nonce reserved. Never generate a second proof to find out what landed. */
export async function recoverRuntime(db: DatabaseSync, urls: readonly string[], pending: Reservation,
  { agentId, binding, desk, registry, measurement, uri }: Runtime, readers = readersOf(urls)) {
  const evidence = evidenceHashOf(pending.evidence);
  const data = encodeFunctionData({ abi: engagementRegistryAbi, functionName: "setRuntime", args: [agentId, "tdx", measurement, uri, evidence] });
  if (keccak256(data) !== pending.call) throw new Error("The reserved proof no longer matches the runtime call.");
  const hashes = db.prepare("select tx from gas where chain_id = ? and wallet = ? and nonce = ?")
    .all(CHAIN_ID, desk.toLowerCase(), pending.nonce).map(r => r.tx as Hash);
  if (!hashes.length) throw new Error("Missing signature record for the reserved runtime.");
  const { value } = await agreed(readers, CHAIN_ID, Math.floor(Date.now() / 1000), async (reads, blockNumber) => {
    if (await reads.getChainId() !== CHAIN_ID) throw new Error("Wrong runtime chain.");
    const [mode, active, hash, bound, at] = await reads.readContract({
      address: registry, abi: engagementRegistryAbi, functionName: "runtimeOf", args: [agentId], blockNumber,
    });
    if (mode !== "tdx" || active !== measurement || hash !== evidence || bound !== binding || !at) throw new Error("Runtime not confirmed.");
    for (const hash of hashes) {
      const receipt = await reads.getTransactionReceipt({ hash }).catch(() => null);
      if (!receipt || receipt.status !== "success" || receipt.blockNumber >= blockNumber) continue;
      const [tx, block] = await Promise.all([reads.getTransaction({ hash }), reads.getBlock({ blockNumber: receipt.blockNumber })]);
      if (receipt.transactionHash !== hash || block.hash !== receipt.blockHash || block.transactions[receipt.transactionIndex] !== hash
        || tx.hash !== hash || tx.blockHash !== block.hash || tx.chainId !== CHAIN_ID || tx.nonce !== pending.nonce
        || tx.value || !isAddressEqual(tx.from, desk) || !tx.to || !isAddressEqual(tx.to, registry) || tx.input !== data) {
        throw new Error("Runtime receipt mismatch.");
      }
      return { transactionHash: hash, blockHash: block.hash, blockNumber: receipt.blockNumber };
    }
    throw new Error("Awaiting the reserved runtime receipt.");
  });
  return value;
}
