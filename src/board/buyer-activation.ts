import type { DatabaseSync } from "node:sqlite";
import { zeroHash, type Hash } from "viem";
import { z } from "zod";
import { EpochMismatch, type Sealer } from "../seal.ts";
import { zeniJob as reader } from "./contract.ts";
import { addresses, uint } from "./otc-wire.ts";
import { stockTokens } from "./stock-chain.ts";

export const activationLabel = "board/buyer-activation/v1/" + reader.wallet + "/" + stockTokens.AMZN;
const hash = z.string().regex(/^0x[0-9a-f]{64}$/).refine(v => v !== zeroHash).transform(v => v as Hash);
const balance = z.string().refine(v => uint.safeParse(v).success);
const activation = z.strictObject({
  measurement: hash, wallet: z.literal(reader.wallet), seller: addresses.refine(v => v !== reader.wallet),
  nonce: z.int().nonnegative(), usdg: balance, amzn: balance,
  maxUSDG: z.string().regex(/^(0(\.\d{1,6})?|1(\.0{1,6})?)$/).refine(v => /[1-9]/.test(v)),
  gasWei: z.string().regex(/^[1-9]\d{0,13}$/).refine(v => Number(v) <= 50_000_000_000_000),
  expires: z.int().positive(), confirmation: hash, scope: z.literal("buy-0.001-AMZN"),
});

export type Activation = z.infer<typeof activation>;

export function readActivation(db: DatabaseSync, sealer: Sealer): { activation: Activation | undefined; sealed: Uint8Array | null } {
  try {
    const table = db.prepare("select type from main.sqlite_master where name = 'board_buyer_activation' collate nocase").get();
    if (table && table.type !== "table") throw new Error("Invalid activation table.");
    const rows = table ? db.prepare("select agent, sealed from main.board_buyer_activation limit 2").all() : [];
    const row = rows[0];
    if (!row) return { activation: undefined, sealed: null };
    if (rows.length !== 1 || row.agent !== reader.agentId || !(row.sealed instanceof Uint8Array)) throw new Error("Invalid activation row.");
    const plain = sealer.open(row.sealed, activationLabel);
    const data = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(plain));
    return { activation: activation.parse(data), sealed: row.sealed };
  } catch (error) {
    if (error instanceof EpochMismatch) throw error;
    // Seal labels, malformed JSON and schema diagnostics may expose private approval data.
    throw new Error("Unreadable buyer activation.");
  }
}

export function saveActivation(db: DatabaseSync, sealer: Sealer, value: Activation) {
  const parsed = activation.safeParse(value);
  if (!parsed.success) throw new Error("Invalid buyer activation.");
  const sealed = sealer.seal(Buffer.from(JSON.stringify(parsed.data)), activationLabel);
  try {
    db.exec("create table if not exists main.board_buyer_activation (agent integer primary key, sealed blob not null)");
    db.prepare("insert into main.board_buyer_activation (agent, sealed) values (?, ?) on conflict(agent) do update set sealed = excluded.sealed")
      .run(reader.agentId, sealed);
  } catch {
    throw new Error("Could not save buyer activation.");
  }
}
