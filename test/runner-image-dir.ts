import { createHash, randomBytes } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { zstdCompressSync } from "node:zlib";
import { imageIdOf } from "../runner/images.ts";

const sha = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

/**
 * A VM image as CI ships it, for tests: its four files and SHA256SUMS, the root file system compressed when asked. Its
 * kernel is random bytes unless one is given; an empty one stops vfkit before any VM exists.
 */
export function imageDir(dir: string, { zstd = false, rootfs = randomBytes(1 << 20), kernel = randomBytes(4096) } = {}) {
  mkdirSync(dir, { recursive: true });
  const files: Record<string, Buffer> = { "rootfs.img": rootfs, vmlinux: kernel, "initrd.img": randomBytes(2048), "image.json": Buffer.from('{"debian":"bookworm"}') };
  for (const [name, bytes] of Object.entries(files)) if (!(zstd && name === "rootfs.img")) writeFileSync(join(dir, name), bytes);
  const sums = Object.entries(files).map(([name, bytes]) => `${sha(bytes)}  ${name}\n`);
  if (zstd) {
    const packed = zstdCompressSync(files["rootfs.img"]!);
    writeFileSync(join(dir, "rootfs.img.zst"), packed);
    sums.push(`${sha(packed)}  rootfs.img.zst\n`);
  }
  const text = Buffer.from(sums.join(""));
  writeFileSync(join(dir, "SHA256SUMS"), text);
  return { id: imageIdOf(text), files };
}
