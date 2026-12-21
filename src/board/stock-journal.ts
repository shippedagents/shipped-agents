import type { DatabaseSync } from "node:sqlite";
import { zeroHash, type Hash } from "viem";
import { z } from "zod";
import type { Sealer } from "../seal.ts";
import { zeniJob as reader } from "./contract.ts";
import { stockBoard } from "./stock-chain.ts";

export const stockLabel = "board/stock/v1/" + reader.wallet + "/" + stockBoard;
const hash = z.string().regex(/^0x[0-9a-f]{64}$/).refine(v => v !== zeroHash).transform(v => v as Hash);
const positive = z.int().positive();
const transaction = z.strictObject({
  action: z.enum(["deliver", "claim"]), hash, nonce: z.int().nonnegative(), at: positive,
  wei: z.string().regex(/^[1-9]\d{0,14}$/), refused: z.literal(true).optional(),
});
const application = z.strictObject({
  job: positive, quote: hash, acknowledged: z.boolean(), report: hash.optional(),
  uploaded: z.literal(true).optional(), transactions: z.array(transaction),
}).refine(a => (!a.uploaded || a.report !== undefined) && (!a.transactions.length || a.uploaded));
const journal = z.strictObject({
  confirmed: hash.optional(), joinedAt: positive.optional(), active: positive.optional(),
  applications: z.record(z.string().regex(/^[1-9]\d{0,15}$/), application),
}).refine(({ confirmed, joinedAt, active, applications }) => {
  if (active !== undefined && !applications[active]) return false;
  return Object.entries(applications).every(([key, app]) => confirmed && joinedAt && key === String(app.job));
});

export type Application = z.infer<typeof application>;
export type Journal = z.infer<typeof journal>;

export function readStockJournal(db: DatabaseSync, sealer: Sealer): { journal: Journal; sealed: Uint8Array | null } {
  const table = db.prepare("select type from sqlite_master where name = 'board_stock' collate nocase").get();
  if (table && table.type !== "table") throw new Error("Invalid stock journal table.");
  const rows = table ? db.prepare("select agent, sealed from board_stock limit 2").all() : [];
  const row = rows[0];
  if (!row) return { journal: { applications: {} }, sealed: null };
  if (rows.length !== 1 || row.agent !== reader.agentId || !(row.sealed instanceof Uint8Array)) throw new Error("Invalid stock Reader journal.");
  const plain = sealer.open(row.sealed, stockLabel);
  const data = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(plain));
  return { journal: journal.parse(data), sealed: row.sealed };
}
