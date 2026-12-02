// What the picture beside the build sheet shows, as a pure function of the build. The picture is decoration and the
// screen reader never meets it: the build sheet's steps say where the order stands. The brief orders the head and the
// torso, the skills the arms and the shoulder guards, the terms the hips and the legs, and money the core, and each
// shows no more than the form says.

import type { Errors } from "./hire.ts";
import type { Build, StepKey } from "./console.ts";
import type { Staged } from "./uploads.ts";

export type PartKey = "head" | "torso" | "arms" | "shoulders" | "hips" | "legs" | "core";
export type PartStatus = "absent" | "hollow" | "solid" | "struck";

export interface Part {
  target: 0 | 1;
  status: PartStatus;
}

/** A chosen skill, drawn as a fitting at one of the agent's mounts while there is a mount for it. */
export interface Fitting extends Part {
  skill: string;
  /** A catalog skill at its listed version, or one of the client's own. */
  source: "catalog" | "own";
}

export interface Figure {
  parts: Record<PartKey, Part>;
  fittings: Fitting[];
}

export interface FigureInput {
  build: Build;
  problems: Record<StepKey, Errors>;
  /** Whether the hire is recorded, and whether its money is in. */
  hire: { accepted: boolean; paid: boolean };
  /**
   * The desk's answer on the brief as it stands, before signing or at it: accepted after every check it runs, declined,
   * or none yet (unchecked, changed since, or read by the fixed rules alone).
   */
  verdict: "accepted" | "declined" | null;
  /** The folder checked last, when it is refused: its fitting shows struck until a corrected one replaces it. */
  refused: string | null;
}

const bad = (errors: Errors) => Object.keys(errors).length > 0;
const ABSENT: Part = { target: 0, status: "absent" };

const fittingOf = (u: Staged): Fitting => ({ skill: u.name, source: "own", target: 1, status: u.state === "loaded" ? "solid" : u.state === "refused" ? "struck" : "hollow" });

export function figureOf({ build, problems, hire, verdict, refused }: FigureInput): Figure {
  const chosen = build.product !== null;
  const confirmed = (step: StepKey) => build.confirmed.includes(step);
  const takes = build.product === "job" || build.product === "seat";
  // The brief: hollow until the desk accepts it, at step 02 or when the hire is recorded; struck when it declines.
  const brief: Part = verdict === "declined" ? { target: 1, status: "struck" } : bad(problems.brief) ? (confirmed("brief") ? { target: 1, status: "hollow" } : ABSENT) : { target: 1, status: verdict === "accepted" || hire.accepted ? "solid" : "hollow" };
  // The skills: a run takes none, so its engagement answers the step; a job or a seat answers it with a pick, an upload
  // or Continue.
  const answered = build.product === "run" || (takes && (build.skills.length > 0 || build.uploads.length > 0 || confirmed("skills")));
  const skills: Part = !answered ? ABSENT : { target: 1, status: bad(problems.skills) ? "hollow" : "solid" };
  const terms: Part = !chosen ? ABSENT : bad(problems.terms) ? (confirmed("terms") ? { target: 1, status: "hollow" } : ABSENT) : { target: 1, status: "solid" };
  // Gold, in the drawing, means money: the core fills only once the client has paid or funded.
  const core: Part = !chosen ? ABSENT : { target: 1, status: hire.paid ? "solid" : "hollow" };

  const fittings: Fitting[] = !takes
    ? []
    : [
        ...build.skills.map((skill): Fitting => ({ skill, source: "catalog", target: 1, status: "solid" })),
        ...(build.product === "seat" ? build.uploads.map(fittingOf) : []),
        ...(build.product === "seat" && refused && !build.uploads.some((u) => u.name === refused) ? [{ skill: refused, source: "own" as const, target: 1 as const, status: "struck" as const }] : []),
      ];

  return {
    parts: { head: brief, torso: brief, arms: skills, shoulders: skills, hips: terms, legs: terms, core },
    fittings,
  };
}
