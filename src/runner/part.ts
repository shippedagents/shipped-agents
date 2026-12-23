import type { EgressRecord, EvidenceFile, Line } from "../lines.ts";
import { TRUST } from "./wording.ts";

/**
 * What a runner hire's report says of its test machine, from the record alone, so anyone holding the report can build
 * it again: the trust sentence, the test wallet, the browser steps taken, the time waited for the machine, the network
 * the machine reported, the evidence by file, and what was left out. No Node-only import, for readers in a browser.
 */
export interface RunnerPart {
  trust: string;
  /** The browser's test wallet, when a session used one. */
  wallet: string | null;
  /** Browser actions the agent took. */
  steps: number;
  /** Seconds the hire's workrooms, its checks' included, waited for the test machine to open them: time not worked. */
  waited: number;
  /** The network the test machine reported for the workroom when it closed; null when it reported none. */
  egress: EgressRecord | null;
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
    waited: lines.reduce((sum, l) => sum + (l.type === "workroom" ? (l.waited ?? 0) : 0), 0),
    egress: closed?.type === "workroom_closed" ? (closed.egress ?? null) : null,
    evidence: shown && shown.sha256 !== null ? { size: shown.size, sha256: shown.sha256, files: shown.files } : null,
    evidenceNote: shown?.why ?? null,
    dropped: shown?.dropped ?? { screenshots: 0, videos: 0 },
    withheld: archive?.type === "archive" ? (archive.withheld ?? 0) : 0,
  };
}
