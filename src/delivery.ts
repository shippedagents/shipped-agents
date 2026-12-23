import { concat, keccak256, stringToBytes, stringToHex, type Hash, type Hex } from "viem";
import { canonical } from "@shippedcalls/sdk";
import type { CheckResult, Line } from "./lines.ts";
import { parse, plainText, type Block, type Inline } from "./markdown.ts";
import { plural } from "./plural.ts";
import type { Refund } from "./refund.ts";
import { manifestHash, sectionText, type Manifest, type PartEntry, type PartRecord } from "./subagents/manifest.ts";

/**
 * Step one of a two-step delivery: what a job's reviewer reads before ruling, and what its hash on the job binds.
 *
 * The desk writes it from the stored report when the agent delivers. Every field comes from the record (the transcript,
 * the payments, the delivery time), none from the agent's words: no summary, no request or answer, no stuck point's text,
 * no payment purpose, no site or path the agent requested; those stay in the sealed report. For each checklist section it holds
 * a count with the keccak256 of that section as the report holds it, salted with 32 random bytes the sealed report
 * keeps, so a short section (one payment's purpose, one stuck line) cannot be confirmed by hashing guesses. Once the
 * report is released, `checkDelivery` recomputes all of it from the report and its salt, so anyone can check each
 * count against the report the client received. No Node-only import, for readers in a browser.
 *
 * Public elsewhere already: the ids (the engagement on the Engagement Registry, the job on Shipped's registry, the
 * agent's record), the delivery time (the envelope), and each payment's label, product, payee, amount, asset and
 * transaction (the agent's public ledger and the chain). Where the requests went is a count of origins and of endpoints
 * only: on a brief that asks which vendors or sources there are, the sites the agent visited are the answer.
 *
 * v2, for jobs whose terms name it (`stepOne`), adds two things the agent wrote, so the reviewer sees the shape of the
 * work before ruling: the body's outline (its top-level headings, at most twelve, each cut to eight words, with each
 * section's size) and the stuck points (at most ten, each cut to 25 words, addresses left out). The body itself, the
 * summary, the requests and the answers stay sealed, and so do headings at other levels: a list of vendors under one
 * heading each would be the work itself.
 *
 * How v2 reads the agent's words is part of the format: the Markdown reader (`parse` in markdown.ts), the word
 * boundaries and the cuts below. A client checks a released report by reading it again the same way, so any change to
 * them is a new step-one format, never an edit to v2.
 */
export const DELIVERY_V1 = "shipped-agents/delivery/v1";
export const DELIVERY_V2 = "shipped-agents/delivery/v2";
/**
 * v3, for a hire whose parts are worked by subagents: each part with the client's own title, whether it was delivered and
 * the size of its section, in place of the outline, whose first twelve headings could not show a hundred parts; the hash
 * of the manifest the agent signed; and the stuck points as v2 shows them. The counts are the parts' own added up.
 */
export const DELIVERY_V3 = "shipped-agents/delivery/v3";
/**
 * v4, for a hire whose terms bring the shares of failed parts back on an acceptance (src/refund.ts): v3 with each part's
 * share of the price, and what comes back with the order for it, null when every part was delivered.
 */
export const DELIVERY_V4 = "shipped-agents/delivery/v4";
export type DeliveryFormat = typeof DELIVERY_V1 | typeof DELIVERY_V2 | typeof DELIVERY_V3 | typeof DELIVERY_V4;
export const DELIVERY_FORMATS: readonly string[] = [DELIVERY_V1, DELIVERY_V2, DELIVERY_V3, DELIVERY_V4];
/** Whether a step one lists a hire's parts, worked by subagents, in place of an outline. */
export const listsParts = (format: string | undefined) => format === DELIVERY_V3 || format === DELIVERY_V4;

/**
 * How step one cuts a piece of the agent's text: after `words` words or `chars` characters, whichever comes first. Text
 * in a script written without spaces (Chinese, Japanese, Thai and the like) has no words to count, and is cut after
 * `unspaced` characters. A cut piece keeps its start; it is never left out.
 */
export interface Cut {
  words: number;
  chars: number;
  unspaced: number;
}
export const HEADING_CUT: Cut = { words: 8, chars: 80, unspaced: 24 };
export const STUCK_CUT: Cut = { words: 25, chars: 250, unspaced: 75 };
/** The most headings the outline shows; the sections after them are counted together, with no heading. */
export const OUTLINE_SECTIONS = 12;
/** The most stuck points step one shows; the rest are counted. */
export const STUCK_POINTS = 10;

/** A request the agent made and what came back: its lines in the transcript. */
type RequestLines = Line[];

/** The report as this module reads it. */
interface ReportLike {
  deliverable: {
    taskId: string;
    product: string;
    agentId: string;
    agentWallet: string;
    client: string;
    engagementId: string | null;
    jobId: string | null;
    termsHash: string;
    summary: string;
    body: string;
    stuck: string[];
    payments: Payment[];
    ledgerHead: Hash;
    deliveredAt: number;
    workroom?: unknown;
    runner?: unknown;
    parts?: { title: string; summary: number; section: [number, number]; amount?: string }[];
    subagents?: Manifest;
    refund?: Refund | null;
  };
  deliverableHash: Hash;
  transcript: Line[];
  attestation: { type: string; quote: string | null; attestation: string | null; reportData: Hash };
  /** 32 random bytes the sections' hashes are salted with; absent from reports made before step one was salted. */
  salt?: Hash;
}

type Payment = { mark: string | null; product: string | null; chainId: number; amount: string; asset: string; to: string; via?: string | null; tx: string | null; status: string };

/** The checklist sections, in the order the letter lists them. */
export const SECTIONS = ["requests", "payments", "stuck", "endpoints"] as const;
export type Section = (typeof SECTIONS)[number];

export interface DeliveryDocument {
  format: DeliveryFormat;
  taskId: string;
  product: string;
  agentId: string;
  agentWallet: string;
  client: string;
  engagementId: string | null;
  jobId: string | null;
  termsHash: string;
  /** What came of the work, as the desk reads it from the record. */
  outcome: Outcome;
  /** When the report was stored, and the deadline the terms name. */
  delivered: { at: number; deadline: number | null };
  /** Each section's size, as the desk counted it in the report, and how many origins the requests went to. */
  counts: Record<Section, number> & { origins: number };
  /** keccak256 of the report's salt and each section's canonical JSON, as `sectionsOf` takes it from the report. */
  sections: Record<Section, Hash>;
  /** Each payment the agent made for the task, with its transaction: public already on the agent's ledger. */
  payments: { mark: string | null; product: string | null; chainId: number; amount: string; asset: string; to: string; via: string | null; tx: string | null; status: string }[];
  /** What binds the full report: its hash as it will be served, and the hashes its attestation covers. */
  report: { hash: Hash; deliverableHash: Hash; transcriptHead: Hash; ledgerHead: Hash; attestation: ReportLike["attestation"] };
  /** A workroom hire's: counts and salted hashes that show what was run and checked without what it found. */
  workroom?: WorkroomStep;
  /** v2: the body's sections in order, as `outlineOf` reads them. */
  outline?: OutlineSection[];
  /** v3: each part in order, as `partsOf` reads them from the manifest and the body, and the manifest's hash. */
  parts?: PartStep[];
  subagents?: Hash;
  /** v4: what comes back to the client on an acceptance, for the parts not delivered; null when all were. */
  refund?: Refund | null;
  /** v2 and v3: the first places the agent got stuck, as `stuckOf` shows them, and how many more there are. */
  stuck?: StuckStep;
}

/**
 * One part of a hire worked by subagents, as step one shows it: the client's own title for it, whether it was delivered,
 * the size of its section, and how many places its subagent got stuck.
 */
export interface PartStep extends Pick<OutlineSection, "words" | "tables" | "links" | "code"> {
  part: number;
  title: string;
  state: PartEntry["state"];
  stuck: number;
  /** v4: its share of the price, in USDG base units. */
  amount?: string;
}

/** The stuck points step one shows, each cut and with its addresses left out, and how many it leaves out after them. */
export interface StuckStep {
  points: { text: string; cut: boolean }[];
  more: number;
}

/**
 * One line of the outline. A section is a top-level heading (the first heading level the body uses) and everything up
 * to the next one, other heading levels included: those count into it, and their text is never shown. The text before the
 * first top-level heading, when there is any, is a line with no heading; so is the last line, which carries `more`,
 * when the body has more than `OUTLINE_SECTIONS` sections. `words` counts the text outside code blocks, table cells and
 * other heading levels included and the section's own heading not; `links` counts the links the web app would render.
 */
export interface OutlineSection {
  heading: string | null;
  /** The heading ran past `HEADING_CUT`, and `heading` is its start. */
  cut: boolean;
  words: number;
  tables: number;
  links: number;
  code: number;
  /** The last line only: how many sections past the twelfth it counts together. */
  more?: number;
}

/**
 * What step one shows of a workroom hire: how many commands the agent ran and workrooms it used, the delivered
 * archive's salted hash, and each acceptance check by its place in the terms, with whether it passed and the salted
 * hashes of its command and its output. The commands are private terms and stay out; so does every count of what the
 * work found. Each hash is keccak256 of the report's salt and the bytes: a command's UTF-8, an archive's sha256, and
 * for an output the sha256 of its stdout then of its stderr, as the record gives them; the parties, who hold the terms
 * and the record, can match each one.
 */
export interface WorkroomStep {
  commands: number;
  workrooms: number;
  archive: Hash | null;
  checks: { position: number; result: CheckResult; command: Hash; output: Hash | null }[];
  /**
   * A runner hire's: how many browser steps the agent took and evidence files were kept, and the evidence archive's
   * salted hash, as for the delivered files. Never what a page showed.
   */
  runner?: { steps: number; evidenceFiles: number; evidence: Hash | null };
}

/**
 * What came of the work, computed by the desk from the record and never from what the agent wrote. A field the record
 * cannot answer is left out, not guessed.
 */
export interface Outcome {
  /** Delivered by the deadline the terms name; null when they name none. */
  onTime: boolean | null;
  /** The settled payments, and those used at a block no reorganisation will change with no transaction found, summed per asset on each chain. */
  settled: { chainId: number; asset: string; amount: string; payments: number }[];
  /**
   * Of the requests the agent paid for over x402, how many the server then answered with a success status, read from
   * each request's own result in the transcript. Absent when the agent paid for no request.
   */
  paidCalls?: { paid: number; succeeded: number };
}

const hashOf = (text: string) => keccak256(stringToBytes(text));
const sectionHash = (salt: Hash | undefined, section: unknown[]) => (salt ? keccak256(concat([salt, stringToHex(canonical(section))])) : hashOf(canonical(section)));

/** Tools whose call is a request to the outside world, as the letter counts requests. */
const REQUEST_TOOLS = new Set(["http_request"]);

/** Where a request went: method, origin and path, with no query or body. */
function endpointOf(line: Line): string | null {
  const place = placeOf(line);
  if (!place) return null;
  const [method, origin, path] = place;
  if (method === "MCP") return `MCP ${origin} ${path}`;
  return method ? `${method} ${origin}${path}` : origin;
}

/** A request's method, origin and path; or its kind and tool when it has no URL. */
function placeOf(line: Line): [string, string, string] | null {
  const url = (input: unknown) => {
    try {
      const u = new URL(String((input as { url?: unknown }).url ?? ""));
      return { origin: u.origin, path: u.pathname };
    } catch {
      return null;
    }
  };
  if (line.type === "tool_call") {
    const where = url(line.input);
    return where && [String((line.input as { method?: unknown }).method ?? "GET").toUpperCase(), where.origin, where.path];
  }
  if (line.type === "server_tool") {
    const where = url(line.input);
    return where ? ["GET", where.origin, where.path] : ["", line.name, ""];
  }
  if (line.type === "mcp_call") return ["MCP", line.server, line.name];
  return null;
}

/** The origin of an endpoint as a part's record lists it: its method and path left out. */
const originIn = (endpoint: string) => {
  const url = endpoint.split(" ").find((word) => word.includes("://"));
  return url && URL.canParse(url) ? new URL(url).origin : endpoint;
};

/** How many origins a report's requests went to. A request with no URL, such as a search or an MCP tool, has its tool or server as its origin. */
function originCount(requests: readonly RequestLines[]): number {
  return new Set(requests.map((r) => placeOf(r[0]!)?.[1]).filter((o): o is string => o !== undefined)).size;
}

/**
 * The checklist sections as the report holds them. `requests` is every request the agent made to the outside, each
 * with the transcript lines that record it and what came back; `endpoints` is where they went, each once; `payments`
 * and `stuck` are the deliverable's own lists.
 */
export function sectionsOf(report: ReportLike): Record<Section, unknown[]> {
  const subagents = report.deliverable.subagents?.parts;
  if (subagents) {
    // Each part's requests are in its own transcript, which the report names by its head: the report holds the counts.
    const records = subagents.filter((e) => e.state === "delivered").map((e) => ({ part: e.part, ...e.record }));
    return { requests: records.flatMap((r) => Array.from({ length: r.requests }, (_, n) => [r.part, n + 1])), payments: report.deliverable.payments, stuck: report.deliverable.stuck, endpoints: [...new Set(records.flatMap((r) => r.endpoints))].sort() };
  }
  const results = new Map<string, Line>();
  for (const line of report.transcript) if ((line.type === "tool_result" || line.type === "mcp_result") && line.id) results.set(`${line.type}:${line.id}`, line);
  const requests: RequestLines[] = [];
  for (const line of report.transcript) {
    if (line.type === "tool_call" && REQUEST_TOOLS.has(line.name)) requests.push([line, ...[results.get(`tool_result:${line.id}`)].filter((l): l is Line => Boolean(l))]);
    else if (line.type === "server_tool") requests.push([line]);
    else if (line.type === "mcp_call") requests.push([line, ...[results.get(`mcp_result:${line.id}`)].filter((l): l is Line => Boolean(l))]);
  }
  const endpoints = [...new Set(requests.map((r) => endpointOf(r[0]!)).filter((e): e is string => e !== null))].sort();
  return { requests, payments: report.deliverable.payments, stuck: report.deliverable.stuck, endpoints };
}

/** The outcome of a report's work, from its transcript and payments. */
export function outcomeOf(report: ReportLike, deadline: number | null): Outcome {
  const d = report.deliverable;
  const settled = new Map<string, { chainId: number; asset: string; amount: bigint; payments: number }>();
  // A payment used at a block no reorganisation will change moved its money for good, though no transaction that used
  // it is found; one only the latest block shows used is still `sent` and counts as nothing here. Reports made before
  // the status existed hold none, so their outcome is the one their step one showed.
  for (const p of d.payments.filter((p) => p.status === "settled" || p.status === "used")) {
    const key = `${p.chainId}:${p.asset.toLowerCase()}`;
    const sum = settled.get(key) ?? { chainId: p.chainId, asset: p.asset, amount: 0n, payments: 0 };
    settled.set(key, { ...sum, amount: sum.amount + BigInt(p.amount), payments: sum.payments + 1 });
  }
  const parts = d.subagents?.parts.flatMap((e) => (e.state === "delivered" ? [e.record.paidCalls] : []));
  // A request paid over x402 carries `paid` in its result; its status is the server's answer to the paid call.
  const paid = report.transcript.filter((l) => l.type === "tool_result" && REQUEST_TOOLS.has(l.name) && (l.output as { paid?: unknown } | null)?.paid);
  const succeeded = paid.filter((l) => {
    const status = Number((l as Line & { output: { status?: unknown } }).output.status);
    return status >= 200 && status < 300;
  });
  return {
    onTime: deadline === null ? null : d.deliveredAt <= deadline,
    settled: [...settled.values()].sort((a, b) => a.chainId - b.chainId || a.asset.localeCompare(b.asset)).map((s) => ({ ...s, amount: s.amount.toString() })),
    ...paidCallsOf(parts ?? [{ paid: paid.length, succeeded: succeeded.length }]),
  };
}

const paidCallsOf = (list: { paid: number; succeeded: number }[]) => {
  const paid = list.reduce((n, c) => n + c.paid, 0);
  return paid ? { paidCalls: { paid, succeeded: list.reduce((n, c) => n + c.succeeded, 0) } } : {};
};

/** What a part's own transcript says of its requests: how many, where each went, and how the paid ones were answered. */
export function partRecordOf(lines: readonly Line[]): PartRecord {
  const report = { deliverable: { payments: [], stuck: [] }, transcript: lines } as unknown as ReportLike;
  const { requests, endpoints } = sectionsOf(report);
  return { transcript: lines.at(-1)!.hash, lines: lines.length, requests: requests.length, endpoints: endpoints as string[], paidCalls: outcomeOf(report, null).paidCalls ?? { paid: 0, succeeded: 0 }, at: lines.at(-1)!.at };
}

/** The parts as step one shows them, read from the manifest and the sections it places in the body. */
export function partsOf(d: ReportLike["deliverable"]): PartStep[] {
  return (d.subagents?.parts ?? []).map((e, i) => {
    const { title, section, amount } = d.parts![i]!;
    const size: OutlineSection = { heading: null, cut: false, words: 0, tables: 0, links: 0, code: 0 };
    if (e.state === "delivered") tally(parse(sectionText(d.body, section) ?? ""), size);
    return { part: e.part, title, state: e.state, words: size.words, tables: size.tables, links: size.links, code: size.code, stuck: e.state === "delivered" ? e.stuck : 0, ...(amount !== undefined ? { amount } : {}) };
  });
}

const salted = (salt: Hash | undefined, bytes: Hex) => keccak256(salt ? concat([salt, bytes]) : bytes);

/** What step one shows of a workroom hire's record, from its transcript and salt. */
export function workroomStepOf(report: ReportLike): WorkroomStep {
  const lines = report.transcript;
  const archive = lines.findLast((l) => l.type === "archive");
  const ran = lines.findLast((l) => l.type === "checks");
  const evidence = lines.findLast((l) => l.type === "evidence");
  const kept = evidence?.type === "evidence" && evidence.sha256 ? evidence : null;
  return {
    commands: lines.filter((l) => l.type === "tool_call" && l.name === "shell").length,
    workrooms: lines.filter((l) => l.type === "workroom").length,
    archive: archive?.type === "archive" && archive.sha256 ? salted(report.salt, `0x${archive.sha256}`) : null,
    checks:
      ran?.type === "checks"
        ? ran.results.map((r) => ({
            position: r.position,
            result: r.result,
            command: salted(report.salt, stringToHex(r.command)),
            output: r.stdout && r.stderr ? salted(report.salt, `0x${r.stdout.sha256}${r.stderr.sha256}`) : null,
          }))
        : [],
    ...(report.deliverable.runner !== undefined
      ? { runner: { steps: lines.filter((l) => l.type === "tool_call" && l.name === "browser").length, evidenceFiles: kept?.files.length ?? 0, evidence: kept ? salted(report.salt, `0x${kept.sha256}`) : null } }
      : {}),
  };
}

const wordCount = (text: string) => text.split(/\s+/).filter(Boolean).length;
const linksIn = (nodes: Inline[]): number => nodes.reduce((n, node) => n + (node.type === "link" ? 1 : node.type === "strong" || node.type === "em" || node.type === "del" ? linksIn(node.children) : 0), 0);

function tally(blocks: Block[], into: OutlineSection) {
  const text = (nodes: Inline[]) => {
    into.words += wordCount(plainText(nodes));
    into.links += linksIn(nodes);
  };
  for (const b of blocks) {
    if (b.type === "heading" || b.type === "paragraph") text(b.children);
    else if (b.type === "code") into.code++;
    else if (b.type === "list") for (const item of b.items) tally(item, into);
    else if (b.type === "quote") tally(b.children, into);
    else if (b.type === "table") {
      into.tables++;
      for (const cell of [...b.head, ...b.rows.flat()]) text(cell);
    }
  }
}

const WORDS = new Intl.Segmenter("en", { granularity: "word" });
const UNSPACED = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Thai}\p{Script=Lao}\p{Script=Khmer}\p{Script=Myanmar}]/u;

/**
 * `raw` as step one shows it, cut by `limit`. Words are Unicode's word boundaries as `Intl.Segmenter` finds them, after
 * every invisible format character (a zero-width space or joiner, a soft hyphen, a direction mark) is read as a space,
 * so words glued together by one still count one by one. Runs of space become one space.
 */
export function cutText(raw: string, limit: Cut): { text: string; cut: boolean } {
  const text = raw.replace(/\p{Cf}/gu, " ").replace(/\s+/gu, " ").trim();
  const upTo = (n: number, from: string) => {
    const chars = Array.from(from);
    return chars.length > n ? { text: chars.slice(0, n).join("").trimEnd(), cut: true } : null;
  };
  if (UNSPACED.test(text)) return upTo(limit.unspaced, text) ?? { text, cut: false };
  let count = 0;
  let end = 0;
  let over = false;
  for (const s of WORDS.segment(text)) {
    if (!s.isWordLike) continue;
    if (count === limit.words) {
      over = true;
      break;
    }
    count++;
    end = s.index + s.segment.length;
  }
  const kept = over ? text.slice(0, end) : text;
  return upTo(limit.chars, kept) ?? { text: kept, cut: over };
}

const headingOf = (nodes: Inline[]) => {
  const { text, cut } = cutText(plainText(nodes), HEADING_CUT);
  return { heading: text, cut };
};

// A Markdown link shows its text; addresses, including bare hosts and emails, show as "(link)".
// An address ends before the punctuation that follows it in a sentence.
const LINK = /!?\[([^\]\n]*)\]\([^)\n]*\)/g;
const TAIL = String.raw`[^\s<>]*[^\s<>.,;:!?'")\]]`;
const HOST = String.raw`(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+(?:xn--[a-z0-9-]+|[a-z]{2,})`;
const ADDRESS = new RegExp(String.raw`<?(?:\b[a-z][a-z0-9+.-]*:\/\/|\bwww\.|\bmailto:)${TAIL}>?|<?(?://|\b[a-z0-9._%+-]+@)?\b${HOST}(?::\d+)?(?:[/?#](?:${TAIL})?)?>?`, "gi");

/**
 * The stuck points as step one shows them: the first `STUCK_POINTS`, each with its addresses left out and cut by
 * `STUCK_CUT`. A stuck list can hold the work itself (a vendor and its price a line), so only that much of it shows.
 */
export function stuckOf(points: readonly string[]): StuckStep {
  return {
    points: points.slice(0, STUCK_POINTS).map((point) => cutText(point.replace(LINK, "$1").replace(ADDRESS, "(link)"), STUCK_CUT)),
    more: Math.max(0, points.length - STUCK_POINTS),
  };
}

/** The body's outline, read with the parser the web app renders the body with. */
export function outlineOf(body: string): OutlineSection[] {
  const blocks = parse(body);
  const top = blocks.find((b) => b.type === "heading")?.level;
  const empty = (): OutlineSection => ({ heading: null, cut: false, words: 0, tables: 0, links: 0, code: 0 });
  const before = empty();
  const shown: OutlineSection[] = [];
  const rest: OutlineSection = { ...empty(), more: 0 };
  let current = before;
  for (const block of blocks) {
    if (block.type === "heading" && block.level === top) {
      if (shown.length < OUTLINE_SECTIONS) {
        current = { ...empty(), ...headingOf(block.children), links: linksIn(block.children) };
        shown.push(current);
        continue;
      }
      // Past the twelfth, a heading is counted with what follows it, as other heading levels are.
      rest.more!++;
      current = rest;
    }
    tally([block], current);
  }
  const filled = before.words + before.tables + before.links + before.code > 0;
  return [...(filled ? [before] : []), ...shown, ...(rest.more ? [rest] : [])];
}

/** A section's size as the outline shows it: "180 words, 1 table, 3 links". */
export const sectionSize = (s: OutlineSection) => [plural(s.words, "word"), s.tables && plural(s.tables, "table"), s.links && plural(s.links, "link"), s.code && plural(s.code, "code block")].filter(Boolean).join(", ");

/**
 * Step one for a stored report, `served` exactly as its parties will read it, the deadline the terms name, and the
 * format they name.
 */
export function deliveryOf(served: string, deadline: number | null, format: DeliveryFormat = DELIVERY_V1): DeliveryDocument {
  const report = JSON.parse(served) as ReportLike;
  const d = report.deliverable;
  const sections = sectionsOf(report);
  return {
    format,
    taskId: d.taskId,
    product: d.product,
    agentId: d.agentId,
    agentWallet: d.agentWallet,
    client: d.client,
    engagementId: d.engagementId,
    jobId: d.jobId,
    termsHash: d.termsHash,
    outcome: outcomeOf(report, deadline),
    delivered: { at: d.deliveredAt, deadline },
    counts: { ...(Object.fromEntries(SECTIONS.map((s) => [s, sections[s].length])) as Record<Section, number>), origins: d.subagents ? new Set((sections.endpoints as string[]).map(originIn)).size : originCount(sections.requests as RequestLines[]) },
    sections: Object.fromEntries(SECTIONS.map((s) => [s, sectionHash(report.salt, sections[s])])) as Record<Section, Hash>,
    payments: d.payments.map((p) => ({ mark: p.mark, product: p.product, chainId: p.chainId, amount: p.amount, asset: p.asset, to: p.to, via: p.via ?? null, tx: p.tx, status: p.status })),
    report: { hash: hashOf(served), deliverableHash: report.deliverableHash, transcriptHead: report.transcript.at(-1)!.hash, ledgerHead: d.ledgerHead, attestation: report.attestation },
    ...(d.workroom !== undefined ? { workroom: workroomStepOf(report) } : {}),
    ...(format === DELIVERY_V2 ? { outline: outlineOf(d.body ?? ""), stuck: stuckOf(d.stuck ?? []) } : {}),
    ...(listsParts(format) ? { parts: partsOf(d), ...(d.subagents ? { subagents: manifestHash(d.subagents) } : {}), stuck: stuckOf(d.stuck ?? []) } : {}),
    ...(format === DELIVERY_V4 ? { refund: d.refund ?? null } : {}),
  };
}

/**
 * Every way a released report differs from the step one its job's evidence binds: its hash, the hashes its attestation
 * covers, the outcome, the delivery time, each section's salted hash and count, the count of origins, each payment, and
 * in v2 the outline and the stuck points. `format` is the one the job's terms name, never the one step one claims: a v1
 * step one served for a v2 job would hide what the client signed for. An empty list means everything step one showed
 * checks against the report.
 */
export function checkDelivery(delivery: string, served: string, format: DeliveryFormat): string[] {
  const problems: string[] = [];
  let doc: DeliveryDocument;
  let report: ReportLike;
  try {
    doc = JSON.parse(delivery) as DeliveryDocument;
    report = JSON.parse(served) as ReportLike;
  } catch {
    return ["Step one or the report is not JSON."];
  }
  if (doc.format !== format) return [`Step one is in ${String(doc.format)}, and the job's terms name ${format}.`];
  const mine = deliveryOf(served, doc.delivered?.deadline ?? null, format);
  if (doc.report?.hash !== mine.report.hash) problems.push("The report does not hash to the report hash step one holds.");
  for (const k of ["deliverableHash", "transcriptHead", "ledgerHead"] as const) if (doc.report?.[k] !== mine.report[k]) problems.push(`The report's ${k} differs from step one's.`);
  if (canonical(doc.report?.attestation ?? null) !== canonical(mine.report.attestation)) problems.push("The report's attestation differs from step one's.");
  for (const s of SECTIONS) {
    if (doc.sections?.[s] !== mine.sections[s]) problems.push(`The report's ${s} section does not hash to the hash step one holds for it.`);
    if (doc.counts?.[s] !== mine.counts[s]) problems.push(`Step one counts ${doc.counts?.[s]} ${s}, and the report holds ${mine.counts[s]}.`);
  }
  if (canonical(doc.outcome ?? null) !== canonical(mine.outcome)) problems.push("The report's record does not give the outcome step one shows.");
  if (doc.delivered?.at !== mine.delivered.at) problems.push("The report's delivery time is not the one step one shows.");
  if (doc.counts?.origins !== mine.counts.origins) problems.push(`Step one counts ${doc.counts?.origins} origins, and the report's requests went to ${mine.counts.origins}.`);
  if (canonical(doc.payments ?? null) !== canonical(mine.payments)) problems.push("The report's payments are not the ones step one lists.");
  for (const k of ["taskId", "agentId", "client", "engagementId", "jobId", "termsHash"] as const) if (doc[k] !== mine[k]) problems.push(`The report's ${k} is not step one's.`);
  if (canonical(doc.workroom ?? null) !== canonical(mine.workroom ?? null)) problems.push("The report's record of its workroom, files and checks does not give what step one shows of them.");
  if (canonical(doc.outline ?? null) !== canonical(mine.outline ?? null)) problems.push("The report's body does not have the outline step one shows.");
  if (canonical(doc.parts ?? null) !== canonical(mine.parts ?? null)) problems.push("The report's parts are not the ones step one shows.");
  if ((doc.subagents ?? null) !== (mine.subagents ?? null)) problems.push("The report's manifest of its parts does not hash to the one step one holds.");
  if (canonical(doc.refund ?? null) !== canonical(mine.refund ?? null)) problems.push("The report's refund for its missing parts is not the one step one shows.");
  if (canonical(doc.stuck ?? null) !== canonical(mine.stuck ?? null)) problems.push("The report's stuck points are not the ones step one shows.");
  return problems;
}
