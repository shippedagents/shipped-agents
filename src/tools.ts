import { encodeFunctionData, erc20Abi, getAddress, isAddress, parseUnits, type Address, type Hash, type LocalAccount, type PublicClient, type WalletClient } from "viem";
import type { PrivateKeyAccount } from "viem/accounts";
import { getDomain } from "tldts";
import { z } from "zod";
import { plural } from "./plural.ts";
import { canonical, type JobsClient } from "@shippedcalls/sdk";
import { cardView, injectCards, type CardDesk } from "./buy.ts";
import { USDG, chainsOf, confirm, on, SendError, shortOfGas, submit, type Chains } from "./chain.ts";
import { spending } from "./gas.ts";
import { assetOf, chainName, chainRegistry, domainOf, specOf } from "./chains.ts";
import type { Config } from "./config.ts";
import { numbered, type Declined, type Offered } from "./exchanges.ts";
import { LISTED, READING_RULES, sendBack, withhold, type Problem } from "./runcheck.ts";
import { outsideRecord, withGuessMark, type RunDelivery } from "./runpart.ts";
import type { Finding, RunPart } from "./runreport.ts";

/** How a report's reading went, as its run part keeps it; null when nothing was held to the record. */
export type ReadingNote = RunPart["check"]["reading"] | null;
import { SHIPPED_API } from "./indexer.ts";
import { DAY, type Authorized, type Ledger } from "./ledger.ts";
import { markOf, type Hirer, type Mark, type Product } from "./marks.ts";
import { guard, type Net } from "./net.ts";
import type { Notebook } from "./notes.ts";
import { chainOfOffer, offerKey, payFetch, resolve, shapeOf, type Offer } from "./payments.ts";
import { blocks, checkPayee, DOLLAR_DECIMALS, format, NATIVE, PAYEE_NOT_ALLOWED, PolicyError, ruleFor, usd, type AssetRule } from "./policy.ts";
import type { Policy } from "./policy.ts";
import { injectSecrets, type Vault } from "./secrets.ts";
import { checkRequests, checkSkillSpend, type LimitedSkill } from "./skills/limits.ts";
import type { Store } from "./store.ts";
import type { CatalogPin } from "./quote.ts";
import type { Refund } from "./refund.ts";
import type { Manifest } from "./subagents/manifest.ts";
import type { Line } from "./transcript.ts";
import { describeDomain, sameDomain, signTyped, TYPED_DATA, type DomainRef } from "./typed-data.ts";
import type { PinnedSigning } from "./pinned/signing.ts";

export interface ActiveSkill {
  name: string;
  builtIn: boolean;
  hosts: readonly string[];
  payees: readonly Address[];
  spend: readonly { chainId: number; asset: Address; perCall: bigint; perJob: bigint; perDay?: bigint | null }[];
  /** Secret names the skill may send, from its manifest. */
  secrets?: readonly string[];
  /** Requests the skill may make in one task; null for no limit. */
  limits?: { requests: number | null };
  /** The catalog product the skill belongs to, which decides the mark of a card bought for one of its hosts. */
  product?: { id: string; owner: Address; version?: number } | null;
  mode?: "full" | "index";
  version?: string;
  hash?: string;
  source?: "catalog" | "upload" | "built-in";
  /** The EIP-712 domains the skill's steps sign typed data under, by name, version and salt. */
  sign?: readonly DomainRef[];
}

export function taskSkill(skill: ActiveSkill, pin: CatalogPin): boolean {
  if (!Number.isSafeInteger(pin.version) || !pin.skillVersion || !/^0x[0-9a-f]{64}$/i.test(pin.hash)) return false;
  return !skill.builtIn && skill.source === "catalog" && skill.mode === "full" &&
    skill.name === pin.id && skill.product?.id === pin.id && skill.product.version === pin.version &&
    skill.version === pin.skillVersion && skill.hash?.toLowerCase() === pin.hash.toLowerCase();
}

export interface Delivery {
  summary: string;
  body: string;
  stuck: string[];
  /** A commissioned run's report as findings: the desk renders the body and the stuck list from the record. */
  run?: RunDelivery;
  /** The worker's clock at handover, stored with a metered run's delivery before it seals the report. */
  activeSeconds?: number;
  /** A hire worked by subagents: where each part's section stands, and the manifest the agent signed over them. */
  parts?: { title: string; summary: number; section: [number, number]; amount?: string }[];
  subagents?: Manifest;
  /** Where the hire's terms bring back the shares of failed parts: what comes back on an acceptance, or null for none. */
  refund?: Refund | null;
}

/** The clock and the model budget of the run the tools work in, all times unix seconds. */
export interface Budget {
  /** When the client needs the work: a job's or a run's deadline, or null when the terms set none. */
  deadline: number | null;
  /** When the runtime ends the run, with whatever has been delivered by then. */
  cutoff: number;
  /** When the runtime tells the model to wrap up. */
  wrapUpAt: number;
  turns: { used: number; limit: number };
  input: { used: number; limit: number };
  output: { used: number; limit: number };
}

/** Interim evidence posted on the task's own Shipped job, kept so a restart knows what was posted. */
export interface Interim {
  list: () => readonly { n: number; call: string; uri: string; hash: Hash; tx: string | null }[];
  add: (call: string, document: string) => { n: number; uri: string; hash: Hash };
  posted: (n: number, tx: Hash) => void;
}

/**
 * A wallet that pays on one chain in place of the agent's own: its payments there are signed by it and read against
 * its balance. A development desk's harness hands one in; nothing else of the agent's changes.
 */
export interface Payer {
  chainId: number;
  account: LocalAccount;
}

export interface ToolContext {
  config: Config;
  /** The home chain's clients. Other chains come from `chains`, or from `reads` when `connect` made it. */
  reads: PublicClient;
  writes: WalletClient;
  account: PrivateKeyAccount;
  agentId: string;
  scope: string;
  /** The part this run works, on a hire worked by subagents: it sees and spends its own payments and cards alone. */
  part?: string;
  hirer: Hirer;
  policy: Policy;
  book: Ledger;
  products: readonly Product[];
  skills: readonly ActiveSkill[];
  /** A one-off research task's signed catalog pins and total API budget, in USDG base units. */
  taskMode?: { pins: readonly CatalogPin[]; apiBudget: bigint };
  signingPins?: readonly { id: string; version: number; hash: string }[];
  /**
   * Hosts of the hirer's own product (a commissioned run's docs). Payments made through their site are commissioned,
   * and so are payments to a catalog product with a host on it.
   */
  ownHosts: readonly string[];
  /**
   * A commissioned run, whose brief is a first paid call: it pays an offer it can pay before it takes a call at no
   * charge, which it takes only when no other offer can be paid. A job or a seat takes a call at no charge first.
   */
  preferPaid?: boolean;
  notes: Notebook;
  jobs: Pick<JobsClient, "get" | "evidence">;
  store: Store;
  seat: string | null;
  /** The guard every outbound request goes through. One per task, so its request budget is the task's. */
  net?: Net;
  /** The task's transcript as earlier runs left it, so a resumed run counts each skill's requests on from there. */
  history?: readonly Line[];
  /** The task's own Shipped job, if it has one. */
  jobId?: string | null;
  interim?: Interim;
  /** Why this run posts no interim evidence on its job: a revision round, whose job keeps step one as its evidence. */
  evidenceClosed?: string;
  budget?: () => Budget;
  /** Whether `deliver` has been called on this task, across restarts. */
  delivered?: () => boolean;
  deliver: (delivery: Delivery, call?: string) => void;
  now?: () => number;
  /** Every chain the agent may pay on. */
  chains?: Chains;
  /** The seat's secrets. Only a seat's tasks read them, by the seat's agent id. */
  vault?: Pick<Vault, "reveal">;
  /** The desk's card buyer; without it there is no buy_card. */
  cards?: CardDesk;
  /**
   * The task's card scrubber, for a task offered no card tools too (a workroom hire): a card the agent holds for the
   * client from another task is scrubbed from what its calls bring back all the same. The card desk's own otherwise.
   */
  scrub?: (value: unknown) => unknown;
  /** Tells the client something about how the task runs, in words the client reads. */
  notice?: (text: string) => void;
  payer?: Payer;
  /**
   * What in a delivery its record does not back, as a commissioned run's report is checked (src/reportcheck.ts). A
   * delivery with any goes back once with the list; the second is taken, with the list kept beside it.
   */
  check?: (delivery: Delivery) => string[];
  /**
   * The last moment a report is still sent back: after it there is no time left for a rewrite and its checks before the
   * cutoff, so a report is taken as it is, with what its record does not back listed beside it, as a second attempt is.
   */
  sendBackUntil?: number;
  /**
   * "run": a commissioned run's report is delivered as findings the desk renders (SA_RUN_REPORT), and `recorded` gives
   * the request numbers its record holds, which every one it cites must be.
   */
  report?: "run";
  recorded?: () => ReadonlySet<number>;
  /**
   * When the run is called to deliver now, and whether the runtime has put it in its final turns for any reason (time,
   * turns or tokens): from either on, a report that does not keep to its form is taken, not refused.
   */
  finalAt?: number;
  final?: () => boolean;
  /**
   * What in a run's report delivered as findings its record does not back (src/runcheck.ts), in place of `check`, and
   * the record as it stands, from which a report taken with problems is completed.
   */
  hold?: (delivery: { summary: string; run: RunDelivery }) => Promise<{ problems: Problem[]; notes?: string[]; reading: ReadingNote }>;
  /** The editing pass on a report the desk has taken, before it is delivered: the report as it goes out. */
  edit?: (delivery: { summary: string; run: RunDelivery }) => Promise<{ summary: string; run: RunDelivery }>;
  lines?: () => readonly Line[];
  /**
   * The one message this task may sign, in a private job a payer named in SA_PINNED_SIGNING commissioned: its tool, in
   * place of sign_typed_data, and its placeholders, which http_request fills on the way to the hosts it names.
   */
  pinned?: PinnedSigning;
}

/** The model's call that runs a tool: its id ties a payment in the ledger to the call that made it. */
export interface Call {
  id: string;
  /** Model allowance the lead still needs for delivery, in nanodollars. */
  deliveryReserve?: number;
}

export interface ToolSpec {
  name: string;
  description: string;
  input: z.ZodObject;
  run: (input: never, call?: Call) => Promise<unknown>;
  /**
   * What the model is told about a call that was started and never finished (the enclave restarted mid-call). It
   * reports what the ledger, the chain or the notebook show; it never runs the call again.
   */
  recover?: (input: never, call: Call) => Promise<unknown>;
  /** What the model reads of a result the transcript keeps whole, ok or failed; the result itself by default. */
  view?: (output: unknown) => unknown;
}

/** A refusal or failure the model can act on: `code` says what kind, the message says what to do next. */
export class ToolError extends Error {
  readonly code: string;
  /** Fields the model gets beside the code and the detail, kept whole where the detail is cut short. */
  readonly data: Record<string, unknown> | undefined;
  constructor(code: string, message: string, data?: Record<string, unknown>) {
    super(message);
    this.code = code;
    this.data = data;
  }
}

const MAX_TEXT = 100_000;
const MAX_INTERIM = 5;

const tool = <S extends z.ZodObject>(spec: { name: string; description: string; input: S; run: (input: z.infer<S>, call?: Call) => Promise<unknown>; recover?: (input: z.infer<S>, call: Call) => Promise<unknown>; view?: (output: unknown) => unknown }): ToolSpec => spec as unknown as ToolSpec;

/** What the model reads of an `http_request` result, ok or not: all of it but the record's own fields. */
export function httpView(output: unknown): unknown {
  if (!output || typeof output !== "object" || Array.isArray(output)) return output;
  const { challenge: _challenge, offers: _offers, sent: _sent, ...seen } = output as Record<string, unknown>;
  return seen;
}

const amount = z.string().regex(/^\d+(\.\d+)?$/, "a decimal amount such as 1.50");
const iso = (unix: number) => new Date(unix * 1000).toISOString();

/** A decimal amount in whole units of an asset with `decimals`, and whether nonzero digits past those were cut off. */
function unitsOf(amount: string, decimals: number): { units: bigint; cut: boolean } {
  const [whole, fraction = ""] = amount.split(".");
  return { units: parseUnits(`${whole}.${fraction.slice(0, decimals) || "0"}`, decimals), cut: /[1-9]/.test(fraction.slice(decimals)) };
}

/**
 * A host's site is its registrable domain, port included. A host with none, such as an address or a public suffix
 * like github.io, is a site of its own, so other tenants of a shared suffix are never the same site.
 */
function siteOf(host: string) {
  const { hostname, port } = new URL(`https://${host}`);
  return `${getDomain(hostname, { allowPrivateDomains: true }) ?? hostname}:${port}`;
}

export const sameSite = (host: string, own: string) => siteOf(host) === siteOf(own);

/**
 * An HTML page without what only a browser uses: scripts, styles, inline SVG and comments. On many sites those are
 * most of the page, and the text and links a reader needs come after them, past the cut.
 */
export const leanHtml = (html: string) => html.replace(/<!--[\s\S]*?-->/g, "").replace(/<(script|style|svg|noscript)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, "");

const TEXTUAL = /^(text\/|application\/(json|xml|javascript|x-www-form-urlencoded|ld\+json|problem\+json|.*\+json|.*\+xml))/i;

/** An error with the same code whose message went through `redact`, so nothing filled in on the way out comes back. */
function scrubbed(error: unknown, redact: (value: unknown) => unknown): ToolError {
  const code = typeof (error as { code?: unknown }).code === "string" ? (error as { code: string }).code : "failed";
  const data = error instanceof ToolError && error.data ? (redact(error.data) as Record<string, unknown>) : undefined;
  return new ToolError(code, String(redact((error as Error).message ?? String(error))), data);
}

const sentence = (text: string) => text.replace(/\.$/, "");

/** Refusals `http_request` returns before it counts a request against a skill's limit. */
const UNCOUNTED = /^(bad_input|unknown_skill|skill_needed|host_not_declared|over_skill_requests|signature_(host|skill|unknown|in_header)|secret_|card_|bad_header|bad_reference|headers_too_large)/;

/**
 * Requests made under each skill so far in a task, from its transcript, so a restart does not hand a skill its whole
 * per-task limit again. A call refused before it was counted is left out.
 */
function requestsMade(lines: readonly Line[], skillFor: (input: { url?: unknown; skill?: unknown }) => string | null): Map<string, number> {
  const refused = new Set(lines.filter((l) => l.type === "tool_result" && l.name === "http_request" && !l.ok && UNCOUNTED.test(String((l.output as { error?: unknown } | null)?.error ?? ""))).map((l) => (l as { id: string }).id));
  const made = new Map<string, number>();
  for (const line of lines) {
    if (line.type !== "tool_call" || line.name !== "http_request" || refused.has(line.id)) continue;
    const skill = skillFor((line.input ?? {}) as { url?: unknown; skill?: unknown });
    if (skill) made.set(skill, (made.get(skill) ?? 0) + 1);
  }
  return made;
}

/** Which of a report's kinds of reason a refused payment's error is. */
function capKind(error: unknown): Declined["kind"] {
  const code = String((error as { code?: unknown }).code ?? "");
  const message = String((error as Error).message ?? "");
  if (code === "over_payment_cap" || code === "over_total_payment_cap") return "call_cap";
  if (code === "over_job_cap" || code === "over_total_job_cap") return "task_cap";
  if (code === "over_day_cap" || code === "over_total_day_cap") return "day_cap";
  // A skill's caps share one code; its message says which.
  if (code === "over_skill_cap") return /left for today/.test(message) ? "day_cap" : /left for this task/.test(message) ? "task_cap" : "call_cap";
  if (code === "payee_not_allowed" || code === "bad_payee" || code === "payee_not_declared") return "payee";
  if (code === "asset_not_allowed" || code === "spend_not_declared") return "token";
  return "terms";
}

/** The kinds of reason a 402 goes unpaid, the run's own first: those say most about why this run did not pay. */
const DECLINED_ORDER: Declined["kind"][] = ["probe", "call_cap", "task_cap", "day_cap", "payee", "token", "scheme", "network", "terms"];

/** What is left of a part of the budget; a count that is not a number leaves nothing, never the whole of it. */
const remaining = ({ used, limit }: { used: number; limit: number }) => (Number.isFinite(used) ? Math.max(0, limit - used) : 0);

const TASK_TOOLS = new Set(["http_request", "wallet_status", "time_left", "shipped_record", "notes_list", "notes_read", "notes_write", "deliver"]);

function taskPolicy(policy: Policy, home: number, budget: bigint): Policy {
  const cap = <T extends { perPayment: bigint; perJob: bigint }>(r: T, max: bigint) => ({
    ...r,
    perPayment: r.perPayment < max ? r.perPayment : max,
    perJob: r.perJob < max ? r.perJob : max,
  });
  // The ledger still needs every asset's decimals to count prior payments against the desk's daily dollar limit.
  const rules = policy.rules.map((r) => r.chainId === home && r.asset === USDG ? cap(r, budget) : r);
  const dollars = policy.dollars && { ...policy.dollars, caps: cap(policy.dollars.caps, budget * 10n ** BigInt(DOLLAR_DECIMALS - 6)) };
  return { ...policy, rules, dollars };
}

export function buildTools(ctx: ToolContext): ToolSpec[] {
  const { config, book, account, taskMode } = ctx;
  const policy = taskMode ? taskPolicy(ctx.policy, config.chainId, taskMode.apiBudget) : ctx.policy;
  if (taskMode) {
    ctx = { ...ctx, ownHosts: [], preferPaid: false, signingPins: [], pinned: undefined, cards: undefined, vault: undefined, seat: null };
  }
  const self = account.address;
  // A report goes back to the model once; a restart that finds it already sent back does not send it again.
  let sentBack = (ctx.history ?? []).some((line) => line.type === "tool_result" && line.name === "deliver" && !line.ok && (line.output as { error?: string } | null)?.error === "report_not_backed");
  /**
   * Takes a delivery: checked as `checked` says, sent back once with what its record does not back while there is time
   * for a rewrite, then recorded.
   */
  const take = async (delivery: Delivery, checked: Delivery, call?: Call) => {
    if (ctx.delivered?.()) throw new ToolError("delivered", "This task is already delivered. Stop now.");
    const unbacked = ctx.check?.(checked) ?? [];
    const late = ctx.sendBackUntil !== undefined && (ctx.now?.() ?? Math.floor(Date.now() / 1000)) > ctx.sendBackUntil;
    if (unbacked.length && !sentBack && !late) {
      sentBack = true;
      throw new ToolError("report_not_backed", `The report was not accepted: ${plural(unbacked.length, "thing")} in it the record does not back, or that does not belong in a report to the product's team, listed under problems. Fix each one or leave it out, and call deliver again. A report comes back only once.`, { problems: unbacked });
    }
    ctx.deliver(delivery, call?.id);
    if (!unbacked.length) return { delivered: true, next: "Stop now." };
    ctx.notice?.(`The report was delivered with ${plural(unbacked.length, "statement")} its record does not back. The run's record lists them.`);
    return { delivered: true, unbacked, next: "Stop now." };
  };
  /**
   * Takes a run's report delivered as findings: held to its record, sent back once with what fails while there is time
   * for a rewrite, then taken with what still fails left out of the team's text and kept whole beside it.
   */
  const takeRun = async (delivery: { summary: string; run: RunDelivery }, call?: Call) => {
    if (ctx.delivered?.()) throw new ToolError("delivered", "This task is already delivered. Stop now.");
    const held = (await ctx.hold?.(delivery)) ?? { problems: [], reading: null };
    const { problems } = held;
    const checks = { code: problems.some((p) => !READING_RULES.has(p.rule)) ? "found" : "passed", reading: held.reading };
    // Sent back only while a rewrite still fits: never in the run's final turns, nor past the time the send-back takes.
    const late = ctx.final?.() === true || (ctx.sendBackUntil !== undefined && (ctx.now?.() ?? Math.floor(Date.now() / 1000)) > ctx.sendBackUntil);
    if (problems.length && !sentBack && !late) {
      sentBack = true;
      throw new ToolError("report_not_backed", sendBack(problems), { problems: problems.slice(0, LISTED).map((p) => ({ part: p.part, problem: p.text })) });
    }
    // What a reading only records, the client is told with the rest.
    const told = held.notes?.length ? { ...delivery, run: { ...delivery.run, dropped: [...(delivery.run.dropped ?? []), ...held.notes] } } : delivery;
    const none = { sentences: 0, from: 0, whole: 0 };
    const taken = problems.length ? withhold(told, problems, ctx.lines?.() ?? ctx.history ?? []) : { ...told, leftOut: none };
    const out = ctx.edit ? await ctx.edit({ summary: taken.summary, run: taken.run }) : taken;
    ctx.deliver({ summary: out.summary, body: "", stuck: [], run: out.run }, call?.id);
    if (!problems.length) return { delivered: true, checks, next: "Stop now." };
    const { sentences, from, whole } = taken.leftOut;
    const parts = [sentences ? `${plural(sentences, "sentence")} from ${plural(from, "finding")}` : null, whole ? `${plural(whole, "whole finding")}` : null].filter(Boolean);
    const notice = [parts.length ? `The desk left out ${parts.join(" and ")}; each is listed with its reason.` : null, taken.run.summaryFromRecord && !delivery.run.summaryFromRecord ? "It wrote the summary from the record instead." : null].filter(Boolean).join(" ");
    if (notice) ctx.notice?.(`The report was delivered. ${notice}`);
    return { delivered: true, unbacked: problems.map((p) => `${p.part}: ${p.text}`), checks, next: "Stop now." };
  };
  /** The wallet a payment on a chain comes from: the agent's own, or the payer handed in for that chain. */
  const walletOn = (chainId: number): LocalAccount => (ctx.payer?.chainId === chainId ? ctx.payer.account : account);
  const net = ctx.net ?? guard();
  const now = ctx.now ?? (() => Math.floor(Date.now() / 1000));
  const taskId = ctx.scope.replace(/^task:/, "");
  const home = config.chainId;
  const registry = (ctx.chains ?? chainsOf(ctx.reads))?.registry ?? chainRegistry();
  const who = { agentId: ctx.agentId, scope: ctx.scope, client: ctx.hirer.client, part: ctx.part };
  // Every card the agent holds for this client, whichever call opened it, is scrubbed from what any call brings back.
  const cardScrub = ctx.scrub ?? ctx.cards?.scrubber(who) ?? ((value: unknown) => value);

  const writers = new Map<number, WalletClient | null>();
  /** The clients of a chain, or null when it is not connected. */
  function clients(chainId: number): { reads: PublicClient; writes: WalletClient | null } | null {
    if (chainId === home) return { reads: ctx.reads, writes: ctx.writes };
    const found = on(ctx.chains ?? ctx.reads, chainId);
    if (!found) return null;
    if (!writers.has(chainId)) writers.set(chainId, found.writer?.(account) ?? null);
    return { reads: found.reads, writes: writers.get(chainId)! };
  }
  const readsFor = (chainId: number) => clients(chainId)?.reads ?? null;
  const nameOf = (chainId: number) => chainName(registry, chainId);
  const slugOf = (chainId: number) => specOf(registry, chainId)?.slug ?? `chain-${chainId}`;
  const symbolOf = (rule: AssetRule) => (rule.asset === NATIVE ? "ETH" : rule.symbol);

  const available = taskMode ? policy.rules.filter((r) => taskMode.apiBudget > 0n && r.chainId === home && r.asset === USDG && r.decimals === 6) : policy.rules;
  const connected = [...new Set([home, ...available.map((r) => r.chainId)])].filter((id) => clients(id) !== null);
  const payable = available.filter((r) => connected.includes(r.chainId));
  // A chain where agents hold no gas is paid on by signed authorizations only, and so is the chain a payer pays on.
  const transferable = taskMode ? [] : payable.filter((r) => specOf(registry, r.chainId)?.gas !== false && clients(r.chainId)?.writes && r.chainId !== ctx.payer?.chainId);
  const transferChains = [...new Set(transferable.map((r) => r.chainId))];
  const symbolsOn = (chainId: number) => transferable.filter((r) => r.chainId === chainId).map(symbolOf);
  const payNetworks = [...new Set(payable.filter((r) => r.asset !== NATIVE).map((r) => `eip155:${r.chainId}` as const))];

  const skillOf = (name: string | undefined) => {
    if (!name) return null;
    const skill = ctx.skills.find((s) => s.name === name);
    if (!skill) throw new PolicyError("unknown_skill", `No active skill is called ${name}. Active skills: ${ctx.skills.map((s) => s.name).join(", ") || "none"}.`);
    return skill;
  };
  const declaring = (host: string) => ctx.skills.filter((s) => s.hosts.includes(host));
  // The skill a pinned message names, loaded in full from the image or at the catalog version the job's terms pin.
  const sender = ctx.pinned?.skill;
  const pinnedSkill = sender && ctx.skills.find((s) => {
    if (s.mode !== "full" || s.hash?.toLowerCase() !== sender.hash || !s.hosts.some((h) => sender.hosts.includes(h))) return false;
    if (s.builtIn) return s.source === "built-in";
    return s.source === "catalog" && (ctx.signingPins ?? []).some((p) => p.id === s.product?.id && p.version === s.product.version && p.hash.toLowerCase() === sender.hash);
  });
  const ownSite = (host: string) => ctx.ownHosts.some((own) => sameSite(host, own));
  // A run's terms say the client owns the product its docs are for, so a catalog product on that site is the client's.
  const hirer: Hirer = { client: ctx.hirer.client, own: [...ctx.hirer.own, ...ctx.skills.flatMap((s) => (s.product && s.hosts.some(ownSite) ? [s.product.owner] : []))] };
  const limited = (skill: ActiveSkill): LimitedSkill => ({ name: skill.name, builtIn: skill.builtIn, payees: skill.payees, spend: skill.spend.map((s) => ({ ...s, perDay: s.perDay ?? null })), limits: skill.limits });

  /** What a skill spent in one asset: on this task, and over the last day on any of the agent's work. Cards are not its spend. */
  function skillSpent(skill: ActiveSkill, chainId: number, asset: Address) {
    const since = now() - DAY;
    let job = 0n;
    let day = 0n;
    for (const p of book.payments((e) => e.skill === skill.name && !e.card && e.chainId === chainId && getAddress(e.asset) === getAddress(asset))) {
      if (p.status === "failed") continue;
      if (p.scope === ctx.scope) job += BigInt(p.amount);
      if (p.at > since) day += BigInt(p.amount);
    }
    return { job, day };
  }

  interface Payment {
    chainId: number;
    to: Address;
    asset: Address;
    value: bigint;
    skill: ActiveSkill | null;
    named?: string;
    purpose: string;
    viaOwnHost: boolean;
    call: string | null;
    /** A call at no charge a 402 offered: only an x402 call pays one. */
    zero?: boolean;
  }

  /** The skill's limits, then the policy, in the ledger's single step. With `dry`, the same checks and no record. */
  function authorize(p: Payment, dry = false): Authorized | null {
    if (taskMode) {
      const pin = taskMode.pins.find((pin) => pin.id === p.named);
      if (!pin || !p.skill || !taskSkill(p.skill, pin)) throw new PolicyError("skill_needed", "A task can pay only through a catalog skill named explicitly in the call and pinned in its quote.");
      if (!payable.some((r) => r.chainId === p.chainId && r.asset === p.asset)) throw new PolicyError("asset_not_allowed", "This task has no budget for that asset or chain.");
    }
    const from = walletOn(p.chainId).address;
    checkPayee(policy, { chainId: p.chainId, asset: p.asset, amount: p.value, to: p.to }, from);
    checkSkillSpend(p.skill ? limited(p.skill) : null, { chainId: p.chainId, asset: p.asset, to: p.to, amount: p.value }, p.skill ? skillSpent(p.skill, p.chainId, p.asset) : { job: 0n, day: 0n });
    const marked = markOf(p.to, hirer, ctx.products);
    const auth = { kind: "payment" as const, agentId: ctx.agentId, scope: ctx.scope, client: ctx.hirer.client, mark: p.viaOwnHost ? ("commissioned" as const) : marked.mark, product: marked.product?.id ?? null, skill: p.skill?.name ?? null, purpose: p.purpose, chainId: p.chainId, asset: p.asset, amount: p.value, to: p.to, call: p.call, ...(p.zero ? { zero: true } : {}) };
    if (dry) {
      book.preview(policy, from, auth);
      return null;
    }
    return book.authorize(policy, from, auth);
  }

  const allowedHost = (host: string) => declaring(host).length > 0 || ownSite(host);

  const pinned = (chainId: number, asset: Address) => {
    if (taskMode && !payable.some((r) => r.chainId === chainId && r.asset === asset)) return null;
    const rule = ruleFor(policy, chainId, asset);
    const domain = rule && rule.asset !== NATIVE ? domainOf(registry, chainId, asset) : null;
    return domain ? { ...domain, symbol: rule!.symbol } : null;
  };

  type Paying = Omit<Payment, "chainId" | "to" | "asset" | "value" | "zero"> & { maxPay: string | null };
  // An offer of zero reaches here only once shapeOf passed it: exact, EIP-3009, in a pinned token under its own domain.
  const paymentOf = (offer: Offer, opts: Paying): Payment => ({ ...opts, chainId: chainOfOffer(offer)!, to: getAddress(offer.payTo), asset: getAddress(offer.asset), value: BigInt(offer.amount), zero: BigInt(offer.amount) === 0n });

  /**
   * Hosts that answered a call at no charge with another 402. Their offers of zero are refused for the rest of the run,
   * so the next call takes a paid offer beside one, rather than signing another zero for the same refusal.
   */
  const freeRefused = new Set<string>();

  /** Why an offer cannot be paid now, and what kind of reason that is: its shape, the chain, maxPay, the skill's limits and the caps. */
  const declineOf = (opts: Paying, host: string | null = null) => (offer: Offer): { kind: Declined["kind"]; why: string; freeRefused?: boolean } | null => {
    const shape = shapeOf(offer, pinned, { zero: true });
    if (shape) return shape;
    if (offer.amount === "0" && host !== null && freeRefused.has(host)) return { kind: "terms", why: "it is a call at no charge, and this host answered one with 402 already", freeRefused: true };
    const p = paymentOf(offer, opts);
    if (!readsFor(p.chainId)) return { kind: "network", why: `the runtime has no connection to ${nameOf(p.chainId)}` };
    const rule = ruleFor(policy, p.chainId, p.asset)!;
    if (opts.maxPay !== null) {
      // Offers are in whole units, so one is within the cap exactly when it is within the cap cut to whole units.
      const cap = unitsOf(opts.maxPay, rule.decimals).units;
      if (cap === 0n) return { kind: "probe", why: `it asks for ${format(p.value, rule)}, and a maxPay of ${format(cap, rule)} signs nothing` };
      if (p.value > cap) return { kind: "probe", why: `it asks for ${format(p.value, rule)}, more than the ${format(cap, rule)} maxPay you set` };
    }
    try {
      authorize(p, true);
    } catch (error) {
      return { kind: capKind(error), why: sentence((error as Error).message) };
    }
    return null;
  };
  const refusalFor = (opts: Paying, host: string | null = null) => (offer: Offer): string | null => declineOf(opts, host)(offer)?.why ?? null;

  /**
   * Offers the wallet holds enough for come first, then the cheapest in dollars (whole tokens for anything else), then
   * the home chain: a seller listing Base first is still paid on Robinhood Chain when that is where the float is. What
   * the wallet holds against each offer it cannot cover goes into `short`.
   */
  async function rank(offers: Offer[], short: Map<string, bigint>): Promise<Offer[]> {
    const scored = await Promise.all(
      offers.map(async (o) => {
        const chainId = chainOfOffer(o)!;
        const rule = ruleFor(policy, chainId, getAddress(o.asset))!;
        const value = BigInt(o.amount);
        const reads = readsFor(chainId);
        const balance = reads ? await reads.readContract({ address: rule.asset, abi: erc20Abi, functionName: "balanceOf", args: [walletOn(chainId).address] }).catch(() => null) : null;
        if (balance !== null && balance < value) short.set(offerKey(o), balance);
        // For a run, a call at no charge comes after any offer the wallet holds enough for, or may: before none it cannot.
        const covered = ctx.preferPaid && value === 0n ? 1.5 : balance === null ? 1 : balance >= value ? 0 : 2;
        return { o, covered, price: value * 10n ** BigInt(36 - rule.decimals), home: chainId === home ? 0 : 1 };
      }),
    );
    return scored.sort((a, b) => a.covered - b.covered || (a.price < b.price ? -1 : a.price > b.price ? 1 : 0) || a.home - b.home).map((s) => s.o);
  }

  const describe = (offer: Offer) => {
    const chainId = chainOfOffer(offer);
    const rule = chainId !== null && isAddress(offer.asset) ? ruleFor(policy, chainId, getAddress(offer.asset)) : undefined;
    const value = /^\d+$/.test(String(offer.amount)) ? BigInt(offer.amount) : null;
    return rule && value !== null ? `${format(value, rule)} on ${nameOf(chainId!)}` : `${String(offer.amount)} of ${String(offer.asset)} on ${String(offer.network)}`;
  };

  /** An offer as the record keeps it: the seller's terms, with the amount in the token's own unit where the desk knows the token. */
  const offered = (offer: Offer): Offered => {
    const chainId = chainOfOffer(offer);
    const asset = String(offer.asset);
    const units = String(offer.amount);
    const token = chainId !== null && isAddress(asset) ? (ruleFor(policy, chainId, getAddress(asset)) ?? assetOf(registry, chainId, getAddress(asset))) : undefined;
    return {
      amount: token && /^\d+$/.test(units) ? format(BigInt(units), token) : null,
      units,
      asset,
      network: String(offer.network),
      chain: chainId !== null && specOf(registry, chainId) ? nameOf(chainId) : null,
      payTo: blocks(policy, String(offer.payTo)) ? null : String(offer.payTo),
      scheme: String(offer.scheme),
      maxTimeoutSeconds: typeof offer.maxTimeoutSeconds === "number" ? offer.maxTimeoutSeconds : null,
    };
  };

  /**
   * One request, paying at most once over x402 if the server asks. Every payment goes through the ledger first. Offers
   * the wallet can cover rank first, so when the one chosen is one it cannot, none can be paid now: the call waits for
   * funds as a transfer does, with nothing recorded or signed.
   */
  async function paidFetch(url: URL, init: RequestInit, opts: Paying) {
    const short = new Map<string, bigint>();
    let waiting = null as ToolError | null;
    let wanting: Declined | null = null;
    const bought = await payFetch(url, init, {
      account,
      accountOn: walletOn,
      book,
      net,
      networks: payNetworks,
      reads: readsFor,
      domainOf: (chainId, asset) => domainOf(registry, chainId, asset),
      refusal: refusalFor(opts, url.host),
      rank: (offers) => rank(offers, short),
      authorize: (offer) => {
        const held = short.get(offerKey(offer));
        if (held === undefined) return authorize(paymentOf(offer, opts))!;
        const rule = ruleFor(policy, chainOfOffer(offer)!, getAddress(offer.asset))!;
        waiting = waitingForFunds(format(BigInt(offer.amount), rule), format(held, rule));
        wanting = { kind: "funds", amount: format(BigInt(offer.amount), rule), chain: nameOf(chainOfOffer(offer)!), held: format(held, rule) };
        throw waiting;
      },
      describe,
      now,
    });
    if (bought.entry && BigInt(bought.entry.amount) === 0n && bought.res?.status === 402) freeRefused.add(url.host);
    // What the 402 asked, as the seller wrote it, so a report can set it beside the docs whether or not it was paid.
    // A blocked payee is never named back, and a 402 that offered one is not shown: its body may name it.
    const hidden = bought.offers.some((o) => blocks(policy, String(o.payTo)));
    const asked = bought.offers.map((o) => `${describe(o)} to ${blocks(policy, String(o.payTo)) ? "a payee that is not allowed" : o.payTo} (scheme ${o.scheme}, network ${o.network}, asset ${o.asset}, authorization valid up to ${o.maxTimeoutSeconds} s)`);
    const terms = asked.length ? { asked, offers: bought.offers.map(offered) } : {};
    const answer = hidden ? null : (bought.answer ?? null);
    // A payment waiting for funds still came back a 402: what it asked and what it said go with the wait.
    if (waiting) throw new ToolError(waiting.code, waiting.message, { ...terms, declined: wanting, ...(answer ? { answer: await answerOf(answer) } : {}) });
    if (!bought.entry) {
      // Nothing paid: the seller's 402 is the answer, read like any other, beside why it was not paid.
      const declined = declinedOf(bought, opts, url.host);
      const res = bought.res ?? answer;
      if (!res) return { status: 402, contentType: null, body: null, truncated: false, paid: null, refused: bought.refused, ...terms, ...(declined ? { declined } : {}) };
      return { ...(await answerOf(res)), paid: null, refused: bought.refused, ...terms, ...(declined ? { declined } : {}) };
    }
    const rule = ruleFor(policy, bought.entry.chainId, bought.entry.asset)!;
    const status = book.status(bought.entry.seq);
    const paid = { amount: format(BigInt(bought.entry.amount), rule), chain: nameOf(bought.entry.chainId), to: bought.entry.to, mark: bought.entry.mark, status: status.status, tx: status.tx, detail: bought.detail, scheme: bought.taken?.scheme ?? null, asset: bought.entry.asset, units: String(bought.entry.amount), reason: bought.reason };
    // The 402 the payment answered, as the product sent it, so what a report says of it can be checked.
    const challenge = answer ? { required: bought.required ?? null, ...(await answerOf(answer)) } : null;
    const unpaid = ctx.preferPaid && BigInt(bought.entry.amount) === 0n ? paidPassedOver(bought, opts, url.host, short) : null;
    return { ...(await answerOf(bought.res!)), paid, refused: bought.refused, ...terms, ...(challenge ? { challenge } : {}), ...(unpaid ? { declined: unpaid } : {}) };
  }

  /**
   * Why a run that took a call at no charge did not pay an offer: what its wallet held, or why the rules refused it.
   * A run takes the call at no charge only then, so this is said beside it. Null when the 402 made no paid offer.
   */
  function paidPassedOver(bought: Awaited<ReturnType<typeof payFetch>>, opts: Paying, host: string, short: Map<string, bigint>): Declined | null {
    const paid = bought.offers.filter((o) => /^[1-9]\d*$/.test(String(o.amount)));
    const judged = paid.map((o) => ({ o, why: declineOf(opts, host)(o) }));
    const held = judged.find((j) => j.why === null && short.has(offerKey(j.o)));
    if (held) {
      const rule = ruleFor(policy, chainOfOffer(held.o)!, getAddress(held.o.asset))!;
      return { kind: "funds", amount: format(BigInt(held.o.amount), rule), chain: nameOf(chainOfOffer(held.o)!), held: format(short.get(offerKey(held.o))!, rule) };
    }
    const first = DECLINED_ORDER.map((kind) => judged.find((j) => j.why?.kind === kind)).find(Boolean);
    return first ? { kind: first.why!.kind, ...offerAmount(first.o) } : null;
  }

  /** Why a 402 went unpaid when the wallet could have paid it: the key's refusal, or the reason that says most of the offers'. */
  function declinedOf(bought: Awaited<ReturnType<typeof payFetch>>, opts: Paying, host: string): Declined | null {
    const judged = bought.offers.map((o) => ({ o, why: declineOf(opts, host)(o) }));
    const of = (o: Offer, kind: Declined["kind"]): Declined => ({ kind, ...offerAmount(o) });
    if (bought.unsigned) {
      const tried = judged.find((j) => j.why === null);
      return tried ? of(tried.o, "signer") : null;
    }
    if (!judged.length || judged.some((j) => j.why === null)) return null;
    const first = DECLINED_ORDER.map((kind) => judged.find((j) => j.why!.kind === kind)).find(Boolean)!;
    return { ...of(first.o, first.why!.kind), ...(first.why!.freeRefused ? { freeRefused: true } : {}) };
  }

  const offerAmount = (o: Offer) => {
    const { amount, chain } = offered(o);
    return { amount, chain };
  };

  /** A response as the model reads it: text in full up to the cut, an HTML page lean, anything else by its size. */
  async function answerOf(res: Response) {
    const type = res.headers.get("content-type");
    const bytes = new Uint8Array(await res.arrayBuffer());
    const textual = !type || TEXTUAL.test(type);
    const decoded = textual ? new TextDecoder().decode(bytes) : null;
    const text = decoded !== null && type && /html/i.test(type) ? leanHtml(decoded) : decoded;
    const truncated = net.truncated(res) || (text !== null && text.length > MAX_TEXT);
    return {
      status: res.status,
      location: res.headers.get("location"),
      contentType: type,
      body: text === null ? null : text.slice(0, MAX_TEXT),
      ...(text === null ? { note: `${net.truncated(res) ? "At least " : ""}${bytes.length} bytes of ${type}, not shown.` } : text !== decoded ? { note: "The page's scripts, styles, inline images and comments were left out." } : {}),
      truncated,
      // How long the answer is, as served, when only its first part is kept: a fact about the answer a report can state.
      ...(truncated && decoded !== null ? { length: { characters: decoded.length, whole: !net.truncated(res) } } : {}),
    };
  }

  /** An amount as the model reads it: in the asset's own unit when a rule names it, in dollars for a card. */
  const amountOf = (entry: Authorized) => {
    const rule = ruleFor(policy, entry.chainId, entry.asset);
    if (rule) return format(BigInt(entry.amount), rule);
    if (entry.card) return usd(BigInt(entry.amount) * 10n ** BigInt(18 - entry.card.decimals));
    return `${entry.amount} units of ${entry.asset} on ${nameOf(entry.chainId)}`;
  };

  /** What became of an interrupted call's payment, from the ledger and the payment's own chain. */
  async function paymentAfterRestart(call: Call) {
    const entry = book.byCall(call.id, ctx.scope);
    if (!entry) return { interrupted: true, paid: null, note: "This call was cut off by a restart before any payment was authorized, and it was not repeated. The request may or may not have reached the server; repeat it only if repeating is harmless." };
    const reads = readsFor(entry.chainId);
    const known = book.status(entry.seq);
    const outcome = reads ? await resolve(reads, book, entry, walletOn(entry.chainId).address) : { status: known.status, tx: known.tx, detail: `${nameOf(entry.chainId)} is not connected now, so the payment stays open and counts against the caps.` };
    return { interrupted: true, paid: { amount: amountOf(entry), chain: nameOf(entry.chainId), to: entry.to, status: outcome.status, tx: outcome.tx, detail: outcome.detail }, note: "This call was cut off by a restart and was not repeated. Its response is lost." };
  }

  /**
   * The mark of a card follows its merchant: the hirer's own product is commissioned, anything else earned. A card
   * pays its merchant, so a merchant whose skill, product or own site names a payee the policy refuses gets none.
   */
  function merchantMark(host: string): { mark: Mark; product: string | null } {
    const skills = declaring(host);
    const product = skills.find((s) => s.product)?.product ?? null;
    const known = product ? ctx.products.find((p) => p.id === product.id) : undefined;
    const owner = known?.owner ?? product?.owner ?? null;
    const own = new Set([hirer.client, ...hirer.own].map((a) => getAddress(a)));
    const onSite = ownSite(host);
    const payees = [...skills.flatMap((s) => s.payees), ...(known?.payees ?? []), ...(owner ? [owner] : []), ...(onSite ? own : [])];
    if (payees.some((a) => blocks(policy, a))) throw new PolicyError("payee_not_allowed", `${PAYEE_NOT_ALLOWED} Nothing was paid.`);
    if (onSite || (owner && own.has(getAddress(owner)))) return { mark: "commissioned", product: product?.id ?? null };
    return { mark: "earned", product: product?.id ?? null };
  }

  const made = requestsMade(ctx.history ?? [], ({ url, skill }) => {
    if (typeof skill === "string" && skill) return skill;
    const found = typeof url === "string" && URL.canParse(url) ? declaring(new URL(url).host) : [];
    return found.length === 1 ? found[0]!.name : null;
  });
  // Requests that reached the product so far, as a run's report numbers them; a restart counts on from the transcript.
  let requests = (ctx.history ?? []).filter((l) => l.type === "tool_result" && l.name === "http_request" && numbered(l.ok, l.output)).length;
  const lookup = (skill: string, name: string) => (ctx.seat && ctx.vault ? ctx.vault.reveal(ctx.seat, skill, name) : null);
  const defaultChain = transferChains.includes(home) ? home : transferChains[0];
  const transferSymbols = [...new Set(transferable.map(symbolOf))];

  const tools: ToolSpec[] = [];
  if (defaultChain !== undefined) {
    tools.push(
      tool({
        name: "pay_transfer",
        description: `Send money from your wallet to an address, as an on-chain transfer: ${transferChains.map((id) => `${symbolsOn(id).join(" or ")} on ${nameOf(id)} (chain: ${slugOf(id)})`).join("; ")}. Use it only when the brief or an active skill tells you to pay an address directly; to pay for an API that answers 402, use http_request instead. Name the skill the payment is made under, if any, and say what it is for. The runtime enforces the caps, labels the payment and waits for it to be mined. Check wallet_status first when you are close to a cap.`,
        input: z.object({
          to: z.string().describe("The payee's address, 0x and 40 hex characters"),
          amount: amount.describe("Decimal amount in the asset, e.g. 1.50"),
          asset: z.enum(transferSymbols as [string, ...string[]]),
          chain: z.enum(transferChains.map(slugOf) as [string, ...string[]]).optional().describe(`The chain to pay on; ${slugOf(defaultChain)} when left out`),
          purpose: z.string().min(3).max(200).describe("What the payment buys, as the client will read it"),
          skill: z.string().optional().describe("The active skill this payment is made under, if any"),
        }),
        run: async (input, call) => {
          if (!isAddress(input.to, { strict: false })) throw new PolicyError("bad_payee", "That is not an address: use 0x and 40 hex characters.");
          const chainId = input.chain ? transferChains.find((id) => slugOf(id) === input.chain)! : defaultChain;
          const rule = transferable.find((r) => r.chainId === chainId && symbolOf(r) === input.asset);
          if (!rule) throw new PolicyError("asset_not_allowed", `${input.asset} is not sent on ${nameOf(chainId)}. There you can send ${symbolsOn(chainId).join(" or ")}.`);
          const c = clients(chainId)!;
          const to = getAddress(input.to);
          const { units: value, cut } = unitsOf(input.amount, rule.decimals);
          if (cut) throw new PolicyError("bad_amount", `${input.asset} has ${rule.decimals} decimals, and ${input.amount} has more. Nothing was paid.`);
          const payment = { chainId, to, asset: rule.asset, value, skill: skillOf(input.skill), purpose: input.purpose, viaOwnHost: false, call: call?.id ?? null };
          authorize(payment, true);
          const held = rule.asset === NATIVE ? await c.reads.getBalance({ address: self }) : await c.reads.readContract({ address: rule.asset, abi: erc20Abi, functionName: "balanceOf", args: [self] });
          if (held < value) throw waitingForFunds(format(value, rule), format(held, rule));
          const entry = authorize(payment)!;
          const tx = rule.asset === NATIVE ? { to, value } : { to: rule.asset, data: encodeFunctionData({ abi: erc20Abi, functionName: "transfer", args: [to, value] }) };
          const onSigned = (signed: Hash, nonce: number) => book.sent(entry.seq, { tx: signed, nonce });
          try {
            const receipt = await spending({ purpose: "payment", taskId, agentId: ctx.agentId }, async () => confirm(c.reads, await submit(c.writes!, account, tx, onSigned), { onSigned }));
            book.settle(entry.seq, receipt.transactionHash);
            return { paid: format(value, rule), chain: nameOf(chainId), to, tx: receipt.transactionHash, mark: entry.mark };
          } catch (error) {
            return failedTransfer(entry, rule, error);
          }
        },
        recover: async (_input, call) => paymentAfterRestart(call),
      }),
    );
  }

  tools.push(
    tool({
      name: "http_request",
      description: taskMode ? "Call an HTTPS API on a host an active skill declares. Only a catalog skill pinned in this task can pay over x402. Set skill explicitly for paid calls. Only USDG on the home chain is available, within the task's API budget. Set maxPay to cap this request. Redirects are not followed." : "Call an HTTPS API on a host an active skill declares (on a commissioned run, also the product's own site). If the server answers 402, the request is paid over x402 once, within your caps and the skill's limits, in the offer your wallet can cover at the lowest price on any chain you pay on; set maxPay to refuse anything dearer. Redirects are not followed: you get the status and the location. Bodies over 100,000 characters are cut off (truncated: true). Never write a key, password or card number yourself. Put {{secret:NAME}} in a header value and set skill to the skill that lists NAME; put {{card:ID:FIELD}} in a header value or the body of a request to the card's own merchant host. The runtime fills them in on the way out and removes them from anything that comes back. Other cookie and authorization headers are dropped.",
      input: z.object({
        url: z.url({ protocol: /^https$/ }).describe("The full https URL"),
        method: z.enum(["GET", "POST", "PUT", "PATCH", "DELETE"]).default("GET"),
        headers: z.record(z.string(), z.string()).optional(),
        body: z.string().max(100_000).optional().describe("The request body, as text; set content-type in headers"),
        purpose: z.string().min(3).max(200).describe("Why this call is needed; it labels any payment"),
        skill: z.string().optional().describe(taskMode ? "The catalog skill pinned for this task. Required for any payment." : "The active skill this call is made under; its payees, limits and secrets apply. Needed only when several active skills declare the host: otherwise the one that declares it applies"),
        maxPay: amount.optional().describe("The most this call may pay, in the asset of the payment: USDG and USDC are dollars, e.g. 0.25"),
      }),
      run: async (input, call) => {
        const url = new URL(input.url);
        const viaOwnHost = ownSite(url.host);
        const found = declaring(url.host);
        if (!input.skill && found.length > 1) throw new PolicyError("skill_needed", `Several active skills declare ${url.host} (${found.map((s) => s.name).join(", ")}). Set skill to the one this call is made under.`);
        // A request to a skill's host is made under that skill, named or not, so its payees and limits always hold.
        const skill = skillOf(input.skill) ?? found[0] ?? null;
        const declared = skill?.hosts.includes(url.host) || viaOwnHost;
        if (!declared) throw new PolicyError("host_not_declared", `${url.host} is not declared by any active skill. Call only the hosts your skills list${ctx.ownHosts.length ? ` or the product's own site (${ctx.ownHosts.join(", ")})` : ""}; for other public pages use web search or fetch, if available, or report this as a place you got stuck.`);
        const signed = ctx.pinned ? await ctx.pinned.fill(url.host, input.headers ?? {}, input.body ?? null, skill && skill === pinnedSkill ? skill.hash : undefined) : null;
        const cards = injectCards({ url: url.href, headers: input.headers ?? {}, body: signed ? signed.body : (input.body ?? null) }, (id) => ctx.cards?.open(id, who) ?? null);
        const secrets = injectSecrets({ url: url.href, headers: cards.headers, body: cards.body }, skill ? { name: skill.name, hosts: skill.hosts, secrets: skill.secrets ?? [] } : null, lookup);
        const redact = (value: unknown) => {
          const scrubbed = cardScrub(secrets.redact(value));
          return signed ? signed.redact(scrubbed) : scrubbed;
        };
        if (skill) {
          checkRequests(limited(skill), made.get(skill.name) ?? 0);
          made.set(skill.name, (made.get(skill.name) ?? 0) + 1);
        }
        for (const id of cards.used) ctx.cards?.used(id);
        const headers = Object.fromEntries(Object.entries(secrets.headers).filter(([name]) => !/^x-forwarded-/i.test(name)));
        // The headers that left, each with the value the agent wrote: its {{secret:…}} and {{card:…}} references, never
        // what filled them. A value a redactor would have to find again is never written down.
        const wrote = new Map(Object.entries(input.headers ?? {}).map(([name, value]) => [name.toLowerCase(), value]));
        const sent = { headers: Object.fromEntries(Object.keys(headers).map((name) => [name, wrote.get(name) ?? ""])) };
        let answered: Record<string, unknown>;
        try {
          answered = redact(await paidFetch(url, { method: input.method, headers, body: cards.body ?? undefined }, { skill, named: input.skill, purpose: input.purpose, maxPay: input.maxPay ?? null, viaOwnHost, call: call?.id ?? null })) as Record<string, unknown>;
        } catch (error) {
          const failed = scrubbed(error, redact);
          if (!numbered(false, { error: failed.code, detail: failed.message })) throw failed;
          throw new ToolError(failed.code, failed.message, { ...failed.data, request: ++requests, sent });
        }
        return { request: ++requests, ...answered, sent };
      },
      // A call a restart cut off after it paid reached the product: its 402 came back. It is numbered like any other.
      recover: async (_input, call) => {
        const after = await paymentAfterRestart(call);
        return after.paid ? { request: ++requests, ...after } : after;
      },
      // The record keeps the 402 a payment answered, every offer and the headers sent; the model reads the answer it
      // paid for, the payment and the request's number.
      view: httpView,
    }),
    tool({
      name: "wallet_status",
      description: "Your wallet's balances on every chain you pay on and what is left under each cap: per payment, for this task and over the last 24 hours (with when more frees up), for each asset and for all stablecoins together; on a seat, what the seat may still pay this month; the limits left on each active skill; your cards and their balances; and payments still waiting for an outcome. Call it before a payment that may be close to a cap, and after an unclear payment result.",
      input: z.object({}),
      run: async () => {
        const chains = await Promise.all(
          connected.map(async (chainId) => {
            const reads = readsFor(chainId)!;
            const holder = walletOn(chainId).address;
            const gas = await reads.getBalance({ address: holder }).catch(() => null);
            const assets = await Promise.all(
              payable.filter((r) => r.chainId === chainId).map(async (rule) => {
                const balance = rule.asset === NATIVE ? gas : await reads.readContract({ address: rule.asset, abi: erc20Abi, functionName: "balanceOf", args: [holder] }).catch(() => null);
                const room = book.headroom(rule, who);
                return { asset: symbolOf(rule), balance: balance === null ? null : format(balance, rule), perPayment: format(room.perPayment, rule), leftThisTask: format(room.job, rule), leftToday: format(room.day, rule), moreFreesAt: room.dayFreesAt ? iso(room.dayFreesAt) : null };
              }),
            );
            return { chain: nameOf(chainId), id: slugOf(chainId), gas: gas === null ? null : format(gas, { decimals: 18, symbol: "ETH" }), transfers: transferChains.includes(chainId), assets };
          }),
        );
        const room = book.dollarRoom(policy, who);
        const stablecoins = room ? { perPayment: usd(room.perPayment), leftThisTask: usd(room.job), leftToday: usd(room.day), moreFreesAt: room.dayFreesAt ? iso(room.dayFreesAt) : null } : null;
        const cardRoom = ctx.cards ? book.cardRoom(ctx.cards.limits, who) : null;
        const cards = ctx.cards && cardRoom ? { perCard: usd(cardRoom.perCard), leftThisTask: usd(cardRoom.job), leftToday: usd(cardRoom.day), held: ctx.cards.held(who).map((c) => cardView(c, ctx.cards!.seller)) } : null;
        const entitled = taskMode ? ctx.skills.filter((s) => taskMode.pins.some((pin) => taskSkill(s, pin))) : ctx.skills;
        const skills = entitled.filter((s) => !s.builtIn && s.spend.length > 0).map((s) => ({
          skill: s.name,
          left: s.spend.filter((limit) => !taskMode || payable.some((r) => r.chainId === limit.chainId && r.asset === getAddress(limit.asset))).map((limit) => {
            const rule = ruleFor(policy, limit.chainId, limit.asset);
            const used = skillSpent(s, limit.chainId, limit.asset);
            const show = (v: bigint) => (rule ? format(v > 0n ? v : 0n, rule) : (v > 0n ? v : 0n).toString());
            const room = taskMode && rule ? book.headroom(rule, who) : null;
            const perCall = room && room.perPayment < limit.perCall ? room.perPayment : limit.perCall;
            const left = limit.perJob - used.job;
            return { chain: nameOf(limit.chainId), asset: rule ? symbolOf(rule) : limit.asset, perCall: show(perCall), leftThisTask: show(room && room.job < left ? room.job : left), leftToday: limit.perDay === undefined || limit.perDay === null ? null : show(limit.perDay - used.day) };
          }),
        }));
        // A part of a hire sees its own payments alone: the others are another subagent's, with its words on them.
        const mine = policy.allowance?.counts ?? (() => !ctx.part);
        const open = book.payments((e) => e.scope === ctx.scope && e.kind === "payment" && mine(e)).filter((p) => p.status === "pending" || p.status === "sent");
        const seatLeft = book.allowanceLeft(policy, ctx.agentId);
        return {
          wallet: self,
          chains,
          stablecoins,
          ...(seatLeft === null ? {} : policy.allowance!.part ? { part: { left: usd(seatLeft), note: "What you may still pay for this part, in any stablecoin and in cards together." } } : { seat: { leftThisMonth: usd(seatLeft), note: "What this seat may still pay this month, in any stablecoin and in cards together." } }),
          ...(cards ? { cards } : {}),
          skills,
          waiting: open.map((p) => ({ amount: amountOf(p), chain: nameOf(p.chainId), to: p.to, purpose: p.purpose, status: p.status, tx: p.tx })),
        };
      },
    }),
    tool({
      name: "time_left",
      description: "The time and model budget left on this task: the client's deadline, when the run will be cut off, when you should start wrapping up, and how many turns and tokens remain. Check it before starting anything long.",
      input: z.object({}),
      run: async () => {
        const b = ctx.budget?.();
        const at = now();
        if (!b) return { now: iso(at), deadline: null, note: "This task has no time limit set." };
        const left = b.cutoff - at;
        return {
          now: iso(at),
          deadline: b.deadline ? iso(b.deadline) : null,
          cutoffAt: iso(b.cutoff),
          secondsLeft: Math.max(0, left),
          wrapUpAt: iso(b.wrapUpAt),
          turnsLeft: remaining(b.turns),
          inputTokensLeft: remaining(b.input),
          outputTokensLeft: remaining(b.output),
          advice: at >= b.wrapUpAt ? "Wrap up now: deliver what you have." : left < 600 ? "Less than ten minutes left: finish the current step and deliver." : "There is time; keep an eye on it.",
        };
      },
    }),
    tool({
      name: "job_status",
      description: "Read a Shipped job as the chain has it: worker, client, reviewer, amount, escrow, deadline and state. Leave jobId out to read this task's own job.",
      input: z.object({ jobId: z.string().regex(/^\d+$/).optional().describe("A Shipped job id; this task's own job if left out") }),
      run: async ({ jobId }) => {
        const id = jobId ?? ctx.jobId;
        if (!id) throw new ToolError("no_job", "This task has no Shipped job (it is a commissioned run or a seat). Pass a jobId to read another job.");
        return ctx.jobs.get(id);
      },
    }),
    tool({
      name: "job_evidence",
      description: `Post interim evidence on this task's own Shipped job: a short account of progress and, if there is one, a link to the work so far. The reviewer sees it, and on a public job so can anyone; never include secrets. It costs gas, so post only at real milestones, at most ${MAX_INTERIM} times. The final report is posted by deliver, not by this tool.`,
      input: z.object({
        summary: z.string().min(10).max(2_000).describe("What has been done so far, for the reviewer"),
        url: z.url({ protocol: /^https$/ }).optional().describe("A link to the work so far, if there is one"),
      }),
      run: async ({ summary, url }, call) => {
        if (!ctx.jobId || !ctx.interim) throw new ToolError("no_job", "This task has no Shipped job, so there is nowhere to post evidence. Put progress in the delivery instead.");
        if (ctx.evidenceClosed) throw new ToolError("evidence_closed", ctx.evidenceClosed);
        if (ctx.delivered?.()) throw new ToolError("delivered", "The task is delivered; its report is the evidence now.");
        const posted = ctx.interim.list();
        if (posted.length >= MAX_INTERIM) throw new ToolError("evidence_limit", `${MAX_INTERIM} pieces of interim evidence are posted already. Put further progress in the delivery.`);
        const document = canonical({ format: "shipped-agents/interim-evidence/v1", taskId, jobId: ctx.jobId, agentId: ctx.agentId, n: posted.length + 1, summary, url: url ?? null, at: now() });
        const row = ctx.interim.add(call?.id ?? `call-${posted.length + 1}`, document);
        const { tx } = await spending({ purpose: "evidence", taskId, agentId: ctx.agentId }, () => ctx.jobs.evidence(ctx.jobId!, row.uri, row.hash));
        ctx.interim.posted(row.n, tx.hash);
        return { posted: row.n, uri: row.uri, hash: row.hash, tx: tx.hash };
      },
      recover: async (_input, call) => {
        const row = ctx.interim?.list().find((r) => r.call === call.id);
        if (!row) return { interrupted: true, posted: false, note: "This call was cut off by a restart before the evidence was recorded. Nothing was posted; call job_evidence again if it still matters." };
        if (row.tx) return { interrupted: true, posted: row.n, uri: row.uri, tx: row.tx };
        return { interrupted: true, posted: "unknown", uri: row.uri, note: "The evidence was recorded but the restart came before its transaction was confirmed. Posting it again is harmless but costs gas; do so only if the reviewer needs it." };
      },
    }),
    tool({
      name: "shipped_record",
      description: "Read a wallet's public record on Shipped: how many bonds and jobs it opened, delivered, partly delivered or did not ship, the amounts in USD, and its latest bonds and jobs (latestDeeds). Use it to judge a counterparty (a seller, a payee, another agent) before relying on or paying it.",
      input: z.object({ wallet: z.string().describe("The wallet's address, 0x and 40 hex characters") }),
      run: async ({ wallet }) => {
        if (!isAddress(wallet, { strict: false })) throw new ToolError("bad_wallet", "That is not an address: use 0x and 40 hex characters.");
        const address = getAddress(wallet);
        let res: Response;
        try {
          res = await net.fetch(`${SHIPPED_API}/v1/creators/${address}`, { headers: { accept: "application/json" } });
        } catch (error) {
          throw new ToolError("unavailable", `Shipped's API could not be reached (${(error as Error).message.slice(0, 120)}). Carry on without the record, or try once more later.`);
        }
        if (res.status === 404) return { wallet: address, record: null, note: "Shipped has no record for this wallet: it has opened no bonds or jobs." };
        if (!res.ok) throw new ToolError("unavailable", `Shipped's API answered ${res.status}. Carry on without the record, or try once more later.`);
        const parsed = (await res.json().catch(() => null)) as { record?: unknown; usd?: unknown; deeds?: unknown[] } | null;
        if (!parsed || typeof parsed !== "object" || !parsed.record) throw new ToolError("unavailable", "Shipped's API answered with something other than a record.");
        const deeds = Array.isArray(parsed.deeds) ? parsed.deeds : [];
        return { wallet: address, record: parsed.record, usd: parsed.usd ?? null, latestDeeds: deeds.slice(0, 20), deedCount: deeds.length };
      },
    }),
    tool({
      name: "notes_list",
      description: "List the names of the notes in your sealed notebook for this seat or task.",
      input: z.object({}),
      run: async () => ({ notes: ctx.notes.list() }),
    }),
    tool({
      name: "notes_read",
      description: "Read one note from your sealed notebook by name. Returns text: null if there is no such note.",
      input: z.object({ name: z.string().describe("The note's name, as notes_list shows it") }),
      run: async ({ name }) => ({ name, text: notesCall(() => ctx.notes.read(name)) }),
    }),
    tool({
      name: "notes_write",
      description: "Write or replace one note in your sealed notebook: anything you need later in this seat or task, such as a plan, findings or where you got to. Names are lowercase letters, digits, dots, dashes and underscores. At most 64 KB a note.",
      input: z.object({ name: z.string().describe("e.g. plan, findings-1"), text: z.string().max(64 * 1024) }),
      run: async ({ name, text }) => {
        notesCall(() => ctx.notes.write(name, text));
        return { saved: name };
      },
      recover: async ({ name, text }) => {
        const saved = notesCall(() => ctx.notes.read(name)) === text;
        return { interrupted: true, saved, note: saved ? "The note was saved before the restart." : "The restart came before the note was saved. Write it again." };
      },
    }),
    ctx.report === "run" ? runDeliver(ctx, ctx.hold ? (delivery, _checked, call) => takeRun({ summary: delivery.summary, run: delivery.run! }, call) : take) : tool({
      name: "deliver",
      description: "Hand over the final result, once: a summary of what was done, the full result in body, and every place you got stuck or could not finish. This ends the task; after it, stop.",
      input: z.object({
        summary: z.string().min(10).max(2_000).describe("What was done, in a few sentences. Anyone can read it in the report's public envelope, even when the report itself is private, so keep the client's title, brief and details out of it"),
        body: z.string().min(1).max(100_000).describe("The full result, in Markdown. The summary, the stuck list and the payments are shown with it, so leave them out of the body"),
        stuck: z.array(z.string().max(500)).max(50).describe("Every place you got stuck, could not finish, or worked around; empty if none"),
      }),
      run: async (delivery, call) => take(delivery, delivery, call),
      recover: async () => delivered(ctx),
    }),
  );

  if (ctx.cards) {
    const desk = ctx.cards;
    const seller = desk.seller;
    tools.push(
      tool({
        name: "buy_card",
        description: `Buy a prepaid card from ${seller.name} for one stated purchase: one merchant, one amount. The desk's card wallet pays, the purchase is booked on this task with its merchant and purpose, and the card limits apply (${usd(desk.limits.perCard)} a card). ${seller.where} Buy only for a merchant whose API you can call with http_request, and name its host: the card's details go only to that host, through {{card:ID:FIELD}} references (fields: number, cvv, exp_month, exp_year, exp_year2, expiry, billing_zip and the other billing_ fields). A checkout in a web page is not supported yet, so report such a purchase as stuck instead of buying. Buy the exact total, fees included. You get the card's id and last four digits, never its details. ${seller.leftover}`,
        input: z.object({
          merchant: z.string().min(2).max(100).describe("Who the card pays, e.g. Acme Cloud"),
          host: z.string().max(253).regex(/^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/i, "a host name such as api.example.com").describe("The merchant's API host the card's details will be sent to"),
          amount: z.string().regex(/^\d+(\.\d{1,2})?$/, "dollars and cents such as 19.99").describe("The exact total to load, in US dollars"),
          purpose: z.string().min(3).max(200).describe("What the card buys, as the client will read it"),
          skill: z.string().optional().describe("The active skill whose host the merchant is, if any"),
        }),
        run: async (input, call) => {
          const host = input.host.toLowerCase();
          const skill = skillOf(input.skill);
          const usable = (skill ? skill.hosts.includes(host) : allowedHost(host)) || ownSite(host);
          if (!usable) throw new PolicyError("host_not_declared", `${host} is not declared by any active skill, so a card for it could never be used. Nothing was paid.`);
          const marked = merchantMark(host);
          const out = await desk.buy({ merchant: input.merchant, host, amount: input.amount, purpose: input.purpose }, { ...who, book, policy, mark: marked.mark, product: marked.product, skill: skill?.name ?? null, net, call: call?.id ?? null });
          if (!out.card) return out;
          const next = out.card.status === "ready" ? `Use it with {{card:${out.card.cardId}:number}} and its other fields in a request to ${host}, then call card_status to record what is left.` : "The card is not usable yet. Check it with card_status; do not buy another.";
          return { ...out, next };
        },
        recover: async (_input, call) => {
          const told = await paymentAfterRestart(call);
          const entry = book.byCall(call.id, ctx.scope);
          const card = entry ? desk.byLedger(ctx.agentId, entry.seq) : null;
          return { ...told, card: card ? cardView(card, seller) : null, note: card ? "This purchase was cut off by a restart. The card above is what it bought; check it with card_status and do not buy again." : "This purchase was cut off by a restart. If it was paid, report it as stuck with the payment above; do not buy again." };
        },
      }),
      tool({
        name: "card_status",
        description: "Read one of your cards from its seller again: whether a pending card is ready, and what is left on it. Call it after using a card, and report any unused balance in the delivery.",
        input: z.object({ cardId: z.string().regex(/^card_[0-9a-f]{16}$/, "a card id such as card_0123456789abcdef").describe("The card's id, as buy_card gave it") }),
        run: async ({ cardId }) => desk.refresh(cardId, { ...who, net }),
      }),
    );
  }

  // Signs with the agent's own wallet under a domain both the desk and an active skill list, never one that names a
  // chain or a contract, and only the message types the desk pins for it. The record keeps each call and its result
  // whole: the domain, the primary type and the digest signed.
  const signingSkills = ctx.skills.filter((s) => s.mode !== "index" && (ctx.signingPins === undefined ||
    (s.mode === "full" && s.source === "catalog" && ctx.signingPins.some((pin) =>
      pin.id === s.product?.id && pin.version === s.product.version && pin.hash === s.hash))));
  const signable = config.signDomains.filter((d) => signingSkills.some((s) => s.sign?.some((ref) => sameDomain(d, ref))));
  // A task with a pinned message signs that one and nothing else, and only while the skill that sends it is loaded.
  if (ctx.pinned) {
    if (!sender || pinnedSkill) tools.push(ctx.pinned.tool);
  } else if (signable.length) {
    tools.push(
      tool({
        name: "sign_typed_data",
        description: `Sign EIP-712 typed data with your own wallet, for an outside service that takes a signed message, such as an MCP server an active skill declares. Use it only when a skill's steps call for a signature. It signs under these domains alone, each exactly a name, a version and a salt, and only the message types named for each, with exactly their fields: ${signable.map(describeDomain).join("; ")}. A domain with chainId, verifyingContract or any other field is refused, so no contract that binds its domain to a chain or an address accepts what it signs: not a permit, a transfer authorization, a Safe transaction or an order. Typed data only: no plain message and no raw hash. Pass it as eth_signTypedData_v4 takes it: domain, types (EIP712Domain may be left out), primaryType and message, with every field of the primary type and nothing else. Give an integer past 2^53 as a decimal string. You get the 65-byte signature, your address as signer and the EIP-712 digest. The record keeps the domain, the primary type and the digest of every signature.`,
        input: TYPED_DATA,
        run: async (input) => signTyped(account, signable, input),
        recover: async () => ({ interrupted: true, signed: null, note: "This call was cut off by a restart before its signature came back. A signature does nothing until it is sent, so call sign_typed_data again if you still need one." }),
      }),
    );
  }

  /** A transfer that did not end in a receipt: failed when it certainly never moved money, open when it might. */
  function failedTransfer(entry: Authorized, rule: AssetRule, error: unknown): never {
    const sent = book.status(entry.seq).status === "sent";
    if (error instanceof SendError && error.code === "unknown") {
      throw new ToolError("outcome_unknown", `${error.message} Until it is settled it counts against your caps; check wallet_status before paying for the same thing again.`);
    }
    const certain = !sent || (error instanceof SendError && error.code !== "unknown");
    if (!certain) throw new ToolError("outcome_unknown", `The transfer was sent and its result could not be read (${(error as Error).message.slice(0, 160)}). Check wallet_status before paying again.`);
    const reason = shortError(error);
    book.fail(entry.seq, reason);
    if (shortOfGas(error)) throw waitingForFunds(format(BigInt(entry.amount), rule), null);
    throw new ToolError(error instanceof SendError ? `transfer_${error.code}` : "transfer_failed", `The transfer of ${format(BigInt(entry.amount), rule)} did not go through: ${reason}. Nothing moved. Check wallet_status for the balance, then decide whether to try again.`);
  }

  /**
   * A payment the wallet cannot cover, or whose gas it cannot pay (`held` null): the float comes from the desk's
   * treasury, so the client is told the seat or agent waits for funds and was charged nothing, and the model is told to
   * go on without the payment.
   */
  function waitingForFunds(amount: string, held: string | null): ToolError {
    const short = held === null ? "holds too little ETH for its gas" : `holds ${held}`;
    ctx.notice?.(`The ${ctx.seat ? "seat" : "agent"} is waiting for funds from the desk: a payment of ${amount} could not be made, because its wallet ${short}. Nothing was paid, and nothing was charged to you.`);
    return new ToolError("waiting_for_funds", `${held === null ? `Your wallet holds too little ETH to pay the gas for this payment of ${amount}.` : `Your wallet holds ${held}, less than this payment of ${amount}.`} Nothing was paid. The desk tops the wallet up from its treasury; until then this payment cannot be made. Note under stuck that it waited for funds, then carry on without it or deliver what you have.`);
  }

  if (!taskMode) return tools;
  const hasHosts = ctx.skills.some((skill) => skill.hosts.length > 0);
  return tools.filter((t) => TASK_TOOLS.has(t.name) && (t.name !== "http_request" || hasHosts));
}

const shortError = (error: unknown) => ((error as { shortMessage?: string }).shortMessage ?? (error as Error).message ?? String(error)).slice(0, 200);

function notesCall<T>(work: () => T): T {
  try {
    return work();
  } catch (error) {
    throw new ToolError("bad_note", (error as Error).message);
  }
}

/** What a run cut off by a restart learns of its delivery: recorded or not. */
const delivered = (ctx: Pick<ToolContext, "delivered">) => (ctx.delivered?.() ? { interrupted: true, delivered: true, next: "The delivery was recorded before the restart. Stop now." } : { interrupted: true, delivered: false, note: "The restart came before the delivery was recorded. Call deliver again." });

const request = z.number().int().positive();

/** The fields a run's `deliver` takes, by name: anything else is refused, or kept for the client when it comes late. */
const RUN_FIELDS = ["summary", "result", "stops", "findings"];
/** The bounds a run's report keeps, checked by the tool so a report delivered at the end can still be taken. */
const BOUNDS = { summary: 400, results: 10, stops: 5, findings: 12, title: 120, text: 900, requests: 6, support: 4, passage: 300 };

/**
 * A commissioned run's `deliver` when its report is delivered as findings: the desk writes the requests, the payments
 * and where the run stopped from the record; the agent gives the summary, the result, the stops and the findings, each
 * citing only requests the record holds. A report that does not keep to its form is refused with what to fix, until
 * the final call to deliver: from then on it is taken, with what cannot be taken dropped and said for the client, so
 * the run's last turns are never spent on a refusal.
 */
function runDeliver(ctx: ToolContext, take: (delivery: Delivery, checked: Delivery, call?: Call) => Promise<unknown>): ToolSpec {
  const finding = z.object({
    title: z.string().describe("The point, as one plain sentence, 120 characters at most"),
    text: z.string().describe("What the pages and answers show, in their words, and why it matters to the team, 900 characters at most. No request numbers: give them in requests"),
    requests: z.array(request).describe("The one to six requests it rests on"),
    support: z.array(z.object({ request, text: z.string() })).describe("Up to four passages it rests on, each 300 characters at most, copied word for word from those requests"),
    detour: z.boolean().describe("True when it made the run go around something"),
    guess: z.boolean().describe("True when this finding is a guess; say so once in its title or text"),
  });
  return tool({
    name: "deliver",
    description: "Hand over the report, once. The desk writes the requests, the payments and where the run stopped from the record; you give the summary, the result, the stops and the findings. It checks every sentence against the record and, while there is time to fix the report, sends it back once with what it could not find; whatever still does not hold is left out. This ends the task; after it, stop.",
    input: z
      .object({
        summary: z.string().describe("What the run came to and the one or two things that matter most, in two sentences and 400 characters at most. Anyone can read it in the report's public envelope, even when the report itself is private, so keep the client's title, brief and details out of it"),
        result: z.object({
          reached: z.enum(["yes", "partly", "no"]).describe("Whether the run did what the brief asks"),
          requests: z.array(request).describe("Up to ten requests whose answers show what the run reached; empty when it reached nothing"),
        }),
        stops: z
          .array(
            z.object({
              request: request.describe("The request where the run stopped"),
              finding: request.optional().describe("The finding that explains the stop, counting from 1, when the product stopped the run"),
            }),
          )
          .describe("Up to five places where the run stopped; empty when the result is yes"),
        findings: z.array(finding).describe("Up to twelve findings"),
      })
      .catchall(z.unknown()),
    run: async (input, call) => {
      const { summary, result, stops, findings, ...rest } = input;
      const extra = Object.keys(rest);
      const held = ctx.recorded?.() ?? null;
      const late = ctx.final?.() === true || (ctx.finalAt !== undefined && (ctx.now?.() ?? Math.floor(Date.now() / 1000)) >= ctx.finalAt);
      const problems: string[] = [];
      if (extra.length) problems.push(`A run's deliver takes ${RUN_FIELDS.join(", ")} and nothing else; ${extra.map((k) => `"${k}"`).join(", ")} ${extra.length === 1 ? "is" : "are"} not among them: the desk writes the requests, the payments and where the run stopped from the record.`);
      problems.push(...overBounds({ summary, result, stops, findings }));
      // A finding its own words mark as a guess is taken as one, whatever its guess field says.
      const run = { result, stops, findings: findings.map(withGuessMark) };
      if (held) problems.push(...outsideRecord(run, held));
      if (problems.length && !late) throw new ToolError(extra.length ? "bad_input" : "outside_record", `The report cannot be taken as it is. Fix each and call deliver again: ${problems.join(" ")}`, { problems });
      const taken: { summary: string; run: RunDelivery } = late && problems.length ? salvaged({ summary, ...run }, held, rest) : { summary, run };
      const words = taken.run.findings.map((f) => `${f.title}\n${f.text}`).join("\n\n");
      // A summary the desk writes from the record is the desk's own words: there is nothing of the agent's to check.
      return take({ summary: taken.summary, body: "", stuck: [], run: taken.run }, { summary: taken.run.summaryFromRecord ? "" : taken.summary, body: words, stuck: [] }, call);
    },
    recover: async () => delivered(ctx),
  });
}

/** A text's length in code points, as its bounds count it. */
const points = (text: string) => [...text].length;

/**
 * A text as far as its last sentence end within `max` code points, or null when not one whole sentence fits: a report
 * taken at the end of the run is shortened only between sentences, so what it says is never changed by the cut.
 */
function sentencesWithin(text: string, max: number): string | null {
  if (points(text) <= max) return text;
  let end: number | null = null;
  for (const m of text.matchAll(/[.!?]["'\u2019\u201d)\]]*(?=\s+["'\u2018\u201c(\[]?[\p{Lu}\p{N}]|\s*$)/gu)) {
    const at = m.index + m[0].length;
    if (points(text.slice(0, at)) > max) break;
    end = at;
  }
  return end === null ? null : text.slice(0, end);
}

/** What in a run's report breaks the bounds its form keeps. */
function overBounds({ summary, result, stops, findings }: { summary: string } & RunDelivery): string[] {
  const problems: string[] = [];
  if (points(summary.trim()) < 10 || points(summary) > BOUNDS.summary) problems.push(`The summary is ${points(summary)} characters: give it in 10 to ${BOUNDS.summary}.`);
  if (result.requests.length > BOUNDS.results) problems.push(`The result names ${result.requests.length} requests: name at most ${BOUNDS.results}.`);
  if (stops.length > BOUNDS.stops) problems.push(`There are ${stops.length} stops: give at most ${BOUNDS.stops}.`);
  if (findings.length > BOUNDS.findings) problems.push(`There are ${findings.length} findings: give at most ${BOUNDS.findings}.`);
  findings.forEach((f, i) => {
    if (points(f.title.trim()) < 3 || points(f.title) > BOUNDS.title) problems.push(`Finding ${i + 1}'s title is ${points(f.title)} characters: give it in 3 to ${BOUNDS.title}.`);
    if (points(f.text.trim()) < 10 || points(f.text) > BOUNDS.text) problems.push(`Finding ${i + 1}'s text is ${points(f.text)} characters: give it in 10 to ${BOUNDS.text}.`);
    if (!f.requests.length || f.requests.length > BOUNDS.requests) problems.push(`Finding ${i + 1} cites ${f.requests.length} requests: cite one to ${BOUNDS.requests}.`);
    if (f.support.length > BOUNDS.support || f.support.some((p) => points(p.text) > BOUNDS.passage || !p.text.trim())) problems.push(`Finding ${i + 1} gives passages outside the bounds: up to ${BOUNDS.support}, each 1 to ${BOUNDS.passage} characters.`);
  });
  return problems;
}

/**
 * A report as the desk takes it at the end of the run. Citations the record does not hold are dropped; a finding left
 * with none, or whose title or text holds not one whole sentence within its bounds, is left out and kept whole for the
 * client with why; a text past its bounds ends at its last whole sentence within them; a summary that does not fit
 * gives way to the desk's own from the record; text given in a field the report does not take is kept for the client,
 * never rendered. Every change is said for the client.
 */
function salvaged(report: { summary: string } & RunDelivery, held: ReadonlySet<number> | null, rest: Record<string, unknown>): { summary: string; run: RunDelivery } {
  const dropped: string[] = [];
  const withheld: NonNullable<RunDelivery["withheld"]> = [];
  const holds = (n: number) => held === null || held.has(n);
  const keptIndex = new Map<number, number>();
  const findings: Finding[] = [];
  report.findings.forEach((f, i) => {
    const leave = (why: string) => void withheld.push({ finding: f, why, passage: null });
    if (i >= BOUNDS.findings) return leave(`The report gave more than ${BOUNDS.findings} findings; this one came after them.`);
    const requests = f.requests.filter(holds);
    if (!requests.length) return leave("It cites no request the record holds.");
    const title = sentencesWithin(f.title, BOUNDS.title);
    const text = sentencesWithin(f.text, BOUNDS.text);
    if (title === null || points(title.trim()) < 3) return leave(title === null ? `Its title runs past ${BOUNDS.title} characters with no sentence ending within them.` : "Its title is too short to say anything.");
    if (text === null || points(text.trim()) < 10) return leave(text === null ? `Its text runs past ${BOUNDS.text} characters with no sentence ending within them.` : "Its text is too short to say anything.");
    if (requests.length < f.requests.length) dropped.push(`Finding ${i + 1} cited request ${f.requests.filter((n) => !holds(n)).join(" and ")}, which the record does not hold.`);
    if (requests.length > BOUNDS.requests) dropped.push(`Finding ${i + 1} cited more than ${BOUNDS.requests} requests; it keeps the first ${BOUNDS.requests}.`);
    if (title !== f.title) dropped.push(`Finding ${i + 1}'s title ran past ${BOUNDS.title} characters; it ends at its last whole sentence within them.`);
    if (text !== f.text) dropped.push(`Finding ${i + 1}'s text ran past ${BOUNDS.text} characters; it ends at its last whole sentence within them.`);
    const support = f.support.filter((p) => holds(p.request) && p.text.trim() && points(p.text) <= BOUNDS.passage).slice(0, BOUNDS.support);
    if (support.length < f.support.length) dropped.push(`Finding ${i + 1} gave passages from outside the record, past ${BOUNDS.passage} characters or past the ${BOUNDS.support} it may give; they were left out.`);
    keptIndex.set(i + 1, findings.length + 1);
    findings.push({ ...f, title, text, requests: requests.slice(0, BOUNDS.requests), support });
  });
  const stops = report.stops
    .filter((s) => {
      if (holds(s.request)) return true;
      dropped.push(`A stop at request ${s.request}, which the record does not hold, was left out.`);
      return false;
    })
    .slice(0, BOUNDS.stops)
    .map((s) => (s.finding === undefined ? s : keptIndex.has(s.finding) ? { ...s, finding: keptIndex.get(s.finding)! } : { request: s.request }));
  if (report.stops.filter((s) => holds(s.request)).length > BOUNDS.stops) dropped.push(`The report gave more than ${BOUNDS.stops} stops; it keeps the first ${BOUNDS.stops}.`);
  const result = { reached: report.result.reached, requests: report.result.requests.filter(holds).slice(0, BOUNDS.results) };
  if (result.requests.length < report.result.requests.length) dropped.push("The result named requests the record does not hold, or more than it may name; they were left out.");
  const summary = points(report.summary.trim()) < 10 ? null : sentencesWithin(report.summary, BOUNDS.summary);
  if (summary === null) dropped.push(`The summary was ${points(report.summary.trim()) < 10 ? "missing or too short" : `past ${BOUNDS.summary} characters with no sentence ending within them`}; the desk wrote one from the record.`);
  else if (summary !== report.summary) dropped.push(`The summary ran past ${BOUNDS.summary} characters; it ends at its last whole sentence within them.`);
  const unrendered = Object.entries(rest).filter(([, v]) => typeof v === "string" && v.trim()).map(([k, v]) => `${k}:\n${v as string}`).join("\n\n");
  for (const key of Object.keys(rest)) dropped.push(`The field "${key}" is not part of a run's report; ${typeof rest[key] === "string" && (rest[key] as string).trim() ? "its text is kept for the client as given, not rendered" : "it was left out"}.`);
  return {
    summary: summary ?? report.summary,
    run: { result, stops, findings, ...(withheld.length ? { withheld } : {}), ...(summary === null ? { summaryFromRecord: true } : {}), ...(dropped.length ? { dropped } : {}), ...(unrendered ? { unrendered: [...unrendered].slice(0, 100_000).join("") } : {}) },
  };
}
