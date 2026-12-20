import { createHash } from "node:crypto";
import type { EvidenceFile, Step } from "../lines.ts";
import type { ArchivePool } from "../workroom/pool.ts";
import { transferMs, WorkroomLost, type Workroom } from "../workroom/protocol.ts";
import { EVIDENCE_BYTES_MAX, manifestSchema } from "./browser.ts";
import { tarReader, type TarFile } from "./tar.ts";
import { EVIDENCE_FAILED, EVIDENCE_LOST, EVIDENCE_NO_ROOM, EVIDENCE_NONE, evidenceOverCap } from "./wording.ts";

/** How long the browser has to close its sessions and finish their videos. */
const FINISH_MS = 120_000;
/**
 * The time a workroom with a browser keeps before its end to hand over its evidence, in seconds: the browser's finish,
 * and the archive at its largest. The agent's tools stop that long before the workroom does.
 */
export const EVIDENCE_RESERVE = Math.ceil((FINISH_MS + transferMs(EVIDENCE_BYTES_MAX)) / 1000);
const MANIFEST = "manifest.json";

type EvidenceLine = Extract<Step, { type: "evidence" }>;

const hasher = () => {
  const hash = createHash("sha256");
  return { update: (bytes: Uint8Array) => void hash.update(bytes), digest: () => hash.digest("hex") };
};

/** Each file of the archive as the desk read it, with its kind from the browser's manifest, or from its name. */
export function evidenceFiles(files: readonly TarFile[], manifest: unknown): { files: EvidenceFile[]; wallet: string | null; dropped: { screenshots: number; videos: number } } {
  const parsed = manifestSchema.safeParse(manifest);
  const listed = new Map(parsed.success ? parsed.data.files.map((f) => [f.name, f.kind]) : []);
  const kindOf = (name: string): EvidenceFile["kind"] => (name === MANIFEST ? "manifest" : (listed.get(name) ?? (name.endsWith(".png") ? "screenshot" : name.endsWith(".webm") ? "video" : "log")));
  return {
    files: files.map((f) => ({ name: f.name, kind: kindOf(f.name), bytes: f.bytes, sha256: f.sha256 })),
    wallet: parsed.success ? parsed.data.wallet : null,
    dropped: parsed.success ? parsed.data.dropped : { screenshots: 0, videos: 0 },
  };
}

/**
 * Collects a runner workroom's evidence when its work ends: the browser closes every session and finishes their
 * videos, then the workroom sends `/evidence` as one tar, which is sealed into the task's room in `pool` frame by
 * frame as it arrives, and read on the way to count and hash each file the desk's own way. Answers the record's line,
 * with why when none could be kept.
 */
export async function collectEvidence(room: Workroom, pool: ArchivePool, task: string): Promise<EvidenceLine> {
  const none = (why: string, extra: Partial<EvidenceLine> = {}): EvidenceLine => ({ type: "evidence", instance: room.instance, size: 0, sha256: null, files: [], wallet: null, dropped: { screenshots: 0, videos: 0 }, why, ...extra });
  if (!pool.reserve(task)) return none(EVIDENCE_NO_ROOM);
  const writer = pool.writer(task);
  const reader = tarReader(hasher, { keep: (name) => name === MANIFEST });
  let unreadable = false;
  let answer: Awaited<ReturnType<Workroom["archive"]>>;
  try {
    await room.browse({ action: "finish" }, FINISH_MS);
    answer = await room.archive(
      EVIDENCE_BYTES_MAX,
      (chunk) => {
        writer.write(chunk);
        if (unreadable) return;
        try {
          reader.add(chunk);
        } catch {
          unreadable = true;
        }
      },
      "evidence",
    );
  } catch (error) {
    writer.abort();
    return none(error instanceof WorkroomLost ? EVIDENCE_LOST : EVIDENCE_FAILED);
  }
  if (!answer.sent) {
    writer.abort();
    pool.drop(task);
    return answer.size === 0 ? none(EVIDENCE_NONE) : none(evidenceOverCap(EVIDENCE_BYTES_MAX), { size: answer.size, overLimit: true });
  }
  let read: ReturnType<ReturnType<typeof tarReader>["done"]>;
  try {
    if (unreadable) throw new Error("unreadable");
    read = reader.done();
  } catch {
    writer.abort();
    pool.drop(task);
    return none(EVIDENCE_FAILED);
  }
  writer.finish((stored) => {
    if (stored.size !== answer.size || stored.sha256 !== answer.sha256) throw new Error("The evidence stored is not the one the workroom sent.");
  });
  const manifest = read.kept.get(MANIFEST);
  let parsed: unknown = null;
  try {
    parsed = manifest ? JSON.parse(new TextDecoder().decode(manifest)) : null;
  } catch {
    parsed = null;
  }
  return { type: "evidence", instance: room.instance, size: answer.size, sha256: answer.sha256, ...evidenceFiles(read.files, parsed) };
}
