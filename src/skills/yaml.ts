/**
 * The part of YAML that SKILL.md front matter uses: block mappings, block and flow sequences of scalars, one level of
 * flow mapping, plain, quoted and block scalars, and comments. Anchors, aliases, tags, complex keys and documents
 * inside the front matter are refused with the line, so nothing expands and nothing is guessed. Every scalar comes
 * back as a string: `version: 1.0` is "1.0", and `true` is "true".
 */

export type Value = string | null | Value[] | { [key: string]: Value };
export type Mapping = { [key: string]: Value };

export class YamlError extends Error {
  readonly line: number;
  constructor(line: number, message: string) {
    super(`Line ${line}: ${message}`);
    this.line = line;
  }
}

const MAX_DEPTH = 4;
const KEY = /^([A-Za-z_][A-Za-z0-9_.-]*|"[^"\\]*"|'[^']*')[ \t]*:(?=[ \t]|$)/;
const RESERVED_START = /^[@`]/;
const UNSUPPORTED: [RegExp, string][] = [
  [/^&/, "Anchors (&) are not read. Write the value out."],
  [/^\*/, "Aliases (*) are not read. Write the value out."],
  [/^!/, "Tags (!) are not read. Remove the tag."],
  [/^\?(\s|$)/, "Complex keys (?) are not read. Use a plain key."],
  [/^%/, "Directives (%) are not read. Remove the line."],
];

interface Line {
  n: number;
  indent: number;
  text: string;
}

const blank = (line: Line) => line.text === "" || line.text.startsWith("#");

/** Line numbers count from the top of SKILL.md, where the opening --- is line 1. */
function lines(source: string): Line[] {
  return source.split("\n").map((raw, i) => {
    const n = i + 2;
    const lead = /^[ \t]*/.exec(raw)![0];
    const text = raw.slice(lead.length).replace(/[ \t]+$/, "");
    if (lead.includes("\t") && text !== "") throw new YamlError(n, "Indent with spaces, not tabs.");
    return { n, indent: lead.length, text };
  });
}

/** Strips a trailing comment from a plain value: `#` counts only after whitespace. */
const uncomment = (text: string) => text.replace(/(^|[ \t])#.*$/, "").replace(/[ \t]+$/, "");

function unescape(body: string, n: number): string {
  const simple: Record<string, string> = { "0": "\0", a: "\x07", b: "\b", t: "\t", "\t": "\t", n: "\n", v: "\v", f: "\f", r: "\r", e: "\x1b", " ": " ", '"': '"', "/": "/", "\\": "\\", N: "\u0085", _: " ", L: " ", P: " " };
  let out = "";
  for (let i = 0; i < body.length; i++) {
    const c = body[i]!;
    if (c !== "\\") {
      out += c;
      continue;
    }
    const next = body[++i];
    if (next === undefined) throw new YamlError(n, "A backslash ends the quoted text. Write \\\\ for a backslash.");
    if (next in simple) {
      out += simple[next];
      continue;
    }
    const width = next === "x" ? 2 : next === "u" ? 4 : next === "U" ? 8 : 0;
    const hex = body.slice(i + 1, i + 1 + width);
    if (width === 0 || !new RegExp(`^[0-9a-fA-F]{${width}}$`).test(hex)) throw new YamlError(n, `\\${next} is not an escape YAML knows. Write \\\\ for a backslash.`);
    const code = Number.parseInt(hex, 16);
    if (code > 0x10ffff) throw new YamlError(n, `\\${next}${hex} is not a character.`);
    out += String.fromCodePoint(code);
    i += width;
  }
  return out;
}

/** Joins the lines of a quoted or plain scalar the way YAML folds them: a break is a space, a blank line a newline. */
function fold(parts: string[]): string {
  let out = "";
  let pendingBreaks = 0;
  for (const [i, part] of parts.entries()) {
    if (i === 0) {
      out = part;
      continue;
    }
    if (part === "") {
      pendingBreaks++;
      continue;
    }
    out += pendingBreaks > 0 ? "\n".repeat(pendingBreaks) : " ";
    pendingBreaks = 0;
    out += part;
  }
  return out + "\n".repeat(pendingBreaks);
}

class Parser {
  private readonly all: Line[];
  private i = 0;

  constructor(source: string) {
    this.all = lines(source);
  }

  parse(): Mapping {
    this.skipBlank();
    if (this.i >= this.all.length) return {};
    const first = this.all[this.i]!;
    if (first.indent !== 0) throw new YamlError(first.n, "The first field starts at the left edge.");
    if (first.text.startsWith("- ")) throw new YamlError(first.n, "Front matter is a set of fields such as name: and description:, not a list.");
    const map = this.mapping(0, 1);
    this.skipBlank();
    const rest = this.all[this.i];
    if (rest) throw new YamlError(rest.n, "This line is indented differently from the fields above it.");
    return map;
  }

  private skipBlank() {
    while (this.i < this.all.length && blank(this.all[this.i]!)) this.i++;
  }

  private peek(): Line | undefined {
    let j = this.i;
    while (j < this.all.length && blank(this.all[j]!)) j++;
    return this.all[j];
  }

  private mapping(indent: number, depth: number): Mapping {
    if (depth > MAX_DEPTH) throw new YamlError(this.all[this.i]?.n ?? 0, `Front matter nests at most ${MAX_DEPTH} levels deep.`);
    const map: Mapping = Object.create(null);
    for (;;) {
      this.skipBlank();
      const line = this.all[this.i];
      if (!line || line.indent < indent) break;
      if (line.indent > indent) throw new YamlError(line.n, "This line is indented more than the field before it, so it belongs to nothing.");
      this.refuseUnsupported(line, line.text);
      if (line.text === "---" || line.text === "...") throw new YamlError(line.n, "Front matter holds one document. Remove this line.");
      const key = KEY.exec(line.text);
      if (!key) {
        if (line.text.startsWith("- ")) throw new YamlError(line.n, "A list item needs a field above it, such as allowed-tools:.");
        throw new YamlError(line.n, `"${line.text.slice(0, 40)}" is not a field. Write it as name: value.`);
      }
      const name = key[1]!.replace(/^(["'])(.*)\1$/, "$2");
      if (name in map) throw new YamlError(line.n, `${name} appears twice.`);
      if (name === "__proto__" || name === "constructor" || name === "prototype") throw new YamlError(line.n, `${name} cannot be a field name.`);
      const rest = line.text.slice(key[0].length).replace(/^[ \t]+/, "");
      this.i++;
      map[name] = this.value(rest, line, indent, depth, name);
    }
    return { ...map };
  }

  private value(rest: string, line: Line, indent: number, depth: number, name: string): Value {
    if (rest === "" || rest.startsWith("#")) {
      const next = this.peek();
      if (!next) return null;
      if (next.indent > indent) {
        this.skipBlank();
        if (next.text === "-" || next.text.startsWith("- ")) return this.sequence(next.indent, depth + 1);
        return this.mapping(next.indent, depth + 1);
      }
      if (next.indent === indent && (next.text === "-" || next.text.startsWith("- "))) {
        this.skipBlank();
        return this.sequence(indent, depth + 1);
      }
      return null;
    }
    this.refuseUnsupported(line, rest);
    if (rest === "-" || rest.startsWith("- ")) throw new YamlError(line.n, `Start the list for ${name} on the next line, one item per line after a dash.`);
    if (rest[0] === "|" || rest[0] === ">") return this.block(rest, line, indent);
    if (rest[0] === '"' || rest[0] === "'") return this.quoted(rest, line, indent);
    if (rest[0] === "[") return this.flowSequence(rest, line, indent);
    if (rest[0] === "{") return this.flowMapping(rest, line, indent, name);
    return this.plain(rest, line, indent, name);
  }

  private refuseUnsupported(line: Line, text: string) {
    for (const [pattern, message] of UNSUPPORTED) if (pattern.test(text)) throw new YamlError(line.n, message);
    if (RESERVED_START.test(text)) throw new YamlError(line.n, "A value cannot start with @ or a backtick. Put it in quotes.");
  }

  private sequence(indent: number, depth: number): Value[] {
    if (depth > MAX_DEPTH) throw new YamlError(this.all[this.i]?.n ?? 0, `Front matter nests at most ${MAX_DEPTH} levels deep.`);
    const list: Value[] = [];
    for (;;) {
      this.skipBlank();
      const line = this.all[this.i];
      if (!line || line.indent < indent) break;
      if (line.indent > indent) throw new YamlError(line.n, "This line is indented more than the list item before it.");
      if (line.text !== "-" && !line.text.startsWith("- ")) break;
      const rest = line.text.slice(1).replace(/^[ \t]+/, "");
      this.i++;
      if (rest === "" || rest.startsWith("#")) throw new YamlError(line.n, "A list item is empty. Remove the dash or write a value after it.");
      this.refuseUnsupported(line, rest);
      if (KEY.test(rest)) throw new YamlError(line.n, "A list in front matter holds plain values, not fields.");
      if (rest.startsWith("- ")) throw new YamlError(line.n, "Lists inside lists are not read.");
      if (rest[0] === "|" || rest[0] === ">") throw new YamlError(line.n, "A list item cannot be a block of text. Put the text in quotes.");
      if (rest[0] === "[" || rest[0] === "{") throw new YamlError(line.n, "A list item holds one plain value.");
      list.push(rest[0] === '"' || rest[0] === "'" ? this.quoted(rest, line, line.indent) : this.plain(rest, line, line.indent, "list item"));
    }
    return list;
  }

  /** Continuation lines of a scalar: everything indented past `indent`, blank lines included, up to the next field. */
  private continuation(indent: number): Line[] {
    const out: Line[] = [];
    let j = this.i;
    while (j < this.all.length) {
      const line = this.all[j]!;
      if (line.text === "") {
        out.push(line);
        j++;
        continue;
      }
      if (line.indent <= indent) break;
      out.push(line);
      j++;
    }
    while (out.length > 0 && out.at(-1)!.text === "") out.pop();
    this.i += out.length;
    return out;
  }

  private plain(rest: string, line: Line, indent: number, name: string): string {
    const first = uncomment(rest);
    if (/:[ \t]/.test(first) || first.endsWith(":")) throw new YamlError(line.n, `${name} contains ": ", which YAML reads as a new field. Put the whole value in quotes.`);
    const parts = [first];
    for (const next of this.continuation(indent)) {
      if (next.text.startsWith("#")) throw new YamlError(next.n, `A comment inside ${name} ends it early. Put the value in quotes or remove the comment.`);
      const text = uncomment(next.text);
      if (/:[ \t]/.test(text) || text.endsWith(":")) throw new YamlError(next.n, `A line inside ${name} looks like a new field. Put the value in quotes, or use | for text on several lines.`);
      parts.push(text);
    }
    return fold(parts);
  }

  private quoted(rest: string, line: Line, indent: number): string {
    const quote = rest[0]!;
    const segments: { text: string; n: number }[] = [{ text: rest.slice(1), n: line.n }];
    const close = (text: string): number => {
      for (let k = 0; k < text.length; k++) {
        if (quote === '"' && text[k] === "\\") {
          k++;
          continue;
        }
        if (text[k] !== quote) continue;
        if (quote === "'" && text[k + 1] === "'") {
          k++;
          continue;
        }
        return k;
      }
      return -1;
    };
    let end = close(segments[0]!.text);
    while (end < 0) {
      const next = this.all[this.i];
      if (!next || (next.text !== "" && next.indent <= indent)) throw new YamlError(line.n, `The quoted value has no closing ${quote}.`);
      this.i++;
      segments.push({ text: next.text, n: next.n });
      end = close(next.text);
    }
    const last = segments.at(-1)!;
    const after = last.text.slice(end + 1).trim();
    if (after !== "" && !after.startsWith("#")) throw new YamlError(last.n, `Nothing can follow the closing ${quote} except a comment.`);
    last.text = last.text.slice(0, end);
    const parts = segments.map((s, k) => ({ n: s.n, text: k === 0 ? s.text.replace(/[ \t]+$/, "") : k === segments.length - 1 ? s.text.replace(/^[ \t]+/, "") : s.text.trim() }));
    if (parts.length === 1) parts[0]!.text = segments[0]!.text;
    if (quote === "'") return fold(parts.map((p) => p.text.replaceAll("''", "'")));
    // A backslash at the end of a line joins it to the next without a space.
    let joined = "";
    for (const [k, part] of parts.entries()) {
      if (k === 0) joined = part.text;
      else if (/(^|[^\\])(\\\\)*\\$/.test(joined)) joined = joined.slice(0, -1) + part.text;
      else joined += part.text === "" ? "\n" : (joined.endsWith("\n") ? "" : " ") + part.text;
    }
    return unescape(joined, line.n);
  }

  private block(rest: string, line: Line, indent: number): string {
    const header = /^([|>])([1-9])?([+-])?([1-9])?[ \t]*(#.*)?$/.exec(rest);
    if (!header || (header[2] && header[4])) throw new YamlError(line.n, `"${rest}" is not a block header. Write | or > alone, optionally with - or +.`);
    const literal = header[1] === "|";
    const explicit = header[2] ?? header[4];
    const chomp = header[3] ?? "";
    const body: Line[] = [];
    let j = this.i;
    let contentIndent = explicit ? indent + Number(explicit) : -1;
    while (j < this.all.length) {
      const next = this.all[j]!;
      if (next.text === "") {
        body.push(next);
        j++;
        continue;
      }
      if (contentIndent < 0) {
        if (next.indent <= indent) break;
        contentIndent = next.indent;
      }
      if (next.indent < contentIndent) {
        if (next.indent > indent) throw new YamlError(next.n, "This line is indented less than the first line of the block.");
        break;
      }
      body.push(next);
      j++;
    }
    let trailing = 0;
    while (body.length > 0 && body.at(-1)!.text === "") {
      body.pop();
      trailing++;
    }
    this.i += body.length;
    // Folding and chomping as js-yaml does them, which follows the YAML 1.2 rules for | and >.
    let text = "";
    let read = false;
    let empty = 0;
    let moreIndented = false;
    for (const l of body) {
      if (l.text === "") {
        empty++;
        continue;
      }
      const part = " ".repeat(l.indent - contentIndent) + l.text;
      if (literal) text += "\n".repeat(read ? 1 + empty : empty);
      else if (part.startsWith(" ")) {
        moreIndented = true;
        text += "\n".repeat(read ? 1 + empty : empty);
      } else if (moreIndented) {
        moreIndented = false;
        text += "\n".repeat(empty + 1);
      } else if (empty === 0) text += read ? " " : "";
      else text += "\n".repeat(empty);
      text += part;
      read = true;
      empty = 0;
    }
    empty += trailing;
    if (chomp === "+") return text + "\n".repeat(read ? 1 + empty : empty);
    if (chomp === "-" || !read) return text;
    return `${text}\n`;
  }

  /** Collects a flow collection that may run over several lines, up to its closing bracket. */
  private flow(rest: string, line: Line, indent: number, open: string, closeChar: string): string {
    let text = rest;
    for (;;) {
      let inQuote: string | null = null;
      let level = 0;
      let end = -1;
      for (let k = 0; k < text.length; k++) {
        const c = text[k]!;
        if (inQuote) {
          if (inQuote === '"' && c === "\\") k++;
          else if (c === inQuote) {
            if (inQuote === "'" && text[k + 1] === "'") k++;
            else inQuote = null;
          }
          continue;
        }
        if (c === '"' || c === "'") inQuote = c;
        else if (c === "#" && (k === 0 || /\s/.test(text[k - 1]!))) {
          text = text.slice(0, k);
          break;
        } else if (c === open) level++;
        else if (c === closeChar && --level === 0) {
          end = k;
          break;
        }
      }
      if (end >= 0) {
        const after = text.slice(end + 1).trim();
        if (after !== "" && !after.startsWith("#")) throw new YamlError(line.n, `Nothing can follow the closing ${closeChar} except a comment.`);
        return text.slice(1, end);
      }
      const next = this.all[this.i];
      if (!next || (next.text !== "" && next.indent <= indent && !next.text.startsWith(closeChar))) throw new YamlError(line.n, `The ${open === "{" ? "mapping" : "list"} has no closing ${closeChar}.`);
      this.i++;
      text += ` ${next.text}`;
    }
  }

  private items(inner: string, line: Line, kind: "list" | "mapping"): string[] {
    const items: string[] = [];
    let current = "";
    let inQuote: string | null = null;
    for (let k = 0; k < inner.length; k++) {
      const c = inner[k]!;
      if (inQuote) {
        current += c;
        if (inQuote === '"' && c === "\\") current += inner[++k] ?? "";
        else if (c === inQuote) {
          if (inQuote === "'" && inner[k + 1] === "'") current += inner[++k];
          else inQuote = null;
        }
        continue;
      }
      if (c === '"' || c === "'") inQuote = c;
      if (c === "[" || c === "{" || c === "]" || c === "}") throw new YamlError(line.n, kind === "list" ? "Lists inside lists are not read." : "Lists and mappings inside a mapping are not read.");
      if (c === ",") {
        items.push(current.trim());
        current = "";
        continue;
      }
      current += c;
    }
    if (current.trim() !== "" || items.length > 0) items.push(current.trim());
    if (items.length > 0 && items.at(-1) === "") items.pop();
    if (items.some((item) => item === "")) throw new YamlError(line.n, `The ${kind} has an empty ${kind === "list" ? "item" : "entry"} between two commas.`);
    return items;
  }

  private scalar(item: string, line: Line): string {
    this.refuseUnsupported(line, item);
    if (item[0] === '"' || item[0] === "'") {
      const quote = item[0];
      if (item.length < 2 || item.at(-1) !== quote) throw new YamlError(line.n, `A quoted list item has no closing ${quote}.`);
      const body = item.slice(1, -1);
      return quote === "'" ? body.replaceAll("''", "'") : unescape(body, line.n);
    }
    return item;
  }

  private flowSequence(rest: string, line: Line, indent: number): string[] {
    return this.items(this.flow(rest, line, indent, "[", "]"), line, "list").map((item) => this.scalar(item, line));
  }

  private flowMapping(rest: string, line: Line, indent: number, name: string): Mapping {
    const map: Mapping = {};
    for (const item of this.items(this.flow(rest, line, indent, "{", "}"), line, "mapping")) {
      const pair = /^("[^"]*"|'[^']*'|[^:]+?)[ \t]*:(?:[ \t]+(.*))?$/.exec(item);
      if (!pair) throw new YamlError(line.n, `Each entry of ${name} is written key: value.`);
      const key = this.scalar(pair[1]!, line);
      if (key in map) throw new YamlError(line.n, `${key} appears twice in ${name}.`);
      map[key] = pair[2] === undefined ? null : this.scalar(pair[2], line);
    }
    return map;
  }
}

export const MAX_FRONT_MATTER = 16 * 1024;

export interface FrontMatter {
  fields: Mapping;
  /** The Markdown after the closing `---`. */
  body: string;
  /** Lines the front matter took, closing marker included, so problems in the body can name the right line. */
  lines: number;
}

/**
 * Splits SKILL.md into its front matter and body. Null when the file does not open with `---`; a YamlError when the
 * front matter is there but cannot be read.
 */
export function frontMatter(text: string): FrontMatter | null {
  const source = text.replace(/^﻿/, "").replace(/\r\n?/g, "\n");
  if (!/^---[ \t]*\n/.test(source)) return null;
  const close = /\n---[ \t]*(\n|$)/.exec(source.slice(3));
  if (!close) throw new YamlError(1, "The front matter has no closing --- line.");
  const inner = source.slice(source.indexOf("\n") + 1, 3 + close.index + 1);
  if (inner.length > MAX_FRONT_MATTER) throw new YamlError(1, `Front matter is at most ${MAX_FRONT_MATTER / 1024} KB.`);
  const fields = new Parser(inner.endsWith("\n") ? inner.slice(0, -1) : inner).parse();
  const end = 3 + close.index + close[0].length;
  return { fields, body: source.slice(end), lines: source.slice(0, end).split("\n").length - (close[1] ? 1 : 0) };
}
