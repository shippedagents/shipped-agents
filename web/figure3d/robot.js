// The robot: the launch film's design (a helmet with a brim, a barrel chest with a tall window, stacked shoulder guards,
// segmented limbs) rebuilt as solid geometry in code, after grok/hero/hero-robot.jpg and its part close-ups.
//
// Space: feet on y = 0, facing +z, about 1.9 units tall, centred on x = 0. L and R are the viewer's left and right in
// the front view (armL hangs at -x), as in the film's figure.
//
// createRobot({seed}) -> {root, pose(state), anchors, anchorAt(key, out), parts, genome, stats, uniforms, setDetail}
//   seed    32 hex digits (128 bits) or four 32-bit words; null builds the design's centre (every draw at its middle)
//   pose({build, paid, torso, head, armL, armR, shoulderL, shoulderR, hips, legL, legR, travel})
//     build   0..1, the whole assembly; parts arrive in ORDER, each over a fifth of it
//     <part>  0..1, that part alone (overrides build): absent at 0, light and hull fading in over the first 45%, the
//             travel in along its own axis accelerating to a hard stop at 0.92
//     paid    0 or 1 (values between cross-fade): the core lights gold from its centre out
//     travel  0..1, default 1: the arrival distance (0 in reduced motion: parts fade in where they sit)
//     calm    optional: parts come in from half the distance, ease out and settle, their light rising with them; the
//             whole light at 60%
//     ghost   0..1, default 0: every part not yet arrived is drawn seated, opaque, by its silhouette alone at ghost
//             times the light (no network, no nodes, no glow); a part arrives in place, its full light rising over
//             its scalar with a small settle and no travel. 0 is the behaviour without it, travel and all.
//     light   0..1, default 1: the whole robot's light (glow and floor included), on top of calm's
// Everything is a pure function of the seed and the state.
import {BufferGeometry, Float32BufferAttribute, Group, Matrix4, Mesh, PlaneGeometry, Vector2, Vector3} from 'three';
import {band, body, cbox, creases, drum, helix, lathe, lband, octagon, plate, plateTop, ringY, shell, simplex3, slab} from './geo.js';
import {GOLD, LOOK, coreGlowMaterial, hullMaterial, lineMesh, pointMesh, sharedUniforms} from './look.js';
import {range, streams, tri, variant} from './rng.js';

export const ORDER = ['torso', 'head', 'armL', 'armR', 'shoulderL', 'shoulderR', 'hips', 'legL', 'legR'];
const SPAN = 0.2;
const STEP = (1 - SPAN) / (ORDER.length - 1);

// from the seat toward where the part waits, as the film's figure
const AXIS = {
  torso: [0, -0.35, -1],
  head: [0, 1, 0.1],
  hips: [0, -1, 0.35],
  armL: [-1, 0.15, 0],
  armR: [1, 0.15, 0],
  shoulderL: [-0.55, 1, 0.25],
  shoulderR: [0.55, 1, 0.25],
  // the legs come in from beside the body and a little in front, never from under the floor
  legL: [-0.85, 0.1, 0.35],
  legR: [0.85, 0.1, 0.35],
};
const AWAY = 0.28;
// calm draws the robot's light at this share
const CALM_LIGHT = 0.6;
const CENTRE_LIGHT = 'c3e1a7f05b9d2e8461f0a3c7d5b9e2f1';

/** A part's arrival 0..1 in a state: its own scalar if given, else its window of `build` (default 1). */
export function partScalar(state, name) {
  if (state[name] != null) return Math.min(1, Math.max(0, state[name]));
  const b = state.build ?? 1;
  return Math.min(1, Math.max(0, (b - ORDER.indexOf(name) * STEP) / SPAN));
}

const clamp01 = (x) => Math.min(1, Math.max(0, x));
const smooth = (a, b, x) => {
  const t = clamp01((x - a) / (b - a));
  return t * t * (3 - 2 * t);
};
const D2R = Math.PI / 180;
const m4 = () => new Matrix4();
const T = (x, y, z) => m4().makeTranslation(x, y, z);
const RX = (a) => m4().makeRotationX(a);
const RY = (a) => m4().makeRotationY(a);
const RZ = (a) => m4().makeRotationZ(a);
const S = (x, y, z) => m4().makeScale(x, y, z);
const mul = (...ms) => ms.reduce((a, b) => a.multiply(b), m4());
// a drum built round +y turned to lie along +x (its hub facing +x) or -x
const AXIS_X = RZ(-Math.PI / 2);
const AXIS_NX = RZ(Math.PI / 2);
const AXIS_Z = RX(Math.PI / 2);

/** Every proportion, variant and pattern of one robot, from its seed. */
export function genome(seed) {
  const st = streams(seed);
  const r = st('proportion');
  const v = st('variant');
  const p = st('pattern');
  // The build: mass runs from lanky (-1) to heavy (1), box from rounded (0) to blocky (1), the film's kit orders at
  // their ends. Every proportion follows them and keeps a draw of its own, so no two robots share a silhouette.
  // The centre draw (0.5 everywhere) is the reference's robot.
  const mass = range(r, -1, 1);
  // half the draws rounded, a sixth fully blocky
  const box = Math.min(1, Math.max(0, (r() - 0.5) / 0.3));
  const own = (k) => range(r, -k, k);
  const G = {
    mass,
    box,
    thick: 1 + 0.34 * mass + own(0.06),
    legLen: 1 - 0.1 * mass + own(0.05),
    armLen: 1 - 0.06 * mass + own(0.04),
    shoulder: 1 + 0.16 * mass + own(0.06),
    chestW: 1 + 0.17 * mass + own(0.05),
    chestD: 1 + 0.12 * mass + own(0.06),
    torsoH: 1 - 0.05 * mass + own(0.05),
    waist: 1 + 0.28 * mass + own(0.08),
    hipW: 1 + 0.12 * mass + own(0.05),
    head: 1 - 0.05 * mass + own(0.09),
    neck: Math.max(0, -mass * 0.045 + own(0.008)),
    crown: tri(r, 0.75, 1.3),
    jaw: tri(r, 0.7, 1.3),
    brim: tri(r, 0.5, 1.6),
    window: {w: tri(r, 0.82, 1.18), aspect: tri(r, 1.45, 2.15), cut: tri(r, 0.12, 0.38)},
    guardFlare: tri(r, 0.7, 1.35),
    guardDepth: tri(r, 0.8, 1.2),
    taper: 0.96 + own(0.16),
    guardSize: 1 + 0.2 * mass + own(0.14),
    armOut: 5 + own(5),
    helmet: variant(v, 3),
    visor: variant(v, 3),
    pods: variant(v, 3),
    guard: variant(v, 3),
    forearm: variant(v, 3),
    shin: variant(v, 3),
    foot: variant(v, 3),
    hips: variant(v, 3),
    back: variant(v, 3),
    hand: variant(v, 2),
    rings: 4 + variant(v, 2),
    rays: [12, 8, 16][variant(v, 3)],
    frame: variant(v, 3),
    antenna: variant(v, 3),
    spacing: tri(p, 0.017, 0.025),
    keep: tri(p, 0.75, 1),
    veinFreq: tri(p, 4.5, 8.5),
    veinFloor: tri(p, 0.08, 0.22),
    split: [tri(p, 0.36, 0.6), tri(p, 0.4, 0.62), tri(p, 0.42, 0.6), tri(p, 0.3, 0.7), tri(p, 0.35, 0.65)],
    patternSeed: Math.floor(p() * 2 ** 31),
  };
  // a blocky build wears the flat-topped helmet and the angular guards
  if (box > 0.5) G.helmet = 2;
  if (box > 0.6) G.guard = 1;
  return G;
}

// One part under construction: pieces of hull (triangle soups already in the part's space), lines, and light.
function builder(name) {
  const pieces = [];
  const segs = [];
  const lamps = [];
  let M = m4();
  const stack = [];
  const v = new Vector3();
  const w = new Vector3();
  return {
    name,
    pieces,
    segs,
    lamps,
    push(m) {
      stack.push(M);
      M = M.clone().multiply(m);
    },
    pop() {
      M = stack.pop();
    },
    add(soup, at = null, {crease = 24, rim = soup.rim ?? 0, light = 1} = {}) {
      const X = at ? M.clone().multiply(at) : M;
      const p = new Float32Array(soup.p);
      for (let i = 0; i < p.length; i += 3) {
        v.set(p[i], p[i + 1], p[i + 2]).applyMatrix4(X);
        p[i] = v.x;
        p[i + 1] = v.y;
        p[i + 2] = v.z;
      }
      pieces.push({p, r: soup.r, crease, rim, light});
    },
    // a polyline of light, in the current frame
    line(points, level = LOOK.edgeLevel, width = LOOK.edgeWidth, at = null) {
      const X = at ? M.clone().multiply(at) : M;
      for (let i = 0; i + 1 < points.length; i++) {
        v.copy(points[i]).applyMatrix4(X);
        w.copy(points[i + 1]).applyMatrix4(X);
        segs.push(v.x, v.y, v.z, w.x, w.y, w.z, level, width, 0, 0, 0, 0, 0, 0, 0);
      }
    },
    lamp(point) {
      lamps.push(point.clone().applyMatrix4(M));
    },
  };
}

export function createRobot({seed = null, defer = false} = {}) {
  const t0 = typeof performance !== 'undefined' ? performance.now() : 0;
  const G = genome(seed);
  // the centre design (seed null) still scatters its light from a fixed stream
  const st = streams(seed ?? CENTRE_LIGHT);
  const uniforms = sharedUniforms();
  const root = new Group();
  root.name = 'robot';

  // ---- the frame every part hangs on
  const yA = 0.17;
  const yK = yA + 0.51 * G.legLen;
  const yH = yK + 0.44 * G.legLen;
  // the thighs never touch, however thick
  const hipX = Math.max(0.15 * G.hipW, 0.09 * G.thick + 0.016);
  const yW0 = yH + 0.095;
  const yC0 = yW0 + 0.05;
  const chestH = 0.44 * G.torsoH;
  const yC1 = yC0 + chestH;
  const yN = yC1 + 0.005 + G.neck;
  const cw = 0.208 * G.chestW;
  const cd = 0.15 * G.chestD;
  const th = G.thick;
  // the arms always hang clear of the chest, however wide the chest and thick the arm
  const shX = Math.max(0.302 * G.shoulder * (0.55 + 0.45 * G.chestW), cw + 0.066 * th + 0.016);
  const shY = yC1 - 0.11;

  // a blocky build squares every section (the helmet half as much)
  const nk = 1 + 1.3 * G.box;
  const bod = (keys, k = nk) => body(keys.map((o) => ({...o, n: (o.n ?? 4) * k})));
  const B = {};
  const built = {};
  const anchors = {};

  // ================================================================ torso
  function* torsoPart() {
    const P = builder('torso');
    B.torso = P;
    const ys = [0, 0.16, 0.45, 0.72, 0.88, 0.97, 1].map((k) => yC0 + chestH * k);
    // widest high, a third down from the shoulders, as the reference's chest
    const ws = [0.66 * G.taper, 0.86 * (0.5 + 0.5 * G.taper), 0.97, 1, 0.94, 0.78, 0.54];
    const ds = [0.64, 0.86, 1, 1, 0.88, 0.7, 0.5];
    const body0 = bod(ys.map((y, i) => ({y, w: cw * ws[i], d: cd * ds[i], n: [3, 3.4, 3.7, 3.5, 3.1, 2.8, 2.5][i], z: [0, 0.008, 0.016, 0.012, 0, -0.008, -0.01][i]})));
    P.add(shell(body0, {off: -0.013, nu: 40, nv: 14}), null, {crease: 30});
    yield;
    const pl = (u0, u1, v0, v1, o) => {
      P.add(plate(body0, u0, u1, v0, v1, o));
      P.add(plate(body0, 1 - u1, 1 - u0, v0, v1, o));
    };
    const sv = G.split[0];
    pl(0.072, 0.2, 0.56, 0.9);
    yield;
    pl(0.072, 0.2, 0.1, 0.53);
    yield;
    pl(0.207, 0.3, 0.06, sv);
    yield;
    pl(0.207, 0.3, sv + 0.03, 0.88);
    yield;
    P.add(plate(body0, -0.062, 0.062, 0.84, 0.96));
    yield;
    P.add(plate(body0, -0.062, 0.062, 0.02, 0.09));
    yield;
    // the back: variant 0 a spine between two dorsal plates with vents, 1 a power pack over the spine, 2 a ribbed shell
    if (G.back === 2) {
      for (let k = 0; k < 6; k++) {
        const v0 = 0.08 + k * 0.135;
        P.add(plate(body0, 0.31, 0.69, v0, v0 + 0.11, {lift: 0.008}));
        yield;
      }
    } else {
      pl(0.31, 0.47, 0.5, 0.9);
      yield;
      pl(0.31, 0.47, 0.08, 0.47);
      yield;
    }
    const back = (v) => body0.at(0.5, v);
    if (G.back !== 2) {
      const n = G.back === 1 ? 4 : 7;
      for (let k = 0; k < n; k++) {
        const v = 0.1 + (k / 7) * 0.8;
        const p = back(v);
        P.add(cbox(0.058, 0.038, 0.06, 0.005), T(p.x, p.y, p.z + 0.006));
      }
      if (G.back === 0)
        for (const s of [-1, 1])
          for (let k = 0; k < 4; k++) {
            const p = body0.at(s > 0 ? 0.39 : 0.61, 0.16 + k * 0.065);
            P.add(cbox(0.07, 0.009, 0.014, 0.003), mul(T(p.x, p.y, p.z + 0.004), RY(s * 0.55)));
          }
    }
    if (G.back === 1) {
      const p = back(0.68);
      P.add(cbox(0.22, 0.2, 0.09, 0.01), T(p.x, p.y, p.z - 0.02));
      for (const s of [-1, 1]) P.add(drum(0.036, 0.03), mul(T(s * 0.06, p.y + 0.02, p.z - 0.07), RX(-Math.PI / 2)), {rim: 1});
      for (let k = 0; k < 3; k++) P.add(cbox(0.15, 0.01, 0.012, 0.003), T(0, p.y - 0.06 + k * 0.022, p.z - 0.068));
    }
    // collar ring and the shoulder sockets
    P.add(lathe([[0.072, -0.02], [0.1, -0.02], [0.112, 0.0], [0.105, 0.022], [0.082, 0.026], [0.072, 0.016]], 22), mul(T(0, yC1 - 0.004, -0.006), S(1, 1, 0.86)), {crease: 28, rim: 1});
    yield;
    for (const s of [-1, 1]) P.add(drum(0.05, 0.05), mul(T(s * cw * 0.86, shY, 0), s > 0 ? AXIS_X : AXIS_NX), {rim: 1});
    // the waist: a column of stacked rings, a wider disc at its foot
    const wr = 0.146 * G.waist;
    P.add(
      lathe(
        [
          [0, yW0 - 0.035],
          [wr * 1.02, yW0 - 0.035],
          [wr * 1.02, yW0 - 0.012],
          [wr * 0.84, yW0 - 0.012],
          [wr * 0.84, yW0 - 0.004],
          [wr * 0.92, yW0 - 0.004],
          [wr * 0.92, yW0 + 0.016],
          [wr * 0.8, yW0 + 0.016],
          [wr * 0.8, yW0 + 0.022],
          [wr * 0.88, yW0 + 0.022],
          [wr * 0.88, yW0 + 0.04],
          [wr * 0.78, yW0 + 0.04],
          [wr * 0.78, yC0 + 0.03],
          [0, yC0 + 0.03],
        ],
        22,
      ),
      S(1, 1, 0.82),
      {crease: 28, rim: 1},
    );
    // the chest window: an outer frame and an inner one standing proud of the chest, four bolts, the core panel recessed
    // the window's centre at 0.35 of the chest's height (the reference's 0.253 of the robot from the top)
    const yWin = yC0 + 0.35 * chestH;
    let v0 = 0;
    let v1 = 1;
    for (let i = 0; i < 30; i++) {
      const mid = (v0 + v1) / 2;
      if (body0.f.y(mid) < yWin) v0 = mid;
      else v1 = mid;
    }
    const vc = (v0 + v1) / 2;
    const wc = body0.at(0, vc);
    const zf = wc.z;
    const yc = wc.y;
    const wi = 0.156 * G.window.w * (0.55 + 0.45 * G.chestW);
    const hi = wi * G.window.aspect;
    const cut = wi * G.window.cut;
    const fr = 0.017;
    // the frame: 0 two frames and four bolts (the reference's), 1 one heavy frame with a tab either side, 2 three thin
    // frames under a cap bar
    if (G.frame === 1) {
      P.add(slab(octagon(wi + 5 * fr, hi + 5 * fr, cut + 2 * fr), 0.16, {holes: [octagon(wi, hi, cut).reverse()], bevel: 0.008}), T(0, yc, zf + 0.028 - 0.08), {crease: 22});
      yield;
      for (const sx of [-1, 1]) P.add(cbox(0.03, hi * 0.5, 0.05, 0.006), T(sx * (wi / 2 + 3.2 * fr), yc, zf + 0.004));
    } else if (G.frame === 2) {
      for (let k = 3; k >= 1; k--) P.add(slab(octagon(wi + 2 * k * fr * 0.8, hi + 2 * k * fr * 0.8, cut + k * fr * 0.6), 0.16, {holes: [octagon(wi + 2 * (k - 1) * fr * 0.8, hi + 2 * (k - 1) * fr * 0.8, cut + (k - 1) * fr * 0.6).reverse()], bevel: 0.003}), T(0, yc, zf + 0.008 + 0.006 * (3 - k) - 0.08), {crease: 22});
      P.add(cbox(wi * 0.7, 0.022, 0.04, 0.005), T(0, yc + hi / 2 + 3 * fr, zf + 0.012));
    } else {
      P.add(slab(octagon(wi + 4 * fr, hi + 4 * fr, cut + 1.6 * fr), 0.16, {holes: [octagon(wi + 2 * fr, hi + 2 * fr, cut + 0.8 * fr).reverse()], bevel: 0.006}), T(0, yc, zf + 0.024 - 0.08), {crease: 22});
      yield;
      P.add(slab(octagon(wi + 2 * fr, hi + 2 * fr, cut + 0.8 * fr), 0.16, {holes: [octagon(wi, hi, cut).reverse()], bevel: 0.004}), T(0, yc, zf + 0.014 - 0.08), {crease: 22});
      yield;
    }
    P.add(slab(octagon(wi, hi, cut), 0.02, {bevel: 0, role: 0}), T(0, yc, zf - 0.006), {crease: 22});
    yield;
    if (G.frame === 0)
      for (const [sx, sy] of [
        [-1, -1],
        [1, -1],
        [-1, 1],
        [1, 1],
      ])
        P.add(drum(0.0085, 0.008, {seg: 10, hub: false}), mul(T(sx * (wi / 2 + fr * 0.5), yc + sy * (hi / 2 + fr * 0.5 - cut * 0.2), zf + 0.016), AXIS_Z), {crease: 30});
    // plates above and below the frame, so the chest is armoured all round its window
    const vOf = (y) => {
      let a = 0;
      let b = 1;
      for (let i = 0; i < 30; i++) {
        const m = (a + b) / 2;
        if (body0.f.y(m) < y) a = m;
        else b = m;
      }
      return (a + b) / 2;
    };
    const vUp = vOf(yc + hi / 2 + 2 * fr + 0.01);
    const vDn = vOf(yc - hi / 2 - 2 * fr - 0.01);
    if (vUp < 0.82) P.add(plate(body0, -0.064, 0.064, vUp, 0.82));
    if (vDn > 0.11) P.add(plate(body0, -0.064, 0.064, 0.11, vDn));
    built.core = {yc, zp: zf + 0.0045, wi, hi, cut};
    anchors.chest = {part: 'torso', at: new Vector3(0, yc, zf + 0.024)};
    anchors.core = {part: 'torso', at: new Vector3(0, yc, zf + 0.005)};
    anchors.neck = {part: 'torso', at: new Vector3(0, yC1, 0)};
    anchors.waist = {part: 'torso', at: new Vector3(0, yW0, 0)};
    anchors.shoulderL = {part: 'torso', at: new Vector3(-shX, shY, 0)};
    anchors.shoulderR = {part: 'torso', at: new Vector3(shX, shY, 0)};
  }

  // ================================================================ head
  // the helmet's recipe, shared by its build and by the top the stage frames before any geometry exists
  function headRecipe() {
    const hh = 0.19 * G.head;
    const hw = 0.088 * G.head;
    const hd = 0.1 * G.head;
    const cr = G.crown;
    const flat = G.helmet === 2;
    const keys = [
      {k: 0, w: 0.5 * G.jaw, d: 0.52, n: 2.8, z: 0.026},
      {k: 0.18, w: 0.76 + 0.08 * (G.jaw - 1), d: 0.8, n: 3.2, z: 0.02},
      {k: 0.4, w: 0.97, d: 0.96, n: 3.5, z: 0.012},
      {k: 0.56, w: 1, d: 1, n: 3.6, z: 0.008},
      {k: 0.74, w: flat ? 1 : 1.01, d: flat ? 1 : 1.0, n: flat ? 5 : 3.2, z: 0.002},
      {k: flat ? 0.9 : 0.9, w: flat ? 0.9 : 0.92, d: flat ? 0.9 : 0.92, n: flat ? 5 : 2.8, z: -0.004},
      {k: flat ? 0.95 : 1, w: flat ? 0.64 : 0.52, d: flat ? 0.66 : 0.54, n: flat ? 4 : 2.2, z: -0.008},
    ];
    const head = bod(keys.map((o) => ({y: yN + hh * (o.k < 0.56 ? o.k : 0.56 + (o.k - 0.56) * cr), w: hw * o.w, d: hd * o.d, n: o.n, z: o.z})), 1 + 0.5 * G.box);
    return {hh, hw, hd, cr, flat, head};
  }

  function* headPart() {
    const P = builder('head');
    B.head = P;
    const {hh, hw, hd, cr, flat, head} = headRecipe();
    P.add(shell(head, {off: -0.01, nu: 36, nv: 14}), null, {crease: 30, rim: 1});
    yield;
    const pl = (u0, u1, v0, v1, o) => {
      P.add(plate(head, u0, u1, v0, v1, o));
      P.add(plate(head, 1 - u1, 1 - u0, v0, v1, o));
    };
    // the visor band between the jaw and the brim; its lower edge follows the jaw plates (a chevron, a straight slot, or
    // two slits either side of a centre bar)
    const vTop = 0.56;
    const jawIn = G.visor === 1 ? 0.34 : G.visor === 2 ? 0.4 : 0.39;
    const jawOut = G.visor === 1 ? 0.41 : G.visor === 2 ? 0.4 : 0.39;
    if (G.visor === 1) {
      pl(0.006, 0.075, 0.02, jawIn, {lift: 0.005});
      yield;
      pl(0.08, 0.17, 0.04, jawOut, {lift: 0.005});
      yield;
    } else pl(0.006, 0.17, 0.02, jawIn, {lift: 0.005});
    pl(0.177, 0.33, 0.04, 0.62, {lift: 0.004});
    yield;
    if (G.visor === 2) P.add(plate(head, -0.022, 0.022, jawIn, vTop, {lift: 0.004}));
    // the brim stands proud over the visor
    P.add(plate(head, -0.19, 0.19, vTop + 0.008, vTop + 0.075, {lift: 0.007 * G.brim + 0.004, t: 0.026, bevel: 0.005}));
    yield;
    // the crown in two halves with a seam, or a crest along the middle
    pl(0.004, 0.496, 0.65, 0.995, {lift: 0.004});
    yield;
    if (G.helmet === 1) {
      P.add(plate(head, -0.018, 0.018, 0.58, 0.999, {lift: 0.024, t: 0.032, bevel: 0.005}));
      yield;
      P.add(plate(head, 0.482, 0.518, 0.55, 0.999, {lift: 0.024, t: 0.032, bevel: 0.005}));
      yield;
    }
    // the back of the helmet: two plates and a vent of slats at the nape
    pl(0.338, 0.494, 0.2, 0.62, {lift: 0.004});
    yield;
    for (let k = 0; k < 4; k++) {
      const p = head.at(0.5, 0.05 + k * 0.04);
      P.add(cbox(0.07 - k * 0.006, 0.008, 0.012, 0.003), T(p.x, p.y, p.z - 0.002));
    }
    // the visor's lit edges
    const edge = (v, u0, u1, lift) => {
      const pts = [];
      for (let k = 0; k <= 16; k++) {
        const u = u0 + ((u1 - u0) * k) / 16;
        pts.push(head.at(u, v).addScaledVector(head.normal(u, v), lift));
      }
      return pts;
    };
    const lit = LOOK.edgeLevel * 1.2;
    if (G.visor === 1) {
      P.line(edge(jawIn, -0.075, 0.075, 0.006), lit, LOOK.accentWidth);
      P.line(edge(jawOut, -0.17, -0.08, 0.006), lit, LOOK.accentWidth);
      P.line(edge(jawOut, 0.08, 0.17, 0.006), lit, LOOK.accentWidth);
    } else P.line(edge(jawIn, -0.17, 0.17, 0.006), lit, LOOK.accentWidth);
    P.line(edge(vTop + 0.01, -0.18, 0.18, 0.007 * G.brim + 0.002), lit, LOOK.accentWidth);
    // the drums at the temples, the lamp on the viewer's right
    const vy = yN + hh * 0.5;
    const pr = 0.046 * G.head;
    for (const s of [-1, 1]) {
      const big = G.pods === 1 ? (s > 0 ? 1.25 : 0.85) : 1;
      const x = s * (hw * 0.98 + 0.012);
      P.add(drum(pr * big, 0.03), mul(T(x, vy, -0.004), s > 0 ? AXIS_X : AXIS_NX), {rim: 1});
      if (G.pods === 2) P.add(drum(pr * 0.7, 0.022), mul(T(x + s * 0.024, vy, -0.004), s > 0 ? AXIS_X : AXIS_NX), {rim: 1});
      if (s > 0) {
        const lx = x + 0.012 + (G.pods === 2 ? 0.02 : 0);
        P.add(lathe([[0, -0.01], [0.012, -0.01], [0.014, 0.0], [0.009, 0.012], [0, 0.014]], 12), mul(T(lx, vy, pr * big * 0.55), AXIS_Z), {rim: 1});
        yield;
        P.lamp(new Vector3(lx, vy, pr * big * 0.55 + 0.015));
      }
    }
    // 1: an antenna from the left temple drum; 2: a short spire on the crown
    if (G.antenna === 1) {
      const ax = -(hw * 0.98 + 0.03);
      P.add(lathe([[0, 0], [0.007, 0], [0.005, 0.16], [0, 0.16]], 8), T(ax, vy + 0.01, -0.01), {crease: 40, rim: 1});
      yield;
      P.add(lathe([[0, -0.012], [0.009, -0.012], [0.012, 0], [0.009, 0.012], [0, 0.012]], 10), T(ax, vy + 0.175, -0.01), {crease: 40, rim: 1});
      yield;
    } else if (G.antenna === 2) {
      const top = head.at(0, 1);
      P.add(lathe([[0, 0], [0.022, 0], [0.016, 0.03], [0.008, 0.03], [0.004, 0.1], [0, 0.1]], 10), T(0, top.y - 0.006, top.z), {crease: 30, rim: 1});
      yield;
    }
    // the neck
    const nb0 = yC1 - 0.03;
    P.add(lathe([[0, nb0], [0.05, nb0], [0.05, nb0 + 0.02], [0.044, nb0 + 0.02], [0.044, yN - 0.012], [0.05, yN - 0.012], [0.05, yN + 0.02], [0, yN + 0.02]], 16), S(1, 1, 0.9), {crease: 28, rim: 1});
    yield;
    anchors.head = {part: 'head', at: new Vector3(0, yN + hh * 0.6, hd)};
    anchors.visor = {part: 'head', at: new Vector3(0, yN + hh * 0.45, hd)};
  }

  // ================================================================ arms
  function* armPart(s) {
    const name = s < 0 ? 'armL' : 'armR';
    const P = builder(name);
    B[name] = P;
    const Lu = 0.295 * G.armLen;
    const Lf = 0.282 * G.armLen;
    const uOut = s > 0 ? 0.25 : 0.75;
    const uIn = 1 - uOut;
    P.push(mul(T(s * shX, shY, 0), RZ(s * G.armOut * D2R)));
    P.add(drum(0.06 * th, 0.1), s > 0 ? AXIS_X : AXIS_NX, {rim: 1});
    yield;
    const up = bod([
      {y: -Lu + 0.045, w: 0.054 * th, d: 0.056 * th, n: 4.2},
      {y: -Lu * 0.5, w: 0.06 * th, d: 0.062 * th, n: 4.2},
      {y: -0.08, w: 0.063 * th, d: 0.066 * th, n: 4.2},
      {y: -0.03, w: 0.056 * th, d: 0.06 * th, n: 4, tx: s * 0.45},
    ]);
    function* lim(Bd, sv) {
      P.add(shell(Bd, {off: -0.009, nu: 24, nv: 8}), null, {crease: 30});
      yield;
      P.add(plate(Bd, -0.105, 0.105, 0.08, sv - 0.015));
      yield;
      P.add(plate(Bd, -0.105, 0.105, sv + 0.015, 0.93));
      yield;
      P.add(plate(Bd, uOut - 0.105, uOut + 0.105, 0.08, 0.93));
      yield;
      P.add(plate(Bd, 0.395, 0.605, 0.12, 0.86));
      yield;
      P.add(plate(Bd, uIn - 0.09, uIn + 0.09, 0.14, 0.8));
      yield;
    }
    yield* lim(up, G.split[1]);
    // the elbow: a block with a drum on each side and a cap behind
    P.push(T(0, -Lu, 0));
    P.add(cbox(0.084 * th, 0.07, 0.088 * th, 0.007));
    yield;
    for (const k of [-1, 1]) P.add(drum(0.033, 0.022), mul(T(k * 0.052 * th, 0, 0), k > 0 ? AXIS_X : AXIS_NX), {rim: 1});
    P.add(slab(octagon(0.064, 0.08, 0.018), 0.024), mul(T(0, 0.004, -0.05 * th), RX(0.25)));
    yield;
    // the forearm, bent a little forward
    P.push(mul(RZ(s * 4 * D2R), RX(-0.18)));
    const fv = G.forearm;
    const fore = bod([
      {y: -Lf + 0.025, w: (fv === 1 ? 0.06 : 0.048) * th, d: (fv === 1 ? 0.062 : 0.05) * th, n: fv === 1 ? 5 : 4.2},
      {y: -Lf * 0.6, w: (fv === 2 ? 0.058 : 0.066) * th, d: (fv === 2 ? 0.06 : 0.068) * th, n: 4.3},
      {y: -0.12, w: 0.064 * th, d: 0.066 * th, n: 4.3},
      {y: -0.04, w: 0.054 * th, d: 0.056 * th, n: 4.2, tx: s * 0.4},
    ]);
    yield* lim(fore, G.split[2]);
    if (fv === 2)
      for (const v of [0.22, 0.32, 0.42]) P.add(plate(fore, 0, 1, v, v + 0.045, {lift: 0.014, t: 0.02, bevel: 0.004}));
    if (fv === 1) P.add(ringY(0.05 * th, 0.072 * th, 0.022, 16), T(0, -Lf + 0.035, 0), {crease: 30, rim: 1});
    // wrist and hand
    P.push(T(0, -Lf, 0));
    P.add(ringY(0.022, 0.036, 0.026, 14), null, {crease: 30, rim: 1});
    yield;
    P.add(drum(0.03, 0.05), mul(T(0, -0.012, 0), s > 0 ? AXIS_X : AXIS_NX), {rim: 1});
    yield;
    P.push(mul(T(0, -0.02, 0), RY(-s * 0.75), RX(-0.05)));
    const fingers = G.hand === 1 ? 3 : 4;
    const hwid = 0.088;
    P.add(cbox(0.046, 0.1, hwid, 0.007), T(0, -0.052, 0));
    yield;
    P.add(cbox(0.038, 0.02, hwid + 0.004, 0.004), T(0, -0.11, 0));
    yield;
    const curl = [0.14, 0.26, 0.22];
    for (let f = 0; f < fingers; f++) {
      const z = (f / (fingers - 1) - 0.5) * (hwid - 0.02);
      const len = [0.044, 0.035, 0.028].map((l) => l * (1.05 - 0.12 * Math.abs(z / 0.034)) * (fingers === 3 ? 1.1 : 1));
      P.push(T(0, -0.122, z));
      for (let k = 0; k < 3; k++) {
        P.push(RZ(-s * curl[k]));
        P.add(cbox(0.021, len[k], fingers === 3 ? 0.022 : 0.018, 0.004), T(0, -len[k] / 2, 0));
        P.push(T(0, -len[k] - 0.003, 0));
      }
      for (let k = 0; k < 6; k++) P.pop();
      P.pop();
    }
    // the thumb, forward and down from the palm's front
    P.push(mul(T(-s * 0.004, -0.04, hwid / 2 + 0.006), RX(0.55), RZ(-s * 0.2)));
    P.add(cbox(0.022, 0.038, 0.02, 0.004), T(0, -0.019, 0));
    yield;
    P.push(mul(T(0, -0.041, 0), RX(0.25)));
    P.add(cbox(0.02, 0.03, 0.018, 0.004), T(0, -0.015, 0));
    yield;
    P.pop();
    P.pop();
    P.pop();
    P.pop();
    P.pop();
    P.pop();
    P.pop();
  }

  // ================================================================ shoulder guards: rounded pauldrons
  // A rounded block over each shoulder, its outer three quarters armoured by a cap and layers that overlap downward
  // like shingles, so from straight ahead it reads as a guard with horizontal layers. Variants: 0 rounded (the
  // reference's), 1 angular and tall, 2 wide and flared.
  function* guardPart(s) {
    const name = s < 0 ? 'shoulderL' : 'shoulderR';
    const P = builder(name);
    B[name] = P;
    const gv = G.guard;
    const fl = G.guardFlare;
    const gd = G.guardDepth * (0.75 + 0.25 * th);
    P.push(mul(T(s * (shX - 0.006), shY, 0), S(s * G.guardSize, G.guardSize, G.guardSize)));
    const nb = gv === 1 ? 5.5 : gv === 2 ? 3.6 : 3.2;
    const flare = gv === 2 ? 0.03 * fl : 0.012 * fl;
    const g = bod([
      {y: -0.13, w: 0.084 + flare, d: 0.084 * gd, n: nb, x: flare},
      {y: -0.06, w: 0.088 + flare * 0.6, d: 0.09 * gd, n: nb, x: flare * 0.7},
      {y: 0.02, w: 0.09, d: 0.094 * gd, n: nb, x: 0.004},
      {y: 0.068, w: gv === 1 ? 0.088 : 0.084, d: (gv === 1 ? 0.092 : 0.088) * gd, n: gv === 1 ? 5 : 3},
      {y: gv === 1 ? 0.104 : 0.098, w: gv === 1 ? 0.08 : 0.064, d: (gv === 1 ? 0.084 : 0.066) * gd, n: gv === 1 ? 4.5 : 2.6},
      {y: gv === 1 ? 0.114 : 0.112, w: gv === 1 ? 0.06 : 0.03, d: (gv === 1 ? 0.064 : 0.032) * gd, n: gv === 1 ? 4 : 2.2},
    ]);
    P.add(shell(g, {off: -0.008, nu: 32, nv: 10}), null, {crease: 30, rim: 1});
    yield;
    const layers = gv === 2 ? 2 : gv === 1 ? 3 : 3;
    const u0 = -0.14;
    const u1 = 0.64;
    P.add(plate(g, u0, u1, 0.7, 0.995, {lift: 0.016, t: 0.026, bevel: 0.006}));
    yield;
    for (let k = 0; k < layers; k++) {
      const top = 0.72 - k * (0.68 / layers);
      const bot = Math.max(0.02, top - 0.68 / layers - 0.02);
      P.add(plate(g, u0 + 0.02 * k, u1 - 0.02 * k, bot, top, {lift: 0.013 - 0.003 * k, t: 0.024, bevel: 0.006}));
      yield;
    }
    if (gv === 1) P.add(plate(g, 0.2, 0.3, 0.55, 0.999, {lift: 0.03, t: 0.036, bevel: 0.005}));
    P.pop();
  }

  // ================================================================ hips
  function* hipsPart() {
    const P = builder('hips');
    B.hips = P;
    const hv = G.hips;
    const bw = 2 * hipX + 0.03;
    P.add(cbox(bw * (hv === 2 ? 0.86 : 1), 0.1, 0.2 * (0.8 + 0.2 * th), 0.012), T(0, yH + 0.015, 0));
    yield;
    // the front: a shield narrowing to a point, under a belt plate
    const bt = bw * 0.39;
    P.add(slab([[-bt, 0.026], [-bt + 0.035, -0.026], [bt - 0.035, -0.026], [bt, 0.026]], 0.03, {bevel: 0.006}), T(0, yH + 0.05, 0.1));
    yield;
    const shield = hv === 1 ? [[-0.07, 0.06], [-0.07, -0.05], [0.07, -0.05], [0.07, 0.06]] : [[-0.062, 0.06], [-0.068, -0.025], [0, -0.105], [0.068, -0.025], [0.062, 0.06]];
    P.add(slab(shield.slice().reverse(), 0.034, {bevel: 0.007}), mul(T(0, yH - 0.018, 0.098), RX(-0.1)));
    yield;
    for (const s of [-1, 1]) {
      // stacked side wings, angled down and out
      P.add(cbox(0.12, 0.042, 0.17, 0.007), mul(T(s * (hipX - 0.01), yH + 0.058, -0.005), RZ(-s * 0.2)));
      P.add(cbox(0.11, 0.04, 0.15, 0.007), mul(T(s * (hipX + 0.025), yH + 0.02, -0.005), RZ(-s * 0.32)));
      // the hip joint: a drum through the top of the thigh
      P.add(drum(0.062 * th, 0.19 * th), mul(T(s * hipX, yH - 0.005, 0), s > 0 ? AXIS_X : AXIS_NX), {rim: 1});
      if (hv === 1) P.add(cbox(0.1, 0.11, 0.022, 0.006), mul(T(s * 0.09, yH - 0.03, 0.115), RX(-0.12), RZ(s * 0.06)));
      anchors[`hip${s < 0 ? 'L' : 'R'}`] = {part: 'hips', at: new Vector3(s * hipX, yH, 0)};
    }
    // the seat plate behind
    P.add(cbox(bw * 0.8, 0.09, 0.03, 0.006), mul(T(0, yH + 0.01, -0.105), RX(0.15)));
    yield;
    if (hv === 2) P.add(ringY(0.12, 0.135, 0.03, 20), mul(T(0, yH + 0.065, 0), S(1.1, 1, 0.85)), {crease: 30, rim: 1});
  }

  // ================================================================ legs
  function* legPart(s) {
    const name = s < 0 ? 'legL' : 'legR';
    const P = builder(name);
    B[name] = P;
    const x0 = s * hipX;
    const uOut = s > 0 ? 0.25 : 0.75;
    const uIn = 1 - uOut;
    const thigh = bod([
      {y: yK + 0.06, w: 0.062 * th, d: 0.066 * th, n: 4.2, x: x0},
      {y: yK + 0.12, w: 0.074 * th, d: 0.078 * th, n: 4.2, x: x0},
      {y: (yK + yH) / 2 + 0.03, w: 0.088 * th, d: 0.092 * th, n: 4.4, x: x0 + s * 0.004},
      {y: yH - 0.03, w: 0.086 * th, d: 0.09 * th, n: 4.4, x: x0 + s * 0.006},
      {y: yH + 0.03, w: 0.07 * th, d: 0.078 * th, n: 4.2, x: x0 + s * 0.006, tx: s * 0.35},
    ]);
    P.add(shell(thigh, {off: -0.01, nu: 28, nv: 10}), null, {crease: 30});
    yield;
    const sv = G.split[3];
    P.add(plate(thigh, -0.11, 0.11, 0.1, 0.1 + 0.8 * sv - 0.012));
    yield;
    P.add(plate(thigh, -0.11, 0.11, 0.1 + 0.8 * sv + 0.012, 0.92));
    yield;
    P.add(plate(thigh, uOut - 0.105, uOut + 0.105, 0.1, 0.9));
    yield;
    P.add(plate(thigh, 0.39, 0.61, 0.15, 0.86));
    yield;
    P.add(plate(thigh, uIn - 0.09, uIn + 0.09, 0.15, 0.76));
    yield;
    // knee
    P.add(cbox(0.11 * th, 0.09, 0.11 * th, 0.008), T(x0, yK, 0));
    yield;
    for (const k of [-1, 1]) P.add(drum(0.038 * th, 0.03), mul(T(x0 + k * 0.066 * th, yK, 0), k > 0 ? AXIS_X : AXIS_NX), {rim: 1});
    P.add(slab([[-0.034, 0.03], [-0.036, -0.012], [0, -0.042], [0.036, -0.012], [0.034, 0.03]], 0.022, {bevel: 0.005}), mul(T(x0, yK + 0.008, 0.066 * th), RX(-0.22)));
    yield;
    // shin
    const sh = G.shin;
    const shin = bod([
      {y: yA + 0.13, w: 0.05 * th, d: 0.054 * th, n: 4.2, x: x0},
      {y: yA + 0.2, w: 0.06 * th, d: 0.066 * th, n: 4.2, x: x0},
      {y: yK - 0.2, w: (sh === 2 ? 0.084 : 0.078) * th, d: (sh === 2 ? 0.088 : 0.084) * th, n: 4.4, x: x0},
      {y: yK - 0.08, w: 0.076 * th, d: 0.08 * th, n: 4.4, x: x0},
      {y: yK - 0.045, w: 0.064 * th, d: 0.068 * th, n: 4.2, x: x0},
    ]);
    P.add(shell(shin, {off: -0.01, nu: 28, nv: 10}), null, {crease: 30});
    yield;
    const sv2 = G.split[4];
    if (sh === 1) {
      P.add(plate(shin, -0.12, 0.12, 0.08, sv2 - 0.012));
      yield;
      P.add(plate(shin, -0.12, 0.12, sv2 + 0.012, 0.95));
      yield;
    } else P.add(plate(shin, -0.12, 0.12, 0.08, 0.95, {lift: sh === 2 ? 0.012 : 0.006, t: sh === 2 ? 0.024 : 0.016}));
    P.add(plate(shin, 0.38, 0.62, 0.3, 0.95));
    yield;
    P.add(plate(shin, uOut - 0.1, uOut + 0.1, 0.15, 0.9));
    yield;
    P.add(plate(shin, uIn - 0.08, uIn + 0.08, 0.2, 0.86));
    yield;
    if (sh === 2) for (const k of [-1, 1]) P.add(cbox(0.012, 0.2, 0.05, 0.004), T(x0 + k * 0.07 * th, yK - 0.17, 0.05 * th));
    // the ankle: a rod in a spring between the shin and the ankle block, drums either side
    P.add(lathe([[0, yA - 0.01], [0.022, yA - 0.01], [0.022, yA + 0.15], [0, yA + 0.15]], 12), T(x0, 0, 0), {crease: 30, rim: 1});
    yield;
    P.add(lathe([[0, yA + 0.03], [0.027, yA + 0.03], [0.027, yA + 0.128], [0, yA + 0.128]], 12), T(x0, 0, 0), {crease: 89});
    yield;
    P.line(helix(0.033, yA + 0.03, yA + 0.128, 6.5), LOOK.edgeLevel, 1.1, T(x0, 0, 0));
    P.add(cbox(0.08, 0.045, 0.085, 0.006), T(x0, yA, 0));
    yield;
    for (const k of [-1, 1]) P.add(drum(0.032, 0.024), mul(T(x0 + k * 0.05, yA, 0), k > 0 ? AXIS_X : AXIS_NX), {rim: 1});
    // the foot: a stepped block
    const fv = G.foot;
    const long = fv === 2 ? 1.14 : 1;
    const foot = bod([
      {y: 0, w: 0.094, d: 0.15 * long, n: 6, x: x0, z: 0.04 * long},
      {y: 0.026, w: 0.094, d: 0.15 * long, n: 6, x: x0, z: 0.04 * long},
      {y: fv === 2 ? 0.06 : 0.07, w: 0.074, d: 0.11 * long, n: 5, x: x0, z: 0.03},
      {y: 0.115, w: 0.052, d: 0.066, n: 4, x: x0, z: 0},
    ]);
    P.add(shell(foot, {off: -0.008, nu: 28, nv: 8}), null, {crease: 30});
    yield;
    if (fv === 1) {
      P.add(plate(foot, -0.13, -0.005, 0.05, 0.5));
      yield;
      P.add(plate(foot, 0.005, 0.13, 0.05, 0.5));
      yield;
      // two claw toes reaching forward
      for (const k of [-1, 1]) {
        P.add(cbox(0.04, 0.03, 0.075, 0.006), mul(T(x0 + k * 0.034, 0.016, 0.04 + 0.15 + 0.02), RX(0.12)));
        P.add(cbox(0.032, 0.022, 0.04, 0.005), mul(T(x0 + k * 0.034, 0.011, 0.04 + 0.15 + 0.07), RX(0.3)));
      }
    } else P.add(plate(foot, -0.13, 0.13, 0.05, 0.5));
    P.add(plate(foot, -0.16, 0.16, 0.56, 0.97));
    yield;
    P.add(plate(foot, uOut - 0.09, uOut + 0.09, 0.06, 0.8));
    yield;
    P.add(plate(foot, uIn - 0.09, uIn + 0.09, 0.06, 0.8));
    yield;
    P.add(plate(foot, 0.4, 0.6, 0.06, 0.8));
    yield;
    anchors[`knee${s < 0 ? 'L' : 'R'}`] = {part: name, at: new Vector3(x0, yK, 0.07)};
    anchors[`foot${s < 0 ? 'L' : 'R'}`] = {part: name, at: new Vector3(x0, 0.05, 0.15)};
  }

  // ================================================================ light: lines from the creases, the network, the veins
  const noise = simplex3(st('veins'));
  const vf = G.veinFreq;
  const filament = (x, y, z) => {
    const n = noise(x * vf, y * vf, z * vf) + 0.2 * noise(x * vf * 2 + 17, y * vf * 2 + 17, z * vf * 2 + 17);
    return (1 - Math.min(Math.abs(n), 1)) ** 7;
  };
  const stats = {triangles: 0, edges: 0, network: 0, nodes: 0, dust: 0, gold: 0};
  const parts = {};
  function* lightPart(name) {
    const P = B[name];
    const r = st(`light:${name}`);
    // hull
    let nv = 0;
    for (const pc of P.pieces) nv += pc.p.length / 3;
    const pos = new Float32Array(nv * 3);
    const rim = new Float32Array(nv);
    let o = 0;
    for (const pc of P.pieces) {
      pos.set(pc.p, o * 3);
      rim.fill(pc.rim, o, o + pc.p.length / 3);
      o += pc.p.length / 3;
    }
    const hg = new BufferGeometry();
    hg.setAttribute('position', new Float32BufferAttribute(pos, 3));
    hg.setAttribute('aRim', new Float32BufferAttribute(rim, 1));
    stats.triangles += nv / 3;
    // creases, each with its two faces' normals
    const segs = P.segs;
    for (const pc of P.pieces) {
      yield;
      const e = creases(pc.p, pc.crease);
      for (let i = 0; i < e.length; i += 12) {
        segs.push(e[i], e[i + 1], e[i + 2], e[i + 3], e[i + 4], e[i + 5], LOOK.edgeLevel * (0.92 + 0.16 * r()), LOOK.edgeWidth, 0);
        segs.push(e[i + 6], e[i + 7], e[i + 8], e[i + 9], e[i + 10], e[i + 11]);
      }
    }
    stats.edges += segs.length / 15;
    // where light can sit: plate faces (network and dust) and the core between them (a little dust)
    const tp = [];
    const to = [];
    const tr = [];
    const cumD = [];
    let aD = 0;
    const A = new Vector3();
    const Bv = new Vector3();
    const C = new Vector3();
    for (const [pi, pc] of P.pieces.entries()) {
      if (pi % 8 === 7) yield;
      for (let t = 0; t < pc.r.length; t++) {
        const role = pc.r[t];
        if (!role) continue;
        const q = pc.p;
        const k = t * 9;
        A.set(q[k], q[k + 1], q[k + 2]);
        Bv.set(q[k + 3], q[k + 4], q[k + 5]).sub(A);
        C.set(q[k + 6], q[k + 7], q[k + 8]).sub(A);
        const area = Bv.cross(C).length() / 2;
        if (area <= 0) continue;
        aD += role === 1 ? area * pc.light : area * 0.22;
        tp.push(pi);
        to.push(k);
        tr.push(role);
        cumD.push(aD);
      }
    }
    const pickTri = (cum, total) => {
      const x = r() * total;
      let lo = 0;
      let hi = cum.length - 1;
      while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (cum[mid] < x) lo = mid + 1;
        else hi = mid;
      }
      return lo;
    };
    const onTri = (i, out, nrm) => {
      const q = P.pieces[tp[i]].p;
      const k = to[i];
      let a = r();
      let b = r();
      if (a + b > 1) {
        a = 1 - a;
        b = 1 - b;
      }
      A.set(q[k], q[k + 1], q[k + 2]);
      Bv.set(q[k + 3], q[k + 4], q[k + 5]);
      C.set(q[k + 6], q[k + 7], q[k + 8]);
      out.copy(A).multiplyScalar(1 - a - b).addScaledVector(Bv, a).addScaledVector(C, b);
      if (nrm) nrm.copy(Bv.sub(A)).cross(C.sub(A)).normalize();
      return out;
    };
    // nodes and network, one plate at a time: blue noise at the seed's spacing, finer on the big plates (their network
    // fine and dim, the plate's outline left to carry it), and a Gabriel graph over the plate's nodes with a seeded share
    // of its links kept
    const sp0 = G.spacing * (name === 'head' ? 0.75 : 1);
    const nodes = [];
    const degree = [];
    const net = [];
    const p = new Vector3();
    const nn = new Vector3();
    const m = new Vector3();
    for (const pc of P.pieces) {
      yield;
      const q = pc.p;
      const tri = [];
      const cum = [];
      let area = 0;
      for (let t = 0; t < pc.r.length; t++) {
        if (pc.r[t] !== 1) continue;
        const k = t * 9;
        A.set(q[k], q[k + 1], q[k + 2]);
        Bv.set(q[k + 3], q[k + 4], q[k + 5]).sub(A);
        C.set(q[k + 6], q[k + 7], q[k + 8]).sub(A);
        const a = (Bv.cross(C).length() / 2) * pc.light;
        if (a <= 0) continue;
        area += a;
        tri.push(k);
        cum.push(area);
      }
      if (area <= 0) continue;
      const big = area > 0.012;
      const sp = sp0 * (big ? 0.66 : 1);
      const minD2 = (sp * 0.9) ** 2;
      const cell = sp;
      const grid = new Map();
      const at = (x, y, z) => ((Math.floor(x / cell) + 512) * 1024 + (Math.floor(y / cell) + 512)) * 1024 + (Math.floor(z / cell) + 512);
      const local = [];
      const lnrm = [];
      const cand = Math.ceil((area / (0.866 * sp * sp)) * 3);
      for (let c = 0; c < cand; c++) {
        if ((c & 255) === 255) yield;
        const x = r() * area;
        let lo = 0;
        let hi = cum.length - 1;
        while (lo < hi) {
          const mid = (lo + hi) >> 1;
          if (cum[mid] < x) lo = mid + 1;
          else hi = mid;
        }
        const k = tri[lo];
        let a = r();
        let b = r();
        if (a + b > 1) {
          a = 1 - a;
          b = 1 - b;
        }
        A.set(q[k], q[k + 1], q[k + 2]);
        Bv.set(q[k + 3], q[k + 4], q[k + 5]);
        C.set(q[k + 6], q[k + 7], q[k + 8]);
        p.copy(A).multiplyScalar(1 - a - b).addScaledVector(Bv, a).addScaledVector(C, b);
        nn.copy(Bv.sub(A)).cross(C.sub(A)).normalize();
        const ix = Math.floor(p.x / cell);
        const iy = Math.floor(p.y / cell);
        const iz = Math.floor(p.z / cell);
        let ok = true;
        for (let dx = -1; dx <= 1 && ok; dx++)
          for (let dy = -1; dy <= 1 && ok; dy++)
            for (let dz = -1; dz <= 1 && ok; dz++) {
              const list = grid.get(((ix + dx + 512) * 1024 + (iy + dy + 512)) * 1024 + (iz + dz + 512));
              if (list)
                for (const j of list)
                  if (local[j].distanceToSquared(p) < minD2) {
                    ok = false;
                    break;
                  }
            }
        if (!ok) continue;
        const kk = at(p.x, p.y, p.z);
        if (!grid.has(kk)) grid.set(kk, []);
        grid.get(kk).push(local.length);
        local.push(p.clone());
        lnrm.push(nn.clone());
      }
      const linkR2 = (sp * 2.1) ** 2;
      const deg = new Uint8Array(local.length);
      for (let i = 0; i < local.length; i++) {
        if ((i & 63) === 63) yield;
        const o = local[i];
        const ix = Math.floor(o.x / cell);
        const iy = Math.floor(o.y / cell);
        const iz = Math.floor(o.z / cell);
        const nb = [];
        for (let dx = -2; dx <= 2; dx++)
          for (let dy = -2; dy <= 2; dy++)
            for (let dz = -2; dz <= 2; dz++) {
              const list = grid.get(((ix + dx + 512) * 1024 + (iy + dy + 512)) * 1024 + (iz + dz + 512));
              if (list) for (const j of list) if (j !== i && local[j].distanceToSquared(o) < linkR2) nb.push(j);
            }
        for (const j of nb) {
          if (j < i || Math.abs(lnrm[i].dot(lnrm[j])) < 0.6) continue;
          m.addVectors(o, local[j]).multiplyScalar(0.5);
          const rad2 = o.distanceToSquared(local[j]) / 4;
          let gab = true;
          for (const k of nb)
            if (k !== j && local[k].distanceToSquared(m) < rad2 * 0.97) {
              gab = false;
              break;
            }
          if (!gab || r() > G.keep) continue;
          const b = local[j];
          const lv = big ? LOOK.fineLevel * (0.6 + 0.8 * r()) : LOOK.netLevel * (0.55 + 0.9 * r());
          net.push(o.x, o.y, o.z, b.x, b.y, b.z, lv, big ? LOOK.fineWidth : LOOK.netWidth, 0, 0, 0, 0, 0, 0, 0);
          deg[i]++;
          deg[j]++;
        }
      }
      for (let i = 0; i < local.length; i++) {
        nodes.push(local[i]);
        degree.push(big ? -deg[i] - 1 : deg[i]);
      }
    }
    // shuffled so a phone can draw a prefix and keep an even spread
    const shuffle = (arr, stride) => {
      const n = arr.length / stride;
      const tmp = new Array(stride);
      for (let i = n - 1; i > 0; i--) {
        const j = Math.floor(r() * (i + 1));
        for (let k = 0; k < stride; k++) {
          tmp[k] = arr[i * stride + k];
          arr[i * stride + k] = arr[j * stride + k];
          arr[j * stride + k] = tmp[k];
        }
      }
      return arr;
    };
    yield;
    shuffle(net, 15);
    yield;
    stats.network += net.length / 15;
    const pts = [];
    nodes.forEach((q, i) => {
      const fine = degree[i] < 0;
      const d = fine ? -degree[i] - 1 : degree[i];
      const glint = r() < (fine ? 0.02 : 0.035);
      const lv = glint ? 0.95 : LOOK.nodeLevel * (fine ? 0.72 : 1) * (0.6 + 0.12 * Math.min(d, 4) + 0.25 * r());
      const size = glint ? LOOK.nodeSize * 1.5 : LOOK.nodeSize * (fine ? 0.72 : 1) * (0.85 + 0.3 * r());
      pts.push(q.x, q.y, q.z, Math.min(lv, 1), size);
    });
    for (const q of P.lamps) {
      pts.push(q.x, q.y, q.z, 1, 12, q.x, q.y, q.z, 0.28, 36);
    }
    const nodeCount = pts.length / 5;
    stats.nodes += nodeCount;
    // dust gathered into veins
    const want = Math.round(aD * 12000);
    let got = 0;
    for (let tries = 0; got < want && tries < want * 14 && aD > 0; tries++) {
      if ((tries & 1023) === 1023) yield;
      const ti = pickTri(cumD, aD);
      onTri(ti, p);
      const f = filament(p.x, p.y, p.z);
      if (r() > G.veinFloor + (1 - G.veinFloor) * f) continue;
      const core = tr[ti] === 2;
      pts.push(p.x, p.y, p.z, LOOK.dustLevel * (0.45 + 0.9 * r()) * (core ? 0.55 : 1) * (0.6 + 0.4 * f), LOOK.dustSize * (0.75 + 0.5 * r()));
      got++;
    }
    stats.dust += got;
    yield;

    const show = {value: 1};
    // the hull's opacity and its rim's light: equal to show, except while the robot is ghosted
    const solid = {value: 1};
    const rimLevel = {value: 1};
    const group = new Group();
    group.name = name;
    const hull = new Mesh(hg, hullMaterial(uniforms, show, solid, rimLevel));
    hull.frustumCulled = false;
    group.add(hull);
    const flat = new Float32Array(segs.length + net.length);
    flat.set(segs);
    flat.set(net, segs.length);
    yield;
    const lines = lineMesh(flat, uniforms, show);
    group.add(lines);
    yield;
    const points = pointMesh(new Float32Array(pts), uniforms, show);
    group.add(points);
    root.add(group);
    // shown: a deferred part waits hidden until the stage has uploaded it (see createStage)
    parts[name] = {group, show, solid, rimLevel, ghostLevel: 0, shown: !defer, hull, lines, points, counts: {edges: segs.length / 15, network: net.length / 15, nodes: nodeCount, dust: got}, axis: new Vector3(...AXIS[name]).normalize()};
  }

  // ================================================================ the core: gold, dark until paid
  const paid = {value: 0};
  function* corePart() {
    const {yc, zp, wi, hi, cut} = built.core;
    const segs = [];
    const oct = (k) => octagon(wi * k, hi * k, cut * k).map(([x, y]) => new Vector3(x, yc + y, zp));
    const rmax = Math.hypot(wi / 2, hi / 2);
    const push = (a, b, level, width) => {
      const rr = Math.hypot((a.x + b.x) / 2, (a.y + b.y) / 2 - yc) / rmax;
      segs.push(a.x, a.y, a.z, b.x, b.y, b.z, level, width, rr, 0, 0, 0, 0, 0, 0);
    };
    const ringScales = [];
    for (let k = 1; k <= G.rings; k++) {
      const s = 0.94 * (k / G.rings) ** 0.85;
      ringScales.push(s);
      const o = oct(s);
      for (let i = 0; i < o.length; i++) push(o[i], o[(i + 1) % o.length], 1, 1.4);
    }
    for (let k = 0; k < G.rays; k++) {
      const a = (k / G.rays) * Math.PI * 2 + Math.PI / G.rays;
      const d = new Vector2(Math.sin(a), Math.cos(a));
      // the ray meets the outer octagon: scale until it leaves the box or the cut corner
      const sx = wi * 0.48;
      const sy = hi * 0.48;
      let t = Math.min(Math.abs(d.x) > 1e-6 ? sx / Math.abs(d.x) : 1e9, Math.abs(d.y) > 1e-6 ? sy / Math.abs(d.y) : 1e9);
      const c = (sx + sy - cut * 0.96) / (Math.abs(d.x) + Math.abs(d.y));
      t = Math.min(t, c);
      const a0 = new Vector3(d.x * 0.012, yc + d.y * 0.012, zp);
      const a1 = new Vector3(d.x * t, yc + d.y * t, zp);
      const n = 6;
      for (let i = 0; i < n; i++) push(a0.clone().lerp(a1, i / n), a0.clone().lerp(a1, (i + 1) / n), 0.86 * (1 - (0.3 * i) / n), 0.95);
    }
    stats.gold = segs.length / 15;
    const g = parts.torso;
    const lines = lineMesh(new Float32Array(segs), uniforms, g.show, GOLD, paid);
    lines.renderOrder = 4;
    g.group.add(lines);
    const glow = new Mesh(new PlaneGeometry(wi, hi), coreGlowMaterial(uniforms, g.show, paid, new Vector2(wi / 2, hi / 2), cut, ringScales));
    glow.position.set(0, yc, zp + 0.0005);
    glow.frustumCulled = false;
    glow.renderOrder = 4;
    g.group.add(glow);
    g.core = {lines, glow};
  }

  // ================================================================ pose
  // the latest state, for parts that are built after it was given
  let lastState = {};
  function pose(state = {}) {
    lastState = state;
    const travel = state.travel == null ? 1 : clamp01(state.travel);
    const calm = Boolean(state.calm);
    uniforms.uLight.value = clamp01(state.light ?? 1) * (calm ? CALM_LIGHT : 1);
    const ghost = clamp01(state.ghost ?? 0);
    for (const name of ORDER) {
      const p = parts[name];
      if (!p) continue;
      if (!p.shown) {
        p.group.visible = false;
        continue;
      }
      const s = partScalar(state, name);
      if (ghost > 0) {
        // seated and solid from the first frame; the full light rises with the scalar while the ghost's silhouette
        // fades under it (drawn in the stage's ghost layer), so nothing jumps as a part crosses over
        const k = smooth(0, 1, s);
        p.group.visible = true;
        p.show.value = k;
        p.solid.value = 1;
        p.rimLevel.value = ghost + (1 - ghost) * k;
        p.ghostLevel = ghost * (1 - k);
        p.group.position.copy(p.axis).multiplyScalar(-0.006 * Math.sin(Math.PI * clamp01((s - 0.6) / 0.4)));
        continue;
      }
      p.ghostLevel = 0;
      p.group.visible = s > 0;
      let off;
      if (calm) {
        // calm: half the distance, easing out, past the seat by a twentieth of it and back; the light rises with the
        // motion and never above its resting level
        p.show.value = smooth(0, 0.7, s);
        off = (1 - s) ** 3 - 0.05 * Math.sin(Math.PI * clamp01((s - 0.6) / 0.4));
        p.group.position.copy(p.axis).multiplyScalar(AWAY * 0.5 * travel * off);
      } else {
        p.show.value = smooth(0, 0.45, s);
        const u = clamp01(s / 0.92);
        p.group.position.copy(p.axis).multiplyScalar(AWAY * travel * (1 - u ** 2.6));
      }
    }
    for (const name of ORDER) {
      if (ghost > 0 || !parts[name]?.shown) continue;
      parts[name].solid.value = parts[name].show.value;
      parts[name].rimLevel.value = parts[name].show.value;
    }
    paid.value = clamp01(state.paid ?? 0);
  }

  // The ghost layer, drawn by the stage after the glow is taken: only the lines of parts still (partly) ghosted, at
  // their ghost level, silhouettes only. ghostLayer(true) sets it up and says whether there is anything to draw;
  // ghostLayer(false) puts the pose back.
  function ghostLayer(on) {
    let any = false;
    for (const name of ORDER) {
      const p = parts[name];
      if (!p || !p.shown) continue;
      if (on) {
        p.saved = p.show.value;
        p.savedVisible = p.group.visible;
        const g = p.ghostLevel > 0.001;
        any = any || g;
        p.group.visible = g;
        p.hull.visible = false;
        p.points.visible = false;
        if (p.core) p.core.lines.visible = p.core.glow.visible = false;
        p.show.value = p.ghostLevel;
      } else {
        p.group.visible = p.savedVisible ?? p.group.visible;
        p.hull.visible = true;
        p.points.visible = true;
        if (p.core) p.core.lines.visible = p.core.glow.visible = true;
        p.show.value = p.saved ?? p.show.value;
      }
    }
    uniforms.uGhost.value = on ? 1 : 0;
    return any;
  }

  const anchorAt = (k, out = new Vector3()) => {
    const a = anchors[k];
    const g = parts[a.part]?.group;
    if (!g) return out.copy(a.at);
    g.updateWorldMatrix(true, false);
    return out.copy(a.at).applyMatrix4(g.matrixWorld);
  };

  // detail: the share of dust and network a smaller canvas draws (nodes, creases and the core always whole)
  let detail = 1;
  function setDetail(share = 1) {
    detail = share;
    for (const name of ORDER) {
      const p = parts[name];
      if (!p) continue;
      const c = p.counts;
      p.points.geometry.setDrawRange(0, c.nodes + Math.round(c.dust * share));
      p.lines.geometry.instanceCount = c.edges + Math.round(c.network * Math.min(1, 0.4 + 0.6 * share));
    }
  }

  // The robot's top from its recipe, with no geometry built: the helmet's shell, its crown plates (and crest), and an
  // antenna or spire, computed as their geometry would place them. The stage frames a deferred robot by it.
  function recipeTop() {
    const {hh, head} = headRecipe();
    let top = head.f.y(1);
    for (const [u0, u1] of [
      [0.004, 0.496],
      [0.504, 0.996],
    ])
      top = Math.max(top, plateTop(head, u0, u1, 0.65, 0.995, {lift: 0.004}));
    if (G.helmet === 1)
      for (const [u0, u1, v0] of [
        [-0.018, 0.018, 0.58],
        [0.482, 0.518, 0.55],
      ])
        top = Math.max(top, plateTop(head, u0, u1, v0, 0.999, {lift: 0.024, t: 0.032, bevel: 0.005}));
    if (G.antenna === 1) top = Math.max(top, yN + hh * 0.5 + 0.175 + 0.012);
    if (G.antenna === 2) top = Math.max(top, head.at(0, 1).y - 0.006 + 0.1);
    return top;
  }
  const bounds = {top: recipeTop()};

  // per part as it is built: the true top (antennae and spires included, for framing) and, for an arm, the hand's
  // anchor at the lowest point of its geometry, lifted a little
  stats.top = 0;
  function measure(name) {
    let low = new Vector3(0, Infinity, 0);
    for (const q of B[name].pieces)
      for (let i = 1; i < q.p.length; i += 3) {
        if (q.p[i] > stats.top) stats.top = q.p[i];
        if (q.p[i] < low.y) low.set(q.p[i - 1], q.p[i], q.p[i + 1]);
      }
    if (name === 'armL' || name === 'armR') anchors[`hand${name.slice(3)}`] = {part: name, at: low.add(new Vector3(0, 0.04, 0))};
  }
  function finish() {
    stats.height = yN + 0.185 * G.head * (0.62 + 0.38 * G.crown);
  }

  // The build, part by part in ORDER: its geometry, its light (the core after the torso), then it takes the latest
  // state. Built at once by default; with defer, buildFor(ms) runs it in slices and each part appears as it is done.
  const geometry = {torso: torsoPart, head: headPart, armL: () => armPart(-1), armR: () => armPart(1), shoulderL: () => guardPart(-1), shoulderR: () => guardPart(1), hips: hipsPart, legL: () => legPart(-1), legR: () => legPart(1)};
  function* steps() {
    for (const name of ORDER) {
      yield* geometry[name]();
      measure(name);
      yield;
      yield* lightPart(name);
      if (name === 'torso') yield* corePart();
      if (detail !== 1) setDetail(detail);
      pose(lastState);
      yield name;
    }
    finish();
  }
  const run = steps();
  let complete = false;
  stats.slices = 0;
  stats.sliceMaxMs = 0;
  /** Runs the build for about `ms` milliseconds; returns {done, added: the parts that appeared}. */
  // the longest recent step, so a slice stops before a step would carry it past its budget
  let stepEst = 0;
  function buildFor(ms) {
    const start = performance.now();
    const added = [];
    while (!complete) {
      const t = performance.now();
      const r = run.next();
      const now = performance.now();
      stepEst = Math.max(stepEst * 0.9, now - t);
      if (r.done) complete = true;
      else if (typeof r.value === 'string') added.push(r.value);
      if (now - start + stepEst >= ms) break;
    }
    const took = performance.now() - start;
    stats.slices++;
    stats.sliceMaxMs = Math.max(stats.sliceMaxMs, Math.round(took * 10) / 10);
    stats.buildMs = Math.round((stats.buildMs ?? 0) + took);
    return {done: complete, added};
  }
  if (!defer) {
    while (!run.next().done);
    complete = true;
    stats.buildMs = typeof performance !== 'undefined' ? Math.round(performance.now() - t0) : 0;
  }

  return {
    root,
    pose,
    ghostLayer,
    anchors,
    anchorAt,
    parts,
    genome: G,
    /** From the recipe, before any geometry: top, for framing. */
    bounds,
    stats,
    uniforms,
    setDetail,
    buildFor,
    get complete() {
      return complete;
    },
  };
}
