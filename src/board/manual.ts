import type { Address } from "viem";
import type { Chains } from "../chain.ts";
import { openBuyer } from "./buyer.ts";
import { openOtc } from "./otc.ts";
import { openStock } from "./stock.ts";

type Context = Parameters<typeof openStock>[0];

/**
 * The operator's manual board tools: the reward sale's seller, the stock board and the stock buyer. They open only beside
 * a board the operator works by hand, so neither a desk without a board nor one on SA_BOARD_AUTO has any of them.
 */
export function manualBoard(board: unknown, boardAuto: unknown, ctx: Context, chains: Chains, ownWallets: () => Address[]) {
  if (!board || boardAuto) return { otc: undefined, stock: undefined, buyer: undefined };
  return { otc: openOtc(ctx, chains), stock: openStock(ctx, chains), buyer: openBuyer({ ...ctx, ownWallets }, chains) };
}
