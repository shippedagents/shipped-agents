#!/usr/bin/env -S node --disable-warning=ExperimentalWarning
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { createHash } from "node:crypto";
import { basename, join } from "node:path";
import { isDeepStrictEqual, parseArgs, type ParseArgsConfig } from "node:util";
import { formatUnits, getAddress, isAddress, zeroAddress, type Address } from "viem";
import { USDG } from "../chain.ts";
import { assetOf, chainRegistry } from "../chains.ts";
import { CLI } from "../cli-name.ts";
import { CheckFailed, createClient, Declined, DEFAULT_DESK, DeskRefusal, describeState, OverLimit, Sealed, ShippedError, Unreachable, type ClientOptions, type DeliveryResult, type Hire, type Progress, type RefundCollected, type ReportResult, type RevisionsView, type ShippedAgents, type Step, type TaskView } from "../client.ts";
import { deskCheckRows, editShown, restsOn } from "../client/deskcheck.ts";
import { endingLine, partsLine, partsNamed, refundLine } from "../client/endings.ts";
import { formatUsdg, usdgText, wordsOf, type QuoteInput } from "../client/checks.ts";
import { loadAccount, nodeChecks } from "../client/node.ts";
import { askUntil, parseWhen, processIo, rows, time, type Io } from "../client/terminal.ts";
import { sectionSize } from "../delivery.ts";
import type { RunBill } from "../meter.ts";
import { plural } from "../plural.ts";
import { quoteRequest } from "../quote-request.ts";
import { shown } from "../hostile.ts";
import type { WorkroomPart } from "../envelope.ts";
import type { RunnerPart } from "../runner/part.ts";
import { hostRefusal, HOSTS_MAX, hostsOutside, RESERVED_NAMES, SECRET_BYTES_MAX, SECRET_NAME, SECRETS_MAX, SITES_MAX } from "../runner/wire.ts";
import { withheldNote } from "../runner/wording.ts";
import type { CheckResult } from "../lines.ts";
import type { RunPart } from "../runreport.ts";
import { sizeText } from "../workroom/wording.ts";
import { mandateRequest, type MandateRequest } from "../trading/mandate.ts";

/** Exit codes, as `--help` lists them. */
export const EXIT = { ok: 0, refused: 1, usage: 2, check: 3, declined: 4, waiting: 5 } as const;

class Usage extends Error {}

interface Context {
  io: Io;
  /** For tests: options passed straight to the client, such as a stand-in for the Shipped SDK. */
  overrides: Partial<ClientOptions>;
}

interface Command {
  summary: string;
  usage: string;
  run: (argv: string[], ctx: Context) => Promise<number>;
}

const COMMON = {
  desk: { type: "string" },
  rpc: { type: "string" },
  keystore: { type: "string" },
  registry: { type: "string" },
  till: { type: "string" },
  json: { type: "boolean" },
  yes: { type: "boolean", short: "y" },
  help: { type: "boolean", short: "h" },
} as const satisfies ParseArgsConfig["options"];

const COMMON_HELP = `Every command also takes:
  --desk <url>        The desk. SHIPPED_AGENTS_URL, or ${DEFAULT_DESK}.
  --rpc <url>         A Robinhood Chain RPC. SHIPPED_AGENTS_RPC, or public endpoints.
  --keystore <file>   A v3 keystore holding the wallet. SHIPPED_AGENTS_KEYSTORE. The passphrase is asked for,
                      or read from SHIPPED_AGENTS_PASSPHRASE. SHIPPED_AGENTS_KEY may hold the key instead.
  --registry <0x..>   Pin the Engagement Registry. --till <0x..> pins the till x402 payments go to.
  --yes               Sign and pay without asking. A run or a seat also needs --max.
  --json              Print JSON for scripts.`;

function parse<T extends NonNullable<ParseArgsConfig["options"]>>(argv: string[], options: T) {
  try {
    return parseArgs({ args: argv, options: { ...COMMON, ...options }, allowPositionals: true, strict: true });
  } catch (error) {
    throw new Usage((error as Error).message.replace(/^Unknown option '([^']+)'.*$/s, "There is no option $1."));
  }
}

type Values = Record<string, string | boolean | string[] | undefined>;

const str = (values: Values, key: string) => (typeof values[key] === "string" ? (values[key] as string) : undefined);
const list = (values: Values, key: string) => (Array.isArray(values[key]) ? (values[key] as string[]) : []);
const address = (value: string, flag: string): Address => {
  if (!isAddress(value, { strict: false })) throw new Usage(`${flag} must be an address: 0x and 40 hex characters.`);
  const checked = getAddress(value);
  // Mixed case is an EIP-55 checksum, and one that does not match is most often a mistyped character.
  const mixed = /[a-f]/.test(value.slice(2)) && /[A-F]/.test(value.slice(2));
  if (mixed && value !== checked) throw new Usage(`${flag} ${value} fails its checksum, so a character may be mistyped. Check it against where you copied it; if every character is right, pass ${checked}.`);
  return checked;
};
const PRICE = /^\d+(\.\d{1,6})?$/;
const PRICE_RULE = 'Give the price in USDG with at most six decimals, such as "10" or "12.5".';

/** Builds the client a command needs. The key is read here, from the environment or a keystore, and never printed. */
async function invite(argv: string[], ctx: Context): Promise<number> {
  const { values, positionals } = parse(argv, {});
  if (values.help) return help(ctx.io, "invite");
  const [action, code] = positionals;
  if (action !== "redeem" || !code) throw new Usage(`${CLI} invite redeem <code>`);
  const client = await clientFor(values, ctx, { needsWallet: true });
  const { wallet } = await client.redeemInvite(code);
  ctx.io.out(`You're in: ${wallet} is on this desk's invite list. Ask for a quote: ${CLI} hire --help`);
  return EXIT.ok;
}

async function clientFor(values: Values, { io, overrides }: Context, { needsWallet, prompt = true }: { needsWallet: boolean; prompt?: boolean }): Promise<ShippedAgents> {
  const env = io.env;
  const wallet = await loadAccount({ env, keystore: str(values, "keystore"), ask: io.secret });
  if (needsWallet && !wallet) throw new Usage("This command signs, so it needs the wallet: set SHIPPED_AGENTS_KEY to its private key, or pass --keystore <file>.");
  const rpc = str(values, "rpc") ?? env.SHIPPED_AGENTS_RPC;
  const registry = str(values, "registry") ?? env.SHIPPED_AGENTS_REGISTRY;
  const till = str(values, "till") ?? env.SHIPPED_AGENTS_TILL;
  const max = str(values, "max");
  const publicUrl = env.SHIPPED_AGENTS_PUBLIC_URL;
  const desk = str(values, "desk") ?? env.SHIPPED_AGENTS_URL ?? DEFAULT_DESK;
  if (!URL.canParse(desk) || !/^https?:$/.test(new URL(desk).protocol)) throw new Usage(`${str(values, "desk") ? "--desk" : "SHIPPED_AGENTS_URL"} is the desk's address, such as ${DEFAULT_DESK}.`);
  return createClient({
    desk,
    ...(publicUrl ? { publicUrl } : {}),
    ...(wallet ? { wallet } : {}),
    ...(rpc ? { rpc } : {}),
    ...(env.SHIPPED_AGENTS_CHAIN_ID ? { chainId: Number(env.SHIPPED_AGENTS_CHAIN_ID) } : {}),
    ...(registry ? { registry: address(registry, "--registry") } : {}),
    ...(till ? { till: address(till, "--till") } : {}),
    ...(max ? { limit: max } : {}),
    fetch: io.fetch,
    confirm: prompt ? confirmer(io, values.yes === true) : undefined,
    onRetry: ({ waitMs, reason }) => io.err(`The desk is ${reason === "rate limited" ? "limiting requests" : "not answering"}. Trying again in ${Math.ceil(waitMs / 1000)} s.`),
    ...nodeChecks({ rpc, pccsUrl: env.SA_PCCS_URL, baseRpc: env.SHIPPED_AGENTS_BASE_RPC }),
    ...overrides,
  });
}

/** Prints exactly what will be signed and paid, then asks. `--yes` answers for the user. */
function confirmer(io: Io, yes: boolean) {
  return async (step: Step) => {
    io.err(`\n${step.title}`);
    for (const line of step.lines) io.err(`  - ${line}`);
    if (step.pays > 0n) io.err(`  Total: ${usdgText(step.pays)} USDG.`);
    if (yes) return true;
    if (!io.interactive) throw new Declined("There is no terminal to confirm in, so nothing was signed. Pass --yes to go ahead without a prompt.");
    const answer = (await io.ask(step.pays > 0n ? "Sign and pay? [y/N] " : "Sign? [y/N] ")).toLowerCase();
    return answer === "y" || answer === "yes";
  };
}

const json = (io: Io, value: unknown) => io.out(JSON.stringify(value, (_k, v) => (typeof v === "bigint" ? v.toString() : v), 2));

function stateDir(env: NodeJS.ProcessEnv) {
  return join(env.SHIPPED_AGENTS_HOME ?? join(homedir(), ".shipped-agents"), "hires");
}

/** Saves a hire as it moves, so a stopped command can be run again with --resume. Holds no key. */
function saver(io: Io) {
  const dir = stateDir(io.env);
  return (hire: Hire) => {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const file = join(dir, `${hire.quote.quoteId}.json`);
    writeFileSync(file, JSON.stringify(hire, null, 2));
    chmodSync(file, 0o600);
  };
}

function resumed(io: Io, quoteId: string | undefined): Hire | undefined {
  if (!quoteId) return undefined;
  if (!/^[0-9a-f-]{36}$/i.test(quoteId)) throw new Usage("--resume takes the quote id the earlier run printed.");
  try {
    return JSON.parse(readFileSync(join(stateDir(io.env), `${quoteId}.json`), "utf8")) as Hire;
  } catch {
    throw new Usage(`No saved hire has quote id ${quoteId} in ${stateDir(io.env)}.`);
  }
}

function progressPrinter(io: Io, save: (hire: Hire) => void) {
  return (p: Progress) => {
    if (p.hire) save(p.hire);
    if (p.step !== "state" || p.task) io.err(p.detail);
  };
}

/** Asks for what the flags left out, when a person is there to answer; otherwise says which flag is missing. */
async function need<T>(io: Io, value: string | undefined, flag: string, question: string, parseAnswer: (answer: string) => T): Promise<T> {
  if (value !== undefined) {
    // A flag is held to the same rule as an answer, and a value that breaks it is the flag to fix.
    try {
      return parseAnswer(value);
    } catch (error) {
      throw error instanceof Usage ? error : new Usage(`${flag}: ${(error as Error).message}`);
    }
  }
  if (!io.interactive) throw new Usage(`Pass ${flag}.`);
  return askUntil(io, question, parseAnswer);
}

/** The price question, from the least the desk takes for a job: hire.min where it publishes one, else prices.jobMin. */
async function priceQuestion(client: ShippedAgents) {
  const { prices, hire } = await client.config();
  const least = formatUnits(BigInt(hire?.min ?? prices.jobMin), 6);
  return `Price in USDG, from ${least} to ${formatUnits(BigInt(prices.jobMax), 6)}, such as ${least}: `;
}

const deadlineOf = (value: string) => {
  let at: number;
  try {
    at = parseWhen(value);
  } catch (error) {
    throw new Usage(`--deadline: ${(error as Error).message}`);
  }
  if (at <= Date.now() / 1000) throw new Usage(`--deadline ${value} is ${time(at)}, which has passed. A job is due between one hour and fourteen days from now.`);
  return at;
};

const brief = (text: string) => {
  if (text.length < 20 || text.length > 1500) throw new Error("Write the brief in 20 to 1,500 characters.");
  return text;
};

const VISIBILITY = ["public", "parties"] as const;
const visibility = (value: string | undefined) => {
  if (value === undefined) return undefined;
  if (!(VISIBILITY as readonly string[]).includes(value)) throw new Usage("--visibility is public or parties.");
  return value as (typeof VISIBILITY)[number];
};

interface Shown {
  /** The quote the task came from, when this command hired it. */
  quoteId?: string;
  /** True when this command funded the job, or found it funded. */
  funded?: boolean;
}

const nextFor = (task: TaskView, { quoteId, funded = false }: Shown) => {
  const id = task.id;
  const follow = `Follow it: ${CLI} status ${id} --wait`;
  if (task.product === "seat") {
    const message = `${CLI} seat message ${task.agentId} "<instruction>"`;
    if (task.state === "paying" || task.state === "opening") return `The seat opens once the payment settles and the engagement is recorded, usually within a minute. Check it: ${CLI} status ${id}\nThen send it work: ${message}`;
    if (task.state === "working") return `Send it work: ${message}\nIts month, inbox and limits: ${CLI} seat status ${task.agentId}`;
    return null;
  }
  switch (task.state) {
    case "paying":
    case "opening":
      return follow;
    case "awaiting_funds":
      if (funded) return follow;
      return quoteId ? `Fund it: ${CLI} hire job --resume ${quoteId}` : `Fund job ${task.jobId} from the machine that started the hire: ${CLI} hire job --resume <quoteId>`;
    case "working":
      return `The agent is on it. ${follow}`;
    case "delivered":
      if (task.product === "job" && task.sealed) return `Read and check step one, what the reviewer rules on: ${CLI} report ${id}\nThe reviewer then runs accept or reject; an acceptance releases the report.${revisable(task) ? `\nBefore the deadline, the client or the reviewer can ask the agent to revise the work: ${CLI} revise ${id} "<note>"` : ""}`;
      return task.product === "job" ? `Read and verify the report: ${CLI} report ${id}\nThe reviewer then runs accept or reject.` : `Read and verify the report: ${CLI} report ${id}`;
    case "refunded":
      return task.product === "job" ? `Shipped's registry holds the refund for the client's wallet. Withdraw it from that wallet: ${CLI} withdraw` : null;
    case "failed":
      if (!(task.product === "job" && task.jobId)) return null;
      return task.outcome ? `Shipped's registry holds the client's share of the job. Withdraw it from the client's wallet: ${CLI} withdraw` : `The job is not settled on Shipped yet; the notice says where it stands. Once it is, withdraw from the client's wallet: ${CLI} withdraw`;
    default:
      return null;
  }
};

/** Whether a note can be sent on the task now, as the task says: notes left, none under way, and time for the agent. */
const revisable = (task: TaskView) => Boolean(task.revisions && task.state === "delivered" && task.revisions.left > 0 && !task.revisions.working && Math.floor(Date.now() / 1000) <= task.revisions.until);

const revisionsLine = (r: NonNullable<TaskView["revisions"]>, state: string) => {
  const asked = `${r.asked} of ${r.asked + r.left} asked`;
  if (r.working) return `${asked}; the agent is working on one`;
  if (state === "delivered" && r.left > 0 && Math.floor(Date.now() / 1000) <= r.until) return `${asked}; notes taken until ${time(r.until)}`;
  return asked;
};

function printTask(io: Io, task: TaskView, display: Shown = {}) {
  const specialist = task.payment?.specialist;
  const state = display.funded && task.state === "awaiting_funds" ? `Your payment is in. The agent ${task.fund?.agreement.minWorkerBond === "0" ? "starts once it sees it, usually within a minute" : "posts its bond once it sees it, usually within a minute, and then starts"}. If it cannot, it gives the job up and Shipped's registry credits your payment back to you.` : describeState(task);
  io.out(rows([
    ["Task", task.id],
    ["Product", task.product],
    ["State", state],
    ["Fund by", task.state === "awaiting_funds" && task.fund?.agreement.fundBy ? `${time(task.fund.agreement.fundBy)}, or the agent does not take the job` : null],
    // While a hire is being recorded, and once a job has failed, the state line already carries the notice.
    ["Notice", task.state === "opening" || (task.state === "failed" && task.product === "job") ? null : task.notice],
    ["Agent", task.agentId],
    ["Client", task.client],
    ["Engagement", task.engagementId],
    ["Job", task.jobId],
    // The state line already says why a two-step job's report is held, at each point it can be.
    ["Report", task.sealed ? (endingLine(task) ? "Sealed" : `Sealed. ${task.sealed}`) : task.report ? `${task.report} (${task.visibility === "public" ? "public" : task.product === "job" ? "for the client and the reviewer" : "for the client"})` : null],
    ["Step one", task.delivery ?? null],
    ["Refund", task.refund ? refundLine(task.refund) || null : null],
    ["Parts", task.parts && task.state !== "working" ? partsLine(task.parts) : null],
    ["Revisions", task.revisions ? revisionsLine(task.revisions, task.state) : null],
    ["Envelope", task.envelope],
    ["Payment", task.payment ? `${usdgText(BigInt(task.payment.amount))} USDG, ${task.payment.state}${task.payment.movedTx ? ` (${task.payment.movedTx})` : ""}` : null],
    ["Specialist", specialist ? `Agent ${shown(specialist.agentId)} (${shown(specialist.wallet)}), ${usdgText(BigInt(specialist.fee))} USDG approved` : null],
    ["Released", specialist && task.payment ? `${usdgText(BigInt(task.payment.released))} USDG total, including ${usdgText(BigInt(specialist.paid))} USDG to the specialist${specialist.tx ? ` (${shown(specialist.tx)})` : ""}` : null],
    ["Returned", specialist && task.payment ? `${usdgText(BigInt(task.payment.refunded))} USDG to the payer${task.payment.refundTx ? ` (${shown(task.payment.refundTx)})` : ""}` : null],
    ["Updated", time(task.updatedAt)],
  ], ""));
  const next = nextFor(task, display);
  if (next) io.out(`\n${next}`);
}

const HIRE_FLAGS = {
  brief: { type: "string" },
  workroom: { type: "boolean" },
  input: { type: "string", multiple: true },
  check: { type: "string", multiple: true },
  "check-seconds": { type: "string" },
  "test-machine": { type: "boolean" },
  site: { type: "string", multiple: true },
  host: { type: "string", multiple: true },
  browser: { type: "boolean" },
  secret: { type: "string", multiple: true },
  visibility: { type: "string" },
  payee: { type: "string", multiple: true },
  agent: { type: "string" },
  max: { type: "string" },
  resume: { type: "string" },
  wait: { type: "boolean" },
  "model-key-env": { type: "string" },
  "model-key-file": { type: "string" },
  "notify-email": { type: "string" },
} as const satisfies ParseArgsConfig["options"];

/**
 * A client's own Anthropic API key, from an environment variable or a file and never from a flag's value, which shell
 * history and the process list would keep. Undefined when neither is given.
 */
function keyFrom(io: Io, env: string | undefined, file: string | undefined, flags = "--model-key-env and --model-key-file"): string | undefined {
  if (env !== undefined && file !== undefined) throw new Usage(`Pass one of ${flags}.`);
  if (env !== undefined) {
    const value = io.env[env]?.trim();
    if (!value) throw new Usage(`The environment variable ${env} is not set. Export your Anthropic API key in it first.`);
    return value;
  }
  if (file === undefined) return undefined;
  try {
    const value = readFileSync(file, "utf8").trim();
    if (!value) throw new Usage(`${file} is empty. Put your Anthropic API key in it, alone.`);
    return value;
  } catch (error) {
    if (error instanceof Usage) throw error;
    throw new Usage(`${file}: ${(error as NodeJS.ErrnoException).code === "ENOENT" ? "no such file" : "could not be read"}.`);
  }
}

/** A workroom hire's files, read from disk: what the quote lists of each, and the bytes sent once the hire is signed. */
function inputFiles(paths: string[]) {
  const listed: { name: string; size: number; sha256: string }[] = [];
  const bytes: Record<string, Uint8Array> = {};
  for (const path of paths) {
    const name = basename(path);
    if (bytes[name]) throw new Usage(`Two files are named ${name}. Each file the workroom gets needs a name of its own.`);
    let body: Buffer;
    try {
      body = readFileSync(path);
    } catch (error) {
      throw new Usage(`--input ${path}: ${(error as NodeJS.ErrnoException).code === "ENOENT" ? "no such file" : (error as Error).message}.`);
    }
    bytes[name] = body;
    listed.push({ name, size: body.length, sha256: createHash("sha256").update(body).digest("hex") });
  }
  return { listed, bytes };
}

/** A runner hire's test machine as the request names it, and the values of its test secrets. */
interface Machine {
  runner: { sites: string[]; hosts: string[]; browser: boolean; secrets: string[] } | null;
  secrets: Record<string, string>;
}

/** A secret's value from a file: its text, less one final line break, which an editor or `echo` leaves there. */
function secretFile(name: string, path: string): string {
  let bytes: Buffer;
  try {
    bytes = readFileSync(path);
  } catch (error) {
    throw new Usage(`--secret ${name}=@${path}: ${(error as NodeJS.ErrnoException).code === "ENOENT" ? "no such file" : "the file could not be read"}.`);
  }
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes).replace(/\r?\n$/, "");
  } catch {
    throw new Usage(`--secret ${name}=@${path}: the file is not UTF-8 text.`);
  } finally {
    bytes.fill(0);
  }
}

/**
 * The test machine from --test-machine, --site, --host, --browser and --secret, held to the desk's rules before anything
 * is quoted. A secret's value comes from a file (NAME=@path) or from the environment variable of its name, never from
 * the command line, which other processes on the machine can read; a refusal never repeats what was passed.
 */
function machineOf(io: Io, values: Values): Machine {
  const sites = list(values, "site");
  const hosts = list(values, "host");
  const browser = values.browser === true;
  const given = list(values, "secret");
  for (const [flag, names, max] of [["--site", sites, SITES_MAX], ["--host", hosts, HOSTS_MAX]] as const) {
    if (names.length > max) throw new Usage(`Pass ${flag} at most ${max} times.`);
    for (const name of names) {
      const why = hostRefusal(name);
      if (why) throw new Usage(`${flag}: ${why}`);
    }
  }
  const twice = [...sites, ...hosts].find((name, i, all) => all.indexOf(name) !== i);
  if (twice) throw new Usage(`${twice} is named twice. Name each host once, with --site or with --host.`);
  const outside = hostsOutside({ sites, hosts })[0];
  if (outside) throw new Usage(`--host ${outside} is not a --site or a subdomain of one. A host is one your sites need, under one of them, such as api.app.example.com with --site app.example.com. Pass it as a --site, with its own proof file, or leave it out.`);
  if (browser && !sites.length) throw new Usage("--browser opens only your own sites. Pass at least one --site with it.");
  if (given.length > SECRETS_MAX) throw new Usage(`Pass --secret at most ${SECRETS_MAX} times.`);
  const secrets: Record<string, string> = {};
  for (const arg of given) {
    const at = arg.indexOf("=");
    const name = at === -1 ? arg : arg.slice(0, at);
    if (!SECRET_NAME.test(name)) throw new Usage("Each --secret starts with the secret's name: capital letters, digits and underscores, starting with a letter, at most 64 characters, such as DEPLOYER_KEY.");
    if (RESERVED_NAMES.has(name)) throw new Usage(`${name} is a name the workroom keeps for itself. Name the secret something else.`);
    if (name in secrets) throw new Usage(`--secret ${name} is given twice.`);
    const rest = at === -1 ? null : arg.slice(at + 1);
    if (rest !== null && !rest.startsWith("@")) throw new Usage(`--secret ${name}= takes @ and the path of a file that holds the value, or leave the = out to read the environment variable ${name}. A value on the command line is refused, since other processes on this machine can read a command's arguments.`);
    if (rest === "@") throw new Usage(`--secret ${name}=@ needs the path of a file that holds the value.`);
    const value = rest === null ? io.env[name] : secretFile(name, rest.slice(1));
    if (rest === null && !value) throw new Usage(`The environment variable ${name} is not set. Export the secret's value in it, or pass --secret ${name}=@<path> to read it from a file.`);
    if (!value) throw new Usage(`--secret ${name}: ${rest!.slice(1)} is empty. Put the secret's value in it.`);
    if (new TextEncoder().encode(value).byteLength > SECRET_BYTES_MAX) throw new Usage(`--secret ${name}: the value is over the ${SECRET_BYTES_MAX} bytes a test secret may be.`);
    secrets[name] = value;
  }
  const on = values["test-machine"] === true || sites.length > 0 || hosts.length > 0 || browser || given.length > 0;
  return { runner: on ? { sites, hosts, browser, secrets: Object.keys(secrets) } : null, secrets };
}

/**
 * A job hire's parts: --parts n splits the amount into n equal shares, each from the hire's brief, and --parts-file
 * reads a JSON list of { amount, title?, brief? }. Null for a hire of one part.
 */
function partsOf(values: Values, amount: string): { amount: string; title?: string; brief?: string }[] | null {
  const count = values.parts;
  const file = values["parts-file"];
  if (count !== undefined && file !== undefined) throw new Usage("Pass --parts or --parts-file, not both.");
  if (file !== undefined) {
    let raw: unknown;
    try {
      raw = JSON.parse(readFileSync(file as string, "utf8"));
    } catch (error) {
      throw new Usage(`--parts-file ${file} is not a JSON file: ${(error as Error).message}`);
    }
    if (!Array.isArray(raw) || raw.some((p) => !p || typeof p !== "object" || typeof (p as { amount?: unknown }).amount !== "string")) throw new Usage('--parts-file holds a JSON list of parts, each { "amount": "20", "title": "...", "brief": "..." }, title and brief optional.');
    return raw as { amount: string; title?: string; brief?: string }[];
  }
  if (count === undefined) return null;
  const n = Number(count);
  if (!Number.isInteger(n) || n < 2) throw new Usage("--parts is a whole number of parts, 2 or more. For one part, leave it out.");
  return equalParts(amount, n).map((share) => ({ amount: share }));
}

/** `amount` USDG split into `n` shares as equal as whole USDG units allow, the first ones a unit larger where it does not divide. */
export function equalParts(amount: string, n: number): string[] {
  if (!PRICE.test(amount)) throw new Usage(PRICE_RULE);
  const [whole, fraction = ""] = amount.split(".");
  const total = BigInt(whole!) * 1_000_000n + BigInt(fraction.padEnd(6, "0"));
  const each = total / BigInt(n);
  const over = Number(total % BigInt(n));
  return Array.from({ length: n }, (_, i) => formatUnits(each + (i < over ? 1n : 0n), 6));
}

/** A job's acceptance checks, from --check and --check-seconds. */
function checksOf(values: Values) {
  const commands = list(values, "check");
  const given = values["check-seconds"];
  const seconds = given === undefined ? 300 : Number(given);
  if (!Number.isInteger(seconds) || seconds < 1 || seconds > 600) throw new Usage("--check-seconds is a whole number of seconds, from 1 to 600.");
  if (given !== undefined && !commands.length) throw new Usage("--check-seconds goes with --check.");
  return commands.map((command) => ({ command, timeoutSeconds: seconds }));
}

/**
 * A trading mandate from a JSON file: the fields of the quote request's `trading`, with `ends` as unix seconds or a
 * date such as 2027-01-10.
 */
function mandateFile(path: string): MandateRequest {
  let raw: Record<string, unknown>;
  try {
    raw = JSON.parse(readFileSync(path === "-" ? 0 : path, "utf8")) as Record<string, unknown>;
  } catch (error) {
    throw new Usage(`--trade is a JSON file holding the mandate; ${path} could not be read as one (${(error as Error).message}).`);
  }
  const ends = typeof raw.ends === "string" ? deadlineOf(raw.ends) : raw.ends;
  const parsed = mandateRequest.safeParse({ venue: "hyperliquid", ...raw, ends });
  if (!parsed.success) throw new Usage(`--trade: ${parsed.error.issues.map((i) => `${i.path.join(".") || "mandate"}: ${i.message}`).join("; ")}`);
  return parsed.data;
}

function specialistOf(values: Values, taskMode: boolean, saved?: Extract<QuoteInput, { product: "run" }>) {
  const agent = str(values, "specialist");
  const fee = str(values, "specialist-fee");
  const brief = str(values, "specialist-brief");
  if (agent === undefined && fee === undefined && brief === undefined && !saved?.specialist) return;
  if (!taskMode || values.workroom || values.input) throw new Usage("Use --specialist with hire run --mode task and leave out the workroom.");
  const prior = saved?.specialist;
  const parsed = quoteRequest.options[1].shape.specialist.unwrap().safeParse({
    agent: agent ?? prior?.agent, fee: fee ?? prior?.fee, brief: brief ?? prior?.brief,
  });
  if (!parsed.success) throw new Usage("Give --specialist a positive agent ID, --specialist-fee a positive USDG amount with up to six decimals, and --specialist-brief 20 to 1,500 characters.");
  const lead = str(values, "agent");
  if (saved && (!isDeepStrictEqual(prior, parsed.data) || (lead !== undefined && saved.agent !== lead) ||
      (values.brief !== undefined && saved.brief !== values.brief))) {
    throw new Usage("The agent, specialist, fee or brief differs from the saved run. Resume the original terms or start a new run.");
  }
  if (lead?.replace(/^0+/, "") === parsed.data.agent) throw new Usage("Choose a different --specialist from the lead --agent.");
  return parsed.data;
}

async function hire(product: "job" | "run" | "seat", argv: string[], ctx: Context): Promise<number> {
  const { io } = ctx;
  const { values, positionals } = parse(argv, { ...HIRE_FLAGS, title: { type: "string" }, amount: { type: "string" }, deadline: { type: "string" }, reviewer: { type: "string" }, docs: { type: "string" }, mode: { type: "string" }, minutes: { type: "string" }, "api-budget": { type: "string" }, specialist: { type: "string" }, "specialist-fee": { type: "string" }, "specialist-brief": { type: "string" }, skill: { type: "string", multiple: true }, renew: { type: "string" }, "model-cap": { type: "string" }, "spend-cap": { type: "string" }, "all-seats-cap": { type: "string" }, seats: { type: "string" }, parts: { type: "string" }, "parts-file": { type: "string" }, subagents: { type: "boolean" }, trade: { type: "string" }, "desk-key": { type: "boolean" } });
  if (values.help) return help(io, `hire ${product}`);
  if (positionals.length) throw new Usage(`hire ${product} takes flags only; ${positionals[0]} is not one.`);
  if (product !== "job" && (values.parts !== undefined || values["parts-file"] !== undefined || values.subagents)) throw new Usage(`--parts goes with hire job. A ${product === "run" ? "run" : "seat"} is not split into parts.`);
  const prior = resumed(io, values.resume);
  if (prior && prior.request.product !== product) throw new Usage(`Use hire ${prior.request.product} to resume this hire.`);
  const savedRun = prior?.request.product === "run" ? prior.request : undefined;
  if (values.mode !== undefined && (product !== "run" || values.mode !== "task")) throw new Usage("Use --mode task with hire run for a one-off task.");
  if (savedRun && values.mode && savedRun.mode !== values.mode) throw new Usage("--mode differs from the saved run. Resume the original request or start a new run.");
  const taskMode = (values.mode ?? savedRun?.mode) === "task";
  const apiBudget = values["api-budget"];
  const specialist = specialistOf(values, taskMode, savedRun);
  if (taskMode && values.docs !== undefined) throw new Usage("Leave out --docs for a one-off task.");
  if (taskMode && !savedRun && values.minutes === undefined) throw new Usage("Give --mode task a minute limit with --minutes.");
  if (!taskMode && (apiBudget !== undefined || (product === "run" && values.skill))) throw new Usage("Use hire run --mode task for --api-budget or run skills.");
  if (apiBudget !== undefined) {
    if (!/^\d{1,12}(\.\d{1,6})?$/.test(apiBudget)) throw new Usage("--api-budget takes an amount in USDG with up to six decimals.");
    if (savedRun && apiBudget !== (savedRun.apiBudget ?? "0")) throw new Usage("--api-budget differs from the saved run. Resume the original limit or start a new run.");
    if (Number(apiBudget) > 0 && !(values.skill ?? savedRun?.skills)?.length) throw new Usage("Choose a catalog --skill for paid API calls or set --api-budget to zero.");
  }
  if (savedRun && values.skill && !isDeepStrictEqual(values.skill, savedRun.skills)) throw new Usage("--skill differs from the saved run. Resume the original skills or start a new run.");
  if (values.minutes !== undefined) {
    if (product !== "run" || !/^[1-9]\d{0,3}$/.test(values.minutes) || Number(values.minutes) > 1440) throw new Usage("--minutes takes a whole number from 1 to 1440 on hire run. Check runMeter in /v1/config for this desk's limits.");
    if (savedRun && savedRun.minutes !== Number(values.minutes)) throw new Usage("--minutes differs from the saved run. Resume the original limit or start a new run.");
  }
  const modelKey = keyFrom(io, values["model-key-env"], values["model-key-file"]);
  if (values["desk-key"] && (product !== "seat" || !values.renew || modelKey !== undefined)) throw new Usage("--desk-key goes with hire seat --renew, without a model key: the next month runs on the desk's key.");
  if (product === "seat" && values["notify-email"] !== undefined) throw new Usage("--notify-email goes with hire job or hire run. A seat's results come back as its messages.");
  const keyed: { modelKey?: string; notifyEmail?: string } = { ...(modelKey !== undefined ? { modelKey } : {}), ...(values["notify-email"] !== undefined ? { notifyEmail: values["notify-email"] } : {}) };
  const files = inputFiles(list(values, "input"));
  const checks = checksOf(values);
  const machine = machineOf(io, values);
  if (values.minutes !== undefined && machine.runner) throw new Usage("--minutes does not go with the test machine yet: a run there is fixed-price, since the meter would count the wait for the machine and the time its evidence takes. Leave out --minutes.");
  if (product === "seat" && (values.workroom || files.listed.length || checks.length)) throw new Usage("A seat has no workroom: --workroom, --input and --check go with hire job or hire run.");
  if (product === "seat" && machine.runner) throw new Usage("A seat has no test machine: --test-machine, --site, --host, --browser and --secret go with hire job or hire run.");
  const capFlags = { model: values["model-cap"], spend: values["spend-cap"], allSeats: values["all-seats-cap"] };
  if (product !== "seat" && Object.values(capFlags).some((v) => v !== undefined)) throw new Usage("--model-cap, --spend-cap and --all-seats-cap go with hire seat.");
  for (const [flag, value] of [["--model-cap", capFlags.model], ["--spend-cap", capFlags.spend], ["--all-seats-cap", capFlags.allSeats]] as const) {
    if (value !== undefined && !/^\d{1,12}(\.\d{1,6})?$/.test(value)) throw new Usage(`${flag} is an amount in USDG, such as 20 or 12.5.`);
  }
  const caps = Object.fromEntries(Object.entries(capFlags).filter(([, v]) => v !== undefined)) as { model?: string; spend?: string; allSeats?: string };
  if (product === "run" && checks.length) throw new Usage("Acceptance checks are for jobs, whose reviewer weighs them before ruling. A run has no reviewer.");
  if (!prior && !values.workroom && (files.listed.length || checks.length)) throw new Usage(`${files.listed.length ? "--input" : "--check"} goes with --workroom.`);
  if (!prior && !values.workroom && machine.runner) throw new Usage("--test-machine, --site, --host, --browser and --secret go with --workroom: the test machine runs the hire's workroom.");
  const room = values.workroom ? { workroom: true as const, ...(files.listed.length ? { inputs: files.listed } : {}), ...(machine.runner ? { runner: machine.runner } : {}) } : {};
  const attended = io.interactive && values.yes !== true;
  if (product !== "job" && !values.max && !attended) throw new Usage(values.yes ? "With --yes, pass --max: the most you allow this command to pay, in USDG." : "There is no terminal to confirm the price in. Pass --yes and --max: the most you allow this command to pay, in USDG.");
  const client = await clientFor(values, ctx, { needsWallet: true });
  const me = await client.address();
  if (values.agent !== undefined && !/^\d{1,20}$/.test(values.agent)) throw new Usage("--agent is an agent's id, a number such as 26705. GET /v1/agents lists them.");
  const shared = { client: me, visibility: visibility(values.visibility), ownPayees: list(values, "payee").map((p) => address(p, "--payee")), ...(values.agent ? { agent: values.agent } : {}), ...keyed };
  const save = saver(io);
  const print = progressPrinter(io, save);
  let funded = false;
  // Only a run that sent the funding says it funded the job; a resumed one hears from the client that it already is.
  let funding = false;
  let quoteId: string | null = prior?.quote.quoteId ?? null;
  const onProgress = (p: Progress) => {
    if (p.step === "funded") funded = true;
    if (p.step === "funding") funding = true;
    if (p.hire) quoteId = p.hire.quote.quoteId;
    print(p);
  };
  let request: QuoteInput;
  if (prior) request = { ...prior.request, ...keyed } as QuoteInput;
  else if (product === "job") {
    const title = await need(io, values.title, "--title", "Title, 3 to 96 characters: ", (a) => {
      if (a.length < 3 || a.length > 96) throw new Error("Write the title in 3 to 96 characters.");
      return a;
    });
    request = {
      product,
      ...shared,
      title,
      brief: await need(io, values.brief, "--brief", "What will be delivered, and how can anyone tell it is done? ", brief),
      amount: await need(io, values.amount, "--amount", values.amount === undefined && io.interactive ? await priceQuestion(client) : "", (a) => {
        if (!PRICE.test(a)) throw new Error(PRICE_RULE);
        return a;
      }),
      deadline: values.deadline ? deadlineOf(values.deadline) : await need(io, undefined, "--deadline", "Due when? 3d for three days from now, or a date such as 2026-12-03: ", (a) => parseWhen(a)),
      reviewer: await need(io, values.reviewer, "--reviewer", "Who accepts the work? The address of a second wallet of yours, or council where the desk offers Shipped's council: ", (a) => (a === "council" ? a : address(a, "--reviewer"))),
      ...(list(values, "skill").length ? { skills: list(values, "skill") } : {}),
      ...room,
      ...(checks.length ? { checks } : {}),
    } as QuoteInput;
    const parts = partsOf(values, (request as { amount: string }).amount);
    if (values.subagents && !parts) throw new Usage("--subagents goes with --parts or --parts-file: each subagent works one part.");
    if (parts) request = { ...request, parts, ...(values.subagents ? { subagents: true } : {}) } as QuoteInput;
  } else if (product === "run" && taskMode) {
    request = {
      product,
      ...shared,
      mode: "task",
      minutes: Number(values.minutes),
      brief: await need(io, values.brief, "--brief", "What should the agent deliver? ", brief),
      ...(values.skill ? { skills: values.skill } : {}),
      ...(apiBudget !== undefined ? { apiBudget } : {}),
      ...(specialist ? { specialist } : {}),
      ...room,
    };
  } else if (product === "run") {
    request = {
      product,
      ...shared,
      ...(values.minutes ? { minutes: Number(values.minutes) } : {}),
      docsUrl: await need(io, values.docs, "--docs", "Your product's public docs, an https URL: ", (a) => {
        if (!/^https:\/\/\S+$/.test(a)) throw new Error("Give the docs as an https URL.");
        return a;
      }),
      brief: await need(io, values.brief, "--brief", "What should the agent try, and what do you want to learn? ", brief),
      ...room,
    };
  } else {
    request = {
      product,
      ...shared,
      brief: await need(io, values.brief, "--brief", "What should the seat work on for you? ", brief),
      skills: list(values, "skill"),
      ...(values.renew ? { agentId: values.renew } : {}),
      ...(Object.keys(caps).length ? { caps } : {}),
      ...(values.trade ? { trading: mandateFile(values.trade) } : {}),
      ...(values["desk-key"] ? { modelKey: null } : {}),
    };
  }
  if (values.trade && product !== "seat") throw new Usage("--trade goes with hire seat: a trading mandate is part of a seat's terms.");
  if (values.trade && values.seats !== undefined) throw new Usage("--trade goes with one seat at a time: each mandate names the key of its own agent.");
  const follow = (task: TaskView) => client.waitFor(task.id, {
    ...(product === "seat" ? { until: (t: TaskView) => t.state !== "paying" && t.state !== "opening" } : {}),
    onProgress: (p) => p.step === "state" && io.err(p.detail),
  });
  if (values.seats !== undefined) {
    const count = Number(values.seats);
    if (request.product !== "seat" || !Number.isInteger(count) || count < 2) throw new Usage("--seats goes with hire seat: 2 or more new seats in one bundle.");
    if (request.agentId || values.agent || prior) throw new Usage("--seats takes new seats with agents the desk picks: not with --renew, --agent or --resume.");
    if (!values.max) throw new Usage("With --seats, pass --max: the most you allow all the seats together to cost, in USDG.");
    const bundle = await client.takeSeats(request, count, { maxPrice: values.max, onProgress });
    if (values.wait) bundle.tasks = await client.waitForSeats(bundle.bundleId, { onProgress });
    if (values.json) json(io, bundle);
    else {
      io.out(`\nBundle ${bundle.bundleId}: ${count} seats, ${usdgText(bundle.quotes.reduce((sum, q) => sum + BigInt(q.terms.price.amount), 0n))} USDG.`);
      for (const task of bundle.tasks) io.out(`Seat with agent ${task.agentId}: task ${task.id}, ${describeState(task)}`);
    }
    return EXIT.ok;
  }
  const unsent = (request.product === "seat" ? [] : (request.inputs ?? [])).filter((f) => !files.bytes[f.name]).map((f) => f.name);
  if (unsent.length) throw new Usage(`This hire brings ${unsent.join(", ")}: pass ${unsent.length === 1 ? "it" : "each"} again with --input <path>.`);
  const unnamed = (request.product === "seat" ? [] : (request.runner?.secrets ?? [])).filter((name) => machine.secrets[name] === undefined);
  if (unnamed.length) throw new Usage(`This hire names the test ${unnamed.length === 1 ? "secret" : "secrets"} ${unnamed.join(", ")}: pass ${unnamed.length === 1 ? "it" : "each"} again with --secret <NAME>=@<path>, or with --secret <NAME> to read the environment variable of that name.`);
  if (request.product === "job" && request.reviewer !== "council" && getAddress(request.reviewer) === me) throw new Usage("The reviewer must be a wallet other than the client, or council: Shipped refunds the client on a rejection.");

  // In a terminal the confirm step shows the quoted price, and that price is the ceiling the payment is held to.
  let start = prior;
  let maxPrice = values.max;
  if (request.product !== "job" && maxPrice === undefined) {
    start ??= await quoted(client, request, onProgress);
    maxPrice = formatUsdg(BigInt(start.quote.terms.price.amount));
  }
  const result =
    request.product === "job"
      ? await client.hireJob(request, { resume: start, onProgress, files: files.bytes, secrets: machine.secrets }).catch((error: unknown) => {
          // The signature is saved with the quote, so the way back is the same command with the quote's id.
          if (error instanceof DeskRefusal && error.code === "insufficient_usdg" && quoteId) throw new DeskRefusal(error.status, error.code, `${error.message} To accept again: ${CLI} hire job --resume ${quoteId} --yes`, error.retryAfter, error.facts);
          throw error;
        })
      : await (request.product === "run" ? client.commissionRun(request, { resume: start, onProgress, maxPrice, files: files.bytes, secrets: machine.secrets }) : client.takeSeat(request, { resume: start, onProgress, maxPrice })).catch((error: unknown) => {
          // Nothing was paid and the signature is saved with the quote, so the same command pays once the chain answers.
          if (error instanceof DeskRefusal && error.code === "chain_unavailable" && quoteId) throw new DeskRefusal(error.status, error.code, `${error.message} To pay again: ${CLI} hire ${request.product} --resume ${quoteId} --yes --max ${maxPrice}`, error.retryAfter, error.facts);
          throw error;
        });
  let task = result.task;
  if (values.wait) task = await follow(task);
  if (values.json) json(io, { hire: result.hire, task });
  else {
    const { terms } = result.hire.quote;
    io.out(`\n${wordsOf(result.hire.quote).title}: agent ${task.agentId}, ${usdgText(BigInt(terms.price.amount))} USDG${terms.meter ? " up front" : ""}.`);
    if (result.hire.funded && funding) io.out(`Funded job ${result.hire.jobId}: ${result.hire.funded}`);
    printTask(io, task, { quoteId: result.hire.quote.quoteId, funded });
    if (request.product === "seat" && request.trading) io.out(`The desk makes the seat's trading key once the seat opens. Read it with ${CLI} seat trading ${task.agentId}, then approve it on Hyperliquid's API page.`);
  }
  return EXIT.ok;
}

async function quoted(client: ShippedAgents, request: QuoteInput, onProgress: (p: Progress) => void): Promise<Hire> {
  const quote = await client.quote(request);
  const hire: Hire = { product: request.product, request, quote, signature: null, taskId: null, jobId: null, funded: null };
  onProgress({ step: "quoted", detail: `Quote ${quote.quoteId}: agent ${quote.terms.agentId}, ${usdgText(BigInt(quote.terms.price.amount))} USDG, open until ${time(quote.terms.validUntil)}.`, hire });
  return hire;
}

async function status(argv: string[], ctx: Context): Promise<number> {
  const { io } = ctx;
  const { values, positionals } = parse(argv, { wait: { type: "boolean" }, timeout: { type: "string" } });
  if (values.help || positionals.length !== 1) return help(io, "status", values.help ? EXIT.ok : EXIT.usage);
  const client = await clientFor(values, ctx, { needsWallet: false, prompt: false });
  let task = await client.task(positionals[0]!);
  if (values.wait) {
    const timeout = values.timeout === undefined ? undefined : Number(values.timeout);
    if (timeout !== undefined && !(timeout > 0)) throw new Usage("--timeout is a number of seconds.");
    try {
      task = await client.waitFor(task.id, { timeout, onProgress: (p) => p.step === "state" && !values.json && io.err(p.detail) });
    } catch (error) {
      if (error instanceof ShippedError && error.code === "timeout") {
        io.err(error.message);
        return EXIT.waiting;
      }
      throw error;
    }
  }
  if (values.json) json(io, task);
  else printTask(io, task);
  return EXIT.ok;
}

/** A payment as a person reads it, in its token with the token's symbol: "0.25 USDG". */
function paid({ chainId, asset, amount }: { chainId: number; asset: string; amount: string }) {
  if (!isAddress(asset, { strict: false })) return `${amount} units of ${asset}`;
  const known = assetOf(chainRegistry(), chainId, asset) ?? (getAddress(asset) === USDG ? { decimals: 6, symbol: "USDG" } : getAddress(asset) === zeroAddress ? { decimals: 18, symbol: "ETH" } : null);
  return known ? `${formatUnits(BigInt(amount), known.decimals)} ${known.symbol}` : `${amount} units of ${asset}`;
}

export function printRunBill(io: Pick<Io, "out">, bill: RunBill) {
  const usd = (units: string) => `${usdgText(BigInt(units))} USDG`;
  io.out(rows([
    ["Active time", plural(bill.seconds, "second")],
    ["Billed time", `${plural(bill.minutes, "minute")} at ${usd(bill.perMinute)} per minute`],
    ["API calls", bill.apiSpend !== undefined ? usd(bill.apiSpend) : null],
    ["Specialist fee", bill.specialistFee !== undefined ? usd(bill.specialistFee) : null],
    ["Total charge", usd(bill.charge)],
    ["Refund on bill", usd(bill.refund)],
  ]));
  io.out("");
}

function printReport(io: Io, result: ReportResult) {
  const { report, verdict, task } = result;
  if (report) {
    const d = report.deliverable;
    io.out(`${d.heading}\n`);
    io.out(rows([["Task", d.taskId], ["Agent", `${d.agentId} (${d.agentWallet})`], ["Client", d.client], ["Job", d.jobId], ["Engagement", d.engagementId], ["Delivered", time(d.deliveredAt)]], ""));
    // The agent's words can carry what it read, so controls that would drive the terminal are written out.
    io.out(`\nSummary: ${shown(d.summary)}\n\n${shown(d.body.trim())}\n`);
    if (d.stuck.length) io.out(`Where the agent got stuck:\n${d.stuck.map((s) => `  - ${shown(s)}`).join("\n")}\n`);
    if (d.payments.length) {
      io.out("Payments the agent made:");
      for (const p of d.payments) io.out(`  ${p.status.padEnd(9)} ${paid(p).padStart(14)} to ${p.to}  ${p.mark ?? "no label"}${p.tx ? `  ${p.tx}` : ""}  ${p.purpose}`);
      io.out("");
    }
    const checked = (name: string) => verdict.checks.some(c => c.name === name && c.ok);
    if (d.meter && checked("meter") && (d.meter.specialistFee === undefined || checked("specialist"))) printRunBill(io, d.meter);
    if (d.specialist && checked("specialist")) {
      io.out(`Work from specialist ${shown(d.specialist.agentId)}\n${shown(d.specialist.summary)}\n\n${shown(d.specialist.body.trim())}\n`);
    }
    if (d.workroom) printWorkroom(io, d.workroom, task.id);
    if (d.runner) printRunner(io, d.runner, task.id);
    if (d.run) printDeskCheck(io, d.run);
  }
  io.out("Checks");
  for (const c of verdict.checks) io.out(`  ${c.ok ? "ok  " : "FAIL"}  ${c.name.padEnd(12)} ${c.detail}`);
  for (const c of verdict.notChecked) io.out(`  --    ${c.name.padEnd(12)} Not checked: ${c.detail}`);
  for (const w of verdict.warnings) io.out(`Warning: ${w}`);
  io.out(`\n${verdictLine(task.id, verdict)}`);
}

/** How a check ended, as the CLI prints it. */
const CHECK_WORDS: Record<CheckResult, string> = { passed: "passed", failed: "failed", stopped: "stopped (its workroom stopped while it ran)", not_run: "not run" };

export function printWorkroom(io: Pick<Io, "out">, w: WorkroomPart, taskId: string) {
  io.out(`Workroom\n  ${w.record}\n  ${w.reported}`);
  if (w.files) io.out(`  Files: ${w.files.entries} ${w.files.entries === 1 ? "entry" : "entries"}, ${sizeText(w.files.size)}, sha256 ${w.files.sha256}. Save them with ${CLI} report ${taskId} --files <file.tar>.`);
  else if (!w.filesNote) io.out("  Files: none delivered.");
  if (w.filesNote) io.out(`  ${w.filesNote}`);
  if (w.checks) {
    io.out(`\nAcceptance checks\n  ${w.checks.evidence}`);
    for (const r of w.checks.results) io.out(`  ${String(r.position).padStart(2)}  ${CHECK_WORDS[r.result]}`);
    if (w.checks.note) io.out(`  ${w.checks.note}`);
  }
  io.out("");
}

export function printRunner(io: Pick<Io, "out">, r: RunnerPart, taskId: string) {
  io.out(`Test machine\n  ${r.trust}`);
  if (r.wallet) io.out(`  Test wallet: ${r.wallet}`);
  io.out(`  Browser steps: ${r.steps}`);
  if (r.egress) {
    const reached = r.egress.hosts.map((h) => `${h.host}:${h.port} (${h.connections} ${h.connections === 1 ? "connection" : "connections"}, ${sizeText(h.bytesIn)} in, ${sizeText(h.bytesOut)} out)`);
    const refused = r.egress.refused.map((h) => `${h.host}:${h.port}, ${h.reason.replace(/_/g, " ")}, ${h.count} ${h.count === 1 ? "time" : "times"}`);
    io.out(`  Network: ${sizeText(r.egress.bytesIn)} in, ${sizeText(r.egress.bytesOut)} out${reached.length ? `\n    reached ${reached.join("\n    reached ")}` : ""}${refused.length ? `\n    refused ${refused.join("\n    refused ")}` : ""}`);
  } else io.out("  Network: the test machine reported none.");
  if (r.evidence) {
    io.out(`  Evidence: ${r.evidence.files.length} ${r.evidence.files.length === 1 ? "file" : "files"}, ${sizeText(r.evidence.size)}, sha256 ${r.evidence.sha256}. Save it with ${CLI} report ${taskId} --evidence <file.tar>.`);
    for (const f of r.evidence.files) io.out(`    ${f.kind.padEnd(10)} ${f.name}  ${sizeText(f.bytes)}  ${f.sha256}`);
  }
  if (r.evidenceNote) io.out(`  ${r.evidenceNote}`);
  if (r.dropped.screenshots || r.dropped.videos) io.out(`  Left out at a limit: ${r.dropped.screenshots} ${r.dropped.screenshots === 1 ? "screenshot" : "screenshots"}, ${r.dropped.videos} ${r.dropped.videos === 1 ? "video" : "videos"}.`);
  if (r.withheld) io.out(`  ${withheldNote(r.withheld)}`);
  io.out("");
}

/**
 * How the desk checked a run's report against its record before it took it, and what it left out of the team's text,
 * in full. All of it can carry the agent's words, so it is written as text with its controls written out.
 */
function printDeskCheck(io: Pick<Io, "out">, run: RunPart) {
  const block = (text: string, pad: string) => `${pad}${shown(text).replace(/\n/g, `\n${pad}`)}`;
  io.out(`The desk's own check of this report against its record\n${rows(deskCheckRows(run.check).map(([name, text]) => [name, shown(text)]))}\n`);
  if (run.withheld.length) {
    io.out(`${run.withheld.length === 1 ? "A finding the desk left out" : "Findings the desk left out"}, in full:`);
    run.withheld.forEach(({ finding, why, passage }, i) => {
      const pad = " ".repeat(5);
      const rests = restsOn(finding.requests);
      io.out([`  ${`${i + 1}.`.padEnd(3)}${shown(finding.title).replace(/\n/g, `\n${pad}`)}`, block(finding.text, pad), rests && `${pad}${rests}`, block(`Why it was left out: ${why}`, pad), passage && block(`Request ${passage.request} says: ${passage.text}`, pad)].filter(Boolean).join("\n"));
    });
    io.out("");
  }
  if (run.dropped?.length) io.out(`Notes from the desk:\n${run.dropped.map((note) => `  - ${shown(note).replace(/\n/g, "\n    ")}`).join("\n")}\n`);
  if (run.unrendered) io.out(`Text the report does not take, kept as the agent gave it:\n${block(run.unrendered, "  ")}\n`);
  if (run.edit) {
    const { said, changed } = editShown(run.edit);
    io.out(`Edited for reading:\n${block(said, "  ")}`);
    for (const { part, given, edited } of changed) io.out(`  ${part}\n${block(`As the agent gave it: ${given}`, "    ")}\n${block(`As edited: ${edited}`, "    ")}`);
    io.out("");
  }
}

/** "VERIFIED" only when every check ran and passed. A failure allowed by --allow-unattested is named, never counted as a pass. */
function verdictLine(taskId: string, { ok, checks, failures, notChecked }: ReportResult["verdict"]): string {
  if (!ok) return `NOT VERIFIED: ${failures.join(", ")} failed. Do not rely on this report as delivered.`;
  const names = (list: { name: string }[]) => list.map((c) => c.name).join(", ");
  const passed = checks.filter((c) => c.ok);
  const allowed = checks.filter((c) => !c.ok);
  if (allowed.length === 0 && notChecked.length === 0) return `VERIFIED: task ${taskId}'s report passed ${passed.length === 1 ? "its only check" : `all ${passed.length} checks`}, and nothing was left unchecked.`;
  return [
    `NOT FULLY CHECKED: task ${taskId}'s report passed ${names(passed) || "no check"}.`,
    allowed.length ? `${names(allowed)} failed and ${allowed.length === 1 ? "was" : "were"} allowed by --allow-unattested.` : "",
    notChecked.length ? `Not checked: ${names(notChecked)}.` : "",
    "Each line above says why.",
  ].filter(Boolean).join(" ");
}

/** Step one, what a job's reviewer rules on while its report is sealed, and how it checks against the chain. */
function printStepOne(io: Io, { delivery: d, verdict, task }: DeliveryResult) {
  if (d) {
    io.out(`Step one of task ${task.id}, what the reviewer rules on\n`);
    const due = d.delivered.deadline === null ? "" : `, ${d.outcome.onTime ? "by" : "after"} the deadline ${time(d.delivered.deadline)}`;
    const settled = d.outcome.settled.map((s) => `${paid(s)} in ${s.payments === 1 ? "1 payment" : `${s.payments} payments`}`).join("; ");
    const calls = d.outcome.paidCalls ? `${d.outcome.paidCalls.succeeded} of ${d.outcome.paidCalls.paid} answered with a success` : null;
    io.out(rows([["Delivered", `${time(d.delivered.at)}${due}`], ["Requests", `${d.counts.requests}, to ${d.counts.endpoints} ${d.counts.endpoints === 1 ? "endpoint" : "endpoints"} on ${d.counts.origins} ${d.counts.origins === 1 ? "site" : "sites"}`], ["Paid calls", calls], ["Settled", settled || "Nothing"], ["Stuck", `${d.counts.stuck} ${d.counts.stuck === 1 ? "place" : "places"}`], ["Report hash", d.report.hash]], ""));
    if (d.payments.length) {
      io.out("\nPayments the agent made:");
      for (const p of d.payments) io.out(`  ${p.status.padEnd(9)} ${paid(p).padStart(14)} to ${p.to}  ${p.mark ?? "no label"}${p.tx ? `  ${p.tx}` : ""}`);
    }
    if (d.parts) {
      io.out("\nThe hire's parts:");
      for (const p of d.parts) io.out(`  ${String(p.part).padStart(3)}  ${shown(p.title)}  ${p.state === "delivered" ? sectionSize({ ...p, heading: null, cut: false }) : "not delivered"}${p.stuck ? `, stuck in ${plural(p.stuck, "place")}` : ""}`);
      if (d.refund) io.out(`\nOn an acceptance, ${usdgText(BigInt(d.refund.amount))} USDG comes back to the client for ${partsNamed(d.refund.parts)}.`);
      const stuck = d.stuck ? [...d.stuck.points.map((p) => `  - ${shown(p.text)}${p.cut ? " …" : ""}`), ...(d.stuck.more ? [`  (${plural(d.stuck.more, "more stuck point")})`] : [])] : [];
      io.out(stuck.length ? `\nWhere the subagents got stuck, in their words:\n${stuck.join("\n")}` : "\nNo subagent listed a place it got stuck.");
    }
    if (d.outline) {
      // The headings and the stuck points are the agent's words: controls that would drive the terminal are written out.
      io.out(d.outline.length ? "\nOutline of the report, as the agent headed it:" : "\nOutline of the report: the body has no text.");
      for (const s of d.outline) io.out(`  ${s.more ? `(${plural(s.more, "more section")})` : s.heading === null ? "(before the first heading)" : `${shown(s.heading)}${s.cut ? " …" : ""}`}  ${sectionSize(s)}`);
      const stuck = d.stuck ? [...d.stuck.points.map((p) => `  - ${shown(p.text)}${p.cut ? " …" : ""}`), ...(d.stuck.more ? [`  (${plural(d.stuck.more, "more stuck point")})`] : [])] : [];
      io.out(stuck.length ? `\nWhere the agent got stuck, in its words:\n${stuck.join("\n")}` : "\nThe agent listed no place it got stuck.");
    }
    if (d.workroom) {
      const w = d.workroom;
      io.out(`\nWorkroom: ${w.commands} ${w.commands === 1 ? "command" : "commands"} in ${w.workrooms} ${w.workrooms === 1 ? "workroom" : "workrooms"}; files ${w.archive ? `delivered (salted hash ${w.archive})` : "none delivered"}.`);
      for (const c of w.checks) io.out(`  Check ${c.position}: ${CHECK_WORDS[c.result]}  command ${c.command}${c.output ? `  output ${c.output}` : ""}`);
    }
    io.out("");
  }
  io.out("Checks");
  for (const c of verdict.checks) io.out(`  ${c.ok ? "ok  " : "FAIL"}  ${c.name.padEnd(12)} ${c.detail}`);
  for (const c of verdict.notChecked) io.out(`  --    ${c.name.padEnd(12)} Not checked: ${c.detail}`);
  for (const w of verdict.warnings) io.out(`Warning: ${w}`);
}

async function report(argv: string[], ctx: Context): Promise<number> {
  const { io } = ctx;
  const { values, positionals } = parse(argv, { out: { type: "string" }, files: { type: "string" }, evidence: { type: "string" }, "allow-unattested": { type: "boolean" } });
  if (values.help || positionals.length !== 1) return help(io, "report", values.help ? EXIT.ok : EXIT.usage);
  const client = await clientFor(values, ctx, { needsWallet: false, prompt: false });
  const taskId = positionals[0]!;
  const result = await client.report(taskId, { allowUnattested: values["allow-unattested"] === true }).catch((error: unknown) => {
    if (error instanceof Sealed) return error;
    throw error;
  });
  // A job delivered in two steps: the report is held, and its parties read step one in its place.
  if (result instanceof Sealed) {
    const one = await client.delivery(taskId).catch((error: unknown) => {
      if (error instanceof ShippedError && (error.code === "no_wallet" || error instanceof DeskRefusal)) return null;
      throw error;
    });
    if (values.out && one?.raw) writeFileSync(values.out, one.raw);
    if (values.json) json(io, { sealed: { state: result.state, detail: result.message, stepOne: result.stepOne }, delivery: one && { verdict: one.verdict, delivery: one.delivery } });
    else {
      if (one) printStepOne(io, one);
      else io.out(`Step one is read with the client's or the reviewer's key: set SHIPPED_AGENTS_KEY and run ${CLI} report ${taskId} again.`);
      if (values.out && one?.raw) io.out(`\nSaved step one, byte for byte as served, to ${values.out}.`);
      io.out(`\n${result.state === "releasing" ? "RELEASING" : "SEALED"}: ${result.message}`);
    }
    return EXIT.waiting;
  }
  if (values.out) writeFileSync(values.out, result.raw);
  if (values.files) {
    if (!result.verdict.ok) throw new CheckFailed("report", `The report failed verification (${result.verdict.failures.join(", ")}), so the files it names were not saved.`);
    const got = await client.deliveredFiles(taskId, { allowUnattested: values["allow-unattested"] === true });
    writeFileSync(values.files, got.tar);
    io.err(`Saved the delivered files, ${got.entries} ${got.entries === 1 ? "entry" : "entries"} as one tar matching the report's sha256, to ${values.files}.`);
  }
  if (values.evidence) {
    if (!result.verdict.ok) throw new CheckFailed("report", `The report failed verification (${result.verdict.failures.join(", ")}), so the evidence it names was not saved.`);
    const got = await client.evidence(taskId, { allowUnattested: values["allow-unattested"] === true });
    writeFileSync(values.evidence, got.tar);
    io.err(`Saved the evidence, ${got.files} ${got.files === 1 ? "file" : "files"} as one tar matching the report's sha256 and each file's, to ${values.evidence}.`);
  }
  if (values.json) json(io, { verdict: result.verdict, report: result.report, envelope: result.envelope, task: result.task });
  else if (values.out) io.out(`Saved the report, byte for byte as served, to ${values.out}. Verdict: ${verdictLine(result.task.id, result.verdict).split(":")[0]}.`);
  else printReport(io, result);
  return result.verdict.ok ? EXIT.ok : EXIT.check;
}

// Only accepting depends on the report's checks. Reject takes --allow-unattested too, so on a development desk one
// command line works with either verb.
const RULE_FLAGS = {
  accept: { reason: { type: "string" }, force: { type: "boolean" }, "allow-unattested": { type: "boolean" } },
  reject: { reason: { type: "string" }, "allow-unattested": { type: "boolean" } },
} as const satisfies Record<string, ParseArgsConfig["options"]>;

async function rule(decision: "accept" | "reject", argv: string[], ctx: Context): Promise<number> {
  const { io } = ctx;
  const parsed = parse(argv, RULE_FLAGS[decision]);
  const values = parsed.values as Values;
  const [taskId, ...extra] = parsed.positionals;
  if (values.help || !taskId || extra.length) return help(io, decision, values.help ? EXIT.ok : EXIT.usage);
  const reason = str(values, "reason");
  if (decision === "reject" && !reason) throw new Usage("Pass --reason: the agent and the record see why the work was rejected.");
  const client = await clientFor(values, ctx, { needsWallet: true });
  const accepting = () =>
    client.accept(taskId, reason ?? "", { allowUnattested: values["allow-unattested"] === true, force: values.force === true }).catch(async (error: unknown) => {
      if (error instanceof CheckFailed && ["evidence", "parts", "refund"].includes(error.check)) throw new CheckFailed(error.check, error.message.replace("call accept again with force: true in its options", "run accept again with --force"));
      if (!(error instanceof CheckFailed) || error.check !== "report") throw error;
      // A job delivered in two steps is ruled on step one, which `report` prints while the report is sealed.
      const what = error.message.startsWith("Step one") ? "Step one" : "The report";
      const failed = /\(([^)]+)\)/.exec(error.message)?.[1] ?? "a check";
      if (failed === "enclave" && (await client.config()).runtime === "dev") throw new CheckFailed("report", `${what} failed verification (enclave): the desk runs in development mode, so nothing proves where the report was made. Nothing was sent. Read it with ${CLI} report ${taskId} --allow-unattested; to accept it anyway, run accept again with --allow-unattested.`);
      throw new CheckFailed("report", `${what} failed verification (${failed}). Nothing was sent. Read it with ${CLI} report ${taskId}; to accept it anyway, run accept again with --force.`);
    });
  const result = decision === "accept" ? await accepting() : await client.reject(taskId, reason!);
  if (values.json) json(io, result);
  else if (!result.tx) io.out(`Job ${result.jobId} was already ruled on (${result.state}). Nothing was sent.`);
  else {
    io.out(`${decision === "accept" ? "Accepted" : "Rejected"} job ${result.jobId}: ${result.tx}`);
    const task = await client.task(taskId);
    if (task.delivery) io.out(decision === "accept" ? `The desk releases the report to you and the client once it sees the acceptance on chain, usually within a minute. Read it with ${CLI} report ${taskId}.` : "The report stays sealed; the client keeps step one.");
  }
  return EXIT.ok;
}

const REVISION_STATES: Record<string, string> = { asked: "Waiting for the agent", working: "The agent is working on it", delivered: "Delivered again" };

function printRevisions(io: Io, taskId: string, view: RevisionsView) {
  const now = Math.floor(Date.now() / 1000);
  const left = view.max - view.asked;
  io.out(`Revisions of task ${taskId}: ${view.asked} of ${view.max} asked${left > 0 && now <= view.until ? `; notes taken until ${time(view.until)}` : ""}.`);
  for (const r of view.revisions) {
    const what = r.state === "lapsed" ? `Ended without a new delivery: ${r.why}` : `${REVISION_STATES[r.state]}${r.deliveredAt ? ` ${time(r.deliveredAt)}` : ""}${r.evidenceTx ? `, evidence ${r.evidenceTx}` : ""}`;
    io.out(`\n  ${String(r.n).padEnd(3)}${r.by.padEnd(10)}${time(r.askedAt)}\n     ${shown(what)}\n     ${shown(r.note).replace(/\n/g, "\n     ")}`);
  }
}

async function revise(argv: string[], ctx: Context): Promise<number> {
  const { io } = ctx;
  const { values, positionals } = parse(argv, { file: { type: "string" }, list: { type: "boolean" }, part: { type: "string" } });
  const [taskId, ...words] = positionals;
  if (values.help || !taskId) return help(io, "revise", values.help ? EXIT.ok : EXIT.usage);
  const part = values.part === undefined ? undefined : Number(values.part);
  if (part !== undefined && (!Number.isInteger(part) || part < 1)) throw new Usage("--part is the part's number, 1 for the first.");
  if (values.list) {
    if (words.length || values.file) throw new Usage("--list takes the task id alone.");
    const client = await clientFor(values, ctx, { needsWallet: false, prompt: false });
    const view = await client.revisions(taskId);
    if (values.json) json(io, view);
    else printRevisions(io, taskId, view);
    return EXIT.ok;
  }
  const note = (await readText(io, words, str(values, "file"), "note")).trim();
  const client = await clientFor(values, ctx, { needsWallet: true });
  const view = await client.revise(taskId, note, part === undefined ? {} : { part });
  if (values.json) json(io, view);
  else {
    const n = view.revisions.at(-1)!.n;
    io.out(`Asked for revision ${n} of task ${taskId}. The agent works on it before the deadline and delivers again; step one stays as it is until the new one is on the job, and the reviewer can accept it meanwhile.`);
    io.out(`See what came of it: ${CLI} revise ${taskId} --list`);
  }
  return EXIT.ok;
}

async function modelKeyCommand(argv: string[], ctx: Context): Promise<number> {
  const { io } = ctx;
  const { values, positionals } = parse(argv, { seat: { type: "string" }, task: { type: "string" }, "key-env": { type: "string" }, "key-file": { type: "string" } });
  const [action, ...rest] = positionals;
  if (values.help || (action !== "replace" && action !== "remove")) return help(io, "model-key", values.help ? EXIT.ok : EXIT.usage);
  if (rest.length) throw new Usage(`model-key ${action} takes flags only; ${rest[0]} is not one.`);
  if ((values.seat === undefined) === (values.task === undefined)) throw new Usage("Name the hire with --seat <agentId> or --task <taskId>.");
  if (values.seat !== undefined && !/^\d{1,20}$/.test(values.seat)) throw new Usage("--seat is a seat's agent id, a number such as 26705.");
  const hire = values.seat !== undefined ? { seat: values.seat } : { task: values.task! };
  const key = keyFrom(io, values["key-env"], values["key-file"], "--key-env and --key-file");
  if (action === "replace" && key === undefined) throw new Usage("Pass the new key with --key-env <NAME> or --key-file <path>.");
  if (action === "remove" && key !== undefined) throw new Usage("model-key remove takes no key.");
  const client = await clientFor(values, ctx, { needsWallet: true });
  if (action === "replace") {
    const answer = await client.modelKey.replace(hire, key!);
    if (values.json) json(io, answer);
    else io.out(`The new key is stored and Anthropic accepted it. The agent uses it from its next model call.`);
    return EXIT.ok;
  }
  const answer = await client.modelKey.remove(hire);
  if (values.json) json(io, answer);
  else io.out(answer.detail);
  return EXIT.ok;
}

async function readText(io: Io, positional: string[], file: string | undefined, what: string): Promise<string> {
  if (file) return readFileSync(file === "-" ? 0 : file, "utf8");
  const text = positional.join(" ");
  if (text === "-") return io.stdin();
  if (!text) throw new Usage(`Give the ${what}, --file <path>, or - to read it from standard input.`);
  return text;
}

async function bundleOf(dir: string) {
  const { readDir, toBundle, checkSkill } = await import("../skills/check.ts");
  const entries = readDir(dir);
  const checked = checkSkill(entries);
  if (!checked.ok) throw new CheckFailed("skill", `The skill in ${dir} does not pass its check: ${checked.problems.map((p) => `${p.path}: ${p.message.replace(/\.$/, "")}`).join("; ")}. Run ${CLI} skills check ${dir}.`);
  return { bundle: toBundle(entries), manifest: checked.manifest };
}

async function seat(argv: string[], ctx: Context): Promise<number> {
  const { io } = ctx;
  const [action, ...rest] = argv;
  const { values, positionals } = parse(rest, { file: { type: "string" }, limit: { type: "string" }, before: { type: "string" }, out: { type: "string" }, export: { type: "boolean" }, "model-cap": { type: "string" }, "spend-cap": { type: "string" }, "all-seats-cap": { type: "string" } });
  if (!action || action === "--help" || action === "-h") return help(io, "seat", action ? EXIT.ok : EXIT.usage);
  if (values.help) return help(io, "seat");
  const [agentId, ...more] = positionals;
  if (!agentId) throw new Usage(`seat ${action} needs the seat's agent id.`);
  const publicRead = action === "skills" && (more[0] ?? "list") === "list";
  const client = await clientFor(values, ctx, { needsWallet: !publicRead });
  const page = { ...(values.limit ? { limit: Number(values.limit) } : {}), ...(values.before ? { before: values.before } : {}) };
  const show = (value: unknown) => json(io, value);
  switch (action) {
    case "status":
      show(await client.seat.status(agentId));
      return EXIT.ok;
    case "message": {
      const sent = await client.seat.message(agentId, await readText(io, more, values.file, "message"));
      if (values.json) show(sent);
      else io.out(`Sent. Task ${sent.taskId}.${sent.warnings?.length ? `\n${sent.warnings.map((w) => `Warning: ${w}`).join("\n")}` : ""}\nRead what came of it: ${CLI} seat results ${agentId}`);
      return EXIT.ok;
    }
    case "results": {
      const answer = more[0] ? await client.seat.result(agentId, more[0]) : await client.seat.results(agentId, page);
      show(answer);
      return EXIT.ok;
    }
    case "contacts": {
      const [sub = "list", ...addresses] = more;
      if (sub === "list") show(await client.seat.contacts.list(agentId));
      else if (sub === "add" && addresses.length) show(await client.seat.contacts.allow(agentId, addresses));
      else throw new Usage("seat contacts <agentId> list | add <email>...");
      return EXIT.ok;
    }
    case "schedules":
      show(await client.seat.schedules.list(agentId));
      return EXIT.ok;
    case "usage":
      show(await client.seat.usage(agentId));
      return EXIT.ok;
    case "notes": {
      const text = values.export ? await client.seat.notes.export(agentId) : more[0] ? await client.seat.notes.read(agentId, more[0]) : null;
      if (text === null) {
        const { notes } = await client.seat.notes.list(agentId);
        if (values.json) show(notes);
        else io.out(notes.length ? notes.map((n) => (n.unreadable ? `${n.name}  cannot be opened: remove it in the seat console, and the agent can write it again` : `${n.name}  ${n.bytes} bytes`)).join("\n") : "The seat has no notes yet.");
        return EXIT.ok;
      }
      if (values.out) {
        writeFileSync(values.out, text);
        io.err(`Saved to ${values.out}.`);
      } else io.out(text);
      return EXIT.ok;
    }
    case "skills": {
      const [sub = "list", arg] = more;
      if (sub === "list") show(await client.seat.skills.list(agentId));
      else if (sub === "install" && arg) show(await client.seat.skills.install(agentId, (await bundleOf(arg)).bundle));
      else if (sub === "add" && arg) show(await client.seat.skills.select(agentId, arg));
      else if (sub === "remove" && arg) show(await client.seat.skills.remove(agentId, arg));
      else throw new Usage("seat skills <agentId> list | install <dir> | add <catalog id> | remove <name>");
      return EXIT.ok;
    }
    case "secrets": {
      const [sub = "list", skill, name] = more;
      if (sub === "list") show(await client.seat.secrets.list(agentId));
      else if (sub === "set" && skill && name) {
        const value = values.file ? readFileSync(values.file === "-" ? 0 : values.file, "utf8").replace(/\r?\n$/, "") : io.interactive ? await io.secret(`Value for ${name} (not shown): `) : (await io.stdin()).replace(/\r?\n$/, "");
        if (!value) throw new Usage("The secret is empty. Type it at the prompt, or pipe it in.");
        const stored = await client.seat.secrets.put(agentId, skill, name, value);
        if (values.json) show(stored);
        else io.out(`Stored ${name} for ${skill} on seat ${agentId}. The value is not shown again.`);
      } else if (sub === "delete" && skill && name) show(await client.seat.secrets.delete(agentId, skill, name));
      else throw new Usage("seat secrets <agentId> list | set <skill> <NAME> | delete <skill> <NAME>");
      return EXIT.ok;
    }
    case "lower-caps": {
      const caps = { model: values["model-cap"], spend: values["spend-cap"], allSeats: values["all-seats-cap"] };
      if (Object.values(caps).every((v) => v === undefined)) throw new Usage("seat lower-caps <agentId> needs --model-cap, --spend-cap or --all-seats-cap, in USDG.");
      show(await client.seat.lowerCaps(agentId, Object.fromEntries(Object.entries(caps).filter(([, v]) => v !== undefined))));
      return EXIT.ok;
    }
    case "cancel-renewal":
      show(await client.seat.cancelRenewal(agentId));
      return EXIT.ok;
    case "trading":
      show(await client.seat.trading(agentId));
      return EXIT.ok;
    case "stop-trading":
      show(await client.seat.stopTrading(agentId));
      return EXIT.ok;
    case "resume-trading":
      show(await client.seat.resumeTrading(agentId));
      return EXIT.ok;
    case "delete-data":
      show(await client.seat.deleteData(agentId));
      return EXIT.ok;
    default:
      throw new Usage(`There is no seat command ${action}.`);
  }
}

async function catalog(argv: string[], ctx: Context): Promise<number> {
  const { io } = ctx;
  const [action, ...rest] = argv;
  const { values, positionals } = parse(rest, { id: { type: "string" }, name: { type: "string" }, description: { type: "string" }, site: { type: "string" } });
  if (!action || action === "--help" || action === "-h" || values.help) return help(io, "catalog", action ? EXIT.ok : EXIT.usage);
  const show = (value: unknown) => json(io, value);
  if (action === "list") {
    const client = await clientFor(values, ctx, { needsWallet: false, prompt: false });
    const { products } = await client.catalog.list();
    if (values.json) show(products);
    else io.out(products.length ? (products as { id: string; name: string; site: string; skill: { version: string } }[]).map((p) => `${p.id.padEnd(24)} ${p.name}  ${p.site}  skill ${p.skill.version}`).join("\n") : "The catalog is empty.");
    return EXIT.ok;
  }
  if (action === "show" && positionals[0]) {
    show(await (await clientFor(values, ctx, { needsWallet: false, prompt: false })).catalog.get(positionals[0]));
    return EXIT.ok;
  }
  if (action === "submission" && positionals[0]) {
    show(await (await clientFor(values, ctx, { needsWallet: false, prompt: false })).catalog.submission(positionals[0]));
    return EXIT.ok;
  }
  if (action === "submit" && positionals[0]) {
    const client = await clientFor(values, ctx, { needsWallet: true });
    const owner = await client.address();
    const { bundle, manifest } = await bundleOf(positionals[0]);
    const product = {
      id: await need(io, values.id, "--id", "Product id, lowercase with dashes: ", (a) => a),
      name: await need(io, values.name, "--name", "Product name: ", (a) => a),
      description: await need(io, values.description, "--description", "One line on what it does: ", (a) => a),
      site: await need(io, values.site, "--site", "Its website, https: ", (a) => a),
      owner,
      // The desk takes only the skill's own payees, so they come from its shipped.json.
      payees: manifest?.payees ?? [],
    };
    const submitted = await client.catalog.submit(product, bundle);
    if (values.json) show(submitted);
    else io.out(`Submitted ${product.id} for review.\n${rows(Object.entries(submitted as Record<string, string | number | null>).map(([k, v]) => [k, v]), "")}`);
    return EXIT.ok;
  }
  if (action === "withdraw" && positionals[0]) {
    show(await (await clientFor(values, ctx, { needsWallet: true })).catalog.withdraw(positionals[0]));
    return EXIT.ok;
  }
  if (action === "sign-payee" && positionals[0]) {
    const client = await clientFor(values, ctx, { needsWallet: true });
    const { owner } = (await client.catalog.get(positionals[0])) as { owner: string };
    show(await client.catalog.signPayee(positionals[0], owner));
    return EXIT.ok;
  }
  if (action === "release-payee" && positionals[0]) {
    show(await (await clientFor(values, ctx, { needsWallet: true })).catalog.releasePayee(positionals[0]));
    return EXIT.ok;
  }
  const known = ["show", "submission", "submit", "withdraw", "sign-payee", "release-payee"];
  throw new Usage(known.includes(action) ? `catalog ${action} needs its argument; see ${CLI} catalog --help.` : `There is no catalog command ${action}; see ${CLI} catalog --help.`);
}

async function agents(argv: string[], ctx: Context): Promise<number> {
  const { io } = ctx;
  const { values, positionals } = parse(argv, { available: { type: "string" } });
  if (values.help || positionals.length > 1) return help(io, "agents", values.help ? EXIT.ok : EXIT.usage);
  const role = values.available;
  if (role !== undefined && (positionals.length || !["job", "run", "seat", "specialist"].includes(role))) {
    throw new Usage("Use agents --available job, run, seat or specialist without an agent ID.");
  }
  const client = await clientFor(values, ctx, { needsWallet: false, prompt: false });
  if (role) {
    const { agents } = await client.roster();
    const available = agents.filter((a) => a.free && (role === "specialist"
      ? a.takes.includes("run") && a.specialistFree !== false
      : a.takes.some((product) => product === role)));
    if (values.json) json(io, available);
    else if (!available.length) io.out("No matching agents are available.");
    else for (const agent of available) io.out(`${shown(agent.agentId)}  ${shown(agent.name)}`);
    return EXIT.ok;
  }
  if (positionals[0]) {
    const record = await client.agent(positionals[0]);
    if (values.json) json(io, record);
    else printAgent(io, record);
    return EXIT.ok;
  }
  const all = await client.agents();
  if (values.json) json(io, all);
  else if (all.length === 0) io.out("The desk lists no agents yet.");
  else for (const record of all) printAgent(io, record, true);
  return EXIT.ok;
}

/** The parts of an agent's public record (`/agents/<id>/data.json`) the CLI prints. */
interface AgentRecord {
  agentId: string;
  runBy?: { name: string | null; provider: string | null };
  service?: { kind: string; status: string } | null;
  identity?: { wallet: string | null };
  runtime?: { state: string };
  hirers?: unknown[];
  payments?: { total: number } | null;
}

const KINDS: Record<string, string> = { pool: "jobs and runs", seat: "monthly seat" };
const count = (n: number, one: string) => `${n} ${one}${n === 1 ? "" : "s"}`;

function printAgent(io: Io, record: Record<string, unknown>, brief = false) {
  const r = record as unknown as AgentRecord;
  const kind = r.service ? (KINDS[r.service.kind] ?? r.service.kind) : null;
  const hirers = r.hirers?.length ?? 0;
  if (brief) return io.out([`Agent ${r.agentId}`, kind, r.service?.status, `runtime ${r.runtime?.state ?? "unknown"}`, count(hirers, "hirer"), r.payments ? count(r.payments.total, "payment") : null].filter(Boolean).join("  "));
  const provider = r.runBy?.provider ? (r.runBy.name ? `${r.runBy.name}, ${r.runBy.provider}` : r.runBy.provider) : "None on record";
  io.out(rows([["Agent", r.agentId], ["Wallet", r.identity?.wallet ?? "None set"], ["Kind", kind], ["Status", r.service?.status], ["Provider", provider], ["Runtime", r.runtime?.state], ["Hirers", hirers], ["Payments", r.payments?.total]], ""));
  io.out(`\nCheck it from public data: ${CLI} verify agent ${r.agentId}`);
}

async function withdraw(argv: string[], ctx: Context): Promise<number> {
  const { io } = ctx;
  const { values, positionals } = parse(argv, {});
  if (values.help || positionals.length) return help(io, "withdraw", values.help ? EXIT.ok : EXIT.usage);
  const client = await clientFor(values, ctx, { needsWallet: true });
  const result = await client.withdraw();
  const me = await client.address();
  if (values.json) json(io, result);
  else if (!result.tx) io.out(`Shipped's registry holds no USDG for ${me}. Nothing was sent.`);
  else io.out(`Withdrew ${usdgText(result.amount)} USDG to ${me}: ${result.tx}`);
  return EXIT.ok;
}

/** Step one, or the report it became, in a file `report` saved with --out or printed with --json. */
function stepOneIn(file: string): string {
  let kept: { deliverable?: unknown; delivery?: { delivery?: unknown }; report?: { deliverable?: unknown } };
  try {
    kept = JSON.parse(readFileSync(file, "utf8"));
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    throw new Usage(`${file} is not JSON. Give the file that ${CLI} report <taskId> --out <file> saved.`);
  }
  return JSON.stringify(kept.deliverable ?? kept.delivery?.delivery ?? kept.report?.deliverable ?? kept);
}

/** What became of a refund order, in a sentence or two with the transaction. */
function collected({ amount, to, state, tx, instead }: RefundCollected): string {
  const usdg = `${usdgText(amount)} USDG`;
  if (state === "sent") return `${usdg} went to ${to}: ${tx}`;
  if (state === "paid") return `The ${usdg} was already paid to ${to}, in ${tx}. Nothing was sent.`;
  if (!tx) return `USDG shows this order's number spent, and the transaction that spent it was not found. Nothing was sent. The history of ${to} shows whether the ${usdg} arrived.`;
  const why = state === "cancelled" ? `The agent's wallet cancelled this order in ${tx}, so it can pay nothing.` : `This order's number was used in ${tx} without paying ${to}, so the order can pay nothing.`;
  const then = instead
    ? `The desk paid the ${usdg} to ${to} by a direct transfer instead, in ${instead}.`
    : `The job was accepted, so the desk pays the ${usdg} to ${to} by a direct transfer instead. If it has not arrived, give the desk's operator that transaction.`;
  return `${why} ${then} Nothing was sent.`;
}

/** Sends the order for a hire's failed parts: from step one as the desk serves it, or from a copy kept in a file. */
async function refund(argv: string[], ctx: Context): Promise<number> {
  const { io } = ctx;
  const { values, positionals } = parse(argv, { "step-one": { type: "string" } });
  if (values.help || positionals.length !== 1) return help(io, "refund", values.help ? EXIT.ok : EXIT.usage);
  const client = await clientFor(values, ctx, { needsWallet: true });
  const file = values["step-one"] as string | undefined;
  const result = await client.collectRefund(positionals[0]!, file === undefined ? {} : { stepOne: stepOneIn(file) });
  if (values.json) json(io, result);
  else io.out(collected(result));
  return EXIT.ok;
}

async function quote(argv: string[], ctx: Context): Promise<number> {
  const { io } = ctx;
  const { values, positionals } = parse(argv, {});
  if (values.help || positionals.length !== 1) return help(io, "quote", values.help ? EXIT.ok : EXIT.usage);
  const body = JSON.parse(positionals[0] === "-" ? await io.stdin() : readFileSync(positionals[0]!, "utf8")) as QuoteInput;
  const client = await clientFor(values, ctx, { needsWallet: false, prompt: false });
  json(io, await client.quote(body));
  return EXIT.ok;
}

const day = (unix: number) => new Date(unix * 1000).toISOString().slice(0, 10);
const PRODUCT_NAME = { job: "job", run: "run", seat: "seat month" } as const;

async function listHires(argv: string[], ctx: Context): Promise<number> {
  const { io } = ctx;
  const { values, positionals } = parse(argv, { before: { type: "string" } });
  if (values.help || positionals.length) return help(io, "list", values.help ? EXIT.ok : EXIT.usage);
  const client = await clientFor(values, ctx, { needsWallet: true });
  const found = await client.hires(values.before ? { before: values.before } : {});
  if (values.json) {
    json(io, found);
    return EXIT.ok;
  }
  if (!found.hires.length && !found.seats.length) {
    io.out(values.before ? "No more hires." : `${found.wallet} holds no hires on this desk.`);
    return EXIT.ok;
  }
  for (const seat of found.seats) io.out(`seat ${seat.agentId}  ${seat.state}  opened ${day(seat.openedAt)}, paid to ${day(seat.endsAt)}  ${seat.links.page}`);
  if (found.seats.length && found.hires.length) io.out("");
  for (const hire of found.hires) io.out(`${day(hire.createdAt)}  ${PRODUCT_NAME[hire.product]}  ${hire.state}  ${hire.title}  task ${hire.taskId}`);
  if (found.next) io.out(`\nMore: ${CLI} list --before ${found.next}`);
  return EXIT.ok;
}

const EXAMPLE_KEY = "export SHIPPED_AGENTS_KEY=0x...   # or --keystore ~/.foundry/keystores/client";

const COMMANDS: Record<string, Command> = {
  "hire job": {
    summary: "Hire an agent for a job paid through Shipped.",
    usage: `Usage: ${CLI} hire job --title <text> --brief <text> --amount <USDG> --deadline <when> --reviewer <0x..|council> [--skill <name>]... [--agent <id>]
         [--parts <n> | --parts-file <path>] [--subagents] [--workroom [--input <path>]... [--check <command>]... [--check-seconds <n>]
         [--test-machine] [--site <host>]... [--host <host>]... [--browser] [--secret <NAME>[=@<path>]]...]

Quotes the job, checks the quote, shows what will be signed and paid, signs the engagement, waits for the agent to
open the Shipped job, checks the job on chain against the terms and funds its price. The quote says whether the hire
carries a bond: a hire may carry none. The agent then posts it, where there is one, and starts, usually within a
minute, or gives the job up and your payment is credited back. Your payment stays locked until the reviewer accepts
the work. If the work is rejected, your payment comes back to you, with the bond where there is one; if nobody rules in
time, your payment comes back. Shipped's registry holds what comes back to you; send it to your wallet with
${CLI} withdraw. Missing flags are asked for in a terminal.

  --title <text>        3 to 96 characters.
  --brief <text>        What will be delivered and how anyone can tell, 20 to 1,500 characters.
  --amount <USDG>       The price in USDG: from hire.min where /v1/config publishes it, else from prices.jobMin, up to
                        prices.jobMax.
  --deadline <when>     3d, 48h, a date such as 2026-12-03, or unix seconds. One hour to 14 days ahead.
  --reviewer <who>      A second wallet of yours, which judges the work, or council for Shipped's council where the
                        desk offers it (its fee comes out of the price). Never this wallet: a rejection refunds it.
  --visibility <who>    parties, the default: you and your reviewer read the title, brief and report, which the
                        desk holds. public: anyone with the link reads them.
  --payee <0x..>        An address your own products are paid at; the agent's payments to it are labelled
                        Commissioned. Repeat for more.
  --skill <name>        A catalog skill the job loads, at the version listed when you ask for the quote. Repeat for
                        more, up to 20. Skills that need a secret come with a seat only.
  --workroom            The agent works in a shell with no network, on the desk, and delivers the files it leaves
                        in /work/out. On a desk whose /v1/config shows runner, the workroom runs on Shipped's test
                        machine, outside the attested enclave, with network to the public code hosts. The hire is
                        private to you and your reviewer.
  --input <path>        A file for the workroom, which the agent reads in /in under the file's name. Repeat for
                        more, up to 20 and 255 MiB in all. Sent once you sign, before the job is accepted.
  --check <command>     An acceptance check, run once the agent delivers, from /work in a fresh workroom with the
                        delivered files in /work/out and yours in /in. It passes when it exits 0 in time. The checks
                        share /work, so name paths in full. Repeat for more, up to 5. The results are evidence for
                        your reviewer, whose ruling decides the payment.
  --check-seconds <n>   How long each check may run, 1 to 600 seconds. 300 by default.
  --test-machine        Run the workroom on Shipped's test machine, outside the attested enclave, with network to
                        the public code hosts, such as github.com and registry.npmjs.org. Only where /v1/config shows
                        runner, where every workroom runs there without it. --site, --host, --browser and --secret
                        ask for it too.
  --site <host>         A site of yours the agent opens as pages and tests, such as app.example.com. It must serve
                        https://<host>/.well-known/shipped-agents.txt with your wallet's address on a line of its own,
                        when you ask for the quote and when the work starts. Repeat for more, up to 5.
  --host <host>         A host under one of your sites that the pages or commands need, such as api.app.example.com
                        under app.example.com. Never opened as a page. Repeat for more, up to 20.
  --browser             Give the agent a browser on your sites, at desktop and phone sizes. Needs --site.
  --secret <NAME>       A test credential the commands see as the environment variable NAME, read here from that
                        variable. --secret NAME=@<path> reads it from a file instead. A value on the command line is
                        refused, since other processes can read it. Sent sealed once you sign. Repeat for more, up to
                        10. Give only credentials worth nothing outside the test.
  --parts <n>           Split the hire into n parts of equal shares, each worked from the brief. You still sign and
                        fund once. Each part pays at least the desk's job minimum (see /v1/config). Only where the
                        desk publishes hire in /v1/config, and at most its partsPerAgent, or hire.subagents.parts
                        with --subagents.
  --parts-file <path>   The same with parts of your own: a JSON list of { "amount", "title", "brief" }, the shares
                        adding up to --amount, title and brief optional.
  --subagents           Work the parts at the same time, each by a subagent of its own under the hire's one agent.
                        Only where /v1/config shows hire.subagents, which says how many parts a hire may have and how
                        many the desk works at once. The report carries the agent's signed list of them.
  --model-key-env <NAME>
                        Run the hire on your own Anthropic API key, read from the environment variable NAME.
                        Anthropic bills the model use to your account. Only where the desk's config shows
                        modelKeys: true. Anthropic API keys only: a Claude subscription's sign-in is refused.
  --model-key-file <path>
                        The same, with the key read from a file that holds it alone.
  --notify-email <address>
                        Get one email at this address when the hire is done, after you confirm it with the link
                        sent there once the job is funded. Only where the desk's config shows notices: true.
  --agent <id>          The agent you choose, from GET /v1/agents; the desk picks one without it.
  --resume <quoteId>    Continue a hire that stopped. Nothing is signed or funded twice. Pass --input and --secret
                        again for each file and test secret the hire brings.
  --wait                Follow the task until it is delivered or ends.

Example:
  ${EXAMPLE_KEY}
  ${CLI} hire job --title "Weekly gas report" --brief "A one-page report on median gas on Robinhood Chain for the past week, at a public link." --amount <USDG> --deadline 3d --reviewer <your second wallet>`,
    run: (argv, ctx) => hire("job", argv, ctx),
  },
  "hire run": {
    summary: "Hire an agent for a one-off task or a report on your product.",
    usage: `Usage: ${CLI} hire run --docs <https url> --brief <text> [--minutes <limit>] [--max <ceiling>] [--agent <id>]
       [--workroom [--input <path>]... [--test-machine] [--site <host>]... [--host <host>]... [--browser]
       [--secret <NAME>[=@<path>]]...]
       ${CLI} hire run --mode task --minutes <limit> --brief <text> [--skill <id>]... [--api-budget <USDG>] [--max <ceiling>]
       [--agent <lead>] [--specialist <id> --specialist-fee <USDG> --specialist-brief <text>]

Give a one-off task a time limit, or commission a report from your product's public docs. The client checks
the quote and shows the terms before signing and paying over x402 into the desk's till. A failed run returns
the full payment.

  --mode task           One-off work on a desk with runMeter.tasks enabled. Requires --minutes. Omit --docs.
  --skill <id>          Catalog skill the task may use. Repeat to select more, up to 20.
  --api-budget <USDG>   Limit API calls through selected skills. Defaults to zero. Included in the minute price
                        unless you approve a specialist. Only USDG on the desk's chain. No direct transfers.
  --specialist <id>     Let the lead use one other agent once, only for the brief you approve. Requires
                        runMeter.specialists and a task without a workroom. The desk can pick the lead.
  --specialist-fee <USDG>
                        Prepay this fee and the API budget in addition to the time limit. Unused API funds
                        come back to you, as does the fee if the lead skips the specialist.
  --specialist-brief <text>
                        The exact instructions for the specialist, 20 to 1,500 characters.
  --minutes <limit>     Where runMeter is offered, prepay this many minutes and get unused minutes back on delivery.
                        Not with a workroom on the test machine, where a run is fixed-price for now.
  --docs <url>          Your product's public docs. The agent starts there and nowhere else.
  --brief <text>        What to deliver or what to try, 20 to 1,500 characters.
  --max <ceiling>       The most you allow it to cost, in USDG. Needed with --yes or without a terminal; in a
                        terminal you confirm the quoted price instead.
  --visibility <who>    parties, the default: you read the docs address, brief and report, which the desk holds.
                        public: anyone with the link reads them.
  --payee <0x..>        An address your product is paid at; the agent's payments to it are labelled
                        Commissioned. Repeat for more.
  --workroom            The agent works in a shell with no network, on the desk, and delivers the files it leaves
                        in /work/out. On a desk whose /v1/config shows runner, the workroom runs on Shipped's test
                        machine, outside the attested enclave, with network to the public code hosts. The run is
                        private to you.
  --input <path>        A file for the workroom, which the agent reads in /in under the file's name. Repeat for
                        more, up to 20 and 255 MiB in all. Sent once you sign, before you pay.
  --test-machine        Run the workroom on Shipped's test machine, outside the attested enclave, with network to
                        the public code hosts, such as github.com and registry.npmjs.org. Only where /v1/config shows
                        runner, where every workroom runs there without it. --site, --host, --browser and --secret
                        ask for it too. A run on it is fixed-price for now: leave out --minutes and --mode task.
  --site <host>         A site of yours the agent opens as pages and tests, such as app.example.com. It must serve
                        https://<host>/.well-known/shipped-agents.txt with your wallet's address on a line of its own,
                        when you ask for the quote and when the work starts. Repeat for more, up to 5.
  --host <host>         A host under one of your sites that the pages or commands need, such as api.app.example.com
                        under app.example.com. Never opened as a page. Repeat for more, up to 20.
  --browser             Give the agent a browser on your sites, at desktop and phone sizes. Needs --site.
  --secret <NAME>       A test credential the commands see as the environment variable NAME, read here from that
                        variable. --secret NAME=@<path> reads it from a file instead. A value on the command line is
                        refused, since other processes can read it. Sent sealed once you sign. Repeat for more, up to
                        10. Give only credentials worth nothing outside the test.
  --model-key-env <NAME>
                        Run the hire on your own Anthropic API key, read from the environment variable NAME.
                        Anthropic bills the model use to your account. Only where the desk's config shows
                        modelKeys: true. Anthropic API keys only: a Claude subscription's sign-in is refused.
  --model-key-file <path>
                        The same, with the key read from a file that holds it alone.
  --notify-email <address>
                        Get one email at this address when the run is done, after you confirm it with the link
                        sent there once the run is paid. Only where the desk's config shows notices: true.
  --agent <id>          The agent you choose, from GET /v1/agents; the desk picks one without it.
  --resume <quoteId>    Continue a hire that stopped. Nothing is paid twice. Pass --input and --secret again for
                        each file and test secret the hire brings.
  --wait                Follow the task until the report is delivered.

Example:
  ${CLI} hire run --docs https://docs.example.com --brief "Follow the quickstart, make a first paid call, and note every place a new customer would get stuck." --max <ceiling>`,
    run: (argv, ctx) => hire("run", argv, ctx),
  },
  "hire seat": {
    summary: "Take a monthly seat: an agent that works only for you for 30 days.",
    usage: `Usage: ${CLI} hire seat --brief <text> [--max <ceiling>] [--skill <name>]... [--renew <agentId>] [--agent <id>] [--seats <n>] [--model-cap <usdg>] [--spend-cap <usdg>] [--all-seats-cap <usdg>] [--trade <file>]

Quotes a seat, checks it, shows what will be signed and paid, signs, and pays the month in advance over x402 into
the desk's till. The till releases the month's fee to the desk in steps as the month passes; if the seat ends early,
the unused part comes back to you. Then run the seat with ${CLI} seat.

  --brief <text>        What the seat works on, 20 to 1,500 characters.
  --max <ceiling>       The most you allow it to cost, in USDG; a renewal can include usage. Needed with --yes or
                        without a terminal; in a terminal you confirm the quoted price instead.
  --skill <name>        A catalog skill to load. Repeat for more, up to 20.
  --renew <agentId>     Renew a seat you hold.
  --seats <n>           Take n new seats in one bundle, up to 100 where the desk has them free: one signature and one
                        payment for all of them. Every seat is taken or none is. Needs --max, the most for all of them.
  --model-cap <usdg>    The most the seat's model use may come to in a month, at most the desk's own cap. Usage is
                        billed on your next renewal, so this bounds that bill. The desk's cap without it.
  --spend-cap <usdg>    The same for what the agent spends from its wallet.
  --all-seats-cap <usdg>
                        The most every seat this wallet holds may use together, each over its current month. It is
                        the wallet's: it replaces the one you set before. A renewal keeps the seat's caps unless you
                        pass new ones. With --visibility public, anyone with the terms' hash reads the caps.
  --trade <file>        Attach the trade skill with a trading mandate, from a JSON file: account (your Hyperliquid
                        account), markets, maxPosition, maxTotal, maxLossDay and maxLossMonth in USDC, maxLeverage,
                        maxOrdersHour, and ends (a date such as 2027-01-10). The agent trades your own account within
                        it through a key the desk makes for the seat once it opens, which you approve on Hyperliquid.
                        The mandate is shown in words before you sign.
                        A seat that trades stays private to you.
  --visibility <who>    parties, the default: you read the brief and the seat's reports, which the desk holds.
                        public: anyone with the link reads them.
  --payee <0x..>        An address your own products are paid at; the agent's payments to it are labelled
                        Commissioned. Repeat for more.
  --model-key-env <NAME>
                        Run the seat on your own Anthropic API key, read from the environment variable NAME.
                        Anthropic bills the model use to your account, and
                        renewals bill none. A renewal without a key flag keeps the key the seat holds. Only where the desk's config shows
                        modelKeys: true. Anthropic API keys only: a Claude subscription's sign-in is refused.
  --model-key-file <path>
                        The same, with the key read from a file that holds it alone.
  --desk-key            With --renew: run the next month on the desk's key, which bills model use on your renewals.
  --agent <id>          The agent you choose, from GET /v1/agents; the desk picks one without it.
  --resume <quoteId>    Continue a purchase that stopped. Nothing is paid twice.
  --wait                Wait until the seat is active.

Example:
  ${CLI} hire seat --brief "Each week, find new x402 sellers on Base and keep notes on what each one charges." --max <ceiling>`,
    run: (argv, ctx) => hire("seat", argv, ctx),
  },
  status: {
    summary: "Show a task's state and what to do next.",
    usage: `Usage: ${CLI} status <taskId> [--wait] [--timeout <seconds>]

  --wait                Follow the task until it is delivered or ends. A desk that restarts meanwhile is waited out.
  --timeout <seconds>   Stop following after this long, with exit code 5.

Example:
  ${CLI} status 6f1c0b8e-4a2d-4d3e-9b1a-2c5d7e8f9a0b --wait`,
    run: status,
  },
  report: {
    summary: "Read a task's report and verify it.",
    usage: `Usage: ${CLI} report <taskId> [--out <file>] [--files <file.tar>] [--evidence <file.tar>] [--allow-unattested]

Fetches the report and checks it: against its public envelope, the job's evidence hash on chain, the engagement on
the Engagement Registry, the attestation, the transcript's hash chain and each payment it lists. A report only the
client and reviewer may read is fetched with the wallet's signature. A run's findings report also says how the desk
checked it against its record before taking it, and gives in full what it left out, before the checks. Exits 3 when
any check fails, unless the only failure is one --allow-unattested allows.

  --out <file>          Save the report exactly as served, so its hash can be checked again, and print one line
                        with the verdict in place of the report. While the report is sealed, save step one.
  --files <file.tar>    For a workroom hire: save the files the agent delivered, as the one tar the report names,
                        once its size and sha256 match the report's.
  --evidence <file.tar> For a hire on the test machine: save the browser's screenshots, videos and log, as the one
                        tar the report names, once its size, its sha256 and each file's match the report's.
  --allow-unattested    Let a report from a development runtime pass, with a warning.

Example:
  ${CLI} report 6f1c0b8e-4a2d-4d3e-9b1a-2c5d7e8f9a0b --out report.json`,
    run: report,
  },
  accept: {
    summary: "Accept a delivered job, as its reviewer wallet.",
    usage: `Usage: ${CLI} accept <taskId> [--reason <text>] [--force] [--allow-unattested]

Verifies the report first and refuses one that fails a check unless --force. Accepting releases the job's money to
the agent. Sends a transaction from the reviewer wallet, which needs a little ETH for gas.

  --reason <text>       Why, on the job's public record.
  --force               Accept a report that failed a check, or whose evidence could not be read from the chain.
  --allow-unattested    Accept a report from a development runtime, with a warning.

Example:
  ${CLI} accept 6f1c0b8e-4a2d-4d3e-9b1a-2c5d7e8f9a0b --reason "Five sellers, each with a source."`,
    run: (argv, ctx) => rule("accept", argv, ctx),
  },
  reject: {
    summary: "Reject a delivered job, as its reviewer wallet. The client is refunded.",
    usage: `Usage: ${CLI} reject <taskId> --reason <text> [--allow-unattested]

Reads the report's terms first, and sends nothing unless they match the report and this wallet is the job's reviewer.
The report's checks do not stop a rejection: a report that fails one can still be rejected, so reject takes no
--force. It takes --allow-unattested, as accept does, so on a development desk the same command works with either verb.
Rejecting credits the client on Shipped's registry with the price, and the agent's
bond where the job has one; the client withdraws it with ${CLI} withdraw. Sends a transaction from the reviewer wallet, which needs a
little ETH for gas. A job can be rejected only after its deadline.

  --reason <text>       Why, on the job's public record. The agent sees it too.
  --allow-unattested    Accepted as accept accepts it; a rejection goes ahead either way.

Example:
  ${CLI} reject 6f1c0b8e-4a2d-4d3e-9b1a-2c5d7e8f9a0b --reason "Two of the five sellers have no source."`,
    run: (argv, ctx) => rule("reject", argv, ctx),
  },
  revise: {
    summary: "Ask the agent to revise a delivered job, as its client or reviewer wallet.",
    usage: `Usage: ${CLI} revise <taskId> <note> | --file <path> | -
       ${CLI} revise <taskId> --list

Sends the agent a note on step one of a delivered job, signed by your wallet: the client's or the job's reviewer
wallet. The agent works on it before the deadline, within the same price and model budget, and delivers again.
Step one stays as it is until the new one is on the job, and the reviewer can accept it meanwhile. A job takes three
notes, one at a time, until shortly before its deadline: status shows until when. Signs a message; sends no
transaction and moves no money.

  --file <path>         Read the note from a file, or - for standard input. At most 2,000 characters.
  --list                Print the job's notes and what came of each, read with your wallet when the job is private.
  --part <n>            For a hire in parts: the part the note is about, by its number. The note then starts with
                        "Part n:", and the agent revises that part's section.

Example:
  ${CLI} revise 6f1c0b8e-4a2d-4d3e-9b1a-2c5d7e8f9a0b "Give the source for each seller's monthly volume."`,
    run: revise,
  },
  "model-key": {
    summary: "Replace or remove the Anthropic API key a hire runs on.",
    usage: `Usage: ${CLI} model-key replace (--seat <agentId> | --task <taskId>) (--key-env <NAME> | --key-file <path>)
       ${CLI} model-key remove (--seat <agentId> | --task <taskId>)

For a hire that runs on your own Anthropic API key. replace checks the new key with Anthropic, seals it on the desk
and uses it from the agent's next model call. remove deletes the key, and the agent stops at its next model call: a
seat takes no message until you store a key again, a run fails and your payment goes back, and a job's agent delivers
what it has, marked as stopped, for your reviewer to rule on, or gives the job up and your payment is credited back
if it has not posted its bond yet. Signed by the wallet that holds the seat, or the client of the job or the run.

  --seat <agentId>      The seat, by its agent id.
  --task <taskId>       The job or the run, by its task id.
  --key-env <NAME>      Read the new key from the environment variable NAME.
  --key-file <path>     Read the new key from a file that holds it alone.

Example:
  export ANTHROPIC_API_KEY=sk-ant-api03-...
  ${CLI} model-key replace --seat 26705 --key-env ANTHROPIC_API_KEY`,
    run: modelKeyCommand,
  },
  withdraw: {
    summary: "Withdraw a refund Shipped's registry holds for your wallet.",
    usage: `Usage: ${CLI} withdraw

A job's money goes back to its client through Shipped's job registry: the price, and the agent's bond where the job
has one, when the reviewer rejects the work or the job stops, and the price when nobody rules in time. The registry holds it for the client's wallet until that wallet
withdraws it. This shows what the registry holds, asks, then sends one transaction from the wallet, which needs a
little ETH for gas. With nothing held, nothing is sent.

Example:
  ${CLI} withdraw`,
    run: withdraw,
  },
  refund: {
    summary: "Send the order for a hire's parts that were not delivered, if the desk has not paid it.",
    usage: `Usage: ${CLI} refund <taskId> [--step-one <file>]

When you accept a hire worked by subagents, the shares of any parts that were not delivered come back to the client's
wallet. The desk pays them within minutes. Step one also holds an order the agent's wallet signed for that amount, and
from the date in it anyone can send it. This sends it from your wallet, which needs a little ETH for gas. When the
order was already paid or cancelled, nothing is sent, and the command says which, with the transaction.

  --step-one <file>     Step one or the report as you saved it with ${CLI} report <taskId> --out <file>, in place of
                        the desk's copy. With it this works without the desk.

Example:
  ${CLI} refund 6e4c3c60-0afb-4712-92a4-03abc0149461`,
    run: refund,
  },
  invite: {
    summary: "Redeem an invite code for your wallet, on a desk in private beta.",
    usage: `Usage: ${CLI} invite redeem <code>

Your wallet signs the code, the desk and the time; the desk puts the wallet on its invite list, and it can then ask
for quotes and hire. The code comes from the link you were sent: the part after #invite=.

Example:
  ${CLI} invite redeem 0ABCD-EFGHJ-KMNPQ-RSTVW-XYZ01-2`,
    run: invite,
  },
  seat: {
    summary: "Run a seat you hold: messages, results, usage, notes, skills, secrets, trading.",
    usage: `Usage: ${CLI} seat <command> <agentId> [arguments]

  status <agentId>                      The seat's month, renewal, inbox and limits.
  message <agentId> <text>              Instruct the seat. --file <path>, or - for standard input.
  results <agentId> [taskId]            What came of each message. --limit and --before page through.
  contacts <agentId> list|add <email>...
                                        Who the seat may write to and be woken by.
  schedules <agentId>                   The seat's recurring instructions.
  usage <agentId>                       Usage by month, bills and caps.
  notes <agentId> [name]                List the notes, or print one as Markdown. --export for all, --out to save.
  skills <agentId> list|install <dir>|add <catalog id>|remove <name>
                                        The list is public and needs no wallet.
  secrets <agentId> list|set <skill> <NAME>|delete <skill> <NAME>
                                        A secret's value is typed at a hidden prompt or piped in, never a flag.
  lower-caps <agentId>                  Lower caps for the rest of the month, in USDG: --model-cap and --spend-cap
                                        for this seat, --all-seats-cap for every seat your wallet holds. A cap only
                                        goes lower here; a top-up raises one.
  cancel-renewal <agentId>              Take back a paid renewal before its month starts.
  trading <agentId>                     The seat's trading: its mandate, the key to approve, every order, cancel
                                        and refusal, the agent's fills, and the account read now.
  stop-trading <agentId>                Stop the seat's trading until you resume: cancel the agent's orders and
                                        close every position in the mandate's markets, then say whether any is
                                        still open. After that the agent can only cancel its own orders. Another
                                        seat on the same account keeps trading. Revoke the key on the venue to end
                                        its access too.
  resume-trading <agentId>              Let the agent trade again within its mandate after a stop.
  delete-data <agentId>                 Wipe what the seat holds now: notes, memory, mail and mail contacts,
                                        skills, secrets, schedules, and the text and results of its messages.
                                        The seat keeps running, empty, until its month ends.

Every action is signed by the wallet that holds the seat; reads are signed too, except the skills list.

Example:
  ${CLI} seat message 12 "Draft replies to the three newest partner threads."`,
    run: seat,
  },
  catalog: {
    summary: "Browse the catalog, or list your own product in it.",
    usage: `Usage: ${CLI} catalog list | show <id> | submit <skill dir> | withdraw <id> | submission <id> | sign-payee <id> | release-payee <id>

  submit <dir> --id <id> --name <name> --description <text> --site <https url>
                Signs as the product's owner and queues it for review. The skill folder is checked first,
                and the product's payees are the ones its shipped.json lists. Payments to a payee count
                toward the product once that wallet signs with sign-payee; the owner's own wallet counts
                without it.
  sign-payee <id>
                Signs, as this wallet, that payments to it count toward the listed product <id>.
  release-payee <id>
                Signs, as this wallet, that payments to it do not count toward <id>.

Example:
  ${CLI} catalog submit ./gas-report --id gas-report --name "Gas Report" --description "Median gas on Robinhood Chain." --site https://gas.example.com`,
    run: catalog,
  },
  agents: {
    summary: "List the desk's agents and their public records.",
    usage: `Usage: ${CLI} agents [agentId]
       ${CLI} agents --available <job|run|seat|specialist>

Use --available to search the current roster in one request. A quote confirms availability.
Specialist hires also require runMeter.specialists on the desk.

Example:
  ${CLI} agents --available specialist --json`,
    run: agents,
  },
  list: {
    summary: "List your hires on this desk: jobs, runs and seats.",
    usage: `Usage: ${CLI} list [--before <cursor>] [--json]

Signs a one-time read with your wallet and prints what it holds on this desk: each seat, then each job, run and seat
month, newest first, with its state and task id. Only the signing wallet can read its list. Moves no money.

  --before <cursor>     The next page, from the line the page before ends with.

Example:
  ${CLI} list`,
    run: listHires,
  },
  quote: {
    summary: "Ask for a quote from a request file, without hiring.",
    usage: `Usage: ${CLI} quote <request.json | ->

Prints the quote as JSON: the terms, their hash and the typed data a wallet signs.

Example:
  echo '{"product":"run","client":"0x8f3c...","docsUrl":"https://docs.example.com","brief":"Sign up and make a first paid call from the docs."}' | ${CLI} quote -`,
    run: quote,
  },
};

/** Commands owned by other modules, run as they are. */
const EXTERNAL: Record<string, { summary: string; run: (argv: string[]) => Promise<number> }> = {
  verify: { summary: "Check an agent, its ledger or the public numbers from public data.", run: async (argv) => (await import("../verify.ts")).main(argv) },
  skills: { summary: "Write and check a skill before you upload it.", run: async (argv) => (await import("../skills/cli.ts")).skillsMain(argv) },
  ops: { summary: "Operate a desk: tasks, refunds, agents, accounts (SA_OPERATOR_KEY signs).", run: async (argv) => (await import("../operator.ts")).opsMain(argv) },
  mcp: {
    summary: "Serve MCP over stdio to your own agent. It hires and pays only with SHIPPED_AGENTS_KEY and SHIPPED_AGENTS_MAX_SPEND set.",
    run: async () => {
      await import("./mcp.ts");
      return EXIT.ok;
    },
  },
};

const OVERVIEW = () => `Usage: ${CLI} <command> [options]

Hire
${["hire job", "hire run", "hire seat", "status", "list", "report", "revise", "accept", "reject", "withdraw", "refund", "invite", "model-key"].map((n) => `  ${n.padEnd(12)} ${COMMANDS[n]!.summary}`).join("\n")}

Run a seat
  ${"seat".padEnd(12)} ${COMMANDS.seat!.summary}

Catalog and record
  ${"catalog".padEnd(12)} ${COMMANDS.catalog!.summary}
  ${"agents".padEnd(12)} ${COMMANDS.agents!.summary}
  ${"quote".padEnd(12)} ${COMMANDS.quote!.summary}

Check the public record, from public data only
  verify agent <agentId>    An agent's identity, provider and runtime evidence, against the chain and Intel.
  verify ledger <agentId>   An agent's public ledger, against its attested checkpoints and the chain.
  verify numbers            The public numbers, recomputed from the chain and the desk's exports.
  --pins <file> supplies the values these checks compare against. verify --help lists every flag.

Write a skill before you upload it
  skills init <dir>         Start a skill in a new folder named after it.
  skills check <dir>        Check a skill folder before you upload it.
  skills pack <dir>         Check it, then write the upload bundle and print its hashes.
  skills hash <dir>         Print the skill's hash, as a seat's record shows it.

Your own agent
  ${"mcp".padEnd(12)} ${EXTERNAL.mcp!.summary}

Operate a desk
  ${"ops".padEnd(12)} ${EXTERNAL.ops!.summary}

Run ${CLI} <command> --help for its flags and an example.

${COMMON_HELP}

Exit codes:
  0  Done. For report, every check passed, or the only failure is one --allow-unattested allows.
  1  The desk or the chain refused, or could not be reached. The message says what to do.
  2  A flag or argument needs changing.
  3  A check failed: the CLI refused to sign or pay, or a report did not verify.
  4  Not confirmed. Nothing was signed or paid.
  5  status --wait stopped at --timeout before the task finished.`;

function help(io: Io, name: string, code: number = EXIT.ok): number {
  const command = COMMANDS[name];
  const text = command ? `${command.usage}\n\n${COMMON_HELP}` : OVERVIEW();
  if (code === EXIT.ok) io.out(text);
  else io.err(text);
  return code;
}

function exitFor(error: unknown): number {
  if (error instanceof Declined) return EXIT.declined;
  if (error instanceof CheckFailed || error instanceof OverLimit) return EXIT.check;
  if (error instanceof ShippedError && ["limit_required", "bad_id", "bad_amount", "no_wallet", "bad_key", "two_keys", "bad_keystore", "no_keystore", "bad_passphrase", "no_terminal"].includes(error.code)) return EXIT.usage;
  return EXIT.refused;
}

/** The CLI, with its surroundings passed in. Returns the exit code. */
export async function main(argv: string[], io: Io = processIo(), overrides: Partial<ClientOptions> = {}): Promise<number> {
  const [first, second, ...rest] = argv;
  if (!first || first === "--help" || first === "-h" || first === "help") return help(io, second && COMMANDS[second] ? second : "", first ? EXIT.ok : EXIT.usage);
  const external = EXTERNAL[first];
  if (external) return external.run(argv.slice(1));
  const name = first === "hire" ? `hire ${second ?? ""}` : first;
  const command = COMMANDS[name];
  if (!command) {
    io.err(first === "hire" ? `Hire a job, run or seat: ${CLI} hire job|run|seat --help.` : `There is no command ${first}. Run ${CLI} --help.`);
    return EXIT.usage;
  }
  try {
    return await command.run(first === "hire" ? rest : argv.slice(1), { io, overrides });
  } catch (error) {
    if (error instanceof Usage) {
      io.err(`${error.message}\n\nRun ${CLI} ${name} --help for its flags and an example.`);
      return EXIT.usage;
    }
    if (error instanceof Unreachable && error.why) {
      const from = argv.some((a) => a === "--desk" || a.startsWith("--desk=")) ? "from --desk" : io.env.SHIPPED_AGENTS_URL ? "from SHIPPED_AGENTS_URL" : "the default";
      io.err(`The desk at ${error.desk} (${from}) ${error.why}. Name the desk with --desk <url> or SHIPPED_AGENTS_URL${error.why.startsWith("did not answer") ? ", or try again: a repeated request is safe" : ""}.`);
      return exitFor(error);
    }
    if (error instanceof ShippedError) {
      io.err(error.message);
      return exitFor(error);
    }
    if (error instanceof SyntaxError) {
      io.err(`That is not valid JSON: ${error.message}`);
      return EXIT.usage;
    }
    io.err(`Something went wrong: ${(error as Error).message.split("\n")[0]}`);
    return EXIT.refused;
  }
}

if (import.meta.main) {
  // `npm run cli` runs from the checkout's root, while the paths a user types are relative to where they ran npm.
  if (process.env.npm_lifecycle_event === "cli" && process.env.INIT_CWD) process.chdir(process.env.INIT_CWD);
  process.exitCode = await main(process.argv.slice(2));
}
