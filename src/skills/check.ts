import { createHash } from "node:crypto";
import { lstatSync, readdirSync, readFileSync } from "node:fs";
import { join, posix, relative, sep } from "node:path";
import { z } from "zod";
import { hashJson } from "@shippedcalls/sdk";
import { MANIFEST, parseManifest, RUNTIME_TOOLS, skillNameProblem, type Manifest } from "./manifest.ts";
import { frontMatter, YamlError, type Value } from "./yaml.ts";

export { MANIFEST, type Manifest } from "./manifest.ts";

export const MAX_FILE = 256 * 1024;
export const MAX_TOTAL = 2 * 1024 * 1024;
export const MAX_FILES = 200;
export const MAX_BODY_LINES = 500;
export const MAX_BODY_TOKENS = 5000;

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
    for (const name of readdirSync(dir).sort()) {
      const full = join(dir, name);
      // Only the platform's separator becomes a slash: on POSIX a backslash is part of a name and is refused as one.
      const path = relative(root, full).split(sep).join("/");
      const stat = lstatSync(full);
      if (stat.isSymbolicLink()) out.push({ path, kind: "symlink", executable: false, bytes: null });
      else if (stat.isDirectory()) {
        out.push({ path, kind: "dir", executable: false, bytes: null });
        walk(full);
      } else if (stat.isFile()) {
        const executable = (stat.mode & 0o111) !== 0;
        if (!open) out.push({ path, kind: "file", executable, bytes: stat.size > MAX_FILE ? Buffer.alloc(MAX_FILE + 1) : readFileSync(full) });
        else out.push(unsealed(path, full, stat.size, executable, open));
      } else out.push({ path, kind: "other", executable: false, bytes: null });
      if (!stat.isDirectory()) files++;
      if (files > MAX_FILES) return;
    }
  };
  walk(root);
  return out;
}

function unsealed(path: string, full: string, size: number, executable: boolean, open: (path: string, sealed: Buffer) => Buffer): Entry {
  if (!path.endsWith(SEALED)) return { path, kind: "file", executable, bytes: null, problem: "This file was not written by the desk, so the skill does not load." };
  const plain = path.slice(0, -SEALED.length);
  if (size > MAX_FILE + SEAL_ROOM) return { path: plain, kind: "file", executable, bytes: Buffer.alloc(MAX_FILE + 1) };
  try {
    return { path: plain, kind: "file", executable, bytes: open(plain, readFileSync(full)) };
  } catch {
    return { path: plain, kind: "file", executable, bytes: null, problem: "This file was changed outside the desk, so the skill does not load." };
  }
}

export const bundleSchema = z.object({ files: z.array(z.object({ path: z.string().max(512), content: z.string().max(Math.ceil((MAX_TOTAL * 4) / 3) + 4) })).max(MAX_FILES + 1) });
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

function readMeta(fields: Record<string, Value>, problems: Problem[], warnings: Problem[]): SkillMeta | null {
  const at = "SKILL.md";
  const name = text(fields.name)?.trim() ?? null;
  const description = text(fields.description)?.trim() ?? null;
  if (!name || !description) {
    const missing = [!name && "name", !description && "description"].filter(Boolean).join(" and ");
    problems.push({ path: at, message: `SKILL.md starts with front matter that gives a name and a description. ${missing} ${name || description ? "is" : "are"} missing or empty.` });
  }
  if (name) {
    const problem = skillNameProblem(name);
    if (problem) problems.push({ path: at, message: problem });
    if (XML_TAG.test(name)) problems.push({ path: at, message: "The name cannot contain tags such as <b>." });
  }
  if (description) {
    if (description.length > 1024) problems.push({ path: at, message: `The description is at most 1024 characters. This one is ${description.length}.` });
    if (XML_TAG.test(description)) problems.push({ path: at, message: "The description cannot contain tags such as <b> or </skill>. Describe the skill in plain words." });
  }

  const optional = (field: string, max: number): string | null => {
    const value = fields[field];
    if (value === undefined || value === null) return null;
    if (typeof value !== "string") {
      problems.push({ path: at, message: `${field} is one line of text.` });
      return null;
    }
    if (value.trim().length === 0 || value.length > max) problems.push({ path: at, message: `${field} is 1 to ${max} characters.` });
    return value.trim();
  };
  const license = optional("license", 500);
  const compatibility = optional("compatibility", 500);

  const metadata: Record<string, string> = {};
  const rawMeta = fields.metadata;
  if (rawMeta !== undefined && rawMeta !== null) {
    if (typeof rawMeta !== "object" || Array.isArray(rawMeta)) problems.push({ path: at, message: "metadata is a set of key: value lines, indented under metadata:." });
    else {
      const entries = Object.entries(rawMeta);
      if (entries.length > MAX_METADATA) problems.push({ path: at, message: `metadata has at most ${MAX_METADATA} entries.` });
      for (const [key, value] of entries) {
        if (typeof value !== "string") problems.push({ path: at, message: `metadata ${key} is text. Put it in quotes if it looks like a list or a number.` });
        else if (key.length > 64 || value.length > 1024) problems.push({ path: at, message: `metadata ${key}: keys are at most 64 characters and values at most 1024.` });
        else metadata[key] = value;
      }
    }
  }

  let allowedTools: string[] = [];
  const rawTools = fields["allowed-tools"];
  if (typeof rawTools === "string") allowedTools = rawTools.split(/\s+/).filter(Boolean);
  else if (Array.isArray(rawTools) && rawTools.every((t) => typeof t === "string")) allowedTools = rawTools as string[];
  else if (rawTools !== undefined && rawTools !== null) problems.push({ path: at, message: "allowed-tools is a list of tool names separated by spaces." });
  const unknown = allowedTools.filter((tool) => !(RUNTIME_TOOLS as readonly string[]).includes(tool.replace(/\(.*\)$/, "")));
  if (unknown.length > 0) warnings.push({ path: at, message: `allowed-tools names ${unknown.join(", ")}, which Shipped Agents does not have. Agents here use only the built-in tools, so this has no effect.` });

  for (const field of Object.keys(fields)) {
    if (!SPEC_FIELDS.has(field)) warnings.push({ path: at, message: `Shipped Agents ignores the front matter field ${field}.` });
  }
  if (!name || !description) return null;
  return { name, description, license, compatibility, metadata, allowedTools };
}

/** Relative links in Markdown: `[text](path)`. Links with a scheme, anchors and absolute paths are left alone. */
function links(markdown: string): string[] {
  const out: string[] = [];
  for (const match of markdown.matchAll(/\[[^\]\n]*\]\(\s*<?([^)\s>]+)>?(?:\s+"[^"]*")?\s*\)/g)) {
    const target = match[1]!;
    if (/^[a-z][a-z0-9+.-]*:/i.test(target) || target.startsWith("#") || target.startsWith("/")) continue;
    out.push(target.replace(/[#?].*$/, ""));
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

  if (entries.filter((entry) => entry.kind !== "dir").length > MAX_FILES) problems.push({ path: ".", message: `A skill has at most ${MAX_FILES} files.` });

  for (const entry of entries) {
    const path = posix.normalize(entry.path);
    if (entry.path.includes("\\") || entry.path.includes("\0") || path.startsWith("/") || path === ".." || path.startsWith("../") || path.endsWith("/") || path !== entry.path) {
      problems.push({ path: entry.path, message: "The path leaves the skill's folder or is not in normal form." });
      continue;
    }
    if (path.split("/").some((part) => part.startsWith("."))) {
      problems.push({ path, message: "Hidden files and folders are not allowed. Remove files whose names start with a dot." });
      continue;
    }
    if (seen.has(path.toLowerCase())) {
      problems.push({ path, message: "Two files have this path. Paths are compared without regard to capitals." });
      continue;
    }
    seen.add(path.toLowerCase());
    if (entry.problem) {
      problems.push({ path, message: entry.problem });
      continue;
    }
    if (entry.kind === "dir") continue;
    if (entry.kind === "symlink") {
      problems.push({ path, message: "Symbolic links are not allowed. Copy the file into the skill instead." });
      continue;
    }
    if (entry.kind !== "file" || !entry.bytes) {
      problems.push({ path, message: "Only plain files are allowed." });
      continue;
    }
    const bytes = entry.bytes;
    total += bytes.length;
    if (bytes.length > MAX_FILE) {
      problems.push({ path, message: `Files are at most ${MAX_FILE / 1024} KB. Split it into smaller files.` });
      continue;
    }
    if (entry.executable) problems.push({ path, message: "Executable files are not allowed: skills are instructions only. Clear the file's executable bit." });
    const ext = posix.extname(path).toLowerCase();
    if (!TEXT.has(ext)) problems.push({ path, message: refusedType(path, ext) });
    const magic = MAGIC.find(([, sig]) => sig.every((byte, i) => bytes[i] === byte));
    if (magic) problems.push({ path, message: `This file is ${magic[0]}. Skills hold text only.` });
    const decoded = new TextDecoder("utf-8", { fatal: false }).decode(bytes);
    if (bytes.includes(0) || decoded.includes("�")) problems.push({ path, message: "Files have to be UTF-8 text. Save it as UTF-8." });
    else texts.set(path, decoded);
    files.push({ path, sha256: createHash("sha256").update(bytes).digest("hex"), size: bytes.length });
  }
  if (total > MAX_TOTAL) problems.push({ path: ".", message: `A skill is at most ${MAX_TOTAL / 1024 / 1024} MB in all.` });

  let skill: SkillMeta | null = null;
  let body: string | null = null;
  // Kept even when the rest of the front matter fails, so a refusal can say which skill it is about.
  let declaredName: string | null = null;
  const skillText = texts.get("SKILL.md");
  if (!skillText) problems.push({ path: "SKILL.md", message: "Every skill has a SKILL.md at its top level. The name is in capitals." });
  else {
    try {
      const parsed = frontMatter(skillText);
      if (!parsed) problems.push({ path: "SKILL.md", message: "SKILL.md starts with front matter that gives a name and a description: a --- line, name: and description:, then a closing --- line." });
      else {
        declaredName = text(parsed.fields.name)?.trim() || null;
        skill = readMeta(parsed.fields, problems, warnings);
        body = parsed.body.trim();
        if (body === "") problems.push({ path: "SKILL.md", message: "SKILL.md has no instructions after the front matter. Write what the agent should do." });
        const lineCount = body.split("\n").length;
        if (lineCount > MAX_BODY_LINES) warnings.push({ path: "SKILL.md", message: `SKILL.md is ${lineCount} lines. Keep it under ${MAX_BODY_LINES} and move detail into files it links to; the agent reads those only when it needs them.` });
        else if (tokens(body) > MAX_BODY_TOKENS) warnings.push({ path: "SKILL.md", message: `SKILL.md is about ${tokens(body)} tokens. Keep it under ${MAX_BODY_TOKENS} and move detail into files it links to.` });
      }
    } catch (error) {
      if (!(error instanceof YamlError)) throw error;
      problems.push({ path: "SKILL.md", message: error.message });
    }
  }
  if (skill && options.folder !== undefined && options.folder !== skill.name) {
    warnings.push({ path: ".", message: `The folder is named ${options.folder}, and the skill is named ${skill.name}. The folder name should match; Shipped Agents installs the skill as ${skill.name}.` });
  }

  let manifest: Manifest | null = null;
  const manifestText = texts.get(MANIFEST);
  if (!manifestText) problems.push({ path: MANIFEST, message: `Every skill declares its hosts, spend and payees in ${MANIFEST}. Run skills init to write one.` });
  else {
    let raw: unknown;
    try {
      raw = JSON.parse(stripComments(manifestText));
    } catch (error) {
      problems.push({ path: MANIFEST, message: `The manifest is not valid JSON: ${(error as Error).message}.` });
    }
    if (raw !== undefined) {
      const parsed = parseManifest(raw);
      for (const message of parsed.problems) problems.push({ path: MANIFEST, message });
      for (const message of parsed.warnings) warnings.push({ path: MANIFEST, message });
      manifest = parsed.manifest;
    }
  }
  if (manifest && skill && manifest.name !== skill.name) problems.push({ path: MANIFEST, message: `The manifest names ${manifest.name}; SKILL.md names ${skill.name}. Use the same name in both.` });

  const paths = new Set(files.map((f) => f.path));
  for (const [path, markdown] of texts) {
    if (!path.endsWith(".md")) continue;
    for (const link of links(markdown)) {
      const target = decoded(link);
      if (target === null) {
        problems.push({ path, message: `Links to ${link}, whose percent-escapes do not decode. Write the path as it is, or escape it correctly.` });
        continue;
      }
      const resolved = posix.normalize(posix.join(posix.dirname(path), target));
      if (resolved.startsWith("../") || resolved === "..") warnings.push({ path, message: `Links to ${target}, which is outside the skill. The agent cannot read it.` });
      else if (!paths.has(resolved) && !files.some((f) => f.path.startsWith(`${resolved}/`))) warnings.push({ path, message: `Links to ${target}, which is not in the skill.` });
    }
  }

  if (manifest) {
    const declared = new Set(manifest.hosts);
    const secrets = new Set(manifest.secrets);
    for (const [path, content] of texts) {
      if (path === MANIFEST) continue;
      for (const match of content.matchAll(/https?:\/\/([a-z0-9.-]+)/gi)) {
        const host = match[1]!.toLowerCase().replace(/\.+$/, "");
        if (!declared.has(host)) warnings.push({ path, message: `Mentions ${host}, which the manifest does not declare. Calls to it will be refused.` });
      }
      for (const match of content.matchAll(/\{\{\s*secret:([^}\s]*)\s*\}\}/g)) {
        if (!secrets.has(match[1]!)) warnings.push({ path, message: `Uses the secret ${match[1]}, which the manifest does not list under secrets. It will be refused.` });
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

const dedupe = (list: Problem[]) => [...new Map(list.map((p) => [`${p.path}\n${p.message}`, p])).values()];
