// The code rules a commissioned run's report is held to before the desk takes it: what the agent wrote, held to the
// product's own bytes in the requests each finding cites, and kept to what the product's team needs. The desk's parts
// (the requests, the payments, where the run stopped) are the record's by construction and are not checked here.
import { parseUnits } from "viem";
import { exchangesOf, type Exchange } from "./exchanges.ts";
import type { Line, Step } from "./lines.ts";
import type { RunDelivery } from "./runpart.ts";

type Lines = readonly (Step | Line)[];

/** One thing a report does not back or that does not belong in it: the rule, the part it is in, and what to fix. */
export interface Problem {
  rule: string;
  /** "summary", "result", "stops", or the finding it is in, counting from 1. */
  part: string;
  finding: number | null;
  text: string;
}

/** The rules whose problems are listed first when a report goes back: what is not the product's, then facts. */
const ORDER = ["U1", "U2", "U3", "U4", "U5", "F1", "F2", "R5", "C1", "S2", "R1", "R2", "R3", "R4", "S1", "S3", "S4", "S5", "G1", "G2", "P1", "P2", "P3", "P4", "P5", "L1"];
/** At most this many problems are listed when a report goes back. */
export const LISTED = 20;

const flat = (text: string) => text.replace(/\s+/g, " ").trim();
/** Case, spaces and quote marks folded away, so `price: "$1"` in a finding meets `"price":"$1"` in an answer. */
const fold = (text: string) => text.toLowerCase().replace(/[\s"'`‘’“”]+/g, "");
const words = (text: string) => text.split(/\s+/).filter(Boolean);
const sentencesOf = (text: string) => flat(text.replace(/`[^`]*`/g, (span) => span.replace(/[.!?]/g, "․"))).split(/(?<=[.!?])\s+(?=[A-Z"“`(])/).map((s) => s.replace(/․/g, ".")).filter(Boolean);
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
  return [`${x.method} ${x.url}`, safeDecode(x.url), String(x.status ?? ""), x.location ?? "", x.contentType ?? "", body, decode(body.replace(/<[^>]+>/g, " ")), x.challenge?.body ?? "", ...offers, x.paid?.units ?? ""].join("\n");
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
const SIX_DECIMALS = new Set(["USDC", "USDG", "USDT", "EURC", "PYUSD"]);
const URLS = /https?:\/\/[^\s<>`"'|*)]+/g;
const STATUS = /\b(?:answered|answers|returned|returns|responded with|responds with|came back with|status(?: code)?|HTTP)\s+(?:an?\s+)?([1-5]\d\d)\b|\ba ([1-5]\d\d)\b(?=\s+(?:error|response|answer|status))/gi;

const ABSENCE = /\b(?:not|no|never|missing|without|lacks?|lacking|absent|omits?|omitted|doesn't|don't|isn't|undocumented|nothing)\b/i;
const WHOLE_DOCS = /\b(?:the|its)\s+(?:docs|documentation|site|website)\s+(?:never|do(?:es)?\s+not|don't|doesn't)\b|\bnowhere\b|\banywhere\b/i;
const UNDOCUMENTED = /\bnot documented\b|\bundocumented\b/i;
/** A page named in a sentence: a quoted or capitalised title before "page", a code span, an address or a path. */
const PAGE = /\b(?:[A-Z][\w-]*\s+){1,4}(?:page|guide|reference)\b|“[^”]+”\s+page|"[^"]+"\s+page|`[^`]+`|https?:\/\/|(?<![\w])\/[a-z]/;
const ONLY_IN = /\bonly\s+(?:on|in)\s+(?:the\s+)?/i;
const WHOLE_PAGE = /\bdominated by\b|\ball of\b|\bthe only\b/i;
const RULE_FROM_ONE = /\bevery (?:answer|call|response|time)\b|\balways\b|\bby design\b/i;
const EVERY_PAGE = /\bevery page\b/i;
const GUESS = /\b(?:a guess|probably|presumably|not tested|untested|unconfirmed|seems to)\b/i;
const RUN_WALLET = /\bthe paying wallet\b|\bthe run's wallet\b|\b(?:our|my) wallet\b|\bthe wallet's balance\b|\bthe balance fell\b|\bthe wallet (?:held|had|has|holds)\b/i;
const NO_FUNDS = /\bheld no funds\b|\bhad no funds\b|\bheld less than\b/i;
const RUN_PAYMENT = /\bthe payment went through\b|\bwas charged\b|\bnothing was charged\b|\bleft the wallet\b|\bpaid the\b[^.]{0,40}\boffer\b|\bcorrectly signed\b/i;
const RUN_READING = /\bthe record\b|\bnot parsed here\b|\bthe part I read\b|\bI read\b|\bmy client\b|\bthis run\b|\b100,?000 characters\b|\b(?:was|were|got|is|are)\s+(?:cut off|truncated)\b(?![^.]{0,30}\bat\s+\d)|\bhttp_request\b|\bwallet_status\b|\btime_left\b|\bpay_transfer\b|\bbuy_card\b|\bmaxPay\b/i;
const BRIEF = /\bthe brief\b|\bas asked\b|\bthe product description\b/i;
const FIRST_PERSON = /(?<![\w'-])(?:I|I'm|I've|I'd|[Mm]e|[Mm]y|[Mm]ine|[Ww]e|[Ww]e're|[Ww]e've|[Oo]ur|[Oo]urs|[Uu]s)(?![\w'-])/;
const WORKED = /\b(?:works?|worked|working|succeeds?|succeeded|matches|matched|as documented|is correct|are correct|returns? 200|answered 200)\b/i;
const CONTRAST = /\b(?:but|however|though|although|yet|while|except|only|not|no|never|missing|without|instead|unlike|whereas)\b/i;
const FILLER = /\bnot a defect\b|\bworth noting\b|\bfor what it's worth\b|\bminor:/i;
const MARKDOWN = /(?:^|\n)\s*(?:#{1,6}\s|[-*+]\s|\d+\.\s|>\s|\|)|```/;
const REQUEST_NUMBER = /\brequests?\s+#?\d+\b|\(#\d+\)|\B#\d+\b/i;
const STOP_WORDS = new Set("a an the of to in on at for and or but is are was were be been it its this that these those with by as from not no".split(" "));
const content = (text: string) => new Set(words(text.toLowerCase().replace(/[^a-z0-9_./-]+/g, " ")).filter((w) => w.length > 2 && !STOP_WORDS.has(w)));
const overlap = (a: Set<string>, b: Set<string>) => (a.size === 0 || b.size === 0 ? 0 : [...a].filter((w) => b.has(w)).length / Math.min(a.size, b.size));

/** Text outside quotes and code spans: the agent's own words, where its voice is judged. */
const ownWords = (text: string) => text.replace(/`[^`]*`/g, " ").replace(/"[^"\n]*"|“[^”\n]*”/g, " ");

/** The thresholds the rules that compare text use, until T0 sets them on the tuning and planted products. */
export const THRESHOLDS = { sameFindings: 0.6, repeatsSummary: 0.7, listOnly: 0.8 };

/** What a set of requests gives as evidence: their bytes, what counts only when quoted as such, and their statuses. */
interface Evidence {
  bytes: string;
  quoted: string;
  statuses: Set<number>;
}
const evidenceOf = (xs: readonly Exchange[]): Evidence => ({ bytes: xs.map(bytesOf).join("\n"), quoted: xs.map(quotedOnly).join("\n"), statuses: new Set(xs.flatMap((x) => (x.status === null ? [] : [x.status]))) });

/** Each quote and code span in some sentences, with the sentence it is in; a quote cut with an ellipsis counts by its pieces. */
function quotesIn(sentences: readonly string[]): { text: string; sentence: string }[] {
  const found: { text: string; sentence: string }[] = [];
  for (const sentence of sentences) {
    for (const m of sentence.replace(/`([^`\n]*)`/g, (_, c: string) => c.replace(/["\u201c\u201d]/g, "")).matchAll(/"([^"\n]*)"|\u201c([^\u201d\n]*)\u201d/g)) {
      const quote = (m[1] ?? m[2]!).trim().replace(/[.,;:!?]+$/, "");
      found.push(...quote.split(/\s*(?:\u2026|\.\.\.)\s*/).filter((p) => p.length >= 3).map((text) => ({ text, sentence })));
    }
    for (const m of sentence.matchAll(/`([^`\n]+)`/g)) {
      const span = m[1]!.trim().replace(/^(?:GET|POST|PUT|PATCH|DELETE|HEAD)\s+/, "");
      if (span.length >= 2 && !/\u2026|\.\.\./.test(span)) found.push({ text: span, sentence });
    }
  }
  return found;
}

/**
 * What some text gives as the product's own that the evidence does not hold: a quote or code span, a URL, a status, an
 * amount, a network, a chain id, an address or a hash. `skip` passes over the sentences another rule holds instead.
 */
function unbackedIn(sentences: readonly string[], own: string, e: Evidence, skip: (sentence: string) => boolean = () => false): string[] {
  const folded = fold(e.bytes);
  const quoted = fold(e.quoted);
  const numbers = numbersIn(e.bytes);
  const found = (t: string) => folded.includes(fold(t)) || folded.includes(fold(safeDecode(t)));
  const out: string[] = [];
  for (const q of quotesIn(sentences)) if (!skip(q.sentence) && !found(q.text) && !(SAYS_WHOSE.test(q.sentence) && quoted.includes(fold(q.text)))) out.push(q.text);
  for (const raw of own.match(URLS) ?? []) {
    const url = raw.replace(/[.,;:!?]+$/, "");
    if (!found(url)) out.push(url);
  }
  for (const m of own.matchAll(STATUS)) {
    const code = Number(m[1] ?? m[2]);
    if (!e.statuses.has(code) && !numbers.has(String(code))) out.push(m[0]);
  }
  for (const m of own.matchAll(TOKENS)) {
    const [whole, amount, token] = [m[0], m[1]!, m[2]!];
    if (Number(amount) === 0 || numbers.has(canonical(amount))) continue;
    if (SIX_DECIMALS.has(token) && numbers.has(parseUnits(amount, 6).toString())) continue;
    out.push(whole);
  }
  for (const [name, ids] of Object.entries(NETWORKS)) {
    if (!new RegExp(`\\b${name}\\b`).test(own)) continue;
    if (!new RegExp(`\\b${name}\\b`, name === "Base" ? "" : "i").test(e.bytes) && !ids.some((id) => e.bytes.includes(id))) out.push(name);
  }
  for (const id of own.match(/\b(?:eip155:\d+|solana:[1-9A-HJ-NP-Za-km-z]{8,})\b/g) ?? []) if (!found(id)) out.push(id);
  for (const hex of own.match(/\b0x[0-9a-fA-F]{40}(?:[0-9a-fA-F]{24})?\b/g) ?? []) if (!found(hex)) out.push(hex);
  return out;
}

/** Everything in a run's delivery the record does not back, or that does not belong in a report to the product's team. */
export function holdToRecord(delivery: { summary: string; run: RunDelivery }, lines: Lines, { toldToWrapUp = false }: { toldToWrapUp?: boolean } = {}): Problem[] {
  const exchanges = exchangesOf(lines).filter((x) => x.request !== null);
  const byRequest = new Map(exchanges.map((x) => [x.request!, x]));
  const highest = Math.max(0, ...exchanges.map((x) => x.request!));
  const { run, summary } = delivery;
  const problems: Problem[] = [];
  const add = (rule: string, part: string, finding: number | null, text: string) => problems.push({ rule, part, finding, text });
  const success = (x: Exchange | undefined) => x !== undefined && x.status !== null && x.status >= 200 && x.status < 300;

  // S1: the summary.
  const summarySentences = sentencesOf(summary);
  const summaryWords = words(summary).length;
  if (summarySentences.length > 2 || summaryWords > 60) add("S1", "summary", null, `The summary runs to ${summarySentences.length} sentences and ${summaryWords} words. Give what the run came to and the one or two things that matter most, in two sentences at most; the request list gives addresses and transactions.`);
  if (URLS.test(summary) || /\b0x[0-9a-fA-F]{40}(?:[0-9a-fA-F]{24})?\b/.test(summary) || REQUEST_NUMBER.test(summary)) add("S1", "summary", null, "The summary names an address, a transaction or a request number. Say what the run came to in words; the request list gives addresses and transactions.");
  URLS.lastIndex = 0;

  // S4, S5: the result and the stops.
  if (run.result.reached === "yes") {
    if (!run.result.requests.length) add("S4", "result", null, "The result says the run did what the brief asks, and names no request that shows it.");
    for (const n of run.result.requests) {
      const x = byRequest.get(n);
      if (x && !success(x)) add("S4", "result", null, `The result says the run did what the brief asks, and request ${n} answered ${x.status ?? "nothing"}.`);
    }
  } else if (!run.stops.length) add("S5", "stops", null, "The result says the run did not get all the way, and no stop says where it stopped.");
  const last = Math.max(0, ...exchanges.map((x) => x.request!));
  run.stops.forEach((s, i) => {
    const x = byRequest.get(s.request);
    if (!x || s.finding !== undefined) return;
    const desksReason = x.error === "blocked_host" || x.declined || x.error === "waiting_for_funds" || x.status === null;
    // The run's time is a reason only at its last request, no error, once it was told to wrap up.
    const time = toldToWrapUp && s.request === last && x.status !== null && x.status < 400;
    if (!desksReason && !time) add("S5", "stops", null, `Stop ${i + 1} is at request ${s.request}, which answered ${x.status}; name the finding that explains it.`);
  });

  const summaryContent = summarySentences.map((s) => content(s));
  const findingContent = run.findings.map((f) => content(`${f.title} ${f.text}`));
  const seenSentences = new Map<string, string>();
  for (const s of summarySentences) if (words(s).length >= 6) seenSentences.set(fold(s), "the summary");

  run.findings.forEach((f, i) => {
    const k = i + 1;
    const part = `finding ${k}`;
    const cited = f.requests.map((n) => byRequest.get(n)).filter((x): x is Exchange => x !== undefined);
    const citedBytes = fold(cited.map(bytesOf).join("\n"));
    const found = (s: string) => citedBytes.includes(fold(s)) || citedBytes.includes(fold(safeDecode(s)));
    const list = f.requests.length === 1 ? `request ${f.requests[0]}` : `requests ${f.requests.slice(0, -1).join(", ")} and ${f.requests.at(-1)}`;
    const all = `${f.title}\n${f.text}`;
    const own = ownWords(all);
    // A title is a sentence of its own, whether or not it ends with a stop.
    const sentences = [...sentencesOf(f.title), ...sentencesOf(f.text)];
    const ownSentences = [...sentencesOf(ownWords(f.title)), ...sentencesOf(ownWords(f.text))];

    // S2: what it cites.
    if (!f.requests.length || f.requests.length > 6) add("S2", part, k, `Finding ${k} cites ${f.requests.length} requests; cite the one to six it rests on.`);
    for (const n of f.requests) if (!byRequest.has(n)) add("S2", part, k, `Finding ${k} cites request ${n}; the record has requests 1 to ${highest}.`);
    for (const p of f.support) {
      const x = byRequest.get(p.request);
      if (!x || !fold(`${bytesOf(x)}\n${quotedOnly(x)}`).includes(fold(p.text))) add("S2", part, k, `Finding ${k}'s passage "${flat(p.text).slice(0, 120)}" is not in request ${p.request}.`);
    }
    // S3: its shape.
    if (words(f.text).length > 120 || words(f.title).length > 15) add("S3", part, k, `Finding ${k} runs to ${words(f.title).length} words of title and ${words(f.text).length} of text: give the point in a title of 15 words at most and a text of 120.`);
    if (REQUEST_NUMBER.test(f.text) || MARKDOWN.test(f.text)) add("S3", part, k, `Finding ${k} writes request numbers or Markdown structure into its text: give the request numbers in requests, and the point in plain sentences.`);

    // F1 and R5: what it says the product's bytes hold, and what it says of the 402 itself.
    const of402 = cited.filter((x) => x.challenge || x.status === 402);
    const about402 = (sentence: string) => /\b(?:x?402)\b/i.test(sentence) && of402.length > 0;
    for (const q of quotesIn(sentences)) {
      if (!about402(q.sentence)) continue;
      if (!fold(of402.map((x) => `${bytesOf(x)}\n${quotedOnly(x)}`).join("\n")).includes(fold(q.text))) add("R5", part, k, `Finding ${k} says "${q.text.slice(0, 120)}" of the 402; request ${of402[0]!.request}'s 402 does not say it.`);
    }
    for (const what of unbackedIn(sentences, own, evidenceOf(cited), about402)) add("F1", part, k, `Finding ${k} quotes "${what.slice(0, 120)}", which ${list} ${f.requests.length === 1 ? "does" : "do"} not say.`);

    // F2: a path written bare.
    const paths = new Set(cited.map((x) => safeDecode(new URL(x.url, "https://x.invalid").pathname)));
    for (const m of own.replace(URLS, " ").matchAll(/(?<![\w/:.@])(\/[A-Za-z0-9_\-.{}:]+(?:\/[A-Za-z0-9_\-.{}:]*)*)/g)) {
      const path = m[1]!.replace(/[.,;:]+$/, "");
      if (path.length < 2 || paths.has(path) || found(path)) continue;
      add("F2", part, k, `Finding ${k} names ${path}, which ${list} neither asked for nor show.`);
    }

    // R1 to R4: what it says is missing, or holds always.
    const partial = cited.filter((x) => x.truncated);
    let ruled = false;
    for (const sentence of ownSentences) {
      const whole = WHOLE_DOCS.exec(sentence) ?? (UNDOCUMENTED.test(sentence) && !PAGE.test(sentence) ? UNDOCUMENTED.exec(sentence) : null) ?? (ONLY_IN.test(sentence) && (sentence.match(/\bpages?\b/gi) ?? []).length < 2 ? ONLY_IN.exec(sentence) : null);
      if (whole) add("R1", part, k, `Finding ${k} says "${flat(sentence).slice(0, 120)}" of the whole docs. Name the pages it is about, or leave it out.`);
      const absent = ABSENCE.test(sentence);
      if ((absent || WHOLE_PAGE.test(sentence)) && partial.length) add("R2", part, k, `Finding ${k} says something is missing from ${partial[0]!.url}, which is longer than the part the record holds; that supports no claim of what the rest holds.`);
      if (absent && !cited.some((x) => (x.body ?? "").trim() !== "")) add("R3", part, k, `Finding ${k} says something is missing and cites nothing that was read.`);
      const rule = RULE_FROM_ONE.exec(sentence);
      if (rule && !ruled) {
        const kinds = new Map<string, number>();
        for (const x of cited) {
          const u = new URL(x.url, "https://x.invalid");
          const kind = `${x.method} ${u.origin}${u.pathname}`;
          kinds.set(kind, (kinds.get(kind) ?? 0) + 1);
        }
        if (![...kinds.values()].some((n) => n > 1)) {
          add("R4", part, k, `Finding ${k} draws a rule from one answer ("${rule[0]}"). Say what ${list} ${f.requests.length === 1 ? "shows" : "show"}.`);
          ruled = true;
        }
      }
      if (!ruled && EVERY_PAGE.test(sentence) && cited.filter((x) => success(x) && /html/i.test(x.contentType ?? "")).length < 2) {
        add("R4", part, k, `Finding ${k} draws a rule from one page ("every page"). Say what ${list} ${f.requests.length === 1 ? "shows" : "show"}.`);
        ruled = true;
      }
    }

    // G1, G2: a guess, marked as one.
    const hedged = (text: string) => GUESS.test(text);
    if (!f.guess && hedged(own)) add("G1", part, k, `Finding ${k} hedges ("${GUESS.exec(own)![0]}") and is not marked as a guess. Mark it as a guess, or say only what the record shows.`);
    else if (f.guess && hedged(f.text) && !hedged(f.title)) add("G1", part, k, `Finding ${k}'s title states as fact what its text calls a guess. Mark it as a guess in both, or leave the guess out.`);
    else if (f.guess && !hedged(all)) add("G2", part, k, `Finding ${k} is marked as a guess and reads as fact.`);

    // U1 to U5: what is the run's, not the product's.
    const voice = (rule: string, pattern: RegExp, text: (hit: string) => string) => {
      const hit = pattern.exec(own);
      if (hit) add(rule, part, k, text(hit[0]));
    };
    voice("U1", RUN_WALLET, () => "Leave the run's wallet out: the desk states each payment once, where its request is listed.");
    voice("U2", RUN_PAYMENT, () => "Leave out how the run's payment went: the desk states it from the record.");
    voice("U3", RUN_READING, (s) => `Leave out the run's own reading and tools: "${s}".`);
    voice("U4", BRIEF, (s) => `"${s}" refers to the brief, which the team never saw.`);
    voice("U5", FIRST_PERSON, (s) => `Write about the product, not the run: "${s}".`);

    // C1: a count the cited answer gives otherwise.
    for (const x of cited) {
      if (x.truncated || !x.body) continue;
      let json: unknown;
      try {
        json = JSON.parse(x.body);
      } catch {
        continue;
      }
      for (const m of own.matchAll(/\b(\d+)\s+(?:[a-z-]+\s+){0,2}([a-z_]+s)\b/gi)) {
        const said = Number(m[1]);
        const name = m[2]!.toLowerCase();
        const counted = countOf(json, name);
        if (counted !== null && counted !== said) add("C1", part, k, `Finding ${k} counts ${said} ${name}; the answer to request ${x.request} has ${counted}.`);
      }
    }

    // P1 to P5, L1: what says nothing new.
    for (const s of sentences) {
      if (words(s).length < 6) continue;
      const earlier = seenSentences.get(fold(s));
      if (earlier === undefined) seenSentences.set(fold(s), part);
      else if (earlier !== "said twice") {
        add("P1", part, k, `It says the same thing twice: "${flat(s).slice(0, 120)}".`);
        seenSentences.set(fold(s), "said twice");
      }
    }
    for (let j = 0; j < i; j += 1) if (overlap(findingContent[i]!, findingContent[j]!) >= THRESHOLDS.sameFindings) add("P2", part, k, `Findings ${j + 1} and ${k} say the same thing; keep one.`);
    for (const s of sentencesOf(f.text)) {
      const c = content(s);
      if (c.size >= 5 && summaryContent.some((sc) => overlap(c, sc) >= THRESHOLDS.repeatsSummary)) add("P3", part, k, `Finding ${k} repeats the summary: "${flat(s).slice(0, 120)}".`);
    }
    if (f.requests.length === 1 && cited.length === 1) {
      // What the request list gives for it: the call, the answer's status, type and title, and an excerpt of the answer.
      const x = cited[0]!;
      const apart = (text: string) => text.replace(/[/?=&.:]+/g, " ");
      const line = content(apart(`${x.method} ${safeDecode(x.url)} answered ${x.status ?? ""} ${x.contentType ?? ""} ${titleOf(x.body ?? "") ?? ""} ${[...(x.body ?? "")].slice(0, 300).join("")}`));
      const said = content(apart(safeDecode(all)));
      if (said.size >= 4 && [...said].filter((w) => line.has(w)).length / said.size >= THRESHOLDS.listOnly) add("P4", part, k, `Finding ${k} says only what the request list shows for request ${x.request}.`);
    }
    if (WORKED.test(f.title) && !CONTRAST.test(all)) add("P5", part, k, `Finding ${k} says only that something worked or matched. The summary gives the result; findings are what the team should know or change.`);
    if (FILLER.test(all)) add("L1", part, k, `Finding ${k} gives the team nothing to act on.`);
  });

  // The summary's voice, save the one sentence the stop section allows it about a wallet that held no funds.
  const ownSummary = ownWords(summary);
  const fundsStop = run.stops.some((s) => {
    const x = byRequest.get(s.request);
    return x?.declined?.kind === "funds" || x?.error === "waiting_for_funds";
  });
  const walletSentences = sentencesOf(ownSummary).filter((s) => RUN_WALLET.test(s) || /\bwallet\b/i.test(s));
  const allowed = fundsStop && walletSentences.length === 1 && NO_FUNDS.test(walletSentences[0]!);
  if (RUN_WALLET.test(ownSummary) && !allowed) add("U1", "summary", null, "Leave the run's wallet out: the desk states each payment once, where its request is listed.");
  for (const [rule, pattern, text] of [
    ["U2", RUN_PAYMENT, () => "Leave out how the run's payment went: the desk states it from the record."],
    ["U3", RUN_READING, (s: string) => `Leave out the run's own reading and tools: "${s}".`],
    ["U4", BRIEF, (s: string) => `"${s}" refers to the brief, which the team never saw.`],
    ["U5", FIRST_PERSON, (s: string) => `Write about the product, not the run: "${s}".`],
  ] as const) {
    const hit = pattern.exec(ownSummary);
    if (hit) add(rule, "summary", null, text(hit[0]));
  }
  for (const s of summarySentences) if (FILLER.test(s)) add("L1", "summary", null, "The summary gives the team nothing to act on.");
  // The summary's facts, against the whole record.
  for (const what of unbackedIn(summarySentences, ownSummary, evidenceOf(exchanges))) add("F1", "summary", null, `The summary quotes "${what.slice(0, 120)}", which no request in the record says.`);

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
 * What the desk keeps of a report it takes with problems still in it: every finding with a problem left out of the
 * team's text and kept whole beside it with the reason, a stop it explained left with its request and answer; the
 * summary written from the record when it has a problem; and the result read from the record when it does not hold.
 */
export function withhold(delivery: { summary: string; run: RunDelivery }, problems: readonly Problem[], lines: Lines): { summary: string; run: RunDelivery } {
  const { run } = delivery;
  const failing = new Map<number, string>();
  for (const p of problems) if (p.finding !== null && !failing.has(p.finding)) failing.set(p.finding, p.text);
  const kept: number[] = [];
  run.findings.forEach((_, i) => {
    if (!failing.has(i + 1)) kept.push(i);
  });
  const renumbered = new Map(kept.map((old, i) => [old + 1, i + 1]));
  const findings = kept.map((i) => run.findings[i]!);
  const withheld = [...(run.withheld ?? []), ...[...failing].sort(([a], [b]) => a - b).map(([k, why]) => ({ finding: run.findings[k - 1]!, why, passage: null }))];
  let result = run.result;
  let stops = run.stops.map((s) => (s.finding === undefined ? s : renumbered.has(s.finding) ? { ...s, finding: renumbered.get(s.finding)! } : { request: s.request }));
  if (problems.some((p) => p.rule === "S4" || p.rule === "S5")) ({ result, stops } = fromRecord(lines, result, problems.some((p) => p.rule === "S4")));
  const summaryFromRecord = problems.some((p) => p.part === "summary");
  return { summary: delivery.summary, run: { ...run, result, stops, findings, withheld, ...(summaryFromRecord || run.summaryFromRecord ? { summaryFromRecord: true } : {}) } };
}

/**
 * The result and the stop as the record has them, when the agent's do not hold: a "yes" the record does not bear out
 * becomes "partly", keeping only the result requests that answered with success; the stop is the last request answered
 * with anything but success.
 */
function fromRecord(lines: Lines, result: RunDelivery["result"], notBorneOut: boolean): Pick<RunDelivery, "result" | "stops"> {
  const numbered = exchangesOf(lines).filter((x) => x.request !== null);
  const success = (x: Exchange | undefined) => x !== undefined && x.status !== null && x.status >= 200 && x.status < 300;
  const stop = numbered.findLast((x) => !success(x));
  const reached = notBorneOut ? { reached: "partly" as const, requests: result.requests.filter((n) => success(numbered.find((x) => x.request === n))) } : result;
  return { result: reached, stops: stop ? [{ request: stop.request! }] : [] };
}
