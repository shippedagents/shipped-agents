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

// Leave room for funding fees, the separate Base approval and the desk reserve.
const CAP = 2_900_000_000_000_000n;
const PRICE = 22_500_000n;
const GAS = 150_000n;
const COUNT = 1_100;
const desk = "0xc87f1abf58b84e7507ca4ea9fc675247197e8cd2";
const registry = "0x496c356d9a266cd0b9234dd18350e04a7b64bfad";
const origin = "https://desk.shippedagents.com";
const previous = "0x198072b62b0b3879aa01234ce0fde01d98e99c59dbb3de54c9e326ebb77eaeed";
const selector = toFunctionSelector("setRuntime(uint256,string,bytes32,string,bytes32)");
const runtime = z.object({
  format: z.literal(EVIDENCE_FORMAT), type: z.literal("tdx"), chainId: z.literal(CHAIN_ID),
  identityRegistry: z.literal(IDENTITY_REGISTRY), agentId: z.string(), agentWallet: z.string(),
  binding: z.string(), composeHash: z.string(),
});
const hold = () => new DeskError(503, "release_gas", "Check the release measurement, runtime record, nonce and fee allowance before signing.");

function document(text: string) {
  try {
    return runtime.parse(JSON.parse(text));
  } catch {
    throw hold();
  }
}

export function readHandback(db: DatabaseSync, measurement: string): boolean {
  const table = db.prepare("select type from sqlite_master where name = 'release_handback' collate nocase").get();
  if (!table) return false;
  if (table.type !== "table") throw hold();
  const rows = db.prepare("select slot, measurement from release_handback limit 2").all();
  if (!rows.length) return false;
  const window = db.prepare("select slot, measurement from release_window limit 2").all();
  if (rows.length !== 1 || rows[0]?.slot !== 1 || rows[0].measurement !== measurement
    || window.length !== 1 || window[0]?.slot !== 1 || window[0].measurement !== measurement
    || db.prepare("select count(*) as n from release_gas").get()?.n !== COUNT) throw hold();
  return true;
}

type Settings = Pick<Config, "env" | "dev" | "paused" | "chainId" | "runPilot" | "engagementRegistry" | "publicUrl">;
type Reservation = { evidence: string; nonce: number; call: Hash };

/** A single measured upgrade. A lost receipt leaves its nonce and signed maximum reserved across restarts. */
export function releaseGas({ db, tx }: Pick<Store, "db" | "tx">, reads: Pick<PublicClient, "getGasPrice">,
  wallet: Address, config: Settings, { mode, composeHash }: Pick<Enclave, "mode" | "composeHash">) {
  const env = config.env ?? {};
  const marker = env.SA_RELEASE_GAS;
  if (marker === undefined) return;
  const first = Number(marker);
  if (!Number.isSafeInteger(first + COUNT) || first < 0 || !Number.isInteger(first) || String(first) !== marker
    || config.dev || config.runPilot || !config.paused || config.chainId !== CHAIN_ID || config.publicUrl !== origin
    || wallet.toLowerCase() !== desk || config.engagementRegistry?.toLowerCase() !== registry || mode !== "tdx"
    || !/^0x[0-9a-f]{64}$/.test(composeHash) || composeHash === previous || composeHash === zeroHash) throw hold();

  db.exec(`
    create table if not exists release_window (
      slot integer primary key check (slot = 1), measurement text not null, first_nonce integer not null
    );
    create table if not exists release_handback (
      slot integer primary key check (slot = 1), measurement text not null
    );
    create table if not exists release_gas (
      agent_id text primary key, nonce integer not null unique, call text not null, evidence text not null,
      kind text not null, gas integer not null check (gas > 0), wei integer not null check (wei > 0)
    );
    create index if not exists release_totals on release_gas(nonce, wei);
  `);
  const window = db.prepare("select measurement, first_nonce from release_window where slot = 1");
  const total = db.prepare("select count(*) as n, min(nonce) as lo, max(nonce) as hi, coalesce(sum(wei), 0) as spent from release_gas");
  total.setReadBigInts(true);
  function exposure() {
    const row = window.get();
    const { n, lo, hi, spent } = total.get() as Record<"n" | "lo" | "hi" | "spent", bigint>;
    if (row?.measurement !== composeHash || row.first_nonce !== first || spent > CAP || n > COUNT
      || (n && (lo !== BigInt(first) || hi !== BigInt(first) + n - 1n))) throw hold();
    return Number(n);
  }
  tx(() => {
    if (!window.get()) {
      if (db.prepare("select 1 from release_gas").get()) throw hold();
      db.prepare("insert into release_window values (1, ?, ?)").run(composeHash, first);
    }
    exposure();
    readHandback(db, composeHash);
  });

  const agent = db.prepare("select wallet, status, evidence from agents where agent_id = ?");
  const prior = db.prepare("select agent_id, call, kind, gas, evidence from release_gas where nonce = ?");
  const saved = db.prepare("select evidence, nonce, call from release_gas where agent_id = ?");
  const reserve = db.prepare("insert into release_gas (agent_id, nonce, call, evidence, kind, gas, wei) values (?, ?, ?, ?, ?, ?, ?)");
  const raise = db.prepare("update release_gas set wei = max(wei, ?) where nonce = ?");

  return {
    count: exposure,
    handedBack(measurement: string) {
      return measurement === composeHash && readHandback(db, measurement);
    },
    handback(measurement: string, resume: Pause["resume"]) {
      // Only a committed pause change can authorize a later boot to clear the Reader's allowance.
      if (db.isTransaction || measurement !== composeHash) throw hold();
      return tx(() => {
        if (exposure() !== COUNT) throw hold();
        const was = resume();
        if (!was) throw hold();
        db.prepare("insert into release_handback values (1, ?) on conflict(slot) do nothing").run(measurement);
        if (!readHandback(db, measurement)) throw hold();
        return was;
      });
    },
    lookup(agentId: string): Reservation | undefined {
      return saved.get(agentId) as Reservation | undefined;
    },
    async prepare(signer: Address, request: TransactionSerializable, exclusive = false): Promise<TransactionSerializable | PreparedSend> {
      const use = spendingNow();
      const { nonce, data, chainId, gas, type } = request;
      const home = signer.toLowerCase() === desk && chainId === CHAIN_ID;
      const known = home && nonce !== undefined && Number.isSafeInteger(nonce) ? prior.get(nonce) : undefined;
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
      if (doc.composeHash !== composeHash || doc.agentId !== id
        || doc.binding !== bindingOf(CHAIN_ID, IDENTITY_REGISTRY, BigInt(id), doc.agentWallet as Address)
        || data !== encodeFunctionData({ abi: engagementRegistryAbi, functionName: "setRuntime",
          args: [BigInt(id), mode, composeHash, `${origin}/agents/${id}/evidence.json`, hash] })) throw hold();

      const current = typeof row.evidence === "string" ? document(row.evidence) : null;
      // A routine refresh can also bind a successor wallet before rotation updates the local row.
      if (!known && use?.release === false && (row.evidence === null || current?.composeHash === composeHash)) return request;
      if ((use && use.release !== true) || current?.composeHash !== previous || current.agentId !== id || current.binding !== doc.binding
        || current.agentWallet.toLowerCase() !== row.wallet.toLowerCase() || doc.agentWallet.toLowerCase() !== row.wallet.toLowerCase()
        || typeof gas !== "bigint" || gas < 21_000n || gas > GAS
        || (type !== "legacy" && type !== "eip1559") || request.accessList?.length || request.authorizationList || request.blobs) throw hold();

      const call = keccak256(data);
      if (known && (known.call !== call || known.kind !== type || known.gas !== Number(gas))) throw hold();

      const bid = type === "legacy" ? request.gasPrice : request.maxFeePerGas;
      const tip = type === "legacy" ? 0n : request.maxPriorityFeePerGas;
      if (typeof bid !== "bigint" || bid <= 0n || typeof tip !== "bigint" || tip < 0n || tip > bid) throw hold();
      // Keep submit's full estimate margin. Each nonce has a share of the budget including any repricing.
      const share = CAP / BigInt(COUNT) / gas;
      const ceiling = share < PRICE ? share : PRICE;
      const price = bid < ceiling ? bid : ceiling;
      const priced = type === "legacy" ? { ...request, gas, gasPrice: price }
        : { ...request, gas, maxFeePerGas: price, maxPriorityFeePerGas: tip < price ? tip : price } as TransactionSerializable;
      const market = await reads.getGasPrice();
      if (typeof market !== "bigint" || market <= 0n || market > price) throw hold();
      const check = () => {
        const count = exposure();
        const fresh = agent.get(id);
        if (!fresh || fresh.status === "retired" || fresh.wallet !== row.wallet || fresh.evidence !== row.evidence) throw hold();
        const signed = db.prepare("select 1 from gas where chain_id = ? and wallet = ? and nonce = ?").get(CHAIN_ID, desk, nonce);
        if (!known) {
          if (signed || nonce !== first + count || count >= COUNT || saved.get(id)) throw hold();
          return;
        }
        const original = prior.get(nonce);
        if (original?.call !== call || original.agent_id !== id || original.evidence !== evidence
          || original.kind !== type || original.gas !== Number(gas) || !signed) throw hold();
      };
      check();
      return {
        request: priced,
        commit(send, book) {
          if (db.isTransaction || send.wallet.toLowerCase() !== desk || send.nonce !== nonce || send.chainId !== CHAIN_ID) throw hold();
          // A crash must leave either no reservation or a recoverable signed hash, never half of the pair.
          tx(() => {
            check();
            const result = known ? raise.run(gas * price, nonce) : reserve.run(id, nonce, call, evidence, type, gas, gas * price);
            if (result.changes !== 1) throw hold();
            book();
            const booked = db.prepare("select wallet, nonce from gas where chain_id = ? and tx = ?").get(CHAIN_ID, send.hash);
            if (booked?.wallet !== desk || booked.nonce !== nonce) throw hold();
            exposure();
          });
        },
      };
    },
  };
}

export type ReleaseGas = NonNullable<ReturnType<typeof releaseGas>>;
