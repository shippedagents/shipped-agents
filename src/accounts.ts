import type { DatabaseSync, StatementSync } from "node:sqlite";
import { formatUnits, getAddress, keccak256, parseUnits, stringToBytes, TransactionReceiptNotFoundError, type Address, type Hash, type TransactionReceipt } from "viem";
import { caip10, DEEDS, on, USDG, type Chains, type Meter, type SignedSend } from "./chain.ts";
import { assetOf, chainRegistry, type Registry } from "./chains.ts";
import type { Config } from "./config.ts";
import { spendingNow, type GasPurpose } from "./gas.ts";
import type { Authorized, Books } from "./ledger.ts";
import { silent, type Logger } from "./log.ts";
import { NATIVE } from "./policy.ts";
import type { PublicTerms } from "./quote.ts";
import type { Product, Store, TaskRow } from "./store.ts";
import { PART_REFUND_PURPOSE, PART_REFUND_TAKEN } from "./refund.ts";
import { takenBy } from "./refunds.ts";
import { ofKey } from "./subagents/table.ts";

/**
 * The gas every transaction this process signs cost, one row per signed version: written as it is signed, completed
 * from its receipt. Of the versions that share a wallet's nonce only one can be mined; the others end as `replaced`,
 * and a version whose nonce went to a transaction never booked here ends as `dropped`. Only mined rows cost anything,
 * reverted ones included.
 */
export type GasState = "sent" | "mined" | "replaced" | "dropped";

export interface GasRow {
  chain_id: number;
  tx: string;
  wallet: string;
  nonce: number;
  purpose: GasPurpose | "other";
  task_id: string | null;
  agent_id: string | null;
  state: GasState;
  reverted: number;
  gas_used: string | null;
  price: string | null;
  l1_fee: string | null;
  /** In wei: gas used at the effective price, plus the L1 data fee a rollup's receipt states. */
  fee: string | null;
  block: number | null;
  /** When the version was signed, unix seconds. */
  at: number;
}

const GAS_SCHEMA = `
create table if not exists gas (
  chain_id integer not null, tx text not null, wallet text not null, nonce integer not null, purpose text not null,
  task_id text, agent_id text, state text not null, reverted integer not null default 0, gas_used text, price text,
  l1_fee text, fee text, block integer, at integer not null, primary key (chain_id, tx)
);
create index if not exists gas_state on gas(state, at);
create index if not exists gas_nonce on gas(chain_id, wallet, nonce);
create index if not exists gas_task on gas(task_id);
create index if not exists gas_at on gas(at);
create table if not exists job_settlements (
  task_id text primary key, job_id text not null, price text not null, bond text not null, credit text not null,
  revenue text not null, bond_back text not null, reviewer_fee text not null, registry_fee text not null,
  bond_fee text not null, at integer not null
);
`;

/** How long a send is left to its own receipt wait before `reconcile` reads its receipt itself. */
const SETTLE_AFTER = 30;

const now = () => Math.floor(Date.now() / 1000);

export function gasBook(db: DatabaseSync, { log = silent, clock = now }: { log?: Logger; clock?: () => number } = {}) {
  db.exec(GAS_SCHEMA);
  const columns = db.prepare("pragma table_info(job_settlements)").all();
  if (!columns.some((c) => c.name === "part_refund")) db.exec("alter table job_settlements add column part_refund text not null default '0'");
  if (!columns.some((c) => c.name === "wallet")) db.exec("alter table job_settlements add column wallet text");
  const run = (sql: string, ...args: (string | number | null)[]) => db.prepare(sql).run(...args);
  const all = <T>(sql: string, ...args: (string | number | null)[]) => db.prepare(sql).all(...args) as T[];

  // The split can be booked before the sweep, and a paid task can still await the acceptance depth.
  let returned: StatementSync | undefined;
  function bondReturned(entry: Authorized): boolean {
    if (!entry.scope.startsWith("task:") || !entry.bondWallet || !entry.client || entry.to !== DEEDS || entry.asset !== USDG) return false;
    returned ??= db.prepare(`
      select s.credit, s.part_refund, s.revenue, s.price, q.id, q.terms, q.terms_hash
      from tasks t join job_settlements s on s.task_id = t.id and s.job_id = t.job_id
      join agents a on a.agent_id = t.agent_id and lower(a.wallet) = lower(s.wallet)
      join quotes q on q.id = t.quote_id and q.agent_id = t.agent_id and lower(q.client) = lower(t.client)
      where t.id = ? and t.agent_id = ? and lower(t.client) = ? and lower(s.wallet) = ?
        and q.status = 'accepted' and q.product = 'job' and t.signature is not null and t.product = 'job'
        and t.state = 'paid' and t.outcome = 'accepted' and t.earned = 1 and t.released_at is not null
        and t.funded_at is not null and t.bond_seq is null
        and s.bond = ? and s.bond_back = s.bond and s.at >= ?
        and not exists (select 1 from part_refunds r where r.task_id = t.id and r.state not in ('void', 'paid'))`);
    const row = returned.get(entry.scope.slice(5), entry.agentId, entry.client.toLowerCase(), entry.bondWallet.toLowerCase(), entry.amount, entry.at);
    if (!row || typeof row.terms !== "string" || keccak256(stringToBytes(row.terms)) !== row.terms_hash) return false;
    const terms = JSON.parse(row.terms) as PublicTerms;
    if (terms.product !== "job" || terms.quoteId !== row.id || terms.agentId !== entry.agentId || terms.agentWallet !== entry.bondWallet
      || terms.client.toLowerCase() !== entry.client.toLowerCase() || terms.review?.workerBond !== entry.amount
      || terms.price.asset !== caip10(USDG, entry.chainId) || terms.price.amount !== row.price) return false;
    // The full bond must remain after the refund and revenue sweep.
    const amounts = [row.credit, row.part_refund, row.revenue];
    if (!amounts.every((n) => typeof n === "string" && /^(0|[1-9]\d{0,77})$/.test(n))) return false;
    return BigInt(String(row.credit)) === BigInt(entry.amount) + BigInt(String(row.part_refund)) + BigInt(String(row.revenue));
  }

  function landed(chainId: number, receipt: TransactionReceipt) {
    const l1 = (receipt as { l1Fee?: bigint | string | null }).l1Fee;
    const l1Fee = l1 === undefined || l1 === null ? 0n : BigInt(l1);
    const fee = receipt.gasUsed * receipt.effectiveGasPrice + l1Fee;
    const tx = receipt.transactionHash.toLowerCase();
    const mined = run("update gas set state = 'mined', reverted = ?, gas_used = ?, price = ?, l1_fee = ?, fee = ?, block = ? where chain_id = ? and tx = ?", receipt.status === "success" ? 0 : 1, receipt.gasUsed.toString(), receipt.effectiveGasPrice.toString(), l1Fee.toString(), fee.toString(), Number(receipt.blockNumber), chainId, tx);
    // A stop between the two leaves the other versions sent; `reconcile` finds the mined one and finishes the job.
    if (Number(mined.changes) === 1) run("update gas set state = 'replaced' where chain_id = ? and wallet = (select wallet from gas where chain_id = ? and tx = ?) and nonce = (select nonce from gas where chain_id = ? and tx = ?) and tx != ? and state = 'sent'", chainId, chainId, tx, chainId, tx, tx);
  }

  const meter: Meter = {
    signed({ hash, chainId, wallet, nonce }: SignedSend) {
      const use = spendingNow();
      try {
        run("insert into gas (chain_id, tx, wallet, nonce, purpose, task_id, agent_id, state, at) values (?, ?, ?, ?, ?, ?, ?, 'sent', ?) on conflict do nothing", chainId, hash.toLowerCase(), wallet.toLowerCase(), nonce, use?.purpose ?? "other", use?.taskId ?? null, use?.agentId ?? null, clock());
      } catch (error) {
        if (use?.release && use.evidence) throw error;
        log.warn("gas: a signed transaction was not booked", { tx: hash, error });
      }
    },
    repriced(chainId, next, replaced) {
      // A replacement is the same transaction: its gas is booked for what the version it replaces was sent for.
      try {
        run("update gas set purpose = r.purpose, task_id = r.task_id, agent_id = r.agent_id from (select purpose, task_id, agent_id from gas where chain_id = ? and tx = ?) as r where chain_id = ? and tx = ?", chainId, replaced.toLowerCase(), chainId, next.toLowerCase());
      } catch (error) {
        log.warn("gas: a repriced transaction was not booked", { tx: next, error });
      }
    },
    landed(chainId, receipt) {
      try {
        landed(chainId, receipt);
      } catch (error) {
        log.warn("gas: a receipt was not booked", { tx: receipt.transactionHash, error });
      }
    },
  };

  /**
   * Completes rows whose receipt no send path read: Shipped's SDK and the till wait on clients of their own, and a
   * restart loses whatever was waiting. The wallet's nonce is read before the receipts, so a version mined in between
   * is still found by its receipt. A chain that cannot be read leaves its rows for the next pass.
   */
  async function reconcile(chains: Chains, { limit = 200 } = {}) {
    const open = all<GasRow>("select * from gas where state = 'sent' and at <= ? order by at limit ?", clock() - SETTLE_AFTER, limit);
    const groups = new Map<string, GasRow[]>();
    for (const row of open) {
      const key = `${row.chain_id}:${row.wallet}:${row.nonce}`;
      groups.set(key, [...(groups.get(key) ?? []), row]);
    }
    for (const rows of groups.values()) {
      const { chain_id: chainId, wallet, nonce } = rows[0]!;
      const reads = on(chains, chainId)?.reads;
      if (!reads) continue;
      try {
        const versions = all<GasRow>("select * from gas where chain_id = ? and wallet = ? and nonce = ?", chainId, wallet, nonce);
        const mined = versions.find((v) => v.state === "mined");
        if (mined) {
          run("update gas set state = 'replaced' where chain_id = ? and wallet = ? and nonce = ? and state = 'sent'", chainId, wallet, nonce);
          continue;
        }
        const count = await reads.getTransactionCount({ address: getAddress(wallet), blockTag: "latest" });
        let found = false;
        for (const version of versions) {
          const receipt = await reads.getTransactionReceipt({ hash: version.tx as Hash }).catch((error) => (error instanceof TransactionReceiptNotFoundError ? null : Promise.reject(error)));
          if (!receipt) continue;
          landed(chainId, receipt);
          found = true;
          break;
        }
        if (!found && count > nonce) run("update gas set state = 'dropped' where chain_id = ? and wallet = ? and nonce = ? and state = 'sent'", chainId, wallet, nonce);
      } catch (error) {
        log.warn("gas: receipts not read yet", { chain: chainId, wallet, nonce, error });
      }
    }
  }

  return {
    meter,
    reconcile,
    /** What each of a wallet's own transactions since `since` cost, in wei, oldest first; null for one not mined yet. */
    costs(chainId: number, wallet: Address, since: number): { at: number; wei: bigint | null }[] {
      // Versions of one transaction share a nonce: the mined one is its cost, and while none is, the first stands for it.
      const rows = all<{ at: number; fee: string | null }>("select min(at) as at, max(fee) as fee from gas where chain_id = ? and wallet = ? and at > ? and state in ('sent', 'mined') group by nonce order by at", chainId, wallet.toLowerCase(), since);
      return rows.map((r) => ({ at: r.at, wei: r.fee === null ? null : BigInt(r.fee) }));
    },
    bondReturned,
    /** How a job's settlement split what it held, as booked, or null for one that paid the agent nothing. */
    settlement(taskId: string): { revenue: bigint; bondBack: bigint } | null {
      const row = all<{ revenue: string; bond_back: string }>("select revenue, bond_back from job_settlements where task_id = ?", taskId)[0];
      return row ? { revenue: BigInt(row.revenue), bondBack: BigInt(row.bond_back) } : null;
    },
    /**
     * What a client's hires paid in full and accepted brought in, net: each job's pay as booked at its settlement, after
     * the registry's fee and anything paid back to the client out of it, less what the client took with refund orders it
     * sent on jobs that owed none.
     */
    earnedBy(client: string): bigint {
      const rows = all<{ revenue: string }>("select s.revenue from job_settlements s join tasks t on t.id = s.task_id where lower(t.client) = lower(?) and t.earned = 1", client);
      return rows.reduce((sum, r) => sum + BigInt(r.revenue), 0n) - takenBy(db, client);
    },
    /** Every version this process signed at a wallet's nonce, oldest first: what a stuck nonce holds and since when. */
    versions(chainId: number, wallet: Address, nonce: number): GasRow[] {
      return all<GasRow>("select * from gas where chain_id = ? and wallet = ? and nonce = ? order by at, rowid", chainId, wallet.toLowerCase(), nonce);
    },
    /** The registry's split of a settled job, as the agent sweeps it: what it paid, every fee it took, the bond back. */
    settled(row: { taskId: string; jobId: string; wallet?: Address; price: bigint; bond: bigint; credit: bigint; revenue: bigint; partRefund?: bigint; bondBack: bigint; reviewerFee: bigint; registryFee: bigint; bondFee: bigint }) {
      run(
        "insert into job_settlements (task_id, job_id, price, bond, credit, revenue, bond_back, reviewer_fee, registry_fee, bond_fee, part_refund, at, wallet) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) on conflict (task_id) do nothing",
        row.taskId, row.jobId, row.price.toString(), row.bond.toString(), row.credit.toString(), row.revenue.toString(), row.bondBack.toString(), row.reviewerFee.toString(), row.registryFee.toString(), row.bondFee.toString(), (row.partRefund ?? 0n).toString(), clock(), row.wallet ?? null,
      );
    },
  };
}

export type GasBook = ReturnType<typeof gasBook>;

/**
 * What the accounts book, each in its own asset and never converted:
 *
 * - taken: x402 payments that settled into the till. refunded: what the till sent back to payers, and, labelled
 *   part_refund, the shares of a hire's failed parts that came back on an acceptance, out of the job's pay (or that an
 *   order not yet cancelled took on a job that owed none: that is in made_good too), or, labelled made_good, what an
 *   agent paid a client back when the client's job settled at its default split: the share the registry credited the
 *   agent beyond the bond the agent posted (all of it when it posted none), Shipped's fee on it included.
 * - made_good: the part of that payback the registry did not credit the agent over the bond it kept, Shipped's fee,
 *   which came out of the agent's float. With a bond posted, that fee is its lost bond instead.
 * - revenue: what Shipped earned. The till releases runs and seats to revenue or, labelled agent_wallet, to the run's
 *   worker. A specialist's fee is credited to its own agent as specialist_wallet. A job earns as the agent sweeps it to revenue or the bond pool: pay less the bond returned, net of
 *   every fee the registry took.
 * - registry_fee: Shipped's fee on the job's share of the price. bond_fee: its fee on the returned bond. reviewer_fee:
 *   the worker's part of a reviewer's fee, such as the council's. On a paid job, revenue, these three fees and a
 *   part_refund add up to the job's share of the price. A job its reviewer left silent pays none of the price and returns
 *   the bond less bond_fee, so there bond_lost includes bond_fee.
 * - spend (by label: earned, commissioned, unmarked) and spend_open: an agent's settled payments, and the payments the
 *   chain has not settled or failed yet.
 * - model: the model's cost, in US dollars. gas: by purpose, in the chain's ETH.
 * - bond_locked, bond_returned, bond_lost: worker bonds at face value, locked once the client funded the job, returned
 *   to the float as the ruling shares them, and lost when the job was rejected or conceded. On a job its reviewer left
 *   silent, the bond comes back less Shipped's fee on it and the split's rounding, which are lost.
 *   collected: what Shipped paid the agent out, bonds included. to_pool: returned bonds and surplus an agent sent back
 *   to the bond pool, which is Shipped's money moving between its wallets, and in no margin.
 * - margin: revenue less spend, model, gas, lost bonds and made_good, per asset.
 */
export const ITEMS = ["taken", "refunded", "revenue", "registry_fee", "bond_fee", "reviewer_fee", "spend", "spend_open", "model", "gas", "bond_locked", "bond_returned", "bond_lost", "made_good", "collected", "to_pool"] as const;
export type Item = (typeof ITEMS)[number];

export interface Line {
  item: Item | "margin";
  label: string;
  taskId: string | null;
  agentId: string | null;
  product: Product | null;
  chainId: number | null;
  /** The token's address; null for a chain's ETH and for dollars. */
  asset: Address | null;
  symbol: string;
  decimals: number;
  units: bigint;
  at: number;
}

export interface Period {
  from: number;
  to: number;
  label: string;
}

export interface Filters {
  agent?: string;
  product?: Product;
  task?: string;
}

const MARGIN: Partial<Record<Item, 1n | -1n>> = { revenue: 1n, spend: -1n, model: -1n, gas: -1n, bond_lost: -1n, made_good: -1n };
const LOST = new Set(["rejected", "silence", "conceded", "unfunded", "invalid", "overturned"]);

const amount = (line: Pick<Line, "units" | "decimals">) => formatUnits(line.units, line.decimals);
const iso = (unix: number) => new Date(unix * 1000).toISOString().replace(".000Z", "Z");

/** A period from the operator's words: a UTC month or day, or a range in unix seconds or dates; this month by default. */
export function periodOf(q: { month?: string; day?: string; from?: string; to?: string }, at = now()): Period {
  const date = (value: string, key: string) => {
    if (/^\d+$/.test(value)) return Number(value);
    const parsed = /^\d{4}-\d{2}-\d{2}$/.test(value) ? Date.parse(`${value}T00:00:00Z`) : NaN;
    if (Number.isNaN(parsed)) throw new RangeError(`${key} is unix seconds or a date such as 2026-11-30.`);
    return parsed / 1000;
  };
  const given = [q.month, q.day, q.from ?? q.to].filter((v) => v !== undefined).length;
  if (given > 1) throw new RangeError("Pick one period: month, day, or from and to.");
  if (q.month !== undefined) {
    const m = /^(\d{4})-(\d{2})$/.exec(q.month);
    if (!m || Number(m[2]) < 1 || Number(m[2]) > 12) throw new RangeError("month is a UTC month such as 2026-11.");
    return { from: Date.UTC(Number(m[1]), Number(m[2]) - 1, 1) / 1000, to: Date.UTC(Number(m[1]), Number(m[2]), 1) / 1000, label: q.month };
  }
  if (q.day !== undefined) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(q.day) || Number.isNaN(Date.parse(`${q.day}T00:00:00Z`))) throw new RangeError("day is a UTC date such as 2026-11-30.");
    const from = Date.parse(`${q.day}T00:00:00Z`) / 1000;
    return { from, to: from + 86_400, label: q.day };
  }
  if (q.from !== undefined || q.to !== undefined) {
    const from = q.from === undefined ? 0 : date(q.from, "from");
    const to = q.to === undefined ? at + 1 : date(q.to, "to");
    if (to <= from) throw new RangeError("to has to come after from.");
    return { from, to, label: `${iso(from)} to ${iso(to)}` };
  }
  const d = new Date(at * 1000);
  const from = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1) / 1000;
  return { from, to: Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1) / 1000, label: `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}` };
}

/** Prices the operator supplies to convert a margin into dollars: `ETH=3150.25,USDG=1`. Dollars are always 1. */
export function pricesOf(value: string | undefined): Map<string, bigint> | null {
  if (!value) return null;
  const prices = new Map<string, bigint>();
  for (const part of value.split(",").map((p) => p.trim()).filter(Boolean)) {
    const m = /^([A-Za-z0-9.]{1,16})=(\d+(?:\.\d{1,18})?)$/.exec(part);
    if (!m) throw new RangeError(`prices: "${part}" is not SYMBOL=price, such as ETH=3150.25.`);
    prices.set(m[1]!.toUpperCase(), parseUnits(m[2]!, 18));
  }
  return prices;
}

export const CSV_COLUMNS = ["period_from", "period_to", "task_id", "product", "agent_id", "client", "task_state", "item", "label", "chain_id", "asset", "symbol", "amount"] as const;

export function accountsOf({ config, store, books, registry = chainRegistry() }: { config: Pick<Config, "chainId" | "caps">; store: Store; books: Books; registry?: Registry }) {
  const { db } = store;
  const all = <T>(sql: string, ...args: (string | number)[]) => db.prepare(sql).all(...args) as T[];

  /** Symbol and decimals of an asset, from the caps first, then the chain registry. */
  function assetInfo(chainId: number, asset: Address, decimals?: number): { asset: Address | null; symbol: string; decimals: number } {
    if (getAddress(asset) === NATIVE) return { asset: null, symbol: "ETH", decimals: 18 };
    const rule = config.caps.find((r) => r.chainId === chainId && getAddress(r.asset) === getAddress(asset));
    if (rule) return { asset: getAddress(asset), symbol: rule.symbol, decimals: rule.decimals };
    const spec = assetOf(registry, chainId, asset);
    if (spec) return { asset: spec.address, symbol: spec.symbol, decimals: spec.decimals };
    if (getAddress(asset) === USDG) return { asset: USDG, symbol: "USDG", decimals: 6 };
    return { asset: getAddress(asset), symbol: getAddress(asset), decimals: decimals ?? 0 };
  }

  const usdg = assetInfo(config.chainId, USDG);

  /** Every line in `period`, before the filters on agent, product and task. */
  function lines(period: Period): Line[] {
    const out: Line[] = [];
    const tasks = new Map<string, TaskRow | null>();
    const taskOf = (id: string | null): TaskRow | null => {
      if (!id) return null;
      if (!tasks.has(id)) tasks.set(id, store.tasks.get(id) ?? null);
      return tasks.get(id)!;
    };
    const topups = new Map(all<{ id: string; agent_id: string }>("select id, agent_id from seat_topups").map((t) => [`topup:${t.id}`, t.agent_id]));
    const who = (taskId: string | null): { agentId: string | null; product: Product | null } => {
      if (taskId && topups.has(taskId)) return { agentId: topups.get(taskId)!, product: "seat" };
      const task = taskOf(taskId);
      return { agentId: task?.agent_id ?? null, product: task?.product ?? null };
    };
    const inPeriod = (at: number) => at >= period.from && at < period.to;
    const add = (line: Omit<Line, "agentId" | "product"> & Partial<Pick<Line, "agentId" | "product">>) => {
      if (line.units === 0n || !inPeriod(line.at)) return;
      const owner = who(line.taskId);
      out.push({ ...line, agentId: line.agentId ?? owner.agentId, product: line.product ?? owner.product });
    };
    const home = { chainId: config.chainId, ...usdg };

    for (const p of all<{ task_id: string; amount: string; created_at: number }>("select task_id, amount, created_at from till_payments where settle_tx is not null and created_at >= ? and created_at < ?", period.from, period.to)) {
      add({ item: "taken", label: "", taskId: p.task_id, ...home, units: BigInt(p.amount), at: p.created_at });
    }
    for (const m of all<{ task_id: string; agent_wallet: string | null; specialist: string | null; kind: string; value: string; created_at: number }>(
      "select p.task_id, p.agent_wallet, case when m.kind = 'release' and m.to_address = p.specialist_wallet then p.specialist_id end as specialist, m.kind, m.value, m.created_at from till_moves m join till_payments p on p.id = m.payment_id where m.state = 'done' and m.created_at >= ? and m.created_at < ?", period.from, period.to,
    )) {
      const label = m.specialist ? "specialist_wallet" : m.kind === "release" && m.agent_wallet ? "agent_wallet" : "";
      add({ item: m.kind === "release" ? "revenue" : "refunded", label, taskId: m.task_id, agentId: m.specialist, ...home, units: BigInt(m.value), at: m.created_at });
    }

    const bonds = new Map<string, { units: bigint; chainId: number; asset: Address }>();
    const paidBack = new Map<string, bigint>();
    for (const agent of store.agents.list()) {
      for (const e of books(agent.agent_id).payments()) {
        const taskId = e.scope.startsWith("task:") ? e.scope.slice(5) : null;
        const info = { chainId: e.chainId, ...assetInfo(e.chainId, e.asset, e.card?.decimals) };
        const base = { taskId, agentId: e.agentId, ...info, units: BigInt(e.amount), at: e.at };
        if (e.kind === "payment" && e.status !== "failed") add({ ...base, item: e.status === "settled" || e.status === "used" ? "spend" : "spend_open", label: e.mark ?? "unmarked" });
        if (e.status !== "settled") continue;
        if (e.kind === "bond") {
          add({ ...base, item: "bond_locked", label: "" });
          if (taskId) bonds.set(taskId, { units: (bonds.get(taskId)?.units ?? 0n) + base.units, chainId: e.chainId, asset: e.asset });
        }
        if (e.kind === "float") add({ ...base, item: "collected", label: "" });
        if (e.kind === "refund") {
          const parts = e.purpose === PART_REFUND_PURPOSE || e.purpose === PART_REFUND_TAKEN;
          add({ ...base, item: "refunded", label: parts ? "part_refund" : "made_good" });
          if (e.purpose === PART_REFUND_TAKEN) add({ ...base, item: "made_good", label: "" });
          if (taskId && !parts) paidBack.set(taskId, (paidBack.get(taskId) ?? 0n) + base.units);
        }
        if (e.kind === "sweep" || e.kind === "return") {
          // A run earned when the till paid its worker. Moving that balance again is an internal transfer.
          if (taskId && taskOf(taskId)?.product === "run" && db.prepare("select 1 from till_payments where task_id = ? and agent_tx is not null").get(taskId)) {
            if (e.kind === "return") add({ ...base, item: "to_pool", label: "" });
            continue;
          }
          // An agent sends the bond pool the bond a job gave back together with the job's pay, and its surplus. Only the
          // pay is revenue: the rest is the pool's own money, moving between Shipped's wallets.
          const split = taskId ? all<{ bond_back: string; revenue: string }>("select bond_back, revenue from job_settlements where task_id = ?", taskId)[0] : undefined;
          const [bond, paid] = split ? [BigInt(split.bond_back), BigInt(split.revenue)] : [0n, 0n];
          // A sweep of the pay alone, as without the pool, is no more than it. The bond goes back first.
          const pay = e.kind === "return" && !split ? 0n : split && base.units > paid ? (base.units > bond ? base.units - bond : 0n) : base.units;
          add({ ...base, item: "revenue", label: "", product: "job", units: pay });
          add({ ...base, item: "to_pool", label: "", product: "job", units: base.units - pay });
        }
      }
    }
    const settled = new Set(all<{ task_id: string }>("select task_id from job_settlements").map((j) => j.task_id));
    for (const j of all<{ task_id: string; bond: string; credit: string; bond_back: string; reviewer_fee: string; registry_fee: string; bond_fee: string; at: number }>("select * from job_settlements where at >= ? and at < ?", period.from, period.to)) {
      const job = { label: "", taskId: j.task_id, product: "job" as const, ...home, at: j.at };
      // What the agent paid back beyond what the registry credited it over the bond it kept.
      const beyond = paidBack.has(j.task_id) ? paidBack.get(j.task_id)! - (BigInt(j.credit) - BigInt(j.bond_back)) : 0n;
      if (beyond > 0n) add({ ...job, item: "made_good", units: beyond });
      add({ ...job, item: "registry_fee", units: BigInt(j.registry_fee) });
      add({ ...job, item: "bond_fee", units: BigInt(j.bond_fee) });
      add({ ...job, item: "reviewer_fee", units: BigInt(j.reviewer_fee) });
      if (bonds.has(j.task_id)) {
        add({ ...job, item: "bond_returned", units: BigInt(j.bond_back) });
        add({ ...job, item: "bond_lost", units: BigInt(j.bond) - BigInt(j.bond_back) });
      }
    }
    // A job that ended with nothing paid has no split: its bond went to the client whole.
    for (const [taskId, bond] of bonds) {
      if (settled.has(taskId)) continue;
      const task = taskOf(taskId);
      const item = task?.outcome === "accepted" ? "bond_returned" : task?.outcome && LOST.has(task.outcome) ? "bond_lost" : null;
      if (!item) continue;
      const ended = all<{ at: number }>("select at from task_events where task_id = ? and to_state in ('paid', 'refunded', 'failed') order by rowid desc limit 1", taskId)[0];
      add({ item, label: "", taskId, chainId: bond.chainId, ...assetInfo(bond.chainId, bond.asset), units: bond.units, at: ended?.at ?? task!.updated_at });
    }

    for (const u of all<{ task_id: string; agent_id: string; cost: number; at: number }>("select task_id, agent_id, sum(cost_nanos) as cost, max(at) as at from run_usage where at >= ? and at < ? group by task_id, agent_id", period.from, period.to)) {
      const { taskId, part } = ofKey(u.task_id);
      add({ item: "model", label: part === null ? "" : `part ${part}`, taskId, agentId: u.agent_id, chainId: null, asset: null, symbol: "USD", decimals: 9, units: BigInt(u.cost), at: u.at });
    }
    // A report's readings are the desk's model cost too, metered apart from the run's own turns.
    const checked = all<{ n: number }>("select count(*) as n from sqlite_master where type = 'table' and name = 'check_usage'")[0]?.n;
    for (const u of checked ? all<{ task_id: string; cost: number; at: number }>("select task_id, sum(cost_nanos) as cost, max(at) as at from check_usage where at >= ? and at < ? group by task_id", period.from, period.to) : []) {
      add({ item: "model", label: "report reading", taskId: u.task_id, agentId: taskOf(u.task_id)?.agent_id ?? null, chainId: null, asset: null, symbol: "USD", decimals: 9, units: BigInt(u.cost), at: u.at });
    }

    const tillTask = new Map<string, string>();
    for (const t of all<{ tx: string; task_id: string }>("select lower(settle_tx) as tx, task_id from till_payments where settle_tx is not null union all select lower(m.tx) as tx, p.task_id from till_moves m join till_payments p on p.id = m.payment_id where m.tx is not null")) tillTask.set(t.tx, t.task_id);
    const wallets = new Map(store.agents.list().map((a) => [a.wallet.toLowerCase(), a.agent_id]));
    for (const g of all<GasRow>("select * from gas where state = 'mined' and at >= ? and at < ?", period.from, period.to)) {
      const taskId = g.task_id ?? tillTask.get(g.tx) ?? null;
      add({ item: "gas", label: g.purpose, taskId, agentId: g.agent_id ?? (taskId ? null : (wallets.get(g.wallet) ?? null)), chainId: g.chain_id, asset: null, symbol: "ETH", decimals: 18, units: BigInt(g.fee!), at: g.at });
    }
    return out;
  }

  const keyOf = (l: Line, withTask: boolean) => [withTask ? l.taskId : "", l.item, l.label, l.product, l.chainId, l.asset, l.symbol].join("|");

  /** Lines summed by item, label, product and asset; per task too when `withTask`. */
  function sum(list: Line[], withTask: boolean): Line[] {
    const sums = new Map<string, Line>();
    for (const l of list) {
      const key = keyOf(l, withTask);
      const prior = sums.get(key);
      sums.set(key, prior ? { ...prior, units: prior.units + l.units, at: Math.max(prior.at, l.at) } : { ...l, ...(withTask ? {} : { taskId: null, agentId: null }) });
    }
    return [...sums.values()].sort((a, b) => ITEMS.indexOf(a.item as Item) - ITEMS.indexOf(b.item as Item) || a.label.localeCompare(b.label) || (a.product ?? "").localeCompare(b.product ?? "") || (a.chainId ?? 0) - (b.chainId ?? 0) || a.symbol.localeCompare(b.symbol));
  }

  /** Revenue less spend, model, gas, lost bonds and made_good, per asset; never across assets. */
  function margin(list: Line[]): Line[] {
    const per = new Map<string, Line>();
    for (const l of list) {
      const sign = MARGIN[l.item as Item];
      if (!sign) continue;
      const key = `${l.chainId}|${l.asset}|${l.symbol}`;
      const prior = per.get(key) ?? { ...l, item: "margin" as const, label: "", units: 0n };
      per.set(key, { ...prior, units: prior.units + sign * l.units });
    }
    return [...per.values()].sort((a, b) => (a.chainId ?? 0) - (b.chainId ?? 0) || a.symbol.localeCompare(b.symbol));
  }

  /** A margin in dollars at the operator's prices, or the symbols that have none. Exact to 18 decimals. */
  function converted(lines: Line[], prices: Map<string, bigint>) {
    const missing = [...new Set(lines.filter((l) => l.symbol !== "USD" && !prices.has(l.symbol.toUpperCase())).map((l) => l.symbol))];
    if (missing.length) return { usd: null, missing };
    const total = lines.reduce((sum, l) => sum + (l.units * (l.symbol === "USD" ? 10n ** 18n : prices.get(l.symbol.toUpperCase())!)) / 10n ** BigInt(l.decimals), 0n);
    return { usd: formatUnits(total, 18), missing: [] as string[] };
  }

  function build(period: Period, filters: Filters) {
    const span = filters.task ? { from: 0, to: now() + 1, label: "all time" } : period;
    const kept = lines(span).filter((l) => (!filters.task || l.taskId === filters.task) && (!filters.agent || l.agentId === filters.agent) && (!filters.product || l.product === filters.product));
    const byTask = new Map<string, Line[]>();
    for (const l of sum(kept.filter((k) => k.taskId !== null), true)) byTask.set(l.taskId!, [...(byTask.get(l.taskId!) ?? []), l]);
    const tasks = [...byTask.entries()]
      .map(([taskId, list]) => ({ taskId, list, task: store.tasks.get(taskId) ?? null }))
      .sort((a, b) => (b.task?.created_at ?? 0) - (a.task?.created_at ?? 0) || b.taskId.localeCompare(a.taskId));
    const pending = db.prepare(`select count(*) as n from gas where state = 'sent' and at >= ? and at < ?${filters.task ? " and task_id = ?" : ""}`).get(...[span.from, span.to, ...(filters.task ? [filters.task] : [])]) as { n: number };
    return { span, totals: sum(kept, false), tasks, overhead: sum(kept.filter((k) => k.taskId === null), false), pending: Number(pending.n) };
  }

  const view = (l: Line) => ({ item: l.item, label: l.label || null, chainId: l.chainId, asset: l.asset, symbol: l.symbol, amount: amount(l) });
  const total = (l: Line) => ({ item: l.item, label: l.label || null, product: l.product, chainId: l.chainId, asset: l.asset, symbol: l.symbol, amount: amount(l) });

  /**
   * The accounts for a period, or for one task over all time, narrowed to an agent or a product. Tasks are listed
   * newest first, up to `limit`; the totals always cover everything in the period.
   */
  function report(period: Period, filters: Filters = {}, { prices = null, limit = Infinity }: { prices?: Map<string, bigint> | null; limit?: number } = {}) {
    const b = build(period, filters);
    const net = margin(b.totals);
    return {
      period: b.span,
      filters: { agent: filters.agent ?? null, product: filters.product ?? null, task: filters.task ?? null },
      totals: b.totals.map(total),
      margin: net.map(view),
      converted: prices ? converted(net, prices) : null,
      /** Costs that belong to no task, such as registering agents and renewing their evidence. */
      overhead: b.overhead.map(total),
      /** Transactions signed and not mined yet: their gas joins the totals once they are. */
      pendingGas: b.pending,
      taskCount: b.tasks.length,
      tasks: b.tasks.slice(0, limit).map(({ taskId, list, task }) => ({
        taskId,
        product: list[0]!.product,
        agentId: list[0]!.agentId,
        client: task?.client ?? null,
        state: task?.state ?? null,
        outcome: task?.outcome ?? null,
        createdAt: task?.created_at ?? null,
        /** The quoted price in USDG; a seat's messages and top-ups have none of their own. */
        price: task && !task.parent ? formatUnits(BigInt(store.quotes.get(task.quote_id)?.price ?? 0), usdg.decimals) : null,
        lines: list.map(view),
        margin: margin(list).map(view),
      })),
    };
  }

  /** The same as CSV: one row per task and figure with its margin, then the costs that belong to no task. */
  function csv(period: Period, filters: Filters = {}): { text: string; rows: number } {
    const b = build(period, filters);
    const cell = (value: string | number | null) => {
      const text = value === null ? "" : String(value);
      return /[",\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
    };
    const rows: string[] = [];
    const row = (task: TaskRow | null, taskId: string | null, owner: Pick<Line, "product" | "agentId">, l: Line) =>
      rows.push([iso(b.span.from), iso(b.span.to), taskId, owner.product, owner.agentId, task?.client ?? null, task?.state ?? null, l.item, l.label || null, l.chainId, l.asset, l.symbol, amount(l)].map(cell).join(","));
    for (const { taskId, list, task } of b.tasks) for (const l of [...list, ...margin(list)]) row(task, taskId, list[0]!, l);
    for (const l of [...b.overhead, ...margin(b.overhead)]) row(null, null, l.item === "margin" ? { product: null, agentId: null } : l, l);
    return { text: `${[CSV_COLUMNS.join(","), ...rows].join("\n")}\n`, rows: rows.length };
  }

  return { report, csv };
}

export type Accounts = ReturnType<typeof accountsOf>;
