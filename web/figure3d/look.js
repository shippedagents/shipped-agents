// The look: black hulls that write depth and hide whatever is behind them, and light drawn over them in warm white
// (#EDEBE6) as lines and points that test depth without writing it. Gold (#DABA91) is the core's alone.
//
// Light is blended with MAX, not added: where two lines cross the brighter one wins, so no overlap can pass the brand's
// white or turn the gold toward white, and the colours handed to the GPU are the colours shown (linear output, no tone
// mapping). Every material takes uShow, the part's arrival 0..1: the hull dissolves in through an ordered dither and
// the light fades with it.
import {
  CustomBlending,
  DoubleSide,
  InstancedBufferAttribute,
  InstancedBufferGeometry,
  Float32BufferAttribute,
  BufferGeometry,
  MaxEquation,
  Mesh,
  OneFactor,
  Points,
  ShaderMaterial,
  Vector2,
  Vector3,
} from 'three';

const display = (h) => new Vector3(((h >> 16) & 255) / 255, ((h >> 8) & 255) / 255, (h & 255) / 255);
export const GROUND = display(0x050506);
export const PAPER = display(0xedebe6);
export const GOLD = display(0xdaba91);

export const LOOK = {
  // css px and levels (1 is the colour itself)
  edgeWidth: 1.15,
  edgeLevel: 0.9,
  accentWidth: 1.6,
  netWidth: 0.7,
  netLevel: 0.48,
  // the big plates' finer network
  fineWidth: 0.55,
  fineLevel: 0.36,
  nodeSize: 2.1,
  nodeLevel: 0.85,
  dustSize: 1.25,
  dustLevel: 0.5,
  hullLift: 6 / 255,
  rim: 0.32,
  // a point or line this far toward the camera wins against the surface it lies on (world units)
  bias: 0.0045,
};

const max = {transparent: true, depthWrite: false, depthTest: true, blending: CustomBlending, blendEquation: MaxEquation, blendSrc: OneFactor, blendDst: OneFactor};

/** Uniforms every material of one robot shares. */
export function sharedUniforms() {
  return {
    uViewport: {value: new Vector2(800, 900)},
    uPx: {value: 1},
    uLight: {value: 1},
    uBias: {value: LOOK.bias},
    uMask: {value: 0},
    // the camera's distance to the robot: lines nearer than this draw heavier, farther ones finer
    uRefDepth: {value: 5},
    // drawing the reflection under the floor: its strength (0 for the robot itself)
    uReflect: {value: 0},
    // drawing the ghost layer: silhouette creases only
    uGhost: {value: 0},
  };
}

const BIAS = /* glsl */ `
vec4 biased(vec3 p) {
  vec4 mv = modelViewMatrix * vec4(p, 1.0);
  mv.xyz *= 1.0 - uBias / max(length(mv.xyz), 1e-3);
  return mv;
}`;

// the reflection fades with depth under the floor, gone a third of a unit down
const REFLECT = /* glsl */ `
uniform float uReflect;
varying float vWorldY;
float reflectFade() {
  return uReflect > 0.0 ? uReflect * exp(min(vWorldY, 0.0) * 7.0) : 1.0;
}`;

const HULL_VERT = /* glsl */ `
attribute float aRim;
varying vec3 vView;
varying float vRim;
varying float vWorldY;
void main() {
  vWorldY = (modelMatrix * vec4(position, 1.0)).y;
  vec4 mv = modelViewMatrix * vec4(position, 1.0);
  vView = mv.xyz;
  vRim = aRim;
  gl_Position = projectionMatrix * mv;
}`;

const HULL_FRAG = /* glsl */ `
uniform vec3 uGround;
uniform vec3 uPaper;
uniform float uShow;
uniform float uSolid;
uniform float uRimLevel;
uniform float uLift;
uniform float uRim;
uniform float uLight;
uniform float uMask;
varying vec3 vView;
varying float vRim;
${REFLECT}
float bayer(vec2 p) {
  vec2 q = mod(floor(p), 4.0);
  float b = mod(q.x + 2.0 * q.y, 4.0);
  float m[16];
  m[0] = 0.0; m[1] = 8.0; m[2] = 2.0; m[3] = 10.0; m[4] = 12.0; m[5] = 4.0; m[6] = 14.0; m[7] = 6.0;
  m[8] = 3.0; m[9] = 11.0; m[10] = 1.0; m[11] = 9.0; m[12] = 15.0; m[13] = 7.0; m[14] = 13.0; m[15] = 5.0;
  return (m[int(q.y * 4.0 + q.x)] + 0.5) / 16.0;
}
void main() {
  if (uSolid < 1.0 && bayer(gl_FragCoord.xy) > uSolid) discard;
  if (uMask > 0.5) { gl_FragColor = vec4(1.0); return; }
  // the facet's normal from screen derivatives: always the side that faces the camera
  vec3 n = normalize(cross(dFdx(vView), dFdy(vView)));
  vec3 v = normalize(-vView);
  float facing = abs(dot(n, v));
  float key = max(dot(n, normalize(vec3(-0.35, 0.75, 0.55))), 0.0);
  vec3 c = uGround + vec3(uLift * key * key);
  // curved pieces draw their own silhouette: a thin warm line where the surface turns away
  float rim = vRim * uRim * smoothstep(0.3, 0.04, facing);
  c = max(c, uPaper * rim * uRimLevel * reflectFade());
  gl_FragColor = vec4(c * uLight, 1.0);
}`;

/** The hull: `solid` its opacity (an ordered dither below 1), `rim` its silhouette light; both follow `show` unless set. */
export function hullMaterial(shared, show, solid = show, rim = show) {
  return new ShaderMaterial({
    vertexShader: HULL_VERT,
    fragmentShader: HULL_FRAG,
    side: DoubleSide,
    uniforms: {...shared, uShow: show, uSolid: solid, uRimLevel: rim, uGround: {value: GROUND}, uPaper: {value: PAPER}, uLift: {value: LOOK.hullLift}, uRim: {value: LOOK.rim}},
  });
}

const LINE_VERT = /* glsl */ `
uniform vec2 uViewport;
uniform float uPx;
uniform float uBias;
uniform float uShow;
uniform float uReveal;
uniform float uRefDepth;
uniform float uGhost;
attribute vec3 aA;
attribute vec3 aB;
attribute vec3 aLine;
attribute vec3 aN1;
attribute vec3 aN2;
varying float vAcross;
varying float vHalf;
varying float vLevel;
varying float vHalo;
varying float vAlong;
varying float vSeed;
varying float vGrain;
varying float vWorldY;
${BIAS}
void main() {
  vWorldY = (modelMatrix * vec4(mix(aA, aB, position.x), 1.0)).y;
  vec4 va = biased(aA);
  vec4 vb = biased(aB);
  // a crease knows its two faces: where one faces the camera and the other turns away it is the silhouette, drawn
  // heavy; a crease with both faces toward the camera is drawn fine; with both turned away it fades
  vec3 mid = 0.5 * (va.xyz + vb.xyz);
  vec3 toEye = normalize(-mid);
  float has = step(0.25, dot(aN1, aN1));
  vec3 m1 = normalize(normalMatrix * (has > 0.5 ? aN1 : vec3(0.0, 0.0, 1.0)));
  vec3 m2 = normalize(normalMatrix * (has > 0.5 ? aN2 : vec3(0.0, 0.0, 1.0)));
  float f1 = dot(m1, toEye);
  float f2 = dot(m2, toEye);
  float sil = has * smoothstep(0.16, -0.02, min(f1, f2)) * smoothstep(-0.14, 0.04, max(f1, f2));
  float away = has * smoothstep(0.0, -0.18, max(f1, f2));
  float near = clamp(uRefDepth / max(-mid.z, 0.1), 0.75, 1.3);
  // css px per unit at this depth: small on screen, the fine network fades and the creases thin, so a small robot
  // stays a drawing of light instead of a white blur
  float ppu = projectionMatrix[1][1] * uViewport.y * 0.5 / max(-mid.z, 0.1) / max(uPx, 0.5);
  float big = smoothstep(150.0, 380.0, ppu);
  float wmul = mix(has > 0.5 ? 0.8 : 1.0, 1.7, sil) * near * mix(0.72, 1.0, big);
  vec4 ca = projectionMatrix * va;
  vec4 cb = projectionMatrix * vb;
  vec2 sa = ca.xy / ca.w * uViewport * 0.5;
  vec2 sb = cb.xy / cb.w * uViewport * 0.5;
  vec2 d = sb - sa;
  float len = length(d);
  vec2 dir = len > 1e-4 ? d / len : vec2(1.0, 0.0);
  vec2 nrm = vec2(-dir.y, dir.x);
  float w = aLine.y * wmul * uPx;
  float wd = max(w, 1.0);
  // the glow is the stage's now; a line's own halo only where no stage draws one
  vHalo = 0.0;
  float hw = wd * 0.5 + 0.75 + vHalo * 3.0 * max(uPx, 1.0);
  vec4 c = mix(ca, cb, position.x);
  vec2 off = nrm * position.y * hw + dir * (position.x * 2.0 - 1.0) * wd * 0.5;
  c.xy += off / uViewport * 2.0 * c.w;
  gl_Position = c;
  vAcross = position.y * hw;
  vHalf = wd * 0.5;
  // aLine.z: where the line starts to show as uReveal rises (the core lights from its centre out)
  float rev = smoothstep(aLine.z, aLine.z + 0.18, uReveal * 1.18);
  float fineFade = (has < 0.5 && aLine.y < 1.0) ? mix(0.12, 1.0, big) : 1.0;
  vLevel = aLine.x * uShow * min(1.0, w) * rev * mix(has > 0.5 ? 0.8 : 1.0, 1.0, sil) * (1.0 - away) * fineFade;
  // the ghost layer: a part not yet arrived is drawn by its silhouette alone
  if (uGhost > 0.5) vLevel *= has * sil;
  // the light varies along a line the way the film's lines are made of points; measured on the part, so it never
  // crawls as the robot turns
  vAlong = position.x * length(aB - aA);
  vSeed = fract(sin(dot(aA, vec3(12.9898, 78.233, 37.719))) * 43758.5453);
  vGrain = aLine.y < 1.0 ? 0.42 : 0.22;
}`;

const LINE_FRAG = /* glsl */ `
uniform vec3 uColor;
uniform float uLight;
uniform float uMask;
uniform float uPx;
varying float vAcross;
varying float vHalf;
varying float vLevel;
varying float vHalo;
varying float vAlong;
varying float vSeed;
varying float vGrain;
${REFLECT}
void main() {
  if (uMask > 0.5) discard;
  float d = abs(vAcross);
  float o = max(d - vHalf, 0.0) / max(uPx, 1.0);
  float a = vLevel * max(clamp(vHalf + 0.5 - d, 0.0, 1.0), vHalo * 0.16 * exp(-o * o / 2.5));
  float g = (0.5 + 0.5 * sin(vAlong * 140.0 + vSeed * 31.0)) * (0.5 + 0.5 * sin(vAlong * 53.0 + vSeed * 17.0));
  a *= (1.0 - vGrain * g) * reflectFade();
  if (a <= 0.002) discard;
  gl_FragColor = vec4(uColor * a * uLight, 1.0);
}`;

/**
 * Line segments as screen-space quads. segs: Float32Array of 15 numbers a segment: a(3) b(3) level width reveal n1(3)
 * n2(3), the normals of the faces either side for creases (zeros for lines without faces).
 */
export function lineMesh(segs, shared, show, color = PAPER, reveal = {value: 1}) {
  const n = segs.length / 15;
  const g = new InstancedBufferGeometry();
  g.setAttribute('position', new Float32BufferAttribute([0, -1, 0, 1, -1, 0, 1, 1, 0, 0, 1, 0], 3));
  g.setIndex([0, 1, 2, 0, 2, 3]);
  const cols = {aA: [0, 3], aB: [3, 3], aLine: [6, 3], aN1: [9, 3], aN2: [12, 3]};
  for (const [name, [o, k]] of Object.entries(cols)) {
    const arr = new Float32Array(n * k);
    for (let i = 0; i < n; i++) for (let j = 0; j < k; j++) arr[i * k + j] = segs[i * 15 + o + j];
    g.setAttribute(name, new InstancedBufferAttribute(arr, k));
  }
  g.instanceCount = n;
  const m = new ShaderMaterial({
    vertexShader: LINE_VERT,
    fragmentShader: LINE_FRAG,
    uniforms: {...shared, uShow: show, uColor: {value: color}, uReveal: reveal},
    ...max,
  });
  const mesh = new Mesh(g, m);
  mesh.frustumCulled = false;
  mesh.renderOrder = 2;
  return mesh;
}

const POINT_VERT = /* glsl */ `
uniform float uPx;
uniform vec2 uViewport;
uniform float uBias;
uniform float uShow;
attribute vec2 aPoint;
varying float vLevel;
varying float vWorldY;
${BIAS}
void main() {
  vWorldY = (modelMatrix * vec4(position, 1.0)).y;
  vec4 mv = biased(position);
  gl_Position = projectionMatrix * mv;
  float ppu = projectionMatrix[1][1] * uViewport.y * 0.5 / max(-mv.z, 0.1) / max(uPx, 0.5);
  float fade = aPoint.y > 8.0 ? 1.0 : mix(0.18, 1.0, smoothstep(150.0, 380.0, ppu));
  float s = aPoint.y * uPx;
  gl_PointSize = max(s, 1.4) + 1.0;
  vLevel = aPoint.x * uShow * min(1.0, s / 1.4) * fade;
}`;

const POINT_FRAG = /* glsl */ `
uniform vec3 uColor;
uniform float uLight;
uniform float uMask;
varying float vLevel;
${REFLECT}
void main() {
  if (uMask > 0.5) discard;
  float r = length(gl_PointCoord * 2.0 - 1.0);
  float a = vLevel * pow(clamp(1.0 - r, 0.0, 1.0), 1.3) * reflectFade();
  if (a <= 0.002) discard;
  gl_FragColor = vec4(uColor * a * uLight, 1.0);
}`;

/** Points: Float32Array of [x y z level size] per point. */
export function pointMesh(pts, shared, show, color = PAPER) {
  const n = pts.length / 5;
  const p = new Float32Array(n * 3);
  const q = new Float32Array(n * 2);
  for (let i = 0; i < n; i++) {
    p.set(pts.subarray(i * 5, i * 5 + 3), i * 3);
    q.set(pts.subarray(i * 5 + 3, i * 5 + 5), i * 2);
  }
  const g = new BufferGeometry();
  g.setAttribute('position', new Float32BufferAttribute(p, 3));
  g.setAttribute('aPoint', new Float32BufferAttribute(q, 2));
  const m = new ShaderMaterial({vertexShader: POINT_VERT, fragmentShader: POINT_FRAG, uniforms: {...shared, uShow: show, uColor: {value: color}}, ...max});
  const mesh = new Points(g, m);
  mesh.frustumCulled = false;
  mesh.renderOrder = 3;
  return mesh;
}

const GLOW_VERT = /* glsl */ `
varying vec2 vUv;
varying float vWorldY;
void main() {
  vUv = uv * 2.0 - 1.0;
  vWorldY = (modelMatrix * vec4(position, 1.0)).y;
  gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
}`;

// the core's glow, held inside its octagon: a gold field brightest at the centre, darker either side of each ring so
// the rings (drawn over it at full gold) stand clear, and a small star
const CORE_FRAG = /* glsl */ `
uniform vec3 uGold;
uniform float uPaid;
uniform float uShow;
uniform float uLight;
uniform float uMask;
uniform vec2 uHalf;
uniform float uCut;
uniform float uRings[6];
uniform float uRingCount;
varying vec2 vUv;
${REFLECT}
void main() {
  if (uMask > 0.5) discard;
  vec2 q = abs(vUv);
  vec2 a = q * uHalf;
  // the octagonal distance: 0 at the centre, 1 on the window's edge, k on the ring scaled by k
  float on = max(max(a.x / uHalf.x, a.y / uHalf.y), (a.x + a.y) / (uHalf.x + uHalf.y - uCut));
  float inside = step(on, 1.0);
  vec2 m = vUv * uHalf / min(uHalf.x, uHalf.y);
  float r = length(m);
  float edge = smoothstep(1.0, 0.9, on);
  float dark = 0.0;
  for (int k = 0; k < 6; k++) {
    if (float(k) >= uRingCount) break;
    dark = max(dark, 1.0 - smoothstep(0.012, 0.05, abs(on - uRings[k])));
  }
  float glow = (0.52 + 0.22 * exp(-r * r * 1.4)) * edge * (1.0 - 0.5 * dark);
  float star = exp(-r * r * 30.0) + 0.35 * exp(-abs(m.x) * 34.0) * exp(-abs(m.y) * 2.6) + 0.35 * exp(-abs(m.y) * 34.0) * exp(-abs(m.x) * 2.6);
  float a2 = min(1.0, glow * smoothstep(0.15, 1.0, uPaid) + star * smoothstep(0.35, 1.0, uPaid)) * inside * uShow * reflectFade();
  if (a2 <= 0.002) discard;
  gl_FragColor = vec4(uGold * a2 * uLight, 1.0);
}`;

export function coreGlowMaterial(shared, show, paid, half, cut, rings = []) {
  const ringList = rings.slice(0, 6).concat(new Array(Math.max(0, 6 - rings.length)).fill(2));
  return new ShaderMaterial({
    vertexShader: GLOW_VERT,
    fragmentShader: CORE_FRAG,
    uniforms: {...shared, uShow: show, uPaid: paid, uGold: {value: GOLD}, uHalf: {value: half}, uCut: {value: cut}, uRings: {value: ringList}, uRingCount: {value: Math.min(6, rings.length)}},
    ...max,
  });
}

// the lamp on the temple: a small warm white point with a faint halo, facing the camera
const LAMP_FRAG = /* glsl */ `
uniform vec3 uPaper;
uniform float uShow;
uniform float uLight;
uniform float uMask;
varying vec2 vUv;
${REFLECT}
void main() {
  if (uMask > 0.5) discard;
  float r = length(vUv);
  float a = reflectFade() * (0.95 * exp(-r * r * 60.0) + 0.16 * exp(-r * r * 5.0)) * uShow;
  if (a <= 0.002) discard;
  gl_FragColor = vec4(uPaper * min(a, 1.0) * uLight, 1.0);
}`;

export function lampMaterial(shared, show) {
  return new ShaderMaterial({vertexShader: GLOW_VERT, fragmentShader: LAMP_FRAG, uniforms: {...shared, uShow: show, uPaper: {value: PAPER}}, ...max});
}

// the floor: a faint warm glow under the feet, fading out before it reaches anything else
const FLOOR_FRAG = /* glsl */ `
uniform vec3 uPaper;
uniform float uLight;
uniform float uLevel;
uniform float uMask;
varying vec2 vUv;
void main() {
  if (uMask > 0.5) discard;
  float r = length(vUv);
  float a = uLevel * (exp(-r * r * 5.0) * 0.75 + exp(-r * r * 40.0) * 0.25);
  if (a <= 0.002) discard;
  gl_FragColor = vec4(uPaper * a * uLight, 1.0);
}`;

export function floorMaterial(shared, level = 0.06) {
  return new ShaderMaterial({vertexShader: GLOW_VERT, fragmentShader: FLOOR_FRAG, uniforms: {...shared, uPaper: {value: PAPER}, uLevel: {value: level}}, ...max});
}
