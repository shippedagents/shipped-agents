import { closeSync, existsSync, fstatSync, fsyncSync, ftruncateSync, mkdirSync, openSync, readFileSync, unlinkSync, writeFileSync, writeSync } from "node:fs";
import { dirname, join } from "node:path";
import { getAddress, zeroHash, type Address, type Hash } from "viem";
import { canonical, hashJson } from "@shippedcalls/sdk";
import { check, checkBond, checkCard, checkPayee, DOLLAR_DECIMALS, assetKey, dollarValue, PolicyError, ruleFor, usd, type AssetRule, type Bonded, type CardLimits, type Policy, type Spend, type Spent } from "./policy.ts";
import type { Mark } from "./marks.ts";

/**
 * Every movement of an agent's money, append-only, each entry hashing the one before. A payment is written as
 * `authorized` before anything is signed, so a crash between signing and recording still counts against the caps.
 * `sent` records the transaction or signed authorization once it has left the enclave; `settled` and `failed` close
 * the payment, and a failed payment no longer counts.
 *
 * Kinds other than `payment` (a bond locked on a job, revenue swept, float received, money paid back to a client, a bond
 * returned to the bond pool) carry no mark: they are not purchases from anyone, and only purchases count against the caps. A bond is checked
 * against the policy's bond rule before it is signed, as a payment is against the caps. A card purchase is a payment
 * with `card` set, paid from the desk's card wallet (`via`): it counts against the card limits, not the agent's caps.
 */
export type Kind = "payment" | "bond" | "sweep" | "float" | "refund" | "return" | "topup" | "swap";

export interface Authorization extends Spend {
  kind: Kind;
  agentId: string;
  /** The Shipped job, engagement or seat the money moved for. */
  scope: string;
  client: Address | null;
  mark: Mark | null;
  product: string | null;
  skill: string | null;
  purpose: string;
  /** The model's tool call that made this payment, so a resumed run can tell the model what became of it. */
  call?: string | null;
  /** The wallet that pays, when it is not the agent's own: the desk's card wallet. */
  via?: Address | null;
  card?: CardRef | null;
}

/** A prepaid card bought for one stated purchase, as the ledger books it. */
export interface CardRef {
  id: string;
  seller: string;
  merchant: string;
  /** The only host the card's details may be sent to. */
  host: string;
  /** Of the asset paid in, so the card limits can be counted in dollars. */
  decimals: number;
}

/**
 * What left the enclave for a payment: a transaction (with its nonce, so a restart can tell whether it can still land),
 * or an EIP-3009 authorization a seller submits (with the seller's transaction once it names one). `used`: the chain
 * shows the authorization used; `seen` at the latest block, which a reorganisation can still undo (the payment stays
 * `sent`), or `final` at a block no reorganisation will change, with no transaction found (the payment is `used`).
 * `from`: the block the search for the transaction starts at, found once. `by`: the block that made a use final, which
 * its transaction is at or below. `seenIn`: the transaction a use only the latest block shows was found in, which a
 * reorganisation may drop; never delivered or published. `tx` is only ever the transaction the seller named.
 */
export type Sent = { tx: Hash; nonce?: number } | { authorization: { nonce: Hash; validBefore: number }; tx?: Hash; used?: "seen" | "final"; from?: number; by?: number; seenIn?: Hash };

type Body =
  | ({ type: "authorized" } & Omit<Authorization, "amount"> & { amount: string; bondWallet?: Address })
  | ({ type: "sent"; ref: number } & Sent)
  | { type: "settled"; ref: number; tx: Hash }
  | { type: "failed"; ref: number; reason: string };

export type Entry = Body & { seq: number; at: number; prev: Hash; hash: Hash };
export type Authorized = Entry & { type: "authorized" };
/** `used`: a block no reorganisation will change shows a signed authorization used, so the money moved, and no transaction that used it is found. */
export type Status = "pending" | "sent" | "used" | "settled" | "failed";

/** Caps are counted over a rolling day, so spending the full cap either side of midnight is not possible. */
export const DAY = 86_400;

/**
 * The longest a signed EIP-3009 authorization may stay valid. It has to be far shorter than the day a payment counts
 * against the caps for, so that money cannot move after the payment stopped counting.
 */
export const MAX_AUTHORIZATION_SECONDS = 900;
/** How far a signer's clock may run ahead of the ledger's. */
const CLOCK_SLACK = 120;

export class LedgerError extends Error {}

/** Paths open for writing in this process: a second writer would fork the hash chain. */
const writers = new Set<string>();

function lock(path: string) {
  const file = `${path}.lock`;
  if (writers.has(path)) throw new LedgerError(`The ledger at ${path} is already open in this process; use the shared instance.`);
  try {
    writeFileSync(file, String(process.pid), { flag: "wx", mode: 0o600 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    const holder = Number(readFileSync(file, "utf8"));
    // In a container the pid restarts from 1, so a lock naming our own pid is from an earlier run of this process.
    if (Number.isInteger(holder) && holder > 0 && holder !== process.pid && alive(holder)) {
      throw new LedgerError(`The ledger at ${path} is held by process ${holder}. Stop it, or remove ${file} if that process is not this service.`);
    }
    writeFileSync(file, String(process.pid), { mode: 0o600 });
  }
  writers.add(path);
  return () => {
    writers.delete(path);
    if (existsSync(file) && readFileSync(file, "utf8") === String(process.pid)) unlinkSync(file);
  };
}

function alive(pid: number) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/**
 * Reads a ledger file. A final line cut short by a crash mid-write is dropped (`torn` says how many bytes); the ledger
 * refuses to open on anything else that does not parse or chain.
 */
export function readEntries(path: string): { entries: Entry[]; torn: number; size: number; unterminated: boolean } {
  if (!existsSync(path)) return { entries: [], torn: 0, size: 0, unterminated: false };
  const text = readFileSync(path, "utf8");
  const lines = text.split("\n");
  const tail = lines.pop()!;
  const entries: Entry[] = [];
  for (const [i, line] of lines.entries()) {
    if (line === "") throw new LedgerError(`The ledger at ${path} has an empty line at ${i}.`);
    try {
      entries.push(JSON.parse(line) as Entry);
    } catch {
      throw new LedgerError(`The ledger at ${path} has an unreadable entry at ${i}.`);
    }
  }
  let torn = 0;
  if (tail !== "") {
    // A write cut short never parses: canonical JSON ends with the brace that closes it.
    let last: Entry | null = null;
    try {
      last = JSON.parse(tail) as Entry;
    } catch {
      torn = Buffer.byteLength(tail);
    }
    if (last) entries.push(last);
  }
  const broken = verify(entries);
  if (broken !== null) throw new LedgerError(`The ledger at ${path} breaks at entry ${broken}.`);
  return { entries, torn, size: Buffer.byteLength(text), unterminated: tail !== "" && torn === 0 };
}

interface LedgerOptions {
  now?: () => number;
  onRecover?: (message: string) => void;
  bondReturned?: (entry: Authorized) => boolean;
  onBondError?: (agentId: string, seq: number) => void;
}

export function ledger(path: string, { now = () => Math.floor(Date.now() / 1000), onRecover = () => {}, bondReturned, onBondError }: LedgerOptions = {}) {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const release = lock(path);
  let fd: number;
  let entries: Entry[];
  try {
    const read = readEntries(path);
    entries = read.entries;
    // A file made here needs its directory entry on disk too; syncing it again for an empty one costs nothing.
    const fresh = read.size === 0;
    fd = openSync(path, "a+", 0o600);
    if (read.torn > 0) {
      ftruncateSync(fd, read.size - read.torn);
      fsyncSync(fd);
      onRecover(`dropped a torn final entry of ${read.torn} bytes from ${path}`);
    } else if (read.unterminated) {
      writeSync(fd, "\n");
      fsyncSync(fd);
    }
    if (fresh) syncDir(dirname(path));
  } catch (error) {
    release();
    throw error;
  }

  const outcomes = new Map<number, Entry & { type: "settled" | "failed" }>();
  const sends = new Map<number, Entry & { type: "sent" }>();
  const posted = new Map<string, number>();
  for (const e of entries) index(e);

  function index(e: Entry) {
    if (e.type === "settled" || e.type === "failed") outcomes.set(e.ref, e);
    if (e.type === "sent") sends.set(e.ref, e);
    if (e.type === "settled") {
      const payment = entries[e.ref];
      if (payment?.type === "authorized" && payment.kind === "bond") posted.set(payment.scope, (posted.get(payment.scope) ?? 0) + 1);
    }
  }

  function append(body: Body): Entry {
    if (fd < 0) throw new LedgerError(`The ledger at ${path} is closed.`);
    const last = entries.at(-1);
    const draft = { ...body, seq: entries.length, at: now(), prev: last?.hash ?? zeroHash };
    const entry = { ...draft, hash: hashJson(draft) } as Entry;
    const line = Buffer.from(`${canonical(entry)}\n`);
    const size = fstatSync(fd).size;
    try {
      // A write can be short (a full disk); a partial line followed by a later full one would never open again.
      for (let done = 0; done < line.length; ) done += writeSync(fd, line, done);
      fsyncSync(fd);
    } catch (error) {
      ftruncateSync(fd, size);
      throw error;
    }
    entries.push(entry);
    index(entry);
    return entry;
  }

  function open(ref: number): Authorized {
    const entry = entries[ref];
    if (!Number.isSafeInteger(ref) || !entry || entry.type !== "authorized") throw new LedgerError(`Entry ${ref} is not a payment.`);
    if (outcomes.has(ref)) throw new LedgerError(`Payment ${ref} is already ${outcomes.get(ref)!.type}.`);
    return entry;
  }

  // Only purchases count against the caps: a bond is held to its own rule (`checkBond`).
  const counted = (e: Entry): e is Authorized => e.type === "authorized" && e.kind === "payment" && outcomes.get(e.seq)?.type !== "failed";

  // A settled bond records money going out. Only a matching job settlement can confirm the return,
  // and a single settlement cannot release two postings for the same task.
  function returned(e: Authorized, self: Address) {
    if (!bondReturned || outcomes.get(e.seq)?.type !== "settled" || posted.get(e.scope) !== 1 || e.bondWallet !== getAddress(self)) return false;
    try {
      return bondReturned(e) === true;
    } catch {
      onBondError?.(e.agentId, e.seq);
      return false;
    }
  }

  function bondsToday({ chainId, asset, agentId }: { chainId: number; asset: Address; agentId: string }, self: Address): Bonded[] {
    const since = now() - DAY;
    const wanted = getAddress(asset);
    const bonds: Bonded[] = [];
    for (const e of entries) {
      if (e.type !== "authorized" || e.kind !== "bond" || e.at <= since || e.agentId !== agentId) continue;
      if (e.chainId !== chainId || getAddress(e.asset) !== wanted || outcomes.get(e.seq)?.type === "failed" || returned(e, self)) continue;
      bonds.push({ amount: BigInt(e.amount), freesAt: e.at + DAY });
    }
    return bonds;
  }

  /** Sums `value` of the entries that pass `filter`, for one scope and over the last day, failed payments left out. */
  function sum(filter: (e: Authorized) => boolean, value: (e: Authorized) => bigint, scope: string) {
    const since = now() - DAY;
    let job = 0n;
    let day = 0n;
    let oldest: number | null = null;
    for (const e of entries) {
      if (!counted(e) || !filter(e)) continue;
      const amount = value(e);
      if (e.scope === scope) job += amount;
      if (e.at > since) {
        day += amount;
        oldest ??= e.at;
      }
    }
    return { job, day, dayFreesAt: oldest === null ? null : oldest + DAY };
  }

  /** What has gone out for one scope and over the last day, in one asset, counting payments not yet settled. */
  function spent({ chainId, asset, scope, agentId }: { chainId: number; asset: Address; scope: string; agentId: string }) {
    const wanted = getAddress(asset);
    return sum((e) => !e.card && e.agentId === agentId && e.chainId === chainId && getAddress(e.asset) === wanted, (e) => BigInt(e.amount), scope);
  }

  /** The same across every dollar stablecoin the policy counts together, in dollars at 18 decimals. */
  function dollars(policy: Policy, { scope, agentId }: { scope: string; agentId: string }) {
    const decimals = new Map(policy.rules.map((r) => [assetKey(r.chainId, r.asset), r.decimals]));
    const counts = new Set(policy.dollars?.assets ?? []);
    const key = (e: Authorized) => assetKey(e.chainId, e.asset);
    return sum((e) => !e.card && e.agentId === agentId && counts.has(key(e)), (e) => BigInt(e.amount) * 10n ** BigInt(DOLLAR_DECIMALS - decimals.get(key(e))!), scope);
  }

  /** Card purchases for one agent, in dollars at 18 decimals. */
  function cards({ scope, agentId }: { scope: string; agentId: string }) {
    return sum((e) => Boolean(e.card) && e.agentId === agentId, (e) => BigInt(e.amount) * 10n ** BigInt(DOLLAR_DECIMALS - e.card!.decimals), scope);
  }

  const left = (cap: bigint, use: bigint) => (cap > use ? cap - use : 0n);

  /** Dollars at 18 decimals a payment counts against a seat's allowance, or null for an asset that is not dollars. */
  function allowanceValue(policy: Policy, p: { chainId: number; asset: Address; amount: bigint; card?: CardRef | null }): bigint | null {
    if (p.card) return p.amount * 10n ** BigInt(DOLLAR_DECIMALS - p.card.decimals);
    const rule = ruleFor(policy, p.chainId, p.asset);
    return rule ? dollarValue(policy, p.chainId, rule.asset, p.amount, rule.decimals) : null;
  }

  /** What one agent's payments since the policy's seat allowance began count against it, open ones included. */
  function allowanceUsed(policy: Policy, agentId: string): bigint {
    let used = 0n;
    for (const e of entries.slice(policy.allowance?.from ?? entries.length)) {
      if (!counted(e) || e.kind !== "payment" || e.agentId !== agentId || policy.allowance?.counts?.(e) === false) continue;
      used += allowanceValue(policy, { ...e, amount: BigInt(e.amount) }) ?? 0n;
    }
    return used;
  }

  /** What is left of the policy's seat allowance for one agent, open payments counted, or null without one. */
  function allowanceLeft(policy: Policy, agentId: string): bigint | null {
    if (!policy.allowance) return null;
    return left(policy.allowance.left, allowanceUsed(policy, agentId));
  }

  function checks(policy: Policy, self: Address, auth: Authorization, cardLimits?: CardLimits, ahead = 0n) {
    if (auth.card) {
      if (auth.kind !== "payment" || !auth.via) throw new LedgerError("A card purchase is a payment from the card wallet.");
      if (!cardLimits) throw new LedgerError("A card purchase is checked against the card limits, and none were given.");
      if (typeof auth.amount !== "bigint" || !Number.isInteger(auth.card.decimals) || auth.card.decimals < 0 || auth.card.decimals > DOLLAR_DECIMALS) throw new LedgerError("A card purchase needs a whole amount and the decimals of a dollar stablecoin.");
      checkPayee(policy, auth, self);
      checkCard(cardLimits, auth.amount * 10n ** BigInt(DOLLAR_DECIMALS - auth.card.decimals), cards(auth));
    } else if (auth.kind === "payment") check(policy, auth, spent(auth), self, dollars(policy, auth) as Spent);
    else if (auth.kind === "bond") checkBond(policy, auth, self, { today: bondsToday(auth, self), ahead });
    else if (auth.amount <= 0n) throw new LedgerError("An amount has to be more than zero.");
    if (auth.kind !== "payment" && auth.mark !== null) throw new LedgerError(`A ${auth.kind} carries no mark.`);
    const room = auth.kind === "payment" ? allowanceLeft(policy, auth.agentId) : null;
    const value = room === null ? null : allowanceValue(policy, auth);
    if (room !== null && value !== null && value > room) {
      throw new PolicyError(policy.allowance!.part ? "over_part_share" : "over_seat_allowance", policy.allowance!.why?.() ?? `This seat has ${usd(room)} left of its spending allowance this month. Pay less, or report the purchase as stuck: a top-up by the client raises the allowance.`);
    }
  }

  function statusOf(seq: number): { status: Status; tx: Hash | null; sent: Sent | null; reason: string | null } {
    const end = outcomes.get(seq);
    const sent = sends.get(seq);
    const left = sent ? sentOf(sent) : null;
    if (end?.type === "settled") return { status: "settled", tx: end.tx, sent: left, reason: null };
    if (end?.type === "failed") return { status: "failed", tx: left?.tx ?? null, sent: left, reason: end.reason };
    // A use only the latest block shows can still be undone, so it stays `sent` until it is final.
    return { status: left && "authorization" in left && left.used === "final" ? "used" : sent ? "sent" : "pending", tx: left?.tx ?? null, sent: left, reason: null };
  }

  return {
    path,
    entries: () => entries as readonly Entry[],
    head: (): Hash => entries.at(-1)?.hash ?? zeroHash,
    spent,
    dollars,
    cards,
    /** What is left under each cap of `rule` for one scope, now. */
    headroom(rule: AssetRule, { scope, agentId }: { scope: string; agentId: string }) {
      const used = spent({ chainId: rule.chainId, asset: rule.asset, scope, agentId });
      return { perPayment: rule.perPayment, job: left(rule.perJob, used.job), day: left(rule.perDay, used.day), dayFreesAt: used.dayFreesAt };
    },
    /** What is left under the dollar total for one scope, now, in dollars at 18 decimals. Null without a total. */
    dollarRoom(policy: Policy, who: { scope: string; agentId: string }) {
      const caps = policy.dollars?.caps;
      if (!caps) return null;
      const used = dollars(policy, who);
      return { perPayment: caps.perPayment, job: left(caps.perJob, used.job), day: left(caps.perDay, used.day), dayFreesAt: used.dayFreesAt };
    },
    /** What is left under the card limits for one scope, now, in dollars at 18 decimals. */
    cardRoom(limits: CardLimits, who: { scope: string; agentId: string }) {
      const used = cards(who);
      return { perCard: limits.perCard, job: left(limits.perJob, used.job), day: left(limits.perDay, used.day), dayFreesAt: used.dayFreesAt };
    },
    /** What is left of a seat run's spending allowance, in dollars at 18 decimals; null when the policy sets none. */
    allowanceLeft,
    /** What a seat run's payments so far count against its allowance, in dollars at 18 decimals: what `allowanceLeft` takes off. */
    allowanceUsed,
    /** Runs every check `authorize` runs and records nothing: for choosing among offers before one is paid. */
    preview: (policy: Policy, self: Address, auth: Authorization, cardLimits?: CardLimits) => checks(policy, self, auth, cardLimits),
    /** `preview` for a bond, with `ahead` more already promised to jobs accepted and not bonded yet. */
    previewBond: (policy: Policy, self: Address, auth: Authorization, ahead: bigint) => checks(policy, self, auth, undefined, ahead),
    /**
     * Checks the policy and records the payment in one step, so two payments cannot both pass on the same headroom. A
     * payment is checked against its asset's rule and the dollar total, a card purchase against the card limits it must
     * bring.
     */
    authorize(policy: Policy, self: Address, auth: Authorization, cardLimits?: CardLimits): Authorized {
      checks(policy, self, auth, cardLimits);
      const { call, via, card, zero: _zero, ...rest } = auth;
      const body = { ...rest, ...(auth.kind === "bond" ? { bondWallet: getAddress(self) } : {}), ...(call ? { call } : {}), ...(via ? { via: getAddress(via) } : {}), ...(card ? { card } : {}), type: "authorized" as const, to: getAddress(auth.to), asset: getAddress(auth.asset), amount: auth.amount.toString() };
      return append(body) as Authorized;
    },
    /**
     * Records what left for a payment; a replacement transaction is recorded again, a repeat is not. An authorization
     * nonce is recorded for one payment only, and its window may not reach past the time the payment counts against
     * the caps.
     */
    sent(ref: number, sent: Sent) {
      const entry = open(ref);
      const prior = statusOf(ref).sent;
      if (prior && canonical(prior) === canonical(sent)) return sends.get(ref)!;
      if ("authorization" in sent) {
        const nonce = sent.authorization.nonce.toLowerCase();
        for (const [other, e] of sends) {
          // A refund for failed parts is signed again under its own number when the last one expired unused.
          const again = entry.kind === "refund" && (entries[other] as Authorized).kind === "refund" && statusOf(other).status === "failed";
          if (other !== ref && !again && "authorization" in e && (e.authorization as { nonce: string }).nonce.toLowerCase() === nonce) throw new LedgerError(`Authorization nonce ${sent.authorization.nonce} is already recorded for payment ${other}.`);
        }
        if (!Number.isInteger(sent.authorization.validBefore) || sent.authorization.validBefore > entry.at + MAX_AUTHORIZATION_SECONDS + CLOCK_SLACK) {
          throw new LedgerError(`The authorization for payment ${ref} stays valid past ${MAX_AUTHORIZATION_SECONDS} s from when it was recorded.`);
        }
        if (prior && "authorization" in prior && prior.authorization.nonce.toLowerCase() !== nonce) throw new LedgerError(`Payment ${ref} already has an authorization with another nonce.`);
      }
      return append({ type: "sent", ref, ...sent });
    },
    settle: (ref: number, tx: Hash) => (open(ref), append({ type: "settled", ref, tx })),
    fail: (ref: number, reason: string) => (open(ref), append({ type: "failed", ref, reason: reason.slice(0, 300) })),
    status: statusOf,
    /** Every transaction recorded for a payment, oldest first: the one sent and each replacement of it. */
    transactions: (ref: number): Hash[] => [...new Set(entries.flatMap((e) => (e.type === "sent" && e.ref === ref && e.tx ? [e.tx] : [])))],
    /** Whether any payment in this ledger was signed with this EIP-3009 nonce. */
    nonceUsed: (nonce: Hash) => [...sends.values()].some((e) => "authorization" in e && (e.authorization as { nonce: string }).nonce.toLowerCase() === nonce.toLowerCase()),
    /** The payment a tool call made in one scope, if it got as far as the ledger. */
    byCall: (call: string, scope: string) => entries.find((e): e is Authorized => e.type === "authorized" && e.call === call && e.scope === scope) ?? null,
    /** Payments with their outcome, as the agent page and reports show them. */
    payments(filter: (e: Authorized) => boolean = () => true) {
      return entries
        .filter((e): e is Authorized => e.type === "authorized" && filter(e))
        .map((e) => {
          const { status, tx } = statusOf(e.seq);
          return { ...e, status, tx };
        });
    },
    close() {
      if (fd < 0) return;
      closeSync(fd);
      fd = -1;
      release();
    },
  };
}

export type Ledger = ReturnType<typeof ledger>;

function sentOf(entry: Entry & { type: "sent" }): Sent {
  const { type: _type, ref: _ref, seq: _seq, at: _at, prev: _prev, hash: _hash, ...sent } = entry;
  return sent as Sent;
}

function syncDir(dir: string) {
  const fd = openSync(dir, "r");
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

/**
 * The index of the first entry that does not follow from the one before, or null when the chain holds. Besides the
 * hashes, every reference has to point back at a payment that is still open, and amounts must be whole numbers.
 */
export function verify(entries: readonly Entry[]): number | null {
  let prev: Hash = zeroHash;
  const closed = new Set<number>();
  for (const [i, entry] of entries.entries()) {
    const { hash, ...draft } = entry;
    if (entry.seq !== i || entry.prev !== prev || hashJson(draft) !== hash) return i;
    if (entry.type === "authorized" && !/^\d+$/.test(entry.amount)) return i;
    if (entry.type !== "authorized") {
      const target = entries[entry.ref];
      if (!Number.isSafeInteger(entry.ref) || entry.ref < 0 || entry.ref >= i || target?.type !== "authorized" || closed.has(entry.ref)) return i;
      if (entry.type !== "sent") closed.add(entry.ref);
    }
    prev = hash;
  }
  return null;
}

/** One ledger per agent, opened once per process so every caller shares the same headroom. */
export function books(dir: string, options: LedgerOptions = {}) {
  const open = new Map<string, Ledger>();
  const get = (agentId: bigint | string): Ledger => {
    const key = agentId.toString();
    let book = open.get(key);
    if (!book) {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      book = ledger(join(dir, `${key}.jsonl`), options);
      open.set(key, book);
    }
    return book;
  };
  return Object.assign(get, {
    close() {
      for (const book of open.values()) book.close();
      open.clear();
    },
  });
}

export type Books = ReturnType<typeof books>;
