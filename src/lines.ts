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
  /** Named `deliverable` because `hash` already holds the line's own hash. */
  | { type: "deliver"; deliverable: Hash }
  /** A workroom opened for the run: its instance id and the limits it was opened with. */
  /** A workroom opened: its instance, and where the launcher says, its slot and the image's id as it found it. */
  | { type: "workroom"; instance: string; slot?: number; image?: string; limits: Record<string, number> }
  /**
   * How the run's workroom ended, and whether the first try destroyed it: null when it did not and the tries went on
   * after the work ended, or when a restart lost it and boot removes it.
   */
  | { type: "workroom_closed"; instance: string; why: string; destroyed: true | null; tries: number };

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
