import { createHash, randomBytes } from "node:crypto";
import { chmodSync, constants, copyFileSync, createReadStream, createWriteStream, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";
import { createZstdDecompress } from "node:zlib";

/**
 * VM images. An image is a folder of four files (the root file system, the uncompressed kernel, the initrd and
 * image.json) and SHA256SUMS, which lists each one's SHA-256. The image's id is the SHA-256 of SHA256SUMS itself: the
 * value the desk pins as `SA_RUNNER_IMAGE`. CI builds it from deploy/runner/; `shipped-runner image add` checks it and
 * installs it read-only under images/<id>/.
 */

export const IMAGE_FILES = ["rootfs.img", "vmlinux", "initrd.img", "image.json"] as const;
export const SUMS = "SHA256SUMS";
/** CI may ship the root file system compressed; SHA256SUMS still names the uncompressed file. */
export const ZSTD_ROOTFS = "rootfs.img.zst";

const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
export const imageIdOf = (sums: Uint8Array) => sha256(sums);

export async function hashFile(path: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path, { highWaterMark: 1 << 20 })) hash.update(chunk as Buffer);
  return hash.digest("hex");
}

/** SHA256SUMS as `sha256sum` writes it: `<hex>  <name>` or `<hex> *<name>`, one file a line. */
export function parseSums(text: string): Map<string, string> {
  const sums = new Map<string, string>();
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    const m = /^([0-9a-f]{64}) [ *]([A-Za-z0-9._-]+)$/.exec(line.trimEnd());
    if (!m) throw new Error(`SHA256SUMS has a line that is not "<sha256>  <name>": ${JSON.stringify(line.slice(0, 80))}.`);
    if (sums.has(m[2]!)) throw new Error(`SHA256SUMS lists ${m[2]} twice.`);
    sums.set(m[2]!, m[1]!);
  }
  for (const name of IMAGE_FILES) if (!sums.has(name)) throw new Error(`SHA256SUMS lists no ${name}.`);
  return sums;
}

async function checkFiles(dir: string, sums: Map<string, string>): Promise<string | null> {
  for (const name of IMAGE_FILES) {
    if (!existsSync(join(dir, name))) return `${name} is missing.`;
    if ((await hashFile(join(dir, name))) !== sums.get(name)) return `${name} does not match SHA256SUMS.`;
  }
  const about: unknown = JSON.parse(readFileSync(join(dir, "image.json"), "utf8"));
  if (!about || typeof about !== "object" || Array.isArray(about)) return "image.json is not a JSON object.";
  return null;
}

/** Why the installed image in `dir` is not image `id`, or null when every file hashes to what SHA256SUMS says. */
export async function verifyImage(dir: string, id: string): Promise<string | null> {
  let bytes: Buffer;
  try {
    bytes = readFileSync(join(dir, SUMS));
  } catch {
    return `Image ${id.slice(0, 12)} is not installed. Add it with: shipped-runner image add <dir>`;
  }
  if (imageIdOf(bytes) !== id) return "SHA256SUMS does not hash to the image's id.";
  try {
    return await checkFiles(dir, parseSums(bytes.toString("utf8")));
  } catch (error) {
    return (error as Error).message;
  }
}

const makeWritable = (dir: string) => {
  if (!existsSync(dir)) return;
  chmodSync(dir, 0o700);
  for (const name of [...IMAGE_FILES, SUMS]) if (existsSync(join(dir, name))) chmodSync(join(dir, name), 0o600);
};

/** Deletes an installed image's folder, which is read-only. */
export function removeImage(dir: string) {
  makeWritable(dir);
  rmSync(dir, { recursive: true, force: true });
}

/**
 * Installs the image in `src` under `images/<id>/`, read-only, and answers its id. Every file is hashed after it is
 * copied, so what is installed is what SHA256SUMS names, whatever happens to `src` meanwhile. A rootfs.img.zst stands
 * in for rootfs.img and is unpacked on the way. Adding an image already installed checks it again and changes nothing.
 */
export async function addImage(src: string, images: string): Promise<{ id: string; added: boolean }> {
  const bytes = readFileSync(join(src, SUMS));
  const id = imageIdOf(bytes);
  const sums = parseSums(bytes.toString("utf8"));
  const target = join(images, id);
  if (existsSync(target)) {
    const why = await verifyImage(target, id);
    if (why) throw new Error(`Image ${id.slice(0, 12)} is installed but fails its check (${why}) Delete ${target} and add it again.`);
    return { id, added: false };
  }
  mkdirSync(images, { recursive: true, mode: 0o700 });
  const temp = join(images, `.add-${randomBytes(6).toString("hex")}`);
  mkdirSync(temp, { mode: 0o700 });
  try {
    for (const name of IMAGE_FILES) {
      const packed = join(src, ZSTD_ROOTFS);
      if (name === "rootfs.img" && !existsSync(join(src, name)) && existsSync(packed)) {
        if (sums.has(ZSTD_ROOTFS) && (await hashFile(packed)) !== sums.get(ZSTD_ROOTFS)) throw new Error(`${ZSTD_ROOTFS} does not match SHA256SUMS.`);
        await pipeline(createReadStream(packed), createZstdDecompress(), createWriteStream(join(temp, name), { mode: 0o600 }));
        continue;
      }
      if (!existsSync(join(src, name))) throw new Error(`${src} has no ${name}.`);
      copyFileSync(join(src, name), join(temp, name), constants.COPYFILE_FICLONE);
    }
    writeFileSync(join(temp, SUMS), bytes);
    const why = await checkFiles(temp, sums);
    if (why) throw new Error(`${why} The image in ${src} is not the one its SHA256SUMS names.`);
    for (const name of [...IMAGE_FILES, SUMS]) chmodSync(join(temp, name), 0o444);
    renameSync(temp, target);
  } catch (error) {
    removeImage(temp);
    throw error;
  }
  chmodSync(target, 0o555);
  return { id, added: true };
}

/**
 * The image check the service asks before each beat and each workroom: every file hashed once, in the background, then
 * only their sizes and change times compared, since the folder is read-only and a change means someone changed it.
 */
export function imageCheck(dir: string, id: string): () => Promise<string | null> {
  const stamp = () => [...IMAGE_FILES, SUMS].map((name) => statSync(join(dir, name), { throwIfNoEntry: false })).map((s) => (s ? `${s.size}:${s.ctimeMs}:${s.ino}` : "-")).join(",");
  const stamped = stamp();
  let verdict: string | null | undefined;
  void verifyImage(dir, id).then((why) => (verdict = why));
  return async () => {
    if (verdict === undefined) return "The VM image is still being checked.";
    if (verdict) return verdict;
    return stamp() === stamped ? null : "The image's files changed after they were checked. Restart the runner to check them again.";
  };
}
