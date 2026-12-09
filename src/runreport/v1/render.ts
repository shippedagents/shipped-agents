// Version 1 of a commissioned run's report, as the desk writes it from the run's record and a reader re-renders it to
// check it. What it writes never changes: a change is a new version. It reads the record only through its own frozen
// copies of the helpers it needs, so an edit elsewhere cannot change its output. No Node-only import.
import type { Line, Step } from "../../lines.ts";
import type { Finding, PaymentLike, RunPart, Standing, Stop, StopWhy } from "../../runreport.ts";
import { exchangesOf, type Exchange, type Offered } from "./exchanges.ts";
import { shown } from "./shown.ts";

type Lines = readonly (Step | Line)[];
type Mask = (text: string) => string;
type Paid = { payment: PaymentLike; at: RunPart["payments"][number] };

const thousands = (n: number) => String(n).replace(/\B(?=(\d{3})+(?!\d))/g, ",");
const flat = (text: string) => text.replace(/\s+/g, " ").trim();
const list = (items: readonly string[]) => (items.length < 2 ? items.join("") : `${items.slice(0, -1).join(", ")} and ${items.at(-1)}`);
const requestsOf = (ns: readonly number[]) => `${ns.length === 1 ? "Request" : "Requests"} ${list(ns.map(String))}`;
const sentence = (text: string) => (/[.!?]$/.test(text.trim()) ? text.trim() : `${text.trim()}.`);
const same = (a: string | null | undefined, b: string | null | undefined) => Boolean(a && b && a.toLowerCase() === b.toLowerCase());
const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

/** A code span that holds `text` exactly: its fence is longer than any run of backticks inside it. */
function code(text: string) {
  const longest = Math.max(0, ...(text.match(/`+/g) ?? []).map((run) => run.length));
  const fence = "`".repeat(longest + 1);
  const pad = text.startsWith("`") || text.endsWith("`") ? " " : "";
  return `${fence}${pad}${text}${pad}${fence}`;
}

/**
 * Text from the product, a seller or the record, into Markdown that shows it as written, on one line: as prose, with
 * every character Markdown or HTML reads as markup escaped, and no bare address left to become a link; as code, in a
 * span nothing in it can close. Controls that
 * move a cursor or reorder a line are written out either way. Every such text in the report goes through here.
 */
export function quoted(text: string, as: "prose" | "code" = "prose"): string {
  const plain = shown(flat(text));
  if (as === "code") return code(plain);
  // A bare address would be made a link: the colon after its scheme, and the dot after www, are escaped.
  return plain.replace(/[\\`*_{}[\]<>#|~&@]/g, (c) => `\\${c}`).replace(/\b(https?|ftp|mailto):/gi, "$1\\:").replace(/\bwww\./gi, "www\\.");
}

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", mdash: "—", ndash: "–", hellip: "…", rsquo: "’", lsquo: "‘", rdquo: "”", ldquo: "“", middot: "·" };
const decode = (html: string) =>
  html.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (whole, ref: string) => {
    if (ref[0] !== "#") return ENTITIES[ref.toLowerCase()] ?? whole;
    const point = ref[1] === "x" || ref[1] === "X" ? parseInt(ref.slice(2), 16) : Number(ref.slice(1));
    return Number.isFinite(point) && point > 0 && point < 0x110000 ? String.fromCodePoint(point) : whole;
  });

const isHtml = (x: Exchange) => /html/i.test(x.contentType ?? "") || /^\s*<(!doctype|html)/i.test(x.body ?? "");
/** A page's title as its tab shows it, else its first heading, its entities decoded. */
function titleOf(html: string): string | null {
  const pick = (re: RegExp) => {
    const found = re.exec(html)?.[1];
    return found ? flat(decode(found.replace(/<[^>]+>/g, " "))) || null : null;
  };
  return pick(/<title[^>]*>([\s\S]*?)<\/title>/i) ?? pick(/<h1[^>]*>([\s\S]*?)<\/h1>/i);
}

/**
 * A name a credential goes by, in any case, with or without separators, as a suffix: an API key, a token (sessionToken,
 * id_token), a secret (clientSecret), a session or its id, a password, an authorization, a bearer token, a JWT, a
 * signature, a cookie, a credential.
 */
const CREDENTIAL = /(?:key|token|secret|session|sessionid|password|passwd|pwd|auth|authorization|bearer|jwt|signature|cookie|credentials?)$/i;
const credential = (name: string) => CREDENTIAL.test(name.replace(/[^A-Za-z0-9]/g, ""));
const ISSUED = "[a credential the product issued]";
const MASKED = "[masked]";

/** Every value given under a credential's name in `text`: JSON fields, and query, form and cookie pairs. */
function credentialsIn(text: string): string[] {
  const found: string[] = [];
  for (const m of text.matchAll(/"([^"\\]{1,80})"\s*:\s*"([^"\\]{8,})"/g)) if (credential(m[1]!)) found.push(m[2]!);
  for (const m of text.matchAll(/([A-Za-z0-9_.-]{1,80})=([^&\s"';,]{8,})/g)) {
    if (!credential(m[1]!)) continue;
    found.push(m[2]!);
    try {
      found.push(decodeURIComponent(m[2]!));
    } catch {
      // A value that is not percent-encoded is masked as it stands.
    }
  }
  return found.filter((v) => !/^https?:\/\//i.test(v) && !/\{\{/.test(v));
}

/**
 * What hides credentials in the report: the tool's placeholders, and every value once given under a credential's name,
 * wherever it appears after (a header, a query, a body, a location, an excerpt). One the product gave is called so; one
 * only the run sent is masked.
 */
function maskerOf(exchanges: readonly Exchange[]): Mask {
  const issued = new Set<string>();
  const sent = new Set<string>();
  for (const x of exchanges) {
    for (const text of [x.body, x.challenge?.body, x.location]) if (text) for (const v of credentialsIn(text)) issued.add(v);
    for (const text of [x.url, x.sent]) if (text) for (const v of credentialsIn(text)) sent.add(v);
    for (const [name, value] of Object.entries(x.headers)) if (credential(name) && value.length >= 8 && !/\{\{/.test(value)) sent.add(value.replace(/^(bearer|basic|token)\s+/i, ""));
  }
  const values = [...new Set([...issued, ...sent])].sort((a, b) => b.length - a.length);
  return (text) => values.reduce((t, v) => t.split(v).join(issued.has(v) ? ISSUED : MASKED), text).replace(/\{\{(?:secret|card):[^}]*\}\}/g, MASKED);
}

/** An answer held only in part: its length as served, a plain fact about it. */
const heldLength = (x: Exchange) => (x.length ? `${x.length.whole ? "" : "more than "}${thousands(x.length.characters)} characters long` : null);

/** An excerpt of an answer: the whole of a short one, else its first 300 code points. */
function excerptOf(x: Exchange, mask: Mask): string {
  const points = [...flat(mask(x.body ?? ""))];
  return quoted(points.length <= 600 && !x.truncated ? points.join("") : `${points.slice(0, 300).join("")}…`, "code");
}

/**
 * A request that carried a card's details, by reference: its answer may echo them back, and no redactor finds every
 * detail on its own (an expiry, a postcode), so nothing of that answer is quoted.
 */
const carded = (x: Exchange) => [...Object.values(x.headers), x.sent ?? ""].some((v) => /\{\{\s*card\s*:/i.test(v));

/**
 * What came back, after the status: a page by its title, anything else by its type, its length only when the record
 * holds part of it, and an excerpt where it matters. Two answers are the same only when their status, type and whole
 * text are.
 */
function answered(x: Exchange, earlier: Map<string, number>, excerpt: boolean, mask: Mask): string {
  const status = String(x.status);
  if (carded(x)) return `${status}, not quoted: the request carried card details`;
  if (x.status !== null && x.status >= 300 && x.status < 400 && x.location) return `${status}, to ${quoted(mask(x.location), "code")}`;
  if (x.body === null || x.body.trim() === "") {
    const bytes = /^(At least )?(\d+) bytes of (.+), not shown\.$/.exec(x.note ?? "");
    if (!bytes) return `${status}, with no body`;
    return bytes[1] ? `${status}, at least ${thousands(Number(bytes[2]))} bytes of ${quoted(bytes[3]!)}` : `${status}, ${quoted(bytes[3]!)}`;
  }
  if (!x.truncated) {
    const key = JSON.stringify([x.status, x.contentType, x.body]);
    const seen = earlier.get(key);
    if (seen !== undefined && seen !== x.request) return `${status}, the same answer as request ${seen}`;
    if (x.request !== null && seen === undefined) earlier.set(key, x.request);
  }
  const size = x.truncated ? heldLength(x) : null;
  if (isHtml(x)) {
    const title = titleOf(x.body);
    return `${status}, ${title ? `the page “${quoted(mask(title))}”` : "an HTML page"}${size ? `, ${size}` : ""}`;
  }
  const what = [status, x.contentType ? quoted(x.contentType) : null, size].filter(Boolean).join(", ");
  return excerpt ? `${what}: ${excerptOf(x, mask)}` : what;
}

type Group = { offer: Offered; schemes: string[] };

/** A 402's offers, merging those that differ only in scheme or timeout. */
function groupsOf(offers: readonly Offered[]): Group[] {
  const groups: Group[] = [];
  const key = (x: Offered) => [x.units, x.asset.toLowerCase(), x.network, (x.payTo ?? "").toLowerCase(), x.scheme === "upto"].join(" ");
  for (const o of offers) {
    const found = groups.find((g) => key(g.offer) === key(o));
    if (!found) groups.push({ offer: o, schemes: [o.scheme] });
    else if (!found.schemes.includes(o.scheme)) found.schemes.push(o.scheme);
  }
  return groups;
}

/** One offer, in the product's own terms; `upto` asks at most its amount. The payee is named unless it is `paidTo`. */
function offerText({ offer: o, schemes }: Group, paidTo: string | null): string {
  const amount = o.amount ? quoted(o.amount) : `${quoted(o.units)} of token ${quoted(o.asset)}, in its smallest unit,`;
  const scheme = schemes.length === 1 ? `the ${quoted(schemes[0]!)} scheme` : `the ${schemes.slice(0, -1).map((s) => quoted(s)).join(", ")} or ${quoted(schemes.at(-1)!)} scheme`;
  const to = same(o.payTo, paidTo) ? "" : ` to ${o.payTo ? quoted(o.payTo) : "a payee not named here"}`;
  return `${o.scheme === "upto" ? "up to " : ""}${amount} on ${o.chain ? quoted(o.chain) : quoted(o.network)}${to} by ${scheme}`;
}

/** What a 402 asked: the offer the run took, or else its first, and how many others it made. The record keeps them all. */
function askedText(x: Exchange, paidTo: string | null): string {
  const groups = groupsOf(x.offers);
  if (!groups.length) return `${quoted(x.asked[0] ?? "a payment")}${x.asked.length > 1 ? `, and ${plural(x.asked.length - 1, "other offer")}` : ""}`;
  const p = x.paid;
  const taken = (p && groups.find((g) => same(g.offer.payTo, p.to) && (p.units === undefined || g.offer.units === p.units) && (p.asset === undefined || same(g.offer.asset, p.asset)) && (p.scheme === undefined || g.schemes.includes(p.scheme)))) || groups[0]!;
  const others = groups.length - 1;
  return `${offerText(taken, paidTo)}${others ? `, and ${plural(others, "other offer")}` : ""}`;
}

/**
 * A payment, as its state has it: "Paid" only once the money moved (settled, or used with no transaction found);
 * "Signed a payment" while the chain had not shown it used, with the transaction the seller named as its word; and,
 * once its authorization expired unused, that no money moved. A payment never sent is not written at all.
 */
function paymentText(s: Standing, p: { amount: string; to: string; chain: string; scheme: string | null; onChain: boolean }): string | null {
  const chain = quoted(p.chain);
  const what = `${quoted(p.amount)}${p.onChain ? ` on ${chain}` : ""} to ${quoted(p.to)}${p.scheme ? ` by the ${quoted(p.scheme)} scheme` : ""}`;
  const named = s.named ? ` The seller named transaction ${quoted(s.named)}.` : "";
  const seller = s.seller ? ` The seller's answer reported “${quoted(s.seller)}”.` : "";
  if (s.state === "unsent") return null;
  if (s.state === "settled" && s.tx) return `Paid ${what}, settled${p.onChain ? "" : ` on ${chain}`} in transaction ${quoted(s.tx)}.${seller}`;
  if (s.state === "settled" || s.state === "used") return `Paid ${what}; ${chain} shows the payment collected, and its transaction was not found.${named}${seller}`;
  if (s.state === "expired") return `Signed a payment of ${what}, which was never collected: the authorization expired unused, so no money moved.${seller}`;
  return `Signed a payment of ${what}, not yet collected on ${chain} when the report was made.${named}${seller}`;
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

/** A request as it was sent: method, address, the headers the run set, and its body. */
function headOf(x: Exchange, mask: Mask): string {
  // By name, so the line is the same whatever order the record's JSON keeps its keys in.
  const headers = Object.entries(x.headers)
    .filter(([name]) => !/^(user-agent|accept|accept-encoding)$/i.test(name))
    .sort(([a], [b]) => (a.toLowerCase() < b.toLowerCase() ? -1 : a.toLowerCase() > b.toLowerCase() ? 1 : 0))
    .map(([name, value]) => quoted(`${name}: ${credential(name) ? MASKED : mask(value)}`, "code"));
  const body = x.sent === null ? null : x.sent.length <= 300 ? `body ${quoted(mask(x.sent), "code")}` : `a body of ${thousands(x.sent.length)} characters`;
  const sent = [headers.length ? `${headers.length === 1 ? "header" : "headers"} ${list(headers)}` : null, body].filter(Boolean);
  return `${quoted(x.method)} ${quoted(mask(x.url), "code")}${sent.length ? ` with ${sent.join(" and ")}` : ""}`;
}

/** The payment a request made, from its run part, or as its result recorded it when the part has none. */
function paymentOf(x: Exchange, paid: Paid | null): string | null {
  if (!x.paid) return null;
  const standing: Standing = paid?.at.standing ?? { state: "signed", tx: null, named: x.paid.tx, seller: x.paid.reason ?? null };
  return paymentText(standing, { amount: paid?.at.amount ?? x.paid.amount, to: x.paid.to, chain: paid?.at.chain ?? x.paid.chain, scheme: x.paid.scheme ?? null, onChain: false });
}

/**
 * A request's entry in the list. A paid request gets a line each for what the 402 asked, the payment and the answer.
 * The request a stop is at points to the stop, which alone gives its answer.
 */
function entry(x: Exchange, paid: Paid | null, earlier: Map<string, number>, mask: Mask, stopped: boolean): string {
  const head = `${x.request}. ${headOf(x, mask)}`;
  const indent = " ".repeat(`${x.request}. `.length);
  const sub = (lines: string[]) => [head + ".", ...lines.map((l) => `${indent}- ${l}`)].join("\n");
  const payment = paymentOf(x, paid);
  const asked = x.paid ? `Answered 402, asking ${askedText(x, payment ? x.paid.to : null)}.` : null;
  if (stopped) return payment ? sub([asked!, payment, "The run stopped here: see “Where the run stopped”."]) : `${head}. The run stopped here: see “Where the run stopped”.`;
  if (x.error === "blocked_host") return `${head} was not sent: the site's robots.txt asks general clients to stay off ${quoted(mask(pathOf(x.url)), "code")}.`;
  if (x.status === null) return `${head} got no answer: ${NO_ANSWER[x.error ?? ""] ?? "the connection failed"}.`;
  if (x.paid) return sub([asked!, payment ?? "Not paid.", `Then answered ${answered(x, earlier, true, mask)}.`]);
  if (x.status === 402 && (x.offers.length || x.asked.length)) return `${head} answered 402, asking ${askedText(x, null)}. Not paid.`;
  return `${head} answered ${answered(x, earlier, false, mask)}.`;
}

const nothing = (held: string | undefined) => held !== undefined && /^0(\.0*)? /.test(held);

/** The desk's sentence for why the run stopped, one a kind of reason, true with or without the amount the record gives. */
function whySentence(why: StopWhy, x: Exchange): string | null {
  const d = x.declined;
  const amount = d?.amount ? quoted(d.amount) : null;
  const chain = d?.chain ?? x.offers.find((o) => o.chain)?.chain ?? x.offers[0]?.network ?? null;
  const on = chain ? ` on ${quoted(chain)}` : "";
  const asked = (more: string) => (amount ? `The 402 asked ${amount}, more than ${more}, so it did not pay.` : `The 402 asked more than ${more}, so it did not pay.`);
  switch (why) {
    case "funds":
      if (nothing(d?.held)) return `The paying wallet held no funds${on}, so it did not pay.`;
      return amount ? `The paying wallet held less than the ${amount} the 402 asked${on}, so it did not pay.` : `The paying wallet held less than the 402 asked${on}, so it did not pay.`;
    case "network":
      return "The 402 asked for payment only on networks this run does not pay on, so it did not pay.";
    case "token":
      return "The 402 asked for payment only in tokens this run does not pay in, so it did not pay.";
    case "scheme":
      return "The 402 offered only payment schemes this run does not use, so it did not pay.";
    case "terms":
      return "The 402's terms could not be signed as given, so it did not pay.";
    case "call_cap":
      return asked("this run pays for one call");
    case "task_cap":
      return asked("this run had left to pay");
    case "day_cap":
      return asked("the run's wallet had left to pay that day");
    case "probe":
      return "The run read the 402's terms without paying them.";
    case "payee":
      return "The 402 named a payee this run does not pay, so it did not pay.";
    case "signer":
      return "The 402 asked for terms this run was not set to pay, so it did not pay.";
    case "time":
      return "The run's time ended here.";
    case "robots":
    case "no_answer":
      return null;
  }
}

const findingText = (f: Finding) => `**${sentence(f.title)}** ${sentence(f.text)} *${requestsOf(f.requests)}${f.detour ? "; the run had to go around this" : ""}.*`;

/** Where the run stopped: the request, its answer, then the finding that explains it or the desk's reason. */
function stopText(stop: Stop, x: Exchange | undefined, mask: Mask): string {
  if (!x) return `The run stopped at request ${stop.request}.`;
  const where = `The run stopped at request ${stop.request}, ${quoted(x.method)} ${quoted(mask(x.url), "code")}`;
  const at =
    x.error === "blocked_host"
      ? `${where}, which was not sent: the site's robots.txt asks general clients to stay off ${quoted(mask(pathOf(x.url)), "code")}.`
      : x.status === null
        ? `${where}, which got no answer: ${NO_ANSWER[x.error ?? ""] ?? "the connection failed"}.`
        : x.status === 402 && !x.paid
          ? `${where}, which answered 402, asking ${askedText(x, null)}.`
          : `${where}, which answered ${answered(x, new Map(), true, mask)}.`;
  if (stop.finding) return `${at} ${findingText(stop.finding)}`;
  const why = stop.why ? whySentence(stop.why, x) : null;
  return why ? `${at} ${why}` : at;
}

/** The deliverable's stuck list: where the product stopped the run or made it go around something, never the run's own stops. */
function stuckOf(part: RunPart, byRequest: Map<number, Exchange>, mask: Mask): string[] {
  const product = part.stops.flatMap((s) => {
    if (s.finding) return [sentence(s.finding.title)];
    const x = byRequest.get(s.request);
    if (!x) return [];
    if (s.why === "robots") return [`The site's robots.txt closes ${quoted(mask(pathOf(x.url)), "code")} to general clients.`];
    if (s.why === "no_answer") return [`${quoted(hostOf(x.url))} ${HOST_SILENT[x.error ?? ""] ?? "could not be reached"}.`];
    return [];
  });
  return [...product, ...part.findings.filter((f) => f.detour).map((f) => sentence(f.title))];
}

/** Where the run stopped, the findings, then every request in order, and the payments no request made. */
export function renderV1(record: Lines, payments: readonly PaymentLike[], part: RunPart): { body: string; stuck: string[] } {
  const all = exchangesOf(record);
  const mask = maskerOf(all);
  const exchanges = all.filter((x) => x.request !== null);
  const byRequest = new Map(exchanges.map((x) => [x.request!, x]));
  const paidAt = new Map(part.payments.filter((p) => p.request !== null && payments[p.payment]).map((p) => [p.request!, { payment: payments[p.payment]!, at: p }]));
  const stopsShown = part.result.reached !== "yes" && part.stops.length > 0;
  const stoppedAt = new Set(stopsShown ? part.stops.map((s) => s.request) : []);
  const parts: string[] = [];
  if (stopsShown) parts.push("## Where the run stopped", "", ...part.stops.flatMap((s) => [stopText(s, byRequest.get(s.request), mask), ""]));
  if (part.findings.length) parts.push("## Findings", "", ...part.findings.map((f, i) => `${i + 1}. ${findingText(f)}`), "");
  parts.push("## Requests, in order", "");
  const earlier = new Map<string, number>();
  if (exchanges.length) parts.push(...exchanges.map((x) => entry(x, paidAt.get(x.request!) ?? null, earlier, mask, stoppedAt.has(x.request!))));
  else parts.push("The run made no request to the product.");
  const loose = part.payments
    .filter((p) => p.request === null && payments[p.payment])
    .map((p) => paymentText(p.standing, { amount: p.amount, to: payments[p.payment]!.to, chain: p.chain, scheme: null, onChain: true }))
    .filter((t): t is string => t !== null);
  if (loose.length) parts.push("", "## Payments outside these requests", "", ...loose.map((t) => `- ${t}`));
  return { body: parts.join("\n").trim(), stuck: stuckOf(part, byRequest, mask) };
}
