/**
 * A part's Markdown, made ready to sit in its own section of the report. What keeps a part from passing for another is the
 * report's structure (src/subagents/manifest.ts): each part is quoted line by line under a header line no part's text can
 * write. This makes the text itself plain to every reader: each Unicode line break is a newline, each space a space and
 * each tab that block structure depends on the spaces it stands for, so no reader sees a line, a heading or a code block
 * another does not; code fences are closed; every `<` outside code is written `&lt;`, so no reader finds HTML, even one
 * that links bare addresses; and no line starts a link definition, which Markdown would apply to every part of the
 * document. What has been through this comes out of it unchanged, which is how a client checks it.
 */

/** Line breaks other than a newline that some reader breaks a line at, or that a terminal shows as one. */
const BREAKS = /\r\n?|[\v\f\u0085\u2028\u2029]/g;
/** Every Unicode space but a plain one and the tab. */
const SPACES = /(?![ \t])\p{Zs}/gu;
/** The list and quote marks a line may open with, before what it holds. */
const MARKS = String.raw`(?:[ \t]*(?:>|[-*+](?=[ \t])|\d{1,9}[.)](?=[ \t])))*`;
const FENCE = /^( {0,3})(`{3,}|~{3,})(.*)$/;
/** Where a line's text starts, after its list and quote marks and its indent. */
const LEAD = new RegExp(String.raw`^${MARKS}[ \t]*`);
/** A web or mail address in angle brackets, which every reader takes as a link and none as HTML. */
const AUTOLINK = /^<(?:https?:\/\/|mailto:)[^\s<>`]*>/i;

/** The text with every line break as a newline and every space as a plain one. */
export const normalise = (text: string) => text.replace(BREAKS, "\n").replace(SPACES, " ");

/** The text on one line, with one space wherever it had any run of spaces and line breaks. */
export const oneLine = (text: string) => normalise(text).replace(/\s+/g, " ").trim();

/**
 * A line's tabs before its text as the spaces they stand for. How far a tab reaches depends on the column it starts at,
 * and quoting a part moves every line two columns on: a tab there could open or close a code block the part did not, or
 * make a line code that was not.
 */
function untabbed(line: string): string {
  const lead = LEAD.exec(line)![0];
  if (!lead.includes("\t")) return line;
  let spaced = "";
  for (const ch of lead) spaced += ch === "\t" ? " ".repeat(4 - (spaced.length % 4)) : ch;
  return spaced + line.slice(lead.length);
}

/**
 * The code spans of a line that every reader takes as code, or null when one might not: its backticks do not pair up on
 * it, one is escaped, or one opens right after text a reader that links bare addresses could run a link on over it.
 */
function spansOf(line: string): [number, number][] | null {
  if (line.includes("\\`")) return null;
  const runs = [...line.matchAll(/`+/g)];
  const spans: [number, number][] = [];
  for (let i = 0; i < runs.length; ) {
    const close = runs.findIndex((r, k) => k > i && r[0].length === runs[i]![0].length);
    if (close < 0) return null;
    const [from, to] = [runs[i]!.index, runs[close]!.index];
    if (/[.:@]/.test(/\S*$/.exec(line.slice(0, from))![0])) return null;
    // A table's cells are cut at their bars before code is read.
    if (!line.slice(from, to).includes("|")) spans.push([from, to]);
    i = close + 1;
  }
  return spans;
}

/**
 * Every `<` outside code is written `&lt;`, which every reader shows as the character and none takes as the start of a
 * tag, whatever comes before it: a backslash would do as much for most readers, but one that links a bare address takes
 * the backslash into the link. An address in angle brackets stays a link.
 */
function untagged(line: string, spans: readonly [number, number][]): string {
  return line.replace(/(\\*)</g, (found, slashes: string, at: number) => {
    const bracket = at + slashes.length;
    if (spans.some(([from, to]) => bracket > from && bracket < to)) return found;
    if (slashes.length % 2 === 0 && AUTOLINK.test(line.slice(bracket))) return found;
    return `${slashes.slice(slashes.length % 2)}&lt;`;
  });
}

/**
 * Whether a bracket at `at` opens a link label that a colon follows: a link definition, which would apply to every part.
 * CommonMark ends a label at its first bracket and some readers at the one that balances it, so either counts.
 */
function defines(text: string, at: number): boolean {
  let depth = 1;
  let first = true;
  for (let i = at + 1; i < text.length && depth > 0; i++) {
    if (text[i] === "\\") i++;
    else if (text[i] === "[") depth++;
    else if (text[i] === "]") {
      depth--;
      if ((first || depth === 0) && text[i + 1] === ":") return true;
      first = false;
    }
  }
  return false;
}

/**
 * A paragraph's lines, each `<` outside code and each link definition made text. A definition's label can run over lines.
 * Which lines open one is read with the brackets this put a backslash before taken as they were, so text made plain once
 * comes out of it unchanged. Code spans count only where every backtick of the paragraph pairs up as every reader reads it.
 */
function heldLines(given: string[], out: string[]) {
  const lines = given.map((line) => {
    const lead = LEAD.exec(line)![0].length;
    return line.startsWith("\\[", lead) ? line.slice(0, lead) + line.slice(lead + 1) : line;
  });
  const text = lines.join("\n");
  let offset = 0;
  const held = lines.map((line) => {
    const lead = LEAD.exec(line)![0].length;
    const defined = line[lead] === "[" && defines(text, offset + lead);
    offset += line.length + 1;
    return defined ? `${line.slice(0, lead)}\\${line.slice(lead)}` : line;
  });
  const spans = held.map(spansOf);
  const paired = spans.every((s) => s !== null);
  for (const [i, line] of held.entries()) out.push(untagged(line, paired ? spans[i]! : []));
}

export function contain(body: string): string {
  const out: string[] = [];
  let open: { mark: string; indent: number } | null = null;
  let paragraph: string[] = [];
  const flush = () => heldLines(paragraph.splice(0), out);
  for (const raw of normalise(body).split("\n")) {
    // Inside code a tab is the code's own, unless the line could close the block, where its width decides whether it does.
    const line = open && !raw.trimStart().startsWith(open.mark[0]!) ? raw : untabbed(raw);
    const fence = FENCE.exec(line);
    if (open) {
      const closes = (text: string, found = FENCE.exec(text)) => found && found[2]!.startsWith(open!.mark) && /^[ \t]*$/.test(found[3]!);
      if (closes(line, fence)) {
        out.push(open.mark);
        open = null;
        continue;
      }
      // Moved left as the fence was, unless that would make it close the fence.
      const moved = line.replace(new RegExp(`^ {0,${open.indent}}`), "");
      out.push(closes(moved) ? line : moved);
      continue;
    }
    if (fence && !(fence[2]![0] === "`" && fence[3]!.includes("`"))) {
      flush();
      // At the line's start, where no list or quote can end it early.
      open = { mark: fence[2]!, indent: fence[1]!.length };
      out.push(fence[2]! + fence[3]!);
      continue;
    }
    if (line.trim()) paragraph.push(line);
    else {
      flush();
      out.push(line);
    }
  }
  flush();
  if (open) out.push(open.mark);
  return out.join("\n");
}

/** A summary is one paragraph of one line. */
export function containLine(text: string): string {
  const line = oneLine(text).replace(/^(`{3,}|~{3,})/, "\\$1");
  return contain(line);
}

export const containPart = <T extends { summary: string; body: string; stuck: string[] }>(part: T): T => ({ ...part, summary: containLine(part.summary), body: contain(part.body), stuck: part.stuck.map(oneLine) });

/** A way of making a part's text plain, as a manifest names it. */
export type Plain = <T extends { summary: string; body: string; stuck: string[] }>(part: T) => T;
export const PLAIN_V1 = "shipped-agents/plain/v1";

/** A way of making parts plain, by its name, and when it took over: from then on every part delivered is held to it or a later one. */
export interface PlainWay {
  name: string;
  /** Unix seconds. */
  since: number;
  plain: Plain;
}

/**
 * Every way a desk has made parts plain, oldest first. One that changes gets a new name and a time it takes over from,
 * and the old stays here, so a part made under it still checks: a client holds each part to the way its manifest names,
 * and to no older one than the part's time asks for.
 */
export const PLAIN_WAYS: readonly PlainWay[] = [{ name: PLAIN_V1, since: 0, plain: containPart }];
/** The way parts are made plain now. */
export const PLAIN_NOW = PLAIN_WAYS.at(-1)!;
/**
 * When this list of ways was last brought up to date, in unix seconds: a part from after it may name a way this client
 * has not heard of, and one from before it names one this client knows or none at all.
 */
export const PLAIN_LISTED = Date.UTC(2026, 11, 18) / 1000;
/** The oldest way a part delivered at `at` may be made plain. */
export const plainLeast = (at: number, ways: readonly PlainWay[] = PLAIN_WAYS): PlainWay => ways.findLast((w) => w.since <= at) ?? ways[0]!;
