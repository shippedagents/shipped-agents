/** The check of a runner hire's evidence archive against its report. No Node-only import, for readers in a browser. */
import { sha256 } from "viem";
import type { RunnerPart } from "./part.ts";
import { tarReader, type Hasher } from "./tar.ts";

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
