import { createPublicClient, http, keccak256, type PublicClient } from "viem";
import { CHAIN_ID } from "../chain.ts";
import { abi, board, codeHash, requireBoard } from "./contract.ts";
import type { Snapshot } from "./rules.ts";

/** How far a reader's newest block may be from the desk's clock before it counts as behind. */
const CURRENT = 120;

/** One client per endpoint host, with no fallback between them, so each answer comes from one place. */
export function readersOf(urls: readonly string[]): PublicClient[] {
  const hosts = new Map<string, string>();
  for (const url of urls) {
    const parsed = URL.parse(url);
    if (parsed && (parsed.protocol === "https:" || parsed.protocol === "http:") && !hosts.has(parsed.hostname)) hosts.set(parsed.hostname, url);
  }
  return [...hosts.values()].map((url) => createPublicClient({ transport: http(url, { retryCount: 0, timeout: 10_000, fetchOptions: { redirect: "error", credentials: "omit" } }) }) as PublicClient);
}

const json = (value: unknown) => JSON.stringify(value, (_, v) => (typeof v === "bigint" ? v.toString() : v));

/**
 * Reads a board job on every reader at one block, the lower of the two newest heads, and returns it only when at least
 * two readers answered and every answer is the same.
 */
export function witness(readers: readonly PublicClient[], now = () => Math.floor(Date.now() / 1000)) {
  async function job(id: number): Promise<Snapshot> {
    requireBoard(readers.length >= 2, "This board step needs chain readers on two hosts. Give the desk a second RPC host for the chain.");
    const heads = (await Promise.allSettled(readers.map(async (reads) => {
      const [chainId, block] = await Promise.all([reads.getChainId(), reads.getBlock()]);
      if (chainId !== CHAIN_ID || block.number === null || Math.abs(now() - Number(block.timestamp)) > CURRENT) throw new Error("behind");
      return { reads, height: block.number };
    }))).flatMap((r) => (r.status === "fulfilled" ? [r.value] : []));
    requireBoard(heads.length >= 2, "Two current chain readers are needed for a board job.");
    heads.sort((a, b) => (a.height > b.height ? -1 : a.height < b.height ? 1 : 0));
    const blockNumber = heads[1]!.height;
    const samples = (await Promise.allSettled(heads.map(async ({ reads }) => {
      const read = { address: board, abi, blockNumber } as const;
      const [block, code, row, disputed, paused, bondBps, feeBps] = await Promise.all([
        reads.getBlock({ blockNumber }), reads.getCode({ address: board, blockNumber }),
        reads.readContract({ ...read, functionName: "jobOf", args: [BigInt(id)] }),
        reads.readContract({ ...read, functionName: "disputeAt", args: [BigInt(id)] }),
        reads.readContract({ ...read, functionName: "paused" }),
        reads.readContract({ ...read, functionName: "bondBps" }),
        reads.readContract({ ...read, functionName: "feeBps" }),
      ]);
      const [poster, worker, reward, locked, created, deadline, delivered, kind, status, paramsHash, deliverable, token] = row;
      const houseFunded = await reads.readContract({ ...read, functionName: "houseFunded", args: [poster] });
      requireBoard(block.number === blockNumber && block.hash, "Missing block.");
      return {
        hash: block.hash,
        snapshot: {
          block: blockNumber, poster, worker, reward, locked, created: Number(created), deadline: Number(deadline), delivered: Number(delivered), disputed: Number(disputed), kind, status,
          paramsHash, deliverable, token, paused, bondBps, feeBps, houseFunded, code: !!code && keccak256(code) === codeHash,
        } satisfies Snapshot,
      };
    }))).flatMap((r) => (r.status === "fulfilled" ? [r.value] : []));
    requireBoard(samples.length >= 2 && samples.every((s) => json(s) === json(samples[0])), "The chain readers disagree on the board job.");
    const { snapshot } = samples[0]!;
    requireBoard([snapshot.deadline, snapshot.created, snapshot.delivered, snapshot.disputed].every(Number.isSafeInteger), "Job terms differ from the board's format.");
    return snapshot;
  }

  return { job, readers: readers.length };
}

export type Witness = ReturnType<typeof witness>;
