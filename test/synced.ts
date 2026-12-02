import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import type { TestContext } from "node:test";

/** The path of every file and folder flushed with fsync while the test runs, in order. */
export function syncedPaths(t: TestContext): string[] {
  const open = fs.openSync;
  const fsync = fs.fsyncSync;
  const opened = new Map<number, string>();
  const synced: string[] = [];
  t.mock.method(fs, "openSync", (path: fs.PathLike, flags?: fs.OpenMode, mode?: fs.Mode) => {
    const fd = open(path, flags ?? "r", mode);
    opened.set(fd, String(path));
    return fd;
  });
  t.mock.method(fs, "fsyncSync", (fd: number) => {
    synced.push(opened.get(fd) ?? `fd ${fd}`);
    fsync(fd);
  });
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });
  return synced;
}
