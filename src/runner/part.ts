import { sha256 } from "viem";
import type { EvidenceFile, Line } from "../lines.ts";
import type { Egress } from "./wire.ts";
import { tarReader, type Hasher } from "./tar.ts";
import { TRUST } from "./wording.ts";

/**
 * What a runner hire's report says of its test machine, from the record alone, so anyone holding the report can build
 * it again: the trust sentence, the test wallet, the browser steps taken, the network the machine reported, the
 * evidence by file, and what was left out. No Node-only import, for readers in a browser.
 */
export interface RunnerPart {
  trust: string;
  /** The browser's test wallet, when a session used one. */
  wallet: string | null;
  /** Browser actions the agent took. */
  steps: number;
  /** The network the test machine reported for the workroom when it closed; null when it reported none. */
  egress: Egress | null;
  /** The evidence archive, its size and sha256 as the desk computed them, and each file in it. Null when none is attached. */
  evidence: { size: number; sha256: string; files: EvidenceFile[] } | null;
  /** Why no evidence is attached, when the workroom had a browser. */
  evidenceNote: string | null;
  /** Files the browser left out at a limit, by kind. */
  dropped: { screenshots: number; videos: number };
  /** Delivered files left out because they held one of the hire's test secrets. */
  withheld: number;
}

/** The runner section a report gives for its record. */
export function runnerPartOf(lines: readonly Line[]): RunnerPart {
  const rooms = new Set(lines.flatMap((l) => (l.type === "workroom" && l.role !== "checks" ? [l.instance] : [])));
  const opened = lines.findLast((l) => l.type === "workroom" && l.role !== "checks");
  const evidence = lines.findLast((l) => l.type === "evidence");
  const closed = lines.findLast((l) => l.type === "workroom_closed" && rooms.has(l.instance) && l.egress !== undefined);
  const archive = lines.findLast((l) => l.type === "archive");
  const shown = evidence?.type === "evidence" ? evidence : null;
  return {
    trust: TRUST,
    wallet: (opened?.type === "workroom" ? opened.wallet : undefined) ?? shown?.wallet ?? null,
    steps: lines.filter((l) => l.type === "tool_call" && l.name === "browser").length,
    egress: closed?.type === "workroom_closed" ? (closed.egress ?? null) : null,
    evidence: shown && shown.sha256 !== null ? { size: shown.size, sha256: shown.sha256, files: shown.files } : null,
    evidenceNote: shown?.why ?? null,
    dropped: shown?.dropped ?? { screenshots: 0, videos: 0 },
    withheld: archive?.type === "archive" ? (archive.withheld ?? 0) : 0,
  };
}

/** A one-shot SHA-256 over the bytes it was given, for a reader that holds the whole archive anyway. */
const gathering = (): Hasher => {
  const parts: Uint8Array[] = [];
  return {
    update: (bytes) => void parts.push(bytes.slice()),
    digest: () => {
      const all = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
      let at = 0;
      for (const p of parts) {
        all.set(p, at);
        at += p.length;
      }
      return sha256(all).slice(2);
    },
  };
};

/** Every way an evidence archive differs from what the report's runner section names. Empty when it is the one. */
export function checkEvidence(tar: Uint8Array, part: Pick<RunnerPart, "evidence">): string[] {
  const named = part.evidence;
  if (!named) return ["The report attaches no evidence."];
  if (tar.byteLength !== named.size) return [`The evidence is ${tar.byteLength} bytes, and the report names ${named.size}.`];
  if (sha256(tar).slice(2) !== named.sha256) return ["The evidence does not hash to the sha256 the report names."];
  const reader = tarReader(gathering);
  try {
    reader.add(tar);
    const { files } = reader.done();
    const read = JSON.stringify(files.map((f) => [f.name, f.bytes, f.sha256]));
    const listed = JSON.stringify(named.files.map((f) => [f.name, f.bytes, f.sha256]));
    return read === listed ? [] : ["The files in the evidence are not the ones the report lists, by name, size and sha256."];
  } catch (error) {
    return [`The evidence is not a tar archive the desk could have read: ${(error as Error).message}`];
  }
}
