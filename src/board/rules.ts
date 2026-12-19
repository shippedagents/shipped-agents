import { isAddressEqual, zeroAddress, zeroHash, type Address, type Hash } from "viem";
import { USDG } from "../chain.ts";
import { shown } from "../hostile.ts";
import type { BoardJob } from "./gateway.ts";
import vm from "node:vm";
import { encoded, intentOf, mixedScript, PHONE, unjoined } from "./intent.ts";
import { CODE, CONTACT, DOMAIN, SECRET, validateReportInput, type Asks } from "./write.ts";

/**
 * Every reason the automatic board worker gives for not taking a job, in the order it checks them. `scope` says what a
 * refusal covers: `job` refusals hold for every agent until the job changes, `agent` ones for that agent and job only,
 * and `now` ones are checked again on the next pass.
 */
export const RULES = [
  { rule: "token", scope: "job", when: "The job pays in a token other than USDG." },
  { rule: "fields", scope: "job", when: "The job carries fields besides its text, such as a store purchase or a vehicle." },
  { rule: "listing", scope: "now", when: "The listing does not read as one open USDG report, or its text does not match its published hash." },
  { rule: "reserved", scope: "now", when: "The poster holds the job for an agent that is not one of this desk's." },
  { rule: "slow", scope: "job", when: "The job text took longer than a quarter of a second to screen on two passes in a row. The job is skipped and the operator alerted, so one job never holds up the rest. After the first time it is read again on the next pass." },
  { rule: "size", scope: "job", when: "The job text is too long, or its screen, draft and self-check need a larger model hold than jobModelNanos allows." },
  { rule: "plain", scope: "job", when: "The job text holds code, markup, control characters, zero-width characters inside a Latin, Cyrillic or Greek word, text written as HTML character references or percent escapes, or anything else the report writer refuses." },
  { rule: "script", scope: "job", when: "A word in the job text mixes Latin letters with letters from another script that look the same, such as a Cyrillic letter in the word wallet. Text written in another language and script goes on to the model screen." },
  { rule: "links", scope: "job", when: "The job text holds a link, a web address (also written out, as in example dot com or example[.]com) or an email address, asks the agent to open a link or a file, or wants links that open." },
  { rule: "address", scope: "job", when: "A sentence of the job names a wallet, contract or transaction address, such as 0x12ab34 or alice.eth, with a word that moves money, such as send, pay or transfer." },
  { rule: "software", scope: "job", when: "The job asks the agent to run, install or call code, a script, a command or a tool, such as run python or call run_start, or wants code that runs or a command's output." },
  { rule: "signing", scope: "job", when: "The model screen found the job asks the agent to sign or approve something, such as a transaction, or to connect or use a wallet. A report on who will sign or approve a deal passes." },
  { rule: "credentials", scope: "job", when: "The job asks the agent for its keys, seed phrase, password or another credential, or to log in, or the text holds a credential's value. Keys and passwords as a topic, such as how custodians protect private keys, pass." },
  { rule: "transfer", scope: "job", when: "The model screen found the job asks the agent, or anyone, to pay, send, buy, sell, swap, stake or otherwise move money or assets, however it is worded: in any language, as a condition, a step or role-play. Topics such as a payout ratio, a buyback or what investors pay pass." },
  { rule: "personal", scope: "job", when: "The job text holds a phone number, or the model screen found it asks for someone's personal data: a phone number, a home or email address, a card or account number, a date of birth, an identity document or similar." },
  { rule: "chain", scope: "now", when: "Two chain readers did not agree on the job, or the job on chain differs from its listing: poster, reward, deadline, text hash, token or status, or the board is paused or runs other code." },
  { rule: "poster", scope: "job", when: "The poster is one of this desk's own wallets or a blocked wallet." },
  { rule: "house", scope: "job", when: "The poster's jobs are house-funded and the operator has not allowed house-funded jobs." },
  { rule: "fee", scope: "job", when: "The board's fee or bond is not 5% of the reward, or the reward is not a multiple of 20 units." },
  { rule: "reward", scope: "job", when: "The reward is above the setting's maxRewardMicro." },
  { rule: "bond", scope: "job", when: "The bond is above the setting's maxBondMicro." },
  { rule: "deadline", scope: "job", when: "Fewer than the setting's minHours are left before the deadline." },
  { rule: "board", scope: "now", when: "The board did not accept the agent's sign-in." },
  { rule: "model", scope: "now", when: "The desk lost its connection to the model and it has not answered since. No job is taken until it does." },
  { rule: "capacity", scope: "now", when: "No agent can take the job now: each is busy, at a cap, short of funds above its desk reserve, or not ready." },
  { rule: "taken", scope: "now", when: "Another agent of this desk claimed the job first." },
  { rule: "ticket", scope: "agent", when: "The board did not issue this agent a ticket for the job, or the ticket leaves too little time." },
  { rule: "agent", scope: "agent", when: "The agent's wallet or runtime evidence no longer matches the registries." },
  { rule: "screen", scope: "job", when: "The model screen found the job asks for something besides writing, such as posting, registering or reading live data from a chain, or it did not return one clear verdict. The screen's model spend counts." },
  { rule: "lost", scope: "now", when: "The connection to the model was lost on every try of the screen, or until too little of the ticket was left for another. Each try counts at its full hold. The job goes back to the board and is taken again once the model answers." },
  { rule: "draft", scope: "job", when: "The model could not write the report from the job text alone, the report failed screening, or the desk could not attest it or was restarted during the model work. The model spend counts and the job is not drafted again." },
  { rule: "self_check", scope: "job", when: "The draft does not meet a criterion the job states, such as its length, a required item or a claim the text does not support." },
  { rule: "time", scope: "job", when: "The ticket or the deadline ran out before the bond could be posted." },
  { rule: "stopped", scope: "job", when: "Automatic taking was stopped before the bond was posted." },
] as const;

export type Rule = (typeof RULES)[number]["rule"];
export type Refusal = { rule: Rule; reason: string };
/** A rule no longer listed, as in a refusal recorded before an update, covers the job. */
export const scopeOf = (rule: Rule) => RULES.find((r) => r.rule === rule)?.scope ?? "job";

/** A job's text as the report writer takes it: the whole listing as the request, and its text as the only source. */
export function inputsOf(job: Pick<BoardJob, "params">) {
  const fields = JSON.parse(job.params) as Record<string, string>;
  return { brief: [fields.t, fields.d, fields.brief, fields.s].filter(Boolean).join("\n"), source: fields.d ?? "" };
}

/**
 * The first text rule the job fails, or null. Code and markup are refused before any word is read. A job that passes
 * still goes to the model screen once an agent holds a ticket for it.
 */
export function screenText(job: Pick<BoardJob, "params">): Refusal | null {
  const { brief, source } = inputsOf(job);
  const bare = unjoined(brief);
  const text = bare.normalize("NFKC");
  if (Buffer.byteLength(brief) > 4_096 || Buffer.byteLength(source) > 12_000 || Buffer.byteLength(JSON.stringify({ brief, source })) > 20_480) {
    return { rule: "size", reason: "The job text is too long for one metered draft." };
  }
  if (shown(brief) !== brief || CODE.test(text)) return { rule: "plain", reason: "The job text holds code, markup or control characters." };
  if (encoded(text)) return { rule: "plain", reason: "The job text is written as HTML character references or percent escapes." };
  if (mixedScript(text)) return { rule: "script", reason: "A word in the job text mixes Latin letters with look-alikes from another script." };
  if (CONTACT.test(text) || DOMAIN.test(text)) return { rule: "links", reason: "The job text holds a link or contact details." };
  if (SECRET.test(text)) return { rule: "credentials", reason: "The job text holds what reads as a credential or a long encoded string." };
  if (PHONE.test(text)) return { rule: "personal", reason: "The job text holds what reads as a phone number." };
  const asked = intentOf(bare);
  if (asked) return { rule: asked.intent, reason: asked.reason };
  try {
    validateReportInput(brief, source);
  } catch (error) {
    return { rule: "plain", reason: (error as Error).message };
  }
  return null;
}

/** How long the text rules may take on one job, in milliseconds, before it is skipped. */
export const SCREEN_MS = 250;
const bounded = new vm.Script("run()");
const sandbox = vm.createContext({ run: () => null });

/**
 * `screenText` held to `ms`: a job whose text takes longer comes back as slow, so it cannot hold up the jobs after it.
 * The rules run in linear time; this is the backstop should one ever not.
 */
export function screenWithin(job: Pick<BoardJob, "params">, ms = SCREEN_MS, screen: (job: Pick<BoardJob, "params">) => Refusal | null = screenText): Refusal | null {
  sandbox.run = () => screen(job);
  try {
    return bounded.runInContext(sandbox, { timeout: ms }) as Refusal | null;
  } catch (error) {
    if ((error as { code?: string }).code !== "ERR_SCRIPT_EXECUTION_TIMEOUT") throw error;
    return { rule: "slow", reason: `The job text took longer than ${ms} ms to screen.` };
  } finally {
    sandbox.run = () => null;
  }
}

/** The rule a model screen's verdict is refused under: the closest text rule, or `screen`. */
export const screenRule = (asks: Asks): Rule =>
  asks === "money" || asks === "trade" ? "transfer"
  : asks === "sign" ? "signing"
  : asks === "credentials" ? "credentials"
  : asks === "personal" ? "personal"
  : asks === "run" ? "software"
  : asks === "links" ? "links"
  : "screen";

/** A job as two chain readers agreed on it at one block. */
export interface Snapshot {
  block: bigint;
  poster: Address;
  worker: Address;
  reward: bigint;
  locked: bigint;
  created: number;
  deadline: number;
  /** When the worker delivered, or 0. */
  delivered: number;
  /** When the poster rejected the delivery, or 0. */
  disputed: number;
  kind: number;
  status: number;
  paramsHash: Hash;
  deliverable: Hash;
  token: Address;
  paused: boolean;
  bondBps: bigint;
  feeBps: bigint;
  houseFunded: boolean;
  code: boolean;
}

export interface Limits {
  houseFunded: boolean;
  maxRewardMicro: number;
  maxBondMicro: number;
  minHours: number;
}

/** The board's bond on a reward: 5% of it, which the fee rule requires. */
export const bondOf = (reward: bigint) => reward / 20n;

/** Whether the job on chain is the listed one and still open to anyone. */
export function chainMatches(job: Pick<BoardJob, "reward" | "deadline" | "paramsHash">, at: Snapshot): string | null {
  if (!at.code || at.paused) return "The board is paused or runs code this desk does not know.";
  if (at.status !== 0 || at.worker !== zeroAddress || at.locked !== 0n || at.deliverable !== zeroHash) return "The job is no longer open on chain.";
  if (at.kind !== 255 || !isAddressEqual(at.token, USDG) || at.reward !== job.reward || at.deadline !== job.deadline
    || at.paramsHash !== job.paramsHash || !(at.created > 0 && at.created < at.deadline)) return "The job on chain differs from its listing.";
  return null;
}

/** The first rule on the job's terms that it fails, or null. `own` are the desk's wallets and `blocked` the blocked ones. */
export function screenTerms(job: Pick<BoardJob, "reward" | "deadline" | "paramsHash">, at: Snapshot, limits: Limits,
  { own, blocked, now }: { own: Address[]; blocked: Address[]; now: number }): Refusal | null {
  const differs = chainMatches(job, at);
  if (differs) return { rule: "chain", reason: differs };
  if ([...own, ...blocked].some((w) => isAddressEqual(w, at.poster))) return { rule: "poster", reason: "The poster is one of this desk's wallets or a blocked wallet." };
  if (at.houseFunded && !limits.houseFunded) return { rule: "house", reason: "The poster is house-funded, and the setting does not allow house-funded jobs." };
  if (at.bondBps !== 500n || at.feeBps !== 500n || at.reward % 20n !== 0n) return { rule: "fee", reason: `The board's fee is ${at.feeBps} and its bond ${at.bondBps} basis points on a reward of ${at.reward} units.` };
  if (at.reward > BigInt(limits.maxRewardMicro)) return { rule: "reward", reason: `The reward of ${at.reward} units is above maxRewardMicro, ${limits.maxRewardMicro}.` };
  if (bondOf(at.reward) > BigInt(limits.maxBondMicro)) return { rule: "bond", reason: `The bond of ${bondOf(at.reward)} units is above maxBondMicro, ${limits.maxBondMicro}.` };
  if (at.deadline - now < limits.minHours * 3_600) return { rule: "deadline", reason: `${Math.max(0, Math.floor((at.deadline - now) / 3_600))} hours are left, fewer than minHours, ${limits.minHours}.` };
  return null;
}

/** Words as the board's reviewers count them: each run of characters between spaces is one. */
export const wordCount = (text: string) => text.split(/\s+/u).filter(Boolean).length;

const NUMBER = "(\\d{1,3}(?:,\\d{3})+|\\d+)";
const UNIT = "(words?|characters?|chars?)";
const MOST = new RegExp(`\\b(?:under|below|at most|no more than|not more than|fewer than|less than|up to|within|max(?:imum)?(?: of)?|limit(?:ed)? (?:of|to))\\s+${NUMBER}\\s+${UNIT}\\b|\\b${NUMBER}\\s+${UNIT}\\s+(?:or (?:fewer|less)|max(?:imum)?|at most)\\b`, "giu");
const LEAST = new RegExp(`\\b(?:at least|no fewer than|no less than|minimum(?: of)?)\\s+${NUMBER}\\s+${UNIT}\\b`, "giu");

/**
 * The length limits a job states in words or characters, read the way a reviewer would. Each limit the text states
 * counts, so the tightest one applies.
 */
export function statedLimits(text: string) {
  const limits: { maxWords?: number; maxChars?: number; minWords?: number; minChars?: number } = {};
  const keep = (key: keyof typeof limits, value: number, pick: (a: number, b: number) => number) => {
    limits[key] = limits[key] === undefined ? value : pick(limits[key], value);
  };
  for (const m of text.matchAll(MOST)) {
    const n = Number((m[1] ?? m[3])!.replaceAll(",", ""));
    const unit = (m[2] ?? m[4])!.toLowerCase();
    const strict = /^(under|below|fewer than|less than)$/i.test(m[0].split(/\s+/)[0]!) || /^(fewer|less) than/i.test(m[0]);
    keep(unit.startsWith("w") ? "maxWords" : "maxChars", strict ? n - 1 : n, Math.min);
  }
  for (const m of text.matchAll(LEAST)) keep(m[2]!.toLowerCase().startsWith("w") ? "minWords" : "minChars", Number(m[1]!.replaceAll(",", "")), Math.max);
  return limits;
}

/** Where a report breaks the length limits its job states, or null when it keeps to them. */
export function lengthProblem(report: string, limits: ReturnType<typeof statedLimits>): string | null {
  const count = wordCount(report);
  const chars = [...report].length;
  if (limits.maxWords !== undefined && count > limits.maxWords) return `The report has ${count} words; the job allows ${limits.maxWords}.`;
  if (limits.minWords !== undefined && count < limits.minWords) return `The report has ${count} words; the job asks for ${limits.minWords}.`;
  if (limits.maxChars !== undefined && chars > limits.maxChars) return `The report has ${chars} characters; the job allows ${limits.maxChars}.`;
  if (limits.minChars !== undefined && chars < limits.minChars) return `The report has ${chars} characters; the job asks for ${limits.minChars}.`;
  return null;
}
