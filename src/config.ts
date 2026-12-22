import { createHash } from "node:crypto";
import { isIP } from "node:net";
import { join } from "node:path";
import { formatUnits, getAddress, isAddress, zeroAddress, type Address, type Hex } from "viem";
import { usdgToUnits } from "@shippedcalls/sdk";
import { zeniJob } from "./board/contract.ts";
import { CHAIN_ID, USDG } from "./chain.ts";
import { BASE, chainRegistry, specOf, USDC_BASE } from "./chains.ts";
import { NATIVE, type AssetRule } from "./policy.ts";
import { modelSettings } from "./model-settings.ts";
import { MAX_READINGS, shortestRun } from "./checkclock.ts";
import { boundedUsage, leastBudget, MIN_OUTPUT, priceOf, promptBytes, START_INPUT } from "./prices.ts";
import { BUNDLE_MAX, bondOf } from "./terms-shape.ts";
import { deskName } from "./signing.ts";
import { describeDomain, sameDomain, SIGN_DOMAIN_FIELDS, structsOfType, type SignDomain } from "./typed-data.ts";
import type { TradingSettings } from "./trading/guard.ts";
import { holdingPins, holdingsCap, pinnedInput, signingPins, type HoldingPin, type SigningPin } from "./pinned/settings.ts";

/** A desk's address as an address parser writes it: what Shipped's council compares the desk's links against. */
function parsedAddress(address: string) {
  const url = new URL(address);
  url.hostname = url.hostname.replace(/\.$/, "");
  return deskName(url.href);
}

export interface Config {
  dataDir: string;
  dev: boolean;
  /** The address the desk listens on: loopback in development, every interface otherwise. */
  host: string | undefined;
  port: number;
  publicUrl: string;
  chainId: number;
  rpc: string | undefined;
  engagementRegistry: Address | null;
  /** The block the registry was deployed in: the indexer starts reading its events there. */
  registryFromBlock: bigint;
  /** Where agents send what clients paid. Float only ever comes in from the treasury. */
  revenueWallet: Address | null;
  treasury: Address | null;
  prices: { jobMin: bigint; jobMax: bigint; run: bigint; seat: bigint };
  runPilot?: Address | null;
  runLimit?: number;
  runModelNanos?: number;
  runMeter?: { remaining?: number; pilot?: true; perMinute: string; minMinutes: number; maxMinutes: number; tasks?: true; specialists?: true; specialistFeeMax?: string; apiMax?: string; payout?: "agent" };
  workerBondBps: number;
  /**
   * The most an agent locks in bonds over a day, in USDG units, or null for the USDG day cap or one bond on the largest
   * job, whichever is more.
   */
  bondDay: bigint | null;
  /**
   * The least a job hire comes to, in USDG units (SA_HIRE_MIN), with how many parts one agent works in a hire. A single
   * job is a hire of one part. Null when the setting is absent: jobs are priced as before and take no parts.
   */
  hire: { min: bigint; partsPerAgent: number; subagents: SubagentSettings | null } | null;
  /** The most an agent's bond on one job hire comes to, in USDG units (SA_HIRE_BOND_CAP); null for no cap. */
  bondCap: bigint | null;
  /**
   * "earned" on a desk that runs the bond pool: a hire carries its bond only while the bonds on its client's hires in
   * progress and those that went to the client stay within what the client's hires paid in full and accepted earned,
   * and the quote and its terms otherwise name a bond of 0. Null: every hire is bonded.
   */
  firstBond: "earned" | null;
  /**
   * The least time to a job's deadline at which its agent still takes it: the client funds it by the deadline less
   * this, or the agent posts no bond and gives the job up.
   */
  minWorkSeconds: number;
  /** How long after a job's fund-by time a payment that landed by then is still taken, in seconds. */
  fundByGrace: number;
  reviewWindow: number;
  /**
   * Whether Shipped's council reads step one with its members' keys, so the desk offers it as the reviewer of a job
   * delivered in two steps. Off by default: today the council fetches evidence without a read proof.
   */
  councilReadsStepOne: boolean;
  /** Start paused: the desk takes no new work until an operator runs ops resume (src/pause.ts). */
  paused: boolean;
  /** Whether a seat may launch Grok QA, which spends on the client's own Grok account. A pause stops launches too. */
  grokLaunches: boolean;
  caps: AssetRule[];
  /** Payees agents may never pay, or null when the setting is absent. Private: kept in encrypted env, never written to the compose file or any output. */
  blocked: Address[] | null;
  /** Wallets the desk takes no work from, as client or reviewer, or null when the setting is absent. Private, as `blocked`. */
  blockedWallets: Address[] | null;
  /**
   * Private beta: only invited client wallets get a quote, an accept or a paid hire (src/invites.ts). Null when the
   * setting is not given, which a desk outside development mode refuses to start with; development desks take it as off.
   */
  inviteOnly: boolean | null;
  /** Where a wallet that is not invited is sent to ask for access, in the refusal and /v1/config. */
  requestAccessUrl: string;
  idleSeats: number;
  /** Pool agents the desk keeps registered for jobs and runs, besides any dedicated board agent. */
  poolAgents: number;
  /** Total non-retired seat agents, or null when the desk has no provisioning ceiling. */
  maxSeats: number | null;
  taskCostNanos: number | null;
  /** SA_TASK_MODEL_SHARE_BPS: a job part's model budget as a share of its price, at most taskCostNanos. Null: the cap alone. */
  taskModelShareBps: number | null;
  model: { apiKey: string | null; backupKeys: string[]; name: string; effort: "low" | "medium" | "high" | "xhigh" | "max"; maxIterations: number };
  /**
   * Whether a client may run its hire on its own Anthropic API key (SA_CLIENT_MODEL_KEYS). Off: a quote that brings a
   * key is refused. Hires already quoted on their client's key keep running on it either way.
   */
  clientKeys: boolean;
  /**
   * Email updates a client may ask for on a job or a run (SA_CLIENT_NOTICES): one email when the hire is done, after the
   * address is confirmed, through seat mail's provider and domain (src/notices.ts). `perDay` is their own daily
   * allowance (SA_CLIENT_NOTICES_PER_DAY), apart from seat mail's, so they never stop it. Null when off.
   */
  notices: { perDay: number } | null;
  email: { provider: "resend" | "mailgun" | null; apiKey: string | null; domain: string | null; webhookSecret: string | null };
  /** Whether agents buy prepaid cards: a card seller is set, as src/buy.ts's cardSettings reads it. */
  buy: boolean;
  pccsUrl: string | undefined;
  /** Wallets whose signatures open /v1/ops and /metrics. */
  operators: Address[];
  /** The sha256 of a bearer token that reads /metrics, for a scraper that cannot sign; null when none is set. */
  metricsToken: Buffer | null;
  /** Proxies trusted to name the client, as addresses or CIDR ranges. Empty: the socket address is the client. */
  trustedProxies: string[];
  clientIpHeader: string;
  /** Trusted proxies name the client in a PROXY protocol v2 header opening each connection, not in `clientIpHeader`. */
  proxyProtocol: boolean;
  corsOrigins: string[];
  limits: Limits;
  /** Seconds a shutdown waits for in-flight requests and steps before it closes anyway. */
  shutdownGrace: number;
  /** With an empty data directory, wait for an operator to send a backup before making any key. */
  restore: boolean;
  /** Seconds between scheduled backups, 0 for none, and the folder they are kept in. */
  backups: { every: number; dir: string };
  /** Where what needs a person is also sent, as signed JSON, and the shared secret that signs it. */
  alerts: { webhook: string | null; secret: string | null };
  /** The EIP-712 domains agents may sign typed data under (src/typed-data.ts). Empty: agents sign none. */
  signDomains: SignDomain[];
  seats: SeatSettings;
  /** Seat trading (src/trading): off unless SA_TRADING is 1, on the testnet unless mainnet is set twice over. */
  trading: TradingSettings;
  /** Tokens named agents buy once and hold (SA_PINNED_HOLDINGS, src/pinned). Empty: none. */
  pinnedHoldings: HoldingPin[];
  /** The most every pinned buy may spend together, in wei, gas and failed buys included (SA_PINNED_HOLDINGS_CAP). */
  pinnedHoldingsCap: bigint | null;
  /**
   * Whether an invited wallet may hire a private job of one part at any job price, the hire minimum aside
   * (SA_INVITED_SINGLE_JOBS). Off: every job hire meets SA_HIRE_MIN.
   */
  invitedSingleJobs: boolean;
  /**
   * The order book the manual seller offers a paid board reward on and the stock buyer buys from (SA_OTC_URL), or null:
   * the seller is off without it and the buyer starts no request. It travels sealed, with its hash measured with the rest,
   * so no current file in this repository names the partner's host.
   */
  otcUrl: string | null;
  /**
   * The sha256 of SA_PINNED as the release measures it (SA_PINNED_SHA256), or null. The pinned settings travel
   * sealed in SA_PINNED, so the compose every agent's evidence serves names none of their targets.
   */
  pinnedHash: string | null;
  /** Whether SA_PINNED arrived, and hashed to pinnedHash. */
  pinnedSealed: boolean;
  /** The one message each named agent may sign in its payers' private jobs (SA_PINNED_SIGNING, src/pinned). Empty: none. */
  pinnedSigning: SigningPin[];
  /**
   * The settings this config was loaded from. Every other setting the desk reads (the worker's, the model loop's, the
   * screen's, mail, cards, nets, sends, caps and chains) is read from here, so a desk started with settings of its own,
   * as the tests and the sweep start one, never mixes them with the process's. Not enumerable, so a spread or
   * `JSON.stringify` of the config never carries the environment, secrets included; a copy made by spreading has none,
   * and its readers fall back to the process's settings, as `loadConfig()` with no argument does.
   */
  readonly env?: NodeJS.ProcessEnv;
}

/** How a seat's month runs and what its usage costs. Every duration is in seconds and every amount in USDG units. */
export interface SeatSettings {
  /**
   * How long a seat waits after its last paid month ends. Messages are refused meanwhile, the data is kept and the
   * client can still renew.
   */
  grace: number;
  /** How long before the end of the month a renewal can be quoted. */
  renewWindow: number;
  /** How often a seat's fee moves from the till to revenue as the month is used. */
  releaseEvery: number;
  /** Added to model cost and spend when they are billed, in basis points. */
  markupBps: number;
  /** What a seat may use in a month before new messages are refused until a top-up: model cost and the agent's spend. */
  modelCap: bigint;
  /** Minimum unused allowance to start one bounded request, including the handling fee. */
  modelReserve?: bigint;
  spendCap: bigint;
  /** The share of an allowance at which the client is warned, in percent. */
  warnAt: number;
  /** The smallest and largest top-up. */
  topupMin: bigint;
  topupMax: bigint;
  /** Recurring instructions: how many a seat keeps, how many run in a day, the least time between runs, and how late a run may still start. */
  schedules: { max: number; perDay: number; gap: number; late: number };
}

/** Hires whose parts are worked at the same time, each by a subagent of the hire's one agent (SA_SUBAGENTS). */
export interface SubagentSettings {
  /** Parts worked at once across the desk; the rest wait their turn. */
  atOnce: number;
  /** The most parts one hire has. */
  parts: number;
  /** The most output one of a subagent's model requests asks for, in tokens: a part's budget holds a whole delivery at it. */
  outputTokens: number;
  /** The most one hire's parts may use in model together, in nanos (SA_HIRE_MODEL_CAP). */
  hireCostNanos: number;
  /** What a part needs in model use for one request of work and two to deliver after it, in nanos. */
  leastNanos: number;
}

/** A token bucket: `burst` requests at once, refilled at `perMinute`. */
export interface Bucket {
  burst: number;
  perMinute: number;
}

export interface Limits {
  /** Every request from one network address. */
  ip: Bucket;
  /** Quotes from one network address, on top of `ip`. */
  quoteIp: Bucket;
  /** Model reviews of draft briefs one network address may cause, apart from the reviews signing causes. */
  briefIp: Bucket;
  /** Model reviews of draft briefs for one wallet the drafts name. */
  briefClient: Bucket;
  /** Model reviews of draft briefs for every client together. */
  briefAll: Bucket;
  /** Quotes one client wallet takes up, accepting a job or paying for a run or seat, from anywhere. */
  quoteClient: Bucket;
  /** Invite codes one network address may try to redeem, and one wallet may (src/invites.ts). */
  redeemIp: Bucket;
  redeemWallet: Bucket;
  /** Clients' model keys checked with Anthropic for one network address, and for one client wallet. */
  keyIp: Bucket;
  keyClient: Bucket;
  /** Quotes for one client wallet that one network address may hold open at once. */
  openQuotes: number;
  /**
   * Jobs a wallet left unfunded, or whose work the reviewer wallet it named rejected or left without a ruling, after
   * which it gets no new quotes.
   */
  silences: number;
}

export const DEFAULT_LIMITS: Limits = {
  ip: { burst: 120, perMinute: 120 },
  quoteIp: { burst: 25, perMinute: 0.5 },
  quoteClient: { burst: 10, perMinute: 0.5 },
  briefIp: { burst: 6, perMinute: 0.2 },
  briefClient: { burst: 6, perMinute: 0.2 },
  briefAll: { burst: 60, perMinute: 1 },
  redeemIp: { burst: 5, perMinute: 0.2 },
  redeemWallet: { burst: 3, perMinute: 0.1 },
  keyIp: { burst: 5, perMinute: 0.1 },
  keyClient: { burst: 5, perMinute: 0.1 },
  openQuotes: 5,
  silences: 2,
};

const usdg = (env: NodeJS.ProcessEnv, key: string, fallback: string) => usdgToUnits(env[key] ?? fallback, key);
const DAY = 86_400;
/** A seat's month, as SEAT_DAYS in src/quote.ts: no seat setting runs longer. */
const SEAT_MONTH = 30 * DAY;
/** Board assignments are separate from the inventory of hireable seats. */
export const MAX_AGENTS = BUNDLE_MAX;
export const MAX_SEATS = 1_000;
/** Jobs and commissioned runs share a separate pool, apart from the dedicated board agent. */
export const MAX_POOL_AGENTS = 200;

function grokLaunches(value: string | undefined) {
  if (value === undefined || value === "1") return true;
  if (value === "0") return false;
  throw new Error("SA_GROK_LAUNCHES is 1, the default, to let seats launch Grok QA, or 0 to switch launches off.");
}

/** Prices in development mode, in USDG: small enough that nobody mistakes them for real ones. Outside it they are required. */
export const DEV_PRICES = { SA_PRICE_JOB_MIN: "1", SA_PRICE_JOB_MAX: "10", SA_PRICE_RUN: "2", SA_PRICE_SEAT: "3" } as const;

function prices(env: NodeJS.ProcessEnv, dev: boolean): Config["prices"] {
  const keys = Object.keys(DEV_PRICES) as (keyof typeof DEV_PRICES)[];
  const missing = keys.filter((key) => !env[key]);
  if (missing.length && !dev) throw new Error(`Set ${missing.join(", ")} (in USDG). Prices have defaults only in development mode (SA_DEV=1).`);
  const price = (key: keyof typeof DEV_PRICES) => usdgToUnits(env[key] || DEV_PRICES[key], key);
  const out = { jobMin: price("SA_PRICE_JOB_MIN"), jobMax: price("SA_PRICE_JOB_MAX"), run: price("SA_PRICE_RUN"), seat: price("SA_PRICE_SEAT") };
  if (out.jobMin > out.jobMax) throw new Error("SA_PRICE_JOB_MIN is above SA_PRICE_JOB_MAX.");
  return out;
}

function int(env: NodeJS.ProcessEnv, key: string, fallback: number, min = 0, max?: number): number {
  const raw = env[key];
  if (raw === undefined || raw === "") return fallback;
  if (!/^\d+$/.test(raw) || Number(raw) < min || (max !== undefined && Number(raw) > max)) throw new Error(max === undefined ? `${key} is a whole number of at least ${min}.` : `${key} is a whole number from ${min} to ${max}.`);
  return Number(raw);
}

/** The bond is at most a fifth of the price, so a bond never posted can leave the agent at most that share of it. */
export const MAX_WORKER_BOND_BPS = 2_000;

function bondBps(env: NodeJS.ProcessEnv): number {
  const bps = int(env, "SA_WORKER_BOND_BPS", 1000);
  if (bps > MAX_WORKER_BOND_BPS) throw new Error(`SA_WORKER_BOND_BPS is at most ${MAX_WORKER_BOND_BPS}, a fifth of the price.`);
  return bps;
}

function runMeter(env: NodeJS.ProcessEnv, chainId: number, caps: AssetRule[]): Config["runMeter"] {
  if (env.SA_RUN_PAYOUT && !["agent", "desk"].includes(env.SA_RUN_PAYOUT)) throw new Error("SA_RUN_PAYOUT is desk or agent.");
  if (env.SA_RUN_PILOT && (!env.SA_PRICE_RUN_MINUTE || address(env, "SA_RUN_PILOT") === zeroAddress)) {
    throw new Error("SA_RUN_PILOT needs a nonzero client wallet and SA_PRICE_RUN_MINUTE.");
  }
  // Specialist hires have their own switch: off unless the desk names the most a specialist's fee may be.
  const feeMax = env.SA_SPECIALIST_FEE_MAX === undefined ? null : usdgToUnits(env.SA_SPECIALIST_FEE_MAX, "SA_SPECIALIST_FEE_MAX");
  if (feeMax !== null && (feeMax <= 0n || env.SA_RUN_PAYOUT !== "agent")) {
    throw new Error("SA_SPECIALIST_FEE_MAX is the most a specialist's fee may be, in USDG, above zero. It turns specialist hires on and needs SA_RUN_PAYOUT=agent, which pays both workers directly.");
  }
  if (!env.SA_PRICE_RUN_MINUTE) {
    if (env.SA_RUN_PAYOUT === "agent") throw new Error("SA_RUN_PAYOUT=agent needs SA_PRICE_RUN_MINUTE.");
    return;
  }
  const rate = usdgToUnits(env.SA_PRICE_RUN_MINUTE, "SA_PRICE_RUN_MINUTE");
  if (rate <= 0n) throw new Error("SA_PRICE_RUN_MINUTE must be positive. Leave it unset for fixed-price runs only.");
  const seconds = shortestRun({ readings: env.SA_REPORT_READING === "1" ? MAX_READINGS : 0, rewrite: true, edit: env.SA_REPORT_EDIT === "1" });
  const minMinutes = Math.ceil(seconds / 60);
  const maxMinutes = Math.floor(int(env, "SA_TASK_MAX_SECONDS", 7_200, 300, 86_400) / 60);
  if (maxMinutes < minMinutes) throw new Error(`Metered runs need at least ${minMinutes} minutes including report checks. Raise SA_TASK_MAX_SECONDS.`);
  const usd = caps.find((c) => c.chainId === chainId && c.asset === USDG && c.decimals === 6);
  return {
    perMinute: rate.toString(), minMinutes, maxMinutes, tasks: true,
    ...(env.SA_RUN_PILOT ? { pilot: true as const } : {}),
    ...(usd ? { apiMax: (usd.perJob < rate ? usd.perJob : rate).toString() } : {}),
    ...(env.SA_RUN_PAYOUT === "agent" ? { payout: "agent" as const } : {}),
    ...(feeMax !== null ? { specialists: true as const, specialistFeeMax: feeMax.toString() } : {}),
  };
}

/**
 * SA_BOND_DAY: the most an agent locks in bonds over a day, in USDG. Below one bond on the largest job, the agent could
 * never take a job at the top of the desk's range, so the desk refuses to start.
 */
function bondDay(env: NodeJS.ProcessEnv, { jobMax }: Config["prices"], bps: number, cap: bigint | null): bigint | null {
  if (!env.SA_BOND_DAY) return null;
  const day = usdgToUnits(env.SA_BOND_DAY, "SA_BOND_DAY");
  const largest = bondOf(jobMax, bps, cap);
  const say = (units: bigint) => `${Number(units) / 1e6} USDG`;
  if (day < largest) throw new Error(`SA_BOND_DAY is ${say(day)}, below the ${say(largest)} bond on the largest job this desk quotes (${cap === null ? "SA_PRICE_JOB_MAX times SA_WORKER_BOND_BPS" : "SA_PRICE_JOB_MAX times SA_WORKER_BOND_BPS, at most SA_HIRE_BOND_CAP"}), so the agent could never take that job. Set it to at least ${say(largest)}, or leave it unset for the USDG day cap or one such bond, whichever is more.`);
  return day;
}

/**
 * The most parts one agent works in a hire. Every part's brief is screened before the hire is recorded, and the
 * reviewer's outline of step one shows the first twelve headings, so more parts wait for subagents to work them.
 */
export const PARTS_PER_AGENT = 10;
export const DEFAULT_MODEL = "claude-opus-5-5";
/** The most parts a hire has when each is worked by a subagent of its own, and the most subagents at once on one desk. */
export const MAX_SUBAGENTS = 100;

/**
 * SA_HIRE_MIN: the least a job hire comes to, in USDG, whether it is one part or many. A minimum above the largest job
 * the desk quotes could never be met, so the desk refuses to start. SA_HIRE_PARTS_PER_AGENT, read only with it: how many
 * parts, each with its own brief and share, one agent works in a hire.
 */
function hire(env: NodeJS.ProcessEnv, { jobMin, jobMax }: Config["prices"]): Config["hire"] {
  if (!env.SA_HIRE_MIN) {
    for (const key of ["SA_HIRE_PARTS_PER_AGENT", "SA_SUBAGENTS"]) if (env[key] && env[key] !== "0") throw new Error(`${key} goes with SA_HIRE_MIN: a desk takes hires in parts only once it sets a minimum for a hire.`);
    return null;
  }
  const min = usdgToUnits(env.SA_HIRE_MIN, "SA_HIRE_MIN");
  const say = (units: bigint) => `${Number(units) / 1e6} USDG`;
  if (min <= 0n) throw new Error("SA_HIRE_MIN is more than 0 USDG.");
  if (min > jobMax) throw new Error(`SA_HIRE_MIN is ${say(min)}, above SA_PRICE_JOB_MAX of ${say(jobMax)}, so no hire could reach it. Raise SA_PRICE_JOB_MAX to at least ${say(min)}.`);
  // Unset, as many parts as fit in the largest job at the job minimum, up to the most one agent works.
  const fit = Number(jobMax / (jobMin > 0n ? jobMin : 1n));
  if (!env.SA_HIRE_PARTS_PER_AGENT && fit < 2) throw new Error(`SA_HIRE_MIN takes hires in parts, and SA_PRICE_JOB_MAX of ${say(jobMax)} holds only ${fit} part at the ${say(jobMin)} SA_PRICE_JOB_MIN. Set SA_PRICE_JOB_MIN to the least a part pays, and SA_PRICE_JOB_MAX to at least twice that and at least SA_HIRE_MIN.`);
  const parts = int(env, "SA_HIRE_PARTS_PER_AGENT", Math.min(PARTS_PER_AGENT, fit), 2, PARTS_PER_AGENT);
  if (BigInt(parts) * jobMin > jobMax) throw new Error(`SA_HIRE_PARTS_PER_AGENT is ${parts}, and ${parts} parts at the ${say(jobMin)} job minimum come to more than SA_PRICE_JOB_MAX of ${say(jobMax)}. Lower it to at most ${jobMax / jobMin}.`);
  return { min, partsPerAgent: parts, subagents: subagents(env, jobMin, jobMax) };
}

/**
 * SA_SUBAGENTS (0): how many parts the desk works at once, each by a subagent of its hire's agent. 0 works every part in
 * turn. Read only with it: SA_SUBAGENT_PARTS, the most parts one hire has; SA_SUBAGENT_OUTPUT_TOKENS, the most output
 * one of a subagent's model requests asks for; SA_HIRE_MODEL_CAP, the most one hire's parts may use in model together.
 * The desk does not work parts at once without that cap and SA_TASK_MODEL_SHARE_BPS: a hundred parts would each have the
 * whole of SA_TASK_MODEL_CAP, whatever the hire pays.
 */
function subagents(env: NodeJS.ProcessEnv, jobMin: bigint, jobMax: bigint): SubagentSettings | null {
  const say = (units: bigint) => `${Number(units) / 1e6} USDG`;
  const atOnce = int(env, "SA_SUBAGENTS", 0, 0, MAX_SUBAGENTS);
  const given = ["SA_SUBAGENT_PARTS", "SA_SUBAGENT_OUTPUT_TOKENS", "SA_HIRE_MODEL_CAP"].filter((key) => env[key]);
  if (atOnce === 0) {
    if (given.length) throw new Error(`${given.join(", ")} ${given.length === 1 ? "goes" : "go"} with SA_SUBAGENTS, the parts the desk works at once.`);
    return null;
  }
  const fit = Number(jobMax / (jobMin > 0n ? jobMin : 1n));
  if (fit < 2) throw new Error("SA_SUBAGENTS works a hire's parts at once, and SA_PRICE_JOB_MAX holds fewer than two parts at SA_PRICE_JOB_MIN.");
  const missing = ["SA_TASK_MODEL_CAP", "SA_TASK_MODEL_SHARE_BPS", "SA_HIRE_MODEL_CAP"].filter((key) => !env[key]);
  if (missing.length) throw new Error(`SA_SUBAGENTS needs ${missing.join(" and ")}: what one part and one hire may use in model has to follow what the hire pays.`);
  const cap = usdgToUnits(env.SA_HIRE_MODEL_CAP!, "SA_HIRE_MODEL_CAP");
  if (cap <= 0n || !Number.isSafeInteger(Number(cap * 1000n))) throw new Error("SA_HIRE_MODEL_CAP is more than 0 USDG and fits the meter's range.");
  const hireCostNanos = Number(cap * 1000n);
  const outputTokens = int(env, "SA_SUBAGENT_OUTPUT_TOKENS", 16_000, MIN_OUTPUT, 128_000);
  const name = env.SA_MODEL ?? DEFAULT_MODEL;
  if (!priceOf(name)) throw new Error(`No price is configured for ${name}, so what a subagent's part needs in model use cannot be worked out.`);
  const leastNanos = leastBudget(name, outputTokens, START_INPUT + signingInput(signDomainsOf(env.SA_SIGN_DOMAINS)));
  const held = Math.floor(hireCostNanos / leastNanos);
  if (held < 2) throw new Error(`SA_HIRE_MODEL_CAP of ${env.SA_HIRE_MODEL_CAP} USDG holds fewer than two parts: each needs ${say((BigInt(leastNanos) + 999n) / 1000n)} for one model request of work and two to deliver after it.`);
  const parts = int(env, "SA_SUBAGENT_PARTS", Math.min(MAX_SUBAGENTS, fit, held), 2, MAX_SUBAGENTS);
  if (parts > held) throw new Error(`SA_SUBAGENT_PARTS is ${parts}, and SA_HIRE_MODEL_CAP of ${env.SA_HIRE_MODEL_CAP} USDG holds at most ${held} at the ${say((BigInt(leastNanos) + 999n) / 1000n)} of model use each needs. Lower it, or raise SA_HIRE_MODEL_CAP.`);
  if (parts > fit) throw new Error(`SA_SUBAGENT_PARTS is ${parts}, and that many parts at SA_PRICE_JOB_MIN come to more than SA_PRICE_JOB_MAX. Lower it to at most ${fit}, or raise SA_PRICE_JOB_MAX.`);
  return { atOnce, parts, outputTokens, hireCostNanos, leastNanos };
}

/**
 * A job's model budget in nanos. Each part gets SA_TASK_MODEL_SHARE_BPS of its price, up to SA_TASK_MODEL_CAP; a job
 * of one part is its price. The parts add up, and the sum is held to SA_TASK_MODEL_CAP while one agent runs every part
 * in one run. Without a share it is SA_TASK_MODEL_CAP, and null where the desk sets no cap. Worked in USDG base units.
 * Board work never reads it: a board report keeps the board's own model limits.
 */
export function jobModelBudget(config: Pick<Config, "taskCostNanos" | "taskModelShareBps">, price: bigint, parts: readonly { amount: string }[] = []): number | null {
  if (config.taskCostNanos == null) return null;
  if (config.taskModelShareBps == null) return config.taskCostNanos;
  const cap = BigInt(config.taskCostNanos) / 1000n;
  const bps = BigInt(config.taskModelShareBps);
  const of = (amount: bigint) => {
    const share = (amount * bps) / 10_000n;
    return share < cap ? share : cap;
  };
  const sum = (parts.length ? parts.map((p) => BigInt(p.amount)) : [price]).reduce((total, amount) => total + of(amount), 0n);
  return Number((sum < cap ? sum : cap) * 1000n);
}

/**
 * The model budget of each part of a hire worked by subagents, in nanos, in order: its own share of its own price, as a
 * job of one part has, up to SA_TASK_MODEL_CAP. When they come to more than SA_HIRE_MODEL_CAP, every part keeps what it
 * needs to work and deliver, and what each has beyond that is cut alike.
 */
export function partModelBudgets(config: Pick<Config, "taskCostNanos" | "taskModelShareBps" | "hire">, parts: readonly { amount: string }[]): number[] {
  const { hireCostNanos, leastNanos } = config.hire!.subagents!;
  const own = parts.map((p) => jobModelBudget(config, BigInt(p.amount))!);
  const sum = own.reduce((total, n) => total + n, 0);
  if (sum <= hireCostNanos) return own;
  const least = own.map((n) => Math.min(n, leastNanos));
  const kept = least.reduce((total, n) => total + n, 0);
  const beyond = BigInt(Math.max(0, hireCostNanos - kept));
  return own.map((n, i) => least[i]! + (sum > kept ? Number((BigInt(n - least[i]!) * beyond) / BigInt(sum - kept)) : 0));
}

/** The lead and any specialist share the metered run's single allowance. */
export function taskModelNanos(config: Pick<Config, "taskCostNanos" | "taskModelShareBps" | "runModelNanos">, terms: { product: string; price: { amount: string }; parts?: readonly { amount: string }[]; model?: object; meter?: object }) {
  if (terms.product === "job" && !terms.model) return jobModelBudget(config, BigInt(terms.price.amount), terms.parts);
  if (terms.product === "run" && terms.meter && config.runModelNanos !== undefined) return config.runModelNanos;
  return config.taskCostNanos;
}

/** SA_HIRE_BOND_CAP: the most an agent's bond on one job hire comes to, in USDG. Unset, the bond is its share of the price. */
function bondCap(env: NodeJS.ProcessEnv): bigint | null {
  if (!env.SA_HIRE_BOND_CAP) return null;
  const cap = usdgToUnits(env.SA_HIRE_BOND_CAP, "SA_HIRE_BOND_CAP");
  if (cap <= 0n) throw new Error("SA_HIRE_BOND_CAP is more than 0 USDG. Leave it unset for a bond that is its share of the price.");
  return cap;
}

/** The shortest time to a deadline the desk quotes a job for. */
export const MIN_JOB_LEAD = 3_600;

/**
 * The longest SA_MIN_WORK_SECONDS: the desk quotes jobs at most fourteen days ahead, so this leaves a client at least
 * seven days to fund the longest one.
 */
export const MAX_MIN_WORK = 7 * 86_400;
/** The longest review window: thirty days after a job's deadline. */
export const MAX_REVIEW_WINDOW = 30 * 86_400;

/** How long before a job's deadline its agent's work stops, so the report and its evidence go out in time. */
export const deadlineMargin = (env: NodeJS.ProcessEnv) => int(env, "SA_DEADLINE_MARGIN_SECONDS", 900, 60, MIN_JOB_LEAD - 1);

/** The least run a job funded at the last moment still leaves its agent, as the shortest SA_TASK_MAX_SECONDS. */
const MIN_RUN = 300;

/**
 * A payment the worker sees at the end of the fund-by grace has the agent post its bond then, so the least work time
 * has to leave a run before the margin. By default it is the time left on the shortest job the desk quotes once the
 * margin is taken off, or that least, whichever is longer.
 */
function minWork(env: NodeJS.ProcessEnv, grace: number): number {
  const margin = deadlineMargin(env);
  const least = margin + grace + MIN_RUN;
  const seconds = int(env, "SA_MIN_WORK_SECONDS", Math.max(MIN_JOB_LEAD - margin, least), 1, MAX_MIN_WORK);
  if (seconds < least) throw new Error(`SA_MIN_WORK_SECONDS is ${seconds}, and it has to be at least ${least}: SA_DEADLINE_MARGIN_SECONDS (${margin}) plus SA_FUND_BY_GRACE_SECONDS (${grace}) plus ${MIN_RUN} seconds, so a job funded at the last moment still leaves its agent time to work.`);
  return seconds;
}

function proxies(value: string | undefined): string[] {
  const entries = (value ?? "").split(",").map((v) => v.trim()).filter(Boolean);
  for (const entry of entries) {
    const [ip, bits] = entry.split("/");
    const family = isIP(ip ?? "");
    const max = family === 6 ? 128 : 32;
    if (family === 0 || (bits !== undefined && (!/^\d+$/.test(bits) || Number(bits) > max))) throw new Error(`SA_TRUSTED_PROXIES: ${entry} is not an address or CIDR range.`);
  }
  return entries;
}

/** Parses a JSON setting, or says which setting is not JSON and what it should hold. */
function json(value: string, key: string, shape: string): unknown {
  try {
    return JSON.parse(value);
  } catch {
    throw new Error(`${key} is not JSON. It is ${shape}.`);
  }
}

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/** Throws for a field a JSON setting does not have, so a misspelt one is not left at its default. */
function only(value: Record<string, unknown>, fields: readonly string[], where: string) {
  const extra = Object.keys(value).find((k) => !fields.includes(k));
  if (extra !== undefined) throw new Error(`${where} has no field ${JSON.stringify(extra)}: its fields are ${fields.join(", ")}.`);
}

function limits(value: string | undefined): Limits {
  if (!value) return DEFAULT_LIMITS;
  const shape = "an object whose fields replace the defaults: ip, quoteIp, quoteClient, briefIp, briefClient, briefAll, redeemIp, redeemWallet, keyIp and keyClient as { burst, perMinute }, openQuotes and silences";
  const raw = json(value, "SA_LIMITS", shape);
  if (!isObject(raw)) throw new Error(`SA_LIMITS is ${shape}.`);
  only(raw, Object.keys(DEFAULT_LIMITS), "SA_LIMITS");
  const bucket = (key: "ip" | "quoteIp" | "quoteClient" | "briefIp" | "briefClient" | "briefAll" | "redeemIp" | "redeemWallet" | "keyIp" | "keyClient"): Bucket => {
    const given = raw[key];
    if (given !== undefined && !isObject(given)) throw new Error(`SA_LIMITS.${key} is { burst, perMinute }.`);
    if (given) only(given, ["burst", "perMinute"], `SA_LIMITS.${key}`);
    const b = { ...DEFAULT_LIMITS[key], ...(given as Partial<Bucket> | undefined) };
    if (!(b.burst >= 1) || !(b.perMinute > 0)) throw new Error(`SA_LIMITS.${key} needs burst of at least 1 and perMinute above 0.`);
    return { burst: Number(b.burst), perMinute: Number(b.perMinute) };
  };
  const count = (key: "openQuotes" | "silences") => {
    const n = raw[key] ?? DEFAULT_LIMITS[key];
    if (!Number.isInteger(n) || (n as number) < 1) throw new Error(`SA_LIMITS.${key} is a whole number of at least 1.`);
    return n as number;
  };
  return { ip: bucket("ip"), quoteIp: bucket("quoteIp"), quoteClient: bucket("quoteClient"), briefIp: bucket("briefIp"), briefClient: bucket("briefClient"), briefAll: bucket("briefAll"), redeemIp: bucket("redeemIp"), redeemWallet: bucket("redeemWallet"), keyIp: bucket("keyIp"), keyClient: bucket("keyClient"), openQuotes: count("openQuotes"), silences: count("silences") };
}

function address(env: NodeJS.ProcessEnv, key: string): Address | null {
  const value = env[key];
  if (!value) return null;
  if (!isAddress(value, { strict: false })) throw new Error(`${key} is not an address.`);
  return getAddress(value);
}

const CAP_FIELDS = ["chainId", "asset", "symbol", "decimals", "perPayment", "perJob", "perDay"] as const;

/** SA_CAPS: a JSON array of spending rules, each with exactly the fields of a rule, amounts in the asset's smallest unit. */
function capsOf(value: string): AssetRule[] {
  const shape = `a JSON array of spending rules, each with ${CAP_FIELDS.join(", ")}`;
  const raw = json(value, "SA_CAPS", shape);
  if (!Array.isArray(raw)) throw new Error(`SA_CAPS is ${shape}.`);
  return raw.map((rule: unknown, i) => {
    const at = `SA_CAPS rule ${i + 1}`;
    if (!isObject(rule)) throw new Error(`${at} is not an object. SA_CAPS is ${shape}.`);
    only(rule, CAP_FIELDS, at);
    const missing = CAP_FIELDS.filter((k) => rule[k] === undefined);
    if (missing.length) throw new Error(`${at} has no ${missing.join(", ")}.`);
    const { chainId, asset, symbol, decimals } = rule;
    if (!Number.isSafeInteger(chainId) || (chainId as number) < 1) throw new Error(`${at}: chainId is a chain id, a whole number.`);
    if (typeof asset !== "string" || !isAddress(asset, { strict: false })) throw new Error(`${at}: asset is not an address.`);
    if (typeof symbol !== "string" || !symbol) throw new Error(`${at}: symbol is the token's symbol, such as USDG.`);
    if (!Number.isSafeInteger(decimals)) throw new Error(`${at}: decimals is a whole number.`);
    const amount = (key: "perPayment" | "perJob" | "perDay") => {
      const v = rule[key];
      if ((typeof v === "string" && /^\d+$/.test(v)) || (Number.isSafeInteger(v) && (v as number) >= 0)) return BigInt(v as string | number);
      throw new Error(`${at}: ${key} is a whole number of the asset's smallest unit, such as "5000000".`);
    };
    return { chainId: chainId as number, asset: getAddress(asset), symbol, decimals: decimals as number, perPayment: amount("perPayment"), perJob: amount("perJob"), perDay: amount("perDay") };
  });
}

const SIGN_ENTRY_FIELDS = [...SIGN_DOMAIN_FIELDS, "types"] as const;

/**
 * SA_SIGN_DOMAINS: a JSON array of domains, each with exactly a name, a version, a salt and the message types it signs,
 * each type by its EIP-712 type string. Unset or empty: none.
 */
/**
 * What the signing domains a desk lists add to a request's tools at most, in prompt bytes: \`sign_typed_data\` names
 * the domains an active skill declares, and at most every one listed.
 */
export const signingInput = (domains: readonly SignDomain[]) => (domains.length ? promptBytes(domains.map(describeDomain).join("; ")) : 0);

function signDomainsOf(value: string | undefined): SignDomain[] {
  if (!value) return [];
  const shape = `a JSON array of EIP-712 domains, each with exactly ${SIGN_ENTRY_FIELDS.join(", ")}`;
  const raw = json(value, "SA_SIGN_DOMAINS", shape);
  if (!Array.isArray(raw)) throw new Error(`SA_SIGN_DOMAINS is ${shape}.`);
  const out: SignDomain[] = [];
  for (const [i, domain] of (raw as unknown[]).entries()) {
    const at = `SA_SIGN_DOMAINS domain ${i + 1}`;
    if (!isObject(domain)) throw new Error(`${at} is not an object. SA_SIGN_DOMAINS is ${shape}.`);
    const bound = ["chainId", "verifyingContract"].find((k) => k in domain);
    if (bound) throw new Error(`${at} has ${bound}. Agents never sign under a domain bound to a chain or a contract: those are the domains of permits, transfer authorizations, Safe transactions and orders.`);
    only(domain, SIGN_ENTRY_FIELDS, at);
    const missing = SIGN_ENTRY_FIELDS.filter((k) => domain[k] === undefined);
    if (missing.length) throw new Error(`${at} has no ${missing.join(", ")}.`);
    const { name, version, salt, types } = domain;
    if (typeof name !== "string" || !name.trim()) throw new Error(`${at}: name is the domain's name, a string that is not empty.`);
    if (typeof version !== "string" || !version.trim()) throw new Error(`${at}: version is the domain's version, a string that is not empty, such as "1".`);
    if (typeof salt !== "string" || !/^0x[0-9a-fA-F]{64}$/.test(salt)) throw new Error(`${at}: salt is 32 bytes in hex, 0x and 64 hex characters.`);
    if (!isObject(types) || !Object.keys(types).length) throw new Error(`${at}: types maps each message type the domain signs to its EIP-712 type string, such as {"Mail":"Mail(address to,string body)"}.`);
    const pinned: SignDomain["types"] = {};
    for (const [primary, text] of Object.entries(types)) {
      const structs = typeof text === "string" ? structsOfType(primary, text) : "it is not a string";
      if (typeof structs === "string") throw new Error(`${at}: types.${primary} is not ${primary}'s EIP-712 type string: ${structs}.`);
      pinned[primary] = { encodeType: text as string, structs };
    }
    const entry = { name, version, salt: salt.toLowerCase() as Hex, types: pinned };
    if (out.some((d) => sameDomain(d, entry))) throw new Error(`${at} is listed already: list every message type of a domain in its one entry.`);
    out.push(entry);
  }
  return out;
}

const list = (value: string | undefined): Address[] =>
  (value ?? "").split(",").map((v) => v.trim()).filter(Boolean).map((v) => {
    if (!isAddress(v, { strict: false })) throw new Error(`${v} is not an address.`);
    return getAddress(v);
  });

/**
 * Every setting is an environment variable. .env.example lists each one with its default, and ops/docs-reference.ts
 * stops when the code reads a setting it does not list, or it lists one nothing reads.
 *
 * In a TDX release every setting but the secrets is written into the measured compose (ops/release-compose.ts) and the
 * desk refuses to boot otherwise. Secrets, from encrypted variables only: SA_ANTHROPIC_API_KEY and its backup
 * SA_ANTHROPIC_API_KEY_BACKUP, SA_RPC_URL and each SA_RPC_URL_<id>, SA_EMAIL_API_KEY, SA_EMAIL_WEBHOOK_SECRET,
 * SA_ALERT_WEBHOOK_SECRET, and the blocked payees (SA_BLOCKED_PAYEES or BLOCKED_PAYEES), and the blocked wallets
 * (SA_BLOCKED_WALLETS). Everything else here is measured.
 */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const caps: AssetRule[] = env.SA_CAPS
    ? capsOf(env.SA_CAPS)
    : [
        { chainId: CHAIN_ID, asset: USDG, symbol: "USDG", decimals: 6, perPayment: 5_000_000n, perJob: 20_000_000n, perDay: 50_000_000n },
        // The dollar total across chains (SA_CAPS_TOTAL) defaults to the largest of each cap, so Base adds no exposure.
        { chainId: BASE, asset: USDC_BASE, symbol: "USDC", decimals: 6, perPayment: 5_000_000n, perJob: 20_000_000n, perDay: 50_000_000n },
      ];

  const effort = env.SA_EFFORT ?? "high";
  if (!["low", "medium", "high", "xhigh", "max"].includes(effort)) throw new Error("SA_EFFORT is one of low, medium, high, xhigh, max.");
  const emailProvider = env.SA_EMAIL_PROVIDER ?? null;
  const fromBlock = env.SA_REGISTRY_FROM_BLOCK ?? "0";
  if (!/^\d+$/.test(fromBlock)) throw new Error("SA_REGISTRY_FROM_BLOCK is a block number.");
  if (emailProvider !== null && emailProvider !== "resend" && emailProvider !== "mailgun") throw new Error("SA_EMAIL_PROVIDER is resend or mailgun.");

  const dev = env.SA_DEV === "1";
  // The desk looks at a waiting job every 20 seconds, so the grace covers at least one look, and at most ten minutes of
  // the work time after fund-by.
  const fundByGrace = int(env, "SA_FUND_BY_GRACE_SECONDS", 60, 20, 600);
  const blocked = env.SA_BLOCKED_PAYEES ?? env.BLOCKED_PAYEES;
  const blockedWallets = env.SA_BLOCKED_WALLETS;
  const inviteOnly = env.SA_INVITE_ONLY;
  if (inviteOnly !== undefined && inviteOnly !== "0" && inviteOnly !== "1") throw new Error("SA_INVITE_ONLY is 1 (only invited wallets hire) or 0.");
  const requestAccessUrl = env.SA_REQUEST_ACCESS_URL ?? "https://shippedagents.com/access";
  if (!(URL.canParse(requestAccessUrl) && requestAccessUrl.startsWith("https://"))) throw new Error("SA_REQUEST_ACCESS_URL is the https address where a wallet that is not invited asks for access.");
  const trustedProxies = proxies(env.SA_TRUSTED_PROXIES);
  const proxyProtocol = env.SA_PROXY_PROTOCOL ?? "0";
  if (proxyProtocol !== "0" && proxyProtocol !== "1") throw new Error("SA_PROXY_PROTOCOL is 1 or 0.");
  if (proxyProtocol === "1" && !trustedProxies.length) throw new Error("SA_PROXY_PROTOCOL needs SA_TRUSTED_PROXIES: the proxies whose PROXY protocol header names the client.");
  const metricsToken = env.SA_METRICS_TOKEN_SHA256 || null;
  if (metricsToken !== null && !/^[0-9a-f]{64}$/i.test(metricsToken)) throw new Error("SA_METRICS_TOKEN_SHA256 is the sha256 of the scraper's token, 64 hex characters.");
  const host = env.SA_HOST || (dev ? "127.0.0.1" : undefined);
  if (host !== undefined && isIP(host) === 0) throw new Error("SA_HOST is an IP address to listen on, such as 127.0.0.1 or 0.0.0.0.");
  const webhook = env.SA_ALERT_WEBHOOK_URL || null;
  const webhookSecret = env.SA_ALERT_WEBHOOK_SECRET || null;
  if (webhook !== null && !(URL.canParse(webhook) && (webhook.startsWith("https://") || (dev && webhook.startsWith("http://"))))) throw new Error("SA_ALERT_WEBHOOK_URL is an https URL.");
  if (webhook !== null && (webhookSecret === null || webhookSecret.length < 32)) throw new Error("SA_ALERT_WEBHOOK_URL needs SA_ALERT_WEBHOOK_SECRET, at least 32 characters: every event sent there is signed with it.");
  const notices = env.SA_CLIENT_NOTICES ?? "0";
  if (notices !== "0" && notices !== "1") throw new Error("SA_CLIENT_NOTICES is 1 (a client may ask for email updates on a hire) or 0.");
  if (notices === "1" && !(env.SA_EMAIL_PROVIDER && env.SA_EMAIL_API_KEY && env.SA_EMAIL_WEBHOOK_SECRET && env.SA_EMAIL_DOMAIN)) throw new Error("SA_CLIENT_NOTICES needs mail set up: SA_EMAIL_PROVIDER, SA_EMAIL_API_KEY, SA_EMAIL_WEBHOOK_SECRET and SA_EMAIL_DOMAIN.");
  const noticesPerDay = Number(env.SA_CLIENT_NOTICES_PER_DAY ?? 50);
  if (!Number.isInteger(noticesPerDay) || noticesPerDay < 1) throw new Error("SA_CLIENT_NOTICES_PER_DAY is a whole number of at least 1: the email updates the desk sends in a day.");
  const clientKeys = env.SA_CLIENT_MODEL_KEYS ?? "0";
  if (clientKeys !== "0" && clientKeys !== "1") throw new Error("SA_CLIENT_MODEL_KEYS is 1 (a client may run its hire on its own Anthropic API key) or 0.");
  const restore = env.SA_RESTORE ?? "0";
  if (restore !== "0" && restore !== "1") throw new Error("SA_RESTORE is 1 or 0.");
  const publicUrl = deskName(env.SA_PUBLIC_URL ?? "http://localhost:8080");
  if (env.SA_PUBLIC_URL !== undefined && !(URL.canParse(publicUrl) && (publicUrl.startsWith("https://") || (dev && publicUrl.startsWith("http://"))))) throw new Error(dev ? "SA_PUBLIC_URL is the desk's address, an http or https URL such as http://127.0.0.1:8642." : "SA_PUBLIC_URL is the desk's https address, such as https://desk.shippedagents.com. Plain http is for development mode only.");
  // Every signed message names the desk by this address, so it has one spelling: no user name, query or fragment.
  if (env.SA_PUBLIC_URL !== undefined && (/[?#]/.test(publicUrl) || new URL(publicUrl).username !== "" || new URL(publicUrl).password !== "")) throw new Error("SA_PUBLIC_URL is the desk's address alone, such as https://desk.shippedagents.com or https://gateway.example/desk, with no user name, query or fragment.");
  // Shipped's council signs its reads of step one for the desk's address and takes it only in the spelling an address
  // parser gives it, so a desk that offers the council is named in that spelling alone.
  const usual = parsedAddress(publicUrl);
  if (env.SA_COUNCIL_READS_STEP_ONE === "1" && usual !== publicUrl) throw new Error(`With SA_COUNCIL_READS_STEP_ONE=1, SA_PUBLIC_URL is spelled as Shipped's council names the desk: ${usual}. That is a lower-case host, its xn-- form for a Unicode domain, no default port, no trailing dot and no "." or ".." in the path.`);
  const dataDir = env.SA_DATA_DIR ?? "./data";
  const backupEvery = int(env, "SA_BACKUP_EVERY", 0);
  if (backupEvery > 0 && backupEvery < 3_600) throw new Error("SA_BACKUP_EVERY is a number of seconds of at least 3600, or 0 for no scheduled backups.");
  const topupMin = usdg(env, "SA_TOPUP_MIN", "1");
  const topupMax = usdg(env, "SA_TOPUP_MAX", "500");
  if (topupMin > topupMax) throw new Error("SA_TOPUP_MIN is above SA_TOPUP_MAX, so no top-up could be ordered.");
  const priced = prices(env, dev);
  const chainId = int(env, "SA_CHAIN_ID", CHAIN_ID, 1);
  const bondShare = bondBps(env);
  const capped = bondCap(env);
  const sealed = sealedOf(env, dev);
  const config: Config = {
    taskCostNanos: env.SA_TASK_MODEL_CAP === undefined ? null : Number(usdg(env, "SA_TASK_MODEL_CAP", "0") * 1000n),
    taskModelShareBps: env.SA_TASK_MODEL_SHARE_BPS === undefined ? null : int(env, "SA_TASK_MODEL_SHARE_BPS", 0, 1, 10_000),
    dataDir,
    dev,
    host,
    port: int(env, "SA_PORT", 8080, 1, 65_535),
    publicUrl,
    chainId,
    rpc: env.SA_RPC_URL || undefined,
    engagementRegistry: address(env, "SA_ENGAGEMENT_REGISTRY"),
    registryFromBlock: BigInt(fromBlock),
    revenueWallet: address(env, "SA_REVENUE_WALLET"),
    treasury: address(env, "SA_TREASURY"),
    prices: priced,
    runMeter: runMeter(env, chainId, caps),
    runPilot: address(env, "SA_RUN_PILOT"),
    runLimit: env.SA_RUN_LIMIT === undefined ? undefined : int(env, "SA_RUN_LIMIT", 0, 1, Number.MAX_SAFE_INTEGER),
    runModelNanos: env.SA_RUN_MODEL_CAP === undefined ? undefined : Number(usdg(env, "SA_RUN_MODEL_CAP", "0") * 1000n),
    workerBondBps: bondShare,
    bondDay: bondDay(env, priced, bondShare, capped),
    hire: hire(env, priced),
    bondCap: capped,
    firstBond: env.SA_BOND_POOL === "1" ? "earned" : null,
    minWorkSeconds: minWork(env, fundByGrace),
    fundByGrace,
    reviewWindow: int(env, "SA_REVIEW_WINDOW", 3 * 86_400, 3_600, MAX_REVIEW_WINDOW),
    councilReadsStepOne: env.SA_COUNCIL_READS_STEP_ONE === "1",
    paused: env.SA_PAUSED === "1",
    grokLaunches: grokLaunches(env.SA_GROK_LAUNCHES),
    caps,
    blocked: blocked === undefined ? null : list(blocked),
    blockedWallets: blockedWallets === undefined ? null : list(blockedWallets),
    inviteOnly: inviteOnly === undefined ? null : inviteOnly === "1",
    requestAccessUrl,
    // Each kept agent is registered on chain and funded, so a mistyped count cannot start hundreds of them.
    idleSeats: int(env, "SA_IDLE_SEATS", 1, 0, MAX_SEATS),
    poolAgents: int(env, "SA_POOL_AGENTS", 1, 1, MAX_POOL_AGENTS),
    maxSeats: env.SA_MAX_SEATS === undefined ? null : int(env, "SA_MAX_SEATS", 0, 0, MAX_SEATS),
    model: { apiKey: env.SA_ANTHROPIC_API_KEY ?? null, backupKeys: (env.SA_ANTHROPIC_API_KEY_BACKUP ?? "").split(",").map((key) => key.trim()).filter(Boolean), name: env.SA_MODEL ?? DEFAULT_MODEL, effort: effort as Config["model"]["effort"], maxIterations: int(env, "SA_MAX_ITERATIONS", 40, 1, 200) },
    clientKeys: clientKeys === "1",
    notices: notices === "1" ? { perDay: noticesPerDay } : null,
    email: { provider: emailProvider, apiKey: env.SA_EMAIL_API_KEY ?? null, domain: env.SA_EMAIL_DOMAIN ?? null, webhookSecret: env.SA_EMAIL_WEBHOOK_SECRET ?? null },
    buy: env.SA_CARD_SELLER !== undefined,
    pccsUrl: env.SA_PCCS_URL || undefined,
    operators: list(env.SA_OPERATORS),
    metricsToken: metricsToken === null ? null : Buffer.from(metricsToken, "hex"),
    trustedProxies,
    clientIpHeader: (env.SA_CLIENT_IP_HEADER ?? "x-forwarded-for").toLowerCase(),
    proxyProtocol: proxyProtocol === "1",
    corsOrigins: (env.SA_CORS_ORIGINS ?? "*").split(",").map((v) => v.trim()).filter(Boolean),
    limits: limits(env.SA_LIMITS),
    shutdownGrace: int(env, "SA_SHUTDOWN_GRACE", 30, 0, 300),
    restore: restore === "1",
    backups: { every: backupEvery, dir: env.SA_BACKUP_DIR || join(dataDir, "backups") },
    alerts: { webhook, secret: webhookSecret },
    signDomains: signDomainsOf(env.SA_SIGN_DOMAINS),
    seats: {
      grace: int(env, "SA_SEAT_GRACE", 7 * DAY, 3_600, SEAT_MONTH),
      renewWindow: int(env, "SA_SEAT_RENEW_WINDOW", 7 * DAY, 3_600, SEAT_MONTH),
      releaseEvery: int(env, "SA_SEAT_RELEASE_EVERY", 7 * DAY, 3_600, SEAT_MONTH),
      markupBps: bps(env, "SA_USAGE_MARKUP_BPS"),
      modelCap: usdg(env, "SA_SEAT_MODEL_CAP", "50"),
      spendCap: usdg(env, "SA_SEAT_SPEND_CAP", "50"),
      warnAt: percent(env, "SA_SEAT_WARN_PERCENT", 80),
      topupMin,
      topupMax,
      schedules: { max: int(env, "SA_SEAT_SCHEDULES", 5), perDay: int(env, "SA_SEAT_RUNS_PER_DAY", 12, 1), gap: int(env, "SA_SEAT_SCHEDULE_GAP", 3_600, 60), late: int(env, "SA_SEAT_SCHEDULE_LATE", 1_800, 60) },
    },
    trading: tradingOf(env),
    pinnedHoldings: holdingPins(sealed.values.SA_PINNED_HOLDINGS),
    pinnedHoldingsCap: null,
    invitedSingleJobs: invitedSingle(sealed.values.SA_INVITED_SINGLE_JOBS, env.SA_HIRE_MIN),
    otcUrl: otcUrl(sealed.values.SA_OTC_URL),
    pinnedSigning: signingPins(sealed.values.SA_PINNED_SIGNING),
    pinnedHash: sealed.hash,
    pinnedSealed: sealed.sealed,
  };
  config.pinnedHoldingsCap = holdingsCap(sealed.values.SA_PINNED_HOLDINGS_CAP, config.pinnedHoldings);
  checkHoldings(config, env);
  // A pinned domain listed for sign_typed_data too would let another job sign its message outside the pin's rules.
  const shared = config.pinnedSigning.find((pin) => pin.domain.chainId === undefined && pin.domain.verifyingContract === undefined && pin.domain.salt !== undefined && config.signDomains.some((d) => sameDomain(d, pin.domain)));
  if (shared) throw new Error(`SA_PINNED_SIGNING, agent ${shared.agentId}: its domain is listed in SA_SIGN_DOMAINS too. A pinned message is signed under its pin alone.`);
  if (config.hire?.subagents && config.hire.subagents.outputTokens > modelSettings(env).maxTokens) throw new Error("SA_SUBAGENT_OUTPUT_TOKENS is above SA_MAX_TOKENS_PER_TURN, the most output one model request asks for.");
  if (config.runLimit !== undefined) {
    if (!config.runLimit || !config.runMeter || config.runPilot) throw new Error("SA_RUN_LIMIT requires a positive count, SA_PRICE_RUN_MINUTE and no SA_RUN_PILOT.");
  }
  if (config.runModelNanos !== undefined && (!config.runMeter || config.taskCostNanos === null || config.runModelNanos > config.taskCostNanos)) {
    throw new Error("SA_RUN_MODEL_CAP needs SA_PRICE_RUN_MINUTE and cannot exceed SA_TASK_MODEL_CAP.");
  }
  if (config.taskModelShareBps !== null && config.taskCostNanos === null) throw new Error("SA_TASK_MODEL_SHARE_BPS goes with SA_TASK_MODEL_CAP, the most one task's model use may cost.");
  if (config.taskCostNanos !== null) {
    // Every job and run gets room for one model request of work at the least output and two at full output to deliver
    // after it, at the first request's size, with the signing domains this desk lists. A quote and a task as it starts
    // are held to their own first request.
    const model = modelSettings(env);
    const output = Math.min(128_000, model.maxTokens, model.taskOutputTokens);
    const input = START_INPUT + signingInput(config.signDomains);
    const least = leastBudget(config.model.name, output, input + pinnedInput(config.pinnedSigning));
    if (config.runModelNanos !== undefined && config.runModelNanos < leastBudget(config.model.name, output, input)) {
      throw new Error("SA_RUN_MODEL_CAP must cover a metered run's first request and delivery.");
    }
    const say = (units: bigint) => `${formatUnits(units, 6)} USDG`;
    const needs = `the ${say((BigInt(least) + 999n) / 1000n)} a task needs for one model request of work and two to deliver after it`;
    if (!Number.isSafeInteger(config.taskCostNanos)) throw new Error("SA_TASK_MODEL_CAP must fit the meter's range.");
    if (config.taskCostNanos < least) throw new Error(`SA_TASK_MODEL_CAP is under ${needs}. Raise it, or lower SA_MAX_TOKENS_PER_TURN.`);
    const subagents = config.hire?.subagents;
    if (subagents) {
      // A subagent's requests ask for less output, so its part needs less: it is held to its own least, and a job one
      // agent works pays at least SA_HIRE_MIN.
      const part = subagents.leastNanos;
      const room = jobModelBudget(config, config.prices.jobMin)!;
      if (room < part) throw new Error(`SA_PRICE_JOB_MIN of ${say(config.prices.jobMin)} leaves a part worked by a subagent ${say(BigInt(room) / 1000n)} of model use, and it needs ${say((BigInt(part) + 999n) / 1000n)} for one model request of work and two to deliver after it. Raise SA_PRICE_JOB_MIN, SA_TASK_MODEL_SHARE_BPS or SA_TASK_MODEL_CAP, or lower SA_SUBAGENT_OUTPUT_TOKENS.`);
    }
    const parts = [...(subagents ? [] : [["SA_PRICE_JOB_MIN", config.prices.jobMin] as const]), ...(config.hire ? [["SA_HIRE_MIN", config.hire.min] as const] : [])] as const;
    for (const [name, price] of parts) {
      const room = jobModelBudget(config, price)!;
      if (room < least) throw new Error(`SA_TASK_MODEL_SHARE_BPS of ${config.taskModelShareBps} leaves a job part of ${name}, ${say(price)}, ${say(BigInt(room) / 1000n)} of model use, under ${needs}. Raise ${name} or SA_TASK_MODEL_SHARE_BPS, or lower SA_MAX_TOKENS_PER_TURN.`);
    }
    if (env.SA_REPORT_READING === "1" || env.SA_REPORT_EDIT === "1") throw new Error("SA_TASK_MODEL_CAP requires SA_REPORT_READING and SA_REPORT_EDIT to be 0.");
    const units = (BigInt(boundedUsage(config.model.name, MIN_OUTPUT).costNanos) + 999n) / 1000n;
    config.seats.modelReserve = units + (units * BigInt(config.seats.markupBps) + 9_999n) / 10_000n;
    if (config.seats.modelReserve > config.seats.modelCap) throw new Error("SA_SEAT_MODEL_CAP does not cover one model request including the handling fee.");
  }
  return Object.defineProperty(config, "env", { value: env, enumerable: false });
}

/** SA_INVITED_SINGLE_JOBS (0): 1 lets an invited wallet hire a private job of one part below SA_HIRE_MIN. */
function invitedSingle(value: string | undefined, hireMin: string | undefined): boolean {
  const on = value || "0";
  if (on !== "0" && on !== "1") throw new Error("SA_INVITED_SINGLE_JOBS is 1 (an invited wallet may hire a private job of one part at any job price) or 0.");
  if (on === "1" && !hireMin) throw new Error("SA_INVITED_SINGLE_JOBS goes with SA_HIRE_MIN: it lets invited wallets hire below that minimum.");
  return on === "1";
}

/** SA_OTC_URL: the order book, an https address with a path and nothing after it. */
function otcUrl(value: string | undefined): string | null {
  if (value === undefined) return null;
  let url: URL | null = null;
  try {
    url = new URL(value);
  } catch {
    // Refused below with the form it takes.
  }
  if (!url || url.protocol !== "https:" || url.username || url.password || url.search || url.hash || url.pathname.length < 2 || url.pathname.endsWith("/") || url.href !== value) {
    throw new Error("SA_OTC_URL is the https address of the buyer's order book, written out in full with its path, as in https://otc.example/otc/v0/wants: no user, query, fragment or trailing slash.");
  }
  return value;
}

/** The settings that travel sealed in SA_PINNED, with only SA_PINNED_SHA256, their hash, in the measured compose. */
export const SEALED_SETTINGS = ["SA_PINNED_HOLDINGS", "SA_PINNED_HOLDINGS_CAP", "SA_PINNED_SIGNING", "SA_INVITED_SINGLE_JOBS", "SA_OTC_URL"] as const;
type Sealed = (typeof SEALED_SETTINGS)[number];

/** The sha256, in hex, a release measures for SA_PINNED: of its exact value as sent. */
export const sealedHash = (value: string) => createHash("sha256").update(value, "utf8").digest("hex");

/**
 * SA_PINNED: a JSON object of SEALED_SETTINGS, each a string as the setting would be written. It arrives as an encrypted
 * variable, and only its hash is measured (SA_PINNED_SHA256): a SA_PINNED that does not hash to it stops the desk. A
 * development desk may take these settings on their own instead; any other takes them sealed or not at all.
 */
function sealedOf(env: NodeJS.ProcessEnv, dev: boolean): { values: Partial<Record<Sealed, string>>; hash: string | null; sealed: boolean } {
  const raw = env.SA_PINNED || undefined;
  const hash = env.SA_PINNED_SHA256 || null;
  if (hash !== null && !/^[0-9a-f]{64}$/.test(hash)) throw new Error("SA_PINNED_SHA256 is the sha256 of SA_PINNED's exact value, 64 lowercase hex characters.");
  const loose = SEALED_SETTINGS.filter((k) => env[k]);
  if (raw === undefined) {
    if (loose.length && !dev) throw new Error(`${loose.join(", ")} travel sealed in SA_PINNED, with its sha256 measured as SA_PINNED_SHA256. Outside development mode the desk takes them no other way.`);
    return { values: Object.fromEntries(loose.map((k) => [k, env[k]])), hash, sealed: false };
  }
  if (loose.length) throw new Error(`${loose.join(", ")} go inside SA_PINNED, not beside it.`);
  if (hash === null) throw new Error("SA_PINNED is set and SA_PINNED_SHA256 is not. The release measures the hash of the sealed settings, and the desk takes none it did not measure.");
  if (sealedHash(raw) !== hash) throw new Error("SA_PINNED does not hash to SA_PINNED_SHA256. The desk does not start on sealed settings its release did not measure.");
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error(`SA_PINNED is not JSON. It is an object of ${SEALED_SETTINGS.join(", ")}, each a string.`);
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) throw new Error(`SA_PINNED is an object of ${SEALED_SETTINGS.join(", ")}, each a string.`);
  const entries = Object.entries(parsed);
  const other = entries.find(([k, v]) => !(SEALED_SETTINGS as readonly string[]).includes(k) || typeof v !== "string");
  if (other) throw new Error(`SA_PINNED holds ${JSON.stringify(other[0])}${typeof other[1] === "string" ? "" : " as other than a string"}. It holds ${SEALED_SETTINGS.join(", ")}, each a string.`);
  return { values: Object.fromEntries(entries) as Partial<Record<Sealed, string>>, hash, sealed: true };
}

/**
 * A pinned token is one no agent pays in and the desk never moves: no board asset, nothing the caps list and no token the
 * chain registry names. The caps name no ETH on the desk's chain either, so the ETH a pinned buy waits on cannot be paid
 * away by an agent before the buy.
 */
function checkHoldings(config: Config, env: NodeJS.ProcessEnv) {
  if (!config.pinnedHoldings.length) return;
  const listed = specOf(chainRegistry(env), config.chainId)?.assets.map((a) => a.address) ?? [];
  if (config.chainId === CHAIN_ID) listed.push(zeniJob.token);
  for (const pin of config.pinnedHoldings) {
    const at = `SA_PINNED_HOLDINGS, agent ${pin.agentId}`;
    if (pin.chainId !== config.chainId) throw new Error(`${at}: chainId is ${pin.chainId}, and the desk runs on ${config.chainId}. A holding is bought on the desk's own chain.`);
    if ([USDG, ...listed, ...config.caps.filter((c) => c.chainId === config.chainId).map((c) => c.asset)].some((a) => a.toLowerCase() === pin.token.toLowerCase())) throw new Error(`${at}: the token is one agents pay in. A pinned token is one the desk never moves.`);
  }
  if (config.caps.some((c) => c.chainId === config.chainId && c.asset === NATIVE)) throw new Error("SA_PINNED_HOLDINGS is set and SA_CAPS lets agents pay in ETH on the desk's chain. A pinned buy's ETH waits in the agent's wallet, so the caps name no ETH there.");
}

/**
 * SA_TRADING (0) turns seat trading on; SA_TRADING_NETWORK (testnet) is the venue's network. Mainnet takes
 * SA_TRADING_MAINNET=1 as well, so no single setting can point a desk's agents at real money.
 */
function tradingOf(env: NodeJS.ProcessEnv): TradingSettings {
  const on = env.SA_TRADING ?? "0";
  if (on !== "0" && on !== "1") throw new Error("SA_TRADING is 1 (seats may take a trading mandate) or 0.");
  const network = env.SA_TRADING_NETWORK ?? "testnet";
  if (network !== "testnet" && network !== "mainnet") throw new Error("SA_TRADING_NETWORK is testnet or mainnet.");
  const mainnet = env.SA_TRADING_MAINNET ?? "0";
  if (mainnet !== "0" && mainnet !== "1") throw new Error("SA_TRADING_MAINNET is 1 or 0.");
  if (network === "mainnet" && mainnet !== "1") throw new Error("SA_TRADING_NETWORK is mainnet and SA_TRADING_MAINNET is not 1. Mainnet trading takes both settings.");
  return { on: on === "1", network, mainnet: mainnet === "1" };
}

/** `config` with `changes`, keeping the settings it was loaded from, which a spread leaves behind. */
export const configWith = (config: Config, changes: Partial<Config>): Config => Object.defineProperty({ ...config, ...changes }, "env", { value: config.env, enumerable: false });

function percent(env: NodeJS.ProcessEnv, key: string, fallback: number): number {
  const value = int(env, key, fallback, 1);
  if (value > 99) throw new Error(`${key} is a percentage from 1 to 99.`);
  return value;
}

function bps(env: NodeJS.ProcessEnv, key: string): number {
  const value = int(env, key, 0);
  if (value > 10_000) throw new Error(`${key} is in basis points, at most 10000.`);
  return value;
}

/** The only configuration that may be printed or served. Keys, RPC URLs, webhook secrets and the blocked payees never are. */
export function publicView(config: Config) {
  return {
    inviteOnly: config.inviteOnly === true,
    requestAccessUrl: config.requestAccessUrl,
    chainId: config.chainId,
    publicUrl: config.publicUrl,
    runtime: config.dev ? "dev" : "tdx",
    engagementRegistry: config.engagementRegistry,
    revenueWallet: config.revenueWallet,
    treasury: config.treasury,
    prices: Object.fromEntries(Object.entries(config.prices).map(([k, v]) => [k, v.toString()])),
    ...(config.runMeter ? { runMeter: config.runMeter } : {}),
    workerBondBps: config.workerBondBps,
    ...(config.bondCap !== null ? { bondCap: config.bondCap.toString() } : {}),
    ...(config.firstBond ? { firstBond: config.firstBond } : {}),
    ...(config.hire ? { hire: { min: config.hire.min.toString(), partsPerAgent: config.hire.partsPerAgent, ...(config.hire.subagents ? { subagents: { atOnce: config.hire.subagents.atOnce, parts: config.hire.subagents.parts, partMin: config.prices.jobMin.toString() } } : {}), ...(config.invitedSingleJobs ? { invited: true as const } : {}) } } : {}),
    minWorkSeconds: config.minWorkSeconds,
    fundByGrace: config.fundByGrace,
    reviewWindow: config.reviewWindow,
    council: config.councilReadsStepOne,
    caps: config.caps.map((c) => ({ ...c, perPayment: c.perPayment.toString(), perJob: c.perJob.toString(), perDay: c.perDay.toString() })),
    model: config.model.name,
    modelKeys: config.clientKeys,
    ...(config.notices ? { notices: true } : {}),
    takesWork: config.model.apiKey !== null,
    // As src/email.ts's providerFrom: mail runs only with all four.
    email: Boolean(config.email.provider && config.email.apiKey && config.email.webhookSecret && config.email.domain),
    buy: config.buy,
    seats: { grace: config.seats.grace, renewWindow: config.seats.renewWindow, markupBps: config.seats.markupBps, modelCap: config.seats.modelCap.toString(), spendCap: config.seats.spendCap.toString(), ...(config.seats.modelReserve ? { modelReserve: config.seats.modelReserve.toString() } : {}) },
  };
}
