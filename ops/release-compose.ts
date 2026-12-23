// Writes the compose file for one release from deploy/docker-compose.template.yml and a release file:
//
//   node ops/release-compose.ts deploy/releases/<release>/release.json
//
// The output, deploy/releases/<release>/docker-compose.yml, is the file `phala deploy -c` takes. Everything in it but
// the secrets is literal, so the compose hash dstack measures fixes the image and every setting. The script refuses an
// image that is not pinned by digest, a setting that is a secret or not one the desk reads, a setting the template
// writes itself, values the desk's own config loader or spending policy rejects, a data directory off the volume the
// template mounts and a port the template does not route to. A release runs workrooms only on the runner, with
// SA_SHELL=1, SA_SHELL_LAUNCHER=runner and SA_RUNNER_KEYS: without them it refuses every workroom and runner setting,
// and with them the docker launcher's. Values are written double-quoted, or single-quoted when they hold a double
// quote, as JSON settings do. It prints the file's sha256; the compose hash itself is the one `phala deploy
// --prepare-only` prints for this file, recorded next to it as compose-hash.txt.
import { autoSettings } from "../src/board/auto.ts";
import { boardSettings, dedicatedBoard } from "../src/board/chain.ts";
import { boardFleet } from "../src/board/fleet.ts";
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join, posix } from "node:path";
import { fileURLToPath } from "node:url";
import { chainRegistry } from "../src/chains.ts";
import { loadConfig, SEALED_SETTINGS } from "../src/config.ts";
import { poolSettings } from "../src/pool/settings.ts";
import { readReleaseSettings } from "../src/release-gas.ts";
import { composeImages, isSecretSetting, measuredEnvironment, SERVICE, unmeasuredInputs } from "../src/evidence.ts";
import { screenSettings } from "../src/screen.ts";
import { capSettings, policyOf } from "../src/policy.ts";
import { RUNNER_SETTINGS, runnerSettings } from "../src/runner/settings.ts";
import { workerSettings } from "../src/worker.ts";
import { shellRefusal, shellSettings } from "../src/workroom/launcher.ts";

const IMAGE = /^[a-z0-9][a-z0-9.-]*(?::[0-9]+)?(?:\/[a-z0-9][a-z0-9._-]*)+(?::[A-Za-z0-9_][A-Za-z0-9_.-]{0,127})?@sha256:[0-9a-f]{64}$/;
const DOMAIN = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;
// Printable ASCII but a single quote, a dollar sign and a backslash, so a value is one YAML scalar with no escapes.
const VALUE = /^[\x20-\x23\x25\x26\x28-\x5b\x5d-\x7e]*$/;
/** Where the template mounts the workroom hires' files with the runner on. */
const FILES = "/files";
// The runner's secret arrives encrypted, never in the release file, so the checks that read it take a well-formed stand-in.
const SECRET_STAND_IN = "00".repeat(32);

/** The docker launcher's settings. It runs workrooms beside the desk, so no release names them. */
export const DOCKER_SETTINGS: readonly string[] = ["SA_SHELL_IMAGE", "SA_SHELL_SLOTS", "SA_SHELL_UID_BASE"];

/**
 * Every setting the desk reads that a release may write: all but SA_DEV, the docker launcher's and the secrets. It
 * writes the workroom and runner settings only with the runner on. The tests keep it in step with src/.
 */
export const SETTINGS: ReadonlySet<string> = new Set([
  ...`SA_DATA_DIR SA_HOST SA_PORT SA_PUBLIC_URL SA_CHAIN_ID SA_PCCS_URL SA_WEB_DIR SA_SHUTDOWN_GRACE
   SA_ENGAGEMENT_REGISTRY SA_REGISTRY_FROM_BLOCK SA_REVENUE_WALLET SA_TREASURY SA_PRICE_JOB_MIN SA_PRICE_JOB_MAX SA_PRICE_RUN SA_PRICE_RUN_MINUTE SA_RUN_PAYOUT SA_SPECIALIST_FEE_MAX SA_RUN_PILOT SA_RUN_LIMIT SA_RUN_MODEL_CAP SA_RELEASE_GAS
    SA_PRICE_SEAT SA_WORKER_BOND_BPS SA_BOND_DAY SA_HIRE_MIN SA_HIRE_BOND_CAP SA_HIRE_PARTS_PER_AGENT SA_SUBAGENTS SA_SUBAGENT_PARTS SA_SUBAGENT_OUTPUT_TOKENS SA_HIRE_MODEL_CAP SA_REVIEW_WINDOW SA_COUNCIL_READS_STEP_ONE SA_PAUSED SA_GROK_LAUNCHES SA_INVITE_ONLY SA_REQUEST_ACCESS_URL SA_IDLE_SEATS SA_POOL_AGENTS SA_MAX_SEATS
   SA_CAPS SA_CAPS_TOTAL SA_DOLLAR_ASSETS SA_CHAINS SA_PAY_CHAINS SA_RECEIPT_TIMEOUT_MS SA_TX_STUCK_MS
   SA_SEAT_GRACE SA_SEAT_RENEW_WINDOW SA_SEAT_RELEASE_EVERY SA_USAGE_MARKUP_BPS SA_SEAT_MODEL_CAP SA_SEAT_SPEND_CAP
   SA_SEAT_WARN_PERCENT SA_TOPUP_MIN SA_TOPUP_MAX SA_SEAT_SCHEDULES SA_SEAT_RUNS_PER_DAY SA_SEAT_SCHEDULE_GAP
   SA_SEAT_SCHEDULE_LATE SA_SEAT_MEMORY_CHARS
   SA_MODEL SA_CLIENT_MODEL_KEYS SA_EFFORT SA_MAX_ITERATIONS SA_MAX_TOKENS_PER_TURN SA_COMPACT_AT SA_TASK_MAX_INPUT_TOKENS SA_TASK_MAX_OUTPUT_TOKENS SA_TASK_MODEL_CAP SA_TASK_MODEL_SHARE_BPS SA_METER SA_MODEL_RPM SA_MODEL_ITPM SA_MODEL_OTPM
   SA_WORKERS SA_TASK_MAX_SECONDS SA_DEADLINE_MARGIN_SECONDS SA_MIN_WORK_SECONDS SA_WORK_ATTEMPTS SA_FUND_BY_GRACE_SECONDS SA_RUN_REPORT
   SA_REPORT_READING SA_REPORT_READING_MODEL SA_REPORT_READING_INPUT SA_REPORT_READING_WIDER SA_REPORT_EDIT
   SA_SCREEN_MODEL SA_SCREEN_MODEL_CAP SA_SCREEN_TIMEOUT_MS SA_SCREEN_PER_CLIENT_HOUR SA_SCREEN_PER_CLIENT_DAY SA_SCREEN_PER_HOUR
   SA_SCREEN_CACHE_DAYS SA_SCREEN_MIN_WORK_MINUTES
   SA_NET_MAX_BYTES SA_NET_TIMEOUT_MS SA_NET_IDLE_MS SA_NET_REQUESTS SA_SIGN_DOMAINS
   SA_TRADING SA_TRADING_NETWORK SA_PINNED_SHA256
   SA_EMAIL_PROVIDER SA_EMAIL_DOMAIN SA_EMAIL_API_BASE SA_EMAIL_PER_DAY SA_EMAIL_PER_HOUR SA_EMAIL_PER_RECIPIENT_DAY
   SA_EMAIL_DOMAIN_PER_DAY SA_EMAIL_WAKES_PER_DAY SA_EMAIL_WAKES_PER_HOUR SA_EMAIL_RETENTION_DAYS SA_CLIENT_NOTICES SA_CLIENT_NOTICES_PER_DAY
   SA_CARD_SELLER SA_CARD_LASO_URL SA_CARD_LASO_PAY_TO SA_CARD_MAX SA_CARD_PER_JOB SA_CARD_PER_DAY
   SA_CARD_DESK_PER_DAY SA_CARD_WAIT_SECONDS
   SA_BOND_POOL SA_POOL_BOND_MAX SA_POOL_OPEN_BONDS SA_POOL_DAY_OUT SA_POOL_DAY_ETH SA_POOL_HEADROOM SA_POOL_SWAP_USDG SA_POOL_CLIENT_OPEN SA_POOL_FIRST_WAITING
   SA_REPORT_BOARD SA_BOARD_PARALLEL SA_BOARD_RESERVE_USDG SA_BOARD_AUTO SA_OPERATORS SA_METRICS_TOKEN_SHA256 SA_ALERT_WEBHOOK_URL SA_TRUSTED_PROXIES SA_CLIENT_IP_HEADER SA_PROXY_PROTOCOL SA_CORS_ORIGINS SA_LIMITS SA_RESTORE SA_BACKUP_EVERY SA_BACKUP_DIR
   SA_SHELL SA_SHELL_LAUNCHER SA_SHELL_DIR SA_SHELL_COMMANDS SA_SHELL_MAX_SECONDS SA_SHELL_ARCHIVE_MAX SA_SHELL_ARCHIVE_QUOTA SA_SHELL_INPUT_QUOTA`.split(/\s+/),
  ...RUNNER_SETTINGS,
]);

export interface Release {
  release: string;
  image: string;
  domain: string;
  gatewayDomain: string;
  settings: Record<string, string>;
}

export function renderCompose(template: string, release: Release): string {
  if (!/^[a-z0-9][a-z0-9.-]{0,63}$/.test(release.release)) throw new Error("release is a short lowercase name, such as a date.");
  if (!IMAGE.test(release.image)) throw new Error(`image must be pinned by digest (name@sha256:<64 hex>), not ${JSON.stringify(release.image)}.`);
  for (const [key, value] of [["domain", release.domain], ["gatewayDomain", release.gatewayDomain]] as const) {
    if (!DOMAIN.test(value)) throw new Error(`${key} ${JSON.stringify(value)} is not a domain name.`);
  }
  // The template writes the settings that go with what it builds itself, such as the proxies the desk trusts.
  const fixed = Object.fromEntries([...template.matchAll(/^ {6}(SA_[A-Z0-9_]+): "([^"]*)"$/gm)].map((m) => [m[1]!, m[2]!]));
  const settings = Object.entries(release.settings).filter(([, value]) => value !== "").sort(([a], [b]) => a.localeCompare(b));
  const values = Object.fromEntries(settings);
  // The runner runs workrooms on its own machine, never beside the desk in its CVM.
  const runner = values.SA_SHELL === "1" && values.SA_SHELL_LAUNCHER === "runner" && Boolean(values.SA_RUNNER_KEYS);
  for (const [name, value] of settings) {
    if (name in fixed) throw new Error(`${name} is set by the template, for the ingress it puts in front of the desk.`);
    if (isSecretSetting(name)) throw new Error(`${name} is a secret: pass it as an encrypted variable, never in the release file.`);
    if (name === "SA_DEV") throw new Error("SA_DEV has no place in a release.");
    // Without the runner a release runs no workrooms, so it names none of their settings, off included.
    if (!runner && (name.startsWith("SA_SHELL") || RUNNER_SETTINGS.includes(name))) throw new Error(`${name} has no place in a release without the runner: a release runs workrooms only on the runner, with SA_SHELL=1, SA_SHELL_LAUNCHER=runner and SA_RUNNER_KEYS.`);
    if (DOCKER_SETTINGS.includes(name)) throw new Error(`${name} belongs to the docker launcher, which no release runs: a release runs workrooms on the runner.`);
    // Mainnet trading waits on its own review, so no release file can turn it on.
    if (name === "SA_TRADING_MAINNET") throw new Error("SA_TRADING_MAINNET has no place in a release: a release trades on Hyperliquid's testnet at most.");
    // The pinned settings name the targets of a commission: the release measures their hash alone.
    if ((SEALED_SETTINGS as readonly string[]).includes(name)) throw new Error(`${name} travels sealed in SA_PINNED, an encrypted variable. The release file names only its hash, as SA_PINNED_SHA256.`);
    if (!SETTINGS.has(name)) throw new Error(`${name} is not a setting the desk reads.`);
    if (!VALUE.test(value)) throw new Error(`${name} has a value with a single quote, a dollar sign, a backslash or a character outside printable ASCII.`);
  }
  // The mail key and webhook secret arrive encrypted, beside the settings. Loaded as the desk will receive them, a release
  // that turns on report-ready emails with mail's provider and domain renders. The runner's secret arrives the same way.
  const mail = values.SA_EMAIL_PROVIDER && values.SA_EMAIL_DOMAIN ? { SA_EMAIL_API_KEY: "encrypted", SA_EMAIL_WEBHOOK_SECRET: "encrypted" } : {};
  const runnerSecret = runner ? { SA_RUNNER_SECRET: SECRET_STAND_IN } : {};
  const config = loadConfig({ ...values, ...mail, ...runnerSecret, ...fixed });
  dedicatedBoard(values);
  poolSettings(values, config);
  // A renewal setting the desk would refuse at boot is refused here, before anything is measured.
  readReleaseSettings(values.SA_RELEASE_GAS);
  if (values.SA_REPORT_BOARD !== undefined && boardFleet(values.SA_REPORT_BOARD)) {
    // The board open to the pool runs beside an open desk: each agent keeps the board's bond and gas apart from its desk floors.
    if (!config.paused || config.operators.length !== 1) throw new Error("SA_REPORT_BOARD for the pool needs one operator and SA_PAUSED.");
  } else if (values.SA_REPORT_BOARD !== undefined) {
    boardSettings(values.SA_REPORT_BOARD);
    if (!config.inviteOnly || !config.paused || config.operators.length !== 1) throw new Error("SA_REPORT_BOARD needs one operator, SA_INVITE_ONLY and SA_PAUSED.");
  }
  if (values.SA_BOARD_AUTO !== undefined) {
    if (values.SA_REPORT_BOARD !== undefined) throw new Error("Set SA_BOARD_AUTO or SA_REPORT_BOARD, not both.");
    if (config.chainId !== 4663) throw new Error("SA_BOARD_AUTO needs the desk on Robinhood Chain (4663), where the board is.");
    autoSettings(values.SA_BOARD_AUTO);
  }
  if (config.dev) throw new Error("A release cannot run in development mode.");
  if (!config.publicUrl.startsWith("https://")) throw new Error("SA_PUBLIC_URL must be https.");
  for (const required of ["SA_PUBLIC_URL", "SA_CHAIN_ID", "SA_ENGAGEMENT_REGISTRY", "SA_REGISTRY_FROM_BLOCK", "SA_REVENUE_WALLET", "SA_TREASURY", "SA_OPERATORS", "SA_DATA_DIR", "SA_INVITE_ONLY"]) {
    if (!values[required]) throw new Error(`${required} is required.`);
  }
  // The template mounts the desk's only persistent volume at /data, and routes to and health-checks port 8080.
  const dataDir = posix.normalize(values.SA_DATA_DIR!);
  if (dataDir !== "/data" && !dataDir.startsWith("/data/")) throw new Error(`SA_DATA_DIR must be on the volume mounted at /data, not ${values.SA_DATA_DIR}: anywhere else the sealed keys and the store are gone after a restart.`);
  const backupDir = posix.normalize(config.backups.dir);
  if (backupDir !== "/data" && !backupDir.startsWith("/data/")) throw new Error(`SA_BACKUP_DIR must be on the volume mounted at /data, not ${config.backups.dir}: anywhere else the scheduled backups are gone after a restart.`);
  if (config.port !== 8080) throw new Error("SA_PORT must be 8080, the port the template routes to and health-checks.");
  if (values.SA_HOST) throw new Error("SA_HOST is left out of a release: the desk listens on every interface, so the ingress reaches it.");
  if (runner) {
    if (values.SA_SHELL_DIR !== FILES) throw new Error(`SA_SHELL_DIR must be ${FILES} with the runner on, the volume the template mounts for the workroom hires' files${values.SA_SHELL_DIR ? `, not ${values.SA_SHELL_DIR}` : ""}.`);
    runnerSettings({ ...values, ...runnerSecret });
    const refusal = shellRefusal({ settings: shellSettings(values), dev: false, cvm: true, launcher: true, dataDir: config.dataDir, margin: workerSettings(values).margin });
    if (refusal) throw new Error(refusal);
  }
  screenSettings(values);
  const chains = chainRegistry(values);
  policyOf(config.caps, [], { ...capSettings(values), registry: chains });

  const quote = (value: string) => (value.includes('"') ? `'${value}'` : `"${value}"`);
  const block = settings.map(([name, value]) => `      ${name}: ${quote(value)}`).join("\n");
  // Every chain agents pay on besides the home chain may have its own RPC endpoints, which are secrets like the home one.
  const rpcs = [...chains.chains.keys()].filter((id) => id !== config.chainId).sort((a, b) => a - b).map((id) => `      SA_RPC_URL_${id}: \${SA_RPC_URL_${id}}\n`).join("");
  // The sealed pinned settings arrive encrypted, and only in a release that measures their hash.
  const pinned = values.SA_PINNED_SHA256 ? "      SA_PINNED: ${SA_PINNED}\n" : "";
  // With the runner on, the hires' files get their own volume, and the desk's answers to the runner their key.
  const only = (line: string) => (runner ? `${line}\n` : "");
  const out = template
    .replace(/^##.*\n/gm, "")
    .replace("{{IMAGE}}", release.image)
    .replace("{{SETTINGS}}", block)
    .replace("{{FILES_MOUNT}}\n", only(`      - shipped-agents-files:${FILES}`))
    .replace("{{RUNNER_SECRET}}\n", only("      SA_RUNNER_SECRET: ${SA_RUNNER_SECRET?set it to the 32-byte secret the runner holds, in hex}"))
    .replace("{{PINNED}}\n", pinned)
    .replace("{{CHAIN_RPCS}}\n", rpcs)
    .replace("{{FILES_VOLUME}}\n", only("  shipped-agents-files:"))
    .replace("{{DOMAIN}}", release.domain)
    .replace("{{GATEWAY_DOMAIN}}", release.gatewayDomain);
  if (/\{\{[A-Z_]+\}\}/.test(out)) throw new Error("The template has a placeholder this script does not fill.");

  if (!measuredEnvironment(out, SERVICE)) throw new Error(`The rendered compose has no environment for ${SERVICE}.`);
  const unmeasured = unmeasuredInputs({ docker_compose_file: out });
  if (unmeasured.length) throw new Error(`The rendered compose is not fixed by its measurement: ${unmeasured.join("; ")}.`);
  const loose = composeImages(out).filter((image) => !image.includes("@sha256:"));
  if (loose.length) throw new Error(`Images not pinned by digest: ${loose.join(", ")}.`);
  return out;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const file = process.argv[2];
  if (!file) {
    console.error("Usage: node ops/release-compose.ts deploy/releases/<release>/release.json");
    process.exit(2);
  }
  const root = join(dirname(fileURLToPath(import.meta.url)), "..");
  const release = JSON.parse(readFileSync(file, "utf8")) as Release;
  const compose = renderCompose(readFileSync(join(root, "deploy", "docker-compose.template.yml"), "utf8"), release);
  const target = join(dirname(file), "docker-compose.yml");
  writeFileSync(target, compose);
  console.log(`${target}\nsha256 ${createHash("sha256").update(compose).digest("hex")}`);
}
