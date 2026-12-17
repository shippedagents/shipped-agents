/**
 * A part's Markdown, made ready to sit in its own section of the report. What keeps a part from passing for another is the
 * report's structure (src/subagents/manifest.ts): each part is quoted line by line under a header line no part's text can
 * write. This makes the text itself plain to every reader: each Unicode line break is a newline and each space a space,
 * so no reader sees a line or a heading another does not; code fences are closed; HTML reads as text; and no line starts
 * a link definition, which Markdown would apply to every part of the document. What has been through this comes out of
 * it unchanged, which is how a client checks it.
 */

/** Line breaks other than a newline that some reader breaks a line at, or that a terminal shows as one. */
const BREAKS = /\r\n?|[\v\f\u0085\u2028\u2029]/g;
/** Every Unicode space but a plain one and the tab. */
const SPACES = /(?![ \t])\p{Zs}/gu;
/** The list and quote marks a line may open with, before what it holds. */
const MARKS = String.raw`(?:[ \t]*(?:>|[-*+](?=[ \t])|\d{1,9}[.)](?=[ \t])))*`;
/** A link definition starts with its label's bracket, at most three columns in: after a mark, a tab can be fewer. */
const DEFINITION = new RegExp(String.raw`^(${MARKS}[ \t]*)\[`);
const FENCE = /^( {0,3})(`{3,}|~{3,})(.*)$/;
/** Where a tag, a comment or a declaration could start. A web or mail address in angle brackets stays a link. */
const TAG = /<(?=[a-z/!?])(?!(?:https?:\/\/|mailto:)[^\s<>]*>)/gi;

/** The text with every line break as a newline and every space as a plain one. */
export const normalise = (text: string) => text.replace(BREAKS, "\n").replace(SPACES, " ");

/** The text on one line, with one space wherever it had any run of spaces and line breaks. */
export const oneLine = (text: string) => normalise(text).replace(/\s+/g, " ").trim();

/** The code spans of a line that every Markdown reader takes as code, or null when its backticks do not pair up on it. */
function spansOf(line: string): [number, number][] | null {
  if (line.includes("\\`")) return null;
  const runs = [...line.matchAll(/`+/g)];
  const spans: [number, number][] = [];
  for (let i = 0; i < runs.length; ) {
    const close = runs.findIndex((r, k) => k > i && r[0].length === runs[i]![0].length);
    if (close < 0) return null;
    const [from, to] = [runs[i]!.index, runs[close]!.index];
    // A table's cells are cut at their bars before code is read.
    if (!line.slice(from, to).includes("|")) spans.push([from, to]);
    i = close + 1;
  }
  return spans;
}

function untagged(line: string, spans: readonly [number, number][]): string {
  return line.replace(TAG, (tag, at: number) => {
    if (spans.some(([from, to]) => at > from && at < to)) return tag;
    const before = /\\*$/.exec(line.slice(0, at))![0].length;
    return before % 2 ? tag : `\\${tag}`;
  });
}

/** A paragraph's lines: code spans keep their tags only where no backtick of the paragraph is left without its pair. */
function heldLines(lines: string[], out: string[]) {
  const spans = lines.map(spansOf);
  const paired = spans.every((s) => s !== null);
  for (const [i, line] of lines.entries()) out.push(untagged(line, paired ? spans[i]! : []).replace(DEFINITION, "$1\\["));
}

export function contain(body: string): string {
  const out: string[] = [];
  let open: { mark: string; indent: number } | null = null;
  let paragraph: string[] = [];
  const flush = () => heldLines(paragraph.splice(0), out);
  for (const line of normalise(body).split("\n")) {
    const fence = FENCE.exec(line);
    if (open) {
      if (fence && fence[2]!.startsWith(open.mark) && /^[ \t]*$/.test(fence[3]!)) {
        out.push(open.mark);
        open = null;
      } else out.push(line.replace(new RegExp(`^ {0,${open.indent}}`), ""));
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
