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

/** The requests a finding rests on: "Rests on requests 1 and 5." */
export function restsOn(requests: readonly number[]): string | null {
  if (!requests.length) return null;
  const list = requests.length === 1 ? String(requests[0]) : `${requests.slice(0, -1).join(", ")} and ${requests.at(-1)}`;
  return `Rests on ${requests.length === 1 ? "request" : "requests"} ${list}.`;
}
