import { keccak256, type Address, type PublicClient, type TransactionSerializable } from "viem";
import { ROBINHOOD } from "./chains.ts";
import { DeskError } from "./errors.ts";
import { spendingNow } from "./gas.ts";
import type { Store } from "./store.ts";

const CAP = 80_000_000_000_000n;
const PRICE = 25_000_000n;
const FUNDING = 200_000n * PRICE;
const PAYOUTS = 600_000n * PRICE;
const RUN = FUNDING + 500_000n * PRICE + PAYOUTS;

type Phase = "release" | "funding" | "work" | "payout";
const unavailable = () => new DeskError(503, "pilot_gas", "The pilot's network fee allowance is unavailable. The desk cannot send this transaction.");

/**
 * A single pilot in the persistent desk database. Nitro charges L1 data in gas units.
 * Keep the full signed maximum even after a timeout, revert or receipt. Only versions
 * of the same call at the same nonce share a reservation.
 */
export function pilotGas({ db, tx }: Pick<Store, "db" | "tx">, reads: Pick<PublicClient, "getGasPrice" | "getBalance">, desk: Address) {
  db.exec(`
    create table if not exists pilot_run (
      slot integer primary key check (slot = 1), task_id text not null, payment_id text not null
    );
    create table if not exists pilot_gas (
      wallet text not null, nonce integer not null, call text not null, phase text not null,
      wei integer not null check (wei > 0), primary key (wallet, nonce, call)
    );
  `);
  const run = db.prepare("select task_id, payment_id from pilot_run");
  const total = db.prepare(`select coalesce(sum(wei), 0) as spent,
    coalesce(sum(wei) filter (where phase = 'release'), 0) as release,
    coalesce(sum(wei) filter (where phase = 'funding'), 0) as funding,
    coalesce(sum(wei) filter (where phase != 'payout'), 0) as before_payout from pilot_gas`);
  total.setReadBigInts(true);
  const exposure = () => total.get() as Record<"spent" | "release" | "funding" | "before_payout", bigint>;
  const known = db.prepare("select phase from pilot_gas where wallet = ? and nonce = ? and call = ?");
  const reserve = db.prepare(`insert into pilot_gas values (?, ?, ?, ?, ?)
    on conflict (wallet, nonce, call) do update set wei = max(wei, excluded.wei)`);

  function available() {
    if (run.get()) throw new DeskError(409, "pilot_used", "The desk has already accepted its pilot run. Fixed-price runs are still available.");
    if (exposure().spent + RUN > CAP) throw unavailable();
  }

  return {
    available,
    async checkFunds() {
      const [price, balance] = await Promise.all([reads.getGasPrice(), reads.getBalance({ address: desk, blockTag: "pending" })]);
      if (price <= 0n || price > PRICE || balance < RUN) throw unavailable();
    },
    /** Called inside the same transaction that takes the quote and records the payment. */
    admit(taskId: string, paymentId: string) {
      available();
      db.prepare("insert into pilot_run values (1, ?, ?)").run(taskId, paymentId);
    },
    async prepare(wallet: Address, request: TransactionSerializable): Promise<TransactionSerializable> {
      const use = spendingNow();
      const pilot = run.get();
      const call = request.to && `${request.to.toLowerCase()}:${keccak256(request.data ?? "0x")}`;
      const address = wallet.toLowerCase();
      const { nonce, gas, chainId } = request;
      // A replacement may be signed after a restart, outside the original async context.
      const prior = chainId === ROBINHOOD && call && nonce !== undefined && known.get(address, nonce, call);
      let phase: Phase | undefined;
      if (prior) phase = prior.phase as Phase;
      else if (use?.release) phase = "release";
      else if (use?.paymentId && use.paymentId === pilot?.payment_id) phase = "funding";
      else if (use?.taskId && use.taskId === pilot?.task_id) phase = use.purpose === "till" ? "payout" : "work";
      else return request;

      if (chainId !== ROBINHOOD || !call || !gas || gas < 0n || nonce === undefined || !Number.isSafeInteger(nonce) || nonce < 0 || request.value) throw unavailable();
      if (request.type !== "legacy" && request.type !== "eip1559") throw unavailable();
      const bid = request.type === "legacy" ? request.gasPrice : request.maxFeePerGas;
      if (!bid || bid < 0n) throw unavailable();
      const price = bid < PRICE ? bid : PRICE;
      if (bid > PRICE) {
        const market = await reads.getGasPrice();
        if (market <= 0n || market > PRICE) throw unavailable();
      }
      const wei = gas * price;
      if (wei > CAP) throw unavailable();
      tx(() => {
        reserve.run(address, nonce, call, phase, wei);
        const sums = exposure();
        if (sums.spent > CAP || sums.funding > FUNDING) throw unavailable();
        // Once paid, even a failed engagement must leave all three till movements funded.
        if (run.get() && (sums.release + RUN > CAP || sums.before_payout + PAYOUTS > CAP)) throw unavailable();
      });
      if (request.type === "legacy") return { ...request, gasPrice: price };
      const tip = request.maxPriorityFeePerGas ?? 0n;
      return { ...request, maxFeePerGas: price, maxPriorityFeePerGas: tip < price ? tip : price } as TransactionSerializable;
    },
  };
}

export type PilotGas = ReturnType<typeof pilotGas>;
