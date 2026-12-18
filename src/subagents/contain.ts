/**
 * A part's Markdown, made ready to sit in its own section of the report. What keeps a part from passing for another is the
 * report's structure (src/subagents/manifest.ts): each part is quoted line by line under a header line no part's text can
 * write. This makes the text itself plain to every reader: each Unicode line break is a newline, each space a space and
 * each tab before a line's text the spaces it stands for, so no reader sees a line, a heading or a code block another
 * does not; code fences are closed; HTML reads as text; and no line starts a link definition, which Markdown would apply
 * to every part of the document. What has been through this comes out of
 * it unchanged, which is how a client checks it.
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
 * and quoting a part moves every line two columns on: a tab there could open or close a code block the part did not.
 */
function untabbed(line: string): string {
  const lead = LEAD.exec(line)![0];
  if (!lead.includes("\t")) return line;
  let spaced = "";
  for (const ch of lead) spaced += ch === "\t" ? " ".repeat(4 - (spaced.length % 4)) : ch;
  return spaced + line.slice(lead.length);
}

/**
 * Every `<` that does not open an address in angle brackets reads as text, wherever it stands: a reader that shows HTML
 * finds none, and one that would read a code span where another reads an address finds nothing to read either way.
 */
function untagged(line: string): string {
  return line.replace(/</g, (bracket, at: number) => {
    if (AUTOLINK.test(line.slice(at))) return bracket;
    const before = /\\*$/.exec(line.slice(0, at))![0].length;
    return before % 2 ? bracket : "\\<";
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
 * A paragraph's lines, each `<` and each link definition made text. A definition's label can run over lines. Which lines
 * open one is read with the brackets this put a backslash before taken as they were, so text made plain once comes out
 * of it unchanged.
 */
function heldLines(given: string[], out: string[]) {
  const lines = given.map((line) => {
    const lead = LEAD.exec(line)![0].length;
    return line.startsWith("\\[", lead) ? line.slice(0, lead) + line.slice(lead + 1) : line;
  });
  const text = lines.join("\n");
  let offset = 0;
  for (const line of lines) {
    const lead = LEAD.exec(line)![0].length;
    const held = line[lead] === "[" && defines(text, offset + lead) ? `${line.slice(0, lead)}\\${line.slice(lead)}` : line;
    out.push(untagged(held));
    offset += line.length + 1;
  }
}

export function contain(body: string): string {
  const out: string[] = [];
  let open: { mark: string; indent: number } | null = null;
  let paragraph: string[] = [];
  const flush = () => heldLines(paragraph.splice(0), out);
  for (const line of normalise(body).split("\n").map(untabbed)) {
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
