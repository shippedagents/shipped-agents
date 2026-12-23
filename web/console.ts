// The hiring console's build sheet as a plain value: the six steps, what each one holds, what stops it, its one-line
// summary, the quote request the whole build becomes, and the two figures of the order line. Pure, so the page, the
// tests and the figure all read the same state.

import { formatUnits, type Address } from "viem";
import type { DeskConfig, QuoteInput } from "../src/client/checks.ts";
import type { Advice } from "../src/screen.ts";
import { AGENT_ID, checkJob, checkRun, checkSeat, emptyJob, emptyRun, jobRequest, LIMITS, offersSpecialists, openFor, runRequest, seatRequest, specialistFee, spread, taskApiMax, taskFields, type Errors, type JobForm, type RunForm, type RunPool } from "./hire.ts";
import { dateTime, jobMinimum, plural, usdg } from "./format.ts";
import type { Product } from "./routes.ts";
import { uploadConflicts, type Staged } from "./uploads.ts";
import { FIGURE_VERSION, FIGURE_VERSIONS, isSeed } from "../src/figure/version.ts";
import { checksOf, checksProblem, inputsProblem, restoreChecks, restoreInputs, type InputFile } from "./workroom.ts";
import { emptyRunner, onMachine, restoreRunner, runnerFormOf, runnerOf, runnerProblems, type RunnerForm } from "./runner.ts";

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
  /** Catalog product ids for a job, a one-off task or a seat. Kept when another engagement is chosen, and used again when it comes back. */
  skills: string[];
  /** The catalog version and skill hash of each chosen skill as it was listed when chosen, so a later update shows. */
  versions: Record<string, Chosen>;
  /** The seat a renewal is for. */
  renew: string | null;
  /** The agent the client chose from the desk's free agents, by id; null lets the desk pick one. */
  agent: string | null;
  /**
   * A job or run worked in a workroom, and the files the client brings to it by name, size and sha256. Kept when
   * another engagement is chosen; a seat takes neither.
   */
  workroom: boolean;
  inputs: InputFile[];
  /** A workroom on Shipped's test machine: its sites, hosts, browser and the names of its test secrets, never their values. */
  runner: RunnerForm;
  /** Skills of the client's own for a seat, checked in the page; they upload once the seat is active. */
  uploads: Staged[];
  /** The seat this build became, once signed, while its uploads go up. */
  seat: { taskId: string; agentId: string } | null;
  /** A seat's caps of the client's own, in USDG as typed: empty for the desk's, or for no cap across its seats. */
  caps: SeatCapsForm;
  /** The desk's last answer on the brief, and the draft it answered: it holds only while the draft is unchanged. */
  check: BriefCheck | null;
  /** The quote asked for this build, kept in the browser as every hire is. */
  quoteId: string | null;
  /** Steps the client has confirmed or tried to leave: their problems show from then on. */
  confirmed: StepKey[];
  /**
   * The figure this build shows: the draft's id, which seeds it, and the version it was pinned to when the draft began.
   * Carried into the quote and its terms, so the hire's task page shows the same figure.
   */
  figure: DraftFigure | null;
}

export interface SeatCapsForm {
  model: string;
  spend: string;
  allSeats: string;
}

export interface DraftFigure {
  id: string;
  version: number;
}

export const emptyBuild = (): Build => {
  const { brief: _job, ...job } = emptyJob();
  const { brief: _run, ...run } = emptyRun();
  return { product: null, brief: "", job, run, skills: [], versions: {}, uploads: [], seat: null, caps: { model: "", spend: "", allSeats: "" }, renew: null, agent: null, workroom: false, inputs: [], runner: emptyRunner(), check: null, quoteId: null, confirmed: [], figure: null };
};

export function withFixedPrice(build: Build, config: Pick<DeskConfig, "prices" | "hire">): Build {
  if (build.product !== "job" || build.job.amount || build.quoteId) return build;
  const min = jobMinimum(config);
  if (!min || min !== config.prices.jobMax) return build;
  return { ...build, job: spread({ ...build.job, amount: formatUnits(BigInt(min), 6) }) };
}

/** A new draft id: a version 4 UUID from the browser's random source, which every page has, secure or not. */
export function draftId(): string {
  const b = crypto.getRandomValues(new Uint8Array(16));
  b[6] = (b[6]! & 0x0f) | 0x40;
  b[8] = (b[8]! & 0x3f) | 0x80;
  const h = [...b].map((x) => x.toString(16).padStart(2, "0")).join("");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

/** The build with its figure: the one it has, or a new draft id at the current version. */
export const withFigure = (b: Build): Build => (b.figure ? b : { ...b, figure: { id: draftId(), version: FIGURE_VERSION } });

/** A draft's figure as stored or sent: a lowercase UUID and a version still drawn. Anything else draws anew. */
export const draftFigureOf = (raw: unknown): DraftFigure | null => {
  const f = raw as Partial<DraftFigure> | null;
  return f && typeof f === "object" && isSeed(f.id) && FIGURE_VERSIONS.includes(f.version as number) ? { id: f.id, version: f.version as number } : null;
};

/** A catalog skill as the client chose it: its catalog version and that version's skill hash. */
export interface Chosen {
  version: number;
  hash: string;
}

export const oneOff = (b: Pick<Build, "product" | "run">) => b.product === "run" && b.run.mode === "task";
export const takesSkills = (b: Pick<Build, "product" | "run">) => b.product === "job" || b.product === "seat" || oneOff(b);

/** What the desk checks before a quote: the product and what the client wrote at step 02, as the request sends it. */
export type Draft = { product: "job"; title: string; brief: string } | { product: "run"; docsUrl: string; brief: string; minutes?: number } | ({ product: "run"; brief: string } & ReturnType<typeof taskFields>) | { product: "seat"; brief: string };

export interface BriefCheck {
  for: Draft;
  advice: Advice;
}

export function draftOf(build: Build): Draft | null {
  // A job's price goes with its brief, so money the brief names at the price is read as the price, not a purchase.
  if (build.product === "job") {
    // The parts' own briefs are read with the hire's, as the desk reads them at signing.
    const parts = build.job.parts.length > 1 && build.job.parts.every((p) => unitsOf(p.amount) !== null) ? build.job.parts.map((p) => ({ amount: p.amount.trim(), ...(p.title.trim() ? { title: p.title.trim() } : {}), ...(p.brief.trim() ? { brief: p.brief.trim() } : {}) })) : undefined;
    return { product: "job", title: build.job.title.trim(), brief: build.brief.trim(), ...(unitsOf(build.job.amount) !== null ? { amount: build.job.amount.trim() } : {}), ...(parts ? { parts } : {}) };
  }
  if (oneOff(build)) return { product: "run", brief: build.brief.trim(), ...taskFields(runForm(build), build.skills) };
  if (build.product === "run") return { product: "run", docsUrl: build.run.docsUrl.trim(), brief: build.brief.trim(), ...(build.run.minutes !== undefined ? { minutes: Number(build.run.minutes) } : {}) };
  if (build.product === "seat") return { product: "seat", brief: build.brief.trim() };
  return null;
}

/**
 * The desk's answer while it is about the brief as it now stands; null once the client changed what it read. A job's
 * price matters only to a decline over the caps, since the price is what decides whether money the brief names is a
 * purchase: any other answer holds at any price, and the desk reads the brief again with the terms at signing.
 */
export function adviceOf(build: Build): Advice | null {
  const draft = draftOf(build);
  if (!draft || !build.check) return null;
  const read = (d: Draft) => JSON.stringify(build.check!.advice.code === "over_caps" ? d : { ...d, amount: undefined });
  return read(build.check.for) === read(draft) ? build.check.advice : null;
}

/** A decline as the client reads it, at step 02 and after signing alike: the reason, then what to change. */
export const declineText = (advice: Pick<Advice, "reason" | "change">) => (advice.change ? `${advice.reason} ${advice.change}` : advice.reason);

/**
 * A refusal of the brief once a quote is in hand, kept as the desk's answer on it: the desk's at signing, or the client's
 * own check just before the wallet signs. Its detail is the same reason and change the check before the quote gives,
 * then a line that nothing was charged, or nothing signed.
 */
export function declinedAtSigning(build: Build, detail: string): Build {
  const draft = draftOf(build);
  if (!draft) return build;
  const reason = detail.replace(/\s*Nothing was (recorded or )?(charged|signed)\.$/, "");
  return { ...build, check: { for: draft, advice: { decision: "declined", code: "declined", reason, change: null, deliverable: null, by: "model", complete: true, unreviewed: null } } };
}

const DRAFT_KEYS: Record<Draft["product"], string[]> = { job: ["product", "title", "brief"], run: ["product", "docsUrl", "brief"], seat: ["product", "brief"] };

function restoreCheck(raw: unknown): BriefCheck | null {
  const c = raw as { for?: Record<string, unknown>; advice?: Record<string, unknown> } | null;
  const draft = c?.for;
  const advice = c?.advice;
  if (!draft || !advice || typeof draft.product !== "string" || !Object.hasOwn(DRAFT_KEYS, draft.product)) return null;
  const task = draft.product === "run" && draft.mode === "task";
  if (task && !Number.isInteger(draft.minutes)) return null;
  const keys = task ? ["product", "mode", "brief"] : DRAFT_KEYS[draft.product as Draft["product"]];
  const optional = (k: string) => {
    if (task && (k === "skills" || k === "ownPayees")) return Array.isArray(draft[k]) && draft[k].every((v) => typeof v === "string");
    if (task && k === "apiBudget") return typeof draft.apiBudget === "string";
    if (task && k === "specialist") {
      const s = draft.specialist as Record<string, unknown> | null;
      return !!s && ["agent", "fee", "brief"].every((key) => typeof s[key] === "string") && Object.keys(s).length === 3;
    }
    if (draft.product === "job" && k === "amount") return typeof draft.amount === "string";
    return draft.product === "run" && k === "minutes" && Number.isInteger(draft.minutes);
  };
  if (!keys.every((k) => typeof draft[k] === "string") || !Object.keys(draft).every((k) => keys.includes(k) || optional(k))) return null;
  if ((advice.decision !== "accepted" && advice.decision !== "declined") || typeof advice.reason !== "string" || typeof advice.code !== "string") return null;
  return { for: draft as Draft, advice: advice as unknown as Advice };
}

/** A saved build from an older draft or another tab, filled out to the current shape. */
const DAY = 86_400;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const UPLOAD_STATES = new Set(["waiting", "loaded", "refused"]);
const text = (v: unknown, max: number) => (typeof v === "string" ? v.slice(0, max) : "");

/** A deadline the page can show and the desk could take: whole seconds from 2020 to a year from now. Else none. */
export const saneDue = (v: unknown, now: number) => (typeof v === "number" && Number.isInteger(v) && v >= 1_577_836_800 && v <= now + 366 * DAY ? v : null);

/** The most a job's price can be and still be a price: a billion USDG. Larger figures are dropped. */
const MAX_AMOUNT = 10n ** 15n;

/** The most parts a saved build keeps; a desk publishes how many one agent works, and the form checks against that. */
const MAX_PARTS = 1_000;

/** A saved build's parts, each cut to what the page can show; a build without them is a hire of one part. */
function restoreParts(raw: unknown): JobForm["parts"] {
  if (!Array.isArray(raw) || !raw.length) return [{ amount: "", title: "", brief: "" }];
  return raw.slice(0, MAX_PARTS).map((p) => {
    const part = p && typeof p === "object" ? (p as Record<string, unknown>) : {};
    return { amount: text(part.amount, 40), title: text(part.title, 400), brief: text(part.brief, 20_000) };
  });
}

/**
 * A saved build from an older draft, another tab or a stranger, filled out to the current shape. Every value is held to
 * what the page can show: a field of the wrong type, out of range or too long is dropped or cut, never shown as is.
 */
export function restoreBuild(raw: unknown, now = Math.floor(Date.now() / 1000)): Build {
  const empty = emptyBuild();
  if (!raw || typeof raw !== "object") return empty;
  const r = raw as Record<string, unknown> & { job?: Record<string, unknown>; run?: Record<string, unknown>; seat?: Record<string, unknown>; caps?: Record<string, unknown> };
  const product = r.product === "job" || r.product === "run" || r.product === "seat" ? r.product : null;
  const job = r.job && typeof r.job === "object" ? r.job : {};
  const run = r.run && typeof r.run === "object" ? r.run : {};
  const specialist = run.mode === "task" && run.specialist && typeof run.specialist === "object" ? run.specialist as Record<string, unknown> : null;
  return {
    product,
    brief: text(r.brief, 20_000),
    job: {
      title: text(job.title, 400),
      amount: text(job.amount, 40),
      deadline: saneDue(job.deadline, now),
      reviewer: job.reviewer === "council" ? "council" : "wallet",
      reviewerWallet: text(job.reviewerWallet, 64),
      visibility: job.visibility === "public" ? "public" : "parties",
      checks: restoreChecks(job.checks),
      parts: restoreParts(job.parts),
      split: job.split === "custom" ? "custom" : "equal",
    },
    run: {
      docsUrl: text(run.docsUrl, 2_048),
      payees: text(run.payees, 2_000),
      visibility: run.visibility === "public" ? "public" : "parties",
      ...(run.mode === "task" ? { mode: "task", apiBudget: text(run.apiBudget, 40) } : {}),
      ...(specialist ? { specialist: { agent: text(specialist.agent, 21), fee: text(specialist.fee, 40), brief: text(specialist.brief, 1501) } } : {}),
      ...(run.minutes !== undefined ? { minutes: text(run.minutes, 5) } : {}),
    },
    skills: Array.isArray(r.skills) ? [...new Set(r.skills.filter((s): s is string => typeof s === "string" && s.length <= 64 && SKILL_ID.test(s)))].slice(0, 100) : [],
    versions: restoreVersions(r.versions),
    uploads: Array.isArray(r.uploads)
      ? r.uploads
          .filter((u): u is Staged => {
            const s = u as Staged;
            return !!s && typeof s === "object" && typeof s.name === "string" && s.name.length <= 64 && typeof s.hash === "string" && /^0x[0-9a-f]{64}$/i.test(s.hash) && typeof s.version === "string" && s.version.length <= 64 && Number.isInteger(s.files) && UPLOAD_STATES.has(s.state) && !!s.manifest && typeof s.manifest === "object";
          })
          .slice(0, 40)
      : [],
    seat: r.seat && typeof r.seat.taskId === "string" && UUID.test(r.seat.taskId) && typeof r.seat.agentId === "string" && /^\d{1,20}$/.test(r.seat.agentId) ? { taskId: r.seat.taskId, agentId: r.seat.agentId } : null,
    caps: { model: text(r.caps?.model, 40), spend: text(r.caps?.spend, 40), allSeats: text(r.caps?.allSeats, 40) },
    renew: typeof r.renew === "string" && /^\d{1,20}$/.test(r.renew) ? r.renew : null,
    agent: typeof r.agent === "string" && /^\d{1,20}$/.test(r.agent) ? r.agent : null,
    workroom: r.workroom === true,
    inputs: restoreInputs(r.inputs),
    runner: restoreRunner(r.runner),
    check: restoreCheck(r.check),
    quoteId: typeof r.quoteId === "string" && UUID.test(r.quoteId) ? r.quoteId : null,
    confirmed: Array.isArray(r.confirmed) ? r.confirmed.filter((k): k is StepKey => STEPS.some((s) => s.key === k)) : [],
    figure: draftFigureOf(r.figure),
  };
}

export const jobForm = (b: Build): JobForm => ({ ...b.job, brief: b.brief });
export const runForm = (b: Build): RunForm => ({ ...b.run, brief: b.brief });

export interface Context {
  config: Pick<DeskConfig, "engagementRegistry" | "till" | "revenueWallet" | "prices" | "takesWork" | "workerBondBps" | "workroom" | "seats" | "runMeter"> & Partial<Pick<DeskConfig, "runner">>;
  client: Address | null;
  now: number;
  /** The catalog's product ids once read: a chosen skill no longer listed stops the quote, as the desk would. */
  listed?: readonly string[] | null;
  /** A seat's own skills whose files this browser tab no longer holds, so they could not be uploaded. */
  unkept?: readonly string[];
  /** Chosen catalog skills whose limits the page has not read: the quote waits for them. */
  unread?: readonly string[];
  /** Chosen catalog skills whose listing moved on since they were chosen: the client reads the new version first. */
  changed?: readonly string[];
  /** Chosen catalog skills that ask for secrets, which only a seat holds. */
  keyed?: readonly string[];
  /** Free pool agents, while choosing a lead and a specialist. Null while reading the roster. */
  pool?: RunPool | null;
}

/** Which fields belong to which step, so a check's error lands where the client can fix it. */
const FIELDS: Record<StepKey, string[]> = {
  engagement: ["product"],
  brief: ["title", "brief", "docsUrl", "workroom", "inputs", "checks", "runner", "runnerSites", "runnerHosts", "runnerBrowser", "runnerSecrets"],
  skills: ["skills"],
  terms: ["amount", "deadline", "reviewerWallet", "payees", "parts", "minutes", "apiBudget", "specialist", "specialistFee", "specialistBrief"],
  wallet: ["capModel", "capSpend", "capAllSeats"],
  review: [],
};

const pick = (errors: Errors, keys: string[]): Errors => Object.fromEntries(Object.entries(errors).filter(([k, v]) => v && keys.includes(k)));

/** Every problem in the build, by step. Nothing here is a warning: each one stops the quote. */
export function problemsOf(build: Build, { config, client, now, listed = null, unkept = [], unread = [], changed = [], keyed = [], pool }: Context): Record<StepKey, Errors> {
  const all: Errors =
    build.product === "job"
      ? checkJob(jobForm(build), { config, client, now })
      : build.product === "run"
        ? checkRun(runForm(build), { client, runMeter: config.runMeter, skills: build.skills, lead: build.agent, pool })
        : checkSeat({ brief: build.brief, skills: build.skills });
  const closed = build.product === null ? (config.runMeter?.tasks ? "Choose an engagement." : "Choose a job, a run or a seat.") : all.product ?? openFor(config, build.product);
  const engagement: Errors = closed ? { product: closed } : {};
  const gone = listed ? build.skills.filter((id) => !listed.includes(id)) : [];
  const seat = build.product === "seat";
  const clash = seat ? uploadConflicts(build.uploads, build.skills).find((c) => c.kind === "blocking") : undefined;
  const one = (list: readonly string[]) => list.length === 1;
  const skills: Errors = !takesSkills(build)
    ? {}
    : gone.length
      ? { skills: `${gone.join(", ")} ${one(gone) ? "is" : "are"} no longer in the catalog. Remove ${one(gone) ? "it" : "them"} to ask for a quote.` }
      : !seat && keyed.length
        ? { skills: keyedText(keyed, oneOff(build)) }
        : clash
          ? { skills: clash.message }
          : seat && unkept.length
            ? { skills: `The files of ${unkept.join(", ")} are not kept in this browser tab. Drop ${one(unkept) ? "its folder" : "their folders"} again, or remove ${one(unkept) ? "it" : "them"}, to ask for a quote.` }
            : unread.length
              ? { skills: `This page has not read what ${unread.join(", ")} ${one(unread) ? "lets" : "let"} the agent do. The quote waits until every chosen skill is read.` }
              : changed.length
                ? { skills: `${changed.join(", ")} changed in the catalog since you chose ${one(changed) ? "it" : "them"}. Read the new version, then keep it to ask for a quote.` }
                : !seat && build.skills.length > SKILL_LIMIT
                  ? { skills: `Pick at most ${SKILL_LIMIT} skills.` }
                  : pick(all, FIELDS.skills);
  const own = pick(all, FIELDS.brief);
  const advice = Object.keys(own).length ? null : adviceOf(build);
  return {
    engagement,
    brief: { ...(advice?.decision === "declined" ? { brief: declineText(advice) } : own), ...roomProblems(build, config) },
    skills,
    terms: { ...pick(all, FIELDS.terms), ...Object.fromEntries(Object.entries(all).filter(([k, v]) => v && /^part/.test(k))) },
    wallet: capProblems(build, config),
    review: {},
  };
}

const CAP_FIELDS = { model: "capModel", spend: "capSpend", allSeats: "capAllSeats" } as const;

/** What stops a seat's own caps from going into the quote: an amount that is not one, zero, or above the desk's cap. */
export function capProblems(build: Pick<Build, "product" | "caps">, config: Pick<DeskConfig, "seats">): Errors {
  if (build.product !== "seat") return {};
  const errors: Errors = {};
  const desk = { model: BigInt(config.seats.modelCap), spend: BigInt(config.seats.spendCap) };
  for (const kind of ["model", "spend", "allSeats"] as const) {
    const typed = build.caps[kind].trim();
    if (!typed) continue;
    const units = unitsOf(typed);
    if (units === null) errors[CAP_FIELDS[kind]] = "Give an amount in USDG, such as 20 or 12.5.";
    else if (units === 0n) errors[CAP_FIELDS[kind]] = kind === "allSeats" ? "Give an amount above 0, or leave it empty for no cap across your seats." : "Give an amount above 0, or leave it empty for the desk's cap.";
    else if (kind !== "spend" && units < BigInt(config.seats.modelReserve ?? 0)) errors[CAP_FIELDS[kind]] = `One model request needs at least ${usdg(config.seats.modelReserve)} available.`;
    else if (kind !== "allSeats" && units > desk[kind]) errors[CAP_FIELDS[kind]] = `The desk's cap is ${usdg(desk[kind])}. Yours can be that or lower.`;
  }
  return errors;
}

/** The caps a seat build asks for, as the request sends them: only those typed. */
export function seatCapsOf(build: Pick<Build, "caps">): { model?: string; spend?: string; allSeats?: string } {
  return Object.fromEntries((["model", "spend", "allSeats"] as const).flatMap((k) => (build.caps[k].trim() ? [[k, build.caps[k].trim()]] : [])));
}

/** What stops a workroom from going into the quote: a desk that offers none, the files, a job's checks, or its test machine. */
function roomProblems(build: Build, config: Pick<DeskConfig, "workroom"> & Partial<Pick<DeskConfig, "runner">>): Errors {
  if (!roomy(build)) return {};
  const errors: Errors = { ...runnerProblems(build.runner, config.runner) };
  if (oneOff(build) && build.run.specialist) errors.workroom = "Turn off the workroom or remove the specialist under Terms.";
  else if (config.runner && !config.runner.live) errors.workroom = "Shipped's test machine, where this desk runs every workroom, is offline right now. Ask again in a few minutes, or turn the workroom off.";
  else if (config.workroom !== true) errors.workroom = "This desk does not offer workrooms. Turn the workroom off to ask for a quote.";
  // The meter would count the wait for the test machine and the time its evidence takes, so runs there are fixed-price.
  if (config.runner && build.product === "run" && build.run.minutes !== undefined) {
    if (oneOff(build)) errors.workroom ??= "A one-off task is billed by the minute, which the test machine does not take yet. Turn the workroom off.";
    else errors.minutes = "A run on the test machine is fixed-price for now. Choose Fixed price.";
  }
  const files = inputsProblem(build.inputs);
  if (files) errors.inputs = files;
  const checks = build.product === "job" ? checksProblem(build.job.checks) : null;
  if (checks) errors.checks = checks;
  return errors;
}

/** True when the build asks for a workroom: a job or a run with the workroom turned on. */
export const roomy = (build: Pick<Build, "product" | "workroom">) => build.workroom && (build.product === "job" || build.product === "run");

/** A job or run anyone with its link reads: it runs on the desk's model, since its terms would show a key of the client's. */
export const openBuild = (build: Pick<Build, "product" | "workroom" | "job" | "run">) =>
  !roomy(build) && (build.product === "job" ? build.job.visibility : build.product === "run" ? build.run.visibility : null) === "public";

/**
 * What a workroom adds to the request: the workroom itself, the files and a job's checks, the visibility the desk
 * requires of it, which is the parties only, and the test machine on a desk whose workrooms run there.
 */
function roomOf(build: Build, config: Partial<Pick<DeskConfig, "runner">>): Partial<Extract<QuoteInput, { product: "job" }>> {
  if (!roomy(build)) return {};
  const checks = build.product === "job" ? build.job.checks : [];
  return { visibility: "parties", workroom: true, ...(build.inputs.length ? { inputs: build.inputs.map((f) => ({ name: f.name, size: f.size, sha256: f.sha256 })) } : {}), ...(checks.length ? { checks: checksOf(checks) } : {}), ...(onMachine(build.runner, config.runner) ? { runner: runnerOf(build.runner) } : {}) };
}

/** Why a job cannot take skills that ask for secrets, said at the Skills step and the same as the desk's refusal. */
export const keyedText = (ids: readonly string[], task = false) =>
  `${ids.join(", ")} ${ids.length === 1 ? "needs a secret, such as an API key," : "need secrets, such as API keys,"} which only a monthly seat can hold. Take a seat to use ${ids.length === 1 ? "it" : "them"}, or pick other skills for the ${task ? "task" : "job"}.`;

/** Chosen skills whose listing moved on since they were chosen. A skill chosen before versions were kept counts as unchanged. */
export const changedOf = (build: Pick<Build, "skills" | "versions">, listings: readonly { id: string; version: number; skill: { hash: string } }[] | null) =>
  listings
    ? build.skills.filter((id) => {
        const chosen = build.versions[id];
        const now = listings.find((l) => l.id === id);
        return Boolean(chosen && now && (chosen.version !== now.version || chosen.hash.toLowerCase() !== now.skill.hash.toLowerCase()));
      })
    : [];

/**
 * Chosen skills a quote pins at another version or hash than the one read at the Skills step: a version listed between
 * the last read of the catalog and the quote. A skill chosen before versions were kept counts as unchanged.
 */
export const pinnedElsewhere = (build: Pick<Build, "versions">, pins: readonly { id: string; version: number; hash: string }[]) =>
  pins.filter((p) => {
    const chosen = build.versions[p.id];
    return Boolean(chosen && (chosen.version !== p.version || chosen.hash.toLowerCase() !== p.hash.toLowerCase()));
  }).map((p) => p.id);

/** The versions of `ids` as listed now, for skills just chosen or kept at a newer version. */
export function chosenAt(versions: Build["versions"], ids: readonly string[], listings: readonly { id: string; version: number; skill: { hash: string } }[] | null): Build["versions"] {
  const next = { ...versions };
  for (const id of ids) {
    const l = listings?.find((x) => x.id === id);
    if (l) next[id] = { version: l.version, hash: l.skill.hash.toLowerCase() };
  }
  return next;
}

function restoreVersions(raw: unknown): Build["versions"] {
  if (!raw || typeof raw !== "object") return {};
  const out: Build["versions"] = {};
  for (const [id, v] of Object.entries(raw as Record<string, unknown>).slice(0, 100)) {
    const c = v as Partial<Chosen> | null;
    if (id.length <= 64 && SKILL_ID.test(id) && c && Number.isInteger(c.version) && (c.version as number) > 0 && typeof c.hash === "string" && /^0x[0-9a-f]{64}$/i.test(c.hash)) out[id] = { version: c.version as number, hash: c.hash.toLowerCase() };
  }
  return out;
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
      return !takesSkills(build) ? "none" : bad ? "problem" : shown ? "done" : "todo";
    case "wallet":
      return bad ? (shown ? "problem" : "todo") : "info";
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

/** Where the order stands, step by step, for the line a screen reader hears when it changes. */
export interface Progress {
  engagement: string | null;
  brief: "open" | "accepted" | "declined";
  /** The desk's decline, the reason and what to change. */
  declined: string | null;
  /** Skills chosen, from the catalog and the client's own; null for an engagement that takes none. */
  skills: number | null;
  /** The client's own skills the seat has loaded. */
  loaded: string[];
  terms: boolean;
  hire: "unsigned" | "signed" | "paid" | "active";
}

const ENGAGEMENT: Record<Product, string> = { job: "a job", run: "a commissioned run", seat: "a monthly seat" };

export function progressOf(build: Build, problems: Record<StepKey, Errors>, hire: { signed: boolean; recorded: boolean; paid: boolean; active: boolean }): Progress {
  const advice = adviceOf(build);
  const seat = build.product === "seat";
  return {
    engagement: build.renew ? `the renewal of seat ${build.renew}` : oneOff(build) ? "a one-off task" : build.product && ENGAGEMENT[build.product],
    brief: advice?.decision === "declined" ? "declined" : advice?.complete || hire.recorded ? "accepted" : "open",
    declined: advice?.decision === "declined" ? declineText(advice) : null,
    skills: takesSkills(build) ? build.skills.length + (seat ? build.uploads.length : 0) : null,
    loaded: seat ? build.uploads.filter((u) => u.state === "loaded").map((u) => u.name) : [],
    terms: build.product !== null && Object.keys(problems.terms).length === 0,
    hire: hire.active ? "active" : hire.paid ? "paid" : hire.signed ? "signed" : "unsigned",
  };
}

const HIRE: Record<Progress["hire"], string | null> = { unsigned: null, signed: "Signed, pending until the hire is recorded", paid: "Payment in", active: "Seat active" };

/**
 * What changed between two states of the order, in the build sheet's words, or null when nothing a client did not just
 * type changed. A new engagement is the one line for everything it changes. The open step speaks for itself, where it
 * changes: its fields, its errors and the desk's answer on the brief are announced there, and a hire's signing and
 * payment in its own progress, so the line leaves those out and nothing is said twice.
 */
export function progressLine(before: Progress, after: Progress, open: StepKey | null = null): string | null {
  if (before.engagement !== after.engagement) return open === "engagement" ? null : after.engagement ? `Engagement: ${after.engagement}` : "Engagement cleared";
  const said: string[] = [];
  if (before.brief !== after.brief && after.brief !== "open" && open !== "brief") said.push(after.brief === "accepted" ? "Brief accepted by the desk" : `Brief declined by the desk: ${after.declined}`);
  if (after.skills !== null && before.skills !== after.skills && open !== "skills") said.push(after.skills ? `${plural(after.skills, "skill")} chosen` : "No skills chosen");
  for (const name of after.loaded) if (!before.loaded.includes(name)) said.push(`Skill loaded: ${name}`);
  if (before.terms !== after.terms && open !== "terms") said.push(after.terms ? "Terms set" : "Terms need a fix");
  if (before.hire !== after.hire && HIRE[after.hire] && (after.hire === "active" || open !== "review")) said.push(HIRE[after.hire]!);
  return said.length ? said.join(". ") : null;
}

/** The request the build becomes for `client`. Only called once every step is ready. */
export function requestOf(build: Build, client: Address, config: Pick<DeskConfig, "hire"> & Partial<Pick<DeskConfig, "runner">> = {}): QuoteInput {
  const figure = { ...(build.figure ? { figure: { seed: build.figure.id, version: build.figure.version } } : {}), ...(build.agent && !build.renew ? { agent: build.agent } : {}) };
  if (build.product === "job") return { ...jobRequest(jobForm(build), client, build.skills, config), ...roomOf(build, config), ...figure };
  if (build.product === "run") return { ...runRequest(runForm(build), client, build.skills), ...(roomOf(build, config) as Partial<Extract<QuoteInput, { product: "run" }>>), ...figure };
  const caps = seatCapsOf(build);
  return { ...seatRequest({ brief: build.brief, skills: build.skills }, client, build.renew, build.uploads.filter((u) => u.state === "waiting")), ...(Object.keys(caps).length ? { caps } : {}), ...figure };
}

/** True when a saved quote was asked for exactly this build, by this wallet. The agent's figure is not a term. */
/** Two requests for the same build: the agent's figure, a model key and an address for updates aside, which a saved hire never keeps. */
export const sameRequest = (a: QuoteInput, b: QuoteInput) => JSON.stringify({ ...a, figure: undefined, modelKey: undefined, notifyEmail: undefined }) === JSON.stringify({ ...b, figure: undefined, modelKey: undefined, notifyEmail: undefined });

/** A request's parts as the form holds them: equal shares stay an equal split, any other split is the client's own. */
function partsOfRequest(raw: unknown): Pick<JobForm, "parts" | "split"> {
  if (!Array.isArray(raw) || raw.length < 2) return { parts: [{ amount: "", title: "", brief: "" }], split: "equal" };
  const parts = restoreParts(raw);
  const amounts = parts.map((p) => unitsOf(p.amount) ?? 0n);
  const top = amounts.reduce((a, b) => (b > a ? b : a), 0n);
  const low = amounts.reduce((a, b) => (b < a ? b : a), top);
  return { parts, split: top - low <= 1n ? "equal" : "custom" };
}

/** The build a request came from, so "Ask again" and "Change the details" reopen the console filled in. */
export function buildOf(request: QuoteInput, base: Build = emptyBuild()): Build {
  const r = request as Record<string, unknown>;
  const seeded = request.figure ? { id: request.figure.seed, version: request.figure.version } : null;
  base = { ...base, figure: draftFigureOf(seeded) ?? base.figure, agent: typeof r.agent === "string" ? r.agent : null };
  const text = (v: unknown) => (typeof v === "string" ? v : "");
  const room = { workroom: r.workroom === true, inputs: restoreInputs(r.inputs), runner: runnerFormOf(r.runner) };
  if (request.product === "job") {
    const council = r.reviewer === "council";
    const checks = ((r.checks as { command: string; timeoutSeconds: number }[] | undefined) ?? []).map((c) => ({ command: c.command, seconds: String(c.timeoutSeconds) }));
    return { ...base, ...room, product: "job", brief: text(r.brief), skills: ((r.skills as string[] | undefined) ?? []).slice(), job: { ...base.job, title: text(r.title), amount: text(r.amount), deadline: typeof r.deadline === "number" ? r.deadline : null, reviewer: council ? "council" : "wallet", reviewerWallet: council ? "" : text(r.reviewer), visibility: r.visibility === "public" ? "public" : "parties", checks, ...partsOfRequest(r.parts) }, quoteId: null };
  }
  if (request.product === "run") {
    const task = request.mode === "task";
    return {
      ...base, ...room, product: "run", brief: text(request.brief), quoteId: null,
      skills: task ? [...(request.skills ?? [])] : base.skills,
      run: {
        ...(task ? { mode: "task", apiBudget: text(request.apiBudget), ...(request.specialist ? { specialist: { ...request.specialist } } : {}) } : {}),
        minutes: request.minutes?.toString(),
        docsUrl: text(request.docsUrl),
        visibility: request.visibility === "public" ? "public" : "parties",
        payees: (request.ownPayees ?? []).join("\n"),
      },
    };
  }
  const caps = (r.caps ?? {}) as Record<string, unknown>;
  return { ...base, product: "seat", brief: text(r.brief), skills: ((r.skills as string[] | undefined) ?? []).slice(), renew: typeof r.agentId === "string" ? r.agentId : null, caps: { model: text(caps.model), spend: text(caps.spend), allSeats: text(caps.allSeats) }, quoteId: null };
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
export function dueNow(build: Build, config: Pick<DeskConfig, "prices" | "runMeter">, quoted: bigint | null): Due {
  if (quoted !== null) return { units: quoted, from: "quote" };
  if (build.product === "job") {
    const typed = unitsOf(build.job.amount);
    return typed === null ? { units: null, from: "none" } : { units: typed, from: "build" };
  }
  if (oneOff(build) && (!config.runMeter?.tasks || !build.run.minutes)) return { units: null, from: "none" };
  if (build.product === "run" && build.run.minutes !== undefined) {
    const meter = config.runMeter;
    const minutes = Number(build.run.minutes);
    if (!meter || !/^[1-9]\d{0,3}$/.test(build.run.minutes) || minutes < meter.minMinutes || minutes > meter.maxMinutes) return { units: null, from: "none" };
    const time = BigInt(meter.perMinute) * BigInt(minutes);
    if (!oneOff(build) || !build.run.specialist) return { units: time, from: "build" };
    const fee = specialistFee(build.run.specialist.fee);
    const api = unitsOf(build.run.apiBudget?.trim() || "0");
    if (!offersSpecialists(meter) || !fee || api === null || api > taskApiMax(meter)) return { units: null, from: "none" };
    return { units: time + fee + api, from: "build" };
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
  /**
   * A seat's month: the two allowances, the client's own where it set them, its cap across its seats, and the handling
   * fee on usage, billed with a renewal. Null for one-off work.
   */
  month: { model: bigint; spend: bigint; allSeats: bigint | null; markupBps: number } | null;
}

/** What the agent may spend later, kept apart from what is due now and never added to it. */
export function spendLater(build: Build, config: Pick<DeskConfig, "caps" | "seats">): Later {
  if (build.product !== "seat") return { caps: capsOf(config), month: null };
  const own = (kind: "model" | "spend" | "allSeats") => {
    const units = unitsOf(build.caps[kind]);
    return units !== null && units > 0n ? units : null;
  };
  const desk = { model: BigInt(config.seats.modelCap), spend: BigInt(config.seats.spendCap) };
  const lower = (kind: "model" | "spend") => (own(kind) !== null && own(kind)! < desk[kind] ? own(kind)! : desk[kind]);
  return { caps: capsOf(config), month: { model: lower("model"), spend: lower("spend"), allSeats: own("allSeats"), markupBps: config.seats.markupBps } };
}

export const SKILL_LIMIT = LIMITS.skills;

const SKILL_ID = /^[a-z0-9]+(-[a-z0-9]+)*$/;

export interface Link {
  product: Product | null;
  agent?: string;
  skills: string[];
  /** The agent the build drew, so whoever opens the link sees the same one. */
  figure?: DraftFigure;
  job: Partial<Pick<Build["job"], "amount" | "deadline" | "reviewer" | "reviewerWallet" | "visibility">>;
  run: Partial<Pick<Build["run"], "mode" | "payees" | "visibility" | "minutes" | "apiBudget" | "specialist">>;
}

const ADDRESS = /^0x[0-9a-fA-F]{40}$/;
const visibilityOf = (v: string | null) => (v === "public" || v === "parties" ? v : undefined);

/**
 * What a console link carries in its fragment: the product, and only that product's catalog skills or terms. Never the
 * brief, a job's title or a run's docs address: those stay in the browser that wrote them. A value out of range (a
 * date past next year, a price no job has, more skills or payees than a hire takes) is dropped.
 */
export function linkOf(fragment: string, now = Math.floor(Date.now() / 1000)): Link {
  const q = new URLSearchParams(fragment.replace(/^#/, "").slice(0, 4_096));
  const p = q.get("product");
  const product = p === "job" || p === "run" || p === "seat" ? p : null;
  const job: Link["job"] = {};
  const run: Link["run"] = {};
  const report = visibilityOf(q.get("report"));
  if (product === "run" && q.get("mode") === "task") {
    run.mode = "task";
    const agent = q.get("specialist") ?? "";
    const fee = q.get("specialistFee") ?? "";
    if (AGENT_ID.test(agent)) run.specialist = { agent, fee: specialistFee(fee) ? fee.trim() : "", brief: "" };
    const budget = q.get("apiBudget");
    if (budget && budget.length <= 40 && unitsOf(budget) !== null) run.apiBudget = budget;
  }
  const skills = product === "job" || product === "seat" || run.mode === "task" ? [...new Set((q.get("skills") ?? "").split(",").filter((s) => s.length <= 64 && SKILL_ID.test(s)))].slice(0, SKILL_LIMIT) : [];
  if (product === "job") {
    const amount = q.get("amount");
    const units = amount === null ? null : unitsOf(amount);
    if (units !== null && units > 0n && units <= MAX_AMOUNT) job.amount = amount!;
    const due = saneDue(Number(q.get("due")), now);
    if (due !== null) job.deadline = due;
    const reviewer = q.get("reviewer");
    if (reviewer === "council") job.reviewer = "council";
    else if (reviewer && ADDRESS.test(reviewer)) Object.assign(job, { reviewer: "wallet", reviewerWallet: reviewer });
    if (report) job.visibility = report;
  }
  if (product === "run") {
    const minutes = q.get("minutes");
    if (minutes && /^[1-9]\d{0,3}$/.test(minutes) && Number(minutes) <= 1440) run.minutes = minutes;
    const payees = [...new Set((q.get("payees") ?? "").split(",").filter((a) => ADDRESS.test(a)))].slice(0, LIMITS.payees);
    if (payees.length) run.payees = payees.join("\n");
    if (report) run.visibility = report;
  }
  const figure = draftFigureOf({ id: q.get("figure"), version: Number(q.get("version")) });
  const agent = q.get("agent") ?? "";
  return { product, skills, job, run, ...(run.mode && AGENT_ID.test(agent) ? { agent } : {}), ...(figure ? { figure } : {}) };
}

/** The fragment that reopens this build: its product, skills and terms, and nothing it was written with. */
export function linkFor(build: Build): string {
  const q = new URLSearchParams();
  if (build.product) q.set("product", build.product);
  if (oneOff(build)) {
    q.set("mode", "task");
    if (build.agent) q.set("agent", build.agent);
    const s = build.run.specialist;
    if (s && AGENT_ID.test(s.agent)) {
      q.set("specialist", s.agent);
      if (specialistFee(s.fee)) q.set("specialistFee", s.fee.trim());
    }
    const budget = build.run.apiBudget?.trim();
    if (budget && unitsOf(budget)) q.set("apiBudget", budget);
  }
  if (takesSkills(build) && build.skills.length) q.set("skills", build.skills.join(","));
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
    if (build.run.minutes && /^[1-9]\d{0,3}$/.test(build.run.minutes) && Number(build.run.minutes) <= 1440) q.set("minutes", build.run.minutes);
    const payees = build.run.payees.split(/[\s,]+/).filter((a) => ADDRESS.test(a));
    if (payees.length) q.set("payees", payees.join(","));
    q.set("report", build.run.visibility);
  }
  if (build.figure && hasContent(build)) {
    q.set("figure", build.figure.id);
    q.set("version", String(build.figure.version));
  }
  // Commas and colons stay readable in the address bar.
  return q.toString().replace(/%2C/g, ",");
}

/** A build as a link sets it: the product chosen, its skills added to the loadout, its terms set. */
export function withLink(build: Build, { product, agent, skills, job, run, figure }: Link): Build {
  const switching = product === "run" && build.run.mode !== run.mode;
  const previous = switching ? { ...build.run, mode: undefined, minutes: undefined, apiBudget: undefined, specialist: undefined, visibility: "parties" as const } : build.run;
  const merged = { ...previous, ...run };
  if (run.specialist && run.specialist.agent === previous.specialist?.agent) {
    merged.specialist = { ...run.specialist, brief: previous.specialist.brief };
  }
  return {
    ...build,
    ...(product ? { product } : {}),
    ...(agent ? { agent } : {}),
    skills: [...build.skills, ...skills.filter((s) => !build.skills.includes(s))],
    job: { ...build.job, ...job },
    run: merged,
    ...(figure ? { figure } : {}),
  };
}

/** True once the client has put anything in the build, so a link may no longer change it without asking. */
export function hasContent(b: Build): boolean {
  const empty = emptyBuild();
  return b.product !== null || b.brief.trim() !== "" || b.skills.length > 0 || b.uploads.length > 0 || b.workroom || b.inputs.length > 0 || b.runner.on || b.quoteId !== null || b.seat !== null || JSON.stringify(b.job) !== JSON.stringify(empty.job) || JSON.stringify(b.run) !== JSON.stringify(empty.run);
}

export interface Change {
  label: string;
  /** What the link sets. */
  to: string;
  /** What the build holds now, or null when the field is empty. */
  from: string | null;
}

export const PRODUCT_NAME: Record<Product, string> = { job: "A job", run: "A commissioned run", seat: "A monthly seat" };
const reviewerName = (j: Build["job"]) => (j.reviewer === "council" ? "Shipped's council" : j.reviewerWallet.trim() || null);
const jobReport = (j: Build["job"]) => (j.visibility === "public" ? "Public" : j.reviewer === "council" ? "You and the council" : "You and the reviewer");
const runReport = (r: Build["run"]) => (r.visibility === "public" ? "Public" : "Only you");

/** What a link would change in this build, field by field, in the words the build sheet uses. */
export function linkChanges(build: Build, link: Link): Change[] {
  const next = withLink(build, link);
  const out: Change[] = [];
  const add = (label: string, from: string | null, to: string | null) => {
    if (to !== null && from !== to) out.push({ label, from, to });
  };
  const engagement = (b: Build) => oneOff(b) ? "A one-off task" : b.product && PRODUCT_NAME[b.product];
  add("Engagement", engagement(build), engagement(next));
  const added = link.skills.filter((s) => !build.skills.includes(s));
  if (added.length) out.push({ label: "Catalog skills added", from: build.skills.length ? build.skills.join(", ") : null, to: added.join(", ") });
  if (link.product === "job") {
    add("Price", unitsOf(build.job.amount) !== null ? usdg(unitsOf(build.job.amount)!) : null, link.job.amount !== undefined ? usdg(unitsOf(link.job.amount)!) : null);
    add("Due", build.job.deadline ? dateTime(build.job.deadline) : null, link.job.deadline ? dateTime(link.job.deadline) : null);
    add("Reviewer", reviewerName(build.job), link.job.reviewer !== undefined ? reviewerName(next.job) : null);
    add("Who reads the report", jobReport(build.job), link.job.reviewer !== undefined || link.job.visibility !== undefined ? jobReport(next.job) : null);
  }
  if (link.product === "run") {
    add("Minute limit", build.run.minutes ?? "Fixed price", link.run.minutes ?? null);
    if (link.agent) add("Lead agent", build.agent, link.agent);
    if (link.run.specialist) {
      add("Specialist", build.run.specialist?.agent ?? null, link.run.specialist.agent);
      add("Specialist fee in USDG", build.run.specialist?.fee ?? null, link.run.specialist.fee || "Set under Terms");
    }
    if (link.run.mode === "task") add("API limit in USDG", build.run.apiBudget || "0", link.run.apiBudget ?? null);
    add("Payment addresses", build.run.payees.trim() ? build.run.payees.trim().split(/[\s,]+/).join(", ") : null, link.run.payees !== undefined ? link.run.payees.split("\n").join(", ") : null);
    add("Who reads the report", runReport(build.run), link.run.visibility !== undefined || build.run.mode !== link.run.mode ? runReport(next.run) : null);
  }
  return out;
}

/**
 * What happens when a link reaches the build sheet. An empty build takes it, and the client is shown what it set. A
 * build with anything in it is changed only when the client chooses (`ask`). A build with a quote or a seat is never
 * changed by a link (`kept`).
 */
export function arrival(build: Build, fragment: string, now = Math.floor(Date.now() / 1000)): { build: Build; offer: { link: Link; changes: Change[]; mode: "told" | "ask" | "kept" } | null } {
  const link = linkOf(fragment, now);
  const changes = linkChanges(build, link);
  if (!changes.length) return { build, offer: null };
  if (build.quoteId || build.seat) return { build, offer: { link, changes, mode: "kept" } };
  if (!hasContent(build)) return { build: withLink(build, link), offer: { link, changes, mode: "told" } };
  return { build, offer: { link, changes, mode: "ask" } };
}
