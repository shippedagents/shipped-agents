// A card's details as a merchant may echo them back, kept out of everything the runtime records or shows.
//
// The number is looked for everywhere: its digits in order, in whole groups of digits, each next group at most
// GROUP_GAP characters of anything but digits after the last, over the whole of a result as it is serialised, so one
// split across the fields of a form or an object is found too. Everything else only in context, never on its own: the
// expiry, the code and each billing value within NEAR characters of the number (the card's block goes with it), or
// right after a label that names them. A city, a state, a country or a date by itself is left, as are the last four
// digits, which merchants print.
//
// Matching reads a copy of the text made for the comparison: JSON escapes, HTML entities and percent-encoding undone
// (twice, for text encoded twice), Unicode digits read as ASCII, soft hyphens, zero-width and direction marks dropped,
// letters lowercased without their diacritics, and runs of base64, base64url and hex read for the text they decode
// to. Each match is mapped back to the characters it was read from, which are replaced with the card's marker,
// `[card:ID:FIELD]`. Base64 that decodes to bytes rather than text, a PDF or a compressed file, is out of reach.
import type { CardSecret } from "./buy.ts";

export interface KnownCard {
  id: string;
  secret: CardSecret;
}

/**
 * The most characters, of anything but digits, between two groups of a card number's digits: enough for a form that
 * splits the number across inputs with their attributes (about 110 apart), and the whole number is still required.
 */
export const GROUP_GAP = 128;
/** The most groups of digits aside (in a field's name or a tag's attribute) between two groups of the number. */
export const ASIDE_MAX = 4;
/** How far before and after the card's number its expiry, code and billing values are taken as the card's. */
export const NEAR = 512;
/** How far after a label that names it a code, an expiry or a billing value is taken as the card's. */
export const LABEL_REACH = { code: 40, expiry: 40, billing: 160 } as const;

/** A text and, for each of its characters, the span of the original it was read from. */
interface Mapped {
  text: string;
  from: number[];
  to: number[];
}

const mapped = (text: string): Mapped => ({ text, from: Array.from({ length: text.length }, (_, i) => i), to: Array.from({ length: text.length }, (_, i) => i + 1) });

/** `m` with each match of `pattern` read as `decode` gives it (null leaves it), each new character spanning the match. */
function rewrite(m: Mapped, pattern: RegExp, decode: (hit: RegExpExecArray) => string | null): Mapped {
  let text = "";
  const from: number[] = [];
  const to: number[] = [];
  let last = 0;
  let changed = false;
  pattern.lastIndex = 0;
  for (let hit = pattern.exec(m.text); hit; hit = pattern.exec(m.text)) {
    const out = decode(hit);
    if (out === null) continue;
    changed = true;
    for (let i = last; i < hit.index; i++) from.push(m.from[i]!), to.push(m.to[i]!);
    text += m.text.slice(last, hit.index);
    const start = m.from[hit.index]!;
    const end = m.to[hit.index + hit[0].length - 1]!;
    for (let i = 0; i < out.length; i++) from.push(start), to.push(end);
    text += out;
    last = hit.index + hit[0].length;
  }
  if (!changed) return m;
  for (let i = last; i < m.text.length; i++) from.push(m.from[i]!), to.push(m.to[i]!);
  return { text: text + m.text.slice(last), from, to };
}

const JSON_ESCAPE = /\\u([0-9a-fA-F]{4})|\\(["\\/bfnrt])/g;
const JSON_SIMPLE: Record<string, string> = { '"': '"', "\\": "\\", "/": "/", b: "\b", f: "\f", n: "\n", r: "\r", t: "\t" };
const ENTITY = /&#(\d{1,7});|&#x([0-9a-f]{1,6});|&([a-z]{2,8});/gi;
const NAMED: Record<string, string> = { nbsp: " ", amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", shy: "\u00ad", ensp: " ", emsp: " ", thinsp: " ", ndash: "-", mdash: "-", minus: "-", sol: "/", period: ".", lowbar: "_", colon: ":", comma: ",", num: "#", zwsp: "\u200b", zwnj: "\u200c", zwj: "\u200d", lrm: "\u200e", rlm: "\u200f" };
const PERCENT = /(?:%[0-9a-fA-F]{2})+/g;
const INVISIBLE = /[\u00ad\u061c\u180e\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069\ufeff]/g;
const NON_ASCII = /[^\x00-\x7f]/gu;

const fromCode = (code: number) => (code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : null);
function percent(run: string): string {
  try {
    return decodeURIComponent(run);
  } catch {
    return run.replace(/%([0-9a-fA-F]{2})/g, (_, h: string) => String.fromCharCode(Number.parseInt(h, 16)));
  }
}

/** A Unicode decimal digit's value: decimal digits come in blocks of ten, each starting at its zero. */
const zeros = new Map<number, string>();
function asciiDigit(code: number): string {
  let digit = zeros.get(code);
  if (digit === undefined) {
    let zero = code;
    while (zero > 0 && /\p{Nd}/u.test(String.fromCodePoint(zero - 1))) zero--;
    digit = String((code - zero) % 10);
    zeros.set(code, digit);
  }
  return digit;
}

const FOLDED: Record<string, string> = { "\u00df": "ss", "\u00e6": "ae", "\u00f8": "o", "\u0153": "oe", "\u0142": "l", "\u0111": "d", "\u00fe": "th" };
const fold = (ch: string) => FOLDED[ch.toLowerCase()] ?? ch.normalize("NFKD").replace(/\p{M}+/gu, "").toLowerCase();

const MARKER = /\[(?:card|secret):([^\]\s:]{1,64})(?::([a-z0-9_]{1,40}))?\]/g;

interface Read {
  /** Decoded, case kept: what base64 and hex are read from. */
  exact: Mapped;
  /** Decoded and folded: what details and their labels are looked for in, any marker already there blanked out. */
  folded: Mapped;
  /** The number markers an earlier scrub left, by card, in folded offsets. */
  marked: { id: string; start: number; end: number }[];
}

function read(text: string): Read {
  let m = mapped(text);
  for (let pass = 0; pass < 2; pass++) {
    m = rewrite(m, JSON_ESCAPE, (hit) => (hit[1] ? String.fromCharCode(Number.parseInt(hit[1], 16)) : JSON_SIMPLE[hit[2]!]!));
    m = rewrite(m, ENTITY, (hit) => (hit[1] ? fromCode(Number(hit[1])) : hit[2] ? fromCode(Number.parseInt(hit[2], 16)) : (NAMED[hit[3]!.toLowerCase()] ?? null)));
    m = rewrite(m, PERCENT, (hit) => percent(hit[0]));
  }
  m = rewrite(m, INVISIBLE, () => "");
  const exact = rewrite(m, NON_ASCII, (hit) => (/^\p{Nd}$/u.test(hit[0]) ? asciiDigit(hit[0].codePointAt(0)!) : null));
  const folded = rewrite(exact, NON_ASCII, (hit) => fold(hit[0]));
  const marked: Read["marked"] = [];
  // A plus is a space in a form's encoding.
  const blank = folded.text.toLowerCase().replace(/\+/g, " ").replace(MARKER, (whole: string, id: string, field: string | undefined, at: number) => {
    if (field === "number") marked.push({ id, start: at, end: at + whole.length });
    return "#".repeat(whole.length);
  });
  return { exact, folded: { ...folded, text: blank }, marked };
}

// Labels, in folded text: English, German, French, Spanish, Italian, Portuguese and Dutch.
// Longest first, so the label read is the whole of it (cvv2, not cvv).
const words = (list: string[]) => [...list].sort((a, b) => b.length - a.length).map((w) => w.replace(/[/.]/g, "\\$&").replace(/ /g, String.raw`[\s_.'\-]*`)).join("|");
const label = (list: string[], whole: boolean) => new RegExp(String.raw`(?<![a-z])(?:${words(list)})${whole ? "(?![a-z])" : ""}`, "g");
const EXPIRY_LABEL = label(
  [
    ...["exp", "exp date", "exp month", "exp year", "exp mm", "exp yy", "expiry", "expiry date", "expiry month", "expiry year", "expiration", "expiration date", "expiration month", "expiration year", "expires", "expire", "expiring", "valid thru", "valid through", "valid until", "good thru", "mm/yy", "mm/yyyy", "mm yy"],
    ...["ablauf", "ablaufdatum", "ablaufmonat", "ablaufjahr", "gultig bis", "verfall", "verfallsdatum", "verfalldatum", "lauft ab"],
    ...["date d expiration", "date dexpiration", "mois d expiration", "annee d expiration", "valable jusqu", "date de validite", "fin de validite"],
    ...["vencimiento", "fecha de vencimiento", "caducidad", "fecha de caducidad", "valida hasta", "vence", "mes de vencimiento", "ano de vencimiento"],
    ...["scadenza", "data di scadenza", "mese di scadenza", "anno di scadenza", "valida fino", "scade"],
    ...["validade", "data de validade", "vencimento", "data de vencimento", "valido ate", "expira"],
    ...["vervaldatum", "verloopdatum", "geldig tot", "vervalt", "verloopt"],
    ...["card", "carte", "karte", "kreditkarte", "tarjeta", "carta", "cartao", "kaart", "creditcard"],
  ],
  true,
);
const CODE_LABEL = label(
  [
    ...["cvv", "cvv2", "cvc", "cvc2", "cvn", "cid", "csc", "cvd", "cav2", "security code", "sec code", "card code", "verification code", "verification value", "verification number", "card verification", "card security code"],
    ...["prufnummer", "kartenprufnummer", "prufziffer", "sicherheitscode", "kartensicherheitscode"],
    ...["cryptogramme", "cryptogramme visuel", "code de securite", "code securite", "code de verification"],
    ...["codigo de seguridad", "codigo cvv", "codigo de verificacion"],
    ...["codice di sicurezza", "codice di verifica", "codice cvv"],
    ...["codigo de seguranca", "codigo de verificacao"],
    ...["beveiligingscode", "controlecode", "verificatiecode", "kaartcode"],
  ],
  true,
);
// A billing label may run into the word after it (billingAddress, billing_city).
const BILLING_LABEL = label(
  [
    ...["billing", "billed to", "bill to", "cardholder", "card holder", "name on card", "name on the card", "card name", "holder name"],
    ...["rechnungsadresse", "rechnungsanschrift", "karteninhaber", "rechnung an"],
    ...["adresse de facturation", "facturation", "titulaire", "nom du titulaire", "facture a"],
    ...["direccion de facturacion", "facturacion", "titular", "nombre del titular", "facturar a"],
    ...["indirizzo di fatturazione", "fatturazione", "titolare", "intestatario", "nome del titolare"],
    ...["endereco de cobranca", "endereco de faturamento", "cobranca", "faturamento", "nome do titular"],
    ...["factuuradres", "kaarthouder", "facturering", "factuur", "naam op de kaart", "rekeninghouder"],
  ],
  false,
);

const MONTHS: string[][] = [
  ["january", "januar", "janvier", "janv", "enero", "ene", "gennaio", "gen", "janeiro", "januari", "jan"],
  ["february", "februar", "fevrier", "fevr", "fev", "febrero", "febbraio", "fevereiro", "februari", "feb"],
  ["march", "marz", "maerz", "mars", "marzo", "marco", "maart", "mrt", "mar"],
  ["april", "avril", "avr", "abril", "abr", "aprile", "apr"],
  ["may", "mai", "mayo", "maggio", "mag", "maio", "mei"],
  ["june", "juni", "juin", "junio", "giugno", "giu", "junho", "jun"],
  ["july", "juli", "juillet", "juil", "julio", "luglio", "lug", "julho", "jul"],
  ["august", "aout", "agosto", "ago", "augustus", "aug"],
  ["september", "septembre", "septiembre", "setiembre", "settembre", "setembro", "sept", "sep", "set"],
  ["october", "oktober", "octobre", "octubre", "ottobre", "outubro", "okt", "oct", "ott", "out"],
  ["november", "novembre", "noviembre", "novembro", "nov"],
  ["december", "dezember", "decembre", "diciembre", "dicembre", "dezembro", "dez", "dec", "dic"],
];

interface Hit {
  start: number;
  end: number;
  field: string;
}

/** A run of digits, and whether it may stand between two groups of the number: part of a word, or inside a tag. */
interface Group {
  start: number;
  end: number;
  digits: string;
  aside: boolean;
}

/** The text's runs of digits. Digits in a field's name (n2, cc_3) or a tag's attribute (maxlength="4") are aside. */
function groupsOf(text: string): Group[] {
  const tags = [...text.matchAll(/<[a-z][^<>]{0,400}>/g)].map((t) => ({ start: t.index, end: t.index + t[0].length }));
  const groups: Group[] = [];
  let tag = 0;
  for (const g of text.matchAll(/[0-9]+/g)) {
    const end = g.index + g[0].length;
    while (tag < tags.length && tags[tag]!.end <= g.index) tag++;
    const inTag = tag < tags.length && tags[tag]!.start < g.index;
    const word = /[a-z_]/.test(text[g.index - 1] ?? "") || /[a-z_]/.test(text[end] ?? "");
    groups.push({ start: g.index, end, digits: g[0], aside: word || (inTag && !/value\s*=\s*["']?$/.test(text.slice(Math.max(0, g.index - 12), g.index))) });
  }
  return groups;
}

/** Where `number` is: its digits in order, in whole groups, each within GROUP_GAP of the last, past ASIDE_MAX groups aside. */
function numbersIn(groups: readonly Group[], number: string): Hit[] {
  // Where the number ends from each group and digit reached, once: groups aside could otherwise be tried in every
  // combination before a near miss fails.
  const ends = new Map<number, number | null>();
  const extend = (last: number, at: number): number | null => {
    if (at === number.length) return last;
    const key = last * (number.length + 1) + at;
    const known = ends.get(key);
    if (known !== undefined) return known;
    let end: number | null = null;
    for (let j = last + 1; j < groups.length && j - last <= ASIDE_MAX + 1 && groups[j]!.start - groups[last]!.end <= GROUP_GAP; j++) {
      const g = groups[j]!;
      if (number.startsWith(g.digits, at)) end = extend(j, at + g.digits.length);
      if (end !== null || !g.aside) break;
    }
    ends.set(key, end);
    return end;
  };
  const out: Hit[] = [];
  for (let i = 0; i < groups.length; i++) {
    if (!number.startsWith(groups[i]!.digits)) continue;
    const last = extend(i, groups[i]!.digits.length);
    if (last === null) continue;
    out.push({ start: groups[i]!.start, end: groups[last]!.end, field: "number" });
    i = last;
  }
  return out;
}

/** Whether a label ends within `reach` before `at` with no digit after it outside a tag, or any digits when `digits`. */
function labelled(text: string, at: number, labels: RegExp, reach: number, digits = false): boolean {
  const window = text.slice(Math.max(0, at - reach), at);
  let end = -1;
  labels.lastIndex = 0;
  for (let hit = labels.exec(window); hit; hit = labels.exec(window)) end = hit.index + hit[0].length;
  if (end < 0) return false;
  return digits || !/[0-9]/.test(window.slice(end).replace(/<[^<>]*>/g, ""));
}

const escaped = (text: string) => text.replace(/[\\^$.*+?()[\]{}|/]/g, "\\$&");

/** One card's details as found in a read text, its patterns made once. */
function finder({ id, secret }: KnownCard) {
  const month = String(Number(secret.expMonth));
  const mm = month.padStart(2, "0");
  const anyMonth = mm === month ? mm : `0?${month}`;
  const yyyy = secret.expYear.length === 2 ? `20${secret.expYear}` : secret.expYear;
  const year = `(?:${yyyy}|${yyyy.slice(-2)})`;
  const names = (MONTHS[Number(month) - 1] ?? []).join("|");
  const g = (source: string) => new RegExp(source, "g");
  const expiry: [RegExp, string][] = [
    // 12/27, 12/2027, 12-27, 12.27 and 2027-12, but not as part of a longer date (12/27/2026).
    [g(String.raw`(?<![0-9])(?<![0-9]\s?[/.\-]\s?)${anyMonth}\s{0,2}[/.\-]\s{0,2}${year}(?![0-9])(?!\s?[/.\-]\s?[0-9])`), "expiry"],
    [g(String.raw`(?<![0-9])(?<![0-9]\s?[/.\-]\s?)${yyyy}\s{0,2}[/.\-]\s{0,2}${anyMonth}(?![0-9])(?!\s?[/.\-]\s?[0-9])`), "expiry"],
    [g(String.raw`(?<![0-9])${mm}\s?${year}(?![0-9])`), "expiry"],
    // December 2027, dez. 2027, diciembre de 2027, Dec '27; not the day and month of 5 Dec 2027.
    ...(names ? [[g(String.raw`(?<![a-z])(?<!(?:^|[^0-9])[0-9]{1,2}(?:st|nd|rd|th|er|\.)?\s{1,2}(?:de\s+)?)(?:${names})\.?(?:(?:\s+(?:de|del)\s+|[\s,/\-]{1,3})${yyyy}|\s?['/\-]\s?${yyyy.slice(-2)})(?![0-9])`), "expiry"] as [RegExp, string]] : []),
  ];
  // A month and a year apart, as in "exp_month": 12, "exp_year": 2027, in either order.
  const apart: [RegExp, string][] = [
    [g(String.raw`(?<![0-9])${anyMonth}(?![0-9])(?=[^0-9]{1,64}${year}(?![0-9]))|(?<=(?<![0-9])${year}(?![0-9])[^0-9]{1,64})${anyMonth}(?![0-9])`), "exp_month"],
    [g(String.raw`(?<=(?<![0-9])${anyMonth}(?![0-9])[^0-9]{1,64})${year}(?![0-9])|(?<![0-9])${year}(?![0-9])(?=[^0-9]{1,64}${anyMonth}(?![0-9]))`), "exp_year"],
  ];
  const code = secret.cvv ? g(String.raw`(?<![0-9])${escaped(secret.cvv)}(?![0-9])`) : null;
  const billing: [RegExp, string][] = Object.entries(secret.billing ?? {}).flatMap(([key, value]) => {
    const parts = [...value.trim()].map(fold).join("").split(/[\s,]+/).filter(Boolean);
    if (parts.join("").length < 2) return [];
    return [[g(String.raw`(?<![a-z0-9])${parts.map(escaped).join(String.raw`[\s,]+`)}(?![a-z0-9])`), `billing_${key.replace(/_(?=\d)/, "")}`] as [RegExp, string]];
  });
  const all = (text: string, pattern: RegExp, field: string): Hit[] => {
    pattern.lastIndex = 0;
    const out: Hit[] = [];
    for (let hit = pattern.exec(text); hit; hit = pattern.exec(text)) out.push({ start: hit.index, end: hit.index + hit[0].length, field });
    return out;
  };
  return {
    id,
    numbers: (groups: readonly Group[]) => numbersIn(groups, secret.number),
    /** The expiry, code and billing values in `text` that are the card's: near one of `anchors`, or labelled. */
    context(text: string, anchors: readonly { start: number; end: number }[]): Hit[] {
      const near = (h: Hit) => anchors.some((n) => h.start < n.end + NEAR && h.end > n.start - NEAR);
      const out: Hit[] = [];
      const isExpiry = (h: Hit) => near(h) || labelled(text, h.start, EXPIRY_LABEL, LABEL_REACH.expiry);
      for (const [pattern, field] of expiry) out.push(...all(text, pattern, field).filter(isExpiry));
      // Of a month and a year apart, one taken for the card's takes the other with it.
      const halves = apart.flatMap(([pattern, field]) => all(text, pattern, field));
      const taken = halves.filter(isExpiry);
      out.push(...halves.filter((h) => taken.includes(h) || taken.some((t) => t.field !== h.field && Math.abs(t.start - h.start) <= 80)));
      if (code) out.push(...all(text, code, "cvv").filter((h) => near(h) || labelled(text, h.start, CODE_LABEL, LABEL_REACH.code)));
      for (const [pattern, field] of billing) out.push(...all(text, pattern, field).filter((h) => near(h) || labelled(text, h.start, BILLING_LABEL, LABEL_REACH.billing, true)));
      return out;
    },
  };
}

type Finder = ReturnType<typeof finder>;

/** Runs of base64 (wrapped across lines or not), of base64url and of hex, long enough to hold a detail. */
const ENCODED: { pattern: RegExp; decode: (run: string) => Buffer }[] = [
  { pattern: /(?<![A-Za-z0-9+/])[A-Za-z0-9+/](?:[A-Za-z0-9+/]|\r?\n(?=[A-Za-z0-9+/])){6,}={0,2}(?![A-Za-z0-9+/=])/g, decode: (run) => Buffer.from(run.replace(/\s+/g, ""), "base64") },
  { pattern: /(?<![A-Za-z0-9_-])[A-Za-z0-9_-](?:[A-Za-z0-9_-]|\r?\n(?=[A-Za-z0-9_-])){6,}={0,2}(?![A-Za-z0-9_=-])/g, decode: (run) => Buffer.from(run.replace(/\s+/g, ""), "base64url") },
  { pattern: /(?<![0-9a-fA-F])(?:[0-9a-fA-F]{2}){7,}(?![0-9a-fA-F])/g, decode: (run) => Buffer.from(run, "hex") },
];

const utf8 = new TextDecoder("utf-8", { fatal: true });
/** The text bytes decode to, when they are text: a run that only happens to be valid base64 or hex decodes to noise. */
function textOf(bytes: Buffer): string | null {
  if (bytes.length < 4) return null;
  let text: string;
  try {
    text = utf8.decode(bytes);
  } catch {
    return null;
  }
  const control = text.match(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g)?.length ?? 0;
  return control <= text.length * 0.05 ? text : null;
}

interface Span {
  start: number;
  end: number;
  marker: string;
}

/** Overlapping spans as one, under the marker of the one that starts first. */
function merged<S extends Span>(spans: S[]): S[] {
  spans.sort((a, b) => a.start - b.start || b.end - a.end);
  const out: S[] = [];
  for (const s of spans) {
    const last = out.at(-1);
    if (last && s.start < last.end) last.end = Math.max(last.end, s.end);
    else out.push({ ...s });
  }
  return out;
}

/** The first index of `m` read from at or after `at` in the original: `from` never goes down. */
function indexOf(m: Mapped, at: number): number {
  let lo = 0;
  let hi = m.from.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (m.from[mid]! < at) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/**
 * Every span of `text`, in its own offsets, that holds a detail; an encoded run that holds one is a span whole. An
 * encoded run is read in the context it sits in: near the card's number, all of it is; one that holds the number is
 * itself the number for what is near it. `near` names the cards whose number is beside the text itself.
 */
function spansOf(text: string, cards: readonly Finder[], depth = 0, near: ReadonlySet<string> = new Set()): Span[] {
  const r = read(text);
  const groups = groupsOf(r.folded.text);
  const back = (m: Mapped, start: number, end: number) => ({ start: m.from[start]!, end: m.to[end - 1]! });
  const whole = { start: -NEAR, end: r.folded.text.length + NEAR };
  const anchors = new Map(cards.map((card) => [card.id, [...card.numbers(groups), ...r.marked.filter((m) => m.id === card.id), ...(near.has(card.id) ? [whole] : [])] as { start: number; end: number; field?: string }[]]));
  const spans: Span[] = [];
  for (const card of cards) for (const h of anchors.get(card.id)!) if (h.field) spans.push({ ...back(r.folded, h.start, h.end), marker: `[card:${card.id}:number]` });
  if (depth < 2) {
    for (const { pattern, decode } of ENCODED) {
      for (const run of r.exact.text.matchAll(pattern)) {
        const inner = textOf(decode(run[0]));
        if (inner === null) continue;
        const at = back(r.exact, run.index, run.index + run[0].length);
        const folded = { start: indexOf(r.folded, at.start), end: indexOf(r.folded, at.end) };
        const beside = new Set(cards.filter((card) => anchors.get(card.id)!.some((n) => folded.start < n.end + NEAR && folded.end > n.start - NEAR)).map((card) => card.id));
        const found = spansOf(inner, cards, depth + 1, beside);
        if (!found.length) continue;
        spans.push({ ...at, marker: found[0]!.marker });
        for (const card of cards) if (found.some((f) => f.marker === `[card:${card.id}:number]`)) anchors.get(card.id)!.push(folded);
      }
    }
  }
  for (const card of cards) for (const h of card.context(r.folded.text, anchors.get(card.id)!)) spans.push({ ...back(r.folded, h.start, h.end), marker: `[card:${card.id}:${h.field}]` });
  return merged(spans);
}

/**
 * The text with a marker for each span. In JSON, a detail in a number's place (`[4111111111111111]`, `"cvc": 737`)
 * gets its marker in quotes, escaped as deep as the key or value before it, so the JSON still parses.
 */
function replaced(text: string, spans: readonly Span[], json: boolean): string {
  let out = "";
  let last = 0;
  for (const { start, end, marker } of spans) {
    const before = text.slice(Math.max(0, start - 200), start);
    const bare = json && /[0-9]/.test(text[start]!) && /[0-9]/.test(text[end - 1]!) && /(?:[[,]|"\s*:)\s*$/.test(before) && /^\s*[,\]}]/.test(text.slice(end, end + 8));
    const quote = bare ? `${/(\\*)"[^"]*$/.exec(before)?.[1] ?? ""}"` : "";
    out += text.slice(last, start) + quote + marker + quote;
    last = end;
  }
  return out + text.slice(last);
}

interface Value {
  start: number;
  end: number;
  string: boolean;
  depth: number;
}

const STRING = /"(?:[^"\\\u0000-\u001f]|\\(?:["\\/bfnrt]|u[0-9a-fA-F]{4}))*"/y;
const LITERAL = /-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?|true|false|null/y;
const SPACE = /[ \t\n\r]*/y;

/** Every value of a JSON text by where it starts and ends, or null when the text is not JSON. */
function valuesOf(text: string): Value[] | null {
  const values: Value[] = [];
  let i = 0;
  const take = (pattern: RegExp) => {
    pattern.lastIndex = i;
    const hit = pattern.exec(text);
    if (hit) i += hit[0].length;
    return hit !== null;
  };
  const value = (depth: number): boolean => {
    take(SPACE);
    const start = i;
    const open = text[i];
    if (open !== "{" && open !== "[") {
      const string = open === '"';
      if (!take(string ? STRING : LITERAL)) return false;
      values.push({ start, end: i, string, depth });
      return true;
    }
    const close = open === "{" ? "}" : "]";
    i++;
    take(SPACE);
    if (text[i] === close) i++;
    else {
      for (;;) {
        if (open === "{") {
          take(SPACE);
          if (!take(STRING)) return false;
          take(SPACE);
          if (text[i++] !== ":") return false;
        }
        if (!value(depth + 1)) return false;
        take(SPACE);
        const next = text[i++];
        if (next === ",") continue;
        if (next !== close) return false;
        break;
      }
    }
    values.push({ start, end: i, string: false, depth });
    return true;
  };
  try {
    if (!value(0)) return null;
  } catch {
    return null;
  }
  take(SPACE);
  return i === text.length ? values : null;
}

/**
 * Scrubs one text. JSON stays JSON: where a marker would break it, the smallest value around that detail (the number,
 * or the array or object a split number runs across) is replaced with the marker as a string instead. The whole text is
 * never that value: when only it holds the detail, each of its own fields the detail runs across is replaced, so a
 * result stays the object or array it was.
 */
function scrubText(text: string, cards: readonly Finder[]): string {
  const spans = spansOf(text, cards);
  if (spans.length === 0) return text;
  const json = /^\s*[[{"]/.test(text);
  const out = replaced(text, spans, json);
  if (!json) return out;
  const values = valuesOf(text);
  if (!values || valuesOf(out)) return out;
  const whole: Span[] = [];
  const inside: Span[] = [];
  for (const s of spans) {
    const around = values.filter((v) => v.start <= s.start && v.end >= s.end).reduce((a, b) => (b.end - b.start < a.end - a.start ? b : a));
    const marker = JSON.stringify(s.marker);
    if (around.string && around.start < s.start && around.end > s.end) inside.push(s);
    else if (around.depth > 0 || around.string || !/^\s*[[{]/.test(text)) whole.push({ start: around.start, end: around.end, marker });
    else for (const v of values) if (v.depth === 1 && v.start < s.end && v.end > s.start) whole.push({ start: v.start, end: v.end, marker });
  }
  const outer = merged(whole);
  const rest = inside.filter((s) => !outer.some((o) => s.start < o.end && s.end > o.start));
  return replaced(text, [...outer, ...rest].sort((a, b) => a.start - b.start), false);
}

/**
 * A scrubber for `cards`. A string is scrubbed as a text; an object or an array as its JSON, whole, so a number split
 * across its fields is found, and parsed back only when something was replaced; a number as its digits.
 */
export function cardScrubber(cards: readonly KnownCard[]): (value: unknown) => unknown {
  if (cards.length === 0) return (value) => value;
  const finders = cards.map(finder);
  const walk = (value: unknown): unknown => {
    if (typeof value === "string") return scrubText(value, finders);
    if (typeof value === "number" || typeof value === "bigint") {
      const text = String(value);
      const clean = scrubText(text, finders);
      return clean === text ? value : clean;
    }
    if (value instanceof Error) return new Error(scrubText(value.message, finders));
    if (!value || typeof value !== "object") return value;
    let json: string;
    try {
      json = JSON.stringify(value);
    } catch {
      return Array.isArray(value) ? value.map(walk) : Object.fromEntries(Object.entries(value).map(([k, v]) => [scrubText(k, finders), walk(v)]));
    }
    const clean = scrubText(json, finders);
    return clean === json ? value : JSON.parse(clean);
  };
  return walk;
}
