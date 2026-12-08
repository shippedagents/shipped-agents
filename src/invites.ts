import { createHash, randomBytes } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { getAddress, type Address } from "viem";
import { DeskError } from "./errors.ts";
import { isInviteCode } from "./signing.ts";

/**
 * The invite list, for a desk in private beta (SA_INVITE_ONLY). While it is on, only an invited client wallet gets a
 * quote, a job's accept or a paid hire, and a run's or a seat's payer has to be invited too. A wallet is invited by an
 * operator, directly, or by redeeming an invite code an operator made for someone whose wallet was not known yet.
 * The list and the codes live in the desk's store, so a restart keeps them and a backup carries them. A code is shown
 * once, when it is made: the store keeps its sha256 alone, and nothing else, no log, error or answer, ever holds it.
 * Uninviting a wallet stops new work for it and nothing already taken, as the pause does (src/pause.ts).
 */
export interface Invited {
  wallet: Address;
  note: string | null;
  /** operator: added by an operator directly. code: added by redeeming a code, named here by the code's note. */
  via: "operator" | "code";
  codeNote: string | null;
  at: number;
}

export interface CodeView {
  /** The sha256's first 8 hex digits, which name a code to an operator without holding the code. */
  id: string;
  note: string | null;
  uses: number;
  used: number;
  expiresAt: number;
  createdAt: number;
}

/** One refusal for every code that cannot be used: unknown, malformed, expired or spent read alike. */
export const INVITE_REFUSED = "This invite code cannot be used. Ask the person who sent it for a new one.";

/** Crockford's base32: no I, L, O or U, so a code read aloud or pasted from a message survives. */
const ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
/** 26 characters of base32 hold 130 bits from the system's random source. */
const CODE_LENGTH = 26;

/** A new code: 130 random bits, in groups a person can paste and read back. */
export function newCode(bytes: (n: number) => Buffer = randomBytes): string {
  const raw = bytes(17);
  let bits = 0n;
  for (const b of raw) bits = (bits << 8n) | BigInt(b);
  let out = "";
  for (let i = 0; i < CODE_LENGTH; i++) {
    out = ALPHABET[Number(bits & 31n)]! + out;
    bits >>= 5n;
  }
  return out.match(/.{1,5}/g)!.join("-");
}

/** A code as a person may type it, in any case, with or without its dashes, folded to the one form that is hashed. */
const folded = (code: string) => code.toUpperCase().replace(/[\s-]/g, "").replace(/[IL]/g, "1").replace(/O/g, "0");
const hashOf = (code: string) => createHash("sha256").update(`shipped-agents/invite\n${folded(code)}`).digest("hex");

export interface Invites {
  /** Whether a wallet is on the list. */
  invited(wallet: string): boolean;
  add(wallet: string, note: string | null): Invited;
  /** Takes a wallet off the list; returns what it was, or null when it was not on it. */
  remove(wallet: string): Invited | null;
  list(): Invited[];
  count(): number;
  /** Makes a code and returns it, the only time it is ever seen. The store keeps its hash. */
  code(input: { uses: number; expiresAt: number; note: string | null }): { code: string; view: CodeView };
  codes(): CodeView[];
  /**
   * Redeems a code for a wallet, in one transaction: the wallet is invited and a use spent, unless the code is unknown,
   * expired or spent, when nothing changes and the one refusal is thrown. A wallet redeeming the same code again spends
   * nothing more.
   */
  redeem(code: string, wallet: string): Invited;
}

/** Ends every code in a store that has codes by `at` at the latest, as a restore does; returns how many it moved. */
export function expireCodes(db: DatabaseSync, at: number): number {
  if (!db.prepare("select 1 from sqlite_master where type = 'table' and name = 'invite_codes'").get()) return 0;
  return Number(db.prepare("update invite_codes set expires_at = ? where expires_at > ?").run(at, at).changes);
}

export function openInvites(db: DatabaseSync, now: () => number = () => Math.floor(Date.now() / 1000)): Invites {
  db.exec(`
create table if not exists invites (wallet text primary key, note text, via text not null check (via in ('operator', 'code')), code_hash text, at integer not null);
create table if not exists invite_codes (hash text primary key, note text, uses integer not null check (uses >= 1), used integer not null default 0, expires_at integer not null, created_at integer not null);
create table if not exists invite_redemptions (hash text not null, wallet text not null, at integer not null, primary key (hash, wallet));`);
  type Row = { wallet: string; note: string | null; via: "operator" | "code"; code_hash: string | null; at: number; code_note: string | null };
  const view = (row: Row): Invited => ({ wallet: getAddress(row.wallet), note: row.note, via: row.via, codeNote: row.code_note, at: row.at });
  const select = "select i.wallet, i.note, i.via, i.code_hash, i.at, c.note as code_note from invites i left join invite_codes c on c.hash = i.code_hash";
  const one = (wallet: string) => db.prepare(`${select} where i.wallet = ?`).get(wallet.toLowerCase()) as Row | undefined;
  const codeView = (row: { hash: string; note: string | null; uses: number; used: number; expires_at: number; created_at: number }): CodeView => ({ id: row.hash.slice(0, 8), note: row.note, uses: row.uses, used: row.used, expiresAt: row.expires_at, createdAt: row.created_at });
  const tx = <T>(work: () => T): T => {
    db.exec("begin immediate");
    try {
      const result = work();
      db.exec("commit");
      return result;
    } catch (error) {
      db.exec("rollback");
      throw error;
    }
  };
  return {
    invited: (wallet) => Boolean(db.prepare("select 1 from invites where wallet = ?").get(wallet.toLowerCase())),
    add(wallet, note) {
      db.prepare("insert into invites (wallet, note, via, code_hash, at) values (?, ?, 'operator', null, ?) on conflict (wallet) do update set note = excluded.note, via = 'operator', code_hash = null").run(wallet.toLowerCase(), note, now());
      return view(one(wallet)!);
    },
    remove(wallet) {
      const was = one(wallet);
      if (!was) return null;
      db.prepare("delete from invites where wallet = ?").run(wallet.toLowerCase());
      return view(was);
    },
    list: () => (db.prepare(`${select} order by i.at, i.wallet`).all() as Row[]).map(view),
    count: () => Number((db.prepare("select count(*) as n from invites").get() as { n: number }).n),
    code({ uses, expiresAt, note }) {
      const code = newCode();
      db.prepare("insert into invite_codes (hash, note, uses, used, expires_at, created_at) values (?, ?, ?, 0, ?, ?)").run(hashOf(code), note, uses, expiresAt, now());
      return { code, view: codeView(db.prepare("select * from invite_codes where hash = ?").get(hashOf(code)) as never) };
    },
    codes: () => (db.prepare("select * from invite_codes order by created_at").all() as never[]).map(codeView),
    redeem(code, wallet) {
      if (!isInviteCode(code)) throw new DeskError(403, "invite_refused", INVITE_REFUSED);
      // Every code is hashed and looked up the same way, so a refusal takes the same path.
      const hash = hashOf(code);
      const who = wallet.toLowerCase();
      return tx(() => {
        const row = db.prepare("select uses, used, expires_at from invite_codes where hash = ?").get(hash) as { uses: number; used: number; expires_at: number } | undefined;
        const again = Boolean(db.prepare("select 1 from invite_redemptions where hash = ? and wallet = ?").get(hash, who));
        if (!row || row.expires_at <= now() || (!again && row.used >= row.uses)) throw new DeskError(403, "invite_refused", INVITE_REFUSED);
        if (again) {
          // The same wallet again spends nothing; one an operator has since taken off the list stays off.
          const entry = one(who);
          if (!entry) throw new DeskError(403, "invite_refused", INVITE_REFUSED);
          return view(entry);
        }
        db.prepare("insert into invite_redemptions (hash, wallet, at) values (?, ?, ?)").run(hash, who, now());
        db.prepare("update invite_codes set used = used + 1 where hash = ?").run(hash);
        // A wallet an operator added keeps that record.
        db.prepare("insert into invites (wallet, note, via, code_hash, at) values (?, null, 'code', ?, ?) on conflict (wallet) do nothing").run(who, hash, now());
        return view(one(who)!);
      });
    },
  };
}

/**
 * The refusal of an uninvited wallet, or nothing when the desk is not invite only or the wallet is on the list. Every
 * new-work route refuses with this one sentence, word for word.
 */
export function inviteGate({ on, invites, requestAccessUrl }: { on: boolean; invites: Pick<Invites, "invited">; requestAccessUrl: string }) {
  return (wallet: string) => {
    if (on && !invites.invited(wallet)) throw new DeskError(403, "not_invited", `Shipped Agents is in private beta. Request access at ${requestAccessUrl}. Nothing was recorded or charged.`);
  };
}
