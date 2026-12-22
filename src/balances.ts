import { erc20Abi, parseAbi, type Address, type PublicClient } from "viem";

/** Multicall3, at one address on every chain that has it, Robinhood Chain and Base included. */
const MULTICALL3: Address = "0xcA11bde05977b3631167028862bE2a173976CA11";
const ethAbi = parseAbi(["function getEthBalance(address account) view returns (uint256)"]);
/** Reads at once where the chain has no Multicall3, such as a local test chain. */
const SINGLE = 16;
// Each aggregate3 entry uses 224 ABI bytes, doubled in JSON. Keep the request under 128 KiB.
const CALLS = 256;
const PARALLEL = 4;

const batched = new WeakMap<PublicClient, Promise<boolean>>();

function batches(reads: PublicClient): Promise<boolean> {
  let known = batched.get(reads);
  if (!known) {
    known = (async () => {
      const code = await reads.getCode({ address: MULTICALL3 });
      return code !== undefined && code !== "0x";
    })();
    known.catch(() => batched.delete(reads));
    batched.set(reads, known);
  }
  return known;
}

/** Runs `work` over every item, at most `most` at a time, and returns the results in order. The first failure rejects. */
export async function each<T, R>(items: readonly T[], most: number, work: (item: T) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(most, items.length) }, async () => {
    while (next < items.length) {
      const n = next++;
      out[n] = await work(items[n]!);
    }
  }));
  return out;
}

export interface Held {
  eth: bigint;
  /** The balance in `token`; 0 when none was asked for. */
  token: bigint;
}

/**
 * What each wallet holds in ETH and in `token`. Large fleets use several calls pinned to one block.
 * A chain without Multicall3 is read wallet by wallet.
 */
export async function balancesOf(reads: PublicClient, wallets: readonly Address[], token: Address | null = null): Promise<Map<Address, Held>> {
  const list = [...new Set(wallets)];
  if (!list.length) return new Map();
  const large = list.length * (token ? 2 : 1) > CALLS;
  // An RPC outage must not turn a single failed probe into thousands of individual reads.
  const multicall = large ? await batches(reads) : await batches(reads).catch(() => false);
  const blockNumber = large ? await reads.getBlockNumber({ cacheTime: 0 }) : undefined;
  if (!multicall) {
    const held = await each(list, SINGLE, async (address) => {
      const [eth, tokens] = await Promise.all([reads.getBalance({ address, blockNumber }), token ? reads.readContract({ address: token, abi: erc20Abi, functionName: "balanceOf", args: [address], blockNumber }) : 0n]);
      return { eth, token: tokens };
    });
    return new Map(list.map((address, i) => [address, held[i]!]));
  }
  const contracts = [
    ...list.map((address) => ({ address: MULTICALL3, abi: ethAbi, functionName: "getEthBalance", args: [address] }) as const),
    ...(token ? list.map((address) => ({ address: token, abi: erc20Abi, functionName: "balanceOf", args: [address] }) as const) : []),
  ];
  const groups = [];
  for (let i = 0; i < contracts.length; i += CALLS) groups.push(contracts.slice(i, i + CALLS));
  const answers = (await each(groups, PARALLEL, async (group) => {
    const values = await reads.multicall({ contracts: group, multicallAddress: MULTICALL3, allowFailure: false, batchSize: 0, blockNumber });
    if (values.length !== group.length || values.some((value) => typeof value !== "bigint")) throw new Error("Incomplete balance response.");
    return values as bigint[];
  })).flat();
  return new Map(list.map((address, i) => [address, { eth: answers[i]!, token: token ? answers[list.length + i]! : 0n }]));
}
