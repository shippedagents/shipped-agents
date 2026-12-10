// Version 1 of a commissioned run's report, as the desk writes it from the run's record and a reader re-renders it to
// check it. What it writes never changes: a change is a new version. It reads the record only through its own frozen
// copies of the helpers it needs, so an edit elsewhere cannot change its output. Plain ASCII, so no editor can change a
// character it writes unseen. No Node-only import.
import type { Line, Step } from "../../lines.ts";
import type { Finding, PaymentLike, RunPart, Standing, Stop, StopWhy } from "../../runreport.ts";
import { exchangesOf, type Exchange, type Offered } from "./exchanges.ts";
import { shown } from "./shown.ts";

type Lines = readonly (Step | Line)[];
type Mask = (text: string) => string;
type Paid = { payment: PaymentLike; at: RunPart["payments"][number] };

const OPEN = "\u201c";
const CLOSE = "\u201d";
const thousands = (n: number) => String(n).replace(/\B(?=(\d{3})+(?!\d))/g, ",");
const flat = (text: string) => text.replace(/\s+/g, " ").trim();
const list = (items: readonly string[]) => (items.length < 2 ? items.join("") : `${items.slice(0, -1).join(", ")} and ${items.at(-1)}`);
const requestsOf = (ns: readonly number[]) => `${ns.length === 1 ? "Request" : "Requests"} ${list(ns.map(String))}`;
const sentence = (text: string) => (/[.!?]$/.test(text.trim()) ? text.trim() : `${text.trim()}.`);
const same = (a: string | null | undefined, b: string | null | undefined) => Boolean(a && b && a.toLowerCase() === b.toLowerCase());
const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;
const SEE = `see ${OPEN}Where the run stopped${CLOSE}`;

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
 * span nothing in it can close. Controls that move a cursor or reorder a line are written out either way. Every such
 * text in the report goes through here.
 */
export function quoted(text: string, as: "prose" | "code" = "prose"): string {
  const plain = shown(flat(text));
  if (as === "code") return code(plain);
  // A bare address would be made a link: the colon after its scheme, and the dot after www, are escaped.
  return plain.replace(/[\\`*_{}[\]<>#|~&@]/g, (c) => `\\${c}`).replace(/\b(https?|ftp|mailto):/gi, "$1\\:").replace(/\bwww\./gi, "www\\.");
}

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: "\u00a0", mdash: "\u2014", ndash: "\u2013", hellip: "\u2026", rsquo: "\u2019", lsquo: "\u2018", rdquo: "\u201d", ldquo: "\u201c", middot: "\u00b7" };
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
 * A name a credential goes by, in any case, with or without separators, as a suffix: a key of a kind that is one (API,
 * secret, access, private or signing; a bare "key" names files and objects too), a token (sessionToken, id_token), a
 * secret (clientSecret), a session or its id, a password, an authorization, a bearer token, a JWT, a signature, a
 * cookie, a credential. One that starts with "public" names something meant to be seen.
 */
const CREDENTIAL = /(?:apikey|secretkey|accesskey|privatekey|signingkey|token|secret|session|sessionid|password|passwd|pwd|auth|authorization|bearer|jwt|signature|cookie|credentials?)$/i;
const credential = (name: string) => !/^public/i.test(name) && CREDENTIAL.test(name.replace(/[^A-Za-z0-9]/g, ""));
const MASKED = "[masked]";

/** An address: 0x and 40 hex digits, or base58 of 32 to 44 characters. */
const ADDRESS = /^0x[0-9a-f]{40}$|^[1-9A-HJ-NP-Za-km-z]{32,44}$/i;
/** What a secret's shape never catches: an address, a transaction hash, an amount. */
const plain = (value: string) => /^0x[0-9a-f]{40}$|^0x[0-9a-f]{64}$|^[0-9a-f]{40}$|^[0-9a-f]{64}$/i.test(value) || /^\d+(\.\d+)?$/.test(value);

/** A secret by its shape alone: a known key prefix, a JWT, a PEM block. */
const SHAPES = [
  /(?:sk|rk)[_-][A-Za-z0-9_-]{8,}/g,
  /whsec_[A-Za-z0-9_-]{8,}/g,
  /gh[op]_[A-Za-z0-9]{8,}/g,
  /github_pat_[A-Za-z0-9_]{8,}/g,
  /xox[a-z]-[A-Za-z0-9-]{8,}/g,
  /AKIA[0-9A-Z]{16}/g,
  /eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g,
  /-----BEGIN [A-Z ]+-----[\s\S]*?-----END [A-Z ]+-----/g,
];
/** Whatever follows Bearer or Basic. */
const SCHEMED = /\b(?:Bearer|Basic)\s+([A-Za-z0-9._~+/=-]{8,})/gi;
/**
 * A value a page gives after a credential's word: "Your key: X", "API key: X", "token: X", "secret: X". Only one that
 * looks like a secret, not a name: 16 characters or more with a digit, and not a header's or a field's name.
 */
const AFTER_WORD = /\b(?:api[ _-]?key|secret[ _-]?key|access[ _-]?key|key|access[ _-]?token|token|client[ _-]?secret|secret|password|passcode)\b\s*[:=]\s*["'`]?([A-Za-z0-9._~+/=-]{8,})/gi;

/** A character that, beside a value, makes it part of a longer token; a dot only between two such characters. */
const TOKEN = /[A-Za-z0-9_-]/;
const joins = (text: string, i: number, step: -1 | 1) => {
  const c = text[i];
  if (c === undefined) return false;
  if (TOKEN.test(c)) return true;
  return c === "." && TOKEN.test(text[i + step] ?? "");
};
const whole = (text: string, start: number, end: number) => !joins(text, start - 1, -1) && !joins(text, end, 1);

/**
 * Every value given under a credential's name in `text`: JSON fields, and query, form and cookie pairs. `spared` says
 * which values a name leaves visible after all.
 */
function named(text: string, spared: (name: string, value: string) => boolean = () => false): string[] {
  const found: string[] = [];
  for (const m of text.matchAll(/"([^"\\]{1,80})"\s*:\s*"([^"\\]{8,})"/g)) if (credential(m[1]!) && !spared(m[1]!, m[2]!)) found.push(m[2]!);
  for (const m of text.matchAll(/([A-Za-z0-9_.-]{1,80})=([^&\s"';,<>]{8,})/g)) {
    if (!credential(m[1]!) || spared(m[1]!, m[2]!)) continue;
    found.push(m[2]!);
    try {
      found.push(decodeURIComponent(m[2]!));
    } catch {
      // A value that is not percent-encoded is masked as it stands.
    }
  }
  return found;
}

/** What the run sent in a credential's place: Authorization, Proxy-Authorization and Cookie, and any credential's name. */
function sent(x: Exchange): string[] {
  const found: string[] = [];
  for (const [name, value] of Object.entries(x.headers)) {
    if (/^(proxy-)?authorization$/i.test(name)) found.push(value.replace(/^\s*[A-Za-z]+\s+/, ""), value);
    else if (/^cookie$/i.test(name)) found.push(...value.split(";").map((p) => p.split("=").slice(1).join("=").trim()));
    else if (credential(name)) found.push(value);
  }
  return [...found, ...named(x.url), ...(x.sent ? named(x.sent) : [])];
}

/**
 * What hides credentials in the team's text, the agent's included, with one label for all: any value, whole and never
 * inside a longer token, that (i) appeared under a credential's name, (ii) has a secret's shape (never an address, a
 * transaction hash or an amount), (iii) the run sent in a credential's place, or (iv) a page gave after a credential's
 * word; and the tool's placeholders. Never a payee.
 */
export function maskerOf(exchanges: readonly Exchange[]): Mask {
  const payees = new Set(exchanges.flatMap((x) => [x.paid?.to ?? "", ...x.offers.map((o) => o.payTo ?? "")]).filter(Boolean).map((p) => p.toLowerCase()));
  const assets = new Set(exchanges.flatMap((x) => x.offers.map((o) => o.asset.toLowerCase())));
  // A field named just "token", as products name the asset they ask for, keeps an address: its contract, not a secret.
  const asset = (name: string, value: string) => name.toLowerCase() === "token" && (ADDRESS.test(value) || assets.has(value.toLowerCase()) || payees.has(value.toLowerCase()));
  // A value found in a credential's place is masked whatever its shape; only the shape rule spares addresses and amounts.
  const keep = (v: string) => v.length >= 8 && !/\{\{/.test(v) && !payees.has(v.toLowerCase());
  const shaped = (v: string) => keep(v) && !plain(v);
  const secretLike = (v: string) => v.length >= 16 && /\d/.test(v) && !/(^|[-_.\s])(header|key|token)$/i.test(v);
  const values = new Set<string>();
  for (const x of exchanges) {
    for (const text of [x.body, x.challenge?.body, x.location]) {
      if (!text) continue;
      for (const v of named(text, asset)) values.add(v);
      for (const m of text.replace(/<[^>]+>/g, " ").matchAll(AFTER_WORD)) {
        const v = m[1]!.replace(/[.,;:!?]+$/, "");
        if (secretLike(v)) values.add(v);
      }
    }
    for (const v of sent(x)) values.add(v);
  }
  const known = [...values].filter(keep).sort((a, b) => b.length - a.length);
  return (text) => {
    const ranges: [number, number][] = [];
    const free = (start: number, end: number) => ranges.every(([s, e]) => end <= s || start >= e);
    const take = (start: number, end: number) => {
      if (end > start && whole(text, start, end) && free(start, end)) ranges.push([start, end]);
    };
    for (const m of text.matchAll(/\{\{(?:secret|card):[^}]*\}\}/g)) ranges.push([m.index!, m.index! + m[0].length]);
    for (const v of known) for (let at = text.indexOf(v); at !== -1; at = text.indexOf(v, at + 1)) take(at, at + v.length);
    for (const m of text.matchAll(SCHEMED)) if (shaped(m[1]!)) take(m.index! + m[0].length - m[1]!.length, m.index! + m[0].length);
    for (const shape of SHAPES) for (const m of text.matchAll(shape)) if (shaped(m[0])) take(m.index!, m.index! + m[0].length);
    ranges.sort((a, b) => a[0] - b[0]);
    let out = "";
    let at = 0;
    for (const [s, e] of ranges) {
      out += text.slice(at, s) + MASKED;
      at = e;
    }
    return out + text.slice(at);
  };
}

/** An answer held only in part: its length as served, a plain fact about it. */
const heldLength = (x: Exchange) => (x.length ? `${x.length.whole ? "" : "more than "}${thousands(x.length.characters)} characters long` : null);

/** An excerpt of an answer: the whole of a short one, else its first 300 code points. */
function excerptOf(x: Exchange, mask: Mask): string {
  const points = [...flat(mask(x.body ?? ""))];
  return quoted(points.length <= 600 && !x.truncated ? points.join("") : `${points.slice(0, 300).join("")}\u2026`, "code");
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
    return `${status}, ${title ? `the page ${OPEN}${quoted(mask(title))}${CLOSE}` : "an HTML page"}${size ? `, ${size}` : ""}`;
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
 * A payment, as what became of its money: "Paid" only once a block no reorganisation will change shows it; a signed
 * payment the chain had not shown collected, or showed collected and not yet final, says which; once its authorization
 * expired unused, that no money moved. A plain transfer is said as one. A payment never sent is not written at all. The
 * chain is named once.
 */
function paymentText(s: Standing, p: { amount: string; to: string; chain: string; scheme: string | null; outside: boolean; transfer: boolean }): string | null {
  if (s.state === "unsent") return null;
  const chain = quoted(p.chain);
  const what = `${quoted(p.amount)}${p.outside ? ` on ${chain}` : ""} to ${quoted(p.to)}${p.scheme ? ` by the ${quoted(p.scheme)} scheme` : ""}`;
  const on = p.outside ? "the chain" : chain;
  const tx = s.tx ? quoted(s.tx) : null;
  const seller = s.seller ? ` The seller's answer reported ${OPEN}${quoted(s.seller)}${CLOSE}.` : "";
  if (p.transfer) {
    if (s.state === "settled" || s.state === "used") return `Paid ${what}${tx ? ` in transaction ${tx}` : ""}.`;
    if (s.state === "expired") return `A transfer of ${what} did not go through, so no money moved.`;
    return `Sent a transfer of ${what}${tx ? ` in transaction ${tx}` : ""}, not yet in a block when the report was made.`;
  }
  const named = s.named ? quoted(s.named) : null;
  const word = named ? ` The seller named transaction ${named}.` : "";
  if (s.state === "settled" && tx) return `Paid ${what}, settled${p.outside ? "" : ` on ${chain}`} in transaction ${tx}.${seller}`;
  if (s.state === "settled" || s.state === "used") {
    const missing = named ? `; the seller named transaction ${named}; the transaction that collected it was not identified` : ", and the transaction that collected it was not identified";
    return `Paid ${what}; ${on} shows the payment collected${missing}.${seller}`;
  }
  if (s.state === "expired") return `Signed a payment of ${what}, which was never collected: the authorization expired unused, so no money moved.${seller}`;
  if (s.state === "seen") return `Signed a payment of ${what}; ${on} showed it collected when the report was made, but not yet final.${word}${seller}`;
  return `Signed a payment of ${what}, which ${on} had not shown collected when the report was made.${word}${seller}`;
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

/** Headers any client sends, which tell a newcomer nothing: left out of the request lines. */
const ROUTINE = /^(content-type|content-length|accept|accept-encoding|accept-language|user-agent|host|connection)$/i;
const article = (name: string) => (/^[aeiou]|^x-/i.test(name) ? "an" : "a");

/** What a request sent: the headers worth knowing, a masked one by its name alone, and its body. */
function sentOf(x: Exchange, mask: Mask): string[] {
  const headers = Object.entries(x.headers)
    .filter(([name]) => !ROUTINE.test(name))
    // By name, so the line is the same whatever order the record's JSON keeps its keys in.
    .sort(([a], [b]) => (a.toLowerCase() < b.toLowerCase() ? -1 : a.toLowerCase() > b.toLowerCase() ? 1 : 0))
    .map(([name, value]) => {
      const shown = /^((proxy-)?authorization|cookie)$/i.test(name) || credential(name) ? MASKED : mask(value);
      return shown === MASKED ? `${article(name)} ${quoted(name, "code")} header` : `the header ${quoted(`${name}: ${shown}`, "code")}`;
    });
  const body = x.sent === null ? [] : [x.sent.length <= 300 ? `the body ${quoted(mask(x.sent), "code")}` : `a body of ${thousands(x.sent.length)} characters`];
  return [...headers, ...body];
}

/** A request as it was sent: method, address, and what it carried. */
function headOf(x: Exchange, mask: Mask): string {
  const sent = sentOf(x, mask);
  return `${quoted(x.method)} ${quoted(mask(x.url), "code")}${sent.length ? ` with ${list(sent)}` : ""}`;
}

/** The payment a request made, from its run part, or as its result recorded it when the part has none. */
function paymentOf(x: Exchange, paid: Paid | null): string | null {
  if (!x.paid) return null;
  const standing: Standing = paid?.at.standing ?? { state: "signed", tx: null, named: x.paid.tx, seller: x.paid.reason ?? null };
  return paymentText(standing, { amount: paid?.at.amount ?? x.paid.amount, to: x.paid.to, chain: paid?.at.chain ?? x.paid.chain, scheme: x.paid.scheme ?? null, outside: false, transfer: false });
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
  if (stopped) return payment ? sub([asked!, payment, `Then: ${SEE}.`]) : `${head}: ${SEE}.`;
  if (x.error === "blocked_host") return `${head} was not sent: the site's robots.txt asks general clients to stay off ${quoted(mask(pathOf(x.url)), "code")}.`;
  if (x.status === null) return `${head} got no answer: ${NO_ANSWER[x.error ?? ""] ?? "the connection failed"}.`;
  if (x.paid) return sub([asked!, payment ?? "Not paid.", `Then answered ${answered(x, earlier, true, mask)}.`]);
  if (x.status === 402 && (x.offers.length || x.asked.length)) return `${head} answered 402, asking ${askedText(x, null)}. Not paid.`;
  return `${head} answered ${answered(x, earlier, false, mask)}.`;
}

const nothing = (held: string | undefined) => held !== undefined && /^0(\.0*)? /.test(held);

/**
 * The desk's sentence for why the run stopped, one a kind of reason, true with or without the amount the record gives.
 * The run's own reasons say so, with the run as their subject, so none reads as the product's doing; the product's
 * (robots.txt, no answer) are said by the stop's own line.
 */
export function whySentence(why: StopWhy, x: Exchange): string | null {
  const d = x.declined;
  const amount = d?.amount ? quoted(d.amount) : null;
  const chain = d?.chain ?? x.offers.find((o) => o.chain)?.chain ?? x.offers[0]?.network ?? null;
  const on = chain ? ` on ${quoted(chain)}` : "";
  const over = (limit: string) => (amount ? `The 402 asked ${amount}, more than ${limit}, so this run did not pay.` : `The 402 asked more than ${limit}, so this run did not pay.`);
  switch (why) {
    case "funds":
      if (nothing(d?.held)) return `The paying wallet held no funds${on}, so this run did not pay.`;
      return amount ? `The paying wallet held less than the ${amount} the 402 asked${on}, so this run did not pay.` : `The paying wallet held less than the 402 asked${on}, so this run did not pay.`;
    case "network":
      return "This run pays on none of the networks the 402 offered, so it did not pay.";
    case "token":
      return "This run pays in none of the tokens the 402 offered, so it did not pay.";
    case "scheme":
      return "This run uses none of the payment schemes the 402 offered, so it did not pay.";
    case "terms":
      return "This run could not sign the 402's terms as given, so it did not pay.";
    case "call_cap":
      return over("this run pays for one call");
    case "task_cap":
      return over("this run had left to pay");
    case "day_cap":
      return over("this run could still pay that day");
    case "probe":
      return "This run read the 402's terms without paying them.";
    case "payee":
      return "The 402 named a payee this run does not pay, so this run did not pay.";
    case "signer":
      return "This run was not set to pay the terms the 402 asked, so it did not pay.";
    case "time":
      return "Time for this run ran out here.";
    case "robots":
    case "no_answer":
      return null;
  }
}

/**
 * The agent's own words, written from pages anyone could have written, as the team's text takes them: masked, on one
 * line, controls written out, and nothing in them read as a link, an image, HTML or a heading; its code spans and bold
 * kept. Outside a code span every bracket, angle, entity and hash is escaped, and no bare address is left to become a
 * link; inside one, only its controls are written out.
 */
export function agentText(text: string, mask: Mask): string {
  const one = shown(flat(mask(text)));
  let out = "";
  let at = 0;
  for (const m of one.matchAll(/(`+)(?!`)([\s\S]*?[^`])\1(?!`)/g)) {
    out += prose(one.slice(at, m.index!)) + m[0];
    at = m.index! + m[0].length;
  }
  return out + prose(one.slice(at));
}
const prose = (text: string) => text.replace(/[\\[\]<>#|&@!]/g, (c) => `\\${c}`).replace(/\b(https?|ftp|mailto):/gi, "$1\\:").replace(/\bwww\./gi, "www\\.");

/** A finding the agent wrote, in the team's text as its words are taken. */
const findingText = (f: Finding, mask: Mask) => `**${sentence(agentText(f.title, mask))}** ${sentence(agentText(f.text, mask))} *${requestsOf(f.requests)}${f.detour ? "; the run had to go around this" : ""}.*`;
const sameFinding = (a: Finding, b: Finding) => a.title === b.title && a.text === b.text;

/** Where the run stopped at a request: its answer, then the finding that explains it, said once, or the desk's reason. */
function stopText(stop: Stop, x: Exchange | undefined, mask: Mask, earlier: { request: number; finding: Finding }[]): string {
  if (!x) return `Request ${stop.request}: the record holds no such request.`;
  const where = `Request ${stop.request}, ${quoted(x.method)} ${quoted(mask(x.url), "code")},`;
  const at =
    x.error === "blocked_host"
      ? `${where} was not sent: the site's robots.txt asks general clients to stay off ${quoted(mask(pathOf(x.url)), "code")}.`
      : x.status === null
        ? `${where} got no answer: ${NO_ANSWER[x.error ?? ""] ?? "the connection failed"}.`
        : x.status === 402 && !x.paid
          ? `${where} answered 402, asking ${askedText(x, null)}.`
          : `${where} answered ${answered(x, new Map(), true, mask)}.`;
  if (stop.finding) {
    const before = earlier.find((e) => sameFinding(e.finding, stop.finding!));
    if (before) return `${at} The same finding as at request ${before.request} explains it.`;
    earlier.push({ request: stop.request, finding: stop.finding });
    return `${at} ${findingText(stop.finding, mask)}`;
  }
  const why = stop.why ? whySentence(stop.why, x) : null;
  return why ? `${at} ${why}` : at;
}

const byRequest = (a: Stop, b: Stop) => a.request - b.request;

/** The deliverable's stuck list: where the product stopped the run or made it go around something, each once, never the run's own stops. */
function stuckOf(part: RunPart, exchanges: Map<number, Exchange>, mask: Mask): string[] {
  const product = [...part.stops].sort(byRequest).flatMap((s) => {
    if (s.finding) return [sentence(agentText(s.finding.title, mask))];
    const x = exchanges.get(s.request);
    if (!x) return [];
    if (s.why === "robots") return [`The site's robots.txt closes ${quoted(mask(pathOf(x.url)), "code")} to general clients.`];
    if (s.why === "no_answer") return [`${quoted(hostOf(x.url))} ${HOST_SILENT[x.error ?? ""] ?? "could not be reached"}.`];
    return [];
  });
  return [...new Set([...product, ...part.findings.filter((f) => f.detour).map((f) => sentence(agentText(f.title, mask)))])];
}

/** Where the run stopped, the findings, then every request in order, and the payments no request made. */
export function renderV1(record: Lines, payments: readonly PaymentLike[], part: RunPart): { body: string; stuck: string[] } {
  const all = exchangesOf(record);
  const mask = maskerOf(all);
  const exchanges = all.filter((x) => x.request !== null);
  const numbered = new Map(exchanges.map((x) => [x.request!, x]));
  const paidAt = new Map(part.payments.filter((p) => p.request !== null && payments[p.payment]).map((p) => [p.request!, { payment: payments[p.payment]!, at: p }]));
  const stopsShown = part.result.reached !== "yes" && part.stops.length > 0;
  const stoppedAt = new Set(stopsShown ? part.stops.map((s) => s.request) : []);
  const parts: string[] = [];
  if (stopsShown) {
    const said: { request: number; finding: Finding }[] = [];
    parts.push("## Where the run stopped", "", ...[...part.stops].sort(byRequest).flatMap((s) => [stopText(s, numbered.get(s.request), mask, said), ""]));
  }
  if (part.findings.length) parts.push("## Findings", "", ...part.findings.map((f, i) => `${i + 1}. ${findingText(f, mask)}`), "");
  parts.push("## Requests, in order", "");
  const earlier = new Map<string, number>();
  if (exchanges.length) parts.push(...exchanges.map((x) => entry(x, paidAt.get(x.request!) ?? null, earlier, mask, stoppedAt.has(x.request!))));
  else parts.push("The run made no request to the product.");
  const outside = part.payments
    .filter((p) => p.request === null && payments[p.payment])
    .map((p) => paymentText(p.standing, { amount: p.amount, to: payments[p.payment]!.to, chain: p.chain, scheme: null, outside: true, transfer: p.kind === "transfer" }))
    .filter((t): t is string => t !== null);
  if (outside.length) parts.push("", "## Payments outside these requests", "", ...outside.map((t) => `- ${t}`));
  return { body: parts.join("\n").trim(), stuck: stuckOf(part, numbered, mask) };
}
