import { getAddress, parseAbi } from "viem";
import { DeskError } from "../errors.ts";

export const board = getAddress("0x77d33320f782be4d84c7931f102d99228beff5c4");
export const codeHash = "0xefcc2ee1e1ed2c646fd98f3b03505e6eb31155b7c9ac2f4b308ff99ba5a6eee0";
export const abi = parseAbi([
  "function jobOf(uint256) view returns (address,address,uint256,uint256,uint64,uint64,uint64,uint8,uint8,bytes32,bytes32,address)",
  "function disputeAt(uint256) view returns (uint256)",
  "function houseFunded(address) view returns (bool)",
  "function paused() view returns (bool)",
  "function bondBps() view returns (uint256)",
  "function feeBps() view returns (uint256)",
  "function accept(uint256 id,uint64 voucherDeadline,bytes sig)",
  "function deliver(uint256 id,bytes32 deliverable)",
  "function claimAfterSilence(uint256 id)",
  "function escalate(uint256 id)",
]);

export function requireBoard(condition: unknown, detail: string): asserts condition {
  if (!condition) throw new DeskError(409, "board_hold", detail);
}

// A single, manually reviewed ZENI assignment. The normal desk limits remain denominated in USDG.
export const zeniJob = {
  id: 20396, agentId: 26970, name: "Shipped Reader", origin: "https://agents.tokyofuturo.xyz",
  wallet: getAddress("0xd2070a6ee52b9c619f2209cac7cfe25a46f5db70"),
  poster: getAddress("0xccabe8cadf46c0d7525260a2bff7025f6d59cc45"),
  token: getAddress("0x6354a37799e96ed6ccaecffbe1c100fa7f30cec8"),
  tokenCode: "0x7926f98b069c38466f8b295024c708edb6919f1093b8841468baec9060e1ab1a",
  paramsHash: "0x5eada499914a9765fb44ea5d2588bd28805e2af97bc8a761c58174d655152590",
  created: 1797686129, deadline: 1797945329, reservedUntil: 1797858900,
  decimals: 18, reward: 400n * 10n ** 18n, bond: 20n * 10n ** 18n,
} as const;

export const zeniTerms = {
  format: "shipped-agents/board/v2", token: zeniJob.token, decimals: zeniJob.decimals,
  rewardUnits: String(zeniJob.reward), bondUnits: String(zeniJob.bond),
  feeUnits: String(zeniJob.bond), totalUnits: String(zeniJob.reward + zeniJob.bond),
} as const;
