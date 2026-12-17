/**
 * A part's Markdown, held inside its own section wherever the report is read. A subagent's brief or a page it read can
 * put any text in what it delivers, and the report is one document: a heading written as the report's own, a code fence
 * left open or an HTML tag would let one part pass for another or hide the ones after it. So before its subagent signs
 * it, a part's headings go under the report's, its fences are closed, and HTML and link definitions read as text. What
 * has been through this comes out of it unchanged, which is how a client checks it.
 */

/** The list and quote marks a line may open with, before what it holds. */
const MARKS = String.raw`(?:[ \t]*(?:>|[-*+](?=[ \t])|\d{1,9}[.)](?=[ \t])))*[ \t]*`;
const HEADING = new RegExp(String.raw`^(${MARKS})(#{1,6})(?=[ \t]|$)(.*)$`);
const DOUBLE_RULE = new RegExp(String.raw`^(${MARKS})(=+[ \t]*)$`);
const DEFINITION = new RegExp(String.raw`^(${MARKS})(\[[^\]]*\]:)`);
const RULE = /^([ \t>]*)(-+[ \t]*)$/;
const FENCE = /^( {0,3})(`{3,}|~{3,})(.*)$/;
/** A line that reads as the heading of a part. */
const PART = /^[\W_]*part\s*\d+/i;
/** Where a tag, a comment or a declaration could start. A web or mail address in angle brackets stays a link. */
const TAG = /<(?=[a-z/!?])(?!(?:https?:\/\/|mailto:)[^\s<>]*>)/gi;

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

function heldLine(line: string, before: string): string {
  for (;;) {
    const heading = HEADING.exec(line);
    if (heading && PART.test(heading[3]!)) {
      line = heading[1]! + heading[3]!.trim();
      continue;
    }
    if (heading?.[2] === "#") return `${heading[1]}##${heading[3]}`;
    const rule = DOUBLE_RULE.exec(line) ?? DEFINITION.exec(line) ?? (PART.test(before) ? RULE.exec(line) : null);
    return rule ? `${rule[1]}\\${line.slice(rule[1]!.length)}` : line;
  }
}

/** A paragraph's lines: code spans keep their tags only where no backtick of the paragraph is left without its pair. */
function heldLines(lines: string[], out: string[]) {
  const spans = lines.map(spansOf);
  const paired = spans.every((s) => s !== null);
  for (const [i, line] of lines.entries()) out.push(heldLine(untagged(line, paired ? spans[i]! : []), out.at(-1) ?? ""));
}

export function contain(body: string): string {
  const out: string[] = [];
  let open: { mark: string; indent: number } | null = null;
  let paragraph: string[] = [];
  const flush = () => heldLines(paragraph.splice(0), out);
  for (const line of body.replace(/\r\n?/g, "\n").split("\n")) {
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
  const line = text.replace(/\s+/g, " ").trim().replace(/^(`{3,}|~{3,})/, "\\$1");
  return contain(line);
}

export const containPart = <T extends { summary: string; body: string; stuck: string[] }>(part: T): T => ({ ...part, summary: containLine(part.summary), body: contain(part.body), stuck: part.stuck.map((s) => s.replace(/\s+/g, " ").trim()) });
