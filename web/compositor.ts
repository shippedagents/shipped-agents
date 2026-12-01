// Draws one agent on a 2D canvas from its layout and the figure's state, black ground, the parts as layered images.
// A part that the order brings forms from light: points lift off the side of the page the answer came from, gather
// into the part's outline over about 600 ms, and the part seats along its own axis with a hard stop. A part the order
// takes back fades. With reduced motion, parts fade in and out only. Nothing moves when nothing changes.
//
// Under the app's policy: it draws with canvas calls only, loads nothing itself, writes no HTML and injects no style.

import { at, chestWindow, nearBand, outline, widest, type Item, type Layout, type Piece } from "../src/figure/layout.ts";
import type { PartStatus } from "./figure.ts";

/** What the drawing shows of each piece, each fitting in skill order, and the core. */
export interface Look {
  pieces: Record<Exclude<Piece, "fitting">, PartStatus>;
  fittings: PartStatus[];
  core: PartStatus;
  /**
   * The words that ordered the parts, inscribed small along them where the drawing is large enough to read them: the
   * brief's first words on the collar, the first two skills on the arms, the deadline or the month on a leg.
   */
  words?: { collar?: string; arms?: string[]; leg?: string };
}

/** Where an answer's light comes from, in CSS pixels relative to the canvas's top left; null for no light. */
export type Source = (piece: Piece | "core") => { x: number; y: number } | null;

/** The 2D context calls the drawing makes: a canvas's, or a recorder's in the tests. */
export interface Context2D {
  save(): void;
  restore(): void;
  translate(x: number, y: number): void;
  rotate(angle: number): void;
  scale(x: number, y: number): void;
  drawImage(image: never, x: number, y: number, w: number, h: number): void;
  fillRect(x: number, y: number, w: number, h: number): void;
  beginPath(): void;
  moveTo(x: number, y: number): void;
  lineTo(x: number, y: number): void;
  arc(x: number, y: number, r: number, start: number, end: number): void;
  stroke(): void;
  fill(): void;
  fillText(text: string, x: number, y: number): void;
  measureText(text: string): { width: number };
  globalAlpha: number;
  globalCompositeOperation: string;
  fillStyle: unknown;
  strokeStyle: unknown;
  lineWidth: number;
  font: string;
  textBaseline: string;
}

export interface Canvas {
  width: number;
  height: number;
  getContext(kind: "2d"): Context2D | null;
}

const WHITE = "#edebe6";
const GROUND = "#050506";
const HOLLOW = 0.3;
const FORM = 600;
const SEAT = 170;
const FADE = 220;
const QUIET = 150;
/** Inscriptions write themselves out over this long once their part has seated. */
const WRITE = 420;
/** The smallest inscription drawn, in CSS pixels; on an agent drawn much smaller the words are left off. */
const LEGIBLE = 9;

interface Mote {
  sx: number;
  sy: number;
  cx: number;
  cy: number;
  ex: number;
  ey: number;
  delay: number;
  span: number;
}

interface Track {
  /** The status drawn now, and when it last changed. */
  status: PartStatus;
  since: number;
  from: number;
  /** Light still gathering into it, and the way it seats, in device pixels. */
  motes: Mote[];
  seat: [number, number];
  forming: boolean;
}

const ease = (t: number) => 1 - (1 - Math.min(1, Math.max(0, t))) ** 3;
/** Along a path: off slowly, quick in the middle, slow into the part. */
const glide = (t: number) => {
  const x = Math.min(1, Math.max(0, t));
  return x < 0.5 ? 2 * x * x : 1 - (-2 * x + 2) ** 2 / 2;
};
/** Out to the stop with a hair past it: 2% of the travel at most. */
const settle = (t: number) => {
  const x = Math.min(1, Math.max(0, t)) - 1;
  return 1 + 1.7 * x ** 3 + 0.7 * x ** 2;
};
const alphaOf = (s: PartStatus) => (s === "solid" ? 1 : s === "absent" ? 0 : HOLLOW);

export function createCompositor<I>(canvas: Canvas, { reducedMotion = false, schedule, cancel }: { reducedMotion?: boolean; schedule: (frame: (now: number) => void) => number; cancel: (id: number) => void }) {
  const ctx = canvas.getContext("2d");
  let layout: Layout | null = null;
  let images = new Map<string, I>();
  let look: Look | null = null;
  let source: Source = () => null;
  let tracks = new Map<Item | "core", Track>();
  let raf = 0;
  let dpr = 1;

  const view = () => {
    const b = layout!.bounds;
    const w = canvas.width;
    const h = canvas.height;
    const scale = Math.min((h * 0.9) / (b.y1 - b.y0), (w * 0.86) / (b.x1 - b.x0));
    return { x: w / 2 - ((b.x0 + b.x1) / 2) * scale, y: h / 2 - ((b.y0 + b.y1) / 2) * scale, scale };
  };

  /** Each item's status: a fitting shows only on a piece that shows, so nothing floats. */
  const statusOf = (it: Item | "core"): PartStatus => {
    if (!look || !layout) return "absent";
    if (it === "core") return look.pieces.torso === "absent" ? "absent" : look.core;
    if (it.piece !== "fitting") return look.pieces[it.piece];
    const s = look.fittings[layout.fittings.indexOf(it)] ?? "absent";
    const host = it.host ? statusOf(it.host) : "absent";
    return host === "absent" ? "absent" : s;
  };

  /** Points spread over the item's silhouette, each with a start at the source and a bend on its way. */
  const motesFor = (it: Item, from: { x: number; y: number }): Mote[] => {
    const v = view();
    const bands = outline(it);
    const area = (it.w * it.h * v.scale * v.scale) / (dpr * dpr);
    const n = Math.round(Math.min(220, Math.max(60, area / 60)));
    const out: Mote[] = [];
    for (let i = 0; i < n; i++) {
      const b = bands[Math.floor(Math.random() * bands.length)];
      const ux = b ? b[1] + Math.random() * (b[2] - b[1]) : it.x + Math.random() * it.w;
      const uy = b ? b[0] : it.y + Math.random() * it.h;
      const ex = v.x + ux * v.scale;
      const ey = v.y + uy * v.scale;
      const sx = from.x * dpr + (Math.random() - 0.5) * 24 * dpr;
      const sy = from.y * dpr + (Math.random() - 0.5) * 24 * dpr;
      // The bend lifts the path off the page before it gathers in.
      const cx = (sx + ex) / 2 + (Math.random() - 0.5) * 60 * dpr;
      const cy = Math.min(sy, ey) - (30 + Math.random() * 60) * dpr;
      const delay = Math.random() * 120;
      out.push({ sx, sy, cx, cy, ex, ey, delay, span: FORM - SEAT - delay - Math.random() * 60 });
    }
    return out;
  };

  /** Where a piece seats from: a few pixels off its socket, along the axis it goes in by. */
  const seatOf = (it: Item): [number, number] => {
    const d = 7 * dpr;
    if (it.piece === "head" || it.piece === "torso" || it.piece === "shoulders") return [0, -d];
    if (it.piece === "hips" || it.piece === "legs") return [0, d];
    const out = Math.sign(it.pivot[0] - layout!.axis) || -1;
    return [out * d, 0];
  };

  const sync = (now: number) => {
    if (!layout) return;
    const next = new Map<Item | "core", Track>();
    for (const it of [...layout.items, "core" as const]) {
      const want = statusOf(it);
      const was = tracks.get(it);
      if (was && was.status === want) {
        next.set(it, was);
        continue;
      }
      const prior = was ? alphaNow(was, now) : 0;
      const arriving = (!was || was.status === "absent") && want !== "absent";
      const from = arriving && !reducedMotion && it !== "core" ? source(it.piece) : null;
      next.set(it, { status: want, since: now, from: prior, motes: from ? motesFor(it as Item, from) : [], seat: from ? seatOf(it as Item) : [0, 0], forming: Boolean(from) });
    }
    tracks = next;
  };

  /** The item's opacity at `now`: it comes in once its light has gathered, or fades between two states. */
  function alphaNow(t: Track, now: number) {
    const target = alphaOf(t.status);
    const age = now - t.since;
    if (t.forming) return target * ease((age - (FORM - SEAT - 130)) / (SEAT + 130));
    return t.from + (target - t.from) * ease(age / (reducedMotion ? QUIET : FADE));
  }

  const busy = (t: Track, now: number) => now - t.since < (t.forming ? FORM + 40 : reducedMotion ? QUIET : FADE);

  function drawItem(c: Context2D, it: Item, alpha: number, offset: [number, number], struck: boolean) {
    const img = images.get(it.file);
    if (!img || alpha <= 0.001) return;
    const v = view();
    const U = (n: number) => n * v.scale;
    c.save();
    c.translate(offset[0], offset[1]);
    c.globalAlpha = alpha;
    if (it.angle) {
      const px = v.x + U(it.pivot[0]);
      const py = v.y + U(it.pivot[1]);
      c.translate(px, py);
      c.rotate(it.angle);
      c.translate(-px, -py);
    }
    c.translate(v.x + U(it.x), v.y + U(it.y));
    if (it.mirror) {
      c.translate(U(it.w), 0);
      c.scale(-1, 1);
    }
    c.drawImage(img as never, 0, 0, U(it.w), U(it.h));
    if (struck) {
      c.globalAlpha = Math.min(1, alpha * 2.6);
      c.strokeStyle = WHITE;
      c.lineWidth = Math.max(1, 1.25 * dpr);
      c.beginPath();
      c.moveTo(U(it.w) * 0.08, U(it.h) * 0.92);
      c.lineTo(U(it.w) * 0.92, U(it.h) * 0.08);
      c.stroke();
    }
    c.restore();
  }

  /**
   * Writes `text` small along a part, in mono capitals on a dark plate: across the collar, or down a limb's axis. It
   * writes itself out as the part seats, and is left off where it would be too small to read.
   */
  function inscribe(c: Context2D, it: Item, text: string, where: "collar" | "limb", t: Track, now: number): boolean {
    const alpha = t.status === "solid" ? alphaNow(t, now) : 0;
    if (alpha <= 0.01) return busy(t, now);
    const v = view();
    // Words at least LEGIBLE pixels tall, on an agent drawn large enough to carry them: a phone's or a task page's is not.
    if (0.085 * v.scale < 0.7 * LEGIBLE * dpr) return false;
    const size = Math.min(1.3 * LEGIBLE * dpr, Math.max(LEGIBLE * dpr, 0.085 * v.scale));
    if (where === "limb" && widest(it.part) * it.s * v.scale < 1.3 * size) return false;
    const start = t.forming ? FORM - SEAT : 0;
    const shown = reducedMotion ? 1 : Math.min(1, Math.max(0, (now - t.since - start) / WRITE));
    const px = (p: [number, number]): [number, number] => [v.x + p[0] * v.scale, v.y + p[1] * v.scale];
    let origin: [number, number];
    let angle: number;
    let room: number;
    let rows = 1;
    if (where === "collar") {
      // Across the collar plate: the widest band just under the neck, in up to two lines.
      const neck = at(it, "neck")[1];
      const bands = outline(it).filter(([y]) => y > neck + 0.04 && y < neck + 0.32);
      const band = bands.reduce<[number, number, number] | null>((w, b) => (!w || b[2] - b[1] > w[2] - w[1] ? b : w), null) ?? nearBand(outline(it), neck + 0.13);
      origin = px([layout!.axis, (band ? band[0] : neck + 0.13) + 0.02]);
      angle = 0;
      room = band ? (band[2] - band[1]) * 0.78 * v.scale : 0;
      // Two lines while they stay clear of the chest window round the core, else one.
      rows = origin[1] + size * 1.37 < px([0, chestWindow(it).y0])[1] ? 2 : 1;
    } else {
      const a = px(at(it, "top"));
      const b = px(at(it, "end"));
      const len = Math.hypot(b[0] - a[0], b[1] - a[1]);
      angle = Math.atan2(b[1] - a[1], b[0] - a[0]);
      origin = [a[0] + (b[0] - a[0]) * 0.5, a[1] + (b[1] - a[1]) * 0.5];
      room = len * 0.56;
    }
    c.save();
    c.font = `500 ${size.toFixed(1)}px "Geist Mono", ui-monospace, monospace`;
    const lines = fit(c, text.toUpperCase(), room, rows);
    if (!lines.length) {
      c.restore();
      return false;
    }
    const total = lines.reduce((n, l) => n + l.length, 0);
    let left = Math.ceil(total * shown);
    const wide = Math.max(...lines.map((l) => c.measureText(l).width));
    const lead = size * 1.3;
    const h0 = -((lines.length - 1) * lead) / 2;
    c.translate(origin[0], origin[1]);
    c.rotate(angle);
    c.globalAlpha = 0.82 * alpha;
    c.fillStyle = GROUND;
    c.fillRect(-wide / 2 - size * 0.45, h0 - size * 0.72, wide + size * 0.9, (lines.length - 1) * lead + size * 1.44);
    c.globalAlpha = 0.92 * alpha;
    c.fillStyle = WHITE;
    c.textBaseline = "middle";
    lines.forEach((line, i) => {
      const w = c.measureText(line).width;
      c.fillText(line.slice(0, Math.max(0, left)), -w / 2, h0 + i * lead);
      left -= line.length;
    });
    c.restore();
    return busyWriting(t, now);
  }

  /** Words in up to `rows` lines of at most `room` pixels, the last cut with an ellipsis; none when one word will not fit. */
  function fit(c: Context2D, text: string, room: number, rows: number): string[] {
    const out: string[] = [];
    const words = text.split(/\s+/).filter(Boolean);
    while (words.length && out.length < rows) {
      let line = words.shift()!;
      while (words.length && c.measureText(`${line} ${words[0]}`).width <= room) line += ` ${words.shift()}`;
      out.push(line);
    }
    let last = out.pop();
    if (last === undefined) return [];
    if (words.length) last = `${last}…`;
    while (last.length > 2 && c.measureText(last).width > room) last = `${last.slice(0, -2).trimEnd()}…`;
    if (c.measureText(last).width > room) return out;
    return [...out, last];
  }

  const busyWriting = (t: Track, now: number) => !reducedMotion && now - t.since < (t.forming ? FORM - SEAT : 0) + WRITE;

  const frame = (now = performance.now()) => {
    raf = 0;
    if (!ctx) return;
    ctx.globalCompositeOperation = "source-over";
    ctx.globalAlpha = 1;
    ctx.fillStyle = GROUND;
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    if (!layout) return;
    let moving = false;
    for (const it of layout.items) {
      const t = tracks.get(it);
      if (!t) continue;
      if (busy(t, now)) moving = true;
      const a = alphaNow(t, now);
      const k = t.forming ? settle((now - t.since - (FORM - SEAT)) / SEAT) : 1;
      drawItem(ctx, it, a, [t.seat[0] * (1 - k), t.seat[1] * (1 - k)], t.status === "struck");
    }
    if (look?.words) {
      const words = look.words;
      const torso = tracks.get(layout.torso);
      if (words.collar && torso && inscribe(ctx, layout.torso, words.collar, "collar", torso, now)) moving = true;
      const arms = [layout.arms[1], layout.arms[-1]];
      (words.arms ?? []).slice(0, 2).forEach((w, i) => {
        const arm = arms[i];
        const t = arm && tracks.get(arm);
        if (arm && t && w && inscribe(ctx, arm, w, "limb", t, now)) moving = true;
      });
      const leg = layout.legs?.[1];
      const lt = leg && tracks.get(leg);
      if (words.leg && leg && lt && inscribe(ctx, leg, words.leg, "limb", lt, now)) moving = true;
    }
    // The core: gold only once money is in, as the torso's own light.
    const core = tracks.get("core");
    const glow = layout.core.file ? images.get(layout.core.file) : undefined;
    if (core && glow && core.status === "solid") {
      if (busy(core, now)) moving = true;
      const v = view();
      ctx.save();
      ctx.globalAlpha = alphaNow(core, now);
      ctx.globalCompositeOperation = "lighter";
      ctx.drawImage(glow as never, v.x + layout.core.ox * v.scale, v.y + layout.core.oy * v.scale, layout.core.w * v.scale, layout.core.h * v.scale);
      ctx.restore();
    }
    // Light on its way: each point lifts off, bends and gathers into the part, dimming as it lands.
    ctx.save();
    ctx.globalCompositeOperation = "lighter";
    ctx.fillStyle = WHITE;
    ctx.strokeStyle = WHITE;
    const r = Math.max(1, 1.15 * dpr);
    ctx.lineWidth = r;
    const along = (m: Mote, p: number): [number, number] => {
      const q = 1 - p;
      return [q * q * m.sx + 2 * q * p * m.cx + p * p * m.ex, q * q * m.sy + 2 * q * p * m.cy + p * p * m.ey];
    };
    for (const t of tracks.values()) {
      if (!t.forming) continue;
      const age = now - t.since;
      if (age > FORM) continue;
      for (const m of t.motes) {
        const p = glide((age - m.delay) / m.span);
        if (p <= 0 || p >= 1) continue;
        const [x, y] = along(m, p);
        const [tx, ty] = along(m, Math.max(0, p - 0.09));
        // Bright from the moment it lifts off until it lands, dimming only in the last stretch into the part.
        const a = Math.min(1, p * 6) * (p > 0.9 ? 0.35 + 6.5 * (1 - p) : 1);
        ctx.globalAlpha = 0.4 * a;
        ctx.beginPath();
        ctx.moveTo(tx, ty);
        ctx.lineTo(x, y);
        ctx.stroke();
        ctx.globalAlpha = 0.95 * a;
        ctx.beginPath();
        ctx.arc(x, y, r, 0, Math.PI * 2);
        ctx.fill();
      }
    }
    ctx.restore();
    if (moving) raf = schedule((t) => frame(t));
  };

  const request = () => {
    if (!raf) raf = schedule((t) => frame(t));
  };

  return {
    /**
     * The agent to draw, and its images, keyed by file. A new agent starts with nothing shown; with `quiet`, what its
     * state already holds fades in without light, as on a page opened on a finished build.
     */
    setAgent(next: Layout, loaded: Map<string, I>, quiet = false) {
      const now = performance.now();
      const fresh = next !== layout;
      const glow = next.core.file && loaded.has(next.core.file) && !images.has(next.core.file);
      if (fresh) tracks = new Map();
      layout = next;
      images = loaded;
      if (fresh && quiet) {
        const keep = source;
        source = () => null;
        sync(now);
        source = keep;
      } else sync(now);
      // The gold arrives with its image, not before it.
      const core = tracks.get("core");
      if (glow && core) core.since = now;
      request();
    },
    /** The figure's state. Parts that arrive form from `from`'s light; the rest fade. */
    setLook(next: Look, from: Source = () => null) {
      look = next;
      source = from;
      if (layout) sync(performance.now());
      request();
    },
    /** Sizes the canvas to its box at the screen's density, at most twice the CSS pixels. */
    resize(width: number, height: number, ratio = 1) {
      dpr = Math.min(2, ratio || 1);
      const w = Math.max(1, Math.round(width * dpr));
      const h = Math.max(1, Math.round(height * dpr));
      if (canvas.width !== w || canvas.height !== h) {
        canvas.width = w;
        canvas.height = h;
      }
      frame();
    },
    frame,
    stop() {
      if (raf) cancel(raf);
      raf = 0;
    },
  };
}

export type Compositor<I = unknown> = ReturnType<typeof createCompositor<I>>;
