import type { DatabaseSync } from "node:sqlite";
import { zeroHash, type Hash } from "viem";
import { z } from "zod";
import { USDG } from "../chain.ts";
import type { Sealer } from "../seal.ts";
import { verifyWant } from "./buyer-wire.ts";
import { zeniJob as reader } from "./contract.ts";
import { addresses, uint, wantSchema } from "./otc-wire.ts";
import { stockTokens } from "./stock-chain.ts";

export const buyerLabel = "board/buyer/v1/" + reader.wallet + "/" + stockTokens.AMZN;
const hash = z.string().regex(/^0x[0-9a-f]{64}$/).refine(v => v !== zeroHash).transform(v => v as Hash);
const amount = z.string().refine(v => uint.safeParse(v).success);
const gasWei = z.string().regex(/^[1-9]\d{0,13}$/).refine(v => Number(v) <= 50_000_000_000_000);
const want = wantSchema.extend({
  payToken: z.literal(USDG), qtyWei: amount, maxPayPerWholeWei: amount, nonce: amount, expiry: z.int().positive(),
});
const transaction = z.strictObject({
  action: z.enum(["approve", "fill", "revoke"]), hash, nonce: z.int().nonnegative(), gasWei,
  /** When it was signed, in unix seconds. Transactions journalled before signing times were kept have none. */
  at: z.int().positive().optional(),
  refused: z.literal(true).optional(), reverted: z.literal(true).optional(),
  /** It never landed and no longer can: no node held it once its nonce was free again. */
  dropped: z.literal(true).optional(),
});
const journal = z.strictObject({
  state: z.strictObject({ want, wantId: hash, secret: hash }),
  seller: addresses.refine(v => v !== reader.wallet), confirmation: hash, gasWei, posted: z.boolean(), prepared: z.literal(true).optional(),
  order: z.strictObject({ hash, price: amount, usdg: amount, amzn: amount }).optional(),
  partial: z.strictObject({ hash, paid: amount, received: amount }).optional(),
  transactions: z.array(transaction), verified: hash.optional(), report: z.enum(["pending", "sent"]).optional(),
});

export type Transaction = z.infer<typeof transaction>;
export type Journal = z.infer<typeof journal>;

function consistent({ state, gasWei, order, transactions, partial, verified, report, prepared, posted }: Journal) {
  const { maxPayPerWholeWei, qtyWei } = verifyWant(state);
  if (prepared && (posted || order)) return false;
  if (!order) return !transactions.length && !partial && !verified && !report;
  const price = BigInt(order.price);
  if (!transactions.length || !price || price * 1000n > maxPayPerWholeWei || price > BigInt(order.usdg)) return false;

  let approved: Transaction | undefined;
  let fill: Transaction | undefined;
  let revoked = false;
  let remaining = BigInt(gasWei);
  let next = 0;
  for (const tx of transactions) {
    const cost = BigInt(tx.gasWei);
    if (revoked || cost > remaining || tx.nonce < next) return false;
    if (tx.reverted && (tx.refused || tx.action === "approve")) return false;
    if (tx.dropped && (tx.refused || tx.reverted)) return false;
    if (tx.action === "approve") {
      if (approved) return false;
    } else {
      if (!approved || tx.hash === approved.hash || tx.hash === fill?.hash) return false;
      if (tx.action === "fill" && (fill || tx.nonce !== approved.nonce + 1)) return false;
      if (tx.action === "revoke" && fill && !fill.reverted && partial?.hash !== fill.hash) return false;
    }
    // Refused sends can reuse the nonce. A mined revert still consumes gas and can require a revoke.
    if (tx.refused) continue;
    remaining -= cost;
    // A dropped send freed its nonce and moved nothing, but its gas stays counted against the purchase.
    if (tx.dropped) continue;
    next = tx.nonce + 1;
    if (tx.action === "approve") approved = tx;
    if (tx.action === "fill") fill = tx;
    if (tx.action === "revoke" && !tx.reverted) revoked = true;
  }
  if (partial) {
    const paid = BigInt(partial.paid);
    const received = BigInt(partial.received);
    return !verified && !report && fill?.hash === partial.hash && !fill.reverted
      && paid > 0n && paid < price && received > 0n && received < qtyWei && paid * qtyWei === received * price;
  }
  return (!report || !!verified) && (!verified || (!revoked && !fill?.reverted && verified === fill?.hash));
}

export function readBuyerJournal(db: DatabaseSync, sealer: Sealer): { journal: Journal | undefined; sealed: Uint8Array | null } {
  const table = db.prepare("select type from sqlite_master where name = 'board_buyer' collate nocase").get();
  if (table && table.type !== "table") throw new Error("Invalid buyer journal table.");
  const rows = table ? db.prepare("select agent, sealed from board_buyer limit 2").all() : [];
  const row = rows[0];
  if (!row) return { journal: undefined, sealed: null };
  if (rows.length !== 1 || row.agent !== reader.agentId || !(row.sealed instanceof Uint8Array)) throw new Error("Invalid buyer Reader journal.");
  const plain = sealer.open(row.sealed, buyerLabel);
  let parsed: Journal;
  try {
    const data = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(plain));
    parsed = journal.parse(data);
  } catch {
    // Parser diagnostics can contain the request's decryption key.
    throw new Error("Unreadable buyer journal.");
  }
  if (!consistent(parsed)) throw new Error("Inconsistent buyer journal.");
  return { journal: parsed, sealed: row.sealed };
}
