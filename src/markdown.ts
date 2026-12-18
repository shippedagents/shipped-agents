// A small Markdown reader for deliverables and notes. It returns a tree that the page renders as elements, never as
// HTML, so markup in a report shows as text. Links keep only web and mail addresses and same-site paths; images are
// kept as references the reader opens on purpose.

import { shown } from "./hostile.ts";

export type Inline =
  | { type: "text"; text: string }
  | { type: "strong" | "em" | "del"; children: Inline[] }
  | { type: "code"; text: string }
  | { type: "link"; href: string; children: Inline[] }
  | { type: "image"; src: string; alt: string }
  | { type: "br" };

export type Block =
  | { type: "heading"; level: 1 | 2 | 3 | 4 | 5 | 6; children: Inline[] }
  | { type: "paragraph"; children: Inline[] }
  | { type: "code"; lang: string | null; text: string }
  | { type: "list"; ordered: boolean; start: number; items: Block[][] }
  | { type: "quote"; children: Block[] }
  | { type: "table"; align: ("left" | "center" | "right" | null)[]; head: Inline[][]; rows: Inline[][][] }
  | { type: "hr" };

const MAX_DEPTH = 8;

/** A link target the page may follow: http(s), mailto, an anchor or a path on this site. Anything else is dropped. */
export function safeHref(raw: string): string | null {
  const href = raw.trim();
  if (/^#[\w-]*$/.test(href)) return href;
  if (href.startsWith("/") && !href.startsWith("//") && !href.includes("\\")) return href;
  try {
    const url = new URL(href);
    if (url.protocol === "https:" || url.protocol === "http:") return url.href;
    if (url.protocol === "mailto:" && /^mailto:[^\s@]+@[^\s@]+$/.test(href)) return href;
  } catch {
    return null;
  }
  return null;
}

const FENCE = /^ {0,3}(`{3,}|~{3,})\s*([\w+-]*)[^`]*$/;
const HEADING = /^ {0,3}(#{1,6})(?:\s+(.*?))?(?:\s+#+)?\s*$/;
const RULE = /^ {0,3}([-*_])(?:\s*\1){2,}\s*$/;
const QUOTE = /^ {0,3}>\s?(.*)$/;
const ITEM = /^( {0,12})([-*+]|\d{1,9}[.)])(?:\s+(.*))?$/;
const DELIMITER = /^\s*\|?\s*:?-+:?\s*(\|\s*:?-+:?\s*)*\|?\s*$/;
const blank = (line: string) => line.trim() === "";

const cells = (line: string) => {
  let s = line.trim();
  if (s.startsWith("|")) s = s.slice(1);
  if (s.endsWith("|") && !s.endsWith("\\|")) s = s.slice(0, -1);
  const out: string[] = [];
  let cell = "";
  for (let i = 0; i < s.length; i++) {
    if (s[i] === "\\" && s[i + 1] === "|") {
      cell += "|";
      i++;
    } else if (s[i] === "|") {
      out.push(cell.trim());
      cell = "";
    } else cell += s[i];
  }
  out.push(cell.trim());
  return out;
};

const startsBlock = (line: string, next: string | undefined) => FENCE.test(line) || HEADING.test(line) || RULE.test(line) || QUOTE.test(line) || ITEM.test(line) || (line.includes("|") && next !== undefined && DELIMITER.test(next) && next.includes("-"));

export function parse(markdown: string, depth = 0): Block[] {
  const lines = markdown.replace(/\r\n?/g, "\n").replace(/\t/g, "    ").split("\n");
  const blocks: Block[] = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i]!;
    if (blank(line)) {
      i++;
      continue;
    }
    const fence = line.match(FENCE);
    if (fence) {
      const marker = fence[1]!;
      const body: string[] = [];
      i++;
      while (i < lines.length && !new RegExp(`^ {0,3}${marker[0] === "`" ? "`" : "~"}{${marker.length},}\\s*$`).test(lines[i]!)) body.push(lines[i++]!);
      i++;
      blocks.push({ type: "code", lang: fence[2] || null, text: body.join("\n") });
      continue;
    }
    const heading = line.match(HEADING);
    if (heading) {
      blocks.push({ type: "heading", level: heading[1]!.length as 1, children: inline(heading[2] ?? "") });
      i++;
      continue;
    }
    if (RULE.test(line)) {
      blocks.push({ type: "hr" });
      i++;
      continue;
    }
    if (QUOTE.test(line)) {
      const body: string[] = [];
      while (i < lines.length && !blank(lines[i]!) && (QUOTE.test(lines[i]!) || !startsBlock(lines[i]!, lines[i + 1]))) {
        body.push(lines[i]!.match(QUOTE)?.[1] ?? lines[i]!);
        i++;
      }
      blocks.push(depth < MAX_DEPTH ? { type: "quote", children: parse(body.join("\n"), depth + 1) } : { type: "paragraph", children: [{ type: "text", text: body.join(" ") }] });
      continue;
    }
    const item = line.match(ITEM);
    if (item) {
      const [list, next] = readList(lines, i, depth);
      blocks.push(list);
      i = next;
      continue;
    }
    if (line.includes("|") && i + 1 < lines.length && DELIMITER.test(lines[i + 1]!) && lines[i + 1]!.includes("-")) {
      const head = cells(line);
      const align = cells(lines[i + 1]!).map((d) => (d.startsWith(":") && d.endsWith(":") ? "center" : d.endsWith(":") ? "right" : d.startsWith(":") ? "left" : null));
      i += 2;
      const rows: Inline[][][] = [];
      while (i < lines.length && !blank(lines[i]!) && lines[i]!.includes("|")) {
        const row = cells(lines[i]!);
        rows.push(head.map((_, c) => inline(row[c] ?? "")));
        i++;
      }
      blocks.push({ type: "table", align: head.map((_, c) => align[c] ?? null), head: head.map((h) => inline(h)), rows });
      continue;
    }
    const para: string[] = [line];
    i++;
    while (i < lines.length && !blank(lines[i]!) && !startsBlock(lines[i]!, lines[i + 1])) {
      if (/^ {0,3}=+\s*$/.test(lines[i]!) || /^ {0,3}-+\s*$/.test(lines[i]!)) break;
      para.push(lines[i++]!);
    }
    if (i < lines.length && /^ {0,3}(=+|-+)\s*$/.test(lines[i]!) && para.length === 1) {
      blocks.push({ type: "heading", level: lines[i]!.trim().startsWith("=") ? 1 : 2, children: inline(para[0]!.trim()) });
      i++;
      continue;
    }
    blocks.push({ type: "paragraph", children: inline(para.map((p) => p.replace(/^ {0,3}/, "")).join("\n")) });
  }
  return blocks;
}

function readList(lines: string[], from: number, depth: number): [Block, number] {
  const first = lines[from]!.match(ITEM)!;
  const indent = first[1]!.length;
  const ordered = /\d/.test(first[2]!);
  const start = ordered ? Number.parseInt(first[2]!, 10) : 1;
  const items: string[][] = [];
  let i = from;
  while (i < lines.length) {
    const line = lines[i]!;
    const m = line.match(ITEM);
    if (m && m[1]!.length === indent && /\d/.test(m[2]!) === ordered) {
      items.push([m[3] ?? ""]);
      i++;
      continue;
    }
    if (blank(line)) {
      const next = lines[i + 1];
      if (next !== undefined && (next.match(/^ */)![0].length > indent || (next.match(ITEM)?.[1]?.length === indent && /\d/.test(next.match(ITEM)![2]!) === ordered))) {
        items.at(-1)!.push("");
        i++;
        continue;
      }
      break;
    }
    const lead = line.match(/^ */)![0].length;
    if (lead > indent || (!m && !startsBlock(line, lines[i + 1]))) {
      items.at(-1)!.push(line.slice(Math.min(lead, indent + 2)));
      i++;
      continue;
    }
    break;
  }
  const parsed = items.map((body) => (depth < MAX_DEPTH ? parse(body.join("\n"), depth + 1) : [{ type: "paragraph" as const, children: [{ type: "text" as const, text: body.join(" ") }] }]));
  return [{ type: "list", ordered, start, items: parsed }, i];
}

const PUNCT = /[!"#$%&'()*+,\-./:;<=>?@[\\\]^_`{|}~]/;

/**
 * Lookups over one text that remember their answers. Without them every unclosed `[`, `(`, `*`, `_` or `~` starts its
 * own scan to the end of the text, which is quadratic in the length of a report; with them each stretch of text is
 * scanned once.
 */
function scanner(text: string) {
  const found = new Map<string, { from: number; at: number }>();
  /** The first `needle` at or after `from`. */
  const find = (needle: string, from: number): number => {
    const hit = found.get(needle);
    if (hit && from >= hit.from && (hit.at === -1 || from <= hit.at)) return hit.at;
    const at = text.indexOf(needle, from);
    found.set(needle, { from, at });
    return at;
  };

  const brackets = new Map<number, number>();
  /** Where the `[` at `open` closes, or -1. A scan settles every `[` it passes, so none is scanned for twice. */
  function bracket(open: number): number {
    const known = brackets.get(open);
    if (known !== undefined) return known;
    const stack: number[] = [];
    for (let i = open; i < text.length; i++) {
      const c = text[i];
      if (c === "\\") {
        i++;
        continue;
      }
      if (c === "`") {
        const run = text.slice(i).match(/^`+/)![0];
        const close = find(run, i + run.length);
        if (close !== -1) i = close + run.length - 1;
        continue;
      }
      if (c === "[") stack.push(i);
      if (c === "]") {
        brackets.set(stack.pop()!, i);
        if (!stack.length) return i;
      }
    }
    for (const at of stack) brackets.set(at, -1);
    return -1;
  }

  const groups = new Map<number, number>();
  /** Just past the `)` that closes the `(` at `open` in a link destination, or where the destination ends if none does. */
  function group(open: number): number {
    const known = groups.get(open);
    if (known !== undefined) return known;
    const stack: number[] = [];
    let i = open;
    for (; i < text.length && !/\s/.test(text[i]!); i++) {
      if (text[i] === "(") stack.push(i);
      if (text[i] === ")") {
        groups.set(stack.pop()!, i + 1);
        if (!stack.length) return i + 1;
      }
    }
    for (const at of stack) groups.set(at, i);
    return i;
  }

  /** `(dest "title")` after a link's text: the destination, and where the parenthesis closes. */
  function destination(at: number): { href: string; end: number } | null {
    if (text[at] !== "(") return null;
    let i = at + 1;
    while (text[i] === " ") i++;
    let href: string;
    if (text[i] === "<") {
      const close = find(">", i);
      if (close === -1) return null;
      href = text.slice(i + 1, close);
      i = close + 1;
    } else {
      const start = i;
      while (i < text.length && !/\s/.test(text[i]!) && text[i] !== ")") i = text[i] === "(" ? group(i) : i + 1;
      href = text.slice(start, i);
    }
    while (text[i] === " ") i++;
    if (text[i] === '"' || text[i] === "'") {
      const close = find(text[i]!, i + 1);
      if (close === -1) return null;
      i = close + 1;
      while (text[i] === " ") i++;
    }
    return text[i] === ")" ? { href, end: i + 1 } : null;
  }

  const closers = new Map<string, number>();
  /**
   * The first `marker` at or after `from` that can close emphasis, or -1. Whether one can depends only on where it
   * stands, so the answer for every marker passed on the way is kept too.
   */
  function closer(c: string, size: number, from: number): number {
    const marker = c.repeat(size);
    const passed: number[] = [];
    let at = find(marker, from);
    let result = -1;
    while (at !== -1) {
      const known = closers.get(`${marker}:${at}`);
      if (known !== undefined) {
        result = known;
        break;
      }
      const pair = size === 1 && text[at + 1] === c;
      if (!(/\s/.test(text[at - 1]!) || (c === "_" && /\w/.test(text[at + size] ?? "")) || pair)) {
        result = at;
        break;
      }
      passed.push(at);
      at = find(marker, at + (pair ? 2 : 1));
    }
    for (const p of passed) closers.set(`${marker}:${p}`, result);
    return result;
  }

  return { find, bracket, destination, closer };
}

/** Bare web addresses longer than this stay text: a link that long is not one a reader follows. */
const MAX_URL = 2_048;
const URL_RUN = new RegExp(`^https?://[^\\s<]{1,${MAX_URL}}`);
const TRAILING = new Set([...".,;:!?'\"*_~"]);

function trimUrl(url: string) {
  let end = url.length;
  while (end > 0 && TRAILING.has(url[end - 1]!)) end--;
  let opens = 0;
  let closes = 0;
  for (let i = 0; i < end; i++) {
    if (url[i] === "(") opens++;
    if (url[i] === ")") closes++;
  }
  for (; url[end - 1] === ")" && opens < closes; end--) closes--;
  return url.slice(0, end);
}

export function inline(text: string, depth = 0): Inline[] {
  const scan = scanner(text);
  const out: Inline[] = [];
  let buffer = "";
  const flush = () => {
    if (buffer) out.push({ type: "text", text: buffer });
    buffer = "";
  };
  const push = (node: Inline) => {
    flush();
    out.push(node);
  };
  let i = 0;
  while (i < text.length) {
    const c = text[i]!;
    const rest = text.slice(i);
    if (c === "\\" && text[i + 1] === "\n") {
      push({ type: "br" });
      i += 2;
      continue;
    }
    if (c === "\\" && PUNCT.test(text[i + 1] ?? "")) {
      buffer += text[i + 1];
      i += 2;
      continue;
    }
    if (c === "\n") {
      // Read from the text, never the buffer: reading a character of a string built by += flattens all of it.
      if (buffer.length >= 2 && text[i - 1] === " " && text[i - 2] === " ") {
        buffer = buffer.replace(/ +$/, "");
        push({ type: "br" });
      } else buffer += "\n";
      i++;
      continue;
    }
    if (c === "`") {
      const run = rest.match(/^`+/)![0];
      const close = scan.find(run, i + run.length);
      if (close !== -1 && text[close + run.length] !== "`") {
        let code = text.slice(i + run.length, close).replace(/\n/g, " ");
        if (/^ .* $/.test(code) && code.trim()) code = code.slice(1, -1);
        push({ type: "code", text: code });
        i = close + run.length;
        continue;
      }
      buffer += run;
      i += run.length;
      continue;
    }
    if ((c === "!" && text[i + 1] === "[") || c === "[") {
      const open = c === "!" ? i + 1 : i;
      const close = scan.bracket(open);
      const dest = close === -1 ? null : scan.destination(close + 1);
      if (dest) {
        const label = text.slice(open + 1, close);
        if (c === "!") push({ type: "image", src: dest.href, alt: label.replace(/[*_`[\]]/g, "") });
        else {
          const href = safeHref(dest.href);
          const children = depth < MAX_DEPTH ? inline(label, depth + 1) : [{ type: "text" as const, text: label }];
          if (href) push({ type: "link", href, children });
          else {
            flush();
            out.push(...children);
          }
        }
        i = dest.end;
        continue;
      }
    }
    if (c === "<") {
      const auto = rest.match(/^<(https?:\/\/[^\s<>]+|mailto:[^\s<>]+)>/);
      if (auto) {
        const href = safeHref(auto[1]!);
        if (href) push({ type: "link", href, children: [{ type: "text", text: auto[1]!.replace(/^mailto:/, "") }] });
        else buffer += auto[0];
        i += auto[0].length;
        continue;
      }
    }
    if ((c === "h" || c === "H") && !/[\w/]/.test(buffer ? text[i - 1]! : " ")) {
      const run = rest.match(URL_RUN);
      if (run && !/[^\s<]/.test(text[i + run[0].length] ?? " ")) {
        const url = trimUrl(run[0]);
        const href = safeHref(url);
        if (href) {
          push({ type: "link", href, children: [{ type: "text", text: url }] });
          i += url.length;
          continue;
        }
      }
    }
    if (c === "*" || c === "_" || c === "~") {
      const run = rest.match(c === "*" ? /^\*+/ : c === "_" ? /^_+/ : /^~+/)![0];
      const size = c === "~" ? (run.length >= 2 ? 2 : 0) : Math.min(run.length, 2);
      const before = i > 0 ? text[i - 1]! : " ";
      const after = text[i + size] ?? " ";
      const opens = size > 0 && !/\s/.test(after) && !(c === "_" && /\w/.test(before));
      if (opens && depth < MAX_DEPTH) {
        const close = scan.closer(c, size, i + size + 1);
        if (close !== -1) {
          const children = inline(text.slice(i + size, close), depth + 1);
          push({ type: c === "~" ? "del" : size === 2 ? "strong" : "em", children });
          i = close + size;
          continue;
        }
      }
      buffer += run;
      i += run.length;
      continue;
    }
    buffer += c;
    i++;
  }
  flush();
  return out;
}

/**
 * A tree written by someone other than the desk, such as a skill's page, with every link into this site (a path or an
 * anchor) turned back into its text: such a page can point the reader elsewhere on the web, never into the console.
 */
export function foreign(blocks: Block[]): Block[] {
  const inlines = (nodes: Inline[]): Inline[] =>
    nodes.flatMap((n): Inline[] => {
      if (n.type === "link") return /^[/#]/.test(n.href) ? inlines(n.children) : [{ ...n, children: inlines(n.children) }];
      if (n.type === "strong" || n.type === "em" || n.type === "del") return [{ ...n, children: inlines(n.children) }];
      return [n];
    });
  return blocks.map((b): Block => {
    switch (b.type) {
      case "heading":
      case "paragraph":
        return { ...b, children: inlines(b.children) };
      case "list":
        return { ...b, items: b.items.map(foreign) };
      case "quote":
        return { ...b, children: foreign(b.children) };
      case "table":
        return { ...b, head: b.head.map(inlines), rows: b.rows.map((row) => row.map(inlines)) };
      default:
        return b;
    }
  });
}

/** The text of a tree, for titles and summaries. */
export const plainText = (nodes: Inline[]): string => nodes.map((n) => (n.type === "text" || n.type === "code" ? n.text : n.type === "image" ? n.alt : n.type === "br" ? " " : plainText(n.children))).join("");

/** The host an image would load from, shown before the reader chooses to open it. */
export const hostOf = (src: string) => {
  try {
    return new URL(src).host || null;
  } catch {
    return null;
  }
};

const NAMED: Record<string, string> = { lt: "<", gt: ">", amp: "&", quot: '"', apos: "'", nbsp: "\u00a0" };

/** What a reference never reads as: a control, a format or direction character, or a line or paragraph separator. */
const HIDDEN = /[\p{Cc}\p{Cf}\u2028\u2029]/u;

/**
 * Text with its character references read as Markdown readers read them: `&lt;` is `<`. For the page alone: a report's
 * step one counts its text as `parse` gives it, so `parse` keeps references as written. Named references beyond the
 * few a report's text uses stay as written; a numbered one that is no character reads as U+FFFD. One that would read as
 * a control, a format or direction character, or a line or paragraph separator stays as written, so a part cannot bring
 * back through a reference what showing its text writes out.
 */
export function withReferences(text: string): string {
  return text.replace(/&(?:#(\d{1,7})|#[xX]([0-9a-fA-F]{1,6})|([a-zA-Z][a-zA-Z0-9]{1,31}));/g, (found, decimal?: string, hex?: string, name?: string) => {
    if (name) return NAMED[name] ?? found;
    const point = decimal ? Number(decimal) : Number.parseInt(hex!, 16);
    const character = point === 0 || point > 0x10ffff || (point >= 0xd800 && point <= 0xdfff) ? "\ufffd" : String.fromCodePoint(point);
    return HIDDEN.test(character) ? found : shown(character);
  });
}
