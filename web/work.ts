// Your work, from two sources: what this browser remembers, and what the desk lists for a wallet once it signs. The
// desk's list is the account of record for that wallet; the browser's list is a cache that learns from it and keeps
// what the desk cannot know about, such as another wallet's hires in the same browser.

import type { Hires } from "../src/hires.ts";
import type { WorkItem } from "./hire.ts";
import type { Tone } from "./task.ts";

export type Hire = Hires["hires"][number];

/** A task's state as Your work stamps it, without reading the task itself. */
export function stampOf({ product, state }: Pick<Hire, "product" | "state">): { word: string; tone: Tone } {
  switch (state) {
    case "paying":
      return { word: "Paying", tone: "live" };
    case "opening":
      return { word: product === "job" ? "Opening" : "Recording", tone: "live" };
    case "awaiting_funds":
      return { word: "Waiting for funds", tone: "live" };
    case "working":
      return { word: product === "seat" ? "Active" : "Working", tone: "live" };
    case "delivered":
      return { word: "Delivered", tone: "shipped" };
    case "paid":
      return { word: "Paid", tone: "shipped" };
    case "refunded":
      return { word: "Refunded", tone: "plain" };
    case "ended":
      return { word: "Ended", tone: "plain" };
    default:
      return { word: "Stopped", tone: "stopped" };
  }
}

/** The items this browser remembers that the desk's list for the wallet does not hold. */
export function elsewhere(cached: readonly WorkItem[], desk: Pick<Hires, "hires" | "seats">): WorkItem[] {
  const tasks = new Set(desk.hires.map((h) => h.taskId));
  const seats = new Set(desk.seats.map((s) => s.agentId));
  return cached.filter((w) => (w.kind === "task" && !tasks.has(w.id)) || (w.kind === "seat" && !seats.has(w.id)) || (w.kind === "team" && w.seats!.some((id) => !seats.has(id))));
}
