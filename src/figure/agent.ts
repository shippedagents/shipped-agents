// One order's agent: its body from the kit's assembler, and the mounts its skills' fittings take, in the order the
// skills are picked. The first fittings are the kit's own for that body; the rest are drawn from the same seed among
// the mounts left, and a fitting is placed only where every one of the kit's rules passes. The kit may draw a body
// without shoulder guards; an order's agent always has a pair, since its skills bring them.

import { createKit, hashOf, isSeed, issuedIn, MOUNTS, orderOf, pickOf, type Kit, type KitApi, type Placement, type Recipe } from "./kit.ts";
import { layoutRobot, type Layout } from "./layout.ts";
import { checkFitting } from "./rules.ts";

/** The most fittings one agent carries: the kit's own limit. Skills beyond it are counted, not drawn. */
export const FITTINGS = 3;

export interface Agent {
  seed: string;
  version: number;
  recipe: Recipe;
  layout: Layout;
}

/** The fitting candidates after the kit's own: every other mount in the seed's order, each with the seed's type. */
function extraPlacements(kit: KitApi, seed: string, version: number, taken: readonly Placement[]): Placement[] {
  const per = kit.attachSets(version).per;
  return MOUNTS.filter((m) => !taken.some((t) => t.mount === m) && per[m]!.length)
    .map((m) => ({ m, key: hashOf(seed, "mount", m) }))
    .sort((a, b) => a.key - b.key || (a.m < b.m ? -1 : 1))
    .map(({ m }) => ({ mount: m, type: per[m]![pickOf(per[m]!.length, seed, "fitting", m)]! }));
}

export function agentOf(kit: Kit, seed: string, version = kit.version, api: KitApi = createKit(kit)): Agent {
  if (!isSeed(seed)) throw new Error("An agent's seed is a draft id: a lowercase UUID.");
  if (!issuedIn(kit, version)) throw new Error(`This kit holds no agents at version ${version}; it issued ${kit.issued.join(", ")}.`);
  const kitBody = api.recipe(seed, { version, order: orderOf(api, seed, version) });
  // Every agent wears shoulder guards, which its skills bring: where the kit's draw has none, the seed picks a pair.
  const guards = api.eligible("shoulder", kitBody.build, version).filter((id) => id !== "none");
  const body = kitBody.slots.shoulder === "none" && guards.length ? { ...kitBody, slots: { ...kitBody.slots, shoulder: guards[pickOf(guards.length, seed, "shoulder")]! } } : kitBody;
  const candidates = [...body.attach, ...extraPlacements(api, seed, version, body.attach)];
  const trial = layoutRobot({ ...body, attach: candidates }, kit);
  const placed = new Set(trial.fittings.filter((f) => checkFitting(trial, f).length === 0).map((f) => f.mount));
  const attach = candidates.filter((c) => placed.has(c.mount)).slice(0, FITTINGS);
  const recipe = { ...body, attach };
  return { seed, version, recipe, layout: layoutRobot(recipe, kit) };
}

/** Every file one agent draws from: its body, its fittings, and its core's gold layer apart, which loads only once money is in. */
export function filesOf(agent: Agent) {
  const body = [...new Set(agent.layout.items.map((i) => i.part.file))];
  return { body, core: agent.layout.core.file, bytes: new Map(agent.layout.items.map((i) => [i.part.file, i.part.bytes])) };
}
