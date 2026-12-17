import type { DatabaseSync } from "node:sqlite";
import { BaseError, getAddress, hexToBigInt, hexToBytes, parseAbiItem, zeroAddress, type Address, type Hash, type Hex, type PublicClient } from "viem";
import { z } from "zod";
import { engagementRegistryAbi } from "./abi/engagement-registry.ts";
import { plural } from "./plural.ts";

type AbiItem = (typeof engagementRegistryAbi)[number];
const registryEvents = engagementRegistryAbi.filter((item): item is Extract<AbiItem, { type: "event" }> => item.type === "event");

export type RegistryEventName = (typeof registryEvents)[number]["name"];
/** `Transfer` and `WalletSet` come from the ERC-8004 Identity Registry, for agents the Engagement Registry knows. */
export type EventName = RegistryEventName | "Transfer" | "WalletSet";

export const transferEvent = parseAbiItem("event Transfer(address indexed from, address indexed to, uint256 indexed tokenId)");
/** ERC-8004 emits this with the key `agentWallet` on register, setAgentWallet, unsetAgentWallet and every transfer. */
export const metadataSetEvent = parseAbiItem("event MetadataSet(uint256 indexed agentId, string indexed indexedMetadataKey, string metadataKey, bytes metadataValue)");

const SCHEMA = `
create table if not exists registry_cursor (registry text primary key, next_block integer not null);
create table if not exists registry_events (
  registry text not null, block integer not null, log_index integer not null, tx text not null, at integer not null,
  name text not null, agent_id text not null, args text not null,
  primary key (registry, block, log_index)
);
create index if not exists registry_events_agent on registry_events(registry, agent_id, name);
create table if not exists registry_engagements (
  registry text not null, engagement_id text not null, agent_id text not null, client text not null, provider text not null,
  start_at text not null, end_at text not null, terms_uri text not null, terms_hash text not null, opened_at integer not null,
  ended_by text, ended_at integer,
  primary key (registry, engagement_id)
);
create index if not exists registry_engagements_agent on registry_engagements(registry, agent_id);
create index if not exists registry_engagements_provider on registry_engagements(registry, provider);
create table if not exists registry_blocks (
  registry text not null, block integer not null, hash text not null, at integer not null, events integer not null,
  primary key (registry, block)
);
create table if not exists registry_agents (
  registry text not null, agent_id text not null, provider text, provider_owner text, provider_since integer,
  owner text, wallet text, first_at integer not null, last_at integer not null, last_block integer not null,
  engagements integer not null, clients integer not null, runtime_at integer, runtime_void_at integer,
  transferred_at integer, wallet_changed_at integer,
  primary key (registry, agent_id)
);
create index if not exists registry_agents_recent on registry_agents(registry, last_at desc);
create index if not exists registry_agents_provider on registry_agents(registry, provider, last_at desc);
`;

export interface IndexedEvent {
  name: EventName;
  agentId: string;
  block: number;
  logIndex: number;
  tx: Hash;
  at: number;
  args: Record<string, string>;
}

export interface IndexedEngagement {
  id: bigint;
  agentId: bigint;
  client: Address;
  provider: Address;
  start: bigint;
  /** Zero for an engagement with no end date. */
  end: bigint;
  termsURI: string;
  termsHash: Hash;
  openedAt: number;
  endedBy: Address | null;
  endedAt: number | null;
}

export interface IndexedRuntime {
  provider: Address;
  evidenceType: string;
  measurement: Hash;
  evidenceURI: string;
  evidenceHash: Hash;
  binding: Hash;
  at: number;
  block: number;
}

/** What the index knows about one agent, folded from its events. Reads of the chain say what holds right now. */
export interface IndexedAgent {
  agentId: string;
  /** The provider the registry would name now, as far as the events show: null once unset or after a transfer. */
  provider: Address | null;
  providerSince: number | null;
  /** The owner last seen in a ProviderSet or a transfer. */
  owner: Address | null;
  /** The agent wallet last seen in the Identity Registry's events; null once cleared, undefined if never seen. */
  wallet: Address | null | undefined;
  firstAt: number;
  lastAt: number;
  lastBlock: number;
  engagements: number;
  clients: number;
  runtimeAt: number | null;
  /** When the last runtime record stopped applying (wallet, provider or owner changed), or null while it applies. */
  runtimeVoidAt: number | null;
  transferredAt: number | null;
  walletChangedAt: number | null;
}

export interface Progress {
  cursor: bigint;
  target: bigint;
  head: bigint;
  events: number;
  /** Share of the blocks from the start block to the target that are indexed, 0 to 1. */
  done: number;
}

/** An error's message without the RPC URL viem puts in it, since RPC URLs can carry keys. */
export function reasonOf(error: unknown): string {
  const detail = error instanceof BaseError && error.details && error.details !== error.shortMessage ? `: ${error.details}` : "";
  const message = error instanceof BaseError ? `${detail ? error.shortMessage.replace(/\.$/, "") : error.shortMessage}${detail}` : error instanceof Error ? error.message : String(error);
  return message.replace(/\b(?:https?|wss?):\/\/\S+/g, "[url]");
}

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const min = (a: bigint, b: bigint) => (a < b ? a : b);
const plain = (args: Record<string, unknown>) => Object.fromEntries(Object.entries(args).map(([k, v]) => [k, typeof v === "bigint" ? v.toString() : String(v)]));

const SUGGESTED = /\[\s*(0x[0-9a-f]+)\s*,\s*(0x[0-9a-f]+)\s*\]/i;
const STATED = /(?:range|limit(?:ed)?(?: to)?|max(?:imum)?|up to)\D{0,24}?(\d[\d,_]{1,11})\s*(?:blocks?)?/i;
const THROTTLED = /\b429\b|rate.?limit|too many requests|throttl|over capacity|compute units/i;

/**
 * Walks a block range in chunks sized to what the RPC accepts. A refused range shrinks to the range the error suggests
 * or states, or to half; the size it last failed at becomes a ceiling for a while, so the walk does not keep tripping
 * over a provider's fixed limit. After a run of successes the chunk doubles again. A throttled request waits longer and
 * keeps its size. Every chunk is read whole before `take` sees it, so a failure part-way through leaves no gap.
 */
export function ranges({ chunk = 2_000n, max = 50_000n, retries = 6, backoffMs = 500, sleep = wait }: { chunk?: bigint; max?: bigint; retries?: number; backoffMs?: number; sleep?: (ms: number) => Promise<unknown> } = {}) {
  let span = chunk < 1n ? 1n : chunk;
  let ceiling = max;
  let streak = 0;
  let sinceCeiling = 0;

  function shrink(reason: string, tried: bigint) {
    streak = 0;
    const suggested = reason.match(SUGGESTED);
    const stated = reason.match(STATED);
    let next = suggested ? BigInt(suggested[2]!) - BigInt(suggested[1]!) + 1n : stated ? BigInt(stated[1]!.replace(/[,_]/g, "")) : tried / 2n;
    if (next >= tried) next = tried / 2n;
    span = next < 1n ? 1n : next;
    ceiling = span;
    sinceCeiling = 0;
  }

  async function walk<T>(from: bigint, to: bigint, read: (from: bigint, to: bigint) => Promise<T>, take: (from: bigint, to: bigint, value: T) => boolean | void | Promise<boolean | void>): Promise<bigint> {
    let at = from;
    let failures = 0;
    while (at <= to) {
      const end = min(at + span - 1n, to);
      let value: T;
      try {
        value = await read(at, end);
      } catch (error) {
        const reason = reasonOf(error);
        if (++failures > retries) throw new Error(`Reading blocks ${at} to ${end} failed: ${reason}`);
        const throttled = THROTTLED.test(reason);
        if (!throttled) shrink(reason, end - at + 1n);
        const delay = Math.min(30_000, backoffMs * 2 ** (failures - 1)) * (throttled ? 4 : 1);
        await sleep(delay * (0.8 + Math.random() * 0.4));
        continue;
      }
      failures = 0;
      const more = await take(at, end, value);
      at = end + 1n;
      if (++sinceCeiling >= 100) ceiling = max;
      if (++streak >= 3 && span < ceiling) {
        span = min(span * 2n, ceiling);
        streak = 0;
      }
      if (more === false) break;
    }
    return at;
  }

  return { walk, span: () => span };
}

export type Ranges = ReturnType<typeof ranges>;

type Block = { hash: Hash; at: number };

/** Block hashes and timestamps, eight at a time. Logs on Robinhood Chain can carry a zero timestamp, so these are read. */
async function readBlocks(reads: PublicClient, numbers: Iterable<bigint>): Promise<Map<bigint, Block>> {
  const queue = [...new Set(numbers)];
  const out = new Map<bigint, Block>();
  await Promise.all(
    Array.from({ length: Math.min(8, queue.length) }, async () => {
      for (let n = queue.shift(); n !== undefined; n = queue.shift()) {
        const block = await reads.getBlock({ blockNumber: n });
        if (!block?.hash) throw new Error(`Block ${n} is not available yet.`);
        out.set(n, { hash: block.hash, at: Number(block.timestamp) });
      }
    }),
  );
  return out;
}

const walletOf = (value: Hex): string => {
  const bytes = hexToBytes(value);
  return bytes.length === 20 ? getAddress(value) : "";
};

/**
 * Folds the Engagement Registry's events, and the Identity Registry's transfers and wallet changes for the agents the
 * Engagement Registry knows, into sqlite. Every agent on the registry is indexed, whoever provides it.
 *
 * Each chunk is read whole (logs, then the blocks they are in, whose hashes have to match the logs') and written in
 * one transaction with the cursor, so a crash or an RPC failure part-way resumes where it stopped and never leaves a
 * gap or writes an event twice. The cursor stays `confirmations` behind the head, because a load-balanced RPC can
 * answer `eth_getLogs` from a node behind the one that gave the head. Before each pass the newest stored block hash is
 * compared with the chain; when it no longer matches, everything after the newest block that still matches is
 * dropped and read again.
 *
 * Times are block timestamps. On Robinhood Chain `block.number` inside contracts is the parent chain's, so nothing
 * here relies on it; the registry's own times (`start`, `end`, `setAt`) are timestamps.
 */
export function indexer({
  db,
  reads,
  registry,
  identity: identityAddress,
  fromBlock = 0n,
  chunk = 2_000n,
  maxChunk = 50_000n,
  confirmations = 20n,
  retries = 6,
  backoffMs = 500,
  maxPassMs = 20_000,
  filterIds = 100,
  sleep = wait,
  now = () => Date.now(),
}: {
  db: DatabaseSync;
  reads: PublicClient;
  registry: Address;
  /** The Identity Registry. Read from the Engagement Registry when not given. */
  identity?: Address;
  fromBlock?: bigint;
  chunk?: bigint;
  maxChunk?: bigint;
  confirmations?: bigint;
  retries?: number;
  backoffMs?: number;
  /** A pass stops after this long and the next one resumes from the cursor, so one pass never blocks for long. */
  maxPassMs?: number;
  /** Up to this many known agents, identity logs are filtered by agent id on the RPC; beyond it, locally. */
  filterIds?: number;
  sleep?: (ms: number) => Promise<unknown>;
  now?: () => number;
}) {
  db.exec(SCHEMA);
  const key = getAddress(registry);
  const one = <T>(sql: string, ...args: (string | number | null)[]) => db.prepare(sql).get(...args) as T | undefined;
  const all = <T>(sql: string, ...args: (string | number | null)[]) => db.prepare(sql).all(...args) as T[];
  const run = (sql: string, ...args: (string | number | null)[]) => db.prepare(sql).run(...args);
  const walker = ranges({ chunk, max: maxChunk, retries, backoffMs, sleep });

  const cursor = (): bigint => {
    const row = one<{ next_block: number }>("select next_block from registry_cursor where registry = ?", key);
    return row ? BigInt(row.next_block) : fromBlock;
  };

  async function retry<T>(label: string, fn: () => Promise<T>): Promise<T> {
    for (let attempt = 0; ; attempt++) {
      try {
        return await fn();
      } catch (error) {
        if (attempt >= retries) throw new Error(`${label} failed: ${reasonOf(error)}`);
        await sleep(Math.min(30_000, backoffMs * 2 ** attempt));
      }
    }
  }

  // viem's getBlockNumber answers from a cache that every user of the client shares, for up to its polling interval
  // (4 s on the desk's client), or joins a request already in flight: either can predate a block the caller has seen.
  const head = async () => hexToBigInt(await reads.request({ method: "eth_blockNumber" }));

  let identity: Address | null = identityAddress ? getAddress(identityAddress) : null;
  const identityOf = async () =>
    (identity ??= getAddress(await retry("Reading the Identity Registry's address", () => reads.readContract({ address: key, abi: engagementRegistryAbi, functionName: "getIdentityRegistry" }) as Promise<Address>)));

  const loadKnown = () => new Set(all<{ agent_id: string }>(`select distinct agent_id from registry_events where registry = ? and name not in ('Transfer', 'WalletSet')`, key).map((r) => r.agent_id));
  let known = loadKnown();

  type RegistryLog = Awaited<ReturnType<typeof registryLogs>>[number];
  const registryLogs = (from: bigint, to: bigint) => reads.getLogs({ address: key, events: registryEvents, fromBlock: from, toBlock: to, strict: true });
  type Row = { name: EventName; agentId: string; block: bigint; logIndex: number; tx: Hash; blockHash: Hash; args: Record<string, string> };

  async function identityRows(ids: Set<string>, from: bigint, to: bigint): Promise<Row[]> {
    if (ids.size === 0) return [];
    const address = await identityOf();
    const filter = ids.size <= filterIds ? [...ids].map(BigInt) : undefined;
    const [transfers, wallets] = await Promise.all([
      reads.getLogs({ address, event: transferEvent, args: filter ? { tokenId: filter } : undefined, fromBlock: from, toBlock: to, strict: true }),
      reads.getLogs({ address, event: metadataSetEvent, args: { agentId: filter, indexedMetadataKey: "agentWallet" }, fromBlock: from, toBlock: to, strict: true }),
    ]);
    const rows: Row[] = [];
    for (const log of transfers) {
      const id = log.args.tokenId.toString();
      if (!ids.has(id)) continue;
      rows.push({ name: "Transfer", agentId: id, block: log.blockNumber, logIndex: log.logIndex, tx: log.transactionHash, blockHash: log.blockHash, args: { from: getAddress(log.args.from), to: getAddress(log.args.to), agentId: id } });
    }
    for (const log of wallets) {
      const id = log.args.agentId.toString();
      if (!ids.has(id) || log.args.metadataKey !== "agentWallet") continue;
      rows.push({ name: "WalletSet", agentId: id, block: log.blockNumber, logIndex: log.logIndex, tx: log.transactionHash, blockHash: log.blockHash, args: { agentId: id, wallet: walletOf(log.args.metadataValue) } });
    }
    return rows;
  }

  async function readChunk(from: bigint, to: bigint) {
    const logs = await registryLogs(from, to);
    const rows: Row[] = logs.map((log: RegistryLog) => ({ name: log.eventName, agentId: String((log.args as { agentId: bigint }).agentId), block: log.blockNumber, logIndex: log.logIndex, tx: log.transactionHash, blockHash: log.blockHash, args: plain(log.args as Record<string, unknown>) }));
    const ids = new Set([...known, ...rows.map((r) => r.agentId)]);
    rows.push(...(await identityRows(ids, from, to)));
    rows.sort((a, b) => (a.block === b.block ? a.logIndex - b.logIndex : a.block < b.block ? -1 : 1));
    const blocks = await readBlocks(reads, [...rows.map((r) => r.block), to]);
    for (const row of rows) {
      if (blocks.get(row.block)!.hash !== row.blockHash) throw new Error(`Block ${row.block} changed while it was read.`);
    }
    return { rows, blocks, logs };
  }

  function write(from: bigint, to: bigint, { rows, blocks, logs }: Awaited<ReturnType<typeof readChunk>>) {
    const counts = new Map<bigint, number>();
    for (const row of rows) counts.set(row.block, (counts.get(row.block) ?? 0) + 1);
    db.exec("begin");
    try {
      const touched = new Set<string>();
      let inserted = 0;
      for (const row of rows) {
        const result = run(
          "insert or ignore into registry_events (registry, block, log_index, tx, at, name, agent_id, args) values (?, ?, ?, ?, ?, ?, ?, ?)",
          key, Number(row.block), row.logIndex, row.tx, blocks.get(row.block)!.at, row.name, row.agentId, JSON.stringify(row.args),
        );
        if (Number(result.changes) === 0) continue;
        inserted++;
        touched.add(row.agentId);
      }
      for (const [n, block] of blocks) {
        run(
          "insert into registry_blocks (registry, block, hash, at, events) values (?, ?, ?, ?, ?) on conflict (registry, block) do update set hash = excluded.hash, at = excluded.at, events = registry_blocks.events + excluded.events",
          key, Number(n), block.hash, block.at, counts.get(n) ?? 0,
        );
      }
      // Blocks without events are kept only near the cursor, where a reorg check needs them.
      run("delete from registry_blocks where registry = ? and events = 0 and block < ?", key, Number(to) - 4 * Number(maxChunk));
      run("insert into registry_cursor (registry, next_block) values (?, ?) on conflict (registry) do update set next_block = excluded.next_block", key, Number(to + 1n));
      for (const agentId of touched) rebuild(agentId);
      db.exec("commit");
      for (const log of logs) known.add(String((log.args as { agentId: bigint }).agentId));
      return inserted;
    } catch (error) {
      db.exec("rollback");
      throw error;
    }
  }

  const eventsOf = (agentId: string): IndexedEvent[] =>
    all<Record<string, string | number>>("select * from registry_events where registry = ? and agent_id = ? order by block, log_index", key, agentId).map((row) => ({
      name: row.name as EventName,
      agentId: row.agent_id as string,
      block: row.block as number,
      logIndex: row.log_index as number,
      tx: row.tx as Hash,
      at: row.at as number,
      args: JSON.parse(row.args as string) as Record<string, string>,
    }));

  /**
   * Rebuilds an agent's engagements and summary from its events. The runtime record applies while the provider the
   * registry would name and the agent wallet are the ones it was recorded with, as `runtimeOf` decides on chain.
   */
  function rebuild(agentId: string) {
    const events = eventsOf(agentId);
    run("delete from registry_engagements where registry = ? and agent_id = ?", key, agentId);
    run("delete from registry_agents where registry = ? and agent_id = ?", key, agentId);
    const registryOnly = events.filter((e) => e.name !== "Transfer" && e.name !== "WalletSet");
    if (registryOnly.length === 0) return;

    let provider: string | null = null;
    let providerOwner: string | null = null;
    let since: number | null = null;
    let owner: string | null = null;
    let wallet: string | null | undefined = undefined;
    // The wallet the record was set with, when the events show it, or whether any wallet was set after it.
    let runtime: { at: number; provider: string; wallet: string | null | undefined; moved: boolean } | null = null;
    let voidAt: number | null = null;
    let transferredAt: number | null = null;
    let walletChangedAt: number | null = null;
    const clients = new Set<string>();
    let engagements = 0;
    const current = () => (provider !== null && (owner === null || owner === providerOwner) ? provider : null);

    for (const e of events) {
      const a = e.args;
      if (e.name === "ProviderSet") {
        provider = getAddress(a.provider!);
        providerOwner = getAddress(a.owner!);
        owner = providerOwner;
        since = e.at;
      } else if (e.name === "ProviderUnset") {
        provider = null;
        providerOwner = null;
        since = e.at;
      } else if (e.name === "EngagementOpened") {
        engagements++;
        clients.add(getAddress(a.client!));
        run(
          "insert or ignore into registry_engagements (registry, engagement_id, agent_id, client, provider, start_at, end_at, terms_uri, terms_hash, opened_at, ended_by, ended_at) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, null, null)",
          key, a.engagementId!, agentId, getAddress(a.client!), getAddress(a.provider!), a.start!, a.end!, a.termsURI!, a.termsHash!, e.at,
        );
      } else if (e.name === "EngagementEnded") {
        run("update registry_engagements set end_at = ?, ended_by = ?, ended_at = ? where registry = ? and engagement_id = ?", a.end!, getAddress(a.endedBy!), e.at, key, a.engagementId!);
      } else if (e.name === "RuntimeSet") {
        runtime = { at: e.at, provider: getAddress(a.provider!), wallet, moved: false };
      } else if (e.name === "Transfer") {
        if (a.from === zeroAddress) continue;
        owner = a.to === zeroAddress ? null : getAddress(a.to!);
        transferredAt = e.at;
      } else if (e.name === "WalletSet") {
        const next = a.wallet ? getAddress(a.wallet) : null;
        if (wallet !== undefined && next !== wallet) walletChangedAt = e.at;
        wallet = next;
        if (runtime) runtime.moved = true;
      }
      if (!runtime) continue;
      const applies = current() === runtime.provider && (runtime.wallet === undefined ? !runtime.moved : wallet === runtime.wallet);
      voidAt = applies ? null : (voidAt ?? e.at);
    }

    const first = registryOnly[0]!;
    const last = events.at(-1)!;
    run(
      "insert into registry_agents (registry, agent_id, provider, provider_owner, provider_since, owner, wallet, first_at, last_at, last_block, engagements, clients, runtime_at, runtime_void_at, transferred_at, wallet_changed_at) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      key, agentId, current(), providerOwner, since, owner, wallet === undefined ? "?" : (wallet ?? ""), first.at, last.at, last.block, engagements, clients.size, runtime?.at ?? null, runtime ? voidAt : null, transferredAt, walletChangedAt,
    );
  }

  /** Drops everything after `keep` and moves the cursor back to the block after it. */
  function rewind(keep: bigint) {
    db.exec("begin");
    try {
      const touched = all<{ agent_id: string }>("select distinct agent_id from registry_events where registry = ? and block > ?", key, Number(keep)).map((r) => r.agent_id);
      run("delete from registry_events where registry = ? and block > ?", key, Number(keep));
      run("delete from registry_blocks where registry = ? and block > ?", key, Number(keep));
      const next = keep + 1n < fromBlock ? fromBlock : keep + 1n;
      run("insert into registry_cursor (registry, next_block) values (?, ?) on conflict (registry) do update set next_block = excluded.next_block", key, Number(next));
      for (const agentId of touched) rebuild(agentId);
      db.exec("commit");
    } catch (error) {
      db.exec("rollback");
      throw error;
    }
    known = loadKnown();
    state.rewinds++;
  }

  /** Compares the newest stored block with the chain, and rewinds past a block that is no longer there. */
  async function checkReorg() {
    const stored = all<{ block: number; hash: string }>("select block, hash from registry_blocks where registry = ? order by block desc limit 64", key);
    for (const [i, row] of stored.entries()) {
      const block = await retry(`Reading block ${row.block}`, () => reads.getBlock({ blockNumber: BigInt(row.block) }));
      if (block.hash === row.hash) {
        if (i > 0) rewind(BigInt(row.block));
        return;
      }
    }
    if (stored.length) rewind(fromBlock - 1n);
  }

  const state = { head: null as bigint | null, target: null as bigint | null, lastPassAt: null as number | null, lastError: null as string | null, rewinds: 0, events: 0 };

  async function pass({ onProgress }: { onProgress?: (progress: Progress) => void } = {}) {
    const started = now();
    const latest = await retry("Reading the head block", head);
    state.head = latest;
    await checkReorg();
    const target = latest - confirmations;
    state.target = target;
    let events = 0;
    const start = cursor();
    const span = target - fromBlock + 1n;
    const next = await walker.walk(start, target, readChunk, (from, to, chunkData) => {
      const written = write(from, to, chunkData);
      events += written;
      state.events += written;
      onProgress?.({ cursor: to + 1n, target, head: latest, events, done: span > 0n ? Number(to + 1n - fromBlock) / Number(span) : 1 });
      return now() - started < maxPassMs;
    });
    return { next: next > start ? next : start, events, done: next > target, head: latest };
  }

  let running: Promise<{ next: bigint; events: number; done: boolean; head: bigint }> | null = null;

  const engagementOf = (row: Record<string, string | number | null>): IndexedEngagement => ({
    id: BigInt(row.engagement_id as string),
    agentId: BigInt(row.agent_id as string),
    client: row.client as Address,
    provider: row.provider as Address,
    start: BigInt(row.start_at as string),
    end: BigInt(row.end_at as string),
    termsURI: row.terms_uri as string,
    termsHash: row.terms_hash as Hash,
    openedAt: row.opened_at as number,
    endedBy: (row.ended_by as Address | null) ?? null,
    endedAt: (row.ended_at as number | null) ?? null,
  });

  const agentOf = (row: Record<string, string | number | null>): IndexedAgent => ({
    agentId: row.agent_id as string,
    provider: (row.provider as Address | null) ?? null,
    providerSince: (row.provider_since as number | null) ?? null,
    owner: (row.owner as Address | null) ?? null,
    wallet: row.wallet === "?" ? undefined : row.wallet ? (row.wallet as Address) : null,
    firstAt: row.first_at as number,
    lastAt: row.last_at as number,
    lastBlock: row.last_block as number,
    engagements: row.engagements as number,
    clients: row.clients as number,
    runtimeAt: (row.runtime_at as number | null) ?? null,
    runtimeVoidAt: (row.runtime_void_at as number | null) ?? null,
    transferredAt: (row.transferred_at as number | null) ?? null,
    walletChangedAt: (row.wallet_changed_at as number | null) ?? null,
  });

  /** The where clause and arguments for one provider's rows, or for every row. */
  const scope = (provider: Address | undefined): [string, string[]] => (provider ? ["and provider = ?", [key, getAddress(provider)]] : ["", [key]]);

  return {
    registry: key,
    cursor,
    identity: identityOf,
    /**
     * Reads events up to the confirmed head, for at most `maxPassMs`. `done` says whether it got there; call again to go
     * on. Concurrent calls share one pass.
     */
    sync(options: { onProgress?: (progress: Progress) => void } = {}) {
      running ??= pass(options)
        .then(
          (result) => {
            state.lastPassAt = now();
            state.lastError = null;
            return result;
          },
          (error: unknown) => {
            state.lastError = reasonOf(error);
            throw error;
          },
        )
        .finally(() => {
          running = null;
        });
      return running;
    },
    /** Passes until the index reaches the confirmed head or `deadlineMs` runs out. The initial catch-up at boot. */
    async catchUp({ deadlineMs = 600_000, onProgress }: { deadlineMs?: number; onProgress?: (progress: Progress) => void } = {}) {
      const until = now() + deadlineMs;
      for (;;) {
        const result = await this.sync({ onProgress });
        if (result.done || now() >= until) return result;
      }
    },
    /** Blocks between the head last seen and the cursor; null before the first pass. */
    lag(): bigint | null {
      if (state.head === null) return null;
      const lag = state.head - (cursor() - 1n);
      return lag < 0n ? 0n : lag;
    },
    status() {
      const lag = this.lag();
      return { cursor: cursor(), head: state.head, target: state.target, lag, catchingUp: state.target !== null && cursor() <= state.target, lastPassAt: state.lastPassAt, lastError: state.lastError, rewinds: state.rewinds, events: state.events, chunk: walker.span() };
    },
    /** A readiness probe: ready while the cursor trails a fresh head by at most `maxLag` blocks. */
    probe(maxLag: bigint) {
      return async () => {
        const lag = (await head()) - (cursor() - 1n);
        const behind = lag < 0n ? 0n : lag;
        const error = state.lastError ? ` Last pass failed: ${state.lastError}` : "";
        return { ok: behind <= maxLag, detail: `${plural(Number(behind), "block")} behind the head.${error}` };
      };
    },
    events(agentId: bigint | string, name?: EventName): IndexedEvent[] {
      const events = eventsOf(agentId.toString());
      return name ? events.filter((e) => e.name === name) : events;
    },
    engagements: (agentId: bigint | string): IndexedEngagement[] =>
      all<Record<string, string | number | null>>("select * from registry_engagements where registry = ? and agent_id = ? order by length(engagement_id), engagement_id", key, agentId.toString()).map(engagementOf),
    engagement(id: bigint | string): IndexedEngagement | null {
      const row = one<Record<string, string | number | null>>("select * from registry_engagements where registry = ? and engagement_id = ?", key, id.toString());
      return row ? engagementOf(row) : null;
    },
    /** Every engagement, or those of one provider, oldest first. */
    allEngagements(provider?: Address): IndexedEngagement[] {
      const [where, args] = scope(provider);
      return all<Record<string, string | number | null>>(`select * from registry_engagements where registry = ? ${where} order by length(engagement_id), engagement_id`, ...args).map(engagementOf);
    },
    /** The last RuntimeSet for the agent. The chain's `runtimeOf` says whether it is still current. */
    latestRuntime(agentId: bigint | string): IndexedRuntime | null {
      const row = one<{ args: string; at: number; block: number }>("select args, at, block from registry_events where registry = ? and agent_id = ? and name = 'RuntimeSet' order by block desc, log_index desc limit 1", key, agentId.toString());
      if (!row) return null;
      const a = JSON.parse(row.args) as Record<string, string>;
      return { provider: a.provider as Address, evidenceType: a.evidenceType!, measurement: a.measurement as Hash, evidenceURI: a.evidenceURI!, evidenceHash: a.evidenceHash as Hash, binding: a.binding as Hash, at: row.at, block: row.block };
    },
    agent(agentId: bigint | string): IndexedAgent | null {
      const row = one<Record<string, string | number | null>>("select * from registry_agents where registry = ? and agent_id = ?", key, agentId.toString());
      return row ? agentOf(row) : null;
    },
    /** Agents newest activity first (or by id), optionally of one provider. */
    agents({ provider, sort = "recent", limit = 50, offset = 0 }: { provider?: Address; sort?: "recent" | "id"; limit?: number; offset?: number } = {}): IndexedAgent[] {
      const [where, args] = scope(provider);
      const order = sort === "id" ? "length(agent_id), agent_id" : "last_at desc, last_block desc, length(agent_id) desc, agent_id desc";
      return all<Record<string, string | number | null>>(`select * from registry_agents where registry = ? ${where} order by ${order} limit ? offset ?`, ...args, limit, offset).map(agentOf);
    },
    count(provider?: Address): number {
      const [where, args] = scope(provider);
      return one<{ n: number }>(`select count(*) as n from registry_agents where registry = ? ${where}`, ...args)!.n;
    },
    /** Providers the registry names now, with how many agents each runs. */
    providers: () =>
      all<{ provider: Address; agents: number }>("select provider, count(*) as agents from registry_agents where registry = ? and provider is not null group by provider order by agents desc, provider", key).map((r) => ({ provider: r.provider, agents: r.agents })),
    /** Every agent id a provider was ever named for, from ProviderSet events. */
    providedBy: (provider: Address) => all<{ agent_id: string }>("select distinct agent_id from registry_events where registry = ? and name = 'ProviderSet' and json_extract(args, '$.provider') = ?", key, getAddress(provider)).map((r) => r.agent_id),
  };
}

export type Indexer = ReturnType<typeof indexer>;

export const SHIPPED_API = "https://api.shippedagents.com";

const creatorSchema = z.object({
  record: z.object({
    opened: z.number(),
    settled: z.number(),
    delivered: z.number(),
    partial: z.number(),
    notShipped: z.number(),
    void: z.number(),
    unruled: z.number(),
    open: z.number(),
  }),
  deeds: z.array(z.unknown()),
  usd: z.record(z.string(), z.string()),
});

/** An agent wallet's record on Shipped. The API lists the jobs it opened as worker under `deeds`. */
export type ShippedRecord = z.infer<typeof creatorSchema> & { wallet: Address; fetchedAt: number };

/**
 * Reads Shipped's record per wallet, cached for `ttlMs`. When the API is down or answers with something unexpected,
 * the last good record stands (or null when there is none), and the API is asked again after `retryMs`.
 */
export function shippedRecords({ fetch: get = globalThis.fetch, base = SHIPPED_API, ttlMs = 300_000, retryMs = 60_000, now = Date.now }: { fetch?: typeof fetch; base?: string; ttlMs?: number; retryMs?: number; now?: () => number } = {}) {
  const cache = new Map<Address, { value: ShippedRecord | null; until: number }>();
  return async function recordOf(wallet: Address): Promise<ShippedRecord | null> {
    const address = getAddress(wallet);
    const hit = cache.get(address);
    if (hit && hit.until > now()) return hit.value;
    try {
      const response = await get(`${base}/v1/creators/${address}`, { headers: { accept: "application/json" }, signal: AbortSignal.timeout(8_000) });
      if (!response.ok) throw new Error(`Shipped answered ${response.status}.`);
      const value = { ...creatorSchema.parse(await response.json()), wallet: address, fetchedAt: now() };
      if (cache.size > 5_000) cache.clear();
      cache.set(address, { value, until: now() + ttlMs });
      return value;
    } catch {
      const value = hit?.value ?? null;
      cache.set(address, { value, until: now() + retryMs });
      return value;
    }
  };
}

export type RecordOf = ReturnType<typeof shippedRecords>;
