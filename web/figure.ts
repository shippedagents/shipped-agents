// The agent beside the build sheet, as a pure function of the build: seven parts, each with a target (0, not fitted;
// 1, fitted) and a status, a fitting per chosen skill, the labels pinned to it, and the hire's state. The brief orders
// the head and the torso, the skills the arms and the shoulder guards, the terms the hips and the legs, and money the
// core. The drawing and the plain strip both read this, and so does the line that says what changed. A part never
// shows more than the form says: blocked steps leave their part hollow, and the core stays hollow until money is in.

import type { Errors } from "./hire.ts";
import type { Build, StepKey } from "./console.ts";
import type { Product } from "./routes.ts";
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
  labels: { engagement: Product | null; skills: { catalog: number; own: number; limit: number; shown: number }; wallet: string; network: string; deliverable: string | null };
  state: "draft" | "pending" | "active";
}

/** The most fittings the drawing places on one agent; the rest are counted in the label. */
export const FITTINGS = 3;

/** The step each part stands for, in the order the strip shows them. */
export const PARTS: readonly { key: PartKey; step: StepKey; name: string }[] = [
  { key: "head", step: "brief", name: "Head" },
  { key: "torso", step: "brief", name: "Torso" },
  { key: "arms", step: "skills", name: "Arms" },
  { key: "shoulders", step: "skills", name: "Shoulder guards" },
  { key: "hips", step: "terms", name: "Hips" },
  { key: "legs", step: "terms", name: "Legs" },
  { key: "core", step: "wallet", name: "Core" },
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
  /** The folder checked last, when it is refused: its fitting shows struck until a corrected one replaces it. */
  refused: string | null;
}

const bad = (errors: Errors) => Object.keys(errors).length > 0;
const ABSENT: Part = { target: 0, status: "absent" };

const fittingOf = (u: Staged): Fitting => ({ skill: u.name, source: "own", target: 1, status: u.state === "loaded" ? "solid" : u.state === "refused" ? "struck" : "hollow" });

export function figureOf({ build, problems, limit, network, wallet, hire, verdict, refused }: FigureInput): Figure {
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

  const deliverable = build.product === "job" ? build.job.title.trim() || null : build.product === "run" ? (() => {
    try {
      return new URL(build.run.docsUrl).host || null;
    } catch {
      return null;
    }
  })() : build.product === "seat" ? (build.renew ? `Seat ${build.renew}, renewed` : "Monthly seat") : null;

  const seat = build.product === "seat";
  return {
    parts: { head: brief, torso: brief, arms: skills, shoulders: skills, hips: terms, legs: terms, core },
    fittings,
    labels: { engagement: build.product, skills: { catalog: takes ? build.skills.length : 0, own: seat ? build.uploads.length : 0, limit, shown: Math.min(FITTINGS, fittings.length) }, wallet, network, deliverable },
    state: hire.active ? "active" : hire.signed ? "pending" : "draft",
  };
}

const STATUS: Record<PartStatus, string> = { absent: "not fitted", hollow: "fitted, hollow", solid: "fitted", struck: "struck" };

/** One part in words, for the strip's text and for assistive technology. */
export function partWords(key: PartKey, part: Part): string {
  const name = PARTS.find((p) => p.key === key)!.name;
  return `${name}: ${STATUS[part.status]}`;
}

/** The fittings in words: how many are on the agent and which wait or are struck. */
export function fittingWords(f: Figure): string {
  const { fittings } = f;
  if (!fittings.length) return "Fittings: none, one for each skill you pick";
  const waiting = fittings.filter((x) => x.status === "hollow").map((x) => x.skill);
  const struck = fittings.filter((x) => x.status === "struck").map((x) => x.skill);
  const shown = f.labels.skills.shown;
  const more = fittings.length - shown;
  return [
    `Fittings: ${shown} on the agent${more ? `, ${more} more counted under Skills` : ""}`,
    ...(waiting.length ? [`hollow until it uploads: ${waiting.join(", ")}`] : []),
    ...(struck.length ? [`struck: ${struck.join(", ")}`] : []),
  ].join("; ");
}

const ENGAGEMENT: Record<Product, string> = { job: "a job", run: "a run", seat: "a monthly seat" };

/** What changed between two states of the figure, in one short line for a polite live region; null when nothing did. */
export function changeLine(before: Figure, after: Figure): string | null {
  const said: string[] = [];
  const was = before.parts;
  const now = after.parts;
  const moved = (key: PartKey) => was[key].status !== now[key].status || was[key].target !== now[key].target;
  if (before.labels.engagement !== after.labels.engagement) said.push(after.labels.engagement ? `Engagement: ${ENGAGEMENT[after.labels.engagement]}` : "Engagement cleared");
  if (moved("head")) {
    said.push(now.head.status === "solid" ? "Head and torso solid: the desk accepted the brief" : now.head.status === "struck" ? "Head and torso struck: the desk declined the brief" : now.head.target ? "Head and torso fitted: brief written, hollow until the desk accepts it" : "Head and torso removed: the brief needs a fix");
  }
  if (moved("arms")) said.push(now.arms.status === "solid" ? "Arms and shoulder guards fitted" : now.arms.target ? "Arms and shoulder guards hollow: the skills need a fix" : "Arms and shoulder guards removed");
  const fittings = (f: Figure) => new Map(f.fittings.map((p) => [p.skill, p.status]));
  const a = fittings(before);
  const b = fittings(after);
  for (const [skill, status] of b) if (a.get(skill) !== status) said.push(status === "struck" ? `Fitting struck: ${skill}` : status === "hollow" ? `Fitting added, hollow until it uploads: ${skill}` : `Fitting added: ${skill}`);
  for (const skill of a.keys()) if (!b.has(skill)) said.push(`Fitting removed: ${skill}`);
  if (moved("legs")) said.push(now.legs.status === "solid" ? "Hips and legs fitted: terms set" : now.legs.status === "hollow" ? "Hips and legs hollow: the terms need a fix" : "Hips and legs removed");
  if (was.core.status !== now.core.status) said.push(now.core.status === "solid" ? "Core filled: the money is in" : now.core.status === "hollow" ? "Core fitted, empty until you pay" : "Core removed");
  if (before.state !== after.state) said.push(after.state === "active" ? "Active" : after.state === "pending" ? "Signed, pending until the chain confirms" : "Not signed");
  return said.length ? said.join(". ") : null;
}
