/**
 * How the desk checked a run's report against its record before it took it, in the words the CLI and the web app both
 * show under the report's checks. Plain text: each caller writes out controls (`shown`) and renders nothing as markup.
 * No Node-only import, for readers in a browser.
 */
import type { RunPart } from "../runreport.ts";

/** Each part of the desk's check, by name, as a sentence. */
export function deskCheckRows({ sentBack, code, reading, summary }: RunPart["check"]): [string, string][] {
  const what = (found: boolean) => `${found ? "parts" : "nothing"} the record does not back`;
  const read =
    reading.outcome === "not_run"
      ? `Did not read the report${reading.why ? `: ${reading.why}` : ""}.${reading.model ? ` Model: ${reading.model}.` : ""}`
      : `Read ${reading.coverage === "part" ? "one half of the report's findings" : "the whole report"}${reading.model ? ` with ${reading.model}` : ""}, and found ${what(reading.outcome === "found")}.`;
  return [
    ["Sent back", sentBack ? "Once, for the agent to rewrite." : "No."],
    ["Code rules", `Found ${what(code === "found")}.`],
    ["Reading", read],
    ["Summary", summary === "desk" ? "Written by the desk from the record, in place of the agent's." : "The agent's own."],
  ];
}

/**
 * The editing pass, as the CLI and the web app show it: what the desk did, and each part it changed, as the agent gave
 * it and as edited. A part the edit left as it was is not listed.
 */
export function editShown(edit: NonNullable<RunPart["edit"]>): { said: string; changed: { part: string; given: string; edited: string }[] } {
  const said = edit.kept
    ? `The desk edited the report for how it reads, with ${edit.model}, and the report shows the edit. The edit deletes and reorders the agent's words. It replaces a word only to take out a claim the record does not show or words about the brief or the run itself, or to name what a pronoun stands for in words the same part already has. The desk keeps an edit only when every word it adds is already in that part or the run's record, and its code rules still pass.`
    : `The desk tried an edit for how the report reads${edit.after ? `, with ${edit.model},` : ""} and kept the report as the agent gave it. ${edit.why ?? ""}`.trim();
  const after = edit.after;
  if (!after) return { said, changed: [] };
  const changed = [
    ...(after.summary !== edit.before.summary ? [{ part: "The summary", given: edit.before.summary, edited: after.summary }] : []),
    ...edit.before.findings.flatMap((given, i) => (after.findings[i] !== undefined && after.findings[i] !== given ? [{ part: `Finding ${i + 1}`, given, edited: after.findings[i]! }] : [])),
  ];
  return { said, changed };
}

/** The requests a finding rests on: "Rests on requests 1 and 5." */
export function restsOn(requests: readonly number[]): string | null {
  if (!requests.length) return null;
  const list = requests.length === 1 ? String(requests[0]) : `${requests.slice(0, -1).join(", ")} and ${requests.at(-1)}`;
  return `Rests on ${requests.length === 1 ? "request" : "requests"} ${list}.`;
}
