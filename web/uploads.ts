// Skills a client brings to a seat: a folder checked in the page and staged in the build, where each finding sits in
// its file, what stops one from loading, and the order its upload takes once the seat is signed. Pure.

import type { Hex } from "viem";
import type { Manifest } from "../src/skills/manifest.ts";
import type { Conflict } from "./catalog.ts";
import type { Report } from "./skills.ts";

/** The skills every agent loads. A seat refuses an upload with one of these names. */
export const BUILTIN_SKILLS = ["buy", "deliver", "email", "notes", "pay", "research", "shipped", "trade"] as const;

export interface Staged {
  name: string;
  version: string;
  hash: Hex;
  files: number;
  warnings: number;
  manifest: Manifest;
  /** How far its upload got once the seat was signed. */
  state: "waiting" | "loaded" | "refused";
  /** The desk's reason, when it refused the upload. */
  reason: string | null;
}

/** A checked folder as the loadout holds it. Only a folder that passes the check is staged. */
export function stageOf(report: Report): Staged | null {
  const c = report.checked;
  if (!c.ok || !c.name || !c.manifest || !c.hash) return null;
  return { name: c.name, version: c.manifest.version, hash: c.hash, files: c.files.length, warnings: c.warnings.length, manifest: c.manifest, state: "waiting", reason: null };
}

/** The loadout's uploads with `next` in place of the one of the same name, or added in name order. */
export function replaceStaged(uploads: readonly Staged[], next: Staged): Staged[] {
  return [...uploads.filter((u) => u.name !== next.name), next].sort((a, b) => (a.name < b.name ? -1 : 1));
}

/** What stops an upload from loading on the seat, said at the upload: the desk would refuse each of these. */
export function uploadConflicts(uploads: readonly Staged[], picks: readonly string[]): Conflict[] {
  const out: Conflict[] = [];
  for (const u of uploads) {
    if ((BUILTIN_SKILLS as readonly string[]).includes(u.name)) out.push({ kind: "blocking", skills: [u.name], message: `${u.name} is the name of a built-in skill. Rename your skill in SKILL.md and shipped.json, then drop the folder again.` });
    if (picks.includes(u.name)) out.push({ kind: "blocking", skills: [u.name], message: `${u.name} is also a catalog skill you chose. Remove one of them, or rename your skill in SKILL.md and shipped.json and drop the folder again.` });
  }
  return out;
}

/** Every secret the loadout will ask for, by the skill that names it, catalog picks and uploads together. */
export function secretsNeeded(uploads: readonly Staged[], picks: readonly { skill: string; secrets: readonly string[] }[]): { skill: string; name: string }[] {
  return [...picks.flatMap((p) => p.secrets.map((name) => ({ skill: p.skill, name }))), ...uploads.flatMap((u) => u.manifest.secrets.map((name) => ({ skill: u.name, name })))].sort((a, b) => (a.skill < b.skill ? -1 : a.skill > b.skill ? 1 : a.name < b.name ? -1 : 1));
}

/** What a dropped folder's entries offer, as the browser's file system entries do. */
export interface DroppedEntry {
  name: string;
  isFile: boolean;
  isDirectory: boolean;
  file?: (ok: (file: { size: number; arrayBuffer: () => Promise<ArrayBuffer> }) => void, fail: (e: unknown) => void) => void;
  createReader?: () => { readEntries: (ok: (entries: DroppedEntry[]) => void, fail: (e: unknown) => void) => void };
}

/** Past this many files a folder cannot be a skill, so reading stops and the checker says it has too many. */
const READ_CAP = 400;

/** A dropped folder as the files a folder pick gives: each path starts with the folder's name. */
export async function walkDropped(root: DroppedEntry): Promise<{ path: string; size: number; read: () => Promise<Uint8Array> }[]> {
  const out: { path: string; size: number; read: () => Promise<Uint8Array> }[] = [];
  const walk = async (entry: DroppedEntry, path: string): Promise<void> => {
    if (out.length > READ_CAP) return;
    if (entry.isFile && entry.file) {
      const file = await new Promise<{ size: number; arrayBuffer: () => Promise<ArrayBuffer> }>((ok, fail) => entry.file!(ok, fail));
      out.push({ path, size: file.size, read: async () => new Uint8Array(await file.arrayBuffer()) });
      return;
    }
    if (!entry.isDirectory || !entry.createReader) return;
    const reader = entry.createReader();
    // A directory reader hands its entries over in batches, and an empty batch means it is done.
    for (;;) {
      const batch = await new Promise<DroppedEntry[]>((ok, fail) => reader.readEntries(ok, fail));
      if (!batch.length) return;
      for (const e of batch) await walk(e, `${path}/${e.name}`);
    }
  };
  await walk(root, root.name);
  return out;
}

/** A failed upload that can be tried again stays waiting: the wallet said no, the network failed or the desk was busy. */
export const retryable = (kind: string) => kind === "declined" || kind === "wallet" || kind === "network" || kind === "busy";
