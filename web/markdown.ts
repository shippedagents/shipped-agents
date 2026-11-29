/**
 * A small Markdown reader for deliverables and notes. It returns a tree that the page renders as elements, never as
 * HTML, so markup in a report shows as text. Links keep only web and mail addresses and same-site paths; images
 * are kept as references the reader opens on purpose.
 */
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

function bracket(text: string, open: number): number {
  let level = 0;
  for (let i = open; i < text.length; i++) {
    const c = text[i];
    if (c === "\\") {
      i++;
      continue;
    }
    if (c === "`") {
      const run = text.slice(i).match(/^`+/)![0];
      const close = text.indexOf(run, i + run.length);
      if (close !== -1) i = close + run.length - 1;
      continue;
    }
    if (c === "[") level++;
    if (c === "]" && --level === 0) return i;
  }
  return -1;
}

/** `(dest "title")` after a link's text: the destination, and where the parenthesis closes. */
function destination(text: string, at: number): { href: string; end: number } | null {
  if (text[at] !== "(") return null;
  let i = at + 1;
  while (text[i] === " ") i++;
  let href = "";
  if (text[i] === "<") {
    const close = text.indexOf(">", i);
    if (close === -1) return null;
    href = text.slice(i + 1, close);
    i = close + 1;
  } else {
    let level = 0;
    while (i < text.length && !/\s/.test(text[i]!)) {
      if (text[i] === "(") level++;
      if (text[i] === ")") {
        if (level === 0) break;
        level--;
      }
      href += text[i++];
    }
  }
  while (text[i] === " ") i++;
  if (text[i] === '"' || text[i] === "'") {
    const close = text.indexOf(text[i]!, i + 1);
    if (close === -1) return null;
    i = close + 1;
    while (text[i] === " ") i++;
  }
  return text[i] === ")" ? { href, end: i + 1 } : null;
}

const URL_RUN = /^https?:\/\/[^\s<]+/;

function trimUrl(url: string) {
  let out = url.replace(/[.,;:!?'"*_~]+$/, "");
  while (out.endsWith(")") && (out.match(/\(/g)?.length ?? 0) < (out.match(/\)/g)?.length ?? 0)) out = out.slice(0, -1);
  return out;
}

export function inline(text: string, depth = 0): Inline[] {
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
      if (buffer.endsWith("  ")) {
        buffer = buffer.replace(/ +$/, "");
        push({ type: "br" });
      } else buffer += "\n";
      i++;
      continue;
    }
    if (c === "`") {
      const run = rest.match(/^`+/)![0];
      const close = text.indexOf(run, i + run.length);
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
      const close = bracket(text, open);
      const dest = close === -1 ? null : destination(text, close + 1);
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
    if ((c === "h" || c === "H") && !/[\w/]$/.test(buffer)) {
      const run = rest.match(URL_RUN);
      if (run) {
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
        const marker = c.repeat(size);
        let close = text.indexOf(marker, i + size + 1);
        while (close !== -1 && (/\s/.test(text[close - 1]!) || (c === "_" && /\w/.test(text[close + size] ?? "")) || (size === 1 && text[close + 1] === c))) close = text.indexOf(marker, close + (size === 1 && text[close + 1] === c ? 2 : 1));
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
