import { BaseError, createPublicClient, erc20Abi, http, HttpRequestError, LimitExceededRpcError, TimeoutError, type Address, type PublicClient } from "viem";

/** How far a reader's newest block may trail the desk's clock before it counts as behind. */
const CURRENT = 120;
/**
 * The longest one read may take of a reader, in milliseconds. A witnessed read is two rounds of reads, asked of every
 * reader at once, so an endpoint that never answers costs it one round's wait at most in each.
 */
export const READ_TIMEOUT = 2_500;

/** One client per endpoint host, with no fallback between them, so each answer comes from one place. */
export function readersOf(urls: readonly string[]): PublicClient[] {
  const hosts = new Map<string, string>();
  for (const url of urls) {
    const parsed = URL.parse(url);
    if (parsed && (parsed.protocol === "https:" || parsed.protocol === "http:") && !hosts.has(parsed.hostname)) hosts.set(parsed.hostname, url);
  }
  return [...hosts.values()].map((url) => createPublicClient({ transport: http(url, { retryCount: 0, timeout: READ_TIMEOUT, fetchOptions: { redirect: "error", credentials: "omit" } }) }) as PublicClient);
}

export class Disagreement extends Error {}

/** What the readers agree on at one block. */
export interface Agreed<T> {
  block: bigint;
  /** The block's own time, in unix seconds. */
  at: number;
  /** The block's base fee, in wei: 0 on a chain without one. */
  baseFee: bigint;
  value: T;
}

/** Balances of one token and of ETH, read at one block. */
export interface Seen extends Omit<Agreed<never>, "value"> {
  token: Map<Address, bigint>;
  eth: Map<Address, bigint>;
}

const json = (value: unknown) => JSON.stringify(value, (_, v) => (typeof v === "bigint" ? `${v}n` : v));
const answers = <T>(list: PromiseSettledResult<T>[]) => list.flatMap((r) => (r.status === "fulfilled" ? [r.value] : []));

/**
 * Reads the chain on every reader at one block, the lowest of the newest heads (or of the `safe` heads, which a
 * reorganisation of the chain itself does not undo), and returns what they say only when at least `quorum` readers
 * answered and every answer is the same. A reader on the wrong chain, or whose head is far behind the clock, does not
 * count.
 */
export function witness(readers: readonly PublicClient[], { chainId, token, quorum = 2, now = () => Math.floor(Date.now() / 1000) }: { chainId: number; token: Address; quorum?: number; now?: () => number }) {
  /** Readers whose chain was read and is the right one: an endpoint does not change chains under its host. */
  const placed = new WeakSet<PublicClient>();

  async function agreed<T>(read: (reads: PublicClient, blockNumber: bigint) => Promise<T>, tag: "latest" | "safe" = "latest"): Promise<Agreed<T>> {
    if (readers.length < quorum) throw new Disagreement(`Money in the bond pool moves on reads that ${quorum} chain readers agree on, and the desk has ${readers.length}. Give it RPC endpoints on ${quorum} hosts.`);
    const heads = answers(await Promise.allSettled(readers.map(async (reads) => {
      const [id, block] = await Promise.all([placed.has(reads) ? chainId : reads.getChainId(), reads.getBlock({ blockTag: tag })]);
      // A safe head trails the newest by the time the chain takes to post its batches, so only the newest is held to the clock.
      if (id !== chainId || block.number === null || (tag === "latest" && Math.abs(now() - Number(block.timestamp)) > CURRENT)) throw new Error("behind");
      placed.add(reads);
      return { reads, height: block.number };
    })));
    if (heads.length < quorum) throw new Disagreement(`Only ${heads.length} of the desk's chain readers answered with a current block, and the bond pool needs ${quorum}.`);
    const blockNumber = heads.reduce((low, h) => (h.height < low ? h.height : low), heads[0]!.height);
    const samples = answers(await Promise.allSettled(heads.map(async ({ reads }) => {
      const [block, value] = await Promise.all([reads.getBlock({ blockNumber }), read(reads, blockNumber)]);
      return { hash: block.hash, at: Number(block.timestamp), baseFee: block.baseFeePerGas ?? 0n, value };
    })));
    if (samples.length < quorum) throw new Disagreement(`Only ${samples.length} chain readers answered for ${tag === "safe" ? "the safe block" : "block"} ${blockNumber}, and the bond pool needs ${quorum}.`);
    if (!samples.every((s) => json(s) === json(samples[0]))) throw new Disagreement(`The chain readers disagree at block ${blockNumber}, so nothing in the bond pool moves on this pass.`);
    const { at, baseFee, value } = samples[0]!;
    return { block: blockNumber, at, baseFee, value };
  }

  async function balances(addresses: readonly Address[], tag: "latest" | "safe" = "latest"): Promise<Seen> {
    const { value, ...seen } = await agreed(async (reads, blockNumber) => {
      const [tokens, eths] = await Promise.all([
        Promise.all(addresses.map((address) => reads.readContract({ address: token, abi: erc20Abi, functionName: "balanceOf", args: [address], blockNumber }))),
        Promise.all(addresses.map((address) => reads.getBalance({ address, blockNumber }))),
      ]);
      return { tokens, eths };
    }, tag);
    return { ...seen, token: new Map(addresses.map((a, i) => [a, value.tokens[i]!])), eth: new Map(addresses.map((a, i) => [a, value.eths[i]!])) };
  }

  return { agreed, balances, readers: readers.length };
}

export type Witness = ReturnType<typeof witness>;

/** Whether the endpoint gave no answer of its own: it was not reached, took too long, or turned the request away as one too many. */
const unanswered = (error: unknown) => error instanceof BaseError && !!error.walk((e) => e instanceof HttpRequestError || e instanceof TimeoutError || e instanceof LimitExceededRpcError);

/**
 * Asks each reader, at boot, for what the pool will ask of it: the newest block, and `address`'s balance as deep as
 * the sweep reads, at the safe block and as far again behind it, since the safe block's distance varies and some public
 * endpoints keep only the last few thousand blocks' balances. `refused` are the positions of readers that answered and
 * cannot serve that. One that did not answer stays a reader: an outage at a restart says nothing of what it serves.
 */
export async function serving(readers: readonly PublicClient[], { chainId, address, tries = 3, wait = 1_000 }: { chainId: number; address: Address; tries?: number; wait?: number }): Promise<{ able: PublicClient[]; refused: number[]; silent: number[] }> {
  const verdicts = await Promise.all(readers.map(async (reads) => {
    for (let left = tries; ; left--) {
      try {
        const [id, latest, safe] = await Promise.all([reads.getChainId(), reads.getBlock({ blockTag: "latest" }), reads.getBlock({ blockTag: "safe" })]);
        if (id !== chainId) return "refused";
        const deep = safe.number - (latest.number - safe.number);
        await reads.getBalance({ address, blockNumber: deep > 0n ? deep : 0n });
        return "able";
      } catch (error) {
        if (!unanswered(error)) return "refused";
        if (left <= 1) return "silent";
        await new Promise((resolve) => setTimeout(resolve, wait));
      }
    }
  }));
  const at = (verdict: string) => verdicts.flatMap((v, i) => (v === verdict ? [i] : []));
  return { able: readers.filter((_, i) => verdicts[i] !== "refused"), refused: at("refused"), silent: at("silent") };
}
