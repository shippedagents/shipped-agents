// Writes the parts of the documentation that are taken from the code, so they cannot drift from it:
//
//   docs/openapi.json                the desk's OpenAPI document, which the docs site renders as its API reference
//   docs/reference/cli.md            every command's help, as the CLI prints it
//   docs/reference/configuration.md  every setting the code reads, from .env.example and the code itself
//   docs/reference/errors.md         every error code the desk answers with, and the rate limits
//   docs/reference/mcp.md            the tools each MCP server lists
//   docs/reference/jobs-mcp.md       the jobs MCP server's settings, instructions, tools and refusals
//
//   node --disable-warning=ExperimentalWarning ops/docs-reference.ts           write them
//   node --disable-warning=ExperimentalWarning ops/docs-reference.ts --check   exit 1 when any of them is stale
//
// Hand-written prose stays in those files; only the blocks between <!-- generated:<name> --> and
// <!-- /generated:<name> --> are replaced.
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import type { McpServer } from "@modelcontextprotocol/server";
import { privateKeyToAccount } from "viem/accounts";
import { DEEDS } from "../src/chain.ts";
import { createClient } from "../src/client.ts";
import { DEFAULT_LIMITS, SEALED_SETTINGS } from "../src/config.ts";
import { isSecretSetting } from "../src/evidence.ts";
import { createJobsServer, DRY_RUN, REFUSALS, type JobsChain, type JobWrites } from "../src/jobs-mcp.ts";
import { RATE_LIMITED, SHUTTING_DOWN } from "../src/limits.ts";
import { createMcpServer, type McpOptions } from "../src/mcp.ts";
import { openapi } from "../src/openapi.ts";
import { RULES as BOARD_RULES } from "../src/board/rules.ts";
import { RULES } from "../src/skills/rules.ts";
import { cell as tableCell, DESK } from "./api-docs.ts";
import { DOCKER_SETTINGS } from "./release-compose.ts";

export const ROOT = join(import.meta.dirname, "..");
const at = (...parts: string[]) => join(ROOT, ...parts);
const cell = (text: string) => tableCell(text.replace(/\s*\n\s*/g, " ").trim());

function files(dir: string, pattern: RegExp): string[] {
  return readdirSync(at(dir), { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return entry.name === "out" || entry.name === "node_modules" ? [] : files(path, pattern);
    return pattern.test(entry.name) ? [path] : [];
  });
}

function splice(text: string, name: string, block: string): string {
  const open = `<!-- generated:${name} -->`;
  const close = `<!-- /generated:${name} -->`;
  const start = text.indexOf(open);
  const end = text.indexOf(close);
  if (start < 0 || end < start) throw new Error(`The file has no ${open} ... ${close} block.`);
  return `${text.slice(0, start + open.length)}\n\n${block.trim()}\n\n${text.slice(end)}`;
}

const CLI_COMMANDS: [string, string[]][] = [
  ["shipped-agents", []],
  ["hire job", ["hire", "job"]],
  ["hire run", ["hire", "run"]],
  ["hire seat", ["hire", "seat"]],
  ["status", ["status"]],
  ["list", ["list"]],
  ["report", ["report"]],
  ["revise", ["revise"]],
  ["accept", ["accept"]],
  ["reject", ["reject"]],
  ["withdraw", ["withdraw"]],
  ["refund", ["refund"]],
  ["invite", ["invite"]],
  ["model-key", ["model-key"]],
  ["seat", ["seat"]],
  ["catalog", ["catalog"]],
  ["agents", ["agents"]],
  ["quote", ["quote"]],
  ["verify", ["verify"]],
  ["skills", ["skills"]],
  ["ops", ["ops"]],
];

function help(args: string[]): string {
  const env = { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "" };
  const run = spawnSync(process.execPath, ["--disable-warning=ExperimentalWarning", at("src/bin/cli.ts"), ...args, "--help"], { env, encoding: "utf8" });
  return `${run.stdout}${run.stderr}`.trimEnd();
}

/** What `npm run cli -- --help` prints first: npm's two lines for the script, then the CLI's usage line. */
function cliRunBlock(): string {
  const pkg = JSON.parse(readFileSync(at("package.json"), "utf8")) as { name: string; version: string; scripts: { cli: string } };
  return ["```text", `> ${pkg.name}@${pkg.version} cli`, `> ${pkg.scripts.cli} --help`, "", help([]).split("\n")[0], "…", "```"].join("\n");
}

function cliBlock(): string {
  const common = help([]).split("Every command also takes:")[1]!.split("\n\nExit codes:")[0]!.trimEnd();
  return CLI_COMMANDS.map(([name, args]) => {
    const text = name === "shipped-agents" ? help([]) : help(args).split("\n\nEvery command also takes:")[0]!;
    return `### ${name === "shipped-agents" ? "Overview" : `\`${name}\``}\n\n\`\`\`text\n${text.replace(`Every command also takes:${common}`, "Every command also takes the options under Output and settings, above.")}\n\`\`\``;
  }).join("\n\n");
}

interface Setting {
  name: string;
  section: string;
  fallback: string | null;
  about: string;
  secret: boolean;
}

const IGNORED = new Set(["PATH", "NODE_ENV", "CLIENT_KEY", "REVIEWER", "HOME", "INIT_CWD", "XDG_CONFIG_HOME"]);

/** Sections are comment lines with a blank line on each side; a variable's description is the comments right above it. */
function settingsOf(): Setting[] {
  const lines = readFileSync(at(".env.example"), "utf8").split("\n");
  const out: Setting[] = [];
  let section = "";
  let notes: string[] = [];
  lines.forEach((line, i) => {
    const variable = /^(# ?)?([A-Z][A-Z0-9_]+)=(.*)$/.exec(line);
    if (variable) {
      const about = notes.join(" ").trim();
      if (section) out.push({ name: variable[2]!, section, fallback: variable[1] ? variable[3]! : null, about: about.replace(/^SECRET\.\s*/, ""), secret: about.startsWith("SECRET") });
      notes = [];
    } else if (line.startsWith("# ") && !lines[i - 1]?.trim() && !lines[i + 1]?.trim()) {
      section = line.slice(2).replace(/\s*\(.*\)$/, "");
      notes = [];
    } else if (line.startsWith("#")) notes.push(line.replace(/^# ?/, ""));
    else notes = [];
  });
  return out;
}

function readByCode(): Map<string, string[]> {
  const patterns = [/(?:\benv|\(config\.env \?\? process\.env\))\.([A-Z][A-Z0-9_]+)/g, /\benv\[["']([A-Z][A-Z0-9_]+)["']\]/g, /\(env, ["']([A-Z][A-Z0-9_]+)["']/g, /process\.env\.([A-Z][A-Z0-9_]+)/g, /env\[`([A-Z][A-Z0-9_]+_)\$\{/g, /["']((?:SA|SHIPPED_AGENTS)_[A-Z0-9_]+)["']/g];
  const found = new Map<string, string[]>();
  for (const file of [...files("src", /\.tsx?$/), ...files("ops", /\.ts$/), ...files("test", /\.ts$/)]) {
    if (file === join("ops", "docs-reference.ts")) continue;
    const text = readFileSync(at(file), "utf8");
    // Tests name settings in strings to test refusals of misspelt ones, so only their environment reads count.
    for (const pattern of file.startsWith("test") ? patterns.slice(0, -1) : patterns) {
      for (const match of text.matchAll(pattern)) {
        const name = match[1]!.endsWith("_") ? `${match[1]}<id>` : match[1]!;
        if (IGNORED.has(name)) continue;
        found.set(name, [...new Set([...(found.get(name) ?? []), file])]);
      }
    }
  }
  return found;
}

const named = (setting: string) => (setting === "SA_RPC_URL_8453" ? "SA_RPC_URL_<id>" : setting);

/**
 * Settings that set a price, a fee, an allowance or a cap. The reference never prints their development defaults or
 * the figures in .env.example's comments: it names what each sets and where a desk publishes the value it runs with.
 */
const MONEY: Record<string, [string, string | null]> = {
  SA_PRICE_JOB_MIN: ["The lowest price a job may be quoted at, in USDG. Required outside development mode.", "`prices.jobMin`"],
  SA_PRICE_JOB_MAX: ["The highest price a job may be quoted at, in USDG. Required outside development mode.", "`prices.jobMax`"],
  SA_PRICE_RUN: ["The price of a commissioned run, in USDG. Required outside development mode.", "`prices.run`"],
  SA_PRICE_RUN_MINUTE: ["Optional USDG per started minute for a product run or one-off task. Unset keeps fixed pricing only.", "`runMeter`"],
  SA_RUN_LIMIT: ["Maximum metered admissions across restarts. A refund does not restore a slot. Incompatible with SA_RUN_PILOT.", "`runMeter.remaining`"],
  SA_RUN_MODEL_CAP: ["Optional dollar limit on model use per metered run, shared by both agents. Requires a minute rate and cannot exceed SA_TASK_MODEL_CAP.", null],
  SA_RUN_PILOT: ["Optional public pilot wallet. Limits metered quotes and payment to that client and payer for one attempt. Fixed-price work is unaffected.", "`runMeter.pilot`"],
  SA_RUN_PAYOUT: ["Use desk by default or set agent to pay the signed worker wallets directly.", "`runMeter.payout`"],
  SA_SPECIALIST_FEE_MAX: ["The most a specialist's fee may be, in USDG, published as `runMeter.specialistFeeMax`. Setting it lets a one-off task authorize one specialist; unset, the desk takes no specialist hire. Needs SA_RUN_PAYOUT=agent.", "`runMeter.specialistFeeMax`"],
  SA_PRICE_SEAT: ["The price of a month of a seat, in USDG. Required outside development mode.", "`prices.seat`"],
  SA_CAPS: ["Spending caps per asset and chain, as JSON rules with `chainId`, `asset`, `symbol`, `decimals`, `perPayment`, `perJob` and `perDay` in the asset's smallest unit. The defaults cover USDG on Robinhood Chain and USDC on Base. They hold what an agent buys; a job's bond counts against none of them, and while `SA_BOND_DAY` is unset USDG's `perDay` also bounds the bonds an agent locks in a day.", "`caps`"],
  SA_CAPS_TOTAL: ["Spending caps for every chain together, as JSON in dollars: `perPayment`, `perJob`, `perDay`. Defaults to the largest of each cap among the dollar stablecoin rules.", null],
  SA_SEAT_MODEL_CAP: ["What a seat may spend on model use in a month before new work waits for a top-up, in USDG.", "`seats.modelCap`"],
  SA_SEAT_SPEND_CAP: ["What a seat's agent may spend in a month before new work waits for a top-up, in USDG.", "`seats.spendCap`"],
  SA_USAGE_MARKUP_BPS: ["Added to a seat's model cost and spend when they are billed, in basis points.", "`seats.markupBps`"],
  SA_TOPUP_MIN: ["The smallest top-up a seat may order, in USDG. No larger than `SA_TOPUP_MAX`.", null],
  SA_TOPUP_MAX: ["The largest top-up a seat may order, in USDG.", null],
  SA_CARD_MAX: ["The most one prepaid card may hold, in dollars.", null],
  SA_CARD_PER_JOB: ["The most one agent may put on cards for one task, in dollars.", null],
  SA_CARD_PER_DAY: ["The most one agent may put on cards in a day, in dollars.", null],
  SA_CARD_DESK_PER_DAY: ["The most every agent together may put on cards in a day, in dollars.", null],
};

function kindOf(s: Setting): string {
  if (s.name.startsWith("SHIPPED_AGENTS_") || s.name === "SA_OPERATOR_KEY") return s.secret ? "Client, secret" : "Client";
  if (!s.name.startsWith("SA_") && s.name !== "BLOCKED_PAYEES") return s.secret ? "Tooling, secret" : "Tooling";
  if (s.name === "SA_FORK_TEST") return "Tooling";
  // The other workroom settings are measured in a release that runs workrooms on the runner.
  if (s.name === "SA_DEV" || DOCKER_SETTINGS.includes(s.name)) return "Development only";
  if (isSecretSetting(s.name)) return "Desk, secret";
  if ((SEALED_SETTINGS as readonly string[]).includes(s.name)) return "Desk, sealed";
  return "Desk, measured";
}

/**
 * Every setting the code reads must be listed in .env.example, and every listed setting must be read; a gap either way
 * stops the generator.
 */
function configBlock(): string {
  const settings = settingsOf();
  const read = readByCode();
  const listed = new Set(settings.map((s) => named(s.name)));
  const unlisted = [...read.keys()].filter((name) => !listed.has(name) && name !== "BLOCKED_PAYEES");
  if (unlisted.length) throw new Error(`The code reads settings .env.example does not list: ${unlisted.join(", ")}.`);
  const unread = settings.filter((s) => !read.has(named(s.name)));
  if (unread.length) throw new Error(`.env.example lists settings no code reads: ${unread.map((s) => s.name).join(", ")}.`);
  for (const s of settings) {
    const kind = kindOf(s);
    if (kind === "Desk, secret" && !s.secret) throw new Error(`${s.name} is a secret in src/evidence.ts but not marked SECRET in .env.example.`);
    if (kind === "Desk, measured" && s.secret) throw new Error(`${s.name} is marked SECRET in .env.example but src/evidence.ts measures it.`);
  }
  const sections = [...new Set(settings.map((s) => s.section))];
  return sections
    .map((section) => {
      const rows = settings
        .filter((s) => s.section === section)
        .map((s) => {
          const money = MONEY[s.name];
          const fallback = money ? (money[1] ? `Set per desk, published in \`/v1/config\` as ${money[1]}` : "Set per desk") : s.fallback === null || s.fallback === "" ? "none" : s.secret || /example\.invalid|placeholder|<private key>|^0x0{40}$/.test(s.fallback) ? "none" : `\`${s.fallback}\``;
          const where = (read.get(named(s.name)) ?? []).filter((f) => !f.startsWith("test")).map((f) => `\`${f}\``).join(", ") || "tests";
          return `| \`${named(s.name)}\` | ${kindOf(s)} | ${fallback} | ${cell(money ? money[0] : s.about) || "See the code that reads it."} | ${where} |`;
        });
      return [`### ${section}`, "", "| Setting | Kind | Default | What it does | Read in |", "| --- | --- | --- | --- | --- |", ...rows].join("\n");
    })
    .join("\n\n");
}

interface Failure {
  status: number;
  code: string;
  detail: string;
  file: string;
  /** Where a caller meets it: the HTTP routes, an MCP tool, or only the agent's own tool calls. */
  reach: "http" | "mcp" | "agent";
}

const STATUS: Record<number, string> = { 400: "Bad request", 401: "Unauthorized", 402: "Payment required", 403: "Forbidden", 404: "Not found", 408: "Too slow", 409: "Conflict", 410: "Gone", 413: "Too large", 422: "Unprocessable", 429: "Too many requests", 500: "Server error", 502: "Upstream failure", 503: "Unavailable" };

/** The routes each file's refusals come from. A file that throws and is not listed stops the generator. */
const ROUTES: Record<string, string> = {
  "src/a2a.ts": "`/a2a`",
  "src/access.ts": "Signed requests: private reports, seat reads, `/v1/ops`",
  "src/backup-check.ts": "`POST /v1/ops/backup/verify`",
  "src/backup.ts": "`POST /v1/ops/restore` on a desk waiting for a backup",
  "src/briefs.ts": "`POST /v1/briefs/check`",
  "src/catalog.ts": "`/v1/catalog`",
  "src/metered-limit.ts": "`POST /v1/quotes`, `POST /v1/quotes/{quoteId}/pay` for a metered run",
  "src/release-gas.ts": "`POST /v1/ops/renew-proofs` on a measured fleet release",
  "src/release-proof.ts": "`POST /v1/ops/renewal/reconcile` and the renewal's proofs on a measured fleet release",
  "src/release-start.ts": "`POST /v1/ops/renew-proofs`, `/v1/ops/renewal` on a measured fleet release",
  "src/pilot-gas.ts": "`POST /v1/quotes`, `POST /v1/quotes/{quoteId}/pay` for a metered pilot",
  "src/desk.ts": "`/v1/quotes` (quote, accept, pay), `/v1/ops`",
  "src/email.ts": "`POST /v1/inbound/email`",
  "src/board/auto.ts": "`/v1/ops/board-auto`",
  "src/board/buyer-wire.ts": "`POST /v1/ops/buyer`",
  "src/board/buyer.ts": "`POST /v1/ops/buyer`",
  "src/board/chain.ts": "`POST /v1/ops/board`",
  "src/board/contract.ts": "`POST /v1/ops/board`",
  "src/board/fleet.ts": "`POST /v1/ops/board`",
  "src/board/gateway.ts": "`POST /v1/ops/board`",
  "src/board/otc.ts": "`POST /v1/ops/otc`",
  "src/board/stock-gateway.ts": "`POST /v1/ops/stock`",
  "src/board/stock.ts": "`POST /v1/ops/stock`",
  "src/board/worker.ts": "`POST /v1/ops/board`",
  "src/featured.ts": "`POST /v1/ops/featured`",
  "src/hires.ts": "`GET /v1/hires`",
  "src/hiring.ts": "`/v1/tasks`",
  "src/lifecycle.ts": "`/v1/seats`, renewal quotes, `/v1/ops`",
  "src/mcp.ts": "`/mcp`",
  "src/notices.ts": "`POST /v1/quotes`, with notifyEmail",
  "src/modelkeys.ts": "`POST /v1/quotes`, `POST /v1/bundles`, `POST /v1/quotes/{quoteId}/pay` and the model-key routes, on a client's own model key",
  "src/operator.ts": "`/v1/ops`",
  "src/pinned/commission.ts": "`POST /v1/quotes/{quoteId}/accept`",
  "src/screen.ts": "`POST /v1/quotes/{quoteId}/accept`",
  "src/pinned/holdings.ts": "`/v1/ops/holdings`",
  "src/pause.ts": "`POST /v1/quotes`, `POST /v1/quotes/{quoteId}/accept`, `POST /v1/quotes/{quoteId}/pay`, while an operator has paused the desk",
  "src/invites.ts": "`POST /v1/quotes`, `POST /v1/quotes/{quoteId}/accept`, `POST /v1/quotes/{quoteId}/pay`, while the desk is invite only",
  "src/quote.ts": "`POST /v1/quotes`",
  "src/runner/secrets.ts": "`/v1/quotes/{quoteId}/secrets`",
  "src/schedule.ts": "`POST /v1/seats/{agentId}/schedules`",
  "src/seats.ts": "`/v1/seats`",
  "src/sessions.ts": "`/v1/seats` reads and messages on a read session or a session over your seats",
  "src/secrets.ts": "`/v1/seats/{agentId}/secrets`",
  "src/settlement.ts": "x402 payments",
  "src/skills/seat.ts": "`/v1/seats/{agentId}/skills`",
  "src/skills/staged.ts": "`POST /v1/quotes/{id}/skills`, `GET /v1/seats/{agentId}/skills/status`",
  "src/skills/signed.ts": "Signed seat skill, secret and catalog actions",
  "src/usage.ts": "`/v1/seats/{agentId}/topups`",
  "src/workroom/files.ts": "`PUT /v1/quotes/{quoteId}/inputs/{name}`, `GET /v1/quotes/{quoteId}/inputs`",
  "Shipped's SDK, job terms": "`POST /v1/quotes`",
};

/**
 * src/api.ts holds the shared front of every route, so its codes are placed one by one. `null` marks a code no caller
 * receives: the x402 layer answers a pay route without a payment before the route's own check runs.
 */
const API_ROUTES: Record<string, string | null> = {
  bad_request: "Routes that take a body",
  stale_signature: "`POST /v1/invites/redeem`",
  bad_signature: "`POST /v1/invites/redeem`, `POST /v1/tasks/{taskId}/revisions`, `/v1/tasks/{taskId}/model-key`",
  invite_refused: "`POST /v1/invites/redeem`",
  // The desk always opens its invite list; only a test's desk can lack one.
  unavailable: null,
  chain_unavailable: "`/v1/tasks/{taskId}/delivery` for a job Shipped's council reviews; the x402 pay routes, when the payment could not be checked",
  conflict: "Any route",
  internal: "Any route",
  not_delivered: "`/v1/tasks/{taskId}/report`, `/v1/tasks/{taskId}/envelope`, `/v1/tasks/{taskId}/delivery`, `POST /v1/tasks/{taskId}/revisions`",
  not_empty: "`POST /v1/ops/restore` on a running desk",
  not_found: "Any route",
  no_inbox: "`POST /v1/inbound/email`",
  no_workrooms: "`/v1/quotes/{quoteId}/inputs` on a desk that offers no workroom",
  no_files: "`GET /v1/tasks/{taskId}/files`",
  no_evidence: "`GET /v1/tasks/{taskId}/evidence`",
  no_part: "`GET /v1/tasks/{taskId}/parts/{n}/transcript`",
  name_the_part: "`POST /v1/tasks/{taskId}/revisions` on a hire worked by subagents",
  not_opened: "`POST /v1/quotes/{quoteId}/pay`",
  not_a_party: "`GET /v1/terms/{hash}/private`, `POST /v1/tasks/{taskId}/revisions`",
  not_revisable: "`/v1/tasks/{taskId}/revisions`",
  job_ended: "`POST /v1/tasks/{taskId}/revisions`",
  past_deadline: "`POST /v1/tasks/{taskId}/revisions`",
  too_late: "`POST /v1/tasks/{taskId}/revisions`",
  revisions_used: "`POST /v1/tasks/{taskId}/revisions`",
  revision_under_way: "`POST /v1/tasks/{taskId}/revisions`",
  wrong_route: "`/v1/tasks/{taskId}/model-key` for a seat's task",
  not_on_own_key: "`/v1/tasks/{taskId}/model-key`",
  hire_ended: "`/v1/tasks/{taskId}/model-key`",
  model_key_refused: "`PUT /v1/tasks/{taskId}/model-key`",
  no_model_key: "`POST /v1/tasks/{taskId}/model-key/delete`",
  payment_required: null,
  payments_off: "x402 pay routes",
  rate_limited: "Any route but `/health` and `/ready`",
  sealed: "`/v1/tasks/{taskId}/report`, `/v1/tasks/{taskId}/evidence/{n}`",
  shutting_down: "Any route",
  signature_required: "`GET /v1/terms/{hash}/private`",
  too_large: "Routes that take a body",
  topup_expired: "`POST /v1/seats/{agentId}/topups/{topupId}/pay`",
  unknown_quote: "`/v1/quotes/{quoteId}` routes",
  unknown_bundle: "`/v1/bundles/{bundleId}` routes",
  not_enough_seats: "`POST /v1/bundles`",
  bundle_changed: "`POST /v1/bundles/{bundleId}/pay`",
  unknown_topup: "`POST /v1/seats/{agentId}/topups/{topupId}/pay`",
};

/**
 * Stretches of code whose refusals never reach an HTTP caller: secret handling inside the agent's own requests (the
 * agent's model reads them as tool errors), and MCP tools (returned as `isError` text). Each is found by its first and
 * last line, and a marker that is missing stops the generator.
 */
const SPANS: { file: string; from: string; to: string; reach: Failure["reach"] }[] = [
  { file: "src/secrets.ts", from: "export function injectSecrets(", to: "\nfunction forms(", reach: "agent" },
  { file: "src/secrets.ts", from: "    reveal(agentId: string", to: "\n    },\n", reach: "agent" },
  { file: "src/mcp.ts", from: "export const deskVerifier", to: "\nexport function inProcess(", reach: "mcp" },
  { file: "src/bin/mcp.ts", from: "  const registryOf = ", to: "\n  };\n", reach: "mcp" },
];

function reachOf(file: string, text: string, index: number): Failure["reach"] {
  if (file === "src/plan-hire.ts") return "mcp";
  for (const span of SPANS.filter((s) => s.file === file)) {
    const from = text.indexOf(span.from);
    if (from < 0) throw new Error(`ops/docs-reference.ts: ${JSON.stringify(span.from)} is no longer in ${file}. Update SPANS.`);
    const to = text.indexOf(span.to, from + span.from.length);
    if (to < 0) throw new Error(`ops/docs-reference.ts: the end of ${JSON.stringify(span.from)} in ${file} is not found. Update SPANS.`);
    if (index >= from && index < to) return span.reach;
  }
  return "http";
}

/** The literal message, with each interpolation shown as an ellipsis. Nested template literals are skipped whole. */
function detailOf(raw: string): string {
  if (raw.startsWith("`")) {
    let out = "";
    for (let i = 1, depth = 0; i < raw.length; i++) {
      const c = raw[i]!;
      if (c === "\\") {
        if (depth === 0) out += raw.slice(i, i + 2);
        i++;
      } else if (depth === 0 && c === "`") return out.replace(/\\"/g, '"').replace(/\\n/g, " ").replace(/…(\s*…)+/g, "…");
      else if (depth === 0 && c === "$" && raw[i + 1] === "{") {
        depth = 1;
        out += raw.startsWith("${seconds(", i) ? "… seconds" : "…";
        i++;
      } else if (depth > 0 && c === "{") depth++;
      else if (depth > 0 && c === "}") depth--;
      else if (depth === 0) out += c;
      else if (c === "`") {
        const close = raw.indexOf("`", i + 1);
        if (close < 0) return "";
        i = close;
      }
    }
    return "";
  }
  const literal = /^"((?:[^"\\]|\\.)*)"/.exec(raw) ?? /^'((?:[^'\\]|\\.)*)'/.exec(raw);
  if (!literal) return "";
  return literal[1]!.replace(/\\"/g, '"').replace(/\\n/g, " ");
}

// Each pattern looks ahead for the message instead of consuming it, so a throw that follows close behind another is
// still found on its own.
const THROWN: [RegExp, (m: RegExpMatchArray) => { status: number; code: string; raw: string }][] = [
  [/new (?:DeskError|HttpError|CatalogError|SeatSkillError|MailError)\(\s*(\d{3}),\s*"([a-z_]+)",\s*(?=([\s\S]{0,400}))/g, (m) => ({ status: Number(m[1]), code: m[2]!, raw: m[3]! })],
  [/new QuoteError\(\s*"([a-z_]+)",\s*(?=([\s\S]{0,400}))/g, (m) => ({ status: 400, code: m[1]!, raw: m[2]! })],
  [/new SecretError\(\s*"([a-z_]+)",\s*(?=([\s\S]{0,400}))/g, (m) => ({ status: m[1] === "too_many" ? 409 : 400, code: m[1]!, raw: m[2]! })],
  [/new ShippedError\(\s*"([a-z_]+)",\s*(?=([\s\S]{0,400}))/g, (m) => ({ status: 0, code: m[1]!, raw: m[2]! })],
  [/json\(\{ error: "([a-z_]+)", detail: (?=([\s\S]{0,300}?) \}(?:, (\d{3}))?\))/g, (m) => ({ status: Number(m[3] ?? 200), code: m[1]!, raw: m[2]! })],
];

/** The words src/quote.ts's registryRefusal answers each SDK refusal it rewrites with, by code. */
function deskWording(): Map<string, string> {
  const text = readFileSync(at("src/quote.ts"), "utf8");
  const start = text.indexOf("function registryRefusal(");
  if (start < 0) throw new Error("ops/docs-reference.ts: registryRefusal is no longer in src/quote.ts. Update deskWording.");
  const body = text.slice(start, text.indexOf("\n}\n", start));
  return new Map([...body.matchAll(/case "([a-z_]+)":\s*return new QuoteError\(error\.code,\s*(?=([\s\S]{0,400}))/g)].map((m) => [m[1]!, detailOf(m[2]!)]));
}

/**
 * The pre-flight checks of Shipped's SDK, which a job quote answers with as 400. src/quote.ts rewords most of them for
 * this product's parties, and a caller receives those words; the rest pass through as the SDK wrote them.
 */
function sdkFailures(): Failure[] {
  const file = "node_modules/@shippedcalls/sdk/src/jobs.ts";
  const text = readFileSync(at(file), "utf8");
  const start = text.indexOf("export function jobTerms(");
  const body = text.slice(start, text.indexOf("\nexport function", start + 1));
  const desk = deskWording();
  return [...body.matchAll(/new CallsError\(\s*((?:"(?:[^"\\]|\\.)*")|(?:`(?:[^`\\]|\\.)*`)),\s*"([a-z_]+)"\)/g)].map((m) => ({ status: 400, code: m[2]!, detail: desk.get(m[2]!) ?? detailOf(m[1]!), file: "Shipped's SDK, job terms", reach: "http" as const }));
}

/**
 * Every error code the desk answers with, found where it is thrown. ROUTES and API_ROUTES say where a caller meets it.
 */
export function failures(): Failure[] {
  const out: Failure[] = [];
  for (const file of files("src", /\.ts$/)) {
    const text = readFileSync(at(file), "utf8");
    for (const [pattern, read] of THROWN) {
      for (const m of text.matchAll(pattern)) {
        const { status, code, raw: thrown } = read(m);
        // A detail held in a constant of the same file reads as the constant's text.
        const named = /^([A-Z][A-Z0-9_]+)\b/.exec(thrown)?.[1];
        const raw = named ? (new RegExp(`const ${named} = ("(?:[^"\\\\]|\\\\.)*")`).exec(text)?.[1] ?? thrown) : thrown;
        const reach = reachOf(file, text, m.index!);
        // A ShippedError carries no status: it reaches a caller only as an MCP tool's answer.
        if (status === 0 && reach !== "mcp") continue;
        out.push({ status, code, detail: detailOf(raw), file, reach });
      }
    }
  }
  return [...out, ...sdkFailures()].filter((f) => f.status >= 400 || f.status === 0);
}

/** Codes a file raises on fewer routes than the file serves, placed one by one. */
const CODE_ROUTES: Record<string, string> = {
  "src/invites.ts invite_refused": "`POST /v1/invites/redeem`",
};

export function routesOf(f: Failure): string {
  if (CODE_ROUTES[`${f.file} ${f.code}`]) return CODE_ROUTES[`${f.file} ${f.code}`]!;
  if (f.file === "src/api.ts") {
    const route = API_ROUTES[f.code];
    if (route === undefined) throw new Error(`ops/docs-reference.ts: src/api.ts answers ${f.code}; add it to API_ROUTES.`);
    return route ?? "";
  }
  const route = ROUTES[f.file];
  if (!route) throw new Error(`ops/docs-reference.ts: ${f.file} throws ${f.code}; add the file to ROUTES.`);
  return route;
}

const detailCell = (list: Failure[]) => {
  const details = [...new Set(list.map((x) => x.detail).filter(Boolean))];
  return `${cell(details[0] ?? "Varies.")}${details.length > 1 ? ` (and ${details.length - 1} more)` : ""}`;
};

/** The largest request body each part of the desk reads, from the bodyLimit calls that set it. */
function sizesBlock(): string {
  const limit = (file: string, mount: string) => {
    const text = readFileSync(at(file), "utf8");
    const m = new RegExp(`${mount.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&")},\\s*bodyLimit\\(\\{ maxSize: ([\\d\\s*]+),`).exec(text);
    if (!m) throw new Error(`ops/docs-reference.ts: no body limit for ${mount} in ${file}.`);
    const bytes = m[1]!.split("*").reduce((n, x) => n * Number(x.trim()), 1);
    return bytes % (1024 * 1024) === 0 ? `${bytes / 1024 / 1024} MB` : `${bytes / 1024} KB`;
  };
  const mail = /export const WEBHOOK_MAX = ([\d\s*]+);/.exec(readFileSync(at("src/email.ts"), "utf8"));
  if (!mail) throw new Error("ops/docs-reference.ts: no WEBHOOK_MAX in src/email.ts.");
  const mailBytes = mail[1]!.split("*").reduce((n, x) => n * Number(x.trim()), 1);
  return [
    "## Request size",
    "A request whose body is over its limit is refused with `413 too_large` before the desk reads it.",
    ["| Requests | Largest body |", "| --- | --- |", `| Under \`/v1\`, a skill bundle or catalog submission included (after base64) | ${limit("src/api.ts", '"/v1/*"')} |`, `| Under \`/v1/ops\` | ${limit("src/api.ts", '"/v1/ops/*"')} |`, `| \`/v1/inbound/email\`, mail from the provider | ${mailBytes / 1024 / 1024} MB |`, `| \`/mcp\` | ${limit("src/mcp.ts", "MCP_PATH")}, answered as JSON-RPC error \`-32600\` |`, `| \`/a2a\` | ${limit("src/a2a.ts", "A2A_PATH")}, answered as JSON-RPC error \`-32600\` |`].join("\n"),
  ].join("\n\n");
}

function errorsBlock(): string {
  const all = failures();
  const byKey = new Map<string, Failure[]>();
  for (const f of all.filter((x) => x.reach === "http" && routesOf(x) !== "")) byKey.set(`${f.status} ${f.code}`, [...(byKey.get(`${f.status} ${f.code}`) ?? []), f]);
  const statuses = [...new Set([...byKey.values()].map((f) => f[0]!.status))].sort((a, b) => a - b);
  const tables = statuses.map((status) => {
    const rows = [...byKey.entries()]
      .filter(([, f]) => f[0]!.status === status)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([, f]) => `| \`${f[0]!.code}\` | ${detailCell(f)} | ${[...new Set(f.map(routesOf))].join("; ")} |`);
    return [`### ${status} ${STATUS[status] ?? ""}`.trimEnd(), "", "| `error` | Example `detail` | Comes from |", "| --- | --- | --- |", ...rows].join("\n");
  });
  const outside = (reach: Failure["reach"]) => {
    const byCode = new Map<string, Failure[]>();
    for (const f of all.filter((x) => x.reach === reach)) byCode.set(f.code, [...(byCode.get(f.code) ?? []), f]);
    return ["| Code | Example detail |", "| --- | --- |", ...[...byCode.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([code, f]) => `| \`${code}\` | ${detailCell(f)} |`)].join("\n");
  };
  const limits = [
    "| Limit | Applies to | Burst | Refill |",
    "| --- | --- | --- | --- |",
    `| \`ip\` | Every request from one network address (one IPv4 address, or one IPv6 /64); signed operator routes have a bucket of their own, with the same numbers | ${DEFAULT_LIMITS.ip.burst} | ${DEFAULT_LIMITS.ip.perMinute} a minute |`,
    `| \`quoteIp\` | Quotes from one network address, on top of \`ip\` | ${DEFAULT_LIMITS.quoteIp.burst} | ${DEFAULT_LIMITS.quoteIp.perMinute} a minute |`,
    `| \`quoteClient\` | Quotes one client wallet takes up, accepting a job or paying for a run or seat, from anywhere | ${DEFAULT_LIMITS.quoteClient.burst} | ${DEFAULT_LIMITS.quoteClient.perMinute} a minute |`,
    `| \`briefIp\` | Model reviews of draft briefs one network address causes at \`POST /v1/briefs/check\`; past it the fixed rules answer alone | ${DEFAULT_LIMITS.briefIp.burst} | ${DEFAULT_LIMITS.briefIp.perMinute} a minute |`,
    `| \`briefClient\` | Model reviews of draft briefs that name one wallet, from anywhere | ${DEFAULT_LIMITS.briefClient.burst} | ${DEFAULT_LIMITS.briefClient.perMinute} a minute |`,
    `| \`briefAll\` | Model reviews of draft briefs for every client together, apart from the reviews signing causes | ${DEFAULT_LIMITS.briefAll.burst} | ${DEFAULT_LIMITS.briefAll.perMinute} a minute |`,
    `| \`keyIp\` | Checks with Anthropic of clients' own model keys that requests nobody signed cause from one network address, such as quotes | ${DEFAULT_LIMITS.keyIp.burst} | ${DEFAULT_LIMITS.keyIp.perMinute} a minute |`,
    `| \`keyClient\` | Checks with Anthropic of clients' own model keys that one wallet signs for, from anywhere: renewals and key changes | ${DEFAULT_LIMITS.keyClient.burst} | ${DEFAULT_LIMITS.keyClient.perMinute} a minute |`,
    `| \`openQuotes\` | Quotes for one client wallet that one network address may hold open at once | ${DEFAULT_LIMITS.openQuotes} | |`,
    `| \`silences\` | Jobs a wallet left unfunded, or whose work the reviewer wallet it named rejected or left without a ruling, after which it gets no new quotes | ${DEFAULT_LIMITS.silences} | |`,
  ].join("\n");
  const jsonRpc = `On \`/mcp\` and \`/a2a\` a request over the \`ip\` limit is answered in JSON-RPC instead: HTTP 429 with \`Retry-After\` and \`{"jsonrpc": "2.0", "id": null, "error": {"code": ${RATE_LIMITED}, "message": "Too many requests from this address. Try again in … seconds.", "data": {"retryAfter": …}}}\`. While the desk shuts down they answer HTTP 503 with \`{"jsonrpc": "2.0", "id": null, "error": {"code": ${SHUTTING_DOWN}, "message": "The desk is restarting. Try again in a few seconds."}}\`.`;
  return [
    limits,
    jsonRpc,
    sizesBlock(),
    "## Every error code",
    tables.join("\n\n"),
    "### Codes only MCP tools return",
    "An MCP tool answers these as `isError` with the text `<code>: <detail>`; no HTTP route sends them.",
    outside("mcp"),
    "### Codes an agent's own requests see",
    "These come back to the agent's model when a request it makes with a stored secret is refused before it leaves the enclave. No caller receives them: the agent reports the task as stuck, and the seat's holder fixes the secret or the skill.",
    outside("agent"),
  ].join("\n\n");
}

/** The tools and instructions a server gives, read from the server itself over an in-memory transport. */
async function listed(server: McpServer) {
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "docs", version: "1" });
  await Promise.all([server.connect(serverSide as never), client.connect(clientSide)]);
  const { tools } = await client.listTools();
  const instructions = client.getInstructions() ?? "";
  await client.close();
  return { tools, instructions };
}

const toolsOf = async (options: Partial<McpOptions>) => (await listed(createMcpServer({ hiring: {} as McpOptions["hiring"], verify: async () => ({}), publicUrl: DESK, ...options }))).tools;

type Tool = Awaited<ReturnType<typeof toolsOf>>[number];

/** `shared` is a paragraph every tool's description ends with, which the page states once instead. */
function toolTable(tools: Tool[], shared = ""): string {
  return tools
    .map((tool) => {
      const properties = (tool.inputSchema.properties ?? {}) as Record<string, { type?: string; description?: string; enum?: unknown[] }>;
      const required = new Set(tool.inputSchema.required ?? []);
      const params = Object.entries(properties).map(([name, p]) => `| \`${name}\` | ${p.enum ? p.enum.map((v) => JSON.stringify(v)).join(" \\| ") : (p.type ?? "any")} | ${required.has(name) ? "yes" : "no"} | ${cell(p.description ?? "")} |`);
      const flags = Object.entries(tool.annotations ?? {}).filter(([k, v]) => k.endsWith("Hint") && v === true).map(([k]) => k.replace(/Hint$/, ""));
      const description = (tool.description ?? "").replace(/\s*This server signs and pays with[\s\S]*$/, "").replace(/\s*Wallet 0x[0-9a-fA-F]{40}; [\s\S]*$/, "").replace(shared ? ` ${shared}` : "", "");
      return [`### \`${tool.name}\``, "", tool.title ? `**${tool.title}.** ${description}` : description, "", ...(flags.length ? [`Hints: ${flags.join(", ")}.`, ""] : []), ...(params.length ? ["| Parameter | Type | Required | Notes |", "| --- | --- | --- | --- |", ...params] : ["No parameters."])].join("\n");
    })
    .join("\n\n");
}

async function mcpBlocks(): Promise<[string, string]> {
  const reader = createClient({ desk: DESK });
  const hosted = await toolsOf({ client: reader, signing: null });
  const account = privateKeyToAccount("0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d");
  const signer = createClient({ desk: DESK, wallet: account, limit: "25" });
  const local = await toolsOf({ client: signer, signing: { address: account.address, limit: 25_000_000n, scheduleSeats: ["12"] } });
  const added = local.filter((t) => !hosted.some((h) => h.name === t.name));
  return [toolTable(hosted), toolTable(added)];
}

const JOBS_SETTINGS = ["SHIPPED_AGENTS_KEY", "SHIPPED_AGENTS_KEYSTORE", "SHIPPED_AGENTS_PASSPHRASE", "SHIPPED_AGENTS_MAX_SPEND", "SHIPPED_AGENTS_MAX_GAS", "SHIPPED_AGENTS_JOBS_STATE", "SHIPPED_AGENTS_RPC", "SHIPPED_AGENTS_JOB_REGISTRY", "SHIPPED_AGENTS_BONDS_API"];

/** The settings src/bin/jobs-mcp.ts reads, as .env.example describes them. */
function jobsSettingsBlock(): string {
  const all = new Map(settingsOf().map((s) => [s.name, s]));
  const rows = JOBS_SETTINGS.map((name) => {
    const s = all.get(name);
    if (!s) throw new Error(`ops/docs-reference.ts: .env.example does not list ${name}.`);
    const fallback = s.fallback && !s.secret && !/example\.invalid|<private key>/.test(s.fallback) ? `\`${s.fallback}\`` : "none";
    return `| \`${name}\` | ${fallback} | ${cell(`${s.secret ? "Secret. " : ""}${s.about}`)} |`;
  });
  return ["| Setting | Default | What it does |", "| --- | --- | --- |", ...rows].join("\n");
}

/**
 * Every refusal the jobs MCP server answers with: its own codes where src/jobs-mcp.ts throws them, the registry's
 * errors by the sentence it gives each, and the job terms Shipped's SDK refuses before open_job sends anything.
 */
function jobsRefusalsBlock(): string {
  const found = new Map<string, { from: string; details: string[] }>();
  // A code in CamelCase is a registry error's own name, whoever raises it.
  const add = (code: string, from: string, detail: string) => {
    const row = found.get(code) ?? { from: /^[A-Z]/.test(code) ? "The registry" : from || "This server", details: [] };
    if (detail) row.details.push(detail);
    found.set(code, row);
  };
  const own = readFileSync(at("src/jobs-mcp.ts"), "utf8");
  for (const m of own.matchAll(/new ShippedError\(\s*"([A-Za-z_]+)",\s*(?=([\s\S]{0,400}))/g)) add(m[1]!, "This server", detailOf(m[2]!));
  for (const [key, sentence] of Object.entries(REFUSALS)) {
    const [call, name] = key.includes(".") ? key.split(".") : [null, key];
    add(name!, "", call ? `${sentence} (from \`${call}\`)` : sentence);
  }
  const sdk = readFileSync(at("node_modules/@shippedcalls/sdk/src/jobs.ts"), "utf8");
  const start = sdk.indexOf("export function jobTerms(");
  for (const m of sdk.slice(start, sdk.indexOf("\nexport function", start + 1)).matchAll(/new CallsError\(\s*((?:"(?:[^"\\]|\\.)*")|(?:`(?:[^`\\]|\\.)*`)),\s*"([a-z_]+)"\)/g)) add(m[2]!, "Shipped's SDK, job terms", detailOf(m[1]!));
  const rows = [...found.entries()].sort(([a, x], [b, y]) => x.from.localeCompare(y.from) || a.localeCompare(b)).map(([code, { from, details }]) => `| \`${code}\` | ${from} | ${cell([...new Set(details)].join(" Or: ") || "Varies.")} |`);
  return ["| Code | From | Detail |", "| --- | --- | --- |", ...rows].join("\n");
}

/** The codes check_job's problems carry, from the checks of Shipped's SDK that `fund` runs again before it sends. */
function jobsProblemsBlock(): string {
  const sdk = readFileSync(at("node_modules/@shippedcalls/sdk/src/jobs.ts"), "utf8");
  const start = sdk.indexOf("export function checkJob(");
  const found = new Map<string, string[]>();
  for (const m of sdk.slice(start, sdk.indexOf("\nexport function", start + 1)).matchAll(/(?:add\(|code: )"([a-z_]+)",\s*(?:message: )?(?=([\s\S]{0,300}))/g)) {
    // A message chosen by a condition is each of its literals in turn.
    const raw = m[2]!.slice(0, m[2]!.indexOf(");"));
    const details = detailOf(raw) ? [detailOf(raw)] : [...raw.matchAll(/"((?:[^"\\]|\\.)*)"/g)].map((l) => l[1]!);
    found.set(m[1]!, [...new Set([...(found.get(m[1]!) ?? []), ...details])]);
  }
  return ["| Code | Problem |", "| --- | --- |", ...[...found.entries()].map(([code, details]) => `| \`${code}\` | ${cell(details.join(" Or: "))} |`)].join("\n");
}

async function jobsBlocks() {
  // Listing tools reads nothing from the chain and sends nothing through the SDK.
  const chain = { registry: DEEDS } as unknown as JobsChain;
  const reader = await listed(createJobsServer({ chain }));
  const writer = await listed(createJobsServer({ chain, jobs: {} as JobWrites, wallet: privateKeyToAccount("0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d").address, limits: { usdg: 25_000_000n, gas: 10n ** 16n } }));
  const writes = writer.tools.filter((t) => !reader.tools.some((r) => r.name === t.name));
  return { instructions: `\`\`\`text\n${reader.instructions}\n\`\`\``, reads: toolTable(reader.tools), writes: [`Each write's description, as a host shows it to the model, ends with this paragraph:\n\n> ${DRY_RUN}`, toolTable(writes, DRY_RUN)].join("\n\n") };
}

/** Every rule code the skill checker uses, with whether it refuses the skill and what it checks. */
function rulesBlock(): string {
  const rows = Object.entries(RULES).map(([code, [kind, check]]) => `| \`${code}\` | ${kind === "problem" ? "Problem" : "Warning"} | ${cell(check)} |`);
  return ["| Rule | Finding | What it checks |", "| --- | --- | --- |", ...rows].join("\n");
}

/** Every rule the automatic board worker refuses a job by, in the order it checks them, and what a refusal covers. */
function boardRulesBlock(): string {
  const covers = { job: "The job, for every agent", agent: "That agent, for that job", now: "This pass; read again on the next" };
  const rows = BOARD_RULES.map(({ rule, scope, when }) => `| \`${rule}\` | ${cell(when)} | ${covers[scope]} |`);
  return ["| Rule | Refused when | Covers |", "| --- | --- | --- |", ...rows].join("\n");
}

export async function outputs(): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  out.set("docs/openapi.json", `${JSON.stringify(openapi({ publicUrl: DESK }), null, 2)}\n`);
  const page = (file: string, blocks: [string, string][]) => out.set(file, blocks.reduce((text, [name, block]) => splice(text, name, block), readFileSync(at(file), "utf8")));
  page("docs/reference/cli.md", [["cli-run", cliRunBlock()], ["cli", cliBlock()]]);
  page("docs/reference/configuration.md", [["configuration", configBlock()]]);
  page("docs/reference/errors.md", [["errors", errorsBlock()]]);
  page("docs/skills.md", [["skill-rules", rulesBlock()]]);
  page("docs/operate/operations.md", [["board-rules", boardRulesBlock()]]);
  const [hosted, local] = await mcpBlocks();
  page("docs/reference/mcp.md", [["mcp-hosted", hosted], ["mcp-local", local]]);
  const jobs = await jobsBlocks();
  page("docs/reference/jobs-mcp.md", [["jobs-mcp-settings", jobsSettingsBlock()], ["jobs-mcp-instructions", jobs.instructions], ["jobs-mcp-reads", jobs.reads], ["jobs-mcp-writes", jobs.writes], ["jobs-mcp-refusals", jobsRefusalsBlock()], ["jobs-mcp-problems", jobsProblemsBlock()]]);
  return out;
}

if (import.meta.main) {
  const check = process.argv.includes("--check");
  const stale: string[] = [];
  for (const [file, text] of await outputs()) {
    if (existsSync(at(file)) && readFileSync(at(file), "utf8") === text) continue;
    if (check) stale.push(file);
    else writeFileSync(at(file), text);
  }
  if (check && stale.length) {
    console.log(`Stale: ${stale.join(", ")}. Run node --disable-warning=ExperimentalWarning ops/docs-reference.ts.`);
    process.exitCode = 1;
  } else console.log(check ? "The generated references match the code." : `Wrote the generated references (${relative(process.cwd(), at("docs"))}).`);
}
