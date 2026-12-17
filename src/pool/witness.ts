import { createPublicClient, erc20Abi, http, type Address, type PublicClient } from "viem";

/** How far a reader's newest block may trail the desk's clock before it counts as behind. */
const CURRENT = 120;

/** One client per endpoint host, with no fallback between them, so each answer comes from one place. */
export function readersOf(urls: readonly string[]): PublicClient[] {
  const hosts = new Map<string, string>();
  for (const url of urls) {
    const parsed = URL.parse(url);
    if (parsed && (parsed.protocol === "https:" || parsed.protocol === "http:") && !hosts.has(parsed.hostname)) hosts.set(parsed.hostname, url);
  }
  return [...hosts.values()].map((url) => createPublicClient({ transport: http(url, { retryCount: 1, timeout: 10_000, fetchOptions: { redirect: "error", credentials: "omit" } }) }) as PublicClient);
}

export class Disagreement extends Error {}

/** Balances of one token and of ETH, read at one block. */
export interface Seen {
  block: bigint;
  /** The block's own time, in unix seconds. */
  at: number;
  token: Map<Address, bigint>;
  eth: Map<Address, bigint>;
}

/**
 * Reads balances on every reader at one block, the lowest of the newest heads (or of the `safe` heads, which a
 * reorganisation of the chain itself does not undo), and returns them only when at least `quorum` readers answered and
 * every answer is the same. A reader on the wrong chain, or whose head is far behind the clock, does not count.
 */
export function witness(readers: readonly PublicClient[], { chainId, token, quorum = 2, now = () => Math.floor(Date.now() / 1000) }: { chainId: number; token: Address; quorum?: number; now?: () => number }) {
  async function balances(addresses: readonly Address[], tag: "latest" | "safe" = "latest"): Promise<Seen> {
    if (readers.length < quorum) throw new Disagreement(`Money in the bond pool moves on reads that ${quorum} chain readers agree on, and the desk has ${readers.length}. Give it RPC endpoints on ${quorum} hosts.`);
    const heads = (await Promise.allSettled(readers.map(async (reads) => {
      const [id, block] = await Promise.all([reads.getChainId(), reads.getBlock({ blockTag: tag })]);
      // A safe head trails the newest by the time the chain takes to post its batches, so only the newest is held to the clock.
      if (id !== chainId || block.number === null || (tag === "latest" && Math.abs(now() - Number(block.timestamp)) > CURRENT)) throw new Error("behind");
      return { reads, height: block.number };
    }))).flatMap((r) => (r.status === "fulfilled" ? [r.value] : []));
    if (heads.length < quorum) throw new Disagreement(`Only ${heads.length} of the desk's chain readers answered with a current block, and the bond pool needs ${quorum}.`);
    const blockNumber = heads.reduce((low, h) => (h.height < low ? h.height : low), heads[0]!.height);
    const samples = (await Promise.allSettled(heads.map(async ({ reads }) => {
      const [block, tokens, eths] = await Promise.all([
        reads.getBlock({ blockNumber }),
        Promise.all(addresses.map((address) => reads.readContract({ address: token, abi: erc20Abi, functionName: "balanceOf", args: [address], blockNumber }))),
        Promise.all(addresses.map((address) => reads.getBalance({ address, blockNumber }))),
      ]);
      return { hash: block.hash, at: Number(block.timestamp), tokens, eths };
    }))).flatMap((r) => (r.status === "fulfilled" ? [r.value] : []));
    if (samples.length < quorum) throw new Disagreement(`Only ${samples.length} chain readers answered for block ${blockNumber}, and the bond pool needs ${quorum}.`);
    const same = (a: (typeof samples)[number], b: (typeof samples)[number]) => a.hash === b.hash && a.tokens.every((v, i) => v === b.tokens[i]) && a.eths.every((v, i) => v === b.eths[i]);
    if (!samples.every((s) => same(s, samples[0]!))) throw new Disagreement(`The chain readers disagree at block ${blockNumber}, so nothing in the bond pool moves on this pass.`);
    const first = samples[0]!;
    return { block: blockNumber, at: first.at, token: new Map(addresses.map((a, i) => [a, first.tokens[i]!])), eth: new Map(addresses.map((a, i) => [a, first.eths[i]!])) };
  }
  return { balances, readers: readers.length };
}

export type Witness = ReturnType<typeof witness>;
