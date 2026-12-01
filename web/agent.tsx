import { useEffect, useMemo, useRef, useState } from "preact/hooks";
import { agentOf, filesOf, type Agent } from "../src/figure/agent.ts";
import type { Piece } from "../src/figure/layout.ts";
import { isSeed, type Kit } from "../src/figure/kit.ts";
import { useApp } from "./app.tsx";
import { createCompositor, type Compositor, type Look, type Source } from "./compositor.ts";
import type { Figure } from "./figure.ts";

let kit: Promise<Kit> | null = null;

/** The parts kit, read once per page from the desk; null while it loads, false when it cannot be read. */
function useKit(origin: string): Kit | null | false {
  const [value, setValue] = useState<Kit | null | false>(null);
  useEffect(() => {
    kit ??= fetch(`${origin}/web/kit/kit.json`).then((r) => (r.ok ? (r.json() as Promise<Kit>) : Promise.reject(new Error(`The parts kit answered ${r.status}.`))));
    let live = true;
    kit.then(
      (k) => live && setValue(k),
      () => {
        kit = null;
        if (live) setValue(false);
      },
    );
    return () => {
      live = false;
    };
  }, [origin]);
  return value;
}

const agents = new Map<string, Agent>();
const agentFor = (k: Kit, seed: string, version: number) => {
  const key = `${seed}:${version}`;
  if (!agents.has(key)) agents.set(key, agentOf(k, seed, version));
  return agents.get(key)!;
};

/** What the drawing shows of a figure. */
export const lookOf = (f: Figure): Look => ({
  pieces: { head: f.parts.head.status, torso: f.parts.torso.status, arms: f.parts.arms.status, shoulders: f.parts.shoulders.status, hips: f.parts.hips.status, legs: f.parts.legs.status },
  fittings: f.fittings.map((x) => x.status),
  core: f.parts.core.status,
});

const TINY = "(max-width: 299px), (max-height: 439px)";

/**
 * The order's agent, drawn on a canvas from the figure's state. It adds nothing a screen reader needs: the strip says
 * the same in words. With no seed, a kit version this page does not hold, a tiny screen, or an image that does not
 * load, it draws nothing and takes no space, and `onShown` says so.
 */
export function AgentFigure({ seed, version, look, from, size, onShown }: { seed: string | null; version: number | null; look: Look; from?: (piece: Piece | "core") => string | null; size: "large" | "medium" | "small"; onShown?: (shown: boolean) => void }) {
  const { origin } = useApp();
  const k = useKit(origin);
  const [failed, setFailed] = useState(false);
  const [tiny] = useState(() => matchMedia(TINY).matches);
  const agent = useMemo(() => (k && seed && isSeed(seed) && version !== null && version <= k.version ? agentFor(k, seed, version) : null), [k, seed, version]);
  const usable = !failed && !tiny && k !== false && Boolean(seed && isSeed(seed) && version !== null) && !(k && !agent);
  const box = useRef<HTMLDivElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const drawer = useRef<Compositor<HTMLImageElement> | null>(null);
  const [images, setImages] = useState<Map<string, HTMLImageElement> | null>(null);
  const lit = look.core === "solid";
  // A page opened on a build that already has parts shows them without light; parts the client adds come with it, and
  // so do the first parts of a new build started on the page.
  const quietSeed = useRef(Object.values(look.pieces).some((s) => s !== "absent") ? seed : null);

  useEffect(() => onShown?.(usable), [usable]);

  useEffect(() => {
    if (!canvas.current || !box.current) return;
    const reduced = matchMedia("(prefers-reduced-motion: reduce)").matches;
    const c = createCompositor<HTMLImageElement>(canvas.current, { reducedMotion: reduced, schedule: requestAnimationFrame, cancel: cancelAnimationFrame });
    drawer.current = c;
    const el = box.current;
    const fit = () => c.resize(el.clientWidth, el.clientHeight, devicePixelRatio);
    fit();
    const watch = new ResizeObserver(fit);
    watch.observe(el);
    return () => {
      watch.disconnect();
      c.stop();
      drawer.current = null;
    };
  }, [usable]);

  // The body's images load once anything of it shows, after the page has painted; the core's gold only once money is in.
  const anything = Object.values(look.pieces).some((s) => s !== "absent");
  useEffect(() => {
    if (!agent || !anything) return;
    const files = filesOf(agent);
    const want = [...files.body, ...(lit && files.core ? [files.core] : [])];
    if (images && want.every((f) => images.has(f))) return;
    let live = true;
    loadImages(want, `${origin}/web/`).then(
      (loaded) => live && setImages(loaded),
      () => live && setFailed(true),
    );
    return () => {
      live = false;
    };
  }, [agent, anything, lit]);

  // An answer's light starts at the canvas's edge nearest the field that gave it, level with that field.
  const source: Source = (piece) => {
    const id = from?.(piece);
    // The field just answered when it is in that step, else the step's own line.
    const body = id ? document.getElementById(`${id}-body`) : null;
    const field = document.activeElement;
    const line = body && field instanceof HTMLElement && body.contains(field) ? field : id ? document.getElementById(id) : null;
    const c = canvas.current;
    if (!line || !c) return null;
    const a = c.getBoundingClientRect();
    const b = line.getBoundingClientRect();
    const x = Math.min(a.width, Math.max(0, b.left + Math.min(b.width, 320) / 2 - a.left));
    const y = Math.min(a.height, Math.max(0, b.top + b.height / 2 - a.top));
    return { x, y };
  };

  useEffect(() => {
    drawer.current?.setLook(look, source);
  }, [JSON.stringify(look), usable]);

  useEffect(() => {
    // An agent is drawn once its body's images are in, so its parts never form ahead of their pictures.
    if (agent && images && filesOf(agent).body.every((f) => images.has(f))) drawer.current?.setAgent(agent.layout, images, quietSeed.current === seed);
  }, [agent, images, usable]);

  if (!usable) return null;
  return (
    <div class="agent" data-size={size} ref={box}>
      <canvas ref={canvas} aria-hidden="true" />
    </div>
  );
}

/** Loads the kit's files from under `base`, each decoded before it is drawn. Rejects on the first that fails. */
function loadImages(files: readonly string[], base: string): Promise<Map<string, HTMLImageElement>> {
  return Promise.all(
    files.map(
      (file) =>
        new Promise<[string, HTMLImageElement]>((resolve, reject) => {
          const img = new Image();
          img.decoding = "async";
          img.onload = () => {
            img.decode().then(
              () => resolve([file, img]),
              () => resolve([file, img]),
            );
          };
          img.onerror = () => reject(new Error(`An image of the agent did not load: ${file}`));
          img.src = `${base}${file}`;
        }),
    ),
  ).then((pairs) => new Map(pairs));
}
