import { isIP } from "node:net";
import { getAddress, isAddress, type Address } from "viem";
import { usdgToUnits } from "@shippedcalls/sdk";
import { CHAIN_ID, USDG } from "./chain.ts";
import { BASE, USDC_BASE } from "./chains.ts";
import type { AssetRule } from "./policy.ts";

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
  workerBondBps: number;
  reviewWindow: number;
  caps: AssetRule[];
  /** Payees agents may never pay, or null when the setting is absent. Private: kept in encrypted env, never written to the compose file or any output. */
  blocked: Address[] | null;
  idleSeats: number;
  model: { apiKey: string | null; name: string; effort: "low" | "medium" | "high" | "xhigh" | "max"; maxIterations: number };
  email: { provider: "resend" | "mailgun" | null; apiKey: string | null; domain: string | null; webhookSecret: string | null; perDay: number };
  buy: { sellerUrl: string | null };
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
  /** Where what needs a person is also sent, as signed JSON, and the shared secret that signs it. */
  alerts: { webhook: string | null; secret: string | null };
  seats: SeatSettings;
}

/** How a seat's month runs and what its usage costs. Every duration is in seconds and every amount in USDG units. */
export interface SeatSettings {
  /** After the last paid month ends: messages are refused, the data is kept and the client can still renew. */
  grace: number;
  /** How long before the end of the month a renewal can be quoted. */
  renewWindow: number;
  /** How often a seat's fee moves from the till to revenue as the month is used. */
  releaseEvery: number;
  /** Added to model cost and spend when they are billed, in basis points. */
  markupBps: number;
  /** What a seat may use in a month before new messages wait for a top-up: model cost and the agent's spend. */
  modelCap: bigint;
  spendCap: bigint;
  /** The share of an allowance at which the client is warned, in percent. */
  warnAt: number;
  /** The smallest and largest top-up. */
  topupMin: bigint;
  topupMax: bigint;
  /** Recurring instructions: how many a seat keeps, how many run in a day, the least time between runs, and how late a run may still start. */
  schedules: { max: number; perDay: number; gap: number; late: number };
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
  /** Quotes one client wallet takes up, accepting a job or paying for a run or seat, from anywhere. */
  quoteClient: Bucket;
  /** Quotes for one client wallet that one network address may hold open at once. */
  openQuotes: number;
  /** Jobs a wallet left unfunded, or left unreviewed after delivery, after which it gets no new quotes. */
  silences: number;
}

export const DEFAULT_LIMITS: Limits = {
  ip: { burst: 120, perMinute: 120 },
  quoteIp: { burst: 20, perMinute: 0.5 },
  quoteClient: { burst: 10, perMinute: 0.5 },
  openQuotes: 5,
  silences: 2,
};

const usdg = (env: NodeJS.ProcessEnv, key: string, fallback: string) => usdgToUnits(env[key] ?? fallback, key);
const DAY = 86_400;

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

function int(env: NodeJS.ProcessEnv, key: string, fallback: number, min = 0): number {
  const raw = env[key];
  if (raw === undefined || raw === "") return fallback;
  if (!/^\d+$/.test(raw) || Number(raw) < min) throw new Error(`${key} is a whole number of at least ${min}.`);
  return Number(raw);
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

function limits(value: string | undefined): Limits {
  if (!value) return DEFAULT_LIMITS;
  const raw = JSON.parse(value) as Partial<Record<keyof Limits, unknown>>;
  const bucket = (key: "ip" | "quoteIp" | "quoteClient"): Bucket => {
    const b = { ...DEFAULT_LIMITS[key], ...(raw[key] as Partial<Bucket> | undefined) };
    if (!(b.burst >= 1) || !(b.perMinute > 0)) throw new Error(`SA_LIMITS.${key} needs burst of at least 1 and perMinute above 0.`);
    return { burst: Number(b.burst), perMinute: Number(b.perMinute) };
  };
  const count = (key: "openQuotes" | "silences") => {
    const n = raw[key] ?? DEFAULT_LIMITS[key];
    if (!Number.isInteger(n) || (n as number) < 1) throw new Error(`SA_LIMITS.${key} is a whole number of at least 1.`);
    return n as number;
  };
  return { ip: bucket("ip"), quoteIp: bucket("quoteIp"), quoteClient: bucket("quoteClient"), openQuotes: count("openQuotes"), silences: count("silences") };
}

function address(env: NodeJS.ProcessEnv, key: string): Address | null {
  const value = env[key];
  if (!value) return null;
  if (!isAddress(value, { strict: false })) throw new Error(`${key} is not an address.`);
  return getAddress(value);
}

const list = (value: string | undefined): Address[] =>
  (value ?? "").split(",").map((v) => v.trim()).filter(Boolean).map((v) => {
    if (!isAddress(v, { strict: false })) throw new Error(`${v} is not an address.`);
    return getAddress(v);
  });

/**
 * Every setting is an environment variable. Read here:
 *
 * - Runtime: SA_DATA_DIR (./data), SA_DEV (1 outside a TEE), SA_HOST (127.0.0.1 in development, every interface
 *   otherwise), SA_PORT (8080), SA_PUBLIC_URL, SA_CHAIN_ID (4663),
 *   SA_RPC_URL (comma-separated; never printed), SA_PCCS_URL.
 * - Record and money: SA_ENGAGEMENT_REGISTRY, SA_REGISTRY_FROM_BLOCK, SA_REVENUE_WALLET (x402 is off without it),
 *   SA_TREASURY; SA_PRICE_JOB_MIN, SA_PRICE_JOB_MAX, SA_PRICE_RUN and SA_PRICE_SEAT in USDG, required outside development
 *   mode (DEV_PRICES otherwise); SA_WORKER_BOND_BPS (1000), SA_REVIEW_WINDOW (3 days, seconds), SA_CAPS (JSON asset rules), SA_IDLE_SEATS (1).
 * - SA_BLOCKED_PAYEES (or BLOCKED_PAYEES): addresses agents may never pay, comma-separated. A secret. Outside
 *   development mode the desk does not boot without it; set it empty to block none.
 * - Seats: SA_SEAT_GRACE (7 days), SA_SEAT_RENEW_WINDOW (7 days) and SA_SEAT_RELEASE_EVERY (7 days), in seconds;
 *   SA_USAGE_MARKUP_BPS (0); SA_SEAT_MODEL_CAP (50) and SA_SEAT_SPEND_CAP (50), in USDG a month; SA_SEAT_WARN_PERCENT
 *   (80); SA_TOPUP_MIN (1) and SA_TOPUP_MAX (500), in USDG; SA_SEAT_SCHEDULES (5), SA_SEAT_RUNS_PER_DAY (12),
 *   SA_SEAT_SCHEDULE_GAP (3,600 seconds) and SA_SEAT_SCHEDULE_LATE (1,800 seconds).
 * - Model: SA_ANTHROPIC_API_KEY, SA_MODEL, SA_EFFORT (high), SA_MAX_ITERATIONS (40).
 * - Mail and cards: SA_EMAIL_PROVIDER, SA_EMAIL_API_KEY, SA_EMAIL_DOMAIN, SA_EMAIL_WEBHOOK_SECRET, SA_EMAIL_PER_DAY (20),
 *   SA_BUY_SELLER_URL.
 * - The API: SA_OPERATORS (wallets whose signatures open /v1/ops and /metrics), SA_METRICS_TOKEN_SHA256 (the sha256 of a
 *   bearer token that also reads /metrics), SA_TRUSTED_PROXIES (addresses or CIDR
 *   ranges trusted to name the client; empty means the socket address is the client), SA_CLIENT_IP_HEADER
 *   (x-forwarded-for), SA_PROXY_PROTOCOL (0; 1 when the trusted proxies send a PROXY protocol v2 header instead),
 *   SA_CORS_ORIGINS (*), SA_LIMITS (JSON over DEFAULT_LIMITS), SA_SHUTDOWN_GRACE (30 seconds), SA_RESTORE (0; 1 waits for
 *   a backup before the first start on an empty data directory), SA_ALERT_WEBHOOK_URL and SA_ALERT_WEBHOOK_SECRET (where
 *   what needs a person is also sent, signed).
 *
 * Read by the modules that use them: SA_CHAINS, SA_PAY_CHAINS and SA_RPC_URL_<id> (never printed) in chains.ts;
 * SA_CAPS_TOTAL and SA_DOLLAR_ASSETS in policy.ts; SA_CARD_SELLER, SA_CARD_LASO_URL, SA_CARD_LASO_PAY_TO, SA_CARD_MAX,
 * SA_CARD_PER_JOB, SA_CARD_PER_DAY, SA_CARD_DESK_PER_DAY and SA_CARD_WAIT_SECONDS in buy.ts;
 * SA_RECEIPT_TIMEOUT_MS (180,000) and SA_TX_STUCK_MS (45,000) in chain.ts;
 * SA_NET_MAX_BYTES, SA_NET_TIMEOUT_MS, SA_NET_IDLE_MS and SA_NET_REQUESTS in net.ts; SA_MAX_TOKENS_PER_TURN, SA_COMPACT_AT,
 * SA_TASK_MAX_INPUT_TOKENS and SA_TASK_MAX_OUTPUT_TOKENS in model.ts; SA_WORKERS (4), SA_TASK_MAX_SECONDS (7,200),
 * SA_DEADLINE_MARGIN_SECONDS (900) and SA_WORK_ATTEMPTS (3) in worker.ts. The operator CLI reads SA_OPERATOR_KEY and
 * SHIPPED_AGENTS_URL.
 *
 * In a TDX release every setting but the secrets is written into the measured compose (ops/release-compose.ts) and the
 * desk refuses to boot otherwise. Secrets, from encrypted variables only: SA_ANTHROPIC_API_KEY, SA_RPC_URL and each
 * SA_RPC_URL_<id>, SA_EMAIL_API_KEY, SA_EMAIL_WEBHOOK_SECRET, SA_ALERT_WEBHOOK_SECRET, and the blocked payees
 * (SA_BLOCKED_PAYEES or BLOCKED_PAYEES). Everything else here is measured.
 */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const caps: AssetRule[] = env.SA_CAPS
    ? (JSON.parse(env.SA_CAPS) as Record<string, string | number>[]).map((rule) => ({
        chainId: Number(rule.chainId),
        asset: getAddress(String(rule.asset)),
        symbol: String(rule.symbol),
        decimals: Number(rule.decimals),
        perPayment: BigInt(rule.perPayment!),
        perJob: BigInt(rule.perJob!),
        perDay: BigInt(rule.perDay!),
      }))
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
  const blocked = env.SA_BLOCKED_PAYEES ?? env.BLOCKED_PAYEES;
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
  const restore = env.SA_RESTORE ?? "0";
  if (restore !== "0" && restore !== "1") throw new Error("SA_RESTORE is 1 or 0.");
  return {
    dataDir: env.SA_DATA_DIR ?? "./data",
    dev,
    host,
    port: int(env, "SA_PORT", 8080, 1),
    publicUrl: (env.SA_PUBLIC_URL ?? "http://localhost:8080").replace(/\/$/, ""),
    chainId: int(env, "SA_CHAIN_ID", CHAIN_ID, 1),
    rpc: env.SA_RPC_URL || undefined,
    engagementRegistry: address(env, "SA_ENGAGEMENT_REGISTRY"),
    registryFromBlock: BigInt(fromBlock),
    revenueWallet: address(env, "SA_REVENUE_WALLET"),
    treasury: address(env, "SA_TREASURY"),
    prices: prices(env, dev),
    workerBondBps: int(env, "SA_WORKER_BOND_BPS", 1000),
    reviewWindow: int(env, "SA_REVIEW_WINDOW", 3 * 86_400, 3_600),
    caps,
    blocked: blocked === undefined ? null : list(blocked),
    idleSeats: int(env, "SA_IDLE_SEATS", 1),
    model: { apiKey: env.SA_ANTHROPIC_API_KEY ?? null, name: env.SA_MODEL ?? "claude-opus-5-5", effort: effort as Config["model"]["effort"], maxIterations: int(env, "SA_MAX_ITERATIONS", 40, 1) },
    email: { provider: emailProvider, apiKey: env.SA_EMAIL_API_KEY ?? null, domain: env.SA_EMAIL_DOMAIN ?? null, webhookSecret: env.SA_EMAIL_WEBHOOK_SECRET ?? null, perDay: int(env, "SA_EMAIL_PER_DAY", 20) },
    buy: { sellerUrl: env.SA_BUY_SELLER_URL ?? null },
    pccsUrl: env.SA_PCCS_URL || undefined,
    operators: list(env.SA_OPERATORS),
    metricsToken: metricsToken === null ? null : Buffer.from(metricsToken, "hex"),
    trustedProxies,
    clientIpHeader: (env.SA_CLIENT_IP_HEADER ?? "x-forwarded-for").toLowerCase(),
    proxyProtocol: proxyProtocol === "1",
    corsOrigins: (env.SA_CORS_ORIGINS ?? "*").split(",").map((v) => v.trim()).filter(Boolean),
    limits: limits(env.SA_LIMITS),
    shutdownGrace: int(env, "SA_SHUTDOWN_GRACE", 30),
    restore: restore === "1",
    alerts: { webhook, secret: webhookSecret },
    seats: {
      grace: int(env, "SA_SEAT_GRACE", 7 * DAY, 3_600),
      renewWindow: int(env, "SA_SEAT_RENEW_WINDOW", 7 * DAY, 3_600),
      releaseEvery: int(env, "SA_SEAT_RELEASE_EVERY", 7 * DAY, 3_600),
      markupBps: bps(env, "SA_USAGE_MARKUP_BPS"),
      modelCap: usdg(env, "SA_SEAT_MODEL_CAP", "50"),
      spendCap: usdg(env, "SA_SEAT_SPEND_CAP", "50"),
      warnAt: percent(env, "SA_SEAT_WARN_PERCENT", 80),
      topupMin: usdg(env, "SA_TOPUP_MIN", "1"),
      topupMax: usdg(env, "SA_TOPUP_MAX", "500"),
      schedules: { max: int(env, "SA_SEAT_SCHEDULES", 5), perDay: int(env, "SA_SEAT_RUNS_PER_DAY", 12, 1), gap: int(env, "SA_SEAT_SCHEDULE_GAP", 3_600, 60), late: int(env, "SA_SEAT_SCHEDULE_LATE", 1_800, 60) },
    },
  };
}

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
    chainId: config.chainId,
    publicUrl: config.publicUrl,
    runtime: config.dev ? "dev" : "tdx",
    engagementRegistry: config.engagementRegistry,
    revenueWallet: config.revenueWallet,
    treasury: config.treasury,
    prices: Object.fromEntries(Object.entries(config.prices).map(([k, v]) => [k, v.toString()])),
    workerBondBps: config.workerBondBps,
    reviewWindow: config.reviewWindow,
    caps: config.caps.map((c) => ({ ...c, perPayment: c.perPayment.toString(), perJob: c.perJob.toString(), perDay: c.perDay.toString() })),
    model: config.model.name,
    takesWork: config.model.apiKey !== null,
    // As src/email.ts's providerFrom: mail runs only with all four.
    email: Boolean(config.email.provider && config.email.apiKey && config.email.webhookSecret && config.email.domain),
    buy: config.buy.sellerUrl !== null,
    seats: { grace: config.seats.grace, renewWindow: config.seats.renewWindow, markupBps: config.seats.markupBps, modelCap: config.seats.modelCap.toString(), spendCap: config.seats.spendCap.toString() },
  };
}
