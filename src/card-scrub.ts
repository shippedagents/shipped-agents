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
 * The most characters between two groups of a card number's digits, of anything but digits, counting only text outside
 * HTML tags: a form's inputs, however many attributes they carry, are as close as the text between them.
 */
export const GROUP_GAP = 128;
/**
 * The most other runs of digits between two groups of the number: digits in a field's name (`part2`, `n_3`), or a JSON
 * value whose field is not the card's (`"len1": 4`). Digits inside a tag, outside its `value`, never count.
 */
export const ASIDE_MAX = 4;
/** How far before and after the card's number its expiry and billing values are taken as the card's. */
export const NEAR = 512;
/** How far after a label that names it a code, an expiry or a billing value is taken as the card's. */
export const LABEL_REACH = { code: 40, expiry: 40, billing: 160 } as const;
/**
 * A code, or an expiry written as digits alone (1227), is the card's beside the number or the expiry when at most this
 * many characters, none a letter or a digit, stand between them, tags aside.
 */
export const ADJACENT = 4;
/** A billing value shorter than this (CA, US) is taken only right after a label for its own field. */
export const BILLING_MIN = 4;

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
const escaped = (text: string) => text.replace(/[\\^$.*+?()[\]{}|/]/g, "\\$&");
// Longest first, so the label read is the whole of it (cvv2, not cvv).
const words = (list: string[]) => [...list].sort((a, b) => b.length - a.length).map((w) => escaped(w).replace(/ /g, String.raw`[\s_.'\-]*`)).join("|");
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
  ],
  true,
);
// A month or a year on its own field, which makes a pair beside the number an expiry.
const MONTH_YEAR_LABEL = label(["month", "year", "mm", "yy", "yyyy", "monat", "jahr", "mois", "annee", "mes", "ano", "mese", "anno", "maand", "jaar"], true);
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
// Labels for each billing field; a label may run into the word before it (billingCountry, billing_state).
const FIELD_LABELS: Record<string, RegExp> = Object.fromEntries(
  Object.entries({
    name: ["name", "holder", "cardholder", "nombre", "nom", "titular", "titulaire", "titolare", "naam", "karteninhaber", "nome", "inhaber"],
    line: ["address", "addr", "line", "street", "strasse", "adresse", "direccion", "indirizzo", "endereco", "adres", "straat", "rue", "calle", "via", "rua"],
    city: ["city", "town", "locality", "ort", "stadt", "ville", "ciudad", "citta", "cidade", "plaats", "stad", "localite", "localidad"],
    state: ["state", "province", "region", "county", "bundesland", "provincia", "estado", "regione", "provincie", "departement"],
    zip: ["zip", "zipcode", "postal", "postcode", "postal code", "plz", "postleitzahl", "code postal", "cp", "codigo postal", "cap", "cep"],
    country: ["country", "land", "pays", "pais", "paese", "nation", "country code"],
  }).map(([field, list]) => [field, new RegExp(String.raw`(?:${words(list)})(?:[\s"':=_\-]|<[^<>]{0,80}>){0,6}$`)]),
);
const fieldOf = (key: string) => (/zip|post/.test(key) ? "zip" : /country/.test(key) ? "country" : /state|province|region/.test(key) ? "state" : /city|town/.test(key) ? "city" : /line|address|street/.test(key) ? "line" : /name/.test(key) ? "name" : null);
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

/**
 * A run of digits the number may be made of. `aside` may also stand between two of its groups: digits in a word (a
 * field's name) or a JSON value whose field is not the card's. `field` is the stem of the JSON field the run is the
 * whole value of (`part` for `"part2": "1111"`); the groups of one number all come from fields alike. `at` and `till`
 * count only text outside tags.
 */
interface Group {
  start: number;
  end: number;
  digits: string;
  aside: boolean;
  field: string | null;
  at: number;
  till: number;
}

const TAG = /<[!/]?[a-z][^<>]{0,2000}>/g;
const ATTRIBUTE = /([a-z_:][-a-z0-9_:.]*)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/g;
const KEYED = /"([^"\\]{1,80})"\s*:\s*"?$/;
const CARD_FIELD = /card|pan|num|cc|digit|part|karte|carte|tarjeta|carta|cartao|kaart|nummer|numero/;

/**
 * The text's runs of digits, as the runs a number is read across in document order (text outside tags and `value`
 * attributes) and the runs of each other attribute's value, where a number is read whole (`data-pan`, `title`,
 * `aria-label`, `content`). Digits in a tag's or an attribute's name are not read, and an attribute's value is no
 * part of the document's order, so `id="cc-num-2"` or `maxlength="4"` between a form's inputs neither breaks nor
 * joins a number read across them.
 */
function groupsOf(text: string): Group[][] {
  const inTag = new Uint8Array(text.length);
  const values: { start: number; end: number; flow: boolean }[] = [];
  for (const tag of text.matchAll(TAG)) {
    inTag.fill(1, tag.index, tag.index + tag[0].length);
    for (const a of tag[0].slice(1).matchAll(ATTRIBUTE)) {
      const value = a[2] ?? a[3] ?? a[4] ?? "";
      const start = tag.index + 1 + a.index + a[0].length - value.length - (a[4] === undefined ? 1 : 0);
      values.push({ start, end: start + value.length, flow: a[1] === "value" });
    }
  }
  const outside = new Int32Array(text.length + 1);
  for (let i = 0; i < text.length; i++) outside[i + 1] = outside[i]! + (inTag[i] ? 0 : 1);
  const flow: Group[] = [];
  const attributes = new Map<number, Group[]>();
  let value = 0;
  for (const g of text.matchAll(/[0-9]+/g)) {
    const start = g.index;
    const end = start + g[0].length;
    const word = /[a-z_]/.test(text[start - 1] ?? "") || /[a-z_]/.test(text[end] ?? "");
    if (inTag[start]) {
      while (value < values.length && values[value]!.end <= start) value++;
      const within = values[value];
      if (!within || within.start > start) continue;
      if (within.flow) flow.push({ start, end, digits: g[0], aside: word, field: null, at: outside[start]!, till: outside[end]! });
      else attributes.set(value, [...(attributes.get(value) ?? []), { start, end, digits: g[0], aside: word, field: null, at: start, till: end }]);
      continue;
    }
    const key = KEYED.exec(text.slice(Math.max(0, start - 90), start))?.[1];
    const whole = key !== undefined && /^"?\s*(?:[,}\]]|$)/.test(text.slice(end, end + 4));
    const field = whole ? key.replace(/[0-9]+/g, "") : null;
    flow.push({ start, end, digits: g[0], aside: word || (field !== null && !CARD_FIELD.test(field)), field, at: outside[start]!, till: outside[end]! });
  }
  return [flow, ...attributes.values()];
}

/** Whether two JSON fields may hold parts of one number: named alike (part1, part2), or both named for a card. */
const alike = (a: string | null, b: string | null) => a === null || b === null || a === b || (CARD_FIELD.test(a) && CARD_FIELD.test(b));

/**
 * Where `number` is: its digits in order, in whole groups, each within GROUP_GAP of the last with at most ASIDE_MAX
 * runs aside between, and those taken from JSON fields all from fields alike.
 */
function numbersIn(groups: readonly Group[], number: string): Hit[] {
  // Where the number ends from each group, digit reached and stem, once: runs aside could otherwise be tried in every
  // combination before a near miss fails.
  const ends = new Map<string, number | null>();
  const extend = (last: number, at: number, field: string | null): number | null => {
    if (at === number.length) return last;
    const key = `${last}:${at}:${field ?? ""}`;
    const known = ends.get(key);
    if (known !== undefined) return known;
    let end: number | null = null;
    let aside = 0;
    for (let j = last + 1; j < groups.length && groups[j]!.at - groups[last]!.till <= GROUP_GAP; j++) {
      const g = groups[j]!;
      if (number.startsWith(g.digits, at) && alike(field, g.field)) end = extend(j, at + g.digits.length, field ?? g.field);
      if (end !== null || !g.aside || ++aside > ASIDE_MAX) break;
    }
    ends.set(key, end);
    return end;
  };
  const out: Hit[] = [];
  for (let i = 0; i < groups.length; i++) {
    if (!number.startsWith(groups[i]!.digits)) continue;
    const last = extend(i, groups[i]!.digits.length, groups[i]!.field);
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
  return digits || !window.slice(end).split(/<[^<>]*>/).some((part) => /[0-9]/.test(part));
}

/** Whether `a` and `b` (a before b) are adjacent: ADJACENT characters at most between them, none a letter or digit. */
function adjacent(text: string, a: { end: number }, b: { start: number }): boolean {
  if (b.start < a.end || b.start - a.end > 200) return false;
  const between = text.slice(a.end, b.start).split(/<[^<>]*>/);
  return between.every((part) => !/[a-z0-9]/.test(part)) && between.reduce((n, part) => n + part.length, 0) <= ADJACENT;
}

/** One card's details as found in a read text, its patterns made once. */
function finder({ id, secret }: KnownCard) {
  const month = String(Number(secret.expMonth));
  const mm = month.padStart(2, "0");
  const anyMonth = mm === month ? mm : `0?${month}`;
  const yyyy = secret.expYear.length === 2 ? `20${secret.expYear}` : secret.expYear;
  const year = `(?:${yyyy}|${yyyy.slice(-2)})`;
  const names = (MONTHS[Number(month) - 1] ?? []).join("|");
  const g = (source: string) => new RegExp(source, "g");
  const notDate = String.raw`(?<![0-9])(?<![0-9]\s?[/.\-]\s?)`;
  const notDateAfter = String.raw`(?![0-9])(?!\s?[/.\-]\s?[0-9])`;
  // 12/27, 12/2027, 12-27 and 2027-12, but not as part of a longer date (12/27/2026), and December 2027, dez. 2027,
  // diciembre de 2027, Dec '27, but not the day and month of 5 Dec 2027: near the number or after an expiry label.
  const written: RegExp[] = [
    g(String.raw`${notDate}${anyMonth}\s{0,2}[/\-]\s{0,2}${year}${notDateAfter}`),
    g(String.raw`${notDate}${yyyy}\s{0,2}[/\-]\s{0,2}${anyMonth}${notDateAfter}`),
    ...(names ? [g(String.raw`(?<![a-z])(?<!(?:^|[^0-9])[0-9]{1,2}(?:st|nd|rd|th|er|\.)?\s{1,2}(?:de\s+)?)(?:${names})\.?(?:(?:\s+(?:de|del)\s+|[\s,/\-]{1,3})${yyyy}|\s?['/\-]\s?${yyyy.slice(-2)})(?![0-9])`)] : []),
  ];
  // 12.27 and 2027.12, as often a price or a version: after an expiry label only.
  const dotted: RegExp[] = [g(String.raw`${notDate}${anyMonth}\s?\.\s?${year}${notDateAfter}`), g(String.raw`${notDate}${yyyy}\s?\.\s?${anyMonth}${notDateAfter}`)];
  // 1227 and 12 27: after an expiry label, or right beside the number.
  const compact = g(String.raw`(?<![0-9])${mm}\s?${year}(?![0-9])`);
  // A month and a year apart, as in "exp_month": 12, "exp_year": 2027, in either order.
  const apart: [RegExp, string][] = [
    [g(String.raw`(?<![0-9])${anyMonth}(?![0-9])(?=[^0-9]{1,64}${year}(?![0-9]))|(?<=(?<![0-9])${year}(?![0-9])[^0-9]{1,64})${anyMonth}(?![0-9])`), "exp_month"],
    [g(String.raw`(?<=(?<![0-9])${anyMonth}(?![0-9])[^0-9]{1,64})${year}(?![0-9])|(?<![0-9])${year}(?![0-9])(?=[^0-9]{1,64}${anyMonth}(?![0-9]))`), "exp_year"],
  ];
  const code = secret.cvv ? g(String.raw`(?<![0-9])${escaped(secret.cvv)}(?![0-9])`) : null;
  const billing = Object.entries(secret.billing ?? {}).flatMap(([key, value]) => {
    const parts = [...value.trim()].map(fold).join("").split(/[\s,]+/).filter(Boolean);
    const short = parts.join("").length < BILLING_MIN;
    const own = FIELD_LABELS[fieldOf(key.toLowerCase()) ?? ""];
    if (parts.length === 0 || (short && !own)) return [];
    return [{ pattern: g(String.raw`(?<![a-z0-9])${parts.map(escaped).join(String.raw`[\s,]+`)}(?![a-z0-9])`), field: `billing_${key.replace(/_(?=\d)/, "")}`, own: short ? own! : null }];
  });
  const all = (text: string, pattern: RegExp, field: string): Hit[] => {
    pattern.lastIndex = 0;
    const out: Hit[] = [];
    for (let hit = pattern.exec(text); hit; hit = pattern.exec(text)) out.push({ start: hit.index, end: hit.index + hit[0].length, field });
    return out;
  };
  return {
    id,
    numbers: (groups: readonly Group[][]) => groups.flatMap((runs) => numbersIn(runs, secret.number)),
    /**
     * The expiry, code and billing values in `text` that are the card's. `anchors` are where its number is (or a
     * marker left for it, or an encoded run that holds it); `near` marks one that stands for the whole text.
     */
    context(text: string, anchors: readonly { start: number; end: number; near?: boolean }[]): Hit[] {
      const near = (h: Hit) => anchors.some((n) => h.start < n.end + NEAR && h.end > n.start - NEAR);
      const besides = (h: Hit, to: readonly { start: number; end: number; near?: boolean }[]) => to.some((n) => !n.near && (adjacent(text, n, h) || adjacent(text, h, n)));
      const labelledExpiry = (h: Hit) => labelled(text, h.start, EXPIRY_LABEL, LABEL_REACH.expiry);
      const expiries = [
        ...written.flatMap((pattern) => all(text, pattern, "expiry").filter((h) => near(h) || labelledExpiry(h))),
        ...dotted.flatMap((pattern) => all(text, pattern, "expiry").filter(labelledExpiry)),
        ...all(text, compact, "expiry").filter((h) => labelledExpiry(h) || besides(h, anchors)),
      ];
      // Of a month and a year apart, one taken for the card's takes the other with it.
      const halves = apart.flatMap(([pattern, field]) => all(text, pattern, field));
      const taken = halves.filter((h) => labelledExpiry(h) || (near(h) && labelled(text, h.start, MONTH_YEAR_LABEL, LABEL_REACH.expiry)));
      expiries.push(...halves.filter((h) => taken.includes(h) || taken.some((t) => t.field !== h.field && Math.abs(t.start - h.start) <= 80)));
      const out = [...expiries];
      if (code) out.push(...all(text, code, "cvv").filter((h) => labelled(text, h.start, CODE_LABEL, LABEL_REACH.code) || besides(h, [...anchors, ...expiries])));
      for (const { pattern, field, own } of billing) {
        const theirs = (h: Hit) => near(h) || labelled(text, h.start, BILLING_LABEL, LABEL_REACH.billing, true);
        out.push(...all(text, pattern, field).filter((h) => theirs(h) && (!own || own.test(text.slice(Math.max(0, h.start - 200), h.start)))));
      }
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
  const whole = { start: -NEAR, end: r.folded.text.length + NEAR, near: true };
  const anchors = new Map(cards.map((card) => [card.id, [...card.numbers(groups), ...r.marked.filter((m) => m.id === card.id), ...(near.has(card.id) ? [whole] : [])] as { start: number; end: number; field?: string; near?: boolean }[]]));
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
