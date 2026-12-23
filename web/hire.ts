// The three hire forms as plain values, their checks, and the quote request each one becomes. The desk checks
// everything again; these checks only catch what can be fixed before asking it.

import { getAddress, isAddress, type Address } from "viem";
import { councilFloor, type DeskConfig, type QuoteInput } from "../src/client/checks.ts";
import type { Hire } from "../src/client.ts";
import type { RosterEntry } from "../src/shapes.ts";
import { jobMinimum, usdg } from "./format.ts";
import type { Product } from "./routes.ts";
import type { CheckForm } from "./workroom.ts";

export type Visibility = "public" | "parties";

export interface JobForm {
  title: string;
  brief: string;
  amount: string;
  /** Unix seconds, or null until a date is picked. */
  deadline: number | null;
  /** A second wallet of the client's by default: the buyer judges the work. */
  reviewer: "wallet" | "council";
  reviewerWallet: string;
  visibility: Visibility;
  /** Acceptance checks, for a job worked in a workroom. */
  checks: CheckForm[];
  /**
   * The hire's parts, on a desk that splits hires: one entry is a hire of one part. Each holds its share of the price
   * and, optionally, a title and brief of its own; blank ones take the hire's.
   */
  parts: PartForm[];
  /** How the price is split across the parts: in equal shares, or as the client sets each share. */
  split: "equal" | "custom";
}

export interface PartForm {
  amount: string;
  title: string;
  brief: string;
}

export interface RunForm {
  docsUrl: string;
  mode?: "task";
  minutes?: string;
  apiBudget?: string;
  specialist?: { agent: string; fee: string; brief: string };
  brief: string;
  visibility: Visibility;
  /** Addresses the product is paid at, one per line: the agent's payments to them are labelled Commissioned. */
  payees: string;
}

export interface SeatForm {
  brief: string;
  skills: string[];
}

export type Errors = Partial<Record<string, string>>;

export const LIMITS = { title: [3, 96], brief: [20, 1500], payees: 20, skills: 20 } as const;

export const emptyPart = (): PartForm => ({ amount: "", title: "", brief: "" });
export const emptyJob = (): JobForm => ({ title: "", brief: "", amount: "", deadline: null, reviewer: "wallet", reviewerWallet: "", visibility: "parties", checks: [], parts: [emptyPart()], split: "equal" });
export const emptyRun = (): RunForm => ({ docsUrl: "", brief: "", visibility: "parties", payees: "" });
export const emptySeat = (): SeatForm => ({ brief: "", skills: [] });

const length = (value: string, [min, max]: readonly [number, number], what: string) => {
  const n = value.trim().length;
  if (n === 0) return `Write the ${what}.`;
  if (n < min) return `Write at least ${min} characters: ${min - n} more.`;
  if (n > max) return `Keep it to ${max.toLocaleString("en-GB")} characters: ${(n - max).toLocaleString("en-GB")} over.`;
  return null;
};

const AMOUNT = /^\d+(\.\d{1,6})?$/;
const USDG_AMOUNT = /^\d{1,12}(\.\d{1,6})?$/;
export const AGENT_ID = /^[1-9]\d{0,19}$/;
const units = (value: string) => {
  const [whole, fraction = ""] = value.split(".");
  return BigInt(whole!) * 1_000_000n + BigInt(fraction.padEnd(6, "0"));
};

/** A line-separated list of addresses: the valid ones checksummed, and the lines that are not addresses. */
export function addresses(text: string): { valid: Address[]; invalid: string[] } {
  const lines = text.split(/[\s,]+/).map((l) => l.trim()).filter(Boolean);
  const valid: Address[] = [];
  const invalid: string[] = [];
  for (const line of lines) {
    if (isAddress(line, { strict: false })) {
      const a = getAddress(line);
      if (!valid.includes(a)) valid.push(a);
    } else invalid.push(line);
  }
  return { valid, invalid };
}

/** The line that says a job is priced below what Shipped's council reviews on this desk, or null. */
const text = (n: bigint) => {
  const whole = n / 1_000_000n;
  const fraction = (n % 1_000_000n).toString().padStart(6, "0").replace(/0+$/, "");
  return fraction ? `${whole}.${fraction}` : whole.toString();
};

/** `amount` USDG in `n` shares as equal as whole USDG units allow, the first ones a unit larger where it does not divide. */
export function equalShares(amount: string, n: number): string[] {
  if (!AMOUNT.test(amount.trim()) || n < 1) return Array.from({ length: Math.max(n, 0) }, () => "");
  const total = units(amount.trim());
  const each = total / BigInt(n);
  const over = Number(total % BigInt(n));
  return Array.from({ length: n }, (_, i) => text(each + (i < over ? 1n : 0n)));
}

/**
 * The form with `count` parts: added parts start blank, removed ones go from the end. In an equal split every share is
 * worked out again from the price; in a custom one the shares the client set stay.
 */
type Split = Pick<JobForm, "amount" | "parts" | "split">;

export function withParts<F extends Split>(form: F, count: number): F {
  const n = Math.max(1, Math.floor(count));
  const parts = Array.from({ length: n }, (_, i) => form.parts[i] ?? emptyPart());
  return spread({ ...form, parts });
}

/** The form with its shares worked out again where the split is equal. */
export function spread<F extends Split>(form: F): F {
  if (form.split !== "equal" || form.parts.length < 2) return form;
  const shares = equalShares(form.amount, form.parts.length);
  return { ...form, parts: form.parts.map((p, i) => ({ ...p, amount: shares[i]! })) };
}

/** What the agent's bond on a hire of `amount` USDG comes to, as the desk publishes its rate and cap. */
export function bondLine(amount: string, config: Pick<DeskConfig, "workerBondBps" | "bondCap">): string {
  if (config.workerBondBps === 0) return "This hire carries no agent bond.";
  const rate = `${config.workerBondBps / 100}% of the hire${config.bondCap ? `, up to ${usdg(BigInt(config.bondCap))}` : ""}`;
  const value = amount.trim();
  if (!AMOUNT.test(value)) return `The agent's bond is ${rate}.`;
  const share = (units(value) * BigInt(config.workerBondBps)) / 10_000n;
  const bond = config.bondCap && share > BigInt(config.bondCap) ? BigInt(config.bondCap) : share;
  return `The agent's bond on this hire is ${usdg(bond)}: ${rate}. If your reviewer rejects the work, the bond comes to you.`;
}

export function councilShort(form: Pick<JobForm, "amount" | "reviewer">, config: Pick<DeskConfig, "workerBondBps">): string | null {
  const amount = form.amount.trim();
  const floor = councilFloor(config.workerBondBps);
  return form.reviewer === "council" && AMOUNT.test(amount) && units(amount) < floor ? `Shipped's council reviews jobs of ${usdg(floor)} or more on this desk. Raise the price, or choose a second wallet of yours to review it.` : null;
}

export function checkJob(form: JobForm, { config, client, now }: { config: Pick<DeskConfig, "prices" | "workerBondBps" | "council"> & Partial<Pick<DeskConfig, "hire">>; client: Address | null; now: number }): Errors {
  const errors: Errors = {};
  const title = length(form.title, LIMITS.title, "title");
  if (title) errors.title = title;
  const brief = length(form.brief, LIMITS.brief, "brief");
  if (brief) errors.brief = brief;
  const jobMin = BigInt(config.prices.jobMin ?? "0");
  const min = BigInt(jobMinimum(config) ?? "0");
  const max = BigInt(config.prices.jobMax ?? "0");
  const amount = form.amount.trim();
  const short = councilShort(form, config);
  if (!amount && min === max) errors.amount = `The fixed job price is ${usdg(min)}.`;
  else if (!amount) errors.amount = `Set a price between ${usdg(min)} and ${usdg(max)}.`;
  else if (!AMOUNT.test(amount)) errors.amount = "Write the price as a number, such as 10 or 12.5, with at most six decimals.";
  else if (min === max && units(amount) !== min) errors.amount = `The fixed job price is ${usdg(min)}.`;
  else if (config.hire && units(amount) < min) errors.amount = `A hire on this desk is at least ${usdg(min)}, whether one agent works it or it is split into parts.`;
  else if (units(amount) < min || units(amount) > max) errors.amount = `A job pays between ${usdg(min)} and ${usdg(max)} on this desk.`;
  else if (short) errors.amount = short;
  if (form.parts.length > 1) {
    const most = partsAllowed(form, config);
    if (!config.hire) errors.parts = "This desk does not split a hire into parts.";
    else if (form.parts.length > most) errors.parts = together(form, config) ? `A hire on this desk has at most ${most} parts.` : `${form.reviewer === "council" && config.hire.subagents ? "With Shipped's council as the reviewer, one agent works every part, and it" : "One agent"} works at most ${most} parts in a hire on this desk.`;
    let sum = 0n;
    for (const [i, part] of form.parts.entries()) {
      const share = part.amount.trim();
      if (!AMOUNT.test(share)) errors[`part${i}`] = "Write this part's share as a number, such as 20 or 12.5.";
      else if (units(share) < jobMin) errors[`part${i}`] = `Each part is at least ${usdg(jobMin)}.`;
      else sum += units(share);
      const own = part.brief.trim();
      if (own && (own.length < LIMITS.brief[0] || own.length > LIMITS.brief[1])) errors[`part${i}Brief`] = length(own, LIMITS.brief, "brief") ?? undefined;
      const named = part.title.trim();
      if (named && (named.length < LIMITS.title[0] || named.length > LIMITS.title[1])) errors[`part${i}Title`] = length(named, LIMITS.title, "title") ?? undefined;
    }
    if (!errors.parts && AMOUNT.test(amount) && !form.parts.some((_, i) => errors[`part${i}`]) && sum !== units(amount)) errors.parts = `The parts come to ${usdg(sum)} and the price is ${usdg(units(amount))}. Make them add up.`;
  }
  if (form.deadline === null) errors.deadline = "Pick when the work is due.";
  else if (form.deadline <= now + 60) errors.deadline = "Pick a time in the future.";
  else if (form.parts.length > 1 && together(form, config)) {
    const { atOnce } = config.hire!.subagents!;
    const hours = Math.ceil(form.parts.length / atOnce);
    if (hours > 1 && form.deadline < now + hours * 3_600) errors.deadline = `The desk works up to ${atOnce} parts at once. Give ${form.parts.length} parts at least ${hours} hours.`;
  }
  // A desk offers Shipped's council only where it reads step one; elsewhere a link that names it gets the wallet field.
  const orCouncil = config.council ? ", or choose Shipped's council" : "";
  if (form.reviewer === "council" && !config.council) errors.reviewerWallet = "Shipped's council does not review jobs on this desk yet. Paste the address of a second wallet of yours.";
  if (form.reviewer === "wallet") {
    const wallet = form.reviewerWallet.trim();
    if (!wallet) errors.reviewerWallet = `Paste the address of your second wallet${orCouncil}.`;
    else if (!isAddress(wallet, { strict: false })) errors.reviewerWallet = "This is not a wallet address. It starts with 0x and has 40 more characters.";
    else if (client && getAddress(wallet) === client) errors.reviewerWallet = `This is the wallet that pays, which cannot judge its own job. Paste another wallet of yours${orCouncil}.`;
  }
  return errors;
}

export function taskApiMax(meter: DeskConfig["runMeter"]): bigint {
  const max = BigInt(meter?.apiMax ?? "0");
  return meter && max > BigInt(meter.perMinute) ? BigInt(meter.perMinute) : max;
}

export const offersSpecialists = (meter: DeskConfig["runMeter"]) => meter?.tasks === true && meter.specialists === true && meter.payout === "agent";

export function specialistFee(value: string) {
  const fee = value.trim();
  return USDG_AMOUNT.test(fee) && /[1-9]/.test(fee) ? units(fee) : null;
}

export type RunPool = readonly Pick<RosterEntry, "agentId" | "specialistFree">[];

export function checkRun(form: RunForm, { client, runMeter, skills = [], lead, pool }: {
  client: Address | null; runMeter?: DeskConfig["runMeter"]; skills?: readonly string[]; lead?: string | null; pool?: RunPool | null;
}): Errors {
  const errors: Errors = {};
  const task = form.mode === "task";
  if (task && runMeter?.tasks !== true) errors.product = "This desk does not take one-off tasks. Choose a different engagement.";
  if (task || form.minutes !== undefined) {
    if (!runMeter) errors.minutes = task ? errors.product : "Minute pricing is unavailable. Switch to the fixed price to continue.";
    else if (runMeter.remaining === 0) errors.minutes = "No metered runs remain. Choose a fixed-price run or another engagement.";
    else if (!form.minutes || !/^[1-9]\d{0,3}$/.test(form.minutes) || Number(form.minutes) < runMeter.minMinutes || Number(form.minutes) > runMeter.maxMinutes) errors.minutes = `Choose a whole number from ${runMeter.minMinutes} to ${runMeter.maxMinutes}.`;
  }
  const url = form.docsUrl.trim();
  if (task) {
    const budget = form.apiBudget?.trim() || "0";
    const max = taskApiMax(runMeter);
    if (!USDG_AMOUNT.test(budget) || units(budget) > max) errors.apiBudget = `Enter 0 to ${usdg(max)} with up to six decimals.`;
    else if (units(budget) && !skills.length) errors.apiBudget = "Choose a catalog skill under Skills or set the API limit to zero.";
    if (form.specialist) {
      const { agent, fee, brief } = form.specialist;
      if (!offersSpecialists(runMeter)) errors.specialist = "This desk does not offer specialists. Remove the specialist to continue.";
      else if (!AGENT_ID.test(agent)) errors.specialist = "Choose a specialist.";
      else if (lead?.replace(/^0+/, "") === agent) errors.specialist = "Choose a specialist other than the lead agent.";
      else if (pool === null) errors.specialist = "Checking available agents.";
      else if (pool && (pool.length < 2 || !pool.some(a => a.agentId === agent && a.specialistFree !== false))) errors.specialist = "Two different agents must be available. Choose a free specialist or remove the specialist.";
      else if (pool && lead && !pool.some(a => a.agentId === lead)) errors.specialist = "Choose a free lead under Engagement or let the desk pick one.";
      if (specialistFee(fee) === null) errors.specialistFee = "Enter a positive fee in USDG with up to six decimal places.";
      const problem = length(brief, LIMITS.brief, "specialist brief");
      if (problem) errors.specialistBrief = problem;
    }
  } else if (!url) errors.docsUrl = "Paste the address of your public docs.";
  else {
    let parsed: URL | null = null;
    try {
      parsed = new URL(url);
    } catch {
      errors.docsUrl = "This is not a web address. A web address looks like https://docs.example.com.";
    }
    if (parsed && parsed.protocol !== "https:") errors.docsUrl = "The docs need an https:// address.";
  }
  const brief = length(form.brief, LIMITS.brief, "brief");
  if (brief) errors.brief = brief;
  const { valid, invalid } = addresses(form.payees);
  if (invalid.length) errors.payees = `${invalid.length === 1 ? `"${invalid[0]!.slice(0, 20)}" is` : `${invalid.length} lines are`} not a wallet address.`;
  else if (valid.length > LIMITS.payees) errors.payees = `List at most ${LIMITS.payees} addresses.`;
  else if (client && valid.includes(client)) errors.payees = "Leave out the wallet that pays: its own payments already count as yours.";
  return errors;
}

export function checkSeat(form: SeatForm): Errors {
  const errors: Errors = {};
  const brief = length(form.brief, LIMITS.brief, "brief");
  if (brief) errors.brief = brief;
  if (form.skills.length > LIMITS.skills) errors.skills = `Pick at most ${LIMITS.skills} skills.`;
  return errors;
}

export const hasErrors = (errors: Errors) => Object.values(errors).some(Boolean);

/** Whether the desk can take this product at all, from what it publishes. Busy agents only show at quote time. */
export function openFor(config: Pick<DeskConfig, "engagementRegistry" | "till" | "revenueWallet" | "prices">, product: Product): string | null {
  if (!config.engagementRegistry) return "This desk is not taking work right now.";
  if (product !== "job" && (!config.till || !config.revenueWallet)) return "This desk is not taking payments for runs and seats right now.";
  if (!config.prices[product === "job" ? "jobMax" : product]) return "This desk publishes no price for this, so it cannot be quoted.";
  return null;
}

/**
 * Whether a split hire's parts are worked at the same time, each by its own subagent: wherever the desk offers it, except
 * for a job Shipped's council reviews, which it does not do for these yet.
 */
export const together = (form: Pick<JobForm, "reviewer">, config: Pick<DeskConfig, "hire">) => Boolean(config.hire?.subagents) && form.reviewer !== "council";
export const partsAllowed = (form: Pick<JobForm, "reviewer">, config: Pick<DeskConfig, "hire">) => (together(form, config) ? config.hire!.subagents!.parts : (config.hire?.partsPerAgent ?? 1));

export function jobRequest(form: JobForm, client: Address, skills: readonly string[] = [], config: Pick<DeskConfig, "hire"> = {}): Extract<QuoteInput, { product: "job" }> {
  const council = form.reviewer === "council";
  return {
    product: "job",
    client,
    title: form.title.trim(),
    brief: form.brief.trim(),
    amount: form.amount.trim(),
    deadline: form.deadline!,
    reviewer: council ? "council" : getAddress(form.reviewerWallet.trim()),
    visibility: form.visibility,
    ...(skills.length ? { skills: [...skills] } : {}),
    ...(form.parts.length > 1 ? { parts: form.parts.map((p) => ({ amount: p.amount.trim(), ...(p.title.trim() ? { title: p.title.trim() } : {}), ...(p.brief.trim() ? { brief: p.brief.trim() } : {}) })), ...(together(form, config) ? { subagents: true as const } : {}) } : {}),
  };
}

export function taskFields(form: RunForm, skills: readonly string[]) {
  const payees = addresses(form.payees).valid;
  const budget = form.apiBudget?.trim();
  const specialist = form.specialist;
  return {
    mode: "task" as const, minutes: Number(form.minutes),
    ...(skills.length ? { skills: [...skills] } : {}),
    ...(specialist ? { specialist: { agent: specialist.agent, fee: specialist.fee.trim(), brief: specialist.brief.trim() } } : {}),
    ...(budget && USDG_AMOUNT.test(budget) && units(budget) > 0n ? { apiBudget: budget } : {}),
    ...(payees.length ? { ownPayees: payees } : {}),
  };
}

export function runRequest(form: RunForm, client: Address, skills: readonly string[] = []): Extract<QuoteInput, { product: "run" }> {
  if (form.mode === "task") return { product: "run", client, brief: form.brief.trim(), visibility: form.visibility, ...taskFields(form, skills) };
  const payees = addresses(form.payees).valid;
  return { product: "run", client, docsUrl: form.docsUrl.trim(), brief: form.brief.trim(), visibility: form.visibility, ...(form.minutes !== undefined ? { minutes: Number(form.minutes) } : {}), ...(payees.length ? { ownPayees: payees } : {}) };
}

export function seatRequest(form: SeatForm, client: Address, renew: string | null, uploads: readonly { name: string; hash: string }[] = []): Extract<QuoteInput, { product: "seat" }> {
  return { product: "seat", client, brief: form.brief.trim(), skills: [...form.skills], ...(renew ? { agentId: renew } : {}), ...(uploads.length ? { uploads: uploads.map((u) => ({ name: u.name, hash: u.hash })) } : {}) };
}

/** Deadline presets: whole hours from now, so the date reads cleanly. */
export const presetDeadline = (now: number, days: number) => Math.ceil((now + days * 86_400) / 3_600) * 3_600;

/** A `datetime-local` value (the reader's own time zone) and back. */
export function toLocalInput(seconds: number | null) {
  if (seconds === null) return "";
  const d = new Date(seconds * 1000);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}
export const fromLocalInput = (value: string) => {
  if (!value) return null;
  const at = new Date(value).getTime();
  return Number.isNaN(at) ? null : Math.floor(at / 1000);
};

/** Maps the desk's refusal of a quote to the field it is about, so the form can show it in place. */
export function fieldOf(product: Product, code: string | null, detail: string): string | null {
  if (code === "bad_deadline") return "deadline";
  if (code === "below_minimum" || code === "above_maximum" || code === "below_hire_minimum") return "amount";
  if (code === "bad_parts" || code === "too_many_parts" || code === "parts_unavailable") return "parts";
  if (code === "unknown_skills") return "skills";
  if (code === "bad_payees") return product === "run" ? "payees" : null;
  if (code === "bad_api_budget") return "apiBudget";
  if (product === "run" && /^specialist[.:]/.test(detail)) return detail.startsWith("specialist.fee") ? "specialistFee" : detail.startsWith("specialist.brief") ? "specialistBrief" : "specialist";
  if (code === "task_unavailable") return "product";
  if (code === "bad_minutes" || code === "meter_unavailable") return "minutes";
  if (code === "declined") return "brief";
  if (code === "workroom_unavailable" || code === "workroom_private" || code === "workroom_needed" || code === "runner_needed") return "workroom";
  if (code === "checks_job_only") return "checks";
  if (code === "runner_unavailable") return "runner";
  if (code === "runner_browser_off") return "runnerBrowser";
  if (code === "runner_secrets_off") return "runnerSecrets";
  if (code === "runner_network_off" || code === "site_unproven") return "runnerSites";
  if (code === "host_outside_sites") return "runnerHosts";
  if (code === "bad_runner") return /secret/i.test(detail) ? "runnerSecrets" : /browser/i.test(detail) ? "runnerBrowser" : /runner\.hosts|as a host/.test(detail) ? "runnerHosts" : "runnerSites";
  // A refused field reads "inputs.0.name: …": the list it is in names the field.
  const lead = detail.split(":")[0]?.trim().split(".")[0];
  return lead && ["title", "brief", "amount", "deadline", "reviewer", "docsUrl", "minutes", "apiBudget", "skills", "inputs", "checks", "notifyEmail"].includes(lead) ? (lead === "reviewer" ? "reviewerWallet" : lead) : null;
}

/** What a browser keeps of a hire: the client's own saved progress, nothing secret. */
export interface Store {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
  readonly length: number;
  key(index: number): string | null;
}

export interface WorkItem {
  kind: "task" | "seat" | "team" | "submission";
  id: string;
  product: Product | "listing";
  title: string;
  at: number;
  /** A team's seats. A team is one entry under its bundle's id, so a large one does not push earlier work off the list. */
  seats?: string[];
}

const HIRE = "sa:hire:";
const WORK = "sa:work";
const QUOTE_LIFE = 3_600;

export function saved(store: Store) {
  const read = <T>(key: string): T | null => {
    try {
      const raw = store.getItem(key);
      return raw ? (JSON.parse(raw) as T) : null;
    } catch {
      return null;
    }
  };
  const write = (key: string, value: unknown) => {
    try {
      store.setItem(key, JSON.stringify(value));
    } catch {
      // A full or disabled store only costs the resume; the hire itself carries on.
    }
  };

  const work = () => read<WorkItem[]>(WORK) ?? [];

  return {
    hire: (quoteId: string) => read<Hire>(`${HIRE}${quoteId}`),
    keep(hire: Hire) {
      write(`${HIRE}${hire.quote.quoteId}`, hire);
    },
    forget(quoteId: string) {
      store.removeItem(`${HIRE}${quoteId}`);
    },
    /** Every hire this browser keeps, signed or not. */
    hires(): Hire[] {
      const out: Hire[] = [];
      for (let i = 0; i < store.length; i++) {
        const key = store.key(i);
        const hire = key?.startsWith(HIRE) ? read<Hire>(key) : null;
        if (hire?.quote?.quoteId) out.push(hire);
      }
      return out;
    },
    /** The saved hire that leads to this task, for resuming a job's funding. */
    hireOfTask(taskId: string): Hire | null {
      for (let i = 0; i < store.length; i++) {
        const key = store.key(i);
        if (!key?.startsWith(HIRE)) continue;
        const hire = read<Hire>(key);
        if (hire?.taskId === taskId) return hire;
      }
      return null;
    },
    work,
    note(item: WorkItem) {
      const rest = work().filter((w) => !(w.kind === item.kind && w.id === item.id));
      write(WORK, [item, ...rest].slice(0, 100));
    },
    drop(kind: WorkItem["kind"], id: string) {
      write(WORK, work().filter((w) => !(w.kind === kind && w.id === id)));
    },
    /** Drops quotes that expired unsigned: they cannot be resumed and only clutter the store. */
    prune(now: number) {
      const stale: string[] = [];
      for (let i = 0; i < store.length; i++) {
        const key = store.key(i);
        if (!key?.startsWith(HIRE)) continue;
        const hire = read<Hire>(key);
        if (!hire || (!hire.signature && !hire.taskId && hire.quote.terms.validUntil + QUOTE_LIFE < now)) stale.push(key);
      }
      for (const key of stale) store.removeItem(key);
    },
  };
}

export type Saved = ReturnType<typeof saved>;
