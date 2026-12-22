import type { DatabaseSync } from "node:sqlite";
import { encodeFunctionData, keccak256, toFunctionSelector, zeroHash, type Address, type Hash, type PublicClient, type TransactionSerializable } from "viem";
import { z } from "zod";
import { CHAIN_ID, IDENTITY_REGISTRY, type PreparedSend } from "./chain.ts";
import type { Config } from "./config.ts";
import type { Enclave } from "./enclave.ts";
import { DeskError } from "./errors.ts";
import { EVIDENCE_FORMAT, evidenceHashOf } from "./evidence.ts";
import { spendingNow } from "./gas.ts";
import type { Pause } from "./pause.ts";
import { bindingOf, engagementRegistryAbi } from "./registry.ts";
import type { Store } from "./store.ts";

/** The most gas one proof may be sent with: setRuntime takes about 72,500 on Robinhood Chain, and a send adds a quarter. */
const MAX_GAS = 150_000n;
/** A proof bids twice the current base fee plus its tip, so the base fee can double before the node refuses it. */
const HEADROOM = 2n;
/** A bid less than a quarter over the base fee is held rather than signed: a small rise would see it refused. */
const LEAST = { num: 5n, den: 4n };
/** A replacement at the same nonce bids at least a tenth more than the highest version there, as nodes require. */
const BUMP = { num: 11n, den: 10n };
/** Mined reverts one agent may take before the renewal stops retrying it and leaves it to the operator. */
export const REVERTS = 2;

const selector = toFunctionSelector("setRuntime(uint256,string,bytes32,string,bytes32)");
const address = z.string().regex(/^0x[0-9a-fA-F]{40}$/).transform((a) => a.toLowerCase() as Address);
const digest = z.string().regex(/^0x[0-9a-f]{64}$/).refine((h) => h !== zeroHash).transform((h) => h as Hash);
// Kept within SQLite's 64-bit integers: no renewal commits anything near a whole ether.
const wei = z.string().regex(/^[1-9]\d{0,17}$/).transform(BigInt);

/**
 * `SA_RELEASE_GAS`: one measured fleet renewal, as a JSON object. `firstNonce` is the desk's next nonce on two readers
 * when the release boots; `wallet` and `registry` the desk and its Engagement Registry; `previous` the measurements an
 * agent's proof may be renewed from; `agents` the fleet and `wallets` the sealed backup's wallet count; `capWei` the
 * most the renewal may commit in total and `txWei` the most one signed version may.
 */
export const releaseSettings = z
  .strictObject({
    firstNonce: z.int().nonnegative().max(2 ** 40),
    wallet: address,
    registry: address,
    previous: z.array(digest).min(1).max(8).refine((list) => new Set(list).size === list.length),
    agents: z.int().positive().max(100_000),
    wallets: z.int().positive().max(100_010),
    capWei: wei,
    txWei: wei,
  })
  .refine((s) => s.txWei <= s.capWei && s.wallets >= s.agents + 2);
export type ReleaseSettings = z.infer<typeof releaseSettings>;

const hold = () => new DeskError(503, "release_gas", "Check the release measurement, runtime record, nonce and fee allowance before signing.");

/** The renewal `SA_RELEASE_GAS` describes, or undefined when it is not set. */
export function readReleaseSettings(value: string | undefined): ReleaseSettings | undefined {
  if (value === undefined) return undefined;
  try {
    return releaseSettings.parse(JSON.parse(value));
  } catch {
    throw new DeskError(503, "release_gas", "SA_RELEASE_GAS is a JSON object with firstNonce, wallet, registry, previous, agents, wallets, capWei and txWei.");
  }
}

const runtime = z.object({
  format: z.literal(EVIDENCE_FORMAT), type: z.literal("tdx"), chainId: z.literal(CHAIN_ID),
  identityRegistry: z.literal(IDENTITY_REGISTRY), agentId: z.string(), agentWallet: z.string(),
  binding: z.string(), composeHash: z.string(),
});

function document(text: string) {
  try {
    return runtime.parse(JSON.parse(text));
  } catch {
    throw hold();
  }
}

/** How a signed version of a proof stands. Only `signed` can still be broadcast by this desk. */
export type SendState = "signed" | "refused" | "freed" | "mined" | "reverted" | "dropped";

export interface SendRow {
  hash: Hash;
  measurement: Hash;
  agent_id: string;
  nonce: number;
  call: Hash;
  evidence: string;
  kind: "legacy" | "eip1559";
  gas: number;
  wei: bigint;
  state: SendState;
  spent: bigint | null;
  block: number | null;
  at: number;
}

/** An agent's proof that may still land: every version this desk signed at its one open nonce. */
export interface Outstanding {
  agentId: string;
  measurement: Hash;
  nonce: number;
  call: Hash;
  evidence: string;
  hashes: Hash[];
  /** When the newest version was signed. */
  at: number;
}

export interface Landed {
  hash: Hash;
  status: "success" | "reverted";
  spent: bigint;
  blockNumber: bigint;
  blockHash: Hash;
}

const SCHEMA = `
  create table if not exists renewal_window (
    measurement text primary key, first_nonce integer not null check (first_nonce >= 0), opened_at integer not null,
    handed_back integer
  );
  create table if not exists renewal_sends (
    hash text primary key, measurement text not null, agent_id text not null, nonce integer not null check (nonce >= 0),
    call text not null, evidence text not null, kind text not null check (kind in ('legacy', 'eip1559')),
    gas integer not null check (gas > 0), wei integer not null check (wei > 0),
    state text not null check (state in ('signed', 'refused', 'freed', 'mined', 'reverted', 'dropped')),
    spent integer check (spent is null or spent >= 0), block integer, at integer not null
  );
  create index if not exists renewal_nonces on renewal_sends(nonce, state);
  create index if not exists renewal_agents on renewal_sends(agent_id, state);
  create unique index if not exists renewal_landed on renewal_sends(nonce) where state in ('mined', 'reverted');
`;

const table = (db: DatabaseSync, name: string) => {
  const entry = db.prepare("select type from sqlite_master where name = ? collate nocase").get(name);
  if (entry && entry.type !== "table") throw hold();
  return !!entry;
};

/** Whether `measurement`'s renewal was handed back: every proof landed and the pause lifted in one commit. */
export function readHandback(db: DatabaseSync, measurement: string): boolean {
  if (table(db, "renewal_window")) {
    const row = db.prepare("select handed_back from renewal_window where measurement = ?").get(measurement);
    if (row && row.handed_back !== null) return true;
  }
  // A desk that ran the single-slot renewal before this one: its marker counts only beside its whole, unbroken window.
  if (!table(db, "release_handback")) return false;
  const rows = db.prepare("select slot, measurement from release_handback limit 2").all();
  if (!rows.length) return false;
  const window = table(db, "release_window") ? db.prepare("select slot, measurement, first_nonce from release_window limit 2").all() : [];
  const span = table(db, "release_gas") ? db.prepare("select count(*) as n, min(nonce) as lo, max(nonce) as hi from release_gas").get() : undefined;
  if (rows.length !== 1 || rows[0]?.slot !== 1 || rows[0].measurement !== measurement || window.length !== 1 || window[0]?.slot !== 1
    || window[0].measurement !== measurement || !span?.n || span.lo !== window[0].first_nonce || span.hi !== Number(span.lo) + Number(span.n) - 1) throw hold();
  return true;
}

/**
 * Brings the reservations of the single-slot renewal over, once: a version whose nonce is at or above the new first nonce
 * may still be open, so it is kept as signed until two readers settle it. Those below it are history.
 */
function adopt(db: DatabaseSync, first: number, desk: Address) {
  if (!table(db, "release_gas") || !table(db, "release_window") || !table(db, "gas")) return;
  const window = db.prepare("select measurement from release_window where slot = 1").get();
  if (typeof window?.measurement !== "string") return;
  const rows = db.prepare("select agent_id, nonce, call, evidence, kind, gas, wei from release_gas where nonce >= ? order by nonce");
  rows.setReadBigInts(true);
  const versions = db.prepare("select tx, at from gas where chain_id = ? and wallet = ? and nonce = ?");
  const insert = db.prepare(`insert into renewal_sends (hash, measurement, agent_id, nonce, call, evidence, kind, gas, wei, state, at)
    values (?, ?, ?, ?, ?, ?, ?, ?, ?, 'signed', ?) on conflict(hash) do nothing`);
  for (const row of rows.all(first)) {
    const nonce = Number(row.nonce);
    const hashes = versions.all(CHAIN_ID, desk, nonce);
    if (!hashes.length) throw hold();
    for (const version of hashes) {
      insert.run(String(version.tx), window.measurement, String(row.agent_id), nonce, String(row.call), String(row.evidence),
        String(row.kind), Number(row.gas), row.wei as bigint, Number(version.at));
    }
  }
}

type Settings = Pick<Config, "env" | "dev" | "paused" | "chainId" | "runPilot" | "engagementRegistry" | "publicUrl">;
type Reads = Pick<PublicClient, "getGasPrice" | "getBlock">;

/**
 * A measured fleet renewal's gas: every version of every proof is booked with its signed maximum before broadcast, and
 * settled at what it cost once two readers agree on its receipt. The total committed never passes `capWei` and no version
 * passes `txWei`. Nonces run on from `firstNonce` without a gap; a nonce the node refused or never saw goes back to the
 * renewal, and a version that may still land keeps its agent on that nonce.
 */
export function releaseGas({ db, tx }: Pick<Store, "db" | "tx">, reads: Reads, wallet: Address, config: Settings,
  { mode, composeHash }: Pick<Enclave, "mode" | "composeHash">, clock = () => Math.floor(Date.now() / 1000)) {
  const env = config.env ?? {};
  const settings = readReleaseSettings(env.SA_RELEASE_GAS);
  if (!settings) return;
  const { firstNonce: first, wallet: desk, registry, previous, agents, capWei, txWei } = settings;
  const measurement = composeHash.toLowerCase() as Hash;
  if (config.dev || config.runPilot || !config.paused || config.chainId !== CHAIN_ID || !config.publicUrl
    || wallet.toLowerCase() !== desk || config.engagementRegistry?.toLowerCase() !== registry || mode !== "tdx"
    || !/^0x[0-9a-f]{64}$/.test(composeHash) || previous.includes(measurement) || measurement === zeroHash) throw hold();
  const origin = config.publicUrl.replace(/\/$/, "");

  db.exec(SCHEMA);
  const window = db.prepare("select first_nonce, handed_back from renewal_window where measurement = ?");
  tx(() => {
    const row = window.get(measurement);
    if (!row) {
      db.prepare("insert into renewal_window (measurement, first_nonce, opened_at) values (?, ?, ?)").run(measurement, first, clock());
      adopt(db, first, desk);
    } else if (row.first_nonce !== first) throw hold();
  });

  const byHash = db.prepare("select * from renewal_sends where hash = ?");
  const at = db.prepare("select * from renewal_sends where nonce = ? order by at, hash");
  const agentRows = db.prepare("select * from renewal_sends where agent_id = ? order by nonce, at, hash");
  for (const statement of [byHash, at, agentRows]) statement.setReadBigInts(true);
  // A nonce used with no receipt of ours on two readers may still have been one of ours that a reader could not show,
  // so its dropped versions keep counting at their highest bid.
  const exposureQuery = db.prepare(`select coalesce(sum(cost), 0) as total from (
      select coalesce(max(case when state in ('mined', 'reverted') then spent end),
        max(case when state in ('signed', 'refused', 'freed', 'dropped') then wei end), 0) as cost
      from renewal_sends where nonce >= ? group by nonce)`);
  exposureQuery.setReadBigInts(true);
  const spentQuery = db.prepare("select coalesce(sum(spent), 0) as total from renewal_sends where nonce >= ? and state in ('mined', 'reverted')");
  spentQuery.setReadBigInts(true);
  const consumed = db.prepare(`select count(distinct nonce) as n, max(nonce) as hi from renewal_sends
    where nonce >= ? and state in ('signed', 'mined', 'reverted', 'dropped')`);
  const openNonces = db.prepare("select distinct nonce from renewal_sends where state = 'signed' order by nonce");
  const unsettledNonces = db.prepare("select distinct nonce from renewal_sends where state in ('signed', 'refused', 'freed') order by nonce");
  const renewedCount = db.prepare("select count(distinct agent_id) as n from renewal_sends where measurement = ? and state = 'mined'");
  const agent = db.prepare("select wallet, status, evidence from agents where agent_id = ?");
  const booked = db.prepare("select wallet, nonce from gas where chain_id = ? and tx = ?");

  const rowOf = (raw: Record<string, unknown>): SendRow => ({
    hash: raw.hash as Hash, measurement: raw.measurement as Hash, agent_id: String(raw.agent_id), nonce: Number(raw.nonce),
    call: raw.call as Hash, evidence: String(raw.evidence), kind: raw.kind as SendRow["kind"], gas: Number(raw.gas),
    wei: BigInt(raw.wei as number | bigint), state: raw.state as SendState,
    spent: raw.spent === null || raw.spent === undefined ? null : BigInt(raw.spent as number | bigint),
    block: raw.block === null || raw.block === undefined ? null : Number(raw.block), at: Number(raw.at),
  });
  const rowsAt = (nonce: number) => at.all(nonce).map(rowOf);
  const rowsFor = (agentId: string) => agentRows.all(agentId).map(rowOf);

  /**
   * What the renewal has committed: a settled nonce at its receipt's cost, any other at its highest signed version,
   * a nonce used without a receipt of ours included.
   */
  const exposure = () => (exposureQuery.get(first) as { total: bigint }).total;

  /** The next nonce the renewal takes, and the one it has open, if any. A gap in the run holds everything. */
  function sequence() {
    const { n, hi } = consumed.get(first) as { n: number; hi: number | null };
    if (n && hi !== first + n - 1) throw hold();
    const open = openNonces.all().map((r) => Number(r.nonce));
    if (open.length > 1 || (open.length === 1 && open[0] !== hi && open[0]! >= first)) throw hold();
    return { next: first + n, open: open[0] ?? null };
  }

  function outstanding(agentId: string): Outstanding | undefined {
    const open = rowsFor(agentId).filter((r) => r.state === "signed");
    if (!open.length) return undefined;
    const { nonce, call, evidence, measurement: from } = open[0]!;
    // Never two live proofs on different nonces, or different calls at one, for one agent.
    if (open.some((r) => r.nonce !== nonce || r.call !== call || r.evidence !== evidence || r.measurement !== from)) throw hold();
    return { agentId, measurement: from, nonce, call, evidence, hashes: open.map((r) => r.hash), at: Math.max(...open.map((r) => r.at)) };
  }

  const renewed = (agentId: string) => rowsFor(agentId).some((r) => r.measurement === measurement && r.state === "mined");
  const reverts = (agentId: string) => rowsFor(agentId).filter((r) => r.measurement === measurement && r.state === "reverted").length;

  function status() {
    const open = openNonces.all().map((r) => Number(r.nonce));
    return {
      measurement, firstNonce: first, agents, capWei: String(capWei), txWei: String(txWei),
      committedWei: String(exposure()), spentWei: String((spentQuery.get(first) as { total: bigint }).total),
      renewed: (renewedCount.get(measurement) as { n: number }).n,
      open: open.map((nonce) => {
        const rows = rowsAt(nonce).filter((r) => r.state === "signed");
        return { nonce, agentId: rows[0]?.agent_id ?? null, measurement: rows[0]?.measurement ?? null, versions: rows.map((r) => r.hash), signedAt: Math.max(...rows.map((r) => r.at)) };
      }),
      reverted: db.prepare("select agent_id, count(*) as n from renewal_sends where measurement = ? and state = 'reverted' group by agent_id order by agent_id").all(measurement)
        .map((r) => ({ agentId: String(r.agent_id), reverts: Number(r.n) })),
      handedBack: window.get(measurement)?.handed_back !== null,
    };
  }

  return {
    settings,
    measurement,
    /** Agents whose proof for this measurement landed. */
    count: () => (renewedCount.get(measurement) as { n: number }).n,
    /** Nonces with a version that may still land, oldest first. */
    openNonces: () => openNonces.all().map((r) => Number(r.nonce)),
    /**
     * Nonces with a version no receipt has settled, freed and refused ones too: such a version cannot be broadcast by this
     * desk any more, but only a receipt or a used nonce on two readers says it never landed.
     */
    unsettledNonces: () => unsettledNonces.all().map((r) => Number(r.nonce)),
    /** Every version signed at `nonce`, in any state. */
    versionsAt: (nonce: number) => rowsAt(nonce),
    /** Every version signed for one agent, in any state. */
    versionsFor: (agentId: string) => rowsFor(agentId),
    exposure,
    status,
    lookup: outstanding,
    renewed,
    reverts,
    /** The documents this agent was sent with for this measurement, for a registry that already holds one of them. */
    documents: (agentId: string) => [...new Set(rowsFor(agentId).filter((r) => r.measurement === measurement).map((r) => r.evidence))],
    /** The landed version of this agent's proof for this measurement. */
    landed: (agentId: string) => rowsFor(agentId).find((r) => r.measurement === measurement && r.state === "mined"),
    handedBack(at: string) {
      const row = window.get(measurement);
      return at === measurement && !!row && row.handed_back !== null;
    },
    handback(at: string, complete: () => boolean, resume: Pause["resume"]) {
      // Only a committed pause change can authorize a later boot to clear the Reader's allowance.
      if (db.isTransaction || at !== measurement) throw hold();
      return tx(() => {
        if (openNonces.all().length || !complete()) throw hold();
        const was = resume();
        if (!was) throw hold();
        const done = db.prepare("update renewal_window set handed_back = coalesce(handed_back, ?) where measurement = ?").run(clock(), measurement);
        if (done.changes !== 1 || !readHandback(db, measurement)) throw hold();
        return was;
      });
    },
    /** The node refused this version at broadcast and said it does not hold it: its nonce goes back to the renewal. */
    refused(hash: Hash) {
      return Number(db.prepare("update renewal_sends set state = 'refused' where hash = ? and state = 'signed'").run(hash.toLowerCase()).changes) === 1;
    },
    /**
     * Two readers show none of `read` and the nonce unused, past every wait that could still broadcast them. Frees them
     * only while they are still every live version there: one signed since the read is left, and so is the nonce.
     */
    free(nonce: number, read: readonly Hash[]) {
      return tx(() => {
        const live = rowsAt(nonce).filter((r) => r.state === "signed");
        const seen = new Set(read.map((h) => h.toLowerCase()));
        if (!live.length || live.some((r) => !seen.has(r.hash))) return 0;
        const free = db.prepare("update renewal_sends set state = 'freed' where hash = ? and state = 'signed'");
        return live.reduce((n, r) => n + Number(free.run(r.hash).changes), 0);
      });
    },
    /**
     * Two readers show the nonce used and no receipt of ours: none of its versions can land any more, and they stay
     * counted against the cap at their highest bid.
     */
    drop(nonce: number) {
      return Number(db.prepare("update renewal_sends set state = 'dropped' where nonce = ? and state in ('signed', 'refused', 'freed')").run(nonce).changes);
    },
    /** Two readers agree this version landed at `nonce`: it is booked at its cost and every other version there is dropped. */
    settle(nonce: number, landed: Landed): SendRow {
      return tx(() => {
        const raw = byHash.get(landed.hash.toLowerCase());
        if (!raw) throw hold();
        const row = rowOf(raw);
        if (row.nonce !== nonce || landed.spent < 0n || landed.spent > row.wei) throw hold();
        const state = landed.status === "success" ? "mined" : "reverted";
        if (row.state === "mined" || row.state === "reverted") {
          if (row.state !== state || row.spent !== landed.spent) throw hold();
          return row;
        }
        const block = Number(landed.blockNumber);
        db.prepare("update renewal_sends set state = ?, spent = ?, block = ? where hash = ?").run(state, landed.spent, block, row.hash);
        db.prepare("update renewal_sends set state = 'dropped' where nonce = ? and hash != ? and state in ('signed', 'refused', 'freed')").run(nonce, row.hash);
        return { ...row, state, spent: landed.spent, block };
      });
    },
    async prepare(signer: Address, request: TransactionSerializable, exclusive = false): Promise<TransactionSerializable | PreparedSend> {
      const use = spendingNow();
      const { nonce, data, chainId, type } = request;
      const gas = request.gas;
      const home = signer.toLowerCase() === desk && chainId === CHAIN_ID;
      const live = home && nonce !== undefined && Number.isSafeInteger(nonce) ? rowsAt(nonce).filter((r) => r.state === "signed") : [];
      const known = live[0];
      if (exclusive && !known && use?.release !== true) throw hold();
      if (!known && !use?.release && data?.slice(0, 10).toLowerCase() !== selector) return request;
      if (!home || request.to?.toLowerCase() !== registry || !data || request.value
        || nonce === undefined || !Number.isSafeInteger(nonce) || nonce < first) throw hold();
      const id = known?.agent_id ?? use?.agentId;
      if (typeof id !== "string" || !/^[1-9]\d{0,77}$/.test(id)) throw hold();
      const row = agent.get(id);
      if (!row || row.status === "retired" || typeof row.wallet !== "string") throw hold();
      // A replacement may have lost its async context. Only an exact persisted call can use that path.
      const evidence = known?.evidence ?? use?.evidence;
      if (typeof evidence !== "string") throw hold();
      const hash = evidenceHashOf(evidence);
      if (use && (use.purpose !== "evidence" || use.agentId !== id || use.taskId || use.paymentId
        || use.evidence !== evidence || use.evidenceHash !== hash)) throw hold();
      const doc = document(evidence);
      if (doc.composeHash !== measurement || doc.agentId !== id
        || doc.binding !== bindingOf(CHAIN_ID, IDENTITY_REGISTRY, BigInt(id), doc.agentWallet as Address)
        || data !== encodeFunctionData({ abi: engagementRegistryAbi, functionName: "setRuntime",
          args: [BigInt(id), mode, composeHash, `${origin}/agents/${id}/evidence.json`, hash] })) throw hold();

      const current = typeof row.evidence === "string" ? document(row.evidence) : null;
      // A routine refresh can also bind a successor wallet before rotation updates the local row.
      if (!known && use?.release === false && (row.evidence === null || current?.composeHash === measurement)) return request;
      if ((use && use.release !== true) || !current || !previous.includes(current.composeHash as Hash) || current.agentId !== id
        || current.binding !== doc.binding || current.agentWallet.toLowerCase() !== row.wallet.toLowerCase()
        || doc.agentWallet.toLowerCase() !== row.wallet.toLowerCase()
        || typeof gas !== "bigint" || gas < 21_000n || gas > MAX_GAS
        || (type !== "legacy" && type !== "eip1559") || request.accessList?.length || request.authorizationList || request.blobs) throw hold();

      const call = keccak256(data);
      if (live.some((r) => r.agent_id !== id || r.call !== call || r.evidence !== evidence)) throw hold();
      const tip = type === "legacy" ? 0n : request.maxPriorityFeePerGas ?? 0n;
      if (typeof tip !== "bigint" || tip < 0n) throw hold();

      // The bid follows the chain, never the caller: twice the base fee plus the tip, and a tenth over any version it replaces.
      const [price, head] = await Promise.all([reads.getGasPrice(), reads.getBlock({ blockTag: "latest" })]);
      const base = head.baseFeePerGas ?? 0n;
      const market = price > base ? price : base;
      if (typeof market !== "bigint" || market <= 0n) throw hold();
      const highest = live.reduce((max, r) => (r.wei / BigInt(r.gas) > max ? r.wei / BigInt(r.gas) : max), 0n);
      const floor = highest ? (highest * BUMP.num) / BUMP.den + 1n : 0n;
      const ceiling = txWei / gas;
      const tipped = tip < market ? tip : market;
      const fresh = HEADROOM * market + tipped;
      const wanted = fresh > floor ? fresh : floor;
      const bid = wanted < ceiling ? wanted : ceiling;
      if (bid < floor || bid * LEAST.den < market * LEAST.num || bid * gas > txWei) throw hold();
      const priced = (type === "legacy" ? { ...request, gas, gasPrice: bid }
        : { ...request, gas, maxFeePerGas: bid, maxPriorityFeePerGas: tipped < bid ? tipped : bid }) as TransactionSerializable;
      const cost = bid * gas;

      const check = () => {
        const fresh = agent.get(id);
        if (!fresh || fresh.status === "retired" || fresh.wallet !== row.wallet || fresh.evidence !== row.evidence) throw hold();
        const now = rowsAt(nonce).filter((r) => r.state === "signed");
        if (now.length !== live.length || now.some((r, i) => r.hash !== live[i]!.hash)) throw hold();
        const { next, open } = sequence();
        if (known) {
          if (open !== nonce) throw hold();
        } else {
          const mine = outstanding(id);
          if (mine || open !== null || nonce !== next || renewed(id) || reverts(id) >= REVERTS
            || (renewedCount.get(measurement) as { n: number }).n >= agents) throw hold();
        }
        const unsettled = rowsAt(nonce).filter((r) => r.state === "signed" || r.state === "refused" || r.state === "freed");
        const held = unsettled.reduce((max, r) => (r.wei > max ? r.wei : max), 0n);
        if (exposure() - held + (cost > held ? cost : held) > capWei) throw hold();
      };
      check();
      return {
        request: priced,
        commit(send, book) {
          if (db.isTransaction || send.wallet.toLowerCase() !== desk || send.nonce !== nonce || send.chainId !== CHAIN_ID) throw hold();
          // A crash must leave either no reservation or a recoverable signed hash, never half of the pair.
          tx(() => {
            check();
            db.prepare(`insert into renewal_sends (hash, measurement, agent_id, nonce, call, evidence, kind, gas, wei, state, at)
              values (?, ?, ?, ?, ?, ?, ?, ?, ?, 'signed', ?)`)
              .run(send.hash.toLowerCase(), measurement, id, nonce, call, evidence, type, Number(gas), cost, clock());
            book();
            const entry = booked.get(CHAIN_ID, send.hash.toLowerCase());
            if (entry?.wallet !== desk || entry.nonce !== nonce) throw hold();
            if (exposure() > capWei) throw hold();
          });
        },
      };
    },
  };
}

export type ReleaseGas = NonNullable<ReturnType<typeof releaseGas>>;
