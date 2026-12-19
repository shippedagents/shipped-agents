import { createHash } from "node:crypto";
import { appendFileSync, copyFileSync, existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { EVIDENCE_BYTES_MAX, SCREENSHOT_BYTES_MAX, SCREENSHOTS_MAX, VIDEO_BYTES_MAX, type Manifest } from "../../src/runner/browser.ts";

/**
 * The browser's evidence in /evidence: a screenshot per step, a video per session, browser.jsonl and, at the end,
 * manifest.json. Every file is kept within its own limit and all of them within the archive's, which the desk collects
 * whole; a file past a limit is left out and counted.
 */

export const LOG = "browser.jsonl";
export const MANIFEST = "manifest.json";
/** browser.jsonl's share of the evidence. Past it the log says it is full and takes nothing more. */
export const LOG_BYTES_MAX = 8 << 20;
/** The manifest lists at most SCREENSHOTS_MAX + 20 files: the log, and the videos within what is left. */
export const VIDEOS_MAX = 19;
/** What a file adds to the archive beyond its bytes: its tar header and padding. */
const TAR_COST = 1024;
/** Held back from the total for the log, the manifest and the archive's end. */
const RESERVED = LOG_BYTES_MAX + (1 << 20) + 2 * TAR_COST;

export const stepName = (session: string, step: number) => `${session}-${String(step).padStart(3, "0")}.png`;

type File = Manifest["files"][number];

const sha256 = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");

export class Evidence {
  readonly dir: string;
  readonly dropped = { screenshots: 0, videos: 0 };
  readonly #files: File[] = [];
  #bytes = 0;
  #logBytes = 0;
  #logFull = false;

  constructor(dir: string) {
    this.dir = dir;
  }

  #fits(bytes: number) {
    return this.#bytes + bytes + TAR_COST <= EVIDENCE_BYTES_MAX - RESERVED;
  }

  #keep(file: File) {
    this.#files.push(file);
    this.#bytes += file.bytes + TAR_COST;
  }

  /** The most the next screenshot may weigh, or 0 when none may be kept: past SCREENSHOTS_MAX, or the total is spent. */
  screenshotRoom(): number {
    if (this.#files.filter((f) => f.kind === "screenshot").length >= SCREENSHOTS_MAX) return 0;
    return Math.max(0, Math.min(SCREENSHOT_BYTES_MAX, EVIDENCE_BYTES_MAX - RESERVED - this.#bytes - TAR_COST));
  }

  /** Keeps a step's screenshot, or counts it dropped when there is none or it is over its room. */
  screenshot(session: string, step: number, png: Buffer | null): File | null {
    if (!png || png.length > this.screenshotRoom()) {
      this.dropped.screenshots++;
      return null;
    }
    const name = stepName(session, step);
    writeFileSync(join(this.dir, name), png, { mode: 0o644, flag: "wx" });
    const file: File = { name, bytes: png.length, sha256: sha256(png), kind: "screenshot", session, step };
    this.#keep(file);
    return file;
  }

  /** Keeps a session's finished video as <session>.webm, a later session of that name as <session>.2.webm and so on. */
  video(session: string, from: string): File | null {
    const bytes = statSync(from).size;
    if (bytes > VIDEO_BYTES_MAX || !this.#fits(bytes) || this.#files.filter((f) => f.kind === "video").length >= VIDEOS_MAX) {
      this.dropped.videos++;
      return null;
    }
    let name = `${session}.webm`;
    for (let n = 2; existsSync(join(this.dir, name)); n++) name = `${session}.${n}.webm`;
    copyFileSync(from, join(this.dir, name));
    const file: File = { name, bytes, sha256: sha256(readFileSync(join(this.dir, name))), kind: "video", session, step: null };
    this.#keep(file);
    return file;
  }

  /** One line of browser.jsonl, with its time. */
  log(entry: Record<string, unknown>) {
    if (this.#logFull) return;
    let line = `${JSON.stringify({ at: new Date().toISOString(), ...entry })}\n`;
    if (this.#logBytes + Buffer.byteLength(line) > LOG_BYTES_MAX - 256) {
      this.#logFull = true;
      line = `${JSON.stringify({ at: new Date().toISOString(), kind: "full", note: `The log reached ${LOG_BYTES_MAX} bytes and takes nothing more.` })}\n`;
    }
    appendFileSync(join(this.dir, LOG), line, { mode: 0o644 });
    this.#logBytes += Buffer.byteLength(line);
  }

  /** Writes manifest.json: every file kept, the log last, and what was dropped. */
  manifest(wallet: string | null): Manifest {
    const files = [...this.#files];
    if (existsSync(join(this.dir, LOG))) {
      const log = readFileSync(join(this.dir, LOG));
      files.push({ name: LOG, bytes: log.length, sha256: sha256(log), kind: "log", session: null, step: null });
    }
    const manifest: Manifest = { wallet, files, dropped: { ...this.dropped } };
    writeFileSync(join(this.dir, MANIFEST), `${JSON.stringify(manifest, null, 2)}\n`, { mode: 0o644 });
    return manifest;
  }
}
