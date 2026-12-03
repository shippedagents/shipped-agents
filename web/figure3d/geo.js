// The shop every part is cut from. Surfaces are built as plain triangle soups (Float32Array, 9 numbers a triangle) with
// a role per triangle: 1 the outer face of a plate (carries the network and the dust), 2 the dark core under the plates
// (a little dust), 0 walls, bevels and undersides (nothing). Shapes from three (lathe, extrude) come in the same form.
//
// body(keys) is a loft of superellipse sections along y: u runs round it (0 the front, +z; 0.25 the +x side; 0.5 the
// back), v along it from the first key to the last. Each key: y, w and d (half width and depth), n (the superellipse's
// exponent: 2 an ellipse, higher boxier), x and z (the section's centre), tx and tz (a slant: y rises by tx per unit of
// x). Keys are joined by Catmull-Rom curves, so a body can be sampled at any resolution.
import {ExtrudeGeometry, LatheGeometry, Shape, Vector2, Vector3} from 'three';

const TAU = Math.PI * 2;
const spow = (x, e) => Math.sign(x) * Math.abs(x) ** e;

function track(vals) {
  const n = vals.length;
  return (v) => {
    const f = Math.min(Math.max(v, 0), 1) * (n - 1);
    const i = Math.min(Math.floor(f), n - 2);
    const t = f - i;
    const p0 = vals[Math.max(i - 1, 0)];
    const p1 = vals[i];
    const p2 = vals[i + 1];
    const p3 = vals[Math.min(i + 2, n - 1)];
    const t2 = t * t;
    return 0.5 * (2 * p1 + (p2 - p0) * t + (2 * p0 - 5 * p1 + 4 * p2 - p3) * t2 + (3 * p1 - p0 - 3 * p2 + p3) * t2 * t);
  };
}

export function body(keys) {
  const f = {};
  for (const k of ['y', 'w', 'd', 'n', 'x', 'z', 'tx', 'tz']) f[k] = track(keys.map((o) => o[k] ?? (k === 'n' ? 4 : 0)));
  const at = (u, v, out = new Vector3()) => {
    const phi = u * TAU;
    const e = 2 / f.n(v);
    const lx = f.w(v) * spow(Math.sin(phi), e);
    const lz = f.d(v) * spow(Math.cos(phi), e);
    return out.set(f.x(v) + lx, f.y(v) + f.tx(v) * lx + f.tz(v) * lz, f.z(v) + lz);
  };
  const a = new Vector3();
  const b = new Vector3();
  const tu = new Vector3();
  const tv = new Vector3();
  const c = new Vector3();
  const normal = (u, v, out = new Vector3()) => {
    const du = 4e-4;
    const dv = 4e-4;
    tu.subVectors(at(u + du, v, a), at(u - du, v, b));
    const v0 = Math.max(0, v - dv);
    const v1 = Math.min(1, v + dv);
    tv.subVectors(at(u, v1, a), at(u, v0, b));
    out.crossVectors(tu, tv);
    if (out.lengthSq() < 1e-20) out.set(0, v > 0.5 ? 1 : -1, 0);
    out.normalize();
    at(u, v, a);
    c.set(f.x(v), f.y(v), f.z(v));
    if (out.dot(a.sub(c)) < 0) out.negate();
    return out;
  };
  return {at, normal, f};
}

// a triangle soup with a role per triangle
export class Soup {
  constructor() {
    this.p = [];
    this.r = [];
  }
  tri(a, b, c, role) {
    this.p.push(a.x, a.y, a.z, b.x, b.y, b.z, c.x, c.y, c.z);
    this.r.push(role);
  }
  quad(a, b, c, d, role) {
    this.tri(a, b, c, role);
    this.tri(a, c, d, role);
  }
}

const angleBetween = (n0, n1) => Math.acos(Math.min(1, Math.max(-1, n0.dot(n1))));

/**
 * A plate over [u0, u1] x [v0, v1] of a body: its face `lift` over the surface, `t` thick, a chamfer of `bevel` all
 * round. Resolution follows the surface's turn, so its face stays smooth (no facet over 5 degrees).
 */
// a plate's resolution and chamfer insets, shared by plate() and plateTop()
function plateGrid(B, u0, u1, v0, v1, bevel) {
  const uc = (u0 + u1) / 2;
  const vc = (v0 + v1) / 2;
  const P = new Vector3();
  const Q = new Vector3();
  const su = B.at(uc + 1e-3, vc, P).distanceTo(B.at(uc - 1e-3, vc, Q)) / 2e-3;
  const sv = B.at(uc, Math.min(1, vc + 1e-3), P).distanceTo(B.at(uc, Math.max(0, vc - 1e-3), Q)) / 2e-3 || 1;
  const bu = Math.min(bevel / su, (u1 - u0) * 0.2);
  const bv = Math.min(bevel / sv, (v1 - v0) * 0.2);
  const turnU = Math.max(angleBetween(B.normal(u0, vc), B.normal(uc, vc)) + angleBetween(B.normal(uc, vc), B.normal(u1, vc)), 0);
  const turnV = Math.max(angleBetween(B.normal(uc, v0), B.normal(uc, vc)) + angleBetween(B.normal(uc, vc), B.normal(uc, v1)), 0);
  const nu = Math.min(28, Math.max(2, Math.ceil(turnU / (5 * Math.PI / 180))));
  const nv = Math.min(28, Math.max(2, Math.ceil(turnV / (5 * Math.PI / 180))));
  return {bu, bv, nu, nv};
}

/**
 * The highest point a plate would have, from its top row of points, with no triangles built (for framing a robot
 * whose geometry does not exist yet). For plates whose surface rises toward v1, as a helmet's crown does.
 */
export function plateTop(B, u0, u1, v0, v1, {t = 0.016, lift = 0.006, bevel = 0.005} = {}) {
  const {bu, bv, nu} = plateGrid(B, u0, u1, v0, v1, bevel);
  let top = -Infinity;
  for (const [inset, off] of [
    [1, lift],
    [0, lift - bevel],
    [0, lift - t],
  ])
    for (let i = 0; i <= nu; i++) {
      const u = u0 + inset * bu + (u1 - u0 - 2 * inset * bu) * (i / nu);
      const v = v0 + inset * bv + (v1 - v0 - 2 * inset * bv);
      top = Math.max(top, B.at(u, v).addScaledVector(B.normal(u, v), off).y);
    }
  return top;
}

export function plate(B, u0, u1, v0, v1, {t = 0.016, lift = 0.006, bevel = 0.005, role = 1} = {}) {
  const {bu, bv, nu, nv} = plateGrid(B, u0, u1, v0, v1, bevel);
  const grid = (inset, off) => {
    const g = [];
    for (let j = 0; j <= nv; j++) {
      const row = [];
      for (let i = 0; i <= nu; i++) {
        const u = u0 + inset * bu + (u1 - u0 - 2 * inset * bu) * (i / nu);
        const v = v0 + inset * bv + (v1 - v0 - 2 * inset * bv) * (j / nv);
        const p = B.at(u, v);
        row.push(p.addScaledVector(B.normal(u, v), off));
      }
      g.push(row);
    }
    return g;
  };
  const top = grid(1, lift);
  const mid = grid(0, lift - bevel);
  const bot = grid(0, lift - t);
  const s = new Soup();
  for (let j = 0; j < nv; j++)
    for (let i = 0; i < nu; i++) {
      s.quad(top[j][i], top[j][i + 1], top[j + 1][i + 1], top[j + 1][i], role);
      s.quad(bot[j][i], bot[j + 1][i], bot[j + 1][i + 1], bot[j][i + 1], 0);
    }
  const loop = [];
  for (let i = 0; i <= nu; i++) loop.push([0, i]);
  for (let j = 1; j <= nv; j++) loop.push([j, nu]);
  for (let i = nu - 1; i >= 0; i--) loop.push([nv, i]);
  for (let j = nv - 1; j >= 1; j--) loop.push([j, 0]);
  for (let k = 0; k < loop.length; k++) {
    const [ja, ia] = loop[k];
    const [jb, ib] = loop[(k + 1) % loop.length];
    s.quad(top[ja][ia], mid[ja][ia], mid[jb][ib], top[jb][ib], 0);
    s.quad(mid[ja][ia], bot[ja][ia], bot[jb][ib], mid[jb][ib], 0);
  }
  // curved faces draw their own silhouette
  s.rim = 0.7;
  return s;
}

/** The whole body as a closed surface pushed `off` along its normal (negative: the core under the plates). */
export function shell(B, {off = -0.01, nu = 32, nv = 12, v0 = 0, v1 = 1, role = 2, caps = true} = {}) {
  const g = [];
  for (let j = 0; j <= nv; j++) {
    const row = [];
    const v = v0 + ((v1 - v0) * j) / nv;
    for (let i = 0; i <= nu; i++) {
      const u = i / nu;
      row.push(B.at(u, v).addScaledVector(B.normal(u, v), off));
    }
    g.push(row);
  }
  const s = new Soup();
  for (let j = 0; j < nv; j++) for (let i = 0; i < nu; i++) s.quad(g[j][i], g[j][i + 1], g[j + 1][i + 1], g[j + 1][i], role);
  if (caps)
    for (const [j, v] of [
      [0, v0],
      [nv, v1],
    ]) {
      const c = new Vector3(B.f.x(v), B.f.y(v), B.f.z(v));
      for (let i = 0; i < nu; i++) s.tri(c, g[j][i], g[j][i + 1], 0);
    }
  s.rim = 0.5;
  return s;
}

/** Triangles of a three geometry as a soup, all with one role. */
export function soupOf(geo, role = 1) {
  const g = geo.index ? geo.toNonIndexed() : geo;
  const s = new Soup();
  s.p = Array.from(g.attributes.position.array);
  s.r = new Array(s.p.length / 9).fill(role);
  geo.dispose();
  if (g !== geo) g.dispose();
  return s;
}

/**
 * A drum round +y: radius r, height h, a chamfer, and on its +y face a raised hub ring and a recessed centre, so its
 * cap carries three concentric rings of light. 14 sides.
 */
export function drum(r, h, {seg = 14, hub = true, role = 0} = {}) {
  const c = Math.min(r * 0.18, h * 0.3);
  const pts = [
    [0, -h / 2],
    [r - c, -h / 2],
    [r, -h / 2 + c],
    [r, h / 2 - c],
    [r - c, h / 2],
  ];
  if (hub) pts.push([r * 0.74, h / 2], [r * 0.7, h / 2 + c * 0.7], [r * 0.46, h / 2 + c * 0.7], [r * 0.42, h / 2 + c * 0.2], [0, h / 2 + c * 0.2]);
  else pts.push([0, h / 2]);
  return soupOf(new LatheGeometry(pts.map(([x, y]) => new Vector2(Math.max(x, 1e-4), y)), seg), role);
}

/** A ring (washer) round +y. */
export function ringY(r0, r1, h, seg = 18, role = 0) {
  const pts = [
    [r0, -h / 2],
    [r1, -h / 2],
    [r1, h / 2],
    [r0, h / 2],
    [r0, -h / 2],
  ];
  return soupOf(new LatheGeometry(pts.map(([x, y]) => new Vector2(x, y)), seg), role);
}

/** A lathe from (radius, y) pairs, closed to the axis by the caller's profile. */
export const lathe = (pts, seg = 18, role = 0) => soupOf(new LatheGeometry(pts.map(([x, y]) => new Vector2(Math.max(x, 1e-4), y)), seg), role);

/** A polygon (x, y pairs, counter-clockwise) extruded `depth` along z, centred, with a chamfer all round. holes: polygons. */
export function slab(poly, depth, {bevel = 0.006, holes = [], role = 1, curve = 12} = {}) {
  const sh = new Shape(poly.map(([x, y]) => new Vector2(x, y)));
  for (const h of holes) sh.holes.push(new Shape(h.map(([x, y]) => new Vector2(x, y))));
  const d = Math.max(1e-4, depth - 2 * bevel);
  const g = new ExtrudeGeometry(sh, {depth: d, bevelEnabled: bevel > 0, bevelThickness: bevel, bevelSize: bevel, bevelSegments: 1, curveSegments: curve});
  g.translate(0, 0, -d / 2);
  return soupOf(g, role);
}

/** An octagon: a w x h rectangle with corners cut by c, centred, counter-clockwise. */
export const octagon = (w, h, c) => {
  const x = w / 2;
  const y = h / 2;
  return [
    [-x + c, -y],
    [x - c, -y],
    [x, -y + c],
    [x, y - c],
    [x - c, y],
    [-x + c, y],
    [-x, y - c],
    [-x, -y + c],
  ];
};

/** A box with chamfered edges, centred. */
export const cbox = (w, h, d, c = 0.006, role = 1) => slab(octagon(w, h, Math.min(c * 1.4, w / 3, h / 3)), d, {bevel: Math.min(c, d / 3), role});

/** An annular sector in the xy plane (angles in radians from +y, turning toward +x), extruded along z. */
export function band(r0, r1, a0, a1, depth, {bevel = 0.007, seg = 18, role = 1} = {}) {
  const pts = [];
  for (let k = 0; k <= seg; k++) {
    const a = a0 + ((a1 - a0) * k) / seg;
    pts.push([Math.sin(a) * r1, Math.cos(a) * r1]);
  }
  for (let k = seg; k >= 0; k--) {
    const a = a0 + ((a1 - a0) * k) / seg;
    pts.push([Math.sin(a) * r0, Math.cos(a) * r0]);
  }
  let area = 0;
  for (let i = 0; i < pts.length; i++) {
    const [x0, y0] = pts[i];
    const [x1, y1] = pts[(i + 1) % pts.length];
    area += x0 * y1 - x1 * y0;
  }
  return slab(area < 0 ? pts.reverse() : pts, depth, {bevel, role});
}

/**
 * An L-shaped plate in the xy plane, extruded along z: across from x0 to x1 at y = 0, round a corner of radius rc and
 * down `drop`, `t` thick (a shoulder guard's layer: over the top, then down the outer side).
 */
export function lband(x0, x1, rc, drop, t, depth, {bevel = 0.007, seg = 10, role = 1} = {}) {
  const c = [];
  const n = [];
  c.push([x0, 0]);
  n.push([0, 1]);
  for (let k = 0; k <= seg; k++) {
    const a = (k / seg) * (Math.PI / 2);
    c.push([x1 + rc * Math.sin(a), -rc + rc * Math.cos(a)]);
    n.push([Math.sin(a), Math.cos(a)]);
  }
  c.push([x1 + rc, -rc - drop]);
  n.push([1, 0]);
  const outer = c.map(([x, y], i) => [x + (n[i][0] * t) / 2, y + (n[i][1] * t) / 2]);
  const inner = c.map(([x, y], i) => [x - (n[i][0] * t) / 2, y - (n[i][1] * t) / 2]).reverse();
  const pts = outer.concat(inner);
  let area = 0;
  for (let i = 0; i < pts.length; i++) {
    const [ax, ay] = pts[i];
    const [bx, by] = pts[(i + 1) % pts.length];
    area += ax * by - bx * ay;
  }
  return slab(area < 0 ? pts.reverse() : pts, depth, {bevel, role});
}

/**
 * Crease lines of a triangle soup: every edge whose two faces meet at `deg` or more, and every open edge, each with
 * the normals of the faces on either side (turned outward from the soup's centre), so a shader can tell a silhouette
 * from a crease facing the camera. Returns a Float32Array of [a(3) b(3) n1(3) n2(3)] per edge.
 */
export function creases(p, deg) {
  const n = p.length / 9;
  let cx = 0;
  let cy = 0;
  let cz = 0;
  for (let i = 0; i < p.length; i += 3) {
    cx += p[i];
    cy += p[i + 1];
    cz += p[i + 2];
  }
  const nv = p.length / 3;
  cx /= nv;
  cy /= nv;
  cz /= nv;
  const ids = new Map();
  const vid = (i) => {
    const k = (Math.round(p[i] * 1e4) + 131072) * 68719476736 + (Math.round(p[i + 1] * 1e4) + 131072) * 262144 + (Math.round(p[i + 2] * 1e4) + 131072);
    let id = ids.get(k);
    if (id === undefined) {
      id = ids.size;
      ids.set(k, id);
    }
    return id;
  };
  const tn = new Float32Array(n * 3);
  const edges = new Map();
  for (let t = 0; t < n; t++) {
    const o = t * 9;
    const ux = p[o + 3] - p[o];
    const uy = p[o + 4] - p[o + 1];
    const uz = p[o + 5] - p[o + 2];
    const vx = p[o + 6] - p[o];
    const vy = p[o + 7] - p[o + 1];
    const vz = p[o + 8] - p[o + 2];
    let nx = uy * vz - uz * vy;
    let ny = uz * vx - ux * vz;
    let nz = ux * vy - uy * vx;
    const l = Math.hypot(nx, ny, nz);
    if (l < 1e-12) continue;
    nx /= l;
    ny /= l;
    nz /= l;
    const mx = (p[o] + p[o + 3] + p[o + 6]) / 3 - cx;
    const my = (p[o + 1] + p[o + 4] + p[o + 7]) / 3 - cy;
    const mz = (p[o + 2] + p[o + 5] + p[o + 8]) / 3 - cz;
    if (nx * mx + ny * my + nz * mz < 0) {
      nx = -nx;
      ny = -ny;
      nz = -nz;
    }
    tn[t * 3] = nx;
    tn[t * 3 + 1] = ny;
    tn[t * 3 + 2] = nz;
    const v = [vid(o), vid(o + 3), vid(o + 6)];
    for (let k = 0; k < 3; k++) {
      const a = v[k];
      const b = v[(k + 1) % 3];
      if (a === b) continue;
      const key = Math.min(a, b) * 67108864 + Math.max(a, b);
      const e = edges.get(key);
      if (!e) edges.set(key, {o: o + k * 3, o2: o + ((k + 1) % 3) * 3, t1: t, t2: -1});
      else if (e.t2 < 0) e.t2 = t;
    }
  }
  const cos = Math.cos((deg * Math.PI) / 180);
  const out = [];
  for (const e of edges.values()) {
    const a = e.t1 * 3;
    const b = (e.t2 < 0 ? e.t1 : e.t2) * 3;
    if (e.t2 >= 0 && tn[a] * tn[b] + tn[a + 1] * tn[b + 1] + tn[a + 2] * tn[b + 2] > cos) continue;
    out.push(p[e.o], p[e.o + 1], p[e.o + 2], p[e.o2], p[e.o2 + 1], p[e.o2 + 2], tn[a], tn[a + 1], tn[a + 2], tn[b], tn[b + 1], tn[b + 2]);
  }
  return new Float32Array(out);
}

/** A helix of `turns` round +y from y0 to y1, radius r, as a polyline. */
export function helix(r, y0, y1, turns, steps = 160) {
  const out = [];
  for (let k = 0; k <= steps; k++) {
    const t = k / steps;
    const a = t * turns * TAU;
    out.push(new Vector3(Math.cos(a) * r, y0 + (y1 - y0) * t, Math.sin(a) * r));
  }
  return out;
}

// 3D simplex noise (Gustavson), seeded by a permutation drawn from r
export function simplex3(r) {
  const perm = new Uint8Array(512);
  const p = Array.from({length: 256}, (_, i) => i);
  for (let i = 255; i > 0; i--) {
    const j = Math.floor(r() * (i + 1));
    [p[i], p[j]] = [p[j], p[i]];
  }
  for (let i = 0; i < 512; i++) perm[i] = p[i & 255];
  const G = [1, 1, 0, -1, 1, 0, 1, -1, 0, -1, -1, 0, 1, 0, 1, -1, 0, 1, 1, 0, -1, -1, 0, -1, 0, 1, 1, 0, -1, 1, 0, 1, -1, 0, -1, -1];
  const F3 = 1 / 3;
  const G3 = 1 / 6;
  const corner = (x, y, z, gi) => {
    const t = 0.6 - x * x - y * y - z * z;
    if (t < 0) return 0;
    const g = (gi % 12) * 3;
    return t * t * t * t * (G[g] * x + G[g + 1] * y + G[g + 2] * z);
  };
  return (x, y, z) => {
    const s = (x + y + z) * F3;
    const i = Math.floor(x + s);
    const j = Math.floor(y + s);
    const k = Math.floor(z + s);
    const t = (i + j + k) * G3;
    const x0 = x - i + t;
    const y0 = y - j + t;
    const z0 = z - k + t;
    let i1, j1, k1, i2, j2, k2;
    if (x0 >= y0) {
      if (y0 >= z0) [i1, j1, k1, i2, j2, k2] = [1, 0, 0, 1, 1, 0];
      else if (x0 >= z0) [i1, j1, k1, i2, j2, k2] = [1, 0, 0, 1, 0, 1];
      else [i1, j1, k1, i2, j2, k2] = [0, 0, 1, 1, 0, 1];
    } else if (y0 < z0) [i1, j1, k1, i2, j2, k2] = [0, 0, 1, 0, 1, 1];
    else if (x0 < z0) [i1, j1, k1, i2, j2, k2] = [0, 1, 0, 0, 1, 1];
    else [i1, j1, k1, i2, j2, k2] = [0, 1, 0, 1, 1, 0];
    const ii = i & 255;
    const jj = j & 255;
    const kk = k & 255;
    return (
      32 *
      (corner(x0, y0, z0, perm[ii + perm[jj + perm[kk]]]) +
        corner(x0 - i1 + G3, y0 - j1 + G3, z0 - k1 + G3, perm[ii + i1 + perm[jj + j1 + perm[kk + k1]]]) +
        corner(x0 - i2 + 2 * G3, y0 - j2 + 2 * G3, z0 - k2 + 2 * G3, perm[ii + i2 + perm[jj + j2 + perm[kk + k2]]]) +
        corner(x0 - 1 + 3 * G3, y0 - 1 + 3 * G3, z0 - 1 + 3 * G3, perm[ii + 1 + perm[jj + 1 + perm[kk + 1]]]))
    );
  };
}
