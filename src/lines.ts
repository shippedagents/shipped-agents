import { zeroHash, type Hash } from "viem";
import { hashJson } from "@shippedcalls/sdk";

/**
 * Everything the model did on one task, as a hash chain: its turns, each tool call and each result. The head is
 * attested together with the deliverable, so a report's reader can check that nothing was dropped or reordered.
 */
export type Step =
  | { type: "brief"; text: string }
  /** What the model wrote, and the passages it cited from what it read, as the API passes them. */
  | { type: "model"; text: string; stop: string; citations?: { url: string | null; title: string | null; citedText: string }[] }
  | { type: "tool_call"; id: string; name: string; input: unknown }
  | { type: "tool_result"; id: string; name: string; ok: boolean; output: unknown }
  | { type: "server_tool"; name: string; input: unknown; output: unknown }
  /** A call Anthropic's MCP connector made to a server a skill declares, and what came back. */
  | { type: "mcp_call"; id: string; server: string; name: string; input: unknown }
  | { type: "mcp_result"; id: string; server: string; ok: boolean; output: unknown }
  /** The meter line the runtime appended to a round's last tool result, as the model read it. */
  | { type: "meter"; text: string }
  /** Why the run stopped. `aborted` is a pause: the run resumes from its checkpoint. */
  | { type: "end"; stop: string; detail: string }
  /**
   * A part of a hire worked by subagents ended: whether it was delivered, after how many tries, and the subagent that
   * delivered it with the head of its own transcript, or why none did.
   */
  | { type: "part"; part: number; state: "delivered" | "not_delivered"; tries: number; subagent?: string; transcript?: Hash; lines?: number; why?: string }
  /** Named `deliverable` because `hash` already holds the line's own hash. */
  | { type: "deliver"; deliverable: Hash }
  /**
   * A note on a delivered job from its client or reviewer, signed by `wallet`, asking for revision `n`: the agent works
   * again from here, and a later deliver line is the delivery that replaces the one before.
   */
  | { type: "revision"; n: number; by: "client" | "reviewer"; wallet: string; note: string }
  /**
   * A workroom opened: its instance, and where the launcher says, its slot, the image's id as it found it and, on a
   * runner workroom, the seconds it waited for the test machine to open it and, with a browser, the test wallet's
   * address; the client's files it holds, each by name, size and sha256; and `checks` for the one that runs a job's
   * acceptance checks.
   */
  | { type: "workroom"; instance: string; slot?: number; image?: string; wallet?: string; waited?: number; limits: Record<string, number>; inputs?: { name: string; size: number; sha256: string }[]; role?: "checks" }
  /**
   * The files the agent left in /work/out when it delivered, as the desk received and stored them: the archive's size,
   * its sha256 as the desk computed it, and its entries and the entries left out. Over the limit, its size alone. On a
   * runner workroom, `withheld` counts the files left out because they held one of the hire's secrets.
   */
  | { type: "archive"; instance: string; size: number; sha256: string | null; entries: number; skipped: number; overLimit?: true; withheld?: number }
  /**
   * A runner workroom's evidence, collected when its work ended: the tar's size and its sha256 as the desk computed
   * it, each file in it by name, kind, size and sha256 as the desk read them, the test wallet and the files the browser
   * left out at a limit, from its manifest. Null sha256, with `why`, when none could be collected.
   */
  | { type: "evidence"; instance: string; size: number; sha256: string | null; files: EvidenceFile[]; wallet: string | null; dropped: { screenshots: number; videos: number }; overLimit?: true; why?: string }
  /**
   * A job's acceptance checks, run on the delivered files in a fresh workroom, under the terms whose hash they were read
   * with: each by its place in the terms, with its command and how it ended (`pass` null when it did not run), and why
   * any did not.
   */
  | { type: "checks"; termsHash: string; instance: string | null; results: CheckRecord[]; why?: string }
  /**
   * How the run's workroom ended, and whether the first try destroyed it: null when it did not and the tries went on
   * after the work ended, or when a restart lost it and boot removes it.
   */
  | { type: "workroom_closed"; instance: string; why: string; destroyed: true | null; tries: number; egress?: EgressRecord };

/**
 * A runner workroom's network as its test machine reported it when the workroom closed: each host it reached, each it
 * refused and why, and the bytes in all. The runner's `Egress` (src/runner/wire.ts), as a plain shape, for readers in a
 * browser.
 */
export interface EgressRecord {
  hosts: { host: string; port: number; connections: number; bytesIn: number; bytesOut: number }[];
  refused: { host: string; port: number; reason: string; count: number }[];
  bytesIn: number;
  bytesOut: number;
}

/** One file of a runner workroom's evidence. `manifest` is the browser's own list of them. */
export interface EvidenceFile {
  name: string;
  kind: "screenshot" | "video" | "log" | "manifest";
  bytes: number;
  sha256: string;
}

/** A stream of a command's output as the record keeps it: every byte counted and hashed by the desk, and its ends, raw. */
export interface KeptStream {
  bytes: number;
  sha256: string;
  cut: boolean;
  head: string;
  headSha256: string;
  tail: string;
  tailSha256: string;
}

/**
 * How an acceptance check ended. It passed when it exited 0 in its time and was not killed, and failed otherwise; it
 * stopped when its workroom stopped while it ran; it was not run when it never started.
 */
export type CheckResult = "passed" | "failed" | "stopped" | "not_run";

/** One acceptance check in the record. */
export interface CheckRecord {
  position: number;
  command: string;
  result: CheckResult;
  exit?: number | null;
  signal?: string | null;
  timedOut?: boolean;
  killedFor?: string | null;
  ms?: number;
  stdout?: KeptStream;
  stderr?: KeptStream;
}

export type Line = Step & { seq: number; at: number; prev: Hash; hash: Hash };

/** The first line that breaks the transcript's hash chain, or null when every line holds. No Node-only import, for readers in a browser. */
export function verifyLines(lines: readonly Line[]): number | null {
  let prev: Hash = zeroHash;
  for (const [i, line] of lines.entries()) {
    const { hash, ...draft } = line;
    if (line.seq !== i || line.prev !== prev || hashJson(draft) !== hash) return i;
    prev = hash;
  }
  return null;
}
