// The desk's side of an agent's figure: the hash of the body a figure draws, which a recorded hire claims so no two
// recorded hires show the same body. It covers what is drawn on every agent, the build and the seven body parts, and
// leaves out the fittings (decoration for the skills, absent on hires with none) and the kit version (a part keeps its
// id across versions).

import { createHash } from "node:crypto";
import { agentOf } from "./agent.ts";
import { isSeed, type Kit } from "./kit.ts";

export interface FigureRef {
  seed: string;
  kit: number;
}

/** Whether `kit` can draw `figure`: a draft id at a kit version it holds. */
export const drawable = (kit: Kit | null, figure: FigureRef) => Boolean(kit && isSeed(figure.seed) && Number.isInteger(figure.kit) && figure.kit >= 1 && figure.kit <= kit.version);

/** The sha256 of the body a figure draws: its build and its seven parts by id, in a fixed order. */
export function bodyOf(kit: Kit, figure: FigureRef): string {
  const { recipe } = agentOf(kit, figure.seed, figure.kit);
  const parts = Object.entries(recipe.slots).sort(([a], [b]) => (a < b ? -1 : 1));
  return createHash("sha256").update(JSON.stringify({ build: recipe.build, parts })).digest("hex");
}

export const sameFigure = (a: FigureRef | null | undefined, b: FigureRef | null | undefined) => Boolean(a && b && a.seed === b.seed && a.kit === b.kit);
