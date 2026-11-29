import { getAddress, type Address } from "viem";
import { format, PolicyError, ruleFor, type Policy } from "../policy.ts";

export interface SkillSpend {
  chainId: number;
  asset: Address;
  perCall: bigint;
  perJob: bigint;
  perDay: bigint | null;
}

export interface LimitedSkill {
  name: string;
  builtIn: boolean;
  payees: readonly Address[];
  spend: readonly SkillSpend[];
  limits?: { requests: number | null };
}

/** What a skill may spend in one asset once its own limits and the agent's caps are both applied. */
export interface Composed {
  chainId: number;
  asset: Address;
  symbol: string;
  decimals: number;
  perCall: bigint;
  perJob: bigint;
  perDay: bigint;
}

const min = (a: bigint, b: bigint) => (a < b ? a : b);

/**
 * A skill's limits only ever narrow the agent's: each is the lower of the two. An asset the agent's policy does not
 * allow stays unpayable whatever the skill declares, so it is left out.
 */
export function compose(skill: Pick<LimitedSkill, "spend">, policy: Policy): Composed[] {
  const out: Composed[] = [];
  for (const s of skill.spend) {
    const rule = ruleFor(policy, s.chainId, s.asset);
    if (!rule) continue;
    out.push({
      chainId: s.chainId,
      asset: rule.asset,
      symbol: rule.symbol,
      decimals: rule.decimals,
      perCall: min(s.perCall, rule.perPayment),
      perJob: min(s.perJob, rule.perJob),
      perDay: min(s.perDay ?? rule.perDay, rule.perDay),
    });
  }
  return out;
}

/** "up to 1 USDG a payment, 5 USDG a job and 20 USDG a day", for the prompt and for pages. */
export function describe(limits: readonly Composed[]): string {
  return limits.map((l) => `up to ${format(l.perCall, l)} a payment, ${format(l.perJob, l)} a job and ${format(l.perDay, l)} a day`).join("; ");
}

export interface SkillSpent {
  /** What this skill has already spent in this asset on this task, failed payments excluded. */
  job: bigint;
  /** What it spent in this asset in the last 24 hours, across all of the agent's work. */
  day: bigint;
}

/**
 * The skill's side of a payment check: the payee is one the skill declares and the amount fits the skill's own
 * limits. The agent's caps are checked separately by the policy, so together they apply the lower of each. Built-in
 * skills declare nothing and pass.
 */
export function checkSkillSpend(skill: LimitedSkill | null, payment: { chainId: number; asset: Address; to: Address; amount: bigint }, spent: SkillSpent) {
  if (!skill || skill.builtIn) return;
  const to = getAddress(payment.to);
  if (!skill.payees.some((p) => getAddress(p) === to)) throw new PolicyError("payee_not_declared", `${skill.name} does not list ${to} as a payee, so this payment is refused. Pay only the payees the skill lists.`);
  const limit = skill.spend.find((s) => s.chainId === payment.chainId && getAddress(s.asset) === getAddress(payment.asset));
  if (!limit) throw new PolicyError("spend_not_declared", `${skill.name} does not pay in this asset on chain ${payment.chainId}.`);
  if (payment.amount > limit.perCall) throw new PolicyError("over_skill_cap", `${skill.name} pays at most ${limit.perCall} a payment, and this one is ${payment.amount}. Amounts are in the asset's smallest unit.`);
  if (spent.job + payment.amount > limit.perJob) throw new PolicyError("over_skill_cap", `${skill.name} has ${limit.perJob - spent.job} left for this task, in the asset's smallest unit.`);
  if (limit.perDay !== null && spent.day + payment.amount > limit.perDay) throw new PolicyError("over_skill_cap", `${skill.name} has ${limit.perDay - spent.day} left for today, in the asset's smallest unit.`);
}

/** Refuses the request that would go over the skill's `limits.requests` for this task. */
export function checkRequests(skill: LimitedSkill | null, made: number) {
  const cap = skill?.limits?.requests;
  if (!skill || cap === null || cap === undefined) return;
  if (made >= cap) throw new PolicyError("over_skill_requests", `${skill.name} allows ${cap} requests a task, and all of them are used. Report what is left as stuck.`);
}
