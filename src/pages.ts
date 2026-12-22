import { createHash, randomBytes } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import type { Context, Hono } from "hono";
import { getAddress, isAddress, zeroAddress, type Address, type Hash, type Hex, type PublicClient } from "viem";
import type { ProductDetail } from "./catalog.ts";
import { openRecord, type CheckpointRow, type PaymentStatus, type PublicRecord, type RecordPayment } from "./checkpoints.ts";
import { chainRegistry, ROBINHOOD, type Registry } from "./chains.ts";
import { formatTime, usdgText } from "./client/checks.ts";
import { undirected } from "./client/text.ts";
import type { Config } from "./config.ts";
import { DeskError } from "./errors.ts";
import { checkEvidence, evidenceHashOf, verifyQuote as verifyQuoteOnline, type Check, type Pins, type QuoteVerdict } from "./evidence.ts";
import { openBundles } from "./bundles.ts";
import type { IndexedAgent, IndexedEngagement, IndexedEvent, Indexer, RecordOf, ShippedRecord } from "./indexer.ts";
import type { Books } from "./ledger.ts";
import { markSvg } from "./mark.ts";
import { LEGEND, MARKS, type Mark, type Product } from "./marks.ts";
import { fetchDocument } from "./net.ts";
import { plural } from "./plural.ts";
import { format } from "./policy.ts";
import { checkPriors, PRIORS_ID, priorsAgentUrl, type PriorsCheck } from "./priors.ts";
import { identityAbi, readRegistry } from "./registry.ts";
import type { RecordAction, SkillRecord } from "./skills/seat.ts";
import type { AgentRow, Store } from "./store.ts";
import { CONNECT_LINK, PRODUCT_NAV, RECORD_NAV, WORK_LINK, type NavLink } from "./nav.ts";
import { held, roster, runRecords, type AgentReady, type RosterEntry } from "./roster.ts";

const INSPECT_TTL = 60_000;
const QUOTE_RETRY = 600_000;
/** How long Intel's verdict on a quote stands, in seconds: its TCB data changes when Intel publishes new collateral. */
/** A payment as the public pages show it: paid once its money moved, the chain having shown it settled or used. */
export const shownStatus = (status: PaymentStatus): "paid" | "pending" => (status === "settled" || status === "used" ? "paid" : "pending");

export const VERDICT_TTL = 86_400;
const FETCH_RETRY = 600_000;
const PRODUCT_ROWS = 25;
/** Evidence older than this fails its age check, as `verify` does by default. */
const MAX_AGE_DAYS = 30;
const DAY = 86_400;

/**
 * - verified: every check passed, including every item the published values settle.
 * - attested: every check that ran passed, and some items were not checked against published values.
 * - unchecked: the offline checks passed and Intel's collateral could not be fetched.
 * - unfetched: the evidence document could not be fetched, so nothing was checked.
 * - unavailable: the chain could not be read, so nothing is known either way.
 */
export type RuntimeState = "verified" | "attested" | "dev" | "unchecked" | "failed" | "missing" | "unfetched" | "unavailable";

export interface Inspection {
  provider: Address | null;
  owner: Address | null;
  wallet: Address | null;
  state: RuntimeState;
  runtime: { evidenceType: string; measurement: Hash; evidenceHash: Hash; setAt: number; evidenceURI: string | null } | null;
  /** Checks that ran: each passed or failed. */
  checks: Check[];
  /** Items not checked, because they need published values this page was not given. None of them passed. */
  open: Check[];
  /** What the evidence does not measure at all, whatever values are given. */
  uncovered: Check[];
  quote: QuoteVerdict | null;
}

/** Open items no pin can settle: they describe what the measurement leaves out. */
const DISCLOSURES = new Set(["envs", "scripts"]);

const LABELS: Record<Mark, string> = { earned: "Earned", commissioned: "Commissioned" };

const CHECK_LABELS: Record<string, string> = {
  hash: "The document is the one recorded on chain.",
  format: "The document is in the runtime evidence format.",
  subject: "It names this agent and its wallet.",
  binding: "It is bound to this agent's current wallet.",
  compose: "Its code measurement is the one on chain.",
  allowed: "The measured code is a published release.",
  attested: "Enclave hardware signed it.",
  quote: "The hardware quote can be read.",
  report_data: "The hardware quote carries this agent's binding.",
  td_attributes: "The enclave runs without debug access.",
  attestation: "The quote and event log are the ones dstack attested.",
  event_log: "Every runtime event in the log follows from its contents.",
  boot_log: "The boot log replays to the quote's boot measurements.",
  rtmr3: "The runtime log replays to the quote's runtime measurement.",
  runtime_events: "The runtime log records each boot step once.",
  compose_event: "The enclave measured exactly this code.",
  app_id: "The measured app is the one the document names.",
  instance_id: "The measured instance is the one the document names.",
  os_image: "The measured OS image is the one the document names.",
  key_provider: "Keys come from a key management service.",
  images_pinned: "Every container image is pinned by digest.",
  settings_measured: "Every setting but the secrets is measured, and development mode is off.",
  app_pinned: "The app is the published deployment.",
  kms_pinned: "The key management service is the published one.",
  os_pinned: "The OS image is a published dstack release.",
  boot_pinned: "Firmware and boot measurements match a known OS image.",
  age: `The evidence is less than ${MAX_AGE_DAYS} days old.`,
  intel: "Intel's certificates confirm the hardware quote.",
  envs: "Settings passed as encrypted secrets are not measured.",
  scripts: "Scripts run before the app are measured, and what they fetch is not.",
};

const STATE_LABELS: Record<RuntimeState, string> = {
  verified: "Every check passed",
  attested: "Attested",
  dev: "Not attested",
  unchecked: "Intel check pending",
  failed: "Does not check out",
  missing: "No evidence",
  unfetched: "Evidence not fetched",
  unavailable: "Unavailable",
};

/** The command line is not on npm, so the pages send readers to a checkout. */
export const REPOSITORY = '<a href="https://github.com/shippedagents/shipped-agents">the repository</a>';

const UNREADABLE = "Robinhood Chain could not be read just now. Try again in a few minutes.";

const KIND_LABELS: Record<AgentRow["kind"], string> = { pool: "Takes paid jobs and commissioned runs.", seat: "Works a monthly seat for one client at a time." };
const SKILL_SOURCES: Record<string, string> = { "built-in": "Built in", catalog: "From the catalog", upload: "Uploaded by the client" };
const SKILL_ACTIONS: Record<RecordAction, string> = { installed: "Installed", updated: "Updated", selected: "Picked from the catalog", loaded: "Loaded", used: "Used on a task", removed: "Removed", released: "Seat released" };

/**
 * The brand the desk's own pages share with the web app and the documentation: a black page in white type, gold kept
 * for money and anything that passed. The fonts are the web app's, under the names `src/webapp.ts` serves without
 * their hashes; a desk without the app's build falls back to the system's.
 */
export const BRAND_CSS = `
@font-face{font-family:Newsreader;font-weight:300;font-display:swap;src:url(/web/fonts/newsreader-300.ttf) format("truetype")}
@font-face{font-family:Geist;font-weight:400;font-display:swap;src:url(/web/fonts/geist-400.ttf) format("truetype")}
@font-face{font-family:Geist;font-weight:500 700;font-display:swap;src:url(/web/fonts/geist-500.ttf) format("truetype")}
@font-face{font-family:"Geist Mono";font-weight:400;font-display:swap;src:url(/web/fonts/geist-mono-400.ttf) format("truetype")}
@font-face{font-family:"Geist Mono";font-weight:500 700;font-display:swap;src:url(/web/fonts/geist-mono-500.ttf) format("truetype")}
:root{color-scheme:dark;--paper:#050506;--paper-2:#111113;--stock:#0a0a0b;--ink:#edebe6;--ink-2:#a9a7a1;--ink-3:#807e79;--line:rgba(237,235,230,.11);--line-strong:rgba(237,235,230,.32);--gold:#daba91;--gold-line:rgba(218,186,145,.55);--gold-wash:rgba(218,186,145,.12);--display:Newsreader,Georgia,"Times New Roman",serif;--sans:Geist,-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;--mono:"Geist Mono",ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;--gutter:20px;--col:880px}
@media (min-width:768px){:root{--gutter:32px}}
*{box-sizing:border-box}
html{-webkit-text-size-adjust:100%;text-size-adjust:100%;background:#050506;-webkit-print-color-adjust:exact;print-color-adjust:exact}
body{margin:0;background:var(--paper);color:var(--ink);font:400 15.5px/1.6 var(--sans);overflow-wrap:break-word;font-feature-settings:"cv11","ss01";-webkit-font-smoothing:antialiased;-moz-osx-font-smoothing:grayscale;text-rendering:optimizeLegibility}
::selection{background:var(--ink);color:var(--paper)}
:focus-visible{outline:2px solid var(--ink);outline-offset:2px}
.site{display:flex;flex-wrap:wrap;align-items:center;gap:8px 28px;min-height:64px;padding:12px max(var(--gutter),calc((100% - var(--col)) / 2));border-bottom:1px solid var(--line-strong);font-size:14px}
.sa-lockup{display:inline-flex;align-items:center;gap:9px;color:var(--ink);text-decoration:none;white-space:nowrap}
.sa-mark{flex:none}.sa-mark-line{fill:var(--ink)}.sa-mark-s{fill:var(--gold)}
.sa-word{font:300 22px/1 var(--display);letter-spacing:-.02em}
.sa-sub{padding-top:3px;font:400 11px/1 var(--mono);letter-spacing:.14em;text-transform:uppercase;color:var(--ink-2)}
.site nav{display:flex;flex-wrap:wrap;gap:2px}
.site nav a{display:inline-flex;align-items:center;height:36px;padding:0 10px;border-radius:999px;color:var(--ink-2);font-weight:500;text-decoration:none}
.site nav a:hover{color:var(--ink);background:var(--paper-2)}
.site .nav-gap{width:1px;align-self:stretch;margin:6px 4px;background:var(--line-strong)}
.site .actions{margin-left:auto}
.site .actions a.connect{color:var(--ink);border:1px solid currentColor}
main{max-width:calc(var(--col) + 2 * var(--gutter));margin:0 auto;padding:48px var(--gutter) 72px}
h1{margin:0 0 16px;font:300 clamp(38px,6vw,64px)/.98 var(--display);letter-spacing:-.03em;font-variation-settings:"opsz" 72;text-wrap:balance;overflow-wrap:break-word}
h2{margin:56px 0 16px;padding-bottom:10px;border-bottom:1px solid var(--line-strong);font:300 32px/1.1 var(--display);letter-spacing:-.02em;font-variation-settings:"opsz" 72}
p{margin:0 0 12px;max-width:76ch}
strong{font-weight:600}
a{color:var(--ink);text-decoration:underline;text-decoration-thickness:1.5px;text-underline-offset:3px;text-decoration-color:var(--line-strong)}
a:hover{color:var(--ink-2);text-decoration-color:var(--ink)}
code,.mono{font-family:var(--mono);font-size:13px;font-variant-ligatures:none;overflow-wrap:anywhere}
code{padding:1px 5px;border-radius:3px;background:var(--paper-2)}
.muted{color:var(--ink-2)}
.notice{margin:16px 0;padding:14px 16px;border:1px solid var(--line-strong);border-radius:8px;background:var(--stock)}
table{width:100%;margin:12px 0 20px;border:1px solid var(--line-strong);border-radius:8px;border-collapse:separate;border-spacing:0;background:var(--stock);font-size:14px;line-height:1.5}
caption{padding-bottom:8px;text-align:left;color:var(--ink-2)}
th,td{padding:10px 14px;border-bottom:1px solid var(--line);text-align:left;vertical-align:top}
th{font:500 10.5px/1.4 var(--mono);letter-spacing:.12em;text-transform:uppercase;color:var(--ink-2);border-bottom-color:var(--line-strong);white-space:nowrap}
tbody tr:last-child>td{border-bottom:0}
td code{font-size:12.5px}
@media (max-width:560px){
.site{gap:4px 16px}
.site nav{margin-left:-10px}
.sa-sub{display:none}
main{padding:32px var(--gutter) 56px}
h2{font-size:28px;margin-top:48px}
}
`;

const CSS = `${BRAND_CSS}
h3{margin:28px 0 8px;font:300 21px/1.2 var(--display);letter-spacing:-.01em;font-variation-settings:"opsz" 72}
.lede{max-width:none;margin:0 0 24px;padding:0 max(0px,calc(100% - 64ch)) 24px 0;border-bottom:1px solid var(--line-strong);font-size:17px;line-height:1.55;color:var(--ink-2)}
.notice strong{font-weight:500}
.notice.ok{border-color:var(--gold-line);background:var(--gold-wash)}
.notice.bad{padding-left:19px;border-color:var(--ink);background:var(--paper-2);box-shadow:inset 3px 0 0 var(--ink)}
ul.checks{list-style:none;padding:0;margin:8px 0 16px;border-top:1px solid var(--line)}
ul.checks li{padding:9px 0;border-bottom:1px solid var(--line)}
main ul:not([class]){padding-left:22px;margin:0 0 12px}
main ul:not([class]) li{max-width:76ch}
main ul:not([class]) li+li{margin-top:6px}
main ul:not([class]) li::marker{color:var(--ink-2)}
.pass,.fail,.open{display:inline-block;margin-right:6px;padding:3px 7px;border:1px solid;font:500 10.5px/1 var(--mono);letter-spacing:.1em;text-transform:uppercase;vertical-align:1px}
.pass{border-color:var(--gold);background:var(--gold-wash);color:var(--gold)}
.fail{border-color:var(--ink);background:var(--ink);color:var(--paper)}
.open{border-color:var(--ink-2);border-style:dashed;color:var(--ink-2)}
dl{display:grid;grid-template-columns:max-content minmax(0,1fr);margin:16px 0;border-top:1px solid var(--line-strong)}
dt,dd{padding:10px 0;border-bottom:1px solid var(--line)}
dt{padding-right:24px;color:var(--ink-2);font-size:14px}
dd{margin:0;min-width:0;overflow-wrap:anywhere}
h2+dl{border-top:0}
.legend{margin:12px 0;padding:0;list-style:none;color:var(--ink-2);font-size:14px}
.legend li+li{margin-top:4px}
.products{list-style:none;padding:0;margin:20px 0;border-top:1px solid var(--line-strong)}
.products li{padding:18px 0;border-bottom:1px solid var(--line)}
.products h2{margin:0 0 6px;padding:0;border:0;font-size:24px;line-height:1.15}
.products h2 a{text-decoration:none}
.products h2 a:hover{text-decoration:underline;text-decoration-thickness:1px;text-underline-offset:5px}
.products p{margin:0 0 4px}
.totals{margin:16px 0}
.totals p{margin:0 0 4px;font-size:17px}
.totals p.first{font-size:22px}
p.totals strong{font:500 22px/1.3 var(--mono);overflow-wrap:anywhere}
.pager{display:flex;flex-wrap:wrap;align-items:center;gap:8px 16px;margin:16px 0;font-size:14px}
.pager a{display:inline-flex;align-items:center;height:36px;padding:0 15px;border:1px solid var(--line-strong);border-radius:999px;font-weight:500;text-decoration:none}
.pager a:hover{border-color:var(--ink);background:var(--paper-2);color:var(--ink)}
.hirer{margin:0;padding:14px 0;border-bottom:1px solid var(--line)}
.hirer p{margin:2px 0}
footer{margin-top:64px;padding-top:20px;border-top:1px solid var(--line-strong);font-size:14px}
@media (max-width:560px){
dl{grid-template-columns:1fr}
dt{padding-bottom:0;border:0}
table,thead,tbody,tr,th,td,caption{display:block}
thead{display:none}
caption{padding:12px 14px 4px}
tr{padding:10px 14px;border-bottom:1px solid var(--line)}
tbody tr:last-child{border-bottom:0}
td{border:0;padding:2px 0}
td[data-label]::before{content:attr(data-label) ": ";color:var(--ink-2)}
}
`;

export const escape = (value: unknown) => String(value).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

/**
 * A URL from the registry or a listing as a link target, or null. Any provider writes these, and escaping keeps a
 * value inside its attribute but not off a `javascript:` or `data:` scheme, so only web addresses become links.
 */
export function webUrl(value: string): string | null {
  if (!URL.canParse(value)) return null;
  const url = new URL(value);
  return url.protocol === "https:" || url.protocol === "http:" ? url.href : null;
}

/**
 * Headers on a page the desk renders itself. Such a page runs no script and styles itself with one inline stylesheet,
 * so the policy allows that stylesheet by its hash and the web app's fonts from this origin, and nothing else: no
 * script, no inline handlers, no frames.
 */
export const headersFor = (css: string): Readonly<Record<string, string>> => ({
  "content-security-policy": ["default-src 'none'", `style-src 'sha256-${createHash("sha256").update(css).digest("base64")}'`, "font-src 'self'", "base-uri 'none'", "form-action 'none'", "frame-ancestors 'none'"].join("; "),
  "referrer-policy": "no-referrer",
  "x-content-type-options": "nosniff",
  "x-frame-options": "DENY",
});

/** Headers on every record page, styled with the stylesheet above. */
export const RECORD_HEADERS = headersFor(CSS);

export const dateOf = (seconds: number | bigint) =>
  new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" }).format(new Date(Number(seconds) * 1000));

const short = (address: string) => `${address.slice(0, 6)}…${address.slice(-4)}`;
const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

/** The mark and wordmark the web app's header carries, linking to the desk's home. */
export const LOCKUP = `<a class="sa-lockup" href="/" aria-label="Shipped Agents, home">${markSvg(26)}<span class="sa-word">Shipped</span><span class="sa-sub">Agents</span></a>`;

const navLink = (l: NavLink) => `<a href="${escape(l.href)}">${escape(l.label)}</a>`;

/** The web app's links, so a reader of the record can hire or open their own work from any page of it. */
const HEADER_NAV = `<nav aria-label="Shipped Agents">${PRODUCT_NAV.map(navLink).join("")}<span class="nav-gap" aria-hidden="true"></span>${RECORD_NAV.map(navLink).join("")}</nav><nav class="actions" aria-label="Your work">${navLink(WORK_LINK)}<a class="connect" href="${escape(CONNECT_LINK.href)}">${escape(CONNECT_LINK.label)}</a></nav>`;

/** The record's one stylesheet and frame: catalog, agent, product and numbers pages all use it. */
export function layout(title: string, body: string) {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${escape(title)}</title><style>${CSS}</style></head><body><header class="site">${LOCKUP}${HEADER_NAV}</header><main>${body}</main></body></html>`;
}

/** A table whose cells are already HTML. Each cell carries its header for the narrow layout. */
export const table = (caption: string, headers: string[], rows: string[][]) =>
  `<table><caption>${escape(caption)}</caption><thead><tr>${headers.map((h) => `<th scope="col">${escape(h)}</th>`).join("")}</tr></thead><tbody>${rows
    .map((cells) => `<tr>${cells.map((cell, i) => `<td data-label="${escape(headers[i])}">${cell}</td>`).join("")}</tr>`)
    .join("")}</tbody></table>`;

export const notFoundPage = (what: string) =>
  layout("Not found · Shipped Agents", `<h1>Not found</h1><p class="lede">${escape(what)}</p><p>Every agent on the record is listed at <a href="/agents">/agents</a>. Listed products are at <a href="/catalog">/catalog</a>, and the public numbers at <a href="/numbers">/numbers</a>.</p>`);

const legendOf = (marks: readonly Mark[]) => `<ul class="legend">${marks.map((m) => `<li>${escape(LEGEND[m])}</li>`).join("")}</ul>`;

function pager(base: string, page: number, pages: number, extra = "") {
  if (pages <= 1) return "";
  const link = (n: number, text: string) => `<a href="${escape(`${base}?${extra}page=${n}`)}">${text}</a>`;
  return `<p class="pager">${page > 1 ? link(page - 1, "Previous page") : ""}<span class="muted">Page ${page} of ${pages}</span>${page < pages ? link(page + 1, "Next page") : ""}</p>`;
}

const pageOf = (value: string | undefined) => (value && /^\d{1,6}$/.test(value) && Number(value) >= 1 ? Number(value) : 1);

export interface PaymentView {
  seq: number;
  at: number;
  mark: Mark | null;
  label: string;
  product: { id: string; name: string } | null;
  payee: Address;
  amount: { value: string; chainId: number; asset: Address; display: string };
  client: Address | null;
  status: "paid" | "pending";
  tx: Hash | null;
  txUrl: string | null;
  agentId: string;
}

interface Total {
  chainId: number;
  asset: Address;
  amount: string;
  display: string;
}

export interface PagesOptions {
  config: Config;
  reads: PublicClient;
  store: Store;
  index: Indexer;
  recordOf: RecordOf;
  /** The process's shared ledgers. Read through `record` when one is given. */
  books: Books;
  /** The public record the ledger exports and checkpoints come from. Without one, payments are read from an unpublished projection. */
  record?: PublicRecord;
  products: readonly Product[] | (() => readonly Product[]);
  /** The catalog's listing of a product, for its page. */
  listing?: (productId: string) => ProductDetail | null;
  /** A seat's skills with their hashes, `skillRecord(seatSkills)`. */
  skills?: (agentId: string) => SkillRecord;
  agentReady: AgentReady;
  /** The desk's address. Agents it provides for are shown as run by Shipped Agents. */
  desk: Address;
  /** Published values to check evidence against: release compose hashes, app id, KMS, OS images, boot measurements. */
  pins?: Pins;
  /** Wallets Shipped Agents runs. Payments on their jobs are kept out of a product's earned total. */
  excluded?: () => readonly { address: Address; role: string }[];
  verifyQuote?: (quote: Hex, pccsUrl?: string) => Promise<QuoteVerdict>;
  /** Fetches another provider's evidence document. Guarded against private addresses and large answers by default. */
  fetchEvidence?: (url: string) => Promise<string>;
  fetchPriors?: typeof fetch;
  chains?: Registry;
  /** Rows per page of agents and payments. */
  pageSize?: number;
  now?: () => number;
}

/**
 * The public record's pages: every agent on the Engagement Registry, whoever runs it, with its runtime evidence,
 * hirers and, for agents Shipped Agents runs, its skills, payments and attested ledger; the agent index; and one page
 * per product with its totals by label. The optional Priors check is separate from the record and its JSON exports.
 */
export function pages(options: PagesOptions) {
  const { config, reads, store, index, recordOf, books, desk, pins, verifyQuote = verifyQuoteOnline, fetchEvidence = fetchDocument, pageSize: PAGE_SIZE = 50, now = () => Math.floor(Date.now() / 1000) } = options;
  if (!config.engagementRegistry) throw new Error("SA_ENGAGEMENT_REGISTRY is not set.");
  const products = typeof options.products === "function" ? options.products : () => options.products as readonly Product[];
  const registry = (() => {
    if (options.chains) return options.chains;
    try {
      return chainRegistry(config.env);
    } catch {
      return null;
    }
  })();
  const published = Boolean(options.record);
  const rec =
    options.record ??
    openRecord({ db: new DatabaseSync(":memory:"), books, key: randomBytes(32), agents: () => store.agents.list().map((a) => a.agent_id), enclave: { attest: async () => ({ type: "dev", quote: null, attestation: null }) }, chainId: config.chainId, identity: () => index.identity() });
  const reader = readRegistry(reads, config.engagementRegistry);
  const bundles = openBundles(store.db);
  const verdicts = quoteVerdicts(store.db, verifyQuote, config.pccsUrl, now);
  const inspections = new Map<string, { value: Promise<Inspection>; until: number; state?: RuntimeState }>();
  const documents = new Map<Hash, { value: Promise<string | null>; failedAt?: number }>();

  const explorerOf = (chainId: number) => registry?.chains.get(chainId)?.explorer ?? null;
  const chainName = (chainId: number) => registry?.chains.get(chainId)?.name ?? `chain ${chainId}`;
  const home = explorerOf(config.chainId);
  const addressLink = (value: string, label = short(value)) =>
    home ? `<a class="mono" href="${escape(`${home}/address/${value}`)}" title="${escape(value)}">${escape(label)}</a>` : `<span class="mono" title="${escape(value)}">${escape(label)}</span>`;
  const txUrlOf = (chainId: number, hash: string | null) => {
    const explorer = explorerOf(chainId);
    return explorer && hash ? `${explorer}/tx/${hash}` : null;
  };
  const isOurs = (provider: Address | null) => Boolean(provider && same(provider, desk));

  function display(amount: bigint, chainId: number, asset: Address) {
    const spec = registry?.chains.get(chainId)?.assets.find((a) => same(a.address, asset));
    const rule = config.caps.find((r) => r.chainId === chainId && same(r.asset, asset));
    const unit = spec ?? rule ?? (asset === zeroAddress ? { symbol: "ETH", decimals: 18 } : null);
    const text = unit ? format(amount, unit) : `${amount} units of ${asset}`;
    return chainId === config.chainId ? text : `${text} on ${chainName(chainId)}`;
  }

  let syncedAt = 0;
  const syncAll = () => {
    if (Date.now() - syncedAt < 10_000) return;
    syncedAt = Date.now();
    rec.syncAll();
  };

  let identity: Promise<Address> | null = null;
  const identityOf = () =>
    (identity ??= index.identity().catch((error: unknown) => {
      identity = null;
      throw error;
    }));

  function fetched(uri: string, hash: Hash): Promise<string | null> {
    const hit = documents.get(hash);
    if (hit && !(hit.failedAt && Date.now() - hit.failedAt > FETCH_RETRY)) return hit.value;
    if (documents.size > 500) documents.clear();
    const entry: { value: Promise<string | null>; failedAt?: number } = { value: Promise.resolve(null) };
    entry.value = fetchEvidence(uri).then(
      (text) => {
        // Kept as the record's document only when it hashes to the record; otherwise it is fetched again later.
        if (evidenceHashOf(text) !== hash) entry.failedAt = Date.now();
        return text;
      },
      () => {
        entry.failedAt = Date.now();
        return null;
      },
    );
    documents.set(hash, entry);
    return entry.value;
  }

  async function inspectNow(agentId: string, row: AgentRow | undefined): Promise<Inspection> {
    const id = BigInt(agentId);
    const identityRegistry = await identityOf();
    const readIdentity = (functionName: "ownerOf" | "getAgentWallet") =>
      reads.readContract({ address: identityRegistry, abi: identityAbi, functionName, args: [id] }).then((value) => (value === zeroAddress ? null : getAddress(value)));
    const [provider, runtime, binding, owner, wallet] = await Promise.all([reader.providerOf(id), reader.runtimeOf(id), reader.bindingOf(id), readIdentity("ownerOf").catch(() => null), readIdentity("getAgentWallet")]);
    const base = { provider: provider === zeroAddress ? null : provider, owner, wallet, checks: [], open: [], uncovered: [], quote: null };
    if (!runtime || !wallet) return { ...base, state: "missing", runtime: null };

    const indexed = index.latestRuntime(id);
    const evidenceURI = indexed && indexed.evidenceHash === runtime.evidenceHash ? indexed.evidenceURI : null;
    const summary = { evidenceType: runtime.evidenceType, measurement: runtime.measurement, evidenceHash: runtime.evidenceHash, setAt: Number(runtime.setAt), evidenceURI };
    const stored = row?.evidence && evidenceHashOf(row.evidence) === runtime.evidenceHash ? row.evidence : null;
    const served = stored ?? (evidenceURI ? await fetched(evidenceURI, runtime.evidenceHash) : null);
    if (!served) return { ...base, state: "unfetched", runtime: summary };

    const result = checkEvidence(served, { chainId: config.chainId, identityRegistry, agentId: id, agentWallet: wallet, binding, measurement: runtime.measurement, evidenceHash: runtime.evidenceHash, pins });
    const age = now() - Number(runtime.setAt);
    const checks = [...result.checks, { name: "age", ok: age <= MAX_AGE_DAYS * DAY, detail: `Recorded ${plural(Math.floor(age / DAY), "day")} ago.` }];
    const open = result.open.filter((c) => !DISCLOSURES.has(c.name));
    const uncovered = result.open.filter((c) => DISCLOSURES.has(c.name));
    const view = { ...base, runtime: summary, open, uncovered };
    if (result.doc?.type === "dev") {
      const ran = checks.filter((c) => c.name !== "attested");
      return { ...view, checks: ran, state: ran.every((c) => c.ok) ? "dev" : "failed" };
    }
    if (!checks.every((c) => c.ok) || !result.doc?.quote) return { ...view, checks, state: "failed" };
    const quote = await verdicts(result.doc.quote, runtime.evidenceHash);
    if (!quote) return { ...view, checks, open: [...open, { name: "intel", ok: false, detail: "Intel's collateral could not be fetched just now." }], state: "unchecked" };
    const all = [...checks, { name: "intel", ok: quote.ok, detail: `Intel's collateral reports ${quote.status}${quote.advisories.length ? ` with advisories ${quote.advisories.join(", ")}` : ""}.` }];
    return { ...view, checks: all, quote, state: !quote.ok ? "failed" : open.length ? "attested" : "verified" };
  }

  function inspect(agentId: string, row: AgentRow | undefined): Promise<Inspection> {
    const hit = inspections.get(agentId);
    if (hit && hit.until > Date.now()) return hit.value;
    if (inspections.size > 5_000) inspections.clear();
    const entry: { value: Promise<Inspection>; until: number; state?: RuntimeState } = { value: inspectNow(agentId, row), until: Date.now() + INSPECT_TTL, state: hit?.state };
    inspections.set(agentId, entry);
    entry.value.then(
      (i) => void (entry.state = i.state),
      () => inspections.delete(agentId),
    );
    return entry.value;
  }

  const productOf = (p: RecordPayment) => products().find((x) => x.id === p.product) ?? products().find((x) => x.payees.some((payee) => same(payee, p.payee))) ?? null;

  const paymentView = (p: RecordPayment): PaymentView => {
    const product = productOf(p);
    return {
      seq: p.seq,
      at: p.at,
      mark: p.label,
      label: p.label ? LABELS[p.label] : "No label",
      product: product ? { id: product.id, name: product.name } : null,
      payee: p.payee,
      amount: { value: p.amount, chainId: p.chainId, asset: p.asset, display: display(BigInt(p.amount), p.chainId, p.asset) },
      client: p.client,
      status: shownStatus(p.status),
      tx: p.tx,
      txUrl: p.status === "settled" ? txUrlOf(p.chainId, p.tx) : null,
      agentId: p.agentId,
    };
  };

  /**
   * The agent's hires: the engagements that name it, and those of the teams it was a seat of, which name the team's
   * first seat and list the others in their terms. A seat that ended early is out of its team from then, and one that
   * failed was refunded before it started, so it is no hire of this agent's, the team's first seat included.
   */
  function hiresOf(agentId: string): (IndexedEngagement & { team?: number })[] {
    const own = index.engagements(agentId);
    const teams = new Map(bundles.hiresOf(agentId).map((t) => [t.engagementId, t]));
    const named = new Set(own.map((e) => e.id.toString()));
    const others = [...teams.keys()].filter((id) => !named.has(id)).map((id) => index.engagement(id)).filter((e) => e !== null);
    return [...own, ...others].filter((e) => !teams.get(e.id.toString())?.failed).sort((a, b) => (a.id < b.id ? -1 : 1)).map((e) => {
      const team = teams.get(e.id.toString());
      if (!team) return e;
      const cut = team.endedAt !== null && (e.end === 0n || BigInt(team.endedAt) < e.end) ? team.endedAt : null;
      return { ...e, team: team.seats, ...(cut !== null ? { end: BigInt(cut), endedAt: cut } : {}) };
    });
  }

  /** The first transfer during an engagement ends it, as the ERC tells readers to treat it. */
  function engagementView(e: IndexedEngagement & { team?: number }, transfers: IndexedEvent[], at: number) {
    const end = e.end === 0n ? null : Number(e.end);
    const transfer = transfers.find((t) => t.at >= e.openedAt && (end === null || t.at < end));
    const endedAt = transfer?.at ?? end;
    return {
      id: e.id.toString(),
      start: Number(e.start),
      end,
      endedEarly: e.endedAt !== null,
      endedByTransfer: transfer ? transfer.at : null,
      active: Number(e.start) <= at && (endedAt === null || at < endedAt),
      termsURI: e.termsURI,
      termsHash: e.termsHash,
      openedAt: e.openedAt,
      ...(e.team ? { team: e.team } : {}),
    };
  }

  function hirersOf(agentId: string, transfers: IndexedEvent[]) {
    const at = now();
    const byClient = new Map<Address, ReturnType<typeof engagementView>[]>();
    for (const e of hiresOf(agentId)) {
      const list = byClient.get(e.client) ?? [];
      list.push(engagementView(e, transfers, at));
      byClient.set(e.client, list);
    }
    return [...byClient].map(([client, engagements]) => ({ client, engagements }));
  }

  function historyOf(events: IndexedEvent[]) {
    const first = events.find((e) => e.name !== "Transfer" && e.name !== "WalletSet");
    return events
      .filter((e) => (e.name === "Transfer" && e.args.from !== zeroAddress) || (e.name === "WalletSet" && first && e.block >= first.block))
      .map((e) =>
        e.name === "Transfer"
          ? { at: e.at, event: "transferred" as const, from: e.args.from as Address, to: e.args.to as Address, tx: e.tx }
          : { at: e.at, event: e.args.wallet ? ("wallet_set" as const) : ("wallet_cleared" as const), wallet: (e.args.wallet || null) as Address | null, tx: e.tx },
      );
  }

  async function agentData(agentId: string, { page = 1 }: { page?: number } = {}) {
    if (!/^\d{1,78}$/.test(agentId)) return null;
    const row = store.agents.get(agentId);
    const summary = index.agent(agentId);
    if (!row && !summary) return null;
    const read = await inspect(agentId, row).catch(() => null);
    const inspection: Inspection = read ?? { provider: summary?.provider ?? null, owner: null, wallet: null, state: "unavailable", runtime: null, checks: [], open: [], uncovered: [], quote: null };
    const events = index.events(agentId);
    const wallet = inspection.wallet ?? (row?.wallet as Address | undefined) ?? summary?.wallet ?? null;
    const provider = read ? inspection.provider : (summary?.provider ?? null);
    const since = provider ? (events.filter((e) => e.name === "ProviderSet" && same(e.args.provider ?? "", provider)).at(-1)?.at ?? null) : null;
    const ours = Boolean(row);
    const runs = row?.kind === "pool" ? runRecords(store, agentId).get(agentId) : undefined;
    const transfers = events.filter((e) => e.name === "Transfer" && e.args.from !== zeroAddress);

    let payments = null;
    let ledger = null;
    if (ours) {
      rec.sync(agentId);
      const total = rec.paymentCount(agentId);
      const pages = Math.max(1, Math.ceil(total / PAGE_SIZE));
      const current = Math.min(page, pages);
      payments = { total, page: current, pages, pageSize: PAGE_SIZE, items: rec.payments(agentId, { limit: PAGE_SIZE, offset: (current - 1) * PAGE_SIZE }).map(paymentView) };
      const latest: CheckpointRow | null = published ? rec.latest(agentId) : null;
      ledger = published ? { ...rec.head(agentId), export: `/agents/${agentId}/ledger.jsonl`, skillChain: `/agents/${agentId}/skills.jsonl`, checkpoints: `/agents/${agentId}/checkpoints.json`, latestCheckpoint: latest } : null;
    }

    return {
      agentId,
      runBy: { name: isOurs(provider) ? "Shipped Agents" : null, provider, since },
      service: row ? { kind: row.kind, status: row.status } : null,
      identity: { owner: inspection.owner, wallet },
      history: historyOf(events),
      runtime: { state: inspection.state, ...inspection.runtime, ageDays: inspection.runtime ? Math.floor((now() - inspection.runtime.setAt) / DAY) : null, checks: inspection.checks, notChecked: inspection.open, notCovered: inspection.uncovered, quote: inspection.quote, pins: pinsSummary() },
      hirers: hirersOf(agentId, transfers),
      record: wallet ? await recordOf(wallet) : null,
      ...(runs ? { runs } : {}),
      skills: ours && options.skills ? options.skills(agentId) : null,
      payments,
      ledger,
      legend: MARKS.map((m) => LEGEND[m]),
    };
  }

  type AgentData = NonNullable<Awaited<ReturnType<typeof agentData>>>;

  function pinsSummary() {
    if (!pins) return null;
    return {
      composeHashes: pins.composeHashes?.length ?? 0,
      appIds: [...(pins.appIds ?? [])],
      kmsIds: pins.kmsIds?.length ?? 0,
      osImages: pins.osImages?.length ?? 0,
      boot: pins.boot?.length ?? 0,
    };
  }

  function whoSection(d: AgentData) {
    const { provider, name, since } = d.runBy;
    const when = since ? ` since ${escape(dateOf(since))}` : "";
    let lines: string;
    if (d.runtime.state === "unavailable" && !provider) lines = `<p>${UNREADABLE}</p>`;
    else if (!provider) lines = `<p>No provider is named for this agent right now. A provider record lapses when the agent is transferred, until the new owner names one.</p>`;
    else lines = `<p>${name ? `<strong>${escape(name)}</strong>` : addressLink(provider, provider)} runs this agent.</p><p class="muted">Named as provider on the Engagement Registry${when}: the public record of who runs each agent and who hired it.</p>`;
    const identity = `<dl><dt>Agent wallet</dt><dd>${d.identity.wallet ? addressLink(d.identity.wallet, d.identity.wallet) : "None set"}</dd><dt>Owner</dt><dd>${d.identity.owner ? addressLink(d.identity.owner, d.identity.owner) : "Unknown"}</dd></dl>`;
    const history = d.history.length
      ? `<h3>Ownership and wallet</h3><ul class="checks">${d.history
          .map((h) => `<li>${escape(dateOf(h.at))}: ${h.event === "transferred" ? `transferred from ${addressLink(h.from)} to ${addressLink(h.to)}` : h.event === "wallet_set" ? `agent wallet set to ${addressLink(h.wallet!)}` : "agent wallet cleared"}</li>`)
          .join("")}</ul>`
      : "";
    return lines + identity + history;
  }

  function notices(d: AgentData) {
    const out: string[] = [];
    if (d.service?.status === "retired") out.push(`<p class="notice">This agent is retired and takes no new work.</p>`);
    const transfer = d.history.filter((h) => h.event === "transferred").at(-1);
    if (transfer) out.push(`<p class="notice">This agent was transferred on ${escape(dateOf(transfer.at))}. Hires that were open then are shown as ended on that date, as the Engagement Registry's rules ask readers to treat them, and its provider record lapsed.</p>`);
    const change = d.history.filter((h) => h.event !== "transferred").at(-1);
    if (change && d.runtime.setAt && change.at > d.runtime.setAt) out.push(`<p class="notice">The agent wallet changed on ${escape(dateOf(change.at))}, after the runtime evidence was recorded. That evidence no longer applies.</p>`);
    else if (change && !d.runtime.setAt && d.history.length) out.push(`<p class="notice">The agent wallet changed on ${escape(dateOf(change.at))}. Runtime evidence recorded before that date no longer applies.</p>`);
    return out.join("");
  }

  function runtimeSection(d: AgentData) {
    const r = d.runtime;
    const notChecked = r.notChecked.length;
    const evidence = r.evidenceURI ? webUrl(r.evidenceURI) : null;
    const source = !r.evidenceURI ? "an address this page has not indexed yet" : evidence ? new URL(evidence).host : "an address that is not a web address";
    const head: Record<RuntimeState, string> = {
      verified: `<div class="notice ok"><strong>Every check passed.</strong> The evidence was checked against the published values listed below, and Intel's certificates confirm the hardware quote.</div>`,
      attested: `<div class="notice ok"><strong>Attested by Intel TDX hardware.</strong> Every check that ran passed. ${escape(plural(notChecked, "item was", "items were"))} not checked against published values; they are listed below.</div>`,
      dev: `<div class="notice"><strong>Not attested.</strong> This agent runs in a development runtime, outside an enclave. Nothing here shows where its wallet key is held.</div>`,
      unchecked: `<div class="notice"><strong>Intel's check has not run yet.</strong> The evidence matches the record on chain, and Intel's certificates could not be fetched just now. This page shows the result once they can be.</div>`,
      failed: `<div class="notice bad"><strong>The evidence does not check out.</strong> The failed checks are listed below.</div>`,
      missing: `<div class="notice bad"><strong>No current evidence.</strong> The registry holds no runtime evidence for this agent's current wallet and provider. Evidence lapses when either one changes.</div>`,
      unfetched: `<div class="notice"><strong>The evidence could not be fetched.</strong> The runtime record points to ${escape(source)}, which did not serve it just now. Nothing was checked.</div>`,
      unavailable: `<div class="notice">${UNREADABLE}</div>`,
    };
    if (!r.evidenceHash) return head[r.state];
    const item = (c: Check, mark: "pass" | "fail" | "open") => `<li><span class="${mark}">${mark === "pass" ? "Passed" : mark === "fail" ? "Failed" : "Not checked"}</span> ${escape(CHECK_LABELS[c.name] ?? c.detail)}</li>`;
    const failed = r.checks.filter((c) => !c.ok);
    const passed = r.checks.filter((c) => c.ok);
    const lists = [
      failed.length ? `<h3>Failed</h3><ul class="checks">${failed.map((c) => item(c, "fail")).join("")}</ul>` : "",
      r.notChecked.length ? `<h3>Not checked</h3><ul class="checks">${r.notChecked.map((c) => item(c, "open")).join("")}</ul><p class="muted">Run <code>npm run cli -- verify agent ${escape(d.agentId)} --pins pins.json</code> in a checkout of ${REPOSITORY} with the values published for each release to check these.</p>` : "",
      passed.length ? `<h3>Passed</h3><ul class="checks">${passed.map((c) => item(c, "pass")).join("")}</ul>` : "",
      r.notCovered.length ? `<h3>Not covered by the evidence</h3><ul class="checks">${r.notCovered.map((c) => `<li>${escape(CHECK_LABELS[c.name] ?? c.detail)}</li>`).join("")}</ul>` : "",
    ].join("");
    const pinned = r.pins ? `${plural(r.pins.composeHashes, "release compose hash", "release compose hashes")}, ${plural(r.pins.appIds.length, "app id")}, ${plural(r.pins.kmsIds, "key service")}, ${plural(r.pins.osImages, "OS image")}, ${plural(r.pins.boot, "boot measurement set")}` : "None. Items that need them stay not checked.";
    const age = r.ageDays === null ? "" : ` (${r.ageDays === 0 ? "today" : `${plural(r.ageDays, "day")} ago`})`;
    const link = r.evidenceURI ? evidence : d.service ? `/agents/${d.agentId}/evidence.json` : null;
    const facts = `<dl>
<dt>Runtime</dt><dd>${r.evidenceType === "tdx" ? "Intel TDX" : r.evidenceType === "dev" ? "Development, no enclave" : escape(r.evidenceType ?? "")}</dd>
<dt>Code measurement</dt><dd class="mono">${escape(r.measurement)}</dd>
<dt>Recorded</dt><dd>${r.setAt ? `${escape(dateOf(r.setAt))}${escape(age)}` : ""}</dd>
<dt>Published values used</dt><dd>${escape(pinned)}</dd>
<dt>Document</dt><dd>${link ? `<a href="${escape(link)}" rel="nofollow">Evidence document</a>` : r.evidenceURI ? "At an address that is not a web address" : "Not indexed yet"}</dd>
</dl>`;
    // What the evidence shows is only said of evidence that passed every check that ran.
    const scope = r.state === "attested" || r.state === "verified" ? proofScope(Boolean(d.service), r.state === "verified", r.notCovered.some((c) => c.name === "envs")) : "";
    return `${head[r.state]}${lists}${facts}${scope}<p class="muted">Check it from any machine, in a checkout of ${REPOSITORY}: <code>npm run cli -- verify agent ${escape(d.agentId)}</code>.</p>`;
  }

  /** What TDX evidence shows and what it cannot, in the terms of docs/enclave.md. */
  function proofScope(ours: boolean, released: boolean, secrets: boolean) {
    const named = "Code measured as above, running on Intel TDX hardware, named this agent and its current wallet as its own.";
    const code = !ours
      ? "What that code does with the key depends on the code, which its provider publishes."
      : released
        ? "That code is a published release of Shipped Agents, which creates the agent's wallet key inside the enclave and keeps it there in sealed form."
        : "Whether that code is a published release is listed above as not checked. Shipped Agents' releases create the agent's wallet key inside the enclave and keep it there in sealed form.";
    const shows = `${named} ${code}`;
    const control = ours
      ? "That no other code can reach the keys. The agents run under Phala Cloud's key service today, so Phala, and whoever controls the deployment, could start other code that reads the sealed keys. The evidence names the code that produced it, and nothing more."
      : "That no other code can reach the keys. That depends on who controls the deployment's key service.";
    const limits = [
      control,
      "What the agent sends out. Prompts go to the model vendor, and payments, mail and requests leave the enclave.",
      ...(secrets ? ["Settings kept as encrypted secrets, such as the RPC endpoint and the model key. They are not measured, so whoever deploys can change them."] : []),
      "Protection against physical access to the hardware, or against every side channel. Intel publishes advisories for the known ones.",
    ];
    return `<h3>What this evidence shows</h3><p>${escape(shows)}</p><h3>What it does not show</h3><ul>${limits.map((l) => `<li>${escape(l)}</li>`).join("")}</ul>`;
  }

  function hirersSection(d: AgentData) {
    if (d.hirers.length === 0) return `<p>No one has hired this agent yet.</p>`;
    const blocks = d.hirers.map(({ client, engagements }) => {
      const lines = engagements.map((e) => {
        const from = `From ${dateOf(e.start)}`;
        const period = e.endedByTransfer
          ? `${from}, ended at the transfer on ${dateOf(e.endedByTransfer)}.`
          : e.end === null
            ? `${from}, with no end date.`
            : e.endedEarly
              ? `${from} until it was ended on ${dateOf(e.end)}.`
              : `${from} to ${dateOf(e.end)}.`;
        const terms = webUrl(e.termsURI);
        const line = `${escape(period)}${e.active ? ` <span class="pass">Active</span>` : ""} ${terms ? `<a class="muted" href="${escape(terms)}" rel="nofollow">Terms</a>` : `<span class="muted">Terms at an address that is not a web address</span>`}`;
        return `<p>${line}${e.team ? ` <span class="muted">One of ${e.team} seats hired together. Their one engagement's terms name every agent.</span>` : ""}</p>`;
      });
      return `<div class="hirer"><p>${addressLink(client, client)}</p>${lines.join("")}</div>`;
    });
    return `<p class="muted">Each hire is an engagement the client signed, recorded on the Engagement Registry.</p>${blocks.join("")}`;
  }

  function skillsSection(d: AgentData) {
    if (!d.skills) return "";
    const { current, history } = d.skills;
    // The public record names a seat's own skill by its hash alone: its name is its client's.
    const named = (s: { source: string; name: string }) => (s.source === "upload" ? "A seat's own skill" : s.name);
    const rows = current.map((s) => [escape(named(s)), escape(SKILL_SOURCES[s.source] ?? s.source), escape(s.productVersion ? `${s.version} (catalog version ${s.productVersion})` : s.version), `<code>${escape(s.hash)}</code>`, escape(dateOf(s.at))]);
    const now = rows.length ? table("Skills loaded now", ["Skill", "Source", "Version", "Hash", "Since"], rows) : `<p>This agent loads no skills right now.</p>`;
    const changes = history.slice(0, 10).map((h) => [escape(dateOf(h.at)), escape(SKILL_ACTIONS[h.action] ?? h.action), escape(h.source === "upload" ? "A seat's own skill" : h.name || "All of the seat's skills"), escape(h.productVersion ? `${h.version} (catalog version ${h.productVersion})` : h.version), h.hash ? `<code>${escape(h.hash)}</code>` : ""]);
    const recent = changes.length ? table("Recent changes, newest first", ["Date", "Change", "Skill", "Version", "Hash"], changes) : "";
    return `<h2>Skills</h2><p class="muted">The skills this agent loads, each with the hash of its files. A seat's client can upload skills or pick them from the catalog. A job loads the catalog skills its terms name, each at the version and hash named there.</p>${now}${recent}<p class="muted"><a href="/v1/agents/${escape(d.agentId)}/skills">Every change, with hashes</a></p>`;
  }

  function recordSection(record: ShippedRecord | null) {
    if (!record) return `<p>Shipped's record could not be loaded right now. Try again in a few minutes.</p>`;
    const r = record.record;
    // Shipped's own buckets: `delivered` is accepted work, `notShipped` adds jobs given up or refunded whole with no
    // ruling, and `unruled` is a job settled with no ruling at a split that paid the worker a share.
    const rows: [string, number][] = [
      ["Jobs opened", r.opened],
      ["Accepted", r.delivered],
      ["Partly delivered", r.partial],
      ["Rejected, given up or refunded", r.notShipped],
      ["Void", r.void],
      ["Settled without a ruling", r.unruled],
      ["Open now", r.open],
      ["Settled", r.settled],
    ];
    return `<p class="muted">These are the jobs this agent's wallet opened as worker on Shipped, and how each was ruled. A job nobody rules on settles at the split its terms set for that: it counts as settled without a ruling when the split paid the agent a share, and as refunded when all of it went back to the client.</p><dl>${rows.map(([label, n]) => `<dt>${label}</dt><dd>${n}</dd>`).join("")}</dl>`;
  }

  const productCell = (p: PaymentView) => (p.product ? `<a href="/products/${escape(p.product.id)}">${escape(p.product.name)}</a>` : addressLink(p.payee));
  const txCell = (p: PaymentView) => (p.status === "paid" ? (p.txUrl ? `<a href="${escape(p.txUrl)}">Paid</a>` : p.tx ? `<span class="mono" title="${escape(p.tx)}">Paid</span>` : "Paid") : "Pending");

  const duration = (seconds: number) => seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m ${seconds % 60}s`;

  function runsSection(runs: AgentData["runs"]) {
    if (!runs) return "";
    const { open, timed, medianStartSeconds, medianDeliverySeconds, paidLeads, paidSpecialistCalls } = runs;
    const timing = timed && medianStartSeconds !== null && medianDeliverySeconds !== null
      ? `<p>Across ${plural(timed, "settled lead run")}, the median time to the first recorded model turn was ${duration(medianStartSeconds)}. Median time to delivery was ${duration(medianDeliverySeconds)}. Both include payment, opening and queue time.</p>` : "";
    const payments = [];
    if (paidLeads) payments.push(`${usdgText(BigInt(runs.leadPaid))} USDG for ${plural(paidLeads, "run")} as lead`);
    if (paidSpecialistCalls) payments.push(`${usdgText(BigInt(runs.specialistPaid))} USDG for ${plural(paidSpecialistCalls, "specialist call")}`);
    const paid = payments.length ? `<p>This agent received ${payments.join(" and ")}. These totals count confirmed worker fees and exclude separate API reimbursements.</p>` : "";
    return `<h2>Runs on this desk</h2><p>${plural(open, "open lead run")}.</p>${timing}${paid}`;
  }

  function paymentsSection(d: AgentData) {
    if (!d.payments) return `<p>Shipped Agents keeps payment records only for the agents it runs. This agent's payments are not on this record.</p>`;
    const intro = `<p class="muted">Every payment this agent made, labelled with the reason for it.</p>${legendOf(MARKS)}`;
    if (d.payments.total === 0) return `${intro}<p>This agent has not paid for anything yet.</p>`;
    const rows = d.payments.items.map((p) => [escape(dateOf(p.at)), `<strong>${escape(p.label)}</strong>`, productCell(p), escape(p.amount.display), p.client ? addressLink(p.client) : "None", txCell(p)]);
    return intro + table(`${plural(d.payments.total, "payment")}, newest first`, ["Date", "Label", "Product", "Amount", "Client", "Transaction"], rows) + pager(`/agents/${d.agentId}`, d.payments.page, d.payments.pages);
  }

  function ledgerSection(d: AgentData) {
    if (!d.ledger) return "";
    const { count, latestCheckpoint: c } = d.ledger;
    const checkpoint = !c
      ? "No checkpoint has been made yet."
      : c.type === "dev"
        ? `The latest checkpoint covers ${plural(c.count, "entry", "entries")} and comes from a development runtime, so it is not attested.`
        : `The latest attested checkpoint covers ${plural(c.count, "entry", "entries")} and was made on ${dateOf(c.at)}.`;
    return `<h2>Ledger</h2><p>The payments above come from this agent's public ledger: one line per ledger entry, each hashing the one before, with every purpose replaced by a commitment. It has ${escape(plural(count, "entry", "entries"))}. ${escape(checkpoint)}</p><p><a href="${escape(d.ledger.export)}">Ledger</a> · <a href="${escape(d.ledger.skillChain)}">Skill chain</a> · <a href="${escape(d.ledger.checkpoints)}">Checkpoints</a></p><p class="muted">The skill chain records the skills a hire's terms name that the agent loaded for it: one line per hire and skill, written at its first load, each hashing the one before. Every checkpoint covers it with the ledger.</p><p class="muted">Check it from any machine, in a checkout of ${REPOSITORY}: <code>npm run cli -- verify ledger ${escape(d.agentId)}</code>. It recomputes the chain, checks it against the latest checkpoint's quote and looks up every paid transaction on chain.</p>`;
  }

  const supportsPriors = (id: string) => !config.dev && config.chainId === ROBINHOOD && PRIORS_ID.test(id);

  async function priorsCheck(id: string) {
    if (!supportsPriors(id) || !(store.agents.get(id) || index.agent(id))) return null;
    return checkPriors(id, options.fetchPriors);
  }

  async function agentPage(agentId: string, query: { page?: number } = {}): Promise<string | null> {
    const d = await agentData(agentId, query);
    if (!d) return null;
    const runBy = d.runBy.name ? `Run by ${d.runBy.name}.` : d.runBy.provider ? `Run by ${short(d.runBy.provider)}. Shipped Agents does not run this agent; this page shows what the public record says about it.` : "No provider is named for this agent right now.";
    const lede = `${runBy}${d.service ? ` ${KIND_LABELS[d.service.kind]}` : ""}`;
    return layout(
      `Agent ${d.agentId} · Shipped Agents`,
      `<h1>Agent ${escape(d.agentId)}</h1><p class="lede">${escape(lede)}</p>${notices(d)}
<h2>Who runs it</h2>${whoSection(d)}
<h2>Runtime evidence</h2>${runtimeSection(d)}
<h2>Who hired it</h2>${hirersSection(d)}
${skillsSection(d)}
<h2>Record on Shipped</h2>${recordSection(d.record)}
${runsSection(d.runs)}
${supportsPriors(d.agentId) ? `<h2>Credit history</h2><p><a href="/agents/${escape(d.agentId)}/priors" rel="nofollow">Check repayments on Priors</a></p><p class="muted">The desk sends only the public agent ID to Priors when you open this link.</p>` : ""}
<h2>Payments</h2>${paymentsSection(d)}
${ledgerSection(d)}
<footer class="muted"><a href="/agents/${escape(d.agentId)}/data.json">This page as JSON</a> · <a href="/agents">All agents</a></footer>`,
    );
  }

  /** `?provider=shipped` is the desk; any other value has to be an address. */
  const providerOf = (value: string | undefined): Address | undefined | null => {
    if (!value) return undefined;
    if (value === "shipped") return desk;
    return isAddress(value, { strict: false }) ? getAddress(value) : null;
  };

  function agentsData({ page = 1, provider: raw, sort = "recent" }: { page?: number; provider?: string; sort?: string } = {}) {
    const provider = providerOf(raw);
    if (provider === null) return null;
    const order = sort === "id" ? "id" : "recent";
    const total = index.count(provider);
    const pages = Math.max(1, Math.ceil(total / PAGE_SIZE));
    const current = Math.min(page, pages);
    const rows = index.agents({ provider, sort: order, limit: PAGE_SIZE, offset: (current - 1) * PAGE_SIZE });
    const at = now();
    const agents = rows.map((a: IndexedAgent) => {
      const hires = hiresOf(a.agentId);
      const active = hires.filter((e) => Number(e.start) <= at && (e.end === 0n || at < Number(e.end)) && !(a.transferredAt && a.transferredAt >= e.openedAt)).length;
      return {
        agentId: a.agentId,
        runBy: isOurs(a.provider) ? "Shipped Agents" : null,
        provider: a.provider,
        hires: hires.length,
        activeHires: active,
        clients: new Set(hires.map((e) => e.client)).size,
        runtime: { recordedAt: a.runtimeAt, voidSince: a.runtimeVoidAt, checked: inspections.get(a.agentId)?.state ?? null },
        lastActivity: a.lastAt,
        transferredAt: a.transferredAt,
        url: `/agents/${a.agentId}`,
      };
    });
    return { total, page: current, pages, pageSize: PAGE_SIZE, sort: order, provider: provider ?? null, providers: index.providers(), agents };
  }

  async function agentsIndex(query: { page?: number; provider?: string; sort?: string } = {}, d = agentsData(query)): Promise<string> {
    if (!d) return notFoundPage("That provider filter is not an address.");
    const runtimeCell = (r: (typeof d.agents)[number]["runtime"]) =>
      r.recordedAt === null ? "None" : r.voidSince !== null ? `Void since ${dateOf(r.voidSince)}` : `Recorded ${dateOf(r.recordedAt)}${r.checked ? `. ${STATE_LABELS[r.checked]}` : ""}`;
    const rows = d.agents.map((a) => [
      `<a href="${escape(a.url)}">Agent ${escape(a.agentId)}</a>`,
      a.runBy ? escape(a.runBy) : a.provider ? `<a class="mono" href="/agents?provider=${escape(a.provider)}" title="${escape(a.provider)}">${escape(short(a.provider))}</a>` : "No provider now",
      escape(`${a.hires}${a.activeHires ? `, ${a.activeHires} active` : ""}`),
      escape(runtimeCell(a.runtime)),
      escape(dateOf(a.lastActivity)),
    ]);
    const filter = d.provider ? (same(d.provider, desk) ? "run by Shipped Agents" : `run by ${short(d.provider)}`) : "on the registry";
    const provider = d.provider ? `provider=${same(d.provider, desk) ? "shipped" : d.provider}&` : "";
    const extra = `${provider}${d.sort === "id" ? "sort=id&" : ""}`;
    const list = d.total ? table(`${plural(d.total, "agent")} ${filter}, ${d.sort === "id" ? "by id" : "most recent activity first"}`, ["Agent", "Run by", "Hires", "Runtime evidence", "Last activity"], rows) : `<p>No agents are on the registry yet.</p>`;
    const order = d.sort === "id" ? `<a href="/agents?${escape(provider.slice(0, -1))}">Most recent first</a>` : `<a href="/agents?${escape(provider)}sort=id">By id</a>`;
    const filters = `<p class="muted">Show <a href="/agents">every agent</a> · <a href="/agents?provider=shipped">agents run by Shipped Agents</a> · ${order}</p>`;
    return layout(
      "Agents · Shipped Agents",
      `<h1>Agents</h1><p class="lede">Every agent on the Engagement Registry, whoever runs it. Each page shows who runs the agent, its runtime evidence and who hired it. Agents run by Shipped Agents also show every payment they made.</p>${ownAgents()}<h2>On the registry</h2>${filters}${list}${pager("/agents", d.page, d.pages, extra)}<footer class="muted"><a href="/agents.json${extra ? `?${escape(extra.slice(0, -1))}` : ""}">This list as JSON</a></footer>`,
    );
  }

  /** This desk's own agents as a client choosing one sees them: name, what each takes, whether it is free, skills and accepted work. */
  function ownAgents(): string {
    const listed = roster({ store, ready: options.agentReady, skills: (agentId) => options.skills?.(agentId) ?? { current: [], history: [] } });
    if (!listed.length) return "";
    const heldSeats = new Set(store.agents.list().filter(held).map((r) => r.agent_id));
    const work = (r: RosterEntry["record"], takes: RosterEntry["takes"]) => {
      if (takes.includes("seat")) return plural(r.seatMonths, "seat month");
      const items = [`${plural(r.jobsAccepted, "job")} accepted`, `${plural(r.jobsRefunded, "job")} refunded`, `${plural(r.runsDelivered, "run")} delivered`];
      if (r.runs?.paidSpecialistCalls) items.push(plural(r.runs.paidSpecialistCalls, "paid specialist call"));
      if (r.runs?.timed && r.runs.medianDeliverySeconds !== null) items.push(`${duration(r.runs.medianDeliverySeconds)} median delivery across ${plural(r.runs.timed, "settled run")}`);
      return items.join(", ");
    };
    const rows = listed.map((a) => [
      `<a href="/agents/${escape(a.agentId)}">${escape(a.name)}</a>`,
      escape(a.takes.includes("seat") ? "A monthly seat" : a.takes.includes("job") ? "Jobs and commissioned runs" : "Commissioned runs"),
      escape(a.free ? "Free now" : heldSeats.has(a.agentId) ? "Held by a client" : "Not taking work"),
      a.skills.length ? a.skills.map((k) => `<span class="mono">${escape(k.name)}</span>`).join(", ") : heldSeats.has(a.agentId) ? "Not shown while a client holds it" : "None yet",
      escape(work(a.record, a.takes)),
    ]);
    return `<h2>This desk's agents</h2><p>Name one when you ask for a quote, or leave it to the desk. Each agent's page has its full record.</p>${table(`${plural(listed.length, "agent")} run by this desk`, ["Agent", "Takes", "Now", "Skills it loads", "Accepted work"], rows)}<p class="muted"><a href="/v1/agents">This list as JSON</a></p>`;
  }

  function totalsOf(payments: PaymentView[]): Total[] {
    const sums = new Map<string, Total & { units: bigint }>();
    for (const p of payments) {
      const key = `${p.amount.chainId}:${p.amount.asset}`;
      const sum = sums.get(key) ?? { chainId: p.amount.chainId, asset: p.amount.asset, amount: "0", display: "", units: 0n };
      sum.units += BigInt(p.amount.value);
      sums.set(key, sum);
    }
    return [...sums.values()].map(({ units, ...t }) => ({ ...t, amount: units.toString(), display: display(units, t.chainId, t.asset) }));
  }

  function productData(productId: string, { label, page = 1 }: { label?: string; page?: number } = {}) {
    const product = products().find((p) => p.id === productId) ?? null;
    const listing = options.listing?.(productId) ?? null;
    if (!product && !listing) return null;
    syncAll();
    const name = listing?.name ?? product!.name;
    const filter = { id: productId, payees: [...new Set([...(product?.payees ?? []), ...(listing?.provenPayees ?? [])])] };
    const shipped = new Set((options.excluded?.() ?? []).map((w) => w.address.toLowerCase()));
    // A call at no charge moved no money: it is neither listed nor counted as demand.
    const ofLabel = (mark: Mark) => rec.productPayments(filter, { label: mark, limit: -1 }).filter((p) => BigInt(p.amount) > 0n).map(paymentView);
    const byLabel = Object.fromEntries(MARKS.map((m) => [m, ofLabel(m)])) as Record<Mark, PaymentView[]>;
    const outside = (p: PaymentView) => !(p.client && shipped.has(p.client.toLowerCase()));
    const earned = byLabel.earned.filter((p) => p.status === "paid");
    const figure = (list: PaymentView[]) => {
      const paid = list.filter((p) => p.status === "paid");
      return { totals: totalsOf(paid), payments: paid.length, agents: new Set(paid.map((p) => p.agentId)).size, clients: new Set(paid.map((p) => p.client).filter(Boolean)).size, pending: list.length - paid.length };
    };
    const shown = label && MARKS.includes(label as Mark) ? (label as Mark) : null;
    const section = (mark: Mark) => {
      const list = byLabel[mark];
      const pages = Math.max(1, Math.ceil(list.length / PAGE_SIZE));
      const current = shown === mark ? Math.min(page, pages) : 1;
      const size = shown === mark ? PAGE_SIZE : PRODUCT_ROWS;
      return { total: list.length, page: current, pages: shown === mark ? pages : Math.max(1, Math.ceil(list.length / PRODUCT_ROWS)), items: list.slice((current - 1) * size, current * size) };
    };
    return {
      id: productId,
      name,
      listing,
      totals: {
        earned: { ...figure(byLabel.earned.filter(outside)), shippedClients: earned.filter((p) => !outside(p)).length },
        commissioned: figure(byLabel.commissioned),
      },
      payments: { earned: section("earned"), commissioned: section("commissioned") },
      shown,
      legend: MARKS.map((m) => LEGEND[m]),
    };
  }

  function productPage(productId: string, query: { label?: string; page?: number } = {}): string | null {
    const d = productData(productId, query);
    return d ? productDocument(d, addressLink, txCell) : null;
  }

  return {
    agentData,
    agentPage,
    priorsCheck,
    agentsData,
    agentsIndex,
    productData,
    productPage,
    /** Where the record is read from, for readers who check it against the chain. */
    source: { chainId: config.chainId, registry: config.engagementRegistry, fromBlock: config.registryFromBlock.toString() },
    /** Whether this desk keeps the agent's ledger. Only those agents have an export and checkpoints. */
    keeps: (agentId: string) => /^\d{1,78}$/.test(agentId) && Boolean(store.agents.get(agentId)),
  };
}

export type Site = ReturnType<typeof pages>;
export type ProductData = NonNullable<ReturnType<Site["productData"]>>;

const figureLine = (title: string, f: { totals: Total[]; payments: number; clients: number; pending: number }, note: string, first = false) =>
  `<p${first ? ' class="first"' : ""}><strong>${escape(title)}:</strong> ${escape(f.totals.length ? f.totals.map((t) => t.display).join("; ") : "None yet")}</p><p class="muted">${escape(
    f.payments ? `${plural(f.payments, "settled payment")} for ${plural(f.clients, "client")}.` : "No settled payments.",
  )}${f.pending ? ` ${escape(plural(f.pending, "payment"))} still pending ${f.pending === 1 ? "is" : "are"} listed and not counted.` : ""} ${escape(note)}</p>`;

/**
 * One product's page: its earned total first, its commissioned total as a separate line (never added together), the
 * payments behind each figure, and the catalog listing when the product is listed.
 * With no record (`totals: null`), the page points to the one that has it.
 */
/** The web app's build sheet, opened on a monthly seat with this product's skill already chosen. */
export const hireWith = (id: string) => `/hire#product=seat&skills=${encodeURIComponent(id)}`;

export function productDocument(
  d: Omit<ProductData, "totals" | "payments" | "shown"> & { totals: ProductData["totals"] | null; payments: ProductData["payments"] | null; shown: Mark | null },
  addressLink: (value: string, label?: string) => string = (value, label = short(value)) => `<span class="mono" title="${escape(value)}">${escape(label)}</span>`,
  txCell: (p: PaymentView) => string = (p) => (p.status === "paid" ? "Paid" : "Pending"),
) {
  const listing = d.listing;
  const name = undirected(d.name);
  const site = listing ? webUrl(listing.site) : null;
  const notes: Record<Mark, string> = { earned: "This is the figure that counts as demand.", commissioned: "Paid for by the product's own team; never counted as demand." };
  let totals = `<p>What Shipped agents have paid ${escape(name)}, by label, is on <a href="/products/${escape(d.id)}">its record page</a>.</p>`;
  let sections = "";
  if (d.totals && d.payments) {
    const t = d.totals;
    const excluded = t.earned.shippedClients ? ` ${plural(t.earned.shippedClients, "earned payment")} made on jobs for wallets Shipped Agents runs ${t.earned.shippedClients === 1 ? "is" : "are"} left out of it.` : "";
    totals = `<div class="totals">${figureLine("Earned", t.earned, notes.earned + excluded, true)}${figureLine("Commissioned", t.commissioned, notes.commissioned)}</div><p class="muted">Totals count settled payments in each asset. They are never added together.</p>`;
    const rowsOf = (items: PaymentView[]) => items.map((p) => [escape(dateOf(p.at)), `<a href="/agents/${escape(p.agentId)}">Agent ${escape(p.agentId)}</a>`, escape(p.amount.display), p.client ? addressLink(p.client) : "None", txCell(p)]);
    const block = (mark: Mark) => {
      const s = d.payments![mark];
      const title = `${LABELS[mark]} payments`;
      if (d.shown && d.shown !== mark) return "";
      if (s.total === 0) return `<h2>${title}</h2><p>None yet.</p>`;
      const more = !d.shown && s.total > s.items.length ? `<p><a href="/products/${escape(d.id)}?label=${mark}">All ${escape(plural(s.total, `${mark} payment`))}</a></p>` : "";
      const pages = d.shown === mark ? pager(`/products/${d.id}`, s.page, s.pages, `label=${mark}&`) : "";
      return `<h2>${title}</h2>${table(`${plural(s.total, "payment")}, newest first`, ["Date", "Agent", "Amount", "Client", "Transaction"], rowsOf(s.items))}${more}${pages}`;
    };
    sections = MARKS.map(block).join("");
  }
  const listed = listing
    ? `<h2>Listing</h2><dl>
<dt>Site</dt><dd>${site ? `<a href="${escape(site)}" rel="nofollow noopener">${escape(new URL(site).hostname)}</a>` : escape(listing.site)}</dd>
<dt>Listed</dt><dd>${escape(dateOf(listing.listedAt))}, version ${listing.version}${listing.updatePending ? ". An update is in review." : ""}</dd>
<dt>Owner wallet</dt><dd><code>${escape(listing.owner)}</code></dd>
<dt>Payees</dt><dd>${listing.payees.map((a) => `<code>${escape(a)}</code> <span class="muted">${listing.provenPayees.includes(a) ? (a === listing.owner ? "The owner's wallet." : "Signed for this product.") : "Not signed for this product, so payments to it are not counted here."}</span>`).join("<br>") || "None"}</dd>
<dt>Hosts</dt><dd>${listing.skill.hosts.map((h) => escape(h)).join(", ") || "None"}</dd>
<dt>Skill hash</dt><dd><code>${escape(listing.skill.hash)}</code></dd>
</dl><p><a href="/v1/catalog/${escape(d.id)}/bundle">The skill's files</a> are public, so anyone can check them against the hash.</p><p><a href="${escape(hireWith(d.id))}">Hire an agent with this skill</a>: a monthly seat with it already chosen, which you read in full before anything is signed.</p>${
        listing.versions.length
          ? table(
              "Approved versions, newest first",
              ["Version", "Skill", "Listed", "Hash"],
              listing.versions
                .slice()
                .reverse()
                .map((v) => [String(v.version), escape(v.skillVersion), escape(dateOf(v.approvedAt)), `<code>${escape(v.hash)}</code>`]),
            )
          : ""
      }`
    : `<h2>Listing</h2><p>This product is not listed in the catalog. Payments to its declared wallets are labelled all the same.</p>`;
  const lede = listing ? escape(undirected(listing.description)) : `What Shipped agents paid ${escape(name)}, by the reason for each payment.`;
  return layout(
    `${name} · Shipped Agents`,
    `<h1>${escape(name)}</h1><p class="lede">${lede}</p>${totals}<h2>How payments to it are labelled</h2>${legendOf(MARKS)}${sections}${listed}
<footer class="muted"><a href="/products/${escape(d.id)}/data.json">This page as JSON</a> · <a href="/catalog">Catalog</a></footer>`,
  );
}

/**
 * Quote verdicts by evidence hash, kept in sqlite for VERDICT_TTL, so a quote is checked against Intel's collateral
 * once a day and a later change in Intel's TCB data reaches the page. A verdict past that is not used: the quote is
 * checked again, and when the collateral cannot be reached nothing is stored and the check is tried again after
 * QUOTE_RETRY.
 */
function quoteVerdicts(db: DatabaseSync, verify: (quote: Hex, pccsUrl?: string) => Promise<QuoteVerdict>, pccsUrl: string | undefined, now: () => number) {
  db.exec("create table if not exists quote_verdicts (evidence_hash text primary key, ok integer not null, status text not null, advisories text not null, checked_at integer not null)");
  const pending = new Map<Hash, Promise<QuoteVerdict | null>>();
  const failedAt = new Map<Hash, number>();

  return (quote: Hex, evidenceHash: Hash): Promise<QuoteVerdict | null> => {
    const row = db.prepare("select ok, status, advisories from quote_verdicts where evidence_hash = ? and checked_at > ?").get(evidenceHash, now() - VERDICT_TTL) as { ok: number; status: string; advisories: string } | undefined;
    if (row) return Promise.resolve({ ok: row.ok === 1, status: row.status, advisories: JSON.parse(row.advisories) as string[] });
    const inFlight = pending.get(evidenceHash);
    if (inFlight) return inFlight;
    if ((failedAt.get(evidenceHash) ?? 0) > Date.now() - QUOTE_RETRY) return Promise.resolve(null);

    const run = verify(quote, pccsUrl)
      .then((verdict) => {
        db.prepare("insert or replace into quote_verdicts (evidence_hash, ok, status, advisories, checked_at) values (?, ?, ?, ?, ?)").run(evidenceHash, verdict.ok ? 1 : 0, verdict.status, JSON.stringify(verdict.advisories), now());
        return verdict;
      })
      .catch(() => {
        failedAt.set(evidenceHash, Date.now());
        return null;
      })
      .finally(() => pending.delete(evidenceHash));
    pending.set(evidenceHash, run);
    return run;
  };
}

function priorsDocument(id: string, check: PriorsCheck | null) {
  const record = check?.record;
  const summary: Record<PriorsCheck["verdict"], string> = {
    "no record": "Priors has no loan record for this agent.",
    "no repayments yet": "This agent has a Priors record with no repayments yet.",
    repaid: "Priors has recorded repayments for this agent.",
    defaulted: "This agent has defaulted on a Priors loan.",
  };
  return layout(
    `Priors credit history for agent ${id} · Shipped Agents`,
    `<h1>Agent ${escape(id)} on Priors</h1>
<p class="lede">Priors reports this agent's loan history on Robinhood Chain. See the agent's Shipped record for hires and job outcomes.</p>
<p class="notice">${check ? summary[check.verdict] : "The desk could not read the Priors record. Try again later."}</p>
${record ? `<dl><dt>Loans repaid</dt><dd>${record.loansRepaid}</dd><dt>Open loans</dt><dd>${record.activeLoans}</dd></dl>
${record.frozen ? "<p>Priors has frozen this agent's credit.</p>" : ""}
${record.ownerDefaulted ? "<p>Priors reports a default by the current owner.</p>" : ""}` : ""}
${check ? `<p class="muted">Priors snapshot at block ${check.block} · ${escape(formatTime(check.timestamp))}</p>` : ""}
<p><a href="/agents/${escape(id)}">Back to agent ${escape(id)} on Shipped</a> · <a href="${escape(priorsAgentUrl(id))}" rel="noreferrer">Open the record on Priors</a></p>`,
  );
}

const HTML = "text/html; charset=utf-8";
const JSON_TYPE = "application/json; charset=utf-8";

function send(c: Context, body: string, type: string, maxAge: number, extra: Record<string, string> = {}) {
  return c.body(body, 200, { ...RECORD_HEADERS, "content-type": type, "cache-control": `public, max-age=${maxAge}, stale-while-revalidate=${maxAge * 5}`, "access-control-allow-origin": "*", ...extra });
}
const missing = (c: Context, json: boolean, what: string) =>
  json ? c.json({ error: "not_found", detail: `${what} Every agent is listed at /agents.json.` }, 404, { "access-control-allow-origin": "*" }) : c.html(notFoundPage(what), 404, RECORD_HEADERS);

/**
 * The record's routes, for a desk whose api.ts views leave out `agentsIndex`, `agentPage` and `agentData`:
 * - `GET /agents`, `/agents.json` (`?page`, `?provider=shipped|0x…`, `?sort=recent|id`)
 * - `GET /agents/:id`, `/agents/:id/data.json` (`?page`)
 * - `GET /agents/:id/priors` on Robinhood Chain outside development
 * - `GET /agents/:id/ledger.jsonl`, `/agents/:id/skills.jsonl`, `/agents/:id/checkpoints.json`, `/agents/:id/checkpoints/:n.json`
 * - `GET /products/:id`, `/products/:id/data.json` (`?label=earned|commissioned&page`)
 */
export function mountRecord(app: Hono, { site, record }: { site: Site; record?: PublicRecord }) {
  const query = (c: Context) => ({ page: pageOf(c.req.query("page")), provider: c.req.query("provider"), sort: c.req.query("sort"), label: c.req.query("label") });
  const json = (value: unknown) => JSON.stringify(value);

  app.get("/agents", async (c) => {
    const q = query(c);
    const data = site.agentsData(q);
    return data ? send(c, await site.agentsIndex(q, data), HTML, 60) : missing(c, false, "That provider filter is not an address.");
  });
  app.get("/agents.json", (c) => {
    const data = site.agentsData(query(c));
    return data ? send(c, json(data), JSON_TYPE, 60) : missing(c, true, "That provider filter is not an address.");
  });
  app.get("/agents/:id/data.json", async (c) => {
    const data = await site.agentData(c.req.param("id"), query(c));
    return data ? send(c, json(data), JSON_TYPE, 60) : missing(c, true, `No agent ${c.req.param("id")} is on the record: no desk on this Engagement Registry runs it.`);
  });
  app.get("/agents/:id/priors", async (c) => {
    const id = c.req.param("id");
    if (c.req.method === "HEAD" || [c.req.header("sec-purpose"), c.req.header("purpose")].some((h) => h?.toLowerCase().includes("prefetch"))) {
      return c.body(null, 204, { "cache-control": "no-store" });
    }
    try {
      const check = await site.priorsCheck(id);
      if (!check) return missing(c, false, "No Priors check is available for this agent on this desk.");
      return send(c, priorsDocument(id, check), HTML, 30, { "x-robots-tag": "noindex" });
    } catch (error) {
      if (!(error instanceof DeskError && error.code === "priors_unavailable")) throw error;
      return c.html(priorsDocument(id, null), 502, { ...RECORD_HEADERS, "cache-control": "no-store" });
    }
  });
  app.get("/agents/:id/ledger.jsonl", (c) => {
    const id = c.req.param("id");
    if (!record || !site.keeps(id)) return missing(c, true, `This desk does not run agent ${id}, so it publishes no ledger for it.`);
    const text = record.exportOf(id);
    const { head } = record.head(id);
    const etag = `"${head}"`;
    if (c.req.header("if-none-match") === etag) return c.body(null, 304, { etag });
    return send(c, text, "application/jsonl; charset=utf-8", 30, { etag, "content-disposition": `inline; filename="agent-${id}-ledger.jsonl"` });
  });
  app.get("/agents/:id/skills.jsonl", (c) => {
    const id = c.req.param("id");
    if (!record || !site.keeps(id)) return missing(c, true, `This desk does not run agent ${id}, so it publishes no skill chain for it.`);
    return send(c, record.skillExport(id), "application/jsonl; charset=utf-8", 30, { "content-disposition": `inline; filename="agent-${id}-skills.jsonl"` });
  });
  app.get("/agents/:id/checkpoints.json", (c) => {
    const id = c.req.param("id");
    if (!record || !site.keeps(id)) return missing(c, true, `This desk does not run agent ${id}, so it publishes no checkpoints for it.`);
    const latest = record.checkpointDoc(id);
    return send(c, json({ agentId: id, ...site.source, ...record.head(id), checkpoints: record.checkpoints(id), latest: latest ? JSON.parse(latest) : null }), JSON_TYPE, 60);
  });
  app.get("/agents/:id/checkpoints/:file", (c) => {
    const id = c.req.param("id");
    const n = c.req.param("file").match(/^(\d{1,9})\.json$/)?.[1];
    const doc = record && n && site.keeps(id) ? record.checkpointDoc(id, Number(n)) : null;
    return doc ? send(c, doc, JSON_TYPE, 300) : missing(c, true, `No such checkpoint for agent ${id}.`);
  });
  app.get("/agents/:id", async (c) => {
    const html = await site.agentPage(c.req.param("id"), query(c));
    return html ? send(c, html, HTML, 60, RECORD_HEADERS) : missing(c, false, `No agent ${c.req.param("id")} is on the record: no desk on this Engagement Registry runs it.`);
  });
  app.get("/products/:id/data.json", (c) => {
    const data = site.productData(c.req.param("id"), query(c));
    return data ? send(c, json(data), JSON_TYPE, 60) : missing(c, true, `No product ${c.req.param("id")} is on the record.`);
  });
  app.get("/products/:id", (c) => {
    const html = site.productPage(c.req.param("id"), query(c));
    return html ? send(c, html, HTML, 60) : missing(c, false, `No product ${c.req.param("id")} is on the record.`);
  });
}
