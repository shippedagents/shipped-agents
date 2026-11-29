import { decodeEventLog, encodeAbiParameters, encodeFunctionData, keccak256, parseAbi, type Abi, type Account, type Address, type Hash, type Hex, type PublicClient, type TransactionReceipt, type WalletClient } from "viem";
import { confirm, queued, SendError, submit } from "./chain.ts";
import { engagementRegistryAbi } from "./abi/engagement-registry.ts";

export { engagementRegistryAbi };

export const identityAbi = parseAbi([
  "struct MetadataEntry { string metadataKey; bytes metadataValue; }",
  "function register(string agentURI) returns (uint256 agentId)",
  "function register(string agentURI, MetadataEntry[] metadata) returns (uint256 agentId)",
  "function setAgentURI(uint256 agentId, string newURI)",
  "function setMetadata(uint256 agentId, string metadataKey, bytes metadataValue)",
  "function getMetadata(uint256 agentId, string metadataKey) view returns (bytes)",
  "function getAgentWallet(uint256 agentId) view returns (address)",
  "function ownerOf(uint256 agentId) view returns (address)",
  "function tokenURI(uint256 agentId) view returns (string)",
  "function name() view returns (string)",
  "event Registered(uint256 indexed agentId, string agentURI, address indexed owner)",
  "event Transfer(address indexed from, address indexed to, uint256 indexed tokenId)",
]);

export const domainOf = (chainId: number, registry: Address) => ({ name: "EngagementRegistry", version: "1", chainId, verifyingContract: registry }) as const;

export const providerTypes = {
  Provider: [
    { name: "agentId", type: "uint256" },
    { name: "provider", type: "address" },
    { name: "owner", type: "address" },
    { name: "nonce", type: "uint256" },
    { name: "deadline", type: "uint256" },
  ],
} as const;

export const engagementTypes = {
  Engagement: [
    { name: "agentId", type: "uint256" },
    { name: "client", type: "address" },
    { name: "provider", type: "address" },
    { name: "start", type: "uint64" },
    { name: "end", type: "uint64" },
    { name: "termsHash", type: "bytes32" },
    { name: "nonce", type: "uint256" },
    { name: "deadline", type: "uint256" },
  ],
} as const;

export interface ProviderMessage {
  agentId: bigint;
  provider: Address;
  owner: Address;
  nonce: bigint;
  deadline: bigint;
}

export interface EngagementMessage {
  agentId: bigint;
  client: Address;
  provider: Address;
  start: bigint;
  end: bigint;
  termsHash: Hash;
  nonce: bigint;
  deadline: bigint;
}

export const providerTypedData = (chainId: number, registry: Address, message: ProviderMessage) =>
  ({ domain: domainOf(chainId, registry), types: providerTypes, primaryType: "Provider", message }) as const;

export const engagementTypedData = (chainId: number, registry: Address, message: EngagementMessage) =>
  ({ domain: domainOf(chainId, registry), types: engagementTypes, primaryType: "Engagement", message }) as const;

/** The value runtime evidence has to carry: `keccak256(abi.encode(chainId, identityRegistry, agentId, agentWallet))`. */
export const bindingOf = (chainId: number, identity: Address, agentId: bigint, wallet: Address): Hash =>
  keccak256(encodeAbiParameters([{ type: "uint256" }, { type: "address" }, { type: "uint256" }, { type: "address" }], [BigInt(chainId), identity, agentId, wallet]));

/** A random 64-bit nonce. Nonces are unordered, so any unused number works. */
export const freshNonce = () => {
  const bytes = crypto.getRandomValues(new Uint8Array(8));
  return BigInt(`0x${Buffer.from(bytes).toString("hex")}`);
};

export interface Engagement {
  id: bigint;
  agentId: bigint;
  client: Address;
  provider: Address;
  start: bigint;
  end: bigint;
  openedAt: bigint;
  termsHash: Hash;
}

export interface Runtime {
  evidenceType: string;
  measurement: Hash;
  evidenceHash: Hash;
  binding: Hash;
  setAt: bigint;
}

export function readRegistry(reads: PublicClient, registry: Address) {
  const read = <T>(functionName: string, args: unknown[] = []) =>
    reads.readContract({ address: registry, abi: engagementRegistryAbi, functionName, args } as never) as Promise<T>;
  return {
    identity: () => read<Address>("getIdentityRegistry"),
    providerOf: (agentId: bigint) => read<Address>("providerOf", [agentId]),
    bindingOf: (agentId: bigint) => read<Hash>("bindingOf", [agentId]),
    nonceUsed: (signer: Address, nonce: bigint) => read<boolean>("nonceUsed", [signer, nonce]),
    isEngaged: (agentId: bigint, client: Address, at: bigint) => read<boolean>("isEngaged", [agentId, client, at]),
    agentEngagements: (agentId: bigint) => read<readonly bigint[]>("getAgentEngagements", [agentId]),
    engagement: async (id: bigint): Promise<Engagement> => ({ id, ...(await read<Omit<Engagement, "id">>("getEngagement", [id])) }),
    runtimeOf: async (agentId: bigint): Promise<Runtime | null> => {
      const [evidenceType, measurement, evidenceHash, binding, setAt] = await read<readonly [string, Hash, Hash, Hash, bigint]>("runtimeOf", [agentId]);
      return setAt === 0n ? null : { evidenceType, measurement, evidenceHash, binding, setAt };
    },
  };
}

export type RegistryReader = ReturnType<typeof readRegistry>;

type Send = (request: { address: Address; abi: readonly unknown[]; functionName: string; args: readonly unknown[] }) => Promise<TransactionReceipt>;

/**
 * Writes through one account and waits for each receipt. The call is simulated first, so a write the contract would
 * refuse costs nothing and holds no nonce; sends from the same account queue behind each other (see `queued`).
 * Throws a `SendError` naming the transaction when it reverts, is replaced, or has no receipt in time.
 */
export function sender(reads: PublicClient, writes: WalletClient, account: Account): Send {
  if (account.type !== "local") throw new Error("The sender signs locally; it needs a local account.");
  const local = queued(account);
  return async (request) => {
    await reads.simulateContract({ ...request, account: local } as never);
    const data = encodeFunctionData({ abi: request.abi as Abi, functionName: request.functionName, args: request.args } as never);
    const hash = await submit(writes, local, { to: request.address, data });
    try {
      return await confirm(reads, hash);
    } catch (error) {
      if (error instanceof SendError && error.code === "reverted") throw new SendError("reverted", error.hash, `${request.functionName} reverted in ${error.hash}`);
      throw error;
    }
  };
}

export function writeRegistry(send: Send, registry: Address) {
  const call = (functionName: string, args: readonly unknown[]) => send({ address: registry, abi: engagementRegistryAbi, functionName, args });
  return {
    setProvider: (agentId: bigint, provider: Address, nonce: bigint, deadline: bigint, signature: Hex) =>
      call("setProvider", [agentId, provider, nonce, deadline, signature]),
    setRuntime: (agentId: bigint, evidenceType: string, measurement: Hash, uri: string, evidenceHash: Hash) =>
      call("setRuntime", [agentId, evidenceType, measurement, uri, evidenceHash]),
    endEngagement: (id: bigint) => call("endEngagement", [id]),
    openEngagement: async (message: EngagementMessage, termsURI: string, signature: Hex) => {
      const receipt = await call("openEngagement", [message.agentId, message.client, message.start, message.end, termsURI, message.termsHash, message.nonce, message.deadline, signature]);
      const id = eventArg(receipt, registry, engagementRegistryAbi, "EngagementOpened", "engagementId");
      return { id, receipt };
    },
  };
}

/** Registers an agent from `send`'s account, which becomes both its owner and its wallet. */
export async function registerAgent(send: Send, identity: Address, agentURI: string) {
  const receipt = await send({ address: identity, abi: identityAbi, functionName: "register", args: [agentURI] });
  return { agentId: eventArg(receipt, identity, identityAbi, "Registered", "agentId"), receipt };
}

function eventArg(receipt: TransactionReceipt, address: Address, abi: readonly unknown[], eventName: string, arg: string): bigint {
  for (const log of receipt.logs) {
    if (log.address.toLowerCase() !== address.toLowerCase()) continue;
    try {
      const event = decodeEventLog({ abi: abi as never, data: log.data, topics: log.topics }) as unknown as { eventName: string; args: Record<string, unknown> };
      if (event.eventName === eventName) return event.args[arg] as bigint;
    } catch {
      continue;
    }
  }
  throw new Error(`No ${eventName} event in ${receipt.transactionHash}`);
}
