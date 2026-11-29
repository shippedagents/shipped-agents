import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, writeSync } from "node:fs";
import { join } from "node:path";
import { shred, type Sealer } from "./seal.ts";

const NAME = /^[a-z0-9][a-z0-9._-]{0,79}$/;
export const MAX_NOTE = 64 * 1024;
export const MAX_NOTES = 200;

/** Where the notebook of `scope` lives under the data directory. */
export const notebookRoot = (dir: string, scope: string) => join(dir, "notes", scope.replace(/[^a-z0-9-]/gi, "_"));

/** A sealed notebook for one seat or one task. Nothing in it is readable outside the enclave. */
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
      // Written whole, synced, then renamed over the old note: a crash leaves the old note or the new one, never half.
      const fd = openSync(`${path}.tmp`, "w", 0o600);
      try {
        writeSync(fd, sealer.seal(Buffer.from(text), label(name)));
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
      renameSync(`${path}.tmp`, path);
      const dir = openSync(root, "r");
      try {
        fsyncSync(dir);
      } finally {
        closeSync(dir);
      }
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
