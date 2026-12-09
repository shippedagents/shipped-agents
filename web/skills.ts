// A skill folder chosen in the browser, read into the entries the desk's own checker takes, checked here with that same
// checker before anything is signed or sent, and packed into the upload bundle the desk expects.

import type { Checked, Entry, Problem } from "../src/skills/check.ts";
import { checker } from "./checker.ts";

export interface Picked {
  path: string;
  size: number;
  read: () => Promise<Uint8Array>;
}

/** Files an operating system adds to folders by itself. They are left out and listed, never checked or sent. */
const LITTER = /(^|\/)(\.DS_Store|Thumbs\.db|desktop\.ini|Icon\r)$|(^|\/)__MACOSX\//;

export interface Read {
  folder: string | null;
  entries: Entry[];
  skipped: string[];
}

/** Turns a folder pick (each file's path starts with the folder's name) into checker entries. */
export async function readPicked(files: readonly Picked[]): Promise<Read> {
  const { MAX_FILE, MAX_FILES } = await checker();
  const tops = new Set(files.map((f) => f.path.split("/")[0]));
  const folder = tops.size === 1 && files.every((f) => f.path.includes("/")) ? [...tops][0]! : null;
  const entries: Entry[] = [];
  const skipped: string[] = [];
  for (const file of [...files].sort((a, b) => (a.path < b.path ? -1 : 1))) {
    const path = folder ? file.path.slice(folder.length + 1) : file.path;
    if (LITTER.test(path)) {
      skipped.push(path);
      continue;
    }
    if (entries.length > MAX_FILES) break;
    // Past the size limit the checker only needs to know it is too large, as readDir does on disk.
    const bytes = file.size > MAX_FILE ? new Uint8Array(MAX_FILE + 1) : await file.read();
    entries.push({ path, kind: "file", executable: false, bytes: bytes as unknown as Entry["bytes"] });
  }
  return { folder, entries, skipped };
}

export interface FileFinding {
  path: string;
  size: number | null;
  /** The checker's findings on this file, each with its rule and, where known, its line. */
  problems: Problem[];
  warnings: Problem[];
}

export interface Report {
  checked: Checked;
  /** What was checked, so the upload is exactly that. */
  entries: Entry[];
  /** One row per file, then the findings about the skill as a whole under ".". */
  files: FileFinding[];
  skipped: string[];
}

export async function checkPicked(read: Read): Promise<Report> {
  const checked = (await checker()).checkSkill(read.entries, read.folder ? { folder: read.folder } : {});
  const rows = new Map<string, FileFinding>();
  const row = (path: string) => {
    let r = rows.get(path);
    if (!r) rows.set(path, (r = { path, size: null, problems: [], warnings: [] }));
    return r;
  };
  for (const entry of read.entries) row(entry.path).size = entry.bytes?.length ?? null;
  for (const p of checked.problems) row(p.path).problems.push(p);
  for (const w of checked.warnings) row(w.path).warnings.push(w);
  const files = [...rows.values()].sort((a, b) => (a.path === "." ? -1 : b.path === "." ? 1 : a.path < b.path ? -1 : 1));
  return { checked, entries: read.entries, files, skipped: read.skipped };
}

function base64(bytes: Uint8Array) {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(binary);
}

/** The bundle to upload, files in path order as `toBundle` packs a folder on disk, so the same folder hashes the same. */
export function bundleOf(entries: readonly Entry[]): { files: { path: string; content: string }[] } {
  const files = entries.filter((e) => e.kind === "file" && e.bytes).sort((a, b) => (a.path < b.path ? -1 : 1));
  return { files: files.map((e) => ({ path: e.path, content: base64(e.bytes as unknown as Uint8Array) })) };
}
