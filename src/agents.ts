import { getAbiItem, zeroAddress, type Address, type Hash, type PrivateKeyAccount, type PublicClient, type Transport } from "viem";
import { createClient, type CallsClient } from "@shippedcalls/sdk";
import type { Chains } from "./chain.ts";
import { balancesOf, each } from "./balances.ts";
import { IDENTITY_REGISTRY, LOG_SPAN, USDG } from "./chain.ts";
import { specOf } from "./chains.ts";
import { spending } from "./gas.ts";
import type { Config } from "./config.ts";
import type { Enclave } from "./enclave.ts";
import { evidenceHashOf } from "./evidence.ts";
import type { Keystore } from "./keystore.ts";
import { silent, type Logger } from "./log.ts";
import { plural } from "./plural.ts";
import { bindingOf, freshNonce, identityAbi, providerTypedData, readRegistry, registerAgent, sender, writeRegistry } from "./registry.ts";
import { refundsOpen } from "./refunds.ts";
import type { ReleaseGas } from "./release-gas.ts";
import type { ReleaseStart } from "./release-start.ts";
import { recoverRuntime } from "./release-proof.ts";
import { OPEN_STATES } from "./revisions.ts";
import { LIVE, type AgentKind, type AgentRow, type PendingRow, type Store } from "./store.ts";
import { rotateWallet, type PayChain, type Rotation } from "./wallets.ts";

const REGISTERED = getAbiItem({ abi: identityAbi, name: "Registered" });

export interface Agent {
  id: bigint;
  row: AgentRow;
  account: PrivateKeyAccount;
  /** The Shipped SDK as this agent's wallet: it opens jobs as worker, posts their bonds and collects what they pay. */
  shipped: CallsClient;
}

/** Enough for registering, naming the provider and opening a few jobs at Robinhood Chain's gas prices. */
export const MIN_GAS = 50_000_000_000_000n;
/** Gas units a new agent's own wallet spends to register, set its URI and name the desk: 335,900 on Robinhood Chain, with a margin. */
export const REGISTRATION_GAS = 400_000n;
/** The least a unit of gas is reckoned at for a seat agent's wallet, 0.01 gwei, so a cheap hour leaves none short after it. */
const SEAT_MIN_FEE = 10_000_000n;
/** Ten payments a seat agent sends itself, at 56,952 gas for a USDG transfer on Robinhood Chain, with a margin. */
const SEAT_GAS = 600_000n;
/**
 * What a seat agent's wallet is kept at, at what gas costs now: a new one its registration and ten payments, a
 * registered one, idle or hired, ten payments. Registering takes 335,900 gas of the 400,000 allowed, so a hire of a
 * hundred seats asks for no top-up. `low` is when a registered seat is topped up again: at five payments left, so the
 * gas comes before a payment can fail for want of it.
 */
export const seatGas = (stage: "new" | "registered", fee: bigint) => (stage === "new" ? REGISTRATION_GAS + SEAT_GAS : SEAT_GAS) * (fee > SEAT_MIN_FEE ? fee : SEAT_MIN_FEE);
export const seatGasLow = (fee: bigint) => seatGas("registered", fee) / 2n;
/** Agents registered or attested at a time: each waits on its own transactions, and the desk's sends keep their order. */
const AT_ONCE = 8;

/**
 * Gas units to open a job whose title and milestone (its brief with the tag) take `bytes` bytes on Shipped's registry,
 * with the quarter every send adds to its estimate. Measured on forks of Robinhood Chain: 483,038 for 266 bytes,
 * 1,653,348 for 1,873 and 1,779,782 for 1,950, between 690 and 770 a byte, a little more for a wallet's first job.
 */
export const openGas = (bytes: number) => ((340_000n + 780n * BigInt(bytes)) * 5n) / 4n;
/** The most a job's title (96 characters, up to 4 bytes each) and milestone (what the registry holds) can take. */
export const MAX_OPEN_BYTES = 96 * 4 + 2_048;
/**
 * Gas units an open job can take of its agent after that, measured the same way: approving and funding the bond
 * (57,976 and 75,343), posting the evidence (29,141, more for a longer link) and conceding it (195,981).
 */
export const JOB_GAS = 450_000n;
/** Of a job's gas, what giving it up takes. */
export const CONCEDE_GAS = 250_000n;

/** What one unit of gas can cost the agent now: the most a send may pay, or the chain's price where it has no base fee. */
export async function gasFee(reads: PublicClient): Promise<bigint> {
  try {
    return (await reads.estimateFeesPerGas()).maxFeePerGas;
  } catch {
    return reads.getGasPrice();
  }
}
export const REATTEST_AFTER = 20 * 86_400;

/**
 * Evidence older than REATTEST_AFTER, or written by code other than what the CVM runs now (after an upgrade), is
 * renewed.
 */
function evidenceState(evidence: string, composeHash: string, now = Math.floor(Date.now() / 1000)) {
  const doc = JSON.parse(evidence) as { createdAt: number; composeHash?: string };
  if (doc.composeHash?.toLowerCase() !== composeHash.toLowerCase()) return "changed";
  return !Number.isSafeInteger(doc.createdAt) || doc.createdAt < now - REATTEST_AFTER ? "expired" : "current";
}

export const staleEvidence = (evidence: string, composeHash: string, now?: number) => evidenceState(evidence, composeHash, now) !== "current";

export const registrationUri = (config: Config, agentId: bigint | string) => `${config.publicUrl}/agents/${agentId}/registration.json`;
export const evidenceUri = (config: Config, agentId: bigint | string) => `${config.publicUrl}/agents/${agentId}/evidence.json`;

/**
 * The rows with the least busy first: the fewest tasks under way (a revision being asked for, worked or posted counts as
 * one), then the fewest open quotes, then as listed. An agent runs one task at a time, so work spread this way starts
 * sooner and leaves no agent idle while another has a queue. Pass only the rows that can take the work.
 */
export function byLoad(store: Store, rows: AgentRow[], now = Math.floor(Date.now() / 1000)): AgentRow[] {
  const revisions = store.db.prepare("select 1 from sqlite_master where type = 'table' and name = 'revisions'").get() !== undefined;
  const live = store.db.prepare(`select (select count(*) from tasks where agent_id = ? and state in (${LIVE.map(() => "?").join(", ")}))${revisions
    ? ` + (select count(*) from revisions r join tasks t on t.id = r.task_id where t.agent_id = ? and r.state in (${OPEN_STATES.map(() => "?").join(", ")}))` : ""} as n`);
  const open = store.db.prepare("select count(*) as n from quotes where agent_id = ? and status = 'open' and expires_at >= ?");
  return rows
    .map((row) => ({ row, busy: (live.get(row.agent_id, ...LIVE, ...(revisions ? [row.agent_id, ...OPEN_STATES] : [])) as { n: number }).n, open: (open.get(row.agent_id, now) as { n: number }).n }))
    .sort((a, b) => a.busy - b.busy || a.open - b.open)
    .map(({ row }) => row);
}

type PendingWallet = Omit<PendingRow, "created_at">;

interface PoolDeps {
  config: Config;
  chains: Chains;
  keys: Keystore;
  enclave: Enclave;
  store: Store;
  desk: PrivateKeyAccount;
  release?: Pick<ReleaseGas, "lookup">;
  renewal?: Pick<ReleaseStart, "enabled">;
  transport?: Transport;
  log?: Logger;
  dedicated?: { agentId: string; wallet: Address; reserve?: bigint };
  /** Why an agent's wallet must stay as it is, as a pinned holding says (src/pinned/holdings.ts), or null. */
  pinned?: { holds: (agentId: string) => string | null };
}

/**
 * Agents are created by Shipped Agents and stay with it. Each one registers itself on ERC-8004 from a wallet generated
 * in the enclave, so its owner and wallet are both that key; it then names the desk as its provider with the desk's
 * signature, and the desk records the runtime evidence bound to the wallet.
 */
export function agentPool({ config, chains, keys, enclave, store, desk, release: budget, renewal, transport, log = silent, dedicated: board, pinned }: PoolDeps) {
  if (!config.engagementRegistry) throw new Error("SA_ENGAGEMENT_REGISTRY is not set.");
  const registry = config.engagementRegistry;
  const reader = readRegistry(chains.reads, registry);
  const deskWrites = writeRegistry(sender(chains.reads, chains.writer(desk), desk), registry);
  const cache = new Map<string, Agent>();
  /** The exact documents checked against the registry since boot. A roster read need not hash every quote again. */
  const recorded = new Map<string, string>();
  /** Agents whose attestation has failed on every pass since `since`, with the last error. */
  const failing = new Map<string, { since: number; error: string }>();
  const seatRoom = () => config.maxSeats === null ? Infinity : Math.max(0, config.maxSeats - store.agents.list().filter((r) => r.kind === "seat" && r.status !== "retired").length);

  const dedicated = board && Object.freeze({ ...board });
  const boardWallet = (wallet: string) => dedicated !== undefined && wallet.toLowerCase() === dedicated.wallet.toLowerCase();
  const reserved = (row: AgentRow) => dedicated !== undefined && (BigInt(row.agent_id).toString() === dedicated.agentId || boardWallet(row.wallet));
  const boardAgent = (row: AgentRow) => row.kind === "pool" && row.agent_id === dedicated?.agentId && boardWallet(row.wallet);

  function accountFor(row: AgentRow | PendingWallet) {
    const account = keys.load(row.key_name);
    if (dedicated && account.address.toLowerCase() !== row.wallet.toLowerCase()) throw new Error("The agent key does not match the recorded wallet.");
    return account;
  }

  function load(row: AgentRow): Agent {
    const hit = cache.get(row.agent_id);
    // A rotation gives the agent a new key: the cached account and SDK client belong to the old one.
    if (hit && hit.row.key_name === row.key_name && hit.row.wallet === row.wallet) return { ...hit, row };
    const account = accountFor(row);
    const shipped = createClient({ account, chainId: config.chainId, rpc: chains.urls, transport, maxJobFund: config.prices.jobMax });
    const agent = { id: BigInt(row.agent_id), row, account, shipped };
    cache.set(row.agent_id, agent);
    return agent;
  }

  /** Writes fresh evidence for the agent's current wallet and records it on the registry. */
  async function attest(agentId: bigint, wallet: Address, release = false): Promise<Hash> {
    if (dedicated && (agentId.toString() === dedicated.agentId) !== boardWallet(wallet)) throw new Error("The agent and wallet do not match the board assignment.");
    const binding = await reader.bindingOf(agentId);
    const expected = bindingOf(config.chainId, IDENTITY_REGISTRY, agentId, wallet);
    if (binding !== expected) throw new Error(`The registry's binding for agent ${agentId} is not the one computed for ${wallet}.`);
    const pending = release && budget?.lookup(agentId.toString());
    const served = pending ? pending.evidence : await enclave.evidence({ chainId: config.chainId, identityRegistry: IDENTITY_REGISTRY, agentId, agentWallet: wallet, binding });
    const hash = evidenceHashOf(served);
    // A lost receipt leaves it uncertain which document the registry holds.
    recorded.delete(agentId.toString());
    const uri = evidenceUri(config, agentId);
    const receipt = pending
      ? await recoverRuntime(store.db, chains.urls, pending, { agentId, binding, desk: desk.address, registry, measurement: enclave.composeHash, uri })
      : await spending({ purpose: "evidence", agentId: agentId.toString(), release, evidence: served, evidenceHash: hash },
          () => deskWrites.setRuntime(agentId, enclave.mode, enclave.composeHash, uri, hash));
    store.tx(() => {
      store.agents.setEvidence(agentId.toString(), served);
      store.agents.recordRuntime({ agent_id: agentId.toString(), evidence_hash: hash, measurement: enclave.composeHash, evidence: served, tx: receipt.transactionHash, block: Number(receipt.blockNumber) });
    });
    recorded.set(agentId.toString(), served);
    failing.delete(agentId.toString());
    return hash;
  }

  /** Whether the registry holds the hash of the evidence the desk serves: a failed `setRuntime` leaves it without. */
  async function onChain(agentId: string, evidence: string) {
    if (recorded.get(agentId) === evidence) return true;
    const runtime = await reader.runtimeOf(BigInt(agentId));
    if (runtime?.evidenceHash.toLowerCase() !== evidenceHashOf(evidence).toLowerCase() || runtime.measurement.toLowerCase() !== enclave.composeHash.toLowerCase()) return false;
    recorded.set(agentId, evidence);
    return true;
  }

  /**
   * A new agent's wallet needs gas before it can register itself, and only the treasury sends it. So a wallet is made
   * first and waits as pending; once it holds gas it registers, names the desk as provider and gets its evidence.
   */
  function pendingWallet(kind: AgentKind): PendingWallet {
    const keyName = `agent-${Date.now().toString(36)}-${freshNonce().toString(36).slice(0, 6)}`;
    const account = keys.create(keyName);
    if (boardWallet(account.address)) throw new Error("The board wallet cannot register a second agent.");
    store.pending.add(keyName, account.address, kind);
    return { key_name: keyName, wallet: account.address, kind, block: null };
  }

  /**
   * The identity a pending wallet already registered, when the receipt was lost or the desk stopped before recording
   * it. A pending wallet sends nothing but its registration, so a wallet that has sent anything has registered.
   */
  async function registeredBy(pending: PendingWallet): Promise<bigint | null> {
    const wallet = pending.wallet as Address;
    if ((await chains.reads.getTransactionCount({ address: wallet, blockTag: "pending" })) === 0) return null;
    if (pending.block === null) throw new Error(`Wallet ${wallet} has sent a transaction, and no registration from it was recorded.`);
    const head = await chains.reads.getBlockNumber();
    for (let from = BigInt(pending.block); from <= head; from += LOG_SPAN) {
      const to = from + LOG_SPAN - 1n < head ? from + LOG_SPAN - 1n : head;
      const [entry] = await chains.reads.getLogs({ address: IDENTITY_REGISTRY, event: REGISTERED, args: { owner: wallet }, fromBlock: from, toBlock: to });
      if (entry) return entry.args.agentId!;
    }
    throw new Error(`Wallet ${wallet} sent its registration, and the identity it registers is not on chain yet.`);
  }

  async function provision(pending: PendingWallet): Promise<Agent> {
    let agentId = await registeredBy(pending);
    if (agentId === null) {
      store.pending.registering(pending.key_name, Number(await chains.reads.getBlockNumber()));
      const account = accountFor(pending);
      // The URI names the registration file by id, which only exists after registering; `finish` sets it.
      ({ agentId } = await spending({ purpose: "registration" }, () => registerAgent(sender(chains.reads, chains.writer(account), account), IDENTITY_REGISTRY, "")));
    }
    const id = agentId.toString();
    if (id === dedicated?.agentId) throw new Error("The board identity cannot register as a desk agent.");
    store.tx(() => {
      store.agents.add({ agent_id: id, wallet: pending.wallet, key_name: pending.key_name, kind: pending.kind, status: "idle" });
      store.pending.remove(pending.key_name);
    });
    await spending({ purpose: "registration", agentId: id }, () => finish(store.agents.get(id)!));
    return load(store.agents.get(id)!);
  }

  /**
   * Finishes a registered agent, new or cut short: sets its URI, names the desk as its provider, then records its
   * evidence.
   */
  async function finish(row: AgentRow) {
    const agentId = BigInt(row.agent_id);
    const account = accountFor(row);
    const send = sender(chains.reads, chains.writer(account), account);
    if (!(await chains.reads.readContract({ address: IDENTITY_REGISTRY, abi: identityAbi, functionName: "tokenURI", args: [agentId] }))) {
      await send({ address: IDENTITY_REGISTRY, abi: identityAbi, functionName: "setAgentURI", args: [agentId, registrationUri(config, agentId)] });
    }
    if ((await reader.providerOf(agentId)) === zeroAddress) {
      const deadline = BigInt(Math.floor(Date.now() / 1000) + 3_600);
      const nonce = freshNonce();
      const signature = await desk.signTypedData(providerTypedData(config.chainId, registry, { agentId, provider: desk.address, owner: account.address, nonce, deadline }));
      await writeRegistry(send, registry).setProvider(agentId, desk.address, nonce, deadline, signature);
    }
    await attest(agentId, row.wallet as Address);
  }

  store.db.exec("create table if not exists wallet_rotations (agent_id text primary key, from_key text not null, successor text not null, started_at integer not null)");

  /** The tokens an agent may hold on a chain: the chain's own and any its spending caps cover. ETH is moved apart. */
  const tokensOn = (chainId: number) => {
    const listed = [...(chains.registry ? (specOf(chains.registry, chainId)?.assets ?? []) : []), ...config.caps.filter((r) => r.chainId === chainId).map((r) => ({ address: r.asset, symbol: r.symbol, decimals: r.decimals }))];
    return listed.filter((t, i) => t.address !== zeroAddress && listed.findIndex((u) => u.address.toLowerCase() === t.address.toLowerCase()) === i).map(({ address, symbol, decimals }) => ({ address, symbol, decimals }));
  };
  const elsewhere = (): PayChain[] => [...(chains.networks ?? [])].filter(([id]) => id !== config.chainId).map(([id, net]) => ({ chainId: id, name: net.spec?.name ?? `chain ${id}`, reads: net.reads, writer: (account) => net.writer(account), tokens: tokensOn(id) }));

  const rotating = (agentId: string) => store.db.prepare("select 1 from wallet_rotations where agent_id = ?").get(agentId) !== undefined;

  const attested = (row: AgentRow) => row.evidence !== null && recorded.get(row.agent_id) === row.evidence && !failing.has(row.agent_id) && !staleEvidence(row.evidence, enclave.composeHash) && !rotating(row.agent_id);

  // The pool can open before the till, and a dedicated board can run without one.
  let reservations: ReturnType<typeof store.db.prepare> | undefined;
  const specialistBusy = (agentId: string) => {
    if (!reservations && store.db.prepare("select 1 from pragma_table_info('till_payments') where name = 'specialist_id'").get()) {
      reservations = store.db.prepare("select 1 from till_payments where specialist_id = ? and state in ('pending','held')");
    }
    return !!reservations?.get(agentId);
  };
  const ready = (row: AgentRow) => !reserved(row) && attested(row) && (row.kind !== "pool" || !specialistBusy(row.agent_id));
  const boardReady = (row: AgentRow) => boardAgent(row) && row.status === "idle" && attested(row)
    && !store.agents.list().some((other) => other.agent_id !== row.agent_id && reserved(other));

  /**
   * Moves an agent to a fresh enclave key (src/wallets.ts). The successor's name is recorded before anything moves, so
   * a rotation cut short finishes with the same key when it is asked for again. Refused while the agent has work in
   * flight or a job waiting for its reviewer: those are bound to the old wallet. From its start until it is done, the
   * agent takes no new work, and its open quotes, which name the old wallet, expire.
   */
  async function rotate(agentId: string): Promise<Rotation> {
    const row = store.agents.get(agentId);
    if (!row) throw new Error(`No agent ${agentId}.`);
    if (reserved(row)) throw Object.assign(new Error("The dedicated board wallet cannot rotate."), { code: "busy" });
    const held = pinned?.holds(agentId);
    if (held) throw Object.assign(new Error(held), { code: "holding" });
    const at = Math.floor(Date.now() / 1000);
    store.tx(() => {
      const busy = store.tasks.forAgent(agentId).filter((t) => LIVE.includes(t.state) || (t.state === "delivered" && t.job_id !== null && t.outcome === null));
      if (busy.length) throw Object.assign(new Error(`Agent ${agentId} has ${plural(busy.length, "task")} in flight or waiting for a reviewer. Rotate it once ${busy.length === 1 ? "the task finishes" : "they finish"}.`), { code: "busy" });
      // A delivered run can still have an authorization paying its current wallet.
      const payouts = store.db.prepare("select 1 from pragma_table_info('till_payments') where name = 'agent_wallet'").get();
      if (specialistBusy(agentId) || (payouts && store.db.prepare("select 1 from till_payments p join tasks t on t.id = p.task_id where t.agent_id = ? and p.agent_wallet is not null and p.state in ('pending', 'held') limit 1").get(agentId))) {
        throw Object.assign(new Error(`Agent ${agentId} has a run payment still in the till. Rotate it once the payment settles.`), { code: "busy" });
      }
      if (refundsOpen(store.db, agentId)) throw Object.assign(new Error(`Agent ${agentId}'s wallet has a refund for a hire's failed parts out: it is paid or cancelled first. Rotate it once that is done.`), { code: "busy" });
      store.db.prepare("insert or ignore into wallet_rotations (agent_id, from_key, successor, started_at) values (?, ?, ?, ?)").run(agentId, row.key_name, `${row.key_name.replace(/-r\d+$/, "")}-r${at}`, at);
      store.quotes.expireFor(agentId);
    });
    const pending = store.db.prepare("select from_key, successor from wallet_rotations where agent_id = ?").get(agentId) as { from_key: string; successor: string };
    const rotation = await spending({ purpose: "rotation", agentId }, () => rotateWallet({ reads: chains.reads, writer: chains.writer, keys, identity: IDENTITY_REGISTRY, registry, chainId: config.chainId, desk, agentId: BigInt(agentId), keyName: pending.from_key, successor: pending.successor, tokens: [...new Set([USDG, ...tokensOn(config.chainId).map((t) => t.address)])], elsewhere: elsewhere(), attest })).catch((error: unknown) => {
      // Refused before anything moved: the agent works on with its wallet as it was.
      if ((error as { code?: string }).code === "needs_gas") store.db.prepare("delete from wallet_rotations where agent_id = ?").run(agentId);
      throw error;
    });
    store.tx(() => {
      store.agents.rekey(agentId, rotation.to, rotation.keyName);
      store.db.prepare("delete from wallet_rotations where agent_id = ?").run(agentId);
    });
    cache.delete(agentId);
    return rotation;
  }

  return {
    registry,
    reader,
    deskWrites,
    attest,
    dedicated,
    boardReady,
    ready,
    // A restart can leave an outstanding allowance while normal evidence refresh is still held.
    expiredForCleanup(row: AgentRow) {
      if (row.kind !== "pool" || row.status !== "idle" || !row.evidence || reserved(row)
        || specialistBusy(row.agent_id) || rotating(row.agent_id)) return false;
      const doc = JSON.parse(row.evidence);
      return doc.composeHash === enclave.composeHash && Number.isSafeInteger(doc.createdAt) && doc.createdAt > 0
        && evidenceState(row.evidence, enclave.composeHash) === "expired";
    },
    rotate,
    /** Whether the agent's wallet is being rotated, which keeps it from new work. */
    rotating,
    /** Rotations begun and not finished, with when each began. */
    rotations: () => (store.db.prepare("select agent_id, started_at from wallet_rotations order by started_at").all() as { agent_id: string; started_at: number }[]).map((r) => ({ agentId: r.agent_id, startedAt: r.started_at })),
    get(agentId: bigint | string): Agent | null {
      const row = store.agents.get(agentId.toString());
      return row ? load(row) : null;
    },
    all: () => store.agents.list().map(load),
    /**
     * The agent a new quote names. Jobs and runs go to the least busy pool agent; a seat gets an agent of its own.
     * Nothing is provisioned here: a quote is unauthenticated, so it must never spend gas. `keep` tops the pool up in the
     * background. An agent is named only once `finish` has recorded its evidence, the last step after it names the desk
     * its provider.
     */
    pick(kind: AgentKind): Agent | null {
      const row = (kind === "pool" ? byLoad(store, store.agents.list().filter((r) => r.kind === "pool" && r.status !== "retired" && ready(r))) : store.agents.idle("seat")).find(ready);
      return row ? load(row) : null;
    },
    /** Agents whose attestation keeps failing: since when, and the last error. */
    failing: () => [...failing].map(([agentId, { since, error }]) => ({ agentId, since, error })),
    /** Wallets waiting for gas from the treasury, as { wallet, kind }. */
    waiting: () => {
      // Only as many wallets as the settings still want, so a lower count or an earlier release strands no gas.
      let seats = seatRoom();
      let pooled = Math.max(0, config.poolAgents - store.agents.list().filter((r) => r.kind === "pool" && r.status !== "retired" && !reserved(r)).length);
      return store.pending.list().filter((p) => !boardWallet(p.wallet) && (p.kind === "seat" ? seats-- > 0 : pooled-- > 0)).map((p) => ({ wallet: p.wallet as Address, kind: p.kind }));
    },
    /**
     * Keeps `poolAgents` pool agents for the desk in addition to any dedicated board agent, and up to `idleSeats` free
     * seats within the total seat ceiling. Unfunded wallets stay in `waiting` until the treasury supplies their gas.
     */
    async keep(): Promise<void> {
      if (renewal && !renewal.enabled()) return;
      await each(store.agents.list().filter((row) => row.status !== "retired"), AT_ONCE, async (row) => {
        try {
          if (reserved(row) && !boardAgent(row)) throw new Error("The board identity and wallet must match the dedicated pool agent.");
          if (!row.evidence) await spending({ purpose: "registration", agentId: row.agent_id }, () => finish(row));
          else {
            const state = evidenceState(row.evidence, enclave.composeHash);
            // A reorg can lose the new binding even after its evidence was saved locally.
            if (state !== "current" || !(await onChain(row.agent_id, row.evidence))) await attest(BigInt(row.agent_id), row.wallet as Address, state !== "expired");
          }
          failing.delete(row.agent_id);
        } catch (error) {
          failing.set(row.agent_id, { since: failing.get(row.agent_id)?.since ?? Math.floor(Date.now() / 1000), error: (error as Error).message.slice(0, 300) });
          log.error("pool: agent not attested", { agent: row.agent_id, error });
        }
      });
      const pooled = store.agents.list().filter((r) => r.kind === "pool" && r.status !== "retired" && !reserved(r)).length;
      const wanted = {
        pool: config.poolAgents - pooled,
        seat: Math.min(config.idleSeats - store.agents.idle("seat").filter((r) => !reserved(r)).length, seatRoom()),
      };
      if (wanted.pool <= 0 && wanted.seat <= 0) return;
      const pending = store.pending.list().filter((p) => !boardWallet(p.wallet));
      const list: PendingWallet[] = [];
      for (const kind of ["pool", "seat"] as const) {
        const waiting = pending.filter((p) => p.kind === kind);
        for (let i = 0; i < wanted[kind]; i++) list.push(waiting[i] ?? pendingWallet(kind));
      }
      const [held, fee] = await Promise.all([balancesOf(chains.reads, list.map((p) => p.wallet as Address)), gasFee(chains.reads).catch(() => 0n)]);
      const needed = (kind: AgentKind) => (kind === "seat" && fee > 0n ? REGISTRATION_GAS * fee : MIN_GAS);
      await each(list.filter((p) => held.get(p.wallet as Address)!.eth >= needed(p.kind)), AT_ONCE, async (pending) => {
        try {
          await provision(pending);
        } catch (error) {
          log.error("pool: agent not provisioned", { wallet: pending.wallet, kind: pending.kind, error });
        }
      });
    },
  };
}

export type AgentPool = ReturnType<typeof agentPool>;
