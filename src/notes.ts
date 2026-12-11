import { existsSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { shred, writeAtomic, type Sealer } from "./seal.ts";

const NAME = /^[a-z0-9][a-z0-9._-]{0,79}$/;
export const MAX_NOTE = 64 * 1024;
export const MAX_NOTES = 200;

/** Where the notebook of `scope` lives under the data directory. */
export const notebookRoot = (dir: string, scope: string) => join(dir, "notes", scope.replace(/[^a-z0-9-]/gi, "_"));

/** A notebook for one seat or one task: each note is sealed with the desk's seal key before it touches disk. */
export function notebook(dir: string, scope: string, sealer: Sealer) {
  const root = notebookRoot(dir, scope);
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const pathOf = (name: string) => {
    if (!NAME.test(name) || name.includes("..")) throw new Error("Note names are lowercase letters, digits, dots, dashes and underscores.");
    return join(root, `${name}.sealed`);
  };
  const label = (name: string) => `note:${scope}:${name}`;
  const sealed = () => readdirSync(root).filter((f) => f.endsWith(".sealed"));
  return {
    list: () => sealed().map((f) => f.slice(0, -7)).sort(),
    read(name: string): string | null {
      const path = pathOf(name);
      return existsSync(path) ? sealer.open(readFileSync(path), label(name)).toString("utf8") : null;
    },
    write(name: string, text: string) {
      if (Buffer.byteLength(text) > MAX_NOTE) throw new Error(`A note is at most ${MAX_NOTE / 1024} KB.`);
      const path = pathOf(name);
      if (!existsSync(path) && sealed().length >= MAX_NOTES) throw new Error(`A notebook holds at most ${MAX_NOTES} notes.`);
      writeAtomic(path, sealer.seal(Buffer.from(text), label(name)));
    },
    /** Overwrites and removes one note. False when there is no such note. */
    remove(name: string): boolean {
      const path = pathOf(name);
      if (!existsSync(path)) return false;
      shred(path);
      return true;
    },
    /** Overwrites and removes every note and the notebook's folder; the notebook is unusable after. Returns how many notes there were. */
    wipe(): number {
      const count = existsSync(root) ? sealed().length : 0;
      shred(root);
      return count;
    },
  };
}

export type Notebook = ReturnType<typeof notebook>;

/** A notebook whose every note written through it opens with `line`, so whoever reads it later knows where it came from. */
export const labelled = (book: Notebook, line: string): Notebook => ({ ...book, write: (name, text) => book.write(name, `${line}\n\n${text}`) });
