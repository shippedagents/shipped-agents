import { useEffect, useRef, useState } from "preact/hooks";
import type { Pose } from "./figure.ts";

/** The figure module the build placed beside the app, by name and sha384 (`ops/build-web.ts`); null in the audit build. */
declare const FIGURE3D: { src: string; integrity: string } | null;

interface Robot {
  pose(next: Partial<Pose>): void;
  dispose(): void;
  /** Resolves true once the figure is whole, false if it was disposed first. */
  ready: Promise<boolean>;
}
/** The parts of `web/figure3d/` the app uses; its README has the whole contract. */
interface FigureModule {
  supported(): boolean;
  mountRobot(canvas: HTMLCanvasElement, options: { seed: string; state?: Partial<Pose>; calm?: boolean; still?: boolean; ghost?: number; deferBuild?: boolean }): Robot | null;
}

let loading: Promise<FigureModule | null> | null = null;

/** Once the page has loaded and the browser is idle: the build sheet comes first. */
const idle = () =>
  new Promise<void>((done) => {
    const later = () => (typeof requestIdleCallback === "function" ? requestIdleCallback(() => done(), { timeout: 4000 }) : setTimeout(done, 1500));
    if (document.readyState === "complete") later();
    else addEventListener("load", later, { once: true });
  });

/** Renderers that draw WebGL on the processor: a part's first draw there holds the page for up to a second. */
const SOFTWARE = /swiftshader|llvmpipe|softpipe|software|basic render/i;

/**
 * Set in this browser's storage, the figure is drawn on a software renderer too, which the page otherwise leaves out.
 * The browser tests set it to exercise the figure on CI, where WebGL is drawn in software.
 */
const DRAW_ON_SOFTWARE = "sa:figure:software";

/** Whether WebGL 2 here is drawn by a GPU, asked of a throwaway canvas whose context is released at once. */
function drawnByGpu() {
  try {
    const gl = document.createElement("canvas").getContext("webgl2", { failIfMajorPerformanceCaveat: true });
    if (!gl) return false;
    const info = gl.getExtension("WEBGL_debug_renderer_info");
    const renderer = info ? String(gl.getParameter(info.UNMASKED_RENDERER_WEBGL)) : "";
    gl.getExtension("WEBGL_lose_context")?.loseContext();
    return !SOFTWARE.test(renderer);
  } catch {
    return false;
  }
}

/**
 * Whether this device does without the figure: it reports few cores or little memory, it asks for less data, or it
 * draws WebGL in software (virtual desktops, remote sessions, locked-down machines), where the figure would take up
 * to a minute and hold the page while it builds.
 */
function lean() {
  const { hardwareConcurrency, deviceMemory } = navigator as Navigator & { deviceMemory?: number };
  if ((hardwareConcurrency ?? 4) < 4 || (deviceMemory ?? 4) < 4 || matchMedia("(prefers-reduced-data: reduce)").matches) return true;
  return !drawnByGpu() && localStorage.getItem(DRAW_ON_SOFTWARE) !== "draw";
}

/**
 * The figure module, fetched once per page after it is idle and checked against its sha384 by a module preload. Null
 * when it cannot load, the browser cannot draw it or the device does without it: the page is whole without it, and
 * nothing is said.
 */
export function loadFigure(): Promise<FigureModule | null> {
  loading ??= (async () => {
    if (!FIGURE3D || lean()) return null;
    await idle();
    const preload = document.createElement("link");
    preload.rel = "modulepreload";
    preload.integrity = FIGURE3D.integrity;
    preload.href = FIGURE3D.src;
    document.head.append(preload);
    const figure = (await import(FIGURE3D.src)) as FigureModule;
    return figure.supported() ? figure : null;
  })().catch(() => null);
  return loading;
}

/**
 * How faint the figure's parts stand before the order brings them: the whole figure is there from the first frame,
 * and the order fills it with light.
 */
const GHOST = 0.3;

/**
 * The order as a figure, in the module's calm: turning slowly, or one three-quarter view held still (`still`, or reduced
 * motion, which the module honours). Decoration only: hidden from screen readers, never in a pointer's way, and an
 * empty box until the module has loaded, so nothing moves when it arrives. Leaving the page releases its WebGL context.
 */
export function Figure3D({ seed, pose, still = false, size }: { seed: string; pose: Pose; still?: boolean; size: "large" | "small" }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const [figure, setFigure] = useState<FigureModule | null>(null);
  const [whole, setWhole] = useState(false);
  const robot = useRef<Robot | null>(null);
  const last = useRef(pose);
  last.current = pose;

  useEffect(() => {
    let live = true;
    void loadFigure().then((m) => live && setFigure(m));
    return () => {
      live = false;
    };
  }, []);

  useEffect(() => {
    const el = canvas.current;
    if (!figure || !el) return;
    let mounted: Robot | null = null;
    try {
      // Turning, it is built a part at a time in idle slices, so the page never waits on it; a still is one render.
      mounted = figure.mountRobot(el, { seed, state: last.current, calm: true, still, ghost: GHOST, deferBuild: !still });
    } catch {
      mounted = null;
    }
    if (!mounted) return setFigure(null);
    robot.current = mounted;
    void mounted.ready.then((done) => done && setWhole(true));
    return () => {
      robot.current = null;
      setWhole(false);
      mounted.dispose();
    };
  }, [figure, seed, still]);

  useEffect(() => {
    robot.current?.pose(pose);
  }, [JSON.stringify(pose)]);

  return (
    <div class="figure3d" data-size={size} data-whole={whole ? "true" : undefined} aria-hidden="true">
      {figure && <canvas ref={canvas} />}
    </div>
  );
}
