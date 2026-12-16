// The three hire forms as plain values, their checks, and the quote request each one becomes. The desk checks
// everything again; these checks only catch what can be fixed before asking it.

import { getAddress, isAddress, type Address } from "viem";
import { councilFloor, type DeskConfig, type QuoteInput } from "../src/client/checks.ts";
import type { Hire } from "../src/client.ts";
import { usdg } from "./format.ts";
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
}

export interface RunForm {
  docsUrl: string;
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

export const emptyJob = (): JobForm => ({ title: "", brief: "", amount: "", deadline: null, reviewer: "wallet", reviewerWallet: "", visibility: "parties", checks: [] });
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
export function councilShort(form: Pick<JobForm, "amount" | "reviewer">, config: Pick<DeskConfig, "workerBondBps">): string | null {
  const amount = form.amount.trim();
  const floor = councilFloor(config.workerBondBps);
  return form.reviewer === "council" && AMOUNT.test(amount) && units(amount) < floor ? `Shipped's council reviews jobs of ${usdg(floor)} or more on this desk. Raise the price, or choose a second wallet of yours to review it.` : null;
}

export function checkJob(form: JobForm, { config, client, now }: { config: Pick<DeskConfig, "prices" | "workerBondBps" | "council">; client: Address | null; now: number }): Errors {
  const errors: Errors = {};
  const title = length(form.title, LIMITS.title, "title");
  if (title) errors.title = title;
  const brief = length(form.brief, LIMITS.brief, "brief");
  if (brief) errors.brief = brief;
  const min = BigInt(config.prices.jobMin ?? "0");
  const max = BigInt(config.prices.jobMax ?? "0");
  const amount = form.amount.trim();
  const short = councilShort(form, config);
  if (!amount && min === max) errors.amount = `The fixed job price is ${usdg(min)}.`;
  else if (!amount) errors.amount = `Set a price between ${usdg(min)} and ${usdg(max)}.`;
  else if (!AMOUNT.test(amount)) errors.amount = "Write the price as a number, such as 10 or 12.5, with at most six decimals.";
  else if (min === max && units(amount) !== min) errors.amount = `The fixed job price is ${usdg(min)}.`;
  else if (units(amount) < min || units(amount) > max) errors.amount = `A job pays between ${usdg(min)} and ${usdg(max)} on this desk.`;
  else if (short) errors.amount = short;
  if (form.deadline === null) errors.deadline = "Pick when the work is due.";
  else if (form.deadline <= now + 60) errors.deadline = "Pick a time in the future.";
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

export function checkRun(form: RunForm, { client }: { client: Address | null }): Errors {
  const errors: Errors = {};
  const url = form.docsUrl.trim();
  if (!url) errors.docsUrl = "Paste the address of your public docs.";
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

export function jobRequest(form: JobForm, client: Address, skills: readonly string[] = []): Extract<QuoteInput, { product: "job" }> {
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
  };
}

export function runRequest(form: RunForm, client: Address): Extract<QuoteInput, { product: "run" }> {
  const payees = addresses(form.payees).valid;
  return { product: "run", client, docsUrl: form.docsUrl.trim(), brief: form.brief.trim(), visibility: form.visibility, ...(payees.length ? { ownPayees: payees } : {}) };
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
  if (code === "below_minimum" || code === "above_maximum") return "amount";
  if (code === "unknown_skills") return "skills";
  if (code === "bad_payees") return product === "run" ? "payees" : null;
  if (code === "declined") return "brief";
  if (code === "workroom_unavailable" || code === "workroom_private" || code === "workroom_needed") return "workroom";
  if (code === "checks_job_only") return "checks";
  // A refused field reads "inputs.0.name: …": the list it is in names the field.
  const lead = detail.split(":")[0]?.trim().split(".")[0];
  return lead && ["title", "brief", "amount", "deadline", "reviewer", "docsUrl", "skills", "inputs", "checks"].includes(lead) ? (lead === "reviewer" ? "reviewerWallet" : lead) : null;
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
  kind: "task" | "seat" | "submission";
  id: string;
  product: Product | "listing";
  title: string;
  at: number;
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
