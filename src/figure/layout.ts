// Lays an agent out from its recipe: every part placed by matching one of its sockets to a point of the skeleton, at
// its slot's size scaled by the build, in skeleton units (the torso's width is 1 on the standard build, y grows
// downward, the torso's neck at the origin). A part used on the robot's right is the left one mirrored. A port of the
// parts kit's own layout; the web app's canvas and the record pages' drawing both place parts from this.

import { MOUNT_KINDS, type BuildName, type Kit, type KitPart, type Point, type Recipe } from "./kit.ts";

export interface Build {
  /** The torso's shoulder width in torso units. */
  torso: number;
  /** The head's width as a share of the shoulder span. */
  head: number;
  /** The legs (hip socket to sole) as a share of the standing height: the preference, and its range. */
  leg: number;
  legs: [number, number];
  /** Where the fingertips end between the hip socket (0) and the knee (1): the preference, and its range. */
  hand: number;
  hands: [number, number];
  /** The hip block's width as a share of the shoulder span. */
  hip: number;
  gap: number;
}

export const BUILDS: Record<BuildName, Build> = {
  standard: { torso: 1, head: 0.38, leg: 0.5, legs: [0.47, 0.52], hand: 0.5, hands: [0.15, 0.85], hip: 0.7, gap: 0.035 },
  heavy: { torso: 1.18, head: 0.31, leg: 0.47, legs: [0.45, 0.49], hand: 0.6, hands: [0.25, 0.95], hip: 0.76, gap: 0.035 },
  lanky: { torso: 0.86, head: 0.41, leg: 0.53, legs: [0.49, 0.55], hand: 0.65, hands: [0.05, 0.95], hip: 0.62, gap: 0.04 },
  blocky: { torso: 1.1, head: 0.34, leg: 0.47, legs: [0.45, 0.49], hand: 0.35, hands: [0.05, 0.75], hip: 0.82, gap: 0.03 },
};

/**
 * The kit's proportion rules, for every build: an arm's widest part at most 45% of the shoulder span; the head 28 to
 * 45% of it; the legs 45 to 55% of the standing height; the knee at half the leg's length.
 */
export const RULES = { armWide: 0.45, head: [0.28, 0.45] as Point, legs: [0.45, 0.55] as Point, knee: 0.5 };

/** The figure's part each drawn piece belongs to: the order's answer that brings it. */
export type Piece = "torso" | "head" | "arms" | "shoulders" | "hips" | "legs" | "fitting";

export interface Item {
  file: string;
  x: number;
  y: number;
  w: number;
  h: number;
  mirror: boolean;
  layer: number;
  piece: Piece;
  s: number;
  part: KitPart;
  angle: number;
  pivot: Point;
  outline?: [number, number, number][];
  /** A fitting's mount and the piece it sits on. */
  mount?: string;
  host?: Item;
}

/** The chest window round the core, in core radii either side of its centre, at most 27% of the torso's width. */
export const WINDOW = { x: 1.6, y: 1.8, cap: 0.27 };

// Back to front: far arm, back module, far leg, hips, torso, near leg, head, near arm, fittings (each just above the
// piece it is mounted on).
const LAYER = { backWaist: -1, farArm: 0, farForeArm: 0.5, farPad: 1, farShoulderTop: 1.5, back: 2, backAttach: 3, farLeg: 4, farThigh: 4.5, pelvis: 5, torso: 6, torsoSide: 6.5, nearLeg: 7, nearThigh: 7.5, head: 8, nearArm: 9, nearForeArm: 9.5, nearPad: 10, nearShoulderTop: 10.5 };

/** A part's scale (units per pixel) from its slot's size along its axis. */
const scaleOf = (part: KitPart, k: number) => (part.units * k) / (part.axis === "w" ? part.size[0] : part.size[1]);

/** A part's widest silhouette row, in its own pixels. */
export const widest = (part: KitPart) => Math.max(...part.profile.map(([, a, b]) => b - a));

/** Places `part` at scale `s` so its socket `name` (its box centre if it has none) lands on T; mirror, then turn about T. */
function placeAt(part: KitPart, name: string, T: Point, s: number, layer: number, piece: Piece, mirror = false, angle = 0): Item {
  const sock = part.sockets[name] ?? [part.size[0] / 2, part.size[1] / 2];
  const sx = mirror ? part.size[0] - sock[0] : sock[0];
  return { file: part.file, x: T[0] - sx * s, y: T[1] - sock[1] * s, w: part.size[0] * s, h: part.size[1] * s, mirror, layer, piece, s, part, angle, pivot: [T[0], T[1]] };
}

/** A point of a part's own pixels, where it lands once placed (mirror, then the turn about the pivot). */
export function landed(item: Item, px: number, py: number): Point {
  const x = item.x + (item.mirror ? item.part.size[0] - px : px) * item.s;
  const y = item.y + py * item.s;
  if (!item.angle) return [x, y];
  const [cx, cy] = item.pivot;
  const c = Math.cos(item.angle);
  const sn = Math.sin(item.angle);
  return [cx + (x - cx) * c - (y - cy) * sn, cy + (x - cx) * sn + (y - cy) * c];
}

/** A socket of a placed item, in units. */
export function at(item: Item, name: string): Point {
  const sock = item.part.sockets[name];
  if (!sock) throw new Error(`${item.part.id} has no ${name} socket.`);
  return landed(item, sock[0], sock[1]);
}

/** The placed silhouette's left and right edges, band by band: [y, x left, x right]. */
export function outline(item: Item): [number, number, number][] {
  if (item.outline) return item.outline;
  item.outline = item.part.profile.map(([py, a, b]) => {
    const p = landed(item, a, py);
    const q = landed(item, b, py);
    return [(p[1] + q[1]) / 2, Math.min(p[0], q[0]), Math.max(p[0], q[0])];
  });
  return item.outline;
}

export const nearBand = (o: [number, number, number][], y: number) => o.reduce<[number, number, number] | null>((b, e) => (!b || Math.abs(e[0] - y) < Math.abs(b[0] - y) ? e : b), null);
const edgeAt = (item: Item, y: number, side: number) => {
  const b = nearBand(outline(item), y);
  return b ? (side < 0 ? b[1] : b[2]) : 0;
};

/** A placed part's solid bands: at least a tenth of its widest, so a stray line is not taken for a surface. */
export function solidBands(item: Item) {
  const o = outline(item);
  const w = Math.max(...o.map(([, l, r]) => r - l));
  return o.filter(([, l, r]) => r - l >= 0.1 * w);
}
const surfaceTop = (item: Item, x: number) => solidBands(item).find(([, l, r]) => l <= x && x <= r)?.[0] ?? Infinity;

/** The silhouette's top (unturned parts), half a band beyond the outermost band centre. */
export function topOf(item: Item) {
  const pr = item.part.profile;
  return item.y + (pr[0]![0] - (pr[1]![0] - pr[0]![0]) / 2) * item.s;
}

/** The torso's shoulder span: its width at the shoulder sockets' height. */
export function spanOf(torso: Item) {
  const y = (at(torso, "shoulderL")[1] + at(torso, "shoulderR")[1]) / 2;
  const b = nearBand(outline(torso), y)!;
  return b[2] - b[1];
}

/** The torso's waist ring: its bottom band's width. */
export function ringOf(torso: Item) {
  const o = outline(torso);
  const b = o[o.length - 1]!;
  return b[2] - b[1];
}

export function chestWindow(torso: Item) {
  const [cx, cy] = at(torso, "core");
  const r = (torso.part.coreR ?? 20) * torso.s * 0.5;
  const half = Math.min(WINDOW.x * r, WINDOW.cap * widest(torso.part) * torso.s);
  return { x0: cx - half, x1: cx + half, y0: cy - WINDOW.y * r, y1: cy + WINDOW.y * r };
}

/**
 * How far a hand (the arm's bottom three bands) lies inside the hip's outer side at the same height: positive is over
 * the hip. side -1 the viewer's left, +1 the right. The layout and the check use this one measure.
 */
export function handOverHip(arm: Item, hipItems: Item[], side: number) {
  let worst = -Infinity;
  for (const [y, l, r] of outline(arm).slice(-3)) {
    const edges = hipItems.map((it) => nearBand(outline(it), y)).filter((e): e is [number, number, number] => !!e && Math.abs(e[0] - y) < 0.12);
    if (!edges.length) continue;
    const outer = side < 0 ? Math.min(...edges.map((e) => e[1])) : Math.max(...edges.map((e) => e[2]));
    worst = Math.max(worst, side < 0 ? r - outer : outer - l);
  }
  return worst;
}

/** A sided part is the viewer's-left drawing, mirrored for the right. side: -1 the viewer's left, +1 the right. */
const mirrorFor = (part: KitPart, side: number) => (side < 0 ? part.side === "R" : part.side !== "R");

/** A preferred value, then outward from it in steps, within a range. */
const fromPref = (pref: number, [a, b]: Point, step = 0.05) => {
  const out = [pref];
  for (let d = step; pref - d >= a - 1e-9 || pref + d <= b + 1e-9; d += step) {
    if (pref - d >= a - 1e-9) out.push(pref - d);
    if (pref + d <= b + 1e-9) out.push(pref + d);
  }
  return out;
};

/** A mount name's kind and side: 'thighOuterL' is the robot's left thigh, the viewer's right (+1). */
export const mountOf = (name: string) => ({ kind: name.slice(0, -1) as (typeof MOUNT_KINDS)[number], side: name.endsWith("L") ? 1 : -1 });

export interface Layout {
  items: Item[];
  axis: number;
  misfit: string[];
  span: number;
  ring: number;
  kneeY: number | null;
  fittings: Item[];
  arms: Record<number, Item>;
  head: Item | null;
  torso: Item;
  legs: { [-1]: Item; [1]: Item; hipX: number; hipY: number; L: number } | null;
  pelvis: Item | null;
  pads: Record<number, Item>;
  hipY: number | null;
  core: { x: number; y: number; r: number; file: string | null; w: number; h: number; ox: number; oy: number };
  bounds: { x0: number; x1: number; y0: number; y1: number };
}

/**
 * Lays an agent out in skeleton units. Every scale is solved inside the build's ranges so the agent meets RULES; a
 * body that cannot is still laid out, with the reasons in `misfit`. The kit issues only bodies with no misfit.
 */
export function layoutRobot(recipe: Pick<Recipe, "build" | "slots" | "attach">, kit: Pick<Kit, "parts">, builds: Record<BuildName, Build> = BUILDS): Layout {
  const byId = new Map(kit.parts.map((p) => [p.id, p]));
  const B = builds[recipe.build] ?? builds.standard;
  const P = (slot: keyof Recipe["slots"]) => {
    const id = recipe.slots[slot];
    return id && id !== "none" ? (byId.get(id) ?? null) : null;
  };
  const items: Item[] = [];
  const misfit: string[] = [];
  const g = B.gap;
  // The torso, scaled by the span of its shoulder sockets, its collar (neck socket) at the origin.
  const torsoPart = P("torso");
  if (!torsoPart) throw new Error(`The kit has no torso ${recipe.slots.torso}.`);
  const ts = torsoPart.sockets;
  const torso = placeAt(torsoPart, "neck", [0, 0], (B.torso * 0.9) / Math.abs(ts.shoulderL![0] - ts.shoulderR![0]), LAYER.torso, "torso");
  items.push(torso);
  const shoulder: Record<number, Point> = { [-1]: at(torso, "shoulderR"), [1]: at(torso, "shoulderL") };
  // The robot's axis: midway between its shoulders; the right side mirrors the left about it.
  const axis = (shoulder[-1]![0] + shoulder[1]![0]) / 2;
  const mx = (x: number) => 2 * axis - x;
  const span = spanOf(torso);
  const ring = ringOf(torso);
  const waist = at(torso, "waist");
  // The head: its width the build's share of the shoulder span, its neck ring on the collar.
  const headPart = P("head");
  const head = headPart ? placeAt(headPart, "neck", [at(torso, "neck")[0], 0.012], (B.head * span) / widest(headPart), LAYER.head, "head") : null;
  if (head) items.push(head);
  const crown = head ? Math.min(topOf(head), topOf(torso)) : topOf(torso);
  // The hip block under the waist ring, at least as wide as the ring; the legs hang from its hip sockets, as long as the
  // build's share of the standing height. If the legs would touch, they shorten within the build's range, then stand
  // apart (each turns outward about its hip socket, up to 5 degrees), then the block widens (up to the shoulder span).
  const pelvisPart = P("pelvis");
  const leg = P("leg");
  const arm = P("arm");
  const pad = P("shoulder");
  const placeHips = (w: number) => placeAt(pelvisPart!, "waist", [axis, waist[1] - 0.015], w / widest(pelvisPart!), LAYER.pelvis, "hips");
  const placeLegs = (pel: Item, f: number, angle: number) => {
    const legPart = leg!;
    const hipX = Math.abs(at(pel, "hipL")[0] - at(pel, "hipR")[0]) / 2;
    const hipY = (at(pel, "hipL")[1] + at(pel, "hipR")[1]) / 2;
    // The leg's drop from hip socket to sole, kept at the share however far it turns.
    const L = (f / (1 - f)) * (hipY - crown);
    let s = L / (legPart.sockets.end![1] - legPart.sockets.top![1]);
    const far = (k: number) => placeAt(legPart, "top", [axis - hipX, hipY], k, LAYER.farLeg, "legs", mirrorFor(legPart, -1), angle);
    if (angle) s *= L / (at(far(s), "end")[1] - hipY);
    return { [-1]: far(s), [1]: placeAt(legPart, "top", [axis + hipX, hipY], s, LAYER.nearLeg, "legs", mirrorFor(legPart, 1), -angle), hipX, hipY, L };
  };
  const legsClear = (legs: NonNullable<Layout["legs"]>) => Math.min(...outline(legs[-1]).map(([, , r]) => axis - r)) >= 0.012;
  let pel: Item | null = null;
  let legs: Layout["legs"] = null;
  if (pelvisPart && leg) {
    const lo = Math.max(B.hip * span, ring * 1.02);
    if (lo > span) misfit.push("waist ring wider than the shoulders");
    const shares = fromPref(B.leg, [B.legs[0], B.leg], 0.005);
    found: for (let w = Math.min(lo, span); w <= span + 1e-9; w += 0.04 * span) {
      pel = placeHips(w);
      for (const f of shares) {
        for (let angle = 0; angle <= 0.0873 + 1e-9; angle += 0.0175) {
          legs = placeLegs(pel, f, angle);
          if (legsClear(legs)) break found;
        }
      }
    }
    if (!legs || !legsClear(legs)) misfit.push("legs touch at every hip width");
    items.push(pel!, legs![-1], legs![1]);
  } else misfit.push("no hip block or no legs");
  // Arms: the fingertips end between the hip socket and the knee, the build's share of the way down; the arm's widest
  // part at most RULES.armWide of the shoulder span. The upper arm's body side meets the torso's outline from outside;
  // the arm turns outward about its joint (up to 16 degrees) and stands off (up to 0.05) only as far as its hand needs
  // to hang outside the hip. Reaches are tried from the build's preference outward.
  const sy = shoulder[-1]![1] + g * 0.4;
  const hips = legs ? [legs[-1], pel!] : [];
  const seat = (s: number) => {
    const armPart = arm!;
    const m = mirrorFor(armPart, -1);
    const o = outline(placeAt(armPart, "top", [0, 0], s, 0, "arms", m));
    const reach = Math.max(...o.slice(0, Math.max(2, Math.round(o.length * 0.35))).map(([, , r]) => r));
    let jx = Math.min(shoulder[-1]![0], edgeAt(torso, sy, -1)) - reach - 0.012;
    let angle = 0;
    let left = placeAt(armPart, "top", [jx, sy], s, LAYER.farArm, "arms", m);
    for (let i = 0; i < 16 && handOverHip(left, hips, -1) > -0.016; i++) {
      angle += 0.0175;
      left = placeAt(armPart, "top", [jx, sy], s, LAYER.farArm, "arms", m, angle);
    }
    const rest = Math.min(0.05, handOverHip(left, hips, -1) + 0.016);
    if (rest > 0) {
      jx -= rest;
      left = placeAt(armPart, "top", [jx, sy], s, LAYER.farArm, "arms", m, angle);
    }
    return { left, jx, angle, s, clear: handOverHip(left, hips, -1) <= 0.012 };
  };
  let armFit: ReturnType<typeof seat> | null = null;
  let kneeY: number | null = null;
  if (arm && legs) {
    kneeY = legs.hipY + RULES.knee * legs.L;
    const reachPx = arm.sockets.end![1] - arm.sockets.top![1];
    const maxS = (RULES.armWide * span) / widest(arm);
    let why: string | null = "arm wider than the rule at every reach";
    for (const t of fromPref(B.hand, B.hands)) {
      const handY = legs.hipY + t * (kneeY - legs.hipY);
      let s = (handY - sy) / reachPx;
      let fit: ReturnType<typeof seat> | null = null;
      for (let i = 0; i < 3 && s <= maxS; i++) {
        fit = seat(s);
        const endY = at(fit.left, "end")[1];
        s *= (handY - sy) / (endY - sy);
      }
      if (s > maxS) continue;
      fit = seat(s);
      const endY = at(fit.left, "end")[1];
      if (endY < legs.hipY || endY > kneeY) {
        why = "hand outside hip to knee";
        continue;
      }
      if (!fit.clear) {
        why = "hands cannot clear the hips";
        armFit = armFit ?? fit;
        continue;
      }
      armFit = fit;
      why = null;
      break;
    }
    if (why) misfit.push(why);
    armFit = armFit ?? seat(maxS);
  }
  const arms: Record<number, Item> = {};
  const pads: Record<number, Item> = {};
  if (armFit && arm) {
    const { left, jx, angle, s } = armFit;
    const right = placeAt(arm, "top", [mx(jx), sy], s, LAYER.nearArm, "arms", mirrorFor(arm, 1), -angle);
    arms[-1] = left;
    arms[1] = right;
    items.push(left, right);
    if (pad) {
      const ps = scaleOf(pad, B.torso);
      const far = placeAt(pad, "mount", [jx + 0.02, sy - 0.03], ps, LAYER.farPad, "shoulders", mirrorFor(pad, -1));
      const near = placeAt(pad, "mount", [mx(jx + 0.02), sy - 0.03], ps, LAYER.nearPad, "shoulders", mirrorFor(pad, 1));
      pads[-1] = far;
      pads[1] = near;
      items.push(far, near);
    }
  }
  // The back module behind the torso, raised so it shows above the shoulders.
  const back = P("back");
  if (back) items.push(placeAt(back, "mount", [axis, at(torso, "back")[1] - 0.12 * B.torso], scaleOf(back, B.torso), LAYER.back, "torso"));
  // Fittings on their mounts, each sized for its mount.
  const mountPoint = (kind: string, side: number): { T: Point; layer: number; k: number; centre?: boolean; maxW?: number; host: Item } | null => {
    if (kind === "shoulderTop" && arms[side]) {
      // Standing on the shoulder's solid top (the pad's, if it has one) over the arm's joint, sunk in a little.
      const x = arms[side]!.pivot[0];
      const host = pads[side] && surfaceTop(pads[side]!, x) <= surfaceTop(arms[side]!, x) ? pads[side]! : arms[side]!;
      return { T: [x, surfaceTop(host, x) + 0.02], layer: side < 0 ? LAYER.farShoulderTop : LAYER.nearShoulderTop, k: 0.9, host };
    }
    if (kind === "torsoSide") {
      const y = sy + 0.55 * (waist[1] - sy);
      return { T: [edgeAt(torso, y, side) - side * 0.04, y], layer: LAYER.torsoSide, k: 0.6, centre: true, host: torso };
    }
    if (kind === "backTop") {
      // Behind the torso, sunk into its back so it rises above the shoulder line there.
      const x = axis + side * 0.28 * B.torso;
      const band = outline(torso).find(([, l, r]) => l <= x && x <= r);
      return { T: [x, (band ? band[0] : torso.y) + 0.12 * B.torso], layer: LAYER.backAttach, k: 1, host: torso };
    }
    if (kind === "backWaist") {
      const y = waist[1] - 0.14 * B.torso;
      return { T: [edgeAt(torso, y, side) + side * 0.05, y], layer: LAYER.backWaist, k: 0.75, centre: true, host: torso };
    }
    if (kind === "foreArmOuter" && arms[side]) {
      const o = outline(arms[side]!);
      const b = o[Math.round(o.length * 0.6)]!;
      return { T: [side < 0 ? b[1] : b[2], b[0]], layer: side < 0 ? LAYER.farForeArm : LAYER.nearForeArm, k: 0.5, centre: true, host: arms[side]! };
    }
    if (kind === "thighOuter" && legs) {
      const o = outline(legs[side as -1 | 1]);
      const b = o[Math.round(o.length * 0.16)]!;
      const w = b[2] - b[1];
      return { T: [side < 0 ? b[1] + w * 0.3 : b[2] - w * 0.3, b[0]], layer: side < 0 ? LAYER.farThigh : LAYER.nearThigh, k: 0.55, centre: true, maxW: w * 0.6, host: legs[side as -1 | 1] };
    }
    return null;
  };
  const core = at(torso, "core");
  const coreR = (torsoPart.coreR ?? 20) * torso.s * 0.5;
  const win = chestWindow(torso);
  const fittings: Item[] = [];
  for (const a of recipe.attach) {
    const part = byId.get(a.type);
    const { kind, side } = mountOf(a.mount);
    const m = part && mountPoint(kind, side);
    if (!part || !m) continue;
    const s = Math.min(scaleOf(part, B.torso * m.k), m.maxW ? m.maxW / widest(part) : Infinity);
    if (kind === "torsoSide") {
      // Level with the chest window, the inner edge stays outside it: a narrow chest carries it further out.
      const half = (widest(part) * s) / 2 + 0.02;
      const tall = (part.size[1] * s) / 2;
      if (m.T[1] + tall > win.y0 && m.T[1] - tall < win.y1) m.T[0] = side < 0 ? Math.min(m.T[0], win.x0 - half) : Math.max(m.T[0], win.x1 + half);
    }
    const it = placeAt(part, m.centre ? "centre" : "mount", m.T, s, m.layer, "fitting", mirrorFor(part, side));
    it.mount = a.mount;
    it.host = m.host;
    items.push(it);
    fittings.push(it);
  }
  items.sort((a, b) => a.layer - b.layer);
  const corners = items.flatMap((i) => outline(i).flatMap(([y, l, r]) => [[l, y], [r, y]] as Point[]));
  const x0 = Math.min(...items.map((i) => i.x), ...corners.map((c) => c[0]));
  const x1 = Math.max(...items.map((i) => i.x + i.w), ...corners.map((c) => c[0]));
  const y0 = Math.min(...items.map((i) => i.y));
  const y1 = Math.max(...items.map((i) => i.y + i.h), ...corners.map((c) => c[1]));
  return {
    items,
    axis,
    misfit,
    span,
    ring,
    kneeY,
    fittings,
    arms,
    head,
    torso,
    legs,
    pelvis: pel,
    pads,
    hipY: legs?.hipY ?? null,
    core: { x: core[0], y: core[1], r: coreR, file: torsoPart.core?.file ?? null, w: torso.w, h: torso.h, ox: torso.x, oy: torso.y },
    bounds: { x0, x1, y0, y1 },
  };
}
