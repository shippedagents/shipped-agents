// A workroom hire's own parts in the page: the files a client brings, each by name, size and sha256, the acceptance
// checks a job names, and what stops either before a quote. The files themselves stay in this page, held by content,
// until the client sends them after signing; a reload drops them, and the client picks them again.

import { CHECK_SECONDS_MAX, CHECKS_MAX, INPUT_BYTES_MAX, INPUT_FILES_MAX, sizeText } from "../src/workroom/wording.ts";
import { listOf } from "./verdict.ts";

export interface InputFile {
  name: string;
  size: number;
  /** Lowercase hex, as the terms list it. */
  sha256: string;
}

/** A check as the form holds it: the seconds as typed. */
export interface CheckForm {
  command: string;
  seconds: string;
}

export const CHECK_SECONDS = "300";
export const COMMAND_MAX = 16_000;
export const emptyCheck = (): CheckForm => ({ command: "", seconds: CHECK_SECONDS });

const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;
const SHA256 = /^[0-9a-f]{64}$/;

/** Why a file cannot go to the workroom under this name, or null. The desk holds names to the same rule. */
export function nameProblem(name: string): string | null {
  if (name === "checks") return "A file named checks cannot be sent: the workroom keeps that name for the acceptance checks. Rename it and pick it again.";
  if (!NAME.test(name) || name.includes("..")) return `Rename ${name} and pick it again. A file's name uses letters, digits, dots, dashes and underscores, starts with a letter or digit, and is at most 100 characters.`;
  return null;
}

export const totalOf = (list: readonly Pick<InputFile, "size">[]) => list.reduce((n, f) => n + f.size, 0);

/**
 * The list with picked files added in the order picked: a name already listed is replaced by the new pick. A file the
 * workroom would refuse is left out, with the reason.
 */
export function addInputs(list: readonly InputFile[], picked: readonly InputFile[]): { list: InputFile[]; refused: string[] } {
  const out = [...list];
  const refused: string[] = [];
  for (const file of picked) {
    const problem = nameProblem(file.name);
    if (problem) {
      refused.push(problem);
      continue;
    }
    const at = out.findIndex((f) => f.name === file.name);
    const rest = at === -1 ? out : out.filter((_, i) => i !== at);
    if (rest.length >= INPUT_FILES_MAX) {
      refused.push(`${file.name} was not added: a workroom takes at most ${INPUT_FILES_MAX} files.`);
      continue;
    }
    if (totalOf(rest) + file.size > INPUT_BYTES_MAX) {
      refused.push(`${file.name} was not added: it would bring your files to ${sizeText(totalOf(rest) + file.size)}, over the ${sizeText(INPUT_BYTES_MAX)} a workroom takes.`);
      continue;
    }
    if (at === -1) out.push(file);
    else out[at] = file;
  }
  return { list: out, refused };
}

/** What stops the files from going into a quote, or null. Picking keeps them within bounds; a restored build may not be. */
export function inputsProblem(list: readonly InputFile[]): string | null {
  if (list.length > INPUT_FILES_MAX) return `A workroom takes at most ${INPUT_FILES_MAX} files. Remove ${list.length - INPUT_FILES_MAX}.`;
  if (totalOf(list) > INPUT_BYTES_MAX) return `Your files come to ${sizeText(totalOf(list))}. A workroom takes ${sizeText(INPUT_BYTES_MAX)} in all.`;
  const bad = list.map((f) => nameProblem(f.name)).find(Boolean);
  return bad ?? null;
}

/** What stops the checks from going into a quote, said for the first check with a problem, or null. */
export function checksProblem(checks: readonly CheckForm[]): string | null {
  if (checks.length > CHECKS_MAX) return `A job takes at most ${CHECKS_MAX} acceptance checks. Remove ${checks.length - CHECKS_MAX}.`;
  for (const [n, c] of checks.entries()) {
    const which = `Check ${n + 1}`;
    const command = c.command.trim();
    if (!command) return `${which} has no command. Write one, or remove the check.`;
    if (command.length > COMMAND_MAX) return `${which} is ${(command.length - COMMAND_MAX).toLocaleString("en-GB")} characters over the ${COMMAND_MAX.toLocaleString("en-GB")} a command takes. Put the longer part in a script among your files.`;
    const seconds = c.seconds.trim();
    if (!/^\d+$/.test(seconds) || Number(seconds) < 1 || Number(seconds) > CHECK_SECONDS_MAX) return `${which} can run for 1 to ${CHECK_SECONDS_MAX} seconds. Write a whole number in that range.`;
  }
  return null;
}

/** The checks as the quote request names them. */
export const checksOf = (checks: readonly CheckForm[]) => checks.map((c) => ({ command: c.command.trim(), timeoutSeconds: Number(c.seconds.trim()) }));

/** Files from a kept build or a link, held to the shape a quote takes; anything else is dropped. */
export function restoreInputs(raw: unknown): InputFile[] {
  if (!Array.isArray(raw)) return [];
  const out: InputFile[] = [];
  for (const f of raw.slice(0, INPUT_FILES_MAX)) {
    const x = f as Partial<InputFile> | null;
    if (!x || typeof x.name !== "string" || nameProblem(x.name) || !Number.isInteger(x.size) || (x.size as number) < 0 || (x.size as number) > INPUT_BYTES_MAX || typeof x.sha256 !== "string" || !SHA256.test(x.sha256)) continue;
    if (!out.some((o) => o.name === x.name)) out.push({ name: x.name, size: x.size as number, sha256: x.sha256 });
  }
  return out;
}

export function restoreChecks(raw: unknown): CheckForm[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .slice(0, CHECKS_MAX)
    .filter((c): c is CheckForm => !!c && typeof c === "object" && typeof (c as CheckForm).command === "string" && typeof (c as CheckForm).seconds === "string")
    .map((c) => ({ command: c.command.slice(0, COMMAND_MAX + 1_000), seconds: c.seconds.slice(0, 6) }));
}

/** A file's sha256 as the terms list it: lowercase hex, taken in this page with the browser's own digest. */
export async function sha256Of(file: Blob): Promise<string> {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) throw new Error("This browser reads files only on a secure page. Open the desk at its https:// address and pick the files again.");
  const digest = new Uint8Array(await subtle.digest("SHA-256", await file.arrayBuffer()));
  return Array.from(digest, (b) => b.toString(16).padStart(2, "0")).join("");
}

/** Files picked in this page, by content: they stay until the page closes, so a reload means picking them again. */
const held = new Map<string, Blob>();
const keyOf = (f: Pick<InputFile, "size" | "sha256">) => `${f.sha256}:${f.size}`;

export const hold = (f: InputFile, blob: Blob) => void held.set(keyOf(f), blob);
export const holds = (f: Pick<InputFile, "size" | "sha256">) => held.has(keyOf(f));

/** The listed files this page no longer holds. */
export const unheld = (list: readonly InputFile[]) => list.filter((f) => !holds(f));

/** The files the client sends, by the names the terms list them under. */
export function filesFor(list: readonly InputFile[]): Record<string, Blob> {
  const out: Record<string, Blob> = {};
  for (const f of list) {
    const blob = held.get(keyOf(f));
    if (blob) out[f.name] = blob;
  }
  return out;
}

/**
 * Reads picked files and keeps them: each with its size and sha256 under the name it was picked with. A file the
 * workroom refuses by its name or size alone is not read, and `addInputs` says why.
 */
export async function readFiles(files: Iterable<File>): Promise<InputFile[]> {
  const out: InputFile[] = [];
  for (const file of files) {
    if (nameProblem(file.name) || file.size > INPUT_BYTES_MAX) {
      out.push({ name: file.name, size: file.size, sha256: "" });
      continue;
    }
    const read = { name: file.name, size: file.size, sha256: await sha256Of(file) };
    hold(read, file);
    out.push(read);
  }
  return out;
}

/**
 * Matches files picked again against the ones a quote lists, by content: a match is held for the hire whatever it is
 * called now, and a file the quote does not list is named back.
 */
export async function repick(listed: readonly InputFile[], files: Iterable<File>): Promise<string[]> {
  const strangers: string[] = [];
  for (const file of files) {
    const sha256 = await sha256Of(file);
    const match = listed.find((f) => f.size === file.size && f.sha256 === sha256);
    if (match) hold(match, file);
    else strangers.push(file.name);
  }
  return strangers;
}

/** "data.csv, 1.2 KiB". */
export const fileLine = (f: InputFile) => `${f.name}, ${sizeText(f.size)}`;

export const namesOf = (list: readonly InputFile[]) => listOf(list.map((f) => f.name));
