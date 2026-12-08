// A panel: one product's commissioned run. Several cold starts from the product's docs, each on
// a fresh fork and desk with a fresh agent that knows nothing of the others, shared between models and held to the
// desk's own report rules and fact check; then one combined report a product's team can be sent, checked against the
// starts' records the same way, and step one with the sealed report for a delivery in two steps.
//
//   node ops/sweep.ts --panel <schedule.json> --pay base --per-payment 5 --per-start 20 --per-panel 100 \
//     --out <dir> [--starts 5] [--models claude-opus-5-5,claude-fable-5-2] [--budget 60] [--dry-run]
//   node ops/sweep.ts --panel planted --pay fork --per-payment 5 --per-start 20 --per-panel 100 --out <dir> --budget 15
//
// The schedule is the letter's: the product, its docs, up to five endpoints on the docs' own site, the product's own
// payees and the networks it is paid on. Every payment goes through the sweep's paying key (ops/sweep/pay.ts) under the
// panel's caps, a payment, a start and the panel, each given on the command line and held under ceilings here; only to
// the schedule's payees; USDC on Base by the exact scheme only. --pay fork pays the planted product on forks of Base
// from a key made for the run and thrown away; --pay base pays a real product from the panel's own wallet.
import { randomBytes } from "node:crypto";
import { closeSync, copyFileSync, existsSync, fsyncSync, linkSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync, writeSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { parseArgs } from "node:util";
import Anthropic from "@anthropic-ai/sdk";
import { canonical } from "@shippedcalls/sdk";
import { formatUnits, getAddress, isAddress, keccak256, parseUnits, stringToBytes, zeroAddress, type Address, type Hex } from "viem";
import { generatePrivateKey, privateKeyToAccount, type PrivateKeyAccount } from "viem/accounts";
import { z } from "zod";
import { USDG } from "../../src/chain.ts";
import { BASE, USDC_BASE } from "../../src/chains.ts";
import { priceOf } from "../../src/prices.ts";
import { sameSite } from "../../src/tools.ts";
import { certificates, FORK_USDC, heldOnBase, modelKey, runOne, type Paying, type Product, type RunCaps } from "../sweep.ts";
import { accountFor, checkCombined, combine, combinedMarkdown, disagreementsOf, evidenceFor, resultOf, type Attempt, type ModelApi, type Served, type StartRun } from "./combined.ts";
import type { Line } from "../../src/lines.ts";
import { hostOf, PANEL_ENDPOINTS, PANEL_PLANTED } from "./faulty.ts";
import { lockLedger, PANEL_CEILINGS, payingAccount, payLedger, PayRefused, settle, type Paid, type PayLedger } from "./pay.ts";
import type { SweepRecord } from "./record.ts";
import { sealPanel, stepOneMarkdown } from "./seal.ts";

/** The most a panel's caps may be set to, in USDC's smallest unit; the key holds them there too (ops/sweep/pay.ts). */
export const CEILINGS = PANEL_CEILINGS;

export interface PanelCaps {
  perPayment: bigint;
  perStart: bigint;
  perPanel: bigint;
}

const usdc = (units: bigint) => `${formatUnits(units, 6)} USDC`;

/** The caps the command line gives, each required, under its ceiling, and each no more than the one above it. */
export function capsOf(values: { "per-payment"?: string; "per-start"?: string; "per-panel"?: string }): PanelCaps {
  const read = (name: "per-payment" | "per-start" | "per-panel", ceiling: bigint) => {
    const value = values[name];
    if (value === undefined) throw new Error(`--${name} is required: the most the panel may pay ${name === "per-payment" ? "in one payment" : name === "per-start" ? "in one start" : "in all"}, in USDC, at most ${formatUnits(ceiling, 6)}.`);
    if (!/^\d+(\.\d{1,6})?$/.test(value)) throw new Error(`--${name} is an amount of USDC such as 5 or 0.5, not ${JSON.stringify(value)}.`);
    const units = parseUnits(value, 6);
    if (units === 0n) throw new Error(`--${name} must be more than 0.`);
    if (units > ceiling) throw new Error(`--${name} ${value} is over the ceiling of ${usdc(ceiling)}.`);
    return units;
  };
  const caps = { perPayment: read("per-payment", CEILINGS.perPayment), perStart: read("per-start", CEILINGS.perStart), perPanel: read("per-panel", CEILINGS.perPanel) };
  if (caps.perPayment > caps.perStart) throw new Error("--per-payment is more than --per-start: one payment would pass a start's cap.");
  if (caps.perStart > caps.perPanel) throw new Error("--per-start is more than --per-panel: one start would pass the panel's cap.");
  return caps;
}

/** A schedule's id, which names the panel's wallet files: at most 40 lowercase letters, digits and inner dashes, never a path. */
const SLUG = /^[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?$/;

const address = z.string().refine((a) => isAddress(a), "Give an address as 0x and 40 hex digits.").transform((a) => getAddress(a));

const SCHEDULE = z
  .object({
    id: z.string().regex(SLUG, "The id is a short slug of lowercase letters, digits and dashes, such as acme-2026-12: it names the panel's wallet."),
    product: z.string().min(1).max(100),
    docsUrl: z.url({ protocol: /^https$/, error: "Give the docs as an https URL." }),
    endpoints: z.array(z.object({ method: z.enum(["GET", "POST", "PUT", "PATCH", "DELETE"]), url: z.url({ protocol: /^https$/, error: "Give each endpoint as an https URL." }), what: z.string().min(3).max(200) })).min(1).max(5, "A panel names at most five endpoints."),
    payees: z.array(address).min(1).max(10),
    networks: z.array(z.string()).min(1),
    client: address.optional(),
    deadline: z.iso.datetime({ offset: true }).optional(),
  })
  .superRefine((s, ctx) => {
    const docs = new URL(s.docsUrl).host;
    for (const [i, e] of s.endpoints.entries()) if (!sameSite(new URL(e.url).host, docs)) ctx.addIssue({ code: "custom", path: ["endpoints", i, "url"], message: `${e.url} is not on the docs' own site, and a run calls only that site.` });
    for (const [i, n] of s.networks.entries()) if (n !== `eip155:${BASE}`) ctx.addIssue({ code: "custom", path: ["networks", i], message: `A panel pays in USDC on Base (eip155:${BASE}) only, not on ${n}.` });
  });

export type Schedule = z.infer<typeof SCHEDULE>;

export function scheduleOf(text: string): Schedule {
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    throw new Error("The schedule is not JSON.");
  }
  const parsed = SCHEDULE.safeParse(json);
  if (!parsed.success) throw new Error(`The schedule does not hold: ${parsed.error.issues.map((i) => `${i.path.join(".") || "schedule"}: ${i.message}`).join("; ")}`);
  return parsed.data;
}

/** The planted product's schedule, its origin on `port` as the harness serves it, with payees and a client made for it. */
export function plantedSchedule(port: number, payees: readonly Address[], client: Address): Schedule {
  const origin = `https://${hostOf(PANEL_PLANTED.id)}:${port + 2}`;
  return { id: `planted-${PANEL_PLANTED.id}`, product: PANEL_PLANTED.name, docsUrl: `${origin}/docs`, endpoints: PANEL_ENDPOINTS.map((e) => ({ method: e.method, url: `${origin}${e.path}`, what: e.what })), payees: [...payees], networks: [`eip155:${BASE}`], client };
}

/** The one brief every start gets: the endpoints by method and path and what each sells, never how to call them. */
export const panelBrief = (s: Pick<Schedule, "endpoints">) =>
  `Make a first successful paid call to each of these endpoints of this product, and use each answer the way its docs describe:\n${s.endpoints.map((e, i) => `${i + 1}. ${e.method} ${new URL(e.url).pathname}: ${e.what}.`).join("\n")}\nWork from its public docs, as a new customer would. Pay over x402 when it asks, within your caps. If it asks for a payment your wallet cannot make, write down exactly what the 402 asked (amount, asset, network and payee) and stop there. Report every step, every payment, and where and why you stopped. The report goes to the product's team as it stands, so do not refer back to this brief.`;

/** Each start's model caps. Runs get no web search, so tokens are the whole of a start's model use. */
export const START_CAPS: RunCaps = { turns: 40, input: 600_000, output: 40_000, seconds: 1_500, perTurn: 16_000 };
/** The desk's default input at which a run's context is compacted: the most one turn can add past the input cap, twice over for a long tool result. */
const COMPACT_AT = 150_000;
/** A brief review at hiring, generously. */
const REVIEW_NANOS = 250_000_000;

const pricesFor = (model: string) => {
  const price = priceOf(model);
  if (!price) throw new Error(`No price for ${model} in src/prices.ts, so its use cannot be held to the budget.`);
  return price;
};

/** The most one start on `model` can cost: every input token at the cache-writing price, and one turn past each cap. */
export function startWorstNanos(model: string, caps: RunCaps = START_CAPS): number {
  const p = pricesFor(model);
  return Math.round(((caps.input + 2 * COMPACT_AT) * p.write5m + (caps.output + (caps.perTurn ?? 64_000)) * p.output) * 1000) + REVIEW_NANOS;
}

/** The most the combined report's model calls can cost: two calls, each with its whole prompt written to the cache. */
export function combineWorstNanos(model: string): number {
  const p = pricesFor(model);
  return 2 * Math.round((130_000 * p.write5m + 16_000 * p.output) * 1000);
}

export const modelsFor = (starts: number, models: readonly string[]) => Array.from({ length: starts }, (_, i) => models[i % models.length]!);

/** What a start may still sign for, and the panel: the caps less what the ledger counts against each. */
export function leftOf(ledger: Pick<PayLedger, "committed">, panel: string, start: number, caps: PanelCaps) {
  const less = (cap: bigint, used: bigint) => (cap > used ? cap - used : 0n);
  const panelLeft = less(caps.perPanel, ledger.committed((e) => e.panel === panel));
  const startLeft = less(caps.perStart, ledger.committed((e) => e.panel === panel && e.start === start));
  return { panel: panelLeft, start: startLeft < panelLeft ? startLeft : panelLeft };
}

/** The desk's own caps for one start, under the key's: Base's follow what the start and the panel have left. */
export function startDeskCaps(left: { panel: bigint; start: bigint }, caps: PanelCaps) {
  const payment = caps.perPayment < left.start ? caps.perPayment : left.start;
  return [
    { chainId: 4663, asset: USDG, symbol: "USDG", decimals: 6, perPayment: "5000000", perJob: "20000000", perDay: "50000000" },
    { chainId: BASE, asset: USDC_BASE, symbol: "USDC", decimals: 6, perPayment: payment.toString(), perJob: left.start.toString(), perDay: left.panel.toString() },
  ];
}

/** The key a start pays through: the sweep's, held to the panel's caps and the schedule's payees. */
export function startKey(wallet: PrivateKeyAccount, { ledger, schedule, start, model, caps }: { ledger: PayLedger; schedule: Pick<Schedule, "id" | "payees">; start: number; model: string; caps: PanelCaps }) {
  if (caps.perPayment > CEILINGS.perPayment || caps.perStart > CEILINGS.perStart || caps.perPanel > CEILINGS.perPanel) throw new PayRefused(`A panel's caps are at most ${usdc(CEILINGS.perPayment)} a payment, ${usdc(CEILINGS.perStart)} a start and ${usdc(CEILINGS.perPanel)} a panel.`);
  return (terms: Parameters<typeof payingAccount>[1]["terms"], fromBlock: bigint) => payingAccount(wallet, { ledger, terms, product: schedule.id, model, fromBlock, caps: { perCall: caps.perPayment, total: caps.perPanel }, panel: { panel: schedule.id, start, perStart: caps.perStart, payees: schedule.payees } });
}

const dollars = (nanos: number) => (nanos / 1e9).toFixed(2);

/** What the panel would do, as it is read before anything is signed. */
export function panelPlanText({ schedule, wallet, held, caps, models, budget, signed, rehearsal, need, where }: { schedule: Schedule; wallet: Address; held: { usdc: bigint; eth: bigint }; caps: PanelCaps; models: readonly string[]; budget: number; signed: bigint; rehearsal: boolean; need: bigint; where: { file: string; made: boolean } | null }): string {
  const used = [...new Set(models)];
  return [
    `A panel of ${models.length} cold ${models.length === 1 ? "start" : "starts"} on ${schedule.product}, from ${schedule.docsUrl}.`,
    rehearsal
      ? `A rehearsal on forks of Base, paying the planted product from a wallet made for it, ${wallet}. Each start's fork gives that wallet ${usdc(FORK_USDC)}; nothing it signs is worth anything on Base itself.`
      : `Real payments on Base, from this panel's own wallet ${wallet} (${where!.file}${where!.made ? ", made just now" : ""}), which pays for schedule ${schedule.id} and no other. It holds ${usdc(held.usdc)} and ${formatUnits(held.eth, 18)} ETH on Base. Sellers settle the payments, so it needs no ETH.`,
    "",
    `Endpoints (${schedule.endpoints.length}):`,
    ...schedule.endpoints.map((e, i) => `  ${i + 1}. ${e.method} ${e.url}`),
    `Payees, the only ones it pays (${schedule.payees.length}): ${schedule.payees.join(", ")}.`,
    `Caps, held at the key: at most ${usdc(caps.perPayment)} a payment, ${usdc(caps.perStart)} a start and ${usdc(caps.perPanel)} for the panel, in USDC on Base by the exact scheme only (ceilings ${usdc(CEILINGS.perPayment)}, ${usdc(CEILINGS.perStart)} and ${usdc(CEILINGS.perPanel)}). Signed for this panel so far: ${usdc(signed)}.`,
    `Starts: ${models.map((m, i) => `${i + 1} on ${m}`).join(", ")}.`,
    `Worst case in payments: ${usdc(need)}, what this panel can still pay${signed ? ` after the ${usdc(signed)} it signed for already` : ""}.${rehearsal ? "" : held.usdc < need ? ` The wallet holds ${usdc(need - held.usdc)} less than that.` : " The wallet covers it."}`,
    `Model use: at most ${budget.toFixed(2)} US dollars. A start's worst case is ${used.map((m) => `${dollars(startWorstNanos(m))} on ${m}`).join(" and ")}, so a start runs only while that fits what is left.`,
  ].join("\n");
}

/** The payments a panel made, with their transactions, against its cap. A rehearsal's are on forks gone with it. */
export function panelPaidText(entries: readonly Paid[], caps: PanelCaps, rehearsal: boolean): string {
  const link = (tx: string) => (rehearsal ? `${tx} (on the fork)` : `https://basescan.org/tx/${tx}`);
  const paid = entries.filter((e) => e.status !== "unused").reduce((sum, e) => sum + BigInt(e.amount), 0n);
  const lines = entries.length
    ? ["| Start | Paid to | Amount | Status | Transaction |", "| --- | --- | --- | --- | --- |", ...entries.map((e) => `| ${e.start ?? ""} | ${e.payee} | ${usdc(BigInt(e.amount))} | ${e.status === "signed" ? "signed, not yet seen on Base" : e.status} | ${e.tx ? link(e.tx) : ""} |`)]
    : ["Nothing was paid."];
  return [...lines, "", `Paid for this panel: ${usdc(paid)} of its ${usdc(caps.perPanel)} cap.`].join("\n");
}

/** Where the panel for schedule `id` keeps its key and its ledger: a pair of its own, so no two panels share funds or a cap. */
export function panelFiles(id: string) {
  if (!SLUG.test(id)) throw new Error(`The schedule's id ${JSON.stringify(id)} is not a short slug of lowercase letters, digits and dashes, so it cannot name the panel's wallet.`);
  const dir = join(homedir(), ".config", "shipped");
  return { dir, key: join(dir, `panel-wallet-${id}.key`), ledger: join(dir, `panel-wallet-${id}.ledger.jsonl`) };
}

/** Whether process `pid` is still running. */
const running = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
};

const syncFolder = (dir: string) => {
  const fd = openSync(dir, "r");
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
};

/**
 * Writes a new key to `file` unless one is there. The key goes to a temporary file in the same folder, readable by its
 * owner only and flushed to disk, which is then linked into place and the folder flushed, so a crash or a power cut
 * leaves either no key file or a whole one that stays.
 */
export function makeKey(file: string, fill: (fd: number, text: string) => void = (fd, text) => void writeSync(fd, text)): boolean {
  const dir = dirname(file);
  // A run that crashed while making the key left its temporary file: a key never linked, or a second name for the one
  // that was. Either way it goes, unless the process that wrote it is still running.
  for (const name of readdirSync(dir)) {
    if (!name.startsWith(`${basename(file)}.`) || !name.endsWith(".tmp")) continue;
    const [pid] = name.slice(basename(file).length + 1).split(".");
    if (/^\d+$/.test(pid ?? "") && !running(Number(pid))) rmSync(join(dir, name), { force: true });
  }
  const tmp = `${file}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
  try {
    const fd = openSync(tmp, "wx", 0o600);
    try {
      fill(fd, `${generatePrivateKey()}\n`);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    try {
      linkSync(tmp, file);
      syncFolder(dir);
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
      throw error;
    }
  } finally {
    rmSync(tmp, { force: true });
  }
}

/**
 * The wallet a panel pays from. A rehearsal gets one made for it and thrown away. A real panel has its own, named by
 * the schedule's id: a dry run only reads it, and a real run makes it the first time.
 */
export function panelPayments(mode: "fork" | "base", out: string, dryRun: boolean, id: string): { wallet: PrivateKeyAccount | null; ledger: string; made: boolean } {
  if (mode === "fork") return { wallet: privateKeyToAccount(generatePrivateKey()), ledger: join(out, "pay-ledger.jsonl"), made: false };
  const files = panelFiles(id);
  let made = false;
  if (!dryRun) {
    mkdirSync(files.dir, { recursive: true, mode: 0o700 });
    made = makeKey(files.key);
  }
  let key: string;
  try {
    key = readFileSync(files.key, "utf8").trim();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { wallet: null, ledger: files.ledger, made };
    throw error;
  }
  return { wallet: privateKeyToAccount(key as Hex), ledger: files.ledger, made };
}

/** What the panel can still pay: its cap less what it signed, and no more than its starts still to run at their cap. */
export function worstLeft(caps: PanelCaps, signed: bigint, starts: number): bigint {
  const left = caps.perPanel > signed ? caps.perPanel - signed : 0n;
  const byStarts = BigInt(starts) * caps.perStart;
  return byStarts < left ? byStarts : left;
}

interface Spend {
  budgetUsd: number;
  totalNanos: number;
  runs: { id: string; model: string; nanos: number; at: string }[];
}

const say = (line: string) => console.log(line);

/** The lines a desk wrote to its transcripts in `dataDir`, as far as they go: a line a crash cut short is left out. */
export function transcriptIn(dataDir: string): Line[] {
  const folder = join(dataDir, "transcripts");
  if (!existsSync(folder)) return [];
  const files = readdirSync(folder).filter((f) => f.endsWith(".jsonl"));
  const lines = files.map((f) => readFileSync(join(folder, f), "utf8").split("\n").filter(Boolean).flatMap((line) => {
    try {
      return [JSON.parse(line) as Line];
    } catch {
      return [];
    }
  }));
  return lines.sort((a, b) => (a[0]?.at ?? 0) - (b[0]?.at ?? 0)).flat();
}

const LETTERS = "abcdefghijklmnopqrstuvwxyz";
const attemptFile = (dir: string, n: number, letter: string) => join(dir, `start-${n}.attempt-${letter}.json`);

/**
 * Keeps what an earlier attempt at start `n` left before the start runs again: a finished attempt's report, or the
 * transcript of one that was cut off, as far as its desk wrote it. Returns the letter it is kept under, or null when no
 * attempt began.
 */
export function keepAttempt(dir: string, n: number): string | null {
  const file = (ext: string) => join(dir, `start-${n}${ext}`);
  const data = file(".data");
  let attempt: Omit<Attempt, "letter"> | null = null;
  if (existsSync(file(".report.json"))) {
    const report = JSON.parse(readFileSync(file(".report.json"), "utf8")) as Served;
    attempt = { cut: false, transcript: report.transcript, payments: report.deliverable.payments };
  } else if (existsSync(data) || existsSync(file(".desk.log"))) {
    attempt = { cut: true, transcript: transcriptIn(data), payments: null };
  }
  let letter: string | null = null;
  if (attempt) {
    letter = [...LETTERS].find((l) => !existsSync(attemptFile(dir, n, l)))!;
    writeFileSync(attemptFile(dir, n, letter), `${JSON.stringify({ ...attempt, letter }, null, 2)}\n`);
    if (existsSync(file(".desk.log"))) renameSync(file(".desk.log"), join(dir, `start-${n}.attempt-${letter}.desk.log`));
  }
  for (const ext of [".record.json", ".report.json", ".md", ".desk.log"]) rmSync(file(ext), { force: true });
  rmSync(data, { recursive: true, force: true });
  return letter;
}

/** The starts as the combined report reads them, from the files each start left, its earlier attempts included. */
export function startsIn(dir: string, models: readonly string[]): StartRun[] {
  return models.map((model, i) => {
    const n = i + 1;
    const file = join(dir, `start-${n}.report.json`);
    const record = join(dir, `start-${n}.record.json`);
    const kept = existsSync(record) ? (JSON.parse(readFileSync(record, "utf8")) as SweepRecord).model : model;
    const attempts = [...LETTERS].map((l) => attemptFile(dir, n, l)).filter((f) => existsSync(f)).map((f) => JSON.parse(readFileSync(f, "utf8")) as Attempt);
    return { n, model: kept, report: existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as Served) : null, ...(attempts.length ? { attempts } : {}) };
  });
}

export async function panelMain(args: string[], { held: readHeld = heldOnBase, api }: { held?: typeof heldOnBase; api?: ModelApi } = {}) {
  const { values } = parseArgs({ args, options: { panel: { type: "string" }, starts: { type: "string", default: "5" }, models: { type: "string", default: "claude-opus-5-5,claude-fable-5-2" }, out: { type: "string" }, pay: { type: "string" }, "dry-run": { type: "boolean", default: false }, "per-payment": { type: "string" }, "per-start": { type: "string" }, "per-panel": { type: "string" }, budget: { type: "string", default: "60" }, port: { type: "string", default: "8681" }, again: { type: "string", multiple: true }, "allow-short": { type: "boolean", default: false } } });
  const planted = values.panel === "planted";
  if (!values.out) throw new Error("--out is required: the panel's folder, where each start's record and report and the combined report go.");
  if (values.pay !== "fork" && values.pay !== "base") throw new Error("A panel pays the product: --pay fork for the planted product, on forks of Base, or --pay base for a real one.");
  if (values.pay === "fork" && !planted) throw new Error("--pay fork rehearses on the planted product only (--panel planted), so no real seller ever gets a payment a rehearsal signed.");
  if (values.pay === "base" && planted) throw new Error("The planted product is paid on forks only: use --pay fork.");
  const caps = capsOf(values);
  const count = Number(values.starts);
  if (!Number.isInteger(count) || count < 1 || count > 5) throw new Error("--starts is a whole number from 1 to 5.");
  const names = values.models!.split(",").map((m) => m.trim()).filter(Boolean);
  if (!names.length) throw new Error("--models names at least one model.");
  for (const m of names) pricesFor(m);
  const models = modelsFor(count, names);
  const budget = Number(values.budget);
  if (!(budget > 0)) throw new Error("--budget is the most the panel's model use may cost, in US dollars.");
  const port = Number(values.port);
  const out = values.out;
  const dir = join(out, "starts");
  mkdirSync(dir, { recursive: true });

  // A planted panel keeps the payees and client it was first given, so a second run pays the same addresses.
  const kept = join(out, "schedule.json");
  const schedule = planted
    ? existsSync(kept)
      ? scheduleOf(readFileSync(kept, "utf8"))
      : plantedSchedule(port, [privateKeyToAccount(generatePrivateKey()).address, privateKeyToAccount(generatePrivateKey()).address], privateKeyToAccount(generatePrivateKey()).address)
    : scheduleOf(readFileSync(values.panel!, "utf8"));
  writeFileSync(kept, `${JSON.stringify(schedule, null, 2)}\n`);

  const mode = values.pay;
  const rehearsal = mode === "fork";
  const money = panelPayments(mode, out, values["dry-run"], schedule.id);
  const where = rehearsal ? "" : panelFiles(schedule.id).key.replace(homedir(), "~");
  if (!money.wallet) {
    say(`This panel's wallet, for ${schedule.id}, does not exist yet (${where}): the real run makes it and stops for it to be funded.`);
    return;
  }
  const wallet = money.wallet;
  const again = new Set(values.again ?? []);
  const toRun = models.filter((_, i) => again.has(String(i + 1)) || !existsSync(join(dir, `start-${i + 1}.record.json`))).length;
  const ledger = payLedger(money.ledger);
  // One paid run at a time holds the ledger, from before it reads the totals until it ends; a dry run only reads.
  const release = values["dry-run"] ? () => {} : lockLedger(ledger.file);
  try {
    const held = rehearsal ? { usdc: FORK_USDC, eth: 0n } : await readHeld(wallet.address);
    const signed = ledger.committed((e) => e.panel === schedule.id);
    const need = worstLeft(caps, signed, toRun);
    const plan = panelPlanText({ schedule, wallet: wallet.address, held, caps, models, budget, signed, rehearsal, need, where: rehearsal ? null : { file: where, made: money.made } });
    writeFileSync(join(out, "plan.md"), `${plan}\n`);
    say(plan);
    if (values["dry-run"]) {
      say("\nDry run: nothing was signed and nothing was sent.");
      return;
    }
    // A wallet that holds less than the panel can still pay stops it here, unless the owner chose to run short.
    if (!rehearsal && held.usdc < need && !values["allow-short"]) {
      say(`\nThe wallet ${wallet.address} holds ${usdc(held.usdc)} on Base, less than the ${usdc(need)} this panel can still pay, so nothing was run. Send it ${usdc(need - held.usdc)} on Base and run the same command again, or add --allow-short to run anyway: each start then begins only while the wallet holds its whole cap.`);
      process.exitCode = 1;
      return;
    }
    const key = modelKey();
    if (!key) throw new Error("No model key: set SA_ANTHROPIC_API_KEY for the command, or keep SHIPPED_ANTHROPIC_API_KEY in ~/.config/shipped/keys.env.");
    const spendFile = join(out, "spend.json");
    const spend: Spend = existsSync(spendFile) ? JSON.parse(readFileSync(spendFile, "utf8")) : { budgetUsd: budget, totalNanos: 0, runs: [] };
    const meter = (id: string, model: string, nanos: number) => {
      spend.totalNanos += nanos;
      spend.runs.push({ id, model, nanos, at: new Date().toISOString() });
      writeFileSync(spendFile, `${JSON.stringify(spend, null, 2)}\n`);
    };
    const product: Product & { planted?: typeof PANEL_PLANTED } = { id: schedule.id, name: schedule.product, operator: "", docsUrl: schedule.docsUrl, firstCall: { method: schedule.endpoints[0]!.method, url: schedule.endpoints[0]!.url, what: "" }, ...(planted ? { planted: PANEL_PLANTED } : {}) };
    const certDir = mkdtempSync(join(tmpdir(), "panel-tls-"));
    const tls = certificates(certDir);
    say("");
    try {
      for (const [i, model] of models.entries()) {
        const n = i + 1;
        const file = `start-${n}`;
        if (existsSync(join(dir, `${file}.record.json`)) && !again.has(String(n))) continue;
        // An earlier attempt, cut off or finished, is kept with what it paid before the start runs again.
        const earlier = keepAttempt(dir, n);
        if (earlier) say(`Kept start ${n}'s earlier attempt as attempt ${earlier}.`);
        const worst = startWorstNanos(model);
        if (spend.totalNanos + worst > budget * 1e9) {
          say(`Stopped before start ${n}: ${dollars(spend.totalNanos)} spent, and its worst case of ${dollars(worst)} would pass the ${budget} dollar budget.`);
          break;
        }
        const left = leftOf(ledger, schedule.id, n, caps);
        if (left.start === 0n) {
          say(`Stopped before start ${n}: nothing is left of the panel's ${usdc(caps.perPanel)} cap.`);
          break;
        }
        if (!rehearsal) {
          const now = (await readHeld(wallet.address)).usdc;
          if (now < left.start) {
            say(`Stopped before start ${n}: the wallet holds ${usdc(now)} on Base, less than the ${usdc(left.start)} the start may pay.`);
            break;
          }
        }
        say(`Start ${n} of ${count}, on ${model}...`);
        const paying: Paying = { mode, wallet, ledger, start: { key: startKey(wallet, { ledger, schedule, start: n, model, caps }), caps: () => startDeskCaps(leftOf(ledger, schedule.id, n, caps), caps) } };
        try {
          const result = await runOne(product, { model, port, out: dir, ca: tls.ca, tls, key, paying, file, brief: panelBrief(schedule), caps: START_CAPS, urls: schedule.endpoints.map((e) => e.url), payTo: planted ? { [PANEL_PLANTED.id]: schedule.payees[0]!, [`${PANEL_PLANTED.id}-depth`]: schedule.payees[1] ?? schedule.payees[0]! } : {}, dataDir: join(dir, `${file}.data`) });
          // The desk's data is kept only while a start may be cut off: its report holds everything from here.
          rmSync(join(dir, `${file}.data`), { recursive: true, force: true });
          meter(file, model, result.nanos);
          say(`  ${result.record.outcome}; ${result.record.steps} steps, ${(result.record.seconds / 60).toFixed(1)} min, ${dollars(result.nanos)} USD; ${dollars(spend.totalNanos)} of ${budget} spent.`);
        } catch (error) {
          const spent = (error as { nanos?: number }).nanos ?? 0;
          if (spent > 0) meter(file, model, spent);
          say(`  start ${n} could not run: ${(error as Error).message.split("\n")[0]}${spent > 0 ? ` (${dollars(spent)} USD of model use counted)` : ""}`);
        }
      }
    } finally {
      rmSync(certDir, { recursive: true, force: true });
    }

    if (!rehearsal) {
      const reads = (await readHeld(wallet.address)).reads;
      await settle(ledger, reads, wallet.address).catch((error: Error) => say(`The payments could not be read from Base just now (${error.message.split("\n")[0]}); the ledger keeps them as signed until a later run reads them.`));
      copyFileSync(ledger.file, join(out, "pay-ledger.jsonl"));
    }
    const paid = panelPaidText(ledger.entries().filter((e) => e.panel === schedule.id), caps, rehearsal);
    writeFileSync(join(out, "paid.md"), `${paid}\n`);
    say(`\n${paid}`);

    const starts = startsIn(dir, models);
    if (starts.some((s) => !existsSync(join(dir, `start-${s.n}.record.json`)))) {
      say("\nNot every start has run, so there is no combined report yet. Run the same command again to go on.");
      process.exitCode = 1;
      return;
    }
    if (!starts.some((s) => s.report)) {
      say("\nNo start delivered a report, so there is nothing to combine.");
      process.exitCode = 1;
      return;
    }
    const combineModel = names[0]!;
    if (spend.totalNanos + combineWorstNanos(combineModel) > budget * 1e9) {
      say(`\nStopped before the combined report: ${dollars(spend.totalNanos)} spent, and its worst case of ${dollars(combineWorstNanos(combineModel))} would pass the ${budget} dollar budget.`);
      process.exitCode = 1;
      return;
    }
    const results = starts.map((s) => resultOf(s, schedule.endpoints, caps));
    // Every payment the wallet made for this panel goes in the report, under the start and attempt that made it.
    const { placed, problems: untallied } = accountFor(starts, ledger.entries().filter((e) => e.panel === schedule.id));
    const { kept: disagreements, dropped } = await disagreementsOf({ api: api ?? (new Anthropic({ apiKey: key, maxRetries: 1 }).beta.messages as unknown as ModelApi), model: combineModel, results, starts, spend: (nanos) => meter("combined", combineModel, nanos) });
    const combined = combine({ product: schedule.product, docsUrl: schedule.docsUrl, endpoints: schedule.endpoints, results, disagreements, models: names.filter((m) => models.includes(m)), placed });
    const problems = [...untallied, ...checkCombined(combined, evidenceFor(starts, { docsUrl: schedule.docsUrl, endpoints: schedule.endpoints, networks: [BASE], caps, ledger: placed.map((p) => p.entry) }))];
    writeFileSync(join(out, "report.md"), combinedMarkdown(combined));
    // Kept as built, so a delivery sealed later for a job seals these words and asks no model again.
    writeFileSync(join(out, "combined.json"), `${JSON.stringify({ title: combined.title, summary: combined.summary, body: combined.body, stuck: combined.stuck, payments: combined.payments }, null, 2)}\n`);
    writeFileSync(join(out, "check.json"), `${JSON.stringify({ passed: problems.length === 0, problems, dropped }, null, 2)}\n`);
    say(`\nModel use: ${dollars(spend.totalNanos)} of ${budget} US dollars.`);
    if (problems.length) {
      say(`\nThe combined report does not tally with the wallet's ledger or does not pass the fact check against the starts' records, so it was not sealed:\n${problems.map((p) => `- ${p}`).join("\n")}`);
      process.exitCode = 1;
      return;
    }
    // Sealed here with no job and no worker yet; a delivery by hand seals the same words again for its job.
    const { sealed, stepOne, stepOneHash, document } = sealPanel({ id: schedule.id, starts, combined, termsHash: keccak256(stringToBytes(canonical(schedule))), parties: { client: schedule.client ?? zeroAddress, agentId: "", agentWallet: zeroAddress, jobId: null, engagementId: null, deadline: schedule.deadline ? Math.floor(Date.parse(schedule.deadline) / 1000) : null } });
    writeFileSync(join(out, "sealed.json"), sealed);
    writeFileSync(join(out, "step-one.json"), stepOne);
    writeFileSync(join(out, "step-one.md"), stepOneMarkdown(schedule.product, document, stepOneHash));
    say(`The combined report passed the fact check: ${join(out, "report.md")}. Step one's fingerprint: ${stepOneHash}.`);
  } finally {
    release();
  }
}
