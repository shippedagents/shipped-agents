import { encodeFunctionData, erc20Abi, formatEther, formatUnits, parseAbi, serializeTransaction, zeroAddress, type Address, type Hash, type Hex, type PrivateKeyAccount, type PublicClient, type WalletClient } from "viem";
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

/** A chain other than the home chain that the agent pays on, and the tokens it may hold there. */
export interface PayChain {
  chainId: number;
  name: string;
  reads: PublicClient;
  writer: (account: PrivateKeyAccount) => WalletClient;
  tokens: readonly { address: Address; symbol: string; decimals: number }[];
}

/** What a wallet holds on one chain, and the ETH sending its tokens away needs there. */
export interface Held {
  chain: PayChain;
  tokens: { address: Address; symbol: string; decimals: number; balance: bigint }[];
  eth: bigint;
  needs: bigint;
}

// OP Stack chains such as Base charge an L1 data fee on top of gas, quoted by this predeploy.
const GAS_ORACLE: Address = "0x420000000000000000000000000000000000000F";
const oracleAbi = parseAbi(["function getL1Fee(bytes) view returns (uint256)"]);

/** The L1 data fee of a transaction like `tx` on an OP Stack chain, or 0 on a chain without the oracle. */
async function l1Fee(reads: PublicClient, tx: { to: Address; value?: bigint; data?: Hex; gas: bigint; maxFeePerGas: bigint }): Promise<bigint> {
  if (!(await reads.getCode({ address: GAS_ORACLE }))) return 0n;
  const unsigned = serializeTransaction({ ...tx, chainId: reads.chain?.id ?? (await reads.getChainId()), type: "eip1559", nonce: 0, maxPriorityFeePerGas: 0n });
  return reads.readContract({ address: GAS_ORACLE, abi: oracleAbi, functionName: "getL1Fee", args: [unsigned] });
}

/**
 * What `wallet` holds on each of `chains`, and the ETH it needs there to send its tokens to `to`: twice the gas at
 * twice the fee, as for the gas it moves on the home chain, plus twice any L1 data fee. Chains where it holds nothing
 * are left out.
 */
export async function heldElsewhere(wallet: Address, to: Address, chains: readonly PayChain[]): Promise<Held[]> {
  const held: Held[] = [];
  for (const chain of chains) {
    const tokens: Held["tokens"] = [];
    for (const token of chain.tokens) {
      const balance = await chain.reads.readContract({ address: token.address, abi: erc20Abi, functionName: "balanceOf", args: [wallet] });
      if (balance > 0n) tokens.push({ ...token, balance });
    }
    const eth = await chain.reads.getBalance({ address: wallet });
    let needs = 0n;
    if (tokens.length) {
      const maxFeePerGas = (await chain.reads.estimateFeesPerGas()).maxFeePerGas * 2n;
      for (const token of tokens) {
        const data = encodeFunctionData({ abi: erc20Abi, functionName: "transfer", args: [to, token.balance] });
        const gas = (await chain.reads.estimateGas({ account: wallet, to: token.address, data })) * 2n;
        needs += gas * maxFeePerGas + 2n * (await l1Fee(chain.reads, { to: token.address, data, gas, maxFeePerGas }));
      }
    }
    if (tokens.length || eth > 0n) held.push({ chain, tokens, eth, needs });
  }
  return held;
}

/** Why the desk cannot empty `wallet` on some chain, with what is there and the ETH to send it, or null when it can. */
export function stuckElsewhere(wallet: Address, to: Address, held: readonly Held[]): string | null {
  const short = held.filter((h) => h.eth < h.needs);
  if (!short.length) return null;
  return short
    .map((h) => {
      const tokens = h.tokens.map((t) => `${formatUnits(t.balance, t.decimals)} ${t.symbol}`).join(" and ");
      return `On ${h.chain.name}, ${wallet} holds ${tokens} and ${formatEther(h.eth)} ETH, too little to send ${h.tokens.length === 1 ? "it" : "them"}: send at least ${formatEther(h.needs - h.eth)} ETH on ${h.chain.name} to ${wallet}, then rotate again, and the rotation moves all of it to ${to}.`;
    })
    .join(" ");
}

/** Sends `from`'s ETH to `to`, less the fee, when there is more than twice the fee: dust under one fee stays. */
async function sweep(reads: PublicClient, writer: WalletClient, from: PrivateKeyAccount, to: Address): Promise<bigint> {
  const balance = await reads.getBalance({ address: from.address });
  if (balance === 0n) return 0n;
  // Twice the estimates cover a rise between estimate and inclusion.
  const gas = (await reads.estimateGas({ account: from.address, to, value: 1n })) * 2n;
  const maxFeePerGas = (await reads.estimateFeesPerGas()).maxFeePerGas * 2n;
  const fee = gas * maxFeePerGas + 2n * (await l1Fee(reads, { to, value: balance, gas, maxFeePerGas }));
  if (balance <= 2n * fee) return 0n;
  const hash = await writer.sendTransaction({ account: from, chain: null, to, value: balance - fee, gas, maxFeePerGas, maxPriorityFeePerGas: 0n });
  const receipt = await reads.waitForTransactionReceipt({ hash });
  if (receipt.status !== "success") throw new Error(`Moving the gas to ${to} reverted in ${hash}.`);
  return balance - fee;
}

/** Moves what `held` lists from `from` to `to`: each token, then the ETH. Returns a step for each movement. */
export async function moveElsewhere(from: PrivateKeyAccount, to: Address, held: readonly Held[]): Promise<string[]> {
  const steps: string[] = [];
  for (const { chain, tokens } of held) {
    const send = sender(chain.reads, chain.writer(from), from);
    for (const token of tokens) {
      await send({ address: token.address, abi: erc20Abi, functionName: "transfer", args: [to, token.balance] });
      steps.push(`moved ${token.balance} of ${token.address} on ${chain.name}`);
    }
    const moved = await sweep(chain.reads, chain.writer(from), from, to);
    if (moved) steps.push(`moved ${moved} wei of gas on ${chain.name}`);
  }
  return steps;
}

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
 * on the home chain and on every chain in `elsewhere`, the new key becomes the agent wallet (ERC-8004 wants the new
 * wallet's own signature), the desk is named provider again (a new owner clears it) and fresh evidence is recorded for
 * the new wallet. Each step reads the chain first, so a rotation cut short by a crash finishes when run again with the
 * same names. The old key is retired, not deleted.
 *
 * Before anything moves, it stops with code `needs_gas` when the old wallet holds tokens on another chain and too
 * little ETH there to send them, saying what is where and what to send.
 */
export async function rotateWallet({ reads, writer, keys, identity, registry, chainId, desk, agentId, keyName, successor, tokens = [], elsewhere = [], attest }: {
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
  /** The other chains the agent pays on. */
  elsewhere?: readonly PayChain[];
  /** Records evidence for the agent's new wallet: the agent pool's `attest`. */
  attest: (agentId: bigint, wallet: Address) => Promise<Hash>;
}): Promise<Rotation> {
  const old = keys.has(keyName) ? keys.load(keyName) : keys.loadRetired(keyName);
  const next = keys.has(successor) ? keys.load(successor) : keys.create(successor);
  const steps: string[] = [];
  const read = <T>(functionName: "ownerOf" | "getAgentWallet") => reads.readContract({ address: identity, abi: identityAbi, functionName, args: [agentId] }) as Promise<T>;
  const held = await heldElsewhere(old.address, next.address, elsewhere);
  const stuck = stuckElsewhere(old.address, next.address, held);
  if (stuck) throw Object.assign(new Error(`Agent ${agentId}'s balances on another chain cannot be moved yet, so nothing was rotated. ${stuck}`), { code: "needs_gas" });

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
  const gas = await sweep(reads, writer(old), old, next.address);
  if (gas) steps.push(`moved ${gas} wei of gas`);
  steps.push(...(await moveElsewhere(old, next.address, held)));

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
