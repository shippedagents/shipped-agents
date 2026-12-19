import type { Context, Hono } from "hono";
import { getAddress, parseAbi, zeroAddress, type Address, type Hash, type PublicClient } from "viem";
import { DEEDS, readJobTag, USDG } from "@shippedcalls/sdk";
import type { PublicRecord, RecordPayment } from "./checkpoints.ts";
import type { Config } from "./config.ts";
import type { Indexer } from "./indexer.ts";
import type { Mark } from "./marks.ts";
import { escape, layout, RECORD_HEADERS, REPOSITORY, table } from "./pages.ts";
import { chainRegistry } from "./chains.ts";
import { plural } from "./plural.ts";
import { format } from "./policy.ts";
import type { Refund } from "./refund.ts";
import { paidRefund } from "./refunds.ts";
import type { Outcome, Store } from "./store.ts";

export const NUMBERS_FORMAT = "shipped-agents/numbers/v1";
/**
 * The hires export lists each bundle's payment once, under `bundles`, and a team's seats each as a hire. It is served to
 * a reader that asks for it with `?format=v2`; any other gets v1, which verifiers published before v2 read.
 */
export const HIRES_FORMAT = "shipped-agents/hires/v2";
export const HIRES_V1 = "shipped-agents/hires/v1";

/** A wallet Shipped Agents runs, and why it is on the list. None of them counts toward any demand figure. */
export interface ShippedWallet {
  address: Address;
  role: "agent" | "desk" | "till" | "treasury" | "revenue" | "operator" | "card" | "pool";
}

const ROLES: Record<ShippedWallet["role"], string> = {
  agent: "Agent wallet",
  desk: "Desk (provider)",
  till: "Till for x402 payments",
  treasury: "Treasury",
  revenue: "Revenue wallet",
  operator: "Operator",
  card: "Card wallet",
  pool: "Bond pool",
};

/** One hire: an engagement a Shipped Agents provider opened, with what was paid for it and how it ended. */
export interface Hire {
  engagementId: string;
  agentId: string;
  agentWallet: Address;
  client: Address;
  provider: Address;
  product: "job" | "run" | "seat";
  openedAt: number;
  price: { chainId: number; asset: Address; amount: string };
  /**
   * The x402 payment into the till for a run or a seat: its settlement transaction. For a seat of a bundle, `amount` is
   * its own part, and `bundle` names the bundle's one payment by its id in `bundles`, with this seat's place among its
   * parts. One transfer backs all of them.
   */
  payment: { payer: Address; amount: string; tx: Hash; bundle?: { id: string; part: number } } | null;
  /** What the till sent on from that payment: to the revenue wallet, or back to the payer. */
  moves: { kind: "release" | "refund"; to: Address; amount: string; tx: Hash }[];
  /**
   * The Shipped job a job was paid through; its outcome is read from Shipped's job registry. `refund` is what the agent's
   * wallet paid the client back for parts that failed, with no transaction when only the spent order shows the payment.
   */
  job: { id: string; outcome: Outcome | null; refund?: { amount: string; tx: Hash | null } } | null;
}

/** One payment for a bundle of seats: what it came to, and every seat's part in order, which add up to it. */
export interface BundlePayment {
  id: string;
  amount: string;
  parts: string[];
}

export interface HireList {
  bundles: BundlePayment[];
  hires: Hire[];
}

/** A hire as v1 of the export lists it: a seat of a bundle carries the bundle's whole payment with its parts. */
export type HireV1 = Omit<Hire, "payment"> & { payment: (Omit<NonNullable<Hire["payment"]>, "bundle"> & { bundle?: BundlePayment & { part: number } }) | null };

/**
 * The export as v1 lists it, one hire per engagement. A team hired with one signature is one engagement: it is one hire
 * under the agent the engagement names, the team's first seat, with the whole payment and every seat's movements, which
 * is what the registry and the chain show of it. A seat of a bundle signed seat by seat has an engagement of its own,
 * and carries the bundle's payment as v1 always did. The figures come out the same from either version.
 */
export function hiresV1({ bundles, hires }: HireList): HireV1[] {
  const payments = new Map(bundles.map((b) => [b.id, b]));
  const out: HireV1[] = [];
  for (const [engagementId, seats] of Map.groupBy(hires, (h) => h.engagementId)) {
    const claim = seats[0]!.payment?.bundle;
    const whole = claim ? payments.get(claim.id) : undefined;
    if (seats.length === 1 || !whole) {
      for (const h of seats) out.push({ ...h, payment: h.payment && { payer: h.payment.payer, amount: h.payment.amount, tx: h.payment.tx, ...(h.payment.bundle ? { bundle: { ...payments.get(h.payment.bundle.id)!, part: h.payment.bundle.part } } : {}) } });
      continue;
    }
    const first = seats.find((h) => h.payment?.bundle?.part === 0) ?? seats[0]!;
    out.push({
      ...first,
      engagementId,
      openedAt: Math.min(...seats.map((h) => h.openedAt)),
      price: { ...first.price, amount: seats.reduce((sum, h) => sum + BigInt(h.price.amount), 0n).toString() },
      payment: { payer: first.payment!.payer, amount: whole.amount, tx: first.payment!.tx },
      moves: seats.flatMap((h) => h.moves),
    });
  }
  return out;
}

/** What Shipped's job registry says about a job. */
export interface JobFacts {
  worker: Address;
  client: Address;
  amount: bigint;
  /** The share of the amount the ruling gave the worker, in basis points; known once the job is settled. */
  remainderBps: number;
  ruling: number;
  ruledBy: Address;
  settled: boolean;
  /** It held its amount at some point, so its client funded it. */
  funded: boolean;
  /** What it held: its escrow while open, the amount it settled once settled. */
  balance: bigint;
  /** The worker's bond its terms name. */
  bond: bigint;
}

export type JobOf = (jobId: string) => Promise<JobFacts | null>;

const deedAbi = parseAbi([
  "struct Terms { string title; string milestone; address project; uint8 projectKind; address asset; uint64 deadline; address verifier; address backupVerifier; address appealPanel; address check; bytes checkData; address refundTo; uint16 defaultRemainderBps; uint16 refundCapBps; bool allowPartial; uint32 verifierGrace; uint32 backupGrace; uint32 appealWindow; uint32 panelWindow; uint128 appealBond; uint128 verifierFee; address[] refundExcluded; }",
  "struct Deed { address creator; uint8 status; uint8 ruling; uint16 remainderBps; uint16 feeBps; bool overturned; uint64 createdAt; uint64 ruledAt; uint64 appealedAt; uint64 settledAt; uint64 checkMetAt; uint64 windowEnd; address ruledBy; address appellant; uint256 balance; Terms terms; }",
  "function getDeed(uint256 deedId) view returns (Deed)",
]);
const SETTLED = 4;

/** Reads a job from Shipped's job registry. Settled jobs never change, so they are kept once read. */
export function deedJobs(reads: Pick<PublicClient, "readContract">, deeds: Address = DEEDS): JobOf {
  const settled = new Map<string, JobFacts>();
  return async (jobId) => {
    const hit = settled.get(jobId);
    if (hit) return hit;
    const deed = await reads.readContract({ address: deeds, abi: deedAbi, functionName: "getDeed", args: [BigInt(jobId)] });
    if (deed.creator === zeroAddress) return null;
    const tag = readJobTag(deed.terms.milestone);
    const facts: JobFacts = { worker: getAddress(deed.creator), client: getAddress(deed.terms.refundTo), amount: tag?.amount ?? 0n, remainderBps: deed.remainderBps, ruling: deed.ruling, ruledBy: getAddress(deed.ruledBy), settled: deed.status === SETTLED, funded: tag !== null && deed.balance >= tag.amount, balance: deed.balance, bond: tag?.bond ?? 0n };
    if (facts.settled) settled.set(jobId, facts);
    return facts;
  };
}

// Ruling numbers of Shipped's job registry, as the desk reads them.
const RULINGS: Record<number, Outcome> = { 1: "accepted", 2: "rejected", 5: "conceded", 6: "silence", 7: "accepted" };

/**
 * How a job ended, from the job registry alone. A job settled with no ruling the table knows was refunded without a
 * ruling: either its client never funded it or its reviewer stayed silent, and the chain does not say which. A ruling
 * that the milestone cannot be judged settles at the default split, which pays the worker its bond at most.
 */
export function jobOutcome(facts: JobFacts): Outcome | "open" | "refunded_unruled" {
  const ruled = RULINGS[facts.ruling];
  if (ruled) return ruled;
  if (!facts.settled) return "open";
  if (facts.remainderBps === 10_000) return "accepted";
  return "refunded_unruled";
}

/**
 * What a hire paid Shipped Agents and did not get back: a payment less refunds, or the worker's share of what a job
 * held less the worker's own bond, when the bond was in, and less what it paid back for parts that failed. A default
 * split that returns only the bond keeps nothing.
 */
export function keptOf(hire: Hire, job: JobFacts | null): bigint {
  if (hire.product === "job") {
    if (!job || !job.settled || job.remainderBps === 0) return 0n;
    const share = (job.balance * BigInt(job.remainderBps)) / 10_000n;
    const own = job.balance >= job.amount + job.bond ? job.bond : 0n;
    const kept = share - own - BigInt(hire.job?.refund?.amount ?? 0);
    return kept > 0n ? kept : 0n;
  }
  if (!hire.payment) return 0n;
  const refunded = hire.moves.filter((m) => m.kind === "refund").reduce((sum, m) => sum + BigInt(m.amount), 0n);
  const kept = BigInt(hire.payment.amount) - refunded;
  return kept > 0n ? kept : 0n;
}

export interface Amount {
  chainId: number;
  asset: Address;
  amount: string;
}

export interface Figure {
  id: "paying_hirers" | "repeat_rate" | "accepted_jobs" | "fees" | "payments_by_label";
  title: string;
  /** The figure as data, so `verify numbers` can compare it. */
  value: unknown;
  display: string;
  method: string;
}

const lower = (a: string) => a.toLowerCase();

/** A share as a percentage cut, never rounded, to one decimal: 2 of 3 is 66.6%. */
export const share = (part: number, whole: number) => (whole === 0 ? null : Math.floor((part * 1000) / whole) / 10);

const sumBy = (items: { chainId: number; asset: Address; amount: bigint }[]): Amount[] => {
  const sums = new Map<string, Amount & { units: bigint }>();
  for (const item of items) {
    const key = `${item.chainId}:${lower(item.asset)}`;
    const sum = sums.get(key) ?? { chainId: item.chainId, asset: getAddress(item.asset), amount: "0", units: 0n };
    sum.units += item.amount;
    sums.set(key, sum);
  }
  return [...sums.values()].sort((a, b) => a.chainId - b.chainId || a.asset.localeCompare(b.asset)).map(({ units, ...a }) => ({ ...a, amount: units.toString() }));
};

/**
 * Every public figure, from the hires, the jobs as Shipped's registry reports them, the agents' public ledgers and the
 * wallets Shipped Agents runs. The desk publishes these; `verify numbers` runs the same function on what it checked on
 * chain and compares.
 */
export function figures({ hires, jobs, payments, excluded }: { hires: readonly Hire[]; jobs: ReadonlyMap<string, JobFacts | null>; payments: readonly Pick<RecordPayment, "kind" | "status" | "label" | "client" | "chainId" | "asset" | "amount">[]; excluded: readonly ShippedWallet[] }): Figure[] {
  const shipped = new Set(excluded.map((w) => lower(w.address)));
  const outside = (h: Hire) => !shipped.has(lower(h.client)) && !(h.payment && shipped.has(lower(h.payment.payer)));
  const paid = hires.filter(outside).map((h) => ({ hire: h, kept: keptOf(h, h.job ? (jobs.get(h.job.id) ?? null) : null) })).filter((x) => x.kept > 0n);
  // A hire is an engagement: a team of seats hired with one signature is one, whatever its number of seats.
  const perClient = new Map<string, Set<string>>();
  for (const { hire } of paid) perClient.set(lower(hire.client), (perClient.get(lower(hire.client)) ?? new Set()).add(hire.engagementId));
  const hirers = perClient.size;
  const repeat = [...perClient.values()].filter((engagements) => engagements.size >= 2).length;
  const repeatShare = share(repeat, hirers);

  const ended = hires
    .filter((h) => h.product === "job" && h.job && outside(h))
    .map((h) => jobs.get(h.job!.id))
    .filter((j): j is JobFacts => Boolean(j?.funded))
    .map(jobOutcome)
    .filter((o) => o === "accepted" || o === "rejected" || o === "silence" || o === "conceded");
  const accepted = ended.filter((o) => o === "accepted").length;
  const acceptedShare = share(accepted, ended.length);

  const fees = sumBy(paid.map(({ hire, kept }) => ({ chainId: hire.price.chainId, asset: hire.price.asset, amount: kept })));

  // A payment used at a block no reorganisation will change moved its money for good, though no transaction is found.
  // A call at no charge moved no money, so it adds nothing to a figure, not even a line of zero.
  const settled = payments.filter((p) => p.kind === "payment" && (p.status === "settled" || p.status === "used") && BigInt(p.amount) > 0n);
  const byLabel = (mark: Mark) => sumBy(settled.filter((p) => p.label === mark && (mark !== "earned" || !(p.client && shipped.has(lower(p.client))))).map((p) => ({ chainId: p.chainId, asset: p.asset, amount: BigInt(p.amount) })));
  const labels = { earned: byLabel("earned"), commissioned: byLabel("commissioned") };
  const amounts = (list: Amount[]) => (list.length ? list.map(amountText).join("; ") : "None yet");
  const of = (n: number, whole: number, noun: string, pct: number | null) => (whole === 0 ? `None yet: no ${noun}` : `${n} of ${whole} ${noun} (${pct}%)`);

  return [
    {
      id: "paying_hirers",
      title: "Distinct paying hirers",
      value: hirers,
      display: String(hirers),
      method: "Client wallets that paid for at least one hire and were not refunded in full, each counted once. Wallets Shipped Agents runs are left out.",
    },
    {
      id: "repeat_rate",
      title: "Repeat rate",
      value: { repeat, of: hirers, percent: repeatShare },
      display: of(repeat, hirers, hirers === 1 ? "paying hirer" : "paying hirers", repeatShare),
      method: "Paying hirers with two or more paid hires, out of all paying hirers. A team of seats hired with one signature is one hire. The percentage is cut to one decimal, never rounded up.",
    },
    {
      id: "accepted_jobs",
      title: "Accepted-job rate",
      value: { accepted, of: ended.length, percent: acceptedShare },
      display: of(accepted, ended.length, ended.length === 1 ? "ended job" : "ended jobs", acceptedShare),
      method: "Funded jobs that have ended, and how many of them the reviewer accepted, as Shipped's job registry records each ruling. Rejected, conceded and silently refunded jobs count against it; jobs refunded without a ruling are left out.",
    },
    {
      id: "fees",
      title: "Fees from wallets Shipped Agents does not run",
      value: fees,
      display: amounts(fees),
      method: "What hirers paid for hires and did not get back: a run's or a seat's x402 payment less the till's refunds, and a job's amount times the share its ruling gave the agent, less what the agent paid back for parts that failed.",
    },
    {
      id: "payments_by_label",
      title: "Agent payments by label",
      value: labels,
      display: `Earned: ${amounts(labels.earned)}. Commissioned: ${amounts(labels.commissioned)}.`,
      method: "Settled purchases in every agent's public ledger, summed per label and asset. Earned payments on jobs for wallets Shipped Agents runs are left out of the earned total. The labels are never added together.",
    },
  ];
}

/**
 * The wallets Shipped Agents runs: every agent wallet (current, earlier and still being provisioned), the desk, the
 * till, the treasury, the revenue wallet, the operators, the card wallet and the bond pool.
 */
export function shippedWallets({ config, store, index, desk, till, card, pool }: { config: Config; store: Store; index?: Indexer; desk: Address; till?: Address | null; card?: Address | null; pool?: Address | null }): () => ShippedWallet[] {
  return () => {
    const out = new Map<string, ShippedWallet>();
    const add = (address: string | null | undefined, role: ShippedWallet["role"]) => {
      if (!address || address === zeroAddress) return;
      const key = lower(address);
      if (!out.has(key)) out.set(key, { address: getAddress(address), role });
    };
    for (const agent of store.agents.list()) {
      add(agent.wallet, "agent");
      for (const e of index?.events(agent.agent_id, "WalletSet") ?? []) add(e.args.wallet, "agent");
    }
    for (const pending of store.pending.list()) add(pending.wallet, "agent");
    add(desk, "desk");
    add(till, "till");
    add(config.treasury, "treasury");
    add(config.revenueWallet, "revenue");
    for (const operator of config.operators) add(operator, "operator");
    add(card, "card");
    add(pool, "pool");
    return [...out.values()];
  };
}

/** The till's view of a task's payment, as `createTill` exposes it. */
interface TillView {
  address: Address;
  forTask: (taskId: string) => { id: string; payer: string | null; amount: string; settle_tx: string | null; state: string; bundle?: string | null }[];
  moves: (paymentId: string) => { kind: "release" | "refund"; to_address: string; value: string; tx: string | null; state: string }[];
  /** A bundle's payment, one row for each seat's part, in the bundle's order. */
  bundle?: (id: string) => { id: string; amount: string }[];
}

const refundPaid = (db: Store["db"], taskId: string) => {
  const paid = paidRefund(db, taskId);
  return paid && { refund: { amount: (JSON.parse(paid.refund) as Refund).amount, tx: paid.tx as Hash | null } };
};

/** Every hire the desk opened, with each bundle's payment once, from its own store and the till: the published export. */
export function storeHires({ config, store, till, index, desk }: { config: Config; store: Store; till?: TillView | null; index: Indexer; desk: Address }): () => HireList {
  return () => {
    const bundles = new Map<string, { payment: BundlePayment; places: Map<string, number> }>();
    const placeIn = (id: string, payment: string) => {
      let bundle = bundles.get(id);
      if (!bundle) {
        const rows = till?.bundle?.(id) ?? [];
        const parts = rows.map((p) => p.amount);
        bundle = { payment: { id, amount: parts.reduce((sum, a) => sum + BigInt(a), 0n).toString(), parts }, places: new Map(rows.map((p, n) => [p.id, n])) };
        bundles.set(id, bundle);
      }
      return { id, part: bundle.places.get(payment) ?? -1 };
    };
    const opened = new Map(index.allEngagements(desk).map((e) => [e.id.toString(), e]));
    const tasks = store.tasks.inState("paying", "opening", "awaiting_funds", "working", "delivered", "paid", "refunded", "ended", "failed");
    const out: Hire[] = [];
    for (const task of tasks) {
      if (task.parent || !task.engagement_id) continue;
      const quote = store.quotes.get(task.quote_id);
      const agent = store.agents.get(task.agent_id);
      const engagement = opened.get(task.engagement_id);
      const payment = till?.forTask(task.id).find((p) => p.settle_tx && p.payer && p.state !== "void") ?? null;
      out.push({
        engagementId: task.engagement_id,
        agentId: task.agent_id,
        agentWallet: getAddress(agent?.wallet ?? zeroAddress),
        client: getAddress(task.client),
        provider: engagement?.provider ?? desk,
        product: task.product,
        openedAt: engagement?.openedAt ?? task.created_at,
        price: { chainId: config.chainId, asset: USDG, amount: quote?.price ?? "0" },
        payment: payment ? { payer: getAddress(payment.payer!), amount: payment.amount, tx: payment.settle_tx as Hash, ...(payment.bundle ? { bundle: placeIn(payment.bundle, payment.id) } : {}) } : null,
        moves: payment ? till!.moves(payment.id).filter((m) => m.state === "done" && m.tx).map((m) => ({ kind: m.kind, to: getAddress(m.to_address), amount: m.value, tx: m.tx as Hash })) : [],
        job: task.job_id ? { id: task.job_id, outcome: task.outcome, ...refundPaid(store.db, task.id) } : null,
      });
    }
    const hires = out.sort((a, b) => a.openedAt - b.openedAt || a.engagementId.localeCompare(b.engagementId, "en", { numeric: true }));
    return { bundles: [...bundles.values()].map((b) => b.payment), hires };
  };
}

export interface NumbersDocument {
  format: typeof NUMBERS_FORMAT;
  asOf: number;
  chainId: number;
  registry: Address;
  /** The block the registry's history is read from. */
  fromBlock: string;
  /** The providers whose engagements are Shipped Agents' hires. */
  providers: Address[];
  till: Address | null;
  figures: Figure[];
  excluded: ShippedWallet[];
  /** The agents whose public ledgers the label totals come from. */
  ledgers: { agentId: string; export: string; checkpoints: string }[];
  hires: string;
}

/**
 * The public numbers, recomputed at most once a minute. `jobOf` reads the jobs' outcomes from Shipped's registry, so
 * the job figures come from the chain.
 */
export function numbers({ config, hires, record, excluded, jobOf, agents, desk, till, now = () => Math.floor(Date.now() / 1000), ttl = 60 }: {
  config: Config;
  hires: () => HireList;
  record: Pick<PublicRecord, "syncAll" | "allPayments">;
  excluded: () => ShippedWallet[];
  jobOf: JobOf;
  agents: () => string[];
  desk: Address;
  till: Address | null;
  now?: () => number;
  ttl?: number;
}) {
  let cached: { at: number; value: Promise<{ doc: NumbersDocument; list: HireList }> } | null = null;

  async function compute() {
    record.syncAll();
    const list = hires();
    const jobs = new Map<string, JobFacts | null>();
    for (const hire of list.hires) if (hire.job && !jobs.has(hire.job.id)) jobs.set(hire.job.id, await jobOf(hire.job.id));
    const wallets = excluded();
    const doc: NumbersDocument = {
      format: NUMBERS_FORMAT,
      asOf: now(),
      chainId: config.chainId,
      registry: config.engagementRegistry!,
      fromBlock: config.registryFromBlock.toString(),
      providers: [desk],
      till,
      figures: figures({ hires: list.hires, jobs, payments: record.allPayments(), excluded: wallets }),
      excluded: wallets,
      ledgers: agents().map((agentId) => ({ agentId, export: `/agents/${agentId}/ledger.jsonl`, checkpoints: `/agents/${agentId}/checkpoints.json` })),
      hires: "/numbers/hires.json",
    };
    return { doc, list };
  }

  const current = () => {
    if (!cached || now() - cached.at >= ttl) {
      const value = compute();
      cached = { at: now(), value };
      value.catch(() => {
        cached = null;
      });
    }
    return cached.value;
  };

  return {
    document: async () => (await current()).doc,
    async hires() {
      const { doc, list } = await current();
      return { format: HIRES_FORMAT, asOf: doc.asOf, ...list };
    },
    async hiresV1() {
      const { doc, list } = await current();
      return { format: HIRES_V1, asOf: doc.asOf, hires: hiresV1(list) };
    },
    page: async () => numbersPage((await current()).doc),
  };
}

export type Numbers = ReturnType<typeof numbers>;

/** The tokens of the built-in chains, by address: numbers.json and `verify numbers` write amounts from this one table. */
const UNITS = new Map([...chainRegistry({}).chains.values()].flatMap((c) => c.assets.map((a) => [lower(a.address), a] as const)));
export const unitOf = (asset: string) => UNITS.get(lower(asset));

/** An amount as numbers.json writes it: in a built-in token's units, or in base units of any other token. */
export const amountText = (a: Amount) => {
  const unit = unitOf(a.asset);
  return unit ? format(BigInt(a.amount), unit) : `${a.amount} units of ${a.asset} on chain ${a.chainId}`;
};

const dateTime = (seconds: number) => new Date(seconds * 1000).toISOString().replace(".000Z", " UTC").replace("T", " ");

export function numbersPage(doc: NumbersDocument): string {
  const block = (f: Figure) => `<section><h2>${escape(f.title)}</h2><p class="totals"><strong class="first">${escape(f.display)}</strong></p><p class="muted">${escape(f.method)}</p></section>`;
  const demand = doc.figures.filter((f) => f.id !== "payments_by_label");
  const labels = doc.figures.find((f) => f.id === "payments_by_label");
  const wallets = doc.excluded.length
    ? table(`${plural(doc.excluded.length, "wallet")} Shipped Agents runs`, ["Wallet", "Role"], doc.excluded.map((w) => [`<code>${escape(w.address)}</code>`, escape(ROLES[w.role])]))
    : "<p>No wallets are listed.</p>";
  return layout(
    "Numbers · Shipped Agents",
    `<h1>Public numbers</h1>
<p class="lede">Figures about the hires of Shipped Agents and the payments its agents made, each with its method. Anyone can recompute every one of them from Robinhood Chain and the public exports with <code>npm run cli -- verify numbers</code>, in a checkout of ${REPOSITORY}.</p>
<p class="muted">As of ${escape(dateTime(doc.asOf))}. Small numbers are shown as they are.</p>
${demand.map(block).join("")}
${labels ? `<section><h2>${escape(labels.title)}</h2><p class="totals"><strong>${escape(labels.display)}</strong></p><p class="muted">${escape(labels.method)}</p><p>Only earned payments count as demand for the product paid. Commissioned payments are disclosed here and never counted as demand. A count of agents is not demand for anyone's product either, so none is shown.</p></section>` : ""}
<h2>Wallets left out of every figure</h2>
<p>These are the wallets Shipped Agents runs. Hires from them, payments from them and earned payments on their jobs count toward nothing above.</p>
${wallets}
<h2>Sources</h2>
<dl>
<dt>Engagement Registry</dt><dd><code>${escape(doc.registry)}</code> on chain ${doc.chainId}, read from block ${escape(doc.fromBlock)}</dd>
<dt>Providers</dt><dd>${doc.providers.map((p) => `<code>${escape(p)}</code>`).join("<br>")}</dd>
<dt>Till</dt><dd>${doc.till ? `<code>${escape(doc.till)}</code>` : "None: x402 payments are off"}</dd>
<dt>Hires</dt><dd><a href="${escape(doc.hires)}">Every hire with its payment and its transactions</a></dd>
<dt>Ledgers</dt><dd>${doc.ledgers.length ? doc.ledgers.map((l) => `<a href="${escape(l.export)}">Agent ${escape(l.agentId)}</a>`).join(", ") : "None yet"}</dd>
</dl>
<footer class="muted"><a href="/numbers.json">These numbers as JSON</a></footer>`,
  );
}

/** `GET /numbers`, `/numbers.json` and `/numbers/hires.json`. */
export function mountNumbers(app: Hono, figures: Numbers) {
  const send = (c: Context, body: string, type: string) => c.body(body, 200, { ...RECORD_HEADERS, "content-type": type, "cache-control": "public, max-age=60, stale-while-revalidate=300", "access-control-allow-origin": "*" });
  app.get("/numbers", async (c) => send(c, await figures.page(), "text/html; charset=utf-8"));
  app.get("/numbers.json", async (c) => send(c, JSON.stringify(await figures.document()), "application/json; charset=utf-8"));
  app.get("/numbers/hires.json", async (c) => send(c, JSON.stringify(await (c.req.query("format") === "v2" ? figures.hires() : figures.hiresV1())), "application/json; charset=utf-8"));
}
