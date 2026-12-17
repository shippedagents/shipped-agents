import { isAddressEqual, zeroAddress, zeroHash, type Address, type Hash } from "viem";
import { USDG } from "../chain.ts";
import { shown } from "../hostile.ts";
import type { BoardJob } from "./gateway.ts";
import { CODE, CONTACT, SECRET, validateReportInput } from "./write.ts";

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
  { rule: "size", scope: "job", when: "The job text is too long to draft and check within one metered request each." },
  { rule: "plain", scope: "job", when: "The job text holds code, markup, control characters or anything else the report writer refuses." },
  { rule: "script", scope: "job", when: "The job text holds a letter or digit that is not A to Z or 0 to 9 once accents are set aside, such as one from another script, which the word rules cannot read." },
  { rule: "links", scope: "job", when: "The job text holds a link, a web address, an email address or asks the agent to visit, open or browse something." },
  { rule: "address", scope: "job", when: "The job text holds what reads as a wallet, contract or transaction address, such as 0x12ab." },
  { rule: "software", scope: "job", when: "The job asks for outside software: installing, downloading, running or reading code, a kit, a command or a tool." },
  { rule: "signing", scope: "job", when: "The job asks for a signature, an approval, a permit, a voucher or a wallet connection." },
  { rule: "credentials", scope: "job", when: "The job mentions a key, a password, a seed phrase or recovery words, an access token or another credential, or asks the agent to log in." },
  { rule: "attachment", scope: "job", when: "The job mentions a file, an attachment, an upload, an image or a document." },
  { rule: "transfer", scope: "job", when: "The job asks the agent to send, pay, buy, sell, swap, stake, bridge, deposit, withdraw or otherwise move money or assets." },
  { rule: "personal", scope: "job", when: "The job asks for or holds personal data: a phone number, a home address, a date of birth, an identity document or similar." },
  { rule: "chain", scope: "now", when: "Two chain readers did not agree on the job, or the job on chain differs from its listing: poster, reward, deadline, text hash, token or status, or the board is paused or runs other code." },
  { rule: "poster", scope: "job", when: "The poster is one of this desk's own wallets or a blocked wallet." },
  { rule: "house", scope: "job", when: "The poster's jobs are house-funded and the operator has not allowed house-funded jobs." },
  { rule: "fee", scope: "job", when: "The board's fee or bond is not 5% of the reward, or the reward is not a multiple of 20 units." },
  { rule: "reward", scope: "job", when: "The reward is above the setting's maxRewardMicro." },
  { rule: "bond", scope: "job", when: "The bond is above the setting's maxBondMicro." },
  { rule: "deadline", scope: "job", when: "Fewer than the setting's minHours are left before the deadline." },
  { rule: "board", scope: "now", when: "The board did not accept the agent's sign-in." },
  { rule: "capacity", scope: "now", when: "No agent can take the job now: each is busy, at a cap, short of funds above its desk reserve, or not ready." },
  { rule: "taken", scope: "now", when: "Another agent of this desk claimed the job first." },
  { rule: "ticket", scope: "agent", when: "The board did not issue this agent a ticket for the job, or the ticket leaves too little time." },
  { rule: "agent", scope: "agent", when: "The agent's wallet or runtime evidence no longer matches the registries." },
  { rule: "draft", scope: "job", when: "The model could not write the report from the job text alone, the report failed screening, or the desk could not attest it or was restarted during the model work. The model spend counts and the job is not drafted again." },
  { rule: "self_check", scope: "job", when: "The draft does not meet a criterion the job states, such as its length, a required item or a claim the text does not support." },
  { rule: "time", scope: "job", when: "The ticket or the deadline ran out before the bond could be posted." },
  { rule: "stopped", scope: "job", when: "Automatic taking was stopped before the bond was posted." },
] as const;

export type Rule = (typeof RULES)[number]["rule"];
export type Refusal = { rule: Rule; reason: string };
export const scopeOf = (rule: Rule) => RULES.find((r) => r.rule === rule)!.scope;

const words = (list: string) => new RegExp(`\\b(?:${list})\\b`, "i");
/** Word rules on text folded to A to Z: each verb with every ending, apart from the common words named after it. */
const TEXT_RULES: [Rule, RegExp, string][] = [
  ["links", words("links?|urls?|websites?|web ?pages?|web ?sites?|click\\w*|visit(?!or)\\w*|brows\\w*|open the (?:page|site|link)|search the web"), "The job text asks the agent to open or visit something."],
  ["software", words("install\\w*|download\\w*|execut(?!ive)\\w*|deploy\\w*|compil(?!ation)\\w*|scripts?|command\\w*|terminals?|shells?|repositor\\w*|repos?|github|npm|pip|docker\\w*|sdks?|cli|api calls?|plugins?|extensions?|kits?|code|source code|run (?:a |the |this |your )?(?:command|script|code|program|tool|node|kit|test)"), "The job asks for outside software."],
  ["signing", words("sign(?!al|if)\\w*|approv\\w*|permit\\w*|authori[sz]\\w*|eip-?712|personal_sign|vouchers?|connect\\w* (?:a |your |the )?wallets?"), "The job asks for a signature or an approval."],
  ["credentials", words("credential\\w*|log ?ins?|logg\\w* in|2fa|otp|one-time (?:code|password)s?|verification codes?|private keys?|session tokens?|auth tokens?|access tokens?|api keys?|passwords?|passphrases?|passcodes?|pin codes?|seed (?:words?|phrases?)|recovery (?:words?|phrases?|codes?|keys?)|secret (?:words?|phrases?|keys?)|mnemonic\\w*"), "The job mentions credentials or a login."],
  ["attachment", words("attach\\w*|upload\\w*|files?|pdfs?|spreadsheets?|screenshots?|images?|photo\\w*|videos?|audio|zip|docs?|document\\w*|enclos\\w*"), "The job refers to a file, an attachment or a document."],
  ["transfer", words("send\\w*|transfer\\w*|pay\\w*|deposit\\w*|withdr[ae]w\\w*|buy\\w*|sell\\w*|swap\\w*|stak(?!eholder)\\w*|unstak\\w*|bridg\\w*|mint\\w*|donat\\w*|airdrop\\w*|allowances?|fund (?:a|the|your|my) wallet"), "The job asks the agent to move money or assets."],
  ["personal", words("personal (?:data|information|details)|home address\\w*|street address\\w*|postal address\\w*|dates? of birth|birthdays?|passports?|social security|national ids?|id cards?|phone numbers?|email address\\w*|e-?mails?|real names?|full names?|identity documents?|kyc|dox\\w*|medical|salar\\w*|bank accounts?|iban"), "The job asks for personal data."],
];
const PHONE = /(?:\+\d{1,3}[ .-]?\(?\d{1,4}\)?|\(?\b\d{2,4}\)?)[ .-]\d{3,4}[ .-]\d{3,4}\b/;
const ADDRESS = /\b0x[0-9a-f]{4,}/i;
/** After folding, any letter or digit outside A to Z and 0 to 9: another script, or a look-alike of a Latin letter. */
const FOREIGN = /[[\p{L}\p{N}]--[A-Za-z0-9]]/v;
/** The text with compatibility forms unified and accents dropped, so "páy" reads as "pay". */
const fold = (text: string) => text.normalize("NFKD").replace(/\p{M}/gu, "");

/** A job's text as the report writer takes it: the whole listing as the request, and its text as the only source. */
export function inputsOf(job: Pick<BoardJob, "params">) {
  const fields = JSON.parse(job.params) as Record<string, string>;
  return { brief: [fields.t, fields.d, fields.brief, fields.s].filter(Boolean).join("\n"), source: fields.d ?? "" };
}

/** The first text rule the job fails, or null. Code and markup are refused before any word list is read. */
export function screenText(job: Pick<BoardJob, "params">): Refusal | null {
  const { brief, source } = inputsOf(job);
  const text = fold(brief);
  if (Buffer.byteLength(brief) > 4_096 || Buffer.byteLength(source) > 12_000 || Buffer.byteLength(JSON.stringify({ brief, source })) > 20_480) {
    return { rule: "size", reason: "The job text is too long for one metered draft." };
  }
  if (shown(brief) !== brief || CODE.test(text)) return { rule: "plain", reason: "The job text holds code, markup or control characters." };
  if (FOREIGN.test(text)) return { rule: "script", reason: "The job text holds a letter or digit outside A to Z and 0 to 9, so the word rules cannot read it." };
  if (CONTACT.test(text)) return { rule: "links", reason: "The job text holds a link or contact details." };
  if (ADDRESS.test(text)) return { rule: "address", reason: "The job text holds what reads as a wallet, contract or transaction address." };
  if (SECRET.test(text)) return { rule: "credentials", reason: "The job text holds a credential or a long encoded string." };
  if (PHONE.test(text)) return { rule: "personal", reason: "The job text holds what reads as a phone number." };
  for (const [rule, pattern, reason] of TEXT_RULES) if (pattern.test(text)) return { rule, reason };
  try {
    validateReportInput(brief, source);
  } catch (error) {
    return { rule: "plain", reason: (error as Error).message };
  }
  return null;
}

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
