import { randomUUID } from "node:crypto";
import { formatUnits, getAddress, type Address } from "viem";
import { USDG } from "./chain.ts";
import { assetOf, chainRegistry } from "./chains.ts";
import type { SeatSettings } from "./config.ts";
import { DeskError } from "./errors.ts";
import type { Books } from "./ledger.ts";
import { silent, type Logger } from "./log.ts";
import type { Usage as RunUsage } from "./runs.ts";
import type { Till } from "./settlement.ts";
import type { Bill, UsageBill } from "./shapes.ts";
import type { HoldingRow, PeriodRow, Store, TaskRow } from "./store.ts";

/**
 * What a seat uses, what it costs the client, and how that is paid.
 *
 * Usage is the model's cost for the seat's runs and what the agent spent from its wallet, which Shipped funds. Both
 * are counted over time windows of the seat's agent: one agent serves one client at a time, and it is wiped between
 * clients. Spend counts in dollar stablecoins at one dollar a token; anything else the agent pays is listed and not
 * billed. A charge is the cost plus the markup (SA_USAGE_MARKUP_BPS), rounded up to a whole unit.
 *
 * Caps apply to each paid month: the month's charges for the model and for spend, each against its cap plus the
 * top-ups paid in that month. At SA_SEAT_WARN_PERCENT (80%) the client is warned once; at the cap new messages and
 * scheduled work wait.
 *
 * Billing is in arrears. Each renewal bills the charges since the last bill (`billed_through`) up to the moment it
 * was quoted, less any credit from top-ups; what is used after that point goes on the next renewal. A top-up is usage
 * paid in advance: it raises the caps at once and is credited against the next bill. When the seat is released, what
 * was used since the last bill is settled against the credit left, and the rest of the credit goes back to the payer.
 * Usage nobody renews for beyond the credit is Shipped's cost, which the caps bound.
 *
 * Every amount is an integer in USDG's smallest unit (6 decimals).
 */

const TOPUP_TTL = 3_600;

export interface Metered {
  from: number;
  to: number;
  model: { turns: number; input: number; output: number; cacheRead: number; cacheWrite: number; cost: bigint };
  /** Each label and asset the agent paid in. `cost` is null for an asset that is not a dollar stablecoin. */
  spend: { label: string; chainId: number; asset: Address; symbol: string; amount: bigint; cost: bigint | null }[];
  cost: { model: bigint; spend: bigint };
}

export interface TopupRow {
  id: string;
  holding_id: string;
  agent_id: string;
  client: string;
  model: string;
  spend: string;
  amount: string;
  state: "open" | "paying" | "paid" | "void" | "expired";
  created_at: number;
  expires_at: number;
  paid_at: number | null;
  /** Credit used against a bill: this much of the top-up moves to revenue. */
  applied: string;
  /** 1 once the holding is released: what was not applied goes back. */
  closed: number;
  settled: number;
}

export interface CapState {
  model: { used: bigint; cap: bigint; percent: number };
  spend: { used: bigint; cap: bigint; percent: number };
  /** Set when a cap is reached: new messages wait for a top-up or the next month. */
  reached: "model" | "spend" | null;
  warnings: string[];
}

const usdg = (units: bigint | string) => `${formatUnits(BigInt(units), 6)} USDG`;
const day = (unix: number) => new Date(unix * 1000).toISOString().slice(0, 10);
/** Nanodollars as USDG units, to the nearest. */
const micro = (nanos: number) => (BigInt(nanos) + 500n) / 1000n;
const percent = (used: bigint, cap: bigint) => (cap === 0n ? 100 : Number((used * 10_000n) / cap) / 100);

export type TopupRequest = { model: bigint; spend: bigint };

export function seatUsage({ store, books, runs, till, settings, log = silent, now = () => Math.floor(Date.now() / 1000) }: { store: Store; books: Books; runs: Pick<RunUsage, "usageFor" | "usageBetween">; till: Till; settings: SeatSettings; log?: Logger; now?: () => number }) {
  const { db } = store;
  db.exec(`
    create table if not exists seat_topups (
      id text primary key, holding_id text not null, agent_id text not null, client text not null, model text not null,
      spend text not null, amount text not null, state text not null, created_at integer not null, expires_at integer not null,
      paid_at integer, applied text not null default '0', closed integer not null default 0, settled integer not null default 0
    );
    create index if not exists seat_topups_holding on seat_topups(holding_id, state);
  `);
  const all = <T>(sql: string, ...args: (string | number)[]) => db.prepare(sql).all(...args) as T[];
  const one = <T>(sql: string, ...args: (string | number)[]) => db.prepare(sql).get(...args) as T | undefined;
  const run = (sql: string, ...args: (string | number | null)[]) => db.prepare(sql).run(...args);
  const registry = chainRegistry({});

  const charge = (cost: bigint) => cost + (cost * BigInt(settings.markupBps) + 9_999n) / 10_000n;

  /** A dollar stablecoin's amount in USDG units, or null for anything else. */
  function dollars(chainId: number, asset: Address, amount: bigint): bigint | null {
    if (getAddress(asset) === USDG) return amount;
    const spec = assetOf(registry, chainId, asset);
    if (!spec?.dollar) return null;
    return spec.decimals >= 6 ? amount / 10n ** BigInt(spec.decimals - 6) : amount * 10n ** BigInt(6 - spec.decimals);
  }

  function symbolOf(chainId: number, asset: Address) {
    if (getAddress(asset) === USDG) return "USDG";
    return assetOf(registry, chainId, asset)?.symbol ?? asset;
  }

  /** What the agent's runs cost and what it paid, from `from` up to but not including `to`. */
  function meter(agentId: string, from: number, to: number): Metered {
    const u = runs.usageBetween(agentId, from, to);
    const model = { turns: u.turns, input: u.input, output: u.output, cacheRead: u.cacheRead, cacheWrite: u.cacheWrite, cost: micro(u.costNanos) };
    const spent = new Map<string, Metered["spend"][number]>();
    for (const p of books(agentId).payments((e) => e.kind === "payment" && e.at >= from && e.at < to)) {
      if (p.status === "failed") continue;
      const label = p.mark ?? "unmarked";
      const asset = getAddress(p.asset);
      const key = `${label}:${p.chainId}:${asset}`;
      const entry = spent.get(key) ?? { label, chainId: p.chainId, asset, symbol: symbolOf(p.chainId, asset), amount: 0n, cost: dollars(p.chainId, asset, 0n) };
      entry.amount += BigInt(p.amount);
      entry.cost = dollars(p.chainId, asset, entry.amount);
      spent.set(key, entry);
    }
    const spend = [...spent.values()].sort((x, y) => x.label.localeCompare(y.label) || x.chainId - y.chainId || x.asset.localeCompare(y.asset));
    return { from, to, model, spend, cost: { model: model.cost, spend: spend.reduce((sum, s) => sum + (s.cost ?? 0n), 0n) } };
  }

  const topups = (holdingId: string) => all<TopupRow>("select * from seat_topups where holding_id = ? order by created_at, id", holdingId);
  const paidIn = (holdingId: string, from: number, to: number) => topups(holdingId).filter((t) => t.state === "paid" && t.paid_at! >= from && t.paid_at! < to);
  const credit = (holdingId: string) => topups(holdingId).filter((t) => t.state === "paid" && t.closed === 0).reduce((sum, t) => sum + BigInt(t.amount) - BigInt(t.applied), 0n);

  /** Uses up to `amount` of the holding's credit, oldest top-up first. Returns what it used. */
  function applyCredit(holdingId: string, amount: bigint): bigint {
    let left = amount;
    for (const t of topups(holdingId).filter((t) => t.state === "paid" && t.closed === 0)) {
      if (left === 0n) break;
      const free = BigInt(t.amount) - BigInt(t.applied);
      const take = free < left ? free : left;
      if (take === 0n) continue;
      run("update seat_topups set applied = ? where id = ?", (BigInt(t.applied) + take).toString(), t.id);
      left -= take;
    }
    return amount - left;
  }

  /** The month's charges against its caps, for the period that covers `at`. */
  function caps(holding: HoldingRow, period: PeriodRow, at = now()): CapState {
    const to = Math.min(at + 1, period.end_at);
    const used = meter(holding.agent_id, period.start_at, to);
    const raised = paidIn(holding.id, period.start_at, period.end_at);
    const model = { used: charge(used.cost.model), cap: settings.modelCap + raised.reduce((s, t) => s + BigInt(t.model), 0n) };
    const spend = { used: charge(used.cost.spend), cap: settings.spendCap + raised.reduce((s, t) => s + BigInt(t.spend), 0n) };
    const state: CapState = { model: { ...model, percent: percent(model.used, model.cap) }, spend: { ...spend, percent: percent(spend.used, spend.cap) }, reached: null, warnings: [] };
    for (const kind of ["model", "spend"] as const) {
      const c = state[kind];
      const what = kind === "model" ? "model usage" : "spending";
      if (c.used >= c.cap) {
        state.reached ??= kind;
        const text = `This seat reached its ${what} allowance for the month: ${usdg(c.used)} of ${usdg(c.cap)}. New messages wait until you top up or the next month starts on ${day(period.end_at)}.`;
        store.seats.notice(holding.id, `${kind}:100:${period.start_at}:${c.cap}`, text);
        state.warnings.push(text);
      } else if (c.percent >= settings.warnAt) {
        const text = `This seat used ${Math.floor(c.percent)}% of its ${what} allowance for the month: ${usdg(c.used)} of ${usdg(c.cap)}. A top-up raises it.`;
        store.seats.notice(holding.id, `${kind}:${settings.warnAt}:${period.start_at}:${c.cap}`, text);
        state.warnings.push(text);
      }
    }
    return state;
  }

  /**
   * What the seat may still pay this month, in USDG units before the handling fee: the most its agent can spend before
   * the charge for it passes the month's spending allowance, top-ups included. A run is held to it as it starts.
   */
  function spendLeft(holding: HoldingRow, period: PeriodRow, at = now()): bigint {
    const cap = settings.spendCap + paidIn(holding.id, period.start_at, period.end_at).reduce((s, t) => s + BigInt(t.spend), 0n);
    const spent = meter(holding.agent_id, period.start_at, Math.min(at + 1, period.end_at)).cost.spend;
    let most = (cap * 10_000n) / (10_000n + BigInt(settings.markupBps));
    while (charge(most + 1n) <= cap) most++;
    while (most > 0n && charge(most) > cap) most--;
    return most > spent ? most - spent : 0n;
  }

  /** What a renewal quoted now bills: the seat's fee and the usage since the last bill, less credit. */
  function bill(holding: HoldingRow, fee: bigint, cut = now()): Bill {
    const used = meter(holding.agent_id, holding.billed_through, cut);
    const cost = used.cost.model + used.cost.spend;
    const charged = charge(cost);
    const covered = credit(holding.id);
    const applied = covered < charged ? covered : charged;
    const due = charged - applied;
    return {
      fee: fee.toString(),
      usage: {
        from: holding.billed_through,
        to: cut,
        model: { turns: used.model.turns, inputTokens: used.model.input + used.model.cacheRead + used.model.cacheWrite, outputTokens: used.model.output, cost: used.cost.model.toString() },
        spend: used.spend.map((s) => ({ label: s.label, chainId: s.chainId, asset: s.asset, symbol: s.symbol, amount: s.amount.toString(), cost: s.cost === null ? null : s.cost.toString() })),
        cost: cost.toString(),
        markupBps: settings.markupBps,
        markup: (charged - cost).toString(),
        charge: charged.toString(),
        credit: applied.toString(),
        due: due.toString(),
      },
      total: (fee + due).toString(),
    };
  }

  /** A renewal opened: its bill is paid, so the usage it covered is billed and the credit it counted is used. */
  function billed(holding: HoldingRow, b: Bill) {
    if (!b.usage) return;
    store.tx(() => {
      const fresh = store.seats.get(holding.id)!;
      if (fresh.billed_through >= b.usage!.to) return;
      applyCredit(holding.id, BigInt(b.usage!.credit));
      store.seats.set(holding.id, { billed_through: b.usage!.to });
    });
  }

  /**
   * The holding is being released: what it used since the last bill is paid from the credit left, and every top-up
   * closes, so the rest goes back. Returns the usage nobody pays for.
   */
  function close(holding: HoldingRow, at = now()): { charge: bigint; credited: bigint; unbilled: bigint } {
    return store.tx(() => {
      const fresh = store.seats.get(holding.id)!;
      const open = topups(holding.id).filter((t) => t.state === "paid" && t.closed === 0);
      const used = meter(holding.agent_id, fresh.billed_through, at);
      const charged = charge(used.cost.model + used.cost.spend);
      const credited = open.length ? applyCredit(holding.id, charged) : 0n;
      run("update seat_topups set closed = 1 where holding_id = ? and state = 'paid'", holding.id);
      run("update seat_topups set state = 'expired' where holding_id = ? and state = 'open'", holding.id);
      store.seats.set(holding.id, { billed_through: Math.max(fresh.billed_through, at) });
      return { charge: charged, credited, unbilled: charged - credited };
    });
  }

  /** Moves each top-up's money as far as its credit says: what was applied to revenue, and once closed the rest back. */
  function settle() {
    for (const t of all<TopupRow>("select * from seat_topups where state = 'paid' and settled = 0 order by created_at")) {
      const payment = till.forTask(`topup:${t.id}`).at(-1);
      if (!payment || payment.state !== "held") {
        if (payment && payment.state !== "pending") run("update seat_topups set settled = 1 where id = ?", t.id);
        continue;
      }
      try {
        till.toward(payment.task_id, BigInt(t.applied), t.closed === 1, t.closed ? "Top-up credit not used goes back." : "Top-up credit used against usage.");
      } catch (error) {
        log.warn("usage: top-up movement will be retried", { topup: t.id, error });
      }
    }
  }

  function check(holding: HoldingRow, request: TopupRequest): bigint {
    const amount = request.model + request.spend;
    if (request.model < 0n || request.spend < 0n || amount < settings.topupMin) throw new DeskError(400, "bad_topup", `A top-up is at least ${usdg(settings.topupMin)} in all.`);
    if (amount > settings.topupMax) throw new DeskError(400, "bad_topup", `A top-up is at most ${usdg(settings.topupMax)}. Pay a larger one in parts.`);
    run("update seat_topups set state = 'expired' where holding_id = ? and state = 'open' and expires_at < ?", holding.id, now());
    if (all<TopupRow>("select * from seat_topups where holding_id = ? and state = 'open'", holding.id).length >= 3) throw new DeskError(429, "too_many_topups", "This seat has three top-ups waiting for payment. Pay one, or ask again once one expires: each lasts an hour.", 600);
    return amount;
  }

  const topupView = (t: TopupRow, publicUrl: string) => ({
    id: t.id,
    state: t.state,
    model: t.model,
    spend: t.spend,
    amount: t.amount,
    applied: t.applied,
    createdAt: t.created_at,
    expiresAt: t.expires_at,
    paidAt: t.paid_at,
    pay: t.state === "open" ? `${publicUrl}/v1/seats/${t.agent_id}/topups/${t.id}/pay` : null,
  });

  return {
    meter,
    charge,
    caps,
    spendLeft,
    bill,
    billed,
    close,
    settle,
    credit,
    topups,
    topupView,

    /** Whether a top-up can be ordered, before the holder's signature is spent on it. */
    check,

    /** A top-up order the holder pays over x402 within the hour. It raises the caps of the month it is paid in. */
    order(holding: HoldingRow, request: TopupRequest): TopupRow {
      const amount = check(holding, request);
      const id = randomUUID();
      run(
        "insert into seat_topups (id, holding_id, agent_id, client, model, spend, amount, state, created_at, expires_at) values (?, ?, ?, ?, ?, ?, ?, 'open', ?, ?)",
        id, holding.id, holding.agent_id, holding.client, request.model.toString(), request.spend.toString(), amount.toString(), now(), now() + TOPUP_TTL,
      );
      return one<TopupRow>("select * from seat_topups where id = ?", id)!;
    },

    get: (id: string) => one<TopupRow>("select * from seat_topups where id = ?", id),

    /** Verified and not settled yet: the order is taken and the payment held, in one transaction. */
    hold(id: string, payload: unknown, block: bigint): TopupRow {
      return store.tx(() => {
        const t = one<TopupRow>("select * from seat_topups where id = ?", id);
        if (!t) throw new DeskError(404, "unknown_topup", "No top-up has that id. Ask for a new one.");
        if (t.state !== "open") throw new DeskError(409, "topup_used", t.state === "paying" || t.state === "paid" ? "This top-up is already paid. Nothing more was charged." : "This top-up can no longer be paid. Ask for a new one. Nothing was charged.");
        if (t.expires_at < now()) throw new DeskError(410, "topup_expired", "This top-up expired. Ask for a new one. Nothing was charged.");
        const holding = store.seats.get(t.holding_id);
        if (holding?.state !== "active") throw new DeskError(410, "seat_ended", "This seat is not active, so it cannot be topped up. Nothing was charged.");
        run("update seat_topups set state = 'paying' where id = ?", id);
        try {
          till.hold({ taskId: `topup:${id}`, quoteId: `topup:${id}`, payload, block });
        } catch (error) {
          if (/UNIQUE/.test((error as Error).message)) throw new DeskError(409, "payment_used", "That payment authorization was already used. Nothing more was charged. Pay again from your wallet.");
          throw error;
        }
        return one<TopupRow>("select * from seat_topups where id = ?", id)!;
      });
    },

    /** The payment settled: the caps rise now. */
    paid(id: string, at = now()) {
      return Number(run("update seat_topups set state = 'paid', paid_at = ? where id = ? and state = 'paying'", at, id).changes) === 1;
    },

    /** The payment never settled. */
    voided(id: string) {
      return Number(run("update seat_topups set state = 'void' where id = ? and state = 'paying'", id).changes) === 1;
    },

    /** Model cost and spend of one task, for the operator's accounts. */
    task(task: TaskRow) {
      const model = micro(runs.usageFor(task.id).costNanos);
      const spend: Record<string, string> = {};
      for (const p of books(task.agent_id).payments((e) => e.scope === `task:${task.id}` && e.kind === "payment")) {
        if (p.status === "failed") continue;
        const key = `${p.mark ?? "unmarked"}:${p.chainId}:${getAddress(p.asset)}`;
        spend[key] = (BigInt(spend[key] ?? "0") + BigInt(p.amount)).toString();
      }
      return { model: model.toString(), spend };
    },
  };
}

export type SeatUsage = ReturnType<typeof seatUsage>;

type Statement = {
  agentId: string;
  client: string;
  asOf: number;
  markupBps: number;
  months: { start: number; end: number; endedAt: number | null; model: { cost: string; charge: string; cap: string; percent: number; turns: number }; spend: { items: { label: string; symbol: string; amount: string; cost: string | null }[]; charge: string; cap: string; percent: number } }[];
  bills: { fee: string; usage: UsageBill | null; total: string }[];
  unbilled: { from: number; to: number; charge: string };
  credit: string;
  topups: { amount: string; state: string; paidAt: number | null; applied: string }[];
  notices: { at: number; text: string }[];
};

const LABELS: Record<string, string> = { earned: "Earned", commissioned: "Commissioned", unmarked: "Other" };
const escape = (value: unknown) => String(value).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
const money = (units: string) => `${formatUnits(BigInt(units), 6)} USDG`;
const date = (unix: number) => new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" }).format(new Date(unix * 1000));

const PAGE_CSS = `*{box-sizing:border-box}body{margin:0;background:#faf9f6;color:#1c1b19;font:16px/1.55 ui-sans-serif,system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;-webkit-font-smoothing:antialiased}main{max-width:760px;margin:0 auto;padding:40px 20px 64px}h1{font-size:28px;line-height:1.2;margin:0 0 8px}h2{font-size:18px;margin:36px 0 10px;padding-top:18px;border-top:1px solid #e7e4dc}p{margin:0 0 10px}.muted{color:#66645e}table{width:100%;border-collapse:collapse;margin:12px 0;font-size:14px}th,td{text-align:left;padding:8px 10px 8px 0;border-bottom:1px solid #ece9e2;vertical-align:top}th{font-weight:600;color:#66645e}td.n{text-align:right;font-variant-numeric:tabular-nums}.notice{padding:10px 12px;background:#fff6e5;border:1px solid #f1dfb8;border-radius:6px}@media (max-width:560px){main{padding:28px 16px 48px}h1{font-size:24px}}`;

/** The usage statement as a page the seat's holder reads in a browser. */
export function statementPage(s: Statement, publicUrl: string): string {
  const months = s.months
    .slice()
    .reverse()
    .map((m) => {
      const spend = m.spend.items.map((i) => `<tr><td>${escape(LABELS[i.label] ?? i.label)} in ${escape(i.symbol)}</td><td class="n">${escape(i.cost === null ? `${i.amount} units, not billed` : money(i.cost))}</td></tr>`).join("");
      return `<h2>${escape(date(m.start))} to ${escape(date(m.endedAt ?? m.end))}</h2>
<table><tbody>
<tr><td>Model, ${m.model.turns} turns</td><td class="n">${escape(money(m.model.charge))} of ${escape(money(m.model.cap))}</td></tr>
${spend}
<tr><td>Spending</td><td class="n">${escape(money(m.spend.charge))} of ${escape(money(m.spend.cap))}</td></tr>
</tbody></table>`;
    })
    .join("");
  const bills = s.bills
    .filter((b) => b.usage)
    .map((b) => `<tr><td>${escape(date(b.usage!.from))} to ${escape(date(b.usage!.to))}</td><td class="n">${escape(money(b.usage!.charge))}</td><td class="n">${escape(money(b.usage!.credit))}</td><td class="n">${escape(money(b.usage!.due))}</td></tr>`)
    .join("");
  const notices = s.notices.slice(-3).map((n) => `<p class="notice">${escape(n.text)}</p>`).join("");
  const topups = s.topups.filter((t) => t.state === "paid").map((t) => `<tr><td>${escape(date(t.paidAt!))}</td><td class="n">${escape(money(t.amount))}</td><td class="n">${escape(money(t.applied))}</td></tr>`).join("");
  const markup = s.markupBps ? ` Charges include a ${s.markupBps / 100}% handling fee on cost.` : " Charges are at cost.";
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="robots" content="noindex"><title>Usage of seat ${escape(s.agentId)} · Shipped Agents</title><style>${PAGE_CSS}</style></head><body><main>
<h1>Usage of seat ${escape(s.agentId)}</h1>
<p class="muted">For ${escape(s.client)}, as of ${escape(date(s.asOf))}.</p>
<p>Your seat's usage is the model's cost for its work and what the agent paid from its wallet. Each month has an allowance for both. Usage is billed on your next renewal.${escape(markup)}</p>
${notices}
<p>Not billed yet: <strong>${escape(money(s.unbilled.charge))}</strong> since ${escape(date(s.unbilled.from))}. Credit from top-ups: <strong>${escape(money(s.credit))}</strong>.</p>
${months}
${bills ? `<h2>Billed on renewals</h2><table><thead><tr><th>Usage</th><th>Charge</th><th>Credit</th><th>Paid</th></tr></thead><tbody>${bills}</tbody></table>` : ""}
${topups ? `<h2>Top-ups</h2><table><thead><tr><th>Paid</th><th>Amount</th><th>Used</th></tr></thead><tbody>${topups}</tbody></table>` : ""}
<p class="muted">The same statement as data: <code>${escape(`${publicUrl}/v1/seats/${s.agentId}/usage`)}</code>.</p>
</main></body></html>`;
}
