// The desk's side of an agent's figure: the hash of the recipe a figure resolves to, which a recorded hire claims so no
// other order draws the same agent. Two seeds that resolve to the same parts and fittings have the same recipe.

import { createHash } from "node:crypto";
import { agentOf } from "./agent.ts";
import { isSeed, type Kit } from "./kit.ts";

export interface FigureRef {
  seed: string;
  kit: number;
}

/** Whether `kit` can draw `figure`: a draft id at a kit version it holds. */
export const drawable = (kit: Kit | null, figure: FigureRef) => Boolean(kit && isSeed(figure.seed) && Number.isInteger(figure.kit) && figure.kit >= 1 && figure.kit <= kit.version);

/** The sha256 of the agent's resolved recipe: its kit version, its build, every part and every fitting, in a fixed order. */
export function recipeOf(kit: Kit, figure: FigureRef): string {
  const { recipe } = agentOf(kit, figure.seed, figure.kit);
  const parts = Object.entries(recipe.slots).sort(([a], [b]) => (a < b ? -1 : 1));
  const text = JSON.stringify({ kit: recipe.version, build: recipe.build, parts, fittings: recipe.attach.map((a) => [a.mount, a.type]) });
  return createHash("sha256").update(text).digest("hex");
}

export const sameFigure = (a: FigureRef | null | undefined, b: FigureRef | null | undefined) => Boolean(a && b && a.seed === b.seed && a.kit === b.kit);
