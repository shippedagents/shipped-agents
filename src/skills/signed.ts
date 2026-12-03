import type { DatabaseSync } from "node:sqlite";
import type { Context } from "hono";
import { concat, getAddress, hashMessage, isHex, keccak256, verifyMessage, type Address, type Hex } from "viem";
import { z } from "zod";
import { DeskError } from "../errors.ts";

/** How far a signed time may be from the desk's clock, as for seat messages. */
export const FRESH = 600;

export { catalogMessage, seatMessage } from "../signing.ts";

/**
 * An EOA check by default. Pass a public client's `verifyMessage` to accept smart-contract wallets (ERC-1271) too. A
 * DeskError it throws is the answer, such as a chain that cannot be read or a signature in a form the desk refuses.
 */
export type Verify = (args: { address: Address; message: string; signature: Hex }) => Promise<boolean>;

export class HttpError extends Error {
  readonly status: number;
  readonly code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export const signedBody = z.object({ at: z.number().int(), signature: z.string().refine((s) => isHex(s), "hex") });

export interface Signatures {
  /** Throws an HttpError unless `signature` is `signer`'s over `message`, fresh and never used before. */
  check: (signer: Address, message: string, at: number, signature: string) => Promise<void>;
}

/**
 * What a single-use action is known by: its signer and the digest of the message signed. One signature has several
 * spellings that verify (hex case, v, the high-s twin), and a smart account can sign one message in many ways, so the
 * signature itself cannot be the key.
 */
export const signedKey = (signer: Address, message: string) => keccak256(concat([getAddress(signer), hashMessage(message)]));

/**
 * Every signed action is accepted once. Its key is kept for an hour, longer than a signature stays fresh, so a replay
 * is refused even after a later action of the same kind.
 */
export function signatures(db: DatabaseSync, { verify = verifyMessage as Verify, now = () => Math.floor(Date.now() / 1000) }: { verify?: Verify; now?: () => number } = {}): Signatures {
  db.exec("create table if not exists signed_keys (key text primary key, at integer not null)");
  const used = db.prepare("insert or ignore into signed_keys (key, at) values (?, ?)");
  const prune = db.prepare("delete from signed_keys where at < ?");
  return {
    async check(signer, message, at, signature) {
      if (!isHex(signature)) throw new HttpError(400, "bad_request", "The signature is a 0x hex string.");
      if (Math.abs(now() - at) > FRESH) throw new HttpError(401, "stale", "The signed time is more than ten minutes off. Sign again with the current time.");
      const ok = await verify({ address: getAddress(signer), message, signature }).catch((error: unknown) => {
        if (error instanceof DeskError) throw error;
        return false;
      });
      if (!ok) throw new HttpError(401, "bad_signature", `The signature is not ${getAddress(signer)}'s over this message. Sign it with that wallet. The signed message names the desk on its second line, "Desk <the desk's public address>". If your client signs without it, update it.`);
      prune.run(now() - 3600);
      if (used.run(signedKey(signer, message), now()).changes === 0) throw new HttpError(409, "replayed", "This signed request was already used. Sign it again.");
    },
  };
}

/** Responds with `{ error, detail }` for any error that carries a status and a code, as the desk's own errors do. */
export function answer(c: Context, error: unknown) {
  const e = error as { status?: unknown; code?: unknown; message?: unknown };
  if (typeof e.status === "number" && typeof e.code === "string" && e.status >= 400 && e.status < 500) {
    return c.json({ error: e.code, detail: String(e.message) }, e.status as 400);
  }
  throw error;
}

export async function bodyOf(c: Context): Promise<unknown> {
  return c.req.json().catch(() => null);
}
