import { closeSync, constants, fstatSync, openSync, readSync } from "node:fs";

const flags = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;

function readBytes(fd: number, limit: number) {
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
    return bytes.subarray(0, at);
  } finally {
    closeSync(fd);
  }
}

export function readBoardFile(path: string, limit: number): string {
  const bytes = readBytes(openSync(path, flags), limit);
  return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
}

export function readBoardState(path: string): Buffer | null {
  let fd: number;
  try {
    fd = openSync(path, flags);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
  const bytes = readBytes(fd, 1024 * 1024);
  if (!bytes.length) throw new Error("Empty sealed board file.");
  return bytes;
}
