import { BaseError, InsufficientFundsError, createPublicClient, createWalletClient, defineChain, domainSeparator, fallback, http, keccak256, parseAbi, parseTransaction, RpcRequestError, TransactionNotFoundError, TransactionReceiptNotFoundError, type Account, type Address, type Chain, type Client, type Hash, type Hex, type LocalAccount, type NonceManager, type PublicClient, type TransactionReceipt, type TransactionSerializable, type Transport, type WalletClient } from "viem";
import { getTransaction, getTransactionCount, getTransactionReceipt, sendRawTransaction } from "viem/actions";
import { DEEDS, RPC_URLS, USDG } from "@shippedcalls/sdk";
import { chainRegistry, domainOf, ROBINHOOD, specOf, type ChainSpec, type Registry } from "./chains.ts";

export const CHAIN_ID = ROBINHOOD;
export const IDENTITY_REGISTRY: Address = "0x8004A169FB4a3325136EB29fA0ceB6D2e539a432";
export { DEEDS, USDG };

/** USDG is a diamond, so `eip712Domain()` reverts; these values were matched against its `DOMAIN_SEPARATOR()`. */
export const USDG_DOMAIN = { name: "Global Dollar", version: "1" } as const;
/** Blocks per log query: RPC providers cap the range of one eth_getLogs. */
export const LOG_SPAN = 9_000n;

export const caip10 = (address: Address, chainId = CHAIN_ID) => `eip155:${chainId}:${address}`;

export function chainOf(chainId: number, urls: readonly string[], registry: Registry = chainRegistry({})): Chain {
  const spec = specOf(registry, chainId);
  return defineChain({
    id: chainId,
    name: spec?.name ?? `chain ${chainId}`,
    nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
    rpcUrls: { default: { http: [...urls] } },
    ...(spec?.explorer ? { blockExplorers: { default: { name: spec.name, url: spec.explorer } } } : {}),
  });
}

export function rpcUrls(value: string | undefined): string[] {
  if (!value) return [...RPC_URLS];
  return value.split(",").map((url) => url.trim()).filter(Boolean);
}

function transportOf(urls: readonly string[]): Transport {
  const transports = urls.map((url) => http(url, { timeout: 15_000 }));
  return watched(transports.length === 1 ? transports[0]! : fallback(transports, { retryCount: 0 }));
}

/**
 * Reads for a pass that must not wait on one endpoint: each is given up on after `timeout` milliseconds and asked of
 * the next one, where the desk's other reads give an endpoint 15 seconds.
 */
export const quickReads = (chains: Pick<Chains, "urls" | "chain">, timeout = 2_500) =>
  createPublicClient({ chain: chains.chain, transport: fallback(chains.urls.map((url) => http(url, { timeout, retryCount: 0 })), { retryCount: 0 }) }) as PublicClient;

/** One chain's clients. */
export interface Network {
  /** Null for a home chain the registry does not describe, such as a local test chain. */
  spec: ChainSpec | null;
  chain: Chain;
  urls: string[];
  reads: PublicClient;
  /** A wallet client for `account`, whose sends go through the account's send queue. */
  writer: (account: Account) => WalletClient;
}

/**
 * The home chain's clients, where identities, the Engagement Registry, Shipped jobs and the desk's till live, plus
 * every other chain agents pay on under `networks`. Objects built by hand may leave `networks` out: they then reach
 * the home chain only.
 */
export interface Chains {
  chain: Chain;
  urls: string[];
  reads: PublicClient;
  /** A wallet client for `account`, whose sends go through the account's send queue. */
  writer: (account: Account) => WalletClient;
  /** Every connected chain by id, the home chain included. */
  networks?: ReadonlyMap<number, Network>;
  registry?: Registry;
}

/** The reads client `connect` made for a home chain, and the set it belongs to, so a payment on Base is read on Base. */
const siblings = new WeakMap<PublicClient, Chains>();
/** The settings `connect` was given, by each reads client it made: `confirm` waits as they say. */
const settingsOf = new WeakMap<PublicClient, NodeJS.ProcessEnv>();

function network(spec: ChainSpec | null, chainId: number, urls: string[], registry: Registry, env: NodeJS.ProcessEnv): Network {
  const chain = chainOf(chainId, urls, registry);
  const transport = transportOf(urls);
  const reads = createPublicClient({ chain, transport }) as PublicClient;
  settingsOf.set(reads, env);
  return {
    spec,
    chain,
    urls,
    reads,
    writer: (account) => createWalletClient({ account: account.type === "local" ? queued(account) : account, chain, transport }),
  };
}

/**
 * Clients for the home chain (`chainId`, endpoints from `rpc`) and for every other chain the registry lets agents pay
 * on that has an endpoint. The home chain's fields sit at the top, as callers that know one chain expect.
 */
export function connect({ chainId = CHAIN_ID, rpc, env = process.env }: { chainId?: number; rpc?: string; env?: NodeJS.ProcessEnv }): Chains {
  const registry = chainRegistry(env);
  const homeSpec = specOf(registry, chainId) ?? null;
  const home = network(homeSpec, chainId, rpc ? rpcUrls(rpc) : homeSpec?.rpc.length ? [...homeSpec.rpc] : rpcUrls(undefined), registry, env);
  const networks = new Map<number, Network>([[chainId, home]]);
  for (const id of registry.pay) {
    const spec = specOf(registry, id)!;
    if (id === chainId || spec.rpc.length === 0) continue;
    networks.set(id, network(spec, id, [...spec.rpc], registry, env));
  }
  const chains: Chains = { chain: home.chain, urls: home.urls, reads: home.reads, writer: home.writer, networks, registry };
  siblings.set(home.reads, chains);
  return chains;
}

/**
 * The clients for `chainId`, from a `Chains` or from a reads client: a reads client made by `connect` reaches every
 * chain connected with it, any other only its own chain. Null when the chain is not connected.
 */
export function on(source: Chains | PublicClient, chainId: number): (Pick<Network, "reads"> & Partial<Network>) | null {
  const chains = "writer" in source ? source : siblings.get(source);
  if (chains) return chains.networks?.get(chainId) ?? (chains.chain.id === chainId ? { reads: chains.reads, writer: chains.writer, chain: chains.chain } : null);
  const reads = source as PublicClient;
  return reads.chain?.id === chainId ? { reads } : null;
}

/** The set a reads client of `connect` belongs to, or null for a client built by hand. */
export const chainsOf = (reads: PublicClient): Chains | null => siblings.get(reads) ?? null;

const domainAbi = parseAbi(["function DOMAIN_SEPARATOR() view returns (bytes32)"]);

/**
 * Compares the domain the registry pins for every EIP-3009 token on a connected chain with the token's own
 * `DOMAIN_SEPARATOR()`. Returns one line per token that does not match or could not be read; boot refuses on any.
 */
export async function verifyDomains(chains: Chains): Promise<string[]> {
  const registry = chains.registry ?? chainRegistry();
  const problems: string[] = [];
  for (const [id, net] of chains.networks ?? new Map([[chains.chain.id, { reads: chains.reads }]])) {
    const spec = specOf(registry, id);
    for (const asset of spec?.assets ?? []) {
      const domain = domainOf(registry, id, asset.address);
      if (!domain) continue;
      const expected = domainSeparator({ domain: { ...domain, chainId: id, verifyingContract: asset.address } });
      try {
        const actual = await net.reads.readContract({ address: asset.address, abi: domainAbi, functionName: "DOMAIN_SEPARATOR" });
        if (actual.toLowerCase() !== expected.toLowerCase()) problems.push(`${asset.symbol} on ${spec!.name} does not sign under the ${domain.name} version ${domain.version} domain.`);
      } catch (error) {
        problems.push(`${asset.symbol} on ${spec!.name}: its domain could not be read (${(error as Error).message.slice(0, 120)}).`);
      }
    }
  }
  return problems;
}

/** How long a send may take: env `SA_RECEIPT_TIMEOUT_MS` (default three minutes) and `SA_TX_STUCK_MS` (45 s). */
export function sendSettings(env: NodeJS.ProcessEnv = process.env) {
  const ms = (key: string, fallback: number) => {
    const value = Number(env[key] ?? fallback);
    if (!Number.isInteger(value) || value <= 0) throw new Error(`${key} is a whole number of milliseconds.`);
    return value;
  };
  return { timeout: ms("SA_RECEIPT_TIMEOUT_MS", 180_000), stuckAfter: ms("SA_TX_STUCK_MS", 45_000) };
}

export type SendCode = "rejected" | "reverted" | "replaced" | "unknown";

/**
 * Why a send did not end in a successful receipt. `rejected`: the node refused it, nothing was sent. `reverted`: it
 * was mined and failed. `replaced`: another transaction from the wallet took its nonce, so it will never land.
 * `unknown`: it was sent and no receipt came in time; it may still land, so it must not be sent again blindly.
 */
export class SendError extends Error {
  readonly code: SendCode;
  readonly hash: Hash | null;
  constructor(code: SendCode, hash: Hash | null, message: string) {
    super(message);
    this.code = code;
    this.hash = hash;
  }
}

interface Slot {
  nonce: number;
  state: "reserved" | "signed" | "sent";
  at: number;
}

interface Signed {
  account: LocalAccount;
  chainId: number;
  nonce: number;
  raw: Hex;
}

export interface SignedSend {
  hash: Hash;
  chainId: number;
  wallet: Address;
  nonce: number;
}

export interface PreparedSend {
  request: TransactionSerializable;
  commit(send: SignedSend, book: () => void): void;
}

/**
 * Where the gas of every transaction this process signs is booked: each version as it is signed, a repriced version
 * against the one it replaces, and the receipt of the one that landed.
 */
export interface Meter {
  prepare?(wallet: Address, request: TransactionSerializable): Promise<TransactionSerializable | PreparedSend>;
  signed(send: SignedSend): void;
  repriced(chainId: number, next: Hash, replaced: Hash): void;
  landed(chainId: number, receipt: TransactionReceipt): void;
}

let meter: Meter | null = null;

/** The process's meter. The desk sets one at boot; without it nothing is booked. */
export function meterSends(next: Meter | null) {
  meter = next;
}

interface Lane {
  address: Address;
  chainId: number;
  next: number;
  slots: Map<number, Slot>;
  turn: Promise<unknown>;
  waiters: Set<() => void>;
}

/** How long the queue waits for a nonce it handed out to be signed and seen by the node before giving it back. */
const SLOT_TIMEOUT = 120_000;
/** A sent transaction the node has not shown for this long is taken as dropped, and its nonce is reused. */
const GONE_AFTER = 60_000;
const KEEP_SIGNED = 3_600_000;

const lanes = new Map<string, Lane>();
const signed = new Map<Hash, Signed & { at: number }>();
const wrapped = new WeakSet<LocalAccount>();

function laneOf(address: Address, chainId: number): Lane {
  const key = `${address.toLowerCase()}.${chainId}`;
  let lane = lanes.get(key);
  if (!lane) {
    lane = { address, chainId, next: 0, slots: new Map(), turn: Promise.resolve(), waiters: new Set() };
    lanes.set(key, lane);
  }
  return lane;
}

function wake(lane: Lane) {
  for (const resolve of lane.waiters) resolve();
  lane.waiters.clear();
}

const pause = (lane: Lane, ms: number) =>
  new Promise<void>((resolve) => {
    const timer = setTimeout(done, ms);
    function done() {
      clearTimeout(timer);
      lane.waiters.delete(done);
      resolve();
    }
    lane.waiters.add(done);
  });

/**
 * Waits until no nonce this lane handed out is still between being reserved and reaching the node. That is what
 * keeps nonces gap-free: if a send fails before the node has it, its nonce is given to the next send instead of
 * leaving every later transaction waiting behind a hole.
 */
async function drain(lane: Lane, client: Client) {
  const poll = Math.min(client.pollingInterval, 250);
  for (;;) {
    const open = [...lane.slots.values()].filter((s) => s.state !== "sent");
    if (open.length === 0) return;
    const pending = await getTransactionCount(client, { address: lane.address, blockTag: "pending" }).catch(() => null);
    for (const slot of open) {
      if (pending !== null && pending > slot.nonce && slot.state === "signed") markSent(slot);
      else if (Date.now() - slot.at > SLOT_TIMEOUT) lane.slots.delete(slot.nonce);
    }
    if ([...lane.slots.values()].every((s) => s.state === "sent")) return;
    await pause(lane, poll);
  }
}

async function consume(lane: Lane, client: Client): Promise<number> {
  await drain(lane, client);
  const [mined, pending] = await Promise.all([
    getTransactionCount(client, { address: lane.address, blockTag: "latest" }),
    getTransactionCount(client, { address: lane.address, blockTag: "pending" }),
  ]);
  for (const slot of lane.slots.values()) {
    if (slot.nonce < mined) lane.slots.delete(slot.nonce);
    // A sent transaction the node no longer has leaves its nonce free. Whoever sent it was told its outcome is
    // unknown, and filling the nonce is what makes sure it cannot land late. Nodes that report pending as latest show
    // a fresh send only once it is mined, hence the grace period.
    else if (slot.state === "sent" && slot.nonce >= pending && Date.now() - slot.at > GONE_AFTER) lane.slots.delete(slot.nonce);
  }
  let nonce = Math.max(pending, lane.next);
  for (let n = pending; n < nonce; n++) {
    if (!lane.slots.has(n)) {
      nonce = n;
      break;
    }
  }
  lane.slots.set(nonce, { nonce, state: "reserved", at: Date.now() });
  lane.next = Math.max(lane.next, nonce + 1);
  return nonce;
}

/**
 * One queue per address and chain, shared by every account object and every client that signs for that address:
 * the desk's request handlers, the x402 facilitator, the loops, the worker and the Shipped SDK. Nonces are handed out
 * one at a time, and the next one only after the last send reached the node or failed (viem calls `reset` then).
 */
export const sends: NonceManager = {
  consume({ address, chainId, client }) {
    const lane = laneOf(address, chainId);
    const run = lane.turn.then(() => consume(lane, client));
    lane.turn = run.catch(() => {});
    return run;
  },
  increment({ address, chainId }) {
    laneOf(address, chainId).next++;
  },
  async get({ address, chainId, client }) {
    const lane = laneOf(address, chainId);
    const pending = await getTransactionCount(client, { address, blockTag: "pending" });
    return Math.max(pending, lane.next);
  },
  reset({ address, chainId, nonce }) {
    const lane = laneOf(address, chainId);
    if (nonce === undefined) return;
    const slot = lane.slots.get(nonce);
    // A failed send may still have reached the node (a timeout after it was accepted); the next consume checks.
    if (slot && slot.state !== "sent") lane.slots.delete(nonce);
    if (nonce === lane.next - 1 && !lane.slots.has(nonce)) lane.next = nonce;
    wake(lane);
  },
};

function markSent(slot: Slot) {
  if (slot.state === "sent") return;
  slot.state = "sent";
  slot.at = Date.now();
}

function record(account: LocalAccount, { chainId, nonce, hash }: SignedSend, raw: Hex) {
  const lane = laneOf(account.address, chainId);
  const slot = lane.slots.get(nonce);
  if (slot?.state === "reserved") slot.state = "signed";
  const now = Date.now();
  for (const [key, value] of signed) if (now - value.at > KEEP_SIGNED) signed.delete(key);
  signed.set(hash, { account, chainId, nonce, raw, at: now });
  wake(lane);
}

/** A send the node accepted: its slot no longer holds the queue up. */
function accepted(hash: Hash) {
  const known = signed.get(hash);
  if (!known) return;
  const lane = laneOf(known.account.address, known.chainId);
  const slot = lane.slots.get(known.nonce);
  if (slot) markSent(slot);
  wake(lane);
}

/** What a transaction does, apart from its fees: the recipient or token, the value and the call. */
const contentOf = (raw: Hex) => {
  const tx = parseTransaction(raw);
  return `${tx.to?.toLowerCase() ?? "create"}:${tx.value ?? 0n}:${tx.data ?? "0x"}`;
};

/**
 * Every version this process signed of the same transaction as `known`: the same nonce and account, and the same
 * recipient, value and call, so a repriced copy that landed is found. Another transaction that later took the nonce,
 * once the node had dropped `known`, is not one of them.
 */
const versionsOf = (known: Signed) => {
  const content = contentOf(known.raw);
  return [...signed].filter(([, s]) => s.chainId === known.chainId && s.nonce === known.nonce && s.account.address === known.account.address && contentOf(s.raw) === content).map(([hash]) => hash);
};

/**
 * Puts a local account on its address's send queue, in place, so every holder of the object (a Shipped SDK client
 * made earlier, a wallet client) sends through it. Safe to call more than once.
 */
export function queued<A extends LocalAccount>(account: A): A {
  if (wrapped.has(account)) return account;
  const sign = account.signTransaction;
  account.signTransaction = (async (transaction: TransactionSerializable, options?: never) => {
    const current = meter;
    const prepared = current?.prepare ? await current.prepare(account.address, transaction) : transaction;
    const { chainId, nonce } = transaction;
    const plan = "commit" in prepared ? prepared : undefined;
    if (plan && (chainId === undefined || nonce === undefined || plan.request.chainId !== chainId || plan.request.nonce !== nonce)) {
      throw new Error("The prepared send changed its chain or nonce.");
    }
    const raw = await sign((plan?.request ?? prepared) as never, options);
    if (chainId !== undefined && nonce !== undefined) {
      const send = { hash: keccak256(raw), chainId, wallet: account.address, nonce };
      const book = () => current?.signed(send);
      if (plan) plan.commit(send, book);
      else book();
      record(account, send, raw);
    }
    return raw;
  }) as A["signTransaction"];
  account.nonceManager = sends;
  wrapped.add(account);
  return account;
}

/** Lets the queue know as soon as a client of ours had a raw transaction accepted, instead of polling for it. */
function watched(transport: Transport): Transport {
  return (options) => {
    const inner = transport(options);
    return {
      ...inner,
      async request(args: { method: string; params?: unknown }, opts?: unknown) {
        const result = await (inner.request as (a: unknown, o?: unknown) => Promise<unknown>)(args, opts);
        if (args.method === "eth_sendRawTransaction" && typeof result === "string") accepted(result as Hash);
        return result;
      },
    } as ReturnType<Transport>;
  };
}

const isNotFound = (error: unknown) => error instanceof TransactionReceiptNotFoundError;

/** The JSON-RPC codes nodes refuse a transaction with: invalid input (geth), transaction rejected, invalid params. */
const REFUSALS = new Set([-32000, -32003, -32602]);
/** Answers that are errors in form only: the node already holds the transaction. */
const HELD = /already known|already imported|known transaction/i;

/**
 * Whether the node itself answered the broadcast with a refusal. A timeout, a dropped connection or a gateway's error
 * page is no answer: the transaction may have been accepted before it came.
 */
function refused(error: unknown): boolean {
  const answer = error instanceof BaseError ? (error.walk((e) => e instanceof RpcRequestError) as RpcRequestError | null) : null;
  return answer !== null && answer.status === undefined && REFUSALS.has(answer.code) && !HELD.test(answer.details);
}

/**
 * The gas limit a send goes out with for its estimate, and so what a wallet has to hold gas for. An estimate is exact for
 * the block it was made on, and a write can cost more in the block it lands in: storing block.timestamp over an equal
 * value is cheap when estimated and full price a second later. A quarter over it, as Shipped's SDK sends.
 */
export const sendGas = (estimate: bigint) => (estimate * 5n) / 4n;

/**
 * Prepares, signs and broadcasts one transaction from `account` through its queue. `onSigned` runs with the hash
 * before the broadcast, so a crash mid-broadcast still leaves a record to check. Throws `SendError("rejected")` only
 * when the node refused it and then said it does not have it; any other failed broadcast is `unknown`.
 */
export async function submit(writes: WalletClient, account: LocalAccount, tx: { to: Address; data?: Hex; value?: bigint; gas?: bigint; type?: "legacy"; gasPrice?: bigint }, onSigned?: (hash: Hash, nonce: number) => void): Promise<Hash> {
  queued(account);
  const chain = writes.chain;
  if (!chain) throw new Error("The wallet client has no chain.");
  // The nonce is taken after fees and gas: a call that would revert fails here, before it holds up the queue.
  const prepared = (await writes.prepareTransactionRequest({ account, chain, ...tx, parameters: ["fees", "gas", "type", "chainId"] } as never)) as { gas: bigint };
  const request = tx.gas === undefined ? { ...prepared, gas: sendGas(prepared.gas) } : prepared;
  const nonce = await sends.consume({ address: account.address, chainId: chain.id, client: writes });
  let raw: Hex;
  try {
    raw = await account.signTransaction({ ...(request as object), nonce, chainId: chain.id } as never);
  } catch (error) {
    sends.reset({ address: account.address, chainId: chain.id, nonce });
    throw error;
  }
  const hash = keccak256(raw);
  onSigned?.(hash, nonce);
  try {
    await sendRawTransaction(writes, { serializedTransaction: raw });
  } catch (error) {
    const known = await getTransaction(writes, { hash }).catch((lookup) => (lookup instanceof TransactionNotFoundError ? null : undefined));
    if (known) {
      accepted(hash);
      return hash;
    }
    if (known === null && refused(error)) {
      sends.reset({ address: account.address, chainId: chain.id, nonce });
      throw new SendError("rejected", hash, `The node refused the transaction: ${nodeReason(error)}`);
    }
    // The nonce stays taken: the queue gives it back only once the node has not shown the transaction for a while.
    throw new SendError("unknown", hash, `Transaction ${hash} was broadcast, and whether the node took it is not known (${shortMessage(error)}). It may still land: check it before sending again.`);
  }
  accepted(hash);
  return hash;
}

const shortMessage = (error: unknown) => ((error as { shortMessage?: string }).shortMessage ?? (error as Error).message ?? String(error)).slice(0, 200);

/** The node's own words for an error, such as "insufficient funds for gas * price + value", or else its summary. */
const nodeReason = (error: unknown) => {
  const answer = error instanceof BaseError ? (error.walk((e) => e instanceof RpcRequestError) as RpcRequestError | null) : null;
  return (answer?.details || shortMessage(error)).slice(0, 200);
};

/** Whether a send failed because the wallet holds too little ETH for its gas and value, when estimated or when broadcast. */
export const shortOfGas = (error: unknown) =>
  Boolean(error instanceof BaseError && error.walk((e) => e instanceof InsufficientFundsError)) || /insufficient funds/i.test(error instanceof SendError ? error.message : nodeReason(error));

/** The same transaction at the same nonce for a quarter more in fees: the node replaces the stuck one with it. */
async function reprice(known: Signed): Promise<Hex> {
  const { r: _r, s: _s, v: _v, yParity: _y, ...tx } = parseTransaction(known.raw) as TransactionSerializable & { r?: Hex; s?: Hex; v?: bigint; yParity?: number };
  return known.account.signTransaction(bumped(tx));
}

function bumped(tx: TransactionSerializable): TransactionSerializable {
  const up = (value: bigint) => (value * 5n) / 4n + 1n;
  return ("maxFeePerGas" in tx && tx.maxFeePerGas !== undefined
    ? { ...tx, maxFeePerGas: up(tx.maxFeePerGas), maxPriorityFeePerGas: up(tx.maxPriorityFeePerGas ?? 0n) }
    : { ...tx, gasPrice: up(("gasPrice" in tx ? tx.gasPrice : undefined) ?? 0n) }) as TransactionSerializable;
}

/**
 * Replaces a transaction that waits unmined with the same transaction at the same nonce for a quarter more in fees, as
 * `confirm` does while a sender still waits on it: from the version this process signed, or, after a restart, from the
 * transaction as the node holds it, signed again with `account`. Returns the new version's hash once the node took it.
 */
export async function replace(reads: PublicClient, account: LocalAccount, hash: Hash): Promise<Hash> {
  const known = signed.get(hash);
  let raw: Hex;
  // A version already mined is never replaced, whether this process signed it or the node holds its only copy.
  const held = await getTransaction(reads, { hash }).catch((error) => (known && error instanceof TransactionNotFoundError ? null : Promise.reject(error)));
  if (held && held.blockNumber !== null) throw new SendError("unknown", hash, `Transaction ${hash} is mined already.`);
  if (known) raw = await reprice(known);
  else {
    const tx = held!;
    if (tx.from.toLowerCase() !== account.address.toLowerCase()) throw new SendError("unknown", hash, `Transaction ${hash} is not from ${account.address}.`);
    const fees = tx.maxFeePerGas !== undefined ? { type: "eip1559" as const, maxFeePerGas: tx.maxFeePerGas, maxPriorityFeePerGas: tx.maxPriorityFeePerGas ?? 0n } : { type: "legacy" as const, gasPrice: tx.gasPrice ?? 0n };
    raw = await account.signTransaction(bumped({ chainId: tx.chainId ?? reads.chain?.id ?? CHAIN_ID, nonce: tx.nonce, to: tx.to, value: tx.value, data: tx.input, gas: tx.gas, ...(tx.accessList?.length ? { accessList: tx.accessList } : {}), ...fees } as TransactionSerializable));
  }
  const next = keccak256(raw);
  meter?.repriced(known?.chainId ?? reads.chain?.id ?? CHAIN_ID, next, hash);
  await sendRawTransaction(reads, { serializedTransaction: raw });
  return next;
}

/**
 * Waits for a transaction's receipt. A transaction the node dropped is broadcast again; one that sits unmined past
 * `stuckAfter` is repriced at the same nonce (at most three times), and `onSigned` runs with each new version's hash
 * before it is broadcast, as it does for `submit`. Returns the receipt of whichever version landed.
 */
export async function confirm(reads: PublicClient, hash: Hash, { timeout, stuckAfter, poll, onSigned }: { timeout?: number; stuckAfter?: number; poll?: number; onSigned?: (hash: Hash, nonce: number) => void } = {}): Promise<TransactionReceipt> {
  const settings = sendSettings(settingsOf.get(reads));
  const limit = timeout ?? settings.timeout;
  const stuck = stuckAfter ?? settings.stuckAfter;
  const every = poll ?? Math.min(reads.pollingInterval, 1_000);
  const hashes = [hash];
  const started = Date.now();
  let nudged = started;
  let bumps = 0;

  const receiptOf = async () => {
    const first = signed.get(hash);
    for (const h of new Set([...hashes, ...(first ? versionsOf(first) : [])])) {
      const receipt = await getTransactionReceipt(reads, { hash: h }).catch((error) => (isNotFound(error) ? null : undefined));
      if (receipt) return receipt;
    }
    return null;
  };

  for (;;) {
    const receipt = await receiptOf();
    if (receipt) {
      meter?.landed(signed.get(receipt.transactionHash)?.chainId ?? reads.chain?.id ?? CHAIN_ID, receipt);
      if (receipt.status !== "success") throw new SendError("reverted", receipt.transactionHash, `Transaction ${receipt.transactionHash} was mined and reverted.`);
      return receipt;
    }
    const known = signed.get(hashes.at(-1)!) ?? signed.get(hash);
    if (known) {
      const mined = await getTransactionCount(reads, { address: known.account.address, blockTag: "latest" }).catch(() => null);
      if (mined !== null && mined > known.nonce) {
        const late = await receiptOf();
        if (late) continue;
        throw new SendError("replaced", hash, `Another transaction from ${known.account.address} took nonce ${known.nonce}, so ${hash} will not land.`);
      }
    }
    if (Date.now() - started >= limit) throw new SendError("unknown", hash, `Transaction ${hash} was sent and no receipt came within ${Math.round(limit / 1000)} s. It may still land: check it before sending again.`);
    if (known && Date.now() - nudged >= stuck) {
      nudged = Date.now();
      const latest = signed.get(hashes.at(-1)!) ?? known;
      const seen = await getTransaction(reads, { hash: hashes.at(-1)! }).catch(() => null);
      // A version the node no longer shows is broadcast again as it is; one it will not take back, as when the base fee
      // has risen past its maximum, is replaced at its nonce for more, as a stuck one is.
      const again = seen ? false : await sendRawTransaction(reads, { serializedTransaction: latest.raw }).then(() => false, () => true);
      // A meter that will not sign more, such as a renewal at its fee cap, leaves the versions already sent to land.
      const raw = (again || (seen && seen.blockNumber === null)) && bumps < 3 ? await reprice(latest).catch(() => null) : null;
      if (raw) {
        const next = keccak256(raw);
        meter?.repriced(latest.chainId, next, hashes.at(-1)!);
        onSigned?.(next, latest.nonce);
        if (await sendRawTransaction(reads, { serializedTransaction: raw }).then(() => true, () => false)) {
          hashes.push(next);
          bumps++;
        }
      }
    }
    await new Promise((resolve) => setTimeout(resolve, every));
  }
}
