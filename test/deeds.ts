import { createPublicClient, custom, decodeFunctionData, encodeFunctionResult, toFunctionSelector, zeroAddress, type Address, type PublicClient } from "viem";
import { DEEDS, deedsAbi } from "@shippedcalls/sdk";
import { USDG } from "../src/chain.ts";
import type { HireWorld } from "./hire-world.ts";

/** What Shipped's registry shows of a job, as a test settles it: a test's anvil has no jobs of its own. */
export interface Deed {
  status: number;
  ruling: number;
  remainderBps: number;
  balance: bigint;
  client: Address;
  reviewer: Address;
  /** The block it reads so from: a read at an earlier block finds it open. */
  at?: bigint;
}

const GET_DEED = toFunctionSelector("getDeed(uint256)");

/** The test's chain with `deeds` on it, for the desk and for a client alike. A job not listed is open, with nothing in it. */
export function withDeeds(h: Pick<HireWorld, "w" | "agent">, deeds: ReadonlyMap<string, Deed> = new Map()) {
  return custom({
    async request({ method, params }: { method: string; params?: unknown }) {
      const [call, block] = (params ?? []) as [{ to?: string; data?: `0x${string}` }?, string?];
      if (method !== "eth_call" || call?.to?.toLowerCase() !== DEEDS.toLowerCase() || !call.data?.startsWith(GET_DEED)) return h.w.reads.request({ method, params } as never);
      const { args } = decodeFunctionData({ abi: deedsAbi, data: call.data });
      const listed = deeds.get(String((args as unknown as [bigint])[0]));
      const before = listed?.at !== undefined && block?.startsWith("0x") && BigInt(block) < listed.at;
      const d = listed && !before ? listed : { status: 1, ruling: 0, remainderBps: 0, balance: listed?.balance ?? 0n, client: listed?.client ?? zeroAddress, reviewer: listed?.reviewer ?? zeroAddress };
      const terms = { title: "", milestone: "", project: zeroAddress, projectKind: 0, asset: USDG, deadline: 0n, verifier: d.reviewer, backupVerifier: zeroAddress, appealPanel: zeroAddress, check: zeroAddress, checkData: "0x", refundTo: d.client, refundExcluded: [], defaultRemainderBps: 0, refundCapBps: 0, allowPartial: false, verifierGrace: 0, backupGrace: 0, appealWindow: 0, panelWindow: 0, appealBond: 0n, verifierFee: 0n };
      const result = { creator: h.agent.address, status: d.status, ruling: d.ruling, remainderBps: d.remainderBps, feeBps: 100, overturned: false, createdAt: 0n, ruledAt: 0n, appealedAt: 0n, settledAt: 0n, checkMetAt: 0n, windowEnd: 0n, balance: d.balance, ruledBy: d.ruling ? d.reviewer : zeroAddress, appellant: zeroAddress, terms };
      return encodeFunctionResult({ abi: deedsAbi, functionName: "getDeed", result: result as never });
    },
  });
}

/** The desk's own reads over it. */
export const readsOf = (transport: ReturnType<typeof withDeeds>) => createPublicClient({ transport }) as PublicClient;
