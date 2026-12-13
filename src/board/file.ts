import { closeSync, constants, fstatSync, openSync, readSync } from "node:fs";

export function readBoardFile(path: string, limit: number): string {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > limit) throw new Error("Expected a bounded regular file.");
    const bytes = Buffer.alloc(stat.size + 1);
    let at = 0;
    while (at < bytes.length) {
      const n = readSync(fd, bytes, at, bytes.length - at, null);
      if (!n) break;
      at += n;
    }
    if (at !== stat.size) throw new Error("Board file changed while reading.");
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes.subarray(0, at));
  } finally {
    closeSync(fd);
  }
}
