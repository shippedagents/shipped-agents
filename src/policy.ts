import { getAddress, isAddress, zeroAddress, type Address } from "viem";
import { DEEDS, USDG } from "@shippedcalls/sdk";
import { assetOf, chainRegistry, specOf, type Registry } from "./chains.ts";
import type { Config } from "./config.ts";
import { bondOf } from "./terms-shape.ts";

/** Native ETH is written as the zero address. */
export const NATIVE: Address = zeroAddress;

/** Dollar amounts are compared at 18 decimals, so no stablecoin amount is ever rounded on the way in. */
export const DOLLAR_DECIMALS = 18;

export interface AssetRule {
  chainId: number;
  asset: Address;
  symbol: string;
  decimals: number;
  perPayment: bigint;
  perJob: bigint;
  perDay: bigint;
}

/** Caps in dollars, at 18 decimals. */
export interface DollarCaps {
  perPayment: bigint;
  perJob: bigint;
  perDay: bigint;
}

export interface Policy {
  rules: readonly AssetRule[];
  /** Addresses an agent never pays, whatever a skill or a brief says. Private configuration: never printed or served. */
  blocked: readonly Address[];
  /**
   * One cap over every dollar stablecoin on every chain, on top of each asset's own rule, so a second chain shares
   * the agent's headroom instead of adding to it. `assets` are `chainId:address` keys. Null when no rule is for a
   * dollar stablecoin; policies built by hand may leave it out.
   */
  dollars?: { caps: DollarCaps; assets: readonly string[] } | null;
  /** Set for a seat's run, what the seat may still pay this month, and for a hire's part, its share of the job's cap. */
  allowance?: Allowance | null;
  /** What a job's bond may be. Without it, no bond is posted. */
  bond?: BondRule | null;
}

/**
 * A job's bond is a share of its price locked in the job, not a purchase, so the purchase caps neither hold it nor
 * count it. It goes only to Shipped's registry, in one asset, and is at most the bond on the largest job the desk
 * quotes. A client who rejects the work takes the bond, so what an agent locks in bonds over a day is bounded too: by
 * SA_BOND_DAY when the operator sets it, or else by the day cap of the bond's asset or one bond on the largest job,
 * whichever is more.
 */
export interface BondRule {
  chainId: number;
  asset: Address;
  to: Address;
  most: bigint;
  /** The day's bonds as the operator set them (SA_BOND_DAY); null for the asset's day cap or `quoted`, whichever is more. */
  day?: bigint | null;
  /** The bond on the largest job new quotes name, at most SA_HIRE_BOND_CAP; `most` when absent. */
  quoted?: bigint;
}

/**
 * The bond rule of a desk that quotes jobs up to `jobMax` and bonds `workerBondBps` of each price. SA_HIRE_BOND_CAP
 * lowers the bond new quotes name and is not held here, so a job accepted before the cap was set or lowered still
 * posts the bond its signed terms name.
 */
export const bondRule = ({ chainId, prices, workerBondBps, bondDay = null, bondCap = null }: { chainId: number; prices: { jobMax: bigint }; workerBondBps: number; bondDay?: bigint | null; bondCap?: bigint | null }): BondRule => ({
  chainId,
  asset: USDG,
  to: DEEDS,
  most: bondOf(prices.jobMax, workerBondBps),
  day: bondDay,
  ...(bondCap !== null ? { quoted: bondOf(prices.jobMax, workerBondBps, bondCap) } : {}),
});

/**
 * A desk's spending policy, built from its config as the desk builds it: the asset rules and blocked payees, the bond
 * rule, and the dollar stablecoins its chain registry and `SA_DOLLAR_ASSETS` count, which seat allowances and the dollar
 * total are measured in.
 */
export const deskPolicy = (config: Pick<Config, "caps" | "blocked" | "chainId" | "prices" | "workerBondBps" | "bondDay" | "env"> & Partial<Pick<Config, "bondCap">>, registry?: Registry): Policy =>
  policyOf(config.caps, config.blocked ?? [], { bond: bondRule(config), ...(registry ? { registry } : {}), ...capSettings(config.env) });

/** A day of bonds: as set, or else the day cap of the bond's asset or one largest bond, whichever is more. */
export const dayOfBonds = (most: bigint, perDay: bigint, set: bigint | null = null) => set ?? (perDay > most ? perDay : most);

/**
 * A seat's spending allowance as one run starts: `left` dollars at 18 decimals, before the handling fee, for every
 * payment the ledger records from entry `from` on. Cards count; assets that are not dollars do not, as in the bill.
 */
export interface Allowance {
  left: bigint;
  from: number;
  /** Which of the agent's payments since then count: every one when absent, or only one part's of a hire worked by subagents. */
  counts?: (payment: { scope: string; call?: string | null }) => boolean;
  /** Set for one part of a hire worked by subagents: the allowance is the part's, and no seat's. */
  part?: true;
  /** What the agent is told when the allowance stops a payment, where it has words of its own; otherwise null. */
  why?: () => string | null;
}

/** What cards bought for an agent may cost, in dollars at 18 decimals: one card, one job, one rolling day. */
export interface CardLimits {
  perCard: bigint;
  perJob: bigint;
  perDay: bigint;
}

export interface Spend {
  chainId: number;
  asset: Address;
  amount: bigint;
  to: Address;
  /**
   * A call at no charge a seller's 402 offered, paid with an EIP-3009 authorization of zero: the only payment of zero
   * allowed. It moves no money; the payee, the token and every cap are checked as for any payment.
   */
  zero?: boolean;
}

export interface Spent {
  job: bigint;
  day: bigint;
}

export class PolicyError extends Error {
  readonly code: string;
  /** For a refusal that time lifts: when it lifts, in unix seconds. Null otherwise. */
  readonly at: number | null;
  constructor(code: string, message: string, at: number | null = null) {
    super(message);
    this.code = code;
    this.at = at;
  }
}

export const assetKey = (chainId: number, asset: Address) => `${chainId}:${getAddress(asset)}`;

/** A dollar amount such as "5" or "0.25", in dollars at 18 decimals. */
export function parseDollars(value: string, what: string): bigint {
  if (!/^\d+(\.\d{1,18})?$/.test(value)) throw new Error(`${what} is a dollar amount such as 5 or 0.25.`);
  const [whole, fraction = ""] = value.split(".");
  return BigInt(whole!) * 10n ** 18n + BigInt(fraction.padEnd(18, "0"));
}

/**
 * Env: `SA_CAPS_TOTAL`, the cap across every dollar stablecoin on every chain, as JSON with dollar amounts
 * (`{ "perPayment": "5", "perJob": "20", "perDay": "50" }`); without it, each of the three is the largest of that cap
 * among the dollar stablecoin rules, so adding a chain never adds exposure. `SA_DOLLAR_ASSETS`: further tokens to
 * count as dollars, `chainId:address` comma-separated, for chains the registry does not describe.
 */
export function capSettings(env: NodeJS.ProcessEnv = process.env): { total: DollarCaps | null; dollars: string[] } {
  let total: DollarCaps | null = null;
  if (env.SA_CAPS_TOTAL) {
    let raw: Record<string, unknown>;
    try {
      raw = JSON.parse(env.SA_CAPS_TOTAL) as Record<string, unknown>;
    } catch {
      throw new Error("SA_CAPS_TOTAL is JSON: { perPayment, perJob, perDay } in dollars.");
    }
    total = { perPayment: parseDollars(String(raw.perPayment), "SA_CAPS_TOTAL.perPayment"), perJob: parseDollars(String(raw.perJob), "SA_CAPS_TOTAL.perJob"), perDay: parseDollars(String(raw.perDay), "SA_CAPS_TOTAL.perDay") };
  }
  const dollars = (env.SA_DOLLAR_ASSETS ?? "").split(",").map((v) => v.trim()).filter(Boolean).map((entry) => {
    const [chain, address] = entry.split(":");
    if (!/^\d+$/.test(chain ?? "") || !isAddress(address ?? "", { strict: false })) throw new Error(`SA_DOLLAR_ASSETS: ${entry} is not chainId:address.`);
    return assetKey(Number(chain), address as Address);
  });
  return { total, dollars };
}

const scale = (decimals: number) => 10n ** BigInt(DOLLAR_DECIMALS - decimals);

/** An amount of a dollar stablecoin in dollars at 18 decimals, or null when the asset does not count as dollars. */
export function dollarValue(policy: Policy, chainId: number, asset: Address, amount: bigint, decimals: number): bigint | null {
  if (!policy.dollars?.assets.includes(assetKey(chainId, asset))) return null;
  return amount * scale(decimals);
}

function ordered(caps: { a: bigint; b: bigint; c: bigint }, what: string) {
  if (caps.a <= 0n || caps.b <= 0n || caps.c <= 0n) throw new Error(`Every cap for ${what} has to be above zero.`);
  if (caps.a > caps.b || caps.b > caps.c) throw new Error(`${what}'s caps have to grow from a payment to a job to a day.`);
}

/**
 * Frozen at boot from configuration. No tool writes it, so the model cannot widen it. A rule that could never pass,
 * two rules for one asset or one symbol on a chain, a rule whose token the chain registry describes differently, an
 * ETH rule on a chain where agents hold no gas, or a dollar total with nothing to apply to, is a configuration mistake
 * and stops the boot.
 */
export function policyOf(rules: AssetRule[], blocked: Address[] = [], options: { total?: DollarCaps | null; dollars?: readonly string[]; registry?: Registry; bond?: BondRule | null } = {}): Policy {
  const registry = options.registry ?? chainRegistry();
  const settings = options.total === undefined || options.dollars === undefined ? capSettings() : null;
  const seen = new Set<string>();
  const symbols = new Set<string>();
  for (const rule of rules) {
    const key = assetKey(rule.chainId, rule.asset);
    if (seen.has(key)) throw new Error(`Two spending rules cover ${rule.symbol} on chain ${rule.chainId}.`);
    seen.add(key);
    if (symbols.has(`${rule.chainId}:${rule.symbol}`)) throw new Error(`Two spending rules on chain ${rule.chainId} are called ${rule.symbol}.`);
    symbols.add(`${rule.chainId}:${rule.symbol}`);
    if (!Number.isInteger(rule.decimals) || rule.decimals < 0 || rule.decimals > 36) throw new Error(`${rule.symbol} has an impossible number of decimals.`);
    ordered({ a: rule.perPayment, b: rule.perJob, c: rule.perDay }, rule.symbol);
    const spec = specOf(registry, rule.chainId);
    if (!spec) continue;
    const known = assetOf(registry, rule.chainId, rule.asset);
    if (!known) throw new Error(`A spending rule names ${getAddress(rule.asset)} on ${spec.name}, which the chain registry does not list. Add the token to SA_CHAINS with its decimals and signing domain first.`);
    if (known.symbol !== rule.symbol) throw new Error(`The token at ${known.address} on ${spec.name} is ${known.symbol}, and its spending rule calls it ${rule.symbol}.`);
    if (known.decimals !== rule.decimals) throw new Error(`${known.symbol} on ${spec.name} has ${known.decimals} decimals, and its spending rule says ${rule.decimals}.`);
    if (known.address === NATIVE && !spec.gas) throw new Error(`There is an ETH spending rule for ${spec.name}, where agents hold no gas. Turn gas on for it in SA_CHAINS or drop the rule.`);
  }

  const extra = options.dollars ?? settings!.dollars;
  const dollarRules = rules.filter((rule) => {
    const key = assetKey(rule.chainId, rule.asset);
    const listed = extra.includes(key) || assetOf(registry, rule.chainId, rule.asset)?.dollar === true;
    if (!listed) return false;
    if (getAddress(rule.asset) === NATIVE) throw new Error(`ETH on chain ${rule.chainId} cannot count as a dollar stablecoin.`);
    if (rule.decimals > DOLLAR_DECIMALS) throw new Error(`${rule.symbol} has ${rule.decimals} decimals; a dollar stablecoin may have at most ${DOLLAR_DECIMALS}.`);
    return true;
  });
  const configured = options.total === undefined ? settings!.total : options.total;
  if (configured && dollarRules.length === 0) throw new Error("A dollar total is set, and no spending rule is for a dollar stablecoin.");
  const max = (pick: (r: AssetRule) => bigint) => dollarRules.reduce((top, r) => (pick(r) * scale(r.decimals) > top ? pick(r) * scale(r.decimals) : top), 0n);
  const caps = configured ?? (dollarRules.length ? { perPayment: max((r) => r.perPayment), perJob: max((r) => r.perJob), perDay: max((r) => r.perDay) } : null);
  if (caps) ordered({ a: caps.perPayment, b: caps.perJob, c: caps.perDay }, "the dollar total");

  const bond = options.bond ? Object.freeze({ ...options.bond, asset: getAddress(options.bond.asset), to: getAddress(options.bond.to) }) : null;
  if (bond && bond.most < 0n) throw new Error("The largest bond cannot be below zero.");

  return Object.freeze({
    rules: Object.freeze(rules.map((rule) => Object.freeze({ ...rule, asset: getAddress(rule.asset) }))),
    blocked: Object.freeze(blocked.map((address) => getAddress(address))),
    dollars: caps ? Object.freeze({ caps: Object.freeze({ ...caps }), assets: Object.freeze(dollarRules.map((r) => assetKey(r.chainId, r.asset))) }) : null,
    bond,
  });
}

export function ruleFor(policy: Policy, chainId: number, asset: Address): AssetRule | undefined {
  const wanted = getAddress(asset);
  return policy.rules.find((rule) => rule.chainId === chainId && rule.asset === wanted);
}

/**
 * The whole refusal for a blocked payee. It names neither the payee, the list nor the reason, so none of them leaks.
 */
export const PAYEE_NOT_ALLOWED = "This payee is not allowed.";

export const blocks = (policy: Pick<Policy, "blocked">, address: string) => isAddress(address, { strict: false }) && policy.blocked.includes(getAddress(address));

/** Refuses a payment to nobody, to the payer itself, or to a blocked payee. */
export function checkPayee(policy: Policy, spend: Spend, self: Address) {
  const to = getAddress(spend.to);
  if (to === zeroAddress) throw new PolicyError("bad_payee", "A payment needs a payee.");
  if (to === getAddress(self)) throw new PolicyError("bad_payee", "An agent does not pay itself.");
  if (policy.blocked.includes(to)) throw new PolicyError("payee_not_allowed", PAYEE_NOT_ALLOWED);
}

/**
 * Throws a PolicyError naming the first limit the payment would break: the asset's own rule, then the dollar total
 * when the asset counts as dollars. `dollars` is what the agent already spent in dollar stablecoins, at 18 decimals.
 */
export function check(policy: Policy, spend: Spend, spent: Spent, self: Address, dollars: Spent = { job: 0n, day: 0n }): AssetRule {
  const rule = ruleFor(policy, spend.chainId, spend.asset);
  if (!rule) throw new PolicyError("asset_not_allowed", `Paying ${spend.asset} on chain ${spend.chainId} is not allowed.`);
  if (typeof spend.amount !== "bigint") throw new PolicyError("bad_amount", "An amount is a whole number of the asset's smallest unit.");
  checkPayee(policy, spend, self);
  if (spend.amount < 0n || (spend.amount === 0n && spend.zero !== true)) throw new PolicyError("bad_amount", "A payment has to be more than zero.");
  if (spend.amount > rule.perPayment) throw new PolicyError("over_payment_cap", `${format(spend.amount, rule)} is over the ${format(rule.perPayment, rule)} cap for one payment.`);
  if (spent.job + spend.amount > rule.perJob) throw new PolicyError("over_job_cap", `This job has ${format(rule.perJob - spent.job, rule)} left of its ${format(rule.perJob, rule)} cap.`);
  if (spent.day + spend.amount > rule.perDay) throw new PolicyError("over_day_cap", `Today has ${format(rule.perDay - spent.day, rule)} left of the ${format(rule.perDay, rule)} daily cap.`);
  const value = dollarValue(policy, spend.chainId, rule.asset, spend.amount, rule.decimals);
  const caps = policy.dollars?.caps;
  if (value === null || !caps) return rule;
  const left = (cap: bigint, used: bigint) => usd(cap > used ? cap - used : 0n);
  if (value > caps.perPayment) throw new PolicyError("over_total_payment_cap", `${usd(value)} is over the ${usd(caps.perPayment)} cap for one payment in any stablecoin.`);
  if (dollars.job + value > caps.perJob) throw new PolicyError("over_total_job_cap", `This job has ${left(caps.perJob, dollars.job)} left of its ${usd(caps.perJob)} cap across every stablecoin and chain.`);
  if (dollars.day + value > caps.perDay) throw new PolicyError("over_total_day_cap", `Today has ${left(caps.perDay, dollars.day)} left of the ${usd(caps.perDay)} daily cap across every stablecoin and chain.`);
  return rule;
}

/** Throws a PolicyError naming why a job's bond may not be posted: its rule, never the purchase caps, decides. */
/** A bond that counts against the day: its amount, and when it stops counting, in unix seconds. */
export interface Bonded {
  amount: bigint;
  freesAt: number;
}

/**
 * Throws a PolicyError naming why a job's bond may not be posted: its rule, never the purchase caps, decides. `today`
 * holds the bonds already counted against the day, oldest first; `ahead` the bonds promised to jobs accepted and not
 * yet bonded.
 */
export function checkBond(policy: Policy, spend: Spend, self: Address, { today = [], ahead = 0n }: { today?: readonly Bonded[]; ahead?: bigint } = {}) {
  const rule = policy.bond;
  if (!rule) throw new PolicyError("no_bonds", "This desk's policy names no bond, so the agent posts none.");
  if (spend.chainId !== rule.chainId || getAddress(spend.asset) !== rule.asset) throw new PolicyError("asset_not_allowed", `A bond is posted in ${rule.asset} on chain ${rule.chainId} only.`);
  if (typeof spend.amount !== "bigint") throw new PolicyError("bad_amount", "An amount is a whole number of the asset's smallest unit.");
  checkPayee(policy, spend, self);
  if (getAddress(spend.to) !== rule.to) throw new PolicyError("bad_payee", "A bond goes only to Shipped's job registry.");
  if (spend.amount <= 0n) throw new PolicyError("bad_amount", "A bond has to be more than zero.");
  const unit = ruleFor(policy, rule.chainId, rule.asset) ?? { decimals: 6, symbol: "USDG" };
  if (spend.amount > rule.most) throw new PolicyError("over_bond_cap", `A bond of ${format(spend.amount, unit)} is over the ${format(rule.most, unit)} bond on the largest job this desk quotes.`);
  // A job accepted before the bond cap was set or lowered posts the bond its terms name: the day holds at least that.
  const day = bondDay(policy) > spend.amount ? bondDay(policy) : spend.amount;
  const taken = today.reduce((sum, b) => sum + b.amount, 0n) + ahead;
  if (taken + spend.amount <= day) return;
  // Room opens as the oldest bonds stop counting; bonds still only promised free none.
  let left = taken + spend.amount;
  let opens: number | null = null;
  for (const b of today) {
    if (left <= day) break;
    left -= b.amount;
    opens = b.freesAt;
  }
  throw new PolicyError("over_bond_day_cap", `The agent has taken on all the bonds it may lock in a day: ${format(taken, unit)} of ${format(day, unit)}, and this job's bond is ${format(spend.amount, unit)}.`, left <= day ? opens : null);
}

/** The most an agent locks in bonds over a day under the policy's bond rule. */
export function bondDay(policy: Policy): bigint {
  const rule = policy.bond;
  if (!rule) return 0n;
  return dayOfBonds(rule.quoted ?? rule.most, ruleFor(policy, rule.chainId, rule.asset)?.perDay ?? 0n, rule.day);
}

/** The card limits' side of a card purchase. `value` and `spent` are dollars at 18 decimals. */
export function checkCard(limits: CardLimits, value: bigint, spent: Spent) {
  if (value <= 0n) throw new PolicyError("bad_amount", "A card has to be for more than zero.");
  const left = (cap: bigint, used: bigint) => usd(cap > used ? cap - used : 0n);
  if (value > limits.perCard) throw new PolicyError("over_card_cap", `${usd(value)} is over the ${usd(limits.perCard)} limit for one card.`);
  if (spent.job + value > limits.perJob) throw new PolicyError("over_card_job_cap", `Cards for this job have ${left(limits.perJob, spent.job)} left of their ${usd(limits.perJob)} limit.`);
  if (spent.day + value > limits.perDay) throw new PolicyError("over_card_day_cap", `Cards today have ${left(limits.perDay, spent.day)} left of the ${usd(limits.perDay)} daily limit.`);
}

export function format(amount: bigint, { decimals, symbol }: { decimals: number; symbol: string }): string {
  const negative = amount < 0n;
  const value = negative ? -amount : amount;
  const base = 10n ** BigInt(decimals);
  const fraction = (value % base).toString().padStart(decimals, "0").replace(/0+$/, "");
  return `${negative ? "-" : ""}${value / base}${fraction ? `.${fraction}` : ""} ${symbol}`;
}

/** Dollars at 18 decimals as "$5", "$1.50" or "$0.005". */
export function usd(amount: bigint): string {
  const [whole, fraction = ""] = format(amount, { decimals: DOLLAR_DECIMALS, symbol: "" }).trim().split(".");
  return `$${whole}${fraction ? `.${fraction.padEnd(2, "0")}` : ""}`;
}
