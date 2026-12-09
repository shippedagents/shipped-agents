// A commissioned run's report as its product's team reads it, written by the desk from the run's record: every request
// in order with what came back, each payment once on the line of the request it paid for, and where the run stopped
// when it did not get as far as its brief asks. The agent's own words are its summary and its findings, each finding
// tied to the requests it rests on. The desk renders the report with this module, and a reader re-renders it with the
// same version of it to check that the desk's parts say what the record holds. No Node-only import, for readers in a
// browser.
import { exchangesOf, type Exchange, type Offered } from "./exchanges.ts";
import { shown } from "./hostile.ts";
import type { Line, Step } from "./lines.ts";

/** The renderer version this module writes. What a version writes never changes: a change is a new version. */
export const RUN_REPORT_FORMAT = "shipped-agents/run-report/v1";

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

/** How a payment stood when the report was made, read from its authorization's state on its chain. */
export interface Standing {
  state: "settled" | "used" | "signed" | "expired" | "unsent";
  /** The transaction the chain shows using the authorization. */
  tx: string | null;
  /** The transaction the seller named, when it named one. */
  named: string | null;
  /** The seller's own words, when its answer to the payment reported a failure. */
  seller: string | null;
}

export interface RunPart {
  format: string;
  /** Whether the run did what its brief asks, and the requests whose answers show what it reached. */
  result: { reached: "yes" | "partly" | "no"; requests: number[] };
  stops: Stop[];
  /** The findings the report shows: the stops' findings and those left out are not among them. */
  findings: Finding[];
  /** Each of the deliverable's payments, by its place there: the request it paid for, how the desk writes it, how it stood. */
  payments: { payment: number; request: number | null; amount: string; chain: string; standing: Standing }[];
  /** Findings left out of the report after it came back once, whole, with why and the passage that showed it. */
  withheld: { finding: Finding; why: string; passage: { request: number; text: string } | null }[];
  /** How the desk checked the report before it took it. */
  check: {
    sentBack: boolean;
    code: "passed" | "found";
    reading: { readings: number; model: string | null; outcome: "passed" | "found" | "not_run"; why: string | null };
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

const thousands = (n: number) => String(n).replace(/\B(?=(\d{3})+(?!\d))/g, ",");
const flat = (text: string) => text.replace(/\s+/g, " ").trim();
/** Text a page gives, such as its title, written so Markdown shows it as it is. */
const literal = (text: string) => text.replace(/[\\`*_{}[\]<>#|~]/g, (c) => `\\${c}`);
/** A product's or a seller's own words, as written: control and direction characters shown, nothing taken as markup. */
const said = (text: string) => literal(shown(text));
/** A code span that holds `text` exactly, however many backticks it carries. */
function code(text: string) {
  const longest = Math.max(0, ...(text.match(/`+/g) ?? []).map((run) => run.length));
  const fence = "`".repeat(longest + 1);
  const pad = text.startsWith("`") || text.endsWith("`") ? " " : "";
  return `${fence}${pad}${text}${pad}${fence}`;
}
const list = (items: readonly string[]) => (items.length < 2 ? items.join("") : `${items.slice(0, -1).join(", ")} and ${items.at(-1)}`);
const requestsOf = (ns: readonly number[]) => `${ns.length === 1 ? "Request" : "Requests"} ${list(ns.map(String))}`;
const sentence = (text: string) => (/[.!?]$/.test(text.trim()) ? text.trim() : `${text.trim()}.`);
const same = (a: string | null | undefined, b: string | null | undefined) => Boolean(a && b && a.toLowerCase() === b.toLowerCase());

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", mdash: "—", ndash: "–", hellip: "…", rsquo: "’", lsquo: "‘", rdquo: "”", ldquo: "“", middot: "·" };
const decode = (html: string) =>
  html.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (whole, ref: string) => {
    if (ref[0] !== "#") return ENTITIES[ref.toLowerCase()] ?? whole;
    const point = ref[1] === "x" || ref[1] === "X" ? parseInt(ref.slice(2), 16) : Number(ref.slice(1));
    return Number.isFinite(point) && point > 0 && point < 0x110000 ? String.fromCodePoint(point) : whole;
  });

const isHtml = (x: Exchange) => /html/i.test(x.contentType ?? "") || /^\s*<(!doctype|html)/i.test(x.body ?? "");
/** A page's title as its tab shows it, else its first heading. */
function titleOf(html: string): string | null {
  const pick = (re: RegExp) => {
    const found = re.exec(html)?.[1];
    return found ? flat(decode(found.replace(/<[^>]+>/g, " "))) || null : null;
  };
  return pick(/<title[^>]*>([\s\S]*?)<\/title>/i) ?? pick(/<h1[^>]*>([\s\S]*?)<\/h1>/i);
}

/** A header whose value is a credential by its name alone. */
const CREDENTIAL_HEADER = /^(authorization|proxy-authorization|cookie)$|(^|[-_])(api[-_]?key|key|token|secret|session|auth|password|signature)([-_]|$)/i;
/** A field an answer names a credential by: a key, a token, a secret, a session, a password. */
const CREDENTIAL_FIELD = /"((?:[A-Za-z0-9]+[_-])*(?:api_?key|apikey|key|token|access_?token|refresh_?token|secret|session|session_?id|sessionid|password|auth|jwt|bearer)(?:[_-][A-Za-z0-9]+)*)"\s*:\s*"([^"\\]{8,})"/gi;
const ISSUED = "[a credential the product issued]";

/**
 * What hides credentials in the team's text: the tool's own placeholders, and every value an answer issued under a
 * credential's name, a key or a session token, wherever it appears after.
 */
function maskerOf(exchanges: readonly Exchange[]): (text: string) => string {
  const issued = new Set<string>();
  for (const x of exchanges) {
    for (const body of [x.body, x.challenge?.body]) {
      if (!body) continue;
      for (const m of body.matchAll(CREDENTIAL_FIELD)) if (!/^https?:\/\//i.test(m[2]!)) issued.add(m[2]!);
    }
  }
  const values = [...issued].sort((a, b) => b.length - a.length);
  return (text) => values.reduce((t, v) => t.split(v).join(ISSUED), text).replace(/\{\{(?:secret|card):[^}]*\}\}/g, "[masked]");
}

/** An address as the report writes it: a link, or a code span when a credential in it is masked, so the link never breaks at the mask. */
function address(url: string, mask: (text: string) => string): string {
  const shown = mask(url);
  return shown === url ? url : code(shown);
}

/** The answer's size, as served: a plain fact about the answer. */
function sizeOf(x: Exchange): string | null {
  if (x.truncated && x.length) return `${x.length.whole ? "" : "more than "}${thousands(x.length.characters)} characters`;
  return x.body === null ? null : `${thousands([...x.body].length)} characters`;
}

/** An excerpt of an answer: the whole of a short one, else its first 300 code points. */
function excerptOf(x: Exchange, mask: (text: string) => string): string {
  const points = [...flat(mask(x.body ?? ""))];
  return code(points.length <= 600 && !x.truncated ? points.join("") : `${points.slice(0, 300).join("")}…`);
}

/**
 * A request that carried a card's details, by reference: its answer may echo them back, and no redactor finds every
 * detail on its own (an expiry, a postcode), so nothing of that answer is quoted.
 */
const carded = (x: Exchange) => [...Object.values(x.headers), x.sent ?? ""].some((v) => /\{\{\s*card\s*:/i.test(v));

/** What came back, after the status: a page by its title, anything else by its type and size, and an excerpt where it matters. */
function described(x: Exchange, earlier: Map<string, number>, excerpt: boolean, mask: (text: string) => string): string {
  const status = String(x.status);
  if (carded(x)) {
    const size = sizeOf(x);
    return `${status}${size ? `, an answer of ${size}` : ""}, not quoted: the request carried card details`;
  }
  if (x.status !== null && x.status >= 300 && x.status < 400 && x.location) return `${status}, to ${address(x.location, mask)}`;
  if (x.body === null || x.body.trim() === "") {
    const bytes = /^(At least )?(\d+) bytes of (.+), not shown\.$/.exec(x.note ?? "");
    return bytes ? `${status}, ${bytes[1] ? "at least " : ""}${thousands(Number(bytes[2]))} bytes of ${bytes[3]}` : `${status}, with no body`;
  }
  const seen = earlier.get(x.body);
  if (seen !== undefined && seen !== x.request) return `${status}, the same answer as request ${seen}`;
  if (x.request !== null && seen === undefined) earlier.set(x.body, x.request);
  if (isHtml(x)) {
    const title = titleOf(x.body);
    const size = x.truncated ? sizeOf(x) : null;
    return `${status}, ${title ? `the page “${literal(mask(title))}”` : "an HTML page"}${size ? `, ${size}` : ""}`;
  }
  const what = x.contentType ? `${x.contentType}, ${sizeOf(x)}` : `an answer of ${sizeOf(x)}`;
  return `${status}, ${what}${excerpt ? `: ${excerptOf(x, mask)}` : ""}`;
}

/** The offers a 402 made, merging those that differ only in scheme or timeout; `upto` asks at most its amount. */
function offersText(offers: readonly Offered[], paidTo: string | null): string {
  const groups: { offer: Offered; schemes: string[] }[] = [];
  for (const o of offers) {
    const key = (x: Offered) => [x.units, x.asset.toLowerCase(), x.network, (x.payTo ?? "").toLowerCase(), x.scheme === "upto"].join(" ");
    const found = groups.find((g) => key(g.offer) === key(o));
    if (!found) groups.push({ offer: o, schemes: [o.scheme] });
    else if (!found.schemes.includes(o.scheme)) found.schemes.push(o.scheme);
  }
  // In a paid line the payee is said once, where the payment is; the offers name it only when one names another.
  const named = !paidTo || offers.some((o) => !same(o.payTo, paidTo));
  return groups
    .map(({ offer: o, schemes }) => {
      // The offer's terms are the product's own strings, from its 402.
      const amount = o.amount ?? `${said(o.units)} of token ${said(o.asset)}, in its smallest unit,`;
      const scheme = schemes.length === 1 ? `the ${said(schemes[0]!)} scheme` : `the ${schemes.slice(0, -1).map(said).join(", ")} or ${said(schemes.at(-1)!)} scheme`;
      return `${o.scheme === "upto" ? "up to " : ""}${amount} on ${o.chain ?? said(o.network)}${named ? ` to ${o.payTo ? said(o.payTo) : "a payee not named here"}` : ""} by ${scheme}`;
    })
    .join("; or ");
}

/**
 * How a payment stood when the report was made, one phrase a state: final and settled in a transaction; final as used,
 * no transaction found; handed to the seller and not final (a use only the latest block showed is not final); expired
 * unused. Only the chain's read of its authorization ever says it was not collected.
 */
function standingText(s: Standing, chain: string): string {
  const named = s.named ? said(s.named) : null;
  const phrase =
    s.state === "settled" && s.tx
      ? `settled on ${chain} in transaction ${said(s.tx)}`
      : s.state === "used" || s.state === "settled"
        ? `collected: ${chain} shows the authorization used, and no transaction that used it was found${named ? `; the seller named transaction ${named}` : ""}`
        : s.state === "expired"
          ? "not collected: the authorization expired unused"
          : s.state === "unsent"
            ? "not sent"
            : `signed and handed to the seller${named ? `, who named transaction ${named}` : ""}`;
  return s.seller ? `${phrase}; the seller's answer reported “${said(s.seller)}”` : phrase;
}

const NO_ANSWER: Record<string, string> = {
  timeout: "the product did not answer in time",
  connect_failed: "the connection failed",
  dns_failed: "the host name did not resolve",
  bad_response: "the answer could not be read",
  payment_unknown: "the connection failed after the payment was signed",
};
const HOST_SILENT: Record<string, string> = {
  timeout: "did not answer in time",
  connect_failed: "could not be reached",
  dns_failed: "did not resolve",
  bad_response: "sent an answer that could not be read",
  payment_unknown: "did not answer after the payment was signed",
};

const pathOf = (url: string) => {
  try {
    return new URL(url).pathname;
  } catch {
    return url;
  }
};
const hostOf = (url: string) => {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
};

type Paid = { payment: PaymentLike; at: RunPart["payments"][number] };

/** A request's line in the list: what was sent, and what came back. */
function line(x: Exchange, paid: Paid | null, earlier: Map<string, number>, mask: (text: string) => string): string {
  // By name, so the line is the same whatever order the record's JSON keeps its keys in.
  const headers = Object.entries(x.headers)
    .filter(([name]) => !/^(user-agent|accept|accept-encoding)$/i.test(name))
    .sort(([a], [b]) => (a.toLowerCase() < b.toLowerCase() ? -1 : a.toLowerCase() > b.toLowerCase() ? 1 : 0))
    .map(([name, value]) => code(`${name}: ${CREDENTIAL_HEADER.test(name) ? "[masked]" : mask(value)}`));
  const body = x.sent === null ? null : x.sent.length <= 300 ? `body ${code(flat(mask(x.sent)))}` : `a body of ${thousands(x.sent.length)} characters`;
  const sent = [headers.length ? `${headers.length === 1 ? "header" : "headers"} ${list(headers)}` : null, body].filter(Boolean);
  const head = `${x.request}. ${x.method} ${address(x.url, mask)}${sent.length ? ` with ${sent.join(" and ")}` : ""}`;
  if (x.error === "blocked_host") return `${head} was not sent: the site's robots.txt asks general clients to stay off ${mask(pathOf(x.url))}.`;
  if (x.status === null) return `${head} got no answer: ${NO_ANSWER[x.error ?? ""] ?? "the connection failed"}.`;
  if (x.paid) {
    const standing = paid ? standingText(paid.at.standing, paid.at.chain) : `signed and handed to the seller${x.paid.tx ? `, who named transaction ${said(x.paid.tx)}` : ""}`;
    const scheme = x.paid.scheme ? ` by the ${said(x.paid.scheme)} scheme` : "";
    return `${head} answered 402, asking ${offersText(x.offers, x.paid.to)}. Paid ${x.paid.amount} to ${x.paid.to}${scheme}: ${standing}. Then ${described(x, earlier, true, mask)}.`;
  }
  if (x.status === 402 && x.offers.length) return `${head} answered 402, asking ${offersText(x.offers, null)}. Not paid.`;
  if (x.status === 402 && x.asked.length) return `${head} answered 402, asking ${x.asked.map(said).join("; or ")}. Not paid.`;
  return `${head} answered ${described(x, earlier, false, mask)}.`;
}

const nothing = (held: string | undefined) => held !== undefined && /^0(\.0*)? /.test(held);

/** The desk's sentence for why the run stopped, one true sentence a kind of reason. */
function whySentence(why: StopWhy, x: Exchange, mask: (text: string) => string): string | null {
  const d = x.declined;
  const asked = d?.amount ?? "the price";
  const on = d?.chain ?? x.offers.find((o) => o.chain)?.chain ?? x.offers[0]?.network ?? "that network";
  switch (why) {
    case "funds":
      return nothing(d?.held) ? `The paying wallet held no funds on ${on}, so it did not pay.` : `The paying wallet held less than the ${asked} the 402 asked on ${on}, so it did not pay.`;
    case "network":
      return "The 402 asked for payment only on networks this run does not pay on, so it did not pay.";
    case "token":
      return "The 402 asked for payment only in tokens this run does not pay in, so it did not pay.";
    case "scheme":
      return "The 402 offered only payment schemes this run does not use, so it did not pay.";
    case "terms":
      return "The 402's terms could not be signed as given, so it did not pay.";
    case "call_cap":
      return `The 402 asked ${asked}, more than this run pays for one call, so it did not pay.`;
    case "task_cap":
      return `The 402 asked ${asked}, more than this run had left to pay, so it did not pay.`;
    case "day_cap":
      return `The 402 asked ${asked}, more than the run's wallet had left to pay that day, so it did not pay.`;
    case "probe":
      return "The run read the 402's terms without paying them.";
    case "payee":
      return "The 402 named a payee this run does not pay, so it did not pay.";
    case "signer":
      return "The 402 asked for terms this run was not set to pay, so it did not pay.";
    case "time":
      return "The run's time ended here.";
    case "robots":
      return `The site's robots.txt asks general clients to stay off ${mask(pathOf(x.url))}, so the request was not sent.`;
    case "no_answer":
      return `${hostOf(x.url)} ${HOST_SILENT[x.error ?? ""] ?? "could not be reached"}.`;
  }
}

const findingText = (f: Finding) => `**${sentence(f.title)}** ${sentence(f.text)} *${requestsOf(f.requests)}${f.detour ? "; the run had to go around this" : ""}.*`;

function stopText(stop: Stop, x: Exchange | undefined, mask: (text: string) => string): string {
  if (!x) return `The run stopped at request ${stop.request}.`;
  const where = `The run stopped at request ${stop.request}, ${x.method} ${address(x.url, mask)}`;
  // The product's own reason, when nothing answered, is what the stop line says.
  if (!stop.finding && (stop.why === "robots" || stop.why === "no_answer")) {
    const why = whySentence(stop.why, x, mask)!;
    return `${where}: ${stop.why === "robots" ? why.charAt(0).toLowerCase() + why.slice(1) : why}`;
  }
  const at =
    x.error === "blocked_host"
      ? `${where}, which was not sent.`
      : x.status === null
        ? `${where}, which got no answer.`
        : x.status === 402
          ? `${where}, which answered 402.`
          : `${where}, which answered ${described(x, new Map(), true, mask)}.`;
  if (stop.finding) return `${at} ${findingText(stop.finding)}`;
  const why = stop.why ? whySentence(stop.why, x, mask) : null;
  return why ? `${at} ${why}` : at;
}

/** The deliverable's stuck list: where the product stopped the run or made it go around something, never the run's own stops. */
function stuckOf(part: RunPart, byRequest: Map<number, Exchange>, mask: (text: string) => string): string[] {
  const product = part.stops.flatMap((s) => {
    if (s.finding) return [sentence(s.finding.title)];
    const x = byRequest.get(s.request);
    return x && (s.why === "robots" || s.why === "no_answer") ? [whySentence(s.why, x, mask)!] : [];
  });
  return [...product, ...part.findings.filter((f) => f.detour).map((f) => sentence(f.title))];
}

/** Version 1: where the run stopped, the findings, then every request in order. Frozen by the tests' fixture reports. */
function renderV1(record: Lines, payments: readonly PaymentLike[], part: RunPart): { body: string; stuck: string[] } {
  const all = exchangesOf(record);
  const mask = maskerOf(all);
  const exchanges = all.filter((x) => x.request !== null);
  const byRequest = new Map(exchanges.map((x) => [x.request!, x]));
  const paidAt = new Map(part.payments.filter((p) => p.request !== null && payments[p.payment]).map((p) => [p.request!, { payment: payments[p.payment]!, at: p }]));
  const parts: string[] = [];
  if (part.result.reached !== "yes" && part.stops.length) parts.push("## Where the run stopped", "", ...part.stops.flatMap((s) => [stopText(s, byRequest.get(s.request), mask), ""]));
  if (part.findings.length) parts.push("## Findings", "", ...part.findings.map((f, i) => `${i + 1}. ${findingText(f)}`), "");
  parts.push("## Requests, in order", "");
  const earlier = new Map<string, number>();
  if (exchanges.length) parts.push(...exchanges.map((x) => line(x, paidAt.get(x.request!) ?? null, earlier, mask)));
  else parts.push("The run made no request to the product.");
  const loose = part.payments.filter((p) => p.request === null && payments[p.payment]);
  if (loose.length) parts.push("", ...loose.map((p) => `Paid ${p.amount} on ${p.chain} to ${payments[p.payment]!.to}: ${standingText(p.standing, p.chain)}.`));
  return { body: parts.join("\n").trim(), stuck: stuckOf(part, byRequest, mask) };
}

const RENDERERS: Record<string, typeof renderV1> = { [RUN_REPORT_FORMAT]: renderV1 };

/** The report's body below its summary, and its stuck list, as the version the part names renders them. */
export function renderRun(record: Lines, payments: readonly PaymentLike[], part: RunPart): { body: string; stuck: string[] } {
  const render = RENDERERS[part.format];
  if (!render) throw new Error(`No renderer for ${part.format}.`);
  return render(record, payments, part);
}

/** The summary the desk writes from the record when the agent's is left out: neither the payment nor the stop again. */
export function fallbackSummary(record: Lines, part: Pick<RunPart, "result">): string {
  if (part.result.reached === "partly") return "The run reached part of what it set out to do; where it stopped and why are below.";
  const x = part.result.reached === "yes" ? exchangesOf(record).find((e) => e.request === part.result.requests.at(-1)) : undefined;
  if (x && x.status !== null) return `${x.method} ${pathOf(x.url)} answered ${x.status}.`;
  return "The run did not reach a successful answer; where it stopped and why are below.";
}

/** The requests whose answers the record holds only in part, by number. */
export const heldInPart = (record: Lines) => exchangesOf(record).filter((x) => x.request !== null && x.truncated).map((x) => x.request!);

/** The ledger status a payment's standing belongs with. */
const STATUSES: Record<Standing["state"], string[]> = { settled: ["settled"], used: ["used"], signed: ["sent", "pending"], expired: ["failed"], unsent: ["failed"] };

/**
 * Whether the desk's parts of a run's report (its request list, payments and stops) say what its record holds: its
 * body and stuck list are what the version that wrote them makes of the record and the run part, and each payment is
 * the one its request's result records. Null when this module has no such version, so it cannot re-render the report;
 * otherwise the differences found.
 */
export function checkRun(deliverable: { body: string; stuck: readonly string[]; payments: readonly PaymentLike[]; run: RunPart }, record: Lines): string[] | null {
  const part = deliverable.run;
  if (!RENDERERS[part.format]) return null;
  const problems: string[] = [];
  const rendered = renderRun(record, deliverable.payments, part);
  if (rendered.body !== deliverable.body) problems.push("Its body is not the one the desk renders from the record.");
  if (rendered.stuck.length !== deliverable.stuck.length || rendered.stuck.some((s, i) => s !== deliverable.stuck[i])) problems.push("Its stuck list is not the one its findings and stops give.");
  const exchanges = exchangesOf(record);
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
  }
  for (const n of [...part.result.requests, ...part.stops.map((s) => s.request), ...part.findings.flatMap((f) => f.requests)]) {
    if (!exchanges.some((x) => x.request === n)) problems.push(`It cites request ${n}, which the record does not have.`);
  }
  return [...new Set(problems)];
}
