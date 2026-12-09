// A card's details as a merchant may echo them back, kept out of everything the runtime records or shows: the
// number in any grouping, the expiry in its common spellings, the security code beside its label or the number, and
// each billing value, as sent, URL-encoded, JSON-escaped, HTML-escaped or inside base64. What is found is replaced
// with the card's marker, `[card:ID:FIELD]`. The last four digits on their own are not secret: merchants print them,
// and the desk shows them itself.
import type { CardSecret } from "./buy.ts";

export interface KnownCard {
  id: string;
  secret: CardSecret;
}

/** Characters of a value with a special meaning in a pattern. */
const literal = (text: string) => text.replace(/[\\^$.*+?()[\]{}|/]/g, "\\$&");

/**
 * Where a value may start: the start of the text, a character that is not a letter or digit, or the end of an escape
 * (`%20`, `\u0020`, `&nbsp;`), which ends in one.
 */
const OPEN = String.raw`(?:^|[^\p{L}\p{N}]|%[0-9a-f]{2}|\\u[0-9a-f]{4}|&#?[0-9a-z]{1,8};)`;
const OPEN_DIGITS = String.raw`(?:^|[^0-9]|%[0-9a-f]{2}|\\u[0-9a-f]{4}|&#?[0-9a-z]{1,8};)`;
/** Not inside a marker an earlier pass put there, whose id holds hex digits. */
const NOT_MARKED = String.raw`(?<!\[(?:card|secret):[^\]\s]{0,64})`;

/** One space as a page, a form body, JSON or HTML may write it. */
const SPACE = String.raw`(?:[\s\u00a0\u2000-\u200b\u202f\u2060\ufeff]|%20|%c2%a0|%e2%80%(?:8[0-9ab]|af)|\+|&nbsp;|&#0*(?:32|160);|&#x0*(?:20|a0);|\\u00(?:20|a0)|\\[nrt])`;

/**
 * What may stand between two digits of a card number: a space or a dash in any of its spellings, a dot, a slash, an
 * underscore, a bar, a comma, or an HTML tag with no digit in it (a number split across spans). At most four of them
 * between two digits, and never a digit: the number's own digits, in order, are what is matched.
 */
const GLUE = String.raw`(?:[\s\u00a0\u2000-\u200d\u202f\u2060\ufeff\-\u2010-\u2015.\u00b7/_|,]|<\/?[a-z][^<>0-9]{0,28}>|&lt;\/?[a-z]{1,10}&gt;|&#0*60;(?:&#0*47;)?[a-z]{1,10}&#0*62;|%3c(?:%2f)?[a-z]{1,10}%3e|&(?:nbsp|ensp|emsp|thinsp|hairsp|numsp|ndash|mdash|minus|middot|sol|period|lowbar|zwsp|#0*(?:32|44|45|46|47|95|124|160|173|183|82(?:0[0-9]|1[0-3])|8239|8288|65279)|#x0*(?:2[0cdef]|5f|7c|a0|ad|b7|20[01][0-9a-f]|202f|2060|feff));|%(?:20|2c|2d|2e|2f|5f|7c|c2%a[0d]|c2%b7|e2%80%(?:8[0-9a-f]|9[0-5]|af)|e2%81%a0|ef%bb%bf)|\+|\\u(?:002[0cdef]|005f|007c|00a0|00ad|00b7|20[01][0-9a-f]|202f|2060|feff)|\\[nrt/])`;
export const NUMBER_GLUE = 4;

/** One digit as written, or as an HTML or JSON escape of it. */
const digit = (d: string) => String.raw`(?:${d}|&#0*${48 + Number(d)};|&#x0*3${d};|\\u003${d})`;

/** A value's characters, each as sent or escaped, and its spaces in any spelling. */
function valuePattern(value: string): string {
  const parts: string[] = [];
  let spaced = false;
  for (const ch of value) {
    if (/\s/.test(ch)) {
      if (!spaced) parts.push(`${SPACE}{1,3}`);
      spaced = true;
      continue;
    }
    spaced = false;
    const code = ch.codePointAt(0)!;
    const hex = code.toString(16);
    const forms = new Set([literal(ch), literal(encodeURIComponent(ch)), `&#0*${code};`, `&#x0*${hex};`]);
    const json = JSON.stringify(ch).slice(1, -1);
    if (json !== ch) forms.add(literal(json));
    if (code < 0x10000) forms.add(`\\\\u${hex.padStart(4, "0")}`);
    const named = ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&apos;" } as Record<string, string>)[ch];
    if (named) forms.add(named);
    parts.push(`(?:${[...forms].join("|")})`);
  }
  const [first] = parts;
  const word = /^[\p{L}\p{N}]/u.test(value);
  // The boundary is looked at once the first character matched, so it costs nothing where the value cannot start.
  const start = word ? `${first}(?<=${OPEN}${first})` : first!;
  const end = /[\p{L}\p{N}]$/u.test(value) ? String.raw`(?![\p{L}\p{N}])` : "";
  return `${start}${NOT_MARKED}${parts.slice(1).join("")}${end}`;
}

/** The number's digits in order, each pair joined by at most `NUMBER_GLUE` separators. */
function numberPattern(number: string): string {
  const [first, ...rest] = [...number];
  return `${digit(first!)}(?<=${OPEN_DIGITS}${digit(first!)})${NOT_MARKED}${rest.map((d) => `${GLUE}{0,${NUMBER_GLUE}}${digit(d)}`).join("")}(?![0-9])`;
}

const MONTHS = ["jan(?:uary)?", "feb(?:ruary)?", "mar(?:ch)?", "apr(?:il)?", "may", "june?", "july?", "aug(?:ust)?", "sep(?:t(?:ember)?)?", "oct(?:ober)?", "nov(?:ember)?", "dec(?:ember)?"];
const SLASH = String.raw`(?:/|-|%2f|&#0*(?:45|47);|&#x0*(?:2d|2f);|&sol;|&dash;|\\/|\\u002[df])`;
const MONTH_GLUE = String.raw`(?:${SPACE}|[,/-]|%2[cdf]|&#0*(?:44|45|47);|&#x0*2[cdf];|&sol;)`;
const APOSTROPHE = String.raw`(?:'|\u2019|&#0*(?:39|8217);|&#x0*(?:27|2019);|&apos;|&rsquo;|%27|%e2%80%99|\\u0027|\\u2019)`;
/** Not one part of a longer date, such as 12/27/2026 or 2027-12-05. */
const NOT_DATE_AFTER = String.raw`(?!\s{0,2}[-/.]\s{0,2}[0-9])`;
const notDateBefore = (first: string) => String.raw`(?<![0-9]\s{0,2}[-/.]\s{0,2}${first})`;
/** Anything but a digit, or a whole escape, which may hold one. */
const GAP = String.raw`(?:[^0-9]|%[0-9a-f]{2}|\\u[0-9a-f]{4}|&#?[0-9a-z]{1,8};)`;
/** As GAP, and an HTML tag whole, digits in its attributes and all. */
const GAP_TAGS = String.raw`(?:[^0-9]|<[^<>]{0,80}>|%[0-9a-f]{2}|\\u[0-9a-f]{4}|&#?[0-9a-z]{1,8};)`;
const LABEL_SPACE = String.raw`(?:[\s_\-+]|%20|%2d|%5f|&nbsp;|&#0*(?:32|45|95|160);|&#x0*(?:20|2d|5f|a0);|\\u00(?:20|2d|5f|a0))*`;
const EXPIRY_LABEL = String.raw`(?<![a-z])(?:exp(?:iry|iration|ires|ire)?|valid${LABEL_SPACE}(?:thru|through|until|to)|good${LABEL_SPACE}thru|thru)(?![a-z])`;
const EXPIRY_FIELD = String.raw`(?:exp|expir[a-z]*|month|year|mm|yy)`;
const CODE_LABEL = String.raw`(?<![a-z])(?:cvv2?|cvc2?|cvn|cid|csc|cvd|cav2|cvv${LABEL_SPACE}/${LABEL_SPACE}cvc|security${LABEL_SPACE}(?:code|number|no)|sec${LABEL_SPACE}code|verification${LABEL_SPACE}(?:value|code|number)|card${LABEL_SPACE}(?:code|verification${LABEL_SPACE}(?:value|code)?))(?![a-z])`;

interface Field {
  card: string;
  field: string;
  pattern: string;
}

/** Every way one card's details are looked for, most specific first; billing values in `skip` are left. */
function fieldsOf({ id, secret }: KnownCard, skip: ReadonlySet<string>): Field[] {
  const month = String(Number(secret.expMonth));
  const mm = month.padStart(2, "0");
  const anyMonth = mm === month ? mm : `0?${month}`;
  const yyyy = secret.expYear;
  const yy = yyyy.slice(-2);
  const year = `(?:${yyyy}|${yy})`;
  const at = (field: string, pattern: string): Field => ({ card: id, field, pattern });
  const fields = [at("number", numberPattern(secret.number))];
  const billing = Object.entries(secret.billing ?? {})
    .map(([key, value]) => [key, value.trim()] as const)
    .filter(([, value]) => [...value].length >= 4 && !skip.has(value.toLowerCase()))
    .sort(([, a], [, b]) => b.length - a.length);
  for (const [key, value] of billing) fields.push(at(`billing_${key.replace(/_(?=\d)/, "")}`, valuePattern(value)));
  const lead = (first: string) => `(?<=${OPEN_DIGITS}${first})${notDateBefore(first)}${NOT_MARKED}`;
  const name = `(?:${MONTHS[Number(month) - 1]})`;
  // The gaps below hold no digit but inside a whole escape, so whatever follows one starts a number of its own.
  fields.push(
    // 12/27, 12/2027, 12-27, 7/27. Not 12.27, which is a price or a version as often as an expiry.
    at("expiry", String.raw`${anyMonth}${lead(anyMonth)}\s{0,2}${SLASH}\s{0,2}${year}(?![0-9])${NOT_DATE_AFTER}`),
    // 2027-12, 2027/12.
    at("expiry", String.raw`${yyyy}${lead(yyyy)}\s{0,2}${SLASH}\s{0,2}${anyMonth}(?![0-9])${NOT_DATE_AFTER}`),
    // December 2027, Dec 2027, Dec. 2027, Dec '27, Dec/27; not the day and month of 5 Dec 2027.
    at("expiry", String.raw`${name}(?<=(?:^|[^\p{L}])${name})(?<!(?:^|[^0-9])[0-9]{1,2}(?:st|nd|rd|th)?\.?\s{1,2}${name})${NOT_MARKED}(?:\.|%2e|&#0*46;)?(?:${MONTH_GLUE}{1,3}${yyyy}|${MONTH_GLUE}{0,2}${APOSTROPHE}${yy}|${SPACE}{0,2}${SLASH}${SPACE}{0,2}${yy})(?![0-9])`),
    // exp 1227, valid thru 12 2027: compact forms beside their label only.
    at("expiry", String.raw`${anyMonth}(?<=${EXPIRY_LABEL}${GAP}{0,24}${anyMonth})${NOT_MARKED}${SPACE}?${year}(?![0-9])`),
    // "exp_month": "12", "exp_year": "2027", in either order, near each other and beside an expiry label.
    at("exp_month", String.raw`${anyMonth}(?<=${EXPIRY_FIELD}${GAP}{0,24}${anyMonth})${NOT_MARKED}(?![0-9])(?=${GAP}{1,64}${year}(?![0-9]))`),
    at("exp_year", String.raw`${year}(?<=${EXPIRY_FIELD}${GAP}{0,24}${anyMonth}(?![0-9])${GAP}{1,64}${year})${NOT_MARKED}(?![0-9])`),
    at("exp_year", String.raw`${year}(?<=${EXPIRY_FIELD}${GAP}{0,24}${year})${NOT_MARKED}(?![0-9])(?=${GAP}{1,64}${anyMonth}(?![0-9]))`),
    at("exp_month", String.raw`${anyMonth}(?<=${EXPIRY_FIELD}${GAP}{0,24}${year}(?![0-9])${GAP}{1,64}${anyMonth})${NOT_MARKED}(?![0-9])`),
    // cvv: 737, "security_code": "737", <label>CVC</label><input value="737">.
    at("cvv", String.raw`${secret.cvv}(?<=${CODE_LABEL}${GAP_TAGS}{0,48}${secret.cvv})${NOT_MARKED}(?![0-9])`),
  );
  return fields;
}

/** Where the scrubbed text is a JSON value position, `"key": 737`, the marker goes in quotes so the JSON still parses. */
function quoted(text: string, offset: number, length: number, marker: string): string {
  if (!/^[0-9]+$/.test(text.slice(offset, offset + length))) return marker;
  // The key's quote, escaped as deep as the value sits: `"`, `\"` inside a string, `\\\"` a level further in.
  const before = /(\\*)"\s*:\s*$/.exec(text.slice(Math.max(0, offset - 80), offset));
  const after = /^\s*[,}\]]/.test(text.slice(offset + length, offset + length + 8)) || offset + length === text.length;
  if (!before || !after) return marker;
  const quote = `${before[1]}"`;
  return `${quote}${marker}${quote}`;
}

/**
 * Runs of base64, and of base64url, long enough to hold a card detail. Base64 may itself be URL-encoded, its `+`, `/`
 * and `=` written `%2B`, `%2F` and `%3D`, and may follow another escape (`%2C` before it is no part of it); base64url's
 * own pass cuts a URL's path at its slashes.
 */
const ENCODED = [
  /(?<=^|[^A-Za-z0-9+/%]|%[0-9A-Fa-f]{2})(?<!%[0-9A-Fa-f])(?:[A-Za-z0-9+/]|%2[BbFf]){7,}(?:=|%3[Dd]){0,2}(?![A-Za-z0-9+/=])/g,
  /(?<![A-Za-z0-9_-])[A-Za-z0-9_-]{7,}={0,2}(?![A-Za-z0-9_=-])/g,
];

/** Mostly text: a run of letters that happens to be valid base64 decodes to bytes that are not. */
const readable = (bytes: Buffer) => bytes.length > 0 && bytes.filter((b) => b === 9 || b === 10 || b === 13 || (b >= 32 && b < 127) || b >= 128).length >= bytes.length * 0.9;

/**
 * A scrubber for `cards`, for strings and for the strings in arrays, objects and errors, keys included. Base64 runs
 * first, each decoded and scrubbed as text and replaced whole if it held anything; then one pass of one pattern for
 * every detail of every card, and one for a code standing beside a number or an expiry just replaced.
 */
export function cardScrubber(cards: readonly KnownCard[], { skip = [] as readonly string[] } = {}): (value: unknown) => unknown {
  if (cards.length === 0) return (value) => value;
  const ignored = new Set(skip.map((s) => s.trim().toLowerCase()));
  const fields = cards.flatMap((card) => fieldsOf(card, ignored));
  const all = new RegExp(fields.map((f) => `(${f.pattern})`).join("|"), "giu");
  // A code standing near the number or the expiry, now markers, with no other number in between.
  const near = cards.map(({ id, secret }) => {
    const mark = String.raw`\[card:${id}:(?:number|expiry|exp_month|exp_year)\]`;
    const between = String.raw`(?:[^0-9\[]|\[(?:card|secret):[^\]\s]{1,64}\]|%[0-9a-f]{2}|\\u[0-9a-f]{4}|&#?[0-9a-z]{1,8};){0,48}`;
    return { id, pattern: new RegExp(String.raw`${secret.cvv}(?<=${mark}${between}${secret.cvv})${NOT_MARKED}(?![0-9])|${secret.cvv}(?<=${OPEN_DIGITS}${secret.cvv})${NOT_MARKED}(?![0-9])(?=${between}${mark})`, "giu") };
  });

  const details = (text: string): string => {
    let out = text.replace(all, (match: string, ...args: unknown[]) => {
      const offset = args.at(-2) as number;
      const index = (args as (string | undefined)[]).slice(0, fields.length).findIndex((g) => g !== undefined);
      const f = fields[index]!;
      return quoted(text, offset, match.length, `[card:${f.card}:${f.field}]`);
    });
    for (const { id, pattern } of near) {
      const current = out;
      out = current.replace(pattern, (match: string, offset: number) => quoted(current, offset, match.length, `[card:${id}:cvv]`));
    }
    return out;
  };

  const scrub = (text: string): string => {
    const decoded = ENCODED.reduce((current, runs) => current.replace(runs, (run) => {
      const bytes = Buffer.from(run.replace(/%2b/gi, "+").replace(/%2f/gi, "/").replace(/%3d/gi, "="), "base64");
      if (!readable(bytes)) return run;
      const inner = bytes.toString("utf8");
      const clean = details(inner);
      if (clean === inner) return run;
      return /\[card:[A-Za-z0-9_]+:[a-z_0-9]+\]/.exec(clean)![0];
    }), text);
    return details(decoded);
  };

  const walk = (value: unknown): unknown => {
    if (typeof value === "string") return scrub(value);
    if (Array.isArray(value)) return value.map(walk);
    if (value instanceof Error) return new Error(scrub(value.message));
    if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([k, v]) => [scrub(k), walk(v)]));
    return value;
  };
  return walk;
}
