import { getAddress, isAddress, parseAbi, parseAbiItem, parseEventLogs, TransactionReceiptNotFoundError, type Address, type Hash, type LocalAccount, type PublicClient } from "viem";
import { canonical } from "@shippedcalls/sdk";
import { decodePaymentRequiredHeader } from "@x402/core/http";
import { decodePaymentResponseHeader, wrapFetchWithPayment, x402Client } from "@x402/fetch";
import { ExactEvmScheme } from "@x402/evm/exact/client";
import { on, type Chains } from "./chain.ts";
import type { Domain } from "./chains.ts";
import { MAX_AUTHORIZATION_SECONDS, type Authorized, type Ledger, type Status } from "./ledger.ts";
import { NetError, type Net } from "./net.ts";

const authorizationAbi = parseAbi(["function authorizationState(address authorizer, bytes32 nonce) view returns (bool)"]);
const authorizationUsed = parseAbiItem("event AuthorizationUsed(address indexed authorizer, bytes32 indexed nonce)");

/** How far behind the ledger's clock the chain's block times may run, when searching for a payment's blocks. */
export const CLOCK_MARGIN = 600;

export interface Resolution {
  status: Status;
  tx: Hash | null;
  /** One sentence for the model or an operator: what happened, and for an open payment what it waits on. */
  detail: string;
}

const USED = "The seller used the signed authorization, at a block no reorganisation will change, and the transaction it was used in is not found. It counts against the caps; do not pay for the same thing again.";
const SEEN = "The latest block shows the seller used the signed authorization; until a block no reorganisation will change shows it, it can still be undone. It counts against the caps; do not pay for the same thing again.";

type Block = { number: bigint; timestamp: bigint };
/** A chain's latest block and the newest one no reorganisation will change, for one pass over its open payments. */
export type Heads = (reads: Pick<PublicClient, "getBlock">, chainId: number) => Promise<{ latest: Block; safe: Block }>;

/** Reads each chain's latest and safe blocks once, shared by every payment one pass resolves; a failed read is tried again. */
export function passHeads(): Heads {
  const read = new Map<number, Promise<{ latest: Block; safe: Block }>>();
  return (reads, chainId) => {
    let heads = read.get(chainId);
    if (!heads) {
      heads = (async () => {
        const latest = await reads.getBlock({ blockTag: "latest" });
        return { latest, safe: await safeBlock(reads, latest) };
      })();
      read.set(chainId, heads);
      heads.catch(() => read.delete(chainId));
    }
    return heads;
  };
}

/**
 * Which final uses with no transaction found a pass searches for again: at most `perPass` a pass, each waiting longer
 * after each search that finds nothing (from `baseMs`, doubling, up to `maxMs`), so many of them cannot make a pass slow
 * or rate-limited. Keyed by any string that names the payment.
 */
export function usedSearches({ perPass = 8, baseMs = 60_000, maxMs = 3_600_000, now = Date.now }: { perPass?: number; baseMs?: number; maxMs?: number; now?: () => number } = {}) {
  const misses = new Map<string, { tries: number; next: number }>();
  return {
    /** A pass's gate: whether the payment is searched for this pass. */
    pass() {
      let left = perPass;
      return (key: string) => {
        const missed = misses.get(key);
        if (left <= 0 || (missed && now() < missed.next)) return false;
        left -= 1;
        return true;
      };
    },
    /** What the search found: a transaction ends the retries, nothing waits longer before the next. */
    searched(key: string, found: boolean) {
      if (found) return void misses.delete(key);
      const tries = (misses.get(key)?.tries ?? 0) + 1;
      misses.set(key, { tries, next: now() + Math.min(baseMs * 2 ** (tries - 1), maxMs) });
    },
  };
}

const canonicalSent = (sent: object) => JSON.stringify(Object.entries(sent).sort(([a], [b]) => (a < b ? -1 : 1)));

/**
 * How far behind the latest block history counts as settled where a node serves no usable `safe` block: a time, since a
 * count of blocks is minutes on one chain and hours on another. Base's and Robinhood Chain's public endpoints serve
 * `safe`, about 30 to 100 s and 490 s behind the latest.
 */
export const REORG_SECONDS = 900;

/** The reads client for the chain a payment was made on. A client of another chain is never used in its place. */
function readsOf(source: PublicClient | Chains, entry: Authorized): PublicClient {
  const found = on(source, entry.chainId)?.reads;
  if (found) return found;
  // A client built by hand without a chain is taken to be the payment's own.
  if (!("writer" in source) && !source.chain) return source;
  throw new Error(`Payment ${entry.seq} was made on chain ${entry.chainId}, and no client for that chain is connected. It stays open and counts against the caps.`);
}

/**
 * Settles or fails a payment the ledger has no outcome for, from what its own chain says, and reports the rest as
 * still open. Nothing here sends anything. A payment nothing was ever sent for is failed; one whose transaction or
 * authorization could still land stays open, and keeps counting against the caps. `source` is the payment chain's
 * client, or any client or `Chains` made by `connect`, which finds the chain itself. The payer is the agent, or the
 * card wallet for a card purchase.
 *
 * Only call this for payments nothing in this process is still sending: after a restart, or for a finished task.
 */
export async function resolve(source: PublicClient | Chains, ledger: Ledger, entry: Authorized, agent: Address, { heads = passHeads() }: { heads?: Heads } = {}): Promise<Resolution> {
  // Two callers may resolve the same payment at once (a resumed run and the periodic sweep): whoever writes second
  // finds it closed and leaves it.
  const open = () => ["pending", "sent"].includes(ledger.status(entry.seq).status);
  const settle = (tx: Hash) => open() && ledger.settle(entry.seq, tx);
  const fail = (reason: string) => open() && ledger.fail(entry.seq, reason);
  const known = ledger.status(entry.seq);
  if (known.status === "settled") return { status: "settled", tx: known.tx, detail: `Paid in ${known.tx}.` };
  if (known.status === "failed") return { status: "failed", tx: known.tx, detail: `Not paid: ${known.reason}.` };
  const sent = known.sent;
  if (!sent) {
    fail("interrupted before anything was signed");
    return { status: "failed", tx: null, detail: "Not paid: the run stopped before the payment was signed, so nothing left the wallet." };
  }
  const reads = readsOf(source, entry);
  const payer = entry.via ?? agent;

  if (!("authorization" in sent)) {
    // A stuck transfer is repriced at the same nonce, and whichever version is mined is the payment. The nonce is read
    // before the receipts, so a version mined in between is still found by its receipt.
    const mined = sent.nonce === undefined ? null : await reads.getTransactionCount({ address: payer, blockTag: "latest" });
    for (const tx of ledger.transactions(entry.seq)) {
      const receipt = await reads.getTransactionReceipt({ hash: tx }).catch((error) => (error instanceof TransactionReceiptNotFoundError ? null : Promise.reject(error)));
      if (receipt?.status === "success") {
        settle(tx);
        return { status: "settled", tx, detail: `Paid in ${tx}.` };
      }
      if (receipt) {
        fail(`reverted in ${tx}`);
        return { status: "failed", tx, detail: `Not paid: ${tx} reverted, so nothing moved.` };
      }
    }
    if (mined !== null && sent.nonce !== undefined && mined > sent.nonce) {
      fail(`nonce ${sent.nonce} was used by another transaction`);
      return { status: "failed", tx: sent.tx, detail: `Not paid: another transaction from the wallet took nonce ${sent.nonce}, so ${sent.tx} can never land.` };
    }
    return { status: "sent", tx: sent.tx, detail: `Sent in ${sent.tx}, not mined yet. It may still land, so it counts against the caps; do not pay for the same thing again.` };
  }

  // The authorization's own state decides, and only a block no reorganisation will change makes an outcome final: used
  // there is final at once, however long the authorization would have stayed valid; unused there fails only once that
  // block is at or past its expiry (EIP-3009 takes it only before validBefore). A use the latest block shows and the
  // safe one not yet is seen: it counts, it is read again on every pass, and a reorganisation can still undo it.
  const { nonce, validBefore } = sent.authorization;
  // Where the search for the transaction starts is found once, by time, and kept with the payment.
  let from = sent.from === undefined ? null : BigInt(sent.from);
  const start = async () => (from ??= await blockAt(reads, BigInt(entry.at - CLOCK_MARGIN), (await heads(reads, entry.chainId)).latest.number));
  // A log search the endpoint refuses decides nothing. `sent.tx` is only ever the transaction the seller named.
  const findUse = (upTo: bigint) => usedIn(reads, entry, payer, nonce, sent.tx ?? null, upTo, start).catch(() => null);

  if (known.status === "used") {
    // Final, and no transaction found when it became so: searched for again, up to the block that made it final, and
    // settled once found. A refused search leaves it as it was, for the next try.
    const upTo = sent.by !== undefined ? BigInt(sent.by) : (await heads(reads, entry.chainId)).safe.number;
    const found = await findUse(upTo);
    if (found && ledger.status(entry.seq).status === "used") {
      ledger.settle(entry.seq, found.tx);
      return { status: "settled", tx: found.tx, detail: `Paid in ${found.tx}.` };
    }
    return { status: "used", tx: null, detail: USED };
  }

  const { latest, safe } = await heads(reads, entry.chainId);
  const state = (blockNumber: bigint) => reads.readContract({ address: entry.asset, abi: authorizationAbi, functionName: "authorizationState", args: [payer, nonce], blockNumber });
  // The ledger's own fields are rewritten here; the seller's named transaction (`tx`) and the authorization never are.
  const mark = (change: { used: "seen" | "final" | null; seenIn?: Hash; by?: bigint }) => {
    if (!open()) return;
    const { used: _used, from: _from, seenIn: _seenIn, by: _by, ...rest } = sent;
    const next = {
      ...rest,
      ...(change.used ? { used: change.used } : {}),
      ...(change.seenIn ? { seenIn: change.seenIn } : {}),
      ...(change.by !== undefined ? { by: Number(change.by) } : {}),
      ...(from !== null ? { from: Number(from) } : {}),
    };
    if (canonicalSent(next) !== canonicalSent(sent)) ledger.sent(entry.seq, next);
  };
  if (await state(safe.number)) {
    const found = await findUse(safe.number);
    if (found) {
      settle(found.tx);
      return { status: "settled", tx: found.tx, detail: `Paid in ${found.tx}.` };
    }
    mark({ used: "final", by: safe.number });
    return { status: "used", tx: null, detail: USED };
  }
  if (await state(latest.number)) {
    // A transaction only the latest block shows may yet be dropped: it is kept apart, and never delivered or published.
    const found = await findUse(latest.number);
    mark({ used: "seen", ...(found ? { seenIn: found.tx } : {}) });
    return { status: "sent", tx: sent.tx ?? null, detail: SEEN };
  }
  if (safe.timestamp >= BigInt(validBefore)) {
    fail("the signed authorization expired unused");
    return { status: "failed", tx: null, detail: "Not paid: the seller never used the signed authorization, and it has expired." };
  }
  // Unused at both: a use seen on an earlier pass was undone by a reorganisation.
  mark({ used: null });
  return { status: "sent", tx: sent.tx ?? null, detail: `Signed and handed to the seller, not used yet. It can be used until ${new Date(validBefore * 1000).toISOString()}, so it counts against the caps until then; do not pay for the same thing again.` };
}

/**
 * The newest block no reorganisation will change: the node's `safe` block, unless it serves none or names one at or
 * past the latest, which no node behind the chain can vouch for; then the first block at or after REORG_SECONDS before
 * the latest's time.
 */
export async function safeBlock(reads: Pick<PublicClient, "getBlock">, latest: { number: bigint; timestamp: bigint }): Promise<{ number: bigint; timestamp: bigint }> {
  const safe = await reads.getBlock({ blockTag: "safe" }).catch(() => null);
  if (safe && safe.number < latest.number) return safe;
  const at = await blockAt(reads, latest.timestamp - BigInt(REORG_SECONDS), latest.number);
  return reads.getBlock({ blockNumber: at });
}

/**
 * The transaction a used authorization was used in, at or below block `upTo`: the one the seller named when its receipt
 * logs the use there, or else the one a search of the blocks from `start` finds. Null when neither shows it.
 */
async function usedIn(reads: PublicClient, entry: Authorized, payer: Address, nonce: Hash, named: Hash | null, upTo: bigint, start: () => Promise<bigint>): Promise<{ tx: Hash; block: bigint } | null> {
  if (named) {
    const receipt = await reads.getTransactionReceipt({ hash: named }).catch((error) => (error instanceof TransactionReceiptNotFoundError ? null : Promise.reject(error)));
    const logged = receipt?.status === "success" && parseEventLogs({ abi: [authorizationUsed], logs: receipt.logs, args: { authorizer: payer, nonce } }).some((log) => getAddress(log.address) === getAddress(entry.asset));
    if (logged && receipt.blockNumber <= upTo) return { tx: named, block: receipt.blockNumber };
  }
  const found = await firstLog(await start(), upTo, (from, to) => reads.getLogs({ address: entry.asset, event: authorizationUsed, args: { authorizer: payer, nonce }, fromBlock: from, toBlock: to }));
  return found ? { tx: found.transactionHash, block: found.blockNumber } : null;
}

/** An endpoint's answer that it is busy, not that the span is too wide: waited out, the span kept. */
const THROTTLED = /\b429\b|rate.?limit|too many requests|throttl|exceeded.*(quota|capacity)|try again later/i;

/**
 * The first log `read` finds between two blocks, in spans halved after each refusal, down to a single block, and
 * doubled again after a run of answers. Endpoints cap a log query's span at limits of their own; only a single block
 * refused gives up, with the error. An endpoint that says it is busy is waited out, longer each time, and given up on
 * after `patience` waits in a row.
 */
export async function firstLog<T>(from: bigint, to: bigint, read: (from: bigint, to: bigint) => Promise<readonly T[]>, { start = 2_000n, patience = 5, backoffMs = 500, sleep = (ms: number) => new Promise((r) => setTimeout(r, ms)) }: { start?: bigint; patience?: number; backoffMs?: number; sleep?: (ms: number) => Promise<unknown> } = {}): Promise<T | null> {
  let span = start;
  let streak = 0;
  let busy = 0;
  for (let at = from; at <= to; ) {
    const end = at + span - 1n < to ? at + span - 1n : to;
    let logs: readonly T[];
    try {
      logs = await read(at, end);
    } catch (error) {
      if (THROTTLED.test((error as Error).message ?? String(error))) {
        if (++busy > patience) throw error;
        await sleep(Math.min(30_000, backoffMs * 2 ** (busy - 1)));
        continue;
      }
      if (span === 1n) throw error;
      span = span / 2n > 0n ? span / 2n : 1n;
      streak = 0;
      continue;
    }
    busy = 0;
    if (logs[0] !== undefined) return logs[0];
    at = end + 1n;
    if (++streak >= 4 && span < start) {
      span = span * 2n < start ? span * 2n : start;
      streak = 0;
    }
  }
  return null;
}

/** The first block at or after `time`, up to `latest`. */
export async function blockAt(reads: Pick<PublicClient, "getBlock">, time: bigint, latest: bigint): Promise<bigint> {
  let lo = 0n;
  let hi = latest;
  while (lo < hi) {
    const mid = (lo + hi) / 2n;
    if ((await reads.getBlock({ blockNumber: mid })).timestamp < time) lo = mid + 1n;
    else hi = mid;
  }
  return lo;
}

/** A refusal or failure of a payment step, with a code the model can act on. */
export class PaymentError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

/** One entry of a seller's x402 `accepts`. */
export interface Offer {
  scheme: string;
  network: string;
  asset: string;
  amount: string;
  payTo: string;
  maxTimeoutSeconds: number;
  extra?: Record<string, unknown>;
}

const sentence = (text: string) => text.replace(/\.$/, "");

export const chainOfOffer = (offer: Offer): number | null => {
  const match = /^eip155:(\d+)$/.exec(offer.network);
  return match ? Number(match[1]) : null;
};

export const offerKey = (offer: Offer) => canonical({ scheme: offer.scheme, network: offer.network, asset: offer.asset, amount: offer.amount, payTo: offer.payTo, maxTimeoutSeconds: offer.maxTimeoutSeconds, extra: offer.extra ?? null });

/**
 * Why an offer cannot be signed however much the caps allow, or null. Only `exact` over EIP-3009 is signed, on a chain
 * and in a token `pinned` names a signing domain for, under exactly that domain, for a whole amount, within the window
 * limit. The token is looked up by its address on that chain; a symbol, name or decimals the seller states count for
 * nothing.
 */
export function shapeProblem(offer: Offer, pinned: (chainId: number, asset: Address) => (Domain & { symbol: string }) | null): string | null {
  return shapeOf(offer, pinned)?.why ?? null;
}

/**
 * Why an offer cannot be signed, as one of the kinds a report can name: its scheme, its network, its token, or its terms.
 * An amount of zero is signed only where the caller takes one (`zero`): an EIP-3009 authorization of zero moves nothing,
 * and its signature can be used once, as a transfer of nothing to the payee it names, on that chain and token, before
 * it expires. Every other check holds for it as for any amount.
 */
export function shapeOf(offer: Offer, pinned: (chainId: number, asset: Address) => (Domain & { symbol: string }) | null, { zero = false }: { zero?: boolean } = {}): { kind: "scheme" | "network" | "token" | "terms"; why: string } | null {
  if (offer.scheme !== "exact") return { kind: "scheme", why: `the ${offer.scheme} scheme is not accepted, only exact` };
  const chainId = chainOfOffer(offer);
  if (chainId === null) return { kind: "network", why: `${offer.network} is not a network the agent pays on` };
  if (!isAddress(offer.asset) || !isAddress(offer.payTo)) return { kind: "terms", why: "it names no valid asset or payee" };
  const method = offer.extra?.assetTransferMethod;
  if (method !== undefined && method !== "eip3009") return { kind: "terms", why: `it asks for a ${String(method)} transfer, which can grant an allowance; only EIP-3009 authorizations are signed` };
  const flow = offer.extra?.paymentFlow;
  if (flow !== undefined && flow !== "authorization") return { kind: "terms", why: `the ${String(flow)} payment flow is not accepted` };
  const domain = pinned(chainId, getAddress(offer.asset));
  if (!domain) return { kind: "token", why: `${offer.asset} on chain ${chainId} is not an asset the agent may pay in` };
  if (offer.extra?.name !== domain.name || offer.extra?.version !== domain.version) return { kind: "terms", why: `it names a signing domain other than ${domain.symbol}'s own` };
  if (typeof offer.amount !== "string" || !/^(0|[1-9]\d*)$/.test(offer.amount) || (offer.amount === "0" && !zero)) return { kind: "terms", why: "it asks for no valid amount" };
  if (!(Number.isInteger(offer.maxTimeoutSeconds) && offer.maxTimeoutSeconds > 0)) return { kind: "terms", why: "it names no valid time for the authorization" };
  return null;
}

interface TypedTransfer {
  domain?: { name?: string; version?: string; chainId?: number | bigint; verifyingContract?: string };
  primaryType?: string;
  message?: Record<string, unknown>;
}

/**
 * A signer that signs one thing: the EIP-3009 transfer the ledger recorded for the payment in flight, on its chain,
 * in its token under the token's pinned domain, to its payee, for its amount, valid from now for at most
 * `MAX_AUTHORIZATION_SECONDS`, with a nonce no payment in the ledger used. Whatever the x402 library or a seller
 * does between the record and the signature, nothing else gets a signature. It has no way to sign a transaction.
 */
export function strictSigner(account: LocalAccount, book: Ledger, paying: () => Authorized | null, domainOf: (chainId: number, asset: Address) => Domain | null, now: () => number = () => Math.floor(Date.now() / 1000)) {
  return {
    address: account.address,
    async signTypedData(typed: TypedTransfer) {
      const refuse = (why: string): never => {
        throw new PaymentError("signature_refused", `The runtime refused to sign: ${why}.`);
      };
      const entry = paying() ?? refuse("no payment was recorded for it");
      if (typed.primaryType !== "TransferWithAuthorization") refuse(`it is a ${String(typed.primaryType)}, and only EIP-3009 transfers are signed`);
      const d = typed.domain ?? {};
      const m = typed.message ?? {};
      if (Number(d.chainId) !== entry.chainId) refuse("it is for a chain other than the one the payment recorded");
      if (!isAddress(String(d.verifyingContract)) || getAddress(String(d.verifyingContract)) !== getAddress(entry.asset)) refuse("it is for a token other than the one the payment recorded");
      const pinned = domainOf(entry.chainId, entry.asset);
      if (!pinned || d.name !== pinned.name || d.version !== pinned.version) refuse("its signing domain is not the token's own");
      const address = (value: unknown) => (isAddress(String(value)) ? getAddress(String(value)) : null);
      if (address(m.from) !== account.address) refuse("it moves money from another wallet");
      if (address(m.to) !== getAddress(entry.to)) refuse("it pays an address other than the one the payment recorded");
      const whole = (value: unknown) => (typeof value === "bigint" ? value : /^\d+$/.test(String(value)) ? BigInt(String(value)) : -1n);
      if (whole(m.value) !== BigInt(entry.amount)) refuse("its amount is not the amount recorded");
      const at = BigInt(now());
      if (whole(m.validAfter) < 0n || whole(m.validAfter) > at) refuse("it would only become valid later");
      const before = whole(m.validBefore);
      if (before <= at || before > at + BigInt(MAX_AUTHORIZATION_SECONDS)) refuse(`it stays valid past ${MAX_AUTHORIZATION_SECONDS} s`);
      if (typeof m.nonce !== "string" || !/^0x[0-9a-fA-F]{64}$/.test(m.nonce)) refuse("its nonce is not 32 bytes");
      if (book.nonceUsed(m.nonce as Hash)) refuse("its nonce was used for another payment");
      return account.signTypedData(typed as never);
    },
  };
}

export interface Buyer {
  /** Signs the authorizations: the agent's wallet, or the desk's card wallet for a card. */
  account: LocalAccount;
  /** The wallet that signs on a chain, when it is not `account`. */
  accountOn?: (chainId: number) => LocalAccount;
  book: Ledger;
  net: Net;
  /** CAIP-2 networks the client signs for. */
  networks: `eip155:${number}`[];
  /** The reads client of a chain, or null when it is not connected. */
  reads: (chainId: number) => PublicClient | null;
  domainOf: (chainId: number, asset: Address) => Domain | null;
  /** Why an offer cannot be paid now, its shape and the caps both, or null. Records nothing. */
  refusal: (offer: Offer) => string | null;
  /** Payable offers, best first. It may read balances; it runs once, when the seller first answers 402. */
  rank: (offers: Offer[]) => Promise<Offer[]>;
  /** Checks the caps and records the payment, or throws to refuse. Runs before anything is signed. */
  authorize: (offer: Offer) => Authorized;
  /** An offer as a refusal names it, such as "2 USDG on Robinhood Chain". */
  describe?: (offer: Offer) => string;
  now: () => number;
}

export interface Bought {
  /** The seller's answer, or null when nothing was paid and nothing came back worth reading. */
  res: Response | null;
  entry: Authorized | null;
  /** Why nothing was paid, when nothing was. */
  refused: string | null;
  /** What became of the payment, for the model, when one was made. */
  detail: string | null;
  /** Every offer the seller's 402 made, whether or not one was paid: what the call was asked to pay. */
  offers: Offer[];
  /** The offer the payment took, when one was made. */
  taken?: Offer | null;
  /** The 402's own terms as its PAYMENT-REQUIRED header gave them, decoded, and the 402 itself, when a payment was made. */
  required?: unknown;
  /** Why the payment could not be signed, when it was refused there. */
  unsigned?: string | null;
  /** Why the seller said the payment failed, when it said so. */
  reason?: string | null;
  /** The seller's 402 itself, so what it said beside its terms can be read, paid or not. */
  answer?: Response | null;
}

interface Settlement {
  success?: boolean;
  transaction?: string;
  errorReason?: string;
  network?: string;
}

/** Guard refusals that come before a connection is opened, so a signed authorization they stop never left. */
const UNSENT = ["bad_url", "blocked_host", "blocked_address", "dns_failed", "budget"];

/**
 * One request, paying at most once over x402 if the server asks. The offer is chosen by `rank` among those `refusal`
 * lets through; the payment goes through the ledger before anything is signed, and the signature can only be for
 * what was recorded. A settled payment is closed at once; anything short of that stays open until the chain says.
 */
export async function payFetch(url: URL, init: RequestInit, b: Buyer): Promise<Bought> {
  const signerOn = (chainId: number) => b.accountOn?.(chainId) ?? b.account;
  let entry: Authorized | null = null;
  let taken: Offer | null = null;
  let refused: string | null = null;
  let offered: Offer[] | null = null;
  let order: string[] = [];
  let unsigned: string | null = null;
  let answer: Response | null = null;
  let required: unknown = null;
  const passed: string[] = [];
  // @x402/core drops offers on networks and schemes nothing is registered for before any policy sees them, so the
  // seller's full list is read here to explain a refusal, and ranked here, where reading a balance can wait.
  const watched = (async (input: string | URL | Request, request?: RequestInit) => {
    const res = await b.net.fetch(input, request);
    if (res.status === 402 && !answer) answer = res.clone();
    const header = res.status === 402 && !offered ? res.headers.get("PAYMENT-REQUIRED") : null;
    if (header) {
      try {
        required = decodePaymentRequiredHeader(header);
        offered = ((required as { accepts?: Offer[] }).accepts ?? []).filter((o) => o && typeof o === "object");
      } catch {
        offered = [];
      }
      order = (await b.rank(offered.filter((o) => b.refusal(o) === null))).map(offerKey);
    }
    return res;
  }) as typeof fetch;
  const label = (o: Offer) => {
    try {
      return b.describe?.(o) ?? `${o.amount} of ${o.asset} on ${o.network}`;
    } catch {
      return `${o.amount} of ${o.asset} on ${o.network}`;
    }
  };
  const pick = (accepts: Offer[]) => {
    const ranked = accepts.map((o) => ({ o, at: order.indexOf(offerKey(o)) })).filter((r) => r.at >= 0).sort((x, y) => x.at - y.at);
    return (ranked[0]?.o ?? accepts[0]) as never;
  };
  const client = new x402Client((_version, accepts) => pick(accepts as Offer[]));
  // With no networks the library would register every EVM network, so none is registered instead.
  if (b.networks.length > 0) {
    // A seller's maxTimeoutSeconds is the longest authorization it takes; a shorter one is valid too. Every one is
    // signed for at most MAX_AUTHORIZATION_SECONDS, and the payment still names the seller's own terms as accepted.
    const windowed = (account: LocalAccount) => {
      const exact = new ExactEvmScheme(strictSigner(account, b.book, () => entry, b.domainOf, b.now) as never);
      return Object.assign(Object.create(exact) as ExactEvmScheme, {
        createPaymentPayload: (version: number, requirements: Offer, context?: unknown) => exact.createPaymentPayload(version as never, { ...requirements, maxTimeoutSeconds: Math.min(requirements.maxTimeoutSeconds, MAX_AUTHORIZATION_SECONDS) } as never, context as never),
      });
    };
    for (const network of b.networks) client.register(network as never, windowed(signerOn(Number(network.split(":")[1]))));
  }
  client.setSpendControls(false);
  client.registerPolicy((version, accepts) =>
    accepts.filter((offer) => {
      const why = version !== 2 ? "x402 version 1 is not accepted" : b.refusal(offer as Offer);
      if (why) passed.push(`${label(offer as Offer)}: ${why}`);
      return why === null;
    }),
  );
  client.onBeforePaymentCreation(async ({ selectedRequirements: r }) => {
    try {
      if (entry) throw new PaymentError("one_payment", "A request pays at most once.");
      const why = b.refusal(r as Offer);
      if (why) throw new PaymentError("offer_refused", `The seller's offer cannot be paid: ${why}.`);
      entry = b.authorize(r as Offer);
      taken = r as Offer;
    } catch (error) {
      refused = (error as Error).message;
      return { abort: true as const, reason: refused };
    }
  });
  client.onAfterPaymentCreation(async ({ paymentPayload }) => {
    const auth = (paymentPayload.payload as { authorization?: { nonce: Hash; validBefore: string } }).authorization;
    const paying = entry as Authorized | null;
    if (paying && auth) b.book.sent(paying.seq, { authorization: { nonce: auth.nonce, validBefore: Number(auth.validBefore) } });
  });
  client.onPaymentCreationFailure(async ({ error }) => {
    unsigned = (error as Error).message.slice(0, 300);
    const paying = entry as Authorized | null;
    if (paying && b.book.status(paying.seq).status === "pending") b.book.fail(paying.seq, "the payment could not be signed");
    return undefined;
  });

  const unreadable = { detail: "The chain could not be read just now, so it counts against the caps until it can be." };
  const resolved = (paying: Authorized) => {
    const reads = b.reads(paying.chainId);
    return reads ? resolve(reads, b.book, paying, signerOn(paying.chainId).address).catch(() => unreadable) : Promise.resolve(unreadable);
  };

  let res: Response;
  try {
    res = await wrapFetchWithPayment(watched, client)(url, { ...init, redirect: "manual" });
  } catch (error) {
    const paying = entry as Authorized | null;
    if (paying && b.book.status(paying.seq).status === "sent") {
      if (!(error instanceof NetError && UNSENT.includes(error.code))) {
        const outcome = await resolved(paying);
        throw new PaymentError("payment_unknown", `The payment was signed and the request then failed (${(error as Error).message.slice(0, 160)}). ${outcome.detail}`);
      }
      b.book.fail(paying.seq, `the paid request was never sent: ${(error as Error).message.slice(0, 160)}`);
      throw new PaymentError((error as NetError).code, `${(error as Error).message} The signed payment was never sent, so nothing was paid.`);
    }
    if (refused) return { res: null, entry: null, refused, detail: null, offers: (offered as Offer[] | null) ?? [], answer };
    if (unsigned) return { res: null, entry: null, refused: `${sentence(unsigned)}. Nothing was paid.`, detail: null, offers: (offered as Offer[] | null) ?? [], answer, unsigned };
    const seen = offered as Offer[] | null;
    const reasons = seen ? seen.map((o) => `${label(o)}: ${b.refusal(o) ?? "payable, but the payment could not be signed"}`) : passed;
    if (reasons.length) return { res: null, entry: null, refused: `None of the seller's offers can be paid: ${reasons.join("; ")}.`, detail: null, offers: (offered as Offer[] | null) ?? [], answer };
    if (error instanceof NetError) throw new PaymentError(error.code, `${error.message} Nothing was paid.`);
    throw error;
  }

  const paying = entry as Authorized | null;
  if (!paying) return { res, entry: null, refused, detail: null, offers: (offered as Offer[] | null) ?? [] };
  const header = res.headers.get("PAYMENT-RESPONSE") ?? res.headers.get("X-PAYMENT-RESPONSE");
  let settled: Settlement | null = null;
  try {
    settled = header ? (decodePaymentResponseHeader(header) as unknown as Settlement) : null;
  } catch {
    settled = null;
  }
  const hash = settled?.transaction && /^0x[0-9a-fA-F]{64}$/.test(settled.transaction) ? (settled.transaction as Hash) : null;
  // A seller's report that the payment settled on a network other than the one it was signed for is ignored.
  const sameNetwork = !settled?.network || settled.network === `eip155:${paying.chainId}`;
  // Only the chain settles a payment; the transaction the seller names is where it is read first. Until then the
  // signed authorization is usable until it expires, so it stays spent.
  const sent = b.book.status(paying.seq).sent;
  if (hash && sameNetwork && sent && "authorization" in sent && !sent.tx) b.book.sent(paying.seq, { authorization: sent.authorization, tx: hash });
  const outcome = await resolved(paying);
  const took = { taken: taken as Offer | null, required, answer: answer as Response | null, reason: settled && !settled.success && settled.errorReason && settled.errorReason !== "settlement_pending" ? String(settled.errorReason).slice(0, 120) : null };
  if (b.book.status(paying.seq).status === "settled") return { res, entry: paying, refused, detail: "Settled.", offers: (offered as Offer[] | null) ?? [], ...took };
  const detail = settled?.success ? `The seller reports it settled, and the chain does not show it yet. ${outcome.detail}` : settled?.errorReason === "settlement_pending" ? `The seller is still settling. ${outcome.detail}` : settled ? `The seller reports the payment failed (${String(settled.errorReason ?? "no reason").slice(0, 80)}). ${outcome.detail}` : `The seller did not say whether it settled. ${outcome.detail}`;
  return { res, entry: paying, refused, detail, offers: (offered as Offer[] | null) ?? [], ...took };
}
