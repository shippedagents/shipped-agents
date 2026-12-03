// The picture beside the build sheet takes its shape from the order: the brief brings the torso once it is written and
// the head once the desk accepts it, the skills step the arms and the shoulder guards, the terms the hips and the legs,
// and money in lights the core. A declined brief or a step with a problem brings nothing. The picture is decoration;
// the build sheet's steps say where the order stands.

import type { Errors } from "./hire.ts";
import type { Build, StepKey } from "./console.ts";

/** The figure module's pose: one scalar per part, 0 absent and 1 seated, and the core lit at `paid` 1. */
export interface Pose {
  torso: number;
  head: number;
  armL: number;
  armR: number;
  shoulderL: number;
  shoulderR: number;
  hips: number;
  legL: number;
  legR: number;
  paid: number;
}

export interface PoseInput {
  build: Build;
  problems: Record<StepKey, Errors>;
  /** The desk's answer on the brief as it stands, or none yet. */
  verdict: "accepted" | "declined" | null;
  /** Whether the hire is recorded, which the desk does only for a brief it took. */
  recorded: boolean;
  /** Whether the money is in: a job funded, a run or a seat paid. */
  paid: boolean;
}

const clear = (errors: Errors) => Object.keys(errors).length === 0;

export function poseOf({ build, problems, verdict, recorded, paid }: PoseInput): Pose {
  const takes = build.product === "job" || build.product === "seat";
  const written = verdict !== "declined" && build.brief.trim() !== "" && clear(problems.brief) ? 1 : 0;
  const accepted = written && (verdict === "accepted" || recorded) ? 1 : 0;
  // A run takes no skills, so choosing it answers the step; a job or a seat answers it with a pick, an upload or Continue.
  const answered = build.product === "run" || (takes && (build.skills.length > 0 || build.uploads.length > 0 || build.confirmed.includes("skills")));
  const skills = answered && clear(problems.skills) ? 1 : 0;
  const terms = build.product !== null && clear(problems.terms) ? 1 : 0;
  return { torso: written, head: accepted, armL: skills, armR: skills, shoulderL: skills, shoulderR: skills, hips: terms, legL: terms, legR: terms, paid: paid ? 1 : 0 };
}

/** A hire's figure as its task shows it: whole, its core lit while the money is in. */
export const wholePose = (paid: boolean): Pose => ({ torso: 1, head: 1, armL: 1, armR: 1, shoulderL: 1, shoulderR: 1, hips: 1, legL: 1, legR: 1, paid: paid ? 1 : 0 });

/** The figure module's 128-bit seed from a draft's id: the UUID's 32 hex digits. */
export const seedOf = (id: string) => id.replace(/-/g, "").toLowerCase();
