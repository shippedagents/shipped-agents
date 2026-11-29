import { erc20Abi, parseAbi, zeroAddress, type Address, type Hash, type PrivateKeyAccount, type PublicClient, type WalletClient } from "viem";
import type { Keystore } from "./keystore.ts";
import { freshNonce, providerTypedData, readRegistry, sender, writeRegistry } from "./registry.ts";

const identityAbi = parseAbi([
  "function ownerOf(uint256 agentId) view returns (address)",
  "function getAgentWallet(uint256 agentId) view returns (address)",
  "function transferFrom(address from, address to, uint256 agentId)",
  "function setAgentWallet(uint256 agentId, address newWallet, uint256 deadline, bytes signature)",
]);

/** The ERC-8004 Identity Registry's EIP-712 message for a new agent wallet, as `eip712Domain()` reports it on 4663. */
export const agentWalletTypedData = (chainId: number, identity: Address, message: { agentId: bigint; newWallet: Address; owner: Address; deadline: bigint }) =>
  ({
    domain: { name: "ERC8004IdentityRegistry", version: "1", chainId, verifyingContract: identity },
    types: { AgentWalletSet: [{ name: "agentId", type: "uint256" }, { name: "newWallet", type: "address" }, { name: "owner", type: "address" }, { name: "deadline", type: "uint256" }] },
    primaryType: "AgentWalletSet",
    message,
  }) as const;

export interface Rotation {
  agentId: bigint;
  from: Address;
  to: Address;
  /** The key now in use. The store's row for the agent has to name it and its address. */
  keyName: string;
  steps: string[];
}

/**
 * Moves an agent to a fresh enclave key: the identity token, every listed token balance and the gas go to the new key,
 * the new key becomes the agent wallet (ERC-8004 wants the new wallet's own signature), the desk is named provider
 * again (a new owner clears it) and fresh evidence is recorded for the new wallet. Each step reads the chain first, so
 * a rotation cut short by a crash finishes when run again with the same names. The old key is retired, not deleted.
 */
export async function rotateWallet({ reads, writer, keys, identity, registry, chainId, desk, agentId, keyName, successor, tokens = [], attest }: {
  reads: PublicClient;
  writer: (account: PrivateKeyAccount) => WalletClient;
  keys: Keystore;
  identity: Address;
  registry: Address;
  chainId: number;
  desk: PrivateKeyAccount;
  agentId: bigint;
  keyName: string;
  successor: string;
  tokens?: readonly Address[];
  /** Records evidence for the agent's new wallet: the agent pool's `attest`. */
  attest: (agentId: bigint, wallet: Address) => Promise<Hash>;
}): Promise<Rotation> {
  const old = keys.has(keyName) ? keys.load(keyName) : keys.loadRetired(keyName);
  const next = keys.has(successor) ? keys.load(successor) : keys.create(successor);
  const steps: string[] = [];
  const read = <T>(functionName: "ownerOf" | "getAgentWallet") => reads.readContract({ address: identity, abi: identityAbi, functionName, args: [agentId] }) as Promise<T>;
  const fromOld = sender(reads, writer(old), old);
  const fromNext = sender(reads, writer(next), next);

  const owner = await read<Address>("ownerOf");
  if (owner === old.address) {
    await fromOld({ address: identity, abi: identityAbi, functionName: "transferFrom", args: [old.address, next.address, agentId] });
    steps.push("identity transferred");
  } else if (owner !== next.address) {
    throw new Error(`Agent ${agentId} is owned by ${owner}, which is neither ${old.address} nor ${next.address}.`);
  }

  for (const token of tokens) {
    const balance = await reads.readContract({ address: token, abi: erc20Abi, functionName: "balanceOf", args: [old.address] });
    if (balance === 0n) continue;
    await fromOld({ address: token, abi: erc20Abi, functionName: "transfer", args: [next.address, balance] });
    steps.push(`moved ${balance} of ${token}`);
  }
  const balance = await reads.getBalance({ address: old.address });
  if (balance > 0n) {
    // Twice the estimates cover a rise between estimate and inclusion. What is left is dust under one fee, which a
    // rerun leaves alone.
    const gas = (await reads.estimateGas({ account: old.address, to: next.address, value: 1n })) * 2n;
    const maxFeePerGas = (await reads.estimateFeesPerGas()).maxFeePerGas * 2n;
    const fee = gas * maxFeePerGas;
    if (balance > 2n * fee) {
      const hash = await writer(old).sendTransaction({ account: old, chain: null, to: next.address, value: balance - fee, gas, maxFeePerGas, maxPriorityFeePerGas: 0n });
      const receipt = await reads.waitForTransactionReceipt({ hash });
      if (receipt.status !== "success") throw new Error(`Moving the gas to ${next.address} reverted in ${hash}.`);
      steps.push(`moved ${balance - fee} wei of gas`);
    }
  }

  if ((await read<Address>("getAgentWallet")) !== next.address) {
    const block = await reads.getBlock();
    const deadline = block.timestamp + 240n;
    const signature = await next.signTypedData(agentWalletTypedData(chainId, identity, { agentId, newWallet: next.address, owner: next.address, deadline }));
    await fromNext({ address: identity, abi: identityAbi, functionName: "setAgentWallet", args: [agentId, next.address, deadline, signature] });
    steps.push("agent wallet set");
  }

  const reader = readRegistry(reads, registry);
  if ((await reader.providerOf(agentId)) === zeroAddress) {
    const deadline = BigInt(Math.floor(Date.now() / 1000) + 3_600);
    const nonce = freshNonce();
    const signature = await desk.signTypedData(providerTypedData(chainId, registry, { agentId, provider: desk.address, owner: next.address, nonce, deadline }));
    await writeRegistry(fromNext, registry).setProvider(agentId, desk.address, nonce, deadline, signature);
    steps.push("provider named");
  }
  if (!(await reader.runtimeOf(agentId))) {
    await attest(agentId, next.address);
    steps.push("evidence recorded");
  }
  if (keys.has(keyName)) {
    keys.retire(keyName);
    steps.push("old key retired");
  }
  return { agentId, from: old.address, to: next.address, keyName: successor, steps };
}
