// The parts kit's rules, measured on a laid-out agent from its placed parts alone: hands, hips, proportions, fit to the
// build, and fittings on their mounts. Returns every failure as { rule, why }. The assembler places a fitting only
// where these pass, and the tests run them over thousands of agents.

import type { Recipe } from "./kit.ts";
import { at, chestWindow, handOverHip, mountOf, nearBand, outline, RULES, ringOf, solidBands, spanOf, topOf, widest, type Item, type Layout } from "./layout.ts";

export type Rule = "hands" | "hips" | "proportion" | "fit" | "fitting";
export interface Failure {
  rule: Rule;
  why: string;
}

const TOL = 0.015;
const silHeight = (part: Item["part"]) => {
  const pr = part.profile;
  return pr[pr.length - 1]![0] - pr[0]![0] + (pr[1]![0] - pr[0]![0]);
};
const side = (s: number) => (s < 0 ? "viewer-left" : "viewer-right");

/** The body's rules: hands, hips, proportions and fit. */
export function checkBody(L: Layout, recipe: Pick<Recipe, "build">): Failure[] {
  const out: Failure[] = [];
  const fail = (rule: Rule, why: string) => out.push({ rule, why });
  const torso = L.torso;
  const arms = L.items.filter((i) => i.part.slot === "arm").sort((a, b) => a.pivot[0] - b.pivot[0]);
  const legs = L.items.filter((i) => i.part.slot === "leg").sort((a, b) => a.pivot[0] - b.pivot[0]);
  const pel = L.items.find((i) => i.part.slot === "pelvis");
  const head = L.items.find((i) => i.part.slot === "head");
  if (arms.length !== 2 || legs.length !== 2 || !pel) {
    fail("fit", `${arms.length} arms, ${legs.length} legs, ${pel ? "a" : "no"} hip block`);
    return out;
  }
  const axis = (at(torso, "shoulderL")[0] + at(torso, "shoulderR")[0]) / 2;
  const waistY = at(torso, "waist")[1];
  // Hands: mirror images; upper arm outside the chest and attached; hand outside the hip; fingers down.
  const [vl, vr] = arms as [Item, Item];
  if (vl.file !== vr.file || Math.abs(vl.pivot[0] + vr.pivot[0] - 2 * axis) > 1e-6 || Math.abs(vl.pivot[1] - vr.pivot[1]) > 1e-6 || vl.mirror === vr.mirror || Math.abs(vl.angle + vr.angle) > 1e-9) fail("hands", "arms are not mirror images");
  const torsoO = outline(torso);
  for (const [arm, s] of [[vl, -1], [vr, 1]] as const) {
    const o = outline(arm);
    for (const [y, l, r] of o.slice(0, Math.round(o.length / 3))) {
      const t = nearBand(torsoO, y);
      if (!t || Math.abs(t[0] - y) > 0.08) continue;
      const over = s < 0 ? r - t[1] : t[2] - l;
      if (over > TOL) {
        fail("hands", `${side(s)} upper arm over the chest by ${over.toFixed(3)}`);
        break;
      }
    }
    const inside = handOverHip(arm, [legs[s < 0 ? 0 : 1]!, pel], s);
    if (inside > TOL) fail("hands", `${side(s)} hand inside the hip by ${inside.toFixed(3)}`);
    const t = nearBand(torsoO, arm.pivot[1])!;
    const top = o.slice(0, Math.max(2, Math.round(o.length / 3)));
    const gap = s < 0 ? t[1] - Math.max(...top.map((b) => b[2])) : Math.min(...top.map((b) => b[1])) - t[2];
    if (gap > 0.08) fail("hands", `${side(s)} arm stands ${gap.toFixed(3)} off the torso`);
    const sk = arm.part.sockets;
    if (!(sk.end![1] > sk.top![1]) || Math.abs(arm.angle) > 0.28) fail("hands", "fingers do not point down");
    if (arm.mirror !== (s < 0 ? arm.part.side === "R" : arm.part.side !== "R")) fail("hands", "arm mirrored the wrong way for its side");
  }
  if (head && Math.abs(at(head, "neck")[1] - at(torso, "neck")[1]) > 0.03) fail("fit", "head does not meet the collar");
  // Hips: a hip block under the waist ring, at least as wide as the ring and wider than tall; each leg hangs from a hip
  // socket and starts below the torso.
  const ring = ringOf(torso);
  const hipW = widest(pel.part) * pel.s;
  if (hipW < ring - 1e-6) fail("hips", `hip block ${hipW.toFixed(3)} narrower than the waist ring ${ring.toFixed(3)}`);
  if (widest(pel.part) <= silHeight(pel.part)) fail("hips", "hip block not wider than tall");
  if (at(pel, "waist")[1] < waistY - 0.03) fail("hips", "hip block over the chest");
  const sockets = [at(pel, "hipR"), at(pel, "hipL")];
  legs.forEach((leg, i) => {
    const d = Math.hypot(leg.pivot[0] - sockets[i]![0], leg.pivot[1] - sockets[i]![1]);
    if (d > 0.03) fail("hips", `${side(i ? 1 : -1)} leg ${d.toFixed(3)} from its hip socket`);
    if (Math.min(...outline(leg).map(([y]) => y)) < waistY - 0.02) fail("hips", `${side(i ? 1 : -1)} leg starts under the chest`);
    if (Math.abs(leg.angle) > 0.0873 + 1e-9 || leg.angle * (i ? -1 : 1) < -1e-9) fail("hips", `${side(i ? 1 : -1)} leg turned ${(leg.angle * 57.3).toFixed(1)} degrees, more than 5 or inward`);
  });
  const [l0, l1] = legs as [Item, Item];
  if (l0.file !== l1.file || Math.abs(l0.angle + l1.angle) > 1e-9 || l0.mirror === l1.mirror) fail("hips", "legs are not mirror images");
  // The legs never cross: the near leg's inner edge right of the far leg's at every height.
  const lo0 = outline(l0);
  const cross = Math.max(
    ...outline(l1).map(([y, l]) => {
      const b = nearBand(lo0, y);
      return b && Math.abs(b[0] - y) < 0.08 ? b[2] - l : -Infinity;
    }),
  );
  if (cross > 1e-9) fail("hips", `legs cross by ${cross.toFixed(3)}`);
  // Proportions.
  const span = spanOf(torso);
  const hipY = (sockets[0]![1] + sockets[1]![1]) / 2;
  const sole = Math.max(...legs.map((l) => at(l, "end")[1]));
  const knee = Math.min(...legs.map((l) => at(l, "top")[1] + RULES.knee * (at(l, "end")[1] - at(l, "top")[1])));
  for (const arm of arms) {
    const w = widest(arm.part) * arm.s;
    if (w > RULES.armWide * span + 1e-9) fail("proportion", `arm ${((w / span) * 100).toFixed(1)}% of the shoulder span`);
    const end = at(arm, "end")[1];
    if (end < hipY - 1e-9 || end > knee + 1e-9) fail("proportion", `hand ends ${end < hipY ? "above the hip socket" : "below the knee"}`);
  }
  if (head) {
    const hr = (widest(head.part) * head.s) / span;
    if (hr < RULES.head[0] || hr > RULES.head[1]) fail("proportion", `head ${(hr * 100).toFixed(1)}% of the shoulder span`);
  }
  const crown = Math.min(topOf(torso), head ? topOf(head) : Infinity);
  const lf = (sole - hipY) / (sole - crown);
  if (lf < RULES.legs[0] - 1e-9 || lf > RULES.legs[1] + 1e-9) fail("proportion", `legs ${(lf * 100).toFixed(1)}% of the standing height`);
  // Fit to the build.
  for (const it of L.items) {
    const f = it.part.fits;
    if (["torso", "pelvis", "shoulder", "arm", "leg"].includes(it.part.slot) && !(f === "all" || f.includes(recipe.build) || f.includes("all"))) fail("fit", `${it.part.id} does not fit ${recipe.build}`);
    if (it.part.unfit?.[recipe.build]) fail("fit", `${it.part.id} marked unfit for ${recipe.build}`);
  }
  for (const why of L.misfit) fail("fit", `layout: ${why}`);
  return out;
}

/**
 * One fitting's rules: on a mount it may take, touching the piece it sits on, in its place there; never between the
 * legs, over the chest window or over a hand.
 */
export function checkFitting(L: Layout, a: Item): Failure[] {
  const out: Failure[] = [];
  const fail = (why: string) => out.push({ rule: "fitting", why });
  const torso = L.torso;
  const arms = L.items.filter((i) => i.part.slot === "arm").sort((x, y) => x.pivot[0] - y.pivot[0]);
  const legs = L.items.filter((i) => i.part.slot === "leg").sort((x, y) => x.pivot[0] - y.pivot[0]);
  const pel = L.items.find((i) => i.part.slot === "pelvis");
  if (arms.length !== 2 || legs.length !== 2 || !pel || !a.mount || !a.host) {
    fail("no body to mount on");
    return out;
  }
  const id = a.part.id;
  const axis = (at(torso, "shoulderL")[0] + at(torso, "shoulderR")[0]) / 2;
  const shoulderY = (at(torso, "shoulderL")[1] + at(torso, "shoulderR")[1]) / 2;
  const waistY = at(torso, "waist")[1];
  const torsoO = outline(torso);
  const sockets = [at(pel, "hipR"), at(pel, "hipL")];
  const hipY = (sockets[0]![1] + sockets[1]![1]) / 2;
  const knee = Math.min(...legs.map((l) => at(l, "top")[1] + RULES.knee * (at(l, "end")[1] - at(l, "top")[1])));
  const { kind, side: ms } = mountOf(a.mount);
  if (!(a.part.mounts ?? []).includes(kind)) fail(`${id} on ${a.mount}, a mount it may not take`);
  // Touching: a band of the fitting meets a solid band of its host at the same height.
  const ao = outline(a);
  const host = solidBands(a.host);
  const step = (o: [number, number, number][]) => (o[o.length - 1]![0] - o[0]![0]) / Math.max(1, o.length - 1);
  const dy = Math.max(step(ao), step(outline(a.host)));
  if (!ao.some(([y, l, r]) => host.some(([hy, hl, hr]) => Math.abs(hy - y) <= dy && Math.min(r, hr) - Math.max(l, hl) > -0.01))) fail(`${id} on ${a.mount} does not touch its ${a.host.part.slot}`);
  // Where on its host: each mount kind has its place.
  const cx = (Math.min(...ao.map((b) => b[1])) + Math.max(...ao.map((b) => b[2]))) / 2;
  const cy = (ao[0]![0] + ao[ao.length - 1]![0]) / 2;
  const tb = nearBand(torsoO, cy)!;
  const placed: Record<string, () => boolean> = {
    shoulderTop: () => cy < shoulderY,
    torsoSide: () => cy >= shoulderY && cy <= waistY && Math.abs(cx - (ms < 0 ? tb[1] : tb[2])) <= 0.2,
    backTop: () => ao[0]![0] < shoulderY && cx > Math.min(...torsoO.map((b) => b[1])) && cx < Math.max(...torsoO.map((b) => b[2])),
    backWaist: () => Math.abs(cy - waistY) <= 0.35 && (cx - axis) * ms >= (tb[2] - tb[1]) / 2 - 0.1,
    foreArmOuter: () => {
      const arm = arms[ms < 0 ? 0 : 1]!;
      const t = (cy - arm.pivot[1]) / (at(arm, "end")[1] - arm.pivot[1]);
      return t >= 0.4 && t <= 0.8;
    },
    thighOuter: () => {
      const b = nearBand(outline(legs[ms < 0 ? 0 : 1]!), cy)!;
      return cy >= hipY && cy <= knee && (cx - (b[1] + b[2]) / 2) * ms >= -0.02;
    },
  };
  if (placed[kind] && !placed[kind]()) fail(`${id} on ${a.mount} is off its place`);
  const lo = outline(legs[0]!);
  const ro = outline(legs[1]!);
  for (const [y, l, r] of ao) {
    if (y <= hipY) continue;
    const bl = nearBand(lo, y);
    const br = nearBand(ro, y);
    if (!bl || !br || Math.abs(bl[0] - y) > 0.08 || Math.abs(br[0] - y) > 0.08) continue;
    if (Math.min(r, br[1]) - Math.max(l, bl[2]) > TOL) {
      fail(`${id} on ${a.mount} between the legs`);
      break;
    }
  }
  const cw = chestWindow(torso);
  if (a.layer > torso.layer && ao.some(([y, l, r]) => y > cw.y0 && y < cw.y1 && Math.min(r, cw.x1) - Math.max(l, cw.x0) > 0)) fail(`${id} on ${a.mount} over the chest window`);
  for (const arm of arms) {
    if (a.layer < arm.layer) continue;
    const o = outline(arm);
    const hand = o.slice(-4);
    const hdy = (o[o.length - 1]![0] - o[0]![0]) / o.length;
    if (ao.some(([y, l, r]) => hand.some(([hy, hl, hr]) => Math.abs(hy - y) <= hdy && Math.min(r, hr) - Math.max(l, hl) > TOL))) fail(`${id} on ${a.mount} over a hand`);
  }
  return out;
}

/** Every rule on a laid-out agent and its fittings. */
export const checkRobot = (L: Layout, recipe: Pick<Recipe, "build">): Failure[] => [...checkBody(L, recipe), ...L.fittings.flatMap((f) => checkFitting(L, f))];
