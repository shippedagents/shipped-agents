import { useEffect, useRef, useState } from "preact/hooks";
import type { Pose } from "./figure.ts";

/** The figure module the build placed beside the app, by name and sha384 (`ops/build-web.ts`); null in the audit build. */
declare const FIGURE3D: { src: string; integrity: string } | null;

interface Robot {
  pose(next: Partial<Pose>): void;
  dispose(): void;
}

interface FigureModule {
  mountRobot(canvas: HTMLCanvasElement, options: { seed: string; state: Pose; still: boolean; onReady: () => void }): Robot | null;
}

let loading: Promise<FigureModule | null> | null = null;

/** Once the page has loaded and the browser is idle: the build sheet comes first. */
const idle = () =>
  new Promise<void>((done) => {
    const later = () => (typeof requestIdleCallback === "function" ? requestIdleCallback(() => done(), { timeout: 4000 }) : setTimeout(done, 1500));
    if (document.readyState === "complete") later();
    else addEventListener("load", later, { once: true });
  });

export function loadFigure(): Promise<FigureModule | null> {
  loading ??= (async () => {
    if (!FIGURE3D) return null;
    await idle();
    const preload = document.createElement("link");
    preload.rel = "modulepreload";
    preload.integrity = FIGURE3D.integrity;
    preload.href = FIGURE3D.src;
    document.head.append(preload);
    return (await import(FIGURE3D.src)) as FigureModule;
  })().catch(() => null);
  return loading;
}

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
      mounted = figure.mountRobot(el, { seed, state: last.current, still, onReady: () => setWhole(true) });
    } catch {
      mounted = null;
    }
    if (!mounted) return setFigure(null);
    robot.current = mounted;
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
