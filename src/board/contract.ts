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
