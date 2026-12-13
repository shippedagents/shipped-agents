// The code rules a commissioned run's report is held to before the desk takes it: what the agent wrote, held to the
// product's own bytes in the requests each finding cites, and kept to what the product's team needs. The desk's parts
// (the requests, the payments, where the run stopped) are the record's by construction and are not checked here.
import { parseUnits } from "viem";
import { exchangesOf, termsOf, type Exchange } from "./exchanges.ts";
import { pageText } from "./pagetext.ts";
import type { Line, Step } from "./lines.ts";
import { markedAsGuess, runsOwn, whyOf, type RunDelivery } from "./runpart.ts";
import { requestEntries, type Finding } from "./runreport.ts";
import { quotes } from "./runreport/v2/render.ts";

type Lines = readonly (Step | Line)[];

/**
 * One thing a report does not back or that does not belong in it: the rule, the part it is in, what to fix as the agent
 * reads it, why as the client reads it, and the sentence it is about when the rule is about one sentence.
 */
export interface Problem {
  rule: string;
  /** "summary", "result", "stops", or the finding it is in, counting from 1. */
  part: string;
  finding: number | null;
  text: string;
  why: string;
  sentence: { in: "title" | "text"; at: number } | null;
  /** A reading's passage from the request that shows otherwise, kept beside the finding when it is left out. */
  passage?: { request: number; text: string } | null;
  /** Sent back while a rewrite fits; after that, recorded for the client and nothing left out. */
  keep?: boolean;
}

/** A sentence that opens by pointing back at the one before it. */
const CONNECTIVE = /^(?:This|That|It|These|Those|So|But|However|Then)\b/;

/** The rules whose problems are listed first when a report goes back: what is not the product's, then facts. */
const ORDER = ["U1", "U2", "U3", "U4", "U5", "F1", "F2", "RC", "RN", "R5", "C1", "S2", "R1", "R2", "R3", "R4", "RW", "RG", "S1", "S3", "S4", "S5", "RR", "G1", "G2", "P1", "P2", "P3", "P4", "RP", "P5", "L1"];
/** At most this many problems are listed when a report goes back. */
export const LISTED = 20;
/**
 * The rules that leave a whole finding out when they still hold after the send-back: what it states is not backed, is
 * the run's and not the product's, says what an earlier finding says (the later of the two goes), or says only what the
 * request list shows. The others leave out the one sentence they are about (a finding left with none, or with what is
 * left pointing at nothing, goes), or leave the finding as written and say so to the client.
 */
/** The problems a reading finds, apart from the code rules'. */
export const READING_RULES = new Set(["RC", "RN", "RW", "RG", "RP", "RR"]);
/** Problems in the order a send-back lists them: what is not the product's, then facts. */
export const ordered = (problems: readonly Problem[]) => [...problems].sort((a, b) => ORDER.indexOf(a.rule) - ORDER.indexOf(b.rule));
const WHOLE = new Set(["F1", "F2", "R1", "R2", "R3", "R4", "R5", "S2", "C1", "G1", "G2", "P2", "P4"]);

const flat = (text: string) => text.replace(/\s+/g, " ").trim();
/** Case, spaces and quote marks folded away, so `price: "$1"` in a finding meets `"price":"$1"` in an answer. */
const fold = (text: string) => text.toLowerCase().replace(/[\s"'`‘’“”]+/g, "");
const words = (text: string) => text.split(/\s+/).filter(Boolean);

/** The shape the rules hold a report to, which the run is told in these same numbers (src/worker.ts). */
export const REPORT_LIMITS = { summarySentences: 2, summaryWords: 60, titleWords: 15, textWords: 120 } as const;
/** Stops inside a code span or a quote, set aside while a text is split into sentences and given back as they were. */
const HELD: Record<string, string> = { ".": "\uE000", "!": "\uE001", "?": "\uE002" };
const GIVEN_BACK = Object.fromEntries(Object.entries(HELD).map(([stop, held]) => [held, stop]));
export const sentencesOf = (text: string) =>
  flat(text.replace(/`[^`]*`|"[^"\n]*"|\u201c[^\u201d\n]*\u201d/g, (span) => span.replace(/[.!?]/g, (stop) => HELD[stop]!)))
    .split(/(?<=[.!?])\s+(?=[A-Z"“`(])/)
    .map((s) => s.replace(/[\uE000-\uE002]/g, (held) => GIVEN_BACK[held]!))
    .filter(Boolean);
const safeDecode = (text: string) => {
  try {
    return decodeURIComponent(text);
  } catch {
    return text;
  }
};
const ENTITIES: Record<string, string> = { nbsp: " ", amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", hellip: "…", rsquo: "’", lsquo: "‘", rdquo: "”", ldquo: "“", mdash: "—", ndash: "–" };
const decode = (html: string) =>
  html.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (whole, ref: string) => {
    if (ref[0] !== "#") return ENTITIES[ref.toLowerCase()] ?? whole;
    const point = ref[1] === "x" || ref[1] === "X" ? parseInt(ref.slice(2), 16) : Number(ref.slice(1));
    return Number.isFinite(point) && point > 0 && point < 0x110000 ? String.fromCodePoint(point) : whole;
  });
const canonical = (n: string) => (n.includes(".") ? String(Number(n)) : BigInt(n).toString());

/**
 * A request's own bytes as a finding may draw on them: its method and address, and what came back (status, location,
 * type, body, a paid 402's challenge body, and the units, asset, network and payee each offer decoded from its 402),
 * with the units of the payment the wallet signed. Never the desk's words about it (`asked`, `refused`, `declined`,
 * `paid.detail`) or the run's own headers and body.
 */
function bytesOf(x: Exchange): string {
  const body = x.body ?? "";
  const offers = x.offers.flatMap((o) => [o.units, o.asset, o.network, o.payTo ?? "", o.scheme]);
  return [`${x.method} ${x.url}`, safeDecode(x.url), String(x.status ?? ""), x.challenge ? String(x.challenge.status) : "", x.location ?? "", x.contentType ?? "", body, decode(body.replace(/<[^>]+>/g, " ")), x.challenge?.body ?? "", ...offers, x.paid?.units ?? "", termsOf(x)].join("\n");
}

/**
 * The product's text that counts only when a sentence says whose it is: the 402's decoded header (arbitrary JSON) and
 * the seller's reason for a payment. Quoted as such ("the 402's header says ..."), never as a fact of the desk's.
 */
const quotedOnly = (x: Exchange) => [x.challenge?.required === undefined ? "" : JSON.stringify(x.challenge.required), x.paid?.reason ?? ""].join("\n");
const SAYS_WHOSE = /\bheaders?\b|\breason\b/i;

/** The numbers a text gives standing alone: never digits inside an address, a hash, an id or a word. */
const numbersIn = (text: string) => new Set((text.match(/(?<![\w.])\d+(?:\.\d+)?(?!\w)/g) ?? []).map(canonical));

/** Networks by name, with the ids a 402 names them by. */
const NETWORKS: Record<string, string[]> = {
  Base: ["eip155:8453"],
  Solana: ["solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp"],
  Polygon: ["eip155:137"],
  Arbitrum: ["eip155:42161"],
  Optimism: ["eip155:10"],
  Ethereum: ["eip155:1"],
  Avalanche: ["eip155:43114"],
  "Robinhood Chain": ["eip155:4663"],
  "BNB Chain": ["eip155:56"],
  Sei: ["eip155:1329"],
  Celo: ["eip155:42220"],
  Gnosis: ["eip155:100"],
  Linea: ["eip155:59144"],
};
const TOKENS = /(?<![\w.])(\d+(?:\.\d+)?)\s?(USDC|USDG|USDT|EURC|PYUSD|ETH|SOL)\b/g;
const DOLLARS = /\$\s?(\d{1,3}(?:,\d{3})+(?:\.\d+)?|\d+(?:\.\d+)?)/g;
const SIX_DECIMALS = new Set(["USDC", "USDG", "USDT", "EURC", "PYUSD"]);
const URLS = /https?:\/\/[^\s<>`"'|*)]+/g;
const STATUS = /\b(?:answered|answers|returned|returns|responded with|responds with|came back with|status(?: code)?|HTTP)\s+(?:an?\s+)?([1-5]\d\d)\b|\ba ([1-5]\d\d)\b(?=\s+(?:error|response|answer|status))/gi;

const ABSENCE = /\b(?:not|no|never|missing|without|lacks?|lacking|absent|omits?|omitted|doesn't|don't|isn't|undocumented|nothing|silent)\b|\b(?:leaves?|left)(?:\s+\S+){0,3}\s+out\b/i;
const WHOLE_DOCS = /\b(?:the|its)\s+(?:docs|documentation|site|website)\s+(?:never|do(?:es)?\s+not|don't|doesn't|(?:is|are)\s+silent)\b|\bnowhere\b|\banywhere\b/i;
const UNDOCUMENTED = /\bnot documented\b|\bundocumented\b/i;
/** A page named in a sentence: a quoted or capitalised title before "page", a code span, an address or a path. */
const PAGE = /\b(?:[A-Z][\w-]*\s+){1,4}(?:page|pages|guide|reference)\b|“[^”]+”\s+page|"[^"]+"\s+page|`[^`]+`|https?:\/\/|(?<![\w])\/[a-z]/;
/** A docs page named by its title: "the Quickstart page", "the Quickstart and API reference pages". */
const PAGE_NAMED = /\b(?:[A-Z][\w-]*\s+){1,4}(?:page|pages|guide|reference)\b|“[^”]+”\s+page|"[^"]+"\s+page/;
const ONLY_IN = /\bonly\s+(?:on|in)\s+(?:the\s+)?/i;
const WHOLE_PAGE = /\bdominated by\b|\ball of\b|\bthe only\b/i;
const RULE_FROM_ONE = /\bevery (?:answer|call|response|time)\b|\balways\b|\bby design\b/i;
const EVERY_PAGE = /\bevery page\b/i;
const GUESS = /\b(?:a guess|probably|presumably|likely|not tested|untested|unconfirmed|seems to)\b/gi;
/** A title that marks its own guess: it opens with "Guess", or a word that hedges carries it. */
const TITLE_GUESS = /^\W*guess\b|\b(?:may|might|could|possibly|appears to|seems to)\b/i;
/** A sentence that gives a page or an answer as the one saying what follows: "the Payments page says ...". */
const SAYS = /\b(?:says?|said|states?|stated|notes?|warns?|reads|tells?|writes?)\b/i;
const SAYER = /\b(?:page|pages|guide|reference|docs|documentation|answer|response|error|header|body)\b/i;
// Each phrase is the run's: its own wallet and payment, its reading and tools, its brief. A product's wallet that
// holds something, or a product that truncates its own answers, is the product's and passes.
const RUN_WALLET = /\bthe paying wallet\b|\bthe run's wallet\b|\b(?:our|my) wallet\b|\bthe wallet's balance\b|\bthe balance fell\b|\bthe wallet (?:held|had)\b|\bthe payer'?s (?:funds|balance|wallet)\b/gi;
const NO_FUNDS = /\bheld no funds\b|\bhad no funds\b|\bheld less than\b/i;
const RUN_PAYMENT = /\bthe payment went through\b|\bwas charged\b|\bnothing was charged\b|\bleft the wallet\b|\bpaid the\b[^.]{0,40}\boffer\b|\bcorrectly signed\b/gi;
const RUN_READING = /\bthe record\b(?![-\s]+(?:type|types|set|sets|id|ids|field|fields|format|formats|count|name|names|key|keys|value|values|class|data|entry|entries)\b)|\bnot parsed here\b|\bthe part I read\b|\bI read\b|\bmy client\b|\bthis run\b|\b100,?000 characters\b|\b(?:was|were|got)\s+(?:cut off|truncated)\b(?![^.]{0,30}\b(?:at|to|after)\s+\d)|\bhttp_request\b|\bwallet_status\b|\btime_left\b|\bpay_transfer\b|\bbuy_card\b|\bmaxPay\b/gi;
const BRIEF = /\bthe brief\b|\bas asked\b|\bthe product description\b/gi;
const FIRST_PERSON = /(?<![\w'-])(?:I|I'm|I've|I'd|[Mm]e|[Mm]y|[Mm]ine|[Ww]e|[Ww]e're|[Ww]e've|[Oo]ur|[Oo]urs|[Uu]s)(?![\w'-])/;
const WORKED = /\b(?:works?|worked|working|succeeds?|succeeded|matches|matched|as documented|is correct|are correct|returns? 200|answered 200)\b/i;
const CONTRAST = /\b(?:but|however|though|although|yet|while|except|only|not|no|never|missing|without|instead|unlike|whereas)\b/i;
const FILLER = /\bnot a defect\b|\bworth noting\b|\bfor what it's worth\b|\bminor:/i;
const MARKDOWN = /(?:^|\n)\s*(?:#{1,6}\s|[-*+]\s|\d+\.\s|>\s|\|)|```/;
const REQUEST_NUMBER = /\brequests?\s+#?\d+\b/i;
const NUMBER_WORDS: Record<string, number> = Object.fromEntries("zero one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen seventeen eighteen nineteen twenty".split(" ").map((w, i) => [w, i]));
const TIME_UNITS = /^(?:seconds|secs|minutes|mins|hours|hrs|days|weeks|months|years|milliseconds|ms)$/;
const COUNT = new RegExp(`\\b(\\d+|${Object.keys(NUMBER_WORDS).join("|")})\\s+(?:[a-z-]+\\s+){0,2}([a-z_]+s)\\b`, "gi");
const STOP_WORDS = new Set("a an the of to in on at for and or but is are was were be been it its this that these those with by as from not no".split(" "));
const content = (text: string) => new Set(words(text.toLowerCase().replace(/[^a-z0-9_./-]+/g, " ")).map((w) => w.replace(/[./-]+$/, "")).filter((w) => w.length > 2 && !STOP_WORDS.has(w)));
/** How much of `a`'s content words are in `b`, over the smaller of the two. */
const overlap = (a: Set<string>, b: Set<string>) => (a.size === 0 || b.size === 0 ? 0 : [...a].filter((w) => b.has(w)).length / Math.min(a.size, b.size));
/** How much of `a`'s own content words are in `b`: a sentence that adds to `b`'s point is not a repeat of it. */
const within = (a: Set<string>, b: Set<string>) => (a.size === 0 ? 0 : [...a].filter((w) => b.has(w)).length / a.size);

/** Text outside quotes and code spans: the agent's own words, where its voice is judged. */
const ownWords = (text: string) => text.replace(/`[^`]*`/g, " ").replace(/"[^"\n]*"|“[^”\n]*”/g, " ");

/** The thresholds the rules that compare text use. */
export const THRESHOLDS = { sameFindings: 0.6, repeatsSummary: 0.7, listOnly: 0.8, saidAgain: 0.8 };

/** What a set of requests gives as evidence: their bytes, what counts only when quoted as such, and their statuses. */
interface Evidence {
  bytes: string;
  quoted: string;
  statuses: Set<number>;
}
/** A paid request answered twice: its 402 before the payment, then what came back after it. */
const answeredWith = (x: Exchange) => [x.challenge?.status, x.status].filter((s): s is number => typeof s === "number");
/**
 * What a finding's own words may say a request shows: its bytes, with a page as text (hidden text marked) in place of
 * its markup, so a class name, an attribute or a script is never shown by a page. A passage copied from an answer is
 * held to its bytes as they came.
 */
const shownOf = (x: Exchange) => (isHtml(x) ? bytesOf({ ...x, body: pageText(x.body ?? "") }) : bytesOf(x));
const evidenceOf = (xs: readonly Exchange[]): Evidence => ({ bytes: xs.map(shownOf).join("\n"), quoted: xs.map(quotedOnly).join("\n"), statuses: new Set(xs.flatMap(answeredWith)) });

/** A page's name as a sentence names it: its title up to any " | " or " - ". */
const pageName = (x: Exchange) => (/html/i.test(x.contentType ?? "") ? (titleOf(x.body ?? "")?.split(/\s+[|\-–—]\s+/)[0]?.trim() ?? null) : null);
const escaped = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** The requests a sentence names: by path or address, or a page by its name followed by "page" or quoted. */
function namedIn(sentence: string, xs: readonly Exchange[]): Exchange[] {
  return namedAt(sentence, xs).map((n) => n.x);
}

/** The requests a sentence names, each with where it is first named. */
function namedAt(sentence: string, xs: readonly Exchange[]): { x: Exchange; at: number }[] {
  return xs.flatMap((x) => {
    const at = nameIndex(sentence, x);
    return at === -1 ? [] : [{ x, at }];
  });
}

/** Where a sentence first names a request, or -1. */
function nameIndex(sentence: string, x: Exchange): number {
  const byUrl = sentence.indexOf(x.url.split("?")[0]!);
  if (/^https?:/.test(x.url) && byUrl !== -1) return byUrl;
  const path = safeDecode(new URL(x.url, "https://x.invalid").pathname);
  const byPath = path.length > 1 ? sentence.search(new RegExp(`(?<![\\w/])${escaped(path)}(?![\\w/-])`)) : -1;
  if (byPath !== -1) return byPath;
  // A path's last segment names its request when it reads as a name, not a word ("openapi.json", "price-feed"), or is
  // written as a path ("/plain"); never inside a URL.
  const last = path.split("/").filter(Boolean).at(-1);
  const segment = last && last.length >= 3 ? (/[._-]/.test(last) ? new RegExp(`(?<![\\w/-])${escaped(last)}(?![\\w-])`, "i") : new RegExp(`(?<![\\w/])/${escaped(last)}(?![\\w/-])`, "i")) : null;
  const bySegment = segment ? sentence.replace(URLS, (url) => " ".repeat(url.length)).search(segment) : -1;
  if (bySegment !== -1) return bySegment;
  // A page's title names it anywhere, unless the title is a common word ("API", "Docs"): then only before "page" or
  // in quotes, so "the API then returned" names no page.
  // A page's heading in quotes names it too: "All four checks in "Verify us" matched".
  const headings = isHtml(x) ? [...(x.body ?? "").matchAll(/<h[1-3][^>]*>([\s\S]*?)<\/h[1-3]>/gi)].map((m) => flat(decode(m[1]!.replace(/<[^>]+>/g, " ")))).filter((h) => h.length >= 3) : [];
  const byHeading = headings.map((h) => sentence.search(new RegExp(`["\u201c]${escaped(h)}["\u201d]`, "i"))).filter((i) => i !== -1);
  if (byHeading.length) return Math.min(...byHeading);
  const name = pageName(x);
  if (name === null || name.length < 2) return -1;
  const title = escaped(name);
  return sentence.search(new RegExp(GENERIC_TITLE.test(name) ? `(?<![\\w-])${title}\\s+(?:page|pages|guide)\\b|"${title}"` : `(?<![\\w-])${title}(?![\\w-])`, "i"));
}

/** The clause of a sentence a position is in: between commas, semicolons, "but", "while" and "whereas". */
function clauseAround(sentence: string, at: number): { start: number; end: number } {
  let start = 0;
  let end = sentence.length;
  for (const m of sentence.matchAll(/[;,]|\b(?:but|while|whereas)\b/gi)) {
    if (m.index! + m[0].length <= at) start = m.index! + m[0].length;
    else if (m.index! >= at) {
      end = m.index!;
      break;
    }
  }
  return { start, end };
}

const GENERIC_TITLE = /^(?:api|docs?|documentation|home|index|reference|guide|overview|start|pricing|help)$/i;
const isHtml = (x: Exchange) => /html/i.test(x.contentType ?? "");
/** What a page does when a quote is its words. */
const SAYING = /\b(?:says?|said|lists?|gives?|documents?|promises?|states?|shows?|reads|writes?|names?)\b/gi;
/** A sentence that sets a page against an answer. */
const CONTRASTS = /\b(?:but|while|whereas|instead)\b/i;
/** A clause that gives a page as the one saying what follows: "the Quickstart says", "the docs promise". */
const ATTRIBUTES = /\b(?:says?|lists?|documents?|promises?|states?|claims?|describes?)\b/i;
const SOURCE = /\b(?:page|pages|docs|documentation|reference|guide|quickstart)\b/i;

/** Each quote and code span in some sentences, with the sentence it is in; a quote cut with an ellipsis counts by its pieces. */
function quotesIn(sentences: readonly string[]): { text: string; sentence: string }[] {
  const found: { text: string; sentence: string }[] = [];
  for (const sentence of sentences) {
    for (const m of sentence.replace(/`([^`\n]*)`/g, (_, c: string) => c.replace(/["“”]/g, "")).matchAll(/"([^"\n]*)"|“([^”\n]*)”/g)) {
      const quote = (m[1] ?? m[2]!).trim().replace(/[.,;:!?]+$/, "");
      found.push(...quote.split(/\s*(?:…|\.\.\.)\s*/).filter((p) => p.length >= 3).map((text) => ({ text, sentence })));
    }
    for (const m of sentence.matchAll(/`([^`\n]+)`/g)) {
      const span = m[1]!.trim().replace(/^(?:GET|POST|PUT|PATCH|DELETE|HEAD)\s+/, "");
      if (span.length >= 2 && !/…|\.\.\./.test(span)) found.push({ text: span, sentence });
    }
  }
  return found;
}

/**
 * What some text gives as the product's own that its requests do not hold: a quote or code span (held to the requests
 * its sentence names, else to them all), a URL, a status (held to the statuses they answered with), an amount in a token
 * or in dollars, a network, a chain id, an address or a hash. `skip` passes over the sentences another rule holds.
 */
function unbackedIn(sentences: readonly string[], own: string, xs: readonly Exchange[], skip: (q: { text: string; sentence: string }) => boolean = () => false): string[] {
  const e = evidenceOf(xs);
  const folded = fold(e.bytes);
  const numbers = numbersIn(e.bytes);
  const found = (t: string) => folded.includes(fold(t)) || folded.includes(fold(safeDecode(t)));
  const amount = (n: string) => numbers.has(canonical(n)) || numbers.has(parseUnits(n, 6).toString());
  const out: string[] = [];
  for (const q of quotesIn(sentences)) {
    if (skip(q)) continue;
    // A quote is held to the request named nearest before it in its clause. One that something is said to be missing
    // from (an absence word before it in its clause) is held to every cited request, not to the page said to lack it.
    // A quote with no request named in its clause is held to what the sentence names: when it names more than one, or
    // sets a page against an answer, to all it names and every cited answer that is not a page.
    const at = Math.max(0, q.sentence.indexOf(q.text));
    const clause = clauseAround(q.sentence, at);
    // A request named inside the quote itself is what the quote says, not who says it.
    const named = namedAt(q.sentence, xs).filter((n) => n.at < at || n.at >= at + q.text.length);
    // Who says it: never a request named only inside a code span or another quote, nor the topic a sentence opens with
    // ("For `/v1/audio/speech`:"). With "says", "shows", "lists", "gives" and the like ahead of the quote in its clause,
    // the subject of the last of them (the first request its clause names before it); else the request named nearest
    // before the quote ("llms.txt says /api/search will "…"" is llms.txt's).
    const spans = [...q.sentence.matchAll(/`[^`]*`|"[^"\n]*"|\u201c[^\u201d\n]*\u201d/g)].map((m) => [m.index!, m.index! + m[0].length] as const);
    const topic = /^\s*For\s+[^:]{1,80}:/i.exec(q.sentence)?.[0].length ?? 0;
    const sayers = named.filter((n) => n.at >= topic && !spans.some(([a, b]) => n.at >= a && n.at < b));
    const verbs = [...q.sentence.slice(clause.start, at).matchAll(SAYING)].map((m) => clause.start + m.index!);
    const upTo = verbs.length ? verbs.at(-1)! : at;
    const before = sayers.filter((n) => n.at >= clause.start && n.at < upTo);
    // The subject of the last verb: the first request named after the verb before it, or, when none is ("shows X and
    // says Y"), the subject that verb shares.
    const subject = () => {
      for (let i = verbs.length - 1; i >= 0; i -= 1) {
        const from = i === 0 ? clause.start : verbs[i - 1]!;
        const own = sayers.filter((n) => n.at >= from && n.at < verbs[i]!);
        if (own.length) return Math.min(...own.map((n) => n.at));
      }
      return -1;
    };
    const nearest = !before.length ? -1 : verbs.length ? subject() : Math.max(...before.map((n) => n.at));
    const leading = ownWords(q.sentence.slice(clause.start, at));
    const trailing = ownWords(q.sentence.slice(at + q.text.length, clause.end)).replace(/^[`"\u201d\s]+/, "");
    // Or a relative clause after the term says so ("`at`, which the API page does not document"), for every place the
    // same term is quoted in the sentence.
    const relative = [...q.sentence.matchAll(new RegExp(`${escaped(q.text)}[^.;]{0,60}?\\b(?:which|that)\\b([^;.]*)`, "g"))].some((m) => ABSENCE.test(m[1]!));
    const absent = relative || ABSENCE.test(leading) || (/\b(?:leaves?|left)(?:\s+\S+){0,2}\s*$/i.test(leading) && /^(?:\S+\s+){0,2}out\b/i.test(trailing));
    const whole = named.map((n) => n.x);
    // A quote that is itself a request's path or address ("`/docs/quickstart`") is backed by that request too.
    const itself = namedAt(q.text, xs).map((n) => n.x);
    // A quote given as said by something the clause does not name ("It says", "the docs give") is held to them all.
    const unnamedSayer = verbs.length > 0 && before.length === 0;
    const where = evidenceOf(absent || unnamedSayer || !whole.length ? xs : [...new Set([...itself, ...(nearest !== -1 ? before.filter((n) => n.at === nearest).map((n) => n.x) : [...whole, ...xs.filter((x) => !isHtml(x))])])]);
    const held = fold(where.bytes).includes(fold(q.text)) || fold(where.bytes).includes(fold(safeDecode(q.text)));
    if (!held && !(SAYS_WHOSE.test(q.sentence) && fold(where.quoted).includes(fold(q.text)))) out.push(q.text);
  }
  for (const raw of own.match(URLS) ?? []) {
    const url = raw.replace(/[.,;:!?]+$/, "");
    if (!found(url)) out.push(url);
  }
  // A status is held to what the cited requests answered; only in a clause that gives a page as saying it may that
  // page's own text back it ("the Quickstart says this request answers 402").
  const pages = numbersIn(xs.filter(isHtml).map(shownOf).join("\n"));
  // Clauses of the text's own words, quotes taken out before it is split, so a quote's full stop splits nothing.
  for (const clause of own.split("\n").flatMap((part) => sentencesOf(part)).flatMap((sentence) => sentence.split(/[;,]|\b(?:but|while|whereas|and)\b/i))) {
    const attributed = ATTRIBUTES.test(clause) && (SOURCE.test(clause) || namedIn(clause, xs.filter(isHtml)).length > 0);
    for (const m of clause.matchAll(STATUS)) {
      const code = m[1] ?? m[2]!;
      if (!e.statuses.has(Number(code)) && !(attributed && pages.has(code))) out.push(m[0]);
    }
  }
  for (const m of own.matchAll(TOKENS)) {
    const [whole, n, token] = [m[0], m[1]!, m[2]!];
    if (Number(n) === 0 || numbers.has(canonical(n)) || (SIX_DECIMALS.has(token) && numbers.has(parseUnits(n, 6).toString()))) continue;
    out.push(whole);
  }
  for (const m of own.matchAll(DOLLARS)) {
    const n = m[1]!.replace(/,/g, "");
    if (Number(n) !== 0 && !amount(n)) out.push(m[0]);
  }
  for (const [name, ids] of Object.entries(NETWORKS)) {
    if (!new RegExp(`\\b${name}\\b`).test(own)) continue;
    if (!new RegExp(`\\b${name}\\b`, name === "Base" ? "" : "i").test(e.bytes) && !ids.some((id) => e.bytes.includes(id))) out.push(name);
  }
  for (const id of own.match(/\b(?:eip155:\d+|solana:[1-9A-HJ-NP-Za-km-z]{8,})\b/g) ?? []) if (!found(id)) out.push(id);
  for (const hex of own.match(/\b0x[0-9a-fA-F]{40}(?:[0-9a-fA-F]{24})?\b/g) ?? []) if (!found(hex)) out.push(hex);
  return [...new Set(out)];
}

/** The facts a text gives: quotes and code spans, URLs, addresses and hashes, paths, numbers and field names. */
function factsOf(text: string): Set<string> {
  const own = ownWords(text);
  return new Set([
    ...quotesIn(sentencesOf(text)).map((q) => fold(q.text)),
    ...(own.match(URLS) ?? []).map((u) => u.replace(/[.,;:!?]+$/, "")),
    ...(own.match(/\b0x[0-9a-fA-F]{6,}\b/g) ?? []).map((h) => h.toLowerCase()),
    ...(own.replace(URLS, " ").match(/(?<![\w/:.@])\/[A-Za-z0-9_\-.{}:]+(?:\/[A-Za-z0-9_\-.{}:]*)*/g) ?? []).map((p) => p.replace(/[.,;:]+$/, "")),
    ...(own.match(/(?<![\w.])\d+(?:\.\d+)?(?!\w)/g) ?? []).map(canonical),
    ...(own.match(/\b[a-z][a-z0-9]*(?:_[a-z0-9]+)+\b|\b[a-z]+[A-Z][A-Za-z0-9]*\b/g) ?? []),
  ]);
}

/** Whether a sentence gives one of the product's facts: a quote or code span, a URL, a path, a status or an amount. */
function hasFact(sentence: string): boolean {
  const own = ownWords(sentence);
  return quotesIn([sentence]).length > 0 || [URLS, STATUS, TOKENS, DOLLARS].some((r) => new RegExp(r.source, "i").test(own)) || /(?<![\w/:.@])\/[A-Za-z0-9_\-.{}:]+/.test(own);
}

/** The first phrase of the run's own a text holds, or null: never a phrase the requests' own bytes hold. */
function runPhrase(pattern: RegExp, text: string, bytes: string): string | null {
  const folded = fold(bytes);
  for (const m of text.matchAll(pattern)) if (!folded.includes(fold(m[0]))) return m[0];
  return null;
}

/** A sentence of a finding said again: the finding, the sentence, what already says it, and the share of its words there. */
export interface SaidAgain {
  finding: number;
  sentence: string;
  of: string;
  share: number;
}

/**
 * The sentences of each finding's text that say again what its title, its stop's line or an earlier sentence of the
 * same text says: at least `threshold` of their content words are there already. A stop's line gives the call, its
 * status and type, and the answer's excerpt unless the finding quotes the answer (src/runreport/v2/render.ts). Not one
 * of the rules a report is held to: nothing is sent back or left out for it. The editing pass is given these sentences
 * to delete (src/reportedit.ts).
 */
export function saidAgain(run: Pick<RunDelivery, "findings" | "stops">, lines: Lines, threshold = THRESHOLDS.saidAgain): SaidAgain[] {
  const byRequest = new Map(exchangesOf(lines).filter((x) => x.request !== null).map((x) => [x.request!, x]));
  const apart = (text: string) => text.replace(/[/?=&.:]+/g, " ");
  return run.findings.flatMap((f, i) => {
    const stop = run.stops.find((s) => s.finding === i + 1);
    const x = stop ? byRequest.get(stop.request) : undefined;
    const line = x && `${x.method} ${safeDecode(x.url)} answered ${x.status ?? ""} ${x.contentType ?? ""} ${quotes(f, x) ? "" : [...(x.body ?? "")].slice(0, 300).join("")}`;
    const said: [string, Set<string>][] = [["its title", content(apart(f.title))], ...(line ? [["its stop's line", content(apart(line))] as [string, Set<string>]] : [])];
    const sentences = sentencesOf(f.text);
    return sentences.flatMap((sentence, at) => {
      const own = content(apart(sentence));
      if (own.size < SAID_AGAIN_WORDS) return [];
      const against = [...said, ...sentences.slice(0, at).map((t, n): [string, Set<string>] => [`sentence ${n + 1}`, content(apart(t))])];
      const best = against.map(([of, words]) => ({ of, share: within(own, words) })).sort((a, b) => b.share - a.share)[0];
      return best && best.share >= threshold ? [{ finding: i + 1, sentence, of: best.of, share: best.share }] : [];
    });
  });
}
/** Words that say money changed hands: true only of a payment the record shows settled. */
const PAID_WORDS = /\b(charged|paid for|bought|purchased|cost us|spent)\b/gi;

/** A word of the summary or a finding that says a payment was made, where the record shows none settled. */
export interface PaidWord {
  part: string;
  sentence: string;
  word: string;
}

/**
 * The sentences that say a payment was made ("charged", "paid for", "bought" and kin) in a run whose record shows no
 * payment settled. Not one of the rules a report is held to: the editing pass replaces the word with "asked", the 402's
 * own word for what it wanted, or deletes its clause (src/reportedit.ts).
 */
export function paidWords(delivery: { summary: string; run: Pick<RunDelivery, "findings"> }, lines: Lines): PaidWord[] {
  if (exchangesOf(lines).some((x) => x.paid && (x.paid.status === "settled" || x.paid.status === "used") && x.paid.units !== "0")) return [];
  const parts: [string, string][] = [["the summary", delivery.summary], ...delivery.run.findings.map((f, i): [string, string] => [`finding ${i + 1}`, f.text])];
  return parts.flatMap(([part, text]) => sentencesOf(text).flatMap((sentence) => {
    const own = sentence.replace(/`[^`]*`|"[^"\n]*"|“[^”\n]*”/g, (quote) => " ".repeat(quote.length));
    const claim = own.replace(/\b(?:does|do|did)\s+not\s+match\b/gi, "");
    if (/\b(?:not|never|nothing|neither|none|without|would|could|might|may|will|if|unless|whether)\b|n['’]t\b|\bno\s+(?:payment|charge|fee|money|amount)\b/i.test(claim)) return [];
    const m = [...own.matchAll(PAID_WORDS)].find((match) => {
      const before = own.slice(0, match.index).split(/[;,]|\b(?:and|but)\b/i).at(-1)!;
      const after = own.slice(match.index! + match[0].length);
      const price = /\b(?:price|amount|fee)\s+$/i.test(before);
      if (/^\s+(?:nothing|no\b|neither\b)/i.test(after) || /\b(?:no|without)\s+(?:price|amount|fee)\s+$/i.test(before)) return false;
      // A comparison may deny a match while still calling an unpaid offer "the price charged".
      if (!price && /\b(?:not|never|nothing|no|without|would|could|might|may|will|if|unless|whether)\b|n't\b/i.test(before)) return false;
      if (/\b(?:docs?|documentation|page|catalog|website)\b[^.!?]*\b(?:says?|said|states?|stated|lists?|listed|describes?|described|explains?|explained)\b/i.test(own.slice(0, match.index))) return false;
      if (match[1]!.toLowerCase() === "charged" && /\b(?:is|are|be|get|gets)\s+$/i.test(before)) return false;
      if (match[1]!.toLowerCase() === "spent" && !/^\s+(?:money\b|[$€£]\s*\d|\d[\d,.]*\s*(?:USDG?|USDC|USDT|ETH|BTC|EUR|GBP|dollars?|euros?|pounds?)\b)/i.test(after)) return false;
      return true;
    });
    return m ? [{ part, sentence, word: m[1]! }] : [];
  }));
}

/** A sentence with fewer content words than this says too little to be held to repeat anything. */
const SAID_AGAIN_WORDS = 4;

/** Everything in a run's delivery the record does not back, or that does not belong in a report to the product's team. */
export function holdToRecord(delivery: { summary: string; run: RunDelivery }, lines: Lines, { timeUp = false }: { timeUp?: boolean } = {}): Problem[] {
  const exchanges = exchangesOf(lines).filter((x) => x.request !== null);
  const byRequest = new Map(exchanges.map((x) => [x.request!, x]));
  const highest = Math.max(0, ...exchanges.map((x) => x.request!));
  const { run, summary } = delivery;
  const problems: Problem[] = [];
  const add = (rule: string, part: string, finding: number | null, text: string, why: string, sentence: Problem["sentence"] = null) => problems.push({ rule, part, finding, text, why, sentence });
  const success = (x: Exchange | undefined) => x !== undefined && x.status !== null && x.status >= 200 && x.status < 300;
  const ownSummary = ownWords(summary);
  // What a request holds: its answer, the 402's terms as the desk records them, and the desk's own line for it.
  const listed = requestEntries(lines);
  const held = (x: Exchange) => `${bytesOf(x)}\n${listed.get(x.request!) ?? ""}`;
  const recordBytes = exchanges.map(held).join("\n");

  // S1: the summary.
  const summarySentences = sentencesOf(summary);
  const summaryWords = words(summary).length;
  if (summarySentences.length > REPORT_LIMITS.summarySentences || summaryWords > REPORT_LIMITS.summaryWords) add("S1", "summary", null, `The summary runs to ${summarySentences.length} sentences and ${summaryWords} words. Give what the run came to and the one or two things that matter most, in two sentences at most; the request list gives addresses and transactions.`, "The summary ran past two sentences or 60 words.");
  if (new RegExp(URLS.source).test(summary) || /\b0x[0-9a-fA-F]{40}(?:[0-9a-fA-F]{24})?\b/.test(summary) || REQUEST_NUMBER.test(ownSummary)) add("S1", "summary", null, "The summary names an address, a transaction or a request number. Say what the run came to in words; the request list gives addresses and transactions.", "The summary named an address, a transaction or a request number.");

  // S4, S5: the result and the stops.
  if (run.result.reached === "yes") {
    if (!run.result.requests.length) add("S4", "result", null, "The result says the run did what the brief asks, and names no request that shows it.", "The result said the run did all it set out to do and named no request that shows it.");
    for (const n of run.result.requests) {
      const x = byRequest.get(n);
      if (x && !success(x)) add("S4", "result", null, `The result says the run did what the brief asks, and request ${n} answered ${x.status ?? "nothing"}.`, `The result said the run did all it set out to do, and a request it named answered ${x.status ?? "nothing"}.`);
    }
  } else if (!run.stops.length) add("S5", "stops", null, "The result says the run did not get all the way, and no stop says where it stopped.", "The report gave no place where the run stopped.");
  const last = exchanges.at(-1)?.request ?? null;
  run.stops.forEach((s, i) => {
    const x = byRequest.get(s.request);
    if (!x) return;
    const why = whyOf(x, last, timeUp);
    // The run's own reason (its wallet, a cap, the terms it pays in, its time) is the desk's to give from the record.
    if (s.finding !== undefined && runsOwn(why)) add("S5", "stops", null, `Stop ${i + 1} is at request ${s.request}, which the run did not get past for its own reason; the desk gives that reason from the record. Leave the finding out of the stop, and give it as a finding only if it says something of the product.`, "A stop the record explains with the run's own reason was given a finding in its place.");
    if (s.finding !== undefined || why !== null) return;
    add("S5", "stops", null, `Stop ${i + 1} is at request ${s.request}, which answered ${x.status}; name the finding that explains it.`, `A stop gave no finding to explain it; it shows its request and answer alone.`);
  });

  const summaryContent = summarySentences.map((s) => content(s));
  const findingContent = run.findings.map((f) => content(`${f.title} ${f.text}`));
  const findingFacts = run.findings.map((f) => new Set([...factsOf(f.title), ...factsOf(f.text)]));
  const seenSentences = new Map<string, string>();
  for (const s of summarySentences) if (words(s).length >= 6) seenSentences.set(fold(s), "the summary");

  run.findings.forEach((f, i) => {
    const k = i + 1;
    const part = `finding ${k}`;
    const cited = f.requests.map((n) => byRequest.get(n)).filter((x): x is Exchange => x !== undefined);
    const bytes = cited.map(held).join("\n");
    const citedBytes = fold(bytes);
    const found = (s: string) => citedBytes.includes(fold(s)) || citedBytes.includes(fold(safeDecode(s)));
    const list = f.requests.length === 1 ? `request ${f.requests[0]}` : `requests ${f.requests.slice(0, -1).join(", ")} and ${f.requests.at(-1)}`;
    const all = `${f.title}\n${f.text}`;
    const own = ownWords(all);
    const textSentences = sentencesOf(f.text);
    // The title is a sentence of its own, whether or not it ends with a stop, and the first the rules read.
    const units: { text: string; at: Problem["sentence"] }[] = [{ text: flat(f.title), at: { in: "title", at: 0 } }, ...textSentences.map((text, at) => ({ text, at: { in: "text" as const, at } }))];
    const sentences = units.map((u) => u.text);
    const add1 = (rule: string, text: string, why: string, sentence: Problem["sentence"] = null) => add(rule, part, k, text, why, sentence);

    // S2: what it cites.
    if (!f.requests.length || f.requests.length > 6) add1("S2", `Finding ${k} cites ${f.requests.length} requests; cite the one to six it rests on.`, `It cited ${f.requests.length} requests, where a finding cites one to six.`);
    for (const n of f.requests) if (!byRequest.has(n)) add1("S2", `Finding ${k} cites request ${n}; the record has requests 1 to ${highest}.`, `It cited request ${n}, which the record does not hold.`);
    for (const p of f.support) {
      const x = byRequest.get(p.request);
      if (!x || !fold(`${held(x)}\n${quotedOnly(x)}`).includes(fold(p.text))) add1("S2", `Finding ${k}'s passage "${flat(p.text).slice(0, 120)}" is not in request ${p.request}.`, `It gave a passage, "${flat(p.text).slice(0, 120)}", that is not in the request it named.`);
    }
    // S3: its shape, in its own words. A text past its length loses the sentences past it; the rest is noted.
    const ownText = ownWords(f.text);
    if (words(f.title).length > REPORT_LIMITS.titleWords) add1("S3", `Finding ${k}'s title runs to ${words(f.title).length} words: give the point in ${REPORT_LIMITS.titleWords} at most.`, `Its title runs to ${words(f.title).length} words, where a title keeps to ${REPORT_LIMITS.titleWords}.`);
    if (words(f.text).length > REPORT_LIMITS.textWords) {
      let count = 0;
      const over = textSentences.findIndex((t) => (count += words(t).length) > REPORT_LIMITS.textWords);
      add1("S3", `Finding ${k}'s text runs to ${words(f.text).length} words: give the point in ${REPORT_LIMITS.textWords} at most.`, `Its text ran past ${REPORT_LIMITS.textWords} words; the sentences past them were left out.`, { in: "text", at: over });
    }
    if (REQUEST_NUMBER.test(ownText) || MARKDOWN.test(ownText)) add1("S3", `Finding ${k} writes request numbers or Markdown structure into its text: give the request numbers in requests, and the point in plain sentences.`, "Its text gives request numbers or Markdown structure; it is shown as written.");

    // F1 and R5: what it says the product's bytes hold, and what it says of the 402 itself.
    const of402 = cited.filter((x) => x.challenge || x.status === 402);
    // A quote is the 402's when what is named nearest before it in its clause is the 402 (the word, or a request that
    // answered one), unless the sentence also names another cited request that holds it; else it is a page's, for F1.
    const others = cited.filter((x) => !of402.includes(x));
    const the402s = (q: { text: string; sentence: string }) => {
      if (!of402.length) return false;
      const at = Math.max(0, q.sentence.indexOf(q.text));
      const clause = clauseAround(q.sentence, at);
      const plain = q.sentence.replace(/`[^`]*`|"[^"\n]*"|\u201c[^\u201d\n]*\u201d/g, (m) => " ".repeat(m.length));
      // Only what comes before the clause's last "says", "documents" and the like ahead of the quote says it.
      const verbs = [...plain.slice(clause.start, at).matchAll(SAYING)].map((m) => clause.start + m.index!);
      const upTo = verbs.length ? verbs.at(-1)! : at;
      const mentions = [...[...plain.matchAll(/(?<![\w-])x?402(?![\w-])/gi)].map((m) => ({ at: m.index!, is402: true })), ...namedAt(plain, cited).map((n) => ({ at: n.at, is402: of402.includes(n.x) }))].filter((m) => m.at >= clause.start && m.at < upTo);
      const nearest = mentions.sort((a, b) => b.at - a.at)[0];
      if (!nearest?.is402) return false;
      return !fold(namedIn(q.sentence, others).map(bytesOf).join("\n")).includes(fold(q.text));
    };
    for (const q of quotesIn(sentences)) {
      if (!the402s(q)) continue;
      if (!fold(of402.map((x) => `${held(x)}\n${quotedOnly(x)}`).join("\n")).includes(fold(q.text))) add1("R5", `Finding ${k} says "${q.text.slice(0, 120)}" of the 402; request ${of402[0]!.request}'s 402 does not say it.`, `It says "${q.text.slice(0, 120)}" of the 402, which the 402 does not say.`);
    }
    for (const what of unbackedIn(sentences, own, cited, the402s)) add1("F1", `Finding ${k} quotes "${what.slice(0, 120)}", which ${list} ${f.requests.length === 1 ? "does" : "do"} not say.`, `It gives "${what.slice(0, 120)}", which the requests it cites do not hold.`);

    // F2: a path written bare.
    const paths = new Set(cited.map((x) => safeDecode(new URL(x.url, "https://x.invalid").pathname)));
    for (const m of own.replace(URLS, " ").matchAll(/(?<![\w/:.@])(\/[A-Za-z0-9_\-.{}:]+(?:\/[A-Za-z0-9_\-.{}:]*)*)/g)) {
      const path = m[1]!.replace(/[.,;:]+$/, "");
      if (path.length < 2 || paths.has(path) || found(path)) continue;
      add1("F2", `Finding ${k} names ${path}, which ${list} neither asked for nor show.`, `It names ${path}, which none of the requests it cites asked for or show.`);
    }

    // R1 to R4: what it says is missing, or holds always. A title takes the pages its text names.
    const partial = cited.filter((x) => x.truncated);
    const ownText1 = ownWords(f.text);
    let ruled = false;
    for (const u of units) {
      const sentence = ownWords(u.text);
      const scope = u.at!.in === "title" ? `${sentence} ${ownText1}` : sentence;
      const titleCovered = u.at!.in === "title" && PAGE_NAMED.test(ownText1);
      const whole = titleCovered ? null : WHOLE_DOCS.exec(sentence) ?? (UNDOCUMENTED.test(sentence) && !PAGE.test(scope) ? UNDOCUMENTED.exec(sentence) : null) ?? (ONLY_IN.test(sentence) && (scope.match(/\bpages?\b/gi) ?? []).length < 2 ? ONLY_IN.exec(sentence) : null);
      if (whole) add1("R1", `Finding ${k} says "${flat(u.text).slice(0, 120)}" of the whole docs. Name the pages it is about, or leave it out.`, `It says "${flat(u.text).slice(0, 120)}" of the docs as a whole, not of pages it names.`);
      const absent = ABSENCE.test(sentence);
      if ((absent || WHOLE_PAGE.test(sentence)) && partial.length && !problems.some((p) => p.rule === "R2" && p.finding === k)) add1("R2", `Finding ${k} says something is missing from ${partial[0]!.url}, which is longer than the part the record holds; that supports no claim of what the rest holds.`, "It says something is missing from an answer the record holds only in part.");
      if (absent && !cited.some((x) => (x.body ?? "").trim() !== "")) add1("R3", `Finding ${k} says something is missing and cites nothing that was read.`, "It says something is missing and cites nothing that was read.");
      const rule = RULE_FROM_ONE.exec(sentence);
      if (rule && !ruled) {
        const kinds = new Map<string, number>();
        for (const x of cited) {
          const url = new URL(x.url, "https://x.invalid");
          const kind = `${x.method} ${url.origin}${url.pathname}`;
          kinds.set(kind, (kinds.get(kind) ?? 0) + 1);
        }
        if (![...kinds.values()].some((n) => n > 1)) {
          add1("R4", `Finding ${k} draws a rule from one answer ("${rule[0]}"). Say what ${list} ${f.requests.length === 1 ? "shows" : "show"}.`, `It draws a rule ("${rule[0]}") from one answer.`);
          ruled = true;
        }
      }
      if (!ruled && EVERY_PAGE.test(sentence) && cited.filter((x) => success(x) && /html/i.test(x.contentType ?? "")).length < 2) {
        add1("R4", `Finding ${k} draws a rule from one page ("every page"). Say what ${list} ${f.requests.length === 1 ? "shows" : "show"}.`, `It draws a rule ("every page") from one page.`);
        ruled = true;
      }
    }

    // G1, G2: a guess, marked as one. A hedge counts only as the run's own: never when the sentence gives a page or an
    // answer as the one saying it, nor when the cited bytes hold the word.
    const hedgeIn = (unit: string) => {
      const said = ownWords(unit);
      if (SAYS.test(said) && (SAYER.test(said) || namedIn(unit, cited).length > 0)) return null;
      for (const m of said.matchAll(GUESS)) if (!new RegExp(`\\b${escaped(m[0])}\\b`, "i").test(bytes)) return m[0];
      return null;
    };
    const titleHedge = hedgeIn(f.title);
    const textHedge = textSentences.map(hedgeIn).find((h) => h !== null) ?? null;
    const hedge = titleHedge ?? textHedge;
    // A guess is marked once, in its title or in a sentence of its text: a title may state as fact what the record
    // shows while its text marks the inference drawn from it. Whether a title states the guess itself is the reading's.
    // The finding's own words are the mark, whatever its guess field says.
    const titleMarked = titleHedge !== null || TITLE_GUESS.test(ownWords(f.title));
    const guess = f.guess || markedAsGuess(f);
    const once = 'Mark it as a guess once, by opening its title with "Guess:" or in one sentence of its text';
    if (!guess && hedge) add1("G1", `Finding ${k} hedges ("${hedge}") and is not marked as a guess. ${once}, and set its guess field to true; or leave it out.`, `It hedges ("${hedge}") and was not marked as a guess.`);
    else if (guess && !markedAsGuess(f) && !textHedge && !titleMarked) add1("G2", `Finding ${k} is marked as a guess and reads as fact. ${once}, or leave it out.`, "It was marked as a guess and reads as fact.");

    // U1 to U4: what is the run's, not the product's; never a phrase the requests it cites hold. Each leaves out only
    // the sentence it is in.
    for (const [rule, pattern, text, why] of [
      ["U1", RUN_WALLET, () => "Leave the run's wallet out: the desk states each payment once, where its request is listed.", "It speaks of the run's own wallet."],
      ["U2", RUN_PAYMENT, () => "Leave out how the run's payment went: the desk states it from the record.", "It speaks of how the run's own payment went."],
      ["U3", RUN_READING, (s: string) => `Leave out the run's own reading and tools: "${s}".`, "It speaks of the run's own reading or tools."],
      ["U4", BRIEF, (s: string) => `"${s}" refers to the brief, which the team never saw.`, "It refers to the run's brief, which the team never saw."],
    ] as const) {
      for (const u of units) {
        const hit = runPhrase(pattern, ownWords(u.text), bytes);
        if (hit) add1(rule, text(hit), why, u.at);
      }
    }

    // C1: a count no cited answer gives, in digits or in words: only where a cited whole JSON answer counts that name,
    // and never a status, a number after "." or "$", a span of time, or "one" before a plural ("one accepts list" counts
    // nothing). A sentence that names a cited page other than those answers counts that page: also the reading's.
    const answers = cited.flatMap((x) => {
      if (x.truncated || !x.body) return [];
      try {
        return [{ x, json: JSON.parse(x.body) as unknown }];
      } catch {
        return [];
      }
    });
    const statuses = new Set(cited.flatMap(answeredWith));
    for (const u of units) {
      const ownUnit = ownWords(u.text);
      // A count is held to the answers of the request its sentence names, when it names one of them.
      const scoped = answers.filter((a) => namedIn(u.text, [a.x]).length > 0);
      if (!scoped.length && namedIn(u.text, cited).length > 0) continue;
      for (const m of ownUnit.matchAll(COUNT)) {
        const said = NUMBER_WORDS[m[1]!.toLowerCase()] ?? Number(m[1]);
        const name = m[2]!.toLowerCase();
        const before = ownUnit[m.index! - 1] ?? " ";
        if (before === "." || before === "$" || said === 1 || statuses.has(said) || TIME_UNITS.test(name)) continue;
        const counts = (scoped.length ? scoped : answers).map(({ x, json }) => ({ x, n: countOf(json, name) })).filter((c) => c.n !== null);
        if (!counts.length || counts.some((c) => c.n === said)) continue;
        add1("C1", `Finding ${k} counts ${m[1]} ${name}; the answer to request ${counts[0]!.x.request} has ${counts[0]!.n}.`, `It counts ${m[1]} ${name}, where the answer it cites has ${counts[0]!.n}.`);
      }
    }

    // One sentence at a time: U5, L1, P1 and P3 each leave out only the sentence they are about.
    for (const u of units) {
      const voice = FIRST_PERSON.exec(ownWords(u.text));
      if (voice) add1("U5", `Write about the product, not the run: "${voice[0]}".`, "It was written in the first person.", u.at);
      if (FILLER.test(u.text)) add1("L1", `Finding ${k} gives the team nothing to act on: "${flat(u.text).slice(0, 120)}".`, "It gave the team nothing to act on.", u.at);
      if (words(u.text).length >= 6) {
        const earlier = seenSentences.get(fold(u.text));
        if (earlier === undefined) seenSentences.set(fold(u.text), part);
        else add1("P1", `It says the same thing twice: "${flat(u.text).slice(0, 120)}".`, "It said again what the report says elsewhere.", u.at);
      }
    }
    textSentences.forEach((t, at) => {
      const c = content(t);
      if (c.size >= 5 && summaryContent.some((sc) => within(c, sc) >= THRESHOLDS.repeatsSummary)) add1("P3", `Finding ${k} repeats the summary: "${flat(t).slice(0, 120)}".`, "It repeated the summary.", { in: "text", at });
    });
    // P5 is about the title: a title that says only that something worked goes, and the finding with it unless its text
    // gives another sentence to stand as its title.
    if (WORKED.test(f.title) && !CONTRAST.test(all)) add1("P5", `Finding ${k} says only that something worked or matched. The summary gives the result; findings are what the team should know or change.`, "Its title said only that something worked or matched.", { in: "title", at: 0 });
    // P2 and P4 are about the finding as a whole. Two findings are one point only when the later one's words overlap the
    // earlier's and every fact it gives is the earlier's too: a second fact about the same endpoint is a second point.
    for (let j = 0; j < i; j += 1) {
      if (overlap(findingContent[i]!, findingContent[j]!) < THRESHOLDS.sameFindings || [...findingFacts[i]!].some((x) => !findingFacts[j]!.has(x))) continue;
      const shared = findingFacts[i]!.size ? [...findingFacts[i]!].slice(0, 5) : [...findingContent[i]!].filter((w) => findingContent[j]!.has(w)).slice(0, 6);
      add1("P2", `Findings ${j + 1} and ${k} say the same thing; keep one.`, `It says what the finding "${run.findings[j]!.title.slice(0, 80)}" says: both give ${shared.join(", ")}.`);
    }
    if (f.requests.length === 1 && cited.length === 1) {
      // What the request list gives for it: the call, the answer's status, type and title, and an excerpt of the answer.
      const x = cited[0]!;
      const apart = (text: string) => text.replace(/[/?=&.:]+/g, " ");
      const line = content(apart(`${x.method} ${safeDecode(x.url)} answered ${x.status ?? ""} ${x.contentType ?? ""} ${titleOf(x.body ?? "") ?? ""} ${[...(x.body ?? "")].slice(0, 300).join("")}`));
      const said = content(apart(safeDecode(all)));
      if (said.size >= 4 && [...said].filter((w) => line.has(w)).length / said.size >= THRESHOLDS.listOnly) add1("P4", `Finding ${k} says only what the request list shows for request ${x.request}.`, "It says little the request list does not show.");
    }
  });

  // The summary's voice, save the one sentence the stop section allows it about a wallet that held no funds.
  const fundsStop = run.stops.some((s) => {
    const x = byRequest.get(s.request);
    return x?.declined?.kind === "funds" || x?.error === "waiting_for_funds";
  });
  const walletSentences = sentencesOf(ownSummary).filter((s) => new RegExp(RUN_WALLET.source, "i").test(s) || /\bwallet\b/i.test(s));
  const allowed = fundsStop && walletSentences.length === 1 && NO_FUNDS.test(walletSentences[0]!);
  for (const [rule, pattern, text, why] of [
    ["U1", RUN_WALLET, () => "Leave the run's wallet out: the desk states each payment once, where its request is listed.", "The summary spoke of the run's own wallet."],
    ["U2", RUN_PAYMENT, () => "Leave out how the run's payment went: the desk states it from the record.", "The summary spoke of how the run's own payment went."],
    ["U3", RUN_READING, (s: string) => `Leave out the run's own reading and tools: "${s}".`, "The summary spoke of the run's own reading or tools."],
    ["U4", BRIEF, (s: string) => `"${s}" refers to the brief, which the team never saw.`, "The summary referred to the run's brief."],
  ] as const) {
    const hit = runPhrase(pattern, ownSummary, recordBytes);
    if (hit && !(rule === "U1" && allowed)) add(rule, "summary", null, text(hit), why);
  }
  const voice = FIRST_PERSON.exec(ownSummary);
  if (voice) add("U5", "summary", null, `Write about the product, not the run: "${voice[0]}".`, "The summary was written in the first person.");
  for (const s of summarySentences) if (FILLER.test(s)) add("L1", "summary", null, "The summary gives the team nothing to act on.", "The summary gave the team nothing to act on.");
  // The summary's facts, against the whole record.
  for (const what of unbackedIn(summarySentences, ownSummary, exchanges)) add("F1", "summary", null, `The summary quotes "${what.slice(0, 120)}", which no request in the record says.`, `The summary gave "${what.slice(0, 120)}", which no request in the record holds.`);

  return problems.sort((a, b) => ORDER.indexOf(a.rule) - ORDER.indexOf(b.rule));
}

/** A page's title as its tab shows it, else its first heading. */
function titleOf(html: string): string | null {
  const found = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html)?.[1] ?? /<h1[^>]*>([\s\S]*?)<\/h1>/i.exec(html)?.[1];
  return found ? flat(decode(found.replace(/<[^>]+>/g, " "))) : null;
}

/** How many there are of what a name counts in a JSON answer: an array's length or an object's keys, the first found. */
function countOf(json: unknown, name: string): number | null {
  const singular = name.replace(/s$/, "");
  const seen: unknown[] = [json];
  while (seen.length) {
    const value = seen.shift();
    if (!value || typeof value !== "object") continue;
    for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
      const k = key.toLowerCase();
      if (k === name || k === singular || k.endsWith(`_${name}`) || k.endsWith(`_${singular}`)) {
        if (Array.isArray(child)) return child.length;
        if (child && typeof child === "object") return Object.keys(child).length;
      }
      seen.push(child);
    }
  }
  return Array.isArray(json) && (name === "items" || name === "results" || name === "entries") ? json.length : null;
}

/** The send-back's sentence, as the agent reads it: how many things, and that it comes back only once. */
export const sendBack = (problems: readonly Problem[]) =>
  `The report was not taken yet: ${problems.length} ${problems.length === 1 ? "thing" : "things"} in it ${problems.length === 1 ? "is" : "are"} not backed by the record or ${problems.length === 1 ? "does" : "do"} not belong in a report to the product's team, listed under problems with the part each is in. Fix each one or leave it out, and call deliver again with the whole report. It comes back only once: whatever still does not hold after that is left out of the report.`;

/**
 * What the desk keeps of a report it takes with problems still in it. A finding whose statements are not backed, or are
 * the run's own, is left out of the team's text and kept whole with why; a sentence that only repeats, speaks in the
 * first person or says nothing is left out alone, and a finding left with no sentence goes; a problem of form leaves
 * the finding as written. A stop whose finding went keeps its request and answer. The summary is written from the record
 * when it has a problem; a result that does not hold is read from the record. Every change is listed for the client.
 */
export function withhold(delivery: { summary: string; run: RunDelivery }, problems: readonly Problem[], lines: Lines): { summary: string; run: RunDelivery; leftOut: { sentences: number; from: number; whole: number } } {
  const { run } = delivery;
  const notes = [...(run.dropped ?? [])];
  const withheld = [...(run.withheld ?? [])];
  const findings: Finding[] = [];
  const renumbered = new Map<number, number>();
  let sentences = 0;
  let from = 0;
  run.findings.forEach((f, i) => {
    const k = i + 1;
    // What is only recorded is said to the client; it leaves nothing out.
    for (const p of problems) if (p.finding === k && p.keep) notes.push(`In the finding "${f.title}": ${p.why}`);
    const own = problems.filter((p) => p.finding === k && !p.keep);
    const whole = own.find((p) => WHOLE.has(p.rule));
    if (whole) return void withheld.push({ finding: f, why: whole.why, passage: whole.passage ?? null });
    const textSentences = sentencesOf(f.text);
    const out = new Map<number, Problem>();
    let titleOut: Problem | undefined;
    for (const p of own) {
      if (!p.sentence) {
        notes.push(`In the finding "${f.title}": ${p.why}`);
        continue;
      }
      if (p.sentence.in === "title") titleOut ??= p;
      // A text past its length loses every sentence from the first past it.
      else for (let j = p.sentence.at; j < (p.rule === "S3" ? textSentences.length : p.sentence.at + 1); j += 1) if (!out.has(j)) out.set(j, p);
    }
    const kept = textSentences.filter((_, j) => !out.has(j));
    if (!out.size && !titleOut) {
      renumbered.set(k, findings.length + 1);
      return void findings.push(f);
    }
    const first = titleOut ?? out.values().next().value!;
    const leave = (what: string) => void withheld.push({ finding: f, why: `${first.why} ${what}`, passage: null });
    if (!kept.length || (titleOut && kept.length < 2)) return leave("Nothing else in it was left to stand.");
    // What is left must stand on its own: no sentence that points back at one left out, and the cited fact kept.
    const dangling = [...out.keys()].some((j) => j + 1 < textSentences.length && !out.has(j + 1) && CONNECTIVE.test(textSentences[j + 1]!)) || (titleOut !== undefined && CONNECTIVE.test(kept[0]!));
    const droppedFact = (titleOut !== undefined && hasFact(f.title)) || [...out.keys()].some((j) => hasFact(textSentences[j]!));
    const keptFact = (titleOut === undefined && hasFact(f.title)) || kept.some(hasFact);
    if (dangling || (droppedFact && !keptFact)) return leave("What was left would not stand on its own.");
    // A sentence that takes the title's place is held to what a title is held to.
    if (titleOut && (words(kept[0]!).length > 15 || (WORKED.test(kept[0]!) && !CONTRAST.test(kept.join(" "))))) return leave("The sentence that would take its title's place does not make one.");
    // A title whose point rested on what was left out goes with it: most of its words were in the sentences that went,
    // and fewer than half are in those that stay.
    if (!titleOut && out.size) {
      const point = content(f.title);
      const gone = content([...out.keys()].map((j) => textSentences[j]).join(" "));
      const stays = content(kept.join(" "));
      if (point.size && within(point, stays) < 0.5 && within(point, gone) > within(point, stays)) return leave("Its title rested on what was left out.");
    }
    for (const [j, p] of out) notes.push(`In the finding "${f.title}", "${textSentences[j]}" was left out: ${p.why}${p.passage ? ` Request ${p.passage.request} says: "${p.passage.text}"` : ""}`);
    sentences += out.size + (titleOut ? 1 : 0);
    from += 1;
    const title = titleOut ? kept.shift()! : f.title;
    if (titleOut) notes.push(`The finding "${f.title}" lost its title: ${titleOut.why} Its first sentence stands as its title.`);
    renumbered.set(k, findings.length + 1);
    findings.push({ ...f, title, text: kept.join(" ") });
  });
  let result = run.result;
  let stops = run.stops.map((s) => (s.finding === undefined ? s : renumbered.has(s.finding) ? { ...s, finding: renumbered.get(s.finding)! } : { request: s.request }));
  // Only the code's S4 and S5 decide a result from the record; a reading's verdict on it is recorded.
  for (const p of problems) if (p.finding === null && p.keep) notes.push(p.why);
  const outcome = problems.filter((p) => p.rule === "S4" || p.rule === "S5");
  if (outcome.length) {
    ({ result, stops } = fromRecord(lines, result, stops, outcome.some((p) => p.rule === "S4")));
    for (const p of outcome) notes.push(p.why);
  }
  const summaryProblem = problems.find((p) => p.part === "summary" && !p.keep);
  if (summaryProblem) notes.push(`The desk wrote the summary from the record: ${summaryProblem.why}`);
  return { summary: delivery.summary, run: { ...run, result, stops, findings, withheld, ...(notes.length ? { dropped: notes } : {}), ...(summaryProblem || run.summaryFromRecord ? { summaryFromRecord: true } : {}) }, leftOut: { sentences, from, whole: withheld.length - (run.withheld?.length ?? 0) } };
}

/**
 * The result and the stops as the record bears them out: a "yes" it does not becomes "partly", keeping only the result
 * requests that answered with success; the agent's own stops stand where the record holds them, and a result short of
 * "yes" with none stops at the last request answered with anything but success.
 */
function fromRecord(lines: Lines, result: RunDelivery["result"], stops: RunDelivery["stops"], notBorneOut: boolean): Pick<RunDelivery, "result" | "stops"> {
  const numbered = exchangesOf(lines).filter((x) => x.request !== null);
  const success = (x: Exchange | undefined) => x !== undefined && x.status !== null && x.status >= 200 && x.status < 300;
  const reached = notBorneOut ? { reached: "partly" as const, requests: result.requests.filter((n) => success(numbered.find((x) => x.request === n))) } : result;
  const held = stops.filter((s) => numbered.some((x) => x.request === s.request));
  if (held.length || reached.reached === "yes") return { result: reached, stops: held };
  const stop = numbered.findLast((x) => !success(x));
  return { result: reached, stops: stop ? [{ request: stop.request! }] : [] };
}
