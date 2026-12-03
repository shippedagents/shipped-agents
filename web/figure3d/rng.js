// A 128-bit seed (32 hex digits, or four 32-bit words) opens one xoshiro128** stream per named aspect, so a draw added
// to one aspect never shifts the values of another.

const fmix = (h) => {
  h ^= h >>> 16;
  h = Math.imul(h, 0x85ebca6b);
  h ^= h >>> 13;
  h = Math.imul(h, 0xc2b2ae35);
  h ^= h >>> 16;
  return h >>> 0;
};

const hashLabel = (s) => {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 0x01000193);
  return fmix(h >>> 0);
};

export function parseSeed(seed) {
  if (Array.isArray(seed) || ArrayBuffer.isView(seed)) {
    if (seed.length !== 4) throw new Error('seed: four 32-bit words');
    return Array.from(seed, (x) => x >>> 0);
  }
  const hex = String(seed).toLowerCase().replace(/^0x/, '').replace(/-/g, '');
  if (!/^[0-9a-f]{32}$/.test(hex)) throw new Error('seed: 32 hex digits');
  return [0, 8, 16, 24].map((i) => parseInt(hex.slice(i, i + 8), 16) >>> 0);
}

const rotl = (x, k) => (x << k) | (x >>> (32 - k));

function xoshiro(s0, s1, s2, s3) {
  if (!(s0 | s1 | s2 | s3)) s0 = 0x9e3779b9;
  const next = () => {
    const out = Math.imul(rotl(Math.imul(s1, 5), 7), 9) >>> 0;
    const t = s1 << 9;
    s2 ^= s0;
    s3 ^= s1;
    s1 ^= s2;
    s0 ^= s3;
    s2 ^= t;
    s3 = rotl(s3, 11);
    return out / 4294967296;
  };
  for (let i = 0; i < 16; i++) next();
  return next;
}

/** streams(seed)(label) -> a () => [0, 1) generator. seed null: every draw is 0.5 (the design's centre). */
export function streams(seed) {
  if (seed == null) return () => () => 0.5;
  const w = parseSeed(seed);
  return (label) => {
    const k = hashLabel(label);
    // every word of the seed reaches every word of the state
    const a = fmix(w[0] ^ k);
    const b = fmix(w[1] ^ fmix(k + 0x9e3779b9) ^ a);
    const c = fmix(w[2] ^ fmix(k + 0x3c6ef372) ^ b);
    const d = fmix(w[3] ^ fmix(k + 0xdaa66d2b) ^ c);
    return xoshiro(fmix(a ^ d), b, c, d);
  };
}

// draws: centred (triangular) ranges keep most robots near the design and still reach its edges
export const tri = (r, a, b) => a + ((b - a) * (r() + r())) / 2;
export const range = (r, a, b) => a + (b - a) * r();
// a variant index; the centre draw (0.5) gives variant 0, the reference's own
export const variant = (r, n) => Math.floor(((r() + 0.5) % 1) * n) % n;
