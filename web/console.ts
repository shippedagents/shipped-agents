// The hiring console's build sheet as a plain value: the six steps, what each one holds, what stops it, its one-line
// summary, the quote request the whole build becomes, and the two figures of the order line. Pure, so the page, the
// tests and the figure all read the same state.

import type { Address } from "viem";
import type { DeskConfig, QuoteInput } from "../src/client/checks.ts";
import type { Advice } from "../src/screen.ts";
import { checkJob, checkRun, checkSeat, emptyJob, emptyRun, jobRequest, LIMITS, openFor, runRequest, seatRequest, type Errors, type JobForm, type RunForm } from "./hire.ts";
import type { Product } from "./routes.ts";
import { uploadConflicts, type Staged } from "./uploads.ts";

export type StepKey = "engagement" | "brief" | "skills" | "terms" | "wallet" | "review";

export const STEPS: readonly { key: StepKey; no: string; title: string }[] = [
  { key: "engagement", no: "01", title: "Engagement" },
  { key: "brief", no: "02", title: "Brief" },
  { key: "skills", no: "03", title: "Skills" },
  { key: "terms", no: "04", title: "Terms" },
  { key: "wallet", no: "05", title: "Wallet" },
  { key: "review", no: "06", title: "Review and sign" },
];

export interface Build {
  product: Product | null;
  /** One brief for every product, so choosing another engagement keeps what was written. */
  brief: string;
  job: Omit<JobForm, "brief">;
  run: Omit<RunForm, "brief">;
  /** Catalog product ids, for a seat. Kept when another engagement is chosen, and used again if the seat comes back. */
  skills: string[];
  /** The seat a renewal is for. */
  renew: string | null;
  /** Skills of the client's own for a seat, checked in the page; they upload once the seat is active. */
  uploads: Staged[];
  /** The seat this build became, once signed, while its uploads go up. */
  seat: { taskId: string; agentId: string } | null;
  /** The desk's last answer on the brief, and the draft it answered: it holds only while the draft is unchanged. */
  check: BriefCheck | null;
  /** The quote asked for this build, kept in the browser as every hire is. */
  quoteId: string | null;
  /** Steps the client has confirmed or tried to leave: their problems show from then on. */
  confirmed: StepKey[];
}

export const emptyBuild = (): Build => {
  const { brief: _job, ...job } = emptyJob();
  const { brief: _run, ...run } = emptyRun();
  return { product: null, brief: "", job, run, skills: [], uploads: [], seat: null, renew: null, check: null, quoteId: null, confirmed: [] };
};

/** What the desk checks before a quote: the product and what the client wrote at step 02, as the request sends it. */
export type Draft = { product: "job"; title: string; brief: string } | { product: "run"; docsUrl: string; brief: string } | { product: "seat"; brief: string };

export interface BriefCheck {
  for: Draft;
  advice: Advice;
}

export function draftOf(build: Build): Draft | null {
  if (build.product === "job") return { product: "job", title: build.job.title.trim(), brief: build.brief.trim() };
  if (build.product === "run") return { product: "run", docsUrl: build.run.docsUrl.trim(), brief: build.brief.trim() };
  if (build.product === "seat") return { product: "seat", brief: build.brief.trim() };
  return null;
}

/** The desk's answer while it is about the brief as it now stands; null once the client changed what it read. */
export function adviceOf(build: Build): Advice | null {
  const draft = draftOf(build);
  return draft && build.check && JSON.stringify(build.check.for) === JSON.stringify(draft) ? build.check.advice : null;
}

/** A decline as the client reads it, at step 02 and after signing alike: the reason, then what to change. */
export const declineText = (advice: Pick<Advice, "reason" | "change">) => (advice.change ? `${advice.reason} ${advice.change}` : advice.reason);

/**
 * The desk's refusal at signing, kept as its answer on the brief that was signed. Its detail is the same reason and
 * change the check before signing gives, then a line that nothing was charged.
 */
export function declinedAtSigning(build: Build, detail: string): Build {
  const draft = draftOf(build);
  if (!draft) return build;
  const reason = detail.replace(/\s*Nothing was (recorded or )?charged\.$/, "");
  return { ...build, check: { for: draft, advice: { decision: "declined", code: "declined", reason, change: null, deliverable: null, by: "model", complete: true, unreviewed: null } } };
}

const DRAFT_KEYS: Record<Draft["product"], string[]> = { job: ["product", "title", "brief"], run: ["product", "docsUrl", "brief"], seat: ["product", "brief"] };

function restoreCheck(raw: unknown): BriefCheck | null {
  const c = raw as { for?: Record<string, unknown>; advice?: Record<string, unknown> } | null;
  const draft = c?.for;
  const advice = c?.advice;
  if (!draft || !advice || typeof draft.product !== "string" || !(draft.product in DRAFT_KEYS)) return null;
  const keys = DRAFT_KEYS[draft.product as Draft["product"]];
  if (Object.keys(draft).length !== keys.length || !keys.every((k) => typeof draft[k] === "string")) return null;
  if ((advice.decision !== "accepted" && advice.decision !== "declined") || typeof advice.reason !== "string" || typeof advice.code !== "string") return null;
  return { for: draft as Draft, advice: advice as unknown as Advice };
}

/** A saved build from an older draft or another tab, filled out to the current shape. */
export function restoreBuild(raw: unknown): Build {
  const empty = emptyBuild();
  if (!raw || typeof raw !== "object") return empty;
  const r = raw as Partial<Build>;
  const product = r.product === "job" || r.product === "run" || r.product === "seat" ? r.product : null;
  return {
    product,
    brief: typeof r.brief === "string" ? r.brief : "",
    job: { ...empty.job, ...(r.job ?? {}) },
    run: { ...empty.run, ...(r.run ?? {}) },
    skills: Array.isArray(r.skills) ? r.skills.filter((s): s is string => typeof s === "string") : [],
    uploads: Array.isArray(r.uploads) ? r.uploads.filter((u): u is Staged => !!u && typeof u === "object" && typeof (u as Staged).name === "string" && typeof (u as Staged).hash === "string" && !!(u as Staged).manifest) : [],
    seat: r.seat && typeof r.seat.taskId === "string" && typeof r.seat.agentId === "string" ? { taskId: r.seat.taskId, agentId: r.seat.agentId } : null,
    renew: typeof r.renew === "string" && /^\d{1,20}$/.test(r.renew) ? r.renew : null,
    check: restoreCheck(r.check),
    quoteId: typeof r.quoteId === "string" ? r.quoteId : null,
    confirmed: Array.isArray(r.confirmed) ? r.confirmed.filter((k): k is StepKey => STEPS.some((s) => s.key === k)) : [],
  };
}

export const jobForm = (b: Build): JobForm => ({ ...b.job, brief: b.brief });
export const runForm = (b: Build): RunForm => ({ ...b.run, brief: b.brief });

export interface Context {
  config: Pick<DeskConfig, "engagementRegistry" | "till" | "revenueWallet" | "prices" | "takesWork">;
  client: Address | null;
  now: number;
  /** The catalog's product ids once read: a chosen skill no longer listed stops the quote, as the desk would. */
  listed?: readonly string[] | null;
  /** A seat's own skills whose files this browser tab no longer holds, so they could not be uploaded. */
  unkept?: readonly string[];
}

/** Which fields belong to which step, so a check's error lands where the client can fix it. */
const FIELDS: Record<StepKey, string[]> = {
  engagement: ["product"],
  brief: ["title", "brief", "docsUrl"],
  skills: ["skills"],
  terms: ["amount", "deadline", "reviewerWallet", "payees"],
  wallet: [],
  review: [],
};

const pick = (errors: Errors, keys: string[]): Errors => Object.fromEntries(Object.entries(errors).filter(([k, v]) => v && keys.includes(k)));

/** Every problem in the build, by step. Nothing here is a warning: each one stops the quote. */
export function problemsOf(build: Build, { config, client, now, listed = null, unkept = [] }: Context): Record<StepKey, Errors> {
  const all: Errors =
    build.product === "job"
      ? checkJob(jobForm(build), { config, client, now })
      : build.product === "run"
        ? checkRun(runForm(build), { client })
        : checkSeat({ brief: build.brief, skills: build.skills });
  const engagement: Errors = build.product === null ? { product: "Choose a job, a run or a seat." } : openFor(config, build.product) ? { product: openFor(config, build.product)! } : {};
  const gone = listed ? build.skills.filter((id) => !listed.includes(id)) : [];
  const clash = uploadConflicts(build.uploads, build.skills).find((c) => c.kind === "blocking");
  const skills: Errors =
    build.product !== "seat"
      ? {}
      : gone.length
        ? { skills: `${gone.join(", ")} ${gone.length === 1 ? "is" : "are"} no longer in the catalog. Remove ${gone.length === 1 ? "it" : "them"} to ask for a quote.` }
        : clash
          ? { skills: clash.message }
          : unkept.length
            ? { skills: `The files of ${unkept.join(", ")} are not kept in this browser tab. Drop ${unkept.length === 1 ? "its folder" : "their folders"} again, or remove ${unkept.length === 1 ? "it" : "them"}, to ask for a quote.` }
            : pick(all, FIELDS.skills);
  const own = pick(all, FIELDS.brief);
  const advice = Object.keys(own).length ? null : adviceOf(build);
  return {
    engagement,
    brief: advice?.decision === "declined" ? { brief: declineText(advice) } : own,
    skills,
    terms: pick(all, FIELDS.terms),
    wallet: {},
    review: {},
  };
}

export const stepOf = (field: string): StepKey => (Object.entries(FIELDS).find(([, keys]) => keys.includes(field))?.[0] as StepKey | undefined) ?? "review";

export type Status = "todo" | "done" | "problem" | "info" | "none" | "pending";

/**
 * A step's state as its closed line shows it. A step counts as done once it holds what the quote needs; it shows its
 * problems only after the client confirmed it, so an untouched step never opens on a list of errors.
 */
export function statusOf(key: StepKey, build: Build, problems: Record<StepKey, Errors>, signed = false): Status {
  const bad = Object.keys(problems[key]).length > 0;
  const shown = build.confirmed.includes(key);
  if (build.product === null && (key === "skills" || key === "terms")) return "todo";
  switch (key) {
    case "engagement":
      return build.product === null ? "todo" : bad ? "problem" : "done";
    case "skills":
      return build.product !== "seat" ? "none" : bad ? "problem" : shown ? "done" : "todo";
    case "wallet":
      return "info";
    case "review":
      return signed ? "pending" : "todo";
    default:
      return bad ? (shown ? "problem" : "todo") : "done";
  }
}

/** True when every step but the last is ready for a quote. */
export const readyToQuote = (problems: Record<StepKey, Errors>) => STEPS.every((s) => Object.keys(problems[s.key]).length === 0);

/** The step the client most likely wants after `from`: the first later one that is not done yet, else Review. */
export function nextStep(from: StepKey, build: Build, problems: Record<StepKey, Errors>): StepKey {
  const at = STEPS.findIndex((s) => s.key === from);
  const later = STEPS.slice(at + 1).find((s) => s.key !== "review" && statusOf(s.key, build, problems) !== "done" && statusOf(s.key, build, problems) !== "none" && statusOf(s.key, build, problems) !== "info");
  return later?.key ?? "review";
}

/** The request the build becomes for `client`. Only called once every step is ready. */
export function requestOf(build: Build, client: Address): QuoteInput {
  if (build.product === "job") return jobRequest(jobForm(build), client);
  if (build.product === "run") return runRequest(runForm(build), client);
  return seatRequest({ brief: build.brief, skills: build.skills }, client, build.renew);
}

/** True when a saved quote was asked for exactly this build, by this wallet. */
export const sameRequest = (a: QuoteInput, b: QuoteInput) => JSON.stringify(a) === JSON.stringify(b);

/** The build a request came from, so "Ask again" and "Change the details" reopen the console filled in. */
export function buildOf(request: QuoteInput, base: Build = emptyBuild()): Build {
  const r = request as Record<string, unknown>;
  const text = (v: unknown) => (typeof v === "string" ? v : "");
  if (request.product === "job") {
    const council = r.reviewer === "council";
    return { ...base, product: "job", brief: text(r.brief), job: { ...base.job, title: text(r.title), amount: text(r.amount), deadline: typeof r.deadline === "number" ? r.deadline : null, reviewer: council ? "council" : "wallet", reviewerWallet: council ? "" : text(r.reviewer), visibility: r.visibility === "public" && !council ? "public" : "parties" }, quoteId: null };
  }
  if (request.product === "run") {
    return { ...base, product: "run", brief: text(r.brief), run: { ...base.run, docsUrl: text(r.docsUrl), visibility: r.visibility === "parties" ? "parties" : "public", payees: ((r.ownPayees as string[] | undefined) ?? []).join("\n") }, quoteId: null };
  }
  return { ...base, product: "seat", brief: text(r.brief), skills: ((r.skills as string[] | undefined) ?? []).slice(), renew: typeof r.agentId === "string" ? r.agentId : null, quoteId: null };
}

const AMOUNT = /^\d+(\.\d{1,6})?$/;
/** A typed USDG amount in base units, or null when it is not one. */
export function unitsOf(value: string): bigint | null {
  const v = value.trim();
  if (!AMOUNT.test(v)) return null;
  const [whole, fraction = ""] = v.split(".");
  return BigInt(whole!) * 1_000_000n + BigInt(fraction.padEnd(6, "0"));
}

export interface Due {
  /** USDG base units, or null while the build does not say yet. */
  units: bigint | null;
  /** Where the figure comes from: the quote once there is one, the desk's published price, or the price typed. */
  from: "quote" | "desk" | "build" | "none";
}

/** What is due now: what the client pays or funds on signing. Never includes what the agent may spend later. */
export function dueNow(build: Build, config: Pick<DeskConfig, "prices">, quoted: bigint | null): Due {
  if (quoted !== null) return { units: quoted, from: "quote" };
  if (build.product === "job") {
    const typed = unitsOf(build.job.amount);
    return typed === null ? { units: null, from: "none" } : { units: typed, from: "build" };
  }
  if (build.product === "run") return config.prices.run ? { units: BigInt(config.prices.run), from: "desk" } : { units: null, from: "none" };
  if (build.product === "seat") return config.prices.seat ? { units: BigInt(config.prices.seat), from: "desk" } : { units: null, from: "none" };
  return { units: null, from: "none" };
}

export interface Cap {
  chainId: number;
  symbol: string;
  decimals: number;
  perPayment: bigint;
  perTask: bigint;
  perDay: bigint;
}

/** The agent's spending caps per asset and chain, as the desk publishes them, smallest chain id first. */
export function capsOf(config: Pick<DeskConfig, "caps">): Cap[] {
  return config.caps
    .map((c) => ({ chainId: c.chainId, symbol: c.symbol, decimals: c.decimals, perPayment: BigInt(c.perPayment), perTask: BigInt(c.perJob), perDay: BigInt(c.perDay) }))
    .sort((a, b) => a.chainId - b.chainId || (a.symbol < b.symbol ? -1 : 1));
}

export interface Later {
  /** The most one payment and one task may spend, per asset and chain. */
  caps: Cap[];
  /** A seat's month: the two allowances and the handling fee on usage, billed with a renewal. Null for one-off work. */
  month: { model: bigint; spend: bigint; markupBps: number } | null;
}

/** What the agent may spend later, kept apart from what is due now and never added to it. */
export function spendLater(build: Build, config: Pick<DeskConfig, "caps" | "seats">): Later {
  return { caps: capsOf(config), month: build.product === "seat" ? { model: BigInt(config.seats.modelCap), spend: BigInt(config.seats.spendCap), markupBps: config.seats.markupBps } : null };
}

export const SKILL_LIMIT = LIMITS.skills;

const SKILL_ID = /^[a-z0-9]+(-[a-z0-9]+)*$/;

export interface Link {
  product: Product | null;
  skills: string[];
  job: Partial<Pick<Build["job"], "amount" | "deadline" | "reviewer" | "reviewerWallet" | "visibility">>;
  run: Partial<Pick<Build["run"], "payees" | "visibility">>;
}

const ADDRESS = /^0x[0-9a-fA-F]{40}$/;
const visibilityOf = (v: string | null) => (v === "public" || v === "parties" ? v : undefined);

/**
 * What a console link carries in its fragment: the product, catalog skills and terms. Never the brief, a job's title or
 * a run's docs address: those stay in the browser that wrote them.
 */
export function linkOf(fragment: string): Link {
  const q = new URLSearchParams(fragment.replace(/^#/, ""));
  const p = q.get("product");
  const skills = (q.get("skills") ?? "").split(",").filter((s) => s.length <= 64 && SKILL_ID.test(s));
  const job: Link["job"] = {};
  const amount = q.get("amount");
  if (amount !== null && unitsOf(amount) !== null) job.amount = amount;
  const due = Number(q.get("due"));
  if (Number.isInteger(due) && due > 0) job.deadline = due;
  const reviewer = q.get("reviewer");
  if (reviewer === "council") job.reviewer = "council";
  else if (reviewer && ADDRESS.test(reviewer)) Object.assign(job, { reviewer: "wallet", reviewerWallet: reviewer });
  const report = visibilityOf(q.get("report"));
  const run: Link["run"] = {};
  const payees = (q.get("payees") ?? "").split(",").filter((a) => ADDRESS.test(a));
  if (payees.length) run.payees = payees.join("\n");
  const product = p === "job" || p === "run" || p === "seat" ? p : null;
  if (report && product === "job") job.visibility = report;
  if (report && product === "run") run.visibility = report;
  return { product, skills: [...new Set(skills)], job, run };
}

/** The fragment that reopens this build: its product, skills and terms, and nothing it was written with. */
export function linkFor(build: Build): string {
  const q = new URLSearchParams();
  if (build.product) q.set("product", build.product);
  if (build.product === "seat" && build.skills.length) q.set("skills", build.skills.join(","));
  if (build.product === "job") {
    if (unitsOf(build.job.amount) !== null) q.set("amount", build.job.amount.trim());
    if (build.job.deadline) q.set("due", String(build.job.deadline));
    if (build.job.reviewer === "council") q.set("reviewer", "council");
    else if (ADDRESS.test(build.job.reviewerWallet.trim())) {
      q.set("reviewer", build.job.reviewerWallet.trim());
      q.set("report", build.job.visibility);
    }
  }
  if (build.product === "run") {
    const payees = build.run.payees.split(/[\s,]+/).filter((a) => ADDRESS.test(a));
    if (payees.length) q.set("payees", payees.join(","));
    q.set("report", build.run.visibility);
  }
  // Commas and colons stay readable in the address bar.
  return q.toString().replace(/%2C/g, ",");
}

/** A link applied to a build: its product chosen, its skills added to the loadout and its terms set, unless the build is quoted. */
export function applyLink(build: Build, fragment: string): Build {
  if (build.quoteId) return build;
  const { product, skills, job, run } = linkOf(fragment);
  if (!product && !skills.length && !Object.keys(job).length && !Object.keys(run).length) return build;
  return { ...build, ...(product ? { product } : {}), skills: [...build.skills, ...skills.filter((s) => !build.skills.includes(s))], job: { ...build.job, ...job }, run: { ...build.run, ...run } };
}
