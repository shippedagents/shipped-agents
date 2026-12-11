// A commissioned run's report as its product's team reads it, written by the desk from the run's record: every request
// in order with what came back, each payment once on the line of the request it paid for, and where the run stopped
// when it did not get as far as its brief asks. The agent's own words are its summary and its findings, each finding
// tied to the requests it rests on. The desk renders the report with this module, and a reader re-renders it with the
// same version of it to check that the desk's parts say what the record holds. No Node-only import, for readers in a
// browser.
import { exchangesOf } from "./exchanges.ts";
import type { Line, Step } from "./lines.ts";
import { exchangesOf as exchangesOfV1 } from "./runreport/v1/exchanges.ts";
import { agentText, maskerOf, quoted, renderV1 } from "./runreport/v1/render.ts";
import { offerName, otherWays, passedOver, renderV2, tried, unpaidText, unpaidWhy, whyClause } from "./runreport/v2/render.ts";
import { shown as shownV1 } from "./runreport/v1/shown.ts";

/** The renderer version this module writes. What a version writes never changes: a change is a new version. */
export const RUN_REPORT_FORMAT = "shipped-agents/run-report/v2";
/** The versions before it, which a reader still re-renders by the version a report names. */
export const RUN_REPORT_V1 = "shipped-agents/run-report/v1";

export interface Finding {
  title: string;
  text: string;
  requests: number[];
  /** It made the run go around something. */
  detour: boolean;
  guess: boolean;
  /** Passages it rests on, copied word for word from its requests. */
  support: { request: number; text: string }[];
}

/**
 * Why the run stopped, as the desk reads it from the record. The run's own: its wallet, the networks, tokens, schemes
 * or terms it pays in, its caps, the agent's own limit on a call, a payee it does not pay, its paying key, its time.
 * The product's: its robots.txt, or its host not answering.
 */
export type StopWhy = "funds" | "network" | "token" | "scheme" | "terms" | "call_cap" | "task_cap" | "day_cap" | "probe" | "payee" | "signer" | "time" | "robots" | "no_answer";

export interface Stop {
  request: number;
  /** The finding that explains the stop, when the product stopped the run. */
  finding: Finding | null;
  why: StopWhy | null;
}

/**
 * How a payment stood when the report was made, read from its authorization's state on its chain: settled, or used
 * with no transaction found (both final); seen used at the latest block and not yet final; signed and not seen used;
 * expired unused; never sent. A plain transfer is settled, signed (sent, not yet in a block) or expired (failed).
 */
export interface Standing {
  state: "settled" | "used" | "seen" | "signed" | "expired" | "unsent";
  /** The transaction the chain shows using the authorization, or a transfer's own. */
  tx: string | null;
  /** The transaction the seller named, when it named one. */
  named: string | null;
  /** The seller's own words, when its answer to the payment reported a failure. */
  seller: string | null;
}

/**
 * The editing pass, when the desk ran it: the agent's summary and each finding's text as the desk took them and as the
 * edit gave them back (findings numbered with the stops' own first), whether the edit was kept, why not, and in how
 * many calls. The report's text never mentions it; the client sees it here.
 */
export interface ReportEdit {
  model: string;
  before: { summary: string; findings: string[] };
  after: { summary: string; findings: string[] } | null;
  kept: boolean;
  why: string | null;
  tries: number;
}

export interface RunPart {
  format: string;
  /** Whether the run did what its brief asks, and the requests whose answers show what it reached. */
  result: { reached: "yes" | "partly" | "no"; requests: number[] };
  stops: Stop[];
  /** The findings the report shows: the stops' findings and those left out are not among them. */
  findings: Finding[];
  /**
   * Each of the deliverable's payments, by its place there: the request it paid for, how the desk writes it, how it
   * stood, and whether it was a signed authorization or a plain transfer, as the ledger has it.
   */
  payments: { payment: number; request: number | null; amount: string; chain: string; kind: "x402" | "transfer"; standing: Standing }[];
  /** What the desk dropped to take the report at the end of the run (citations outside the record, overlong parts), for the client. */
  dropped?: string[];
  /** Text the agent gave in a field the report does not take, kept for the client as it was, not rendered. */
  unrendered?: string;
  /** Findings left out of the report after it came back once, whole, with why and the passage that showed it. */
  withheld: { finding: Finding; why: string; passage: { request: number; text: string } | null }[];
  /** The editing pass, when the desk ran one. */
  edit?: ReportEdit;
  /** How the desk checked the report before it took it. */
  check: {
    sentBack: boolean;
    code: "passed" | "found";
    /** `coverage`: whether the reading read the report in full, in part (one half of its findings) or not at all. */
    reading: { readings: number; model: string | null; outcome: "passed" | "found" | "not_run"; why: string | null; coverage?: "full" | "part" | "none" };
    /** "desk" when the agent's summary was left out and the desk wrote one from the record. */
    summary: "written" | "desk";
  };
}

/** A payment as the deliverable lists it: its ledger entry at delivery. */
export interface PaymentLike {
  amount: string;
  asset: string;
  chainId: number;
  to: string;
  tx: string | null;
  status: string;
}

type Lines = readonly (Step | Line)[];

const same = (a: string | null | undefined, b: string | null | undefined) => Boolean(a && b && a.toLowerCase() === b.toLowerCase());

/** Each version this module renders, by the format a run part names. Each is frozen: a change is a new version. */
const RENDERERS: Record<string, { render: typeof renderV1; exchangesOf: typeof exchangesOfV1 }> = {
  [RUN_REPORT_V1]: { render: renderV1, exchangesOf: exchangesOfV1 },
  [RUN_REPORT_FORMAT]: { render: renderV2, exchangesOf: exchangesOfV1 },
};

/** The report's body below its summary, and its stuck list, as the version the part names renders them. */
export function renderRun(record: Lines, payments: readonly PaymentLike[], part: RunPart): { body: string; stuck: string[] } {
  const version = RENDERERS[part.format];
  if (!version) throw new Error(`No renderer for ${part.format}.`);
  return version.render(record, payments, part);
}

/**
 * Why the run did not pay each 402 it did not pay, by request, as the desk knows it: what its wallet held, a cap, the
 * networks, tokens, schemes or terms it pays in, or the run's own reason when it gave one.
 */
export function notPaid(record: Lines): Map<number, string> {
  const out = new Map<number, string>();
  for (const x of exchangesOfV1(record)) {
    if (x.request === null || x.paid) continue;
    const said = unpaidText(x);
    if (said) out.set(x.request, said);
  }
  return out;
}

/**
 * The desk's list of a run's requests as its report renders it, each 402 the run did not pay followed by why: the list
 * a reading of the report is given, and what a request's line holds when a passage is placed.
 */
export function requestList(record: Lines, result: RunPart["result"] = { reached: "no", requests: [] }): string {
  const part = { format: RUN_REPORT_FORMAT, result, stops: [], findings: [], payments: [], withheld: [], check: { sentBack: false, code: "passed", reading: { readings: 0, model: null, outcome: "not_run", why: null }, summary: "written" } } as RunPart;
  const { body } = renderRun(record, [], part);
  const at = body.indexOf("## Requests, in order");
  const list = at === -1 ? body : body.slice(at);
  const why = notPaid(record);
  return list.replace(/^(\d+)\. (.*)$/gm, (line, n: string) => (why.has(Number(n)) && line.endsWith("Not paid.") ? `${line} ${why.get(Number(n))}` : line));
}

/** Each request's own entry in the desk's list, by request: its line and, for a paid one, the lines under it. */
export function requestEntries(record: Lines): Map<number, string> {
  const out = new Map<number, string>();
  for (const entry of requestList(record).split(/\n(?=\d+\. )/)) {
    const n = /^(\d+)\. /.exec(entry)?.[1];
    if (n) out.set(Number(n), entry);
  }
  return out;
}

/** What masks credentials in the team's text, the agent's summary and findings included, as the report masks them. */
export const maskerFor = (record: Lines) => maskerOf(exchangesOfV1(record));

/** The agent's own words as a Markdown body takes them: masked, on one line, nothing in them read as markup. */
export function agentWords(record: Lines): (text: string) => string {
  const mask = maskerFor(record);
  return (text) => agentText(text, mask);
}

/**
 * The agent's summary as plain text, for the public envelope and any page that shows it as text: masked, on one line,
 * controls written out, and its Markdown taken down to the words it marks (a link to its text, an image to its alt,
 * code and emphasis to their content, tags and heading marks gone).
 */
export function summaryWords(record: Lines): (text: string) => string {
  const mask = maskerFor(record);
  return (text) =>
    shownV1(
      mask(text)
        .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
        .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
        .replace(/<[^>]*>/g, " ")
        .replace(/(^|\s)#{1,6}\s+/g, "$1")
        .replace(/(\*\*|__|`+)(.*?)\1/g, "$2")
        .replace(/\s+/g, " ")
        .trim(),
    );
}

const NUMBER_WORDS = ["no", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten"];
const counted = (n: number, word: string) => `${NUMBER_WORDS[n] ?? String(n)} ${word}${n === 1 ? "" : "s"}`;
const listed = (items: readonly string[]) => (items.length < 2 ? items.join("") : `${items.slice(0, -1).join(", ")} and ${items.at(-1)}`);

/**
 * The summary the desk writes from the record when the agent's is left out: the result first, as a person would say
 * it, then the request it rests on, how far it got and why it stopped, in one or two sentences. It goes on the public
 * envelope, so its request is masked and quoted like every other.
 */
export function fallbackSummary(record: Lines, part: Pick<RunPart, "result" | "stops">): string {
  const mask = maskerFor(record);
  const numbered = new Map(exchangesOfV1(record).flatMap((x) => (x.request === null ? [] : [[x.request, x] as const])));
  const call = (x: { method: string; url: string }) => {
    let target = x.url;
    try {
      const url = new URL(x.url);
      target = `${url.pathname}${url.search}`;
    } catch {}
    return quoted(`${x.method} ${mask(target)}`, "code");
  };
  const answered = (x: ReturnType<typeof exchangesOfV1>[number]) => {
    if (x.error === "blocked_host") return "was not sent: the site's robots.txt asks general clients to stay off it";
    if (x.status === null) return "got no answer";
    let code: unknown = null;
    try {
      code = (JSON.parse(x.body ?? "") as { error?: unknown }).error;
    } catch {}
    return `answered ${x.status}${typeof code === "string" && /^[\w.-]{1,40}$/.test(code) ? ` with ${quoted(code, "code")}` : ""}`;
  };
  // Where the run stopped: its first stop, or else the last request it made.
  const stop = [...part.stops].sort((a, b) => a.request - b.request)[0];
  const at = stop ? numbered.get(stop.request) : [...numbered.values()].at(-1);
  if (part.result.reached === "yes") {
    const x = numbered.get(part.result.requests.at(-1) ?? -1);
    if (x?.paid && x.paid.units === "0") return `The call succeeded at no charge: ${call(x)} offered a free call on ${quoted(x.paid.chain)}, the run took it, and it answered ${x.status}.${passedOver(x) ? " The paid offers were not tried." : ""}`;
    if (x?.paid) return `The paid call succeeded: ${call(x)} asked ${quoted(x.paid.amount)} on ${quoted(x.paid.chain)}, was paid, and answered ${x.status}.`;
    if (x) return `The run did what the brief asks: ${call(x)} ${answered(x)}.`;
  }
  // A 402 the run did not pay: the run reached the paid call, said in one sentence, partly reached or not, with what
  // the 402 asked, how many other x402 offers it made (as the stop section names them) and why the run did not pay. The
  // count is of the x402 offers the desk reads; an answer may name ways to pay by other protocols, which it does not.
  if (at && at.status === 402 && !at.paid && at.offers.length) {
    const others = otherWays(at);
    const why = unpaidWhy(at);
    const reason = why ? whyClause(why, at) : null;
    return `The run reached the paid call and did not pay it: ${call(at)} answered 402 asking ${offerName(tried(at)!, at)}${others ? `, with ${counted(others, "other x402 offer")}` : ""}${reason ? `, and ${reason}` : ""}.`;
  }
  // Stopped anywhere else: what it reached, when partly, then where it stopped.
  const reached = part.result.reached === "partly" ? part.result.requests.flatMap((n) => (n === at?.request ? [] : (numbered.get(n) ?? []))) : [];
  const partly = reached.length ? `The run reached part of what the brief asks: ${listed(reached.map((x) => `${call(x)} ${answered(x)}`))}.` : null;
  const stopped = at ? `${partly ? "It" : "The run"} stopped before any payment was asked: ${call(at)} ${answered(at)}.` : null;
  const lines = [partly, stopped].filter((t): t is string => t !== null);
  return lines.length ? lines.join(" ") : "The run made no request to the product.";
}

/** The requests whose answers the record holds only in part, by number. */
export const heldInPart = (record: Lines) => exchangesOf(record).filter((x) => x.request !== null && x.truncated).map((x) => x.request!);

/** The ledger status a payment's standing belongs with. */
const STATUSES: Record<Standing["state"], string[]> = { settled: ["settled"], used: ["used"], seen: ["sent"], signed: ["sent", "pending"], expired: ["failed"], unsent: ["failed"] };

/**
 * Whether the desk's parts of a run's report (its request list, payments and stops) say what its record holds: its
 * body and stuck list are what the version that wrote them makes of the record and the run part, and each payment is
 * the one its request's result records, with the transaction the seller named and the seller's own words as that
 * result has them. Null when this module has no such version, so it cannot re-render the report; otherwise the
 * differences found.
 */
export function checkRun(deliverable: { body: string; stuck: readonly string[]; payments: readonly PaymentLike[]; run: RunPart }, record: Lines): string[] | null {
  const part = deliverable.run;
  const version = RENDERERS[part.format];
  if (!version) return null;
  const problems: string[] = [];
  const rendered = version.render(record, deliverable.payments, part);
  if (rendered.body !== deliverable.body) problems.push("Its body is not the one the desk renders from the record.");
  if (rendered.stuck.length !== deliverable.stuck.length || rendered.stuck.some((s, i) => s !== deliverable.stuck[i])) problems.push("Its stuck list is not the one its findings and stops give.");
  const exchanges = version.exchangesOf(record);
  const listed = part.payments.map((p) => p.payment).sort((a, b) => a - b);
  if (listed.length !== deliverable.payments.length || listed.some((p, i) => p !== i)) problems.push("Its payments are not each listed once against the record.");
  for (const p of part.payments) {
    const payment = deliverable.payments[p.payment];
    if (!payment) continue;
    const standsRight = STATUSES[p.standing.state].includes(payment.status) && (p.standing.state !== "settled" || same(p.standing.tx, payment.tx));
    if (!standsRight) problems.push(`Payment ${p.payment + 1} stands otherwise in the ledger than the report says.`);
    if (p.request === null) continue;
    const paid = exchanges.find((x) => x.request === p.request)?.paid;
    const matches = paid && same(paid.to, payment.to) && (paid.units === undefined || paid.units === payment.amount) && (paid.asset === undefined || same(paid.asset, payment.asset)) && paid.amount === p.amount && paid.chain === p.chain;
    if (!matches) problems.push(`Payment ${p.payment + 1} is not the one request ${p.request}'s result records.`);
    if (paid && p.standing.named !== null && !same(p.standing.named, paid.tx)) problems.push(`Payment ${p.payment + 1}: the seller did not name that transaction in request ${p.request}'s result.`);
    if (paid && (p.standing.seller ?? null) !== (paid.reason ?? null)) problems.push(`Payment ${p.payment + 1}: the seller's words are not the ones request ${p.request}'s result records.`);
  }
  for (const n of [...part.result.requests, ...part.stops.map((s) => s.request), ...part.findings.flatMap((f) => f.requests)]) {
    if (!exchanges.some((x) => x.request === n)) problems.push(`It cites request ${n}, which the record does not have.`);
  }
  return [...new Set(problems)];
}
