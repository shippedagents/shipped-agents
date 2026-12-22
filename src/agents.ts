import { getAbiItem, zeroAddress, type Address, type Hash, type PrivateKeyAccount, type PublicClient, type Transport } from "viem";
import { createClient, type CallsClient } from "@shippedcalls/sdk";
import { confirm, replace, sendSettings, SendError, type Chains } from "./chain.ts";
import { balancesOf, each } from "./balances.ts";
import { IDENTITY_REGISTRY, LOG_SPAN, USDG } from "./chain.ts";
import { specOf } from "./chains.ts";
import { spending } from "./gas.ts";
import type { Config } from "./config.ts";
import type { Enclave } from "./enclave.ts";
import { EVIDENCE_FORMAT, evidenceHashOf } from "./evidence.ts";
import type { Keystore } from "./keystore.ts";
import { silent, type Logger } from "./log.ts";
import { plural } from "./plural.ts";
import { bindingOf, freshNonce, identityAbi, providerTypedData, readRegistry, registerAgent, sender, writeRegistry } from "./registry.ts";
import { refundsOpen } from "./refunds.ts";
import { REVERTS, type ReleaseGas, type SendRow } from "./release-gas.ts";
import { confirmRuntime, readersOf, readRuntime, readSend } from "./release-proof.ts";
import type { Reconciled } from "./release-reconcile.ts";
import type { ReleaseStart } from "./release-start.ts";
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
/** Times the node may refuse one agent's renewal proof at broadcast in a pass, each rebid on the base fee of the moment. */
export const REFUSED_TRIES = 3;
/** Seconds an unmined renewal proof no reader shows is left before it is sent again at its nonce for a tenth more. */
const UNSEEN = 90;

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
  /** A measured fleet renewal (src/release-gas.ts): its proofs go one at a time, each settled on two chain readers. */
  release?: Pick<ReleaseGas, "measurement" | "lookup" | "openNonces" | "versionsAt" | "versionsFor" | "settle" | "refused" | "free" | "drop" | "documents" | "landed" | "renewed" | "reverts">;
  renewal?: Pick<ReleaseStart, "enabled"> & Partial<Pick<ReleaseStart, "resumed">>;
  /** Settles the renewal's open nonces before a pass, as `ops renewal reconcile` does. */
  reconcile?: () => Promise<Reconciled>;
  /** The chain readers a renewal proof is settled on: two hosts at least. */
  readers?: () => PublicClient[];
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
export function agentPool({ config, chains, keys, enclave, store, desk, release: budget, renewal, reconcile, readers: readersFor, transport, log = silent, dedicated: board, pinned }: PoolDeps) {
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
    if (release && budget) return renew(budget, agentId, wallet, binding);
    const served = await enclave.evidence({ chainId: config.chainId, identityRegistry: IDENTITY_REGISTRY, agentId, agentWallet: wallet, binding });
    const hash = evidenceHashOf(served);
    // A lost receipt leaves it uncertain which document the registry holds.
    recorded.delete(agentId.toString());
    const uri = evidenceUri(config, agentId);
    const receipt = await spending({ purpose: "evidence", agentId: agentId.toString(), release, evidence: served, evidenceHash: hash },
      () => deskWrites.setRuntime(agentId, enclave.mode, enclave.composeHash, uri, hash));
    keepRuntime(agentId.toString(), served, receipt.transactionHash, Number(receipt.blockNumber));
    return hash;
  }

  function keepRuntime(agentId: string, served: string, tx: Hash, block: number) {
    const hash = evidenceHashOf(served);
    store.tx(() => {
      store.agents.setEvidence(agentId, served);
      store.agents.recordRuntime({ agent_id: agentId, evidence_hash: hash, measurement: enclave.composeHash, evidence: served, tx, block });
    });
    recorded.set(agentId, served);
    failing.delete(agentId);
    return hash;
  }

  const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

  /**
   * One agent's proof in a measured renewal. A version that may still land is settled first, on two readers: a landed one
   * is recorded, a revert is booked and the renewal moves on, one held unmined is repriced at its nonce, and one no reader
   * shows is sent again there for a tenth more. A proof the registry already holds for this measurement is never sent
   * again. A proof the node refuses at broadcast frees its nonce at once and is rebid, a few times at most.
   */
  async function renew(guard: NonNullable<PoolDeps["release"]>, agentId: bigint, wallet: Address, binding: Hash): Promise<Hash> {
    const id = agentId.toString();
    const uri = evidenceUri(config, agentId);
    const live = guard.measurement;
    const terms = { agentId, binding, desk: desk.address, registry, measurement: live, uri };
    const readers = readersFor?.() ?? readersOf(chains.urls);
    const { stuckAfter } = sendSettings(config.env);
    const now = () => Math.floor(Date.now() / 1000);
    recorded.delete(id);
    if (guard.reverts(id) >= REVERTS) throw new Error(`Agent ${id}'s proof reverted ${plural(REVERTS, "time")}: it is left for an operator. Nothing was sent.`);
    const landed = async (row: SendRow) => {
      if (!(await confirmRuntime(readers, row.evidence, terms))) throw new Error(`Agent ${id}'s proof landed in ${row.hash}, and the registry does not show it yet.`);
      return keepRuntime(id, row.evidence, row.hash, row.block!);
    };
    let refusals = 0;
    for (let step = 0; step < 16; step++) {
      const open = guard.lookup(id);
      let resend: string | undefined;
      if (open) {
        const standing = await readSend(readers, desk.address, open.nonce, guard.versionsAt(open.nonce).map((v) => v.hash), { registry });
        if (standing.state === "landed") {
          const row = guard.settle(open.nonce, standing.landed);
          if (row.agent_id === id && row.measurement === live && row.state === "mined") return landed(row);
          if (row.agent_id === id && row.measurement === live) throw new SendError("reverted", row.hash, `Agent ${id}'s proof reverted in ${row.hash}. The renewal moves on; the agent is tried again later, ${plural(REVERTS, "revert")} at most.`);
          // An earlier measurement's proof, or another agent's version at that nonce, landed: this one never will.
          continue;
        }
        if (standing.state === "passed") {
          guard.drop(open.nonce);
          throw new Error(`Nonce ${open.nonce} was used by a transaction the renewal did not sign. Check it before the renewal goes on.`);
        }
        const age = now() - open.at;
        const ours = open.measurement === live;
        if (standing.state === "landing") {
          if (step < 10) {
            await wait(1_000);
            continue;
          }
          throw new Error(`Agent ${id}'s proof at nonce ${open.nonce} is mined, and the readers have not both reached its block. It is read again on the next pass.`);
        }
        if (standing.state === "held") {
          if (!ours || age * 1000 < stuckAfter) {
            if (step < 10) {
              await wait(1_000);
              continue;
            }
            throw new Error(`Agent ${id}'s proof at nonce ${open.nonce} is held unmined. It is read again on the next pass.`);
          }
          // Held past the wait: the same proof at the same nonce for more, priced by the renewal's guard.
          const next = await spending({ purpose: "evidence", agentId: id, release: true, evidence: open.evidence, evidenceHash: evidenceHashOf(open.evidence) },
            async () => {
              const hash = await replace(chains.reads, desk, open.hashes.at(-1)!);
              await confirm(chains.reads, hash).catch((error: unknown) => {
                if (!(error instanceof SendError)) throw error;
              });
              return hash;
            });
          log.warn("renewal: proof repriced at its nonce", { agent: id, nonce: open.nonce, tx: next });
          continue;
        }
        // No reader shows any version and the nonce is unused.
        // An earlier measurement's proof cannot be sent again: reconcile frees it once no receipt wait could still
        // broadcast it, and until then the agent keeps to that nonce.
        if (!ours) throw new Error(`An earlier proof of agent ${id} at nonce ${open.nonce} never reached a reader. Run ops renewal reconcile to free it.`);
        if (age < UNSEEN) {
          if (step < 10) {
            await wait(1_000);
            continue;
          }
          throw new Error(`Agent ${id}'s proof at nonce ${open.nonce} is not shown by any reader yet. It is sent again at that nonce after ${UNSEEN} seconds.`);
        }
        resend = open.evidence;
      } else {
        // Never pay twice: a registry that holds this measurement's proof already is read on two readers first.
        const held = await readRuntime(readers, registry, agentId);
        if (held && held.measurement === live.toLowerCase()) {
          const row = guard.landed(id);
          if (row && held.mode === "tdx" && held.binding === binding.toLowerCase() && held.evidenceHash === evidenceHashOf(row.evidence).toLowerCase()) return landed(row);
          // A version of ours carries the proof the registry holds: whichever state it was left in, its receipt says it landed.
          const mine = guard.versionsFor(id).filter((v) => v.measurement === live && evidenceHashOf(v.evidence).toLowerCase() === held.evidenceHash);
          for (const nonce of new Set(mine.map((v) => v.nonce))) {
            const standing = await readSend(readers, desk.address, nonce, guard.versionsAt(nonce).map((v) => v.hash), { registry });
            if (standing.state !== "landed") continue;
            const settled = guard.settle(nonce, standing.landed);
            if (settled.agent_id === id && settled.measurement === live && settled.state === "mined") return landed(settled);
          }
          if (mine.length) throw new Error(`The registry holds agent ${id}'s proof for this measurement, and two readers do not show which version landed yet. Nothing was sent.`);
          if (held.mode !== "tdx" || held.binding !== binding.toLowerCase()) throw new Error(`The registry holds a proof of agent ${id} for this measurement bound to another wallet. Nothing was sent.`);
          // None of this desk's versions carries it, as after a restore from a backup taken mid-renewal. The registry
          // already carries this measurement, so nothing is sent: the agent is recorded from it, with a record that names
          // the registry's hash and is expired at once. It takes no work until the routine refresh after the handback
          // gives it a document the desk can serve.
          const record = JSON.stringify({ format: EVIDENCE_FORMAT, type: "tdx", chainId: config.chainId, identityRegistry: IDENTITY_REGISTRY, agentId: id,
            agentWallet: wallet, binding, composeHash: enclave.composeHash, createdAt: 0, recordedFrom: "registry", evidenceHash: held.evidenceHash });
          store.agents.setEvidence(id, record);
          failing.delete(id);
          log.warn("renewal: the registry already holds this measurement's proof, and no version of the desk carries it; recorded from the registry, nothing sent", { agent: id, evidenceHash: held.evidenceHash });
          return held.evidenceHash;
        }
      }
      const reuse = resend ?? guard.documents(id).findLast((doc) => {
        const parsed = JSON.parse(doc) as { agentWallet?: string; binding?: string };
        return parsed.agentWallet?.toLowerCase() === wallet.toLowerCase() && parsed.binding === binding;
      });
      const served = reuse ?? await enclave.evidence({ chainId: config.chainId, identityRegistry: IDENTITY_REGISTRY, agentId, agentWallet: wallet, binding });
      const hash = evidenceHashOf(served);
      try {
        await spending({ purpose: "evidence", agentId: id, release: true, evidence: served, evidenceHash: hash },
          () => deskWrites.setRuntime(agentId, enclave.mode, enclave.composeHash, uri, hash));
      } catch (error) {
        if (error instanceof SendError && error.code === "rejected" && error.hash && guard.refused(error.hash)) {
          log.warn("renewal: the node refused a proof; its nonce goes back to the renewal", { agent: id, tx: error.hash, error });
          if (++refusals < REFUSED_TRIES) continue;
          throw error;
        }
        // A mined revert is booked from two readers on the next turn, then the renewal moves on.
        if (error instanceof SendError && error.code === "reverted") continue;
        throw error;
      }
    }
    throw new Error(`Agent ${id}'s proof did not settle in this pass. It is read again on the next.`);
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
      // A renewal sends one proof at a time, so a nonce the node refuses or drops holds up no other agent's proof.
      const renewing = budget !== undefined && renewal !== undefined && !renewal.resumed?.();
      if (renewing && reconcile) {
        try {
          const settled = await reconcile();
          if (settled.freed.length || settled.dropped.length) log.warn("renewal: proof nonces reconciled", { freed: settled.freed, dropped: settled.dropped });
        } catch (error) {
          log.warn("renewal: open proof nonces not read yet", { error });
        }
      }
      const listed = store.agents.list().filter((row) => row.status !== "retired");
      // The agent whose proof is open goes first; while one is open, no other proof is made or sent.
      const rows = renewing ? [...listed.filter((row) => budget.lookup(row.agent_id)), ...listed.filter((row) => !budget.lookup(row.agent_id))] : listed;
      await each(rows, renewing ? 1 : AT_ONCE, async (row) => {
        try {
          if (reserved(row) && !boardAgent(row)) throw new Error("The board identity and wallet must match the dedicated pool agent.");
          if (!row.evidence) await spending({ purpose: "registration", agentId: row.agent_id }, () => finish(row));
          else {
            const state = evidenceState(row.evidence, enclave.composeHash);
            if (renewing && state === "changed" && budget.openNonces().length && !budget.lookup(row.agent_id)) return;
            // A routine refresh waits for the handback: the renewal holds the desk's nonce until then.
            if (renewing && state === "expired") return;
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
