// A panel's combined report: what a product's team is sent after several cold starts. It is built from the starts'
// records rather than written: the result first, then each start's requests and answers in order, its payments with
// their transactions and where it stopped, each stop named with its request and answer. The one part a model writes
// is where the docs and the API disagree, and each of its quotes is kept only when the page or the answer it names
// holds it word for word. The whole report then passes the desk's own fact check (src/reportcheck.ts) against the
// starts' records and the schedule they were run against. Every payment the panel's wallet made for the panel is in it,
// an earlier attempt's too, entry for entry as the wallet's ledger has them, or the report is not taken.
import { formatUnits, type Hash } from "viem";
import type { BetaMessage, MessageCreateParamsNonStreaming } from "@anthropic-ai/sdk/resources/beta/messages/messages";
import { z } from "zod";
import type { Line, Step } from "../../src/lines.ts";
import { usageOf } from "../../src/prices.ts";
import { checkReport, evidenceOf, type Evidence } from "../../src/reportcheck.ts";
import { BASE, chainName, chainRegistry, USDC_BASE } from "../../src/chains.ts";
import { amountOf } from "../sweep.ts";
import type { Paid } from "./pay.ts";

export interface Endpoint {
  method: string;
  url: string;
  what: string;
}

export type Payment = { mark: string | null; product: string | null; chainId: number; amount: string; asset: string; to: string; via: string | null; purpose: string; tx: string | null; status: string };

/** A start's report as its desk served it: the parts the combined report reads. */
export interface Served {
  deliverable: { summary: string; body: string; stuck: string[]; payments: Payment[]; ledgerHead: Hash };
  transcript: Line[];
}

/** An earlier attempt at a start, kept when the start ran again: its record as far as it goes. */
export interface Attempt {
  /** a, b, c: the order the attempts ran in. */
  letter: string;
  /** Cut off before its report, so the transcript stops where the cut came; otherwise it finished and was run again. */
  cut: boolean;
  transcript: Line[];
  /** The desk's own record of the attempt's payments, when it finished. A cut-off attempt's are in the ledger only. */
  payments: Payment[] | null;
}

export interface StartRun {
  n: number;
  model: string;
  /** Null when the start delivered nothing. */
  report: Served | null;
  attempts?: Attempt[];
}

/** A payment of the panel as its wallet's ledger has it, placed under the start, and the attempt, that made it. */
export interface Placed {
  entry: Paid;
  start: number;
  /** The earlier attempt's letter, or null for the attempt the start finished on. */
  attempt: string | null;
  /** The desk's own record of the same payment, when the attempt finished. */
  desk: Payment | null;
}

const sameTx = (a: string | null | undefined, b: string | null | undefined) => Boolean(a && b && a.toLowerCase() === b.toLowerCase());

/**
 * Every payment in the wallet's ledger for this panel, placed under its start and attempt, and what does not tally:
 * a payment the desk recorded that the ledger lacks, or a ledger entry no record of its start can hold. A payment is
 * matched to the desk's record of it by its transaction, or else by payee and amount in order; what an attempt that
 * was cut off paid is in the ledger alone, and goes under the cut attempt that ran when it was signed.
 */
export function accountFor(starts: readonly StartRun[], ledger: readonly Paid[]): { placed: Placed[]; problems: string[] } {
  const placed: Placed[] = [];
  const problems: string[] = [];
  const said = (e: Paid) => `${formatUnits(BigInt(e.amount), 6)} USDC to ${e.payee}${e.tx ? ` (transaction ${e.tx})` : ""}, ${e.status}`;
  for (const e of ledger) if (!starts.some((s) => s.n === e.start)) problems.push(`The wallet's ledger has a payment of ${said(e)} for start ${e.start ?? "none"}, which this panel does not have.`);
  for (const start of starts) {
    let left = ledger.filter((e) => e.start === start.n).sort((a, b) => a.at.localeCompare(b.at));
    const finished: { attempt: string | null; payments: readonly Payment[] }[] = [...(start.attempts ?? []).filter((a) => a.payments).map((a) => ({ attempt: a.letter, payments: a.payments! })), { attempt: null, payments: start.report?.deliverable.payments ?? [] }];
    for (const { attempt, payments } of finished) {
      for (const p of payments) {
        const entry = left.find((e) => sameTx(e.tx, p.tx)) ?? left.find((e) => !e.tx && e.payee.toLowerCase() === p.to.toLowerCase() && e.amount === p.amount) ?? left.find((e) => e.payee.toLowerCase() === p.to.toLowerCase() && e.amount === p.amount && !p.tx);
        if (!entry) {
          problems.push(`Start ${start.n}'s record lists a payment of ${formatUnits(BigInt(p.amount), 6)} USDC to ${p.to}${p.tx ? ` (transaction ${p.tx})` : ""} that the wallet's ledger does not have.`);
          continue;
        }
        left = left.filter((e) => e !== entry);
        placed.push({ entry, start: start.n, attempt, desk: p });
      }
    }
    const cut = (start.attempts ?? []).filter((a) => a.cut);
    for (const entry of left) {
      if (!cut.length) {
        problems.push(`The wallet's ledger has a payment of ${said(entry)} for start ${start.n} that no record of the start holds.`);
        continue;
      }
      const at = Date.parse(entry.at) / 1000;
      const ran = [...cut].reverse().find((a) => (a.transcript[0]?.at ?? Infinity) <= at) ?? cut[0]!;
      placed.push({ entry, start: start.n, attempt: ran.letter, desk: null });
    }
  }
  // By start, its earlier attempts before the one it finished on, then by when each was signed.
  const order = (p: Placed) => [String(p.start).padStart(3, "0"), p.attempt ?? "~", p.entry.at].join(" ");
  return { placed: placed.sort((a, b) => (order(a) < order(b) ? -1 : order(a) > order(b) ? 1 : 0)), problems };
}

/** The panel's payments for its sealed report and step one: one for each ledger entry, said as the ledger has it. */
export const paymentsOf = (placed: readonly Placed[]): (Payment & { start: number; attempt: string | null })[] =>
  placed.map((p) => ({ mark: p.desk?.mark ?? "commissioned", product: p.desk?.product ?? null, chainId: BASE, amount: p.entry.amount, asset: USDC_BASE, to: p.entry.payee, via: p.desk?.via ?? null, purpose: p.desk?.purpose ?? "", tx: p.entry.tx, status: p.entry.status, start: p.start, attempt: p.attempt }));

/** One request a start made and what came back, read from its transcript. */
export interface Exchange {
  n: number;
  method: string;
  url: string;
  /** The product's answer; 402 for a payment the run did not make. Null when nothing came back. */
  status: number | null;
  contentType: string | null;
  body: string | null;
  paid: { amount: string; to: string; status: string; tx: string | null } | null;
  /** Why the run did not pay what a 402 asked. */
  refused: string | null;
  asked: string[];
  /** The code of a request that got no answer from the product. */
  error: string | null;
  detail: string | null;
}

type Output = { status?: unknown; contentType?: unknown; body?: unknown; paid?: { amount?: string; to?: string; status?: string; tx?: string | null } | null; refused?: unknown; asked?: string[]; error?: unknown; detail?: unknown; answer?: { status?: number; body?: string | null; contentType?: string | null } };

export function exchangesOf(lines: readonly (Step | Line)[]): Exchange[] {
  const calls = new Map<string, { method: string; url: string }>();
  const out: Exchange[] = [];
  for (const line of lines) {
    if (line.type === "tool_call" && line.name === "http_request") {
      const input = (line.input ?? {}) as { method?: string; url?: string };
      calls.set(line.id, { method: (input.method ?? "GET").toUpperCase(), url: input.url ?? "" });
    }
    if (line.type !== "tool_result" || line.name !== "http_request") continue;
    const call = calls.get(line.id);
    if (!call) continue;
    const o = (line.output ?? {}) as Output;
    const waiting = !line.ok && o.error === "waiting_for_funds";
    const text = (v: unknown) => (typeof v === "string" ? v : null);
    out.push({
      n: out.length + 1,
      ...call,
      status: line.ok ? (typeof o.status === "number" ? o.status : null) : waiting ? 402 : null,
      contentType: line.ok ? text(o.contentType) : (o.answer?.contentType ?? null),
      body: line.ok ? text(o.body) : (o.answer?.body ?? null),
      paid: line.ok && o.paid ? { amount: String(o.paid.amount ?? ""), to: String(o.paid.to ?? ""), status: String(o.paid.status ?? ""), tx: o.paid.tx ?? null } : null,
      refused: line.ok ? text(o.refused) : null,
      asked: o.asked ?? [],
      error: line.ok ? null : String(o.error ?? "error"),
      detail: line.ok ? null : text(o.detail),
    });
  }
  return out;
}

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Which of the schedule's endpoints a request went to, by method, origin and path; -1 for none. A `{name}` segment matches any one. */
export function endpointOf(request: { method: string; url: string }, endpoints: readonly Endpoint[]): number {
  let at: URL;
  try {
    at = new URL(request.url);
  } catch {
    return -1;
  }
  return endpoints.findIndex((e) => {
    const u = new URL(e.url);
    const path = u.pathname.replace(/\/$/, "").split("/").map((seg) => (/^\{.+\}$/.test(decodeURIComponent(seg)) ? "[^/]+" : escape(seg))).join("/");
    return e.method.toUpperCase() === request.method.toUpperCase() && u.origin === at.origin && new RegExp(`^${path}/?$`).test(at.pathname);
  });
}

export const pathOf = (e: Endpoint) => `${e.method.toUpperCase()} ${new URL(e.url).pathname}`;

const ok = (status: number | null) => status !== null && status >= 200 && status < 300;

/** Where a start stopped on an endpoint it did not reach. */
export type Stop =
  | { endpoint: number; kind: "untried" }
  /** The product answered with anything but success, and the start went no further. */
  | { endpoint: number; kind: "product"; at: Exchange }
  /** The product asked for a payment and the start did not make it, nor was it refused. */
  | { endpoint: number; kind: "unpaid"; at: Exchange }
  /** The run's own doing: a payment it would not make, or a request it did not send. */
  | { endpoint: number; kind: "ours"; at: Exchange; why: string };

export interface StartResult {
  n: number;
  model: string;
  delivered: boolean;
  exchanges: Exchange[];
  /** The earlier attempts' requests, as far as each record goes. */
  attempts: { letter: string; cut: boolean; exchanges: Exchange[] }[];
  /** Per endpoint: answered with success, after a payment where it asked for one. */
  reached: boolean[];
  paidCalls: { paid: number; succeeded: number };
  stops: Stop[];
  payments: Payment[];
}

/** The caps a panel's start paid under, as its own stops are explained. */
export interface PanelCapsLike {
  perPayment: bigint;
}

const usdc = (units: bigint) => `${formatUnits(units, 6)} USDC`;

/** Why the run stopped on its own side, as one plain clause for the product's team. */
function oursWhy(at: Exchange, caps: PanelCapsLike): string | null {
  if (at.status === null) return robots(at) ? null : "the request went to a host outside the docs' site, which this run does not call";
  if (at.paid && at.paid.status === "failed") return "the payment was not completed on our side";
  if (at.status !== 402 || (at.refused === null && at.error === null)) return null;
  const offer = /^([\d.]+) USDC on Base to /.exec(at.asked[0] ?? "");
  if (offer && BigInt(Math.round(Number(offer[1]) * 1e6)) > caps.perPayment) return `the 402 asked ${offer[1]} USDC, more than the ${usdc(caps.perPayment)} a payment this run may make`;
  if (!at.asked.some((a) => / USDC on Base to /.test(a) && /scheme exact\b/.test(a))) return "this run pays only in USDC on Base by the exact scheme, and the 402 asked for none of that";
  // Within the caps, a 402 not paid is the start's own choice, such as not paying more than the docs say.
  return null;
}

export function resultOf(start: StartRun, endpoints: readonly Endpoint[], caps: PanelCapsLike): StartResult {
  const exchanges = start.report ? exchangesOf(start.report.transcript) : [];
  const attempts = (start.attempts ?? []).map((a) => ({ letter: a.letter, cut: a.cut, exchanges: exchangesOf(a.transcript) }));
  // An endpoint an earlier attempt reached, by an answer its record shows, was reached by the start.
  const reachedIn = (xs: readonly Exchange[]) => endpoints.map((_, i) => {
    const at = xs.filter((x) => endpointOf(x, endpoints) === i);
    return at.some((x) => ok(x.status) && (x.paid !== null || !at.some((y) => y.status === 402)));
  });
  const earlier = attempts.map((a) => reachedIn(a.exchanges));
  const to = endpoints.map((_, i) => exchanges.filter((x) => endpointOf(x, endpoints) === i));
  const reached = reachedIn(exchanges).map((r, i) => r || earlier.some((e) => e[i]));
  const stops: Stop[] = [];
  for (const [i, xs] of to.entries()) {
    if (reached[i]) continue;
    const last = xs.at(-1);
    if (!last) {
      stops.push({ endpoint: i, kind: "untried" });
      continue;
    }
    const why = oursWhy(last, caps);
    if (why) stops.push({ endpoint: i, kind: "ours", at: last, why });
    else if (last.status === 402 && !last.paid) stops.push({ endpoint: i, kind: "unpaid", at: last });
    else stops.push({ endpoint: i, kind: "product", at: last });
  }
  // A paid call counts as a success only where the record shows its answer, in whichever attempt made it.
  const paid = [...exchanges, ...attempts.flatMap((a) => a.exchanges)].filter((x) => x.paid);
  return { n: start.n, model: start.model, delivered: start.report !== null, exchanges, attempts, reached, paidCalls: { paid: paid.length, succeeded: paid.filter((x) => ok(x.status)).length }, stops, payments: start.report?.deliverable.payments ?? [] };
}

/** An answer's text with its markup gone, as a reader of the page sees it. */
export function pageText(html: string): string {
  const named: Record<string, string> = { nbsp: " ", amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", middot: "·" };
  return html
    .replace(/<(script|style)[^>]*>[\s\S]*?<\/\1>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&(#\d+|[a-z]+);/gi, (whole, ref: string) => (ref[0] === "#" ? String.fromCodePoint(Number(ref.slice(1))) : (named[ref.toLowerCase()] ?? whole)))
    .replace(/\s+/g, " ")
    .trim();
}

const isHtml = (x: Exchange) => /html/i.test(x.contentType ?? "") || /^\s*<(!doctype|html)/i.test(x.body ?? "");
const title = (html: string) => /<title>([^<]*)<\/title>/i.exec(html)?.[1]?.trim() || null;
/** An answer's body as one line, cut at `max` characters with a mark where it was cut. */
const excerpt = (body: string, max = 240) => {
  const flat = body.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max)}…` : flat;
};
const cell = (s: string) => s.replace(/\\/g, "\\\\").replace(/\|/g, "\\|");
const words = ["no", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine"];
const counted = (n: number, one: string, many = `${one}s`) => `${words[n] ?? n} ${n === 1 ? one : many}`;
const list = (items: readonly (string | number)[]) => (items.length < 2 ? items.join("") : `${items.slice(0, -1).join(", ")} and ${items.at(-1)}`);
const startsList = (ns: readonly number[]) => (ns.length === 1 ? `start ${ns[0]}` : `starts ${list(ns)}`);

/** A place the docs and the API disagree, as the report keeps it once its quotes are checked. */
export interface Disagreement {
  point: string;
  docs: { url: string; quote: string };
  api: { start: number; request: number; quote: string };
  starts: number[];
}

export interface Combined {
  title: string;
  summary: string;
  body: string;
  stuck: string[];
  results: StartResult[];
  /** Every payment the panel's wallet made for the panel, as the sealed report and step one list them. */
  payments?: Payment[];
}

const robots = (x: Exchange) => x.error === "blocked_host" && /robots\.txt/.test(x.detail ?? "");
/** The part of a stop's answer that matters: the start of the answer, or why a request was not sent. */
const mattersOf = (x: Exchange) => (x.status === null ? (robots(x) ? "the site's robots.txt asks general clients to stay off that path" : "") : x.body ? excerpt(x.body, 200) : x.asked[0] ? `asking ${x.asked[0]}` : "");

/**
 * The combined report, every part but the disagreements built from the starts' records. Identical answers are quoted
 * once and referred to after, so the report says nothing twice.
 */
export function combine({ product, docsUrl, endpoints, results, disagreements, models, placed }: { product: string; docsUrl: string; endpoints: readonly Endpoint[]; results: readonly StartResult[]; disagreements: readonly Disagreement[]; models: readonly string[]; placed: readonly Placed[] }): Combined {
  const total = results.length;
  const paidOk = results.filter((r) => r.paidCalls.succeeded > 0).map((r) => r.n);
  const most = Math.max(0, ...results.map((r) => r.reached.filter(Boolean).length));
  const nowhere = endpoints.map((e, i) => (results.some((r) => r.reached[i]) ? null : pathOf(e))).filter((e): e is string => e !== null);
  const share = models.map((m) => `${counted(results.filter((r) => r.model === m).length, "start")} on ${m}`);
  const summary = [
    `${capital(counted(total, "cold start"))} from the docs at ${docsUrl}: ${list(share)}.`,
    `${paidOk.length === total ? (total === 1 ? "It" : `All ${words[total] ?? total}`) : `${capital(words[paidOk.length] ?? String(paidOk.length))} of ${words[total] ?? total}`} made a successful paid call, and the most endpoints one start reached was ${most} of the ${endpoints.length} named.`,
    nowhere.length ? `No start reached ${list(nowhere)}.` : "",
  ]
    .filter(Boolean)
    .join(" ");

  // Stops the product caused, grouped where several starts met the same answer on the same endpoint.
  const groups: { endpoint: number; status: number | null; matters: string; at: { n: number; x: Exchange }[] }[] = [];
  for (const r of results)
    for (const s of r.stops) {
      if (s.kind !== "product") continue;
      const matters = mattersOf(s.at);
      const g = groups.find((g) => g.endpoint === s.endpoint && g.status === s.at.status && g.matters === matters);
      if (g) g.at.push({ n: r.n, x: s.at });
      else groups.push({ endpoint: s.endpoint, status: s.at.status, matters, at: [{ n: r.n, x: s.at }] });
    }
  const stopNo = new Map<string, number>();
  const stuck = groups.map((g, i) => {
    for (const a of g.at) stopNo.set(`${a.n}:${a.x.n}`, i + 1);
    const urls = [...new Set(g.at.map((a) => `${a.x.method} ${a.x.url}`))];
    return `${pathOf(endpoints[g.endpoint]!)}, ${startsList(g.at.map((a) => a.n))}: ${list(urls)} ${g.status === null ? "was not sent" : `answered ${g.status}`}${g.matters ? `: ${g.matters}` : ""}`;
  });

  const shown = new Map<string, string>();
  const answerOf = (r: StartResult, x: Exchange, label = `${r.n}.${x.n}`, final = true): string => {
    const stop = final ? stopNo.get(`${r.n}:${x.n}`) : undefined;
    if (stop) return `${x.status ?? "not sent"}, stop ${stop} in the list above`;
    if (x.status === null) return "not sent";
    if (x.status === 402 && !x.paid) return `402, asking ${x.asked.join("; ") || "for a payment"}${x.refused !== null ? "; not paid" : ""}`;
    const head = x.paid ? `${x.status} after paying ${x.paid.amount}${x.paid.tx ? ` (transaction ${x.paid.tx})` : ""}` : String(x.status);
    if (!x.body) return head;
    if (isHtml(x)) return `${head}, an HTML page${title(x.body) ? ` titled “${title(x.body)}”` : ""}`;
    const text = excerpt(x.body);
    const earlier = shown.get(text);
    if (earlier) return `${head}, the same answer as ${earlier}`;
    shown.set(text, label);
    return `${head}, ${x.contentType ?? "an answer"}: ${text}`;
  };

  const parts: string[] = ["## Result", "", "| Start | Model | Successful paid calls | Endpoints reached |", "| --- | --- | --- | --- |"];
  for (const r of results) parts.push(`| ${r.n} | ${r.model} | ${r.delivered ? r.paidCalls.succeeded : "no report"} | ${r.reached.filter(Boolean).length} of ${endpoints.length} |`);
  parts.push("", "| Endpoint | Reached in |", "| --- | --- |");
  for (const [i, e] of endpoints.entries()) {
    const ns = results.filter((r) => r.reached[i]).map((r) => r.n);
    parts.push(`| ${pathOf(e)} | ${ns.length ? startsList(ns) : "no start"} |`);
  }
  const total$ = placed.reduce((sum, p) => sum + BigInt(p.entry.amount), 0n);
  const byStatus = (status: Paid["status"]) => placed.filter((p) => p.entry.status === status).length;
  const statuses = [byStatus("settled") && `${byStatus("settled")} settled`, byStatus("unused") && `${byStatus("unused")} never used on chain`, byStatus("signed") && `${byStatus("signed")} signed and not yet seen on Base`].filter(Boolean);
  const cutPaid = placed.filter((p) => p.attempt !== null).length;
  parts.push("", placed.length ? `The starts made ${counted(placed.length, "payment")}, ${formatUnits(total$, 6)} USDC in all: ${list(statuses as string[])}${cutPaid ? `, ${counted(cutPaid, "payment")} of them in attempts that were run again` : ""}.` : "The starts made no payment.", "");

  /** The payments one attempt made, from the ledger, each beside the request it paid for where the record shows it. */
  const paymentsTable = (r: StartResult, attempt: string | null, exchanges: readonly Exchange[], prefix: string) => {
    const mine = placed.filter((p) => p.start === r.n && p.attempt === attempt);
    if (!mine.length) return;
    const byTx = new Map(exchanges.filter((x) => x.paid?.tx).map((x) => [x.paid!.tx!.toLowerCase(), `${prefix}.${x.n}`]));
    const byUrl = (url: string) => [...exchanges].reverse().find((x) => x.url === url && x.status === 402);
    parts.push("| For request | Paid to | Amount | Status | Transaction |", "| --- | --- | --- | --- | --- |");
    for (const { entry: e } of mine) {
      const at = e.tx && byTx.has(e.tx.toLowerCase()) ? byTx.get(e.tx.toLowerCase()) : byUrl(e.url) ? `${prefix}.${byUrl(e.url)!.n}` : "";
      const status = e.status === "signed" ? "signed, not yet seen on Base" : e.status === "unused" ? "never used on chain" : e.status;
      parts.push(`| ${at} | ${e.payee} | ${formatUnits(BigInt(e.amount), 6)} USDC on Base | ${status} | ${e.tx ?? ""} |`);
    }
    parts.push("");
  };

  for (const r of results) {
    parts.push(`## Start ${r.n}, on ${r.model}`, "");
    for (const a of r.attempts) {
      const prefix = `${r.n}${a.letter}`;
      parts.push(`### Start ${r.n}, attempt ${a.letter}`, "", a.cut ? `Start ${r.n}'s attempt ${a.letter} was interrupted and run again; its record goes as far as it got.` : `Start ${r.n}'s attempt ${a.letter} finished and was run again; this is its whole record.`, "");
      if (a.exchanges.length) {
        parts.push("| # | Request | Answer |", "| --- | --- | --- |");
        for (const x of a.exchanges) parts.push(`| ${prefix}.${x.n} | ${cell(`${x.method} ${x.url}`)} | ${cell(answerOf(r, x, `${prefix}.${x.n}`, false))} |`);
        parts.push("");
      }
      paymentsTable(r, a.letter, a.exchanges, prefix);
    }
    if (r.attempts.length) parts.push(`### Start ${r.n}, the attempt that finished`, "");
    if (!r.delivered) {
      parts.push(`Start ${r.n} ended without a report, so none of its requests is shown here.`, "");
      continue;
    }
    const got = endpoints.map((e, i) => (r.reached[i] ? pathOf(e) : null)).filter((e): e is string => e !== null);
    parts.push(`Start ${r.n} ${got.length ? `reached ${list(got)}` : "reached no endpoint"} in ${counted(r.exchanges.length, "request")}.`, "");
    if (r.exchanges.length) {
      parts.push("| # | Request | Answer |", "| --- | --- | --- |");
      for (const x of r.exchanges) parts.push(`| ${r.n}.${x.n} | ${cell(`${x.method} ${x.url}`)} | ${cell(answerOf(r, x))} |`);
      parts.push("");
    }
    paymentsTable(r, null, r.exchanges, String(r.n));
    for (const s of r.stops) {
      const name = pathOf(endpoints[s.endpoint]!);
      const at = s.kind === "untried" ? "" : `${r.n}.${s.at.n}`;
      if (s.kind === "untried") parts.push(`- ${name}: start ${r.n} made no request to it.`);
      else if (s.kind === "product") parts.push(`- ${name}: start ${r.n} stopped at request ${at}, stop ${stopNo.get(`${r.n}:${s.at.n}`)} in the list above.`);
      else if (s.kind === "unpaid") parts.push(`- ${name}: start ${r.n} stopped at request ${at}, a 402${/^[\d.]+ USDC on Base/.test(s.at.asked[0] ?? "") ? ` asking ${/^[\d.]+ USDC on Base/.exec(s.at.asked[0]!)![0]}` : ""} that it did not pay.`);
      else parts.push(`- ${name}: start ${r.n} stopped at request ${at}. The stop at request ${at} is ours, not the product's: ${s.why}.`);
    }
    if (r.stops.length) parts.push("");
  }

  parts.push("## Where the docs and the API disagree", "");
  if (!disagreements.length) parts.push("No place where the docs and the API disagree was found.", "");
  for (const [i, d] of disagreements.entries()) {
    const r = results.find((r) => r.n === d.api.start)!;
    const x = r.exchanges[d.api.request - 1]!;
    parts.push(`${i + 1}. ${d.point}`, `   - The docs, at ${d.docs.url}: “${d.docs.quote}”`, `   - The API, to ${x.method} ${x.url} (request ${r.n}.${x.n}, status ${x.status}): “${d.api.quote}”`, `   - Seen in ${startsList(d.starts)}, first at request ${r.n}.${x.n}.`);
  }
  return { title: `${product}: ${counted(total, "cold start")}`, summary, body: parts.join("\n").trim(), stuck, results: [...results], payments: paymentsOf(placed) };
}

const capital = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

/** The combined report as the team reads it: the summary, the body, then where the starts stopped. */
export function combinedMarkdown(c: Combined): string {
  const stuck = c.stuck.length ? c.stuck.map((s, i) => `${i + 1}. ${s}`) : ["No start was stopped by the product."];
  const [result, ...rest] = c.body.split(/\n(?=## Start 1,)/);
  return [`# ${c.title}`, "", c.summary, "", result!.trim(), "", "## Where the starts stopped", "", ...stuck, "", ...rest].join("\n").trim() + "\n";
}

/**
 * What the combined report may draw on: every start's record, earlier attempts included; the wallet's ledger of the
 * panel's payments, each and their sum; and the terms it was run on, which the report may name whether or not a start
 * met them: the docs, the endpoints, the networks paid on and the cap a payment was held to.
 */
export function evidenceFor(starts: readonly StartRun[], { docsUrl, endpoints, networks, caps, ledger = [] }: { docsUrl: string; endpoints: readonly Endpoint[]; networks: readonly number[]; caps: PanelCapsLike; ledger?: readonly Paid[] }): Evidence {
  const base = evidenceOf(starts.flatMap((s) => [...(s.attempts ?? []).flatMap((a) => a.transcript), ...(s.report?.transcript ?? [])]));
  const registry = chainRegistry({});
  const paid = ledger.map((e) => `${formatUnits(BigInt(e.amount), 6)} USDC to ${e.payee} ${e.tx ?? ""}`);
  const sum = `${formatUnits(ledger.reduce((t, e) => t + BigInt(e.amount), 0n), 6)} USDC in all`;
  const named = [docsUrl, ...endpoints.flatMap((e) => [`${e.method.toUpperCase()} ${e.url}`, pathOf(e)]), ...networks.map((id) => `eip155:${id} ${chainName(registry, id)}`), `${usdc(caps.perPayment)} a payment`, ...paid, sum].join("\n");
  const text = `${base.text}\n${named}`;
  const numbers = new Set(base.numbers);
  for (const n of named.match(/\d+(?:\.\d+)?/g) ?? []) numbers.add(n.includes(".") ? String(Number(n)) : BigInt(n).toString());
  return { requests: base.requests, text, folded: fold(text), numbers };
}

/** The desk's fact check on the combined report. Empty when it passes. */
export const checkCombined = (c: Combined, evidence: Evidence) => checkReport({ summary: c.summary, body: c.body, stuck: c.stuck }, evidence);

const fold = (text: string) => text.toLowerCase().replace(/[\s"'`‘’“”]+/g, "");

/** Why a disagreement cannot be kept as the model gave it, or null when each quote is where it says. */
export function unbacked(d: Disagreement, results: readonly StartResult[]): string | null {
  const r = results.find((r) => r.n === d.api.start);
  const x = r?.exchanges[d.api.request - 1];
  if (!x) return `start ${d.api.start} has no request ${d.api.request}`;
  const pages = results.flatMap((r) => r.exchanges).filter((p) => p.url === d.docs.url && p.body && ok(p.status));
  if (!pages.length) return `no start read ${d.docs.url} with a success`;
  const quote = fold(d.docs.quote.replace(/…|\.\.\./g, " "));
  if (!quote || !pages.some((p) => fold(isHtml(p) ? pageText(p.body!) : p.body!).includes(quote))) return `the docs at ${d.docs.url} do not say “${d.docs.quote}”`;
  const said = fold([x.body ?? "", ...x.asked].join("\n"));
  const api = fold(d.api.quote.replace(/…|\.\.\./g, " "));
  if (!api || !said.includes(api)) return `start ${r!.n}'s request ${x.n} was not answered “${d.api.quote}”`;
  if (!d.starts.length || d.starts.some((n) => !results.some((r) => r.n === n))) return "it names a start the panel does not have";
  return null;
}

const object = (properties: Record<string, unknown>) => ({ type: "object", properties, required: Object.keys(properties), additionalProperties: false });
/** The answer's shape as the API's structured output takes it: no bounds on its numbers, which zod's own schema would add. */
const SCHEMA = object({
  disagreements: {
    type: "array",
    items: object({
      point: { type: "string" },
      docs: object({ url: { type: "string" }, quote: { type: "string" } }),
      api: object({ start: { type: "integer" }, request: { type: "integer" }, quote: { type: "string" } }),
      starts: { type: "array", items: { type: "integer" } },
    }),
  },
});

const ANSWER = z.object({
  disagreements: z.array(
    z.object({
      point: z.string().min(10).max(300),
      docs: z.object({ url: z.string(), quote: z.string().min(3).max(400) }),
      api: z.object({ start: z.number().int(), request: z.number().int(), quote: z.string().min(3).max(400) }),
      starts: z.array(z.number().int()).min(1),
    }),
  ),
});

const SYSTEM = `You compare a product's public docs with what its API answered, across several cold starts by an agent that used the product as a new customer would. You read the docs pages and the answers each start recorded, and the reports each start wrote.

List each place where the docs and the API disagree: the docs say one thing, and the API asks for, answers or charges another. For each give:
- point: one plain sentence naming the difference for the product's team, in the product's own names. No URLs, no addresses, no judgement of the team, nothing about the agent, its runs, its wallet or its instructions.
- docs: the docs page's address exactly as listed, and a quote copied word for word from that page's text as listed: what the docs say.
- api: the start and the request number of one answer that shows the difference, and a quote copied word for word from that answer or from what its 402 asked.
- starts: every start whose own requests met the same difference.

Quote whole sentences from a page, and from an answer a whole field with its value, or the whole answer when it is short; never cut a quote inside a word or a value. A difference found by several starts is listed once. A request the agent got wrong where the docs were right is not a disagreement. If the docs leave something out that the API needs, quote what the docs do say about that call. Leave out anything you cannot quote from both sides. An empty list is a fine answer.`;

/** The part of `client.beta.messages` the disagreements need. */
export interface ModelApi {
  create(params: MessageCreateParamsNonStreaming, options?: { signal?: AbortSignal; timeout?: number; maxRetries?: number }): Promise<BetaMessage>;
}

/** What the model reads: the docs pages and the answers, numbered as the report numbers them, and the starts' own reports. */
export function promptOf(results: readonly StartResult[], starts: readonly StartRun[], limit = 400_000): string {
  const pages = new Map<string, string>();
  const answers: string[] = [];
  for (const r of results)
    for (const x of r.exchanges) {
      if (x.body && isHtml(x) && ok(x.status) && !pages.has(x.url)) pages.set(x.url, pageText(x.body).slice(0, 40_000));
      else if (!isHtml(x)) answers.push(`[start ${r.n}, request ${x.n}] ${x.method} ${x.url} -> ${x.status ?? `not answered (${x.error})`}${x.paid ? `, after a payment of ${x.paid.amount}` : ""}${x.asked.length ? `\n402 asked: ${x.asked.join("; ")}` : ""}${x.body ? `\n${x.body.slice(0, 4_000)}` : ""}`);
    }
  const reports = starts.filter((s) => s.report).map((s) => `[start ${s.n}'s own report]\n${s.report!.deliverable.summary}\n${s.report!.deliverable.body}\n${s.report!.deliverable.stuck.map((l) => `- ${l}`).join("\n")}`);
  const text = ["# Docs pages", ...[...pages].map(([url, t]) => `[page ${url}]\n${t}`), "", "# Answers", ...answers, "", "# The starts' own reports", ...reports].join("\n\n");
  return text.length > limit ? `${text.slice(0, limit)}\n[the rest is left out for length]` : text;
}

/**
 * The places the docs and the API disagree, as the model finds them, each kept only when both quotes are where they
 * say. Anything it gave that does not hold is sent back once with the reasons; what still does not hold is dropped and
 * returned beside the rest. `spend` is told what each call cost.
 */
export async function disagreementsOf({ api, model, results, starts, spend }: { api: ModelApi; model: string; results: readonly StartResult[]; starts: readonly StartRun[]; spend: (nanos: number) => void }): Promise<{ kept: Disagreement[]; dropped: { item: Disagreement; why: string }[] }> {
  const messages: MessageCreateParamsNonStreaming["messages"] = [{ role: "user", content: promptOf(results, starts) }];
  let dropped: { item: Disagreement; why: string }[] = [];
  for (let attempt = 1; attempt <= 2; attempt++) {
    const message = await api.create({ model, max_tokens: 16_000, system: SYSTEM, messages, thinking: { type: "adaptive" }, output_config: { effort: "medium", format: { type: "json_schema", schema: SCHEMA } } } as MessageCreateParamsNonStreaming, { timeout: 300_000, maxRetries: 1 });
    if (message.usage) spend(usageOf(message, model).costNanos);
    const text = message.content.flatMap((b) => (b.type === "text" ? [b.text] : [])).join("");
    const parsed = (() => {
      try {
        return ANSWER.safeParse(JSON.parse(text));
      } catch {
        return null;
      }
    })();
    if (!parsed?.success) {
      if (attempt === 2) return { kept: [], dropped };
      messages.push({ role: "assistant", content: text || "(nothing)" }, { role: "user", content: "That was not the JSON asked for. Answer again with the JSON only." });
      continue;
    }
    const items = parsed.data.disagreements.map((d) => ({ ...d, starts: [...new Set(d.starts)].sort((a, b) => a - b) }));
    const checked = items.map((item) => ({ item, why: unbacked(item, results) }));
    dropped = checked.filter((c) => c.why !== null).map((c) => ({ item: c.item, why: c.why! }));
    if (!dropped.length || attempt === 2) return { kept: checked.filter((c) => c.why === null).map((c) => c.item), dropped };
    messages.push({ role: "assistant", content: text }, { role: "user", content: `These do not hold, so each would be dropped: ${dropped.map((d, i) => `(${i + 1}) "${d.item.point}": ${d.why}`).join("; ")}. Fix each one by quoting word for word from the page or answer you name, or leave it out, and answer with the whole list again.` });
  }
  return { kept: [], dropped };
}
