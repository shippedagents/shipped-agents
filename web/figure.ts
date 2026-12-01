// The figure beside the build sheet, as a pure function of the build: seven parts, one per step, each with a target
// (0, not fitted; 1, fitted) and a status, a plate per skill, the labels pinned to it, the dial, and the hire's state.
// The 3D figure and the plain strip both draw from this, and so does the line that says what changed. A part never
// shows more than the form says: blocked steps leave their part hollow, and the core stays hollow until money is in.

import type { Errors } from "./hire.ts";
import type { Build, StepKey } from "./console.ts";
import type { Staged } from "./uploads.ts";

export type PartKey = "frame" | "head" | "arms" | "plates" | "legs" | "core" | "stand";
export type PartStatus = "absent" | "hollow" | "solid" | "struck";

export interface Part {
  target: 0 | 1;
  status: PartStatus;
}

export interface Plate extends Part {
  skill: string;
  /** A catalog skill at its listed version, or one of the client's own. */
  source: "catalog" | "own";
}

export interface Figure {
  parts: Record<PartKey, Part>;
  plates: Plate[];
  labels: { skills: { catalog: number; own: number; limit: number }; wallet: string; network: string; deliverable: string | null };
  dial: { mode: "deadline" | "single" | "month" | null; hand: number };
  state: "draft" | "pending" | "active";
}

/** The step each part stands for, in the order the strip shows them. */
export const PARTS: readonly { key: PartKey; step: StepKey; name: string }[] = [
  { key: "frame", step: "engagement", name: "Frame" },
  { key: "head", step: "brief", name: "Head" },
  { key: "arms", step: "skills", name: "Arms" },
  { key: "plates", step: "skills", name: "Skill plates" },
  { key: "legs", step: "terms", name: "Legs" },
  { key: "core", step: "wallet", name: "Core" },
  { key: "stand", step: "review", name: "Stand" },
];

export interface FigureInput {
  build: Build;
  problems: Record<StepKey, Errors>;
  limit: number;
  network: string;
  /** The desk's caps in words, for the WALLET label: "up to 5 USDG a payment". */
  wallet: string;
  /** Where the hire is: nothing signed, signed and waiting for the chain, or active. */
  hire: { signed: boolean; accepted: boolean; paid: boolean; active: boolean };
  /**
   * The desk's answer on the brief as it stands, before signing or at it: accepted after every check it runs, declined,
   * or none yet (unchecked, changed since, or read by the fixed rules alone).
   */
  verdict: "accepted" | "declined" | null;
  /** The folder checked last, when it is refused: its plate shows struck until a corrected one replaces it. */
  refused: string | null;
  now: number;
}

const DAY = 86_400;
const MAX_DEADLINE = 14 * DAY;

const bad = (errors: Errors) => Object.keys(errors).length > 0;

const plateOf = (u: Staged): Plate => ({ skill: u.name, source: "own", target: 1, status: u.state === "loaded" ? "solid" : u.state === "refused" ? "struck" : "hollow" });

export function figureOf({ build, problems, limit, network, wallet, hire, verdict, refused, now }: FigureInput): Figure {
  const chosen = build.product !== null;
  const confirmed = (step: StepKey) => build.confirmed.includes(step);
  const frame: Part = !chosen ? { target: 0, status: "absent" } : { target: 1, status: bad(problems.engagement) ? "hollow" : "solid" };
  // The head stays hollow until the desk accepts the brief, at step 02 or when the hire is recorded.
  const head: Part = verdict === "declined" ? { target: 1, status: "struck" } : bad(problems.brief) ? (confirmed("brief") ? { target: 1, status: "hollow" } : { target: 0, status: "absent" }) : { target: 1, status: verdict === "accepted" || hire.accepted ? "solid" : "hollow" };
  const seat = build.product === "seat";
  const arms: Part = !chosen ? { target: 0, status: "absent" } : seat && bad(problems.skills) ? { target: 1, status: "hollow" } : { target: 1, status: "solid" };
  const legs: Part = !chosen ? { target: 0, status: "absent" } : bad(problems.terms) ? (confirmed("terms") ? { target: 1, status: "hollow" } : { target: 0, status: "absent" }) : { target: 1, status: "solid" };
  // Gold, in the drawing, means money: the core fills only once the client has paid or funded.
  const core: Part = !chosen ? { target: 0, status: "absent" } : { target: 1, status: hire.paid ? "solid" : "hollow" };
  const stand: Part = !hire.signed ? { target: 0, status: "absent" } : { target: 1, status: hire.active ? "solid" : "hollow" };

  const plates: Plate[] = seat
    ? [
        ...build.skills.map((skill): Plate => ({ skill, source: "catalog", target: 1, status: "solid" })),
        ...build.uploads.map(plateOf),
        ...(refused && !build.uploads.some((u) => u.name === refused) ? [{ skill: refused, source: "own" as const, target: 1 as const, status: "struck" as const }] : []),
      ]
    : [];

  const deliverable = build.product === "job" ? build.job.title.trim() || null : build.product === "run" ? (() => {
    try {
      return new URL(build.run.docsUrl).host || null;
    } catch {
      return null;
    }
  })() : build.product === "seat" ? (build.renew ? `Seat ${build.renew}, renewed` : "Monthly seat") : null;

  const dial: Figure["dial"] =
    build.product === "job"
      ? { mode: "deadline", hand: build.job.deadline ? Math.min(1, Math.max(0, (build.job.deadline - now) / MAX_DEADLINE)) : 0 }
      : build.product === "run"
        ? { mode: "single", hand: 0 }
        : build.product === "seat"
          ? { mode: "month", hand: 0 }
          : { mode: null, hand: 0 };

  // The plates as one part: struck if any is, hollow while any waits to upload, solid when every one is in.
  const rack: Part = !plates.length ? { target: 0, status: "absent" } : { target: 1, status: plates.some((p) => p.status === "struck") ? "struck" : plates.some((p) => p.status === "hollow") ? "hollow" : "solid" };

  return {
    parts: { frame, head, arms, plates: rack, legs, core, stand },
    plates,
    labels: { skills: { catalog: seat ? build.skills.length : 0, own: seat ? build.uploads.length : 0, limit }, wallet, network, deliverable },
    dial,
    state: hire.active ? "active" : hire.signed ? "pending" : "draft",
  };
}

const STATUS: Record<PartStatus, string> = { absent: "not fitted", hollow: "fitted, hollow", solid: "fitted", struck: "struck" };

/** One part in words, for the strip's text and for assistive technology. */
export function partWords(key: PartKey, part: Part): string {
  const name = PARTS.find((p) => p.key === key)!.name;
  return `${name}: ${STATUS[part.status]}`;
}

/** What changed between two states of the figure, in one short line for a polite live region; null when nothing did. */
export function changeLine(before: Figure, after: Figure): string | null {
  const said: string[] = [];
  const was = before.parts;
  const now = after.parts;
  if (was.frame.target !== now.frame.target || was.frame.status !== now.frame.status) said.push(now.frame.target ? `Frame fitted${after.labels.deliverable ? `: ${after.dial.mode === "month" ? "a monthly seat" : after.dial.mode === "single" ? "a run" : "a job"}` : ""}` : "Frame removed");
  if (was.head.status !== now.head.status || was.head.target !== now.head.target) {
    said.push(now.head.status === "solid" ? "Head solid: the desk accepted the brief" : now.head.status === "struck" ? "Head struck: the desk declined the brief" : now.head.target ? "Head fitted: brief written, hollow until the desk accepts it" : "Head removed: the brief needs a fix");
  }
  if (was.arms.status !== now.arms.status || was.arms.target !== now.arms.target) said.push(now.arms.status === "solid" ? "Arms fitted" : now.arms.target ? "Arms hollow: the skills need a fix" : "Arms removed");
  const plates = (f: Figure) => new Map(f.plates.map((p) => [p.skill, p.status]));
  const a = plates(before);
  const b = plates(after);
  for (const [skill, status] of b) if (a.get(skill) !== status) said.push(status === "struck" ? `Plate struck: ${skill}` : status === "hollow" ? `Plate added, hollow until it uploads: ${skill}` : `Plate added: ${skill}`);
  for (const skill of a.keys()) if (!b.has(skill)) said.push(`Plate removed: ${skill}`);
  if (was.legs.status !== now.legs.status) said.push(now.legs.status === "solid" ? "Legs fitted: terms set" : now.legs.status === "hollow" ? "Legs hollow: the terms need a fix" : "Legs removed");
  if (was.core.status !== now.core.status) said.push(now.core.status === "solid" ? "Core filled: the money is in" : now.core.status === "hollow" ? "Core fitted, empty until you pay" : "Core removed");
  if (was.stand.status !== now.stand.status) said.push(now.stand.status === "solid" ? "Stand raised: active" : now.stand.status === "hollow" ? "Stand fitted: signed, pending until the chain confirms" : "Stand removed");
  return said.length ? said.join(". ") : null;
}
