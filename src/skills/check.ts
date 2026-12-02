import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, openSync, readdirSync, readFileSync } from "node:fs";
import { join, posix, relative, sep } from "node:path";
import { z } from "zod";
import { hashJson } from "@shippedcalls/sdk";
import { MANIFEST, parseManifest, RUNTIME_TOOLS, skillNameProblem, type Manifest } from "./manifest.ts";
import type { Rule } from "./rules.ts";
import { TEMPLATE_DESCRIPTION } from "./template.ts";
import { frontMatter, YamlError, type Value } from "./yaml.ts";

export { MANIFEST, type Manifest } from "./manifest.ts";
export { RULES, type Rule } from "./rules.ts";

export const MAX_FILE = 256 * 1024;
export const MAX_TOTAL = 2 * 1024 * 1024;
export const MAX_FILES = 200;
export const MAX_BODY_LINES = 500;
export const MAX_BODY_TOKENS = 5000;
/** The longest path a desk takes in an uploaded bundle. */
export const MAX_PATH = 512;

// Instructions only: anything a runtime could execute is refused, whatever its name says.
const TEXT = new Set([".md", ".txt", ".json", ".yaml", ".yml", ".csv", ".tsv"]);
const CODE = new Set([".sh", ".bash", ".zsh", ".py", ".js", ".mjs", ".cjs", ".ts", ".rb", ".pl", ".php", ".go", ".rs", ".exe", ".so", ".dylib", ".dll", ".bin", ".wasm", ".jar", ".bat", ".ps1", ".cmd"]);
const MAGIC: [string, number[]][] = [
  ["an ELF binary", [0x7f, 0x45, 0x4c, 0x46]],
  ["a Mach-O binary", [0xcf, 0xfa, 0xed, 0xfe]],
  ["a Mach-O binary", [0xce, 0xfa, 0xed, 0xfe]],
  ["a Mach-O universal binary", [0xca, 0xfe, 0xba, 0xbe]],
  ["a Windows executable", [0x4d, 0x5a]],
  ["a WebAssembly module", [0x00, 0x61, 0x73, 0x6d]],
  ["a script", [0x23, 0x21]],
  ["a zip archive", [0x50, 0x4b, 0x03, 0x04]],
];

const XML_TAG = /<\/?[A-Za-z][A-Za-z0-9:_-]*(\s[^<>]*)?\/?>/;
const SPEC_FIELDS = new Set(["name", "description", "license", "compatibility", "metadata", "allowed-tools"]);
const MAX_METADATA = 50;

export interface Entry {
  path: string;
  kind: "file" | "dir" | "symlink" | "other";
  executable: boolean;
  bytes: Buffer | null;
  /** Why the entry could not be read, for a sealed file that does not open. */
  problem?: string;
}

export const SEALED = ".sealed";
// Room for the sealed header, the label, the nonce and the tag around a file at the size limit.
const SEAL_ROOM = 1024;

export interface Problem {
  path: string;
  message: string;
  /** The check that found it, as listed in `RULES`. The checker always sets it. */
  rule?: Rule;
  /** The line it is on, counting from 1, where the checker knows it. */
  line?: number;
}

/** The SKILL.md front matter, as the Agent Skills specification defines it. */
export interface SkillMeta {
  name: string;
  description: string;
  license: string | null;
  compatibility: string | null;
  metadata: Record<string, string>;
  /** Tools the skill expects, as written. Shipped Agents gives every skill the same built-in tools. */
  allowedTools: string[];
}

export interface Checked {
  ok: boolean;
  problems: Problem[];
  warnings: Problem[];
  manifest: Manifest | null;
  name: string | null;
  description: string | null;
  skill: SkillMeta | null;
  /** SKILL.md after its front matter. */
  body: string | null;
  /** keccak256 over every file's path and sha256, in path order: the value a seat's public record shows. */
  hash: `0x${string}` | null;
  files: { path: string; sha256: string; size: number }[];
}

export interface CheckOptions {
  /** The folder the skill was read from, when it was. The specification asks for it to match the skill's name. */
  folder?: string;
}

/**
 * Reads a directory without following links, so a symlink is reported as one instead of being read through. With
 * `open` the tree is sealed: every file is `<path>.sealed`, read as `path` with the bytes `open` returns; a file that
 * is not sealed, or does not open, comes back with a problem and no bytes.
 */
export function readDir(root: string, open?: (path: string, sealed: Buffer) => Buffer): Entry[] {
  const out: Entry[] = [];
  let files = 0;
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
      const full = join(dir, entry.name);
      // Only the platform's separator becomes a slash: on POSIX a backslash is part of a name and is refused as one.
      const path = relative(root, full).split(sep).join("/");
      if (entry.isSymbolicLink()) out.push({ path, kind: "symlink", executable: false, bytes: null });
      else if (entry.isDirectory()) {
        out.push({ path, kind: "dir", executable: false, bytes: null });
        walk(full);
      } else if (entry.isFile()) out.push(fileAt(path, full, open));
      else out.push({ path, kind: "other", executable: false, bytes: null });
      if (!entry.isDirectory()) files++;
      if (files > MAX_FILES) return;
    }
  };
  walk(root);
  return out;
}

/**
 * A file's entry, read through one descriptor opened without following a link: what is read is the file that was
 * opened, even if its name is swapped for a link meanwhile. Only the file's own name is guarded: a folder above it
 * swapped for a link is followed, which takes someone who can write the skill's folder.
 */
function fileAt(path: string, full: string, open?: (path: string, sealed: Buffer) => Buffer): Entry {
  let fd: number;
  try {
    fd = openSync(full, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ELOOP") return { path, kind: "symlink", executable: false, bytes: null };
    throw error;
  }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) return { path, kind: "other", executable: false, bytes: null };
    const executable = (stat.mode & 0o111) !== 0;
    if (open) return unsealed(path, fd, stat.size, executable, open);
    return { path, kind: "file", executable, bytes: stat.size > MAX_FILE ? Buffer.alloc(MAX_FILE + 1) : readFileSync(fd) };
  } finally {
    closeSync(fd);
  }
}

function unsealed(path: string, fd: number, size: number, executable: boolean, open: (path: string, sealed: Buffer) => Buffer): Entry {
  if (!path.endsWith(SEALED)) return { path, kind: "file", executable, bytes: null, problem: "This file was not written by the desk, so the skill does not load." };
  const plain = path.slice(0, -SEALED.length);
  if (size > MAX_FILE + SEAL_ROOM) return { path: plain, kind: "file", executable, bytes: Buffer.alloc(MAX_FILE + 1) };
  try {
    return { path: plain, kind: "file", executable, bytes: open(plain, readFileSync(fd)) };
  } catch {
    return { path: plain, kind: "file", executable, bytes: null, problem: "This file was changed outside the desk, so the skill does not load." };
  }
}

export const bundleSchema = z.object({ files: z.array(z.object({ path: z.string().max(MAX_PATH), content: z.string().max(Math.ceil((MAX_TOTAL * 4) / 3) + 4) })).max(MAX_FILES + 1) });
export type Bundle = z.infer<typeof bundleSchema>;

/** An uploaded bundle: `{ files: [{ path, content }] }`, content base64. Directories are implied by paths. */
export function fromBundle(bundle: unknown): Entry[] {
  const parsed = bundleSchema.parse(bundle);
  return parsed.files.map((file) => ({ path: file.path, kind: "file", executable: false, bytes: Buffer.from(file.content, "base64") }));
}

/** The upload bundle for a checked set of entries, files in path order so the same folder always packs the same. */
export function toBundle(entries: Entry[]): Bundle {
  const files = entries.filter((e) => e.kind === "file" && e.bytes).sort((a, b) => (a.path < b.path ? -1 : 1));
  return { files: files.map((e) => ({ path: e.path, content: e.bytes!.toString("base64") })) };
}

function refusedType(path: string, ext: string): string {
  if (CODE.has(ext)) return `Shipped Agents runs no code from skills, so ${ext} files cannot be uploaded. Describe the steps in SKILL.md, and call your service through a host the manifest declares.`;
  if (!ext) return `Files without an extension cannot be uploaded. Allowed: ${[...TEXT].join(", ")}.`;
  return `${ext} files cannot be uploaded. Allowed: ${[...TEXT].join(", ")}.`;
}

const text = (value: Value | undefined): string | null => (typeof value === "string" ? value : null);

/** A finding on `path`, with its rule, and its line when there is one. */
const finding = (path: string, rule: Rule, message: string, line?: number | null): Problem => ({ path, message, rule, ...(line ? { line } : {}) });

function readMeta(fields: Record<string, Value>, problems: Problem[], warnings: Problem[], lineOf: (field: string) => number | null): SkillMeta | null {
  const at = "SKILL.md";
  const problem = (rule: Rule, message: string, field?: string) => problems.push(finding(at, rule, message, field ? lineOf(field) : null));
  const warn = (rule: Rule, message: string, field?: string) => warnings.push(finding(at, rule, message, field ? lineOf(field) : null));
  const name = text(fields.name)?.trim() ?? null;
  const description = text(fields.description)?.trim() ?? null;
  if (!name || !description) {
    const missing = [!name && "name", !description && "description"].filter(Boolean).join(" and ");
    problem("front-matter-required", `SKILL.md starts with front matter that gives a name and a description. ${missing} ${name || description ? "is" : "are"} missing or empty.`);
  }
  if (name) {
    const bad = skillNameProblem(name);
    if (bad) problem("front-matter-name", bad, "name");
    if (XML_TAG.test(name)) problem("front-matter-name-markup", "The name cannot contain tags such as <b>.", "name");
  }
  if (description) {
    if (description.length > 1024) problem("front-matter-description-length", `The description is at most 1024 characters. This one is ${description.length}.`, "description");
    if (XML_TAG.test(description)) problem("front-matter-description-markup", "The description cannot contain tags such as <b> or </skill>. Describe the skill in plain words.", "description");
    if (description === TEMPLATE_DESCRIPTION) warn("template-unedited", "The description is still the template's. Say what this skill does and when an agent should use it: agents pick skills by this line.", "description");
  }

  const optional = (field: string, max: number): string | null => {
    const value = fields[field];
    if (value === undefined || value === null) return null;
    if (typeof value !== "string") {
      problem("front-matter-field-type", `${field} is one line of text.`, field);
      return null;
    }
    if (value.trim().length === 0 || value.length > max) problem("front-matter-field-length", `${field} is 1 to ${max} characters.`, field);
    return value.trim();
  };
  const license = optional("license", 500);
  const compatibility = optional("compatibility", 500);

  const metadata: Record<string, string> = {};
  const rawMeta = fields.metadata;
  if (rawMeta !== undefined && rawMeta !== null) {
    if (typeof rawMeta !== "object" || Array.isArray(rawMeta)) problem("front-matter-metadata-shape", "metadata is a set of key: value lines, indented under metadata:.", "metadata");
    else {
      const entries = Object.entries(rawMeta);
      if (entries.length > MAX_METADATA) problem("front-matter-metadata-count", `metadata has at most ${MAX_METADATA} entries.`, "metadata");
      for (const [key, value] of entries) {
        if (typeof value !== "string") problem("front-matter-metadata-type", `metadata ${key} is text. Put it in quotes if it looks like a list or a number.`, "metadata");
        else if (key.length > 64 || value.length > 1024) problem("front-matter-metadata-size", `metadata ${key}: keys are at most 64 characters and values at most 1024.`, "metadata");
        else metadata[key] = value;
      }
    }
  }

  let allowedTools: string[] = [];
  const rawTools = fields["allowed-tools"];
  if (typeof rawTools === "string") allowedTools = rawTools.split(/\s+/).filter(Boolean);
  else if (Array.isArray(rawTools) && rawTools.every((t) => typeof t === "string")) allowedTools = rawTools as string[];
  else if (rawTools !== undefined && rawTools !== null) problem("front-matter-allowed-tools", "allowed-tools is a list of tool names separated by spaces.", "allowed-tools");
  const unknown = allowedTools.filter((tool) => !(RUNTIME_TOOLS as readonly string[]).includes(tool.replace(/\(.*\)$/, "")));
  if (unknown.length > 0) warn("front-matter-allowed-tools-unknown", `allowed-tools names ${unknown.join(", ")}, which Shipped Agents does not have. Agents here use only the built-in tools, so this has no effect.`, "allowed-tools");

  for (const field of Object.keys(fields)) {
    if (!SPEC_FIELDS.has(field)) warn("front-matter-ignored", `Shipped Agents ignores the front matter field ${field}.`, field);
  }
  if (!name || !description) return null;
  return { name, description, license, compatibility, metadata, allowedTools };
}

/**
 * The line, counting from 1, of any character offset in a text. The line starts are found once, so a text with a
 * finding on every line costs one pass and a binary search per finding.
 */
export function lineIndex(text: string): (offset: number) => number {
  let starts: number[] | null = null;
  return (offset) => {
    if (!starts) {
      starts = [0];
      for (let i = text.indexOf("\n"); i !== -1; i = text.indexOf("\n", i + 1)) starts.push(i + 1);
    }
    let lo = 0;
    let hi = starts.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (starts[mid]! <= offset) lo = mid;
      else hi = mid - 1;
    }
    return lo + 1;
  };
}

/** Relative links in Markdown: `[text](path)`, with where each starts. Links with a scheme, anchors and absolute paths are left alone. */
function links(markdown: string): { target: string; at: number }[] {
  const out: { target: string; at: number }[] = [];
  for (const match of markdown.matchAll(/\[[^\]\n]*\]\(\s*<?([^)\s>]+)>?(?:\s+"[^"]*")?\s*\)/g)) {
    const target = match[1]!;
    if (/^[a-z][a-z0-9+.-]*:/i.test(target) || target.startsWith("#") || target.startsWith("/")) continue;
    out.push({ target: target.replace(/[#?].*$/, ""), at: match.index });
  }
  return out;
}

/**
 * The line a JSON.parse error points at, read only from the position engines append to the end of their message. The
 * message may quote the file, so nothing earlier in it is trusted.
 */
export function jsonLine(text: string, error: Error): number | null {
  const tail = / at position (\d+)(?: \(line (\d+) column \d+\))?$/.exec(error.message);
  if (!tail) return null;
  return tail[2] ? Number(tail[2]) : lineIndex(text)(Number(tail[1]));
}

/**
 * The line of each top-level key of a JSON object, at its first occurrence, read in one pass over the text: keys of
 * nested objects and quotes inside strings are never mistaken for one.
 */
export function topKeys(json: string): Map<string, number> {
  const out = new Map<string, number>();
  let depth = 0;
  let line = 1;
  for (let i = 0; i < json.length; i++) {
    const c = json[i]!;
    if (c === "\n") line++;
    else if (c === "{" || c === "[") depth++;
    else if (c === "}" || c === "]") depth--;
    else if (c === '"') {
      const start = i;
      let end = i + 1;
      while (end < json.length && json[end] !== '"') end += json[end] === "\\" ? 2 : 1;
      let next = end + 1;
      while (next < json.length && /\s/.test(json[next]!)) next++;
      if (depth === 1 && json[next] === ":") {
        const key = JSON.parse(json.slice(start, end + 1)) as string;
        if (!out.has(key)) out.set(key, line);
      }
      for (let j = start; j < end; j++) if (json[j] === "\n") line++;
      i = end;
    }
  }
  return out;
}

/** A link's path as written with its percent-escapes decoded, or null when they do not decode. */
function decoded(target: string): string | null {
  try {
    return decodeURI(target);
  } catch {
    return null;
  }
}

const tokens = (body: string) => Math.ceil(body.length / 4);

/**
 * `shipped.json` may carry line and block comments, which `skills init` writes to explain each field. They are
 * blanked outside strings before the JSON is parsed, so line and column numbers in errors stay right.
 */
export function stripComments(text: string): string {
  let out = "";
  let i = 0;
  while (i < text.length) {
    const c = text[i]!;
    if (c === '"') {
      const start = i++;
      while (i < text.length && text[i] !== '"') i += text[i] === "\\" ? 2 : 1;
      out += text.slice(start, ++i);
    } else if (c === "/" && text[i + 1] === "/") {
      while (i < text.length && text[i] !== "\n") {
        out += " ";
        i++;
      }
    } else if (c === "/" && text[i + 1] === "*") {
      const end = text.indexOf("*/", i + 2);
      const stop = end < 0 ? text.length : end + 2;
      out += text.slice(i, stop).replace(/[^\n]/g, " ");
      i = stop;
    } else {
      out += c;
      i++;
    }
  }
  return out;
}

export function checkSkill(entries: Entry[], options: CheckOptions = {}): Checked {
  const problems: Problem[] = [];
  const warnings: Problem[] = [];
  const files: Checked["files"] = [];
  const seen = new Set<string>();
  const texts = new Map<string, string>();
  let total = 0;

  const problem = (path: string, rule: Rule, message: string, line?: number | null) => problems.push(finding(path, rule, message, line));
  const warn = (path: string, rule: Rule, message: string, line?: number | null) => warnings.push(finding(path, rule, message, line));

  if (entries.filter((entry) => entry.kind !== "dir").length > MAX_FILES) problem(".", "skill-file-count", `A skill has at most ${MAX_FILES} files.`);

  for (const entry of entries) {
    const path = posix.normalize(entry.path);
    if (entry.path.includes("\\") || entry.path.includes("\0") || path.startsWith("/") || path === ".." || path.startsWith("../") || path.endsWith("/") || path !== entry.path) {
      problem(entry.path, "path-not-normal", "The path leaves the skill's folder or is not in normal form.");
      continue;
    }
    if (path.length > MAX_PATH) {
      problem(path, "path-too-long", `The path is ${path.length} characters, and a desk takes at most ${MAX_PATH}. Use shorter folder and file names.`);
      continue;
    }
    if (path.split("/").some((part) => part.startsWith("."))) {
      problem(path, "path-hidden", "Hidden files and folders are not allowed. Remove files whose names start with a dot.");
      continue;
    }
    if (seen.has(path.toLowerCase())) {
      problem(path, "path-duplicate", "Two files have this path. Paths are compared without regard to capitals.");
      continue;
    }
    seen.add(path.toLowerCase());
    if (entry.problem) {
      problem(path, "file-sealed", entry.problem);
      continue;
    }
    if (entry.kind === "dir") continue;
    if (entry.kind === "symlink") {
      problem(path, "file-symlink", "Symbolic links are not allowed. Copy the file into the skill instead.");
      continue;
    }
    if (entry.kind !== "file" || !entry.bytes) {
      problem(path, "file-not-plain", "Only plain files are allowed.");
      continue;
    }
    const bytes = entry.bytes;
    total += bytes.length;
    if (bytes.length > MAX_FILE) {
      problem(path, "file-too-large", `Files are at most ${MAX_FILE / 1024} KB. Split it into smaller files.`);
      continue;
    }
    if (entry.executable) problem(path, "file-executable", "Executable files are not allowed: skills are instructions only. Clear the file's executable bit.");
    const ext = posix.extname(path).toLowerCase();
    if (!TEXT.has(ext)) problem(path, "file-type", refusedType(path, ext));
    const magic = MAGIC.find(([, sig]) => sig.every((byte, i) => bytes[i] === byte));
    if (magic) problem(path, "file-binary", `This file is ${magic[0]}. Skills hold text only.`);
    const decoded = new TextDecoder("utf-8", { fatal: false }).decode(bytes);
    if (bytes.includes(0) || decoded.includes("�")) problem(path, "file-not-utf8", "Files have to be UTF-8 text. Save it as UTF-8.");
    else texts.set(path, decoded);
    files.push({ path, sha256: createHash("sha256").update(bytes).digest("hex"), size: bytes.length });
  }
  if (total > MAX_TOTAL) problem(".", "skill-too-large", `A skill is at most ${MAX_TOTAL / 1024 / 1024} MB in all.`);

  let skill: SkillMeta | null = null;
  let body: string | null = null;
  // Kept even when the rest of the front matter fails, so a refusal can say which skill it is about.
  let declaredName: string | null = null;
  const skillText = texts.get("SKILL.md");
  if (!skillText) problem("SKILL.md", "skill-md-missing", "Every skill has a SKILL.md at its top level. The name is in capitals.");
  else {
    try {
      const parsed = frontMatter(skillText);
      if (!parsed) problem("SKILL.md", "front-matter-missing", "SKILL.md starts with front matter that gives a name and a description: a --- line, name: and description:, then a closing --- line.");
      else {
        declaredName = text(parsed.fields.name)?.trim() || null;
        // A field's line is the first front matter line that starts with its name and a colon.
        const starts = new Map<string, number>();
        skillText.split("\n", parsed.lines).forEach((l, i) => {
          const field = /^([^\s:#][^:]*):/.exec(l)?.[1];
          if (field !== undefined && !starts.has(field)) starts.set(field, i + 1);
        });
        const fieldLine = (field: string) => starts.get(field) ?? null;
        skill = readMeta(parsed.fields, problems, warnings, fieldLine);
        body = parsed.body.trim();
        if (body === "") problem("SKILL.md", "body-empty", "SKILL.md has no instructions after the front matter. Write what the agent should do.");
        const lineCount = body.split("\n").length;
        if (lineCount > MAX_BODY_LINES) warn("SKILL.md", "body-lines", `SKILL.md is ${lineCount} lines. Keep it under ${MAX_BODY_LINES} and move detail into files it links to; the agent reads those only when it needs them.`);
        else if (tokens(body) > MAX_BODY_TOKENS) warn("SKILL.md", "body-tokens", `SKILL.md is about ${tokens(body)} tokens. Keep it under ${MAX_BODY_TOKENS} and move detail into files it links to.`);
      }
    } catch (error) {
      if (!(error instanceof YamlError)) throw error;
      problem("SKILL.md", "front-matter-yaml", error.message, error.line);
    }
  }
  if (skill && options.folder !== undefined && options.folder !== skill.name) {
    warn(".", "folder-name", `The folder is named ${options.folder}, and the skill is named ${skill.name}. The folder name should match; Shipped Agents installs the skill as ${skill.name}.`);
  }

  let manifest: Manifest | null = null;
  const manifestText = texts.get(MANIFEST);
  let json = "";
  let keys = new Map<string, number>();
  if (!manifestText) problem(MANIFEST, "manifest-missing", `Every skill declares its hosts, spend and payees in ${MANIFEST}. Run skills init to write one.`);
  else {
    let raw: unknown;
    json = stripComments(manifestText);
    try {
      raw = JSON.parse(json);
    } catch (error) {
      problem(MANIFEST, "manifest-json", `The manifest is not valid JSON: ${(error as Error).message}.`, jsonLine(json, error as Error));
    }
    if (raw !== undefined) {
      const parsed = parseManifest(raw);
      keys = topKeys(json);
      for (const f of parsed.found.problems) problem(MANIFEST, f.rule, f.message, f.key ? keys.get(f.key) : null);
      for (const f of parsed.found.warnings) warn(MANIFEST, f.rule, f.message, f.key ? keys.get(f.key) : null);
      manifest = parsed.manifest;
    }
  }
  if (manifest && skill && manifest.name !== skill.name) problem(MANIFEST, "manifest-name-mismatch", `The manifest names ${manifest.name}; SKILL.md names ${skill.name}. Use the same name in both.`, keys.get("name"));

  const paths = new Set(files.map((f) => f.path));
  const dirs = new Set(files.flatMap((f) => f.path.split("/").slice(0, -1).map((_, i, parts) => parts.slice(0, i + 1).join("/"))));
  for (const [path, markdown] of texts) {
    if (!path.endsWith(".md")) continue;
    const lineOf = lineIndex(markdown);
    for (const { target: link, at } of links(markdown)) {
      const target = decoded(link);
      if (target === null) {
        problem(path, "link-escape", `Links to ${link}, whose percent-escapes do not decode. Write the path as it is, or escape it correctly.`, lineOf(at));
        continue;
      }
      const resolved = posix.normalize(posix.join(posix.dirname(path), target));
      if (resolved.startsWith("../") || resolved === "..") warn(path, "link-outside", `Links to ${target}, which is outside the skill. The agent cannot read it.`, lineOf(at));
      else if (!paths.has(resolved) && !dirs.has(resolved)) warn(path, "link-missing", `Links to ${target}, which is not in the skill.`, lineOf(at));
    }
  }

  if (manifest) {
    const declared = new Set(manifest.hosts);
    const secrets = new Set(manifest.secrets);
    for (const [path, content] of texts) {
      if (path === MANIFEST) continue;
      const lineOf = lineIndex(content);
      // Each undeclared host or secret is said once, at its first mention.
      const said = new Set<string>();
      for (const match of content.matchAll(/https?:\/\/([a-z0-9.-]+)/gi)) {
        const host = match[1]!.toLowerCase().replace(/\.+$/, "");
        if (declared.has(host) || said.has(`host ${host}`)) continue;
        said.add(`host ${host}`);
        warn(path, "host-undeclared", `Mentions ${host}, which the manifest does not declare. Calls to it will be refused.`, lineOf(match.index));
      }
      for (const match of content.matchAll(/\{\{\s*secret:([^}\s]*)\s*\}\}/g)) {
        if (secrets.has(match[1]!) || said.has(`secret ${match[1]}`)) continue;
        said.add(`secret ${match[1]}`);
        warn(path, "secret-undeclared", `Uses the secret ${match[1]}, which the manifest does not list under secrets. It will be refused.`, lineOf(match.index));
      }
    }
  }

  files.sort((a, b) => (a.path < b.path ? -1 : 1));
  const ok = problems.length === 0;
  return {
    ok,
    problems,
    warnings: dedupe(warnings),
    manifest,
    name: skill?.name ?? declaredName,
    description: skill?.description ?? null,
    skill,
    body,
    hash: ok ? hashJson(files.map(({ path, sha256 }) => ({ path, sha256 }))) : null,
    files,
  };
}

/** The same finding said twice in one file is kept once, where it is first found. */
function dedupe(list: Problem[]) {
  const kept = new Map<string, Problem>();
  for (const p of list) if (!kept.has(`${p.path}\n${p.message}`)) kept.set(`${p.path}\n${p.message}`, p);
  return [...kept.values()];
}
