import { parseUnits } from "viem";
import type { Step } from "./lines.ts";
import { viewOf } from "./workroom/tool.ts";

/**
 * What a commissioned run's report may state, checked against its own record before the report is accepted. Every
 * address it says was requested, every status, amount, token, network, payee and transaction it gives, and every line
 * it quotes or marks as code, has to be in what the product answered or in the requests the agent made, or in a
 * workroom's commands and what the model was shown of their output. It says nothing of the run's own setup, says the
 * wallet held no funds at most once in the summary and once in the body, and repeats no sentence. A report addressed to the product's team can be read against the record line by line; this is
 * the part of that reading a program can do.
 */
export interface Evidence {
  requests: { method: string; url: string; status: number | null }[];
  /** Everything the product sent and the agent asked, as one text, and the same with spaces and case folded away. */
  text: string;
  folded: string;
  numbers: Set<string>;
}

interface Asked {
  asked?: string[];
  answer?: { status?: number; body?: string | null; contentType?: string | null; location?: string | null };
}

/**
 * What the record holds that a report may draw on: the requests made and what came back to each, and the commands run
 * in a workroom and what the model was shown of their output.
 */
export function evidenceOf(steps: readonly Step[]): Evidence {
  const calls = new Map<string, { method: string; url: string; headers?: Record<string, string>; body?: string }>();
  const parts: string[] = [];
  const requests: Evidence["requests"] = [];
  for (const step of steps) {
    if (step.type === "tool_call" && step.name === "shell") parts.push(String((step.input as { command?: unknown } | null)?.command ?? ""));
    // A command's output counts as the model read it: the escaped ends of each stream, never the bytes it was not shown.
    if (step.type === "tool_result" && step.name === "shell" && step.ok) {
      const shown = viewOf(step.output) as { stdout?: { text?: string }; stderr?: { text?: string } };
      parts.push(shown.stdout?.text ?? "", shown.stderr?.text ?? "");
    }
    if (step.type === "tool_call" && step.name === "http_request") {
      const input = (step.input ?? {}) as { url?: string; method?: string; headers?: Record<string, string>; body?: string };
      calls.set(step.id, { method: input.method ?? "GET", url: input.url ?? "", headers: input.headers, body: input.body });
    }
    if (step.type !== "tool_result" || step.name !== "http_request") continue;
    const call = calls.get(step.id);
    if (!call) continue;
    const out = (step.output ?? {}) as Record<string, unknown> & Asked;
    const waiting = !step.ok && out.error === "waiting_for_funds";
    const status = step.ok ? (typeof out.status === "number" ? out.status : null) : waiting ? 402 : null;
    requests.push({ method: call.method.toUpperCase(), url: call.url, status });
    // A paid call answered 402 first: the record keeps the answer after the payment, and the terms the 402 asked.
    if (step.ok && status !== 402 && (out.paid || out.asked?.length)) requests.push({ method: call.method.toUpperCase(), url: call.url, status: 402 });
    parts.push(`${call.method} ${call.url}`, safeDecode(call.url), ...Object.entries(call.headers ?? {}).map(([k, v]) => `${k}: ${v}`), call.body ?? "");
    if (step.ok) parts.push(String(out.status ?? ""), `content-type: ${String(out.contentType ?? "")}`, `location: ${String(out.location ?? "")}`, String(out.body ?? ""), JSON.stringify(out.paid ?? ""));
    parts.push(...(out.asked ?? []), String(out.answer?.body ?? ""), String(out.answer?.contentType ?? ""));
    if (typeof out.refused === "string") parts.push(out.refused);
  }
  const raw = parts.join("\n");
  // A page's words are read as a reader sees them too, with the markup between them gone.
  const text = `${raw}\n${entities(raw.replace(/<[^>]+>/g, " "))}`;
  const numbers = new Set<string>();
  for (const n of text.match(/\d+(?:\.\d+)?/g) ?? []) numbers.add(canonical(n));
  return { requests, text, folded: fold(text), numbers };
}

const NAMED: Record<string, string> = { nbsp: " ", amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", middot: "·", mdash: "—", ndash: "–", hellip: "…", rsquo: "’", lsquo: "‘", rdquo: "”", ldquo: "“", times: "×", copy: "©" };
/** HTML's character references, as a reader sees them on the page. */
const entities = (html: string) =>
  html.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (whole, ref: string) => {
    if (ref[0] !== "#") return NAMED[ref.toLowerCase()] ?? whole;
    const code = ref[1] === "x" || ref[1] === "X" ? parseInt(ref.slice(2), 16) : Number(ref.slice(1));
    return Number.isFinite(code) && code > 0 && code < 0x110000 ? String.fromCodePoint(code) : whole;
  });

const safeDecode = (url: string) => {
  try {
    return decodeURIComponent(url);
  } catch {
    return url;
  }
};
/** Case, spaces and quote marks folded away, so `price: "$1"` in a report meets `"price":"$1"` in an answer. */
const fold = (text: string) => text.toLowerCase().replace(/[\s"'`\u2018\u2019\u201c\u201d]+/g, "");
const canonical = (n: string) => (n.includes(".") ? String(Number(n)) : BigInt(n).toString());

/** Networks by name, with the ids a 402 names them by: a report may name a network the record shows only by its id. */
const NETWORKS: Record<string, string[]> = {
  Base: ["eip155:8453"],
  Solana: ["solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp"],
  Polygon: ["eip155:137"],
  Arbitrum: ["eip155:42161"],
  Optimism: ["eip155:10"],
  Ethereum: ["eip155:1"],
  Avalanche: ["eip155:43114"],
  "Robinhood Chain": ["eip155:4663"],
  "X Layer": ["eip155:196"],
  "BNB Chain": ["eip155:56"],
  Monad: ["eip155:143"],
  Arc: [],
  Sei: ["eip155:1329"],
  Hyperliquid: ["hyperliquid:mainnet"],
  Celo: ["eip155:42220"],
  Gnosis: ["eip155:100"],
  Linea: ["eip155:59144"],
  zkSync: ["eip155:324"],
  Unichain: ["eip155:130"],
  Sui: [],
  Aptos: [],
  Tempo: [],
};
const TOKENS = /(?<![\w.])(\d+(?:\.\d+)?)\s?(USDC|USDG|USDT|USD₮0|EURC|PYUSD|ETH|SOL)\b/g;
const SIX_DECIMALS = new Set(["USDC", "USDG", "USDT", "USD₮0", "EURC", "PYUSD"]);

/** Our own setup, in the words reports used for it. None of it is the product's team's business. */
const SETUP: [RegExp, string][] = [
  [/\bwait(?:ed|ing)? for funds\b|waiting_for_funds/i, "says the run waited for funds"],
  [/\b(?:fund|funding|top up|topping up|refill)\s+(?:the|this|that|its|our|my)\s+wallet\b|\bwallet needs at least\b|\bneeds at least [\d.]+ \w+ on\b/i, "tells someone to fund the wallet"],
  [/\b(?:the|my|this) brief\b|\bthese instructions\b|\bas instructed\b|\bthe task was\b|\bas planned\b/i, "refers to the brief or the agent's instructions"],
  [/\bruntime\b|\bmaxPay\b|\bwallet_status\b|\bhttp_request\b|\btime_left\b|\bpay_transfer\b|\bmy (?:tool|client|caps?|reader)\b|\bspending (?:cap|limit)s?\b|\btest wallet\b/i, "talks about the agent's own tools, caps or wallet"],
  [/\b[\d,]{5,} characters\b|\bthe part I read\b|\b(?:was|were) not (?:recorded|captured|shown)\b|\bcut off\b|\btruncated\b/i, "talks about the limits of how the agent read the page"],
];
const NO_FUNDS = /\b(?:held|holds|had|has|holding)\s+(?:no|0)\s+(?:funds|USDC|money|balance)\b|\bno funds on\b|\bheld nothing\b/gi;
const EVERY = /\b(?:every|all)\s+(?:of\s+the\s+)?(?:\w+\s+){0,2}(?:endpoints?|routes?|requests?|calls?|pages?|links?)\b[^.\n]{0,40}\b(?:work(?:ed|s)?|succeeded|answered|returned|responded|loaded)\b/i;

/** An address as a report writes it, brackets in a query included; a closing mark it does not open is the prose's. */
const ADDRESS = /https?:\/\/[^\s<>`"'|*]+/g;
const trimmed = (url: string) => {
  let u = url.replace(/[.,;:!?]+$/, "");
  while (/[)\]]$/.test(u) && (u.match(/[([]/g) ?? []).length < (u.match(/[)\]]/g) ?? []).length) u = u.slice(0, -1).replace(/[.,;:!?]+$/, "");
  return u;
};

/** Everything in a report the record does not back, or that does not belong in it, each said so the model can fix it. */
export function checkReport(report: { summary: string; body: string; stuck: readonly string[] }, evidence: Evidence): string[] {
  const all = [report.summary, report.body, ...report.stuck].join("\n");
  const problems = new Set<string>();
  const found = (s: string) => evidence.folded.includes(fold(s));
  const has = (n: string) => evidence.numbers.has(canonical(n));

  for (const [pattern, why] of SETUP) {
    const hit = pattern.exec(all);
    if (hit) problems.add(`It ${why} ("${hit[0]}"). Leave that out: the report is for the product's team.`);
  }
  const said = (text: string) => (text.match(NO_FUNDS) ?? []).length;
  if (said(report.summary) > 1 || said(report.body) > 1 || report.stuck.some((s) => said(s) > 0)) problems.add("It says the wallet held no funds more than once in the summary or the body, or in the stuck list. Say it once in the summary and once where the stop is described.");
  if (EVERY.test(all)) problems.add(`It says something of ${EVERY.exec(all)![0]} at once. Name each request the record shows, with what it answered.`);

  for (const raw of all.match(ADDRESS) ?? []) {
    const url = trimmed(raw);
    if (!found(url) && !found(safeDecode(url))) problems.add(`It names ${url}, which no request in the record made and no page in it shows.`);
  }
  for (const m of all.matchAll(/\b(GET|POST|PUT|PATCH|DELETE|HEAD)\s+`?(\/[^\s`)"'|,*]*)/g)) {
    const path = m[2]!.split("<")[0]!.replace(/[.,;:]+$/, "");
    if (path.length > 1 && !found(path)) problems.add(`It names ${m[1]} ${path}, which the record neither shows requested nor written on a page.`);
  }
  for (const line of all.split(/\n|(?<=[.!?])\s+/)) {
    const refs = [...(line.match(ADDRESS) ?? []).map(trimmed), ...[...line.matchAll(/\b(?:GET|POST|PUT|PATCH|DELETE|HEAD)\s+`?(\/[^\s`)"'|,*]*)/g)].map((m) => m[1]!.split("<")[0]!)];
    if (!refs.length) continue;
    for (const m of line.matchAll(/(?:→|->|\banswered\b|\breturned\b|\bresponded(?: with)?\b|\bcame back(?: with)?\b|\bgave\b|\bgot\b)\W{0,4}(?:HTTP\s*)?([1-5]\d\d)\b/gi)) {
      const code = Number(m[1]);
      const asked = evidence.requests.filter((r) => refs.some((ref) => matches(r.url, ref)));
      if (!asked.some((r) => r.status === code)) problems.add(`It says ${refs[0]} answered ${code}; the record shows ${asked.length ? `it answered ${[...new Set(asked.map((r) => r.status ?? "nothing"))].join(" and ")}` : "no such request"}.`);
    }
  }
  for (const m of all.matchAll(TOKENS)) {
    const [whole, amount, token] = [m[0], m[1]!, m[2]!];
    if (!evidence.text.toLowerCase().includes(token.toLowerCase())) {
      problems.add(`It names ${token} ("${whole}"), which nothing the product answered mentions.`);
      continue;
    }
    if (Number(amount) === 0 || has(amount)) continue;
    if (SIX_DECIMALS.has(token) && has(parseUnits(amount, 6).toString())) continue;
    problems.add(`It gives ${whole}, an amount the record does not show.`);
  }
  for (const m of all.matchAll(/\$\s?(\d+(?:\.\d+)?)/g)) if (Number(m[1]) !== 0 && !has(m[1]!) && !has(parseUnits(m[1]!, 6).toString())) problems.add(`It gives ${m[0]}, an amount the record does not show.`);
  for (const [name, ids] of Object.entries(NETWORKS)) {
    const word = new RegExp(`\\b${name}\\b`);
    // Base is also a plain word, so only its capitalised name counts; the others count in any case.
    const shown = word.test(evidence.text) || (name !== "Base" && new RegExp(`\\b${name}\\b`, "i").test(evidence.text)) || ids.some((id) => new RegExp(`${id}(?!\\d)`).test(evidence.text));
    if (word.test(all) && !shown) problems.add(`It names ${name}, a network nothing the product answered mentions.`);
  }
  for (const id of all.match(/\b(?:eip155:\d+|solana:[1-9A-HJ-NP-Za-km-z]{8,})\b/g) ?? []) if (!found(id)) problems.add(`It names the network ${id}, which the record does not show.`);
  for (const hex of all.match(/\b0x[0-9a-fA-F]{40}(?:[0-9a-fA-F]{24})?\b/g) ?? []) if (!found(hex)) problems.add(`It names ${hex}, which the record does not show.`);
  for (const m of all.matchAll(/\b(0x[0-9a-fA-F]{3,12})(?:…|\.\.\.)([0-9a-fA-F]{3,12})\b/g)) if (!new RegExp(`${m[1]}[0-9a-f]*${m[2]}`, "i").test(evidence.text)) problems.add(`It names ${m[0]}, which matches no address in the record.`);
  for (const b58 of all.match(/(?<![\w/])[1-9A-HJ-NP-Za-km-z]{32,44}(?![\w/])/g) ?? []) if (/\d/.test(b58) && /[a-z]/.test(b58) && /[A-Z]/.test(b58) && !found(b58)) problems.add(`It names ${b58}, which the record does not show.`);
  // Quotes are paired in order, so a short one does not leave its closing mark to open the next. A quote of the
  // report's own heading is the report's word, not the product's.
  const headings = new Set([...report.body.matchAll(/^#+\s+(.+)$/gm)].map((h) => fold(h[1]!)));
  for (const m of all.replace(/`([^`\n]*)`/g, (_, code: string) => code.replace(/["“”]/g, "")).matchAll(/"([^"\n]*)"|“([^”\n]*)”/g)) {
    const quote = (m[1] ?? m[2]!).trim().replace(/[.,;:!?]+$/, "");
    // A quote with a gap marked in it is checked piece by piece.
    const pieces = quote.split(/\s*(?:…|\.\.\.)\s*/).filter((p) => p.length >= 12 && p.split(/\s+/).length >= 3);
    if (!/[{}]/.test(quote) && !headings.has(fold(quote)) && pieces.some((p) => !found(p))) problems.add(`It quotes "${quote}", which no page or answer in the record says.`);
  }
  for (const m of all.matchAll(/`([^`\n]+)`/g)) {
    const span = m[1]!.trim().replace(/^(?:GET|POST|PUT|PATCH|DELETE|HEAD)\s+/, "").replace(/^[1-5]\d\d\s+/, "").replace(/\*$/, "");
    if (span.length < 3 || /…|\.\.\.|<|>|^curl\b/.test(span)) continue;
    // A field written as `path.to.key: value` is the key as the answer names it, and its value; `{a, b}` is each name.
    const path = (p: string) => (/^[\w$-]+(?:\[\d+\]|\.[\w$-]+)+$/.test(p) ? p.split(/[.[\]]+/).filter((x) => x && !/^\d+$/.test(x)) : [p]);
    const pair = /^([\w$.[\]-]+)\s*:\s*(.+)$/.exec(span);
    const names = /^[\w$.[\]{}|,\s"/-]+$/.test(span) && /[.{|[]/.test(span) ? span.split(/[.[\]{}|,\s"]+/).filter((p) => p && !/^\d+$/.test(p)) : null;
    const inner = (value: string) => (/^\{.*\}$/.test(value) ? value.slice(1, -1).split(",").map((p) => p.trim()).filter(Boolean) : null);
    const pieces = pair && !/^https?$/.test(pair[1]!) ? [path(pair[1]!).at(-1)!, ...(inner(pair[2]!) ?? [`${path(pair[1]!).at(-1)}:${pair[2]}`])] : (names ?? path(span));
    // `key: value` may be written `key value` where it was read, and a path's `{name}` as `:name`.
    const seenAs = (p: string) => found(p) || found(p.replace(":", "")) || found(p.replace(/\{(\w+)\}/g, ":$1")) || (/^\d+(\.\d+)?$/.test(p) && has(p));
    const missing = pieces.filter((p) => !seenAs(p));
    if (missing.length) problems.add(`It marks \`${m[1]}\` as the product's own words, and the record does not show ${missing.length === pieces.length ? "it" : missing.map((p) => `\`${p}\``).join(", ")}.`);
  }

  const sentences = (text: string) => text.replace(/[*_#>`|]/g, " ").split(/(?<=[.!?])\s+|\n+/).map((s) => s.trim().toLowerCase().replace(/\s+/g, " ")).filter((s) => s.split(" ").length >= 8);
  const seen = new Map<string, string>();
  for (const [part, text] of [["summary", report.summary], ["body", report.body], ["stuck list", report.stuck.join("\n")]] as const) {
    for (const s of sentences(text)) {
      const earlier = seen.get(s);
      if (earlier) problems.add(`It says the same thing twice (in the ${earlier} and the ${part}): "${s.slice(0, 120)}". Say it once.`);
      else seen.set(s, part);
    }
  }
  return [...problems];
}

/** Whether a request's URL is the one a report names, by its full address or by its path. */
function matches(url: string, ref: string): boolean {
  if (ref.startsWith("http")) return url === ref || safeDecode(url) === safeDecode(ref) || url.replace(/\/$/, "") === ref.replace(/\/$/, "");
  try {
    const u = new URL(url);
    return u.pathname === ref || `${u.pathname}${u.search}` === ref || safeDecode(`${u.pathname}${u.search}`) === safeDecode(ref) || u.pathname.endsWith(ref);
  } catch {
    return false;
  }
}
