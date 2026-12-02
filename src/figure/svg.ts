// An agent as inline SVG, for the desk's record pages, which run no script: each part an <image> of the kit's own file,
// placed by attributes alone (no style), the gold core only when money is in. Hidden from assistive technology: the
// page says the same in words.

import { agentOf, FITTINGS } from "./agent.ts";
import { issuedIn, type Kit } from "./kit.ts";

const n = (v: number) => (Math.round(v * 1e4) / 1e4).toString();
const attr = (v: string) => v.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

/** Whether the money is in, from a task as the desk keeps it: a job funded and not given back, a run or a seat paid. */
export function moneyIn(task: { product: "job" | "run" | "seat"; state: string; outcome?: string | null; fundedAt?: number | null; payment?: string | null }): boolean {
  if (task.state === "refunded" || task.state === "failed") return false;
  if (task.product === "job") return (Boolean(task.fundedAt) || ["working", "delivered", "paid"].includes(task.state)) && !["rejected", "conceded", "unfunded"].includes(task.outcome ?? "");
  if (task.payment) return ["held", "releasing", "released", "split"].includes(task.payment);
  return ["opening", "working", "delivered", "paid", "ended"].includes(task.state);
}

/**
 * The agent of `seed` at kit `version`, whole, with `fittings` of its fittings and its core lit when `lit`. Its images
 * load from `base` (the web build's `/web/`). Null when the kit does not hold that version.
 */
export function agentSvg(kit: Kit, { seed, version, fittings, lit, base = "/web/", height = 132 }: { seed: string; version: number; fittings: number; lit: boolean; base?: string; height?: number }): string | null {
  if (!issuedIn(kit, version)) return null;
  const { layout } = agentOf(kit, seed, version);
  const shown = new Set(layout.fittings.slice(0, Math.min(FITTINGS, fittings)));
  const b = layout.bounds;
  const pad = 0.04 * (b.y1 - b.y0);
  const [x0, y0, w, h] = [b.x0 - pad, b.y0 - pad, b.x1 - b.x0 + 2 * pad, b.y1 - b.y0 + 2 * pad];
  const width = Math.round((height * w) / h);
  const images = layout.items
    .filter((it) => it.piece !== "fitting" || shown.has(it))
    .map((it) => {
      const t = [it.angle ? `rotate(${n((it.angle * 180) / Math.PI)} ${n(it.pivot[0])} ${n(it.pivot[1])})` : "", `translate(${n(it.x)} ${n(it.y)})`, it.mirror ? `translate(${n(it.w)} 0) scale(-1 1)` : ""].filter(Boolean).join(" ");
      return `<image href="${attr(base + it.file)}" width="${n(it.w)}" height="${n(it.h)}" preserveAspectRatio="none" transform="${t}"/>`;
    });
  const c = layout.core;
  if (lit && c.file) images.push(`<image class="agent-core" href="${attr(base + c.file)}" x="${n(c.ox)}" y="${n(c.oy)}" width="${n(c.w)}" height="${n(c.h)}" preserveAspectRatio="none"/>`);
  return `<svg class="agent-figure" xmlns="http://www.w3.org/2000/svg" viewBox="${n(x0)} ${n(y0)} ${n(w)} ${n(h)}" width="${width}" height="${height}" aria-hidden="true" focusable="false">${images.join("")}</svg>`;
}
